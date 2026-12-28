import { decodeUtf8, encodeUtf8 } from '../ir/bytes.mjs';
import {
  DEFAULT_L2_POOL_PREFIX,
  DEFAULT_L2_POOL_SIZE,
  Lk2SessionError,
  MAX_TREE_KEY_POOL_SIZE,
  assertTreeKeyPoolDisjoint,
} from '../lk2/session.mjs';

export const DEFAULT_MAX_TREE_KEY_BYTES = 32;
export const DEFAULT_FORBIDDEN_PREFIXES = Object.freeze(['ir:root', 'main', 'ui']);
export const POOL_POLICIES = Object.freeze({
  WAIT_QUEUE: 'wait-queue',
  EVICT_LRU: 'evict-lru',
  REJECT: 'reject',
});
export const LEASE_STATUS = Object.freeze({
  OK: 'ok',
  EVICTED: 'evicted',
  RELEASED: 'released',
  STALE_LEASE: 'stale-lease',
});

const VALID_POLICIES = new Set(Object.values(POOL_POLICIES));
const EVICTED_LEDGER_LIMIT = 4096;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const LEASE_BRAND = Symbol('lk2-pool.treeKeyLease');

function describeValue(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'bigint') return `${value}n`;
    if (typeof value === 'symbol') return value.toString();
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
    if (typeof value === 'boolean') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return '[unprintable]';
  }
}

function readProp(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function readPropOrThrow(obj, key, label) {
  try {
    return obj[key];
  } catch (cause) {
    throw new TypeError(`${label}: failed to read property ${String(key)}`, { cause });
  }
}

function makeLease(slotIndex, treeKey, generation, ownerId, pool) {
  const lease = { slotIndex, treeKey, generation, ownerId };
  Object.defineProperty(lease, LEASE_BRAND, { value: pool, enumerable: false });
  return Object.freeze(lease);
}

function brandedPoolOf(arg) {
  if (!isObjectArg(arg)) return undefined;
  return readProp(arg, LEASE_BRAND);
}

export class PoolExhaustedError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'PoolExhaustedError';
    this.code = 'POOL_EXHAUSTED';
    this.poolSize = info.poolSize;
    this.queueLength = info.queueLength;
  }
}

export class StaleLeaseError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'StaleLeaseError';
    this.code = info.code || 'STALE_LEASE';
    if (info.slotIndex !== undefined) this.slotIndex = info.slotIndex === 0 ? 0 : info.slotIndex;
    if (info.generation !== undefined) this.generation = info.generation;
    if (info.expectedGeneration !== undefined) this.expectedGeneration = info.expectedGeneration;
  }
}

function isValidOwnerId(ownerId) {
  if (typeof ownerId === 'string') return ownerId.length > 0;
  return Number.isSafeInteger(ownerId) && ownerId >= 0;
}

function assertOwnerId(ownerId, label) {
  if (!isValidOwnerId(ownerId)) {
    throw new TypeError(`${label}: ownerId must be a non-empty string or a non-negative safe integer, got ${describeValue(ownerId)}`);
  }
  return ownerId === 0 ? 0 : ownerId;
}

function assertPositiveInt(value, label, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${label}: expected integer in [1, ${max}], got ${describeValue(value)}`);
  }
  return value;
}

function assertSafeGeneration(generation, label) {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new RangeError(`${label}: generation must be a positive safe integer, got ${describeValue(generation)}`);
  }
  return generation;
}

function readOptionsField(options, key, label) {
  try {
    return options[key];
  } catch (cause) {
    throw new TypeError(`${label}: failed to read option ${String(key)}`, { cause });
  }
}

function normalizeStringList(value, label) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return [value];
  let items;
  if (value instanceof Set) {
    try {
      items = Array.from(value);
    } catch (cause) {
      throw new TypeError(`${label}: failed to read Set entries`, { cause });
    }
  } else if (Array.isArray(value)) {
    let length;
    try {
      length = value.length;
    } catch (cause) {
      throw new TypeError(`${label}: failed to read length`, { cause });
    }
    items = [];
    for (let i = 0; i < length; i += 1) {
      let entry;
      try {
        entry = value[i];
      } catch (cause) {
        throw new TypeError(`${label}[${i}]: failed to read entry`, { cause });
      }
      if (typeof entry !== 'string' || entry.length === 0) {
        throw new TypeError(`${label}[${i}]: expected non-empty string`);
      }
      items.push(entry);
    }
    return items;
  } else {
    throw new TypeError(`${label}: expected string, array or Set of strings`);
  }
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    if (typeof items[i] !== 'string' || items[i].length === 0) {
      throw new TypeError(`${label}[${i}]: expected non-empty string`);
    }
    out.push(items[i]);
  }
  return out;
}

function normalizeForbiddenPrefixes(value) {
  const list = value === undefined ? DEFAULT_FORBIDDEN_PREFIXES.slice() : normalizeStringList(value, 'forbiddenPrefixes');
  for (const prefix of list) {
    if (prefix.length === 0) throw new TypeError('forbiddenPrefixes: empty prefix is not allowed');
  }
  return Array.from(new Set(list));
}

function normalizeAcquireOptions(options, defaultPin) {
  if (options === undefined || options === null) return { pin: defaultPin === true };
  if (typeof options === 'boolean') return { pin: options };
  let tag;
  try {
    tag = Object.prototype.toString.call(options);
  } catch (cause) {
    throw new TypeError('acquire options must be an object or boolean', { cause });
  }
  if (typeof options !== 'object' || Array.isArray(options) || tag !== '[object Object]') {
    throw new TypeError('acquire options must be an object or boolean');
  }
  const pinValue = readOptionsField(options, 'pin', 'acquire options');
  const signalValue = readOptionsField(options, 'signal', 'acquire options');
  return {
    pin: pinValue !== undefined ? pinValue === true : defaultPin === true,
    signal: signalValue,
  };
}

function describeSignalAbort(signal) {
  try {
    return signal.aborted === true;
  } catch (cause) {
    throw new TypeError('acquire options.signal: failed to read aborted', { cause });
  }
}

function usableSignal(signal) {
  if (signal === null || (typeof signal !== 'object' && typeof signal !== 'function')) return null;
  let add;
  try {
    add = signal.addEventListener;
  } catch (cause) {
    throw new TypeError('acquire options.signal: failed to read addEventListener', { cause });
  }
  return typeof add === 'function' ? signal : null;
}

function isObjectArg(arg) {
  return typeof arg === 'object' && arg !== null;
}

function slotIndexOf(arg) {
  if (isObjectArg(arg)) return readPropOrThrow(arg, 'slotIndex', 'lease');
  return arg;
}

function generationOf(arg, fallback) {
  if (isObjectArg(arg)) return readPropOrThrow(arg, 'generation', 'lease');
  return fallback;
}

function ownerOf(arg, fallback) {
  if (isObjectArg(arg)) return readPropOrThrow(arg, 'ownerId', 'lease');
  return fallback;
}

function resolveLeaseArgs(arg, generationArg, ownerIdArg, label) {
  if (isObjectArg(arg)) {
    return {
      slotIndex: readPropOrThrow(arg, 'slotIndex', label),
      generation: readPropOrThrow(arg, 'generation', label),
      ownerId: readPropOrThrow(arg, 'ownerId', label),
    };
  }
  return { slotIndex: arg, generation: generationArg, ownerId: ownerIdArg };
}

function assertNoDualFormArgs(arg, argCount, label) {
  if (isObjectArg(arg) && argCount > 1) {
    throw new TypeError(`${label}: pass either the lease object or positional slot arguments, not both`);
  }
}

function assertLeasePool(arg, pool, label, resolvedSlotIndex, resolvedGeneration) {
  const branded = brandedPoolOf(arg);
  if (branded !== undefined && branded !== pool) {
    const slotIndex = resolvedSlotIndex !== undefined ? resolvedSlotIndex : readProp(arg, 'slotIndex');
    const generation = resolvedGeneration !== undefined ? resolvedGeneration : readProp(arg, 'generation');
    throw new StaleLeaseError(`${label}: lease was minted by a different TreeKeyPool instance`, {
      slotIndex, generation,
    });
  }
}

export class TreeKeyPool {
  constructor(options = {}) {
    let optionsIsPlain = false;
    if (options !== null && typeof options === 'object') {
      try {
        optionsIsPlain = Object.prototype.toString.call(options) === '[object Object]';
      } catch (cause) {
        throw new TypeError('createTreeKeyPool: options must be an object', { cause });
      }
    }
    if (!optionsIsPlain) {
      throw new TypeError('createTreeKeyPool: options must be an object');
    }
    const prefixOpt = readOptionsField(options, 'prefix', 'createTreeKeyPool');
    const prefix = prefixOpt === undefined ? DEFAULT_L2_POOL_PREFIX : prefixOpt;
    if (typeof prefix !== 'string' || prefix.length === 0) {
      throw new TypeError('createTreeKeyPool: prefix must be a non-empty string');
    }
    const maxSizeOpt = readOptionsField(options, 'maxSize', 'createTreeKeyPool');
    const maxSize = maxSizeOpt === undefined ? MAX_TREE_KEY_POOL_SIZE : maxSizeOpt;
    assertPositiveInt(maxSize, 'maxSize', MAX_TREE_KEY_POOL_SIZE);
    const sizeOpt = readOptionsField(options, 'size', 'createTreeKeyPool');
    const size = sizeOpt === undefined ? DEFAULT_L2_POOL_SIZE : sizeOpt;
    assertPositiveInt(size, 'size', maxSize);

    const maxKeyBytesOpt = readOptionsField(options, 'maxKeyBytes', 'createTreeKeyPool');
    const maxTreeKeyBytesOpt = readOptionsField(options, 'maxTreeKeyBytes', 'createTreeKeyPool');
    const maxKeyBytes = maxKeyBytesOpt !== undefined
      ? maxKeyBytesOpt
      : (maxTreeKeyBytesOpt === undefined ? DEFAULT_MAX_TREE_KEY_BYTES : maxTreeKeyBytesOpt);
    assertPositiveInt(maxKeyBytes, 'maxKeyBytes');

    const policyOpt = readOptionsField(options, 'policy', 'createTreeKeyPool');
    const fullPolicyOpt = readOptionsField(options, 'fullPolicy', 'createTreeKeyPool');
    const strategyOpt = readOptionsField(options, 'strategy', 'createTreeKeyPool');
    const policy = policyOpt !== undefined
      ? policyOpt
      : (fullPolicyOpt !== undefined ? fullPolicyOpt : (strategyOpt !== undefined ? strategyOpt : POOL_POLICIES.WAIT_QUEUE));
    if (!VALID_POLICIES.has(policy)) {
      throw new RangeError(`createTreeKeyPool: policy must be one of ${Array.from(VALID_POLICIES).join(', ')}, got ${describeValue(policy)}`);
    }
    this._throwOnStale = readOptionsField(options, 'throwOnStale', 'createTreeKeyPool') === true;

    const forbiddenPrefixes = normalizeForbiddenPrefixes(readOptionsField(options, 'forbiddenPrefixes', 'createTreeKeyPool'));
    const reservedList = normalizeStringList(readOptionsField(options, 'reservedKeys', 'createTreeKeyPool'), 'reservedKeys');
    const reservedSet = new Set(reservedList);
    for (const key of reservedSet) {
      if (key.length === 0) throw new TypeError('reservedKeys: entries must be non-empty strings');
    }

    const keys = [];
    const keySet = new Set();
    for (let index = 0; index < size; index += 1) {
      const key = `${prefix}${index}`;
      const bytes = encodeUtf8(key);
      if (bytes.byteLength === 0 || bytes.byteLength > maxKeyBytes) {
        throw new Lk2SessionError(
          `createTreeKeyPool: treeKey '${key}' has ${bytes.byteLength} UTF-8 bytes, exceeding maxKeyBytes=${maxKeyBytes}`,
          { code: 'TREE_KEY_TOO_LONG', treeKey: key },
        );
      }
      if (decodeUtf8(bytes) !== key) {
        throw new Lk2SessionError(`createTreeKeyPool: treeKey '${key}' contains unpaired surrogates and is not lossless UTF-8`, {
          code: 'TREE_KEY_INVALID_UTF8',
          treeKey: key,
        });
      }
      for (const forbidden of forbiddenPrefixes) {
        if (key.startsWith(forbidden)) {
          throw new Lk2SessionError(
            `createTreeKeyPool: treeKey '${key}' collides with forbidden prefix '${forbidden}'`,
            { code: 'TREE_KEY_FORBIDDEN_PREFIX', treeKey: key },
          );
        }
      }
      if (keySet.has(key)) {
        throw new Lk2SessionError(`createTreeKeyPool: duplicate treeKey '${key}'`, { code: 'TREE_KEY_DUPLICATE', treeKey: key });
      }
      keySet.add(key);
      keys.push(key);
    }
    assertTreeKeyPoolDisjoint(keys, reservedSet);

    this._prefix = prefix;
    this._size = size;
    this._maxSize = maxSize;
    this._maxKeyBytes = maxKeyBytes;
    this._policy = policy;
    this._forbiddenPrefixes = Object.freeze(forbiddenPrefixes.slice());
    this._reservedKeys = Object.freeze(reservedList.slice());
    this.poolKeys = Object.freeze(keys.slice());
    this.treeKeys = this.poolKeys;

    this._slots = keys.map((key, slotIndex) => ({
      slotIndex,
      key,
      generation: 0,
      state: 'free',
      ownerId: null,
      pinCount: 0,
      lastUsedTick: 0,
    }));
    this._tick = 0;
    this._waiters = [];
    this._evicted = new Map();
    this._stats = { acquires: 0, releases: 0, evictions: 0, staleReleases: 0, queueHits: 0 };
  }

  get size() { return this._size; }
  get prefix() { return this._prefix; }
  get maxSize() { return this._maxSize; }
  get maxKeyBytes() { return this._maxKeyBytes; }
  get policy() { return this._policy; }
  get forbiddenPrefixes() { return this._forbiddenPrefixes; }
  get reservedKeys() { return this._reservedKeys; }
  get queueLength() { return this._waiters.length; }
  get pendingCount() { return this._waiters.length; }

  get activeCount() {
    let count = 0;
    for (const slot of this._slots) if (slot.state === 'leased') count += 1;
    return count;
  }

  get freeCount() { return this._size - this.activeCount; }

  get pinnedCount() {
    let count = 0;
    for (const slot of this._slots) if (slot.state === 'leased' && slot.pinCount > 0) count += 1;
    return count;
  }

  _touchSlot(slot) {
    this._tick += 1;
    slot.lastUsedTick = this._tick;
    return this._tick;
  }

  _findFreeSlot() {
    for (const slot of this._slots) {
      if (slot.state === 'free') return slot;
    }
    return null;
  }

  _assign(slot, ownerId, pin) {
    slot.generation += 1;
    slot.state = 'leased';
    slot.ownerId = ownerId;
    slot.pinCount = pin ? 1 : 0;
    this._touchSlot(slot);
    this._stats.acquires += 1;
    return makeLease(slot.slotIndex, slot.key, slot.generation, ownerId, this);
  }

  _pickLruCandidate() {
    let best = null;
    for (const slot of this._slots) {
      if (slot.state !== 'leased' || slot.pinCount > 0) continue;
      if (best === null || slot.lastUsedTick < best.lastUsedTick) best = slot;
    }
    return best;
  }

  _evictAndAssign(slot, ownerId, pin) {
    const evictedOwner = slot.ownerId;
    const evictedGeneration = slot.generation;
    const evictedAtTick = this._touchSlot(slot);
    this._evicted.set(`${slot.slotIndex}:${evictedGeneration}`, {
      slotIndex: slot.slotIndex,
      generation: evictedGeneration,
      ownerId: evictedOwner,
      treeKey: slot.key,
      evictedAtTick,
    });
    if (this._evicted.size > EVICTED_LEDGER_LIMIT) {
      const oldestKey = this._evicted.keys().next().value;
      this._evicted.delete(oldestKey);
    }
    this._stats.evictions += 1;
    return this._assign(slot, ownerId, pin);
  }

  acquire(ownerId, options) {
    const normalizedOwnerId = assertOwnerId(ownerId, 'acquire');
    const opts = normalizeAcquireOptions(options, false);
    if (usableSignal(opts.signal) !== null && describeSignalAbort(opts.signal)) {
      throw abortError();
    }
    if (this._waiters.length > 0) {
      this._drainQueue();
      if (this._waiters.length > 0) {
        this._stats.queueHits += 1;
        throw new PoolExhaustedError(
          `acquire: tree_key pool exhausted (size=${this._size}, policy=${this._policy}, queued=${this._waiters.length})`,
          { poolSize: this._size, queueLength: this._waiters.length },
        );
      }
    }
    const free = this._findFreeSlot();
    if (free !== null) {
      return this._assign(free, normalizedOwnerId, opts.pin);
    }
    if (this._policy === POOL_POLICIES.EVICT_LRU) {
      const candidate = this._pickLruCandidate();
      if (candidate !== null) return this._evictAndAssign(candidate, normalizedOwnerId, opts.pin);
    }
    this._stats.queueHits += 1;
    throw new PoolExhaustedError(
      `acquire: tree_key pool exhausted (size=${this._size}, policy=${this._policy}, queued=${this._waiters.length})`,
      { poolSize: this._size, queueLength: this._waiters.length },
    );
  }

  acquireAsync(ownerId, options) {
    const normalizedOwnerId = assertOwnerId(ownerId, 'acquireAsync');
    const opts = normalizeAcquireOptions(options, false);
    const signal = usableSignal(opts.signal);
    if (signal !== null && describeSignalAbort(signal)) {
      return Promise.reject(abortError());
    }
    if (this._waiters.length === 0) {
      try {
        return Promise.resolve(this.acquire(normalizedOwnerId, { pin: opts.pin }));
      } catch (error) {
        if (!(error instanceof PoolExhaustedError)) return Promise.reject(error);
        if (this._policy === POOL_POLICIES.REJECT) return Promise.reject(error);
      }
    }
    if (this._policy === POOL_POLICIES.REJECT) {
      this._stats.queueHits += 1;
      return Promise.reject(new PoolExhaustedError(
        `acquireAsync: tree_key pool exhausted (size=${this._size}, policy=${this._policy}, queued=${this._waiters.length})`,
        { poolSize: this._size, queueLength: this._waiters.length },
      ));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        ownerId: normalizedOwnerId,
        pin: opts.pin,
        resolve,
        reject,
        signal,
        onAbort: null,
      };
      if (waiter.signal) {
        waiter.onAbort = () => {
          const idx = this._waiters.indexOf(waiter);
          if (idx !== -1) this._waiters.splice(idx, 1);
          reject(abortError());
        };
        try {
          waiter.signal.addEventListener('abort', waiter.onAbort, { once: true });
        } catch {
          waiter.onAbort = null;
          waiter.signal = null;
        }
      }
      this._waiters.push(waiter);
    });
  }

  _drainQueue() {
    while (this._waiters.length > 0) {
      let lease = null;
      const free = this._findFreeSlot();
      if (free !== null) {
        const waiter = this._waiters.shift();
        if (waiter.signal && waiter.onAbort) {
          try { waiter.signal.removeEventListener('abort', waiter.onAbort); } catch { /* best-effort detach */ }
        }
        lease = this._assign(free, waiter.ownerId, waiter.pin);
        waiter.resolve(lease);
        continue;
      }
      if (this._policy === POOL_POLICIES.EVICT_LRU) {
        const candidate = this._pickLruCandidate();
        if (candidate !== null) {
          const waiter = this._waiters.shift();
          if (waiter.signal && waiter.onAbort) {
            try { waiter.signal.removeEventListener('abort', waiter.onAbort); } catch { /* best-effort detach */ }
          }
          lease = this._evictAndAssign(candidate, waiter.ownerId, waiter.pin);
          waiter.resolve(lease);
          continue;
        }
      }
      break;
    }
  }

  _staleResult(slotIndex, generation) {
    this._stats.staleReleases += 1;
    if (this._throwOnStale) {
      throw new StaleLeaseError(`release: stale lease for slot ${slotIndex} generation ${generation}`, {
        slotIndex, generation,
      });
    }
    return { released: false, reason: 'stale-lease' };
  }

  release(slotIndexOrLease, generationArg, ownerIdArg) {
    assertNoDualFormArgs(slotIndexOrLease, arguments.length, 'release');
    assertLeasePool(slotIndexOrLease, this, 'release');
    const resolved = resolveLeaseArgs(slotIndexOrLease, generationArg, ownerIdArg, 'release');
    const slotIndex = resolved.slotIndex === 0 ? 0 : resolved.slotIndex;
    const generation = resolved.generation;
    const ownerId = assertOwnerId(resolved.ownerId, 'release');
    assertSlotIndex(slotIndex, this._size, 'release');
    assertSafeGeneration(generation, 'release');

    const slot = this._slots[slotIndex];
    if (slot.state !== 'leased' || slot.generation !== generation || slot.ownerId !== ownerId) {
      return this._staleResult(slotIndex, generation);
    }

    slot.state = 'free';
    slot.ownerId = null;
    slot.pinCount = 0;
    this._touchSlot(slot);
    this._stats.releases += 1;
    this._drainQueue();
    return { released: true };
  }

  checkLease(slotIndexOrLease, generationArg, ownerIdArg) {
    assertNoDualFormArgs(slotIndexOrLease, arguments.length, 'checkLease');
    assertLeasePool(slotIndexOrLease, this, 'checkLease');
    const resolved = resolveLeaseArgs(slotIndexOrLease, generationArg, ownerIdArg, 'checkLease');
    const slotIndex = resolved.slotIndex === 0 ? 0 : resolved.slotIndex;
    const generation = resolved.generation;
    const ownerId = resolved.ownerId;
    assertSlotIndex(slotIndex, this._size, 'checkLease');
    if (generation !== undefined) assertSafeGeneration(generation, 'checkLease');
    if (ownerId !== undefined) assertOwnerId(ownerId, 'checkLease');
    const slot = this._slots[slotIndex];
    if (slot.state === 'leased' && slot.generation === generation && (ownerId === undefined || slot.ownerId === ownerId)) {
      return { ok: true, status: LEASE_STATUS.OK, slotIndex, treeKey: slot.key, generation };
    }
    const evicted = this._evicted.get(`${slotIndex}:${generation}`);
    if (evicted && (ownerId === undefined || evicted.ownerId === ownerId)) {
      return {
        ok: false,
        status: LEASE_STATUS.EVICTED,
        reason: 'evicted',
        code: 'EVICTED',
        slotIndex,
        treeKey: slot.key,
        generation,
        evictedAtTick: evicted.evictedAtTick,
      };
    }
    return {
      ok: false,
      status: LEASE_STATUS.STALE_LEASE,
      reason: 'stale-lease',
      code: 'STALE_LEASE',
      slotIndex,
      treeKey: slot.key,
      generation,
    };
  }

  touch(slotIndexOrLease, generationArg, ownerIdArg) {
    assertNoDualFormArgs(slotIndexOrLease, arguments.length, 'touch');
    assertLeasePool(slotIndexOrLease, this, 'touch');
    const resolved = resolveLeaseArgs(slotIndexOrLease, generationArg, ownerIdArg, 'touch');
    const slotIndex = resolved.slotIndex === 0 ? 0 : resolved.slotIndex;
    const generation = resolved.generation;
    const status = this._checkResolved(slotIndex, generation, resolved.ownerId, 'touch');
    if (!status.ok) return status;
    this._touchSlot(this._slots[slotIndex]);
    return { ok: true, status: LEASE_STATUS.OK, slotIndex, treeKey: status.treeKey, generation };
  }

  assertLease(slotIndexOrLease, generationArg, ownerIdArg) {
    assertNoDualFormArgs(slotIndexOrLease, arguments.length, 'assertLease');
    assertLeasePool(slotIndexOrLease, this, 'assertLease');
    const resolved = resolveLeaseArgs(slotIndexOrLease, generationArg, ownerIdArg, 'assertLease');
    const slotIndex = resolved.slotIndex === 0 ? 0 : resolved.slotIndex;
    const generation = resolved.generation;
    const status = this._checkResolved(slotIndex, generation, resolved.ownerId, 'assertLease');
    if (status.ok) return status;
    if (status.status === LEASE_STATUS.EVICTED) {
      throw new StaleLeaseError(`lease on slot ${slotIndex} generation ${generation} was evicted`, {
        code: 'EVICTED', slotIndex, generation,
      });
    }
    throw new StaleLeaseError(`lease on slot ${slotIndex} generation ${generation} is stale`, {
      code: 'STALE_LEASE', slotIndex, generation,
    });
  }

  _checkResolved(slotIndex, generation, ownerId, label) {
    assertSlotIndex(slotIndex, this._size, label);
    if (generation !== undefined) assertSafeGeneration(generation, label);
    if (ownerId !== undefined) assertOwnerId(ownerId, label);
    const slot = this._slots[slotIndex];
    if (slot.state === 'leased' && slot.generation === generation && (ownerId === undefined || slot.ownerId === ownerId) && generation !== undefined) {
      return { ok: true, status: LEASE_STATUS.OK, slotIndex, treeKey: slot.key, generation };
    }
    const evicted = this._evicted.get(`${slotIndex}:${generation}`);
    if (evicted && (ownerId === undefined || evicted.ownerId === ownerId)) {
      return {
        ok: false,
        status: LEASE_STATUS.EVICTED,
        reason: 'evicted',
        code: 'EVICTED',
        slotIndex,
        treeKey: slot.key,
        generation,
        evictedAtTick: evicted.evictedAtTick,
      };
    }
    return {
      ok: false,
      status: LEASE_STATUS.STALE_LEASE,
      reason: 'stale-lease',
      code: 'STALE_LEASE',
      slotIndex,
      treeKey: slot.key,
      generation,
    };
  }

  pin(slotIndexOrLease, generationArg, ownerIdArg) {
    assertNoDualFormArgs(slotIndexOrLease, arguments.length, 'pin');
    assertLeasePool(slotIndexOrLease, this, 'pin');
    const resolved = resolveLeaseArgs(slotIndexOrLease, generationArg, ownerIdArg, 'pin');
    const slotIndex = resolved.slotIndex === 0 ? 0 : resolved.slotIndex;
    const generation = resolved.generation;
    const ownerId = assertOwnerId(resolved.ownerId, 'pin');
    assertSlotIndex(slotIndex, this._size, 'pin');
    assertSafeGeneration(generation, 'pin');
    const slot = this._slots[slotIndex];
    if (slot.state !== 'leased' || slot.generation !== generation || slot.ownerId !== ownerId) {
      throw new StaleLeaseError(`pin: stale lease for slot ${slotIndex} generation ${generation}`, { slotIndex, generation });
    }
    slot.pinCount += 1;
    this._touchSlot(slot);
    return { pinCount: slot.pinCount, pinned: true };
  }

  unpin(slotIndexOrLease, generationArg, ownerIdArg) {
    assertNoDualFormArgs(slotIndexOrLease, arguments.length, 'unpin');
    assertLeasePool(slotIndexOrLease, this, 'unpin');
    const resolved = resolveLeaseArgs(slotIndexOrLease, generationArg, ownerIdArg, 'unpin');
    const slotIndex = resolved.slotIndex === 0 ? 0 : resolved.slotIndex;
    const generation = resolved.generation;
    const ownerId = assertOwnerId(resolved.ownerId, 'unpin');
    assertSlotIndex(slotIndex, this._size, 'unpin');
    assertSafeGeneration(generation, 'unpin');
    const slot = this._slots[slotIndex];
    if (slot.state !== 'leased' || slot.generation !== generation || slot.ownerId !== ownerId) {
      throw new StaleLeaseError(`unpin: stale lease for slot ${slotIndex} generation ${generation}`, { slotIndex, generation });
    }
    if (slot.pinCount > 0) slot.pinCount -= 1;
    this._touchSlot(slot);
    this._drainQueue();
    return { pinCount: slot.pinCount, pinned: slot.pinCount > 0 };
  }

  isPinned(slotIndexOrLease, generationArg, ownerIdArg) {
    assertNoDualFormArgs(slotIndexOrLease, arguments.length, 'isPinned');
    const branded = brandedPoolOf(slotIndexOrLease);
    if (branded !== undefined && branded !== this) return false;
    const resolved = resolveLeaseArgs(slotIndexOrLease, generationArg, ownerIdArg, 'isPinned');
    const slotIndex = resolved.slotIndex === 0 ? 0 : resolved.slotIndex;
    const generation = resolved.generation;
    const ownerId = resolved.ownerId;
    assertSlotIndex(slotIndex, this._size, 'isPinned');
    if (generation !== undefined) assertSafeGeneration(generation, 'isPinned');
    if (ownerId !== undefined) assertOwnerId(ownerId, 'isPinned');
    const slot = this._slots[slotIndex];
    if (generation !== undefined && slot.generation !== generation) return false;
    if (ownerId !== undefined && slot.ownerId !== ownerId) return false;
    return slot.state === 'leased' && slot.pinCount > 0;
  }

  inspectSlot(slotIndex) {
    assertSlotIndex(slotIndex === 0 ? 0 : slotIndex, this._size, 'inspectSlot');
    const slot = this._slots[slotIndex === 0 ? 0 : slotIndex];
    return {
      slotIndex: slot.slotIndex,
      treeKey: slot.key,
      generation: slot.generation,
      state: slot.state,
      ownerId: slot.ownerId,
      pinCount: slot.pinCount,
      pinned: slot.pinCount > 0,
      lastUsedTick: slot.lastUsedTick,
    };
  }

  getSlotByKey(treeKey) {
    const slot = this._slots.find((entry) => entry.key === treeKey);
    return slot ? this.inspectSlot(slot.slotIndex) : null;
  }

  ownedTreeKeys() {
    return this._slots.filter((slot) => slot.state === 'leased').map((slot) => slot.key);
  }

  stats() {
    return {
      size: this._size,
      active: this.activeCount,
      free: this.freeCount,
      pinned: this.pinnedCount,
      queued: this._waiters.length,
      evictedLedger: this._evicted.size,
      tick: this._tick,
      ...this._stats,
    };
  }
}

function assertSlotIndex(slotIndex, size, label) {
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= size) {
    throw new RangeError(`${label}: slotIndex must be an integer in [0, ${size - 1}], got ${describeValue(slotIndex)}`);
  }
}

function abortError() {
  const error = new Error('tree_key acquireAsync aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

export function createTreeKeyPool(options = {}) {
  return new TreeKeyPool(options);
}

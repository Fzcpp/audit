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
    if (info.slotIndex !== undefined) this.slotIndex = info.slotIndex;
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
    throw new TypeError(`${label}: ownerId must be a non-empty string or a non-negative safe integer, got ${String(ownerId)}`);
  }
  return ownerId;
}

function assertPositiveInt(value, label, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${label}: expected integer in [1, ${max}], got ${value}`);
  }
  return value;
}

function normalizeStringList(value, label) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return [value];
  if (value instanceof Set) value = Array.from(value);
  if (!Array.isArray(value)) throw new TypeError(`${label}: expected string, array or Set of strings`);
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string' || value[i].length === 0) {
      throw new TypeError(`${label}[${i}]: expected non-empty string`);
    }
    out.push(value[i]);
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
  if (typeof options !== 'object') throw new TypeError('acquire options must be an object or boolean');
  return {
    pin: options.pin !== undefined ? Boolean(options.pin) : defaultPin === true,
    signal: options.signal,
  };
}

function slotIndexOf(arg) {
  if (typeof arg === 'object' && arg !== null) return arg.slotIndex;
  return arg;
}

function generationOf(arg, fallback) {
  if (typeof arg === 'object' && arg !== null) return arg.generation;
  return fallback;
}

function ownerOf(arg, fallback) {
  if (typeof arg === 'object' && arg !== null) return arg.ownerId;
  return fallback;
}

export class TreeKeyPool {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('createTreeKeyPool: options must be an object');
    }
    const prefix = options.prefix === undefined ? DEFAULT_L2_POOL_PREFIX : options.prefix;
    if (typeof prefix !== 'string' || prefix.length === 0) {
      throw new TypeError('createTreeKeyPool: prefix must be a non-empty string');
    }
    const maxSize = options.maxSize === undefined ? MAX_TREE_KEY_POOL_SIZE : options.maxSize;
    assertPositiveInt(maxSize, 'maxSize', MAX_TREE_KEY_POOL_SIZE);
    const size = options.size === undefined ? DEFAULT_L2_POOL_SIZE : options.size;
    assertPositiveInt(size, 'size', maxSize);

    const maxKeyBytes = options.maxKeyBytes !== undefined
      ? options.maxKeyBytes
      : (options.maxTreeKeyBytes === undefined ? DEFAULT_MAX_TREE_KEY_BYTES : options.maxTreeKeyBytes);
    assertPositiveInt(maxKeyBytes, 'maxKeyBytes');

    const policy = options.policy !== undefined
      ? options.policy
      : (options.fullPolicy !== undefined ? options.fullPolicy : (options.strategy !== undefined ? options.strategy : POOL_POLICIES.WAIT_QUEUE));
    if (!VALID_POLICIES.has(policy)) {
      throw new RangeError(`createTreeKeyPool: policy must be one of ${Array.from(VALID_POLICIES).join(', ')}, got ${String(policy)}`);
    }
    this._throwOnStale = options.throwOnStale === true;

    const forbiddenPrefixes = normalizeForbiddenPrefixes(options.forbiddenPrefixes);
    const reservedList = normalizeStringList(options.reservedKeys, 'reservedKeys');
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
    return { slotIndex: slot.slotIndex, treeKey: slot.key, generation: slot.generation };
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
    assertOwnerId(ownerId, 'acquire');
    const opts = normalizeAcquireOptions(options, false);
    if (opts.signal && typeof opts.signal.addEventListener === 'function' && opts.signal.aborted) {
      throw abortError();
    }
    const free = this._findFreeSlot();
    if (free !== null) {
      return this._assign(free, ownerId, opts.pin);
    }
    if (this._policy === POOL_POLICIES.EVICT_LRU) {
      const candidate = this._pickLruCandidate();
      if (candidate !== null) return this._evictAndAssign(candidate, ownerId, opts.pin);
    }
    this._stats.queueHits += 1;
    throw new PoolExhaustedError(
      `acquire: tree_key pool exhausted (size=${this._size}, policy=${this._policy}, queued=${this._waiters.length})`,
      { poolSize: this._size, queueLength: this._waiters.length },
    );
  }

  acquireAsync(ownerId, options) {
    assertOwnerId(ownerId, 'acquireAsync');
    const opts = normalizeAcquireOptions(options, false);
    const signal = opts.signal;
    if (signal && typeof signal.addEventListener === 'function' && signal.aborted) {
      return Promise.reject(abortError());
    }
    if (this._waiters.length === 0) {
      try {
        return Promise.resolve(this.acquire(ownerId, opts));
      } catch (error) {
        if (!(error instanceof PoolExhaustedError)) return Promise.reject(error);
      }
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        ownerId,
        pin: opts.pin,
        resolve,
        reject,
        signal: signal && typeof signal.addEventListener === 'function' ? signal : null,
        onAbort: null,
      };
      if (waiter.signal) {
        waiter.onAbort = () => {
          const idx = this._waiters.indexOf(waiter);
          if (idx !== -1) this._waiters.splice(idx, 1);
          reject(abortError());
        };
        waiter.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this._waiters.push(waiter);
    });
  }

  _drainQueue() {
    while (this._waiters.length > 0) {
      const free = this._findFreeSlot();
      if (free === null) break;
      const waiter = this._waiters.shift();
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      const lease = this._assign(free, waiter.ownerId, waiter.pin);
      waiter.resolve(lease);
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
    const slotIndex = slotIndexOf(slotIndexOrLease);
    const generation = generationOf(slotIndexOrLease, generationArg);
    const ownerId = ownerOf(slotIndexOrLease, ownerIdArg);
    assertSlotIndex(slotIndex, this._size, 'release');
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new RangeError(`release: generation must be a positive integer, got ${generation}`);
    }
    assertOwnerId(ownerId, 'release');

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

  checkLease(slotIndex, generation, ownerId) {
    assertSlotIndex(slotIndex, this._size, 'checkLease');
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

  touch(slotIndex, generation, ownerId) {
    const status = this.checkLease(slotIndex, generation, ownerId);
    if (!status.ok) return status;
    this._touchSlot(this._slots[slotIndex]);
    return { ok: true, status: LEASE_STATUS.OK, slotIndex, treeKey: status.treeKey, generation };
  }

  assertLease(slotIndex, generation, ownerId) {
    const status = this.checkLease(slotIndex, generation, ownerId);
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

  pin(slotIndexOrLease, generationArg, ownerIdArg) {
    const slotIndex = slotIndexOf(slotIndexOrLease);
    const generation = generationOf(slotIndexOrLease, generationArg);
    const ownerId = ownerOf(slotIndexOrLease, ownerIdArg);
    assertSlotIndex(slotIndex, this._size, 'pin');
    const slot = this._slots[slotIndex];
    if (slot.state !== 'leased' || slot.generation !== generation || (ownerId !== undefined && slot.ownerId !== ownerId)) {
      throw new StaleLeaseError(`pin: stale lease for slot ${slotIndex} generation ${generation}`, { slotIndex, generation });
    }
    slot.pinCount += 1;
    this._touchSlot(slot);
    return { pinCount: slot.pinCount, pinned: true };
  }

  unpin(slotIndexOrLease, generationArg, ownerIdArg) {
    const slotIndex = slotIndexOf(slotIndexOrLease);
    const generation = generationOf(slotIndexOrLease, generationArg);
    const ownerId = ownerOf(slotIndexOrLease, ownerIdArg);
    assertSlotIndex(slotIndex, this._size, 'unpin');
    const slot = this._slots[slotIndex];
    if (slot.state !== 'leased' || slot.generation !== generation || (ownerId !== undefined && slot.ownerId !== ownerId)) {
      throw new StaleLeaseError(`unpin: stale lease for slot ${slotIndex} generation ${generation}`, { slotIndex, generation });
    }
    if (slot.pinCount > 0) slot.pinCount -= 1;
    this._touchSlot(slot);
    this._drainQueue();
    return { pinCount: slot.pinCount, pinned: slot.pinCount > 0 };
  }

  isPinned(slotIndex, generation) {
    assertSlotIndex(slotIndex, this._size, 'isPinned');
    const slot = this._slots[slotIndex];
    if (generation !== undefined && slot.generation !== generation) return false;
    return slot.state === 'leased' && slot.pinCount > 0;
  }

  inspectSlot(slotIndex) {
    assertSlotIndex(slotIndex, this._size, 'inspectSlot');
    const slot = this._slots[slotIndex];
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
    throw new RangeError(`${label}: slotIndex must be an integer in [0, ${size - 1}], got ${slotIndex}`);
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

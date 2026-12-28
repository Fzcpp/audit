export const DEFAULT_MAX_ENTRIES = 4096;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isWeakKeySafe(value) {
  if (value !== null && typeof value === 'object') return true;
  if (typeof value === 'function') return true;
  if (typeof value === 'symbol') {
    if (Symbol.keyFor(value) !== undefined) return false;
    try {
      new WeakMap().set(value, null);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

const symbolIds = new WeakMap();
const symbolIdFallback = new Map();
let nextSymbolId = 0;

function symbolIdentity(symbol) {
  const registered = Symbol.keyFor(symbol);
  if (registered !== undefined) return `g:${JSON.stringify(registered)}`;
  let id = symbolIdFallback.get(symbol);
  if (id !== undefined) return `l:${id}`;
  try {
    id = symbolIds.get(symbol);
  } catch {
    id = undefined;
  }
  if (id === undefined) {
    nextSymbolId += 1;
    id = nextSymbolId;
    try {
      symbolIds.set(symbol, id);
    } catch {
      symbolIdFallback.set(symbol, id);
    }
  }
  return `l:${id}`;
}

const functionIds = new WeakMap();
let nextFunctionId = 0;

function functionIdentity(fn) {
  let id = functionIds.get(fn);
  if (id === undefined) {
    nextFunctionId += 1;
    id = nextFunctionId;
    functionIds.set(fn, id);
  }
  return `#${id}:${JSON.stringify(fn.name || '')}`;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function stableSerialize(value, seen) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string') return `s${JSON.stringify(value)}`;
  if (t === 'number') {
    if (Number.isNaN(value)) return 'nNaN';
    if (value === Infinity) return 'nInfinity';
    if (value === -Infinity) return 'n-Infinity';
    if (Object.is(value, -0)) return 'n-0';
    return `n${JSON.stringify(value)}`;
  }
  if (t === 'boolean') return value ? 'btrue' : 'bfalse';
  if (t === 'bigint') return `B${value.toString()}n`;
  if (t === 'undefined') return 'undefined';
  if (t === 'symbol') return `y${symbolIdentity(value)}`;
  if (t === 'function') return `f${functionIdentity(value)}`;
  if (!seen) seen = new Set();
  if (seen.has(value)) throw new TypeError('normalizeMatchCacheKey: circular reference');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let i = 0; i < value.length; i += 1) {
        parts.push(Object.prototype.hasOwnProperty.call(value, i) ? stableSerialize(value[i], seen) : 'H');
      }
      return `a${value.length}:[${parts.join(',')}]`;
    }
    if (value instanceof Set) {
      const items = Array.from(value)
        .map((item) => stableSerialize(item, new Set(seen)))
        .sort();
      return `S{${items.join(',')}}`;
    }
    if (value instanceof Map) {
      const entries = Array.from(value.entries())
        .map(
          ([k, v]) => `${stableSerialize(k, new Set(seen))}=>${stableSerialize(v, new Set(seen))}`,
        )
        .sort();
      return `M{${entries.join(',')}}`;
    }
    if (value instanceof Date) {
      const ms = value.getTime();
      return `D${Number.isNaN(ms) ? 'NaN' : ms}`;
    }
    if (value instanceof RegExp) {
      return `R${JSON.stringify(value.source)}:${JSON.stringify(value.flags)}`;
    }
    if (ArrayBuffer.isView(value)) {
      let bytes;
      if (value instanceof DataView) {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      } else {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
      const ctorName = value.constructor && value.constructor.name ? value.constructor.name : 'View';
      return `V${JSON.stringify(ctorName)}:${bytesToHex(bytes)}`;
    }
    if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)) {
      return `P${bytesToHex(new Uint8Array(value))}`;
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      parts.push(`${JSON.stringify(k)}:${stableSerialize(value[k], seen)}`);
    }
    const symbolKeys = Object.getOwnPropertySymbols(value)
      .filter((symbol) => Object.prototype.propertyIsEnumerable.call(value, symbol))
      .map((symbol) => ({ symbol, text: symbolIdentity(symbol) }))
      .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    for (const { symbol, text } of symbolKeys) {
      parts.push(`yk${text}:${stableSerialize(value[symbol], seen)}`);
    }
    let ctorName = '';
    try {
      ctorName = value.constructor && value.constructor.name ? value.constructor.name : '';
    } catch {
      ctorName = '';
    }
    const prefix = ctorName && ctorName !== 'Object' ? `${ctorName}({` : '{';
    return `${prefix}${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function primitiveCacheKey(value) {
  if (typeof value === 'string') return `s:${value}`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'n:NaN';
    if (value === Infinity) return 'n:Infinity';
    if (value === -Infinity) return 'n:-Infinity';
    if (Object.is(value, -0)) return 'n:-0';
    return `n:${value}`;
  }
  if (typeof value === 'boolean') return `b:${value}`;
  if (typeof value === 'bigint') return `bi:${value.toString()}`;
  if (typeof value === 'symbol') return `y${symbolIdentity(value)}`;
  return stableSerialize(value, undefined);
}

export function normalizeMatchCacheKey(value) {
  if (value !== null && typeof value === 'object') return stableSerialize(value, undefined);
  return primitiveCacheKey(value);
}

export function createMatchCache(options = {}) {
  const opts = options || {};
  const maxEntries = opts.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : opts.maxEntries;
  if (typeof maxEntries !== 'number' || !Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError(`createMatchCache: maxEntries must be a positive integer, got ${String(maxEntries)}`);
  }
  const normalizeKey = typeof opts.normalizeKey === 'function' ? opts.normalizeKey : null;

  let objectCache = new WeakMap();
  const lruMap = new Map();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  function touchLru(mapKey, value) {
    lruMap.delete(mapKey);
    lruMap.set(mapKey, value);
  }

  function resolveMapKey(key) {
    if (normalizeKey) {
      const mapKey = normalizeKey(key);
      if (mapKey !== null && typeof mapKey === 'object') return stableSerialize(mapKey, undefined);
      return primitiveCacheKey(mapKey);
    }
    return primitiveCacheKey(key);
  }

  function useWeakRoute(key) {
    return !normalizeKey && isWeakKeySafe(key);
  }

  function get(key) {
    if (useWeakRoute(key)) {
      if (objectCache.has(key)) {
        hits += 1;
        return objectCache.get(key);
      }
      misses += 1;
      return undefined;
    }
    const mapKey = resolveMapKey(key);
    if (lruMap.has(mapKey)) {
      const v = lruMap.get(mapKey);
      touchLru(mapKey, v);
      hits += 1;
      return v;
    }
    misses += 1;
    return undefined;
  }

  function set(key, value) {
    if (useWeakRoute(key)) {
      objectCache.set(key, value);
      return value;
    }
    touchLru(resolveMapKey(key), value);
    while (lruMap.size > maxEntries) {
      const oldestKey = lruMap.keys().next().value;
      lruMap.delete(oldestKey);
      evictions += 1;
    }
    return value;
  }

  function has(key) {
    if (useWeakRoute(key)) return objectCache.has(key);
    return lruMap.has(resolveMapKey(key));
  }

  function deleteKey(key) {
    if (useWeakRoute(key)) return objectCache.delete(key);
    return lruMap.delete(resolveMapKey(key));
  }

  function clear() {
    lruMap.clear();
    objectCache = new WeakMap();
    hits = 0;
    misses = 0;
    evictions = 0;
  }

  function stats() {
    return {
      hits,
      misses,
      evictions,
      size: lruMap.size,
    };
  }

  return {
    maxEntries,
    get,
    set,
    has,
    delete: deleteKey,
    clear,
    stats,
  };
}

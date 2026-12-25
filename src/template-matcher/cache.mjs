export const DEFAULT_MAX_ENTRIES = 4096;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function stableSerialize(value, seen) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string') return JSON.stringify(value);
  if (t === 'number') {
    if (Number.isNaN(value)) return 'n:NaN';
    if (value === Infinity) return 'n:Infinity';
    if (value === -Infinity) return 'n:-Infinity';
    if (Object.is(value, -0)) return 'n:-0';
    return JSON.stringify(value);
  }
  if (t === 'boolean') return JSON.stringify(value);
  if (t === 'bigint') return `${value.toString()}n`;
  if (t === 'undefined') return 'undefined';
  if (t === 'symbol') return `symbol:${String(value)}`;
  if (t === 'function') return `function:${value.name || ''}`;
  if (!seen) seen = new Set();
  if (seen.has(value)) throw new TypeError('normalizeMatchCacheKey: circular reference');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableSerialize(item, seen)).join(',')}]`;
    }
    if (value instanceof Set) {
      const items = Array.from(value).map((item) => stableSerialize(item, new Set(seen)));
      items.sort();
      return `Set(${items.join(',')})`;
    }
    if (value instanceof Map) {
      const entries = Array.from(value.entries()).map(
        ([k, v]) => `${stableSerialize(k, new Set(seen))}:${stableSerialize(v, new Set(seen))}`,
      );
      entries.sort();
      return `Map(${entries.join(',')})`;
    }
    if (value instanceof Date) {
      const ms = value.getTime();
      return `Date(${Number.isNaN(ms) ? 'NaN' : ms})`;
    }
    if (value instanceof RegExp) {
      return `RegExp(${JSON.stringify(value.source)}:${value.flags})`;
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      if (typeof value[k] === 'function') continue;
      parts.push(`${JSON.stringify(k)}:${stableSerialize(value[k], seen)}`);
    }
    const symbolKeys = Object.getOwnPropertySymbols(value)
      .filter((symbol) => Object.prototype.propertyIsEnumerable.call(value, symbol))
      .sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
    for (const symbol of symbolKeys) {
      if (typeof value[symbol] !== 'function') {
        parts.push(`symbol:${JSON.stringify(String(symbol))}:${stableSerialize(value[symbol], seen)}`);
      }
    }
    const ctorName = value.constructor && value.constructor.name ? value.constructor.name : '';
    const prefix = ctorName && ctorName !== 'Object' ? `${ctorName}(` : '{';
    const suffix = ctorName && ctorName !== 'Object' ? ')' : '}';
    return `${prefix}${parts.join(',')}${suffix}`;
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
  if (typeof value === 'symbol') return `sym:${String(value)}`;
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
  const symbolCache = new Map();
  const lruMap = new Map();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  function touchLru(key, value) {
    lruMap.delete(key);
    lruMap.set(key, value);
  }

  function resolveMapKey(key) {
    const mapKey = normalizeKey ? normalizeKey(key) : key;
    if (mapKey !== null && typeof mapKey === 'object') return normalizeMatchCacheKey(mapKey);
    return primitiveCacheKey(mapKey);
  }

  function get(key) {
    if (typeof key === 'symbol' && !normalizeKey) {
      if (symbolCache.has(key)) {
        hits += 1;
        return symbolCache.get(key);
      }
      misses += 1;
      return undefined;
    }
    if (isObjectLike(key) && !normalizeKey) {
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
    if (typeof key === 'symbol' && !normalizeKey) {
      symbolCache.set(key, value);
      return value;
    }
    if (isObjectLike(key) && !normalizeKey) {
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
    if (typeof key === 'symbol' && !normalizeKey) return symbolCache.has(key);
    if (isObjectLike(key) && !normalizeKey) return objectCache.has(key);
    return lruMap.has(resolveMapKey(key));
  }

  function deleteKey(key) {
    if (typeof key === 'symbol' && !normalizeKey) return symbolCache.delete(key);
    if (isObjectLike(key) && !normalizeKey) return objectCache.delete(key);
    return lruMap.delete(resolveMapKey(key));
  }

  function clear() {
    lruMap.clear();
    symbolCache.clear();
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

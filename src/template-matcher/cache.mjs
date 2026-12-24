export const DEFAULT_MAX_ENTRIES = 4096;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function stableSerialize(value, seen) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string') return JSON.stringify(value);
  if (t === 'number' || t === 'boolean') return JSON.stringify(value);
  if (t === 'bigint') return `${value.toString()}n`;
  if (t === 'undefined') return 'undefined';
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
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      if (typeof value[k] === 'function') continue;
      parts.push(`${JSON.stringify(k)}:${stableSerialize(value[k], seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function normalizeMatchCacheKey(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return String(value);
  return stableSerialize(value, undefined);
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

  function touchLru(key, value) {
    lruMap.delete(key);
    lruMap.set(key, value);
  }

  function get(key) {
    if (isObjectLike(key)) {
      if (objectCache.has(key)) {
        hits += 1;
        return objectCache.get(key);
      }
      misses += 1;
      return undefined;
    }
    const mapKey = normalizeKey ? normalizeKey(key) : key;
    if (mapKey !== null && typeof mapKey === 'object') {
      const strKey = normalizeMatchCacheKey(mapKey);
      if (lruMap.has(strKey)) {
        const v = lruMap.get(strKey);
        touchLru(strKey, v);
        hits += 1;
        return v;
      }
      misses += 1;
      return undefined;
    }
    const keyValue = typeof mapKey === 'string' ? mapKey : String(mapKey);
    if (lruMap.has(keyValue)) {
      const v = lruMap.get(keyValue);
      touchLru(keyValue, v);
      hits += 1;
      return v;
    }
    misses += 1;
    return undefined;
  }

  function set(key, value) {
    if (isObjectLike(key)) {
      objectCache.set(key, value);
      return value;
    }
    const mapKey = normalizeKey ? normalizeKey(key) : key;
    if (mapKey !== null && typeof mapKey === 'object') {
      const strKey = normalizeMatchCacheKey(mapKey);
      touchLru(strKey, value);
    } else {
      const keyValue = typeof mapKey === 'string' ? mapKey : String(mapKey);
      touchLru(keyValue, value);
    }
    while (lruMap.size > maxEntries) {
      const oldestKey = lruMap.keys().next().value;
      lruMap.delete(oldestKey);
      evictions += 1;
    }
    return value;
  }

  function has(key) {
    if (isObjectLike(key)) return objectCache.has(key);
    const mapKey = normalizeKey ? normalizeKey(key) : key;
    if (mapKey !== null && typeof mapKey === 'object') return lruMap.has(normalizeMatchCacheKey(mapKey));
    return lruMap.has(typeof mapKey === 'string' ? mapKey : String(mapKey));
  }

  function deleteKey(key) {
    if (isObjectLike(key)) return objectCache.delete(key);
    const mapKey = normalizeKey ? normalizeKey(key) : key;
    if (mapKey !== null && typeof mapKey === 'object') return lruMap.delete(normalizeMatchCacheKey(mapKey));
    return lruMap.delete(typeof mapKey === 'string' ? mapKey : String(mapKey));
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

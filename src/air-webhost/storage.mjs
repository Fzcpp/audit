/**
 * In-memory Web Storage implementation (Map-backed, insertion ordered) and
 * resolver for an injected host localStorage implementation.
 *
 * WHATWG Storage surface: length / key(index) / getItem(key) /
 * setItem(key, value) / removeItem(key) / clear(), reached by games through
 * host.localStorage and host.sessionStorage (host.mjs wires these in as
 * window.localStorage / window.sessionStorage). This module also resolves
 * an injected storage-like implementation or a plain-object seed.
 *
 * Conversion contract (fail-closed, ADR-038 F2): primitive values (string,
 * number, boolean, bigint, symbol, null, undefined) convert via String()
 * without throwing; object/function keys and values go through String()
 * inside a fail-closed catch, so a throwing toString/toPrimitive/valueOf or
 * a null-prototype object without toString throws WebStorageFailClosedError
 * with code 'WEBHOST_STORAGE_STRING_COERCE_FAILED' and `cause`. key(index)
 * coercion failures throw 'WEBHOST_STORAGE_INDEX_COERCE_FAILED', and seed
 * property getter failures throw 'WEBHOST_STORAGE_SEED_GETTER_FAILED'.
 * Missing keys return null (strict), never undefined, and "" is a stored
 * value distinct from missing.
 *
 * Named access (storage.foo) goes through a Proxy: reads, writes,
 * deletes, the `in` operator, Object.defineProperty() and enumeration
 * resolve stored keys exactly as the WHATWG named getter/setter/deleter
 * and legacy-platform-object [[OwnPropertyKeys]]/[[DefineOwnProperty]]
 * do. Only the six Storage built-in names (length, key, getItem,
 * setItem, removeItem, clear) always win over stored keys under the
 * same name; every other string name — including inherited names such
 * as __proto__, toString and constructor — goes to the backing map, so
 * a named write to such a name is never swallowed by the prototype
 * chain and never mutates the prototype. When no key is stored under
 * such a name, reads fall through to the prototype chain (inherited
 * members, or undefined for ordinary missing names).
 *
 * Object.preventExtensions()/seal()/freeze() are handled by a
 * preventExtensions trap that first materializes stored keys as real
 * own properties on the (still extensible) target and only then marks
 * the target non-extensible. Reporting those keys from the target
 * itself keeps every Proxy invariant satisfied, so freezing or sealing
 * a non-empty storage completes without TypeError and the stored keys
 * stay enumerable. After that, named writes/deletes of new keys are
 * rejected like writes to a frozen plain object, while the
 * getItem/setItem/removeItem methods keep operating on the backing map
 * (keys added that way are not reported as own properties, a
 * Proxy-invariant limitation).
 */

class WebStorageFailClosedError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.name = 'WebStorageFailClosedError';
    this.code = code;
    if (cause !== undefined && this.cause === undefined) this.cause = cause;
  }
}

function safeDomString(value) {
  const type = typeof value;
  if (type === 'string') return value;
  if (value === null || type === 'number' || type === 'boolean' || type === 'bigint' || type === 'symbol' || type === 'undefined') {
    return String(value);
  }
  try {
    return String(value);
  } catch (err) {
    throw new WebStorageFailClosedError('WEBHOST_STORAGE_STRING_COERCE_FAILED', 'storage key/value String() coercion failed', err);
  }
}

function toStorageIndex(index) {
  let n;
  try {
    n = Number(index);
  } catch (err) {
    throw new WebStorageFailClosedError('WEBHOST_STORAGE_INDEX_COERCE_FAILED', 'storage.key() index Number() coercion failed', err);
  }
  if (!Number.isFinite(n)) return null;
  return Math.trunc(n) >>> 0;
}

// The six Storage built-ins always win over stored keys of the same name.
// A switch avoids a Set allocation plus hash lookup on every named access
// through the proxy traps below (per-frame storage reads by games).
function isBuiltinStorageName(prop) {
  switch (prop) {
    case 'length':
    case 'key':
    case 'getItem':
    case 'setItem':
    case 'removeItem':
    case 'clear':
      return true;
    default:
      return false;
  }
}

/**
 * @param {object|Map|Array<[string,string]>} [initial]
 */
export function createMemoryStorage(initial) {
  const map = new Map();
  // Insertion-ordered key list cache for key(i): rebuilt on first use
  // after any structural mutation (new key set, delete, clear). Setting
  // an existing key keeps its position, so it does not invalidate.
  let keysCache = null;
  const invalidateKeys = () => { keysCache = null; };
  const seed = (key, value) => {
    map.set(safeDomString(key), safeDomString(value));
  };
  if (initial instanceof Map) {
    for (const [k, v] of initial) seed(k, v);
  } else if (Array.isArray(initial)) {
    for (const pair of initial) {
      if (Array.isArray(pair) && pair.length >= 2) seed(pair[0], pair[1]);
    }
  } else if (initial && typeof initial === 'object') {
    // Reflect.ownKeys (not Object.keys) so an own enumerable __proto__
    // data property (e.g. from JSON.parse) is seeded too; a literal
    // { __proto__: v } never creates one — it sets the prototype — so
    // there is nothing to seed for that spelling.
    for (const key of Reflect.ownKeys(initial)) {
      if (typeof key !== 'string') continue;
      let value;
      try {
        value = initial[key];
      } catch (err) {
        throw new WebStorageFailClosedError('WEBHOST_STORAGE_SEED_GETTER_FAILED', `storage seed property "${key}" getter threw`, err);
      }
      seed(key, value);
    }
  }
  const storage = {};
  Object.defineProperty(storage, 'length', {
    enumerable: true,
    configurable: true,
    get() { return map.size; },
  });
  storage.key = function key(index) {
    const i = toStorageIndex(index);
    if (i === null || i >= map.size) return null;
    if (keysCache === null) keysCache = [...map.keys()];
    return i < keysCache.length ? keysCache[i] : null;
  };
  storage.getItem = function getItem(key) {
    const k = safeDomString(key);
    const value = map.get(k);
    return value === undefined ? null : value;
  };
  storage.setItem = function setItem(key, value) {
    const k = safeDomString(key);
    if (!map.has(k)) invalidateKeys();
    map.set(k, safeDomString(value));
  };
  storage.removeItem = function removeItem(key) {
    if (map.delete(safeDomString(key))) invalidateKeys();
  };
  storage.clear = function clear() {
    map.clear();
    invalidateKeys();
  };
  const isBuiltin = (prop) => typeof prop === 'string' && isBuiltinStorageName(prop);
  // Stored values are always strings, so a miss reads back undefined and
  // the stored '' stays distinguishable from a missing key.
  const stored = (key) => {
    const value = map.get(key);
    return value === undefined ? null : value;
  };
  const hasStored = (key) => map.has(key);
  const materializeStoredKeys = (target) => {
    if (!Object.isExtensible(target)) {
      // A post-freeze setItem() added a key after the target was
      // already non-extensible; a second freeze cannot add it as an
      // own property, so it stays map-only (unreported) — see header.
      return;
    }
    for (const [key, value] of map) {
      if (isBuiltin(key) || Object.prototype.hasOwnProperty.call(target, key)) continue;
      // defineProperty (not assignment) so a stored __proto__ key becomes
      // a real data property instead of invoking the prototype setter.
      Object.defineProperty(target, key, {
        value, writable: true, enumerable: true, configurable: true,
      });
    }
  };
  return new Proxy(storage, {
    get(target, prop) {
      if (typeof prop === 'string' && !isBuiltin(prop)) {
        const value = map.get(prop);
        if (value !== undefined) return value;
      }
      if (prop === '__proto__') {
        // Reflect.get would invoke the inherited __proto__ accessor and
        // return the prototype; an unstated __proto__ named read is a
        // missing stored key, so report undefined without touching the
        // prototype chain. (A stored __proto__ key was handled above.)
        return undefined;
      }
      return Reflect.get(target, prop);
    },
    set(target, prop, value) {
      if (typeof prop === 'string' && !isBuiltin(prop)) {
        const own = Reflect.getOwnPropertyDescriptor(target, prop);
        if (own && 'value' in own && !own.writable) return false;
        if (!Object.isExtensible(target) && !own) return false;
        storage.setItem(prop, value);
        return true;
      }
      if (typeof prop === 'string') return true;
      return Reflect.set(target, prop, value);
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'string' && !isBuiltin(prop)) {
        if (Object.prototype.hasOwnProperty.call(target, prop)) {
          return Reflect.deleteProperty(target, prop);
        }
        if (!Object.isExtensible(target)) {
          // A stored key not materialized on the target (added via
          // setItem after preventExtensions) cannot be deleted by name.
          return !hasStored(prop);
        }
        storage.removeItem(prop);
        return true;
      }
      if (typeof prop === 'string') return true;
      return Reflect.deleteProperty(target, prop);
    },
    defineProperty(target, prop, descriptor) {
      if (typeof prop === 'string' && !isBuiltin(prop)) {
        const own = Reflect.getOwnPropertyDescriptor(target, prop);
        if (own) return Reflect.defineProperty(target, prop, descriptor);
        if (!Object.isExtensible(target)) return false;
        if (!('value' in descriptor) || 'get' in descriptor || 'set' in descriptor) {
          return false;
        }
        storage.setItem(prop, descriptor.value);
        // Materialize only when something about the definition cannot
        // be honoured by the map alone: freeze/seal will later make
        // this property non-configurable/non-writable on the target,
        // and a trap that claimed a configurable:true definition for a
        // property the target lacks would trip the Proxy invariant at
        // that point. Plain extensible definitions stay map-only so
        // they remain deletable/settable by name.
        const freezeLike = descriptor.configurable === false || descriptor.writable === false;
        if (freezeLike) {
          Object.defineProperty(target, prop, {
            value: stored(prop),
            writable: descriptor.writable !== false,
            enumerable: descriptor.enumerable !== false,
            configurable: descriptor.configurable === false ? false : true,
          });
        }
        return true;
      }
      if (typeof prop === 'string') {
        // Built-ins exist as real own properties on the target. Delegate
        // so Object.seal()/freeze() can make them non-configurable
        // without tripping the Proxy defineProperty invariant (a trap
        // may not claim success for a non-configurable definition that
        // the target does not reflect); plain assignment still cannot
        // shadow them (see the set trap).
        return Reflect.defineProperty(target, prop, descriptor);
      }
      return Reflect.defineProperty(target, prop, descriptor);
    },
    preventExtensions(target) {
      materializeStoredKeys(target);
      return Reflect.preventExtensions(target);
    },
    ownKeys(target) {
      const own = Reflect.ownKeys(target);
      if (!Object.isExtensible(target)) return own;
      // M14：直接迭代 map 键，一次取全量键，替代逐下标 key(i) 的 O(n²) 扫描（键序不变）。
      const keys = [];
      for (const key of map.keys()) {
        if (!isBuiltin(key) && !Object.prototype.hasOwnProperty.call(target, key)) {
          keys.push(key);
        }
      }
      return keys.length === 0 ? own : [...keys, ...own];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'string' && !isBuiltin(prop)
        && !Object.isExtensible(target)
        && !Object.prototype.hasOwnProperty.call(target, prop)) {
        // Non-extensible target (post-freeze/seal): a stored key that
        // was never materialized cannot be reported as an own property
        // — the Proxy invariant would require it to exist on the
        // target. It stays reachable via getItem()/key()/length only.
        return undefined;
      }
      if (typeof prop === 'string' && !isBuiltin(prop)
        && !Object.prototype.hasOwnProperty.call(target, prop)) {
        const value = stored(prop);
        if (value !== null) {
          return { value, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    has(target, prop) {
      if (typeof prop === 'string' && !isBuiltin(prop) && map.get(prop) !== undefined) {
        return true;
      }
      if (prop === '__proto__') return false;
      return Reflect.has(target, prop);
    },
  });
}

function isStorageLike(value) {
  return !!value && typeof value === 'object'
    && typeof value.getItem === 'function'
    && typeof value.setItem === 'function'
    && typeof value.removeItem === 'function';
}

function resolveStorage(options, env, name) {
  const opts = options && typeof options === 'object' ? options : {};
  if (isStorageLike(opts[name])) return opts[name];
  if (env && isStorageLike(env[name])) return env[name];
  let seed;
  if (opts[name] !== undefined && !isStorageLike(opts[name])) seed = opts[name];
  else if (env && env[name] !== undefined && !isStorageLike(env[name])) seed = env[name];
  return createMemoryStorage(seed);
}

/**
 * Resolve localStorage: explicit injected implementation -> env.localStorage ->
 * in-memory fallback. Plain object initial content is accepted as a seed.
 * @param {object} options
 * @param {object} env
 */
export function resolveLocalStorage(options, env) {
  return resolveStorage(options, env, 'localStorage');
}

/**
 * Resolve sessionStorage with the same injection/seed rules as localStorage,
 * backed by its own memory store so the two areas stay isolated.
 * @param {object} options
 * @param {object} env
 */
export function resolveSessionStorage(options, env) {
  return resolveStorage(options, env, 'sessionStorage');
}

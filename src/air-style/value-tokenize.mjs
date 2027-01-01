/**
 * Pure CSS value token splitting leaves: splitValueTokens and splitTopLevel.
 * Pure string functions (no imports, no host globals, browser / wx safe);
 * shared by the air-style value parsers and re-exported by the air-style values module.
 *
 * Hotpath: results are memoized in module-level bounded Maps (<= CACHE_LIMIT entries
 * each). Callers always receive a fresh shallow copy, so mutating a returned array
 * cannot pollute the cache.
 */

const CACHE_LIMIT = 512;
const valueTokenCache = new Map();
const topLevelCache = new Map();

function cacheSet(cache, key, tokens) {
  if (cache.size >= CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, tokens);
}

function splitValueTokensUncached(text) {
  const tokens = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function splitTopLevelUncached(text, sep) {
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * Split whitespace-separated tokens while respecting parentheses and quotes.
 * @param {string} text
 * @returns {string[]}
 */
export function splitValueTokens(text) {
  if (typeof text !== 'string') return [];
  const cached = valueTokenCache.get(text);
  if (cached !== undefined) return cached.slice();
  const tokens = splitValueTokensUncached(text);
  cacheSet(valueTokenCache, text, tokens);
  return tokens.slice();
}

/**
 * Split a string on a single-character separator at top level only.
 * @param {string} text
 * @param {string} sep
 * @returns {string[]}
 */
export function splitTopLevel(text, sep) {
  if (typeof text !== 'string') return [];
  if (typeof sep !== 'string') return splitTopLevelUncached(text, sep);
  const key = `${sep.length}:${sep}${text}`;
  const cached = topLevelCache.get(key);
  if (cached !== undefined) return cached.slice();
  const out = splitTopLevelUncached(text, sep);
  cacheSet(topLevelCache, key, out);
  return out.slice();
}

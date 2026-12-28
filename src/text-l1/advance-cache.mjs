const ANY_FONT = Object.freeze({ slot: 'any-font' });
const CODE_POINT_RADIX = 0x110000;
const MAX_CODE_POINT = 0x10ffff;
const DEFAULT_CHAR_CAPACITY = 8192;
const DEFAULT_RUN_CAPACITY = 2048;
const DEFAULT_KERNING_CAPACITY = 8192;

export const ADVANCE_CACHE_DEFAULTS = Object.freeze({
  charCapacity: DEFAULT_CHAR_CAPACITY,
  runCapacity: DEFAULT_RUN_CAPACITY,
  kerningCapacity: DEFAULT_KERNING_CAPACITY,
});

// Generation sources that advance their live epoch on every read (a
// read-counting cache-busting source, e.g. FontShaper.toAdvanceResolver's
// default) publish a stable logical snapshot under this key so
// generationTag() can compare runs without consuming the counter.
export const STABLE_GENERATION_SNAPSHOT = Symbol.for('audit.text-l1.stableGenerationSnapshot');

export function normalizeCodePoint(value) {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && value <= MAX_CODE_POINT) return value + 0;
    return -1;
  }
  if (typeof value === 'string' && value.length > 0) {
    const cp = value.codePointAt(0);
    return cp !== undefined && cp <= MAX_CODE_POINT ? cp : -1;
  }
  return -1;
}

export function kerningPairKey(leftCodePoint, rightCodePoint) {
  const l = normalizeCodePoint(leftCodePoint);
  const r = normalizeCodePoint(rightCodePoint);
  if (l < 0 || r < 0) throw new RangeError('invalid kerning pair code points');
  return l * CODE_POINT_RADIX + r + 0;
}

const MAX_PAIR_KEY = MAX_CODE_POINT * CODE_POINT_RADIX + MAX_CODE_POINT;

export function splitKerningPairKey(pairKey) {
  if (typeof pairKey !== 'number' && typeof pairKey !== 'string') {
    throw new RangeError('invalid numeric pairKey');
  }
  const key = Number(pairKey);
  if (!Number.isSafeInteger(key) || key < 0 || key > MAX_PAIR_KEY) throw new RangeError(`invalid numeric pairKey ${pairKey}`);
  const left = Math.floor(key / CODE_POINT_RADIX);
  const right = key - left * CODE_POINT_RADIX;
  return [left, right];
}

export function numericOrUndefined(value) {
  try {
    if (value != null && typeof value === 'object') {
      if (value.delta !== undefined) value = value.delta;
      else if (value.advance !== undefined) value = value.advance;
      else if (value.width !== undefined) value = value.width;
      else if (value.value !== undefined) value = value.value;
    }
    if (typeof value === 'string' && value.trim() !== '') value = Number(value);
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function parsePairKeyString(key) {
  if (typeof key !== 'string' || key.length === 0) return null;
  const separators = [':', ',', '\0', '/'];
  for (let s = 0; s < separators.length; s += 1) {
    const sep = separators[s];
    const idx = key.indexOf(sep);
    if (idx > 0) {
      const leftPart = key.slice(0, idx);
      const rightPart = key.slice(idx + sep.length);
      try {
        if (/^\d+$/.test(leftPart) && /^\d+$/.test(rightPart)) {
          return kerningPairKey(Number(leftPart), Number(rightPart));
        }
        const leftIsChar = !/^\d+$/.test(leftPart) && Array.from(leftPart).length === 1;
        const rightIsChar = !/^\d+$/.test(rightPart) && Array.from(rightPart).length === 1;
        if (leftIsChar && rightIsChar) {
          return kerningPairKey(leftPart.codePointAt(0), rightPart.codePointAt(0));
        }
      } catch {
        return null;
      }
      return null;
    }
  }
  try {
    if (Array.from(key).length === 2) {
      return kerningPairKey(key.codePointAt(0), key.codePointAt(key.codePointAt(0) > 0xffff ? 2 : 1));
    }
  } catch {
    return null;
  }
  return null;
}

function insertKernEntry(target, fontKeyId, pairKey, rawValue) {
  const value = numericOrUndefined(rawValue);
  if (value === undefined || pairKey === null || pairKey === undefined) return;
  if (typeof pairKey !== 'number' || !Number.isSafeInteger(pairKey) || pairKey < 0 || pairKey > MAX_PAIR_KEY) return;
  let map = target.get(fontKeyId);
  if (!map) {
    map = new Map();
    target.set(fontKeyId, map);
  }
  map.set(pairKey, value);
}

export function buildKerningIndex(input) {
  const index = new Map();
  if (input == null) return index;
  let isMapLike = false;
  try { isMapLike = input instanceof Map || (typeof safeGet(input, 'get') === 'function' && typeof safeGet(input, 'forEach') === 'function'); } catch { isMapLike = false; }
  if (isMapLike) {
    try {
    input.forEach((v, k) => {
      if (v instanceof Map) {
        for (const [ik, iv] of v) {
          if (iv instanceof Map) {
            for (const [jk, jv] of iv) {
              const r = normalizeCodePoint(jk);
              const l = normalizeCodePoint(ik);
              if (l >= 0 && r >= 0) insertKernEntry(index, k, l * CODE_POINT_RADIX + r, jv);
            }
          } else {
            const strPair = typeof ik === 'string' ? parsePairKeyString(ik) : null;
            if (strPair !== null) {
              insertKernEntry(index, k, strPair, iv);
            } else if (typeof ik === 'number' && Number.isInteger(ik) && ik >= CODE_POINT_RADIX) {
              insertKernEntry(index, k, ik, iv);
            } else {
              const l = normalizeCodePoint(ik);
              if (l >= 0 && typeof k === 'number' && k <= MAX_CODE_POINT) {
                insertKernEntry(index, ANY_FONT, k * CODE_POINT_RADIX + l, iv);
              } else if (l >= 0) {
                insertKernEntry(index, k, l, iv);
              }
            }
          }
        }
      } else {
        let pairKey = null;
        if (typeof k === 'number' && Number.isSafeInteger(k) && k >= 0) pairKey = k;
        else if (typeof k === 'string') pairKey = parsePairKeyString(k);
        if (pairKey !== null) insertKernEntry(index, ANY_FONT, pairKey, v);
      }
    });
    } catch {
      return index;
    }
    return index;
  }

  if (typeof input === 'object') {
    try {
    const keysRaw = safeGet(input, 'keys') ?? safeGet(input, 'pairs');
    const valuesRaw = safeGet(input, 'values') ?? safeGet(input, 'deltas');
    let handledParallel = false;
    if (keysRaw != null && valuesRaw != null) {
      const kLen = safeGet(keysRaw, 'length');
      const vLen = safeGet(valuesRaw, 'length');
      if (typeof kLen === 'number' && typeof vLen === 'number') {
        handledParallel = true;
        const fkRaw = safeGet(input, 'fontKeyId');
        const fontKeyId = fkRaw !== undefined ? fkRaw : ANY_FONT;
        for (let i = 0; i < kLen && i < vLen; i += 1) {
          try {
            insertKernEntry(index, fontKeyId, Number(keysRaw[i]), valuesRaw[i]);
          } catch { /* skip hostile entry */ }
        }
      } else {
        handledParallel = true;
      }
    }
    if (handledParallel) return index;
    // otherwise fall through to own-key scan
    let ownKeys = [];
    try { ownKeys = Object.keys(input); } catch { ownKeys = []; }
    for (const key of ownKeys) {
      try {
        const val = safeGet(input, key);
        const v = val;
        if (v != null && typeof v === 'object' && !ArrayBuffer.isView(v)) {
          const left = normalizeCodePoint(/^\d+$/.test(key) ? Number(key) : key);
          if (left >= 0) {
            let rks = [];
            try { rks = Object.keys(v); } catch { rks = []; }
            for (const rk of rks) {
              try {
                const right = normalizeCodePoint(/^\d+$/.test(rk) ? Number(rk) : rk);
                if (right >= 0) insertKernEntry(index, ANY_FONT, left * CODE_POINT_RADIX + right, safeGet(v, rk));
              } catch { /* skip */ }
            }
            continue;
          }
        }
        const parsed = parsePairKeyString(key);
        let pairKey = parsed;
        if (pairKey === null) {
          const nk = Number(key);
          if (Number.isSafeInteger(nk) && nk >= CODE_POINT_RADIX && nk <= MAX_PAIR_KEY) pairKey = nk;
        }
        if (pairKey !== null) insertKernEntry(index, ANY_FONT, pairKey, v);
      } catch { /* skip hostile entry */ }
    }
    } catch {
      return index;
    }
  }
  return index;
}

export function lookupCompactKern(index, fontKeyId, pairKey) {
  if (index == null || typeof index.get !== 'function') return undefined;
  try {
    const direct = index.get(fontKeyId);
    if (direct && typeof direct.has === 'function' && typeof direct.get === 'function' && direct.has(pairKey)) return direct.get(pairKey);
    if (typeof index.has === 'function' && index.has(String(fontKeyId))) {
      const byStr = index.get(String(fontKeyId));
      if (byStr && typeof byStr.has === 'function' && typeof byStr.get === 'function' && byStr.has(pairKey)) return byStr.get(pairKey);
    }
    const any = index.get(ANY_FONT);
    if (any && typeof any.has === 'function' && typeof any.get === 'function' && any.has(pairKey)) return any.get(pairKey);
    return undefined;
  } catch {
    return undefined;
  }
}

export function createKerningLookup(options = {}, maybeTable) {
  let resolver = null;
  let table = null;
  let defaultFontKeyId = 0;
  if (typeof options === 'function') {
    resolver = options;
    table = maybeTable ?? null;
  } else if (options != null && typeof options === 'object') {
    const getFn = safeGet(options, 'get');
    const maybeMap = options instanceof Map || (typeof getFn === 'function' && safeGet(options, 'kerningTable') === undefined && safeGet(options, 'kerningResolver') === undefined);
    if (maybeMap) {
      table = options;
    } else {
      const kr = safeGet(options, 'kerningResolver');
      resolver = typeof kr === 'function' ? kr : null;
      table = safeGet(options, 'kerningTable') ?? safeGet(options, 'kerning') ?? safeGet(options, 'kerningPairs') ?? safeGet(options, 'compactKerning') ?? safeGet(options, 'kernTable') ?? null;
      const fkRaw = safeGet(options, 'fontKeyId');
      defaultFontKeyId = fkRaw !== undefined ? fkRaw : 0;
    }
  }
  const usableTable = table != null && typeof table !== 'boolean' && typeof table !== 'number' ? table : null;
  let builtIndex = null;
  const getIndex = () => {
    if (!builtIndex) {
      try {
        builtIndex = buildKerningIndex(usableTable);
      } catch {
        builtIndex = new Map();
      }
    }
    return builtIndex;
  };
  // Per-font bucket cache so a repeated lookup for the same fontKeyId does
  // not rebuild the Map iterator that lookupCompactKern walks. Identical
  // results: the bucket map for a font is read-only after buildKerningIndex.
  let cachedFk = null;
  let cachedFkValid = false;
  let cachedHasFk = false;
  let cachedFkBucket = null;
  let cachedAnyBucket = null;

  return (leftCp, rightCp, fontKeyId) => {
    const left = normalizeCodePoint(leftCp);
    const right = normalizeCodePoint(rightCp);
    if (left < 0 || right < 0) return 0;
    const fk = fontKeyId !== undefined ? fontKeyId : defaultFontKeyId;
    let value;
    if (resolver) {
      try {
        if (resolver.length >= 3) {
          value = numericOrUndefined(resolver(fk, left, right));
          if (value === undefined) value = numericOrUndefined(resolver(left, right));
        } else {
          value = numericOrUndefined(resolver(left, right));
        }
      } catch {
        value = undefined;
      }
      if (value !== undefined) return value;
    }
    if (usableTable) {
      const index = getIndex();
      const pairKey = left * CODE_POINT_RADIX + right;
      let bucket;
      try {
        if (cachedFkValid && fk === cachedFk) {
          bucket = cachedFkBucket;
        } else {
          cachedFkValid = true;
          cachedFk = fk;
          try { cachedHasFk = index.has(String(fk)); } catch { cachedHasFk = false; }
          cachedFkBucket = index.get(fk) ?? null;
          cachedAnyBucket = index.get(ANY_FONT) ?? null;
          bucket = cachedFkBucket;
        }
        if (bucket && bucket.has(pairKey)) return bucket.get(pairKey);
        if (cachedHasFk) {
          const byStr = index.get(String(fk));
          if (byStr && byStr.has(pairKey)) return byStr.get(pairKey);
        }
        if (cachedAnyBucket && cachedAnyBucket.has(pairKey)) return cachedAnyBucket.get(pairKey);
      } catch {
        return 0;
      }
      return 0;
    }
    return 0;
  };
}

function readInnerAdvance(inner, fontKeyId, codePoint) {
  if (inner == null) return undefined;
  if (typeof inner === 'number') return Number.isFinite(inner) ? inner : undefined;
  if (inner != null && typeof inner === 'object') {
    const directObj = numericOrUndefined(inner.advance !== undefined || inner.width !== undefined ? inner : undefined);
    if (directObj !== undefined) return directObj;
  }
  if (ArrayBuffer.isView(inner) && !(inner instanceof DataView)) {
    if (codePoint >= 0 && codePoint < inner.length) return numericOrUndefined(inner[codePoint]);
    return undefined;
  }
  if (Array.isArray(inner)) {
    if (codePoint >= 0 && codePoint < inner.length) return numericOrUndefined(inner[codePoint]);
    return undefined;
  }
  if (inner instanceof Map || (typeof inner.get === 'function' && typeof inner.has === 'function')) {
    const byCp = numericOrUndefined(inner.get(codePoint));
    if (byCp !== undefined) return byCp;
    const ch = String.fromCodePoint(codePoint);
    const byCh = numericOrUndefined(inner.get(ch));
    if (byCh !== undefined) return byCh;
    if (fontKeyId !== undefined && fontKeyId !== null) {
      const byCompound = numericOrUndefined(inner.get(String(fontKeyId) + '\0' + codePoint));
      if (byCompound !== undefined) return byCompound;
    }
    return undefined;
  }
  if (typeof inner === 'object') {
    const v = inner[codePoint] !== undefined ? inner[codePoint] : inner[String.fromCodePoint(codePoint)];
    return numericOrUndefined(v);
  }
  return undefined;
}

function binarySearchAdvances(table, codePoint) {
  const keys = table.codePoints || table.cps || table.keys;
  const values = table.advances || table.widths || table.values;
  if (!keys || !values || keys.length !== values.length) return undefined;
  let lo = 0;
  let hi = keys.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const k = keys[mid];
    if (k === codePoint) return numericOrUndefined(values[mid]);
    if (k < codePoint) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

export const ADVANCE_RESOLVER_ARG_KINDS = Object.freeze([
  'ch',
  'ch_prev',
  'cp',
  'cp_prev',
  'fontKeyId_cp',
  'fontKeyId_cp_prev',
]);

function resolveArgKind(fn, argKindOrOptions) {
  if (typeof argKindOrOptions === 'string') return argKindOrOptions;
  if (argKindOrOptions != null && typeof argKindOrOptions === 'object') {
    const k = argKindOrOptions.advanceResolverArg ?? argKindOrOptions.argKind ?? argKindOrOptions.resolverArg;
    if (typeof k === 'string') return k;
  }
  if (fn && typeof fn.advanceResolverArg === 'string') return fn.advanceResolverArg;
  return null;
}

export function callAdvanceResolver(fn, fontKeyId, codePoint, prevCodePoint, argKindOrOptions) {
  if (typeof fn !== 'function') return undefined;
  const cp = normalizeCodePoint(codePoint);
  if (cp < 0) return undefined;
  const prevRaw = prevCodePoint === undefined || prevCodePoint === null ? -1 : prevCodePoint;
  const prev = normalizeCodePoint(prevRaw);
  const ch = String.fromCodePoint(cp);
  const prevCh = prev >= 0 ? String.fromCodePoint(prev) : '';
  const kind = resolveArgKind(fn, argKindOrOptions);
  codePoint = cp;
  try {
    let v;
    switch (kind) {
      case 'cp':
      case 'codePoint':
        v = fn(codePoint);
        break;
      case 'cp_prev':
      case 'codePoint_prev':
        v = fn(codePoint, prev);
        break;
      case 'fontKeyId_cp':
      case 'fontKey_cp':
        v = fn(fontKeyId, codePoint);
        break;
      case 'fontKeyId_cp_prev':
      case 'fontKey_cp_prev':
        v = fn(fontKeyId, codePoint, prev);
        break;
      case 'ch_prev':
      case 'char_prev':
        v = fn(ch, prevCh);
        break;
      case 'ch':
      case 'char':
        try {
          return numericOrUndefined(fn(ch));
        } catch {
          return undefined;
        }
      default:
        try {
          const vCh = numericOrUndefined(fn(ch));
          if (vCh !== undefined) return vCh;
        } catch {
          // fall through to numeric codePoint fallback for 1-arg lookup tables
        }
        if (fn.length <= 1) {
          try {
            return numericOrUndefined(fn(codePoint));
          } catch {
            return undefined;
          }
        }
        return undefined;
    }
    return numericOrUndefined(v);
  } catch {
    return undefined;
  }
}

export function readGlyphAdvanceFromSource(source, fontKeyId, codePoint, prevCodePoint, argKindOrOptions, _depth = 0) {
  if (_depth > 16) return undefined;
  const cp = normalizeCodePoint(codePoint);
  if (source == null || cp < 0) return undefined;
  codePoint = cp;
  if (typeof source === 'function') return callAdvanceResolver(source, fontKeyId, codePoint, prevCodePoint, argKindOrOptions);

  try {
    if (typeof source.getCharAdvance === 'function') {
      return numericOrUndefined(source.getCharAdvance(fontKeyId, codePoint));
    }
    if (typeof source.resolveBaseAdvance === 'function') {
      return numericOrUndefined(source.resolveBaseAdvance(fontKeyId, codePoint));
    }
  } catch {
    return undefined;
  }

  if (source instanceof Map || (typeof source.get === 'function' && typeof source.has === 'function')) {
    try {
      if (fontKeyId !== undefined && fontKeyId !== null && source.has(fontKeyId)) {
        const inner = source.get(fontKeyId);
        if (inner != null && typeof inner !== 'number' && typeof inner !== 'string') {
          const nested = readInnerAdvance(inner, fontKeyId, codePoint);
          if (nested !== undefined) return nested;
        }
      }
      const direct = numericOrUndefined(source.get(codePoint));
      if (direct !== undefined) return direct;
      const ch = String.fromCodePoint(codePoint);
      const byCh = numericOrUndefined(source.get(ch));
      if (byCh !== undefined) return byCh;
      if (fontKeyId !== undefined && fontKeyId !== null) {
        return numericOrUndefined(source.get(String(fontKeyId) + '\0' + codePoint));
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  if (ArrayBuffer.isView(source) || Array.isArray(source)) {
    return codePoint < source.length ? numericOrUndefined(source[codePoint]) : undefined;
  }

  if (typeof source === 'object') {
    try {
      if (source.tables || source.byFont || source.advancesByFont) {
        const outer = source.tables || source.byFont || source.advancesByFont;
        const sub = outer[fontKeyId] !== undefined ? outer[fontKeyId] : outer[String(fontKeyId)];
        if (sub !== undefined) {
          const v = readGlyphAdvanceFromSource(sub, fontKeyId, codePoint, prevCodePoint, argKindOrOptions, _depth + 1);
          if (v !== undefined) return v;
        }
      }
      if ((source.codePoints || source.cps) && (source.advances || source.widths)) {
        return binarySearchAdvances(source, codePoint);
      }
      if (fontKeyId !== undefined && fontKeyId !== null) {
        const nested = source[fontKeyId];
        if (nested != null && typeof nested === 'object') {
          const v = readGlyphAdvanceFromSource(nested, fontKeyId, codePoint, prevCodePoint, argKindOrOptions, _depth + 1);
          if (v !== undefined) return v;
        }
      }
      const byCp = source[codePoint];
      if (byCp !== undefined) {
        const v = numericOrUndefined(byCp);
        if (v !== undefined) return v;
      }
      return numericOrUndefined(source[String.fromCodePoint(codePoint)]);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function normalizeCapacity(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new RangeError('cache capacity must be a non-negative integer');
  }
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 0) throw new RangeError('cache capacity must be a non-negative integer');
  return n;
}

function readSourceField(source, key) {
  try {
    return source[key];
  } catch {
    return undefined;
  }
}

function safeGet(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readStableGenerationSnapshot(source) {
  if (source == null || typeof source !== 'object') return null;
  try {
    const provider = source[STABLE_GENERATION_SNAPSHOT];
    if (typeof provider !== 'function') return null;
    const snapshot = provider.call(source);
    if (snapshot == null || typeof snapshot !== 'object') return null;
    return snapshot;
  } catch {
    return null;
  }
}

function lruTouch(orderMap, entry) {
  orderMap.delete(entry);
  orderMap.set(entry, true);
}

function lruRemove(orderMap, entry) {
  orderMap.delete(entry);
}

export class AdvanceCache {
  constructor(options = {}) {
    if (typeof options === 'number') options = { charCapacity: options };
    if (options == null || (typeof options !== 'object' && typeof options !== 'function')) options = {};
    const capacityRaw = safeGet(options, 'capacity');
    const capacityObj = capacityRaw != null && typeof capacityRaw === 'object' ? capacityRaw : null;
    this.charCapacity = normalizeCapacity(
      safeGet(options, 'charCapacity') ?? safeGet(options, 'glyphCapacity') ?? safeGet(options, 'maxCharEntries') ?? safeGet(options, 'maxChars') ?? (capacityObj ? (safeGet(capacityObj, 'char') ?? safeGet(capacityObj, 'glyph') ?? safeGet(capacityObj, 'advance')) : capacityRaw),
      DEFAULT_CHAR_CAPACITY,
    );
    this.runCapacity = normalizeCapacity(
      safeGet(options, 'runCapacity') ?? safeGet(options, 'maxRunEntries') ?? safeGet(options, 'maxRuns') ?? (capacityObj ? safeGet(capacityObj, 'run') : undefined),
      DEFAULT_RUN_CAPACITY,
    );
    this.kerningCapacity = normalizeCapacity(
      safeGet(options, 'kerningCapacity') ?? safeGet(options, 'pairCapacity') ?? safeGet(options, 'maxKerningEntries') ?? safeGet(options, 'maxPairs'),
      DEFAULT_KERNING_CAPACITY,
    );

    const defaultFkRaw = safeGet(options, 'fontKeyId');
    this.defaultFontKeyId = defaultFkRaw !== undefined ? defaultFkRaw : 0;
    this._advanceTable = safeGet(options, 'advanceTable') ?? safeGet(options, 'advanceTables') ?? safeGet(options, 'prebakedAdvances') ?? safeGet(options, 'advanceMap') ?? null;
    const advResolverRaw = safeGet(options, 'advanceResolver');
    const glyphProviderRaw = safeGet(options, 'glyphAdvanceProvider');
    this._advanceResolver = typeof advResolverRaw === 'function'
      ? advResolverRaw
      : (typeof glyphProviderRaw === 'function' ? glyphProviderRaw : null);
    this._advanceResolverArg = safeGet(options, 'advanceResolverArg') ?? safeGet(options, 'resolverArg') ?? null;
    const kernResolverRaw = safeGet(options, 'kerningResolver');
    this._kerningResolver = typeof kernResolverRaw === 'function' ? kernResolverRaw : null;
    const rawKernTable = safeGet(options, 'kerningTable') ?? safeGet(options, 'kerning') ?? safeGet(options, 'kerningPairs') ?? safeGet(options, 'compactKerning') ?? safeGet(options, 'kerningMap') ?? safeGet(options, 'kernTable') ?? null;
    const usableKernTable = rawKernTable != null && typeof rawKernTable !== 'boolean' && typeof rawKernTable !== 'number' ? rawKernTable : null;
    this._hasKernTableInput = usableKernTable != null;
    try {
      this._kernIndex = buildKerningIndex(usableKernTable);
    } catch {
      this._kernIndex = new Map();
    }

    const genRaw = safeGet(options, 'generation');
    const genCtrlRaw = safeGet(options, 'generationController');
    const ctrlRaw = safeGet(options, 'controller');
    this._generationSource = genRaw !== undefined
      ? genRaw
      : (genCtrlRaw !== undefined
        ? genCtrlRaw
        : (ctrlRaw !== undefined ? ctrlRaw : safeGet(options, 'fontGeneration')));

    this._charOuter = new Map();
    this._charOrder = new Map();
    this._runOuter = new Map();
    this._runOrder = new Map();
    this._kernOuter = new Map();
    this._kernOrder = new Map();

    this._stats = {
      hits: 0,
      misses: 0,
      evictions: 0,
      charHits: 0,
      charMisses: 0,
      charEvictions: 0,
      runHits: 0,
      runMisses: 0,
      runEvictions: 0,
      kerningHits: 0,
      kerningMisses: 0,
      kerningEvictions: 0,
      generationDrops: 0,
      generationDroppedEntries: 0,
    };

    this._boundMetricsRev = 0;
    this._lastEpoch = undefined;
    this._lastMetricsRev = undefined;
    this._lastRevision = undefined;
    this._lastProfileHash = undefined;
    this._lastRawGeneration = undefined;
    this._cachedGenTag = null;
    this._cachedGenTagEpoch = undefined;
    this._cachedGenTagMetricsRev = undefined;
    this._syncGeneration(true);
  }

  get generation() {
    return this._generationSource;
  }

  get boundEpoch() {
    return this._lastEpoch;
  }

  get boundMetricsRev() {
    return this._boundMetricsRev;
  }

  get hasKerning() {
    return Boolean(this._kerningResolver || this._hasKernTableInput || this._kernOrder.size > 0);
  }

  get charSize() {
    this._syncGeneration();
    return this._charOrder.size;
  }

  get runSize() {
    this._syncGeneration();
    return this._runOrder.size;
  }

  get kerningSize() {
    this._syncGeneration();
    return this._kernOrder.size;
  }

  get size() {
    return this.charSize;
  }

  get sizeChars() {
    return this.charSize;
  }

  get runCount() {
    return this.runSize;
  }

  get charMap() {
    this._syncGeneration();
    return this._charOuter;
  }

  get runMap() {
    this._syncGeneration();
    return this._runOuter;
  }

  get hits() { return this._stats.hits; }
  get misses() { return this._stats.misses; }
  get evictions() { return this._stats.evictions; }
  get generationDrops() { return this._stats.generationDrops; }

  get stats() {
    return this.getStats();
  }

  getStats() {
    this._syncGeneration();
    const s = this._stats;
    return {
      ...s,
      evictCount: s.evictions,
      evict: s.evictions,
      totalHits: s.hits + s.kerningHits,
      totalMisses: s.misses + s.kerningMisses,
      charSize: this._charOrder.size,
      runSize: this._runOrder.size,
      kerningSize: this._kernOrder.size,
      charEntries: this._charOrder.size,
      runEntries: this._runOrder.size,
      kerningEntries: this._kernOrder.size,
      charCapacity: this.charCapacity,
      runCapacity: this.runCapacity,
      kerningCapacity: this.kerningCapacity,
      metricsRev: this._boundMetricsRev,
      generation: this._lastRevision !== undefined ? this._lastRevision : this._lastEpoch,
    };
  }

  resetStats() {
    for (const key of Object.keys(this._stats)) this._stats[key] = 0;
  }

  bindGeneration(source) {
    this._generationSource = source;
    this._syncGeneration(false);
    return this;
  }

  _syncGeneration(initial = false) {
    const src = this._generationSource;
    if (src === undefined || src === null) return;

    if (typeof src !== 'object') {
      if (!initial && src !== this._lastRawGeneration) {
        const dropped = this._charOrder.size + this._runOrder.size + this._kernOrder.size;
        this._resetStores();
        this._stats.generationDrops += 1;
        this._stats.generationDroppedEntries += dropped;
      }
      this._lastRawGeneration = src;
      if (typeof src === 'number') this._boundMetricsRev = src;
      return;
    }

    const epochRaw = readSourceField(src, 'epoch');
    const epoch = epochRaw !== undefined ? epochRaw : (() => { const g = readSourceField(src, 'generation'); return g !== undefined ? g : readSourceField(src, 'version'); })();
    const metricsRev = readSourceField(src, 'metricsRev');
    const revisionRaw = readSourceField(src, 'revision');
    const revision = revisionRaw !== undefined ? revisionRaw : readSourceField(src, 'textMetricsEpoch');
    const profileHashRaw = readSourceField(src, 'fontProfileHash');
    const profileHash = profileHashRaw !== undefined ? profileHashRaw : readSourceField(src, 'profileHash');

    const changed = !initial && (
      epoch !== this._lastEpoch
      || metricsRev !== this._lastMetricsRev
      || revision !== this._lastRevision
      || profileHash !== this._lastProfileHash
    );

    if (changed) {
      const dropped = this._charOrder.size + this._runOrder.size + this._kernOrder.size;
      this._resetStores();
      this._stats.generationDrops += 1;
      this._stats.generationDroppedEntries += dropped;
    }

    this._lastEpoch = epoch;
    this._lastMetricsRev = metricsRev;
    this._lastRevision = revision;
    this._lastProfileHash = profileHash;
    if (typeof metricsRev === 'number') this._boundMetricsRev = metricsRev;
  }

  _resetStores() {
    this._charOuter = new Map();
    this._charOrder = new Map();
    this._runOuter = new Map();
    this._runOrder = new Map();
    this._kernOuter = new Map();
    this._kernOrder = new Map();
  }

  clear() {
    this._resetStores();
  }

  getCharAdvance(fontKeyId, codePoint) {
    this._syncGeneration();
    const cp = normalizeCodePoint(codePoint);
    const inner = this._charOuter.get(fontKeyId);
    const entry = inner ? inner.get(cp) : undefined;
    if (!entry) {
      this._stats.misses += 1;
      this._stats.charMisses += 1;
      return undefined;
    }
    lruTouch(this._charOrder, entry);
    this._stats.hits += 1;
    this._stats.charHits += 1;
    return entry.value;
  }

  peekCharAdvance(fontKeyId, codePoint) {
    this._syncGeneration();
    const cp = normalizeCodePoint(codePoint);
    const inner = this._charOuter.get(fontKeyId);
    const entry = inner ? inner.get(cp) : undefined;
    return entry ? entry.value : undefined;
  }

  hasCharAdvance(fontKeyId, codePoint) {
    this._syncGeneration();
    const cp = normalizeCodePoint(codePoint);
    const inner = this._charOuter.get(fontKeyId);
    return Boolean(inner && inner.has(cp));
  }

  get(fontKeyId, codePoint) {
    return this.getCharAdvance(fontKeyId, codePoint);
  }

  getGlyph(fontKeyId, codePoint) {
    return this.getCharAdvance(fontKeyId, codePoint);
  }

  setCharAdvance(fontKeyId, codePoint, advance) {
    this._syncGeneration();
    const cp = normalizeCodePoint(codePoint);
    if (cp < 0) throw new RangeError('setCharAdvance: invalid codePoint');
    if (typeof advance !== 'number' || !Number.isFinite(advance)) {
      throw new TypeError('setCharAdvance: advance must be a finite number');
    }
    let inner = this._charOuter.get(fontKeyId);
    let entry = inner ? inner.get(cp) : undefined;
    if (entry) {
      entry.value = advance;
      lruTouch(this._charOrder, entry);
      return true;
    }
    if (this.charCapacity <= 0) return false;
    if (!inner) {
      inner = new Map();
      this._charOuter.set(fontKeyId, inner);
    }
    entry = { fontKeyId, codePoint: cp, value: advance };
    inner.set(cp, entry);
    this._charOrder.set(entry, true);
    while (this._charOrder.size > this.charCapacity) {
      const oldestIt = this._charOrder.keys().next();
      if (oldestIt.done) break;
      const oldest = oldestIt.value;
      const oldInner = this._charOuter.get(oldest.fontKeyId);
      if (oldInner) {
        oldInner.delete(oldest.codePoint);
        if (oldInner.size === 0) this._charOuter.delete(oldest.fontKeyId);
      }
      this._charOrder.delete(oldest);
      this._stats.evictions += 1;
      this._stats.charEvictions += 1;
    }
    return true;
  }

  set(fontKeyId, codePoint, advance) {
    return this.setCharAdvance(fontKeyId, codePoint, advance);
  }

  setGlyph(fontKeyId, codePoint, advance) {
    return this.setCharAdvance(fontKeyId, codePoint, advance);
  }

  deleteCharAdvance(fontKeyId, codePoint) {
    this._syncGeneration();
    const cp = normalizeCodePoint(codePoint);
    const inner = this._charOuter.get(fontKeyId);
    if (!inner || !inner.has(cp)) return false;
    const entry = inner.get(cp);
    inner.delete(cp);
    if (inner.size === 0) this._charOuter.delete(fontKeyId);
    lruRemove(this._charOrder, entry);
    return true;
  }

  preloadCharAdvances(fontKeyId, entries) {
    if (entries == null) return 0;
    let count = 0;
    const toNumber = (value) => {
      try {
        return Number(value);
      } catch {
        return NaN;
      }
    };
    const trySet = (cp, adv) => {
      if (cp < 0 || typeof adv !== 'number' || !Number.isFinite(adv)) return;
      try {
        if (this.setCharAdvance(fontKeyId, cp, adv)) count += 1;
      } catch {
      }
    };
    const tryItem = (item) => {
      try {
        if (Array.isArray(item)) {
          trySet(normalizeCodePoint(item[0]), toNumber(item[1]));
        } else if (item && typeof item === 'object') {
          const cp = normalizeCodePoint(item.codePoint !== undefined ? item.codePoint : item.ch);
          const adv = toNumber(item.advance !== undefined ? item.advance : item.width);
          trySet(cp, adv);
        }
      } catch {
      }
    };
    try {
      if (typeof entries.forEach === 'function' && typeof entries.get === 'function') {
        for (const [k, v] of entries) {
          trySet(normalizeCodePoint(k), toNumber(v));
        }
        return count;
      }
      for (const item of entries) tryItem(item);
    } catch {
      // A hostile iterator must not abort preloading: entries already
      // loaded stay loaded and the count so far is returned.
    }
    return count;
  }

  resolveBaseAdvance(fontKeyId, codePoint) {
    this._syncGeneration();
    // Scalar snapshot (zero allocation on the per-glyph hot path); the
    // unchanged check below inlines the comparison after resolution.
    const snapEpoch = this._lastEpoch;
    const snapMetricsRev = this._lastMetricsRev;
    const snapRevision = this._lastRevision;
    const snapProfileHash = this._lastProfileHash;
    const snapRawGeneration = this._lastRawGeneration;
    const cp = (typeof codePoint === 'number' && Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= MAX_CODE_POINT)
      ? codePoint
      : normalizeCodePoint(codePoint);
    if (cp < 0) return undefined;
    // Inlined getCharAdvance hit path: the generation was already synced
    // above (getCharAdvance would only re-read the same source fields),
    // and integer code points skip normalizeCodePoint entirely.
    const inner = this._charOuter.get(fontKeyId);
    const entry = inner ? inner.get(cp) : undefined;
    if (entry) {
      lruTouch(this._charOrder, entry);
      this._stats.hits += 1;
      this._stats.charHits += 1;
      return entry.value;
    }
    this._stats.misses += 1;
    this._stats.charMisses += 1;

    let base = readGlyphAdvanceFromSource(this._advanceTable, fontKeyId, cp, -1, this._advanceResolverArg);
    if (base === undefined && this._advanceResolver) {
      base = callAdvanceResolver(this._advanceResolver, fontKeyId, cp, -1, this._advanceResolverArg);
    }
    if (base !== undefined) {
      this._syncGeneration();
      // A resolver/table that bumps the generation mid-resolution must not
      // store a stale-generation value under the new generation. The
      // in-flight value is still returned to its caller, just not cached.
      if (snapEpoch === this._lastEpoch
        && snapMetricsRev === this._lastMetricsRev
        && snapRevision === this._lastRevision
        && snapProfileHash === this._lastProfileHash
        && snapRawGeneration === this._lastRawGeneration) {
        this.setCharAdvance(fontKeyId, cp, base);
      }
      return base;
    }
    return undefined;
  }

  generationTag() {
    this._syncGeneration();
    const stable = readStableGenerationSnapshot(this._generationSource);
    let epoch;
    let metricsRev;
    if (stable !== null) {
      // A read-counting source advances its live epoch on every read to
      // force per-lookup cache drops (M124 R4); its stable snapshot is the
      // logical generation a single run's before/after tags compare.
      epoch = readSourceField(stable, 'epoch');
      metricsRev = readSourceField(stable, 'metricsRev');
    } else {
      epoch = this._lastEpoch !== undefined ? this._lastEpoch : this._lastRawGeneration;
      metricsRev = this._lastMetricsRev !== undefined ? this._lastMetricsRev : (typeof this._lastRawGeneration === 'number' ? this._lastRawGeneration : undefined);
    }
    const cached = this._cachedGenTag;
    if (cached !== null && cached.epoch === epoch && cached.metricsRev === metricsRev) {
      if (cached.epoch === this._cachedGenTagEpoch && cached.metricsRev === this._cachedGenTagMetricsRev) {
        return cached;
      }
    }
    const tag = { epoch, metricsRev };
    this._cachedGenTag = tag;
    this._cachedGenTagEpoch = epoch;
    this._cachedGenTagMetricsRev = metricsRev;
    return tag;
  }

  _callKerningResolver(fontKeyId, left, right) {
    const fn = this._kerningResolver;
    let v;
    try {
      if (fn.length >= 3) {
        v = numericOrUndefined(fn(fontKeyId, left, right));
        if (v === undefined) v = numericOrUndefined(fn(left, right, fontKeyId));
      } else {
        v = numericOrUndefined(fn(left, right));
        if (v === undefined && fontKeyId !== this.defaultFontKeyId) v = numericOrUndefined(fn(fontKeyId, left, right));
      }
    } catch {
      return undefined;
    }
    return v;
  }

  _lookupKern(fontKeyId, left, right) {
    const fk = fontKeyId !== undefined ? fontKeyId : this.defaultFontKeyId;
    const pairKey = left * CODE_POINT_RADIX + right;
    const inner = this._kernOuter.get(fk);
    const cached = inner ? inner.get(pairKey) : undefined;
    if (cached) {
      lruTouch(this._kernOrder, cached);
      this._stats.kerningHits += 1;
      return cached.value;
    }

    this._stats.kerningMisses += 1;
    let value = this._kerningResolver ? this._callKerningResolver(fk, left, right) : undefined;
    if (value === undefined) {
      value = lookupCompactKern(this._kernIndex, fk, pairKey);
    }
    if (value === undefined || !Number.isFinite(value)) value = 0;

    if (this.kerningCapacity > 0) {
      let bucket = this._kernOuter.get(fk);
      if (!bucket) {
        bucket = new Map();
        this._kernOuter.set(fk, bucket);
      }
      const entry = { fontKeyId: fk, pairKey, value };
      bucket.set(pairKey, entry);
      this._kernOrder.set(entry, true);
      while (this._kernOrder.size > this.kerningCapacity) {
        const oldestIt = this._kernOrder.keys().next();
        if (oldestIt.done) break;
        const oldest = oldestIt.value;
        const oldBucket = this._kernOuter.get(oldest.fontKeyId);
        if (oldBucket) {
          oldBucket.delete(oldest.pairKey);
          if (oldBucket.size === 0) this._kernOuter.delete(oldest.fontKeyId);
        }
        this._kernOrder.delete(oldest);
        this._stats.evictions += 1;
        this._stats.kerningEvictions += 1;
      }
    }
    return value;
  }

  advance(kernLeftCodePoint, rightCodePoint, fontKeyId) {
    this._syncGeneration();
    const left = normalizeCodePoint(kernLeftCodePoint);
    const right = normalizeCodePoint(rightCodePoint);
    if (left < 0 || right < 0) return 0;
    if (!this.hasKerning) return 0;
    return this._lookupKern(fontKeyId !== undefined ? fontKeyId : this.defaultFontKeyId, left, right);
  }

  kern(fontKeyId, leftCodePoint, rightCodePoint) {
    if (rightCodePoint === undefined) {
      return this.advance(fontKeyId, leftCodePoint);
    }
    return this.advance(leftCodePoint, rightCodePoint, fontKeyId);
  }

  getKerning(fontKeyId, leftCodePoint, rightCodePoint) {
    this._syncGeneration();
    if (rightCodePoint === undefined) {
      const left = normalizeCodePoint(fontKeyId);
      const right = normalizeCodePoint(leftCodePoint);
      if (left < 0 || right < 0 || !this.hasKerning) return 0;
      return this._lookupKern(this.defaultFontKeyId, left, right);
    }
    const left = normalizeCodePoint(leftCodePoint);
    const right = normalizeCodePoint(rightCodePoint);
    if (left < 0 || right < 0 || !this.hasKerning) return 0;
    return this._lookupKern(fontKeyId, left, right);
  }

  setKerning(fontKeyId, leftCodePoint, rightCodePoint, value) {
    this._syncGeneration();
    let fk = fontKeyId;
    let l = leftCodePoint;
    let r = rightCodePoint;
    let v = value;
    if (value === undefined) {
      fk = this.defaultFontKeyId;
      l = fontKeyId;
      r = leftCodePoint;
      v = rightCodePoint;
    }
    const left = normalizeCodePoint(l);
    const right = normalizeCodePoint(r);
    const num = numericOrUndefined(v);
    if (left < 0 || right < 0 || num === undefined) {
      throw new RangeError('setKerning requires valid code points and a finite numeric kern value');
    }
    const pairKey = left * CODE_POINT_RADIX + right;
    let bucket = this._kernOuter.get(fk);
    if (!bucket) {
      bucket = new Map();
      this._kernOuter.set(fk, bucket);
    }
    const existing = bucket.get(pairKey);
    if (existing) {
      existing.value = num;
      lruTouch(this._kernOrder, existing);
      return true;
    }
    if (this.kerningCapacity <= 0) return false;
    const entry = { fontKeyId: fk, pairKey, value: num };
    bucket.set(pairKey, entry);
    this._kernOrder.set(entry, true);
    while (this._kernOrder.size > this.kerningCapacity) {
      const oldestIt = this._kernOrder.keys().next();
      if (oldestIt.done) break;
      const oldest = oldestIt.value;
      const oldBucket = this._kernOuter.get(oldest.fontKeyId);
      if (oldBucket) {
        oldBucket.delete(oldest.pairKey);
        if (oldBucket.size === 0) this._kernOuter.delete(oldest.fontKeyId);
      }
      this._kernOrder.delete(oldest);
      this._stats.evictions += 1;
      this._stats.kerningEvictions += 1;
    }
    return true;
  }

  advanceOf(fontKeyId, codePoint, prevCodePoint) {
    const base = this.resolveBaseAdvance(fontKeyId, codePoint);
    if (base === undefined) return undefined;
    if (prevCodePoint !== undefined && prevCodePoint !== null && prevCodePoint !== -1 && this.hasKerning) {
      const prev = normalizeCodePoint(prevCodePoint);
      const cp = normalizeCodePoint(codePoint);
      if (prev >= 0 && cp >= 0) return base + this._lookupKern(fontKeyId, prev, cp);
    }
    return base;
  }

  fillAdvances(fontKeyId, text, out, options = {}) {
    const outLength = out != null && (typeof out === 'object' || typeof out === 'function') ? safeGet(out, 'length') : undefined;
    if (outLength === undefined || typeof outLength !== 'number') {
      throw new TypeError('fillAdvances requires a preallocated typed array or array out');
    }
    const opts = options != null && (typeof options === 'object' || typeof options === 'function') ? options : {};
    const value = text == null ? '' : String(text);
    let codePointCount = 0;
    for (let i = 0; i < value.length; ) {
      i += value.codePointAt(i) > 0xffff ? 2 : 1;
      codePointCount += 1;
    }
    if (outLength < codePointCount) {
      throw new RangeError(`fillAdvances: out length ${outLength} is smaller than text codePoint count ${codePointCount}`);
    }
    const lsRaw = safeGet(opts, 'letterSpacing');
    let letterSpacingRaw;
    try { letterSpacingRaw = Number(lsRaw || 0); } catch { letterSpacingRaw = 0; }
    const letterSpacing = Number.isFinite(letterSpacingRaw) ? letterSpacingRaw : 0;
    const rawAdvances = Boolean(safeGet(opts, 'rawAdvances'));
    let count = 0;
    let prev = -1;
    for (let i = 0; i < value.length; ) {
      const cp = value.codePointAt(i);
      const step = rawAdvances ? this.resolveBaseAdvance(fontKeyId, cp) : this.advanceOf(fontKeyId, cp, prev);
      if (step === undefined) return -1;
      out[count] = step + letterSpacing;
      count += 1;
      prev = cp;
      i += cp > 0xffff ? 2 : 1;
    }
    return count;
  }

  // Extra run-key discriminators (M1268): fontKey alias, size, weight,
  // style, family and numeric-feature fields change advances at a fixed
  // fontKeyId, so a run cached without them serves bold/32px widths to
  // normal/16px queries. Undefined fields stay the legacy wildcard
  // (undefined) so existing entries keep matching; a present field only
  // matches an identical stored value. Hostile getters degrade to
  // undefined (safeGet) instead of escaping.
  _runDiscriminators(opts) {
    const disc = {};
    const fields = [
      'fontKey', 'fontSizePx', 'fontWeight', 'fontStyle', 'fontFamily',
      'fontFeatureSettings', 'fontVariantNumeric', 'fontVariant',
      'fontStretch', 'fontVariationSettings',
    ];
    for (let i = 0; i < fields.length; i += 1) {
      const f = fields[i];
      const v = safeGet(opts, f);
      if (v !== undefined) disc[f] = v;
    }
    // sizePx aliases fontSizePx in bridge specs; normalize so the two
    // spellings cannot disagree about the same run.
    if (disc.fontSizePx === undefined) {
      const sp = safeGet(opts, 'sizePx');
      if (sp !== undefined) disc.fontSizePx = sp;
    }
    return disc;
  }

  _runDiscMatches(entry, disc) {
    const stored = entry.disc;
    const keys = Object.keys(disc);
    // A stored entry carrying discriminators the query omits must miss:
    // the query has not proven it wants that size/weight/features.
    if (stored) {
      const sKeys = Object.keys(stored);
      for (let i = 0; i < sKeys.length; i += 1) {
        if (disc[sKeys[i]] !== stored[sKeys[i]]) return false;
      }
    }
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (!stored || stored[k] !== disc[k]) return false;
    }
    return true;
  }

  _normalizeRunArgs(fontKeyIdOrOptions, letterSpacing, metricsRev, value, isSet) {
    if (fontKeyIdOrOptions != null && typeof fontKeyIdOrOptions === 'object') {
      const opts = fontKeyIdOrOptions;
      const fkRaw = safeGet(opts, 'fontKeyId');
      const aliasRaw = safeGet(opts, 'fontKey');
      const fk = fkRaw !== undefined ? fkRaw : (aliasRaw !== undefined ? aliasRaw : this.defaultFontKeyId);
      const lsRaw = safeGet(opts, 'letterSpacing');
      const spRaw = safeGet(opts, 'spacing');
      let spacing = 0;
      try { spacing = Number(lsRaw !== undefined ? lsRaw : (spRaw !== undefined ? spRaw : 0)) || 0; } catch { spacing = 0; }
      const mrRaw = safeGet(opts, 'metricsRev');
      const rev = mrRaw !== undefined ? mrRaw : this._boundMetricsRev;
      const val = isSet ? letterSpacing : undefined;
      return { fontKeyId: fk, spacing, metricsRev: rev, hasExplicitRev: true, value: val, disc: this._runDiscriminators(opts) };
    }
    const fk = fontKeyIdOrOptions !== undefined && fontKeyIdOrOptions !== null ? fontKeyIdOrOptions : this.defaultFontKeyId;
    let spacing = 0;
    try { spacing = Number(letterSpacing || 0) || 0; } catch { spacing = 0; }
    const hasExplicitRev = metricsRev !== undefined && metricsRev !== null;
    const rev = hasExplicitRev ? metricsRev : this._boundMetricsRev;
    return { fontKeyId: fk, spacing, metricsRev: rev, hasExplicitRev, value: isSet ? value : undefined, disc: {} };
  }

  getRun(text, fontKeyIdOrOptions, letterSpacing, metricsRev) {
    this._syncGeneration();
    let str;
    try { str = typeof text === 'string' ? text : String(text == null ? '' : text); } catch { str = ''; }
    const args = this._normalizeRunArgs(fontKeyIdOrOptions, letterSpacing, metricsRev, undefined, false);
    const outer = this._runOuter.get(args.fontKeyId);
    const bucket = outer ? outer.get(str) : undefined;
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        const entry = bucket[i];
        if (entry.spacing === args.spacing && entry.metricsRev === args.metricsRev && this._runDiscMatches(entry, args.disc)) {
          lruTouch(this._runOrder, entry);
          this._stats.hits += 1;
          this._stats.runHits += 1;
          return entry.value;
        }
      }
    }
    this._stats.misses += 1;
    this._stats.runMisses += 1;
    return undefined;
  }

  _removeRunEntry(entry) {
    const outer = this._runOuter.get(entry.fontKeyId);
    if (outer) {
      const bucket = outer.get(entry.text);
      if (bucket) {
        const idx = bucket.indexOf(entry);
        if (idx !== -1) bucket.splice(idx, 1);
        if (bucket.length === 0) outer.delete(entry.text);
      }
      if (outer.size === 0) this._runOuter.delete(entry.fontKeyId);
    }
    this._runOrder.delete(entry);
  }

  setRun(text, fontKeyIdOrOptions, letterSpacing, metricsRev, value) {
    this._syncGeneration();
    let str;
    try { str = typeof text === 'string' ? text : String(text == null ? '' : text); } catch { return false; }
    const args = this._normalizeRunArgs(fontKeyIdOrOptions, letterSpacing, metricsRev, value, true);
    const storedValue = args.value;
    if (storedValue === undefined) return false;
    if (this.runCapacity <= 0) return false;

    let outer = this._runOuter.get(args.fontKeyId);
    if (!outer) {
      outer = new Map();
      this._runOuter.set(args.fontKeyId, outer);
    }
    let bucket = outer.get(str);
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        const entry = bucket[i];
        if (entry.spacing === args.spacing && entry.metricsRev === args.metricsRev && this._runDiscMatches(entry, args.disc)) {
          entry.value = storedValue;
          lruTouch(this._runOrder, entry);
          return true;
        }
      }
    } else {
      bucket = [];
      outer.set(str, bucket);
    }
    const entry = {
      text: str,
      fontKeyId: args.fontKeyId,
      spacing: args.spacing,
      metricsRev: args.metricsRev,
      disc: args.disc,
      value: storedValue,
    };
    bucket.push(entry);
    this._runOrder.set(entry, true);
    while (this._runOrder.size > this.runCapacity) {
      const oldestIt = this._runOrder.keys().next();
      if (oldestIt.done) break;
      this._removeRunEntry(oldestIt.value);
      this._stats.evictions += 1;
      this._stats.runEvictions += 1;
    }
    return true;
  }

  get run() {
    const self = this;
    return {
      get: (text, fk, spacing, rev) => self.getRun(text, fk, spacing, rev),
      set: (text, fk, spacing, rev, val) => self.setRun(text, fk, spacing, rev, val),
    };
  }
}

export function createAdvanceCache(options) {
  return new AdvanceCache(options);
}

export { DEFAULT_CHAR_CAPACITY, DEFAULT_RUN_CAPACITY, DEFAULT_KERNING_CAPACITY };

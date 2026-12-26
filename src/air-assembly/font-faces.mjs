/**
 * Multi-face font setup for the AIR1 runtime assembly.
 *
 * Normalizes `options.fontFaces` / `options.fontFamilies` descriptors into an ordered face table
 * and binds it to the air-font-stack matcher (`matchFontFace` / `createFontStack().resolveChain`)
 * so the assembly font engine can resolve per-family + weight/style face metrics and per-code-
 * point fallback (for example Latin primary face + CJK fallback face).
 *
 * Descriptor shapes:
 *   - `options.fontFaces`: array of face descriptors
 *       { family, bytes (aliases: fontBytes, data), weight?: number|'normal'|'bold' (1..1000),
 *         style?: 'normal'|'italic'|'oblique', faceIndex?: non-negative integer }
 *   - `options.fontFamilies`: array of fallback-chain descriptors, flattened in declaration order
 *       - CSS family-list string: '"TestSans", "CjkSans", sans-serif'
 *       - array of family names: ['TestSans', 'CjkSans']
 *       - object: { family | name: string | string[], fallback?: string | string[], ... }
 *         When the object also carries binary `bytes` (aliases `fontBytes`, `data`) it doubles as a
 *         face descriptor (family = first name in its list).
 *     The flattened family names form the configured fallback chain appended after any requested
 *     CSS family list. The first name is also the default family when `options.fontFamily` is
 *     absent. When `options.fontFamilies` is absent and `options.fontFaces` supplies several
 *     distinct family names, those face families are appended to the default chain after the
 *     default family (in face declaration order) so per-code-point coverage fallback visits every
 *     configured face without requiring a duplicated `fontFamilies` list.
 *
 * Full CSS family lists: the air-runtime font-family parser keeps only the first family name per
 * parse pass. `encodeFontFamilySideTableValue` re-encodes multi-family values of the
 * `StyleResolver` font-family intern table so the runtime's own resolution path carries the full
 * declaration list into the descriptors built for layoutText/measureText/rasterization; single
 * family names are returned unchanged and the resolver's own side table is never mutated.
 *
 * Limits (honest):
 *   - Faces are passed to the shaper synchronously (bytes must already be in memory); lazy network
 *     loading via `loadFontBytes` is not wired here.
 *   - `platform.loadFont(family, bytes)` receives the family name only (AirHostPlatform contract
 *     has no weight/style parameters), so multiple faces of the same family share that family
 *     name at the host rasterizer; weight/style selection is authoritative in the shaper metrics
 *     and in the raster descriptor routed by `resolveRasterFont(font, codePoint)`.
 *   - Per-code-point fallback uses the air-font-stack built-in cmap reader (formats 0/4/6/12/13).
 *     When bytes cannot be probed (unsupported cmap or malformed bytes) coverage is treated as
 *     unknown and the primary chain face is used.
 *   - Complex shaping (GSUB ligatures / contextual forms) is not performed; coverage fallback
 *     only selects a whole face per code point.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import {
  createFontStack,
  matchFontFace,
  parseFontFamilyList,
  FONT_STACK_ERROR,
} from '../air-font-stack/index.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function binaryBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function quoteCssText(text) {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function quoteFamilyToken(name) {
  if (name.includes(',') || name.includes('"') || name.includes('\\')) return quoteCssText(name);
  return name;
}

/**
 * Re-encode a `StyleResolver` font-family intern table value for air-runtime's family parser:
 * multi-family CSS declarations become a double-quoted wrapper that survives the runtime's two
 * parse passes as the full comma-separated family list; single-family values (and non-strings)
 * are returned unchanged.
 *
 * @param {*} rawCss
 * @returns {*}
 */
export function encodeFontFamilySideTableValue(rawCss) {
  if (typeof rawCss !== 'string') return rawCss;
  const trimmed = rawCss.trim();
  if (trimmed === '') return rawCss;
  let names;
  try {
    names = parseFontFamilyList(trimmed);
  } catch (_parseError) {
    return rawCss;
  }
  if (!Array.isArray(names) || names.length <= 1) return rawCss;
  const inner = names.map((name) => quoteFamilyToken(String(name).trim())).filter(Boolean).join(', ');
  if (!inner) return rawCss;
  return quoteCssText(quoteCssText(inner));
}

function invalid(message, details) {
  return airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `createAssemblyFontEngine: ${message}`, details);
}

function normalizeFaceFamily(value, label) {
  if (typeof value !== 'string') {
    throw invalid(`${label}.family must be a non-empty string`);
  }
  let names;
  try {
    names = parseFontFamilyList(value);
  } catch (err) {
    throw invalid(`${label}.family is not a valid CSS family name: ${errorMessage(err)}`, { cause: err });
  }
  if (!names || names.length === 0) {
    throw invalid(`${label}.family must be a non-empty string`);
  }
  return names[0];
}

export function normalizeFaceWeight(value, label, fallback = 400) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 1000) return value;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'normal') return 400;
    if (text === 'bold') return 700;
    const numeric = Number(text);
    if (text !== '' && Number.isFinite(numeric) && numeric >= 1 && numeric <= 1000) return numeric;
  }
  throw invalid(`${label}.weight must be a number in 1..1000 or 'normal'/'bold', got ${JSON.stringify(value)}`);
}

export function normalizeFaceStyle(value, label, fallback = 'normal') {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'normal' || text === 'italic' || text === 'oblique') return text;
  }
  throw invalid(`${label}.style must be 'normal', 'italic' or 'oblique', got ${JSON.stringify(value)}`);
}

function normalizeFaceIndex(value, label) {
  if (value === undefined || value === null) return 0;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 0) {
    throw invalid(`${label}.faceIndex must be a non-negative integer, got ${String(value)}`);
  }
  return numeric;
}

function normalizeFaceDescriptor(raw, index, defaults, labelPrefix = 'options.fontFaces') {
  const label = `${labelPrefix}[${index}]`;
  if (!isPlainObject(raw)) {
    throw invalid(`${label} must be an object face descriptor { family, bytes, weight?, style?, faceIndex? }`);
  }
  const family = normalizeFaceFamily(raw.family !== undefined ? raw.family : raw.fontFamily, label);
  const rawBytes = raw.bytes !== undefined
    ? raw.bytes
    : (raw.fontBytes !== undefined ? raw.fontBytes : raw.data);
  const bytes = binaryBytes(rawBytes);
  if (!bytes || bytes.byteLength === 0) {
    throw invalid(`${label}.bytes must be non-empty binary data (Uint8Array, ArrayBuffer or view)`);
  }
  const weight = normalizeFaceWeight(
    raw.weight !== undefined ? raw.weight : raw.fontWeight,
    label,
    defaults.weight,
  );
  const style = normalizeFaceStyle(
    raw.style !== undefined ? raw.style : raw.fontStyle,
    label,
    defaults.style,
  );
  const faceIndex = normalizeFaceIndex(raw.faceIndex !== undefined ? raw.faceIndex : raw.index, label);
  return Object.freeze({
    family,
    familyKey: family.toLowerCase(),
    weight,
    style,
    faceIndex,
    bytes,
    sizePx: defaults.sizePx,
    sourceIndex: index,
  });
}

function namesFromFamilySpec(spec, label) {
  if (typeof spec === 'string') {
    let names;
    try {
      names = parseFontFamilyList(spec);
    } catch (err) {
      throw invalid(`${label} is not a valid CSS font-family value: ${errorMessage(err)}`, { cause: err });
    }
    if (!names || names.length === 0) throw invalid(`${label} must name at least one family`);
    return names;
  }
  if (Array.isArray(spec)) {
    const out = [];
    for (let i = 0; i < spec.length; i += 1) {
      const item = spec[i];
      if (typeof item !== 'string' || item.trim() === '') {
        throw invalid(`${label}[${i}] must be a non-empty family name string`);
      }
      out.push(item.trim().replace(/^['"]|['"]$/g, ''));
    }
    if (out.length === 0) throw invalid(`${label} must name at least one family`);
    return out;
  }
  throw invalid(`${label} must be a CSS font-family string or an array of family names`);
}

function normalizeFamilyDescriptor(entry, index, defaults) {
  const label = `options.fontFamilies[${index}]`;
  let names;
  let embeddedFace = null;
  if (typeof entry === 'string' || Array.isArray(entry)) {
    names = namesFromFamilySpec(entry, label);
  } else if (isPlainObject(entry)) {
    const familySpec = entry.family !== undefined
      ? entry.family
      : (entry.name !== undefined ? entry.name : (entry.families !== undefined ? entry.families : entry.chain));
    if (familySpec === undefined) {
      throw invalid(`${label} must define family/name/families/chain`);
    }
    names = namesFromFamilySpec(familySpec, `${label}.family`);
    const fallbackRaw = entry.fallback !== undefined ? entry.fallback : entry.fallbacks;
    if (fallbackRaw !== undefined && fallbackRaw !== null) {
      const fallbackNames = namesFromFamilySpec(fallbackRaw, `${label}.fallback`);
      names = names.concat(fallbackNames);
    }
    const rawBytes = entry.bytes !== undefined
      ? entry.bytes
      : (entry.fontBytes !== undefined ? entry.fontBytes : entry.data);
    if (rawBytes !== undefined && rawBytes !== null) {
      if (names.length === 0) throw invalid(`${label} carrying bytes must define a family`);
      embeddedFace = normalizeFaceDescriptor(
        {
          family: names[0],
          bytes: rawBytes,
          weight: entry.weight !== undefined ? entry.weight : entry.fontWeight,
          style: entry.style !== undefined ? entry.style : entry.fontStyle,
          faceIndex: entry.faceIndex !== undefined ? entry.faceIndex : entry.index,
        },
        0,
        defaults,
        `${label}.face`,
      );
    }
  } else {
    throw invalid(`${label} must be a string, array of names or descriptor object`);
  }
  return { names, embeddedFace };
}

/**
 * Normalize `options.fontFaces` / `options.fontFamilies` (+ optional `options.fontBytes`).
 * Returns null when neither new option is present, signalling the legacy single-face path.
 *
 * @param {object} options
 * @returns {null | {
 *   faces: Array<object>,
 *   fallbackFamilies: string[],
 *   defaultChain: string[],
 *   defaultFamily: string,
 *   defaultWeight: number,
 *   defaultStyle: string,
 *   stack: object,
 *   allFaces: Array<object>
 * }}
 */
export function normalizeFontFaceOptions(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const hasFontFaces = opts.fontFaces !== undefined && opts.fontFaces !== null;
  const hasFontFamilies = opts.fontFamilies !== undefined && opts.fontFamilies !== null;
  if (!hasFontFaces && !hasFontFamilies) return null;

  const defaults = {
    sizePx: Number.isFinite(Number(opts.defaultFontSizePx)) && Number(opts.defaultFontSizePx) > 0
      ? Number(opts.defaultFontSizePx)
      : 16,
    weight: normalizeFaceWeight(opts.defaultFontWeight, 'options.defaultFontWeight', 400),
    style: normalizeFaceStyle(opts.defaultFontStyle, 'options.defaultFontStyle', 'normal'),
  };

  const faces = [];
  if (hasFontFaces) {
    if (!Array.isArray(opts.fontFaces)) {
      throw invalid('options.fontFaces must be an array of face descriptors');
    }
    for (let i = 0; i < opts.fontFaces.length; i += 1) {
      faces.push(normalizeFaceDescriptor(opts.fontFaces[i], i, defaults));
    }
  }

  const fallbackFamilies = [];
  const seenFallback = new Set();
  const pushFallback = (name) => {
    const key = name.trim().toLowerCase();
    if (!key || seenFallback.has(key)) return;
    seenFallback.add(key);
    fallbackFamilies.push(name.trim());
  };
  if (hasFontFamilies) {
    const list = Array.isArray(opts.fontFamilies) ? opts.fontFamilies : [opts.fontFamilies];
    for (let i = 0; i < list.length; i += 1) {
      const normalized = normalizeFamilyDescriptor(list[i], i, defaults);
      for (const name of normalized.names) pushFallback(name);
      if (normalized.embeddedFace) {
        const embedded = normalized.embeddedFace;
        const duplicate = faces.some((face) => face.familyKey === embedded.familyKey
          && face.weight === embedded.weight
          && face.style === embedded.style
          && face.faceIndex === embedded.faceIndex
          && face.bytes === embedded.bytes);
        if (!duplicate) faces.push(embedded);
      }
    }
  }

  const explicitFamily = typeof opts.fontFamily === 'string' && opts.fontFamily.trim() !== ''
    ? normalizeFaceFamily(opts.fontFamily, 'options.fontFamily')
    : null;

  // Legacy `fontBytes` participates as an additional face when multi-face options are active.
  if (opts.fontBytes !== undefined && opts.fontBytes !== null) {
    const bytes = binaryBytes(opts.fontBytes);
    if (!bytes || bytes.byteLength === 0) {
      throw invalid('options.fontBytes must be non-empty binary data');
    }
    const family = explicitFamily || (fallbackFamilies.length > 0 ? fallbackFamilies[0] : (faces[0] ? faces[0].family : 'font'));
    const duplicate = faces.some((face) => face.familyKey === family.toLowerCase()
      && face.weight === defaults.weight
      && face.style === defaults.style
      && face.faceIndex === normalizeFaceIndex(opts.faceIndex, 'options.faceIndex')
      && face.bytes === bytes);
    if (!duplicate) {
      faces.push(Object.freeze({
        family,
        familyKey: family.toLowerCase(),
        weight: defaults.weight,
        style: defaults.style,
        faceIndex: normalizeFaceIndex(opts.faceIndex, 'options.faceIndex'),
        bytes,
        sizePx: defaults.sizePx,
        sourceIndex: faces.length,
      }));
    }
  }

  if (faces.length === 0) {
    throw invalid('options.fontFaces/options.fontFamilies require at least one face descriptor with binary bytes');
  }

  const defaultFamily = explicitFamily || (fallbackFamilies.length > 0 ? fallbackFamilies[0] : faces[0].family);
  const defaultChain = [];
  const seenChain = new Set();
  const chainFamilies = hasFontFamilies ? fallbackFamilies : faces.map((face) => face.family);
  for (const name of [defaultFamily, ...chainFamilies]) {
    const key = name.toLowerCase();
    if (seenChain.has(key)) continue;
    seenChain.add(key);
    defaultChain.push(name);
  }

  let stack;
  try {
    stack = createFontStack({ faces: faces.slice() });
  } catch (err) {
    throw invalid(`options.fontFaces/options.fontFamilies were rejected by the font stack matcher: ${errorMessage(err)}`, { cause: err });
  }

  return {
    faces: faces.slice(),
    fallbackFamilies: fallbackFamilies.slice(),
    defaultChain,
    defaultFamily,
    defaultWeight: defaults.weight,
    defaultStyle: defaults.style,
    stack,
    allFaces: faces.slice(),
  };
}

function normalizeCodePoint(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0x10ffff) return value;
  if (typeof value === 'string' && value.length > 0) {
    const cp = value.codePointAt(0);
    if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return cp;
  }
  return null;
}

function familyNamesOf(familyList, fallbackNames) {
  if (familyList === undefined || familyList === null || familyList === '') return fallbackNames.slice();
  if (Array.isArray(familyList)) {
    const names = familyList
      .filter((name) => typeof name === 'string' && name.trim() !== '')
      .map((name) => name.trim().replace(/^['"]|['"]$/g, ''));
    return names.length > 0 ? names : fallbackNames.slice();
  }
  if (typeof familyList === 'string') {
    try {
      const names = parseFontFamilyList(familyList);
      if (names && names.length > 0) return names;
    } catch (_parseError) {
      // Fall through to raw trim / default chain.
    }
    const trimmed = familyList.trim().replace(/^['"]|['"]$/g, '');
    return trimmed ? [trimmed] : fallbackNames.slice();
  }
  return fallbackNames.slice();
}

/**
 * Create the chain/coverage resolver over a normalized multi-face configuration.
 *
 * @param {ReturnType<typeof normalizeFontFaceOptions>} config
 * @returns {{
 *   faces: Array<object>,
 *   fallbackNames: string[],
 *   defaultChainNames: string[],
 *   defaultFamily: string,
 *   chainFor: function,
 *   pickCovering: function,
 *   faceForCodePoint: function,
 *   descriptorOf: function,
 *   size: number
 * }}
 */
export function createMultiFaceResolver(config) {
  if (!isPlainObject(config) || !config.stack) {
    throw invalid('createMultiFaceResolver: normalized font face configuration is required');
  }
  const { stack, faces, fallbackFamilies, defaultChain, defaultFamily } = config;
  const effectiveFallback = defaultChain && defaultChain.length > 0 ? defaultChain.slice() : [defaultFamily];
  const chainCache = new Map();
  const coverageCache = new WeakMap();
  const CHAIN_CACHE_LIMIT = 512;

  function resolveList(names, weight, style) {
    const out = [];
    if (!Array.isArray(names) || names.length === 0) return out;
    try {
      const resolved = stack.resolveChain(names, { weight, style });
      if (Array.isArray(resolved)) {
        for (const face of resolved) {
          if (face && typeof face === 'object') out.push(face);
        }
      }
    } catch (_resolveError) {
      // Invalid chain input: treated as no match.
    }
    return out;
  }

  function chainFor(familyList, weight = 400, style = 'normal') {
    const names = familyNamesOf(familyList, effectiveFallback);
    const cacheKey = `${names.join('\u0001').toLowerCase()}|${weight}|${style}`;
    const cached = chainCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const chain = [];
    const seen = new Set();
    const push = (face) => {
      if (!face || seen.has(face)) return;
      seen.add(face);
      chain.push(face);
    };
    for (const face of resolveList(names, weight, style)) push(face);
    for (const face of resolveList(effectiveFallback, weight, style)) push(face);
    if (chain.length === 0 && faces.length > 0) {
      try {
        const best = matchFontFace(faces, { weight, style });
        if (best) push(best);
      } catch (_matchError) {
        // No faces matchable for this weight/style via direct match.
      }
    }
    if (chainCache.size >= CHAIN_CACHE_LIMIT) chainCache.clear();
    chainCache.set(cacheKey, chain);
    return chain;
  }

  function coverageOf(face, codePoint) {
    const cp = normalizeCodePoint(codePoint);
    if (cp === null || !face || typeof face !== 'object') return null;
    let byCp = coverageCache.get(face);
    if (!byCp) {
      byCp = new Map();
      coverageCache.set(face, byCp);
    }
    if (byCp.has(cp)) return byCp.get(cp);
    let covered;
    try {
      const result = stack.hasCodePoint(face, cp);
      if (result && typeof result.then === 'function') covered = null;
      else covered = result === true ? true : (result === false ? false : null);
    } catch (_coverageError) {
      const code = _coverageError && _coverageError.code;
      if (code === FONT_STACK_ERROR.UNSUPPORTED_CMAP || code === FONT_STACK_ERROR.INVALID_FONT_BYTES
        || code === FONT_STACK_ERROR.CMAP_UNAVAILABLE || code === FONT_STACK_ERROR.INVALID_FACE) {
        covered = null;
      } else {
        covered = null;
      }
    }
    byCp.set(cp, covered);
    return covered;
  }

  function pickCovering(chain, codePoint) {
    if (!Array.isArray(chain) || chain.length === 0) return null;
    const cp = normalizeCodePoint(codePoint);
    if (cp === null) return chain[0];
    for (const face of chain) {
      const covered = coverageOf(face, cp);
      if (covered === true) return face;
      if (covered === null) return face;
    }
    return null;
  }

  function faceForCodePoint(familyList, matchOptions = {}, codePoint) {
    const opts = isPlainObject(matchOptions) ? matchOptions : {};
    const weight = opts.weight === undefined ? 400 : opts.weight;
    const style = opts.style === undefined ? 'normal' : opts.style;
    const chain = chainFor(familyList, weight, style);
    return pickCovering(chain, codePoint) || chain[0] || null;
  }

  function descriptorOf(face, sizePx) {
    const resolvedSize = Number.isFinite(Number(sizePx)) && Number(sizePx) > 0 ? Number(sizePx) : 16;
    if (!face || typeof face !== 'object') {
      return { family: defaultFamily, weight: 400, style: 'normal', sizePx: resolvedSize };
    }
    return {
      family: face.family,
      weight: face.weight,
      style: face.style,
      sizePx: resolvedSize,
    };
  }

  return {
    faces: faces.slice(),
    fallbackNames: fallbackFamilies.slice(),
    defaultChainNames: effectiveFallback.slice(),
    defaultFamily,
    chainFor,
    coverageOf,
    pickCovering,
    faceForCodePoint,
    descriptorOf,
    size: faces.length,
  };
}

export default normalizeFontFaceOptions;

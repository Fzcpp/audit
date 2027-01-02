/**
 * AIR1 font engine adapter for the runtime assembly.
 *
 * Bridges the merged air-font pieces into the object shape expected by `air-runtime`:
 *   - font shaper from the unified core `fs_*` namespace (`crates/audit-core/dist/audit_core.wasm`,
 *     or an injected prebuilt shaper),
 *   - metrics provider: the Rust FontAsset authority (`options.fontAsset` / `options.fontAssets`)
 *     is the only production metric path (M273). Explicit shaper face inputs (`fontBytes` /
 *     `fontFaces`) keep their Rust `fs_*` wasm-backed metrics for rasterization tests; an
 *     engine with neither fails closed on every metric query (no heuristic fallback),
 *   - glyph atlas (`createGlyphAtlas`) filled on demand by `air-runtime` through
 *     `platform.rasterizeGlyph` + `atlas.addGlyphFromPlatform`,
 *   - `layoutText(options)` (air-font text layout), `emitGlyphQuads(options)` (air-font quads),
 *     and `measureText(text, style, extra)` for the layout engine's measure callback.
 *
 * Multi-face mode (`options.fontFaces` / `options.fontFamilies`, see font-faces.mjs):
 *   - every face descriptor is opened in the shaper (`openFace(bytes, { family, weight, style,
 *     faceIndex })`) and listed in `loadTargets` for host `platform.loadFont(family, bytes)`
 *     registration (the assembly awaits each family before releasing frames);
 *   - face selection follows `matchFontFace` / `resolveChain` from air-font-stack; the configured
 *     fallback chain is appended after the requested CSS family list;
 *   - symbol/icon code points no chain face covers (music U+266A/U+266B, gear, hearts, geometric
 *     shapes, dingbats, emoji planes; the M979 heart rescue extended by M1049) fall back to a
 *     registered symbol/emoji face proving cmap coverage, preferring Segoe UI Symbol / Segoe UI
 *     Emoji style families (ASCII case-insensitive, closest weight/style) without ever overriding
 *     Latin/CJK chain coverage;
 *   - `metricsProvider.getAdvance/getKern` pick the first chain face covering the code point
 *     (built-in cmap coverage; unknown coverage falls back to the chain head), and `getMetrics`
 *     reports the primary chain face; `resolveRasterFont(font, codePoint)` routes glyph
 *     rasterization to the covering face's family so CJK text can fall back to a separate face;
 *   - layout/metrics descriptors preserve the complete CSS family list (`layoutFontSpec` accepts
 *     `fontFamilyList` / `familyList` / `fontFamilyCss`, the `fontFamilyStrId` hook, or a comma /
 *     array family list, and emits `family` = canonical list string with `familyList` names;
 *     `firstFontFamilyName` / `normalizeFontFamily` remain single-name helpers) so layoutText,
 *     measureText and rasterization all see the complete requested chain;
 *   - limits: no complex shaping (GSUB), no lazy byte loading, and host `platform.loadFont` has
 *     no weight/style parameters (see font-faces.mjs header).
 *
 * FontAsset metrics authority (M1498, sole metric authority since M273; runtime read-only truth
 * from air-font/font-asset.mjs):
 *   - `options.fontAsset` (decoded FontAsset object, encode-shape object, descriptor
 *     `{ family?, asset | fontAsset | bytes }`, or raw FAF1 Uint8Array/ArrayBuffer) and
 *     `options.fontAssets` (family -> asset map, Map, ordered array, or a single asset) supply
 *     baked metrics/advances/kerns. Raw FAF1 bytes are decoded once via `decodeFontAsset`;
 *     plain objects are canonicalized through `encodeFontAsset` -> `decodeFontAsset` so sparse
 *     tables are sorted and validated identically to binary input. Under the FAF1 v2 encode
 *     default (M159) plain-object input follows an explicit, fail-closed policy:
 *       - an explicit `version: 1` or `version: 2` is honored (`version: 1` keeps the legacy
 *         px layout; `version: 2` requires the v2 units fields);
 *       - a version-less units-shaped v2 object (carrying `advancesUnits` plus
 *         `ascenderUnits` / `descenderUnits` / `lineGapUnits`) encodes through the v2 default;
 *       - a version-less legacy px-shaped object (`advances` / `ascent` / `descent` /
 *         `lineGap` / `xHeight` / `kernPairs` without any v2 units field) is ambiguous under
 *         the v2 default and fails closed with `AIR_ASSEMBLY_INVALID_OPTIONS`
 *         (`details.reason = 'FAF1_LEGACY_PX_OBJECT_AMBIGUOUS'`): callers must set
 *         `version: 1` explicitly or migrate the object to v2 units fields. The encode
 *         version is never guessed silently.
 *   - Units: FAF1 stores advances, kern deltas and face metrics in px at the baked
 *     `asset.fontSizePx` (see font-asset.mjs header + tools/font-asset-bake). A requested
 *     `sizePx` therefore scales by `sizePx / asset.fontSizePx` (which equals design-unit
 *     ratios when the asset was baked at `fontSizePx === unitsPerEm`); header `unitsPerEm` is
 *     reported verbatim. Descent is a positive magnitude like the shaper contract, so
 *     `lineHeightPx = ascentPx + descentPx + lineGapPx` (FAF1 lineGap may be negative, matching
 *     shaper's `lineHeight - (ascent + descent)` convention).
 *   - Sole metric authority (M273): the baked FontAsset (`options.fontAsset` /
 *     `options.fontAssets`) is the only production metric path. The explicit
 *     `options.metricsProvider` injection is rejected (METRICS_PROVIDER_UNSUPPORTED), the
 *     legacy deterministic fallback (`0.5em` advance / `0.8em`+`0.2em` ascent/descent) and the
 *     `1.2em` measureText line-height guess are deleted. A FontAsset-less engine without
 *     explicit shaper face metrics fails closed with `AIR_ASSEMBLY_INVALID_OPTIONS`
 *     (`details.reason = 'FONT_ASSET_REQUIRED'`) on every metric query. Shaper-backed metrics
 *     (Rust `fs_*` wasm) remain only for explicit `fontBytes`/`fontFaces` face inputs and
 *     fail closed when the shaper returns invalid metrics (no synthetic em guess).
 *     FontAsset mode does not require a wasm shaper when no raw face bytes are opened
 *     (a shaper is still created for `fontBytes`/`fontFaces` rasterization only).
 *   - Coverage is never guessed: an asset covers a code point only when
 *     `advanceForCodePoint(asset, cp)` is a finite number AND (when the asset carries a
 *     non-empty `coverageIntervals` table) `codePointInIntervals(asset.coverageIntervals, cp)`
 *     is true. Uncovered code points walk the supplied FontAsset fallback chain; when every
 *     supplied asset lacks the glyph, a `FontAssetMissingAdvanceError` (RangeError carrying
 *     codePoint/family) is thrown. There is no relaxed mode (`strictFontAsset: false` deleted)
 *     and no fallback to shaper metrics or any heuristic when a FontAsset is supplied.
 *   - M192: `fontEngine.getFontAssetSources()` exposes the ordered FontAsset entries with
 *     their canonical FAF1 bytes (`{ family, familyKey, primary, label, bytes }`, plus
 *     `weight` / `style` when non-default; shared read-only Uint8Array) so the Rust layout
 *     kernel registers them via `air_layout_register_font_asset` and computes text-run
 *     metrics with FontChain.
 *   - Text-layout kernel (text-layout-v1, unified core ABI 5): when the exports table passed
 *     through `options.shaperExports` / `options.unifiedCore` / `options.textLayoutExports` /
 *     `options.layoutExports` (or the shaper's own exports) carries the 5 additive
 *     `air_layout_text_*` exports, a `createTextLayoutKernel` facade is created lazily once
 *     over those exports + the primary FAF1 bytes (an FCH1 chain container when several
 *     FontAssets are supplied), cached, and disposed with the engine. `layoutText` /
 *     `measureText` then take per-glyph advances and line-box metrics from the Rust
 *     `air_layout_text_measure` export and query `air_layout_text_break_opportunities` for the
 *     normalized run, while the JS `layoutText` oracle stays the line-layout orchestrator
 *     (line splitting, alignment, justify). A caller-supplied `options.textLayoutKernel` wins
 *     (`null`/`false` disables kernel consumption); `options.textLayoutKernel === undefined`
 *     and a wasm without the text-layout surface keep the unbound JS oracle path. Facade
 *     creation or kernel measure failures propagate as typed `TextLayoutKernelError`.
 *
 * All host access (font bytes, rasterizer, wasm) is injected; no ambient globals are read.
 */

import { createFontShaper } from '../air-font/font-shaper.mjs';
import { createFontCoreAdapter, FONT_CORE_ERROR } from '../air-font/font-core-adapter.mjs';
import {
  createGlyphAtlas,
  detectAtlasPlanKernel,
  emitGlyphQuads as emitGlyphQuadsImpl,
  getAtlasPlanKernelProvider,
  hasAtlasPlanKernelOption,
  setAtlasPlanKernelProvider,
} from '../air-font/glyph-atlas.mjs';
import {
  breakOpportunities as textLayoutBreakOpportunities,
  createTextLayoutKernel,
  hasTextLayoutKernelExports,
  isTabularNumeric,
  layoutText as layoutTextImpl,
} from '../air-font/text-layout.mjs';
import {
  advanceForCodePoint,
  codePointInIntervals,
  decodeFontAsset,
  encodeFontAsset,
  kernForPair,
} from '../air-font/font-asset.mjs';
import { parseFontFamilyList, fontHasCodePoint } from '../air-font-stack/index.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import { trackAtlasMutations } from './atlas-tracker.mjs';
import { createMultiFaceResolver, normalizeFontFaceOptions, fontStyleFallbackOrder } from './font-faces.mjs';

export const FONT_ASSET_MISSING_ADVANCE_CODE = 'AIR_FONT_ASSET_MISSING_ADVANCE';

/**
 * Fail-closed FontAsset coverage error (M1498): thrown when no supplied FontAsset
 * covers a requested code point. Extends RangeError and carries the missing code
 * point and requested family so callers branch on structure instead of parsing text.
 */
export class FontAssetMissingAdvanceError extends RangeError {
  constructor(details = {}) {
    const cp = Number.isInteger(details.codePoint) ? details.codePoint : null;
    const cpHex = cp === null ? null : `U+${cp.toString(16).toUpperCase()}`;
    const raw = details.rawCodePoint !== undefined ? details.rawCodePoint : details.codePoint;
    const family = typeof details.family === 'string' && details.family ? details.family : 'font';
    const checked = Array.isArray(details.checkedAssetFamilies) ? details.checkedAssetFamilies : [];
    const label = cp === null ? `invalid code point ${String(raw)}` : `code point ${cpHex} (${cp})`;
    const checkedText = checked.length > 0 ? ` (checked FontAssets: ${checked.join(', ')})` : '';
    super(`no FontAsset advance for ${label} in family "${family}"${checkedText}`);
    this.name = 'FontAssetMissingAdvanceError';
    this.code = FONT_ASSET_MISSING_ADVANCE_CODE;
    this.errorCode = FONT_ASSET_MISSING_ADVANCE_CODE;
    this.codePoint = cp;
    this.codePointHex = cpHex;
    this.rawCodePoint = raw;
    this.family = family;
    this.requestedFamilies = Array.isArray(details.requestedFamilies) ? details.requestedFamilies.slice() : [];
    this.checkedAssetFamilies = checked.slice();
    this.details = {
      codePoint: cp,
      codePointHex: cpHex,
      rawCodePoint: raw,
      family,
      requestedFamilies: this.requestedFamilies.slice(),
      checkedAssetFamilies: checked.slice(),
    };
  }
}

function isBinaryFontAssetInput(value) {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  return typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer;
}

function normalizeFontAssetFamilyKey(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^['"]|['"]$/g, '').trim().toLowerCase();
}

const GENERIC_MONOSPACE_FAMILY_KEYS = new Set(['monospace', 'ui-monospace']);
const MONOSPACE_FAMILY_NAME_RE = /(?:^|[^a-z])(?:mono|consolas|cascadia|courier|menlo|monaco)(?:[^a-z]|$)|consol|cascadia|courier|sfmono/i;

function isGenericMonospaceFamilyKey(key) {
  return typeof key === 'string' && GENERIC_MONOSPACE_FAMILY_KEYS.has(key);
}

function isMonospaceFamilyName(value) {
  if (typeof value !== 'string') return false;
  const key = normalizeFontAssetFamilyKey(value);
  if (!key) return false;
  return isGenericMonospaceFamilyKey(key) || MONOSPACE_FAMILY_NAME_RE.test(key);
}

function normalizeFontAssetFaceWeight(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 1 || value > 1000) return undefined;
    return normalizeRequestedFontWeight(value, 400);
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === '') return undefined;
    if (text !== 'normal' && text !== 'bold') {
      const n = Number(text.split(/\s+/)[0]);
      if (!Number.isFinite(n) || n < 1 || n > 1000) return undefined;
    }
    const weight = normalizeRequestedFontWeight(text, 400);
    return weight >= 1 && weight <= 1000 ? weight : undefined;
  }
  return undefined;
}

function normalizeFontAssetFaceStyle(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return normalizeRequestedFontStyle(value);
}

// Descriptor form `{ family?, weight?, style?, asset | fontAsset | bytes }`. A FontAsset object
// itself always carries `codePoints`/`advances`, so it is never mistaken for a descriptor.
// `weight` / `style` stay undefined when absent or invalid (default 400 / normal at match time).
function unwrapFontAssetDescriptor(rawInput) {
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) && !isBinaryFontAssetInput(rawInput)
    && rawInput.codePoints === undefined && rawInput.advances === undefined
    && (rawInput.asset !== undefined || rawInput.fontAsset !== undefined || rawInput.bytes !== undefined)) {
    const input = rawInput.asset !== undefined
      ? rawInput.asset
      : (rawInput.fontAsset !== undefined ? rawInput.fontAsset : rawInput.bytes);
    const family = typeof rawInput.family === 'string'
      ? rawInput.family
      : (typeof rawInput.fontFamily === 'string' ? rawInput.fontFamily : undefined);
    const monospace = rawInput.monospace === true || rawInput.isMonospace === true
      || rawInput.genericFamily === 'monospace';
    const rawWeight = rawInput.weight !== undefined ? rawInput.weight : rawInput.fontWeight;
    const rawStyle = rawInput.style !== undefined ? rawInput.style : rawInput.fontStyle;
    return {
      input,
      family,
      monospace,
      weight: normalizeFontAssetFaceWeight(rawWeight),
      style: normalizeFontAssetFaceStyle(rawStyle),
    };
  }
  return { input: rawInput, family: undefined, monospace: false, weight: undefined, style: undefined };
}

function isFontAssetDescriptorObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && !isBinaryFontAssetInput(value)
    && value.codePoints === undefined && value.advances === undefined
    && (value.asset !== undefined || value.fontAsset !== undefined || value.bytes !== undefined);
}

// CSS Fonts 4 weight fallback buckets (same rule as air-font-stack weightPreferenceRank):
// 400..500 checks [target,500] then below target then >500; <400 checks <=target then above;
// >500 checks >=target ascending then below target descending.
function fontAssetWeightPreferenceRank(weight, target) {
  if (target >= 400 && target <= 500) {
    if (weight >= target && weight <= 500) return weight - target;
    if (weight < target) return 2000 + (target - weight);
    return 4000 + (weight - 500);
  }
  if (target < 400) {
    if (weight <= target) return target - weight;
    return 2000 + (weight - target);
  }
  if (weight >= target) return weight - target;
  return 2000 + (target - weight);
}

function compareFontAssetFaceMatch(a, b, targetWeight, styleOrder) {
  const aStyle = requestedStyleBase(a.style !== undefined ? a.style : 'normal');
  const bStyle = requestedStyleBase(b.style !== undefined ? b.style : 'normal');
  const aStyleIndex = styleOrder.indexOf(aStyle);
  const bStyleIndex = styleOrder.indexOf(bStyle);
  const sa = aStyleIndex >= 0 ? aStyleIndex : styleOrder.length;
  const sb = bStyleIndex >= 0 ? bStyleIndex : styleOrder.length;
  if (sa !== sb) return sa - sb;
  const aWeight = normalizeRequestedFontWeight(a.weight, 400);
  const bWeight = normalizeRequestedFontWeight(b.weight, 400);
  return fontAssetWeightPreferenceRank(aWeight, targetWeight)
    - fontAssetWeightPreferenceRank(bWeight, targetWeight);
}

function sortFontAssetFacesByMatch(list, spec) {
  if (list.length <= 1) return list;
  const targetWeight = normalizeRequestedFontWeight(spec.weight, 400);
  const styleOrder = fontStyleFallbackOrder(requestedStyleBase(spec.style));
  return list.slice().sort((a, b) => compareFontAssetFaceMatch(a, b, targetWeight, styleOrder));
}

function explicitFontAssetFamily(rawInput) {
  if (rawInput && typeof rawInput === 'object' && !isBinaryFontAssetInput(rawInput) && !Array.isArray(rawInput)) {
    const family = rawInput.family !== undefined ? rawInput.family : rawInput.fontFamily;
    if (typeof family === 'string' && family.trim() !== '') return family.trim();
  }
  return null;
}

// FAF1 v2 units fields vs legacy v1 px fields (see src/air-font/font-asset.mjs header).
// A version-less plain object carrying v2 units fields is units-shaped and takes the v2
// default; one carrying only legacy px fields is ambiguous under the M159 v2 default.
const V2_UNITS_ASSET_FIELDS = Object.freeze([
  'advancesUnits', 'ascenderUnits', 'descenderUnits', 'lineGapUnits', 'xHeightUnits', 'kernPairsUnits',
]);
const LEGACY_PX_ASSET_FIELDS = Object.freeze([
  'advances', 'ascent', 'descent', 'lineGap', 'xHeight', 'kernPairs',
]);

function hasDefinedAssetField(input, fields) {
  for (const field of fields) {
    if (input[field] !== undefined) return true;
  }
  return false;
}

function isAmbiguousLegacyPxFontAssetObject(input) {
  if (input.version !== undefined) return false;
  return hasDefinedAssetField(input, LEGACY_PX_ASSET_FIELDS)
    && !hasDefinedAssetField(input, V2_UNITS_ASSET_FIELDS);
}

function normalizeFontAssetValue(input, label) {
  if (isBinaryFontAssetInput(input)) {
    try {
      return decodeFontAsset(input);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyFontEngine: ${label} is not valid FAF1 FontAsset bytes: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    let ambiguousLegacyPx = false;
    try {
      ambiguousLegacyPx = isAmbiguousLegacyPxFontAssetObject(input);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyFontEngine: ${label} is not a valid FontAsset object: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    if (ambiguousLegacyPx) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyFontEngine: ${label} is not a valid FontAsset object: version-less legacy px-shaped object is ambiguous under the FAF1 v2 encode default; set version: 1 to encode the legacy v1 px layout explicitly or supply v2 units fields (advancesUnits, ascenderUnits, descenderUnits, lineGapUnits)`,
        { reason: 'FAF1_LEGACY_PX_OBJECT_AMBIGUOUS' },
      );
    }
    try {
      // Canonical round-trip: sorts sparse tables, normalizes kern/interval shapes and
      // validates every field through the same codec that produced the bytes. Explicit
      // `version` fields route through encodeFontAsset's own version resolution;
      // version-less units-shaped objects take the FAF1 v2 default.
      return decodeFontAsset(encodeFontAsset(input));
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyFontEngine: ${label} is not a valid FontAsset object: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
  throw airAssemblyError(
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    `createAssemblyFontEngine: ${label} must be a FontAsset object or FAF1 bytes (Uint8Array/ArrayBuffer)`,
  );
}

export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function parseCssFirstFamilyName(trimmed) {
  try {
    const parsed = parseFontFamilyList(trimmed);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed[0];
  } catch (_parseError) {
    // Caller falls back to its own lenient handling.
  }
  return null;
}

// Array entries are literal family names (a comma inside an entry is part of the name, e.g. a quoted
// CSS family produced by render-plan); strip one matching quote pair through the CSS parser when present.
function literalFamilyName(entry) {
  if (typeof entry !== 'string') return '';
  const trimmed = entry.trim();
  if (trimmed.length === 0) return '';
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.length >= 2 && trimmed[trimmed.length - 1] === quote) {
    const parsed = parseCssFirstFamilyName(trimmed);
    if (parsed !== null) return parsed;
  }
  return trimmed;
}

function isArrayValue(value) {
  try {
    return Array.isArray(value);
  } catch (_isArrayError) {
    return false;
  }
}

export function firstFontFamilyName(value) {
  if (isArrayValue(value)) {
    for (const entry of safeArrayValues(value)) {
      const name = literalFamilyName(entry);
      if (name) return name;
    }
    return '';
  }
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parsed = parseCssFirstFamilyName(trimmed);
  if (parsed !== null) return parsed;
  const first = trimmed.split(',')[0].trim();
  return first.replace(/^['"]|['"]$/g, '').trim();
}

export function normalizeFontFamily(value, fallback = 'font') {
  const first = firstFontFamilyName(value);
  return first || fallback;
}

/* -------------------------------------------------------------------------- */
/* Bounded memo for pure style / font-string parsing (M452)                    */
/*                                                                            */
/* Every memo below is keyed by a complete content fingerprint of the inputs   */
/* that affect the result (never by object identity alone): a changed field    */
/* recomputes immediately. String maps are FIFO-bounded (oldest half dropped   */
/* at the limit); object-keyed entries use a WeakMap so no cross-component     */
/* retention is possible. Returned records are fresh copies (or frozen         */
/* read-only values for internal-only helpers), so a caller mutating a result  */
/* can never poison a later call.                                             */
/* -------------------------------------------------------------------------- */

const PARSE_MEMO_LIMIT = 2048;
const parseMemoStats = {
  familyList: { hits: 0, misses: 0, size: 0 },
  shorthand: { hits: 0, misses: 0, size: 0 },
  descriptor: { hits: 0, misses: 0, size: 0 },
  orderedCandidates: { hits: 0, misses: 0, size: 0 },
  layout: { hits: 0, misses: 0, size: 0, keyLength: 0 },
};

/** Internal memo counters for perf/cache tests (M452). */
export function getFontEngineMemoStats() {
  return {
    familyList: { ...parseMemoStats.familyList },
    shorthand: { ...parseMemoStats.shorthand },
    descriptor: { ...parseMemoStats.descriptor },
    orderedCandidates: { ...parseMemoStats.orderedCandidates },
    layout: { ...parseMemoStats.layout },
  };
}

/** Reset the module memo counters (does not clear live caches). */
export function resetFontEngineMemoStats() {
  for (const bucket of Object.values(parseMemoStats)) {
    bucket.hits = 0;
    bucket.misses = 0;
  }
}

function memoStoreBounded(map, key, value, limit) {
  if (map.size >= limit) {
    let drop = Math.ceil(limit / 2);
    for (const existing of map.keys()) {
      map.delete(existing);
      drop -= 1;
      if (drop <= 0) break;
    }
  }
  map.set(key, value);
}

// Content tag for memo keys: primitives encode losslessly, arrays encode their items,
// anything else (objects/functions/symbols) returns null so the caller skips the memo
// rather than risking a stale hit. Never throws on hostile values.
function memoTag(value, depth = 0) {
  if (value === null) return 'l';
  const type = typeof value;
  if (type === 'string') return `s${value.length}:${value}`;
  if (type === 'number') return `n:${value}`;
  if (type === 'boolean') return value ? 'b1' : 'b0';
  if (type === 'undefined') return 'u';
  if (type === 'bigint') return `g:${value}`;
  if (type !== 'object') return null;
  if (depth >= 2 || !isArrayValue(value)) return null;
  return arrayMemoTag(value, depth);
}

// Array tags are built straight off `value[i]` without the intermediate `safeArrayValues` copy
// and per-item tag variables; the emitted `<length>#<itemTag>` form is identical to the
// item-wise encoder. An unreadable element (throwing getter / proxy trap) skips the memo (null)
// instead of serving a partial tag, and non-array objects / functions / symbols stay untaggable.
function arrayMemoTag(value, depth) {
  let length;
  let out;
  try {
    length = value.length;
    if (!Number.isSafeInteger(length) || length < 0) return null;
    out = `a${length}:`;
    for (let i = 0; i < length; i += 1) {
      const item = value[i];
      let tag;
      if (item === null) tag = 'l';
      else {
        const type = typeof item;
        if (type === 'string') tag = `s${item.length}:${item}`;
        else if (type === 'number') tag = `n:${item}`;
        else if (type === 'boolean') tag = item ? 'b1' : 'b0';
        else if (type === 'undefined') tag = 'u';
        else if (type === 'bigint') tag = `g:${item}`;
        else if (type === 'object') {
          tag = memoTag(item, depth + 1);
          if (tag === null) return null;
        } else return null;
      }
      out += `${tag.length}#${tag}`;
    }
  } catch (_tagError) {
    return null;
  }
  return out;
}

// M945: bounded pure-string memo for candidateMemoKey key composition. Entries are keyed only
// by primitive strings (fingerprint / serialized family tag / descriptor string / mode suffix);
// object inputs never enter these maps and cached values are immutable strings, so returning a
// cached reference cannot alias mutable state. Lookups never skip familyListInputOf or any
// candidate-resolution call; they only reuse the already-derived memoKey string.
const CANDIDATE_KEY_MEMO_LIMIT = 1024;
const CANDIDATE_FAMILY_TAG_MAX_LENGTH = 1024;
const candidateKeyFastMemoByMode = new Map();
const candidateKeyFullMemoByMode = new Map();
const candidateFamilyTagStringMemo = new Map();

function candidateKeyFastString(fingerprint, modeSuffix) {
  let bucket = candidateKeyFastMemoByMode.get(modeSuffix);
  if (bucket === undefined) {
    bucket = new Map();
    candidateKeyFastMemoByMode.set(modeSuffix, bucket);
  }
  const cached = bucket.get(fingerprint);
  if (cached !== undefined) return cached;
  const key = fingerprint + '|' + modeSuffix;
  memoStoreBounded(bucket, fingerprint, key, CANDIDATE_KEY_MEMO_LIMIT);
  return key;
}

function candidateKeyFullString(familyTag, descriptorPart, modeSuffix) {
  let bucket = candidateKeyFullMemoByMode.get(modeSuffix);
  if (bucket === undefined) {
    bucket = { byFamily: new Map(), total: 0 };
    candidateKeyFullMemoByMode.set(modeSuffix, bucket);
  }
  const byFamily = bucket.byFamily;
  const existingByDescriptor = byFamily.get(familyTag);
  if (existingByDescriptor !== undefined) {
    const cached = existingByDescriptor.get(descriptorPart);
    if (cached !== undefined) return cached;
  }
  const key = `${familyTag.length}#${familyTag}|${descriptorPart}|${modeSuffix}`;
  if (bucket.total >= CANDIDATE_KEY_MEMO_LIMIT) {
    byFamily.clear();
    bucket.total = 0;
  }
  let byDescriptor = byFamily.get(familyTag);
  if (byDescriptor === undefined) {
    byDescriptor = new Map();
    byFamily.set(familyTag, byDescriptor);
  }
  byDescriptor.set(descriptorPart, key);
  bucket.total += 1;
  return key;
}

function candidateFamilyTagOf(value) {
  if (typeof value === 'string' && value.length <= CANDIDATE_FAMILY_TAG_MAX_LENGTH) {
    const cached = candidateFamilyTagStringMemo.get(value);
    if (cached !== undefined) return cached;
    const tag = `s${value.length}:${value}`;
    memoStoreBounded(candidateFamilyTagStringMemo, value, tag, CANDIDATE_KEY_MEMO_LIMIT);
    return tag;
  }
  return memoTag(value);
}

// Fast primitive tag for the layout memo key: arrays use the inlined `arrayMemoTag` encoder
// and any other object/function/symbol returns null (the caller skips the cache).
function layoutMemoValueTag(value) {
  if (value === null) return 'l';
  const type = typeof value;
  if (type === 'string') return `s${value.length}:${value}`;
  if (type === 'number') return `n:${value}`;
  if (type === 'boolean') return value ? 'b1' : 'b0';
  if (type === 'bigint') return `g:${value}`;
  if (type === 'object') return memoTag(value);
  return null;
}

// Proven frozen roots: an object enters deepFrozenValues only after its full traversal confirms
// every reachable descendant froze (or was already proven frozen). Frozen slots cannot gain new
// unfrozen references, so a WeakSet hit proves the whole subgraph is frozen (monotonic).
const deepFrozenValues = new WeakSet();
const deepFreezeVisited = new Set();

function deepFreezeInner(value, visited) {
  if (!value || typeof value !== 'object') return true;
  if (deepFrozenValues.has(value)) return true;
  if (visited.has(value)) return true;
  visited.add(value);
  let allFrozen = true;
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (!deepFreezeInner(value[i], visited)) allFrozen = false;
      }
    } else {
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i += 1) {
        if (!deepFreezeInner(value[keys[i]], visited)) allFrozen = false;
      }
    }
    Object.freeze(value);
  } catch (_freezeError) {
    // Hostile/exotic object: leave unfrozen and never record it as proven frozen.
    return false;
  }
  if (!Object.isFrozen(value)) return false;
  if (allFrozen) deepFrozenValues.add(value);
  return allFrozen;
}

function deepFreezeValue(value, seen) {
  if (!value || typeof value !== 'object') return value;
  if (deepFrozenValues.has(value)) return value;
  const isRoot = seen === undefined;
  const visited = isRoot ? deepFreezeVisited : seen;
  deepFreezeInner(value, visited);
  if (isRoot) visited.clear();
  return value;
}

const quoteFamilyMemo = new Map();

function quoteFamilyForCss(name) {
  const key = typeof name === 'string' ? name : null;
  if (key !== null && key.length <= 256) {
    const cached = quoteFamilyMemo.get(key);
    if (cached !== undefined) return cached;
  }
  const value = String(name).trim();
  const quoted = /^[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_\u00A0-\uFFFF-]*(?: [A-Za-z0-9_\u00A0-\uFFFF-]+)*$/.test(value)
    ? value
    : `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  if (key !== null && key.length <= 256) memoStoreBounded(quoteFamilyMemo, key, quoted, PARSE_MEMO_LIMIT);
  return quoted;
}

const FAMILY_LIST_MEMO_MAX_KEY = 1024;
const FAMILY_LIST_MEMO_LIMIT = 512;
const familyStringListMemo = new Map();
const familyArrayListMemo = new Map();
const FAMILY_LIST_NULL = Object.freeze({ miss: true });

function familyListMemoStore(map, key, value) {
  if (map.size >= FAMILY_LIST_MEMO_LIMIT) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
  parseMemoStats.familyList.size = familyStringListMemo.size + familyArrayListMemo.size;
}

// Single-pass depth-0 array tag identical to `memoTag(value)` for arrays, computing string tag
// lengths arithmetically so string elements never allocate intermediate `s<len>:<item>` strings.
function familyArrayMemoTag(value) {
  let length;
  let out;
  try {
    length = value.length;
    if (!Number.isSafeInteger(length) || length < 0) return null;
    out = `a${length}:`;
    for (let i = 0; i < length; i += 1) {
      const item = value[i];
      if (typeof item === 'string') {
        const len = item.length;
        out += `${len + tagLengthOf(len) + 2}#s${len}:${item}`;
        continue;
      }
      if (item === null) out += '1#l';
      else {
        const type = typeof item;
        if (type === 'number') {
          const tag = `n:${item}`;
          out += `${tag.length}#${tag}`;
        } else if (type === 'boolean') out += item ? '2#b1' : '2#b0';
        else if (type === 'undefined') out += '1#u';
        else if (type === 'bigint') {
          const tag = `g:${item}`;
          out += `${tag.length}#${tag}`;
        } else if (type === 'object') {
          const tag = memoTag(item, 1);
          if (tag === null) return null;
          out += `${tag.length}#${tag}`;
        } else return null;
      }
    }
  } catch (_tagError) {
    return null;
  }
  return out;
}

// Normalize a CSS font-family string / name array into `{ names, css }` (ordered names plus the
// canonical complete CSS list string), or null when no family name is present.
export function parseFamilyListInput(value) {
  if (typeof value === 'string') {
    const cached = familyStringListMemo.get(value);
    if (cached !== undefined) {
      parseMemoStats.familyList.hits += 1;
      return cached === FAMILY_LIST_NULL ? null : { names: cached.names.slice(), css: cached.css };
    }
    const cacheable = value.length <= FAMILY_LIST_MEMO_MAX_KEY;
    if (cacheable) parseMemoStats.familyList.misses += 1;
    const result = parseFamilyListString(value);
    if (cacheable) {
      familyListMemoStore(familyStringListMemo, value, result === null
        ? FAMILY_LIST_NULL
        : Object.freeze({ names: Object.freeze(result.names.slice()), css: result.css }));
    }
    return result;
  }
  if (isArrayValue(value)) {
    const key = familyArrayMemoTag(value);
    if (key !== null) {
      const cached = familyArrayListMemo.get(key);
      if (cached !== undefined) {
        parseMemoStats.familyList.hits += 1;
        return cached === FAMILY_LIST_NULL ? null : { names: cached.names.slice(), css: cached.css };
      }
    }
    const names = [];
    let length = 0;
    try {
      length = value.length;
    } catch (_lengthError) {
      length = 0;
    }
    if (Number.isSafeInteger(length) && length > 0) {
      for (let i = 0; i < length; i += 1) {
        let item;
        try {
          item = value[i];
        } catch (_itemError) {
          continue;
        }
        const name = literalFamilyName(item);
        if (name) names.push(name);
      }
    }
    if (names.length === 0) {
      if (key !== null) {
        parseMemoStats.familyList.misses += 1;
        familyListMemoStore(familyArrayListMemo, key, FAMILY_LIST_NULL);
      }
      return null;
    }
    let css = quoteFamilyForCss(names[0]);
    for (let i = 1; i < names.length; i += 1) css += ', ' + quoteFamilyForCss(names[i]);
    if (key !== null) {
      parseMemoStats.familyList.misses += 1;
      familyListMemoStore(familyArrayListMemo, key, Object.freeze({ names: Object.freeze(names.slice()), css }));
    }
    return { names, css };
  }
  return null;
}

function parseFamilyListString(value) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = parseFontFamilyList(trimmed);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const names = parsed.slice();
      let css = quoteFamilyForCss(names[0]);
      for (let i = 1; i < names.length; i += 1) css += ', ' + quoteFamilyForCss(names[i]);
      return { names, css };
    }
  } catch (_parseError) {
    // Fall through to the lenient first-name helper.
  }
  const first = firstFontFamilyName(trimmed);
  if (!first) return null;
  return { names: [first], css: quoteFamilyForCss(first) };
}

function positiveNumber(value, fallback) {
  const n = safeNumber(value, NaN);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/* -------------------------------------------------------------------------- */
/* Canvas / CSS font shorthand parsing (M1005)                                */
/*                                                                            */
/* Canvas 2D `ctx.font` and the CSS `font` shorthand share this grammar:      */
/*   [style] [variant] [weight] <size>[/<line-height>] <family-list>          */
/* e.g. `900 48px Bahnschrift, Arial Black, Microsoft YaHei, sans-serif`,     */
/* `700 12px Cascadia Code, Consolas, monospace`,                             */
/* `italic 600 14px/1.4 "Segoe UI", sans-serif`. The size token (px/em/rem/   */
/* pt/%/bare number) is the anchor: everything before it is style/weight      */
/* keywords, everything after it is the family list. The family tail is       */
/* handed to the CSS family-list parser untouched, so quoted commas,          */
/* quoted multi-word names and unquoted multi-word names (Microsoft YaHei,    */
/* Arial Black, Cascadia Code) survive intact and no `/line-height` fragment  */
/* can stick to the first family name.                                        */
/* Face selection itself stays in air-font-stack / font-faces and follows     */
/* CSS Fonts 4: target < 400 descends below then ascends above; target in     */
/* [400, 500] ascends within [target, 500], then descends below target, then  */
/* ascends above 500; target > 500 ascends at-or-above then descends. A       */
/* missing italic/oblique face falls back to the normal face of the same      */
/* family (never skipping the family); the raster descriptor then carries a   */
/* synthetic slant flag so the host rasterizer can oblique the glyphs.        */
/* -------------------------------------------------------------------------- */

const FONT_SIZE_TOKEN_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|pt|%)?$/i;
const FONT_WEIGHT_TOKEN_RE = /^\d+(?:\.\d+)?$/;

// Split a shorthand pre-size segment into whitespace tokens without splitting
// inside quotes (a quoted family name can never appear before the size, but
// the guard keeps the tokenizer total on hostile input).
function splitShorthandTokens(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      if (current !== '') {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current !== '') tokens.push(current);
  return tokens;
}

// Parse one canvas/CSS `font` shorthand body (`italic 600 14px/1.4 "Segoe UI", sans-serif`).
// Returns { style, weight, sizePx, lineHeightPx, familyCss } or null when the text carries no
// size token followed by a family list (the caller then keeps its legacy behavior). Size units
// other than px/%-of-nothing resolve against the descriptor's default size for em/rem and the
// CSS absolute-size anchor for pt; the game strings that reach this parser are px.
const SHORTHAND_MEMO_NULL = Object.freeze({ miss: true });
const shorthandMemo = new Map();
const shorthandLooksMemo = new Map();
const SHORTHAND_MEMO_MAX_TEXT = 512;

export function parseFontShorthand(text, defaultSizePx = 16) {
  if (typeof text !== 'string') return null;
  const sizeTag = memoTag(defaultSizePx);
  const key = text.length <= SHORTHAND_MEMO_MAX_TEXT && sizeTag !== null
    ? `${text.length}:${text}|${sizeTag}`
    : null;
  if (key !== null) {
    const cached = shorthandMemo.get(key);
    if (cached !== undefined) {
      parseMemoStats.shorthand.hits += 1;
      return cached === SHORTHAND_MEMO_NULL ? null : { ...cached };
    }
  }
  const parsed = parseFontShorthandUncached(text, defaultSizePx);
  if (key !== null) {
    parseMemoStats.shorthand.misses += 1;
    memoStoreBounded(
      shorthandMemo,
      key,
      parsed === null ? SHORTHAND_MEMO_NULL : Object.freeze({ ...parsed }),
      PARSE_MEMO_LIMIT,
    );
    parseMemoStats.shorthand.size = shorthandMemo.size;
  }
  return parsed;
}

function parseFontShorthandUncached(text, defaultSizePx) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const tokens = splitShorthandTokens(trimmed);
  let sizeIndex = -1;
  let sizeToken = null;
  for (let i = 0; i < tokens.length; i += 1) {
    // A size token may carry `/line-height` glued to it (`14px/1.4`, `12px/16px`).
    const head = tokens[i].split('/')[0];
    if (FONT_SIZE_TOKEN_RE.test(head) && /(?:px|em|rem|pt|%)$/i.test(head)) {
      sizeIndex = i;
      sizeToken = tokens[i];
      break;
    }
  }
  if (sizeIndex < 0) return null;
  const slashAt = sizeToken.indexOf('/');
  const sizePart = slashAt >= 0 ? sizeToken.slice(0, slashAt) : sizeToken;
  const lineHeightPart = slashAt >= 0 ? sizeToken.slice(slashAt + 1) : '';
  const fallbackSize = positiveNumber(defaultSizePx, 16);
  const sizeMatch = /^(\d+(?:\.\d+)?|\.\d+)(px|em|rem|pt|%)?$/i.exec(sizePart);
  if (!sizeMatch) return null;
  let sizePx = Number(sizeMatch[1]);
  const sizeUnit = (sizeMatch[2] || '').toLowerCase();
  if (!Number.isFinite(sizePx) || sizePx <= 0) return null;
  if (sizeUnit === 'em' || sizeUnit === 'rem') sizePx *= fallbackSize;
  else if (sizeUnit === '%') sizePx = (sizePx / 100) * fallbackSize;
  else if (sizeUnit === 'pt') sizePx *= 96 / 72;
  let lineHeightPx = null;
  if (lineHeightPart) {
    const lhMatch = /^(\d+(?:\.\d+)?|\.\d+)(px|em|rem|pt|%)?$/i.exec(lineHeightPart);
    if (lhMatch) {
      let lh = Number(lhMatch[1]);
      const lhUnit = (lhMatch[2] || '').toLowerCase();
      if (Number.isFinite(lh) && lh > 0) {
        if (lhUnit === 'em' || lhUnit === 'rem') lh *= sizePx;
        else if (lhUnit === '%') lh = (lh / 100) * sizePx;
        else if (lhUnit === 'pt') lh *= 96 / 72;
        else if (lhUnit === '') lh *= sizePx;
        if (Number.isFinite(lh) && lh > 0) lineHeightPx = lh;
      }
    }
  }
  let style = null;
  let weight = null;
  for (let i = 0; i < sizeIndex; i += 1) {
    const token = tokens[i].toLowerCase();
    if (token === 'italic') {
      if (style === null) style = 'italic';
      continue;
    }
    if (token === 'oblique') {
      if (style === null) style = 'oblique';
      // `oblique 10deg`: the angle is the following token, folded in below.
      continue;
    }
    if (/^[+-]?\d+(?:\.\d+)?deg$/.test(token)) {
      if (style === 'oblique') style = `oblique ${token}`;
      continue;
    }
    if (token === 'normal') continue;
    if (token === 'bold') {
      if (weight === null) weight = 700;
      continue;
    }
    if (token === 'bolder') {
      if (weight === null) weight = 700;
      continue;
    }
    if (token === 'lighter') {
      if (weight === null) weight = 300;
      continue;
    }
    if (FONT_WEIGHT_TOKEN_RE.test(token)) {
      const n = Number(token);
      if (Number.isFinite(n) && n >= 1 && n <= 1000 && weight === null) weight = n;
      continue;
    }
    // font-stretch / font-variant keywords (condensed, small-caps, ...) do not
    // affect face selection here; ignore them rather than failing the parse.
  }
  if (sizeIndex + 1 >= tokens.length) return null;
  // Rebuild the family tail from the original text so quoted commas and
  // original spacing reach parseFontFamilyList verbatim. The size token is
  // located by scanning tokens in order, so track its end offset.
  let cursor = 0;
  let familyStart = -1;
  for (let i = 0; i <= sizeIndex; i += 1) {
    const at = trimmed.indexOf(tokens[i], cursor);
    if (at < 0) return null;
    cursor = at + tokens[i].length;
    if (i === sizeIndex) familyStart = cursor;
  }
  const familyCss = trimmed.slice(familyStart).trim();
  if (!familyCss) return null;
  return { style, weight, sizePx, lineHeightPx, familyCss };
}

// Cheap pre-check: does this family-ish string carry a shorthand size token
// before its family list? Used to decide whether the legacy family parse must
// be replaced by the shorthand parse (a plain family name never matches once
// its leading token is not a size, and digit-led unquoted names are invalid
// CSS family idents anyway).
function looksLikeFontShorthand(text) {
  if (typeof text !== 'string') return false;
  const cacheable = text.length <= SHORTHAND_MEMO_MAX_TEXT;
  if (cacheable) {
    const cached = shorthandLooksMemo.get(text);
    if (cached !== undefined) return cached;
  }
  const verdict = looksLikeFontShorthandUncached(text);
  if (cacheable) memoStoreBounded(shorthandLooksMemo, text, verdict, PARSE_MEMO_LIMIT);
  return verdict;
}

function looksLikeFontShorthandUncached(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const head = trimmed.split(/\s+/)[0].split('/')[0];
  if (FONT_SIZE_TOKEN_RE.test(head) && /(?:px|em|rem|pt|%)$/i.test(head)) return true;
  const tokens = splitShorthandTokens(trimmed);
  for (let i = 0; i < tokens.length; i += 1) {
    const tokenHead = tokens[i].split('/')[0];
    if (FONT_SIZE_TOKEN_RE.test(tokenHead) && /(?:px|em|rem|pt|%)$/i.test(tokenHead)) return true;
    if (FONT_SIZE_TOKEN_RE.test(tokens[i])) continue;
    const lower = tokens[i].toLowerCase();
    if (lower === 'italic' || lower === 'oblique' || lower === 'normal' || lower === 'bold'
      || lower === 'bolder' || lower === 'lighter') continue;
    return false;
  }
  return false;
}

// Fields `shorthandFromStyleFields` reads. Any object carrying a different value for one
// of them misses the fingerprint and recomputes (never a stale parse).
const SHORTHAND_STYLE_KEYS = Object.freeze(['font', 'fontSize', 'family', 'fontFamily']);
const shorthandStyleMemo = new Map();
const SHORTHAND_MEMO_NULL_RESULT = Object.freeze({ miss: true });

function readStyleFieldsForMemo(s, keys) {
  let out = '';
  let i = 0;
  try {
    for (; i < keys.length; i += 1) {
      const raw = s[keys[i]];
      // An explicit `undefined` is read as absent by every descriptor/shorthand reader, so
      // omitting it keeps the fingerprint injective without emitting `key=u;` padding.
      if (raw === undefined) continue;
      const tag = memoTag(raw);
      if (tag === null) return null;
      out += `${keys[i]}=${tag.length}#${tag};`;
    }
  } catch (_readError) {
    return null;
  }
  return out;
}

function styleShorthandFingerprint(s, sizeTag) {
  if (!s || typeof s !== 'object' || sizeTag === null) return null;
  const fields = readStyleFieldsForMemo(s, SHORTHAND_STYLE_KEYS);
  return fields === null ? null : `${fields}|${sizeTag}`;
}

function shorthandFromStyleFields(s, defaultSizePx) {
  const sizeTag = memoTag(defaultSizePx);
  const key = styleShorthandFingerprint(s, sizeTag);
  if (key === null || key.length > 1024) return shorthandFromStyleFieldsUncached(s, defaultSizePx);
  const cached = shorthandStyleMemo.get(key);
  if (cached !== undefined) {
    parseMemoStats.shorthand.hits += 1;
    return cached === SHORTHAND_MEMO_NULL_RESULT ? null : { ...cached };
  }
  parseMemoStats.shorthand.misses += 1;
  const value = shorthandFromStyleFieldsUncached(s, defaultSizePx);
  memoStoreBounded(
    shorthandStyleMemo,
    key,
    value === null ? SHORTHAND_MEMO_NULL_RESULT : Object.freeze({ ...value }),
    PARSE_MEMO_LIMIT,
  );
  parseMemoStats.shorthand.size = shorthandMemo.size + shorthandStyleMemo.size;
  return value;
}

function shorthandFromStyleFieldsUncached(s, defaultSizePx) {
  const fontValue = safeGet(s, 'font', undefined);
  if (typeof fontValue === 'string' && fontValue.trim() !== '') {
    const parsed = parseFontShorthand(fontValue, defaultSizePx);
    if (parsed) return parsed;
  }
  const fontSizeValue = safeGet(s, 'fontSize', undefined);
  let sizeText = null;
  if (typeof fontSizeValue === 'string' && fontSizeValue.trim() !== '') sizeText = fontSizeValue.trim();
  else if (typeof fontSizeValue === 'number' && Number.isFinite(fontSizeValue) && fontSizeValue > 0) sizeText = `${fontSizeValue}px`;
  if (sizeText !== null && sizeText.includes('/')) {
    const familyValue = safeGet(s, 'family', undefined) !== undefined
      ? safeGet(s, 'family', undefined)
      : safeGet(s, 'fontFamily', undefined);
    if (typeof familyValue === 'string' && familyValue.trim() !== '' && !looksLikeFontShorthand(familyValue)) {
      const parsed = parseFontShorthand(`${sizeText} ${familyValue.trim()}`, defaultSizePx);
      if (parsed) return parsed;
    }
  }
  const shorthandCandidates = [
    safeGet(s, 'family', undefined),
    safeGet(s, 'fontFamily', undefined),
  ];
  for (const candidate of shorthandCandidates) {
    if (typeof candidate === 'string' && looksLikeFontShorthand(candidate)) {
      const parsed = parseFontShorthand(candidate, defaultSizePx);
      if (parsed) return parsed;
    }
  }
  return null;
}

function lineHeightPxFromStyle(s, shorthand, sizePx) {
  if (shorthand && shorthand.lineHeightPx !== null && shorthand.lineHeightPx !== undefined) {
    return shorthand.lineHeightPx;
  }
  const raw = safeGet(s, 'lineHeightPx', undefined);
  const numeric = safeNumber(raw, NaN);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const rawLineHeight = safeGet(s, 'lineHeight', undefined);
  if (typeof rawLineHeight === 'number' && Number.isFinite(rawLineHeight) && rawLineHeight > 0) {
    return rawLineHeight <= 4 ? rawLineHeight * sizePx : rawLineHeight;
  }
  if (typeof rawLineHeight === 'string' && rawLineHeight.trim() !== '') {
    const text = rawLineHeight.trim();
    const match = /^(\d+(?:\.\d+)?|\.\d+)(px|em|rem|pt|%)?$/i.exec(text);
    if (match) {
      let lh = Number(match[1]);
      const unit = (match[2] || '').toLowerCase();
      if (Number.isFinite(lh) && lh > 0) {
        if (unit === 'em' || unit === 'rem') lh *= sizePx;
        else if (unit === '%') lh = (lh / 100) * sizePx;
        else if (unit === 'pt') lh *= 96 / 72;
        else if (unit === '') lh *= sizePx;
        if (Number.isFinite(lh) && lh > 0) return lh;
      }
    }
  }
  return null;
}

// Normalize a requested style value to the descriptor's `style` field while
// preserving an explicit oblique angle (`oblique 10deg` stays intact for the
// shaper, which understands it) and mapping anything unrecognized to normal.
export function normalizeRequestedFontStyle(value) {
  if (typeof value !== 'string') return 'normal';
  const text = value.trim().toLowerCase();
  if (text === 'normal' || text === 'italic' || text === 'oblique') return text;
  if (/^oblique\s+[+-]?\d+(?:\.\d+)?\s*deg$/.test(text)) return text;
  if (/^[+-]?\d+(?:\.\d+)?\s*deg$/.test(text)) return `oblique ${text}`;
  return 'normal';
}

function requestedStyleBase(style) {
  const normalized = normalizeRequestedFontStyle(style);
  return normalized.startsWith('oblique') ? 'oblique' : normalized;
}

// CSS font-weight coercion for descriptor requests: 'normal' -> 400, 'bold' -> 700, numeric
// strings parse, variable-font ranges ('100 900') take their low bound. Anything else defaults
// to 400 (never bold). Kept in sync with font-faces.mjs clampFontWeight / resources.mjs.
export function normalizeRequestedFontWeight(value, fallback = 400) {
  const fb = Number.isFinite(safeNumber(fallback, NaN)) && fallback > 0 ? fallback : 400;
  try {
    if (typeof value === 'string') {
      const text = value.trim().toLowerCase();
      if (text === 'normal') return 400;
      if (text === 'bold') return 700;
      if (text === 'bolder') return 700;
      if (text === 'lighter') return 300;
      if (text === '') return fb;
      const first = text.split(/\s+/)[0];
      const n = Number(first);
      if (Number.isFinite(n) && n > 0) return n > 1000 ? 1000 : n;
      return fb;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value <= 0) return fb;
      return value > 1000 ? 1000 : value;
    }
    if (Array.isArray(value)) {
      for (const entry of safeArrayValues(value)) return normalizeRequestedFontWeight(entry, fb);
      return fb;
    }
  } catch (_weightError) {
    return fb;
  }
  return fb;
}

function requestedWeightOf(styleLike, keyA, keyB, fallback) {
  const a = safeGet(styleLike, keyA, undefined);
  if (a !== undefined && a !== null && a !== '') return normalizeRequestedFontWeight(a, 400);
  const b = safeGet(styleLike, keyB, undefined);
  if (b !== undefined && b !== null && b !== '') return normalizeRequestedFontWeight(b, 400);
  return fallback;
}

function nonNegInt(value, fallback) {
  const n = safeNumber(value, NaN);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function isNonEmptyArray(value) {
  if (!isArrayValue(value)) return false;
  try {
    return value.length > 0;
  } catch (_lengthError) {
    return false;
  }
}

function safeArrayValues(value) {
  if (!isArrayValue(value)) return [];
  const items = [];
  let length = 0;
  try {
    length = value.length;
  } catch (_lengthError) {
    return items;
  }
  if (!Number.isSafeInteger(length) || length <= 0) return items;
  for (let i = 0; i < length; i += 1) {
    try {
      items.push(value[i]);
    } catch (_itemError) {
      // Skip unreadable elements so readable family names still resolve.
    }
  }
  return items;
}

function safeGet(target, key, fallback = undefined) {
  if (target === null || target === undefined) return fallback;
  try {
    const value = target[key];
    return value === undefined ? fallback : value;
  } catch (_readError) {
    return fallback;
  }
}

function safeNumber(value, fallback) {
  // M62: numeric fast path — numbers skip the try/catch + Number() (both
  // identity for them); every non-number still goes through the historical
  // guarded coercion, so string/object traps degrade exactly as before.
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  try {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  } catch (_numberError) {
    return fallback;
  }
}

// Matches air-font/text-layout.mjs parsePxNumber(value, fontSizePx, 0, false, true):
// numeric values are px (no multiplier heuristic), strings accept px/em/%/bare numbers,
// negatives are allowed, and 'normal'/empty/invalid fall back to 0.
function wordSpacingPx(value, fontSizePx) {
  if (value === undefined || value === null || value === '' || value === 'normal') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (!s || s === 'normal') return 0;
    if (s.endsWith('px')) {
      const n = Number.parseFloat(s.slice(0, -2));
      return Number.isFinite(n) ? n : 0;
    }
    if (s.endsWith('em')) {
      const n = Number.parseFloat(s.slice(0, -2));
      return Number.isFinite(n) ? n * fontSizePx : 0;
    }
    if (s.endsWith('%')) {
      const n = Number.parseFloat(s.slice(0, -1));
      return Number.isFinite(n) ? (n / 100) * fontSizePx : 0;
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

// Own enumerable data snapshot with `excludeKeys` filtered out. `Object.keys` covers both plain
// and exotic objects in one call (own enumerable string keys only, so inherited/non-enumerable
// fields of class instances and hostile proxies collapse to `{}` instead of throwing); the
// exclusion lookup is skipped entirely when no set is supplied, and unreadable properties are
// omitted rather than thrown.
function safePlainCopy(source, excludeKeys) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  let keys;
  try {
    keys = Object.keys(source);
  } catch (_keysError) {
    return out;
  }
  const hasExclude = excludeKeys !== undefined && excludeKeys !== null;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (hasExclude && excludeKeys.has(key)) continue;
    let value;
    try {
      value = source[key];
    } catch (_readError) {
      // Omit unreadable property so downstream helpers use their defaults.
      continue;
    }
    // Plain assignment defines a writable/enumerable/configurable own data property just like
    // defineProperty on a fresh object, without allocating a descriptor object per key.
    if (key === '__proto__') {
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Build a canonical font descriptor from a style-like object with defaults filled. `family` stays the
 * single primary family (compat), while `familyList` / `familyCss` carry the complete CSS list when
 * the source declares one (full-list fields `fontFamilyList` / `familyList` / `fontFamilyCss` win over
 * `family` / `fontFamily`).
 */
const DESCRIPTOR_STYLE_KEYS = Object.freeze([
  'font', 'fontSize', 'family', 'fontFamily', 'fontFamilyList', 'familyList',
  'fontFamilyCss', 'familyCss', 'fontFamilyName', 'sizePx', 'fontSizePx',
  'weight', 'fontWeight', 'style', 'fontStyle', 'lineHeightPx', 'lineHeight',
]);
const descriptorMemo = new Map();

function tagLengthOf(tagLength) {
  return tagLength < 10 ? 1 : tagLength < 100 ? 2 : tagLength < 1000 ? 3 : String(tagLength).length;
}

function descriptorFingerprint(style, defaultFamily, defaultSizePx) {
  if (!style || typeof style !== 'object') return null;
  let familyPart;
  if (typeof defaultFamily === 'string') {
    const len = defaultFamily.length;
    familyPart = `${len + tagLengthOf(len) + 2}#s${len}:${defaultFamily}|`;
  } else {
    const familyTag = memoTag(defaultFamily);
    if (familyTag === null) return null;
    familyPart = `${familyTag.length}#${familyTag}|`;
  }
  let sizePart;
  if (typeof defaultSizePx === 'number') {
    const num = String(defaultSizePx);
    sizePart = `${num.length + 2}#n:${num}|`;
  } else {
    const sizeTag = memoTag(defaultSizePx);
    if (sizeTag === null) return null;
    sizePart = `${sizeTag.length}#${sizeTag}|`;
  }
  let out = `${familyPart}${sizePart}`;
  try {
    for (let i = 0; i < DESCRIPTOR_STYLE_KEYS.length; i += 1) {
      const key = DESCRIPTOR_STYLE_KEYS[i];
      const raw = style[key];
      if (raw === undefined) continue;
      if (typeof raw === 'string') {
        const len = raw.length;
        out += `${key}=${len + tagLengthOf(len) + 2}#s${len}:${raw};`;
        continue;
      }
      if (raw === null) {
        out += `${key}=1#l;`;
        continue;
      }
      const tag = memoTag(raw);
      if (tag === null) return null;
      out += `${key}=${tag.length}#${tag};`;
    }
  } catch (_readError) {
    return null;
  }
  return out;
}

// Identity-keyed outer cache for descriptorMemoEntry: reuses the precomputed `{ spec, fingerprint }`
// entry while every DESCRIPTOR_STYLE_KEYS value still matches its snapshot, so repeated per-glyph
// advance/kern lookups skip readStyleFieldsForMemo/memoTag/string concatenation entirely.
// computeFontDescriptorFromStyle reads no other style keys (fontFamilyStrId is only consulted by
// familyListInputOf inside candidate selection, which never trusts a descriptor entry alone).
//
// State machine for descriptorIdentityCache slots:
//   - `frozenVerified: true` (deep-frozen plain object + clean Object.prototype/null proto +
//     all own slots data descriptors + any array slots also frozen): a hit only checks
//     `Object.isFrozen(style)` + `Object.getPrototypeOf(style) === slot.proto`, plus direct value
//     checks on non-own keys (so even a Proxy wrapper's `get` trap on absent keys cannot fool it);
//     own frozen data properties (and frozen array elements) are immutable by ECMAScript spec, so
//     no `Object.getOwnPropertyDescriptor` scan and no array re-snapshot runs on hit.
//   - `frozenVerified: false` (non-frozen or shallow-frozen style, or mutable array slots):
//     own descriptors / Object.prototype cleanliness are verified once at snapshot time (cached
//     in `cleanPrototypeCache`), and a hit runs ONE direct comparison loop against `slot.vals` /
//     pre-sized `slot.arrayCopies[i]` without allocating temporary kinds/vals/items arrays.
//     Exotic prototypes/accessors/Proxies that cannot produce a clean snapshot fall back to
//     `computeDescriptorMemoEntry` on every call.
const descriptorIdentityCache = new WeakMap();
const MAX_SNAPSHOT_ARRAY_LENGTH = 256;
const DESCRIPTOR_KEY_COUNT = DESCRIPTOR_STYLE_KEYS.length;
const cleanPrototypeCache = new WeakMap();
const builtinGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const builtinGetPrototypeOf = Object.getPrototypeOf;
const builtinIsFrozen = Object.isFrozen;

// Proxy detection without importing `node:util` (browser/wx safe):
//  - Node: `process.getBuiltinModule('util').types.isProxy` (built-in C++ check, zero trap side effects);
//  - browser/standalone: `structuredClone` throws DataCloneError on a Proxy.
// If neither exists (`proxyProbe === null`) the frozen-skip fast path stays disabled and every hit
// verifies via `descriptorMatchesSnapshot` (which compares actual property values directly).
const proxyProbe = (() => {
  try {
    if (typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function') {
      const util = process.getBuiltinModule('util');
      if (util && util.types && typeof util.types.isProxy === 'function') {
        const fn = util.types.isProxy;
        return (value) => {
          try { return fn(value) === true ? true : false; } catch (_proxyCheckError) { return true; }
        };
      }
    }
  } catch (_builtinError) {
    // Restricted builtin lookup: fall through to structuredClone.
  }
  try {
    if (typeof structuredClone === 'function') {
      return (value) => {
        try { structuredClone(value); return false; } catch (_cloneError) { return true; }
      };
    }
  } catch (_cloneProbeError) {
    // No structuredClone either.
  }
  return null;
})();

// `true` = Proxy, `false` = non-Proxy, `null` = host cannot tell.
function proxyStatus(value) {
  if (proxyProbe === null) return null;
  return proxyProbe(value) === true ? true : false;
}

// Returns true when `proto` (Object.prototype or a chain ending at null/Object.prototype) carries
// no descriptor for DESCRIPTOR_STYLE_KEYS anywhere before Object.prototype, cached per prototype.
function isCleanDescriptorPrototype(proto) {
  if (proto === null) return true;
  if (typeof proto !== 'object') return false;
  const cached = cleanPrototypeCache.get(proto);
  if (cached !== undefined) return cached;
  try {
    for (let current = proto; current !== null && current !== Object.prototype; current = builtinGetPrototypeOf(current)) {
      for (let i = 0; i < DESCRIPTOR_KEY_COUNT; i += 1) {
        if (builtinGetOwnPropertyDescriptor(current, DESCRIPTOR_STYLE_KEYS[i]) !== undefined) {
          cleanPrototypeCache.set(proto, false);
          return false;
        }
      }
    }
    for (let i = 0; i < DESCRIPTOR_KEY_COUNT; i += 1) {
      if (builtinGetOwnPropertyDescriptor(Object.prototype, DESCRIPTOR_STYLE_KEYS[i]) !== undefined) {
        cleanPrototypeCache.set(proto, false);
        return false;
      }
    }
    cleanPrototypeCache.set(proto, true);
    return true;
  } catch (_protoCleanError) {
    cleanPrototypeCache.set(proto, false);
    return false;
  }
}

// Verifies own descriptors once at snapshot time and builds a bit mask of which DESCRIPTOR_STYLE_KEYS
// are own data properties. Returns `-1` on own accessor / non-data slot or throwing trap, and `-2`
// when a Proxy is detected so Proxies bypass identity caching entirely.
function ownDataPropertyMask(value) {
  if (proxyStatus(value) === true) return -2;
  let mask = 0;
  try {
    for (let i = 0; i < DESCRIPTOR_KEY_COUNT; i += 1) {
      const pd = builtinGetOwnPropertyDescriptor(value, DESCRIPTOR_STYLE_KEYS[i]);
      if (pd !== undefined) {
        if (!('value' in pd)) return -1;
        mask |= (1 << i);
      }
    }
    return mask;
  } catch (_ownDescError) {
    return -1;
  }
}

// Only plain objects (Object.prototype / null prototype) with no own accessors and no inherited
// DESCRIPTOR_STYLE_KEYS descriptors enter the identity cache; class instances, custom prototypes
// and Proxies keep the conservative computeDescriptorMemoEntry path.
function isPlainDescriptorIdentityTarget(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    if (proxyProbe !== null && proxyProbe(value)) return false;
    const proto = builtinGetPrototypeOf(value);
    if (proto === null) return true;
    if (proto !== Object.prototype) return false;
    return isCleanDescriptorPrototype(proto);
  } catch (_protoError) {
    return false;
  }
}

function snapshotArraySlot(raw) {
  let length;
  try {
    length = raw.length;
  } catch (_lengthError) {
    return null;
  }
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_SNAPSHOT_ARRAY_LENGTH) return null;
  if (proxyStatus(raw) === true) return null;
  let proto;
  try {
    proto = builtinGetPrototypeOf(raw);
  } catch (_protoError) {
    return null;
  }
  if (proto !== Array.prototype && proto !== null) return null;
  const copy = new Array(length);
  try {
    for (let j = 0; j < length; j += 1) {
      const pd = builtinGetOwnPropertyDescriptor(raw, j);
      if (pd === undefined || !('value' in pd)) return null;
      const item = pd.value;
      const itemType = typeof item;
      if (item !== null && itemType !== 'string' && itemType !== 'number'
        && itemType !== 'boolean' && itemType !== 'undefined') return null;
      if (itemType === 'number' && !Number.isFinite(item)) return null;
      copy[j] = item;
    }
  } catch (_itemError) {
    return null;
  }
  return copy;
}

// Single direct comparison loop against snapshot values; allocates nothing on hit.
function descriptorMatchesSnapshot(style, slot) {
  if (builtinGetPrototypeOf(style) !== slot.proto) return false;
  const vals = slot.vals;
  const arrayCopies = slot.arrayCopies;
  try {
    for (let i = 0; i < DESCRIPTOR_KEY_COUNT; i += 1) {
      const key = DESCRIPTOR_STYLE_KEYS[i];
      const expected = vals[i];
      if (arrayCopies[i] === undefined) {
        if (style[key] !== expected) return false;
      } else {
        const current = style[key];
        if (!isArrayValue(current)) return false;
        const snap = arrayCopies[i];
        const len = snap.length;
        if (current.length !== len) return false;
        for (let j = 0; j < len; j += 1) {
          if (current[j] !== snap[j]) return false;
        }
      }
    }
    return true;
  } catch (_readError) {
    return false;
  }
}

// `frozenVerified` hit path: zero getOwnPropertyDescriptor calls, zero prototype walks.
// Own frozen scalar data properties are spec-immutable (and Proxy `get` traps are spec-bound to
// their exact value); non-own keys and frozen array slots are verified by direct value comparison.
function descriptorFrozenSlotMatches(style, slot) {
  if (!builtinIsFrozen(style) || builtinGetPrototypeOf(style) !== slot.proto) return false;
  const vals = slot.vals;
  const arrayCopies = slot.arrayCopies;
  const ownMask = slot.ownMask;
  try {
    for (let i = 0; i < DESCRIPTOR_KEY_COUNT; i += 1) {
      if ((ownMask & (1 << i)) === 0) {
        if (style[DESCRIPTOR_STYLE_KEYS[i]] !== vals[i]) return false;
      } else if (arrayCopies[i] !== undefined) {
        const current = style[DESCRIPTOR_STYLE_KEYS[i]];
        if (!isArrayValue(current)) return false;
        const snap = arrayCopies[i];
        const len = snap.length;
        if (current.length !== len) return false;
        for (let j = 0; j < len; j += 1) {
          if (current[j] !== snap[j]) return false;
        }
      }
    }
    return true;
  } catch (_readError) {
    return false;
  }
}

// Called only after a snapshot match: promotes a live slot to the frozen fast path once the
// object (and every array slot) is frozen and its prototype is the clean Object.prototype/null.
function tryPromoteSlotToFrozen(style, slot) {
  if (proxyStatus(style) !== false) return false;
  if (!builtinIsFrozen(style) || builtinGetPrototypeOf(style) !== slot.proto) return false;
  if (slot.proto !== Object.prototype && slot.proto !== null) return false;
  if (slot.entry === undefined) return false;
  const arrayCopies = slot.arrayCopies;
  const vals = slot.vals;
  for (let i = 0; i < DESCRIPTOR_KEY_COUNT; i += 1) {
    if (arrayCopies[i] !== undefined && !builtinIsFrozen(vals[i])) return false;
  }
  if (ownDataPropertyMask(style) !== slot.ownMask) return false;
  slot.frozenVerified = true;
  return true;
}

function buildDescriptorSnapshotSlot(style, defaultFamily, defaultSizePx, entry, proto) {
  if (proto !== Object.prototype && proto !== null) return null;
  const ownMask = ownDataPropertyMask(style);
  if (ownMask < 0) return null;
  if (!isCleanDescriptorPrototype(proto)) return null;
  const vals = new Array(DESCRIPTOR_KEY_COUNT);
  const arrayCopies = new Array(DESCRIPTOR_KEY_COUNT);
  let allArraysFrozen = true;
  for (let i = 0; i < DESCRIPTOR_KEY_COUNT; i += 1) {
    const raw = style[DESCRIPTOR_STYLE_KEYS[i]];
    arrayCopies[i] = undefined;
    if (raw === null || typeof raw === 'string' || typeof raw === 'boolean' || raw === undefined) {
      vals[i] = raw;
    } else if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) return null;
      vals[i] = raw;
    } else if (typeof raw === 'object' && isArrayValue(raw)) {
      const copy = snapshotArraySlot(raw);
      if (copy === null) return null;
      vals[i] = raw;
      arrayCopies[i] = copy;
      if (!builtinIsFrozen(raw)) allArraysFrozen = false;
    } else {
      return null;
    }
  }
  // Frozen fast path only when a non-Proxy host probe is available and the object + every array
  // slot are frozen (own scalar values and frozen array elements then cannot change).
  const frozenVerified = proxyStatus(style) === false && builtinIsFrozen(style) && allArraysFrozen;
  return {
    defaultFamily,
    defaultSizePx,
    proto,
    ownMask,
    vals,
    arrayCopies,
    frozenVerified,
    entry,
  };
}

function cloneDescriptor(descriptor) {
  return {
    ...descriptor,
    familyList: descriptor.familyList ? descriptor.familyList.slice() : null,
  };
}

function computeDescriptorMemoEntry(style, defaultFamily, defaultSizePx) {
  const fingerprint = descriptorFingerprint(style, defaultFamily, defaultSizePx);
  if (fingerprint !== null && fingerprint.length <= 2048) {
    const cached = descriptorMemo.get(fingerprint);
    if (cached !== undefined) {
      parseMemoStats.descriptor.hits += 1;
      return cached;
    }
    parseMemoStats.descriptor.misses += 1;
    const computed = computeFontDescriptorFromStyle(style, defaultFamily, defaultSizePx);
    const stored = Object.freeze({
      ...computed,
      familyList: computed.familyList === null ? null : Object.freeze(computed.familyList),
    });
    const entry = { spec: stored, fingerprint };
    memoStoreBounded(descriptorMemo, fingerprint, entry, PARSE_MEMO_LIMIT);
    parseMemoStats.descriptor.size = descriptorMemo.size;
    return entry;
  }
  const computed = computeFontDescriptorFromStyle(style, defaultFamily, defaultSizePx);
  return {
    spec: Object.freeze({ ...computed, familyList: computed.familyList === null ? null : Object.freeze(computed.familyList) }),
    fingerprint: null,
  };
}

// Internal read-only template cache: hot per-glyph advance/kern lookups reuse the frozen
// descriptor entry (and its already-computed fingerprint key) without cloneDescriptor/spread work.
function descriptorMemoEntry(style, defaultFamily, defaultSizePx) {
  if (typeof defaultFamily !== 'string' || typeof defaultSizePx !== 'number'
    || style === null || typeof style !== 'object') {
    return computeDescriptorMemoEntry(style, defaultFamily, defaultSizePx);
  }
  const slot = descriptorIdentityCache.get(style);
  if (slot !== undefined && slot.defaultFamily === defaultFamily && slot.defaultSizePx === defaultSizePx) {
    if (slot.frozenVerified) {
      if (descriptorFrozenSlotMatches(style, slot)) {
        parseMemoStats.descriptor.hits += 1;
        return slot.entry;
      }
    } else if (descriptorMatchesSnapshot(style, slot)) {
      if (builtinIsFrozen(style)) tryPromoteSlotToFrozen(style, slot);
      parseMemoStats.descriptor.hits += 1;
      return slot.entry;
    }
  }
  if (!isPlainDescriptorIdentityTarget(style)) {
    descriptorIdentityCache.delete(style);
    return computeDescriptorMemoEntry(style, defaultFamily, defaultSizePx);
  }
  const entry = computeDescriptorMemoEntry(style, defaultFamily, defaultSizePx);
  const proto = builtinGetPrototypeOf(style);
  const nextSlot = buildDescriptorSnapshotSlot(style, defaultFamily, defaultSizePx, entry, proto);
  if (nextSlot === null) {
    descriptorIdentityCache.delete(style);
    return entry;
  }
  descriptorIdentityCache.set(style, nextSlot);
  return entry;
}

// Public callers get a fresh unfrozen descriptor (and mutable familyList) on both miss and hit.
export function fontDescriptorFromStyle(style, defaultFamily = 'font', defaultSizePx = 16) {
  return cloneDescriptor(descriptorMemoEntry(style, defaultFamily, defaultSizePx).spec);
}

function computeFontDescriptorFromStyle(style, defaultFamily, defaultSizePx) {
  const s = style && typeof style === 'object' ? style : {};
  const fallbackSize = positiveNumber(defaultSizePx, 16);
  const shorthand = shorthandFromStyleFields(s, fallbackSize);
  let rawFamily;
  const fontFamilyList = safeGet(s, 'fontFamilyList', undefined);
  const familyList = safeGet(s, 'familyList', undefined);
  if (isNonEmptyArray(fontFamilyList)) rawFamily = fontFamilyList;
  else if (isNonEmptyArray(familyList)) rawFamily = familyList;
  else if (typeof fontFamilyList === 'string' && fontFamilyList.trim() !== '') rawFamily = fontFamilyList;
  else if (typeof familyList === 'string' && familyList.trim() !== '') rawFamily = familyList;
  else {
    const fontFamilyCss = safeGet(s, 'fontFamilyCss', undefined);
    const familyCss = safeGet(s, 'familyCss', undefined);
    if (typeof fontFamilyCss === 'string' && fontFamilyCss.trim() !== '') rawFamily = fontFamilyCss;
    else if (typeof familyCss === 'string' && familyCss.trim() !== '') rawFamily = familyCss;
    else if (shorthand) rawFamily = shorthand.familyCss;
    else {
      const family = safeGet(s, 'family', undefined);
      const fontFamily = safeGet(s, 'fontFamily', undefined);
      rawFamily = family !== undefined ? family : (fontFamily !== undefined ? fontFamily : safeGet(s, 'fontFamilyName', undefined));
    }
  }
  if (shorthand && (rawFamily === undefined || rawFamily === null || rawFamily === '')) {
    rawFamily = shorthand.familyCss;
  }
  const parsedFamily = parseFamilyListInput(rawFamily);
  const family = parsedFamily ? parsedFamily.names[0] : defaultFamily;
  const rawSizePx = safeGet(s, 'sizePx', undefined);
  const rawFontSizePx = safeGet(s, 'fontSizePx', undefined);
  const rawFontSize = safeGet(s, 'fontSize', undefined);
  // A shorthand size is the same low-preference tier as a string fontSize:
  // explicit numeric sizePx/fontSizePx wins, then a numeric fontSize, then the
  // shorthand size, then a string fontSize, then the default.
  let sizePx;
  if (rawSizePx !== undefined) sizePx = positiveNumber(rawSizePx, fallbackSize);
  else if (rawFontSizePx !== undefined) sizePx = positiveNumber(rawFontSizePx, fallbackSize);
  else if (typeof rawFontSize === 'number') sizePx = positiveNumber(rawFontSize, shorthand ? shorthand.sizePx : fallbackSize);
  else if (shorthand) sizePx = shorthand.sizePx;
  else sizePx = positiveNumber(rawFontSize, fallbackSize);
  const weight = (() => {
    const explicit = requestedWeightOf(s, 'weight', 'fontWeight', -1);
    if (explicit !== -1) return explicit;
    if (shorthand && shorthand.weight !== null && shorthand.weight !== undefined) return shorthand.weight;
    return 400;
  })();
  const styleValue = safeGet(s, 'style', undefined);
  const fontStyleValue = safeGet(s, 'fontStyle', undefined);
  const explicitStyle = typeof styleValue === 'string' && styleValue
    ? styleValue
    : (typeof fontStyleValue === 'string' && fontStyleValue ? fontStyleValue : null);
  const rawStyle = explicitStyle !== null
    ? explicitStyle
    : (shorthand && shorthand.style ? shorthand.style : 'normal');
  const requestedStyle = normalizeRequestedFontStyle(rawStyle);
  const lineHeightPx = lineHeightPxFromStyle(s, shorthand, sizePx);
  return {
    family,
    familyList: parsedFamily ? parsedFamily.names.slice() : null,
    familyCss: parsedFamily ? parsedFamily.css : null,
    weight,
    style: requestedStyle,
    sizePx,
    lineHeightPx,
  };
}

/**
 * Create the assembly font engine.
 * @param {object} options
 * @param {object} [options.shaper] prebuilt AirFontShaper-compatible instance
 * @param {object} [options.shaperExports] unified-core exports table (M132) wrapped through
 *   the canonical `createFontCoreAdapter({ fontExports })` + `createFontShaper({ adapter })`
 *   when `shaper` is absent (FONT capability gating happens in the assembly)
 * @param {Uint8Array|ArrayBuffer} [options.fontBytes] optional face bytes opened in the shaper
 * @param {Array<object>} [options.fontFaces] multi-face descriptors `{ family, bytes, weight?, style?, faceIndex? }`
 * @param {Array<string|string[]|object>} [options.fontFamilies] fallback chain descriptors
 * @param {string} [options.fontFamily]
 * @param {number} [options.defaultFontSizePx]
 * @param {object|Uint8Array|ArrayBuffer} [options.fontAsset] REQUIRED FontAsset (decoded object,
 *   encode-shape object, `{ family?, asset|fontAsset|bytes }` descriptor, or raw FAF1 bytes)
 *   backing the metrics provider (M1498/M273). Plain objects need an explicit `version` or
 *   v2 units fields (version-less legacy px-shaped objects fail closed; see file header)
 * @param {object|Array|Map} [options.fontAssets] additional FontAssets for family lookup and the
 *   missing-glyph fallback chain: `{ family: assetOrBytes }` map, Map, ordered array, or a single
 *   asset; when every supplied asset lacks a code point `FontAssetMissingAdvanceError` is thrown
 *   instead of guessing `0.5em`
 * @param {string} [options.fontAssetFamily] explicit family binding for `options.fontAsset`
 * @param {function} [options.resolveFontFamilyList] StyleResolver font-family intern lookup
 *   `(ref) => raw CSS font-family string | null`; lets style records carrying `fontFamilyStrId`
 *   resolve their complete family list
 * @param {object} [options.atlas] prebuilt glyph atlas
 * @param {object} [options.atlasOptions]
 * @param {function} [options.fontGate] fail-closed guard evaluated before any text layout/emit work
 *   (the assembly uses it to block frames while host font registration is pending or failed)
 */
export function createAssemblyFontEngine(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyFontEngine: options object is required');
  }
  // M273: explicit options.metricsProvider injection is removed — the Rust FontAsset
  // authority is the only metric path. Callers must supply a baked FontAsset (web/wx
  // boot already reject metricsProvider; wx's explicit fontMetricsProvider path now
  // fails closed at assembly creation instead of injecting JS metric sources).
  if (options.metricsProvider !== undefined && options.metricsProvider !== null) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAssemblyFontEngine: options.metricsProvider is no longer supported; the Rust FontAsset authority is the only metric path (supply options.fontAsset/options.fontAssets)',
      { reason: 'METRICS_PROVIDER_UNSUPPORTED' },
    );
  }
  const defaultSizePx = positiveNumber(
    options.defaultFontSizePx !== undefined ? options.defaultFontSizePx : options.fontSizePx,
    16,
  );
  const defaultWeight = normalizeRequestedFontWeight(options.defaultFontWeight, 400);
  const defaultStyle = typeof options.defaultFontStyle === 'string' && options.defaultFontStyle
    ? options.defaultFontStyle
    : 'normal';
  const fontGate = typeof options.fontGate === 'function' ? options.fontGate : null;
  const resolveFontFamilyList = typeof options.resolveFontFamilyList === 'function'
    ? options.resolveFontFamilyList
    : null;
  // Families opened through this adapter (authoritative when an injected shaper has no hasFamily()).
  const openedFamilies = new Set();
  const passThroughUnknownFamily = options.passThroughUnknownFamily === true;

  // Multi-face mode is opt-in: no fontFaces/fontFamilies option keeps the legacy single-face path
  // byte-compatible (same openFace call, same metrics fallback, same resolveRasterFont rules).
  const multiFace = normalizeFontFaceOptions({
    fontFaces: options.fontFaces,
    fontFamilies: options.fontFamilies,
    fontBytes: options.fontBytes,
    fontFamily: options.fontFamily,
    defaultFontSizePx: defaultSizePx,
    defaultFontWeight: defaultWeight,
    defaultFontStyle: defaultStyle,
    faceIndex: options.faceIndex,
  });
  const defaultFamily = multiFace ? multiFace.defaultFamily : normalizeFontFamily(options.fontFamily, 'font');
  const loadTargets = [];
  let multiResolver = null;

  // FontAsset options (M1498): normalized once into an ordered entry list:
  //   { family: string | null, familyKey: string | null, asset: decodedFontAsset,
  //     bytes: canonical FAF1 Uint8Array, label, weight, style? }
  // `weight` is the face weight (descriptor weight, or 400 when bare bytes / omitted);
  // `style` is present only when a non-normal face style was declared on the descriptor.
  // `fontAsset` is the primary asset; `fontAssets` adds family-bound or fallback assets.
  // `bytes` is what the layout kernel registers via air_layout_register_font_asset.
  const fontAssetEntries = [];
  let fontAssetPrimaryEntry = null;
  let fontAssetHasNonDefaultFace = false;
  const fontAssetOptionActive = (options.fontAsset !== undefined && options.fontAsset !== null)
    || (options.fontAssets !== undefined && options.fontAssets !== null);
  if (fontAssetOptionActive) {
    const pushFontAssetEntry = (rawInput, familyHint, label) => {
      const unwrapped = unwrapFontAssetDescriptor(rawInput);
      const weight = unwrapped.weight !== undefined ? unwrapped.weight : 400;
      const style = unwrapped.style !== undefined ? unwrapped.style : undefined;
      if (weight !== 400 || (style !== undefined && requestedStyleBase(style) !== 'normal')) {
        fontAssetHasNonDefaultFace = true;
      }
      const asset = normalizeFontAssetValue(unwrapped.input, label);
      const hinted = typeof familyHint === 'string' && familyHint.trim() !== '' ? familyHint.trim() : null;
      const explicit = hinted || (typeof unwrapped.family === 'string' && unwrapped.family.trim() !== ''
        ? unwrapped.family.trim()
        : null) || explicitFontAssetFamily(unwrapped.input);
      let bytes = null;
      if (isBinaryFontAssetInput(unwrapped.input)) {
        const raw = toBytes(unwrapped.input);
        bytes = raw ? new Uint8Array(raw) : null;
      } else {
        try {
          bytes = encodeFontAsset(asset);
        } catch (err) {
          throw airAssemblyError(
            AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
            `createAssemblyFontEngine: ${label} could not be encoded to canonical FAF1 bytes: ${errorMessage(err)}`,
            { cause: err },
          );
        }
      }
      if (!bytes || bytes.byteLength === 0) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
          `createAssemblyFontEngine: ${label} resolved to empty FAF1 bytes`,
        );
      }
      const entry = {
        family: explicit,
        familyKey: explicit ? normalizeFontAssetFamilyKey(explicit) : null,
        monospace: unwrapped.monospace === true || isMonospaceFamilyName(explicit),
        asset,
        bytes,
        label,
        weight,
      };
      if (style !== undefined && requestedStyleBase(style) !== 'normal') entry.style = style;
      fontAssetEntries.push(entry);
      return entry;
    };
    if (options.fontAsset !== undefined && options.fontAsset !== null) {
      const familyHint = typeof options.fontAssetFamily === 'string' && options.fontAssetFamily.trim() !== ''
        ? options.fontAssetFamily
        : null;
      fontAssetPrimaryEntry = pushFontAssetEntry(options.fontAsset, familyHint, 'options.fontAsset');
    }
    if (options.fontAssets !== undefined && options.fontAssets !== null) {
      const rawAssets = options.fontAssets;
      if (Array.isArray(rawAssets)) {
        for (let i = 0; i < rawAssets.length; i += 1) {
          pushFontAssetEntry(rawAssets[i], null, `options.fontAssets[${i}]`);
        }
      } else if (typeof Map !== 'undefined' && rawAssets instanceof Map) {
        let index = 0;
        for (const [family, value] of rawAssets) {
          pushFontAssetEntry(value, typeof family === 'string' ? family : null, `options.fontAssets entry ${index}`);
          index += 1;
        }
      } else if (isBinaryFontAssetInput(rawAssets)
        || (rawAssets && typeof rawAssets === 'object'
          && (rawAssets.codePoints !== undefined || rawAssets.advances !== undefined))) {
        pushFontAssetEntry(rawAssets, null, 'options.fontAssets');
      } else if (isFontAssetDescriptorObject(rawAssets)) {
        pushFontAssetEntry(rawAssets, null, 'options.fontAssets');
      } else if (rawAssets && typeof rawAssets === 'object') {
        const keys = Object.keys(rawAssets);
        for (let i = 0; i < keys.length; i += 1) {
          pushFontAssetEntry(rawAssets[keys[i]], keys[i], `options.fontAssets[${JSON.stringify(keys[i])}]`);
        }
      } else {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
          'createAssemblyFontEngine: options.fontAssets must be an object map, Map, array of FontAssets/FAF1 bytes, or a single FontAsset',
        );
      }
    }
    if (fontAssetEntries.length === 0) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        'createAssemblyFontEngine: options.fontAsset/options.fontAssets resolved to no FontAsset entries',
      );
    }
  }
  const fontAssetMode = fontAssetEntries.length > 0;
  const fontAssetSources = Object.freeze(fontAssetEntries.map((entry) => {
    const source = {
      family: entry.family,
      familyKey: entry.familyKey,
      primary: entry === fontAssetPrimaryEntry,
      label: entry.label,
      bytes: entry.bytes,
    };
    // Keep the default 400/normal source shape byte-identical to the pre-weight shape;
    // only a non-default weight adds `weight`, and only a non-normal style adds `style`.
    if (entry.weight !== 400) source.weight = entry.weight;
    if (entry.style !== undefined) source.style = entry.style;
    return Object.freeze(source);
  }));

  let shaper = options.shaper && typeof options.shaper === 'object'
    && typeof options.shaper.getAdvance === 'function'
    && typeof options.shaper.getMetrics === 'function'
    ? options.shaper
    : null;
  let ownsShaper = false;
  if (!shaper) {
    const shaperExports = options.shaperExports && typeof options.shaperExports === 'object'
      ? options.shaperExports
      : null;
    const opensRawFaces = multiFace !== null
      || (options.fontBytes !== undefined && options.fontBytes !== null);
    if (shaperExports) {
      // M132: unified-core binding with the FONT namespace supplied no
      // explicit shaper; wrap the shared core exports (same memory)
      // through the canonical fs_* adapter.
      let adapter;
      try {
        adapter = createFontCoreAdapter({ fontExports: shaperExports });
      } catch (err) {
        if (err && err.code === FONT_CORE_ERROR.MISSING_EXPORTS && Array.isArray(err.missing)) {
          throw airAssemblyError(
            AIR_ASSEMBLY_ERROR.SHAPER_FAILED,
            `createAssemblyFontEngine: unified-core exports are missing font shaper exports: ${err.missing.join(', ')}`,
            { missing: err.missing },
          );
        }
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.SHAPER_FAILED,
          `createAssemblyFontEngine: failed to create font shaper from unified-core exports: ${errorMessage(err)}`,
          { cause: err },
        );
      }
      try {
        shaper = createFontShaper({ adapter });
        ownsShaper = true;
      } catch (err) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.SHAPER_FAILED,
          `createAssemblyFontEngine: failed to create font shaper from unified-core exports: ${errorMessage(err)}`,
          { cause: err },
        );
      }
    } else if (fontAssetMode && !opensRawFaces) {
      // FontAsset mode: baked FAF1 assets are the runtime metrics truth; no wasm shaper needed.
    } else {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
        'createAssemblyFontEngine: a unified-core font binding (options.shaperExports) or a prebuilt options.shaper is required',
      );
    }
  }

  let faceOpened = false;
  if (multiFace) {
    if (typeof shaper.openFace !== 'function') {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
        'createAssemblyFontEngine: supplied shaper has no openFace(fontBytes, options) method',
      );
    }
    for (let i = 0; i < multiFace.faces.length; i += 1) {
      const face = multiFace.faces[i];
      try {
        shaper.openFace(face.bytes, {
          family: face.family,
          fontSizePx: face.sizePx,
          weight: face.weight,
          style: face.style,
          faceIndex: face.faceIndex,
        });
      } catch (err) {
        if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
          `createAssemblyFontEngine: openFace failed for family "${face.family}" (weight ${face.weight}, style ${face.style}): ${errorMessage(err)}`,
          { cause: err },
        );
      }
      openedFamilies.add(face.family);
      faceOpened = true;
      loadTargets.push({
        family: face.family,
        weight: face.weight,
        style: face.style,
        faceIndex: face.faceIndex,
        bytes: face.bytes,
      });
    }
    multiResolver = createMultiFaceResolver(multiFace);
  } else if (options.fontBytes !== undefined && options.fontBytes !== null) {
    const fontBytes = toBytes(options.fontBytes);
    if (!fontBytes || fontBytes.byteLength === 0) {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        'createAssemblyFontEngine: options.fontBytes must be non-empty binary data',
      );
    }
    if (typeof shaper.openFace !== 'function') {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
        'createAssemblyFontEngine: supplied shaper has no openFace(fontBytes, options) method',
      );
    }
    try {
      shaper.openFace(fontBytes, {
        family: defaultFamily,
        fontSizePx: defaultSizePx,
        weight: defaultWeight,
        style: defaultStyle,
        faceIndex: nonNegInt(options.faceIndex, 0),
      });
      openedFamilies.add(defaultFamily);
      faceOpened = true;
      loadTargets.push({
        family: defaultFamily,
        weight: defaultWeight,
        style: defaultStyle,
        faceIndex: nonNegInt(options.faceIndex, 0),
        bytes: fontBytes,
      });
    } catch (err) {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
        `createAssemblyFontEngine: openFace failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  let atlas = options.atlas && typeof options.atlas === 'object' ? options.atlas : null;

  // M536: default atlas-plan kernel binding. When this engine's own unified-core
  // binding (shaperExports / unifiedCore / textLayoutExports / layoutExports, or
  // the shaper's exports/adapter) carries the additive `fs_atlas_plan*` surface,
  // the atlas created below plans through the Rust kernel and the module
  // provider is bound for the engine lifetime so standalone `planGlyphAtlas`
  // calls use the same kernel. A binding without the surface leaves both the
  // atlas and the module provider on the JS path; an explicit
  // `options.atlasPlanKernel` (`null` disables) controls the binding directly.
  function resolveAtlasPlanKernelSource() {
    if (options.atlasPlanKernel !== undefined) {
      if (options.atlasPlanKernel === null) return null;
      const explicit = detectAtlasPlanKernel(options.atlasPlanKernel);
      if (explicit === null) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
          'createAssemblyFontEngine: options.atlasPlanKernel is not an atlas-plan kernel (expected plan(request), a font-core adapter with hasAtlasPlan, or wasm exports carrying fs_atlas_plan/fs_atlas_plan_output_ptr/fs_atlas_plan_output_len)',
        );
      }
      return explicit;
    }
    const unified = options.unifiedCore && typeof options.unifiedCore === 'object' ? options.unifiedCore : null;
    const candidates = [
      [options.shaperExports, null],
      [options.textLayoutExports, null],
      [options.layoutExports, null],
      [unified, null],
      [shaper && shaper.exports, shaper && shaper.memory],
      [shaper && shaper.adapter, null],
    ];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i][0];
      const memoryHint = candidates[i][1];
      if (!candidate || typeof candidate !== 'object') continue;
      const wrapped = candidate.exports && typeof candidate.exports === 'object'
        && typeof candidate.fs_atlas_plan !== 'function'
        ? candidate.exports
        : candidate;
      const memory = memoryHint
        || (candidate.memory && typeof candidate.memory === 'object' ? candidate.memory : null)
        || (wrapped.memory && typeof wrapped.memory === 'object' ? wrapped.memory : null);
      const binding = { exports: wrapped, memory };
      // A source carrying the fs_atlas_plan* surface but failing kernel binding
      // fails closed (typed error propagates); a source without the surface
      // keeps the JS path.
      const kernel = detectAtlasPlanKernel(binding);
      if (kernel !== null) return kernel;
    }
    return null;
  }

  let atlasPlanKernelFacade = null;
  try {
    atlasPlanKernelFacade = resolveAtlasPlanKernelSource();
  } catch (err) {
    if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
    if (err && err.name === 'AirAssemblyError') throw err;
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAssemblyFontEngine: failed to resolve atlas-plan kernel: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  if (!atlas) {
    const rawAtlasOptions = options.atlasOptions && typeof options.atlasOptions === 'object' ? options.atlasOptions : {};
    let atlasOptions = rawAtlasOptions;
    if (!hasAtlasPlanKernelOption(rawAtlasOptions)) {
      if (atlasPlanKernelFacade !== null) {
        atlasOptions = { ...rawAtlasOptions, atlasPlanKernel: atlasPlanKernelFacade };
      } else if (options.atlasPlanKernel === null) {
        // Explicit per-engine disable: the atlas never binds the module provider.
        atlasOptions = { ...rawAtlasOptions, atlasPlanKernel: null };
      }
    }
    try {
      atlas = createGlyphAtlas(atlasOptions);
    } catch (err) {
      if (ownsShaper && typeof shaper.dispose === 'function') shaper.dispose();
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyFontEngine: failed to create glyph atlas: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  // Provider lifecycle state (installed once just before the engine is
  // returned, restored by dispose() with an identity guard so nested engines
  // and test sentinels are never clobbered).
  let atlasPlanProviderInstalled = false;
  let atlasPlanProviderInstalledValue = null;
  let atlasPlanProviderPrevious = null;

  function restoreAtlasPlanKernelProvider() {
    if (!atlasPlanProviderInstalled) return;
    const installed = atlasPlanProviderInstalledValue;
    const previous = atlasPlanProviderPrevious;
    atlasPlanProviderInstalled = false;
    atlasPlanProviderInstalledValue = null;
    atlasPlanProviderPrevious = null;
    try {
      if (getAtlasPlanKernelProvider() === installed) {
        setAtlasPlanKernelProvider(previous ?? null);
      }
    } catch (_atlasPlanProviderRestoreError) {
      // Best-effort teardown.
    }
  }

  // Install mutation tracking as soon as the atlas exists (idempotent for injected/prebuilt
  // atlases): the texture pipeline uses per-page tokens to gate pixel hashing and re-uploads.
  const atlasTracker = trackAtlasMutations(atlas);

  function hasRegisteredFamily(family) {
    if (!family) return false;
    if (shaper && typeof shaper.hasFamily === 'function') {
      try {
        if (shaper.hasFamily(family) === true) return true;
      } catch (_familyError) {
        // Fall through to the families actually opened through this adapter.
      }
    }
    return openedFamilies.has(family);
  }

  function rawFaceFamily(face) {
    if (!face || typeof face !== 'object') return undefined;
    const family = safeGet(face, 'family', undefined);
    if (family !== undefined && family !== null) return family;
    const fontFamily = safeGet(face, 'fontFamily', undefined);
    if (fontFamily !== undefined && fontFamily !== null) return fontFamily;
    return undefined;
  }

  // Style records produced by air-style carry `fontFamilyStrId` referring to the resolver's
  // interned CSS font-family declaration (which may list several families). Prefer the complete
  // list from explicit normalized fields / the interned declaration over a single family name.
  function familyListInputOf(fontLike) {
    if (!fontLike || typeof fontLike !== 'object') return undefined;
    const fontFamilyList = safeGet(fontLike, 'fontFamilyList', undefined);
    const familyList = safeGet(fontLike, 'familyList', undefined);
    if (isNonEmptyArray(fontFamilyList)) return fontFamilyList;
    if (isNonEmptyArray(familyList)) return familyList;
    if (typeof fontFamilyList === 'string' && fontFamilyList.trim() !== '') return fontFamilyList.trim();
    if (typeof familyList === 'string' && familyList.trim() !== '') return familyList.trim();
    const fontFamilyCss = safeGet(fontLike, 'fontFamilyCss', undefined);
    const familyCss = safeGet(fontLike, 'familyCss', undefined);
    if (typeof fontFamilyCss === 'string' && fontFamilyCss.trim() !== '') return fontFamilyCss.trim();
    if (typeof familyCss === 'string' && familyCss.trim() !== '') return familyCss.trim();
    if (resolveFontFamilyList) {
      const ref = safeGet(fontLike, 'fontFamilyStrId', undefined);
      if (ref !== undefined && ref !== null && ref !== 0xffffffff) {
        try {
          const raw = resolveFontFamilyList(ref);
          if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
        } catch (_familyListError) {
          // Fall through to the descriptor's own family field.
        }
      }
    }
    const shorthand = shorthandFromStyleFields(fontLike, defaultSizePx);
    if (shorthand) return shorthand.familyCss;
    return rawFaceFamily(fontLike);
  }

  // Canonical requested style base for chain matching: an oblique angle
  // descriptor (`oblique 10deg`) matches the oblique group in font-faces.
  function matchStyleOf(spec) {
    return requestedStyleBase(spec && spec.style);
  }

  // Synthetic slant is needed exactly when the requested style is italic or
  // oblique but the matched face is upright: CSS Fonts then synthesizes the
  // slant from the normal face instead of skipping to the next family.
  function syntheticSlantFor(requestedStyle, chosenFace) {
    const requested = requestedStyleBase(requestedStyle);
    if (requested !== 'italic' && requested !== 'oblique') return false;
    const chosenStyle = chosenFace && typeof chosenFace === 'object'
      ? requestedStyleBase(chosenFace.style)
      : 'normal';
    return chosenStyle === 'normal';
  }

  function normalizeFaceCodePoint(value) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0x10ffff) return value;
    if (typeof value === 'string' && value.length > 0) {
      const cp = value.codePointAt(0);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return cp;
    }
    return null;
  }

  function fontIdOfFace(face) {
    if (!face || typeof face !== 'object') return null;
    const family = face.family !== undefined && face.family !== null ? String(face.family)
      : (face.fontFamily !== undefined && face.fontFamily !== null ? String(face.fontFamily) : '');
    const weight = face.weight !== undefined && face.weight !== null ? face.weight : 400;
    const style = face.style !== undefined && face.style !== null ? String(face.style) : 'normal';
    const faceIndex = face.faceIndex !== undefined && face.faceIndex !== null ? face.faceIndex : 0;
    return `${family}|${weight}|${style}|${faceIndex}`;
  }

  function chosenFaceFor(face, codePoint, chain) {
    const cp = normalizeFaceCodePoint(codePoint);
    if (cp === null) return null;
    const picked = multiResolver.pickCovering(chain, cp);
    if (picked !== null && picked !== undefined) {
      return { face: picked, covered: multiResolver.coverageOf(picked, cp) !== false };
    }
    const rescued = pickSymbolRescueFace(chain, cp, face);
    if (rescued) return { face: rescued, covered: true };
    return { face: chain[0] ?? null, covered: false };
  }

  // Symbol rescue (M979 hearts, extended by M1049 to the full icon/emoji ranges): code points no
  // chain face covers (e.g. U+2661 WHITE HEART SUIT or U+266A MUSIC NOTE missing from a Latin
  // primary and from the CJK fallback) may still be covered by another registered face outside
  // the requested chain — typically a system symbol face such as 'Segoe UI Symbol' / 'Segoe UI
  // Emoji' (the M1042 manifest now loads both). Only faces proven to cover the code point
  // (built-in cmap read) rescue; unknown coverage never overrides a chain face, and a face
  // already in the chain is never re-picked here.
  // The rescue is deliberately narrow: it only fires for symbol/icon-style code points
  // (Dingbats U+2700..U+27BF, Miscellaneous Symbols U+2600..U+26FF — music notes, gears and
  // hearts included — geometric shapes U+25A0..U+25FF, the emoji planes U+1F000..U+1FAFF, and
  // the legacy symbol ranges) that real primary fonts commonly lack while a symbol face covers
  // distinctly. CJK ideographs and other text code points keep the exact chain contract (an
  // explicitly truncated CSS family list must not silently gain CJK metrics), so CJK priority is
  // untouched: the rescue stage always runs after the chain pickCovering step.
  // Preference order among proven covering faces: exact well-known symbol/emoji families first
  // ('Segoe UI Symbol', then 'Segoe UI Emoji', matching the platform's Windows catalog names),
  // then other symbol-named faces, then normal style over italic/oblique, closest weight, then
  // declaration order. Family matching is ASCII case-insensitive so a manifest entry registered
  // as 'segoe ui symbol' still wires up.
  const faceCoversByCmapCache = new WeakMap();
  function faceCoversByCmap(face, cp) {
    if (!face || typeof face !== 'object' || typeof face.bytes === 'undefined') return false;
    let byCp = faceCoversByCmapCache.get(face);
    if (!byCp) {
      byCp = new Map();
      faceCoversByCmapCache.set(face, byCp);
    }
    if (byCp.has(cp)) return byCp.get(cp);
    let covered = false;
    try {
      const bytes = toBytes(safeGet(face, 'bytes', undefined));
      if (bytes && bytes.byteLength > 0) {
        const faceIndex = nonNegInt(safeGet(face, 'faceIndex', undefined), 0);
        covered = fontHasCodePoint(bytes, cp, faceIndex) === true;
      }
    } catch (_cmapError) {
      covered = false;
    }
    byCp.set(cp, covered);
    return covered;
  }

  function isSymbolRescueCodePoint(cp) {
    if (typeof cp !== 'number' || !Number.isInteger(cp)) return false;
    return (
      (cp >= 0x2000 && cp <= 0x206f) // general punctuation (includes variation selectors' neighbors)
      || (cp >= 0x2100 && cp <= 0x214f) // letterlike symbols
      || (cp >= 0x2190 && cp <= 0x21ff) // arrows
      || (cp >= 0x2200 && cp <= 0x22ff) // mathematical operators
      || (cp >= 0x2300 && cp <= 0x23ff) // miscellaneous technical
      || (cp >= 0x2460 && cp <= 0x24ff) // enclosed alphanumerics
      || (cp >= 0x2500 && cp <= 0x257f) // box drawing
      || (cp >= 0x2580 && cp <= 0x259f) // block elements
      || (cp >= 0x25a0 && cp <= 0x25ff) // geometric shapes
      || (cp >= 0x2600 && cp <= 0x26ff) // miscellaneous symbols (heart suits live here)
      || (cp >= 0x2700 && cp <= 0x27bf) // dingbats
      || (cp >= 0x2900 && cp <= 0x297f) // arrows-B
      || (cp >= 0x2b00 && cp <= 0x2bff) // misc symbols and arrows
      || (cp >= 0x1f000 && cp <= 0x1faff) // emoji / pictographs / emoticons (M1049)
      || (cp >= 0xf000 && cp <= 0xf8ff) // private use (icon fonts)
    );
  }

  const SYMBOL_FACE_NAME_RE = /symbol|emoji|dingbat|icons?/i;

  // Well-known platform symbol/emoji families in preference order (Windows catalog names from
  // air-font-stack: 'Segoe UI Symbol' covers the misc-symbol/dingbat blocks incl. music notes,
  // 'Segoe UI Emoji' covers the emoji planes). Cross-platform equivalents keep the ASCII
  // case-insensitive match working for manifests loaded on other hosts.
  const PREFERRED_SYMBOL_FAMILIES = Object.freeze([
    'segoe ui symbol',
    'segoe ui emoji',
    'apple color emoji',
    'noto color emoji',
    'symbola',
  ]);

  function symbolFaceNameOf(face) {
    const family = safeGet(face, 'family', undefined);
    const fontFamily = safeGet(face, 'fontFamily', undefined);
    const raw = typeof family === 'string' && family ? family : (typeof fontFamily === 'string' ? fontFamily : '');
    return raw.trim().replace(/^['"]|['"]$/g, '').trim().toLowerCase();
  }

  function preferredSymbolRank(nameKey) {
    const index = PREFERRED_SYMBOL_FAMILIES.indexOf(nameKey);
    return index >= 0 ? index : PREFERRED_SYMBOL_FAMILIES.length;
  }

  function pickSymbolRescueFace(chain, cp, requestedFace) {
    if (!multiFace || !Array.isArray(multiFace.faces)) return null;
    if (!isSymbolRescueCodePoint(cp)) return null;
    const requestedSpec = requestedFace && typeof requestedFace === 'object'
      ? descriptorMemoEntry(requestedFace, defaultFamily, defaultSizePx).spec
      : null;
    const requestedWeight = requestedSpec ? requestedSpec.weight : 400;
    const requestedStyle = requestedSpec ? requestedStyleBase(requestedSpec.style) : 'normal';
    const styleOrder = fontStyleFallbackOrder(requestedStyle);
    let facesSnapshot;
    try {
      facesSnapshot = multiFace.faces.slice();
    } catch (_facesError) {
      return null;
    }
    let best = null;
    let bestScore = null;
    for (let i = 0; i < facesSnapshot.length; i += 1) {
      const candidate = facesSnapshot[i];
      if (!candidate || typeof candidate !== 'object') continue;
      if (Array.isArray(chain) && chain.includes(candidate)) continue;
      if (!faceCoversByCmap(candidate, cp)) continue;
      const weight = normalizeRequestedFontWeight(safeGet(candidate, 'weight', undefined), 400);
      const candidateStyle = requestedStyleBase(safeGet(candidate, 'style', undefined) ?? 'normal');
      const styleIndex = styleOrder.indexOf(candidateStyle);
      // M88: one normalized name serves both score components. Previously
      // `symbolFaceNameOf` ran twice per candidate (rank lookup + the
      // symbol-like regex test re-read family/fontFamily through safeGet
      // and re-trimmed/re-lowercased the same string) — the regex verdict
      // on the already-normalized key is identical.
      const nameKey = symbolFaceNameOf(candidate);
      // Well-known symbol/emoji families first, then other symbol-named faces over incidental
      // coverage; then the CSS style fallback order for the requested style (so a normal-style
      // request never lands on an italic symbol face while a normal one covers); then closest
      // weight; then declaration order.
      const score = [
        preferredSymbolRank(nameKey),
        SYMBOL_FACE_NAME_RE.test(nameKey) ? 0 : 1,
        styleIndex >= 0 ? styleIndex : styleOrder.length,
        Math.abs(weight - requestedWeight),
        i,
      ];
      if (bestScore === null || compareSymbolRescueScore(score, bestScore) < 0) {
        best = candidate;
        bestScore = score;
      }
    }
    return best;
  }

  function compareSymbolRescueScore(a, b) {
    for (let k = 0; k < a.length; k += 1) {
      if (a[k] !== b[k]) return a[k] - b[k];
    }
    return 0;
  }

  // Resolves the chain of registered faces for a font descriptor (requested family list first,
  // configured fallback chain appended). Multi-face mode only.
  function multiChainFor(font) {
    const spec = descriptorMemoEntry(font, defaultFamily, defaultSizePx).spec;
    const rawFamily = familyListInputOf(font);
    const chain = multiResolver.chainFor(
      rawFamily !== undefined ? rawFamily : spec.family,
      spec.weight,
      matchStyleOf(spec),
    );
    return { spec, chain };
  }

  // Maps a requested descriptor to an open face family when possible; CSS families that were
  // never loaded fall back to the assembly's registered face so metrics stay deterministic.
  function resolveFaceSpec(face) {
    // resolveFaceSpec returns fresh descriptor objects on every branch, so reading
    // the frozen internal template here never leaks frozen objects to callers.
    const spec = descriptorMemoEntry(face, defaultFamily, defaultSizePx).spec;
    const rawFamily = familyListInputOf(face);
    const requested = firstFontFamilyName(rawFamily !== undefined ? rawFamily : '');
    if (multiResolver) {
      const chain = multiResolver.chainFor(
        rawFamily !== undefined ? rawFamily : spec.family,
        spec.weight,
        matchStyleOf(spec),
      );
      if (chain.length > 0) {
        const descriptor = multiResolver.descriptorOf(chain[0], spec.sizePx);
        if (syntheticSlantFor(spec.style, chain[0])) descriptor.syntheticSlant = true;
        return descriptor;
      }
      if (requested && passThroughUnknownFamily) {
        return { family: requested, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
      }
      return { family: defaultFamily, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
    }
    if (requested && hasRegisteredFamily(requested)) {
      return { family: requested, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
    }
    if (requested && passThroughUnknownFamily) {
      return { family: requested, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
    }
    return { family: defaultFamily, weight: spec.weight, style: spec.style, sizePx: spec.sizePx };
  }

  // Aligns the descriptor handed to host glyph rasterization with the family metrics resolved to,
  // so an unknown CSS family is rasterized from the same registered face that produced its metrics
  // (rasterizing under an unloaded CSS family name would silently substitute the fallback font).
  // In multi-face mode the code point selects the first chain face covering it (CJK fallback).
  // Without an opened face (size-based fallback metrics) the host rasterizer still receives a single
  // first family name rather than a quoted full CSS list, which canvas font strings would treat as one
  // non-existent family name.
  function resolveRasterFont(font, codePoint) {
    const input = font && typeof font === 'object' ? font : {};
    const spec = descriptorMemoEntry(input, defaultFamily, defaultSizePx).spec;
    const rawFamily = familyListInputOf(input);
    const requested = firstFontFamilyName(rawFamily !== undefined ? rawFamily : '');
    // Never let a hostile descriptor getter escape resolveRasterFont: fall back to the
    // canonical spec (default family at the requested weight) for the copy step.
    function rasterCopy(patch) {
      const out = safePlainCopy(input, null);
      for (const key of Object.keys(patch)) {
        try {
          Object.defineProperty(out, key, { value: patch[key], enumerable: true, writable: true, configurable: true });
        } catch (_defineError) {
          // Hostile copy target: the canonical fields below still apply.
        }
      }
      return out;
    }
    const inputSizePx = safeGet(input, 'sizePx', undefined);
    const resolvedSizePx = inputSizePx !== undefined ? inputSizePx : spec.sizePx;
    if (!faceOpened) {
      if (!requested || safeGet(input, 'family', undefined) === requested) return input;
      return rasterCopy({ family: requested });
    }
    if (multiResolver) {
      const chain = multiResolver.chainFor(rawFamily !== undefined ? rawFamily : spec.family, spec.weight, matchStyleOf(spec));
      if (chain.length === 0) {
        if (requested && passThroughUnknownFamily) {
          if (safeGet(input, 'family', undefined) === requested) return input;
          return rasterCopy({ family: requested, sizePx: resolvedSizePx });
        }
        if (safeGet(input, 'family', undefined) === defaultFamily) return input;
        return rasterCopy({ family: defaultFamily, sizePx: resolvedSizePx });
      }
      let chosen = codePoint !== undefined && codePoint !== null
        ? (multiResolver.pickCovering(chain, codePoint) || chain[0])
        : chain[0];
      if (codePoint !== undefined && codePoint !== null) {
        const cpNow = normalizeFaceCodePoint(codePoint);
        if (cpNow !== null && chosen && multiResolver.coverageOf(chosen, cpNow) === false) {
          const rescued = pickSymbolRescueFace(chain, cpNow, input);
          if (rescued) chosen = rescued;
        }
      }
      const inputWeight = requestedWeightOf(input, 'weight', 'fontWeight', -1);
      const rawInputStyle = safeGet(input, 'style', undefined);
      const inputStyle = typeof rawInputStyle === 'string' && rawInputStyle ? rawInputStyle.toLowerCase() : 'normal';
      const syntheticSlant = syntheticSlantFor(spec.style, chosen);
      // A descriptor that only carries the weight as a CSS string ('normal'/'bold'/'700' under
      // fontWeight) must be rewritten with the numeric weight even when family/style already
      // match: passthrough callers and the glyph rasterizer key on `weight`, and a string there
      // used to select the wrong face bucket downstream (bold-like regular HUD text).
      const weightIsCssString = typeof safeGet(input, 'weight', undefined) === 'string'
        || typeof safeGet(input, 'fontWeight', undefined) === 'string';
      const inputSyntheticSlant = safeGet(input, 'syntheticSlant', undefined) === true;
      if (!weightIsCssString && !syntheticSlant && !inputSyntheticSlant
        && safeGet(input, 'family', undefined) === chosen.family && inputWeight === chosen.weight && inputStyle === chosen.style) {
        return input;
      }
      const patch = {
        family: chosen.family,
        weight: chosen.weight,
        style: chosen.style,
        sizePx: resolvedSizePx,
      };
      if (syntheticSlant) patch.syntheticSlant = true;
      else if (inputSyntheticSlant && requestedStyleBase(spec.style) !== 'normal') patch.syntheticSlant = true;
      return rasterCopy(patch);
    }
    let family;
    if (requested && hasRegisteredFamily(requested)) family = requested;
    else if (requested && passThroughUnknownFamily) family = requested;
    else family = defaultFamily;
    if (safeGet(input, 'family', undefined) === family) return input;
    return rasterCopy({ family, sizePx: resolvedSizePx });
  }

  // Shaper-backed metrics (Rust fs_* wasm through the injected shaper) stay reachable
  // only for explicit shaper face inputs (multi-face fontFaces / opened fontBytes);
  // they inherit real Rust metrics and NEVER fall back to synthetic em guesses.
  let shaperBackedMetricsProvider = null;
  if (multiResolver) {
    shaperBackedMetricsProvider = {
      hasKerning: true,
      getAdvance(face, codePoint) {
        const { spec, chain } = multiChainFor(face);
        const cp = normalizeFaceCodePoint(codePoint);
        let chosen = (cp !== null ? multiResolver.pickCovering(chain, cp) : null) || chain[0] || null;
        if (chosen && cp !== null && multiResolver.coverageOf(chosen, cp) === false) {
          const rescued = pickSymbolRescueFace(chain, cp, face);
          if (rescued) chosen = rescued;
        }
        if (!chosen) return shaper.getAdvance(resolveFaceSpec(face), codePoint);
        return shaper.getAdvance(multiResolver.descriptorOf(chosen, spec.sizePx), codePoint);
      },
      getAdvanceForCodePoint(face, codePoint) {
        const { spec, chain } = multiChainFor(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp === null || chain.length === 0) {
          const advance = shaper.getAdvance(resolveFaceSpec(face), codePoint);
          const descriptor = resolveFaceSpec(face);
          return { codePoint, advance, face: descriptor.family, fontId: fontIdOfFace(descriptor), covered: false };
        }
        const choice = chosenFaceFor(face, cp, chain);
        const chosen = choice ? choice.face : null;
        const covered = choice ? choice.covered : false;
        const advance = chosen
          ? shaper.getAdvance(multiResolver.descriptorOf(chosen, spec.sizePx), cp)
          : shaper.getAdvance(resolveFaceSpec(face), codePoint);
        const handle = chosen ?? resolveFaceSpec(face);
        return {
          codePoint: cp,
          advance,
          face: chosen ? chosen.family : handle.family,
          fontId: fontIdOfFace(chosen ?? handle),
          covered,
        };
      },
      resolveForCodePoint(face, codePoint) {
        const { chain } = multiChainFor(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp === null || chain.length === 0) {
          const descriptor = resolveFaceSpec(face);
          return { codePoint, face: descriptor.family, fontId: fontIdOfFace(descriptor), covered: false };
        }
        const choice = chosenFaceFor(face, cp, chain);
        const chosen = choice ? choice.face : null;
        const handle = chosen ?? resolveFaceSpec(face);
        return {
          codePoint: cp,
          face: chosen ? chosen.family : handle.family,
          fontId: fontIdOfFace(chosen ?? handle),
          covered: choice ? choice.covered : false,
        };
      },
      getFontId(face, codePoint) {
        const { chain } = multiChainFor(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp === null || chain.length === 0) return fontIdOfFace(resolveFaceSpec(face));
        const choice = chosenFaceFor(face, cp, chain);
        return fontIdOfFace(choice ? choice.face : resolveFaceSpec(face));
      },
      getKern(face, leftCodePoint, rightCodePoint) {
        if (typeof shaper.getKern !== 'function') return 0;
        const { spec, chain } = multiChainFor(face);
        if (chain.length === 0) {
          const k = shaper.getKern(resolveFaceSpec(face), leftCodePoint, rightCodePoint);
          return Number.isFinite(k) ? k : 0;
        }
        const leftCp = normalizeFaceCodePoint(leftCodePoint);
        const rightCp = normalizeFaceCodePoint(rightCodePoint);
        let leftFace = (leftCp !== null ? multiResolver.pickCovering(chain, leftCp) : null) || chain[0];
        if (leftFace && leftCp !== null && multiResolver.coverageOf(leftFace, leftCp) === false) {
          const rescued = pickSymbolRescueFace(chain, leftCp, face);
          if (rescued) leftFace = rescued;
        }
        if (rightCp !== null) {
          const rightFace = multiResolver.pickCovering([leftFace], rightCp)
            || (multiResolver.coverageOf(leftFace, rightCp) === false ? pickSymbolRescueFace(chain, rightCp, face) : null);
          if (rightFace !== leftFace) return 0;
        }
        const k = shaper.getKern(multiResolver.descriptorOf(leftFace, spec.sizePx), leftCodePoint, rightCodePoint);
        return Number.isFinite(k) ? k : 0;
      },
      getMetrics(face) {
        const { spec, chain } = multiChainFor(face);
        const m = chain.length > 0
          ? shaper.getMetrics(multiResolver.descriptorOf(chain[0], spec.sizePx))
          : shaper.getMetrics(resolveFaceSpec(face));
        if (!m || typeof m !== 'object') {
          throw airAssemblyError(
            AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
            'createAssemblyFontEngine: shaper returned invalid metrics (synthetic em fallback removed)',
          );
        }
        return { ...m };
      },
    };
  } else if (faceOpened) {
    shaperBackedMetricsProvider = {
      hasKerning: true,
      getAdvance(face, codePoint) {
        return shaper.getAdvance(resolveFaceSpec(face), codePoint);
      },
      getKern(face, leftCodePoint, rightCodePoint) {
        if (typeof shaper.getKern !== 'function') return 0;
        const k = shaper.getKern(resolveFaceSpec(face), leftCodePoint, rightCodePoint);
        return Number.isFinite(k) ? k : 0;
      },
      getMetrics(face) {
        const m = shaper.getMetrics(resolveFaceSpec(face));
        if (!m || typeof m !== 'object') {
          throw airAssemblyError(
            AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
            'createAssemblyFontEngine: shaper returned invalid metrics (synthetic em fallback removed)',
          );
        }
        return { ...m };
      },
    };
  }

  // Sole metric authority (M273): in production the FontAsset provider is the only metrics
  // source. The former legacy deterministic fallback (0.5em advance, 0.8em/0.2em
  // ascent/descent) and the 1.2em measureText line-height guess are deleted; when neither a
  // FontAsset nor explicit shaper face metrics exist every metric query fails closed.
  function fontAssetRequiredError() {
    return airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAssemblyFontEngine: a baked FontAsset (options.fontAsset / options.fontAssets) is required; the Rust FontAsset authority is the only metric path (JS legacy/0.5em/1.2em metric fallbacks are removed)',
      { reason: 'FONT_ASSET_REQUIRED' },
    );
  }

  function createMissingFontAssetMetricsProvider() {
    return {
      hasKerning: false,
      fontAssetBacked: false,
      getAdvance() { throw fontAssetRequiredError(); },
      getAdvanceForCodePoint() { throw fontAssetRequiredError(); },
      resolveForCodePoint() { throw fontAssetRequiredError(); },
      getFontId() { throw fontAssetRequiredError(); },
      getKern() { throw fontAssetRequiredError(); },
      getMetrics() { throw fontAssetRequiredError(); },
    };
  }

  function createFontAssetMetricsProvider() {
    const entries = fontAssetEntries;
    const primaryEntry = fontAssetPrimaryEntry;

    function requestedFamilyNames(face, knownSpec) {
      const names = [];
      const seen = new Set();
      const addName = (name) => {
        if (typeof name !== 'string') return;
        const trimmed = name.trim();
        if (!trimmed) return;
        const key = normalizeFontAssetFamilyKey(trimmed);
        if (!key || seen.has(key)) return;
        seen.add(key);
        names.push(trimmed);
      };
      const parsed = parseFamilyListInput(familyListInputOf(face));
      if (parsed && parsed.names.length > 0) {
        for (const name of parsed.names) addName(name);
      } else {
        const spec = knownSpec || descriptorMemoEntry(face, defaultFamily, defaultSizePx).spec;
        addName(spec.family);
      }
      if (multiResolver) {
        try {
          const { chain } = multiChainFor(face);
          for (const chainFace of chain) {
            if (chainFace && typeof chainFace === 'object') addName(chainFace.family);
          }
        } catch (_chainError) {
          // Chain resolution failure keeps the requested family list as-is.
        }
      }
      if (names.length === 0) addName(defaultFamily);
      return names;
    }

    // Content-keyed bounded memo: metrics faces are rebuilt per layoutText call
    // (text-layout makeMetricReader), so an identity WeakMap would never hit.
    const candidateMemo = new Map();
    const CANDIDATE_MEMO_LIMIT = 512;
    const candidateModeSuffix = `${fontAssetHasNonDefaultFace ? 'w' : ''}${multiResolver ? 'm' : 's'}`;
    const candidateKeyBySpecEntry = new WeakMap();
    const candidatesBySpecEntry = new WeakMap();
    const lookupBySpecEntry = new WeakMap();

    function candidateMemoKey(face, spec, fingerprint, memoKeyOwner) {
      if (memoKeyOwner !== undefined) {
        const owned = candidateKeyBySpecEntry.get(memoKeyOwner);
        if (owned !== undefined) return owned;
      }
      // When the descriptor fingerprint is available (all DESCRIPTOR_STYLE_KEYS content-tagged
      // plus default family/size), it determines `familyListInputOf(face)` unless a
      // resolveFontFamilyList callback reads an active `fontFamilyStrId`. Callers passing
      // `memoKeyOwner` have already proven `fontFamilyStrId` cannot reach `resolveFontFamilyList`.
      let memoKey;
      if (fingerprint !== null && (!resolveFontFamilyList || memoKeyOwner !== undefined)) {
        memoKey = candidateKeyFastString(fingerprint, candidateModeSuffix);
      } else {
        const familyTag = candidateFamilyTagOf(familyListInputOf(face));
        if (familyTag === null) return null;
        // Include the full descriptor fingerprint (all DESCRIPTOR_STYLE_KEYS incl. weight/fontWeight
        // and style/fontStyle + defaults) plus familyListInputOf and fontAssetHasNonDefaultFace so
        // weight/style changes always change the key.
        const descriptorPart = fingerprint === null
          ? `${spec.family}|${spec.familyCss}|${spec.weight}|${spec.style}|${spec.sizePx}`
          : fingerprint;
        memoKey = candidateKeyFullString(familyTag, descriptorPart, candidateModeSuffix);
      }
      if (memoKeyOwner !== undefined) candidateKeyBySpecEntry.set(memoKeyOwner, memoKey);
      return memoKey;
    }

    // Internal callers receive the frozen cached arrays directly (read-only iteration only).
    // `resolvedCandidates` is an optional pre-verified candidate result bound to `specEntry`
    // by fontLookupForFace's fast path (same specEntry reference => same descriptor fields).
    function orderedCandidatesEntry(face, specEntry, resolvedCandidates, memoKeyOwner) {
      if (resolvedCandidates !== undefined) {
        parseMemoStats.orderedCandidates.hits += 1;
        return resolvedCandidates;
      }
      const resolvedSpecEntry = specEntry || descriptorMemoEntry(face, defaultFamily, defaultSizePx);
      const { spec, fingerprint } = resolvedSpecEntry;
      const memoKey = candidateMemoKey(face, spec, fingerprint, memoKeyOwner);
      if (memoKey !== null) {
        const cached = candidateMemo.get(memoKey);
        if (cached !== undefined) {
          parseMemoStats.orderedCandidates.hits += 1;
          return cached;
        }
      }
      const names = requestedFamilyNames(face, spec);
      const ordered = [];
      const seenEntries = new Set();
      for (const name of names) {
        const key = normalizeFontAssetFamilyKey(name);
        for (const entry of entries) {
          if (!entry.familyKey || entry.familyKey !== key) continue;
          if (seenEntries.has(entry)) continue;
          seenEntries.add(entry);
          ordered.push(entry);
        }
        // Generic CSS family keywords match registered monospace fonts (family name or
        // explicit monospace tag) after any literal family with that exact name.
        if (isGenericMonospaceFamilyKey(key)) {
          for (const entry of entries) {
            if (entry.monospace !== true || seenEntries.has(entry)) continue;
            seenEntries.add(entry);
            ordered.push(entry);
          }
        }
      }
      if (primaryEntry && !seenEntries.has(primaryEntry)) {
        seenEntries.add(primaryEntry);
        ordered.push(primaryEntry);
      }
      for (const entry of entries) {
        if (seenEntries.has(entry)) continue;
        seenEntries.add(entry);
        ordered.push(entry);
      }
      if (fontAssetHasNonDefaultFace && ordered.length > 1) {
        // CSS Fonts: family priority (CSS family list order, then primary/fallback
        // first-appearance order) stays ahead of weight/style; within each familyKey
        // group only, pick the closest weight/style face first, ties keep input order.
        const groupKeys = [];
        const groups = new Map();
        for (let i = 0; i < ordered.length; i += 1) {
          const entry = ordered[i];
          const gk = entry.familyKey !== null ? entry.familyKey : '\u0000unbound-family';
          let group = groups.get(gk);
          if (!group) {
            group = [];
            groups.set(gk, group);
            groupKeys.push(gk);
          }
          group.push(entry);
        }
        ordered.length = 0;
        for (let g = 0; g < groupKeys.length; g += 1) {
          const sorted = sortFontAssetFacesByMatch(groups.get(groupKeys[g]), spec);
          for (let i = 0; i < sorted.length; i += 1) ordered.push(sorted[i]);
        }
      }
      const frozenNames = Object.freeze(names.slice());
      const frozenEntries = Object.freeze(ordered.slice());
      const result = Object.freeze({ key: memoKey, names: frozenNames, entries: frozenEntries });
      if (memoKey !== null) {
        parseMemoStats.orderedCandidates.misses += 1;
        memoStoreBounded(candidateMemo, memoKey, result, CANDIDATE_MEMO_LIMIT);
        parseMemoStats.orderedCandidates.size = candidateMemo.size;
      }
      return result;
    }

    function entryDisplayName(entry, names) {
      if (entry.family) return entry.family;
      if (entry === primaryEntry) return names && names.length > 0 ? names[0] : defaultFamily;
      return entry.label;
    }

    function entryFamilyName(entry, names) {
      if (entry.family) return entry.family;
      return names && names.length > 0 ? names[0] : defaultFamily;
    }

    function entryFontId(entry, spec, names) {
      return fontIdOfFace({
        family: entryFamilyName(entry, names),
        weight: spec.weight,
        style: spec.style,
        faceIndex: entry.asset.faceIndex,
      });
    }

    function missingAdvanceError(face, codePoint, names, candidates, spec) {
      return new FontAssetMissingAdvanceError({
        codePoint: normalizeFaceCodePoint(codePoint),
        rawCodePoint: codePoint,
        family: (names && names.length > 0 ? names[0] : spec.family) || defaultFamily,
        requestedFamilies: names || [],
        checkedAssetFamilies: (candidates || []).map((entry) => entryDisplayName(entry, names)),
      });
    }

    // Per-(style key, codePoint) hit memo: hot per-glyph advance / resolve / fontId lookups skip
    // findCoveringEntry + entryFontId string building. Misses and throws are never cached.
    const GLYPH_MEMO_STYLE_LIMIT = 64;
    const GLYPH_MEMO_CODE_POINT_LIMIT = 1024;
    const glyphHitMemo = new Map();
    // Per-(style key, left, right) kern memo: values are finite numbers only (throw paths uncached).
    const KERN_MEMO_LIMIT = 8192;
    const kernValueMemo = new Map();

    function kernMemoFor(lookupKey, leftCp, rightCp, compute) {
      let perStyle = lookupKey === null ? undefined : kernValueMemo.get(lookupKey);
      if (perStyle !== undefined) {
        const cached = perStyle.get(leftCp * 0x110000 + rightCp);
        if (cached !== undefined) return cached;
      }
      const value = compute();
      if (lookupKey !== null) {
        if (perStyle === undefined) perStyle = new Map();
        memoStoreBounded(perStyle, leftCp * 0x110000 + rightCp, value, KERN_MEMO_LIMIT);
        memoStoreBounded(kernValueMemo, lookupKey, perStyle, GLYPH_MEMO_STYLE_LIMIT);
      }
      return value;
    }

    function glyphHitFor(lookupKey, candidates, spec, names, cp) {
      let perStyle = lookupKey === null ? undefined : glyphHitMemo.get(lookupKey);
      if (perStyle !== undefined) {
        const cached = perStyle.get(cp);
        if (cached !== undefined) return cached;
      }
      const found = findCoveringEntry(candidates, cp);
      if (found === null) return null;
      const hit = Object.freeze({
        entry: found.entry,
        advance: found.advance * (spec.sizePx / found.entry.asset.fontSizePx),
        face: entryFamilyName(found.entry, names),
        fontId: entryFontId(found.entry, spec, names),
      });
      if (lookupKey !== null) {
        if (perStyle === undefined) perStyle = new Map();
        memoStoreBounded(perStyle, cp, hit, GLYPH_MEMO_CODE_POINT_LIMIT);
        memoStoreBounded(glyphHitMemo, lookupKey, perStyle, GLYPH_MEMO_STYLE_LIMIT);
      }
      return hit;
    }

    // A code point is covered by an asset only with a real sparse advance entry AND,
    // when coverage intervals were baked, membership in them. A baked .notdef advance
    // excluded from coverage is therefore missing, never returned as a guessed width.
    function coveredAdvance(asset, cp) {
      const advance = advanceForCodePoint(asset, cp);
      if (typeof advance !== 'number' || !Number.isFinite(advance)) return null;
      const coverage = asset.coverageIntervals;
      if (Array.isArray(coverage) && coverage.length > 0 && !codePointInIntervals(coverage, cp)) {
        return null;
      }
      return advance;
    }

    function findCoveringEntry(candidates, cp) {
      for (const entry of candidates) {
        const advance = coveredAdvance(entry.asset, cp);
        if (advance !== null) return { entry, advance };
      }
      return null;
    }

    function resolveEntryForCodePoint(face, codePoint) {
      const cp = normalizeFaceCodePoint(codePoint);
      if (cp === null) return null;
      const { candidates } = fontLookupForFace(face);
      const found = findCoveringEntry(candidates, cp);
      return found ? found.entry : null;
    }

    // `familyListInputOf` only reaches `resolveFontFamilyList` when `fontFamilyStrId` is neither
    // undefined/null nor 0xffffffff. When that hook cannot run, every field `familyListInputOf` and
    // `requestedFamilyNames` read belongs to DESCRIPTOR_STYLE_KEYS (verified by descriptorMemoEntry
    // snapshot match), so candidates depend ONLY on the `specEntry` object identity — letting
    // repeat and content-equal faces reuse one cached lookup with no key string construction.
    function fontFamilyStrIdHookActiveFor(face) {
      if (!resolveFontFamilyList) return false;
      if (face === null || typeof face !== 'object' || proxyStatus(face) !== false) return true;
      try {
        const pd = builtinGetOwnPropertyDescriptor(face, 'fontFamilyStrId');
        if (pd === undefined) {
          // Without a getter or Proxy on this synchronous step, a missing own `fontFamilyStrId`
          // on a clean-prototype plain object cannot change before `familyListInputOf` reads it.
          return builtinGetPrototypeOf(face) !== Object.prototype
            || builtinGetOwnPropertyDescriptor(Object.prototype, 'fontFamilyStrId') !== undefined;
        }
        if (!('value' in pd)) return true;
        const ref = pd.value;
        return ref !== undefined && ref !== null && ref !== 0xffffffff;
      } catch (_descError) {
        return true;
      }
    }

    function fontLookupForFace(face) {
      const specEntry = descriptorMemoEntry(face, defaultFamily, defaultSizePx);
      if (!resolveFontFamilyList || !fontFamilyStrIdHookActiveFor(face)) {
        const cached = candidatesBySpecEntry.get(specEntry);
        if (cached !== undefined) {
          parseMemoStats.orderedCandidates.hits += 1;
          return cached;
        }
        const candidatesEntry = orderedCandidatesEntry(face, specEntry, undefined, specEntry);
        const lookup = {
          key: candidatesEntry.key,
          spec: specEntry.spec,
          names: candidatesEntry.names,
          candidates: candidatesEntry.entries,
        };
        candidatesBySpecEntry.set(specEntry, lookup);
        return lookup;
      }
      const candidatesEntry = orderedCandidatesEntry(face, specEntry);
      const slot = lookupBySpecEntry.get(specEntry);
      if (slot !== undefined && slot.candidatesEntry === candidatesEntry) return slot.lookup;
      const lookup = {
        key: candidatesEntry.key,
        spec: specEntry.spec,
        names: candidatesEntry.names,
        candidates: candidatesEntry.entries,
      };
      lookupBySpecEntry.set(specEntry, { candidatesEntry, lookup });
      return lookup;
    }

    return {
      hasKerning: entries.some((entry) => Array.isArray(entry.asset.kernPairs) && entry.asset.kernPairs.length > 0),
      fontAssetBacked: true,
      resolveEntryForCodePoint,
      getAdvance(face, codePoint) {
        const { spec, names, candidates } = fontLookupForFace(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp !== null) {
          const found = findCoveringEntry(candidates, cp);
          if (found) return found.advance * (spec.sizePx / found.entry.asset.fontSizePx);
        }
        throw missingAdvanceError(face, codePoint, names, candidates, spec);
      },
      getAdvanceForCodePoint(face, codePoint) {
        const { key, spec, names, candidates } = fontLookupForFace(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp !== null) {
          const hit = glyphHitFor(key, candidates, spec, names, cp);
          if (hit !== null) {
            return {
              codePoint: cp,
              advance: hit.advance,
              face: hit.face,
              fontId: hit.fontId,
              covered: true,
              fontAsset: true,
            };
          }
        }
        throw missingAdvanceError(face, codePoint, names, candidates, spec);
      },
      resolveForCodePoint(face, codePoint) {
        const { key, spec, names, candidates } = fontLookupForFace(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp !== null) {
          const hit = glyphHitFor(key, candidates, spec, names, cp);
          if (hit !== null) {
            return {
              codePoint: cp,
              face: hit.face,
              fontId: hit.fontId,
              covered: true,
              fontAsset: true,
            };
          }
        }
        throw missingAdvanceError(face, codePoint, names, candidates, spec);
      },
      getFontId(face, codePoint) {
        const { key, spec, names, candidates } = fontLookupForFace(face);
        const cp = normalizeFaceCodePoint(codePoint);
        if (cp !== null) {
          const hit = glyphHitFor(key, candidates, spec, names, cp);
          if (hit !== null) return hit.fontId;
        }
        throw missingAdvanceError(face, codePoint, names, candidates, spec);
      },
      getKern(face, leftCodePoint, rightCodePoint) {
        const { key, spec, names, candidates } = fontLookupForFace(face);
        const leftCp = normalizeFaceCodePoint(leftCodePoint);
        const rightCp = normalizeFaceCodePoint(rightCodePoint);
        if (key !== null && leftCp !== null && rightCp !== null) {
          return kernMemoFor(key, leftCp, rightCp, () => {
            const left = glyphHitFor(key, candidates, spec, names, leftCp);
            if (left !== null) {
              if (coveredAdvance(left.entry.asset, rightCp) !== null) {
                const pairValue = kernForPair(left.entry.asset, leftCp, rightCp);
                return Number.isFinite(pairValue) ? pairValue * (spec.sizePx / left.entry.asset.fontSizePx) : 0;
              }
              // Left glyph belongs to this asset; a right glyph covered by another supplied asset
              // is a cross-asset pair and kerning never crosses fonts (shaper multi-face parity).
              if (findCoveringEntry(candidates, rightCp) !== null) return 0;
              throw missingAdvanceError(face, rightCodePoint, names, candidates, spec);
            }
            throw missingAdvanceError(face, leftCodePoint, names, candidates, spec);
          });
        }
        const leftFound = leftCp === null ? null : findCoveringEntry(candidates, leftCp);
        if (leftFound && rightCp !== null) {
          if (coveredAdvance(leftFound.entry.asset, rightCp) !== null) {
            const pairValue = kernForPair(leftFound.entry.asset, leftCp, rightCp);
            return Number.isFinite(pairValue)
              ? pairValue * (spec.sizePx / leftFound.entry.asset.fontSizePx)
              : 0;
          }
          if (findCoveringEntry(candidates, rightCp)) return 0;
        }
        if (leftCp === null || !leftFound) {
          throw missingAdvanceError(face, leftCodePoint, names, candidates, spec);
        }
        throw missingAdvanceError(face, rightCodePoint, names, candidates, spec);
      },
      getMetrics(face) {
        const { spec, names, candidates } = fontLookupForFace(face);
        const entry = candidates[0];
        const asset = entry.asset;
        const scale = spec.sizePx / asset.fontSizePx;
        const ascentPx = asset.ascent * scale;
        const descentPx = asset.descent * scale;
        const lineGapPx = asset.lineGap * scale;
        const summedLineHeightPx = ascentPx + descentPx + lineGapPx;
        const lineHeightPx = summedLineHeightPx > 0 ? summedLineHeightPx : ascentPx + descentPx;
        const unitsPerEm = asset.unitsPerEm;
        const family = entryFamilyName(entry, names);
        return {
          unitsPerEm,
          fontHash: asset.fontHash,
          faceIndex: asset.faceIndex,
          fontSizePx: spec.sizePx,
          sizePx: spec.sizePx,
          ascent: ascentPx,
          descent: descentPx,
          lineGap: lineGapPx,
          ascentPx,
          descentPx,
          lineGapPx,
          ascenderPx: ascentPx,
          descenderPx: descentPx,
          lineHeightPx,
          lineHeight: lineHeightPx,
          descenderPxSigned: -descentPx,
          xHeight: asset.xHeight === null || asset.xHeight === undefined ? null : asset.xHeight * scale,
          ascenderUnits: Math.round(asset.ascent * unitsPerEm / asset.fontSizePx),
          descenderUnits: Math.round(-asset.descent * unitsPerEm / asset.fontSizePx),
          lineGapUnits: Math.round(asset.lineGap * unitsPerEm / asset.fontSizePx),
          family,
          fontFamily: family,
          source: 'font-asset',
        };
      },
    };
  }

  const fontAssetProvider = fontAssetMode ? createFontAssetMetricsProvider() : null;
  const metricsProvider = fontAssetProvider || shaperBackedMetricsProvider || createMissingFontAssetMetricsProvider();

  const baseFont = Object.freeze({ family: defaultFamily, weight: defaultWeight, style: defaultStyle, sizePx: defaultSizePx });
  let disposed = false;

  // ---- Default Rust text-layout kernel (text-layout-v1, unified core ABI 5) ----------------------
  // The single `crates/audit-core` ABI 5 unified core wasm (path pinned by
  // `CORE_WASM_RELATIVE_PATH` in `core-loader.mjs`, export surface pinned by
  // `CORE_FUNCTION_EXPORTS_V5` / `CORE_REQUIRED_EXPORTS_V5`) links the 5 additive
  // `air_layout_text_*` exports plus the layout session/arena exports. The facade created here
  // (lazily once, cached, disposed with the engine) is the authority for text run advances and
  // line-box metrics (`air_layout_text_measure`) and structural soft-break opportunities
  // (`air_layout_text_break_opportunities`); the JS `layoutText` oracle stays the line-layout
  // orchestrator. A caller-supplied `options.textLayoutKernel` wins (and `null`/`false`
  // explicitly disables kernel consumption). When the exports table carries no text-layout
  // surface (e.g. a font-shaper-only wasm or a build without the `air_layout_text_*` exports)
  // the engine keeps the unbound JS oracle path. When the surface IS present but facade creation
  // fails, the typed TextLayoutKernelError propagates (fail closed, never a silent JS fallback).
  let textLayoutKernelFacade = null;
  let textLayoutKernelResolved = false;
  let textLayoutKernelInitError = null;
  let textLayoutKernelSource = 'pending';

  function unwrapKernelExportsCandidate(candidate, memoryHint) {
    if (!candidate || typeof candidate !== 'object') return null;
    const wrapped = candidate.exports && typeof candidate.exports === 'object'
      && typeof candidate.air_layout_text_abi_version !== 'function'
      ? candidate.exports
      : candidate;
    if (!hasTextLayoutKernelExports(wrapped)) return null;
    const memory = memoryHint
      || (candidate.memory && typeof candidate.memory === 'object' ? candidate.memory : null)
      || (wrapped.memory && typeof wrapped.memory === 'object' ? wrapped.memory : null);
    return { exports: wrapped, memory };
  }

  function resolveTextLayoutKernelFacade() {
    if (textLayoutKernelInitError !== null) throw textLayoutKernelInitError;
    if (textLayoutKernelResolved) return textLayoutKernelFacade;
    textLayoutKernelResolved = true;
    if (options.textLayoutKernel !== undefined) {
      const explicit = options.textLayoutKernel;
      if (explicit === null || explicit === false
        || (explicit && typeof explicit === 'object' && explicit.available === false && typeof explicit.measure !== 'function')) {
        textLayoutKernelSource = 'disabled';
        return null;
      }
      textLayoutKernelFacade = explicit;
      textLayoutKernelSource = 'caller';
      return textLayoutKernelFacade;
    }
    const unified = options.unifiedCore && typeof options.unifiedCore === 'object' ? options.unifiedCore : null;
    const candidates = [
      [options.textLayoutExports, null],
      [options.layoutExports, null],
      [options.shaperExports, null],
      [unified, null],
      [shaper && shaper.exports, shaper && shaper.memory],
      [shaper && shaper.adapter && shaper.adapter.exports, shaper && shaper.adapter && shaper.adapter.memory],
    ];
    let resolved = null;
    for (let i = 0; i < candidates.length && resolved === null; i += 1) {
      resolved = unwrapKernelExportsCandidate(candidates[i][0], candidates[i][1]);
    }
    if (resolved === null) {
      textLayoutKernelSource = 'js-oracle';
      return null;
    }
    const entry = fontAssetPrimaryEntry || fontAssetEntries[0] || null;
    const bytes = entry && entry.bytes instanceof Uint8Array && entry.bytes.byteLength > 0 ? entry.bytes : null;
    if (!bytes) {
      textLayoutKernelSource = 'js-oracle';
      return null;
    }
    // Single asset registers its canonical FAF1 bytes; a multi-asset fallback chain registers an
    // FCH1 container (magic 'FCH1', version 1, faceCount, [offset, length] table, 4-byte aligned
    // faces) so the kernel's FontChain walks the same fallback order as the JS metrics provider.
    let registerBytes = bytes;
    if (fontAssetEntries.length > 1) {
      const faces = fontAssetEntries.map((item) => item.bytes);
      const headerBytes = 12 + faces.length * 8;
      let total = headerBytes;
      const offsets = [];
      for (const face of faces) {
        total = Math.ceil(total / 4) * 4;
        offsets.push(total);
        total += face.byteLength;
      }
      const container = new Uint8Array(total);
      const view = new DataView(container.buffer);
      container[0] = 0x46; container[1] = 0x43; container[2] = 0x48; container[3] = 0x31;
      view.setUint32(4, 1, true);
      view.setUint32(8, faces.length, true);
      for (let i = 0; i < faces.length; i += 1) {
        view.setUint32(12 + i * 8, offsets[i], true);
        view.setUint32(16 + i * 8, faces[i].byteLength, true);
        container.set(faces[i], offsets[i]);
      }
      registerBytes = container;
    }
    // Surface + FAF1 bytes both present: facade creation failure is fail-closed typed and
    // sticky — the typed error is rethrown on every later layout/measure call instead of
    // silently degrading to the JS oracle.
    try {
      textLayoutKernelFacade = createTextLayoutKernel(resolved, { fontAssetBytes: registerBytes });
    } catch (error) {
      textLayoutKernelInitError = error;
      textLayoutKernelSource = 'error';
      throw error;
    }
    textLayoutKernelSource = 'unified-core';
    return textLayoutKernelFacade;
  }

  function kernelWhiteSpaceKeyword(whiteSpace) {
    if (whiteSpace === 'normal' || whiteSpace === 'nowrap' || whiteSpace === 'pre'
      || whiteSpace === 'pre-wrap' || whiteSpace === 'pre-line') return whiteSpace;
    if (typeof whiteSpace === 'number' && Number.isInteger(whiteSpace)) {
      return ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'][whiteSpace] || 'normal';
    }
    if (typeof whiteSpace === 'string') {
      const s = whiteSpace.trim().toLowerCase();
      if (!s) return 'normal';
      if (s === 'prewrap' || s === 'pre_wrap') return 'pre-wrap';
      if (s === 'preline' || s === 'pre_line') return 'pre-line';
      if (s === 'breakspaces' || s === 'break_spaces') return 'break-spaces';
      if (s === 'normal' || s === 'nowrap' || s === 'pre' || s === 'pre-wrap' || s === 'pre-line') return s;
    }
    return 'normal';
  }

  function kernelTextAlignKeyword(textAlign) {
    if (textAlign === 'left') return 'left';
    if (typeof textAlign === 'number' && Number.isInteger(textAlign)) {
      return ['left', 'center', 'right', 'justify', 'left', 'right'][textAlign] || 'left';
    }
    if (typeof textAlign === 'string') {
      if (textAlign === 'center' || textAlign === 'right' || textAlign === 'justify') return textAlign;
      const s = textAlign.trim().toLowerCase();
      if (s === 'center' || s === 'right' || s === 'justify') return s;
      if (s === 'end') return 'right';
    }
    return 'left';
  }

  function kernelKerningEnabled(fontSpec, opts) {
    const raw = opts.fontKerning !== undefined ? opts.fontKerning : (fontSpec ? fontSpec.fontKerning : undefined);
    if (raw === false) return false;
    if (typeof raw === 'string' && raw.trim().toLowerCase() === 'none') return false;
    if (opts.includeKerning === false || opts.kerning === false) return false;
    return true;
  }

  function kernelTabularNumeric(fontSpec) {
    if (!fontSpec || typeof fontSpec !== 'object') return false;
    return isTabularNumeric(fontSpec.fontVariantNumeric) === true
      || isTabularNumeric(fontSpec.fontVariant) === true;
  }

  // Mirrors air-font/text-layout.mjs `parsePxNumber(value, fontSizePx, fallback, false)` for
  // width/maxWidth options (px, rem × 16, em × fontSizePx, % of fontSizePx, bare numbers;
  // non-negative finite or fallback) so kernel-side alignment boxes match the JS oracle.
  function parseKernelLengthPx(value, fontSizePx, fallback) {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : fallback;
    if (value === undefined || value === null || value === '' || value === 'normal') return fallback;
    if (typeof value === 'string') {
      const s = value.trim().toLowerCase();
      if (!s || s === 'normal') return fallback;
      if (s.endsWith('px')) {
        const n = Number.parseFloat(s.slice(0, -2));
        return Number.isFinite(n) && n >= 0 ? n : fallback;
      }
      if (s.endsWith('rem')) {
        const n = Number.parseFloat(s.slice(0, -3));
        return Number.isFinite(n) && n >= 0 ? n * 16 : fallback;
      }
      if (s.endsWith('em')) {
        const n = Number.parseFloat(s.slice(0, -2));
        return Number.isFinite(n) && n >= 0 ? n * fontSizePx : fallback;
      }
      if (s.endsWith('%')) {
        const n = Number.parseFloat(s.slice(0, -1));
        return Number.isFinite(n) && n >= 0 ? (n / 100) * fontSizePx : fallback;
      }
      const n = Number(s);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    }
    return fallback;
  }

  // Kernel-authoritative reconciliation of a layoutText result: `air_layout_text_measure` advances
  // replace each line's glyph advances / widths (and line-box metrics), `air_layout_text_break_
  // opportunities` is queried for the normalized run. Lines with caller-side justification offsets
  // or preserved tabs (text-layout-v1's tab stops are static, not pen-dependent — TEXT-1c) keep the
  // JS oracle geometry.
  function applyTextLayoutKernel(result, facade, opts, font) {
    const rawText = opts.text == null ? '' : String(opts.text);
    const whiteSpaceKeyword = kernelWhiteSpaceKeyword(opts.whiteSpace);
    const textTransform = opts.textTransform === undefined || opts.textTransform === null ? 'none' : opts.textTransform;
    const breakInfo = textLayoutBreakOpportunities(rawText, {
      whiteSpace: whiteSpaceKeyword,
      textTransform,
      textLayoutKernel: facade,
    });
    const normalized = breakInfo.text;
    const lineHeightInput = Number.isFinite(result.lineHeightPx) && result.lineHeightPx > 0 ? result.lineHeightPx : NaN;
    const fontSizeForKernel = font && Number.isFinite(font.sizePx) ? font.sizePx : defaultSizePx;
    const kernelOpts = {
      fontSizePx: fontSizeForKernel > 0 ? fontSizeForKernel : defaultSizePx,
      letterSpacing: Number.isFinite(result.letterSpacing) ? result.letterSpacing : 0,
      wordSpacing: Number.isFinite(result.wordSpacing) ? result.wordSpacing : 0,
      lineHeightPx: lineHeightInput,
      whiteSpace: whiteSpaceKeyword,
      textTransform: 'none',
      tabSize: 8,
      applyKerning: kernelKerningEnabled(font, opts),
      clusterLetterSpacing: true,
      tabularNumeric: kernelTabularNumeric(font),
    };
    const fullMeasure = facade.measure(normalized, kernelOpts);
    const lines = Array.isArray(result.lines) ? result.lines : [];
    const fullAdvancesLength = Array.isArray(fullMeasure.advances) ? fullMeasure.advances.length : -1;
    const preserveSpaces = whiteSpaceKeyword === 'pre' || whiteSpaceKeyword === 'pre-wrap';
    const textAlign = kernelTextAlignKeyword(opts.textAlign);
    const lineWidths = new Array(lines.length);
    let contentWidth = 0;
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      const glyphs = Array.isArray(line.glyphs) ? line.glyphs : [];
      let hasPreservedTab = false;
      if (preserveSpaces) {
        for (let gi = 0; gi < glyphs.length; gi += 1) {
          const glyph = glyphs[gi];
          if (glyph && glyph.codePoint === 0x09) {
            hasPreservedTab = true;
            break;
          }
        }
      }
      if (line.justifyExtra > 0 || hasPreservedTab) {
        const w = Number.isFinite(line.width) ? line.width : 0;
        lineWidths[li] = w;
        if (w > contentWidth) contentWidth = w;
        continue;
      }
      // The kernel measures with the fixed FCF1 chain order (primary, then fallbacks). When CSS
      // family matching resolves a glyph to a different FontAsset than the chain head, kernel
      // advances belong to the wrong face: keep the family-aware JS provider advances.
      let kernelAdvancesApply = true;
      if (fontAssetProvider && fontAssetEntries.length > 1) {
        for (let gi = 0; gi < glyphs.length; gi += 1) {
          const glyph = glyphs[gi];
          const cp = glyph ? glyph.codePoint : null;
          if (!Number.isInteger(cp)) continue;
          const jsEntry = fontAssetProvider.resolveEntryForCodePoint(font, cp);
          let chainEntry = null;
          for (let ei = 0; ei < fontAssetEntries.length; ei += 1) {
            const candidate = fontAssetEntries[ei];
            const advance = advanceForCodePoint(candidate.asset, cp);
            if (typeof advance !== 'number' || !Number.isFinite(advance)) continue;
            const coverage = candidate.asset.coverageIntervals;
            if (Array.isArray(coverage) && coverage.length > 0 && !codePointInIntervals(coverage, cp)) continue;
            chainEntry = candidate;
            break;
          }
          if (jsEntry !== chainEntry) {
            kernelAdvancesApply = false;
            break;
          }
        }
      }
      let sum = 0;
      if (kernelAdvancesApply) {
        const lineText = typeof line.text === 'string' ? line.text : '';
        const measured = lineText === normalized && lines.length === 1
          && glyphs.length === fullAdvancesLength
          ? fullMeasure
          : facade.measure(lineText, kernelOpts);
        const advances = measured && Array.isArray(measured.advances) ? measured.advances : [];
        if (advances.length !== glyphs.length) {
          throw airAssemblyError(
            AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
            `font-engine text layout: text-layout kernel advance count (${advances.length}) does not match glyph count (${glyphs.length})`,
          );
        }
        for (let gi = 0; gi < advances.length; gi += 1) {
          const advance = Number.isFinite(advances[gi]) ? advances[gi] : 0;
          glyphs[gi].advancePx = advance;
          sum += advance;
        }
      } else {
        for (let gi = 0; gi < glyphs.length; gi += 1) {
          const advance = glyphs[gi] && Number.isFinite(glyphs[gi].advancePx) ? glyphs[gi].advancePx : 0;
          sum += advance;
        }
      }
      line.width = sum;
      lineWidths[li] = sum;
      if (sum > contentWidth) contentWidth = sum;
    }
    const fixedWidth = parseKernelLengthPx(opts.width, fontSizeForKernel, NaN);
    const maxWidth = parseKernelLengthPx(opts.maxWidth, fontSizeForKernel, NaN);
    const alignWidth = Number.isFinite(fixedWidth) ? fixedWidth : (Number.isFinite(maxWidth) ? maxWidth : contentWidth);
    const aligned = textAlign === 'center' || textAlign === 'right' || textAlign === 'justify';
    const rectWidth = aligned
      ? Math.max(contentWidth, alignWidth)
      : (Number.isFinite(fixedWidth) ? Math.max(contentWidth, fixedWidth) : contentWidth);
    const lineHeightPx = Number.isFinite(result.lineHeightPx) && result.lineHeightPx > 0
      ? result.lineHeightPx
      : fullMeasure.normalLineHeight;
    const ascent = Number.isFinite(fullMeasure.ascent) ? fullMeasure.ascent : result.ascentPx;
    const descent = Number.isFinite(fullMeasure.descent) ? fullMeasure.descent : result.descentPx;
    const lineAscent = fullMeasure.lineAscent !== null && Number.isFinite(fullMeasure.lineAscent)
      ? fullMeasure.lineAscent
      : (lineHeightPx - (ascent + descent)) / 2 + ascent;
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      if (!(line.justifyExtra > 0)) {
        const w = lineWidths[li];
        let xOffset = 0;
        if (textAlign === 'center') xOffset = (alignWidth - w) / 2;
        else if (textAlign === 'right') xOffset = alignWidth - w;
        if (xOffset === 0) xOffset = 0;
        line.x = xOffset;
        const glyphs = Array.isArray(line.glyphs) ? line.glyphs : [];
        let pen = xOffset;
        for (let gi = 0; gi < glyphs.length; gi += 1) {
          glyphs[gi].x = pen;
          pen += glyphs[gi].advancePx;
        }
      }
      line.y = li * lineHeightPx;
      line.lineTop = line.y;
      line.height = lineHeightPx;
      line.baselineY = line.y + lineAscent;
    }
    const height = lines.length * lineHeightPx;
    result.lines = lines;
    result.width = rectWidth;
    result.height = height;
    result.rect = { width: rectWidth, height };
    result.lineHeightPx = lineHeightPx;
    result.ascentPx = ascent;
    result.descentPx = descent;
    return result;
  }

  // Bounded layout result cache (M452/M482): identical (text, font descriptor, width constraints,
  // spacing, whiteSpace, alignment) inputs within the same engine reuse the previous layout.
  // The key covers every option field text-layout reads (plus all font passthrough keys); an
  // unknown/object-valued field skips the cache rather than risking a stale hit. Only defined
  // fields are encoded, positionally (field index + length-prefixed tag), so the key stays short
  // and unambiguous without per-field names. Cached results are deeply frozen shared read-only
  // values — every in-repo consumer (runtime textRunsProvider, render-plan normalizeTextRuns,
  // emitGlyphQuads) only reads them, and a cache hit returns the frozen value directly.
  const LAYOUT_CACHE_LIMIT = 512;
  const layoutResultCache = new Map();
  const LAYOUT_OPTIONS_EXCLUDE_KEYS = new Set(['font', 'style', 'metricsProvider', 'wordSpacing']);
  const LAYOUT_OPTS_KEYS = Object.freeze([
    'text', 'letterSpacing', 'wordSpacing', 'lineHeightPx', 'lineHeight', 'whiteSpace',
    'textAlign', 'textTransform', 'maxWidth', 'width', 'tabSize', 'includeKerning',
    'kerning', 'fontKerning', 'tabularNumeric',
  ]);
  const LAYOUT_FONT_KEYS = Object.freeze([
    'family', 'fontFamily', 'familyName', 'familyList', 'fontFamilyList', 'familyCss',
    'fontFamilyCss', 'weight', 'style', 'fontStyle', 'sizePx', 'fontSize', 'lineHeightPx',
    'fontVariant', 'fontVariantNumeric', 'fontVariantCaps', 'fontVariantLigatures',
    'fontVariantPosition', 'fontVariantEastAsian', 'fontVariantAlternates',
    'fontFeatureSettings', 'fontVariationSettings', 'fontSynthesis', 'fontKerning',
    'fallbackFamilies', 'fallbacks', 'fallbackFamily', 'fontStretch', 'stretch',
    'tabSize', 'tabularNumeric',
  ]);
  const LAYOUT_MEMO_MAX_KEY = 4096;
  const LAYOUT_OPTS_INDEX = new Map(LAYOUT_OPTS_KEYS.map((field, i) => [field, i]));
  LAYOUT_OPTS_INDEX.set('font', -1);
  LAYOUT_OPTS_INDEX.set('metricsProvider', -1);
  const LAYOUT_FONT_INDEX = new Map(LAYOUT_FONT_KEYS.map((field, i) => [field, i]));

  // Last cache-key snapshot for the repeated-input fast path: when the option/font fields of a
  // call are equal to the previous call's, the canonical key is reused without re-serializing
  // every field. Primitives compare by strict equality; arrays/objects compare by re-encoding
  // their content tag against the stored tag string, so a mutated array can never serve a stale
  // key (the snapshot never holds a caller-owned reference).
  const hasOwnLayout = Object.prototype.hasOwnProperty;
  let lastLayoutMemo = null;

  function layoutMemoFieldsMatch(source, indexMap, storedVals, storedPresent) {
    let present = 0;
    for (const key in source) {
      if (!hasOwnLayout.call(source, key)) continue;
      const idx = indexMap.get(key);
      if (idx === undefined) return false;
      const value = source[key];
      if (value === undefined || idx < 0) continue;
      const stored = storedVals[idx];
      if (value !== null && typeof value === 'object') {
        if (stored === null || typeof stored !== 'object') return false;
        const tag = memoTag(value);
        if (tag === null || tag !== stored.tag) return false;
      } else if (value === null) {
        if (stored !== null) return false;
      } else {
        if (stored === null || typeof stored === 'object') return false;
        if (value !== stored) return false;
      }
      present += 1;
    }
    return present === storedPresent;
  }

  function layoutMemoSnapshot(source, indexMap, knownKeys, vals) {
    let present = 0;
    for (const key in source) {
      if (!hasOwnLayout.call(source, key)) continue;
      const idx = indexMap.get(key);
      if (idx === undefined) return -1;
      const value = source[key];
      if (value === undefined || idx < 0) continue;
      if (value !== null && typeof value === 'object') {
        const tag = memoTag(value);
        if (tag === null) return -1;
        vals[idx] = { tag };
      } else if (typeof value === 'function' || typeof value === 'symbol') {
        return -1;
      } else {
        vals[idx] = value;
      }
      present += 1;
    }
    return present;
  }

  // Canonical positional encoding of one source object: only own, defined keys are read once and
  // emitted in field-index order. Each entry is `<index>,<tagLength>:<tag>;` — the length prefix
  // makes the concatenation injective regardless of tag content, and unknown keys still skip the
  // cache (null) so an option text-layout might read cannot be silently ignored. Fields mapped to
  // a negative index are accepted-but-omitted (`font` / `metricsProvider` are encoded elsewhere).
  // Entries are written into their field-index slot and appended straight to the key parts, so
  // the hot path allocates no order/tags arrays and no splice-sort per call.
  function appendLayoutMemoFields(parts, source, indexMap, knownKeys) {
    const keys = Object.keys(source);
    const slots = new Array(knownKeys.length);
    let present = 0;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const idx = indexMap.get(key);
      if (idx === undefined) return false;
      const value = source[key];
      if (value === undefined || idx < 0) continue;
      const tag = memoTag(value);
      if (tag === null) return false;
      slots[idx] = idx + ',' + tag.length + ':' + tag + ';';
      present += 1;
    }
    parts.push(`${present}|`);
    for (let i = 0; i < knownKeys.length; i += 1) {
      const entry = slots[i];
      if (entry !== undefined) parts.push(entry);
    }
    return true;
  }

  // Reusable key-build scratch: slot arrays are cleared and refilled on every key build; the two
  // value-buffer pairs are double-buffered (a build fills the pair the live snapshot does not
  // reference, so the snapshot it replaces is never clobbered mid-compare), so building a key
  // allocates no slot/value arrays at all.
  const layoutMemoOptsSlots = new Array(LAYOUT_OPTS_KEYS.length);
  const layoutMemoFontSlots = new Array(LAYOUT_FONT_KEYS.length);
  const layoutMemoValsA = { opts: new Array(LAYOUT_OPTS_KEYS.length), font: new Array(LAYOUT_FONT_KEYS.length) };
  const layoutMemoValsB = { opts: new Array(LAYOUT_OPTS_KEYS.length), font: new Array(LAYOUT_FONT_KEYS.length) };

  // Single-pass scalar fast path for the canonical layout memo key. Own plain-object fields are
  // encoded in the same positional `idx,<tagLength>:<tag>;` form as the generic encoder below,
  // but the key is built by direct concatenation while the previous-call snapshot values are
  // filled in the same pass through the reusable scratch buffers.
  // Returns the key string, `null` when the input must skip the cache, or `undefined` when the
  // generic encoder should handle the input instead (non-plain prototypes, exotic wordSpacing).
  function fastLayoutMemoKey(opts, font, wordSpacing) {
    const wsType = typeof wordSpacing;
    if (wsType !== 'number' && wsType !== 'string' && wsType !== 'boolean') return undefined;
    if (opts === null || typeof opts !== 'object' || font === null || typeof font !== 'object') return undefined;
    let optsKeys;
    let fontKeys;
    try {
      const optsProto = Object.getPrototypeOf(opts);
      const fontProto = Object.getPrototypeOf(font);
      if ((optsProto !== Object.prototype && optsProto !== null)
        || (fontProto !== Object.prototype && fontProto !== null)) return undefined;
      optsKeys = Object.keys(opts);
      fontKeys = Object.keys(font);
    } catch (_fastKeyError) {
      return undefined;
    }
    const optsSlots = layoutMemoOptsSlots;
    const fontSlots = layoutMemoFontSlots;
    const pair = lastLayoutMemo !== null && lastLayoutMemo.optsVals === layoutMemoValsA.opts
      ? layoutMemoValsB
      : layoutMemoValsA;
    const optsVals = pair.opts;
    const fontVals = pair.font;
    for (let i = 0; i < fontSlots.length; i += 1) {
      fontSlots[i] = undefined;
      fontVals[i] = undefined;
    }
    for (let i = 0; i < optsSlots.length; i += 1) {
      optsSlots[i] = undefined;
      optsVals[i] = undefined;
    }
    let optsPresent = 0;
    for (let i = 0; i < optsKeys.length; i += 1) {
      const key = optsKeys[i];
      const idx = LAYOUT_OPTS_INDEX.get(key);
      if (idx === undefined) return null;
      if (idx < 0) continue;
      const value = opts[key];
      if (value === undefined) continue;
      const valueType = typeof value;
      const tag = valueType === 'string'
        ? 's' + value.length + ':' + value
        : (valueType === 'number'
          ? 'n:' + value
          : (valueType === 'boolean' ? (value ? 'b1' : 'b0') : layoutMemoValueTag(value)));
      if (tag === null) return null;
      optsSlots[idx] = idx + ',' + tag.length + ':' + tag + ';';
      optsVals[idx] = value !== null && valueType === 'object' ? { tag } : value;
      optsPresent += 1;
    }
    let fontPresent = 0;
    for (let i = 0; i < fontKeys.length; i += 1) {
      const key = fontKeys[i];
      const idx = LAYOUT_FONT_INDEX.get(key);
      if (idx === undefined) return null;
      if (idx < 0) continue;
      const value = font[key];
      if (value === undefined) continue;
      const valueType = typeof value;
      const tag = valueType === 'string'
        ? 's' + value.length + ':' + value
        : (valueType === 'number'
          ? 'n:' + value
          : (valueType === 'boolean' ? (value ? 'b1' : 'b0') : layoutMemoValueTag(value)));
      if (tag === null) return null;
      fontSlots[idx] = idx + ',' + tag.length + ':' + tag + ';';
      fontVals[idx] = value !== null && valueType === 'object' ? { tag } : value;
      fontPresent += 1;
    }
    const wsTag = wsType === 'number'
      ? 'n:' + wordSpacing
      : (wsType === 'string' ? 's' + wordSpacing.length + ':' + wordSpacing : (wordSpacing ? 'b1' : 'b0'));
    let key = 'L1|' + wsTag.length + ':' + wsTag + '|' + optsPresent + '|';
    for (let i = 0; i < optsSlots.length; i += 1) {
      const entry = optsSlots[i];
      if (entry !== undefined) key += entry;
    }
    key += '|' + fontPresent + '|';
    for (let i = 0; i < fontSlots.length; i += 1) {
      const entry = fontSlots[i];
      if (entry !== undefined) key += entry;
    }
    if (key.length > LAYOUT_MEMO_MAX_KEY) return null;
    parseMemoStats.layout.keyLength = key.length;
    lastLayoutMemo = { key, wordSpacing, optsVals, optsPresent, fontVals, fontPresent };
    return key;
  }

  function layoutMemoKey(opts, font, wordSpacing) {
    const snap = lastLayoutMemo;
    if (snap !== null && wordSpacing === snap.wordSpacing
      && layoutMemoFieldsMatch(opts, LAYOUT_OPTS_INDEX, snap.optsVals, snap.optsPresent)
      && layoutMemoFieldsMatch(font, LAYOUT_FONT_INDEX, snap.fontVals, snap.fontPresent)) {
      return snap.key;
    }
    if (typeof opts.text === 'string' && opts.text.length > 1024) return null;
    const fastKey = fastLayoutMemoKey(opts, font, wordSpacing);
    if (fastKey !== undefined) return fastKey;
    const wsTag = typeof wordSpacing === 'number' ? 'n:' + wordSpacing : memoTag(wordSpacing);
    if (wsTag === null) return null;
    const parts = [`L1|${wsTag.length}:${wsTag}|`];
    if (!appendLayoutMemoFields(parts, opts, LAYOUT_OPTS_INDEX, LAYOUT_OPTS_KEYS)) return null;
    parts.push('|');
    if (!appendLayoutMemoFields(parts, font, LAYOUT_FONT_INDEX, LAYOUT_FONT_KEYS)) return null;
    const key = parts.join('');
    if (key.length > LAYOUT_MEMO_MAX_KEY) return null;
    parseMemoStats.layout.keyLength = key.length;
    const optsVals = new Array(LAYOUT_OPTS_KEYS.length);
    const fontVals = new Array(LAYOUT_FONT_KEYS.length);
    const optsPresent = layoutMemoSnapshot(opts, LAYOUT_OPTS_INDEX, LAYOUT_OPTS_KEYS, optsVals);
    const fontPresent = layoutMemoSnapshot(font, LAYOUT_FONT_INDEX, LAYOUT_FONT_KEYS, fontVals);
    lastLayoutMemo = optsPresent < 0 || fontPresent < 0 ? null : {
      key,
      wordSpacing,
      optsVals,
      optsPresent,
      fontVals,
      fontPresent,
    };
    return key;
  }

  function runTextLayout(opts, font, provider, wordSpacing) {
    const facade = resolveTextLayoutKernelFacade();
    const memoKey = layoutMemoKey(opts, font, wordSpacing);
    if (memoKey !== null) {
      const cached = layoutResultCache.get(memoKey);
      if (cached !== undefined) {
        parseMemoStats.layout.hits += 1;
        return cached;
      }
    }
    const layoutOpts = { ...opts, font, metricsProvider: provider, wordSpacing };
    if (facade) layoutOpts.textLayoutKernel = facade;
    const result = layoutTextImpl(layoutOpts);
    const finished = facade ? applyTextLayoutKernel(result, facade, opts, font) : result;
    if (memoKey !== null) {
      parseMemoStats.layout.misses += 1;
      deepFreezeValue(finished);
      memoStoreBounded(layoutResultCache, memoKey, finished, LAYOUT_CACHE_LIMIT);
      parseMemoStats.layout.size = layoutResultCache.size;
    }
    return finished;
  }

  function assertAlive() {
    if (disposed) {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'assembly font engine has been disposed');
    }
  }

  function assertFontReady() {
    if (fontGate) fontGate();
  }

  // Preserve the complete CSS family list on every descriptor handed to air-font's layout/metric
  // reader so multi-family chains reach metrics providers and per-code-point fallback from direct
  // list calls too. `family` carries the canonical list string (single names unchanged); `familyName`
  // keeps the first family for single-name helpers/fallbacks and `familyList` the ordered names.
  function layoutFontSpec(fontInput) {
    const spec = descriptorMemoEntry(fontInput, defaultFamily, defaultSizePx).spec;
    const raw = familyListInputOf(fontInput);
    const parsed = parseFamilyListInput(raw);
    if (parsed && parsed.names.length > 0) {
      return {
        ...spec,
        family: parsed.css,
        familyName: parsed.names[0],
        familyList: parsed.names.slice(),
        familyCss: parsed.css,
      };
    }
    // Return a fresh unfrozen copy so the public layoutText/measureText paths never share the
    // frozen internal template (familyList stays a mutable copy like fontDescriptorFromStyle).
    return { ...spec, familyList: spec.familyList ? spec.familyList.slice() : null };
  }

  function publicFaceInfo(face) {
    return {
      family: face.family,
      weight: face.weight,
      style: face.style,
      faceIndex: face.faceIndex,
      byteLength: face.bytes.byteLength,
    };
  }

  // Layout truth (M1498/M273): measureText line height comes from explicit style truth or
  // the active Rust metrics provider (FontAsset metrics or shaper metrics). The former
  // 1.2em guess is deleted; a provider without a finite line height fails closed.
  function metricsLineHeightPx(fontSpec) {
    const metrics = metricsProvider.getMetrics(fontSpec);
    if (!metrics || typeof metrics !== 'object') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        'font-engine measureText: metrics provider did not return metrics (the 1.2em heuristic is removed)',
      );
    }
    const rawLineHeight = metrics.lineHeightPx !== undefined ? metrics.lineHeightPx : metrics.lineHeight;
    const lineHeight = Number(rawLineHeight);
    if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight;
    const rawAscent = metrics.ascent !== undefined ? metrics.ascent
      : (metrics.ascentPx !== undefined ? metrics.ascentPx : metrics.ascenderPx);
    const rawDescent = metrics.descent !== undefined ? metrics.descent
      : (metrics.descentPx !== undefined ? metrics.descentPx : metrics.descenderPx);
    const rawLineGap = metrics.lineGap !== undefined ? metrics.lineGap : metrics.lineGapPx;
    const ascent = Math.abs(Number(rawAscent));
    const descent = Math.abs(Number(rawDescent));
    const lineGap = Number(rawLineGap);
    const natural = ascent + descent + (Number.isFinite(lineGap) && lineGap > 0 ? lineGap : 0);
    if (Number.isFinite(natural) && natural > 0) return natural;
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'font-engine measureText: metrics provider did not provide a finite line height (the 1.2em heuristic is removed)',
    );
  }

  const fontEngine = {
    family: defaultFamily,
    fontFamily: defaultFamily,
    font: baseFont,
    shaper,
    atlas,
    metricsProvider,
    loadTargets: loadTargets.map((target) => ({ ...target })),
    faces: multiFace ? multiFace.faces.map(publicFaceInfo) : [],
    fallbackFamilies: multiFace ? multiFace.fallbackFamilies.slice() : [],
    get faceOpened() {
      return faceOpened;
    },
    get multiFace() {
      return Boolean(multiResolver);
    },
    get fontAssetBacked() {
      return fontAssetProvider !== null && metricsProvider === fontAssetProvider;
    },
    /**
     * Ordered FontAsset sources for the Rust layout kernel (`air_layout_register_font_asset`):
     * `{ family, familyKey, primary, label, bytes }` entries (plus `weight`/`style` on
     * non-default faces). `bytes` is the canonical FAF1 Uint8Array shared with this engine
     * (read-only for callers; do not mutate).
     */
    getFontAssetSources() {
      return fontAssetSources;
    },
    hasRegisteredFamily,
    resolveFaceSpec,
    resolveRasterFont,
    /**
     * Runtime-facing layoutText(options) (M514 options shape). Returns `{ lines, rect, ... }`.
     */
    layoutText(options = {}) {
      assertAlive();
      assertFontReady();
      const opts = safePlainCopy(options, LAYOUT_OPTIONS_EXCLUDE_KEYS);
      const rawOpts = options && typeof options === 'object' ? options : {};
      const rawStyle = safeGet(rawOpts, 'style', null);
      // `style` / `font` are only read through guarded accessors (`layoutFontSpec` →
      // `fontDescriptorFromStyle` / `familyListInputOf` / `safeGet`), so they pass through without
      // another plain copy: the single `opts` copy above is the only snapshot layoutText mutates.
      const style = rawStyle && typeof rawStyle === 'object' ? rawStyle : null;
      const rawFont = safeGet(rawOpts, 'font', undefined);
      const fontInput = rawFont !== undefined ? rawFont : (style || undefined);
      const font = layoutFontSpec(fontInput);
      const topWordSpacing = safeGet(rawOpts, 'wordSpacing', undefined);
      const rawWordSpacing = topWordSpacing !== undefined
        ? topWordSpacing
        : (style ? safeGet(style, 'wordSpacing', undefined) : undefined);
      const wordSpacing = wordSpacingPx(rawWordSpacing, font.sizePx);
      if (font.lineHeightPx !== null && font.lineHeightPx !== undefined
        && safeGet(rawOpts, 'lineHeightPx', undefined) === undefined
        && safeGet(rawOpts, 'lineHeight', undefined) === undefined) {
        opts.lineHeightPx = font.lineHeightPx;
      }
      if (opts.text !== undefined && opts.text !== null && typeof opts.text !== 'string') {
        try {
          opts.text = String(opts.text);
        } catch (_textError) {
          opts.text = '';
        }
      }
      if (opts.letterSpacing !== undefined) {
        opts.letterSpacing = typeof opts.letterSpacing === 'string'
          ? opts.letterSpacing
          : safeNumber(opts.letterSpacing, 0);
      }
      return runTextLayout(opts, font, metricsProvider, wordSpacing);
    },
    /**
     * Layout-engine measure callback: returns `{ width, height, lines:[{x,y,w,h}] }`.
     */
    measureText(text, style, extra) {
      assertAlive();
      assertFontReady();
      let raw = '';
      try {
        raw = text === null || text === undefined ? '' : String(text);
      } catch (_textError) {
        raw = '';
      }
      // `style` is read only through guarded per-key accessors below and `layoutFontSpec`
      // (which reads through `safeGet` / fingerprint-guarded memo helpers), so no plain copy is
      // taken: the previous `safePlainCopy(style)` duplicated the whole style record on every
      // measure while no consumer ever mutated it.
      const s = style && typeof style === 'object' ? style : {};
      const font = layoutFontSpec(s);
      const fontSizePx = font.sizePx;
      const rawLineHeight = safeNumber(safeGet(s, 'lineHeight', undefined), NaN);
      const fontLineHeightPx = font.lineHeightPx !== null && font.lineHeightPx !== undefined
        && Number.isFinite(Number(font.lineHeightPx)) && Number(font.lineHeightPx) > 0
        ? Number(font.lineHeightPx)
        : null;
      const lineHeightPx = Number.isFinite(rawLineHeight) && rawLineHeight > 0
        ? rawLineHeight
        : (fontLineHeightPx !== null ? fontLineHeightPx : metricsLineHeightPx(font));
      const letterSpacing = safeNumber(safeGet(s, 'letterSpacing', undefined), 0);
      const wordSpacing = wordSpacingPx(safeGet(s, 'wordSpacing', undefined), fontSizePx);
      const rawWhiteSpace = safeGet(s, 'whiteSpace', undefined);
      const rawTextAlign = safeGet(s, 'textAlign', undefined);
      const rawTextTransform = safeGet(s, 'textTransform', undefined);
      const opts = {
        text: raw,
        font,
        metricsProvider,
        letterSpacing: Number.isFinite(letterSpacing) ? letterSpacing : 0,
        wordSpacing,
        lineHeightPx,
        whiteSpace: rawWhiteSpace === undefined || rawWhiteSpace === null ? 'normal' : rawWhiteSpace,
        textAlign: rawTextAlign === undefined || rawTextAlign === null ? 'left' : rawTextAlign,
        textTransform: rawTextTransform === undefined || rawTextTransform === null ? 'none' : rawTextTransform,
      };
      // `extra` is read through guarded accessors as well (maxWidth, then width fallback), so no
      // plain copy is taken; unreadable fields read as absent, matching the previous copy.
      const extraObj = extra && typeof extra === 'object' ? extra : null;
      if (extraObj) {
        const explicitMaxWidth = safeGet(extraObj, 'maxWidth', undefined);
        const rawMaxWidth = explicitMaxWidth !== undefined ? explicitMaxWidth : safeGet(extraObj, 'width', undefined);
        const maxWidth = safeNumber(rawMaxWidth, NaN);
        if (Number.isFinite(maxWidth) && maxWidth > 0) opts.maxWidth = maxWidth;
      }
      const result = runTextLayout(opts, font, metricsProvider, wordSpacing);
      const width = Number.isFinite(result.width) ? Math.max(0, result.width) : 0;
      const height = Number.isFinite(result.height) ? Math.max(0, result.height) : 0;
      const lines = (Array.isArray(result.lines) ? result.lines : []).map((line) => ({
        x: Number.isFinite(line.x) ? line.x : 0,
        y: Number.isFinite(line.y) ? line.y : 0,
        w: Math.max(0, Number.isFinite(line.width) ? line.width : 0),
        h: Math.max(0, Number.isFinite(line.height) ? line.height : lineHeightPx),
      }));
      return { width, height, lines };
    },
    /**
     * Runtime-facing emitGlyphQuads(options) delegating to air-font with the shared atlas.
     */
    emitGlyphQuads(options = {}) {
      assertAlive();
      assertFontReady();
      const opts = options && typeof options === 'object' ? { ...options } : {};
      if (!opts.atlas) opts.atlas = atlas;
      if (!opts.font) {
        const spec = descriptorMemoEntry(null, defaultFamily, defaultSizePx).spec;
        opts.font = { ...spec, familyList: spec.familyList ? spec.familyList.slice() : null };
      }
      return emitGlyphQuadsImpl(opts);
    },
    getStats() {
      const atlasStats = atlas && typeof atlas.getStats === 'function' ? atlas.getStats() : null;
      return {
        family: defaultFamily,
        faceOpened,
        openedFamilies: [...openedFamilies],
        disposed,
        textLayoutKernel: textLayoutKernelSource,
        glyphCount: atlasStats ? atlasStats.glyphCount : 0,
        atlas: atlasStats,
        atlasGeneration: atlasTracker ? atlasTracker.generation : 0,
        faces: multiFace ? multiFace.faces.map(publicFaceInfo) : [],
        fallbackFamilies: multiFace ? multiFace.fallbackFamilies.slice() : [],
        fontStack: multiResolver
          ? { faceCount: multiResolver.size, defaultChain: multiResolver.defaultChainNames.slice(), perCodePointFallback: true }
          : null,
        fontAssetCount: fontAssetEntries.length,
        fontAssetFamilies: fontAssetEntries.map((entry) => entry.family || null),
        metricsSource: fontAssetProvider !== null
          ? 'font-asset'
          : (shaperBackedMetricsProvider !== null && metricsProvider === shaperBackedMetricsProvider ? 'shaper' : 'missing-font-asset'),
      };
    },
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      try {
        if (textLayoutKernelFacade && typeof textLayoutKernelFacade.dispose === 'function') {
          try {
            textLayoutKernelFacade.dispose();
          } catch (_kernelError) {
            // Best-effort session release.
          }
        }
        textLayoutKernelFacade = null;
        if (atlas && typeof atlas.clear === 'function') {
          try {
            atlas.clear();
          } catch (_clearError) {
            // Best-effort cleanup.
          }
        }
        if (ownsShaper && typeof shaper.dispose === 'function') {
          try {
            shaper.dispose();
          } catch (_shaperError) {
            // Best-effort cleanup.
          }
        }
      } finally {
        // M536: restore the module atlas-plan provider even if a teardown step
        // above throws (identity-guarded so newer engines keep their provider).
        restoreAtlasPlanKernelProvider();
      }
      return { disposed: true, alreadyDisposed: false };
    },
  };

  // M536: bind the module atlas-plan provider for the engine lifetime only after
  // every fallible construction step has completed, so a constructor failure can
  // never leak the module-level provider. dispose() restores the previous value.
  if (atlasPlanKernelFacade !== null && options.atlasPlanKernel === undefined) {
    const installedProvider = () => atlasPlanKernelFacade;
    atlasPlanProviderPrevious = getAtlasPlanKernelProvider();
    const installed = setAtlasPlanKernelProvider(installedProvider);
    atlasPlanProviderInstalledValue = installed === undefined ? null : installed;
    atlasPlanProviderInstalled = true;
  }
  return fontEngine;
}

export default createAssemblyFontEngine;

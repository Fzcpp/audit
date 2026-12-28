import { FontShaper } from '../font-shaper-rs/index.mjs';
import { createFontShaperAdvanceProvider } from '../font-shaper-rs/l1-bridge.mjs';
import { createAdvanceCache, normalizeCodePoint } from '../text-l1/advance-cache.mjs';
import { penRun, measureSlotText, createTextAdvanceProvider } from '../text-l1/pen-run.mjs';
import { FontGenerationController, computeFontProfileHash } from '../text-l1/font-generation.mjs';
import { encodeTextBundle, normalizeTextBundle } from '../lk2/frame.mjs';
import { packTextRun, resolveSizeBucketPx, TEX_STRIDE, TEX_FLOATS, T_OFFSETS, T_INDEX } from '../text-pack/pack-text-slots.mjs';
import { createTextSlotPacker } from '../text-pack/l1-text-slot.mjs';
import { computeFontFingerprint, fnv1a32, hashValuesEqual, hasLigaFeature, toByteView } from './fingerprint.mjs';
import {
  decodeFbm1Snapshot,
  decodeRfa1Snapshot,
  kerningEnabledFromMode,
  normalizeFontKerningMode,
  normalizeSnapshot,
  parseLetterSpacingPx,
} from './snapshots.mjs';
import { L1_ROUTE, resolveShapingRoute } from './routing.mjs';

export const DEFAULT_METRIC_ALGO_VERSION = 'audit-metrics-v1';
export const DEFAULT_TOLERANCE_PX = 0.5;

export const REJECT_REASONS = Object.freeze({
  FONT_HASH_MISMATCH: 'FONT_HASH_MISMATCH',
  FONT_HASH_MISSING: 'FONT_HASH_MISSING',
  FACE_INDEX_MISMATCH: 'FACE_INDEX_MISMATCH',
  METRIC_ALGO_VERSION_MISMATCH: 'METRIC_ALGO_VERSION_MISMATCH',
  FONT_SIZE_MISMATCH: 'FONT_SIZE_MISMATCH',
  LETTER_SPACING_MISMATCH: 'LETTER_SPACING_MISMATCH',
  FONT_KERNING_MISMATCH: 'FONT_KERNING_MISMATCH',
  FONT_PROFILE_HASH_MISMATCH: 'FONT_PROFILE_HASH_MISMATCH',
  ENVIRONMENT_TAG_MISMATCH: 'ENVIRONMENT_TAG_MISMATCH',
  ENVIRONMENT_TAG_MISSING: 'ENVIRONMENT_TAG_MISSING',
  CONTEXT_UNSTABLE: 'CONTEXT_UNSTABLE',
  CACHE_PROVENANCE_UNVERIFIED: 'CACHE_PROVENANCE_UNVERIFIED',
  SOURCE_KIND_MISMATCH: 'SOURCE_KIND_MISMATCH',
  FONT_NOT_BOUND: 'FONT_NOT_BOUND',
  ADVANCE_MISSING: 'ADVANCE_MISSING',
  NEEDS_ADVANCED_SHAPING: 'NEEDS_ADVANCED_SHAPING',
  SNAPSHOT_DECODE_FAILED: 'SNAPSHOT_DECODE_FAILED',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_KIND_UNSUPPORTED: 'SNAPSHOT_KIND_UNSUPPORTED',
});

const DEFAULT_PROBE_STRINGS = ['0', 'W', 'A', 'M', '中', ' '];
const MAX_SHAPER_INSTANCES_PER_FACE = 8;
const CACHE_VERIFICATION_PROBES = [
  ...Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i),
  0x4e2d, 0x6587, 0x5b57,
];
const CACHE_KERN_VERIFICATION_PAIRS = [
  [0x41, 0x56], [0x56, 0x41], [0x54, 0x6f], [0x54, 0x61], [0x59, 0x61],
  [0x57, 0x61], [0x4c, 0x54], [0x46, 0x41], [0x31, 0x32], [0x31, 0x30], [0x34, 0x2e],
];

const ERROR_IDENTITY_FIELDS = new Set(['name', 'message', 'stack', 'code', 'errorCode', 'reasonCode', 'reason']);

export class FontAuthorityError extends Error {
  constructor(message, code = 'FONT_AUTHORITY_ERROR', details = undefined) {
    super(message);
    this.name = 'FontAuthorityError';
    this.code = code;
    this.errorCode = code;
    this.reasonCode = code;
    this.reason = code;
    if (details && typeof details === 'object') {
      try {
        for (const key of Object.keys(details)) {
          if (key === '__proto__' || ERROR_IDENTITY_FIELDS.has(key)) continue;
          try { this[key] = details[key]; } catch { /* ignore hostile detail accessors */ }
        }
      } catch { /* hostile details objects must not break error construction */ }
    }
  }
}

function isByteSource(value) {
  return value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView))
    || (typeof DataView !== 'undefined' && value instanceof DataView);
}

// ArrayBuffer.prototype.detached exists on Node 21+ / modern browsers; on runtimes
// without it, a zero-length probe construct distinguishes detached from empty.
function bufferIsDetached(buffer) {
  if (!buffer) return true;
  try {
    if (typeof buffer.detached === 'boolean') return buffer.detached;
  } catch { /* fall through to the probe below */ }
  try {
    new Uint8Array(buffer, 0, 0);
    return false;
  } catch {
    return true;
  }
}

function isDetachedByteSource(value) {
  try {
    if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
      return bufferIsDetached(value);
    }
    if (ArrayBuffer.isView(value)) return bufferIsDetached(value.buffer);
  } catch { /* fall through */ }
  return false;
}

function toU8Copy(bytes) {
  return new Uint8Array(toByteView(bytes));
}

function isShaperLike(value) {
  return Boolean(value && typeof value === 'object' && typeof value.openFont === 'function' && typeof value.getAdvance === 'function');
}

function readFontBytesMagic(bytes) {
  if (!bytes || bytes.byteLength < 4) return '';
  return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
}

function isSfntBytes(input) {
  if (!isByteSource(input) || isDetachedByteSource(input)) return false;
  const bytes = toByteView(input);
  if (bytes.byteLength < 4) return false;
  const magic = readFontBytesMagic(bytes);
  if (magic === 'OTTO' || magic === 'ttcf' || magic === 'true' || magic === 'typ1') return true;
  return bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0;
}

function rejectResult(reasonCode, message, expected, actual, extra = {}) {
  return {
    ok: false,
    bound: false,
    rejected: true,
    reasonCode,
    code: reasonCode,
    reason: reasonCode,
    message: message || reasonCode,
    expected: expected || undefined,
    actual: actual || undefined,
    ...extra,
  };
}

function normalizeFontKerningInput(spec, fallback = 'auto') {
  if (!spec || typeof spec !== 'object') return normalizeFontKerningMode(fallback, undefined);
  if (spec.includeKerning === false || spec.kerning === false || spec.fontKerning === 'none') return 'none';
  if (spec.fontKerning !== undefined) return normalizeFontKerningMode(spec.fontKerning, undefined);
  if (spec.includeKerning === true || spec.kerning === true) return 'normal';
  return normalizeFontKerningMode(fallback, undefined);
}

const REQUEST_FONT_SPEC_KEYS = Object.freeze([
  'fontHash',
  'fontFaceDigest',
  'fontFingerprint',
  'faceIndex',
  'metricAlgoVersion',
  'fontSizePx',
  'fontSize',
  'letterSpacingPx',
  'letterSpacing',
  'fontKerning',
  'includeKerning',
  'kerning',
  'fontWeight',
  'fontFamily',
  'fontStyle',
  'fontKey',
  'fontKeyId',
  'fontVariantNumeric',
  'fontFeatureSettings',
  'fontStretch',
  'direction',
]);

function isPlainRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && !isByteSource(value));
}

// Builds one unified request descriptor from (base fontSpec, outer object fields, options) so that
// routeFor and _resolveBindingForRequest see the exact same hard constraints regardless of slot position.
function mergeRequestFontSpec(baseFontSpec, outerSpec = null, options = null) {
  const merged = {};
  const sources = [
    isPlainRecord(baseFontSpec) ? baseFontSpec : null,
    isPlainRecord(outerSpec) ? (isPlainRecord(outerSpec.fontSpec) ? outerSpec.fontSpec : outerSpec) : null,
    isPlainRecord(outerSpec) ? outerSpec : null,
    isPlainRecord(options) ? options : null,
  ];
  for (const src of sources) {
    if (!src) continue;
    for (const key of REQUEST_FONT_SPEC_KEYS) {
      if (src[key] !== undefined) merged[key] = src[key];
    }
  }
  return merged;
}

function mergeExecutionOptions(baseFontSpec, outerSpec = null, options = null) {
  return {
    ...(isPlainRecord(baseFontSpec) ? baseFontSpec : {}),
    ...(isPlainRecord(outerSpec) ? outerSpec : {}),
    ...(isPlainRecord(options) ? options : {}),
  };
}

function normalizePenRunCallArgs(textOrSpec, maybeFontSpec, maybeOptions) {
  const isObjCall = isPlainRecord(textOrSpec);
  const outer = isObjCall ? textOrSpec : null;
  const text = isObjCall
    ? (outer.text == null ? '' : String(outer.text))
    : (textOrSpec == null ? '' : String(textOrSpec));

  const secondIsObj = isPlainRecord(maybeFontSpec);
  const thirdIsObj = isPlainRecord(maybeOptions);

  const baseFirst = isObjCall
    ? (isPlainRecord(outer.fontSpec) ? outer.fontSpec : outer)
    : (secondIsObj ? maybeFontSpec : null);

  const mergedSpec = mergeRequestFontSpec(
    baseFirst,
    isObjCall ? outer : null,
    null,
  );
  if (isObjCall && secondIsObj) {
    for (const key of REQUEST_FONT_SPEC_KEYS) {
      if (maybeFontSpec[key] !== undefined) mergedSpec[key] = maybeFontSpec[key];
    }
  }
  if (thirdIsObj) {
    for (const key of REQUEST_FONT_SPEC_KEYS) {
      if (maybeOptions[key] !== undefined) mergedSpec[key] = maybeOptions[key];
    }
  }

  const extraOpts = {
    ...(isObjCall ? outer : {}),
    ...(secondIsObj ? maybeFontSpec : {}),
    ...(thirdIsObj ? maybeOptions : {}),
  };
  if (isObjCall && isPlainRecord(outer.fontSpec)) {
    for (const [k, v] of Object.entries(outer.fontSpec)) {
      if (extraOpts[k] === undefined) extraOpts[k] = v;
    }
  }

  return { text, mergedSpec, extraOpts };
}

// measureSlotText request-constraint extraction: explicit deps (options) > explicit slot.fontSpec request
// fields > explicit slot.fontSpec fields on slot itself, but never treats slot's internal cached `letterSpacing`
// metric (e.g. from toPenRunSpec) as a user letterSpacingPx request unless user asked letterSpacing (not deps override).
function mergeSlotRequestSpec(slot, deps = {}) {
  const merged = mergeRequestFontSpec(slot.fontSpec || null, null, null);
  for (const key of REQUEST_FONT_SPEC_KEYS) {
    if (key === 'letterSpacing') continue;
    if (slot[key] !== undefined) merged[key] = slot[key];
  }
  for (const key of REQUEST_FONT_SPEC_KEYS) {
    if (deps[key] !== undefined) merged[key] = deps[key];
  }
  return merged;
}

function mergeByteIntervalsLocal(intervals) {
  if (!intervals || intervals.length === 0) return [];
  const sorted = intervals
    .map((iv) => (Array.isArray(iv) ? [Number(iv[0]), Number(iv[1])] : [Number(iv.start), Number(iv.end)]))
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) {
      if (iv[1] > last[1]) last[1] = iv[1];
    } else {
      out.push([iv[0], iv[1]]);
    }
  }
  return out;
}

function resolveLetterSpacingRaw(spec, fallback = 0) {
  if (!spec || typeof spec !== 'object') return fallback;
  if (spec.letterSpacingPx !== undefined) return spec.letterSpacingPx;
  if (spec.letterSpacing !== undefined) return spec.letterSpacing;
  return fallback;
}

function letterSpacingInPx(raw, fontSizePx) {
  if (typeof raw === 'string' && raw.trim().toLowerCase().endsWith('em')) {
    const em = Number.parseFloat(raw.trim().slice(0, -2));
    return Number.isFinite(em) ? Math.fround(em * fontSizePx) : NaN;
  }
  return parseLetterSpacingPx(raw, 0);
}

function assertFontSizePx(value, label = 'fontSizePx') {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new RangeError(`${label} must be a positive finite number, got ${value}`);
  return Math.fround(n);
}

function assertMetricAlgoVersion(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RangeError(`metricAlgoVersion must be a non-empty string, got ${value}`);
  }
  return value;
}

function assertTolerancePx(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`tolerancePx must be a finite non-negative number, got ${value}`);
  }
  return value;
}

// Request-side size validation: only real numbers and non-empty numeric strings
// count as a size constraint. Booleans, arrays, objects, CSS-unit strings and
// non-numeric garbage must fail closed instead of coercing silently.
function coerceRequestFontSizePx(value) {
  if (typeof value === 'number') return { ok: Number.isFinite(value) && value > 0, value };
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return { ok: false, value: NaN };
    const n = Number(trimmed);
    return { ok: Number.isFinite(n) && n > 0, value: n };
  }
  return { ok: false, value: NaN };
}

function assertFaceIndex(value) {
  const n = value === undefined || value === null ? 0 : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError(`faceIndex must be a non-negative u32 integer, got ${value}`);
  return n;
}

function parseRequestFaceIndex(value) {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'number' && typeof value !== 'string') return { ok: false, value: NaN };
  if (typeof value === 'string' && value.trim() === '') return { ok: false, value: NaN };
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return { ok: false, value: n };
  return { ok: true, value: n };
}

function requestDigestsOf(spec) {
  if (!spec || typeof spec !== 'object') return [];
  const digests = [];
  for (const field of ['fontFaceDigest', 'fontFingerprint']) {
    const value = spec[field];
    if (value === undefined || value === null) continue;
    digests.push(typeof value === 'string' ? value : String(value));
  }
  return digests;
}

function normalizeFamilyKey(value) {
  const raw = String(value == null ? '' : value).split(',')[0].replace(/^['"]|['"]$/g, '').trim();
  return raw.toLowerCase();
}

const GENERIC_FAMILY_KEYS = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong',
]);

function isGenericFamilyKey(key) {
  return GENERIC_FAMILY_KEYS.has(key);
}

// Splits a CSS font-family list into normalized tokens, honouring quoted tokens
// that themselves contain commas (e.g. `"Foo, Bar", sans-serif`).
function parseFamilyList(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const entry of value) {
      for (const token of parseFamilyList(entry)) {
        if (token !== '') out.push(token);
      }
    }
    return out;
  }
  const raw = String(value == null ? '' : value);
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === ',') {
      const token = current.trim().toLowerCase();
      if (token !== '' || started) tokens.push(token);
      current = '';
      started = false;
      continue;
    }
    current += ch;
  }
  const tail = current.trim().toLowerCase();
  if (tail !== '' || started) tokens.push(tail);
  return tokens.filter((token) => token !== '');
}

const RELATIVE_WEIGHT_BOLDER = new Map([
  [100, 400], [200, 400], [300, 400], [400, 700], [500, 700],
  [600, 900], [700, 900], [800, 900], [900, 900],
]);
const RELATIVE_WEIGHT_LIGHTER = new Map([
  [100, 100], [200, 100], [300, 100], [400, 100], [500, 100],
  [600, 400], [700, 400], [800, 700], [900, 700],
]);

function relativeWeightStep(inheritedWeight, table) {
  let bestKey = 100;
  let bestDistance = Infinity;
  for (const key of table.keys()) {
    const distance = Math.abs(key - inheritedWeight);
    if (distance < bestDistance || (distance === bestDistance && key < bestKey)) {
      bestDistance = distance;
      bestKey = key;
    }
  }
  return table.get(bestKey);
}

// Absolute weight for a request: numbers are clamped to [1,1000], 'normal' is 400,
// 'bold' is 700; 'bolder'/'lighter' step from the inherited (fallback) weight per the
// CSS Fonts relative-weight table. Unknown values yield the fallback weight.
function normalizeRequestedWeight(value, fallbackWeight = 400) {
  const fallback = Number.isFinite(Number(fallbackWeight)) && Number(fallbackWeight) > 0
    ? Math.min(1000, Math.floor(Number(fallbackWeight)))
    : 400;
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.min(1000, Math.max(1, Math.floor(value))) : fallback;
  }
  const text = String(value).trim().toLowerCase();
  if (text === '') return fallback;
  if (text === 'normal') return 400;
  if (text === 'bold') return 700;
  if (text === 'bolder') return relativeWeightStep(fallback, RELATIVE_WEIGHT_BOLDER);
  if (text === 'lighter') return relativeWeightStep(fallback, RELATIVE_WEIGHT_LIGHTER);
  const numeric = Number(text);
  return Number.isFinite(numeric) ? Math.min(1000, Math.max(1, Math.floor(numeric))) : fallback;
}

// CSS Fonts weight matching order for a target weight against the distinct
// available weights (MDN fallback weights): 400..500 checks [target..500] ascending,
// then below-target descending, then above-500 ascending; below 400 checks below
// descending then above ascending; above 500 checks above ascending then below
// descending. Exact matches always come first.
function weightPreferenceOrder(availableWeights, targetWeight) {
  const weights = Array.from(new Set(availableWeights
    .map((w) => (typeof w === 'number' && Number.isFinite(w) ? w : NaN))
    .filter((w) => w > 0)));
  const target = normalizeRequestedWeight(targetWeight, 400);
  const ascending = (list) => list.slice().sort((a, b) => a - b);
  const descending = (list) => list.slice().sort((a, b) => b - a);
  let ordered;
  if (target >= 400 && target <= 500) {
    ordered = [
      ...ascending(weights.filter((w) => w >= target && w <= 500)),
      ...descending(weights.filter((w) => w < target)),
      ...ascending(weights.filter((w) => w > 500)),
    ];
  } else if (target < 400) {
    ordered = [
      ...descending(weights.filter((w) => w < target)),
      ...ascending(weights.filter((w) => w >= target)),
    ];
  } else {
    ordered = [
      ...ascending(weights.filter((w) => w >= target)),
      ...descending(weights.filter((w) => w < target)),
    ];
  }
  return ordered;
}

// Style preference groups for the requested fontStyle: exact style first, then the
// sibling slanted style (italic <-> oblique), then normal. Oblique angle parsing is
// normalized to the plain 'oblique' group.
function normalizeRequestedStyle(value) {
  if (value === undefined || value === null) return 'normal';
  const text = String(value).trim().toLowerCase();
  if (text === 'italic') return 'italic';
  if (text.startsWith('oblique')) return 'oblique';
  return 'normal';
}

function stylePreferenceOrder(requestedStyle) {
  if (requestedStyle === 'italic') return ['italic', 'oblique', 'normal'];
  if (requestedStyle === 'oblique') return ['oblique', 'italic', 'normal'];
  return ['normal', 'oblique', 'italic'];
}

function resolveFaceWeight(face, specWeight) {
  if (specWeight !== undefined && specWeight !== null) {
    const normalized = normalizeRequestedWeight(specWeight, 400);
    if (normalized > 0) return normalized;
  }
  if (face && typeof face.fontWeight === 'number' && Number.isFinite(face.fontWeight) && face.fontWeight > 0) {
    return Math.min(1000, Math.max(1, Math.floor(face.fontWeight)));
  }
  const fingerprintWeight = face && face.fingerprint ? face.fingerprint.weightClass : null;
  if (typeof fingerprintWeight === 'number' && Number.isFinite(fingerprintWeight) && fingerprintWeight > 0) {
    return Math.min(1000, Math.max(1, Math.floor(fingerprintWeight)));
  }
  return 400;
}

function resolveFaceStyle(face) {
  if (face && typeof face.fontStyle === 'string' && face.fontStyle !== '') {
    return normalizeRequestedStyle(face.fontStyle);
  }
  if (face && face.fingerprint && face.fingerprint.isItalic === true) return 'italic';
  const fsSelection = face && face.fingerprint ? face.fingerprint.fsSelection : null;
  if (typeof fsSelection === 'number') {
    if ((fsSelection & 0x0001) !== 0) return 'italic';
    if ((fsSelection & 0x0020) !== 0) return 'oblique';
  }
  return 'normal';
}

function indexFaceAliases(map, faceEntry, fontKey, fontFamily) {
  const aliases = new Set();
  if (fontKey !== undefined && fontKey !== null && String(fontKey) !== '') aliases.add(String(fontKey));
  if (fontFamily !== undefined && fontFamily !== null && String(fontFamily) !== '') {
    aliases.add(String(fontFamily));
    aliases.add(normalizeFamilyKey(fontFamily));
  }
  for (const alias of aliases) {
    if (alias !== '') map.set(alias, faceEntry);
  }
}

function makeGenerationView(authority) {
  return {
    get epoch() { authority._syncControllerState(); return authority._generation; },
    get generation() { authority._syncControllerState(); return authority._generation; },
    get metricsRev() { authority._syncControllerState(); return authority._controller.metricsRev; },
    get revision() { authority._syncControllerState(); return authority._controller.revision; },
    get fontProfileHash() { authority._syncControllerState(); return authority._controller.fontProfileHash; },
  };
}

function sumStepsF32(values) {
  let total = 0;
  for (let i = 0; i < values.length; i += 1) total = Math.fround(total + values[i]);
  return total;
}

function mergeHasLigaResolution(explicitValue, fontBytes, faceIndex, fallbackKnown) {
  if (explicitValue !== undefined && explicitValue !== null) {
    return { hasLiga: Boolean(explicitValue), hasLigaKnown: true };
  }
  if (fontBytes) {
    return { hasLiga: hasLigaFeature(fontBytes, faceIndex), hasLigaKnown: true };
  }
  if (fallbackKnown === true || fallbackKnown === false) {
    return { hasLiga: Boolean(fallbackKnown), hasLigaKnown: true };
  }
  return { hasLiga: false, hasLigaKnown: false };
}

export class FontMetricsAuthority {
  constructor(options = {}) {
    if (options == null || typeof options !== 'object') options = {};
    this.options = { ...options };
    this._metricAlgoVersion = assertMetricAlgoVersion(options.metricAlgoVersion !== undefined ? options.metricAlgoVersion : DEFAULT_METRIC_ALGO_VERSION);
    this.defaultFontSizePx = options.fontSizePx !== undefined || options.fontSize !== undefined
      ? assertFontSizePx(options.fontSizePx !== undefined ? options.fontSizePx : options.fontSize)
      : 16;
    this.defaultLetterSpacingPx = letterSpacingInPx(resolveLetterSpacingRaw(options, 0), this.defaultFontSizePx);
    if (!Number.isFinite(this.defaultLetterSpacingPx)) throw new RangeError('letterSpacingPx must be finite');
    this.defaultFontKerning = normalizeFontKerningInput(options, 'auto');
    this.defaultTolerancePx = options.tolerancePx !== undefined ? assertTolerancePx(options.tolerancePx) : DEFAULT_TOLERANCE_PX;
    this.requireContextStable = options.requireContextStable !== false;
    this.requireFontKerningMatch = options.requireFontKerningMatch !== false;
    this.strictEnvironmentTag = options.strictEnvironmentTag !== false;

    const rawProbes = options.referenceProbes || [];
    const ctrlOpts = options.generationOptions && typeof options.generationOptions === 'object' ? options.generationOptions : {};
    this._controller = options.generationController || options.controller || new FontGenerationController({
      epoch: options.epoch !== undefined ? options.epoch : (ctrlOpts.epoch !== undefined ? ctrlOpts.epoch : 1),
      metricsRev: options.metricsRev !== undefined ? options.metricsRev : (ctrlOpts.metricsRev !== undefined ? ctrlOpts.metricsRev : 0),
      revision: ctrlOpts.revision !== undefined ? ctrlOpts.revision : 1,
      referenceProbes: rawProbes,
      fontProfileHash: options.fontProfileHash !== undefined ? options.fontProfileHash : ctrlOpts.fontProfileHash,
      prebakedVerified: false,
    });

    this._generation = Number.isInteger(options.generation) && options.generation >= 1
      ? options.generation
      : Math.max(1, this._controller.epoch || 1);
    this._lastCtrlSnapshot = this._snapshotController();
    this._generationInvalidations = 0;
    this._lastInvalidationReason = null;

    this._shaperFactory = typeof options.shaperFactory === 'function' ? options.shaperFactory : null;
    this._wasmModule = options.wasmModule instanceof WebAssembly.Module ? options.wasmModule : null;
    if (!this._wasmModule && options.wasmBytes != null && isByteSource(options.wasmBytes)) {
      if (isDetachedByteSource(options.wasmBytes)) {
        throw new FontAuthorityError('wasmBytes must not be a detached ArrayBuffer', 'FONT_BYTES_INVALID');
      }
      this._wasmModule = new WebAssembly.Module(toU8Copy(options.wasmBytes));
    }
    this._sharedShaper = isShaperLike(options.shaper) ? options.shaper : null;

    this._faces = new Map();
    this._facesByKey = new Map();
    this._facesByFontKeyId = new Map();
    this._bindings = new Map();
    this._bindingsByFontKeyId = new Map();
    this._snapshots = new Map();
    this._snapshotSeq = 0;
    this._packerSeq = 0;
    this._nextAutoFontKeyId = Number.isInteger(options.fontKeyId) ? options.fontKeyId : 1;
    this._activeBinding = null;
    this._activeFace = null;
    this._autoRestoreFaceOnGenerationChange = false;
    this._slotPackers = new Map();

    this._stats = {
      registerSnapshotCalls: 0,
      snapshotRejects: 0,
      bindFontFaceCalls: 0,
      bindRejects: 0,
      generationBumps: 0,
      penPlanCalls: 0,
      routeDecisions: 0,
      l1RouteCount: 0,
      fallbackRouteCount: 0,
    };

    if (options.fontBytes || options.shaper || options.wasmBytes || options.wasmModule || options.font) {
      const faceOpts = options.font && typeof options.font === 'object' ? { ...options.font, ...options } : options;
      const source = options.fontBytes || options.shaper;
      if (source) this.bindFontFace(source, faceOpts);
    }
  }

  _snapshotController() {
    const c = this._controller;
    return {
      epoch: c.epoch,
      metricsRev: c.metricsRev,
      revision: c.revision,
      fontProfileHash: c.fontProfileHash,
    };
  }

  _syncControllerState() {
    const now = this._snapshotController();
    const prev = this._lastCtrlSnapshot;
    if (
      now.epoch !== prev.epoch
      || now.metricsRev !== prev.metricsRev
      || now.revision !== prev.revision
      || now.fontProfileHash !== prev.fontProfileHash
    ) {
      this._bumpGeneration('generation-controller-changed', {
        controllerAlreadyUpdated: true,
        retireAll: true,
        allowFaceRestore: true,
      });
    }
  }

  get generation() {
    this._syncControllerState();
    return this._generation;
  }

  get epoch() {
    return this.generation;
  }

  get fontGeneration() {
    return this.generation;
  }

  get metricsRev() {
    this._syncControllerState();
    return this._controller.metricsRev;
  }

  get fontProfileHash() {
    return this._controller.fontProfileHash;
  }

  get controller() {
    return this._controller;
  }

  get generationController() {
    return this._controller;
  }

  get metricAlgoVersion() {
    return this._metricAlgoVersion;
  }

  set metricAlgoVersion(next) {
    const value = assertMetricAlgoVersion(next);
    if (value === this._metricAlgoVersion) return;
    this._metricAlgoVersion = value;
    if (this._bindings) {
      this._bumpGeneration('metric-algo-version-changed', { retireAll: true, allowFaceRestore: false });
    }
  }

  get authorityId() {
    return this._activeBinding && !this._activeBinding.retired ? this._activeBinding.authorityId : null;
  }

  get activeBinding() {
    this._syncControllerState();
    if (this._activeBinding && !this._activeBinding.retired) return this._activeBinding;
    if (this._autoRestoreFaceOnGenerationChange && this._activeFace) {
      const b = this._resolveOrCreateFaceBinding(this._activeFace, {
        fontSizePx: this.defaultFontSizePx,
        letterSpacingPx: this.defaultLetterSpacingPx,
        fontKerning: this.defaultFontKerning,
        metricAlgoVersion: this.metricAlgoVersion,
        makeActive: true,
      });
      if (b && !b.retired) {
        this._autoRestoreFaceOnGenerationChange = false;
        return b;
      }
    }
    return this._activeBinding;
  }

  get stats() {
    return { ...this._stats };
  }

  _removeBindingFromIndexes(binding) {
    if (this._bindings.get(binding.bindingKey) === binding) this._bindings.delete(binding.bindingKey);
    const list = this._bindingsByFontKeyId.get(binding.fontKeyId);
    if (list) {
      const idx = list.indexOf(binding);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) this._bindingsByFontKeyId.delete(binding.fontKeyId);
    }
  }

  _bumpGeneration(reason, extra = {}) {
    this._generation += 1;
    this._generationInvalidations += 1;
    this._lastInvalidationReason = reason;
    this._stats.generationBumps += 1;

    if (!extra.controllerAlreadyUpdated && this._controller) {
      if (typeof this._controller.invalidate === 'function') {
        this._controller.invalidate({ reason });
      } else if (typeof this._controller.epoch === 'number') {
        this._controller.epoch += 1;
      } else {
        this._controller.epoch = this._generation;
      }
    }
    this._lastCtrlSnapshot = this._snapshotController();

    for (const binding of Array.from(this._bindings.values())) {
      if (binding.advanceCache && typeof binding.advanceCache.clear === 'function') binding.advanceCache.clear();
      binding.generationDirty = true;
      if (extra.retireAll || binding.epoch !== this._generation) {
        if (extra.retireAll || (extra.retireAll !== false && extra.onlyRetireStaleEpoch)) binding.retired = true;
      }
      if (extra.retireAll && binding.retired) {
        this._removeBindingFromIndexes(binding);
        binding._authorityOracle = null;
        binding._fontBytesVerified = null;
      } else {
        binding.epoch = this._generation;
      }
    }

    if (extra.retireAll && (this._activeBinding && this._activeBinding.retired)) {
      this._activeBinding = null;
    }
    if (extra.allowFaceRestore !== undefined) {
      this._autoRestoreFaceOnGenerationChange = Boolean(extra.allowFaceRestore);
    }
    if (extra.clearPackers !== false) this._slotPackers.clear();
    return this._generation;
  }

  invalidate(reason = 'manual-invalidation', options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const retireAll = opts.retireAll !== false;
    return this._bumpGeneration(typeof reason === 'string' ? reason : 'manual-invalidation', {
      retireAll,
      allowFaceRestore: opts.allowFaceRestore !== undefined ? Boolean(opts.allowFaceRestore) : false,
      controllerAlreadyUpdated: opts.controllerAlreadyUpdated === true,
    });
  }

  _ensureFaceOpened(entry, fontSizePx) {
    const faceIndex = entry.faceIndex;
    const hash = entry.fontHash;
    const matchesOpenFace = (shaper) => Boolean(
      shaper
      && shaper.face
      && shaper.face.fontHash === hash
      && shaper.face.faceIndex === faceIndex
      && shaper.face.fontSizePx === fontSizePx,
    );

    if (entry.sizeShapers.has(fontSizePx)) {
      const cachedShaper = entry.sizeShapers.get(fontSizePx);
      if (matchesOpenFace(cachedShaper)) return cachedShaper;
      if (entry.fontBytes) {
        cachedShaper.openFont(entry.fontBytes, { faceIndex, fontSizePx });
        return cachedShaper;
      }
      entry.sizeShapers.delete(fontSizePx);
    }

    let target = null;
    if (entry.shaperFactory) target = entry.shaperFactory();
    else if (entry.wasmModule) target = new FontShaper(new WebAssembly.Instance(entry.wasmModule, {}).exports);
    else target = entry.dedicatedShaper || entry.shaper || this._sharedShaper;

    if (!target) throw new FontAuthorityError('no FontShaper available to open font face', 'SHAPER_UNAVAILABLE');
    if (!matchesOpenFace(target)) {
      if (!entry.fontBytes) {
        if (target.face && target.face.faceIndex === faceIndex && target.face.fontHash === hash && fontSizePx === target.face.fontSizePx) {
          return target;
        }
        throw new FontAuthorityError('fontBytes required to reopen shaper on target face/size', 'SHAPER_FACE_MISMATCH');
      }
      target.openFont(entry.fontBytes, { faceIndex, fontSizePx });
    }

    const isReusableInstance = Boolean(entry.shaperFactory || entry.wasmModule);
    if (isReusableInstance) {
      entry.sizeShapers.set(fontSizePx, target);
      while (entry.sizeShapers.size > MAX_SHAPER_INSTANCES_PER_FACE) {
        const oldestKey = entry.sizeShapers.keys().next().value;
        entry.sizeShapers.delete(oldestKey);
      }
    }
    return target;
  }

  _openVerificationShaper(fontBytes, faceIndex, fontSizePx) {
    if (fontBytes) {
      if (this._wasmModule) {
        const s = new FontShaper(new WebAssembly.Instance(this._wasmModule, {}).exports);
        s.openFont(fontBytes, { faceIndex, fontSizePx });
        return s;
      }
      if (this._shaperFactory) {
        const s = this._shaperFactory();
        if (s) {
          s.openFont(fontBytes, { faceIndex, fontSizePx });
          return s;
        }
      }
    }
    if (fontBytes) {
      const face = this._findMatchingFace(fnv1a32(fontBytes), faceIndex);
      if (face) {
        try { return this._ensureFaceOpened(face, fontSizePx); } catch { /* fall through */ }
      }
    }
    return null;
  }

  // Opens (and keeps alive on the binding) a FontShaper dedicated to the verified font bytes/hash/face/size.
  // Returns closures that always re-check the shaper open face before querying so shared instances cannot
  // drift to a different face or fontSizePx between calls.
  _makeAuthoritativeFontShaperOracle(fontBytes, fontHash, faceIndex, fontSizePx) {
    let shaper = null;
    if (fontBytes) {
      shaper = this._openVerificationShaper(fontBytes, faceIndex, fontSizePx);
    }
    if (!shaper && this._activeFace && this._activeFace.fontHash === (Number(fontHash) >>> 0) && this._activeFace.faceIndex === faceIndex) {
      try {
        shaper = this._ensureFaceOpened(this._activeFace, fontSizePx);
      } catch {
        shaper = null;
      }
    }
    if (!shaper || typeof shaper.getAdvance !== 'function') return null;

    const ensureFace = () => {
      const f = shaper.face;
      if (f
        && f.fontHash === (Number(fontHash) >>> 0)
        && f.faceIndex === faceIndex
        && f.fontSizePx === fontSizePx) {
        return true;
      }
      if (fontBytes && typeof shaper.openFont === 'function') {
        shaper.openFont(fontBytes, { faceIndex, fontSizePx });
        return true;
      }
      return false;
    };

    return {
      shaper,
      getBaseAdvance: (cp) => {
        if (!ensureFace()) return undefined;
        const v = shaper.getAdvance(cp);
        return typeof v === 'number' && Number.isFinite(v) ? Math.fround(v) : undefined;
      },
      getKerning: (l, r) => {
        if (!ensureFace() || typeof shaper.getKerning !== 'function') return 0;
        const v = shaper.getKerning(l, r);
        return Number.isFinite(v) ? Math.fround(v) : 0;
      },
    };
  }

  _allocateFontKeyId(requested, faceKey) {
    if (requested !== undefined && requested !== null) return requested;
    const existing = this._faces.get(faceKey);
    if (existing) return existing.fontKeyId;
    while (this._facesByFontKeyId.has(this._nextAutoFontKeyId) || this._bindingsByFontKeyId.has(this._nextAutoFontKeyId)) {
      this._nextAutoFontKeyId += 1;
    }
    const id = this._nextAutoFontKeyId;
    this._nextAutoFontKeyId += 1;
    return id;
  }

  _allocateFontKey(requested, familyName, fallbackTag) {
    if (requested !== undefined && requested !== null && requested !== '') return String(requested);
    if (familyName) return String(familyName);
    return String(fallbackTag);
  }

  bindFontFace(sourceOrSpec, optionsOrFontSize = {}, maybeOptions = {}) {
    this._stats.bindFontFaceCalls += 1;
    let options;
    if (typeof optionsOrFontSize === 'number') options = { ...maybeOptions, fontSizePx: optionsOrFontSize };
    else options = { ...(optionsOrFontSize || {}) };

    if (typeof sourceOrSpec === 'string') {
      options = { fontFamily: sourceOrSpec, ...options };
      sourceOrSpec = options.fontBytes || options.shaper || null;
    }

    let spec = { ...options };
    if (sourceOrSpec && typeof sourceOrSpec === 'object' && !isByteSource(sourceOrSpec) && !isShaperLike(sourceOrSpec)) {
      spec = { ...sourceOrSpec, ...options };
      sourceOrSpec = spec.fontBytes || spec.bytes || spec.shaper || null;
    }

    if (spec.snapshot !== undefined || spec.snapshotBytes !== undefined) {
      return this.registerSnapshot(spec.snapshot !== undefined ? spec.snapshot : spec.snapshotBytes, {
        ...spec,
        fontBytes: spec.fontBytes || (isByteSource(sourceOrSpec) ? sourceOrSpec : undefined),
      });
    }

    if (isByteSource(sourceOrSpec)) {
      if (isDetachedByteSource(sourceOrSpec)) {
        this._stats.bindRejects += 1;
        return rejectResult('FONT_BYTES_INVALID', 'fontBytes must not be a detached ArrayBuffer');
      }
      const bytes = toByteView(sourceOrSpec);
      if (!isSfntBytes(bytes)) {
        const tag = readFontBytesMagic(bytes);
        if (tag === 'RFA1' || tag === 'FBM1') return this.registerSnapshot(bytes, spec);
        this._stats.bindRejects += 1;
        return rejectResult('FONT_BYTES_INVALID', `fontBytes do not start with an SFNT magic (got ${JSON.stringify(tag)})`);
      }
    }

    const fontBytesInput = spec.fontBytes || spec.bytes || (isByteSource(sourceOrSpec) ? sourceOrSpec : null);
    if (fontBytesInput && isDetachedByteSource(fontBytesInput)) {
      this._stats.bindRejects += 1;
      return rejectResult('FONT_BYTES_INVALID', 'fontBytes must not be a detached ArrayBuffer');
    }
    const shaperInput = isShaperLike(sourceOrSpec) ? sourceOrSpec : (isShaperLike(spec.shaper) ? spec.shaper : null);
    const requestedFace = parseRequestFaceIndex(spec.faceIndex !== undefined ? spec.faceIndex : (shaperInput && shaperInput.face ? shaperInput.face.faceIndex : 0));
    if (!requestedFace.ok) {
      this._stats.bindRejects += 1;
      return rejectResult(REJECT_REASONS.FACE_INDEX_MISMATCH, `faceIndex must be a non-negative u32 integer, got ${spec.faceIndex}`, { faceIndex: 'u32' }, { faceIndex: spec.faceIndex });
    }
    const faceIndex = requestedFace.value;
    const fontSizeRaw = spec.fontSizePx !== undefined ? spec.fontSizePx : (spec.fontSize !== undefined ? spec.fontSize : (shaperInput && shaperInput.face ? shaperInput.face.fontSizePx : this.defaultFontSizePx));
    const fontSizePx = assertFontSizePx(fontSizeRaw);
    const letterSpacingPx = letterSpacingInPx(resolveLetterSpacingRaw(spec, this.defaultLetterSpacingPx), fontSizePx);
    if (!Number.isFinite(letterSpacingPx)) throw new RangeError('letterSpacingPx must be finite');
    const fontKerning = normalizeFontKerningInput(spec, this.defaultFontKerning);
    const metricAlgoVersion = spec.metricAlgoVersion !== undefined ? String(spec.metricAlgoVersion) : this.metricAlgoVersion;

    const fontBytesCopy = fontBytesInput ? toU8Copy(fontBytesInput) : null;
    let fingerprint;
    if (fontBytesCopy) {
      try {
        fingerprint = computeFontFingerprint(fontBytesCopy, faceIndex);
      } catch (err) {
        this._stats.bindRejects += 1;
        return rejectResult('FONT_BYTES_INVALID', err && err.message ? err.message : String(err));
      }
    } else if (shaperInput && shaperInput.face && shaperInput.face.faceIndex === faceIndex) {
      const fh = shaperInput.face.fontHash >>> 0;
      const hex = fh.toString(16).padStart(8, '0');
      fingerprint = {
        fontHash: fh,
        fontHashHex: hex,
        tablesHash: fh,
        tablesHashHex: hex,
        headCheckSumAdjustment: 0,
        digest: `fnv:${hex}:face:${faceIndex}`,
        byteLength: shaperInput.fontBytesLength || 0,
        faceIndex,
        unitsPerEm: shaperInput.face.unitsPerEm || 0,
        familyName: spec.fontFamily || spec.fontKey || null,
        hasLiga: Boolean(spec.hasLiga),
      };
    } else {
      this._stats.bindRejects += 1;
      return rejectResult('FONT_BYTES_INVALID', 'bindFontFace requires fontBytes (SFNT) or a pre-opened shaper matching faceIndex');
    }

    if (spec.fontHash !== undefined && spec.fontHash !== null && !hashValuesEqual(spec.fontHash, fingerprint.fontHash)) {
      this._stats.bindRejects += 1;
      return rejectResult(REJECT_REASONS.FONT_HASH_MISMATCH, `expected fontHash ${String(spec.fontHash)} does not match font bytes FNV-1a32 ${fingerprint.fontHash}`, { fontHash: spec.fontHash }, { fontHash: fingerprint.fontHash });
    }

    const badCallerDigest = this._validateCallerDigests(spec, fingerprint.digest);
    if (badCallerDigest) {
      this._stats.bindRejects += 1;
      return badCallerDigest;
    }

    if (metricAlgoVersion !== this.metricAlgoVersion) {
      this._stats.bindRejects += 1;
      return rejectResult(REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH, `binding metricAlgoVersion "${metricAlgoVersion}" != authority metricAlgoVersion "${this.metricAlgoVersion}"`, { metricAlgoVersion: this.metricAlgoVersion }, { metricAlgoVersion });
    }

    if (spec.advanceCache !== undefined && spec.advanceCache !== null) {
      const probeFace = spec.advanceCache.fontHash;
      if (probeFace !== undefined && probeFace !== null && !hashValuesEqual(probeFace, fingerprint.fontHash)) {
        this._stats.bindRejects += 1;
        return rejectResult(REJECT_REASONS.FONT_HASH_MISMATCH, 'prebuilt advanceCache fontHash does not match target font face fontHash', { fontHash: fingerprint.fontHash }, { fontHash: probeFace });
      }
      const bytesForVerification = fontBytesCopy
        || (shaperInput && shaperInput.face && shaperInput.face.fontHash === fingerprint.fontHash && Array.isArray(shaperInput._fontBytesBacking)
          ? shaperInput._fontBytesBacking
          : null);
      const boundViaCache = this.registerSnapshot(spec.advanceCache, {
        kind: 'advance-cache',
        advanceCache: spec.advanceCache,
        fontHash: spec.fontHash !== undefined ? spec.fontHash : undefined,
        fontBytes: bytesForVerification || undefined,
        fontSizePx,
        letterSpacingPx,
        fontKerning,
        metricAlgoVersion,
        faceIndex,
        fontKeyId: spec.fontKeyId,
        fontKey: spec.fontKey,
        glyphProvider: spec.glyphProvider || spec.glyphTable || spec.atlas,
        contextStable: spec.contextStable !== undefined ? spec.contextStable : spec.advanceCache.contextStable,
        makeActive: spec.makeActive !== false,
      });
      if (!boundViaCache.ok) {
        this._stats.bindRejects += 1;
        return boundViaCache;
      }
      return boundViaCache;
    }

    const dedicatedShaper = shaperInput && (!shaperInput.face || shaperInput.face.faceIndex === faceIndex) ? shaperInput : null;
    let openMeta = null;
    let primaryShaper;
    try {
      primaryShaper = this._ensurePrimaryShaper({ fontBytes: fontBytesCopy, faceIndex, fontSizePx, dedicatedShaper, shaperInput });
    } catch (err) {
      this._stats.bindRejects += 1;
      return rejectResult('FONT_FACE_OPEN_FAILED', err && err.message ? err.message : String(err), { faceIndex, fontSizePx });
    }
    if (!primaryShaper) {
      this._stats.bindRejects += 1;
      return rejectResult('FONT_NOT_BOUND', 'No FontShaper instance available: supply shaper, wasmModule, wasmBytes or shaperFactory');
    }
    try {
      if (primaryShaper.face
        && primaryShaper.face.fontHash === fingerprint.fontHash
        && primaryShaper.face.faceIndex === faceIndex
        && primaryShaper.face.fontSizePx === fontSizePx) {
        openMeta = primaryShaper.face;
      } else if (fontBytesCopy) {
        openMeta = primaryShaper.openFont(fontBytesCopy, { faceIndex, fontSizePx });
      } else if (primaryShaper.face && primaryShaper.face.faceIndex === faceIndex) {
        openMeta = primaryShaper.face;
      } else {
        throw new Error('shaper has a different face open and no fontBytes were supplied');
      }
    } catch (err) {
      this._stats.bindRejects += 1;
      return rejectResult('FONT_FACE_OPEN_FAILED', err && err.message ? err.message : String(err), { faceIndex, fontSizePx });
    }

    if ((openMeta.fontHash >>> 0) !== fingerprint.fontHash) {
      this._stats.bindRejects += 1;
      return rejectResult(REJECT_REASONS.FONT_HASH_MISMATCH, `FontShaper reported fontHash ${openMeta.fontHash} != fontBytes FNV-1a32 ${fingerprint.fontHash}`, { fontHash: fingerprint.fontHash }, { fontHash: openMeta.fontHash >>> 0 });
    }

    const faceKey = `${fingerprint.fontHash}|face:${faceIndex}`;
    const prevFace = this._faces.get(faceKey) || null;
    const prevFaceWasDifferentFont = !prevFace
      && ((this._activeFace && this._activeFace.fontHash !== fingerprint.fontHash)
        || Array.from(this._faces.values()).some((f) => f.fontHash !== fingerprint.fontHash));

    const fontKeyId = this._allocateFontKeyId(spec.fontKeyId !== undefined ? spec.fontKeyId : (prevFace ? prevFace.fontKeyId : undefined), faceKey);
    const fontKey = this._allocateFontKey(
      spec.fontKey !== undefined ? spec.fontKey : (spec.fontFamily !== undefined ? spec.fontFamily : (prevFace && prevFace.fontKey)),
      fingerprint.familyName,
      prevFace ? prevFace.fontKey : `font-${fingerprint.fontHash.toString(16)}`,
    );

    const faceFontWeight = resolveFaceWeight(
      { fingerprint },
      spec.fontWeight !== undefined ? spec.fontWeight : (prevFace ? prevFace.fontWeight : undefined),
    );
    const faceFontStyle = spec.fontStyle !== undefined && spec.fontStyle !== null && String(spec.fontStyle).trim() !== ''
      ? normalizeRequestedStyle(spec.fontStyle)
      : (prevFace && prevFace.fontStyle ? prevFace.fontStyle : resolveFaceStyle({ fingerprint }));

    const hasLigaInfo = mergeHasLigaResolution(
      spec.hasLiga !== undefined ? spec.hasLiga : (prevFace ? prevFace.hasLiga : undefined),
      fontBytesCopy || (prevFace && prevFace.fontBytes),
      faceIndex,
      prevFace ? (prevFace.hasLigaKnown ? prevFace.hasLiga : undefined) : undefined,
    );

    const probeStrings = Array.isArray(spec.probeStrings) && spec.probeStrings.length > 0 ? spec.probeStrings : DEFAULT_PROBE_STRINGS;
    const probes = probeStrings.map((probeString) => ({
      probeString: String(probeString),
      advance: primaryShaper.getAdvance(String(probeString).codePointAt(0)),
    }));
    const fontProfileHash = computeFontProfileHash(probes);

    const faceEntry = {
      faceKey,
      sourceKind: 'rust-font-shaper',
      fontBytes: fontBytesCopy || (prevFace ? prevFace.fontBytes : null),
      fontBytesLength: fingerprint.byteLength || (prevFace ? prevFace.fontBytesLength : 0),
      fingerprint,
      fontFaceDigest: fingerprint.digest,
      fontHash: fingerprint.fontHash,
      faceIndex,
      fontKey,
      fontKeyId,
      fontWeight: faceFontWeight,
      fontStyle: faceFontStyle,
      fontFamily: spec.fontFamily || (prevFace && prevFace.fontFamily) || fingerprint.familyName || fontKey,
      unitsPerEm: openMeta.unitsPerEm || fingerprint.unitsPerEm || 1000,
      ascenderPx: openMeta.ascenderPx,
      descenderPx: openMeta.descenderPx,
      lineHeightPx: openMeta.lineHeightPx,
      normalLineHeightPx: openMeta.lineHeightPx,
      fontSizePx,
      retired: false,
      fontMetrics: {
        ascent: Math.fround(openMeta.ascenderPx),
        descent: Math.fround(Math.abs(openMeta.descenderPx)),
        strutAscent: Math.fround(openMeta.ascenderPx),
        normalLineHeight: Math.fround(openMeta.lineHeightPx),
        lineAscent: Math.fround(openMeta.ascenderPx),
        lineBoxHeight: Math.fround(openMeta.lineHeightPx),
        xHeight: Math.fround(openMeta.ascenderPx * 0.5),
      },
      fontProfileHash,
      referenceProbes: probes,
      hasLiga: hasLigaInfo.hasLiga,
      hasLigaKnown: hasLigaInfo.hasLigaKnown,
      dedicatedShaper: primaryShaper,
      shaper: dedicatedShaper || this._sharedShaper || (prevFace ? prevFace.shaper : null),
      wasmModule: spec.wasmModule instanceof WebAssembly.Module ? spec.wasmModule : this._wasmModule,
      shaperFactory: typeof spec.shaperFactory === 'function' ? spec.shaperFactory : this._shaperFactory,
      sizeShapers: prevFace ? new Map(prevFace.sizeShapers) : new Map(),
      generation: this._generation,
    };
    faceEntry.sizeShapers.set(fontSizePx, primaryShaper);

    const generationBefore = this._generation;
    if (prevFaceWasDifferentFont) {
      this._bumpGeneration('font-bytes-or-hash-changed', { retireAll: true, allowFaceRestore: false });
    }

    this._faces.set(faceKey, faceEntry);
    this._facesByFontKeyId.set(fontKeyId, faceEntry);
    indexFaceAliases(this._facesByKey, faceEntry, fontKey, faceEntry.fontFamily);
    if (prevFaceWasDifferentFont) {
      for (const other of this._faces.values()) {
        if (other.faceKey !== faceKey) {
          other.retired = true;
          if (this._facesByFontKeyId.get(other.fontKeyId) === other) {
            if (other.fontKeyId === fontKeyId) this._facesByFontKeyId.set(fontKeyId, faceEntry);
            else this._facesByFontKeyId.delete(other.fontKeyId);
          }
        }
      }
    }
    this._activeFace = faceEntry;

    if (fontBytesCopy) {
      for (const other of this._faces.values()) {
        if (other !== faceEntry && other.fontHash === faceEntry.fontHash && other.faceIndex === faceIndex && !other.fontBytes) {
          other.fontBytes = fontBytesCopy;
        }
      }
    }

    const bindingResult = this._createBindingForFace(faceEntry, {
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      metricAlgoVersion,
      fontWeight: faceFontWeight,
      fontStyle: faceFontStyle,
      lineHeight: spec.lineHeight,
      glyphProvider: spec.glyphProvider || spec.glyphTable || spec.atlas || null,
      makeActive: spec.makeActive !== false,
    });

    this._autoRestoreFaceOnGenerationChange = true;

    return {
      ok: true,
      bound: true,
      rejected: false,
      authorityId: bindingResult.authorityId,
      fontHash: faceEntry.fontHash,
      fontHashHex: fingerprint.fontHashHex,
      fontFingerprint: fingerprint.digest,
      faceIndex,
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      fontWeight: faceFontWeight,
      fontStyle: faceFontStyle,
      metricAlgoVersion,
      fontKey: faceEntry.fontKey,
      fontKeyId: faceEntry.fontKeyId,
      generation: this._generation,
      fontGeneration: this._generation,
      metricsRev: this._controller.metricsRev,
      fontProfileHash: faceEntry.fontProfileHash,
      advanceCache: bindingResult.advanceCache,
      advanceProvider: bindingResult.provider,
      binding: bindingResult,
      face: faceEntry,
      generationBumped: this._generation !== generationBefore,
    };
  }

  _ensurePrimaryShaper({ fontBytes, faceIndex, fontSizePx, dedicatedShaper, shaperInput }) {
    if (dedicatedShaper) {
      if (fontBytes) {
        if (!dedicatedShaper.face
          || dedicatedShaper.face.faceIndex !== faceIndex
          || dedicatedShaper.face.fontSizePx !== fontSizePx
          || dedicatedShaper.face.fontHash !== fnv1a32(fontBytes)) {
          dedicatedShaper.openFont(fontBytes, { faceIndex, fontSizePx });
        }
      }
      return dedicatedShaper;
    }
    if (this._shaperFactory) {
      const s = this._shaperFactory();
      if (fontBytes && s) s.openFont(fontBytes, { faceIndex, fontSizePx });
      return s;
    }
    if (this._wasmModule) {
      const s = new FontShaper(new WebAssembly.Instance(this._wasmModule, {}).exports);
      if (fontBytes) s.openFont(fontBytes, { faceIndex, fontSizePx });
      return s;
    }
    if (shaperInput) {
      if (fontBytes) shaperInput.openFont(fontBytes, { faceIndex, fontSizePx });
      return shaperInput;
    }
    if (this._sharedShaper) {
      if (fontBytes) this._sharedShaper.openFont(fontBytes, { faceIndex, fontSizePx });
      return this._sharedShaper;
    }
    return null;
  }

  _createBindingForFace(faceEntry, spec) {
    const authorityId = Object.freeze({
      sourceKind: 'rust-font-shaper',
      fontHash: faceEntry.fontHash,
      faceIndex: faceEntry.faceIndex,
      metricAlgoVersion: spec.metricAlgoVersion,
      fontSizePx: spec.fontSizePx,
      letterSpacingPx: spec.letterSpacingPx,
      fontKerning: spec.fontKerning,
    });

    const bindingKey = `face|${faceEntry.faceKey}|${spec.metricAlgoVersion}|${spec.fontSizePx}|${spec.letterSpacingPx}|${spec.fontKerning}|fk:${faceEntry.fontKeyId}|mr:${this._controller.metricsRev}|gen:${this._generation}`;
    const existing = this._bindings.get(bindingKey);
    if (existing && !existing.retired) {
      if (spec.makeActive !== false) this._activeBinding = existing;
      return existing;
    }
    if (existing && existing.retired) this._removeBindingFromIndexes(existing);

    const self = this;
    const bindingRef = {
      bindingKey,
      authorityId,
      sourceKind: 'rust-font-shaper',
      face: faceEntry,
      fontKey: faceEntry.fontKey,
      fontKeyId: faceEntry.fontKeyId,
      fontHash: faceEntry.fontHash,
      faceIndex: faceEntry.faceIndex,
      fontSizePx: spec.fontSizePx,
      letterSpacingPx: spec.letterSpacingPx,
      fontKerning: spec.fontKerning,
      fontWeight: spec.fontWeight !== undefined ? spec.fontWeight : (faceEntry.fontWeight !== undefined ? faceEntry.fontWeight : resolveFaceWeight(faceEntry)),
      fontStyle: spec.fontStyle !== undefined ? spec.fontStyle : (faceEntry.fontStyle || resolveFaceStyle(faceEntry)),
      metricAlgoVersion: spec.metricAlgoVersion,
      fontProfileHash: faceEntry.fontProfileHash,
      environmentTag: self.options.environmentTag || '',
      lineHeight: spec.lineHeight !== undefined ? spec.lineHeight : faceEntry.fontMetrics.normalLineHeight,
      fontMetrics: {
        ...faceEntry.fontMetrics,
        lineBoxHeight: spec.lineHeight !== undefined ? Math.fround(spec.lineHeight) : faceEntry.fontMetrics.normalLineHeight,
      },
      unitsPerEm: faceEntry.unitsPerEm,
      hasLiga: faceEntry.hasLiga,
      hasLigaKnown: faceEntry.hasLigaKnown,
      supportsKernDisable: true,
      supportsFontHashOverride: false,
      epoch: self._generation,
      generation: self._generation,
      metricsRevAtBind: self._controller.metricsRev,
      advancesIncludeLetterSpacing: false,
      hasKerning: kerningEnabledFromMode(spec.fontKerning),
      contextStable: true,
      glyphSource: spec.glyphProvider || null,
      defaultMissingGlyphPolicy: spec.missingGlyphPolicy || 'glyph0',
      retired: false,
      stats: { baseAdvanceComputes: 0, kernComputes: 0 },
      advanceCache: null,
      advanceProvider: null,
    };

    const baseCompute = (cp) => {
      if (bindingRef.retired) return undefined;
      const shaper = self._ensureFaceOpened(faceEntry, spec.fontSizePx);
      bindingRef.stats.baseAdvanceComputes += 1;
      const v = shaper.getAdvance(cp);
      if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
      return Math.fround(v);
    };
    const kernCompute = (left, right) => {
      if (bindingRef.retired || !kerningEnabledFromMode(spec.fontKerning)) return 0;
      const shaper = self._ensureFaceOpened(faceEntry, spec.fontSizePx);
      bindingRef.stats.kernComputes += 1;
      const v = shaper.getKerning(left, right);
      return Number.isFinite(v) ? Math.fround(v) : 0;
    };

    const cache = createAdvanceCache({
      fontKeyId: bindingRef.fontKeyId,
      generation: makeGenerationView(self),
      advanceResolver: (_fk, cp) => baseCompute(cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (_fk, l, r) => kernCompute(l, r),
      charCapacity: self.options.charCapacity,
      kerningCapacity: self.options.kerningCapacity,
      runCapacity: self.options.runCapacity,
    });

    bindingRef.advanceCache = cache;
    bindingRef.getBaseAdvance = (cp) => {
      if (bindingRef.retired) return undefined;
      const c = normalizeCodePoint(cp);
      if (c < 0) return undefined;
      self._syncControllerState();
      if (bindingRef.retired) return undefined;
      return cache.resolveBaseAdvance(bindingRef.fontKeyId, c);
    };
    bindingRef.getKern = (l, r) => {
      if (bindingRef.retired) return 0;
      const left = normalizeCodePoint(l);
      const right = normalizeCodePoint(r);
      if (left < 0 || right < 0 || !kerningEnabledFromMode(bindingRef.fontKerning)) return 0;
      self._syncControllerState();
      if (bindingRef.retired) return 0;
      return cache.getKerning(bindingRef.fontKeyId, left, right);
    };

    const provider = self._buildAdvanceProviderForBinding(bindingRef);
    bindingRef.provider = provider;
    bindingRef.advanceProvider = provider;
    bindingRef.advanceResolver = provider;
    bindingRef.letterSpacing = bindingRef.letterSpacingPx;

    this._bindings.set(bindingKey, bindingRef);
    if (!this._bindingsByFontKeyId.has(bindingRef.fontKeyId)) this._bindingsByFontKeyId.set(bindingRef.fontKeyId, []);
    this._bindingsByFontKeyId.get(bindingRef.fontKeyId).push(bindingRef);

    if (spec.makeActive !== false || !this._activeBinding || this._activeBinding.retired) this._activeBinding = bindingRef;
    return bindingRef;
  }

  _buildAdvanceProviderForBinding(binding) {
    const authority = this;
    const getKerning = function getKerning(a, b, c) {
      if (c !== undefined) return binding.getKern(b, c);
      return binding.getKern(a, b);
    };
    const perCharAdvanceResolver = function perCharAdvanceResolver(fontKeyId, codePoint, prevCodePoint) {
      const cp = normalizeCodePoint(codePoint);
      if (cp < 0) return undefined;
      const base = binding.getBaseAdvance(cp);
      if (typeof base !== 'number' || !Number.isFinite(base)) return undefined;
      if (prevCodePoint !== undefined && prevCodePoint !== null && prevCodePoint >= 0) {
        return Math.fround(base + binding.getKern(prevCodePoint, cp));
      }
      return base;
    };

    const advancesRef = {
      authorityId: binding.authorityId,
      sourceKind: binding.sourceKind,
      fontKeyId: binding.fontKeyId,
      fontHash: binding.fontHash,
      faceIndex: binding.faceIndex,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      letterSpacing: binding.letterSpacingPx,
      fontKerning: binding.fontKerning,
      metricAlgoVersion: binding.metricAlgoVersion,
      fontProfileHash: binding.fontProfileHash,
      get metricsRev() { return authority._controller.metricsRev; },
      get epoch() { return authority._generation; },
      get fontGeneration() { return authority._generation; },
      get generation() { return authority._generation; },
      advanceResolverArg: 'fontKeyId_cp',
      advancesIncludeLetterSpacing: false,
      usesStaticPrebaked: binding.sourceKind !== 'rust-font-shaper',
      isRuntimeCharCache: true,
      get hasKerning() { return !binding.retired && kerningEnabledFromMode(binding.fontKerning); },
      resolveBaseAdvance: (fk, cp) => binding.getBaseAdvance(cp !== undefined ? cp : fk),
      getCharAdvance: (fk, cp) => binding.getBaseAdvance(cp !== undefined ? cp : fk),
      getAdvance: function getAdvance(a, b) {
        return binding.getBaseAdvance(b !== undefined ? b : a);
      },
      getKerning,
      getKerningForFont: (_fk, left, right) => binding.getKern(left, right),
      kerningResolver: (_fk, left, right) => binding.getKern(left, right),
      advanceCache: binding.advanceCache,
    };

    const callable = function authorityAdvanceProvider(arg1, arg2, arg3) {
      if (typeof arg1 === 'number' && typeof arg2 === 'number' && Number.isInteger(arg2) && arg2 >= 0) {
        return perCharAdvanceResolver(arg1, arg2, arg3);
      }
      const text = arg1 == null ? '' : String(arg1);
      return authority.penRun(text, { fontKeyId: binding.fontKeyId }).width;
    };
    Object.defineProperties(callable, {
      advanceResolverArg: { value: 'fontKeyId_cp', enumerable: true },
      advancesIncludeLetterSpacing: { value: false, enumerable: true },
      hasKerning: { get: () => advancesRef.hasKerning, enumerable: true },
      usesStaticPrebaked: { get: () => advancesRef.usesStaticPrebaked, enumerable: true },
      isRuntimeCharCache: { value: true, enumerable: true },
      authorityId: { value: binding.authorityId, enumerable: true },
      fontKeyId: { value: binding.fontKeyId, enumerable: true },
      epoch: { get: () => authority._generation, enumerable: true },
      fontGeneration: { get: () => authority._generation, enumerable: true },
      metricsRev: { get: () => authority._controller.metricsRev, enumerable: true },
      fontProfileHash: { get: () => binding.fontProfileHash, enumerable: true },
    });
    callable.resolveBaseAdvance = (fk, cp) => binding.getBaseAdvance(cp !== undefined ? cp : fk);
    callable.getCharAdvance = callable.resolveBaseAdvance;
    callable.getAdvance = (a, b) => binding.getBaseAdvance(b !== undefined ? b : a);
    callable.getKerning = getKerning;
    callable.kerningResolver = (_fk, left, right) => binding.getKern(left, right);
    callable.perCharAdvanceResolver = perCharAdvanceResolver;
    callable.advanceOf = (fk, cp, prevCp) => perCharAdvanceResolver(fk, cp, prevCp);
    callable.advancesRef = advancesRef;
    callable.penRunSpec = () => authority.toPenRunSpec('', { binding });
    callable.toPenRunSpec = (text, extra = {}) => authority.toPenRunSpec(text, { ...extra, binding });
    callable.toAdvanceResolver = () => ({
      advancesRef,
      advanceResolver: (_fk, cp) => binding.getBaseAdvance(cp),
      advanceResolverArg: 'fontKeyId_cp',
      advanceProvider: advancesRef,
      kerningResolver: (_fk, left, right) => binding.getKern(left, right),
      getKerning,
      hasKerning: advancesRef.hasKerning,
      fontKeyId: binding.fontKeyId,
    });
    callable.createAdvanceCache = (opts = {}) => createAdvanceCache({
      fontKeyId: binding.fontKeyId,
      generation: makeGenerationView(authority),
      advanceResolver: (_fk, cp) => binding.getBaseAdvance(cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (_fk, l, r) => binding.getKern(l, r),
      ...opts,
    });
    callable.getAdvanceCache = () => binding.advanceCache;
    return callable;
  }

  _validatePrebuiltCachePayload(cache, expectedCtx) {
    const builtinHash = cache && (cache.boundFontHash !== undefined ? cache.boundFontHash : cache.fontHash);
    const metaHash = cache && cache.authorityId && cache.authorityId.fontHash;
    const effectiveBuiltin = builtinHash !== undefined && builtinHash !== null ? builtinHash : metaHash;

    if (expectedCtx.staticTableOnly !== true) {
      if (effectiveBuiltin === undefined || effectiveBuiltin === null) {
        return rejectResult(
          REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED,
          'prebuilt AdvanceCache carries no built-in fontHash provenance; prebuilt AdvanceCache without intrinsic fontHash is rejected by contract',
          { fontHash: expectedCtx.fontHash },
          { fontHash: null },
        );
      }
      if (expectedCtx.fontHash !== undefined && expectedCtx.fontHash !== null && !hashValuesEqual(effectiveBuiltin, expectedCtx.fontHash)) {
        return rejectResult(REJECT_REASONS.FONT_HASH_MISMATCH, 'prebuilt AdvanceCache built-in fontHash differs from target context fontHash', { fontHash: expectedCtx.fontHash }, { fontHash: effectiveBuiltin });
      }
      if (expectedCtx.expectedOptionFontHash !== undefined && expectedCtx.expectedOptionFontHash !== null && !hashValuesEqual(effectiveBuiltin, expectedCtx.expectedOptionFontHash)) {
        return rejectResult(REJECT_REASONS.FONT_HASH_MISMATCH, 'prebuilt AdvanceCache built-in fontHash differs from expected fontHash option', { fontHash: expectedCtx.expectedOptionFontHash }, { fontHash: effectiveBuiltin });
      }
      if (cache.faceIndex !== undefined && cache.faceIndex !== null && Number(cache.faceIndex) !== Number(expectedCtx.faceIndex)) {
        return rejectResult(REJECT_REASONS.FACE_INDEX_MISMATCH, 'prebuilt AdvanceCache faceIndex differs from target faceIndex', { faceIndex: expectedCtx.faceIndex }, { faceIndex: cache.faceIndex });
      }
      if (cache.fontSizePx !== undefined && cache.fontSizePx !== null && Math.abs(Number(cache.fontSizePx) - Number(expectedCtx.fontSizePx)) > 1e-4) {
        return rejectResult(REJECT_REASONS.FONT_SIZE_MISMATCH, 'prebuilt AdvanceCache fontSizePx differs from target fontSizePx', { fontSizePx: expectedCtx.fontSizePx }, { fontSizePx: cache.fontSizePx });
      }

      // A bare fontHash label on a mutable cache object is not self-proving: require fontBytes or a live
      // FontShaper face already verified against expectedCtx.fontHash so prewarmed entries can be checked.
      const oracleShaper = expectedCtx.oracleShaper || this._openVerificationShaper(expectedCtx.fontBytes, Number(expectedCtx.faceIndex || 0), Number(expectedCtx.fontSizePx || 16));
      if (!oracleShaper || typeof oracleShaper.getAdvance !== 'function') {
        return rejectResult(
          REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED,
          'prebuilt AdvanceCache requires fontBytes (or a verified live FontShaper face) so its prewarmed advances can be independently verified before binding',
          { fontHash: expectedCtx.fontHash },
          { oracleAvailable: false },
        );
      }

      const charMap = cache._charOuter instanceof Map ? cache._charOuter : null;
      if (charMap) {
        for (const [, inner] of charMap) {
          if (!inner || typeof inner.forEach !== 'function') continue;
          let mismatchCp = -1;
          inner.forEach((entry, cp) => {
            if (mismatchCp !== -1) return;
            const val = entry && typeof entry === 'object' ? entry.value : entry;
            const expectedAdv = oracleShaper.getAdvance(cp);
            if (typeof val === 'number' && Number.isFinite(expectedAdv) && Math.abs(val - expectedAdv) > 1e-3) {
              mismatchCp = cp;
            }
          });
          if (mismatchCp !== -1) {
            return rejectResult(
              REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED,
              `prebuilt AdvanceCache prewarmed value for codePoint ${mismatchCp} disagrees with target font FontShaper`,
              { fontHash: expectedCtx.fontHash, codePoint: mismatchCp },
              { prewarmedCodePoint: mismatchCp },
            );
          }
        }
      }

      const fk = cache.defaultFontKeyId !== undefined ? cache.defaultFontKeyId : expectedCtx.fontKeyId;
      for (const cp of CACHE_VERIFICATION_PROBES) {
        let actual;
        try {
          actual = typeof cache.resolveBaseAdvance === 'function' ? cache.resolveBaseAdvance(fk, cp) : cache.getCharAdvance(fk, cp);
        } catch {
          actual = undefined;
        }
        if (actual === undefined || actual === null) {
          return rejectResult(REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED, `prebuilt AdvanceCache cannot resolve probe codePoint ${cp}`, { codePoint: cp }, { advance: null });
        }
        const expectedAdv = oracleShaper.getAdvance(cp);
        if (typeof actual !== 'number' || !Number.isFinite(actual) || Math.abs(actual - expectedAdv) > 1e-3) {
          return rejectResult(
            REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED,
            `prebuilt AdvanceCache advance for codePoint ${cp} (${actual}) differs from target font FontShaper (${expectedAdv})`,
            { advance: expectedAdv, codePoint: cp },
            { advance: actual, codePoint: cp },
          );
        }
      }

      // Kern sampling: record discrepancies as diagnostics, never trust external kern after binding.
      // Bound bindings always compute kern from the authority's FontShaper oracle.
      const warnings = [];
      if (cache.hasKerning && typeof cache.getKerning === 'function' && expectedCtx.fontKerning !== 'none') {
        for (const [l, r] of CACHE_KERN_VERIFICATION_PAIRS) {
          let externalKern;
          try {
            externalKern = cache.getKerning(fk, l, r);
          } catch {
            externalKern = undefined;
          }
          const oracleKern = oracleShaper.getKerning(l, r);
          if (typeof externalKern !== 'number' || !Number.isFinite(externalKern) || Math.abs(externalKern - oracleKern) > 1e-4) {
            warnings.push({
              type: 'external-kern-mismatch-ignored',
              code: 'EXTERNAL_KERN_MISMATCH_IGNORED',
              leftCp: l,
              rightCp: r,
              externalKernPx: externalKern,
              authorityKernPx: oracleKern,
            });
          }
        }
      }
      return { ok: true, warnings };
    }

    return { ok: true, warnings: [] };
  }

  registerSnapshot(snapshotInput, options = {}) {
    this._stats.registerSnapshotCalls += 1;
    let wrapperMeta = {};
    let payload = snapshotInput;

    if (snapshotInput && typeof snapshotInput === 'object' && !isByteSource(snapshotInput) && !Array.isArray(snapshotInput)) {
      const looksLikeWrapper = (
        snapshotInput.bytes !== undefined
        || snapshotInput.buffer !== undefined
        || snapshotInput.snapshot !== undefined
        || snapshotInput.data !== undefined
        || snapshotInput.table !== undefined
        || (snapshotInput.kind && (snapshotInput.kind === 'advance-cache' || snapshotInput.kind === 'rfa1' || snapshotInput.kind === 'fbm1') && snapshotInput.cache)
      );
      if (looksLikeWrapper) {
        wrapperMeta = snapshotInput;
        payload = snapshotInput.bytes ?? snapshotInput.snapshot ?? snapshotInput.buffer ?? snapshotInput.table ?? snapshotInput.data ?? snapshotInput.cache;
      } else if (typeof snapshotInput.getCharAdvance === 'function' || typeof snapshotInput.resolveBaseAdvance === 'function') {
        options = { kind: options.kind || 'advance-cache', ...options };
      }
    }
    if (payload && typeof payload === 'object' && payload.cache && (typeof payload.cache.getCharAdvance === 'function' || typeof payload.cache.resolveBaseAdvance === 'function')) {
      payload = payload.cache;
      options = { kind: 'advance-cache', ...options };
    }

    const mergedOpts = { ...wrapperMeta, ...options };
    delete mergedOpts.bytes;
    delete mergedOpts.snapshot;
    delete mergedOpts.buffer;
    delete mergedOpts.table;
    delete mergedOpts.data;
    delete mergedOpts.cache;

    const detachedFontBytes = mergedOpts.fontBytes || mergedOpts.sfntBytes || null;
    if (detachedFontBytes && isDetachedByteSource(detachedFontBytes)) {
      this._stats.snapshotRejects += 1;
      return rejectResult('FONT_BYTES_INVALID', 'fontBytes must not be a detached ArrayBuffer');
    }

    const hintKind = normKindHint(mergedOpts, payload);
    const norm = normalizeSnapshot(payload, hintKind);
    if (!norm.ok) {
      this._stats.snapshotRejects += 1;
      return rejectResult(norm.reasonCode || REJECT_REASONS.SNAPSHOT_INVALID, norm.message);
    }

    const isCacheKind = norm.kind === 'advance-cache';
    const isStaticTableKind = norm.kind === 'advance-table';
    const facts = norm.descriptorFacts;
    const normSourceKind = norm.kind === 'rfa1-snapshot' ? 'rfa1-snapshot' : (norm.kind === 'fbm1-snapshot' ? 'fbm1-snapshot' : 'advance-cache');

    const rejectFail = (reasonCode, message, expected, actual, extra = {}) => {
      this._stats.snapshotRejects += 1;
      return rejectResult(reasonCode, message, expected, actual, { sourceKind: normSourceKind, ...extra });
    };

    const fontBytesOpt = mergedOpts.fontBytes || mergedOpts.sfntBytes || null;
    const fontBytesCopy = fontBytesOpt && isByteSource(fontBytesOpt) ? toU8Copy(fontBytesOpt) : null;

    const boundFace = this._activeFace || null;
    const boundFontHash = boundFace ? boundFace.fontHash : undefined;
    const boundFaceIndex = boundFace ? boundFace.faceIndex : undefined;

    const optFontHash = mergedOpts.fontHash !== undefined && mergedOpts.fontHash !== null ? mergedOpts.fontHash : null;
    const snapFontHash = facts.fontHash !== undefined && facts.fontHash !== null ? facts.fontHash : null;
    const bytesFontHash = fontBytesCopy ? fnv1a32(fontBytesCopy) : null;

    let effectiveFontHash;
    if (boundFontHash !== undefined) {
      if (optFontHash !== null && !hashValuesEqual(optFontHash, boundFontHash)) {
        return rejectFail(REJECT_REASONS.FONT_HASH_MISMATCH, `options.fontHash (${String(optFontHash)}) cannot replace already-bound active face fontHash (${boundFontHash})`, { fontHash: boundFontHash }, { fontHash: optFontHash });
      }
      if (bytesFontHash !== null && !hashValuesEqual(bytesFontHash, boundFontHash)) {
        return rejectFail(REJECT_REASONS.FONT_HASH_MISMATCH, `supplied fontBytes FNV-1a32 (${bytesFontHash}) does not match active face fontHash (${boundFontHash})`, { fontHash: boundFontHash }, { fontHash: bytesFontHash });
      }
      if (snapFontHash !== null && !hashValuesEqual(snapFontHash, boundFontHash)) {
        return rejectFail(REJECT_REASONS.FONT_HASH_MISMATCH, `snapshot fontHash (${String(snapFontHash)}) does not match active bound fontHash (${boundFontHash})`, { fontHash: boundFontHash }, { fontHash: snapFontHash });
      }
      effectiveFontHash = boundFontHash;
    } else {
      if (bytesFontHash !== null) {
        if (optFontHash !== null && !hashValuesEqual(optFontHash, bytesFontHash)) {
          return rejectFail(REJECT_REASONS.FONT_HASH_MISMATCH, `expected fontHash (${String(optFontHash)}) does not match fontBytes FNV-1a32 (${bytesFontHash})`, { fontHash: bytesFontHash }, { fontHash: optFontHash });
        }
        if (snapFontHash !== null && !hashValuesEqual(snapFontHash, bytesFontHash)) {
          return rejectFail(REJECT_REASONS.FONT_HASH_MISMATCH, `snapshot fontHash (${String(snapFontHash)}) does not match fontBytes FNV-1a32 (${bytesFontHash})`, { fontHash: bytesFontHash }, { fontHash: snapFontHash });
        }
        effectiveFontHash = bytesFontHash;
      } else if (snapFontHash !== null) {
        if (optFontHash !== null && !hashValuesEqual(optFontHash, snapFontHash)) {
          return rejectFail(REJECT_REASONS.FONT_HASH_MISMATCH, `expected fontHash (${String(optFontHash)}) does not match snapshot fontHash (${String(snapFontHash)})`, { fontHash: snapFontHash }, { fontHash: optFontHash });
        }
        effectiveFontHash = snapFontHash;
      } else if (optFontHash !== null) {
        effectiveFontHash = optFontHash;
      } else {
        return rejectFail(REJECT_REASONS.FONT_HASH_MISSING, `${normSourceKind} carries no fontHash and no fontBytes/fontHash provenance was supplied`, { fontHash: 'provenance required' }, { fontHash: null });
      }
    }

    const metricAlgoVersion = mergedOpts.metricAlgoVersion !== undefined
      ? String(mergedOpts.metricAlgoVersion)
      : (normSourceKind === 'rfa1-snapshot'
        ? String(facts.metricAlgoVersion !== undefined ? facts.metricAlgoVersion : DEFAULT_METRIC_ALGO_VERSION)
        : String(facts.metricAlgoVersion !== undefined ? facts.metricAlgoVersion : this.metricAlgoVersion));

    const parsedOptFace = parseRequestFaceIndex(mergedOpts.faceIndex);
    if (!parsedOptFace.ok) {
      return rejectFail(REJECT_REASONS.FACE_INDEX_MISMATCH, `faceIndex must be a non-negative u32 integer, got ${mergedOpts.faceIndex}`, { faceIndex: 'u32' }, { faceIndex: mergedOpts.faceIndex });
    }
    const optFaceIdx = parsedOptFace.value;
    const snapParsed = parseRequestFaceIndex(facts.faceIndex);
    const snapFaceIdx = snapParsed.ok ? snapParsed.value : undefined;
    if (!snapParsed.ok) {
      return rejectFail(REJECT_REASONS.FACE_INDEX_MISMATCH, `snapshot faceIndex must be a non-negative u32 integer, got ${facts.faceIndex}`, { faceIndex: 'u32' }, { faceIndex: facts.faceIndex });
    }
    let faceIndex;
    if (boundFaceIndex !== undefined) {
      if (optFaceIdx !== undefined && optFaceIdx !== boundFaceIndex) {
        return rejectFail(REJECT_REASONS.FACE_INDEX_MISMATCH, `options.faceIndex ${optFaceIdx} != bound active faceIndex ${boundFaceIndex}`, { faceIndex: boundFaceIndex }, { faceIndex: optFaceIdx });
      }
      if (snapFaceIdx !== undefined && snapFaceIdx !== boundFaceIndex) {
        return rejectFail(REJECT_REASONS.FACE_INDEX_MISMATCH, `snapshot faceIndex ${snapFaceIdx} != bound active faceIndex ${boundFaceIndex}`, { faceIndex: boundFaceIndex }, { faceIndex: snapFaceIdx });
      }
      if (snapFaceIdx === undefined && boundFaceIndex !== 0 && optFaceIdx === undefined) {
        return rejectFail(REJECT_REASONS.FACE_INDEX_MISMATCH, `snapshot lacks faceIndex metadata; active faceIndex is ${boundFaceIndex} (pass explicit faceIndex matching the bound face)`, { faceIndex: boundFaceIndex }, { faceIndex: null });
      }
      faceIndex = boundFaceIndex;
    } else {
      if (optFaceIdx !== undefined && snapFaceIdx !== undefined && optFaceIdx !== snapFaceIdx) {
        return rejectFail(REJECT_REASONS.FACE_INDEX_MISMATCH, `options.faceIndex ${optFaceIdx} != snapshot faceIndex ${snapFaceIdx}`, { faceIndex: optFaceIdx }, { faceIndex: snapFaceIdx });
      }
      faceIndex = optFaceIdx !== undefined ? optFaceIdx : (snapFaceIdx !== undefined ? snapFaceIdx : 0);
    }

    let fontFaceDigest = null;
    if (fontBytesCopy) {
      try {
        const sfntFp = computeFontFingerprint(fontBytesCopy, faceIndex);
        fontFaceDigest = sfntFp.digest;
      } catch (err) {
        return rejectFail('FONT_BYTES_INVALID', err && err.message ? err.message : String(err));
      }
    }
    const callerFaceDigests = requestDigestsOf(mergedOpts);
    if (callerFaceDigests.length > 0) {
      let refDigest = null;
      if (boundFace && boundFace.faceIndex === faceIndex && boundFace.fontHash === (Number(effectiveFontHash) >>> 0)) {
        refDigest = boundFace.fontFaceDigest || (boundFace.fingerprint ? boundFace.fingerprint.digest : null);
      }
      if (!refDigest) refDigest = fontFaceDigest;
      if (!refDigest) {
        const matchedFace = this._findMatchingFace(effectiveFontHash, faceIndex);
        if (matchedFace) refDigest = matchedFace.fontFaceDigest || (matchedFace.fingerprint ? matchedFace.fingerprint.digest : null);
      }
      if (!refDigest) refDigest = `fnv:${Number(effectiveFontHash) >>> 0}:face:${faceIndex}`;
      const badCallerFaceDigest = callerFaceDigests.find((digest) => String(digest) !== String(refDigest));
      if (badCallerFaceDigest !== undefined) {
        return rejectFail(REJECT_REASONS.FONT_HASH_MISMATCH, 'supplied face-level SFNT fingerprint (fontFaceDigest/fontFingerprint) does not match bound face tables', { fontFingerprint: refDigest }, { fontFingerprint: badCallerFaceDigest });
      }
      if (!fontFaceDigest) fontFaceDigest = refDigest;
    }
    if (!fontFaceDigest && boundFace && boundFace.faceIndex === faceIndex && boundFace.fontHash === (Number(effectiveFontHash) >>> 0)) {
      fontFaceDigest = boundFace.fontFaceDigest || (boundFace.fingerprint ? boundFace.fingerprint.digest : null);
    }

    const fontSizePx = mergedOpts.fontSizePx !== undefined
      ? assertFontSizePx(mergedOpts.fontSizePx)
      : (mergedOpts.fontSize !== undefined
        ? assertFontSizePx(mergedOpts.fontSize)
        : (facts.fontSizePx !== undefined ? assertFontSizePx(facts.fontSizePx) : this.defaultFontSizePx));

    let letterSpacingPx = mergedOpts.letterSpacingPx !== undefined || mergedOpts.letterSpacing !== undefined
      ? letterSpacingInPx(resolveLetterSpacingRaw(mergedOpts, 0), fontSizePx)
      : (facts.letterSpacingPx !== undefined ? Number(facts.letterSpacingPx) : this.defaultLetterSpacingPx);

    const requestedFontKerning = mergedOpts.fontKerning !== undefined || mergedOpts.includeKerning !== undefined || mergedOpts.kerning !== undefined
      ? normalizeFontKerningInput(mergedOpts, this.defaultFontKerning)
      : null;
    const fontKerning = requestedFontKerning !== null ? requestedFontKerning : normalizeFontKerningMode(facts.fontKerning, undefined);

    if (metricAlgoVersion !== this.metricAlgoVersion) {
      return rejectFail(REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH, `snapshot metricAlgoVersion "${metricAlgoVersion}" != authority metricAlgoVersion "${this.metricAlgoVersion}"`, { metricAlgoVersion: this.metricAlgoVersion }, { metricAlgoVersion });
    }

    const allowLsOverride = mergedOpts.allowLetterSpacingOverride === true || mergedOpts.letterSpacingMode === 'runtime-step';
    if (normSourceKind === 'fbm1-snapshot') {
      const declaredLs = facts.declaredLetterSpacingPx !== undefined ? facts.declaredLetterSpacingPx : 0;
      const effectiveLs = mergedOpts.letterSpacingPx !== undefined || mergedOpts.letterSpacing !== undefined ? letterSpacingPx : declaredLs;
      if (!allowLsOverride && Math.abs(effectiveLs - declaredLs) > 1e-6) {
        return rejectFail(REJECT_REASONS.LETTER_SPACING_MISMATCH, `fbm1 letterSpacing basis (${declaredLs}px) != binding letterSpacingPx ${effectiveLs}px`, { letterSpacingPx: declaredLs }, { letterSpacingPx: effectiveLs });
      }
      letterSpacingPx = allowLsOverride ? effectiveLs : declaredLs;
    } else {
      const bakedLs = facts.letterSpacingPx !== undefined ? Number(facts.letterSpacingPx) : 0;
      const explicitLs = mergedOpts.letterSpacingPx !== undefined || mergedOpts.letterSpacing !== undefined ? letterSpacingPx : bakedLs;
      if (!allowLsOverride && Math.abs(explicitLs - bakedLs) > 1e-6) {
        return rejectFail(REJECT_REASONS.LETTER_SPACING_MISMATCH, `snapshot letterSpacingPx ${bakedLs} != binding letterSpacingPx ${explicitLs}`, { letterSpacingPx: bakedLs }, { letterSpacingPx: explicitLs });
      }
      letterSpacingPx = explicitLs;
    }

    if (facts.fontSizePx !== undefined && facts.fontSizePx !== null && Math.abs(Number(facts.fontSizePx) - fontSizePx) > 1e-4) {
      return rejectFail(REJECT_REASONS.FONT_SIZE_MISMATCH, `snapshot fontSizePx ${facts.fontSizePx} != binding fontSizePx ${fontSizePx}`, { fontSizePx }, { fontSizePx: facts.fontSizePx });
    }

    let prebuiltOracle = null;
    let cacheWarnings = [];
    if (isCacheKind || isStaticTableKind) {
      if (isCacheKind) {
        const matchedFaceForOracle = boundFace && boundFace.fontHash === (Number(effectiveFontHash) >>> 0) && boundFace.faceIndex === faceIndex
          ? boundFace
          : this._findMatchingFace(effectiveFontHash, faceIndex);
        const bytesForOracle = fontBytesCopy || (matchedFaceForOracle ? matchedFaceForOracle.fontBytes : null);
        prebuiltOracle = this._makeAuthoritativeFontShaperOracle(bytesForOracle, effectiveFontHash, faceIndex, fontSizePx);
        if (!prebuiltOracle) {
          return rejectFail(
            REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED,
            'prebuilt AdvanceCache binding contract requires fontBytes (or an already-bound matching live font face with fontBytes) so all advances and kerning come from an authoritative FontShaper; cache contents are never trusted as a dynamic metrics source',
            { fontBytes: 'required for authoritative FontShaper oracle' },
            { fontBytes: false },
          );
        }
      }
      const cacheCheck = this._validatePrebuiltCachePayload(payload, {
        fontHash: effectiveFontHash,
        faceIndex,
        fontSizePx,
        letterSpacingPx,
        fontKerning,
        metricAlgoVersion,
        fontBytes: fontBytesCopy || (prebuiltOracle && fontBytesCopy) || undefined,
        expectedOptionFontHash: optFontHash,
        fontKeyId: mergedOpts.fontKeyId,
        staticTableOnly: isStaticTableKind,
        // Pass the bound oracle shaper so validation and runtime use the exact same verified face/size.
        oracleShaper: prebuiltOracle ? prebuiltOracle.shaper : undefined,
      });
      if (!cacheCheck.ok) return { ...cacheCheck, sourceKind: normSourceKind };
      cacheWarnings = cacheCheck.warnings || [];
    }

    if (normSourceKind === 'fbm1-snapshot' && boundFontHash === undefined && snapFontHash === null) {
      const hasExplicitTrust = mergedOpts.allowUnverifiedFontHash === true;
      const profileEvidence = facts.fontProfileHash && mergedOpts.fontProfileHash && facts.fontProfileHash === mergedOpts.fontProfileHash;
      if (!hasExplicitTrust && !profileEvidence && !fontBytesCopy) {
        return rejectFail(REJECT_REASONS.FONT_HASH_MISSING, 'fbm1 snapshot lacks intrinsic fontHash provenance', { fontHash: 'fontBytes or metadata.fontHash required' }, { fontHash: null });
      }
    }

    if (this.requireFontKerningMatch) {
      const snapKern = normalizeFontKerningMode(facts.fontKerning, undefined);
      if (snapKern === 'none' && kerningEnabledFromMode(fontKerning)) {
        return rejectFail(REJECT_REASONS.FONT_KERNING_MISMATCH, `snapshot has no kern pairs (fontKerning 'none') and cannot serve fontKerning "${fontKerning}"`, { fontKerning: 'none' }, { fontKerning });
      }
    }

    const environmentTag = facts.environmentTag !== undefined && facts.environmentTag !== null && String(facts.environmentTag) !== ''
      ? String(facts.environmentTag)
      : (mergedOpts.environmentTag !== undefined && mergedOpts.environmentTag !== null ? String(mergedOpts.environmentTag) : '');
    const expectedEnvTag = mergedOpts.expectedEnvironmentTag !== undefined
      ? String(mergedOpts.expectedEnvironmentTag)
      : (this.options.environmentTag !== undefined ? String(this.options.environmentTag) : '');
    if (this.strictEnvironmentTag && expectedEnvTag) {
      if (!environmentTag) {
        return rejectFail(REJECT_REASONS.ENVIRONMENT_TAG_MISSING, `authority expects environmentTag "${expectedEnvTag}" but snapshot/opts did not provide an environmentTag`, { environmentTag: expectedEnvTag }, { environmentTag: '' });
      }
      if (environmentTag !== expectedEnvTag) {
        return rejectFail(REJECT_REASONS.ENVIRONMENT_TAG_MISMATCH, `snapshot environmentTag "${environmentTag}" != expected environmentTag "${expectedEnvTag}"`, { environmentTag: expectedEnvTag }, { environmentTag });
      }
    }

    const explicitContextStable = mergedOpts.contextStable;
    const factsContextStable = facts.contextStable !== undefined ? facts.contextStable : undefined;
    let mergedContextStable;
    if (explicitContextStable === false || factsContextStable === false) mergedContextStable = false;
    else if (explicitContextStable === true || factsContextStable === true) mergedContextStable = true;
    else mergedContextStable = false;

    if (this.requireContextStable && normSourceKind === 'fbm1-snapshot' && !mergedContextStable && mergedOpts.requireContextStable !== false) {
      return rejectFail(REJECT_REASONS.CONTEXT_UNSTABLE, 'fbm1 snapshot lacks verified context-stability screening metadata', { contextStable: true }, { contextStable: false });
    }
    if (this.requireContextStable && isCacheKind && !mergedContextStable && mergedOpts.requireContextStable !== false) {
      return rejectFail(REJECT_REASONS.CONTEXT_UNSTABLE, 'AdvanceCache lacks verified context-stability provenance', { contextStable: true }, { contextStable: false });
    }

    if (facts.fontProfileHash && mergedOpts.fontProfileHash && facts.fontProfileHash !== mergedOpts.fontProfileHash) {
      return rejectFail(REJECT_REASONS.FONT_PROFILE_HASH_MISMATCH, `snapshot fontProfileHash ${facts.fontProfileHash} != expected ${mergedOpts.fontProfileHash}`, { fontProfileHash: mergedOpts.fontProfileHash }, { fontProfileHash: facts.fontProfileHash });
    }

    let fontKeyId = mergedOpts.fontKeyId !== undefined
      ? mergedOpts.fontKeyId
      : (facts.fontKeyId !== undefined && facts.fontKeyId !== null && normSourceKind !== 'fbm1-snapshot' ? facts.fontKeyId : undefined);
    let fontKey = mergedOpts.fontKey !== undefined
      ? mergedOpts.fontKey
      : (facts.fontFamily ? String(facts.fontFamily).split(',')[0].replace(/^['"]|['"]$/g, '').trim().toLowerCase() : undefined);

    const faceMatch = boundFace && boundFace.fontHash === (Number(effectiveFontHash) >>> 0) && boundFace.faceIndex === faceIndex
      ? boundFace
      : this._findMatchingFace(effectiveFontHash, faceIndex);
    if (faceMatch) {
      if (fontKeyId === undefined) fontKeyId = faceMatch.fontKeyId;
      if (!fontKey) fontKey = faceMatch.fontKey;
    }
    if (fontKeyId === undefined) fontKeyId = this._allocateFontKeyId(undefined, `snapshot-face:${effectiveFontHash}:${faceIndex}`);
    if (!fontKey) fontKey = `font-${String(effectiveFontHash)}-face${faceIndex}`;

    const hasLigaInfo = mergeHasLigaResolution(
      mergedOpts.hasLiga !== undefined
        ? mergedOpts.hasLiga
        : (facts.metadata && facts.metadata.hasLiga !== undefined ? facts.metadata.hasLiga : undefined),
      fontBytesCopy || (faceMatch ? faceMatch.fontBytes : null),
      faceIndex,
      faceMatch ? (faceMatch.hasLigaKnown ? faceMatch.hasLiga : undefined) : undefined,
    );

    const snapshotId = `snap-${++this._snapshotSeq}`;
    const fontFingerprint = fontFaceDigest
      || (faceMatch ? faceMatch.fontFaceDigest || faceMatch.fingerprint.digest : `fnv:${Number(effectiveFontHash) >>> 0}:face:${faceIndex}`);

    const authorityId = Object.freeze({
      sourceKind: normSourceKind,
      fontHash: effectiveFontHash,
      faceIndex,
      metricAlgoVersion,
      fontSizePx,
      letterSpacingPx,
      fontKerning,
    });

    const self = this;
    const bindingKey = `snapshot|${norm.kind}|${effectiveFontHash}|${faceIndex}|${fontKeyId}|${metricAlgoVersion}|${fontSizePx}|${letterSpacingPx}|${fontKerning}|${snapshotId}`;

    const binding = {
      bindingKey,
      snapshotId,
      snapshot: norm.table,
      normalizedSnapshot: norm,
      authorityId,
      sourceKind: normSourceKind,
      fontKey: String(fontKey),
      fontKeyId,
      fontHash: effectiveFontHash,
      faceIndex,
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      metricAlgoVersion,
      environmentTag,
      fontProfileHash: facts.fontProfileHash || null,
      lineHeight: mergedOpts.lineHeight !== undefined ? Number(mergedOpts.lineHeight) : Number(facts.metrics.normalLineHeight || facts.metrics.lineHeight || facts.metrics.lineHeightPx || fontSizePx * 1.2),
      fontMetrics: normalizeBindingVerticalMetrics(facts.metrics, fontSizePx, mergedOpts.lineHeight),
      unitsPerEm: facts.unitsPerEm || 0,
      hasLiga: hasLigaInfo.hasLiga,
      hasLigaKnown: hasLigaInfo.hasLigaKnown,
      supportsKernDisable: true,
      supportsFontHashOverride: false,
      epoch: this._generation,
      generation: this._generation,
      metricsRevAtBind: this._controller.metricsRev,
      advancesIncludeLetterSpacing: Boolean(facts.advancesIncludeLetterSpacing),
      hasKerning: Boolean(facts.hasKerning && kerningEnabledFromMode(fontKerning)),
      contextStable: mergedContextStable || normSourceKind === 'rfa1-snapshot',
      glyphSource: mergedOpts.glyphProvider || mergedOpts.glyphTable || mergedOpts.atlas || null,
      defaultMissingGlyphPolicy: mergedOpts.missingGlyphPolicy || (normSourceKind === 'rfa1-snapshot' ? 'glyph0' : 'strict'),
      retired: false,
      fontFaceDigest: fontFingerprint,
      glyph0AdvancePx: norm.table.glyph0AdvancePx,
      _authorityOracle: prebuiltOracle,
      _rawKernLookup: norm.rawKernOf || norm.kernOf,
      _hasRawKernPairs: Boolean(norm.hasKernPairs),
      _fontBytesVerified: fontBytesCopy || null,
      warnings: cacheWarnings,
      stats: { baseAdvanceComputes: 0, kernComputes: 0 },
      advanceCache: null,
      advanceProvider: null,
    };

    const rawBase = norm.rawBaseAdvanceOf || norm.baseAdvanceOf;
    const baseCompute = (cp) => {
      if (binding.retired) return undefined;
      binding.stats.baseAdvanceComputes += 1;
      // For prebuilt AdvanceCache sources, the external cache is only a pre-binding check artifact:
      // all bound metrics come from the authoritative FontShaper oracle.
      const v = prebuiltOracle ? prebuiltOracle.getBaseAdvance(cp) : rawBase(cp);
      if (v === undefined || v === null || !Number.isFinite(v)) {
        if (binding.defaultMissingGlyphPolicy === 'glyph0' && Number.isFinite(binding.glyph0AdvancePx)) return Math.fround(binding.glyph0AdvancePx);
        return undefined;
      }
      return Math.fround(v);
    };
    const kernCompute = (left, right) => {
      if (binding.retired || !kerningEnabledFromMode(binding.fontKerning)) return 0;
      binding.stats.kernComputes += 1;
      const v = prebuiltOracle ? prebuiltOracle.getKerning(left, right) : (norm.rawKernOf ? norm.rawKernOf(left, right) : norm.kernOf(left, right));
      return Number.isFinite(v) ? Math.fround(v) : 0;
    };

    const cache = createAdvanceCache({
      fontKeyId: binding.fontKeyId,
      generation: makeGenerationView(self),
      advanceResolver: (_fk, cp) => baseCompute(cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (_fk, l, r) => kernCompute(l, r),
    });
    binding.advanceCache = cache;
    binding.getBaseAdvance = (cp) => {
      if (binding.retired) return undefined;
      const c = normalizeCodePoint(cp);
      if (c < 0) return undefined;
      self._syncControllerState();
      if (binding.retired) return undefined;
      return cache.resolveBaseAdvance(binding.fontKeyId, c);
    };
    binding.getKern = (l, r) => {
      if (binding.retired) return 0;
      const left = normalizeCodePoint(l);
      const right = normalizeCodePoint(r);
      if (left < 0 || right < 0 || !kerningEnabledFromMode(binding.fontKerning)) return 0;
      self._syncControllerState();
      if (binding.retired) return 0;
      return cache.getKerning(binding.fontKeyId, left, right);
    };

    const provider = this._buildAdvanceProviderForBinding(binding);
    binding.provider = provider;
    binding.advanceProvider = provider;
    binding.advanceResolver = provider;
    binding._snapshotSource = payload;
    binding._snapshotOpts = { ...mergedOpts };
    binding._normSourceKind = normSourceKind;

    this._bindings.set(bindingKey, binding);
    if (!this._bindingsByFontKeyId.has(fontKeyId)) this._bindingsByFontKeyId.set(fontKeyId, []);
    this._bindingsByFontKeyId.get(fontKeyId).push(binding);
    this._snapshots.set(snapshotId, binding);

    const prevActiveBinding = this._activeBinding;
    const switchingFontIdentity = prevActiveBinding
      && (Number(prevActiveBinding.fontHash) >>> 0) !== (Number(effectiveFontHash) >>> 0);

    if (switchingFontIdentity && mergedOpts.makeActive !== false) {
      // Switching active font identity via snapshots: keep _activeFace coherent with _activeBinding,
      // retire stale face/derivation bindings of the previous font, and advance generation so cached
      // consumers (packers, AdvanceCache) observe the change instead of drawing stale font glyphs.
      if (this._activeFace && (Number(this._activeFace.fontHash) >>> 0) !== (Number(effectiveFontHash) >>> 0)) {
        this._activeFace.retired = true;
        this._activeFace = null;
      }
      for (const b of Array.from(this._bindings.values())) {
        if (b !== binding && (Number(b.fontHash) >>> 0) !== (Number(effectiveFontHash) >>> 0)) {
          b.retired = true;
          if (b.advanceCache && typeof b.advanceCache.clear === 'function') b.advanceCache.clear();
          this._removeBindingFromIndexes(b);
        }
      }
      this._bumpGeneration('active-snapshot-font-changed', {
        retireAll: false,
        allowFaceRestore: false,
      });
      // Keep the freshly created snapshot binding alive across the generation bump.
      binding.retired = false;
      binding.epoch = this._generation;
      binding.generation = this._generation;
      if (!this._bindings.has(binding.bindingKey)) this._bindings.set(binding.bindingKey, binding);
      if (!this._bindingsByFontKeyId.has(fontKeyId)) this._bindingsByFontKeyId.set(fontKeyId, []);
      if (!this._bindingsByFontKeyId.get(fontKeyId).includes(binding)) this._bindingsByFontKeyId.get(fontKeyId).push(binding);
      this._autoRestoreFaceOnGenerationChange = false;
    }

    if (mergedOpts.makeActive !== false || !this._activeBinding || this._activeBinding.retired) this._activeBinding = binding;

    return {
      ok: true,
      bound: true,
      rejected: false,
      snapshotId,
      authorityId: binding.authorityId,
      fontHash: binding.fontHash,
      fontHashHex: (Number(binding.fontHash) >>> 0).toString(16).padStart(8, '0'),
      fontFingerprint,
      faceIndex: binding.faceIndex,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      fontKerning: binding.fontKerning,
      metricAlgoVersion: binding.metricAlgoVersion,
      fontKey: binding.fontKey,
      fontKeyId: binding.fontKeyId,
      generation: this._generation,
      fontGeneration: this._generation,
      metricsRev: this._controller.metricsRev,
      advanceCache: binding.advanceCache,
      advanceProvider: binding.provider,
      binding,
      contextStable: binding.contextStable,
      warnings: binding.warnings || [],
    };
  }

  _findMatchingFace(fontHash, faceIndex) {
    for (const face of this._faces.values()) {
      if (face.fontHash === (Number(fontHash) >>> 0) && face.faceIndex === faceIndex) return face;
    }
    return null;
  }

  createBinding(options = {}) {
    if (options.fontBytes || options.shaper) return this.bindFontFace(options.fontBytes || options.shaper, options);
    if (options.snapshot || options.bytes) return this.registerSnapshot(options.snapshot || options.bytes, options);
    const face = options.fontKeyId !== undefined
      ? this._facesByFontKeyId.get(options.fontKeyId)
      : (options.fontKey !== undefined ? this._facesByKey.get(String(options.fontKey)) : this._activeFace);
    if (!face) return null;
    return this._resolveOrCreateFaceBinding(face, options);
  }

  _resolveOrCreateFaceBinding(face, specInput = {}) {
    if (!face || face.retired) return { ok: false, reasonCode: REJECT_REASONS.FONT_NOT_BOUND };
    const parsedFace = parseRequestFaceIndex(specInput.faceIndex);
    if (!parsedFace.ok || (parsedFace.value !== undefined && parsedFace.value !== Number(face.faceIndex))) {
      return { ok: false, reasonCode: REJECT_REASONS.FACE_INDEX_MISMATCH, faceIndex: specInput.faceIndex };
    }
    const requestedSizeRaw = specInput.fontSizePx !== undefined ? specInput.fontSizePx : specInput.fontSize;
    let derivedFontSizePx;
    if (requestedSizeRaw !== undefined) {
      const coerced = coerceRequestFontSizePx(requestedSizeRaw);
      if (!coerced.ok) {
        return { ok: false, reasonCode: REJECT_REASONS.FONT_SIZE_MISMATCH, fontSizePx: requestedSizeRaw };
      }
      derivedFontSizePx = Math.fround(coerced.value);
    } else {
      derivedFontSizePx = assertFontSizePx(face.fontSizePx || this.defaultFontSizePx);
    }
    const fontSizePx = derivedFontSizePx;
    const lsRaw = resolveLetterSpacingRaw(specInput, this.defaultLetterSpacingPx);
    const letterSpacingPx = letterSpacingInPx(lsRaw, fontSizePx);
    if (!Number.isFinite(letterSpacingPx)) {
      return { ok: false, reasonCode: REJECT_REASONS.LETTER_SPACING_MISMATCH, fontSizePx, letterSpacingPx: lsRaw };
    }
    const fontKerning = normalizeFontKerningInput(specInput, face.defaultFontKerning || this.defaultFontKerning);
    const metricAlgoVersion = specInput.metricAlgoVersion !== undefined ? String(specInput.metricAlgoVersion) : this.metricAlgoVersion;
    if (metricAlgoVersion !== this.metricAlgoVersion) {
      return { ok: false, reasonCode: REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH, fontSizePx, letterSpacingPx, fontKerning, metricAlgoVersion };
    }
    return this._createBindingForFace(face, {
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      metricAlgoVersion,
      lineHeight: specInput.lineHeight,
      glyphProvider: specInput.glyphProvider || specInput.glyphTable || specInput.atlas || null,
      makeActive: false,
    });
  }

  _deriveSnapshotBinding(parentBinding, overrides) {
    const norm = parentBinding.normalizedSnapshot;
    if (!norm || !norm.rawBaseAdvanceOf) return null;
    const fontSizePx = overrides.fontSizePx !== undefined ? overrides.fontSizePx : parentBinding.fontSizePx;
    const letterSpacingPx = overrides.letterSpacingPx !== undefined ? overrides.letterSpacingPx : parentBinding.letterSpacingPx;
    const fontKerning = overrides.fontKerning !== undefined ? overrides.fontKerning : parentBinding.fontKerning;
    const metricAlgoVersion = overrides.metricAlgoVersion !== undefined ? overrides.metricAlgoVersion : parentBinding.metricAlgoVersion;

    const wantsKern = kerningEnabledFromMode(fontKerning);
    const hasShaperOracle = Boolean(parentBinding._authorityOracle)
      || Boolean(parentBinding.face && this._canUseFaceShaperForKern(parentBinding.face));
    const snapshotHasRawKern = Boolean(parentBinding._hasRawKernPairs && (norm.rawKernOf || norm.kernOf));
    if (wantsKern && !snapshotHasRawKern && !hasShaperOracle) {
      return null;
    }
    // Snapshot tables are baked at fixed fontSizePx and 0 letterSpacing basis: never re-label them
    // with a different letterSpacingPx or fontSizePx unless the table actually carries matching values.
    if (fontSizePx !== parentBinding.fontSizePx || Math.abs(letterSpacingPx - parentBinding.letterSpacingPx) > 1e-6) {
      return null;
    }

    const authorityId = Object.freeze({
      sourceKind: parentBinding.sourceKind,
      fontHash: parentBinding.fontHash,
      faceIndex: parentBinding.faceIndex,
      metricAlgoVersion,
      fontSizePx,
      letterSpacingPx,
      fontKerning,
    });
    const bindingKey = `snapshot-derived|${parentBinding.bindingKey}|${fontSizePx}|${letterSpacingPx}|${fontKerning}|mr:${this._controller.metricsRev}|gen:${this._generation}`;
    const existing = this._bindings.get(bindingKey);
    if (existing && !existing.retired) return existing;
    if (existing && existing.retired) this._removeBindingFromIndexes(existing);

    const self = this;
    const binding = {
      ...parentBinding,
      bindingKey,
      authorityId,
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      metricAlgoVersion,
      lineHeight: parentBinding.lineHeight,
      hasKerning: wantsKern,
      retired: false,
      stats: { baseAdvanceComputes: 0, kernComputes: 0 },
      advanceCache: null,
      advanceProvider: null,
      provider: null,
    };

    const rawBase = parentBinding._authorityOracle
      ? (cp) => parentBinding._authorityOracle.getBaseAdvance(cp)
      : (norm.rawBaseAdvanceOf || norm.baseAdvanceOf);
    const baseCompute = (cp) => {
      if (binding.retired) return undefined;
      binding.stats.baseAdvanceComputes += 1;
      const v = rawBase(cp);
      if (v === undefined || v === null || !Number.isFinite(v)) {
        if (binding.defaultMissingGlyphPolicy === 'glyph0' && Number.isFinite(binding.glyph0AdvancePx)) return Math.fround(binding.glyph0AdvancePx);
        return undefined;
      }
      return Math.fround(v);
    };
    const kernLookup = parentBinding._authorityOracle
      ? (l, r) => parentBinding._authorityOracle.getKerning(l, r)
      : (snapshotHasRawKern ? (norm.rawKernOf || norm.kernOf) : null);
    const kernCompute = (left, right) => {
      if (binding.retired || !kerningEnabledFromMode(binding.fontKerning) || !kernLookup) return 0;
      binding.stats.kernComputes += 1;
      return Math.fround(kernLookup(left, right) || 0);
    };
    const cache = createAdvanceCache({
      fontKeyId: binding.fontKeyId,
      generation: makeGenerationView(self),
      advanceResolver: (_fk, cp) => baseCompute(cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (_fk, l, r) => kernCompute(l, r),
    });
    binding.advanceCache = cache;
    binding.getBaseAdvance = (cp) => {
      if (binding.retired) return undefined;
      const c = normalizeCodePoint(cp);
      if (c < 0) return undefined;
      self._syncControllerState();
      if (binding.retired) return undefined;
      return cache.resolveBaseAdvance(binding.fontKeyId, c);
    };
    binding.getKern = (l, r) => {
      if (binding.retired) return 0;
      const left = normalizeCodePoint(l);
      const right = normalizeCodePoint(r);
      if (left < 0 || right < 0 || !kerningEnabledFromMode(binding.fontKerning)) return 0;
      self._syncControllerState();
      if (binding.retired) return 0;
      return cache.getKerning(binding.fontKeyId, left, right);
    };
    binding.provider = this._buildAdvanceProviderForBinding(binding);
    binding.advanceProvider = binding.provider;
    binding.advanceResolver = binding.provider;

    this._bindings.set(bindingKey, binding);
    if (!this._bindingsByFontKeyId.has(binding.fontKeyId)) this._bindingsByFontKeyId.set(binding.fontKeyId, []);
    this._bindingsByFontKeyId.get(binding.fontKeyId).push(binding);
    return binding;
  }

  _bindingDigest(binding) {
    const face = binding && binding.face;
    return (binding && (binding.fontFaceDigest || binding.fontFingerprint))
      || (face && face.fontFaceDigest)
      || (face && face.fingerprint && face.fingerprint.digest)
      || null;
  }

  _requestFaceDigests(spec) {
    return requestDigestsOf(spec);
  }

  _findFaceByFamily(value) {
    if (value === undefined || value === null) return null;
    const key = normalizeFamilyKey(value);
    if (key === '') return null;
    return this._facesByKey.get(key) || null;
  }

  _findFaceByExactKey(value) {
    if (value === undefined || value === null) return null;
    return this._facesByKey.get(String(value)) || null;
  }

  _validateCallerDigests(spec, expectedDigest) {
    const digests = requestDigestsOf(spec);
    if (digests.length === 0) return null;
    const expected = expectedDigest === undefined || expectedDigest === null ? null : String(expectedDigest);
    const bad = digests.find((digest) => String(digest) !== expected);
    if (bad === undefined) return null;
    return rejectResult(
      REJECT_REASONS.FONT_HASH_MISMATCH,
      'supplied face-level SFNT fingerprint (fontFaceDigest/fontFingerprint) does not match the bound face',
      { fontFingerprint: expected },
      { fontFingerprint: bad },
    );
  }

  _requestFaceDigest(spec) {
    const digests = this._requestFaceDigests(spec);
    return digests.length > 0 ? digests[0] : null;
  }

  _hasRequestFaceDigest(spec) {
    return Boolean(spec) && (spec.fontFaceDigest !== undefined || spec.fontFingerprint !== undefined);
  }

  _requestDigestMatches(spec, expectedDigest) {
    const expected = expectedDigest === undefined || expectedDigest === null ? null : String(expectedDigest);
    return this._requestFaceDigests(spec).every((digest) => String(digest) === expected);
  }

  _bindingMismatch(binding, spec, opts, { ignoreKerning = false, ignoreSizeAndSpacing = false } = {}) {
    if (!binding || binding.retired) return { reasonCode: REJECT_REASONS.FONT_NOT_BOUND };
    if (spec.fontHash !== undefined && spec.fontHash !== null && !hashValuesEqual(spec.fontHash, binding.fontHash)) {
      return { reasonCode: REJECT_REASONS.FONT_HASH_MISMATCH, expected: spec.fontHash, actual: binding.fontHash };
    }
    const reqFaceDigest = this._requestFaceDigest(spec);
    if (reqFaceDigest !== null && !this._requestDigestMatches(spec, this._bindingDigest(binding))) {
      return { reasonCode: REJECT_REASONS.FONT_HASH_MISMATCH, expected: reqFaceDigest, actual: this._bindingDigest(binding) };
    }
    if (spec.metricAlgoVersion !== undefined && String(spec.metricAlgoVersion) !== String(binding.metricAlgoVersion)) {
      return { reasonCode: REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH, expected: spec.metricAlgoVersion, actual: binding.metricAlgoVersion };
    }
    const parsedFace = parseRequestFaceIndex(spec.faceIndex);
    if (!parsedFace.ok || (parsedFace.value !== undefined && parsedFace.value !== Number(binding.faceIndex))) {
      return { reasonCode: REJECT_REASONS.FACE_INDEX_MISMATCH, expected: spec.faceIndex, actual: binding.faceIndex };
    }
    if (!ignoreSizeAndSpacing) {
      const reqSizeRaw = spec.fontSizePx !== undefined ? spec.fontSizePx : spec.fontSize;
      if (reqSizeRaw !== undefined) {
        const coerced = coerceRequestFontSizePx(reqSizeRaw);
        if (!coerced.ok || Math.abs(coerced.value - binding.fontSizePx) >= 1e-4) {
          return { reasonCode: REJECT_REASONS.FONT_SIZE_MISMATCH, expected: reqSizeRaw, actual: binding.fontSizePx };
        }
      }
      if (spec.letterSpacingPx !== undefined || spec.letterSpacing !== undefined) {
        const lsRaw = resolveLetterSpacingRaw(spec, 0);
        const lsPx = letterSpacingInPx(lsRaw, binding.fontSizePx);
        if (!Number.isFinite(lsPx) || Math.abs(lsPx - binding.letterSpacingPx) > 1e-6) {
          return { reasonCode: REJECT_REASONS.LETTER_SPACING_MISMATCH, expected: lsRaw, actual: binding.letterSpacingPx };
        }
      }
    }
    if (!ignoreKerning && (spec.fontKerning !== undefined || spec.includeKerning !== undefined || spec.kerning !== undefined)) {
      const reqKern = normalizeFontKerningInput(spec, binding.fontKerning);
      if (reqKern !== binding.fontKerning) {
        return { reasonCode: REJECT_REASONS.FONT_KERNING_MISMATCH, expected: reqKern, actual: binding.fontKerning, recoverableKerning: true };
      }
    }
    return null;
  }

  _resolveBindingForRequest(fontSpec = {}, options = {}) {
    this._syncControllerState();
    const spec = fontSpec && typeof fontSpec === 'object' ? fontSpec : {};
    const opts = options && typeof options === 'object' ? options : {};

    if (opts.binding && typeof opts.binding.getBaseAdvance === 'function' && !opts.binding.retired) {
      const m = this._bindingMismatch(opts.binding, spec, opts);
      if (!m || m.recoverableKerning) return { binding: opts.binding };
      return { error: m };
    }

    const famList = spec.fontFamily !== undefined ? parseFamilyList(spec.fontFamily) : [];
    const fallbackFace = this._activeFace && !this._activeFace.retired ? this._activeFace : null;
    const fallbackWeight = fallbackFace ? resolveFaceWeight(fallbackFace) : 400;

    const familyFaceChain = () => {
      if (spec.fontKeyId !== undefined) return [this._facesByFontKeyId.get(spec.fontKeyId) || null];
      if (opts.fontKeyId !== undefined) return [this._facesByFontKeyId.get(opts.fontKeyId) || null];
      if (spec.fontKey !== undefined) return [this._findFaceByExactKey(spec.fontKey) || this._findFaceByFamily(spec.fontKey) || null];
      if (famList.length > 0) {
        const chain = famList.map((token) => this._findFaceByFamily(token) || this._findFaceByExactKey(token) || null);
        const wanted = normalizeRequestedWeight(
          spec.fontWeight !== undefined ? spec.fontWeight : 400,
          fallbackWeight,
        );
        const wantedStyle = normalizeRequestedStyle(spec.fontStyle);
        for (let i = 0; i < famList.length; i += 1) {
          if (chain[i]) continue;
          if (!isGenericFamilyKey(famList[i])) continue;
          const selected = this._selectFaceByWeightStyle(this._facesOfFamily(fallbackFace), wanted, wantedStyle)
            || this._selectFaceByWeightStyle(Array.from(this._faces.values()), wanted, wantedStyle);
          if (selected) chain[i] = selected;
          else break;
        }
        return chain;
      }
      return [null];
    };

    const explicitKeyId = spec.fontKeyId !== undefined
      ? spec.fontKeyId
      : (opts.fontKeyId !== undefined ? opts.fontKeyId : undefined);
    const hasIdentityConstraint = spec.fontKeyId !== undefined || opts.fontKeyId !== undefined || spec.fontKey !== undefined || spec.fontFamily !== undefined;
    const targetChain = familyFaceChain();
    const targetFace = targetChain.find((face) => face && !face.retired) || null;

    if (targetFace) {
      // An explicit fontKeyId or exact fontKey pins the identity: weight/style ranking
      // must never swap the requested face for a sibling face of the same family.
      const identityFace = explicitKeyId !== undefined
        ? targetFace
        : (spec.fontKey !== undefined && targetFace.fontKey !== undefined && String(targetFace.fontKey) === String(spec.fontKey)
          ? targetFace
          : null);
      const familyFaces = identityFace ? [identityFace] : this._facesOfFamily(targetFace);
      const candidates = familyFaces.flatMap((face) => this._bindingsByFontKeyId.get(face.fontKeyId) || []);
      const rankedFace = identityFace ? null : this._selectFaceForRequest(familyFaces, spec, fallbackWeight);
      const matchPool = rankedFace ? candidates.filter((b) => b.face === rankedFace) : candidates;
      const match = this._pickMatchingBinding(matchPool, spec, opts, undefined, null, true);
      if (match) return { binding: match };
      const deriveFace = identityFace || rankedFace || targetFace;
      const derived = this._tryDeriveBinding({ ...spec, fontKeyId: deriveFace.fontKeyId }, deriveFace);
      if (derived) return { binding: derived };
      const hardErr = this._explainRequestMismatch(candidates, spec, opts);
      return { error: hardErr };
    }

    if (hasIdentityConstraint) {
      const fk = spec.fontKeyId !== undefined ? spec.fontKeyId : (opts.fontKeyId !== undefined ? opts.fontKeyId : undefined);
      const candidates = fk !== undefined ? (this._bindingsByFontKeyId.get(fk) || []) : [];
      const match = this._pickMatchingBinding(candidates, spec, opts, fk, null);
      if (match) return { binding: match };
      if (candidates.length > 0) {
        const anchorCandidate = candidates.find((b) => !b.retired && (!spec.fontKerning || b.fontKerning !== spec.fontKerning)) || candidates[0];
        if (anchorCandidate && anchorCandidate.normalizedSnapshot) {
          const derived = this._deriveSnapshotFromSpec(anchorCandidate, spec);
          if (derived && derived.fontKerning === normalizeFontKerningInput(spec, derived.fontKerning)) {
            const hardAfter = this._bindingMismatch(derived, { ...spec, fontKerning: undefined, includeKerning: undefined, kerning: undefined }, opts);
            if (!hardAfter) return { binding: derived };
          }
        }
        return { error: this._explainRequestMismatch(candidates, spec, opts) };
      }
      return { error: { reasonCode: REJECT_REASONS.FONT_NOT_BOUND } };
    }

    const active = this._activeBinding && !this._activeBinding.retired ? this._activeBinding : null;
    const pool = active
      ? [active, ...Array.from(this._bindings.values()).filter((b) => b !== active && !b.retired)]
      : Array.from(this._bindings.values()).filter((b) => !b.retired);
    const parsedRequestFace = parseRequestFaceIndex(spec.faceIndex);
    if (!parsedRequestFace.ok) {
      return { error: { reasonCode: REJECT_REASONS.FACE_INDEX_MISMATCH, code: REJECT_REASONS.FACE_INDEX_MISMATCH, message: `faceIndex must be a non-negative u32 integer, got ${spec.faceIndex}` } };
    }

    if (pool.length === 0) {
      if (this._activeFace && this._autoRestoreFaceOnGenerationChange) {
        if (!this._hasRequestFaceDigest(spec) && (parsedRequestFace.value === undefined || parsedRequestFace.value === Number(this._activeFace.faceIndex))) {
          const b = this._resolveOrCreateFaceBinding(this._activeFace, { ...spec, makeActive: true });
          if (b && b.authorityId && !b.retired) return { binding: b };
        }
      }
      return { error: { reasonCode: REJECT_REASONS.FONT_NOT_BOUND } };
    }

    const rankedPoolFace = this._selectFaceForRequest(
      Array.from(this._faces.values()).filter((face) => face && !face.retired),
      spec,
      fallbackWeight,
    );
    const matchPool = rankedPoolFace ? pool.filter((b) => b.face === rankedPoolFace) : pool;
    const match = this._pickMatchingBinding(matchPool, spec, opts, undefined, null, true);
    if (match) {
      if (!opts.keepActive && opts.makeActive === true) this._activeBinding = match;
      return { binding: match };
    }

    const derived = rankedPoolFace
      ? this._tryDeriveBinding({ ...spec, fontKeyId: rankedPoolFace.fontKeyId }, rankedPoolFace)
      : this._tryDeriveBinding(spec, this._activeFace);
    if (derived) return { binding: derived };
    return { error: this._explainRequestMismatch(pool, spec, opts) };
  }

  _tryDeriveBinding(spec, fallbackFace) {
    const parsedFace = parseRequestFaceIndex(spec.faceIndex);
    if (!parsedFace.ok) return null;
    const faceMatchesFace = (face) => Boolean(face) && (parsedFace.value === undefined || parsedFace.value === Number(face.faceIndex));
    const faceMatchesBinding = (binding) => Boolean(binding) && (parsedFace.value === undefined || parsedFace.value === Number(binding.faceIndex));

    let derivedFace = fallbackFace && !fallbackFace.retired ? fallbackFace : null;
    let derivedBinding = this._activeBinding && !this._activeBinding.retired ? this._activeBinding : null;
    if (spec.fontKeyId !== undefined) {
      const byKeyFace = this._facesByFontKeyId.get(spec.fontKeyId) || null;
      if (byKeyFace) {
        derivedFace = byKeyFace;
        const candidates = this._bindingsByFontKeyId.get(byKeyFace.fontKeyId) || [];
        derivedBinding = candidates.find((b) => !b.retired && faceMatchesBinding(b)) || null;
      } else {
        derivedFace = null;
        derivedBinding = null;
      }
    } else if (spec.fontKey !== undefined) {
      const byFontKey = this._findFaceByExactKey(spec.fontKey) || this._findFaceByFamily(spec.fontKey);
      if (byFontKey) derivedFace = byFontKey;
    } else if (spec.fontFamily !== undefined) {
      const tokens = parseFamilyList(spec.fontFamily);
      for (const token of tokens) {
        const byFamily = this._findFaceByFamily(token) || this._findFaceByExactKey(token);
        if (byFamily) {
          derivedFace = byFamily;
          break;
        }
      }
    }

    if (parsedFace.value !== undefined) {
      if (!faceMatchesFace(derivedFace) && !faceMatchesBinding(derivedBinding)) return null;
      if (derivedFace && derivedFace.faceIndex !== parsedFace.value) return null;
      if (derivedBinding && derivedBinding.faceIndex !== parsedFace.value) return null;
    }

    const reqFaceDigest = this._requestFaceDigest(spec);
    if (reqFaceDigest !== null) {
      const expected = (derivedBinding && this._bindingDigest(derivedBinding))
        || (derivedFace && (derivedFace.fontFaceDigest || (derivedFace.fingerprint && derivedFace.fingerprint.digest)))
        || (this._activeBinding && this._bindingDigest(this._activeBinding))
        || (this._activeFace && (this._activeFace.fontFaceDigest || (this._activeFace.fingerprint && this._activeFace.fingerprint.digest)));
      if (!expected || !this._requestDigestMatches(spec, expected)) return null;
    }
    const hasFontHash = spec.fontHash !== undefined && spec.fontHash !== null;
    const hashAnchor = derivedBinding || this._activeBinding;
    const hashFace = derivedFace || this._activeFace;
    if (hasFontHash && (!hashAnchor || !hashValuesEqual(spec.fontHash, hashAnchor.fontHash))) {
      if (!hashFace || !hashValuesEqual(spec.fontHash, hashFace.fontHash)) return null;
    }
    if (spec.metricAlgoVersion !== undefined && String(spec.metricAlgoVersion) !== this.metricAlgoVersion) return null;

    const active = derivedBinding;
    if (!active) {
      const fallback = derivedFace && !derivedFace.retired ? derivedFace : null;
      if (fallback && this._autoRestoreFaceOnGenerationChange) {
        const b = this._resolveOrCreateFaceBinding(fallback, { fontSizePx: this.defaultFontSizePx, letterSpacingPx: this.defaultLetterSpacingPx, fontKerning: this.defaultFontKerning, metricAlgoVersion: this.metricAlgoVersion, makeActive: true });
        if (b && b.authorityId && !b.retired) {
          if (parsedFace.value !== undefined && b.faceIndex !== parsedFace.value) return null;
          if (reqFaceDigest !== null && !this._requestDigestMatches(spec, this._bindingDigest(b))) return null;
          return b;
        }
      }
      return null;
    }
    if (active.normalizedSnapshot) {
      const snapshotDerived = this._deriveSnapshotFromSpec(active, spec);
      if (snapshotDerived && parsedFace.value !== undefined && snapshotDerived.faceIndex !== parsedFace.value) return null;
      return snapshotDerived;
    }
    const face = active.face;
    if (face) {
      const b = this._resolveOrCreateFaceBinding(face, {
        fontSizePx: (spec.fontSizePx !== undefined || spec.fontSize !== undefined)
          ? (() => { const raw = spec.fontSizePx !== undefined ? spec.fontSizePx : spec.fontSize; const coerced = coerceRequestFontSizePx(raw); return coerced.ok ? coerced.value : raw; })()
          : (active ? active.fontSizePx : undefined),
        letterSpacing: resolveLetterSpacingRaw(spec, active ? active.letterSpacingPx : this.defaultLetterSpacingPx),
        fontKerning: spec.fontKerning !== undefined || spec.includeKerning !== undefined || spec.kerning !== undefined
          ? normalizeFontKerningInput(spec, active ? active.fontKerning : this.defaultFontKerning)
          : (active ? active.fontKerning : this.defaultFontKerning),
        faceIndex: parsedFace.value !== undefined ? parsedFace.value : (active ? active.faceIndex : face.faceIndex),
        lineHeight: spec.lineHeight !== undefined ? spec.lineHeight : (active ? active.lineHeight : undefined),
        glyphProvider: spec.glyphProvider,
      });
      if (!b || !b.authorityId || b.retired) return null;
      if (parsedFace.value !== undefined && b.faceIndex !== parsedFace.value) return null;
      if (reqFaceDigest !== null && !this._requestDigestMatches(spec, this._bindingDigest(b))) return null;
      return b;
    }

    return null;
  }

  _canUseFaceShaperForKern(face) {
    return Boolean(face && !face.retired && (face.fontBytes || face.dedicatedShaper));
  }

  _deriveSnapshotFromSpec(snapActive, spec) {
    if (spec.fontSizePx !== undefined || spec.fontSize !== undefined || spec.letterSpacingPx !== undefined || spec.letterSpacing !== undefined) return null;
    if (spec.fontKerning !== undefined || spec.includeKerning !== undefined || spec.kerning !== undefined) {
      const reqKern = normalizeFontKerningInput(spec, snapActive.fontKerning);
      if (reqKern !== 'normal' && reqKern !== 'none' && reqKern !== 'auto') return null;
      return this._deriveSnapshotBinding(snapActive, { fontKerning: reqKern });
    }
    return null;
  }

  _explainRequestMismatch(candidates, spec, opts) {
    const first = candidates.find((b) => !b.retired) || candidates[0];
    // Invalid explicit size/spacing values fail closed with their own codes
    // regardless of any coinciding identity constraint.
    const sizeRaw = spec.fontSizePx !== undefined ? spec.fontSizePx : spec.fontSize;
    if (sizeRaw !== undefined && !coerceRequestFontSizePx(sizeRaw).ok) {
      return {
        reasonCode: REJECT_REASONS.FONT_SIZE_MISMATCH,
        code: REJECT_REASONS.FONT_SIZE_MISMATCH,
        message: `fontSizePx must be a positive finite number, got ${sizeRaw}`,
        actual: first ? first.authorityId : null,
      };
    }
    if (spec.letterSpacingPx !== undefined || spec.letterSpacing !== undefined) {
      const lsPx = letterSpacingInPx(resolveLetterSpacingRaw(spec, 0), first ? Number(first.fontSizePx) : this.defaultFontSizePx);
      if (!Number.isFinite(lsPx)) {
        const raw = resolveLetterSpacingRaw(spec, 0);
        return {
          reasonCode: REJECT_REASONS.LETTER_SPACING_MISMATCH,
          code: REJECT_REASONS.LETTER_SPACING_MISMATCH,
          message: `letterSpacingPx must be finite, got ${raw}`,
          actual: first ? first.authorityId : null,
        };
      }
    }
    const parsedFace = parseRequestFaceIndex(spec.faceIndex);
    const faceBad = spec.faceIndex !== undefined
      && (!parsedFace.ok || (first && parsedFace.value !== Number(first.faceIndex)));
    const code = faceBad ? REJECT_REASONS.FACE_INDEX_MISMATCH
      : (this._requestFaceDigest(spec) !== null || spec.fontHash !== undefined) ? REJECT_REASONS.FONT_HASH_MISMATCH
        : (spec.metricAlgoVersion !== undefined ? REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH
          : (spec.faceIndex !== undefined ? REJECT_REASONS.FACE_INDEX_MISMATCH
            : (spec.fontSizePx !== undefined || spec.fontSize !== undefined ? REJECT_REASONS.FONT_SIZE_MISMATCH
              : (spec.letterSpacingPx !== undefined || spec.letterSpacing !== undefined ? REJECT_REASONS.LETTER_SPACING_MISMATCH
                : (spec.fontKerning !== undefined || spec.includeKerning !== undefined ? REJECT_REASONS.FONT_KERNING_MISMATCH : REJECT_REASONS.FONT_NOT_BOUND)))));
    return {
      reasonCode: code,
      code,
      message: `No active font binding matches the requested fontSpec (${JSON.stringify({ fontKeyId: spec.fontKeyId, fontSizePx: spec.fontSizePx, letterSpacingPx: spec.letterSpacingPx, fontKerning: spec.fontKerning, fontHash: spec.fontHash, metricAlgoVersion: spec.metricAlgoVersion })})`,
      actual: first ? first.authorityId : null,
    };
  }

  _bindingFaceWeight(binding) {
    if (binding && typeof binding.fontWeight === 'number' && Number.isFinite(binding.fontWeight) && binding.fontWeight > 0) {
      return binding.fontWeight;
    }
    return resolveFaceWeight(binding && binding.face ? binding.face : null);
  }

  _bindingFaceStyle(binding) {
    if (binding && typeof binding.fontStyle === 'string' && binding.fontStyle !== '') {
      return normalizeRequestedStyle(binding.fontStyle);
    }
    return resolveFaceStyle(binding && binding.face ? binding.face : null);
  }

  _facesOfFamily(face) {
    if (!face) return [];
    const familyKey = face.fontFamily !== undefined && face.fontFamily !== null
      ? normalizeFamilyKey(face.fontFamily)
      : '';
    const out = [];
    for (const candidate of this._faces.values()) {
      if (candidate.retired) continue;
      const candidateKey = candidate.fontFamily !== undefined && candidate.fontFamily !== null
        ? normalizeFamilyKey(candidate.fontFamily)
        : '';
      const sameFamily = familyKey !== '' && candidateKey === familyKey;
      const sameFontKey = candidate.fontKey !== undefined && face.fontKey !== undefined
        && String(candidate.fontKey) === String(face.fontKey);
      if (sameFamily || sameFontKey) out.push(candidate);
    }
    return out;
  }

  _selectFaceForRequest(faces, spec, fallbackWeight, parsedFace = null) {
    const hasWeight = spec.fontWeight !== undefined && spec.fontWeight !== null;
    const hasStyle = spec.fontStyle !== undefined && spec.fontStyle !== null;
    if (!hasWeight && !hasStyle) return null;
    const parsed = parsedFace || parseRequestFaceIndex(spec.faceIndex);
    if (!parsed.ok) return null;
    const reqFaceDigest = this._requestFaceDigest(spec);
    const eligible = (faces || []).filter((face) => {
      if (!face || face.retired) return false;
      if (parsed.value !== undefined && parsed.value !== Number(face.faceIndex)) return false;
      if (spec.fontHash !== undefined && spec.fontHash !== null && !hashValuesEqual(spec.fontHash, face.fontHash)) return false;
      if (reqFaceDigest !== null) {
        const digest = face.fontFaceDigest || (face.fingerprint && face.fingerprint.digest) || null;
        if (!digest || !this._requestDigestMatches(spec, digest)) return false;
      }
      return true;
    });
    if (eligible.length === 0) return null;
    const wantedWeight = hasWeight ? normalizeRequestedWeight(spec.fontWeight, fallbackWeight) : 400;
    const wantedStyle = normalizeRequestedStyle(spec.fontStyle);
    return this._selectFaceByWeightStyle(eligible, wantedWeight, wantedStyle);
  }

  _selectFaceByWeightStyle(faces, targetWeight, targetStyle) {
    const live = (faces || []).filter((face) => face && !face.retired);
    if (live.length === 0) return null;
    const styleOrder = stylePreferenceOrder(targetStyle);
    for (const style of styleOrder) {
      const group = live.filter((face) => resolveFaceStyle(face) === style);
      if (group.length === 0) continue;
      const orderedWeights = weightPreferenceOrder(group.map((face) => resolveFaceWeight(face)), targetWeight);
      for (const weight of orderedWeights) {
        const matches = group.filter((face) => resolveFaceWeight(face) === weight);
        if (matches.length === 0) continue;
        matches.sort((a, b) => Number(a.faceIndex || 0) - Number(b.faceIndex || 0));
        return matches[0];
      }
    }
    return live.slice().sort((a, b) => Number(a.faceIndex || 0) - Number(b.faceIndex || 0))[0] || null;
  }

  _pickMatchingBinding(candidates, spec, opts, fontKeyId, targetFace, allowCrossKey = false) {
    const active = this._activeBinding;
    const parsedFace = parseRequestFaceIndex(spec.faceIndex);
    if (!parsedFace.ok) return null;
    const allowSizeMismatch = opts.allowSizeMismatch === true;
    const allowLsMismatch = opts.allowLetterSpacingMismatch === true;
    const familyFaces = targetFace ? this._facesOfFamily(targetFace) : [];
    const fallbackFace = this._activeFace && !this._activeFace.retired ? this._activeFace : null;
    const fallbackWeight = fallbackFace ? resolveFaceWeight(fallbackFace) : 400;
    const hasWeightRequest = spec.fontWeight !== undefined && spec.fontWeight !== null;
    const hasStyleRequest = spec.fontStyle !== undefined && spec.fontStyle !== null;
    const wantedWeight = hasWeightRequest
      ? normalizeRequestedWeight(spec.fontWeight, fallbackWeight)
      : (hasStyleRequest ? 400 : null);
    const wantedStyle = normalizeRequestedStyle(spec.fontStyle);
    const eligible = [];
    for (const b of candidates) {
      if (!b || b.retired) continue;
      if (targetFace && b.face !== targetFace && !familyFaces.includes(b.face)) continue;
      if (!allowCrossKey && fontKeyId !== undefined && b.fontKeyId !== fontKeyId) continue;
      if (parsedFace.value !== undefined && parsedFace.value !== b.faceIndex) continue;
      if (spec.fontHash !== undefined && spec.fontHash !== null && !hashValuesEqual(spec.fontHash, b.fontHash)) continue;
      const reqFaceDigest = this._requestFaceDigest(spec);
      if (reqFaceDigest !== null && !this._requestDigestMatches(spec, this._bindingDigest(b))) continue;
      if (spec.metricAlgoVersion !== undefined && String(spec.metricAlgoVersion) !== String(b.metricAlgoVersion)) continue;

      const reqSizeRaw = spec.fontSizePx !== undefined ? spec.fontSizePx : spec.fontSize;
      const coercedSize = reqSizeRaw !== undefined ? coerceRequestFontSizePx(reqSizeRaw) : undefined;
      if (reqSizeRaw !== undefined && !allowSizeMismatch && (!coercedSize.ok || Math.abs(coercedSize.value - b.fontSizePx) >= 1e-4)) continue;
      if (spec.letterSpacingPx !== undefined || spec.letterSpacing !== undefined) {
        if (!allowLsMismatch) {
          const lsPx = letterSpacingInPx(resolveLetterSpacingRaw(spec, 0), b.fontSizePx);
          if (!Number.isFinite(lsPx) || Math.abs(lsPx - b.letterSpacingPx) > 1e-6) continue;
        }
      }
      if (spec.fontKerning !== undefined || spec.includeKerning !== undefined || spec.kerning !== undefined) {
        const reqKern = normalizeFontKerningInput(spec, b.fontKerning);
        if (reqKern !== b.fontKerning) continue;
      }
      eligible.push(b);
    }
    if (eligible.length === 0) return null;
    if (wantedWeight === null) {
      return eligible.find((b) => b === active) || eligible[0];
    }
    const styleOrder = stylePreferenceOrder(wantedStyle);
    const weightOrder = weightPreferenceOrder(eligible.map((b) => this._bindingFaceWeight(b)), wantedWeight);
    const compareBindings = (a, b) => {
      const styleDelta = styleOrder.indexOf(this._bindingFaceStyle(a)) - styleOrder.indexOf(this._bindingFaceStyle(b));
      if (styleDelta !== 0) return styleDelta;
      const weightDelta = weightOrder.indexOf(this._bindingFaceWeight(a)) - weightOrder.indexOf(this._bindingFaceWeight(b));
      if (weightDelta !== 0) return weightDelta;
      const faceDelta = Number((a.face && a.face.faceIndex) || 0) - Number((b.face && b.face.faceIndex) || 0);
      if (faceDelta !== 0) return faceDelta;
      const activeDelta = (b === active ? 1 : 0) - (a === active ? 1 : 0);
      if (activeDelta !== 0) return activeDelta;
      return 0;
    };
    return eligible.slice().sort(compareBindings)[0] || null;
  }

  get authorityDescriptor() {
    return this.authorityId;
  }

  getAdvance(codePoint, fontSpec = {}) {
    const { binding } = this._resolveBindingForRequest(fontSpec, { fontSpecMustMatch: false });
    if (!binding) return undefined;
    return binding.getBaseAdvance(codePoint);
  }

  resolveBaseAdvance(fontKeyId, codePoint) {
    if (codePoint === undefined) return this.getAdvance(fontKeyId, {});
    return this.getBaseAdvanceFor(fontKeyId, codePoint);
  }

  getBaseAdvanceFor(fontKeyId, codePoint) {
    const { binding } = this._resolveBindingForRequest({ fontKeyId }, { fontSpecMustMatch: false });
    if (!binding) return undefined;
    return binding.getBaseAdvance(codePoint);
  }

  getCharAdvance(fontKeyId, codePoint) {
    return this.getBaseAdvanceFor(fontKeyId, codePoint);
  }

  getKerning(a, b, c) {
    const left = c !== undefined ? b : a;
    const right = c !== undefined ? c : b;
    const fontKeyId = c !== undefined ? a : (this._activeBinding ? this._activeBinding.fontKeyId : 0);
    return this.getKerningFor(fontKeyId, left, right);
  }

  getKerningFor(fontKeyId, left, right) {
    const { binding } = this._resolveBindingForRequest({ fontKeyId }, { fontSpecMustMatch: false });
    if (!binding) return 0;
    return binding.getKern(left, right);
  }

  get hasKerning() {
    return this._activeBinding ? kerningEnabledFromMode(this._activeBinding.fontKerning) : false;
  }

  createAdvanceCache(options = {}) {
    const { binding, error } = this._resolveBindingForRequest(options.fontSpec || options, options);
    if (!binding) throw new FontAuthorityError('createAdvanceCache: no bound font authority source', error ? error.reasonCode : REJECT_REASONS.FONT_NOT_BOUND);
    return createAdvanceCache({
      ...options,
      fontKeyId: binding.fontKeyId,
      generation: makeGenerationView(this),
      advanceResolver: (_fk, cp) => binding.getBaseAdvance(cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (_fk, l, r) => binding.getKern(l, r),
      advanceTable: null,
    });
  }

  toPenRunSpec(text, options = {}) {
    const { binding, error } = this._resolveBindingForRequest(options.fontSpec || options, options);
    if (!binding) {
      return {
        text: text == null ? '' : String(text),
        advancesRef: null,
        fontKeyId: options.fontKeyId !== undefined ? options.fontKeyId : 0,
        fontGenerationMismatch: true,
        authorityReasonCode: error ? error.reasonCode : REJECT_REASONS.FONT_NOT_BOUND,
        needsLayout: true,
      };
    }
    const ref = binding.provider.advancesRef;
    return {
      text: text == null ? '' : String(text),
      fontKeyId: binding.fontKeyId,
      advancesRef: ref,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: ref.kerningResolver,
      letterSpacing: binding.letterSpacingPx,
      advancesIncludeLetterSpacing: false,
      metricsRev: this._controller.metricsRev,
      epoch: this._generation,
      fontGeneration: this._generation,
      fontProfileHash: binding.fontProfileHash || undefined,
      prebakedVerified: true,
    };
  }

  _penFailureResult(text, fontSpec, extra, error) {
    const code = error && error.reasonCode ? error.reasonCode : REJECT_REASONS.FONT_NOT_BOUND;
    const pen = penRun({
      text,
      fontKeyId: extra.fontKeyId !== undefined ? extra.fontKeyId : (fontSpec.fontKeyId !== undefined ? fontSpec.fontKeyId : 0),
      advancesRef: null,
      letterSpacing: 0,
      whiteSpace: extra.whiteSpace !== undefined ? extra.whiteSpace : (fontSpec.whiteSpace || 'nowrap'),
      direction: extra.direction !== undefined ? extra.direction : fontSpec.direction,
      textAlign: extra.textAlign || fontSpec.textAlign || 'left',
      lineHeight: extra.lineHeight !== undefined ? extra.lineHeight : (fontSpec.lineHeight || 0),
      x: extra.x || 0,
      metricsRev: this._controller.metricsRev,
      epoch: this._generation,
      fontGeneration: this._generation,
      fontGenerationMismatch: true,
      intrinsicWidthIsolation: extra.intrinsicWidthIsolation !== undefined ? extra.intrinsicWidthIsolation : true,
    });
    pen.fastPath = false;
    pen.needsLayout = true;
    pen.tier = 2;
    pen.reason = code;
    pen.layoutReason = code;
    pen.authorityReasonCode = code;
    return pen;
  }

  penRun(textOrSpec, maybeFontSpec, maybeOptions) {
    const { text, mergedSpec, extraOpts } = normalizePenRunCallArgs(textOrSpec, maybeFontSpec, maybeOptions);
    const { binding, error } = this._resolveBindingForRequest(mergedSpec, { ...extraOpts, ...mergedSpec, fontSpecMustMatch: false });
    if (!binding) return this._penFailureResult(text, mergedSpec, extraOpts, error);
    return this._runPenForBinding(binding, text, extraOpts);
  }

  _runPenForBinding(binding, text, extra = {}) {
    const ref = binding.provider.advancesRef;
    const value = text == null ? '' : String(text);
    return penRun({
      text: value,
      fontKeyId: binding.fontKeyId,
      advancesRef: ref,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: ref.kerningResolver,
      letterSpacing: binding.letterSpacingPx,
      advancesIncludeLetterSpacing: false,
      lineHeight: extra.lineHeight !== undefined ? Number(extra.lineHeight) : Number(binding.lineHeight || binding.fontSizePx * 1.2),
      ascent: extra.ascent !== undefined ? extra.ascent : binding.fontMetrics.ascent,
      baselineY: extra.baselineY !== undefined ? extra.baselineY : binding.fontMetrics.ascent,
      x: extra.x !== undefined ? extra.x : 0,
      textAlign: extra.textAlign ?? 'left',
      whiteSpace: extra.whiteSpace ?? 'nowrap',
      direction: extra.direction,
      intrinsicWidthIsolation: extra.intrinsicWidthIsolation !== undefined ? extra.intrinsicWidthIsolation : true,
      metricsRev: this._controller.metricsRev,
      epoch: this._generation,
      fontGeneration: this._generation,
      fontProfileHash: binding.fontProfileHash || undefined,
      prebakedVerified: true,
      fontGenerationMismatch: false,
      metricsRevMismatch: false,
      fontProfileMismatch: false,
      out: extra.out,
      fixedWidth: extra.fixedWidth,
      availWidth: extra.availWidth,
      hasFirstLine: extra.hasFirstLine,
    });
  }

  measureSlotText(slotSpec, text, deps = {}) {
    const slot = isPlainRecord(slotSpec) ? slotSpec : {};
    const value = text !== undefined ? text : (slot.text != null ? slot.text : '');
    const mergedSpec = mergeSlotRequestSpec(slot, deps);
    const { binding, error } = this._resolveBindingForRequest(mergedSpec, { ...deps, ...mergedSpec, fontSpecMustMatch: false });

    if (!binding) {
      const code = (error && (error.reasonCode || error.code)) || REJECT_REASONS.FONT_NOT_BOUND;
      return {
        tier: 2,
        fastPath: false,
        needsLayout: true,
        reason: code,
        layoutReason: code,
        authorityReasonCode: code,
        usedMeasureText: false,
        width: NaN,
        lineCount: 0,
        firstLineWidth: NaN,
        baseline: 0,
        fontKeyId: binding ? binding.fontKeyId : (mergedSpec.fontKeyId !== undefined ? mergedSpec.fontKeyId : 0),
        metricsRev: this._controller.metricsRev,
        pen: null,
        delta: null,
        penDelta: null,
      };
    }

    const generationNow = this._generation;
    const metricsRevNow = this._controller.metricsRev;
    const ref = binding.provider.advancesRef;
    const includeKern = binding.fontKerning !== 'none' && kerningEnabledFromMode(binding.fontKerning);

    const slotForM26 = {
      ...slot,
      // Execution metric fields are FORCED from the resolved binding (never stale slot fields).
      fontKeyId: binding.fontKeyId,
      advancesRef: ref,
      advanceProvider: undefined,
      providerKind: undefined,
      advanceProviderKind: undefined,
      advanceResolverArg: 'fontKeyId_cp',
      advanceProviderArg: undefined,
      kerningResolver: includeKern ? ref.kerningResolver : undefined,
      kerningTable: undefined,
      kerning: undefined,
      letterSpacing: binding.letterSpacingPx,
      advancesIncludeLetterSpacing: false,
      letterSpacingIncluded: false,
      // R1 generation guards: preserve explicit caller slot generation/rev stamps, fill only when absent.
      fontGeneration: slot.fontGeneration !== undefined
        ? slot.fontGeneration
        : (slot.epoch !== undefined ? slot.epoch : generationNow),
      epoch: slot.epoch !== undefined
        ? slot.epoch
        : (slot.fontGeneration !== undefined ? slot.fontGeneration : generationNow),
      metricsRev: slot.metricsRev !== undefined ? slot.metricsRev : metricsRevNow,
      fontMetricsRev: slot.fontMetricsRev !== undefined ? slot.fontMetricsRev : undefined,
      fontProfileHash: slot.fontProfileHash !== undefined
        ? slot.fontProfileHash
        : (slot.profileHash !== undefined ? slot.profileHash : (binding.fontProfileHash || this._controller.fontProfileHash)),
      profileHash: undefined,
      usesStaticPrebaked: binding.sourceKind !== 'rust-font-shaper',
      prebakedVerified: true,
    };
    const mergedDeps = { ...deps };
    delete mergedDeps.advancesRef;
    delete mergedDeps.advanceTable;
    delete mergedDeps.advanceProvider;
    if (deps.epoch === undefined && deps.controller === undefined && deps.generation === undefined && deps.generationController === undefined) {
      mergedDeps.epoch = generationNow;
    }
    if (deps.metricsRev === undefined) mergedDeps.metricsRev = metricsRevNow;
    if (deps.fontProfileHash === undefined) mergedDeps.fontProfileHash = this._controller.fontProfileHash || slotForM26.fontProfileHash;
    return measureSlotText(slotForM26, value, mergedDeps);
  }

  createTextAdvanceProvider(slotSpecOrResolver = {}, deps = {}) {
    return createTextAdvanceProvider(slotSpecOrResolver, { ...deps, generation: this._controller, epoch: this._generation, metricsRev: this._controller.metricsRev });
  }

  routeFor(text, fontSpec = {}, options = {}) {
    this._stats.routeDecisions += 1;
    const mergedReqSpec = mergeRequestFontSpec(fontSpec, isPlainRecord(fontSpec) && isPlainRecord(fontSpec.fontSpec) ? fontSpec : null, options);
    const execOpts = mergeExecutionOptions(fontSpec, null, options);
    const { binding, error } = this._resolveBindingForRequest(mergedReqSpec, { ...execOpts, ...mergedReqSpec, fontSpecMustMatch: false });
    const opts = { ...execOpts };
    const spec = { ...execOpts, ...mergedReqSpec };
    const mergedFontSpec = { ...spec };
    if (execOpts.fontBytes && !mergedFontSpec.fontBytes) mergedFontSpec.fontBytes = execOpts.fontBytes;

    // If a hard request constraint (hash/algo/size/kern/identity) explicitly failed to resolve, never
    // silently route as L1. FONT_NOT_BOUND only falls through when the caller stated no binding
    // constraint at all: routeFor doubles as a stateless shaping classifier, and an unconstrained
    // request on an unbound authority keeps its pure shape classification. Any explicit identity
    // (fontKeyId/fontKey/fontFamily) or hash/algo/face constraint that failed to resolve rejects.
    const hasExplicitBindingConstraint = (
      mergedReqSpec.fontKeyId !== undefined
      || mergedReqSpec.fontKey !== undefined
      || mergedReqSpec.fontFamily !== undefined
      || mergedReqSpec.fontHash !== undefined
      || mergedReqSpec.fontFaceDigest !== undefined
      || mergedReqSpec.fontFingerprint !== undefined
      || mergedReqSpec.metricAlgoVersion !== undefined
      || mergedReqSpec.faceIndex !== undefined
    );
    if (!binding && error && error.reasonCode && (error.reasonCode !== REJECT_REASONS.FONT_NOT_BOUND || hasExplicitBindingConstraint)) {
      return {
        route: 'l2-layout-fallback',
        reasonCode: error.reasonCode || 'FONT_REQUEST_MISMATCH',
        reason: error.reasonCode || 'FONT_REQUEST_MISMATCH',
        needsAdvancedShaping: true,
        tier: 2,
        rejected: true,
      };
    }

    if (binding) {
      if (opts.hasLiga === undefined && spec.hasLiga === undefined) {
        opts.hasLiga = binding.hasLigaKnown ? binding.hasLiga : undefined;
      }
      if (opts.knowsKernPair === undefined) {
        opts.knowsKernPair = (l, r) => binding.getKern(l, r) !== 0;
      }
      if (opts.supportsKernDisable === undefined) {
        opts.supportsKernDisable = binding.supportsKernDisable !== false;
      }
      if (spec.fontSizePx === undefined && spec.fontSize === undefined) spec.fontSizePx = binding.fontSizePx;
      if (spec.fontKerning === undefined && spec.includeKerning === undefined) spec.fontKerning = binding.fontKerning;
      if (spec.letterSpacingPx === undefined && spec.letterSpacing === undefined) spec.letterSpacingPx = binding.letterSpacingPx;
    }

    if (opts.hasLiga === undefined && mergedFontSpec.fontBytes && isByteSource(mergedFontSpec.fontBytes)) {
      const fi = spec.faceIndex !== undefined ? Number(spec.faceIndex) : (binding ? binding.faceIndex : 0);
      opts.hasLiga = hasLigaFeature(toByteView(mergedFontSpec.fontBytes), fi);
    }

    const decision = resolveShapingRoute(text, spec, opts);
    if (decision.route === L1_ROUTE) this._stats.l1RouteCount += 1;
    else this._stats.fallbackRouteCount += 1;
    return decision;
  }

  classifyShaping(text, fontSpec = {}, options = {}) {
    return this.routeFor(text, fontSpec, options);
  }

  needsAdvancedShaping(text, fontSpec = {}, options = {}) {
    return this.routeFor(text, fontSpec, options).needsAdvancedShaping;
  }

  _failBuildTextBundle(throwOnError, code, message, extra = {}) {
    if (throwOnError === true) {
      throw new FontAuthorityError(message || code, code, extra);
    }
    return { ok: false, bound: false, reasonCode: code, code, reason: code, message, advances: [], ...extra };
  }

  _fallbackAdvanceFromAuthoritySource(binding, cp) {
    const face = (binding.face && !binding.retired) ? binding.face : (this._activeFace || null);
    if (!face) return undefined;
    try {
      const shaper = this._ensureFaceOpened(face, binding.fontSizePx);
      const v = shaper.getAdvance(cp);
      if (typeof v === 'number' && Number.isFinite(v)) return { advance: Math.fround(v), source: 'font-shaper-authority-fallback' };
    } catch {
      return undefined;
    }
    return undefined;
  }

  buildTextBundle(text, fontSpec = {}, options = {}) {
    const value = text == null ? '' : String(text);
    const throwOnError = options.throwOnError === true;
    const mergedSpec = mergeRequestFontSpec(fontSpec, isPlainRecord(fontSpec) && isPlainRecord(fontSpec.fontSpec) ? fontSpec : null, options);
    const execOpts = mergeExecutionOptions(fontSpec, null, options);
    const { binding, error } = this._resolveBindingForRequest(mergedSpec, { ...execOpts, ...mergedSpec, fontSpecMustMatch: false });
    if (!binding) {
      const code = error ? error.reasonCode : REJECT_REASONS.FONT_NOT_BOUND;
      return this._failBuildTextBundle(throwOnError, code, `FontMetricsAuthority.buildTextBundle: no matching font authority source (${code})`);
    }

    const whiteSpace = execOpts.whiteSpace ?? 'nowrap';
    const textAlign = execOpts.textAlign ?? 'left';
    const direction = execOpts.direction;
    const lineHeightPx = Math.fround(Number(execOpts.lineHeight !== undefined ? execOpts.lineHeight : (binding.lineHeight || binding.fontSizePx * 1.2)));

    const pen = this._runPenForBinding(binding, value, {
      ...execOpts,
      lineHeight: lineHeightPx,
      whiteSpace,
      textAlign,
      direction,
      x: 0,
    });

    const n = pen.count;
    const steps = new Array(n);
    const missingGlyphFallbacks = [];
    let missingWithoutSource = null;
    for (let i = 0; i < n; i += 1) {
      const cp = pen.codePoints[i];
      let base = binding.getBaseAdvance(cp);
      if (base === undefined || base === null || !Number.isFinite(base)) {
        const fallback = this._fallbackAdvanceFromAuthoritySource(binding, cp);
        if (fallback) {
          base = fallback.advance;
          missingGlyphFallbacks.push({ index: i, codePoint: cp, advance: base, source: fallback.source });
        } else {
          missingWithoutSource = { index: i, codePoint: cp };
          break;
        }
      }
      const nextKern = i + 1 < n ? binding.getKern(cp, pen.codePoints[i + 1]) : 0;
      steps[i] = Math.fround(Math.fround(Math.fround(base) + Math.fround(binding.letterSpacingPx)) + Math.fround(nextKern));
    }

    if (missingWithoutSource) {
      const cp = missingWithoutSource.codePoint;
      return this._failBuildTextBundle(
        throwOnError,
        REJECT_REASONS.ADVANCE_MISSING,
        `FontMetricsAuthority.buildTextBundle: missing advance for codePoint U+${cp.toString(16).toUpperCase()} at index ${missingWithoutSource.index}; refusing to emit zero-width glyph advance`,
        { codePoint: cp, missingIndex: missingWithoutSource.index, missingCodePoints: [cp] },
      );
    }

    const width = sumStepsF32(steps);
    const fmBase = binding.fontMetrics || { ascent: binding.fontSizePx * 0.8, descent: binding.fontSizePx * 0.2, normalLineHeight: binding.fontSizePx * 1.2 };
    const normalLineHeight = Math.fround(fmBase.normalLineHeight || lineHeightPx);
    const ascent = Math.fround(fmBase.ascent || binding.fontSizePx * 0.8);
    const descent = Math.fround(fmBase.descent !== undefined ? fmBase.descent : binding.fontSizePx * 0.2);
    const lineBoxHeight = Math.fround(lineHeightPx);
    const halfLeading = (lineBoxHeight - normalLineHeight) / 2;
    const lineAscent = Math.fround(halfLeading + ascent);
    const metricsRev = this._controller.metricsRev;
    const fontMetrics = {
      ascent,
      descent,
      strutAscent: ascent,
      normalLineHeight,
      lineAscent,
      lineBoxHeight,
      primaryNormalLineHeight: lineBoxHeight,
      primaryLineAscent: lineAscent,
    };
    const inlineEntry = {
      kind: 'text',
      width,
      ascent,
      descent,
      normalLineHeight,
      trimWidth: width,
      strutAscent: ascent,
      text: value,
      textOffset: 0,
      advances: steps,
      lineAscent,
      lineBoxHeight,
      advanceOnly: false,
      naturalLineHeight: normalLineHeight,
      firstLine: null,
    };
    const bundle = {
      ok: true,
      text: value,
      inline: options.includeInline === false ? null : [inlineEntry],
      textMetrics: {
        width,
        ascent,
        descent,
        normalLineHeight,
        xHeight: Math.fround(ascent * 0.5),
        strutAscent: ascent,
        lineAscent,
        lineBoxHeight,
      },
      fontMetrics,
      advances: steps,
      width,
      naturalWidth: width,
      metricsRev,
      fontKey: binding.fontKey,
      fontKeyId: binding.fontKeyId,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      fontHash: binding.fontHash,
      fontProfileHash: binding.fontProfileHash || undefined,
      fontGeneration: this._generation,
      epoch: this._generation,
      authorityId: binding.authorityId,
      penX: Array.from(pen.x.subarray(0, n)),
      pen,
      fastPath: pen.fastPath,
      needsLayout: pen.needsLayout || !pen.fastPath,
      whiteSpace,
      direction: direction || 'ltr',
      textAlign,
      missingGlyphFallbacks,
      usedFontShaperFallback: missingGlyphFallbacks.length > 0,
    };

    if (options.validate !== false) {
      normalizeTextBundle(bundle);
      encodeTextBundle(bundle);
    }
    return bundle;
  }

  buildPenInstancePlan(text, fontSpec = {}, options = {}) {
    this._stats.penPlanCalls += 1;
    const value = text == null ? '' : String(text);
    const mergedSpec = mergeRequestFontSpec(fontSpec, isPlainRecord(fontSpec) && isPlainRecord(fontSpec.fontSpec) ? fontSpec : null, options);
    const opts = mergeExecutionOptions(fontSpec, null, options);
    const spec = { ...opts, ...mergedSpec };
    const tolerancePx = opts.tolerancePx !== undefined ? assertTolerancePx(opts.tolerancePx) : this.defaultTolerancePx;

    const routeDecision = opts.skipRouteCheck === true
      ? { route: L1_ROUTE, reasonCode: 'route-check-skipped', needsAdvancedShaping: false }
      : this.routeFor(value, mergedSpec, { ...opts, skipRouteMismatch: false });

    const { binding, error } = this._resolveBindingForRequest(mergedSpec, { ...opts, ...mergedSpec, fontSpecMustMatch: false });
    if (!binding) {
      const code = error ? error.reasonCode : REJECT_REASONS.FONT_NOT_BOUND;
      return {
        ok: false,
        coherent: false,
        rejected: true,
        reasonCode: code,
        code,
        message: error && error.message ? error.message : code,
        route: routeDecision.route,
        routeDecision,
        needsAdvancedShaping: routeDecision.needsAdvancedShaping,
        maxAdvanceDeltaPx: Infinity,
        fontKeyId: spec.fontKeyId !== undefined ? spec.fontKeyId : 0,
        fontHash: spec.fontHash,
        authorityId: null,
        advances: [],
        penX: [],
        penRunX: [],
        texInstanceX: [],
        texRectX: [],
        instanceX: [],
      };
    }

    if (routeDecision.route !== L1_ROUTE && opts.strictRoute === true) {
      return {
        ok: false,
        coherent: false,
        rejected: true,
        reasonCode: routeDecision.reasonCode || REJECT_REASONS.NEEDS_ADVANCED_SHAPING,
        route: routeDecision.route,
        routeDecision,
        needsAdvancedShaping: routeDecision.needsAdvancedShaping !== false,
        maxAdvanceDeltaPx: Infinity,
        fontKeyId: binding.fontKeyId,
        fontHash: binding.fontHash,
        authorityId: binding.authorityId,
        advances: [],
        penX: [],
        texInstanceX: [],
        texRectX: [],
      };
    }

    const xBox = Number(opts.x !== undefined ? opts.x : (spec.x !== undefined ? spec.x : 0)) || 0;
    const fontSizePx = binding.fontSizePx;
    const lineHeightPx = Number(opts.lineHeightPx !== undefined ? opts.lineHeightPx : (spec.lineHeightPx !== undefined ? spec.lineHeightPx : (spec.lineHeight !== undefined ? spec.lineHeight : (binding.lineHeight || fontSizePx * 1.2))));
    const baselineY = Number(opts.baselineY !== undefined ? opts.baselineY : (spec.baselineY !== undefined ? spec.baselineY : binding.fontMetrics.ascent));
    const whiteSpace = opts.whiteSpace ?? spec.whiteSpace ?? 'nowrap';
    const textAlign = opts.textAlign ?? spec.textAlign ?? 'left';
    const direction = opts.direction ?? spec.direction;

    const pen = this._runPenForBinding(binding, value, {
      fontSizePx,
      lineHeight: lineHeightPx,
      baselineY,
      x: xBox,
      textAlign,
      whiteSpace,
      direction,
      fixedWidth: opts.fixedWidth !== undefined ? opts.fixedWidth : true,
      availWidth: opts.availWidth !== undefined ? opts.availWidth : spec.availWidth,
      intrinsicWidthIsolation: opts.intrinsicWidthIsolation !== undefined ? opts.intrinsicWidthIsolation : true,
    });

    const textBundle = this.buildTextBundle(value, {
      fontKeyId: binding.fontKeyId,
      fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      fontKerning: binding.fontKerning,
      lineHeight: lineHeightPx,
      whiteSpace,
      textAlign,
      direction,
    }, {
      strict: false,
      lineHeight: lineHeightPx,
      whiteSpace,
      textAlign,
      direction,
    });

    if (!textBundle || textBundle.ok === false) {
      const code = textBundle && textBundle.reasonCode ? textBundle.reasonCode : REJECT_REASONS.ADVANCE_MISSING;
      return {
        ok: false,
        coherent: false,
        reasonCode: code,
        code,
        message: textBundle && textBundle.message ? textBundle.message : code,
        route: routeDecision.route,
        routeDecision,
        needsAdvancedShaping: routeDecision.needsAdvancedShaping,
        maxAdvanceDeltaPx: Infinity,
        fontKeyId: binding.fontKeyId,
        fontHash: binding.fontHash,
        authorityId: binding.authorityId,
        advances: [],
        penX: [],
        penRunX: Array.from(pen.x),
        texInstanceX: [],
        texRectX: [],
      };
    }

    if (pen.needsLayout || !pen.fastPath) {
      if (opts.strictRoute === true) {
        return {
          ok: false,
          coherent: false,
          rejected: true,
          reasonCode: pen.reason || 'PEN_NEEDS_LAYOUT',
          route: routeDecision.route,
          routeDecision,
          needsAdvancedShaping: routeDecision.needsAdvancedShaping || true,
          maxAdvanceDeltaPx: Infinity,
          fontKeyId: binding.fontKeyId,
          fontHash: binding.fontHash,
          authorityId: binding.authorityId,
          advances: [],
          penX: [],
          penRunX: Array.from(pen.x),
          texInstanceX: [],
          texRectX: [],
        };
      }
    }

    const advances = Array.from(textBundle.advances);
    const n = advances.length;
    const layoutPenX = new Array(n);
    let penPos = 0;
    const originX = Math.fround(xBox);
    for (let i = 0; i < n; i += 1) {
      layoutPenX[i] = Math.fround(originX + penPos);
      penPos = Math.fround(penPos + Math.fround(advances[i]));
    }

    const penRunX = Array.from(pen.x.subarray(0, n));
    const penRunWidths = Array.from(pen.widths.subarray(0, n));
    const penRunStepOrigins = Array.from(pen.stepOrigins.subarray(0, n));
    const penRunAdvances = penRunStepOrigins;

    const glyphProvider = this._createM53GlyphProvider(binding, spec, opts, pen);
    const maxGlyphs = Math.max(64, n + 16, opts.maxGlyphs || 0);
    const packSlotByteOffset = opts.slotByteOffsetInPool !== undefined
      ? Number(opts.slotByteOffsetInPool)
      : (spec.slotByteOffsetInPool !== undefined ? Number(spec.slotByteOffsetInPool) : 0);
    if (!Number.isInteger(packSlotByteOffset) || packSlotByteOffset < 0 || packSlotByteOffset % 4 !== 0) {
      return {
        ok: false,
        coherent: false,
        reasonCode: 'INVALID_SLOT_BYTE_OFFSET',
        message: `slotByteOffsetInPool must be a non-negative 4-byte aligned integer, got ${packSlotByteOffset}`,
        route: routeDecision.route,
        routeDecision,
        fontKeyId: binding.fontKeyId,
        fontHash: binding.fontHash,
        authorityId: binding.authorityId,
        advances,
        penX: layoutPenX,
        penRunX,
        texInstanceX: [],
        texRectX: [],
      };
    }

    const neededFloats = Math.ceil((packSlotByteOffset + maxGlyphs * TEX_STRIDE) / 4) + TEX_FLOATS;
    let packTarget = opts.targetF32 || opts.target || null;
    if (packTarget && !(packTarget instanceof Float32Array)) {
      if (packTarget instanceof ArrayBuffer) packTarget = new Float32Array(packTarget);
      else if (packTarget.f32 instanceof Float32Array) packTarget = packTarget.f32;
    }
    if (!packTarget || packTarget.length < neededFloats) {
      const nextTarget = new Float32Array(Math.max(neededFloats, packTarget ? packTarget.length : 0));
      if (packTarget) nextTarget.set(packTarget.subarray(0, Math.min(packTarget.length, nextTarget.length)));
      packTarget = nextTarget;
    }

    const packRunSpec = {
      text: value,
      x: xBox,
      baselineY,
      y: baselineY,
      yIsBaseline: true,
      fontKeyId: binding.fontKeyId,
      fontSizePx,
      lineHeightPx,
      letterSpacingPx: binding.letterSpacingPx,
      sizeBucketPx: glyphProvider.effectiveSizeBucketPx,
      advancesIncludeLetterSpacing: false,
      align: 'left',
      textAlign: 'left',
    };

    const useSlotPacker = opts.packerMode !== 'packTextRun';
    let slotPackerResult = null;
    let slotPacker = opts.slotPacker || null;
    let packRunResult = null;
    let packed = null;
    let slotLocalFloatOffset = packSlotByteOffset / 4;

    if (useSlotPacker) {
      if (!slotPacker) {
        slotPacker = createTextSlotPacker({
          slotByteOffsetInPool: packSlotByteOffset,
          poolByteOffset: 0,
          fixedWidthPx: opts.fixedWidthPx !== undefined ? opts.fixedWidthPx : 0,
          maxGlyphs,
          target: packTarget,
          glyphProvider,
          fontKeyId: binding.fontKeyId,
          fontSizePx,
          lineHeightPx,
          letterSpacingPx: binding.letterSpacingPx,
          sizeBucketPx: glyphProvider.effectiveSizeBucketPx,
          align: 'left',
          x: xBox,
          y: baselineY,
          yIsBaseline: true,
          baselineY,
          ascent: binding.fontMetrics.ascent,
        });
      }
      slotPackerResult = slotPacker.update(value, {
        target: packTarget,
        x: xBox,
        baselineY,
        y: baselineY,
        fontKeyId: binding.fontKeyId,
        sizeBucketPx: glyphProvider.effectiveSizeBucketPx,
      });
      packed = slotPackerResult && slotPackerResult.pack ? slotPackerResult.pack : null;
      if (slotPacker.f32 && typeof slotPacker._localFloatOffset === 'number') {
        slotLocalFloatOffset = slotPacker._localFloatOffset;
      } else if (packed && typeof packed.startFloatIndex === 'number') {
        slotLocalFloatOffset = packed.startFloatIndex;
      }
    } else {
      packRunResult = packTextRun(packRunSpec, glyphProvider, {
        targetF32: packTarget,
        localByteOffset: packSlotByteOffset,
        byteOffset: packSlotByteOffset,
        clearTail: true,
      });
      packed = packRunResult;
      slotLocalFloatOffset = typeof packed.startFloatIndex === 'number' ? packed.startFloatIndex : (packSlotByteOffset / 4);
    }

    const sourceF32 = (useSlotPacker && slotPacker.f32)
      || (packed && packed.f32)
      || packTarget;
    const unifiedView = sourceF32.subarray(slotLocalFloatOffset, slotLocalFloatOffset + n * TEX_FLOATS);

    const texInstanceX = [];
    const texRectX = [];
    const texRect = [];
    const texPenOriginX = [];
    const bearingXOffsets = [];
    for (let i = 0; i < n; i += 1) {
      const base = i * TEX_FLOATS + T_OFFSETS.RECT + T_INDEX.X0;
      const x0 = unifiedView[base];
      const x1 = unifiedView[base + 2];
      texInstanceX.push(x0);
      texRectX.push(x0);
      texRect.push([x0, unifiedView[base + 1], x1, unifiedView[base + 3]]);
      const bearingX = glyphProvider.bearingByCp.has(pen.codePoints[i])
        ? glyphProvider.bearingByCp.get(pen.codePoints[i])
        : (glyphProvider.bearingByCp.has(i) ? glyphProvider.bearingByCp.get(i) : glyphProvider.defaultBearingX);
      bearingXOffsets.push(bearingX);
      texPenOriginX.push(Math.fround(x0 - bearingX));
    }

    let maxAdvanceDeltaPx = 0;
    let maxPenRunDeltaPx = 0;
    let maxRawTexDeltaPx = 0;
    let maxAdvanceStepDeltaPx = 0;
    let bearingExact = true;
    const perGlyphDelta = [];
    for (let i = 0; i < n; i += 1) {
      const dLayout = Math.abs(texPenOriginX[i] - layoutPenX[i]);
      const dPenRun = Math.abs(penRunX[i] - layoutPenX[i]);
      const dRaw = Math.abs(texInstanceX[i] - layoutPenX[i]);
      const dBearing = Math.abs(texInstanceX[i] - Math.fround(layoutPenX[i] + bearingXOffsets[i]));
      const dStep = Math.abs(advances[i] - penRunAdvances[i]);
      if (dBearing > 1e-4) bearingExact = false;
      if (dLayout > maxAdvanceDeltaPx) maxAdvanceDeltaPx = dLayout;
      if (dPenRun > maxPenRunDeltaPx) maxPenRunDeltaPx = dPenRun;
      if (dRaw > maxRawTexDeltaPx) maxRawTexDeltaPx = dRaw;
      if (dStep > maxAdvanceStepDeltaPx) maxAdvanceStepDeltaPx = dStep;
      perGlyphDelta.push(dLayout);
    }

    const nonL1Route = routeDecision.route !== L1_ROUTE;
    const nonL1Pen = Boolean(pen.needsLayout || !pen.fastPath || pen.tier !== 1 || (pen.lineCount !== undefined && pen.lineCount > 1));
    const coherent = !nonL1Route
      && !nonL1Pen
      && maxAdvanceDeltaPx <= tolerancePx
      && maxPenRunDeltaPx <= tolerancePx
      && maxAdvanceStepDeltaPx <= tolerancePx
      && bearingExact;

    const toleranceOk = maxAdvanceDeltaPx <= tolerancePx && maxPenRunDeltaPx <= tolerancePx;

    if (!coherent && (opts.strict === true || opts.strictCoherence === true)) {
      const failCode = maxAdvanceDeltaPx > tolerancePx || maxPenRunDeltaPx > tolerancePx
        ? 'COHERENCE_DELTA_EXCEEDED'
        : (nonL1Route ? routeDecision.reasonCode : (nonL1Pen ? (pen.reason || 'PEN_NEEDS_LAYOUT') : 'BEARING_MISMATCH'));
      return {
        ok: false,
        coherent: false,
        rejected: true,
        reasonCode: failCode,
        code: failCode,
        message: `pen/instance coherence gate failed (maxAdvanceDeltaPx=${maxAdvanceDeltaPx}, tolerancePx=${tolerancePx}, route=${routeDecision.route})`,
        route: routeDecision.route,
        routeDecision,
        maxAdvanceDeltaPx,
        maxPenRunDeltaPx,
        maxRawTexDeltaPx,
        maxAdvanceStepDeltaPx,
        tolerancePx,
        advances,
        penX: layoutPenX,
        penRunX,
        texInstanceX,
        texRectX,
        fontKeyId: binding.fontKeyId,
        fontHash: binding.fontHash,
        authorityId: binding.authorityId,
      };
    }

    return {
      ok: true,
      coherent,
      coherenceReason: coherent ? 'ok' : (nonL1Route ? `route-not-l1:${routeDecision.reasonCode}` : (nonL1Pen ? `pen-needs-layout:${pen.reason}` : (toleranceOk ? 'bearing-or-step-mismatch' : 'advance-delta-exceeded'))),
      withinTolerance: toleranceOk,
      route: routeDecision.route,
      reasonCode: coherent ? routeDecision.reasonCode : (nonL1Route ? routeDecision.reasonCode : routeDecision.reasonCode),
      routeDecision,
      needsAdvancedShaping: routeDecision.needsAdvancedShaping || nonL1Route || nonL1Pen,
      tolerancePx,
      maxAdvanceDeltaPx,
      maxPenRunDeltaPx,
      maxPenInstanceDeltaPx: maxRawTexDeltaPx,
      maxRawTexDeltaPx,
      maxBearingOffsetPx: bearingXOffsets.reduce((m, v) => Math.max(m, Math.abs(v)), 0),
      maxAdvanceStepDeltaPx,
      perGlyphDelta,
      bearingOffsetsExact: bearingExact,
      bearingXOffsets,
      sizeBucketPx: glyphProvider.effectiveSizeBucketPx,
      advances,
      baseAdvances: advances.map((_, i) => binding.getBaseAdvance(pen.codePoints[i])),
      layoutPenX,
      penX: layoutPenX,
      penRunX,
      penRunWidths,
      penRunAdvances: penRunAdvances,
      stepOrigins: Array.from(pen.stepOrigins.subarray(0, n)),
      texInstanceX,
      texRectX,
      instanceX: texRectX,
      texPenOriginX,
      texRect,
      texInstances: unifiedView.slice(),
      texInstanceView: unifiedView,
      texSlotByteOffsetInPool: packSlotByteOffset,
      texSlotFloatOffset: slotLocalFloatOffset,
      texStride: TEX_STRIDE,
      texFloats: TEX_FLOATS,
      tOffsets: T_OFFSETS,
      tIndex: T_INDEX,
      textBundle,
      TextBundle: textBundle,
      pen,
      penRun: pen,
      fastPath: pen.fastPath,
      needsLayout: pen.needsLayout || !pen.fastPath || nonL1Route,
      pack: packed || packRunResult || slotPackerResult,
      slotPackerResult,
      slotPacker,
      packRunResult,
      advanceProvider: binding.provider,
      advancesRef: binding.provider.advancesRef,
      advanceCache: binding.advanceCache,
      fontKeyId: binding.fontKeyId,
      fontHash: binding.fontHash,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      fontKerning: binding.fontKerning,
      metricsRev: this._controller.metricsRev,
      epoch: this._generation,
      fontGeneration: this._generation,
      generation: this._generation,
      authorityId: binding.authorityId,
      width: pen.width,
      naturalWidth: pen.naturalWidth,
      count: n,
    };
  }

  // Width/UV contract note: T_RECT.x1 uses glyph widthPx while T_UV_RECT uses spanU; callers supplying
  // custom glyph records with both spanU and widthPx are responsible for keeping their texture-space
  // scale consistent. bearingX is read from the exact sizeBucketPx that M53 passes to getGlyph.
  _createM53GlyphProvider(binding, fontSpec, opts, pen) {
    const glyphTable = opts.glyphProvider
      || opts.glyphTable
      || opts.atlas
      || opts.glyphSource
      || fontSpec.glyphProvider
      || fontSpec.glyphTable
      || binding.glyphSource
      || null;

    const bearingXDefault = Number(opts.bearingX !== undefined ? opts.bearingX : (fontSpec.bearingX !== undefined ? fontSpec.bearingX : 0)) || 0;
    const bearingYDefaultRaw = opts.bearingY !== undefined ? opts.bearingY : (fontSpec.bearingY !== undefined ? fontSpec.bearingY : undefined);
    const glyphWidthScale = Number(opts.glyphWidthScale !== undefined ? opts.glyphWidthScale : (fontSpec.glyphWidthScale !== undefined ? fontSpec.glyphWidthScale : 1)) || 1;

    const sizeBucketExplicit = opts.sizeBucketPx !== undefined ? opts.sizeBucketPx : (fontSpec.sizeBucketPx !== undefined ? fontSpec.sizeBucketPx : undefined);
    const providerKerningMode = binding.fontKerning;
    const provider = {
      fontKeyId: binding.fontKeyId,
      defaultFontKeyId: binding.fontKeyId,
      advancesIncludeLetterSpacing: false,
      fontKerning: providerKerningMode,
      hasKerning: kerningEnabledFromMode(providerKerningMode),
      bearingByCp: new Map(),
      defaultBearingX: bearingXDefault,
      resolveBaseAdvance: function resolveBaseAdvance(fontKeyId, cp) {
        return binding.getBaseAdvance(typeof cp === 'number' ? cp : fontKeyId);
      },
      getCharAdvance: function getCharAdvance(fontKeyId, cp) {
        return binding.getBaseAdvance(typeof cp === 'number' ? cp : fontKeyId);
      },
      getAdvance: function getAdvance(a, b) {
        return binding.getBaseAdvance(b !== undefined ? b : a);
      },
      getKerning: function getKerning(left, right) {
        if (!kerningEnabledFromMode(providerKerningMode)) return 0;
        return binding.getKern(left, right);
      },
      kern: function kern(left, right) {
        if (!kerningEnabledFromMode(providerKerningMode)) return 0;
        return binding.getKern(left, right);
      },
      sizeBucketOf: (sizePx) => (glyphTable && typeof glyphTable.sizeBucketOf === 'function' ? glyphTable.sizeBucketOf(sizePx) : 0),
      getGlyph: (fontKeyId, cp, sizeBucketPx) => {
        const bucket = sizeBucketPx !== undefined ? Number(sizeBucketPx) : 0;
        let raw = null;
        if (glyphTable) {
          if (typeof glyphTable.getGlyph === 'function') raw = glyphTable.getGlyph(fontKeyId, cp, bucket);
          else if (typeof glyphTable.lookup === 'function') raw = glyphTable.lookup(fontKeyId, cp, bucket) || glyphTable.lookup(fontKeyId, cp, 0);
          else if (glyphTable instanceof Map || (typeof glyphTable.get === 'function' && typeof glyphTable.has === 'function')) {
            raw = glyphTable.has(cp) ? glyphTable.get(cp) : (glyphTable.get(String.fromCodePoint(cp)) || null);
          }
        }
        const baseAdv = binding.getBaseAdvance(cp);
        if (!Number.isFinite(baseAdv)) return null;
        const bx = raw && typeof raw === 'object' && Number.isFinite(Number(raw.bearingX))
          ? Number(raw.bearingX)
          : (raw && typeof raw === 'object' && Number.isFinite(Number(raw.bearingLeft))
            ? Number(raw.bearingLeft)
            : (raw && typeof raw === 'object' && Number.isFinite(Number(raw.anchorX)) ? -Number(raw.anchorX) : bearingXDefault));
        provider.bearingByCp.set(cp, bx);
        const fallbackHeight = Math.max(1, binding.fontSizePx);
        if (raw && typeof raw === 'object') {
          return {
            ...raw,
            advance: baseAdv,
            widthPx: raw.widthPx !== undefined ? Number(raw.widthPx) : (raw.w !== undefined ? Number(raw.w) : Math.max(0, baseAdv * glyphWidthScale)),
            heightPx: raw.heightPx !== undefined ? Number(raw.heightPx) : (raw.h !== undefined ? Number(raw.h) : fallbackHeight),
            bearingX: bx,
            bearingY: raw.bearingY !== undefined ? raw.bearingY : (bearingYDefaultRaw !== undefined ? Number(bearingYDefaultRaw) : -Math.fround(binding.fontMetrics.ascent || fallbackHeight)),
          };
        }
        const w = Math.max(0, baseAdv * glyphWidthScale);
        return {
          u0: 0,
          v0: 0,
          spanU: w / 1024,
          spanV: fallbackHeight / 1024,
          widthPx: w,
          heightPx: fallbackHeight,
          bearingX: bx,
          bearingY: bearingYDefaultRaw !== undefined ? Number(bearingYDefaultRaw) : -Math.fround(binding.fontMetrics.ascent || fallbackHeight),
          advance: baseAdv,
          texWidth: 1024,
          texHeight: 1024,
          texMode: 1,
          texSubFlags: 0,
        };
      },
    };
    provider.effectiveSizeBucketPx = resolveSizeBucketPx(provider, binding.fontSizePx, sizeBucketExplicit, {});
    return provider;
  }

  createSlotPacker(options = {}) {
    const baseOptions = { ...options };
    const baseKernInput = {};
    for (const key of ['fontKerning', 'includeKerning', 'kerning']) {
      if (baseOptions[key] !== undefined) baseKernInput[key] = baseOptions[key];
    }
    const hasBaseKernInput = Object.keys(baseKernInput).length > 0;
    const { binding, error } = this._resolveBindingForRequest(options.fontSpec || options, { fontSpecMustMatch: false });
    if (!binding) throw new FontAuthorityError('createSlotPacker: no matching bound font source', error ? error.reasonCode : REJECT_REASONS.FONT_NOT_BOUND);

    const authority = this;
    let innerGeneration = -1;
    let innerFontHash = -1;
    let innerMetricsRev = -1;
    let innerFontSizePx = binding.fontSizePx;
    let innerLetterSpacingPx = binding.letterSpacingPx;
    let innerFontKeyId = binding.fontKeyId;
    let innerFontKerning = binding.fontKerning;
    let inner = null;

    let lastResolveError = null;
    const hasFixedLetterSpacing = baseOptions.letterSpacingPx !== undefined || baseOptions.letterSpacing !== undefined;
    const fixedIdentitySpec = {};
    for (const key of ['fontHash', 'fontFaceDigest', 'fontFingerprint', 'fontKey', 'fontKeyId', 'fontFamily', 'faceIndex', 'metricAlgoVersion']) {
      if (baseOptions[key] !== undefined) fixedIdentitySpec[key] = baseOptions[key];
      else if (baseOptions.fontSpec && baseOptions.fontSpec[key] !== undefined) fixedIdentitySpec[key] = baseOptions.fontSpec[key];
    }
    const hasFixedIdentity = Object.keys(fixedIdentitySpec).length > 0;
    if (baseOptions.fontSpec && baseOptions.fontSpec.fontKerning !== undefined && baseKernInput.fontKerning === undefined) {
      baseKernInput.fontKerning = baseOptions.fontSpec.fontKerning;
    }

    const resolveCurrentTargetBinding = (callOpts = {}) => {
      lastResolveError = null;

      // 1. Choose context anchor: explicit identity lock -> resolved identity binding; otherwise follow current active binding.
      let contextAnchor = null;
      if (hasFixedIdentity) {
        const anchorRes = authority._resolveBindingForRequest(fixedIdentitySpec, { fontSpecMustMatch: false });
        if (!anchorRes.binding) {
          lastResolveError = anchorRes.error || { reasonCode: REJECT_REASONS.FONT_NOT_BOUND };
          return null;
        }
        contextAnchor = anchorRes.binding;
      } else {
        contextAnchor = authority.activeBinding && !authority.activeBinding.retired ? authority.activeBinding : binding;
      }

      const callParsedFace = parseRequestFaceIndex(callOpts.faceIndex);
      if (!callParsedFace.ok || (callParsedFace.value !== undefined && callParsedFace.value !== Number(contextAnchor.faceIndex))) {
        lastResolveError = { reasonCode: REJECT_REASONS.FACE_INDEX_MISMATCH, message: 'createSlotPacker: per-call faceIndex does not match the resolved binding faceIndex' };
        return null;
      }
      const callDigests = requestDigestsOf(callOpts);
      if (callDigests.length > 0) {
        const anchorDigest = authority._bindingDigest(contextAnchor);
        if (!anchorDigest || callDigests.some((digest) => String(digest) !== String(anchorDigest))) {
          lastResolveError = { reasonCode: REJECT_REASONS.FONT_HASH_MISMATCH, message: 'createSlotPacker: per-call fontFaceDigest/fontFingerprint does not match the resolved binding' };
          return null;
        }
      }

      // 2. Compute target kern, letterSpacing and size.
      const callKernExplicit = callOpts.fontKerning !== undefined || callOpts.includeKerning !== undefined || callOpts.kerning !== undefined;
      const targetKern = callKernExplicit
        ? normalizeFontKerningInput(callOpts, contextAnchor.fontKerning)
        : (Object.keys(baseKernInput).length > 0 ? normalizeFontKerningInput(baseKernInput, contextAnchor.fontKerning) : contextAnchor.fontKerning);

      const callLsExplicit = callOpts.letterSpacingPx !== undefined || callOpts.letterSpacing !== undefined;
      const callSizeRaw = callOpts.fontSizePx !== undefined ? callOpts.fontSizePx : callOpts.fontSize;
      let targetSize = contextAnchor.fontSizePx;
      if (callSizeRaw !== undefined) {
        const coerced = coerceRequestFontSizePx(callSizeRaw);
        if (!coerced.ok) {
          lastResolveError = { reasonCode: REJECT_REASONS.FONT_SIZE_MISMATCH, message: `createSlotPacker: fontSizePx must be a positive finite number, got ${callSizeRaw}` };
          return null;
        }
        targetSize = Math.fround(coerced.value);
      } else if (baseOptions.fontSizePx !== undefined || baseOptions.fontSize !== undefined) {
        const baseRaw = baseOptions.fontSizePx !== undefined ? baseOptions.fontSizePx : baseOptions.fontSize;
        const coerced = coerceRequestFontSizePx(baseRaw);
        if (!coerced.ok) {
          lastResolveError = { reasonCode: REJECT_REASONS.FONT_SIZE_MISMATCH, message: `createSlotPacker: fontSizePx must be a positive finite number, got ${baseRaw}` };
          return null;
        }
        targetSize = Math.fround(coerced.value);
      }

      let targetLs;
      if (callLsExplicit) {
        targetLs = letterSpacingInPx(resolveLetterSpacingRaw(callOpts, contextAnchor.letterSpacingPx), targetSize);
      } else if (hasFixedLetterSpacing) {
        targetLs = letterSpacingInPx(resolveLetterSpacingRaw(baseOptions, contextAnchor.letterSpacingPx), targetSize);
      } else {
        targetLs = contextAnchor.letterSpacingPx;
      }

      // 3. Return contextAnchor directly if it already satisfies all three metrics.
      if (contextAnchor.fontKerning === targetKern
        && Math.abs(contextAnchor.fontSizePx - targetSize) < 1e-4
        && Math.abs(contextAnchor.letterSpacingPx - targetLs) < 1e-6) {
        return contextAnchor;
      }

      // 4. Otherwise derive a matching binding on the SAME context anchor (never jump to another font face).
      if (contextAnchor.face && !contextAnchor.face.retired) {
        const created = authority._resolveOrCreateFaceBinding(contextAnchor.face, {
          fontSizePx: targetSize,
          letterSpacingPx: targetLs,
          fontKerning: targetKern,
          makeActive: false,
        });
        if (created && created.authorityId
          && created.fontKerning === targetKern
          && Math.abs(created.fontSizePx - targetSize) < 1e-4
          && Math.abs(created.letterSpacingPx - targetLs) < 1e-6) {
          return created;
        }
        lastResolveError = {
          reasonCode: (created && created.reasonCode)
            || (callLsExplicit || hasFixedLetterSpacing ? REJECT_REASONS.LETTER_SPACING_MISMATCH : REJECT_REASONS.FONT_KERNING_MISMATCH),
        };
        return null;
      }

      if (contextAnchor.normalizedSnapshot) {
        const derived = authority._deriveSnapshotBinding(contextAnchor, {
          fontSizePx: targetSize,
          letterSpacingPx: targetLs,
          fontKerning: targetKern,
        });
        if (derived) return derived;
        lastResolveError = {
          reasonCode: (callLsExplicit || hasFixedLetterSpacing)
            ? REJECT_REASONS.LETTER_SPACING_MISMATCH
            : (Math.abs(targetSize - contextAnchor.fontSizePx) >= 1e-4 ? REJECT_REASONS.FONT_SIZE_MISMATCH : REJECT_REASONS.FONT_KERNING_MISMATCH),
        };
        return null;
      }

      lastResolveError = { reasonCode: REJECT_REASONS.FONT_NOT_BOUND };
      return null;
    };

    let lastWrittenCount = 0;
    let lastWrittenF32 = null;

    const ensureInner = (callOpts = null) => {
      authority._syncControllerState();
      const forUpdate = callOpts !== null;
      if (!forUpdate && inner) return inner;
      const effectiveCallOpts = forUpdate ? callOpts : {};
      const targetBinding = resolveCurrentTargetBinding(effectiveCallOpts);
      if (!targetBinding) {
        const code = (lastResolveError && (lastResolveError.reasonCode || lastResolveError.code)) || REJECT_REASONS.FONT_KERNING_MISMATCH;
        throw new FontAuthorityError(lastResolveError && lastResolveError.message ? lastResolveError.message : `createSlotPacker: cannot resolve matching binding (${code})`, code);
      }
      const desiredSize = targetBinding.fontSizePx;
      const desiredLs = targetBinding.letterSpacingPx;
      const desiredFk = targetBinding.fontKeyId;
      const desiredKern = targetBinding.fontKerning;
      const needRebuild = !inner
        || innerGeneration !== authority._generation
        || innerFontHash !== targetBinding.fontHash
        || innerMetricsRev !== authority._controller.metricsRev
        || innerFontSizePx !== desiredSize
        || innerLetterSpacingPx !== desiredLs
        || innerFontKeyId !== desiredFk
        || innerFontKerning !== desiredKern;

      if (needRebuild) {
        const prevInner = inner;
        const glyphProvider = authority._createM53GlyphProvider(targetBinding, {}, { ...baseOptions, fontKerning: desiredKern }, { text: '' });
        const effectiveTarget = (effectiveCallOpts.target || effectiveCallOpts.targetF32 || baseOptions.target || baseOptions.pool || (prevInner && prevInner.f32)) || undefined;
        inner = createTextSlotPacker({
          ...baseOptions,
          ...(effectiveTarget ? { target: effectiveTarget } : {}),
          glyphProvider,
          fontKeyId: desiredFk,
          fontSizePx: desiredSize,
          letterSpacingPx: desiredLs,
          fontKerning: desiredKern,
          lineHeightPx: effectiveCallOpts.lineHeightPx !== undefined ? Number(effectiveCallOpts.lineHeightPx) : (baseOptions.lineHeightPx !== undefined ? baseOptions.lineHeightPx : (baseOptions.lineHeight !== undefined ? baseOptions.lineHeight : targetBinding.lineHeight)),
        });
        innerGeneration = authority._generation;
        innerFontHash = targetBinding.fontHash;
        innerMetricsRev = authority._controller.metricsRev;
        innerFontSizePx = desiredSize;
        innerLetterSpacingPx = desiredLs;
        innerFontKeyId = desiredFk;
        innerFontKerning = desiredKern;
      }
      return inner;
    };

    const applyGuardedUpdate = (methodName, text, callOpts = {}) => {
      const p = ensureInner(callOpts);
      const activeBindingForPacker = resolveCurrentTargetBinding(callOpts);
      const targetBinding = activeBindingForPacker || authority.activeBinding || binding;
      const safeOpts = { ...callOpts };
      delete safeOpts.fontKerning;
      delete safeOpts.includeKerning;
      delete safeOpts.kerning;
      delete safeOpts.letterSpacingPx;
      delete safeOpts.letterSpacing;
      delete safeOpts.fontHash;
      delete safeOpts.metricAlgoVersion;
      delete safeOpts.faceIndex;
      delete safeOpts.fontFamily;
      delete safeOpts.fontKey;
      // Force metric-affecting fields from the resolved targetBinding (never raw callOpts).
      safeOpts.fontKeyId = targetBinding.fontKeyId;
      safeOpts.fontSizePx = targetBinding.fontSizePx;
      safeOpts.letterSpacingPx = targetBinding.letterSpacingPx;
      const prevCount = p.f32 === lastWrittenF32 ? lastWrittenCount : 0;
      const prevByteLength = p.f32 ? p.f32.byteLength : 0;

      const res = p[methodName](text, safeOpts);

      const actualF32 = p.f32;
      const count = typeof res.count === 'number' ? res.count : (res.pack && typeof res.pack.count === 'number' ? res.pack.count : 0);
      const mergedRanges = mergeByteIntervalsLocal([
        ...(Array.isArray(res.dirtyRanges) ? res.dirtyRanges : []),
        ...(Array.isArray(res.pack && res.pack.dirtyRanges) ? res.pack.dirtyRanges : []),
      ]);

      // Whenever inner was freshly built or updated with non-default inputs, make sure active span bytes are reported.
      const slotPoolByteOffset = Number(p.slotByteOffsetInPool) || 0;
      const activeEndByte = slotPoolByteOffset + count * TEX_STRIDE;
      mergedRanges.push([slotPoolByteOffset, activeEndByte]);

      // Wrapper-level tail clear: independent of inner._lastCount across inner rebuilds.
      if (prevCount > count) {
        const startFloat = (Number(p._localFloatOffset) || 0) + count * TEX_FLOATS;
        const endFloat = Math.min(
          (Number(p._localFloatOffset) || 0) + prevCount * TEX_FLOATS,
          actualF32 ? actualF32.length : 0,
        );
        for (let f = startFloat; f + TEX_FLOATS <= endFloat; f += TEX_FLOATS) {
          actualF32.fill(0, f, f + TEX_FLOATS);
        }
        if (p.visibleU16) {
          const firstVis = Math.round((slotPoolByteOffset + count * TEX_STRIDE) / TEX_STRIDE) - (Math.round((p._visiblePoolByteOffset || 0) / (p.visibleU16.BYTES_PER_ELEMENT || 2)));
          const visCount = prevCount - count;
          for (let v = 0; v < visCount; v += 1) {
            const vi = firstVis + v;
            if (vi >= 0 && vi < p.visibleU16.length) p.visibleU16[vi] = 0;
          }
        }
        mergedRanges.push([slotPoolByteOffset + count * TEX_STRIDE, slotPoolByteOffset + prevCount * TEX_STRIDE]);
      }

      const finalRanges = mergeByteIntervalsLocal(mergedRanges).filter(([s, e]) => e > s && (prevByteLength === 0 || s >= 0));
      res.dirtyRanges = finalRanges;
      res.dirtyByteRanges = finalRanges.map(([start, end]) => ({ start, end }));
      if (res.pack && typeof res.pack === 'object') {
        res.pack.dirtyRanges = finalRanges;
        res.pack.dirtyByteRanges = res.dirtyByteRanges;
      }
      if (res.pack && prevCount > count) {
        res.pack.hiddenTailCount = (res.pack.hiddenTailCount || 0) + (prevCount - count);
      }
      if (!res.pack || !res.pack.f32) {
        res.pack = {
          f32: actualF32,
          count,
          startFloatIndex: Number(p._localFloatOffset) || 0,
          dirtyRanges: finalRanges,
          dirtyByteRanges: res.dirtyByteRanges,
          valuesSnapshot: res.valuesSnapshot || (actualF32 ? actualF32.slice(0, count * TEX_FLOATS) : undefined),
        };
      }

      lastWrittenCount = count;
      lastWrittenF32 = actualF32;
      return res;
    };

    const wrapper = {
      isGenerationGuardedSlotPacker: true,
      get inner() { return ensureInner(null); },
      get f32() { return ensureInner(null).f32; },
      get target() { return ensureInner(null).target; },
      get slotByteOffsetInPool() { return ensureInner(null).slotByteOffsetInPool; },
      get maxGlyphs() { return ensureInner(null).maxGlyphs; },
      get _localFloatOffset() { return ensureInner(null)._localFloatOffset; },
      get _localByteOffset() { return ensureInner(null)._localByteOffset; },
      get lastWrittenCount() { return lastWrittenCount; },
      update(text, callOpts = {}) {
        return applyGuardedUpdate('update', text, callOpts);
      },
      updateViaSlotOps(text, callOpts = {}) {
        const res = applyGuardedUpdate('updateViaSlotOps', text, callOpts);
        return res;
      },
      bindTarget(targetInput, poolByteOffset) {
        const p = ensureInner(null);
        p.bindTarget(targetInput, poolByteOffset);
        lastWrittenCount = 0;
        lastWrittenF32 = p.f32;
        return wrapper;
      },
      bindPool(targetInput, poolByteOffset) {
        return wrapper.bindTarget(targetInput, poolByteOffset);
      },
    };

    const packerId = `packer-${++this._packerSeq}`;
    this._slotPackers.set(packerId, wrapper);
    wrapper._packerId = packerId;
    ensureInner(null);
    return wrapper;
  }

  createFontShaperBridge(options = {}) {
    return createFontShaperAdvanceProvider({
      ...options,
      fontBytes: options.fontBytes || (this._activeFace && this._activeFace.fontBytes),
      shaper: options.shaper || (this._activeFace && this._activeFace.dedicatedShaper),
      fontKey: options.fontKey || (this._activeBinding && this._activeBinding.fontKey),
      fontKeyId: options.fontKeyId !== undefined ? options.fontKeyId : (this._activeBinding && this._activeBinding.fontKeyId),
      fontSizePx: options.fontSizePx !== undefined ? options.fontSizePx : (this._activeBinding ? this._activeBinding.fontSizePx : this.defaultFontSizePx),
      letterSpacing: options.letterSpacing !== undefined ? options.letterSpacing : (this._activeBinding && this._activeBinding.letterSpacingPx),
      wasmModule: options.wasmModule || this._wasmModule,
    });
  }

  validateAuthorityId(candidate, options = {}) {
    if (!candidate || typeof candidate !== 'object') {
      return { ok: false, match: false, reasonCode: REJECT_REASONS.SNAPSHOT_INVALID };
    }
    const expected = this._activeBinding ? this._activeBinding.authorityId : null;
    const target = options.authorityId || expected;
    if (!target) {
      return { ok: false, match: false, reasonCode: REJECT_REASONS.FONT_NOT_BOUND };
    }
    const codeMap = {
      fontHash: REJECT_REASONS.FONT_HASH_MISMATCH,
      faceIndex: REJECT_REASONS.FACE_INDEX_MISMATCH,
      metricAlgoVersion: REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH,
      fontSizePx: REJECT_REASONS.FONT_SIZE_MISMATCH,
      letterSpacingPx: REJECT_REASONS.LETTER_SPACING_MISMATCH,
      fontKerning: REJECT_REASONS.FONT_KERNING_MISMATCH,
      sourceKind: REJECT_REASONS.SOURCE_KIND_MISMATCH,
    };
    // Exact match required: every canonical authorityId field must be present on the candidate and
    // equal to the target. A partial candidate carrying only a correct fontHash is not proof of
    // binding completeness, so missing (undefined/null) fields fail closed with the field named.
    for (const field of ['sourceKind', 'fontHash', 'faceIndex', 'metricAlgoVersion', 'fontSizePx', 'letterSpacingPx', 'fontKerning']) {
      const expectedValue = target[field];
      const candidateValue = candidate[field];
      if (candidateValue === undefined || candidateValue === null || expectedValue === undefined || expectedValue === null) {
        return { ok: false, match: false, reasonCode: codeMap[field], field, expected: expectedValue, actual: candidateValue };
      }
      const equal = field === 'fontHash'
        ? hashValuesEqual(candidateValue, expectedValue)
        : candidateValue === expectedValue;
      if (!equal) {
        return { ok: false, match: false, reasonCode: codeMap[field], field, expected: expectedValue, actual: candidateValue };
      }
    }
    if (options.checkGeneration !== false && candidate.generation !== undefined && candidate.generation !== this._generation) {
      return { ok: false, match: false, reasonCode: 'FONT_GENERATION_MISMATCH', expected: this._generation, actual: candidate.generation };
    }
    return { ok: true, match: true, reasonCode: 'ok' };
  }

  dispose() {
    this._slotPackers.clear();
    for (const binding of this._bindings.values()) {
      if (binding.advanceCache && typeof binding.advanceCache.clear === 'function') binding.advanceCache.clear();
      binding.retired = true;
      binding._authorityOracle = null;
      binding._fontBytesVerified = null;
    }
    this._snapshots.clear();
    this._bindings.clear();
    this._bindingsByFontKeyId.clear();
    this._faces.clear();
    this._facesByKey.clear();
    this._facesByFontKeyId.clear();
    this._activeBinding = null;
    this._activeFace = null;
    this._sharedShaper = null;
  }
}

function normKindHint(mergedOpts, payload) {
  if (mergedOpts.kind === 'advance-cache' || mergedOpts.kind === 'advance-table') return mergedOpts.kind;
  if (mergedOpts.sourceKindHint) return mergedOpts.sourceKindHint;
  if (typeof mergedOpts.sourceKind === 'string') {
    if (mergedOpts.sourceKind === 'rfa1-snapshot') return 'rfa1';
    if (mergedOpts.sourceKind === 'fbm1-snapshot') return 'fbm1';
  }
  if (payload && typeof payload === 'object' && !isByteSource(payload)) {
    if (payload.magic === 'RFA1' || payload.codePointU32) return 'rfa1';
    if (payload.magic === 'FBM1' || payload.advanceRuns) return 'fbm1';
    if (typeof payload.advanceTable === 'function' || payload.kind === 'advance-table') return 'advance-table';
    if (typeof payload.getCharAdvance === 'function' || typeof payload.resolveBaseAdvance === 'function') return 'advance-cache';
  }
  return undefined;
}

function normalizeBindingVerticalMetrics(metrics, fontSizePx, lineHeightOverride) {
  const src = metrics && typeof metrics === 'object' ? metrics : {};
  const ascent = Number.isFinite(Number(src.ascent)) ? Number(src.ascent) : (Number.isFinite(Number(src.ascentPx)) ? Number(src.ascentPx) : fontSizePx * 0.8);
  const descentRaw = src.descent !== undefined ? Number(src.descent) : (src.descentPx !== undefined ? Number(src.descentPx) : fontSizePx * 0.2);
  const descent = Math.abs(descentRaw);
  const normalLineHeight = Number.isFinite(Number(src.normalLineHeight))
    ? Number(src.normalLineHeight)
    : (Number.isFinite(Number(src.normalLineHeightPx)) ? Number(src.normalLineHeightPx) : (Number.isFinite(Number(src.lineHeightPx)) ? Number(src.lineHeightPx) : ascent + descent));
  const lineBoxHeight = lineHeightOverride !== undefined ? Number(lineHeightOverride) : normalLineHeight;
  const lineAscent = lineHeightOverride !== undefined ? (lineBoxHeight - normalLineHeight) / 2 + ascent : (src.lineAscent !== undefined ? Number(src.lineAscent) : ascent);
  return {
    ascent: Math.fround(ascent),
    descent: Math.fround(descent),
    strutAscent: Math.fround(src.strutAscent !== undefined ? Number(src.strutAscent) : ascent),
    normalLineHeight: Math.fround(normalLineHeight),
    lineAscent: Math.fround(lineAscent),
    lineBoxHeight: Math.fround(lineBoxHeight),
    xHeight: Math.fround(src.xHeight !== undefined ? Number(src.xHeight) : ascent * 0.5),
  };
}

// Prebuilt AdvanceCache binding contract (registerSnapshot / bindFontFace):
// - A prebuilt AdvanceCache is NEVER trusted as a dynamic advance/kerning source after binding.
// - Callers MUST provide the corresponding SFNT fontBytes (or an already-bound matching live font face that
//   holds fontBytes) and the cache must carry its own intrinsic fontHash matching that fontBytes FNV-1a32.
//   Bindings compute every base advance and kern pair from an authoritative FontShaper opened on those bytes.
// - Pre-binding validation compares prewarmed entries and sampled code points against FontShaper; mismatches
//   reject with CACHE_PROVENANCE_UNVERIFIED. External kern discrepancies are logged in warnings and ignored
//   because kern is also computed by the authority's FontShaper.
// - contextStable resolution: an explicit false on cache or options rejects (CONTEXT_UNSTABLE); otherwise
//   an explicit true on cache or options.contextStable confirms stability; when neither is provided it defaults
//   to unverified (false) and is rejected unless options.contextStable === true is passed.
export function createFontMetricsAuthority(options = {}) {
  return new FontMetricsAuthority(options);
}

export { decodeRfa1Snapshot, decodeFbm1Snapshot, computeFontFingerprint, fnv1a32, packTextRun, createTextSlotPacker };

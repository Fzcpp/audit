// SoA column reading, VecInstance/TexInstance field patch construction, and byte-exact pool diffing.
// Pure JS, browser-safe: no Node built-ins, no host globals, no text codecs.
//
// Coordinate conventions:
// - Kernel boxesSoA x/y/w/h and contentX/contentY/contentW/contentH are [x, y, w, h] (top-left + size).
// - Instance V_RECT / T_RECT stores edge form [x0, y0, x1, y1] (02 §5.1).
// - Stride vs slotSpan:
//   * stride = instance record byte size: vec-a/vec-filter-a 208B, tex-b/clip-text-b 128B
//     (resolved by order-ib resolveInstanceStride from program family).
//   * slotSpan = byte span per fixed pool slot block (default DEFAULT_SLOT_SPAN = 256B, aligned
//     with order-ib buildOrderIb and SceneBuilder). Slot s lives at slot*slotSpan inside poolBytes;
//     slotSpan >= every written entry's stride (4-byte aligned) is enforced, never truncated.
// - poolByteOffset is the pool region base address in pool coordinate space (default 0): absolute
//   pool byte intervals are poolByteOffset + slot*slotSpan + fieldOffset, while byte content always
//   comes from poolBytes at slot*slotSpan + fieldOffset (no double offsetting).

import {
  VEC_STRIDE,
  TEX_STRIDE,
  DEFAULT_SLOT_SPAN,
  resolveInstanceStride,
  resolveSlotSpan,
} from '../order-ib.mjs';
import {
  normalizeProgramKind,
  programFamilyName,
  normalizeBlendState,
  BLEND_MODE,
} from '../batch-key.mjs';
import {
  VEC_OFFSETS,
  TEX_OFFSETS,
  normalizeColorValue,
  packRadiiFlat,
} from '../../scene-assembler/scene-builder.mjs';
import { mergeByteRanges } from '../../scene-assembler/dirty-upload.mjs';

export const DEFAULT_KERNEL_SOA_STRIDE = 12;

export { resolveInstanceStride, resolveSlotSpan, DEFAULT_SLOT_SPAN };

export const DEFAULT_KERNEL_SOA_COLUMNS = Object.freeze({
  nodeId: 0,
  x: 1,
  y: 2,
  w: 3,
  h: 4,
  contentX: 5,
  contentY: 6,
  contentW: 7,
  contentH: 8,
  baselineY: 9,
  boxFlags: 10,
  lineCount: 11,
});

export const PRIM_KIND_TO_MODE = Object.freeze({
  rect: 0,
  fill: 0,
  ring: 1,
  border: 1,
  gradient: 2,
  dash: 3,
  dashRing: 3,
  dashring: 3,
  shadow: 4,
  shadowTexture: 4,
  glyph: 0,
  text: 0,
  image: 0,
});

export const INSTANCE_FIELD_BYTE_OFFSETS = Object.freeze({
  vec: Object.freeze({
    rect: VEC_OFFSETS.RECT,
    matLinear: VEC_OFFSETS.MAT_LINEAR,
    matT: VEC_OFFSETS.MAT_T,
    opacity: VEC_OFFSETS.OPACITY,
    primParam: VEC_OFFSETS.PRIM_PARAM,
    color: VEC_OFFSETS.COLOR,
    r01: VEC_OFFSETS.R01,
    r23: VEC_OFFSETS.R23,
    insets: VEC_OFFSETS.INSETS,
    hr01: VEC_OFFSETS.HR01,
    hr23: VEC_OFFSETS.HR23,
    holeCovParam: VEC_OFFSETS.HOLE_COV_PARAM,
    holeOffset: VEC_OFFSETS.HOLE_COV_PARAM,
    covPow: VEC_OFFSETS.HOLE_COV_PARAM + 8,
    paramRow: VEC_OFFSETS.PARAM_ROW,
    aux0: VEC_OFFSETS.AUX0,
    aux1: VEC_OFFSETS.AUX1,
    aux2: VEC_OFFSETS.AUX2,
  }),
  tex: Object.freeze({
    rect: TEX_OFFSETS.RECT,
    uvRect: TEX_OFFSETS.UV_RECT,
    clamp: TEX_OFFSETS.CLAMP,
    color: TEX_OFFSETS.TINT,
    tint: TEX_OFFSETS.TINT,
    matLinear: TEX_OFFSETS.MAT_LINEAR,
    matT: TEX_OFFSETS.MAT_T_OP,
    opacity: TEX_OFFSETS.OPACITY,
    texModeParam: TEX_OFFSETS.MAT_T_OP + 12,
    param: TEX_OFFSETS.PARAM,
    texLayer: TEX_OFFSETS.PARAM,
    filterParamRow: TEX_OFFSETS.PARAM + 4,
    auxU: TEX_OFFSETS.PARAM + 8,
    auxV: TEX_OFFSETS.PARAM + 12,
    auxUv: TEX_OFFSETS.AUX_UV,
  }),
});

function safeDescribeValue(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value.slice(0, 64));
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    return typeof value;
  } catch {
    return typeof value;
  }
}

function safeLength(value) {
  try {
    const len = value.length;
    return typeof len === 'number' ? len : undefined;
  } catch {
    return undefined;
  }
}

export function isArrayLikeSequence(value) {
  try {
    if (!value || typeof value !== 'object') return false;
    const len = value.length;
    if (typeof len !== 'number') return false;
    return Array.isArray(value) || ArrayBuffer.isView(value);
  } catch {
    return false;
  }
}

export function requireNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`${label}: expected non-negative integer, got ${safeDescribeValue(value)}`);
  }
  return value === 0 ? 0 : value;
}

export function requirePositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`${label}: expected positive integer, got ${safeDescribeValue(value)}`);
  }
  return value;
}

export function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite number, got ${safeDescribeValue(value)}`);
  }
  return value === 0 ? 0 : value;
}

function cleanF32(value, label) {
  const f = Math.fround(requireFiniteNumber(value, label));
  return f === 0 ? 0 : f;
}

// Single source of truth for program family resolution (used by both pool field patches and
// draw plan batchKey normalization so pool layout and batch/run family can never diverge).
// Priority: spec.programFamily > spec.programKind > spec.batchKeyFields.programFamily >
// spec.batchKeyFields.programKind > options.programFamily >
// ('tex-b' when spec.primKind is glyph/text/image) > options.defaultProgramFamily > 'vec-a'.
// primKind texture inference precedes the bridge constructor default ('vec-a') so passing only
// { primKind: 'glyph' } selects tex-b instead of being overridden by the default vec-a family.
function requireSpecObject(spec, label) {
  if (spec === undefined || spec === null) return {};
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError(`${label}: expected an object or null/undefined, got ${safeDescribeValue(spec)}`);
  }
  return spec;
}

function requireOptionsObject(options, label) {
  if (options === undefined) return {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${label}: expected an options object, got ${safeDescribeValue(options)}`);
  }
  return options;
}

function readSpecField(obj, key, label) {
  try {
    return obj[key];
  } catch {
    throw new RangeError(`${label}: failed to read field ${key}`);
  }
}

function specBatchFields(s, label) {
  let batchFields;
  try {
    batchFields = s.batchKeyFields;
  } catch {
    throw new RangeError(`${label}: failed to read field batchKeyFields`);
  }
  if (batchFields === undefined || batchFields === null) return {};
  if (typeof batchFields !== 'object') return {};
  return batchFields;
}

export function resolveSpecProgramFamilyInput(spec, options = {}) {
  const s = requireSpecObject(spec, 'spec');
  const opts = requireOptionsObject(options, 'options');
  const batchFields = specBatchFields(s, 'spec');
  let raw;
  try {
    if (s.programFamily !== undefined && s.programFamily !== null) raw = s.programFamily;
    else if (s.programKind !== undefined && s.programKind !== null) raw = s.programKind;
    else if (batchFields.programFamily !== undefined && batchFields.programFamily !== null) raw = batchFields.programFamily;
    else if (batchFields.programKind !== undefined && batchFields.programKind !== null) raw = batchFields.programKind;
    else if (opts.programFamily !== undefined && opts.programFamily !== null) raw = opts.programFamily;
    else if (s.primKind === 'glyph' || s.primKind === 'image' || s.primKind === 'text') raw = 'tex-b';
    else if (opts.defaultProgramFamily !== undefined && opts.defaultProgramFamily !== null) raw = opts.defaultProgramFamily;
    else raw = 'vec-a';
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw err;
    throw new RangeError(`spec/options: failed to read program family (${safeDescribeValue(raw)})`);
  }
  try {
    return programFamilyName(normalizeProgramKind(raw));
  } catch (err) {
    if (err instanceof RangeError) throw err;
    throw new RangeError(`programFamily: unsupported value ${safeDescribeValue(raw)}`);
  }
}

export function resolveInstanceFamily(programFamily) {
  let kind;
  try {
    kind = normalizeProgramKind(programFamily === undefined || programFamily === null ? 'vec-a' : programFamily);
  } catch (err) {
    if (err instanceof RangeError) throw err;
    throw new RangeError(`programFamily: unsupported value ${safeDescribeValue(programFamily)}`);
  }
  return kind === 0 || kind === 3 ? 'vec' : 'tex';
}

export function resolveSpecEntryStride(spec, options = {}) {
  const s = requireSpecObject(spec, 'spec');
  const opts = requireOptionsObject(options, 'options');
  const familyInput = resolveSpecProgramFamilyInput(s, opts);
  const specStride = readSpecField(s, 'stride', 'spec');
  if (specStride !== undefined && specStride !== null) {
    return requirePositiveInt(specStride, 'spec.stride');
  }
  const optStride = readSpecField(opts, 'stride', 'options');
  if (optStride !== undefined && optStride !== null) {
    return requirePositiveInt(optStride, 'options.stride');
  }
  return resolveInstanceStride(familyInput);
}

export function defaultBlendModeForFamily(programFamily) {
  const family = resolveInstanceFamily(programFamily);
  return family === 'tex' ? BLEND_MODE.PREMULT_OVER : BLEND_MODE.STRAIGHT_ALPHA;
}

function canonicalBlendModeName(value) {
  if (typeof value === 'number') {
    return normalizeBlendState(requireNonNegativeInt(value, 'blendMode')) === 0 ? BLEND_MODE.STRAIGHT_ALPHA
      : normalizeBlendState(value) === 1 ? BLEND_MODE.PREMULT_ACCUMULATE
        : normalizeBlendState(value) === 2 ? BLEND_MODE.PREMULT_OVER : BLEND_MODE.NONE;
  }
  if (typeof value === 'string') {
    const state = normalizeBlendState(value);
    return state === 0 ? BLEND_MODE.STRAIGHT_ALPHA
      : state === 1 ? BLEND_MODE.PREMULT_ACCUMULATE
        : state === 2 ? BLEND_MODE.PREMULT_OVER : BLEND_MODE.NONE;
  }
  if (value && typeof value === 'object') {
    const state = normalizeBlendState(value);
    return state === 0 ? BLEND_MODE.STRAIGHT_ALPHA
      : state === 1 ? BLEND_MODE.PREMULT_ACCUMULATE
        : state === 2 ? BLEND_MODE.PREMULT_OVER : BLEND_MODE.NONE;
  }
  throw new RangeError(`blendMode: unsupported value ${safeDescribeValue(value)}`);
}

export function resolveSpecBlendMode(spec, options = {}) {
  if (spec === undefined || spec === null) throw new TypeError('spec: expected an object, got null/undefined');
  const s = requireSpecObject(spec, 'spec');
  requireOptionsObject(options, 'options');
  const batchFields = specBatchFields(s, 'spec');
  try {
    if (s.blendMode !== undefined && s.blendMode !== null) return canonicalBlendModeName(s.blendMode);
    if (s.blendState !== undefined && s.blendState !== null) return normalizeBlendState(s.blendState);
    if (batchFields.blendMode !== undefined && batchFields.blendMode !== null) return canonicalBlendModeName(batchFields.blendMode);
    if (batchFields.blendState !== undefined && batchFields.blendState !== null) return normalizeBlendState(batchFields.blendState);
  } catch (err) {
    if (err instanceof RangeError) throw err;
    throw new RangeError(`blendMode: unsupported value ${safeDescribeValue(undefined)}`);
  }
  const familyInput = resolveSpecProgramFamilyInput(s, options);
  return defaultBlendModeForFamily(familyInput);
}

// Parses spec.insets into [left, top, right, bottom] matching packRingInstance / normalizeInsets.
export function normalizeInsetsValue(insets, fallback = [0, 0, 0, 0]) {
  if (insets === undefined || insets === null) {
    const fb = Array.isArray(fallback) ? fallback : [0, 0, 0, 0];
    return fb.slice(0, 4);
  }
  if (typeof insets === 'number') {
    const v = requireFiniteNumber(insets, 'insets');
    return [v, v, v, v];
  }
  if (isArrayLikeSequence(insets)) {
    if (safeLength(insets) !== 4) throw new RangeError('insets array must be [left, top, right, bottom]');
    return Array.from(insets, (v) => requireFiniteNumber(v, 'insets'));
  }
  if (typeof insets === 'object') {
    const field = (key) => {
      let v;
      try { v = insets[key]; } catch { throw new RangeError(`insets.${key}: failed to read field`); }
      if (v === undefined || v === null) return 0;
      return requireFiniteNumber(v, `insets.${key}`);
    };
    return [field('left'), field('top'), field('right'), field('bottom')];
  }
  if (typeof insets === 'bigint') {
    throw new RangeError(`insets: expected finite number, got ${safeDescribeValue(insets)}`);
  }
  throw new TypeError('insets must be a number, [left, top, right, bottom] or {left, top, right, bottom}');
}

// Computes ring geometry patches matching prototypes/batch/instance-layout.mjs packFillInstance /
// packRingInstance / packGradientInstance field-for-field (offsets and formulas).
export function computeVecGeometryFields(spec, primMode) {
  const s = requireSpecObject(spec, 'spec');
  const mode = requireNonNegativeInt(primMode, 'primMode');
  if (mode > 15) throw new RangeError(`primMode: expected 0..15, got ${mode}`);
  const rawRadii = readSpecField(s, 'radii', 'spec') !== undefined ? readSpecField(s, 'radii', 'spec')
    : (readSpecField(s, 'borderRadius', 'spec') !== undefined ? readSpecField(s, 'borderRadius', 'spec') : 0);
  const radiiInput = rawRadii === null ? 0 : rawRadii;
  const flat = packRadiiFlat(radiiInput); // [r0x,r0y (TL), r1x,r1y (TR), r2x,r2y (BR), r3x,r3y (BL)]
  const r01 = [flat[0], flat[1], flat[2], flat[3]];
  const r23 = [flat[4], flat[5], flat[6], flat[7]];

  const isRing = mode === 1 || mode === 3;
  const insets = isRing ? normalizeInsetsValue(readSpecField(s, 'insets', 'spec')) : [0, 0, 0, 0];
  const [left, top, right, bottom] = insets;

  let hr01 = [0, 0, 0, 0];
  let hr23 = [0, 0, 0, 0];
  let holeOffset = [0, 0];
  if (isRing) {
    // Matches computeRingGeometry: per-corner pairs [TL, TR, BR, BL] subtract matching side insets.
    const hr = [
      [Math.max(0, flat[0] - left), Math.max(0, flat[1] - top)],
      [Math.max(0, flat[2] - right), Math.max(0, flat[3] - top)],
      [Math.max(0, flat[4] - right), Math.max(0, flat[5] - bottom)],
      [Math.max(0, flat[6] - left), Math.max(0, flat[7] - bottom)],
    ];
    hr01 = [hr[0][0], hr[0][1], hr[1][0], hr[1][1]];
    hr23 = [hr[2][0], hr[2][1], hr[3][0], hr[3][1]];
    holeOffset = [(left - right) / 2, (top - bottom) / 2];
  }

  const covPowRaw = readSpecField(s, 'covPow', 'spec');
  const covPow = covPowRaw !== undefined && covPowRaw !== null
    ? requireFiniteNumber(covPowRaw, 'spec.covPow')
    : 1;
  const paramRowRaw = readSpecField(s, 'paramRow', 'spec');
  const paramRow = paramRowRaw !== undefined && paramRowRaw !== null
    ? requireNonNegativeInt(paramRowRaw, 'spec.paramRow')
    : 0;

  return { r01, r23, insets, hr01, hr23, holeOffset, covPow, paramRow };
}

export function resolvePrimMode(spec = {}) {
  const s = requireSpecObject(spec, 'spec');
  let primModeValue;
  let primKindValue;
  let primitiveKindValue;
  try {
    primModeValue = s.primMode;
    primKindValue = s.primKind;
    primitiveKindValue = s.primitiveKind;
  } catch {
    throw new RangeError('spec.primMode: failed to read prim mode fields');
  }
  if (primModeValue !== undefined && primModeValue !== null) {
    const mode = requireNonNegativeInt(primModeValue, 'spec.primMode');
    if (mode > 15) throw new RangeError(`spec.primMode: expected 0..15, got ${mode}`);
    return mode;
  }
  const kind = primKindValue !== undefined ? primKindValue : primitiveKindValue;
  if (kind === undefined || kind === null) return 0;
  if (typeof kind === 'number') {
    const mode = requireNonNegativeInt(kind, 'spec.primKind');
    if (mode > 15) throw new RangeError(`spec.primKind: expected 0..15, got ${mode}`);
    return mode;
  }
  if (typeof kind !== 'string') {
    throw new RangeError(`spec.primKind: unsupported primitive kind ${safeDescribeValue(kind)}`);
  }
  const key = kind.trim();
  if (Object.prototype.hasOwnProperty.call(PRIM_KIND_TO_MODE, key)) return PRIM_KIND_TO_MODE[key];
  const lower = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PRIM_KIND_TO_MODE, lower)) return PRIM_KIND_TO_MODE[lower];
  throw new RangeError(`spec.primKind: unsupported primitive kind ${safeDescribeValue(kind)}`);
}

function requireVec4(value, label) {
  if (typeof value === 'string' || !isArrayLikeSequence(value)) {
    throw new TypeError(`${label} must be a [x, y, z, w] numeric array`);
  }
  if (safeLength(value) !== 4) {
    throw new RangeError(`${label}: expected exactly 4 values, got ${safeDescribeValue(safeLength(value))}`);
  }
  return Array.from(value, (v, idx) => requireFiniteNumber(v, `${label}[${idx}]`));
}

function normalizeUvRectValue(spec) {
  const uvRect = readSpecField(spec, 'uvRect', 'spec');
  if (uvRect !== undefined && uvRect !== null) return requireVec4(uvRect, 'spec.uvRect');
  const uv = readSpecField(spec, 'uv', 'spec');
  if (uv !== undefined && uv !== null) {
    if (isArrayLikeSequence(uv)) return requireVec4(uv, 'spec.uv');
    if (typeof uv === 'object') {
      const pick = (a, b) => {
        let v;
        try { v = uv[a]; } catch { throw new RangeError(`spec.uv.${a}: failed to read field`); }
        if (v !== undefined) return v;
        try { v = uv[b]; } catch { throw new RangeError(`spec.uv.${b}: failed to read field`); }
        return v;
      };
      const raw = [pick('u0', 'x'), pick('v0', 'y'), pick('spanU', 'w'), pick('spanV', 'h')];
      return raw.map((v, idx) => requireFiniteNumber(v, `spec.uv[${idx}]`));
    }
    throw new TypeError('spec.uv must be [u0, v0, spanU, spanV] or {u0, v0, spanU, spanV}');
  }
  return [0, 0, 1, 1];
}

// Baseline texel-center clamp formula (typora renderer.js u_clamp / pack-text-slots computeTexelClamp):
// texel = clamp(v_uv * u_texSize, v_clamp.xy, v_clamp.zw), where for source rect [x, y, w, h] in texels:
// [min(x+0.5, x+w-0.5), min(y+0.5, y+h-0.5), max(x+w-0.5, x+0.5), max(y+h-0.5, y+0.5)].
export function computeTexelClampValues(u0, v0, spanU, spanV, texWidth, texHeight) {
  const U0 = requireFiniteNumber(u0, 'u0');
  const V0 = requireFiniteNumber(v0, 'v0');
  const SU = requireFiniteNumber(spanU, 'spanU');
  const SV = requireFiniteNumber(spanV, 'spanV');
  const TW = requireFiniteNumber(texWidth, 'texWidth');
  const TH = requireFiniteNumber(texHeight, 'texHeight');
  const cx0 = U0 * TW;
  const cy0 = V0 * TH;
  const cx1 = (U0 + SU) * TW;
  const cy1 = (V0 + SV) * TH;
  return [
    requireFiniteNumber(Math.min(cx0 + 0.5, cx1 - 0.5), 'clamp[0]'),
    requireFiniteNumber(Math.min(cy0 + 0.5, cy1 - 0.5), 'clamp[1]'),
    requireFiniteNumber(Math.max(cx1 - 0.5, cx0 + 0.5), 'clamp[2]'),
    requireFiniteNumber(Math.max(cy1 - 0.5, cy0 + 0.5), 'clamp[3]'),
  ];
}

export function resolveTexClampValues(spec, uvRect) {
  const s = requireSpecObject(spec, 'spec');
  const uv = requireVec4(uvRect, 'uvRect');
  const clamp = readSpecField(s, 'clamp', 'spec');
  if (clamp !== undefined && clamp !== null) {
    if (isArrayLikeSequence(clamp)) {
      if (safeLength(clamp) < 4) throw new RangeError('spec.clamp must be [cx0, cy0, cx1, cy1]');
      return Array.from(clamp).slice(0, 4).map((v, idx) => requireFiniteNumber(v, `spec.clamp[${idx}]`));
    }
    if (typeof clamp === 'object') {
      const pick = (keys, fallback, idx) => {
        for (const k of keys) {
          let v;
          try { v = clamp[k]; } catch { throw new RangeError(`spec.clamp.${k}: failed to read field`); }
          if (v !== undefined && v !== null) return requireFiniteNumber(v, `spec.clamp[${idx}]`);
        }
        return fallback;
      };
      return [
        pick(['cx0', 'minX'], 0, 0),
        pick(['cy0', 'minY'], 0, 1),
        pick(['cx1', 'maxX'], 1, 2),
        pick(['cy1', 'maxY'], 1, 3),
      ];
    }
    throw new TypeError('spec.clamp must be [cx0, cy0, cx1, cy1]');
  }
  const texSize = readSpecField(s, 'texSize', 'spec');
  const texWidthField = readSpecField(s, 'texWidth', 'spec');
  const texHeightField = readSpecField(s, 'texHeight', 'spec');
  let texW;
  let texH;
  if (texWidthField !== undefined) {
    texW = requireFiniteNumber(texWidthField, 'texWidth');
    if (texW <= 0) throw new RangeError(`texWidth: expected positive finite number, got ${safeDescribeValue(texWidthField)}`);
  } else if (texSize !== undefined && texSize !== null) {
    if (isArrayLikeSequence(texSize)) {
      if (safeLength(texSize) < 2) throw new RangeError('texSize array must be [width, height]');
      texW = requireFiniteNumber(texSize[0], 'texSize[0]');
      if (texW <= 0) throw new RangeError(`texSize[0]: expected positive finite number, got ${safeDescribeValue(texSize[0])}`);
    } else if (typeof texSize === 'object' && texSize.width !== undefined) {
      texW = requireFiniteNumber(readSpecField(texSize, 'width', 'texSize'), 'texSize.width');
      if (texW <= 0) throw new RangeError(`texSize.width: expected positive finite number, got ${safeDescribeValue(texW)}`);
    }
  }
  if (texHeightField !== undefined) {
    texH = requireFiniteNumber(texHeightField, 'texHeight');
    if (texH <= 0) throw new RangeError(`texHeight: expected positive finite number, got ${safeDescribeValue(texHeightField)}`);
  } else if (texSize !== undefined && texSize !== null) {
    if (isArrayLikeSequence(texSize)) {
      if (safeLength(texSize) < 2) throw new RangeError('texSize array must be [width, height]');
      texH = requireFiniteNumber(texSize[1], 'texSize[1]');
      if (texH <= 0) throw new RangeError(`texSize[1]: expected positive finite number, got ${safeDescribeValue(texSize[1])}`);
    } else if (typeof texSize === 'object' && texSize.height !== undefined) {
      texH = requireFiniteNumber(readSpecField(texSize, 'height', 'texSize'), 'texSize.height');
      if (texH <= 0) throw new RangeError(`texSize.height: expected positive finite number, got ${safeDescribeValue(texH)}`);
    }
  }
  if (texW !== undefined && texH !== undefined) {
    return computeTexelClampValues(uv[0], uv[1], uv[2], uv[3], texW, texH);
  }
  if (texW !== undefined || texH !== undefined) {
    throw new RangeError('texSize: both texWidth and texHeight are required when either is present');
  }
  // No texSize given: permissive texel range that never collapses sampling onto texel (0, 0).
  return [-1000000, -1000000, 1000000, 1000000];
}

function soaLengthHint(soa) {
  const read = (key) => {
    try { return soa[key]; } catch { throw new RangeError(`soa.${key}: failed to read column`); }
  };
  for (const key of ['nodeKeys', 'keys', 'nodeIds', 'boxIds', 'x', 'w']) {
    const col = read(key);
    if (isArrayLikeSequence(col)) return safeLength(col) || 0;
  }
  const boxRect = read('boxRect');
  if (isArrayLikeSequence(boxRect)) return Math.floor((safeLength(boxRect) || 0) / 4);
  const raw = read('raw');
  if (isArrayLikeSequence(raw)) {
    const strideField = read('stride');
    const stride = strideField !== undefined ? requirePositiveInt(strideField, 'soa.stride') : DEFAULT_KERNEL_SOA_STRIDE;
    return Math.floor((safeLength(raw) || 0) / stride);
  }
  return 0;
}

export function unwrapBoxesSoA(source) {
  if (!source || typeof source !== 'object') {
    throw new TypeError('boxesSoA source must be an object (SoA columns or { boxesSoA } session result)');
  }
  let boxed;
  let nested;
  try {
    boxed = source.boxesSoA;
    nested = source.soa;
  } catch {
    throw new RangeError('boxesSoA source: failed to read boxesSoA/soa fields');
  }
  if (boxed !== undefined && boxed !== null) return boxed;
  if (nested !== undefined && nested !== null && typeof nested === 'object') {
    let has;
    try {
      has = nested.x !== undefined || nested.boxRect !== undefined || nested.raw !== undefined;
    } catch {
      throw new RangeError('boxesSoA source: failed to read nested soa fields');
    }
    if (has) return nested;
  }
  return source;
}

function requireSoaIndex(i, boxCount, label) {
  if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= boxCount) {
    throw new RangeError(`${label}: expected integer index in [0, ${boxCount}), got ${safeDescribeValue(i)}`);
  }
  return i === 0 ? 0 : i;
}

function validateColumnsMap(rawColumns, stride) {
  if (rawColumns === undefined || rawColumns === null) return {};
  if (typeof rawColumns !== 'object' || Array.isArray(rawColumns)) {
    throw new TypeError(`columns: expected an object mapping column names to indices, got ${safeDescribeValue(rawColumns)}`);
  }
  const out = {};
  for (const key of Object.keys(rawColumns)) {
    let v;
    try { v = rawColumns[key]; } catch { throw new RangeError(`columns.${key}: failed to read column index`); }
    if (v === undefined) continue;
    const idx = requireNonNegativeInt(v, `columns.${key}`);
    if (idx >= stride) throw new RangeError(`columns.${key}: expected column index < stride ${stride}, got ${idx}`);
    out[key] = idx;
  }
  return out;
}

export function readKernelSoa(source, options = {}) {
  const opts = requireOptionsObject(options, 'options');
  const soa = unwrapBoxesSoA(source);
  if (!soa || typeof soa !== 'object') {
    throw new TypeError('boxesSoA source must be an object (SoA columns or { boxesSoA } session result)');
  }
  const readSoa = (key) => {
    try { return soa[key]; } catch { throw new RangeError(`soa.${key}: failed to read column`); }
  };
  const optColumns = (() => {
    try { return opts.columns; } catch { throw new RangeError('options.columns: failed to read columns'); }
  })();
  const soaColumns = readSoa('columns');
  const hasExplicitColumns = Boolean(optColumns || soaColumns);
  const rawColumnsInput = optColumns || soaColumns || {};
  const strideField = readSoa('stride');
  const stride = strideField !== undefined
    ? requirePositiveInt(strideField, 'soa.stride')
    : DEFAULT_KERNEL_SOA_STRIDE;
  const rawColumns = hasExplicitColumns
    ? validateColumnsMap(rawColumnsInput, stride)
    : {};
  // When caller supplies a custom column map, only use its declared column indices (never leak
  // default stride-12 indices into a custom layout); without custom columns use kernel defaults.
  const columns = hasExplicitColumns ? rawColumns : { ...DEFAULT_KERNEL_SOA_COLUMNS };
  const flagsColumn = rawColumns.flags !== undefined ? rawColumns.flags
    : (rawColumns.boxFlags !== undefined ? rawColumns.boxFlags : (hasExplicitColumns ? undefined : 10));
  const boxCountField = readSoa('boxCount');
  const boxCountRaw = boxCountField !== undefined ? boxCountField : soaLengthHint(soa);
  const boxCount = requireNonNegativeInt(boxCountRaw, 'soa.boxCount');

  const rawFloat32 = readSoa('rawFloat32');
  const rawField = readSoa('raw');
  const raw = isArrayLikeSequence(rawFloat32) ? rawFloat32 : (isArrayLikeSequence(rawField) ? rawField : null);
  const boxRectField = readSoa('boxRect');
  const boxRect = isArrayLikeSequence(boxRectField) ? boxRectField : null;
  const boxContentField = readSoa('boxContent');
  const boxContent = isArrayLikeSequence(boxContentField) ? boxContentField : null;

  const columnReader = (name, vec4Array, vec4Index, fallbackValue = 0, explicitColIndex) => {
    const direct = readSoa(name === 'flags' ? 'boxFlags' in soa ? 'flags' : 'flags' : name);
    const directCol = name === 'flags' ? (() => {
      const f = readSoa('flags');
      if (isArrayLikeSequence(f)) return f;
      const bf = readSoa('boxFlags');
      return isArrayLikeSequence(bf) ? bf : undefined;
    })() : direct;
    if (isArrayLikeSequence(directCol)) {
      const len = safeLength(directCol) || 0;
      if (len < boxCount) {
        throw new RangeError(`readKernelSoa: column ${name} length ${len} < boxCount ${boxCount}`);
      }
      return (i) => directCol[i];
    }
    if (vec4Array && vec4Array.length >= boxCount * 4) {
      return (i) => vec4Array[i * 4 + vec4Index];
    }
    const colIdx = explicitColIndex !== undefined ? explicitColIndex : columns[name];
    if (raw && raw.length >= boxCount * stride && colIdx !== undefined && colIdx >= 0 && colIdx < stride) {
      return (i) => raw[i * stride + colIdx];
    }
    return () => fallbackValue;
  };

  const nodeKeysField = readSoa('nodeKeys');
  const keysField = readSoa('keys');
  const nodeKeysCol = isArrayLikeSequence(nodeKeysField) ? nodeKeysField
    : (isArrayLikeSequence(keysField) ? keysField : null);
  if (nodeKeysCol && (safeLength(nodeKeysCol) || 0) < boxCount) {
    throw new RangeError(`readKernelSoa: column nodeKeys length ${safeLength(nodeKeysCol)} < boxCount ${boxCount}`);
  }
  const nodeIdsField = readSoa('nodeIds');
  const boxIdsField = readSoa('boxIds');
  const nodeIdsCol = isArrayLikeSequence(nodeIdsField) ? nodeIdsField
    : (isArrayLikeSequence(boxIdsField) ? boxIdsField : null);

  const x = columnReader('x', boxRect, 0);
  const y = columnReader('y', boxRect, 1);
  const w = columnReader('w', boxRect, 2);
  const h = columnReader('h', boxRect, 3);
  const contentX = columnReader('contentX', boxContent, 0);
  const contentY = columnReader('contentY', boxContent, 1);
  const contentW = columnReader('contentW', boxContent, 2);
  const contentH = columnReader('contentH', boxContent, 3);
  const baselineY = columnReader('baselineY', null, 0, 0);
  const flags = columnReader('flags', null, 0, 0, flagsColumn);
  const lineCount = columnReader('lineCount', null, 0, 0);
  const nodeIdReader = nodeIdsCol && nodeIdsCol.length >= boxCount
    ? (i) => nodeIdsCol[i] >>> 0
    : columnReader('nodeId', null, 0, 0);

  const nodeKeys = new Array(boxCount);
  const nodeIds = new Array(boxCount);
  for (let i = 0; i < boxCount; i += 1) {
    nodeIds[i] = Number(nodeIdReader(i)) >>> 0;
    nodeKeys[i] = nodeKeysCol ? nodeKeysCol[i] : nodeIds[i];
  }

  const reader = (fn) => (i) => {
    const idx = requireSoaIndex(i, boxCount, 'i');
    let v;
    try { v = fn(idx); } catch { throw new RangeError('boxesSoA value: failed to read column value'); }
    return requireFiniteNumber(v, 'boxesSoA value');
  };
  return {
    boxCount,
    stride,
    soa,
    nodeKeys,
    nodeIds,
    x: reader(x),
    y: reader(y),
    w: reader(w),
    h: reader(h),
    contentX: reader(contentX),
    contentY: reader(contentY),
    contentW: reader(contentW),
    contentH: reader(contentH),
    baselineY: reader(baselineY),
    flags: (i) => {
      const idx = requireSoaIndex(i, boxCount, 'i');
      let v;
      try { v = flags(idx); } catch { throw new RangeError('boxesSoA value: failed to read flags'); }
      if (typeof v !== 'number') {
        throw new RangeError(`boxesSoA value: expected finite number, got ${safeDescribeValue(v)}`);
      }
      return Number(v) >>> 0;
    },
    lineCount: (i) => {
      const idx = requireSoaIndex(i, boxCount, 'i');
      let v;
      try { v = lineCount(idx); } catch { throw new RangeError('boxesSoA value: failed to read lineCount'); }
      if (typeof v !== 'number') {
        throw new RangeError(`boxesSoA value: expected finite number, got ${safeDescribeValue(v)}`);
      }
      return Number(v) >>> 0;
    },
  };
}

function normalizeSpecObject(rawSpec) {
  if (typeof rawSpec === 'number') return { instanceSlot: rawSpec };
  return rawSpec;
}

function safeStringKey(key) {
  if (typeof key === 'string') return key;
  if (typeof key === 'number') return String(key);
  return null;
}

function readMappingEntry(mapping, key) {
  if (mapping == null) return undefined;
  if (typeof mapping === 'function') return normalizeSpecObject(mapping(key));
  if (mapping instanceof Map) {
    if (mapping.has(key)) return normalizeSpecObject(mapping.get(key));
    if (typeof key !== 'string') {
      const sk = safeStringKey(key);
      if (sk !== null && mapping.has(sk)) return normalizeSpecObject(mapping.get(sk));
    }
    return undefined;
  }
  if (Array.isArray(mapping)) return undefined;
  if (typeof mapping === 'object') {
    try {
      if (Object.prototype.hasOwnProperty.call(mapping, key)) return normalizeSpecObject(mapping[key]);
    } catch {
      throw new RangeError(`mapping: failed to read entry for key ${safeDescribeValue(key)}`);
    }
    const strKey = safeStringKey(key);
    if (strKey !== null && strKey !== key) {
      try {
        if (Object.prototype.hasOwnProperty.call(mapping, strKey)) return normalizeSpecObject(mapping[strKey]);
      } catch {
        throw new RangeError(`mapping: failed to read entry for key ${safeDescribeValue(key)}`);
      }
    }
    return undefined;
  }
  throw new TypeError('mapping must be a plain object, Map, array of { nodeKey, ... }, or resolver function');
}

function normalizeMappingContainer(mapping) {
  if (!Array.isArray(mapping)) return mapping;
  const out = new Map();
  for (let i = 0; i < mapping.length; i += 1) {
    let entry;
    let key;
    try {
      entry = mapping[i];
      if (!entry || typeof entry !== 'object') {
        throw new TypeError(`mapping[${i}] must be an object with nodeKey/key`);
      }
      key = entry.nodeKey !== undefined ? entry.nodeKey
        : (entry.key !== undefined ? entry.key : entry.externalKey);
    } catch (err) {
      if (err instanceof TypeError) throw err;
      throw new RangeError(`mapping[${i}]: failed to read nodeKey/key`);
    }
    if (key === undefined || key === null) {
      throw new TypeError(`mapping[${i}] is missing nodeKey/key`);
    }
    out.set(key, entry);
  }
  return out;
}

function explicitSlotOf(spec) {
  if (!spec || typeof spec !== 'object') return undefined;
  for (const k of ['instanceSlot', 'slotIndexInPool', 'slotIndex', 'slot']) {
    let v;
    try { v = spec[k]; } catch { throw new RangeError(`spec.${k}: failed to read explicit slot`); }
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function lookupNodeSpec(mapping, nodeKey, nodeId) {
  let spec = readMappingEntry(mapping, nodeKey);
  if (spec === undefined) {
    const sk = safeStringKey(nodeKey);
    if (sk !== null && sk !== nodeKey) spec = readMappingEntry(mapping, sk);
  }
  if (spec === undefined && nodeId !== undefined) spec = readMappingEntry(mapping, nodeId);
  return spec;
}

function validateNormalizedSoa(soa) {
  const fail = () => { throw new TypeError('options.normalizedSoa: expected a readKernelSoa result with boxCount, nodeKeys, nodeIds and column readers'); };
  if (!soa || typeof soa !== 'object') fail();
  let boxCount;
  let nodeKeys;
  let nodeIds;
  let readers;
  try {
    boxCount = soa.boxCount;
    nodeKeys = soa.nodeKeys;
    nodeIds = soa.nodeIds;
    readers = [soa.x, soa.y, soa.w, soa.h, soa.contentX, soa.contentY, soa.contentW, soa.contentH, soa.baselineY, soa.flags, soa.lineCount];
  } catch {
    fail();
  }
  if (!Number.isInteger(boxCount) || boxCount < 0) fail();
  if (!Array.isArray(nodeKeys) || nodeKeys.length < boxCount) fail();
  if (!Array.isArray(nodeIds) || nodeIds.length < boxCount) fail();
  for (const r of readers) if (typeof r !== 'function') fail();
  return soa;
}

function resolveCapacitySlots(options, label) {
  const cap = options.capacitySlots;
  const poolCap = options.poolSlotCapacity;
  const hasCap = cap !== undefined && cap !== null;
  const hasPool = poolCap !== undefined && poolCap !== null;
  if (hasCap && hasPool) {
    const a = requirePositiveInt(cap, 'capacitySlots');
    const b = requirePositiveInt(poolCap, 'poolSlotCapacity');
    if (a !== b) throw new RangeError(`capacitySlots (${a}) and poolSlotCapacity (${b}) disagree`);
    return a;
  }
  if (hasCap) return requirePositiveInt(cap, 'capacitySlots');
  if (hasPool) return requirePositiveInt(poolCap, 'poolSlotCapacity');
  return null;
}

function cloneSpecShallow(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const out = {};
  for (const key of Object.keys(spec)) {
    Object.defineProperty(out, key, {
      value: spec[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

// Resolves SoA boxes to unique pool slot indices and unique slotIds.
// Rules:
// - Explicit slots (including numeric shorthand) are reserved BEFORE any auto claim.
// - Auto claims (cached or fresh) never reuse a slot already claimed by another nodeKey in this frame,
//   never collide with reserved explicit slots, and never exceed capacitySlots (if provided).
// - Conflicting claims are deterministically reassigned to a free slot in [0, capacitySlots) and
//   recorded in slotReassignments; when no slot is free below capacitySlots, entry.overflow = true.
export function resolveSoaMapping(source, mappingInput, options = {}) {
  const opts = requireOptionsObject(options, 'options');
  let normalizedSoa;
  try { normalizedSoa = opts.normalizedSoa; } catch { throw new RangeError('options.normalizedSoa: failed to read normalizedSoa'); }
  const soa = normalizedSoa
    ? validateNormalizedSoa(normalizedSoa)
    : readKernelSoa(source, opts);
  const mapping = normalizeMappingContainer(mappingInput);
  let defaultSpecRaw;
  let mapUnmappedRaw;
  let slotCacheRaw;
  try {
    defaultSpecRaw = opts.defaultSpec;
    mapUnmappedRaw = opts.mapUnmapped;
    slotCacheRaw = opts.slotCache;
  } catch {
    throw new RangeError('options: failed to read defaultSpec/mapUnmapped/slotCache');
  }
  const defaultSpec = defaultSpecRaw && typeof defaultSpecRaw === 'object' && !Array.isArray(defaultSpecRaw) ? defaultSpecRaw : {};
  const mapUnmapped = mapUnmappedRaw !== undefined ? Boolean(mapUnmappedRaw) : mapping == null;
  let slotCache = null;
  if (slotCacheRaw !== undefined && slotCacheRaw !== null) {
    if (!(slotCacheRaw instanceof Map)) {
      throw new TypeError(`options.slotCache: expected a Map, got ${safeDescribeValue(slotCacheRaw)}`);
    }
    slotCache = slotCacheRaw;
  }
  const capacitySlots = resolveCapacitySlots(opts, 'options');
  let firstSlotIndexRaw;
  try { firstSlotIndexRaw = opts.firstSlotIndex; } catch { throw new RangeError('options.firstSlotIndex: failed to read firstSlotIndex'); }
  const firstSlotIndex = firstSlotIndexRaw !== undefined ? requireNonNegativeInt(firstSlotIndexRaw, 'firstSlotIndex') : 0;

  const preEntries = [];
  const reservedSlots = new Set();
  let unmappedCount = 0;

  for (let i = 0; i < soa.boxCount; i += 1) {
    const nodeKey = soa.nodeKeys[i];
    let spec = lookupNodeSpec(mapping, nodeKey, soa.nodeIds[i]);
    if (spec === false || (spec == null && !mapUnmapped)) {
      unmappedCount += 1;
      continue;
    }
    if (spec !== undefined && spec !== null && typeof spec !== 'object') {
      spec = normalizeSpecObject(spec);
      if (!spec || typeof spec !== 'object') {
        throw new TypeError(`mapping spec for key ${String(nodeKey)} must be an object, slot number, or false`);
      }
    }
    let mergedSpec;
    try {
      mergedSpec = Object.keys(defaultSpec).length > 0
        ? { ...cloneSpecShallow(defaultSpec), ...cloneSpecShallow(spec || {}) }
        : cloneSpecShallow(spec || {});
    } catch {
      throw new RangeError(`mapping spec for key ${safeDescribeValue(nodeKey)}: failed to clone spec`);
    }
    const rawExplicit = explicitSlotOf(mergedSpec);
    let explicitSlot;
    if (rawExplicit !== undefined) {
      if (Number.isInteger(rawExplicit) && rawExplicit >= 0) {
        explicitSlot = rawExplicit === 0 ? 0 : rawExplicit;
        reservedSlots.add(explicitSlot);
      } else {
        explicitSlot = rawExplicit;
      }
    }
    preEntries.push({ soaIndex: i, nodeKey, nodeId: soa.nodeIds[i], spec: mergedSpec, rawExplicit, explicitSlot });
  }

  const claimedPoolSlots = new Map();
  const slotReassignments = [];
  const slotConflicts = [];

  const inBounds = (slot) => Number.isInteger(slot) && slot >= 0 && (capacitySlots === null || slot < capacitySlots);

  // Slot claims are per-ROW so duplicate nodeKeys from fn/resolver mappings or malformed SoA
  // never alias onto one pool slot. SlotCache still reads/writes the shared nodeKey slot
  // (first resolved row wins the cache write) for stable-slot callers.
  const claimedByPre = new Map();
  const cachedSlotsUsedByCache = new Set();
  for (const pre of preEntries) pre.claimKey = Symbol('soaRow');

  // Pass 1: assign non-conflicting explicit slots first so auto claims never steal them.
  for (const pre of preEntries) {
    if (pre.explicitSlot !== undefined && (!Number.isInteger(pre.explicitSlot) || pre.explicitSlot < 0)) {
      pre.overflowReason = 'invalid-explicit-slot';
      continue;
    }
    if (pre.explicitSlot !== undefined && capacitySlots !== null && pre.explicitSlot >= capacitySlots) {
      pre.overflowReason = 'explicit-slot-out-of-capacity';
      continue;
    }
    if (pre.explicitSlot !== undefined && inBounds(pre.explicitSlot) && !claimedPoolSlots.has(pre.explicitSlot)) {
      claimedPoolSlots.set(pre.explicitSlot, pre.claimKey);
      claimedByPre.set(pre, pre.explicitSlot);
    }
  }

  // Pass 2: assign auto (or conflicted explicit) slots.
  for (const pre of preEntries) {
    if (pre.overflowReason) continue;
    if (claimedByPre.get(pre) === pre.explicitSlot && pre.explicitSlot !== undefined) continue;

    const key = pre.nodeKey;
    const hadExplicit = pre.rawExplicit !== undefined;
    let cached;
    if (slotCache) {
      try {
        cached = slotCache.has(key) ? slotCache.get(key) : undefined;
      } catch {
        cached = undefined;
      }
      if (cached !== undefined && !inBounds(cached) && Number.isInteger(cached) && cached >= 0 && capacitySlots !== null && cached >= capacitySlots) {
        cached = undefined;
      }
      if (cached !== undefined && !(Number.isInteger(cached) && cached >= 0)) cached = undefined;
      if (cached === 0) cached = 0;
    }
    const preferCached = !hadExplicit && inBounds(cached)
      && !claimedPoolSlots.has(cached)
      && !reservedSlots.has(cached)
      && !cachedSlotsUsedByCache.has(cached);
    let chosen = preferCached ? cached : null;
    if (chosen === null) {
      let candidate = firstSlotIndex;
      while (candidate < 1000000) {
        if (inBounds(candidate) && !claimedPoolSlots.has(candidate) && !reservedSlots.has(candidate)) {
          chosen = candidate;
          break;
        }
        candidate += 1;
      }
    }

    if (chosen === null || chosen === undefined) {
      pre.overflowReason = hadExplicit ? 'slot-conflict-no-free-slot' : 'no-free-slot-in-capacity';
      if (hadExplicit) {
        const holder = preEntries.find((p) => p.claimKey === claimedPoolSlots.get(pre.explicitSlot));
        slotConflicts.push({ nodeKey: key, requestedSlot: pre.explicitSlot, holderKey: holder ? holder.nodeKey : null });
      }
      continue;
    }

    if (hadExplicit) {
      slotReassignments.push({ nodeKey: key, fromSlot: pre.explicitSlot, toSlot: chosen, reason: pre.explicitSlot >= 0 ? 'slot-conflict' : 'invalid-explicit-slot' });
      slotConflicts.push({ nodeKey: key, requestedSlot: pre.explicitSlot, resolvedSlot: chosen });
    }
    claimedPoolSlots.set(chosen, pre.claimKey);
    claimedByPre.set(pre, chosen);
    if (slotCache && !cachedSlotsUsedByCache.has(chosen)) {
      try { if (!slotCache.has(key)) slotCache.set(key, chosen); } catch { /* cache write is best-effort */ }
    }
    cachedSlotsUsedByCache.add(chosen);
  }

  const resolved = [];
  const slotCacheWritten = new Set();
  const claimedSlotIds = new Map();
  let overflowCountFromSlots = 0;

  for (const pre of preEntries) {
    if (pre.overflowReason) {
      overflowCountFromSlots += 1;
      resolved.push({
        soaIndex: pre.soaIndex,
        nodeKey: pre.nodeKey,
        nodeId: pre.nodeId,
        spec: pre.spec,
        slotIndexInPool: Number.isInteger(pre.explicitSlot) ? pre.explicitSlot : null,
        slotId: null,
        overflow: true,
        overflowReason: pre.overflowReason,
        requestedExplicitSlot: Number.isInteger(pre.explicitSlot) ? pre.explicitSlot : null,
      });
      continue;
    }
    const slotIndexInPool = claimedByPre.get(pre);
    let slotId = pre.spec.slotId !== undefined && pre.spec.slotId !== null
      ? requireNonNegativeInt(pre.spec.slotId, 'spec.slotId')
      : slotIndexInPool;
    if (claimedSlotIds.has(slotId) && claimedSlotIds.get(slotId) !== pre.claimKey) {
      let alt = slotIndexInPool;
      while (claimedSlotIds.has(alt)) alt += 1;
      slotId = alt;
    }
    if (slotCache && !slotCacheWritten.has(pre.nodeKey)) {
      slotCacheWritten.add(pre.nodeKey);
      try { slotCache.set(pre.nodeKey, slotIndexInPool); } catch { /* cache write is best-effort */ }
    }
    claimedSlotIds.set(slotId, pre.claimKey);
    resolved.push({
      soaIndex: pre.soaIndex,
      nodeKey: pre.nodeKey,
      nodeId: pre.nodeId,
      spec: pre.spec,
      slotIndexInPool,
      slotId,
      overflow: false,
    });
  }

  return {
    soa,
    entries: resolved,
    unmappedCount,
    overflowCount: overflowCountFromSlots,
    overflowSlots: resolved.filter((e) => e.overflow && Number.isInteger(e.slotIndexInPool) && e.slotIndexInPool >= 0).map((e) => e.slotIndexInPool),
    overflowKeys: resolved.filter((e) => e.overflow).map((e) => e.nodeKey),
    slotReassignments,
    slotConflicts,
    reservedSlots: Array.from(reservedSlots).sort((a, b) => a - b),
  };
}

function pushF32Patch(patches, byteOffset, values, stride, label) {
  const off = requireNonNegativeInt(byteOffset, `${label}.byteOffset`);
  if (off % 4 !== 0) throw new RangeError(`${label}.byteOffset must be 4-byte aligned, got ${off}`);
  if (!isArrayLikeSequence(values) || (safeLength(values) || 0) === 0) {
    throw new TypeError(`${label}.values must be a non-empty numeric array`);
  }
  const count = safeLength(values);
  const byteLength = count * 4;
  if (off + byteLength > stride) {
    throw new RangeError(`${label}: patch [${off}, ${off + byteLength}) exceeds instance stride ${stride}`);
  }
  const f32Values = new Array(count);
  for (let j = 0; j < count; j += 1) f32Values[j] = cleanF32(values[j], `${label}.values[${j}]`);
  patches.push({ byteOffset: off, values: f32Values });
}

function soaReader(soa, i) {
  const read = (name) => {
    let fn;
    try { fn = soa[name]; } catch { throw new RangeError(`soa.${name}: failed to read column reader`); }
    if (typeof fn !== 'function') throw new TypeError(`soa.${name}: expected a reader function`);
    let v;
    try { v = fn(i); } catch { throw new RangeError(`soa.${name}: failed to read value at index ${i}`); }
    return v;
  };
  return read;
}

function soaSourceValue(sourceName, soa, i) {
  const read = soaReader(soa, i);
  switch (sourceName) {
    case 'x': return read('x');
    case 'y': return read('y');
    case 'w': return read('w');
    case 'h': return read('h');
    case 'contentX': return read('contentX');
    case 'contentY': return read('contentY');
    case 'contentW': return read('contentW');
    case 'contentH': return read('contentH');
    case 'baselineY': return read('baselineY');
    case 'lineCount': return read('lineCount');
    case 'flags':
    case 'boxFlags': return read('flags');
    case 'nodeId': {
      let ids;
      try { ids = soa.nodeIds; } catch { throw new RangeError('soa.nodeIds: failed to read nodeIds'); }
      if (!Array.isArray(ids) && !isArrayLikeSequence(ids)) {
        throw new TypeError('soa.nodeIds: expected an array of node ids');
      }
      return ids[i];
    }
    case 'rect': {
      const x = read('x');
      const y = read('y');
      const w = read('w');
      const h = read('h');
      return [x, y, x + w, y + h];
    }
    case 'content': {
      const cx = read('contentX');
      const cy = read('contentY');
      return [cx, cy, cx + read('contentW'), cy + read('contentH')];
    }
    case 'rectXYWH': return [read('x'), read('y'), read('w'), read('h')];
    case 'contentXYWH': return [read('contentX'), read('contentY'), read('contentW'), read('contentH')];
    case 'rectX1': return read('x') + read('w');
    case 'rectY1': return read('y') + read('h');
    case 'contentX1': return read('contentX') + read('contentW');
    case 'contentY1': return read('contentY') + read('contentH');
    default:
      throw new RangeError(`unknown SoA field source '${safeDescribeValue(sourceName)}'`);
  }
}

function buildContentPatches(patches, contentCfg, contentByteOffsetAlias, soa, i, stride) {
  const read = soaReader(soa, i);
  let cfg = contentCfg;
  if (cfg === undefined || cfg === null) {
    if (contentByteOffsetAlias === undefined || contentByteOffsetAlias === null) return;
    cfg = { byteOffset: contentByteOffsetAlias };
  } else if (typeof cfg === 'number') {
    cfg = { byteOffset: cfg };
  }
  if (typeof cfg !== 'object') throw new TypeError('spec.content must be a byte offset number or an object');
  const field = (key) => {
    try { return cfg[key]; } catch { throw new RangeError(`spec.content.${key}: failed to read field`); }
  };
  const byteOffset = field('byteOffset') !== undefined ? field('byteOffset') : field('offset');
  if (byteOffset !== undefined && byteOffset !== null && field('enabled') !== false) {
    const cx = read('contentX');
    const cy = read('contentY');
    const cw = read('contentW');
    const ch = read('contentH');
    const values = field('layout') === 'xywh' ? [cx, cy, cw, ch] : [cx, cy, cx + cw, cy + ch];
    pushF32Patch(patches, byteOffset, values, stride, 'content rect');
  }
  const baselineOff = field('baselineByteOffset');
  if (baselineOff !== undefined && baselineOff !== null) {
    pushF32Patch(patches, baselineOff, [read('baselineY')], stride, 'content.baselineY');
  }
  const lineCountOff = field('lineCountByteOffset');
  if (lineCountOff !== undefined && lineCountOff !== null) {
    pushF32Patch(patches, lineCountOff, [read('lineCount')], stride, 'content.lineCount');
  }
  const contentWOff = field('contentWByteOffset');
  if (contentWOff !== undefined && contentWOff !== null) {
    pushF32Patch(patches, contentWOff, [read('contentW')], stride, 'content.contentW');
  }
  const contentHOff = field('contentHByteOffset');
  if (contentHOff !== undefined && contentHOff !== null) {
    pushF32Patch(patches, contentHOff, [read('contentH')], stride, 'content.contentH');
  }
}

function finiteOrDefault(value, label, fallback) {
  if (value === undefined) return fallback;
  return requireFiniteNumber(value, label);
}

function boxCountOfSoa(soa) {
  let bc;
  try { bc = soa.boxCount; } catch { throw new RangeError('soa.boxCount: failed to read boxCount'); }
  if (typeof bc !== 'number' || !Number.isInteger(bc) || bc < 0) {
    throw new TypeError(`soa.boxCount: expected a non-negative integer boxCount, got ${safeDescribeValue(bc)}`);
  }
  return bc;
}

export function computeSoaFieldPatches(soa, i, spec = {}, options = {}) {
  if (!soa || typeof soa !== 'object') throw new TypeError('soa: expected a readKernelSoa result');
  if (spec === null) throw new TypeError('spec: expected an object or undefined, got null');
  const s = requireSpecObject(spec, 'spec');
  const opts = requireOptionsObject(options, 'options');
  const boxCount = boxCountOfSoa(soa);
  const idx = requireSoaIndex(i, boxCount, 'i');
  const read = soaReader(soa, idx);
  const familyInput = resolveSpecProgramFamilyInput(s, opts);
  const programFamily = typeof familyInput === 'number'
    ? (resolveInstanceFamily(familyInput) === 'vec' ? (familyInput === 3 ? 'vec-filter-a' : 'vec-a') : (familyInput === 2 ? 'clip-text-b' : 'tex-b'))
    : familyInput;
  const family = resolveInstanceFamily(familyInput);
  const optStride = readSpecField(opts, 'stride', 'options');
  const specStride = readSpecField(s, 'stride', 'spec');
  const stride = optStride !== undefined
    ? requirePositiveInt(optStride, 'stride')
    : (specStride !== undefined ? requirePositiveInt(specStride, 'spec.stride') : resolveInstanceStride(programFamily));
  const familyOffsets = family === 'vec' ? INSTANCE_FIELD_BYTE_OFFSETS.vec : INSTANCE_FIELD_BYTE_OFFSETS.tex;
  const patches = [];
  let texAuxUvDefaultPending = false;

  const originX = readSpecField(s, 'originX', 'spec');
  const originY = readSpecField(s, 'originY', 'spec');
  const translateX = readSpecField(s, 'translateX', 'spec');
  const translateY = readSpecField(s, 'translateY', 'spec');
  const hasExplicitOrigin = originX !== undefined || originY !== undefined
    || translateX !== undefined || translateY !== undefined;
  const localRect = readSpecField(s, 'localRect', 'spec');
  const screenSpace = readSpecField(s, 'screenSpace', 'spec');
  const localMode = localRect === true || (hasExplicitOrigin && localRect !== false && screenSpace !== true);
  const pickOrigin = (primary, fallback, label) => {
    if (primary !== undefined) return requireFiniteNumber(primary, label);
    if (fallback !== undefined) return requireFiniteNumber(fallback, label);
    return 0;
  };
  const tx = localMode ? pickOrigin(originX, translateX, 'spec.originX') : 0;
  const ty = localMode ? pickOrigin(originY, translateY, 'spec.originY') : 0;

  const xRaw = read('x');
  const yRaw = read('y');
  const wRaw = read('w');
  const hRaw = read('h');
  const x = requireFiniteNumber(xRaw, 'soa.x');
  const y = requireFiniteNumber(yRaw, 'soa.y');
  const w = requireFiniteNumber(wRaw, 'soa.w');
  const h = requireFiniteNumber(hRaw, 'soa.h');
  const dx = finiteOrDefault(readSpecField(s, 'rectOffsetX', 'spec'), 'spec.rectOffsetX', 0);
  const dy = finiteOrDefault(readSpecField(s, 'rectOffsetY', 'spec'), 'spec.rectOffsetY', 0);
  const dw = finiteOrDefault(readSpecField(s, 'rectWidthDelta', 'spec'), 'spec.rectWidthDelta', 0);
  const dh = finiteOrDefault(readSpecField(s, 'rectHeightDelta', 'spec'), 'spec.rectHeightDelta', 0);

  const x0 = x + dx - tx;
  const y0 = y + dy - ty;
  const rectLayout = readSpecField(s, 'rectLayout', 'spec');
  const rectValues = rectLayout === 'xywh'
    ? [x0, y0, w + dw, h + dh]
    : [x0, y0, x0 + w + dw, y0 + h + dh];
  if (readSpecField(s, 'writeRect', 'spec') !== false) {
    pushF32Patch(patches, familyOffsets.rect, rectValues, stride, 'rect');
  }

  if (readSpecField(s, 'writeMatrix', 'spec') !== false) {
    const matRaw = readSpecField(s, 'matrixLinear', 'spec');
    let matLinear = [1, 0, 0, 1];
    if (matRaw !== undefined) {
      if (typeof matRaw === 'string' || !isArrayLikeSequence(matRaw)) {
        throw new TypeError('spec.matrixLinear must be a numeric array');
      }
      matLinear = Array.from(matRaw, (v, vi) => requireFiniteNumber(v, `spec.matrixLinear[${vi}]`));
    }
    pushF32Patch(patches, familyOffsets.matLinear, matLinear, stride, 'matrixLinear');
  }
  if (readSpecField(s, 'writeTranslation', 'spec') !== false) {
    pushF32Patch(patches, familyOffsets.matT, [tx, ty], stride, 'translation');
  }

  if (family === 'vec') {
    const primMode = resolvePrimMode(s);
    const geom = computeVecGeometryFields(s, primMode);
    if (readSpecField(s, 'writeOpacity', 'spec') !== false) {
      const opRaw = readSpecField(s, 'opacity', 'spec');
      const opacity = opRaw !== undefined ? requireFiniteNumber(opRaw, 'spec.opacity') : 1;
      pushF32Patch(patches, familyOffsets.opacity, [opacity], stride, 'opacity');
    }
    if (readSpecField(s, 'writePrimParam', 'spec') !== false) {
      const sfRaw = readSpecField(s, 'subFlags', 'spec');
      const subFlags = sfRaw !== undefined ? requireNonNegativeInt(sfRaw, 'spec.subFlags') : 0;
      pushF32Patch(patches, familyOffsets.primParam, [primMode + subFlags * 256], stride, 'primParam');
    }
    if (readSpecField(s, 'writeColor', 'spec') !== false) {
      const cr = readSpecField(s, 'colorRgba', 'spec');
      const c = readSpecField(s, 'color', 'spec');
      const color = cr !== undefined ? cr : (c !== undefined ? c : [1, 1, 1, 1]);
      let normalized;
      try { normalized = normalizeColorValue(color, 'spec.color'); }
      catch (err) {
        if (err instanceof RangeError || err instanceof TypeError) throw err;
        throw new RangeError('spec.color: failed to normalize color');
      }
      pushF32Patch(patches, familyOffsets.color, normalized, stride, 'color');
    }
    // Always write radii, insets, inner-hole radii and hole/cov/param vec4 so switching between
    // fill/ring/gradient or dropping radii/insets zeroes stale fields and marks them dirty.
    pushF32Patch(patches, familyOffsets.r01, geom.r01, stride, 'radii.r01');
    pushF32Patch(patches, familyOffsets.r23, geom.r23, stride, 'radii.r23');
    pushF32Patch(patches, familyOffsets.insets, geom.insets, stride, 'insets');
    pushF32Patch(patches, familyOffsets.hr01, geom.hr01, stride, 'hr01');
    pushF32Patch(patches, familyOffsets.hr23, geom.hr23, stride, 'hr23');
    pushF32Patch(patches, familyOffsets.holeCovParam, [
      geom.holeOffset[0], geom.holeOffset[1], geom.covPow, geom.paramRow,
    ], stride, 'holeCovParam');
  } else {
    const uvRect = normalizeUvRectValue(s);
    if (readSpecField(s, 'uvRect', 'spec') !== undefined || readSpecField(s, 'uv', 'spec') !== undefined || readSpecField(s, 'writeUvRect', 'spec') !== false) {
      pushF32Patch(patches, familyOffsets.uvRect, uvRect, stride, 'uvRect');
    }
    if (readSpecField(s, 'clamp', 'spec') !== undefined || readSpecField(s, 'writeClamp', 'spec') !== false) {
      pushF32Patch(patches, familyOffsets.clamp, resolveTexClampValues(s, uvRect), stride, 'clamp');
    }
    if (readSpecField(s, 'writeOpacity', 'spec') !== false) {
      const opRaw = readSpecField(s, 'opacity', 'spec');
      const opacity = opRaw !== undefined ? requireFiniteNumber(opRaw, 'spec.opacity') : 1;
      pushF32Patch(patches, familyOffsets.opacity, [opacity], stride, 'opacity');
    }
    const crField = readSpecField(s, 'colorRgba', 'spec');
    const cField = readSpecField(s, 'color', 'spec');
    if (crField !== undefined || cField !== undefined || readSpecField(s, 'writeColor', 'spec') !== false) {
      const color = crField !== undefined ? crField : (cField !== undefined ? cField : [1, 1, 1, 1]);
      let normalized;
      try { normalized = normalizeColorValue(color, 'spec.color'); }
      catch (err) {
        if (err instanceof RangeError || err instanceof TypeError) throw err;
        throw new RangeError('spec.color: failed to normalize color');
      }
      pushF32Patch(patches, familyOffsets.tint, normalized, stride, 'tint');
    }
    if (readSpecField(s, 'writePrimParam', 'spec') !== false) {
      const tmRaw = readSpecField(s, 'texMode', 'spec');
      const texMode = tmRaw !== undefined ? requireNonNegativeInt(tmRaw, 'spec.texMode') : 0;
      const tsRaw = readSpecField(s, 'texSubFlags', 'spec');
      const sfRaw = readSpecField(s, 'subFlags', 'spec');
      const subFlags = tsRaw !== undefined ? requireNonNegativeInt(tsRaw, 'spec.texSubFlags')
        : (sfRaw !== undefined ? requireNonNegativeInt(sfRaw, 'spec.subFlags') : 0);
      pushF32Patch(patches, familyOffsets.texModeParam, [texMode + subFlags * 256], stride, 'texModeParam');
    }
    const texLayerRaw = readSpecField(s, 'texLayer', 'spec');
    const atlasRaw = readSpecField(s, 'atlasPage', 'spec');
    if (texLayerRaw !== undefined || atlasRaw !== undefined || readSpecField(s, 'writeParam', 'spec') !== false) {
      const layerRaw = texLayerRaw !== undefined ? texLayerRaw : (atlasRaw !== undefined ? atlasRaw : 0);
      const layerLabel = texLayerRaw !== undefined ? 'spec.texLayer' : 'spec.atlasPage';
      pushF32Patch(patches, familyOffsets.texLayer, [requireFiniteNumber(layerRaw, layerLabel)], stride, 'texLayer');
    }
    const filterRaw = readSpecField(s, 'filterParamRow', 'spec');
    if (filterRaw !== undefined || readSpecField(s, 'writeParam', 'spec') !== false) {
      const fv = filterRaw !== undefined ? requireFiniteNumber(filterRaw, 'spec.filterParamRow') : -1;
      pushF32Patch(patches, familyOffsets.filterParamRow, [fv], stride, 'filterParamRow');
    }
    const auxURaw = readSpecField(s, 'auxU', 'spec');
    const auxVRaw = readSpecField(s, 'auxV', 'spec');
    if (auxURaw !== undefined || auxVRaw !== undefined || readSpecField(s, 'writeParam', 'spec') !== false) {
      pushF32Patch(patches, familyOffsets.auxU, [auxURaw !== undefined ? requireFiniteNumber(auxURaw, 'spec.auxU') : 0], stride, 'auxU');
      pushF32Patch(patches, familyOffsets.auxV, [auxVRaw !== undefined ? requireFiniteNumber(auxVRaw, 'spec.auxV') : 0], stride, 'auxV');
    }
    const auxUvRaw = readSpecField(s, 'auxUv', 'spec');
    if (auxUvRaw !== undefined && auxUvRaw !== null) {
      if (typeof auxUvRaw === 'string' || !isArrayLikeSequence(auxUvRaw)) {
        throw new TypeError('spec.auxUv must be a numeric array');
      }
      pushF32Patch(patches, familyOffsets.auxUv, Array.from(auxUvRaw, (v, vi) => requireFiniteNumber(v, `spec.auxUv[${vi}]`)), stride, 'auxUv');
    } else if (readSpecField(s, 'writeAuxUv', 'spec') !== false) {
      texAuxUvDefaultPending = true;
    }
  }

  const contentField = readSpecField(s, 'content', 'spec');
  const contentOffsetField = readSpecField(s, 'contentOffset', 'spec');
  const contentByteOffsetField = readSpecField(s, 'contentByteOffset', 'spec');
  buildContentPatches(
    patches,
    contentField,
    contentOffsetField !== undefined ? contentOffsetField : contentByteOffsetField,
    soa,
    idx,
    stride,
  );
  const baselineOff = readSpecField(s, 'baselineByteOffset', 'spec');
  if (baselineOff !== undefined && baselineOff !== null) {
    pushF32Patch(patches, baselineOff, [read('baselineY')], stride, 'baselineByteOffset');
  }
  const lineCountOff = readSpecField(s, 'lineCountByteOffset', 'spec');
  if (lineCountOff !== undefined && lineCountOff !== null) {
    pushF32Patch(patches, lineCountOff, [read('lineCount')], stride, 'lineCountByteOffset');
  }

  const extra = [];
  for (const key of ['contentFields', 'fields']) {
    const list = readSpecField(s, key, 'spec');
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) throw new TypeError(`spec.${key} must be an array`);
    extra.push(...list);
  }
  for (let k = 0; k < extra.length; k += 1) {
    const f = extra[k];
    if (!f || typeof f !== 'object') throw new TypeError(`fields[${k}] must be an object`);
    let sourceName;
    let byteOffset;
    try {
      sourceName = f.source !== undefined ? f.source : (f.column !== undefined ? f.column : f.name);
      byteOffset = f.byteOffset !== undefined ? f.byteOffset : f.offset;
    } catch {
      throw new RangeError(`fields[${k}]: failed to read field descriptor`);
    }
    const val = soaSourceValue(sourceName, soa, idx);
    const values = isArrayLikeSequence(val) ? Array.from(val) : [val];
    pushF32Patch(patches, byteOffset, values, stride, `fields[${k}]`);
  }

  if (texAuxUvDefaultPending) {
    const auxOff = familyOffsets.auxUv;
    const auxEnd = auxOff + 16;
    if (auxEnd <= stride) {
      // Zero only the 4-byte words of AUX_UV that no earlier patch covers: a partial explicit
      // field keeps its words intact while the dropped auxUv words are still cleared (and no
      // covered word is double-dirtied by a second overlapping patch).
      const covered = [false, false, false, false];
      for (const p of patches) {
        const pStart = p.byteOffset;
        const pEnd = p.byteOffset + p.values.length * 4;
        if (pEnd <= auxOff || pStart >= auxEnd) continue;
        for (let w = 0; w < covered.length; w += 1) {
          const wordStart = auxOff + w * 4;
          if (pStart < wordStart + 4 && pEnd > wordStart) covered[w] = true;
        }
      }
      for (let w = 0; w < covered.length; ) {
        if (covered[w]) {
          w += 1;
          continue;
        }
        let runEnd = w + 1;
        while (runEnd < covered.length && !covered[runEnd]) runEnd += 1;
        const zeros = new Array(runEnd - w).fill(0);
        pushF32Patch(patches, auxOff + w * 4, zeros, stride, 'auxUv');
        w = runEnd;
      }
    }
  }

  return patches;
}

function mergeSlotDirtyIntervals(perSlotLocalRanges, maxMergeGapBytes) {
  const out = new Map();
  for (const [slot, ranges] of perSlotLocalRanges) {
    if (ranges.length === 0) continue;
    out.set(slot, mergeByteRanges(ranges, maxMergeGapBytes));
  }
  return out;
}

function sumRangeBytes(ranges) {
  let sum = 0;
  for (const [s, e] of ranges) sum += e - s;
  return sum;
}

export function buildPoolByteRangesFromSlotRanges(bySlotRanges, options = {}) {
  const opts = requireOptionsObject(options, 'options');
  if (!(bySlotRanges instanceof Map)) {
    throw new TypeError(`bySlotRanges: expected a Map of slot -> ranges, got ${safeDescribeValue(bySlotRanges)}`);
  }
  const slotSpanField = readSpecField(opts, 'slotSpan', 'options');
  const slotSpan = requirePositiveInt(slotSpanField !== undefined ? slotSpanField : DEFAULT_SLOT_SPAN, 'slotSpan');
  const poolOffsetField = readSpecField(opts, 'poolByteOffset', 'options');
  const poolByteOffset = poolOffsetField !== undefined
    ? requireNonNegativeInt(poolOffsetField, 'poolByteOffset')
    : 0;
  const mergeGapField = readSpecField(opts, 'mergeGapBytes', 'options');
  const mergeGapBytes = mergeGapField !== undefined
    ? requireNonNegativeInt(mergeGapField, 'mergeGapBytes')
    : 0;
  const alignField = readSpecField(opts, 'alignBytes', 'options');
  const alignBytes = requirePositiveInt(alignField !== undefined ? alignField : 4, 'alignBytes');

  const absolute = [];
  for (const [slot, ranges] of bySlotRanges) {
    const slotIdx = requireNonNegativeInt(slot, 'slot');
    if (ranges === undefined || ranges === null) {
      throw new TypeError(`bySlotRanges[${slotIdx}]: expected an iterable of [start, end] ranges`);
    }
    if (!Array.isArray(ranges) && !(ranges && typeof ranges[Symbol.iterator] === 'function')) {
      throw new TypeError(`bySlotRanges[${slotIdx}]: expected an iterable of [start, end] ranges`);
    }
    let rangeList;
    try {
      rangeList = Array.from(ranges);
    } catch {
      throw new TypeError(`bySlotRanges[${slotIdx}]: expected an iterable of [start, end] ranges`);
    }
    const base = poolByteOffset + slotIdx * slotSpan;
    for (let ri = 0; ri < rangeList.length; ri += 1) {
      const range = rangeList[ri];
      if (!Array.isArray(range) || range.length !== 2) {
        throw new TypeError(`bySlotRanges[${slotIdx}][${ri}]: expected a [start, end] pair`);
      }
      const s = requireNonNegativeInt(range[0], 'range.start');
      const e = requireNonNegativeInt(range[1], 'range.end');
      if (e < s) throw new RangeError(`bySlotRanges[${slotIdx}][${ri}]: end ${e} is before start ${s}`);
      if (e > s) absolute.push([base + s, base + e]);
    }
  }
  if (absolute.length === 0) return [];

  absolute.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const aligned = absolute.map(([s, e]) => [
    Math.floor(s / alignBytes) * alignBytes,
    Math.ceil(e / alignBytes) * alignBytes,
  ]);
  return mergeByteRanges(aligned, mergeGapBytes);
}

// Incremental SoA -> fixed-slot CPU pool writer.
// Stride rules: each entry's instance record stride comes from spec.stride ?? options.stride ??
// resolveInstanceStride(programFamily). Pool slot span defaults to DEFAULT_SLOT_SPAN (256B).
// slotSpan must be 4-byte aligned and >= every written entry's stride; entries never get truncated.
export function writeSoaBoxesToInstancePool(boxesSoA, mapping, options = {}) {
  const opts = requireOptionsObject(options, 'writeSoaBoxesToInstancePool options');
  const slotSpanField = readSpecField(opts, 'slotSpan', 'options');
  const slotSpan = slotSpanField !== undefined
    ? requirePositiveInt(slotSpanField, 'slotSpan')
    : DEFAULT_SLOT_SPAN;
  if (slotSpan % 4 !== 0) throw new RangeError(`slotSpan must be 4-byte aligned, got ${slotSpan}`);

  const overflowPolicyField = readSpecField(opts, 'overflowPolicy', 'options');
  const overflowPolicy = overflowPolicyField === undefined ? 'count' : overflowPolicyField;
  if (overflowPolicy !== 'count' && overflowPolicy !== 'grow') {
    throw new RangeError(`overflowPolicy must be 'count' or 'grow', got ${safeDescribeValue(overflowPolicyField)}`);
  }
  const capacityField = readSpecField(opts, 'capacitySlots', 'options');
  const poolCapacityField = readSpecField(opts, 'poolSlotCapacity', 'options');
  const declaredCapacity = resolveCapacitySlots({
    capacitySlots: capacityField,
    poolSlotCapacity: poolCapacityField,
  }, 'options');

  const resolved = resolveSoaMapping(boxesSoA, mapping, {
    ...opts,
    capacitySlots: overflowPolicy === 'grow' ? null : declaredCapacity,
  });
  const { soa, entries, unmappedCount } = resolved;

  const poolOffsetField = readSpecField(opts, 'poolByteOffset', 'options');
  const baseOffsetField = readSpecField(opts, 'baseByteOffset', 'options');
  const poolByteOffset = poolOffsetField !== undefined
    ? requireNonNegativeInt(poolOffsetField, 'poolByteOffset')
    : (baseOffsetField !== undefined ? requireNonNegativeInt(baseOffsetField, 'baseByteOffset') : 0);

  let poolF32 = readSpecField(opts, 'poolF32', 'options') || null;
  if (poolF32 !== null && !(poolF32 instanceof Float32Array)) {
    throw new TypeError('options.poolF32 must be a Float32Array');
  }
  const poolBytesField = readSpecField(opts, 'poolBytes', 'options');
  if (!poolF32 && poolBytesField) {
    const pb = poolBytesField;
    if (!ArrayBuffer.isView(pb) && !(pb instanceof ArrayBuffer)) {
      throw new TypeError('options.poolBytes must be a typed array view or ArrayBuffer');
    }
    const byteOffset = pb instanceof ArrayBuffer ? 0 : pb.byteOffset;
    const byteLength = pb instanceof ArrayBuffer ? pb.byteLength : pb.byteLength;
    const buffer = pb instanceof ArrayBuffer ? pb : pb.buffer;
    if (byteOffset % 4 !== 0) {
      throw new RangeError(`options.poolBytes: byteOffset ${byteOffset} must be 4-byte aligned for Float32Array view`);
    }
    try {
      poolF32 = new Float32Array(buffer, byteOffset, Math.floor(byteLength / 4));
    } catch {
      throw new RangeError('options.poolBytes: failed to create Float32Array view (misaligned or out-of-bounds)');
    }
    if (pb instanceof ArrayBuffer || pb instanceof DataView) {
    }
  }

  let capacitySlots = declaredCapacity;
  if (poolF32 && capacitySlots === null) {
    capacitySlots = Math.floor((poolF32.length * 4) / slotSpan);
  }
  if (capacitySlots === null) capacitySlots = 64;

  const maxMergeGapField = readSpecField(opts, 'maxMergeGapBytes', 'options');
  const maxMergeGapBytes = maxMergeGapField !== undefined
    ? requireNonNegativeInt(maxMergeGapField, 'maxMergeGapBytes')
    : 0;

  let requiredCapacity = capacitySlots;
  for (const entry of entries) {
    const s = entry.slotIndexInPool;
    if (!entry.overflow && Number.isInteger(s) && s >= 0 && s + 1 > requiredCapacity) requiredCapacity = s + 1;
  }
  if (overflowPolicy === 'grow' && requiredCapacity > capacitySlots) {
    capacitySlots = requiredCapacity;
  }

  const minFloatCount = Math.ceil((capacitySlots * slotSpan) / 4);
  if (!poolF32 || poolF32.length < minFloatCount) {
    const nextF32 = new Float32Array(Math.max(minFloatCount, Math.ceil(capacitySlots * slotSpan / 4)));
    if (poolF32) nextF32.set(poolF32.subarray(0, Math.min(poolF32.length, nextF32.length)));
    poolF32 = nextF32;
  }
  const poolU32 = new Uint32Array(poolF32.buffer, poolF32.byteOffset, poolF32.length);
  const poolBytes = new Uint8Array(poolF32.buffer, poolF32.byteOffset, poolF32.byteLength);

  const perSlotDirty = new Map();
  let writtenBoxes = 0;
  let changedBoxes = 0;
  let writtenFieldValues = 0;
  let changedFieldValues = 0;
  let defaultStride = null;
  let scratchF32 = new Float32Array(16);
  let scratchU32 = new Uint32Array(scratchF32.buffer);

  const writtenByNodeKey = new Map();
  const slotToNodeKey = new Map();
  const slotMap = new Map();

  for (const entry of entries) {
    const slot = entry.slotIndexInPool;
    if (entry.overflow || slot === null || slot === undefined || !Number.isInteger(slot) || slot < 0 || slot >= capacitySlots) {
      continue;
    }

    const entryStride = resolveSpecEntryStride(entry.spec, opts);
    if (entryStride > slotSpan) {
      throw new RangeError(`slotSpan ${slotSpan} is smaller than instance stride ${entryStride} for nodeKey ${safeDescribeValue(entry.nodeKey)}; increase slotSpan or reduce stride`);
    }
    if (defaultStride === null) defaultStride = entryStride;
    else if (defaultStride !== entryStride) defaultStride = -1;

    writtenByNodeKey.set(entry.nodeKey, entry);
    slotToNodeKey.set(slot, entry.nodeKey);
    slotMap.set(entry.nodeKey, slot);

    let defaultFamily;
    let optFamily;
    try {
      defaultFamily = opts.defaultProgramFamily;
      optFamily = opts.programFamily;
    } catch {
      throw new RangeError('options: failed to read programFamily/defaultProgramFamily');
    }
    const patches = computeSoaFieldPatches(soa, entry.soaIndex, entry.spec, { stride: entryStride, defaultProgramFamily: defaultFamily, programFamily: optFamily });
    const slotByteBase = slot * slotSpan;
    let slotDirty = perSlotDirty.get(slot) || null;
    let slotChangedNow = false;
    writtenBoxes += 1;

    for (const patch of patches) {
      const values = patch.values;
      if (values.length > scratchF32.length) {
        let nextLen = scratchF32.length;
        while (nextLen < values.length) nextLen *= 2;
        scratchF32 = new Float32Array(nextLen);
        scratchU32 = new Uint32Array(scratchF32.buffer);
      }
      scratchF32.set(values, 0);
      for (let j = 0; j < values.length; j += 1) {
        const byteOffsetInPool = slotByteBase + patch.byteOffset + j * 4;
        const floatIndex = byteOffsetInPool / 4;
        if (floatIndex < 0 || floatIndex >= poolF32.length) {
          throw new RangeError(`pool write out of bounds at float index ${floatIndex} for slot ${slot}`);
        }
        writtenFieldValues += 1;
        if (poolU32[floatIndex] !== scratchU32[j]) {
          poolF32[floatIndex] = values[j];
          changedFieldValues += 1;
          if (!slotDirty) {
            slotDirty = [];
            perSlotDirty.set(slot, slotDirty);
          }
          slotDirty.push([patch.byteOffset + j * 4, patch.byteOffset + j * 4 + 4]);
          slotChangedNow = true;
        }
      }
    }
    if (slotChangedNow) changedBoxes += 1;
  }

  const dirtyRangesBySlot = mergeSlotDirtyIntervals(perSlotDirty, maxMergeGapBytes);
  const mergeGapField = readSpecField(opts, 'mergeGapBytes', 'options');
  const alignField = readSpecField(opts, 'alignBytes', 'options');
  const poolByteRanges = buildPoolByteRangesFromSlotRanges(dirtyRangesBySlot, {
    slotSpan,
    poolByteOffset,
    mergeGapBytes: mergeGapField !== undefined ? mergeGapField : 0,
    alignBytes: alignField !== undefined ? alignField : 4,
  });

  let dirtyBytes = 0;
  for (const ranges of dirtyRangesBySlot.values()) dirtyBytes += sumRangeBytes(ranges);
  let uploadSpanBytes = 0;
  for (const [s, e] of poolByteRanges) uploadSpanBytes += e - s;

  const allOverflowEntries = entries.filter((e) => e.overflow);
  const overflowCount = allOverflowEntries.length;
  const overflowSlots = allOverflowEntries
    .map((e) => e.requestedExplicitSlot)
    .filter((s) => Number.isInteger(s) && s >= 0);
  const overflowKeys = allOverflowEntries.map((e) => e.nodeKey);

  const resolvedOptStride = readSpecField(opts, 'stride', 'options');
  const resolvedStride = resolvedOptStride !== undefined
    ? requirePositiveInt(resolvedOptStride, 'options.stride')
    : (defaultStride !== null && defaultStride > 0 ? defaultStride : resolveInstanceStride(resolveSpecProgramFamilyInput({}, opts)));

  return {
    poolF32,
    poolU32,
    poolBytes,
    stride: resolvedStride,
    slotSpan,
    poolByteOffset,
    capacitySlots,
    poolSlotCapacity: capacitySlots,
    poolByteLength: capacitySlots * slotSpan,
    boxCount: soa.boxCount,
    mappedCount: entries.length - overflowCount,
    writtenBoxes,
    writtenCount: writtenBoxes,
    unmappedCount,
    changedBoxes,
    changedSlotCount: dirtyRangesBySlot.size,
    dirtySlotCount: dirtyRangesBySlot.size,
    dirtySlots: Array.from(dirtyRangesBySlot.keys()).sort((a, b) => a - b),
    dirtyRangesBySlot,
    dirtyByteRanges: poolByteRanges,
    poolByteRanges,
    dirtyBytes,
    uploadBytes: uploadSpanBytes,
    uploadSpanBytes,
    mergeGapExtraBytes: Math.max(0, uploadSpanBytes - dirtyBytes),
    writtenFieldValues,
    changedFieldValues,
    overflowCount,
    overflowSlots,
    overflowKeys,
    overflowPolicy,
    slotReassignments: resolved.slotReassignments,
    slotConflicts: resolved.slotConflicts,
    slotMap,
    writtenByNodeKey,
    slotToNodeKey,
  };
}

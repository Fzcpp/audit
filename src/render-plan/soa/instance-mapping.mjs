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

export function isArrayLikeSequence(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.length === 'number'
    && (Array.isArray(value) || ArrayBuffer.isView(value));
}

export function requireNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${String(value)}`);
  }
  return value;
}

export function requirePositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${String(value)}`);
  }
  return value;
}

export function requireFiniteNumber(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return n;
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
export function resolveSpecProgramFamilyInput(spec, options = {}) {
  const s = spec || {};
  const batchFields = s.batchKeyFields && typeof s.batchKeyFields === 'object' ? s.batchKeyFields : {};
  let raw;
  if (s.programFamily !== undefined && s.programFamily !== null) raw = s.programFamily;
  else if (s.programKind !== undefined && s.programKind !== null) raw = s.programKind;
  else if (batchFields.programFamily !== undefined && batchFields.programFamily !== null) raw = batchFields.programFamily;
  else if (batchFields.programKind !== undefined && batchFields.programKind !== null) raw = batchFields.programKind;
  else if (options.programFamily !== undefined && options.programFamily !== null) raw = options.programFamily;
  else if (s.primKind === 'glyph' || s.primKind === 'image' || s.primKind === 'text') raw = 'tex-b';
  else if (options.defaultProgramFamily !== undefined && options.defaultProgramFamily !== null) raw = options.defaultProgramFamily;
  else raw = 'vec-a';
  return programFamilyName(normalizeProgramKind(raw));
}

export function resolveInstanceFamily(programFamily) {
  const kind = normalizeProgramKind(programFamily === undefined || programFamily === null ? 'vec-a' : programFamily);
  return kind === 0 || kind === 3 ? 'vec' : 'tex';
}

export function resolveSpecEntryStride(spec, options = {}) {
  const familyInput = resolveSpecProgramFamilyInput(spec, options);
  if (spec && spec.stride !== undefined && spec.stride !== null) {
    return requirePositiveInt(spec.stride, 'spec.stride');
  }
  if (options.stride !== undefined && options.stride !== null) {
    return requirePositiveInt(options.stride, 'options.stride');
  }
  return resolveInstanceStride(familyInput);
}

export function defaultBlendModeForFamily(programFamily) {
  const family = resolveInstanceFamily(programFamily);
  return family === 'tex' ? BLEND_MODE.PREMULT_OVER : BLEND_MODE.STRAIGHT_ALPHA;
}

export function resolveSpecBlendMode(spec, options = {}) {
  const s = spec || {};
  const batchFields = s.batchKeyFields && typeof s.batchKeyFields === 'object' ? s.batchKeyFields : {};
  if (s.blendMode !== undefined && s.blendMode !== null) return s.blendMode;
  if (s.blendState !== undefined && s.blendState !== null) return normalizeBlendState(s.blendState);
  if (batchFields.blendMode !== undefined && batchFields.blendMode !== null) return batchFields.blendMode;
  if (batchFields.blendState !== undefined && batchFields.blendState !== null) return normalizeBlendState(batchFields.blendState);
  const familyInput = resolveSpecProgramFamilyInput(s, options);
  return defaultBlendModeForFamily(familyInput);
}

// Parses spec.insets into [left, top, right, bottom] matching packRingInstance / normalizeInsets.
export function normalizeInsetsValue(insets, fallback = [0, 0, 0, 0]) {
  if (insets === undefined || insets === null) return fallback.slice();
  if (typeof insets === 'number') {
    requireFiniteNumber(insets, 'insets');
    return [insets, insets, insets, insets];
  }
  if (isArrayLikeSequence(insets)) {
    if (insets.length !== 4) throw new RangeError('insets array must be [left, top, right, bottom]');
    return Array.from(insets, (v) => requireFiniteNumber(v, 'insets'));
  }
  if (typeof insets === 'object') {
    return [
      requireFiniteNumber(insets.left || 0, 'insets.left'),
      requireFiniteNumber(insets.top || 0, 'insets.top'),
      requireFiniteNumber(insets.right || 0, 'insets.right'),
      requireFiniteNumber(insets.bottom || 0, 'insets.bottom'),
    ];
  }
  throw new TypeError('insets must be a number, [left, top, right, bottom] or {left, top, right, bottom}');
}

// Computes ring geometry patches matching prototypes/batch/instance-layout.mjs packFillInstance /
// packRingInstance / packGradientInstance field-for-field (offsets and formulas).
export function computeVecGeometryFields(spec, primMode) {
  const rawRadii = spec.radii !== undefined ? spec.radii
    : (spec.borderRadius !== undefined ? spec.borderRadius : 0);
  const radiiInput = rawRadii === null ? 0 : rawRadii;
  const flat = packRadiiFlat(radiiInput); // [r0x,r0y (TL), r1x,r1y (TR), r2x,r2y (BR), r3x,r3y (BL)]
  const r01 = [flat[0], flat[1], flat[2], flat[3]];
  const r23 = [flat[4], flat[5], flat[6], flat[7]];

  const isRing = primMode === 1 || primMode === 3;
  const insets = isRing ? normalizeInsetsValue(spec.insets) : [0, 0, 0, 0];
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

  const covPow = spec.covPow !== undefined && spec.covPow !== null
    ? requireFiniteNumber(spec.covPow, 'spec.covPow')
    : 1;
  const paramRow = spec.paramRow !== undefined && spec.paramRow !== null
    ? requireNonNegativeInt(spec.paramRow, 'spec.paramRow')
    : 0;

  return { r01, r23, insets, hr01, hr23, holeOffset, covPow, paramRow };
}

export function resolvePrimMode(spec = {}) {
  if (spec.primMode !== undefined && spec.primMode !== null) {
    const mode = requireNonNegativeInt(spec.primMode, 'spec.primMode');
    if (mode > 15) throw new RangeError(`spec.primMode: expected 0..15, got ${mode}`);
    return mode;
  }
  const kind = spec.primKind !== undefined ? spec.primKind : spec.primitiveKind;
  if (kind === undefined || kind === null) return 0;
  if (typeof kind === 'number') {
    const mode = requireNonNegativeInt(kind, 'spec.primKind');
    if (mode > 15) throw new RangeError(`spec.primKind: expected 0..15, got ${mode}`);
    return mode;
  }
  const key = String(kind).trim();
  if (Object.prototype.hasOwnProperty.call(PRIM_KIND_TO_MODE, key)) return PRIM_KIND_TO_MODE[key];
  const lower = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PRIM_KIND_TO_MODE, lower)) return PRIM_KIND_TO_MODE[lower];
  throw new RangeError(`spec.primKind: unsupported primitive kind ${String(kind)}`);
}

function normalizeUvRectValue(spec) {
  if (spec.uvRect !== undefined && spec.uvRect !== null) return Array.from(spec.uvRect);
  if (spec.uv !== undefined && spec.uv !== null) {
    if (isArrayLikeSequence(spec.uv)) return Array.from(spec.uv);
    if (typeof spec.uv === 'object') {
      return [
        spec.uv.u0 !== undefined ? spec.uv.u0 : spec.uv.x,
        spec.uv.v0 !== undefined ? spec.uv.v0 : spec.uv.y,
        spec.uv.spanU !== undefined ? spec.uv.spanU : spec.uv.w,
        spec.uv.spanV !== undefined ? spec.uv.spanV : spec.uv.h,
      ];
    }
  }
  return [0, 0, 1, 1];
}

// Baseline texel-center clamp formula (typora renderer.js u_clamp / pack-text-slots computeTexelClamp):
// texel = clamp(v_uv * u_texSize, v_clamp.xy, v_clamp.zw), where for source rect [x, y, w, h] in texels:
// [min(x+0.5, x+w-0.5), min(y+0.5, y+h-0.5), max(x+w-0.5, x+0.5), max(y+h-0.5, y+0.5)].
export function computeTexelClampValues(u0, v0, spanU, spanV, texWidth, texHeight) {
  const cx0 = u0 * texWidth;
  const cy0 = v0 * texHeight;
  const cx1 = (u0 + spanU) * texWidth;
  const cy1 = (v0 + spanV) * texHeight;
  return [
    Math.min(cx0 + 0.5, cx1 - 0.5),
    Math.min(cy0 + 0.5, cy1 - 0.5),
    Math.max(cx1 - 0.5, cx0 + 0.5),
    Math.max(cy1 - 0.5, cy0 + 0.5),
  ];
}

export function resolveTexClampValues(spec, uvRect) {
  if (spec.clamp !== undefined && spec.clamp !== null) {
    if (isArrayLikeSequence(spec.clamp) && spec.clamp.length >= 4) return Array.from(spec.clamp).slice(0, 4);
    if (typeof spec.clamp === 'object') {
      return [spec.clamp.cx0 ?? spec.clamp.minX ?? 0, spec.clamp.cy0 ?? spec.clamp.minY ?? 0,
        spec.clamp.cx1 ?? spec.clamp.maxX ?? 1, spec.clamp.cy1 ?? spec.clamp.maxY ?? 1];
    }
    throw new TypeError('spec.clamp must be [cx0, cy0, cx1, cy1]');
  }
  const texSize = spec.texSize;
  const texW = spec.texWidth !== undefined ? Number(spec.texWidth) : (texSize && isArrayLikeSequence(texSize) ? Number(texSize[0]) : (texSize && texSize.width !== undefined ? Number(texSize.width) : undefined));
  const texH = spec.texHeight !== undefined ? Number(spec.texHeight) : (texSize && isArrayLikeSequence(texSize) ? Number(texSize[1]) : (texSize && texSize.height !== undefined ? Number(texSize.height) : undefined));
  if (texW !== undefined && texH !== undefined && texW > 0 && texH > 0) {
    return computeTexelClampValues(uvRect[0], uvRect[1], uvRect[2], uvRect[3], texW, texH);
  }
  // No texSize given: permissive texel range that never collapses sampling onto texel (0, 0).
  return [-1000000, -1000000, 1000000, 1000000];
}

function soaLengthHint(soa) {
  const candidates = [soa.nodeKeys, soa.keys, soa.nodeIds, soa.boxIds, soa.x, soa.w];
  for (const col of candidates) {
    if (isArrayLikeSequence(col)) return col.length;
  }
  if (isArrayLikeSequence(soa.boxRect)) return Math.floor(soa.boxRect.length / 4);
  if (isArrayLikeSequence(soa.raw)) {
    const stride = soa.stride !== undefined ? requirePositiveInt(soa.stride, 'soa.stride') : DEFAULT_KERNEL_SOA_STRIDE;
    return Math.floor(soa.raw.length / stride);
  }
  return 0;
}

export function unwrapBoxesSoA(source) {
  if (!source || typeof source !== 'object') {
    throw new TypeError('boxesSoA source must be an object (SoA columns or { boxesSoA } session result)');
  }
  if (source.boxesSoA !== undefined && source.boxesSoA !== null) return source.boxesSoA;
  if (source.soa !== undefined && source.soa !== null && typeof source.soa === 'object'
    && (source.soa.x !== undefined || source.soa.boxRect !== undefined || source.soa.raw !== undefined)) {
    return source.soa;
  }
  return source;
}

export function readKernelSoa(source, options = {}) {
  const soa = unwrapBoxesSoA(source);
  const hasExplicitColumns = Boolean(options.columns || soa.columns);
  const rawColumns = options.columns || soa.columns || {};
  // When caller supplies a custom column map, only use its declared column indices (never leak
  // default stride-12 indices into a custom layout); without custom columns use kernel defaults.
  const columns = hasExplicitColumns ? { ...rawColumns } : { ...DEFAULT_KERNEL_SOA_COLUMNS };
  const flagsColumn = rawColumns.flags !== undefined ? rawColumns.flags
    : (rawColumns.boxFlags !== undefined ? rawColumns.boxFlags : (hasExplicitColumns ? undefined : 10));
  const stride = soa.stride !== undefined
    ? requirePositiveInt(soa.stride, 'soa.stride')
    : DEFAULT_KERNEL_SOA_STRIDE;
  const boxCountRaw = soa.boxCount !== undefined ? soa.boxCount : soaLengthHint(soa);
  const boxCount = requireNonNegativeInt(boxCountRaw, 'soa.boxCount');

  const raw = isArrayLikeSequence(soa.rawFloat32) ? soa.rawFloat32 : (isArrayLikeSequence(soa.raw) ? soa.raw : null);
  const boxRect = isArrayLikeSequence(soa.boxRect) ? soa.boxRect : null;
  const boxContent = isArrayLikeSequence(soa.boxContent) ? soa.boxContent : null;

  const columnReader = (name, vec4Array, vec4Index, fallbackValue = 0, explicitColIndex) => {
    const direct = soa[name];
    if (isArrayLikeSequence(direct)) {
      if (direct.length < boxCount) {
        throw new RangeError(`readKernelSoa: column ${name} length ${direct.length} < boxCount ${boxCount}`);
      }
      return (i) => direct[i];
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

  const nodeKeysCol = isArrayLikeSequence(soa.nodeKeys) ? soa.nodeKeys
    : (isArrayLikeSequence(soa.keys) ? soa.keys : null);
  if (nodeKeysCol && nodeKeysCol.length < boxCount) {
    throw new RangeError(`readKernelSoa: column nodeKeys length ${nodeKeysCol.length} < boxCount ${boxCount}`);
  }
  const nodeIdsCol = isArrayLikeSequence(soa.nodeIds) ? soa.nodeIds
    : (isArrayLikeSequence(soa.boxIds) ? soa.boxIds : null);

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

  const reader = (fn) => (i) => requireFiniteNumber(fn(i), 'boxesSoA value');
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
    flags: (i) => Number(flags(i)) >>> 0,
    lineCount: (i) => Number(lineCount(i)) >>> 0,
  };
}

function normalizeSpecObject(rawSpec) {
  if (typeof rawSpec === 'number') return { instanceSlot: rawSpec };
  return rawSpec;
}

function readMappingEntry(mapping, key) {
  if (mapping == null) return undefined;
  if (typeof mapping === 'function') return normalizeSpecObject(mapping(key));
  if (mapping instanceof Map) {
    if (mapping.has(key)) return normalizeSpecObject(mapping.get(key));
    if (typeof key !== 'string' && mapping.has(String(key))) return normalizeSpecObject(mapping.get(String(key)));
    return undefined;
  }
  if (Array.isArray(mapping)) return undefined;
  if (typeof mapping === 'object') {
    if (Object.prototype.hasOwnProperty.call(mapping, key)) return normalizeSpecObject(mapping[key]);
    const strKey = String(key);
    if (Object.prototype.hasOwnProperty.call(mapping, strKey)) return normalizeSpecObject(mapping[strKey]);
    return undefined;
  }
  throw new TypeError('mapping must be a plain object, Map, array of { nodeKey, ... }, or resolver function');
}

function normalizeMappingContainer(mapping) {
  if (!Array.isArray(mapping)) return mapping;
  const out = new Map();
  for (let i = 0; i < mapping.length; i += 1) {
    const entry = mapping[i];
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`mapping[${i}] must be an object with nodeKey/key`);
    }
    const key = entry.nodeKey !== undefined ? entry.nodeKey
      : (entry.key !== undefined ? entry.key : entry.externalKey);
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
    if (spec[k] !== undefined && spec[k] !== null) return spec[k];
  }
  return undefined;
}

function lookupNodeSpec(mapping, nodeKey, nodeId) {
  let spec = readMappingEntry(mapping, nodeKey);
  if (spec === undefined) spec = readMappingEntry(mapping, String(nodeKey));
  if (spec === undefined && nodeId !== undefined) spec = readMappingEntry(mapping, nodeId);
  return spec;
}

// Resolves SoA boxes to unique pool slot indices and unique slotIds.
// Rules:
// - Explicit slots (including numeric shorthand) are reserved BEFORE any auto claim.
// - Auto claims (cached or fresh) never reuse a slot already claimed by another nodeKey in this frame,
//   never collide with reserved explicit slots, and never exceed capacitySlots (if provided).
// - Conflicting claims are deterministically reassigned to a free slot in [0, capacitySlots) and
//   recorded in slotReassignments; when no slot is free below capacitySlots, entry.overflow = true.
export function resolveSoaMapping(source, mappingInput, options = {}) {
  const soa = options.normalizedSoa || readKernelSoa(source, options);
  const mapping = normalizeMappingContainer(mappingInput);
  const defaultSpec = options.defaultSpec && typeof options.defaultSpec === 'object' ? options.defaultSpec : {};
  const mapUnmapped = options.mapUnmapped !== undefined ? Boolean(options.mapUnmapped) : mapping == null;
  const slotCache = options.slotCache instanceof Map ? options.slotCache : null;
  const capacitySlots = options.capacitySlots !== undefined && options.capacitySlots !== null
    ? requirePositiveInt(options.capacitySlots, 'capacitySlots')
    : (options.poolSlotCapacity !== undefined && options.poolSlotCapacity !== null
      ? requirePositiveInt(options.poolSlotCapacity, 'poolSlotCapacity')
      : null);
  const firstSlotIndex = options.firstSlotIndex !== undefined ? requireNonNegativeInt(options.firstSlotIndex, 'firstSlotIndex') : 0;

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
    const mergedSpec = Object.keys(defaultSpec).length > 0 ? { ...defaultSpec, ...(spec || {}) } : (spec || {});
    const rawExplicit = explicitSlotOf(mergedSpec);
    let explicitSlot;
    if (rawExplicit !== undefined) {
      if (Number.isInteger(rawExplicit) && rawExplicit >= 0) {
        explicitSlot = rawExplicit;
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
    const cached = slotCache && slotCache.has(key) ? slotCache.get(key) : undefined;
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
    if (slotCache && !cachedSlotsUsedByCache.has(chosen) && !slotCache.has(key)) slotCache.set(key, chosen);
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
      slotCache.set(pre.nodeKey, slotIndexInPool);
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
    overflowSlots: resolved.filter((e) => e.overflow && Number.isInteger(e.slotIndexInPool)).map((e) => e.slotIndexInPool),
    overflowKeys: resolved.filter((e) => e.overflow).map((e) => e.nodeKey),
    slotReassignments,
    slotConflicts,
    reservedSlots: Array.from(reservedSlots).sort((a, b) => a - b),
  };
}

function pushF32Patch(patches, byteOffset, values, stride, label) {
  requireNonNegativeInt(byteOffset, `${label}.byteOffset`);
  if (byteOffset % 4 !== 0) throw new RangeError(`${label}.byteOffset must be 4-byte aligned, got ${byteOffset}`);
  if (!isArrayLikeSequence(values) || values.length === 0) {
    throw new TypeError(`${label}.values must be a non-empty numeric array`);
  }
  const byteLength = values.length * 4;
  if (byteOffset + byteLength > stride) {
    throw new RangeError(`${label}: patch [${byteOffset}, ${byteOffset + byteLength}) exceeds instance stride ${stride}`);
  }
  const f32Values = new Array(values.length);
  for (let j = 0; j < values.length; j += 1) f32Values[j] = cleanF32(values[j], `${label}.values[${j}]`);
  patches.push({ byteOffset, values: f32Values });
}

function soaSourceValue(sourceName, soa, i) {
  switch (sourceName) {
    case 'x': return soa.x(i);
    case 'y': return soa.y(i);
    case 'w': return soa.w(i);
    case 'h': return soa.h(i);
    case 'contentX': return soa.contentX(i);
    case 'contentY': return soa.contentY(i);
    case 'contentW': return soa.contentW(i);
    case 'contentH': return soa.contentH(i);
    case 'baselineY': return soa.baselineY(i);
    case 'lineCount': return soa.lineCount(i);
    case 'flags':
    case 'boxFlags': return soa.flags(i);
    case 'nodeId': return soa.nodeIds[i];
    case 'rect': {
      const x = soa.x(i);
      const y = soa.y(i);
      const w = soa.w(i);
      const h = soa.h(i);
      return [x, y, x + w, y + h];
    }
    case 'content': {
      const cx = soa.contentX(i);
      const cy = soa.contentY(i);
      return [cx, cy, cx + soa.contentW(i), cy + soa.contentH(i)];
    }
    case 'rectXYWH': return [soa.x(i), soa.y(i), soa.w(i), soa.h(i)];
    case 'contentXYWH': return [soa.contentX(i), soa.contentY(i), soa.contentW(i), soa.contentH(i)];
    case 'rectX1': return soa.x(i) + soa.w(i);
    case 'rectY1': return soa.y(i) + soa.h(i);
    case 'contentX1': return soa.contentX(i) + soa.contentW(i);
    case 'contentY1': return soa.contentY(i) + soa.contentH(i);
    default:
      throw new RangeError(`unknown SoA field source '${String(sourceName)}'`);
  }
}

function buildContentPatches(patches, contentCfg, contentByteOffsetAlias, soa, i, stride) {
  let cfg = contentCfg;
  if (cfg === undefined || cfg === null) {
    if (contentByteOffsetAlias === undefined || contentByteOffsetAlias === null) return;
    cfg = { byteOffset: contentByteOffsetAlias };
  } else if (typeof cfg === 'number') {
    cfg = { byteOffset: cfg };
  }
  if (typeof cfg !== 'object') throw new TypeError('spec.content must be a byte offset number or an object');

  const byteOffset = cfg.byteOffset !== undefined ? cfg.byteOffset : cfg.offset;
  if (byteOffset !== undefined && byteOffset !== null && cfg.enabled !== false) {
    const cx = soa.contentX(i);
    const cy = soa.contentY(i);
    const cw = soa.contentW(i);
    const ch = soa.contentH(i);
    const values = cfg.layout === 'xywh' ? [cx, cy, cw, ch] : [cx, cy, cx + cw, cy + ch];
    pushF32Patch(patches, byteOffset, values, stride, 'content rect');
  }
  if (cfg.baselineByteOffset !== undefined && cfg.baselineByteOffset !== null) {
    pushF32Patch(patches, cfg.baselineByteOffset, [soa.baselineY(i)], stride, 'content.baselineY');
  }
  if (cfg.lineCountByteOffset !== undefined && cfg.lineCountByteOffset !== null) {
    pushF32Patch(patches, cfg.lineCountByteOffset, [soa.lineCount(i)], stride, 'content.lineCount');
  }
  if (cfg.contentWByteOffset !== undefined && cfg.contentWByteOffset !== null) {
    pushF32Patch(patches, cfg.contentWByteOffset, [soa.contentW(i)], stride, 'content.contentW');
  }
  if (cfg.contentHByteOffset !== undefined && cfg.contentHByteOffset !== null) {
    pushF32Patch(patches, cfg.contentHByteOffset, [soa.contentH(i)], stride, 'content.contentH');
  }
}

export function computeSoaFieldPatches(soa, i, spec = {}, options = {}) {
  const familyInput = resolveSpecProgramFamilyInput(spec, options);
  const programFamily = typeof familyInput === 'number'
    ? (resolveInstanceFamily(familyInput) === 'vec' ? (familyInput === 3 ? 'vec-filter-a' : 'vec-a') : (familyInput === 2 ? 'clip-text-b' : 'tex-b'))
    : familyInput;
  const family = resolveInstanceFamily(familyInput);
  const stride = options.stride !== undefined
    ? requirePositiveInt(options.stride, 'stride')
    : (spec.stride !== undefined ? requirePositiveInt(spec.stride, 'spec.stride') : resolveInstanceStride(programFamily));
  const familyOffsets = family === 'vec' ? INSTANCE_FIELD_BYTE_OFFSETS.vec : INSTANCE_FIELD_BYTE_OFFSETS.tex;
  const patches = [];
  let texAuxUvDefaultPending = false;

  const hasExplicitOrigin = spec.originX !== undefined || spec.originY !== undefined
    || spec.translateX !== undefined || spec.translateY !== undefined;
  const localMode = spec.localRect === true || (hasExplicitOrigin && spec.localRect !== false && spec.screenSpace !== true);
  const tx = localMode ? requireFiniteNumber(spec.originX !== undefined ? spec.originX : (spec.translateX || 0), 'spec.originX') : 0;
  const ty = localMode ? requireFiniteNumber(spec.originY !== undefined ? spec.originY : (spec.translateY || 0), 'spec.originY') : 0;

  const x = soa.x(i);
  const y = soa.y(i);
  const w = soa.w(i);
  const h = soa.h(i);
  const dx = spec.rectOffsetX !== undefined ? requireFiniteNumber(spec.rectOffsetX, 'spec.rectOffsetX') : 0;
  const dy = spec.rectOffsetY !== undefined ? requireFiniteNumber(spec.rectOffsetY, 'spec.rectOffsetY') : 0;
  const dw = spec.rectWidthDelta !== undefined ? requireFiniteNumber(spec.rectWidthDelta, 'spec.rectWidthDelta') : 0;
  const dh = spec.rectHeightDelta !== undefined ? requireFiniteNumber(spec.rectHeightDelta, 'spec.rectHeightDelta') : 0;

  const x0 = x + dx - tx;
  const y0 = y + dy - ty;
  const rectValues = spec.rectLayout === 'xywh'
    ? [x0, y0, w + dw, h + dh]
    : [x0, y0, x0 + w + dw, y0 + h + dh];
  if (spec.writeRect !== false) {
    pushF32Patch(patches, familyOffsets.rect, rectValues, stride, 'rect');
  }

  if (spec.writeMatrix !== false) {
    const matLinear = spec.matrixLinear !== undefined ? spec.matrixLinear : [1, 0, 0, 1];
    pushF32Patch(patches, familyOffsets.matLinear, matLinear, stride, 'matrixLinear');
  }
  if (spec.writeTranslation !== false) {
    pushF32Patch(patches, familyOffsets.matT, [tx, ty], stride, 'translation');
  }

  if (family === 'vec') {
    const primMode = resolvePrimMode(spec);
    const geom = computeVecGeometryFields(spec, primMode);
    if (spec.writeOpacity !== false) {
      pushF32Patch(patches, familyOffsets.opacity, [spec.opacity !== undefined ? spec.opacity : 1], stride, 'opacity');
    }
    if (spec.writePrimParam !== false) {
      const subFlags = spec.subFlags !== undefined ? requireNonNegativeInt(spec.subFlags, 'spec.subFlags') : 0;
      pushF32Patch(patches, familyOffsets.primParam, [primMode + subFlags * 256], stride, 'primParam');
    }
    if (spec.writeColor !== false) {
      const color = spec.colorRgba !== undefined ? spec.colorRgba : (spec.color !== undefined ? spec.color : [1, 1, 1, 1]);
      pushF32Patch(patches, familyOffsets.color, normalizeColorValue(color, 'spec.color'), stride, 'color');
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
    const uvRect = normalizeUvRectValue(spec);
    if (spec.uvRect !== undefined || spec.uv !== undefined || spec.writeUvRect !== false) {
      pushF32Patch(patches, familyOffsets.uvRect, uvRect, stride, 'uvRect');
    }
    if (spec.clamp !== undefined || spec.writeClamp !== false) {
      pushF32Patch(patches, familyOffsets.clamp, resolveTexClampValues(spec, uvRect), stride, 'clamp');
    }
    if (spec.writeOpacity !== false) {
      pushF32Patch(patches, familyOffsets.opacity, [spec.opacity !== undefined ? spec.opacity : 1], stride, 'opacity');
    }
    if (spec.colorRgba !== undefined || spec.color !== undefined || spec.writeColor !== false) {
      const color = spec.colorRgba !== undefined ? spec.colorRgba : (spec.color !== undefined ? spec.color : [1, 1, 1, 1]);
      pushF32Patch(patches, familyOffsets.tint, normalizeColorValue(color, 'spec.color'), stride, 'tint');
    }
    if (spec.writePrimParam !== false) {
      const texMode = spec.texMode !== undefined ? requireNonNegativeInt(spec.texMode, 'spec.texMode') : 0;
      const subFlags = spec.texSubFlags !== undefined ? requireNonNegativeInt(spec.texSubFlags, 'spec.texSubFlags')
        : (spec.subFlags !== undefined ? requireNonNegativeInt(spec.subFlags, 'spec.subFlags') : 0);
      pushF32Patch(patches, familyOffsets.texModeParam, [texMode + subFlags * 256], stride, 'texModeParam');
    }
    if (spec.texLayer !== undefined || spec.atlasPage !== undefined || spec.writeParam !== false) {
      pushF32Patch(patches, familyOffsets.texLayer, [spec.texLayer !== undefined ? spec.texLayer : (spec.atlasPage !== undefined ? spec.atlasPage : 0)], stride, 'texLayer');
    }
    if (spec.filterParamRow !== undefined || spec.writeParam !== false) {
      pushF32Patch(patches, familyOffsets.filterParamRow, [spec.filterParamRow !== undefined ? spec.filterParamRow : -1], stride, 'filterParamRow');
    }
    if (spec.auxU !== undefined || spec.auxV !== undefined || spec.writeParam !== false) {
      pushF32Patch(patches, familyOffsets.auxU, [spec.auxU !== undefined ? spec.auxU : 0], stride, 'auxU');
      pushF32Patch(patches, familyOffsets.auxV, [spec.auxV !== undefined ? spec.auxV : 0], stride, 'auxV');
    }
    if (spec.auxUv !== undefined && spec.auxUv !== null) {
      pushF32Patch(patches, familyOffsets.auxUv, spec.auxUv, stride, 'auxUv');
    } else if (spec.writeAuxUv !== false) {
      // Deferred until after content/extra fields so an explicit field patch targeting
      // AUX_UV is never clobbered (and never double-dirtied).
      texAuxUvDefaultPending = true;
    }
  }

  buildContentPatches(
    patches,
    spec.content,
    spec.contentOffset !== undefined ? spec.contentOffset : spec.contentByteOffset,
    soa,
    i,
    stride,
  );
  if (spec.baselineByteOffset !== undefined && spec.baselineByteOffset !== null) {
    pushF32Patch(patches, spec.baselineByteOffset, [soa.baselineY(i)], stride, 'baselineByteOffset');
  }
  if (spec.lineCountByteOffset !== undefined && spec.lineCountByteOffset !== null) {
    pushF32Patch(patches, spec.lineCountByteOffset, [soa.lineCount(i)], stride, 'lineCountByteOffset');
  }

  const extra = [];
  if (Array.isArray(spec.contentFields)) extra.push(...spec.contentFields);
  if (Array.isArray(spec.fields)) extra.push(...spec.fields);
  for (let k = 0; k < extra.length; k += 1) {
    const f = extra[k];
    if (!f || typeof f !== 'object') throw new TypeError(`fields[${k}] must be an object`);
    const sourceName = f.source !== undefined ? f.source : (f.column !== undefined ? f.column : f.name);
    const val = soaSourceValue(sourceName, soa, i);
    const values = isArrayLikeSequence(val) ? Array.from(val) : [val];
    pushF32Patch(patches, f.byteOffset !== undefined ? f.byteOffset : f.offset, values, stride, `fields[${k}]`);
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
  const slotSpan = requirePositiveInt(options.slotSpan !== undefined ? options.slotSpan : DEFAULT_SLOT_SPAN, 'slotSpan');
  const poolByteOffset = options.poolByteOffset !== undefined
    ? requireNonNegativeInt(options.poolByteOffset, 'poolByteOffset')
    : 0;
  const mergeGapBytes = options.mergeGapBytes !== undefined
    ? requireNonNegativeInt(options.mergeGapBytes, 'mergeGapBytes')
    : 0;
  const alignBytes = options.alignBytes !== undefined ? requirePositiveInt(options.alignBytes, 'alignBytes') : 4;

  const absolute = [];
  for (const [slot, ranges] of bySlotRanges) {
    const base = poolByteOffset + slot * slotSpan;
    for (const [s, e] of ranges) {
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
  if (options === null || typeof options !== 'object') {
    throw new TypeError('writeSoaBoxesToInstancePool: options must be an object');
  }
  const slotSpan = options.slotSpan !== undefined
    ? requirePositiveInt(options.slotSpan, 'slotSpan')
    : DEFAULT_SLOT_SPAN;
  if (slotSpan % 4 !== 0) throw new RangeError(`slotSpan must be 4-byte aligned, got ${slotSpan}`);

  const resolved = resolveSoaMapping(boxesSoA, mapping, {
    ...options,
    capacitySlots: options.overflowPolicy === 'grow' ? null : options.capacitySlots,
  });
  const { soa, entries, unmappedCount } = resolved;

  const poolByteOffset = options.poolByteOffset !== undefined
    ? requireNonNegativeInt(options.poolByteOffset, 'poolByteOffset')
    : (options.baseByteOffset !== undefined ? requireNonNegativeInt(options.baseByteOffset, 'baseByteOffset') : 0);

  let poolF32 = options.poolF32 || null;
  if (poolF32 !== null && !(poolF32 instanceof Float32Array)) {
    throw new TypeError('options.poolF32 must be a Float32Array');
  }
  if (!poolF32 && options.poolBytes) {
    const pb = options.poolBytes;
    if (!ArrayBuffer.isView(pb)) throw new TypeError('options.poolBytes must be a typed array view');
    poolF32 = new Float32Array(pb.buffer, pb.byteOffset, Math.floor(pb.byteLength / 4));
  }

  let capacitySlots = options.capacitySlots !== undefined
    ? requirePositiveInt(options.capacitySlots, 'capacitySlots')
    : (options.poolSlotCapacity !== undefined ? requirePositiveInt(options.poolSlotCapacity, 'poolSlotCapacity') : null);
  if (poolF32 && capacitySlots === null) {
    capacitySlots = Math.floor((poolF32.length * 4) / slotSpan);
  }
  if (capacitySlots === null) capacitySlots = 64;

  const maxMergeGapBytes = options.maxMergeGapBytes !== undefined
    ? requireNonNegativeInt(options.maxMergeGapBytes, 'maxMergeGapBytes')
    : 0;

  const overflowPolicy = options.overflowPolicy || 'count';
  if (overflowPolicy !== 'count' && overflowPolicy !== 'grow') {
    throw new RangeError(`overflowPolicy must be 'count' or 'grow', got ${String(overflowPolicy)}`);
  }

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

    const entryStride = resolveSpecEntryStride(entry.spec, options);
    if (entryStride > slotSpan) {
      throw new RangeError(`slotSpan ${slotSpan} is smaller than instance stride ${entryStride} for nodeKey ${String(entry.nodeKey)}; increase slotSpan or reduce stride`);
    }
    if (defaultStride === null) defaultStride = entryStride;
    else if (defaultStride !== entryStride) defaultStride = -1;

    writtenByNodeKey.set(entry.nodeKey, entry);
    slotToNodeKey.set(slot, entry.nodeKey);
    slotMap.set(entry.nodeKey, slot);

    const patches = computeSoaFieldPatches(soa, entry.soaIndex, entry.spec, { stride: entryStride, defaultProgramFamily: options.defaultProgramFamily, programFamily: options.programFamily });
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
  const poolByteRanges = buildPoolByteRangesFromSlotRanges(dirtyRangesBySlot, {
    slotSpan,
    poolByteOffset,
    mergeGapBytes: options.mergeGapBytes !== undefined ? options.mergeGapBytes : 0,
    alignBytes: options.alignBytes !== undefined ? options.alignBytes : 4,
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

  const resolvedStride = options.stride !== undefined
    ? requirePositiveInt(options.stride, 'options.stride')
    : (defaultStride !== null && defaultStride > 0 ? defaultStride : resolveInstanceStride(resolveSpecProgramFamilyInput({}, options)));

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

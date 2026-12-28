// Byte offsets and CSS property descriptors for VecInstance (208 B / 13 vec4),
// TexInstance (128 B / 8 vec4), TextSlot fields and MetaU32 metadata.
// All offsets follow audit/docs/02-IR-SPEC-AND-SLOTS.md §5.1 and dirty classes follow §5.3.
// Pure JS, no Node built-ins.

import { SET_F32, SET_U32, SET_I32, APPLY_STATE_PATCH, SET_VISIBLE } from '../ir/slots.mjs';
import {
  parseColor,
  parseLengthPx,
  parseOpacity,
  toFiniteNumber,
  normalizeNewlines,
  extractFunctionCall,
  splitTopLevel,
  splitTopLevelWords,
  expandQuadTokens,
  parseQuadTokens,
  normalizeCssPropertyName,
  resolveCssVars,
  evaluateCalc,
  missingCalcBase,
  hasOnlyPercentageMathTerms,
} from './values.mjs';

export const VEC_STRIDE_BYTES = 208;
export const TEX_STRIDE_BYTES = 128;
export const V_STRIDE = VEC_STRIDE_BYTES;
export const T_STRIDE = TEX_STRIDE_BYTES;
export const V_FLOATS = VEC_STRIDE_BYTES / 4;
export const T_FLOATS = TEX_STRIDE_BYTES / 4;
export const MAX_VEC4_ATTRIBUTES = 13;
export const MAX_TEX4_ATTRIBUTES = 8;

export const V_RECT = 0;
export const V_MAT_LINEAR = 16;
export const V_MAT_T = 32;
export const V_MAT_CX = 32;
export const V_MAT_CY = 36;
export const V_OPACITY = 40;
export const V_PRIM_PARAM = 44;
export const V_PRIM = 44;
export const V_PRIM_MODE = 44;
export const V_COLOR = 48;
export const V_R01 = 64;
export const V_R23 = 80;
export const V_INSETS = 96;
export const V_HR01 = 112;
export const V_HR23 = 128;
export const V_HOLE_COV_PARAM = 144;
export const V_HOLE_OFF_X = 144;
export const V_HOLE_OFF_Y = 148;
export const V_COV_POW = 152;
export const V_PARAM_ROW = 156;
export const V_GRADIENT_ROW = 156;
export const V_AUX0 = 160;
export const V_AUX1 = 176;
export const V_AUX2 = 192;

export const V_RADII = V_R01;
export const V_R0 = 64;
export const V_R1 = 72;
export const V_R2 = 80;
export const V_R3 = 88;
export const V_HR0 = 112;
export const V_HR1 = 120;
export const V_HR2 = 128;
export const V_HR3 = 136;

// Component-wise aliases within the single-instance VecInstance layout.
// V_INSETS order is [left, top, right, bottom] (docs/02 §5.1 @96).
export const V_BORDER_WIDTHS = V_INSETS;
export const V_BORDER_INSET_LEFT = V_INSETS;
export const V_BORDER_INSET_TOP = V_INSETS + 4;
export const V_BORDER_INSET_RIGHT = V_INSETS + 8;
export const V_BORDER_INSET_BOTTOM = V_INSETS + 12;
export const V_BORDER_COLOR = V_COLOR;
export const V_PROGRESS = V_MAT_LINEAR;
export const V_SCALE_X = V_MAT_LINEAR;
export const V_VALUE = V_AUX0;

// Visibility flag lives in target.visible (or u16) view, zIndex order key lives in MetaU32 (u32 view);
// these two offsets are in their own view's coordinate space, never inside VecInstance f32.
export const M_ZINDEX = 0;
export const V_ZINDEX = M_ZINDEX;
export const VISIBLE_FLAG_BYTE_OFFSET = 0;
export const V_VISIBLE = VISIBLE_FLAG_BYTE_OFFSET;

export const T_RECT = 0;
export const T_UV_RECT = 16;
export const T_UV = T_UV_RECT;
export const T_CLAMP = 32;
export const T_TINT = 48;
export const T_MAT_LINEAR = 64;
export const T_MAT_T_OP = 80;
export const T_MAT_CX = 80;
export const T_MAT_CY = 84;
export const T_OPACITY = 88;
export const T_TEX_MODE_PARAM = 92;
export const T_PARAM = 96;
export const T_TEX_LAYER = 96;
export const T_GLYPH = T_TEX_LAYER;
export const T_FILTER_PARAM_ROW = 100;
export const T_AUX_U = 104;
export const T_AUX_V = 108;
export const T_AUX_UV = 112;

export const TEXT_SLOT_F32_LAYOUT = Object.freeze({
  colorRGBA: 0,
  availWidth: 16,
  lineHeight: 20,
  letterSpacing: 24,
  textAlign: 28,
  sizeBytes: 32,
});

export const TEXT_SLOT_U32_LAYOUT = Object.freeze({
  fontKeyId: 0,
  layoutFontStyleId: 4,
  textStrIdx: 8,
  overrideStrIdx: 12,
  fontMetricsRev: 16,
  glyphSliceStart: 20,
  glyphSliceCount: 24,
  modeFlags: 28,
  sizeBytes: 32,
});

export const TS_COLOR_RGBA = TEXT_SLOT_F32_LAYOUT.colorRGBA;
export const TS_FONT_KEY_ID = TEXT_SLOT_U32_LAYOUT.fontKeyId;
export const TS_TEXT_STR_IDX = TEXT_SLOT_U32_LAYOUT.textStrIdx;
export const INTRINSIC_WIDTH_ISOLATION_BIT = 1;

export const DIRTY_MASK = Object.freeze({
  LAYOUT: 0x01,
  GEOM: 0x02,
  FIELD: 0x04,
});
export const DIRTY_CLASS = DIRTY_MASK;
export const DIRTY_LAYOUT = DIRTY_MASK.LAYOUT;
export const DIRTY_GEOM = DIRTY_MASK.GEOM;
export const DIRTY_FIELD = DIRTY_MASK.FIELD;
export const DIRTY_CLASS_ALL = DIRTY_MASK.LAYOUT | DIRTY_MASK.GEOM | DIRTY_MASK.FIELD;

export const PRIM_MODE = Object.freeze({
  FILL: 0,
  RING: 1,
  GRADIENT: 2,
  DASH_RING: 3,
  SHADOW_TEXTURE: 4,
});

export const IDENTITY_LINEAR = Object.freeze([1, 0, 0, 1]);

export const V_OFFSETS = Object.freeze({
  RECT: V_RECT,
  MAT_LINEAR: V_MAT_LINEAR,
  MAT_T: V_MAT_T,
  MAT_T_OPACITY_PRIM: V_MAT_T,
  OPACITY: V_OPACITY,
  PRIM_PARAM: V_PRIM_PARAM,
  COLOR: V_COLOR,
  R01: V_R01,
  R23: V_R23,
  INSETS: V_INSETS,
  HR01: V_HR01,
  HR23: V_HR23,
  HOLE_COV_PARAM: V_HOLE_COV_PARAM,
  PARAM_ROW: V_PARAM_ROW,
  AUX0: V_AUX0,
  AUX1: V_AUX1,
  AUX2: V_AUX2,
});

export const T_OFFSETS = Object.freeze({
  RECT: T_RECT,
  UV_RECT: T_UV_RECT,
  CLAMP: T_CLAMP,
  TINT: T_TINT,
  MAT_LINEAR: T_MAT_LINEAR,
  MAT_T_OP: T_MAT_T_OP,
  OPACITY: T_OPACITY,
  PARAM: T_PARAM,
  AUX_UV: T_AUX_UV,
});

export const VEC_FIELDS = Object.freeze([
  Object.freeze({ name: 'V_RECT', offset: V_RECT, byteLength: 16, view: 'f32', vec4Index: 0 }),
  Object.freeze({ name: 'V_MAT_LINEAR', offset: V_MAT_LINEAR, byteLength: 16, view: 'f32', vec4Index: 1 }),
  Object.freeze({ name: 'V_MAT_T_OPACITY_PRIM', offset: V_MAT_T, byteLength: 16, view: 'f32', vec4Index: 2 }),
  Object.freeze({ name: 'V_COLOR', offset: V_COLOR, byteLength: 16, view: 'f32', vec4Index: 3 }),
  Object.freeze({ name: 'V_R01', offset: V_R01, byteLength: 16, view: 'f32', vec4Index: 4 }),
  Object.freeze({ name: 'V_R23', offset: V_R23, byteLength: 16, view: 'f32', vec4Index: 5 }),
  Object.freeze({ name: 'V_INSETS', offset: V_INSETS, byteLength: 16, view: 'f32', vec4Index: 6 }),
  Object.freeze({ name: 'V_HR01', offset: V_HR01, byteLength: 16, view: 'f32', vec4Index: 7 }),
  Object.freeze({ name: 'V_HR23', offset: V_HR23, byteLength: 16, view: 'f32', vec4Index: 8 }),
  Object.freeze({ name: 'V_HOLE_COV_PARAM', offset: V_HOLE_COV_PARAM, byteLength: 16, view: 'f32', vec4Index: 9 }),
  Object.freeze({ name: 'V_AUX0', offset: V_AUX0, byteLength: 16, view: 'f32', vec4Index: 10 }),
  Object.freeze({ name: 'V_AUX1', offset: V_AUX1, byteLength: 16, view: 'f32', vec4Index: 11 }),
  Object.freeze({ name: 'V_AUX2', offset: V_AUX2, byteLength: 16, view: 'f32', vec4Index: 12 }),
]);

export const TEX_FIELDS = Object.freeze([
  Object.freeze({ name: 'T_RECT', offset: T_RECT, byteLength: 16, view: 'f32', vec4Index: 0 }),
  Object.freeze({ name: 'T_UV_RECT', offset: T_UV_RECT, byteLength: 16, view: 'f32', vec4Index: 1 }),
  Object.freeze({ name: 'T_CLAMP', offset: T_CLAMP, byteLength: 16, view: 'f32', vec4Index: 2 }),
  Object.freeze({ name: 'T_TINT', offset: T_TINT, byteLength: 16, view: 'f32', vec4Index: 3 }),
  Object.freeze({ name: 'T_MAT_LINEAR', offset: T_MAT_LINEAR, byteLength: 16, view: 'f32', vec4Index: 4 }),
  Object.freeze({ name: 'T_MAT_T_OP', offset: T_MAT_T_OP, byteLength: 16, view: 'f32', vec4Index: 5 }),
  Object.freeze({ name: 'T_PARAM', offset: T_PARAM, byteLength: 16, view: 'f32', vec4Index: 6 }),
  Object.freeze({ name: 'T_AUX_UV', offset: T_AUX_UV, byteLength: 16, view: 'f32', vec4Index: 7 }),
]);

const VIEW_BYTES = Object.freeze({
  f32: 4,
  float32: 4,
  u32: 4,
  uint32: 4,
  i32: 4,
  int32: 4,
  u16: 2,
  uint16: 2,
  i16: 2,
  int16: 2,
  u8: 1,
  uint8: 1,
  byte: 1,
  bytes: 1,
  visible: 2,
});

function safeDescribeValue(value) {
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return typeof value;
    }
  }
}

function safeReadIndex(source, index) {
  try {
    return source[index];
  } catch {
    return undefined;
  }
}

function safeIsArrayView(value) {
  try {
    return Array.isArray(value) || ArrayBuffer.isView(value);
  } catch {
    return false;
  }
}

function safeFiniteEntry(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label}: expected a finite number, got ${value}`);
    return value;
  }
  if (typeof value === 'string') return toFiniteNumber(value, label);
  throw new TypeError(`${label}: expected a finite number, got ${typeof value}`);
}

function readFixedNumericArray(source, length, label) {
  const out = new Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = safeFiniteEntry(safeReadIndex(source, i), `${label}[${i}]`);
  }
  return out;
}

function readOriginPair(source, label) {
  return [
    safeFiniteEntry(safeReadIndex(source, 0), `${label}[0]`),
    safeFiniteEntry(safeReadIndex(source, 1), `${label}[1]`),
  ];
}

function originPairOrNull(source, label) {
  if (!safeIsArrayView(source)) return null;
  let length;
  try {
    length = source.length;
  } catch {
    throw new RangeError(`${label} must be a 2-element array`);
  }
  if (length !== 2) return null;
  return readOriginPair(source, label);
}

export function viewBytesPerElement(viewKind, overrideBytesPerElement) {
  if (overrideBytesPerElement !== undefined) {
    if (overrideBytesPerElement !== 1 && overrideBytesPerElement !== 2 && overrideBytesPerElement !== 4) {
      throw new RangeError(`bytesPerElement must be 1, 2 or 4, got ${safeDescribeValue(overrideBytesPerElement)}`);
    }
    return overrideBytesPerElement;
  }
  if (typeof viewKind === 'number') {
    if (viewKind === 1 || viewKind === 2 || viewKind === 4) return viewKind;
    throw new RangeError(`byteOffsetToViewIndex: numeric viewKind must be 1, 2 or 4, got ${viewKind}`);
  }
  if (typeof viewKind === 'function') {
    let bpe;
    try {
      bpe = viewKind.BYTES_PER_ELEMENT;
    } catch {
      throw new RangeError('byteOffsetToViewIndex: unsupported viewKind (throwing BYTES_PER_ELEMENT getter)');
    }
    if (typeof bpe === 'number' && (bpe === 1 || bpe === 2 || bpe === 4)) return bpe;
    throw new RangeError(`byteOffsetToViewIndex: unsupported viewKind ${safeDescribeValue(viewKind)}`);
  }
  if (viewKind && ArrayBuffer.isView(viewKind)) {
    const bpe = viewKind.BYTES_PER_ELEMENT;
    if (bpe === 1 || bpe === 2 || bpe === 4) return bpe;
    if (typeof bpe === 'number' && Number.isFinite(bpe) && bpe > 0) return bpe;
    throw new RangeError(`byteOffsetToViewIndex: unsupported viewKind ${safeDescribeValue(viewKind)}`);
  }
  if (typeof viewKind === 'string') {
    const key = viewKind.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(VIEW_BYTES, key)) return VIEW_BYTES[key];
  }
  throw new RangeError(`byteOffsetToViewIndex: unsupported viewKind ${safeDescribeValue(viewKind)}`);
}

export function byteOffsetToViewIndex(byteOffset, viewKind, bytesPerElement) {
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`byteOffsetToViewIndex: byteOffset must be a non-negative integer, got ${safeDescribeValue(byteOffset)}`);
  }
  const bpe = viewBytesPerElement(viewKind, bytesPerElement);
  if (byteOffset % bpe !== 0) {
    throw new RangeError(`byteOffsetToViewIndex: byteOffset ${byteOffset} is not ${bpe}-byte aligned for viewKind ${safeDescribeValue(viewKind)}`);
  }
  return byteOffset / bpe;
}

function maskToClassInfo(mask) {
  const parts = [];
  const codes = [];
  if (mask & DIRTY_MASK.LAYOUT) {
    parts.push('layout');
    codes.push('L');
  }
  if (mask & DIRTY_MASK.GEOM) {
    parts.push('geom');
    codes.push('G');
  }
  if (mask & DIRTY_MASK.FIELD) {
    parts.push('field');
    codes.push('F');
  }
  return {
    dirtyClassMask: mask,
    dirtyClass: parts.join('|'),
    dirtyClassCode: codes.join('|'),
  };
}

export function dirtyClassStringToMask(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || (value & ~DIRTY_CLASS_ALL) !== 0) throw new RangeError(`invalid dirtyClass mask ${value}`);
    return value;
  }
  if (typeof value !== 'string') throw new TypeError(`dirtyClass must be string or mask number, got ${typeof value}`);
  const text = value.trim().toLowerCase();
  if (!text || text === 'none' || text === 'clean') return 0;
  let mask = 0;
  for (const part of text.split(/[|,+\s]+/).filter(Boolean)) {
    if (part === 'layout' || part === 'l') mask |= DIRTY_MASK.LAYOUT;
    else if (part === 'geom' || part === 'g') mask |= DIRTY_MASK.GEOM;
    else if (part === 'field' || part === 'f' || part === 'paint') mask |= DIRTY_MASK.FIELD;
    else throw new RangeError(`unknown dirtyClass token '${part}'`);
  }
  return mask;
}

function colorTransform(label) {
  return (raw, ctx) => parseColor(raw, { ...ctx, label: label || 'color' });
}

function lengthTransform(opts = {}) {
  const label = opts.label || 'length';
  return (raw, ctx) => parseLengthPx(raw, ctx, { ...opts, label: ctx && ctx.label ? ctx.label : label });
}

function makeDescriptor(options) {
  const mask = options.dirtyClassMask !== undefined
    ? options.dirtyClassMask
    : dirtyClassStringToMask(options.dirtyClass || 'field');
  const info = maskToClassInfo(mask);
  const view = options.view || 'f32';
  const valueType = options.valueType || (view === 'visible' ? 'u16' : (view === 'i32' ? 'i32' : view));
  const opcode = options.opcode !== undefined
    ? options.opcode
    : (valueType === 'f32' ? SET_F32 : (valueType === 'u32' ? SET_U32 : (valueType === 'i32' ? SET_I32 : (options.kind === 'visibility' || view === 'visible' ? SET_VISIBLE : APPLY_STATE_PATCH))));
  const byteOffset = options.byteOffset !== undefined ? options.byteOffset : (options.offsets ? options.offsets[0] : 0);
  const byteStride = valueType === 'f32' || valueType === 'u32' || valueType === 'i32' ? 4 : (valueType === 'u16' ? 2 : 1);
  const offsets = options.offsets || (options.count ? Array.from({ length: options.count }, (_, i) => byteOffset + i * byteStride) : [byteOffset]);
  const descriptor = {
    property: options.property,
    field: options.field || options.name || '',
    fieldName: options.field || options.name || '',
    kind: options.kind || 'scalar',
    view,
    viewKind: view,
    targetView: view,
    valueType,
    opcode,
    byteOffset,
    offsets: Object.freeze(offsets.slice()),
    count: offsets.length,
    component: options.component !== undefined ? options.component : undefined,
    axis: options.axis,
    quadKey: options.quadKey,
    quadSide: options.quadSide,
    shorthand: options.shorthand,
    requiresLayout: options.requiresLayout !== undefined ? options.requiresLayout : (mask & DIRTY_MASK.LAYOUT) !== 0,
    directFieldWrite: options.directFieldWrite !== undefined ? options.directFieldWrite : true,
    transformValue: options.transformValue || ((raw) => toFiniteNumber(raw, options.property)),
    transform: options.transform,
    expand: options.expand,
    ...info,
  };
  return Object.freeze(descriptor);
}

const quadLengthTransform = (property) => (raw, ctx) => parseLengthPx(raw, ctx, { label: property });

const makeQuadDescriptor = (property, baseOffset, offsetsMap, mask, allowNegative, quadSide) => makeDescriptor({
  property,
  field: 'V_INSETS',
  kind: 'length-quad',
  view: 'f32',
  byteOffset: baseOffset,
  offsets: [baseOffset],
  dirtyClassMask: mask,
  requiresLayout: (mask & DIRTY_MASK.LAYOUT) !== 0,
  directFieldWrite: false,
  quadSide,
  transformValue: (raw, ctx) => {
    const tokens = parseQuadTokens(raw);
    const quad = expandQuadTokens(tokens);
    const selected = quadSide ? quad[quadSide] : quad;
    if (!quadSide) {
      const resolved = {
        top: parseLengthPx(quad.top, ctx, { label: `${property}.top`, allowNegative }),
        right: parseLengthPx(quad.right, ctx, { label: `${property}.right`, allowNegative }),
        bottom: parseLengthPx(quad.bottom, ctx, { label: `${property}.bottom`, allowNegative }),
        left: parseLengthPx(quad.left, ctx, { label: `${property}.left`, allowNegative }),
      };
      return selected;
    }
    return parseLengthPx(selected, ctx, { label: property, allowNegative });
  },
});

const TRANSFORM_MATH_FN_RE = /^(?:calc|clamp|min|max)\(/i;

function resolveTransformVarAndCalc(token, ctx, label) {
  let t = String(token).trim();
  if (/var\(/i.test(t)) t = resolveCssVars(t, ctx || {}, label).trim();
  if (TRANSFORM_MATH_FN_RE.test(t) && ctx && typeof ctx.resolveCalc === 'function') {
    const resolved = ctx.resolveCalc(t);
    if (typeof resolved === 'string') t = resolved.trim();
    else if (typeof resolved === 'number' && Number.isFinite(resolved)) t = String(resolved);
  }
  return t;
}

function mathNumberValue(token, ctx, label) {
  const context = ctx || {};
  const t = resolveTransformVarAndCalc(token, context, label);
  if (TRANSFORM_MATH_FN_RE.test(t)) {
    const res = evaluateCalc(t, context);
    if (res && res.unit === 'number' && Number.isFinite(res.value)) return res.value;
    throw new RangeError(`${label}: invalid math number '${token}' (expected a unitless number)`);
  }
  return toFiniteNumber(t, label);
}

function scaleFactorValue(token, ctx, label) {
  const context = ctx || {};
  const t = resolveTransformVarAndCalc(token, context, label);
  if (!TRANSFORM_MATH_FN_RE.test(t) && t.endsWith('%')) {
    return toFiniteNumber(t.slice(0, -1), label) / 100;
  }
  if (TRANSFORM_MATH_FN_RE.test(t) && hasOnlyPercentageMathTerms(t)) {
    const res = evaluateCalc(t, { ...context, percentBasePx: 100 });
    if (res && res.unit === 'px' && Number.isFinite(res.value)) return res.value / 100;
    throw new RangeError(`${label}: invalid math number '${token}' (expected a unitless number)`);
  }
  return mathNumberValue(t, context, label);
}

function angleTokenToRadians(token, ctx, label) {
  const context = ctx || {};
  let t = String(token).trim();
  if (/var\(/i.test(t)) t = resolveCssVars(t, context, label).trim();
  if (TRANSFORM_MATH_FN_RE.test(t) && context && typeof context.resolveCalc === 'function') {
    const resolved = context.resolveCalc(t);
    if (typeof resolved === 'number' && Number.isFinite(resolved)) return (resolved * Math.PI) / 180;
    if (typeof resolved === 'string') t = resolved.trim();
  }
  if (TRANSFORM_MATH_FN_RE.test(t)) {
    let sawAngle = false;
    const converted = t.replace(/([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|turn|grad)\b/gi, (_m, num, unit) => {
      sawAngle = true;
      const v = Number(num);
      const u = unit.toLowerCase();
      const deg = u === 'rad' ? (v * 180) / Math.PI : u === 'turn' ? v * 360 : u === 'grad' ? v * 0.9 : v;
      return `(${deg})`;
    });
    if (!sawAngle) throw new RangeError(`${label}: invalid rotate angle '${token}'`);
    const res = evaluateCalc(converted, context);
    if (res && res.unit === 'number' && Number.isFinite(res.value)) return (res.value * Math.PI) / 180;
    throw new RangeError(`${label}: invalid rotate angle '${token}'`);
  }
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|turn|grad)?$/i.exec(t);
  if (!m) throw new RangeError(`${label}: invalid rotate angle '${token}'`);
  const v = Number(m[1]);
  const unit = (m[2] || 'deg').toLowerCase();
  return unit === 'rad' ? v : unit === 'turn' ? v * 2 * Math.PI : unit === 'grad' ? (v * Math.PI) / 200 : (v * Math.PI) / 180;
}

function parseTransformMatrix(raw, ctx) {
  const context = ctx || {};
  const label = context.label || 'transform';
  if (raw && typeof raw === 'object' && safeIsArrayView(safeReadIndex(raw, 'matrix'))) {
    const matrix = safeReadIndex(raw, 'matrix');
    let len;
    try {
      len = matrix.length;
    } catch {
      throw new RangeError(`${label}: matrix must have 6 numbers`);
    }
    if (len !== 6) throw new RangeError(`${label}: matrix must have 6 numbers, got ${len}`);
    return readFixedNumericArray(matrix, 6, label);
  }
  const text = normalizeNewlines(String(raw === undefined || raw === null ? '' : raw)).trim();
  if (!text || text.toLowerCase() === 'none') return [1, 0, 0, 1, 0, 0];
  const functions = [];
  const re = /([a-z0-9]+)\s*\(/gi;
  let cursor = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (text.slice(cursor, match.index).trim() !== '') throw new RangeError(`${label}: unexpected tokens in transform '${raw}'`);
    let depth = 1;
    let end = match.index + match[0].length;
    for (; end < text.length && depth > 0; end += 1) {
      if (text[end] === '(') depth += 1;
      else if (text[end] === ')') depth -= 1;
    }
    if (depth !== 0) throw new RangeError(`${label}: unbalanced transform function in '${raw}'`);
    const argsText = text.slice(match.index + match[0].length, end - 1);
    functions.push({ name: match[1].toLowerCase(), args: argsText });
    cursor = end;
    re.lastIndex = end;
  }
  if (cursor !== text.length || functions.length === 0) throw new RangeError(`${label}: malformed transform '${raw}'`);

  const compose = (a, b) => [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];

  let matrix = [1, 0, 0, 1, 0, 0];
  for (const fn of functions) {
    const args = fn.args.includes(',')
      ? splitTopLevel(fn.args, ',').map((s) => s.trim()).filter(Boolean)
      : splitTopLevelWords(fn.args);
    let m;
    if (fn.name === 'matrix') {
      if (args.length !== 6) throw new RangeError(`${label}: matrix() expects 6 args`);
      m = args.map((a) => mathNumberValue(a, context, label));
    } else if (fn.name === 'translate') {
      if (args.length < 1 || args.length > 2) throw new RangeError(`${label}: translate() expects 1 or 2 args`);
      const tx = parseLengthPx(args[0], context, { label: `${label}.translateX` });
      const ty = args[1] !== undefined ? parseLengthPx(args[1], context, { label: `${label}.translateY` }) : 0;
      m = [1, 0, 0, 1, tx, ty];
    } else if (fn.name === 'translatex') {
      if (args.length !== 1) throw new RangeError(`${label}: translateX() expects 1 arg`);
      m = [1, 0, 0, 1, parseLengthPx(args[0], context, { label: `${label}.translateX` }), 0];
    } else if (fn.name === 'translatey') {
      if (args.length !== 1) throw new RangeError(`${label}: translateY() expects 1 arg`);
      m = [1, 0, 0, 1, 0, parseLengthPx(args[0], context, { label: `${label}.translateY` })];
    } else if (fn.name === 'scale' || fn.name === 'scale3d' || fn.name === 'scalex' || fn.name === 'scaley' || fn.name === 'scalez') {
      const vals = args.map((a) => scaleFactorValue(a, context, label));
      if (fn.name === 'scale') {
        if (vals.length < 1 || vals.length > 2) throw new RangeError(`${label}: scale() expects 1 or 2 args`);
        const sx = vals[0];
        const sy = vals[1] !== undefined ? vals[1] : sx;
        m = [sx, 0, 0, sy, 0, 0];
      } else if (fn.name === 'scale3d') {
        if (vals.length !== 3) throw new RangeError(`${label}: scale3d() expects 3 args`);
        m = [vals[0], 0, 0, vals[1], 0, 0];
      } else if (fn.name === 'scalex') {
        if (vals.length !== 1) throw new RangeError(`${label}: scaleX() expects 1 arg`);
        m = [scaleFactorValue(args[0], context, label), 0, 0, 1, 0, 0];
      } else if (fn.name === 'scaley') {
        if (vals.length !== 1) throw new RangeError(`${label}: scaleY() expects 1 arg`);
        m = [1, 0, 0, scaleFactorValue(args[0], context, label), 0, 0];
      } else {
        if (vals.length !== 1) throw new RangeError(`${label}: scaleZ() expects 1 arg`);
        m = [1, 0, 0, 1, 0, 0];
      }
    } else if (fn.name === 'rotate') {
      if (args.length !== 1) throw new RangeError(`${label}: rotate() expects 1 arg`);
      const rad = angleTokenToRadians(args[0], context, label);
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      m = [Math.abs(c) < 1e-15 ? 0 : c, Math.abs(s) < 1e-15 ? 0 : s, Math.abs(s) < 1e-15 ? 0 : -s, Math.abs(c) < 1e-15 ? 0 : c, 0, 0];
    } else {
      throw new RangeError(`${label}: unsupported transform function '${fn.name}'`);
    }
    matrix = compose(matrix, m);
  }
  return matrix.map((v) => (Object.is(v, -0) ? 0 : v));
}

function transformTransformValue(raw, ctx) {
  const context = ctx || {};
  const m = parseTransformMatrix(raw, context);
  let ox = context.originX !== undefined ? safeFiniteEntry(context.originX, 'originX') : 0;
  let oy = context.originY !== undefined ? safeFiniteEntry(context.originY, 'originY') : 0;
  const origin = originPairOrNull(context.origin, 'origin');
  if (origin) {
    ox = origin[0];
    oy = origin[1];
  }
  const layoutOrigin = originPairOrNull(context.layoutOrigin, 'layoutOrigin');
  if (layoutOrigin) {
    ox += layoutOrigin[0];
    oy += layoutOrigin[1];
  }
  const [m0, m1, m2, m3, m4, m5] = m;
  const cx = m4 + ox - m0 * ox - m2 * oy;
  const cy = m5 + oy - m1 * ox - m3 * oy;
  return [m0, m1, m2, m3, cx, cy];
}

function parseRadiusQuadTokens(raw) {
  const slashParts = splitTopLevel(raw, '/');
  if (slashParts.length > 2) throw new RangeError(`border-radius: at most one '/' allowed in ${JSON.stringify(String(raw))}`);
  const hTokens = parseQuadTokens(slashParts[0].trim());
  const vTokens = slashParts.length === 2 ? parseQuadTokens(slashParts[1].trim()) : hTokens.slice();
  return { h: expandQuadTokens(hTokens), v: expandQuadTokens(vTokens) };
}

function parseCornerRadiiPairs(raw, ctx) {
  const context = ctx || {};
  if (Array.isArray(raw) && raw.length !== 4) {
    throw new RangeError(`radius array must have 4 entries [TL, TR, BR, BL], got ${raw.length}`);
  }
  if (typeof raw === 'number' || Array.isArray(raw)) {
    const values = typeof raw === 'number' ? [raw, raw, raw, raw] : readFixedNumericArray(raw, 4, 'radius');
    return values.map((v, i) => {
      const n = typeof raw === 'number' ? safeFiniteEntry(v, `radius[${i}]`) : v;
      if (n < 0) throw new RangeError(`radius must be >= 0, got ${n}`);
      return [n, n];
    });
  }
  const { h, v } = parseRadiusQuadTokens(String(raw));
  const boxW = context.boxWidthPx !== undefined ? context.boxWidthPx : (context.rect ? context.rect[2] - context.rect[0] : undefined);
  const boxH = context.boxHeightPx !== undefined ? context.boxHeightPx : (context.rect ? context.rect[3] - context.rect[1] : undefined);
  const resolveAxis = (tok, base, axis) => {
    const t = String(tok).trim();
    if (t.endsWith('%')) {
      if (typeof base !== 'number' || !Number.isFinite(base)) throw new Error(`border-radius percentage requires ctx.boxWidthPx/boxHeightPx`);
      const pct = toFiniteNumber(t.slice(0, -1), `radius${axis}`);
      if (pct < 0) throw new RangeError(`border-radius${axis}: negative percentage '${t}' is not allowed`);
      return (pct / 100) * base;
    }
    // M831: a math token (`calc(...)`) mixing `%` with px terms resolves
    // against this axis's box size — the same base a bare `N%` token uses
    // (axis X -> box width, axis Y -> box height). Bare em/rem/vw/vh terms
    // keep flowing through parseLengthPx untouched.
    const mathCtx = (typeof base === 'number' && Number.isFinite(base))
      ? { ...context, percentBasePx: base }
      : context;
    const px = parseLengthPx(t, mathCtx, { label: `border-radius${axis}`, allowNegative: false });
    if (px < 0) throw new RangeError(`border-radius${axis}: negative radius '${t}' is not allowed`);
    return px;
  };
  const keys = ['top', 'right', 'bottom', 'left'];
  return keys.map((key) => [resolveAxis(h[key], boxW, 'X'), resolveAxis(v[key], boxH, 'Y')]);
}

function insetEntry(value, label) {
  if (value === undefined) return 0;
  return safeFiniteEntry(value, label);
}

function computeHoleRadii(pairs, insets) {
  if (!Array.isArray(pairs) || pairs.length !== 4) {
    throw new RangeError(`computeHoleRadii: pairs must have 4 entries [TL, TR, BR, BL], got ${Array.isArray(pairs) ? pairs.length : typeof pairs}`);
  }
  const cleanPairs = pairs.map((pair, i) => {
    if (!safeIsArrayView(pair)) throw new TypeError(`computeHoleRadii: pairs[${i}] must be a [x, y] pair`);
    let len;
    try {
      len = pair.length;
    } catch {
      throw new TypeError(`computeHoleRadii: pairs[${i}] must be a [x, y] pair`);
    }
    if (len !== 2) throw new RangeError(`computeHoleRadii: pairs[${i}] must have 2 entries, got ${len}`);
    const x = safeFiniteEntry(safeReadIndex(pair, 0), `pairs[${i}][0]`);
    const y = safeFiniteEntry(safeReadIndex(pair, 1), `pairs[${i}][1]`);
    if (x < 0) throw new RangeError(`computeHoleRadii: pairs[${i}][0] must be >= 0, got ${x}`);
    if (y < 0) throw new RangeError(`computeHoleRadii: pairs[${i}][1] must be >= 0, got ${y}`);
    return [x, y];
  });
  const ins = insets === null || insets === undefined ? {} : insets;
  let l;
  let t;
  let r;
  let b;
  if (safeIsArrayView(ins)) {
    let len;
    try {
      len = ins.length;
    } catch {
      len = 0;
    }
    l = len > 0 ? insetEntry(safeReadIndex(ins, 0), 'insets.left') : 0;
    t = len > 1 ? insetEntry(safeReadIndex(ins, 1), 'insets.top') : 0;
    r = len > 2 ? insetEntry(safeReadIndex(ins, 2), 'insets.right') : 0;
    b = len > 3 ? insetEntry(safeReadIndex(ins, 3), 'insets.bottom') : 0;
  } else {
    l = insetEntry(safeReadIndex(ins, 'left'), 'insets.left');
    t = insetEntry(safeReadIndex(ins, 'top'), 'insets.top');
    r = insetEntry(safeReadIndex(ins, 'right'), 'insets.right');
    b = insetEntry(safeReadIndex(ins, 'bottom'), 'insets.bottom');
  }
  if (l < 0) throw new RangeError(`insets.left must be >= 0, got ${l}`);
  if (t < 0) throw new RangeError(`insets.top must be >= 0, got ${t}`);
  if (r < 0) throw new RangeError(`insets.right must be >= 0, got ${r}`);
  if (b < 0) throw new RangeError(`insets.bottom must be >= 0, got ${b}`);
  return [
    [Math.max(0, cleanPairs[0][0] - l), Math.max(0, cleanPairs[0][1] - t)],
    [Math.max(0, cleanPairs[1][0] - r), Math.max(0, cleanPairs[1][1] - t)],
    [Math.max(0, cleanPairs[2][0] - r), Math.max(0, cleanPairs[2][1] - b)],
    [Math.max(0, cleanPairs[3][0] - l), Math.max(0, cleanPairs[3][1] - b)],
  ];
}

function radiusTransform(raw, ctx) {
  const pairs = parseCornerRadiiPairs(raw, ctx);
  return [
    pairs[0][0], pairs[0][1], pairs[1][0], pairs[1][1],
    pairs[2][0], pairs[2][1], pairs[3][0], pairs[3][1],
  ];
}

function validateContextRadii(radii) {
  if (!Array.isArray(radii) || radii.length !== 4) {
    throw new RangeError(`borderRadiusFields: ctx.radii must have 4 entries, got ${Array.isArray(radii) ? radii.length : typeof radii}`);
  }
  return radii.map((pair, i) => {
    if (!safeIsArrayView(pair)) throw new TypeError(`borderRadiusFields: ctx.radii[${i}] must be a [x, y] pair`);
    let len;
    try {
      len = pair.length;
    } catch {
      throw new TypeError(`borderRadiusFields: ctx.radii[${i}] must be a [x, y] pair`);
    }
    if (len !== 2) throw new RangeError(`borderRadiusFields: ctx.radii[${i}] must have 2 entries, got ${len}`);
    const x = safeFiniteEntry(safeReadIndex(pair, 0), `radii[${i}][0]`);
    const y = safeFiniteEntry(safeReadIndex(pair, 1), `radii[${i}][1]`);
    if (x < 0) throw new RangeError(`radii[${i}][0] must be >= 0, got ${x}`);
    if (y < 0) throw new RangeError(`radii[${i}][1] must be >= 0, got ${y}`);
    return [x, y];
  });
}

function borderRadiusFields(raw, ctx, onlyCornerIndex) {
  const context = ctx || {};
  if (onlyCornerIndex !== undefined && (!Number.isInteger(onlyCornerIndex) || onlyCornerIndex < 0 || onlyCornerIndex > 3)) {
    throw new RangeError(`borderRadiusFields: onlyCornerIndex must be 0..3, got ${safeDescribeValue(onlyCornerIndex)}`);
  }
  let pairs;
  if (onlyCornerIndex !== undefined) {
    const single = parseCornerRadiiPairs(raw, context)[0];
    const hasRadii = context.radii !== undefined && context.radii !== null;
    const base = hasRadii ? validateContextRadii(context.radii) : [[0, 0], [0, 0], [0, 0], [0, 0]];
    base[onlyCornerIndex] = [single[0], single[1]];
    pairs = base;
  } else {
    pairs = parseCornerRadiiPairs(raw, context);
  }
  const hole = computeHoleRadii(pairs, context.borderInsets || context.insets);
  const outerFlat = [pairs[0][0], pairs[0][1], pairs[1][0], pairs[1][1], pairs[2][0], pairs[2][1], pairs[3][0], pairs[3][1]];
  const holeFlat = [hole[0][0], hole[0][1], hole[1][0], hole[1][1], hole[2][0], hole[2][1], hole[3][0], hole[3][1]];
  if (onlyCornerIndex !== undefined) {
    const outerBase = onlyCornerIndex < 2 ? V_R01 : V_R23;
    const localOffset = (onlyCornerIndex % 2) * 8;
    const holeBase = onlyCornerIndex < 2 ? V_HR01 : V_HR23;
    return [
      ...[0, 1].map((k) => ({ byteOffset: outerBase + localOffset + k * 4, view: 'f32', valueType: 'f32', opcode: SET_F32, value: outerFlat[onlyCornerIndex * 2 + k] })),
      ...[0, 1].map((k) => ({ byteOffset: holeBase + localOffset + k * 4, view: 'f32', valueType: 'f32', opcode: SET_F32, value: holeFlat[onlyCornerIndex * 2 + k] })),
    ];
  }
  return [
    ...outerFlat.map((value, i) => ({ byteOffset: (i < 4 ? V_R01 : V_R23) + (i % 4) * 4, view: 'f32', valueType: 'f32', opcode: SET_F32, value })),
    ...holeFlat.map((value, i) => ({ byteOffset: (i < 4 ? V_HR01 : V_HR23) + (i % 4) * 4, view: 'f32', valueType: 'f32', opcode: SET_F32, value })),
  ];
}

function visibilityTransform(raw) {
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw === 'number' && (raw === 0 || raw === 1)) return raw === 0 ? 0 : 1;
  if (typeof raw !== 'string') throw new TypeError(`visibility: expected 'visible'|'hidden' or boolean, got ${typeof raw}`);
  const key = normalizeNewlines(raw).trim().toLowerCase();
  if (key === 'visible') return 1;
  if (key === 'hidden' || key === 'collapse') return 0;
  throw new RangeError(`visibility: unsupported keyword '${raw}'`);
}

// MetaU32 z-order keys are sorted as unsigned u32. Encode signed CSS z-index with an additive
// bias so z = -1 sorts below z = 0 (z=-1 -> 0x7fffffff, z=0 -> 0x80000000) with no uint32 wrap.
export const Z_INDEX_BIAS = 0x80000000;

function finiteNumberArg(value, label) {
  if (typeof value === 'number' || typeof value === 'string') return toFiniteNumber(value, label);
  throw new TypeError(`${label}: expected number or numeric string, got ${typeof value}`);
}

export function encodeZIndex(z, bias = Z_INDEX_BIAS) {
  const n = finiteNumberArg(typeof z === 'string' ? z.trim() : z, 'z-index');
  if (!Number.isInteger(n)) throw new RangeError(`z-index: expected integer, got ${n}`);
  const b = finiteNumberArg(typeof bias === 'string' ? bias.trim() : bias, 'zIndexBias');
  if (!Number.isInteger(b) || b < 0 || b > 0xffffffff) throw new RangeError(`zIndexBias must be a non-negative integer in u32 range, got ${safeDescribeValue(bias)}`);
  const encoded = n + b;
  if (!Number.isInteger(encoded) || encoded < 0 || encoded > 0xffffffff) {
    throw new RangeError(`z-index: encoded value ${encoded} out of u32 range`);
  }
  return encoded;
}

export function decodeZIndex(encoded, bias = Z_INDEX_BIAS) {
  const value = typeof encoded === 'string' ? toFiniteNumber(encoded.trim(), 'decodeZIndex') : encoded;
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`decodeZIndex: expected u32 integer, got ${safeDescribeValue(encoded)}`);
  }
  const b = typeof bias === 'string' ? toFiniteNumber(bias.trim(), 'zIndexBias') : bias;
  if (!Number.isInteger(b) || b < 0 || b > 0xffffffff) {
    throw new RangeError(`zIndexBias must be a non-negative integer in u32 range, got ${safeDescribeValue(bias)}`);
  }
  return value - b;
}

export function encodePrimParam(primMode, subFlags = 0) {
  if (!Number.isInteger(primMode) || primMode < 0 || primMode > 15) throw new RangeError(`primMode out of range 0..15: ${safeDescribeValue(primMode)}`);
  if (!Number.isInteger(subFlags) || subFlags < 0 || subFlags > 255) throw new RangeError(`subFlags out of range 0..255: ${safeDescribeValue(subFlags)}`);
  return primMode + subFlags * 256;
}

export function decodePrimParam(primParam) {
  if (typeof primParam !== 'number' || !Number.isFinite(primParam)) throw new RangeError(`primParam must be finite: ${safeDescribeValue(primParam)}`);
  if (!Number.isInteger(primParam) || primParam < 0 || primParam > 15 + 255 * 256) {
    throw new RangeError(`primParam must be an integer in encodable range [0, ${15 + 255 * 256}], got ${primParam}`);
  }
  return { primMode: primParam % 256, subFlags: Math.floor(primParam / 256) };
}

function zIndexTransform(raw, ctx) {
  const context = ctx || {};
  const bias = context.zIndexBias !== undefined ? context.zIndexBias : Z_INDEX_BIAS;
  if (raw === 'auto' || (typeof raw === 'string' && raw.trim().toLowerCase() === 'auto')) {
    if (context.zIndexAutoValue !== undefined) {
      const autoValue = context.zIndexAutoValue;
      if (autoValue === 'auto' || (typeof autoValue === 'string' && autoValue.trim().toLowerCase() === 'auto')) {
        throw new RangeError('z-index: cyclic zIndexAutoValue (auto resolves to auto)');
      }
      return encodeZIndex(autoValue, bias);
    }
    return encodeZIndex(0, bias);
  }
  return encodeZIndex(raw, bias);
}

const CSS_IDENT_RE = /^-?[a-zA-Z_][a-zA-Z0-9_-]*$/;
const LENGTH_LIKE_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|%|em|rem|vw|vh)?$/i;

function normalizeKeywordText(raw) {
  return normalizeNewlines(String(raw)).trim().replace(/\s+/g, ' ').toLowerCase();
}

function isLengthUnitToken(text) {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|%|em|rem|vw|vh)$/i.test(text);
}

const UNITLESS_NUMBER_MATH_PROPS = new Set(['flex-grow', 'flex-shrink', 'order']);

function layoutKeywordTransform(prop, keywords, allowKeywords = ['auto', 'none', 'normal']) {
  return (raw, ctx) => {
    const context = ctx || {};
    const label = `${prop}`;
    if (typeof raw === 'number') return toFiniteNumber(raw, label);
    if (raw === undefined || raw === null) throw new TypeError(`${label}: missing value`);
    const text = normalizeNewlines(String(raw)).trim();
    if (!text) throw new RangeError(`${label}: empty value`);
    if (/var\(|calc\(|min\(|max\(|clamp\(/i.test(text)) {
      // M831: unitless-number properties accept a number-kind math result
      // (air-style resolver evaluates flex-grow/flex-shrink calc() the same
      // way and rejects length results). Everything else keeps the length
      // path and its percentBasePx-throwing contract untouched.
      if (UNITLESS_NUMBER_MATH_PROPS.has(prop)) {
        let t = text;
        if (/var\(/i.test(t)) t = resolveCssVars(t, context, label).trim();
        if (typeof context.resolveCalc === 'function' && /^(?:calc|clamp|min|max)\(/i.test(t)) {
          const resolved = context.resolveCalc(t);
          if (typeof resolved === 'string') t = resolved.trim();
          else if (typeof resolved === 'number' && Number.isFinite(resolved)) return resolved;
        }
        if (/^(?:calc|clamp|min|max)\(/i.test(t)) {
          const res = evaluateCalc(t, context);
          if (res && res.unit === 'number' && Number.isFinite(res.value)) return res.value;
          throw new RangeError(`${label}: invalid ${prop} math expression '${text}' (expected a unitless number)`);
        }
        if (/var\(/i.test(t)) throw new Error(`${label}: unresolved var() in '${text}'`);
        return toFiniteNumber(t, label);
      }
      return parseLengthPx(text, context, { label });
    }
    const lower = text.toLowerCase().replace(/\s+/g, ' ');
    if (/nan|infinity/i.test(lower)) throw new RangeError(`${label}: non-finite value '${raw}'`);

    if (prop === 'font-weight') {
      if (lower === 'normal') return 400;
      if (lower === 'bold') return 700;
      if (/^[+-]?\d+$/.test(lower)) {
        const weight = Number(lower);
        if (weight >= 100 && weight <= 900) return weight;
        throw new RangeError(`font-weight: numeric weight out of [100, 900]: ${weight}`);
      }
      if (lower === 'bolder' || lower === 'lighter') return lower;
    }

    if (prop === 'line-height' || prop === 'word-spacing') {
      // handled by font-length descriptors; defensive fallback
      if (lower === 'normal') return lower;
    }

    if (keywords && Object.prototype.hasOwnProperty.call(keywords, lower)) {
      return keywords[lower];
    }

    if (allowKeywords && allowKeywords.includes(lower)) return lower;

    if (prop === 'font-stretch' && /^[+-]?(?:\d+\.?\d*|\.\d+)%$/.test(lower)) {
      return toFiniteNumber(lower.slice(0, -1), 'font-stretch');
    }
    if (isLengthUnitToken(lower)) return parseLengthPx(lower, context, { label });

    // Remaining valid CSS identifiers / comma-separated families / grid tracks / feature strings:
    // layout-prop descriptors have directFieldWrite:false, so keep canonical token text for layoutStyleId interning.
    if (CSS_IDENT_RE.test(lower) || /^[a-z0-9_"'(),.%#/\s-]+$/i.test(text)) {
      if (/^[+-]?\d/.test(text) && !/^([+-]?\d+\s+[\w-]+|[+-]?\d+\s*[a-zA-Z]|[\w-]+\s)/.test(text)) {
        if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)) return Number(text);
        if (/^[+-]?(?:\d+\.?\d*|\.\d+)[a-z%]+$/i.test(text)) {
          throw new RangeError(`${label}: invalid length/unit token '${text}'`);
        }
      }
      return normalizeNewlines(text).replace(/\s+/g, ' ').trim();
    }
    throw new RangeError(`${label}: unsupported value syntax ${JSON.stringify(raw)}`);
  };
}

function enumOrKeywordValue(keywords) {
  return (raw) => {
    const key = String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
    if (Object.prototype.hasOwnProperty.call(keywords, key)) return keywords[key];
    throw new RangeError(`unsupported keyword '${raw}'`);
  };
}

const mapEntries = [];
function addDesc(desc, aliases = []) {
  mapEntries.push({ desc, aliases });
  return desc;
}

addDesc(makeDescriptor({
  property: 'background-color', field: 'V_COLOR', kind: 'color',
  view: 'f32', byteOffset: V_COLOR, offsets: [V_COLOR, V_COLOR + 4, V_COLOR + 8, V_COLOR + 12],
  dirtyClass: 'field', transformValue: colorTransform('background-color'),
}));
addDesc(makeDescriptor({
  property: 'color', field: 'TS_COLOR_RGBA', kind: 'text-color',
  view: 'f32', byteOffset: TEXT_SLOT_F32_LAYOUT.colorRGBA, offsets: [0, 4, 8, 12],
  dirtyClass: 'field', transformValue: colorTransform('color'),
}));
addDesc(makeDescriptor({
  property: 'opacity', field: 'V_OPACITY', kind: 'opacity',
  view: 'f32', byteOffset: V_OPACITY, offsets: [V_OPACITY],
  dirtyClass: 'field', transformValue: (raw, ctx) => parseOpacity(raw, { ...ctx, label: 'opacity' }),
}));
addDesc(makeDescriptor({
  property: 'z-index', field: 'M_ZINDEX', kind: 'enum',
  view: 'u32', valueType: 'u32', opcode: SET_U32, byteOffset: M_ZINDEX, offsets: [M_ZINDEX],
  dirtyClass: 'geom', transformValue: zIndexTransform,
}));
addDesc(makeDescriptor({
  property: 'visibility', field: 'VISIBLE_FLAG', kind: 'visibility',
  view: 'u16', valueType: 'u16', opcode: SET_VISIBLE, byteOffset: VISIBLE_FLAG_BYTE_OFFSET, offsets: [VISIBLE_FLAG_BYTE_OFFSET],
  dirtyClass: 'field', transformValue: visibilityTransform,
}));

const transformOffsets = [V_MAT_LINEAR, V_MAT_LINEAR + 4, V_MAT_LINEAR + 8, V_MAT_LINEAR + 12, V_MAT_T, V_MAT_T + 4];
addDesc(makeDescriptor({
  property: 'transform', field: 'V_MAT_LINEAR', kind: 'transform',
  view: 'f32', byteOffset: V_MAT_LINEAR, offsets: transformOffsets,
  dirtyClass: 'field', transformValue: (raw, ctx) => computeComposedTransformSlots(raw, undefined, ctx),
}));

addDesc(makeDescriptor({
  property: 'width', field: 'V_RECT', kind: 'box-extent', axis: 'x',
  view: 'f32', byteOffset: V_RECT + 8, offsets: [V_RECT + 8],
  dirtyClass: 'layout', requiresLayout: true,
  transformValue: (raw, ctx) => parseLengthPx(raw, ctx, { label: 'width', allowNegative: false }),
}));
addDesc(makeDescriptor({
  property: 'height', field: 'V_RECT', kind: 'box-extent', axis: 'y',
  view: 'f32', byteOffset: V_RECT + 12, offsets: [V_RECT + 12],
  dirtyClass: 'layout', requiresLayout: true,
  transformValue: (raw, ctx) => parseLengthPx(raw, ctx, { label: 'height', allowNegative: false }),
}));
for (const prop of ['min-width', 'max-width', 'min-height', 'max-height']) {
  addDesc(makeDescriptor({
    property: prop, field: 'V_RECT', kind: 'layout-length',
    view: 'f32', byteOffset: prop.includes('width') ? V_RECT + 8 : V_RECT + 12,
    dirtyClass: 'layout', requiresLayout: true, directFieldWrite: false,
    transformValue: layoutKeywordTransform(prop, null, ['auto', 'none', 'min-content', 'max-content', 'fit-content']),
  }));
}

const insetOffsets = { left: V_INSETS, top: V_INSETS + 4, right: V_INSETS + 8, bottom: V_INSETS + 12 };
for (const side of ['top', 'right', 'bottom', 'left']) {
  addDesc(makeDescriptor({
    property: `padding-${side}`, field: 'layout', kind: 'layout-length', quadKey: 'padding', quadSide: side,
    view: 'f32', byteOffset: V_RECT + (side === 'left' || side === 'right' ? 8 : 12),
    dirtyClass: 'layout', requiresLayout: true, directFieldWrite: false,
    transformValue: lengthTransform({ label: `padding-${side}`, allowNegative: false }),
  }));
  addDesc(makeDescriptor({
    property: `margin-${side}`, field: 'layout', kind: 'layout-length', quadKey: 'margin', quadSide: side,
    view: 'f32', byteOffset: V_RECT + (side === 'left' || side === 'right' ? 8 : 12),
    dirtyClass: 'layout', requiresLayout: true, directFieldWrite: false,
    transformValue: lengthTransform({ label: `margin-${side}`, allowNegative: true }),
  }));
  addDesc(makeDescriptor({
    property: `border-${side}-width`, field: 'V_INSETS', kind: 'length', quadKey: 'border-width', quadSide: side,
    view: 'f32', byteOffset: insetOffsets[side], offsets: [insetOffsets[side]],
    dirtyClass: 'layout|geom', requiresLayout: true, directFieldWrite: true,
    transformValue: lengthTransform({ label: `border-${side}-width`, allowNegative: false }),
  }));
}
addDesc(makeDescriptor({
  property: 'padding', field: 'layout', kind: 'layout-quad', shorthand: 'quad-length',
  view: 'f32', byteOffset: V_RECT, dirtyClass: 'layout', requiresLayout: true, directFieldWrite: false,
  transformValue: (raw, ctx) => {
    const q = expandQuadTokens(parseQuadTokens(raw));
    return ['top', 'right', 'bottom', 'left'].map((s) => parseLengthPx(q[s], ctx, { label: `padding.${s}`, allowNegative: false }));
  },
}));
addDesc(makeDescriptor({
  property: 'margin', field: 'layout', kind: 'layout-quad', shorthand: 'quad-length',
  view: 'f32', byteOffset: V_RECT, dirtyClass: 'layout', requiresLayout: true, directFieldWrite: false,
  transformValue: (raw, ctx) => {
    const q = expandQuadTokens(parseQuadTokens(raw));
    return ['top', 'right', 'bottom', 'left'].map((s) => parseLengthPx(q[s], ctx, { label: `margin.${s}`, allowNegative: true }));
  },
}));
addDesc(makeDescriptor({
  property: 'border-width', field: 'V_INSETS', kind: 'insets-quad', shorthand: 'insets-length',
  view: 'f32', byteOffset: V_INSETS, offsets: [V_INSETS, V_INSETS + 4, V_INSETS + 8, V_INSETS + 12],
  dirtyClass: 'layout|geom', requiresLayout: true, directFieldWrite: true,
  transformValue: (raw, ctx) => {
    const q = expandQuadTokens(parseQuadTokens(raw));
    return [q.left, q.top, q.right, q.bottom].map((tok, i) => parseLengthPx(tok, ctx, {
      label: `border-width[${i}]`, allowNegative: false, keywordWidths: true,
    }));
  },
}));

for (const side of ['top', 'right', 'bottom', 'left']) {
  addDesc(makeDescriptor({
    property: `border-${side}-color`, field: 'V_COLOR', kind: 'border-side-color', quadKey: 'border-color', quadSide: side,
    view: 'f32', byteOffset: V_COLOR, offsets: [V_COLOR, V_COLOR + 4, V_COLOR + 8, V_COLOR + 12],
    dirtyClass: 'field', transformValue: colorTransform(`border-${side}-color`),
  }));
}
addDesc(makeDescriptor({
  property: 'border-color', field: 'V_COLOR', kind: 'color', shorthand: 'border-color',
  view: 'f32', byteOffset: V_COLOR, offsets: [V_COLOR, V_COLOR + 4, V_COLOR + 8, V_COLOR + 12],
  dirtyClass: 'field', transformValue: colorTransform('border-color'),
}));

export const BORDER_STYLE_KEYWORDS = Object.freeze(['none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset']);
const borderStyleSet = new Set(BORDER_STYLE_KEYWORDS);
const parseBorderStyleKeyword = (raw) => {
  const key = String(raw).trim().toLowerCase();
  if (!borderStyleSet.has(key)) throw new RangeError(`border-style: unsupported keyword '${raw}'`);
  return key;
};
addDesc(makeDescriptor({
  property: 'border-style', field: 'V_PRIM_PARAM', kind: 'border-style',
  view: 'f32', byteOffset: V_PRIM_PARAM, offsets: [V_PRIM_PARAM],
  dirtyClass: 'field', transformValue: parseBorderStyleKeyword,
}));
for (const side of ['top', 'right', 'bottom', 'left']) {
  addDesc(makeDescriptor({
    property: `border-${side}-style`, field: 'V_PRIM_PARAM', kind: 'border-style', quadKey: 'border-style', quadSide: side,
    view: 'f32', byteOffset: V_PRIM_PARAM, offsets: [V_PRIM_PARAM],
    dirtyClass: 'field', transformValue: parseBorderStyleKeyword,
  }));
}
for (const side of ['top', 'right', 'bottom', 'left']) {
  addDesc(makeDescriptor({
    property: `border-${side}`, field: 'V_INSETS', kind: 'border-side-shorthand', shorthand: 'border-side', quadSide: side,
    view: 'f32', byteOffset: insetOffsets[side],
    dirtyClass: 'layout|geom', requiresLayout: true, directFieldWrite: true,
    transformValue: (raw) => String(raw),
  }));
}
addDesc(makeDescriptor({
  property: 'border', field: 'V_INSETS', kind: 'border-shorthand', shorthand: 'border',
  view: 'f32', byteOffset: V_INSETS,
  dirtyClass: 'layout|geom', requiresLayout: true, directFieldWrite: true,
  transformValue: (raw) => String(raw),
}));

addDesc(makeDescriptor({
  property: 'border-radius', field: 'V_R01', kind: 'border-radius',
  view: 'f32', byteOffset: V_R01,
  offsets: [V_R01, V_R01 + 4, V_R01 + 8, V_R01 + 12, V_R23, V_R23 + 4, V_R23 + 8, V_R23 + 12],
  dirtyClass: 'field',
  transformValue: radiusTransform,
}));

const cornerProps = [
  ['border-top-left-radius', 0],
  ['border-top-right-radius', 1],
  ['border-bottom-right-radius', 2],
  ['border-bottom-left-radius', 3],
];
for (const [prop, cornerIndex] of cornerProps) {
  const offsets = cornerIndex < 2 ? [V_R01 + cornerIndex * 8, V_R01 + cornerIndex * 8 + 4] : [V_R23 + (cornerIndex - 2) * 8, V_R23 + (cornerIndex - 2) * 8 + 4];
  addDesc(makeDescriptor({
    property: prop, field: cornerIndex < 2 ? 'V_R01' : 'V_R23', kind: 'corner-radius', quadSide: prop,
    view: 'f32', byteOffset: offsets[0], offsets,
    dirtyClass: 'field',
    transformValue: (raw, ctx) => {
      const pair = parseCornerRadiiPairs(raw, ctx)[0];
      return pair;
    },
    transform: (raw, ctx) => borderRadiusFields(raw, ctx, cornerIndex),
  }));
}

addDesc(makeDescriptor({
  property: 'background-image', field: 'V_PARAM_ROW', kind: 'gradient',
  view: 'f32', byteOffset: V_PARAM_ROW, offsets: [V_PARAM_ROW],
  dirtyClass: 'field',
  transformValue: (raw, ctx) => {
    if (typeof raw === 'string' && raw.trim().toLowerCase() === 'none') return 0;
    if (ctx && ctx.paramRow !== undefined) return toFiniteNumber(ctx.paramRow, 'paramRow');
    throw new Error('background-image gradient requires opts.gradientTable (or opts.internGradient / ctx.paramRow) to resolve paramRow');
  },
}));
addDesc(makeDescriptor({
  property: 'background', field: 'V_COLOR', kind: 'background-shorthand', shorthand: 'background',
  view: 'f32', byteOffset: V_COLOR, offsets: [V_COLOR, V_COLOR + 4, V_COLOR + 8, V_COLOR + 12],
  dirtyClass: 'field', transformValue: colorTransform('background'),
}));
addDesc(makeDescriptor({
  property: 'background-size', field: 'T_UV_RECT', kind: 'layout-free-size',
  view: 'f32', byteOffset: T_UV_RECT, offsets: [T_UV_RECT, T_UV_RECT + 4],
  dirtyClass: 'field',
  transformValue: (raw, ctx) => {
    if (typeof raw === 'string' && raw.trim().toLowerCase() === 'auto') return 1;
    return parseLengthPx(raw, ctx, { label: 'background-size', allowNegative: false });
  },
}));
addDesc(makeDescriptor({
  property: 'background-position', field: 'V_AUX0', kind: 'background-position',
  view: 'f32', byteOffset: V_AUX0, offsets: [V_AUX0, V_AUX0 + 4],
  dirtyClass: 'field',
  transformValue: (raw, ctx) => {
    const tokens = parseQuadTokens(raw);
    return [
      parseLengthPx(tokens[0], ctx, { label: 'background-position-x' }),
      parseLengthPx(tokens[1] !== undefined ? tokens[1] : tokens[0], ctx, { label: 'background-position-y' }),
    ];
  },
}));
addDesc(makeDescriptor({
  property: 'background-repeat', field: 'V_AUX0', kind: 'enum',
  view: 'f32', byteOffset: V_AUX0, offsets: [V_AUX0],
  dirtyClass: 'field',
  transformValue: enumOrKeywordValue({ repeat: 0, 'no-repeat': 1, 'repeat-x': 2, 'repeat-y': 3, 'space': 4, 'round': 5 }),
}));

addDesc(makeDescriptor({
  property: 'box-shadow', field: 'V_COLOR', kind: 'box-shadow',
  view: 'f32', byteOffset: V_COLOR,
  dirtyClass: 'geom|field', directFieldWrite: false,
  transformValue: (raw, ctx) => {
    // Structured decomposition (M778): one entry per shadow layer, in
    // declaration order, each { offsetX, offsetY, blur, spread, color,
    // inset } with px lengths resolved through parseLengthPx and the layer
    // color through parseColor (so `color-mix()`, modern hsl/lab/oklch
    // forms, `var()` operands and ctx.currentColor all resolve). Tokenizing
    // is top-level-aware, so function tokens such as
    // `color-mix(in srgb, red 50%, blue)` — commas and spaces inside — stay
    // intact, and the previous `/(-?\d+...)/g`-style number scraping (which
    // docs/02 §5.1 forbids: it reads rgba() components as lengths) is gone.
    // `none` keeps the legacy 0 sentinel (compileStyleDelta defers either
    // form identically); single-layer values that fit the old numeric shape
    // also keep a plain [ox, oy, blur, spread] reading via the layer entry
    // fields. Unknown tokens and malformed colors throw (field-mapper
    // contract); the length regex no longer silently filters them out.
    const label = 'box-shadow';
    let text = normalizeNewlines(String(raw)).trim();
    if (text.toLowerCase() === 'none') return 0;
    if (/var\(/i.test(text)) text = resolveCssVars(text, ctx || {}, label);
    if (text.trim().toLowerCase() === 'none') return 0;
    const layerTexts = splitTopLevel(text, ',').map((p) => p.trim());
    if (layerTexts.length === 0 || layerTexts.some((p) => p === '')) {
      throw new RangeError(`${label}: empty shadow layer in '${raw}'`);
    }
    const hasCtxCurrentColor = ctx && (ctx.currentColor !== undefined || ctx.currentColorRaw !== undefined);
    // Mirrors air-style parseShadowList: a missing color defaults to
    // currentColor (opaque black when no ctx color is supplied).
    const fallbackColor = hasCtxCurrentColor ? null : [0, 0, 0, 1];
    return layerTexts.map((layerText, layerIndex) => {
      const tokens = splitTopLevelWords(layerText);
      const lengths = [];
      let color = null;
      let inset = false;
      for (const tok of tokens) {
        const lower = tok.toLowerCase();
        if (lower === 'inset') {
          if (inset) throw new RangeError(`${label}: duplicate 'inset' in layer ${layerIndex} '${layerText}'`);
          inset = true;
          continue;
        }
        if (/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/i.test(tok) && !tok.startsWith('#')) {
          // Numeric/length tokens are the only tokens routed to lengths;
          // units other than px/unitless reject inside parseLengthPx.
          lengths.push(parseLengthPx(tok, ctx, { label: `${label} layer[${layerIndex}]` }));
          continue;
        }
        if (/^(?:calc|clamp|min|max)\(/i.test(tok)) {
          // Math length tokens (M802): evaluate against the ctx bases.
          // evaluateCalc fails (null) on a bare-number result (calc(30))
          // and on any term whose base was not supplied; both reject here
          // with a math-length error rather than misrouting to parseColor.
          const res = evaluateCalc(tok, ctx || {});
          if (res && res.unit === 'px' && Number.isFinite(res.value)) {
            lengths.push(res.value === 0 ? 0 : res.value);
            continue;
          }
          throw new RangeError(`${label}: layer ${layerIndex} has unsupported math length '${tok}' in '${layerText}'`);
        }
        if (color !== null) {
          throw new RangeError(`${label}: layer ${layerIndex} has two colors in '${layerText}'`);
        }
        if (lower === 'currentcolor' && !hasCtxCurrentColor) {
          color = fallbackColor.slice();
          continue;
        }
        color = parseColor(tok, { ...(ctx || {}), label: `${label} layer[${layerIndex}] color` });
      }
      if (lengths.length < 2 || lengths.length > 4) {
        throw new RangeError(`${label}: layer ${layerIndex} expects 2..4 lengths (offset-x offset-y [blur [spread]]), got ${lengths.length} in '${layerText}'`);
      }
      return {
        offsetX: lengths[0],
        offsetY: lengths[1],
        blur: lengths.length > 2 ? lengths[2] : 0,
        spread: lengths.length > 3 ? lengths[3] : 0,
        color: color || (hasCtxCurrentColor
          ? parseColor('currentcolor', { ...(ctx || {}), label: `${label} layer[${layerIndex}] color` })
          : fallbackColor.slice()),
        inset,
      };
    });
  },
}));
addDesc(makeDescriptor({
  property: 'filter', field: 'T_FILTER_PARAM_ROW', kind: 'filter-param-row',
  view: 'f32', byteOffset: T_FILTER_PARAM_ROW, offsets: [T_FILTER_PARAM_ROW],
  dirtyClass: 'field',
  transformValue: (raw, ctx) => {
    if (ctx && ctx.filterParamRow !== undefined) return toFiniteNumber(ctx.filterParamRow, 'filterParamRow');
    throw new Error('filter requires ctx.filterParamRow or opts.filterParamResolver to intern parameter rows');
  },
}));
addDesc(makeDescriptor({
  property: 'backdrop-filter', field: 'V_AUX1', kind: 'backdrop-filter',
  view: 'f32', byteOffset: V_AUX1, offsets: [V_AUX1],
  dirtyClass: 'field',
  transformValue: (raw, ctx) => {
    const text = normalizeNewlines(String(raw)).trim().toLowerCase();
    if (text === 'none') return 0;
    const fn = extractFunctionCall(text);
    if (!fn || fn.name !== 'blur') throw new RangeError(`backdrop-filter: only blur(...) or none supported directly, got '${raw}'`);
    return parseLengthPx(fn.args.trim(), ctx, { label: 'backdrop-filter blur', allowNegative: false });
  },
}));
addDesc(makeDescriptor({
  property: 'clip-path', field: 'V_AUX1', kind: 'clip-path',
  view: 'f32', byteOffset: V_AUX1,
  dirtyClass: 'geom|field', directFieldWrite: false,
  transformValue: (raw) => String(raw).trim(),
}));
function parseAngleRadians(token, label, ctx) {
  return angleTokenToRadians(token, ctx || {}, label);
}

function matrixToSlotValues(m, ctx) {
  const context = ctx || {};
  let ox = context.originX !== undefined ? safeFiniteEntry(context.originX, 'originX') : 0;
  let oy = context.originY !== undefined ? safeFiniteEntry(context.originY, 'originY') : 0;
  const origin = originPairOrNull(context.origin, 'origin');
  if (origin) {
    ox = origin[0];
    oy = origin[1];
  }
  const layoutOrigin = originPairOrNull(context.layoutOrigin, 'layoutOrigin');
  if (layoutOrigin) {
    ox += layoutOrigin[0];
    oy += layoutOrigin[1];
  }
  const [m0, m1, m2, m3, m4, m5] = m;
  const clean = (v) => (Object.is(v, -0) || Math.abs(v) < 1e-15 ? 0 : v);
  return [clean(m0), clean(m1), clean(m2), clean(m3), clean(m4 + ox - m0 * ox - m2 * oy), clean(m5 + oy - m1 * ox - m3 * oy)];
}

function independentTransformMatrix(prop, raw, ctx) {
  const context = ctx || {};
  const label = prop;
  const text = normalizeNewlines(String(raw)).trim();
  if (text.toLowerCase() === 'none' || text === '') return [1, 0, 0, 1, 0, 0];
  let m;
  if (prop === 'translate') {
    const tokens = splitTopLevelWords(text);
    if (tokens.length < 1 || tokens.length > 2) throw new RangeError(`${label}: expects 1 or 2 length values, got '${raw}'`);
    const tx = parseLengthPx(tokens[0], context, { label: 'translate-x' });
    const ty = tokens.length === 2 ? parseLengthPx(tokens[1], context, { label: 'translate-y' }) : 0;
    m = [1, 0, 0, 1, tx, ty];
  } else if (prop === 'rotate') {
    const tokens = splitTopLevelWords(text);
    if (tokens.length === 1) {
      const rad = parseAngleRadians(tokens[0], label, context);
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      m = [c, s, -s, c, 0, 0];
    } else if (tokens.length === 4) {
      const axis = tokens.slice(1, 4).map((t) => toFiniteNumber(t, `${label} axis`));
      if (Math.abs(axis[0]) > 1e-12 || Math.abs(axis[1]) > 1e-12 || Math.abs(axis[2]) < 1e-12) {
        throw new RangeError(`${label}: 3D non-Z rotation axis [${axis}] is not representable as a 2D affine matrix`);
      }
      const sign = axis[2] < 0 ? -1 : 1;
      const rad = parseAngleRadians(tokens[0], label, context) * sign;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      m = [c, s, -s, c, 0, 0];
    } else {
      throw new RangeError(`${label}: rotate expects <angle> or <angle> 0 0 1, got '${raw}'`);
    }
  } else if (prop === 'scale') {
    const tokens = splitTopLevelWords(text);
    if (tokens.length < 1 || tokens.length > 2) throw new RangeError(`${label}: scale expects 1 or 2 numbers, got '${raw}'`);
    const sx = scaleFactorValue(tokens[0], context, label);
    const sy = tokens.length === 2 ? scaleFactorValue(tokens[1], context, label) : sx;
    m = [sx, 0, 0, sy, 0, 0];
  }
  if (context.baseMatrix && safeIsArrayView(context.baseMatrix)) {
    let baseLen;
    try {
      baseLen = context.baseMatrix.length;
    } catch {
      baseLen = -1;
    }
    if (baseLen !== 6) throw new RangeError(`${label}: baseMatrix must have 6 numbers, got ${baseLen}`);
    const a = readFixedNumericArray(context.baseMatrix, 6, 'baseMatrix');
    const b = m;
    m = [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5],
    ];
  }
  return matrixToSlotValues(m, context);
}

function parseTransformOriginPair(raw, ctx) {
  const context = ctx || {};
  const tokens = parseQuadTokens(raw);
  if (tokens.length > 2) throw new RangeError(`transform-origin: expects 1 or 2 tokens, got '${raw}'`);
  const boxW = context.boxWidthPx !== undefined ? context.boxWidthPx : (Array.isArray(context.rect) ? context.rect[2] - context.rect[0] : undefined);
  const boxH = context.boxHeightPx !== undefined ? context.boxHeightPx : (Array.isArray(context.rect) ? context.rect[3] - context.rect[1] : undefined);
  const resolve = (tok, axis, base) => {
    const t = String(tok).trim().toLowerCase();
    if (t === 'center') {
      if (typeof base === 'number') return base * 0.5;
      return axis === 'x'
        ? (context.originCenterXPx !== undefined ? context.originCenterXPx : 0)
        : (context.originCenterYPx !== undefined ? context.originCenterYPx : 0);
    }
    if (t === 'left' || t === 'top') return 0;
    if (t === 'right' || t === 'bottom') {
      if (typeof base !== 'number') throw new Error(`transform-origin ${t} requires ctx.${axis === 'x' ? 'boxWidthPx' : 'boxHeightPx'}`);
      return base;
    }
    return parseLengthPx(t, { ...context, percentBasePx: context.percentBasePx !== undefined ? context.percentBasePx : base }, { label: 'transform-origin' });
  };
  const lower = tokens.map((t) => String(t).trim().toLowerCase());
  const isVerticalKeyword = (t) => t === 'top' || t === 'bottom';
  const isHorizontalKeyword = (t) => t === 'left' || t === 'right';
  let xToken;
  let yToken;
  if (tokens.length === 1) {
    // A single vertical keyword pins the y axis; x defaults to center (and vice versa).
    if (isVerticalKeyword(lower[0])) {
      xToken = 'center';
      yToken = tokens[0];
    } else {
      xToken = tokens[0];
      yToken = 'center';
    }
  } else if (isVerticalKeyword(lower[0]) && isHorizontalKeyword(lower[1])) {
    // Keyword order is axis-insensitive: "top left" === "left top".
    xToken = tokens[1];
    yToken = tokens[0];
  } else {
    xToken = tokens[0];
    yToken = tokens[1];
  }
  const ox = resolve(xToken, 'x', boxW);
  const oy = resolve(yToken, 'y', boxH);
  return [ox === 0 ? 0 : ox, oy === 0 ? 0 : oy];
}

addDesc(makeDescriptor({
  property: 'transform-origin', field: 'V_MAT_T', kind: 'transform-origin',
  view: 'f32', byteOffset: V_MAT_T, offsets: [V_MAT_T, V_MAT_T + 4],
  dirtyClass: 'field',
  transformValue: (raw, ctx) => computeComposedTransformSlots(undefined, raw, ctx),
}));
for (const prop of ['translate', 'rotate', 'scale']) {
  addDesc(makeDescriptor({
    property: prop, field: 'V_MAT_LINEAR', kind: 'transform',
    view: 'f32', byteOffset: V_MAT_LINEAR, offsets: transformOffsets,
    dirtyClass: 'field',
    transformValue: (raw, ctx) => independentTransformMatrix(prop, raw, ctx),
  }));
}
const layoutLGKeywords = {
  position: { static: 0, relative: 1, absolute: 2, fixed: 3, sticky: 4 },
  'box-sizing': { 'content-box': 0, 'border-box': 1 },
  float: { none: 0, left: 1, right: 2 },
  clear: { none: 0, left: 1, right: 2, both: 3 },
  'flex-direction': { row: 0, 'row-reverse': 1, column: 2, 'column-reverse': 3 },
  'flex-wrap': { nowrap: 0, wrap: 1, 'wrap-reverse': 2 },
  'justify-content': { normal: 0, 'flex-start': 1, 'flex-end': 2, center: 3, 'space-between': 4, 'space-around': 5, 'space-evenly': 6, start: 7, end: 8, left: 9, right: 10, stretch: 11 },
  'justify-items': { auto: 0, normal: 1, stretch: 2, start: 3, end: 4, center: 5, left: 6, right: 7, baseline: 8, 'legacy': 9 },
  'align-items': { normal: 0, stretch: 1, center: 2, start: 3, end: 4, 'flex-start': 5, 'flex-end': 6, baseline: 7, 'first baseline': 7, 'last baseline': 8 },
  'align-self': { auto: 0, normal: 1, stretch: 2, center: 3, start: 4, end: 5, 'flex-start': 6, 'flex-end': 7, baseline: 8 },
  'align-content': { normal: 0, stretch: 1, center: 2, start: 3, end: 4, 'flex-start': 5, 'flex-end': 6, 'space-between': 7, 'space-around': 8, 'space-evenly': 9, baseline: 10 },
  'justify-self': { auto: 0, normal: 1, stretch: 2, start: 3, end: 4, center: 5, left: 6, right: 7 },
  overflow: { visible: 0, hidden: 1, scroll: 2, auto: 3, clip: 4 },
  'overflow-x': { visible: 0, hidden: 1, scroll: 2, auto: 3, clip: 4 },
  'overflow-y': { visible: 0, hidden: 1, scroll: 2, auto: 3, clip: 4 },
  'text-align': { left: 0, right: 1, center: 2, justify: 3, start: 4, end: 5, match: 6, justifyall: 7 },
  'white-space': { normal: 0, nowrap: 1, pre: 2, 'pre-wrap': 3, 'pre-line': 4, 'break-spaces': 5 },
  direction: { ltr: 0, rtl: 1 },
  'text-transform': { none: 0, uppercase: 1, lowercase: 2, capitalize: 3, 'full-width': 4, 'full-size-kana': 5 },
  'word-break': { normal: 0, 'break-all': 1, 'keep-all': 2, 'break-word': 3, auto: 4 },
  'overflow-wrap': { normal: 0, 'break-word': 1, anywhere: 2 },
  'text-overflow': { clip: 0, ellipsis: 1 },
  'vertical-align': { baseline: 0, top: 1, middle: 2, bottom: 3, 'text-top': 4, 'text-bottom': 5, sub: 6, super: 7 },
  'font-style': { normal: 0, italic: 1, oblique: 2 },
  'font-kerning': { auto: 0, normal: 1, none: 2 },
  'font-stretch': {
    normal: 0, 'ultra-condensed': 1, 'extra-condensed': 2, condensed: 3, 'semi-condensed': 4,
    expanded: 5, 'semi-expanded': 6, 'extra-expanded': 7, 'ultra-expanded': 8,
  },
  'font-variant-numeric': {
    normal: 0, 'ordinal': 1, 'slashed-zero': 2, 'lining-nums': 4, 'oldstyle-nums': 8,
    'proportional-nums': 16, 'tabular-nums': 32, 'diagonal-fractions': 64, 'stacked-fractions': 128,
  },
  'font-feature-settings': { normal: 0, none: 1 },
  'grid-auto-flow': { row: 0, column: 1, dense: 2, 'row dense': 3, 'column dense': 4 },
  'column-fill': { balance: 0, auto: 1, 'balance-all': 2, 'balance-height': 3, 'balance-block': 4 },
  'table-layout': { auto: 0, fixed: 1 },
  'border-collapse': { separate: 0, collapse: 1 },
  'caption-side': { top: 0, bottom: 1, left: 2, right: 3, 'block-start': 4, 'block-end': 5, inline: 6, 'inline-start': 7, 'inline-end': 8 },
  'container-type': { normal: 0, size: 1, 'inline-size': 2 },
  'container-name': { none: 0 },
  'text-wrap': { wrap: 0, nowrap: 1, balance: 2, pretty: 3, stable: 4 },
};

const layoutLGSimple = [
  'position', 'box-sizing', 'top', 'right', 'bottom', 'left', 'float', 'clear',
  'overflow', 'overflow-x', 'overflow-y',
  'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis',
  'justify-content', 'justify-items', 'align-items', 'align-self', 'align-content', 'justify-self',
  'order', 'row-gap', 'column-gap', 'gap',
  'column-count', 'column-width', 'column-fill', 'columns',
  'grid-template-columns', 'grid-template-rows', 'grid-template-areas', 'grid-auto-flow', 'grid-auto-columns', 'grid-auto-rows',
  'grid-column-start', 'grid-column-end', 'grid-row-start', 'grid-row-end', 'grid-area', 'grid-column', 'grid-row',
  'table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'container-type', 'container-name',
  'aspect-ratio', '-webkit-line-clamp', 'text-transform', 'text-align', 'text-indent', 'white-space', 'direction',
  'font-family', 'font-weight', 'font-style', 'font-stretch', 'font-variant-numeric', 'font-feature-settings',
  'font-kerning', 'vertical-align', 'word-break', 'overflow-wrap', 'text-overflow', 'inset', 'flex', 'grid-template', 'grid',
  'text-wrap',
];
for (const prop of layoutLGSimple) {
  const kw = layoutLGKeywords[prop];
  const allowKeywords = ['top', 'right', 'bottom', 'left'].includes(prop) ? ['auto'] : ['auto', 'none', 'normal'];
  addDesc(makeDescriptor({
    property: prop, field: 'layout', kind: 'layout-prop',
    view: 'u32', valueType: 'u32', opcode: SET_U32, byteOffset: 0,
    dirtyClass: 'layout|geom', requiresLayout: true, directFieldWrite: false,
    transformValue: layoutKeywordTransform(prop, kw || null, allowKeywords),
  }), []);
}

const FONT_SIZE_KEYWORDS = { 'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32, 'xxx-large': 48 };
for (const prop of ['font-size', 'line-height', 'letter-spacing', 'word-spacing']) {
  addDesc(makeDescriptor({
    property: prop, field: 'TextSlot', kind: 'font-length',
    view: 'f32', byteOffset: prop === 'line-height' ? TEXT_SLOT_F32_LAYOUT.lineHeight : (prop === 'letter-spacing' || prop === 'word-spacing' ? TEXT_SLOT_F32_LAYOUT.letterSpacing : TEXT_SLOT_F32_LAYOUT.availWidth),
    dirtyClass: 'layout|geom', requiresLayout: true, directFieldWrite: false,
    transformValue: (raw, ctx) => {
      const lower = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
      if (prop === 'line-height') {
        if (lower === 'normal') return 'normal';
        if (typeof lower === 'string' && NUMERIC_KEYWORD.test(lower)) {
          return toFiniteNumber(lower, prop) * (ctx && ctx.fontSizePx !== undefined ? ctx.fontSizePx : 16);
        }
        // M831: air-style resolveLineHeight evaluates calc(): a number-kind
        // result scales by the font size (`calc(1.5)` == `1.5`), a length
        // result is absolute (`calc(120%)` = 1.2 * fontSize through the
        // percent base). An absolute px/em/rem result floors at 0 like the
        // bare path does through allowNegative.
        if (typeof raw === 'string' && /^(?:calc|clamp|min|max)\(/i.test(raw.trim())) {
          let t = raw.trim();
          if (/var\(/i.test(t)) t = resolveCssVars(t, ctx || {}, prop).trim();
          const fontSize = ctx && ctx.fontSizePx !== undefined ? ctx.fontSizePx : 16;
          const calcCtx = { ...(ctx || {}), percentBasePx: (ctx && ctx.percentBasePx !== undefined ? ctx.percentBasePx : fontSize) };
          if (/^(?:calc|clamp|min|max)\(/i.test(t)) {
            if (typeof (ctx && ctx.resolveCalc) === 'function') {
              const resolved = ctx.resolveCalc(t);
              if (typeof resolved === 'string') {
                const trimmed = resolved.trim();
                if (NUMERIC_KEYWORD.test(trimmed)) return Math.max(0, toFiniteNumber(trimmed, prop) * fontSize);
                return parseLengthPx(trimmed, calcCtx, { label: prop, allowNegative: false });
              }
              if (typeof resolved === 'number' && Number.isFinite(resolved)) return Math.max(0, resolved * fontSize);
            }
            const miss = missingCalcBase(t, calcCtx);
            if (miss) throw new RangeError(`${prop}: calc() line-height '${raw}' ${miss.unit} term requires ctx.${miss.ctxName}`);
            const res = evaluateCalc(t, calcCtx);
            if (!res || !Number.isFinite(res.value)) {
              throw new RangeError(`${prop}: invalid calc() line-height '${raw}'`);
            }
            if (res.unit === 'number') return Math.max(0, res.value * fontSize);
            return Math.max(0, res.value);
          }
          if (NUMERIC_KEYWORD.test(t)) return Math.max(0, toFiniteNumber(t, prop) * fontSize);
          return parseLengthPx(t, calcCtx, { label: prop, allowNegative: false });
        }
        return parseLengthPx(raw, ctx, { label: prop, allowNegative: false });
      }
      if ((prop === 'letter-spacing' || prop === 'word-spacing') && lower === 'normal') return 0;
      if (prop === 'font-size' && typeof lower === 'string' && Object.prototype.hasOwnProperty.call(FONT_SIZE_KEYWORDS, lower)) return FONT_SIZE_KEYWORDS[lower];
      return parseLengthPx(raw, ctx, { label: prop, allowNegative: prop !== 'font-size' });
    },
  }));
}
const NUMERIC_KEYWORD = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

addDesc(makeDescriptor({
  property: 'display', field: 'V_RECT', kind: 'display',
  view: 'u32', valueType: 'u32', opcode: SET_U32, byteOffset: 0,
  dirtyClass: 'layout|geom', requiresLayout: true, directFieldWrite: false,
  transformValue: layoutKeywordTransform('display', { none: 0, block: 1, flex: 2, grid: 3, inline: 4, 'inline-block': 5, 'inline-flex': 6, contents: 7, table: 8, 'list-item': 9, 'flow-root': 10, ruby: 11, 'inline-table': 12 }, ['inherit', 'initial', 'unset', 'revert']),
}));

addDesc(makeDescriptor({
  property: 'ch-width', field: 'layout', kind: 'layout-length',
  view: 'f32', byteOffset: TEXT_SLOT_F32_LAYOUT.availWidth,
  dirtyClass: 'layout', requiresLayout: true, directFieldWrite: false,
  transformValue: lengthTransform({ label: 'chWidth' }),
}));

const byKebab = Object.create(null);
for (const { desc } of mapEntries) byKebab[desc.property] = desc;

export const CSS_TO_FIELD = {};
const lastByKebab = new Map();
for (const entry of mapEntries) lastByKebab.set(entry.desc.property, entry);
for (const { desc, aliases } of lastByKebab.values()) {
  Object.defineProperty(CSS_TO_FIELD, desc.property, { value: desc, enumerable: true, writable: false, configurable: false });
  const camel = desc.property.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
  if (camel !== desc.property) {
    Object.defineProperty(CSS_TO_FIELD, camel, { value: desc, enumerable: false, writable: false, configurable: false });
  }
  const compact = desc.property.replace(/^-/, '');
  const compactCamel = compact.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
  if (compactCamel !== desc.property && !Object.prototype.hasOwnProperty.call(CSS_TO_FIELD, compactCamel)) {
    Object.defineProperty(CSS_TO_FIELD, compactCamel, { value: desc, enumerable: false, writable: false, configurable: false });
  }
  for (const alias of aliases) {
    if (!Object.prototype.hasOwnProperty.call(CSS_TO_FIELD, alias)) Object.defineProperty(CSS_TO_FIELD, alias, { value: desc, enumerable: false, writable: false, configurable: false });
  }
}
Object.freeze(CSS_TO_FIELD);

export function getCssFieldDescriptor(property) {
  try {
    return getCssFieldDescriptorInner(property);
  } catch {
    return undefined;
  }
}

function getCssFieldDescriptorInner(property) {
  if (typeof property !== 'string') return undefined;
  const trimmed = property.trim();
  if (trimmed.startsWith('--')) return undefined;
  if (Object.prototype.hasOwnProperty.call(CSS_TO_FIELD, trimmed)) return CSS_TO_FIELD[trimmed];
  const kebab = normalizeCssPropertyName(trimmed);
  if (Object.prototype.hasOwnProperty.call(CSS_TO_FIELD, kebab)) return CSS_TO_FIELD[kebab];
  const stripped = kebab.replace(/^-/, '');
  if (stripped.startsWith('webkit-') || stripped.startsWith('moz-') || stripped.startsWith('ms-')) {
    const prefixed = Object.prototype.hasOwnProperty.call(CSS_TO_FIELD, stripped) ? CSS_TO_FIELD[stripped] : undefined;
    const dashedPrefixed = Object.prototype.hasOwnProperty.call(CSS_TO_FIELD, `-${stripped}`) ? CSS_TO_FIELD[`-${stripped}`] : undefined;
    return prefixed || dashedPrefixed;
  }
  return undefined;
}

function parseRawAffineMatrix(raw, ctx) {
  const context = ctx || {};
  if (raw === undefined || raw === null) return [1, 0, 0, 1, 0, 0];
  if (safeIsArrayView(raw)) {
    let len;
    try {
      len = raw.length;
    } catch {
      throw new RangeError('transform matrix array must have 6 numbers, got unreadable length');
    }
    if (len !== 6) throw new RangeError(`transform matrix array must have 6 numbers, got ${len}`);
    return readFixedNumericArray(raw, 6, 'matrix');
  }
  return parseTransformMatrix(raw, context);
}

export function computeComposedTransformSlots(transformRaw, originRaw, ctx) {
  const context = ctx || {};
  let transformInput = transformRaw;
  if (transformInput === undefined) {
    transformInput = context.transform !== undefined ? context.transform : context.baseTransform;
  }
  let m;
  if (transformInput !== undefined && transformInput !== null) {
    m = parseRawAffineMatrix(transformInput, context);
  } else if (context.baseMatrix !== undefined && context.baseMatrix !== null) {
    if (!safeIsArrayView(context.baseMatrix)) throw new TypeError('baseMatrix must be a 6-number array');
    let baseLen;
    try {
      baseLen = context.baseMatrix.length;
    } catch {
      throw new RangeError('baseMatrix must have 6 numbers, got unreadable length');
    }
    if (baseLen !== 6) throw new RangeError(`baseMatrix must have 6 numbers, got ${baseLen}`);
    m = readFixedNumericArray(context.baseMatrix, 6, 'baseMatrix');
  } else {
    m = [1, 0, 0, 1, 0, 0];
  }

  let ox = 0;
  let oy = 0;
  if (originRaw !== undefined && originRaw !== null) {
    if (safeIsArrayView(originRaw)) {
      let len;
      try {
        len = originRaw.length;
      } catch {
        throw new RangeError('transform-origin array must be [ox, oy]');
      }
      if (len !== 2) throw new RangeError('transform-origin array must be [ox, oy]');
      [ox, oy] = readOriginPair(originRaw, 'origin');
    } else {
      [ox, oy] = parseTransformOriginPair(String(originRaw), context);
    }
  } else if (context.transformOrigin !== undefined && context.transformOrigin !== null) {
    if (safeIsArrayView(context.transformOrigin)) {
      let len;
      try {
        len = context.transformOrigin.length;
      } catch {
        throw new RangeError('transformOrigin must be a 2-element array');
      }
      if (len !== 2) throw new RangeError('transformOrigin array must be [ox, oy]');
      [ox, oy] = readOriginPair(context.transformOrigin, 'transformOrigin');
    } else {
      [ox, oy] = parseTransformOriginPair(context.transformOrigin, context);
    }
  } else {
    const origin = originPairOrNull(context.origin, 'origin');
    if (origin) {
      ox = origin[0];
      oy = origin[1];
    } else {
      ox = context.originX !== undefined ? safeFiniteEntry(context.originX, 'originX') : 0;
      oy = context.originY !== undefined ? safeFiniteEntry(context.originY, 'originY') : 0;
    }
  }

  const layoutOrigin = originPairOrNull(context.layoutOrigin, 'layoutOrigin');
  if (layoutOrigin) {
    ox += layoutOrigin[0];
    oy += layoutOrigin[1];
  }

  const [m0, m1, m2, m3, m4, m5] = m;
  const cx = m4 + ox - m0 * ox - m2 * oy;
  const cy = m5 + oy - m1 * ox - m3 * oy;
  const clean = (v) => (Object.is(v, -0) ? 0 : v);
  return [clean(m0), clean(m1), clean(m2), clean(m3), clean(cx), clean(cy)];
}

export { computeHoleRadii, parseCornerRadiiPairs, borderRadiusFields };

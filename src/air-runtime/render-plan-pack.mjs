/**
 * AIR runtime RenderPlan packing: instance-field mapping, clip-path prepacking and the packed
 * float buffer writer. Pure functions; no host globals.
 */

import { BORDER_STYLE } from '../air-contracts/style-contract.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND, writeInstance } from '../air-contracts/instance-layout.mjs';
import { ClipShapeTableBuilder } from '../air-render/batch.mjs';
import { finiteOr, normalizeColor4 } from './style-record-v2-normalize.mjs';

import {
  BORDER_STYLE_BY_NAME,
  DEFAULT_COLOR,
  DEFAULT_UV,
  IDENTITY_MATRIX,
  NO_CLIP,
  TRANSPARENT,
  enumFrom,
  exactInt,
} from './render-plan-base.mjs';
import { normalizeTextStrokeRecord, normalizeTransformOriginRecord } from './render-plan-style.mjs';


export const INSTANCE_FLAGS = Object.freeze({
  NONE: 0,
  OUTER_SHADOW: 1,
  INSET_SHADOW: 2,
  ALPHA_FROM_R: 4,
  GRADIENT_REPEAT: 8,
  UV_FLIP_Y: 16,
  GLYPH_STROKE: 64,
  // M1420: polygon clip-path slot flag (matches air-render/shaders.mjs
  // INSTANCE_FLAGS.CLIP_PATH; aParams.z carries the clip table row slot).
  CLIP_PATH: 128,
});


// Bounded memo of parsed origin axis tokens (pure string parse, never exposed;
// keyword codes: 1=center 2=left 3=right 4=top 5=bottom, null=invalid).
const ORIGIN_AXIS_CACHE = new Map();
const ORIGIN_AXIS_CACHE_LIMIT = 256;

function parseOriginAxisToken(raw) {
  let entry = ORIGIN_AXIS_CACHE.get(raw);
  if (entry !== undefined) return entry;
  const t = raw.trim().toLowerCase();
  if (t === '') entry = null;
  else if (t === 'center') entry = 1;
  else if (t === 'left') entry = 2;
  else if (t === 'right') entry = 3;
  else if (t === 'top') entry = 4;
  else if (t === 'bottom') entry = 5;
  else {
    const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
    if (!m) entry = null;
    else {
      const v = Number(m[1]);
      entry = Number.isFinite(v) ? { v, pct: m[2] === '%' } : null;
    }
  }
  if (ORIGIN_AXIS_CACHE.size >= ORIGIN_AXIS_CACHE_LIMIT) ORIGIN_AXIS_CACHE.clear();
  ORIGIN_AXIS_CACHE.set(raw, entry);
  return entry;
}


// M712: resolve one origin axis against the item rect size, mirroring
// `air-render/batch.mjs` `originTokenPx` / `air-input` `parseOriginToken`
// (keyword/percentage/`px` strings, numbers verbatim; invalid -> null).
function resolveOriginAxisPx(tok, axis, width, height) {
  if (typeof tok === 'number') return Number.isFinite(tok) ? tok : null;
  if (typeof tok !== 'string') return null;
  const entry = parseOriginAxisToken(tok);
  if (entry === null) return null;
  const base = axis === 'x' ? width : height;
  if (typeof entry === 'object') return entry.pct ? (entry.v * base) / 100 : entry.v;
  if (entry === 1) return base * 0.5;
  if (entry === 2) return axis === 'x' ? 0 : null;
  if (entry === 3) return axis === 'x' ? base : null;
  if (entry === 4) return axis === 'x' ? null : 0;
  return axis === 'x' ? null : base;
}


// M712: resolve a normalized transform-origin token against an item rect into the shader's local
// origin slots `[originX, originY]` (CSS px relative to the rect top-left). A completely invalid
// token resolves to [0, 0] (the legacy top-left pivot).
export function resolveTransformOriginPx(origin, rect) {
  const normalized = normalizeTransformOriginRecord(origin);
  if (!normalized || !Array.isArray(rect) || rect.length < 4) return [0, 0];
  const width = Math.max(0, finiteOr(Number(rect[2]), 0));
  const height = Math.max(0, finiteOr(Number(rect[3]), 0));
  const ox = resolveOriginAxisPx(normalized.x, 'x', width, height);
  const oy = resolveOriginAxisPx(normalized.y, 'y', width, height);
  return [
    cleanZeroOr0(ox === null ? 0 : ox),
    cleanZeroOr0(oy === null ? 0 : oy),
  ];
}


function cleanZeroOr0(v) {
  return v === 0 ? 0 : v;
}


// `finiteOr(Number(value), fallback)` without the Number() call for numbers.
function numOr(value, fallback) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}


// Frozen contract constants hoisted out of the per-item loops.
const RENDER_KIND_BOX = RENDER_KIND.BOX;
const RENDER_KIND_GLYPH = RENDER_KIND.GLYPH;
const BORDER_STYLE_DASHED = BORDER_STYLE.DASHED;
const BORDER_STYLE_DOTTED = BORDER_STYLE.DOTTED;
const FLAG_OUTER_SHADOW = INSTANCE_FLAGS.OUTER_SHADOW;
const FLAG_INSET_SHADOW = INSTANCE_FLAGS.INSET_SHADOW;
const FLAG_GLYPH_STROKE = INSTANCE_FLAGS.GLYPH_STROKE;
const FLAG_CLIP_PATH = INSTANCE_FLAGS.CLIP_PATH;
const IDENTITY_M0 = IDENTITY_MATRIX[0];
const IDENTITY_M1 = IDENTITY_MATRIX[1];
const IDENTITY_M2 = IDENTITY_MATRIX[2];
const IDENTITY_M3 = IDENTITY_MATRIX[3];
const IDENTITY_M4 = IDENTITY_MATRIX[4];
const IDENTITY_M5 = IDENTITY_MATRIX[5];


const FROZEN_ZERO4 = Object.freeze([0, 0, 0, 0]);
const HAS_OWN = Object.prototype.hasOwnProperty;
const PARENT_INDEX_RE = /^-?\d+$/;


// Reusable scratch slots for the allocation-free pack path (single-threaded JS;
// every value is copied out before the next item is processed).
const COLOR_SCRATCH = new Float64Array(4);
const STROKE_SCRATCH = new Float64Array(4);
let PACK_ORIGIN_X = 0;
let PACK_ORIGIN_Y = 0;


// Mirrors `normalizeColor4(raw, null)` (style-record-v2-normalize.mjs) without
// allocating the RGBA array: clamped components are stored into out[0..3].
function readColor4(raw, out) {
  if (raw === null || raw === undefined) return false;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 3) return false;
    const r = Number(raw[0]);
    const g = Number(raw[1]);
    const b = Number(raw[2]);
    const a = raw.length >= 4 ? Number(raw[3]) : 1;
    if (!(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a))) return false;
    out[0] = r <= 0 ? 0 : (r >= 1 ? 1 : r);
    out[1] = g <= 0 ? 0 : (g >= 1 ? 1 : g);
    out[2] = b <= 0 ? 0 : (b >= 1 ? 1 : b);
    out[3] = a <= 0 ? 0 : (a >= 1 ? 1 : a);
    return true;
  }
  if (typeof raw === 'object') {
    const r = raw.r !== undefined ? raw.r : raw.R;
    const g = raw.g !== undefined ? raw.g : raw.G;
    const b = raw.b !== undefined ? raw.b : raw.B;
    const a = raw.a !== undefined ? raw.a
      : (raw.A !== undefined ? raw.A : (raw.alpha !== undefined ? raw.alpha : 1));
    if (!(typeof r === 'number' && Number.isFinite(r)
      && typeof g === 'number' && Number.isFinite(g)
      && typeof b === 'number' && Number.isFinite(b)
      && typeof a === 'number' && Number.isFinite(a))) return false;
    out[0] = r <= 0 ? 0 : (r >= 1 ? 1 : r);
    out[1] = g <= 0 ? 0 : (g >= 1 ? 1 : g);
    out[2] = b <= 0 ? 0 : (b >= 1 ? 1 : b);
    out[3] = a <= 0 ? 0 : (a >= 1 ? 1 : a);
    return true;
  }
  return false;
}


// Mirrors normalizeTextStrokeRecord without allocating: returns the positive
// stroke width and stores the clamped stroke color in STROKE_SCRATCH, or 0 when
// the stroke is absent/invalid/transparent (never throws on hostile getters).
function readTextStrokeWidth(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ArrayBuffer.isView(raw)) return 0;
  let width = 0;
  try {
    width = Number(raw.width !== undefined ? raw.width : raw.widthPx);
  } catch (_strokeWidthError) {
    return 0;
  }
  if (!Number.isFinite(width) || width <= 0) return 0;
  let ok = false;
  try {
    ok = readColor4(raw.color !== undefined ? raw.color : raw.strokeColor, STROKE_SCRATCH);
  } catch (_strokeColorError) {
    return 0;
  }
  if (!ok || STROKE_SCRATCH[3] <= 0) return 0;
  return width;
}


// Bounded memo of parsed origin tokens (pure parse; values are copied into the
// scalar result slots before returning so entries are never exposed).
const ORIGIN_TOKEN_CACHE = new Map();
const ORIGIN_TOKEN_CACHE_LIMIT = 256;


// Exact JS `\s` (WhiteSpace + LineTerminator) plus `,`, matching baseline
// `raw.trim().split(/[\s,]+/)` char for char (including U+00A0, U+1680,
// U+2000..U+200A, U+2028/9, U+202F, U+205F, U+3000, U+FEFF, \v and \f).
function isOriginSeparatorCode(c) {
  if (c === 32 || c === 44) return true;
  if (c >= 9 && c <= 13) return true;
  if (c < 0xA0) return false;
  return c === 0xA0 || c === 0x1680
    || (c >= 0x2000 && c <= 0x200A)
    || c === 0x2028 || c === 0x2029
    || c === 0x202F || c === 0x205F
    || c === 0x3000 || c === 0xFEFF;
}


function parseOriginStringTokens(origin) {
  let cached = ORIGIN_TOKEN_CACHE.get(origin);
  if (cached !== undefined) return cached;
  let count = 0;
  let t0 = '';
  let t1 = '';
  let len = origin.length;
  let i = 0;
  while (i < len) {
    while (i < len && isOriginSeparatorCode(origin.charCodeAt(i))) i += 1;
    if (i >= len) break;
    const start = i;
    while (i < len && !isOriginSeparatorCode(origin.charCodeAt(i))) i += 1;
    count += 1;
    if (count === 1) t0 = origin.slice(start, i);
    else if (count === 2) t1 = origin.slice(start, i);
    else if (count > 3) break;
  }
  if (count === 0 || count > 3) cached = null;
  else if (count === 1) {
    const l0 = t0.toLowerCase();
    cached = (l0 === 'top' || l0 === 'bottom') ? ['50%', t0] : [t0, '50%'];
  } else {
    const l0 = t0.toLowerCase();
    const l1 = t1.toLowerCase();
    const y0 = l0 === 'top' || l0 === 'bottom';
    const y1 = l1 === 'top' || l1 === 'bottom';
    if (y0 && !y1) cached = [t1, t0];
    else if ((l1 === 'left' || l1 === 'right') && !(l0 === 'left' || l0 === 'right')) cached = [t1, t0];
    else cached = [t0, t1];
  }
  if (ORIGIN_TOKEN_CACHE.size >= ORIGIN_TOKEN_CACHE_LIMIT) ORIGIN_TOKEN_CACHE.clear();
  ORIGIN_TOKEN_CACHE.set(origin, cached);
  return cached;
}


// Mirrors resolveTransformOriginPx for the direct writer, re-implementing
// normalizeTransformOriginRecord without allocating tokens/maps/objects and
// storing [ox, oy] in PACK_ORIGIN_X / PACK_ORIGIN_Y.
function resolveOriginPair(origin, width, height) {
  let nx;
  let ny;
  if (typeof origin === 'string') {
    const tokens = parseOriginStringTokens(origin);
    if (tokens === null) {
      PACK_ORIGIN_X = 0;
      PACK_ORIGIN_Y = 0;
      return;
    }
    nx = tokens[0];
    ny = tokens[1];
  } else {
    if (!origin || typeof origin !== 'object') {
      PACK_ORIGIN_X = 0;
      PACK_ORIGIN_Y = 0;
      return;
    }
    let x;
    let y;
    let z;
    try {
      if (Array.isArray(origin) || ArrayBuffer.isView(origin)) {
        if (origin.length === 0) {
          PACK_ORIGIN_X = 0;
          PACK_ORIGIN_Y = 0;
          return;
        }
        x = origin[0];
        y = origin.length > 1 ? origin[1] : undefined;
        if (x === undefined && y === undefined) {
          PACK_ORIGIN_X = 0;
          PACK_ORIGIN_Y = 0;
          return;
        }
        if (typeof x !== 'number' && typeof x !== 'string') {
          PACK_ORIGIN_X = 0;
          PACK_ORIGIN_Y = 0;
          return;
        }
        if (y !== undefined && typeof y !== 'number' && typeof y !== 'string') {
          PACK_ORIGIN_X = 0;
          PACK_ORIGIN_Y = 0;
          return;
        }
        nx = x;
        ny = y === undefined ? '50%' : y;
      } else {
        x = origin.x;
        y = origin.y;
        z = origin.z;
        if (x === undefined && y === undefined && z === undefined) {
          PACK_ORIGIN_X = 0;
          PACK_ORIGIN_Y = 0;
          return;
        }
        if (x !== undefined && typeof x !== 'number' && typeof x !== 'string') {
          PACK_ORIGIN_X = 0;
          PACK_ORIGIN_Y = 0;
          return;
        }
        if (y !== undefined && typeof y !== 'number' && typeof y !== 'string') {
          PACK_ORIGIN_X = 0;
          PACK_ORIGIN_Y = 0;
          return;
        }
        if (z !== undefined && z !== null && typeof z !== 'string') {
          PACK_ORIGIN_X = 0;
          PACK_ORIGIN_Y = 0;
          return;
        }
        nx = x === undefined ? '50%' : x;
        ny = y === undefined ? '50%' : y;
      }
    } catch (_originError) {
      PACK_ORIGIN_X = 0;
      PACK_ORIGIN_Y = 0;
      return;
    }
  }
  const w = width > 0 ? width : 0;
  const h = height > 0 ? height : 0;
  const ox = resolveOriginAxisPx(nx, 'x', w, h);
  const oy = resolveOriginAxisPx(ny, 'y', w, h);
  PACK_ORIGIN_X = ox === null || ox === 0 ? 0 : ox;
  PACK_ORIGIN_Y = oy === null || oy === 0 ? 0 : oy;
}

/**
 * Default quads returned for absent item fields are shared frozen constants (`FROZEN_ZERO4`,
 * `DEFAULT_COLOR`, `TRANSPARENT`, `NO_CLIP`, `DEFAULT_UV`): `writeInstance` only reads fields,
 * while `aParams` and the matrix slots stay freshly allocated (`packRenderPlan` stamps clip slots
 * into `aParams`). Pure: map one RenderPlan item into named contract instance fields (`aPosSize`
 * ... `aUVRect`). `item.extra` / `item.flags` / `item.uvRect` already carry the shader slot values
 * (see module header).
 */
export function renderPlanItemToInstanceFields(item) {
  if (!item || typeof item !== 'object') throw new TypeError('renderPlanItemToInstanceFields: item is required');
  const rawRect = item.rect;
  const hasRect = Array.isArray(rawRect) && rawRect.length >= 4;
  const values = hasRect
    ? [
      numOr(rawRect[0], 0),
      numOr(rawRect[1], 0),
      numOr(rawRect[2], 0),
      numOr(rawRect[3], 0),
    ]
    : FROZEN_ZERO4;
  let m0 = IDENTITY_MATRIX[0];
  let m1 = IDENTITY_MATRIX[1];
  let m2 = IDENTITY_MATRIX[2];
  let m3 = IDENTITY_MATRIX[3];
  let m4 = IDENTITY_MATRIX[4];
  let m5 = IDENTITY_MATRIX[5];
  const rawMatrix = item.matrix;
  if (Array.isArray(rawMatrix) && rawMatrix.length === 6) {
    m0 = numOr(rawMatrix[0], 0);
    m1 = numOr(rawMatrix[1], 0);
    m2 = numOr(rawMatrix[2], 0);
    m3 = numOr(rawMatrix[3], 0);
    m4 = numOr(rawMatrix[4], 0);
    m5 = numOr(rawMatrix[5], 0);
  }
  const rawRadius = item.radius;
  const hasRadius = Array.isArray(rawRadius) && rawRadius.length >= 4;
  const radius = hasRadius
    ? [
      Math.max(0, numOr(rawRadius[0], 0)),
      Math.max(0, numOr(rawRadius[1], 0)),
      Math.max(0, numOr(rawRadius[2], 0)),
      Math.max(0, numOr(rawRadius[3], 0)),
    ]
    : FROZEN_ZERO4;
  // M1492: vertical ellipse radii travel in item.radiusY; absent means circle
  // (ry mirrors rx), keeping legacy items unchanged.
  const rawRadiusY = item.radiusY;
  const radiusY = Array.isArray(rawRadiusY) && rawRadiusY.length >= 4
    ? [
      Math.max(0, numOr(rawRadiusY[0], 0)),
      Math.max(0, numOr(rawRadiusY[1], 0)),
      Math.max(0, numOr(rawRadiusY[2], 0)),
      Math.max(0, numOr(rawRadiusY[3], 0)),
    ]
    : (hasRadius ? [radius[0], radius[1], radius[2], radius[3]] : FROZEN_ZERO4);
  const color = item.color === null || item.color === undefined
    ? DEFAULT_COLOR
    : normalizeColor4(item.color, DEFAULT_COLOR);
  const borderColor = item.borderColor === null || item.borderColor === undefined
    ? TRANSPARENT
    : normalizeColor4(item.borderColor, TRANSPARENT);
  const rawExtra = item.extra;
  const extra = Array.isArray(rawExtra) && rawExtra.length >= 4
    ? [
      numOr(rawExtra[0], 0),
      numOr(rawExtra[1], 0),
      numOr(rawExtra[2], 0),
      numOr(rawExtra[3], 0),
    ]
    : FROZEN_ZERO4;
  const rawClip = item.clipRect;
  const clip = Array.isArray(rawClip) && rawClip.length >= 4
    ? [
      numOr(rawClip[0], 0),
      numOr(rawClip[1], 0),
      numOr(rawClip[2], 0),
      numOr(rawClip[3], 0),
    ]
    : NO_CLIP;
  const uvSource = item.glyphUvs || item.uvRect || DEFAULT_UV;
  const uv = uvSource === DEFAULT_UV
    ? DEFAULT_UV
    : (Array.isArray(uvSource) && uvSource.length >= 4
      ? [
        numOr(uvSource[0], 0),
        numOr(uvSource[1], 0),
        numOr(uvSource[2], 1),
        numOr(uvSource[3], 1),
      ]
      : DEFAULT_UV);
  const kind = numOr(item.kind, RENDER_KIND.BOX);
  const texPage = exactInt(item.texOrAtlasPage !== undefined ? item.texOrAtlasPage : (typeof item.textureRef === 'number' ? item.textureRef : 0), 0);
  const aux = exactInt(item.auxHandle !== undefined ? item.auxHandle : -1, -1);
  let flags = exactInt(item.flags, 0);
  // Shadow items carry `extra = [blur, spread, offsetX, offsetY]`; their
  // extra[1] is spread, not a border pattern, so it must never be read as
  // BORDER_STYLE.DASHED/DOTTED by the BOX border-slot branches below.
  const shadowItem = item.role === 'shadow'
    || (flags & (FLAG_OUTER_SHADOW | FLAG_INSET_SHADOW)) !== 0;
  const isBox = kind === RENDER_KIND_BOX || kind === 0;
  let packedExtra = extra;
  let packedBorderColor = borderColor;
  // M1391: BOX border pattern lives in aExtra[EXTRA_SLOTS.borderPattern] = aExtra[1], read by
  // MAIN_FRAGMENT_SHADER as vExtra.y (int(vExtra.y + 0.5) = borderPattern). Emitted dashed/
  // dotted border items carry the explicit `aExtra` quad; manually built items with only
  // `borderStyle` derive the same slot so the two paths never drift.
  if (isBox) {
    const rawAExtra = item.aExtra;
    if (Array.isArray(rawAExtra) && rawAExtra.length >= 4) {
      packedExtra = [
        numOr(rawAExtra[0], 0),
        numOr(rawAExtra[1], 0),
        numOr(rawAExtra[2], 0),
        numOr(rawAExtra[3], 0),
      ];
    } else if (!shadowItem) {
      const pattern = enumFrom(item.borderStyle, BORDER_STYLE_BY_NAME, 0);
      if (pattern === BORDER_STYLE_DASHED || pattern === BORDER_STYLE_DOTTED) {
        packedExtra = [extra[0], pattern, extra[2], extra[3]];
      }
    }
  }
  // M1391 rework: dashed/dotted BOX items pack their per-side widths into the
  // idle aUVRect slot (GLSL vUVRect; see emitItem). Manually built items with
  // `borderWidths` derive the same encoding; uniform dashed packs the
  // all-zero sentinel so the shader's all-equal check stays on the uniform
  // path. Solid BOX UVs are untouched (byte-identical).
  let packedUV = uv;
  if (!shadowItem && isBox) {
    const packedPattern = Math.round(finiteOr(packedExtra[1], 0));
    if (packedPattern === BORDER_STYLE_DASHED || packedPattern === BORDER_STYLE_DOTTED) {
      const rawBorderWidths = item.borderWidths;
      if (Array.isArray(rawBorderWidths) && rawBorderWidths.length >= 4) {
        const w0 = Math.max(0, numOr(rawBorderWidths[0], 0));
        const w1 = Math.max(0, numOr(rawBorderWidths[1], 0));
        const w2 = Math.max(0, numOr(rawBorderWidths[2], 0));
        const w3 = Math.max(0, numOr(rawBorderWidths[3], 0));
        packedUV = (w0 === w1 && w1 === w2 && w2 === w3)
          ? [0, 0, 0, 0]
          : [w0, w1, w2, w3];
      } else if (!Array.isArray(item.uvRect)) {
        packedUV = [0, 0, 0, 0];
      }
    }
  }
  // M625: GLYPH text-stroke encodes exactly like air-render batch.mjs (flag bit 6,
  // aExtra [width, sdfRadiusPx=1.5, 0, 0], stroke color in aBorderColor). Items without
  // a valid stroke keep their historical flags/extra/borderColor byte-identically.
  if (kind === RENDER_KIND_GLYPH) {
    const stroke = normalizeTextStrokeRecord(item.textStroke);
    if (stroke) {
      flags |= FLAG_GLYPH_STROKE;
      packedExtra = [stroke.width, 1.5, 0, 0];
      packedBorderColor = stroke.color;
    }
  }
  // M712: a carried transform-origin token resolves against the item rect into the shader's local
  // origin slots (like `createInstanceFields` in air-render/batch.mjs), so a baked skew/rotate
  // pivots about the origin (CSS default center) instead of the top-left. Absent/invalid origins
  // keep the historical `[0, 0]` slots byte-identically, and explicit `[ox, oy]` / `originX` /
  // `originY` fields on the item win over the token when present.
  let originX = 0;
  let originY = 0;
  if (item.transformOrigin !== undefined && item.transformOrigin !== null) {
    const resolved = resolveTransformOriginPx(item.transformOrigin, values);
    originX = resolved[0];
    originY = resolved[1];
  } else if (item.origin !== undefined && item.origin !== null) {
    const resolved = resolveTransformOriginPx(item.origin, values);
    originX = resolved[0];
    originY = resolved[1];
  }
  if (Array.isArray(item.originPx) && item.originPx.length >= 2) {
    originX = numOr(item.originPx[0], 0);
    originY = numOr(item.originPx[1], 0);
  } else if (item.originX !== undefined || item.originY !== undefined) {
    originX = numOr(item.originX, 0);
    originY = numOr(item.originY, 0);
  }
  return {
    aPosSize: values,
    aMatLoc1: [m0, m1, m2, m3],
    aMatLoc2: [m4, m5, originX, originY],
    aRadius: radius,
    aRadiusY: radiusY,
    aColor: color,
    aParams: [kind, Math.max(0, texPage), aux, flags],
    aExtra: packedExtra,
    aBorderColor: packedBorderColor,
    aClipRect: clip,
    aUVRect: packedUV,
  };
}


// Allocation-free twin of renderPlanItemToInstanceFields + writeInstance (+ the
// packRenderPlan clip stamping): computes the same values in the same order and
// writes the 44 instance floats straight into the packed Float32Array without
// per-item field objects/arrays. Scratch colors/origins are copied out before
// the next item runs, and `|| 0` matches writeInstance's `(v || 0)` (-0/NaN).
function nonneg(v) {
  const n = numOr(v, 0);
  return n > 0 ? n : 0;
}


function writeRenderPlanItemInstance(target, base, item, clipped, clipShape, clipSlot, ensureClipBuilder) {
  if (!item || typeof item !== 'object') throw new TypeError('renderPlanItemToInstanceFields: item is required');
  const rawRect = item.rect;
  let r0 = 0;
  let r1 = 0;
  let r2 = 0;
  let r3 = 0;
  if (Array.isArray(rawRect) && rawRect.length >= 4) {
    r0 = numOr(rawRect[0], 0);
    r1 = numOr(rawRect[1], 0);
    r2 = numOr(rawRect[2], 0);
    r3 = numOr(rawRect[3], 0);
  }
  let m0 = IDENTITY_M0;
  let m1 = IDENTITY_M1;
  let m2 = IDENTITY_M2;
  let m3 = IDENTITY_M3;
  let m4 = IDENTITY_M4;
  let m5 = IDENTITY_M5;
  const rawMatrix = item.matrix;
  if (Array.isArray(rawMatrix) && rawMatrix.length === 6) {
    m0 = numOr(rawMatrix[0], 0);
    m1 = numOr(rawMatrix[1], 0);
    m2 = numOr(rawMatrix[2], 0);
    m3 = numOr(rawMatrix[3], 0);
    m4 = numOr(rawMatrix[4], 0);
    m5 = numOr(rawMatrix[5], 0);
  }
  const rawRadius = item.radius;
  const hasRadius = Array.isArray(rawRadius) && rawRadius.length >= 4;
  let rx0 = 0;
  let rx1 = 0;
  let rx2 = 0;
  let rx3 = 0;
  if (hasRadius) {
    rx0 = nonneg(rawRadius[0]);
    rx1 = nonneg(rawRadius[1]);
    rx2 = nonneg(rawRadius[2]);
    rx3 = nonneg(rawRadius[3]);
  }
  let ry0 = 0;
  let ry1 = 0;
  let ry2 = 0;
  let ry3 = 0;
  const rawRadiusY = item.radiusY;
  if (Array.isArray(rawRadiusY) && rawRadiusY.length >= 4) {
    ry0 = nonneg(rawRadiusY[0]);
    ry1 = nonneg(rawRadiusY[1]);
    ry2 = nonneg(rawRadiusY[2]);
    ry3 = nonneg(rawRadiusY[3]);
  } else if (hasRadius) {
    ry0 = rx0;
    ry1 = rx1;
    ry2 = rx2;
    ry3 = rx3;
  }
  let fc0 = 0;
  let fc1 = 0;
  let fc2 = 0;
  let fc3 = 1;
  const rawColor = item.color;
  if (rawColor !== null && rawColor !== undefined && readColor4(rawColor, COLOR_SCRATCH)) {
    fc0 = COLOR_SCRATCH[0];
    fc1 = COLOR_SCRATCH[1];
    fc2 = COLOR_SCRATCH[2];
    fc3 = COLOR_SCRATCH[3];
  }
  let bc0 = 0;
  let bc1 = 0;
  let bc2 = 0;
  let bc3 = 0;
  const rawBorderColor = item.borderColor;
  if (rawBorderColor !== null && rawBorderColor !== undefined && readColor4(rawBorderColor, COLOR_SCRATCH)) {
    bc0 = COLOR_SCRATCH[0];
    bc1 = COLOR_SCRATCH[1];
    bc2 = COLOR_SCRATCH[2];
    bc3 = COLOR_SCRATCH[3];
  }
  const rawExtra = item.extra;
  let e0 = 0;
  let e1 = 0;
  let e2 = 0;
  let e3 = 0;
  if (Array.isArray(rawExtra) && rawExtra.length >= 4) {
    e0 = numOr(rawExtra[0], 0);
    e1 = numOr(rawExtra[1], 0);
    e2 = numOr(rawExtra[2], 0);
    e3 = numOr(rawExtra[3], 0);
  }
  const rawClip = item.clipRect;
  let c0 = 0;
  let c1 = 0;
  let c2 = -1;
  let c3 = 0;
  if (Array.isArray(rawClip) && rawClip.length >= 4) {
    c0 = numOr(rawClip[0], 0);
    c1 = numOr(rawClip[1], 0);
    c2 = numOr(rawClip[2], 0);
    c3 = numOr(rawClip[3], 0);
  }
  const rawGlyphUvs = item.glyphUvs;
  const rawUvRect = item.uvRect;
  const uvSource = rawGlyphUvs || rawUvRect || DEFAULT_UV;
  let u0 = 0;
  let u1 = 0;
  let u2 = 1;
  let u3 = 1;
  if (Array.isArray(uvSource) && uvSource.length >= 4) {
    u0 = numOr(uvSource[0], 0);
    u1 = numOr(uvSource[1], 0);
    u2 = numOr(uvSource[2], 1);
    u3 = numOr(uvSource[3], 1);
  }
  const kind = numOr(item.kind, RENDER_KIND_BOX);
  const rawTexPage = item.texOrAtlasPage;
  const rawTextureRef = item.textureRef;
  const texPage = exactInt(rawTexPage !== undefined ? rawTexPage : (typeof rawTextureRef === 'number' ? rawTextureRef : 0), 0);
  const rawAux = item.auxHandle;
  const aux = exactInt(rawAux !== undefined ? rawAux : -1, -1);
  let flags = exactInt(item.flags, 0);
  const shadowItem = item.role === 'shadow'
    || (flags & (FLAG_OUTER_SHADOW | FLAG_INSET_SHADOW)) !== 0;
  let pe0 = e0;
  let pe1 = e1;
  let pe2 = e2;
  let pe3 = e3;
  const isBox = kind === RENDER_KIND_BOX || kind === 0;
  if (isBox) {
    const rawAExtra = item.aExtra;
    if (Array.isArray(rawAExtra) && rawAExtra.length >= 4) {
      pe0 = numOr(rawAExtra[0], 0);
      pe1 = numOr(rawAExtra[1], 0);
      pe2 = numOr(rawAExtra[2], 0);
      pe3 = numOr(rawAExtra[3], 0);
    } else if (!shadowItem) {
      const pattern = enumFrom(item.borderStyle, BORDER_STYLE_BY_NAME, 0);
      if (pattern === BORDER_STYLE_DASHED || pattern === BORDER_STYLE_DOTTED) {
        pe1 = pattern;
      }
    }
  }
  if (!shadowItem && isBox) {
    const packedPattern = Math.round(pe1);
    if (packedPattern === BORDER_STYLE_DASHED || packedPattern === BORDER_STYLE_DOTTED) {
      const rawBorderWidths = item.borderWidths;
      if (Array.isArray(rawBorderWidths) && rawBorderWidths.length >= 4) {
        const w0 = nonneg(rawBorderWidths[0]);
        const w1 = nonneg(rawBorderWidths[1]);
        const w2 = nonneg(rawBorderWidths[2]);
        const w3 = nonneg(rawBorderWidths[3]);
        if (w0 === w1 && w1 === w2 && w2 === w3) {
          u0 = 0;
          u1 = 0;
          u2 = 0;
          u3 = 0;
        } else {
          u0 = w0;
          u1 = w1;
          u2 = w2;
          u3 = w3;
        }
      } else if (!Array.isArray(rawUvRect)) {
        u0 = 0;
        u1 = 0;
        u2 = 0;
        u3 = 0;
      }
    }
  }
  if (kind === RENDER_KIND_GLYPH) {
    const strokeWidth = readTextStrokeWidth(item.textStroke);
    if (strokeWidth !== 0) {
      flags |= FLAG_GLYPH_STROKE;
      pe0 = strokeWidth;
      pe1 = 1.5;
      pe2 = 0;
      pe3 = 0;
      bc0 = STROKE_SCRATCH[0];
      bc1 = STROKE_SCRATCH[1];
      bc2 = STROKE_SCRATCH[2];
      bc3 = STROKE_SCRATCH[3];
    }
  }
  let originX = 0;
  let originY = 0;
  const rawOrigin = item.transformOrigin;
  if (rawOrigin !== undefined && rawOrigin !== null) {
    resolveOriginPair(rawOrigin, r2, r3);
    originX = PACK_ORIGIN_X;
    originY = PACK_ORIGIN_Y;
  } else {
    const rawOriginToken = item.origin;
    if (rawOriginToken !== undefined && rawOriginToken !== null) {
      resolveOriginPair(rawOriginToken, r2, r3);
      originX = PACK_ORIGIN_X;
      originY = PACK_ORIGIN_Y;
    }
  }
  const rawOriginPx = item.originPx;
  if (Array.isArray(rawOriginPx) && rawOriginPx.length >= 2) {
    originX = numOr(rawOriginPx[0], 0);
    originY = numOr(rawOriginPx[1], 0);
  } else if (item.originX !== undefined || item.originY !== undefined) {
    originX = numOr(item.originX, 0);
    originY = numOr(item.originY, 0);
  }
  let p2 = aux;
  let p3 = flags;
  if (clipped) {
    if (clipShape !== null && clipShape !== undefined) {
      const slot = ensureClipBuilder().addShape(clipShape);
      if (slot >= 0) {
        p2 = slot;
        p3 = Math.round(p3) | FLAG_CLIP_PATH;
      } else {
        p3 = Math.round(p3) & ~FLAG_CLIP_PATH;
        p2 = -1;
      }
    } else if (clipSlot !== null) {
      p2 = clipSlot;
      p3 = Math.round(p3) | FLAG_CLIP_PATH;
    }
  }
  target[base] = r0 || 0;
  target[base + 1] = r1 || 0;
  target[base + 2] = r2 || 0;
  target[base + 3] = r3 || 0;
  target[base + 4] = m0 || 0;
  target[base + 5] = m1 || 0;
  target[base + 6] = m2 || 0;
  target[base + 7] = m3 || 0;
  target[base + 8] = m4 || 0;
  target[base + 9] = m5 || 0;
  target[base + 10] = originX || 0;
  target[base + 11] = originY || 0;
  target[base + 12] = rx0 || 0;
  target[base + 13] = rx1 || 0;
  target[base + 14] = rx2 || 0;
  target[base + 15] = rx3 || 0;
  target[base + 16] = fc0 || 0;
  target[base + 17] = fc1 || 0;
  target[base + 18] = fc2 || 0;
  target[base + 19] = fc3 || 0;
  target[base + 20] = kind || 0;
  target[base + 21] = (texPage > 0 ? texPage : 0) || 0;
  target[base + 22] = p2 || 0;
  target[base + 23] = p3 || 0;
  target[base + 24] = pe0 || 0;
  target[base + 25] = pe1 || 0;
  target[base + 26] = pe2 || 0;
  target[base + 27] = pe3 || 0;
  target[base + 28] = bc0 || 0;
  target[base + 29] = bc1 || 0;
  target[base + 30] = bc2 || 0;
  target[base + 31] = bc3 || 0;
  target[base + 32] = c0 || 0;
  target[base + 33] = c1 || 0;
  target[base + 34] = c2 || 0;
  target[base + 35] = c3 || 0;
  target[base + 36] = u0 || 0;
  target[base + 37] = u1 || 0;
  target[base + 38] = u2 || 0;
  target[base + 39] = u3 || 0;
  target[base + 40] = ry0 || 0;
  target[base + 41] = ry1 || 0;
  target[base + 42] = ry2 || 0;
  target[base + 43] = ry3 || 0;
}


// M1420: prepacked clip-path resolution. packRenderPlan output is consumed
// directly by the renderer whenever its legacy-repack gate is skipped (for
// example runtime cumulative backdrop-segment views, where the packed prefix
// count differs from the full draw-view item count), so the packer itself
// interns concrete clip shapes into the clip data-texture table, stamps
// CLIP_PATH + the row slot in aParams[2..3], and returns the table descriptor
// as `clipTable`. Resolution mirrors renderer.mjs M788 R2 / M1415: an item's
// own resolvedClipPath wins, an explicit clipSlot/clipHandle is caller-owned,
// plain descendants inherit through the plan tree ancestry maps
// (nodeParentIds / nodeClipShapes) when published, else the paint-order /
// bbox containment fallback. Clip-free plans (no resolved shapes, no clip
// slots, no ancestry shapes) skip this pass and keep their exact prior result
// shape and byte-identical packed buffer.
//
// M1420 P2-1: the shared builder context rides the caller's options object as
// an enumerable own Symbol property so host `target` packOptions spreads
// (`{ ...basePackOptions, target: scratch }`, runtime.mjs full/draw/segment
// packs) copy the same context reference and keep slot numbering stable across
// every segment of one frame. The Symbol is enumerable so object spread copies
// it; options objects that cannot be mutated (Object.freeze / sealed / hostile
// hosts) fall back to a WeakMap keyed by a plan-carried ancestry object
// (`nodeClipShapes` / `nodeParentIds`, shared by identity across segment and
// draw views) and then by the options object identity — never throwing.
const PACK_CLIP_CTX_SYMBOL = Symbol('airRuntime.clipPackContext');

const sharedPackClipBuilders = new WeakMap();


function packClipContextOf(clipOptions) {
  if (!clipOptions || typeof clipOptions !== 'object') return null;
  try {
    if (!Object.prototype.hasOwnProperty.call(clipOptions, PACK_CLIP_CTX_SYMBOL)) return null;
    const ctx = clipOptions[PACK_CLIP_CTX_SYMBOL];
    if (ctx && typeof ctx === 'object'
      && ctx.builder && typeof ctx.builder.addShape === 'function'
      && typeof ctx.builder.build === 'function') {
      return ctx;
    }
  } catch (_packClipCtxReadError) { /* hostile options: treat as absent */ }
  return null;
}


function attachPackClipContext(clipOptions, builder) {
  if (!clipOptions || typeof clipOptions !== 'object') return;
  try {
    clipOptions[PACK_CLIP_CTX_SYMBOL] = { builder };
  } catch (_packClipCtxWriteError) { /* frozen/sealed/hostile options: WeakMap fallback */ }
}


function packClipItemPick(item, key) {
  if (!item || typeof item !== 'object') return undefined;
  try {
    if (Object.prototype.hasOwnProperty.call(item, key) && item[key] !== undefined) return item[key];
    const inner = item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields) ? item.fields : null;
    if (inner && Object.prototype.hasOwnProperty.call(inner, key) && inner[key] !== undefined) return inner[key];
  } catch (_packClipPickError) { /* hostile getter: treat as absent */ }
  return undefined;
}


function packClipItemInfo(item, out) {
  const info = out || { shape: null, hasSignal: false, hasSlot: false, slot: null };
  info.shape = null;
  info.hasSignal = false;
  info.hasSlot = false;
  info.slot = null;
  if (!item || typeof item !== 'object') return info;
  try {
    const shape = packClipItemPick(item, 'resolvedClipPath');
    if (shape !== undefined && shape !== null) {
      info.shape = shape;
      info.hasSignal = true;
    }
    const symbolic = packClipItemPick(item, 'clipPath');
    if (symbolic !== undefined && symbolic !== null) info.hasSignal = true;
    let slotRaw = packClipItemPick(item, 'clipSlot');
    if (slotRaw === undefined) slotRaw = packClipItemPick(item, 'clipHandle');
    if (typeof slotRaw === 'number' && Number.isFinite(slotRaw) && Math.round(slotRaw) >= 0) {
      info.slot = Math.round(slotRaw);
      info.hasSlot = true;
    }
  } catch (_packClipInfoError) { /* hostile item: keep no-signal */ }
  return info;
}


function packClipItemNodeId(item) {
  const raw = packClipItemPick(item, 'nodeId');
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return -1;
}


function packClipLookup(map, key) {
  if (map === null || map === undefined) return undefined;
  try {
    if (typeof map.get === 'function') return map.get(key);
    if (typeof map !== 'object') return undefined;
    if (HAS_OWN.call(map, key)) return map[key];
    const asString = String(key);
    if (HAS_OWN.call(map, asString)) return map[asString];
    if (typeof key === 'string') {
      const asNumber = Number(key);
      if (Number.isInteger(asNumber) && HAS_OWN.call(map, asNumber)) return map[asNumber];
    }
  } catch (_packClipLookupError) { /* hostile map: treat as absent */ }
  return undefined;
}


function packClipAncestryOf(plan) {
  if (!plan || typeof plan !== 'object' || ArrayBuffer.isView(plan) || Array.isArray(plan)) return null;
  try {
    const rawParents = plan.nodeParentIds;
    const rawShapes = plan.nodeClipShapes;
    const parents = rawParents !== undefined && rawParents !== null ? rawParents : null;
    const shapes = rawShapes !== undefined && rawShapes !== null ? rawShapes : null;
    if (parents === null && shapes === null) return null;
    return { nodeParentIds: parents, nodeClipShapes: shapes };
  } catch (_packClipAncestryError) {
    return null;
  }
}


function packClipAncestryHasShapes(ancestry) {
  if (!ancestry || ancestry.nodeClipShapes === null || ancestry.nodeClipShapes === undefined) return false;
  try {
    const shapes = ancestry.nodeClipShapes;
    if (typeof shapes.get === 'function' && typeof shapes.size === 'number') return shapes.size > 0;
    return Object.keys(shapes).length > 0;
  } catch (_packClipShapesError) {
    return false;
  }
}


function packClipTreeShapeFinish(memo, path, tailValue, tailCost, isMemoHit) {
  const len = path.length;
  const baseOffset = isMemoHit ? len : len - 1;
  const result = (len > 0 && baseOffset + tailCost > 2048) ? null : tailValue;
  for (let k = 0; k < len; k += 1) {
    const cost = (baseOffset - k) + tailCost;
    if (cost <= 1024) memo.set(path[k], { value: tailValue, cost });
  }
  path.length = 0;
  return result;
}


// Per-call memo on the local `ancestry` wrapper (discarded when packRenderPlan returns;
// never exposed in the result). Each cached entry stores the exact baseline iteration
// count `cost <= 1024` of reaching its terminal (shape or clean null). Backfilled
// prefixes only enter the memo when their exact total cost stays <= 1024, and a node
// returns the terminal value iff its exact total cost to reach it is <= 2048.
function packClipTreeShape(nodeId, ancestry) {
  if (!ancestry || typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId < 0) return null;
  const nodeClipShapes = ancestry.nodeClipShapes;
  const nodeParentIds = ancestry.nodeParentIds;
  let memo = ancestry.shapeMemo;
  let path = ancestry.shapePath;
  if (memo === undefined || path === undefined) {
    memo = new Map();
    path = [];
    ancestry.shapeMemo = memo;
    ancestry.shapePath = path;
  }
  let current = nodeId;
  for (let depth = 0; depth < 2048; depth += 1) {
    const hit = memo.get(current);
    if (hit !== undefined) {
      return packClipTreeShapeFinish(memo, path, hit.value, hit.cost, true);
    }
    path.push(current);
    const shape = packClipLookup(nodeClipShapes, current);
    if (shape !== undefined && shape !== null && typeof shape === 'object') {
      return packClipTreeShapeFinish(memo, path, shape, 1, false);
    }
    const parent = packClipLookup(nodeParentIds, current);
    if (parent === undefined || parent === null || parent === -1 || parent === '-1'
      || (typeof parent !== 'number' && typeof parent !== 'string')) {
      return packClipTreeShapeFinish(memo, path, null, 1, false);
    }
    const next = typeof parent === 'string' && PARENT_INDEX_RE.test(parent) ? Number(parent) : parent;
    if (next === current) {
      return packClipTreeShapeFinish(memo, path, null, 1, false);
    }
    current = next;
  }
  path.length = 0;
  return null;
}


function readPackClipRectValue(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.length === 'number' && value.length >= 4) {
    const x0 = Number(value[0]);
    const y0 = Number(value[1]);
    const w0 = Number(value[2]);
    const h0 = Number(value[3]);
    return Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(w0) && Number.isFinite(h0)
      ? [x0, y0, w0, h0]
      : null;
  }
  const x = Number(value.x !== undefined ? value.x : value.left);
  const y = Number(value.y !== undefined ? value.y : value.top);
  const w = Number(value.w !== undefined ? value.w : (value.width !== undefined ? value.width : 0));
  const h = Number(value.h !== undefined ? value.h : (value.height !== undefined ? value.height : 0));
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)
    ? [x, y, w, h]
    : null;
}

function packClipItemRect(item) {
  try {
    return readPackClipRectValue(packClipItemPick(item, 'clipBox'))
      || readPackClipRectValue(packClipItemPick(item, 'rect'));
  } catch (_packClipRectError) {
    return null;
  }
}


function packClipRectsOverlap(a, b) {
  if (!a || !b) return false;
  return a[0] <= b[0] + b[2] && b[0] <= a[0] + a[2] && a[1] <= b[1] + b[3] && b[1] <= a[1] + a[3];
}


function packClipLegacyInherited(items) {
  const inherited = new Map();
  const stackShapes = [];
  const stackRects = [];
  let stackLen = 0;
  const info = { shape: null, hasSignal: false, hasSlot: false, slot: null };
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    packClipItemInfo(item, info);
    const rect = packClipItemRect(item);
    if (!info.hasSignal && !info.hasSlot) {
      while (stackLen > 0 && rect && !packClipRectsOverlap(rect, stackRects[stackLen - 1])) stackLen -= 1;
      if (rect && stackLen > 0) inherited.set(i, stackShapes[stackLen - 1]);
    }
    if (info.shape !== null) {
      stackShapes[stackLen] = info.shape;
      stackRects[stackLen] = rect || FROZEN_ZERO4;
      stackLen += 1;
    } else if (info.hasSignal || info.hasSlot) {
      stackLen = 0;
    }
  }
  return inherited;
}


// Returns null when the plan carries no clip geometry/slot/ancestry shapes at
// all (clip-free fast path); otherwise parallel `{ shapes, slots }` arrays
// (one entry per item, null for unclipped items) so multi-call packs with shared
// options still return the shared clip table descriptor on clip-free slices.
function resolvePackClipInputs(items, ancestry) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const info = { shape: null, hasSignal: false, hasSlot: false, slot: null };
  let anyShapeOrSlot = false;
  for (let i = 0; i < items.length; i += 1) {
    packClipItemInfo(items[i], info);
    if (info.shape !== null || info.slot !== null) anyShapeOrSlot = true;
  }
  const ancestryShapes = packClipAncestryHasShapes(ancestry);
  if (!anyShapeOrSlot && !ancestryShapes) return null;
  const hasAncestry = ancestry !== null;
  let legacy = null;
  const shapes = new Array(items.length);
  const slots = new Array(items.length);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    packClipItemInfo(item, info);
    let shape = info.shape;
    if (shape === null && !info.hasSignal && !info.hasSlot) {
      const nodeId = packClipItemNodeId(item);
      if (hasAncestry && nodeId >= 0) shape = packClipTreeShape(nodeId, ancestry);
      else {
        if (legacy === null) legacy = packClipLegacyInherited(items);
        shape = legacy.get(i) || null;
      }
    }
    shapes[i] = shape;
    slots[i] = info.slot;
  }
  return { shapes, slots };
}


/**
 * Pure: pack a RenderPlan into a contiguous Float32Array instance buffer (INSTANCE_STRIDE_FLOATS floats per item) using contract
 * field names/offsets. Returns `{ buffer, instanceCount, strideFloats, byteLength, floatLength, gradTable }`
 * plus `clipTable` (a ClipShapeTableBuilder descriptor) when the plan carries resolved clip-path geometry /
 * clip slots / tree clip ancestry. See the module header (Instance packing) for the M1420 clip contract.
 */
export function packRenderPlan(plan, options = {}) {
  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  const count = items.length;
  const customWriter = options && typeof options.writeInstance === 'function' ? options.writeInstance : null;
  const target = options && options.target instanceof Float32Array ? options.target : null;
  const floatLength = count * INSTANCE_STRIDE_FLOATS;
  if (target && target.length < floatLength) {
    throw new RangeError(`packRenderPlan: target Float32Array length ${target.length} < required ${floatLength}`);
  }
  const buffer = target || new Float32Array(floatLength);
  const writer = customWriter || writeInstance;
  const clipAncestry = packClipAncestryOf(plan);
  const clipInputs = resolvePackClipInputs(items, clipAncestry);
  const clipOptions = options && typeof options === 'object' ? options : null;
  const explicitClipBuilder = clipOptions
    && clipOptions.clipTableBuilder
    && typeof clipOptions.clipTableBuilder.addShape === 'function'
    && typeof clipOptions.clipTableBuilder.build === 'function'
    ? clipOptions.clipTableBuilder
    : null;
  const suppliedClipTable = clipOptions && clipOptions.clipTable !== undefined && clipOptions.clipTable !== null
    ? clipOptions.clipTable
    : null;
  let clipInputsHaveShapes = false;
  if (clipInputs !== null) {
    const clipShapes = clipInputs.shapes;
    for (let i = 0; i < clipShapes.length; i += 1) {
      if (clipShapes[i] !== null && clipShapes[i] !== undefined) {
        clipInputsHaveShapes = true;
        break;
      }
    }
  }
  const useSuppliedTableOnly = clipInputs !== null && suppliedClipTable !== null && explicitClipBuilder === null && !clipInputsHaveShapes;
  let clipBuilder = explicitClipBuilder;
  // P3-1: when options is frozen and the plan carries no ancestry carrier
  // (nodeClipShapes / nodeParentIds), spread clones of that frozen options
  // object cannot share this builder across clones; production runtime
  // segment/draw views always carry the shared plan ancestry maps, which is
  // the contract that keeps slots consistent there.
  const ensureClipBuilder = () => {
    if (clipBuilder !== null) return clipBuilder;
    if (clipOptions !== null) {
      const existingCtx = packClipContextOf(clipOptions);
      if (existingCtx) {
        clipBuilder = existingCtx.builder;
        return clipBuilder;
      }
      const carrierKey = clipAncestry
        ? (clipAncestry.nodeClipShapes && typeof clipAncestry.nodeClipShapes === 'object'
          ? clipAncestry.nodeClipShapes
          : (clipAncestry.nodeParentIds && typeof clipAncestry.nodeParentIds === 'object'
            ? clipAncestry.nodeParentIds
            : null))
        : null;
      let shared = null;
      if (carrierKey !== null) {
        shared = sharedPackClipBuilders.get(carrierKey) || null;
        if (!shared) {
          shared = new ClipShapeTableBuilder();
          sharedPackClipBuilders.set(carrierKey, shared);
        }
      } else {
        shared = sharedPackClipBuilders.get(clipOptions) || null;
        if (!shared) {
          shared = new ClipShapeTableBuilder();
          sharedPackClipBuilders.set(clipOptions, shared);
        }
      }
      clipBuilder = shared;
      attachPackClipContext(clipOptions, clipBuilder);
      return clipBuilder;
    }
    clipBuilder = new ClipShapeTableBuilder();
    return clipBuilder;
  };
  if (clipInputs !== null && !useSuppliedTableOnly) ensureClipBuilder();
  const stride = INSTANCE_STRIDE_FLOATS;
  const clipShapes = clipInputs !== null ? clipInputs.shapes : null;
  const clipSlots = clipInputs !== null ? clipInputs.slots : null;
  const directWrite = customWriter === null;
  const hasClipInputs = clipInputs !== null;
  if (directWrite) {
    for (let i = 0, base = 0; i < count; i++, base += stride) {
      writeRenderPlanItemInstance(
        buffer,
        base,
        items[i],
        hasClipInputs,
        clipShapes !== null ? clipShapes[i] : null,
        clipSlots !== null ? clipSlots[i] : null,
        ensureClipBuilder,
      );
    }
  } else {
    const clipPathFlag = FLAG_CLIP_PATH;
    const noClipPathFlag = ~clipPathFlag;
    for (let i = 0; i < count; i++) {
      const fields = renderPlanItemToInstanceFields(items[i]);
      if (hasClipInputs) {
        const shape = clipShapes[i];
        const slot = clipSlots[i];
        const params = Array.isArray(fields.aParams) ? fields.aParams : null;
        if (params) {
          if (shape !== null && shape !== undefined) {
            const shapeSlot = ensureClipBuilder().addShape(shape);
            if (shapeSlot >= 0) {
              params[2] = shapeSlot;
              params[3] = Math.round(finiteOr(params[3], 0)) | clipPathFlag;
            } else {
              // Present-but-invalid shape: fail closed to rect-only (mirrors
              // batch.mjs applyClipSlotToInstance).
              params[3] = Math.round(finiteOr(params[3], 0)) & noClipPathFlag;
              params[2] = -1;
            }
          } else if (slot !== null) {
            params[2] = slot;
            params[3] = Math.round(finiteOr(params[3], 0)) | clipPathFlag;
          }
        }
      }
      writer(buffer, i, fields);
    }
  }
  const result = {
    buffer,
    instanceCount: count,
    strideFloats: stride,
    byteLength: floatLength * 4,
    floatLength,
    gradTable: plan && plan.gradTable ? plan.gradTable : null,
  };
  if (clipInputs !== null) {
    if (useSuppliedTableOnly) result.clipTable = suppliedClipTable;
    else if (clipBuilder !== null) result.clipTable = clipBuilder.build();
  }
  return result;
}

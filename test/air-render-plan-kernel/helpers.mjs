import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';
import {
  normalizeTransformOriginRecord,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
export const WASM_PATH = path.join(
  REPO_ROOT,
  'crates',
  'audit-render-plan-kernel',
  'dist',
  'audit_render_plan_kernel.wasm',
);

export const NODE_STRIDE_U32 = 12;
export const STYLE_STRIDE_U32 = 128;
export const RUN_STRIDE_U32 = 16;
export const GLYPH_STRIDE_U32 = 20;
export const GRADIENT_STRIDE_U32 = 32;
export const GRADIENT_STOP_STRIDE_U32 = 8;
export const TRANSFORM_STRIDE_U32 = 20;
export const ITEM_STRIDE_FLOATS = 72;
export const ITEM_MATRIX_STRIDE_FLOATS = 8;
export const INSTANCE_STRIDE_FLOATS = 44;
export const BATCH_STRIDE_U32 = 8;
/** Canonical 64 MiB `audit-arena` cap for the shared Render input slot. */
export const STAGING_MAX_BYTES = 64 * 1024 * 1024;

export const ITEM_MATRIX_OFF = Object.freeze({
  MATRIX: 0,
  ORIGIN: 6,
});

export const TRANSFORM_OFF = Object.freeze({
  MATRIX: 0,
  PCT_W: 6,
  PCT_H: 8,
  FLAGS: 10,
  ORIGIN_X_UNIT: 11,
  ORIGIN_X_VALUE: 12,
  ORIGIN_Y_UNIT: 13,
  ORIGIN_Y_VALUE: 14,
  BAKED_X: 15,
  BAKED_Y: 16,
});

export const TRANSFORM_FLAG_ORIGIN_PRESENT = 1;
export const TRANSFORM_FLAG_BAKED_SHIFT = 2;

export const ITEM_OFF = Object.freeze({
  KIND: 0,
  ROLE: 1,
  NODE_ID: 2,
  RECT: 3,
  RADIUS: 7,
  COLOR: 11,
  BORDER_COLOR: 15,
  BORDER_WIDTH: 19,
  CLIP_PRESENT: 20,
  CLIP_RECT: 21,
  TEXTURE_REF: 25,
  TEX_PAGE: 26,
  GLYPH_UVS_PRESENT: 27,
  GLYPH_UVS: 28,
  UV_RECT_PRESENT: 32,
  UV_RECT: 33,
  AUX_HANDLE: 37,
  FLAGS: 38,
  OPACITY: 39,
  EXTRA: 40,
  BORDER_WIDTHS_PRESENT: 44,
  BORDER_WIDTHS: 45,
  A_EXTRA_PRESENT: 49,
  A_EXTRA: 50,
  BORDER_STYLE_PRESENT: 54,
  BORDER_STYLE: 55,
  TEXT_STROKE_PRESENT: 56,
  TEXT_STROKE_WIDTH: 57,
  TEXT_STROKE_COLOR: 58,
  RADIUS_Y_PRESENT: 62,
  RADIUS_Y: 63,
  TEXTURE_REF_PRESENT: 67,
  PSEUDO: 68,
  PLACEHOLDER: 69,
  TEXT_META: 70,
  TEXT_META2: 71,
});

export const TEXT_META = Object.freeze({
  SELECTED: 1,
  ELLIPSIS: 2,
  TEXT_GRADIENT: 4,
  DECORATION: 8,
  SELECTION: 16,
  DECO_LINE_SHIFT: 5,
  DECO_STYLE_SHIFT: 8,
});

export const TEXT_META_MAGIC = 0x53430000;
export const TEXT_META_KIND = Object.freeze({
  DECORATION: 1,
  SELECTION: 2,
  ELLIPSIS: 3,
  TEXT_GRADIENT: 4,
  TEXT_PAINT: 5,
});

export function decorationDescriptorRow({
  lines = 0,
  style = 0,
  thickness = null,
  offset = null,
  color = null,
}) {
  const row = new Array(STYLE_STRIDE_U32).fill(0);
  let flags = (lines & 0xF) | ((style & 0x7) << 4);
  if (thickness !== null && thickness !== undefined) flags |= 1 << 7;
  if (offset !== null && offset !== undefined) flags |= 1 << 8;
  if (color !== null && color !== undefined) flags |= 1 << 9;
  row[0] = (TEXT_META_MAGIC | TEXT_META_KIND.DECORATION) >>> 0;
  row[1] = flags >>> 0;
  if (thickness !== null && thickness !== undefined) row[2] = f32Bits(thickness);
  if (offset !== null && offset !== undefined) row[3] = f32Bits(offset);
  if (color !== null && color !== undefined) {
    for (let i = 0; i < 4; i += 1) row[4 + i] = f32Bits(color[i]);
  }
  return row;
}

export function selectionDescriptorRow({ backgroundColor = null, color = null } = {}) {
  const row = new Array(STYLE_STRIDE_U32).fill(0);
  let flags = 0;
  if (backgroundColor) flags |= 1;
  if (color) flags |= 2;
  row[0] = (TEXT_META_MAGIC | TEXT_META_KIND.SELECTION) >>> 0;
  row[1] = flags >>> 0;
  if (backgroundColor) {
    for (let i = 0; i < 4; i += 1) row[2 + i] = f32Bits(backgroundColor[i]);
  }
  if (color) {
    for (let i = 0; i < 4; i += 1) row[6 + i] = f32Bits(color[i]);
  }
  return row;
}

export function ellipsisDescriptorRow({
  rightEdge,
  advance = null,
  already = false,
  yRel = null,
  w = 8,
  h = 12,
  uvs = [0, 0, 1, 1],
  textureRef = 2,
  color = null,
  stroke = null,
  fill = null,
  pinned = null,
}) {
  const row = new Array(STYLE_STRIDE_U32).fill(0);
  let flags = 0;
  if (color) flags |= 1;
  if (stroke) flags |= 2;
  if (yRel !== null && yRel !== undefined) flags |= 4;
  if (fill) flags |= 8;
  if (already) flags |= 16;
  row[0] = (TEXT_META_MAGIC | TEXT_META_KIND.ELLIPSIS) >>> 0;
  row[1] = flags >>> 0;
  row[2] = f32Bits(rightEdge);
  row[3] = f32Bits(advance === null || advance === undefined ? NaN : advance);
  if (yRel !== null && yRel !== undefined) row[4] = f32Bits(yRel);
  row[5] = f32Bits(w);
  row[6] = f32Bits(h);
  for (let i = 0; i < 4; i += 1) row[7 + i] = f32Bits(uvs[i]);
  row[11] = f32Bits(textureRef);
  if (color) {
    for (let i = 0; i < 4; i += 1) row[12 + i] = f32Bits(color[i]);
  }
  if (stroke) {
    row[16] = f32Bits(stroke.width);
    for (let i = 0; i < 4; i += 1) row[17 + i] = f32Bits(stroke.color[i]);
  }
  if (fill) {
    for (let i = 0; i < 4; i += 1) row[21 + i] = f32Bits(fill[i]);
  }
  row[25] = pinned === null || pinned === undefined ? 0xffffffff : (pinned >>> 0);
  return row;
}

export function textGradientDescriptorRow({
  radial = false,
  repeating = false,
  angle = 180,
  frame = [0, 0, 0, 0],
  stops = [],
  radius = null,
  rx = null,
  ry = null,
  centerX = null,
  centerY = null,
}) {
  const row = new Array(STYLE_STRIDE_U32).fill(0);
  row[0] = (TEXT_META_MAGIC | TEXT_META_KIND.TEXT_GRADIENT) >>> 0;
  row[1] = ((repeating ? 1 : 0) | (radial ? 2 : 0)) >>> 0;
  row[2] = f32Bits(angle);
  row[3] = f32Bits(radius === null ? NaN : radius);
  row[4] = f32Bits(rx === null ? NaN : rx);
  row[5] = f32Bits(ry === null ? NaN : ry);
  row[6] = f32Bits(centerX === null ? NaN : centerX);
  row[7] = f32Bits(centerY === null ? NaN : centerY);
  for (let i = 0; i < 4; i += 1) row[8 + i] = f32Bits(frame[i]);
  row[12] = stops.length >>> 0;
  row[13] = 0;
  for (let i = 0; i < stops.length; i += 1) {
    const base = 14 + i * 5;
    row[base] = f32Bits(stops[i][0]);
    for (let k = 0; k < 4; k += 1) row[base + 1 + k] = f32Bits(stops[i][1][k]);
  }
  return row;
}

export function textPaintDescriptorRow({ selectionRef = 0, gradientRef = 0 } = {}) {
  const row = new Array(STYLE_STRIDE_U32).fill(0);
  row[0] = (TEXT_META_MAGIC | TEXT_META_KIND.TEXT_PAINT) >>> 0;
  let flags = 0;
  if (selectionRef) flags |= 1;
  if (gradientRef) flags |= 2;
  row[1] = flags >>> 0;
  row[2] = selectionRef >>> 0;
  row[3] = gradientRef >>> 0;
  return row;
}

export const BATCH_OFF = Object.freeze({
  FIRST_INSTANCE: 0,
  INSTANCE_COUNT: 1,
  KIND: 2,
  TEXTURE_PAGE: 3,
  HAS_GRADIENT: 4,
  HAS_CLIP_PATH: 5,
  BYTE_OFFSET: 6,
  BYTE_LENGTH: 7,
});

export function fround(value) {
  return Math.fround(value);
}

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);

export function f32Bits(value) {
  scratchF32[0] = Math.fround(value);
  return scratchU32[0] >>> 0;
}

const BORDER_STYLE_CODE = Object.freeze({ none: 0, solid: 1, dashed: 2, dotted: 3 });
const BORDER_STYLE_NAME = ['none', 'solid', 'dashed', 'dotted'];

const VISIBILITY_CODE = Object.freeze({ visible: 0, hidden: 1, collapse: 2 });

/**
 * Resolve a `visibility` spec (numeric enum code or CSS keyword) against the
 * parent's computed visibility. The kernel row word 87 carries the *computed*
 * visibility (the style resolver inherits it into every row), so the JS
 * oracle style object is given the same explicit code (`visibilityExplicit`
 * true, matching the StyleRecord v2 decode path).
 */
function visibilityCodeOf(value, inherited) {
  if (value === undefined || value === null) return inherited;
  if (typeof value === 'number' && Number.isFinite(value)) return value >>> 0;
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(VISIBILITY_CODE, key)) return VISIBILITY_CODE[key];
  }
  return inherited;
}

export function writeWordF32(row, offset, value) {
  row[offset] = f32Bits(value);
}

function bitsToF32(bits) {
  scratchU32[0] = bits >>> 0;
  return scratchF32[0];
}

/**
 * Build a matched pair: a JS plain style object for `buildRenderPlan`'s
 * `styleOf` and a StyleRecord v2 row (layout words via the canonical encoder,
 * paint words 86..106 written directly) for the Rust kernel. Every numeric
 * value is rounded to f32 so both sides start from identical numbers.
 */
export function stylePair(spec = {}, inheritedVisibility = 0) {
  const borderWidths = (spec.borderWidths ?? [0, 0, 0, 0]).map(fround);
  const borderWidth = Math.max(...borderWidths);
  const borderStyleName = spec.borderStyle
    ?? (borderWidth > 0 ? 'solid' : 'none');
  const bgColor = (spec.bgColor ?? [0, 0, 0, 0]).map(fround);
  const color = (spec.color ?? [0, 0, 0, 1]).map(fround);
  const borderColor = (spec.borderColor ?? [0, 0, 0, 1]).map(fround);
  const radius = (spec.radius ?? [0, 0, 0, 0]).map(fround);
  const display = spec.display ?? 'block';
  const overflow = spec.overflow ?? 'visible';
  const zIndex = spec.zIndex ?? 0;
  const opacity = fround(spec.opacity ?? 1);
  const visibility = visibilityCodeOf(spec.visibility, inheritedVisibility);
  const paddingWidths = spec.paddingWidths !== undefined
    ? spec.paddingWidths.map(fround)
    : null;

  const jsStyle = {
    display,
    overflow,
    borderWidths,
    borderStyle: borderStyleName,
    bgColor,
    color,
    borderColor,
    radius,
    zIndex,
    opacity,
    visibility,
  };
  if (paddingWidths !== null) jsStyle.paddingWidths = paddingWidths;
  if (spec.overflowX !== undefined) jsStyle.overflowX = spec.overflowX;
  if (spec.overflowY !== undefined) jsStyle.overflowY = spec.overflowY;
  if (spec.gradRef !== undefined) jsStyle.gradRef = spec.gradRef;
  if (spec.transformRef !== undefined) jsStyle.transformRef = spec.transformRef;
  if (spec.transformOrigin !== undefined) jsStyle.transformOrigin = spec.transformOrigin;
  if (spec.shadowRef !== undefined) jsStyle.shadowRef = spec.shadowRef;
  if (spec.backgroundLayers !== undefined) jsStyle.backgroundLayers = spec.backgroundLayers;
  if (spec.filterRef !== undefined) jsStyle.filterRef = spec.filterRef;
  if (spec.filter !== undefined) jsStyle.filter = spec.filter;
  if (spec.backdropFilter !== undefined) jsStyle.backdropFilter = spec.backdropFilter;
  if (spec.backdropBlur !== undefined) jsStyle.backdropBlur = fround(spec.backdropBlur);
  if (spec.textShadowRef !== undefined) jsStyle.textShadowRef = spec.textShadowRef;
  if (spec.textStroke !== undefined) jsStyle.textStroke = spec.textStroke;
  if (spec.textFillColor !== undefined) jsStyle.textFillColor = spec.textFillColor;
  // M262 S2a clip-shape fixtures: `buildRenderPlan` only keeps a resolved
  // clip geometry when the symbolic `clipPath` object rides along
  // (`mergeBoxExtrasFields` clears orphan resolvedClipPath). Both fields are
  // the normalized JS style channel; the kernel side reads word 111.
  if (spec.clipPath !== undefined) jsStyle.clipPath = spec.clipPath;
  if (spec.resolvedClipPath !== undefined) jsStyle.resolvedClipPath = spec.resolvedClipPath;
  if (spec.fontSize !== undefined) jsStyle.fontSize = fround(spec.fontSize);
  if (spec.whiteSpace !== undefined) jsStyle.whiteSpace = spec.whiteSpace;
  if (spec.textDecoration !== undefined) jsStyle.textDecoration = spec.textDecoration;
  if (spec.selectionStyle !== undefined) jsStyle.selectionStyle = spec.selectionStyle;
  if (spec.backgroundClip !== undefined) jsStyle.backgroundClip = spec.backgroundClip;
  if (spec.textGradient !== undefined) jsStyle.textGradient = spec.textGradient;
  // M297 abi-v4: mix-blend-mode / isolation ride plain-style fields on the JS
  // side and per-node blend rows (`air_render_set_blend`) on the kernel side.
  if (spec.mixBlendMode !== undefined) jsStyle.mixBlendMode = spec.mixBlendMode;
  if (spec.isolation !== undefined) jsStyle.isolation = spec.isolation;
  // M335 abi-v5 S2d: object-fit / object-position / legacy background image.
  if (spec.objectFit !== undefined) jsStyle.objectFit = spec.objectFit;
  if (spec.objectPosition !== undefined) jsStyle.objectPosition = spec.objectPosition;
  if (spec.bgImageResId !== undefined) jsStyle.bgImageResId = spec.bgImageResId;

  const fields = {
    display,
    overflow,
    borderTopWidth: borderWidths[0],
    borderRightWidth: borderWidths[1],
    borderBottomWidth: borderWidths[2],
    borderLeftWidth: borderWidths[3],
    zIndex,
    opacity,
  };
  if (spec.overflowX !== undefined) fields.overflowX = spec.overflowX;
  if (spec.overflowY !== undefined) fields.overflowY = spec.overflowY;
  if (paddingWidths !== null) {
    fields.paddingTop = paddingWidths[0];
    fields.paddingRight = paddingWidths[1];
    fields.paddingBottom = paddingWidths[2];
    fields.paddingLeft = paddingWidths[3];
  }
  if (spec.fontSize !== undefined) fields.fontSize = fround(spec.fontSize);
  const row = encodeStyleRecordV2(fields);
  row[86] = BORDER_STYLE_CODE[borderStyleName] ?? 0;
  // M346 KG-vis: word 87 carries the computed visibility enum (0 visible,
  // 1 hidden, 2 collapse) matching the resolver's inherited rows.
  row[87] = visibility >>> 0;
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bgColor[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  // StyleRecord v2 side refs are 1-based row ids (0 = none); the JS render-plan
  // side-table handle is the 0-based row index.
  if (spec.gradRef !== undefined) row[108] = (spec.gradRef + 1) >>> 0;
  if (spec.shadowRef !== undefined) row[109] = (spec.shadowRef + 1) >>> 0;
  if (spec.transformRef !== undefined) row[110] = (spec.transformRef + 1) >>> 0;
  if (spec.bgLayersRef !== undefined) row[114] = (spec.bgLayersRef + 1) >>> 0;
  if (spec.filterRef !== undefined) row[112] = (spec.filterRef + 1) >>> 0;
  if (spec.backdropFilterRef !== undefined) row[113] = (spec.backdropFilterRef + 1) >>> 0;
  if (spec.textExtrasRef !== undefined) row[117] = (spec.textExtrasRef + 1) >>> 0;
  if (spec.clipShapeRef !== undefined) row[111] = (spec.clipShapeRef + 1) >>> 0;
  if (spec.imagesRef !== undefined) row[119] = (spec.imagesRef + 1) >>> 0;
  return { jsStyle, row };
}

const ORIGIN_AXIS_NUMBER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/;

/**
 * Encode one normalized transform-origin axis token into the kernel's
 * `(unit, value)` pair. Mirrors `resolveOriginAxisPx` grammar: a wrong-axis
 * keyword, empty string or unresolvable length becomes the unresolved unit
 * (resolves to 0 px), matching JS null -> 0.
 */
export function encodeOriginAxis(token, axis) {
  if (typeof token === 'number') {
    return Number.isFinite(token) ? { unit: 1, value: token } : { unit: 6, value: 0 };
  }
  if (typeof token !== 'string') return { unit: 6, value: 0 };
  const t = token.trim().toLowerCase();
  if (t === '') return { unit: 6, value: 0 };
  if (t === 'center') return { unit: 3, value: 0 };
  if (axis === 'x') {
    if (t === 'left') return { unit: 4, value: 0 };
    if (t === 'right') return { unit: 5, value: 0 };
  } else {
    if (t === 'top') return { unit: 4, value: 0 };
    if (t === 'bottom') return { unit: 5, value: 0 };
  }
  const m = ORIGIN_AXIS_NUMBER_RE.exec(t);
  if (!m) return { unit: 6, value: 0 };
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return { unit: 6, value: 0 };
  return { unit: (!m[2] || m[2] === 'px') ? 1 : 2, value: v };
}

function pseudoContentIsEmpty(content) {
  if (typeof content !== 'string') return true;
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (['none', 'normal', 'open-quote', 'close-quote', 'no-open-quote', 'no-close-quote'].includes(trimmed.toLowerCase())) return true;
  let outside = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < trimmed.length && trimmed[i] !== quote) {
        if (trimmed[i] === '\\') i += 1;
        i += 1;
      }
      outside += ' ';
      continue;
    }
    outside += ch;
  }
  if (/\b(?:attr|counters?|url)\s*\(/i.test(outside)) return true;
  return false;
}

export class SceneBuilder {
  constructor(viewport = {}) {
    this.viewport = {
      width: fround(viewport.width ?? 0),
      height: fround(viewport.height ?? 0),
      dpr: fround(viewport.dpr ?? 1),
      scrollX: fround(viewport.scrollX ?? 0),
      scrollY: fround(viewport.scrollY ?? 0),
    };
    this.nodes = [];
    this.styleRows = [];
    this.runRows = [];
    this.glyphRows = [];
    this.gradients = [];
    this.gradientRows = [];
    this.gradientStopRows = [];
    this.transforms = [];
    this.transformRows = [];
    this.shadows = [];
    // M335 abi-v5 S2d: UST1 string pool (index i = StringId i+1) and staged
    // resource input rows (`air_render_set_resources`, stride 16 u32).
    this.ust1Strings = [];
    this.resources = [];
  }

  setStrings(strings) {
    this.ust1Strings = Array.from(strings, (v) => String(v));
  }

  /**
   * Intern one S2d resource row (stride 16 u32) and return its 1-based row id.
   * `resourceId` is a 1-based UST1 StringId (0 = none); `nodeId` + `quadKind`
   * (0 style-keyed, 1 IMG, 2 SVG) carry the node binding; `uvRect` sets the
   * uv-present flag; `naturalWidth`/`naturalHeight` > 0 set the natural size.
   */
  addResource({
    resourceId = 0,
    nodeId = -1,
    quadKind = 0,
    textureRef = 0,
    page = 0,
    uvRect = null,
    naturalWidth = 0,
    naturalHeight = 0,
  } = {}) {
    this.resources.push({
      resourceId: resourceId >>> 0,
      nodeId: nodeId | 0,
      quadKind: quadKind >>> 0,
      textureRef: textureRef >>> 0,
      page: page >>> 0,
      uvRect: uvRect ? uvRect.map(fround) : null,
      naturalWidth: fround(naturalWidth),
      naturalHeight: fround(naturalHeight),
    });
    return this.resources.length;
  }

  encodeResources() {
    const words = new Uint32Array(this.resources.length * 16);
    for (let i = 0; i < this.resources.length; i += 1) {
      const r = this.resources[i];
      const base = i * 16;
      words[base] = r.resourceId >>> 0;
      words[base + 1] = (r.nodeId | 0) >>> 0;
      words[base + 2] = r.quadKind >>> 0;
      words[base + 3] = r.textureRef >>> 0;
      words[base + 4] = r.page >>> 0;
      if (r.uvRect) {
        words[base + 11] = 1;
        for (let k = 0; k < 4; k += 1) words[base + 5 + k] = f32Bits(r.uvRect[k]);
      }
      if (r.naturalWidth > 0 && r.naturalHeight > 0) {
        words[base + 9] = f32Bits(r.naturalWidth);
        words[base + 10] = f32Bits(r.naturalHeight);
      }
    }
    return words;
  }

  buildResourceMap() {
    const map = {};
    for (const r of this.resources) {
      if (r.resourceId === 0) continue;
      const key = this.ust1Strings[r.resourceId - 1];
      if (typeof key !== 'string' || key === '') continue;
      const hasNatural = r.naturalWidth > 0 && r.naturalHeight > 0;
      map[key] = {
        resourceId: key,
        textureRef: r.textureRef,
        page: r.page,
        uvRect: r.uvRect ? r.uvRect.slice() : null,
        src: key,
        width: hasNatural ? r.naturalWidth : null,
        height: hasNatural ? r.naturalHeight : null,
        naturalWidth: hasNatural ? r.naturalWidth : null,
        naturalHeight: hasNatural ? r.naturalHeight : null,
      };
    }
    return map;
  }

  /**
   * Intern a JS shadow side-table record (the layer array shape
   * `resolveSideRef(sideTables, 'shadow', ref)` returns) and return the 0-based
   * handle used as `style.shadowRef` (kernel style word 109 = handle + 1).
   */
  addShadow(layers) {
    const handle = this.shadows.length;
    this.shadows.push(layers.map((layer) => ({
      x: fround(layer.x ?? 0),
      y: fround(layer.y ?? 0),
      blur: Math.max(0, fround(layer.blur ?? 0)),
      spread: fround(layer.spread ?? 0),
      color: (layer.color ?? [0, 0, 0, 0.5]).map(fround),
      ...(layer.inset === true ? { inset: true } : {}),
    })));
    return handle;
  }

  /**
   * Intern a transform side-table record (`{ matrix, pctW, pctH }`, the shape
   * `resolveTransformPercentMatrix` consumes) and its kernel transform row
   * (stride 20). Returns the 0-based handle used as `style.transformRef`
   * (the kernel style row stores handle + 1).
   *
   * `spec.origin` is a transform-origin token (string or `{x, y}`) normalized
   * through `normalizeTransformOriginRecord`; `spec.bakedShift` is the M947
   * layout-baked pure-translation `[dx, dy]` (the JS reference gets the same
   * matrix through the node's layout `resolvedTransform`).
   */
  addTransform(spec = {}) {
    const handle = this.transforms.length;
    const matrixRaw = Array.isArray(spec.matrix) ? spec.matrix : [1, 0, 0, 1, 0, 0];
    if (matrixRaw.length !== 6) throw new Error('transform matrix must have 6 entries');
    const matrix = matrixRaw.map(fround);
    const pctW = (spec.pctW ?? [0, 0]).map(fround);
    const pctH = (spec.pctH ?? [0, 0]).map(fround);
    const originToken = spec.origin === undefined || spec.origin === null
      ? null
      : normalizeTransformOriginRecord(spec.origin);
    if (spec.origin !== undefined && spec.origin !== null && originToken === null) {
      throw new Error('transform origin must normalize to a token record');
    }
    const baked = spec.bakedShift === undefined || spec.bakedShift === null
      ? null
      : spec.bakedShift.map(fround);
    const row = new Array(TRANSFORM_STRIDE_U32).fill(0);
    for (let i = 0; i < 6; i += 1) row[TRANSFORM_OFF.MATRIX + i] = f32Bits(matrix[i]);
    row[TRANSFORM_OFF.PCT_W] = f32Bits(pctW[0]);
    row[TRANSFORM_OFF.PCT_W + 1] = f32Bits(pctW[1]);
    row[TRANSFORM_OFF.PCT_H] = f32Bits(pctH[0]);
    row[TRANSFORM_OFF.PCT_H + 1] = f32Bits(pctH[1]);
    let flags = 0;
    if (originToken !== null) {
      flags |= TRANSFORM_FLAG_ORIGIN_PRESENT;
      const ax = encodeOriginAxis(originToken.x, 'x');
      const ay = encodeOriginAxis(originToken.y, 'y');
      row[TRANSFORM_OFF.ORIGIN_X_UNIT] = ax.unit >>> 0;
      row[TRANSFORM_OFF.ORIGIN_X_VALUE] = f32Bits(ax.value);
      row[TRANSFORM_OFF.ORIGIN_Y_UNIT] = ay.unit >>> 0;
      row[TRANSFORM_OFF.ORIGIN_Y_VALUE] = f32Bits(ay.value);
    }
    if (baked !== null) {
      flags |= TRANSFORM_FLAG_BAKED_SHIFT;
      row[TRANSFORM_OFF.BAKED_X] = f32Bits(baked[0]);
      row[TRANSFORM_OFF.BAKED_Y] = f32Bits(baked[1]);
    }
    row[TRANSFORM_OFF.FLAGS] = flags >>> 0;
    this.transforms.push({
      matrix: matrix.slice(),
      pctW: pctW.slice(),
      pctH: pctH.slice(),
    });
    this.transformRows.push(row);
    return handle;
  }

  /**
   * Intern a raw JS gradient side-table record (same object the reference
   * `buildRenderPlan` receives in `sideTables.gradient[i]`) and encode the
   * matching kernel gradient + stop rows. Returns the 0-based handle used as
   * `style.gradRef` (the kernel style row stores handle + 1).
   */
  addGradient(gradient) {
    const handle = this.gradients.length;
    this.gradients.push(gradient);
    const row = new Array(GRADIENT_STRIDE_U32).fill(0);
    const kindRaw = gradient && gradient.kind !== undefined ? gradient.kind : gradient?.type;
    row[0] = kindRaw === 'radial' ? 1 : 0;
    row[1] = gradient && gradient.repeating === true ? 1 : 0;
    const angleRaw = gradient && gradient.angle !== null && gradient.angle !== undefined
      ? gradient.angle
      : gradient?.angleDeg;
    row[2] = f32Bits(typeof angleRaw === 'number' && Number.isFinite(angleRaw) ? angleRaw : NaN);
    row[3] = f32Bits(typeof gradient?.radius === 'number' && Number.isFinite(gradient.radius) ? gradient.radius : NaN);
    const optional = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
    row[4] = f32Bits(optional(gradient?.rx));
    row[5] = f32Bits(optional(gradient?.ry));
    row[6] = f32Bits(optional(gradient?.centerX !== undefined ? gradient.centerX : gradient?.cx));
    row[7] = f32Bits(optional(gradient?.centerY !== undefined ? gradient.centerY : gradient?.cy));
    const stopStart = this.gradientStopRows.length;
    const stops = Array.isArray(gradient?.stops) ? gradient.stops : [];
    for (const stop of stops) {
      const srow = new Array(GRADIENT_STOP_STRIDE_U32).fill(0);
      let rawOffset = null;
      let rawColor = null;
      if (Array.isArray(stop) && stop.length >= 2) {
        rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
        rawColor = stop[1];
      } else if (stop && typeof stop === 'object') {
        const raw = stop.offset !== undefined && stop.offset !== null
          ? stop.offset
          : (stop.position !== undefined && stop.position !== null
            ? stop.position
            : (stop.pos !== undefined && stop.pos !== null ? stop.pos : null));
        rawOffset = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
        rawColor = stop.color;
      }
      srow[0] = f32Bits(rawOffset !== null ? rawOffset : NaN);
      let color = [NaN, NaN, NaN, NaN];
      if (Array.isArray(rawColor) || ArrayBuffer.isView(rawColor)) {
        if (rawColor.length >= 3) {
          color = [Number(rawColor[0]), Number(rawColor[1]), Number(rawColor[2]), rawColor.length >= 4 ? Number(rawColor[3]) : 1];
        }
      } else if (rawColor && typeof rawColor === 'object') {
        const r = rawColor.r !== undefined ? rawColor.r : rawColor.R;
        const g = rawColor.g !== undefined ? rawColor.g : rawColor.G;
        const b = rawColor.b !== undefined ? rawColor.b : rawColor.B;
        const a = rawColor.a !== undefined ? rawColor.a : (rawColor.A !== undefined ? rawColor.A : (rawColor.alpha !== undefined ? rawColor.alpha : 1));
        color = [r, g, b, a];
      }
      for (let k = 0; k < 4; k += 1) {
        const v = color[k];
        srow[1 + k] = f32Bits(typeof v === 'number' && Number.isFinite(v) ? v : NaN);
      }
      this.gradientStopRows.push(srow);
    }
    row[8] = stopStart >>> 0;
    row[9] = stops.length >>> 0;
    const descriptor = typeof gradient?.descriptor === 'string' ? gradient.descriptor : '';
    if (descriptor.length > 0) {
      const bytes = new TextEncoder().encode(descriptor);
      if (bytes.length > 64) throw new Error('gradient descriptor exceeds 64 UTF-8 bytes');
      for (let i = 0; i < bytes.length; i += 1) {
        if (bytes[i] >= 0x80) throw new Error('gradient descriptor must be ASCII for the kernel slice');
        row[12 + (i >> 2)] |= bytes[i] << ((i & 3) * 8);
      }
      row[10] = bytes.length;
    }
    this.gradientRows.push(row);
    return handle;
  }

  addElement({ nodeId, parent = -1, style = {}, rect = null, resolvedTransform = null, tagName = 'DIV', attributes = null, svgKey = null }) {
    const index = this.nodes.length;
    const inheritedVisibility = parent >= 0 ? this.nodes[parent].visibilityCode : 0;
    const pair = stylePair(style, inheritedVisibility);
    const styleRow = this.styleRows.length;
    this.styleRows.push(pair.row);
    const record = {
      parent,
      nodeId,
      kind: 0,
      styleRow,
      visibilityCode: pair.row[87],
      jsStyle: pair.jsStyle,
      blendPair: blendPairForStyle(style),
      runRow: 0xffffffff,
      rect: rect ? rect.map(fround) : null,
      resolvedTransform: resolvedTransform ? resolvedTransform.map(fround) : null,
      children: [],
      jsRun: null,
      textContent: '',
      tagName,
      attributes,
      svgKey,
    };
    this.nodes.push(record);
    if (parent >= 0) this._insertRealChild(parent, index);
    return index;
  }

  _encodeRuns(runs) {
    if (!runs || runs.length === 0) return { runRow: 0xffffffff, jsRun: null };
    const runRow = this.runRows.length;
    const baseRunRow = runRow;
    const jsRuns = runs.map((run, runIndex) => {
      const runRectRaw = run.rect === undefined || run.rect === null
        ? null
        : run.rect.map(fround);
      const hasRect = runRectRaw !== null && runRectRaw.every((v) => Number.isFinite(v));
      const runColor = run.color ? run.color.map(fround) : null;
      const runTexture = run.textureRef !== undefined ? fround(run.textureRef) : null;
      const glyphStart = this.glyphRows.length;
      const jsGlyphs = run.glyphs.map((glyph) => {
        const gRect = glyph.rect.map(fround);
        const gUvs = (glyph.uvs ?? [0, 0, 1, 1]).map(fround);
        const gColor = glyph.color ? glyph.color.map(fround) : null;
        const gTexture = glyph.textureRef !== undefined ? fround(glyph.textureRef) : null;
        const gStroke = glyph.stroke
          ? { width: fround(glyph.stroke.width), color: glyph.stroke.color.map(fround) }
          : null;
        const grow = new Array(GLYPH_STRIDE_U32).fill(0);
        for (let i = 0; i < 4; i += 1) {
          grow[i] = f32Bits(gRect[i]);
          grow[4 + i] = f32Bits(gUvs[i]);
          grow[8 + i] = f32Bits(gColor ? gColor[i] : 0);
          grow[15 + i] = f32Bits(gStroke ? gStroke.color[i] : 0);
        }
        grow[12] = (gColor ? 1 : 0) | (gTexture !== null ? 2 : 0) | (glyph.selected === true ? 4 : 0);
        grow[13] = f32Bits(gTexture ?? 0);
        grow[14] = f32Bits(gStroke ? gStroke.width : 0);
        this.glyphRows.push(grow);
        return {
          rect: gRect,
          uvs: gUvs,
          ...(gColor ? { color: gColor } : {}),
          ...(gTexture !== null ? { textureRef: gTexture } : {}),
          ...(gStroke ? { textStroke: { width: gStroke.width, color: gStroke.color } } : {}),
          ...(glyph.selected === true ? { selection: true } : {}),
          ...(glyph.codePoint !== undefined ? { codePoint: glyph.codePoint } : {}),
        };
      });
      const glyphCount = this.glyphRows.length - glyphStart;
      const rrow = new Array(RUN_STRIDE_U32).fill(0);
      if (hasRect) {
        for (let i = 0; i < 4; i += 1) rrow[i] = f32Bits(runRectRaw[i]);
      }
      rrow[4] = glyphStart;
      rrow[5] = glyphCount;
      rrow[6] = (runColor ? 1 : 0) | (runTexture !== null ? 2 : 0) | (hasRect ? 4 : 0);
      for (let i = 0; i < 4; i += 1) rrow[7 + i] = f32Bits(runColor ? runColor[i] : 0);
      rrow[11] = f32Bits(runTexture ?? 0);
      rrow[12] = runIndex < runs.length - 1 ? (baseRunRow + runIndex + 1) >>> 0 : 0xffffffff;
      rrow[13] = (run.decorationRef ?? 0) >>> 0;
      rrow[14] = (run.ellipsisRef ?? 0) >>> 0;
      rrow[15] = 0;
      this.runRows.push(rrow);
      return {
        text: run.text ?? 'A',
        ...(hasRect ? { rect: runRectRaw } : {}),
        ...(runColor ? { color: runColor } : {}),
        ...(runTexture !== null ? { textureRef: runTexture } : {}),
        ...(run.textDecoration !== undefined ? { textDecoration: run.textDecoration } : {}),
        glyphs: jsGlyphs,
      };
    });
    return { runRow, jsRun: { runs: jsRuns } };
  }

  addDescriptorRow(row) {
    this.styleRows.push(row.slice());
    return this.styleRows.length;
  }

  addText({
    nodeId,
    parent,
    style = null,
    shareParentStyle = false,
    rect = null,
    textContent = 'A',
    runs = [],
    textPaintRef = 0,
    layoutExtra = null,
  }) {
    const index = this.nodes.length;
    let styleRow;
    let jsStyle;
    let visibilityCode;
    if (shareParentStyle) {
      styleRow = this.nodes[parent].styleRow;
      jsStyle = this.nodes[parent].jsStyle;
      visibilityCode = this.nodes[parent].visibilityCode;
    } else {
      const inheritedVisibility = parent >= 0 ? this.nodes[parent].visibilityCode : 0;
      const pair = stylePair(style ?? {}, inheritedVisibility);
      styleRow = this.styleRows.length;
      this.styleRows.push(pair.row);
      jsStyle = pair.jsStyle;
      visibilityCode = pair.row[87];
    }
    const { runRow, jsRun } = this._encodeRuns(runs);
    const record = {
      parent,
      nodeId,
      kind: 1,
      styleRow,
      visibilityCode,
      jsStyle,
      blendPair: shareParentStyle ? [0, 0] : blendPairForStyle(style ?? {}),
      runRow,
      rect: rect ? rect.map(fround) : null,
      children: [],
      jsRun,
      textContent,
      textPaintRef: textPaintRef >>> 0,
      layoutExtra,
    };
    this.nodes.push(record);
    if (parent >= 0) this._insertRealChild(parent, index);
    return index;
  }

  _insertRealChild(parent, index) {
    const siblings = this.nodes[parent].children;
    let insertAt = siblings.length;
    for (let i = 0; i < siblings.length; i += 1) {
      const child = this.nodes[siblings[i]];
      if (child.kind === 2 && child.pseudo === '::after') {
        insertAt = i;
        break;
      }
    }
    siblings.splice(insertAt, 0, index);
  }

  /**
   * Add a pseudo-element node (kernel kind 2) as a generated child of
   * `parent` (the origin element). `flags` carries the extra kernel pseudo
   * flags (decoration 32 / selection 64 / text-gradient 128);
   * `extraClip` = [x, y, w, h] encodes the descriptor `clipRect` in the
   * children CSR; `runs` shares the text-run row encoding.
   */
  addPseudo({
    nodeId,
    parent,
    pseudo,
    style = {},
    rect = null,
    content = '',
    runs = [],
    flags = 0,
    extraClip = null,
    order = undefined,
  }) {
    const normalized = pseudo === '::after' || pseudo === 'after' ? '::after' : '::before';
    const inheritedVisibility = parent >= 0 ? this.nodes[parent].visibilityCode : 0;
    const pair = stylePair(style, inheritedVisibility);
    const styleRow = this.styleRows.length;
    this.styleRows.push(pair.row);
    const { runRow, jsRun } = this._encodeRuns(runs);
    const index = this.nodes.length;
    if (!this._pseudoOrders) this._pseudoOrders = new Map();
    const key = `${parent}:${normalized}`;
    const seen = this._pseudoOrders.get(key) ?? 0;
    this._pseudoOrders.set(key, seen + 1);
    const pseudoOrder = typeof order === 'number' && Number.isFinite(order) ? fround(order) : seen;
    const hasContent = pseudoContentIsEmpty(content) === false;
    const record = {
      parent,
      nodeId,
      kind: 2,
      styleRow,
      visibilityCode: pair.row[87],
      jsStyle: pair.jsStyle,
      blendPair: blendPairForStyle(style ?? {}),
      runRow,
      rect: rect ? rect.map(fround) : null,
      children: [],
      jsRun,
      textContent: content,
      pseudo: normalized,
      pseudoOrder,
      pseudoFlags: flags >>> 0,
      hasContent,
      extraClip: extraClip ? extraClip.map(fround) : null,
    };
    this.nodes.push(record);
    if (parent >= 0) {
      const siblings = this.nodes[parent].children;
      const code = normalized === '::before' ? 1 : 2;
      let insertAt = siblings.length;
      if (code === 1) {
        insertAt = 0;
        for (let i = 0; i < siblings.length; i += 1) {
          const child = this.nodes[siblings[i]];
          if (child.kind === 2 && child.pseudo === '::before' && child.pseudoOrder <= pseudoOrder) {
            insertAt = i + 1;
            continue;
          }
          insertAt = i;
          break;
        }
      } else {
        for (let i = 0; i < siblings.length; i += 1) {
          const child = this.nodes[siblings[i]];
          if (child.kind === 2 && child.pseudo === '::after' && child.pseudoOrder > pseudoOrder) {
            insertAt = i;
            break;
          }
        }
      }
      siblings.splice(insertAt, 0, index);
    }
    return index;
  }

  encode() {
    const children = [];
    const childStart = new Array(this.nodes.length).fill(0);
    for (let i = 0; i < this.nodes.length; i += 1) {
      const rec = this.nodes[i];
      childStart[i] = children.length;
      if (rec.kind !== 2) {
        for (const child of rec.children) children.push(child);
      }
    }
    // Pseudo extra clip rects (4 f32-bit words each) live after the child CSR.
    const clipStart = new Map();
    for (let i = 0; i < this.nodes.length; i += 1) {
      const rec = this.nodes[i];
      if (rec.kind === 2 && rec.extraClip) {
        clipStart.set(i, children.length);
        for (let k = 0; k < 4; k += 1) children.push(f32Bits(rec.extraClip[k]));
      }
    }
    const nodeWords = new Uint32Array(this.nodes.length * NODE_STRIDE_U32);
    for (let i = 0; i < this.nodes.length; i += 1) {
      const rec = this.nodes[i];
      const base = i * NODE_STRIDE_U32;
      nodeWords[base + 0] = rec.parent < 0 ? 0xffffffff : rec.parent >>> 0;
      if (rec.kind === 2) {
        const code = rec.pseudo === '::before' ? 1 : 2;
        const flags = (rec.rect ? 1 : 0)
          | (code << 1)
          | (rec.hasContent ? 8 : 0)
          | (rec.extraClip ? 16 : 0)
          | (rec.pseudoFlags >>> 0);
        nodeWords[base + 1] = rec.extraClip ? clipStart.get(i) >>> 0 : 0;
        nodeWords[base + 2] = rec.extraClip ? 4 : 0;
        nodeWords[base + 7] = flags >>> 0;
      } else {
        nodeWords[base + 1] = childStart[i] >>> 0;
        nodeWords[base + 2] = rec.children.length >>> 0;
        nodeWords[base + 7] = ((rec.rect ? 1 : 0) | ((rec.textPaintRef >>> 0) << 8)) >>> 0;
      }
      nodeWords[base + 3] = rec.nodeId === undefined ? 0xffffffff : (rec.nodeId | 0) >>> 0;
      nodeWords[base + 4] = rec.styleRow >>> 0;
      nodeWords[base + 5] = rec.runRow >>> 0;
      nodeWords[base + 6] = rec.kind >>> 0;
      for (let k = 0; k < 4; k += 1) {
        nodeWords[base + 8 + k] = rec.rect ? f32Bits(rec.rect[k]) : 0;
      }
    }
    const styleWords = new Uint32Array(this.styleRows.length * STYLE_STRIDE_U32);
    for (let i = 0; i < this.styleRows.length; i += 1) {
      styleWords.set(this.styleRows[i], i * STYLE_STRIDE_U32);
    }
    const runWords = new Uint32Array(this.runRows.length * RUN_STRIDE_U32);
    for (let i = 0; i < this.runRows.length; i += 1) {
      runWords.set(this.runRows[i], i * RUN_STRIDE_U32);
    }
    const glyphWords = new Uint32Array(this.glyphRows.length * GLYPH_STRIDE_U32);
    for (let i = 0; i < this.glyphRows.length; i += 1) {
      glyphWords.set(this.glyphRows[i], i * GLYPH_STRIDE_U32);
    }
    const gradientWords = new Uint32Array(this.gradientRows.length * GRADIENT_STRIDE_U32);
    for (let i = 0; i < this.gradientRows.length; i += 1) {
      gradientWords.set(this.gradientRows[i], i * GRADIENT_STRIDE_U32);
    }
    const gradientStopWords = new Uint32Array(this.gradientStopRows.length * GRADIENT_STOP_STRIDE_U32);
    for (let i = 0; i < this.gradientStopRows.length; i += 1) {
      gradientStopWords.set(this.gradientStopRows[i], i * GRADIENT_STOP_STRIDE_U32);
    }
    const transformWords = new Uint32Array(this.transformRows.length * TRANSFORM_STRIDE_U32);
    for (let i = 0; i < this.transformRows.length; i += 1) {
      transformWords.set(this.transformRows[i], i * TRANSFORM_STRIDE_U32);
    }
    return {
      nodes: nodeWords,
      children: Uint32Array.from(children),
      styles: styleWords,
      runs: runWords,
      glyphs: glyphWords,
      gradients: gradientWords,
      gradientStops: gradientStopWords,
      transforms: transformWords,
    };
  }

  buildJsScene() {
    const probe = this.ellipsisProbe || null;
    const jsRunsProvider = (node, ctx) => {
      if (node && node.nodeType === 3 && node.textContent === '\u2026\u2026') {
        if (!probe) return null;
        const origin = ctx && ctx.rect ? ctx.rect : { x: 0, y: 0, w: 0, h: 0 };
        const yRel = probe.yRel ?? 0;
        const w = probe.w ?? 8;
        const h = probe.h ?? 12;
        const advance = probe.advance ?? 10;
        const uvs = probe.uvs ?? [0, 0, 1, 1];
        const textureRef = probe.textureRef ?? 2;
        const color = probe.color ?? undefined;
        return {
          runs: [{
            text: '\u2026\u2026',
            rect: { x: origin.x, y: origin.y, w: advance * 2, h },
            glyphs: [
              { rect: { x: origin.x, y: origin.y + yRel, w, h }, uvs, textureRef, codePoint: 0x2026, ...(color ? { color } : {}) },
              { rect: { x: origin.x + advance, y: origin.y + yRel, w, h }, uvs, textureRef, codePoint: 0x2026, ...(color ? { color } : {}) },
            ],
          }],
        };
      }
      return runsMap.get(node) ?? null;
    };
    const styleMap = new Map();
    const layoutMap = new Map();
    const runsMap = new Map();
    const svgKeyMap = new Map();
    const objects = new Array(this.nodes.length).fill(null);
    const makeNode = (index) => {
      const rec = this.nodes[index];
      let object;
      if (rec.kind === 1) {
        object = {
          nodeType: 3,
          nodeId: rec.nodeId,
          tagName: '#TEXT',
          textContent: rec.textContent,
          childNodes: [],
        };
      } else {
        object = {
          nodeId: rec.nodeId,
          tagName: rec.tagName || 'DIV',
          childNodes: rec.children.filter((c) => this.nodes[c].kind !== 2).map(makeNode),
        };
        if (rec.attributes !== null && rec.attributes !== undefined) {
          object.attributes = rec.attributes instanceof Map
            ? rec.attributes
            : new Map(Object.entries(rec.attributes));
        }
        if (typeof rec.svgKey === 'string' && rec.svgKey !== '') svgKeyMap.set(object, rec.svgKey);
      }
      objects[index] = object;
      styleMap.set(object, rec.jsStyle);
      layoutMap.set(object, rec.rect ? {
        x: rec.rect[0],
        y: rec.rect[1],
        width: rec.rect[2],
        height: rec.rect[3],
        ...(rec.resolvedTransform ? { resolvedTransform: rec.resolvedTransform.slice() } : {}),
        ...(rec.layoutExtra || {}),
      } : null);
      if (rec.kind === 1 && rec.jsRun !== null) runsMap.set(object, rec.jsRun);
      return object;
    };
    const root = makeNode(0);
    const pseudoElements = [];
    for (let i = 0; i < this.nodes.length; i += 1) {
      const rec = this.nodes[i];
      if (rec.kind !== 2) continue;
      pseudoElements.push({
        originNode: objects[rec.parent],
        pseudo: rec.pseudo,
        style: rec.jsStyle,
        layoutBox: rec.rect
          ? { x: rec.rect[0], y: rec.rect[1], w: rec.rect[2], h: rec.rect[3] }
          : null,
        content: rec.textContent,
        order: rec.pseudoOrder,
        ...(rec.extraClip ? {
          clipRect: { x: rec.extraClip[0], y: rec.extraClip[1], w: rec.extraClip[2], h: rec.extraClip[3] },
        } : {}),
        ...(rec.jsRun ? { runs: rec.jsRun.runs } : {}),
      });
    }
    const tables = this.encode();
    const blendRows = new Uint32Array(this.nodes.length * 2);
    for (let i = 0; i < this.nodes.length; i += 1) {
      const pair = this.nodes[i].blendPair || [0, 0];
      blendRows[i * 2] = pair[0] >>> 0;
      blendRows[i * 2 + 1] = pair[1] >>> 0;
    }
    return {
      root,
      viewport: { ...this.viewport },
      styleOf: (node) => styleMap.get(node),
      layoutOf: (node) => layoutMap.get(node) ?? null,
      textRunsProvider: jsRunsProvider,
      sideTables: {
        gradients: this.gradients,
        transforms: this.transforms,
        shadows: this.shadows,
      },
      blendRows,
      resourceMap: this.buildResourceMap(),
      resourcesWords: this.encodeResources(),
      ...(svgKeyMap.size > 0 ? { svgResourceOf: (node) => svgKeyMap.get(node) ?? null } : {}),
      ...(pseudoElements.length > 0 ? { pseudoElements } : {}),
      tables,
    };
  }

}

export async function loadKernel() {
  const bytes = readFileSync(WASM_PATH);
  const module = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(module, {});
  return {
    bytes,
    module,
    imports: WebAssembly.Module.imports(module),
    exports: WebAssembly.Module.exports(module),
    wasm: instance.exports,
  };
}

function stageTables(kernel, tables) {
  const totalWords = tables.reduce((sum, words) => sum + words.length, 0);
  if (totalWords === 0) return tables.map(() => 0);
  const bytes = totalWords * 4;
  if (bytes > STAGING_MAX_BYTES) {
    throw new Error(`staged tables need ${bytes} bytes, above the ${STAGING_MAX_BYTES}-byte staging cap`);
  }
  const basePtr = kernel.wasm.air_render_input_ensure_capacity(bytes);
  if (!basePtr) throw new Error('air_render_input_ensure_capacity returned null');
  const view = new Uint32Array(kernel.wasm.memory.buffer, basePtr, totalWords);
  const pointers = [];
  let offsetWords = 0;
  for (const words of tables) {
    if (words.length > 0) {
      view.set(words, offsetWords);
      pointers.push(basePtr + offsetWords * 4);
    } else {
      pointers.push(0);
    }
    offsetWords += words.length;
  }
  return pointers;
}

export function runKernelTables(kernel, viewport, tables, options = {}) {
  const e = kernel.wasm;
  const handle = e.air_render_session_new();
  if (!handle) throw new Error('session_new failed');
  const statuses = {};
  statuses.viewport = e.air_render_set_viewport(
    handle,
    viewport.width,
    viewport.height,
    viewport.dpr,
    viewport.scrollX,
    viewport.scrollY,
  );
  const [nodesPtr, childrenPtr] = stageTables(kernel, [tables.nodes, tables.children]);
  statuses.tree = e.air_render_set_tree(
    handle,
    nodesPtr,
    tables.nodes.length,
    childrenPtr,
    tables.children.length,
  );
  const [stylesPtr] = stageTables(kernel, [tables.styles]);
  statuses.styles = e.air_render_set_styles(handle, stylesPtr, tables.styles.length);
  const [runsPtr, glyphsPtr] = stageTables(kernel, [tables.runs, tables.glyphs]);
  statuses.text = e.air_render_set_text(
    handle,
    runsPtr,
    tables.runs.length,
    glyphsPtr,
    tables.glyphs.length,
  );
  const gradRows = tables.gradients ?? new Uint32Array(0);
  const gradStops = tables.gradientStops ?? new Uint32Array(0);
  const [gradientsPtr, gradientStopsPtr] = stageTables(kernel, [gradRows, gradStops]);
  statuses.gradients = e.air_render_set_gradients(
    handle,
    gradientsPtr,
    gradRows.length,
    gradientStopsPtr,
    gradStops.length,
  );
  const transformRows = tables.transforms ?? new Uint32Array(0);
  const [transformsPtr] = stageTables(kernel, [transformRows]);
  statuses.transforms = e.air_render_set_transforms(handle, transformsPtr, transformRows.length);
  if (options.ust1Words) {
    if (typeof e.air_render_set_side_tables !== 'function') {
      throw new Error('kernel wasm does not export air_render_set_side_tables (abi-v2 feature off)');
    }
    const [ust1Ptr] = stageTables(kernel, [options.ust1Words]);
    statuses.sideTables = e.air_render_set_side_tables(handle, ust1Ptr, options.ust1Words.length);
  }
  if (options.blendRows) {
    if (typeof e.air_render_set_blend !== 'function') {
      throw new Error('kernel wasm does not export air_render_set_blend (abi-v4 feature off)');
    }
    const [blendPtr] = stageTables(kernel, [options.blendRows]);
    statuses.blend = e.air_render_set_blend(handle, blendPtr, options.blendRows.length / 2);
  }
  if (options.resourcesWords) {
    if (typeof e.air_render_set_resources !== 'function') {
      throw new Error('kernel wasm does not export air_render_set_resources (abi-v5 feature off)');
    }
    const [resPtr] = stageTables(kernel, [options.resourcesWords]);
    statuses.resources = e.air_render_set_resources(handle, resPtr, options.resourcesWords.length / 16);
  }
  if (options.context) {
    if (typeof e.air_render_set_context !== 'function') {
      throw new Error('kernel wasm does not export air_render_set_context (abi-v6 feature off)');
    }
    statuses.context = e.air_render_set_context(
      handle,
      options.context.rootFontSize ?? 16,
      options.context.maxGradientRepeatTiles ?? 512,
    );
  }
  if (options.clipRefboxRows) {
    if (typeof e.air_render_set_clip_refbox !== 'function') {
      throw new Error('kernel wasm does not export air_render_set_clip_refbox (abi-v8 feature off)');
    }
    const [refboxPtr] = stageTables(kernel, [options.clipRefboxRows]);
    statuses.clipRefbox = e.air_render_set_clip_refbox(
      handle,
      refboxPtr,
      options.clipRefboxRows.length / 16,
    );
  }
  statuses.build = e.air_render_build(handle);
  const itemCount = e.air_render_item_count(handle);
  const instanceCount = e.air_render_instance_count(handle);
  const batchCount = e.air_render_batch_count(handle);
  let items = new Float32Array(0);
  if (itemCount > 0) {
    const ptr = e.air_render_items_ptr(handle);
    items = new Float32Array(e.memory.buffer, ptr, itemCount * ITEM_STRIDE_FLOATS).slice();
  }
  let itemMatrices = new Float32Array(0);
  if (itemCount > 0) {
    const ptr = e.air_render_item_matrices_ptr(handle);
    itemMatrices = new Float32Array(
      e.memory.buffer,
      ptr,
      itemCount * ITEM_MATRIX_STRIDE_FLOATS,
    ).slice();
  }
  let instances = new Float32Array(0);
  if (instanceCount > 0) {
    const ptr = e.air_render_instances_ptr(handle);
    instances = new Float32Array(e.memory.buffer, ptr, instanceCount * INSTANCE_STRIDE_FLOATS).slice();
  }
  let batches = new Uint32Array(0);
  if (batchCount > 0) {
    const ptr = e.air_render_batches_ptr(handle);
    batches = new Uint32Array(e.memory.buffer, ptr, batchCount * BATCH_STRIDE_U32).slice();
  }
  const gradTableLen = e.air_render_grad_table_len(handle);
  let gradTableData = new Float32Array(0);
  if (gradTableLen > 0) {
    const ptr = e.air_render_grad_table_ptr(handle);
    gradTableData = new Float32Array(e.memory.buffer, ptr, gradTableLen).slice();
  }
  const gradTable = {
    present: e.air_render_grad_table_present(handle) === 1,
    len: gradTableLen,
    width: e.air_render_grad_table_width(handle),
    stopCount: e.air_render_grad_table_stop_count(handle),
    usedTexels: e.air_render_grad_table_used_texels(handle),
    version: e.air_render_grad_table_version(handle),
    data: gradTableData,
  };
  let textShadows = new Float32Array(0);
  let textShadowCount = 0;
  if (typeof e.air_render_text_shadow_count === 'function') {
    textShadowCount = e.air_render_text_shadow_count(handle);
    if (textShadowCount > 0) {
      const tsPtr = e.air_render_text_shadow_ptr(handle);
      textShadows = new Float32Array(e.memory.buffer, tsPtr, textShadowCount * 8).slice();
    }
  }
  let drawItemCount = 0;
  let drawItems = new Uint32Array(0);
  if (typeof e.air_render_draw_item_count === 'function') {
    drawItemCount = e.air_render_draw_item_count(handle);
    if (drawItemCount > 0) {
      const dPtr = e.air_render_draw_items_ptr(handle);
      drawItems = new Uint32Array(e.memory.buffer, dPtr, drawItemCount).slice();
    }
  }
  let clipTable = null;
  if (typeof e.air_render_clip_table_len === 'function') {
    const clipLen = e.air_render_clip_table_len(handle);
    if (clipLen > 0) {
      const cPtr = e.air_render_clip_table_ptr(handle);
      clipTable = {
        len: clipLen,
        width: e.air_render_clip_table_width(handle),
        height: e.air_render_clip_table_height(handle),
        data: new Float32Array(e.memory.buffer, cPtr, clipLen).slice(),
      };
    }
  }
  let protocolError = '';
  const peLen = e.air_render_protocol_error_len(handle);
  if (peLen > 0) {
    const pePtr = e.air_render_protocol_error_ptr(handle);
    protocolError = new TextDecoder().decode(new Uint8Array(e.memory.buffer, pePtr, peLen).slice());
  }
  // M297 abi-v4 tables (present only when the abi-v4 exports are compiled in).
  let groupCount = 0;
  let groups = new Float32Array(0);
  let groupStride = 0;
  if (typeof e.air_render_group_count === 'function') {
    groupCount = e.air_render_group_count(handle);
    groupStride = e.air_render_group_stride_floats();
    if (groupCount > 0) {
      const gPtr = e.air_render_group_ptr(handle);
      groups = new Float32Array(e.memory.buffer, gPtr, groupCount * groupStride).slice();
    }
  }
  let filterStateCount = 0;
  let filterStates = new Float32Array(0);
  let filterStateStride = 0;
  if (typeof e.air_render_filter_state_count === 'function') {
    filterStateCount = e.air_render_filter_state_count(handle);
    filterStateStride = e.air_render_filter_state_stride_floats();
    if (filterStateCount > 0) {
      const p = e.air_render_filter_state_ptr(handle);
      filterStates = new Float32Array(e.memory.buffer, p, filterStateCount * filterStateStride).slice();
    }
  }
  let filterStepCount = 0;
  let filterSteps = new Float32Array(0);
  let filterStepStride = 0;
  if (typeof e.air_render_filter_step_count === 'function') {
    filterStepCount = e.air_render_filter_step_count(handle);
    filterStepStride = e.air_render_filter_step_stride_floats();
    if (filterStepCount > 0) {
      const p = e.air_render_filter_step_ptr(handle);
      filterSteps = new Float32Array(e.memory.buffer, p, filterStepCount * filterStepStride).slice();
    }
  }
  let filterFunctionCount = 0;
  let filterFunctions = new Float32Array(0);
  let filterFunctionStride = 0;
  if (typeof e.air_render_filter_function_count === 'function') {
    filterFunctionCount = e.air_render_filter_function_count(handle);
    filterFunctionStride = e.air_render_filter_function_stride_floats();
    if (filterFunctionCount > 0) {
      const p = e.air_render_filter_function_ptr(handle);
      filterFunctions = new Float32Array(e.memory.buffer, p, filterFunctionCount * filterFunctionStride).slice();
    }
  }
  // M415 abi-v9 filter matrix table (present only under abi-v9).
  let filterMatrixCount = 0;
  let filterMatrices = new Float32Array(0);
  let filterMatrixStride = 0;
  if (typeof e.air_render_filter_matrix_count === 'function') {
    filterMatrixCount = e.air_render_filter_matrix_count(handle);
    filterMatrixStride = e.air_render_filter_matrix_stride_floats();
    if (filterMatrixCount > 0) {
      const p = e.air_render_filter_matrix_ptr(handle);
      filterMatrices = new Float32Array(e.memory.buffer, p, filterMatrixCount * filterMatrixStride).slice();
    }
  }
  // M478 abi-v11 per-step filter matrix table (present only under abi-v11).
  let filterStepMatrixCount = 0;
  let filterStepMatrices = new Float32Array(0);
  let filterStepMatrixStride = 0;
  if (typeof e.air_render_filter_step_matrix_count === 'function') {
    filterStepMatrixCount = e.air_render_filter_step_matrix_count(handle);
    filterStepMatrixStride = e.air_render_filter_step_matrix_stride_floats();
    if (filterStepMatrixCount > 0) {
      const p = e.air_render_filter_step_matrix_ptr(handle);
      filterStepMatrices = new Float32Array(e.memory.buffer, p, filterStepMatrixCount * filterStepMatrixStride).slice();
    }
  }
  // M378 abi-v6 background-layer info table (present only under abi-v6).
  let bgLayerInfoCount = 0;
  let bgLayerInfo = new Float32Array(0);
  let bgLayerInfoStride = 0;
  if (typeof e.air_render_bg_layer_info_count === 'function') {
    bgLayerInfoCount = e.air_render_bg_layer_info_count(handle);
    bgLayerInfoStride = e.air_render_bg_layer_info_stride_floats();
    if (bgLayerInfoCount > 0) {
      const p = e.air_render_bg_layer_info_ptr(handle);
      bgLayerInfo = new Float32Array(e.memory.buffer, p, bgLayerInfoCount * bgLayerInfoStride).slice();
    }
  }
  // M424 abi-v10 background-layer geometry table (present only under abi-v10).
  let bgGeometryCount = 0;
  let bgGeometry = new Float32Array(0);
  let bgGeometryStride = 0;
  if (typeof e.air_render_bg_geometry_count === 'function') {
    bgGeometryCount = e.air_render_bg_geometry_count(handle);
    bgGeometryStride = e.air_render_bg_geometry_stride_floats();
    if (bgGeometryCount > 0) {
      const p = e.air_render_bg_geometry_ptr(handle);
      bgGeometry = new Float32Array(e.memory.buffer, p, bgGeometryCount * bgGeometryStride).slice();
    }
  }
  // M335 abi-v5 S2d image-item descriptor table (present only under abi-v5).
  let imageItemCount = 0;
  let imageItems = new Float32Array(0);
  let imageItemStride = 0;
  if (typeof e.air_render_image_item_count === 'function') {
    imageItemCount = e.air_render_image_item_count(handle);
    imageItemStride = e.air_render_image_item_stride_floats();
    if (imageItemCount > 0) {
      const p = e.air_render_image_item_ptr(handle);
      imageItems = new Float32Array(e.memory.buffer, p, imageItemCount * imageItemStride).slice();
    }
  }
  // M381 abi-v7 S2i Stage B per-item instance-range table (present only under abi-v7).
  let itemInstanceRangeCount = 0;
  let itemInstanceRanges = new Uint32Array(0);
  let itemInstanceRangeStride = 0;
  if (typeof e.air_render_item_instance_range_count === 'function') {
    itemInstanceRangeCount = e.air_render_item_instance_range_count(handle);
    itemInstanceRangeStride = e.air_render_item_instance_range_stride_u32();
    if (itemInstanceRangeCount > 0) {
      const p = e.air_render_item_instance_range_ptr(handle);
      itemInstanceRanges = new Uint32Array(
        e.memory.buffer, p, itemInstanceRangeCount * itemInstanceRangeStride,
      ).slice();
    }
  }
  return {
    handle,
    itemInstanceRangeCount,
    itemInstanceRanges,
    itemInstanceRangeStride,
    statuses,
    protocolError,
    status: statuses.build,
    bgLayerInfoCount,
    bgLayerInfo,
    bgLayerInfoStride,
    bgGeometryCount,
    bgGeometry,
    bgGeometryStride,
    imageItemCount,
    imageItems,
    imageItemStride,
    itemCount,
    instanceCount,
    batchCount,
    items,
    itemMatrices,
    instances,
    batches,
    gradTable,
    textShadowCount,
    textShadows,
    drawItemCount,
    drawItems,
    clipTable,
    groupCount,
    groups,
    groupStride,
    filterStateCount,
    filterStates,
    filterStateStride,
    filterStepCount,
    filterSteps,
    filterStepStride,
    filterFunctionCount,
    filterFunctions,
    filterFunctionStride,
    filterMatrixCount,
    filterMatrices,
    filterMatrixStride,
    filterStepMatrixCount,
    filterStepMatrices,
    filterStepMatrixStride,
    planVersion: e.air_render_plan_version(handle),
    lastStatus: e.air_render_last_status(handle),
    unsupportedFeature: e.air_render_unsupported_feature(handle),
    unsupportedNode: e.air_render_unsupported_node(handle),
  };
}

export function runKernelScene(kernel, scene) {
  return runKernelTables(kernel, scene.viewport, scene.tables);
}

export { stageTables };

function sliceAt(row, offset, length) {
  return Array.from(row.subarray(offset, offset + length));
}

export function decodeItemRows(items) {
  const count = items.length / ITEM_STRIDE_FLOATS;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const row = items.subarray(i * ITEM_STRIDE_FLOATS, (i + 1) * ITEM_STRIDE_FLOATS);
    out.push({
      kind: row[ITEM_OFF.KIND],
      role: row[ITEM_OFF.ROLE],
      nodeId: row[ITEM_OFF.NODE_ID],
      rect: sliceAt(row, ITEM_OFF.RECT, 4),
      radius: sliceAt(row, ITEM_OFF.RADIUS, 4),
      radiusY: row[ITEM_OFF.RADIUS_Y_PRESENT] ? sliceAt(row, ITEM_OFF.RADIUS_Y, 4) : null,
      color: sliceAt(row, ITEM_OFF.COLOR, 4),
      borderColor: sliceAt(row, ITEM_OFF.BORDER_COLOR, 4),
      borderWidth: row[ITEM_OFF.BORDER_WIDTH],
      clipRect: row[ITEM_OFF.CLIP_PRESENT] ? sliceAt(row, ITEM_OFF.CLIP_RECT, 4) : null,
      textureRef: row[ITEM_OFF.TEXTURE_REF_PRESENT] ? row[ITEM_OFF.TEXTURE_REF] : null,
      texOrAtlasPage: row[ITEM_OFF.TEX_PAGE],
      glyphUvs: row[ITEM_OFF.GLYPH_UVS_PRESENT] ? sliceAt(row, ITEM_OFF.GLYPH_UVS, 4) : null,
      uvRect: row[ITEM_OFF.UV_RECT_PRESENT] ? sliceAt(row, ITEM_OFF.UV_RECT, 4) : null,
      auxHandle: row[ITEM_OFF.AUX_HANDLE],
      flags: row[ITEM_OFF.FLAGS],
      opacity: row[ITEM_OFF.OPACITY],
      extra: sliceAt(row, ITEM_OFF.EXTRA, 4),
      borderWidths: row[ITEM_OFF.BORDER_WIDTHS_PRESENT] ? sliceAt(row, ITEM_OFF.BORDER_WIDTHS, 4) : null,
      aExtra: row[ITEM_OFF.A_EXTRA_PRESENT] ? sliceAt(row, ITEM_OFF.A_EXTRA, 4) : null,
      borderStyle: row[ITEM_OFF.BORDER_STYLE_PRESENT] ? row[ITEM_OFF.BORDER_STYLE] : null,
      textStroke: row[ITEM_OFF.TEXT_STROKE_PRESENT]
        ? { width: row[ITEM_OFF.TEXT_STROKE_WIDTH], color: sliceAt(row, ITEM_OFF.TEXT_STROKE_COLOR, 4) }
        : null,
      pseudo: row[ITEM_OFF.PSEUDO],
      placeholder: row[ITEM_OFF.PLACEHOLDER],
      textMeta: row[ITEM_OFF.TEXT_META],
      textMeta2: row[ITEM_OFF.TEXT_META2],
    });
  }
  return out;
}

export function decodeItemMatrixRows(itemMatrices) {
  const count = itemMatrices.length / ITEM_MATRIX_STRIDE_FLOATS;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const row = itemMatrices.subarray(i * ITEM_MATRIX_STRIDE_FLOATS, (i + 1) * ITEM_MATRIX_STRIDE_FLOATS);
    out.push({
      matrix: sliceAt(row, ITEM_MATRIX_OFF.MATRIX, 6),
      origin: sliceAt(row, ITEM_MATRIX_OFF.ORIGIN, 2),
    });
  }
  return out;
}

export function decodeBatchRows(batches) {
  const count = batches.length / BATCH_STRIDE_U32;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const base = i * BATCH_STRIDE_U32;
    out.push({
      firstInstance: batches[base + BATCH_OFF.FIRST_INSTANCE],
      instanceCount: batches[base + BATCH_OFF.INSTANCE_COUNT],
      kind: batches[base + BATCH_OFF.KIND] | 0,
      texturePage: batches[base + BATCH_OFF.TEXTURE_PAGE] | 0,
      hasGradient: batches[base + BATCH_OFF.HAS_GRADIENT] === 1,
      hasClipPath: batches[base + BATCH_OFF.HAS_CLIP_PATH] === 1,
      byteOffset: batches[base + BATCH_OFF.BYTE_OFFSET],
      byteLength: batches[base + BATCH_OFF.BYTE_LENGTH],
    });
  }
  return out;
}

const ROLE_BY_NAME = Object.freeze({ background: 1, border: 2, glyph: 3, gradient: 4, shadow: 5, 'backdrop-blur': 6, filter: 7, 'pseudo-content': 8, 'text-decoration': 9, selection: 10, 'group-open': 11, 'group-close': 12, 'background-image': 13, image: 14, svg: 15 });

/** M297 abi-v4 blend code table (JS `LINEAR_BLEND_ID_BY_MODE` order + plus-lighter 16). */
export const BLEND_CODE_BY_MODE = Object.freeze({
  normal: 0,
  multiply: 1,
  screen: 2,
  overlay: 3,
  darken: 4,
  lighten: 5,
  'color-dodge': 6,
  'color-burn': 7,
  'hard-light': 8,
  'soft-light': 9,
  difference: 10,
  exclusion: 11,
  hue: 12,
  saturation: 13,
  color: 14,
  luminosity: 15,
  'plus-lighter': 16,
});
export const BLEND_MODE_BY_CODE = Object.freeze(
  Object.fromEntries(Object.entries(BLEND_CODE_BY_MODE).map(([mode, code]) => [code, mode])),
);
export const ISOLATION_CODE_BY_KEYWORD = Object.freeze({ auto: 0, isolate: 1 });
export const GROUP_STRIDE_FLOATS = 12;
export const FILTER_STATE_STRIDE_FLOATS = 8;
export const FILTER_STEP_STRIDE_FLOATS = 4;
export const FILTER_FUNCTION_STRIDE_FLOATS = 12;
export const FILTER_KIND_NAME_BY_CODE = Object.freeze({
  1: 'blur',
  2: 'brightness',
  3: 'contrast',
  4: 'grayscale',
  5: 'invert',
  6: 'opacity',
  7: 'saturate',
  8: 'sepia',
  9: 'hue-rotate',
  10: 'url',
  11: 'drop-shadow',
});

export function blendPairForStyle(style) {
  if (!style || typeof style !== 'object') return [0, 0];
  const mixRaw = style.mixBlendMode;
  const mix = typeof mixRaw === 'string' ? mixRaw.trim().toLowerCase() : 'normal';
  const blendCode = BLEND_CODE_BY_MODE[mix === '' ? 'normal' : mix];
  const isoRaw = style.isolation;
  const iso = typeof isoRaw === 'string' ? isoRaw.trim().toLowerCase() : 'auto';
  const isolationCode = ISOLATION_CODE_BY_KEYWORD[iso === '' ? 'auto' : iso];
  if (blendCode === undefined || isolationCode === undefined) {
    throw new Error(`unsupported blend/isolation keyword: ${String(mixRaw)} / ${String(isoRaw)}`);
  }
  return [blendCode >>> 0, isolationCode >>> 0];
}

const JS_DECO_LINE_CODE = Object.freeze({ underline: 1, overline: 2, 'line-through': 3 });
const JS_DECO_STYLE_CODE = Object.freeze({ solid: 0, double: 1, dotted: 2, dashed: 3, wavy: 4 });

function jsItemTextMeta(item) {
  if (item.role === 'text-decoration') {
    const rec = item.textDecoration || {};
    const line = JS_DECO_LINE_CODE[rec.line] ?? 0;
    const style = JS_DECO_STYLE_CODE[rec.style] ?? 0;
    return (TEXT_META.DECORATION | (line << TEXT_META.DECO_LINE_SHIFT) | (style << TEXT_META.DECO_STYLE_SHIFT)) >>> 0;
  }
  if (item.role === 'selection') return TEXT_META.SELECTION;
  if (item.kind === 5) {
    let meta = 0;
    if (item.selected === true) meta |= TEXT_META.SELECTED;
    if (item.ellipsis === true) meta |= TEXT_META.ELLIPSIS;
    if (item.textGradient) meta |= TEXT_META.TEXT_GRADIENT;
    return meta >>> 0;
  }
  return 0;
}

function roundDeep(value) {
  if (Array.isArray(value)) return value.map(roundDeep);
  if (typeof value === 'number') return Math.fround(value);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = roundDeep(value[key]);
    return out;
  }
  return value;
}

/**
 * Project one JS plan item (from `buildRenderPlan`) onto the fields the Rust
 * item table carries, rounding numbers to f32 (the item row stores f32).
 */
export function projectJsItem(item) {
  return roundDeep({
    kind: item.kind,
    role: ROLE_BY_NAME[item.role] ?? 0,
    nodeId: item.nodeId,
    rect: item.rect,
    radius: item.radius,
    radiusY: item.radiusY ?? null,
    color: item.color,
    borderColor: item.borderColor,
    borderWidth: item.borderWidth,
    clipRect: item.clipRect ?? null,
    textureRef: item.textureRef ?? null,
    texOrAtlasPage: item.texOrAtlasPage,
    glyphUvs: item.glyphUvs ?? null,
    uvRect: item.uvRect ?? null,
    auxHandle: item.auxHandle,
    flags: item.flags,
    opacity: item.opacity,
    extra: item.extra,
    borderWidths: item.borderWidths ?? null,
    aExtra: item.aExtra ?? null,
    borderStyle: item.borderStyle ?? null,
    textStroke: item.textStroke ? { width: item.textStroke.width, color: item.textStroke.color } : null,
    pseudo: item.pseudo === '::before' ? 1 : (item.pseudo === '::after' ? 2 : 0),
    placeholder: item.placeholder === true ? 1 : 0,
    textMeta: jsItemTextMeta(item),
    textMeta2: 0,
  });
}

/**
 * Project one JS plan item's transform onto the 8-float kernel item matrix row
 * (`[...aMatLoc1, ...aMatLoc2]` of `renderPlanItemToInstanceFields`, f32).
 */
export function projectJsItemMatrix(item) {
  const fields = renderPlanItemToInstanceFields(item);
  return [...fields.aMatLoc1, ...fields.aMatLoc2].map((v) => {
    const f = Math.fround(v);
    return f === 0 ? 0 : f;
  });
}

export function projectJsBatch(batch) {
  return {
    firstInstance: batch.firstInstance,
    instanceCount: batch.count,
    kind: batch.kind | 0,
    texturePage: batch.texturePage | 0,
    hasGradient: batch.hasGradient === true,
    hasClipPath: batch.hasClipPath === true,
    byteOffset: batch.byteOffset,
    byteLength: batch.byteLength,
  };
}

export { bitsToF32 };

const ROLE_NAME_BY_CODE = Object.freeze({
  1: 'background', 2: 'border', 3: 'glyph', 4: 'gradient', 5: 'shadow', 6: 'backdrop-blur',
  7: 'filter', 8: 'pseudo-content', 9: 'text-decoration', 10: 'selection', 11: 'group-open',
  12: 'group-close', 13: 'background-image', 14: 'image', 15: 'svg',
});
const DECO_LINE_NAME_BY_CODE = ['underline', 'underline', 'overline', 'line-through'];
const DECO_STYLE_NAME_BY_CODE = ['solid', 'double', 'dotted', 'dashed', 'wavy'];

let referenceKernel = null;
function getReferenceKernel() {
  if (referenceKernel === null) {
    const bytes = readFileSync(WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    referenceKernel = { module, wasm: new WebAssembly.Instance(module, {}).exports };
  }
  return referenceKernel;
}

function decodeKernelPlan(kr, viewport) {
  const rawItems = decodeItemRows(kr.items);
  const matrixRows = decodeItemMatrixRows(kr.itemMatrices);
  const items = rawItems.map((row, i) => {
    const item = {
      kind: row.kind,
      role: ROLE_NAME_BY_CODE[row.role] || 'background',
      nodeId: row.nodeId,
      rect: row.rect,
      radius: row.radius,
      radiusY: row.radiusY,
      color: row.color,
      borderColor: row.borderColor,
      borderWidth: row.borderWidth,
      clipRect: row.clipRect,
      textureRef: row.textureRef,
      texOrAtlasPage: row.texOrAtlasPage,
      glyphUvs: row.glyphUvs,
      uvRect: row.uvRect,
      auxHandle: row.auxHandle,
      flags: row.flags,
      opacity: row.opacity,
      extra: row.extra,
      borderWidths: row.borderWidths,
      aExtra: row.aExtra,
      borderStyle: row.borderStyle,
      textStroke: row.textStroke,
    };
    if (matrixRows[i]) {
      item.matrix = matrixRows[i].matrix.slice();
      item.originPx = matrixRows[i].origin.slice();
    }
    const meta = row.textMeta | 0;
    if (item.role === 'text-decoration') {
      const lineCode = (meta >> TEXT_META.DECO_LINE_SHIFT) & 0x7;
      const styleCode = (meta >> TEXT_META.DECO_STYLE_SHIFT) & 0x7;
      item.textDecoration = {
        line: DECO_LINE_NAME_BY_CODE[lineCode] || 'underline',
        style: DECO_STYLE_NAME_BY_CODE[styleCode] || 'solid',
      };
    } else if (item.role === 'selection') {
      item.selectionStyle = { color: item.color.slice() };
    } else if (row.kind === 5) {
      if ((meta & TEXT_META.SELECTED) !== 0) item.selected = true;
      if ((meta & TEXT_META.ELLIPSIS) !== 0) item.ellipsis = true;
      if ((meta & TEXT_META.TEXT_GRADIENT) !== 0) item.textGradient = {};
    }
    if (row.pseudo === 1) item.pseudo = '::before';
    else if (row.pseudo === 2) item.pseudo = '::after';
    if (row.placeholder === 1) item.placeholder = true;
    return item;
  });
  let gradTable = null;
  if (kr.gradTable && kr.gradTable.present) {
    gradTable = {
      data: kr.gradTable.data,
      width: kr.gradTable.width,
      height: 1,
      usedTexels: kr.gradTable.usedTexels,
      texelCount: kr.gradTable.usedTexels,
      stopCount: kr.gradTable.stopCount,
      version: kr.gradTable.version,
      texelsPerStop: 2,
      floatsPerStop: 8,
    };
  }
  return { items, gradTable, viewport: { ...viewport }, itemCount: items.length };
}

/**
 * Build the JS-side reference plan from the live kernel's own decoded output:
 * the committed render-plan kernel runs the scene's staged tables, this module
 * decodes the kernel item/matrix rows into JS plan items, and the live
 * `packRenderPlan` / `groupInstances` pack and group the result.
 */
export function buildReference(scene) {
  const kernel = getReferenceKernel();
  const kr = runKernelTables(kernel, scene.viewport, scene.tables, scene.options || {});
  kernel.wasm.air_render_session_free(kr.handle);
  const plan = decodeKernelPlan(kr, scene.viewport);
  const packed = packRenderPlan(plan);
  const grouped = groupInstances(packed.buffer, packed.instanceCount);
  return { plan, packed, grouped };
}

export function assertGradTableParity(kernel, jsGradTable, label) {
  if (!jsGradTable) {
    assert.equal(kernel.gradTable.present, false, `${label}: grad table absent`);
    assert.equal(kernel.gradTable.len, 0, `${label}: grad table len 0`);
    assert.equal(kernel.gradTable.width, 0, `${label}: grad table width 0`);
    assert.equal(kernel.gradTable.stopCount, 0, `${label}: grad table stopCount 0`);
    assert.equal(kernel.gradTable.usedTexels, 0, `${label}: grad table usedTexels 0`);
    assert.equal(kernel.gradTable.version, 0, `${label}: grad table version 0`);
    return;
  }
  assert.equal(kernel.gradTable.present, true, `${label}: grad table present`);
  assert.equal(jsGradTable.height, 1, `${label}: JS grad table height`);
  assert.equal(jsGradTable.texelsPerStop, 2, `${label}: JS grad table texelsPerStop`);
  assert.equal(jsGradTable.floatsPerStop, 8, `${label}: JS grad table floatsPerStop`);
  assert.equal(kernel.gradTable.width, jsGradTable.width, `${label}: grad table width`);
  assert.equal(kernel.gradTable.stopCount, jsGradTable.stopCount, `${label}: grad table stopCount`);
  assert.equal(kernel.gradTable.usedTexels, jsGradTable.usedTexels, `${label}: grad table usedTexels`);
  assert.equal(kernel.gradTable.version, jsGradTable.version, `${label}: grad table version`);
  assert.equal(kernel.gradTable.len, jsGradTable.data.length, `${label}: grad table float length`);
  assert.equal(kernel.gradTable.len, kernel.gradTable.width * 4, `${label}: width*4 == len`);
  assert.equal(kernel.gradTable.usedTexels, kernel.gradTable.stopCount * 2, `${label}: stopCount*2 == usedTexels`);
  assert.deepEqual(
    Array.from(kernel.gradTable.data),
    Array.from(jsGradTable.data),
    `${label}: grad table data parity`,
  );
}

export function assertParity(scene, kernel, label) {
  const { plan, packed, grouped } = buildReference(scene);
  assert.equal(
    kernel.status,
    0,
    `${label}: kernel build status ${kernel.status} (feature=${kernel.unsupportedFeature}, node=${kernel.unsupportedNode}, error=${kernel.protocolError})`,
  );
  assert.equal(kernel.itemCount, plan.items.length, `${label}: item count`);
  assert.equal(kernel.instanceCount, plan.items.length, `${label}: instance count`);
  assert.deepEqual(
    decodeItemRows(kernel.items),
    plan.items.map(projectJsItem),
    `${label}: item row parity`,
  );
  assert.equal(
    kernel.itemMatrices.length,
    plan.items.length * ITEM_MATRIX_STRIDE_FLOATS,
    `${label}: item matrix table length`,
  );
  assert.deepEqual(
    decodeItemMatrixRows(kernel.itemMatrices),
    plan.items.map((item) => {
      const row = projectJsItemMatrix(item);
      return { matrix: row.slice(0, 6), origin: row.slice(6, 8) };
    }),
    `${label}: item matrix / origin table parity`,
  );
  const expectedInstances = new Uint8Array(
    packed.buffer.buffer,
    packed.buffer.byteOffset,
    packed.buffer.byteLength,
  );
  const actualInstances = new Uint8Array(
    kernel.instances.buffer,
    kernel.instances.byteOffset,
    kernel.instances.byteLength,
  );
  assert.equal(actualInstances.length, expectedInstances.length, `${label}: instance byte length`);
  assert.deepEqual(
    Array.from(actualInstances),
    Array.from(expectedInstances),
    `${label}: instance buffer byte parity`,
  );
  assert.deepEqual(
    decodeBatchRows(kernel.batches),
    grouped.batches.map(projectJsBatch),
    `${label}: batch parity`,
  );
  assertGradTableParity(kernel, plan.gradTable, label);
  return { plan, packed, grouped, kernel };
}

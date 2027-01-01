import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';
import { normalizeTransformOriginRecord } from '../../src/air-runtime/render-plan-style.mjs';
import {
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan-pack.mjs';
import {
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  VISIBILITY,
} from '../../src/air-contracts/style-contract.mjs';
import {
  decodeRowOverrides,
  encodeKey1Keyframes,
  isAnimKernelAdapterError,
  keyframesFromLookup,
  packUst1SideTables,
  pseudoCodeOf,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  NODE_FLAGS,
} from '../../src/air-contracts/abi.mjs';
import {
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  SVG_NS,
} from '../../src/air-vnode/helpers.mjs';
import {
  OBJECT_FIT,
  attachStyleV2Meta,
  backdropBlurFromFilterChain,
  clamp01,
  copyStyleV2Meta,
  finiteOr,
  formatFontFamilyList,
  isStyleRecordV2Row,
  isStyleRecordV2Words,
  meaningfulFontVariantNumeric,
  normalizeColor4,
  parseFontFamilyList,
  parseFontFamilyName,
  styleV2MetaOf,
  v2AnimationStyleFromRow,
  v2RowState,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  RENDER_PLAN_DEFAULT_ROOT_FONT_SIZE as DEFAULT_ROOT_FONT_SIZE,
  DEFAULT_UV,
  IDENTITY_MATRIX,
  MAX_DEPTH,
  TRANSPARENT,
  ZERO4,
  childrenOf,
  cloneExtraValue,
  exactInt,
  intersectScreenClip,
  isStyleRecord,
  normalizeMatrix,
  normalizeRect,
  numericHandle,
  resolveStyleGradientRaw,
  resolveStyleShadowSide,
  resolveStyleTransformSide,
} from '../../src/air-runtime/render-plan-base.mjs';
import {
  AIR_PLAN_ANIMATION_META,
  AIR_PLAN_TRANSITION_META,
  AIR_RUNTIME_GLYPHS_UNAVAILABLE,
  GROUP_ROLE_CLOSE,
  GROUP_ROLE_OPEN,
  collectFilterItems,
  collectGroupItems,
  createDrawRenderPlan,
  createGlyphsUnavailableError,
  isBackdropBlurRenderItem,
  isFilterRenderItem,
  isGroupRenderItem,
} from '../../src/air-runtime/render-plan-view.mjs';
import {
  DEFAULT_SELECTION_STYLE,
  ELLIPSIS_CODE_POINT,
  ELLIPSIS_PROBE_NODE_ID,
  ELLIPSIS_PROBE_TEXT,
  allowsSoftWrapKeyword,
  buildElementFilterState,
  cloneFilterState,
  mergeV2HostExtrasFields,
  cloneSelectionStyle,
  cloneTextDecoration,
  decorationMetaOf,
  defaultNormalizedStyle,
  glyphCodePointOf,
  isSupportedMixBlendModeKeyword,
  naturalSizeOf,
  normalizeBackgroundClip,
  normalizeBoxExtras,
  normalizeBoxShadows,
  normalizeFilterChain,
  normalizeSelectionStyle,
  normalizeStyle,
  normalizeTextDecoration,
  normalizeTextFillColor,
  normalizeTextOverflow,
  normalizeTextRuns,
  normalizeTextShadowLayers,
  normalizeTextStrokeRecord,
  normalizeViewport,
  resolveBlendIsolationForStyle,
  resolveBoxRadii,
  resolveDecorationForPaint,
  resolveFontFamilyCss,
  resolveFontFamilyList,
  resolveFontFamilyName,
  resolveObjectFitGeometry,
  resolveResource,
  resolveStyleBackgroundImage,
  sameRadii4,
  selectionFlagsForRun,
  selectionSegmentsForRun,
  textDecorationBars,
  truncateRunGlyphs,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  PSEUDO_BEFORE,
  PSEUDO_DESCRIPTOR_KEYS,
  isPseudoOriginKey,
  normalizePseudoDescriptor,
  normalizePseudoElementName,
  preparePseudoElements,
} from '../../src/air-runtime/render-plan-pseudo.mjs';
import {
  animationRecordIsRunning,
  applyTransitionStyleOverrides,
  captureTransitionComputed,
  createTransitionRegistry,
  createTransitionRegistryOracle,
  defaultAnimKernelAdapter,
  getAnimKernelAdapter,
  hasRunningAnimationRecord,
  keyframesLookupOf,
  normalizeAnimKernelSourceValue,
  resolveAnimationRecordsForStyle,
  resolveTransitionRecordsForStyle,
  sampleAnimatedStyle,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan-anim-records.mjs';
import {
  INSTANCE_FLAGS,
  resolveTransformOriginPx,
} from '../../src/air-runtime/render-plan-pack.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
export const WASM_PATH = path.join(
  REPO_ROOT,
  'crates',
  'audit-core',
  'dist',
  'audit_core.wasm',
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

const GRADIENT_TABLE_TEXELS_PER_STOP = 2;

const GRADIENT_TABLE_FLOATS_PER_STOP = 8;

const GRADIENT_TABLE_MAX_STOPS = 64;

const GRADIENT_TABLE_INITIAL_TEXELS = 16;

const DEFAULT_GRADIENT_REPEAT_MAX_TILES = 512;

const MAX_GRADIENT_REPEAT_MAX_TILES = 4096;

const GRADIENT_REPEAT_EPSILON = 1e-9;


function readStopOffset(stop) {
  const raw = stop.offset !== undefined && stop.offset !== null
    ? stop.offset
    : (stop.position !== undefined && stop.position !== null
      ? stop.position
      : (stop.pos !== undefined && stop.pos !== null ? stop.pos : null));
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const pct = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(trimmed);
    if (pct) {
      const v = Number(pct[1]) / 100;
      return Number.isFinite(v) ? v : null;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}


// CSS Images 3 §3.4.1: fill omitted stop positions by even distribution between the nearest
// specified neighbors (first -> 0, last -> 1), then clamp non-decreasing into [0, 1].
function resolveGradientStopOffsets(entries) {
  const n = entries.length;
  if (n === 0) return [];
  const pos = entries.map((e) => e.offset);
  if (n >= 2) {
    if (pos[0] === null || pos[0] === undefined) pos[0] = 0;
    if (pos[n - 1] === null || pos[n - 1] === undefined) pos[n - 1] = 1;
  } else if (pos[0] === null || pos[0] === undefined) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i++) {
    if (pos[i] === null || pos[i] === undefined) continue;
    if (last !== null && pos[i] < last) pos[i] = last;
    last = pos[i];
  }
  let i = 0;
  while (i < n) {
    if (pos[i] !== null && pos[i] !== undefined) {
      i += 1;
      continue;
    }
    const start = i - 1;
    let end = i;
    while (end < n && (pos[end] === null || pos[end] === undefined)) end += 1;
    if (end >= n || start < 0) break;
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k++) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = 0;
  return entries.map((entry, index) => {
    let offset = clamp01(finiteOr(pos[index], 0));
    if (offset < prev) offset = prev;
    prev = offset;
    return { offset, color: entry.color };
  });
}


function normalizeRootFontSize(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_ROOT_FONT_SIZE;
}


function normalizeRepeatTileLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return DEFAULT_GRADIENT_REPEAT_MAX_TILES;
  return Math.min(MAX_GRADIENT_REPEAT_MAX_TILES, Math.max(1, Math.floor(value)));
}


function resolveGradientLengthPx(length, ctx) {
  if (!length || typeof length !== 'object') return null;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return null;
  const unit = typeof length.unit === 'string' ? length.unit.trim().toLowerCase() : 'px';
  let px;
  if (unit === 'px') px = value;
  else if (unit === 'em') px = value * ctx.fontSize;
  else if (unit === 'rem') px = value * ctx.rootFontSize;
  else if (unit === 'vw') px = (value * ctx.viewport.width) / 100;
  else if (unit === 'vh') px = (value * ctx.viewport.height) / 100;
  else return null;
  return Number.isFinite(px) ? px : null;
}


function axisAlignedSinCos(angleDeg) {
  const normalized = normalizeGradientAngle(angleDeg);
  if (normalized <= 1e-6) return [0, 1];
  if (Math.abs(normalized - 90) <= 1e-6) return [1, 0];
  if (Math.abs(normalized - 180) <= 1e-6) return [0, -1];
  if (Math.abs(normalized - 270) <= 1e-6) return [-1, 0];
  const rad = (normalized * Math.PI) / 180;
  return [Math.sin(rad), Math.cos(rad)];
}


function linearGradientLineLength(angleDeg, w, h) {
  const [sin, cos] = axisAlignedSinCos(angleDeg);
  return Math.abs(w * sin) + Math.abs(h * cos);
}


function normalizeGradientAngle(angle) {
  if (typeof angle !== 'number' || !Number.isFinite(angle)) return 180;
  const mod = angle % 360;
  return mod < 0 ? mod + 360 : mod;
}


// Legacy CSS gradient direction strings: modern `to <side>` / corner forms plus the old -webkit bare-side
// (`top` = start at top, going down) and `from <side>` spellings. Returns CSS degrees or null.
function parseGradientDirectionDegrees(text) {
  if (typeof text !== 'string') return null;
  const norm = text.trim().toLowerCase().replace(/\s+/g, ' ');
  const modern = {
    'to top': 0,
    'to right': 90,
    'to bottom': 180,
    'to left': 270,
    'to top right': 45,
    'to right top': 45,
    'to bottom right': 135,
    'to right bottom': 135,
    'to bottom left': 225,
    'to left bottom': 225,
    'to top left': 315,
    'to left top': 315,
  };
  if (Object.prototype.hasOwnProperty.call(modern, norm)) return modern[norm];
  // Legacy syntax names the starting side: gradient runs from that side toward the opposite side.
  const legacy = {
    top: 180,
    'from top': 180,
    bottom: 0,
    'from bottom': 0,
    left: 90,
    'from left': 90,
    right: 270,
    'from right': 270,
    'top left': 135,
    'from top left': 135,
    'left top': 135,
    'from left top': 135,
    'bottom left': 45,
    'from bottom left': 45,
    'left bottom': 45,
    'from left bottom': 45,
    'top right': 225,
    'from top right': 225,
    'right top': 225,
    'from right top': 225,
    'bottom right': 315,
    'from bottom right': 315,
    'right bottom': 315,
    'from right bottom': 315,
  };
  return Object.prototype.hasOwnProperty.call(legacy, norm) ? legacy[norm] : null;
}


function gradientAxisAlignedKind(angle) {
  const normalized = normalizeGradientAngle(angle);
  if (normalized <= 1e-6) return 'y-reverse';
  if (Math.abs(normalized - 90) <= 1e-6) return 'x';
  if (Math.abs(normalized - 180) <= 1e-6) return 'y';
  if (Math.abs(normalized - 270) <= 1e-6) return 'x-reverse';
  return null;
}


// Premultiplied interpolation matching the shader's `mix(toPremul(c0), toPremul(ci), f)`, returned as
// unpremultiplied storage color for a gradient table stop.
function mixGradientStorageColors(c0, c1, f) {
  const a0 = c0[3];
  const a1 = c1[3];
  const a = a0 + (a1 - a0) * f;
  if (a <= 0) return [0, 0, 0, 0];
  const r = (c0[0] * a0 + (c1[0] * a1 - c0[0] * a0) * f) / a;
  const g = (c0[1] * a0 + (c1[1] * a1 - c0[1] * a0) * f) / a;
  const b = (c0[2] * a0 + (c1[2] * a1 - c0[2] * a0) * f) / a;
  return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
}


// M791: gradient fill color for one point of the element-box-relative gradient frame (linear t along the
// gradient line, radial elliptical t from the center). Mirrors the shader's normalized ramp: the point's
// color is evaluated on the authored stops (premultiplied mix) so glyphs baked into the atlas keep the
// element-wide ramp phase instead of a per-glyph one. Repeating ramps wrap with the CSS cycle phase.
function gradientColorAtFramePosition(gradient, geometry, rect, px, py) {
  const stops = gradient.stops;
  if (stops.length === 0) return [0, 0, 0, 0];
  let t;
  if (gradient.kind === 'radial') {
    const geom = geometry || radialGeometryOf(gradient, rect);
    const rx = Math.max(geom.rx, 0.0001);
    const ry = Math.max(geom.ry, 0.0001);
    const cx = rect.x + rect.w / 2 + geom.cx;
    const cy = rect.y + rect.h / 2 + geom.cy;
    t = Math.hypot((px - cx) / rx, (py - cy) / ry);
  } else {
    const [sin, cos] = axisAlignedSinCos(gradient.angle);
    const len = Math.abs(rect.w * sin) + Math.abs(rect.h * cos);
    if (!(len > 0)) return stops[0].color.slice();
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    t = ((px - cx) * sin + (py - cy) * (-cos)) / len + 0.5;
  }
  if (gradient.repeating === true) {
    const pFirst = stops[0].offset;
    const pLast = stops[stops.length - 1].offset;
    const period = pLast - pFirst;
    if (period > 0) {
      let phase = (t - pFirst) % period;
      if (phase < 0) phase += period;
      t = pFirst + phase;
    }
    return gradientColorAt(stops, t);
  }
  const clamped = Math.min(1, Math.max(0, t));
  return gradientColorAt(stops, clamped);
}


function gradientColorAt(stops, pos) {
  if (stops.length === 0) return [0, 0, 0, 0];
  if (pos <= stops[0].offset) return stops[0].color.slice();
  const last = stops[stops.length - 1];
  if (pos >= last.offset) return last.color.slice();
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (pos <= next.offset) {
      const span = next.offset - prev.offset;
      const f = span > 0 ? (pos - prev.offset) / span : 0;
      return mixGradientStorageColors(prev.color, next.color, f);
    }
  }
  return last.color.slice();
}


// Re-maps the visible [0, fraction] portion of a normalized [0, 1] stop list onto [0, 1], adding an
// interpolated endpoint stop and a leading stop at 0 when needed. Used for clipped/remainder gradient quads.
// Two normalized offsets from independent float paths (stop fraction vs tile remainder) count as the
// same position when they agree to a few ulps, so remainder slicing keeps hard-stop pairs on the cut.
function gradientOffsetEpsilon(a, b) {
  return Math.max(Math.abs(a), Math.abs(b), 1) * 1e-12;
}


// Spacing between adjacent float32 values at `v` (gradient-table positions are stored as float32, so a
// double-space nudge below one float32 ulp would round back onto its neighbour).
function float32Spacing(v) {
  const a = Math.abs(v);
  if (!(a > 0) || !Number.isFinite(a)) return 0;
  return Math.pow(2, Math.floor(Math.log2(a)) - 23);
}


function sliceGradientStops(stops, fraction) {
  const out = [];
  for (let i = 0; i < stops.length; i++) {
    const stop = stops[i];
    if (stop.offset < fraction - gradientOffsetEpsilon(stop.offset, fraction)) {
      out.push({ offset: stop.offset / fraction, color: stop.color.slice() });
    } else {
      break;
    }
  }
  const endColor = gradientColorAt(stops, fraction);
  const lastKept = out[out.length - 1];
  if (lastKept && lastKept.offset >= 1 - gradientOffsetEpsilon(lastKept.offset, 1)) {
    out[out.length - 1] = { offset: 1, color: endColor };
  } else {
    out.push({ offset: 1, color: endColor });
  }
  if (out[0].offset > 0) out.unshift({ offset: 0, color: out[0].color.slice() });
  return out;
}


// Position of `pos` inside one repetition cycle, in [0, period): the CSS (§3.3) phase of a line position
// whose cycle starts at `pFirst`. Cycle stops authored at the phase join (the last stop of one cycle and
// the first stop of the next share a position) stay split there instead of leaking across the cut.
function cyclePhasePosition(pos, pFirst, period) {
  let phasePos = (pos - pFirst) % period;
  if (phasePos < 0) phasePos += period;
  return pFirst + phasePos;
}


// Repeating gradients allow stop positions outside [0, 1] (one period may exceed the gradient line and the
// first stop may be negative), so this fills omitted positions with only the §3.4.3 non-decreasing fixup
// and no [0, 1] clamp, unlike resolveGradientStopOffsets.
function fillRepeatingStopPositions(positions) {
  const n = positions.length;
  const pos = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = positions[i];
    pos[i] = typeof p === 'number' && Number.isFinite(p) ? p : null;
  }
  if (n === 0) return pos;
  if (n >= 2) {
    if (pos[0] === null) pos[0] = 0;
    if (pos[n - 1] === null) pos[n - 1] = 1;
  } else if (pos[0] === null) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i++) {
    if (pos[i] === null) continue;
    if (last !== null && pos[i] < last) pos[i] = last;
    last = pos[i];
  }
  let i = 0;
  while (i < n) {
    if (pos[i] !== null) {
      i += 1;
      continue;
    }
    const start = i - 1;
    let end = i;
    while (end < n && pos[end] === null) end += 1;
    if (end >= n || start < 0) {
      const fallback = start >= 0 ? pos[start] : (end < n ? pos[end] : 0);
      for (let k = i; k < n; k++) pos[k] = fallback;
      break;
    }
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k++) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = null;
  for (let k = 0; k < n; k++) {
    let v = pos[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) v = prev === null ? 0 : prev;
    if (prev !== null && v < prev) v = prev;
    pos[k] = v;
    prev = v;
  }
  return pos;
}


// Normalizes one air-style gradient layer into the legacy normalizeGradient descriptor shape plus resolved
// stop fractions, radial geometry and unresolved-length flag. Mirrors normalizeGradient field-for-field so a
// single layer without lengths is byte-compatible with the legacy GRAD_REF item.
function normalizeLayerGradient(raw, ctx) {
  if (!raw || typeof raw !== 'object') return null;
  const kindRaw = raw.kind !== undefined ? raw.kind : (raw.type !== undefined ? raw.type : raw.gradientType);
  const kind = kindRaw === 'radial' ? 'radial' : 'linear';
  const stopsRaw = Array.isArray(raw.stops) ? raw.stops : [];
  if (stopsRaw.length === 0) return null;
  const entries = [];
  let lengthUnresolved = false;
  for (const stop of stopsRaw) {
    let offset = null;
    let length = null;
    let colorRaw = null;
    if (Array.isArray(stop) && stop.length >= 2) {
      const rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
      offset = Number.isFinite(rawOffset) ? rawOffset : null;
      colorRaw = stop[1];
    } else if (stop && typeof stop === 'object') {
      offset = readStopOffset(stop);
      colorRaw = stop.color;
      if (stop.length && typeof stop.length === 'object') length = { value: stop.length.value, unit: stop.length.unit };
    } else {
      continue;
    }
    const color = normalizeColor4(colorRaw, [0, 0, 0, 1]);
    if (length !== null) {
      entries.push({ offset: null, lengthPx: resolveGradientLengthPx(length, ctx), hasLength: true, color });
    } else {
      entries.push({ offset, lengthPx: null, hasLength: false, color });
    }
  }
  if (entries.length === 0) return null;
  const rawAngle = raw.angle !== null ? raw.angle : raw.angleDeg;
  let angle = finiteOr(rawAngle, finiteOr(raw.angleDeg, null));
  if (angle === null) {
    const direction = raw.direction !== undefined ? raw.direction : (raw.from !== undefined ? `from ${raw.from}` : null);
    const parsedDirection = parseGradientDirectionDegrees(direction);
    angle = parsedDirection !== null ? parsedDirection : 180;
  }
  const explicitRadius = typeof raw.radius === 'number' && Number.isFinite(raw.radius) && raw.radius > 0 ? raw.radius : null;
  const descriptor = typeof raw.descriptor === 'string' ? raw.descriptor : null;
  const repeating = raw.repeating === true;
  const gradient = {
    kind,
    stops: [],
    angle,
    descriptor,
    radius: explicitRadius,
    rx: optionalNumber(raw.rx),
    ry: optionalNumber(raw.ry),
    centerX: optionalNumber(raw.centerX !== undefined ? raw.centerX : raw.cx),
    centerY: optionalNumber(raw.centerY !== undefined ? raw.centerY : raw.cy),
    repeating,
  };
  let geometry = null;
  let pxScale = 0;
  let hasUsableScale = false;
  if (kind === 'radial') {
    geometry = radialGeometryOf(gradient, ctx.rect);
    if (geometry.rx > 0 && Number.isFinite(geometry.rx)) {
      pxScale = 1 / geometry.rx;
      hasUsableScale = true;
    }
  } else {
    const lineLength = linearGradientLineLength(angle, ctx.rect.w, ctx.rect.h);
    if (lineLength > 0 && Number.isFinite(lineLength)) {
      pxScale = 1 / lineLength;
      hasUsableScale = true;
    }
  }
  const rawOffsets = [];
  for (const entry of entries) {
    if (entry.hasLength) {
      if (entry.lengthPx === null || !hasUsableScale) {
        lengthUnresolved = true;
        rawOffsets.push(null);
      } else {
        rawOffsets.push(entry.lengthPx * pxScale);
      }
    } else {
      rawOffsets.push(entry.offset);
    }
  }
  if (repeating) {
    const filled = fillRepeatingStopPositions(rawOffsets);
    gradient.stops = filled.map((offset, i) => ({ offset, color: entries[i].color }));
  } else {
    gradient.stops = resolveGradientStopOffsets(rawOffsets.map((offset, i) => ({ offset, color: entries[i].color })));
  }
  return { gradient, geometry, lengthUnresolved };
}


// Slices the repeated stops to the span [lineStart, lineStart+lineFraction] of the gradient line and
// remaps it onto [0, 1] for the tile quad. The ramp repeats every `period` starting at pFirst (CSS Images
// 3 §3.3, in both directions), so a span crossing a cycle boundary keeps the boundary stops and the
// preceding-cycle segment before pFirst. Endpoint colors are evaluated on the full repeated list (span
// start resolves to the right-limit color, span end to the shader color at the cut). Interior cycle joins
// keep authored order (preceding-cycle last stop, then next-cycle first stop), with the trailing authored
// cluster nudged just below the join offset: coincident offsets alone would let the shader's <= walk paint
// the left color at the join, and float sorting can flip a join pair whose endpoints differ by an ulp.
function sliceCycleWindow(stops, pFirst, period, lineStart, lineFraction) {
  const pLast = pFirst + period;
  const endLine = lineStart + lineFraction;
  // Generate the repeated cycles (in line units) that can touch the span, plus one cycle of margin on
  // each side for endpoint interpolation. Callers keep lineFraction <= period (tiles) or period >= 1
  // (clipped), so the generated list stays O(stops). Stops accumulate in authored cycle order (cycles in
  // increasing order, stops in authored order), never float-sorted: a join pair computed via independent
  // float paths (a px-length conversion vs a cycle shift) can differ by an ulp, and sorting would then
  // emit the next cycle's first stop before the preceding cycle's last stop, poisoning both segments.
  const kMin = Math.floor((lineStart - pLast) / period) - 1;
  const kMax = Math.ceil((endLine - pFirst) / period) + 1;
  const cycleStops = [];
  for (let k = kMin; k <= kMax; k++) {
    const shift = k * period;
    for (let s = 0; s < stops.length; s++) {
      cycleStops.push({ offset: stops[s].offset + shift, color: stops[s].color, cycle: k, stopIndex: s });
    }
  }
  const start = lineStart;
  const fraction = lineFraction;
  const endOffset = endLine;
  // Snap the span ends onto nearby stops within ulp tolerance so a hard-stop pair sitting on the cut is
  // consumed once (as the endpoint) instead of leaking a next-cycle stop into the span.
  const snapToStop = (pos) => {
    for (const stop of cycleStops) {
      if (Math.abs(stop.offset - pos) <= gradientOffsetEpsilon(stop.offset, pos)) return stop.offset;
    }
    return pos;
  };
  const snappedStart = snapToStop(start);
  const snappedEnd = snapToStop(endOffset);
  const inWindow = (stop) => stop.offset >= snappedStart - gradientOffsetEpsilon(stop.offset, snappedStart)
    && stop.offset <= snappedEnd + gradientOffsetEpsilon(stop.offset, snappedEnd);
  // Endpoint colors resolve on the authored base stops at the CSS cycle phase, never on the generated
  // list: float sorting can flip a hard-stop pair whose two offsets differ by an ulp (one from a px-length
  // conversion, one from a cycle shift), which as the span-end color would paint a fade to the next
  // segment. The wrap join keeps the adjacent cycle in the phase, so a span starting on the join (its
  // authored position wraps to one period earlier) resolves inside the preceding cycle's last segment.
  const baseColorAtPhase = (pos, atStart) => {
    const phasePos = cyclePhasePosition(pos, pFirst, period);
    const baseStops = stops.map((stop) => ({ offset: stop.offset, color: stop.color }));
    const inCluster = (stop) => Math.abs(stop.offset - phasePos) <= gradientOffsetEpsilon(stop.offset, phasePos);
    const cluster = baseStops.filter(inCluster);
    if (cluster.length > 0) {
      // A cut landing on a cycle join sits between the preceding cycle's last stop and this cycle's
      // first stop, which share the position but not the color: the span start takes the right limit
      // (this cycle's first stop), the span end the left limit (preceding cycle's last stop). The join
      // phase-wraps to either pFirst or pFirst + period depending on float rounding, so test both.
      const atJoin = Math.abs(phasePos - pFirst) <= gradientOffsetEpsilon(phasePos, pFirst)
        || Math.abs(phasePos - (pFirst + period)) <= gradientOffsetEpsilon(phasePos, pFirst + period);
      if (atJoin) {
        return atStart
          ? [{ offset: phasePos, color: baseStops[0].color }]
          : [{ offset: phasePos, color: baseStops[baseStops.length - 1].color }];
      }
      return cluster;
    }
    // No base stop within an ulp here: field a one-stop cluster at the CSS color clamped to this cycle.
    // phasePos only leaves [pFirst, pFirst+period] at the join, where the clamp yields the base ends.
    const clamped = Math.min(pFirst + period, Math.max(pFirst, phasePos));
    return [{ offset: phasePos, color: gradientColorAt(baseStops, clamped) }];
  };
  const startCluster = baseColorAtPhase(start, true);
  const endCluster = baseColorAtPhase(endOffset, false);
  // Start color is the right limit (cluster's last authored stop; the join case is already a single
  // this-cycle-first stop), end color the left limit (cluster's first authored stop).
  const out = [{ offset: 0, color: startCluster[startCluster.length - 1].color.slice() }];
  for (let i = 0; i < cycleStops.length; i++) {
    const stop = cycleStops[i];
    if (!inWindow(stop)) continue;
    const local = (stop.offset - start) / fraction;
    if (local <= gradientOffsetEpsilon(local, 0) || local >= 1 - gradientOffsetEpsilon(local, 1)) continue;
    out.push({ offset: local, color: stop.color.slice() });
    // Interior cycle join: this stop opens cycle k+1 at (within an ulp of) the preceding cycle's last
    // authored cluster position. Collapse the pair onto this stop's offset for the following segment, but
    // shift the trailing preceding-cycle cluster just below the join (by more than a float32 ulp, since
    // gradient-table positions are stored as float32): at the join itself the shader's <= walk must land
    // on this stop's color (the CSS right limit), and coincident or ulp-split offsets instead paint the
    // preceding segment's end color across the whole following segment. Only a float32-ulp sliver on each
    // side of the join shifts color.
    const prev = cycleStops[i - 1];
    const isJoinStart = stop.stopIndex === 0
      && prev !== undefined
      && prev.stopIndex === stops.length - 1
      && prev.cycle === stop.cycle - 1
      && Math.abs(stop.offset - prev.offset) <= gradientOffsetEpsilon(stop.offset, prev.offset);
    if (isJoinStart) {
      const stepLocal = Math.max(
        float32Spacing(stop.offset) * 4,
        gradientOffsetEpsilon(stop.offset, prev.offset) * 2,
      ) / fraction;
      for (let j = out.length - 2; j >= 1 && local - out[j].offset <= gradientOffsetEpsilon(local, out[j].offset); j--) {
        out[j] = { offset: out[j].offset - stepLocal, color: out[j].color };
      }
    }
  }
  out.push({ offset: 1, color: endCluster[0].color.slice() });
  return out;
}


// Splits the box into consecutive period-sized gradient quads along the gradient line start edge, phased by
// `phasePx` (the first stop position): the first tile is the partial preceding-cycle head [0, phasePx) when
// the phase is positive, and each later tile carries its cycle-relative slice. Returns null when the tile
// count would exceed `maxTiles` (or geometry is degenerate) without allocating them.
function planRepeatingGradientTiles(axis, rect, periodPx, phasePx, maxTiles) {
  if (!(periodPx > 0) || !Number.isFinite(periodPx)) return null;
  const alongY = axis === 'y' || axis === 'y-reverse';
  const axisSize = alongY ? rect.h : rect.w;
  if (!(axisSize > 0) || !Number.isFinite(axisSize)) return null;
  const phase = Number.isFinite(phasePx) ? phasePx : 0;
  const tol = Math.max(axisSize, periodPx) * 1e-12;
  // Head is the first-stop phase inside its own cycle: a phase past one period (or past the whole axis)
  // does not make the head a full period; the following tiles then slice their CSS span directly, so
  // they stay painted correctly even when no tile starts cycle-aligned.
  let head = 0;
  if (phase > tol) {
    const phaseInCycle = phase % periodPx;
    if (phaseInCycle > tol && phaseInCycle < periodPx - tol) head = phaseInCycle;
    else if (phaseInCycle >= periodPx - tol) head = Math.min(periodPx, axisSize);
  }
  const tiles = [];
  if (head > 0) {
    if (axisSize <= head + tol) {
      tiles.push(makeRepeatingTileRect(axis, rect, 0, axisSize, -1));
      return tiles.length > maxTiles ? null : tiles;
    }
    tiles.push(makeRepeatingTileRect(axis, rect, 0, head, -1));
  }
  const remaining = axisSize - head;
  let full = Math.floor(remaining / periodPx + 1e-9);
  let remainder = remaining - full * periodPx;
  if (remainder <= tol || remainder <= periodPx * 1e-12) remainder = 0;
  else if (remainder > periodPx) remainder = periodPx;
  if (full < 0) full = 0;
  const total = tiles.length + full + (remainder > 0 ? 1 : 0);
  if (total < 1 || total > maxTiles) return null;
  for (let i = 0; i < full; i++) {
    tiles.push(makeRepeatingTileRect(axis, rect, head + i * periodPx, periodPx, 1));
  }
  if (remainder > 0) {
    tiles.push(makeRepeatingTileRect(axis, rect, head + full * periodPx, remainder, remainder / periodPx));
  }
  return tiles;
}


// Distance of a tile's gradient-line-start edge from the box's start edge (0 for the first tile), used to
// phase cycle-relative tile slices without recomputing tile positions.
function tilePlanStartPx(axis, rect, tile) {
  if (axis === 'y') return tile.rect.y - rect.y;
  if (axis === 'y-reverse') return rect.y + rect.h - tile.rect.y - tile.rect.h;
  if (axis === 'x') return tile.rect.x - rect.x;
  return rect.x + rect.w - tile.rect.x - tile.rect.w;
}


function makeRepeatingTileRect(axis, rect, offset, extent, fraction) {
  const x = rect.x;
  const y = rect.y;
  const w = rect.w;
  const h = rect.h;
  let tile;
  if (axis === 'y') {
    tile = { x, y: y + offset, w, h: extent };
  } else if (axis === 'y-reverse') {
    tile = { x, y: y + h - offset - extent, w, h: extent };
  } else if (axis === 'x') {
    tile = { x: x + offset, y, w: extent, h };
  } else {
    tile = { x: x + w - offset - extent, y, w: extent, h };
  }
  return { rect: tile, fraction };
}


function optionalNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}


function normalizeGradient(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kindRaw = raw.kind !== undefined ? raw.kind : raw.type;
  const kind = kindRaw === 'radial' ? 'radial' : 'linear';
  const stopsRaw = Array.isArray(raw.stops) ? raw.stops : [];
  const entries = [];
  for (const stop of stopsRaw) {
    if (Array.isArray(stop) && stop.length >= 2) {
      const rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
      entries.push({ offset: Number.isFinite(rawOffset) ? rawOffset : null, color: normalizeColor4(stop[1], [0, 0, 0, 1]) });
    } else if (stop && typeof stop === 'object') {
      entries.push({ offset: readStopOffset(stop), color: normalizeColor4(stop.color, [0, 0, 0, 1]) });
    }
  }
  const stops = resolveGradientStopOffsets(entries);
  if (stops.length === 0) return null;
  const explicitRadius = typeof raw.radius === 'number' && Number.isFinite(raw.radius) && raw.radius > 0 ? raw.radius : null;
  return {
    kind,
    stops,
    angle: finiteOr(raw.angle !== null ? raw.angle : raw.angleDeg, finiteOr(raw.angleDeg, 180)),
    descriptor: typeof raw.descriptor === 'string' ? raw.descriptor : null,
    radius: explicitRadius,
    rx: optionalNumber(raw.rx),
    ry: optionalNumber(raw.ry),
    centerX: optionalNumber(raw.centerX !== undefined ? raw.centerX : raw.cx),
    centerY: optionalNumber(raw.centerY !== undefined ? raw.centerY : raw.cy),
    repeating: raw.repeating === true,
  };
}


// Parses a radial size/position length token (`50px`, `25%`, bare `0`); returns null for keywords/other units.
function parseRadialLength(token) {
  if (typeof token !== 'string') return null;
  const t = token.trim().toLowerCase();
  if (!t) return null;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return { value, percent: match[2] === '%' };
}


function radialAxisOffset(edge, offsetPx, size) {
  if (edge === 'right' || edge === 'bottom') return size / 2 - offsetPx;
  return offsetPx - size / 2;
}


// CSS Images 3 <position> for the `at ...` part: 1-4 tokens combining edge keywords, `center`, lengths and
// percentages, including the 4-token `<edge> <offset> <edge> <offset>` form (right/bottom measured from the far edge).
function parseRadialPosition(parts, w, h) {
  let horizontal = null;
  let vertical = null;
  let index = 0;
  const setHorizontal = (edge, spec) => {
    if (horizontal === null) horizontal = { edge, value: spec ? spec.value : 0, percent: spec ? spec.percent : false };
  };
  const setVertical = (edge, spec) => {
    if (vertical === null) vertical = { edge, value: spec ? spec.value : 0, percent: spec ? spec.percent : false };
  };
  const takeOffset = (edgeIndex) => {
    if (edgeIndex + 1 >= parts.length) return { spec: null, next: edgeIndex + 1 };
    const spec = parseRadialLength(parts[edgeIndex + 1]);
    if (!spec) return { spec: null, next: edgeIndex + 1 };
    return { spec, next: edgeIndex + 2 };
  };
  while (index < parts.length) {
    const token = parts[index];
    if (token === 'center') {
      index += 1;
      continue;
    }
    if (token === 'left' || token === 'right') {
      const took = takeOffset(index);
      setHorizontal(token, took.spec);
      index = took.next;
      continue;
    }
    if (token === 'top' || token === 'bottom') {
      const took = takeOffset(index);
      setVertical(token, took.spec);
      index = took.next;
      continue;
    }
    const spec = parseRadialLength(token);
    if (spec) {
      if (vertical === null && (horizontal !== null || index > 0)) setVertical('top', spec);
      else if (horizontal === null) setHorizontal('left', spec);
      else if (vertical === null) setVertical('top', spec);
    }
    index += 1;
  }
  let cx = 0;
  let cy = 0;
  if (horizontal) {
    const offsetPx = horizontal.percent ? (horizontal.value / 100) * w : horizontal.value;
    cx = radialAxisOffset(horizontal.edge, offsetPx, w);
  }
  if (vertical) {
    const offsetPx = vertical.percent ? (vertical.value / 100) * h : vertical.value;
    cy = radialAxisOffset(vertical.edge, offsetPx, h);
  }
  return { cx, cy };
}


// CSS Images 3 radial ending-shape geometry. Returns center offset from box center and ellipse radii (CSS px).
function radialGeometryOf(gradient, rect) {
  const w = Math.max(0, finiteOr(rect && rect.w, 0));
  const h = Math.max(0, finiteOr(rect && rect.h, 0));
  let centerX = gradient.centerX;
  let centerY = gradient.centerY;
  let shape = 'ellipse';
  let extent = 'farthest-corner';
  let descriptorRx = null;
  let descriptorRy = null;
  const descriptor = typeof gradient.descriptor === 'string' ? gradient.descriptor.trim().toLowerCase() : '';
  if (descriptor) {
    const atIndex = descriptor.search(/\bat\b/);
    const shapePart = atIndex >= 0 ? descriptor.slice(0, atIndex).trim() : descriptor;
    const positionPart = atIndex >= 0 ? descriptor.slice(atIndex + 2).trim() : '';
    const sizes = [];
    for (const tok of shapePart.split(/\s+/).filter(Boolean)) {
      if (tok === 'circle' || tok === 'ellipse') shape = tok;
      else if (tok === 'closest-side' || tok === 'farthest-side' || tok === 'closest-corner' || tok === 'farthest-corner') extent = tok;
      else {
        const spec = parseRadialLength(tok);
        if (spec) sizes.push(spec);
      }
    }
    if (sizes.length === 1) {
      const only = sizes[0];
      if (only.percent) {
        descriptorRx = (only.value / 100) * w;
        descriptorRy = (only.value / 100) * h;
      } else {
        descriptorRx = only.value;
        descriptorRy = only.value;
      }
    } else if (sizes.length >= 2) {
      const rxSpec = sizes[0];
      const rySpec = sizes[1];
      descriptorRx = rxSpec.percent ? (rxSpec.value / 100) * w : rxSpec.value;
      descriptorRy = rySpec.percent ? (rySpec.value / 100) * h : rySpec.value;
    }
    if (positionPart) {
      const position = parseRadialPosition(positionPart.split(/\s+/).filter(Boolean), w, h);
      if (centerX === null || centerX === undefined) centerX = position.cx;
      if (centerY === null || centerY === undefined) centerY = position.cy;
    }
  }
  const cx = centerX !== null && centerX !== undefined ? finiteOr(centerX, 0) : 0;
  const cy = centerY !== null && centerY !== undefined ? finiteOr(centerY, 0) : 0;
  const dxLeft = Math.max(0, w / 2 + cx);
  const dxRight = Math.max(0, w / 2 - cx);
  const dyTop = Math.max(0, h / 2 + cy);
  const dyBottom = Math.max(0, h / 2 - cy);
  let rx = gradient.rx;
  let ry = gradient.ry;
  if ((rx === null || rx === undefined) && (ry === null || ry === undefined) && gradient.radius !== null && gradient.radius !== undefined) {
    rx = gradient.radius;
    ry = gradient.radius;
  }
  if (rx === null || rx === undefined) rx = descriptorRx;
  if (ry === null || ry === undefined) ry = descriptorRy;
  if (rx === null || ry === null) {
    let computedX;
    let computedY;
    if (shape === 'circle') {
      let r;
      if (extent === 'closest-side') {
        r = Math.min(dxLeft, dxRight, dyTop, dyBottom);
      } else if (extent === 'farthest-side') {
        r = Math.max(dxLeft, dxRight, dyTop, dyBottom);
      } else {
        const corners = [Math.hypot(dxLeft, dyTop), Math.hypot(dxLeft, dyBottom), Math.hypot(dxRight, dyTop), Math.hypot(dxRight, dyBottom)];
        r = extent === 'closest-corner' ? Math.min.apply(null, corners) : Math.max.apply(null, corners);
      }
      computedX = r;
      computedY = r;
    } else if (extent === 'closest-side') {
      computedX = Math.min(dxLeft, dxRight);
      computedY = Math.min(dyTop, dyBottom);
    } else if (extent === 'farthest-side') {
      computedX = Math.max(dxLeft, dxRight);
      computedY = Math.max(dyTop, dyBottom);
    } else {
      const baseRx = extent === 'closest-corner' ? Math.min(dxLeft, dxRight) : Math.max(dxLeft, dxRight);
      const baseRy = extent === 'closest-corner' ? Math.min(dyTop, dyBottom) : Math.max(dyTop, dyBottom);
      const sRx = baseRx > 0 ? baseRx : 1;
      const sRy = baseRy > 0 ? baseRy : 1;
      const scales = [[dxLeft, dyTop], [dxLeft, dyBottom], [dxRight, dyTop], [dxRight, dyBottom]]
        .map((pair) => Math.hypot(pair[0] / sRx, pair[1] / sRy));
      const k = extent === 'closest-corner' ? Math.min.apply(null, scales) : Math.max.apply(null, scales);
      computedX = baseRx * k;
      computedY = baseRy * k;
    }
    if (rx === null) rx = computedX;
    if (ry === null) ry = computedY;
  }
  return {
    rx: Math.max(finiteOr(rx, 0), 0.0001),
    ry: Math.max(finiteOr(ry, 0), 0.0001),
    cx,
    cy,
  };
}


function gradientStopsKey(stops) {
  const parts = new Array(stops.length);
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    parts[i] = `${s.offset}:${s.color[0]},${s.color[1]},${s.color[2]},${s.color[3]}`;
  }
  return parts.join('|');
}


function nextPowerOfTwo(value) {
  let p = 1;
  const n = Math.max(1, Math.ceil(Number(value) || 1));
  while (p < n && p < 0x40000000) p *= 2;
  return p;
}


// Builds the shader `uGradTable` data texture descriptor: 2 texels (8 floats) per stop, colors unpremultiplied.
// The builder is reusable across frames: `begin()` resets the per-frame stop list while the backing
// Float32Array and returned descriptor object stay stable; `version` increments only when stop data changes.
// `build()` returns null when the frame has no gradient stops so renderers bind their default table.
function createGradientTableBuilder() {
  let data = null;
  let stopCount = 0;
  let version = 0;
  let frameChanged = false;
  const seen = new Map();
  const descriptor = {
    data: null,
    width: 0,
    height: 1,
    usedTexels: 0,
    texelCount: 0,
    stopCount: 0,
    version: 0,
    texelsPerStop: GRADIENT_TABLE_TEXELS_PER_STOP,
    floatsPerStop: GRADIENT_TABLE_FLOATS_PER_STOP,
  };

  function begin() {
    seen.clear();
    stopCount = 0;
    frameChanged = false;
    return builder;
  }

  function ensureCapacity(neededTexels) {
    if (data === null) {
      data = new Float32Array(nextPowerOfTwo(Math.max(GRADIENT_TABLE_INITIAL_TEXELS, neededTexels)) * 4);
      frameChanged = true;
      return;
    }
    const capacityTexels = data.length / 4;
    if (neededTexels > capacityTexels) {
      const grown = new Float32Array(nextPowerOfTwo(Math.max(neededTexels, capacityTexels * 2)) * 4);
      grown.set(data);
      data = grown;
      frameChanged = true;
    }
  }

  function addStops(stops) {
    const list = Array.isArray(stops) ? stops.slice(0, GRADIENT_TABLE_MAX_STOPS) : [];
    if (list.length === 0) return { stopBase: 0, stopCount: 0 };
    const key = gradientStopsKey(list);
    const cached = seen.get(key);
    if (cached !== undefined) return { stopBase: cached, stopCount: list.length };
    const neededTexels = (stopCount + list.length) * GRADIENT_TABLE_TEXELS_PER_STOP;
    ensureCapacity(neededTexels);
    const stopBase = stopCount;
    for (let j = 0; j < list.length; j++) {
      const base = (stopBase + j) * GRADIENT_TABLE_FLOATS_PER_STOP;
      const color = list[j].color;
      const values = [color[0], color[1], color[2], color[3], list[j].offset, 0, 0, 0];
      for (let k = 0; k < values.length; k++) {
        // Float32Array stores single-precision values; compare against the float32-rounded input so
        // non-binary stop alphas (e.g. 0.8) do not look changed on every identical frame.
        const stored = Math.fround(values[k]);
        if (data[base + k] !== stored) frameChanged = true;
        data[base + k] = stored;
      }
    }
    stopCount += list.length;
    seen.set(key, stopBase);
    return { stopBase, stopCount: list.length };
  }

  function build() {
    if (stopCount === 0) return null;
    if (frameChanged || descriptor.version === 0 || descriptor.data !== data || descriptor.stopCount !== stopCount) {
      version += 1;
    }
    const usedTexels = stopCount * GRADIENT_TABLE_TEXELS_PER_STOP;
    descriptor.data = data;
    descriptor.width = data.length / 4;
    descriptor.height = 1;
    descriptor.usedTexels = usedTexels;
    descriptor.texelCount = usedTexels;
    descriptor.stopCount = stopCount;
    descriptor.version = version;
    return descriptor;
  }

  const builder = { begin, addStops, build };
  return builder;
}


function svgTagLowerOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}


// M764: inline <svg> raster emission. A node is an <svg> element when its tag
// resolves to `svg` (duck-typed `_tagLower` wins, then `tagName`/`nodeName`
// lowercase) and it is not an HTML-namespace impersonator: `_svgNamespace ===
// false` or a non-empty non-SVG `namespaceURI` disqualifies it, mirroring the
// air-svg registry's isSvgElement predicate. Pseudo-element visits (`meta`)
// never emit an SVG quad (the origin element keeps its own).
function isSvgNode(node, meta) {
  if (!node || typeof node !== 'object' || meta) return false;
  if (svgTagLowerOf(node) !== 'svg') return false;
  if (node._svgNamespace === false) return false;
  const ns = node.namespaceURI;
  if (typeof ns === 'string' && ns && ns !== SVG_NS) return false;
  return true;
}


function attributeOf(node, name) {
  const attrs = node.attributes;
  if (!attrs) return null;
  if (typeof attrs.get === 'function') {
    const direct = attrs.get(name);
    if (direct !== undefined && direct !== null) return direct;
    const upper = attrs.get(name.toUpperCase());
    if (upper !== undefined && upper !== null) return upper;
    return null;
  }
  if (typeof attrs === 'object') {
    if (attrs[name] !== undefined && attrs[name] !== null) return attrs[name];
    if (attrs[name.toUpperCase()] !== undefined && attrs[name.toUpperCase()] !== null) return attrs[name.toUpperCase()];
  }
  return null;
}


function intersectRect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}


function rectIntersectsClip(screenRect, clip) {
  if (!clip) return true;
  if (screenRect[2] <= 0 || screenRect[3] <= 0) return false;
  // M710: a degenerate (zero-area) clip is the root-height regression shape —
  // it must not cull descendants that carry real rects. Only a clip that is
  // collapsed on BOTH axes counts as genuinely empty.
  if (clip[2] <= 0 && clip[3] <= 0) return false;
  if (clip[2] <= 0 || clip[3] <= 0) return true;
  return screenRect[0] < clip[0] + clip[2] && screenRect[0] + screenRect[2] > clip[0]
    && screenRect[1] < clip[1] + clip[3] && screenRect[1] + screenRect[3] > clip[1];
}


function toScreenRect(rect, viewport) {
  return [rect.x - viewport.scrollX, rect.y - viewport.scrollY, rect.w, rect.h];
}


// M625: clone a normalized text stroke with its alpha premultiplied by the accumulated
// opacity (mirrors glyph fill opacity scaling); null when absent or fully transparent after scaling.
function scaledStroke(stroke, opacity) {
  if (!stroke || typeof stroke !== 'object') return null;
  const color = Array.isArray(stroke.color) ? stroke.color.slice() : null;
  if (!color || !(stroke.width > 0)) return null;
  color[3] = clamp01(finiteOr(color[3], 1) * opacity);
  if (color[3] <= 0) return null;
  return { width: stroke.width, color };
}


// M700: clone normalized text-shadow layers with each alpha premultiplied by
// the accumulated opacity (mirrors scaledStroke); null when no visible layer
// survives. Input goes through normalizeTextShadowLayers so resolver and
// runtime shapes both work.
function scaledTextShadows(layers, opacity) {
  const normalized = normalizeTextShadowLayers(layers);
  const out = [];
  for (const layer of normalized) {
    const alpha = clamp01(layer.color[3] * opacity);
    if (!(alpha > 0)) continue;
    out.push({ x: layer.x, y: layer.y, blur: layer.blur, color: [layer.color[0], layer.color[1], layer.color[2], alpha] });
  }
  return out.length > 0 ? out : null;
}


// M850/M1439: full layout-box metrics for one node (rect already normalized by getLayoutRect, plus
// the content-width channel, the M740 ellipsis flag and the M740 layout-chosen ellipsisText), read
// from the raw `layoutOf` result. `ellipsisText` is only consulted for ellipsis boxes.
function normalizeLayoutBoxMetrics(raw) {
  const rect = normalizeRect(raw);
  if (!rect) return null;
  let contentW = null;
  let contentX = null;
  let ellipsis = false;
  let ellipsisText = null;
  try {
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
      if (raw.contentW !== undefined) {
        const value = Number(raw.contentW);
        if (Number.isFinite(value) && value >= 0) contentW = value;
      }
      if (raw.contentX !== undefined) {
        const value = Number(raw.contentX);
        if (Number.isFinite(value)) contentX = value;
      }
      ellipsis = raw.ellipsis === true;
      if (ellipsis || typeof raw.ellipsisText === 'string') {
        if (typeof raw.ellipsisText === 'string') {
          ellipsisText = raw.ellipsisText;
        } else if (raw.lines && raw.lines[0] && typeof raw.lines[0].text === 'string') {
          ellipsisText = raw.lines[0].text;
        }
      }
    }
  } catch (_e) {
    contentW = null;
    contentX = null;
    ellipsis = false;
    ellipsisText = null;
  }
  return { rect, contentW, contentX, ellipsis, ellipsisText };
}


function stylePaddingWidths(style) {
  const widths = style && Array.isArray(style.paddingWidths) ? style.paddingWidths : ZERO4;
  return [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(widths[i]), 0)));
}


// M625/G3: content-box rect of a border-box rect, inset by border + padding. Falls back to the
// border box when the insets would invert the box (defensive against inconsistent layout input).
function contentBoxRect(rect, style) {
  if (!rect) return rect;
  const [borderTop, borderRight, borderBottom, borderLeft] = style.borderWidths || ZERO4;
  const [padTop, padRight, padBottom, padLeft] = stylePaddingWidths(style);
  const insetX = borderLeft + padLeft;
  const insetY = borderTop + padTop;
  const w = rect.w - insetX - (borderRight + padRight);
  const h = rect.h - insetY - (borderBottom + padBottom);
  if (w <= 0 || h <= 0) return rect;
  if (insetX === 0 && insetY === 0) return rect;
  return { x: rect.x + insetX, y: rect.y + insetY, w, h };
}


function subtreeExtentRect(node, getRect) {
  if (!node || typeof node !== 'object') return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const stack = [node];
  let guard = 0;
  while (stack.length > 0 && guard <= 200000) {
    guard += 1;
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    const r = getRect(cur);
    if (r && r.w > 0 && r.h > 0) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    }
    const kids = childrenOf(cur);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  if (!(maxX > minX && maxY > minY)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}


function contentClipRect(rect, style, parentClip, subtreeExtent) {
  const clips = style.overflowX !== OVERFLOW.VISIBLE || style.overflowY !== OVERFLOW.VISIBLE;
  if (!clips) return parentClip;
  const [top, right, bottom, left] = style.borderWidths;
  let own = {
    x: rect.x + left,
    y: rect.y + top,
    w: Math.max(0, rect.w - left - right),
    h: Math.max(0, rect.h - top - bottom),
  };
  // M710: a degenerate clip (zero width or zero height padding box) must not
  // cull the whole subtree when descendants carry real rects — e.g. a legacy
  // layout snapshot whose root/body height resolved to 0 while fixed
  // descendants span the viewport. Union the clip with the descendant extent
  // so descendants stay paintable; a genuinely empty subtree still culls.
  if ((own.w <= 0 || own.h <= 0) && subtreeExtent && subtreeExtent.w > 0 && subtreeExtent.h > 0) {
    const minX = Math.min(own.x, subtreeExtent.x);
    const minY = Math.min(own.y, subtreeExtent.y);
    const maxX = Math.max(own.x + own.w, subtreeExtent.x + subtreeExtent.w);
    const maxY = Math.max(own.y + own.h, subtreeExtent.y + subtreeExtent.h);
    own = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }
  return parentClip ? intersectRect(own, parentClip) : own;
}


function isTextNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 3) return true;
  return node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE';
}


function nodeIdOf(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}


function classifyChildren(children, getStyle) {
  const negative = [];
  const zero = [];
  const positive = [];
  for (let order = 0; order < children.length; order++) {
    const child = children[order];
    const style = child && typeof child === 'object' ? getStyle(child) : null;
    const z = style && Number.isFinite(style.zIndex) ? style.zIndex : 0;
    const entry = { child, order, z };
    if (z < 0) negative.push(entry);
    else if (z > 0) positive.push(entry);
    else zero.push(entry);
  }
  negative.sort((a, b) => a.z - b.z || a.order - b.order);
  positive.sort((a, b) => a.z - b.z || a.order - b.order);
  const ordered = [];
  for (const e of negative) ordered.push(e.child);
  for (const e of zero) ordered.push(e.child);
  for (const e of positive) ordered.push(e.child);
  return ordered;
}


function defaultTextRunProvider() {
  return null;
}


/**
 * Independent pure-JS render-plan reference (never reads kernel rows): builds
 * the expected item list from the scene's tree/style/layout/side-table inputs
 * so `assertParity` can compare the Rust kernel's output against a model that
 * is not derived from the kernel itself. `buildReference` below is the
 * public entry; `createGradientTableBuilder` and this planner stay private
 * so this helper's export surface stays identical to its previous contract.
 */
function buildReferencePlan(input = {}) {
  const { root, styleOf } = input || {};
  if (!root || typeof root !== 'object') throw new TypeError('buildReferencePlan: root is required');
  if (typeof styleOf !== 'function') throw new TypeError('buildReferencePlan: styleOf(node) is required');
  // Core animation kernel wiring (CAP_ANIM 0x400): an explicit plan-input
  // source wins over the module-level default set via `setAnimKernelAdapter`.
  const explicitAnimKernelSource = input.animKernel !== undefined && input.animKernel !== null
    ? input.animKernel
    : (input.animKernelAdapter !== undefined && input.animKernelAdapter !== null
      ? input.animKernelAdapter
      : (input.animCore !== undefined && input.animCore !== null
        ? input.animCore
        : (input.unifiedCore !== undefined && input.unifiedCore !== null ? input.unifiedCore : null)));
  const planAnimKernelAdapter = explicitAnimKernelSource !== null
    ? normalizeAnimKernelSourceValue(explicitAnimKernelSource)
    : defaultAnimKernelAdapter;
  let planAnimSession = null;
  let planAnimSessionTables = null;
  let planAnimSessionKeyframes = null;
  const planAnimUst1Cache = new WeakMap();
  const planAnimKeyframesCache = new Map();
  function disposePlanAnimSession() {
    if (planAnimSession !== null) {
      try {
        planAnimSession.dispose();
      } catch (_animSessionDisposeError) {
        // Kernel handle already released or invalid; nothing left to free.
      }
      planAnimSession = null;
      planAnimSessionTables = null;
      planAnimSessionKeyframes = null;
    }
  }
  try {
  const layoutOf = typeof input.layoutOf === 'function' ? input.layoutOf : () => null;
  const fontGlyphsOf = typeof input.fontGlyphsOf === 'function' ? input.fontGlyphsOf : null;
  const textRunsProvider = typeof input.textRunsProvider === 'function' ? input.textRunsProvider : null;
  const provider = textRunsProvider || fontGlyphsOf || defaultTextRunProvider();
  const sideTables = input.sideTables || null;
  const resourceMap = input.resourceMap || null;
  // M764: node -> registry-key bridge for inline <svg> emission. Accepts a
  // `svgResourceOf(node)` function (returning the registry key string, an
  // entry `{ key }`, or a resource object carrying `src`) or a registry-shaped
  // input (`{ get(node) }` returning the entry). Absent bridge = no svg quads.
  const rawSvgResourceOf = typeof input.svgResourceOf === 'function'
    ? input.svgResourceOf
    : (input.svgRegistry && typeof input.svgRegistry.get === 'function'
      ? (node) => input.svgRegistry.get(node)
      : (typeof input.getSvgResource === 'function'
        ? input.getSvgResource
        : (resourceMap && typeof resourceMap.svgResourceOf === 'function'
          ? resourceMap.svgResourceOf
          : null)));
  const svgKeyMemo = new Map();
  function resolveSvgResourceKey(node) {
    if (rawSvgResourceOf === null || !node || typeof node !== 'object') return null;
    if (svgKeyMemo.has(node)) return svgKeyMemo.get(node);
    let key = null;
    try {
      const out = rawSvgResourceOf(node);
      if (typeof out === 'string' && out !== '') key = out;
      else if (out && typeof out === 'object') {
        if (typeof out.key === 'string' && out.key !== '') key = out.key;
        else if (typeof out.src === 'string' && out.src !== '') key = out.src;
      }
    } catch (_svgBridgeError) {
      key = null;
    }
    svgKeyMemo.set(node, key);
    return key;
  }
  const viewport = normalizeViewport(input.viewport);
  const rootFontSize = normalizeRootFontSize(input.rootFontSize);
  const maxGradientRepeatTiles = normalizeRepeatTileLimit(input.maxGradientRepeatTiles);
  const rawBoxExtrasOf = typeof input.boxExtrasOf === 'function'
    ? input.boxExtrasOf
    : (typeof input.getBoxExtras === 'function' ? input.getBoxExtras : null);
  const rawPseudoBoxExtrasOf = typeof input.pseudoBoxExtrasOf === 'function'
    ? input.pseudoBoxExtrasOf
    : (typeof input.getPseudoBoxExtras === 'function' ? input.getPseudoBoxExtras : null);
  const rawBackgroundLayersOf = typeof input.backgroundLayersOf === 'function'
    ? input.backgroundLayersOf
    : (typeof input.getBackgroundLayers === 'function' ? input.getBackgroundLayers : null);
  const rawPseudoBackgroundLayersOf = typeof input.pseudoBackgroundLayersOf === 'function'
    ? input.pseudoBackgroundLayersOf
    : (typeof input.getPseudoBackgroundLayers === 'function' ? input.getPseudoBackgroundLayers : null);
  const rawStyleRecordV2Of = typeof input.styleRecordV2Of === 'function'
    ? input.styleRecordV2Of
    : (typeof input.getStyleRecordV2 === 'function' ? input.getStyleRecordV2 : null);
  const styleRecordV2TablesInput = input.styleRecordV2SideTables !== undefined
    ? input.styleRecordV2SideTables
    : (input.sideTablesV2 !== undefined ? input.sideTablesV2 : null);
  let planV2Tables = null;
  if (typeof styleRecordV2TablesInput === 'function') {
    try {
      planV2Tables = styleRecordV2TablesInput();
    } catch (_v2TablesError) {
      planV2Tables = null;
    }
  } else if (styleRecordV2TablesInput && typeof styleRecordV2TablesInput === 'object') {
    planV2Tables = styleRecordV2TablesInput;
  }
  if (planV2Tables !== null && typeof planV2Tables !== 'object') planV2Tables = null;
  function styleRecordV2ForNode(node, pseudo, explicitWords) {
    if (!node || typeof node !== 'object') return null;
    let words = explicitWords;
    if (rawStyleRecordV2Of) {
      if (!isStyleRecordV2Words(words)) {
        try {
          words = rawStyleRecordV2Of(node, pseudo === undefined ? null : pseudo);
        } catch (_v2ProviderError) {
          words = null;
        }
      }
      if (!isStyleRecordV2Words(words)) return null;
      return planV2Tables ? { words, tables: planV2Tables } : { words, tables: null };
    }
    // S6-4a: the v2 row comes from the provider (or an explicit row) only;
    // the legacy `node.styleRecordV2` stamp path (mixed v1+v2) is retired.
    if (!isStyleRecordV2Words(words)) return null;
    return planV2Tables ? { words, tables: planV2Tables } : { words, tables: null };
  }
  function styleRecordV2ForTextNode(node) {
    const direct = styleRecordV2ForNode(node, null);
    if (direct) return direct;
    let ownRaw = null;
    try {
      ownRaw = getRawStyle(node);
    } catch (_ownRawError) {
      ownRaw = null;
    }
    if (!ownRaw) return null;
    let parent = node && typeof node === 'object' ? node.parentNode : null;
    let guard = 0;
    while (parent && typeof parent === 'object' && guard < 64) {
      guard += 1;
      let parentRaw = null;
      try {
        parentRaw = getRawStyle(parent);
      } catch (_parentRawError) {
        parentRaw = null;
      }
      if (parentRaw === ownRaw) {
        const parentV2 = styleRecordV2ForNode(parent, null);
        if (parentV2) return parentV2;
      }
      parent = parent.parentNode;
    }
    return null;
  }
  const rawKeyframesLookup = keyframesLookupOf(
    input.keyframesOf !== undefined ? input.keyframesOf : input.getKeyframes,
  );
  const perPlanFramesMemo = new Map();
  const animationKeyframesLookup = rawKeyframesLookup === null ? null : (name) => {
    const key = String(name);
    if (perPlanFramesMemo.has(key)) return perPlanFramesMemo.get(key);
    const value = rawKeyframesLookup(key);
    perPlanFramesMemo.set(key, value);
    return value;
  };
  const animationStopsMemo = new Map();
  const animationTimeMsRaw = input.animationTimeMs !== undefined ? input.animationTimeMs : input.timeMs;
  const animationTimeMs = Number.isFinite(Number(animationTimeMsRaw)) ? Number(animationTimeMsRaw) : null;
  const animationSamplingActive = animationKeyframesLookup !== null && animationTimeMs !== null;
  const animationStartMs = Number.isFinite(Number(input.animationStartMs)) ? Number(input.animationStartMs) : 0;
  const rawAnimationStyleOf = typeof input.animationStyleOf === 'function' ? input.animationStyleOf : null;
  let animationSampleCount = 0;
  let animationRunningSampleCount = 0;
  const animationMetaTrack = input.__trackAnimationMeta !== false;
  function requirePlanAnimSession() {
    if (planAnimSession === null) planAnimSession = planAnimKernelAdapter.createSession();
    return planAnimSession;
  }
  function planAnimUst1WordsFor(tables) {
    if (tables !== null && typeof tables === 'object' && planAnimUst1Cache.has(tables)) {
      return planAnimUst1Cache.get(tables);
    }
    const words = packUst1SideTables(tables);
    if (tables !== null && typeof tables === 'object') planAnimUst1Cache.set(tables, words);
    return words;
  }
  function sampleAnimatedStyleViaCore(v2, originNode, pseudo) {
    if (planAnimKernelAdapter === null) return null;
    const animState = v2RowState({ words: v2.words, tables: v2.tables }, 'animations');
    if (!animState || !animState.available || !animState.row) return null;
    const animStyle = v2AnimationStyleFromRow(animState.row, v2.tables);
    if (!animStyle || animStyle.animations.length === 0) return null;
    const names = animStyle.animations
      .map((record) => (record && typeof record.name === 'string' ? record.name.trim() : ''))
      .filter((name) => name !== '');
    if (names.length === 0) return null;
    const spec = keyframesFromLookup(animationKeyframesLookup, names);
    if (spec.keyframes.length === 0) return null;
    const keyframesSignature = spec.keyframes.map((block) => block.name.toLowerCase()).sort().join('\u0000');
    let keyframesWords = planAnimKeyframesCache.get(keyframesSignature);
    if (keyframesWords === undefined) {
      keyframesWords = encodeKey1Keyframes(spec);
      planAnimKeyframesCache.set(keyframesSignature, keyframesWords);
    }
    const session = requirePlanAnimSession();
    const ust1Words = planAnimUst1WordsFor(v2.tables);
    if (planAnimSessionTables !== ust1Words) {
      session.setSideTables(ust1Words);
      planAnimSessionTables = ust1Words;
    }
    if (planAnimSessionKeyframes !== keyframesWords) {
      session.setKeyframes(keyframesWords);
      planAnimSessionKeyframes = keyframesWords;
    }
    const res = session.sample({
      timeMs: animationTimeMs - animationStartMs,
      styleRows: [v2.words],
      nodeRows: [{
        nodeId: nodeIdOf(originNode),
        styleRow: 0,
        pseudo: pseudoCodeOf(pseudo),
      }],
      flags: 1,
    });
    const outputTables = res.sideTables ? res.sideTables.tables : v2.tables;
    return decodeRowOverrides(v2.words, res.rows[0], outputTables);
  }
  // M699: stateful transition sampling channel. Requires both a registry and a finite
  // virtual clock; absent either leaves plans byte-identical and the registry untouched.
  const rawTransitionStyleOf = typeof input.transitionStyleOf === 'function'
    ? input.transitionStyleOf
    : (typeof input.getTransitionStyle === 'function' ? input.getTransitionStyle : null);
  const transitionRegistry = input.transitionRegistry && typeof input.transitionRegistry === 'object'
    && typeof input.transitionRegistry.advance === 'function'
    ? input.transitionRegistry
    : null;
  const transitionClockRaw = input.transitionTimeMs !== undefined ? input.transitionTimeMs : input.timeMs;
  const transitionTimeMs = transitionRegistry !== null && Number.isFinite(Number(transitionClockRaw))
    ? Number(transitionClockRaw)
    : null;
  const transitionSamplingActive = transitionRegistry !== null && transitionTimeMs !== null;
  const transitionStartMs = Number.isFinite(Number(input.transitionStartMs)) ? Number(input.transitionStartMs) : 0;
  let transitionSampleCount = 0;
  let transitionRunningSampleCount = 0;
  let transitionTrackCount = 0;
  let transitionStartedCount = 0;
  let transitionRetargetedCount = 0;
  let transitionSettledCount = 0;
  function hasRunningRecord(style, elapsedMs, overrideElapsed) {
    return hasRunningAnimationRecord(style, animationKeyframesLookup, elapsedMs, overrideElapsed);
  }
  const pseudoByNode = new Map();
  const pseudoByNodeId = new Map();
  let pseudoResolver = null;
  let pseudoSequence = 0;
  const pseudoInput = input.pseudoElements;
  if (typeof pseudoInput === 'function') {
    pseudoResolver = pseudoInput;
  } else if (pseudoInput !== undefined && pseudoInput !== null) {
    const initialPseudoEntries = [];
    appendPseudoValue(pseudoInput, null, null, initialPseudoEntries);
    registerPseudoEntries(initialPseudoEntries);
  }
  const pseudoInputActive = pseudoResolver !== null || pseudoByNode.size > 0 || pseudoByNodeId.size > 0;

  const items = [];
  const boxes = [];
  const textRuns = [];
  const textDecorations = [];
  // M871: mirror of every `::selection` highlight BOX item ({ nodeId, itemIndex,
  // rect, color, backgroundColor, foregroundColor? }, plus `pseudo` for pseudo content).
  const selectionHighlights = [];
  const images = [];
  const backdropBlurs = [];
  const filters = [];
  // M1474: CSS mix-blend-mode / isolation group boundaries. Every group emits
  // an open/close pair of LAYER_QUAD marker items (excluded from renderer draws
  // by createDrawRenderPlan, like filter/backdrop composite items) and one
  // descriptor in this mirror carrying the group-FBO options (blendMode /
  // mixBlendMode keyword, group opacity, isolated flag) plus the full-plan
  // item range [itemStart, itemEnd).
  const groups = [];
  let nextGroupId = 0;
  const elementFilterStateMemo = new WeakMap();
  const opacityIsolationTriggerMemo = new WeakMap();
  const subtreeIsolationTriggerMemo = new Map();
  const backgroundLayersMirror = [];
  const backgroundClipTextMirror = [];
  // M791: textGradient source for the element currently being visited. paintBoxSurface (element /
  // pseudo) publishes its clipped-text gradient here so the immediate text-child and pseudo-content
  // paints below resolve glyph colors against the element-box frame. Saved/restored around nested
  // visits so children that declare their own clip start from a clean frame.
  let activeTextGradient = null;
  // M1415: tree-authoritative resolved clip-path inheritance. The walk knows
  // the real DOM parent/child chain and publishes node ancestry + clip-owner
  // maps on the plan (`nodeParentIds` / `nodeClipShapes`) so the renderer
  // resolves an ancestor's concrete shape across draw slices even when the
  // ancestor item is absent from the slice. Composite items (backdrop-blur /
  // filter) are consumed outside the renderer's repack path, so they
  // additionally carry the nearest clipped ancestor's shape on the item.
  // Plans with no resolved clip geometry keep their prior exact shape.
  const nodeParentIds = new Map();
  const nodeClipShapes = new Map();
  let sawResolvedClip = false;
  let activeInheritedClip = null;
  const resolvedClipShapeOf = (style) => {
    if (!style || typeof style !== 'object') return null;
    const shape = style.resolvedClipPath;
    if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return null;
    sawResolvedClip = true;
    return shape;
  };
  const recordNodeAncestry = (nodeId, parentNodeId, ownClipShape) => {
    if (typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId < 0) return;
    if (typeof parentNodeId === 'number' && Number.isInteger(parentNodeId)) {
      nodeParentIds.set(nodeId, parentNodeId);
    }
    if (ownClipShape) nodeClipShapes.set(nodeId, cloneExtraValue(ownClipShape));
  };
  const clipChainFor = (ownClipShape, ownerNodeId, inherited) => {
    if (ownClipShape) {
      return { shape: ownClipShape, ownerNodeId: typeof ownerNodeId === 'number' ? ownerNodeId : -1 };
    }
    return inherited || null;
  };
  const textGradientColorAt = (glyphRect) => {
    if (!activeTextGradient) return null;
    const gr = activeTextGradient;
    const cx = glyphRect.x + glyphRect.w / 2;
    const cy = glyphRect.y + glyphRect.h / 2;
    return gradientColorAtFramePosition(gr.gradient, gr.geometry, gr.rect, cx, cy);
  };
  // M791: shared clipped-text gradient resolution (topmost gradient layer > explicit textGradient
  // > legacy GRAD_REF). Used by paintBoxSurface, the culled-box fallbacks, and the mirror below.
  function textGradientForStyle(style, node, pseudo, rect) {
    if (!style || style.backgroundClip !== 'text') return null;
    const ctx = {
      rect,
      fontSize: finiteOr(style.fontSize, 16),
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    };
    const layers = backgroundLayersForStyle(style, node, pseudo);
    if (Array.isArray(layers)) {
      for (const layer of layers) {
        if (layer && layer.type === 'gradient' && layer.gradient && typeof layer.gradient === 'object') {
          const norm = normalizeLayerGradient(layer.gradient, ctx);
          if (norm) return { gradient: norm.gradient, geometry: norm.geometry || null };
        }
      }
    }
    if (style.textGradient && typeof style.textGradient === 'object') {
      const norm = normalizeLayerGradient(style.textGradient, ctx);
      if (norm) return { gradient: norm.gradient, geometry: norm.geometry || null };
    }
    const legacy = normalizeGradient(resolveStyleGradientRaw(style, sideTables));
    if (legacy) return { gradient: legacy, geometry: null };
    return null;
  }

  function backgroundLayersForStyle(style, node, pseudo) {
    if (style && Array.isArray(style.backgroundLayers)) return style.backgroundLayers;
    const meta = styleV2MetaOf(style);
    if (meta && meta.backgroundLayers && meta.backgroundLayers.available && Array.isArray(meta.backgroundLayers.layers)) {
      // M172: decoded v2 row layers win; still consult the provider (cached,
      // fail-closed on errors) because assembly collects background geometry
      // and conic paint state inside getBackgroundLayers.
      getBackgroundLayersOptional(node, pseudo);
      return meta.backgroundLayers.layers;
    }
    const provided = getBackgroundLayersOptional(node, pseudo);
    if (Array.isArray(provided)) return provided;
    return provided;
  }
  const providedGradientBuilder = input.gradTableBuilder;
  const gradientTable = providedGradientBuilder
    && typeof providedGradientBuilder.begin === 'function'
    && typeof providedGradientBuilder.addStops === 'function'
    && typeof providedGradientBuilder.build === 'function'
    ? providedGradientBuilder
    : createGradientTableBuilder();
  gradientTable.begin();
  const styleCache = new Map();
  const rawStyleCache = new Map();
  const layoutCache = new Map();
  const layoutRawCache = new Map();
  const layoutMetricsCache = new Map();
  const ellipsisGlyphMemo = new Map();
  const boxExtrasCache = new Map();
  const backgroundLayersCache = new Map();
  const pseudoBackgroundLayersCache = new Map();

  function getBoxExtrasOptional(node) {
    if (!rawBoxExtrasOf || !node || typeof node !== 'object') return null;
    if (boxExtrasCache.has(node)) return boxExtrasCache.get(node);
    let value = null;
    try {
      const raw = rawBoxExtrasOf(node);
      value = raw && typeof raw === 'object' ? raw : null;
    } catch (_boxExtrasError) {
      value = null;
    }
    boxExtrasCache.set(node, value);
    return value;
  }

  // Optional background-image layer provider (element or pseudo). Cached per node / origin+pseudo per plan.
  function getBackgroundLayersOptional(node, pseudo) {
    if (!node || typeof node !== 'object') return null;
    const pseudoKey = typeof pseudo === 'string' && pseudo.length > 0 ? pseudo : null;
    if (pseudoKey === null) {
      if (!rawBackgroundLayersOf) return null;
      if (backgroundLayersCache.has(node)) return backgroundLayersCache.get(node);
      let value = null;
      try {
        const raw = rawBackgroundLayersOf(node);
        value = Array.isArray(raw) ? raw : null;
      } catch (_backgroundLayersError) {
        value = null;
      }
      backgroundLayersCache.set(node, value);
      return value;
    }
    if (!rawPseudoBackgroundLayersOf) return null;
    let byPseudo = pseudoBackgroundLayersCache.get(node);
    if (!byPseudo) {
      byPseudo = new Map();
      pseudoBackgroundLayersCache.set(node, byPseudo);
    }
    if (byPseudo.has(pseudoKey)) return byPseudo.get(pseudoKey);
    let value = null;
    try {
      const raw = rawPseudoBackgroundLayersOf(node, pseudoKey);
      value = Array.isArray(raw) ? raw : null;
    } catch (_pseudoBackgroundLayersError) {
      value = null;
    }
    byPseudo.set(pseudoKey, value);
    return value;
  }

  function getRawStyle(node) {
    if (node && typeof node === 'object') {
      if (rawStyleCache.has(node)) return rawStyleCache.get(node);
      const raw = styleOf(node);
      const value = raw === undefined ? null : raw;
      rawStyleCache.set(node, value);
      return value;
    }
    const raw = styleOf(node);
    return raw === undefined ? null : raw;
  }

  function isMalformedTypedStyleRow(value) {
    if (!value || typeof value !== 'object') return false;
    if (isStyleRecordV2Row(value)) return false;
    if (ArrayBuffer.isView(value)) return typeof value.length === 'number' && value.length !== 80;
    if (value instanceof ArrayBuffer) return value.byteLength !== 80 * 4;
    if (value.u32 && typeof value.u32.length === 'number') return value.u32.length !== 80;
    return false;
  }

  function normalizePlanStyle(raw, extras, v2) {
    if (!((raw && typeof raw === 'object') || v2 !== null)) return null;
    const rawArg = isStyleRecordV2Row(raw) || isMalformedTypedStyleRow(raw)
      ? raw
      : (v2 !== null || isStyleRecord(raw) ? null : raw);
    const normalized = normalizeStyle(rawArg, sideTables, extras, v2);
    if (v2 !== null || isStyleRecordV2Row(raw)) {
      return mergeV2HostExtrasFields(normalized, extras, (v2 && v2.words) || (isStyleRecordV2Row(raw) ? raw : null));
    }
    return normalized;
  }

  function getStyleOptional(node) {
    if (node && typeof node === 'object') {
      if (styleCache.has(node)) return styleCache.get(node);
      const raw = getRawStyle(node);
      const extras = getBoxExtrasOptional(node);
      let v2 = isTextNode(node) ? styleRecordV2ForTextNode(node) : styleRecordV2ForNode(node, null);
      if (v2 === null && planV2Tables && isStyleRecordV2Row(raw)) {
        v2 = { words: raw, tables: planV2Tables };
      }
      const normalized = normalizePlanStyle(raw, extras, v2);
      styleCache.set(node, normalized);
      return normalized;
    }
    const raw = getRawStyle(node);
    const extras = getBoxExtrasOptional(node);
    let v2 = isTextNode(node) ? styleRecordV2ForTextNode(node) : styleRecordV2ForNode(node, null);
    if (v2 === null && planV2Tables && isStyleRecordV2Row(raw)) {
      v2 = { words: raw, tables: planV2Tables };
    }
    return normalizePlanStyle(raw, extras, v2);
  }

  function getStyle(node) {
    return getStyleOptional(node) || defaultNormalizedStyle();
  }

  // M639/M655/M670: per-frame animation sampling. Returns a shallow style copy carrying the
  // sampled paint overrides (opacity/transform/colors/border widths/border style/shadowRef),
  // or the base style unchanged when sampling is inactive (no clock/keyframes input) or no
  // animation applies — keeping no-animation plans byte-identical. Optional `animationStyleOf`
  // supplies structured `getAnimationStyle` records (`{ animations }`); `animationPauseEntryOf`
  // returns `{ pausedElapsedMs: number[] }` per node/pseudo for runtime mid-flight pause tracking.
  function sampledStyleFor(style, originNode, pseudo) {
    let animatedStyle = style;
    if (animationSamplingActive && style) {
      const styleMeta = styleV2MetaOf(style);
      const v2AnimationStyle = styleMeta && styleMeta.animationStyle ? styleMeta.animationStyle : null;
      let structured = v2AnimationStyle || null;
      if (!structured && typeof rawAnimationStyleOf === 'function') {
        try {
          structured = rawAnimationStyleOf(originNode, pseudo);
        } catch (_animStyleError) {
          structured = null;
        }
      }
      const hasShorthand = (typeof style.animation === 'string' && style.animation.trim().length > 0)
        || Boolean(v2AnimationStyle && Array.isArray(v2AnimationStyle.animations) && v2AnimationStyle.animations.length > 0);
      // M747: the pause entry is also the removal signal — a tracked origin whose
      // records vanished must clear its runtime origin state even when this visit
      // has neither shorthand nor structured records to sample.
      if (typeof input.animationPauseEntryOf === 'function' && !hasShorthand && !structured) {
        try {
          input.animationPauseEntryOf(originNode, pseudo, style);
        } catch (_pauseError) {
          // Removal notification is best-effort; sampling proceeds statically.
        }
      }
      if (hasShorthand || structured) {
        let effectiveStyle = style;
        if (structured) {
          const records = structured.animations !== undefined ? structured.animations : structured;
          if (records && (Array.isArray(records) || typeof records === 'object')) {
            effectiveStyle = copyStyleV2Meta(style, { ...style, animations: records });
          }
        }
        let overrideRecordElapsedMs = null;
        if (typeof input.animationPauseEntryOf === 'function') {
          let pauseEntry = null;
          try {
            pauseEntry = input.animationPauseEntryOf(originNode, pseudo, effectiveStyle);
          } catch (_pauseError) {
            pauseEntry = null;
          }
          if (pauseEntry && Array.isArray(pauseEntry.recordElapsedMs)) {
            overrideRecordElapsedMs = pauseEntry.recordElapsedMs;
          }
        }
        let animated = null;
        // Production sampling routes through the unified core (`air_anim_*`,
        // CAP_ANIM 0x400). The kernel ABI takes the StyleRecord v2 row + UST1
        // side tables + KEY1 keyframes and has no viewport/rootFontSize or
        // per-record pause-elapsed parameters; `recordElapsedMs` /
        // `__pauseElapsedOverride` stay runtime-side pause bookkeeping only
        // (documented migration gap, no JS fallback sampler here). The
        // kernel-mode host sampler (`host-animation-sampler.mjs`) carries
        // `recordElapsedMs` as ANC1 pause entries; the runtime still encodes
        // per-element creation origins as animation-delay for this JS path.
        let v2SampleContext = styleRecordV2ForNode(originNode, pseudo);
        if (v2SampleContext === null && planV2Tables && originNode && typeof originNode === 'object') {
          let sampleRaw = null;
          try {
            sampleRaw = getRawStyle(originNode);
          } catch (_sampleRawError) {
            sampleRaw = null;
          }
          if (isStyleRecordV2Row(sampleRaw)) {
            v2SampleContext = { words: sampleRaw, tables: planV2Tables };
          }
        }
        if (v2SampleContext && v2SampleContext.words && v2SampleContext.tables) {
          try {
            animated = sampleAnimatedStyleViaCore(v2SampleContext, originNode, pseudo);
          } catch (sampleError) {
            if (isAnimKernelAdapterError(sampleError)) throw sampleError;
            animated = null;
          }
        }
        if (animationMetaTrack) {
          animationSampleCount += 1;
          if (hasRunningRecord(effectiveStyle, animationTimeMs - animationStartMs, overrideRecordElapsedMs)) animationRunningSampleCount += 1;
        }
        if (animated) {
          const out = copyStyleV2Meta(style, { ...style });
          if (animated.opacity !== undefined) out.opacity = animated.opacity;
          if (animated.transform !== undefined) {
            out.transform = animated.transform.slice();
            out.transformRef = null;
          }
          if (animated.color !== undefined) out.color = animated.color.slice();
          if (animated.bgColor !== undefined) out.bgColor = animated.bgColor.slice();
          if (animated.borderColor !== undefined) out.borderColor = animated.borderColor.slice();
          if (animated.borderWidths !== undefined) out.borderWidths = animated.borderWidths.slice();
          if (animated.borderWidth !== undefined) out.borderWidth = animated.borderWidth;
          if (animated.borderStyle !== undefined) out.borderStyle = animated.borderStyle;
          if (animated.radius !== undefined) out.radius = animated.radius.slice();
          if (animated.visibility !== undefined) {
            out.visibility = animated.visibility;
            out.visibilityExplicit = true;
          }
          if (animated.shadowRef !== undefined) out.shadowRef = animated.shadowRef.map((layer) => ({ ...layer, color: layer.color.slice() }));
          if (animated.textShadowRef !== undefined) {
            out.textShadowRef = animated.textShadowRef.map((layer) => ({ x: layer.x, y: layer.y, blur: layer.blur, color: layer.color.slice() }));
          }
          animatedStyle = out;
        }
      }
    }
    if (!transitionSamplingActive || !style) return animatedStyle;
    let computed = null;
    try {
      computed = captureTransitionComputed(style, sideTables);
    } catch (_transitionCaptureError) {
      computed = null;
    }
    if (!computed) return animatedStyle;
    let transitionStructured = null;
    const transitionStyleMeta = styleV2MetaOf(style);
    if (transitionStyleMeta && transitionStyleMeta.animationStyle
      && Array.isArray(transitionStyleMeta.animationStyle.transitions)
      && transitionStyleMeta.animationStyle.transitions.length > 0) {
      transitionStructured = { transitions: transitionStyleMeta.animationStyle.transitions };
    }
    if (!transitionStructured && typeof rawTransitionStyleOf === 'function') {
      try {
        transitionStructured = rawTransitionStyleOf(originNode, pseudo);
      } catch (_transitionStyleError) {
        transitionStructured = null;
      }
    }
    const transitionRecords = resolveTransitionRecordsForStyle(style, transitionStructured);
    let result = null;
    try {
      result = transitionRegistry.advance({
        node: originNode,
        pseudo,
        computed,
        transitionRecords,
        timeMs: transitionTimeMs,
        startMs: transitionStartMs,
        animKernelAdapter: planAnimKernelAdapter,
      });
    } catch (transitionAdvanceError) {
      if (isAnimKernelAdapterError(transitionAdvanceError)) throw transitionAdvanceError;
      result = null;
    }
    transitionSampleCount += 1;
    if (result) {
      if (Number(result.runningCount) > 0) transitionRunningSampleCount += 1;
      transitionTrackCount += Number(result.trackCount) || 0;
      transitionStartedCount += Number(result.startedCount) || 0;
      transitionRetargetedCount += Number(result.retargetedCount) || 0;
      transitionSettledCount += Number(result.settledCount) || 0;
    }
    if (!result || !result.overrides) return animatedStyle;
    return applyTransitionStyleOverrides(animatedStyle, result.overrides);
  }

  function getLayoutRect(node) {
    if (node && typeof node === 'object') {
      if (layoutCache.has(node)) return layoutCache.get(node);
      const raw = layoutOf(node);
      const normalized = normalizeRect(raw);
      layoutCache.set(node, normalized);
      layoutRawCache.set(node, raw);
      return normalized;
    }
    return normalizeRect(layoutOf(node));
  }

  // M1242: whether any node in `node`'s subtree carries a layout box. A
  // `display:none` subtree has NO boxes at all (air-layout drops the whole
  // subtree), distinguishing it from a box-generating element whose own box
  // is missing while descendants were laid out (partial fixtures).
  function subtreeHasLayoutBox(node) {
    if (!node || typeof node !== 'object') return false;
    const stack = [node];
    let guard = 0;
    while (stack.length > 0 && guard <= 200000) {
      guard += 1;
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object') continue;
      if (getLayoutRect(cur)) return true;
      const kids = childrenOf(cur);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return false;
  }

  // M947: layout boxes that resolved a %-bearing pure-translation transform at
  // layout time (M922) have ALREADY had `resolvedTransform`'s (tx, ty) baked into
  // their layout records (and their descendants' records). Returning the resolved
  // matrix as the item matrix therefore pairs with the pre-transform rect so the
  // shader applies the translation exactly once (rect.x - tx + tx = rect.x), while
  // item.matrix still carries the resolved `-100px` rather than dropping `%` or
  // double-shifting. Non-translation matrices never shifted layout boxes.
  function layoutBoxResolvedTransform(node) {
    if (!node || typeof node !== 'object') return null;
    const raw = layoutRawCache.get(node);
    if (!raw || typeof raw !== 'object') return null;
    let rt = null;
    try { rt = raw.resolvedTransform; } catch (_rtError) { return null; }
    if (!rt) return null;
    return normalizeMatrix(rt);
  }

  function isPureTranslation(m) {
    return Array.isArray(m) && m.length === 6
      && m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;
  }

  function elementLocalTransform(node, style, rect, pseudo = false) {
    const boxW = rect ? rect.w : undefined;
    const boxH = rect ? rect.h : undefined;
    const fromLayout = pseudo ? null : layoutBoxResolvedTransform(node);
    let matrix = fromLayout
      || (style.transform !== undefined && style.transform !== null ? normalizeMatrix(style.transform, boxW, boxH) : null)
      || normalizeMatrix(resolveStyleTransformSide(style, sideTables), boxW, boxH);
    if (!matrix) return { matrix: IDENTITY_MATRIX, bakedShift: null };
    const bakedShift = fromLayout && isPureTranslation(fromLayout) ? [fromLayout[4], fromLayout[5]] : null;
    return { matrix, bakedShift };
  }

  // M850: full layout metrics (rect + contentW + M740 ellipsis flag) for ellipsis paint
  // truncation. `layoutOf(node)` is consulted once per node per plan through layoutCache.
  function getLayoutMetrics(node) {
    if (node && typeof node === 'object') {
      if (layoutMetricsCache.has(node)) return layoutMetricsCache.get(node);
      let metrics = null;
      try {
        metrics = normalizeLayoutBoxMetrics(layoutOf(node));
      } catch (_layoutError) {
        metrics = null;
      }
      layoutMetricsCache.set(node, metrics);
      return metrics;
    }
    try {
      return normalizeLayoutBoxMetrics(layoutOf(node));
    } catch (_layoutError) {
      return null;
    }
  }

  // M1439: style signature for the per-plan U+2026 probe memo (font face + size + tracking).
  function ellipsisFontSignature(style) {
    const s = style && typeof style === 'object' ? style : {};
    let family = '';
    if (Array.isArray(s.fontFamilyList) && s.fontFamilyList.length > 0) {
      family = s.fontFamilyList.filter((name) => typeof name === 'string').join(',');
    } else if (typeof s.fontFamilyCss === 'string' && s.fontFamilyCss !== '') {
      family = s.fontFamilyCss;
    } else if (typeof s.fontFamily === 'string') {
      family = s.fontFamily;
    }
    const size = Number.isFinite(Number(s.fontSize)) ? Number(s.fontSize) : '';
    const weight = Number.isFinite(Number(s.fontWeight)) ? Number(s.fontWeight) : '';
    const fontStyle = typeof s.fontStyle === 'string' ? s.fontStyle : '';
    const spacing = Number.isFinite(Number(s.letterSpacing)) ? Number(s.letterSpacing) : 0;
    return `${family}|${size}|${weight}|${fontStyle}|${spacing}`;
  }

  // M1439: shape a synthetic "……" text node through the text provider (same parentless nodeType:3
  // pattern emitPseudoContent uses) to get the real U+2026 atlas cell: UVs/page/shape from the first
  // ellipsis quad and the pen advance from the two ellipsis pen positions (bearing offsets cancel and
  // letter-spacing between the two ellipsis glyphs is included exactly like layout's measure).
  // Memoized per font style per plan (null cached too, so a stub provider without code points is
  // probed once and the legacy UV-proxy fallback stays in effect).
  function probeEllipsisGlyph(providerFn, providerCtx, style) {
    const key = ellipsisFontSignature(style);
    if (ellipsisGlyphMemo.has(key)) return ellipsisGlyphMemo.get(key);
    let descriptor = null;
    try {
      if (typeof providerFn === 'function' && providerCtx && typeof providerCtx === 'object') {
        const synthetic = {
          nodeId: ELLIPSIS_PROBE_NODE_ID,
          nodeType: 3,
          tagName: '#TEXT',
          textContent: ELLIPSIS_PROBE_TEXT,
          childNodes: [],
        };
        const rect = providerCtx.rect && typeof providerCtx.rect === 'object' ? providerCtx.rect : null;
        const probeCtx = { ...providerCtx, node: synthetic };
        const raw = providerFn(synthetic, probeCtx);
        if (raw !== null && raw !== undefined) {
          const probeRuns = normalizeTextRuns(synthetic, raw, rect);
          const probeGlyphs = [];
          for (const probeRun of probeRuns) {
            if (probeRun && Array.isArray(probeRun.glyphs)) {
              for (const glyph of probeRun.glyphs) probeGlyphs.push(glyph);
            }
          }
          if (probeGlyphs.length >= 2) {
            const first = probeGlyphs[0];
            const second = probeGlyphs[1];
            const advance = second.rect.x - first.rect.x;
            const uvsOk = Array.isArray(first.uvs) && first.uvs.length === 4
              && first.uvs.every((v) => Number.isFinite(v));
            const pageOk = typeof first.textureRef === 'number' && Number.isFinite(first.textureRef)
              && first.textureRef >= 0;
            if (glyphCodePointOf(first) === ELLIPSIS_CODE_POINT && uvsOk && pageOk
              && Number.isFinite(advance) && advance > 0
              && first.rect.w > 0 && first.rect.h > 0) {
              const originX = rect && Number.isFinite(rect.x) ? rect.x : 0;
              const originY = rect && Number.isFinite(rect.y) ? rect.y : 0;
              descriptor = {
                uvs: first.uvs,
                textureRef: first.textureRef,
                color: first.color,
                textFillColor: first.textFillColor,
                textStroke: first.textStroke,
                rect: {
                  x: first.rect.x - originX,
                  y: first.rect.y - originY,
                  w: first.rect.w,
                  h: first.rect.h,
                },
                advance,
              };
            }
          }
        }
      }
    } catch (_ellipsisProbeError) {
      descriptor = null;
    }
    ellipsisGlyphMemo.set(key, descriptor);
    return descriptor;
  }

  // M1439: resolve the U+2026 glyph for one truncated run. A U+2026 already present in the run
  // (prefer the last one — the provider already shaped an ellipsized line) is returned as
  // `{ glyph, advance, alreadyPresent: true }`; otherwise the memoized "……" probe descriptor (or
  // null when the provider exposes no U+2026 quad).
  function resolveEllipsisGlyph(run, providerFn, providerCtx, style) {
    const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : null;
    if (glyphs) {
      for (let i = glyphs.length - 1; i >= 0; i -= 1) {
        const glyph = glyphs[i];
        if (glyphCodePointOf(glyph) !== ELLIPSIS_CODE_POINT) continue;
        let advance = null;
        if (i + 1 < glyphs.length) {
          const delta = glyphs[i + 1].rect.x - glyph.rect.x;
          if (Number.isFinite(delta) && delta > 0) advance = delta;
        }
        if (advance === null) {
          const probe = probeEllipsisGlyph(providerFn, providerCtx, style);
          advance = probe ? probe.advance : null;
        }
        return { glyph, advance, alreadyPresent: true, index: i };
      }
    }
    return probeEllipsisGlyph(providerFn, providerCtx, style);
  }

  // M850: emit the BOX bars for one run's text decoration after its glyphs. Bars paint in
  // layout space converted to screen px, clipped to the active clip, colored by the
  // decoration color (currentColor falls back to the run fill) premultiplied by opacity,
  // and mirrored into `textDecorations` ({ nodeId, itemIndex, line, style, rect, color,
  // thickness }, plus `pseudo` for pseudo content).
  function emitTextDecorationBars(bars, record, fallbackColor, nodeId, opacity, clipScreen, matrix, fontSize, pseudo) {
    if (!Array.isArray(bars) || bars.length === 0 || !record) return;
    if (Array.isArray(record.color) && record.color.length >= 4 && !(record.color[3] > 0)) return;
    const meta = decorationMetaOf(record);
    const originColor = meta && Array.isArray(meta.originColor) ? meta.originColor : null;
    const baseColor = record.color ? record.color.slice()
      : (originColor ? originColor.slice() : (Array.isArray(fallbackColor) ? fallbackColor.slice() : [0, 0, 0, 1]));
    baseColor[3] = clamp01(baseColor[3] * opacity);
    if (!(baseColor[3] > 0)) return;
    for (const bar of bars) {
      const screen = toScreenRect(bar.rect, viewport);
      if (!rectIntersectsClip(screen, clipScreen)) continue;
      if (Array.isArray(clipScreen) && clipScreen.length >= 4 && clipScreen[2] > 0 && clipScreen[3] > 0) {
        const left = Math.max(screen[0], clipScreen[0]);
        const right = Math.min(screen[0] + screen[2], clipScreen[0] + clipScreen[2]);
        const top = Math.max(screen[1], clipScreen[1]);
        const bottom = Math.min(screen[1] + screen[3], clipScreen[1] + clipScreen[3]);
        if (!(right > left && bottom > top)) continue;
        screen[0] = left;
        screen[1] = top;
        screen[2] = right - left;
        screen[3] = bottom - top;
      }
      const index = emitItem({
        kind: RENDER_KIND.BOX,
        role: 'text-decoration',
        nodeId,
        rect: screen,
        radius: ZERO4,
        color: baseColor,
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: matrix || IDENTITY_MATRIX,
        clipRect: clipScreen,
        textureRef: null,
        texOrAtlasPage: 0,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: ZERO4,
        fontSize,
        textDecoration: {
          line: bar.line,
          style: bar.style,
          color: baseColor.slice(),
          thickness: bar.thickness,
          offset: record.offset !== undefined ? record.offset : null,
        },
        ...(pseudo ? { pseudo } : null),
      });
      textDecorations.push({
        nodeId,
        itemIndex: index,
        line: bar.line,
        style: bar.style,
        rect: screen.slice(),
        color: baseColor.slice(),
        thickness: bar.thickness,
        ...(pseudo ? { pseudo } : null),
      });
    }
  }

  // M871: emit the `::selection` highlight BOX items for one run's selected
  // segments BEFORE its glyphs (the background paints under the ink). The
  // effective record is the declared `::selection` style (nearest ancestor
  // wins, like text-stroke) or the platform default highlight
  // (DEFAULT_SELECTION_STYLE) when none is declared; the segment glyphs
  // themselves recolor through the glyph paint when the record declares a
  // `color`. Mirrors into `selectionHighlights` ({ nodeId, itemIndex, rect,
  // color, backgroundColor, color? }, plus `pseudo` for pseudo content).
  function emitSelectionHighlights(segments, styleRecord, nodeId, opacity, clipScreen, matrix, fontSize, pseudo) {
    if (!Array.isArray(segments) || segments.length === 0) return;
    const record = styleRecord
      ? cloneSelectionStyle(styleRecord)
      : {
        backgroundColor: DEFAULT_SELECTION_STYLE.backgroundColor.slice(),
        color: DEFAULT_SELECTION_STYLE.color ? DEFAULT_SELECTION_STYLE.color.slice() : null,
      };
    if (!record) return;
    const background = record.backgroundColor
      ? record.backgroundColor.slice()
      : DEFAULT_SELECTION_STYLE.backgroundColor.slice();
    background[3] = clamp01(background[3] * opacity);
    if (!(background[3] > 0)) return;
    for (const segment of segments) {
      const screen = toScreenRect(segment.rect, viewport);
      if (!rectIntersectsClip(screen, clipScreen)) continue;
      const index = emitItem({
        kind: RENDER_KIND.BOX,
        role: 'selection',
        nodeId,
        rect: screen,
        radius: ZERO4,
        color: background,
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: matrix || IDENTITY_MATRIX,
        clipRect: clipScreen,
        textureRef: null,
        texOrAtlasPage: 0,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: ZERO4,
        fontSize,
        selectionStyle: record,
        ...(pseudo ? { pseudo } : null),
      });
      selectionHighlights.push({
        nodeId,
        itemIndex: index,
        rect: screen.slice(),
        color: background.slice(),
        backgroundColor: background.slice(),
        ...(record.color ? { foregroundColor: record.color.slice() } : null),
        ...(pseudo ? { pseudo } : null),
      });
    }
  }

  // M1391: pattern code carried for non-solid visible borders (matches the shader's
  // BORDER_PATTERN / EXTRA_SLOTS.borderPattern contract in air-render/shaders.mjs).
  // `style.borderStyle` is the normalized BORDER_STYLE enum (solid=1, dashed=2, dotted=3);
  // solid/none yield 0 so legacy item shapes and packed slots stay byte-identical.
  function borderPatternCode(raw) {
    if (raw === BORDER_STYLE.DASHED || raw === BORDER_STYLE.DOTTED) return raw;
    return 0;
  }

  // M1069: attach `borderWidths: [top, right, bottom, left]` only when a box-family item
  // has a visible border whose four side widths are not all equal (and at least one side
  // is positive). Uniform widths, zero borders, invisible border color, and non-box kinds
  // omit the field so legacy item/box snapshots and the uniform shader path stay byte-identical.
  function nonUniformBorderWidths4(raw) {
    if (raw === undefined || raw === null) return null;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length < 4) return null;
      const w = [
        Math.max(0, finiteOr(Number(raw[0]), 0)),
        Math.max(0, finiteOr(Number(raw[1]), 0)),
        Math.max(0, finiteOr(Number(raw[2]), 0)),
        Math.max(0, finiteOr(Number(raw[3]), 0)),
      ];
      if (w[0] === w[1] && w[1] === w[2] && w[2] === w[3]) return null;
      return w[0] > 0 || w[1] > 0 || w[2] > 0 || w[3] > 0 ? w : null;
    }
    if (typeof raw === 'object' && (raw.top !== undefined || raw.left !== undefined)) {
      return nonUniformBorderWidths4([raw.top, raw.right, raw.bottom, raw.left]);
    }
    return null;
  }

  function emitItem(fields) {
    const rawTexture = fields.textureRef !== undefined ? fields.textureRef : null;
    const pageSource = fields.texOrAtlasPage !== undefined
      ? fields.texOrAtlasPage
      : (typeof rawTexture === 'number' ? rawTexture : 0);
    const item = {
      kind: fields.kind,
      role: fields.role || 'box',
      nodeId: fields.nodeId !== undefined ? fields.nodeId : -1,
      rect: fields.rect.slice(),
      radius: (fields.radius || ZERO4).slice(),
      color: (fields.color || TRANSPARENT).slice(),
      borderColor: (fields.borderColor || TRANSPARENT).slice(),
      borderWidth: Math.max(0, finiteOr(fields.borderWidth, 0)),
      matrix: (fields.matrix || IDENTITY_MATRIX).slice(),
      clipRect: fields.clipRect ? fields.clipRect.slice() : null,
      textureRef: rawTexture,
      texOrAtlasPage: Math.max(0, exactInt(pageSource, 0)),
      glyphUvs: fields.glyphUvs ? fields.glyphUvs.slice() : null,
      uvRect: fields.uvRect ? fields.uvRect.slice() : null,
      auxHandle: exactInt(fields.auxHandle !== undefined ? fields.auxHandle : -1, -1),
      flags: exactInt(fields.flags, 0),
      opacity: clamp01(finiteOr(fields.opacity, 1)),
      extra: (fields.extra || ZERO4).slice(),
    };
    // M1492: only elliptical boxes (ry differs from rx) gain radiusY, keeping
    // circular plans byte-identical to the pre-ellipse item shape.
    if (fields.radiusY !== undefined && fields.radiusY !== null) {
      const ry = Array.from(fields.radiusY, (v) => Math.max(0, finiteOr(v, 0)));
      if (!sameRadii4(item.radius, ry)) item.radiusY = ry;
    }
    if (fields.text !== undefined) item.text = fields.text;
    if (fields.fontSize !== undefined) item.fontSize = fields.fontSize;
    if (fields.letterSpacing !== undefined) item.letterSpacing = fields.letterSpacing;
    if (fields.shadow) item.shadow = fields.shadow;
    if (fields.gradient) item.gradient = fields.gradient;
    if (fields.resourceId !== undefined) item.resourceId = fields.resourceId;
    if (fields.src !== undefined) item.src = fields.src;
    if (fields.objectFit !== undefined) item.objectFit = fields.objectFit;
    if (fields.objectPosition !== undefined) item.objectPosition = fields.objectPosition;
    if (fields.contentRect !== undefined) item.contentRect = fields.contentRect;
    if (fields.bounds !== undefined) item.bounds = fields.bounds.slice();
    if (fields.blur !== undefined) item.blur = fields.blur;
    if (fields.backdropBlur !== undefined) item.backdropBlur = fields.backdropBlur;
    if (fields.backdrop !== undefined) item.backdrop = fields.backdrop;
    if (fields.clipPath !== undefined && fields.clipPath !== null) item.clipPath = cloneExtraValue(fields.clipPath);
    // M745: concrete clip geometry (absolute layout px) + its reference box,
    // cloned like the symbolic clipPath so plans never alias provider records.
    if (fields.resolvedClipPath !== undefined && fields.resolvedClipPath !== null) {
      item.resolvedClipPath = cloneExtraValue(fields.resolvedClipPath);
    } else if ((item.kind === RENDER_KIND.BACKDROP_BLUR || item.role === 'backdrop-blur' || item.role === 'filter'
      || item.role === GROUP_ROLE_OPEN || item.role === GROUP_ROLE_CLOSE)
      && activeInheritedClip && activeInheritedClip.shape) {
      // M1415: composite items (backdrop-blur / filter) are consumed outside
      // the renderer's repack path, so they carry the nearest clipped
      // ancestor's concrete shape directly for parseItemMask; ordinary
      // descendant draw items stay metadata-free and resolve the clip through
      // the plan-level tree ancestry maps in the renderer.
      item.resolvedClipPath = cloneExtraValue(activeInheritedClip.shape);
    }
    if (fields.clipBox !== undefined && fields.clipBox !== null) item.clipBox = cloneExtraValue(fields.clipBox);
    // M1474: group boundary markers / group-FBO options.
    if (fields.groupId !== undefined) item.groupId = exactInt(fields.groupId, 0);
    if (fields.groupBoundary !== undefined) item.groupBoundary = fields.groupBoundary;
    if (fields.mixBlendMode !== undefined) item.mixBlendMode = fields.mixBlendMode;
    if (fields.blendMode !== undefined) item.blendMode = fields.blendMode;
    if (fields.isolation !== undefined) item.isolation = fields.isolation;
    if (fields.isolated !== undefined) item.isolated = Boolean(fields.isolated);
    if (fields.itemStart !== undefined) item.itemStart = exactInt(fields.itemStart, 0);
    if (fields.itemEnd !== undefined) item.itemEnd = exactInt(fields.itemEnd, 0);
    if (fields.filter !== undefined && Array.isArray(fields.filter) && fields.filter.length > 0) {
      item.filter = normalizeFilterChain(fields.filter);
    }
    // M851: composite filter state rides the LAYER_QUAD filter item. The state
    // descriptor (filterState) and its `filter` alias are cloned per item so
    // plans never alias the builder output shared across element visits.
    if (fields.filterState !== undefined && fields.filterState !== null) {
      const stateCopy = cloneFilterState(fields.filterState);
      if (stateCopy) {
        item.filterState = stateCopy;
        item.filter = {
          blur: stateCopy.blurPx !== undefined ? stateCopy.blurPx : 0,
          blurPx: stateCopy.blurPx !== undefined ? stateCopy.blurPx : 0,
          steps: stateCopy.steps,
          alpha: stateCopy.alpha,
          filterAlpha: stateCopy.filterAlpha !== undefined ? stateCopy.filterAlpha : stateCopy.alpha,
          clampEachStep: stateCopy.clampEachStep,
          stepCount: stateCopy.stepCount,
          needsOffscreenPass: stateCopy.needsOffscreenPass,
          supported: stateCopy.supported,
          unsupported: stateCopy.unsupported,
          state: stateCopy,
        };
      }
    }
    if (fields.backdropFilter !== undefined && Array.isArray(fields.backdropFilter) && fields.backdropFilter.length > 0) {
      item.backdropFilter = normalizeFilterChain(fields.backdropFilter);
    }
    if (fields.fontVariantNumeric !== undefined && Array.isArray(fields.fontVariantNumeric)) {
      item.fontVariantNumeric = fields.fontVariantNumeric.slice();
    }
    if (fields.textStroke !== undefined && fields.textStroke !== null) {
      item.textStroke = { width: fields.textStroke.width, color: fields.textStroke.color.slice() };
    }
    if (fields.textFillColor !== undefined && fields.textFillColor !== null) {
      item.textFillColor = fields.textFillColor.slice();
    }
    if (fields.textGradient !== undefined && fields.textGradient !== null) {
      // M791: per-glyph gradient fill (background-clip:text). Deep-cloned so plans never alias the
      // normalized style's stops; stopBase/stopCount ride along when the source was table-interned.
      const src = fields.textGradient;
      const copy = { ...src };
      if (Array.isArray(src.stops)) {
        copy.stops = src.stops.map((stop) => ({ offset: stop.offset, color: stop.color.slice() }));
      }
      item.textGradient = copy;
    }
    // M712: element transform-origin token (verbatim, cloned). GLYPH quads are sub-rects of the
    // element box, so the element pivot cannot be expressed against their rect; they keep the
    // legacy zero origin slots (identity glyph matrices make the origin a no-op in the shader).
    if (fields.transformOrigin !== undefined && fields.transformOrigin !== null && fields.kind !== RENDER_KIND.GLYPH) {
      const originToken = normalizeTransformOriginRecord(fields.transformOrigin);
      if (originToken) item.transformOrigin = originToken;
    }
    if (fields.textShadow !== undefined && fields.textShadow !== null) {
      const layers = normalizeTextShadowLayers(fields.textShadow);
      if (layers.length > 0) item.textShadow = layers;
    }
    if (fields.layerIndex !== undefined) item.layerIndex = fields.layerIndex;
    if (fields.layerCount !== undefined) item.layerCount = fields.layerCount;
    if (fields.tileIndex !== undefined) item.tileIndex = fields.tileIndex;
    if (fields.tileCount !== undefined) item.tileCount = fields.tileCount;
    if (fields.gradientRepeat !== undefined) item.gradientRepeat = fields.gradientRepeat;
    if (fields.gradientFallback !== undefined) item.gradientFallback = fields.gradientFallback;
    if (fields.pseudo !== undefined) item.pseudo = fields.pseudo;
    if (fields.placeholder === true) item.placeholder = true;
    // M850: carried metadata for text emission — textDecoration metadata is rebuilt
    // (never aliased); the ellipsis flag is a boolean marker on the truncated glyphs.
    if (fields.textDecoration !== undefined && fields.textDecoration !== null) {
      const record = fields.textDecoration;
      if (Array.isArray(record.lines)) {
        const cloned = cloneTextDecoration(record);
        if (cloned && cloned.lines.length > 0) item.textDecoration = cloned;
      } else if (typeof record.line === 'string' && record.line) {
        item.textDecoration = {
          line: record.line,
          style: typeof record.style === 'string' ? record.style : 'solid',
          color: Array.isArray(record.color) ? record.color.slice() : null,
          thickness: finiteOr(Number(record.thickness), 0),
          offset: record.offset !== undefined ? record.offset : null,
        };
      }
    }
    // M871: selected-glyph marker on GLYPH items (selection highlight boxes
    // carry the full `selectionStyle` record below).
    if (fields.selected === true) item.selected = true;
    if (fields.selectionStyle !== undefined && fields.selectionStyle !== null) {
      const cloned = cloneSelectionStyle(fields.selectionStyle);
      if (cloned) item.selectionStyle = cloned;
    }
    if (fields.ellipsis === true) item.ellipsis = true;
    if ((item.kind === RENDER_KIND.BOX || item.kind === RENDER_KIND.LINEAR_GRAD || item.kind === RENDER_KIND.RADIAL_GRAD)
      && item.borderWidth > 0
      && Array.isArray(item.borderColor) && item.borderColor[3] > 0) {
      const perSide = nonUniformBorderWidths4(fields.borderWidths);
      if (perSide) item.borderWidths = perSide;
    }
    // M1391: non-solid visible borders carry their pattern (`borderStyle` + explicit `aExtra`
    // [borderWidth, borderPattern, 0, 0]) through the packed instance to the shader. Only the
    // dashed/dotted branches attach these fields; solid borders omit both (byte-identical).
    // The explicit `aExtra` quad is what air-render/batch.mjs `createInstanceFields` keeps
    // verbatim through renderer repack (its generic BOX `extra` path resets to [bw, 0, 0, 0]).
    if (fields.borderStyle === BORDER_STYLE.DASHED || fields.borderStyle === BORDER_STYLE.DOTTED) {
      item.borderStyle = fields.borderStyle;
      item.aExtra = [item.borderWidth, fields.borderStyle, 0, 0];
      // M1391 rework (rev r1 P2): non-uniform dashed/dotted BOX borders keep the
      // uniform shader path instead of batch.mjs per-side strip decomposition
      // (which painted those strips solid). The four widths ride the otherwise
      // unused BOX `uvRect` slot ([top, right, bottom, left] CSS px; the shader
      // reads vUVRect), and `borderWidths` is dropped so
      // expandPerSideBorderSpecs sees a uniform spec and leaves the item intact.
      // Uniform dashed writes the [0, 0, 0, 0] sentinel (all-equal in GLSL).
      if (item.kind === RENDER_KIND.BOX) {
        if (item.borderWidths) {
          item.uvRect = item.borderWidths.slice();
          delete item.borderWidths;
        } else {
          item.uvRect = [0, 0, 0, 0];
        }
      }
    }
    const index = items.length;
    items.push(item);
    return index;
  }

  // Metadata fields derived from parsed box extras; absent/empty/default-only extras contribute nothing so
  // legacy item shapes stay byte-compatible when no meaningful box extras are present.
  function extrasItemFields(style) {
    if (!style || typeof style !== 'object') return null;
    const clipPath = style.clipPath !== undefined && style.clipPath !== null ? style.clipPath : null;
    // M745: concrete clip geometry resolved by the assembly/runtime against
    // the element border box (absolute layout px). Metadata only: the
    // rectangular `clipRect` scissor is unchanged, so polygon cut corners
    // still paint until a render consumer tessellates resolvedClipPath.
    const resolvedClipPath = style.resolvedClipPath !== undefined && style.resolvedClipPath !== null
      ? style.resolvedClipPath
      : null;
    const clipBox = style.clipBox !== undefined && style.clipBox !== null ? style.clipBox : null;
    const filter = Array.isArray(style.filter) && style.filter.length > 0 ? style.filter : null;
    const backdropFilter = Array.isArray(style.backdropFilter) && style.backdropFilter.length > 0 ? style.backdropFilter : null;
    const fontVariantNumeric = meaningfulFontVariantNumeric(style.fontVariantNumeric);
    const transformOrigin = normalizeTransformOriginRecord(style.transformOrigin);
    if (clipPath === null && resolvedClipPath === null && filter === null && backdropFilter === null && fontVariantNumeric === null && transformOrigin === null) return null;
    const out = {};
    if (clipPath !== null) out.clipPath = clipPath;
    if (resolvedClipPath !== null) out.resolvedClipPath = resolvedClipPath;
    if (clipBox !== null) out.clipBox = clipBox;
    if (filter !== null) out.filter = filter;
    if (backdropFilter !== null) out.backdropFilter = backdropFilter;
    if (fontVariantNumeric !== null) out.fontVariantNumeric = fontVariantNumeric;
    // M712: any declared origin pivots the element paint (even the CSS-default center token).
    if (transformOrigin !== null) out.transformOrigin = transformOrigin;
    return out;
  }

  // Emits one gradient shader item for the layer path with the legacy field layout (opacity-scaled stops in
  // the shared gradient table, `extra` / `uvRect` shader slots, stopBase/stopCount attached to `gradient`).
  function emitGradientItem(gradient, opts) {
    const kindCode = gradient.kind === 'radial' ? RENDER_KIND.RADIAL_GRAD : RENDER_KIND.LINEAR_GRAD;
    const firstColor = gradient.stops.length > 0 ? gradient.stops[0].color.slice() : [0, 0, 0, 0];
    firstColor[3] = clamp01(firstColor[3] * opts.opacity);
    const tableStops = gradient.stops.map((stop) => ({
      offset: stop.offset,
      color: [stop.color[0], stop.color[1], stop.color[2], clamp01(stop.color[3] * opts.opacity)],
    }));
    const placed = gradientTable.addStops(tableStops);
    gradient.stopBase = placed.stopBase;
    gradient.stopCount = placed.stopCount;
    let extra;
    let uvRect = null;
    if (kindCode === RENDER_KIND.RADIAL_GRAD) {
      const geom = opts.geometry || radialGeometryOf(gradient, opts.localRect);
      extra = [geom.rx, geom.ry, geom.cx, geom.cy];
      uvRect = [placed.stopBase, placed.stopCount, 0, 0];
    } else {
      extra = [gradient.angle, placed.stopBase, placed.stopCount, 0];
    }
    return emitItem({
      kind: kindCode,
      role: 'gradient',
      nodeId: opts.nodeId,
      rect: opts.screenRect,
      radius: opts.radius,
      radiusY: opts.radiusY,
      color: firstColor,
      borderColor: TRANSPARENT,
      borderWidth: 0,
      matrix: opts.matrix,
      clipRect: opts.clipScreen,
      textureRef: null,
      auxHandle: opts.auxHandle,
      flags: opts.flags,
      opacity: opts.opacity,
      uvRect,
      extra,
      gradient,
      ...(opts.meta || {}),
    });
  }

  // Emits one prepared gradient layer (single item, radial-scaled repeat, axis-aligned tiled repeat, or the
  // documented single-item fallback) and returns its plan.backgroundLayers mirror entry.
  function emitPreparedGradientLayer(entry, opts) {
    const { nodeId, style, rect, screen, clipScreen, localMatrix, opacity, baseMeta, singleAux, index } = opts;
    const gradient = entry.norm.gradient;
    const lengthUnresolved = entry.norm.lengthUnresolved;
    // M992: gradient layers share the element's box-relative radii (opts may
    // carry the paintBoxSurface resolution; standalone calls resolve here).
    const resolvedLayerRadii = Array.isArray(opts.radius)
      ? { radius: opts.radius, radiusY: Array.isArray(opts.radiusY) ? opts.radiusY : opts.radius }
      : resolveBoxRadii(style, rect, {
        parentFontSize: finiteOr(style.fontSize, 16),
        rootFontSize,
        viewport: { width: viewport.width, height: viewport.height },
      });
    const layerRadius = resolvedLayerRadii.radius;
    const layerRadiusY = resolvedLayerRadii.radiusY;
    const single = (g, flags, extraMeta, geometry) => emitGradientItem(g, {
      nodeId,
      screenRect: screen,
      localRect: rect,
      radius: layerRadius,
      radiusY: layerRadiusY,
      matrix: localMatrix,
      clipScreen,
      opacity,
      auxHandle: singleAux,
      flags,
      geometry: geometry || null,
      meta: extraMeta ? { ...baseMeta, ...extraMeta } : baseMeta,
    });
    const mirrorBase = { index, type: 'gradient', repeat: gradient.repeating === true };
    if (gradient.repeating !== true) {
      const itemIndex = single(gradient, 0, lengthUnresolved ? { gradientFallback: 'length-stop-unresolved' } : null);
      return {
        itemIndex,
        itemCount: 1,
        mirror: {
          ...mirrorBase,
          paint: 'single',
          itemIndex,
          itemCount: 1,
          ...(lengthUnresolved ? { gradientFallback: 'length-stop-unresolved' } : {}),
        },
      };
    }
    const stops = gradient.stops;
    const pFirst = stops.length > 0 ? stops[0].offset : 0;
    const pLast = stops.length > 0 ? stops[stops.length - 1].offset : 0;
    const period = pLast - pFirst;
    const fallback = (reason) => {
      const itemIndex = single(gradient, INSTANCE_FLAGS.GRADIENT_REPEAT, {
        gradientRepeat: 'fallback',
        gradientFallback: reason,
      });
      return {
        itemIndex,
        itemCount: 1,
        mirror: { ...mirrorBase, paint: 'fallback', gradientRepeat: 'fallback', gradientFallback: reason, itemIndex, itemCount: 1 },
      };
    };
    if (lengthUnresolved) return fallback('length-stop-unresolved');
    if (!(period > 0)) return fallback('zero-period');
    // Stops already ordered within [0, 1] with the cycle spanning the whole line: one fract() item paints
    // the CSS cycles exactly (legacy-compatible when the first stop sits at 0).
    const inBoxOrdered = pFirst >= -GRADIENT_REPEAT_EPSILON
      && pLast <= 1 + GRADIENT_REPEAT_EPSILON
      && period >= 1 - GRADIENT_REPEAT_EPSILON;
    if (inBoxOrdered) {
      const exact = pLast === 1 && pFirst === 0
        ? gradient
        : {
          ...gradient,
          stops: stops.map((stop) => ({
            offset: Math.min(1, Math.max(0, stop.offset)),
            color: stop.color,
          })),
        };
      const itemIndex = single(exact, INSTANCE_FLAGS.GRADIENT_REPEAT, null);
      return { itemIndex, itemCount: 1, mirror: { ...mirrorBase, paint: 'single', itemIndex, itemCount: 1 } };
    }
    // One cycle covers/overflows the whole line (period >= 1): no fract wrap is visible, so paint the CSS
    // ramp clipped to [0, 1] including any preceding-cycle segment before pFirst. The span slice keeps
    // only the stops on [0, 1] with both endpoint colors interpolated on the current cycle.
    if (period >= 1 - GRADIENT_REPEAT_EPSILON) {
      const clippedStops = sliceCycleWindow(stops, pFirst, period, 0, 1);
      const clipped = { ...gradient, stops: clippedStops };
      const itemIndex = single(clipped, 0, { gradientRepeat: 'clipped' });
      return { itemIndex, itemCount: 1, mirror: { ...mirrorBase, paint: 'single', gradientRepeat: 'clipped', itemIndex, itemCount: 1 } };
    }
    if (gradient.kind === 'radial') {
      const scaledStops = stops.map((stop) => {
        let offset = (stop.offset - pFirst) / period;
        if (Math.abs(offset - 1) <= 1e-9) offset = 1;
        if (Math.abs(offset) <= 1e-9) offset = 0;
        return { offset: Math.min(1, Math.max(0, offset)), color: stop.color };
      });
      const scaledGradient = { ...gradient, stops: scaledStops };
      const geom = entry.norm.geometry || radialGeometryOf(gradient, rect);
      const scaledGeometry = {
        rx: Math.max(geom.rx * period, 0.0001),
        ry: Math.max(geom.ry * period, 0.0001),
        cx: geom.cx,
        cy: geom.cy,
      };
      // fract(t) wraps at scaled-radius multiples while the CSS cycle starts at pFirst of the unscaled
      // radius; with a nonzero phase the inner disc [0, pFirst) would paint the first stop solid instead
      // of the preceding-cycle ramp, which one fract() item cannot express. That is the documented
      // fallback shape for the phased radial case.
      const phased = Math.abs(pFirst) > GRADIENT_REPEAT_EPSILON;
      const itemIndex = single(scaledGradient, INSTANCE_FLAGS.GRADIENT_REPEAT, phased
        ? { gradientRepeat: 'fallback', gradientFallback: 'cycle-phase' }
        : { gradientRepeat: 'scaled' }, scaledGeometry);
      const paint = phased ? 'fallback' : 'scaled';
      const repeatMeta = phased ? { gradientRepeat: 'fallback', gradientFallback: 'cycle-phase' } : { gradientRepeat: 'scaled' };
      return { itemIndex, itemCount: 1, mirror: { ...mirrorBase, paint, ...repeatMeta, itemIndex, itemCount: 1 } };
    }
    const axis = gradientAxisAlignedKind(gradient.angle);
    if (axis === null) return fallback('angled-repeating');
    if (layerRadius.some((value) => value > 0) || layerRadiusY.some((value) => value > 0)) return fallback('rounded-corners');
    const axisLength = axis === 'y' || axis === 'y-reverse' ? rect.h : rect.w;
    const periodPx = period * axisLength;
    const phasePx = pFirst * axisLength;
    const tilePlan = planRepeatingGradientTiles(axis, rect, periodPx, phasePx, maxGradientRepeatTiles);
    if (!tilePlan) return fallback('tile-budget');
    const fullStops = stops.map((stop) => {
      let offset = (stop.offset - pFirst) / period;
      if (Math.abs(offset - 1) <= 1e-9) offset = 1;
      if (Math.abs(offset) <= 1e-9) offset = 0;
      return { offset: Math.min(1, Math.max(0, offset)), color: stop.color };
    });
    // A full-period tile paints cycle-relative stops exactly only when its line start is congruent to
    // pFirst modulo the period (the head plan phases tiles that way, but a negative or beyond-line first
    // stop leaves every tile offset by the phase); otherwise the tile must slice its CSS span. Aligned
    // tiles reuse the shared cycle-relative stop list so the gradient table dedupes them to one group.
    const cycleAligned = (lineStart) => {
      const phasePos = cyclePhasePosition(lineStart, pFirst, period);
      const distance = Math.min(
        Math.abs(phasePos - pFirst),
        Math.abs(phasePos - (pFirst + period)),
      );
      return distance <= Math.max(gradientOffsetEpsilon(phasePos, pFirst), period * 1e-9);
    };
    const tileCount = tilePlan.length;
    let firstIndex = -1;
    for (let tileIndex = 0; tileIndex < tileCount; tileIndex++) {
      const tile = tilePlan[tileIndex];
      const alongY = axis === 'y' || axis === 'y-reverse';
      const tileStartPx = tilePlanStartPx(axis, rect, tile);
      const tileLineStart = tileStartPx / axisLength;
      const tileLineFraction = (alongY ? tile.rect.h : tile.rect.w) / axisLength;
      const tileStops = tile.fraction < 0
        ? sliceCycleWindow(stops, pFirst, period, tileLineStart, tileLineFraction)
        : tile.fraction >= 1 - gradientOffsetEpsilon(tile.fraction, 1) && cycleAligned(tileLineStart)
          ? fullStops.map((stop) => ({ offset: stop.offset, color: stop.color }))
          : sliceCycleWindow(stops, pFirst, period, tileLineStart, tileLineFraction);
      const itemIndex = emitGradientItem({ ...gradient, stops: tileStops }, {
        nodeId,
        screenRect: toScreenRect(tile.rect, viewport),
        localRect: tile.rect,
        radius: ZERO4,
        matrix: localMatrix,
        clipScreen,
        opacity,
        auxHandle: -1,
        flags: 0,
        geometry: null,
        meta: { ...baseMeta, tileIndex, tileCount, gradientRepeat: 'tiles' },
      });
      if (firstIndex < 0) firstIndex = itemIndex;
    }
    return {
      itemIndex: firstIndex,
      itemCount: tileCount,
      mirror: { ...mirrorBase, paint: 'tiles', gradientRepeat: 'tiles', tileCount, itemIndex: firstIndex, itemCount: tileCount },
    };
  }

  // Recursively normalizes the accepted `pseudoElements` shapes (descriptor, array/Set, Map, pseudo-keyed
  // record) into descriptor entries, defaulting origin / pseudo from the enclosing container or key.
  function appendPseudoValue(value, fallbackOrigin, forcedPseudo, out) {
    if (value === null || value === undefined) return;
    if (Array.isArray(value) || value instanceof Set) {
      for (const item of value) appendPseudoValue(item, fallbackOrigin, forcedPseudo, out);
      return;
    }
    if (value instanceof Map) {
      for (const [key, inner] of value) {
        const keyOrigin = isPseudoOriginKey(key) ? key : fallbackOrigin;
        appendPseudoValue(inner, keyOrigin, forcedPseudo, out);
      }
      return;
    }
    if (typeof value !== 'object') return;
    const keys = Object.keys(value);
    let isDescriptor = false;
    for (const key of keys) {
      if (PSEUDO_DESCRIPTOR_KEYS.has(key)) {
        isDescriptor = true;
        break;
      }
    }
    if (!isDescriptor) {
      if (keys.length === 0) return;
      // Pseudo-keyed record: skip keys that are not ::before / ::after individually (e.g. a broader
      // pseudo dictionary carrying ::placeholder / ::marker entries) instead of dropping valid pairs.
      const pairs = [];
      for (const key of keys) {
        const pseudo = normalizePseudoElementName(key);
        if (pseudo === null) continue;
        pairs.push([pseudo, value[key]]);
      }
      if (pairs.length === 0) return;
      for (const [pseudo, inner] of pairs) appendPseudoValue(inner, fallbackOrigin, pseudo, out);
      return;
    }
    const entry = normalizePseudoDescriptor(value, fallbackOrigin, forcedPseudo, pseudoSequence);
    if (!entry) return;
    pseudoSequence += 1;
    out.push(entry);
  }

  function registerPseudoEntries(entries) {
    for (const entry of entries) {
      const origin = entry.originNode;
      let bucket = null;
      if (origin && typeof origin === 'object') {
        bucket = pseudoByNode.get(origin);
        if (!bucket) {
          bucket = { before: [], after: [] };
          pseudoByNode.set(origin, bucket);
        }
      } else if (typeof origin === 'number' && Number.isInteger(origin) && origin >= 0) {
        bucket = pseudoByNodeId.get(origin);
        if (!bucket) {
          bucket = { before: [], after: [] };
          pseudoByNodeId.set(origin, bucket);
        }
      } else {
        continue;
      }
      (entry.pseudo === PSEUDO_BEFORE ? bucket.before : bucket.after).push(entry);
    }
  }

  // Normalizes the descriptor style once per plan through the shared normalizeStyle sideTables/boxExtras path.
  function pseudoStyleFor(entry) {
    if (entry.styleReady) return entry.normalizedStyle;
    let extras = entry.boxExtras !== undefined && entry.boxExtras !== null ? entry.boxExtras : null;
    if (extras === null && rawPseudoBoxExtrasOf) {
      try {
        const rawExtras = rawPseudoBoxExtrasOf(entry.originNode, entry.pseudo);
        extras = rawExtras && typeof rawExtras === 'object' ? rawExtras : null;
      } catch (_pseudoExtrasError) {
        extras = null;
      }
    }
    const descriptorWords = entry.descriptor && entry.descriptor !== null ? entry.descriptor.styleRecordV2 : undefined;
    let v2Pseudo = styleRecordV2ForNode(
      entry.originNode,
      entry.pseudo,
      isStyleRecordV2Words(descriptorWords) ? descriptorWords : undefined,
    );
    if (v2Pseudo === null && planV2Tables && isStyleRecordV2Row(entry.rawStyle)) {
      v2Pseudo = { words: entry.rawStyle, tables: planV2Tables };
    }
    entry.normalizedStyle = normalizePlanStyle(entry.rawStyle, extras, v2Pseudo);
    if (Array.isArray(entry.backgroundLayers)) {
      const nextStyle = copyStyleV2Meta(entry.normalizedStyle, { ...entry.normalizedStyle, backgroundLayers: entry.backgroundLayers });
      const meta = styleV2MetaOf(nextStyle);
      if (meta) {
        attachStyleV2Meta(nextStyle, { ...meta, backgroundLayers: { available: true, layers: entry.backgroundLayers } });
      }
      entry.normalizedStyle = nextStyle;
    }
    entry.styleReady = true;
    return entry.normalizedStyle;
  }

  function sortPseudoEntries(list) {
    return list.slice().sort((a, b) => (a.order - b.order) || (a.sequence - b.sequence));
  }

  // Collects the descriptor buckets for `node` from both key forms. Descriptors may address the same
  // origin by node object and by integer nodeId; the two forms are merged (never mutually exclusive)
  // and sorted by (order, sequence) so cross-form descriptors keep deterministic order.
  function mergedPseudoBuckets(node) {
    const beforeList = [];
    const afterList = [];
    const bucket = pseudoByNode.get(node) || null;
    if (bucket) {
      beforeList.push(...bucket.before);
      afterList.push(...bucket.after);
    }
    const id = nodeIdOf(node);
    if (id >= 0) {
      const idBucket = pseudoByNodeId.get(id) || null;
      if (idBucket) {
        beforeList.push(...idBucket.before);
        afterList.push(...idBucket.after);
      }
    }
    return { beforeList, afterList, id };
  }

  // Resolver output is collected once per visited element before the paint walk, so descriptors may
  // target descendants as well as already-visited origins (ancestors / earlier siblings) and still
  // paint at their own origin in its natural paint position. Deduplicated per resolved origin + pseudo
  // on the raw descriptor values before normalization: shared/precomputed batches returned on multiple
  // visits register each descriptor once, and the first descriptor returned for an origin's ::before /
  // ::after wins over later duplicates (object originNode and its matching integer nodeId count as the
  // same origin). Containers whose walk does not depend on the incoming fallback origin or forced pseudo
  // are remembered by identity and skipped in O(1) on later visits, so a shared `() => prepared` batch
  // keeps the pre-pass linear in visits; only surviving descriptors pay normalizePseudoDescriptor, once
  // per plan. Descriptors omitting `pseudo`/`pseudoElement` depend on the forced pseudo, so containers
  // holding them are never memoized (a shared array under both ::before / ::after keys paints both).
  function collectResolverPseudoEntries(rootNode) {
    // Bitmask per canonical origin: 1 = ::before seen, 2 = ::after seen.
    const seenById = new Map();
    const seenByObject = new Map();
    const skipContainers = new WeakSet();
    // Dependence bits returned by walkValue / considerDescriptor: a container is identity-memoized
    // only when its walk needed neither context input (bitmask 0). An origin-keyed Map entry
    // supplies its own fallback origin internally, so only the origin bit is masked out there;
    // the forced-pseudo bit still comes from outside the Map and must keep propagating.
    const DEP_ORIGIN = 1;
    const DEP_PSEUDO = 2;
    const propertyIsEnumerable = Object.prototype.propertyIsEnumerable;
    // Most descriptor records carry one of these enumerable own keys; checking them first avoids an
    // Object.keys allocation on the repeated-batch path while staying identical to the Object.keys scan.
    const fastDescriptorKeys = ['originNode', 'pseudo', 'style', 'content', 'layoutBox', 'rawStyle', 'text', 'order'];

    function considerDescriptor(raw, visitNode, queriedId, fallbackOrigin, forcedPseudo) {
      const usesFallback = raw.originNode === undefined && raw.origin === undefined;
      // A descriptor omitting both pseudo spellings reads the forced pseudo supplied by the enclosing
      // pseudo-keyed record (or the bare walk's null), so its container can never be remembered as
      // context-independent: the same shared array under ::before / ::after keys, or bare before a
      // pseudo key, must be walked again under each forced pseudo.
      const usesForcedPseudo = raw.pseudo === undefined && raw.pseudoElement === undefined;
      const depends = (usesFallback ? DEP_ORIGIN : 0) | (usesForcedPseudo ? DEP_PSEUDO : 0);
      let origin = usesFallback ? fallbackOrigin : (raw.originNode !== undefined ? raw.originNode : raw.origin);
      if (!isPseudoOriginKey(origin)) return depends;
      if (origin === visitNode || (typeof origin === 'number' && queriedId >= 0 && origin === queriedId)) origin = visitNode;
      const pseudoRaw = raw.pseudo !== undefined
        ? raw.pseudo
        : (raw.pseudoElement !== undefined ? raw.pseudoElement : forcedPseudo);
      const pseudo = normalizePseudoElementName(pseudoRaw);
      if (pseudo === null) return depends;
      const mask = pseudo === PSEUDO_BEFORE ? 1 : 2;
      let seenMap;
      let originKey;
      if (origin !== null && typeof origin === 'object') {
        const originId = nodeIdOf(origin);
        if (originId >= 0) {
          seenMap = seenById;
          originKey = originId;
        } else {
          seenMap = seenByObject;
          originKey = origin;
        }
      } else {
        seenMap = seenById;
        originKey = origin;
      }
      const seenMask = seenMap.get(originKey) || 0;
      if (seenMask & mask) return depends;
      const entry = normalizePseudoDescriptor(raw, fallbackOrigin, forcedPseudo, pseudoSequence);
      if (!entry) return depends;
      seenMap.set(originKey, seenMask | mask);
      pseudoSequence += 1;
      if (entry.originNode === visitNode
        || (typeof entry.originNode === 'number' && queriedId >= 0 && entry.originNode === queriedId)) {
        entry.originNode = visitNode;
      }
      registerPseudoEntries([entry]);
      return depends;
    }

    // Walks one resolver result and returns a dependence bitmask of the context inputs the outcome
    // depended on: DEP_ORIGIN (the fallback origin — visit node, or a Map key for values nested inside
    // that Map) and/or DEP_PSEUDO (the forced pseudo). Only containers with mask 0 are remembered in
    // `skipContainers`, so a shared precomputed batch is skipped in O(1) on later visits while reused
    // containers reached from another context (e.g. one array shared under two Map-key origins, shared
    // bare and inside a Map, or shared under ::before / ::after keys) are still walked for that context.
    function walkValue(value, visitNode, queriedId, fallbackOrigin, forcedPseudo) {
      if (value === null || value === undefined || typeof value !== 'object') return 0;
      if (skipContainers.has(value)) return 0;
      if (Array.isArray(value) || value instanceof Set) {
        let depends = 0;
        for (const item of value) {
          depends |= walkValue(item, visitNode, queriedId, fallbackOrigin, forcedPseudo);
        }
        if (!depends) skipContainers.add(value);
        return depends;
      }
      if (value instanceof Map) {
        let depends = 0;
        for (const [key, inner] of value) {
          if (isPseudoOriginKey(key)) {
            // The key is part of this Map, so fallback use inside its value is internal to the Map;
            // dependence on the forced pseudo (supplied from outside the Map) must still propagate.
            depends |= walkValue(inner, visitNode, queriedId, key, forcedPseudo) & ~DEP_ORIGIN;
          } else {
            depends |= walkValue(inner, visitNode, queriedId, fallbackOrigin, forcedPseudo);
          }
        }
        if (!depends) skipContainers.add(value);
        return depends;
      }
      let keys = null;
      let isDescriptor = false;
      for (let i = 0; i < fastDescriptorKeys.length; i++) {
        if (propertyIsEnumerable.call(value, fastDescriptorKeys[i])) {
          isDescriptor = true;
          break;
        }
      }
      if (!isDescriptor) {
        keys = Object.keys(value);
        for (let i = 0; i < keys.length; i++) {
          if (PSEUDO_DESCRIPTOR_KEYS.has(keys[i])) {
            isDescriptor = true;
            break;
          }
        }
      }
      if (isDescriptor) return considerDescriptor(value, visitNode, queriedId, fallbackOrigin, forcedPseudo);
      // Pseudo-keyed record: skip keys that are not ::before / ::after individually; an empty record or
      // irrelevant dictionary yields no descriptors and is safe to skip by identity.
      let depends = 0;
      for (let i = 0; i < keys.length; i++) {
        const pseudo = normalizePseudoElementName(keys[i]);
        if (pseudo === null) continue;
        depends |= walkValue(value[keys[i]], visitNode, queriedId, fallbackOrigin, pseudo);
      }
      if (!depends) skipContainers.add(value);
      return depends;
    }

    const stack = [{ node: rootNode, depth: 0 }];
    while (stack.length > 0) {
      const frame = stack.pop();
      const node = frame.node;
      if (!node || typeof node !== 'object') continue;
      if (frame.depth > MAX_DEPTH) continue;
      if (isTextNode(node)) continue;
      getRawStyle(node);
      const style = getStyle(node);
      if (style.display === DISPLAY.NONE) continue;
      const produced = pseudoResolver(node);
      if (produced !== null && produced !== undefined) {
        walkValue(produced, node, nodeIdOf(node), node, null);
      }
      const children = childrenOf(node);
      if (children.length === 0) continue;
      const ordered = classifyChildren(children, getStyle);
      for (let i = ordered.length - 1; i >= 0; i--) {
        stack.push({ node: ordered[i], depth: frame.depth + 1 });
      }
    }
  }

  function pseudoBucketsFor(node) {
    const merged = mergedPseudoBuckets(node);
    const beforeList = merged.beforeList;
    const afterList = merged.afterList;
    if ((beforeList.length === 0) && (afterList.length === 0)) return null;
    const resolvedBefore = beforeList.map((entry) => (typeof entry.originNode === 'number'
      ? { ...entry, originNode: node, styleReady: false, normalizedStyle: null }
      : entry));
    const resolvedAfter = afterList.map((entry) => (typeof entry.originNode === 'number'
      ? { ...entry, originNode: node, styleReady: false, normalizedStyle: null }
      : entry));
    return {
      before: sortPseudoEntries(resolvedBefore),
      after: sortPseudoEntries(resolvedAfter),
    };
  }

  // Sibling paint order shared by real children and generated ::before (first) / ::after (last) children:
  // negative zIndex ascending, then zIndex 0 in order, then positive zIndex ascending; ties keep order.
  function orderPaintEntries(children, pseudoBuckets, styleOfChild) {
    const entries = [];
    const beforeCount = pseudoBuckets.before.length;
    for (let i = 0; i < beforeCount; i++) {
      const pe = pseudoBuckets.before[i];
      const ps = pseudoStyleFor(pe);
      entries.push({ pseudoEntry: pe, order: i - beforeCount, z: Number.isFinite(ps.zIndex) ? ps.zIndex : 0 });
    }
    for (let order = 0; order < children.length; order++) {
      const child = children[order];
      const style = child && typeof child === 'object' ? styleOfChild(child) : null;
      const z = style && Number.isFinite(style.zIndex) ? style.zIndex : 0;
      entries.push({ child, order, z });
    }
    for (let i = 0; i < pseudoBuckets.after.length; i++) {
      const pe = pseudoBuckets.after[i];
      const ps = pseudoStyleFor(pe);
      entries.push({ pseudoEntry: pe, order: children.length + i, z: Number.isFinite(ps.zIndex) ? ps.zIndex : 0 });
    }
    const negative = [];
    const zero = [];
    const positive = [];
    for (const e of entries) {
      if (e.z < 0) negative.push(e);
      else if (e.z > 0) positive.push(e);
      else zero.push(e);
    }
    negative.sort((a, b) => a.z - b.z || a.order - b.order);
    positive.sort((a, b) => a.z - b.z || a.order - b.order);
    zero.sort((a, b) => a.order - b.order);
    return negative.concat(zero, positive);
  }

  // M1474: memoized element filter-state lookup shared by paintBoxSurface
  // (filter item emission) and the visit-level group-isolation decision.
  function elementFilterStateFor(style) {
    if (!style || typeof style !== 'object') return null;
    if (elementFilterStateMemo.has(style)) return elementFilterStateMemo.get(style);
    const chain = Array.isArray(style.filter) && style.filter.length > 0 ? style.filter : null;
    let state = null;
    if (chain !== null) {
      try {
        state = buildElementFilterState(chain);
      } catch (_elementFilterStateError) {
        state = null;
      }
    }
    elementFilterStateMemo.set(style, state);
    return state;
  }

  function boxRadiiOf(style, rect) {
    return resolveBoxRadii(style, rect, {
      parentFontSize: finiteOr(style.fontSize, 16),
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    });
  }

  function boxRadiusOf(style, rect) {
    return boxRadiiOf(style, rect).radius;
  }

  // M1474: CSS isolation-trigger list for the group-opacity rule (§4.2).
  // `opacity < 1` may only bake into per-item colors when neither the element
  // nor any descendant carries an isolation trigger; a single trigger requires
  // a group FBO with the group opacity applied once to the composited group
  // result (never per-descendant alpha multiplication, which squares/double-
  // dims overlapping children and breaks blend backdrops):
  //   - `mix-blend-mode` other than `normal` (element or descendant),
  //   - `isolation: isolate` (element or descendant),
  //   - a paint-bearing element `filter` chain (identity/unsupported-only
  //     chains excluded, matching m851 filter item emission),
  //   - `backdrop-filter` (style.backdropBlur > 0).
  // Element-level filter/backdrop at opacity 1 keep their existing composite
  // items (m851 contract); only opacity<1 promotes them to a group boundary.
  function styleHasOpacityIsolationTrigger(style) {
    if (!style || typeof style !== 'object') return false;
    if (opacityIsolationTriggerMemo.has(style)) return opacityIsolationTriggerMemo.get(style);
    let triggered = false;
    const mixRaw = style.mixBlendMode;
    const mix = typeof mixRaw === 'string' ? mixRaw.trim().toLowerCase() : 'normal';
    if (mix !== '' && mix !== 'normal') triggered = true;
    if (!triggered && typeof style.isolation === 'string' && style.isolation.trim().toLowerCase() === 'isolate') triggered = true;
    if (!triggered && style.backdropBlur > 0) triggered = true;
    if (!triggered && elementFilterStateFor(style) !== null) triggered = true;
    opacityIsolationTriggerMemo.set(style, triggered);
    return triggered;
  }

  function subtreeHasOpacityIsolationTrigger(node) {
    if (!node || typeof node !== 'object') return false;
    if (subtreeIsolationTriggerMemo.has(node)) return subtreeIsolationTriggerMemo.get(node);
    subtreeIsolationTriggerMemo.set(node, false);
    let triggered = false;
    const kids = childrenOf(node);
    for (let i = 0; i < kids.length && !triggered; i++) {
      const child = kids[i];
      if (!child || typeof child !== 'object' || isTextNode(child)) continue;
      if (styleHasOpacityIsolationTrigger(getStyle(child)) || subtreeHasOpacityIsolationTrigger(child)) triggered = true;
    }
    if (!triggered && pseudoInputActive) {
      const buckets = pseudoBucketsFor(node);
      if (buckets) {
        for (const entry of [...buckets.before, ...buckets.after]) {
          if (styleHasOpacityIsolationTrigger(pseudoStyleFor(entry))) {
            triggered = true;
            break;
          }
        }
      }
    }
    subtreeIsolationTriggerMemo.set(node, triggered);
    return triggered;
  }

  function openGroupBoundary(nodeId, style, rect, screen, clipScreen, localMatrix, groupOpacity, blend, iso, pseudoFields, styleExtras) {
    const groupId = nextGroupId;
    nextGroupId += 1;
    const groupRadii = boxRadiiOf(style, rect);
    const radius = groupRadii.radius;
    const radiusY = groupRadii.radiusY;
    const { filter: _groupFilterMeta, backdropFilter: _groupBackdropMeta, ...groupStyleExtras } = styleExtras || {};
    const openIndex = emitItem({
      kind: RENDER_KIND.LAYER_QUAD,
      role: GROUP_ROLE_OPEN,
      nodeId,
      rect: screen,
      radius,
      radiusY,
      color: [1, 1, 1, 1],
      borderColor: TRANSPARENT,
      borderWidth: 0,
      matrix: localMatrix,
      clipRect: clipScreen,
      textureRef: null,
      texOrAtlasPage: 0,
      uvRect: DEFAULT_UV,
      auxHandle: -1,
      flags: 0,
      opacity: groupOpacity,
      extra: ZERO4,
      bounds: screen,
      groupId,
      groupBoundary: 'open',
      blendMode: blend,
      mixBlendMode: blend,
      isolation: iso,
      isolated: true,
      ...(pseudoFields || {}),
      ...groupStyleExtras,
    });
    const descriptor = {
      groupId,
      nodeId,
      openItemIndex: openIndex,
      closeItemIndex: null,
      itemStart: openIndex + 1,
      itemEnd: null,
      bounds: screen.slice(),
      rect: screen.slice(),
      radius: radius.slice(),
      ...(sameRadii4(radius, radiusY) ? {} : { radiusY: radiusY.slice() }),
      opacity: groupOpacity,
      blendMode: blend,
      mixBlendMode: blend,
      isolation: iso,
      isolated: true,
      ...(pseudoFields || {}),
    };
    groups.push(descriptor);
    return descriptor;
  }

  function closeGroupBoundary(descriptor, nodeId, style, rect, screen, clipScreen, localMatrix, groupOpacity, blend, iso, pseudoFields) {
    if (!descriptor || descriptor.closeItemIndex !== null) return;
    const groupRadii = boxRadiiOf(style, rect);
    const radius = groupRadii.radius;
    const radiusY = groupRadii.radiusY;
    const closeIndex = emitItem({
      kind: RENDER_KIND.LAYER_QUAD,
      role: GROUP_ROLE_CLOSE,
      nodeId,
      rect: screen,
      radius,
      radiusY,
      color: [1, 1, 1, 1],
      borderColor: TRANSPARENT,
      borderWidth: 0,
      matrix: localMatrix,
      clipRect: clipScreen,
      textureRef: null,
      texOrAtlasPage: 0,
      uvRect: DEFAULT_UV,
      auxHandle: -1,
      flags: 0,
      opacity: groupOpacity,
      extra: ZERO4,
      bounds: screen,
      groupId: descriptor.groupId,
      groupBoundary: 'close',
      blendMode: blend,
      mixBlendMode: blend,
      isolation: iso,
      isolated: true,
      ...(pseudoFields || {}),
    });
    descriptor.closeItemIndex = closeIndex;
    descriptor.itemEnd = closeIndex;
    const openItem = items[descriptor.openItemIndex];
    if (openItem) {
      openItem.itemStart = descriptor.itemStart;
      openItem.itemEnd = closeIndex;
    }
  }

  // Shared element / pseudo-element box paint: backdrop-blur first (it only reads the framebuffer painted
  // beneath the element; the element's own paint composites over the blurred backdrop), then shadows,
  // gradient / background-image / background+border box, inset shadows and the IMG image quad. `meta`
  // ({ pseudo }) is null for elements so element items / mirrors gain no fields.
  function paintBoxSurface(node, style, rect, screen, clipScreen, localMatrix, opacity, styleExtras, meta) {
    // M791: publish this box's clipped-text gradient frame for the text painted immediately after it
    // (text children / pseudo content). The caller restores the previous frame after the subtree walk.
    const resolvedClipGradient = textGradientForStyle(style, node, meta ? meta.pseudo : null, rect);
    if (resolvedClipGradient) {
      activeTextGradient = { gradient: resolvedClipGradient.gradient, geometry: resolvedClipGradient.geometry, rect };
    }
    const nodeId = nodeIdOf(node);
    const pseudoFields = meta ? { pseudo: meta.pseudo } : null;
    // M992: every box-surface item below shares this element's box-relative
    // corner radii (shadow, background color/gradient/image, border,
    // backdrop-blur, filter) so no path sees the raw viewport-resolved f32
    // slots or a stale zero.
    const boxRadii = resolveBoxRadii(style, rect, {
      parentFontSize: finiteOr(style.fontSize, 16),
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    });
    const boxRadius = boxRadii.radius;
    const boxRadiusY = boxRadii.radiusY;
    // CSS backdrop-filter order: the blur snapshot reads only what was painted
    // beneath this element (preceding siblings / ancestors / backdrop content),
    // so the BACKDROP_BLUR item is emitted BEFORE this element's own outer
    // shadows, background/border, inset shadow and image quad; those own-paint
    // items composite on top of the blurred result. Descendants still follow.
    // M1415: emitItem stamps the active inherited clip shape onto composite
    // items (backdrop-blur / filter) when the item has no own resolvedClipPath.
    if (style.backdropBlur > 0) {
      const blurPx = style.backdropBlur;
      const backdropIndex = emitItem({
        kind: RENDER_KIND.BACKDROP_BLUR,
        role: 'backdrop-blur',
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: [1, 1, 1, opacity],
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        texOrAtlasPage: 0,
        uvRect: DEFAULT_UV,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: [blurPx, 0, 0, 0],
        bounds: screen,
        blur: blurPx,
        backdropBlur: blurPx,
        backdrop: {
          blur: blurPx,
          radius: boxRadius.slice(),
          ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        },
        ...(pseudoFields || {}),
        ...(styleExtras || {}),
      });
      const backdropMirror = {
        nodeId,
        itemIndex: backdropIndex,
        bounds: screen.slice(),
        rect: screen.slice(),
        radius: boxRadius.slice(),
        ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        blur: blurPx,
        opacity,
        ...(pseudoFields || {}),
      };
      // M1415: carry the concrete resolved clip geometry (own clip-path or
      // inherited ancestor shape stamped on the item) onto the backdropBlurs
      // mirror so the backdrop-blur pass masks the blur to the polygon
      // bounds; symbolic-only clip metadata keeps the legacy mirror shape.
      const backdropClipItem = items[backdropIndex];
      if (backdropClipItem && backdropClipItem.resolvedClipPath) {
        backdropMirror.resolvedClipPath = cloneExtraValue(backdropClipItem.resolvedClipPath);
      }
      backdropBlurs.push(backdropMirror);
    }
    const shadowRaw = resolveStyleShadowSide(style, sideTables);
    // M992: box-shadow layers only. The grouped side-table entry also carries
    // the text-shadow half (same handle); normalizeBoxShadows never falls
    // back to it, so a text-shadow-only element paints no shadow quad here
    // (its glyph halo still rides style.textShadowRef onto glyph items).
    const shadows = shadowRaw ? normalizeBoxShadows(shadowRaw) : [];
    // M1260: CSS paint order splits box-shadow layers: outer shadows paint
    // beneath the background/border, inset shadows paint above the background
    // and border (but below content/text). Emit outer shadows now and inset
    // shadows after the background/border block below; the legacy single
    // GRAD_REF path keeps its historical pre-gradient inset slot so legacy
    // snapshots stay byte-identical.
    const outerShadows = [];
    const insetShadows = [];
    for (const shadow of shadows) {
      if (shadow.inset) insetShadows.push(shadow);
      else outerShadows.push(shadow);
    }
    const emitShadow = (shadow) => {
      // Shader contract: shadow draws on the unexpanded element rect; flags select outer/inset mode and
      // aExtra carries [blur, spread, offsetX, offsetY].
      const reach = Math.max(shadow.blur, 0) + Math.abs(shadow.spread) + Math.hypot(shadow.x, shadow.y) + 1;
      const cullRect = {
        x: rect.x + shadow.x - shadow.spread - reach,
        y: rect.y + shadow.y - shadow.spread - reach,
        w: rect.w + shadow.spread * 2 + reach * 2,
        h: rect.h + shadow.spread * 2 + reach * 2,
      };
      if (!rectIntersectsClip(toScreenRect(cullRect, viewport), clipScreen)) return;
      const shadowColor = shadow.color.slice();
      shadowColor[3] = clamp01(shadowColor[3] * opacity);
      emitItem({
        kind: RENDER_KIND.BOX,
        role: 'shadow',
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: shadowColor,
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        auxHandle: numericHandle(style.shadowRef),
        flags: shadow.inset ? INSTANCE_FLAGS.INSET_SHADOW : INSTANCE_FLAGS.OUTER_SHADOW,
        opacity,
        extra: [shadow.blur, shadow.spread, shadow.x, shadow.y],
        shadow,
        ...(pseudoFields || {}),
        ...(styleExtras || {}),
      });
    };
    let insetEmitted = false;
    const emitInsetShadows = () => {
      if (insetEmitted) return;
      insetEmitted = true;
      for (const shadow of insetShadows) emitShadow(shadow);
    };
    for (const shadow of outerShadows) emitShadow(shadow);

    const borderVisible = style.borderWidth > 0 && style.borderStyle !== BORDER_STYLE.NONE && style.borderColor[3] > 0;
    const borderPattern = borderVisible ? borderPatternCode(style.borderStyle) : 0;
    const bgColor = style.bgColor;
    const bgVisible = bgColor[3] > 0;

    const layerList = backgroundLayersForStyle(style, node, meta ? meta.pseudo : null);
    const clipText = style.backgroundClip === 'text';
    // M791: gradient-through-glyphs fill source for this element visit. The topmost valid gradient
    // layer wins: the normalized backgroundLayers list, an explicit `textGradient` record, or the
    // legacy GRAD_REF. The source stays metadata-only for the background box (never emitted as a
    // gradient quad under clip): text paint re-evaluates it per glyph center. It also leaves the
    // plan.backgroundClipText mirror below (the description channel stays intact).
    const textGradient = clipText ? textGradientForStyle(style, node, meta ? meta.pseudo : null, rect) : null;
    let layerPrepared = null;
    if (Array.isArray(layerList) && layerList.length > 0) {
      const layerCtx = {
        rect,
        fontSize: finiteOr(style.fontSize, 16),
        rootFontSize,
        viewport: { width: viewport.width, height: viewport.height },
      };
      const prepared = new Array(layerList.length);
      let gradientReady = false;
      let paintableUrl = false;
      for (let i = 0; i < layerList.length; i++) {
        const layer = layerList[i];
        if (!layer || typeof layer !== 'object') {
          prepared[i] = { index: i, type: 'invalid', paintable: false, reason: 'invalid-layer' };
          continue;
        }
        if (layer.type === 'gradient' && layer.gradient && typeof layer.gradient === 'object') {
          const norm = normalizeLayerGradient(layer.gradient, layerCtx);
          if (clipText) {
            prepared[i] = { index: i, type: 'gradient', ...(norm ? { norm } : {}), paintable: false, reason: 'background-clip-text' };
          } else if (norm) {
            prepared[i] = { index: i, type: 'gradient', norm, paintable: true };
            gradientReady = true;
          } else {
            prepared[i] = { index: i, type: 'gradient', paintable: false, reason: 'invalid-gradient' };
          }
          continue;
        }
        if (layer.type === 'url' && typeof layer.url === 'string') {
          if (clipText) {
            prepared[i] = { index: i, type: 'url', url: layer.url, paintable: false, reason: 'background-clip-text' };
            continue;
          }
          const resource = resolveResource(resourceMap, layer.url);
          if (resource) {
            prepared[i] = { index: i, type: 'url', url: layer.url, resource, paintable: true };
            paintableUrl = true;
          } else {
            prepared[i] = { index: i, type: 'url', url: layer.url, paintable: false, reason: 'resource-unresolved' };
          }
          continue;
        }
        prepared[i] = { index: i, type: typeof layer.type === 'string' ? layer.type : 'invalid', paintable: false, reason: 'unsupported-layer' };
      }
      // M1260: a multi-layer list carrying a paintable url() layer paints
      // through the layer path in CSS order (last layer first, first layer
      // on top) even without a gradient — the resolver clears the legacy
      // BG_IMAGE_RES_ID ref for multi-url lists, so the old gradient-only
      // gate silently dropped every url layer. A single url() layer keeps
      // the legacy BG_IMAGE_RES_ID path byte-identical when that ref exists;
      // plain-style single-url lists with no legacy ref also paint here.
      const hasLegacyImageRef = style.bgImageResId !== null && style.bgImageResId !== undefined;
      if (gradientReady || clipText || (paintableUrl && (prepared.length > 1 || !hasLegacyImageRef))) {
        layerPrepared = prepared;
      }
    }

    let backgroundEmitted = false;
    if (layerPrepared) {
      // CSS background-color paints below every background image layer (never for background-clip: text).
      if (bgVisible && !clipText) {
        const fill = bgColor.slice();
        fill[3] = clamp01(fill[3] * opacity);
        const index = emitItem({
          kind: RENDER_KIND.BOX,
          role: 'background',
          nodeId,
          rect: screen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: fill,
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: null,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          ...(pseudoFields || {}),
          ...(styleExtras || {}),
        });
        boxes.push({
          nodeId,
          itemIndex: index,
          role: 'background',
          rect: screen.slice(),
          radius: boxRadius.slice(),
          ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
          color: fill.slice(),
          borderColor: TRANSPARENT.slice(),
          borderWidth: 0,
          ...(pseudoFields || {}),
        });
      }
      const multiLayer = layerPrepared.length > 1;
      const mirrorLayers = new Array(layerPrepared.length);
      // CSS paints the last listed background layer first (bottom); the first listed layer is topmost.
      for (let i = layerPrepared.length - 1; i >= 0; i--) {
        const entry = layerPrepared[i];
        const layerMeta = multiLayer ? { layerIndex: entry.index, layerCount: layerPrepared.length } : null;
        const baseMeta = { ...(layerMeta || {}), ...(styleExtras || {}), ...(pseudoFields || {}) };
        if (entry.type === 'gradient' && entry.paintable) {
          const singleAux = multiLayer ? -1 : numericHandle(style.gradRef);
          const result = emitPreparedGradientLayer(entry, {
            nodeId,
            style,
            rect,
            screen,
            clipScreen,
            localMatrix,
            opacity,
            baseMeta,
            singleAux,
            index: entry.index,
            radius: boxRadius,
            radiusY: boxRadiusY,
          });
          mirrorLayers[entry.index] = result.mirror;
          continue;
        }
        if (entry.type === 'url' && entry.paintable) {
          const resource = entry.resource;
          const uv = resource.uvRect || DEFAULT_UV;
          const resourceId = resource.resourceId !== undefined && resource.resourceId !== null ? resource.resourceId : entry.url;
          const index = emitItem({
            kind: RENDER_KIND.TEXTURE_QUAD,
            role: 'background-image',
            nodeId,
            rect: screen,
            radius: boxRadius,
            radiusY: boxRadiusY,
            color: [1, 1, 1, opacity],
            borderColor: TRANSPARENT,
            borderWidth: 0,
            matrix: localMatrix,
            clipRect: clipScreen,
            textureRef: resource.textureRef,
            texOrAtlasPage: resource.page,
            uvRect: uv,
            auxHandle: -1,
            flags: 0,
            opacity,
            extra: ZERO4,
            resourceId,
            src: resource.src,
            ...baseMeta,
          });
          images.push({
            nodeId,
            itemIndex: index,
            rect: screen.slice(),
            resourceId,
            textureRef: resource.textureRef,
            src: resource.src,
            uvRect: uv.slice(),
            ...(pseudoFields || {}),
          });
          mirrorLayers[entry.index] = { index: entry.index, type: 'url', paint: 'image', itemIndex: index, itemCount: 1 };
          continue;
        }
        mirrorLayers[entry.index] = {
          index: entry.index,
          type: entry.type,
          paint: 'metadata-only',
          ...(entry.reason ? { reason: entry.reason } : {}),
          ...(entry.url ? { url: entry.url } : {}),
        };
      }
      if (clipText) {
        backgroundClipTextMirror.push({
          nodeId,
          ...(pseudoFields || {}),
          ...(textGradient ? { textGradient: { ...textGradient.gradient, stops: textGradient.gradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) } } : {}),
          layers: mirrorLayers.map((m) => ({ ...m })),
        });
      }
      backgroundLayersMirror.push({
        nodeId,
        ...(pseudoFields || {}),
        layerCount: layerPrepared.length,
        layers: mirrorLayers,
      });
      backgroundEmitted = true;
    }

    if (!backgroundEmitted) {
      const gradientRaw = resolveStyleGradientRaw(style, sideTables);
      const gradient = (!clipText && gradientRaw) ? normalizeGradient(gradientRaw) : null;
      const styleV2Meta = styleV2MetaOf(style);
      const imageResource = clipText ? null : resolveStyleBackgroundImage(style, styleV2Meta, resourceMap, sideTables);
      if (gradient) {
        // Legacy single GRAD_REF path keeps its historical inset-shadow slot
        // (before the gradient) so legacy snapshots stay byte-identical.
        emitInsetShadows();
        const firstColor = gradient.stops.length > 0 ? gradient.stops[0].color.slice() : [0, 0, 0, 0];
        firstColor[3] = clamp01(firstColor[3] * opacity);
        const kind = gradient.kind === 'radial' ? RENDER_KIND.RADIAL_GRAD : RENDER_KIND.LINEAR_GRAD;
        // M516 gradient shaders read color/alpha exclusively from uGradTable (aColor is ignored), so the
        // element's accumulated opacity must scale every stop alpha before interning into the table.
        const tableStops = gradient.stops.map((stop) => ({
          offset: stop.offset,
          color: [stop.color[0], stop.color[1], stop.color[2], clamp01(stop.color[3] * opacity)],
        }));
        const placed = gradientTable.addStops(tableStops);
        let extra;
        let uvRect = null;
        if (kind === RENDER_KIND.RADIAL_GRAD) {
          const geom = radialGeometryOf(gradient, rect);
          extra = [geom.rx, geom.ry, geom.cx, geom.cy];
          uvRect = [placed.stopBase, placed.stopCount, 0, 0];
        } else {
          extra = [gradient.angle, placed.stopBase, placed.stopCount, 0];
        }
        const gradientItem = gradient;
        gradientItem.stopBase = placed.stopBase;
        gradientItem.stopCount = placed.stopCount;
        emitItem({
          kind,
          role: 'gradient',
          nodeId,
          rect: screen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: firstColor,
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: null,
          auxHandle: numericHandle(style.gradRef),
          flags: gradient.repeating ? INSTANCE_FLAGS.GRADIENT_REPEAT : 0,
          opacity,
          uvRect,
          extra,
          gradient,
          ...(pseudoFields || {}),
          ...(styleExtras || {}),
        });
        backgroundEmitted = true;
      } else if (imageResource) {
        const uv = imageResource.uvRect || DEFAULT_UV;
        const bgResourceId = imageResource.resourceId !== undefined && imageResource.resourceId !== null ? imageResource.resourceId : style.bgImageResId;
        const index = emitItem({
          kind: RENDER_KIND.TEXTURE_QUAD,
          role: 'background-image',
          nodeId,
          rect: screen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: [1, 1, 1, opacity],
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: imageResource.textureRef,
          texOrAtlasPage: imageResource.page,
          uvRect: uv,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          resourceId: bgResourceId,
          src: imageResource.src,
          ...(pseudoFields || {}),
          ...(styleExtras || {}),
        });
        backgroundEmitted = true;
        images.push({
          nodeId,
          itemIndex: index,
          rect: screen.slice(),
          resourceId: bgResourceId,
          textureRef: imageResource.textureRef,
          src: imageResource.src,
          uvRect: uv.slice(),
          ...(pseudoFields || {}),
        });
      }
    }

    if (!backgroundEmitted && (bgVisible || borderVisible)) {
      const fill = (bgVisible && !clipText) ? bgColor.slice() : TRANSPARENT.slice();
      fill[3] = clamp01(fill[3] * opacity);
      const borderColor = borderVisible ? style.borderColor.slice() : TRANSPARENT.slice();
      borderColor[3] = clamp01(borderColor[3] * opacity);
      const borderWidth = borderVisible ? style.borderWidth : 0;
      const role = (bgVisible && !clipText) ? 'background' : 'border';
      const index = emitItem({
        kind: RENDER_KIND.BOX,
        role,
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: fill,
        borderColor,
        borderWidth,
        borderWidths: style.borderWidths,
        borderStyle: borderPattern,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: [borderWidth, 0, 0, 0],
        ...(pseudoFields || {}),
        ...(styleExtras || {}),
      });
      boxes.push({
        nodeId,
        itemIndex: index,
        role,
        rect: screen.slice(),
        radius: boxRadius.slice(),
        ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        color: fill.slice(),
        borderColor: borderColor.slice(),
        borderWidth,
        ...(pseudoFields || {}),
      });
    } else if (backgroundEmitted && borderVisible) {
      const borderColor = style.borderColor.slice();
      borderColor[3] = clamp01(borderColor[3] * opacity);
      const index = emitItem({
        kind: RENDER_KIND.BOX,
        role: 'border',
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: TRANSPARENT,
        borderColor,
        borderWidth: style.borderWidth,
        borderWidths: style.borderWidths,
        borderStyle: borderPattern,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: [style.borderWidth, 0, 0, 0],
        ...(pseudoFields || {}),
        ...(styleExtras || {}),
      });
      boxes.push({
        nodeId,
        itemIndex: index,
        role: 'border',
        rect: screen.slice(),
        radius: boxRadius.slice(),
        ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        color: TRANSPARENT.slice(),
        borderColor: borderColor.slice(),
        borderWidth: style.borderWidth,
        ...(pseudoFields || {}),
      });
    }

    // M1260: inset box-shadow paints above the element's background/border
    // (including the background-layers path, legacy image boxes, and the
    // solid background+border box) and below content/descendants. The legacy
    // gradient branch above already emitted them; this is a no-op there.
    emitInsetShadows();

    // M764: inline <svg> emission. The air-svg registry owns the node -> key
    // mapping (svg:n<token>:<variant>|v<n>); the plan bridges node -> key via
    // the optional `svgResourceOf(node)` input (or the registry entry's
    // `get(node)` shape) and consumes `resourceMap` exactly like IMG: boot
    // stamps textureRef/page onto the shared resource object, and when the
    // bridge is absent (or resolves to nothing) the node paints nothing through
    // this path rather than inventing a key. SVG elements also suppress their
    // descendant walk upstream (visit() never recurses into an emitted svg;
    // see the plan header), so the serialized subtree can never double-paint
    // as boxes/text. `role: 'svg'` mirrors into plan.images like IMG.
    const isSvgElementNode = !meta && isSvgNode(node);
    if (isSvgElementNode) {
      const svgKey = resolveSvgResourceKey(node);
      const svgRes = typeof svgKey === 'string' && svgKey !== ''
        ? resolveResource(resourceMap, svgKey)
        : null;
      if (svgRes) {
        const uv = svgRes.uvRect || DEFAULT_UV;
        const index = emitItem({
          kind: RENDER_KIND.TEXTURE_QUAD,
          role: 'svg',
          nodeId,
          rect: screen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: [1, 1, 1, opacity],
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: svgRes.textureRef,
          texOrAtlasPage: svgRes.page,
          uvRect: uv,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          resourceId: svgKey,
          src: svgRes.src,
          ...(styleExtras || {}),
        });
        images.push({
          nodeId,
          itemIndex: index,
          rect: screen.slice(),
          resourceId: svgKey,
          textureRef: svgRes.textureRef,
          src: svgRes.src,
          uvRect: uv.slice(),
        });
      }
    } else {
      const isImageNode = !meta && (node.tagName === 'IMG' || (Number.isInteger(node.flags) && (node.flags & NODE_FLAGS.IS_IMAGE) !== 0));
      if (isImageNode) {
      const src = attributeOf(node, 'src');
      const imageRes = src !== null ? resolveResource(resourceMap, src) : null;
      if (imageRes) {
        const resourceUv = imageRes.uvRect || DEFAULT_UV;
        const [borderTop, borderRight, borderBottom, borderLeft] = style.borderWidths;
        const contentRect = {
          x: rect.x + borderLeft,
          y: rect.y + borderTop,
          w: Math.max(0, rect.w - borderLeft - borderRight),
          h: Math.max(0, rect.h - borderTop - borderBottom),
        };
        const natural = naturalSizeOf(imageRes, node);
        const geometry = style.objectFit !== null && natural !== null
          ? resolveObjectFitGeometry({
            fit: style.objectFit,
            position: style.objectPosition,
            contentRect,
            natural,
            resourceUv,
          })
          : null;
        const imageRectScreen = geometry ? toScreenRect(geometry.rect, viewport) : screen;
        const uv = geometry ? geometry.uvRect : (imageRes.uvRect || DEFAULT_UV);
        let imageClipScreen = clipScreen;
        if (geometry) {
          const contentScreen = toScreenRect(geometry.contentRect, viewport);
          imageClipScreen = clipScreen
            ? intersectRect({ x: contentScreen[0], y: contentScreen[1], w: contentScreen[2], h: contentScreen[3] }, { x: clipScreen[0], y: clipScreen[1], w: clipScreen[2], h: clipScreen[3] })
            : { x: contentScreen[0], y: contentScreen[1], w: contentScreen[2], h: contentScreen[3] };
        }
        const imageClipRect = geometry
          ? [imageClipScreen.x, imageClipScreen.y, imageClipScreen.w, imageClipScreen.h]
          : clipScreen;
        const index = emitItem({
          kind: RENDER_KIND.TEXTURE_QUAD,
          role: 'image',
          nodeId,
          rect: imageRectScreen,
          radius: boxRadius,
          radiusY: boxRadiusY,
          color: [1, 1, 1, opacity],
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: imageClipRect,
          textureRef: imageRes.textureRef,
          texOrAtlasPage: imageRes.page,
          uvRect: uv,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          resourceId: src,
          src: imageRes.src,
          ...(geometry ? {
            objectFit: geometry.fit,
            objectPosition: style.objectPosition,
            contentRect: toScreenRect(geometry.contentRect, viewport),
          } : {}),
          ...(styleExtras || {}),
        });
        images.push({
          nodeId,
          itemIndex: index,
          rect: imageRectScreen.slice(),
          resourceId: src,
          textureRef: imageRes.textureRef,
          src: imageRes.src,
          uvRect: uv.slice(),
          ...(geometry ? { objectFit: geometry.fit, objectPosition: style.objectPosition } : {}),
        });
      }
      }
    }

    // M851: element `filter` composite item. The chain was parsed upstream
    // (air-style) but never painted; consume it through the air-composite
    // `buildFilterState` contract (stepwise matrices + stepwise clamp,
    // opacity() folded into filterAlpha, blur/drop-shadow flagged
    // needsOffscreenPass) and emit one LAYER_QUAD composite item after this
    // element's own paint + backdrop-blur, before descendants. The composite
    // pass captures the element subtree offscreen and applies the state;
    // `createDrawRenderPlan` excludes the item from renderer draws. Identity /
    // unsupported-only chains build no state and emit nothing.
    const elementFilterState = elementFilterStateFor(style);
    if (elementFilterState) {
      const filterBlurPx = typeof elementFilterState.blurPx === 'number' && Number.isFinite(elementFilterState.blurPx)
        ? elementFilterState.blurPx
        : 0;
      const { filter: _chainMeta, backdropFilter: _backdropMeta, ...filterStyleExtras } = styleExtras || {};
      const filterIndex = emitItem({
        kind: RENDER_KIND.LAYER_QUAD,
        role: 'filter',
        nodeId,
        rect: screen,
        radius: boxRadius,
        radiusY: boxRadiusY,
        color: [1, 1, 1, opacity],
        borderColor: TRANSPARENT,
        borderWidth: 0,
        matrix: localMatrix,
        clipRect: clipScreen,
        textureRef: null,
        texOrAtlasPage: 0,
        uvRect: DEFAULT_UV,
        auxHandle: -1,
        flags: 0,
        opacity,
        extra: [filterBlurPx, 0, 0, 0],
        bounds: screen,
        blur: filterBlurPx,
        filterState: elementFilterState,
        ...(pseudoFields || {}),
        ...filterStyleExtras,
      });
      filters.push({
        nodeId,
        itemIndex: filterIndex,
        bounds: screen.slice(),
        rect: screen.slice(),
        radius: boxRadius.slice(),
        ...(sameRadii4(boxRadius, boxRadiusY) ? {} : { radiusY: boxRadiusY.slice() }),
        blur: filterBlurPx,
        opacity,
        filterAlpha: elementFilterState.filterAlpha !== undefined ? elementFilterState.filterAlpha : elementFilterState.alpha,
        alpha: elementFilterState.alpha,
        supported: elementFilterState.supported !== false,
        needsOffscreenPass: Boolean(elementFilterState.needsOffscreenPass),
        ...(pseudoFields || {}),
      });
    }
  }

  function emitPseudoContent(entry, style, rect, clipScreen, localMatrix, opacity, styleExtras, meta, nodeId) {
    const content = entry.content;
    // M625/G3: content text anchors at the content box (border box inset by border + padding),
    // not the border box — the M514 bridge lays lines out from the provider rect origin.
    const contentRect = contentBoxRect(rect, style);
    const synthetic = {
      nodeId,
      nodeType: 3,
      tagName: '#TEXT',
      textContent: content,
      childNodes: [],
      pseudo: meta.pseudo,
      originNode: entry.originNode,
    };
    let raw = entry.runsRaw;
    if (raw === null || raw === undefined) {
      if (provider) {
        const providerCtx = {
          node: synthetic,
          style,
          rawStyle: entry.rawStyle,
          rect: contentRect,
          viewport: { width: viewport.width, height: viewport.height },
          pseudo: meta.pseudo,
          originNode: entry.originNode,
          content,
          descriptor: entry.descriptor,
        };
        raw = provider(synthetic, providerCtx);
      }
    }
    const runs = raw !== null && raw !== undefined ? normalizeTextRuns(synthetic, raw, contentRect) : [];
    let totalGlyphs = 0;
    for (const run of runs) totalGlyphs += run.glyphs.length;
    const pseudoFields = { pseudo: meta.pseudo };
    // M850: pseudo-content decoration (ellipsis truncation does not apply here — pseudo
    // boxes carry no M740 layout flag; a clipped run still paints only its visible glyphs).
    const pseudoDecoration = resolveDecorationForPaint(
      undefined, style.textDecoration, style.fontSize, rootFontSize, style.color, null,
    );
    // M871: pseudo content honors the same selection flags/ranges as ordinary text.
    const pseudoSelectionRecord = cloneSelectionStyle(style.selectionStyle);
    if (totalGlyphs > 0) {
      for (const paintedRun of runs) {
        const run = paintedRun;
        const runRectScreen = toScreenRect(run.rect, viewport);
        if (!rectIntersectsClip(runRectScreen, clipScreen)) continue;
        const baseColor = run.color ? run.color.slice() : style.color.slice();
        const selectionFlags = selectionFlagsForRun(run, synthetic);
        emitSelectionHighlights(
          selectionSegmentsForRun(run, selectionFlags), pseudoSelectionRecord, nodeId, opacity, clipScreen, localMatrix, style.fontSize, meta.pseudo,
        );
        const selectionColor = pseudoSelectionRecord && pseudoSelectionRecord.color
          ? pseudoSelectionRecord.color
          : null;
        const paintedGlyphs = [];
        let firstGlyphIndex = -1;
        let glyphIndex = -1;
        for (const glyph of run.glyphs) {
          glyphIndex += 1;
          const glyphScreen = toScreenRect(glyph.rect, viewport);
          if (!rectIntersectsClip(glyphScreen, clipScreen)) continue;
          const glyphFill = style.backgroundClip === 'text' ? (glyph.textFillColor || run.textFillColor || style.textFillColor) : null;
          const glyphGradient = (style.backgroundClip === 'text' && !glyphFill && activeTextGradient)
            ? { ...activeTextGradient.gradient, stops: activeTextGradient.gradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) }
            : null;
          const gradColor = (style.backgroundClip === 'text' && !glyphFill && activeTextGradient)
            ? textGradientColorAt(glyph.rect)
            : null;
          const glyphBase = glyphFill ? glyphFill : (gradColor || (glyph.color ? glyph.color : baseColor));
          const color = glyphBase.slice();
          const glyphSelected = selectionFlags[glyphIndex] === true;
          if (glyphSelected && selectionColor && !glyphFill) {
            color[0] = selectionColor[0];
            color[1] = selectionColor[1];
            color[2] = selectionColor[2];
            color[3] = selectionColor[3];
          }
          color[3] = clamp01(color[3] * opacity);
          const textureRef = glyph.textureRef !== null && glyph.textureRef !== undefined
            ? glyph.textureRef
            : (run.textureRef !== null && run.textureRef !== undefined ? run.textureRef : 0);
          const glyphStroke = scaledStroke(glyph.textStroke || run.textStroke || style.textStroke, opacity);
          // M1260: pseudo content carries the same ordered text-shadow layers
          // as ordinary text (style record textShadowRef / run / glyph wins).
          const glyphTextShadow = scaledTextShadows(
            glyph.textShadow !== undefined ? glyph.textShadow
              : (run.textShadow !== undefined ? run.textShadow : style.textShadowRef),
            opacity,
          );
          const index = emitItem({
            kind: RENDER_KIND.GLYPH,
            role: 'glyph',
            nodeId,
            rect: glyphScreen,
            radius: ZERO4,
            color,
            borderColor: TRANSPARENT,
            borderWidth: 0,
            matrix: localMatrix,
            clipRect: clipScreen,
            textureRef,
            texOrAtlasPage: textureRef,
            glyphUvs: glyph.uvs || DEFAULT_UV,
            auxHandle: -1,
            flags: 0,
            opacity,
            extra: ZERO4,
            fontSize: style.fontSize,
            letterSpacing: style.letterSpacing,
            text: run.text,
            ...(glyphStroke ? { textStroke: glyphStroke } : null),
            ...(glyphFill ? { textFillColor: glyphFill.slice() } : null),
            ...(glyphGradient ? { textGradient: glyphGradient } : null),
            ...(glyphTextShadow ? { textShadow: glyphTextShadow } : null),
            ...pseudoFields,
            ...(styleExtras || {}),
            ...(glyphSelected ? { selected: true } : null),
          });
          paintedGlyphs.push(glyph);
          if (firstGlyphIndex < 0) firstGlyphIndex = index;
        }
        if (firstGlyphIndex >= 0) {
          textRuns.push({
            text: run.text,
            rect: runRectScreen,
            glyphCount: run.glyphCount,
            source: 'air',
            instanceIndex: firstGlyphIndex,
            nodeId,
            pseudo: meta.pseudo,
          });
          // M850: decoration bars paint after the run's glyphs (glyph > run > style > inherited).
          emitTextDecorationBars(
            textDecorationBars(pseudoDecoration, paintedGlyphs, style.fontSize),
            pseudoDecoration, baseColor, nodeId, opacity, clipScreen, localMatrix, style.fontSize, meta.pseudo,
          );
        }
      }
      return;
    }
    // Placeholder box contract: no glyph runs (no provider, null provider output or zero glyphs) -> one
    // BOX role 'pseudo-content' carrying the text so labels stay visible without an atlas.
    if (content === '') return;
    const screen = toScreenRect(contentRect, viewport);
    if (!rectIntersectsClip(screen, clipScreen)) return;
    // M791: under clip:text with a gradient source and no solid fill, the placeholder samples the
    // gradient at the content-box center and carries the source for renderer-side refinement.
    const placeholderGradient = (style.backgroundClip === 'text' && !style.textFillColor && activeTextGradient)
      ? { ...activeTextGradient.gradient, stops: activeTextGradient.gradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) }
      : null;
    const gradAtContent = placeholderGradient ? textGradientColorAt(contentRect) : null;
    const fill = (gradAtContent || (style.backgroundClip === 'text' && style.textFillColor ? style.textFillColor : style.color)).slice();
    fill[3] = clamp01(fill[3] * opacity);
    // M992: the placeholder quad shares the pseudo box's resolved radii.
    const pseudoPlaceholderRadii = resolveBoxRadii(style, rect, {
      parentFontSize: finiteOr(style.fontSize, 16),
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    });
    const pseudoPlaceholderRadius = pseudoPlaceholderRadii.radius;
    const pseudoPlaceholderRadiusY = pseudoPlaceholderRadii.radiusY;
    const index = emitItem({
      kind: RENDER_KIND.BOX,
      role: 'pseudo-content',
      nodeId,
      rect: screen,
      radius: pseudoPlaceholderRadius,
      radiusY: pseudoPlaceholderRadiusY,
      color: fill,
      borderColor: TRANSPARENT,
      borderWidth: 0,
      matrix: localMatrix,
      clipRect: clipScreen,
      textureRef: null,
      auxHandle: -1,
      flags: 0,
      opacity,
      extra: ZERO4,
      fontSize: style.fontSize,
      letterSpacing: style.letterSpacing,
      text: content,
      placeholder: true,
      ...(placeholderGradient ? { textGradient: placeholderGradient } : null),
      ...pseudoFields,
      ...(styleExtras || {}),
    });
    boxes.push({
      nodeId,
      itemIndex: index,
      role: 'pseudo-content',
      rect: screen.slice(),
      radius: pseudoPlaceholderRadius.slice(),
      ...(sameRadii4(pseudoPlaceholderRadius, pseudoPlaceholderRadiusY) ? {} : { radiusY: pseudoPlaceholderRadiusY.slice() }),
      color: fill.slice(),
      borderColor: TRANSPARENT.slice(),
      borderWidth: 0,
      text: content,
      placeholder: true,
      ...(placeholderGradient ? { textGradient: { ...placeholderGradient, stops: placeholderGradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) } } : null),
      ...pseudoFields,
    });
  }

  function visitPseudo(entry, ctx) {
    const style = sampledStyleFor(pseudoStyleFor(entry), entry.originNode, entry.pseudo);
    if (style.display === DISPLAY.NONE) return;
    const visible = style.visibilityExplicit ? style.visibility === VISIBILITY.VISIBLE : ctx.visible !== false;
    if (!visible) return;
    const originNode = entry.originNode && typeof entry.originNode === 'object' ? entry.originNode : null;
    if (!originNode) return;
    const nodeId = nodeIdOf(originNode);
    const originRect = getLayoutRect(originNode);
    const rect = entry.layoutBox !== null ? entry.layoutBox : originRect;
    if (!rect || !(rect.w > 0) || !(rect.h > 0)) return;
    const meta = { pseudo: entry.pseudo };
    const pseudoFields = { pseudo: entry.pseudo };
    const blendInfo = resolveBlendIsolationForStyle(style, nodeId);
    const elementFilterState = elementFilterStateFor(style);
    const ownBlendGroup = blendInfo.mixBlendMode !== 'normal' || blendInfo.isolation === 'isolate';
    const ownIsolationTrigger = ownBlendGroup || elementFilterState !== null || style.backdropBlur > 0;
    const formsGroup = ownBlendGroup || (style.opacity < 1 && ownIsolationTrigger);
    // M1474 (§4.2): group-forming pseudo content composites through a group
    // FBO (the boundary is always emitted here — early returns above already
    // require the pseudo to be visible with a non-empty rect); all accumulated
    // opacity (incoming ctx.opacity + pseudo style.opacity) applies once on
    // the group descriptor and is not pre-multiplied into its paint items.
    const opacity = formsGroup ? 1 : clamp01(ctx.opacity * style.opacity);
    const groupOpacity = formsGroup ? clamp01(ctx.opacity * style.opacity) : opacity;
    const localMatrix = elementLocalTransform(originNode, style, rect, true).matrix;
    const styleExtras = extrasItemFields(style);
    const pseudoClipShape = resolvedClipShapeOf(style);
    const savedInheritedClip = activeInheritedClip;
    activeInheritedClip = clipChainFor(pseudoClipShape, nodeId, ctx.inheritedClip || null);
    let groupDescriptor = null;
    let groupScreen = null;
    let groupClipScreen = null;
    try {
    let clipScreen = ctx.clipScreen;
    if (entry.clipRect !== null) {
      const extraClip = [entry.clipRect.x - viewport.scrollX, entry.clipRect.y - viewport.scrollY, entry.clipRect.w, entry.clipRect.h];
      clipScreen = clipScreen ? intersectScreenClip(clipScreen, extraClip) : extraClip;
    }
    const savedTextGradient = activeTextGradient;
    const screen = toScreenRect(rect, viewport);
    if (formsGroup) {
      groupScreen = screen;
      groupClipScreen = clipScreen;
      groupDescriptor = openGroupBoundary(nodeId, style, rect, screen, clipScreen, localMatrix, groupOpacity, blendInfo.mixBlendMode, blendInfo.isolation, pseudoFields, styleExtras);
    }
    if (rectIntersectsClip(screen, clipScreen)) {
      paintBoxSurface(originNode, style, rect, screen, clipScreen, localMatrix, opacity, styleExtras, meta);
    } else if (style.backgroundClip === 'text') {
      // M791: a culled pseudo box still owns its text paint below; publish its gradient frame so
      // glyph colors resolve against the pseudo box even without a visible box paint.
      const resolved = textGradientForStyle(style, originNode, meta.pseudo, rect);
      if (resolved) activeTextGradient = { gradient: resolved.gradient, geometry: resolved.geometry, rect };
    }
    if (entry.content !== '' || entry.runsRaw !== null) {
      emitPseudoContent(entry, style, rect, clipScreen, localMatrix, opacity, styleExtras, meta, nodeId);
    }
    // Pseudo gradient frame consumed by emitPseudoContent above; restore the origin frame.
    activeTextGradient = savedTextGradient;
    } finally {
      if (groupDescriptor) {
        closeGroupBoundary(groupDescriptor, nodeId, style, rect, groupScreen, groupClipScreen, localMatrix, groupOpacity, blendInfo.mixBlendMode, blendInfo.isolation, pseudoFields);
      }
      activeInheritedClip = savedInheritedClip;
    }
  }

  function visitTextNode(node, ctx) {
    const rawOwn = getRawStyle(node);
    const ownStyle = getStyleOptional(node);
    // A style resolver may hand text nodes their ancestor's computed record; that record's opacity and
    // visibility are already applied by the element walk, so do not apply them a second time. The
    // parent's normalized style also carries its box extras (e.g. inherited font-variant-numeric).
    const distinctOwn = ownStyle !== null && rawOwn !== ctx.parentRawStyle;
    const effectiveStyle = ownStyle
      ? (rawOwn === ctx.parentRawStyle && ctx.parentStyle ? ctx.parentStyle : ownStyle)
      : (ctx.parentStyle || defaultNormalizedStyle());
    const visible = distinctOwn
      ? (ownStyle.visibilityExplicit ? ownStyle.visibility === VISIBILITY.VISIBLE : ctx.visible !== false)
      : ctx.visible !== false;
    if (!visible) return;
    if (!provider) return;
    // M1242: text under a block-level gap in the layout chain (a box-
    // generating element with no layout box under a boxed ancestor — the
    // `display:none` subtree the layout engine excluded) must not paint.
    // `visit()` prunes such subtrees at the gap element; this gate covers
    // text reached without that prune. Inline elements (no own block box)
    // and provider-only fixtures with no layout boxes keep the legacy path.
    // A text node carrying its own layout box always paints (its box is the
    // evidence it was laid out).
    if (ctx.ancestorHasLayout === true && ctx.boxChainIntact === false && !getLayoutRect(node)) return;
    const layoutRect = getLayoutRect(node) || ctx.parentLayoutRect || null;
    const providerCtx = { node, style: effectiveStyle, rawStyle: rawOwn, rect: layoutRect, viewport: { width: viewport.width, height: viewport.height } };
    const raw = provider(node, providerCtx);
    const runs = normalizeTextRuns(node, raw, layoutRect);
    const opacity = clamp01(ctx.opacity * (distinctOwn ? ownStyle.opacity : 1));
    // M625: -webkit-text-stroke inherits. A text node's own normalized style wins when it carries
    // a stroke; otherwise inherit the nearest ancestor stroke carried by the walk context. This
    // mirrors resolver.getBoxExtras inheritance without forcing providers to re-resolve ancestry.
    const inheritedStroke = effectiveStyle.textStroke || ctx.inheritedTextStroke || null;
    const inheritedTextFill = (effectiveStyle.backgroundClip === 'text' && effectiveStyle.textFillColor)
      ? effectiveStyle.textFillColor
      : (ctx.inheritedTextFillColor || null);
    const hasOwnTextFill = effectiveStyle.textFillColor !== null && effectiveStyle.textFillColor !== undefined;
    // M700: text-shadow inherits like text-stroke — the node's own layers win,
    // else the nearest ancestor's (carried by the walk context).
    const inheritedTextShadow = (Array.isArray(effectiveStyle.textShadowRef) && effectiveStyle.textShadowRef.length > 0)
      ? effectiveStyle.textShadowRef
      : (ctx.inheritedTextShadow || null);
    // M871: `::selection` declaration inherits like text-stroke (nearest declared
    // record wins; effective style wins over ancestors).
    const selectionRecord = cloneSelectionStyle(effectiveStyle.selectionStyle)
      || cloneSelectionStyle(ctx.inheritedSelectionStyle || null);
    const textExtras = extrasItemFields(effectiveStyle);
    // M1415: register the text node's parent link (the renderer walks it to
    // the clipped ancestor) and track the effective clip chain for any
    // composite descendant emitted in this subtree.
    const textNodeId = nodeIdOf(node);
    recordNodeAncestry(textNodeId, ctx.parentNodeId, null);
    const savedInheritedClip = activeInheritedClip;
    activeInheritedClip = clipChainFor(resolvedClipShapeOf(effectiveStyle), textNodeId, ctx.inheritedClip || null);
    try {
    // M850: ellipsis paint truncation. Only a layout-flagged box (M740/M790 already truncated
    // the measured line to the container) with a nowrap effective style paints the truncated
    // prefix + trailing ellipsis instead of the full provider run; everything else is legacy.
    const layoutMetrics = getLayoutMetrics(node);
    const ellipsisEdge = layoutMetrics && layoutMetrics.ellipsis
      && !allowsSoftWrapKeyword(effectiveStyle.whiteSpace)
      ? (() => {
        const rect = layoutMetrics.rect;
        const contentW = layoutMetrics.contentW;
        const contentX = layoutMetrics.contentX !== null && layoutMetrics.contentX !== undefined
          ? layoutMetrics.contentX
          : rect.x;
        let edge = contentW !== null ? contentX + contentW : rect.x + rect.w;
        if (ctx.clipScreen) {
          const clipRight = ctx.clipScreen[0] + ctx.clipScreen[2] + viewport.scrollX;
          edge = Math.min(edge, clipRight);
        }
        return edge;
      })()
      : null;
    const ellipsisText = ellipsisEdge !== null && layoutMetrics ? layoutMetrics.ellipsisText : null;
    for (const rawRun of runs) {
      const cut = ellipsisEdge !== null
        ? truncateRunGlyphs(
          rawRun,
          ellipsisEdge,
          () => resolveEllipsisGlyph(rawRun, provider, providerCtx, effectiveStyle),
          ellipsisText,
        )
        : { run: rawRun, truncated: false };
      const run = cut.run;
      const runRectScreen = toScreenRect(run.rect, viewport);
      if (!rectIntersectsClip(runRectScreen, ctx.clipScreen)) continue;
      const baseColor = run.color ? run.color.slice() : effectiveStyle.color.slice();
      const runDecoration = resolveDecorationForPaint(
        run.textDecoration, null, effectiveStyle.fontSize, rootFontSize, baseColor, null,
      );
      // M871: selection flags over the run's (possibly truncated) glyphs; the
      // highlight boxes paint BEFORE the glyphs and the glyphs themselves
      // recolor when the `::selection` record declares a `color`. On an
      // ellipsis-truncated run the flags resolve against the *pre-truncation*
      // run — the surviving prefix glyphs keep their declared flags/ranges,
      // the synthesized ellipsis quad is never selected, and a range reaching
      // past the prefix paints only its in-bounds part.
      const selectionFlags = cut.truncated
        ? (() => {
          const fullFlags = selectionFlagsForRun(rawRun, node);
          // The truncated run's last glyph is the synthesized ellipsis quad
          // (present whenever anything painted); it is never selected.
          const isEllipsisQuad = (i) => i === run.glyphs.length - 1 && run.glyphs.length > 0 && rawRun.glyphs.length > run.glyphs.length - 1;
          return run.glyphs.map((glyph, i) => !isEllipsisQuad(i) && fullFlags[i] === true);
        })()
        : selectionFlagsForRun(run, node);
      const selectionSegments = selectionSegmentsForRun(run, selectionFlags);
      emitSelectionHighlights(
        selectionSegments, selectionRecord, nodeIdOf(node), opacity, ctx.clipScreen, IDENTITY_MATRIX, effectiveStyle.fontSize, null,
      );
      const selectionColor = selectionRecord && selectionRecord.color
        ? selectionRecord.color
        : null;
      const paintedGlyphs = [];
      let firstGlyphIndex = -1;
      let firstGlyphDecoration = null;
      let glyphIndex = -1;
      for (const glyph of run.glyphs) {
        glyphIndex += 1;
        const glyphScreen = toScreenRect(glyph.rect, viewport);
        if (!rectIntersectsClip(glyphScreen, ctx.clipScreen)) continue;
        const glyphFill = (glyph.textFillColor || run.textFillColor || (hasOwnTextFill ? effectiveStyle.textFillColor : inheritedTextFill) || null);
        // M791: gradient-through-glyphs — only when the owning element clips its background to text.
        // A declared solid fill still wins (Chrome paints text-fill-color over the clipped background).
        const glyphGradient = (!glyphFill && activeTextGradient)
          ? { ...activeTextGradient.gradient, stops: activeTextGradient.gradient.stops.map((s) => ({ offset: s.offset, color: s.color.slice() })) }
          : null;
        const gradColor = (!glyphFill && activeTextGradient) ? textGradientColorAt(glyph.rect) : null;
        const glyphBase = glyphFill ? glyphFill : (gradColor || (glyph.color ? glyph.color : baseColor));
        const color = glyphBase.slice();
        // M871: a declared `::selection` color recolors selected glyphs (a solid
        // text-fill/gradient fill still wins, mirroring the clip:text precedence).
        const glyphSelected = selectionFlags[glyphIndex] === true;
        if (glyphSelected && selectionColor && !glyphFill) {
          color[0] = selectionColor[0];
          color[1] = selectionColor[1];
          color[2] = selectionColor[2];
          color[3] = selectionColor[3];
        }
        color[3] = clamp01(color[3] * opacity);
        const textureRef = glyph.textureRef !== null && glyph.textureRef !== undefined ? glyph.textureRef : (run.textureRef !== null && run.textureRef !== undefined ? run.textureRef : 0);
        const glyphStroke = scaledStroke(glyph.textStroke || run.textStroke || inheritedStroke, opacity);
        const glyphTextShadow = scaledTextShadows(
          glyph.textShadow !== undefined ? glyph.textShadow
            : (run.textShadow !== undefined ? run.textShadow : inheritedTextShadow),
          opacity,
        );
        const index = emitItem({
          kind: RENDER_KIND.GLYPH,
          role: 'glyph',
          nodeId: nodeIdOf(node),
          rect: glyphScreen,
          radius: ZERO4,
          color,
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: IDENTITY_MATRIX,
          clipRect: ctx.clipScreen,
          textureRef,
          texOrAtlasPage: textureRef,
          glyphUvs: glyph.uvs || DEFAULT_UV,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          fontSize: effectiveStyle.fontSize,
          letterSpacing: effectiveStyle.letterSpacing,
          text: run.text,
          ...(glyphStroke ? { textStroke: glyphStroke } : null),
          ...(glyphFill ? { textFillColor: glyphFill.slice() } : null),
          ...(glyphGradient ? { textGradient: glyphGradient } : null),
          ...(glyphTextShadow ? { textShadow: glyphTextShadow } : null),
          ...(textExtras || {}),
          ...(cut.truncated ? { ellipsis: true } : null),
          ...(glyphSelected ? { selected: true } : null),
        });
        paintedGlyphs.push(glyph);
        if (firstGlyphIndex < 0) {
          firstGlyphIndex = index;
          // M850: the first painted glyph's own decoration (when declared) wins run-wide.
          firstGlyphDecoration = resolveDecorationForPaint(
            glyph.textDecoration, null, effectiveStyle.fontSize, rootFontSize, glyph.color || baseColor, null,
          );
        }
      }
      if (firstGlyphIndex >= 0) {
        textRuns.push({
          text: run.text,
          rect: runRectScreen,
          glyphCount: run.glyphCount,
          source: 'air',
          instanceIndex: firstGlyphIndex,
          ...(cut.truncated ? { ellipsis: true } : null),
        });
        // M850: bars paint after the run's glyphs. Precedence: first painted glyph >
        // run > effective style > inherited ancestor record (mirrors text-stroke).
        const ownStyleDecoration = cloneTextDecoration(effectiveStyle.textDecoration);
        const styleDecoration = ownStyleDecoration
          ? resolveDecorationForPaint(undefined, ownStyleDecoration, effectiveStyle.fontSize, rootFontSize, effectiveStyle.color, null)
          : null;
        const decorationRecord = firstGlyphDecoration !== null ? firstGlyphDecoration
          : (runDecoration !== null ? runDecoration
            : (styleDecoration || cloneTextDecoration(ctx.inheritedTextDecoration || null)));
        if (decorationRecord && decorationRecord.lines.length > 0) {
          emitTextDecorationBars(
            textDecorationBars(decorationRecord, paintedGlyphs, effectiveStyle.fontSize),
            decorationRecord, baseColor, nodeIdOf(node), opacity, ctx.clipScreen, IDENTITY_MATRIX, effectiveStyle.fontSize, null,
          );
        }
      }
    }
    } finally {
      activeInheritedClip = savedInheritedClip;
    }
  }

  function visit(node, ctx) {
    if (!node || typeof node !== 'object') return;
    if (ctx.depth > MAX_DEPTH) return;
    if (isTextNode(node)) {
      visitTextNode(node, ctx);
      return;
    }
    const rawStyle = getRawStyle(node);
    const style = sampledStyleFor(getStyle(node), node, undefined);
    if (style.display === DISPLAY.NONE) return;
    const nodeId = nodeIdOf(node);
    const blendInfo = resolveBlendIsolationForStyle(style, nodeId);
    const rect = getLayoutRect(node);
    // M1242: a subtree excluded from layout (no box in the layout map — the
    // air-layout contract produces no LayoutBox under `display:none`) must
    // not paint text even when this element's own computed display is not
    // `none` (display is not inherited, so descendants of a hidden ancestor
    // still compute `inline`/`block`). The walk context carries whether any
    // ancestor above this element has a layout box (`ctx.ancestorHasLayout`)
    // and whether the box-generating chain is still intact
    // (`ctx.boxChainIntact`): once an ancestor has a box, a box-generating
    // element (block-level display — inline elements legitimately have no
    // own box) with no box was excluded from layout; its subtree is pruned
    // here and the break is latched into the child context for text.
    // Chains with no box anywhere above the root (provider-only fixtures
    // with no layout pass) keep the legacy paint path.
    const hasLaidOutAncestor = ctx.hasLaidOutAncestor === true || !!rect;
    const isInlineLevel = style.display === DISPLAY.INLINE
      || style.display === DISPLAY.INLINE_TABLE
      || style.display === DISPLAY.TABLE_COLUMN
      || style.display === DISPLAY.TABLE_COLUMN_GROUP;
    // A null-box box-generating element prunes its subtree only when the
    // whole subtree is box-free (true `display:none` exclusion); a missing
    // box with laid-out descendants (partial fixture) keeps painting.
    const boxChainIntact = ctx.boxChainIntact !== false
      && (!ctx.ancestorHasLayout || !!rect || isInlineLevel || subtreeHasLayoutBox(node));
    if (!boxChainIntact && ctx.ancestorHasLayout === true && ctx.boxChainIntact !== false) return;
    const visible = style.visibilityExplicit ? style.visibility === VISIBILITY.VISIBLE : ctx.visible !== false;
    const elementFilterState = elementFilterStateFor(style);
    const ownBlendGroup = blendInfo.mixBlendMode !== 'normal' || blendInfo.isolation === 'isolate';
    const ownIsolationTrigger = ownBlendGroup || elementFilterState !== null || style.backdropBlur > 0;
    const opacityGroup = style.opacity < 1 && (ownIsolationTrigger || subtreeHasOpacityIsolationTrigger(node));
    const formsGroup = ownBlendGroup || opacityGroup;
    // M1474 R1: the opacity suppression below is only valid when a group
    // boundary is actually emitted for this element. Invisible elements and
    // zero-size / unlaid-out wrappers with painting descendants emit no
    // boundary, so they keep the legacy per-item multiplication
    // (`ctx.opacity * style.opacity`) — otherwise the element's own opacity
    // would be silently dropped from overflowing / visibility: visible
    // descendants. When the boundary IS emitted, all accumulated opacity
    // (incoming ctx.opacity + this element's style.opacity) is applied ONCE
    // at the group composite (`groupOpacity`) and the group content paints at
    // full alpha, so child/item colors never pre-multiply the group alpha and
    // a nested blend group under an ungrouped ancestor opacity never squares
    // its alpha (0.5 content * 0.5 group).
    const groupEmitted = formsGroup && visible && rect && rect.w > 0 && rect.h > 0;
    const opacity = groupEmitted ? 1 : clamp01(ctx.opacity * style.opacity);
    const groupOpacity = groupEmitted ? clamp01(ctx.opacity * style.opacity) : opacity;
    const ownResolvedClip = resolvedClipShapeOf(style);
    recordNodeAncestry(nodeId, ctx.parentNodeId, ownResolvedClip);
    const inheritedClip = clipChainFor(ownResolvedClip, nodeId, ctx.inheritedClip || null);
    const savedInheritedClip = activeInheritedClip;
    activeInheritedClip = inheritedClip;
    let groupDescriptor = null;
    let groupScreen = null;
    let groupClipScreen = null;
    let groupMatrix = IDENTITY_MATRIX;
    try {
    const { matrix: localMatrix, bakedShift } = elementLocalTransform(node, style, rect, false);
    groupMatrix = localMatrix;
    const styleExtras = extrasItemFields(style);
    // M1474: emit the group-open boundary before this element's own paint so
    // the [itemStart, itemEnd) range covers own paint + backdrop + filter
    // items + descendants; the matching close item is emitted in `finally`.
    if (groupEmitted) {
      groupScreen = toScreenRect(rect, viewport);
      groupClipScreen = ctx.clipScreen;
      groupDescriptor = openGroupBoundary(nodeId, style, rect, groupScreen, groupClipScreen, localMatrix, groupOpacity, blendInfo.mixBlendMode, blendInfo.isolation, null, styleExtras);
    }

    const savedTextGradient = activeTextGradient;
    if (visible && rect && rect.w > 0 && rect.h > 0) {
      const screen = toScreenRect(rect, viewport);
      const paintRect = bakedShift && (bakedShift[0] !== 0 || bakedShift[1] !== 0)
        ? { x: rect.x - bakedShift[0], y: rect.y - bakedShift[1], w: rect.w, h: rect.h }
        : rect;
      const paintScreen = paintRect === rect ? screen : toScreenRect(paintRect, viewport);
      const clipScreen = ctx.clipScreen;
      if (rectIntersectsClip(screen, clipScreen)) {
        paintBoxSurface(node, style, paintRect, paintScreen, clipScreen, localMatrix, opacity, styleExtras, null);
        if (activeTextGradient && paintRect !== rect) {
          activeTextGradient = { ...activeTextGradient, rect };
        }
      } else if (style.backgroundClip === 'text') {
        // M791: culled element box — publish its clipped-text gradient frame for descendant text.
        const resolved = textGradientForStyle(style, node, null, rect);
        if (resolved) activeTextGradient = { gradient: resolved.gradient, geometry: resolved.geometry, rect };
      }
    }

    // M764: an <svg> interior is serialized into its raster resource, so its
    // subtree (paths, shapes, text) must never paint as boxes/glyphs. When the
    // node resolves to an emitted svg quad, stop here — the raster covers the
    // whole box. Without a resolvable key/resource the legacy walk continues
    // unchanged (byte-identical plans for bridge-less callers).
    if (visible && rect && rect.w > 0 && rect.h > 0 && isSvgNode(node)) {
      const svgKey = resolveSvgResourceKey(node);
      if (typeof svgKey === 'string' && svgKey !== '' && resolveResource(resourceMap, svgKey)) {
        activeTextGradient = savedTextGradient;
        return;
      }
    }

    let childClip = ctx.clip;
    let childClipScreen = ctx.clipScreen;
    if (rect) {
      // M710: degenerate-clip rescue applies only near the root (root + body
      // layer); deeper zero-size overflow clippers keep culling as before.
      const subtreeExtent = ctx.depth <= 1 ? subtreeExtentRect(node, getLayoutRect) : null;
      const ownClip = contentClipRect(rect, style, ctx.clip, subtreeExtent);
      if (ownClip !== ctx.clip) {
        childClip = ownClip;
        childClipScreen = [ownClip.x - viewport.scrollX, ownClip.y - viewport.scrollY, ownClip.w, ownClip.h];
      }
    }
    const children = childrenOf(node);
    const pseudoBuckets = pseudoInputActive ? pseudoBucketsFor(node) : null;
    if (children.length === 0 && !pseudoBuckets) {
      activeTextGradient = savedTextGradient;
      return;
    }
    const childCtx = {
      clip: childClip,
      clipScreen: childClipScreen,
      // M1415: tree clip context + parent node id for descendants/pseudos.
      inheritedClip,
      parentNodeId: nodeId,
      opacity,
      visible,
      inheritedTextStroke: style.textStroke || ctx.inheritedTextStroke || null,
      inheritedTextFillColor: (style.textFillColor !== null && style.textFillColor !== undefined)
        ? style.textFillColor
        : (ctx.inheritedTextFillColor || null),
      // M700: text-shadow inherits like text-stroke (nearest non-empty wins).
      inheritedTextShadow: (Array.isArray(style.textShadowRef) && style.textShadowRef.length > 0)
        ? style.textShadowRef
        : (ctx.inheritedTextShadow || null),
      // M850: text-decoration propagates to descendants (nearest declared record wins),
      // keeping the originating element's color unless a closer decoration overrides it.
      inheritedTextDecoration: (() => {
        const own = cloneTextDecoration(style.textDecoration);
        if (own) return resolveDecorationForPaint(undefined, own, style.fontSize, rootFontSize, style.color, null);
        return ctx.inheritedTextDecoration || null;
      })(),
      // M871: `::selection` declaration inherits the same way.
      inheritedSelectionStyle: cloneSelectionStyle(style.selectionStyle) || ctx.inheritedSelectionStyle || null,
      parentStyle: style,
      parentRawStyle: rawStyle,
      parentLayoutRect: rect,
      // M1242: whether this element or an ancestor has a layout box, and
      // whether any ancestor above this element has one.
      hasLaidOutAncestor,
      ancestorHasLayout: ctx.ancestorHasLayout === true || !!rect,
      boxChainIntact,
      depth: ctx.depth + 1,
    };
    if (!pseudoBuckets) {
      for (const child of classifyChildren(children, getStyle)) visit(child, childCtx);
      activeTextGradient = savedTextGradient;
      return;
    }
    for (const entry of orderPaintEntries(children, pseudoBuckets, getStyle)) {
      if (entry.pseudoEntry) visitPseudo(entry.pseudoEntry, childCtx);
      else visit(entry.child, childCtx);
    }
    activeTextGradient = savedTextGradient;
    } finally {
      if (groupDescriptor) {
        closeGroupBoundary(groupDescriptor, nodeId, style, rect, groupScreen, groupClipScreen, groupMatrix, groupOpacity, blendInfo.mixBlendMode, blendInfo.isolation, null);
      }
      activeInheritedClip = savedInheritedClip;
    }
  }

  if (pseudoResolver) collectResolverPseudoEntries(root);

  visit(root, {
    clip: null,
    clipScreen: null,
    inheritedClip: null,
    parentNodeId: -1,
    opacity: 1,
    visible: true,
    inheritedTextStroke: null,
    inheritedTextShadow: null,
    inheritedTextDecoration: null,
    inheritedSelectionStyle: null,
    parentStyle: null,
    parentRawStyle: null,
    parentLayoutRect: null,
    hasLaidOutAncestor: false,
    ancestorHasLayout: false,
    boxChainIntact: true,
    depth: 0,
  });

  const pageSet = new Set();
  for (const item of items) pageSet.add(item.texOrAtlasPage);
  const texturePages = [...pageSet].sort((a, b) => a - b);

  const plan = {
    items,
    boxes,
    textRuns,
    images,
    backdropBlurs,
    filters,
    groups,
    backgroundLayers: backgroundLayersMirror,
    backgroundClipText: backgroundClipTextMirror,
    // M850: mirror of every text-decoration bar item ({ nodeId, itemIndex, line, style,
    // rect, color, thickness }, plus `pseudo` for pseudo content). Empty for plans
    // without a declared decoration, keeping legacy plans unaffected apart from this [].
    textDecorations,
    // M871: mirror of every `::selection` highlight BOX item ({ nodeId, itemIndex,
    // rect, color, backgroundColor, foregroundColor? }, plus `pseudo` for pseudo content).
    // Empty for plans without selected glyphs, keeping legacy plans unaffected
    // apart from this [].
    selectionHighlights,
    itemCount: items.length,
    texturePages,
    gradTable: gradientTable.build(),
    viewport,
  };
  // M1415: publish tree clip ancestry only for plans that actually declare
  // resolved clip-path geometry, so clip-free plans keep their exact prior
  // field set (byte-identical JSON / snapshots).
  if (sawResolvedClip) {
    const parentIds = {};
    for (const [nodeId, parentId] of nodeParentIds) parentIds[nodeId] = parentId;
    const clipShapes = {};
    for (const [nodeId, shape] of nodeClipShapes) clipShapes[nodeId] = shape;
    plan.nodeParentIds = parentIds;
    plan.nodeClipShapes = clipShapes;
  }
  if (animationSamplingActive && animationSampleCount > 0) {
    Object.defineProperty(plan, AIR_PLAN_ANIMATION_META, {
      value: Object.freeze({
        count: animationSampleCount,
        runningCount: animationRunningSampleCount,
        timeMs: animationTimeMs,
      }),
      enumerable: false,
    });
  }
  if (transitionSamplingActive && transitionSampleCount > 0) {
    Object.defineProperty(plan, AIR_PLAN_TRANSITION_META, {
      value: Object.freeze({
        count: transitionSampleCount,
        runningCount: transitionRunningSampleCount,
        trackCount: transitionTrackCount,
        startedCount: transitionStartedCount,
        retargetedCount: transitionRetargetedCount,
        settledCount: transitionSettledCount,
        timeMs: transitionTimeMs,
        originMs: transitionStartMs,
      }),
      enumerable: false,
    });
  }
  return plan;
  } finally {
    disposePlanAnimSession();
  }
}



/**
 * Build the expected plan independently from the scene inputs (styleOf /
 * layoutOf / textRunsProvider / sideTables / resourceMap / pseudoElements):
 * the pure-JS reference planner emits the items, then the live packer and
 * batch grouper produce the expected instance/batch bytes.
 */
export function buildReference(scene) {
  const plan = buildReferencePlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    sideTables: scene.sideTables,
    viewport: scene.viewport,
    ...(scene.resourceMap && Object.keys(scene.resourceMap).length > 0 ? { resourceMap: scene.resourceMap } : {}),
    ...(typeof scene.svgResourceOf === 'function' ? { svgResourceOf: scene.svgResourceOf } : {}),
    ...(scene.pseudoElements ? { pseudoElements: scene.pseudoElements } : {}),
    ...(scene.rootFontSize !== undefined ? { rootFontSize: scene.rootFontSize } : {}),
    ...(scene.maxGradientRepeatTiles !== undefined ? { maxGradientRepeatTiles: scene.maxGradientRepeatTiles } : {}),
  });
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

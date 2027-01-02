/**
 * StyleRecord v2 codec + v2-only style normalization (M308 / W3.5 S1).
 *
 * Pure JS leaf for browser and WeChat mini-game bundles: it imports only the
 * air-contracts style constants, the air-style value parsers and the
 * air-font-stack family-list parser. It never imports a render-plan module.
 *
 * Two layers live here:
 *   1. The shared StyleRecord v2 word/side-row decoders (`readV2F32`,
 *      `v2RowState`, `v2ImagesRowDecoded`, `clipPathFromV2Row`,
 *      `gradientFromV2Row`, ...) used by the render-plan partitions on the
 *      v2-only path. `v2InternerValue` reads
 *      both the live JS-emitter interner (`getStyleRecordV2Interner`) and the
 *      decoded kernel string pools attached by the bridge side-table decoders
 *      (`tables.resources` / `fontFamilies` / `keyframes` / `properties` as
 *      1-based arrays).
 *   2. `normalizeStyleRecordV2Only(v2)`: fail-closed normalization of a
 *      128-word StyleRecord v2 row (plus its side tables) with NO v1 80-word
 *      record. It strict-validates the row with `decodeStyleRecordV2Strict`
 *      (rev0 reserved words, rev1 enum/verticalAlign/transformPctFlags rules)
 *      and every side-table ref word 108..119 against the tables, then
 *      computes every normalized style field from the v2 words/tables:
 *      paint f32 (colors/radius/letterSpacing/fontWeight), px padding/border
 *      widths, enums (display incl. rev1 displayOverride, overflow, textAlign,
 *      whiteSpace, borderStyle, visibility, textTransform), scalars
 *      (fontSize/opacity/lineHeight/zIndex), fontFamily via the textExtras row
 *      fontFamilies interner, transform record+origin from the transforms row,
 *      textShadowRef + shadow meta from the shadows row, gradient meta from the
 *      gradients row, backgroundLayers meta from the backgroundLayers row,
 *      clipPath from the clipShapes row, filter/backdropFilter/backdropBlur
 *      from the filter rows, object-fit/position/url from the images row,
 *      textStroke/textFillColor/fontVariantNumeric/fontStyle/whiteSpace/
 *      wordBreak/overflowWrap from the textExtras row, canonical animation/
 *      transition shorthand from the animations row, and textOverflow from
 *      the rev1 word 121.
 *
 * No silent defaults: an invalid row, an out-of-range ref, a missing side
 * table, an undecodable row, a non-finite f32 payload, an unsupported display
 * keyword or a non-px padding/border unit throws a typed
 * `StyleRecordV2NormalizeError` (carrying `code`, `field`, `word`, `value`).
 * Extras-only fields with no v2 slot (backgroundClip) stay null; the rev2
 * words 126/127 payload supplies the rest (mixBlendMode, isolation,
 * textDecoration lines, selectionStyle, textGradient, radiusPercent /
 * radiusRaw, outlineStyle / outlineWidthPresent), and rev3 word 126 bit 20
 * (M441/M447) supplies `backgroundClip: 'text'` (null when the bit is clear).
 * The keyword defaults mixBlendMode `normal` / isolation `auto` match
 * `defaultNormalizedStyle`. Extras records are never consulted on this path.
 * Side-row handles with no v2 equivalent are filled with the 0-based v2 side
 * row index (`rowId - 1`, null when the ref word is 0) so non-null handle
 * checks keep working without inventing a v1 side-table entry.
 */
import {
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  VISIBILITY,
} from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_CLIP_RADIUS_KEYWORD,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILL_RULE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_GRADIENT_SIZE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_UNIT,
  SIDE_V2_WORD_BREAK,
  STYLE_V2_PAINT_WORD,
  getClipShapeRefBoxMeta,
  getStyleRecordV2Interner,
} from '../air-contracts/style-side-tables-core.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from '../air-style/value-core-adapter.mjs';
import { parseFontFamilyList as parseCssFontFamilyList } from '../air-font-stack/index.mjs';

// M164: clip-path geometry and animation/transition shorthand serialization are
// kernel-only through the bound value-core adapter (null for invalid input,
// decoded value otherwise). An unbound adapter fails closed with a typed
// ValueCoreAdapterError; kernel faults propagate unchanged.
function requireValueCoreAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} requires a bound value core adapter (no JS fallback)`,
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation, reason: 'value-core-adapter-unbound' },
    );
  }
  return adapter;
}

function resolveClipPathViaValueCore(shape, box) {
  if (shape === null || shape === undefined || typeof shape !== 'object') return null;
  if (box === null || box === undefined || typeof box !== 'object') return null;
  return requireValueCoreAdapter('resolveClipPath').resolveClipPath(shape, box);
}

function serializeAnimationShorthandViaValueCore(record) {
  return requireValueCoreAdapter('serializeAnimationShorthand').serializeAnimationShorthand(record);
}

function serializeTransitionShorthandViaValueCore(record) {
  return requireValueCoreAdapter('serializeTransitionShorthand').serializeTransitionShorthand(record);
}

export const OBJECT_FIT = Object.freeze({
  FILL: 'fill',
  CONTAIN: 'contain',
  COVER: 'cover',
  NONE: 'none',
  SCALE_DOWN: 'scale-down',
});

const OBJECT_FIT_BY_NAME = Object.freeze({
  fill: OBJECT_FIT.FILL,
  contain: OBJECT_FIT.CONTAIN,
  cover: OBJECT_FIT.COVER,
  none: OBJECT_FIT.NONE,
  'scale-down': OBJECT_FIT.SCALE_DOWN,
  scaledown: OBJECT_FIT.SCALE_DOWN,
});

export function normalizeObjectFit(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(OBJECT_FIT_BY_NAME, key) ? OBJECT_FIT_BY_NAME[key] : null;
}

export function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function clamp01(value) {
  if (!(typeof value === 'number') || Number.isNaN(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function normalizeFontWeight(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (t === 'normal') return 400;
    if (t === 'bold' || t === 'bolder') return 700;
    if (t === 'lighter') return 300;
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 400;
}

/** Pure: normalize an RGBA color (arrays/typed views of 3-4 numbers or `{r,g,b,a}`) into clamped [r,g,b,a]. */
export function normalizeColor4(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback ? fallback.slice() : null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 3) return fallback ? fallback.slice() : null;
    const r = Number(raw[0]);
    const g = Number(raw[1]);
    const b = Number(raw[2]);
    const a = raw.length >= 4 ? Number(raw[3]) : 1;
    if (!(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a))) {
      return fallback ? fallback.slice() : null;
    }
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  }
  if (typeof raw === 'object') {
    const r = raw.r !== undefined ? raw.r : raw.R;
    const g = raw.g !== undefined ? raw.g : raw.G;
    const b = raw.b !== undefined ? raw.b : raw.B;
    const a = raw.a !== undefined ? raw.a : (raw.A !== undefined ? raw.A : (raw.alpha !== undefined ? raw.alpha : 1));
    if (!(typeof r === 'number' && Number.isFinite(r)
      && typeof g === 'number' && Number.isFinite(g)
      && typeof b === 'number' && Number.isFinite(b)
      && typeof a === 'number' && Number.isFinite(a))) {
      return fallback ? fallback.slice() : null;
    }
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  }
  return fallback ? fallback.slice() : null;
}

function v2Color4Valid(raw) {
  if (raw === null || raw === undefined) return false;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 3) return false;
    const r = Number(raw[0]);
    const g = Number(raw[1]);
    const b = Number(raw[2]);
    const a = raw.length >= 4 ? Number(raw[3]) : 1;
    return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a);
  }
  if (typeof raw === 'object') {
    const r = raw.r !== undefined ? raw.r : raw.R;
    const g = raw.g !== undefined ? raw.g : raw.G;
    const b = raw.b !== undefined ? raw.b : raw.B;
    const a = raw.a !== undefined ? raw.a : (raw.A !== undefined ? raw.A : (raw.alpha !== undefined ? raw.alpha : 1));
    return typeof r === 'number' && Number.isFinite(r)
      && typeof g === 'number' && Number.isFinite(g)
      && typeof b === 'number' && Number.isFinite(b)
      && typeof a === 'number' && Number.isFinite(a);
  }
  return false;
}

// The v2 meta lives in a module-private WeakMap keyed by the style object.
// Cloned/cached styles also carry a non-enumerable string property (a shared
// prebuilt descriptor via Object.defineProperty is faster than a WeakMap.set
// per fresh clone in V8), which styleV2MetaOf and copyStyleV2Meta read back;
// WeakMap remains the source of truth for attachStyleV2Meta replacements.
const STYLE_V2_META_MAP = new WeakMap();
const STYLE_V2_META_CLONE_PROP = '__airRuntimeStyleV2CloneMeta';
const STYLE_V2_META_CLONE_DESC = { value: null, enumerable: false, writable: true, configurable: true };

const V2_F32_SCRATCH = new Float32Array(1);
const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);

export function isStyleRecordV2Words(value) {
  return value instanceof Uint32Array && value.length >= 128;
}

export function readV2F32(words, index) {
  V2_U32_SCRATCH[0] = words[index] >>> 0;
  const value = V2_F32_SCRATCH[0];
  if (!Number.isFinite(value)) return NaN;
  return value === 0 ? 0 : value;
}

function reverseEnumTable(table) {
  const out = new Map();
  for (const key of Object.keys(table)) out.set(table[key], key);
  return out;
}

export const V2_DISPLAY_NAME = reverseEnumTable(STYLE_V2_ENUM.display);
export const V2_OVERFLOW_NAME = reverseEnumTable(STYLE_V2_ENUM.overflow);
export const V2_TEXT_ALIGN_NAME = reverseEnumTable(STYLE_V2_ENUM.textAlign);
export const V2_WHITE_SPACE_NAME = reverseEnumTable(STYLE_V2_ENUM.whiteSpace);
export const V2_OBJECT_FIT_NAME = reverseEnumTable(SIDE_V2_OBJECT_FIT);
export const V2_FONT_STYLE_NAME = new Map([
  [SIDE_V2_FONT_STYLE.normal, 'normal'],
  [SIDE_V2_FONT_STYLE.italic, 'italic'],
  [SIDE_V2_FONT_STYLE.oblique, 'oblique'],
]);
export const V2_WORD_BREAK_NAME = new Map([
  [SIDE_V2_WORD_BREAK.normal, 'normal'],
  [SIDE_V2_WORD_BREAK.breakAll, 'break-all'],
  [SIDE_V2_WORD_BREAK.keepAll, 'keep-all'],
  [SIDE_V2_WORD_BREAK.breakWord, 'break-word'],
]);
export const V2_OVERFLOW_WRAP_NAME = new Map([
  [SIDE_V2_OVERFLOW_WRAP.normal, 'normal'],
  [SIDE_V2_OVERFLOW_WRAP.breakWord, 'break-word'],
  [SIDE_V2_OVERFLOW_WRAP.anywhere, 'anywhere'],
]);
export const V2_POSITION_KEYWORD_NAME = reverseEnumTable(SIDE_V2_POSITION_KEYWORD);
export const V2_EASING_KEYWORD_TOKEN = new Map([
  [SIDE_V2_EASING_KEYWORD.linear, 'linear'],
  [SIDE_V2_EASING_KEYWORD.ease, 'ease'],
  [SIDE_V2_EASING_KEYWORD.easeIn, 'ease-in'],
  [SIDE_V2_EASING_KEYWORD.easeOut, 'ease-out'],
  [SIDE_V2_EASING_KEYWORD.easeInOut, 'ease-in-out'],
  [SIDE_V2_EASING_KEYWORD.stepStart, 'step-start'],
  [SIDE_V2_EASING_KEYWORD.stepEnd, 'step-end'],
]);
export const V2_STEPS_POSITION_TOKEN = new Map([
  [SIDE_V2_STEPS_POSITION.jumpStart, 'jump-start'],
  [SIDE_V2_STEPS_POSITION.jumpEnd, 'jump-end'],
  [SIDE_V2_STEPS_POSITION.jumpNone, 'jump-none'],
  [SIDE_V2_STEPS_POSITION.jumpBoth, 'jump-both'],
  [SIDE_V2_STEPS_POSITION.start, 'start'],
  [SIDE_V2_STEPS_POSITION.end, 'end'],
]);
export const V2_ANIMATION_DIRECTION_NAME = new Map([
  [SIDE_V2_ANIMATION_DIRECTION.normal, 'normal'],
  [SIDE_V2_ANIMATION_DIRECTION.reverse, 'reverse'],
  [SIDE_V2_ANIMATION_DIRECTION.alternate, 'alternate'],
  [SIDE_V2_ANIMATION_DIRECTION.alternateReverse, 'alternate-reverse'],
]);
export const V2_FILL_MODE_NAME = new Map([
  [SIDE_V2_FILL_MODE.none, 'none'],
  [SIDE_V2_FILL_MODE.forwards, 'forwards'],
  [SIDE_V2_FILL_MODE.backwards, 'backwards'],
  [SIDE_V2_FILL_MODE.both, 'both'],
]);
export const V2_PLAY_STATE_NAME = new Map([
  [SIDE_V2_PLAY_STATE.running, 'running'],
  [SIDE_V2_PLAY_STATE.paused, 'paused'],
]);
export const V2_FONT_VARIANT_KEYWORDS = [
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal, 'normal'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums, 'lining-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums, 'oldstyle-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums, 'proportional-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums, 'tabular-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions, 'diagonal-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions, 'stacked-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal, 'ordinal'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero, 'slashed-zero'],
];
export const V2_LENGTH_UNIT_NAME = new Map([
  [SIDE_V2_UNIT.px, 'px'],
  [SIDE_V2_UNIT.percent, '%'],
  [SIDE_V2_UNIT.em, 'em'],
  [SIDE_V2_UNIT.rem, 'rem'],
  [SIDE_V2_UNIT.vw, 'vw'],
  [SIDE_V2_UNIT.vh, 'vh'],
  [SIDE_V2_UNIT.ch, 'ch'],
]);
export const V2_FILTER_TYPE_NAME = new Map([
  [SIDE_V2_FILTER_KIND.blur, 'blur'],
  [SIDE_V2_FILTER_KIND.brightness, 'brightness'],
  [SIDE_V2_FILTER_KIND.contrast, 'contrast'],
  [SIDE_V2_FILTER_KIND.grayscale, 'grayscale'],
  [SIDE_V2_FILTER_KIND.invert, 'invert'],
  [SIDE_V2_FILTER_KIND.opacity, 'opacity'],
  [SIDE_V2_FILTER_KIND.saturate, 'saturate'],
  [SIDE_V2_FILTER_KIND.sepia, 'sepia'],
  [SIDE_V2_FILTER_KIND.hueRotate, 'hue-rotate'],
  [SIDE_V2_FILTER_KIND.url, 'url'],
  [SIDE_V2_FILTER_KIND.dropShadow, 'drop-shadow'],
]);
export const V2_CLIP_KIND_NAME = new Map([
  [SIDE_V2_CLIP_KIND.polygon, 'polygon'],
  [SIDE_V2_CLIP_KIND.inset, 'inset'],
  [SIDE_V2_CLIP_KIND.circle, 'circle'],
  [SIDE_V2_CLIP_KIND.ellipse, 'ellipse'],
]);
export const V2_CLIP_RADIUS_KEYWORD_NAME = new Map([
  [SIDE_V2_CLIP_RADIUS_KEYWORD.closestSide, 'closest-side'],
  [SIDE_V2_CLIP_RADIUS_KEYWORD.farthestSide, 'farthest-side'],
  [SIDE_V2_CLIP_RADIUS_KEYWORD.closestCorner, 'closest-corner'],
  [SIDE_V2_CLIP_RADIUS_KEYWORD.farthestCorner, 'farthest-corner'],
]);
export function styleV2MetaOf(style) {
  if (!style || typeof style !== 'object') return null;
  return STYLE_V2_META_MAP.get(style) || style[STYLE_V2_META_CLONE_PROP] || null;
}

export function attachStyleV2Meta(style, meta) {
  if (!style || typeof style !== 'object' || !meta) return style;
  STYLE_V2_META_MAP.set(style, meta);
  if (Object.prototype.hasOwnProperty.call(style, STYLE_V2_META_CLONE_PROP)) {
    STYLE_V2_META_CLONE_DESC.value = meta;
    Object.defineProperty(style, STYLE_V2_META_CLONE_PROP, STYLE_V2_META_CLONE_DESC);
  }
  return style;
}

export function copyStyleV2Meta(from, to) {
  const meta = styleV2MetaOf(from);
  if (meta) attachStyleV2Meta(to, meta);
  return to;
}

export function normalizeStyleV2Context(v2) {
  if (!v2) return null;
  let words = null;
  let tables = null;
  if (isStyleRecordV2Words(v2)) {
    words = v2;
  } else if (typeof v2 === 'object') {
    const w = v2.words !== undefined ? v2.words
      : (v2.styleRecordV2 !== undefined ? v2.styleRecordV2 : v2.record);
    if (isStyleRecordV2Words(w)) words = w;
    const t = v2.tables !== undefined ? v2.tables
      : (v2.sideTablesV2 !== undefined ? v2.sideTablesV2
        : v2.styleRecordV2SideTables);
    if (t && typeof t === 'object') tables = t;
  }
  if (!words) return null;
  return { words, tables };
}

export function v2RowState(ctx, kind) {
  if (!ctx || !ctx.words) return null;
  const wordIndex = SIDE_TABLE_REF_WORD[kind];
  if (wordIndex === undefined) return null;
  const id = ctx.words[wordIndex] >>> 0;
  if (id === 0) return { available: true, row: null };
  const tables = ctx.tables;
  if (!tables || typeof tables !== 'object') return { available: false, row: null };
  const table = tables[kind];
  if (!Array.isArray(table) || id > table.length) return { available: false, row: null };
  const row = table[id - 1];
  return row && typeof row === 'object' ? { available: true, row } : { available: false, row: null };
}

export function v2InternerValue(tables, bucket, id) {
  if (!tables || typeof tables !== 'object' || !Number.isInteger(id) || id <= 0) return null;
  const pool = tables[bucket];
  if (Array.isArray(pool)) {
    const value = pool[id - 1];
    return typeof value === 'string' ? value : null;
  }
  let interner;
  try {
    interner = getStyleRecordV2Interner(tables);
  } catch (_internerError) {
    return null;
  }
  const map = interner && interner[bucket];
  if (!(map instanceof Map)) return null;
  for (const [value, internedId] of map) {
    if (internedId === id) return value;
  }
  return null;
}

export function v2ColorObjectFromRow(color) {
  if (Array.isArray(color)) {
    const r = Number(color[0]);
    const g = Number(color[1]);
    const b = Number(color[2]);
    const a = color.length >= 4 ? Number(color[3]) : 1;
    if (!(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a))) return null;
    return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a: clamp01(a) };
  }
  if (color && typeof color === 'object') {
    const r = Number(color.r);
    const g = Number(color.g);
    const b = Number(color.b);
    const a = color.a === undefined ? 1 : Number(color.a);
    if (!(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a))) return null;
    return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a: clamp01(a) };
  }
  return null;
}

export function v2LengthTokenFromRow(length) {
  if (!length || typeof length !== 'object') return null;
  const unit = length.unit >>> 0;
  if (unit === SIDE_V2_UNIT.unset) return null;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return undefined;
  const unitName = V2_LENGTH_UNIT_NAME.get(unit);
  if (unitName === undefined) return undefined;
  return `${value === 0 ? 0 : value}${unitName}`;
}

export function v2AxisToken(axis) {
  if (!axis || typeof axis !== 'object') return null;
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.unset) return null;
  if (kind === SIDE_V2_AXIS_KIND.keyword) {
    const name = V2_POSITION_KEYWORD_NAME.get(axis.keyword >>> 0);
    return name === undefined || name === 'unset' ? undefined : name;
  }
  if (kind === SIDE_V2_AXIS_KIND.length) {
    const token = v2LengthTokenFromRow(axis);
    return token === null ? undefined : token;
  }
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const name = V2_POSITION_KEYWORD_NAME.get(axis.keyword >>> 0);
    const offset = v2LengthTokenFromRow(axis);
    if (name === undefined || name === 'unset' || offset === null || offset === undefined) return undefined;
    return `${name} ${offset}`;
  }
  return undefined;
}

export function v2ObjectPositionText(xAxis, yAxis) {
  const x = v2AxisToken(xAxis);
  const y = v2AxisToken(yAxis);
  if (x === undefined || y === undefined) return undefined;
  if (x === null && y === null) return null;
  if (x === null || y === null) return undefined;
  return `${x} ${y}`;
}

// M184: decode an `images` row (word 119) into the object-fit/object-position
// fields it owns. Returns null when the row is malformed (out-of-range enum or
// undecodable axis) so callers reject the row (fail closed).
export function v2ImagesRowDecoded(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  try {
    const fitCode = row.objectFit === undefined ? 0 : row.objectFit;
    if (!Number.isInteger(fitCode) || fitCode < 0) return null;
    let fitName = 'unset';
    if (fitCode !== 0) {
      fitName = V2_OBJECT_FIT_NAME.get(fitCode);
      if (fitName === undefined) return null;
    }
    let fit = null;
    if (fitName !== 'unset') {
      fit = normalizeObjectFit(fitName);
      if (fit === null) return null;
    }
    const positionText = v2ObjectPositionText(row.objectPositionX, row.objectPositionY);
    if (positionText === undefined) return null;
    return { fit, position: positionText };
  } catch (_imagesDecodeError) {
    return null;
  }
}

const V2_TEXT_EXTRAS_ENUM_INVALID = Symbol('v2TextExtrasEnumInvalid');

function v2TextExtrasEnumResolve(code, table) {
  if (code === undefined || code === null) return null;
  if (!Number.isInteger(code) || code < 0) return V2_TEXT_EXTRAS_ENUM_INVALID;
  if (code === 0) return null;
  const name = table.get(code);
  return name === undefined ? V2_TEXT_EXTRAS_ENUM_INVALID : name;
}

export function v2TextExtrasEnumName(code, table) {
  const name = v2TextExtrasEnumResolve(code, table);
  if (name === V2_TEXT_EXTRAS_ENUM_INVALID) return { ok: false, name: null };
  return { ok: true, name };
}

// M184: decode a `textExtras` row (word 117) into the typography fields it
// owns. Returns null when the row is malformed so callers reject the row
// (fail closed).
export function v2TextExtrasRowDecoded(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  try {
    const fontStyleName = v2TextExtrasEnumResolve(row.fontStyle, V2_FONT_STYLE_NAME);
    if (fontStyleName === V2_TEXT_EXTRAS_ENUM_INVALID) return null;
    const whiteSpaceName = v2TextExtrasEnumResolve(row.whiteSpace, V2_WHITE_SPACE_NAME);
    if (whiteSpaceName === V2_TEXT_EXTRAS_ENUM_INVALID) return null;
    const wordBreakName = v2TextExtrasEnumResolve(row.wordBreak, V2_WORD_BREAK_NAME);
    if (wordBreakName === V2_TEXT_EXTRAS_ENUM_INVALID) return null;
    const overflowWrapName = v2TextExtrasEnumResolve(row.overflowWrap, V2_OVERFLOW_WRAP_NAME);
    if (overflowWrapName === V2_TEXT_EXTRAS_ENUM_INVALID) return null;
    const hasTextStroke = row.hasTextStroke === undefined ? false : row.hasTextStroke;
    if (typeof hasTextStroke !== 'boolean') return null;
    let textStroke = null;
    if (hasTextStroke) {
      const width = Number(row.textStrokeWidth);
      const color = normalizeColor4(row.textStrokeColor, null);
      if (!Number.isFinite(width) || width <= 0 || !color || color[3] <= 0) return null;
      textStroke = { width, color };
    }
    const hasTextFillColor = row.hasTextFillColor === undefined ? false : row.hasTextFillColor;
    if (typeof hasTextFillColor !== 'boolean') return null;
    let textFillColor = null;
    if (hasTextFillColor) {
      const fill = normalizeColor4(row.textFillColor, null);
      if (!fill) return null;
      textFillColor = fill;
    }
    const mask = row.fontVariantNumericMask === undefined ? 0 : row.fontVariantNumericMask;
    if (!Number.isInteger(mask) || mask < 0) return null;
    return {
      fontStyle: fontStyleName,
      whiteSpace: whiteSpaceName,
      wordBreak: wordBreakName,
      overflowWrap: overflowWrapName,
      textStroke,
      textFillColor,
      fontVariantNumeric: v2FontVariantNumericValue(mask),
    };
  } catch (_textExtrasDecodeError) {
    return null;
  }
}

export function v2TransformOriginFromRow(row) {
  const x = v2LengthTokenFromRow(row.originX);
  const y = v2LengthTokenFromRow(row.originY);
  const z = v2LengthTokenFromRow(row.originZ);
  if (x === undefined || y === undefined || z === undefined) return undefined;
  if (x === null && y === null && z === null) return null;
  if (x === null || y === null) return undefined;
  return { x, y, z };
}

export function v2TransformRecordFromRow(row) {
  const rawMatrix = row.matrix;
  if (!Array.isArray(rawMatrix) || rawMatrix.length !== 6) return undefined;
  const matrix = new Array(6);
  for (let i = 0; i < 6; i += 1) {
    if (!(i in rawMatrix)) continue;
    const value = Number(rawMatrix[i]);
    if (!Number.isFinite(value)) return undefined;
    matrix[i] = value;
  }
  const tx = finiteOr(Number(row.translatePercentX), 0);
  const ty = finiteOr(Number(row.translatePercentY), 0);
  const cx = finiteOr(Number(row.translatePercentCrossX), 0);
  const cy = finiteOr(Number(row.translatePercentCrossY), 0);
  if (tx === 0 && ty === 0 && cx === 0 && cy === 0) return matrix;
  return { matrix, pctW: [tx, cy], pctH: [cx, ty] };
}

export function v2ClipLengthToken(length) {
  if (!length || typeof length !== 'object') return null;
  const unit = length.unit >>> 0;
  if (unit === SIDE_V2_UNIT.unset) return null;
  if (unit === SIDE_V2_UNIT.linear) {
    const pct = Number(length.value);
    const px = Number(length.pxTerm);
    if (!Number.isFinite(pct) || !Number.isFinite(px)) return undefined;
    if (px === 0) return { type: 'length', value: pct, unit: '%' };
    if (pct === 0) return { type: 'length', value: px, unit: 'px' };
    const sign = px < 0 ? '-' : '+';
    return { type: 'length', value: 0, unit: 'calc', expression: `calc(${pct}% ${sign} ${Math.abs(px)}px)` };
  }
  const unitName = V2_LENGTH_UNIT_NAME.get(unit);
  if (unitName === undefined) return undefined;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return undefined;
  return { type: 'length', value, unit: unitName };
}

export function v2ClipRadiusToken(row) {
  if (!row || typeof row !== 'object') return undefined;
  const kind = row.kind >>> 0;
  if (kind === 1) return v2ClipLengthToken(row);
  if (kind === 2) {
    const keyword = V2_CLIP_RADIUS_KEYWORD_NAME.get(row.keyword >>> 0);
    return keyword === undefined ? undefined : { type: 'keyword', value: keyword };
  }
  return null;
}

export function v2ClipPositionToken(axis) {
  if (!axis || typeof axis !== 'object') return undefined;
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.unset) return undefined;
  if (kind === SIDE_V2_AXIS_KIND.keyword) {
    const keyword = V2_POSITION_KEYWORD_NAME.get(axis.keyword >>> 0);
    return keyword === undefined || keyword === 'unset' ? undefined : { type: 'keyword', value: keyword };
  }
  if (kind === SIDE_V2_AXIS_KIND.length) return v2ClipLengthToken(axis);
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const keyword = V2_POSITION_KEYWORD_NAME.get(axis.keyword >>> 0);
    const offset = v2ClipLengthToken(axis);
    if (keyword === undefined || keyword === 'unset' || offset === null || offset === undefined) return undefined;
    return { type: 'offset', keyword, offset };
  }
  return undefined;
}

function v2AttachClipRefBox(shape, refBox) {
  if (typeof refBox === 'string' && refBox.length > 0) {
    try {
      Object.defineProperty(shape, 'refBox', {
        value: refBox,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch (_clipRefBoxError) { /* frozen record */ }
  }
  return shape;
}

export function clipPathFromV2Row(row, refBox) {
  try {
    if (!row || typeof row !== 'object') return undefined;
    const kind = V2_CLIP_KIND_NAME.get(row.kind >>> 0);
    if (kind === 'polygon') {
      if (!Array.isArray(row.points) || row.points.length < 3) return undefined;
      const rawPoints = row.points;
      const points = [];
      for (let i = 0; i < rawPoints.length; i += 1) {
        const point = rawPoints[i];
        if (!point || typeof point !== 'object') return undefined;
        const x = v2ClipLengthToken(point.x);
        const y = v2ClipLengthToken(point.y);
        if (!x || !y) return undefined;
        points.push({ x, y });
      }
      const fillRuleCode = row.fillRule >>> 0;
      const fillRule = fillRuleCode === SIDE_V2_FILL_RULE.evenodd ? 'evenodd' : 'nonzero';
      return v2AttachClipRefBox({ type: 'polygon', fillRule, points }, refBox);
    }
    if (kind === 'inset') {
      const top = v2ClipLengthToken(row.insetTop);
      const right = v2ClipLengthToken(row.insetRight);
      const bottom = v2ClipLengthToken(row.insetBottom);
      const left = v2ClipLengthToken(row.insetLeft);
      if (!top || !right || !bottom || !left) return undefined;
      let round = null;
      const horizontalRaw = Array.isArray(row.roundHorizontal) ? row.roundHorizontal : null;
      const verticalRaw = Array.isArray(row.roundVertical) ? row.roundVertical : null;
      const horizontalLen = horizontalRaw === null ? 0 : horizontalRaw.length;
      const verticalLen = verticalRaw === null ? 0 : verticalRaw.length;
      if (horizontalLen !== 0 && horizontalLen !== 4) return undefined;
      if (verticalLen !== 0 && verticalLen !== 4) return undefined;
      if (horizontalLen === 4) {
        const horizontal = new Array(4);
        for (let i = 0; i < 4; i += 1) {
          if (!(i in horizontalRaw)) continue;
          const token = v2ClipLengthToken(horizontalRaw[i]);
          if (!token) return undefined;
          horizontal[i] = token;
        }
        let vertical = null;
        if (verticalLen === 4) {
          vertical = new Array(4);
          for (let i = 0; i < 4; i += 1) {
            if (!(i in verticalRaw)) continue;
            const token = v2ClipLengthToken(verticalRaw[i]);
            if (!token) return undefined;
            vertical[i] = token;
          }
        }
        round = { horizontal, vertical };
      }
      return v2AttachClipRefBox({ type: 'inset', top, right, bottom, left, round }, refBox);
    }
    if (kind === 'circle' || kind === 'ellipse') {
      const positionX = v2ClipPositionToken(row.positionX);
      const positionY = v2ClipPositionToken(row.positionY);
      if (!positionX || !positionY) return undefined;
      if (kind === 'circle') {
        const radius = v2ClipRadiusToken(row.radius);
        if (!radius) return undefined;
        return v2AttachClipRefBox({ type: 'circle', radius, position: { x: positionX, y: positionY } }, refBox);
      }
      const radiusX = v2ClipRadiusToken(row.radiusX);
      const radiusY = v2ClipRadiusToken(row.radiusY);
      if (!radiusX || !radiusY) return undefined;
      return v2AttachClipRefBox({ type: 'ellipse', radiusX, radiusY, position: { x: positionX, y: positionY } }, refBox);
    }
    return undefined;
  } catch (_clipDecodeError) {
    return undefined;
  }
}

export function v2ClipResolvedEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' || typeof b === 'number') {
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-6;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!v2ClipResolvedEqual(a[i], b[i])) return false;
    }
    return true;
  }
  let countA = 0;
  for (const key in a) {
    if (Object.prototype.hasOwnProperty.call(a, key)) countA += 1;
  }
  let countB = 0;
  for (const key in b) {
    if (Object.prototype.hasOwnProperty.call(b, key)) countB += 1;
  }
  if (countA !== countB) return false;
  for (const key in a) {
    if (!Object.prototype.hasOwnProperty.call(a, key)) continue;
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!v2ClipResolvedEqual(a[key], b[key])) return false;
  }
  return true;
}

// Shared frozen compare box: v2ClipPathsAgree runs on the hot normalization
// path and the value-core resolver only reads these fixed fields.
const V2_CLIP_COMPARE_BOX = Object.freeze({
  width: 200,
  height: 100,
  viewport: Object.freeze({ width: 200, height: 100 }),
  parentFontSize: 16,
  rootFontSize: 16,
});

export function v2ClipPathsAgree(v2Shape, otherShape) {
  if (v2Shape === null || v2Shape === undefined) return otherShape === null || otherShape === undefined;
  if (otherShape === null || otherShape === undefined) return false;
  try {
    if (JSON.stringify(v2Shape) === JSON.stringify(otherShape)) return true;
  } catch (_clipJsonError) {
    // Fall through to geometric comparison.
  }
  try {
    const a = resolveClipPathViaValueCore(v2Shape, V2_CLIP_COMPARE_BOX);
    const b = resolveClipPathViaValueCore(otherShape, V2_CLIP_COMPARE_BOX);
    if (!a || !b) return false;
    return v2ClipResolvedEqual(a, b);
  } catch (clipCompareError) {
    if (clipCompareError instanceof ValueCoreAdapterError) throw clipCompareError;
    return false;
  }
}

export function v2ShadowLayerSplit(row) {
  if (!row || typeof row !== 'object') return { box: [], text: [] };
  const layers = Array.isArray(row.layers) ? row.layers : [];
  const target = row.target >>> 0;
  if (target === SIDE_V2_SHADOW_TARGET.box) return { box: layers, text: [] };
  if (target === SIDE_V2_SHADOW_TARGET.text) return { box: [], text: layers };
  if (target === SIDE_V2_SHADOW_TARGET.combined) {
    const boxCount = Math.max(0, row.boxLayers >>> 0);
    const textCount = Math.max(0, row.textLayers >>> 0);
    return { box: layers.slice(0, boxCount), text: layers.slice(boxCount, boxCount + textCount) };
  }
  return { box: [], text: [] };
}

export function v2FilterChainFromRow(row, tables) {
  if (!row || !Array.isArray(row.steps)) return null;
  const chain = [];
  const steps = row.steps;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== 'object') return null;
    const type = V2_FILTER_TYPE_NAME.get(step.kind >>> 0);
    if (type === undefined) return null;
    if (type === 'url') {
      const url = v2InternerValue(tables, 'resources', step.resourceId >>> 0);
      if (typeof url !== 'string' || url === '') return null;
      chain.push({ type: 'url', url });
      continue;
    }
    if (type === 'drop-shadow') {
      const color = v2ColorObjectFromRow(step.color);
      if (!color) return null;
      chain.push({
        type: 'drop-shadow',
        offsetX: finiteOr(Number(step.offsetX), 0),
        offsetY: finiteOr(Number(step.offsetY), 0),
        blur: Math.max(0, finiteOr(Number(step.blur), 0)),
        color,
      });
      continue;
    }
    chain.push({ type, value: finiteOr(Number(step.value), 0) });
  }
  return chain;
}

export function v2FontVariantKeywords(mask) {
  const bits = mask >>> 0;
  if (bits === 0) return [];
  const out = [];
  for (let i = 0; i < V2_FONT_VARIANT_KEYWORDS.length; i += 1) {
    const entry = V2_FONT_VARIANT_KEYWORDS[i];
    if ((bits & entry[0]) !== 0) out.push(entry[1]);
  }
  return out;
}

function v2FontVariantNumericValue(mask) {
  const bits = mask >>> 0;
  if (bits === 0) return null;
  const keywords = [];
  for (let i = 0; i < V2_FONT_VARIANT_KEYWORDS.length; i += 1) {
    const entry = V2_FONT_VARIANT_KEYWORDS[i];
    if ((bits & entry[0]) === 0) continue;
    const keyword = entry[1];
    if (typeof keyword !== 'string') continue;
    const trimmed = keyword.trim();
    if (trimmed !== '') keywords.push(trimmed);
  }
  if (keywords.length === 0) return null;
  if (keywords.length === 1 && keywords[0] === 'normal') return null;
  return keywords;
}

export function v2GradientStopOffset(offset) {
  if (!offset || typeof offset !== 'object') return { position: null };
  const unit = offset.unit >>> 0;
  if (unit === SIDE_V2_UNIT.unset) return { position: null };
  const value = Number(offset.value);
  if (!Number.isFinite(value)) return { invalid: true };
  if (unit === SIDE_V2_UNIT.percent) return { position: value / 100 };
  const unitName = V2_LENGTH_UNIT_NAME.get(unit);
  if (unitName === undefined || unitName === '%') return { invalid: true };
  return { position: null, length: { value, unit: unitName } };
}

export function v2GradientAngleDegrees(angle) {
  if (!angle || typeof angle !== 'object') return null;
  const unit = angle.unit >>> 0;
  if (unit === 0) return null;
  const value = Number(angle.value);
  if (!Number.isFinite(value)) return undefined;
  if (unit === SIDE_V2_ANGLE_UNIT.deg) return value;
  if (unit === SIDE_V2_ANGLE_UNIT.rad) return (value * 180) / Math.PI;
  if (unit === SIDE_V2_ANGLE_UNIT.grad) return value * 0.9;
  if (unit === SIDE_V2_ANGLE_UNIT.turn) return value * 360;
  return undefined;
}

function v2RadialLengthText(length, fallback) {
  if (v2LengthIsUnset(length)) return fallback;
  const unit = length.unit >>> 0;
  const unitName = V2_LENGTH_UNIT_NAME.get(unit);
  if (unitName === undefined) return undefined;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return undefined;
  return `${value}${unitName}`;
}

export function v2RadialDescriptorFromRow(row) {
  const center = row.center && typeof row.center === 'object' ? row.center : null;
  if (!center) return undefined;
  const cx = v2RadialLengthText(center.x, '50%');
  const cy = v2RadialLengthText(center.y, '50%');
  if (cx === undefined || cy === undefined) return undefined;
  const shapeCode = row.shape >>> 0;
  const shapeWord = shapeCode === SIDE_V2_GRADIENT_SHAPE.unset
    ? ''
    : shapeCode === SIDE_V2_GRADIENT_SHAPE.circle
      ? 'circle'
      : shapeCode === SIDE_V2_GRADIENT_SHAPE.ellipse
        ? 'ellipse'
        : undefined;
  if (shapeWord === undefined) return undefined;
  const sizeCode = row.sizeKind >>> 0;
  let sizeText = '';
  if (sizeCode === SIDE_V2_GRADIENT_SIZE.unset || sizeCode === SIDE_V2_GRADIENT_SIZE.farthestCorner) {
    sizeText = '';
  } else if (sizeCode === SIDE_V2_GRADIENT_SIZE.closestSide) {
    sizeText = 'closest-side';
  } else if (sizeCode === SIDE_V2_GRADIENT_SIZE.farthestSide) {
    sizeText = 'farthest-side';
  } else if (sizeCode === SIDE_V2_GRADIENT_SIZE.closestCorner) {
    sizeText = 'closest-corner';
  } else if (sizeCode === SIDE_V2_GRADIENT_SIZE.explicit) {
    const sx = v2RadialLengthText(row.sizeX, undefined);
    const sy = v2LengthIsUnset(row.sizeY) ? '' : v2RadialLengthText(row.sizeY, undefined);
    if (sx === undefined || sy === undefined) return undefined;
    sizeText = sy ? `${sx} ${sy}` : sx;
  } else {
    return undefined;
  }
  let head = shapeWord;
  if (sizeText !== '') head = head === '' ? sizeText : `${head} ${sizeText}`;
  if (head === '' && cx === '50%' && cy === '50%') return null;
  return head ? `${head} at ${cx} ${cy}` : `at ${cx} ${cy}`;
}

export function v2LengthIsPercent(length, expected) {
  return Boolean(length) && (length.unit >>> 0) === SIDE_V2_UNIT.percent && Number(length.value) === expected;
}

export function v2LengthIsUnset(length) {
  return !length || (length.unit >>> 0) === SIDE_V2_UNIT.unset;
}

export function v2RadialGradientIsDefault(row) {
  const center = row.center && typeof row.center === 'object' ? row.center : null;
  const sizeX = row.sizeX && typeof row.sizeX === 'object' ? row.sizeX : null;
  const sizeY = row.sizeY && typeof row.sizeY === 'object' ? row.sizeY : null;
  if (!center || !v2LengthIsPercent(center.x, 50) || !v2LengthIsPercent(center.y, 50)) return false;
  if ((row.shape >>> 0) !== SIDE_V2_GRADIENT_SHAPE.ellipse) return false;
  if ((row.sizeKind >>> 0) !== SIDE_V2_GRADIENT_SIZE.farthestCorner) return false;
  if (!v2LengthIsUnset(sizeX) || !v2LengthIsUnset(sizeY)) return false;
  return true;
}

export function gradientFromV2Row(row) {
  if (!row || typeof row !== 'object') return undefined;
  const kind = row.kind >>> 0;
  const repeating = kind === SIDE_V2_GRADIENT_KIND.repeatingLinear
    || kind === SIDE_V2_GRADIENT_KIND.repeatingRadial
    || kind === SIDE_V2_GRADIENT_KIND.repeatingConic;
  const baseKind = repeating ? kind - 3 : kind;
  if (baseKind !== SIDE_V2_GRADIENT_KIND.linear && baseKind !== SIDE_V2_GRADIENT_KIND.radial) return undefined;
  if (!Array.isArray(row.stops) || row.stops.length === 0) return undefined;
  const stops = [];
  for (const stop of row.stops) {
    if (!stop || typeof stop !== 'object') return undefined;
    const color = v2ColorObjectFromRow(stop.color);
    if (!color) return undefined;
    const parsedOffset = v2GradientStopOffset(stop.offset);
    if (parsedOffset.invalid) return undefined;
    stops.push({
      color,
      position: parsedOffset.position,
      ...(parsedOffset.length ? { length: parsedOffset.length } : {}),
    });
  }
  if (baseKind === SIDE_V2_GRADIENT_KIND.linear) {
    const angle = v2GradientAngleDegrees(row.angle);
    if (angle === undefined) return undefined;
    return repeating ? { type: 'linear', repeating: true, angle, stops } : { type: 'linear', angle, stops };
  }
  const descriptor = v2RadialGradientIsDefault(row) ? null : v2RadialDescriptorFromRow(row);
  if (descriptor === undefined) return undefined;
  return repeating
    ? { type: 'radial', repeating: true, descriptor, stops }
    : { type: 'radial', descriptor, stops };
}

function v2BackgroundLayersRowStructurallyValid(row, tables) {
  if (!row || !Array.isArray(row.layers)) return false;
  for (const layer of row.layers) {
    if (!layer || typeof layer !== 'object') return false;
    const kind = layer.kind >>> 0;
    if (kind === SIDE_V2_BG_LAYER_KIND.gradient) {
      const gradientId = layer.gradientRef >>> 0;
      if (!gradientId || !tables || !Array.isArray(tables.gradients) || gradientId > tables.gradients.length) return false;
    } else if (kind === SIDE_V2_BG_LAYER_KIND.image) {
      const imageId = layer.imageRef >>> 0;
      if (!imageId || !tables || !Array.isArray(tables.images) || imageId > tables.images.length) return false;
    } else if (kind !== SIDE_V2_BG_LAYER_KIND.color && kind !== SIDE_V2_BG_LAYER_KIND.text) {
      return false;
    }
  }
  return true;
}

export function legacyBackgroundLayersFromV2Row(row, tables) {
  if (!row || !Array.isArray(row.layers)) return undefined;
  if (row.layers.length === 0) return null;
  const out = [];
  for (const layer of row.layers) {
    if (!layer || typeof layer !== 'object') return undefined;
    const kind = layer.kind >>> 0;
    if (kind === SIDE_V2_BG_LAYER_KIND.gradient) {
      const gradientId = layer.gradientRef >>> 0;
      if (!gradientId || !tables || !Array.isArray(tables.gradients) || gradientId > tables.gradients.length) return undefined;
      const gradient = gradientFromV2Row(tables.gradients[gradientId - 1]);
      if (gradient === undefined) return undefined;
      out.push({ type: 'gradient', gradient });
      continue;
    }
    if (kind === SIDE_V2_BG_LAYER_KIND.image) {
      const imageId = layer.imageRef >>> 0;
      if (!imageId || !tables || !Array.isArray(tables.images) || imageId > tables.images.length) return undefined;
      const imageRow = tables.images[imageId - 1];
      const resourceId = imageRow && imageRow.resourceId !== undefined ? (imageRow.resourceId >>> 0) : 0;
      const url = v2InternerValue(tables, 'resources', resourceId);
      if (typeof url !== 'string' || url === '') return undefined;
      out.push({ type: 'url', url });
      continue;
    }
    return undefined;
  }
  return out;
}

export function v2EasingTimingString(entry) {
  const kind = entry.easingKind >>> 0;
  if (kind === SIDE_V2_EASING_KIND.keyword) {
    const token = V2_EASING_KEYWORD_TOKEN.get(entry.easingKeyword >>> 0);
    return token !== undefined ? token : null;
  }
  if (kind === SIDE_V2_EASING_KIND.cubicBezier) {
    const x1 = Number(entry.bezierX1);
    const y1 = Number(entry.bezierY1);
    const x2 = Number(entry.bezierX2);
    const y2 = Number(entry.bezierY2);
    if (!(Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2))) return null;
    return `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`;
  }
  if (kind === SIDE_V2_EASING_KIND.steps) {
    const count = Number(entry.stepsCount);
    const position = V2_STEPS_POSITION_TOKEN.get(entry.stepsPosition >>> 0);
    if (!Number.isInteger(count) || count < 1 || position === undefined) return null;
    return `steps(${count}, ${position})`;
  }
  return null;
}

export function v2AnimationStyleFromRow(row, tables) {
  if (!row || !Array.isArray(row.entries)) return null;
  const animations = [];
  const transitions = [];
  for (const entry of row.entries) {
    if (!entry || typeof entry !== 'object') return null;
    const timingFunction = v2EasingTimingString(entry);
    if (timingFunction === null) return null;
    const duration = Number(entry.duration);
    const delay = Number(entry.delay);
    if (!Number.isFinite(duration) || !Number.isFinite(delay)) return null;
    const entryKind = entry.entryKind >>> 0;
    if (entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.animation) {
      let name = null;
      const keyframesId = entry.keyframesRef >>> 0;
      if (keyframesId !== 0) {
        name = v2InternerValue(tables, 'keyframes', keyframesId);
        if (typeof name !== 'string') return null;
      }
      const direction = V2_ANIMATION_DIRECTION_NAME.get(entry.direction >>> 0);
      const fillMode = V2_FILL_MODE_NAME.get(entry.fillMode >>> 0);
      const playState = V2_PLAY_STATE_NAME.get(entry.playState >>> 0);
      if (!direction || !fillMode || !playState) return null;
      const iterationKind = entry.iterationKind >>> 0;
      let iterationCount;
      if (iterationKind === SIDE_V2_ITERATION_KIND.infinite) iterationCount = 'infinite';
      else if (iterationKind === SIDE_V2_ITERATION_KIND.finite) {
        iterationCount = Number(entry.iterationCount);
        if (!Number.isFinite(iterationCount) || !(iterationCount > 0)) return null;
      } else return null;
      animations.push({ name, duration, delay, timingFunction, iterationCount, direction, fillMode, playState });
    } else if (entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.transition) {
      let property = 'all';
      const propertyId = entry.propertyId >>> 0;
      if (propertyId !== 0) {
        property = v2InternerValue(tables, 'properties', propertyId);
        if (typeof property !== 'string') return null;
      }
      transitions.push({ property, duration, delay, timingFunction });
    } else return null;
  }
  if (animations.length === 0 && transitions.length === 0) return null;
  return { animations, transitions };
}

export const V2_DISPLAY_KEYWORD_SET = new Set(V2_DISPLAY_NAME.values());

export function v2NumberClose(a, b) {
  return typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b)
    && (a === b || Math.abs(a - b) <= 1e-6);
}

export function v2TransformCanonical(record) {
  if (!record) return null;
  let matrix = null;
  let pctW = [0, 0];
  let pctH = [0, 0];
  if (Array.isArray(record) || ArrayBuffer.isView(record)) {
    if (record.length !== 6) return null;
    matrix = Array.from(record, (v) => Number(v));
  } else if (typeof record === 'object') {
    if (!Array.isArray(record.matrix) || record.matrix.length !== 6) return null;
    matrix = record.matrix.map((v) => Number(v));
    if (Array.isArray(record.pctW)) pctW = [Number(record.pctW[0] || 0), Number(record.pctW[1] || 0)];
    if (Array.isArray(record.pctH)) pctH = [Number(record.pctH[0] || 0), Number(record.pctH[1] || 0)];
  } else return null;
  if (!matrix.every(Number.isFinite) || !pctW.every(Number.isFinite) || !pctH.every(Number.isFinite)) return null;
  return { matrix, pctW, pctH };
}

export function v2TransformIsIdentity(record) {
  const c = v2TransformCanonical(record);
  if (!c) return false;
  const identity = [1, 0, 0, 1, 0, 0];
  for (let i = 0; i < 6; i += 1) {
    if (!v2NumberClose(c.matrix[i], identity[i])) return false;
  }
  return v2NumberClose(c.pctW[0], 0) && v2NumberClose(c.pctW[1], 0)
    && v2NumberClose(c.pctH[0], 0) && v2NumberClose(c.pctH[1], 0);
}

export function v2Rev1TransformPctFlagsFromRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const matrix = row.matrix;
  if (!Array.isArray(matrix) || matrix.length !== 6) return null;
  for (let i = 0; i < 6; i += 1) {
    if (!Number.isFinite(Number(matrix[i]))) return null;
  }
  const tx = finiteOr(Number(row.translatePercentX), 0);
  const ty = finiteOr(Number(row.translatePercentY), 0);
  const cx = finiteOr(Number(row.translatePercentCrossX), 0);
  const cy = finiteOr(Number(row.translatePercentCrossY), 0);
  let flags = 0;
  if (tx !== 0 || cx !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateX;
  if (ty !== 0 || cy !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateY;
  return flags & STYLE_V2_REV1_TRANSFORM_PCT.mask;
}

/**
 * Extracts the first family from a CSS `font-family` value (`"Times New Roman", serif` -> `Times New Roman`).
 * Single-name helper kept compatible; use `parseFontFamilyList` for the complete chain.
 */
export function parseFontFamilyName(value) {
  const names = parseFontFamilyList(value);
  return names && names.length > 0 ? names[0] : null;
}

function parseFontFamilyListLenient(text) {
  const names = [];
  let out = '';
  let quote = null;
  let tokenQuoted = false;
  const push = () => {
    const name = tokenQuoted ? out.trim() : out.replace(/\s+/g, ' ').trim();
    if (name.length > 0) names.push(name);
    out = '';
    tokenQuoted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenQuoted = true;
      continue;
    }
    if (ch === ',') {
      push();
      continue;
    }
    out += ch;
  }
  push();
  return names.length > 0 ? names : null;
}

const FONT_FAMILY_LIST_CACHE_MAX = 2048;
// Bounded FIFO memo: CSS string -> { names, css } | null. `names` is internal
// only and never handed out: every caller receives a fresh `names.slice()`.
const FONT_FAMILY_LIST_CACHE = new Map();

function fontFamilyListEntry(value) {
  if (typeof value !== 'string') return null;
  let entry = FONT_FAMILY_LIST_CACHE.get(value);
  if (entry !== undefined) return entry;
  let names = null;
  const text = value.trim();
  if (text) {
    try {
      const parsed = parseCssFontFamilyList(text);
      if (Array.isArray(parsed) && parsed.length > 0) names = parsed.slice();
    } catch (_parseError) {
      // Fall through to the lenient scanner for malformed CSS values.
    }
    if (names === null) names = parseFontFamilyListLenient(text);
  }
  entry = names === null ? null : { names, css: formatFontFamilyList(names) };
  if (FONT_FAMILY_LIST_CACHE.size >= FONT_FAMILY_LIST_CACHE_MAX) {
    FONT_FAMILY_LIST_CACHE.delete(FONT_FAMILY_LIST_CACHE.keys().next().value);
  }
  FONT_FAMILY_LIST_CACHE.set(value, entry);
  return entry;
}

/**
 * Pure: parse a CSS `font-family` list into ordered family names, handling quoted names (commas and
 * escapes inside quotes are preserved) and collapsing unquoted whitespace. Delegates to the air-font-stack
 * CSS parser (CSS escapes such as `\26` decode) and falls back to the lenient scanner for malformed
 * values so previously accepted inputs keep parsing. Returns null for non-strings or empty lists.
 * Parsed lists are memoized in a bounded (2048) FIFO cache; every call returns a fresh array.
 */
export function parseFontFamilyList(value) {
  const entry = fontFamilyListEntry(value);
  return entry === null ? null : entry.names.slice();
}

function formatFontFamilyToken(name) {
  const value = String(name).trim();
  if (/^[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_\u00A0-\uFFFF-]*(?: [A-Za-z0-9_\u00A0-\uFFFF-]+)*$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Canonical CSS font-family list string from a list of names (or a raw CSS string).
const FONT_FAMILY_FORMAT_CACHE_MAX = 2048;
// Bounded FIFO memo keyed by content: arrays are encoded as length-prefixed
// string elements (non-strings are filtered out by the formatter anyway), so
// mutating an array changes its key. Values are immutable strings or null.
const FONT_FAMILY_FORMAT_CACHE = new Map();

function fontFamilyFormatKey(names) {
  if (typeof names === 'string') return `S${names}`;
  let key = 'A';
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (typeof name !== 'string') continue;
    key += `${name.length}:${name}`;
  }
  return key;
}

function formatFontFamilyListUncached(names) {
  if (Array.isArray(names)) {
    const list = names
      .filter((name) => typeof name === 'string' && name.trim() !== '')
      .map((name) => formatFontFamilyToken(name));
    return list.length > 0 ? list.join(', ') : null;
  }
  const parsed = parseFontFamilyList(names);
  if (!parsed || parsed.length === 0) return null;
  return parsed.map(formatFontFamilyToken).join(', ');
}

export function formatFontFamilyList(names) {
  if (!Array.isArray(names) && typeof names !== 'string') return formatFontFamilyListUncached(names);
  const key = fontFamilyFormatKey(names);
  const cached = FONT_FAMILY_FORMAT_CACHE.get(key);
  if (cached !== undefined) return cached;
  const formatted = formatFontFamilyListUncached(names);
  if (FONT_FAMILY_FORMAT_CACHE.size >= FONT_FAMILY_FORMAT_CACHE_MAX) {
    FONT_FAMILY_FORMAT_CACHE.delete(FONT_FAMILY_FORMAT_CACHE.keys().next().value);
  }
  FONT_FAMILY_FORMAT_CACHE.set(key, formatted);
  return formatted;
}

export function backdropBlurFromFilterChain(chain) {
  if (!Array.isArray(chain)) return 0;
  let sumSquares = 0;
  for (const fn of chain) {
    if (!fn || typeof fn !== 'object') continue;
    const type = fn.type !== undefined ? fn.type : fn.name;
    if (typeof type !== 'string' || type.trim().toLowerCase() !== 'blur') continue;
    const raw = fn.value !== undefined ? fn.value : (fn.radius !== undefined ? fn.radius : fn.px);
    const radius = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
    sumSquares += radius * radius;
  }
  return sumSquares > 0 ? Math.sqrt(sumSquares) : 0;
}

export function meaningfulFontVariantNumeric(value) {
  if (!Array.isArray(value)) return null;
  const keywords = [];
  for (const keyword of value) {
    if (typeof keyword !== 'string') continue;
    const trimmed = keyword.trim();
    if (trimmed !== '') keywords.push(trimmed);
  }
  if (keywords.length === 0) return null;
  if (keywords.length === 1 && keywords[0] === 'normal') return null;
  return keywords;
}

// ---------------------------------------------------------------------------
// M308 (W3.5 S1): v2-only normalization (no v1 80-word record)
// ---------------------------------------------------------------------------

/**
 * Typed fail-closed error raised by the v2-only normalization path. `code` is
 * a stable machine-readable tag:
 *   INVALID_WORDS, INVALID_STYLE_RECORD_V2 (causeCode carries the
 *   StyleRecordV2DecodeError code), MISSING_SIDE_TABLES, INVALID_SIDE_TABLE_REF,
 *   INVALID_ENUM, UNSUPPORTED_DISPLAY, DISPLAY_OVERRIDE_MISMATCH, INVALID_KIND,
 *   NON_FINITE_F32, UNSUPPORTED_LENGTH_UNIT, INVALID_CLIP_ROW,
 *   INVALID_FILTER_ROW, INVALID_SHADOW_ROW, INVALID_TRANSFORM_ROW,
 *   INVALID_GRADIENT_ROW, INVALID_BACKGROUND_LAYERS_ROW, INVALID_IMAGES_ROW,
 *   INVALID_TEXT_EXTRAS_ROW, INVALID_ANIMATIONS_ROW, MISSING_INTERNER_VALUE.
 */
export class StyleRecordV2NormalizeError extends RangeError {
  constructor(code, message, details = {}) {
    super(`normalizeStyleV2: ${message}`);
    this.name = 'StyleRecordV2NormalizeError';
    this.code = code;
    this.field = details.field === undefined ? null : details.field;
    this.word = details.word === undefined ? null : details.word;
    this.value = details.value === undefined ? null : details.value;
    this.kind = details.kind === undefined ? null : details.kind;
    this.causeCode = details.causeCode === undefined ? null : details.causeCode;
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

/** True only for a 128-word StyleRecord v2 row (never an 80-word v1 record). */
export function isStyleRecordV2Row(value) {
  return value instanceof Uint32Array && value.length === STYLE_RECORD_V2_STRIDE_WORDS;
}

const NORMALIZE_DEFAULT_OBJECT_FIT = 'fill';
const NORMALIZE_DEFAULT_OBJECT_POSITION = '50% 50%';

const OVERFLOW_CODE_BY_NAME = Object.freeze({
  visible: OVERFLOW.VISIBLE,
  hidden: OVERFLOW.HIDDEN,
  scroll: OVERFLOW.SCROLL,
  auto: OVERFLOW.AUTO,
  clip: OVERFLOW.CLIP,
});

const DISPLAY_CODE_BY_KEYWORD = Object.freeze({
  none: DISPLAY.NONE,
  block: DISPLAY.BLOCK,
  inline: DISPLAY.INLINE,
  'inline-block': DISPLAY.INLINE_BLOCK,
  flex: DISPLAY.FLEX,
  'inline-flex': DISPLAY.INLINE_FLEX,
  grid: DISPLAY.GRID,
  'inline-grid': DISPLAY.INLINE_GRID,
  contents: DISPLAY.CONTENTS,
  table: DISPLAY.TABLE,
  'inline-table': DISPLAY.INLINE_TABLE,
  'table-row-group': DISPLAY.TABLE_ROW_GROUP,
  'table-header-group': DISPLAY.TABLE_HEADER_GROUP,
  'table-footer-group': DISPLAY.TABLE_FOOTER_GROUP,
  'table-row': DISPLAY.TABLE_ROW,
  'table-cell': DISPLAY.TABLE_CELL,
  'table-column-group': DISPLAY.TABLE_COLUMN_GROUP,
  'table-column': DISPLAY.TABLE_COLUMN,
  'table-caption': DISPLAY.TABLE_CAPTION,
});

const TEXT_TRANSFORM_NAMES = Object.freeze(['none', 'uppercase', 'lowercase', 'capitalize']);

const V2_SIDE_ROW_EMPTY = Object.freeze({ id: 0, row: null });

function v2SideRowRef(kind, word, id, tables) {
  if (!tables || typeof tables !== 'object') {
    throw new StyleRecordV2NormalizeError(
      'MISSING_SIDE_TABLES',
      `side-table ref ${kind} (word ${word}) = ${id} requires side tables`,
      { kind, word, value: id },
    );
  }
  const table = tables[kind];
  if (!Array.isArray(table)) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SIDE_TABLE_REF',
      `side table ${kind} is missing or not an array (word ${word} = ${id})`,
      { kind, word, value: id },
    );
  }
  if (id > table.length) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SIDE_TABLE_REF',
      `${kind} ref ${id} exceeds table length ${table.length} (word ${word})`,
      { kind, word, value: id },
    );
  }
  const row = table[id - 1];
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SIDE_TABLE_REF',
      `${kind} row ${id} is not an object (word ${word})`,
      { kind, word, value: id },
    );
  }
  return row;
}

// Validates every non-zero side-table ref in place (same typed errors, same
// SIDE_TABLE_KIND order as v2SideRowOf) without allocating { id, row } tuples,
// so a cache hit never builds the per-call row wrappers only to discard them.
function v2ValidateSideRows(words, tables) {
  for (let i = 0; i < SIDE_TABLE_KIND.length; i += 1) {
    const kind = SIDE_TABLE_KIND[i];
    const word = SIDE_TABLE_REF_WORD[kind];
    const id = words[word] >>> 0;
    if (id !== 0) v2SideRowRef(kind, word, id, tables);
  }
}

function v2SideRowOf(words, tables, kind) {
  const word = SIDE_TABLE_REF_WORD[kind];
  const id = words[word] >>> 0;
  if (id === 0) return V2_SIDE_ROW_EMPTY;
  return { id, row: v2SideRowRef(kind, word, id, tables) };
}

function v2ValidateShadowLayer(layer, index, kind) {
  if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SHADOW_ROW',
      `${kind} layer ${index} must be an object`,
      { kind, field: 'shadows', value: index },
    );
  }
  const offsetX = Number(layer.offsetX);
  const offsetY = Number(layer.offsetY);
  const blur = Number(layer.blur);
  const spread = layer.spread === undefined ? 0 : Number(layer.spread);
  if (!(Number.isFinite(offsetX) && Number.isFinite(offsetY) && Number.isFinite(blur) && Number.isFinite(spread))) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SHADOW_ROW',
      `${kind} layer ${index} has non-finite geometry`,
      { kind, field: 'shadows', value: index },
    );
  }
  if (!v2Color4Valid(layer.color)) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SHADOW_ROW',
      `${kind} layer ${index} has an invalid color`,
      { kind, field: 'shadows', value: index },
    );
  }
  if (layer.inset !== undefined && typeof layer.inset !== 'boolean') {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SHADOW_ROW',
      `${kind} layer ${index} carries a non-boolean inset`,
      { kind, field: 'shadows', value: index },
    );
  }
  return layer;
}

function v2TextShadowLayersStrict(layers) {
  if (!Array.isArray(layers)) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SHADOW_ROW',
      'textShadow layers must be an array',
      { kind: 'shadows', field: 'textShadowRef' },
    );
  }
  const out = [];
  for (let i = 0; i < layers.length; i += 1) {
    const layer = v2ValidateShadowLayer(layers[i], i, 'textShadow');
    const color = normalizeColor4(layer.color, null) || [0, 0, 0, 1];
    if (!(color[3] > 0)) continue;
    out.push({
      x: Number(layer.offsetX),
      y: Number(layer.offsetY),
      blur: Math.max(0, Number(layer.blur)),
      color,
    });
  }
  return out;
}

function v2ShadowRowSplitStrict(row) {
  const target = row.target >>> 0;
  if (!Array.isArray(row.layers)) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SHADOW_ROW',
      'shadows row layers must be an array',
      { kind: 'shadows', field: 'shadows' },
    );
  }
  if (target === SIDE_V2_SHADOW_TARGET.box) {
    return { box: row.layers, text: [] };
  }
  if (target === SIDE_V2_SHADOW_TARGET.text) {
    return { box: [], text: row.layers };
  }
  if (target !== SIDE_V2_SHADOW_TARGET.combined) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SHADOW_ROW',
      `shadows row target ${target} is invalid`,
      { kind: 'shadows', field: 'shadows', value: target },
    );
  }
  const boxCount = row.boxLayers === undefined ? 0 : row.boxLayers;
  const textCount = row.textLayers === undefined ? 0 : row.textLayers;
  if (!Number.isInteger(boxCount) || boxCount < 0 || !Number.isInteger(textCount) || textCount < 0
    || boxCount + textCount > row.layers.length) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_SHADOW_ROW',
      `shadows row combined counts (${String(row.boxLayers)}+${String(row.textLayers)}) exceed ${row.layers.length} layers`,
      { kind: 'shadows', field: 'shadows' },
    );
  }
  return {
    box: row.layers.slice(0, boxCount),
    text: row.layers.slice(boxCount, boxCount + textCount),
  };
}

/**
 * Map the decoded rev2/rev3 extras payload (words 126/127) onto normalized
 * style fields. `colors` supplies the row's paint words (`bgColor`, `color`,
 * `radius`) so `selectionStyle` and `radiusRaw` mirror the record. A
 * zero-extras rev2/rev3 row yields the same defaults as rev1 (`mixBlendMode:
 * 'normal'`, `isolation: 'auto'`, rest null / false / 0). Rev3 word 126
 * bit 20 (M441) decodes to `backgroundClipText` (false for rev0/rev1/rev2).
 */
export function v2Rev2ExtrasStyleFields(decoded, tables, colors) {
  const fields = {
    mixBlendMode: decoded && decoded.mixBlendModeKeyword !== null && decoded.mixBlendModeKeyword !== undefined
      ? decoded.mixBlendModeKeyword
      : 'normal',
    isolation: decoded && decoded.isolationKeyword !== null && decoded.isolationKeyword !== undefined
      ? decoded.isolationKeyword
      : 'auto',
    textDecoration: null,
    selectionStyle: null,
    textGradient: null,
    radiusRaw: null,
    radiusPercent: 0,
    outlineStyle: null,
    outlineWidthPresent: false,
    backgroundClipText: false,
  };
  if (!decoded
    || (decoded.schemaRev !== STYLE_RECORD_V2_SCHEMA_REV_V2
      && decoded.schemaRev !== STYLE_RECORD_V2_SCHEMA_REV_V3)) return fields;
  const deco = decoded.textDecoration;
  if (deco && deco.bits !== 0) {
    const lines = [];
    if (deco.underline) lines.push('underline');
    if (deco.lineThrough) lines.push('line-through');
    fields.textDecoration = { lines, style: 'solid', color: null, thickness: null, offset: null };
  }
  if (decoded.selectionStyle) {
    const bg = colors && Array.isArray(colors.bgColor) ? colors.bgColor.slice() : [0, 0, 0, 0];
    const fg = colors && Array.isArray(colors.color) ? colors.color.slice() : [0, 0, 0, 1];
    fields.selectionStyle = { backgroundColor: bg, color: fg };
  }
  if (decoded.textGradientRef !== 0 && tables && Array.isArray(tables.gradients)) {
    const row = tables.gradients[decoded.textGradientRef - 1];
    const raw = row ? gradientFromV2Row(row) : undefined;
    if (raw !== undefined && raw !== null) {
      fields.textGradient = {
        ...raw,
        stops: raw.stops.map((stop) => ({
          ...stop,
          color: [stop.color.r, stop.color.g, stop.color.b, stop.color.a],
        })),
      };
    }
  }
  fields.radiusPercent = decoded.radiusPercent >>> 0;
  if (fields.radiusPercent !== 0) {
    const radius = colors && Array.isArray(colors.radius) ? colors.radius : [0, 0, 0, 0];
    fields.radiusRaw = `${radius[0]}px ${radius[1]}px ${radius[2]}px ${radius[3]}px`;
  }
  fields.outlineStyle = decoded.outlineStyleKeyword === undefined ? null : decoded.outlineStyleKeyword;
  fields.outlineWidthPresent = decoded.outlineWidthPresent === true;
  fields.backgroundClipText = decoded.backgroundClipText === true;
  return fields;
}

const NORMALIZE_STYLE_V2_CONTENT_CACHE_MAX = 1024;
// Bounded FIFO memo for rows whose normalization reads NO side-table content:
// keyed by an FNV-1a hash of the 128 words, one entry per hash, verified by a
// full word-snapshot compare. Entries never hold row or table references.
const NORMALIZE_STYLE_V2_CONTENT_CACHE = new Map();
// Reference hint for callers that reuse the same words array (M873 style-row
// reuse): words instance -> numeric cache key. Holds only a number, so FIFO
// eviction still bounds memory. A hit is accepted only when the key still
// resolves in the bounded cache AND the full 128-word snapshot matches; any
// in-place edit of words misses and falls back to hashing the live words.
const V2_CONTENT_REF_CACHE = new WeakMap();

// Callers replace top-level fields on the normalized style (clip geometry,
// host extras, animation overrides), so a cached template is only ever handed
// out as a fresh top-level object with freshly copied small arrays; deeper
// containers and the v2 meta object are shared read-only. The literal copy
// keeps the exact template key order and property shape without the spread
// enumerate path.
function cloneNormalizedV2Style(t) {
  const fontFamilyList = t.fontFamilyList;
  const fontVariantNumeric = t.fontVariantNumeric;
  const copy = {
    bgColor: [t.bgColor[0], t.bgColor[1], t.bgColor[2], t.bgColor[3]],
    color: [t.color[0], t.color[1], t.color[2], t.color[3]],
    borderColor: [t.borderColor[0], t.borderColor[1], t.borderColor[2], t.borderColor[3]],
    borderWidths: [t.borderWidths[0], t.borderWidths[1], t.borderWidths[2], t.borderWidths[3]],
    borderWidth: t.borderWidth,
    borderStyle: t.borderStyle,
    radius: [t.radius[0], t.radius[1], t.radius[2], t.radius[3]],
    radiusRaw: t.radiusRaw,
    opacity: t.opacity,
    mixBlendMode: t.mixBlendMode,
    isolation: t.isolation,
    zIndex: t.zIndex,
    display: t.display,
    visibility: t.visibility,
    visibilityExplicit: t.visibilityExplicit,
    overflowX: t.overflowX,
    overflowY: t.overflowY,
    transform: t.transform,
    transformRef: t.transformRef,
    shadowRef: t.shadowRef,
    textShadowRef: t.textShadowRef.slice(),
    gradRef: t.gradRef,
    backgroundLayers: t.backgroundLayers,
    textGradient: t.textGradient,
    bgImageResId: t.bgImageResId,
    objectFit: t.objectFit,
    objectPosition: t.objectPosition,
    backdropBlur: t.backdropBlur,
    flags: t.flags,
    fontSize: t.fontSize,
    letterSpacing: t.letterSpacing,
    fontFamilyStrId: t.fontFamilyStrId,
    lineHeight: t.lineHeight,
    fontWeight: t.fontWeight,
    fontStyle: t.fontStyle,
    fontFamily: t.fontFamily,
    fontFamilyList: Array.isArray(fontFamilyList) ? fontFamilyList.slice() : fontFamilyList,
    fontFamilyCss: t.fontFamilyCss,
    clipPath: t.clipPath,
    resolvedClipPath: t.resolvedClipPath,
    clipBox: t.clipBox,
    filter: t.filter.slice(),
    backdropFilter: t.backdropFilter.slice(),
    fontVariantNumeric: Array.isArray(fontVariantNumeric) ? fontVariantNumeric.slice() : fontVariantNumeric,
    animation: t.animation,
    transition: t.transition,
    backgroundClip: t.backgroundClip,
    textFillColor: t.textFillColor,
    textStroke: t.textStroke,
    textOverflow: t.textOverflow,
    textDecoration: t.textDecoration,
    selectionStyle: t.selectionStyle,
    transformOrigin: t.transformOrigin,
    paddingWidths: [t.paddingWidths[0], t.paddingWidths[1], t.paddingWidths[2], t.paddingWidths[3]],
    whiteSpace: t.whiteSpace,
    wordBreak: t.wordBreak,
    overflowWrap: t.overflowWrap,
    textAlign: t.textAlign,
    textTransform: t.textTransform,
  };
  if (t.radiusPercent !== undefined) copy.radiusPercent = t.radiusPercent;
  if (t.outlineStyle !== undefined) copy.outlineStyle = t.outlineStyle;
  if (t.outlineWidthPresent !== undefined) copy.outlineWidthPresent = t.outlineWidthPresent;
  const meta = styleV2MetaOf(t);
  if (meta) {
    STYLE_V2_META_CLONE_DESC.value = meta;
    Object.defineProperty(copy, STYLE_V2_META_CLONE_PROP, STYLE_V2_META_CLONE_DESC);
  }
  return copy;
}

function v2WordsSnapshotEqual(words, snapshot) {
  for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i += 8) {
    if (words[i] !== snapshot[i]
      || words[i + 1] !== snapshot[i + 1]
      || words[i + 2] !== snapshot[i + 2]
      || words[i + 3] !== snapshot[i + 3]
      || words[i + 4] !== snapshot[i + 4]
      || words[i + 5] !== snapshot[i + 5]
      || words[i + 6] !== snapshot[i + 6]
      || words[i + 7] !== snapshot[i + 7]) return false;
  }
  return true;
}

const V2_SIDE_TABLE_REF_WORDS = Object.freeze(SIDE_TABLE_KIND.map((kind) => SIDE_TABLE_REF_WORD[kind]));
const V2_EMPTY_SIDE_ROWS = (() => {
  const out = {};
  for (let i = 0; i < SIDE_TABLE_KIND.length; i += 1) out[SIDE_TABLE_KIND[i]] = V2_SIDE_ROW_EMPTY;
  return Object.freeze(out);
})();

function v2HasSideTableRef(words) {
  for (let i = 0; i < V2_SIDE_TABLE_REF_WORDS.length; i += 1) {
    if ((words[V2_SIDE_TABLE_REF_WORDS[i]] >>> 0) !== 0) return true;
  }
  return false;
}

function v2WordsHash(words) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i += 1) {
    hash = Math.imul(hash ^ (words[i] >>> 0), 0x01000193);
  }
  return hash >>> 0;
}

function v2ContentCacheLookup(hash, words) {
  const entry = NORMALIZE_STYLE_V2_CONTENT_CACHE.get(hash);
  if (entry === undefined) return undefined;
  return v2WordsSnapshotEqual(words, entry.words) ? entry : undefined;
}

function v2ContentCacheStore(hash, words, style) {
  if (!NORMALIZE_STYLE_V2_CONTENT_CACHE.has(hash)
    && NORMALIZE_STYLE_V2_CONTENT_CACHE.size >= NORMALIZE_STYLE_V2_CONTENT_CACHE_MAX) {
    NORMALIZE_STYLE_V2_CONTENT_CACHE.delete(NORMALIZE_STYLE_V2_CONTENT_CACHE.keys().next().value);
  }
  NORMALIZE_STYLE_V2_CONTENT_CACHE.set(hash, {
    words: words.slice(),
    style: cloneNormalizedV2Style(style),
  });
  V2_CONTENT_REF_CACHE.set(words, hash);
}

const NORMALIZE_STYLE_V2_SIDEFORM_CACHE_MAX = 1024;
// Bounded FIFO memo for rows whose normalization reads side tables. The key
// is a numeric 53-bit hash of the 128 words, the clip refBox string and
// gradientRegistrySize (no per-lookup key string); a hit is only accepted
// after a full content compare against the stored snapshots (word snapshot,
// every referenced side-row snapshot, resolved pool/interner values, refBox
// and gradientRegistrySize). Entries hold copied snapshots; additionally, rows
// and table rows that were already deeply frozen plain data graphs at store
// time keep their object reference, so a lookup seeing the same frozen
// reference may skip the snapshot deep compare for that row (frozen content
// cannot change in place; anything else still goes through
// v2SideValueSnapshotEqual).
const NORMALIZE_STYLE_V2_SIDEFORM_CACHE = new Map();
const V2_SIDEFORM_REF_CACHE = new WeakMap();
const V2_SIDE_SNAPSHOT_UNSUPPORTED = Symbol('v2SideSnapshotUnsupported');

// Positive-only memo for deeply frozen plain data graphs: a frozen plain-only
// object/array tree has immutable content, so the same object reference later
// proves content equality without a snapshot deep compare. Descendants of a
// non-cyclic traversal are memoized too; a traversal that closed over a trail
// back-edge only records its root (where isDeeplyFrozenDataGraph re-verified
// the whole reachable graph) so partial-cycle nodes never poison the memo.
const DEEP_FROZEN_DATA_GRAPH = new WeakSet();

function isDeeplyFrozenDataGraphOnce(value, trail, state) {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (DEEP_FROZEN_DATA_GRAPH.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  if (!Array.isArray(value)) {
    if (ArrayBuffer.isView(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
  }
  if (trail.has(value)) {
    state.cyclic = true;
    return true;
  }
  trail.add(value);
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, keys[i]);
      if (desc === undefined || !('value' in desc)) return false;
      if (!isDeeplyFrozenDataGraphOnce(desc.value, trail, state)) return false;
    }
    if (!state.cyclic) DEEP_FROZEN_DATA_GRAPH.add(value);
    return true;
  } finally {
    trail.delete(value);
  }
}

function isDeeplyFrozenDataGraph(value) {
  if (value === null || typeof value !== 'object') return false;
  if (DEEP_FROZEN_DATA_GRAPH.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  if (!isDeeplyFrozenDataGraphOnce(value, new Set(), { cyclic: false })) return false;
  DEEP_FROZEN_DATA_GRAPH.add(value);
  return true;
}

// `stack` holds the ancestor chain indexed by depth (depth is capped at 32),
// so cycle detection needs no per-node Set add/delete churn.
function v2SideValueSnapshot(value, depth, stack) {
  if (depth > 32) return V2_SIDE_SNAPSHOT_UNSUPPORTED;
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'number' || t === 'string' || t === 'boolean') return value;
  if (t !== 'object') return V2_SIDE_SNAPSHOT_UNSUPPORTED;
  for (let i = 0; i < depth; i += 1) {
    if (stack[i] === value) return V2_SIDE_SNAPSHOT_UNSUPPORTED;
  }
  if (Array.isArray(value)) {
    stack[depth] = value;
    const length = value.length;
    const items = new Array(length);
    for (let i = 0; i < length; i += 1) {
      const item = v2SideValueSnapshot(value[i], depth + 1, stack);
      if (item === V2_SIDE_SNAPSHOT_UNSUPPORTED) return V2_SIDE_SNAPSHOT_UNSUPPORTED;
      items[i] = item;
    }
    return { kind: 0, tag: 'array', items };
  }
  if (ArrayBuffer.isView(value)) {
    if (typeof value.length !== 'number') return V2_SIDE_SNAPSHOT_UNSUPPORTED;
    const length = value.length;
    const items = new Array(length);
    for (let i = 0; i < length; i += 1) items[i] = value[i];
    return {
      kind: 1,
      tag: 'typed',
      ctor: value.constructor && typeof value.constructor.name === 'string' ? value.constructor.name : '',
      items,
    };
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return V2_SIDE_SNAPSHOT_UNSUPPORTED;
  stack[depth] = value;
  const keys = Object.keys(value);
  const length = keys.length;
  const values = new Array(length);
  for (let i = 0; i < length; i += 1) {
    const item = v2SideValueSnapshot(value[keys[i]], depth + 1, stack);
    if (item === V2_SIDE_SNAPSHOT_UNSUPPORTED) return V2_SIDE_SNAPSHOT_UNSUPPORTED;
    values[i] = item;
  }
  return { kind: 2, tag: 'object', keys, values };
}

const V2_SIDE_HAS_OWN = Object.prototype.hasOwnProperty;

function v2SideValueSnapshotEqual(value, snapshot) {
  if (snapshot === V2_SIDE_SNAPSHOT_UNSUPPORTED) return false;
  if (snapshot === null || typeof snapshot !== 'object') {
    return Object.is(value, snapshot);
  }
  const kind = snapshot.kind;
  if (kind === 2) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || ArrayBuffer.isView(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    const keys = snapshot.keys;
    const values = snapshot.values;
    const length = keys.length;
    let i = 0;
    for (const key in value) {
      if (key !== keys[i] || i >= length || !V2_SIDE_HAS_OWN.call(value, key)) {
        return v2SideValueSnapshotObjectEqualSlow(value, snapshot);
      }
      const item = values[i];
      const current = value[key];
      if (item !== null && typeof item === 'object') {
        if (!v2SideValueSnapshotEqual(current, item)) return false;
      } else if (!Object.is(current, item)) {
        return false;
      }
      i += 1;
    }
    return i === length;
  }
  if (kind === 0) {
    if (!Array.isArray(value)) return false;
    const items = snapshot.items;
    const length = items.length;
    if (value.length !== length) return false;
    for (let i = 0; i < length; i += 1) {
      const item = items[i];
      const current = value[i];
      if (item !== null && typeof item === 'object') {
        if (!v2SideValueSnapshotEqual(current, item)) return false;
      } else if (!Object.is(current, item)) {
        return false;
      }
    }
    return true;
  }
  if (kind === 1) {
    if (!ArrayBuffer.isView(value) || typeof value.length !== 'number') return false;
    const items = snapshot.items;
    const length = items.length;
    if (value.length !== length) return false;
    const ctor = value.constructor && typeof value.constructor.name === 'string' ? value.constructor.name : '';
    if (ctor !== snapshot.ctor) return false;
    for (let i = 0; i < length; i += 1) {
      if (!Object.is(value[i], items[i])) return false;
    }
    return true;
  }
  return false;
}

function v2SideValueSnapshotObjectEqualSlow(value, snapshot) {
  const keys = snapshot.keys;
  const values = snapshot.values;
  const length = keys.length;
  let count = 0;
  for (const key in value) {
    if (V2_SIDE_HAS_OWN.call(value, key)) count += 1;
  }
  if (count !== length) return false;
  for (let i = 0; i < length; i += 1) {
    const key = keys[i];
    if (!V2_SIDE_HAS_OWN.call(value, key)) return false;
    if (!v2SideValueSnapshotEqual(value[key], values[i])) return false;
  }
  return true;
}

// Numeric side-form key: two 32-bit FNV-1a lanes over the 128 words plus
// gradientRegistrySize and the clip refBox string, folded into one exact
// 53-bit safe integer (31 + 22 bits), so the hot lookup allocates no key
// string. Collisions are resolved by the full content compare in
// v2SideFormCacheLookup (word snapshot, every row/dep snapshot, refBox).
function v2SideFormCacheKey(words, refBox, gradLen) {
  let h1 = 0x811c9dc5;
  let h2 = 0x1b873593;
  for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i += 1) {
    const word = words[i] >>> 0;
    h1 = Math.imul(h1 ^ word, 0x01000193);
    h2 = Math.imul(h2 ^ word, 0x85ebca6b);
  }
  const grad = (gradLen | 0) >>> 0;
  h1 = Math.imul(h1 ^ (grad + 0x9e3779b9), 0x01000193);
  h2 = Math.imul(h2 ^ (grad + 0x7f4a7c15), 0x85ebca6b);
  if (refBox !== undefined) {
    for (let i = 0; i < refBox.length; i += 1) {
      const code = refBox.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 0x01000193);
      h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
    }
  } else {
    h2 = Math.imul(h2 ^ 0xdeadbeef, 0x85ebca6b);
  }
  return (h1 >>> 1) * 4194304 + ((h2 >>> 10) & 0x3fffff);
}

function v2SideFormCacheLookup(key, words, tables, refBox, gradLen) {
  const entry = NORMALIZE_STYLE_V2_SIDEFORM_CACHE.get(key);
  if (entry === undefined) return undefined;
  if (!v2WordsSnapshotEqual(words, entry.words)) return undefined;
  if (entry.gradLen !== gradLen) return undefined;
  if (entry.refBox !== refBox) return undefined;
  const ids = entry.ids;
  const rowSnapshots = entry.rowSnapshots;
  const rowRefs = entry.rowRefs;
  const sideTableCount = ids.length;
  for (let i = 0; i < sideTableCount; i += 1) {
    const id = words[V2_SIDE_TABLE_REF_WORDS[i]] >>> 0;
    if (ids[i] !== id) return undefined;
    if (id === 0) continue;
    const snapshot = rowSnapshots[i];
    if (snapshot === null) return undefined;
    const currentRow = tables[SIDE_TABLE_KIND[i]][id - 1];
    const rowRef = rowRefs[i];
    // rowRefs[i] is non-null only when state.row passed isDeeplyFrozenDataGraph
    // at store time, and DEEP_FROZEN_DATA_GRAPH is positive-only (never
    // deletes), so reference identity alone proves immutable content.
    if (!(rowRef !== null && rowRef === currentRow)
      && !v2SideValueSnapshotEqual(currentRow, snapshot)) return undefined;
  }
  const deps = entry.deps;
  for (let i = 0, count = deps.length; i < count; i += 1) {
    const dep = deps[i];
    if (dep.type === 'interner') {
      if (v2InternerValue(tables, dep.bucket, dep.id) !== dep.value) return undefined;
    } else {
      const table = tables ? tables[dep.bucket] : null;
      const current = Array.isArray(table) ? table[dep.index] : undefined;
      if (!(dep.ref !== undefined && dep.ref === current)
        && !v2SideValueSnapshotEqual(current, dep.snapshot)) return undefined;
    }
  }
  return entry;
}

function v2SideFormCacheStore(key, words, rows, tables, refBox, gradLen, deps, style) {
  const ids = new Array(SIDE_TABLE_KIND.length);
  const rowSnapshots = new Array(SIDE_TABLE_KIND.length);
  const rowRefs = new Array(SIDE_TABLE_KIND.length);
  const stack = [];
  for (let i = 0; i < SIDE_TABLE_KIND.length; i += 1) {
    const state = rows[SIDE_TABLE_KIND[i]];
    ids[i] = state.id;
    rowRefs[i] = null;
    if (state.row === null) {
      rowSnapshots[i] = null;
      continue;
    }
    const snapshot = v2SideValueSnapshot(state.row, 0, stack);
    if (snapshot === V2_SIDE_SNAPSHOT_UNSUPPORTED) return false;
    rowSnapshots[i] = snapshot;
    if (isDeeplyFrozenDataGraph(state.row)) rowRefs[i] = state.row;
  }
  const depEntries = [];
  for (let i = 0; i < deps.length; i += 1) {
    const dep = deps[i];
    if (dep.type === 'interner') {
      depEntries.push({
        type: 'interner',
        bucket: dep.bucket,
        id: dep.id,
        value: v2InternerValue(tables, dep.bucket, dep.id),
      });
      continue;
    }
    const table = tables ? tables[dep.bucket] : null;
    const current = Array.isArray(table) ? table[dep.index] : undefined;
    const snapshot = v2SideValueSnapshot(current, 0, stack);
    if (snapshot === V2_SIDE_SNAPSHOT_UNSUPPORTED) return false;
    const depEntry = { type: 'tableRow', bucket: dep.bucket, index: dep.index, snapshot };
    if (isDeeplyFrozenDataGraph(current)) depEntry.ref = current;
    depEntries.push(depEntry);
  }
  if (!NORMALIZE_STYLE_V2_SIDEFORM_CACHE.has(key)
    && NORMALIZE_STYLE_V2_SIDEFORM_CACHE.size >= NORMALIZE_STYLE_V2_SIDEFORM_CACHE_MAX) {
    NORMALIZE_STYLE_V2_SIDEFORM_CACHE.delete(NORMALIZE_STYLE_V2_SIDEFORM_CACHE.keys().next().value);
  }
  NORMALIZE_STYLE_V2_SIDEFORM_CACHE.set(key, {
    words: words.slice(),
    ids,
    rowSnapshots,
    rowRefs,
    refBox,
    gradLen,
    deps: depEntries,
    style: cloneNormalizedV2Style(style),
  });
  V2_SIDEFORM_REF_CACHE.set(words, key);
  return true;
}

/**
 * Normalize one 128-word StyleRecord v2 row plus side tables with NO v1 record.
 * `v2ctxInput` accepts a 128-word Uint32Array or a `{ words, tables }` context
 * (also `{ styleRecordV2, sideTablesV2 }` / `{ record, styleRecordV2SideTables }`
 * shapes accepted by `normalizeStyleV2Context`). Throws
 * `StyleRecordV2NormalizeError` (or the wrapped `StyleRecordV2DecodeError`
 * cause) on any invalid row, ref, table or unsupported value.
 * Rows that read no side-table content (rev0/rev1, all side ref words zero,
 * no clip refBox tag) are memoized in a bounded 1024-entry FIFO cache keyed by
 * the 128-word content; rows with side-table refs are memoized in a separate
 * bounded 1024-entry FIFO cache keyed by the word hash plus a 53-bit numeric
 * hash of every referenced row/input. A side-ref cache hit is only accepted after a
 * full content compare: word snapshot, every referenced side-row snapshot
 * (deep), resolved interner/pool values, refBox and gradientRegistrySize, so
 * an in-place row, pool or table edit can never serve a stale style.
 * Every call returns a fresh top-level shallow copy (small numeric arrays
 * copied; deeper containers shared read-only).
 */
function v2F32(words, word, field) {
  V2_U32_SCRATCH[0] = words[word] >>> 0;
  const value = V2_F32_SCRATCH[0];
  if (!Number.isFinite(value)) {
    throw new StyleRecordV2NormalizeError(
      'NON_FINITE_F32',
      `${field} f32 word ${word} is not finite`,
      { field, word, value: words[word] >>> 0 },
    );
  }
  return value === 0 ? 0 : value;
}

function v2PxLength(words, unitWord, valueWord, field) {
  const unit = words[unitWord] >>> 0;
  if (unit === STYLE_V2_UNIT.autoNone) return 0;
  if (unit === STYLE_V2_UNIT.px) return Math.max(0, v2F32(words, valueWord, field));
  throw new StyleRecordV2NormalizeError(
    'UNSUPPORTED_LENGTH_UNIT',
    `${field} length unit ${unit} cannot be resolved by the v2-only normalizer (px/unset only)`,
    { field, word: unitWord, value: unit },
  );
}

function v2Color4FromWords(words, redWord, field) {
  const r = clamp01(v2F32(words, redWord, field));
  const g = clamp01(v2F32(words, redWord + 1, field));
  const b = clamp01(v2F32(words, redWord + 2, field));
  const a = clamp01(v2F32(words, redWord + 3, field));
  return [r, g, b, a];
}

function v2Scalar(words, kindWord, valueWord, field, fallback) {
  const kind = words[kindWord] >>> 0;
  if (kind === 0) return fallback;
  if (kind === STYLE_V2_KIND.scalar.value) return v2F32(words, valueWord, field);
  throw new StyleRecordV2NormalizeError(
    'INVALID_KIND',
    `${field} kind ${kind} is not a valid scalar kind (0|1)`,
    { field, word: kindWord, value: kind },
  );
}

function v2EnumName(words, word, table, field) {
  const code = words[word] >>> 0;
  if (code === 0) return null;
  const name = table.get(code);
  if (name === undefined) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_ENUM',
      `${field} enum code ${code} is not in the contract table`,
      { field, word, value: code },
    );
  }
  return name;
}

function v2OverflowFromWord(words, word, field) {
  const code = words[word] >>> 0;
  if (code === 0) return OVERFLOW.VISIBLE;
  const name = V2_OVERFLOW_NAME.get(code);
  if (name === undefined || OVERFLOW_CODE_BY_NAME[name] === undefined) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_ENUM',
      `${field} enum code ${code} is not a valid STYLE_V2_ENUM.overflow code`,
      { field, word, value: code },
    );
  }
  return OVERFLOW_CODE_BY_NAME[name];
}

function v2RecordInterner(sideDeps, bucket, id) {
  if (sideDeps === null || !Number.isInteger(id) || id <= 0) return;
  sideDeps.push({ type: 'interner', bucket, id });
}

function v2RecordTableRow(sideDeps, bucket, index) {
  if (sideDeps === null || !Number.isInteger(index) || index < 0) return;
  sideDeps.push({ type: 'tableRow', bucket, index });
}

export function normalizeStyleRecordV2Only(v2ctxInput) {
  let words;
  let tables = null;
  if (v2ctxInput instanceof Uint32Array && v2ctxInput.length >= 128) {
    words = v2ctxInput;
  } else if (v2ctxInput && typeof v2ctxInput === 'object'
    && v2ctxInput.words instanceof Uint32Array && v2ctxInput.words.length >= 128) {
    words = v2ctxInput.words;
    const t = v2ctxInput.tables !== undefined ? v2ctxInput.tables
      : (v2ctxInput.sideTablesV2 !== undefined ? v2ctxInput.sideTablesV2 : v2ctxInput.styleRecordV2SideTables);
    tables = t && typeof t === 'object' ? t : null;
  } else {
    const ctx = normalizeStyleV2Context(v2ctxInput);
    if (!ctx) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_WORDS',
        'v2-only normalization requires 128-word StyleRecord v2 input',
      );
    }
    words = ctx.words;
    tables = ctx.tables && typeof ctx.tables === 'object' ? ctx.tables : null;
  }
  if (!(words instanceof Uint32Array) || words.length !== STYLE_RECORD_V2_STRIDE_WORDS) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_WORDS',
      `words must be a Uint32Array of exactly ${STYLE_RECORD_V2_STRIDE_WORDS} words`,
      { value: words && words.length !== undefined ? words.length : null },
    );
  }
  const refBox = getClipShapeRefBoxMeta(words);
  const schemaRev = words[STYLE_V2_WORD.SCHEMA_REV] >>> 0;
  const tableIndependent = (schemaRev === STYLE_RECORD_V2_SCHEMA_REV
    || schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V1)
    && refBox === undefined
    && !v2HasSideTableRef(words);
  let contentHash = -1;
  if (tableIndependent) {
    const hintHash = V2_CONTENT_REF_CACHE.get(words);
    if (hintHash !== undefined) {
      const hintEntry = v2ContentCacheLookup(hintHash, words);
      if (hintEntry !== undefined) return cloneNormalizedV2Style(hintEntry.style);
    }
    contentHash = v2WordsHash(words);
    const contentEntry = v2ContentCacheLookup(contentHash, words);
    if (contentEntry !== undefined) {
      V2_CONTENT_REF_CACHE.set(words, contentHash);
      return cloneNormalizedV2Style(contentEntry.style);
    }
  }

  let rows;
  if (tableIndependent) {
    rows = V2_EMPTY_SIDE_ROWS;
  } else {
    v2ValidateSideRows(words, tables);
  }

  const gradLen = tables && Array.isArray(tables.gradients) ? tables.gradients.length : -1;
  const sideDeps = tableIndependent ? null : [];
  let sideKey = null;
  if (!tableIndependent) {
    const hintKey = V2_SIDEFORM_REF_CACHE.get(words);
    if (hintKey !== undefined && NORMALIZE_STYLE_V2_SIDEFORM_CACHE.has(hintKey)) {
      const sideEntry = v2SideFormCacheLookup(hintKey, words, tables, refBox, gradLen);
      if (sideEntry !== undefined) return cloneNormalizedV2Style(sideEntry.style);
    }
    sideKey = v2SideFormCacheKey(words, refBox, gradLen);
    const sideEntry = v2SideFormCacheLookup(sideKey, words, tables, refBox, gradLen);
    if (sideEntry !== undefined) return cloneNormalizedV2Style(sideEntry.style);
    rows = {};
    for (let i = 0; i < SIDE_TABLE_KIND.length; i += 1) {
      const kind = SIDE_TABLE_KIND[i];
      rows[kind] = v2SideRowOf(words, tables, kind);
    }
  }

  let expectedTransformPctFlags = 0;
  if (rows.transforms.id !== 0) {
    const flags = v2Rev1TransformPctFlagsFromRow(rows.transforms.row);
    if (flags === null) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_TRANSFORM_ROW',
        `transforms row ${rows.transforms.id} cannot derive transformPctFlags`,
        { kind: 'transforms', word: SIDE_TABLE_REF_WORD.transforms, value: rows.transforms.id },
      );
    }
    expectedTransformPctFlags = flags;
  }
  let rev1;
  try {
    let decodeOptions;
    if (schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V1
      || schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2
      || schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V3) {
      decodeOptions = { expectedTransformPctFlags };
      if ((schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2 || schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V3)
        && tables && Array.isArray(tables.gradients)) {
        decodeOptions.gradientRegistrySize = tables.gradients.length;
      }
    }
    rev1 = decodeStyleRecordV2Strict(words, decodeOptions);
  } catch (err) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_STYLE_RECORD_V2',
      `row rejected by decodeStyleRecordV2Strict: ${err && err.message ? err.message : String(err)}`,
      {
        cause: err,
        causeCode: err && typeof err.code === 'string' ? err.code : null,
        word: err && typeof err.word === 'number' ? err.word : null,
        field: err && typeof err.field === 'string' ? err.field : null,
        value: err && err.value !== undefined ? err.value : null,
      },
    );
  }

  const borderWidths = [
    v2PxLength(words, STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE, 'borderTopWidth'),
    v2PxLength(words, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE, 'borderRightWidth'),
    v2PxLength(words, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE, 'borderBottomWidth'),
    v2PxLength(words, STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE, 'borderLeftWidth'),
  ];
  const paddingWidths = [
    v2PxLength(words, STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE, 'paddingTop'),
    v2PxLength(words, STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE, 'paddingRight'),
    v2PxLength(words, STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE, 'paddingBottom'),
    v2PxLength(words, STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE, 'paddingLeft'),
  ];
  const radius = [
    Math.max(0, v2F32(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT, 'radiusTopLeft')),
    Math.max(0, v2F32(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT, 'radiusTopRight')),
    Math.max(0, v2F32(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT, 'radiusBottomRight')),
    Math.max(0, v2F32(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT, 'radiusBottomLeft')),
  ];
  const bgColor = v2Color4FromWords(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, 'bgColor');
  const color = v2Color4FromWords(words, STYLE_V2_PAINT_WORD.COLOR_R, 'color');
  const borderColor = v2Color4FromWords(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_R, 'borderColor');

  const borderStyle = words[STYLE_V2_PAINT_WORD.BORDER_STYLE] >>> 0;
  if (borderStyle > BORDER_STYLE.DOTTED) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_ENUM',
      `borderStyle code ${borderStyle} is outside BORDER_STYLE 0..${BORDER_STYLE.DOTTED}`,
      { field: 'borderStyle', word: STYLE_V2_PAINT_WORD.BORDER_STYLE, value: borderStyle },
    );
  }
  const visibility = words[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0;
  if (visibility > VISIBILITY.COLLAPSE) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_ENUM',
      `visibility code ${visibility} is outside VISIBILITY 0..${VISIBILITY.COLLAPSE}`,
      { field: 'visibility', word: STYLE_V2_PAINT_WORD.VISIBILITY, value: visibility },
    );
  }
  const textTransformCode = words[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0;
  if (textTransformCode >= TEXT_TRANSFORM_NAMES.length) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_ENUM',
      `textTransform code ${textTransformCode} is outside TEXT_TRANSFORM 0..3`,
      { field: 'textTransform', word: STYLE_V2_PAINT_WORD.TEXT_TRANSFORM, value: textTransformCode },
    );
  }

  // display: rev1 word 120 displayOverride is the true CSS display when set
  // (the layout word 1 degrades table-internal displays to `block`).
  const wordDisplayCode = words[STYLE_V2_WORD.DISPLAY] >>> 0;
  let wordDisplayName = 'block';
  let display;
  if (wordDisplayCode !== 0) {
    wordDisplayName = V2_DISPLAY_NAME.get(wordDisplayCode);
    if (wordDisplayName === undefined) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_ENUM',
        `display code ${wordDisplayCode} is not a valid STYLE_V2_ENUM.display code`,
        { field: 'display', word: STYLE_V2_WORD.DISPLAY, value: wordDisplayCode },
      );
    }
  }
  if (rev1.displayOverride !== 0) {
    const overrideKeyword = rev1.displayOverrideKeyword;
    const overrideCode = DISPLAY_CODE_BY_KEYWORD[overrideKeyword];
    if (overrideCode === undefined) {
      throw new StyleRecordV2NormalizeError(
        'UNSUPPORTED_DISPLAY',
        `displayOverride "${String(overrideKeyword)}" has no DISPLAY code`,
        { field: 'display', word: STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE, value: rev1.displayOverride },
      );
    }
    const wordCode = DISPLAY_CODE_BY_KEYWORD[wordDisplayName];
    const tableDegraded = wordDisplayName === 'block' && overrideCode >= DISPLAY.TABLE;
    if (wordCode !== overrideCode && !tableDegraded) {
      throw new StyleRecordV2NormalizeError(
        'DISPLAY_OVERRIDE_MISMATCH',
        `displayOverride "${String(overrideKeyword)}" disagrees with display word "${wordDisplayName}"`,
        { field: 'display', value: rev1.displayOverride, kind: wordDisplayCode },
      );
    }
    display = overrideCode;
  } else {
    const wordCode = DISPLAY_CODE_BY_KEYWORD[wordDisplayName];
    if (wordCode === undefined) {
      throw new StyleRecordV2NormalizeError(
        'UNSUPPORTED_DISPLAY',
        `display keyword "${wordDisplayName}" has no DISPLAY code`,
        { field: 'display', word: STYLE_V2_WORD.DISPLAY, value: wordDisplayCode },
      );
    }
    display = wordCode;
  }

  const overflowX = v2OverflowFromWord(words, STYLE_V2_WORD.OVERFLOW_X, 'overflowX');
  const overflowY = v2OverflowFromWord(words, STYLE_V2_WORD.OVERFLOW_Y, 'overflowY');

  const textAlign = v2EnumName(words, STYLE_V2_WORD.TEXT_ALIGN, V2_TEXT_ALIGN_NAME, 'textAlign') || 'left';

  const fontSizeRaw = v2Scalar(words, STYLE_V2_WORD.FONT_SIZE_KIND, STYLE_V2_WORD.FONT_SIZE_VALUE, 'fontSize', 16);
  const fontSize = Math.max(0, fontSizeRaw);
  const opacity = clamp01(v2Scalar(words, STYLE_V2_WORD.OPACITY_KIND, STYLE_V2_WORD.OPACITY_VALUE, 'opacity', 1));

  const lineHeightKind = words[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0;
  let lineHeight = 0;
  if (lineHeightKind === STYLE_V2_KIND.lineHeight.unitless) {
    lineHeight = Math.max(0, v2F32(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE, 'lineHeight') * fontSize);
  } else if (lineHeightKind === STYLE_V2_KIND.lineHeight.px) {
    lineHeight = Math.max(0, v2F32(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE, 'lineHeight'));
  } else if (lineHeightKind === 0 || lineHeightKind === STYLE_V2_KIND.lineHeight.normal) {
    lineHeight = 0;
  } else {
    throw new StyleRecordV2NormalizeError(
      'INVALID_KIND',
      `lineHeight kind ${lineHeightKind} is not a valid line-height kind (0..3)`,
      { field: 'lineHeight', word: STYLE_V2_WORD.LINE_HEIGHT_KIND, value: lineHeightKind },
    );
  }

  const zIndexKind = words[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0;
  let zIndex = 0;
  if (zIndexKind === STYLE_V2_KIND.zIndex.integer) {
    zIndex = words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0;
  } else if (zIndexKind !== 0 && zIndexKind !== STYLE_V2_KIND.zIndex.auto) {
    throw new StyleRecordV2NormalizeError(
      'INVALID_KIND',
      `zIndex kind ${zIndexKind} is not a valid z-index kind (0|1|2)`,
      { field: 'zIndex', word: STYLE_V2_WORD.Z_INDEX_KIND, value: zIndexKind },
    );
  }

  const letterSpacing = v2F32(words, STYLE_V2_PAINT_WORD.LETTER_SPACING, 'letterSpacing');
  const fontWeight = normalizeFontWeight(v2F32(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT, 'fontWeight'));

  // textExtras (word 117) owns typography keywords, stroke/fill/variant and the
  // fontFamily interner id when the row is present; an absent row (word 0)
  // keeps the defaults.
  const textExtrasState = rows.textExtras;
  let v2TextExtrasDecoded = null;
  if (textExtrasState.id !== 0) {
    v2TextExtrasDecoded = v2TextExtrasRowDecoded(textExtrasState.row);
    if (v2TextExtrasDecoded === null) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_TEXT_EXTRAS_ROW',
        `textExtras row ${textExtrasState.id} cannot be decoded`,
        { kind: 'textExtras', word: SIDE_TABLE_REF_WORD.textExtras, value: textExtrasState.id },
      );
    }
  }
  let fontStyle = 'normal';
  let wordBreak = 'normal';
  let overflowWrap = 'normal';
  let whiteSpace = v2EnumName(words, STYLE_V2_WORD.WHITE_SPACE, V2_WHITE_SPACE_NAME, 'whiteSpace') || 'normal';
  let textStroke = null;
  let textFillColor = null;
  let fontVariantNumeric = null;
  let fontFamilyStrId = null;
  let fontFamily = null;
  let fontFamilyList = null;
  let fontFamilyCss = null;
  if (v2TextExtrasDecoded !== null) {
    if (v2TextExtrasDecoded.fontStyle !== null) fontStyle = v2TextExtrasDecoded.fontStyle;
    if (v2TextExtrasDecoded.whiteSpace !== null) whiteSpace = v2TextExtrasDecoded.whiteSpace;
    if (v2TextExtrasDecoded.wordBreak !== null) wordBreak = v2TextExtrasDecoded.wordBreak;
    if (v2TextExtrasDecoded.overflowWrap !== null) overflowWrap = v2TextExtrasDecoded.overflowWrap;
    textStroke = v2TextExtrasDecoded.textStroke;
    textFillColor = v2TextExtrasDecoded.textFillColor;
    fontVariantNumeric = v2TextExtrasDecoded.fontVariantNumeric;
    const familyIdRaw = textExtrasState.row.fontFamilyId;
    const familyId = familyIdRaw === undefined ? 0 : familyIdRaw >>> 0;
    if (familyIdRaw !== undefined && (!Number.isInteger(familyIdRaw) || familyIdRaw < 0)) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_TEXT_EXTRAS_ROW',
        `textExtras row ${textExtrasState.id} fontFamilyId is not a non-negative integer`,
        { kind: 'textExtras', field: 'fontFamily', value: familyIdRaw },
      );
    }
    if (familyId !== 0) {
      v2RecordInterner(sideDeps, 'fontFamilies', familyId);
      const familyCss = v2InternerValue(tables, 'fontFamilies', familyId);
      if (typeof familyCss !== 'string' || familyCss === '') {
        throw new StyleRecordV2NormalizeError(
          'MISSING_INTERNER_VALUE',
          `fontFamilies id ${familyId} is missing from the side tables`,
          { kind: 'fontFamilies', field: 'fontFamily', value: familyId },
        );
      }
      fontFamilyStrId = familyId - 1;
      const familyEntry = fontFamilyListEntry(familyCss);
      if (familyEntry !== null) {
        fontFamily = familyEntry.names[0];
        fontFamilyList = familyEntry.names.slice();
        fontFamilyCss = familyEntry.css;
      }
    }
  }

  // shadows (word 109): shadow meta + static text-shadow layers.
  const shadowState = rows.shadows;
  let shadowMeta;
  let textShadowRef = [];
  let shadowRef = null;
  if (shadowState.id !== 0) {
    const split = v2ShadowRowSplitStrict(shadowState.row);
    for (let i = 0; i < split.box.length; i += 1) v2ValidateShadowLayer(split.box[i], i, 'boxShadow');
    for (let i = 0; i < split.text.length; i += 1) v2ValidateShadowLayer(split.text[i], i, 'textShadow');
    shadowMeta = { available: true, boxLayers: split.box, textLayers: split.text };
    textShadowRef = v2TextShadowLayersStrict(split.text);
    shadowRef = shadowState.id - 1;
  } else {
    shadowMeta = { available: true, boxLayers: [], textLayers: [] };
  }

  // transforms (word 110): transform record + origin.
  const transformsState = rows.transforms;
  let transformOrigin = null;
  let transformMeta;
  let transformRef = null;
  if (transformsState.id !== 0) {
    const row = transformsState.row;
    const originCandidate = v2TransformOriginFromRow(row);
    if (originCandidate === undefined) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_TRANSFORM_ROW',
        `transforms row ${transformsState.id} has an invalid transform-origin`,
        { kind: 'transforms', word: SIDE_TABLE_REF_WORD.transforms, value: transformsState.id },
      );
    }
    const record = v2TransformRecordFromRow(row);
    if (record === undefined) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_TRANSFORM_ROW',
        `transforms row ${transformsState.id} has an invalid matrix/pct payload`,
        { kind: 'transforms', word: SIDE_TABLE_REF_WORD.transforms, value: transformsState.id },
      );
    }
    transformOrigin = originCandidate;
    transformMeta = { available: true, record };
    transformRef = transformsState.id - 1;
  } else {
    transformMeta = { available: true, record: null };
  }

  // gradients (word 108).
  const gradientsState = rows.gradients;
  let gradientMeta;
  let gradRef = null;
  if (gradientsState.id !== 0) {
    const raw = gradientFromV2Row(gradientsState.row);
    if (raw === undefined) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_GRADIENT_ROW',
        `gradients row ${gradientsState.id} cannot be decoded`,
        { kind: 'gradients', word: SIDE_TABLE_REF_WORD.gradients, value: gradientsState.id },
      );
    }
    gradientMeta = { available: true, raw };
    gradRef = gradientsState.id - 1;
  } else {
    gradientMeta = { available: true, raw: null };
  }

  // backgroundLayers (word 114).
  const backgroundLayersState = rows.backgroundLayers;
  let backgroundLayersMeta;
  if (backgroundLayersState.id !== 0) {
    const bgLayers = Array.isArray(backgroundLayersState.row.layers) ? backgroundLayersState.row.layers : [];
    for (let i = 0; i < bgLayers.length; i += 1) {
      const layer = bgLayers[i];
      if (!layer || typeof layer !== 'object') continue;
      const layerKind = layer.kind >>> 0;
      if (layerKind === SIDE_V2_BG_LAYER_KIND.gradient) {
        const gradientId = layer.gradientRef >>> 0;
        if (gradientId !== 0) v2RecordTableRow(sideDeps, 'gradients', gradientId - 1);
      } else if (layerKind === SIDE_V2_BG_LAYER_KIND.image) {
        const imageId = layer.imageRef >>> 0;
        if (imageId !== 0) {
          v2RecordTableRow(sideDeps, 'images', imageId - 1);
          const imageTable = tables && Array.isArray(tables.images) ? tables.images : null;
          const imageRow = imageTable ? imageTable[imageId - 1] : null;
          const resourceId = imageRow && imageRow.resourceId !== undefined ? (imageRow.resourceId >>> 0) : 0;
          if (resourceId !== 0) v2RecordInterner(sideDeps, 'resources', resourceId);
        }
      }
    }
    const layers = legacyBackgroundLayersFromV2Row(backgroundLayersState.row, tables);
    if (layers === undefined) {
      if (!v2BackgroundLayersRowStructurallyValid(backgroundLayersState.row, tables)) {
        throw new StyleRecordV2NormalizeError(
          'INVALID_BACKGROUND_LAYERS_ROW',
          `backgroundLayers row ${backgroundLayersState.id} cannot be decoded`,
          { kind: 'backgroundLayers', word: SIDE_TABLE_REF_WORD.backgroundLayers, value: backgroundLayersState.id },
        );
      }
      backgroundLayersMeta = { available: false, layers: null };
    } else {
      backgroundLayersMeta = { available: true, layers };
    }
  } else {
    backgroundLayersMeta = { available: true, layers: null };
  }

  // clipShapes (word 111). The geometry-box keyword is per-node state keyed by
  // this exact 128-word row instance (WeakMap); a copied/foreign words array
  // has no entry and falls back to the CSS default border-box.
  const clipState = rows.clipShapes;
  let clipPath = null;
  if (clipState.id !== 0) {
    const clipRefBox = getClipShapeRefBoxMeta(words);
    const decoded = clipPathFromV2Row(clipState.row, clipRefBox);
    if (decoded === undefined) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_CLIP_ROW',
        `clipShapes row ${clipState.id} cannot be decoded`,
        { kind: 'clipShapes', word: SIDE_TABLE_REF_WORD.clipShapes, value: clipState.id },
      );
    }
    clipPath = decoded;
  }

  // filters (word 112) / backdropFilters (word 113).
  const filtersState = rows.filters;
  let filter = [];
  if (filtersState.id !== 0) {
    const filterSteps = Array.isArray(filtersState.row.steps) ? filtersState.row.steps : [];
    for (let i = 0; i < filterSteps.length; i += 1) {
      const step = filterSteps[i];
      if (step && typeof step === 'object' && V2_FILTER_TYPE_NAME.get(step.kind >>> 0) === 'url') {
        v2RecordInterner(sideDeps, 'resources', step.resourceId >>> 0);
      }
    }
    const chain = v2FilterChainFromRow(filtersState.row, tables);
    if (chain === null) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_FILTER_ROW',
        `filters row ${filtersState.id} cannot be decoded`,
        { kind: 'filters', word: SIDE_TABLE_REF_WORD.filters, value: filtersState.id },
      );
    }
    filter = chain;
  }
  const backdropState = rows.backdropFilters;
  let backdropFilter = [];
  let backdropBlur = 0;
  if (backdropState.id !== 0) {
    const backdropSteps = Array.isArray(backdropState.row.steps) ? backdropState.row.steps : [];
    for (let i = 0; i < backdropSteps.length; i += 1) {
      const step = backdropSteps[i];
      if (step && typeof step === 'object' && V2_FILTER_TYPE_NAME.get(step.kind >>> 0) === 'url') {
        v2RecordInterner(sideDeps, 'resources', step.resourceId >>> 0);
      }
    }
    const chain = v2FilterChainFromRow(backdropState.row, tables);
    if (chain === null) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_FILTER_ROW',
        `backdropFilters row ${backdropState.id} cannot be decoded`,
        { kind: 'backdropFilters', word: SIDE_TABLE_REF_WORD.backdropFilters, value: backdropState.id },
      );
    }
    backdropFilter = chain;
    backdropBlur = chain.length > 0 ? backdropBlurFromFilterChain(chain) : 0;
  }

  // images (word 119): object-fit/object-position + resource url.
  const imagesState = rows.images;
  let objectFit = null;
  let objectPosition = null;
  let imageMeta = null;
  let bgImageResId = null;
  if (imagesState.id !== 0) {
    const row = imagesState.row;
    const decoded = v2ImagesRowDecoded(row);
    if (decoded === null) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_IMAGES_ROW',
        `images row ${imagesState.id} cannot be decoded`,
        { kind: 'images', word: SIDE_TABLE_REF_WORD.images, value: imagesState.id },
      );
    }
    const fitNorm = decoded.fit;
    const positionText = decoded.position;
    const declares = (fitNorm !== null && fitNorm !== NORMALIZE_DEFAULT_OBJECT_FIT)
      || (positionText !== null && positionText !== NORMALIZE_DEFAULT_OBJECT_POSITION);
    if (declares && fitNorm !== null) {
      objectFit = fitNorm;
      objectPosition = positionText;
    }
    const resourceId = row.resourceId === undefined ? 0 : row.resourceId >>> 0;
    if (resourceId === 0) {
      imageMeta = { available: true, url: null };
    } else {
      v2RecordInterner(sideDeps, 'resources', resourceId);
      const url = v2InternerValue(tables, 'resources', resourceId);
      if (typeof url !== 'string' || url === '') {
        throw new StyleRecordV2NormalizeError(
          'MISSING_INTERNER_VALUE',
          `resources id ${resourceId} is missing from the side tables`,
          { kind: 'resources', field: 'image', value: resourceId },
        );
      }
      imageMeta = { available: true, url };
      bgImageResId = imagesState.id - 1;
    }
  }

  // animations (word 116): canonical shorthand strings.
  const animationsState = rows.animations;
  let animationStyleMeta = null;
  let animation = null;
  let transition = null;
  if (animationsState.id !== 0) {
    const row = animationsState.row;
    const entriesEmpty = Array.isArray(row.entries) && row.entries.length === 0;
    if (!entriesEmpty && Array.isArray(row.entries)) {
      for (let i = 0; i < row.entries.length; i += 1) {
        const entry = row.entries[i];
        if (!entry || typeof entry !== 'object') continue;
        const entryKind = entry.entryKind >>> 0;
        if (entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.animation) {
          v2RecordInterner(sideDeps, 'keyframes', entry.keyframesRef >>> 0);
        } else if (entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.transition) {
          v2RecordInterner(sideDeps, 'properties', entry.propertyId >>> 0);
        }
      }
    }
    const decoded = entriesEmpty ? null : v2AnimationStyleFromRow(row, tables);
    if (!entriesEmpty && decoded === null) {
      throw new StyleRecordV2NormalizeError(
        'INVALID_ANIMATIONS_ROW',
        `animations row ${animationsState.id} cannot be decoded`,
        { kind: 'animations', word: SIDE_TABLE_REF_WORD.animations, value: animationsState.id },
      );
    }
    if (decoded !== null) {
      animationStyleMeta = decoded;
      animation = decoded.animations.length > 0 ? serializeAnimationShorthandViaValueCore(decoded.animations) : null;
      transition = decoded.transitions.length > 0 ? serializeTransitionShorthandViaValueCore(decoded.transitions) : null;
    }
  }

  if (rev1 && rev1.textGradientRef !== 0 && rev1.textGradientRef !== undefined) {
    v2RecordTableRow(sideDeps, 'gradients', (rev1.textGradientRef >>> 0) - 1);
  }
  const rev2Extras = schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2 || schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V3
    ? v2Rev2ExtrasStyleFields(rev1, tables, { bgColor, color, radius })
    : null;

  const style = {
    bgColor,
    color,
    borderColor,
    borderWidths,
    borderWidth: Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]),
    borderStyle,
    radius,
    radiusRaw: rev2Extras ? rev2Extras.radiusRaw : null,
    opacity,
    mixBlendMode: rev2Extras ? rev2Extras.mixBlendMode : 'normal',
    isolation: rev2Extras ? rev2Extras.isolation : 'auto',
    zIndex,
    display,
    visibility,
    visibilityExplicit: true,
    overflowX,
    overflowY,
    transform: null,
    transformRef,
    shadowRef,
    textShadowRef,
    gradRef,
    backgroundLayers: null,
    textGradient: rev2Extras ? rev2Extras.textGradient : null,
    bgImageResId,
    objectFit,
    objectPosition,
    backdropBlur,
    flags: 0,
    fontSize,
    letterSpacing,
    fontFamilyStrId,
    lineHeight,
    fontWeight,
    fontStyle,
    fontFamily,
    fontFamilyList,
    fontFamilyCss,
    clipPath,
    resolvedClipPath: null,
    clipBox: null,
    filter,
    backdropFilter,
    fontVariantNumeric,
    animation,
    transition,
    backgroundClip: rev2Extras && rev2Extras.backgroundClipText ? 'text' : null,
    textFillColor,
    textStroke,
    textOverflow: rev1.textOverflowKeyword,
    textDecoration: rev2Extras ? rev2Extras.textDecoration : null,
    selectionStyle: rev2Extras ? rev2Extras.selectionStyle : null,
    transformOrigin,
    paddingWidths,
    whiteSpace,
    wordBreak,
    overflowWrap,
    textAlign,
    textTransform: TEXT_TRANSFORM_NAMES[textTransformCode],
  };
  // Rev2/rev3-only extras fields with no rev1 counterpart are attached only
  // when the payload carries a non-default value, so zero-extras rev2/rev3
  // rows and all rev1 rows stay shape-identical to the rev1 baseline.
  if (rev2Extras !== null) {
    if (rev2Extras.radiusPercent !== 0) style.radiusPercent = rev2Extras.radiusPercent;
    if (rev2Extras.outlineStyle !== null) style.outlineStyle = rev2Extras.outlineStyle;
    if (rev2Extras.outlineWidthPresent) style.outlineWidthPresent = true;
  }
  attachStyleV2Meta(style, {
    shadow: shadowMeta,
    transform: transformMeta,
    gradient: gradientMeta,
    backgroundLayers: backgroundLayersMeta,
    image: imageMeta,
    animationStyle: animationStyleMeta,
  });
  if (tableIndependent) {
    v2ContentCacheStore(contentHash, words, style);
    return style;
  }
  v2SideFormCacheStore(sideKey, words, rows, tables, refBox, gradLen, sideDeps, style);
  return style;
}

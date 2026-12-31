/**
 * StyleRecord v2 typed side tables — runtime core.
 *
 * Blueprint: docs/ARCHITECTURE-NO-COMPROMISE.md section 3.2.1. This module
 * is the only side-table code statically reachable from the runtime
 * resolver/emitter (wx engine bundle), so it carries just what emission
 * needs: the constant/enum tables, SIDE_TABLES_V2_SCHEMA relocated to
 * style-side-tables-schema, container creation, canonical cloning,
 * runtime row interning (addSideRowRuntime), and ref-word packing
 * (buildStyleRecordV2WithSideRefs). Strict validation lives in
 * style-side-tables-validate.mjs; the ASV2 binary codec lives in
 * style-side-tables-codec.mjs; style-side-tables.mjs re-exports the full
 * historical surface (validating addSideRow) for tests/tools.
 * Rows carry numbers, booleans and enum codes only: colors are
 * [r, g, b, a] f32 channels in 0..1, lengths are { value, unit } pairs
 * with a unit enum code, and every name-like datum is a u32 interned id
 * where 0 means none. There are no CSS source strings anywhere in a row.
 *
 * Pure JS leaf for browser and WeChat mini-game bundles: zero host
 * imports, zero DOM dependency, zero host encoding globals.
 */

import {
  STYLE_V2_ENUM,
  STYLE_V2_SIDE_REF,
  encodeStyleRecordV2,
} from './style-record-v2.mjs';

const OWN = Object.prototype.hasOwnProperty;
const OBJECT_PROTO = Object.prototype;
const U32_MAX = 4294967295;

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === OBJECT_PROTO || proto === null;
  } catch {
    return false;
  }
}

function isKnownTableKind(tableKind) {
  return typeof tableKind === 'string' && OWN.call(SIDE_TABLE_INDEX, tableKind);
}
export const SIDE_TABLES_V2_MAGIC_WORD = 0x32565341;
export const SIDE_TABLES_V2_VERSION = 2;
export const SIDE_TABLE_NONE_ID = 0;
export const SIDE_TABLES_V2_MAX_ROWS_PER_TABLE = 1048576;
export const SIDE_TABLES_V2_MAX_CHILDREN = 4096;
export const SIDE_TABLES_V2_MAX_TRACK_DEPTH = 8;

/** The 12 blueprint side tables, in binary (and Rust ref word) order. */
export const SIDE_TABLE_KIND = Object.freeze([
  'gradients',
  'shadows',
  'transforms',
  'clipShapes',
  'filters',
  'backdropFilters',
  'backgroundLayers',
  'gridTracks',
  'animations',
  'textExtras',
  'tableStyles',
  'images',
]);

/**
 * Fields that stay in StyleRecord v2 record slots instead of a side table
 * (blueprint section 3.2.1: flexExtras is record-slot preferred). This list
 * is documentation only; the words themselves are owned by
 * `style-record-v2.mjs` (`STYLE_V2_WORD`) and the Rust layout decoder.
 */
export const FLEX_EXTRAS_RECORD_FIELDS = Object.freeze([
  'flexBasis',
  'flexGrow',
  'flexShrink',
  'flexDirection',
  'flexWrap',
  'order',
  'justifyContent',
  'alignItems',
  'alignSelf',
  'alignContent',
  'justifyItems',
  'justifySelf',
  'aspectRatio',
  'verticalAlign',
  'float',
  'clear',
  'textOverflow',
  'textDecoration',
  'objectFit',
  'objectPosition',
]);

/**
 * M369 W3.5 S4b: extras-only fields that now ride the StyleRecord v2 schema
 * rev 2 words 126/127 instead of the plain-style/computed fallback channel
 * (see `style-record-v2.mjs` `STYLE_V2_REV2_WORD` / `STYLE_V2_REV2_FLAG`):
 * `textDecoration`, `selectionStyle`, `textGradient`, `mixBlendMode`,
 * `isolation`, `radiusRaw` (per-corner `%` marker) and `outline` (style enum
 * + width-present marker). Documentation only; the packed encoding lives in
 * the contract module and the JS/Rust emitters. `background-clip: text`
 * stays outside the rev2 payload and keeps failing closed in the style
 * kernel (no slot).
 */
export const STYLE_V2_REV2_RECORD_FIELDS = Object.freeze([
  'textDecoration',
  'selectionStyle',
  'textGradient',
  'mixBlendMode',
  'isolation',
  'radiusRaw',
  'outline',
]);

function objectFromEntries(entries) {
  const out = {};
  for (const [key, value] of entries) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Kind -> table index in the binary stream (0..11). */
export const SIDE_TABLE_INDEX = Object.freeze(
  objectFromEntries(SIDE_TABLE_KIND.map((kind, index) => [kind, index])),
);

/** Kind -> Rust `typed_style_v2` ref word (108..119), 0 = none semantics. */
export const SIDE_TABLE_REF_WORD = Object.freeze(
  objectFromEntries(SIDE_TABLE_KIND.map((kind, index) => [kind, 108 + index])),
);

/**
 * Side-ref word ownership for render-plan kernel staging (words 108..119).
 *
 * Render-paint words are the side-table refs a render-plan consumer reads or
 * must fail closed on with its `FEATURE_*` code when the row/feature is
 * outside the slice: 108 gradients, 109 shadows, 110 transforms, 111
 * clipShapes, 112 filters, 113 backdropFilters, 114 backgroundLayers, 117
 * textExtras and 119 images. An adapter staging normalizer must never zero
 * or drop these words: an unsupported render-paint word is a real feature gap
 * and has to surface as `STATUS_UNSUPPORTED_FEATURE` (feature = word - 108 +
 * 1; word 119 -> feature 12/FEATURE_IMAGES in the render-plan kernel).
 *
 * Host-owned words are produced by the resolver emitter for host-side
 * consumers and are not render-paint inputs: 115 gridTracks (layout/host grid
 * ownership), 116 animations (host sampling owns animation state before
 * staging) and 118 tableStyles (table/layout host ownership). The adapter
 * staging normalizer strips (zeros) exactly these three words before handing
 * a 128-word StyleRecord v2 row to the render-plan kernel; their rows stay in
 * the host side-tables container untouched. Stripping any other ref word
 * would silently discard a paint-relevant feature.
 *
 * Word 119 (`images`) emission policy (M255): the emitter only sets word 119
 * and only interns an images row when the node is paint-relevant for images:
 *   - an actual single image resource url exists (`record.image` /
 *     `BG_IMAGE_RES_ID`), or
 *   - `object-fit` is non-default (anything other than the CSS initial
 *     `fill`), or
 *   - `object-position` is non-default (anything other than the CSS initial
 *     `50% 50%` / `center` on both axes).
 * Boxes that only make the resolver `computedBox.relevant` true for unrelated
 * reasons (box-shadow/text-shadow, transform/transform-origin, clip-path,
 * filter/backdrop-filter, background-clip, text extras, animation/transition,
 * etc.) keep word 119 == 0 and intern no images row. Multi-url background
 * layers carry their image rows through `backgroundLayers[].imageRef` and
 * leave word 119 == 0.
 */
export const SIDE_TABLE_RENDER_PAINT_WORDS = Object.freeze([108, 109, 110, 111, 112, 113, 114, 117, 119]);
export const SIDE_TABLE_HOST_OWNED_WORDS = Object.freeze([115, 116, 118]);

/**
 * Kind -> JS `STYLE_V2_SIDE_REF` field name, or null when rev 0 has not
 * allocated a JS name for the Rust word yet (words 115..119). Of those,
 * 117 textExtras and 119 images are render-paint words (119 is paint-relevant
 * only, see above), while 115 gridTracks, 116 animations and 118 tableStyles
 * are host-owned words stripped by adapter kernel staging.
 */
const REF_FIELD_BY_KIND = Object.freeze({
  gradients: 'gradientTableId',
  shadows: 'shadowTableId',
  transforms: 'transformTableId',
  clipShapes: 'clipShapeId',
  filters: 'filterChainId',
  backdropFilters: 'backdropFilterChainId',
  backgroundLayers: 'backgroundLayersId',
  gridTracks: null,
  animations: null,
  textExtras: null,
  tableStyles: null,
  images: null,
});
export const SIDE_TABLE_REF_FIELD = REF_FIELD_BY_KIND;

// ---- Enum code tables (row fields carry these codes, never keywords) ----

/** Length unit codes, aligned with `STYLE_V2_UNIT` in style-record-v2.mjs. */
export const SIDE_V2_UNIT = Object.freeze({
  unset: 0,
  px: 1,
  percent: 2,
  em: 3,
  rem: 4,
  vw: 5,
  vh: 6,
  autoKeyword: 7,
  // Phase B completeness (side rows only; layout word tags stay 0..7 to
  // match the frozen Rust decoder): a percentage-bearing linear calc()
  // decomposed as pct% of the consumer reference axis + pxTerm px.
  // Encoded as { unit: linear, value: pctCoefficient, pxTerm }.
  linear: 8,
  // `ch` (side rows only): value is the ch count; resolving it needs the
  // element font metrics at consumption time (no fake px is emitted).
  ch: 9,
});

/** Angle unit codes for gradient angles and hue-rotate values. */
export const SIDE_V2_ANGLE_UNIT = Object.freeze({
  unset: 0,
  deg: 1,
  rad: 2,
  grad: 3,
  turn: 4,
});

export const SIDE_V2_GRADIENT_KIND = Object.freeze({
  linear: 1,
  radial: 2,
  conic: 3,
  repeatingLinear: 4,
  repeatingRadial: 5,
  repeatingConic: 6,
});

export const SIDE_V2_GRADIENT_SHAPE = Object.freeze({
  unset: 0,
  circle: 1,
  ellipse: 2,
});

export const SIDE_V2_GRADIENT_SIZE = Object.freeze({
  unset: 0,
  closestSide: 1,
  farthestSide: 2,
  closestCorner: 3,
  farthestCorner: 4,
  explicit: 5,
});

export const SIDE_V2_SHADOW_TARGET = Object.freeze({
  box: 1,
  text: 2,
  // Phase B completeness: one-node box+text shadows in a single row
  // (the `layers` array merges both lists consecutively; each layer keeps
  // its own `inset` flag and the target-ownership split is boxLayers /
  // textLayers counts below — see validateShadowsRow).
  combined: 3,
});

export const SIDE_V2_CLIP_KIND = Object.freeze({
  polygon: 1,
  inset: 2,
  circle: 3,
  ellipse: 4,
  rect: 5,
  xywh: 6,
});

export const SIDE_V2_FILL_RULE = Object.freeze({
  unset: 0,
  nonzero: 1,
  evenodd: 2,
});

export const SIDE_V2_CLIP_RADIUS_KEYWORD = Object.freeze({
  closestSide: 1,
  farthestSide: 2,
  closestCorner: 3,
  farthestCorner: 4,
});

/** Position-axis keywords (shared by clip position, bg position, object position). */
export const SIDE_V2_POSITION_KEYWORD = Object.freeze({
  left: 1,
  right: 2,
  top: 3,
  bottom: 4,
  center: 5,
});

export const SIDE_V2_FILTER_KIND = Object.freeze({
  blur: 1,
  brightness: 2,
  contrast: 3,
  grayscale: 4,
  invert: 5,
  opacity: 6,
  saturate: 7,
  sepia: 8,
  hueRotate: 9,
  url: 10,
  dropShadow: 11,
});

export const SIDE_V2_BG_LAYER_KIND = Object.freeze({
  color: 1,
  gradient: 2,
  image: 3,
  text: 4,
});

export const SIDE_V2_BG_SIZE_KIND = Object.freeze({
  unset: 0,
  auto: 1,
  cover: 2,
  contain: 3,
  explicit: 4,
});

export const SIDE_V2_BG_REPEAT = Object.freeze({
  unset: 0,
  repeat: 1,
  noRepeat: 2,
  space: 3,
  round: 4,
});

export const SIDE_V2_BG_CLIP = Object.freeze({
  unset: 0,
  borderBox: 1,
  paddingBox: 2,
  contentBox: 3,
  text: 4,
});

export const SIDE_V2_BG_ORIGIN = Object.freeze({
  unset: 0,
  borderBox: 1,
  paddingBox: 2,
  contentBox: 3,
});

export const SIDE_V2_BG_ATTACHMENT = Object.freeze({
  unset: 0,
  scroll: 1,
  fixed: 2,
  local: 3,
});

export const SIDE_V2_GRID_AXIS = Object.freeze({
  columns: 1,
  rows: 2,
  // Phase B completeness: one node carrying both template axes in a
  // single row (`columnTracks` + `rowTracks`; `tracks` stays the count of
  // whichever axis `axis` names for legacy rows).
  both: 3,
});

export const SIDE_V2_GRID_TRACK_KIND = Object.freeze({
  auto: 1,
  length: 2,
  fr: 3,
  minContent: 4,
  maxContent: 5,
  minmax: 6,
  fitContent: 7,
  repeat: 8,
  lineNames: 9,
});

export const SIDE_V2_GRID_REPEAT_KIND = Object.freeze({
  unset: 0,
  integer: 1,
  autoFill: 2,
  autoFit: 3,
});

/** gridTracks extension `autoFlow` bits (row | column | dense). */
export const SIDE_V2_GRID_AUTO_FLOW = Object.freeze({
  row: 1 << 0,
  column: 1 << 1,
  dense: 1 << 2,
  known: (1 << 0) | (1 << 1) | (1 << 2),
});

/** gridTracks extension `flags` bits (explicit = payload declared). */
export const SIDE_V2_GRID_FLAG = Object.freeze({
  explicit: 1 << 0,
  known: 1 << 0,
});

/** gridTracks extension `GridLine` kinds. */
export const SIDE_V2_GRID_LINE_KIND = Object.freeze({
  auto: 0,
  integer: 1,
  span: 2,
  named: 3,
  spanNamed: 4,
});

export const SIDE_V2_ANIMATION_ENTRY_KIND = Object.freeze({
  animation: 1,
  transition: 2,
});

export const SIDE_V2_EASING_KIND = Object.freeze({
  unset: 0,
  keyword: 1,
  cubicBezier: 2,
  steps: 3,
  linearStops: 4,
});

/** Easing keyword codes (linear/ease family from side-records timing keywords). 0 = unset. */
export const SIDE_V2_EASING_KEYWORD = Object.freeze({
  unset: 0,
  linear: 1,
  ease: 2,
  easeIn: 3,
  easeOut: 4,
  easeInOut: 5,
  stepStart: 6,
  stepEnd: 7,
});

export const SIDE_V2_STEPS_POSITION = Object.freeze({
  unset: 0,
  jumpStart: 1,
  jumpEnd: 2,
  jumpNone: 3,
  jumpBoth: 4,
  start: 5,
  end: 6,
});

export const SIDE_V2_ITERATION_KIND = Object.freeze({
  unset: 0,
  finite: 1,
  infinite: 2,
});

export const SIDE_V2_ANIMATION_DIRECTION = Object.freeze({
  unset: 0,
  normal: 1,
  reverse: 2,
  alternate: 3,
  alternateReverse: 4,
});

export const SIDE_V2_FILL_MODE = Object.freeze({
  unset: 0,
  none: 1,
  forwards: 2,
  backwards: 3,
  both: 4,
});

export const SIDE_V2_PLAY_STATE = Object.freeze({
  unset: 0,
  running: 1,
  paused: 2,
});

/** Bit codes for the font-variant-numeric keyword mask in textExtras. */
export const SIDE_V2_FONT_VARIANT_NUMERIC_BITS = Object.freeze({
  normal: 1,
  liningNums: 2,
  oldstyleNums: 4,
  proportionalNums: 8,
  tabularNums: 16,
  diagonalFractions: 32,
  stackedFractions: 64,
  ordinal: 128,
  slashedZero: 256,
});

export const SIDE_V2_FONT_STYLE = Object.freeze({
  unset: 0,
  normal: 1,
  italic: 2,
  oblique: 3,
});

/** Codes aligned with `STYLE_V2_ENUM.whiteSpace` in style-record-v2.mjs. */
export const SIDE_V2_WHITE_SPACE = STYLE_V2_ENUM.whiteSpace;

export const SIDE_V2_WORD_BREAK = Object.freeze({
  unset: 0,
  normal: 1,
  breakAll: 2,
  keepAll: 3,
  breakWord: 4,
});

export const SIDE_V2_OVERFLOW_WRAP = Object.freeze({
  unset: 0,
  normal: 1,
  breakWord: 2,
  anywhere: 3,
});

export const SIDE_V2_TABLE_LAYOUT = Object.freeze({
  unset: 0,
  auto: 1,
  fixed: 2,
});

export const SIDE_V2_BORDER_COLLAPSE = Object.freeze({
  unset: 0,
  separate: 1,
  collapse: 2,
});

export const SIDE_V2_CAPTION_SIDE = Object.freeze({
  unset: 0,
  top: 1,
  bottom: 2,
  // Phase B completeness: CSS Tables caption-side also allows left/right
  // (horizontal writing modes); the resolver carries them verbatim.
  left: 3,
  right: 4,
});

export const SIDE_V2_EMPTY_CELLS = Object.freeze({
  unset: 0,
  show: 1,
  hide: 2,
});

export const SIDE_V2_OBJECT_FIT = Object.freeze({
  unset: 0,
  fill: 1,
  contain: 2,
  cover: 3,
  none: 4,
  scaleDown: 5,
});

/**
 * Axis-position kinds beyond the rev-0 set (0 unset / 1 keyword /
 * 2 length): kind 3 = keyword edge + offset length (CSS <position>
 * 3/4-value forms such as `right 10px`, `left 10px bottom 20px`).
 * The axis object then carries keyword = edge code (SIDE_V2_POSITION_KEYWORD)
 * plus unit/value = offset length. Offsets may themselves be linear
 * (unit 8) when they came from a percentage calc().
 */
export const SIDE_V2_AXIS_KIND = Object.freeze({
  unset: 0,
  keyword: 1,
  length: 2,
  edgeOffset: 3,
});

/** Grid track length units beyond the length-unit table (track `unit` field). */
export const SIDE_V2_GRID_TRACK_UNIT = Object.freeze({
  unset: 0,
  ...SIDE_V2_UNIT,
});

/**
 * flex-basis values that cannot live in the frozen layout length slot
 * (Rust unit tags stop at 7 = autoKeyword): carried by the textExtras
 * row instead. kind 0 = the record flex-basis word is authoritative.
 * `ch`/`linear` reuse flexBasisValue/flexBasisPxTerm like length rows.
 */
export const SIDE_V2_FLEX_BASIS_KIND = Object.freeze({
  unset: 0,
  content: 1,
  ch: 2,
  linear: 3,
});

function cloneRowValue(value, depth) {
  if (depth > 32) {
    throw new TypeError('cloneSideRow: row exceeds maximum nesting depth');
  }
  if (value === null || typeof value !== 'object') {
    return value === 0 ? 0 : value;
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = cloneRowValue(value[i], depth + 1);
    }
    return out;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = cloneRowValue(value[key], depth + 1);
  }
  return out;
}

/**
 * Deep-clone a validated side-table row into plain canonical JS objects and
 * arrays (numbers copied as-is, `-0` normalized to `+0`). The clone shares
 * no references with the input.
 */
export function cloneSideRow(row) {
  return cloneRowValue(row, 0);
}

/**
 * Create an empty side-tables container: one fresh array per table kind.
 * Rows appended with `addSideRowRuntime` are stored as canonical deep
 * copies, so later mutation of the caller's row object cannot corrupt
 * the table.
 *
 * @returns {object} tables object keyed by SIDE_TABLE_KIND
 */
export function createSideTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

// M502: CSS `clip-path` `<geometry-box>` keyword side channel for JS-side
// StyleRecord v2 rows. The UST1 clipShapes row field set is frozen
// (refBoxX/Y/W/H stay the stored fallback rect), and clip rows are interned by
// content across nodes, so the keyword cannot live on the side row. Every
// resolver entry allocates its own 128-word `Uint32Array` (`entry.styleRecordV2`),
// so the keyword rides a WeakMap keyed by that exact words instance: per-node
// identity with no cross-node collision and automatic GC when the resolver
// recomputes a new row for the next frame. Rows decoded from a kernel or
// binary UST1 stream carry no entry (default CSS border-box).
const CLIP_SHAPE_REFBOX_BY_WORDS = new WeakMap();
const CLIP_SHAPE_REFBOX_KEYWORDS = new Set([
  'border-box', 'padding-box', 'content-box', 'margin-box',
  'fill-box', 'stroke-box', 'view-box',
]);

/** Attach the explicit geometry-box keyword to a 128-word StyleRecord v2 row. */
export function setClipShapeRefBoxMeta(words, keyword) {
  if (!words || typeof words !== 'object') return false;
  if (typeof keyword !== 'string') return false;
  const low = keyword.trim().toLowerCase();
  if (!CLIP_SHAPE_REFBOX_KEYWORDS.has(low)) return false;
  CLIP_SHAPE_REFBOX_BY_WORDS.set(words, low);
  return true;
}

/** Read the geometry-box keyword attached to a StyleRecord v2 row instance. */
export function getClipShapeRefBoxMeta(words) {
  if (!words || typeof words !== 'object') return undefined;
  const value = CLIP_SHAPE_REFBOX_BY_WORDS.get(words);
  return typeof value === 'string' ? value : undefined;
}

/**
 * One shared canonical capture traversal for the exact key and the
 * fingerprint witness (M89 r2 rework for review r1 P2-2). Every object
 * property and array element is read exactly once by a caller — getters
 * see one read per leaf regardless of which consumers run afterwards —
 * and the read values are captured into a plain canonical snapshot the
 * key and fingerprint builders then consume without touching the row
 * again. The capture performs no cloning/copying: it keeps the read
 * values (numbers, strings, booleans, and the row's own containers).
 * The same depth limit and non-typed failures as the base key apply,
 * in the same traversal order.
 */
function captureSideRow(value, depth) {
  if (depth > 32) {
    throw new TypeError('addSideRowRuntime: row exceeds maximum nesting depth');
  }
  if (value === null) return null;
  if (typeof value !== 'object') {
    const t = typeof value;
    if (t === 'number' || t === 'boolean' || t === 'string') return value;
    if (t === 'undefined') return undefined;
    throw new TypeError('addSideRowRuntime: row holds a non-typed value');
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = captureSideRow(value[i], depth + 1);
    }
    return out;
  }
  const keys = Object.keys(value).sort();
  const entries = new Array(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    entries[i] = [keys[i], captureSideRow(value[keys[i]], depth + 1)];
  }
  return { __m89pairs: entries };
}

/**
 * Canonical interning key for one typed row (runtime path). Rows are
 * built by the emitter from already-validated resolver values, so the
 * key is a canonical JSON form: object keys sorted recursively, array
 * order preserved, -0 normalized to +0. Equal rows always produce the
 * same key within one tables container. Deterministic for every row
 * shape in the schema (plain objects, arrays, numbers, booleans).
 */
function sideRowRuntimeKey(value, depth) {
  if (depth > 32) {
    throw new TypeError('addSideRowRuntime: row exceeds maximum nesting depth');
  }
  // Capture form (object wrapper) vs raw form (null/number/boolean/
  // string), discriminated by the exact own-property tag the capture
  // always stamps: raw rows can never carry it because they are
  // non-objects. Object.getPrototypeOf runs on the wrapper only.
  if (value !== null && typeof value === 'object' && OWN.call(value, '__m89pairs')) {
    const entries = value.__m89pairs;
    let out = '{';
    for (let i = 0; i < entries.length; i += 1) {
      if (i > 0) out += ',';
      out += JSON.stringify(entries[i][0]) + ':' + sideRowRuntimeKey(entries[i][1], depth + 1);
    }
    return out + '}';
  }
  if (value === null) return 'n';
  const t = typeof value;
  if (t === 'number') return '#' + (value === 0 ? 0 : value);
  if (t === 'boolean') return value ? 't' : 'f';
  if (t === 'string') return 's' + JSON.stringify(value);
  // `undefined` leaves survive capture (the base key threw while
  // reading them, but only after the getter read itself already
  // happened); the key/fingerprint then throw exactly as before.
  if (t === 'undefined') throw new TypeError('addSideRowRuntime: row holds a non-typed value');
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ',';
      out += sideRowRuntimeKey(value[i], depth + 1);
    }
    return out + ']';
  }
  if (t === 'object') {
    const keys = Object.keys(value).sort();
    let out = '{';
    for (let i = 0; i < keys.length; i += 1) {
      if (i > 0) out += ',';
      out += JSON.stringify(keys[i]) + ':' + sideRowRuntimeKey(value[keys[i]], depth + 1);
    }
    return out + '}';
  }
  throw new TypeError('addSideRowRuntime: row holds a non-typed value');
}

// Cheap structural witness for a row (M89 round 2): a fixed-size
// compositional hash over the same canonical facts the key encodes —
// container kind/length, sorted-key count and per-key hash, number value,
// string length+hash — computed in the same depth-first, sorted-key,
// -0-normalized traversal as sideRowRuntimeKey. Two rows with equal
// canonical keys always fingerprint equal; unequal fingerprints are a
// proof the keys differ (the fingerprint is a pure function of the
// canonical content — any difference in kind, key set, number (+0
// canonicalized), string identity, or nested structure perturbs it).
// Collisions in the 32-bit mix can only cost an extra exact-key check,
// never a wrong answer: the witness never accepts a row on its own. It
// exists purely to keep the interning fast paths (prefix verification,
// rebuild scan) from paying an exact string-key build per row — hash
// combines are arithmetic on values instead of string concatenation.
const FP_SEED = 2166136261;
const FP_PRIME = 16777619;

function fpCombine(h, x) {
  // FNV-1a style step over one 32-bit word of input.
  return Math.imul(h ^ (x | 0), FP_PRIME);
}

function fpString(h, s) {
  // FNV-1a over UTF-16 code units; the length is folded by the caller.
  let x = h;
  for (let i = 0; i < s.length; i += 1) {
    x = Math.imul(x ^ s.charCodeAt(i), FP_PRIME);
  }
  return x;
}

const f64Scratch = new Float64Array(1);
const u32ScratchFromF64 = new Uint32Array(f64Scratch.buffer);
const NAN_CANON_LO = 0;
const NAN_CANON_HI = 0x7ff80000;

function sideRowFingerprint(value, depth) {
  if (depth > 32) {
    throw new TypeError('addSideRowRuntime: row exceeds maximum nesting depth');
  }
  if (value !== null && typeof value === 'object' && OWN.call(value, '__m89pairs')) {
    const entries = value.__m89pairs;
    let h = fpCombine(FP_SEED, 0x7b ^ entries.length);
    for (let i = 0; i < entries.length; i += 1) {
      const k = entries[i][0];
      h = fpCombine(h, fpCombine(FP_SEED, 0x6b ^ k.length) ^ fpString(FP_SEED, k));
      h = fpCombine(h, sideRowFingerprint(entries[i][1], depth + 1) ^ (h >>> 13));
    }
    return h;
  }
  if (value === null) return fpCombine(FP_SEED, 0x6e);
  const t = typeof value;
  if (t === 'number') {
    // -0 canonicalizes to +0, and every NaN canonicalizes to one fixed
    // bit pattern, exactly like the key: the key renders any NaN as
    // `#NaN` regardless of sign or payload, so the witness must not let
    // raw bits split interning identity (review r1 P2-1).
    if (value !== value) {
      u32ScratchFromF64[0] = NAN_CANON_LO;
      u32ScratchFromF64[1] = NAN_CANON_HI;
    } else {
      f64Scratch[0] = value === 0 ? 0 : value;
    }
    return fpCombine(
      fpCombine(FP_SEED, 0x23),
      u32ScratchFromF64[0] ^ Math.imul(u32ScratchFromF64[1], 0x9e3779b1),
    );
  }
  if (t === 'boolean') return fpCombine(FP_SEED, value ? 0x74 : 0x66);
  if (t === 'string') {
    return fpCombine(fpCombine(FP_SEED, 0x73 ^ value.length), fpString(FP_SEED, value));
  }
  if (t === 'undefined') throw new TypeError('addSideRowRuntime: row holds a non-typed value');
  if (Array.isArray(value)) {
    let h = fpCombine(FP_SEED, 0x5b ^ value.length);
    for (let i = 0; i < value.length; i += 1) {
      h = fpCombine(h, sideRowFingerprint(value[i], depth + 1));
    }
    return h;
  }
  if (t === 'object') {
    const keys = Object.keys(value).sort();
    let h = fpCombine(FP_SEED, 0x7b ^ keys.length);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      h = fpCombine(h, fpCombine(FP_SEED, 0x6b ^ k.length) ^ fpString(FP_SEED, k));
      h = fpCombine(h, sideRowFingerprint(value[k], depth + 1) ^ (h >>> 13));
    }
    return h;
  }
  throw new TypeError('addSideRowRuntime: row holds a non-typed value');
}

function isSideTableKindRuntime(tableKind) {
  return typeof tableKind === 'string' && Object.prototype.hasOwnProperty.call(SIDE_TABLE_INDEX, tableKind);
}

/**
 * Runtime row interning: deduplicate 'row' against the existing rows of
 * 'tables' by canonical content, append a canonical deep copy when new,
 * and return the stable 1-based u32 id (0 = none). The emitter only feeds
 * rows built from validated resolver values, so this path performs no
 * schema validation; strict callers use addSideRow in
 * style-side-tables.mjs, which validates first and delegates here.
 *
 * @param {object} tables container from createSideTables()
 * @param {*} tableKind one of SIDE_TABLE_KIND
 * @param {*} row typed row object
 * @returns {number} 1-based u32 id
 */
// Per-container interning indexes (M45): canonical row key -> 1-based id,
// one Map per table kind, kept in a WeakMap keyed by the container so the
// index lifetime follows the container and no enumerable state leaks onto
// the caller's tables object. The base linear scan remains the correctness
// oracle: an index hit is served only after the rows before it have been
// re-keyed in scan order, unguarded — so under external drift (rows
// appended/replaced/spliced or mutated in place outside
// addSideRowRuntime) a corrupt or throwing-getter earlier row throws
// exactly as base, an earlier duplicate wins, and the hit row itself is
// re-verified before its id is returned. Any mismatch falls through to
// the full scan below, which also rebuilds drifted index entries. Rows
// that no longer canonicalize at all (non-typed values, excessive nesting)
// are fail-closed: their key-computation TypeError propagates — corrupt
// tables are never silently skipped.
//
// Round 2 (M89): exact-key re-verification of prefix rows is gated by a
// cheap structural witness (sideRowFingerprint). The witness uses the
// identical traversal (sorted keys, -0 canonicalization, same failures),
// so every throw the base exact scan would produce from an earlier row
// still propagates in scan order. A witness mismatch proves the exact
// keys differ, so the exact key build is skipped; a match is always
// confirmed with the exact key before it can decide anything. Per-row
// witnesses are tracked in the same WeakMap entry (`fps`); a stored
// row whose current witness differs from its recorded one changed
// behind our back and takes the full-scan path.
//
// Rework (review-m89-contracts r1): rows are captured once by
// captureSideRow before any key/fingerprint/clone consumer runs, so a
// getter property sees exactly one read per intern call no matter
// which passes touch the row. The candidate's stored clone is built
// from that same capture, so the indexed key, the recorded witness and
// the stored row always describe one consistent content — a candidate
// whose getter flips between reads cannot make them disagree. Base-
// exactness is claimed for stable rows and for stateful getters: both
// now observe the same read counts, throw timings and resulting ids
// as the base scan (which reads each leaf once for its key and once
// more to clone an appended row — the one residual difference: an
// appended candidate's clone is built from the capture instead of a
// second live read, so a getter that throws exactly on its second
// read now succeeds and stores the first-read content where base
// would have thrown after the key matched nothing). Numbers are
// canonicalized identically in key and witness: -0 to +0, and every
// NaN (any sign or payload) to one fixed bit pattern, matching the
// key's `#NaN` rendering.
const SIDE_TABLE_INDEXES = new WeakMap();

function sideTableIndexFor(tables, tableKind) {
  let perTable = SIDE_TABLE_INDEXES.get(tables);
  if (perTable === undefined) {
    perTable = new Map();
    SIDE_TABLE_INDEXES.set(tables, perTable);
  }
  let entry = perTable.get(tableKind);
  if (entry === undefined) {
    entry = { byKey: new Map(), fps: new Map() };
    perTable.set(tableKind, entry);
  }
  return entry;
}

export function addSideRowRuntime(tables, tableKind, row) {
  if (!isSideTableKindRuntime(tableKind)) {
    throw new TypeError('addSideRowRuntime: unknown side table kind ' + String(tableKind));
  }
  if (tables === null || typeof tables !== 'object') {
    throw new TypeError('addSideRowRuntime: tables must be a side-tables container object');
  }
  const table = tables[tableKind];
  if (!Array.isArray(table)) {
    throw new TypeError('addSideRowRuntime: tables.' + tableKind + ' must be an array created by createSideTables()');
  }
  const captured = captureSideRow(row, 0);
  const key = sideRowRuntimeKey(captured, 0);
  const fp = sideRowFingerprint(captured, 0);
  const { byKey: index, fps } = sideTableIndexFor(tables, tableKind);
  const hit = index.get(key);
  if (hit !== undefined && hit >= 1 && hit <= table.length) {
    // Base-exact prefix verification: walk every row before the hit in
    // scan order, unguarded. Each prefix row is captured once; the
    // capture throws exactly where the base exact-key pass threw, and
    // only a witness-equal capture pays the exact string build — only
    // an exact match can win. A recorded witness that no longer
    // matches the row proves external drift: fall through to the
    // full scan.
    let drifted = false;
    let earlier = 0;
    for (let i = 0; i < hit - 1; i += 1) {
      const prevCaptured = captureSideRow(table[i], 0);
      const prevFp = sideRowFingerprint(prevCaptured, 0);
      const storedFp = fps.get(i + 1);
      if (storedFp !== undefined && storedFp !== prevFp) {
        drifted = true;
        break;
      }
      if (prevFp === fp && sideRowRuntimeKey(prevCaptured, 0) === key) {
        index.set(key, i + 1);
        earlier = i + 1;
        break;
      }
      if (storedFp === undefined) fps.set(i + 1, prevFp);
    }
    if (earlier) return earlier;
    if (!drifted) {
      // Re-verify the hit row itself: it must still canonicalize to the
      // same key. A caller who replaced/spliced/mutated rows behind our
      // back misses here and takes the full scan path below, exactly as
      // before this index existed.
      const hitCaptured = captureSideRow(table[hit - 1], 0);
      if (sideRowFingerprint(hitCaptured, 0) === fp && sideRowRuntimeKey(hitCaptured, 0) === key) return hit;
    }
  }
  for (let i = 0; i < table.length; i += 1) {
    const existingCaptured = captureSideRow(table[i], 0);
    const existingFp = sideRowFingerprint(existingCaptured, 0);
    if (existingFp === fp && sideRowRuntimeKey(existingCaptured, 0) === key) {
      fps.set(i + 1, existingFp);
      index.set(key, i + 1);
      return i + 1;
    }
    if (!fps.has(i + 1)) fps.set(i + 1, existingFp);
  }
  if (table.length >= SIDE_TABLES_V2_MAX_ROWS_PER_TABLE) {
    throw new RangeError('addSideRowRuntime: tables.' + tableKind + ' already holds the maximum ' + SIDE_TABLES_V2_MAX_ROWS_PER_TABLE + ' rows');
  }
  const clone = cloneSideRow(capturedFromCapture(captured));
  table.push(clone);
  index.set(key, table.length);
  fps.set(table.length, fp);
  return table.length;
}

/**
 * Materialize a captureSideRow snapshot back into a plain row object
 * for cloneSideRow. The capture's `{ __m89pairs }` wrappers become
 * plain objects in sorted-key order; leaves pass through untouched
 * (cloneSideRow then applies its own -0 normalization and detaches any
 * shared containers). Root scalars (already rejected above for the
 * runtime path, but harmless here) pass through as-is.
 */
function capturedFromCapture(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map(capturedFromCapture);
  }
  if (OWN.call(value, '__m89pairs')) {
    const out = {};
    const entries = value.__m89pairs;
    for (let i = 0; i < entries.length; i += 1) {
      out[entries[i][0]] = capturedFromCapture(entries[i][1]);
    }
    return out;
  }
  return value;
}

// StyleRecord v2 ref-word packing
// ---------------------------------------------------------------------------

const KIND_BY_REF_FIELD = Object.freeze(
  objectFromEntries(
    Object.entries(REF_FIELD_BY_KIND)
      .filter(([, field]) => field !== null)
      .map(([kind, field]) => [field, kind]),
  ),
);

/**
 * Encode one StyleRecord v2 with side-table ids packed into the ref words.
 *
 * `fields` is the ordinary typed field object for `encodeStyleRecordV2`.
 * `sideRefs` maps either a table kind (`gradients`, `shadows`, ...) or its
 * allocated `STYLE_V2_SIDE_REF` field name (`gradientTableId`, ...) to the
 * 1-based u32 id returned by `addSideRow` (0 = none). Kinds whose Rust ref
 * word (115..119) has no rev-0 JS field name may still be addressed by kind;
 * `fontFamilyTableId` has no rev-0 word at all, so a nonzero value is a
 * RangeError. Unknown keys are TypeErrors; duplicate alias+kind entries
 * must agree.
 *
 * @param {object} [fields] style fields for encodeStyleRecordV2
 * @param {object} [sideRefs] kind/field-name -> u32 side-table id
 * @returns {Uint32Array} 128-word StyleRecord v2
 */
export function buildStyleRecordV2WithSideRefs(fields, sideRefs) {
  const recordFields = fields === undefined ? {} : fields;
  const refs = sideRefs === undefined ? {} : sideRefs;
  if (!isPlainRecord(refs)) {
    throw new TypeError('buildStyleRecordV2WithSideRefs: sideRefs must be a plain object');
  }
  const resolved = new Map();
  for (const key of Object.keys(refs)) {
    let kind = null;
    if (isKnownTableKind(key)) {
      kind = key;
    } else if (OWN.call(KIND_BY_REF_FIELD, key)) {
      kind = KIND_BY_REF_FIELD[key];
    } else if (key === 'fontFamilyTableId') {
      const value = refs[key];
      if (typeof value !== 'number') {
        throw new TypeError('buildStyleRecordV2WithSideRefs: fontFamilyTableId must be a u32 id');
      }
      if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
        throw new RangeError('buildStyleRecordV2WithSideRefs: fontFamilyTableId must be a u32 id');
      }
      if (value !== 0) {
        throw new RangeError('buildStyleRecordV2WithSideRefs: fontFamilyTableId has no rev-0 ref word (STYLE_V2_SIDE_REF.fontFamilyTableId is null)');
      }
      continue;
    } else {
      throw new TypeError(`buildStyleRecordV2WithSideRefs: unknown side ref "${key}"`);
    }
    const value = refs[key];
    if (typeof value !== 'number') {
      throw new TypeError(`buildStyleRecordV2WithSideRefs: ${key} must be a u32 id`);
    }
    if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
      throw new RangeError(`buildStyleRecordV2WithSideRefs: ${key} must be a u32 id`);
    }
    if (resolved.has(kind) && resolved.get(kind) !== value) {
      throw new TypeError(`buildStyleRecordV2WithSideRefs: conflicting ids for table "${kind}"`);
    }
    resolved.set(kind, value);
  }
  const record = encodeStyleRecordV2(recordFields);
  for (const [kind, value] of resolved) {
    record[SIDE_TABLE_REF_WORD[kind]] = value >>> 0;
  }
  return record;
}

/**
 * Rust `typed_style_v2` paint/font word indices (`TYPED_STYLE_WORD_*` in
 * `crates/audit-layout-kernel/src/style.rs`). The JS layout encoder never
 * exposes these; the emitter layers the finite f32 paint payload words
 * (89..106) onto the layout record exactly at the Rust constant indices.
 * Enum words 86..88 and 107 have no keyword table in the merged contract.
 */
export const STYLE_V2_PAINT_WORD = Object.freeze({
  BORDER_STYLE: 86,
  VISIBILITY: 87,
  POINTER_EVENTS: 88,
  BACKGROUND_COLOR_R: 89,
  BACKGROUND_COLOR_G: 90,
  BACKGROUND_COLOR_B: 91,
  BACKGROUND_COLOR_A: 92,
  COLOR_R: 93,
  COLOR_G: 94,
  COLOR_B: 95,
  COLOR_A: 96,
  BORDER_COLOR_R: 97,
  BORDER_COLOR_G: 98,
  BORDER_COLOR_B: 99,
  BORDER_COLOR_A: 100,
  BORDER_RADIUS_TOP_LEFT: 101,
  BORDER_RADIUS_TOP_RIGHT: 102,
  BORDER_RADIUS_BOTTOM_RIGHT: 103,
  BORDER_RADIUS_BOTTOM_LEFT: 104,
  LETTER_SPACING: 105,
  FONT_WEIGHT: 106,
  TEXT_TRANSFORM: 107,
});

const STYLE_V2_TABLES_STATE = new WeakMap();

export function styleRecordV2TablesState(tables) {
  let state = STYLE_V2_TABLES_STATE.get(tables);
  if (state === undefined) {
    state = {
      resources: new Map(),
      fontFamilies: new Map(),
      keyframes: new Map(),
      properties: new Map(),
      gridLineNames: new Map(),
    };
    STYLE_V2_TABLES_STATE.set(tables, state);
  }
  return state;
}

/**
 * Return the live string→u32 interner attached to a side-tables container
 * (`createSideTables()`). Ids start at 1; 0 means none. The interner is
 * external to the emitted records and side tables (which carry ids only).
 *
 * @param {object} tables side-tables container
 * @returns {{resources:Map<string,number>, fontFamilies:Map<string,number>, keyframes:Map<string,number>, properties:Map<string,number>, gridLineNames:Map<string,number>}}
 */
export function getStyleRecordV2Interner(tables) {
  if (!tables || typeof tables !== 'object') {
    throw new TypeError('getStyleRecordV2Interner: tables must be a side-tables container');
  }
  return styleRecordV2TablesState(tables);
}

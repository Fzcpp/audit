/**
 * StyleRecord v2 canonical JS encoder: 128 u32 words = 512 B per record.
 *
 * Single source of truth on the Rust side is
 * `crates/audit-layout-kernel/src/style.rs` `pub mod typed_style_v2`
 * (`TYPED_STYLE_STRIDE_WORDS = 128`, `TYPED_STYLE_SCHEMA_REV = 0`,
 * `TYPED_STYLE_LAYOUT_WORDS = 86`, decoder `style_from_typed_words`).
 * This module is a pure JS leaf: zero imports, zero Node built-ins or host
 * globals, safe to bundle for browser and WeChat mini-game builds. The cross-language
 * parity test (`test/air-contracts/style-record-v2.test.mjs`) parses the
 * committed Rust source text and pins every constant below to it.
 *
 * Word 0..85 (STYLE_RECORD_V2_LAYOUT_WORDS = 86 words) are the only words
 * `style_from_typed_words` reads:
 *   - word 0: schema rev (STYLE_RECORD_V2_SCHEMA_REV = 0 for the rev0 records
 *     this encoder emits; STYLE_RECORD_V2_SCHEMA_REV_V1 = 1 is the M112 rev1
 *     contract described below);
 *   - enum words (1..6, 57, 58, 67..72, 79, 80, 85): Rust keyword table index,
 *     0 = unset sentinel (`""`);
 *   - length slots (26 pairs): `*_UNIT` tag (STYLE_V2_UNIT) + `*_VALUE` word
 *     holding IEEE-754 f32 bits; unit tag 0 emits no entry, tag 7 is the
 *     literal `auto` keyword and is only valid on auto-capable slots;
 *   - scalar slots (`flexGrow`, `flexShrink`, `fontSize`, `opacity`): kind 0
 *     unset / kind 1 value + f32 bits;
 *   - `order`: kind 0 unset / kind 1 + i32 two's-complement bits;
 *   - `aspectRatio`: kind 0 auto/unset / kind 1 ratio + f32 bits;
 *   - `lineHeight`: kind 0 unset / 1 unitless / 2 px / 3 normal + f32 bits;
 *   - `zIndex`: kind 0 unset / 1 integer (i32 bits) / 2 auto.
 *
 * Encoding conventions matching Rust bit-for-bit:
 *   - Every f32 payload is stored as IEEE-754 f32 bits; values are rounded to
 *     f32 (`Math.fround`) and non-finite inputs (NaN/±Inf or f32 overflow)
 *     are rejected because Rust rejects any non-finite payload with
 *     `NonFiniteF32`. `-0` is canonicalized to `+0` bits, matching Rust's
 *     `push_f32_decimal` normalization (`-0.0` prints as `0`).
 *   - i32 payloads (`order`, `zIndex`) are stored as `value >>> 0`, the exact
 *     two's-complement bit pattern Rust reads back with `words[i] as i32`.
 *   - Word 0 is always written as STYLE_RECORD_V2_SCHEMA_REV (rev 0).
 *   - All-zero `[0u32; 128]` decodes in Rust to the same `CompiledStyle` as
 *     the empty JSON style `{}`; `encodeStyleRecordV2({})` is that all-zero
 *     record. Words 86..127 (paint/font fields 86..107, side-table refs
 *     108..119, reserved-zero 120..127 in rev 0) are ignored by the Rust
 *     layout decoder and are always emitted as 0 by this encoder.
 *
 * Schema rev 1 (M112 contract; this encoder still emits rev 0 records):
 *   - word 0: STYLE_RECORD_V2_SCHEMA_REV_V1 (1);
 *   - word 120: displayOverride enum (0 = unset; 1..21 = keyword table
 *     STYLE_V2_REV1_DISPLAY_OVERRIDE, matching Rust SIDE_DISPLAY_*);
 *   - word 121: textOverflow enum (0 = unset, 1 = clip, 2 = ellipsis);
 *   - word 122: verticalAlign numeric unit (0 = none, 1 px, 2 %, 3 em,
 *     4 rem, 5 vw, 6 vh);
 *   - word 123: verticalAlign numeric value f32 bits (must be 0 when unit is
 *     0, and finite when unit is non-zero);
 *   - word 124: fontChainId u32 (0 = unset);
 *   - word 125: transformPctFlags u32 (subset of STYLE_V2_REV1_TRANSFORM_PCT.mask);
 *   - words 126..127: reserved zero.
 * Words 0..119 keep the exact rev0 layout/paint/ref semantics. Rev0 records
 * must keep words 120..127 zero. `decodeStyleRecordV2Strict` accepts rev0 and
 * rev1 records fail-closed: rev0 rejects nonzero 120..127; rev1 checks
 * reserved 126..127 zero, enum ranges, verticalAlign unit/value consistency,
 * transformPctFlags mask (and optional expected derivation), and an optional
 * fontChainId registry bound.
 *
 * Length input grammar (`width`, `marginTop`, `flexBasis`, ...):
 *   - `undefined` / `null` -> unit tag 0 (unset), value word 0;
 *   - `"auto"` -> unit tag 7 literal `auto` (auto-capable slots only; other
 *     slots reject it like Rust `UnitNotAllowed`);
 *   - `"none"` -> unit tag 0 (CSS initial `none`, e.g. max-width);
 *   - finite number -> unit tag 1 (`px`) + f32 bits;
 *   - `{ value, unit }` where `unit` defaults to `"px"` and is one of
 *     `"px"`, `"%"` / `"percent"`, `"em"`, `"rem"`, `"vw"`, `"vh"`,
 *     `"auto"` (auto-capable only), `"none"`.
 *
 * `lineHeight` input grammar: finite number or `"1.5"` / `{ value, unit:
 * "unitless" }` -> kind 1; `"24px"` / `{ value, unit: "px" }` -> kind 2;
 * `"normal"` / `{ unit: "normal" }` -> kind 3 (value word 0).
 *
 * `zIndex` input grammar: integer -> kind 1 + i32 bits; `"auto"` -> kind 2.
 * `aspectRatio` input grammar: finite number -> kind 1 + f32 bits; `"auto"`
 * -> kind 0. `order` input grammar: 32-bit integer -> kind 1 + i32 bits.
 *
 * Any key outside the 51 Rust-decoded style fields is rejected (`TypeError`),
 * so fields Rust does not decode (e.g. `letterSpacing`, word 105 in the
 * ignored font region) never silently vanish into a record.
 */

export const STYLE_RECORD_V2_SCHEMA_REV = 0;
export const STYLE_RECORD_V2_STRIDE_WORDS = 128;
export const STYLE_RECORD_V2_LAYOUT_WORDS = 86;

/**
 * Layout-decoded word indices (0..85), mirroring
 * `TYPED_STYLE_WORD_*` constants that `style_from_typed_words` actually reads.
 * Paint/font words 86..107, side-table ref words 108..119 and reserved-zero
 * words 120..127 are deliberately absent (see `STYLE_V2_SIDE_REF`).
 */
export const STYLE_V2_WORD = Object.freeze({
  SCHEMA_REV: 0,
  DISPLAY: 1,
  POSITION: 2,
  BOX_SIZING: 3,
  OVERFLOW: 4,
  OVERFLOW_X: 5,
  OVERFLOW_Y: 6,
  WIDTH_UNIT: 7,
  WIDTH_VALUE: 8,
  HEIGHT_UNIT: 9,
  HEIGHT_VALUE: 10,
  MIN_WIDTH_UNIT: 11,
  MIN_WIDTH_VALUE: 12,
  MAX_WIDTH_UNIT: 13,
  MAX_WIDTH_VALUE: 14,
  MIN_HEIGHT_UNIT: 15,
  MIN_HEIGHT_VALUE: 16,
  MAX_HEIGHT_UNIT: 17,
  MAX_HEIGHT_VALUE: 18,
  MARGIN_TOP_UNIT: 19,
  MARGIN_TOP_VALUE: 20,
  MARGIN_RIGHT_UNIT: 21,
  MARGIN_RIGHT_VALUE: 22,
  MARGIN_BOTTOM_UNIT: 23,
  MARGIN_BOTTOM_VALUE: 24,
  MARGIN_LEFT_UNIT: 25,
  MARGIN_LEFT_VALUE: 26,
  PADDING_TOP_UNIT: 27,
  PADDING_TOP_VALUE: 28,
  PADDING_RIGHT_UNIT: 29,
  PADDING_RIGHT_VALUE: 30,
  PADDING_BOTTOM_UNIT: 31,
  PADDING_BOTTOM_VALUE: 32,
  PADDING_LEFT_UNIT: 33,
  PADDING_LEFT_VALUE: 34,
  BORDER_TOP_WIDTH_UNIT: 35,
  BORDER_TOP_WIDTH_VALUE: 36,
  BORDER_RIGHT_WIDTH_UNIT: 37,
  BORDER_RIGHT_WIDTH_VALUE: 38,
  BORDER_BOTTOM_WIDTH_UNIT: 39,
  BORDER_BOTTOM_WIDTH_VALUE: 40,
  BORDER_LEFT_WIDTH_UNIT: 41,
  BORDER_LEFT_WIDTH_VALUE: 42,
  TOP_UNIT: 43,
  TOP_VALUE: 44,
  RIGHT_UNIT: 45,
  RIGHT_VALUE: 46,
  BOTTOM_UNIT: 47,
  BOTTOM_VALUE: 48,
  LEFT_UNIT: 49,
  LEFT_VALUE: 50,
  ROW_GAP_UNIT: 51,
  ROW_GAP_VALUE: 52,
  COLUMN_GAP_UNIT: 53,
  COLUMN_GAP_VALUE: 54,
  GAP_UNIT: 55,
  GAP_VALUE: 56,
  FLEX_DIRECTION: 57,
  FLEX_WRAP: 58,
  FLEX_GROW_KIND: 59,
  FLEX_GROW_VALUE: 60,
  FLEX_SHRINK_KIND: 61,
  FLEX_SHRINK_VALUE: 62,
  FLEX_BASIS_UNIT: 63,
  FLEX_BASIS_VALUE: 64,
  ORDER_KIND: 65,
  ORDER_VALUE: 66,
  JUSTIFY_CONTENT: 67,
  ALIGN_ITEMS: 68,
  ALIGN_SELF: 69,
  ALIGN_CONTENT: 70,
  JUSTIFY_ITEMS: 71,
  JUSTIFY_SELF: 72,
  ASPECT_RATIO_KIND: 73,
  ASPECT_RATIO_VALUE: 74,
  FONT_SIZE_KIND: 75,
  FONT_SIZE_VALUE: 76,
  LINE_HEIGHT_KIND: 77,
  LINE_HEIGHT_VALUE: 78,
  TEXT_ALIGN: 79,
  WHITE_SPACE: 80,
  Z_INDEX_KIND: 81,
  Z_INDEX_VALUE: 82,
  OPACITY_KIND: 83,
  OPACITY_VALUE: 84,
  VERTICAL_ALIGN: 85,
});

/**
 * Length slot unit tags, mirroring `TYPED_STYLE_UNIT_*`:
 * `autoNone` (0) = auto/none/unset (no entry emitted), `autoKeyword` (7) =
 * literal `auto` keyword (auto-capable slots only).
 */
export const STYLE_V2_UNIT = Object.freeze({
  autoNone: 0,
  px: 1,
  percent: 2,
  em: 3,
  rem: 4,
  vw: 5,
  vh: 6,
  autoKeyword: 7,
});

/**
 * Enum keyword tables, keyed by enum name -> CSS keyword -> code.
 * Each code is the exact index in the matching Rust `TYPED_STYLE_*_KEYWORDS`
 * table; index 0 (`""`) is the unset sentinel and is not listed here
 * (undefined / null / `""` input encodes to 0).
 */
export const STYLE_V2_ENUM = Object.freeze({
  display: Object.freeze({
    none: 1,
    block: 2,
    inline: 3,
    'inline-block': 4,
    flex: 5,
    'inline-flex': 6,
    grid: 7,
    'inline-grid': 8,
    table: 9,
    'list-item': 10,
    contents: 11,
    'inline-table': 12,
    'table-cell': 13,
    'flow-root': 14,
  }),
  position: Object.freeze({
    static: 1,
    relative: 2,
    absolute: 3,
    fixed: 4,
    sticky: 5,
  }),
  boxSizing: Object.freeze({
    'content-box': 1,
    'border-box': 2,
  }),
  overflow: Object.freeze({
    visible: 1,
    hidden: 2,
    scroll: 3,
    auto: 4,
    clip: 5,
  }),
  flexDirection: Object.freeze({
    row: 1,
    'row-reverse': 2,
    column: 3,
    'column-reverse': 4,
  }),
  flexWrap: Object.freeze({
    nowrap: 1,
    wrap: 2,
    'wrap-reverse': 3,
  }),
  alignment: Object.freeze({
    stretch: 1,
    'flex-start': 2,
    'flex-end': 3,
    center: 4,
    baseline: 5,
    start: 6,
    end: 7,
    normal: 8,
    auto: 9,
    'space-between': 10,
    'space-around': 11,
    'space-evenly': 12,
    left: 13,
    right: 14,
    'flow-start': 15,
    'flow-end': 16,
    'safe center': 17,
    'unsafe center': 18,
    'self-start': 19,
    'self-end': 20,
    top: 21,
    bottom: 22,
  }),
  textAlign: Object.freeze({
    left: 1,
    right: 2,
    center: 3,
    justify: 4,
    start: 5,
    end: 6,
    '-webkit-center': 7,
    'match-parent': 8,
    'justify-all': 9,
  }),
  whiteSpace: Object.freeze({
    normal: 1,
    nowrap: 2,
    pre: 3,
    'pre-wrap': 4,
    'pre-line': 5,
    'break-spaces': 6,
  }),
  verticalAlign: Object.freeze({
    baseline: 1,
    middle: 2,
    top: 3,
    bottom: 4,
    'text-top': 5,
    'text-bottom': 6,
    sub: 7,
    super: 8,
  }),
});

/**
 * Kind-word codes, mirroring `TYPED_STYLE_*_KIND_*` constants.
 */
export const STYLE_V2_KIND = Object.freeze({
  scalar: Object.freeze({
    unset: 0,
    value: 1,
  }),
  lineHeight: Object.freeze({
    unset: 0,
    unitless: 1,
    px: 2,
    normal: 3,
  }),
  order: Object.freeze({
    unset: 0,
    integer: 1,
  }),
  aspectRatio: Object.freeze({
    unset: 0,
    ratio: 1,
  }),
  zIndex: Object.freeze({
    unset: 0,
    integer: 1,
    auto: 2,
  }),
});

/**
 * Reserved side-table ref word slots (u32 word index, 0 = no side-table entry).
 *
 * Separate namespace from `STYLE_V2_WORD`: `style_from_typed_words` does not
 * read these ref words for layout today; they are reserved for ABI v2
 * side-table wiring. Rust `typed_style_v2` declares matching ref word
 * constants for words 108..119 (12 tables: gradients, shadows, transforms,
 * clipShapes, filters, backdropFilters, bgLayers, gridTracks, animations,
 * textStroke, tableStyle, images); the seven allocated entries below reuse
 * those exact Rust word indices (108..114) so JS and Rust cannot drift.
 * Words 115..119 have no JS field name in rev 0 but carry the remaining five
 * tables: 115 gridTracks, 116 animations and 118 tableStyles are host-owned
 * words (the adapter staging normalizer strips/ignores them before kernel
 * staging; their rows stay in the host side-tables container), while 117
 * textExtras and 119 images are render-paint words. Word 119 is emitted only
 * when paint-relevant: a real single image url, non-default `object-fit`
 * (not `fill`) or non-default `object-position` (not `50% 50%` / center);
 * shadow/transform/clip/filter/text-extra/animation relevance alone keeps
 * word 119 == 0 (the render-plan kernel maps a non-zero word 119 to
 * FEATURE_IMAGES 12 and fails closed). A staging normalizer must never drop
 * any render-paint word (108..114, 117, 119). See
 * `SIDE_TABLE_RENDER_PAINT_WORDS` / `SIDE_TABLE_HOST_OWNED_WORDS` in
 * `style-side-tables-core.mjs`.
 * Words 120..127 are reserved-zero in schema rev 0 (`ReservedWordNonZero` if
 * non-zero), and 108..119 are fully assigned by Rust, so there is no
 * non-colliding rev-0 word for `fontFamilyTableId`: it is `null`
 * (unallocated) until a schema rev bump adds a Rust ref constant. This
 * encoder always emits 0 for every word 86..127 (`0 = none`).
 */
export const STYLE_V2_SIDE_REF = Object.freeze({
  gradientTableId: 108,
  shadowTableId: 109,
  transformTableId: 110,
  clipShapeId: 111,
  filterChainId: 112,
  backdropFilterChainId: 113,
  backgroundLayersId: 114,
  fontFamilyTableId: null,
});

/**
 * Schema rev 1 (M112) extension words 120..125. Words 126..127 stay reserved
 * zero in rev 1, while rev 0 records must keep all of 120..127 zero.
 */
export const STYLE_RECORD_V2_SCHEMA_REV_V1 = 1;
export const STYLE_RECORD_V2_SUPPORTED_SCHEMA_REVS = Object.freeze([
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
]);
export const STYLE_V2_REV0_RESERVED_WORDS = Object.freeze([120, 121, 122, 123, 124, 125, 126, 127]);
export const STYLE_V2_REV1_RESERVED_WORDS = Object.freeze([126, 127]);
export const STYLE_V2_REV1_WORD = Object.freeze({
  DISPLAY_OVERRIDE: 120,
  TEXT_OVERFLOW: 121,
  VERTICAL_ALIGN_UNIT: 122,
  VERTICAL_ALIGN_VALUE: 123,
  FONT_CHAIN_ID: 124,
  TRANSFORM_PCT_FLAGS: 125,
});

/**
 * Rev1 word 120 displayOverride enum, mirroring Rust `SIDE_DISPLAY_*`
 * (`crates/audit-layout-kernel/src/layout/side_tables.rs`). Code 0 is the
 * unset sentinel (no override) and is not a keyword.
 */
export const STYLE_V2_REV1_DISPLAY_OVERRIDE = Object.freeze({
  none: 1,
  block: 2,
  inline: 3,
  'inline-block': 4,
  flex: 5,
  'inline-flex': 6,
  grid: 7,
  'inline-grid': 8,
  table: 9,
  'inline-table': 10,
  'list-item': 11,
  contents: 12,
  'flow-root': 13,
  'table-row': 14,
  'table-row-group': 15,
  'table-header-group': 16,
  'table-footer-group': 17,
  'table-caption': 18,
  'table-column': 19,
  'table-column-group': 20,
  'table-cell': 21,
});

/** Rev1 word 121 textOverflow enum (0 = unset sentinel, not listed). */
export const STYLE_V2_REV1_TEXT_OVERFLOW = Object.freeze({
  clip: 1,
  ellipsis: 2,
});

/** Rev1 words 122/123 vertical-align numeric unit tags (0 = none/unset). */
export const STYLE_V2_REV1_VERTICAL_ALIGN_UNIT = Object.freeze({
  none: 0,
  px: 1,
  percent: 2,
  em: 3,
  rem: 4,
  vw: 5,
  vh: 6,
});

/** Rev1 word 125 transformPctFlags bits, mirroring Rust `TRANSFORM_PCT_*`. */
export const STYLE_V2_REV1_TRANSFORM_PCT = Object.freeze({
  translateX: 1,
  translateY: 2,
  scaleX: 4,
  scaleY: 8,
  mask: 15,
});

const OWN = Object.prototype.hasOwnProperty;

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32Word(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`encodeStyleRecordV2: ${field} must be a finite number`);
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new RangeError(`encodeStyleRecordV2: ${field} value ${value} overflows f32`);
  }
  f32Scratch[0] = rounded === 0 ? 0 : rounded;
  return u32Scratch[0];
}

function i32Word(value, field) {
  if (typeof value !== 'number') {
    throw new TypeError(`encodeStyleRecordV2: ${field} must be a 32-bit integer`);
  }
  if (!Number.isInteger(value) || value < INT32_MIN || value > INT32_MAX) {
    throw new RangeError(`encodeStyleRecordV2: ${field} must be a 32-bit integer`);
  }
  return value >>> 0;
}

const LENGTH_UNIT_CODES = Object.freeze({
  px: STYLE_V2_UNIT.px,
  '%': STYLE_V2_UNIT.percent,
  percent: STYLE_V2_UNIT.percent,
  em: STYLE_V2_UNIT.em,
  rem: STYLE_V2_UNIT.rem,
  vw: STYLE_V2_UNIT.vw,
  vh: STYLE_V2_UNIT.vh,
});

const LENGTH_SLOTS = Object.freeze([
  Object.freeze({ field: 'width', unitWord: STYLE_V2_WORD.WIDTH_UNIT, valueWord: STYLE_V2_WORD.WIDTH_VALUE, allowAuto: true }),
  Object.freeze({ field: 'height', unitWord: STYLE_V2_WORD.HEIGHT_UNIT, valueWord: STYLE_V2_WORD.HEIGHT_VALUE, allowAuto: true }),
  Object.freeze({ field: 'minWidth', unitWord: STYLE_V2_WORD.MIN_WIDTH_UNIT, valueWord: STYLE_V2_WORD.MIN_WIDTH_VALUE, allowAuto: true }),
  Object.freeze({ field: 'maxWidth', unitWord: STYLE_V2_WORD.MAX_WIDTH_UNIT, valueWord: STYLE_V2_WORD.MAX_WIDTH_VALUE, allowAuto: false }),
  Object.freeze({ field: 'minHeight', unitWord: STYLE_V2_WORD.MIN_HEIGHT_UNIT, valueWord: STYLE_V2_WORD.MIN_HEIGHT_VALUE, allowAuto: true }),
  Object.freeze({ field: 'maxHeight', unitWord: STYLE_V2_WORD.MAX_HEIGHT_UNIT, valueWord: STYLE_V2_WORD.MAX_HEIGHT_VALUE, allowAuto: false }),
  Object.freeze({ field: 'marginTop', unitWord: STYLE_V2_WORD.MARGIN_TOP_UNIT, valueWord: STYLE_V2_WORD.MARGIN_TOP_VALUE, allowAuto: true }),
  Object.freeze({ field: 'marginRight', unitWord: STYLE_V2_WORD.MARGIN_RIGHT_UNIT, valueWord: STYLE_V2_WORD.MARGIN_RIGHT_VALUE, allowAuto: true }),
  Object.freeze({ field: 'marginBottom', unitWord: STYLE_V2_WORD.MARGIN_BOTTOM_UNIT, valueWord: STYLE_V2_WORD.MARGIN_BOTTOM_VALUE, allowAuto: true }),
  Object.freeze({ field: 'marginLeft', unitWord: STYLE_V2_WORD.MARGIN_LEFT_UNIT, valueWord: STYLE_V2_WORD.MARGIN_LEFT_VALUE, allowAuto: true }),
  Object.freeze({ field: 'paddingTop', unitWord: STYLE_V2_WORD.PADDING_TOP_UNIT, valueWord: STYLE_V2_WORD.PADDING_TOP_VALUE, allowAuto: false }),
  Object.freeze({ field: 'paddingRight', unitWord: STYLE_V2_WORD.PADDING_RIGHT_UNIT, valueWord: STYLE_V2_WORD.PADDING_RIGHT_VALUE, allowAuto: false }),
  Object.freeze({ field: 'paddingBottom', unitWord: STYLE_V2_WORD.PADDING_BOTTOM_UNIT, valueWord: STYLE_V2_WORD.PADDING_BOTTOM_VALUE, allowAuto: false }),
  Object.freeze({ field: 'paddingLeft', unitWord: STYLE_V2_WORD.PADDING_LEFT_UNIT, valueWord: STYLE_V2_WORD.PADDING_LEFT_VALUE, allowAuto: false }),
  Object.freeze({ field: 'borderTopWidth', unitWord: STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, valueWord: STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE, allowAuto: false }),
  Object.freeze({ field: 'borderRightWidth', unitWord: STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, valueWord: STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE, allowAuto: false }),
  Object.freeze({ field: 'borderBottomWidth', unitWord: STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, valueWord: STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE, allowAuto: false }),
  Object.freeze({ field: 'borderLeftWidth', unitWord: STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, valueWord: STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE, allowAuto: false }),
  Object.freeze({ field: 'top', unitWord: STYLE_V2_WORD.TOP_UNIT, valueWord: STYLE_V2_WORD.TOP_VALUE, allowAuto: true }),
  Object.freeze({ field: 'right', unitWord: STYLE_V2_WORD.RIGHT_UNIT, valueWord: STYLE_V2_WORD.RIGHT_VALUE, allowAuto: true }),
  Object.freeze({ field: 'bottom', unitWord: STYLE_V2_WORD.BOTTOM_UNIT, valueWord: STYLE_V2_WORD.BOTTOM_VALUE, allowAuto: true }),
  Object.freeze({ field: 'left', unitWord: STYLE_V2_WORD.LEFT_UNIT, valueWord: STYLE_V2_WORD.LEFT_VALUE, allowAuto: true }),
  Object.freeze({ field: 'rowGap', unitWord: STYLE_V2_WORD.ROW_GAP_UNIT, valueWord: STYLE_V2_WORD.ROW_GAP_VALUE, allowAuto: false }),
  Object.freeze({ field: 'columnGap', unitWord: STYLE_V2_WORD.COLUMN_GAP_UNIT, valueWord: STYLE_V2_WORD.COLUMN_GAP_VALUE, allowAuto: false }),
  Object.freeze({ field: 'gap', unitWord: STYLE_V2_WORD.GAP_UNIT, valueWord: STYLE_V2_WORD.GAP_VALUE, allowAuto: false }),
  Object.freeze({ field: 'flexBasis', unitWord: STYLE_V2_WORD.FLEX_BASIS_UNIT, valueWord: STYLE_V2_WORD.FLEX_BASIS_VALUE, allowAuto: true }),
]);

const ENUM_SLOTS = Object.freeze([
  Object.freeze({ field: 'display', word: STYLE_V2_WORD.DISPLAY, table: STYLE_V2_ENUM.display }),
  Object.freeze({ field: 'position', word: STYLE_V2_WORD.POSITION, table: STYLE_V2_ENUM.position }),
  Object.freeze({ field: 'boxSizing', word: STYLE_V2_WORD.BOX_SIZING, table: STYLE_V2_ENUM.boxSizing }),
  Object.freeze({ field: 'overflow', word: STYLE_V2_WORD.OVERFLOW, table: STYLE_V2_ENUM.overflow }),
  Object.freeze({ field: 'overflowX', word: STYLE_V2_WORD.OVERFLOW_X, table: STYLE_V2_ENUM.overflow }),
  Object.freeze({ field: 'overflowY', word: STYLE_V2_WORD.OVERFLOW_Y, table: STYLE_V2_ENUM.overflow }),
  Object.freeze({ field: 'flexDirection', word: STYLE_V2_WORD.FLEX_DIRECTION, table: STYLE_V2_ENUM.flexDirection }),
  Object.freeze({ field: 'flexWrap', word: STYLE_V2_WORD.FLEX_WRAP, table: STYLE_V2_ENUM.flexWrap }),
  Object.freeze({ field: 'justifyContent', word: STYLE_V2_WORD.JUSTIFY_CONTENT, table: STYLE_V2_ENUM.alignment }),
  Object.freeze({ field: 'alignItems', word: STYLE_V2_WORD.ALIGN_ITEMS, table: STYLE_V2_ENUM.alignment }),
  Object.freeze({ field: 'alignSelf', word: STYLE_V2_WORD.ALIGN_SELF, table: STYLE_V2_ENUM.alignment }),
  Object.freeze({ field: 'alignContent', word: STYLE_V2_WORD.ALIGN_CONTENT, table: STYLE_V2_ENUM.alignment }),
  Object.freeze({ field: 'justifyItems', word: STYLE_V2_WORD.JUSTIFY_ITEMS, table: STYLE_V2_ENUM.alignment }),
  Object.freeze({ field: 'justifySelf', word: STYLE_V2_WORD.JUSTIFY_SELF, table: STYLE_V2_ENUM.alignment }),
  Object.freeze({ field: 'textAlign', word: STYLE_V2_WORD.TEXT_ALIGN, table: STYLE_V2_ENUM.textAlign }),
  Object.freeze({ field: 'whiteSpace', word: STYLE_V2_WORD.WHITE_SPACE, table: STYLE_V2_ENUM.whiteSpace }),
  Object.freeze({ field: 'verticalAlign', word: STYLE_V2_WORD.VERTICAL_ALIGN, table: STYLE_V2_ENUM.verticalAlign }),
]);

const SCALAR_SLOTS = Object.freeze([
  Object.freeze({ field: 'flexGrow', kindWord: STYLE_V2_WORD.FLEX_GROW_KIND, valueWord: STYLE_V2_WORD.FLEX_GROW_VALUE }),
  Object.freeze({ field: 'flexShrink', kindWord: STYLE_V2_WORD.FLEX_SHRINK_KIND, valueWord: STYLE_V2_WORD.FLEX_SHRINK_VALUE }),
  Object.freeze({ field: 'fontSize', kindWord: STYLE_V2_WORD.FONT_SIZE_KIND, valueWord: STYLE_V2_WORD.FONT_SIZE_VALUE }),
  Object.freeze({ field: 'opacity', kindWord: STYLE_V2_WORD.OPACITY_KIND, valueWord: STYLE_V2_WORD.OPACITY_VALUE }),
]);

const KNOWN_FIELDS = new Set();
for (const slot of LENGTH_SLOTS) KNOWN_FIELDS.add(slot.field);
for (const slot of ENUM_SLOTS) KNOWN_FIELDS.add(slot.field);
for (const slot of SCALAR_SLOTS) KNOWN_FIELDS.add(slot.field);
for (const name of ['order', 'aspectRatio', 'lineHeight', 'zIndex']) KNOWN_FIELDS.add(name);

const LINE_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const LINE_PX_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)px$/;

// Exact fast trim (M89 round 2): String.prototype.trim copies the string
// on every slot (26 length + 17 enum trims per record), even though
// resolver-emitted tokens are almost always already exact. The scan
// below returns the input unchanged when the first and last code units
// are not trim-strippable (ECMAScript WhiteSpace + LineTerminator: the
// characters trim removes — the regex's `\s` class plus U+FEFF, which
// `\s` already includes in ECMAScript), and only then allocates via the
// native trim. The fast path therefore accepts/rejects exactly the
// same strings as trim: a string whose edges trim would strip falls
// back to trim, and no other string can differ. Empty strings return
// '' (trim of '' is '').
const TRIM_EDGE_RE = /^[\s\uFEFF]|[\s\uFEFF]$/;

function trimToken(s) {
  if (s.length === 0) return s;
  if (!TRIM_EDGE_RE.test(s)) return s;
  return s.trim();
}

function writeLength(out, offset, slot, raw) {
  if (raw === undefined || raw === null) return;
  const unitIndex = offset + slot.unitWord;
  const valueIndex = offset + slot.valueWord;
  if (typeof raw === 'string') {
    const token = trimToken(raw);
    if (token === 'none') return;
    if (token === 'auto') {
      if (!slot.allowAuto) {
        throw new RangeError(`encodeStyleRecordV2: ${slot.field}: unit "auto" is not allowed on this slot`);
      }
      out[unitIndex] = STYLE_V2_UNIT.autoKeyword;
      return;
    }
    throw new TypeError(`encodeStyleRecordV2: ${slot.field}: string length must be "auto" or "none"; use { value, unit }`);
  }
  if (typeof raw === 'number') {
    out[unitIndex] = STYLE_V2_UNIT.px;
    out[valueIndex] = f32Word(raw, slot.field);
    return;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const unit = raw.unit === undefined ? 'px' : raw.unit;
    if (typeof unit !== 'string') {
      throw new TypeError(`encodeStyleRecordV2: ${slot.field}: unit must be a string`);
    }
    const token = trimToken(unit);
    if (token === 'auto') {
      if (!slot.allowAuto) {
        throw new RangeError(`encodeStyleRecordV2: ${slot.field}: unit "auto" is not allowed on this slot`);
      }
      out[unitIndex] = STYLE_V2_UNIT.autoKeyword;
      return;
    }
    if (token === 'none') return;
    const code = OWN.call(LENGTH_UNIT_CODES, token) ? LENGTH_UNIT_CODES[token] : undefined;
    if (code === undefined) {
      throw new RangeError(`encodeStyleRecordV2: ${slot.field}: unknown length unit "${unit}"`);
    }
    out[unitIndex] = code;
    out[valueIndex] = f32Word(raw.value, slot.field);
    return;
  }
  throw new TypeError(`encodeStyleRecordV2: ${slot.field}: unsupported length value`);
}

function writeEnum(out, offset, slot, raw) {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== 'string') {
    throw new TypeError(`encodeStyleRecordV2: ${slot.field}: enum keyword must be a string`);
  }
  const token = trimToken(raw);
  if (token === '') return;
  if (!OWN.call(slot.table, token)) {
    throw new RangeError(`encodeStyleRecordV2: ${slot.field}: unknown keyword "${raw}"`);
  }
  out[offset + slot.word] = slot.table[token];
}

function writeScalar(out, offset, slot, raw) {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== 'number') {
    throw new TypeError(`encodeStyleRecordV2: ${slot.field}: scalar must be a finite number`);
  }
  const bits = f32Word(raw, slot.field);
  out[offset + slot.kindWord] = STYLE_V2_KIND.scalar.value;
  out[offset + slot.valueWord] = bits;
}

function writeOrder(out, offset, raw) {
  if (raw === undefined || raw === null) return;
  const bits = i32Word(raw, 'order');
  out[offset + STYLE_V2_WORD.ORDER_KIND] = STYLE_V2_KIND.order.integer;
  out[offset + STYLE_V2_WORD.ORDER_VALUE] = bits;
}

function writeAspectRatio(out, offset, raw) {
  if (raw === undefined || raw === null) return;
  if (typeof raw === 'string' && trimToken(raw) === 'auto') return;
  if (typeof raw !== 'number') {
    throw new TypeError('encodeStyleRecordV2: aspectRatio must be a finite number or "auto"');
  }
  const bits = f32Word(raw, 'aspectRatio');
  out[offset + STYLE_V2_WORD.ASPECT_RATIO_KIND] = STYLE_V2_KIND.aspectRatio.ratio;
  out[offset + STYLE_V2_WORD.ASPECT_RATIO_VALUE] = bits;
}

function writeLineHeight(out, offset, raw) {
  if (raw === undefined || raw === null) return;
  const kindIndex = offset + STYLE_V2_WORD.LINE_HEIGHT_KIND;
  const valueIndex = offset + STYLE_V2_WORD.LINE_HEIGHT_VALUE;
  if (typeof raw === 'number') {
    out[kindIndex] = STYLE_V2_KIND.lineHeight.unitless;
    out[valueIndex] = f32Word(raw, 'lineHeight');
    return;
  }
  if (typeof raw === 'string') {
    const token = trimToken(raw);
    if (token === '') return;
    if (token === 'normal') {
      out[kindIndex] = STYLE_V2_KIND.lineHeight.normal;
      return;
    }
    const pxMatch = LINE_PX_RE.exec(token);
    if (pxMatch) {
      out[kindIndex] = STYLE_V2_KIND.lineHeight.px;
      out[valueIndex] = f32Word(Number(pxMatch[1]), 'lineHeight');
      return;
    }
    if (LINE_NUMBER_RE.test(token)) {
      out[kindIndex] = STYLE_V2_KIND.lineHeight.unitless;
      out[valueIndex] = f32Word(Number(token), 'lineHeight');
      return;
    }
    throw new RangeError(`encodeStyleRecordV2: lineHeight: unsupported string "${raw}"`);
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const unit = raw.unit === undefined || raw.unit === '' ? 'unitless' : raw.unit;
    if (typeof unit !== 'string') {
      throw new TypeError('encodeStyleRecordV2: lineHeight: unit must be a string');
    }
    const token = trimToken(unit);
    if (token === 'normal') {
      out[kindIndex] = STYLE_V2_KIND.lineHeight.normal;
      return;
    }
    if (token === 'unitless') {
      out[kindIndex] = STYLE_V2_KIND.lineHeight.unitless;
      out[valueIndex] = f32Word(raw.value, 'lineHeight');
      return;
    }
    if (token === 'px') {
      out[kindIndex] = STYLE_V2_KIND.lineHeight.px;
      out[valueIndex] = f32Word(raw.value, 'lineHeight');
      return;
    }
    throw new RangeError(`encodeStyleRecordV2: lineHeight: unknown unit "${unit}"`);
  }
  throw new TypeError('encodeStyleRecordV2: lineHeight: unsupported value');
}

function writeZIndex(out, offset, raw) {
  if (raw === undefined || raw === null) return;
  const kindIndex = offset + STYLE_V2_WORD.Z_INDEX_KIND;
  const valueIndex = offset + STYLE_V2_WORD.Z_INDEX_VALUE;
  if (typeof raw === 'string') {
    if (trimToken(raw) === 'auto') {
      out[kindIndex] = STYLE_V2_KIND.zIndex.auto;
      return;
    }
    throw new TypeError('encodeStyleRecordV2: zIndex must be a 32-bit integer or "auto"');
  }
  if (typeof raw !== 'number') {
    throw new TypeError('encodeStyleRecordV2: zIndex must be a 32-bit integer or "auto"');
  }
  const bits = i32Word(raw, 'zIndex');
  out[kindIndex] = STYLE_V2_KIND.zIndex.integer;
  out[valueIndex] = bits;
}

function encodeInto(out, offset, fields, label) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new TypeError(`encodeStyleRecordV2: ${label} must be a plain object of style fields`);
  }
  for (const key of Object.keys(fields)) {
    if (!KNOWN_FIELDS.has(key)) {
      throw new TypeError(`encodeStyleRecordV2: unknown style field "${key}" (${label})`);
    }
  }
  out[offset + STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV;
  for (const slot of LENGTH_SLOTS) {
    if (OWN.call(fields, slot.field)) writeLength(out, offset, slot, fields[slot.field]);
  }
  for (const slot of ENUM_SLOTS) {
    if (OWN.call(fields, slot.field)) writeEnum(out, offset, slot, fields[slot.field]);
  }
  for (const slot of SCALAR_SLOTS) {
    if (OWN.call(fields, slot.field)) writeScalar(out, offset, slot, fields[slot.field]);
  }
  if (OWN.call(fields, 'order')) writeOrder(out, offset, fields.order);
  if (OWN.call(fields, 'aspectRatio')) writeAspectRatio(out, offset, fields.aspectRatio);
  if (OWN.call(fields, 'lineHeight')) writeLineHeight(out, offset, fields.lineHeight);
  if (OWN.call(fields, 'zIndex')) writeZIndex(out, offset, fields.zIndex);
}

/**
 * Encode one typed style field object into a fresh Uint32Array(128).
 * Unmapped fields keep Rust's defaults: all words zero (schema rev 0, unset
 * codes/tags/kinds, words 86..127 zero). The input object is never mutated.
 */
export function encodeStyleRecordV2(fields) {
  const out = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  encodeInto(out, 0, fields, 'fields');
  return out;
}

/**
 * Encode `listOfFields.length` records contiguously into one Uint32Array of
 * `count * STYLE_RECORD_V2_STRIDE_WORDS` words for SoA batch upload; record
 * `i` occupies words `[i * 128, (i + 1) * 128)`. The input array and its
 * objects are never mutated.
 */
export function encodeStyleRecordV2Batch(listOfFields) {
  if (!Array.isArray(listOfFields)) {
    throw new TypeError('encodeStyleRecordV2Batch: expected an array of style field objects');
  }
  const count = listOfFields.length;
  const out = new Uint32Array(count * STYLE_RECORD_V2_STRIDE_WORDS);
  for (let index = 0; index < count; index += 1) {
    encodeInto(out, index * STYLE_RECORD_V2_STRIDE_WORDS, listOfFields[index], `fields[${index}]`);
  }
  return out;
}

function reverseKeywordTable(table, maxCode) {
  const out = new Array(maxCode + 1).fill(null);
  for (const key of Object.keys(table)) {
    out[table[key]] = key;
  }
  return Object.freeze(out);
}

const REV1_DISPLAY_OVERRIDE_KEYWORDS = reverseKeywordTable(STYLE_V2_REV1_DISPLAY_OVERRIDE, 21);
const REV1_TEXT_OVERFLOW_KEYWORDS = reverseKeywordTable(STYLE_V2_REV1_TEXT_OVERFLOW, 2);
const REV1_VERTICAL_ALIGN_UNIT_KEYWORDS = reverseKeywordTable(STYLE_V2_REV1_VERTICAL_ALIGN_UNIT, 6);

/**
 * Typed fail-closed error raised by `decodeStyleRecordV2Strict` for malformed
 * or unsupported records. `code` is a stable machine-readable tag, `word` is
 * the offending word index when applicable, and `field` names the rev1 field
 * for enum/unit/range failures.
 */
export class StyleRecordV2DecodeError extends RangeError {
  constructor(code, message, word, value, field) {
    super(`decodeStyleRecordV2Strict: ${message}`);
    this.name = 'StyleRecordV2DecodeError';
    this.code = code;
    this.word = word;
    this.value = value;
    this.field = field === undefined ? null : field;
  }
}

function readRevDecodeOptions(options) {
  const result = { fontChainRegistrySize: null, expectedTransformPctFlags: null };
  if (options === undefined) return result;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('decodeStyleRecordV2Strict: options must be a plain object');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'fontChainRegistrySize' && key !== 'expectedTransformPctFlags') {
      throw new TypeError(`decodeStyleRecordV2Strict: unknown option "${key}"`);
    }
  }
  if (
    OWN.call(options, 'fontChainRegistrySize')
    && options.fontChainRegistrySize !== undefined
    && options.fontChainRegistrySize !== null
  ) {
    const size = options.fontChainRegistrySize;
    if (typeof size !== 'number') {
      throw new TypeError('decodeStyleRecordV2Strict: options.fontChainRegistrySize must be a number');
    }
    if (!Number.isInteger(size) || size < 0 || size > 0xffffffff) {
      throw new RangeError('decodeStyleRecordV2Strict: options.fontChainRegistrySize must be an unsigned 32-bit integer');
    }
    result.fontChainRegistrySize = size;
  }
  if (
    OWN.call(options, 'expectedTransformPctFlags')
    && options.expectedTransformPctFlags !== undefined
    && options.expectedTransformPctFlags !== null
  ) {
    const expected = options.expectedTransformPctFlags;
    if (typeof expected !== 'number') {
      throw new TypeError('decodeStyleRecordV2Strict: options.expectedTransformPctFlags must be a number');
    }
    if (!Number.isInteger(expected) || expected < 0 || expected > STYLE_V2_REV1_TRANSFORM_PCT.mask) {
      throw new RangeError('decodeStyleRecordV2Strict: options.expectedTransformPctFlags must be an integer subset of the transform pct mask');
    }
    result.expectedTransformPctFlags = expected;
  }
  return result;
}

function f32ValueFromBits(bits, field) {
  u32Scratch[0] = bits;
  const value = f32Scratch[0];
  if (!Number.isFinite(value)) {
    throw new StyleRecordV2DecodeError(
      'NonFiniteF32',
      `${field} value at word ${STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE} must be a finite f32, got 0x${bits.toString(16)}`,
      STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE,
      bits,
      field,
    );
  }
  return value;
}

/**
 * Strict StyleRecord v2 decoder supporting both schema rev 0 and rev 1.
 *
 * Fail-closed rules:
 *   - `words` must be a Uint32Array of exactly STYLE_RECORD_V2_STRIDE_WORDS;
 *   - rev 0 rejects any nonzero word in 120..127 (rev0 has no rev1 fields);
 *   - rev 1 requires reserved words 126..127 zero, validates displayOverride
 *     (0..21), textOverflow (0..2), verticalAlign unit (0..6), rejects unit 0
 *     with a nonzero value word, requires a finite f32 value when unit is
 *     non-zero, validates transformPctFlags against the known mask, and
 *     validates fontChainId against `options.fontChainRegistrySize` when given;
 *   - any schema rev other than 0 or 1 is rejected;
 *   - `options.expectedTransformPctFlags` (derived from the transforms side
 *     row by the caller) must equal word 125 (or 0 for rev0).
 *
 * @param {Uint32Array} words 128-word StyleRecord v2
 * @param {{ fontChainRegistrySize?: number, expectedTransformPctFlags?: number }} [options]
 * @returns {Readonly<object>} decoded rev1 overlay view (zeroed for rev0)
 */
export function decodeStyleRecordV2Strict(words, options) {
  if (!(words instanceof Uint32Array)) {
    throw new TypeError('decodeStyleRecordV2Strict: words must be a Uint32Array');
  }
  if (words.length !== STYLE_RECORD_V2_STRIDE_WORDS) {
    throw new RangeError(
      `decodeStyleRecordV2Strict: words must contain exactly ${STYLE_RECORD_V2_STRIDE_WORDS} words, got ${words.length}`,
    );
  }
  const opts = readRevDecodeOptions(options);
  const schemaRev = words[STYLE_V2_WORD.SCHEMA_REV] >>> 0;

  if (schemaRev === STYLE_RECORD_V2_SCHEMA_REV) {
    for (const word of STYLE_V2_REV0_RESERVED_WORDS) {
      const value = words[word] >>> 0;
      if (value !== 0) {
        throw new StyleRecordV2DecodeError(
          'ReservedWordNonZero',
          `rev0 reserved word ${word} must be zero, got 0x${value.toString(16)}`,
          word,
          value,
        );
      }
    }
    if (opts.expectedTransformPctFlags !== null && opts.expectedTransformPctFlags !== 0) {
      throw new StyleRecordV2DecodeError(
        'TransformPctFlagsMismatch',
        `rev0 record carries no transformPctFlags word; expected 0x${opts.expectedTransformPctFlags.toString(16)}, got 0x0`,
        STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS,
        0,
        'transformPctFlags',
      );
    }
    return Object.freeze({
      schemaRev: STYLE_RECORD_V2_SCHEMA_REV,
      displayOverride: 0,
      displayOverrideKeyword: null,
      textOverflow: 0,
      textOverflowKeyword: null,
      verticalAlign: Object.freeze({
        unit: 0,
        unitName: 'none',
        valueBits: 0,
        value: 0,
      }),
      fontChainId: 0,
      transformPctFlags: 0,
    });
  }

  if (schemaRev !== STYLE_RECORD_V2_SCHEMA_REV_V1) {
    throw new StyleRecordV2DecodeError(
      'UnsupportedSchemaRev',
      `unsupported schema rev ${schemaRev} (supported: 0, 1)`,
      STYLE_V2_WORD.SCHEMA_REV,
      schemaRev,
    );
  }

  for (const word of STYLE_V2_REV1_RESERVED_WORDS) {
    const value = words[word] >>> 0;
    if (value !== 0) {
      throw new StyleRecordV2DecodeError(
        'ReservedWordNonZero',
        `rev1 reserved word ${word} must be zero, got 0x${value.toString(16)}`,
        word,
        value,
      );
    }
  }

  const displayOverride = words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0;
  const displayOverrideKeyword = displayOverride === 0
    ? null
    : REV1_DISPLAY_OVERRIDE_KEYWORDS[displayOverride];
  if (
    displayOverride !== 0
    && (displayOverrideKeyword === null || displayOverrideKeyword === undefined)
  ) {
    throw new StyleRecordV2DecodeError(
      'InvalidEnum',
      `rev1 displayOverride code ${displayOverride} at word ${STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE} is invalid`,
      STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE,
      displayOverride,
      'displayOverride',
    );
  }

  const textOverflow = words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] >>> 0;
  const textOverflowKeyword = textOverflow === 0
    ? null
    : REV1_TEXT_OVERFLOW_KEYWORDS[textOverflow];
  if (
    textOverflow !== 0
    && (textOverflowKeyword === null || textOverflowKeyword === undefined)
  ) {
    throw new StyleRecordV2DecodeError(
      'InvalidEnum',
      `rev1 textOverflow code ${textOverflow} at word ${STYLE_V2_REV1_WORD.TEXT_OVERFLOW} is invalid`,
      STYLE_V2_REV1_WORD.TEXT_OVERFLOW,
      textOverflow,
      'textOverflow',
    );
  }

  const verticalAlignUnit = words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] >>> 0;
  const verticalAlignUnitName = REV1_VERTICAL_ALIGN_UNIT_KEYWORDS[verticalAlignUnit];
  if (verticalAlignUnitName === null || verticalAlignUnitName === undefined) {
    throw new StyleRecordV2DecodeError(
      'InvalidUnit',
      `rev1 verticalAlign unit ${verticalAlignUnit} at word ${STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT} is invalid`,
      STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT,
      verticalAlignUnit,
      'verticalAlign',
    );
  }

  const verticalAlignValueBits = words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] >>> 0;
  let verticalAlignValue;
  if (verticalAlignUnit === 0) {
    if (verticalAlignValueBits !== 0) {
      throw new StyleRecordV2DecodeError(
        'UnitValueMismatch',
        `rev1 verticalAlign unit 0 requires value word ${STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE} to be zero, got 0x${verticalAlignValueBits.toString(16)}`,
        STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE,
        verticalAlignValueBits,
        'verticalAlign',
      );
    }
    verticalAlignValue = 0;
  } else {
    verticalAlignValue = f32ValueFromBits(verticalAlignValueBits, 'verticalAlign');
  }

  const fontChainId = words[STYLE_V2_REV1_WORD.FONT_CHAIN_ID] >>> 0;
  if (opts.fontChainRegistrySize !== null && fontChainId > opts.fontChainRegistrySize) {
    throw new StyleRecordV2DecodeError(
      'FontChainOutOfRange',
      `rev1 fontChainId ${fontChainId} at word ${STYLE_V2_REV1_WORD.FONT_CHAIN_ID} exceeds registry size ${opts.fontChainRegistrySize}`,
      STYLE_V2_REV1_WORD.FONT_CHAIN_ID,
      fontChainId,
      'fontChainId',
    );
  }

  const transformPctFlags = words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] >>> 0;
  if (transformPctFlags > STYLE_V2_REV1_TRANSFORM_PCT.mask) {
    throw new StyleRecordV2DecodeError(
      'InvalidTransformPctFlags',
      `rev1 transformPctFlags 0x${transformPctFlags.toString(16)} at word ${STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS} has bits outside mask 0x${STYLE_V2_REV1_TRANSFORM_PCT.mask.toString(16)}`,
      STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS,
      transformPctFlags,
      'transformPctFlags',
    );
  }
  if (opts.expectedTransformPctFlags !== null && transformPctFlags !== opts.expectedTransformPctFlags) {
    throw new StyleRecordV2DecodeError(
      'TransformPctFlagsMismatch',
      `rev1 transformPctFlags 0x${transformPctFlags.toString(16)} does not match expected 0x${opts.expectedTransformPctFlags.toString(16)}`,
      STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS,
      transformPctFlags,
      'transformPctFlags',
    );
  }

  return Object.freeze({
    schemaRev: STYLE_RECORD_V2_SCHEMA_REV_V1,
    displayOverride,
    displayOverrideKeyword,
    textOverflow,
    textOverflowKeyword,
    verticalAlign: Object.freeze({
      unit: verticalAlignUnit,
      unitName: verticalAlignUnitName,
      valueBits: verticalAlignValueBits,
      value: verticalAlignValue,
    }),
    fontChainId,
    transformPctFlags,
  });
}

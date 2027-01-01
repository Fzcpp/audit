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
 * Schema rev 2 (M369 W3.5 S4b, extras-only slots; opt-in, rev0/rev1 bytes
 * unchanged): word 0 = STYLE_RECORD_V2_SCHEMA_REV_V2 (2); words 120..125
 * carry the exact rev1 payload (same enums/units/flags); words 126..127 are
 * the rev2 extras payload:
 *   - word 126 EXTRAS_FLAGS (packed, bits 20..31 reserved zero):
 *       bits 0..4   mixBlendMode code (0 = normal/unset, 1..15 =
 *                   STYLE_V2_REV2_BLEND multiply..luminosity, 16 plus-lighter;
 *                   mirrors render kernel BLEND_CODE_*);
 *       bits 5..6   isolation code (0 = auto/unset, 1 = isolate; mirrors
 *                   render kernel ISOLATION_CODE_*);
 *       bits 7..8   textDecoration line bits (bit7 underline, bit8
 *                   line-through; matches TEXT_DECORATION_LINE_KEYWORDS);
 *       bit 9       selectionStyle present (this row is a `::selection`
 *                   style record; paint words 89..96 carry its colors);
 *       bit 10      textGradient present (must equal word 127 != 0);
 *       bits 11..14 radiusPercent per-corner mask (bit11 TL, bit12 TR,
 *                   bit13 BR, bit14 BL; the corner's effective radius
 *                   carries a `%` term that the px words 101..104 cannot);
 *       bits 15..18 outlineStyle code (0 none/unset, 1 auto, 2 dotted,
 *                   3 dashed, 4 solid, 5 double, 6 groove, 7 ridge,
 *                   8 inset, 9 outset; STYLE_V2_REV2_OUTLINE_STYLE);
 *       bit 19      outlineWidthPresent (a positive outline width exists;
 *                   exact width/color stay out of the 2-word budget).
 *   - word 127 EXTRAS_REF: textGradientRef, 1-based row id in the gradients
 *     side table for an explicit `text-gradient` declaration (0 = none).
 *     Strict cross-word rule: bit 10 of word 126 must equal (word 127 != 0);
 *     optional `options.gradientRegistrySize` bounds the ref like
 *     `fontChainRegistrySize` does for word 124.
 * Rev2 decoders reject nonzero bits 20..31, out-of-range mixBlendMode /
 * isolation / outlineStyle codes (`InvalidEnum`), a textGradient presence /
 * ref mismatch (`ExtrasRefMismatch`) and an out-of-range ref
 * (`GradientRefOutOfRange`). Rev0 and rev1 keep their exact previous rules
 * (rev1 still requires words 126..127 zero).
 *
 * Schema rev 3 (M441, background-clip:text slot; opt-in, rev0/rev1/rev2 bytes
 * unchanged): word 0 = STYLE_RECORD_V2_SCHEMA_REV_V3 (3); words 120..125
 * carry the exact rev1 payload; word 126 carries the exact rev2 extras flags
 * plus bit 20 = EXTRAS_BACKGROUND_CLIP_TEXT (1 iff the node's own effective
 * `background-clip` is the single keyword `text`; CSS background-clip is not
 * inherited and pseudo rows carry their own bit); word 127 keeps the rev2
 * textGradientRef with the same presence cross-word rule. Bits 21..31 stay
 * reserved zero (`STYLE_V2_REV3_FLAG.KNOWN_MASK = 0x1fffff`); rev2 keeps its
 * own `STYLE_V2_REV2_FLAG.KNOWN_MASK = 0xfffff` and still rejects bit 20 with
 * `InvalidExtrasFlags`. Decoded rev3 views add `backgroundClipText` and
 * `backgroundClipKeyword` (`'text'` or null).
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
    'first baseline': 23,
    'last baseline': 24,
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
export const STYLE_RECORD_V2_SCHEMA_REV_V2 = 2;
/** Schema rev 3 (M441): rev2 payload plus word 126 bit 20 background-clip:text. */
export const STYLE_RECORD_V2_SCHEMA_REV_V3 = 3;
export const STYLE_RECORD_V2_SUPPORTED_SCHEMA_REVS = Object.freeze([
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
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
 * Schema rev 2 (M369 W3.5 S4b) extras-only slot words. Words 120..125 keep
 * the exact rev1 payload; 126/127 carry the extras pack described in the
 * module header. Rev0/rev1 records must keep 126/127 zero.
 */
export const STYLE_V2_REV2_WORD = Object.freeze({
  EXTRAS_FLAGS: 126,
  EXTRAS_REF: 127,
});

/**
 * Rev2 word 126 mixBlendMode codes (bits 0..4), mirroring the render kernel
 * `BLEND_CODE_*` table (`crates/audit-render-plan-kernel/src/lib.rs`): 0
 * normal, 1 multiply .. 15 luminosity (JS `LINEAR_BLEND_ID_BY_MODE` order),
 * 16 plus-lighter (render-plan group keyword; the style cascade validator
 * only accepts 0..15 keywords). Code 0 is both "unset" and "normal".
 */
export const STYLE_V2_REV2_BLEND = Object.freeze({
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
export const STYLE_V2_REV2_BLEND_MAX = 16;

/** Rev2 word 126 isolation codes (bits 5..6); mirrors `ISOLATION_CODE_*`. */
export const STYLE_V2_REV2_ISOLATION = Object.freeze({
  auto: 0,
  isolate: 1,
});
export const STYLE_V2_REV2_ISOLATION_MAX = 1;

/** Rev2 word 126 textDecoration line bits (bits 7..8). */
export const STYLE_V2_REV2_TEXT_DECORATION = Object.freeze({
  underline: 1 << 0,
  lineThrough: 1 << 1,
  mask: 0b11,
});

/** Rev2 word 126 outlineStyle codes (bits 15..18); 0 = none/unset. */
export const STYLE_V2_REV2_OUTLINE_STYLE = Object.freeze({
  none: 0,
  auto: 1,
  dotted: 2,
  dashed: 3,
  solid: 4,
  double: 5,
  groove: 6,
  ridge: 7,
  inset: 8,
  outset: 9,
});
export const STYLE_V2_REV2_OUTLINE_STYLE_MAX = 9;

/** Rev2 word 126 radiusPercent per-corner bits (bits 11..14). */
export const STYLE_V2_REV2_RADIUS_CORNER = Object.freeze({
  topLeft: 1 << 0,
  topRight: 1 << 1,
  bottomRight: 1 << 2,
  bottomLeft: 1 << 3,
  mask: 0b1111,
});

/**
 * Rev2 word 126 bit layout: shift/mask for every packed field plus the known
 * bit mask (bits 20..31 reserved zero, rejected fail-closed).
 */
export const STYLE_V2_REV2_FLAG = Object.freeze({
  MIX_BLEND_SHIFT: 0,
  MIX_BLEND_MASK: 0x1f,
  ISOLATION_SHIFT: 5,
  ISOLATION_MASK: 0x3,
  TEXT_DECORATION_SHIFT: 7,
  TEXT_DECORATION_MASK: 0x3,
  SELECTION_STYLE_SHIFT: 9,
  SELECTION_STYLE_BIT: 1 << 9,
  TEXT_GRADIENT_SHIFT: 10,
  TEXT_GRADIENT_BIT: 1 << 10,
  RADIUS_PERCENT_SHIFT: 11,
  RADIUS_PERCENT_MASK: 0xf,
  OUTLINE_STYLE_SHIFT: 15,
  OUTLINE_STYLE_MASK: 0xf,
  OUTLINE_WIDTH_PRESENT_SHIFT: 19,
  OUTLINE_WIDTH_PRESENT_BIT: 1 << 19,
  KNOWN_MASK: 0xfffff,
});

/**
 * Schema rev 3 (M441) word 126 bit layout: the rev2 fields plus bit 20
 * `backgroundClipText` (1 iff the node's own effective `background-clip` is
 * the single keyword `text`). Bits 21..31 stay reserved zero.
 */
export const STYLE_V2_REV3_WORD = STYLE_V2_REV2_WORD;
export const STYLE_V2_REV3_FLAG = Object.freeze({
  BACKGROUND_CLIP_TEXT_SHIFT: 20,
  BACKGROUND_CLIP_TEXT_BIT: 1 << 20,
  KNOWN_MASK: 0x1fffff,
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

const SCHEMA_REV_WORD = STYLE_V2_WORD.SCHEMA_REV;
const UNIT_PX = STYLE_V2_UNIT.px;
const UNIT_AUTO_KEYWORD = STYLE_V2_UNIT.autoKeyword;
const SCALAR_KIND_VALUE = STYLE_V2_KIND.scalar.value;
const ORDER_KIND_INTEGER = STYLE_V2_KIND.order.integer;
const ASPECT_RATIO_KIND_RATIO = STYLE_V2_KIND.aspectRatio.ratio;
const LINE_HEIGHT_KIND_UNITLESS = STYLE_V2_KIND.lineHeight.unitless;
const LINE_HEIGHT_KIND_PX = STYLE_V2_KIND.lineHeight.px;
const LINE_HEIGHT_KIND_NORMAL = STYLE_V2_KIND.lineHeight.normal;
const Z_INDEX_KIND_AUTO = STYLE_V2_KIND.zIndex.auto;
const Z_INDEX_KIND_INTEGER = STYLE_V2_KIND.zIndex.integer;
const ORDER_KIND_WORD = STYLE_V2_WORD.ORDER_KIND;
const ORDER_VALUE_WORD = STYLE_V2_WORD.ORDER_VALUE;
const ASPECT_RATIO_KIND_WORD = STYLE_V2_WORD.ASPECT_RATIO_KIND;
const ASPECT_RATIO_VALUE_WORD = STYLE_V2_WORD.ASPECT_RATIO_VALUE;
const LINE_HEIGHT_KIND_WORD = STYLE_V2_WORD.LINE_HEIGHT_KIND;
const LINE_HEIGHT_VALUE_WORD = STYLE_V2_WORD.LINE_HEIGHT_VALUE;
const Z_INDEX_KIND_WORD = STYLE_V2_WORD.Z_INDEX_KIND;
const Z_INDEX_VALUE_WORD = STYLE_V2_WORD.Z_INDEX_VALUE;

function keywordCodeMap(table) {
  const map = new Map();
  for (const key in table) {
    if (OWN.call(table, key)) map.set(key, table[key]);
  }
  return map;
}

const LENGTH_UNIT_CODES = new Map([
  ['px', STYLE_V2_UNIT.px],
  ['%', STYLE_V2_UNIT.percent],
  ['percent', STYLE_V2_UNIT.percent],
  ['em', STYLE_V2_UNIT.em],
  ['rem', STYLE_V2_UNIT.rem],
  ['vw', STYLE_V2_UNIT.vw],
  ['vh', STYLE_V2_UNIT.vh],
]);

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
  Object.freeze({ field: 'display', word: STYLE_V2_WORD.DISPLAY, table: STYLE_V2_ENUM.display, codes: keywordCodeMap(STYLE_V2_ENUM.display) }),
  Object.freeze({ field: 'position', word: STYLE_V2_WORD.POSITION, table: STYLE_V2_ENUM.position, codes: keywordCodeMap(STYLE_V2_ENUM.position) }),
  Object.freeze({ field: 'boxSizing', word: STYLE_V2_WORD.BOX_SIZING, table: STYLE_V2_ENUM.boxSizing, codes: keywordCodeMap(STYLE_V2_ENUM.boxSizing) }),
  Object.freeze({ field: 'overflow', word: STYLE_V2_WORD.OVERFLOW, table: STYLE_V2_ENUM.overflow, codes: keywordCodeMap(STYLE_V2_ENUM.overflow) }),
  Object.freeze({ field: 'overflowX', word: STYLE_V2_WORD.OVERFLOW_X, table: STYLE_V2_ENUM.overflow, codes: keywordCodeMap(STYLE_V2_ENUM.overflow) }),
  Object.freeze({ field: 'overflowY', word: STYLE_V2_WORD.OVERFLOW_Y, table: STYLE_V2_ENUM.overflow, codes: keywordCodeMap(STYLE_V2_ENUM.overflow) }),
  Object.freeze({ field: 'flexDirection', word: STYLE_V2_WORD.FLEX_DIRECTION, table: STYLE_V2_ENUM.flexDirection, codes: keywordCodeMap(STYLE_V2_ENUM.flexDirection) }),
  Object.freeze({ field: 'flexWrap', word: STYLE_V2_WORD.FLEX_WRAP, table: STYLE_V2_ENUM.flexWrap, codes: keywordCodeMap(STYLE_V2_ENUM.flexWrap) }),
  Object.freeze({ field: 'justifyContent', word: STYLE_V2_WORD.JUSTIFY_CONTENT, table: STYLE_V2_ENUM.alignment, codes: keywordCodeMap(STYLE_V2_ENUM.alignment) }),
  Object.freeze({ field: 'alignItems', word: STYLE_V2_WORD.ALIGN_ITEMS, table: STYLE_V2_ENUM.alignment, codes: keywordCodeMap(STYLE_V2_ENUM.alignment) }),
  Object.freeze({ field: 'alignSelf', word: STYLE_V2_WORD.ALIGN_SELF, table: STYLE_V2_ENUM.alignment, codes: keywordCodeMap(STYLE_V2_ENUM.alignment) }),
  Object.freeze({ field: 'alignContent', word: STYLE_V2_WORD.ALIGN_CONTENT, table: STYLE_V2_ENUM.alignment, codes: keywordCodeMap(STYLE_V2_ENUM.alignment) }),
  Object.freeze({ field: 'justifyItems', word: STYLE_V2_WORD.JUSTIFY_ITEMS, table: STYLE_V2_ENUM.alignment, codes: keywordCodeMap(STYLE_V2_ENUM.alignment) }),
  Object.freeze({ field: 'justifySelf', word: STYLE_V2_WORD.JUSTIFY_SELF, table: STYLE_V2_ENUM.alignment, codes: keywordCodeMap(STYLE_V2_ENUM.alignment) }),
  Object.freeze({ field: 'textAlign', word: STYLE_V2_WORD.TEXT_ALIGN, table: STYLE_V2_ENUM.textAlign, codes: keywordCodeMap(STYLE_V2_ENUM.textAlign) }),
  Object.freeze({ field: 'whiteSpace', word: STYLE_V2_WORD.WHITE_SPACE, table: STYLE_V2_ENUM.whiteSpace, codes: keywordCodeMap(STYLE_V2_ENUM.whiteSpace) }),
  Object.freeze({ field: 'verticalAlign', word: STYLE_V2_WORD.VERTICAL_ALIGN, table: STYLE_V2_ENUM.verticalAlign, codes: keywordCodeMap(STYLE_V2_ENUM.verticalAlign) }),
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
      out[unitIndex] = UNIT_AUTO_KEYWORD;
      return;
    }
    throw new TypeError(`encodeStyleRecordV2: ${slot.field}: string length must be "auto" or "none"; use { value, unit }`);
  }
  if (typeof raw === 'number') {
    out[unitIndex] = UNIT_PX;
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
      out[unitIndex] = UNIT_AUTO_KEYWORD;
      return;
    }
    if (token === 'none') return;
    const code = LENGTH_UNIT_CODES.get(token);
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
  const code = slot.codes.get(token);
  if (code === undefined) {
    throw new RangeError(`encodeStyleRecordV2: ${slot.field}: unknown keyword "${raw}"`);
  }
  out[offset + slot.word] = code;
}

function writeScalar(out, offset, slot, raw) {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== 'number') {
    throw new TypeError(`encodeStyleRecordV2: ${slot.field}: scalar must be a finite number`);
  }
  const bits = f32Word(raw, slot.field);
  out[offset + slot.kindWord] = SCALAR_KIND_VALUE;
  out[offset + slot.valueWord] = bits;
}

function writeOrder(out, offset, raw) {
  if (raw === undefined || raw === null) return;
  const bits = i32Word(raw, 'order');
  out[offset + ORDER_KIND_WORD] = ORDER_KIND_INTEGER;
  out[offset + ORDER_VALUE_WORD] = bits;
}

function writeAspectRatio(out, offset, raw) {
  if (raw === undefined || raw === null) return;
  if (typeof raw === 'string' && trimToken(raw) === 'auto') return;
  if (typeof raw !== 'number') {
    throw new TypeError('encodeStyleRecordV2: aspectRatio must be a finite number or "auto"');
  }
  const bits = f32Word(raw, 'aspectRatio');
  out[offset + ASPECT_RATIO_KIND_WORD] = ASPECT_RATIO_KIND_RATIO;
  out[offset + ASPECT_RATIO_VALUE_WORD] = bits;
}

function writeLineHeight(out, offset, raw) {
  if (raw === undefined || raw === null) return;
  const kindIndex = offset + LINE_HEIGHT_KIND_WORD;
  const valueIndex = offset + LINE_HEIGHT_VALUE_WORD;
  if (typeof raw === 'number') {
    out[kindIndex] = LINE_HEIGHT_KIND_UNITLESS;
    out[valueIndex] = f32Word(raw, 'lineHeight');
    return;
  }
  if (typeof raw === 'string') {
    const token = trimToken(raw);
    if (token === '') return;
    if (token === 'normal') {
      out[kindIndex] = LINE_HEIGHT_KIND_NORMAL;
      return;
    }
    const pxMatch = LINE_PX_RE.exec(token);
    if (pxMatch) {
      out[kindIndex] = LINE_HEIGHT_KIND_PX;
      out[valueIndex] = f32Word(Number(pxMatch[1]), 'lineHeight');
      return;
    }
    if (LINE_NUMBER_RE.test(token)) {
      out[kindIndex] = LINE_HEIGHT_KIND_UNITLESS;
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
      out[kindIndex] = LINE_HEIGHT_KIND_NORMAL;
      return;
    }
    if (token === 'unitless') {
      out[kindIndex] = LINE_HEIGHT_KIND_UNITLESS;
      out[valueIndex] = f32Word(raw.value, 'lineHeight');
      return;
    }
    if (token === 'px') {
      out[kindIndex] = LINE_HEIGHT_KIND_PX;
      out[valueIndex] = f32Word(raw.value, 'lineHeight');
      return;
    }
    throw new RangeError(`encodeStyleRecordV2: lineHeight: unknown unit "${unit}"`);
  }
  throw new TypeError('encodeStyleRecordV2: lineHeight: unsupported value');
}

function writeZIndex(out, offset, raw) {
  if (raw === undefined || raw === null) return;
  const kindIndex = offset + Z_INDEX_KIND_WORD;
  const valueIndex = offset + Z_INDEX_VALUE_WORD;
  if (typeof raw === 'string') {
    if (trimToken(raw) === 'auto') {
      out[kindIndex] = Z_INDEX_KIND_AUTO;
      return;
    }
    throw new TypeError('encodeStyleRecordV2: zIndex must be a 32-bit integer or "auto"');
  }
  if (typeof raw !== 'number') {
    throw new TypeError('encodeStyleRecordV2: zIndex must be a 32-bit integer or "auto"');
  }
  const bits = i32Word(raw, 'zIndex');
  out[kindIndex] = Z_INDEX_KIND_INTEGER;
  out[valueIndex] = bits;
}

function encodeInto(out, offset, fields, label) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new TypeError(`encodeStyleRecordV2: ${label} must be a plain object of style fields`);
  }
  for (const key in fields) {
    if (OWN.call(fields, key) && !KNOWN_FIELDS.has(key)) {
      throw new TypeError(`encodeStyleRecordV2: unknown style field "${key}" (${label})`);
    }
  }
  out[offset + SCHEMA_REV_WORD] = STYLE_RECORD_V2_SCHEMA_REV;
  let index;
  for (index = 0; index < LENGTH_SLOTS.length; index += 1) {
    const slot = LENGTH_SLOTS[index];
    if (OWN.call(fields, slot.field)) writeLength(out, offset, slot, fields[slot.field]);
  }
  for (index = 0; index < ENUM_SLOTS.length; index += 1) {
    const slot = ENUM_SLOTS[index];
    if (OWN.call(fields, slot.field)) writeEnum(out, offset, slot, fields[slot.field]);
  }
  for (index = 0; index < SCALAR_SLOTS.length; index += 1) {
    const slot = SCALAR_SLOTS[index];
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
const REV2_BLEND_KEYWORDS = reverseKeywordTable(STYLE_V2_REV2_BLEND, STYLE_V2_REV2_BLEND_MAX);
const REV2_ISOLATION_KEYWORDS = reverseKeywordTable(STYLE_V2_REV2_ISOLATION, STYLE_V2_REV2_ISOLATION_MAX);
const REV2_OUTLINE_STYLE_KEYWORDS = reverseKeywordTable(STYLE_V2_REV2_OUTLINE_STYLE, STYLE_V2_REV2_OUTLINE_STYLE_MAX);

function textDecorationKeywordFromBits(bits) {
  const underline = (bits & STYLE_V2_REV2_TEXT_DECORATION.underline) !== 0;
  const lineThrough = (bits & STYLE_V2_REV2_TEXT_DECORATION.lineThrough) !== 0;
  if (underline && lineThrough) return 'underline line-through';
  if (underline) return 'underline';
  if (lineThrough) return 'line-through';
  return null;
}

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

const DEFAULT_REV_DECODE_OPTIONS = Object.freeze({
  fontChainRegistrySize: null,
  expectedTransformPctFlags: null,
  gradientRegistrySize: null,
});

function readRevDecodeOptions(options) {
  if (options === undefined) return DEFAULT_REV_DECODE_OPTIONS;
  const result = {
    fontChainRegistrySize: null,
    expectedTransformPctFlags: null,
    gradientRegistrySize: null,
  };
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('decodeStyleRecordV2Strict: options must be a plain object');
  }
  for (const key in options) {
    if (!OWN.call(options, key)) continue;
    if (
      key !== 'fontChainRegistrySize'
      && key !== 'expectedTransformPctFlags'
      && key !== 'gradientRegistrySize'
    ) {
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
  if (
    OWN.call(options, 'gradientRegistrySize')
    && options.gradientRegistrySize !== undefined
    && options.gradientRegistrySize !== null
  ) {
    const size = options.gradientRegistrySize;
    if (typeof size !== 'number') {
      throw new TypeError('decodeStyleRecordV2Strict: options.gradientRegistrySize must be a number');
    }
    if (!Number.isInteger(size) || size < 0 || size > 0xffffffff) {
      throw new RangeError('decodeStyleRecordV2Strict: options.gradientRegistrySize must be an unsigned 32-bit integer');
    }
    result.gradientRegistrySize = size;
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
 * Strict StyleRecord v2 decoder supporting schema rev 0, rev 1, rev 2 and rev 3.
 *
 * Fail-closed rules:
 *   - `words` must be a Uint32Array of exactly STYLE_RECORD_V2_STRIDE_WORDS;
 *   - rev 0 rejects any nonzero word in 120..127 (rev0 has no rev1/rev2 fields);
 *   - rev 1 requires reserved words 126..127 zero, validates displayOverride
 *     (0..21), textOverflow (0..2), verticalAlign unit (0..6), rejects unit 0
 *     with a nonzero value word, requires a finite f32 value when unit is
 *     non-zero, validates transformPctFlags against the known mask, and
 *     validates fontChainId against `options.fontChainRegistrySize` when given;
 *   - rev 2 keeps the exact rev1 payload rules for words 120..125 and adds
 *     the words 126/127 extras payload: reserved bits 20..31 zero,
 *     mixBlendMode 0..16, isolation 0..1, outlineStyle 0..9, the
 *     textGradient presence bit must equal (word 127 != 0), and word 127 is
 *     bounded by `options.gradientRegistrySize` when given;
 *   - rev 3 keeps the exact rev2 payload rules and assigns word 126 bit 20
 *     to `backgroundClipText` (bits 21..31 stay reserved zero, known mask
 *     0x1fffff); rev2 still rejects bit 20;
 *   - any schema rev other than 0, 1, 2 or 3 is rejected;
 *   - `options.expectedTransformPctFlags` (derived from the transforms side
 *     row by the caller) must equal word 125 (or 0 for rev0).
 *
 * @param {Uint32Array} words 128-word StyleRecord v2
 * @param {{ fontChainRegistrySize?: number, expectedTransformPctFlags?: number, gradientRegistrySize?: number }} [options]
 * @returns {Readonly<object>} decoded rev1/rev2/rev3 overlay view (zeroed for rev0)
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
    for (let i = 0; i < STYLE_V2_REV0_RESERVED_WORDS.length; i += 1) {
      const word = STYLE_V2_REV0_RESERVED_WORDS[i];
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
      displayOverride: ZERO_REV1_PAYLOAD.displayOverride,
      displayOverrideKeyword: ZERO_REV1_PAYLOAD.displayOverrideKeyword,
      textOverflow: ZERO_REV1_PAYLOAD.textOverflow,
      textOverflowKeyword: ZERO_REV1_PAYLOAD.textOverflowKeyword,
      verticalAlign: ZERO_REV1_PAYLOAD.verticalAlign,
      fontChainId: ZERO_REV1_PAYLOAD.fontChainId,
      transformPctFlags: ZERO_REV1_PAYLOAD.transformPctFlags,
      extrasFlags: ZERO_REV2_PAYLOAD.extrasFlags,
      mixBlendMode: ZERO_REV2_PAYLOAD.mixBlendMode,
      mixBlendModeKeyword: ZERO_REV2_PAYLOAD.mixBlendModeKeyword,
      isolation: ZERO_REV2_PAYLOAD.isolation,
      isolationKeyword: ZERO_REV2_PAYLOAD.isolationKeyword,
      textDecoration: ZERO_REV2_PAYLOAD.textDecoration,
      selectionStyle: ZERO_REV2_PAYLOAD.selectionStyle,
      textGradientRef: ZERO_REV2_PAYLOAD.textGradientRef,
      radiusPercent: ZERO_REV2_PAYLOAD.radiusPercent,
      outlineStyle: ZERO_REV2_PAYLOAD.outlineStyle,
      outlineStyleKeyword: ZERO_REV2_PAYLOAD.outlineStyleKeyword,
      outlineWidthPresent: ZERO_REV2_PAYLOAD.outlineWidthPresent,
      backgroundClipText: ZERO_REV2_PAYLOAD.backgroundClipText,
      backgroundClipKeyword: ZERO_REV2_PAYLOAD.backgroundClipKeyword,
    });
  }

  if (
    schemaRev !== STYLE_RECORD_V2_SCHEMA_REV_V1
    && schemaRev !== STYLE_RECORD_V2_SCHEMA_REV_V2
    && schemaRev !== STYLE_RECORD_V2_SCHEMA_REV_V3
  ) {
    throw new StyleRecordV2DecodeError(
      'UnsupportedSchemaRev',
      `unsupported schema rev ${schemaRev} (supported: 0, 1, 2, 3)`,
      STYLE_V2_WORD.SCHEMA_REV,
      schemaRev,
    );
  }

  const rev1 = decodeRev1Payload(words, opts);
  if (schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V1) {
    for (let i = 0; i < STYLE_V2_REV1_RESERVED_WORDS.length; i += 1) {
      const word = STYLE_V2_REV1_RESERVED_WORDS[i];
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
    return Object.freeze({
      schemaRev: STYLE_RECORD_V2_SCHEMA_REV_V1,
      displayOverride: rev1.displayOverride,
      displayOverrideKeyword: rev1.displayOverrideKeyword,
      textOverflow: rev1.textOverflow,
      textOverflowKeyword: rev1.textOverflowKeyword,
      verticalAlign: rev1.verticalAlign,
      fontChainId: rev1.fontChainId,
      transformPctFlags: rev1.transformPctFlags,
      extrasFlags: ZERO_REV2_PAYLOAD.extrasFlags,
      mixBlendMode: ZERO_REV2_PAYLOAD.mixBlendMode,
      mixBlendModeKeyword: ZERO_REV2_PAYLOAD.mixBlendModeKeyword,
      isolation: ZERO_REV2_PAYLOAD.isolation,
      isolationKeyword: ZERO_REV2_PAYLOAD.isolationKeyword,
      textDecoration: ZERO_REV2_PAYLOAD.textDecoration,
      selectionStyle: ZERO_REV2_PAYLOAD.selectionStyle,
      textGradientRef: ZERO_REV2_PAYLOAD.textGradientRef,
      radiusPercent: ZERO_REV2_PAYLOAD.radiusPercent,
      outlineStyle: ZERO_REV2_PAYLOAD.outlineStyle,
      outlineStyleKeyword: ZERO_REV2_PAYLOAD.outlineStyleKeyword,
      outlineWidthPresent: ZERO_REV2_PAYLOAD.outlineWidthPresent,
      backgroundClipText: ZERO_REV2_PAYLOAD.backgroundClipText,
      backgroundClipKeyword: ZERO_REV2_PAYLOAD.backgroundClipKeyword,
    });
  }

  if (schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V3) {
    const rev3 = decodeRev2Payload(words, opts, STYLE_V2_REV3_FLAG.KNOWN_MASK, 'rev3');
    return Object.freeze({
      schemaRev: STYLE_RECORD_V2_SCHEMA_REV_V3,
      displayOverride: rev1.displayOverride,
      displayOverrideKeyword: rev1.displayOverrideKeyword,
      textOverflow: rev1.textOverflow,
      textOverflowKeyword: rev1.textOverflowKeyword,
      verticalAlign: rev1.verticalAlign,
      fontChainId: rev1.fontChainId,
      transformPctFlags: rev1.transformPctFlags,
      extrasFlags: rev3.extrasFlags,
      mixBlendMode: rev3.mixBlendMode,
      mixBlendModeKeyword: rev3.mixBlendModeKeyword,
      isolation: rev3.isolation,
      isolationKeyword: rev3.isolationKeyword,
      textDecoration: rev3.textDecoration,
      selectionStyle: rev3.selectionStyle,
      textGradientRef: rev3.textGradientRef,
      radiusPercent: rev3.radiusPercent,
      outlineStyle: rev3.outlineStyle,
      outlineStyleKeyword: rev3.outlineStyleKeyword,
      outlineWidthPresent: rev3.outlineWidthPresent,
      backgroundClipText: rev3.backgroundClipText,
      backgroundClipKeyword: rev3.backgroundClipKeyword,
    });
  }

  const rev2 = decodeRev2Payload(words, opts, STYLE_V2_REV2_FLAG.KNOWN_MASK, 'rev2');
  return Object.freeze({
    schemaRev: STYLE_RECORD_V2_SCHEMA_REV_V2,
    displayOverride: rev1.displayOverride,
    displayOverrideKeyword: rev1.displayOverrideKeyword,
    textOverflow: rev1.textOverflow,
    textOverflowKeyword: rev1.textOverflowKeyword,
    verticalAlign: rev1.verticalAlign,
    fontChainId: rev1.fontChainId,
    transformPctFlags: rev1.transformPctFlags,
    extrasFlags: rev2.extrasFlags,
    mixBlendMode: rev2.mixBlendMode,
    mixBlendModeKeyword: rev2.mixBlendModeKeyword,
    isolation: rev2.isolation,
    isolationKeyword: rev2.isolationKeyword,
    textDecoration: rev2.textDecoration,
    selectionStyle: rev2.selectionStyle,
    textGradientRef: rev2.textGradientRef,
    radiusPercent: rev2.radiusPercent,
    outlineStyle: rev2.outlineStyle,
    outlineStyleKeyword: rev2.outlineStyleKeyword,
    outlineWidthPresent: rev2.outlineWidthPresent,
    backgroundClipText: rev2.backgroundClipText,
    backgroundClipKeyword: rev2.backgroundClipKeyword,
  });
}

const ZERO_REV1_PAYLOAD = Object.freeze({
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

const ZERO_REV2_PAYLOAD = Object.freeze({
  extrasFlags: 0,
  mixBlendMode: 0,
  mixBlendModeKeyword: null,
  isolation: 0,
  isolationKeyword: null,
  textDecoration: Object.freeze({
    bits: 0,
    underline: false,
    lineThrough: false,
    keyword: null,
  }),
  selectionStyle: false,
  textGradientRef: 0,
  radiusPercent: 0,
  outlineStyle: 0,
  outlineStyleKeyword: null,
  outlineWidthPresent: false,
  backgroundClipText: false,
  backgroundClipKeyword: null,
});

function decodeRev1Payload(words, opts) {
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

  return {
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
  };
}

function decodeRev2Payload(words, opts, knownMask, revLabel) {
  const mask = knownMask === undefined ? STYLE_V2_REV2_FLAG.KNOWN_MASK : knownMask;
  const label = revLabel === undefined ? 'rev2' : revLabel;
  const flags = words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] >>> 0;
  if ((flags & ~mask) !== 0) {
    throw new StyleRecordV2DecodeError(
      'InvalidExtrasFlags',
      `${label} extrasFlags 0x${flags.toString(16)} at word ${STYLE_V2_REV2_WORD.EXTRAS_FLAGS} has bits outside mask 0x${mask.toString(16)}`,
      STYLE_V2_REV2_WORD.EXTRAS_FLAGS,
      flags,
      'extrasFlags',
    );
  }
  const mixBlendMode = (flags >>> STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT) & STYLE_V2_REV2_FLAG.MIX_BLEND_MASK;
  if (mixBlendMode > STYLE_V2_REV2_BLEND_MAX) {
    throw new StyleRecordV2DecodeError(
      'InvalidEnum',
      `rev2 mixBlendMode code ${mixBlendMode} at word ${STYLE_V2_REV2_WORD.EXTRAS_FLAGS} is invalid`,
      STYLE_V2_REV2_WORD.EXTRAS_FLAGS,
      mixBlendMode,
      'mixBlendMode',
    );
  }
  const isolation = (flags >>> STYLE_V2_REV2_FLAG.ISOLATION_SHIFT) & STYLE_V2_REV2_FLAG.ISOLATION_MASK;
  if (isolation > STYLE_V2_REV2_ISOLATION_MAX) {
    throw new StyleRecordV2DecodeError(
      'InvalidEnum',
      `rev2 isolation code ${isolation} at word ${STYLE_V2_REV2_WORD.EXTRAS_FLAGS} is invalid`,
      STYLE_V2_REV2_WORD.EXTRAS_FLAGS,
      isolation,
      'isolation',
    );
  }
  const outlineStyle = (flags >>> STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT) & STYLE_V2_REV2_FLAG.OUTLINE_STYLE_MASK;
  if (outlineStyle > STYLE_V2_REV2_OUTLINE_STYLE_MAX) {
    throw new StyleRecordV2DecodeError(
      'InvalidEnum',
      `rev2 outlineStyle code ${outlineStyle} at word ${STYLE_V2_REV2_WORD.EXTRAS_FLAGS} is invalid`,
      STYLE_V2_REV2_WORD.EXTRAS_FLAGS,
      outlineStyle,
      'outlineStyle',
    );
  }
  const textDecorationBits = (flags >>> STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT) & STYLE_V2_REV2_FLAG.TEXT_DECORATION_MASK;
  const selectionStyle = ((flags >>> STYLE_V2_REV2_FLAG.SELECTION_STYLE_SHIFT) & 1) !== 0;
  const textGradientPresent = ((flags >>> STYLE_V2_REV2_FLAG.TEXT_GRADIENT_SHIFT) & 1) !== 0;
  const radiusPercent = (flags >>> STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT) & STYLE_V2_REV2_FLAG.RADIUS_PERCENT_MASK;
  const outlineWidthPresent = ((flags >>> STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_SHIFT) & 1) !== 0;
  const backgroundClipText = ((flags >>> STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_SHIFT) & 1) !== 0;
  const textGradientRef = words[STYLE_V2_REV2_WORD.EXTRAS_REF] >>> 0;
  if (textGradientPresent !== (textGradientRef !== 0)) {
    throw new StyleRecordV2DecodeError(
      'ExtrasRefMismatch',
      `rev2 textGradient presence bit (${textGradientPresent}) must match word ${STYLE_V2_REV2_WORD.EXTRAS_REF} (0x${textGradientRef.toString(16)})`,
      STYLE_V2_REV2_WORD.EXTRAS_REF,
      textGradientRef,
      'textGradient',
    );
  }
  if (opts.gradientRegistrySize !== null && textGradientRef > opts.gradientRegistrySize) {
    throw new StyleRecordV2DecodeError(
      'GradientRefOutOfRange',
      `rev2 textGradientRef ${textGradientRef} at word ${STYLE_V2_REV2_WORD.EXTRAS_REF} exceeds registry size ${opts.gradientRegistrySize}`,
      STYLE_V2_REV2_WORD.EXTRAS_REF,
      textGradientRef,
      'textGradientRef',
    );
  }
  return {
    extrasFlags: flags,
    mixBlendMode,
    mixBlendModeKeyword: mixBlendMode === 0 ? null : REV2_BLEND_KEYWORDS[mixBlendMode],
    isolation,
    isolationKeyword: isolation === 0 ? null : REV2_ISOLATION_KEYWORDS[isolation],
    textDecoration: Object.freeze({
      bits: textDecorationBits,
      underline: (textDecorationBits & STYLE_V2_REV2_TEXT_DECORATION.underline) !== 0,
      lineThrough: (textDecorationBits & STYLE_V2_REV2_TEXT_DECORATION.lineThrough) !== 0,
      keyword: textDecorationKeywordFromBits(textDecorationBits),
    }),
    selectionStyle,
    textGradientRef,
    radiusPercent,
    outlineStyle,
    outlineStyleKeyword: outlineStyle === 0 ? null : REV2_OUTLINE_STYLE_KEYWORDS[outlineStyle],
    outlineWidthPresent,
    backgroundClipText,
    backgroundClipKeyword: backgroundClipText ? 'text' : null,
  };
}

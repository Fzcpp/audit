//! Frozen StyleRecord v2 + v1 contract constants (mirrors
//! `src/air-contracts/style-record-v2.mjs` and `style-contract.mjs`).

// ---- StyleRecord v2 word indices (STYLE_V2_WORD) ----
pub const W_SCHEMA_REV: usize = 0;
pub const W_DISPLAY: usize = 1;
pub const W_POSITION: usize = 2;
pub const W_BOX_SIZING: usize = 3;
pub const W_OVERFLOW: usize = 4;
pub const W_OVERFLOW_X: usize = 5;
pub const W_OVERFLOW_Y: usize = 6;
pub const W_WIDTH_UNIT: usize = 7;
pub const W_WIDTH_VALUE: usize = 8;
pub const W_HEIGHT_UNIT: usize = 9;
pub const W_HEIGHT_VALUE: usize = 10;
pub const W_MIN_WIDTH_UNIT: usize = 11;
pub const W_MIN_WIDTH_VALUE: usize = 12;
pub const W_MAX_WIDTH_UNIT: usize = 13;
pub const W_MAX_WIDTH_VALUE: usize = 14;
pub const W_MIN_HEIGHT_UNIT: usize = 15;
pub const W_MIN_HEIGHT_VALUE: usize = 16;
pub const W_MAX_HEIGHT_UNIT: usize = 17;
pub const W_MAX_HEIGHT_VALUE: usize = 18;
pub const W_MARGIN_TOP_UNIT: usize = 19;
pub const W_MARGIN_TOP_VALUE: usize = 20;
pub const W_MARGIN_RIGHT_UNIT: usize = 21;
pub const W_MARGIN_RIGHT_VALUE: usize = 22;
pub const W_MARGIN_BOTTOM_UNIT: usize = 23;
pub const W_MARGIN_BOTTOM_VALUE: usize = 24;
pub const W_MARGIN_LEFT_UNIT: usize = 25;
pub const W_MARGIN_LEFT_VALUE: usize = 26;
pub const W_PADDING_TOP_UNIT: usize = 27;
pub const W_PADDING_TOP_VALUE: usize = 28;
pub const W_PADDING_RIGHT_UNIT: usize = 29;
pub const W_PADDING_RIGHT_VALUE: usize = 30;
pub const W_PADDING_BOTTOM_UNIT: usize = 31;
pub const W_PADDING_BOTTOM_VALUE: usize = 32;
pub const W_PADDING_LEFT_UNIT: usize = 33;
pub const W_PADDING_LEFT_VALUE: usize = 34;
pub const W_BORDER_TOP_WIDTH_UNIT: usize = 35;
pub const W_BORDER_TOP_WIDTH_VALUE: usize = 36;
pub const W_BORDER_RIGHT_WIDTH_UNIT: usize = 37;
pub const W_BORDER_RIGHT_WIDTH_VALUE: usize = 38;
pub const W_BORDER_BOTTOM_WIDTH_UNIT: usize = 39;
pub const W_BORDER_BOTTOM_WIDTH_VALUE: usize = 40;
pub const W_BORDER_LEFT_WIDTH_UNIT: usize = 41;
pub const W_BORDER_LEFT_WIDTH_VALUE: usize = 42;
pub const W_TOP_UNIT: usize = 43;
pub const W_TOP_VALUE: usize = 44;
pub const W_RIGHT_UNIT: usize = 45;
pub const W_RIGHT_VALUE: usize = 46;
pub const W_BOTTOM_UNIT: usize = 47;
pub const W_BOTTOM_VALUE: usize = 48;
pub const W_LEFT_UNIT: usize = 49;
pub const W_LEFT_VALUE: usize = 50;
pub const W_ROW_GAP_UNIT: usize = 51;
pub const W_ROW_GAP_VALUE: usize = 52;
pub const W_COLUMN_GAP_UNIT: usize = 53;
pub const W_COLUMN_GAP_VALUE: usize = 54;
pub const W_GAP_UNIT: usize = 55;
pub const W_GAP_VALUE: usize = 56;
pub const W_FLEX_DIRECTION: usize = 57;
pub const W_FLEX_WRAP: usize = 58;
pub const W_FLEX_GROW_KIND: usize = 59;
pub const W_FLEX_GROW_VALUE: usize = 60;
pub const W_FLEX_SHRINK_KIND: usize = 61;
pub const W_FLEX_SHRINK_VALUE: usize = 62;
pub const W_FLEX_BASIS_UNIT: usize = 63;
pub const W_FLEX_BASIS_VALUE: usize = 64;
pub const W_ORDER_KIND: usize = 65;
pub const W_ORDER_VALUE: usize = 66;
pub const W_JUSTIFY_CONTENT: usize = 67;
pub const W_ALIGN_ITEMS: usize = 68;
pub const W_ALIGN_SELF: usize = 69;
pub const W_ALIGN_CONTENT: usize = 70;
pub const W_JUSTIFY_ITEMS: usize = 71;
pub const W_JUSTIFY_SELF: usize = 72;
pub const W_ASPECT_RATIO_KIND: usize = 73;
pub const W_ASPECT_RATIO_VALUE: usize = 74;
pub const W_FONT_SIZE_KIND: usize = 75;
pub const W_FONT_SIZE_VALUE: usize = 76;
pub const W_LINE_HEIGHT_KIND: usize = 77;
pub const W_LINE_HEIGHT_VALUE: usize = 78;
pub const W_TEXT_ALIGN: usize = 79;
pub const W_WHITE_SPACE: usize = 80;
pub const W_Z_INDEX_KIND: usize = 81;
pub const W_Z_INDEX_VALUE: usize = 82;
pub const W_OPACITY_KIND: usize = 83;
pub const W_OPACITY_VALUE: usize = 84;
pub const W_VERTICAL_ALIGN: usize = 85;

// Paint / font words.
pub const W_BORDER_STYLE: usize = 86;
pub const W_VISIBILITY: usize = 87;
pub const W_POINTER_EVENTS: usize = 88;
pub const W_BG_COLOR_R: usize = 89;
pub const W_BG_COLOR_G: usize = 90;
pub const W_BG_COLOR_B: usize = 91;
pub const W_BG_COLOR_A: usize = 92;
pub const W_COLOR_R: usize = 93;
pub const W_COLOR_G: usize = 94;
pub const W_COLOR_B: usize = 95;
pub const W_COLOR_A: usize = 96;
pub const W_BORDER_COLOR_R: usize = 97;
pub const W_BORDER_COLOR_G: usize = 98;
pub const W_BORDER_COLOR_B: usize = 99;
pub const W_BORDER_COLOR_A: usize = 100;
pub const W_RADIUS_TL: usize = 101;
pub const W_RADIUS_TR: usize = 102;
pub const W_RADIUS_BR: usize = 103;
pub const W_RADIUS_BL: usize = 104;
pub const W_LETTER_SPACING: usize = 105;
pub const W_FONT_WEIGHT: usize = 106;
pub const W_TEXT_TRANSFORM: usize = 107;

// Side-table ref words.
pub const W_GRADIENT_REF: usize = 108;
pub const W_SHADOW_REF: usize = 109;
pub const W_TRANSFORM_REF: usize = 110;
pub const W_CLIP_SHAPE_REF: usize = 111;
pub const W_FILTER_REF: usize = 112;
pub const W_BACKDROP_FILTER_REF: usize = 113;
pub const W_BG_LAYERS_REF: usize = 114;
pub const W_GRID_TRACKS_REF: usize = 115;
pub const W_ANIMATION_REF: usize = 116;
pub const W_TEXT_EXTRAS_REF: usize = 117;
pub const W_TABLE_STYLE_REF: usize = 118;
pub const W_IMAGE_REF: usize = 119;

// Schema rev marker (word 0) + rev1 extension words 120..127 (M112).
pub const STYLE_SCHEMA_REV_0: u32 = 0;
pub const STYLE_SCHEMA_REV_1: u32 = 1;
/// Schema rev 2 (M369 W3.5 S4b): rev1 payload words 120..125 + extras pack
/// in words 126/127 (see `rev1.rs` rev2 validation).
pub const STYLE_SCHEMA_REV_2: u32 = 2;
/// Schema rev 3 (M441): rev2 payload words 120..127 plus the
/// `background-clip: text` flag in word 126 bit 20 (see `rev1.rs` rev3
/// validation). Rev2 records stay byte-identical and keep rejecting bit 20.
pub const STYLE_SCHEMA_REV_3: u32 = 3;
pub const W_DISPLAY_OVERRIDE: usize = 120;
pub const W_TEXT_OVERFLOW: usize = 121;
pub const W_VERTICAL_ALIGN_UNIT: usize = 122;
pub const W_VERTICAL_ALIGN_VALUE: usize = 123;
pub const W_FONT_CHAIN_ID: usize = 124;
pub const W_TRANSFORM_PCT_FLAGS: usize = 125;
/// Rev0/rev1 reserved zero; rev2 extras flags word (M369).
pub const W_RESERVED_126: usize = 126;
/// Rev0/rev1 reserved zero; rev2 extras ref word (M369).
pub const W_RESERVED_127: usize = 127;
pub const W_EXTRAS_FLAGS: usize = 126;
pub const W_EXTRAS_REF: usize = 127;

// Rev2 word 126 packed extras flags (mirror STYLE_V2_REV2_FLAG in
// src/air-contracts/style-record-v2.mjs); rev3 reuses the word and adds
// bit 20 (mirror STYLE_V2_REV3_FLAG).
pub const EXTRAS_MIX_BLEND_SHIFT: u32 = 0;
pub const EXTRAS_MIX_BLEND_MASK: u32 = 0x1f;
pub const EXTRAS_ISOLATION_SHIFT: u32 = 5;
pub const EXTRAS_ISOLATION_MASK: u32 = 0x3;
pub const EXTRAS_TEXT_DECORATION_SHIFT: u32 = 7;
pub const EXTRAS_TEXT_DECORATION_MASK: u32 = 0x3;
pub const EXTRAS_SELECTION_STYLE_SHIFT: u32 = 9;
pub const EXTRAS_SELECTION_STYLE_BIT: u32 = 1 << 9;
pub const EXTRAS_TEXT_GRADIENT_SHIFT: u32 = 10;
pub const EXTRAS_TEXT_GRADIENT_BIT: u32 = 1 << 10;
pub const EXTRAS_RADIUS_PERCENT_SHIFT: u32 = 11;
pub const EXTRAS_RADIUS_PERCENT_MASK: u32 = 0xf;
pub const EXTRAS_OUTLINE_STYLE_SHIFT: u32 = 15;
pub const EXTRAS_OUTLINE_STYLE_MASK: u32 = 0xf;
pub const EXTRAS_OUTLINE_WIDTH_PRESENT_SHIFT: u32 = 19;
pub const EXTRAS_OUTLINE_WIDTH_PRESENT_BIT: u32 = 1 << 19;
/// Rev2 word 126 known mask (bits 20..31 reserved zero).
pub const EXTRAS_FLAGS_KNOWN_MASK: u32 = 0xfffff;
/// Rev3 word 126 bit 20: the node's own effective `background-clip` is the
/// single keyword `text` (M441). Bits 21..31 stay reserved zero.
pub const EXTRAS_BACKGROUND_CLIP_TEXT_SHIFT: u32 = 20;
pub const EXTRAS_BACKGROUND_CLIP_TEXT_BIT: u32 = 1 << 20;
/// Rev3 word 126 known mask: the rev2 mask plus bit 20.
pub const EXTRAS_FLAGS_KNOWN_MASK_V3: u32 = 0x1fffff;

// Rev2 mix-blend-mode codes (mirror render kernel BLEND_CODE_* and JS
// STYLE_V2_REV2_BLEND: 0 normal, 1 multiply .. 15 luminosity, 16 plus-lighter).
pub const BLEND_CODE_NORMAL: u32 = 0;
pub const BLEND_CODE_MULTIPLY: u32 = 1;
pub const BLEND_CODE_SCREEN: u32 = 2;
pub const BLEND_CODE_OVERLAY: u32 = 3;
pub const BLEND_CODE_DARKEN: u32 = 4;
pub const BLEND_CODE_LIGHTEN: u32 = 5;
pub const BLEND_CODE_COLOR_DODGE: u32 = 6;
pub const BLEND_CODE_COLOR_BURN: u32 = 7;
pub const BLEND_CODE_HARD_LIGHT: u32 = 8;
pub const BLEND_CODE_SOFT_LIGHT: u32 = 9;
pub const BLEND_CODE_DIFFERENCE: u32 = 10;
pub const BLEND_CODE_EXCLUSION: u32 = 11;
pub const BLEND_CODE_HUE: u32 = 12;
pub const BLEND_CODE_SATURATION: u32 = 13;
pub const BLEND_CODE_COLOR: u32 = 14;
pub const BLEND_CODE_LUMINOSITY: u32 = 15;
pub const BLEND_CODE_PLUS_LIGHTER: u32 = 16;
pub const BLEND_CODE_MAX: u32 = 16;

// Rev2 isolation codes.
pub const ISOLATION_CODE_AUTO: u32 = 0;
pub const ISOLATION_CODE_ISOLATE: u32 = 1;
pub const ISOLATION_CODE_MAX: u32 = 1;

// Rev2 textDecoration line bits (word 126 bits 7..8).
pub const TEXT_DECORATION_UNDERLINE: u32 = 1 << 0;
pub const TEXT_DECORATION_LINE_THROUGH: u32 = 1 << 1;
pub const TEXT_DECORATION_MASK: u32 = 0b11;

// Rev2 radiusPercent per-corner bits (word 126 bits 11..14).
pub const RADIUS_PERCENT_TOP_LEFT: u32 = 1 << 0;
pub const RADIUS_PERCENT_TOP_RIGHT: u32 = 1 << 1;
pub const RADIUS_PERCENT_BOTTOM_RIGHT: u32 = 1 << 2;
pub const RADIUS_PERCENT_BOTTOM_LEFT: u32 = 1 << 3;
pub const RADIUS_PERCENT_MASK: u32 = 0b1111;

// Rev2 outlineStyle codes (word 126 bits 15..18; 0 = none/unset).
pub const OUTLINE_STYLE_NONE: u32 = 0;
pub const OUTLINE_STYLE_AUTO: u32 = 1;
pub const OUTLINE_STYLE_DOTTED: u32 = 2;
pub const OUTLINE_STYLE_DASHED: u32 = 3;
pub const OUTLINE_STYLE_SOLID: u32 = 4;
pub const OUTLINE_STYLE_DOUBLE: u32 = 5;
pub const OUTLINE_STYLE_GROOVE: u32 = 6;
pub const OUTLINE_STYLE_RIDGE: u32 = 7;
pub const OUTLINE_STYLE_INSET: u32 = 8;
pub const OUTLINE_STYLE_OUTSET: u32 = 9;
pub const OUTLINE_STYLE_MAX: u32 = 9;

// Rev1 word 120 displayOverride codes (mirror layout SIDE_DISPLAY_*).
pub const SIDE_DISPLAY_UNSET: u32 = 0;
pub const SIDE_DISPLAY_NONE: u32 = 1;
pub const SIDE_DISPLAY_BLOCK: u32 = 2;
pub const SIDE_DISPLAY_INLINE: u32 = 3;
pub const SIDE_DISPLAY_INLINE_BLOCK: u32 = 4;
pub const SIDE_DISPLAY_FLEX: u32 = 5;
pub const SIDE_DISPLAY_INLINE_FLEX: u32 = 6;
pub const SIDE_DISPLAY_GRID: u32 = 7;
pub const SIDE_DISPLAY_INLINE_GRID: u32 = 8;
pub const SIDE_DISPLAY_TABLE: u32 = 9;
pub const SIDE_DISPLAY_INLINE_TABLE: u32 = 10;
pub const SIDE_DISPLAY_LIST_ITEM: u32 = 11;
pub const SIDE_DISPLAY_CONTENTS: u32 = 12;
pub const SIDE_DISPLAY_FLOW_ROOT: u32 = 13;
pub const SIDE_DISPLAY_TABLE_ROW: u32 = 14;
pub const SIDE_DISPLAY_TABLE_ROW_GROUP: u32 = 15;
pub const SIDE_DISPLAY_TABLE_HEADER_GROUP: u32 = 16;
pub const SIDE_DISPLAY_TABLE_FOOTER_GROUP: u32 = 17;
pub const SIDE_DISPLAY_TABLE_CAPTION: u32 = 18;
pub const SIDE_DISPLAY_TABLE_COLUMN: u32 = 19;
pub const SIDE_DISPLAY_TABLE_COLUMN_GROUP: u32 = 20;
pub const SIDE_DISPLAY_TABLE_CELL: u32 = 21;

// Rev1 word 121 textOverflow codes.
pub const TEXT_OVERFLOW_UNSET: u32 = 0;
pub const TEXT_OVERFLOW_CLIP: u32 = 1;
pub const TEXT_OVERFLOW_ELLIPSIS: u32 = 2;

// Rev1 words 122/123 vertical-align numeric unit tags.
pub const VA_UNIT_NONE: u32 = 0;
pub const VA_UNIT_PX: u32 = 1;
pub const VA_UNIT_PERCENT: u32 = 2;
pub const VA_UNIT_EM: u32 = 3;
pub const VA_UNIT_REM: u32 = 4;
pub const VA_UNIT_VW: u32 = 5;
pub const VA_UNIT_VH: u32 = 6;

// Rev1 word 125 transformPctFlags bits (mirror TRANSFORM_PCT_* in layout).
pub const TRANSFORM_PCT_TRANSLATE_X: u32 = 1;
pub const TRANSFORM_PCT_TRANSLATE_Y: u32 = 2;
pub const TRANSFORM_PCT_SCALE_X: u32 = 4;
pub const TRANSFORM_PCT_SCALE_Y: u32 = 8;
pub const TRANSFORM_PCT_MASK: u32 = 15;

// StyleRecord v2 unit tags (STYLE_V2_UNIT).
pub const U2_NONE: u32 = 0;
pub const U2_PX: u32 = 1;
pub const U2_PERCENT: u32 = 2;
pub const U2_EM: u32 = 3;
pub const U2_REM: u32 = 4;
pub const U2_VW: u32 = 5;
pub const U2_VH: u32 = 6;
pub const U2_AUTO: u32 = 7;

pub const KIND_UNSET: u32 = 0;
pub const KIND_VALUE: u32 = 1;
pub const LINE_KIND_UNSET: u32 = 0;
pub const LINE_KIND_UNITLESS: u32 = 1;
pub const LINE_KIND_PX: u32 = 2;
pub const LINE_KIND_NORMAL: u32 = 3;
pub const Z_KIND_UNSET: u32 = 0;
pub const Z_KIND_INTEGER: u32 = 1;
pub const Z_KIND_AUTO: u32 = 2;
// Word 65 order kind (STYLE_V2_KIND.order.integer) and word 73
// aspect-ratio kind (STYLE_V2_KIND.aspectRatio.ratio).
pub const ORDER_KIND_UNSET: u32 = 0;
pub const ORDER_KIND_INTEGER: u32 = 1;
pub const ASPECT_RATIO_KIND_UNSET: u32 = 0;
pub const ASPECT_RATIO_KIND_RATIO: u32 = 1;

// ---- Legacy StyleRecord v1 80-word slots (STYLE_U32) ----
pub const L_DISPLAY: usize = 0;
pub const L_POSITION: usize = 1;
pub const L_LEFT_U: usize = 2;
pub const L_LEFT_V: usize = 3;
pub const L_TOP_U: usize = 4;
pub const L_TOP_V: usize = 5;
pub const L_RIGHT_U: usize = 6;
pub const L_RIGHT_V: usize = 7;
pub const L_BOTTOM_U: usize = 8;
pub const L_BOTTOM_V: usize = 9;
pub const L_WIDTH_U: usize = 10;
pub const L_WIDTH_V: usize = 11;
pub const L_HEIGHT_U: usize = 12;
pub const L_HEIGHT_V: usize = 13;
pub const L_MIN_W_U: usize = 14;
pub const L_MIN_W_V: usize = 15;
pub const L_MAX_W_U: usize = 16;
pub const L_MAX_W_V: usize = 17;
pub const L_MIN_H_U: usize = 18;
pub const L_MIN_H_V: usize = 19;
pub const L_MAX_H_U: usize = 20;
pub const L_MAX_H_V: usize = 21;
pub const L_BOX_SIZING: usize = 22;
pub const L_MT: usize = 23;
pub const L_ML: usize = 24;
pub const L_MR: usize = 25;
pub const L_MB: usize = 26;
pub const L_PT: usize = 27;
pub const L_PL: usize = 28;
pub const L_PR: usize = 29;
pub const L_PB: usize = 30;
pub const L_BT: usize = 31;
pub const L_BL: usize = 32;
pub const L_BR: usize = 33;
pub const L_BB: usize = 34;
pub const L_BORDER_STYLE: usize = 35;
pub const L_BG_COLOR_R: usize = 36;
pub const L_BG_COLOR_G: usize = 37;
pub const L_BG_COLOR_B: usize = 38;
pub const L_BG_COLOR_A: usize = 39;
pub const L_COLOR_R: usize = 40;
pub const L_COLOR_G: usize = 41;
pub const L_COLOR_B: usize = 42;
pub const L_COLOR_A: usize = 43;
pub const L_RADIUS_TL: usize = 44;
pub const L_RADIUS_TR: usize = 45;
pub const L_RADIUS_BR: usize = 46;
pub const L_RADIUS_BL: usize = 47;
pub const L_OPACITY: usize = 48;
pub const L_Z_INDEX: usize = 49;
pub const L_OVERFLOW_X: usize = 50;
pub const L_OVERFLOW_Y: usize = 51;
pub const L_FLEX_DIR: usize = 52;
pub const L_FLEX_WRAP: usize = 53;
pub const L_ALIGN_ITEMS: usize = 54;
pub const L_JUSTIFY: usize = 55;
pub const L_FLEX_GROW: usize = 56;
pub const L_FLEX_SHRINK: usize = 57;
pub const L_GAP_X: usize = 58;
pub const L_GAP_Y: usize = 59;
pub const L_FONT_SIZE: usize = 60;
pub const L_LINE_HEIGHT: usize = 61;
pub const L_LETTER_SPACING: usize = 62;
pub const L_FONT_WEIGHT: usize = 63;
pub const L_TEXT_ALIGN: usize = 64;
pub const L_WHITE_SPACE: usize = 65;
pub const L_TEXT_TRANSFORM: usize = 66;
pub const L_VISIBILITY: usize = 67;
pub const L_POINTER_EVENTS: usize = 68;
pub const L_GRAD_REF: usize = 69;
pub const L_BG_IMAGE_RES_ID: usize = 70;
pub const L_BORDER_COLOR_R: usize = 71;
pub const L_BORDER_COLOR_G: usize = 72;
pub const L_BORDER_COLOR_B: usize = 73;
pub const L_BORDER_COLOR_A: usize = 74;
pub const L_AUX_SHADOW_REF: usize = 75;
pub const L_TRANSFORM_REF: usize = 76;
pub const L_BACKDROP_BLUR: usize = 77;
pub const L_FONT_FAMILY_STR_ID: usize = 78;
pub const L_FLAGS: usize = 79;

// Legacy UNIT codes.
pub const U1_PX: u32 = 0;
pub const U1_PCT: u32 = 1;
pub const U1_AUTO: u32 = 2;
pub const U1_EM: u32 = 3;
pub const U1_REM: u32 = 4;
pub const U1_VW: u32 = 5;
pub const U1_VH: u32 = 6;
pub const U1_NONE: u32 = 7;

pub const AUX_NONE: u32 = 0xffff_ffff;

// Legacy DISPLAY codes.
pub const D_NONE: u32 = 0;
pub const D_BLOCK: u32 = 1;
pub const D_INLINE: u32 = 2;
pub const D_INLINE_BLOCK: u32 = 3;
pub const D_FLEX: u32 = 4;
pub const D_INLINE_FLEX: u32 = 5;
pub const D_GRID: u32 = 6;
pub const D_INLINE_GRID: u32 = 7;
pub const D_CONTENTS: u32 = 8;
pub const D_TABLE: u32 = 9;
pub const D_INLINE_TABLE: u32 = 10;
pub const D_TABLE_ROW_GROUP: u32 = 11;
pub const D_TABLE_HEADER_GROUP: u32 = 12;
pub const D_TABLE_FOOTER_GROUP: u32 = 13;
pub const D_TABLE_ROW: u32 = 14;
pub const D_TABLE_CELL: u32 = 15;
pub const D_TABLE_COLUMN_GROUP: u32 = 16;
pub const D_TABLE_COLUMN: u32 = 17;
pub const D_TABLE_CAPTION: u32 = 18;

// Legacy enum codes.
pub const BORDER_STYLE_NONE: u32 = 0;
pub const BORDER_STYLE_SOLID: u32 = 1;
pub const BORDER_STYLE_DASHED: u32 = 2;
pub const BORDER_STYLE_DOTTED: u32 = 3;

// STYLE_V2_ENUM codes.
pub const V2_DISPLAY: &[(&str, u32)] = &[
    ("none", 1),
    ("block", 2),
    ("inline", 3),
    ("inline-block", 4),
    ("flex", 5),
    ("inline-flex", 6),
    ("grid", 7),
    ("inline-grid", 8),
    ("table", 9),
    ("list-item", 10),
    ("contents", 11),
    ("inline-table", 12),
    ("table-cell", 13),
    ("flow-root", 14),
];
pub const V2_POSITION: &[(&str, u32)] = &[
    ("static", 1),
    ("relative", 2),
    ("absolute", 3),
    ("fixed", 4),
    ("sticky", 5),
];
pub const V2_BOX_SIZING: &[(&str, u32)] = &[("content-box", 1), ("border-box", 2)];
pub const V2_OVERFLOW: &[(&str, u32)] = &[
    ("visible", 1),
    ("hidden", 2),
    ("scroll", 3),
    ("auto", 4),
    ("clip", 5),
];
pub const V2_FLEX_DIRECTION: &[(&str, u32)] = &[
    ("row", 1),
    ("row-reverse", 2),
    ("column", 3),
    ("column-reverse", 4),
];
pub const V2_FLEX_WRAP: &[(&str, u32)] = &[("nowrap", 1), ("wrap", 2), ("wrap-reverse", 3)];
pub const V2_ALIGNMENT: &[(&str, u32)] = &[
    ("stretch", 1),
    ("flex-start", 2),
    ("flex-end", 3),
    ("center", 4),
    ("baseline", 5),
    ("start", 6),
    ("end", 7),
    ("normal", 8),
    ("auto", 9),
    ("space-between", 10),
    ("space-around", 11),
    ("space-evenly", 12),
    ("left", 13),
    ("right", 14),
    ("flow-start", 15),
    ("flow-end", 16),
    ("safe center", 17),
    ("unsafe center", 18),
    ("self-start", 19),
    ("self-end", 20),
    ("top", 21),
    ("bottom", 22),
    ("first baseline", 23),
    ("last baseline", 24),
];
pub const V2_TEXT_ALIGN: &[(&str, u32)] = &[
    ("left", 1),
    ("right", 2),
    ("center", 3),
    ("justify", 4),
    ("start", 5),
    ("end", 6),
    ("-webkit-center", 7),
    ("match-parent", 8),
    ("justify-all", 9),
];
pub const V2_WHITE_SPACE: &[(&str, u32)] = &[
    ("normal", 1),
    ("nowrap", 2),
    ("pre", 3),
    ("pre-wrap", 4),
    ("pre-line", 5),
    ("break-spaces", 6),
];
// Word 85 vertical-align keyword codes; identical order to the layout
// kernel `TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS` and JS
// `STYLE_V2_ENUM.verticalAlign`.
pub const V2_VERTICAL_ALIGN: &[(&str, u32)] = &[
    ("baseline", 1),
    ("middle", 2),
    ("top", 3),
    ("bottom", 4),
    ("text-top", 5),
    ("text-bottom", 6),
    ("sub", 7),
    ("super", 8),
];

pub fn lookup(table: &[(&str, u32)], key: &str) -> Option<u32> {
    table.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

// Side-table enum codes (SIDE_V2_*).
pub const SIDE_U2_UNSET: u32 = 0;
pub const SIDE_U2_PX: u32 = 1;
pub const SIDE_U2_PERCENT: u32 = 2;
pub const SIDE_U2_EM: u32 = 3;
pub const SIDE_U2_REM: u32 = 4;
pub const SIDE_U2_VW: u32 = 5;
pub const SIDE_U2_VH: u32 = 6;
pub const SIDE_U2_AUTO: u32 = 7;
pub const SIDE_U2_LINEAR: u32 = 8;
pub const SIDE_U2_CH: u32 = 9;

pub const BG_LAYER_COLOR: u32 = 1;
pub const BG_LAYER_GRADIENT: u32 = 2;
pub const BG_LAYER_IMAGE: u32 = 3;

pub const GRADIENT_KIND_LINEAR: u32 = 1;
pub const GRADIENT_KIND_RADIAL: u32 = 2;
pub const GRADIENT_KIND_CONIC: u32 = 3;
pub const GRADIENT_KIND_REPEATING_LINEAR: u32 = 4;
pub const GRADIENT_KIND_REPEATING_RADIAL: u32 = 5;
pub const GRADIENT_KIND_REPEATING_CONIC: u32 = 6;

pub const GRADIENT_SHAPE_UNSET: u32 = 0;
pub const GRADIENT_SHAPE_CIRCLE: u32 = 1;
pub const GRADIENT_SHAPE_ELLIPSE: u32 = 2;

pub const GRADIENT_SIZE_UNSET: u32 = 0;
pub const GRADIENT_SIZE_CLOSEST_SIDE: u32 = 1;
pub const GRADIENT_SIZE_FARTHEST_SIDE: u32 = 2;
pub const GRADIENT_SIZE_CLOSEST_CORNER: u32 = 3;
pub const GRADIENT_SIZE_FARTHEST_CORNER: u32 = 4;
pub const GRADIENT_SIZE_EXPLICIT: u32 = 5;

pub const AXIS_KIND_UNSET: u32 = 0;
pub const AXIS_KIND_KEYWORD: u32 = 1;
pub const AXIS_KIND_LENGTH: u32 = 2;
pub const AXIS_KIND_EDGE_OFFSET: u32 = 3;

pub const ANIM_ENTRY_ANIMATION: u32 = 1;
pub const ANIM_ENTRY_TRANSITION: u32 = 2;

pub const EASING_KIND_UNSET: u32 = 0;
pub const EASING_KIND_KEYWORD: u32 = 1;
pub const EASING_KIND_CUBIC_BEZIER: u32 = 2;
pub const EASING_KIND_STEPS: u32 = 3;

pub const EASING_KEYWORD_LINEAR: u32 = 1;
pub const EASING_KEYWORD_EASE: u32 = 2;
pub const EASING_KEYWORD_EASE_IN: u32 = 3;
pub const EASING_KEYWORD_EASE_OUT: u32 = 4;
pub const EASING_KEYWORD_EASE_IN_OUT: u32 = 5;
pub const EASING_KEYWORD_STEP_START: u32 = 6;
pub const EASING_KEYWORD_STEP_END: u32 = 7;

pub const STEPS_JUMP_START: u32 = 1;
pub const STEPS_JUMP_END: u32 = 2;
pub const STEPS_JUMP_NONE: u32 = 3;
pub const STEPS_JUMP_BOTH: u32 = 4;
pub const STEPS_START: u32 = 5;
pub const STEPS_END: u32 = 6;

pub const ITERATION_KIND_UNSET: u32 = 0;
pub const ITERATION_KIND_FINITE: u32 = 1;
pub const ITERATION_KIND_INFINITE: u32 = 2;

pub const ANIM_DIRECTION_UNSET: u32 = 0;
pub const ANIM_DIRECTION_NORMAL: u32 = 1;
pub const ANIM_DIRECTION_REVERSE: u32 = 2;
pub const ANIM_DIRECTION_ALTERNATE: u32 = 3;
pub const ANIM_DIRECTION_ALTERNATE_REVERSE: u32 = 4;

pub const FILL_MODE_UNSET: u32 = 0;
pub const FILL_MODE_NONE: u32 = 1;
pub const FILL_MODE_FORWARDS: u32 = 2;
pub const FILL_MODE_BACKWARDS: u32 = 3;
pub const FILL_MODE_BOTH: u32 = 4;

pub const PLAY_STATE_UNSET: u32 = 0;
pub const PLAY_STATE_RUNNING: u32 = 1;
pub const PLAY_STATE_PAUSED: u32 = 2;

pub const SHADOW_TARGET_BOX: u32 = 1;
pub const SHADOW_TARGET_TEXT: u32 = 2;
pub const SHADOW_TARGET_COMBINED: u32 = 3;

pub const CLIP_KIND_POLYGON: u32 = 1;
pub const CLIP_KIND_INSET: u32 = 2;
pub const CLIP_KIND_CIRCLE: u32 = 3;
pub const CLIP_KIND_ELLIPSE: u32 = 4;

pub const FILL_RULE_NONZERO: u32 = 1;
pub const FILL_RULE_EVENODD: u32 = 2;

pub const POS_KEYWORD_LEFT: u32 = 1;
pub const POS_KEYWORD_RIGHT: u32 = 2;
pub const POS_KEYWORD_TOP: u32 = 3;
pub const POS_KEYWORD_BOTTOM: u32 = 4;
pub const POS_KEYWORD_CENTER: u32 = 5;

pub const FILTER_KIND_BLUR: u32 = 1;
pub const FILTER_KIND_BRIGHTNESS: u32 = 2;
pub const FILTER_KIND_CONTRAST: u32 = 3;
pub const FILTER_KIND_GRAYSCALE: u32 = 4;
pub const FILTER_KIND_INVERT: u32 = 5;
pub const FILTER_KIND_OPACITY: u32 = 6;
pub const FILTER_KIND_SATURATE: u32 = 7;
pub const FILTER_KIND_SEPIA: u32 = 8;
pub const FILTER_KIND_HUE_ROTATE: u32 = 9;
pub const FILTER_KIND_URL: u32 = 10;
pub const FILTER_KIND_DROP_SHADOW: u32 = 11;

pub const FONT_STYLE_NORMAL: u32 = 1;
pub const FONT_STYLE_ITALIC: u32 = 2;
pub const FONT_STYLE_OBLIQUE: u32 = 3;

pub const WORD_BREAK_NORMAL: u32 = 1;
pub const WORD_BREAK_BREAK_ALL: u32 = 2;
pub const WORD_BREAK_KEEP_ALL: u32 = 3;
pub const WORD_BREAK_BREAK_WORD: u32 = 4;

pub const OVERFLOW_WRAP_NORMAL: u32 = 1;
pub const OVERFLOW_WRAP_BREAK_WORD: u32 = 2;
pub const OVERFLOW_WRAP_ANYWHERE: u32 = 3;

pub const TABLE_LAYOUT_AUTO: u32 = 1;
pub const TABLE_LAYOUT_FIXED: u32 = 2;
pub const BORDER_COLLAPSE_SEPARATE: u32 = 1;
pub const BORDER_COLLAPSE_COLLAPSE: u32 = 2;
pub const CAPTION_SIDE_TOP: u32 = 1;
pub const CAPTION_SIDE_BOTTOM: u32 = 2;
pub const CAPTION_SIDE_LEFT: u32 = 3;
pub const CAPTION_SIDE_RIGHT: u32 = 4;
pub const EMPTY_CELLS_SHOW: u32 = 1;
pub const EMPTY_CELLS_HIDE: u32 = 2;

pub const OBJECT_FIT_FILL: u32 = 1;
pub const OBJECT_FIT_CONTAIN: u32 = 2;
pub const OBJECT_FIT_COVER: u32 = 3;
pub const OBJECT_FIT_NONE: u32 = 4;
pub const OBJECT_FIT_SCALE_DOWN: u32 = 5;

pub const BG_SIZE_UNSET: u32 = 0;
pub const BG_SIZE_AUTO: u32 = 1;
pub const BG_SIZE_COVER: u32 = 2;
pub const BG_SIZE_CONTAIN: u32 = 3;
pub const BG_SIZE_EXPLICIT: u32 = 4;

pub const BG_REPEAT_UNSET: u32 = 0;
pub const BG_REPEAT_REPEAT: u32 = 1;
pub const BG_REPEAT_NO_REPEAT: u32 = 2;
pub const BG_REPEAT_SPACE: u32 = 3;
pub const BG_REPEAT_ROUND: u32 = 4;

pub const BG_CLIP_BORDER_BOX: u32 = 1;
pub const BG_CLIP_PADDING_BOX: u32 = 2;
pub const BG_CLIP_CONTENT_BOX: u32 = 3;
pub const BG_CLIP_TEXT: u32 = 4;

pub const BG_ORIGIN_BORDER_BOX: u32 = 1;
pub const BG_ORIGIN_PADDING_BOX: u32 = 2;
pub const BG_ORIGIN_CONTENT_BOX: u32 = 3;

pub const BG_ATTACHMENT_SCROLL: u32 = 1;
pub const BG_ATTACHMENT_FIXED: u32 = 2;
pub const BG_ATTACHMENT_LOCAL: u32 = 3;

// Grid tracks side-row enum codes (mirrors SIDE_V2_GRID_* / UST1 gridTracks
// constants in src/air-contracts/style-side-tables-core.mjs and ust1-codec.mjs).
pub const GRID_AXIS_COLUMNS: u32 = 1;
pub const GRID_AXIS_ROWS: u32 = 2;
pub const GRID_AXIS_BOTH: u32 = 3;

pub const GRID_TRACK_AUTO: u32 = 1;
pub const GRID_TRACK_LENGTH: u32 = 2;
pub const GRID_TRACK_FR: u32 = 3;
pub const GRID_TRACK_MIN_CONTENT: u32 = 4;
pub const GRID_TRACK_MAX_CONTENT: u32 = 5;
pub const GRID_TRACK_MINMAX: u32 = 6;
pub const GRID_TRACK_FIT_CONTENT: u32 = 7;
pub const GRID_TRACK_REPEAT: u32 = 8;
pub const GRID_TRACK_LINE_NAMES: u32 = 9;

pub const GRID_REPEAT_UNSET: u32 = 0;
pub const GRID_REPEAT_INTEGER: u32 = 1;
pub const GRID_REPEAT_AUTO_FILL: u32 = 2;
pub const GRID_REPEAT_AUTO_FIT: u32 = 3;

pub const GRID_AUTO_FLOW_ROW: u32 = 1;
pub const GRID_AUTO_FLOW_COLUMN: u32 = 2;
pub const GRID_AUTO_FLOW_DENSE: u32 = 4;
pub const GRID_AUTO_FLOW_KNOWN: u32 = 7;

pub const GRID_FLAG_EXPLICIT: u32 = 1;
pub const GRID_FLAGS_KNOWN: u32 = 1;

pub const GRID_LINE_AUTO: u32 = 0;
pub const GRID_LINE_INTEGER: u32 = 1;
pub const GRID_LINE_SPAN: u32 = 2;
pub const GRID_LINE_NAMED: u32 = 3;
pub const GRID_LINE_SPAN_NAMED: u32 = 4;

/// AST1 header flag bit2 (safe-area insets follow the header flags).
pub const TREE_FLAG_SAFE_AREA_INSETS: u32 = 4;
/// AST1 header flag bit3 (M248: 32-byte media-context block with pointer /
/// hover / any-pointer / any-hover / prefers-reduced-motion / aspect-ratio and
/// the global pseudo-state bitmask follows the flags word).
pub const TREE_FLAG_MEDIA_CONTEXT: u32 = 8;

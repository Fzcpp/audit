//! StyleRecord v2 paint-word decoding for the render-plan slice.
//!
//! Word indices mirror `src/air-contracts/style-record-v2.mjs` and
//! `crates/audit-layout-kernel/src/style.rs` `typed_style_v2`; paint/font words
//! 86..107 mirror `STYLE_V2_PAINT_WORD` in
//! `src/air-style/style-record-v2-emit.mjs`. Word 87 is the computed
//! `visibility` enum (`src/air-contracts/style-contract.mjs` `VISIBILITY`:
//! 0 visible, 1 hidden, 2 collapse; any non-zero code hides, codes > 2 fail
//! closed as `FEATURE_UNKNOWN_ENUM`). Word 108 is the gradient side-ref
//! id (`0` / `AUX_NONE` = none, otherwise a 1-based gradient row id, decoded
//! into `gradient_ref`); word 110 is the transform side-ref id (same 1-based
//! row id convention, decoded into `transform_ref`). Under Cargo feature
//! `abi-v2` words 109 (shadow) and 114 (background layers) are decoded into
//! `shadow_ref` / `background_layers_ref`; the remaining SideRef words
//! (111..119 minus the consumed ones) are reported as an unsupported feature
//! for the slicing contract (the caller decides when to fail closed).
//!
//! Schema rev 2 (M369) words 126/127 carry the extras pack (mixBlendMode /
//! isolation / text-decoration / selection / textGradient / radiusPercent /
//! outline); schema rev 3 (M441) keeps that exact payload and assigns word
//! 126 bit 20 to `background-clip: text` (`background_clip_text`). Both are
//! decoded only under Cargo feature `abi-v3`.

use crate::{clamp01, f32_bits_to_f64, finite_or};

pub const STYLE_V2_STRIDE_WORDS: usize = 128;

pub const WORD_SCHEMA_REV: usize = 0;
pub const WORD_DISPLAY: usize = 1;
pub const WORD_OVERFLOW: usize = 4;
pub const WORD_OVERFLOW_X: usize = 5;
pub const WORD_OVERFLOW_Y: usize = 6;
pub const WORD_BORDER_TOP_WIDTH_UNIT: usize = 35;
pub const WORD_BORDER_TOP_WIDTH_VALUE: usize = 36;
pub const WORD_PADDING_TOP_UNIT: usize = 27;
pub const WORD_Z_INDEX_KIND: usize = 81;
pub const WORD_Z_INDEX_VALUE: usize = 82;
pub const WORD_OPACITY_KIND: usize = 83;
pub const WORD_OPACITY_VALUE: usize = 84;
pub const WORD_BORDER_STYLE: usize = 86;
pub const WORD_VISIBILITY: usize = 87;
pub const WORD_BACKGROUND_COLOR_R: usize = 89;
pub const WORD_COLOR_R: usize = 93;
pub const WORD_BORDER_COLOR_R: usize = 97;
pub const WORD_BORDER_RADIUS_TL: usize = 101;
pub const WORD_LETTER_SPACING: usize = 105;
pub const WORD_FONT_WEIGHT: usize = 106;
/// Font size scalar slot (kind 0 unset / 1 value + f32 bits, M268): read by
/// the text decoration bar geometry (`textDecorationBars` auto thickness and
/// offsets); unset / non-finite falls back to 16 px like JS `finiteOr`.
pub const WORD_FONT_SIZE_KIND: usize = 75;
pub const WORD_FONT_SIZE_VALUE: usize = 76;
pub const WORD_GRADIENT_REF: usize = 108;
pub const WORD_SIDE_REF_FIRST: usize = 108;
pub const WORD_TRANSFORM_REF: usize = 110;
pub const WORD_SIDE_REF_UNSUPPORTED_FIRST: usize = 109;
pub const WORD_SIDE_REF_LAST: usize = 119;
pub const WORD_RESERVED_FIRST: usize = 120;
/// StyleRecord v2 schema rev 0 (legacy) / rev 1 (M112 extension words
/// 120..125) / rev 2 (M369 W3.5 S4b: rev1 payload + extras pack words
/// 126/127) / rev 3 (M441: rev2 payload + word 126 bit 20
/// `background-clip: text`). Rev 1/rev 2/rev 3 are accepted only under Cargo
/// feature `abi-v3`; v1/v2 artifacts keep rejecting any rev non-zero record
/// byte-identically.
pub const SCHEMA_REV_0: u32 = 0;
pub const SCHEMA_REV_1: u32 = 1;
pub const SCHEMA_REV_2: u32 = 2;
pub const SCHEMA_REV_3: u32 = 3;
/// First word after the rev1 extension payload (words 120..125) that stays
/// reserved and must be zero in rev 0 and rev 1 records (rev 2 uses 126/127).
pub const WORD_RESERVED_REV1_FIRST: usize = 126;
/// Rev2 extras flags word (word 126) and extras ref word (word 127).
pub const WORD_EXTRAS_FLAGS: usize = 126;
pub const WORD_EXTRAS_REF: usize = 127;
/// Rev2 word 126 packed extras flag layout (mirror
/// `crates/audit-style-kernel/src/contract.rs` / JS `STYLE_V2_REV2_FLAG`).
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
/// Rev3 word 126 bit 20 (M441): the node's own effective `background-clip` is
/// the single keyword `text`. Bits 21..31 stay reserved zero.
pub const EXTRAS_BACKGROUND_CLIP_TEXT_SHIFT: u32 = 20;
pub const EXTRAS_BACKGROUND_CLIP_TEXT_BIT: u32 = 1 << 20;
/// Rev3 word 126 known mask: the rev2 mask plus bit 20.
pub const EXTRAS_FLAGS_KNOWN_MASK_V3: u32 = 0x1fffff;
/// Rev2 enum maxima (mixBlendMode 0..16, isolation 0..1, outlineStyle 0..9).
pub const BLEND_CODE_MAX: u32 = 16;
pub const ISOLATION_CODE_MAX: u32 = 1;
pub const OUTLINE_STYLE_MAX: u32 = 9;

pub const UNIT_UNSET: u32 = 0;
pub const UNIT_PX: u32 = 1;

pub const DISPLAY_NONE_CODE: u32 = 1;
pub const OVERFLOW_MAX_CODE: u32 = 5;
/// `VISIBILITY` enum max code (`style-contract.mjs`: 0 visible, 1 hidden,
/// 2 collapse). Any non-zero code hides the node's own paint; codes above 2
/// fail closed as `FEATURE_UNKNOWN_ENUM`.
pub const VISIBILITY_MAX_CODE: u32 = 2;

pub const BORDER_STYLE_NONE: u32 = 0;
pub const BORDER_STYLE_SOLID: u32 = 1;
pub const BORDER_STYLE_DASHED: u32 = 2;
pub const BORDER_STYLE_DOTTED: u32 = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StyleError {
    /// Structurally invalid record (bad schema rev, reserved words, short row).
    Protocol,
    /// Well-formed record carrying a feature outside this PoC slice.
    Unsupported(u32),
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedStyle {
    pub display_none: bool,
    /// StyleRecord v2 word 87 computed `visibility` (0 visible, 1 hidden,
    /// 2 collapse): true for any non-zero code. Hidden elements skip their
    /// own paint but still walk children with clip / opacity / inherited text
    /// context; hidden text and pseudo nodes return early.
    pub visibility_hidden: bool,
    pub overflow_x_clips: bool,
    pub overflow_y_clips: bool,
    pub z_index: i32,
    pub opacity: f64,
    /// [top, right, bottom, left] CSS px.
    pub border_widths: [f64; 4],
    /// max of the four side widths (mirrors normalizeStyle / normalizeStyleRecord).
    pub border_width: f64,
    /// [top, right, bottom, left] padding px (words 27..34 unit/value pairs, px
    /// only; non-px units decode as 0 and set `padding_non_px`). Used by the
    /// pseudo content-box computation (`contentBoxRect`).
    pub padding_widths: [f64; 4],
    /// True when any padding unit word is set to a non-px unit.
    pub padding_non_px: bool,
    pub border_style: u32,
    /// Resolved `font-size` px (words 75/76; kind 0 unset / non-finite -> 16).
    pub font_size: f64,
    pub bg_color: [f64; 4],
    pub color: [f64; 4],
    pub border_color: [f64; 4],
    /// [tl, tr, br, bl] numeric px radii.
    pub radius: [f64; 4],
    /// StyleRecord v2 word 108 raw gradient side-ref id (1-based row id);
    /// 0 and `GRADIENT_REF_NONE` (`AUX_NONE`) both decode to `None`.
    pub gradient_ref: Option<u32>,
    /// StyleRecord v2 word 110 raw transform side-ref id (1-based row id);
    /// 0 and `AUX_NONE` both decode to `None`.
    pub transform_ref: Option<u32>,
    /// First non-zero SideRef word 109..119 mapped to a feature code (2..12),
    /// if any. Used for visible-node attribution (unchanged).
    pub side_ref_feature: Option<u32>,
    /// First non-zero *non-paint-only* unsupported SideRef word 109..119 mapped
    /// to a feature code (2..12), if any. A visibility-hidden element skips
    /// paint-only words 112/113/114/119 but rejects on this feature, so a
    /// paint-only word earlier in the row (e.g. 114 backgroundLayers) can
    /// never mask a later inherited-context / non-paint word (e.g. 117
    /// textExtras -> feature 10). Under `abi-v2` the consumed words are
    /// skipped by the same scan as `side_ref_feature`.
    pub side_ref_non_paint_feature: Option<u32>,
    /// StyleRecord v2 word 111 raw clipShapes side-ref id (1-based row id)
    /// under Cargo feature `abi-v2`; 0 and `SIDE_REF_NONE` both decode to
    /// `None`. When the feature is off word 111 stays in `side_ref_feature`
    /// and fails closed with feature code 4.
    #[cfg(feature = "abi-v2")]
    pub clip_shape_ref: Option<u32>,
    /// StyleRecord v2 word 109 raw shadows side-ref id (1-based row id) under
    /// Cargo feature `abi-v2`; 0 and `SIDE_REF_NONE` both decode to `None`.
    #[cfg(feature = "abi-v2")]
    pub shadow_ref: Option<u32>,
    /// StyleRecord v2 word 114 raw backgroundLayers side-ref id (1-based row
    /// id) under Cargo feature `abi-v2`; 0 and `SIDE_REF_NONE` both decode to
    /// `None`.
    #[cfg(feature = "abi-v2")]
    pub background_layers_ref: Option<u32>,
    /// StyleRecord v2 word 112 raw filters side-ref id (1-based row id) under
    /// Cargo feature `abi-v2`; 0 and `SIDE_REF_NONE` both decode to `None`.
    #[cfg(feature = "abi-v2")]
    pub filter_ref: Option<u32>,
    /// StyleRecord v2 word 113 raw backdropFilters side-ref id (1-based row
    /// id) under Cargo feature `abi-v2`; 0 and `SIDE_REF_NONE` both decode to
    /// `None`.
    #[cfg(feature = "abi-v2")]
    pub backdrop_filter_ref: Option<u32>,
    /// StyleRecord v2 word 117 raw textExtras side-ref id (1-based row id)
    /// under Cargo feature `abi-v2`; 0 and `SIDE_REF_NONE` both decode to
    /// `None`.
    #[cfg(feature = "abi-v2")]
    pub text_extras_ref: Option<u32>,
    /// StyleRecord v2 word 119 raw images side-ref id (1-based row id) under
    /// Cargo feature `abi-v5`; 0 and `SIDE_REF_NONE` both decode to `None`.
    /// When the feature is off word 119 stays in `side_ref_feature` and fails
    /// closed with feature code 12.
    #[cfg(feature = "abi-v5")]
    pub images_ref: Option<u32>,
    /// Rev2 word 126 mixBlendMode code (0 normal/unset, 1..15 multiply ..
    /// luminosity, 16 plus-lighter; mirrors `BLEND_CODE_*`). Zero for rev0/rev1.
    pub mix_blend_mode: u32,
    /// Rev2 word 126 isolation code (0 auto/unset, 1 isolate).
    pub isolation: u32,
    /// Rev2 word 126 textDecoration line bits (bit0 underline, bit1
    /// line-through).
    pub text_decoration_bits: u32,
    /// Rev2 word 126 selectionStyle present bit (`::selection` style row).
    pub selection_style: bool,
    /// Rev2 word 127 textGradientRef (1-based gradients row id; 0 = none).
    pub text_gradient_ref: u32,
    /// Rev2 word 126 radiusPercent per-corner mask (bits 0..3 TL/TR/BR/BL).
    pub radius_percent: u32,
    /// Rev2 word 126 outlineStyle code (0 none/unset, 1..9).
    pub outline_style: u32,
    /// Rev2 word 126 outline width-present marker bit.
    pub outline_width_present: bool,
    /// Rev3 word 126 bit 20: the node's own effective `background-clip` is the
    /// single keyword `text` (false for rev0/rev1/rev2).
    pub background_clip_text: bool,
}

fn decode_enum(row: &[u32], word: usize, max_code: u32) -> Result<u32, StyleError> {
    let code = row[word];
    if code > max_code {
        return Err(StyleError::Unsupported(crate::FEATURE_UNKNOWN_ENUM));
    }
    Ok(code)
}

fn overflow_code(row: &[u32], word: usize, fallback: u32) -> Result<u32, StyleError> {
    let code = row[word];
    let code = if code == 0 { fallback } else { code };
    if code > OVERFLOW_MAX_CODE {
        return Err(StyleError::Unsupported(crate::FEATURE_UNKNOWN_ENUM));
    }
    Ok(code)
}

/// Paint-only SideRef words whose fail-closed rejection is skipped for a
/// visibility-hidden element: `filters` (word 112 -> feature 5),
/// `backdropFilters` (word 113 -> feature 6), `backgroundLayers` (word 114 ->
/// feature 7) and `images` (word 119 -> feature 12). A hidden element emits no
/// own paint (mirroring JS `visit` skipping `paintBoxSurface`), so these refs
/// are never resolved; inherited-context words (109 shadows, 111 clipShapes,
/// 117 textExtras) and non-paint words (115/116/118) keep failing closed.
pub fn side_ref_feature_is_paint_only(feature: u32) -> bool {
    matches!(
        feature,
        crate::FEATURE_FILTER_CHAIN
            | crate::FEATURE_BACKDROP_FILTER_CHAIN
            | crate::FEATURE_BACKGROUND_LAYERS
            | crate::FEATURE_IMAGES
    )
}

/// v2 overflow keyword codes: 0 unset, 1 visible .. 5 clip; anything but
/// visible clips (matches `style.overflowX !== OVERFLOW.VISIBLE`).
fn overflow_clips(code: u32) -> bool {
    code != 0 && code != 1
}

/// Decode the full paint subset. `display`/`overflow`/`border width unit`/
/// `visibility`/`opacity`/`z-index` kinds are validated here; the gradient
/// ref (word 108) is surfaced through `gradient_ref` and the remaining SideRef
/// words (109..119) through `side_ref_feature` so the caller can prune
/// `display:none` subtrees before failing closed. Visibility is decoded as an
/// enum (0 visible / 1 hidden / 2 collapse, >2 -> `FEATURE_UNKNOWN_ENUM`) and
/// surfaced as `visibility_hidden`; it is not an unsupported feature.
pub fn decode_style(row: &[u32]) -> Result<DecodedStyle, StyleError> {
    if row.len() < STYLE_V2_STRIDE_WORDS {
        return Err(StyleError::Protocol);
    }
    #[cfg(not(feature = "abi-v3"))]
    {
        if row[WORD_SCHEMA_REV] != 0 {
            return Err(StyleError::Protocol);
        }
        for &word in &row[WORD_RESERVED_FIRST..STYLE_V2_STRIDE_WORDS] {
            if word != 0 {
                return Err(StyleError::Protocol);
            }
        }
    }
    #[cfg(feature = "abi-v3")]
    validate_schema_and_reserved(row)?;
    let (mix_blend_mode, isolation, text_decoration_bits, selection_style, text_gradient_ref, radius_percent, outline_style, outline_width_present, background_clip_text) =
        if row[WORD_SCHEMA_REV] == SCHEMA_REV_2 || row[WORD_SCHEMA_REV] == SCHEMA_REV_3 {
            let flags = row[WORD_EXTRAS_FLAGS];
            (
                (flags >> EXTRAS_MIX_BLEND_SHIFT) & EXTRAS_MIX_BLEND_MASK,
                (flags >> EXTRAS_ISOLATION_SHIFT) & EXTRAS_ISOLATION_MASK,
                (flags >> EXTRAS_TEXT_DECORATION_SHIFT) & EXTRAS_TEXT_DECORATION_MASK,
                (flags & EXTRAS_SELECTION_STYLE_BIT) != 0,
                row[WORD_EXTRAS_REF],
                (flags >> EXTRAS_RADIUS_PERCENT_SHIFT) & EXTRAS_RADIUS_PERCENT_MASK,
                (flags >> EXTRAS_OUTLINE_STYLE_SHIFT) & EXTRAS_OUTLINE_STYLE_MASK,
                (flags & EXTRAS_OUTLINE_WIDTH_PRESENT_BIT) != 0,
                row[WORD_SCHEMA_REV] == SCHEMA_REV_3
                    && (flags & EXTRAS_BACKGROUND_CLIP_TEXT_BIT) != 0,
            )
        } else {
            (0, 0, 0, false, 0, 0, 0, false, false)
        };

    let display_code = decode_enum(row, WORD_DISPLAY, 14)?;
    let display_none = display_code == DISPLAY_NONE_CODE;

    let overflow = overflow_code(row, WORD_OVERFLOW, 1)?;
    let overflow_x = overflow_code(row, WORD_OVERFLOW_X, overflow)?;
    let overflow_y = overflow_code(row, WORD_OVERFLOW_Y, overflow)?;

    let mut border_widths = [0.0f64; 4];
    for (i, slot) in border_widths.iter_mut().enumerate() {
        let unit_word = WORD_BORDER_TOP_WIDTH_UNIT + i * 2;
        let value_word = WORD_BORDER_TOP_WIDTH_VALUE + i * 2;
        let unit = row[unit_word];
        match unit {
            UNIT_UNSET => *slot = 0.0,
            UNIT_PX => {
                let v = f32_bits_to_f64(row[value_word]);
                *slot = finite_or(v, 0.0).max(0.0);
            }
            _ => return Err(StyleError::Unsupported(crate::FEATURE_BORDER_WIDTH_UNIT)),
        }
    }
    let border_width = border_widths[0]
        .max(border_widths[1])
        .max(border_widths[2])
        .max(border_widths[3]);

    let mut padding_widths = [0.0f64; 4];
    let mut padding_non_px = false;
    for (i, slot) in padding_widths.iter_mut().enumerate() {
        let unit_word = WORD_PADDING_TOP_UNIT + i * 2;
        let value_word = unit_word + 1;
        match row[unit_word] {
            UNIT_UNSET => *slot = 0.0,
            UNIT_PX => {
                let v = f32_bits_to_f64(row[value_word]);
                *slot = finite_or(v, 0.0).max(0.0);
            }
            _ => {
                padding_non_px = true;
                *slot = 0.0;
            }
        }
    }

    let border_style = decode_enum(row, WORD_BORDER_STYLE, BORDER_STYLE_DOTTED)?;
    let visibility_code = decode_enum(row, WORD_VISIBILITY, VISIBILITY_MAX_CODE)?;
    let visibility_hidden = visibility_code != 0;
    let font_size = match row[WORD_FONT_SIZE_KIND] {
        0 => 16.0,
        1 => {
            let v = f32_bits_to_f64(row[WORD_FONT_SIZE_VALUE]);
            if v.is_finite() && v > 0.0 {
                v
            } else {
                16.0
            }
        }
        _ => return Err(StyleError::Unsupported(crate::FEATURE_UNKNOWN_ENUM)),
    };

    let color_at = |start: usize| -> [f64; 4] {
        [
            clamp01(f32_bits_to_f64(row[start])),
            clamp01(f32_bits_to_f64(row[start + 1])),
            clamp01(f32_bits_to_f64(row[start + 2])),
            clamp01(f32_bits_to_f64(row[start + 3])),
        ]
    };
    let bg_color = color_at(WORD_BACKGROUND_COLOR_R);
    let color = color_at(WORD_COLOR_R);
    let border_color = color_at(WORD_BORDER_COLOR_R);

    let mut radius = [0.0f64; 4];
    for (i, slot) in radius.iter_mut().enumerate() {
        let v = f32_bits_to_f64(row[WORD_BORDER_RADIUS_TL + i]);
        *slot = finite_or(v, 0.0).max(0.0);
    }

    let z_index = match row[WORD_Z_INDEX_KIND] {
        0 | 2 => 0,
        1 => row[WORD_Z_INDEX_VALUE] as i32,
        _ => return Err(StyleError::Unsupported(crate::FEATURE_UNKNOWN_ENUM)),
    };

    let opacity = match row[WORD_OPACITY_KIND] {
        0 => 1.0,
        1 => clamp01(f32_bits_to_f64(row[WORD_OPACITY_VALUE])),
        _ => return Err(StyleError::Unsupported(crate::FEATURE_UNKNOWN_ENUM)),
    };

    let gradient_ref = match row[WORD_GRADIENT_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    let transform_ref = match row[WORD_TRANSFORM_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    #[cfg(feature = "abi-v2")]
    let clip_shape_ref = match row[crate::WORD_CLIP_SHAPE_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    #[cfg(feature = "abi-v2")]
    let shadow_ref = match row[crate::WORD_SHADOW_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    #[cfg(feature = "abi-v2")]
    let background_layers_ref = match row[crate::WORD_BACKGROUND_LAYERS_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    #[cfg(feature = "abi-v2")]
    let filter_ref = match row[crate::WORD_FILTER_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    #[cfg(feature = "abi-v2")]
    let backdrop_filter_ref = match row[crate::WORD_BACKDROP_FILTER_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    #[cfg(feature = "abi-v2")]
    let text_extras_ref = match row[crate::WORD_TEXT_EXTRAS_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    #[cfg(feature = "abi-v5")]
    let images_ref = match row[crate::WORD_IMAGES_REF] {
        0 | crate::SIDE_REF_NONE => None,
        value => Some(value),
    };

    let mut side_ref_feature = None;
    let mut side_ref_non_paint_feature = None;
    for word in WORD_SIDE_REF_UNSUPPORTED_FIRST..=WORD_SIDE_REF_LAST {
        if word == WORD_TRANSFORM_REF {
            continue;
        }
        #[cfg(feature = "abi-v2")]
        if word == crate::WORD_CLIP_SHAPE_REF
            || word == crate::WORD_SHADOW_REF
            || word == crate::WORD_BACKGROUND_LAYERS_REF
            || word == crate::WORD_FILTER_REF
            || word == crate::WORD_BACKDROP_FILTER_REF
            || word == crate::WORD_TEXT_EXTRAS_REF
        {
            continue;
        }
        #[cfg(feature = "abi-v5")]
        if word == crate::WORD_IMAGES_REF {
            continue;
        }
        if row[word] != 0 {
            let feature = (word - WORD_SIDE_REF_FIRST + 1) as u32;
            if side_ref_feature.is_none() {
                side_ref_feature = Some(feature);
            }
            if side_ref_non_paint_feature.is_none()
                && !side_ref_feature_is_paint_only(feature)
            {
                side_ref_non_paint_feature = Some(feature);
            }
        }
    }

    Ok(DecodedStyle {
        display_none,
        visibility_hidden,
        overflow_x_clips: overflow_clips(overflow_x),
        overflow_y_clips: overflow_clips(overflow_y),
        z_index,
        opacity,
        border_widths,
        border_width,
        padding_widths,
        padding_non_px,
        border_style,
        font_size,
        bg_color,
        color,
        border_color,
        radius,
        gradient_ref,
        transform_ref,
        side_ref_feature,
        side_ref_non_paint_feature,
        #[cfg(feature = "abi-v2")]
        clip_shape_ref,
        #[cfg(feature = "abi-v2")]
        shadow_ref,
        #[cfg(feature = "abi-v2")]
        background_layers_ref,
        #[cfg(feature = "abi-v2")]
        filter_ref,
        #[cfg(feature = "abi-v2")]
        backdrop_filter_ref,
        #[cfg(feature = "abi-v2")]
        text_extras_ref,
        #[cfg(feature = "abi-v5")]
        images_ref,
        mix_blend_mode,
        isolation,
        text_decoration_bits,
        selection_style,
        text_gradient_ref,
        radius_percent,
        outline_style,
        outline_width_present,
        background_clip_text,
    })
}

/// Minimal z-index read used by the sibling paint-order classifier, which in
/// JS calls `getStyle(child)` on every child (including `display:none` and
/// text nodes) before pruning.
pub fn decode_z_index(row: &[u32]) -> Result<i32, StyleError> {
    #[cfg(not(feature = "abi-v3"))]
    if row.len() < STYLE_V2_STRIDE_WORDS || row[WORD_SCHEMA_REV] != 0 {
        return Err(StyleError::Protocol);
    }
    #[cfg(feature = "abi-v3")]
    if row.len() < STYLE_V2_STRIDE_WORDS || !schema_rev_supported(row[WORD_SCHEMA_REV]) {
        return Err(StyleError::Protocol);
    }
    match row[WORD_Z_INDEX_KIND] {
        0 | 2 => Ok(0),
        1 => Ok(row[WORD_Z_INDEX_VALUE] as i32),
        _ => Err(StyleError::Unsupported(crate::FEATURE_UNKNOWN_ENUM)),
    }
}

/// Under `abi-v3` (M243/M369/M441) schema rev 0 keeps the legacy reserved-word
/// rule (all of words 120..127 zero), rev 1 accepts the M112 extension payload
/// in words 120..125 while still requiring reserved words 126/127 to be zero,
/// rev 2 (M369 W3.5 S4b) keeps the rev1 payload and decodes the extras pack
/// in words 126/127 fail-closed: reserved bits 20..31 zero, mixBlendMode
/// 0..16, isolation 0..1, outlineStyle 0..9, and the textGradient presence
/// bit must equal (word 127 != 0) (matching
/// `crates/audit-style-kernel/src/rev1.rs` and the JS contract decoder), and
/// rev 3 (M441) keeps the exact rev2 payload rules while assigning word 126
/// bit 20 to the node's own effective `background-clip: text` flag (bits
/// 21..31 stay reserved zero, known mask `EXTRAS_FLAGS_KNOWN_MASK_V3`;
/// rev2 still rejects bit 20). Any other schema rev fails closed as a
/// protocol error; rev1 payload words 120..125 are not consumed by the
/// render slice (no silent reinterpretation), rev2/rev3 extras words are
/// surfaced on `DecodedStyle` without changing plan output.
#[cfg(feature = "abi-v3")]
fn validate_schema_and_reserved(row: &[u32]) -> Result<(), StyleError> {
    match row[WORD_SCHEMA_REV] {
        SCHEMA_REV_0 => {
            for &word in &row[WORD_RESERVED_FIRST..STYLE_V2_STRIDE_WORDS] {
                if word != 0 {
                    return Err(StyleError::Protocol);
                }
            }
            Ok(())
        }
        SCHEMA_REV_1 => {
            for &word in &row[WORD_RESERVED_REV1_FIRST..STYLE_V2_STRIDE_WORDS] {
                if word != 0 {
                    return Err(StyleError::Protocol);
                }
            }
            Ok(())
        }
        SCHEMA_REV_2 => validate_rev2_extras(row, EXTRAS_FLAGS_KNOWN_MASK),
        SCHEMA_REV_3 => validate_rev2_extras(row, EXTRAS_FLAGS_KNOWN_MASK_V3),
        _ => Err(StyleError::Protocol),
    }
}

/// Shared rev2/rev3 word 126/127 extras validation: the only difference is
/// the known-bit mask (`0xfffff` for rev2, `0x1fffff` for rev3).
#[cfg(feature = "abi-v3")]
fn validate_rev2_extras(row: &[u32], known_mask: u32) -> Result<(), StyleError> {
    let flags = row[WORD_EXTRAS_FLAGS];
    if (flags & !known_mask) != 0 {
        return Err(StyleError::Protocol);
    }
    if ((flags >> EXTRAS_MIX_BLEND_SHIFT) & EXTRAS_MIX_BLEND_MASK) > BLEND_CODE_MAX {
        return Err(StyleError::Protocol);
    }
    if ((flags >> EXTRAS_ISOLATION_SHIFT) & EXTRAS_ISOLATION_MASK) > ISOLATION_CODE_MAX {
        return Err(StyleError::Protocol);
    }
    if ((flags >> EXTRAS_OUTLINE_STYLE_SHIFT) & EXTRAS_OUTLINE_STYLE_MASK) > OUTLINE_STYLE_MAX {
        return Err(StyleError::Protocol);
    }
    let gradient_present = (flags & EXTRAS_TEXT_GRADIENT_BIT) != 0;
    if gradient_present != (row[WORD_EXTRAS_REF] != 0) {
        return Err(StyleError::Protocol);
    }
    Ok(())
}

#[cfg(feature = "abi-v3")]
fn schema_rev_supported(rev: u32) -> bool {
    rev == SCHEMA_REV_0 || rev == SCHEMA_REV_1 || rev == SCHEMA_REV_2 || rev == SCHEMA_REV_3
}

#[cfg(test)]
mod rev2_tests {
    use super::*;

    fn rev1_row() -> [u32; STYLE_V2_STRIDE_WORDS] {
        let mut row = [0u32; STYLE_V2_STRIDE_WORDS];
        row[WORD_SCHEMA_REV] = SCHEMA_REV_1;
        row
    }

    fn rev2_row() -> [u32; STYLE_V2_STRIDE_WORDS] {
        let mut row = rev1_row();
        row[WORD_SCHEMA_REV] = SCHEMA_REV_2;
        let mut flags = 0u32;
        flags |= 1 << EXTRAS_MIX_BLEND_SHIFT; // multiply
        flags |= 1 << EXTRAS_ISOLATION_SHIFT; // isolate
        flags |= (1 | 2) << EXTRAS_TEXT_DECORATION_SHIFT; // underline + line-through
        flags |= EXTRAS_SELECTION_STYLE_BIT;
        flags |= EXTRAS_TEXT_GRADIENT_BIT;
        flags |= (1 | 4) << EXTRAS_RADIUS_PERCENT_SHIFT; // TL + BR
        flags |= 4 << EXTRAS_OUTLINE_STYLE_SHIFT; // solid
        flags |= EXTRAS_OUTLINE_WIDTH_PRESENT_BIT;
        row[WORD_EXTRAS_FLAGS] = flags;
        row[WORD_EXTRAS_REF] = 3;
        row
    }

    #[cfg(not(feature = "abi-v3"))]
    #[test]
    fn rev2_rows_stay_rejected_without_abi_v3() {
        let row = rev2_row();
        assert_eq!(decode_style(&row), Err(StyleError::Protocol));
        assert_eq!(decode_z_index(&row), Err(StyleError::Protocol));
        let mut rev3 = rev2_row();
        rev3[WORD_SCHEMA_REV] = SCHEMA_REV_3;
        rev3[WORD_EXTRAS_FLAGS] |= EXTRAS_BACKGROUND_CLIP_TEXT_BIT;
        assert_eq!(decode_style(&rev3), Err(StyleError::Protocol));
        assert_eq!(decode_z_index(&rev3), Err(StyleError::Protocol));
    }

    #[cfg(feature = "abi-v3")]
    #[test]
    fn rev2_rows_decode_extras_slots_and_keep_plan_fields() {
        let rev0 = [0u32; STYLE_V2_STRIDE_WORDS];
        let decoded_rev0 = decode_style(&rev0).unwrap();
        let rev1 = rev1_row();
        let decoded_rev1 = decode_style(&rev1).unwrap();
        assert_eq!(decoded_rev1.mix_blend_mode, 0);
        assert_eq!(decoded_rev1.text_gradient_ref, 0);
        assert!(!decoded_rev1.selection_style);

        let decoded = decode_style(&rev2_row()).expect("rev2 accepted under abi-v3");
        // Plan-visible rev0 fields stay identical to the same row with rev0.
        assert_eq!(decoded.display_none, decoded_rev0.display_none);
        assert_eq!(decoded.bg_color, decoded_rev0.bg_color);
        assert_eq!(decoded.radius, decoded_rev0.radius);
        assert_eq!(decoded.opacity, decoded_rev0.opacity);
        // Extras slots decode exactly.
        assert_eq!(decoded.mix_blend_mode, 1);
        assert_eq!(decoded.isolation, 1);
        assert_eq!(decoded.text_decoration_bits, 3);
        assert!(decoded.selection_style);
        assert_eq!(decoded.text_gradient_ref, 3);
        assert_eq!(decoded.radius_percent, 0b0101);
        assert_eq!(decoded.outline_style, 4);
        assert!(decoded.outline_width_present);
        // decode_z_index mirrors the rev2 schema gate.
        assert_eq!(decode_z_index(&rev2_row()), Ok(0));
    }

    #[cfg(feature = "abi-v3")]
    #[test]
    fn rev2_rows_fail_closed_on_reserved_bits_enums_and_ref_mismatch() {
        // Reserved bits 20..31 stay zero.
        let mut bad = rev2_row();
        bad[WORD_EXTRAS_FLAGS] |= 1 << 20;
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));

        // mixBlendMode 17..31 invalid; 16 (plus-lighter) is a valid code.
        let mut bad = rev2_row();
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !EXTRAS_MIX_BLEND_MASK) | 17;
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
        let mut ok = rev2_row();
        ok[WORD_EXTRAS_FLAGS] = (ok[WORD_EXTRAS_FLAGS] & !EXTRAS_MIX_BLEND_MASK) | BLEND_CODE_MAX;
        assert!(decode_style(&ok).is_ok());

        // isolation 2..3 invalid.
        let mut bad = rev2_row();
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !(EXTRAS_ISOLATION_MASK << EXTRAS_ISOLATION_SHIFT))
            | (2 << EXTRAS_ISOLATION_SHIFT);
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));

        // outlineStyle 10..15 invalid.
        let mut bad = rev2_row();
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !(EXTRAS_OUTLINE_STYLE_MASK << EXTRAS_OUTLINE_STYLE_SHIFT))
            | (10 << EXTRAS_OUTLINE_STYLE_SHIFT);
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));

        // textGradient presence bit must match word 127.
        let mut bad = rev2_row();
        bad[WORD_EXTRAS_REF] = 0;
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
        let mut bad = rev2_row();
        bad[WORD_EXTRAS_FLAGS] &= !EXTRAS_TEXT_GRADIENT_BIT;
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));

        // Unknown schema revs still fail closed; rev1 still rejects 126/127.
        let mut bad = rev1_row();
        bad[WORD_SCHEMA_REV] = 4;
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
        for word in [126usize, 127] {
            let mut bad = rev1_row();
            bad[word] = 1;
            assert_eq!(decode_style(&bad), Err(StyleError::Protocol), "rev1 word {word}");
        }
    }

    #[cfg(feature = "abi-v3")]
    fn rev3_row() -> [u32; STYLE_V2_STRIDE_WORDS] {
        let mut row = rev2_row();
        row[WORD_SCHEMA_REV] = SCHEMA_REV_3;
        row[WORD_EXTRAS_FLAGS] |= EXTRAS_BACKGROUND_CLIP_TEXT_BIT;
        row
    }

    #[cfg(feature = "abi-v3")]
    #[test]
    fn rev3_rows_decode_background_clip_text_and_keep_rev2_fields() {
        let rev2 = rev2_row();
        let decoded_rev2 = decode_style(&rev2).expect("rev2 accepted");
        assert!(!decoded_rev2.background_clip_text, "rev2 has no background-clip:text slot");

        let decoded = decode_style(&rev3_row()).expect("rev3 accepted under abi-v3");
        // Plan-visible rev0 fields stay identical to the same row with rev0/rev2.
        assert_eq!(decoded.display_none, decoded_rev2.display_none);
        assert_eq!(decoded.bg_color, decoded_rev2.bg_color);
        assert_eq!(decoded.radius, decoded_rev2.radius);
        assert_eq!(decoded.opacity, decoded_rev2.opacity);
        // Rev2 extras slots keep their exact decoding on a rev3 row.
        assert_eq!(decoded.mix_blend_mode, 1);
        assert_eq!(decoded.isolation, 1);
        assert_eq!(decoded.text_decoration_bits, 3);
        assert!(decoded.selection_style);
        assert_eq!(decoded.text_gradient_ref, 3);
        assert_eq!(decoded.radius_percent, 0b0101);
        assert_eq!(decoded.outline_style, 4);
        assert!(decoded.outline_width_present);
        assert!(decoded.background_clip_text, "rev3 bit 20 decodes background-clip:text");
        // decode_z_index mirrors the rev3 schema gate.
        assert_eq!(decode_z_index(&rev3_row()), Ok(0));

        // All-zero rev3 payload is valid with the clip bit clear.
        let mut empty = [0u32; STYLE_V2_STRIDE_WORDS];
        empty[WORD_SCHEMA_REV] = SCHEMA_REV_3;
        let decoded_empty = decode_style(&empty).expect("empty rev3 accepted");
        assert_eq!(decoded_empty, decode_style(&[0u32; STYLE_V2_STRIDE_WORDS]).unwrap());
        assert!(!decoded_empty.background_clip_text);
    }

    #[cfg(feature = "abi-v3")]
    #[test]
    fn rev3_rows_fail_closed_on_reserved_bits_enums_ref_mismatch_and_rev4() {
        // rev2 still rejects bit 20 (its known mask stays 0xfffff).
        let mut rev2_bit20 = rev2_row();
        rev2_bit20[WORD_EXTRAS_FLAGS] |= EXTRAS_BACKGROUND_CLIP_TEXT_BIT;
        assert_eq!(decode_style(&rev2_bit20), Err(StyleError::Protocol));

        // rev3 rejects bits 21..31.
        for bit in 21..32u32 {
            let mut bad = rev3_row();
            bad[WORD_EXTRAS_FLAGS] |= 1 << bit;
            assert_eq!(decode_style(&bad), Err(StyleError::Protocol), "rev3 bit {bit}");
        }
        // rev3 keeps the rev2 enum ranges.
        let mut bad = rev3_row();
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !EXTRAS_MIX_BLEND_MASK) | 17;
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
        let mut bad = rev3_row();
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !(EXTRAS_ISOLATION_MASK << EXTRAS_ISOLATION_SHIFT))
            | (2 << EXTRAS_ISOLATION_SHIFT);
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
        let mut bad = rev3_row();
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !(EXTRAS_OUTLINE_STYLE_MASK << EXTRAS_OUTLINE_STYLE_SHIFT))
            | (10 << EXTRAS_OUTLINE_STYLE_SHIFT);
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
        // rev3 keeps the textGradient presence/ref cross-word rule.
        let mut bad = rev3_row();
        bad[WORD_EXTRAS_REF] = 0;
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
        let mut bad = rev3_row();
        bad[WORD_EXTRAS_FLAGS] &= !EXTRAS_TEXT_GRADIENT_BIT;
        assert_eq!(decode_style(&bad), Err(StyleError::Protocol));
        // rev4+ fails closed in both decode paths.
        for rev in [4u32, u32::MAX] {
            let mut bad = rev3_row();
            bad[WORD_SCHEMA_REV] = rev;
            assert_eq!(decode_style(&bad), Err(StyleError::Protocol), "rev {rev}");
            assert_eq!(decode_z_index(&bad), Err(StyleError::Protocol), "rev {rev} z-index");
        }
    }
}

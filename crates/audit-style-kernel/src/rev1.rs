//! StyleRecord v2 schema rev 1/2/3 (`M112`/`M369`/`M441`): words 120..127 validation + helpers.
//!
//! Mirrors the JS contract decoder `decodeStyleRecordV2Strict` in
//! `src/air-contracts/style-record-v2.mjs` (M136/M369/M441) and the layout kernel
//! `SIDE_DISPLAY_*` / `TRANSFORM_PCT_*` enum tables:
//!
//! | word | field | encoding |
//! |------|-------|----------|
//! | 120 | displayOverride | 0 unset, 1..21 `SIDE_DISPLAY_*` |
//! | 121 | textOverflow | 0 unset, 1 clip, 2 ellipsis |
//! | 122 | verticalAlign unit | 0 none, 1 px, 2 %, 3 em, 4 rem, 5 vw, 6 vh |
//! | 123 | verticalAlign value | f32 bits; must be 0 when unit is 0 |
//! | 124 | fontChainId | u32, 0 unset (style kernel emits 0 placeholder) |
//! | 125 | transformPctFlags | subset of `TRANSFORM_PCT_MASK` (bits 0..3) |
//! | 126 | extrasFlags (rev2/rev3) | packed extras-only slots (see below) |
//! | 127 | extrasRef (rev2/rev3) | textGradientRef, 1-based gradients row id |
//!
//! rev 0 records must keep every word 120..127 zero; rev 1 records keep words
//! 126..127 zero. rev 2 (M369 W3.5 S4b) reuses the exact rev1 payload in
//! words 120..125 and adds the extras-only pack:
//!   - word 126 bits 0..4 mixBlendMode (0..16), bits 5..6 isolation (0..1),
//!     bits 7..8 textDecoration lines (underline 1 / line-through 2), bit 9
//!     selectionStyle, bit 10 textGradient present, bits 11..14
//!     radiusPercent per-corner mask, bits 15..18 outlineStyle (0..9), bit 19
//!     outlineWidthPresent, bits 20..31 reserved zero;
//!   - word 127 textGradientRef; bit 10 of word 126 must equal
//!     (word 127 != 0).
//! rev 3 (M441) reuses the exact rev2 payload and assigns word 126 bit 20
//! (`EXTRAS_BACKGROUND_CLIP_TEXT_BIT`) to the node's own effective
//! `background-clip: text` single-keyword flag; bits 21..31 stay reserved
//! zero (`EXTRAS_FLAGS_KNOWN_MASK_V3` = 0x1fffff). rev 2 records still reject
//! bit 20 (`EXTRAS_FLAGS_KNOWN_MASK` = 0xfffff).
//! Any other schema rev is rejected. The decoder supports rev 0, rev 1, rev 2
//! and rev 3 strictly (no silent rev0 payload with rev1/rev2/rev3 bits and no
//! rev1/rev2/rev3 payload with a rev0 header).

use crate::contract::*;
use crate::side_tables::TransformRow;

/// Decoded rev1/rev2 overlay (all zero for a rev0 record).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ValidatedRecord {
    pub schema_rev: u32,
    pub display_override: u32,
    pub text_overflow: u32,
    pub vertical_align_unit: u32,
    pub vertical_align_value_bits: u32,
    pub font_chain_id: u32,
    pub transform_pct_flags: u32,
    // Rev2 extras-only slots (zero for rev0/rev1).
    pub extras_flags: u32,
    pub mix_blend_mode: u32,
    pub isolation: u32,
    pub text_decoration_bits: u32,
    pub selection_style: bool,
    pub text_gradient_ref: u32,
    pub radius_percent: u32,
    pub outline_style: u32,
    pub outline_width_present: bool,
    /// Rev3 word 126 bit 20: own effective `background-clip` is the single
    /// keyword `text` (false for rev0/rev1/rev2).
    pub background_clip_text: bool,
}

/// Fail-closed validation error; `code()` strings match the JS contract
/// decoder and `word()` / `field()` point at the offending rev1/rev2 word.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordValidationError {
    ReservedWordNonZero { word: usize, value: u32 },
    UnsupportedSchemaRev(u32),
    InvalidEnum { field: &'static str, word: usize, value: u32 },
    InvalidUnit { value: u32 },
    UnitValueMismatch { value: u32 },
    NonFiniteF32 { value: u32 },
    FontChainOutOfRange { value: u32, registry_size: u32 },
    InvalidTransformPctFlags { value: u32 },
    TransformPctFlagsMismatch { declared: u32, expected: u32 },
    InvalidExtrasFlags { word: usize, value: u32 },
    ExtrasRefMismatch { value: u32 },
    GradientRefOutOfRange { value: u32, registry_size: u32 },
}

impl RecordValidationError {
    /// Stable machine-readable code (same vocabulary as the JS contract).
    pub fn code(&self) -> &'static str {
        match self {
            RecordValidationError::ReservedWordNonZero { .. } => "ReservedWordNonZero",
            RecordValidationError::UnsupportedSchemaRev(_) => "UnsupportedSchemaRev",
            RecordValidationError::InvalidEnum { .. } => "InvalidEnum",
            RecordValidationError::InvalidUnit { .. } => "InvalidUnit",
            RecordValidationError::UnitValueMismatch { .. } => "UnitValueMismatch",
            RecordValidationError::NonFiniteF32 { .. } => "NonFiniteF32",
            RecordValidationError::FontChainOutOfRange { .. } => "FontChainOutOfRange",
            RecordValidationError::InvalidTransformPctFlags { .. } => "InvalidTransformPctFlags",
            RecordValidationError::TransformPctFlagsMismatch { .. } => "TransformPctFlagsMismatch",
            RecordValidationError::InvalidExtrasFlags { .. } => "InvalidExtrasFlags",
            RecordValidationError::ExtrasRefMismatch { .. } => "ExtrasRefMismatch",
            RecordValidationError::GradientRefOutOfRange { .. } => "GradientRefOutOfRange",
        }
    }

    pub fn word(&self) -> Option<usize> {
        match self {
            RecordValidationError::ReservedWordNonZero { word, .. } => Some(*word),
            RecordValidationError::UnsupportedSchemaRev(_) => Some(W_SCHEMA_REV),
            RecordValidationError::InvalidEnum { word, .. } => Some(*word),
            RecordValidationError::InvalidUnit { .. } => Some(W_VERTICAL_ALIGN_UNIT),
            RecordValidationError::UnitValueMismatch { .. } => Some(W_VERTICAL_ALIGN_VALUE),
            RecordValidationError::NonFiniteF32 { .. } => Some(W_VERTICAL_ALIGN_VALUE),
            RecordValidationError::FontChainOutOfRange { .. } => Some(W_FONT_CHAIN_ID),
            RecordValidationError::InvalidTransformPctFlags { .. } => Some(W_TRANSFORM_PCT_FLAGS),
            RecordValidationError::TransformPctFlagsMismatch { .. } => Some(W_TRANSFORM_PCT_FLAGS),
            RecordValidationError::InvalidExtrasFlags { word, .. } => Some(*word),
            RecordValidationError::ExtrasRefMismatch { .. } => Some(W_EXTRAS_REF),
            RecordValidationError::GradientRefOutOfRange { .. } => Some(W_EXTRAS_REF),
        }
    }

    pub fn field(&self) -> Option<&'static str> {
        match self {
            RecordValidationError::InvalidEnum { field, .. } => Some(*field),
            RecordValidationError::InvalidUnit { .. }
            | RecordValidationError::UnitValueMismatch { .. }
            | RecordValidationError::NonFiniteF32 { .. } => Some("verticalAlign"),
            RecordValidationError::FontChainOutOfRange { .. } => Some("fontChainId"),
            RecordValidationError::InvalidTransformPctFlags { .. }
            | RecordValidationError::TransformPctFlagsMismatch { .. } => Some("transformPctFlags"),
            RecordValidationError::InvalidExtrasFlags { .. } => Some("extrasFlags"),
            RecordValidationError::ExtrasRefMismatch { .. } => Some("textGradient"),
            RecordValidationError::GradientRefOutOfRange { .. } => Some("textGradientRef"),
            _ => None,
        }
    }
}

impl core::fmt::Display for RecordValidationError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            RecordValidationError::ReservedWordNonZero { word, value } => {
                write!(f, "reserved word {word} must be zero, got 0x{value:x}")
            }
            RecordValidationError::UnsupportedSchemaRev(rev) => {
                write!(f, "unsupported schema rev {rev} (supported: 0, 1, 2)")
            }
            RecordValidationError::InvalidEnum { field, word, value } => {
                write!(f, "{field} code {value} at word {word} is invalid")
            }
            RecordValidationError::InvalidUnit { value } => {
                write!(f, "verticalAlign unit {value} at word {W_VERTICAL_ALIGN_UNIT} is invalid")
            }
            RecordValidationError::UnitValueMismatch { value } => {
                write!(f, "verticalAlign unit 0 requires value word to be zero, got 0x{value:x}")
            }
            RecordValidationError::NonFiniteF32 { value } => {
                write!(f, "verticalAlign value 0x{value:x} must be a finite f32")
            }
            RecordValidationError::FontChainOutOfRange { value, registry_size } => {
                write!(f, "fontChainId {value} exceeds registry size {registry_size}")
            }
            RecordValidationError::InvalidTransformPctFlags { value } => {
                write!(f, "transformPctFlags 0x{value:x} has bits outside mask 0x{TRANSFORM_PCT_MASK:x}")
            }
            RecordValidationError::TransformPctFlagsMismatch { declared, expected } => {
                write!(f, "transformPctFlags 0x{declared:x} does not match expected 0x{expected:x}")
            }
            RecordValidationError::InvalidExtrasFlags { word, value } => {
                write!(f, "extrasFlags 0x{value:x} at word {word} has bits outside mask 0x{EXTRAS_FLAGS_KNOWN_MASK:x}")
            }
            RecordValidationError::ExtrasRefMismatch { value } => {
                write!(f, "textGradient presence bit must match word {W_EXTRAS_REF} (0x{value:x})")
            }
            RecordValidationError::GradientRefOutOfRange { value, registry_size } => {
                write!(f, "textGradientRef {value} exceeds gradients registry size {registry_size}")
            }
        }
    }
}

impl std::error::Error for RecordValidationError {}

/// Optional cross-record checks matching the JS contract decoder options.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ValidateOptions {
    pub font_chain_registry_size: Option<u32>,
    pub expected_transform_pct_flags: Option<u32>,
    /// Rev2: number of rows in the gradients side table (bounds word 127).
    pub gradient_registry_size: Option<u32>,
}

/// Strictly validate a 128-word StyleRecord v2 against schema rev 0, 1, 2 or 3.
pub fn validate_style_record(
    words: &[u32; 128],
    options: &ValidateOptions,
) -> Result<ValidatedRecord, RecordValidationError> {
    let schema_rev = words[W_SCHEMA_REV];
    if schema_rev == STYLE_SCHEMA_REV_0 {
        for word in W_DISPLAY_OVERRIDE..=W_RESERVED_127 {
            let value = words[word];
            if value != 0 {
                return Err(RecordValidationError::ReservedWordNonZero { word, value });
            }
        }
        if let Some(expected) = options.expected_transform_pct_flags {
            if expected != 0 {
                return Err(RecordValidationError::TransformPctFlagsMismatch {
                    declared: 0,
                    expected,
                });
            }
        }
        return Ok(ValidatedRecord::default());
    }
    if schema_rev != STYLE_SCHEMA_REV_1 && schema_rev != STYLE_SCHEMA_REV_2 && schema_rev != STYLE_SCHEMA_REV_3 {
        return Err(RecordValidationError::UnsupportedSchemaRev(schema_rev));
    }
    if schema_rev == STYLE_SCHEMA_REV_1 {
        for word in [W_RESERVED_126, W_RESERVED_127] {
            let value = words[word];
            if value != 0 {
                return Err(RecordValidationError::ReservedWordNonZero { word, value });
            }
        }
    }
    let display_override = words[W_DISPLAY_OVERRIDE];
    if display_override != SIDE_DISPLAY_UNSET && display_override_keyword(display_override).is_none() {
        return Err(RecordValidationError::InvalidEnum {
            field: "displayOverride",
            word: W_DISPLAY_OVERRIDE,
            value: display_override,
        });
    }
    let text_overflow = words[W_TEXT_OVERFLOW];
    if text_overflow > TEXT_OVERFLOW_ELLIPSIS {
        return Err(RecordValidationError::InvalidEnum {
            field: "textOverflow",
            word: W_TEXT_OVERFLOW,
            value: text_overflow,
        });
    }
    let vertical_align_unit = words[W_VERTICAL_ALIGN_UNIT];
    if vertical_align_unit > VA_UNIT_VH {
        return Err(RecordValidationError::InvalidUnit { value: vertical_align_unit });
    }
    let vertical_align_value_bits = words[W_VERTICAL_ALIGN_VALUE];
    if vertical_align_unit == VA_UNIT_NONE {
        if vertical_align_value_bits != 0 {
            return Err(RecordValidationError::UnitValueMismatch { value: vertical_align_value_bits });
        }
    } else if !f32::from_bits(vertical_align_value_bits).is_finite() {
        return Err(RecordValidationError::NonFiniteF32 { value: vertical_align_value_bits });
    }
    let font_chain_id = words[W_FONT_CHAIN_ID];
    if let Some(registry_size) = options.font_chain_registry_size {
        if font_chain_id > registry_size {
            return Err(RecordValidationError::FontChainOutOfRange {
                value: font_chain_id,
                registry_size,
            });
        }
    }
    let transform_pct_flags = words[W_TRANSFORM_PCT_FLAGS];
    if transform_pct_flags > TRANSFORM_PCT_MASK {
        return Err(RecordValidationError::InvalidTransformPctFlags { value: transform_pct_flags });
    }
    if let Some(expected) = options.expected_transform_pct_flags {
        if transform_pct_flags != expected {
            return Err(RecordValidationError::TransformPctFlagsMismatch {
                declared: transform_pct_flags,
                expected,
            });
        }
    }
    let mut out = ValidatedRecord {
        schema_rev,
        display_override,
        text_overflow,
        vertical_align_unit,
        vertical_align_value_bits,
        font_chain_id,
        transform_pct_flags,
        ..ValidatedRecord::default()
    };
    if schema_rev == STYLE_SCHEMA_REV_2 || schema_rev == STYLE_SCHEMA_REV_3 {
        let flags = words[W_EXTRAS_FLAGS];
        let known_mask = if schema_rev == STYLE_SCHEMA_REV_3 {
            EXTRAS_FLAGS_KNOWN_MASK_V3
        } else {
            EXTRAS_FLAGS_KNOWN_MASK
        };
        if (flags & !known_mask) != 0 {
            return Err(RecordValidationError::InvalidExtrasFlags {
                word: W_EXTRAS_FLAGS,
                value: flags,
            });
        }
        let mix_blend_mode = (flags >> EXTRAS_MIX_BLEND_SHIFT) & EXTRAS_MIX_BLEND_MASK;
        if mix_blend_mode > BLEND_CODE_MAX {
            return Err(RecordValidationError::InvalidEnum {
                field: "mixBlendMode",
                word: W_EXTRAS_FLAGS,
                value: mix_blend_mode,
            });
        }
        let isolation = (flags >> EXTRAS_ISOLATION_SHIFT) & EXTRAS_ISOLATION_MASK;
        if isolation > ISOLATION_CODE_MAX {
            return Err(RecordValidationError::InvalidEnum {
                field: "isolation",
                word: W_EXTRAS_FLAGS,
                value: isolation,
            });
        }
        let outline_style = (flags >> EXTRAS_OUTLINE_STYLE_SHIFT) & EXTRAS_OUTLINE_STYLE_MASK;
        if outline_style > OUTLINE_STYLE_MAX {
            return Err(RecordValidationError::InvalidEnum {
                field: "outlineStyle",
                word: W_EXTRAS_FLAGS,
                value: outline_style,
            });
        }
        let text_gradient_present = (flags & EXTRAS_TEXT_GRADIENT_BIT) != 0;
        let text_gradient_ref = words[W_EXTRAS_REF];
        if text_gradient_present != (text_gradient_ref != 0) {
            return Err(RecordValidationError::ExtrasRefMismatch { value: text_gradient_ref });
        }
        if let Some(registry_size) = options.gradient_registry_size {
            if text_gradient_ref > registry_size {
                return Err(RecordValidationError::GradientRefOutOfRange {
                    value: text_gradient_ref,
                    registry_size,
                });
            }
        }
        out.extras_flags = flags;
        out.mix_blend_mode = mix_blend_mode;
        out.isolation = isolation;
        out.text_decoration_bits = (flags >> EXTRAS_TEXT_DECORATION_SHIFT) & EXTRAS_TEXT_DECORATION_MASK;
        out.selection_style = (flags & EXTRAS_SELECTION_STYLE_BIT) != 0;
        out.text_gradient_ref = text_gradient_ref;
        out.radius_percent = (flags >> EXTRAS_RADIUS_PERCENT_SHIFT) & EXTRAS_RADIUS_PERCENT_MASK;
        out.outline_style = outline_style;
        out.outline_width_present = (flags & EXTRAS_OUTLINE_WIDTH_PRESENT_BIT) != 0;
        out.background_clip_text = schema_rev == STYLE_SCHEMA_REV_3
            && (flags & EXTRAS_BACKGROUND_CLIP_TEXT_BIT) != 0;
    }
    Ok(out)
}

/// Rev2 mix-blend-mode keyword -> BLEND code (`None` for invalid keywords;
/// `plus-lighter` is a render-plan group keyword only, not a cascade keyword).
pub fn mix_blend_mode_code(low: &str) -> Option<u32> {
    Some(match low {
        "normal" => BLEND_CODE_NORMAL,
        "multiply" => BLEND_CODE_MULTIPLY,
        "screen" => BLEND_CODE_SCREEN,
        "overlay" => BLEND_CODE_OVERLAY,
        "darken" => BLEND_CODE_DARKEN,
        "lighten" => BLEND_CODE_LIGHTEN,
        "color-dodge" => BLEND_CODE_COLOR_DODGE,
        "color-burn" => BLEND_CODE_COLOR_BURN,
        "hard-light" => BLEND_CODE_HARD_LIGHT,
        "soft-light" => BLEND_CODE_SOFT_LIGHT,
        "difference" => BLEND_CODE_DIFFERENCE,
        "exclusion" => BLEND_CODE_EXCLUSION,
        "hue" => BLEND_CODE_HUE,
        "saturation" => BLEND_CODE_SATURATION,
        "color" => BLEND_CODE_COLOR,
        "luminosity" => BLEND_CODE_LUMINOSITY,
        _ => return None,
    })
}

/// Rev2 isolation keyword -> code (only `isolate` is non-default).
pub fn isolation_code(low: &str) -> u32 {
    if low == "isolate" {
        ISOLATION_CODE_ISOLATE
    } else {
        ISOLATION_CODE_AUTO
    }
}

/// Rev2 text-decoration line bits (`none` / invalid -> 0).
pub fn text_decoration_bits(low: &str) -> u32 {
    let text = low.trim();
    if text.is_empty() || text == "none" {
        return 0;
    }
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.is_empty() || parts.len() > 2 {
        return 0;
    }
    let mut bits = 0u32;
    for part in parts {
        if part == "underline" {
            if bits & TEXT_DECORATION_UNDERLINE != 0 {
                return 0;
            }
            bits |= TEXT_DECORATION_UNDERLINE;
        } else if part == "line-through" {
            if bits & TEXT_DECORATION_LINE_THROUGH != 0 {
                return 0;
            }
            bits |= TEXT_DECORATION_LINE_THROUGH;
        } else {
            return 0;
        }
    }
    bits
}

/// Rev2 outline-style keyword -> code (`none` / `hidden` / invalid -> 0).
pub fn outline_style_code(low: &str) -> Option<u32> {
    Some(match low {
        "none" | "hidden" => OUTLINE_STYLE_NONE,
        "auto" => OUTLINE_STYLE_AUTO,
        "dotted" => OUTLINE_STYLE_DOTTED,
        "dashed" => OUTLINE_STYLE_DASHED,
        "solid" => OUTLINE_STYLE_SOLID,
        "double" => OUTLINE_STYLE_DOUBLE,
        "groove" => OUTLINE_STYLE_GROOVE,
        "ridge" => OUTLINE_STYLE_RIDGE,
        "inset" => OUTLINE_STYLE_INSET,
        "outset" => OUTLINE_STYLE_OUTSET,
        _ => return None,
    })
}

/// Rev1 word 120 code for a raw `display` keyword (0 = unset is never a
/// keyword). Covers the full 21-value `SIDE_DISPLAY_*` table; the frozen
/// legacy display table exercised by the cascade has 19 of these values.
pub fn side_display_code(keyword: &str) -> Option<u32> {
    Some(match keyword {
        "none" => SIDE_DISPLAY_NONE,
        "block" => SIDE_DISPLAY_BLOCK,
        "inline" => SIDE_DISPLAY_INLINE,
        "inline-block" => SIDE_DISPLAY_INLINE_BLOCK,
        "flex" => SIDE_DISPLAY_FLEX,
        "inline-flex" => SIDE_DISPLAY_INLINE_FLEX,
        "grid" => SIDE_DISPLAY_GRID,
        "inline-grid" => SIDE_DISPLAY_INLINE_GRID,
        "table" => SIDE_DISPLAY_TABLE,
        "inline-table" => SIDE_DISPLAY_INLINE_TABLE,
        "list-item" => SIDE_DISPLAY_LIST_ITEM,
        "contents" => SIDE_DISPLAY_CONTENTS,
        "flow-root" => SIDE_DISPLAY_FLOW_ROOT,
        "table-row" => SIDE_DISPLAY_TABLE_ROW,
        "table-row-group" => SIDE_DISPLAY_TABLE_ROW_GROUP,
        "table-header-group" => SIDE_DISPLAY_TABLE_HEADER_GROUP,
        "table-footer-group" => SIDE_DISPLAY_TABLE_FOOTER_GROUP,
        "table-caption" => SIDE_DISPLAY_TABLE_CAPTION,
        "table-column" => SIDE_DISPLAY_TABLE_COLUMN,
        "table-column-group" => SIDE_DISPLAY_TABLE_COLUMN_GROUP,
        "table-cell" => SIDE_DISPLAY_TABLE_CELL,
        _ => return None,
    })
}

/// Reverse of [`side_display_code`] (`0` / unknown codes return `None`).
pub fn display_override_keyword(code: u32) -> Option<&'static str> {
    Some(match code {
        SIDE_DISPLAY_NONE => "none",
        SIDE_DISPLAY_BLOCK => "block",
        SIDE_DISPLAY_INLINE => "inline",
        SIDE_DISPLAY_INLINE_BLOCK => "inline-block",
        SIDE_DISPLAY_FLEX => "flex",
        SIDE_DISPLAY_INLINE_FLEX => "inline-flex",
        SIDE_DISPLAY_GRID => "grid",
        SIDE_DISPLAY_INLINE_GRID => "inline-grid",
        SIDE_DISPLAY_TABLE => "table",
        SIDE_DISPLAY_INLINE_TABLE => "inline-table",
        SIDE_DISPLAY_LIST_ITEM => "list-item",
        SIDE_DISPLAY_CONTENTS => "contents",
        SIDE_DISPLAY_FLOW_ROOT => "flow-root",
        SIDE_DISPLAY_TABLE_ROW => "table-row",
        SIDE_DISPLAY_TABLE_ROW_GROUP => "table-row-group",
        SIDE_DISPLAY_TABLE_HEADER_GROUP => "table-header-group",
        SIDE_DISPLAY_TABLE_FOOTER_GROUP => "table-footer-group",
        SIDE_DISPLAY_TABLE_CAPTION => "table-caption",
        SIDE_DISPLAY_TABLE_COLUMN => "table-column",
        SIDE_DISPLAY_TABLE_COLUMN_GROUP => "table-column-group",
        SIDE_DISPLAY_TABLE_CELL => "table-cell",
        _ => return None,
    })
}

/// Rev1 word 125 derivation from a transforms side row (M117 `SIDE_FIELD_TRANSFORM_PCT_FLAGS`):
/// translate percentage coefficients only; scale percentage flags stay unset
/// because the rev-0 transforms row has no field for them.
pub fn transform_pct_flags_from_row(row: &TransformRow) -> u32 {
    let mut flags = 0u32;
    if row.translate_percent_x != 0.0 || row.translate_percent_cross_x != 0.0 {
        flags |= TRANSFORM_PCT_TRANSLATE_X;
    }
    if row.translate_percent_y != 0.0 || row.translate_percent_cross_y != 0.0 {
        flags |= TRANSFORM_PCT_TRANSLATE_Y;
    }
    flags & TRANSFORM_PCT_MASK
}

/// Expected word 125 value for a record given its side-table transform rows.
/// `None` means the record's transform ref (word 110) is out of range.
pub fn expected_transform_pct_flags(words: &[u32; 128], transforms: &[TransformRow]) -> Option<u32> {
    let transform_ref = words[W_TRANSFORM_REF];
    if transform_ref == 0 {
        return Some(0);
    }
    transforms
        .get((transform_ref - 1) as usize)
        .map(transform_pct_flags_from_row)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(tx: f64, ty: f64, cx: f64, cy: f64) -> TransformRow {
        TransformRow {
            matrix: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            origin_x: crate::side_tables::SideLength::unset(),
            origin_y: crate::side_tables::SideLength::unset(),
            origin_z: crate::side_tables::SideLength::unset(),
            translate_percent_x: tx,
            translate_percent_y: ty,
            translate_percent_cross_x: cx,
            translate_percent_cross_y: cy,
            perspective: crate::side_tables::SideLength::unset(),
        }
    }

    fn rev1_words() -> [u32; 128] {
        let mut words = [0u32; 128];
        words[W_SCHEMA_REV] = STYLE_SCHEMA_REV_1;
        words[W_DISPLAY_OVERRIDE] = SIDE_DISPLAY_TABLE_ROW;
        words[W_TEXT_OVERFLOW] = TEXT_OVERFLOW_ELLIPSIS;
        words[W_VERTICAL_ALIGN_UNIT] = VA_UNIT_PERCENT;
        words[W_VERTICAL_ALIGN_VALUE] = 10.0f32.to_bits();
        words[W_FONT_CHAIN_ID] = 0;
        words[W_TRANSFORM_PCT_FLAGS] = TRANSFORM_PCT_TRANSLATE_X;
        words
    }

    fn rev2_words() -> [u32; 128] {
        let mut words = rev1_words();
        words[W_SCHEMA_REV] = STYLE_SCHEMA_REV_2;
        let mut flags = 0u32;
        flags |= BLEND_CODE_MULTIPLY << EXTRAS_MIX_BLEND_SHIFT;
        flags |= ISOLATION_CODE_ISOLATE << EXTRAS_ISOLATION_SHIFT;
        flags |= (TEXT_DECORATION_UNDERLINE | TEXT_DECORATION_LINE_THROUGH) << EXTRAS_TEXT_DECORATION_SHIFT;
        flags |= EXTRAS_SELECTION_STYLE_BIT;
        flags |= EXTRAS_TEXT_GRADIENT_BIT;
        flags |= (RADIUS_PERCENT_TOP_LEFT | RADIUS_PERCENT_BOTTOM_RIGHT) << EXTRAS_RADIUS_PERCENT_SHIFT;
        flags |= OUTLINE_STYLE_SOLID << EXTRAS_OUTLINE_STYLE_SHIFT;
        flags |= EXTRAS_OUTLINE_WIDTH_PRESENT_BIT;
        words[W_EXTRAS_FLAGS] = flags;
        words[W_EXTRAS_REF] = 3;
        words
    }

    fn code(words: &[u32; 128], options: &ValidateOptions) -> &'static str {
        validate_style_record(words, options).unwrap_err().code()
    }

    #[test]
    fn rev0_zero_reserved_words_validate_and_reject_nonzero() {
        let words = [0u32; 128];
        let out = validate_style_record(&words, &ValidateOptions::default()).unwrap();
        assert_eq!(out, ValidatedRecord::default());
        for word in W_DISPLAY_OVERRIDE..=W_RESERVED_127 {
            let mut bad = words;
            bad[word] = 1;
            let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
            assert_eq!(err.code(), "ReservedWordNonZero", "word {word}");
            assert_eq!(err.word(), Some(word));
        }
    }

    #[test]
    fn rev1_valid_record_decodes_all_fields() {
        let words = rev1_words();
        let out = validate_style_record(&words, &ValidateOptions::default()).unwrap();
        assert_eq!(out.schema_rev, 1);
        assert_eq!(out.display_override, SIDE_DISPLAY_TABLE_ROW);
        assert_eq!(out.text_overflow, TEXT_OVERFLOW_ELLIPSIS);
        assert_eq!(out.vertical_align_unit, VA_UNIT_PERCENT);
        assert_eq!(out.vertical_align_value_bits, 10.0f32.to_bits());
        assert_eq!(out.font_chain_id, 0);
        assert_eq!(out.transform_pct_flags, TRANSFORM_PCT_TRANSLATE_X);
        assert_eq!(out.extras_flags, 0, "rev1 leaves rev2 extras zeroed");
        // Explicit cross-record checks pass when consistent.
        let opts = ValidateOptions {
            font_chain_registry_size: Some(0),
            expected_transform_pct_flags: Some(TRANSFORM_PCT_TRANSLATE_X),
            ..ValidateOptions::default()
        };
        assert!(validate_style_record(&words, &opts).is_ok());
    }

    #[test]
    fn rev1_rejects_unsupported_rev_and_reserved_words() {
        let mut unsupported = rev1_words();
        unsupported[W_SCHEMA_REV] = 4;
        assert_eq!(code(&unsupported, &ValidateOptions::default()), "UnsupportedSchemaRev");
        for word in [W_RESERVED_126, W_RESERVED_127] {
            let mut bad = rev1_words();
            bad[word] = 0xdead_beef;
            let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
            assert_eq!(err.code(), "ReservedWordNonZero");
            assert_eq!(err.word(), Some(word));
        }
    }

    fn rev3_words() -> [u32; 128] {
        let mut words = rev2_words();
        words[W_SCHEMA_REV] = STYLE_SCHEMA_REV_3;
        words[W_EXTRAS_FLAGS] |= EXTRAS_BACKGROUND_CLIP_TEXT_BIT;
        words
    }

    #[test]
    fn rev3_decodes_background_clip_text_and_keeps_rev2_fields() {
        let words = rev3_words();
        let out = validate_style_record(&words, &ValidateOptions::default()).unwrap();
        assert_eq!(out.schema_rev, 3);
        assert!(out.background_clip_text, "rev3 bit 20 decodes background-clip:text");
        // Rev1 + rev2 payload words keep their exact decoding.
        assert_eq!(out.display_override, SIDE_DISPLAY_TABLE_ROW);
        assert_eq!(out.text_overflow, TEXT_OVERFLOW_ELLIPSIS);
        assert_eq!(out.transform_pct_flags, TRANSFORM_PCT_TRANSLATE_X);
        assert_eq!(out.mix_blend_mode, BLEND_CODE_MULTIPLY);
        assert_eq!(out.isolation, ISOLATION_CODE_ISOLATE);
        assert_eq!(out.text_decoration_bits, TEXT_DECORATION_UNDERLINE | TEXT_DECORATION_LINE_THROUGH);
        assert!(out.selection_style);
        assert_eq!(out.text_gradient_ref, 3);
        assert_eq!(out.radius_percent, RADIUS_PERCENT_TOP_LEFT | RADIUS_PERCENT_BOTTOM_RIGHT);
        assert_eq!(out.outline_style, OUTLINE_STYLE_SOLID);
        assert!(out.outline_width_present);
        // All-zero rev3 payload is valid with the clip bit clear.
        let mut empty = [0u32; 128];
        empty[W_SCHEMA_REV] = STYLE_SCHEMA_REV_3;
        let out = validate_style_record(&empty, &ValidateOptions::default()).unwrap();
        assert_eq!(out.schema_rev, 3);
        assert!(!out.background_clip_text);
        // rev2 records still reject bit 20; rev3 rejects bits 21..31.
        let mut rev2_bit20 = rev2_words();
        rev2_bit20[W_EXTRAS_FLAGS] |= EXTRAS_BACKGROUND_CLIP_TEXT_BIT;
        let err = validate_style_record(&rev2_bit20, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidExtrasFlags");
        assert_eq!(err.word(), Some(W_EXTRAS_FLAGS));
        for bit in 21..32u32 {
            let mut bad = rev3_words();
            bad[W_EXTRAS_FLAGS] |= 1 << bit;
            let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
            assert_eq!(err.code(), "InvalidExtrasFlags", "rev3 bit {bit}");
        }
        // rev3 keeps the rev2 enum/ref cross-word rules.
        let mut bad = rev3_words();
        bad[W_EXTRAS_REF] = 0;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "ExtrasRefMismatch");
        // rev 4+ stays unsupported.
        let mut unsupported = rev3_words();
        unsupported[W_SCHEMA_REV] = 4;
        assert_eq!(code(&unsupported, &ValidateOptions::default()), "UnsupportedSchemaRev");
    }

    #[test]
    fn rev1_rejects_invalid_display_text_overflow_and_units() {
        let mut bad = rev1_words();
        bad[W_DISPLAY_OVERRIDE] = 22;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidEnum");
        assert_eq!(err.field(), Some("displayOverride"));
        assert_eq!(err.word(), Some(W_DISPLAY_OVERRIDE));
        // 0 unset and 21 table-cell are valid.
        let mut ok = rev1_words();
        ok[W_DISPLAY_OVERRIDE] = SIDE_DISPLAY_UNSET;
        assert!(validate_style_record(&ok, &ValidateOptions::default()).is_ok());
        ok[W_DISPLAY_OVERRIDE] = SIDE_DISPLAY_TABLE_CELL;
        assert!(validate_style_record(&ok, &ValidateOptions::default()).is_ok());

        let mut bad = rev1_words();
        bad[W_TEXT_OVERFLOW] = 3;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidEnum");
        assert_eq!(err.field(), Some("textOverflow"));
        assert_eq!(err.word(), Some(W_TEXT_OVERFLOW));

        let mut bad = rev1_words();
        bad[W_VERTICAL_ALIGN_UNIT] = 7;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidUnit");
        assert_eq!(err.field(), Some("verticalAlign"));
    }

    #[test]
    fn rev1_enforces_vertical_align_unit_value_consistency() {
        let mut bad = rev1_words();
        bad[W_VERTICAL_ALIGN_UNIT] = VA_UNIT_NONE;
        bad[W_VERTICAL_ALIGN_VALUE] = 1;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "UnitValueMismatch");
        assert_eq!(err.word(), Some(W_VERTICAL_ALIGN_VALUE));

        for bits in [f32::NAN.to_bits(), f32::INFINITY.to_bits(), f32::NEG_INFINITY.to_bits()] {
            let mut bad = rev1_words();
            bad[W_VERTICAL_ALIGN_VALUE] = bits;
            let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
            assert_eq!(err.code(), "NonFiniteF32");
        }
        // unit 0 with zero value is the unset sentinel.
        let mut ok = rev1_words();
        ok[W_VERTICAL_ALIGN_UNIT] = VA_UNIT_NONE;
        ok[W_VERTICAL_ALIGN_VALUE] = 0;
        assert!(validate_style_record(&ok, &ValidateOptions::default()).is_ok());
        // px zero is representable (unit 1 + +0 bits).
        ok[W_VERTICAL_ALIGN_UNIT] = VA_UNIT_PX;
        assert!(validate_style_record(&ok, &ValidateOptions::default()).is_ok());
    }

    #[test]
    fn rev1_checks_font_chain_registry_and_transform_flags() {
        let mut words = rev1_words();
        words[W_FONT_CHAIN_ID] = 3;
        assert!(validate_style_record(&words, &ValidateOptions::default()).is_ok());
        let opts = ValidateOptions { font_chain_registry_size: Some(2), ..ValidateOptions::default() };
        assert_eq!(code(&words, &opts), "FontChainOutOfRange");

        let mut bad = rev1_words();
        bad[W_TRANSFORM_PCT_FLAGS] = 16;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidTransformPctFlags");

        let mut ok = rev1_words();
        ok[W_TRANSFORM_PCT_FLAGS] = TRANSFORM_PCT_TRANSLATE_Y;
        let opts = ValidateOptions {
            expected_transform_pct_flags: Some(TRANSFORM_PCT_TRANSLATE_X),
            ..ValidateOptions::default()
        };
        let err = validate_style_record(&ok, &opts).unwrap_err();
        assert_eq!(err.code(), "TransformPctFlagsMismatch");
        // rev0 has no flags word, so any nonzero expectation mismatches.
        let rev0 = [0u32; 128];
        assert_eq!(code(&rev0, &opts), "TransformPctFlagsMismatch");
    }

    #[test]
    fn rev2_valid_record_decodes_extras_slots() {
        let words = rev2_words();
        let out = validate_style_record(&words, &ValidateOptions::default()).unwrap();
        assert_eq!(out.schema_rev, 2);
        // Rev1 payload words keep their exact rev1 decoding.
        assert_eq!(out.display_override, SIDE_DISPLAY_TABLE_ROW);
        assert_eq!(out.text_overflow, TEXT_OVERFLOW_ELLIPSIS);
        assert_eq!(out.vertical_align_unit, VA_UNIT_PERCENT);
        assert_eq!(out.transform_pct_flags, TRANSFORM_PCT_TRANSLATE_X);
        // Rev2 extras decode.
        assert_eq!(out.mix_blend_mode, BLEND_CODE_MULTIPLY);
        assert_eq!(out.isolation, ISOLATION_CODE_ISOLATE);
        assert_eq!(out.text_decoration_bits, TEXT_DECORATION_UNDERLINE | TEXT_DECORATION_LINE_THROUGH);
        assert!(out.selection_style);
        assert_eq!(out.text_gradient_ref, 3);
        assert_eq!(out.radius_percent, RADIUS_PERCENT_TOP_LEFT | RADIUS_PERCENT_BOTTOM_RIGHT);
        assert_eq!(out.outline_style, OUTLINE_STYLE_SOLID);
        assert!(out.outline_width_present);
        // Gradient registry bound is enforced when supplied.
        let opts = ValidateOptions { gradient_registry_size: Some(3), ..ValidateOptions::default() };
        assert!(validate_style_record(&words, &opts).is_ok());
        let tight = ValidateOptions { gradient_registry_size: Some(2), ..ValidateOptions::default() };
        assert_eq!(code(&words, &tight), "GradientRefOutOfRange");
        // An all-zero rev2 payload is valid (rev2 record with no extras).
        let mut empty = [0u32; 128];
        empty[W_SCHEMA_REV] = STYLE_SCHEMA_REV_2;
        let out = validate_style_record(&empty, &ValidateOptions::default()).unwrap();
        assert_eq!(out.schema_rev, 2);
        assert_eq!(out.extras_flags, 0);
        assert_eq!(out.mix_blend_mode, 0);
    }

    #[test]
    fn rev2_rejects_reserved_bits_enum_ranges_and_ref_mismatch() {
        // Reserved bits 20..31 must be zero.
        let mut bad = rev2_words();
        bad[W_EXTRAS_FLAGS] |= 1 << 20;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidExtrasFlags");
        assert_eq!(err.word(), Some(W_EXTRAS_FLAGS));
        assert_eq!(err.field(), Some("extrasFlags"));

        // mixBlendMode 17..31 invalid; 16 (plus-lighter) is a valid code.
        let mut bad = rev2_words();
        bad[W_EXTRAS_FLAGS] = (bad[W_EXTRAS_FLAGS] & !EXTRAS_MIX_BLEND_MASK) | 17;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidEnum");
        assert_eq!(err.field(), Some("mixBlendMode"));
        let mut ok = rev2_words();
        ok[W_EXTRAS_FLAGS] = (ok[W_EXTRAS_FLAGS] & !EXTRAS_MIX_BLEND_MASK) | BLEND_CODE_PLUS_LIGHTER;
        assert!(validate_style_record(&ok, &ValidateOptions::default()).is_ok());

        // isolation 2..3 invalid.
        let mut bad = rev2_words();
        bad[W_EXTRAS_FLAGS] = (bad[W_EXTRAS_FLAGS] & !(EXTRAS_ISOLATION_MASK << EXTRAS_ISOLATION_SHIFT))
            | (2 << EXTRAS_ISOLATION_SHIFT);
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidEnum");
        assert_eq!(err.field(), Some("isolation"));

        // outlineStyle 10..15 invalid.
        let mut bad = rev2_words();
        bad[W_EXTRAS_FLAGS] = (bad[W_EXTRAS_FLAGS] & !(EXTRAS_OUTLINE_STYLE_MASK << EXTRAS_OUTLINE_STYLE_SHIFT))
            | (10 << EXTRAS_OUTLINE_STYLE_SHIFT);
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "InvalidEnum");
        assert_eq!(err.field(), Some("outlineStyle"));

        // textGradient presence bit must match word 127.
        let mut bad = rev2_words();
        bad[W_EXTRAS_REF] = 0;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "ExtrasRefMismatch");
        assert_eq!(err.word(), Some(W_EXTRAS_REF));
        let mut bad = rev2_words();
        bad[W_EXTRAS_FLAGS] &= !EXTRAS_TEXT_GRADIENT_BIT;
        let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
        assert_eq!(err.code(), "ExtrasRefMismatch");
    }

    #[test]
    fn rev2_keyword_helpers_match_contract_tables() {
        assert_eq!(mix_blend_mode_code("normal"), Some(BLEND_CODE_NORMAL));
        assert_eq!(mix_blend_mode_code("multiply"), Some(BLEND_CODE_MULTIPLY));
        assert_eq!(mix_blend_mode_code("luminosity"), Some(BLEND_CODE_LUMINOSITY));
        assert_eq!(mix_blend_mode_code("plus-lighter"), None, "plus-lighter is not a cascade keyword");
        assert_eq!(mix_blend_mode_code("bogus"), None);
        assert_eq!(isolation_code("isolate"), ISOLATION_CODE_ISOLATE);
        assert_eq!(isolation_code("auto"), ISOLATION_CODE_AUTO);
        assert_eq!(isolation_code("bogus"), ISOLATION_CODE_AUTO);
        assert_eq!(text_decoration_bits("underline"), TEXT_DECORATION_UNDERLINE);
        assert_eq!(text_decoration_bits("line-through"), TEXT_DECORATION_LINE_THROUGH);
        assert_eq!(text_decoration_bits("line-through underline"), TEXT_DECORATION_UNDERLINE | TEXT_DECORATION_LINE_THROUGH);
        assert_eq!(text_decoration_bits("none"), 0);
        assert_eq!(text_decoration_bits("underline underline"), 0);
        assert_eq!(text_decoration_bits("wavy"), 0);
        assert_eq!(outline_style_code("solid"), Some(OUTLINE_STYLE_SOLID));
        assert_eq!(outline_style_code("hidden"), Some(OUTLINE_STYLE_NONE));
        assert_eq!(outline_style_code("none"), Some(OUTLINE_STYLE_NONE));
        assert_eq!(outline_style_code("bogus"), None);
        for (keyword, code) in [
            ("none", 1), ("block", 2), ("inline", 3), ("inline-block", 4), ("flex", 5),
            ("inline-flex", 6), ("grid", 7), ("inline-grid", 8), ("table", 9),
            ("inline-table", 10), ("list-item", 11), ("contents", 12), ("flow-root", 13),
            ("table-row", 14), ("table-row-group", 15), ("table-header-group", 16),
            ("table-footer-group", 17), ("table-caption", 18), ("table-column", 19),
            ("table-column-group", 20), ("table-cell", 21),
        ] {
            assert_eq!(side_display_code(keyword), Some(code), "{keyword}");
        }
    }

    #[test]
    fn transform_pct_flags_derivation_matches_m117() {
        assert_eq!(transform_pct_flags_from_row(&row(0.0, 0.0, 0.0, 0.0)), 0);
        assert_eq!(transform_pct_flags_from_row(&row(0.5, 0.0, 0.0, 0.0)), TRANSFORM_PCT_TRANSLATE_X);
        assert_eq!(transform_pct_flags_from_row(&row(0.0, 0.25, 0.0, 0.0)), TRANSFORM_PCT_TRANSLATE_Y);
        assert_eq!(transform_pct_flags_from_row(&row(0.0, 0.0, 0.1, 0.0)), TRANSFORM_PCT_TRANSLATE_X);
        assert_eq!(transform_pct_flags_from_row(&row(0.0, 0.0, 0.0, 0.1)), TRANSFORM_PCT_TRANSLATE_Y);
        assert_eq!(
            transform_pct_flags_from_row(&row(0.5, 0.25, 0.1, 0.2)),
            TRANSFORM_PCT_TRANSLATE_X | TRANSFORM_PCT_TRANSLATE_Y
        );
        // Scale flags are never derived from the transformed row fields.
        assert_eq!(
            transform_pct_flags_from_row(&row(0.0, 0.0, 0.0, 0.0)) & (TRANSFORM_PCT_SCALE_X | TRANSFORM_PCT_SCALE_Y),
            0
        );
    }

    #[test]
    fn expected_flags_follow_transform_ref() {
        let rows = vec![row(0.5, 0.0, 0.0, 0.0), row(0.0, 0.0, 0.0, 0.0)];
        let mut words = [0u32; 128];
        assert_eq!(expected_transform_pct_flags(&words, &rows), Some(0));
        words[W_TRANSFORM_REF] = 1;
        assert_eq!(expected_transform_pct_flags(&words, &rows), Some(TRANSFORM_PCT_TRANSLATE_X));
        words[W_TRANSFORM_REF] = 2;
        assert_eq!(expected_transform_pct_flags(&words, &rows), Some(0));
        words[W_TRANSFORM_REF] = 3;
        assert_eq!(expected_transform_pct_flags(&words, &rows), None);
    }

    #[test]
    fn side_display_code_round_trips_all_21_keywords() {
        let keywords = [
            "none", "block", "inline", "inline-block", "flex", "inline-flex", "grid",
            "inline-grid", "table", "inline-table", "list-item", "contents", "flow-root",
            "table-row", "table-row-group", "table-header-group", "table-footer-group",
            "table-caption", "table-column", "table-column-group", "table-cell",
        ];
        for (index, keyword) in keywords.iter().enumerate() {
            let code = u32::try_from(index + 1).unwrap();
            assert_eq!(side_display_code(keyword), Some(code), "{keyword}");
            assert_eq!(display_override_keyword(code), Some(*keyword), "code {code}");
        }
        assert_eq!(side_display_code("bogus"), None);
        assert_eq!(display_override_keyword(0), None);
        assert_eq!(display_override_keyword(22), None);
        // Table-internal legacy mapping mirrors layout SIDE_LEGACY_DISPLAY_TO_CODE.
        assert_eq!(side_display_code("table-row"), Some(SIDE_DISPLAY_TABLE_ROW));
        assert_eq!(side_display_code("table-row-group"), Some(SIDE_DISPLAY_TABLE_ROW_GROUP));
        assert_eq!(side_display_code("table-cell"), Some(SIDE_DISPLAY_TABLE_CELL));
        assert_eq!(side_display_code("table-column-group"), Some(SIDE_DISPLAY_TABLE_COLUMN_GROUP));
        assert_eq!(side_display_code("table-caption"), Some(SIDE_DISPLAY_TABLE_CAPTION));
    }
}

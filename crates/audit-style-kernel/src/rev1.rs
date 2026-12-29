//! StyleRecord v2 schema rev 1 (`M112`): words 120..125 validation + helpers.
//!
//! Mirrors the JS contract decoder `decodeStyleRecordV2Strict` in
//! `src/air-contracts/style-record-v2.mjs` (M136) and the layout kernel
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
//! | 126..127 | reserved | zero in both rev 0 and rev 1 |
//!
//! rev 0 records must keep every word 120..127 zero; any other schema rev is
//! rejected. The decoder supports both revs strictly (no silent rev0 payload
//! with rev1 bits and no rev1 payload with a rev0 header).

use crate::contract::*;
use crate::side_tables::TransformRow;

/// Decoded rev1 overlay (all zero for a rev0 record).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ValidatedRecord {
    pub schema_rev: u32,
    pub display_override: u32,
    pub text_overflow: u32,
    pub vertical_align_unit: u32,
    pub vertical_align_value_bits: u32,
    pub font_chain_id: u32,
    pub transform_pct_flags: u32,
}

/// Fail-closed validation error; `code()` strings match the JS contract
/// decoder and `word()` / `field()` point at the offending rev1 word.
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
                write!(f, "unsupported schema rev {rev} (supported: 0, 1)")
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
        }
    }
}

impl std::error::Error for RecordValidationError {}

/// Optional cross-record checks matching the JS contract decoder options.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ValidateOptions {
    pub font_chain_registry_size: Option<u32>,
    pub expected_transform_pct_flags: Option<u32>,
}

/// Strictly validate a 128-word StyleRecord v2 against schema rev 0 or rev 1.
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
    if schema_rev != STYLE_SCHEMA_REV_1 {
        return Err(RecordValidationError::UnsupportedSchemaRev(schema_rev));
    }
    for word in [W_RESERVED_126, W_RESERVED_127] {
        let value = words[word];
        if value != 0 {
            return Err(RecordValidationError::ReservedWordNonZero { word, value });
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
    Ok(ValidatedRecord {
        schema_rev,
        display_override,
        text_overflow,
        vertical_align_unit,
        vertical_align_value_bits,
        font_chain_id,
        transform_pct_flags,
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
        // Explicit cross-record checks pass when consistent.
        let opts = ValidateOptions {
            font_chain_registry_size: Some(0),
            expected_transform_pct_flags: Some(TRANSFORM_PCT_TRANSLATE_X),
        };
        assert!(validate_style_record(&words, &opts).is_ok());
    }

    #[test]
    fn rev1_rejects_unsupported_rev_and_reserved_words() {
        let mut unsupported = rev1_words();
        unsupported[W_SCHEMA_REV] = 2;
        assert_eq!(code(&unsupported, &ValidateOptions::default()), "UnsupportedSchemaRev");
        for word in [W_RESERVED_126, W_RESERVED_127] {
            let mut bad = rev1_words();
            bad[word] = 0xdead_beef;
            let err = validate_style_record(&bad, &ValidateOptions::default()).unwrap_err();
            assert_eq!(err.code(), "ReservedWordNonZero");
            assert_eq!(err.word(), Some(word));
        }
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

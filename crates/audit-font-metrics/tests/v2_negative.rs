mod common;

use audit_font_metrics::{
    decode_faf1_v2, encode_faf1_v2, CodePointRange, FaceMetrics, FontMetricsError, KernPairUnits,
    COVERAGE_SOURCE_ADVANCE_TABLE, COVERAGE_SOURCE_CMAP_PROBE, COVERAGE_SOURCE_EXPLICIT,
    COVERAGE_SOURCE_NONE, SHAPING_FLAG_GPOS_KERN,
};
use common::{
    basic_golden_bytes, minimal_golden_bytes, read_u32, resign_v2, sample_bytes, sample_minimal,
    sample_v2, set_f32_resign_v2, set_u32_resign_v2,
};

fn decode_err(bytes: &[u8]) -> FontMetricsError {
    match decode_faf1_v2(bytes) {
        Ok(metrics) => panic!(
            "expected decode failure, got metrics for U+{:X?}",
            &metrics.code_points[..metrics.code_points.len().min(3)]
        ),
        Err(error) => error,
    }
}

fn mutated(offset: usize, value: u32) -> Vec<u8> {
    let mut bytes = basic_golden_bytes();
    set_u32_resign_v2(&mut bytes, offset, value);
    bytes
}

fn mutated_f32(offset: usize, value: f32) -> Vec<u8> {
    let mut bytes = basic_golden_bytes();
    set_f32_resign_v2(&mut bytes, offset, value);
    bytes
}

fn mutated_minimal(offset: usize, value: u32) -> Vec<u8> {
    let mut bytes = minimal_golden_bytes();
    set_u32_resign_v2(&mut bytes, offset, value);
    bytes
}

#[test]
fn decode_rejects_short_bad_magic_version_header_and_length() {
    let golden = basic_golden_bytes();
    assert_eq!(
        decode_err(&[]),
        FontMetricsError::TooShort {
            len: 0,
            required: 128
        }
    );
    assert_eq!(
        decode_err(&golden[..127]),
        FontMetricsError::TooShort {
            len: 127,
            required: 128
        }
    );

    let mut bad_magic = golden.clone();
    bad_magic[0] = b'X';
    resign_v2(&mut bad_magic);
    assert_eq!(decode_err(&bad_magic), FontMetricsError::BadMagic);

    assert_eq!(
        decode_err(&mutated(4, 1)),
        FontMetricsError::UnsupportedVersion {
            found: 1,
            expected: 2
        }
    );
    assert_eq!(
        decode_err(&mutated(4, 3)),
        FontMetricsError::UnsupportedVersion {
            found: 3,
            expected: 2
        }
    );
    assert_eq!(
        decode_err(&mutated(12, 120)),
        FontMetricsError::UnsupportedHeaderBytes {
            found: 120,
            expected: 128
        }
    );
    assert_eq!(
        decode_err(&mutated(16, golden.len() as u32 + 1)),
        FontMetricsError::TotalBytesMismatch {
            declared: golden.len() as u32 + 1,
            actual: golden.len()
        }
    );
    let truncated = &golden[..golden.len() - 1];
    assert_eq!(
        decode_err(truncated),
        FontMetricsError::TotalBytesMismatch {
            declared: golden.len() as u32,
            actual: golden.len() - 1
        }
    );
}

#[test]
fn decode_rejects_checksum_mismatch_anywhere_in_buffer() {
    let golden = basic_golden_bytes();

    let mut flipped_payload = golden.clone();
    flipped_payload[130] ^= 0x01;
    assert!(matches!(
        decode_err(&flipped_payload),
        FontMetricsError::ChecksumMismatch { .. }
    ));

    let mut flipped_header = golden.clone();
    flipped_header[20] ^= 0x01;
    assert!(matches!(
        decode_err(&flipped_header),
        FontMetricsError::ChecksumMismatch { .. }
    ));

    let mut flipped_checksum = golden.clone();
    flipped_checksum[104] ^= 0x01;
    assert!(matches!(
        decode_err(&flipped_checksum),
        FontMetricsError::ChecksumMismatch { .. }
    ));

    // The checksum covers bytes [0, 104) and [108, total), feeding 104..108 as
    // zero. Recomputing with 104..108 zeroed must reproduce the stored value.
    let stored = read_u32(&golden, 104);
    let mut zeroed = golden.clone();
    zeroed[104..108].copy_from_slice(&[0, 0, 0, 0]);
    assert_eq!(common::fnv1a32(&zeroed), stored);
}

#[test]
fn decode_rejects_unknown_flags_and_shaping_flags() {
    assert_eq!(
        decode_err(&mutated(8, 7 | 1 << 3)),
        FontMetricsError::UnknownFlags { flags: 15 }
    );
    assert_eq!(
        decode_err(&mutated(8, 1 << 31)),
        FontMetricsError::UnknownFlags { flags: 1 << 31 }
    );
    assert_eq!(
        decode_err(&mutated(112, 0x6 | 0x10)),
        FontMetricsError::UnknownShapingFlags { flags: 0x16 }
    );
    assert_eq!(
        decode_err(&mutated(112, 0x8000_0000)),
        FontMetricsError::UnknownShapingFlags { flags: 0x8000_0000 }
    );
}

#[test]
fn decode_rejects_bad_units_per_em_and_font_size() {
    assert_eq!(
        decode_err(&mutated(24, 0)),
        FontMetricsError::UnitsPerEmZero
    );
    assert_eq!(
        decode_err(&mutated_f32(28, 0.0)),
        FontMetricsError::InvalidFontSizePx
    );
    assert_eq!(
        decode_err(&mutated_f32(28, -1.0)),
        FontMetricsError::InvalidFontSizePx
    );
    assert_eq!(
        decode_err(&mutated_f32(28, f32::NAN)),
        FontMetricsError::NonFiniteField {
            field: "fontSizePx"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(28, f32::INFINITY)),
        FontMetricsError::NonFiniteField {
            field: "fontSizePx"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(28, f32::NEG_INFINITY)),
        FontMetricsError::NonFiniteField {
            field: "fontSizePx"
        }
    );
}

#[test]
fn decode_rejects_invalid_unit_metrics() {
    assert_eq!(
        decode_err(&mutated_f32(32, -1.0)),
        FontMetricsError::NegativeField {
            field: "ascenderUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(32, f32::NAN)),
        FontMetricsError::NonFiniteField {
            field: "ascenderUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(32, -0.0)),
        FontMetricsError::NegativeZeroField {
            field: "ascenderUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(36, -0.5)),
        FontMetricsError::NegativeField {
            field: "descenderUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(36, f32::INFINITY)),
        FontMetricsError::NonFiniteField {
            field: "descenderUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(36, -0.0)),
        FontMetricsError::NegativeZeroField {
            field: "descenderUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(40, f32::NAN)),
        FontMetricsError::NonFiniteField {
            field: "lineGapUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(40, -0.0)),
        FontMetricsError::NegativeZeroField {
            field: "lineGapUnits"
        }
    );
    // Negative signed lineGapUnits is valid (basic golden uses -50).
    assert_eq!(
        decode_faf1_v2(&basic_golden_bytes())
            .unwrap()
            .line_gap_units,
        -50.0
    );
}

#[test]
fn decode_rejects_xheight_sentinel_and_flag_disagreement() {
    // Flag clear with a non-sentinel payload.
    assert_eq!(
        decode_err(&mutated(8, 6)),
        FontMetricsError::XHeightSentinelMismatch
    );
    assert_eq!(
        decode_err(&mutated(8, 6)),
        FontMetricsError::XHeightSentinelMismatch
    );
    let mut flag_clear_zero = basic_golden_bytes();
    set_u32_resign_v2(&mut flag_clear_zero, 8, 6);
    set_f32_resign_v2(&mut flag_clear_zero, 44, 0.0);
    assert_eq!(
        decode_err(&flag_clear_zero),
        FontMetricsError::XHeightSentinelMismatch
    );

    // Flag set with the sentinel payload.
    assert_eq!(
        decode_err(&mutated(44, 0xffff_ffff)),
        FontMetricsError::XHeightSentinelMismatch
    );
    assert_eq!(
        decode_err(&mutated_f32(44, f32::NAN)),
        FontMetricsError::NonFiniteField {
            field: "xHeightUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(44, f32::INFINITY)),
        FontMetricsError::NonFiniteField {
            field: "xHeightUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(44, -1.0)),
        FontMetricsError::NegativeField {
            field: "xHeightUnits"
        }
    );
    assert_eq!(
        decode_err(&mutated_f32(44, -0.0)),
        FontMetricsError::NegativeZeroField {
            field: "xHeightUnits"
        }
    );
}

#[test]
fn decode_rejects_invalid_advance_units() {
    // basic: advances start at 144.
    assert_eq!(
        decode_err(&mutated_f32(144, -1.0)),
        FontMetricsError::NegativeAdvanceUnits { index: 0 }
    );
    assert_eq!(
        decode_err(&mutated_f32(148, f32::NAN)),
        FontMetricsError::NonFiniteAdvanceUnits { index: 1 }
    );
    assert_eq!(
        decode_err(&mutated_f32(152, f32::INFINITY)),
        FontMetricsError::NonFiniteAdvanceUnits { index: 2 }
    );
    assert_eq!(
        decode_err(&mutated_f32(156, -0.0)),
        FontMetricsError::NegativeZeroAdvanceUnits { index: 3 }
    );
    // -0.0 is distinct from canonical +0.0 zero advance.
    let mut zero_advance = basic_golden_bytes();
    set_f32_resign_v2(&mut zero_advance, 144, 0.0);
    assert_eq!(
        decode_faf1_v2(&zero_advance).unwrap().advances_units[0],
        0.0
    );
    assert_eq!(
        decode_faf1_v2(&zero_advance).unwrap().advances_units[0].to_bits(),
        0
    );
}

#[test]
fn decode_rejects_derived_px_overflow() {
    // advance units 1e38 * fontSizePx 1e38 overflows f32.
    let mut advance_overflow = basic_golden_bytes();
    set_f32_resign_v2(&mut advance_overflow, 28, 1.0e38);
    set_f32_resign_v2(&mut advance_overflow, 144, 1.0e38);
    assert_eq!(
        decode_err(&advance_overflow),
        FontMetricsError::DerivedPxNonFinite {
            field: "advancesUnits"
        }
    );

    // For the remaining overflow cases use the minimal asset with a zero
    // advance so the metric/kern overflow is reached before the advances loop.
    let mut base = minimal_golden_bytes();
    set_f32_resign_v2(&mut base, 28, 1.0e38);
    set_f32_resign_v2(&mut base, 132, 0.0);

    let mut ascender_overflow = base.clone();
    set_f32_resign_v2(&mut ascender_overflow, 32, 1.0e38);
    assert_eq!(
        decode_err(&ascender_overflow),
        FontMetricsError::DerivedPxNonFinite {
            field: "ascenderPx"
        }
    );

    let mut descender_overflow = base.clone();
    set_f32_resign_v2(&mut descender_overflow, 36, 1.0e38);
    assert_eq!(
        decode_err(&descender_overflow),
        FontMetricsError::DerivedPxNonFinite {
            field: "descenderPx"
        }
    );

    // lineGap units overflow (signed).
    let mut line_gap_overflow = base.clone();
    set_f32_resign_v2(&mut line_gap_overflow, 40, -1.0e38);
    assert_eq!(
        decode_err(&line_gap_overflow),
        FontMetricsError::DerivedPxNonFinite { field: "lineGapPx" }
    );

    // xHeight units overflow (set HAS_XHEIGHT flag on the minimal asset).
    let mut x_height_overflow = base.clone();
    set_u32_resign_v2(&mut x_height_overflow, 8, 1);
    set_f32_resign_v2(&mut x_height_overflow, 44, 1.0e38);
    assert_eq!(
        decode_err(&x_height_overflow),
        FontMetricsError::DerivedPxNonFinite { field: "xHeightPx" }
    );

    // kern value units overflow: zero advances/metrics in basic, keep kern.
    let mut kern_overflow = basic_golden_bytes();
    set_f32_resign_v2(&mut kern_overflow, 28, 1.0e38);
    for offset in [32, 36, 40, 44, 144, 148, 152, 156] {
        set_f32_resign_v2(&mut kern_overflow, offset, 0.0);
    }
    set_f32_resign_v2(&mut kern_overflow, 168, 1.0e38);
    assert_eq!(
        decode_err(&kern_overflow),
        FontMetricsError::DerivedPxNonFinite {
            field: "kernPairsUnits"
        }
    );
}

#[test]
fn decode_rejects_invalid_code_points() {
    // basic: codePoints at 128..144.
    assert_eq!(
        decode_err(&mutated(132, 32)),
        FontMetricsError::CodePointsNotAscending {
            index: 1,
            value: 32,
            previous: 32
        }
    );
    assert_eq!(
        decode_err(&mutated(136, 64)),
        FontMetricsError::CodePointsNotAscending {
            index: 2,
            value: 64,
            previous: 65
        }
    );
    assert_eq!(
        decode_err(&mutated(128, 0xD800)),
        FontMetricsError::SurrogateCodePoint {
            index: 0,
            value: 0xD800
        }
    );
    assert_eq!(
        decode_err(&mutated(128, 0xDFFF)),
        FontMetricsError::SurrogateCodePoint {
            index: 0,
            value: 0xDFFF
        }
    );
    assert_eq!(
        decode_err(&mutated(128, 0x11_0000)),
        FontMetricsError::CodePointOutOfRange {
            index: 0,
            value: 0x11_0000
        }
    );
}

#[test]
fn decode_rejects_invalid_kern_records() {
    // basic: kern records at 160 (pair0) and 176 (pair1).
    assert_eq!(
        decode_err(&mutated_f32(168, 0.0)),
        FontMetricsError::KernValueUnitsZero { index: 0 }
    );
    assert_eq!(
        decode_err(&mutated_f32(168, -0.0)),
        FontMetricsError::KernValueUnitsZero { index: 0 }
    );
    assert_eq!(
        decode_err(&mutated_f32(168, f32::NAN)),
        FontMetricsError::NonFiniteKernValueUnits { index: 0 }
    );
    assert_eq!(
        decode_err(&mutated(172, 1)),
        FontMetricsError::KernReservedNonZero { index: 0, value: 1 }
    );
    assert_eq!(
        decode_err(&mutated(160, 0xD800)),
        FontMetricsError::KernSurrogateCodePoint {
            index: 0,
            left: 0xD800,
            right: 86
        }
    );
    assert_eq!(
        decode_err(&mutated(164, 0xDFFF)),
        FontMetricsError::KernSurrogateCodePoint {
            index: 0,
            left: 65,
            right: 0xDFFF
        }
    );
    assert_eq!(
        decode_err(&mutated(160, 0x11_0000)),
        FontMetricsError::KernCodePointOutOfRange {
            index: 0,
            left: 0x11_0000,
            right: 86
        }
    );
    // Equal pair to the previous record is not strictly ascending.
    let mut duplicate_pair = basic_golden_bytes();
    set_u32_resign_v2(&mut duplicate_pair, 176, 65);
    set_u32_resign_v2(&mut duplicate_pair, 180, 86);
    assert_eq!(
        decode_err(&duplicate_pair),
        FontMetricsError::KernNotSorted {
            index: 1,
            left: 65,
            right: 86
        }
    );
    let mut descending_left = basic_golden_bytes();
    set_u32_resign_v2(&mut descending_left, 176, 64);
    assert_eq!(
        decode_err(&descending_left),
        FontMetricsError::KernNotSorted {
            index: 1,
            left: 64,
            right: 87
        }
    );
}

#[test]
fn decode_rejects_invalid_intervals() {
    // coverage at 192: [32,32], [65,87], [0x4e00,0x4e00].
    assert_eq!(
        decode_err(&mutated(196, 30)),
        FontMetricsError::IntervalInverted {
            section: "coverageIntervals",
            index: 0,
            start: 32,
            end: 30
        }
    );
    assert_eq!(
        decode_err(&mutated(200, 32)),
        FontMetricsError::IntervalNotSorted {
            section: "coverageIntervals",
            index: 1,
            start: 32,
            previous_end: 32
        }
    );
    assert_eq!(
        decode_err(&mutated(200, 30)),
        FontMetricsError::IntervalNotSorted {
            section: "coverageIntervals",
            index: 1,
            start: 30,
            previous_end: 32
        }
    );
    // Adjacent mergeable intervals are rejected by the v2 canonical form.
    assert_eq!(
        decode_err(&mutated(200, 33)),
        FontMetricsError::IntervalAdjacent {
            section: "coverageIntervals",
            index: 1,
            start: 33,
            previous_end: 32
        }
    );
    assert_eq!(
        decode_err(&mutated(204, 0x11_0000)),
        FontMetricsError::IntervalOutOfRange {
            section: "coverageIntervals",
            index: 1,
            start: 65,
            end: 0x11_0000
        }
    );
    let mut surrogate_interval = basic_golden_bytes();
    set_u32_resign_v2(&mut surrogate_interval, 200, 0xD7FF);
    set_u32_resign_v2(&mut surrogate_interval, 204, 0xE000);
    assert_eq!(
        decode_err(&surrogate_interval),
        FontMetricsError::IntervalIntersectsSurrogate {
            section: "coverageIntervals",
            index: 1,
            start: 0xD7FF,
            end: 0xE000
        }
    );
    // prohibitStart at 216: [0x3001, 0x3001]
    assert_eq!(
        decode_err(&mutated(220, 0x3000)),
        FontMetricsError::IntervalInverted {
            section: "prohibitStartIntervals",
            index: 0,
            start: 0x3001,
            end: 0x3000
        }
    );
    // prohibitEnd at 224: [0xff0c, 0xff0c]
    assert_eq!(
        decode_err(&mutated(228, 0xff0b)),
        FontMetricsError::IntervalInverted {
            section: "prohibitEndIntervals",
            index: 0,
            start: 0xff0c,
            end: 0xff0b
        }
    );
}

#[test]
fn decode_rejects_flag_count_mismatches() {
    assert_eq!(
        decode_err(&mutated(8, 5)),
        FontMetricsError::KernFlagMismatch {
            has_kern_flag: false,
            kern_count: 2
        }
    );
    assert_eq!(
        decode_err(&mutated(8, 3)),
        FontMetricsError::CoverageFlagMismatch {
            has_coverage_flag: false,
            coverage_count: 3
        }
    );
    assert_eq!(
        decode_err(&mutated_minimal(8, 2)),
        FontMetricsError::KernFlagMismatch {
            has_kern_flag: true,
            kern_count: 0
        }
    );
    assert_eq!(
        decode_err(&mutated_minimal(8, 4)),
        FontMetricsError::CoverageFlagMismatch {
            has_coverage_flag: true,
            coverage_count: 0
        }
    );
}

#[test]
fn decode_rejects_coverage_source_inconsistency_and_unknown_values() {
    assert_eq!(
        decode_err(&mutated(116, COVERAGE_SOURCE_NONE)),
        FontMetricsError::CoverageSourceMismatch {
            coverage_source: 0,
            coverage_count: 3
        }
    );
    assert_eq!(
        decode_err(&mutated(116, 4)),
        FontMetricsError::UnsupportedCoverageSource { found: 4 }
    );
    assert_eq!(
        decode_err(&mutated_minimal(116, COVERAGE_SOURCE_CMAP_PROBE)),
        FontMetricsError::CoverageSourceMismatch {
            coverage_source: 1,
            coverage_count: 0
        }
    );
    // EXPLICIT and ADVANCE_TABLE are accepted when coverageCount > 0.
    let decoded_explicit =
        decode_faf1_v2(&mutated(116, COVERAGE_SOURCE_EXPLICIT)).expect("EXPLICIT source valid");
    assert_eq!(decoded_explicit.coverage_source, COVERAGE_SOURCE_EXPLICIT);
    let decoded_advance = decode_faf1_v2(&mutated(116, COVERAGE_SOURCE_ADVANCE_TABLE))
        .expect("ADVANCE_TABLE source valid");
    assert_eq!(
        decoded_advance.coverage_source,
        COVERAGE_SOURCE_ADVANCE_TABLE
    );
    assert_eq!(
        decode_err(&mutated(116, 5)),
        FontMetricsError::UnsupportedCoverageSource { found: 5 }
    );
}

#[test]
fn decode_rejects_metric_algo_version_zero() {
    assert_eq!(
        decode_err(&mutated(108, 0)),
        FontMetricsError::MetricAlgoVersionZero
    );
    let mut model = sample_v2();
    model.metric_algo_version = 0;
    assert_eq!(
        encode_faf1_v2(&model).unwrap_err(),
        FontMetricsError::MetricAlgoVersionZero
    );
}

#[test]
fn decode_rejects_advance_mode_glyph_count_and_layout_mismatches() {
    assert_eq!(
        decode_err(&mutated(56, 0)),
        FontMetricsError::UnsupportedAdvanceMode { found: 0 }
    );
    assert_eq!(
        decode_err(&mutated(56, 2)),
        FontMetricsError::UnsupportedAdvanceMode { found: 2 }
    );
    assert_eq!(
        decode_err(&mutated(52, 3)),
        FontMetricsError::GlyphCountMismatch {
            glyph_count: 3,
            advance_count: 4
        }
    );
    assert_eq!(
        decode_err(&mutated(80, 132)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        decode_err(&mutated(84, 148)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        decode_err(&mutated(88, 164)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        decode_err(&mutated(92, 196)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        decode_err(&mutated(96, 220)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        decode_err(&mutated(100, 228)),
        FontMetricsError::LayoutMismatch
    );
    let mut short_advance_count = basic_golden_bytes();
    set_u32_resign_v2(&mut short_advance_count, 52, 3);
    set_u32_resign_v2(&mut short_advance_count, 60, 3);
    assert_eq!(
        decode_err(&short_advance_count),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        decode_err(&mutated(64, 1)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        decode_err(&mutated(68, 2)),
        FontMetricsError::LayoutMismatch
    );
    // Minimal: codepointsOffset 128, advancesOffset 132, total 136.
    assert_eq!(
        decode_err(&mutated_minimal(80, 132)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        decode_err(&mutated_minimal(84, 136)),
        FontMetricsError::LayoutMismatch
    );
}

#[test]
fn decode_rejects_reserved_header_words_nonzero() {
    assert_eq!(
        decode_err(&mutated(120, 1)),
        FontMetricsError::ReservedHeaderNonZero {
            offset: 120,
            value: 1
        }
    );
    assert_eq!(
        decode_err(&mutated(124, 0xABCD)),
        FontMetricsError::ReservedHeaderNonZero {
            offset: 124,
            value: 0xABCD
        }
    );
}

#[test]
fn model_validate_rejects_inconsistent_derived_px() {
    let mut wrong_ascender = sample_v2();
    wrong_ascender.ascender_px = 12.799;
    assert_eq!(
        wrong_ascender.validate().unwrap_err(),
        FontMetricsError::DerivedPxMismatch {
            field: "ascenderPx"
        }
    );
    let mut nan_descender = sample_v2();
    nan_descender.descender_px = f32::NAN;
    assert_eq!(
        nan_descender.validate().unwrap_err(),
        FontMetricsError::DerivedPxMismatch {
            field: "descenderPx"
        }
    );
    let mut wrong_line_gap = sample_v2();
    wrong_line_gap.line_gap_px = 0.8;
    assert_eq!(
        wrong_line_gap.validate().unwrap_err(),
        FontMetricsError::DerivedPxMismatch { field: "lineGapPx" }
    );
    let mut missing_x_px = sample_v2();
    missing_x_px.x_height_px = None;
    assert_eq!(
        missing_x_px.validate().unwrap_err(),
        FontMetricsError::DerivedPxMismatch { field: "xHeightPx" }
    );
    let mut unexpected_x_px = sample_minimal();
    unexpected_x_px.x_height_px = Some(0.0);
    assert_eq!(
        unexpected_x_px.validate().unwrap_err(),
        FontMetricsError::DerivedPxMismatch { field: "xHeightPx" }
    );
    let mut wrong_x_px = sample_v2();
    wrong_x_px.x_height_px = Some(8.5);
    assert_eq!(
        wrong_x_px.validate().unwrap_err(),
        FontMetricsError::DerivedPxMismatch { field: "xHeightPx" }
    );
    let mut negative_zero_px = sample_minimal();
    negative_zero_px.line_gap_px = -0.0;
    assert_eq!(
        negative_zero_px.validate().unwrap_err(),
        FontMetricsError::DerivedPxMismatch { field: "lineGapPx" }
    );
}

#[test]
fn model_validate_and_encode_reject_invalid_fields() {
    let mut bad = sample_v2();
    bad.units_per_em = 0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::UnitsPerEmZero
    );
    assert_eq!(
        encode_faf1_v2(&bad).unwrap_err(),
        FontMetricsError::UnitsPerEmZero
    );

    let mut bad = sample_v2();
    bad.font_size_px = f32::NAN;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::InvalidFontSizePx
    );
    bad.font_size_px = 0.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::InvalidFontSizePx
    );
    bad.font_size_px = -16.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::InvalidFontSizePx
    );

    let mut bad = sample_v2();
    bad.ascender_units = -1.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeField {
            field: "ascenderUnits"
        }
    );
    bad.ascender_units = f32::NAN;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NonFiniteField {
            field: "ascenderUnits"
        }
    );
    bad.ascender_units = -0.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeZeroField {
            field: "ascenderUnits"
        }
    );

    let mut bad = sample_v2();
    bad.descender_units = -2.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeField {
            field: "descenderUnits"
        }
    );
    bad.descender_units = -0.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeZeroField {
            field: "descenderUnits"
        }
    );

    let mut bad = sample_v2();
    bad.line_gap_units = f32::NAN;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NonFiniteField {
            field: "lineGapUnits"
        }
    );
    bad.line_gap_units = -0.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeZeroField {
            field: "lineGapUnits"
        }
    );

    let mut bad = sample_v2();
    bad.x_height_units = Some(-1.0);
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeField {
            field: "xHeightUnits"
        }
    );
    bad.x_height_units = Some(f32::NAN);
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NonFiniteField {
            field: "xHeightUnits"
        }
    );
    bad.x_height_units = Some(-0.0);
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeZeroField {
            field: "xHeightUnits"
        }
    );

    let mut bad = sample_v2();
    bad.shaping_flags = 0x10;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::UnknownShapingFlags { flags: 0x10 }
    );
    bad.shaping_flags = SHAPING_FLAG_GPOS_KERN;
    assert!(bad.validate().is_ok());

    let mut bad = sample_v2();
    bad.coverage_source = 9;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::UnsupportedCoverageSource { found: 9 }
    );
    bad.coverage_source = COVERAGE_SOURCE_NONE;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::CoverageSourceMismatch {
            coverage_source: 0,
            coverage_count: 3
        }
    );
    let mut bad = sample_minimal();
    bad.coverage_source = COVERAGE_SOURCE_CMAP_PROBE;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::CoverageSourceMismatch {
            coverage_source: 1,
            coverage_count: 0
        }
    );
}

#[test]
fn model_validate_and_encode_reject_invalid_tables() {
    let mut bad = sample_v2();
    bad.advances_units.pop();
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::GlyphCountMismatch {
            glyph_count: 4,
            advance_count: 3
        }
    );
    assert!(encode_faf1_v2(&bad).is_err());

    let mut bad = sample_v2();
    bad.code_points[1] = 32;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::CodePointsNotAscending {
            index: 1,
            value: 32,
            previous: 32
        }
    );
    let mut bad = sample_v2();
    bad.code_points[0] = 0xD800;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::SurrogateCodePoint {
            index: 0,
            value: 0xD800
        }
    );
    let mut bad = sample_v2();
    bad.code_points[3] = 0x11_0000;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::CodePointOutOfRange {
            index: 3,
            value: 0x11_0000
        }
    );

    let mut bad = sample_v2();
    bad.advances_units[0] = -1.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeAdvanceUnits { index: 0 }
    );
    bad.advances_units[0] = f32::NAN;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NonFiniteAdvanceUnits { index: 0 }
    );
    bad.advances_units[0] = -0.0;
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NegativeZeroAdvanceUnits { index: 0 }
    );

    let mut bad = sample_v2();
    bad.kern_pairs_units[0] = KernPairUnits::new(65, 86, 0.0);
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::KernValueUnitsZero { index: 0 }
    );
    bad.kern_pairs_units[0] = KernPairUnits::new(65, 86, f32::NAN);
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::NonFiniteKernValueUnits { index: 0 }
    );
    bad.kern_pairs_units[0] = KernPairUnits::new(0xD800, 86, -40.0);
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::KernSurrogateCodePoint {
            index: 0,
            left: 0xD800,
            right: 86
        }
    );
    bad.kern_pairs_units[0] = KernPairUnits::new(0x11_0000, 86, -40.0);
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::KernCodePointOutOfRange {
            index: 0,
            left: 0x11_0000,
            right: 86
        }
    );
    bad.kern_pairs_units[0] = KernPairUnits::new(65, 87, -40.0);
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::KernNotSorted {
            index: 1,
            left: 65,
            right: 87
        }
    );

    for (section, range) in [
        ("coverageIntervals", CodePointRange::new(65, 64)),
        (
            "prohibitStartIntervals",
            CodePointRange::new(0x3001, 0x3000),
        ),
        ("prohibitEndIntervals", CodePointRange::new(0xff0c, 0xff0b)),
    ] {
        let mut bad = sample_v2();
        let intervals = match section {
            "coverageIntervals" => &mut bad.coverage_intervals,
            "prohibitStartIntervals" => &mut bad.prohibit_start_intervals,
            _ => &mut bad.prohibit_end_intervals,
        };
        *intervals = vec![range];
        assert_eq!(
            bad.validate().unwrap_err(),
            FontMetricsError::IntervalInverted {
                section,
                index: 0,
                start: range.start,
                end: range.end
            }
        );
    }

    let mut bad = sample_v2();
    bad.coverage_intervals = vec![CodePointRange::new(65, 87), CodePointRange::new(32, 32)];
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::IntervalNotSorted {
            section: "coverageIntervals",
            index: 1,
            start: 32,
            previous_end: 87
        }
    );
    bad.coverage_intervals = vec![CodePointRange::new(32, 32), CodePointRange::new(32, 40)];
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::IntervalNotSorted {
            section: "coverageIntervals",
            index: 1,
            start: 32,
            previous_end: 32
        }
    );
    bad.coverage_intervals = vec![CodePointRange::new(32, 32), CodePointRange::new(33, 40)];
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::IntervalAdjacent {
            section: "coverageIntervals",
            index: 1,
            start: 33,
            previous_end: 32
        }
    );
    bad.coverage_intervals = sample_v2().coverage_intervals;
    bad.prohibit_start_intervals = vec![
        CodePointRange::new(0x3001, 0x3002),
        CodePointRange::new(0x3003, 0x3003),
    ];
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::IntervalAdjacent {
            section: "prohibitStartIntervals",
            index: 1,
            start: 0x3003,
            previous_end: 0x3002
        }
    );
    bad.prohibit_start_intervals = vec![CodePointRange::new(0x3001, 0x3001)];
    bad.prohibit_end_intervals = vec![
        CodePointRange::new(0xff08, 0xff08),
        CodePointRange::new(0xff09, 0xff09),
    ];
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::IntervalAdjacent {
            section: "prohibitEndIntervals",
            index: 1,
            start: 0xff09,
            previous_end: 0xff08
        }
    );
    bad.coverage_intervals = vec![CodePointRange::new(0xD800, 0xD800)];
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::IntervalIntersectsSurrogate {
            section: "coverageIntervals",
            index: 0,
            start: 0xD800,
            end: 0xD800
        }
    );
    bad.coverage_intervals = vec![CodePointRange::new(0, 0x11_0000)];
    assert_eq!(
        bad.validate().unwrap_err(),
        FontMetricsError::IntervalOutOfRange {
            section: "coverageIntervals",
            index: 0,
            start: 0,
            end: 0x11_0000
        }
    );
}

#[test]
fn encode_rejects_derived_px_overflow() {
    let mut metric_overflow = sample_minimal();
    metric_overflow.font_size_px = 1.0e38;
    metric_overflow.ascender_units = 1.0e38;
    assert_eq!(
        metric_overflow.recompute_derived_px().unwrap_err(),
        FontMetricsError::DerivedPxNonFinite {
            field: "ascenderPx"
        }
    );
    assert!(encode_faf1_v2(&metric_overflow).is_err());

    let mut advance_overflow = sample_minimal();
    advance_overflow.font_size_px = 1.0e38;
    advance_overflow.advances_units = vec![1.0e38];
    assert_eq!(
        advance_overflow.recompute_derived_px().unwrap_err(),
        FontMetricsError::DerivedPxNonFinite {
            field: "advancesUnits"
        }
    );
    assert!(encode_faf1_v2(&advance_overflow).is_err());
}

#[test]
fn decode_never_panics_on_malformed_buffers() {
    let golden = basic_golden_bytes();
    // Flip one byte at a time across the valid buffer without re-signing.
    for index in 0..golden.len() {
        for mask in [0x01u8, 0x80, 0xff] {
            let mut bytes = golden.clone();
            bytes[index] ^= mask;
            let _ = decode_faf1_v2(&bytes);
        }
    }
    // Deterministic pseudo-random buffers, some carrying a valid-looking header.
    let mut state: u32 = 0x1234_5678;
    let mut next_byte = || {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        (state & 0xff) as u8
    };
    for len in [0usize, 1, 7, 127, 128, 129, 136, 200, 232, 300] {
        let mut bytes: Vec<u8> = (0..len).map(|_| next_byte()).collect();
        let _ = decode_faf1_v2(&bytes);
        if len >= 128 {
            bytes[0..4].copy_from_slice(b"FAF1");
            bytes[4..8].copy_from_slice(&2u32.to_le_bytes());
            bytes[12..16].copy_from_slice(&128u32.to_le_bytes());
            bytes[16..20].copy_from_slice(&(len as u32).to_le_bytes());
            let _ = decode_faf1_v2(&bytes);
        }
    }
}

#[test]
fn face_metrics_partial_eq_and_clone_preserve_canonical_state() {
    let metrics: FaceMetrics = sample_v2();
    let cloned = metrics.clone();
    assert_eq!(metrics, cloned);
    assert_eq!(cloned.validate(), Ok(()));
    assert_eq!(sample_bytes(), encode_faf1_v2(&cloned).unwrap());
}

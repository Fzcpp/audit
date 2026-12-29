mod common;

use audit_font_metrics::{
    decode_faf1_v1, decode_faf1_v2, FontMetricsError, FAF1_FLAG_HAS_COVERAGE, FAF1_FLAG_HAS_KERN,
    FAF1_FLAG_HAS_XHEIGHT,
};
use common::{
    basic_golden_bytes, resign_v1, set_f32_resign_v1, set_u32_resign_v1, v1_basic_golden_bytes,
};

fn mutated_v1(offset: usize, value: u32) -> Vec<u8> {
    let mut bytes = v1_basic_golden_bytes();
    set_u32_resign_v1(&mut bytes, offset, value);
    bytes
}

fn mutated_v1_f32(offset: usize, value: f32) -> Vec<u8> {
    let mut bytes = v1_basic_golden_bytes();
    set_f32_resign_v1(&mut bytes, offset, value);
    bytes
}

fn v1_err(bytes: &[u8]) -> FontMetricsError {
    decode_faf1_v1(bytes).expect_err("expected v1 decode failure")
}

#[test]
fn v1_basic_golden_decodes_as_legacy_px_model() {
    let golden = v1_basic_golden_bytes();
    assert_eq!(golden.len(), 200);
    assert_eq!(&golden[0..4], b"FAF1");
    let asset = decode_faf1_v1(&golden).expect("v1 golden decodes");

    assert_eq!(asset.version, 1);
    assert_eq!(
        asset.flags,
        FAF1_FLAG_HAS_XHEIGHT | FAF1_FLAG_HAS_KERN | FAF1_FLAG_HAS_COVERAGE
    );
    assert_eq!(asset.face_index, 1);
    assert_eq!(asset.units_per_em, 1000);
    assert_eq!(asset.font_size_px, 16.0);
    assert_eq!(asset.ascent, 12.5);
    assert_eq!(asset.descent, 3.5);
    assert_eq!(asset.line_gap, -0.25);
    assert_eq!(asset.x_height, Some(6.0));
    assert!(asset.has_x_height);
    assert_eq!(asset.font_hash, 0x1234_5678);
    assert_eq!(asset.glyph_count, 3);
    assert_eq!(asset.advance_mode, 1);
    assert_eq!(asset.code_points, vec![32, 65, 86]);
    assert_eq!(asset.advances, vec![4.0, 10.0, 8.4_f32]);
    assert_eq!(asset.kern_pairs.len(), 1);
    assert_eq!(asset.kern_pairs[0].left, 65);
    assert_eq!(asset.kern_pairs[0].right, 86);
    assert_eq!(asset.kern_pairs[0].value, -0.5);
    assert_eq!(
        asset.coverage_intervals,
        vec![
            audit_font_metrics::CodePointRange::new(32, 32),
            audit_font_metrics::CodePointRange::new(65, 86)
        ]
    );
    assert_eq!(
        asset.prohibit_start_intervals,
        vec![audit_font_metrics::CodePointRange::new(0x3001, 0x3001)]
    );
    assert_eq!(
        asset.prohibit_end_intervals,
        vec![audit_font_metrics::CodePointRange::new(0x3002, 0x3002)]
    );

    assert_eq!(asset.advance_for_code_point(65), Some(10.0));
    assert_eq!(asset.advance_for_code_point(66), None);
    assert_eq!(asset.kern_for_pair(65, 86), -0.5);
    assert_eq!(asset.kern_for_pair(86, 65), 0.0);
    assert!(asset.is_covered(70));
    assert!(!asset.is_covered(33));
}

#[test]
fn v1_real_fixture_decodes_matching_committed_expected_json() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../audit-layout-kernel/tests/fixtures/font_asset_v1.faf1"
    );
    let bytes = std::fs::read(path).expect("committed FAF1 v1 fixture is readable");
    assert_eq!(bytes.len(), 2232);
    let asset = decode_faf1_v1(&bytes).expect("committed v1 fixture decodes");

    assert_eq!(asset.version, 1);
    assert_eq!(asset.flags, 7);
    assert_eq!(asset.face_index, 2);
    assert_eq!(asset.units_per_em, 2048);
    assert_eq!(asset.font_size_px, 16.0);
    assert_eq!(asset.ascent, 12.796875);
    assert_eq!(asset.descent, 3.203125);
    assert_eq!(asset.line_gap, 0.5234375);
    assert_eq!(asset.x_height, Some(8.453125));
    assert!(asset.has_x_height);
    assert_eq!(asset.font_hash, 1_592_654_353);
    assert_eq!(asset.glyph_count, 113);
    assert_eq!(asset.advance_mode, 1);
    assert_eq!(asset.code_points.len(), 113);
    assert_eq!(asset.advances.len(), 113);
    assert_eq!(&asset.code_points[..8], &[0, 9, 10, 32, 33, 34, 35, 36]);
    assert_eq!(
        &asset.advances[..8],
        &[0.0, 4.0, 0.0, 5.125, 4.5, 4.25, 9.125, 9.25]
    );
    assert_eq!(asset.kern_pairs.len(), 32);
    assert_eq!(asset.kern_pairs[0].left, 0);
    assert_eq!(asset.kern_pairs[0].right, 65);
    assert_eq!(asset.kern_pairs[0].value, 0.5);
    assert_eq!(asset.coverage_intervals.len(), 10);
    assert_eq!(asset.prohibit_start_intervals.len(), 57);
    assert_eq!(asset.prohibit_end_intervals.len(), 19);
    assert_eq!(asset.advance_for_code_point(65), Some(10.5));
    assert_eq!(asset.kern_for_pair(65, 86), -1.25);
}

#[test]
fn v1_accepts_adjacent_intervals_that_v2_canonical_form_rejects() {
    // v1 golden coverage intervals: [32,32] at 168..176, [65,86] at 176..184.
    let mut adjacent = v1_basic_golden_bytes();
    set_u32_resign_v1(&mut adjacent, 176, 33);
    let asset = decode_faf1_v1(&adjacent).expect("v1 decoder still accepts adjacent intervals");
    assert_eq!(
        asset.coverage_intervals,
        vec![
            audit_font_metrics::CodePointRange::new(32, 32),
            audit_font_metrics::CodePointRange::new(33, 86)
        ]
    );
}

#[test]
fn v1_and_v2_decoders_reject_each_others_version() {
    assert_eq!(
        decode_faf1_v2(&v1_basic_golden_bytes()).unwrap_err(),
        FontMetricsError::UnsupportedVersion {
            found: 1,
            expected: 2
        }
    );
    assert_eq!(
        decode_faf1_v1(&basic_golden_bytes()).unwrap_err(),
        FontMetricsError::UnsupportedVersion {
            found: 2,
            expected: 1
        }
    );
}

#[test]
fn v1_negative_matrix_rejects_malformed_buffers() {
    let golden = v1_basic_golden_bytes();

    assert_eq!(
        v1_err(&[]),
        FontMetricsError::TooShort {
            len: 0,
            required: 128
        }
    );
    let mut bad_magic = golden.clone();
    bad_magic[0] = b'X';
    resign_v1(&mut bad_magic);
    assert_eq!(v1_err(&bad_magic), FontMetricsError::BadMagic);
    assert_eq!(
        v1_err(&mutated_v1(12, 120)),
        FontMetricsError::UnsupportedHeaderBytes {
            found: 120,
            expected: 128
        }
    );
    assert_eq!(
        v1_err(&mutated_v1(16, 201)),
        FontMetricsError::TotalBytesMismatch {
            declared: 201,
            actual: 200
        }
    );
    let mut flipped_payload = golden.clone();
    flipped_payload[129] ^= 0x01;
    assert!(matches!(
        v1_err(&flipped_payload),
        FontMetricsError::ChecksumMismatch { .. }
    ));

    assert_eq!(
        v1_err(&mutated_v1(8, 7 | 8)),
        FontMetricsError::UnknownFlags { flags: 15 }
    );
    assert_eq!(v1_err(&mutated_v1(24, 0)), FontMetricsError::UnitsPerEmZero);
    assert_eq!(
        v1_err(&mutated_v1_f32(28, 0.0)),
        FontMetricsError::InvalidFontSizePx
    );
    assert_eq!(
        v1_err(&mutated_v1_f32(28, f32::NAN)),
        FontMetricsError::NonFiniteField {
            field: "fontSizePx"
        }
    );
    assert_eq!(
        v1_err(&mutated_v1_f32(32, -1.0)),
        FontMetricsError::NegativeField { field: "ascent" }
    );
    assert_eq!(
        v1_err(&mutated_v1_f32(36, -1.0)),
        FontMetricsError::NegativeField { field: "descent" }
    );
    assert_eq!(
        v1_err(&mutated_v1_f32(40, f32::NAN)),
        FontMetricsError::NonFiniteField { field: "lineGap" }
    );
    // xHeight flag clear with a stored value, and flag set with a negative value.
    assert_eq!(
        v1_err(&mutated_v1(8, 6)),
        FontMetricsError::XHeightSentinelMismatch
    );
    assert_eq!(
        v1_err(&mutated_v1_f32(44, -1.0)),
        FontMetricsError::NegativeField { field: "xHeight" }
    );
    assert_eq!(
        v1_err(&mutated_v1(56, 2)),
        FontMetricsError::UnsupportedAdvanceMode { found: 2 }
    );
    assert_eq!(
        v1_err(&mutated_v1(52, 2)),
        FontMetricsError::GlyphCountMismatch {
            glyph_count: 2,
            advance_count: 3
        }
    );
    assert_eq!(
        v1_err(&mutated_v1(64, 0)),
        FontMetricsError::KernFlagMismatch {
            has_kern_flag: true,
            kern_count: 0
        }
    );
    assert_eq!(
        v1_err(&mutated_v1(68, 0)),
        FontMetricsError::CoverageFlagMismatch {
            has_coverage_flag: true,
            coverage_count: 0
        }
    );
    assert_eq!(
        v1_err(&mutated_v1(80, 132)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        v1_err(&mutated_v1(84, 144)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        v1_err(&mutated_v1(88, 156)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        v1_err(&mutated_v1(92, 172)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        v1_err(&mutated_v1(96, 188)),
        FontMetricsError::LayoutMismatch
    );
    assert_eq!(
        v1_err(&mutated_v1(100, 196)),
        FontMetricsError::LayoutMismatch
    );

    // codePoints at 128: [32, 65, 86]
    assert_eq!(
        v1_err(&mutated_v1(132, 32)),
        FontMetricsError::CodePointsNotAscending {
            index: 1,
            value: 32,
            previous: 32
        }
    );
    assert_eq!(
        v1_err(&mutated_v1(128, 0xD800)),
        FontMetricsError::SurrogateCodePoint {
            index: 0,
            value: 0xD800
        }
    );
    assert_eq!(
        v1_err(&mutated_v1(128, 0x11_0000)),
        FontMetricsError::CodePointOutOfRange {
            index: 0,
            value: 0x11_0000
        }
    );

    // advances at 140: [4.0, 10.0, 8.4]
    assert_eq!(
        v1_err(&mutated_v1_f32(140, -1.0)),
        FontMetricsError::NegativeAdvance { index: 0 }
    );
    assert_eq!(
        v1_err(&mutated_v1_f32(144, f32::NAN)),
        FontMetricsError::NonFiniteAdvance { index: 1 }
    );

    // kern at 152: {left 65, right 86, value -0.5, reserved 0}
    assert_eq!(
        v1_err(&mutated_v1_f32(160, 0.0)),
        FontMetricsError::KernValueZero { index: 0 }
    );
    assert_eq!(
        v1_err(&mutated_v1_f32(160, f32::NAN)),
        FontMetricsError::NonFiniteKernValue { index: 0 }
    );
    assert_eq!(
        v1_err(&mutated_v1(164, 1)),
        FontMetricsError::KernReservedNonZero { index: 0, value: 1 }
    );
    assert_eq!(
        v1_err(&mutated_v1(152, 0x11_0000)),
        FontMetricsError::KernCodePointOutOfRange {
            index: 0,
            left: 0x11_0000,
            right: 86
        }
    );

    // coverage at 168: [32,32], [65,86]
    assert_eq!(
        v1_err(&mutated_v1(172, 30)),
        FontMetricsError::IntervalInverted {
            section: "coverageIntervals",
            index: 0,
            start: 32,
            end: 30
        }
    );
    assert_eq!(
        v1_err(&mutated_v1(176, 32)),
        FontMetricsError::IntervalNotSorted {
            section: "coverageIntervals",
            index: 1,
            start: 32,
            previous_end: 32
        }
    );
    let mut surrogate_interval = golden.clone();
    set_u32_resign_v1(&mut surrogate_interval, 168, 0xD800);
    set_u32_resign_v1(&mut surrogate_interval, 172, 0xD800);
    assert_eq!(
        v1_err(&surrogate_interval),
        FontMetricsError::IntervalIntersectsSurrogate {
            section: "coverageIntervals",
            index: 0,
            start: 0xD800,
            end: 0xD800
        }
    );
    assert_eq!(
        v1_err(&mutated_v1(176, 0x11_0000)),
        FontMetricsError::IntervalOutOfRange {
            section: "coverageIntervals",
            index: 1,
            start: 0x11_0000,
            end: 86
        }
    );

    // reserved header word at 108.
    assert_eq!(
        v1_err(&mutated_v1(108, 1)),
        FontMetricsError::ReservedHeaderNonZero {
            offset: 108,
            value: 1
        }
    );
}

#[test]
fn v1_normalizes_negative_zero_like_the_historical_decoder() {
    let mut bytes = v1_basic_golden_bytes();
    set_f32_resign_v1(&mut bytes, 32, -0.0); // ascent
    set_f32_resign_v1(&mut bytes, 140, -0.0); // advances[0]
    let asset = decode_faf1_v1(&bytes).expect("v1 decoder accepts -0 and normalizes to +0");
    assert_eq!(asset.ascent.to_bits(), 0);
    assert_eq!(asset.advances[0].to_bits(), 0);
}

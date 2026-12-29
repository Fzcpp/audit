mod common;

use audit_font_metrics::{
    advance_px, decode_faf1_v2, decode_faf1_v2_with_identity, encode_faf1_v2, kern_px, metric_px,
    units_to_px, CodePointRange, FontMetricsError, KernPairUnits, MetricsIdentity,
    FAF1_FLAG_HAS_COVERAGE, FAF1_FLAG_HAS_KERN, FAF1_FLAG_HAS_XHEIGHT, FAF1_HEADER_BYTES,
    FAF1_VERSION_V2, METRIC_ALGO_VERSION, SHAPING_FLAG_GSUB_LIGA, SHAPING_FLAG_KERN_TABLE,
};
use common::{
    basic_golden_bytes, encode_hex, m140_minimal_bytes, m140_rich_bytes, minimal_golden_bytes,
    read_u32, resign_v2, sample_bytes, sample_minimal, sample_v2, set_u32_resign_v2,
};

#[test]
fn v2_basic_golden_decodes_and_reencodes_byte_identically() {
    let golden = basic_golden_bytes();
    assert_eq!(golden.len(), 232);
    assert_eq!(&golden[0..4], b"FAF1");
    assert_eq!(read_u32(&golden, 4), FAF1_VERSION_V2);
    assert_eq!(read_u32(&golden, 12), FAF1_HEADER_BYTES as u32);
    assert_eq!(read_u32(&golden, 16), golden.len() as u32);
    assert_eq!(read_u32(&golden, 8), 7);

    let metrics = decode_faf1_v2(&golden).expect("golden v2 bytes decode");
    assert_eq!(metrics.font_hash, 0x9e37_79b9);
    assert_eq!(metrics.face_index, 2);
    assert_eq!(metrics.metric_algo_version, METRIC_ALGO_VERSION);
    assert_eq!(metrics.units_per_em, 1000);
    assert_eq!(metrics.font_size_px, 16.0);
    assert_eq!(metrics.ascender_units, 800.0);
    assert_eq!(metrics.descender_units, 200.0);
    assert_eq!(metrics.line_gap_units, -50.0);
    assert_eq!(metrics.ascender_px, 12.8_f32);
    assert_eq!(metrics.descender_px, 3.2_f32);
    assert_eq!(metrics.line_gap_px, -0.8_f32);
    assert_eq!(metrics.x_height_units, Some(500.0));
    assert_eq!(metrics.x_height_px, Some(8.0_f32));
    assert!(metrics.has_x_height());
    assert_eq!(metrics.code_points, vec![32, 65, 86, 0x4e00]);
    assert_eq!(metrics.advances_units, vec![250.0, 600.0, 550.0, 1000.0]);
    assert_eq!(
        metrics.kern_pairs_units,
        vec![
            KernPairUnits::new(65, 86, -40.0),
            KernPairUnits::new(65, 87, 15.5)
        ]
    );
    assert_eq!(
        metrics.coverage_intervals,
        vec![
            CodePointRange::new(32, 32),
            CodePointRange::new(65, 87),
            CodePointRange::new(0x4e00, 0x4e00)
        ]
    );
    assert_eq!(
        metrics.prohibit_start_intervals,
        vec![CodePointRange::new(0x3001, 0x3001)]
    );
    assert_eq!(
        metrics.prohibit_end_intervals,
        vec![CodePointRange::new(0xff0c, 0xff0c)]
    );
    assert_eq!(
        metrics.shaping_flags,
        SHAPING_FLAG_KERN_TABLE | SHAPING_FLAG_GSUB_LIGA
    );
    assert_eq!(metrics.coverage_source, 1);
    assert_eq!(
        metrics.flags(),
        FAF1_FLAG_HAS_XHEIGHT | FAF1_FLAG_HAS_KERN | FAF1_FLAG_HAS_COVERAGE
    );

    let reencoded = encode_faf1_v2(&metrics).expect("decoded metrics re-encode");
    assert_eq!(encode_hex(&reencoded), encode_hex(&golden));
    assert_eq!(reencoded, sample_bytes());
}

#[test]
fn v2_minimal_golden_covers_sentinel_and_empty_tables() {
    let golden = minimal_golden_bytes();
    assert_eq!(golden.len(), 136);
    assert_eq!(read_u32(&golden, 8), 0);
    assert_eq!(read_u32(&golden, 44), 0xffff_ffff);
    assert_eq!(read_u32(&golden, 116), 0);

    let metrics = decode_faf1_v2(&golden).expect("minimal golden decodes");
    assert_eq!(metrics.units_per_em, 2048);
    assert_eq!(metrics.font_size_px, 16.0);
    assert_eq!(metrics.x_height_units, None);
    assert_eq!(metrics.x_height_px, None);
    assert!(!metrics.has_x_height());
    assert_eq!(metrics.flags(), 0);
    assert_eq!(metrics.code_points, vec![65]);
    assert_eq!(metrics.advances_units, vec![2048.0]);
    assert_eq!(metrics.advance_px_at_baked_size(65), Some(16.0));
    assert!(metrics.kern_pairs_units.is_empty());
    assert!(metrics.coverage_intervals.is_empty());
    assert_eq!(metrics.shaping_flags, 0);
    assert_eq!(metrics.coverage_source, 0);

    assert_eq!(encode_faf1_v2(&metrics).expect("minimal re-encode"), golden);
    assert_eq!(
        encode_faf1_v2(&sample_minimal()).expect("sample_minimal encodes"),
        golden
    );
}

#[test]
fn v2_basic_fixture_queries_match_canonical_metrics() {
    let metrics = decode_faf1_v2(&basic_golden_bytes()).expect("golden decodes");

    assert_eq!(metrics.advance_units_for(65), Some(600.0));
    assert_eq!(metrics.advance_units_for(66), None);
    assert_eq!(metrics.advance_px_for(65, 16.0), Some(9.6_f32));
    assert_eq!(metrics.advance_px_at_baked_size(86), Some(8.8_f32));
    assert_eq!(metrics.advance_px_for(32, 32.0), Some(8.0_f32));
    assert_eq!(metrics.kern_units_for(65, 86), -40.0);
    assert_eq!(metrics.kern_units_for(65, 87), 15.5);
    assert_eq!(metrics.kern_units_for(86, 65), 0.0);
    assert_eq!(metrics.kern_units_for(65, 999), 0.0);
    assert_eq!(metrics.kern_px_at_baked_size(65, 86), -0.64_f32);
    assert_eq!(metrics.kern_px_for(65, 87, 16.0), 0.248_f32);

    assert!(metrics.is_covered(32));
    assert!(metrics.is_covered(65));
    assert!(metrics.is_covered(87));
    assert!(!metrics.is_covered(33));
    assert!(!metrics.is_covered(88));
    assert!(metrics.is_covered(0x4e00));
    assert!(metrics.is_prohibit_line_start(0x3001));
    assert!(!metrics.is_prohibit_line_start(0x3000));
    assert!(metrics.is_prohibit_line_end(0xff0c));
    assert!(!metrics.is_prohibit_line_end(0xff0d));
}

#[test]
fn v2_identity_binding_accepts_match_and_rejects_each_component() {
    let bytes = basic_golden_bytes();
    let expected = MetricsIdentity::new(0x9e37_79b9, 2, METRIC_ALGO_VERSION);
    let metrics = decode_faf1_v2_with_identity(&bytes, &expected).expect("identity matches");
    assert_eq!(metrics.identity(), expected);
    assert!(metrics.matches_identity(&expected));

    assert_eq!(
        decode_faf1_v2_with_identity(&bytes, &MetricsIdentity::new(0x9e37_79b8, 2, 1)).unwrap_err(),
        FontMetricsError::IdentityMismatch {
            field: "fontHash",
            expected: 0x9e37_79b8,
            found: 0x9e37_79b9
        }
    );
    assert_eq!(
        decode_faf1_v2_with_identity(&bytes, &MetricsIdentity::new(0x9e37_79b9, 3, 1)).unwrap_err(),
        FontMetricsError::IdentityMismatch {
            field: "faceIndex",
            expected: 3,
            found: 2
        }
    );
    assert_eq!(
        decode_faf1_v2_with_identity(&bytes, &MetricsIdentity::new(0x9e37_79b9, 2, 2)).unwrap_err(),
        FontMetricsError::IdentityMismatch {
            field: "metricAlgoVersion",
            expected: 2,
            found: 1
        }
    );
}

#[test]
fn v2_metric_algo_version_nonzero_is_surfaced_for_cache_keys() {
    let mut bytes = basic_golden_bytes();
    set_u32_resign_v2(&mut bytes, 108, 7);
    let decoded = decode_faf1_v2(&bytes).expect("nonzero metricAlgoVersion decodes");
    assert_eq!(decoded.metric_algo_version, 7);
    assert_eq!(decoded.identity().metric_algo_version, 7);
    assert_eq!(
        decode_faf1_v2_with_identity(&bytes, &MetricsIdentity::new(0x9e37_79b9, 2, 1)).unwrap_err(),
        FontMetricsError::IdentityMismatch {
            field: "metricAlgoVersion",
            expected: 1,
            found: 7
        }
    );

    let mut model = sample_v2();
    model.metric_algo_version = 7;
    let encoded = encode_faf1_v2(&model).expect("model with nonzero algorithm version encodes");
    assert_eq!(read_u32(&encoded, 108), 7);
    assert_eq!(decode_faf1_v2(&encoded).unwrap().metric_algo_version, 7);
}

#[test]
fn v2_m140_rich_golden_decodes_and_reencodes_byte_identically() {
    let golden = m140_rich_bytes();
    assert_eq!(golden.len(), 312);
    let metrics = decode_faf1_v2(&golden).expect("M140 rich golden decodes");

    assert_eq!(metrics.font_hash, 0x5eed_fa11);
    assert_eq!(metrics.face_index, 3);
    assert_eq!(metrics.metric_algo_version, 1);
    assert_eq!(metrics.units_per_em, 2048);
    assert_eq!(metrics.font_size_px, 16.0);
    assert_eq!(metrics.ascender_units, 1638.0);
    assert_eq!(metrics.descender_units, 410.0);
    assert_eq!(metrics.line_gap_units, 67.0);
    assert_eq!(metrics.ascender_px, 12.796875_f32);
    assert_eq!(metrics.descender_px, 3.203125_f32);
    assert_eq!(metrics.line_gap_px, 0.5234375_f32);
    assert_eq!(metrics.x_height_units, Some(1082.0));
    assert_eq!(metrics.x_height_px, Some(8.453125_f32));
    assert_eq!(
        metrics.code_points,
        vec![0x20, 0x41, 0x42, 0x56, 0x61, 0x7e, 0xbd, 0x3001, 0x4e2d, 0x1f600, 0x10ffff]
    );
    assert_eq!(
        metrics.advances_units,
        vec![656.0, 1344.0, 1312.0, 1408.0, 1120.0, 1088.0, 90.0, 2048.0, 2048.0, 2056.0, 1536.0]
    );
    assert_eq!(
        metrics.kern_pairs_units,
        vec![
            KernPairUnits::new(0x20, 0x41, -64.0),
            KernPairUnits::new(0x41, 0x56, -160.0),
            KernPairUnits::new(0x10ffff, 0x10fffe, -32.0),
        ]
    );
    assert_eq!(
        metrics.coverage_intervals,
        vec![
            CodePointRange::new(0x20, 0x7e),
            CodePointRange::new(0x4e00, 0x9fff),
            CodePointRange::new(0xd7b0, 0xd7ff),
        ]
    );
    assert_eq!(
        metrics.prohibit_start_intervals,
        vec![
            CodePointRange::new(0x3001, 0x3002),
            CodePointRange::new(0x30fb, 0x30fe)
        ]
    );
    assert_eq!(
        metrics.prohibit_end_intervals,
        vec![CodePointRange::new(0xff08, 0xff08)]
    );
    assert_eq!(metrics.shaping_flags, 5);
    assert_eq!(metrics.coverage_source, 2);
    assert_eq!(metrics.flags(), 7);

    let reencoded = encode_faf1_v2(&metrics).expect("rich golden re-encodes");
    assert_eq!(reencoded, golden);
}

#[test]
fn v2_m140_minimal_golden_decodes_and_reencodes_byte_identically() {
    let golden = m140_minimal_bytes();
    assert_eq!(golden.len(), 128);
    let metrics = decode_faf1_v2(&golden).expect("M140 minimal golden decodes");
    assert_eq!(metrics.units_per_em, 1000);
    assert_eq!(metrics.font_size_px, 16.0);
    assert_eq!(metrics.ascender_units, 800.0);
    assert_eq!(metrics.descender_units, 200.0);
    assert_eq!(metrics.line_gap_units, 0.0);
    assert_eq!(metrics.x_height_units, None);
    assert_eq!(metrics.x_height_px, None);
    assert!(metrics.code_points.is_empty());
    assert!(metrics.advances_units.is_empty());
    assert!(metrics.kern_pairs_units.is_empty());
    assert!(metrics.coverage_intervals.is_empty());
    assert_eq!(metrics.metric_algo_version, 1);
    assert_eq!(metrics.shaping_flags, 0);
    assert_eq!(metrics.coverage_source, 0);
    assert_eq!(metrics.flags(), 0);

    let reencoded = encode_faf1_v2(&metrics).expect("minimal golden re-encodes");
    assert_eq!(reencoded, golden);
}

#[test]
fn canonicalize_matches_js_encoder_normalization() {
    let rich_golden = m140_rich_bytes();
    let canonical = decode_faf1_v2(&rich_golden).expect("rich golden decodes");

    let mut scrambled = canonical.clone();
    scrambled.code_points = vec![
        0x42, 0x20, 0x10ffff, 0x41, 0x4e2d, 0x56, 0x61, 0xbd, 0x7e, 0x3001, 0x1f600,
    ];
    scrambled.advances_units = vec![
        1312.0, 656.0, 1536.0, 1344.0, 2048.0, 1408.0, 1120.0, 90.0, 1088.0, 2048.0, 2056.0,
    ];
    scrambled.kern_pairs_units = vec![
        KernPairUnits::new(0x10ffff, 0x10fffe, -32.0),
        KernPairUnits::new(0x41, 0x56, 0.0),
        KernPairUnits::new(0x41, 0x56, -160.0),
        KernPairUnits::new(0x20, 0x41, -64.0),
    ];
    scrambled.coverage_intervals = vec![
        CodePointRange::new(0x41, 0x7e),
        CodePointRange::new(0x4e00, 0x9fff),
        CodePointRange::new(0x20, 0x40),
        CodePointRange::new(0xd7b0, 0xd7ff),
    ];
    scrambled.prohibit_start_intervals = vec![
        CodePointRange::new(0x30fb, 0x30fe),
        CodePointRange::new(0x3001, 0x3002),
    ];
    scrambled.coverage_source = 0;
    scrambled.ascender_px = 0.0;
    scrambled.descender_px = 0.0;
    scrambled.line_gap_px = 0.0;
    scrambled.x_height_px = None;
    scrambled.validate().unwrap_err();
    scrambled
        .canonicalize()
        .expect("scrambled model canonicalizes");
    assert_eq!(scrambled, canonical);
    assert_eq!(encode_faf1_v2(&scrambled).unwrap(), rich_golden);

    let mut negative_zeros = sample_minimal();
    negative_zeros.ascender_units = -0.0;
    negative_zeros.descender_units = -0.0;
    negative_zeros.line_gap_units = -0.0;
    negative_zeros.line_gap_px = -0.0;
    negative_zeros
        .canonicalize()
        .expect("negative zero units normalize");
    assert_eq!(negative_zeros.ascender_units.to_bits(), 0);
    assert_eq!(negative_zeros.descender_units.to_bits(), 0);
    assert_eq!(negative_zeros.line_gap_units.to_bits(), 0);
    assert_eq!(negative_zeros.line_gap_px.to_bits(), 0);
    assert_eq!(
        encode_faf1_v2(&negative_zeros).unwrap(),
        minimal_golden_bytes()
    );

    let mut duplicate_cp = sample_v2();
    duplicate_cp.code_points[1] = 32;
    assert_eq!(
        duplicate_cp.canonicalize().unwrap_err(),
        FontMetricsError::CodePointsNotAscending {
            index: 1,
            value: 32,
            previous: 32
        }
    );
    let mut duplicate_kern = sample_v2();
    duplicate_kern.kern_pairs_units = vec![
        KernPairUnits::new(65, 86, -40.0),
        KernPairUnits::new(65, 86, 10.0),
    ];
    assert_eq!(
        duplicate_kern.canonicalize().unwrap_err(),
        FontMetricsError::KernNotSorted {
            index: 1,
            left: 65,
            right: 86
        }
    );
}

#[test]
fn units_to_px_pins_multiply_then_divide_order() {
    // Known exact values from the wire vector.
    assert_eq!(units_to_px(600.0, 16.0, 1000), 9.6_f32);
    assert_eq!(advance_px(600.0, 16.0, 1000), 9.6_f32);
    assert_eq!(kern_px(-40.0, 16.0, 1000), -0.64_f32);
    assert_eq!(metric_px(800.0, 16.0, 1000), 12.8_f32);
    assert_eq!(units_to_px(0.0, 16.0, 1000).to_bits(), 0);
    assert_eq!(units_to_px(-0.0, 16.0, 1000).to_bits(), 0);

    // Find a concrete case where the forbidden order units * (size / upem)
    // rounds differently from the pinned (units * size) / upem order.
    let mut differing = None;
    for units in 1..=2000u32 {
        for size in 1..=64u32 {
            let u = units as f32;
            let s = size as f32;
            let upem = 1000u32;
            let pinned = (u * s) / (upem as f32);
            let other = u * (s / (upem as f32));
            if pinned.to_bits() != other.to_bits() {
                differing = Some((u, s, upem, pinned.to_bits(), other.to_bits()));
                break;
            }
        }
        if differing.is_some() {
            break;
        }
    }
    let (u, s, upem, pinned_bits, other_bits) =
        differing.expect("expected an f32 rounding divergence case");
    assert_ne!(pinned_bits, other_bits);
    assert_eq!(units_to_px(u, s, upem).to_bits(), pinned_bits);
    assert_eq!(
        units_to_px(u, s, upem).to_bits(),
        ((u * s) / (upem as f32)).to_bits()
    );

    // M140 pinned probe: units = f32(0.1), size 13, upem 1000.
    let two_step = units_to_px(0.1_f32, 13.0, 1000);
    let one_step = 0.1_f32 * (13.0_f32 / 1000.0_f32);
    assert_eq!(f64::from(two_step), 0.0013000001199543476);
    assert_eq!(f64::from(one_step), 0.0013000000035390258);
    assert_ne!(two_step.to_bits(), one_step.to_bits());

    // Overflow is representable as non-finite and rejected by validation.
    assert!(!units_to_px(1.0e38, 1.0e38, 1000).is_finite());
}

#[test]
fn sample_v2_matches_golden_bytes() {
    let encoded = encode_faf1_v2(&sample_v2()).expect("sample encodes");
    assert_eq!(encode_hex(&encoded), encode_hex(&basic_golden_bytes()));
    let mut mutated = basic_golden_bytes();
    mutated[0] = b'X';
    resign_v2(&mut mutated);
    assert_eq!(
        decode_faf1_v2(&mutated).unwrap_err(),
        FontMetricsError::BadMagic
    );
}

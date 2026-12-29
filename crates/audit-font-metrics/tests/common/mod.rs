#![allow(dead_code)]

use audit_font_metrics::{
    CodePointRange, FaceMetrics, KernPairUnits, COVERAGE_SOURCE_CMAP_PROBE, FAF1_VERSION_V1,
    FAF1_VERSION_V2, METRIC_ALGO_VERSION, SHAPING_FLAG_GSUB_LIGA, SHAPING_FLAG_KERN_TABLE,
};

pub fn decode_hex(text: &str) -> Vec<u8> {
    let clean: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    assert!(clean.len() % 2 == 0, "hex string must have an even length");
    let mut out = Vec::with_capacity(clean.len() / 2);
    for i in (0..clean.len()).step_by(2) {
        out.push(u8::from_str_radix(&clean[i..i + 2], 16).expect("valid hex pair"));
    }
    out
}

pub fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub fn fnv1a32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &byte in bytes {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

/// Recompute the FAF1 v2 checksum over `[0, len)` with bytes 104..108 zeroed.
pub fn resign_v2(bytes: &mut [u8]) {
    let mut hash: u32 = 0x811c_9dc5;
    for (index, &byte) in bytes.iter().enumerate() {
        let value = if (104..108).contains(&index) { 0 } else { byte };
        hash ^= u32::from(value);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    bytes[104..108].copy_from_slice(&hash.to_le_bytes());
}

/// Recompute the FAF1 v1 payload checksum over `[128, len)`.
pub fn resign_v1(bytes: &mut [u8]) {
    let hash = fnv1a32(&bytes[128..]);
    bytes[104..108].copy_from_slice(&hash.to_le_bytes());
}

pub fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

pub fn set_u32_resign_v2(bytes: &mut [u8], offset: usize, value: u32) {
    bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    resign_v2(bytes);
}

pub fn set_f32_resign_v2(bytes: &mut [u8], offset: usize, value: f32) {
    set_u32_resign_v2(bytes, offset, value.to_bits());
}

pub fn set_u32_resign_v1(bytes: &mut [u8], offset: usize, value: u32) {
    bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    resign_v1(bytes);
}

pub fn set_f32_resign_v1(bytes: &mut [u8], offset: usize, value: f32) {
    set_u32_resign_v1(bytes, offset, value.to_bits());
}

pub fn sample_v2() -> FaceMetrics {
    let mut metrics = FaceMetrics {
        font_hash: 0x9e37_79b9,
        face_index: 2,
        metric_algo_version: METRIC_ALGO_VERSION,
        units_per_em: 1000,
        font_size_px: 16.0,
        ascender_units: 800.0,
        descender_units: 200.0,
        line_gap_units: -50.0,
        ascender_px: 0.0,
        descender_px: 0.0,
        line_gap_px: 0.0,
        x_height_units: Some(500.0),
        x_height_px: None,
        code_points: vec![32, 65, 86, 0x4e00],
        advances_units: vec![250.0, 600.0, 550.0, 1000.0],
        kern_pairs_units: vec![
            KernPairUnits::new(65, 86, -40.0),
            KernPairUnits::new(65, 87, 15.5),
        ],
        coverage_intervals: vec![
            CodePointRange::new(32, 32),
            CodePointRange::new(65, 87),
            CodePointRange::new(0x4e00, 0x4e00),
        ],
        prohibit_start_intervals: vec![CodePointRange::new(0x3001, 0x3001)],
        prohibit_end_intervals: vec![CodePointRange::new(0xff0c, 0xff0c)],
        shaping_flags: SHAPING_FLAG_KERN_TABLE | SHAPING_FLAG_GSUB_LIGA,
        coverage_source: COVERAGE_SOURCE_CMAP_PROBE,
    };
    metrics
        .recompute_derived_px()
        .expect("sample_v2 must validate");
    metrics
}

pub fn sample_minimal() -> FaceMetrics {
    let mut metrics = FaceMetrics {
        font_hash: 0,
        face_index: 0,
        metric_algo_version: METRIC_ALGO_VERSION,
        units_per_em: 2048,
        font_size_px: 16.0,
        ascender_units: 0.0,
        descender_units: 0.0,
        line_gap_units: 0.0,
        ascender_px: 0.0,
        descender_px: 0.0,
        line_gap_px: 0.0,
        x_height_units: None,
        x_height_px: None,
        code_points: vec![65],
        advances_units: vec![2048.0],
        kern_pairs_units: Vec::new(),
        coverage_intervals: Vec::new(),
        prohibit_start_intervals: Vec::new(),
        prohibit_end_intervals: Vec::new(),
        shaping_flags: 0,
        coverage_source: 0,
    };
    metrics
        .recompute_derived_px()
        .expect("sample_minimal must validate");
    metrics
}

pub fn sample_bytes() -> Vec<u8> {
    audit_font_metrics::encode_faf1_v2(&sample_v2()).expect("sample_v2 encodes")
}

pub const BASIC_HEX: &str = include_str!("../golden/faf1_v2_basic.hex");
pub const MINIMAL_HEX: &str = include_str!("../golden/faf1_v2_minimal.hex");
pub const V1_BASIC_HEX: &str = include_str!("../golden/faf1_v1_basic.hex");
pub const M140_RICH_HEX: &str = include_str!("../golden/faf1_v2_m140_rich.hex");
pub const M140_MINIMAL_HEX: &str = include_str!("../golden/faf1_v2_m140_minimal.hex");

pub fn m140_rich_bytes() -> Vec<u8> {
    decode_hex(M140_RICH_HEX)
}

pub fn m140_minimal_bytes() -> Vec<u8> {
    decode_hex(M140_MINIMAL_HEX)
}

pub fn basic_golden_bytes() -> Vec<u8> {
    decode_hex(BASIC_HEX)
}

pub fn minimal_golden_bytes() -> Vec<u8> {
    decode_hex(MINIMAL_HEX)
}

pub fn v1_basic_golden_bytes() -> Vec<u8> {
    decode_hex(V1_BASIC_HEX)
}

pub const EXPECTED_V1_VERSION: u32 = FAF1_VERSION_V1;
pub const EXPECTED_V2_VERSION: u32 = FAF1_VERSION_V2;

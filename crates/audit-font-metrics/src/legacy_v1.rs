//! Read-only FAF1 v1 decoder kept for migration tests.
//!
//! v1 stores baked pixel metrics/advances/kern values at `fontSizePx` and has
//! no `metricAlgoVersion`, units, shapingFlags or coverageSource. This adapter
//! validates v1 exactly like the historical JS `decodeFontAsset` / layout
//! `font_asset.rs` decoders and never converts v1 px values into the canonical
//! unit model. Runtime code must consume v2 [`crate::FaceMetrics`].

use crate::error::FontMetricsError;
use crate::model::{
    CodePointRange, FaceMetrics, FAF1_ADVANCE_MODE_CODEPOINT, FAF1_FLAG_HAS_COVERAGE,
    FAF1_FLAG_HAS_KERN, FAF1_FLAG_HAS_XHEIGHT, FAF1_HEADER_BYTES, FAF1_INTERVAL_BYTES,
    FAF1_KERN_RECORD_BYTES, FAF1_KNOWN_FLAGS, FAF1_MAGIC, FAF1_MAX_CODE_POINT, FAF1_VERSION_V1,
};
use crate::wire::{fnv1a32_bytes, is_surrogate, read_f32_bits, read_intervals, read_u32};

const OFF_VERSION: usize = 4;
const OFF_FLAGS: usize = 8;
const OFF_HEADER_BYTES: usize = 12;
const OFF_TOTAL_BYTES: usize = 16;
const OFF_FACE_INDEX: usize = 20;
const OFF_UNITS_PER_EM: usize = 24;
const OFF_FONT_SIZE_PX: usize = 28;
const OFF_ASCENT: usize = 32;
const OFF_DESCENT: usize = 36;
const OFF_LINE_GAP: usize = 40;
const OFF_X_HEIGHT: usize = 44;
const OFF_FONT_HASH: usize = 48;
const OFF_GLYPH_COUNT: usize = 52;
const OFF_ADVANCE_MODE: usize = 56;
const OFF_ADVANCE_COUNT: usize = 60;
const OFF_KERN_COUNT: usize = 64;
const OFF_COVERAGE_COUNT: usize = 68;
const OFF_PROHIBIT_START_COUNT: usize = 72;
const OFF_PROHIBIT_END_COUNT: usize = 76;
const OFF_CODEPOINTS_OFFSET: usize = 80;
const OFF_ADVANCES_OFFSET: usize = 84;
const OFF_KERN_OFFSET: usize = 88;
const OFF_COVERAGE_OFFSET: usize = 92;
const OFF_PROHIBIT_START_OFFSET: usize = 96;
const OFF_PROHIBIT_END_OFFSET: usize = 100;
const OFF_CHECKSUM: usize = 104;
const OFF_RESERVED_START: usize = 108;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LegacyKernEntry {
    pub left: u32,
    pub right: u32,
    pub value: f32,
}

/// Decoded FAF1 v1 FontAsset (baked pixels; migration/parity use only).
#[derive(Clone, Debug, PartialEq)]
pub struct LegacyFontAssetV1 {
    pub version: u32,
    pub flags: u32,
    pub face_index: u32,
    pub units_per_em: u32,
    pub font_size_px: f32,
    pub ascent: f32,
    pub descent: f32,
    pub line_gap: f32,
    pub x_height: Option<f32>,
    pub has_x_height: bool,
    pub font_hash: u32,
    pub glyph_count: u32,
    pub advance_mode: u32,
    pub code_points: Vec<u32>,
    pub advances: Vec<f32>,
    pub kern_pairs: Vec<LegacyKernEntry>,
    pub coverage_intervals: Vec<CodePointRange>,
    pub prohibit_start_intervals: Vec<CodePointRange>,
    pub prohibit_end_intervals: Vec<CodePointRange>,
}

fn normalize_zero(value: f32) -> f32 {
    if value == 0.0 {
        0.0
    } else {
        value
    }
}

fn read_v1_metric(
    bytes: &[u8],
    offset: usize,
    field: &'static str,
) -> Result<f32, FontMetricsError> {
    let value = normalize_zero(read_f32_bits(bytes, offset)?);
    if !value.is_finite() {
        return Err(FontMetricsError::NonFiniteField { field });
    }
    Ok(value)
}

impl LegacyFontAssetV1 {
    pub fn advance_for_code_point(&self, code_point: u32) -> Option<f32> {
        let mut lo = 0usize;
        let mut hi = self.code_points.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let cp = self.code_points[mid];
            if cp == code_point {
                return self.advances.get(mid).copied();
            }
            if cp < code_point {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        None
    }

    pub fn kern_for_pair(&self, left: u32, right: u32) -> f32 {
        let mut lo = 0usize;
        let mut hi = self.kern_pairs.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let entry = self.kern_pairs[mid];
            if entry.left == left && entry.right == right {
                return entry.value;
            }
            if entry.left < left || (entry.left == left && entry.right < right) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        0.0
    }

    pub fn is_covered(&self, code_point: u32) -> bool {
        FaceMetrics::code_point_in_intervals(&self.coverage_intervals, code_point)
    }
}

/// Decode and strictly validate legacy FAF1 v1 bytes (read-only adapter).
pub fn decode_faf1_v1(bytes: &[u8]) -> Result<LegacyFontAssetV1, FontMetricsError> {
    if bytes.len() < FAF1_HEADER_BYTES {
        return Err(FontMetricsError::TooShort {
            len: bytes.len(),
            required: FAF1_HEADER_BYTES,
        });
    }
    if bytes.get(0..4) != Some(&FAF1_MAGIC[..]) {
        return Err(FontMetricsError::BadMagic);
    }
    let version = read_u32(bytes, OFF_VERSION)?;
    if version != FAF1_VERSION_V1 {
        return Err(FontMetricsError::UnsupportedVersion {
            found: version,
            expected: FAF1_VERSION_V1,
        });
    }
    let header_bytes = read_u32(bytes, OFF_HEADER_BYTES)?;
    if header_bytes != FAF1_HEADER_BYTES as u32 {
        return Err(FontMetricsError::UnsupportedHeaderBytes {
            found: header_bytes,
            expected: FAF1_HEADER_BYTES as u32,
        });
    }
    let total_bytes = read_u32(bytes, OFF_TOTAL_BYTES)?;
    if u64::from(total_bytes) != bytes.len() as u64 {
        return Err(FontMetricsError::TotalBytesMismatch {
            declared: total_bytes,
            actual: bytes.len(),
        });
    }
    let stored_checksum = read_u32(bytes, OFF_CHECKSUM)?;
    let computed_checksum = fnv1a32_bytes(&bytes[FAF1_HEADER_BYTES..]);
    if stored_checksum != computed_checksum {
        return Err(FontMetricsError::ChecksumMismatch {
            stored: stored_checksum,
            computed: computed_checksum,
        });
    }

    let flags = read_u32(bytes, OFF_FLAGS)?;
    if flags & !FAF1_KNOWN_FLAGS != 0 {
        return Err(FontMetricsError::UnknownFlags { flags });
    }
    let face_index = read_u32(bytes, OFF_FACE_INDEX)?;
    let units_per_em = read_u32(bytes, OFF_UNITS_PER_EM)?;
    if units_per_em == 0 {
        return Err(FontMetricsError::UnitsPerEmZero);
    }
    let font_size_px = read_v1_metric(bytes, OFF_FONT_SIZE_PX, "fontSizePx")?;
    if font_size_px <= 0.0 {
        return Err(FontMetricsError::InvalidFontSizePx);
    }
    let ascent = read_v1_metric(bytes, OFF_ASCENT, "ascent")?;
    if ascent < 0.0 {
        return Err(FontMetricsError::NegativeField { field: "ascent" });
    }
    let descent = read_v1_metric(bytes, OFF_DESCENT, "descent")?;
    if descent < 0.0 {
        return Err(FontMetricsError::NegativeField { field: "descent" });
    }
    let line_gap = read_v1_metric(bytes, OFF_LINE_GAP, "lineGap")?;
    let has_x_height = flags & FAF1_FLAG_HAS_XHEIGHT != 0;
    let x_height_stored = read_v1_metric(bytes, OFF_X_HEIGHT, "xHeight")?;
    if !has_x_height && x_height_stored != 0.0 {
        return Err(FontMetricsError::XHeightSentinelMismatch);
    }
    if has_x_height && x_height_stored < 0.0 {
        return Err(FontMetricsError::NegativeField { field: "xHeight" });
    }

    let font_hash = read_u32(bytes, OFF_FONT_HASH)?;
    let glyph_count = read_u32(bytes, OFF_GLYPH_COUNT)?;
    let advance_mode = read_u32(bytes, OFF_ADVANCE_MODE)?;
    let advance_count = read_u32(bytes, OFF_ADVANCE_COUNT)?;
    let kern_count = read_u32(bytes, OFF_KERN_COUNT)?;
    let coverage_count = read_u32(bytes, OFF_COVERAGE_COUNT)?;
    let prohibit_start_count = read_u32(bytes, OFF_PROHIBIT_START_COUNT)?;
    let prohibit_end_count = read_u32(bytes, OFF_PROHIBIT_END_COUNT)?;

    if advance_mode != FAF1_ADVANCE_MODE_CODEPOINT {
        return Err(FontMetricsError::UnsupportedAdvanceMode {
            found: advance_mode,
        });
    }
    if glyph_count != advance_count {
        return Err(FontMetricsError::GlyphCountMismatch {
            glyph_count,
            advance_count,
        });
    }
    let has_kern_flag = flags & FAF1_FLAG_HAS_KERN != 0;
    if has_kern_flag != (kern_count > 0) {
        return Err(FontMetricsError::KernFlagMismatch {
            has_kern_flag,
            kern_count,
        });
    }
    let has_coverage_flag = flags & FAF1_FLAG_HAS_COVERAGE != 0;
    if has_coverage_flag != (coverage_count > 0) {
        return Err(FontMetricsError::CoverageFlagMismatch {
            has_coverage_flag,
            coverage_count,
        });
    }

    let codepoints_offset = read_u32(bytes, OFF_CODEPOINTS_OFFSET)?;
    let advances_offset = read_u32(bytes, OFF_ADVANCES_OFFSET)?;
    let kern_offset = read_u32(bytes, OFF_KERN_OFFSET)?;
    let coverage_offset = read_u32(bytes, OFF_COVERAGE_OFFSET)?;
    let prohibit_start_offset = read_u32(bytes, OFF_PROHIBIT_START_OFFSET)?;
    let prohibit_end_offset = read_u32(bytes, OFF_PROHIBIT_END_OFFSET)?;

    let n = u64::from(advance_count);
    let k = u64::from(kern_count);
    let cov = u64::from(coverage_count);
    let ps = u64::from(prohibit_start_count);
    let pe = u64::from(prohibit_end_count);
    let expected_codepoints = FAF1_HEADER_BYTES as u64;
    let expected_advances = expected_codepoints + 4 * n;
    let expected_kern = expected_advances + 4 * n;
    let expected_coverage = expected_kern + FAF1_KERN_RECORD_BYTES as u64 * k;
    let expected_prohibit_start = expected_coverage + FAF1_INTERVAL_BYTES as u64 * cov;
    let expected_prohibit_end = expected_prohibit_start + FAF1_INTERVAL_BYTES as u64 * ps;
    let expected_total = expected_prohibit_end + FAF1_INTERVAL_BYTES as u64 * pe;
    if u64::from(codepoints_offset) != expected_codepoints
        || u64::from(advances_offset) != expected_advances
        || u64::from(kern_offset) != expected_kern
        || u64::from(coverage_offset) != expected_coverage
        || u64::from(prohibit_start_offset) != expected_prohibit_start
        || u64::from(prohibit_end_offset) != expected_prohibit_end
        || u64::from(total_bytes) != expected_total
    {
        return Err(FontMetricsError::LayoutMismatch);
    }

    let mut code_points = Vec::with_capacity(advance_count as usize);
    let mut previous_code_point: Option<u32> = None;
    let codepoints_start = codepoints_offset as usize;
    for index in 0..advance_count as usize {
        let code_point = read_u32(bytes, codepoints_start + index * 4)?;
        if code_point > FAF1_MAX_CODE_POINT {
            return Err(FontMetricsError::CodePointOutOfRange {
                index,
                value: code_point,
            });
        }
        if is_surrogate(code_point) {
            return Err(FontMetricsError::SurrogateCodePoint {
                index,
                value: code_point,
            });
        }
        if let Some(previous) = previous_code_point {
            if code_point <= previous {
                return Err(FontMetricsError::CodePointsNotAscending {
                    index,
                    value: code_point,
                    previous,
                });
            }
        }
        code_points.push(code_point);
        previous_code_point = Some(code_point);
    }

    let mut advances = Vec::with_capacity(advance_count as usize);
    let advances_start = advances_offset as usize;
    for index in 0..advance_count as usize {
        let advance = normalize_zero(read_f32_bits(bytes, advances_start + index * 4)?);
        if !advance.is_finite() {
            return Err(FontMetricsError::NonFiniteAdvance { index });
        }
        if advance < 0.0 {
            return Err(FontMetricsError::NegativeAdvance { index });
        }
        advances.push(advance);
    }

    let mut kern_pairs = Vec::with_capacity(kern_count as usize);
    let kern_start = kern_offset as usize;
    let mut previous_kern: Option<(u32, u32)> = None;
    for index in 0..kern_count as usize {
        let offset = kern_start + index * FAF1_KERN_RECORD_BYTES;
        let left = read_u32(bytes, offset)?;
        let right = read_u32(bytes, offset + 4)?;
        let value = normalize_zero(read_f32_bits(bytes, offset + 8)?);
        let reserved = read_u32(bytes, offset + 12)?;
        if !value.is_finite() {
            return Err(FontMetricsError::NonFiniteKernValue { index });
        }
        if reserved != 0 {
            return Err(FontMetricsError::KernReservedNonZero {
                index,
                value: reserved,
            });
        }
        if left > FAF1_MAX_CODE_POINT || right > FAF1_MAX_CODE_POINT {
            return Err(FontMetricsError::KernCodePointOutOfRange { index, left, right });
        }
        if value == 0.0 {
            return Err(FontMetricsError::KernValueZero { index });
        }
        if let Some((prev_left, prev_right)) = previous_kern {
            if left < prev_left || (left == prev_left && right <= prev_right) {
                return Err(FontMetricsError::KernNotSorted { index, left, right });
            }
        }
        kern_pairs.push(LegacyKernEntry { left, right, value });
        previous_kern = Some((left, right));
    }

    let coverage_intervals = read_intervals(
        bytes,
        "coverageIntervals",
        coverage_offset as usize,
        coverage_count,
        false,
    )?;
    let prohibit_start_intervals = read_intervals(
        bytes,
        "prohibitStartIntervals",
        prohibit_start_offset as usize,
        prohibit_start_count,
        false,
    )?;
    let prohibit_end_intervals = read_intervals(
        bytes,
        "prohibitEndIntervals",
        prohibit_end_offset as usize,
        prohibit_end_count,
        false,
    )?;

    let mut reserved_offset = OFF_RESERVED_START;
    while reserved_offset < FAF1_HEADER_BYTES {
        let value = read_u32(bytes, reserved_offset)?;
        if value != 0 {
            return Err(FontMetricsError::ReservedHeaderNonZero {
                offset: reserved_offset,
                value,
            });
        }
        reserved_offset += 4;
    }

    Ok(LegacyFontAssetV1 {
        version,
        flags,
        face_index,
        units_per_em,
        font_size_px,
        ascent,
        descent,
        line_gap,
        x_height: has_x_height.then_some(x_height_stored),
        has_x_height,
        font_hash,
        glyph_count,
        advance_mode,
        code_points,
        advances,
        kern_pairs,
        coverage_intervals,
        prohibit_start_intervals,
        prohibit_end_intervals,
    })
}

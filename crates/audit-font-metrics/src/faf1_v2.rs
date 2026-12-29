//! FAF1 v2 binary codec (canonical font metrics authority wire format).
//!
//! 128-byte little-endian header:
//! - 0 magic `"FAF1"`, 4 version `2`, 8 flags (HAS_XHEIGHT=1, HAS_KERN=2,
//!   HAS_COVERAGE=4; other bits rejected), 12 headerBytes `128`, 16 totalBytes
//! - 20 faceIndex, 24 unitsPerEm, 28 fontSizePx (bake size), 32 ascenderUnits,
//!   36 descenderUnits, 40 lineGapUnits, 44 xHeightUnits raw bits
//!   (`0xFFFFFFFF` sentinel when HAS_XHEIGHT is clear)
//! - 48 fontHash, 52 glyphCount, 56 advanceMode `1`, 60 advanceCount,
//!   64 kernCount, 68 coverageIntervalCount, 72 prohibitStartIntervalCount,
//!   76 prohibitEndIntervalCount
//! - 80 codePointsOffset, 84 advancesOffset, 88 kernOffset, 92 coverageOffset,
//!   96 prohibitStartOffset, 100 prohibitEndOffset, 104 checksum
//! - 108 metricAlgoVersion (>= 1), 112 shapingFlags (mask 0xF), 116
//!   coverageSource (0 NONE iff coverageCount == 0, else 1..=3), 120..128
//!   reserved zero
//!
//! Checksum is FNV-1a32 over the whole buffer `[0, totalBytes)` with the
//! checksum field bytes `[104, 108)` fed as zero.
//!
//! Sections are contiguous from offset 128 in canonical order: codePoints
//! u32 strictly ascending non-surrogate; advancesUnits f32 finite >= 0
//! (canonical `+0.0`); 16-byte kern records `{left, right, valueUnits,
//! reserved}` sorted strictly by `(left, right)`; coverage / prohibitStart /
//! prohibitEnd 8-byte inclusive intervals sorted non-overlapping.

use crate::error::FontMetricsError;
use crate::model::{
    is_negative_zero, units_to_px, CodePointRange, FaceMetrics, KernPairUnits, MetricsIdentity,
    COVERAGE_SOURCE_ADVANCE_TABLE, COVERAGE_SOURCE_NONE, FAF1_ADVANCE_MODE_CODEPOINT,
    FAF1_FLAG_HAS_COVERAGE, FAF1_FLAG_HAS_KERN, FAF1_FLAG_HAS_XHEIGHT, FAF1_HEADER_BYTES,
    FAF1_INTERVAL_BYTES, FAF1_KERN_RECORD_BYTES, FAF1_KNOWN_FLAGS, FAF1_MAGIC, FAF1_MAX_CODE_POINT,
    FAF1_SURROGATE_END, FAF1_SURROGATE_START, FAF1_VERSION_V2, FAF1_XHEIGHT_SENTINEL_BITS,
    SHAPING_FLAGS_KNOWN,
};
use crate::wire::{
    fnv1a32_with_zeroed_range, is_surrogate, put_f32, put_u32, read_f32_bits, read_intervals,
    read_u32,
};

const OFF_VERSION: usize = 4;
const OFF_FLAGS: usize = 8;
const OFF_HEADER_BYTES: usize = 12;
const OFF_TOTAL_BYTES: usize = 16;
const OFF_FACE_INDEX: usize = 20;
const OFF_UNITS_PER_EM: usize = 24;
const OFF_FONT_SIZE_PX: usize = 28;
const OFF_ASCENDER_UNITS: usize = 32;
const OFF_DESCENDER_UNITS: usize = 36;
const OFF_LINE_GAP_UNITS: usize = 40;
const OFF_X_HEIGHT_UNITS: usize = 44;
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
const OFF_METRIC_ALGO_VERSION: usize = 108;
const OFF_SHAPING_FLAGS: usize = 112;
const OFF_COVERAGE_SOURCE: usize = 116;
const OFF_RESERVED_START: usize = 120;

struct CanonicalLayout {
    code_points_offset: u64,
    advances_offset: u64,
    kern_offset: u64,
    coverage_offset: u64,
    prohibit_start_offset: u64,
    prohibit_end_offset: u64,
    total_bytes: u64,
}

fn canonical_layout(
    advance_count: u64,
    kern_count: u64,
    coverage_count: u64,
    prohibit_start_count: u64,
    prohibit_end_count: u64,
) -> Result<CanonicalLayout, FontMetricsError> {
    let code_points_offset = FAF1_HEADER_BYTES as u64;
    let advances_offset = code_points_offset
        .checked_add(
            advance_count
                .checked_mul(4)
                .ok_or(FontMetricsError::SizeOverflow)?,
        )
        .ok_or(FontMetricsError::SizeOverflow)?;
    let kern_offset = advances_offset
        .checked_add(
            advance_count
                .checked_mul(4)
                .ok_or(FontMetricsError::SizeOverflow)?,
        )
        .ok_or(FontMetricsError::SizeOverflow)?;
    let coverage_offset = kern_offset
        .checked_add(
            kern_count
                .checked_mul(FAF1_KERN_RECORD_BYTES as u64)
                .ok_or(FontMetricsError::SizeOverflow)?,
        )
        .ok_or(FontMetricsError::SizeOverflow)?;
    let prohibit_start_offset = coverage_offset
        .checked_add(
            coverage_count
                .checked_mul(FAF1_INTERVAL_BYTES as u64)
                .ok_or(FontMetricsError::SizeOverflow)?,
        )
        .ok_or(FontMetricsError::SizeOverflow)?;
    let prohibit_end_offset = prohibit_start_offset
        .checked_add(
            prohibit_start_count
                .checked_mul(FAF1_INTERVAL_BYTES as u64)
                .ok_or(FontMetricsError::SizeOverflow)?,
        )
        .ok_or(FontMetricsError::SizeOverflow)?;
    let total_bytes = prohibit_end_offset
        .checked_add(
            prohibit_end_count
                .checked_mul(FAF1_INTERVAL_BYTES as u64)
                .ok_or(FontMetricsError::SizeOverflow)?,
        )
        .ok_or(FontMetricsError::SizeOverflow)?;
    Ok(CanonicalLayout {
        code_points_offset,
        advances_offset,
        kern_offset,
        coverage_offset,
        prohibit_start_offset,
        prohibit_end_offset,
        total_bytes,
    })
}

fn as_usize_offset(value: u64) -> Result<usize, FontMetricsError> {
    usize::try_from(value).map_err(|_| FontMetricsError::SizeOverflow)
}

fn read_canonical_units(
    bytes: &[u8],
    offset: usize,
    field: &'static str,
) -> Result<f32, FontMetricsError> {
    let bits = read_u32(bytes, offset)?;
    if bits == 0x8000_0000 {
        return Err(FontMetricsError::NegativeZeroField { field });
    }
    let value = f32::from_bits(bits);
    if !value.is_finite() {
        return Err(FontMetricsError::NonFiniteField { field });
    }
    Ok(value)
}

fn derived_px(
    field: &'static str,
    units: f32,
    font_size_px: f32,
    units_per_em: u32,
) -> Result<f32, FontMetricsError> {
    let px = units_to_px(units, font_size_px, units_per_em);
    if !px.is_finite() {
        return Err(FontMetricsError::DerivedPxNonFinite { field });
    }
    Ok(px)
}

fn write_intervals(out: &mut [u8], intervals: &[CodePointRange], offset: usize) {
    for (index, range) in intervals.iter().enumerate() {
        put_u32(out, offset + index * FAF1_INTERVAL_BYTES, range.start);
        put_u32(out, offset + index * FAF1_INTERVAL_BYTES + 4, range.end);
    }
}

/// Encode canonical metrics as FAF1 v2 bytes. The model must already be in
/// canonical sorted/non-overlapping form (`FaceMetrics::validate`).
pub fn encode_faf1_v2(metrics: &FaceMetrics) -> Result<Vec<u8>, FontMetricsError> {
    metrics.validate()?;
    let advance_count =
        u32::try_from(metrics.code_points.len()).map_err(|_| FontMetricsError::SizeOverflow)?;
    let kern_count = u32::try_from(metrics.kern_pairs_units.len())
        .map_err(|_| FontMetricsError::SizeOverflow)?;
    let coverage_count = u32::try_from(metrics.coverage_intervals.len())
        .map_err(|_| FontMetricsError::SizeOverflow)?;
    let prohibit_start_count = u32::try_from(metrics.prohibit_start_intervals.len())
        .map_err(|_| FontMetricsError::SizeOverflow)?;
    let prohibit_end_count = u32::try_from(metrics.prohibit_end_intervals.len())
        .map_err(|_| FontMetricsError::SizeOverflow)?;

    let layout = canonical_layout(
        u64::from(advance_count),
        u64::from(kern_count),
        u64::from(coverage_count),
        u64::from(prohibit_start_count),
        u64::from(prohibit_end_count),
    )?;
    if layout.total_bytes > u32::MAX as u64 {
        return Err(FontMetricsError::SizeOverflow);
    }
    let total_bytes = layout.total_bytes as u32;
    let mut out = vec![0u8; layout.total_bytes as usize];

    out[0..4].copy_from_slice(&FAF1_MAGIC);
    put_u32(&mut out, OFF_VERSION, FAF1_VERSION_V2);
    put_u32(&mut out, OFF_FLAGS, metrics.flags());
    put_u32(&mut out, OFF_HEADER_BYTES, FAF1_HEADER_BYTES as u32);
    put_u32(&mut out, OFF_TOTAL_BYTES, total_bytes);
    put_u32(&mut out, OFF_FACE_INDEX, metrics.face_index);
    put_u32(&mut out, OFF_UNITS_PER_EM, metrics.units_per_em);
    put_f32(&mut out, OFF_FONT_SIZE_PX, metrics.font_size_px);
    put_f32(&mut out, OFF_ASCENDER_UNITS, metrics.ascender_units);
    put_f32(&mut out, OFF_DESCENDER_UNITS, metrics.descender_units);
    put_f32(&mut out, OFF_LINE_GAP_UNITS, metrics.line_gap_units);
    match metrics.x_height_units {
        Some(units) => put_f32(&mut out, OFF_X_HEIGHT_UNITS, units),
        None => put_u32(&mut out, OFF_X_HEIGHT_UNITS, FAF1_XHEIGHT_SENTINEL_BITS),
    }
    put_u32(&mut out, OFF_FONT_HASH, metrics.font_hash);
    put_u32(&mut out, OFF_GLYPH_COUNT, advance_count);
    put_u32(&mut out, OFF_ADVANCE_MODE, FAF1_ADVANCE_MODE_CODEPOINT);
    put_u32(&mut out, OFF_ADVANCE_COUNT, advance_count);
    put_u32(&mut out, OFF_KERN_COUNT, kern_count);
    put_u32(&mut out, OFF_COVERAGE_COUNT, coverage_count);
    put_u32(&mut out, OFF_PROHIBIT_START_COUNT, prohibit_start_count);
    put_u32(&mut out, OFF_PROHIBIT_END_COUNT, prohibit_end_count);
    put_u32(
        &mut out,
        OFF_CODEPOINTS_OFFSET,
        layout.code_points_offset as u32,
    );
    put_u32(&mut out, OFF_ADVANCES_OFFSET, layout.advances_offset as u32);
    put_u32(&mut out, OFF_KERN_OFFSET, layout.kern_offset as u32);
    put_u32(&mut out, OFF_COVERAGE_OFFSET, layout.coverage_offset as u32);
    put_u32(
        &mut out,
        OFF_PROHIBIT_START_OFFSET,
        layout.prohibit_start_offset as u32,
    );
    put_u32(
        &mut out,
        OFF_PROHIBIT_END_OFFSET,
        layout.prohibit_end_offset as u32,
    );
    put_u32(
        &mut out,
        OFF_METRIC_ALGO_VERSION,
        metrics.metric_algo_version,
    );
    put_u32(&mut out, OFF_SHAPING_FLAGS, metrics.shaping_flags);
    put_u32(&mut out, OFF_COVERAGE_SOURCE, metrics.coverage_source);

    let code_points_offset = as_usize_offset(layout.code_points_offset)?;
    let advances_offset = as_usize_offset(layout.advances_offset)?;
    let kern_offset = as_usize_offset(layout.kern_offset)?;
    let coverage_offset = as_usize_offset(layout.coverage_offset)?;
    let prohibit_start_offset = as_usize_offset(layout.prohibit_start_offset)?;
    let prohibit_end_offset = as_usize_offset(layout.prohibit_end_offset)?;

    for (index, &code_point) in metrics.code_points.iter().enumerate() {
        put_u32(&mut out, code_points_offset + index * 4, code_point);
    }
    for (index, &units) in metrics.advances_units.iter().enumerate() {
        put_f32(&mut out, advances_offset + index * 4, units);
    }
    for (index, pair) in metrics.kern_pairs_units.iter().enumerate() {
        let offset = kern_offset + index * FAF1_KERN_RECORD_BYTES;
        put_u32(&mut out, offset, pair.left);
        put_u32(&mut out, offset + 4, pair.right);
        put_f32(&mut out, offset + 8, pair.value_units);
        put_u32(&mut out, offset + 12, 0);
    }
    write_intervals(&mut out, &metrics.coverage_intervals, coverage_offset);
    write_intervals(
        &mut out,
        &metrics.prohibit_start_intervals,
        prohibit_start_offset,
    );
    write_intervals(
        &mut out,
        &metrics.prohibit_end_intervals,
        prohibit_end_offset,
    );

    let checksum = fnv1a32_with_zeroed_range(&out, OFF_CHECKSUM, 4);
    put_u32(&mut out, OFF_CHECKSUM, checksum);
    Ok(out)
}

/// Decode and strictly validate FAF1 v2 bytes.
pub fn decode_faf1_v2(bytes: &[u8]) -> Result<FaceMetrics, FontMetricsError> {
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
    if version != FAF1_VERSION_V2 {
        return Err(FontMetricsError::UnsupportedVersion {
            found: version,
            expected: FAF1_VERSION_V2,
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
    let computed_checksum = fnv1a32_with_zeroed_range(bytes, OFF_CHECKSUM, 4);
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
    let font_size_px = read_f32_bits(bytes, OFF_FONT_SIZE_PX)?;
    if !font_size_px.is_finite() {
        return Err(FontMetricsError::NonFiniteField {
            field: "fontSizePx",
        });
    }
    if font_size_px <= 0.0 {
        return Err(FontMetricsError::InvalidFontSizePx);
    }

    let ascender_units = read_canonical_units(bytes, OFF_ASCENDER_UNITS, "ascenderUnits")?;
    if ascender_units < 0.0 {
        return Err(FontMetricsError::NegativeField {
            field: "ascenderUnits",
        });
    }
    let descender_units = read_canonical_units(bytes, OFF_DESCENDER_UNITS, "descenderUnits")?;
    if descender_units < 0.0 {
        return Err(FontMetricsError::NegativeField {
            field: "descenderUnits",
        });
    }
    let line_gap_units = read_canonical_units(bytes, OFF_LINE_GAP_UNITS, "lineGapUnits")?;

    let has_x_height = flags & FAF1_FLAG_HAS_XHEIGHT != 0;
    let x_height_bits = read_u32(bytes, OFF_X_HEIGHT_UNITS)?;
    let x_height_units = if has_x_height {
        if x_height_bits == FAF1_XHEIGHT_SENTINEL_BITS {
            return Err(FontMetricsError::XHeightSentinelMismatch);
        }
        if x_height_bits == 0x8000_0000 {
            return Err(FontMetricsError::NegativeZeroField {
                field: "xHeightUnits",
            });
        }
        let value = f32::from_bits(x_height_bits);
        if !value.is_finite() {
            return Err(FontMetricsError::NonFiniteField {
                field: "xHeightUnits",
            });
        }
        if value < 0.0 {
            return Err(FontMetricsError::NegativeField {
                field: "xHeightUnits",
            });
        }
        Some(value)
    } else {
        if x_height_bits != FAF1_XHEIGHT_SENTINEL_BITS {
            return Err(FontMetricsError::XHeightSentinelMismatch);
        }
        None
    };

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

    let metric_algo_version = read_u32(bytes, OFF_METRIC_ALGO_VERSION)?;
    if metric_algo_version == 0 {
        return Err(FontMetricsError::MetricAlgoVersionZero);
    }
    let shaping_flags = read_u32(bytes, OFF_SHAPING_FLAGS)?;
    if shaping_flags & !SHAPING_FLAGS_KNOWN != 0 {
        return Err(FontMetricsError::UnknownShapingFlags {
            flags: shaping_flags,
        });
    }
    let coverage_source = read_u32(bytes, OFF_COVERAGE_SOURCE)?;
    if coverage_source > COVERAGE_SOURCE_ADVANCE_TABLE {
        return Err(FontMetricsError::UnsupportedCoverageSource {
            found: coverage_source,
        });
    }
    if (coverage_source == COVERAGE_SOURCE_NONE) != (coverage_count == 0) {
        return Err(FontMetricsError::CoverageSourceMismatch {
            coverage_source,
            coverage_count,
        });
    }

    let codepoints_offset = read_u32(bytes, OFF_CODEPOINTS_OFFSET)?;
    let advances_offset = read_u32(bytes, OFF_ADVANCES_OFFSET)?;
    let kern_offset = read_u32(bytes, OFF_KERN_OFFSET)?;
    let coverage_offset = read_u32(bytes, OFF_COVERAGE_OFFSET)?;
    let prohibit_start_offset = read_u32(bytes, OFF_PROHIBIT_START_OFFSET)?;
    let prohibit_end_offset = read_u32(bytes, OFF_PROHIBIT_END_OFFSET)?;

    let layout = canonical_layout(
        u64::from(advance_count),
        u64::from(kern_count),
        u64::from(coverage_count),
        u64::from(prohibit_start_count),
        u64::from(prohibit_end_count),
    )?;
    if layout.total_bytes != u64::from(total_bytes)
        || layout.code_points_offset != u64::from(codepoints_offset)
        || layout.advances_offset != u64::from(advances_offset)
        || layout.kern_offset != u64::from(kern_offset)
        || layout.coverage_offset != u64::from(coverage_offset)
        || layout.prohibit_start_offset != u64::from(prohibit_start_offset)
        || layout.prohibit_end_offset != u64::from(prohibit_end_offset)
    {
        return Err(FontMetricsError::LayoutMismatch);
    }

    let code_points_start = as_usize_offset(layout.code_points_offset)?;
    let advances_start = as_usize_offset(layout.advances_offset)?;
    let kern_start = as_usize_offset(layout.kern_offset)?;
    let coverage_start = as_usize_offset(layout.coverage_offset)?;
    let prohibit_start_start = as_usize_offset(layout.prohibit_start_offset)?;
    let prohibit_end_start = as_usize_offset(layout.prohibit_end_offset)?;

    let mut code_points = Vec::with_capacity(advance_count as usize);
    let mut previous_code_point: Option<u32> = None;
    for index in 0..advance_count as usize {
        let code_point = read_u32(bytes, code_points_start + index * 4)?;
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

    let mut advances_units = Vec::with_capacity(advance_count as usize);
    for index in 0..advance_count as usize {
        let units = read_f32_bits(bytes, advances_start + index * 4)?;
        if !units.is_finite() {
            return Err(FontMetricsError::NonFiniteAdvanceUnits { index });
        }
        if is_negative_zero(units) {
            return Err(FontMetricsError::NegativeZeroAdvanceUnits { index });
        }
        if units < 0.0 {
            return Err(FontMetricsError::NegativeAdvanceUnits { index });
        }
        if !units_to_px(units, font_size_px, units_per_em).is_finite() {
            return Err(FontMetricsError::DerivedPxNonFinite {
                field: "advancesUnits",
            });
        }
        advances_units.push(units);
    }

    let mut kern_pairs_units = Vec::with_capacity(kern_count as usize);
    let mut previous_kern: Option<(u32, u32)> = None;
    for index in 0..kern_count as usize {
        let offset = kern_start + index * FAF1_KERN_RECORD_BYTES;
        let left = read_u32(bytes, offset)?;
        let right = read_u32(bytes, offset + 4)?;
        let value_units = read_f32_bits(bytes, offset + 8)?;
        let reserved = read_u32(bytes, offset + 12)?;
        if !value_units.is_finite() {
            return Err(FontMetricsError::NonFiniteKernValueUnits { index });
        }
        if value_units == 0.0 {
            return Err(FontMetricsError::KernValueUnitsZero { index });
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
        if (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&left)
            || (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&right)
        {
            return Err(FontMetricsError::KernSurrogateCodePoint { index, left, right });
        }
        if let Some((prev_left, prev_right)) = previous_kern {
            if left < prev_left || (left == prev_left && right <= prev_right) {
                return Err(FontMetricsError::KernNotSorted { index, left, right });
            }
        }
        if !units_to_px(value_units, font_size_px, units_per_em).is_finite() {
            return Err(FontMetricsError::DerivedPxNonFinite {
                field: "kernPairsUnits",
            });
        }
        kern_pairs_units.push(KernPairUnits::new(left, right, value_units));
        previous_kern = Some((left, right));
    }

    let coverage_intervals = read_intervals(
        bytes,
        "coverageIntervals",
        coverage_start,
        coverage_count,
        true,
    )?;
    let prohibit_start_intervals = read_intervals(
        bytes,
        "prohibitStartIntervals",
        prohibit_start_start,
        prohibit_start_count,
        true,
    )?;
    let prohibit_end_intervals = read_intervals(
        bytes,
        "prohibitEndIntervals",
        prohibit_end_start,
        prohibit_end_count,
        true,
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

    let ascender_px = derived_px("ascenderPx", ascender_units, font_size_px, units_per_em)?;
    let descender_px = derived_px("descenderPx", descender_units, font_size_px, units_per_em)?;
    let line_gap_px = derived_px("lineGapPx", line_gap_units, font_size_px, units_per_em)?;
    let x_height_px = match x_height_units {
        Some(units) => Some(derived_px("xHeightPx", units, font_size_px, units_per_em)?),
        None => None,
    };

    let metrics = FaceMetrics {
        font_hash,
        face_index,
        metric_algo_version,
        units_per_em,
        font_size_px,
        ascender_units,
        descender_units,
        line_gap_units,
        ascender_px,
        descender_px,
        line_gap_px,
        x_height_units,
        x_height_px,
        code_points,
        advances_units,
        kern_pairs_units,
        coverage_intervals,
        prohibit_start_intervals,
        prohibit_end_intervals,
        shaping_flags,
        coverage_source,
    };
    metrics.validate()?;
    Ok(metrics)
}

/// Decode FAF1 v2 and reject the asset unless `(fontHash, faceIndex,
/// metricAlgoVersion)` matches the expected cache-key identity.
pub fn decode_faf1_v2_with_identity(
    bytes: &[u8],
    expected: &MetricsIdentity,
) -> Result<FaceMetrics, FontMetricsError> {
    let metrics = decode_faf1_v2(bytes)?;
    if metrics.font_hash != expected.font_hash {
        return Err(FontMetricsError::IdentityMismatch {
            field: "fontHash",
            expected: expected.font_hash,
            found: metrics.font_hash,
        });
    }
    if metrics.face_index != expected.face_index {
        return Err(FontMetricsError::IdentityMismatch {
            field: "faceIndex",
            expected: expected.face_index,
            found: metrics.face_index,
        });
    }
    if metrics.metric_algo_version != expected.metric_algo_version {
        return Err(FontMetricsError::IdentityMismatch {
            field: "metricAlgoVersion",
            expected: expected.metric_algo_version,
            found: metrics.metric_algo_version,
        });
    }
    Ok(metrics)
}

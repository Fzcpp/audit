//! Canonical font metrics model and the single fixed f32 unit-to-px conversion.
//!
//! All consumers (font shaping, layout text measurement, FAF1 v2 encode/decode)
//! must derive pixel values through [`units_to_px`] in the pinned operation
//! order `(units * font_size_px) / units_per_em`; computing `units *
//! (font_size_px / units_per_em)` instead is a different f32 rounding and is
//! forbidden.

use crate::error::FontMetricsError;

pub const FAF1_MAGIC: [u8; 4] = *b"FAF1";
pub const FAF1_VERSION_V1: u32 = 1;
pub const FAF1_VERSION_V2: u32 = 2;
pub const FAF1_HEADER_BYTES: usize = 128;
pub const FAF1_FLAG_HAS_XHEIGHT: u32 = 1 << 0;
pub const FAF1_FLAG_HAS_KERN: u32 = 1 << 1;
pub const FAF1_FLAG_HAS_COVERAGE: u32 = 1 << 2;
pub const FAF1_KNOWN_FLAGS: u32 =
    FAF1_FLAG_HAS_XHEIGHT | FAF1_FLAG_HAS_KERN | FAF1_FLAG_HAS_COVERAGE;
pub const FAF1_ADVANCE_MODE_CODEPOINT: u32 = 1;
pub const FAF1_KERN_RECORD_BYTES: usize = 16;
pub const FAF1_INTERVAL_BYTES: usize = 8;
pub const FAF1_MAX_CODE_POINT: u32 = 0x10FFFF;
pub const FAF1_SURROGATE_START: u32 = 0xD800;
pub const FAF1_SURROGATE_END: u32 = 0xDFFF;
/// Raw `xHeightUnits` header bits marking a missing xHeight measurement.
pub const FAF1_XHEIGHT_SENTINEL_BITS: u32 = 0xFFFF_FFFF;

/// Version of the canonical metrics computation (`f32(units) * f32(size) / f32(upem)`).
pub const METRIC_ALGO_VERSION: u32 = 1;

pub const SHAPING_FLAG_GPOS_KERN: u32 = 1 << 0;
pub const SHAPING_FLAG_KERN_TABLE: u32 = 1 << 1;
pub const SHAPING_FLAG_GSUB_LIGA: u32 = 1 << 2;
pub const SHAPING_FLAG_GSUB_CONTEXTUAL: u32 = 1 << 3;
pub const SHAPING_FLAGS_KNOWN: u32 = 0xF;

pub const COVERAGE_SOURCE_NONE: u32 = 0;
pub const COVERAGE_SOURCE_CMAP_PROBE: u32 = 1;
pub const COVERAGE_SOURCE_EXPLICIT: u32 = 2;
pub const COVERAGE_SOURCE_ADVANCE_TABLE: u32 = 3;

/// Pinned f32 pixel conversion: multiply first, then divide.
///
/// `px = f32(f32(units) * f32(font_size_px)) / f32(units_per_em)`.
/// Output zero is normalized to `+0.0`.
#[inline]
pub fn units_to_px(units: f32, font_size_px: f32, units_per_em: u32) -> f32 {
    let scaled = units * font_size_px;
    let px = scaled / (units_per_em as f32);
    if px == 0.0 {
        0.0
    } else {
        px
    }
}

/// Pixel advance for `advance_units` at `font_size_px` (same order as [`units_to_px`]).
#[inline]
pub fn advance_px(advance_units: f32, font_size_px: f32, units_per_em: u32) -> f32 {
    units_to_px(advance_units, font_size_px, units_per_em)
}

/// Pixel kerning adjustment for `kern_units` at `font_size_px`.
#[inline]
pub fn kern_px(kern_units: f32, font_size_px: f32, units_per_em: u32) -> f32 {
    units_to_px(kern_units, font_size_px, units_per_em)
}

/// Pixel face metric (`ascender`/`descender`/`lineGap`/`xHeight`) for font units.
#[inline]
pub fn metric_px(metric_units: f32, font_size_px: f32, units_per_em: u32) -> f32 {
    units_to_px(metric_units, font_size_px, units_per_em)
}

pub(crate) fn is_negative_zero(value: f32) -> bool {
    value == 0.0 && value.is_sign_negative()
}

/// Font identity used to bind metrics caches: `(fontHash, faceIndex, metricAlgoVersion)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct MetricsIdentity {
    pub font_hash: u32,
    pub face_index: u32,
    pub metric_algo_version: u32,
}

impl MetricsIdentity {
    pub const fn new(font_hash: u32, face_index: u32, metric_algo_version: u32) -> Self {
        Self {
            font_hash,
            face_index,
            metric_algo_version,
        }
    }
}

/// One kerning pair stored in font units (`value_units` may be negative).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct KernPairUnits {
    pub left: u32,
    pub right: u32,
    pub value_units: f32,
}

impl KernPairUnits {
    pub const fn new(left: u32, right: u32, value_units: f32) -> Self {
        Self {
            left,
            right,
            value_units,
        }
    }
}

/// Inclusive code point interval `[start, end]`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CodePointRange {
    pub start: u32,
    pub end: u32,
}

impl CodePointRange {
    pub const fn new(start: u32, end: u32) -> Self {
        Self { start, end }
    }
}

/// Canonical font metrics for one frozen face at its bake size.
///
/// Units are the wire truth; `*_px` fields are the deterministic conversion at
/// `font_size_px` and must match [`units_to_px`] bit-for-bit.
#[derive(Clone, Debug, PartialEq)]
pub struct FaceMetrics {
    pub font_hash: u32,
    pub face_index: u32,
    pub metric_algo_version: u32,
    pub units_per_em: u32,
    pub font_size_px: f32,
    pub ascender_units: f32,
    pub descender_units: f32,
    pub line_gap_units: f32,
    pub ascender_px: f32,
    pub descender_px: f32,
    pub line_gap_px: f32,
    pub x_height_units: Option<f32>,
    pub x_height_px: Option<f32>,
    pub code_points: Vec<u32>,
    pub advances_units: Vec<f32>,
    pub kern_pairs_units: Vec<KernPairUnits>,
    pub coverage_intervals: Vec<CodePointRange>,
    pub prohibit_start_intervals: Vec<CodePointRange>,
    pub prohibit_end_intervals: Vec<CodePointRange>,
    pub shaping_flags: u32,
    pub coverage_source: u32,
}

fn check_units_field(field: &'static str, value: f32) -> Result<(), FontMetricsError> {
    if !value.is_finite() {
        return Err(FontMetricsError::NonFiniteField { field });
    }
    if is_negative_zero(value) {
        return Err(FontMetricsError::NegativeZeroField { field });
    }
    Ok(())
}

fn check_non_negative_units_field(field: &'static str, value: f32) -> Result<(), FontMetricsError> {
    check_units_field(field, value)?;
    if value < 0.0 {
        return Err(FontMetricsError::NegativeField { field });
    }
    Ok(())
}

fn check_derived_px(
    field: &'static str,
    stored: f32,
    computed: f32,
) -> Result<(), FontMetricsError> {
    if !computed.is_finite() {
        return Err(FontMetricsError::DerivedPxNonFinite { field });
    }
    if !stored.is_finite() || stored.to_bits() != computed.to_bits() {
        return Err(FontMetricsError::DerivedPxMismatch { field });
    }
    Ok(())
}

fn canonicalize_units_field(
    field: &'static str,
    value: &mut f32,
    require_non_negative: bool,
) -> Result<(), FontMetricsError> {
    if !value.is_finite() {
        return Err(FontMetricsError::NonFiniteField { field });
    }
    if *value == 0.0 {
        *value = 0.0;
    }
    if require_non_negative && *value < 0.0 {
        return Err(FontMetricsError::NegativeField { field });
    }
    Ok(())
}

fn canonicalize_intervals(
    section: &'static str,
    intervals: &mut Vec<CodePointRange>,
) -> Result<(), FontMetricsError> {
    for (index, range) in intervals.iter().enumerate() {
        if range.start > FAF1_MAX_CODE_POINT || range.end > FAF1_MAX_CODE_POINT {
            return Err(FontMetricsError::IntervalOutOfRange {
                section,
                index,
                start: range.start,
                end: range.end,
            });
        }
        if range.end < range.start {
            return Err(FontMetricsError::IntervalInverted {
                section,
                index,
                start: range.start,
                end: range.end,
            });
        }
        if range.start <= FAF1_SURROGATE_END && range.end >= FAF1_SURROGATE_START {
            return Err(FontMetricsError::IntervalIntersectsSurrogate {
                section,
                index,
                start: range.start,
                end: range.end,
            });
        }
    }
    intervals.sort_by(|a, b| a.start.cmp(&b.start).then(a.end.cmp(&b.end)));
    let mut merged: Vec<CodePointRange> = Vec::with_capacity(intervals.len());
    for range in intervals.drain(..) {
        if let Some(last) = merged.last_mut() {
            if u64::from(range.start) <= u64::from(last.end) + 1 {
                if range.end > last.end {
                    last.end = range.end;
                }
                continue;
            }
        }
        merged.push(range);
    }
    *intervals = merged;
    Ok(())
}

pub(crate) fn validate_intervals(
    section: &'static str,
    intervals: &[CodePointRange],
) -> Result<(), FontMetricsError> {
    let mut prev_end: Option<u32> = None;
    for (index, range) in intervals.iter().enumerate() {
        if range.start > FAF1_MAX_CODE_POINT || range.end > FAF1_MAX_CODE_POINT {
            return Err(FontMetricsError::IntervalOutOfRange {
                section,
                index,
                start: range.start,
                end: range.end,
            });
        }
        if range.end < range.start {
            return Err(FontMetricsError::IntervalInverted {
                section,
                index,
                start: range.start,
                end: range.end,
            });
        }
        if let Some(previous_end) = prev_end {
            if range.start <= previous_end {
                return Err(FontMetricsError::IntervalNotSorted {
                    section,
                    index,
                    start: range.start,
                    previous_end,
                });
            }
            if range.start == previous_end + 1 {
                return Err(FontMetricsError::IntervalAdjacent {
                    section,
                    index,
                    start: range.start,
                    previous_end,
                });
            }
        }
        if range.start <= FAF1_SURROGATE_END && range.end >= FAF1_SURROGATE_START {
            return Err(FontMetricsError::IntervalIntersectsSurrogate {
                section,
                index,
                start: range.start,
                end: range.end,
            });
        }
        prev_end = Some(range.end);
    }
    Ok(())
}

impl FaceMetrics {
    pub fn identity(&self) -> MetricsIdentity {
        MetricsIdentity::new(self.font_hash, self.face_index, self.metric_algo_version)
    }

    pub fn matches_identity(&self, expected: &MetricsIdentity) -> bool {
        self.font_hash == expected.font_hash
            && self.face_index == expected.face_index
            && self.metric_algo_version == expected.metric_algo_version
    }

    pub fn flags(&self) -> u32 {
        let mut flags = 0;
        if self.x_height_units.is_some() {
            flags |= FAF1_FLAG_HAS_XHEIGHT;
        }
        if !self.kern_pairs_units.is_empty() {
            flags |= FAF1_FLAG_HAS_KERN;
        }
        if !self.coverage_intervals.is_empty() {
            flags |= FAF1_FLAG_HAS_COVERAGE;
        }
        flags
    }

    pub fn has_x_height(&self) -> bool {
        self.x_height_units.is_some()
    }

    /// Derive and store `ascender_px`/`descender_px`/`line_gap_px`/`x_height_px`
    /// from the unit fields, then run full [`FaceMetrics::validate`].
    pub fn recompute_derived_px(&mut self) -> Result<(), FontMetricsError> {
        if self.units_per_em == 0 {
            return Err(FontMetricsError::UnitsPerEmZero);
        }
        if !self.font_size_px.is_finite() || self.font_size_px <= 0.0 {
            return Err(FontMetricsError::InvalidFontSizePx);
        }
        check_non_negative_units_field("ascenderUnits", self.ascender_units)?;
        check_non_negative_units_field("descenderUnits", self.descender_units)?;
        check_units_field("lineGapUnits", self.line_gap_units)?;
        if let Some(units) = self.x_height_units {
            check_non_negative_units_field("xHeightUnits", units)?;
        }
        self.ascender_px = units_to_px(self.ascender_units, self.font_size_px, self.units_per_em);
        self.descender_px = units_to_px(self.descender_units, self.font_size_px, self.units_per_em);
        self.line_gap_px = units_to_px(self.line_gap_units, self.font_size_px, self.units_per_em);
        self.x_height_px = self
            .x_height_units
            .map(|units| units_to_px(units, self.font_size_px, self.units_per_em));
        self.validate()
    }

    /// Normalize an input model into canonical form matching the JS encoder:
    /// sorts codePoints/advances and kern pairs, drops zero kern pairs,
    /// normalizes `-0.0` units to `+0.0`, sorts and merges adjacent/overlapping
    /// intervals, and derives `*_px` fields. Duplicate code points or kern
    /// pairs return an error; non-finite/negative/out-of-range values are
    /// rejected.
    pub fn canonicalize(&mut self) -> Result<(), FontMetricsError> {
        if self.units_per_em == 0 {
            return Err(FontMetricsError::UnitsPerEmZero);
        }
        if !self.font_size_px.is_finite() || self.font_size_px <= 0.0 {
            return Err(FontMetricsError::InvalidFontSizePx);
        }
        if self.metric_algo_version == 0 {
            return Err(FontMetricsError::MetricAlgoVersionZero);
        }
        if self.shaping_flags & !SHAPING_FLAGS_KNOWN != 0 {
            return Err(FontMetricsError::UnknownShapingFlags {
                flags: self.shaping_flags,
            });
        }
        if self.coverage_source > COVERAGE_SOURCE_ADVANCE_TABLE {
            return Err(FontMetricsError::UnsupportedCoverageSource {
                found: self.coverage_source,
            });
        }

        canonicalize_units_field("ascenderUnits", &mut self.ascender_units, true)?;
        canonicalize_units_field("descenderUnits", &mut self.descender_units, true)?;
        canonicalize_units_field("lineGapUnits", &mut self.line_gap_units, false)?;
        if let Some(units) = self.x_height_units.as_mut() {
            canonicalize_units_field("xHeightUnits", units, true)?;
        }

        let advance_count =
            u32::try_from(self.code_points.len()).map_err(|_| FontMetricsError::SizeOverflow)?;
        let advances_len =
            u32::try_from(self.advances_units.len()).map_err(|_| FontMetricsError::SizeOverflow)?;
        if advance_count != advances_len {
            return Err(FontMetricsError::GlyphCountMismatch {
                glyph_count: advance_count,
                advance_count: advances_len,
            });
        }
        for (index, &code_point) in self.code_points.iter().enumerate() {
            if code_point > FAF1_MAX_CODE_POINT {
                return Err(FontMetricsError::CodePointOutOfRange {
                    index,
                    value: code_point,
                });
            }
            if (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&code_point) {
                return Err(FontMetricsError::SurrogateCodePoint {
                    index,
                    value: code_point,
                });
            }
        }
        let mut pairs: Vec<(u32, f32)> = Vec::with_capacity(self.code_points.len());
        for (index, (&code_point, &units)) in self
            .code_points
            .iter()
            .zip(self.advances_units.iter())
            .enumerate()
        {
            if !units.is_finite() {
                return Err(FontMetricsError::NonFiniteAdvanceUnits { index });
            }
            if units < 0.0 {
                return Err(FontMetricsError::NegativeAdvanceUnits { index });
            }
            let canonical_units = if units == 0.0 { 0.0 } else { units };
            pairs.push((code_point, canonical_units));
        }
        pairs.sort_by_key(|pair| pair.0);
        for index in 1..pairs.len() {
            if pairs[index].0 == pairs[index - 1].0 {
                return Err(FontMetricsError::CodePointsNotAscending {
                    index,
                    value: pairs[index].0,
                    previous: pairs[index - 1].0,
                });
            }
        }
        self.code_points = pairs.iter().map(|pair| pair.0).collect();
        self.advances_units = pairs.iter().map(|pair| pair.1).collect();

        let mut kern_pairs: Vec<KernPairUnits> = Vec::with_capacity(self.kern_pairs_units.len());
        for (index, pair) in self.kern_pairs_units.iter().enumerate() {
            if !pair.value_units.is_finite() {
                return Err(FontMetricsError::NonFiniteKernValueUnits { index });
            }
            if pair.left > FAF1_MAX_CODE_POINT || pair.right > FAF1_MAX_CODE_POINT {
                return Err(FontMetricsError::KernCodePointOutOfRange {
                    index,
                    left: pair.left,
                    right: pair.right,
                });
            }
            if (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&pair.left)
                || (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&pair.right)
            {
                return Err(FontMetricsError::KernSurrogateCodePoint {
                    index,
                    left: pair.left,
                    right: pair.right,
                });
            }
            if pair.value_units == 0.0 {
                continue;
            }
            kern_pairs.push(KernPairUnits::new(pair.left, pair.right, pair.value_units));
        }
        kern_pairs.sort_by(|a, b| a.left.cmp(&b.left).then(a.right.cmp(&b.right)));
        for index in 1..kern_pairs.len() {
            let current = kern_pairs[index];
            let previous = kern_pairs[index - 1];
            if current.left == previous.left && current.right == previous.right {
                return Err(FontMetricsError::KernNotSorted {
                    index,
                    left: current.left,
                    right: current.right,
                });
            }
        }
        self.kern_pairs_units = kern_pairs;

        canonicalize_intervals("coverageIntervals", &mut self.coverage_intervals)?;
        canonicalize_intervals("prohibitStartIntervals", &mut self.prohibit_start_intervals)?;
        canonicalize_intervals("prohibitEndIntervals", &mut self.prohibit_end_intervals)?;
        if self.coverage_intervals.is_empty() {
            self.coverage_source = COVERAGE_SOURCE_NONE;
        } else if self.coverage_source == COVERAGE_SOURCE_NONE {
            self.coverage_source = COVERAGE_SOURCE_EXPLICIT;
        }
        self.recompute_derived_px()
    }

    /// Strict model validation mirroring the FAF1 v2 decoder invariants.
    pub fn validate(&self) -> Result<(), FontMetricsError> {
        if self.units_per_em == 0 {
            return Err(FontMetricsError::UnitsPerEmZero);
        }
        if !self.font_size_px.is_finite() || self.font_size_px <= 0.0 {
            return Err(FontMetricsError::InvalidFontSizePx);
        }
        if self.metric_algo_version == 0 {
            return Err(FontMetricsError::MetricAlgoVersionZero);
        }
        if self.shaping_flags & !SHAPING_FLAGS_KNOWN != 0 {
            return Err(FontMetricsError::UnknownShapingFlags {
                flags: self.shaping_flags,
            });
        }
        if self.coverage_source > COVERAGE_SOURCE_ADVANCE_TABLE {
            return Err(FontMetricsError::UnsupportedCoverageSource {
                found: self.coverage_source,
            });
        }
        let coverage_count = u32::try_from(self.coverage_intervals.len())
            .map_err(|_| FontMetricsError::SizeOverflow)?;
        if (self.coverage_source == COVERAGE_SOURCE_NONE) != self.coverage_intervals.is_empty() {
            return Err(FontMetricsError::CoverageSourceMismatch {
                coverage_source: self.coverage_source,
                coverage_count,
            });
        }

        check_non_negative_units_field("ascenderUnits", self.ascender_units)?;
        check_non_negative_units_field("descenderUnits", self.descender_units)?;
        check_units_field("lineGapUnits", self.line_gap_units)?;
        let expected_ascender_px =
            units_to_px(self.ascender_units, self.font_size_px, self.units_per_em);
        let expected_descender_px =
            units_to_px(self.descender_units, self.font_size_px, self.units_per_em);
        let expected_line_gap_px =
            units_to_px(self.line_gap_units, self.font_size_px, self.units_per_em);
        check_derived_px("ascenderPx", self.ascender_px, expected_ascender_px)?;
        check_derived_px("descenderPx", self.descender_px, expected_descender_px)?;
        check_derived_px("lineGapPx", self.line_gap_px, expected_line_gap_px)?;

        match (self.x_height_units, self.x_height_px) {
            (Some(units), Some(stored_px)) => {
                check_non_negative_units_field("xHeightUnits", units)?;
                let expected_px = units_to_px(units, self.font_size_px, self.units_per_em);
                check_derived_px("xHeightPx", stored_px, expected_px)?;
            }
            (None, None) => {}
            (Some(_), None) | (None, Some(_)) => {
                return Err(FontMetricsError::DerivedPxMismatch { field: "xHeightPx" });
            }
        }

        let advance_count =
            u32::try_from(self.code_points.len()).map_err(|_| FontMetricsError::SizeOverflow)?;
        let advances_len =
            u32::try_from(self.advances_units.len()).map_err(|_| FontMetricsError::SizeOverflow)?;
        if advance_count != advances_len {
            return Err(FontMetricsError::GlyphCountMismatch {
                glyph_count: advance_count,
                advance_count: advances_len,
            });
        }
        let mut previous_code_point: Option<u32> = None;
        for (index, &code_point) in self.code_points.iter().enumerate() {
            if code_point > FAF1_MAX_CODE_POINT {
                return Err(FontMetricsError::CodePointOutOfRange {
                    index,
                    value: code_point,
                });
            }
            if (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&code_point) {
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
            previous_code_point = Some(code_point);
        }
        for (index, &units) in self.advances_units.iter().enumerate() {
            if !units.is_finite() {
                return Err(FontMetricsError::NonFiniteAdvanceUnits { index });
            }
            if is_negative_zero(units) {
                return Err(FontMetricsError::NegativeZeroAdvanceUnits { index });
            }
            if units < 0.0 {
                return Err(FontMetricsError::NegativeAdvanceUnits { index });
            }
            let px = units_to_px(units, self.font_size_px, self.units_per_em);
            if !px.is_finite() {
                return Err(FontMetricsError::DerivedPxNonFinite {
                    field: "advancesUnits",
                });
            }
        }

        let mut previous_kern: Option<(u32, u32)> = None;
        for (index, pair) in self.kern_pairs_units.iter().enumerate() {
            if !pair.value_units.is_finite() {
                return Err(FontMetricsError::NonFiniteKernValueUnits { index });
            }
            if pair.value_units == 0.0 {
                return Err(FontMetricsError::KernValueUnitsZero { index });
            }
            if pair.left > FAF1_MAX_CODE_POINT || pair.right > FAF1_MAX_CODE_POINT {
                return Err(FontMetricsError::KernCodePointOutOfRange {
                    index,
                    left: pair.left,
                    right: pair.right,
                });
            }
            if (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&pair.left)
                || (FAF1_SURROGATE_START..=FAF1_SURROGATE_END).contains(&pair.right)
            {
                return Err(FontMetricsError::KernSurrogateCodePoint {
                    index,
                    left: pair.left,
                    right: pair.right,
                });
            }
            if let Some((prev_left, prev_right)) = previous_kern {
                if pair.left < prev_left || (pair.left == prev_left && pair.right <= prev_right) {
                    return Err(FontMetricsError::KernNotSorted {
                        index,
                        left: pair.left,
                        right: pair.right,
                    });
                }
            }
            let px = units_to_px(pair.value_units, self.font_size_px, self.units_per_em);
            if !px.is_finite() {
                return Err(FontMetricsError::DerivedPxNonFinite {
                    field: "kernPairsUnits",
                });
            }
            previous_kern = Some((pair.left, pair.right));
        }

        if self.kern_pairs_units.len() > u32::MAX as usize {
            return Err(FontMetricsError::SizeOverflow);
        }
        validate_intervals("coverageIntervals", &self.coverage_intervals)?;
        validate_intervals("prohibitStartIntervals", &self.prohibit_start_intervals)?;
        validate_intervals("prohibitEndIntervals", &self.prohibit_end_intervals)?;
        Ok(())
    }

    /// Binary search the sorted sparse advance table; missing returns `None`.
    pub fn advance_units_for(&self, code_point: u32) -> Option<f32> {
        let mut lo = 0usize;
        let mut hi = self.code_points.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let cp = self.code_points[mid];
            if cp == code_point {
                return self.advances_units.get(mid).copied();
            }
            if cp < code_point {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        None
    }

    /// Advance in px at an explicit font size; missing code point returns `None`.
    pub fn advance_px_for(&self, code_point: u32, font_size_px: f32) -> Option<f32> {
        self.advance_units_for(code_point)
            .map(|units| units_to_px(units, font_size_px, self.units_per_em))
    }

    /// Advance in px at the baked `font_size_px`.
    pub fn advance_px_at_baked_size(&self, code_point: u32) -> Option<f32> {
        self.advance_px_for(code_point, self.font_size_px)
    }

    /// Binary search kern pairs; missing returns `0.0` (implicit zero kern).
    pub fn kern_units_for(&self, left: u32, right: u32) -> f32 {
        let mut lo = 0usize;
        let mut hi = self.kern_pairs_units.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let entry = &self.kern_pairs_units[mid];
            if entry.left == left && entry.right == right {
                return entry.value_units;
            }
            if entry.left < left || (entry.left == left && entry.right < right) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        0.0
    }

    /// Kerning adjustment in px at an explicit font size; missing pair returns `0.0`.
    pub fn kern_px_for(&self, left: u32, right: u32, font_size_px: f32) -> f32 {
        let units = self.kern_units_for(left, right);
        if units == 0.0 {
            return 0.0;
        }
        units_to_px(units, font_size_px, self.units_per_em)
    }

    /// Kerning adjustment in px at the baked `font_size_px`.
    pub fn kern_px_at_baked_size(&self, left: u32, right: u32) -> f32 {
        self.kern_px_for(left, right, self.font_size_px)
    }

    pub fn code_point_in_intervals(intervals: &[CodePointRange], code_point: u32) -> bool {
        let mut lo = 0usize;
        let mut hi = intervals.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let range = intervals[mid];
            if code_point < range.start {
                hi = mid;
            } else if code_point > range.end {
                lo = mid + 1;
            } else {
                return true;
            }
        }
        false
    }

    pub fn is_covered(&self, code_point: u32) -> bool {
        Self::code_point_in_intervals(&self.coverage_intervals, code_point)
    }

    pub fn is_prohibit_line_start(&self, code_point: u32) -> bool {
        Self::code_point_in_intervals(&self.prohibit_start_intervals, code_point)
    }

    pub fn is_prohibit_line_end(&self, code_point: u32) -> bool {
        Self::code_point_in_intervals(&self.prohibit_end_intervals, code_point)
    }
}

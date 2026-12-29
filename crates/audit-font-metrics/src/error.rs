use std::fmt;

/// Fail-closed decode/encode/validation error for the canonical font metrics
/// model and the FAF1 v1/v2 codecs. Every malformed input maps to one of these
/// variants; no decoder panics or allocates by unvalidated counts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FontMetricsError {
    TooShort {
        len: usize,
        required: usize,
    },
    BadMagic,
    UnsupportedVersion {
        found: u32,
        expected: u32,
    },
    UnsupportedHeaderBytes {
        found: u32,
        expected: u32,
    },
    TotalBytesMismatch {
        declared: u32,
        actual: usize,
    },
    ChecksumMismatch {
        stored: u32,
        computed: u32,
    },
    UnknownFlags {
        flags: u32,
    },
    UnitsPerEmZero,
    InvalidFontSizePx,
    NonFiniteField {
        field: &'static str,
    },
    NegativeField {
        field: &'static str,
    },
    NegativeZeroField {
        field: &'static str,
    },
    XHeightSentinelMismatch,
    UnsupportedAdvanceMode {
        found: u32,
    },
    GlyphCountMismatch {
        glyph_count: u32,
        advance_count: u32,
    },
    KernFlagMismatch {
        has_kern_flag: bool,
        kern_count: u32,
    },
    CoverageFlagMismatch {
        has_coverage_flag: bool,
        coverage_count: u32,
    },
    UnsupportedCoverageSource {
        found: u32,
    },
    CoverageSourceMismatch {
        coverage_source: u32,
        coverage_count: u32,
    },
    MetricAlgoVersionZero,
    UnknownShapingFlags {
        flags: u32,
    },
    IdentityMismatch {
        field: &'static str,
        expected: u32,
        found: u32,
    },
    LayoutMismatch,
    SectionOutOfBounds {
        section: &'static str,
        offset: u32,
        length: u64,
        limit: usize,
    },
    OutOfBounds {
        offset: usize,
        width: usize,
    },
    CodePointOutOfRange {
        index: usize,
        value: u32,
    },
    SurrogateCodePoint {
        index: usize,
        value: u32,
    },
    CodePointsNotAscending {
        index: usize,
        value: u32,
        previous: u32,
    },
    NonFiniteAdvanceUnits {
        index: usize,
    },
    NegativeAdvanceUnits {
        index: usize,
    },
    NegativeZeroAdvanceUnits {
        index: usize,
    },
    NonFiniteKernValueUnits {
        index: usize,
    },
    KernValueUnitsZero {
        index: usize,
    },
    KernReservedNonZero {
        index: usize,
        value: u32,
    },
    KernCodePointOutOfRange {
        index: usize,
        left: u32,
        right: u32,
    },
    KernSurrogateCodePoint {
        index: usize,
        left: u32,
        right: u32,
    },
    KernNotSorted {
        index: usize,
        left: u32,
        right: u32,
    },
    NonFiniteAdvance {
        index: usize,
    },
    NegativeAdvance {
        index: usize,
    },
    NonFiniteKernValue {
        index: usize,
    },
    KernValueZero {
        index: usize,
    },
    IntervalOutOfRange {
        section: &'static str,
        index: usize,
        start: u32,
        end: u32,
    },
    IntervalInverted {
        section: &'static str,
        index: usize,
        start: u32,
        end: u32,
    },
    IntervalNotSorted {
        section: &'static str,
        index: usize,
        start: u32,
        previous_end: u32,
    },
    IntervalAdjacent {
        section: &'static str,
        index: usize,
        start: u32,
        previous_end: u32,
    },
    IntervalIntersectsSurrogate {
        section: &'static str,
        index: usize,
        start: u32,
        end: u32,
    },
    ReservedHeaderNonZero {
        offset: usize,
        value: u32,
    },
    DerivedPxNonFinite {
        field: &'static str,
    },
    DerivedPxMismatch {
        field: &'static str,
    },
    SizeOverflow,
}

impl fmt::Display for FontMetricsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FontMetricsError::TooShort { len, required } => {
                write!(f, "FAF1 buffer too short: {len} bytes < {required} byte header")
            }
            FontMetricsError::BadMagic => write!(f, "invalid FAF1 magic (expected \"FAF1\")"),
            FontMetricsError::UnsupportedVersion { found, expected } => {
                write!(f, "unsupported FAF1 version {found} (expected {expected})")
            }
            FontMetricsError::UnsupportedHeaderBytes { found, expected } => {
                write!(f, "unsupported FAF1 header size {found} (expected {expected})")
            }
            FontMetricsError::TotalBytesMismatch { declared, actual } => write!(
                f,
                "FAF1 totalBytes {declared} != buffer byteLength {actual} (truncated or over-long buffer)"
            ),
            FontMetricsError::ChecksumMismatch { stored, computed } => write!(
                f,
                "FAF1 checksum mismatch (stored 0x{stored:08x}, computed 0x{computed:08x})"
            ),
            FontMetricsError::UnknownFlags { flags } => {
                write!(f, "FAF1 unknown flag bits set: 0x{flags:x}")
            }
            FontMetricsError::UnitsPerEmZero => write!(f, "FAF1 unitsPerEm must be > 0"),
            FontMetricsError::InvalidFontSizePx => {
                write!(f, "FAF1 fontSizePx must be a finite number > 0")
            }
            FontMetricsError::NonFiniteField { field } => {
                write!(f, "FAF1 {field} must be finite")
            }
            FontMetricsError::NegativeField { field } => {
                write!(f, "FAF1 {field} must be >= 0")
            }
            FontMetricsError::NegativeZeroField { field } => {
                write!(f, "FAF1 {field} must not be negative zero")
            }
            FontMetricsError::XHeightSentinelMismatch => write!(
                f,
                "FAF1 xHeightUnits must be the 0xFFFFFFFF sentinel when HAS_XHEIGHT is clear"
            ),
            FontMetricsError::UnsupportedAdvanceMode { found } => {
                write!(f, "unsupported FAF1 advance mode {found}")
            }
            FontMetricsError::GlyphCountMismatch { glyph_count, advance_count } => {
                write!(f, "FAF1 glyphCount {glyph_count} != advanceCount {advance_count}")
            }
            FontMetricsError::KernFlagMismatch { has_kern_flag, kern_count } => write!(
                f,
                "FAF1 HAS_KERN flag ({has_kern_flag}) inconsistent with kernCount {kern_count}"
            ),
            FontMetricsError::CoverageFlagMismatch { has_coverage_flag, coverage_count } => write!(
                f,
                "FAF1 HAS_COVERAGE flag ({has_coverage_flag}) inconsistent with coverageIntervalCount {coverage_count}"
            ),
            FontMetricsError::UnsupportedCoverageSource { found } => {
                write!(f, "unsupported FAF1 coverageSource {found}")
            }
            FontMetricsError::CoverageSourceMismatch { coverage_source, coverage_count } => write!(
                f,
                "FAF1 coverageSource {coverage_source} inconsistent with coverageIntervalCount {coverage_count}"
            ),
            FontMetricsError::MetricAlgoVersionZero => {
                write!(f, "FAF1 metricAlgoVersion must be >= 1")
            }
            FontMetricsError::UnknownShapingFlags { flags } => {
                write!(f, "FAF1 unknown shaping flag bits set: 0x{flags:x}")
            }
            FontMetricsError::IdentityMismatch { field, expected, found } => {
                write!(f, "FAF1 {field} identity mismatch (expected {expected}, found {found})")
            }
            FontMetricsError::LayoutMismatch => write!(
                f,
                "FAF1 section offsets/counts do not match the canonical layout for this buffer length"
            ),
            FontMetricsError::SectionOutOfBounds { section, offset, length, limit } => {
                write!(f, "{section} section [{offset}, +{length}) exceeds buffer length {limit}")
            }
            FontMetricsError::OutOfBounds { offset, width } => {
                write!(f, "read of {width} byte(s) at offset {offset} exceeds buffer length")
            }
            FontMetricsError::CodePointOutOfRange { index, value } => {
                write!(f, "codePoints[{index}] out of range: {value}")
            }
            FontMetricsError::SurrogateCodePoint { index, value } => {
                write!(f, "codePoints[{index}]: surrogate U+{value:04X}")
            }
            FontMetricsError::CodePointsNotAscending { index, value, previous } => {
                write!(f, "codePoints[{index}] must be strictly ascending ({value} <= {previous})")
            }
            FontMetricsError::NonFiniteAdvanceUnits { index } => {
                write!(f, "advancesUnits[{index}] must be finite")
            }
            FontMetricsError::NegativeAdvanceUnits { index } => {
                write!(f, "advancesUnits[{index}] must be >= 0")
            }
            FontMetricsError::NegativeZeroAdvanceUnits { index } => {
                write!(f, "advancesUnits[{index}] must not be negative zero")
            }
            FontMetricsError::NonFiniteKernValueUnits { index } => {
                write!(f, "kernPairsUnits[{index}].valueUnits must be finite")
            }
            FontMetricsError::KernValueUnitsZero { index } => {
                write!(f, "kernPairsUnits[{index}].valueUnits must be != 0 (zero kern is implicit)")
            }
            FontMetricsError::KernReservedNonZero { index, value } => {
                write!(f, "kern[{index}].reserved must be 0, got {value}")
            }
            FontMetricsError::KernCodePointOutOfRange { index, left, right } => {
                write!(f, "kern[{index}] code point out of range ({left}, {right})")
            }
            FontMetricsError::KernSurrogateCodePoint { index, left, right } => {
                write!(f, "kern[{index}] code point is a surrogate ({left}, {right})")
            }
            FontMetricsError::KernNotSorted { index, left, right } => write!(
                f,
                "kern[{index}] pairs must be sorted strictly by (left, right): ({left}, {right})"
            ),
            FontMetricsError::NonFiniteAdvance { index } => {
                write!(f, "advances[{index}] must be finite")
            }
            FontMetricsError::NegativeAdvance { index } => {
                write!(f, "advances[{index}] must be >= 0")
            }
            FontMetricsError::NonFiniteKernValue { index } => {
                write!(f, "kern[{index}].value must be finite")
            }
            FontMetricsError::KernValueZero { index } => {
                write!(f, "kern[{index}] value must be != 0 (zero kern is implicit)")
            }
            FontMetricsError::IntervalOutOfRange { section, index, start, end } => {
                write!(f, "{section}[{index}]: code point out of range ({start}..{end})")
            }
            FontMetricsError::IntervalInverted { section, index, start, end } => {
                write!(f, "{section}[{index}]: end {end} < start {start}")
            }
            FontMetricsError::IntervalNotSorted { section, index, start, previous_end } => write!(
                f,
                "{section}[{index}]: intervals must be sorted and non-overlapping (start {start} <= previous end {previous_end})"
            ),
            FontMetricsError::IntervalAdjacent { section, index, start, previous_end } => write!(
                f,
                "{section}[{index}]: adjacent intervals must be merged into canonical form (start {start} == previous end + 1 {previous_end})"
            ),
            FontMetricsError::IntervalIntersectsSurrogate { section, index, start, end } => write!(
                f,
                "{section}[{index}]: range U+{start:04X}..U+{end:04X} intersects surrogates U+D800..U+DFFF"
            ),
            FontMetricsError::ReservedHeaderNonZero { offset, value } => {
                write!(f, "FAF1 reserved header word at {offset} must be 0, got {value}")
            }
            FontMetricsError::DerivedPxNonFinite { field } => {
                write!(f, "FAF1 derived px for {field} is not finite")
            }
            FontMetricsError::DerivedPxMismatch { field } => {
                write!(f, "FAF1 stored {field} does not match canonical f32 units conversion")
            }
            FontMetricsError::SizeOverflow => write!(f, "FAF1 encoded size exceeds u32 limits"),
        }
    }
}

impl std::error::Error for FontMetricsError {}

// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! FAF1 FontAsset 二进制解码器（M1470）。
//!
//! 与 JS 规范编解码器 `audit/tools/font-asset-bake/font-asset-format.mjs` 逐字节一致：
//! 128 B little-endian 固定头 + 规范顺序区段（u32 升序 codePoints / 平行 f32 advances /
//! 16 B kern 记录 / 8 B 闭区间表），载荷 `[128, totalBytes)` 的 FNV-1a32 校验和存于头 104。
//! 解码先校验规范区段布局落在真实缓冲长度内再按 count 分配（u64 运算防溢出），
//! 截断、伪造计数、NaN/Inf、乱序/重叠表一律返回 [`FontAssetError`]，绝不 panic。
//! 查询方法与 JS `advanceForCodePoint` / `kernForPair` / `codePointInIntervals` 语义一一对应：
//! advance 缺失为 `None`（JS `undefined`），kern 缺失为 `0.0`（JS `0`）。
//! 纯 slice 解码，不依赖 std::fs / std::net，可用于 wasm32 目标。

use std::fmt;

/// FAF1 魔数 ASCII `"FAF1"`。
pub const FONT_ASSET_MAGIC: [u8; 4] = *b"FAF1";
/// FAF1 当前版本号。
pub const FONT_ASSET_VERSION: u32 = 1;
/// 固定头部字节数。
pub const FONT_ASSET_HEADER_BYTES: usize = 128;
/// flags bit0：xHeight 已实测（未置位时头内存 0、解码为 `None`）。
pub const FONT_ASSET_FLAG_HAS_XHEIGHT: u32 = 1 << 0;
/// flags bit1：存在 kern 表（必须与 `kernCount > 0` 等价）。
pub const FONT_ASSET_FLAG_HAS_KERN: u32 = 1 << 1;
/// flags bit2：存在 cmap 覆盖区间表（必须与 `coverageIntervalCount > 0` 等价）。
pub const FONT_ASSET_FLAG_HAS_COVERAGE: u32 = 1 << 2;
/// advance 编码模式：稀疏 code point 表 + 平行 f32（当前唯一模式）。
pub const FONT_ASSET_ADVANCE_MODE_CODEPOINT: u32 = 1;
/// 单条 kern 记录字节数：`{ left u32, right u32, value f32, reserved u32 }`。
pub const FONT_ASSET_KERN_RECORD_BYTES: usize = 16;
/// 单条区间记录字节数：`{ start u32, end u32 }`（闭区间）。
pub const FONT_ASSET_INTERVAL_BYTES: usize = 8;

const KNOWN_FLAGS: u32 =
    FONT_ASSET_FLAG_HAS_XHEIGHT | FONT_ASSET_FLAG_HAS_KERN | FONT_ASSET_FLAG_HAS_COVERAGE;
const MAX_CODE_POINT: u32 = 0x10ffff;
const SURROGATE_START: u32 = 0xd800;
const SURROGATE_END: u32 = 0xdfff;

// 头部字偏移（全部 little-endian）。
const OFF_MAGIC: usize = 0;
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
const OFF_RESERVED: usize = 108;

/// 闭区间 `[start, end]` code point 范围（含两端，无方向）。
pub type CodePointRange = (u32, u32);

/// 字体面度量（像素单位；`font_size_px` 为烘焙时字号）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FontMetrics {
    pub units_per_em: u32,
    pub font_size_px: f32,
    pub ascent: f32,
    pub descent: f32,
    pub line_gap: f32,
    /// `None` = HAS_XHEIGHT 未置位（缺失哨兵）；`Some(0.0)` = 实测 0。
    pub x_height: Option<f32>,
}

/// 单条 kern 记录（`value` 必为非 0 有限 f32）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct KernEntry {
    pub left: u32,
    pub right: u32,
    pub value: f32,
}

/// 解码后的只读 FAF1 FontAsset。
///
/// - `code_points` 严格升序，`advances` 与之平行（稀疏 advance 表，仅模式 1）。
/// - `kern_pairs` 严格按 `(left, right)` 升序且 `value != 0.0`。
/// - `coverage_intervals` / `prohibit_start_intervals` / `prohibit_end_intervals`
///   均为闭区间，按 start 升序且互不重叠（允许相邻，`start > previous.end`）。
#[derive(Clone, Debug, PartialEq)]
pub struct FontAsset {
    pub version: u32,
    pub flags: u32,
    pub face_index: u32,
    pub font_hash: u32,
    pub metrics: FontMetrics,
    pub glyph_count: u32,
    pub advance_mode: u32,
    pub code_points: Vec<u32>,
    pub advances: Vec<f32>,
    pub kern_pairs: Vec<KernEntry>,
    pub coverage_intervals: Vec<CodePointRange>,
    pub prohibit_start_intervals: Vec<CodePointRange>,
    pub prohibit_end_intervals: Vec<CodePointRange>,
}

/// FAF1 解码错误。任意输入都映射到这些变体之一，不 panic。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FontAssetError {
    TooShort { len: usize, required: usize },
    BadMagic,
    UnsupportedVersion { found: u32, expected: u32 },
    UnsupportedHeaderBytes { found: u32, expected: u32 },
    TotalBytesMismatch { declared: u32, actual: usize },
    ChecksumMismatch { stored: u32, computed: u32 },
    UnknownFlags { flags: u32 },
    UnitsPerEmZero,
    NonFiniteMetric { slot: &'static str },
    NegativeMetric { slot: &'static str },
    NonPositiveMetric { slot: &'static str },
    XHeightSentinelMismatch,
    UnsupportedAdvanceMode { found: u32 },
    GlyphCountMismatch { glyph_count: u32, advance_count: u32 },
    KernFlagMismatch { has_kern_flag: bool, kern_count: u32 },
    CoverageFlagMismatch { has_coverage_flag: bool, coverage_count: u32 },
    LayoutMismatch,
    SectionOutOfBounds { section: &'static str, offset: u32, length: u64, limit: usize },
    OutOfBounds { offset: usize, width: usize },
    CodePointOutOfRange { index: usize, value: u32 },
    SurrogateCodePoint { index: usize, value: u32 },
    CodePointsNotAscending { index: usize, value: u32, previous: u32 },
    NonFiniteAdvance { index: usize },
    NegativeAdvance { index: usize },
    NonFiniteKernValue { index: usize },
    KernValueZero { index: usize },
    KernReservedNonZero { index: usize, value: u32 },
    KernCodePointOutOfRange { index: usize, left: u32, right: u32 },
    KernNotSorted { index: usize, left: u32, right: u32 },
    IntervalOutOfRange { section: &'static str, index: usize, start: u32, end: u32 },
    IntervalInverted { section: &'static str, index: usize, start: u32, end: u32 },
    IntervalNotSorted { section: &'static str, index: usize, start: u32, previous_end: u32 },
    IntervalIntersectsSurrogate { section: &'static str, index: usize, start: u32, end: u32 },
    ReservedHeaderNonZero { offset: usize, value: u32 },
}

impl fmt::Display for FontAssetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FontAssetError::TooShort { len, required } => {
                write!(f, "FAF1 buffer too short: {len} bytes < {required} byte header")
            }
            FontAssetError::BadMagic => write!(f, "invalid FAF1 magic (expected \"FAF1\")"),
            FontAssetError::UnsupportedVersion { found, expected } => {
                write!(f, "unsupported FAF1 version {found} (expected {expected})")
            }
            FontAssetError::UnsupportedHeaderBytes { found, expected } => {
                write!(f, "unsupported FAF1 header size {found} (expected {expected})")
            }
            FontAssetError::TotalBytesMismatch { declared, actual } => write!(
                f,
                "FAF1 totalBytes {declared} != buffer byteLength {actual} (truncated or over-long buffer)"
            ),
            FontAssetError::ChecksumMismatch { stored, computed } => write!(
                f,
                "FAF1 checksum mismatch (stored 0x{stored:08x}, computed 0x{computed:08x})"
            ),
            FontAssetError::UnknownFlags { flags } => {
                write!(f, "FAF1 unknown flag bits set: 0x{flags:x}")
            }
            FontAssetError::UnitsPerEmZero => write!(f, "FAF1 unitsPerEm must be > 0"),
            FontAssetError::NonFiniteMetric { slot } => {
                write!(f, "FAF1 {slot} must be finite")
            }
            FontAssetError::NegativeMetric { slot } => write!(f, "FAF1 {slot} must be >= 0"),
            FontAssetError::NonPositiveMetric { slot } => write!(f, "FAF1 {slot} must be > 0"),
            FontAssetError::XHeightSentinelMismatch => {
                write!(f, "FAF1 xHeight must be 0 when HAS_XHEIGHT is clear (missing xHeight sentinel)")
            }
            FontAssetError::UnsupportedAdvanceMode { found } => {
                write!(f, "unsupported FAF1 advance mode {found}")
            }
            FontAssetError::GlyphCountMismatch { glyph_count, advance_count } => {
                write!(f, "FAF1 glyphCount {glyph_count} != advanceCount {advance_count}")
            }
            FontAssetError::KernFlagMismatch { has_kern_flag, kern_count } => write!(
                f,
                "FAF1 HAS_KERN flag ({has_kern_flag}) inconsistent with kernCount {kern_count}"
            ),
            FontAssetError::CoverageFlagMismatch { has_coverage_flag, coverage_count } => write!(
                f,
                "FAF1 HAS_COVERAGE flag ({has_coverage_flag}) inconsistent with coverageIntervalCount {coverage_count}"
            ),
            FontAssetError::LayoutMismatch => write!(
                f,
                "FAF1 section offsets/counts do not match the canonical layout for this buffer length"
            ),
            FontAssetError::SectionOutOfBounds { section, offset, length, limit } => {
                write!(f, "{section} section [{offset}, +{length}) exceeds buffer length {limit}")
            }
            FontAssetError::OutOfBounds { offset, width } => {
                write!(f, "read of {width} byte(s) at offset {offset} exceeds buffer length")
            }
            FontAssetError::CodePointOutOfRange { index, value } => {
                write!(f, "codePoints[{index}] out of range: {value}")
            }
            FontAssetError::SurrogateCodePoint { index, value } => {
                write!(f, "codePoints[{index}]: surrogate U+{value:04X}")
            }
            FontAssetError::CodePointsNotAscending { index, value, previous } => {
                write!(f, "codePoints[{index}] must be strictly ascending ({value} <= {previous})")
            }
            FontAssetError::NonFiniteAdvance { index } => {
                write!(f, "advances[{index}] must be finite")
            }
            FontAssetError::NegativeAdvance { index } => {
                write!(f, "advances[{index}] must be >= 0")
            }
            FontAssetError::NonFiniteKernValue { index } => {
                write!(f, "kern[{index}].value must be finite")
            }
            FontAssetError::KernValueZero { index } => {
                write!(f, "kern[{index}] value must be != 0 (zero kern is implicit)")
            }
            FontAssetError::KernReservedNonZero { index, value } => {
                write!(f, "kern[{index}].reserved must be 0, got {value}")
            }
            FontAssetError::KernCodePointOutOfRange { index, left, right } => {
                write!(f, "kern[{index}] code point out of range ({left}, {right})")
            }
            FontAssetError::KernNotSorted { index, left, right } => {
                write!(f, "kern[{index}] pairs must be sorted strictly by (left, right): ({left}, {right})")
            }
            FontAssetError::IntervalOutOfRange { section, index, start, end } => {
                write!(f, "{section}[{index}]: code point out of range ({start}..{end})")
            }
            FontAssetError::IntervalInverted { section, index, start, end } => {
                write!(f, "{section}[{index}]: end {end} < start {start}")
            }
            FontAssetError::IntervalNotSorted { section, index, start, previous_end } => write!(
                f,
                "{section}[{index}]: intervals must be sorted and non-overlapping (start {start} <= previous end {previous_end})"
            ),
            FontAssetError::IntervalIntersectsSurrogate { section, index, start, end } => write!(
                f,
                "{section}[{index}]: range U+{start:04X}..U+{end:04X} intersects surrogates U+D800..U+DFFF"
            ),
            FontAssetError::ReservedHeaderNonZero { offset, value } => {
                write!(f, "FAF1 reserved header word at {offset} must be 0, got {value}")
            }
        }
    }
}

impl std::error::Error for FontAssetError {}

/// FNV-1a 32-bit，与 JS `fnv1a32Bytes` 一致；用于 FAF1 载荷校验和。
pub fn fnv1a32_bytes(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c9dc5;
    for &byte in bytes {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}

#[inline]
fn u32_at(bytes: &[u8], offset: usize) -> Result<u32, FontAssetError> {
    let end = offset.checked_add(4).ok_or(FontAssetError::OutOfBounds { offset, width: 4 })?;
    let slice = bytes.get(offset..end).ok_or(FontAssetError::OutOfBounds { offset, width: 4 })?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

#[inline]
fn f32_at(bytes: &[u8], offset: usize) -> Result<f32, FontAssetError> {
    u32_at(bytes, offset).map(f32::from_bits)
}

/// 与 JS `readF32Finite` 一致：`-0.0` 归一为 `+0.0`。
#[inline]
fn normalize_zero(value: f32) -> f32 {
    if value == 0.0 { 0.0 } else { value }
}

fn read_metric(bytes: &[u8], offset: usize, slot: &'static str) -> Result<f32, FontAssetError> {
    let value = normalize_zero(f32_at(bytes, offset)?);
    if !value.is_finite() {
        return Err(FontAssetError::NonFiniteMetric { slot });
    }
    Ok(value)
}

fn section_range(
    section: &'static str,
    offset: u32,
    length: u64,
    limit: usize,
) -> Result<(usize, usize), FontAssetError> {
    let start = u64::from(offset);
    let limit_u64 = limit as u64;
    let end = start.checked_add(length).ok_or(FontAssetError::SectionOutOfBounds {
        section,
        offset,
        length,
        limit,
    })?;
    if start < FONT_ASSET_HEADER_BYTES as u64 || end > limit_u64 {
        return Err(FontAssetError::SectionOutOfBounds { section, offset, length, limit });
    }
    let start_usize = usize::try_from(start)
        .map_err(|_| FontAssetError::SectionOutOfBounds { section, offset, length, limit })?;
    let end_usize = usize::try_from(end)
        .map_err(|_| FontAssetError::SectionOutOfBounds { section, offset, length, limit })?;
    Ok((start_usize, end_usize))
}

fn decode_intervals(
    bytes: &[u8],
    section: &'static str,
    range: (usize, usize),
    count: u32,
) -> Result<Vec<CodePointRange>, FontAssetError> {
    let (start_offset, _) = range;
    // count * 8 已在 section_range 里对 limit 校验，分配量不超过输入长度。
    let mut intervals = Vec::with_capacity(count as usize);
    let mut prev_end: Option<u32> = None;
    for index in 0..count as usize {
        let offset = start_offset + index * FONT_ASSET_INTERVAL_BYTES;
        let start = u32_at(bytes, offset)?;
        let end = u32_at(bytes, offset + 4)?;
        if start > MAX_CODE_POINT || end > MAX_CODE_POINT {
            return Err(FontAssetError::IntervalOutOfRange { section, index, start, end });
        }
        if end < start {
            return Err(FontAssetError::IntervalInverted { section, index, start, end });
        }
        if let Some(previous_end) = prev_end {
            if start <= previous_end {
                return Err(FontAssetError::IntervalNotSorted {
                    section,
                    index,
                    start,
                    previous_end,
                });
            }
        }
        if start <= SURROGATE_END && end >= SURROGATE_START {
            return Err(FontAssetError::IntervalIntersectsSurrogate { section, index, start, end });
        }
        intervals.push((start, end));
        prev_end = Some(end);
    }
    Ok(intervals)
}

/// 解码 FAF1 FontAsset；严格镜像 JS `decodeFontAsset` 的校验顺序与语义。
///
/// 失败返回 [`FontAssetError`]（任意字节输入都不会 panic 或按未校验计数分配）。
/// 校验顺序：长度 >= 128 → magic → version → headerBytes → totalBytes → 载荷校验和 →
/// flags → metrics/xHeight 哨兵 → advanceMode/glyphCount → kern/coverage 标志一致性 →
/// 规范区段偏移与总数 → 各区段范围 → codePoints → advances → kern → 三个区间表 →
/// 保留头字 108..128。
pub fn decode_font_asset(bytes: &[u8]) -> Result<FontAsset, FontAssetError> {
    if bytes.len() < FONT_ASSET_HEADER_BYTES {
        return Err(FontAssetError::TooShort { len: bytes.len(), required: FONT_ASSET_HEADER_BYTES });
    }
    if bytes.get(OFF_MAGIC..OFF_MAGIC + 4) != Some(&FONT_ASSET_MAGIC[..]) {
        return Err(FontAssetError::BadMagic);
    }
    let version = u32_at(bytes, OFF_VERSION)?;
    if version != FONT_ASSET_VERSION {
        return Err(FontAssetError::UnsupportedVersion { found: version, expected: FONT_ASSET_VERSION });
    }
    let header_bytes = u32_at(bytes, OFF_HEADER_BYTES)?;
    if header_bytes != FONT_ASSET_HEADER_BYTES as u32 {
        return Err(FontAssetError::UnsupportedHeaderBytes {
            found: header_bytes,
            expected: FONT_ASSET_HEADER_BYTES as u32,
        });
    }
    let total_bytes = u32_at(bytes, OFF_TOTAL_BYTES)?;
    if u64::from(total_bytes) != bytes.len() as u64 {
        return Err(FontAssetError::TotalBytesMismatch { declared: total_bytes, actual: bytes.len() });
    }
    let stored_checksum = u32_at(bytes, OFF_CHECKSUM)?;
    let payload = bytes
        .get(FONT_ASSET_HEADER_BYTES..)
        .ok_or(FontAssetError::TooShort { len: bytes.len(), required: FONT_ASSET_HEADER_BYTES })?;
    let computed_checksum = fnv1a32_bytes(payload);
    if stored_checksum != computed_checksum {
        return Err(FontAssetError::ChecksumMismatch { stored: stored_checksum, computed: computed_checksum });
    }

    let flags = u32_at(bytes, OFF_FLAGS)?;
    if flags & !KNOWN_FLAGS != 0 {
        return Err(FontAssetError::UnknownFlags { flags });
    }
    let face_index = u32_at(bytes, OFF_FACE_INDEX)?;
    let units_per_em = u32_at(bytes, OFF_UNITS_PER_EM)?;
    if units_per_em == 0 {
        return Err(FontAssetError::UnitsPerEmZero);
    }
    let font_size_px = read_metric(bytes, OFF_FONT_SIZE_PX, "fontSizePx")?;
    if font_size_px <= 0.0 {
        return Err(FontAssetError::NonPositiveMetric { slot: "fontSizePx" });
    }
    let ascent = read_metric(bytes, OFF_ASCENT, "ascent")?;
    if ascent < 0.0 {
        return Err(FontAssetError::NegativeMetric { slot: "ascent" });
    }
    let descent = read_metric(bytes, OFF_DESCENT, "descent")?;
    if descent < 0.0 {
        return Err(FontAssetError::NegativeMetric { slot: "descent" });
    }
    let line_gap = read_metric(bytes, OFF_LINE_GAP, "lineGap")?;
    let has_x_height = flags & FONT_ASSET_FLAG_HAS_XHEIGHT != 0;
    let x_height_stored = read_metric(bytes, OFF_X_HEIGHT, "xHeight")?;
    if !has_x_height && x_height_stored != 0.0 {
        return Err(FontAssetError::XHeightSentinelMismatch);
    }
    if has_x_height && x_height_stored < 0.0 {
        return Err(FontAssetError::NegativeMetric { slot: "xHeight" });
    }
    let font_hash = u32_at(bytes, OFF_FONT_HASH)?;
    let glyph_count = u32_at(bytes, OFF_GLYPH_COUNT)?;
    let advance_mode = u32_at(bytes, OFF_ADVANCE_MODE)?;
    if advance_mode != FONT_ASSET_ADVANCE_MODE_CODEPOINT {
        return Err(FontAssetError::UnsupportedAdvanceMode { found: advance_mode });
    }
    let advance_count = u32_at(bytes, OFF_ADVANCE_COUNT)?;
    if glyph_count != advance_count {
        return Err(FontAssetError::GlyphCountMismatch { glyph_count, advance_count });
    }
    let kern_count = u32_at(bytes, OFF_KERN_COUNT)?;
    let coverage_count = u32_at(bytes, OFF_COVERAGE_COUNT)?;
    let prohibit_start_count = u32_at(bytes, OFF_PROHIBIT_START_COUNT)?;
    let prohibit_end_count = u32_at(bytes, OFF_PROHIBIT_END_COUNT)?;
    let has_kern_flag = flags & FONT_ASSET_FLAG_HAS_KERN != 0;
    if has_kern_flag != (kern_count > 0) {
        return Err(FontAssetError::KernFlagMismatch { has_kern_flag, kern_count });
    }
    let has_coverage_flag = flags & FONT_ASSET_FLAG_HAS_COVERAGE != 0;
    if has_coverage_flag != (coverage_count > 0) {
        return Err(FontAssetError::CoverageFlagMismatch { has_coverage_flag, coverage_count });
    }

    let codepoints_offset = u32_at(bytes, OFF_CODEPOINTS_OFFSET)?;
    let advances_offset = u32_at(bytes, OFF_ADVANCES_OFFSET)?;
    let kern_offset = u32_at(bytes, OFF_KERN_OFFSET)?;
    let coverage_offset = u32_at(bytes, OFF_COVERAGE_OFFSET)?;
    let prohibit_start_offset = u32_at(bytes, OFF_PROHIBIT_START_OFFSET)?;
    let prohibit_end_offset = u32_at(bytes, OFF_PROHIBIT_END_OFFSET)?;

    // 规范区段布局：计数全部提升到 u64 做 checked 布局计算（JS 用 double 精确整数等价）。
    let n = u64::from(advance_count);
    let k = u64::from(kern_count);
    let cov = u64::from(coverage_count);
    let ps = u64::from(prohibit_start_count);
    let pe = u64::from(prohibit_end_count);
    let expected_codepoints = FONT_ASSET_HEADER_BYTES as u64;
    let expected_advances = expected_codepoints + 4 * n;
    let expected_kern = expected_advances + 4 * n;
    let expected_coverage = expected_kern + FONT_ASSET_KERN_RECORD_BYTES as u64 * k;
    let expected_prohibit_start = expected_coverage + FONT_ASSET_INTERVAL_BYTES as u64 * cov;
    let expected_prohibit_end = expected_prohibit_start + FONT_ASSET_INTERVAL_BYTES as u64 * ps;
    let expected_total = expected_prohibit_end + FONT_ASSET_INTERVAL_BYTES as u64 * pe;
    if u64::from(codepoints_offset) != expected_codepoints
        || u64::from(advances_offset) != expected_advances
        || u64::from(kern_offset) != expected_kern
        || u64::from(coverage_offset) != expected_coverage
        || u64::from(prohibit_start_offset) != expected_prohibit_start
        || u64::from(prohibit_end_offset) != expected_prohibit_end
        || u64::from(total_bytes) != expected_total
    {
        return Err(FontAssetError::LayoutMismatch);
    }

    // 所有区段范围先对真实缓冲长度校验，再按 count 分配。
    let codepoints_range = section_range("codePoints", codepoints_offset, 4 * n, bytes.len())?;
    let advances_range = section_range("advances", advances_offset, 4 * n, bytes.len())?;
    let kern_range = section_range("kern", kern_offset, FONT_ASSET_KERN_RECORD_BYTES as u64 * k, bytes.len())?;
    let coverage_range = section_range("coverageIntervals", coverage_offset, FONT_ASSET_INTERVAL_BYTES as u64 * cov, bytes.len())?;
    let prohibit_start_range =
        section_range("prohibitStartIntervals", prohibit_start_offset, FONT_ASSET_INTERVAL_BYTES as u64 * ps, bytes.len())?;
    let prohibit_end_range =
        section_range("prohibitEndIntervals", prohibit_end_offset, FONT_ASSET_INTERVAL_BYTES as u64 * pe, bytes.len())?;

    let mut code_points = Vec::with_capacity(advance_count as usize);
    let mut prev_code_point: Option<u32> = None;
    for index in 0..advance_count as usize {
        let cp = u32_at(bytes, codepoints_range.0 + index * 4)?;
        if cp > MAX_CODE_POINT {
            return Err(FontAssetError::CodePointOutOfRange { index, value: cp });
        }
        if (SURROGATE_START..=SURROGATE_END).contains(&cp) {
            return Err(FontAssetError::SurrogateCodePoint { index, value: cp });
        }
        if let Some(previous) = prev_code_point {
            if cp <= previous {
                return Err(FontAssetError::CodePointsNotAscending { index, value: cp, previous });
            }
        }
        code_points.push(cp);
        prev_code_point = Some(cp);
    }

    let mut advances = Vec::with_capacity(advance_count as usize);
    for index in 0..advance_count as usize {
        let value = normalize_zero(f32_at(bytes, advances_range.0 + index * 4)?);
        if !value.is_finite() {
            return Err(FontAssetError::NonFiniteAdvance { index });
        }
        if value < 0.0 {
            return Err(FontAssetError::NegativeAdvance { index });
        }
        advances.push(value);
    }

    let mut kern_pairs = Vec::with_capacity(kern_count as usize);
    let mut prev_kern: Option<(u32, u32)> = None;
    for index in 0..kern_count as usize {
        let offset = kern_range.0 + index * FONT_ASSET_KERN_RECORD_BYTES;
        let left = u32_at(bytes, offset)?;
        let right = u32_at(bytes, offset + 4)?;
        let value = normalize_zero(f32_at(bytes, offset + 8)?);
        let reserved = u32_at(bytes, offset + 12)?;
        if !value.is_finite() {
            return Err(FontAssetError::NonFiniteKernValue { index });
        }
        if reserved != 0 {
            return Err(FontAssetError::KernReservedNonZero { index, value: reserved });
        }
        if left > MAX_CODE_POINT || right > MAX_CODE_POINT {
            return Err(FontAssetError::KernCodePointOutOfRange { index, left, right });
        }
        if value == 0.0 {
            return Err(FontAssetError::KernValueZero { index });
        }
        if let Some((prev_left, prev_right)) = prev_kern {
            if left < prev_left || (left == prev_left && right <= prev_right) {
                return Err(FontAssetError::KernNotSorted { index, left, right });
            }
        }
        kern_pairs.push(KernEntry { left, right, value });
        prev_kern = Some((left, right));
    }

    let coverage_intervals = decode_intervals(bytes, "coverageIntervals", coverage_range, coverage_count)?;
    let prohibit_start_intervals =
        decode_intervals(bytes, "prohibitStartIntervals", prohibit_start_range, prohibit_start_count)?;
    let prohibit_end_intervals =
        decode_intervals(bytes, "prohibitEndIntervals", prohibit_end_range, prohibit_end_count)?;

    let mut reserved_offset = OFF_RESERVED;
    while reserved_offset < FONT_ASSET_HEADER_BYTES {
        let value = u32_at(bytes, reserved_offset)?;
        if value != 0 {
            return Err(FontAssetError::ReservedHeaderNonZero { offset: reserved_offset, value });
        }
        reserved_offset += 4;
    }

    Ok(FontAsset {
        version,
        flags,
        face_index,
        font_hash,
        metrics: FontMetrics {
            units_per_em,
            font_size_px,
            ascent,
            descent,
            line_gap,
            x_height: has_x_height.then_some(x_height_stored),
        },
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

impl FontAsset {
    /// xHeight 是否实测（HAS_XHEIGHT 置位；`metrics.x_height.is_some()`）。
    pub fn has_x_height(&self) -> bool {
        self.metrics.x_height.is_some()
    }

    /// 是否存在 kern 表（HAS_KERN 置位且表非空，解码保证二者一致）。
    pub fn has_kern(&self) -> bool {
        self.flags & FONT_ASSET_FLAG_HAS_KERN != 0
    }

    /// 是否存在 cmap 覆盖区间表（HAS_COVERAGE 置位且表非空）。
    pub fn has_coverage(&self) -> bool {
        self.flags & FONT_ASSET_FLAG_HAS_COVERAGE != 0
    }

    /// 镜像 JS `advanceForCodePoint`：在严格升序的稀疏 code point 表上二分；
    /// 缺失返回 `None`（JS 返回 `undefined`）。
    pub fn advance_for_code_point(&self, code_point: u32) -> Option<f32> {
        let code_points = &self.code_points;
        let mut lo = 0usize;
        let mut hi = code_points.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let cp = code_points[mid];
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

    /// 镜像 JS `kernForPair`：在按 `(left, right)` 严格升序的 kern 表上二分；
    /// 缺失返回 `0.0`（JS 返回数字 `0`，0 kern 是隐式默认值）。
    pub fn kern_for_pair(&self, left: u32, right: u32) -> f32 {
        let pairs = &self.kern_pairs;
        let mut lo = 0usize;
        let mut hi = pairs.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let entry = &pairs[mid];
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

    /// 镜像 JS `codePointInIntervals`：闭区间成员判断（区间必须已排序且不重叠）。
    pub fn code_point_in_intervals(intervals: &[CodePointRange], code_point: u32) -> bool {
        let mut lo = 0usize;
        let mut hi = intervals.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let (start, end) = intervals[mid];
            if code_point < start {
                hi = mid;
            } else if code_point > end {
                lo = mid + 1;
            } else {
                return true;
            }
        }
        false
    }

    /// 该 code point 是否在 cmap 覆盖区间内。
    ///
    /// 覆盖区段缺失（HAS_COVERAGE=0）时区间表为空，恒返回 `false`——与 JS
    /// `codePointInIntervals(decoded.coverageIntervals, cp)` 完全一致；缺表不代表全覆盖。
    pub fn is_covered(&self, code_point: u32) -> bool {
        Self::code_point_in_intervals(&self.coverage_intervals, code_point)
    }

    /// 该 code point 是否禁止出现在行首（kinsoku 禁则类）。
    pub fn is_prohibit_line_start(&self, code_point: u32) -> bool {
        Self::code_point_in_intervals(&self.prohibit_start_intervals, code_point)
    }

    /// 该 code point 是否禁止出现在行尾（kinsoku 禁则类）。
    pub fn is_prohibit_line_end(&self, code_point: u32) -> bool {
        Self::code_point_in_intervals(&self.prohibit_end_intervals, code_point)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE_BYTES: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/font_asset_v1.faf1"
    ));
    const EXPECTED_JSON: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/font_asset_v1.expected.json"
    ));

    fn expected_root() -> Value {
        serde_json::from_str(EXPECTED_JSON).expect("expected fixture JSON parses")
    }

    fn json_u32(value: &Value, label: &str) -> u32 {
        let raw = value.as_u64().unwrap_or_else(|| panic!("{label} must be an unsigned integer JSON number"));
        u32::try_from(raw).unwrap_or_else(|_| panic!("{label} out of u32 range: {raw}"))
    }

    fn assert_f32_json_eq(actual: f32, expected: &Value, label: &str) {
        let expected_f64 = expected.as_f64().unwrap_or_else(|| panic!("{label} must be a JSON number"));
        let delta = (f64::from(actual) - expected_f64).abs();
        assert!(delta <= 1e-5, "{label}: |{actual} - {expected_f64}| = {delta} exceeds 1e-5");
        // serde_json's default (no `float_roundtrip` feature) decimal parser is
        // best-effort and can be 1 f64 ULP off on 17-digit decimals; rounding the
        // parsed JSON number back to f32 must still reproduce the exact JS f32 bits.
        assert_eq!(
            actual.to_bits(),
            (expected_f64 as f32).to_bits(),
            "{label}: expected JSON number must map to the identical f32 bits (JS f32 == Rust f32)"
        );
    }

    fn assert_optional_f32_json(actual: Option<f32>, expected: &Value, label: &str) {
        if expected.is_null() {
            assert!(actual.is_none(), "{label}: expected JS null -> None, got {actual:?}");
        } else {
            let value = actual.unwrap_or_else(|| panic!("{label}: expected a number, got None"));
            assert_f32_json_eq(value, expected, label);
        }
    }

    fn assert_u32_list(actual: &[u32], expected: &Value, label: &str) {
        let array = expected.as_array().unwrap_or_else(|| panic!("{label} must be a JSON array"));
        assert_eq!(actual.len(), array.len(), "{label} length");
        for (index, (value, item)) in actual.iter().zip(array.iter()).enumerate() {
            assert_eq!(*value, json_u32(item, &format!("{label}[{index}]")), "{label}[{index}]");
        }
    }

    fn assert_f32_list(actual: &[f32], expected: &Value, label: &str) {
        let array = expected.as_array().unwrap_or_else(|| panic!("{label} must be a JSON array"));
        assert_eq!(actual.len(), array.len(), "{label} length");
        for (index, (value, item)) in actual.iter().zip(array.iter()).enumerate() {
            assert_f32_json_eq(*value, item, &format!("{label}[{index}]"));
        }
    }

    fn assert_intervals(actual: &[CodePointRange], expected: &Value, label: &str) {
        let array = expected.as_array().unwrap_or_else(|| panic!("{label} must be a JSON array"));
        assert_eq!(actual.len(), array.len(), "{label} length");
        for (index, ((start, end), item)) in actual.iter().zip(array.iter()).enumerate() {
            assert_eq!(
                *start,
                json_u32(&item["start"], &format!("{label}[{index}].start")),
                "{label}[{index}].start"
            );
            assert_eq!(
                *end,
                json_u32(&item["end"], &format!("{label}[{index}].end")),
                "{label}[{index}].end"
            );
        }
    }

    fn flags_of(has_x_height: bool, has_kern: bool, has_coverage: bool) -> u32 {
        (if has_x_height { FONT_ASSET_FLAG_HAS_XHEIGHT } else { 0 })
            | (if has_kern { FONT_ASSET_FLAG_HAS_KERN } else { 0 })
            | (if has_coverage { FONT_ASSET_FLAG_HAS_COVERAGE } else { 0 })
    }

    fn put_u32(bytes: &mut [u8], offset: usize, value: u32) {
        bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn put_f32(bytes: &mut [u8], offset: usize, value: f32) {
        put_u32(bytes, offset, value.to_bits());
    }

    fn reseal(bytes: &mut [u8]) {
        let checksum = fnv1a32_bytes(&bytes[FONT_ASSET_HEADER_BYTES..]);
        put_u32(bytes, OFF_CHECKSUM, checksum);
    }

    #[derive(Clone)]
    struct SynthAsset {
        flags: u32,
        units_per_em: u32,
        font_size_px: f32,
        ascent: f32,
        descent: f32,
        line_gap: f32,
        x_height: f32,
        face_index: u32,
        font_hash: u32,
        code_points: Vec<u32>,
        advances: Vec<f32>,
        kern: Vec<(u32, u32, f32)>,
        coverage: Vec<CodePointRange>,
        prohibit_start: Vec<CodePointRange>,
        prohibit_end: Vec<CodePointRange>,
    }

    impl SynthAsset {
        fn empty() -> Self {
            Self {
                flags: 0,
                units_per_em: 2048,
                font_size_px: 16.0,
                ascent: 12.0,
                descent: 4.0,
                line_gap: 0.5,
                x_height: 0.0,
                face_index: 0,
                font_hash: 0x1234_5678,
                code_points: Vec::new(),
                advances: Vec::new(),
                kern: Vec::new(),
                coverage: Vec::new(),
                prohibit_start: Vec::new(),
                prohibit_end: Vec::new(),
            }
        }

        fn encode(&self) -> Vec<u8> {
            assert_eq!(self.code_points.len(), self.advances.len(), "synthetic advances parallel");
            let n = u32::try_from(self.code_points.len()).expect("code point count fits u32");
            let k = u32::try_from(self.kern.len()).expect("kern count fits u32");
            let cov = u32::try_from(self.coverage.len()).expect("coverage count fits u32");
            let ps = u32::try_from(self.prohibit_start.len()).expect("prohibit start count fits u32");
            let pe = u32::try_from(self.prohibit_end.len()).expect("prohibit end count fits u32");
            let codepoints_offset = FONT_ASSET_HEADER_BYTES as u32;
            let advances_offset = codepoints_offset + 4 * n;
            let kern_offset = advances_offset + 4 * n;
            let coverage_offset = kern_offset + FONT_ASSET_KERN_RECORD_BYTES as u32 * k;
            let prohibit_start_offset = coverage_offset + FONT_ASSET_INTERVAL_BYTES as u32 * cov;
            let prohibit_end_offset = prohibit_start_offset + FONT_ASSET_INTERVAL_BYTES as u32 * ps;
            let total_bytes = prohibit_end_offset + FONT_ASSET_INTERVAL_BYTES as u32 * pe;
            let mut out = vec![0u8; total_bytes as usize];
            out[OFF_MAGIC..OFF_MAGIC + 4].copy_from_slice(&FONT_ASSET_MAGIC);
            put_u32(&mut out, OFF_VERSION, FONT_ASSET_VERSION);
            put_u32(&mut out, OFF_FLAGS, self.flags);
            put_u32(&mut out, OFF_HEADER_BYTES, FONT_ASSET_HEADER_BYTES as u32);
            put_u32(&mut out, OFF_TOTAL_BYTES, total_bytes);
            put_u32(&mut out, OFF_FACE_INDEX, self.face_index);
            put_u32(&mut out, OFF_UNITS_PER_EM, self.units_per_em);
            put_f32(&mut out, OFF_FONT_SIZE_PX, self.font_size_px);
            put_f32(&mut out, OFF_ASCENT, self.ascent);
            put_f32(&mut out, OFF_DESCENT, self.descent);
            put_f32(&mut out, OFF_LINE_GAP, self.line_gap);
            put_f32(&mut out, OFF_X_HEIGHT, self.x_height);
            put_u32(&mut out, OFF_FONT_HASH, self.font_hash);
            put_u32(&mut out, OFF_GLYPH_COUNT, n);
            put_u32(&mut out, OFF_ADVANCE_MODE, FONT_ASSET_ADVANCE_MODE_CODEPOINT);
            put_u32(&mut out, OFF_ADVANCE_COUNT, n);
            put_u32(&mut out, OFF_KERN_COUNT, k);
            put_u32(&mut out, OFF_COVERAGE_COUNT, cov);
            put_u32(&mut out, OFF_PROHIBIT_START_COUNT, ps);
            put_u32(&mut out, OFF_PROHIBIT_END_COUNT, pe);
            put_u32(&mut out, OFF_CODEPOINTS_OFFSET, codepoints_offset);
            put_u32(&mut out, OFF_ADVANCES_OFFSET, advances_offset);
            put_u32(&mut out, OFF_KERN_OFFSET, kern_offset);
            put_u32(&mut out, OFF_COVERAGE_OFFSET, coverage_offset);
            put_u32(&mut out, OFF_PROHIBIT_START_OFFSET, prohibit_start_offset);
            put_u32(&mut out, OFF_PROHIBIT_END_OFFSET, prohibit_end_offset);
            for index in 0..self.code_points.len() {
                put_u32(&mut out, codepoints_offset as usize + index * 4, self.code_points[index]);
                put_f32(&mut out, advances_offset as usize + index * 4, self.advances[index]);
            }
            for (index, &(left, right, value)) in self.kern.iter().enumerate() {
                let offset = kern_offset as usize + index * FONT_ASSET_KERN_RECORD_BYTES;
                put_u32(&mut out, offset, left);
                put_u32(&mut out, offset + 4, right);
                put_f32(&mut out, offset + 8, value);
                put_u32(&mut out, offset + 12, 0);
            }
            let write_intervals = |out: &mut [u8], base: usize, intervals: &[CodePointRange]| {
                for (index, &(start, end)) in intervals.iter().enumerate() {
                    put_u32(out, base + index * FONT_ASSET_INTERVAL_BYTES, start);
                    put_u32(out, base + index * FONT_ASSET_INTERVAL_BYTES + 4, end);
                }
            };
            write_intervals(&mut out, coverage_offset as usize, &self.coverage);
            write_intervals(&mut out, prohibit_start_offset as usize, &self.prohibit_start);
            write_intervals(&mut out, prohibit_end_offset as usize, &self.prohibit_end);
            reseal(&mut out);
            out
        }
    }

    fn table_asset() -> SynthAsset {
        SynthAsset {
            flags: flags_of(true, true, true),
            x_height: 8.0,
            code_points: vec![0x20, 0x41, 0x42, 0xd7ff, 0xe000, 0x1f600],
            advances: vec![4.0, 9.5, 10.0, 16.0, 16.0, 16.0],
            kern: vec![(0x41, 0x56, -1.25), (0x42, 0x41, 0.5), (0x1f600, 0x1f601, -0.5)],
            coverage: vec![(0x20, 0x41), (0xd7b0, 0xd7ff), (0xe000, 0xe0ff), (0x1f600, 0x1f64f)],
            prohibit_start: vec![(0x3041, 0x3045), (0x30fb, 0x30fc)],
            prohibit_end: vec![(0x28, 0x28), (0x300c, 0x300c)],
            ..SynthAsset::empty()
        }
    }

    fn table_offsets(asset: &SynthAsset) -> (usize, usize, usize, usize, usize, usize) {
        let n = asset.code_points.len();
        let k = asset.kern.len();
        let codepoints = FONT_ASSET_HEADER_BYTES;
        let advances = codepoints + 4 * n;
        let kern = advances + 4 * n;
        let coverage = kern + FONT_ASSET_KERN_RECORD_BYTES * k;
        let prohibit_start = coverage + FONT_ASSET_INTERVAL_BYTES * asset.coverage.len();
        let prohibit_end = prohibit_start + FONT_ASSET_INTERVAL_BYTES * asset.prohibit_start.len();
        (codepoints, advances, kern, coverage, prohibit_start, prohibit_end)
    }

    #[test]
    fn m1470_fixture_decode_matches_js_expected_metrics_tables_and_checksum() {
        let root = expected_root();
        let expected = &root["decoded"];
        let asset = decode_font_asset(FIXTURE_BYTES).expect("committed JS-encoded FAF1 fixture must decode");
        assert_eq!(json_u32(&root["byteLength"], "byteLength") as usize, FIXTURE_BYTES.len());
        assert_eq!(json_u32(&root["headerBytes"], "headerBytes") as usize, FONT_ASSET_HEADER_BYTES);
        let stored_checksum = u32_at(FIXTURE_BYTES, OFF_CHECKSUM).expect("fixture checksum slot");
        assert_eq!(stored_checksum, json_u32(&root["checksum"], "checksum"));
        assert_eq!(stored_checksum, fnv1a32_bytes(&FIXTURE_BYTES[FONT_ASSET_HEADER_BYTES..]));

        assert_eq!(asset.version, FONT_ASSET_VERSION);
        assert_eq!(asset.version, json_u32(&expected["version"], "version"));
        assert_eq!(asset.flags, json_u32(&expected["flags"], "flags"));
        assert_eq!(
            asset.flags,
            FONT_ASSET_FLAG_HAS_XHEIGHT | FONT_ASSET_FLAG_HAS_KERN | FONT_ASSET_FLAG_HAS_COVERAGE
        );
        assert_eq!(asset.face_index, json_u32(&expected["faceIndex"], "faceIndex"));
        assert_eq!(asset.face_index, 2);
        assert_eq!(asset.font_hash, json_u32(&expected["fontHash"], "fontHash"));
        assert_eq!(asset.font_hash, 0x5eed_fa11);

        assert_eq!(asset.metrics.units_per_em, json_u32(&expected["unitsPerEm"], "unitsPerEm"));
        assert_eq!(asset.metrics.units_per_em, 2048);
        assert_f32_json_eq(asset.metrics.font_size_px, &expected["fontSizePx"], "fontSizePx");
        assert_f32_json_eq(asset.metrics.ascent, &expected["ascent"], "ascent");
        assert_f32_json_eq(asset.metrics.descent, &expected["descent"], "descent");
        assert_f32_json_eq(asset.metrics.line_gap, &expected["lineGap"], "lineGap");
        assert_optional_f32_json(asset.metrics.x_height, &expected["xHeight"], "xHeight");
        assert_eq!(
            asset.has_x_height(),
            expected["hasXHeight"].as_bool().expect("hasXHeight bool")
        );
        assert!(asset.has_x_height());
        assert_eq!(asset.metrics.x_height, Some(1082.0 / 128.0));
        assert_eq!(asset.metrics.ascent, 1638.0 / 128.0);
        assert_eq!(asset.metrics.descent, 410.0 / 128.0, "descent is the px magnitude of raw -410 units");
        assert_eq!(asset.metrics.line_gap, 67.0 / 128.0);

        assert_eq!(asset.glyph_count, json_u32(&expected["glyphCount"], "glyphCount"));
        assert_eq!(asset.glyph_count, asset.code_points.len() as u32);
        assert_eq!(asset.advance_mode, json_u32(&expected["advanceMode"], "advanceMode"));
        assert_eq!(asset.advance_mode, FONT_ASSET_ADVANCE_MODE_CODEPOINT);
        assert_u32_list(&asset.code_points, &expected["codePoints"], "codePoints");
        assert_f32_list(&asset.advances, &expected["advances"], "advances");
        assert_eq!(asset.code_points.len(), asset.advances.len());
        assert!(asset.code_points.len() >= 80);

        let kern_expected = expected["kernPairs"].as_array().expect("kernPairs array");
        assert_eq!(asset.kern_pairs.len(), kern_expected.len());
        for (index, (entry, item)) in asset.kern_pairs.iter().zip(kern_expected.iter()).enumerate() {
            assert_eq!(entry.left, json_u32(&item["left"], &format!("kernPairs[{index}].left")));
            assert_eq!(entry.right, json_u32(&item["right"], &format!("kernPairs[{index}].right")));
            assert_f32_json_eq(entry.value, &item["value"], &format!("kernPairs[{index}].value"));
            assert_ne!(entry.value, 0.0, "stored kern value must be non-zero");
        }
        assert_intervals(&asset.coverage_intervals, &expected["coverageIntervals"], "coverageIntervals");
        assert_intervals(
            &asset.prohibit_start_intervals,
            &expected["prohibitStartIntervals"],
            "prohibitStartIntervals",
        );
        assert_intervals(&asset.prohibit_end_intervals, &expected["prohibitEndIntervals"], "prohibitEndIntervals");

        // Named M1427 kinsoku chars resolve through the decoded tables.
        for cp in [0x30fc, 0x3005, 0x30fb, 0x3041, 0x3083, 0x30c3, 0x30a1, 0x30f5, 0x309d] {
            assert!(asset.is_prohibit_line_start(cp), "U+{cp:04X} must be prohibit-start");
        }
        for cp in [0xff08, 0x3010, 0x300c, 0x28, 0x5b] {
            assert!(asset.is_prohibit_line_end(cp), "U+{cp:04X} must be prohibit-end");
        }
        assert!(!asset.is_prohibit_line_start(0xff08));
        assert!(!asset.is_prohibit_line_end(0x30fc));
    }

    #[test]
    fn m1470_probe_codepoints_match_js_advance_coverage_and_kinsoku_json() {
        let root = expected_root();
        let asset = decode_font_asset(FIXTURE_BYTES).expect("fixture decodes");
        let probes = root["probes"]["codePoints"].as_array().expect("probes.codePoints array");
        assert!(probes.len() >= 200, "expected JSON must carry >=200 codepoint probes, got {}", probes.len());
        let mut advance_hits = 0usize;
        let mut advance_misses = 0usize;
        let mut covered_hits = 0usize;
        let mut prohibit_start_hits = 0usize;
        let mut prohibit_end_hits = 0usize;
        for (index, probe) in probes.iter().enumerate() {
            let cp = json_u32(&probe["codePoint"], &format!("probes.codePoints[{index}].codePoint"));
            let actual_advance = asset.advance_for_code_point(cp);
            if probe["advance"].is_null() {
                assert!(
                    actual_advance.is_none(),
                    "probe[{index}] U+{cp:04X}: JS undefined advance must map to None, got {actual_advance:?}"
                );
                advance_misses += 1;
            } else {
                let actual = actual_advance
                    .unwrap_or_else(|| panic!("probe[{index}] U+{cp:04X}: JS has an advance but Rust returned None"));
                assert_f32_json_eq(actual, &probe["advance"], &format!("probes[{index}] U+{cp:04X} advance"));
                advance_hits += 1;
            }
            let covered = probe["covered"].as_bool().expect("covered bool");
            assert_eq!(asset.is_covered(cp), covered, "probe[{index}] U+{cp:04X} covered");
            assert_eq!(
                FontAsset::code_point_in_intervals(&asset.coverage_intervals, cp),
                covered,
                "probe[{index}] U+{cp:04X} code_point_in_intervals(coverage)"
            );
            let prohibit_start = probe["prohibitLineStart"].as_bool().expect("prohibitLineStart bool");
            assert_eq!(
                asset.is_prohibit_line_start(cp),
                prohibit_start,
                "probe[{index}] U+{cp:04X} prohibitLineStart"
            );
            assert_eq!(
                FontAsset::code_point_in_intervals(&asset.prohibit_start_intervals, cp),
                prohibit_start,
                "probe[{index}] U+{cp:04X} code_point_in_intervals(prohibitStart)"
            );
            let prohibit_end = probe["prohibitLineEnd"].as_bool().expect("prohibitLineEnd bool");
            assert_eq!(asset.is_prohibit_line_end(cp), prohibit_end, "probe[{index}] U+{cp:04X} prohibitLineEnd");
            assert_eq!(
                FontAsset::code_point_in_intervals(&asset.prohibit_end_intervals, cp),
                prohibit_end,
                "probe[{index}] U+{cp:04X} code_point_in_intervals(prohibitEnd)"
            );
            if covered { covered_hits += 1; }
            if prohibit_start { prohibit_start_hits += 1; }
            if prohibit_end { prohibit_end_hits += 1; }
        }
        assert!(advance_hits > 0 && advance_misses > 0, "probes must cover advance hits and misses");
        assert!(covered_hits > 0 && prohibit_start_hits > 0 && prohibit_end_hits > 0);

        assert_eq!(asset.advance_for_code_point(0x1f600), Some(16.0));
        assert_eq!(asset.advance_for_code_point(0xd7ff), Some(16.0));
        assert_eq!(asset.advance_for_code_point(0xe000), Some(7.75));
        assert_eq!(asset.advance_for_code_point(0x10ffff), Some(16.0));
        assert_eq!(asset.advance_for_code_point(0xd800), None);
        assert_eq!(asset.advance_for_code_point(0x110000), None);
        assert!(asset.is_covered(0x1f600));
        assert!(!asset.is_covered(0xd800));
    }

    #[test]
    fn m1470_probe_kern_pairs_match_js_kern_for_pair_json() {
        let root = expected_root();
        let asset = decode_font_asset(FIXTURE_BYTES).expect("fixture decodes");
        let probes = root["probes"]["kernPairs"].as_array().expect("probes.kernPairs array");
        assert!(probes.len() >= 100, "expected JSON must carry >=100 kern probes, got {}", probes.len());
        let mut hits = 0usize;
        let mut misses = 0usize;
        for (index, probe) in probes.iter().enumerate() {
            let left = json_u32(&probe["left"], &format!("probes.kernPairs[{index}].left"));
            let right = json_u32(&probe["right"], &format!("probes.kernPairs[{index}].right"));
            let value = asset.kern_for_pair(left, right);
            assert_f32_json_eq(value, &probe["value"], &format!("probes.kernPairs[{index}] ({left}, {right})"));
            if value == 0.0 { misses += 1; } else { hits += 1; }
        }
        assert!(hits > 0 && misses > 0, "probes must cover stored kern pairs and absent-pair 0 defaults");
        assert_eq!(asset.kern_for_pair(0x41, 0x56), -1.25);
        assert_eq!(asset.kern_for_pair(0x57, 0x41), 0.25);
        assert_eq!(asset.kern_for_pair(0x41, 0x42), 0.0, "zero-value input kern pair is dropped");
        assert_eq!(asset.kern_for_pair(0x1f600, 0x1f601), -0.5);
        assert_eq!(asset.kern_for_pair(0x10ffff, 0x10fffe), -0.25);
        assert_eq!(asset.kern_for_pair(0x110000, 0x41), 0.0);
    }

    #[test]
    fn m1470_synthetic_all_flag_combinations_and_empty_tables() {
        for has_x_height in [false, true] {
            for has_kern in [false, true] {
                for has_coverage in [false, true] {
                    let mut synth = SynthAsset::empty();
                    synth.flags = flags_of(has_x_height, has_kern, has_coverage);
                    synth.x_height = if has_x_height { 9.25 } else { 0.0 };
                    synth.code_points = vec![0x20, 0x41, 0x1f600];
                    synth.advances = vec![4.0, 9.5, 16.0];
                    synth.prohibit_start = vec![(0x3005, 0x3005), (0x30fc, 0x30fc)];
                    synth.prohibit_end = vec![(0x300c, 0x300c), (0xff08, 0xff08)];
                    if has_kern {
                        synth.kern = vec![(0x41, 0x56, -1.25)];
                    }
                    if has_coverage {
                        synth.coverage = vec![(0x20, 0x41), (0x1f600, 0x1f64f)];
                    }
                    let bytes = synth.encode();
                    let decoded = decode_font_asset(&bytes).unwrap_or_else(|err| {
                        panic!("flags x={has_x_height} k={has_kern} c={has_coverage} must decode: {err}")
                    });
                    assert_eq!(decoded.flags, synth.flags);
                    assert_eq!(decoded.has_x_height(), has_x_height);
                    assert_eq!(decoded.metrics.x_height, has_x_height.then_some(9.25));
                    assert_eq!(decoded.has_kern(), has_kern);
                    assert_eq!(decoded.has_coverage(), has_coverage);
                    assert_eq!(decoded.kern_pairs.len(), if has_kern { 1 } else { 0 });
                    assert_eq!(decoded.coverage_intervals.len(), if has_coverage { 2 } else { 0 });
                    assert_eq!(decoded.kern_for_pair(0x41, 0x56), if has_kern { -1.25 } else { 0.0 });
                    assert_eq!(decoded.kern_for_pair(0x10ffff, 0x10ffff), 0.0);
                    assert_eq!(decoded.advance_for_code_point(0x41), Some(9.5));
                    assert_eq!(decoded.advance_for_code_point(0x42), None);
                    assert_eq!(decoded.advance_for_code_point(0x1f600), Some(16.0));
                    assert_eq!(decoded.is_covered(0x41), has_coverage);
                    assert_eq!(decoded.is_covered(0x1f600), has_coverage);
                    assert!(!decoded.is_covered(0x42));
                    assert!(decoded.is_prohibit_line_start(0x30fc));
                    assert!(decoded.is_prohibit_line_start(0x3005));
                    assert!(!decoded.is_prohibit_line_start(0x41));
                    assert!(decoded.is_prohibit_line_end(0xff08));
                    assert!(decoded.is_prohibit_line_end(0x300c));
                    assert!(!decoded.is_prohibit_line_end(0xff0c));
                    assert_eq!(decoded.face_index, 0);
                    assert_eq!(decoded.font_hash, 0x1234_5678);
                }
            }
        }

        // Fully empty payload with every flag clear (totalBytes == header only).
        let empty_bytes = SynthAsset::empty().encode();
        assert_eq!(empty_bytes.len(), FONT_ASSET_HEADER_BYTES);
        let decoded = decode_font_asset(&empty_bytes).expect("header-only FAF1 asset decodes");
        assert_eq!(decoded.flags, 0);
        assert_eq!(decoded.metrics.x_height, None);
        assert!(!decoded.has_x_height());
        assert!(!decoded.has_kern());
        assert!(!decoded.has_coverage());
        assert!(decoded.code_points.is_empty());
        assert!(decoded.advances.is_empty());
        assert!(decoded.kern_pairs.is_empty());
        assert!(decoded.coverage_intervals.is_empty());
        assert_eq!(decoded.advance_for_code_point(0), None);
        assert_eq!(decoded.advance_for_code_point(0x41), None);
        assert_eq!(decoded.kern_for_pair(0x41, 0x41), 0.0);
        assert!(!decoded.is_covered(0x41));
        assert!(!decoded.is_prohibit_line_start(0x41));
        assert!(!decoded.is_prohibit_line_end(0x41));

        // Real measured xHeight = 0 is distinguishable from the missing sentinel.
        let mut measured_zero = SynthAsset::empty();
        measured_zero.flags = FONT_ASSET_FLAG_HAS_XHEIGHT;
        measured_zero.x_height = 0.0;
        let decoded_zero = decode_font_asset(&measured_zero.encode()).expect("measured zero xHeight decodes");
        assert_eq!(decoded_zero.metrics.x_height, Some(0.0));
        assert!(decoded_zero.has_x_height());
    }

    #[test]
    fn m1470_truncation_and_overlong_buffers_fail_closed_without_panic() {
        for cut in 0..FONT_ASSET_HEADER_BYTES {
            let result = decode_font_asset(&FIXTURE_BYTES[..cut]);
            assert!(
                matches!(result, Err(FontAssetError::TooShort { len, required: FONT_ASSET_HEADER_BYTES }) if len == cut),
                "cut {cut} must be TooShort"
            );
        }
        let total = FIXTURE_BYTES.len();
        for cut in [
            FONT_ASSET_HEADER_BYTES,
            FONT_ASSET_HEADER_BYTES + 1,
            FONT_ASSET_HEADER_BYTES + 4,
            600,
            total / 2,
            total - 1,
        ] {
            let result = decode_font_asset(&FIXTURE_BYTES[..cut]);
            assert!(matches!(result, Err(FontAssetError::TotalBytesMismatch { .. })), "interior cut {cut} must be rejected");
        }
        for extra in [1usize, 4, 8, 64] {
            let mut padded = FIXTURE_BYTES.to_vec();
            padded.extend(std::iter::repeat(0u8).take(extra));
            let result = decode_font_asset(&padded);
            assert!(matches!(result, Err(FontAssetError::TotalBytesMismatch { .. })), "over-long (+{extra}) must be rejected");
        }
        // Checksum slot and payload flips break the FNV-1a32 integrity check.
        let mut checksum_flip = FIXTURE_BYTES.to_vec();
        let stored = u32_at(&checksum_flip, OFF_CHECKSUM).unwrap();
        put_u32(&mut checksum_flip, OFF_CHECKSUM, stored ^ 1);
        assert!(matches!(decode_font_asset(&checksum_flip), Err(FontAssetError::ChecksumMismatch { .. })));
        for offset in [FONT_ASSET_HEADER_BYTES, FONT_ASSET_HEADER_BYTES + 13, total - 1] {
            let mut flipped = FIXTURE_BYTES.to_vec();
            flipped[offset] ^= 0x5a;
            assert!(
                matches!(decode_font_asset(&flipped), Err(FontAssetError::ChecksumMismatch { .. })),
                "payload flip at {offset}"
            );
        }
    }

    #[test]
    fn m1470_header_gates_reject_bad_magic_version_size_flags_reserved_and_metrics() {
        for index in 0..4 {
            let mut bad = FIXTURE_BYTES.to_vec();
            bad[index] ^= 0xff;
            assert!(matches!(decode_font_asset(&bad), Err(FontAssetError::BadMagic)), "magic byte {index}");
        }
        for version in [0u32, 2, 0xffff_ffff] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_u32(&mut bad, OFF_VERSION, version);
            assert_eq!(
                decode_font_asset(&bad),
                Err(FontAssetError::UnsupportedVersion { found: version, expected: FONT_ASSET_VERSION })
            );
        }
        for size in [0u32, 64, 129, 0xffff_ffff] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_u32(&mut bad, OFF_HEADER_BYTES, size);
            assert_eq!(
                decode_font_asset(&bad),
                Err(FontAssetError::UnsupportedHeaderBytes {
                    found: size,
                    expected: FONT_ASSET_HEADER_BYTES as u32
                })
            );
        }
        for flags in [0x8u32, 0x10, 0x8000_0000, FONT_ASSET_FLAG_HAS_XHEIGHT | 0x100] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_u32(&mut bad, OFF_FLAGS, flags);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::UnknownFlags { flags }));
        }
        for offset in (OFF_RESERVED..FONT_ASSET_HEADER_BYTES).step_by(4) {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_u32(&mut bad, offset, 1);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::ReservedHeaderNonZero { offset, value: 1 }));
        }
        let mut bad = FIXTURE_BYTES.to_vec();
        put_u32(&mut bad, OFF_UNITS_PER_EM, 0);
        assert_eq!(decode_font_asset(&bad), Err(FontAssetError::UnitsPerEmZero));
        for value in [0.0f32, -0.0, -1.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_f32(&mut bad, OFF_FONT_SIZE_PX, value);
            let expected = if value.is_finite() {
                Err(FontAssetError::NonPositiveMetric { slot: "fontSizePx" })
            } else {
                Err(FontAssetError::NonFiniteMetric { slot: "fontSizePx" })
            };
            assert_eq!(decode_font_asset(&bad), expected, "fontSizePx {value}");
        }
        for (offset, slot) in [(OFF_ASCENT, "ascent"), (OFF_DESCENT, "descent")] {
            for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                let mut bad = FIXTURE_BYTES.to_vec();
                put_f32(&mut bad, offset, value);
                assert_eq!(decode_font_asset(&bad), Err(FontAssetError::NonFiniteMetric { slot }));
            }
            for value in [-0.5f32, -100.0] {
                let mut bad = FIXTURE_BYTES.to_vec();
                put_f32(&mut bad, offset, value);
                assert_eq!(decode_font_asset(&bad), Err(FontAssetError::NegativeMetric { slot }));
            }
        }
        let mut negative_line_gap = FIXTURE_BYTES.to_vec();
        put_f32(&mut negative_line_gap, OFF_LINE_GAP, -0.25);
        let decoded_line_gap = decode_font_asset(&negative_line_gap).expect("finite negative lineGap is allowed");
        assert_eq!(decoded_line_gap.metrics.line_gap, -0.25);

        for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_f32(&mut bad, OFF_X_HEIGHT, value);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::NonFiniteMetric { slot: "xHeight" }));
        }
        let mut negative_x_height = FIXTURE_BYTES.to_vec();
        put_f32(&mut negative_x_height, OFF_X_HEIGHT, -1.0);
        assert_eq!(decode_font_asset(&negative_x_height), Err(FontAssetError::NegativeMetric { slot: "xHeight" }));
        let mut sentinel_violation = FIXTURE_BYTES.to_vec();
        let flags_without_x_height = u32_at(&sentinel_violation, OFF_FLAGS).unwrap() & !FONT_ASSET_FLAG_HAS_XHEIGHT;
        put_u32(&mut sentinel_violation, OFF_FLAGS, flags_without_x_height);
        assert_eq!(decode_font_asset(&sentinel_violation), Err(FontAssetError::XHeightSentinelMismatch));
        let mut negative_zero_x_height = FIXTURE_BYTES.to_vec();
        put_f32(&mut negative_zero_x_height, OFF_X_HEIGHT, -0.0);
        let decoded_zero = decode_font_asset(&negative_zero_x_height).expect("-0.0 xHeight normalises to 0.0");
        assert_eq!(decoded_zero.metrics.x_height, Some(0.0));
        assert_eq!(decoded_zero.metrics.x_height.map(f32::to_bits), Some(0));

        for mode in [0u32, 2, 0xffff_ffff] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_u32(&mut bad, OFF_ADVANCE_MODE, mode);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::UnsupportedAdvanceMode { found: mode }));
        }
        let mut glyph_mismatch = FIXTURE_BYTES.to_vec();
        let advance_count = u32_at(&glyph_mismatch, OFF_ADVANCE_COUNT).unwrap();
        put_u32(&mut glyph_mismatch, OFF_GLYPH_COUNT, advance_count + 1);
        assert_eq!(
            decode_font_asset(&glyph_mismatch),
            Err(FontAssetError::GlyphCountMismatch { glyph_count: advance_count + 1, advance_count })
        );
    }

    #[test]
    fn m1470_forged_counts_offsets_and_flag_inconsistencies_fail_closed_without_overflow() {
        // Header-only synthetic asset: forged counts fail layout validation in
        // u64 checked arithmetic before any Vec allocation (no OOM/overflow panic).
        let tiny = SynthAsset::empty().encode();
        for forged in [0xffff_ffffu32, 0x8000_0000, 0x4000_0000, 0x2000_0000] {
            let mut bad = tiny.clone();
            put_u32(&mut bad, OFF_GLYPH_COUNT, forged);
            put_u32(&mut bad, OFF_ADVANCE_COUNT, forged);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::LayoutMismatch), "forged advance pair {forged:#x}");
        }
        let fixture_advance_count = u32_at(FIXTURE_BYTES, OFF_ADVANCE_COUNT).unwrap();
        let mut single = FIXTURE_BYTES.to_vec();
        put_u32(&mut single, OFF_ADVANCE_COUNT, 0xffff_ffff);
        assert_eq!(
            decode_font_asset(&single),
            Err(FontAssetError::GlyphCountMismatch { glyph_count: fixture_advance_count, advance_count: 0xffff_ffff })
        );

        for (label, offset) in [
            ("kernCount", OFF_KERN_COUNT),
            ("coverageCount", OFF_COVERAGE_COUNT),
            ("prohibitStartCount", OFF_PROHIBIT_START_COUNT),
            ("prohibitEndCount", OFF_PROHIBIT_END_COUNT),
        ] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_u32(&mut bad, offset, 0xffff_ffff);
            assert!(
                matches!(decode_font_asset(&bad), Err(FontAssetError::LayoutMismatch)),
                "{label} forged to u32::MAX must be LayoutMismatch"
            );
        }

        let fixture_flags = u32_at(FIXTURE_BYTES, OFF_FLAGS).unwrap();
        let kern_count = u32_at(FIXTURE_BYTES, OFF_KERN_COUNT).unwrap();
        let coverage_count = u32_at(FIXTURE_BYTES, OFF_COVERAGE_COUNT).unwrap();
        let mut kern_flag_cleared = FIXTURE_BYTES.to_vec();
        put_u32(&mut kern_flag_cleared, OFF_FLAGS, fixture_flags & !FONT_ASSET_FLAG_HAS_KERN);
        assert_eq!(
            decode_font_asset(&kern_flag_cleared),
            Err(FontAssetError::KernFlagMismatch { has_kern_flag: false, kern_count })
        );
        let mut coverage_flag_cleared = FIXTURE_BYTES.to_vec();
        put_u32(&mut coverage_flag_cleared, OFF_FLAGS, fixture_flags & !FONT_ASSET_FLAG_HAS_COVERAGE);
        assert_eq!(
            decode_font_asset(&coverage_flag_cleared),
            Err(FontAssetError::CoverageFlagMismatch { has_coverage_flag: false, coverage_count })
        );
        let mut kern_flag_without_pairs = tiny.clone();
        put_u32(&mut kern_flag_without_pairs, OFF_FLAGS, FONT_ASSET_FLAG_HAS_KERN);
        assert_eq!(
            decode_font_asset(&kern_flag_without_pairs),
            Err(FontAssetError::KernFlagMismatch { has_kern_flag: true, kern_count: 0 })
        );
        let mut coverage_flag_without_intervals = tiny.clone();
        put_u32(&mut coverage_flag_without_intervals, OFF_FLAGS, FONT_ASSET_FLAG_HAS_COVERAGE);
        assert_eq!(
            decode_font_asset(&coverage_flag_without_intervals),
            Err(FontAssetError::CoverageFlagMismatch { has_coverage_flag: true, coverage_count: 0 })
        );

        for (offset, value) in [
            (OFF_CODEPOINTS_OFFSET, 132u32),
            (OFF_ADVANCES_OFFSET, 124),
            (OFF_KERN_OFFSET, 0),
            (OFF_COVERAGE_OFFSET, FONT_ASSET_HEADER_BYTES as u32),
            (OFF_PROHIBIT_START_OFFSET, FONT_ASSET_HEADER_BYTES as u32 + 4),
            (OFF_PROHIBIT_END_OFFSET, 0xffff_ffff),
        ] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_u32(&mut bad, offset, value);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::LayoutMismatch), "offset word {offset} := {value:#x}");
        }
        let total = FIXTURE_BYTES.len() as u32;
        for declared in [total - 4, total + 4, 0, 0xffff_ffff] {
            let mut bad = FIXTURE_BYTES.to_vec();
            put_u32(&mut bad, OFF_TOTAL_BYTES, declared);
            assert_eq!(
                decode_font_asset(&bad),
                Err(FontAssetError::TotalBytesMismatch { declared, actual: FIXTURE_BYTES.len() })
            );
        }
    }

    #[test]
    fn m1470_payload_tables_reject_corrupt_codepoints_advances_kern_and_intervals() {
        let base = table_asset();
        assert!(decode_font_asset(&base.encode()).is_ok(), "synthetic base asset must decode");
        let (cp_off, adv_off, kern_off, cov_off, ps_off, pe_off) = table_offsets(&base);

        for (index, value, kind) in [
            (0usize, 0x11_0000u32, "range"),
            (1, 0x11_0000, "range"),
            (2, 0xd800, "surrogate"),
            (4, 0xdfff, "surrogate"),
            (1, 0x20, "ascending"),
            (1, 0x10, "ascending"),
        ] {
            let mut bad = base.encode();
            put_u32(&mut bad, cp_off + index * 4, value);
            reseal(&mut bad);
            let err = decode_font_asset(&bad).expect_err("corrupt codePoints must be rejected");
            match kind {
                "range" => assert!(
                    matches!(err, FontAssetError::CodePointOutOfRange { index: i, value: v } if i == index && v == value),
                    "{err:?}"
                ),
                "surrogate" => assert!(
                    matches!(err, FontAssetError::SurrogateCodePoint { index: i, value: v } if i == index && v == value),
                    "{err:?}"
                ),
                _ => assert!(matches!(err, FontAssetError::CodePointsNotAscending { index: i, .. } if i == index), "{err:?}"),
            }
        }

        for (index, bits, negative) in [
            (0usize, f32::NAN.to_bits(), false),
            (1, f32::INFINITY.to_bits(), false),
            (2, f32::NEG_INFINITY.to_bits(), false),
            (3, (-0.5f32).to_bits(), true),
            (4, (-0.0001f32).to_bits(), true),
        ] {
            let mut bad = base.encode();
            put_u32(&mut bad, adv_off + index * 4, bits);
            reseal(&mut bad);
            let err = decode_font_asset(&bad).expect_err("corrupt advances must be rejected");
            if negative {
                assert_eq!(err, FontAssetError::NegativeAdvance { index });
            } else {
                assert_eq!(err, FontAssetError::NonFiniteAdvance { index });
            }
        }
        let mut neg_zero_advance = base.encode();
        put_f32(&mut neg_zero_advance, adv_off, -0.0);
        reseal(&mut neg_zero_advance);
        let decoded_neg_zero = decode_font_asset(&neg_zero_advance).expect("-0.0 advance normalises to 0.0");
        assert_eq!(decoded_neg_zero.advances[0], 0.0);
        assert_eq!(decoded_neg_zero.advances[0].to_bits(), 0);

        let kern_record = |index: usize| kern_off + index * FONT_ASSET_KERN_RECORD_BYTES;
        let mut bad = base.encode();
        put_u32(&mut bad, kern_record(1) + 12, 7);
        reseal(&mut bad);
        assert_eq!(decode_font_asset(&bad), Err(FontAssetError::KernReservedNonZero { index: 1, value: 7 }));
        for bits in [f32::NAN.to_bits(), f32::INFINITY.to_bits(), f32::NEG_INFINITY.to_bits()] {
            let mut bad = base.encode();
            put_u32(&mut bad, kern_record(0) + 8, bits);
            reseal(&mut bad);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::NonFiniteKernValue { index: 0 }));
        }
        for zero_bits in [0u32, (-0.0f32).to_bits()] {
            let mut bad = base.encode();
            put_u32(&mut bad, kern_record(0) + 8, zero_bits);
            reseal(&mut bad);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::KernValueZero { index: 0 }));
        }
        for (left, right) in [(0x11_0000u32, 0x41u32), (0x41, 0x11_0000)] {
            let mut bad = base.encode();
            put_u32(&mut bad, kern_record(0), left);
            put_u32(&mut bad, kern_record(0) + 4, right);
            reseal(&mut bad);
            assert_eq!(decode_font_asset(&bad), Err(FontAssetError::KernCodePointOutOfRange { index: 0, left, right }));
        }
        for (left, right) in [(0x40u32, 0x41u32), (0x41, 0x56), (0x41, 0x55)] {
            let mut bad = base.encode();
            put_u32(&mut bad, kern_record(1), left);
            put_u32(&mut bad, kern_record(1) + 4, right);
            reseal(&mut bad);
            let err = decode_font_asset(&bad).expect_err("unsorted kern pairs must be rejected");
            assert!(matches!(err, FontAssetError::KernNotSorted { index: 1, .. }), "{err:?}");
        }
        // JS decoder parity: kern code points only check <= MAX_CODE_POINT (no surrogate rejection).
        let mut surrogate_kern = SynthAsset::empty();
        surrogate_kern.flags = FONT_ASSET_FLAG_HAS_KERN;
        surrogate_kern.kern = vec![(0xd800, 0x41, -1.0)];
        let decoded_surrogate_kern =
            decode_font_asset(&surrogate_kern.encode()).expect("kern surrogate left matches JS decode acceptance");
        assert_eq!(decoded_surrogate_kern.kern_for_pair(0xd800, 0x41), -1.0);

        let interval_sections: [(&'static str, usize, u32); 3] = [
            ("coverageIntervals", cov_off, base.coverage[0].1),
            ("prohibitStartIntervals", ps_off, base.prohibit_start[0].1),
            ("prohibitEndIntervals", pe_off, base.prohibit_end[0].1),
        ];
        for (section, base_off, first_end) in interval_sections {
            for slot_offset in [0usize, 4] {
                let mut bad = base.encode();
                put_u32(&mut bad, base_off + slot_offset, 0x11_0000);
                reseal(&mut bad);
                let err = decode_font_asset(&bad).expect_err("interval out of range must be rejected");
                assert!(
                    matches!(err, FontAssetError::IntervalOutOfRange { section: s, index: 0, .. } if s == section),
                    "{section}: {err:?}"
                );
            }
            let mut inverted = base.encode();
            put_u32(&mut inverted, base_off, 0x41);
            put_u32(&mut inverted, base_off + 4, 0x40);
            reseal(&mut inverted);
            let err = decode_font_asset(&inverted).expect_err("inverted interval must be rejected");
            assert!(
                matches!(err, FontAssetError::IntervalInverted { section: s, index: 0, .. } if s == section),
                "{section}: {err:?}"
            );
            let mut overlap = base.encode();
            put_u32(&mut overlap, base_off + 8, first_end);
            put_u32(&mut overlap, base_off + 12, first_end + 1);
            reseal(&mut overlap);
            let err = decode_font_asset(&overlap).expect_err("overlapping interval must be rejected");
            assert!(
                matches!(err, FontAssetError::IntervalNotSorted { section: s, index: 1, .. } if s == section),
                "{section}: {err:?}"
            );
            let mut swapped = base.encode();
            let (s0, e0) = base_interval(&base, section, 0);
            let (s1, e1) = base_interval(&base, section, 1);
            put_u32(&mut swapped, base_off, s1);
            put_u32(&mut swapped, base_off + 4, e1);
            put_u32(&mut swapped, base_off + 8, s0);
            put_u32(&mut swapped, base_off + 12, e0);
            reseal(&mut swapped);
            let err = decode_font_asset(&swapped).expect_err("out-of-order intervals must be rejected");
            assert!(
                matches!(err, FontAssetError::IntervalNotSorted { section: s, .. } if s == section),
                "{section}: {err:?}"
            );
            for (start, end) in [(0x0020u32, 0xd800u32), (0xd800, 0xd800), (0xdfff, 0xe000), (0xd7ff, 0xe000)] {
                let mut bad = base.encode();
                put_u32(&mut bad, base_off, start);
                put_u32(&mut bad, base_off + 4, end);
                reseal(&mut bad);
                let err = decode_font_asset(&bad).expect_err("surrogate-intersecting interval must be rejected");
                assert!(
                    matches!(err, FontAssetError::IntervalIntersectsSurrogate { section: s, index: 0, .. } if s == section),
                    "{section}: {err:?}"
                );
            }
        }

        // Adjacent sorted intervals are accepted by decode (JS readIntervals only requires start > prevEnd).
        let mut adjacent = base.clone();
        adjacent.coverage = vec![(0x20, 0x30), (0x31, 0x40)];
        let decoded_adjacent = decode_font_asset(&adjacent.encode()).expect("adjacent intervals decode");
        assert_eq!(decoded_adjacent.coverage_intervals, vec![(0x20, 0x30), (0x31, 0x40)]);
        assert!(decoded_adjacent.is_covered(0x30));
        assert!(decoded_adjacent.is_covered(0x31));
        assert!(!decoded_adjacent.is_covered(0x1f));
    }

    fn base_interval(asset: &SynthAsset, section: &str, index: usize) -> (u32, u32) {
        match section {
            "coverageIntervals" => asset.coverage[index],
            "prohibitStartIntervals" => asset.prohibit_start[index],
            "prohibitEndIntervals" => asset.prohibit_end[index],
            other => panic!("unknown interval section {other}"),
        }
    }

    #[test]
    fn m1470_query_methods_match_js_binary_search_contract_on_edges() {
        let mut synth = SynthAsset::empty();
        synth.flags = flags_of(false, true, true);
        synth.code_points = vec![0x00, 0x20, 0x41, 0x42, 0x1f600, 0x10ffff];
        synth.advances = vec![0.0, 4.5, 9.5, 10.25, 16.0, 12.0];
        synth.kern = vec![
            (0x41, 0x41, 1.0),
            (0x41, 0x42, -0.5),
            (0x41, 0x56, -1.25),
            (0x42, 0x41, 0.25),
            (0x10ffff, 0x41, -0.125),
        ];
        synth.coverage = vec![
            (0x00, 0x00),
            (0x20, 0x41),
            (0x42, 0x42),
            (0x1f600, 0x1f64f),
            (0x10ffff, 0x10ffff),
        ];
        synth.prohibit_start = vec![(0x30fb, 0x30fc)];
        synth.prohibit_end = vec![(0x28, 0x28), (0x300c, 0x300c)];
        let asset = decode_font_asset(&synth.encode()).expect("edge synthetic asset decodes");
        assert_eq!(asset.metrics.x_height, None);

        assert_eq!(asset.advance_for_code_point(0x00), Some(0.0));
        assert_eq!(asset.advance_for_code_point(0x20), Some(4.5));
        assert_eq!(asset.advance_for_code_point(0x41), Some(9.5));
        assert_eq!(asset.advance_for_code_point(0x42), Some(10.25));
        assert_eq!(asset.advance_for_code_point(0x1f600), Some(16.0));
        assert_eq!(asset.advance_for_code_point(0x10ffff), Some(12.0));
        assert_eq!(asset.advance_for_code_point(0x01), None);
        assert_eq!(asset.advance_for_code_point(0x1f), None);
        assert_eq!(asset.advance_for_code_point(0x43), None);
        assert_eq!(asset.advance_for_code_point(0x1f5ff), None);
        assert_eq!(asset.advance_for_code_point(0x10fffe), None);
        assert_eq!(asset.advance_for_code_point(0x110000), None);

        assert_eq!(asset.kern_for_pair(0x41, 0x41), 1.0);
        assert_eq!(asset.kern_for_pair(0x41, 0x42), -0.5);
        assert_eq!(asset.kern_for_pair(0x41, 0x56), -1.25);
        assert_eq!(asset.kern_for_pair(0x42, 0x41), 0.25);
        assert_eq!(asset.kern_for_pair(0x10ffff, 0x41), -0.125);
        assert_eq!(asset.kern_for_pair(0x41, 0x43), 0.0);
        assert_eq!(asset.kern_for_pair(0x41, 0x40), 0.0);
        assert_eq!(asset.kern_for_pair(0x40, 0x41), 0.0);
        assert_eq!(asset.kern_for_pair(0x56, 0x41), 0.0);
        assert_eq!(asset.kern_for_pair(0x10ffff, 0x10ffff), 0.0);

        assert!(asset.is_covered(0x00));
        assert!(asset.is_covered(0x20));
        assert!(asset.is_covered(0x41));
        assert!(!asset.is_covered(0x1f));
        assert!(asset.is_covered(0x42));
        assert!(!asset.is_covered(0x43));
        assert!(asset.is_covered(0x1f64f));
        assert!(!asset.is_covered(0x1f650));
        assert!(asset.is_covered(0x10ffff));
        assert!(!asset.is_covered(0x110000));
        assert!(asset.is_prohibit_line_start(0x30fb));
        assert!(asset.is_prohibit_line_start(0x30fc));
        assert!(!asset.is_prohibit_line_start(0x30fd));
        assert!(asset.is_prohibit_line_end(0x28));
        assert!(asset.is_prohibit_line_end(0x300c));
        assert!(!asset.is_prohibit_line_end(0x29));

        assert!(!FontAsset::code_point_in_intervals(&[], 0));
        assert!(FontAsset::code_point_in_intervals(&[(0x41, 0x42)], 0x41));
        assert!(FontAsset::code_point_in_intervals(&[(0x41, 0x42)], 0x42));
        assert!(!FontAsset::code_point_in_intervals(&[(0x41, 0x42)], 0x40));
        assert!(!FontAsset::code_point_in_intervals(&[(0x41, 0x42)], 0x43));
    }

    #[test]
    fn m1470_fnv1a32_bytes_matches_reference_vectors_and_fixture_checksum() {
        assert_eq!(fnv1a32_bytes(b""), 0x811c_9dc5);
        assert_eq!(fnv1a32_bytes(b"a"), 0xe40c_292c);
        assert_eq!(fnv1a32_bytes(b"foobar"), 0xbf9c_f968);
        let stored = u32_at(FIXTURE_BYTES, OFF_CHECKSUM).expect("fixture checksum slot");
        assert_eq!(fnv1a32_bytes(&FIXTURE_BYTES[FONT_ASSET_HEADER_BYTES..]), stored);
    }
}

// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! ABI v2 layout side tables (`air_layout_set_side_tables`).
//!
//! The typed 128-word `StyleRecord v2` deliberately carries only hot scalar layout fields.
//! Grid templates/placement, table formatting properties, raw UA table display values,
//! `text-overflow`, transform percentage flags and numeric `vertical-align` are supplied
//! through this separate, purely numeric u32 word stream.
//!
//! Two stream formats are accepted (detected by word 0):
//!
//! 1. **UST1 (canonical wire format, magic `0x3154_5355`, `"UST1"`)**: the 12-table +
//!    single UTF-8 string-pool stream decoded by `audit_ust1::decode` (strict
//!    fail-closed: version/schema revisions, totalWords/truncation, checksum, table
//!    directory, row/string/canonical rules, StringId/TableRef bounds). Layout rows
//!    are addressed by the StyleRecord v2 side-table ref words: transforms 110,
//!    gridTracks 115, textExtras 117, tableStyles 118 (all 12 ref words 108..119 are
//!    range-validated against the decoded tables). `displayOverride`, `textOverflow`,
//!    numeric `verticalAlign` and `transformPctFlags` ride StyleRecord rev1 words
//!    120..125 (the resolver emits rev1 by default).
//!
//! 2. **AIRS (legacy, magic `0x4149_5253`, `"AIRS"`, version 1)**: the field word
//!    stream keyed by `style_id`, kept for legacy tests only:
//!
//! ```text
//! word 0: magic   = SIDE_TABLE_MAGIC (0x4149_5253, "AIRS")
//! word 1: version = SIDE_TABLE_VERSION (1)
//! word 2: record_count (u32)
//! per record:
//!   style_id (u32, unique across records)
//!   field_count (u32, <= SIDE_MAX_FIELDS)
//!   per field:
//!     field_id (u32, unique within record)
//!     payload_len (u32, <= SIDE_MAX_FIELD_WORDS)
//!     payload: payload_len u32 words
//! ```
//!
//! An empty word slice (or header with `record_count == 0`) clears the side table.
//! Unknown field ids / malformed payloads / trailing words / non-finite f32 values are rejected
//! atomically (the caller keeps its previous side table).
//!
//! Field payloads (f32 values are IEEE-754 bits; UTF-8 blobs are stored one byte per u32 word,
//! low 8 bits only, preceded by their byte length, so the whole ABI stays a u32 word stream):
//!
//! | id | name | payload |
//! |----|------|---------|
//! | 1 | display override | `[code]` (see `SIDE_DISPLAY_*`) |
//! | 2 | grid-template-columns | track list |
//! | 3 | grid-template-rows | track list |
//! | 4 | grid-auto-columns | track list |
//! | 5 | grid-auto-rows | track list |
//! | 6 | grid-auto-flow | `[bits]` bit0 = column, bit1 = dense |
//! | 7 | grid-column-start | line value |
//! | 8 | grid-column-end | line value |
//! | 9 | grid-row-start | line value |
//! | 10 | grid-row-end | line value |
//! | 11 | grid-template-areas | `[byte_len, byte...]` (CSS row strings, e.g. `"a a" "b c"`) |
//! | 12 | grid-area | `[byte_len, byte...]` (area name form) |
//! | 13 | table-layout | `[1=auto, 2=fixed]` |
//! | 14 | border-collapse | `[1=separate, 2=collapse]` |
//! | 15 | border-spacing | `[count(1|2), unit, f32bits, (unit, f32bits)?]` |
//! | 16 | caption-side | `[1=top, 2=bottom]` |
//! | 17 | empty-cells | `[1=show, 2=hide]` |
//! | 18 | text-overflow | `[1=clip, 2=ellipsis, (optional) ellipsis_advance f32bits]` |
//! | 19 | transform pct flags | `[flags]` (subset of `TRANSFORM_PCT_MASK`) |
//! | 20 | vertical-align | `[unit, f32bits]` (unit = `SIDE_UNIT_*`; numeric length/percentage) |
//! | 21 | word-spacing (`abi-v2` only) | `[f32bits]` finite px consumed by the M205 RUST_PIPELINE text option |
//! | 22 | font-variant-numeric (`abi-v2` only) | `[mask]` UST1 textExtras bit layout (bit4 = tabular-nums); known mask 0x1ff with normal/exclusive/conflict validation |
//!
//! Track list payload: `[track_count, trackNode...]`.
//! `trackNode` kinds match `SIDE_V2_GRID_TRACK_KIND`:
//! - 1 auto (no extra words)
//! - 2 length `[unit, f32bits]`
//! - 3 fr `[f32bits]`
//! - 4 min-content (no extra words)
//! - 5 max-content (no extra words)
//! - 6 minmax `[min trackNode][max trackNode]`
//! - 7 fit-content `[value trackNode]`
//! - 8 repeat `[repeatKind(1=integer,2=auto-fill,3=auto-fit), count, trackCount, trackNode...]`
//! - 9 line-names `[nameCount, nameBlob...]`
//!
//! `unit` values match `SIDE_V2_UNIT`: 1 px, 2 %, 3 em, 4 rem, 5 vw, 6 vh.
//! `nameBlob` = `[byte_len, byte...]`.
//!
//! Line payload kinds: 0 auto (no extra words), 1 integer `[i32 bits]`, 2 span count
//! `[count u32]`, 3 named line `[nth i32 bits, nameBlob]`, 4 span named
//! `[nth i32 bits, nameBlob]`.
//!
//! The parser synthesizes the exact CSS canonical raw values consumed by the existing
//! grid/table layout modules (`gridTemplateColumns`, `gridColumnStart`, `tableLayout`,
//! `borderSpacing`, raw `display` override, ...), so the layout engine remains the single
//! owner of grid/table geometry semantics.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use audit_ust1::{
    GridLine as Ust1GridLine, GridTracksRow as Ust1GridTracksRow, Length as Ust1Length,
    TableKind as Ust1TableKind, TableStylesRow as Ust1TableStylesRow,
    TextExtrasRow as Ust1TextExtrasRow, TrackNode as Ust1TrackNode,
    TransformRow as Ust1TransformRow, Ust1Document,
};

use super::rich_output::{
    TRANSFORM_PCT_MASK, TRANSFORM_PCT_TRANSLATE_X, TRANSFORM_PCT_TRANSLATE_Y,
};
use crate::style::TYPED_STYLE_STRIDE_WORDS;

/// Stream magic (`"AIRS"` when written as big-endian bytes).
pub(crate) const SIDE_TABLE_MAGIC: u32 = 0x4149_5253;
pub(crate) const SIDE_TABLE_VERSION: u32 = 1;
/// Canonical UST1 stream magic (`"UST1"` little-endian bytes, mirrors
/// `audit_ust1::UST1_MAGIC`).
pub(crate) const SIDE_TABLE_UST1_MAGIC: u32 = audit_ust1::UST1_MAGIC;

pub(crate) const SIDE_MAX_RECORDS: usize = 65_536;
pub(crate) const SIDE_MAX_FIELDS: usize = 32;
pub(crate) const SIDE_MAX_FIELD_WORDS: usize = 65_536;
const SIDE_MAX_TRACK_NODES: usize = 8_192;
const SIDE_MAX_TRACK_DEPTH: usize = 16;
const SIDE_MAX_NAME_BYTES: usize = 1_024;
const SIDE_MAX_BLOB_BYTES: usize = 65_536;

pub(crate) const SIDE_FIELD_DISPLAY_OVERRIDE: u32 = 1;
pub(crate) const SIDE_FIELD_GRID_TEMPLATE_COLUMNS: u32 = 2;
pub(crate) const SIDE_FIELD_GRID_TEMPLATE_ROWS: u32 = 3;
pub(crate) const SIDE_FIELD_GRID_AUTO_COLUMNS: u32 = 4;
pub(crate) const SIDE_FIELD_GRID_AUTO_ROWS: u32 = 5;
pub(crate) const SIDE_FIELD_GRID_AUTO_FLOW: u32 = 6;
pub(crate) const SIDE_FIELD_GRID_COLUMN_START: u32 = 7;
pub(crate) const SIDE_FIELD_GRID_COLUMN_END: u32 = 8;
pub(crate) const SIDE_FIELD_GRID_ROW_START: u32 = 9;
pub(crate) const SIDE_FIELD_GRID_ROW_END: u32 = 10;
pub(crate) const SIDE_FIELD_GRID_TEMPLATE_AREAS: u32 = 11;
pub(crate) const SIDE_FIELD_GRID_AREA: u32 = 12;
pub(crate) const SIDE_FIELD_TABLE_LAYOUT: u32 = 13;
pub(crate) const SIDE_FIELD_BORDER_COLLAPSE: u32 = 14;
pub(crate) const SIDE_FIELD_BORDER_SPACING: u32 = 15;
pub(crate) const SIDE_FIELD_CAPTION_SIDE: u32 = 16;
pub(crate) const SIDE_FIELD_EMPTY_CELLS: u32 = 17;
pub(crate) const SIDE_FIELD_TEXT_OVERFLOW: u32 = 18;
pub(crate) const SIDE_FIELD_TRANSFORM_PCT_FLAGS: u32 = 19;
pub(crate) const SIDE_FIELD_VERTICAL_ALIGN: u32 = 20;
/// M205 `abi-v2` additive field: word-spacing px `[f32bits]` consumed by the
/// RUST_PIPELINE text option (StyleRecord v2 has no word-spacing slot).
#[cfg(feature = "abi-v2")]
pub(crate) const SIDE_FIELD_WORD_SPACING: u32 = 21;
/// M205 `abi-v2` additive field: font-variant-numeric mask `[bits]` using the
/// UST1 textExtras enum bit layout (bit4 = tabular-nums) consumed by the
/// RUST_PIPELINE text option.
#[cfg(feature = "abi-v2")]
pub(crate) const SIDE_FIELD_FONT_VARIANT_NUMERIC: u32 = 22;

/// Known `font-variant-numeric` mask bits (mirrors UST1 textExtras).
#[cfg(feature = "abi-v2")]
pub(crate) const FONT_VARIANT_NUMERIC_KNOWN: u32 = 0x1ff;
/// `font-variant-numeric: normal` (exclusive bit0).
#[cfg(feature = "abi-v2")]
pub(crate) const FONT_VARIANT_NUMERIC_NORMAL: u32 = 1 << 0;
/// Lining numbers (excludes oldstyle).
#[cfg(feature = "abi-v2")]
pub(crate) const FONT_VARIANT_NUMERIC_LINING: u32 = 1 << 1;
/// Oldstyle figures (excludes lining).
#[cfg(feature = "abi-v2")]
pub(crate) const FONT_VARIANT_NUMERIC_OLDSTYLE: u32 = 1 << 2;
/// Proportional figures (excludes tabular).
#[cfg(feature = "abi-v2")]
pub(crate) const FONT_VARIANT_NUMERIC_PROPORTIONAL: u32 = 1 << 3;
/// Tabular figures (excludes proportional) — drives glyph flag bit2 and digit
/// advance equalization in the RUST_PIPELINE.
#[cfg(feature = "abi-v2")]
pub(crate) const FONT_VARIANT_NUMERIC_TABULAR: u32 = 1 << 4;
/// Diagonal fractions (excludes stacked).
#[cfg(feature = "abi-v2")]
pub(crate) const FONT_VARIANT_NUMERIC_DIAGONAL_FRACTIONS: u32 = 1 << 5;
/// Stacked fractions (excludes diagonal).
#[cfg(feature = "abi-v2")]
pub(crate) const FONT_VARIANT_NUMERIC_STACKED_FRACTIONS: u32 = 1 << 6;

/// `text-overflow` side field codes (`SIDE_FIELD_TEXT_OVERFLOW`).
pub(crate) const SIDE_TEXT_OVERFLOW_CLIP: u32 = 1;
pub(crate) const SIDE_TEXT_OVERFLOW_ELLIPSIS: u32 = 2;

/// Display override codes (`SIDE_FIELD_DISPLAY_OVERRIDE`).
pub(crate) const SIDE_DISPLAY_NONE: u32 = 1;
pub(crate) const SIDE_DISPLAY_BLOCK: u32 = 2;
pub(crate) const SIDE_DISPLAY_INLINE: u32 = 3;
pub(crate) const SIDE_DISPLAY_INLINE_BLOCK: u32 = 4;
pub(crate) const SIDE_DISPLAY_FLEX: u32 = 5;
pub(crate) const SIDE_DISPLAY_INLINE_FLEX: u32 = 6;
pub(crate) const SIDE_DISPLAY_GRID: u32 = 7;
pub(crate) const SIDE_DISPLAY_INLINE_GRID: u32 = 8;
pub(crate) const SIDE_DISPLAY_TABLE: u32 = 9;
pub(crate) const SIDE_DISPLAY_INLINE_TABLE: u32 = 10;
pub(crate) const SIDE_DISPLAY_LIST_ITEM: u32 = 11;
pub(crate) const SIDE_DISPLAY_CONTENTS: u32 = 12;
pub(crate) const SIDE_DISPLAY_FLOW_ROOT: u32 = 13;
pub(crate) const SIDE_DISPLAY_TABLE_ROW: u32 = 14;
pub(crate) const SIDE_DISPLAY_TABLE_ROW_GROUP: u32 = 15;
pub(crate) const SIDE_DISPLAY_TABLE_HEADER_GROUP: u32 = 16;
pub(crate) const SIDE_DISPLAY_TABLE_FOOTER_GROUP: u32 = 17;
pub(crate) const SIDE_DISPLAY_TABLE_CAPTION: u32 = 18;
pub(crate) const SIDE_DISPLAY_TABLE_COLUMN: u32 = 19;
pub(crate) const SIDE_DISPLAY_TABLE_COLUMN_GROUP: u32 = 20;
pub(crate) const SIDE_DISPLAY_TABLE_CELL: u32 = 21;

pub(crate) const SIDE_TRACK_KIND_AUTO: u32 = 1;
pub(crate) const SIDE_TRACK_KIND_LENGTH: u32 = 2;
pub(crate) const SIDE_TRACK_KIND_FR: u32 = 3;
pub(crate) const SIDE_TRACK_KIND_MIN_CONTENT: u32 = 4;
pub(crate) const SIDE_TRACK_KIND_MAX_CONTENT: u32 = 5;
pub(crate) const SIDE_TRACK_KIND_MINMAX: u32 = 6;
pub(crate) const SIDE_TRACK_KIND_FIT_CONTENT: u32 = 7;
pub(crate) const SIDE_TRACK_KIND_REPEAT: u32 = 8;
pub(crate) const SIDE_TRACK_KIND_LINE_NAMES: u32 = 9;

pub(crate) const SIDE_UNIT_PX: u32 = 1;
pub(crate) const SIDE_UNIT_PERCENT: u32 = 2;
pub(crate) const SIDE_UNIT_EM: u32 = 3;
pub(crate) const SIDE_UNIT_REM: u32 = 4;
pub(crate) const SIDE_UNIT_VW: u32 = 5;
pub(crate) const SIDE_UNIT_VH: u32 = 6;
/// UST1/ASV2 length unit 8: linear percentage calc (`value` = percentage
/// coefficient, `px_term` = constant px; CSS `calc(value% + pxTerm px)`).
const SIDE_UNIT_LINEAR: u32 = 8;
/// UST1/ASV2 length unit 9: `ch` (needs a `ch` glyph advance the grid track
/// parser does not receive; fail closed per field instead of coercing).
const SIDE_UNIT_CH: u32 = 9;

pub(crate) const SIDE_REPEAT_INTEGER: u32 = 1;
pub(crate) const SIDE_REPEAT_AUTO_FILL: u32 = 2;
pub(crate) const SIDE_REPEAT_AUTO_FIT: u32 = 3;

pub(crate) const SIDE_LINE_AUTO: u32 = 0;
pub(crate) const SIDE_LINE_INTEGER: u32 = 1;
pub(crate) const SIDE_LINE_SPAN: u32 = 2;
pub(crate) const SIDE_LINE_NAME: u32 = 3;
pub(crate) const SIDE_LINE_SPAN_NAME: u32 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SideTableError {
    TooShort,
    BadMagic,
    UnsupportedVersion(u32),
    TrailingWords,
    LimitExceeded(&'static str),
    DuplicateStyle(u32),
    DuplicateField(u32),
    UnknownField(u32),
    InvalidPayload(&'static str),
    InvalidF32(&'static str),
    InvalidUnit(u32),
    InvalidEnum(&'static str, u32),
    InvalidTrackKind(u32),
    InvalidName,
    InvalidUtf8,
    /// UST1 stream with an unknown/newer version or schema revision.
    Ust1UnsupportedVersion,
    /// UST1 stream truncated or with inconsistent length/word counts.
    Ust1Truncated,
    /// UST1 stream rejected by the strict fail-closed codec (bad magic/checksum/
    /// directory/refs/rows/strings/canonical rules).
    Ust1Invalid,
    /// UST1 stream exceeds the codec's 64 MiB word-count cap.
    Ust1TooLarge,
    /// Style table word length is not a multiple of the layout stride (128 words).
    LayoutStrideMismatch,
    /// A StyleRecord v2 side-table ref word points past the UST1 table row count
    /// (payload = ref word index).
    RefOutOfRange(u32),
}

impl SideTableError {
    /// Stable small error tag recorded in `V2AbiError::InvalidRecord { what: "side_tables", value }`.
    pub(crate) fn code(&self) -> u32 {
        match self {
            SideTableError::TooShort => 1,
            SideTableError::BadMagic => 2,
            SideTableError::UnsupportedVersion(_) => 3,
            SideTableError::TrailingWords => 4,
            SideTableError::LimitExceeded(_) => 5,
            SideTableError::DuplicateStyle(_) => 6,
            SideTableError::DuplicateField(_) => 7,
            SideTableError::UnknownField(_) => 8,
            SideTableError::InvalidPayload(_) => 9,
            SideTableError::InvalidF32(_) => 10,
            SideTableError::InvalidUnit(_) => 11,
            SideTableError::InvalidEnum(_, _) => 12,
            SideTableError::InvalidTrackKind(_) => 13,
            SideTableError::InvalidName => 14,
            SideTableError::InvalidUtf8 => 15,
            SideTableError::Ust1UnsupportedVersion => 16,
            SideTableError::Ust1Truncated => 17,
            SideTableError::Ust1Invalid => 18,
            SideTableError::LayoutStrideMismatch => 19,
            SideTableError::RefOutOfRange(_) => 20,
            SideTableError::Ust1TooLarge => 21,
        }
    }
}

#[derive(Clone, Default, Debug, PartialEq, Eq)]
pub(crate) struct V2GridSide {
    pub(crate) template_columns: Option<String>,
    pub(crate) template_rows: Option<String>,
    pub(crate) auto_columns: Option<String>,
    pub(crate) auto_rows: Option<String>,
    pub(crate) auto_flow: Option<String>,
    pub(crate) column_start: Option<String>,
    pub(crate) column_end: Option<String>,
    pub(crate) row_start: Option<String>,
    pub(crate) row_end: Option<String>,
    pub(crate) template_areas: Option<String>,
    pub(crate) area: Option<String>,
}

#[derive(Clone, Default, Debug, PartialEq, Eq)]
pub(crate) struct V2TableSide {
    pub(crate) table_layout: Option<&'static str>,
    pub(crate) border_collapse: Option<&'static str>,
    pub(crate) border_spacing: Option<String>,
    pub(crate) caption_side: Option<&'static str>,
    pub(crate) empty_cells: Option<&'static str>,
}

#[derive(Clone, Default, Debug, PartialEq)]
pub(crate) struct V2SideStyle {
    pub(crate) display_override: Option<&'static str>,
    pub(crate) grid: V2GridSide,
    pub(crate) table: V2TableSide,
    /// `text-overflow` keyword (`clip` / `ellipsis`).
    pub(crate) text_overflow: Option<&'static str>,
    /// 实测省略号 `…`（U+2026）advance（px）提示；与 `text_overflow` 成对用于内核截断。
    pub(crate) ellipsis_advance: Option<f32>,
    /// transform 百分比分量位掩码（`TRANSFORM_PCT_MASK` 子集）。
    pub(crate) transform_pct_flags: u32,
    /// 数值 `vertical-align` 规范原文（`"{v}px"` / `"{v}%"` / ...），覆盖 word 85 枚举。
    pub(crate) vertical_align: Option<String>,
    /// M205 `abi-v2`: CSS `word-spacing` px (field 21).
    #[cfg(feature = "abi-v2")]
    pub(crate) word_spacing_px: Option<f32>,
    /// M205 `abi-v2`: `font-variant-numeric` mask (field 22, UST1 bit layout).
    #[cfg(feature = "abi-v2")]
    pub(crate) font_variant_numeric_mask: Option<u32>,
}

#[cfg(feature = "abi-v2")]
impl V2SideStyle {
    /// Whether the RUST_PIPELINE should equalize ASCII digit advances for this style.
    pub(crate) fn tabular_numeric(&self) -> bool {
        self.font_variant_numeric_mask
            .is_some_and(|mask| mask & FONT_VARIANT_NUMERIC_TABULAR != 0)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Ust1LayoutSide {
    document: Ust1Document,
    /// Deterministic content hash over the decoded stream words (order-sensitive:
    /// UST1 row ids are positional and addressed by StyleRecord ref words).
    state_hash: u64,
}

impl PartialEq for Ust1LayoutSide {
    fn eq(&self, other: &Self) -> bool {
        self.document == other.document
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum V2SideTables {
    /// Legacy AIRS stream keyed by `style_id` (kept for legacy tests).
    Airs(BTreeMap<u32, V2SideStyle>),
    /// Canonical UST1 side-table stream; rows are resolved per StyleRecord v2
    /// ref words (110 transforms, 115 gridTracks, 117 textExtras, 118 tableStyles).
    Ust1(Ust1LayoutSide),
}

impl Default for V2SideTables {
    fn default() -> Self {
        V2SideTables::Airs(BTreeMap::new())
    }
}

impl V2SideTables {
    /// Legacy AIRS style lookup by `style_id`. UST1 side tables are addressed by
    /// StyleRecord ref words and therefore resolve through [`Self::side_style_for_words`].
    pub(crate) fn style(&self, style_id: u32) -> Option<&V2SideStyle> {
        match self {
            V2SideTables::Airs(styles) => styles.get(&style_id),
            V2SideTables::Ust1(_) => None,
        }
    }

    pub(crate) fn is_ust1(&self) -> bool {
        matches!(self, V2SideTables::Ust1(_))
    }

    /// Number of side-table entries (legacy AIRS: style-record count; UST1: total
    /// row count across all 12 canonical tables).
    pub(crate) fn len(&self) -> usize {
        match self {
            V2SideTables::Airs(styles) => styles.len(),
            V2SideTables::Ust1(side) => side.document.tables.row_counts().iter().sum(),
        }
    }

    /// Deterministic content hash used by `V2AbiSession::state_hash`.
    pub(crate) fn state_hash(&self) -> u64 {
        match self {
            V2SideTables::Airs(styles) => {
                let mut hash = SIDE_HASH_OFFSET;
                side_hash_u32(&mut hash, styles.len() as u32);
                for (&style_id, style) in styles {
                    side_hash_u32(&mut hash, style_id);
                    side_hash_style(&mut hash, style);
                }
                hash
            }
            V2SideTables::Ust1(side) => side.state_hash,
        }
    }

    /// Whether the side table carries no rows/records (used by `clear_side_tables`
    /// to avoid a needless generation bump).
    pub(crate) fn is_empty(&self) -> bool {        match self {
            V2SideTables::Airs(styles) => styles.is_empty(),
            V2SideTables::Ust1(side) => {
                side.document.tables.is_empty() && side.document.strings.is_empty()
            }
        }
    }

    /// 单 style_id 的确定性侧表内容哈希（缺失与存在空记录哈希不同）。
    /// 供 `V2StyleTableCache` 做逐 style 侧表失效判定。UST1 行由 StyleRecord ref
    /// words 寻址，任一 UST1 变更都可能改变任意 style 的解析结果，因此返回整文档哈希
    /// （保守全局失效；style words 内容哈希另行覆盖 ref words 变化）。
    pub(crate) fn style_hash(&self, style_id: u32) -> u64 {
        match self {
            V2SideTables::Airs(styles) => {
                let mut hash = SIDE_HASH_OFFSET;
                side_hash_u32(&mut hash, style_id);
                match styles.get(&style_id) {
                    None => side_hash_u32(&mut hash, 0),
                    Some(style) => {
                        side_hash_u32(&mut hash, 1);
                        side_hash_style(&mut hash, style);
                    }
                }
                hash
            }
            V2SideTables::Ust1(side) => side.state_hash,
        }
    }

    /// 两个侧表之间内容不同的 style_id（含新增/删除），升序确定性返回。
    /// UST1 ↔ AIRS 或 UST1 内容变化时由 [`Self::invalidates_all_styles`] 走全量覆盖槽失效。
    pub(crate) fn changed_style_ids(&self, other: &V2SideTables) -> Vec<u32> {
        match (self, other) {
            (V2SideTables::Airs(mine), V2SideTables::Airs(theirs)) => {
                let mut changed: Vec<u32> = Vec::new();
                for (&style_id, style) in mine {
                    if theirs.get(&style_id) != Some(style) {
                        changed.push(style_id);
                    }
                }
                for &style_id in theirs.keys() {
                    if !mine.contains_key(&style_id) {
                        changed.push(style_id);
                    }
                }
                changed.sort_unstable();
                changed
            }
            _ => Vec::new(),
        }
    }

    /// Whether a side-table replacement must drop every cached flags-override style
    /// slot (true for any UST1-involved change: the row mapping is per-style ref based).
    pub(crate) fn invalidates_all_styles(&self, other: &V2SideTables) -> bool {
        self != other && (self.is_ust1() || other.is_ust1())
    }

    /// Validate the layout style table against a decoded UST1 side table:
    /// the flat style table must be a whole number of 128-word layout strides and
    /// every non-zero side-table ref word (108..119) must point inside its UST1 table.
    /// Non-UST1 side tables accept any style table (legacy AIRS path keyed by style_id).
    pub(crate) fn validate_ust1_refs(
        &self,
        flat_style_words: &[u32],
    ) -> Result<(), SideTableError> {
        let V2SideTables::Ust1(side) = self else {
            return Ok(());
        };
        if flat_style_words.len() % TYPED_STYLE_STRIDE_WORDS != 0 {
            return Err(SideTableError::LayoutStrideMismatch);
        }
        let tables = &side.document.tables;
        for words in flat_style_words.chunks_exact(TYPED_STYLE_STRIDE_WORDS) {
            for kind in Ust1TableKind::ALL {
                let word_index = kind.ref_word() as usize;
                let row_ref = words[word_index];
                if row_ref == 0 {
                    continue;
                }
                let row_count = tables.row_count(kind) as u32;
                if row_ref > row_count {
                    return Err(SideTableError::RefOutOfRange(word_index as u32));
                }
            }
        }
        Ok(())
    }

    /// Resolve the full layout side style for a style record (AIRS: keyed by
    /// `style_id`; UST1: via the record's ref words).
    pub(crate) fn side_style_for_words(
        &self,
        style_id: u32,
        words: &[u32],
    ) -> Option<V2SideStyle> {
        match self {
            V2SideTables::Airs(styles) => styles.get(&style_id).cloned(),
            V2SideTables::Ust1(side) => Some(ust1_side_style(&side.document, words)),
        }
    }

    /// Effective side `transform_pct_flags` fallback (rev1 word 125 is checked by callers first).
    pub(crate) fn transform_pct_flags_for_words(&self, style_id: u32, words: &[u32]) -> u32 {
        match self {
            V2SideTables::Airs(styles) => styles
                .get(&style_id)
                .map(|style| style.transform_pct_flags)
                .unwrap_or(0),
            V2SideTables::Ust1(side) => ust1_transform_row(&side.document, words)
                .map(ust1_transform_pct_flags)
                .unwrap_or(0),
        }
    }

    /// Side `text-overflow` fallback mode (rev1 word 121 is checked by callers first).
    pub(crate) fn text_overflow_for_words(
        &self,
        style_id: u32,
        words: &[u32],
    ) -> Option<&'static str> {
        match self {
            V2SideTables::Airs(styles) => {
                styles.get(&style_id).and_then(|style| style.text_overflow)
            }
            // UST1 has no text-overflow field: the mode lives in StyleRecord rev1 word 121.
            V2SideTables::Ust1(_) => None,
        }
    }

    /// Host-measured ellipsis advance hint (AIRS field 18). UST1 carries no ellipsis
    /// advance slot (D-5); the kernel falls back to the FontAsset U+2026 advance.
    pub(crate) fn ellipsis_advance_for_words(
        &self,
        style_id: u32,
        words: &[u32],
    ) -> Option<f32> {
        match self {
            V2SideTables::Airs(styles) => {
                styles.get(&style_id).and_then(|style| style.ellipsis_advance)
            }
            V2SideTables::Ust1(_) => None,
        }
    }

    /// `abi-v2` CSS `word-spacing` px (AIRS field 21 only; UST1 has no slot).
    #[cfg(feature = "abi-v2")]
    pub(crate) fn word_spacing_px_for_words(&self, style_id: u32, words: &[u32]) -> Option<f32> {
        match self {
            V2SideTables::Airs(styles) => {
                styles.get(&style_id).and_then(|style| style.word_spacing_px)
            }
            V2SideTables::Ust1(_) => None,
        }
    }

    /// `abi-v2` tabular-numeric predicate (AIRS field 22 or UST1 textExtras row).
    #[cfg(feature = "abi-v2")]
    pub(crate) fn tabular_numeric_for_words(&self, style_id: u32, words: &[u32]) -> bool {
        match self {
            V2SideTables::Airs(styles) => styles
                .get(&style_id)
                .is_some_and(V2SideStyle::tabular_numeric),
            V2SideTables::Ust1(side) => {
                let mask = ust1_text_extras_row(&side.document, words)
                    .map(|row| row.font_variant_numeric_mask)
                    .unwrap_or(0);
                mask & FONT_VARIANT_NUMERIC_TABULAR != 0
            }
        }
    }
}

// ---------------------------------------------------------------------------
// UST1 stream decode + StyleRecord ref-word resolution
// ---------------------------------------------------------------------------

fn map_ust1_error(error: audit_ust1::Ust1Error) -> SideTableError {
    use audit_ust1::Ust1Error;
    match error {
        Ust1Error::UnsupportedVersion(_)
        | Ust1Error::UnsupportedSchemaRev(_)
        | Ust1Error::UnsupportedStyleSchemaRev(_)
        | Ust1Error::UnsupportedTableVersion { .. } => SideTableError::Ust1UnsupportedVersion,
        Ust1Error::EmptyStream
        | Ust1Error::UnalignedLength(_)
        | Ust1Error::TruncatedHeader
        | Ust1Error::TruncatedTableDirectory
        | Ust1Error::Truncated { .. }
        | Ust1Error::TotalWordsMismatch { .. }
        | Ust1Error::RowCountOverflow { .. }
        | Ust1Error::StringPoolSizeMismatch { .. }
        | Ust1Error::StringCountMismatch { .. } => SideTableError::Ust1Truncated,
        Ust1Error::WordCountOverflow { .. } => SideTableError::Ust1TooLarge,
        _ => SideTableError::Ust1Invalid,
    }
}

fn hash_raw_words(words: &[u32]) -> u64 {
    let mut hash = SIDE_HASH_OFFSET;
    side_hash_u32(&mut hash, words.len() as u32);
    for &word in words {
        side_hash_u32(&mut hash, word);
    }
    hash
}

fn decode_ust1_words(words: &[u32]) -> Result<V2SideTables, SideTableError> {
    if words.len() > audit_ust1::UST1_MAX_WORDS {
        return Err(SideTableError::Ust1TooLarge);
    }
    let mut bytes = Vec::with_capacity(words.len() * 4);
    for &word in words {
        bytes.extend_from_slice(&word.to_le_bytes());
    }
    let document = audit_ust1::decode(&bytes).map_err(map_ust1_error)?;
    let state_hash = hash_raw_words(words);
    Ok(V2SideTables::Ust1(Ust1LayoutSide {
        document,
        state_hash,
    }))
}

/// Ref word indices in a 128-word StyleRecord v2 (mirror `crate::style`).
const REF_WORD_TRANSFORMS: usize = 110;
const REF_WORD_GRID_TRACKS: usize = 115;
const REF_WORD_TEXT_EXTRAS: usize = 117;
const REF_WORD_TABLE_STYLES: usize = 118;

/// UST1 `gridTracks` axis enum (`SIDE_V2_GRID_AXIS`: 1 columns, 2 rows, 3 both).
const UST1_GRID_AXIS_COLUMNS: u32 = 1;
const UST1_GRID_AXIS_ROWS: u32 = 2;
const UST1_GRID_AXIS_BOTH: u32 = 3;

fn ust1_ref_row<'a, T>(rows: &'a [T], words: &[u32], word: usize) -> Option<&'a T> {
    let row_ref = words.get(word).copied().unwrap_or(0);
    if row_ref == 0 {
        return None;
    }
    rows.get((row_ref - 1) as usize)
}

fn ust1_transform_row<'a>(doc: &'a Ust1Document, words: &[u32]) -> Option<&'a Ust1TransformRow> {
    ust1_ref_row(&doc.tables.transforms, words, REF_WORD_TRANSFORMS)
}

fn ust1_grid_row<'a>(doc: &'a Ust1Document, words: &[u32]) -> Option<&'a Ust1GridTracksRow> {
    ust1_ref_row(&doc.tables.grid_tracks, words, REF_WORD_GRID_TRACKS)
}

fn ust1_text_extras_row<'a>(
    doc: &'a Ust1Document,
    words: &[u32],
) -> Option<&'a Ust1TextExtrasRow> {
    ust1_ref_row(&doc.tables.text_extras, words, REF_WORD_TEXT_EXTRAS)
}

fn ust1_table_styles_row<'a>(
    doc: &'a Ust1Document,
    words: &[u32],
) -> Option<&'a Ust1TableStylesRow> {
    ust1_ref_row(&doc.tables.table_styles, words, REF_WORD_TABLE_STYLES)
}

/// Translate percent translate coefficients of a UST1 transforms row into the
/// `TRANSFORM_PCT_*` flag subset (mirrors the JS `sideTransformPctFlagsFromV2Row`).
fn ust1_transform_pct_flags(row: &Ust1TransformRow) -> u32 {
    let mut flags = 0u32;
    if row.translate_percent_x != 0.0 || row.translate_percent_cross_x != 0.0 {
        flags |= TRANSFORM_PCT_TRANSLATE_X;
    }
    if row.translate_percent_y != 0.0 || row.translate_percent_cross_y != 0.0 {
        flags |= TRANSFORM_PCT_TRANSLATE_Y;
    }
    flags & TRANSFORM_PCT_MASK
}

fn ust1_unit_suffix(unit: u32) -> Option<&'static str> {
    match unit {
        SIDE_UNIT_PX => Some("px"),
        SIDE_UNIT_PERCENT => Some("%"),
        SIDE_UNIT_EM => Some("em"),
        SIDE_UNIT_REM => Some("rem"),
        SIDE_UNIT_VW => Some("vw"),
        SIDE_UNIT_VH => Some("vh"),
        _ => None,
    }
}

fn push_ust1_f32(out: &mut String, value: f32) {
    let normalized = if value == 0.0 { 0.0 } else { value };
    let _ = write!(out, "{}", normalized);
}

/// Render a UST1 linear length (`unit == 8`: `value` = percentage coefficient,
/// `px_term` = constant px) as a CSS expression the grid track parser resolves
/// through `style::resolved` (`eval_math` with the grid available width).
fn write_ust1_linear_calc(out: &mut String, value: f32, px_term: f32) -> bool {
    if !value.is_finite() || !px_term.is_finite() {
        return false;
    }
    if px_term == 0.0 {
        push_ust1_f32(out, value);
        out.push('%');
        return true;
    }
    if value == 0.0 {
        push_ust1_f32(out, px_term);
        out.push_str("px");
        return true;
    }
    out.push_str("calc(");
    push_ust1_f32(out, value);
    out.push('%');
    if px_term >= 0.0 {
        out.push_str(" + ");
        push_ust1_f32(out, px_term);
    } else {
        out.push_str(" - ");
        push_ust1_f32(out, -px_term);
    }
    out.push_str("px)");
    true
}

/// Render a UST1 `TrackNode` as the same canonical track text the AIRS decoder
/// produces, so the layout engine sees identical raw CSS strings on both paths.
fn write_ust1_track_node(
    doc: &Ust1Document,
    node: &Ust1TrackNode,
    out: &mut String,
    depth: usize,
    budget: &mut usize,
) -> bool {
    if depth > SIDE_MAX_TRACK_DEPTH || *budget == 0 {
        return false;
    }
    *budget -= 1;
    match node.kind {
        SIDE_TRACK_KIND_AUTO => out.push_str("auto"),
        SIDE_TRACK_KIND_MIN_CONTENT => out.push_str("min-content"),
        SIDE_TRACK_KIND_MAX_CONTENT => out.push_str("max-content"),
        SIDE_TRACK_KIND_LENGTH => {
            if !node.value.is_finite() {
                return false;
            }
            if node.unit == SIDE_UNIT_LINEAR {
                // Linear percentage calc: resolve via calc(pct% + px) instead of
                // coercing to px.
                if !write_ust1_linear_calc(out, node.value, node.px_term) {
                    return false;
                }
            } else if node.unit == SIDE_UNIT_CH
                || node.unit == SIDE_UNIT_VW
                || node.unit == SIDE_UNIT_VH
            {
                // ch (no glyph advance) and viewport units (grid parser receives the
                // container width, not the viewport) cannot be resolved exactly by the
                // grid track parser; fail closed for this field instead of yielding 0px.
                return false;
            } else if let Some(suffix) = ust1_unit_suffix(node.unit) {
                push_ust1_f32(out, node.value);
                out.push_str(suffix);
            } else {
                return false;
            }
        }
        SIDE_TRACK_KIND_FR => {
            if !node.value.is_finite() {
                return false;
            }
            push_ust1_f32(out, node.value);
            out.push_str("fr");
        }
        SIDE_TRACK_KIND_MINMAX => {
            out.push_str("minmax(");
            let Some(min) = node.min.as_deref() else {
                return false;
            };
            if !write_ust1_track_node(doc, min, out, depth + 1, budget) {
                return false;
            }
            out.push_str(", ");
            let Some(max) = node.max.as_deref() else {
                return false;
            };
            if !write_ust1_track_node(doc, max, out, depth + 1, budget) {
                return false;
            }
            out.push(')');
        }
        SIDE_TRACK_KIND_FIT_CONTENT => {
            out.push_str("fit-content(");
            let Some(value) = node.fit_value.as_deref() else {
                return false;
            };
            if !write_ust1_track_node(doc, value, out, depth + 1, budget) {
                return false;
            }
            out.push(')');
        }
        SIDE_TRACK_KIND_REPEAT => {
            match node.count_kind {
                SIDE_REPEAT_INTEGER => {
                    let _ = write!(out, "repeat({}, ", node.count);
                }
                SIDE_REPEAT_AUTO_FILL => out.push_str("repeat(auto-fill, "),
                SIDE_REPEAT_AUTO_FIT => out.push_str("repeat(auto-fit, "),
                _ => return false,
            }
            if node.tracks.len() > SIDE_MAX_TRACK_NODES {
                return false;
            }
            for (index, child) in node.tracks.iter().enumerate() {
                if index > 0 {
                    out.push(' ');
                }
                if !write_ust1_track_node(doc, child, out, depth + 1, budget) {
                    return false;
                }
            }
            out.push(')');
        }
        SIDE_TRACK_KIND_LINE_NAMES => {
            if node.name_ids.len() > SIDE_MAX_TRACK_NODES {
                return false;
            }
            out.push('[');
            for (index, &name_id) in node.name_ids.iter().enumerate() {
                let Some(name) = doc.string_id(name_id) else {
                    return false;
                };
                if index > 0 {
                    out.push(' ');
                }
                out.push_str(name);
            }
            out.push(']');
        }
        _ => return false,
    }
    true
}

fn ust1_track_list_text(doc: &Ust1Document, tracks: &[Ust1TrackNode]) -> Option<String> {
    if tracks.len() > SIDE_MAX_TRACK_NODES {
        return None;
    }
    let mut out = String::new();
    let mut budget = SIDE_MAX_TRACK_NODES;
    for (index, node) in tracks.iter().enumerate() {
        if index > 0 {
            out.push(' ');
        }
        if !write_ust1_track_node(doc, node, &mut out, 0, &mut budget) {
            return None;
        }
    }
    Some(out)
}

fn ust1_grid_line_text(doc: &Ust1Document, line: &Ust1GridLine) -> Option<String> {
    let nth = line.value as i32;
    let render_name = |name: &str, span: bool| -> String {
        let mut out = String::new();
        if span {
            out.push_str("span ");
        }
        out.push_str(name);
        if nth != 1 {
            let _ = write!(out, " {}", nth);
        }
        out
    };
    match line.kind {
        SIDE_LINE_AUTO => None,
        SIDE_LINE_INTEGER => Some(format!("{}", nth)),
        SIDE_LINE_SPAN => Some(format!("span {}", (line.value as i32).max(1))),
        SIDE_LINE_NAME => Some(render_name(doc.string_id(line.name)?, false)),
        SIDE_LINE_SPAN_NAME => Some(render_name(doc.string_id(line.name)?, true)),
        _ => None,
    }
}

fn ust1_auto_flow_text(bits: u32) -> Option<String> {
    const ROW: u32 = 1 << 0;
    const COLUMN: u32 = 1 << 1;
    const DENSE: u32 = 1 << 2;
    if bits == 0 || bits & !(ROW | COLUMN | DENSE) != 0 {
        return None;
    }
    if bits & ROW != 0 && bits & COLUMN != 0 {
        return None;
    }
    let mut out = String::new();
    out.push_str(if bits & COLUMN != 0 { "column" } else { "row" });
    if bits & DENSE != 0 {
        out.push_str(" dense");
    }
    Some(out)
}

/// Component-wise track list rendering: an unresolvable track list (e.g. a `ch`
/// unit) drops only that grid field instead of the whole side style.
fn ust1_grid_side(doc: &Ust1Document, row: &Ust1GridTracksRow) -> V2GridSide {
    let mut grid = V2GridSide::default();
    let (columns, rows): (&[Ust1TrackNode], &[Ust1TrackNode]) = match row.axis {
        UST1_GRID_AXIS_COLUMNS => (&row.tracks, &[]),
        UST1_GRID_AXIS_ROWS => (&[], &row.tracks),
        UST1_GRID_AXIS_BOTH => (&row.column_tracks, &row.row_tracks),
        _ => return grid,
    };
    if !columns.is_empty() {
        grid.template_columns = ust1_track_list_text(doc, columns);
    }
    if !rows.is_empty() {
        grid.template_rows = ust1_track_list_text(doc, rows);
    }
    if !row.auto_columns.is_empty() {
        grid.auto_columns = ust1_track_list_text(doc, &row.auto_columns);
    }
    if !row.auto_rows.is_empty() {
        grid.auto_rows = ust1_track_list_text(doc, &row.auto_rows);
    }
    if let Some(flow) = ust1_auto_flow_text(row.auto_flow) {
        grid.auto_flow = Some(flow);
    }
    grid.column_start = ust1_grid_line_text(doc, &row.column_start);
    grid.column_end = ust1_grid_line_text(doc, &row.column_end);
    grid.row_start = ust1_grid_line_text(doc, &row.row_start);
    grid.row_end = ust1_grid_line_text(doc, &row.row_end);
    grid
}

/// Render one border-spacing component only for units the table spacing resolver
/// resolves exactly from its `(cw, font, ch)` inputs: px and em. Other units
/// (rem ignores a non-16 root font, vw/vh have no viewport, ch has no glyph
/// advance) fail closed for the border-spacing field instead of miscomputing.
fn ust1_border_spacing_length_text(len: &Ust1Length) -> Option<String> {
    if len.unit == 0 || !len.value.is_finite() || len.value < 0.0 {
        return None;
    }
    let suffix = match len.unit {
        SIDE_UNIT_PX => "px",
        SIDE_UNIT_EM => "em",
        _ => return None,
    };
    let mut out = String::new();
    push_ust1_f32(&mut out, len.value);
    out.push_str(suffix);
    Some(out)
}

fn ust1_border_spacing_text(row: &Ust1TableStylesRow) -> Option<String> {
    if row.border_spacing_count == 0 || row.border_spacing_x.unit == 0 {
        return None;
    }
    let x = ust1_border_spacing_length_text(&row.border_spacing_x)?;
    if row.border_spacing_count >= 2 && row.border_spacing_y.unit != 0 {
        let y = ust1_border_spacing_length_text(&row.border_spacing_y)?;
        Some(format!("{x} {y}"))
    } else {
        Some(x)
    }
}

/// Table side conversion is field-wise fail-closed: an unknown enum / unsupported
/// border-spacing unit omits only that field; other table fields still apply.
fn ust1_table_side(row: &Ust1TableStylesRow) -> V2TableSide {
    let table_layout = match row.table_layout {
        0 => None,
        1 => Some("auto"),
        2 => Some("fixed"),
        _ => None,
    };
    let border_collapse = match row.border_collapse {
        0 => None,
        1 => Some("separate"),
        2 => Some("collapse"),
        _ => None,
    };
    let caption_side = match row.caption_side {
        0 => None,
        1 => Some("top"),
        2 => Some("bottom"),
        3 => Some("left"),
        4 => Some("right"),
        _ => None,
    };
    let empty_cells = match row.empty_cells {
        0 => None,
        1 => Some("show"),
        2 => Some("hide"),
        _ => None,
    };
    V2TableSide {
        table_layout,
        border_collapse,
        border_spacing: ust1_border_spacing_text(row),
        caption_side,
        empty_cells,
    }
}

fn ust1_side_style(doc: &Ust1Document, words: &[u32]) -> V2SideStyle {
    let mut style = V2SideStyle::default();
    if let Some(row) = ust1_transform_row(doc, words) {
        style.transform_pct_flags = ust1_transform_pct_flags(row);
    }
    if let Some(row) = ust1_grid_row(doc, words) {
        style.grid = ust1_grid_side(doc, row);
    }
    if let Some(row) = ust1_table_styles_row(doc, words) {
        style.table = ust1_table_side(row);
    }
    #[cfg(feature = "abi-v2")]
    if let Some(row) = ust1_text_extras_row(doc, words) {
        if row.font_variant_numeric_mask != 0 {
            style.font_variant_numeric_mask = Some(row.font_variant_numeric_mask);
        }
    }
    style
}

const SIDE_HASH_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const SIDE_HASH_PRIME: u64 = 0x100_0000_01b3;

fn side_hash_u32(hash: &mut u64, value: u32) {
    for byte in value.to_le_bytes() {
        *hash ^= u64::from(byte);
        *hash = hash.wrapping_mul(SIDE_HASH_PRIME);
    }
}

fn side_hash_opt(hash: &mut u64, value: Option<&str>) {
    match value {
        None => side_hash_u32(hash, 0),
        Some(text) => {
            side_hash_u32(hash, 1);
            side_hash_u32(hash, text.len() as u32);
            for byte in text.as_bytes() {
                *hash ^= u64::from(*byte);
                *hash = hash.wrapping_mul(SIDE_HASH_PRIME);
            }
        }
    }
}

fn side_hash_style(hash: &mut u64, style: &V2SideStyle) {
    side_hash_opt(hash, style.display_override);
    side_hash_opt(hash, style.grid.template_columns.as_deref());
    side_hash_opt(hash, style.grid.template_rows.as_deref());
    side_hash_opt(hash, style.grid.auto_columns.as_deref());
    side_hash_opt(hash, style.grid.auto_rows.as_deref());
    side_hash_opt(hash, style.grid.auto_flow.as_deref());
    side_hash_opt(hash, style.grid.column_start.as_deref());
    side_hash_opt(hash, style.grid.column_end.as_deref());
    side_hash_opt(hash, style.grid.row_start.as_deref());
    side_hash_opt(hash, style.grid.row_end.as_deref());
    side_hash_opt(hash, style.grid.template_areas.as_deref());
    side_hash_opt(hash, style.grid.area.as_deref());
    side_hash_opt(hash, style.table.table_layout);
    side_hash_opt(hash, style.table.border_collapse);
    side_hash_opt(hash, style.table.border_spacing.as_deref());
    side_hash_opt(hash, style.table.caption_side);
    side_hash_opt(hash, style.table.empty_cells);
    side_hash_opt(hash, style.text_overflow);
    match style.ellipsis_advance {
        None => side_hash_u32(hash, 0),
        Some(value) => {
            side_hash_u32(hash, 1);
            side_hash_u32(hash, value.to_bits());
        }
    }
    side_hash_u32(hash, style.transform_pct_flags);
    side_hash_opt(hash, style.vertical_align.as_deref());
    #[cfg(feature = "abi-v2")]
    {
        match style.word_spacing_px {
            None => side_hash_u32(hash, 0),
            Some(value) => {
                side_hash_u32(hash, 1);
                side_hash_u32(hash, value.to_bits());
            }
        }
        match style.font_variant_numeric_mask {
            None => side_hash_u32(hash, 0),
            Some(mask) => {
                side_hash_u32(hash, 1);
                side_hash_u32(hash, mask);
            }
        }
    }
}

struct Cursor<'a> {
    words: &'a [u32],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(words: &'a [u32]) -> Self {
        Self { words, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.words.len().saturating_sub(self.pos)
    }

    fn next(&mut self) -> Result<u32, SideTableError> {
        let value = *self.words.get(self.pos).ok_or(SideTableError::TooShort)?;
        self.pos += 1;
        Ok(value)
    }

    fn take(&mut self, count: usize) -> Result<&'a [u32], SideTableError> {
        let end = self.pos.checked_add(count).ok_or(SideTableError::TooShort)?;
        if end > self.words.len() {
            return Err(SideTableError::TooShort);
        }
        let slice = &self.words[self.pos..end];
        self.pos = end;
        Ok(slice)
    }
}

fn expect_len<'a>(payload: &'a [u32], expected: usize, what: &'static str) -> Result<&'a [u32], SideTableError> {
    if payload.len() != expected {
        return Err(SideTableError::InvalidPayload(what));
    }
    Ok(payload)
}

fn unit_suffix(unit: u32) -> Result<&'static str, SideTableError> {
    match unit {
        SIDE_UNIT_PX => Ok("px"),
        SIDE_UNIT_PERCENT => Ok("%"),
        SIDE_UNIT_EM => Ok("em"),
        SIDE_UNIT_REM => Ok("rem"),
        SIDE_UNIT_VW => Ok("vw"),
        SIDE_UNIT_VH => Ok("vh"),
        other => Err(SideTableError::InvalidUnit(other)),
    }
}

fn push_f32(out: &mut String, value: f32) {
    let normalized = if value == 0.0 { 0.0 } else { value };
    let _ = write!(out, "{}", normalized);
}

pub(crate) fn display_keyword(code: u32) -> Option<&'static str> {
    match code {
        SIDE_DISPLAY_NONE => Some("none"),
        SIDE_DISPLAY_BLOCK => Some("block"),
        SIDE_DISPLAY_INLINE => Some("inline"),
        SIDE_DISPLAY_INLINE_BLOCK => Some("inline-block"),
        SIDE_DISPLAY_FLEX => Some("flex"),
        SIDE_DISPLAY_INLINE_FLEX => Some("inline-flex"),
        SIDE_DISPLAY_GRID => Some("grid"),
        SIDE_DISPLAY_INLINE_GRID => Some("inline-grid"),
        SIDE_DISPLAY_TABLE => Some("table"),
        SIDE_DISPLAY_INLINE_TABLE => Some("inline-table"),
        SIDE_DISPLAY_LIST_ITEM => Some("list-item"),
        SIDE_DISPLAY_CONTENTS => Some("contents"),
        SIDE_DISPLAY_FLOW_ROOT => Some("flow-root"),
        SIDE_DISPLAY_TABLE_ROW => Some("table-row"),
        SIDE_DISPLAY_TABLE_ROW_GROUP => Some("table-row-group"),
        SIDE_DISPLAY_TABLE_HEADER_GROUP => Some("table-header-group"),
        SIDE_DISPLAY_TABLE_FOOTER_GROUP => Some("table-footer-group"),
        SIDE_DISPLAY_TABLE_CAPTION => Some("table-caption"),
        SIDE_DISPLAY_TABLE_COLUMN => Some("table-column"),
        SIDE_DISPLAY_TABLE_COLUMN_GROUP => Some("table-column-group"),
        SIDE_DISPLAY_TABLE_CELL => Some("table-cell"),
        _ => None,
    }
}

fn validate_ident(name: &str) -> Result<(), SideTableError> {
    if name.is_empty() || name.len() > SIDE_MAX_NAME_BYTES {
        return Err(SideTableError::InvalidName);
    }
    for ch in name.chars() {
        if ch.is_whitespace() || matches!(ch, '[' | ']' | '(' | ')' | ',' | '"' | '\'' | '\\') {
            return Err(SideTableError::InvalidName);
        }
    }
    Ok(())
}

fn read_name_blob(cur: &mut Cursor<'_>) -> Result<String, SideTableError> {
    let len = cur.next()? as usize;
    if len == 0 || len > SIDE_MAX_NAME_BYTES {
        return Err(SideTableError::InvalidName);
    }
    let mut bytes = Vec::with_capacity(len);
    for _ in 0..len {
        let word = cur.next()?;
        if word > 0xFF {
            return Err(SideTableError::InvalidName);
        }
        bytes.push(word as u8);
    }
    let name = String::from_utf8(bytes).map_err(|_| SideTableError::InvalidUtf8)?;
    validate_ident(&name)?;
    Ok(name)
}

fn decode_byte_blob(payload: &[u32]) -> Result<String, SideTableError> {
    if payload.is_empty() {
        return Err(SideTableError::InvalidPayload("blob"));
    }
    let len = payload[0] as usize;
    if len > SIDE_MAX_BLOB_BYTES {
        return Err(SideTableError::LimitExceeded("blob"));
    }
    if len != payload.len() - 1 {
        return Err(SideTableError::InvalidPayload("blob_len"));
    }
    let mut bytes = Vec::with_capacity(len);
    for &word in &payload[1..] {
        if word > 0xFF {
            return Err(SideTableError::InvalidPayload("blob_byte"));
        }
        bytes.push(word as u8);
    }
    String::from_utf8(bytes).map_err(|_| SideTableError::InvalidUtf8)
}

fn write_track_node(
    cur: &mut Cursor<'_>,
    out: &mut String,
    depth: usize,
    budget: &mut usize,
) -> Result<(), SideTableError> {
    if depth > SIDE_MAX_TRACK_DEPTH {
        return Err(SideTableError::LimitExceeded("track_depth"));
    }
    if *budget == 0 {
        return Err(SideTableError::LimitExceeded("track_nodes"));
    }
    *budget -= 1;
    let kind = cur.next()?;
    match kind {
        SIDE_TRACK_KIND_AUTO => out.push_str("auto"),
        SIDE_TRACK_KIND_MIN_CONTENT => out.push_str("min-content"),
        SIDE_TRACK_KIND_MAX_CONTENT => out.push_str("max-content"),
        SIDE_TRACK_KIND_LENGTH => {
            let unit = cur.next()?;
            let bits = cur.next()?;
            let value = f32::from_bits(bits);
            if !value.is_finite() {
                return Err(SideTableError::InvalidF32("track_length"));
            }
            let suffix = unit_suffix(unit)?;
            push_f32(out, value);
            out.push_str(suffix);
        }
        SIDE_TRACK_KIND_FR => {
            let bits = cur.next()?;
            let value = f32::from_bits(bits);
            if !value.is_finite() {
                return Err(SideTableError::InvalidF32("track_fr"));
            }
            push_f32(out, value);
            out.push_str("fr");
        }
        SIDE_TRACK_KIND_MINMAX => {
            out.push_str("minmax(");
            write_track_node(cur, out, depth + 1, budget)?;
            out.push_str(", ");
            write_track_node(cur, out, depth + 1, budget)?;
            out.push(')');
        }
        SIDE_TRACK_KIND_FIT_CONTENT => {
            out.push_str("fit-content(");
            write_track_node(cur, out, depth + 1, budget)?;
            out.push(')');
        }
        SIDE_TRACK_KIND_REPEAT => {
            let repeat_kind = cur.next()?;
            let count = cur.next()?;
            let track_count = cur.next()? as usize;
            if track_count > SIDE_MAX_TRACK_NODES {
                return Err(SideTableError::LimitExceeded("repeat_tracks"));
            }
            match repeat_kind {
                SIDE_REPEAT_INTEGER => {
                    let _ = write!(out, "repeat({}, ", count);
                }
                SIDE_REPEAT_AUTO_FILL => out.push_str("repeat(auto-fill, "),
                SIDE_REPEAT_AUTO_FIT => out.push_str("repeat(auto-fit, "),
                _ => return Err(SideTableError::InvalidPayload("repeat_kind")),
            }
            for index in 0..track_count {
                if index > 0 {
                    out.push(' ');
                }
                write_track_node(cur, out, depth + 1, budget)?;
            }
            out.push(')');
        }
        SIDE_TRACK_KIND_LINE_NAMES => {
            let name_count = cur.next()? as usize;
            if name_count > SIDE_MAX_TRACK_NODES {
                return Err(SideTableError::LimitExceeded("line_names"));
            }
            out.push('[');
            for index in 0..name_count {
                if index > 0 {
                    out.push(' ');
                }
                let name = read_name_blob(cur)?;
                out.push_str(&name);
            }
            out.push(']');
        }
        other => return Err(SideTableError::InvalidTrackKind(other)),
    }
    Ok(())
}

fn parse_track_list(payload: &[u32]) -> Result<String, SideTableError> {
    let mut cur = Cursor::new(payload);
    let count = cur.next()? as usize;
    if count > SIDE_MAX_TRACK_NODES {
        return Err(SideTableError::LimitExceeded("track_count"));
    }
    let mut budget = SIDE_MAX_TRACK_NODES;
    let mut out = String::new();
    for index in 0..count {
        if index > 0 {
            out.push(' ');
        }
        write_track_node(&mut cur, &mut out, 0, &mut budget)?;
    }
    if cur.remaining() != 0 {
        return Err(SideTableError::InvalidPayload("track_trailing"));
    }
    Ok(out)
}

fn format_line_name(name: &str, nth: i32, span: bool) -> String {
    let mut out = String::new();
    if span {
        out.push_str("span ");
    }
    out.push_str(name);
    if nth != 1 {
        let _ = write!(out, " {}", nth);
    }
    out
}

fn parse_line_payload(payload: &[u32]) -> Result<String, SideTableError> {
    let mut cur = Cursor::new(payload);
    let kind = cur.next()?;
    let out = match kind {
        SIDE_LINE_AUTO => "auto".to_string(),
        SIDE_LINE_INTEGER => {
            let value = cur.next()? as i32;
            let mut out = String::new();
            let _ = write!(out, "{}", value);
            out
        }
        SIDE_LINE_SPAN => {
            let count = cur.next()?;
            let mut out = String::new();
            let _ = write!(out, "span {}", count.max(1));
            out
        }
        SIDE_LINE_NAME => {
            let nth = cur.next()? as i32;
            let name = read_name_blob(&mut cur)?;
            format_line_name(&name, nth, false)
        }
        SIDE_LINE_SPAN_NAME => {
            let nth = cur.next()? as i32;
            let name = read_name_blob(&mut cur)?;
            format_line_name(&name, nth, true)
        }
        _ => return Err(SideTableError::InvalidPayload("line_kind")),
    };
    if cur.remaining() != 0 {
        return Err(SideTableError::InvalidPayload("line_trailing"));
    }
    Ok(out)
}

fn parse_auto_flow(payload: &[u32]) -> Result<String, SideTableError> {
    expect_len(payload, 1, "grid_auto_flow")?;
    let bits = payload[0];
    if bits & !3 != 0 {
        return Err(SideTableError::InvalidPayload("grid_auto_flow"));
    }
    let mut out = String::new();
    out.push_str(if bits & 1 != 0 { "column" } else { "row" });
    if bits & 2 != 0 {
        out.push_str(" dense");
    }
    Ok(out)
}

fn parse_border_spacing(payload: &[u32]) -> Result<String, SideTableError> {
    if payload.is_empty() {
        return Err(SideTableError::InvalidPayload("border_spacing"));
    }
    let count = payload[0] as usize;
    if count != 1 && count != 2 {
        return Err(SideTableError::InvalidPayload("border_spacing_count"));
    }
    if payload.len() != 1 + count * 2 {
        return Err(SideTableError::InvalidPayload("border_spacing_len"));
    }
    let mut out = String::new();
    for index in 0..count {
        let unit = payload[1 + index * 2];
        let bits = payload[2 + index * 2];
        let value = f32::from_bits(bits);
        if !value.is_finite() || value < 0.0 {
            return Err(SideTableError::InvalidF32("border_spacing"));
        }
        let suffix = unit_suffix(unit)?;
        if index > 0 {
            out.push(' ');
        }
        push_f32(&mut out, value);
        out.push_str(suffix);
    }
    Ok(out)
}

fn parse_field(style: &mut V2SideStyle, field_id: u32, payload: &[u32]) -> Result<(), SideTableError> {
    match field_id {
        SIDE_FIELD_DISPLAY_OVERRIDE => {
            expect_len(payload, 1, "display_override")?;
            let code = payload[0];
            style.display_override = Some(display_keyword(code).ok_or(SideTableError::InvalidEnum("display", code))?);
        }
        SIDE_FIELD_GRID_TEMPLATE_COLUMNS => style.grid.template_columns = Some(parse_track_list(payload)?),
        SIDE_FIELD_GRID_TEMPLATE_ROWS => style.grid.template_rows = Some(parse_track_list(payload)?),
        SIDE_FIELD_GRID_AUTO_COLUMNS => style.grid.auto_columns = Some(parse_track_list(payload)?),
        SIDE_FIELD_GRID_AUTO_ROWS => style.grid.auto_rows = Some(parse_track_list(payload)?),
        SIDE_FIELD_GRID_AUTO_FLOW => style.grid.auto_flow = Some(parse_auto_flow(payload)?),
        SIDE_FIELD_GRID_COLUMN_START => style.grid.column_start = Some(parse_line_payload(payload)?),
        SIDE_FIELD_GRID_COLUMN_END => style.grid.column_end = Some(parse_line_payload(payload)?),
        SIDE_FIELD_GRID_ROW_START => style.grid.row_start = Some(parse_line_payload(payload)?),
        SIDE_FIELD_GRID_ROW_END => style.grid.row_end = Some(parse_line_payload(payload)?),
        SIDE_FIELD_GRID_TEMPLATE_AREAS => style.grid.template_areas = Some(decode_byte_blob(payload)?),
        SIDE_FIELD_GRID_AREA => style.grid.area = Some(decode_byte_blob(payload)?),
        SIDE_FIELD_TABLE_LAYOUT => {
            expect_len(payload, 1, "table_layout")?;
            style.table.table_layout = Some(match payload[0] {
                1 => "auto",
                2 => "fixed",
                other => return Err(SideTableError::InvalidEnum("table_layout", other)),
            });
        }
        SIDE_FIELD_BORDER_COLLAPSE => {
            expect_len(payload, 1, "border_collapse")?;
            style.table.border_collapse = Some(match payload[0] {
                1 => "separate",
                2 => "collapse",
                other => return Err(SideTableError::InvalidEnum("border_collapse", other)),
            });
        }
        SIDE_FIELD_BORDER_SPACING => style.table.border_spacing = Some(parse_border_spacing(payload)?),
        SIDE_FIELD_CAPTION_SIDE => {
            expect_len(payload, 1, "caption_side")?;
            style.table.caption_side = Some(match payload[0] {
                1 => "top",
                2 => "bottom",
                other => return Err(SideTableError::InvalidEnum("caption_side", other)),
            });
        }
        SIDE_FIELD_EMPTY_CELLS => {
            expect_len(payload, 1, "empty_cells")?;
            style.table.empty_cells = Some(match payload[0] {
                1 => "show",
                2 => "hide",
                other => return Err(SideTableError::InvalidEnum("empty_cells", other)),
            });
        }
        SIDE_FIELD_TEXT_OVERFLOW => {
            if payload.is_empty() || payload.len() > 2 {
                return Err(SideTableError::InvalidPayload("text_overflow"));
            }
            style.text_overflow = Some(match payload[0] {
                SIDE_TEXT_OVERFLOW_CLIP => "clip",
                SIDE_TEXT_OVERFLOW_ELLIPSIS => "ellipsis",
                other => return Err(SideTableError::InvalidEnum("text_overflow", other)),
            });
            if payload.len() == 2 {
                let value = f32::from_bits(payload[1]);
                if !value.is_finite() || value < 0.0 {
                    return Err(SideTableError::InvalidF32("text_overflow_ellipsis_advance"));
                }
                style.ellipsis_advance = Some(value);
            }
        }
        SIDE_FIELD_TRANSFORM_PCT_FLAGS => {
            expect_len(payload, 1, "transform_pct_flags")?;
            let flags = payload[0];
            if flags & !TRANSFORM_PCT_MASK != 0 {
                return Err(SideTableError::InvalidPayload("transform_pct_flags"));
            }
            style.transform_pct_flags = flags;
        }
        SIDE_FIELD_VERTICAL_ALIGN => {
            expect_len(payload, 2, "vertical_align")?;
            let unit = payload[0];
            let value = f32::from_bits(payload[1]);
            if !value.is_finite() {
                return Err(SideTableError::InvalidF32("vertical_align"));
            }
            let suffix = unit_suffix(unit)?;
            let mut raw = String::new();
            push_f32(&mut raw, value);
            raw.push_str(suffix);
            style.vertical_align = Some(raw);
        }
        #[cfg(feature = "abi-v2")]
        SIDE_FIELD_WORD_SPACING => {
            expect_len(payload, 1, "word_spacing")?;
            let value = f32::from_bits(payload[0]);
            if !value.is_finite() {
                return Err(SideTableError::InvalidF32("word_spacing"));
            }
            style.word_spacing_px = Some(value);
        }
        #[cfg(feature = "abi-v2")]
        SIDE_FIELD_FONT_VARIANT_NUMERIC => {
            expect_len(payload, 1, "font_variant_numeric")?;
            let mask = payload[0];
            if mask & !FONT_VARIANT_NUMERIC_KNOWN != 0 {
                return Err(SideTableError::InvalidEnum("font_variant_numeric", mask));
            }
            if mask & FONT_VARIANT_NUMERIC_NORMAL != 0 && mask != FONT_VARIANT_NUMERIC_NORMAL {
                return Err(SideTableError::InvalidEnum("font_variant_numeric", mask));
            }
            if mask & FONT_VARIANT_NUMERIC_LINING != 0 && mask & FONT_VARIANT_NUMERIC_OLDSTYLE != 0 {
                return Err(SideTableError::InvalidEnum("font_variant_numeric", mask));
            }
            if mask & FONT_VARIANT_NUMERIC_PROPORTIONAL != 0
                && mask & FONT_VARIANT_NUMERIC_TABULAR != 0
            {
                return Err(SideTableError::InvalidEnum("font_variant_numeric", mask));
            }
            if mask & FONT_VARIANT_NUMERIC_DIAGONAL_FRACTIONS != 0
                && mask & FONT_VARIANT_NUMERIC_STACKED_FRACTIONS != 0
            {
                return Err(SideTableError::InvalidEnum("font_variant_numeric", mask));
            }
            style.font_variant_numeric_mask = Some(mask);
        }
        other => return Err(SideTableError::UnknownField(other)),
    }
    Ok(())
}

/// Parse and validate an `air_layout_set_side_tables` word stream. Empty input clears the table.
///
/// Two wire formats are accepted:
/// - UST1 (magic `"UST1"` 0x3154_5355): the canonical 12-table + string-pool side-table
///   stream (`audit_ust1::decode`, strict fail-closed: version/schema, length, checksum,
///   directory, refs, canonical rules); rows are resolved per StyleRecord v2 ref words.
/// - Legacy AIRS (magic `"AIRS"` 0x4149_5253): the u32 field stream keyed by `style_id`,
///   kept for legacy tests only.
pub(crate) fn parse_side_tables_words(words: &[u32]) -> Result<V2SideTables, SideTableError> {
    if words.is_empty() {
        return Ok(V2SideTables::default());
    }
    if words[0] == SIDE_TABLE_UST1_MAGIC {
        return decode_ust1_words(words);
    }
    parse_airs_words(words)
}

fn parse_airs_words(words: &[u32]) -> Result<V2SideTables, SideTableError> {
    if words.is_empty() {
        return Ok(V2SideTables::default());
    }
    if words.len() < 3 {
        return Err(SideTableError::TooShort);
    }
    let mut cur = Cursor::new(words);
    let magic = cur.next()?;
    if magic != SIDE_TABLE_MAGIC {
        return Err(SideTableError::BadMagic);
    }
    let version = cur.next()?;
    if version != SIDE_TABLE_VERSION {
        return Err(SideTableError::UnsupportedVersion(version));
    }
    let record_count = cur.next()? as usize;
    if record_count > SIDE_MAX_RECORDS {
        return Err(SideTableError::LimitExceeded("record_count"));
    }
    let mut styles = BTreeMap::new();
    for _ in 0..record_count {
        let style_id = cur.next()?;
        if styles.contains_key(&style_id) {
            return Err(SideTableError::DuplicateStyle(style_id));
        }
        let field_count = cur.next()? as usize;
        if field_count > SIDE_MAX_FIELDS {
            return Err(SideTableError::LimitExceeded("field_count"));
        }
        let mut style = V2SideStyle::default();
        let mut seen_fields: Vec<u32> = Vec::with_capacity(field_count);
        for _ in 0..field_count {
            let field_id = cur.next()?;
            if seen_fields.contains(&field_id) {
                return Err(SideTableError::DuplicateField(field_id));
            }
            seen_fields.push(field_id);
            let payload_len = cur.next()? as usize;
            if payload_len > SIDE_MAX_FIELD_WORDS {
                return Err(SideTableError::LimitExceeded("payload_len"));
            }
            let payload = cur.take(payload_len)?;
            parse_field(&mut style, field_id, payload)?;
        }
        styles.insert(style_id, style);
    }
    if cur.remaining() != 0 {
        return Err(SideTableError::TrailingWords);
    }
    Ok(V2SideTables::Airs(styles))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_blob(out: &mut Vec<u32>, text: &str) {
        let bytes = text.as_bytes();
        out.push(bytes.len() as u32);
        out.extend(bytes.iter().map(|&byte| u32::from(byte)));
    }

    fn push_field(out: &mut Vec<u32>, id: u32, payload: &[u32]) {
        out.push(id);
        out.push(payload.len() as u32);
        out.extend_from_slice(payload);
    }

    fn push_track_len(out: &mut Vec<u32>, unit: u32, value: f32) {
        out.push(SIDE_TRACK_KIND_LENGTH);
        out.push(unit);
        out.push(value.to_bits());
    }

    fn push_track_fr(out: &mut Vec<u32>, value: f32) {
        out.push(SIDE_TRACK_KIND_FR);
        out.push(value.to_bits());
    }

    fn build_stream(records: &[(u32, Vec<(u32, Vec<u32>)>)]) -> Vec<u32> {
        let mut out = vec![SIDE_TABLE_MAGIC, SIDE_TABLE_VERSION, records.len() as u32];
        for (style_id, fields) in records {
            out.push(*style_id);
            out.push(fields.len() as u32);
            for (id, payload) in fields {
                push_field(&mut out, *id, payload);
            }
        }
        out
    }

    #[test]
    fn parses_grid_tracks_flow_lines_and_table_fields() {
        let mut tracks = vec![4u32];
        // repeat(2, minmax(50px, 1fr)) 10% [main] auto
        tracks.push(SIDE_TRACK_KIND_REPEAT);
        tracks.push(SIDE_REPEAT_INTEGER);
        tracks.push(2);
        tracks.push(1);
        tracks.push(SIDE_TRACK_KIND_MINMAX);
        push_track_len(&mut tracks, SIDE_UNIT_PX, 50.0);
        push_track_fr(&mut tracks, 1.0);
        push_track_len(&mut tracks, SIDE_UNIT_PERCENT, 10.0);
        tracks.push(SIDE_TRACK_KIND_LINE_NAMES);
        tracks.push(1);
        push_blob(&mut tracks, "main");
        tracks.push(SIDE_TRACK_KIND_AUTO);

        let mut rows = vec![2u32];
        rows.push(SIDE_TRACK_KIND_FIT_CONTENT);
        push_track_len(&mut rows, SIDE_UNIT_EM, 2.0);
        rows.push(SIDE_TRACK_KIND_MIN_CONTENT);

        let mut areas = Vec::new();
        push_blob(&mut areas, "\"a a\" \"b c\"");

        let mut spacing = vec![2u32, SIDE_UNIT_PX, 5.0f32.to_bits(), SIDE_UNIT_PX, 3.0f32.to_bits()];

        let stream = build_stream(&[
            (
                3,
                vec![
                    (SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_ROW]),
                    (SIDE_FIELD_GRID_TEMPLATE_COLUMNS, tracks),
                    (SIDE_FIELD_GRID_TEMPLATE_ROWS, rows),
                    (SIDE_FIELD_GRID_AUTO_FLOW, vec![3]),
                    (SIDE_FIELD_GRID_COLUMN_START, vec![SIDE_LINE_INTEGER, 2u32]),
                    (SIDE_FIELD_GRID_COLUMN_END, vec![SIDE_LINE_SPAN, 2]),
                    (SIDE_FIELD_GRID_ROW_START, vec![SIDE_LINE_INTEGER, (-1i32) as u32]),
                    (SIDE_FIELD_GRID_ROW_END, vec![SIDE_LINE_NAME, 1, 4, b'm' as u32, b'a' as u32, b'i' as u32, b'n' as u32]),
                    (SIDE_FIELD_GRID_TEMPLATE_AREAS, areas),
                    (SIDE_FIELD_TABLE_LAYOUT, vec![2]),
                    (SIDE_FIELD_BORDER_COLLAPSE, vec![2]),
                    (SIDE_FIELD_BORDER_SPACING, std::mem::take(&mut spacing)),
                    (SIDE_FIELD_CAPTION_SIDE, vec![2]),
                    (SIDE_FIELD_EMPTY_CELLS, vec![2]),
                ],
            ),
            (
                9,
                vec![
                    (SIDE_FIELD_GRID_AUTO_COLUMNS, vec![1, SIDE_TRACK_KIND_REPEAT, SIDE_REPEAT_AUTO_FILL, 0, 1, SIDE_TRACK_KIND_AUTO]),
                    (SIDE_FIELD_GRID_ROW_END, vec![SIDE_LINE_SPAN_NAME, (-2i32) as u32, 3, b'r' as u32, b'o' as u32, b'w' as u32]),
                ],
            ),
        ]);

        let parsed = parse_side_tables_words(&stream).expect("valid side table stream");
        assert_eq!(parsed.len(), 2);
        let style = parsed.style(3).expect("style 3");
        assert_eq!(style.display_override, Some("table-row"));
        assert_eq!(
            style.grid.template_columns.as_deref(),
            Some("repeat(2, minmax(50px, 1fr)) 10% [main] auto")
        );
        assert_eq!(style.grid.template_rows.as_deref(), Some("fit-content(2em) min-content"));
        assert_eq!(style.grid.auto_flow.as_deref(), Some("column dense"));
        assert_eq!(style.grid.column_start.as_deref(), Some("2"));
        assert_eq!(style.grid.column_end.as_deref(), Some("span 2"));
        assert_eq!(style.grid.row_start.as_deref(), Some("-1"));
        assert_eq!(style.grid.row_end.as_deref(), Some("main"));
        assert_eq!(style.grid.template_areas.as_deref(), Some("\"a a\" \"b c\""));
        assert_eq!(style.table.table_layout, Some("fixed"));
        assert_eq!(style.table.border_collapse, Some("collapse"));
        assert_eq!(style.table.border_spacing.as_deref(), Some("5px 3px"));
        assert_eq!(style.table.caption_side, Some("bottom"));
        assert_eq!(style.table.empty_cells, Some("hide"));
        let style9 = parsed.style(9).expect("style 9");
        assert_eq!(style9.grid.auto_columns.as_deref(), Some("repeat(auto-fill, auto)"));
        assert_eq!(style9.grid.row_end.as_deref(), Some("span row -2"));
        assert_eq!(parsed.style(4), None);

        // Empty input clears; header-only count 0 also parses empty.
        assert_eq!(parse_side_tables_words(&[]).unwrap().len(), 0);
        assert_eq!(parse_side_tables_words(&[SIDE_TABLE_MAGIC, SIDE_TABLE_VERSION, 0]).unwrap().len(), 0);
        // State hash is content-sensitive.
        assert_ne!(parsed.state_hash(), V2SideTables::default().state_hash());
    }

    #[test]
    fn line_auto_and_empty_track_list_render_defaults() {
        let stream = build_stream(&[(
            1,
            vec![
                (SIDE_FIELD_GRID_TEMPLATE_COLUMNS, vec![0]),
                (SIDE_FIELD_GRID_COLUMN_START, vec![SIDE_LINE_AUTO]),
            ],
        )]);
        let parsed = parse_side_tables_words(&stream).unwrap();
        let style = parsed.style(1).unwrap();
        assert_eq!(style.grid.template_columns.as_deref(), Some(""));
        assert_eq!(style.grid.column_start.as_deref(), Some("auto"));
    }

    #[test]
    fn rejects_malformed_streams_fail_closed() {
        assert_eq!(parse_side_tables_words(&[SIDE_TABLE_MAGIC]), Err(SideTableError::TooShort));
        assert_eq!(
            parse_side_tables_words(&[0, SIDE_TABLE_VERSION, 0]),
            Err(SideTableError::BadMagic)
        );
        assert_eq!(
            parse_side_tables_words(&[SIDE_TABLE_MAGIC, 2, 0]),
            Err(SideTableError::UnsupportedVersion(2))
        );
        let trailing = [SIDE_TABLE_MAGIC, SIDE_TABLE_VERSION, 0, 123];
        assert_eq!(parse_side_tables_words(&trailing), Err(SideTableError::TrailingWords));

        let unknown_field = build_stream(&[(1, vec![(99, vec![1])])]);
        assert_eq!(parse_side_tables_words(&unknown_field), Err(SideTableError::UnknownField(99)));

        let duplicate_style = build_stream(&[(1, vec![]), (1, vec![])]);
        assert_eq!(parse_side_tables_words(&duplicate_style), Err(SideTableError::DuplicateStyle(1)));

        let duplicate_field = build_stream(&[(
            1,
            vec![
                (SIDE_FIELD_GRID_AUTO_FLOW, vec![1]),
                (SIDE_FIELD_GRID_AUTO_FLOW, vec![2]),
            ],
        )]);
        assert_eq!(parse_side_tables_words(&duplicate_field), Err(SideTableError::DuplicateField(SIDE_FIELD_GRID_AUTO_FLOW)));

        let bad_display = build_stream(&[(1, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![0])])]);
        assert_eq!(
            parse_side_tables_words(&bad_display),
            Err(SideTableError::InvalidEnum("display", 0))
        );

        let bad_flow = build_stream(&[(1, vec![(SIDE_FIELD_GRID_AUTO_FLOW, vec![4])])]);
        assert_eq!(
            parse_side_tables_words(&bad_flow),
            Err(SideTableError::InvalidPayload("grid_auto_flow"))
        );

        let mut bad_tracks = vec![1u32];
        bad_tracks.push(SIDE_TRACK_KIND_LENGTH);
        bad_tracks.push(SIDE_UNIT_PX);
        bad_tracks.push(f32::NAN.to_bits());
        let bad_track_stream = build_stream(&[(1, vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, bad_tracks)])]);
        assert_eq!(
            parse_side_tables_words(&bad_track_stream),
            Err(SideTableError::InvalidF32("track_length"))
        );

        let bad_unit_tracks = vec![1u32, SIDE_TRACK_KIND_LENGTH, 99, 1.0f32.to_bits()];
        let bad_unit_stream = build_stream(&[(1, vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, bad_unit_tracks)])]);
        assert_eq!(parse_side_tables_words(&bad_unit_stream), Err(SideTableError::InvalidUnit(99)));

        let bad_kind = build_stream(&[(1, vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, vec![1, 77])])]);
        assert_eq!(parse_side_tables_words(&bad_kind), Err(SideTableError::InvalidTrackKind(77)));

        // Trailing words inside a track list / line payload are rejected.
        let trailing_tracks = build_stream(&[(1, vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, vec![0, 123])])]);
        assert_eq!(
            parse_side_tables_words(&trailing_tracks),
            Err(SideTableError::InvalidPayload("track_trailing"))
        );
        let trailing_line = build_stream(&[(1, vec![(SIDE_FIELD_GRID_COLUMN_START, vec![SIDE_LINE_AUTO, 9])])]);
        assert_eq!(
            parse_side_tables_words(&trailing_line),
            Err(SideTableError::InvalidPayload("line_trailing"))
        );

        let bad_spacing = build_stream(&[(1, vec![(SIDE_FIELD_BORDER_SPACING, vec![1, SIDE_UNIT_PX, (-1.0f32).to_bits()])])]);
        assert_eq!(
            parse_side_tables_words(&bad_spacing),
            Err(SideTableError::InvalidF32("border_spacing"))
        );
        let bad_spacing_count = build_stream(&[(1, vec![(SIDE_FIELD_BORDER_SPACING, vec![3])])]);
        assert_eq!(
            parse_side_tables_words(&bad_spacing_count),
            Err(SideTableError::InvalidPayload("border_spacing_count"))
        );
        let bad_color_enum = build_stream(&[(1, vec![(SIDE_FIELD_CAPTION_SIDE, vec![9])])]);
        assert_eq!(
            parse_side_tables_words(&bad_color_enum),
            Err(SideTableError::InvalidEnum("caption_side", 9))
        );

        let mut bad_blob = Vec::new();
        push_blob(&mut bad_blob, "");
        bad_blob[0] = 2;
        let bad_blob_stream = build_stream(&[(1, vec![(SIDE_FIELD_GRID_AREA, bad_blob)])]);
        assert_eq!(
            parse_side_tables_words(&bad_blob_stream),
            Err(SideTableError::InvalidPayload("blob_len"))
        );
        let mut bad_utf8 = vec![2u32, 0xC3, 0x28];
        bad_utf8[0] = 2;
        let bad_utf8_stream = build_stream(&[(1, vec![(SIDE_FIELD_GRID_AREA, bad_utf8)])]);
        assert_eq!(parse_side_tables_words(&bad_utf8_stream), Err(SideTableError::InvalidUtf8));
        let bad_name = build_stream(&[(1, vec![(SIDE_FIELD_GRID_AREA, vec![2, b'a' as u32, b' ' as u32])])]);
        // grid-area is a raw blob, spaces are legal there; a line name with a space is not.
        assert!(parse_side_tables_words(&bad_name).is_ok());
        let bad_line_name = build_stream(&[(
            1,
            vec![(SIDE_FIELD_GRID_COLUMN_START, vec![SIDE_LINE_NAME, 1, 2, b'a' as u32, b' ' as u32])],
        )]);
        assert_eq!(parse_side_tables_words(&bad_line_name), Err(SideTableError::InvalidName));
    }

    #[test]
    fn parses_text_overflow_transform_pct_and_numeric_vertical_align_fields() {
        let stream = build_stream(&[
            (
                2,
                vec![
                    (SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_ELLIPSIS, 0x41200000]),
                    (SIDE_FIELD_TRANSFORM_PCT_FLAGS, vec![1 | 4]),
                    (SIDE_FIELD_VERTICAL_ALIGN, vec![SIDE_UNIT_PX, 10.5f32.to_bits()]),
                ],
            ),
            (
                3,
                vec![
                    (SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_CLIP]),
                    (SIDE_FIELD_VERTICAL_ALIGN, vec![SIDE_UNIT_PERCENT, 250.0f32.to_bits()]),
                ],
            ),
        ]);
        let parsed = parse_side_tables_words(&stream).expect("new side fields parse");
        let style2 = parsed.style(2).expect("style 2");
        assert_eq!(style2.text_overflow, Some("ellipsis"));
        assert_eq!(style2.ellipsis_advance, Some(10.0));
        assert_eq!(style2.transform_pct_flags, 1 | 4);
        assert_eq!(style2.vertical_align.as_deref(), Some("10.5px"));
        let style3 = parsed.style(3).expect("style 3");
        assert_eq!(style3.text_overflow, Some("clip"));
        assert_eq!(style3.ellipsis_advance, None);
        assert_eq!(style3.vertical_align.as_deref(), Some("250%"));
        assert_ne!(parsed.state_hash(), V2SideTables::default().state_hash());

        // Malformed payloads fail closed.
        let bad_overflow_code = build_stream(&[(1, vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![9])])]);
        assert_eq!(
            parse_side_tables_words(&bad_overflow_code),
            Err(SideTableError::InvalidEnum("text_overflow", 9))
        );
        let bad_overflow_len = build_stream(&[(1, vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![2, 1, 2])])]);
        assert_eq!(
            parse_side_tables_words(&bad_overflow_len),
            Err(SideTableError::InvalidPayload("text_overflow"))
        );
        let bad_ellipsis_advance = build_stream(&[(
            1,
            vec![(SIDE_FIELD_TEXT_OVERFLOW, vec![SIDE_TEXT_OVERFLOW_ELLIPSIS, (-1.0f32).to_bits()])],
        )]);
        assert_eq!(
            parse_side_tables_words(&bad_ellipsis_advance),
            Err(SideTableError::InvalidF32("text_overflow_ellipsis_advance"))
        );
        let bad_pct_bits = build_stream(&[(1, vec![(SIDE_FIELD_TRANSFORM_PCT_FLAGS, vec![1 | (1 << 9)])])]);
        assert_eq!(
            parse_side_tables_words(&bad_pct_bits),
            Err(SideTableError::InvalidPayload("transform_pct_flags"))
        );
        let bad_valign_unit = build_stream(&[(1, vec![(SIDE_FIELD_VERTICAL_ALIGN, vec![99, 1.0f32.to_bits()])])]);
        assert_eq!(parse_side_tables_words(&bad_valign_unit), Err(SideTableError::InvalidUnit(99)));
        let bad_valign_value = build_stream(&[(1, vec![(SIDE_FIELD_VERTICAL_ALIGN, vec![SIDE_UNIT_PX, f32::NAN.to_bits()])])]);
        assert_eq!(
            parse_side_tables_words(&bad_valign_value),
            Err(SideTableError::InvalidF32("vertical_align"))
        );
    }

    #[test]
    fn style_hash_and_changed_style_ids_are_per_style_and_deterministic() {
        let stream_a = build_stream(&[
            (1, vec![(SIDE_FIELD_GRID_AUTO_FLOW, vec![0])]),
            (4, vec![(SIDE_FIELD_TABLE_LAYOUT, vec![1])]),
        ]);
        let stream_b = build_stream(&[
            (1, vec![(SIDE_FIELD_GRID_AUTO_FLOW, vec![0])]),
            (4, vec![(SIDE_FIELD_TABLE_LAYOUT, vec![2])]),
            (7, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_NONE])]),
        ]);
        let stream_empty = build_stream(&[]);
        let tables_a = parse_side_tables_words(&stream_a).unwrap();
        let tables_b = parse_side_tables_words(&stream_b).unwrap();
        let tables_empty = parse_side_tables_words(&stream_empty).unwrap();

        assert_eq!(tables_a.style_hash(1), tables_b.style_hash(1));
        assert_ne!(tables_a.style_hash(4), tables_b.style_hash(4));
        assert_ne!(tables_a.style_hash(7), tables_b.style_hash(7));
        assert_eq!(tables_empty.style_hash(1), tables_empty.style_hash(1));
        assert_ne!(tables_a.style_hash(1), tables_a.style_hash(4));
        assert_ne!(tables_empty.style_hash(1), tables_b.style_hash(7));
        assert_ne!(tables_a.state_hash(), tables_b.state_hash());

        assert_eq!(tables_a.changed_style_ids(&tables_b), vec![4, 7]);
        assert_eq!(tables_b.changed_style_ids(&tables_a), vec![4, 7]);
        assert_eq!(tables_a.changed_style_ids(&tables_a), Vec::<u32>::new());
        assert_eq!(tables_a.changed_style_ids(&tables_empty), vec![1, 4]);
        assert_eq!(tables_empty.changed_style_ids(&tables_b), vec![1, 4, 7]);
    }

    // ---- UST1 side-table stream (canonical wire format) ----

    fn ust1_track_len(unit: u32, value: f32) -> Ust1TrackNode {
        Ust1TrackNode {
            kind: 2,
            unit,
            value,
            ..Ust1TrackNode::simple(2)
        }
    }

    fn ust1_track_fr(value: f32) -> Ust1TrackNode {
        Ust1TrackNode {
            value,
            ..Ust1TrackNode::simple(3)
        }
    }

    fn ust1_sample_document() -> Ust1Document {
        use audit_ust1::SideTables as Ust1SideTables;
        let mut minmax = Ust1TrackNode::simple(6);
        minmax.min = Some(Box::new(ust1_track_len(SIDE_UNIT_PX, 50.0)));
        minmax.max = Some(Box::new(ust1_track_fr(1.0)));
        let mut repeat = Ust1TrackNode::simple(8);
        repeat.count_kind = SIDE_REPEAT_INTEGER;
        repeat.count = 2;
        repeat.tracks = vec![minmax];
        let mut line_names = Ust1TrackNode::simple(9);
        line_names.name_ids = vec![1];
        let grid_row = Ust1GridTracksRow {
            axis: 1,
            tracks: vec![
                repeat,
                ust1_track_len(SIDE_UNIT_PERCENT, 10.0),
                line_names,
                Ust1TrackNode::simple(1),
            ],
            auto_flow: 2 | 4,
            column_start: Ust1GridLine {
                kind: SIDE_LINE_INTEGER,
                value: 2,
                name: 0,
            },
            column_end: Ust1GridLine {
                kind: SIDE_LINE_SPAN,
                value: 2,
                name: 0,
            },
            row_start: Ust1GridLine {
                kind: SIDE_LINE_NAME,
                value: 1,
                name: 1,
            },
            row_end: Ust1GridLine {
                kind: SIDE_LINE_SPAN_NAME,
                value: 2,
                name: 1,
            },
            grid_flags: 1,
            auto_columns: vec![Ust1TrackNode::simple(1)],
            ..Ust1GridTracksRow::default()
        };
        let table_row = Ust1TableStylesRow {
            table_layout: 2,
            border_collapse: 2,
            border_spacing_x: Ust1Length::new(SIDE_UNIT_PX, 5.0, 0.0),
            border_spacing_y: Ust1Length::new(SIDE_UNIT_PX, 3.0, 0.0),
            border_spacing_count: 2,
            caption_side: 2,
            empty_cells: 2,
        };
        let transform_row = Ust1TransformRow {
            matrix: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            translate_percent_x: 10.0,
            ..Ust1TransformRow::default()
        };
        Ust1Document {
            style_count: 0,
            strings: vec!["main".to_string()],
            tables: Ust1SideTables {
                grid_tracks: vec![grid_row],
                table_styles: vec![table_row],
                transforms: vec![transform_row],
                ..Ust1SideTables::default()
            },
        }
    }

    fn ust1_words_from_doc(doc: &Ust1Document, canonical: bool) -> Vec<u32> {
        let bytes = if canonical {
            audit_ust1::encode_canonical(doc).expect("canonical encode")
        } else {
            audit_ust1::encode(doc).expect("encode")
        };
        assert_eq!(bytes.len() % 4, 0);
        bytes
            .chunks_exact(4)
            .map(|chunk| u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
            .collect()
    }

    fn style_words_with_refs(transform: u32, grid: u32, table: u32) -> Vec<u32> {
        let mut words = vec![0u32; TYPED_STYLE_STRIDE_WORDS];
        words[REF_WORD_TRANSFORMS] = transform;
        words[REF_WORD_GRID_TRACKS] = grid;
        words[REF_WORD_TABLE_STYLES] = table;
        words
    }

    #[test]
    fn ust1_stream_resolves_grid_table_and_transform_side_fields_by_ref_words() {
        let doc = ust1_sample_document();
        for canonical in [false, true] {
            let words = ust1_words_from_doc(&doc, canonical);
            assert_eq!(words[0], SIDE_TABLE_UST1_MAGIC);
            let tables = parse_side_tables_words(&words).expect("UST1 stream decodes");
            assert!(tables.is_ust1());
            assert_eq!(tables.len(), 3);
            assert!(tables.validate_ust1_refs(&style_words_with_refs(1, 1, 1)).is_ok());

            let style = tables
                .side_style_for_words(0, &style_words_with_refs(1, 1, 1))
                .expect("side style resolves through ref words");
            assert_eq!(
                style.grid.template_columns.as_deref(),
                Some("repeat(2, minmax(50px, 1fr)) 10% [main] auto")
            );
            assert_eq!(style.grid.auto_columns.as_deref(), Some("auto"));
            assert_eq!(style.grid.auto_flow.as_deref(), Some("column dense"));
            assert_eq!(style.grid.column_start.as_deref(), Some("2"));
            assert_eq!(style.grid.column_end.as_deref(), Some("span 2"));
            assert_eq!(style.grid.row_start.as_deref(), Some("main"));
            assert_eq!(style.grid.row_end.as_deref(), Some("span main 2"));
            assert_eq!(style.table.table_layout, Some("fixed"));
            assert_eq!(style.table.border_collapse, Some("collapse"));
            assert_eq!(style.table.border_spacing.as_deref(), Some("5px 3px"));
            assert_eq!(style.table.caption_side, Some("bottom"));
            assert_eq!(style.table.empty_cells, Some("hide"));
            assert_eq!(style.transform_pct_flags, TRANSFORM_PCT_TRANSLATE_X);
            assert_eq!(
                tables.transform_pct_flags_for_words(0, &style_words_with_refs(1, 1, 1)),
                TRANSFORM_PCT_TRANSLATE_X
            );
            // rev1-only fields stay unset on the UST1 side style (rev1 words carry them).
            assert_eq!(style.display_override, None);
            assert_eq!(style.text_overflow, None);
            assert_eq!(style.ellipsis_advance, None);
            assert_eq!(style.vertical_align, None);
            // No ref words: no side overrides.
            let empty = tables
                .side_style_for_words(0, &style_words_with_refs(0, 0, 0))
                .expect("empty refs resolve to default side style");
            assert_eq!(empty, V2SideStyle::default());
            assert_eq!(tables.transform_pct_flags_for_words(0, &style_words_with_refs(0, 0, 0)), 0);
            assert_ne!(tables.state_hash(), V2SideTables::default().state_hash());
        }
        // Canonical and insertion-order streams decode to equal content.
        let canonical = parse_side_tables_words(&ust1_words_from_doc(&doc, true)).unwrap();
        let ordered = parse_side_tables_words(&ust1_words_from_doc(&doc, false)).unwrap();
        assert_eq!(canonical, ordered);
        // UST1 changes invalidate all cached override styles.
        assert!(ordered.invalidates_all_styles(&V2SideTables::default()));
        assert!(!ordered.invalidates_all_styles(&ordered));
        assert_eq!(ordered.changed_style_ids(&V2SideTables::default()), Vec::<u32>::new());
        // Empty input still clears.
        assert_eq!(parse_side_tables_words(&[]).unwrap(), V2SideTables::default());
    }

    #[test]
    fn ust1_stream_rejects_unknown_versions_truncation_refs_and_stride_fail_closed() {
        let doc = ust1_sample_document();
        let words = ust1_words_from_doc(&doc, false);

        // Unknown/newer version and schema revisions.
        let mut newer_version = words.clone();
        newer_version[1] = 2;
        assert_eq!(
            parse_side_tables_words(&newer_version),
            Err(SideTableError::Ust1UnsupportedVersion)
        );
        let mut newer_schema = words.clone();
        newer_schema[2] = 9;
        assert_eq!(
            parse_side_tables_words(&newer_schema),
            Err(SideTableError::Ust1UnsupportedVersion)
        );
        let mut newer_style_schema = words.clone();
        newer_style_schema[3] = 9;
        assert_eq!(
            parse_side_tables_words(&newer_style_schema),
            Err(SideTableError::Ust1UnsupportedVersion)
        );

        // Truncation: short header, word-aligned prefix, word count mismatch.
        assert_eq!(
            parse_side_tables_words(&words[..4]),
            Err(SideTableError::Ust1Truncated)
        );
        assert_eq!(
            parse_side_tables_words(&words[..words.len() - 1]),
            Err(SideTableError::Ust1Truncated)
        );
        assert_eq!(
            parse_side_tables_words(&words[..90]),
            Err(SideTableError::Ust1Truncated)
        );

        // Corrupted checksum / body fails closed as invalid.
        let mut bad_checksum = words.clone();
        bad_checksum[14] ^= 1;
        assert_eq!(
            parse_side_tables_words(&bad_checksum),
            Err(SideTableError::Ust1Invalid)
        );
        let mut bad_magic_tail = words.clone();
        bad_magic_tail[0] = 0xdead_beef;
        assert_eq!(parse_side_tables_words(&bad_magic_tail), Err(SideTableError::BadMagic));

        // Out-of-range refs: style records point past the UST1 table row counts.
        let tables = parse_side_tables_words(&words).unwrap();
        assert_eq!(
            tables.validate_ust1_refs(&style_words_with_refs(2, 1, 1)),
            Err(SideTableError::RefOutOfRange(REF_WORD_TRANSFORMS as u32))
        );
        assert_eq!(
            tables.validate_ust1_refs(&style_words_with_refs(1, 2, 1)),
            Err(SideTableError::RefOutOfRange(REF_WORD_GRID_TRACKS as u32))
        );
        assert_eq!(
            tables.validate_ust1_refs(&style_words_with_refs(1, 1, 2)),
            Err(SideTableError::RefOutOfRange(REF_WORD_TABLE_STYLES as u32))
        );
        // Layout stride mismatch: flat style words not a multiple of 128.
        let mut odd = style_words_with_refs(1, 1, 1);
        odd.pop();
        assert_eq!(
            tables.validate_ust1_refs(&odd),
            Err(SideTableError::LayoutStrideMismatch)
        );
        // AIRS side tables are keyed by style_id and impose no ref validation.
        assert!(V2SideTables::default().validate_ust1_refs(&odd).is_ok());
    }

    #[test]
    fn ust1_length_units_linear_resolve_and_ch_rem_fail_closed_per_field() {
        use audit_ust1::SideTables as Ust1SideTables;
        fn track_len(unit: u32, value: f32, px_term: f32) -> Ust1TrackNode {
            Ust1TrackNode {
                kind: 2,
                unit,
                value,
                px_term,
                ..Ust1TrackNode::simple(2)
            }
        }
        let linear_pos = track_len(SIDE_UNIT_LINEAR, 50.0, 10.0);
        let linear_neg = track_len(SIDE_UNIT_LINEAR, 25.0, -5.0);
        let linear_px = track_len(SIDE_UNIT_LINEAR, 0.0, 10.0);
        let linear_pct = track_len(SIDE_UNIT_LINEAR, 50.0, 0.0);
        let ch = track_len(SIDE_UNIT_CH, 10.0, 0.0);
        let grid_tracks = vec![
            Ust1GridTracksRow {
                axis: 1,
                tracks: vec![linear_pos],
                ..Ust1GridTracksRow::default()
            },
            Ust1GridTracksRow {
                axis: 1,
                tracks: vec![linear_neg],
                ..Ust1GridTracksRow::default()
            },
            Ust1GridTracksRow {
                axis: 1,
                tracks: vec![linear_px],
                ..Ust1GridTracksRow::default()
            },
            Ust1GridTracksRow {
                axis: 1,
                tracks: vec![linear_pct],
                ..Ust1GridTracksRow::default()
            },
            Ust1GridTracksRow {
                // columns use ch (unsupported for the grid parser), rows stay px:
                // only the template_columns field is dropped.
                axis: 3,
                tracks: vec![ch.clone()],
                column_tracks: vec![ch.clone()],
                row_tracks: vec![ust1_track_len(SIDE_UNIT_PX, 20.0)],
                ..Ust1GridTracksRow::default()
            },
            Ust1GridTracksRow {
                axis: 1,
                tracks: vec![ch.clone(), ust1_track_len(SIDE_UNIT_PX, 40.0)],
                auto_flow: 2,
                grid_flags: 1,
                ..Ust1GridTracksRow::default()
            },
        ];
        let table_styles = vec![
            Ust1TableStylesRow {
                table_layout: 2,
                border_collapse: 2,
                border_spacing_x: Ust1Length::new(SIDE_UNIT_CH, 2.0, 0.0),
                border_spacing_y: Ust1Length::new(SIDE_UNIT_CH, 3.0, 0.0),
                border_spacing_count: 2,
                caption_side: 2,
                empty_cells: 1,
            },
            Ust1TableStylesRow {
                table_layout: 1,
                border_collapse: 1,
                border_spacing_x: Ust1Length::new(SIDE_UNIT_EM, 2.0, 0.0),
                border_spacing_y: Ust1Length::new(0, 0.0, 0.0),
                border_spacing_count: 1,
                caption_side: 1,
                empty_cells: 2,
            },
            Ust1TableStylesRow {
                table_layout: 2,
                border_collapse: 1,
                border_spacing_x: Ust1Length::new(SIDE_UNIT_REM, 1.0, 0.0),
                border_spacing_y: Ust1Length::new(0, 0.0, 0.0),
                border_spacing_count: 1,
                caption_side: 1,
                empty_cells: 1,
            },
        ];
        let doc = Ust1Document {
            style_count: 0,
            strings: vec![],
            tables: Ust1SideTables {
                grid_tracks,
                table_styles,
                ..Ust1SideTables::default()
            },
        };
        let tables = parse_side_tables_words(&ust1_words_from_doc(&doc, false)).expect("UST1 decodes");

        let grid_of = |grid_ref: u32| tables
            .side_style_for_words(0, &style_words_with_refs(0, grid_ref, 0))
            .expect("ust1 resolves")
            .grid;
        assert_eq!(grid_of(1).template_columns.as_deref(), Some("calc(50% + 10px)"));
        assert_eq!(grid_of(2).template_columns.as_deref(), Some("calc(25% - 5px)"));
        assert_eq!(grid_of(3).template_columns.as_deref(), Some("10px"));
        assert_eq!(grid_of(4).template_columns.as_deref(), Some("50%"));
        let mixed = grid_of(5);
        assert_eq!(mixed.template_columns, None, "ch column track fails closed for template_columns only");
        assert_eq!(mixed.template_rows.as_deref(), Some("20px"), "row tracks still render");
        let ch_list = grid_of(6);
        assert_eq!(ch_list.template_columns, None, "a ch track drops the whole track list field");
        assert_eq!(ch_list.auto_flow.as_deref(), Some("column"), "other grid fields still apply");

        let table_of = |table_ref: u32| tables
            .side_style_for_words(0, &style_words_with_refs(0, 0, table_ref))
            .expect("ust1 resolves")
            .table;
        let ch_table = table_of(1);
        assert_eq!(ch_table.table_layout, Some("fixed"));
        assert_eq!(ch_table.border_collapse, Some("collapse"));
        assert_eq!(ch_table.caption_side, Some("bottom"));
        assert_eq!(ch_table.empty_cells, Some("show"));
        assert_eq!(ch_table.border_spacing, None, "ch border-spacing fails closed per field");
        assert_eq!(table_of(2).border_spacing.as_deref(), Some("2em"));
        let rem_table = table_of(3);
        assert_eq!(rem_table.border_spacing, None, "rem border-spacing fails closed per field");
        assert_eq!(rem_table.table_layout, Some("fixed"), "other table fields survive unsupported unit");

        // Grid and table rows on the same style: an unsupported ch track / spacing
        // must not drop the other side family.
        let both = tables
            .side_style_for_words(0, &style_words_with_refs(0, 5, 1))
            .expect("ust1 resolves");
        assert_eq!(both.grid.template_rows.as_deref(), Some("20px"));
        assert_eq!(both.table.table_layout, Some("fixed"));
        assert_eq!(both.table.border_spacing, None);
    }
}

#[cfg(all(test, not(feature = "abi-v2")))]
mod abi_v2_feature_off_tests {
    use super::*;

    #[test]
    fn abi_v2_side_table_fields_stay_unknown_when_feature_off() {
        for field_id in [21u32, 22u32] {
            let words = vec![
                SIDE_TABLE_MAGIC,
                SIDE_TABLE_VERSION,
                1,
                1,
                1,
                field_id,
                1,
                0,
            ];
            assert_eq!(
                parse_side_tables_words(&words).unwrap_err(),
                SideTableError::UnknownField(field_id),
                "field {field_id} must stay unknown when abi-v2 is off"
            );
        }
    }
}

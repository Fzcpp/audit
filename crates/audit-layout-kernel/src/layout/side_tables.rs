// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! ABI v2 layout side tables (`air_layout_set_side_tables`).
//!
//! The typed 128-word `StyleRecord v2` deliberately carries only hot scalar layout fields.
//! Grid templates/placement, table formatting properties, raw UA table display values,
//! `text-overflow` (with an optional measured ellipsis advance), transform percentage flags
//! and numeric `vertical-align` are supplied through this separate, purely numeric u32 word
//! stream keyed by `style_id`:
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

use super::rich_output::TRANSFORM_PCT_MASK;

/// Stream magic (`"AIRS"` when written as big-endian bytes).
pub(crate) const SIDE_TABLE_MAGIC: u32 = 0x4149_5253;
pub(crate) const SIDE_TABLE_VERSION: u32 = 1;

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

#[derive(Clone, Default, Debug, PartialEq)]
pub(crate) struct V2SideTables {
    styles: BTreeMap<u32, V2SideStyle>,
}

impl V2SideTables {
    pub(crate) fn style(&self, style_id: u32) -> Option<&V2SideStyle> {
        self.styles.get(&style_id)
    }

    pub(crate) fn len(&self) -> usize {
        self.styles.len()
    }

    /// Deterministic content hash used by `V2AbiSession::state_hash`.
    pub(crate) fn state_hash(&self) -> u64 {
        let mut hash = SIDE_HASH_OFFSET;
        side_hash_u32(&mut hash, self.styles.len() as u32);
        for (&style_id, style) in &self.styles {
            side_hash_u32(&mut hash, style_id);
            side_hash_style(&mut hash, style);
        }
        hash
    }

    /// 单 style_id 的确定性侧表内容哈希（缺失与存在空记录哈希不同）。
    /// 供 `V2StyleTableCache` 做逐 style 侧表失效判定：侧表整体变化后，只有内容哈希
    /// 改变的 style_id 需要重新解码。
    pub(crate) fn style_hash(&self, style_id: u32) -> u64 {
        let mut hash = SIDE_HASH_OFFSET;
        side_hash_u32(&mut hash, style_id);
        match self.styles.get(&style_id) {
            None => side_hash_u32(&mut hash, 0),
            Some(style) => {
                side_hash_u32(&mut hash, 1);
                side_hash_style(&mut hash, style);
            }
        }
        hash
    }

    /// 两个侧表之间内容不同的 style_id（含新增/删除），升序确定性返回。
    pub(crate) fn changed_style_ids(&self, other: &V2SideTables) -> Vec<u32> {
        let mut changed: Vec<u32> = Vec::new();
        for (&style_id, style) in &self.styles {
            if other.styles.get(&style_id) != Some(style) {
                changed.push(style_id);
            }
        }
        for &style_id in other.styles.keys() {
            if !self.styles.contains_key(&style_id) {
                changed.push(style_id);
            }
        }
        changed.sort_unstable();
        changed
    }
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
pub(crate) fn parse_side_tables_words(words: &[u32]) -> Result<V2SideTables, SideTableError> {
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
    Ok(V2SideTables { styles })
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

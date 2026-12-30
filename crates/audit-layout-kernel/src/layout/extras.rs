// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! M462 HOOKS-1 phase A: `hooks-v1`（默认关闭）加法切片 —— 类型化 layout extras 表。
//!
//! JS 布局适配器此前在 `rust-layout.mjs` 里逐节点调用 resolver hooks（`getMarginAuto` /
//! `getTableSpan` / `getTextStyle` / `getMathLengthDecomps` / `getPseudoContent`）并把结果
//! 折进 StyleRecord v2 字 / 节点列。本模块把同一批 hook 输出定义为一张**按 style 行**
//! 索引的类型化表（`air_layout_set_layout_extras`），内核严格解码为内部 side record，
//! 由布局驱动合并进样式/节点输入；JS hooks 保留为特性检测失败的兜底路径。
//!
//! # 输入 word 流（`air_layout_set_layout_extras(handle, ptr, row_count)`）
//!
//! 全部为 little-endian u32 word，位于共享 `audit-arena` Layout 槽窗口内：
//!
//! ```text
//! header（6 word）
//!   word 0: magic   = LAYOUT_EXTRAS_MAGIC（0x5254_5845，"EXTR" little-endian）
//!   word 1: version = LAYOUT_EXTRAS_VERSION（1）
//!   word 2: row_count（必须等于调用参数 `row_count`）
//!   word 3: math_row_count
//!   word 4: string_count
//!   word 5: reserved（必须 0）
//! rows（row_count × 16 word，步长 LAYOUT_EXTRAS_STRIDE_WORDS = 16）
//!   word 0: flags（LAYOUT_EXTRAS_FLAG_*；bits 5..31 必须 0）
//!   word 1: margin-auto 位（LAYOUT_EXTRAS_MARGIN_*；bits 4..31 必须 0）
//!   word 2: table span col（0 = 未设置；1..=1000）
//!   word 3: table span row（0 = 未设置；1..=65535）
//!   word 4: text style 码（bits 0..7 fontStyle，8..15 wordBreak，16..23 overflowWrap，
//!           bits 24..31 保留必须 0）
//!   word 5: lineHeightPx f32 bits（0 = 未设置；否则有限且 >= 0）
//!   word 6: math 范围起点（下标进入 math 行表）
//!   word 7: math 范围行数（0..=6；start + count <= math_row_count）
//!   word 8: 伪元素 ::before content 字符串引用（1-based；0 = 无）
//!   word 9: 伪元素 ::after content 字符串引用（1-based；0 = 无）
//!   word 10..15: 保留（必须 0）
//! math rows（math_row_count × 12 word，步长 LAYOUT_EXTRAS_MATH_STRIDE_WORDS = 12）
//!   word 0: 属性码（LAYOUT_EXTRAS_MATH_PROP_*）
//!   word 1: 类型码（LAYOUT_EXTRAS_MATH_TYPE_*）
//!   word 2: px f32 bits（NaN bits = 未设置）
//!   word 3: pct f32 bits（NaN bits = 未设置）
//!   word 4: branch 数（0..=3）
//!   word 5..10: branch 3 × [px f32 bits, pct f32 bits]（未用槽位必须 0）
//!   word 11: reserved（必须 0）
//! string pool（string_count 项）
//!   每项：[byte_len u32, byte u32 ...]（每 word 低 8 位一个 UTF-8 字节，高位必须 0）
//! ```
//!
//! `row_count == 0` 清空表。任何畸形流一律原子拒绝（保留旧表），错误映射为
//! `V2AbiError::InvalidRecord { what: "layout_extras", value: code }`（状态 36）。
//!
//! # 内部 side record 合并
//!
//! [`decode_layout_extras_words`] 产出按 style 行索引的 [`LayoutExtrasTable`]。布局驱动把
//! 解码后的记录并入 JS hooks 原先注入的同一批内部 side record：
//!
//! - margin-auto 位 → `CompiledStyle` 的 margin-* 字段（`auto` 关键字），驱动
//!   `LF_MARGIN_*_AUTO` 标志与 auto margin 分配；
//! - text style 码 + `lineHeightPx` → `CompiledStyle` 的 `fontStyle` / `lineHeight` 字段
//!   （`wordBreak` / `overflowWrap` 以 raw extra 键写入，供后续消费方读取）；
//! - math 分解行 → `width` / `height` / `min-*` / `max-*` / `left` / `right` / `top` /
//!   `bottom` 的 `min()/max()/clamp()/calc()` 原始表达式，由内核按包含块求值；
//! - table span col/row → 驱动 source buffer 的节点 `col_span` / `row_span` 列；
//! - 伪元素 content 引用 → 保存在行 side record，经
//!   [`LayoutExtrasTable::pseudo_content`] 读取（伪盒文本本身仍走
//!   `air_layout_set_pseudo_specs` 的 text run）。
#![allow(dead_code)]

use std::fmt::Write as _;

use super::Field;

/// 表流 magic（"EXTR" little-endian 字节）。
pub const LAYOUT_EXTRAS_MAGIC: u32 = 0x5254_5845;
/// 表流版本。
pub const LAYOUT_EXTRAS_VERSION: u32 = 1;
/// header word 数。
pub const LAYOUT_EXTRAS_HEADER_WORDS: usize = 6;
/// 每行 word 数（`air_layout_layout_extras_stride_u32` 返回值）。
pub const LAYOUT_EXTRAS_STRIDE_WORDS: usize = 16;
/// 每行 word 数（u32 常量面）。
pub const LAYOUT_EXTRAS_STRIDE_U32: u32 = LAYOUT_EXTRAS_STRIDE_WORDS as u32;
/// 每行字节数（64 B）。
pub const LAYOUT_EXTRAS_STRIDE_BYTES: usize = LAYOUT_EXTRAS_STRIDE_WORDS * 4;
/// math 行每行 word 数。
pub const LAYOUT_EXTRAS_MATH_STRIDE_WORDS: usize = 12;
/// math 行每行 word 数（u32 常量面）。
pub const LAYOUT_EXTRAS_MATH_STRIDE_U32: u32 = LAYOUT_EXTRAS_MATH_STRIDE_WORDS as u32;
/// math 行每行字节数（48 B）。
pub const LAYOUT_EXTRAS_MATH_STRIDE_BYTES: usize = LAYOUT_EXTRAS_MATH_STRIDE_WORDS * 4;

/// header 内字段字节偏移。
pub const LAYOUT_EXTRAS_HEADER_OFF_MAGIC: usize = 0;
pub const LAYOUT_EXTRAS_HEADER_OFF_VERSION: usize = 4;
pub const LAYOUT_EXTRAS_HEADER_OFF_ROW_COUNT: usize = 8;
pub const LAYOUT_EXTRAS_HEADER_OFF_MATH_COUNT: usize = 12;
pub const LAYOUT_EXTRAS_HEADER_OFF_STRING_COUNT: usize = 16;
pub const LAYOUT_EXTRAS_HEADER_OFF_RESERVED: usize = 20;

/// 行内字段字节偏移。
pub const LAYOUT_EXTRAS_OFF_FLAGS: usize = 0;
pub const LAYOUT_EXTRAS_OFF_MARGIN_AUTO: usize = 4;
pub const LAYOUT_EXTRAS_OFF_TABLE_SPAN_COL: usize = 8;
pub const LAYOUT_EXTRAS_OFF_TABLE_SPAN_ROW: usize = 12;
pub const LAYOUT_EXTRAS_OFF_TEXT_STYLE: usize = 16;
pub const LAYOUT_EXTRAS_OFF_LINE_HEIGHT_PX: usize = 20;
pub const LAYOUT_EXTRAS_OFF_MATH_START: usize = 24;
pub const LAYOUT_EXTRAS_OFF_MATH_COUNT: usize = 28;
pub const LAYOUT_EXTRAS_OFF_PSEUDO_BEFORE: usize = 32;
pub const LAYOUT_EXTRAS_OFF_PSEUDO_AFTER: usize = 36;
/// 行保留区起点（word 10..15）。
pub const LAYOUT_EXTRAS_OFF_RESERVED: usize = 40;

/// math 行内字段字节偏移。
pub const LAYOUT_EXTRAS_MATH_OFF_PROP: usize = 0;
pub const LAYOUT_EXTRAS_MATH_OFF_TYPE: usize = 4;
pub const LAYOUT_EXTRAS_MATH_OFF_PX: usize = 8;
pub const LAYOUT_EXTRAS_MATH_OFF_PCT: usize = 12;
pub const LAYOUT_EXTRAS_MATH_OFF_BRANCH_COUNT: usize = 16;
pub const LAYOUT_EXTRAS_MATH_OFF_BRANCHES: usize = 20;
/// math 行保留 word 偏移（word 11）。
pub const LAYOUT_EXTRAS_MATH_OFF_RESERVED: usize = 44;

/// 行 flags 位。
pub const LAYOUT_EXTRAS_FLAG_MARGIN_AUTO: u32 = 1 << 0;
pub const LAYOUT_EXTRAS_FLAG_TABLE_SPAN: u32 = 1 << 1;
pub const LAYOUT_EXTRAS_FLAG_TEXT_STYLE: u32 = 1 << 2;
pub const LAYOUT_EXTRAS_FLAG_MATH: u32 = 1 << 3;
pub const LAYOUT_EXTRAS_FLAG_PSEUDO_CONTENT: u32 = 1 << 4;
/// 全部已知 flags 位。
pub const LAYOUT_EXTRAS_FLAG_KNOWN: u32 = LAYOUT_EXTRAS_FLAG_MARGIN_AUTO
    | LAYOUT_EXTRAS_FLAG_TABLE_SPAN
    | LAYOUT_EXTRAS_FLAG_TEXT_STYLE
    | LAYOUT_EXTRAS_FLAG_MATH
    | LAYOUT_EXTRAS_FLAG_PSEUDO_CONTENT;

/// margin-auto 位。
pub const LAYOUT_EXTRAS_MARGIN_TOP_AUTO: u32 = 1 << 0;
pub const LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO: u32 = 1 << 1;
pub const LAYOUT_EXTRAS_MARGIN_BOTTOM_AUTO: u32 = 1 << 2;
pub const LAYOUT_EXTRAS_MARGIN_LEFT_AUTO: u32 = 1 << 3;
/// 全部已知 margin-auto 位。
pub const LAYOUT_EXTRAS_MARGIN_KNOWN: u32 = LAYOUT_EXTRAS_MARGIN_TOP_AUTO
    | LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO
    | LAYOUT_EXTRAS_MARGIN_BOTTOM_AUTO
    | LAYOUT_EXTRAS_MARGIN_LEFT_AUTO;

/// text style 码：fontStyle（word 4 bits 0..7）。
pub const LAYOUT_EXTRAS_FONT_STYLE_UNSET: u32 = 0;
pub const LAYOUT_EXTRAS_FONT_STYLE_NORMAL: u32 = 1;
pub const LAYOUT_EXTRAS_FONT_STYLE_ITALIC: u32 = 2;
pub const LAYOUT_EXTRAS_FONT_STYLE_OBLIQUE: u32 = 3;
pub const LAYOUT_EXTRAS_FONT_STYLE_MAX: u32 = LAYOUT_EXTRAS_FONT_STYLE_OBLIQUE;

/// text style 码：wordBreak（word 4 bits 8..15）。
pub const LAYOUT_EXTRAS_WORD_BREAK_UNSET: u32 = 0;
pub const LAYOUT_EXTRAS_WORD_BREAK_NORMAL: u32 = 1;
pub const LAYOUT_EXTRAS_WORD_BREAK_BREAK_ALL: u32 = 2;
pub const LAYOUT_EXTRAS_WORD_BREAK_KEEP_ALL: u32 = 3;
pub const LAYOUT_EXTRAS_WORD_BREAK_BREAK_WORD: u32 = 4;
pub const LAYOUT_EXTRAS_WORD_BREAK_MAX: u32 = LAYOUT_EXTRAS_WORD_BREAK_BREAK_WORD;

/// text style 码：overflowWrap（word 4 bits 16..23）。
pub const LAYOUT_EXTRAS_OVERFLOW_WRAP_UNSET: u32 = 0;
pub const LAYOUT_EXTRAS_OVERFLOW_WRAP_NORMAL: u32 = 1;
pub const LAYOUT_EXTRAS_OVERFLOW_WRAP_BREAK_WORD: u32 = 2;
pub const LAYOUT_EXTRAS_OVERFLOW_WRAP_ANYWHERE: u32 = 3;
pub const LAYOUT_EXTRAS_OVERFLOW_WRAP_MAX: u32 = LAYOUT_EXTRAS_OVERFLOW_WRAP_ANYWHERE;

/// math 属性码（word 0）。
pub const LAYOUT_EXTRAS_MATH_PROP_WIDTH: u32 = 1;
pub const LAYOUT_EXTRAS_MATH_PROP_HEIGHT: u32 = 2;
pub const LAYOUT_EXTRAS_MATH_PROP_MIN_WIDTH: u32 = 3;
pub const LAYOUT_EXTRAS_MATH_PROP_MAX_WIDTH: u32 = 4;
pub const LAYOUT_EXTRAS_MATH_PROP_MIN_HEIGHT: u32 = 5;
pub const LAYOUT_EXTRAS_MATH_PROP_MAX_HEIGHT: u32 = 6;
pub const LAYOUT_EXTRAS_MATH_PROP_LEFT: u32 = 7;
pub const LAYOUT_EXTRAS_MATH_PROP_RIGHT: u32 = 8;
pub const LAYOUT_EXTRAS_MATH_PROP_TOP: u32 = 9;
pub const LAYOUT_EXTRAS_MATH_PROP_BOTTOM: u32 = 10;
pub const LAYOUT_EXTRAS_MATH_PROP_MAX: u32 = LAYOUT_EXTRAS_MATH_PROP_BOTTOM;

/// math 类型码（word 1）。
pub const LAYOUT_EXTRAS_MATH_TYPE_MIN: u32 = 1;
pub const LAYOUT_EXTRAS_MATH_TYPE_MAX: u32 = 2;
pub const LAYOUT_EXTRAS_MATH_TYPE_CLAMP: u32 = 3;
pub const LAYOUT_EXTRAS_MATH_TYPE_CALC: u32 = 4;
/// 最大合法 math 类型码。
pub const LAYOUT_EXTRAS_MATH_TYPE_LIMIT: u32 = LAYOUT_EXTRAS_MATH_TYPE_CALC;

/// 行上限（与 `V2_ABI_MAX_NODES` 同量级；超过报 `CapacityExceeded`）。
pub const LAYOUT_EXTRAS_MAX_ROWS: usize = 1 << 20;
/// math 行上限。
pub const LAYOUT_EXTRAS_MAX_MATH_ROWS: usize = 1 << 22;
/// 字符串池条目上限。
pub const LAYOUT_EXTRAS_MAX_STRINGS: usize = 1 << 16;
/// 单个字符串字节上限。
pub const LAYOUT_EXTRAS_MAX_STRING_BYTES: usize = 65_536;
/// 每行 math 引用上限。
pub const LAYOUT_EXTRAS_MAX_MATH_PER_ROW: u32 = 6;
/// table span col 上限（与 `input::bounded_table_span` / `spanFromNumber(…, 1000)` 同值）。
pub const LAYOUT_EXTRAS_TABLE_SPAN_COL_MAX: u32 = 1000;
/// table span row 上限（与 `spanFromNumber(…, 65535)` 同值）。
pub const LAYOUT_EXTRAS_TABLE_SPAN_ROW_MAX: u32 = 65_535;

/// `f32` 未设置哨兵 bits（NaN 规范 quiet NaN）。
pub const LAYOUT_EXTRAS_F32_UNSET: u32 = 0x7fc0_0000;

/// 解码错误（稳定 `code()` 记录在 `V2AbiError::InvalidRecord { what: "layout_extras", value }`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LayoutExtrasError {
    pub what: &'static str,
    pub value: u32,
}

impl LayoutExtrasError {
    /// 稳定小错误码。
    pub fn code(&self) -> u32 {
        match self.what {
            "layout_extras.truncated" => 1,
            "layout_extras.magic" => 2,
            "layout_extras.version" => 3,
            "layout_extras.row_count" => 4,
            "layout_extras.header_reserved" => 5,
            "layout_extras.limit" => 6,
            "layout_extras.row_flags" => 7,
            "layout_extras.margin_auto" => 8,
            "layout_extras.table_span_col" => 9,
            "layout_extras.table_span_row" => 10,
            "layout_extras.text_style_code" => 11,
            "layout_extras.line_height" => 12,
            "layout_extras.math_range" => 13,
            "layout_extras.pseudo_ref" => 14,
            "layout_extras.row_reserved" => 15,
            "layout_extras.math_prop" => 16,
            "layout_extras.math_type" => 17,
            "layout_extras.math_f32" => 18,
            "layout_extras.math_branch_count" => 19,
            "layout_extras.math_branch" => 20,
            "layout_extras.math_reserved" => 21,
            "layout_extras.string_byte" => 22,
            "layout_extras.string_utf8" => 23,
            "layout_extras.trailing_words" => 24,
            _ => 0,
        }
    }
}

fn err(what: &'static str, value: u32) -> LayoutExtrasError {
    LayoutExtrasError { what, value }
}

/// 解码后的 math 分解 branch（`value = base * pct / 100 + px`）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LayoutExtrasBranch {
    pub px: f32,
    pub pct: f32,
}

/// 解码后的单条 math 分解行。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LayoutExtrasMathRow {
    pub prop: u32,
    pub kind: u32,
    pub px: Option<f32>,
    pub pct: Option<f32>,
    pub branch_count: u8,
    pub branches: [LayoutExtrasBranch; 3],
}

impl LayoutExtrasMathRow {
    /// 有效 branch 切片（`0..branch_count`）。
    pub fn branch_slice(&self) -> &[LayoutExtrasBranch] {
        &self.branches[..self.branch_count as usize]
    }
}

/// 解码后的单行 extras（按 style 行索引）。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LayoutExtrasRow {
    pub flags: u32,
    pub margin_auto: u32,
    pub table_span_col: u32,
    pub table_span_row: u32,
    pub font_style: u32,
    pub word_break: u32,
    pub overflow_wrap: u32,
    pub line_height_px: Option<f32>,
    pub math_start: u32,
    pub math_count: u32,
    pub pseudo_before_ref: u32,
    pub pseudo_after_ref: u32,
}

impl LayoutExtrasRow {
    pub fn has_flag(&self, flag: u32) -> bool {
        self.flags & flag != 0
    }
}

/// 解码后的类型化 extras 表：行（按 style 行索引）+ math 扁平表 + 字符串池。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LayoutExtrasTable {
    rows: Vec<LayoutExtrasRow>,
    math: Vec<LayoutExtrasMathRow>,
    strings: Vec<String>,
    state_hash: u64,
}

/// 单行样式编译视图（[`LayoutExtrasTable::style_for_row`]）。
#[derive(Clone, Copy, Debug)]
pub struct LayoutExtrasStyle<'a> {
    pub margin_auto: u32,
    pub font_style: Option<&'static str>,
    pub word_break: Option<&'static str>,
    pub overflow_wrap: Option<&'static str>,
    pub line_height_px: Option<f32>,
    pub math: &'a [LayoutExtrasMathRow],
}

impl LayoutExtrasTable {
    /// 行数。
    pub fn row_count(&self) -> usize {
        self.rows.len()
    }

    /// math 行数。
    pub fn math_row_count(&self) -> usize {
        self.math.len()
    }

    /// 字符串池条目数。
    pub fn string_count(&self) -> usize {
        self.strings.len()
    }

    /// 是否为空表（无行、无 math、无字符串）。
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty() && self.math.is_empty() && self.strings.is_empty()
    }

    /// 确定性内容哈希（供 `V2AbiSession::state_hash`）。
    pub fn state_hash(&self) -> u64 {
        self.state_hash
    }

    /// 单行记录（越界返回 `None`）。
    pub fn row(&self, row: u32) -> Option<&LayoutExtrasRow> {
        self.rows.get(row as usize)
    }

    /// 单行 math 行切片（无范围或越界返回空切片）。
    pub fn math_for_row(&self, row: u32) -> &[LayoutExtrasMathRow] {
        let Some(entry) = self.rows.get(row as usize) else {
            return &[];
        };
        if entry.math_count == 0 {
            return &[];
        }
        let start = entry.math_start as usize;
        let end = start.saturating_add(entry.math_count as usize);
        if start >= self.math.len() || end > self.math.len() {
            return &[];
        }
        &self.math[start..end]
    }

    /// 单行 math 切片（内部辅助）。
    fn math_slice(&self, start: u32, count: u32) -> &[LayoutExtrasMathRow] {
        if count == 0 {
            return &[];
        }
        let start = start as usize;
        let end = start.saturating_add(count as usize);
        if start >= self.math.len() || end > self.math.len() {
            return &[];
        }
        &self.math[start..end]
    }

    /// 1-based 字符串引用（0 或越界返回 `None`）。
    pub fn string_ref(&self, reference: u32) -> Option<&str> {
        if reference == 0 {
            return None;
        }
        self.strings.get((reference - 1) as usize).map(String::as_str)
    }

    /// 单行伪元素 content（`kind`：0 = `::before`，1 = `::after`）。
    pub fn pseudo_content(&self, row: u32, kind: u32) -> Option<&str> {
        let entry = self.rows.get(row as usize)?;
        let reference = match kind {
            0 => entry.pseudo_before_ref,
            1 => entry.pseudo_after_ref,
            _ => 0,
        };
        self.string_ref(reference)
    }

    /// 单行样式编译视图：把解码记录映射为内核可直接消费的 side record 字段。
    pub fn style_for_row(&self, row: u32) -> Option<LayoutExtrasStyle<'_>> {
        let entry = self.rows.get(row as usize)?;
        let font_style = match entry.font_style {
            LAYOUT_EXTRAS_FONT_STYLE_NORMAL => Some("normal"),
            LAYOUT_EXTRAS_FONT_STYLE_ITALIC => Some("italic"),
            LAYOUT_EXTRAS_FONT_STYLE_OBLIQUE => Some("oblique"),
            _ => None,
        };
        let word_break = match entry.word_break {
            LAYOUT_EXTRAS_WORD_BREAK_NORMAL => Some("normal"),
            LAYOUT_EXTRAS_WORD_BREAK_BREAK_ALL => Some("break-all"),
            LAYOUT_EXTRAS_WORD_BREAK_KEEP_ALL => Some("keep-all"),
            LAYOUT_EXTRAS_WORD_BREAK_BREAK_WORD => Some("break-word"),
            _ => None,
        };
        let overflow_wrap = match entry.overflow_wrap {
            LAYOUT_EXTRAS_OVERFLOW_WRAP_NORMAL => Some("normal"),
            LAYOUT_EXTRAS_OVERFLOW_WRAP_BREAK_WORD => Some("break-word"),
            LAYOUT_EXTRAS_OVERFLOW_WRAP_ANYWHERE => Some("anywhere"),
            _ => None,
        };
        Some(LayoutExtrasStyle {
            margin_auto: entry.margin_auto,
            font_style,
            word_break,
            overflow_wrap,
            line_height_px: entry.line_height_px,
            math: self.math_slice(entry.math_start, entry.math_count),
        })
    }

    /// 单行内容哈希（覆盖该行记录 + 引用的 math 行 + 引用的字符串；供
    /// `V2StyleTableCache` 逐 style 失效判定）。
    pub fn row_state_hash(&self, row: u32) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        fn mix(hash: &mut u64, value: u64) {
            for byte in value.to_le_bytes() {
                *hash ^= u64::from(byte);
                *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        mix(&mut hash, 0x4558_5452_524f_5731); // "EXTRROW1"
        let Some(entry) = self.rows.get(row as usize) else {
            mix(&mut hash, 0);
            return hash;
        };
        mix(&mut hash, 1);
        mix(&mut hash, u64::from(entry.flags));
        mix(&mut hash, u64::from(entry.margin_auto));
        mix(&mut hash, u64::from(entry.table_span_col));
        mix(&mut hash, u64::from(entry.table_span_row));
        mix(&mut hash, u64::from(entry.font_style));
        mix(&mut hash, u64::from(entry.word_break));
        mix(&mut hash, u64::from(entry.overflow_wrap));
        mix(&mut hash, entry.line_height_px.map_or(0, |v| u64::from(v.to_bits()) + 1));
        mix(&mut hash, u64::from(entry.math_count));
        for math in self.math_slice(entry.math_start, entry.math_count) {
            mix(&mut hash, u64::from(math.prop));
            mix(&mut hash, u64::from(math.kind));
            mix(&mut hash, math.px.map_or(0, |v| u64::from(v.to_bits()) + 1));
            mix(&mut hash, math.pct.map_or(0, |v| u64::from(v.to_bits()) + 1));
            mix(&mut hash, u64::from(math.branch_count));
            for branch in math.branch_slice() {
                mix(&mut hash, u64::from(branch.px.to_bits()));
                mix(&mut hash, u64::from(branch.pct.to_bits()));
            }
        }
        for reference in [entry.pseudo_before_ref, entry.pseudo_after_ref] {
            match self.string_ref(reference) {
                None => mix(&mut hash, 0),
                Some(text) => {
                    mix(&mut hash, 1);
                    for byte in text.as_bytes() {
                        mix(&mut hash, u64::from(*byte));
                    }
                }
            }
        }
        hash
    }
}

/// math 属性码 → `CompiledStyle` 字段。
pub(crate) fn math_field(prop: u32) -> Option<Field> {
    match prop {
        LAYOUT_EXTRAS_MATH_PROP_WIDTH => Some(Field::Width),
        LAYOUT_EXTRAS_MATH_PROP_HEIGHT => Some(Field::Height),
        LAYOUT_EXTRAS_MATH_PROP_MIN_WIDTH => Some(Field::MinWidth),
        LAYOUT_EXTRAS_MATH_PROP_MAX_WIDTH => Some(Field::MaxWidth),
        LAYOUT_EXTRAS_MATH_PROP_MIN_HEIGHT => Some(Field::MinHeight),
        LAYOUT_EXTRAS_MATH_PROP_MAX_HEIGHT => Some(Field::MaxHeight),
        LAYOUT_EXTRAS_MATH_PROP_LEFT => Some(Field::Left),
        LAYOUT_EXTRAS_MATH_PROP_RIGHT => Some(Field::Right),
        LAYOUT_EXTRAS_MATH_PROP_TOP => Some(Field::Top),
        LAYOUT_EXTRAS_MATH_PROP_BOTTOM => Some(Field::Bottom),
        _ => None,
    }
}

fn push_f32(out: &mut String, value: f32) {
    if value == 0.0 {
        out.push('0');
        return;
    }
    let _ = write!(out, "{}", value);
}

fn push_branch(out: &mut String, branch: LayoutExtrasBranch) {
    let pct = if branch.pct == 0.0 { 0.0 } else { branch.pct };
    let px = branch.px;
    if pct == 0.0 {
        push_f32(out, px);
        out.push_str("px");
        return;
    }
    if px == 0.0 {
        push_f32(out, pct);
        out.push('%');
        return;
    }
    out.push_str("calc(");
    push_f32(out, pct);
    out.push('%');
    if px < 0.0 {
        out.push_str(" - ");
        push_f32(out, -px);
    } else {
        out.push_str(" + ");
        push_f32(out, px);
    }
    out.push_str("px)");
}

/// 把一条 math 分解行合成为内核 `style::resolved` 可求值的 CSS 长度表达式
/// （`min()/max()/clamp()/calc()`），按包含块 basis 求值后与 JS 折叠结果同值。
pub(crate) fn synthesize_math_css(row: &LayoutExtrasMathRow) -> Option<String> {
    let branches = row.branch_slice();
    let mut out = String::new();
    match row.kind {
        LAYOUT_EXTRAS_MATH_TYPE_MIN | LAYOUT_EXTRAS_MATH_TYPE_MAX => {
            if branches.len() != 2 {
                return None;
            }
            out.push_str(if row.kind == LAYOUT_EXTRAS_MATH_TYPE_MIN { "min(" } else { "max(" });
            push_branch(&mut out, branches[0]);
            out.push_str(", ");
            push_branch(&mut out, branches[1]);
            out.push(')');
            Some(out)
        }
        LAYOUT_EXTRAS_MATH_TYPE_CLAMP => {
            if branches.len() != 3 {
                return None;
            }
            out.push_str("clamp(");
            push_branch(&mut out, branches[0]);
            out.push_str(", ");
            push_branch(&mut out, branches[1]);
            out.push_str(", ");
            push_branch(&mut out, branches[2]);
            out.push(')');
            Some(out)
        }
        LAYOUT_EXTRAS_MATH_TYPE_CALC => {
            let pct = row.pct.unwrap_or(0.0);
            let px = row.px.unwrap_or(0.0);
            if pct == 0.0 {
                push_f32(&mut out, px);
                out.push_str("px");
                return Some(out);
            }
            push_branch(
                &mut out,
                LayoutExtrasBranch {
                    px,
                    pct,
                },
            );
            Some(out)
        }
        _ => None,
    }
}

fn read_f32_opt(word: u32, what: &'static str) -> Result<Option<f32>, LayoutExtrasError> {
    if word == LAYOUT_EXTRAS_F32_UNSET {
        return Ok(None);
    }
    let value = f32::from_bits(word);
    if !value.is_finite() {
        return Err(err(what, word));
    }
    Ok(Some(value))
}

fn hash_mix(hash: &mut u64, value: u32) {
    *hash ^= u64::from(value);
    *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
}

/// 严格解码并校验完整 extras word 流（header + rows + math + string pool，无尾随 word）。
///
/// `row_count` 必须等于 header word 2。任何越界/保留位/非法枚举/非有限 f32/畸形字符串
/// 一律返回 [`LayoutExtrasError`]，不产生部分结果。
pub fn decode_layout_extras_words(
    words: &[u32],
    row_count: u32,
) -> Result<LayoutExtrasTable, LayoutExtrasError> {
    if words.len() < LAYOUT_EXTRAS_HEADER_WORDS {
        return Err(err("layout_extras.truncated", words.len() as u32));
    }
    if words[0] != LAYOUT_EXTRAS_MAGIC {
        return Err(err("layout_extras.magic", words[0]));
    }
    if words[1] != LAYOUT_EXTRAS_VERSION {
        return Err(err("layout_extras.version", words[1]));
    }
    if words[2] != row_count {
        return Err(err("layout_extras.row_count", words[2]));
    }
    if words[5] != 0 {
        return Err(err("layout_extras.header_reserved", words[5]));
    }
    let math_row_count = words[3] as usize;
    let string_count = words[4] as usize;
    if row_count as usize > LAYOUT_EXTRAS_MAX_ROWS
        || math_row_count > LAYOUT_EXTRAS_MAX_MATH_ROWS
        || string_count > LAYOUT_EXTRAS_MAX_STRINGS
    {
        return Err(err("layout_extras.limit", 0));
    }
    let rows_words = row_count as usize * LAYOUT_EXTRAS_STRIDE_WORDS;
    let math_words = math_row_count * LAYOUT_EXTRAS_MATH_STRIDE_WORDS;
    let rows_end = LAYOUT_EXTRAS_HEADER_WORDS
        .checked_add(rows_words)
        .and_then(|v| v.checked_add(math_words))
        .ok_or_else(|| err("layout_extras.limit", 0))?;
    if words.len() < rows_end {
        return Err(err("layout_extras.truncated", words.len() as u32));
    }

    let mut rows: Vec<LayoutExtrasRow> = Vec::with_capacity(row_count as usize);
    for index in 0..row_count as usize {
        let base = LAYOUT_EXTRAS_HEADER_WORDS + index * LAYOUT_EXTRAS_STRIDE_WORDS;
        let row = &words[base..base + LAYOUT_EXTRAS_STRIDE_WORDS];
        let flags = row[LAYOUT_EXTRAS_OFF_FLAGS / 4];
        if flags & !LAYOUT_EXTRAS_FLAG_KNOWN != 0 {
            return Err(err("layout_extras.row_flags", flags));
        }
        let margin_auto = row[LAYOUT_EXTRAS_OFF_MARGIN_AUTO / 4];
        if margin_auto & !LAYOUT_EXTRAS_MARGIN_KNOWN != 0 {
            return Err(err("layout_extras.margin_auto", margin_auto));
        }
        if flags & LAYOUT_EXTRAS_FLAG_MARGIN_AUTO == 0 && margin_auto != 0 {
            return Err(err("layout_extras.margin_auto", margin_auto));
        }
        let span_col = row[LAYOUT_EXTRAS_OFF_TABLE_SPAN_COL / 4];
        let span_row = row[LAYOUT_EXTRAS_OFF_TABLE_SPAN_ROW / 4];
        if span_col != 0 && span_col > LAYOUT_EXTRAS_TABLE_SPAN_COL_MAX {
            return Err(err("layout_extras.table_span_col", span_col));
        }
        if span_row != 0 && span_row > LAYOUT_EXTRAS_TABLE_SPAN_ROW_MAX {
            return Err(err("layout_extras.table_span_row", span_row));
        }
        if flags & LAYOUT_EXTRAS_FLAG_TABLE_SPAN == 0 && (span_col != 0 || span_row != 0) {
            return Err(err("layout_extras.table_span_col", span_col));
        }
        let text_style = row[LAYOUT_EXTRAS_OFF_TEXT_STYLE / 4];
        if text_style & 0xff00_0000 != 0 {
            return Err(err("layout_extras.text_style_code", text_style));
        }
        let font_style = text_style & 0xff;
        let word_break = (text_style >> 8) & 0xff;
        let overflow_wrap = (text_style >> 16) & 0xff;
        if font_style > LAYOUT_EXTRAS_FONT_STYLE_MAX
            || word_break > LAYOUT_EXTRAS_WORD_BREAK_MAX
            || overflow_wrap > LAYOUT_EXTRAS_OVERFLOW_WRAP_MAX
        {
            return Err(err("layout_extras.text_style_code", text_style));
        }
        let line_height_word = row[LAYOUT_EXTRAS_OFF_LINE_HEIGHT_PX / 4];
        let line_height_px = if line_height_word == 0 {
            None
        } else {
            let value = f32::from_bits(line_height_word);
            if !value.is_finite() || value < 0.0 {
                return Err(err("layout_extras.line_height", line_height_word));
            }
            Some(value)
        };
        if flags & LAYOUT_EXTRAS_FLAG_TEXT_STYLE == 0 && (text_style != 0 || line_height_word != 0) {
            return Err(err("layout_extras.text_style_code", text_style));
        }
        let math_start = row[LAYOUT_EXTRAS_OFF_MATH_START / 4];
        let math_count = row[LAYOUT_EXTRAS_OFF_MATH_COUNT / 4];
        if math_count > LAYOUT_EXTRAS_MAX_MATH_PER_ROW {
            return Err(err("layout_extras.math_range", math_count));
        }
        if flags & LAYOUT_EXTRAS_FLAG_MATH == 0 && (math_start != 0 || math_count != 0) {
            return Err(err("layout_extras.math_range", math_count));
        }
        if math_count > 0 {
            let end = (math_start as usize).checked_add(math_count as usize);
            if end.map_or(true, |end| end > math_row_count) {
                return Err(err("layout_extras.math_range", math_start));
            }
        }
        let pseudo_before = row[LAYOUT_EXTRAS_OFF_PSEUDO_BEFORE / 4];
        let pseudo_after = row[LAYOUT_EXTRAS_OFF_PSEUDO_AFTER / 4];
        if pseudo_before as usize > string_count || pseudo_after as usize > string_count {
            return Err(err("layout_extras.pseudo_ref", pseudo_before.max(pseudo_after)));
        }
        if flags & LAYOUT_EXTRAS_FLAG_PSEUDO_CONTENT == 0 && (pseudo_before != 0 || pseudo_after != 0) {
            return Err(err("layout_extras.pseudo_ref", pseudo_before.max(pseudo_after)));
        }
        for word in &row[LAYOUT_EXTRAS_OFF_RESERVED / 4..] {
            if *word != 0 {
                return Err(err("layout_extras.row_reserved", *word));
            }
        }
        rows.push(LayoutExtrasRow {
            flags,
            margin_auto,
            table_span_col: span_col,
            table_span_row: span_row,
            font_style,
            word_break,
            overflow_wrap,
            line_height_px,
            math_start,
            math_count,
            pseudo_before_ref: pseudo_before,
            pseudo_after_ref: pseudo_after,
        });
    }

    let mut math: Vec<LayoutExtrasMathRow> = Vec::with_capacity(math_row_count);
    for index in 0..math_row_count {
        let base = LAYOUT_EXTRAS_HEADER_WORDS
            + rows_words
            + index * LAYOUT_EXTRAS_MATH_STRIDE_WORDS;
        let row = &words[base..base + LAYOUT_EXTRAS_MATH_STRIDE_WORDS];
        let prop = row[LAYOUT_EXTRAS_MATH_OFF_PROP / 4];
        if prop == 0 || prop > LAYOUT_EXTRAS_MATH_PROP_MAX {
            return Err(err("layout_extras.math_prop", prop));
        }
        let kind = row[LAYOUT_EXTRAS_MATH_OFF_TYPE / 4];
        if kind == 0 || kind > LAYOUT_EXTRAS_MATH_TYPE_LIMIT {
            return Err(err("layout_extras.math_type", kind));
        }
        let px = read_f32_opt(row[LAYOUT_EXTRAS_MATH_OFF_PX / 4], "layout_extras.math_f32")?;
        let pct = read_f32_opt(row[LAYOUT_EXTRAS_MATH_OFF_PCT / 4], "layout_extras.math_f32")?;
        let branch_count = row[LAYOUT_EXTRAS_MATH_OFF_BRANCH_COUNT / 4];
        if branch_count > 3 {
            return Err(err("layout_extras.math_branch_count", branch_count));
        }
        let expected = match kind {
            LAYOUT_EXTRAS_MATH_TYPE_MIN | LAYOUT_EXTRAS_MATH_TYPE_MAX => 2,
            LAYOUT_EXTRAS_MATH_TYPE_CLAMP => 3,
            _ => 0,
        };
        if branch_count != expected {
            return Err(err("layout_extras.math_branch_count", branch_count));
        }
        if kind == LAYOUT_EXTRAS_MATH_TYPE_CALC && px.is_none() && pct.is_none() {
            return Err(err("layout_extras.math_f32", 0));
        }
        let mut branches = [LayoutExtrasBranch { px: 0.0, pct: 0.0 }; 3];
        for slot in 0..3usize {
            let off = LAYOUT_EXTRAS_MATH_OFF_BRANCHES / 4 + slot * 2;
            let px_word = row[off];
            let pct_word = row[off + 1];
            if slot < branch_count as usize {
                let px = read_f32_opt(px_word, "layout_extras.math_f32")?.unwrap_or(0.0);
                let pct = read_f32_opt(pct_word, "layout_extras.math_f32")?.unwrap_or(0.0);
                branches[slot] = LayoutExtrasBranch { px, pct };
            } else if px_word != 0 || pct_word != 0 {
                return Err(err("layout_extras.math_branch", (slot as u32) << 1));
            }
        }
        if row[LAYOUT_EXTRAS_MATH_OFF_RESERVED / 4] != 0 {
            return Err(err("layout_extras.math_reserved", row[LAYOUT_EXTRAS_MATH_OFF_RESERVED / 4]));
        }
        math.push(LayoutExtrasMathRow {
            prop,
            kind,
            px,
            pct,
            branch_count: branch_count as u8,
            branches,
        });
    }

    let mut strings: Vec<String> = Vec::with_capacity(string_count);
    let mut cursor = rows_end;
    for _ in 0..string_count {
        if cursor >= words.len() {
            return Err(err("layout_extras.truncated", cursor as u32));
        }
        let byte_len = words[cursor] as usize;
        cursor += 1;
        if byte_len > LAYOUT_EXTRAS_MAX_STRING_BYTES {
            return Err(err("layout_extras.limit", byte_len as u32));
        }
        if cursor.checked_add(byte_len).map_or(true, |end| end > words.len()) {
            return Err(err("layout_extras.truncated", cursor as u32));
        }
        let mut bytes = Vec::with_capacity(byte_len);
        for &word in &words[cursor..cursor + byte_len] {
            if word > 0xff {
                return Err(err("layout_extras.string_byte", word));
            }
            bytes.push(word as u8);
        }
        cursor += byte_len;
        let text = String::from_utf8(bytes).map_err(|_| err("layout_extras.string_utf8", 0))?;
        strings.push(text);
    }
    if cursor != words.len() {
        return Err(err("layout_extras.trailing_words", (words.len() - cursor) as u32));
    }

    let mut state_hash = 0xcbf2_9ce4_8422_2325u64;
    hash_mix(&mut state_hash, 0x4558_5452); // "EXTR"
    for &word in words {
        hash_mix(&mut state_hash, word);
    }
    Ok(LayoutExtrasTable {
        rows,
        math,
        strings,
        state_hash,
    })
}

/// 字符串池条目的 word 数（`[byte_len, bytes...]`）。
pub fn string_entry_words(text: &str) -> usize {
    1 + text.len()
}

/// 整张表流的 word 数（供调用方分配 / 测试校验）。
pub fn stream_word_count(row_count: usize, math_row_count: usize, strings: &[String]) -> usize {
    LAYOUT_EXTRAS_HEADER_WORDS
        + row_count * LAYOUT_EXTRAS_STRIDE_WORDS
        + math_row_count * LAYOUT_EXTRAS_MATH_STRIDE_WORDS
        + strings.iter().map(|text| string_entry_words(text)).sum::<usize>()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_row(rows: &mut Vec<u32>, flags: u32, margin: u32, col: u32, row: u32, text: u32, lh: u32, mstart: u32, mcount: u32, before: u32, after: u32) {
        let mut words = [0u32; LAYOUT_EXTRAS_STRIDE_WORDS];
        words[0] = flags;
        words[1] = margin;
        words[2] = col;
        words[3] = row;
        words[4] = text;
        words[5] = lh;
        words[6] = mstart;
        words[7] = mcount;
        words[8] = before;
        words[9] = after;
        rows.extend_from_slice(&words);
    }

    fn push_math(math: &mut Vec<u32>, prop: u32, kind: u32, px: Option<f32>, pct: Option<f32>, branches: &[(f32, f32)]) {
        let mut words = [0u32; LAYOUT_EXTRAS_MATH_STRIDE_WORDS];
        words[0] = prop;
        words[1] = kind;
        words[2] = px.map(|v| v.to_bits()).unwrap_or(LAYOUT_EXTRAS_F32_UNSET);
        words[3] = pct.map(|v| v.to_bits()).unwrap_or(LAYOUT_EXTRAS_F32_UNSET);
        words[4] = branches.len() as u32;
        for (slot, (bpx, bpct)) in branches.iter().enumerate() {
            words[5 + slot * 2] = bpx.to_bits();
            words[6 + slot * 2] = bpct.to_bits();
        }
        math.extend_from_slice(&words);
    }

    fn build_stream(row_count: u32, rows: &[u32], math: &[u32], strings: &[&str]) -> Vec<u32> {
        let mut words = vec![
            LAYOUT_EXTRAS_MAGIC,
            LAYOUT_EXTRAS_VERSION,
            row_count,
            (math.len() / LAYOUT_EXTRAS_MATH_STRIDE_WORDS) as u32,
            strings.len() as u32,
            0,
        ];
        words.extend_from_slice(rows);
        words.extend_from_slice(math);
        for text in strings {
            words.push(text.len() as u32);
            for byte in text.as_bytes() {
                words.push(u32::from(*byte));
            }
        }
        words
    }

    #[test]
    fn decode_valid_stream_into_side_records() {
        let mut rows = Vec::new();
        push_row(
            &mut rows,
            LAYOUT_EXTRAS_FLAG_MARGIN_AUTO | LAYOUT_EXTRAS_FLAG_TABLE_SPAN
                | LAYOUT_EXTRAS_FLAG_TEXT_STYLE | LAYOUT_EXTRAS_FLAG_MATH
                | LAYOUT_EXTRAS_FLAG_PSEUDO_CONTENT,
            LAYOUT_EXTRAS_MARGIN_LEFT_AUTO | LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO,
            2,
            3,
            LAYOUT_EXTRAS_FONT_STYLE_ITALIC
                | (LAYOUT_EXTRAS_WORD_BREAK_BREAK_ALL << 8)
                | (LAYOUT_EXTRAS_OVERFLOW_WRAP_ANYWHERE << 16),
            24.0f32.to_bits(),
            0,
            1,
            1,
            2,
        );
        let mut math = Vec::new();
        push_math(&mut math, LAYOUT_EXTRAS_MATH_PROP_WIDTH, LAYOUT_EXTRAS_MATH_TYPE_MIN, None, None, &[(10.0, 50.0), (300.0, 0.0)]);
        let stream = build_stream(1, &rows, &math, &["before-text", "after-text"]);
        let table = decode_layout_extras_words(&stream, 1).expect("valid stream");
        assert_eq!(table.row_count(), 1);
        assert_eq!(table.math_row_count(), 1);
        assert_eq!(table.string_count(), 2);
        let row = table.row(0).expect("row 0");
        assert_eq!(row.margin_auto, LAYOUT_EXTRAS_MARGIN_LEFT_AUTO | LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO);
        assert_eq!((row.table_span_col, row.table_span_row), (2, 3));
        assert_eq!(row.line_height_px, Some(24.0));
        assert_eq!(table.pseudo_content(0, 0), Some("before-text"));
        assert_eq!(table.pseudo_content(0, 1), Some("after-text"));
        let style = table.style_for_row(0).expect("style view");
        assert_eq!(style.font_style, Some("italic"));
        assert_eq!(style.word_break, Some("break-all"));
        assert_eq!(style.overflow_wrap, Some("anywhere"));
        assert_eq!(style.line_height_px, Some(24.0));
        assert_eq!(style.math.len(), 1);
        assert_eq!(synthesize_math_css(&style.math[0]).as_deref(), Some("min(calc(50% + 10px), 300px)"));
        assert_ne!(table.state_hash(), 0);
        assert_ne!(table.row_state_hash(0), table.row_state_hash(1));
    }

    #[test]
    fn decode_rejects_malformed_streams_fail_closed() {
        let mut rows = Vec::new();
        push_row(&mut rows, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        let good = build_stream(1, &rows, &[], &[]);
        assert!(decode_layout_extras_words(&good, 1).is_ok());
        assert!(decode_layout_extras_words(&good, 2).is_err(), "row_count mismatch");
        let mut bad = good.clone();
        bad[0] ^= 1;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "bad magic");
        let mut bad = good.clone();
        bad[1] = 2;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "bad version");
        let mut bad = good.clone();
        bad[5] = 1;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "header reserved");
        let mut bad = good.clone();
        bad[LAYOUT_EXTRAS_HEADER_WORDS] = 1 << 7;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "unknown row flags");
        let mut bad = good.clone();
        bad[LAYOUT_EXTRAS_HEADER_WORDS + 1] = LAYOUT_EXTRAS_MARGIN_LEFT_AUTO;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "margin bits without flag");
        let mut bad = good.clone();
        bad[LAYOUT_EXTRAS_HEADER_WORDS + 2] = 1001;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "span col out of range");
        let mut bad = good.clone();
        bad[LAYOUT_EXTRAS_HEADER_WORDS + 4] = 0x00ff_0000;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "reserved text style byte");
        let mut bad = good.clone();
        bad[LAYOUT_EXTRAS_HEADER_WORDS + 10] = 1;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "row reserved word");
        let mut bad = good.clone();
        bad.push(0);
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "trailing words");

        let mut rows2 = Vec::new();
        push_row(&mut rows2, LAYOUT_EXTRAS_FLAG_MATH, 0, 0, 0, 0, 0, 0, 1, 0, 0);
        let mut math = Vec::new();
        push_math(&mut math, LAYOUT_EXTRAS_MATH_PROP_WIDTH, LAYOUT_EXTRAS_MATH_TYPE_MIN, None, None, &[(10.0, 50.0), (300.0, 0.0)]);
        let ok = build_stream(1, &rows2, &math, &[]);
        assert!(decode_layout_extras_words(&ok, 1).is_ok());
        let math_base = LAYOUT_EXTRAS_HEADER_WORDS + LAYOUT_EXTRAS_STRIDE_WORDS;
        let mut bad = ok.clone();
        bad[math_base] = 11;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "unknown math prop");
        let mut bad = ok.clone();
        bad[math_base + 1] = 9;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "unknown math type");
        let mut bad = ok.clone();
        bad[math_base + 2] = f32::INFINITY.to_bits();
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "non-finite math px");
        let mut bad = ok.clone();
        bad[math_base + 4] = 3;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "min with 3 branches");
        let mut bad = ok.clone();
        bad[math_base + 11] = 1;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "math reserved word");

        let mut rows3 = Vec::new();
        push_row(&mut rows3, LAYOUT_EXTRAS_FLAG_PSEUDO_CONTENT, 0, 0, 0, 0, 0, 0, 0, 1, 0);
        let ok = build_stream(1, &rows3, &[], &["ok"]);
        assert!(decode_layout_extras_words(&ok, 1).is_ok());
        let mut bad = ok.clone();
        let last = bad.len() - 1;
        bad[last] = 0x100;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "string byte > 0xff");
        let mut bad = ok.clone();
        bad[last] = 0xff;
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "invalid utf-8");
        let mut bad = ok.clone();
        bad.pop();
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "truncated string");
        let mut rows4 = Vec::new();
        push_row(&mut rows4, LAYOUT_EXTRAS_FLAG_PSEUDO_CONTENT, 0, 0, 0, 0, 0, 0, 0, 2, 0);
        let bad = build_stream(1, &rows4, &[], &["ok"]);
        assert!(decode_layout_extras_words(&bad, 1).is_err(), "pseudo ref out of range");
    }

    #[test]
    fn empty_table_has_stable_hash_and_no_rows() {
        let empty = LayoutExtrasTable::default();
        assert!(empty.is_empty());
        assert_eq!(empty.row_count(), 0);
        assert_eq!(empty.row(0), None);
        assert!(empty.style_for_row(0).is_none());
        assert_eq!(empty.pseudo_content(0, 0), None);
        assert_eq!(empty.row_state_hash(0), empty.row_state_hash(7));
        assert_eq!(empty.state_hash(), 0);
    }
}

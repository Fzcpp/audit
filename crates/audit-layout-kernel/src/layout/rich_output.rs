// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
#![allow(dead_code)]
//! M1471：ABI v2 富输出 SoA 列与 M1450 sticky 桥（蓝图 `docs/ARCHITECTURE-NO-COMPROMISE.md` §3.3.2）。
//!
//! 本模块把布局引擎的真实结果（[`BoxRecord`]：border rect / content rect / [`LineBox`] 行表，
//! 以及调用方给出的 margin box（auto 边距已解析）、overflow clip、transform 本地矩阵等）
//! 组装成 ABI v2 每节点一行的富输出列，并提供：
//! - 显式 `#[repr(C)]` 打包行结构 [`RichOutputRow`] / [`RichLineRow`] + 编译期
//!   `size_of` / `offset_of!` 断言 + 导出字节偏移常量与列目录
//!   [`RICH_OUTPUT_COLUMN_DIRECTORY`]（JS `DataView` 可直接按字节偏移读数）；
//! - `flags_out` 位掩码（[`FLAG_CLIPPED`] 等 10 位）与 `transform_pct_flags` 位掩码；
//! - `clip_rect`：祖先 overflow clip 交集（[`compute_clip_rect`] 纯函数 +
//!   [`compute_ancestor_clip_rects`] 迭代记忆化父链求解）。fixed 元素按 CSS 逃逸祖先
//!   overflow clip，仅受视口约束；蓝图称「fixed 逃逸为哨兵」，本模块刻意改用
//!   **有限视口矩形 + [`FLAG_FIXED_CLIP_ESCAPED`] 显式标志**，保证输出 f32 恒有限
//!   （绝不出现 ±Inf/NaN 毒化下游比较与序列化）；
//! - `baseline_y`：引擎给出真实首基线（[`LineBox::baseline`] 或显式 `Option<f32>`）时原样
//!   保存并置 [`FLAG_HAS_BASELINE`]；没有行盒时按 CSS 真实几何边回退（[`resolve_baseline_y`]：
//!   inline-block 用底 margin 边（CSS 2.1 inline-block 基线规则）；overflow 非 visible 的块盒用底 border 边；
//!   其余块容器用底 content 边）。绝不使用字号比例估算基线；
//! - 行表 [`RichLineRow`]：node 行、line_index、start/end_char、x/y/w/h/baseline_y、flags
//!   （first/last/ellipsis）；y 由真实测量行盒上沿 `line_ascent` 求出
//!   （`y = baseline_y - line_ascent`），高度取真实测量 `line_box_height`，缺失时按相邻真实
//!   基线步长推导，单行且无测量时高度为 0（不估算）；
//! - sticky 桥 [`apply_sticky_rows`]：直接消费 M1450 的 [`StickyTreeSolution`]（真实类型，
//!   不经平行替身），回填每行 `sticky_index`、[`FLAG_STICKY`]，并把 `rect_margin` 更新为
//!   M1450 的 `node_margin_boxes[i]`（sticky 节点为位移后的 margin box，其余为净化后的
//!   pre-sticky margin box），同时携带紧凑 sticky 表 `sticky_rows`；
//! - 小端字节序列化：[`RichOutputTables::to_le_bytes`] / [`RichOutputTables::lines_to_le_bytes`]
//!   输出「32 字节头 + 连续紧凑行记录」，头部字段与行内字段偏移均为导出常量；
//! - `paint_order_key = (z_index 有符号偏置, 树序/行号)` 升序排序键（[`paint_order_key`]）；
//! - `clip_resolved` 为 resolved clip 几何表下标，[`RICH_CLIP_RESOLVED_NONE`]（`u32::MAX`）表示无；
//! - `sticky_index` 为 sticky 表行号，[`RICH_STICKY_INDEX_NONE`]（`-1`）表示非 sticky。
//!
//! 所有输出 f32 均被净化为有限且有界（`±1e30`，非有限按 0 / 单位矩阵分量回退），
//! 宽高类字段再夹到 `>= 0`；任何输入都不 panic。

#[allow(unused_imports)]
pub(crate) use super::positioning::{
    finite_sticky_margin_box, solve_sticky_tree, sticky_inset_to_f32, StickyEdges, StickyError,
    StickyInsets, StickyOffset, StickyOutputRow, StickyRect, StickyTreeInput, StickyTreeSolution,
    STICKY_AUTO_INSET_SENTINEL, STICKY_FLAG_CLAMPED_BOTTOM, STICKY_FLAG_CLAMPED_LEFT,
    STICKY_FLAG_CLAMPED_RIGHT, STICKY_FLAG_CLAMPED_TOP, STICKY_FLAG_IS_STICKY,
    STICKY_FLAG_SHIFTED_X, STICKY_FLAG_SHIFTED_Y,
};
use super::BoxRecord;
use crate::input::LineBox;

// ---------------------------------------------------------------------------
// 打包行布局：常量 + 编译期断言
// ---------------------------------------------------------------------------

/// `RichOutputRow` 单行字节跨度（= 34 个 4 字节字 = 17 个 8 字节字，无隐式填充）。
pub const RICH_OUTPUT_STRIDE_BYTES: usize = 136;
/// 同一跨度的 4 字节字数（与既有 `AUDIT_OUTPUT_STRIDE` 以 f32 字数计的口径对应）。
pub const RICH_OUTPUT_STRIDE_WORDS: usize = 34;
/// `RichOutputRow::paint_order_key` 字节偏移（8 字节对齐，置于行首避免隐式填充）。
pub const RICH_OUT_OFF_PAINT_ORDER_KEY: usize = 0;
/// `RichOutputRow::rect_border` `[x, y, w, h]` 字节偏移。
pub const RICH_OUT_OFF_RECT_BORDER: usize = 8;
/// `RichOutputRow::rect_content` `[x, y, w, h]` 字节偏移。
pub const RICH_OUT_OFF_RECT_CONTENT: usize = 24;
/// `RichOutputRow::rect_margin` `[x, y, w, h]` 字节偏移（auto 边距已解析；sticky 桥后为位移后值）。
pub const RICH_OUT_OFF_RECT_MARGIN: usize = 40;
/// `RichOutputRow::clip_rect` `[x, y, w, h]` 字节偏移（含 fixed 有限视口逃逸语义）。
pub const RICH_OUT_OFF_CLIP_RECT: usize = 56;
/// `RichOutputRow::transform_resolved` 本地 2D 仿射 `[a, b, c, d, e, f]` 字节偏移。
pub const RICH_OUT_OFF_TRANSFORM_RESOLVED: usize = 72;
/// `RichOutputRow::baseline_y` 字节偏移（真实首基线或 CSS 几何回退）。
pub const RICH_OUT_OFF_BASELINE_Y: usize = 96;
/// `RichOutputRow::line_start` 字节偏移（行表起始行号）。
pub const RICH_OUT_OFF_LINE_START: usize = 100;
/// `RichOutputRow::line_count` 字节偏移。
pub const RICH_OUT_OFF_LINE_COUNT: usize = 104;
/// `RichOutputRow::scroll_w` 字节偏移。
pub const RICH_OUT_OFF_SCROLL_W: usize = 108;
/// `RichOutputRow::scroll_h` 字节偏移。
pub const RICH_OUT_OFF_SCROLL_H: usize = 112;
/// `RichOutputRow::flags_out` 字节偏移（[`FLAG_CLIPPED`] 等位掩码）。
pub const RICH_OUT_OFF_FLAGS_OUT: usize = 116;
/// `RichOutputRow::sticky_index` 字节偏移（sticky 表行号或 [`RICH_STICKY_INDEX_NONE`]）。
pub const RICH_OUT_OFF_STICKY_INDEX: usize = 120;
/// `RichOutputRow::transform_pct_flags` 字节偏移（[`TRANSFORM_PCT_TRANSLATE_X`] 等位掩码）。
pub const RICH_OUT_OFF_TRANSFORM_PCT_FLAGS: usize = 124;
/// `RichOutputRow::clip_resolved` 字节偏移（resolved clip 几何表下标或 [`RICH_CLIP_RESOLVED_NONE`]）。
pub const RICH_OUT_OFF_CLIP_RESOLVED: usize = 128;
/// `RichOutputRow::external_node_id` 字节偏移（回映射外部节点 id）。
pub const RICH_OUT_OFF_EXTERNAL_NODE_ID: usize = 132;

/// `RichLineRow` 单行字节跨度（5 个 8 字节字；字段排布已是 8 字节倍数，无需额外 pad 字）。
pub const RICH_LINE_STRIDE_BYTES: usize = 40;
/// `RichLineRow::node_row` 字节偏移（对应 `RichOutputTables::rows` 行号）。
pub const RICH_LINE_OFF_NODE_ROW: usize = 0;
/// `RichLineRow::line_index` 字节偏移。
pub const RICH_LINE_OFF_LINE_INDEX: usize = 4;
/// `RichLineRow::start_char` 字节偏移。
pub const RICH_LINE_OFF_START_CHAR: usize = 8;
/// `RichLineRow::end_char` 字节偏移。
pub const RICH_LINE_OFF_END_CHAR: usize = 12;
/// `RichLineRow::x` 字节偏移。
pub const RICH_LINE_OFF_X: usize = 16;
/// `RichLineRow::y` 字节偏移。
pub const RICH_LINE_OFF_Y: usize = 20;
/// `RichLineRow::w` 字节偏移。
pub const RICH_LINE_OFF_W: usize = 24;
/// `RichLineRow::h` 字节偏移。
pub const RICH_LINE_OFF_H: usize = 28;
/// `RichLineRow::baseline_y` 字节偏移。
pub const RICH_LINE_OFF_BASELINE_Y: usize = 32;
/// `RichLineRow::flags` 字节偏移（[`LINE_FLAG_FIRST`] / [`LINE_FLAG_LAST`] / [`LINE_FLAG_ELLIPSIS`]）。
pub const RICH_LINE_OFF_FLAGS: usize = 36;

/// 字节序列化头长度（行输出与行表输出共用同一 32 字节头结构）。
pub const RICH_HEADER_BYTES: usize = 32;
/// 头字段 `magic` 偏移（u32 小端）。
pub const RICH_HEADER_OFF_MAGIC: usize = 0;
/// 头字段 `version` 偏移（u32 小端）。
pub const RICH_HEADER_OFF_VERSION: usize = 4;
/// 头字段 `stride` 偏移（u32 小端，单行字节跨度）。
pub const RICH_HEADER_OFF_STRIDE: usize = 8;
/// 头字段 `count` 偏移（u32 小端，行数）。
pub const RICH_HEADER_OFF_COUNT: usize = 12;
/// 头字段 `kind` 偏移（u32 小端：0 = 节点行表，1 = 行表）。
pub const RICH_HEADER_OFF_KIND: usize = 16;
/// 头字段 `column_count` 偏移（u32 小端，列目录条目数）。
pub const RICH_HEADER_OFF_COLUMN_COUNT: usize = 20;
/// 头字段 `header_bytes` 偏移（u32 小端，恒为 [`RICH_HEADER_BYTES`]）。
pub const RICH_HEADER_OFF_HEADER_BYTES: usize = 24;
/// 头字段 `reserved` 偏移（u32 小端，恒 0）。
pub const RICH_HEADER_OFF_RESERVED: usize = 28;

/// 节点行表字节序 magic：ASCII `R2RO`（小端 u32）。
pub const RICH_OUTPUT_MAGIC: u32 = u32::from_le_bytes(*b"R2RO");
/// 行表字节序 magic：ASCII `R2RL`（小端 u32）。
pub const RICH_LINES_MAGIC: u32 = u32::from_le_bytes(*b"R2RL");
/// 字节序列化格式版本。
pub const RICH_OUTPUT_FORMAT_VERSION: u32 = 1;
/// 头 `kind`：节点富输出行表。
pub const RICH_OUTPUT_KIND_ROWS: u32 = 0;
/// 头 `kind`：行表。
pub const RICH_OUTPUT_KIND_LINES: u32 = 1;
/// 节点行表列目录条目数（[`RICH_OUTPUT_COLUMN_DIRECTORY`] 长度）。
pub const RICH_OUTPUT_COLUMN_COUNT: usize = 16;
/// 行表列数（`RichLineRow` 的 10 个标量字段）。
pub const RICH_LINE_COLUMN_COUNT: usize = 10;

/// 节点行表列 id（与 [`RICH_OUTPUT_COLUMN_DIRECTORY`] 的 `id` 一致）。
pub const RICH_COL_PAINT_ORDER_KEY: u32 = 0;
/// 列 id：`rect_border`。
pub const RICH_COL_RECT_BORDER: u32 = 1;
/// 列 id：`rect_content`。
pub const RICH_COL_RECT_CONTENT: u32 = 2;
/// 列 id：`rect_margin`。
pub const RICH_COL_RECT_MARGIN: u32 = 3;
/// 列 id：`clip_rect`。
pub const RICH_COL_CLIP_RECT: u32 = 4;
/// 列 id：`transform_resolved`。
pub const RICH_COL_TRANSFORM_RESOLVED: u32 = 5;
/// 列 id：`baseline_y`。
pub const RICH_COL_BASELINE_Y: u32 = 6;
/// 列 id：`line_start`。
pub const RICH_COL_LINE_START: u32 = 7;
/// 列 id：`line_count`。
pub const RICH_COL_LINE_COUNT: u32 = 8;
/// 列 id：`scroll_w`。
pub const RICH_COL_SCROLL_W: u32 = 9;
/// 列 id：`scroll_h`。
pub const RICH_COL_SCROLL_H: u32 = 10;
/// 列 id：`flags_out`。
pub const RICH_COL_FLAGS_OUT: u32 = 11;
/// 列 id：`sticky_index`。
pub const RICH_COL_STICKY_INDEX: u32 = 12;
/// 列 id：`transform_pct_flags`。
pub const RICH_COL_TRANSFORM_PCT_FLAGS: u32 = 13;
/// 列 id：`clip_resolved`。
pub const RICH_COL_CLIP_RESOLVED: u32 = 14;
/// 列 id：`external_node_id`。
pub const RICH_COL_EXTERNAL_NODE_ID: u32 = 15;

/// 固定列目录条目：一行内某列的名字、字节偏移、元素宽度、元素个数与总跨度。
///
/// JS 侧可按 `header_bytes + row_index * stride + def.offset + elem * def.elem_bytes`
/// 直接 `DataView.getFloat32/getUint32` 读取；`elem_bytes == 8` 时用 `getBigUint64`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RichOutputColumnDef {
    /// 列 id（[`RICH_COL_PAINT_ORDER_KEY`] 等）。
    pub id: u32,
    /// 列名（文档/调试用，与蓝图 §3.3.2 列名一致）。
    pub name: &'static str,
    /// 该列在单行记录内的字节偏移。
    pub offset: usize,
    /// 单个元素字节宽度（4 或 8）。
    pub elem_bytes: usize,
    /// 该列每行包含的标量元素个数（4 = xywh、6 = 仿射矩阵、1 = 标量）。
    pub elements: usize,
    /// 该列在单行记录内占用的总字节数（`elem_bytes * elements`）。
    pub stride: usize,
}

/// 节点行表固定列目录（与 `RICH_OUT_OFF_*` / `core::mem::offset_of!` 一致，编译期断言锁定）。
pub const RICH_OUTPUT_COLUMN_DIRECTORY: [RichOutputColumnDef; RICH_OUTPUT_COLUMN_COUNT] = [
    RichOutputColumnDef { id: RICH_COL_PAINT_ORDER_KEY, name: "paint_order_key", offset: RICH_OUT_OFF_PAINT_ORDER_KEY, elem_bytes: 8, elements: 1, stride: 8 },
    RichOutputColumnDef { id: RICH_COL_RECT_BORDER, name: "rect_border", offset: RICH_OUT_OFF_RECT_BORDER, elem_bytes: 4, elements: 4, stride: 16 },
    RichOutputColumnDef { id: RICH_COL_RECT_CONTENT, name: "rect_content", offset: RICH_OUT_OFF_RECT_CONTENT, elem_bytes: 4, elements: 4, stride: 16 },
    RichOutputColumnDef { id: RICH_COL_RECT_MARGIN, name: "rect_margin", offset: RICH_OUT_OFF_RECT_MARGIN, elem_bytes: 4, elements: 4, stride: 16 },
    RichOutputColumnDef { id: RICH_COL_CLIP_RECT, name: "clip_rect", offset: RICH_OUT_OFF_CLIP_RECT, elem_bytes: 4, elements: 4, stride: 16 },
    RichOutputColumnDef { id: RICH_COL_TRANSFORM_RESOLVED, name: "transform_resolved", offset: RICH_OUT_OFF_TRANSFORM_RESOLVED, elem_bytes: 4, elements: 6, stride: 24 },
    RichOutputColumnDef { id: RICH_COL_BASELINE_Y, name: "baseline_y", offset: RICH_OUT_OFF_BASELINE_Y, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_LINE_START, name: "line_start", offset: RICH_OUT_OFF_LINE_START, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_LINE_COUNT, name: "line_count", offset: RICH_OUT_OFF_LINE_COUNT, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_SCROLL_W, name: "scroll_w", offset: RICH_OUT_OFF_SCROLL_W, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_SCROLL_H, name: "scroll_h", offset: RICH_OUT_OFF_SCROLL_H, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_FLAGS_OUT, name: "flags_out", offset: RICH_OUT_OFF_FLAGS_OUT, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_STICKY_INDEX, name: "sticky_index", offset: RICH_OUT_OFF_STICKY_INDEX, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_TRANSFORM_PCT_FLAGS, name: "transform_pct_flags", offset: RICH_OUT_OFF_TRANSFORM_PCT_FLAGS, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_CLIP_RESOLVED, name: "clip_resolved", offset: RICH_OUT_OFF_CLIP_RESOLVED, elem_bytes: 4, elements: 1, stride: 4 },
    RichOutputColumnDef { id: RICH_COL_EXTERNAL_NODE_ID, name: "external_node_id", offset: RICH_OUT_OFF_EXTERNAL_NODE_ID, elem_bytes: 4, elements: 1, stride: 4 },
];

const _: () = {
    assert!(core::mem::size_of::<RichOutputRow>() == RICH_OUTPUT_STRIDE_BYTES);
    assert!(core::mem::align_of::<RichOutputRow>() == 8);
    assert!(RICH_OUTPUT_STRIDE_BYTES == RICH_OUTPUT_STRIDE_WORDS * 4);
    assert!(RICH_OUTPUT_STRIDE_BYTES % 8 == 0);
    assert!(core::mem::offset_of!(RichOutputRow, paint_order_key) == RICH_OUT_OFF_PAINT_ORDER_KEY);
    assert!(core::mem::offset_of!(RichOutputRow, rect_border) == RICH_OUT_OFF_RECT_BORDER);
    assert!(core::mem::offset_of!(RichOutputRow, rect_content) == RICH_OUT_OFF_RECT_CONTENT);
    assert!(core::mem::offset_of!(RichOutputRow, rect_margin) == RICH_OUT_OFF_RECT_MARGIN);
    assert!(core::mem::offset_of!(RichOutputRow, clip_rect) == RICH_OUT_OFF_CLIP_RECT);
    assert!(core::mem::offset_of!(RichOutputRow, transform_resolved) == RICH_OUT_OFF_TRANSFORM_RESOLVED);
    assert!(core::mem::offset_of!(RichOutputRow, baseline_y) == RICH_OUT_OFF_BASELINE_Y);
    assert!(core::mem::offset_of!(RichOutputRow, line_start) == RICH_OUT_OFF_LINE_START);
    assert!(core::mem::offset_of!(RichOutputRow, line_count) == RICH_OUT_OFF_LINE_COUNT);
    assert!(core::mem::offset_of!(RichOutputRow, scroll_w) == RICH_OUT_OFF_SCROLL_W);
    assert!(core::mem::offset_of!(RichOutputRow, scroll_h) == RICH_OUT_OFF_SCROLL_H);
    assert!(core::mem::offset_of!(RichOutputRow, flags_out) == RICH_OUT_OFF_FLAGS_OUT);
    assert!(core::mem::offset_of!(RichOutputRow, sticky_index) == RICH_OUT_OFF_STICKY_INDEX);
    assert!(core::mem::offset_of!(RichOutputRow, transform_pct_flags) == RICH_OUT_OFF_TRANSFORM_PCT_FLAGS);
    assert!(core::mem::offset_of!(RichOutputRow, clip_resolved) == RICH_OUT_OFF_CLIP_RESOLVED);
    assert!(core::mem::offset_of!(RichOutputRow, external_node_id) == RICH_OUT_OFF_EXTERNAL_NODE_ID);
    assert!(core::mem::size_of::<RichLineRow>() == RICH_LINE_STRIDE_BYTES);
    assert!(core::mem::align_of::<RichLineRow>() == 4);
    assert!(RICH_LINE_STRIDE_BYTES % 8 == 0);
    assert!(core::mem::offset_of!(RichLineRow, node_row) == RICH_LINE_OFF_NODE_ROW);
    assert!(core::mem::offset_of!(RichLineRow, line_index) == RICH_LINE_OFF_LINE_INDEX);
    assert!(core::mem::offset_of!(RichLineRow, start_char) == RICH_LINE_OFF_START_CHAR);
    assert!(core::mem::offset_of!(RichLineRow, end_char) == RICH_LINE_OFF_END_CHAR);
    assert!(core::mem::offset_of!(RichLineRow, x) == RICH_LINE_OFF_X);
    assert!(core::mem::offset_of!(RichLineRow, y) == RICH_LINE_OFF_Y);
    assert!(core::mem::offset_of!(RichLineRow, w) == RICH_LINE_OFF_W);
    assert!(core::mem::offset_of!(RichLineRow, h) == RICH_LINE_OFF_H);
    assert!(core::mem::offset_of!(RichLineRow, baseline_y) == RICH_LINE_OFF_BASELINE_Y);
    assert!(core::mem::offset_of!(RichLineRow, flags) == RICH_LINE_OFF_FLAGS);
    assert!(RICH_LINE_OFF_FLAGS + 4 == RICH_LINE_STRIDE_BYTES);
    assert!(RICH_OUT_OFF_EXTERNAL_NODE_ID + 4 == RICH_OUTPUT_STRIDE_BYTES);
};

// ---------------------------------------------------------------------------
// 位掩码与哨兵
// ---------------------------------------------------------------------------

/// `flags_out` bit0：该节点被祖先 overflow clip 或视口裁剪（`clip_rect` 严格小于 border box）。
pub const FLAG_CLIPPED: u32 = 1 << 0;
/// `flags_out` bit1：`position: fixed`（fixed 布局）。
pub const FLAG_FIXED: u32 = 1 << 1;
/// `flags_out` bit2：sticky 节点（[`apply_sticky_rows`] 依 M1450 `sticky_index >= 0` 置位）。
pub const FLAG_STICKY: u32 = 1 << 2;
/// `flags_out` bit3：合成伪盒（::before / ::after 等）。
pub const FLAG_PSEUDO: u32 = 1 << 3;
/// `flags_out` bit4：文本被省略号截断。
pub const FLAG_ELLIPSIS: u32 = 1 << 4;
/// `flags_out` bit5：`display: none` 节点行。
pub const FLAG_DISPLAY_NONE: u32 = 1 << 5;
/// `flags_out` bit6：该元素建立 fixed 包含块（transform / filter 等）。
pub const FLAG_TRANSFORM_CB: u32 = 1 << 6;
/// `flags_out` bit7：transform 含百分比分量（摘要位，等价于 `transform_pct_flags != 0`）。
pub const FLAG_PCT_TRANSFORM: u32 = 1 << 7;
/// `flags_out` bit8：`baseline_y` 来自真实首基线（不是 CSS 几何回退）。
pub const FLAG_HAS_BASELINE: u32 = 1 << 8;
/// `flags_out` bit9：fixed 元素逃逸祖先 overflow clip，`clip_rect` 为有限视口交集（替代 ±Inf 哨兵）。
pub const FLAG_FIXED_CLIP_ESCAPED: u32 = 1 << 9;

/// `transform_pct_flags` bit0：`translate` 的 X 分量含百分比（已对 border box 宽解析）。
pub const TRANSFORM_PCT_TRANSLATE_X: u32 = 1 << 0;
/// `transform_pct_flags` bit1：`translate` 的 Y 分量含百分比（已对 border box 高解析）。
pub const TRANSFORM_PCT_TRANSLATE_Y: u32 = 1 << 1;
/// `transform_pct_flags` bit2：`scale` 的 X 分量含百分比。
pub const TRANSFORM_PCT_SCALE_X: u32 = 1 << 2;
/// `transform_pct_flags` bit3：`scale` 的 Y 分量含百分比。
pub const TRANSFORM_PCT_SCALE_Y: u32 = 1 << 3;
/// `transform_pct_flags` 已知位全集（未登记高位被清零）。
pub const TRANSFORM_PCT_MASK: u32 =
    TRANSFORM_PCT_TRANSLATE_X | TRANSFORM_PCT_TRANSLATE_Y | TRANSFORM_PCT_SCALE_X | TRANSFORM_PCT_SCALE_Y;

/// 行表 `flags` bit0：该节点首行（`line_index == 0`）。
pub const LINE_FLAG_FIRST: u32 = 1 << 0;
/// 行表 `flags` bit1：该节点末行。
pub const LINE_FLAG_LAST: u32 = 1 << 1;
/// 行表 `flags` bit2：该行以省略号截断（节点 `ellipsis` 置位时落在其末行）。
///
/// 置位行的 `[start_char, end_char)` 末字符槽（`end_char - 1`）是保留给 U+2026 `…`
/// 的虚拟占位槽：源文本只保留 `[start_char, end_char - 1)` 前缀（可为空），该槽不消费
/// 源文本字符；消费方应渲染 `源前缀 + "…"`，`end_char` 之后仍可能有未显示的源文本。
pub const LINE_FLAG_ELLIPSIS: u32 = 1 << 2;
/// M271 行表 `flags` bit3：该行参与 CSS Text 3 §7.3 `text-align: justify` 的等额空格拉伸
/// （软折行收尾的非段落末行；行宽 `w` 为对齐盒宽，空格字形带 justify extra）。
pub const LINE_FLAG_JUSTIFY: u32 = 1 << 3;
/// M271 行表 `flags` bit4：该行在软折行行尾把 U+00AD 软连字符显形为 U+002D 连字符
/// （行宽 `w` 已含 provider 实测的连字符 advance；行区间末字符槽是源 U+00AD 槽位）。
pub const LINE_FLAG_SOFT_HYPHEN: u32 = 1 << 4;

/// `sticky_index` 无 sticky 行哨兵（非 sticky 节点）。
pub const RICH_STICKY_INDEX_NONE: i32 = -1;
/// `clip_resolved` 无 resolved clip 几何哨兵（`u32::MAX`）。
pub const RICH_CLIP_RESOLVED_NONE: u32 = u32::MAX;

/// 输出浮点净化上界（与 M1450 sticky 的 `±1e30` 口径一致，远低于 `f32::MAX`）。
const RICH_COORD_LIMIT: f32 = 1.0e30;

/// 无 transform 时的单位仿射矩阵 `[a, b, c, d, e, f]`。
const IDENTITY_TRANSFORM: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

// ---------------------------------------------------------------------------
// 打包行结构
// ---------------------------------------------------------------------------

/// ABI v2 每节点富输出列（`#[repr(C)]`，136 字节 = 34×u32 字）。
///
/// 字段顺序即字节顺序（u64 表头在行首保证 8 字节对齐，其余为 4 字节对齐列，无隐式填充）；
/// 字节偏移常量见 `RICH_OUT_OFF_*`，列目录见 [`RICH_OUTPUT_COLUMN_DIRECTORY`]。
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RichOutputRow {
    /// `(z_index, 树序)` 排序键，见 [`paint_order_key`]。
    pub paint_order_key: u64,
    /// 边框盒 `[x, y, w, h]`（f32×4）。
    pub rect_border: [f32; 4],
    /// 内容盒 `[x, y, w, h]`（f32×4）。
    pub rect_content: [f32; 4],
    /// 外边距盒 `[x, y, w, h]`（auto 边距已解析；sticky 桥后 sticky 节点为位移后的 margin box）。
    pub rect_margin: [f32; 4],
    /// 祖先 overflow 交集（fixed 逃逸后为有限视口交集）`[x, y, w, h]`；空交集为 `w = h = 0`。
    pub clip_rect: [f32; 4],
    /// 本地 2D 仿射矩阵 `[a, b, c, d, e, f]`（world 累乘在渲染层做；非有限分量回退单位矩阵）。
    pub transform_resolved: [f32; 6],
    /// 首基线 y（真实行基线，或 CSS 真实几何边回退；见 [`resolve_baseline_y`]）。
    pub baseline_y: f32,
    /// 行表起始行号（`RichOutputTables::lines` 下标）。
    pub line_start: u32,
    /// 行表行数（该节点行盒个数）。
    pub line_count: u32,
    /// scroll 宽（内容可滚动溢出尺寸，>= 0）。
    pub scroll_w: f32,
    /// scroll 高（>= 0）。
    pub scroll_h: f32,
    /// [`FLAG_CLIPPED`] 等位掩码。
    pub flags_out: u32,
    /// sticky 表行号或 [`RICH_STICKY_INDEX_NONE`]。
    pub sticky_index: i32,
    /// [`TRANSFORM_PCT_TRANSLATE_X`] 等百分比已应用位掩码（未登记高位清零）。
    pub transform_pct_flags: u32,
    /// resolved clip 几何表下标或 [`RICH_CLIP_RESOLVED_NONE`]。
    pub clip_resolved: u32,
    /// 外部节点 id（回映射）。
    pub external_node_id: u32,
}

impl RichOutputRow {
    /// 是否包含指定标志位（全部位都在 `flags_out` 中）。
    pub fn has_flag(&self, flag: u32) -> bool {
        (self.flags_out & flag) == flag
    }

    /// 所有 f32 列是否有限。
    pub fn all_finite(&self) -> bool {
        self.rect_border.iter().all(|v| v.is_finite())
            && self.rect_content.iter().all(|v| v.is_finite())
            && self.rect_margin.iter().all(|v| v.is_finite())
            && self.clip_rect.iter().all(|v| v.is_finite())
            && self.transform_resolved.iter().all(|v| v.is_finite())
            && self.baseline_y.is_finite()
            && self.scroll_w.is_finite()
            && self.scroll_h.is_finite()
    }

    /// 小端打包字节（[`RICH_OUTPUT_STRIDE_BYTES`] 字节，按 `RICH_OUT_OFF_*` 偏移写出）。
    pub fn to_le_bytes(&self) -> [u8; RICH_OUTPUT_STRIDE_BYTES] {
        let mut out = [0u8; RICH_OUTPUT_STRIDE_BYTES];
        write_row_le(self, &mut out);
        out
    }
}

/// ABI v2 行表一行（`#[repr(C)]`，40 字节 = 10 个 u32/f32 字；已是 8 字节倍数，无需 pad 字）。
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RichLineRow {
    /// 所属节点行号（`RichOutputTables::rows` 下标）。
    pub node_row: u32,
    /// 节点内行号（0 起）。
    pub line_index: u32,
    /// 行首字符偏移（相对节点文本）。
    pub start_char: u32,
    /// 行尾字符偏移（不含）。`LINE_FLAG_ELLIPSIS` 置位时末字符槽（`end_char - 1`）是
    /// U+2026 `…` 的虚拟占位槽，实际源文本前缀为 `[start_char, end_char - 1)`。
    pub end_char: u32,
    /// 行盒左缘 x。
    pub x: f32,
    /// 行盒上缘 y。
    pub y: f32,
    /// 行盒宽（>= 0）。
    pub w: f32,
    /// 行盒高（>= 0；真实测量行盒高，缺失时按真实基线步长推导或 0）。
    pub h: f32,
    /// 行基线 y（与 [`LineBox::baseline`] 逐位一致）。
    pub baseline_y: f32,
    /// [`LINE_FLAG_FIRST`] / [`LINE_FLAG_LAST`] / [`LINE_FLAG_ELLIPSIS`] 位掩码。
    pub flags: u32,
}

impl RichLineRow {
    /// 是否包含指定标志位。
    pub fn has_flag(&self, flag: u32) -> bool {
        (self.flags & flag) == flag
    }

    /// 所有 f32 列是否有限。
    pub fn all_finite(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.w.is_finite()
            && self.h.is_finite()
            && self.baseline_y.is_finite()
    }

    /// 小端打包字节（[`RICH_LINE_STRIDE_BYTES`] 字节，按 `RICH_LINE_OFF_*` 偏移写出）。
    pub fn to_le_bytes(&self) -> [u8; RICH_LINE_STRIDE_BYTES] {
        let mut out = [0u8; RICH_LINE_STRIDE_BYTES];
        write_line_le(self, &mut out);
        out
    }
}

// ---------------------------------------------------------------------------
// 表容器
// ---------------------------------------------------------------------------

/// 富输出三张表：节点行表、行表、M1450 sticky 表（sticky 表由 [`apply_sticky_rows`] 桥接填充）。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RichOutputTables {
    /// 每存活节点（含合成伪盒）一行。
    pub rows: Vec<RichOutputRow>,
    /// 断行表（每行盒一行，顺序与 `rows[i].line_start/line_count` 对应）。
    pub lines: Vec<RichLineRow>,
    /// M1450 sticky 紧凑表（仅 sticky 节点；`rows[i].sticky_index` 为其行号或 -1）。
    pub sticky_rows: Vec<StickyOutputRow>,
}

impl RichOutputTables {
    /// 节点行表固定列目录（静态视图）。
    pub fn column_directory() -> &'static [RichOutputColumnDef; RICH_OUTPUT_COLUMN_COUNT] {
        &RICH_OUTPUT_COLUMN_DIRECTORY
    }

    /// 单行字表头读取辅助（测试/宿主用）：返回 `(magic, version, stride, count, kind, column_count)`。
    pub fn parse_le_header(bytes: &[u8]) -> Option<(u32, u32, u32, u32, u32, u32)> {
        if bytes.len() < RICH_HEADER_BYTES {
            return None;
        }
        let read = |off: usize| {
            let mut raw = [0u8; 4];
            raw.copy_from_slice(&bytes[off..off + 4]);
            u32::from_le_bytes(raw)
        };
        Some((
            read(RICH_HEADER_OFF_MAGIC),
            read(RICH_HEADER_OFF_VERSION),
            read(RICH_HEADER_OFF_STRIDE),
            read(RICH_HEADER_OFF_COUNT),
            read(RICH_HEADER_OFF_KIND),
            read(RICH_HEADER_OFF_COLUMN_COUNT),
        ))
    }

    /// 节点行表 → 小端字节：32 字节头 + `rows.len() * 136` 字节连续行记录。
    pub fn to_le_bytes(&self) -> Vec<u8> {
        let count = self.rows.len();
        let mut out = Vec::with_capacity(RICH_HEADER_BYTES + count * RICH_OUTPUT_STRIDE_BYTES);
        write_header(
            &mut out,
            RICH_OUTPUT_MAGIC,
            RICH_OUTPUT_STRIDE_BYTES,
            count,
            RICH_OUTPUT_KIND_ROWS,
            RICH_OUTPUT_COLUMN_COUNT,
        );
        for row in &self.rows {
            out.extend_from_slice(&row.to_le_bytes());
        }
        out
    }

    /// 行表 → 小端字节：32 字节头 + `lines.len() * 40` 字节连续行记录。
    pub fn lines_to_le_bytes(&self) -> Vec<u8> {
        let count = self.lines.len();
        let mut out = Vec::with_capacity(RICH_HEADER_BYTES + count * RICH_LINE_STRIDE_BYTES);
        write_header(
            &mut out,
            RICH_LINES_MAGIC,
            RICH_LINE_STRIDE_BYTES,
            count,
            RICH_OUTPUT_KIND_LINES,
            RICH_LINE_COLUMN_COUNT,
        );
        for line in &self.lines {
            out.extend_from_slice(&line.to_le_bytes());
        }
        out
    }
}

// ---------------------------------------------------------------------------
// 输入类型与错误
// ---------------------------------------------------------------------------

/// 基线回退上下文：由真实布局几何盒边构造（见 [`BaselineContext::from_boxes`]）。
///
/// 仅在引擎没有真实行盒基线时使用；各回退值都是布局输出的真实盒边，绝不由字号推导。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BaselineContext {
    /// 该盒是否 `display: inline-block`（CSS 2.1 inline-block 基线规则：无行盒或 overflow 非 visible 时基线取底 margin 边）。
    pub is_inline_block: bool,
    /// 计算样式 `overflow` 是否 `visible`（非 visible 时块盒以底 border 边回退）。
    pub overflow_visible: bool,
    /// 内容盒底边 y（`content[1] + content[3]`）。
    pub content_bottom: f32,
    /// 边框盒底边 y（`border[1] + border[3]`）。
    pub border_bottom: f32,
    /// 外边距盒底边 y（`margin[1] + margin[3]`）。
    pub margin_bottom: f32,
}

impl BaselineContext {
    /// 由真实内容盒 / 边框盒 / 外边距盒几何构造回退上下文。
    pub fn from_boxes(
        content: [f32; 4],
        border: [f32; 4],
        margin: [f32; 4],
        is_inline_block: bool,
        overflow_visible: bool,
    ) -> Self {
        Self {
            is_inline_block,
            overflow_visible,
            content_bottom: content[1] + content[3],
            border_bottom: border[1] + border[3],
            margin_bottom: margin[1] + margin[3],
        }
    }
}

/// 行盒几何度量（真实测量值，来自引擎 `FontMetrics` / `TextMetrics` 的
/// `line_ascent` 与 `line_box_height`，分别表示行盒顶到基线的距离与行盒高度）。
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LineMetricsHint {
    /// 行盒顶到基线的距离（真实测量；`None` 时退化为 `line_box_height` 或按相邻基线步长推导）。
    pub line_ascent: Option<f32>,
    /// 行盒高度（真实测量；`None` 时按相邻真实基线步长推导，单行无测量为 0）。
    pub line_box_height: Option<f32>,
}

/// 单个节点的富输出输入：真实引擎 [`BoxRecord`] + 调用方已解析的真实几何/样式事实。
#[derive(Clone)]
pub struct RichNodeInput<'a> {
    /// 真实布局引擎结果（border rect、content rect、行盒表 [`LineBox`]）。
    pub record: &'a BoxRecord,
    /// 父节点行号（`None` = 根；任意无环父链均可，不要求父在子前）。
    pub parent_index: Option<usize>,
    /// 已解析 auto 边距后的 margin box `[x, y, w, h]`（sticky 桥前为静态值）。
    pub margin_box: [f32; 4],
    /// 该节点对后代施加的 overflow clip 矩形（`Some` 当且仅当 `overflow != visible`；padding box 由调用方解析）。
    pub overflow_clip_rect: Option<[f32; 4]>,
    /// 外部节点 id。
    pub external_node_id: u32,
    /// 解析后的 z-index（`auto` = 0）。
    pub z_index: i32,
    /// `position: fixed`（真实样式事实）。
    pub is_fixed: bool,
    /// 合成伪盒（::before / ::after）。
    pub is_pseudo: bool,
    /// 文本以省略号截断（节点级；末行带 [`LINE_FLAG_ELLIPSIS`]）。
    pub ellipsis: bool,
    /// `display: none`。
    pub display_none: bool,
    /// 建立 fixed 包含块（transform / filter 等非 none）。
    pub transform_cb: bool,
    /// 已解析本地 2D 仿射矩阵 `[a, b, c, d, e, f]`（百分比由调用方按 border box 解析）。
    pub transform_resolved: [f32; 6],
    /// transform 百分比已应用明细位（[`TRANSFORM_PCT_TRANSLATE_X`] 等）。
    pub transform_pct_flags: u32,
    /// resolved clip 几何表下标（[`RICH_CLIP_RESOLVED_NONE`] = 无）。
    pub clip_resolved: u32,
    /// 真实 scroll 宽（内容可滚动溢出尺寸）。
    pub scroll_w: f32,
    /// 真实 scroll 高。
    pub scroll_h: f32,
    /// 真实首基线（`None` 时自动取 `record.lines[0].baseline`；两者都无才走 CSS 几何回退）。
    pub first_baseline: Option<f32>,
    /// 无真实基线时的 CSS 几何回退上下文。
    pub baseline_context: BaselineContext,
    /// 行盒几何度量（真实测量值）。
    pub line_metrics: LineMetricsHint,
}

/// [`build_rich_output`] 的构建输入。
pub struct RichOutputBuildInput<'a, 'b> {
    /// 视口矩形 `[0, 0, viewport_w, viewport_h]`（或调用方平移后的视口）。
    pub viewport_rect: [f32; 4],
    /// 节点输入（行号 = 树序 = 输出行号）。
    pub nodes: &'b [RichNodeInput<'a>],
}

/// 富输出构建/桥接错误（结构化、不 panic、不做部分输出）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RichOutputError {
    /// `parent_index >= nodes.len()`。
    ParentOutOfRange { node_index: usize, parent_index: usize },
    /// 父链存在环（父链自指或互相引用）。
    ParentNotBeforeChild { node_index: usize, parent_index: usize },
    /// sticky 解输出长度与节点行数不一致。
    StickyLengthMismatch { node_rows: usize, sticky_index_len: usize, margin_boxes_len: usize },
    /// sticky 行的 `node_index` 越界。
    StickyRowOutOfRange { sticky_slot: usize, node_index: u32 },
    /// sticky 行缺失 `STICKY_FLAG_IS_STICKY`。
    StickyRowFlagMissing { node_index: u32 },
    /// 节点 `sticky_index` 越界（不是 -1 且不在 sticky 表范围内）。
    StickyIndexOutOfRange { node_index: usize, sticky_index: i32 },
    /// 节点 `sticky_index` 与 sticky 行的 `node_index` 双向映射不一致。
    StickyRowNodeMismatch { node_index: usize, sticky_index: i32, row_node_index: u32 },
}

impl core::fmt::Display for RichOutputError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            RichOutputError::ParentOutOfRange { node_index, parent_index } => {
                write!(f, "rich output node {node_index} references parent {parent_index} out of range")
            }
            RichOutputError::ParentNotBeforeChild { node_index, parent_index } => {
                write!(f, "rich output node {node_index} parent chain cycles through {parent_index}")
            }
            RichOutputError::StickyLengthMismatch { node_rows, sticky_index_len, margin_boxes_len } => {
                write!(
                    f,
                    "sticky solution length mismatch: rows {node_rows}, sticky_index {sticky_index_len}, margin_boxes {margin_boxes_len}"
                )
            }
            RichOutputError::StickyRowOutOfRange { sticky_slot, node_index } => {
                write!(f, "sticky row {sticky_slot} references node {node_index} out of range")
            }
            RichOutputError::StickyRowFlagMissing { node_index } => {
                write!(f, "sticky row for node {node_index} is missing STICKY_FLAG_IS_STICKY")
            }
            RichOutputError::StickyIndexOutOfRange { node_index, sticky_index } => {
                write!(f, "node {node_index} has sticky_index {sticky_index} out of range")
            }
            RichOutputError::StickyRowNodeMismatch { node_index, sticky_index, row_node_index } => {
                write!(
                    f,
                    "node {node_index} sticky_index {sticky_index} points at sticky row for node {row_node_index}"
                )
            }
        }
    }
}

impl std::error::Error for RichOutputError {}

// ---------------------------------------------------------------------------
// 净化与矩形交集
// ---------------------------------------------------------------------------

/// 有限有界标量：非有限回退 `fallback`，有限值夹到 `±RICH_COORD_LIMIT`，`-0.0` 归一为 `0.0`。
#[inline]
fn finite_bounded(value: f32, fallback: f32) -> f32 {
    if value.is_finite() {
        let clamped = value.clamp(-RICH_COORD_LIMIT, RICH_COORD_LIMIT);
        if clamped == 0.0 {
            0.0
        } else {
            clamped
        }
    } else if fallback == 0.0 {
        0.0
    } else {
        fallback
    }
}

/// 矩形净化：x/y 有限有界（非有限按 0），w/h 有限有界后夹到 `>= 0`。
#[inline]
fn sanitize_rect(rect: [f32; 4]) -> [f32; 4] {
    [
        finite_bounded(rect[0], 0.0),
        finite_bounded(rect[1], 0.0),
        finite_bounded(rect[2], 0.0).max(0.0),
        finite_bounded(rect[3], 0.0).max(0.0),
    ]
}

/// 仿射矩阵净化：非有限分量回退到单位矩阵对应分量。
fn sanitize_transform(matrix: [f32; 6]) -> [f32; 6] {
    let mut out = IDENTITY_TRANSFORM;
    let mut i = 0;
    while i < 6 {
        out[i] = finite_bounded(matrix[i], IDENTITY_TRANSFORM[i]);
        i += 1;
    }
    out
}

#[inline]
fn rect_right(rect: &[f32; 4]) -> f32 {
    rect[0] + rect[2]
}

#[inline]
fn rect_bottom(rect: &[f32; 4]) -> f32 {
    rect[1] + rect[3]
}

/// `outer` 是否完整包含 `inner`（闭矩形，边相接算包含）。
#[inline]
fn rect_contains(outer: &[f32; 4], inner: &[f32; 4]) -> bool {
    outer[0] <= inner[0]
        && outer[1] <= inner[1]
        && rect_right(outer) >= rect_right(inner)
        && rect_bottom(outer) >= rect_bottom(inner)
}

/// 两矩形交集：`left = max(x)`、`top = max(y)`、`right = min(right)`、`bottom = min(bottom)`，
/// 宽高 `max(0, right - left)` / `max(0, bottom - top)` 夹到 `>= 0`（空交集 `w = h = 0`，
/// x/y 停在交点上界 `max(left)` / `max(top)`）。包含关系快速路径保留原值以避免浮点噪声。
pub fn intersect_rects(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    let a = sanitize_rect(a);
    let b = sanitize_rect(b);
    intersect_sanitized(a, b)
}

fn intersect_sanitized(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    if rect_contains(&a, &b) {
        return b;
    }
    if rect_contains(&b, &a) {
        return a;
    }
    let left = a[0].max(b[0]);
    let top = a[1].max(b[1]);
    let right = rect_right(&a).min(rect_right(&b));
    let bottom = rect_bottom(&a).min(rect_bottom(&b));
    let w = if right > left { right - left } else { 0.0 };
    let h = if bottom > top { bottom - top } else { 0.0 };
    sanitize_rect([left, top, w, h])
}

/// 以第一参数 `a` 为基准的交集 + 「是否收缩了 `a`」标志。
/// `b` 完整包含 `a` 时返回 `(a, false)`（原值逐位保留，不产生浮点噪声）；否则返回交集并置 `true`。
fn intersect_rects_flagged(a: [f32; 4], b: [f32; 4]) -> ([f32; 4], bool) {
    let a = sanitize_rect(a);
    let b = sanitize_rect(b);
    if rect_contains(&b, &a) {
        return (a, false);
    }
    if rect_contains(&a, &b) {
        return (b, true);
    }
    let left = a[0].max(b[0]);
    let top = a[1].max(b[1]);
    let right = rect_right(&a).min(rect_right(&b));
    let bottom = rect_bottom(&a).min(rect_bottom(&b));
    let w = if right > left { right - left } else { 0.0 };
    let h = if bottom > top { bottom - top } else { 0.0 };
    (sanitize_rect([left, top, w, h]), true)
}

// ---------------------------------------------------------------------------
// clip_rect：祖先 overflow 交集 + fixed 有限视口逃逸
// ---------------------------------------------------------------------------

/// 节点在父链 clip 求解中的输入。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ClipTreeNode {
    /// 父节点行号（`None` = 根；父可在子之后，无环即可）。
    pub parent_index: Option<usize>,
    /// 该节点自身的边框盒 `[x, y, w, h]`（被裁剪对象）。
    pub border_box: [f32; 4],
    /// 该节点对后代施加的 overflow clip 矩形（`Some` 当 `overflow != visible`）。
    pub overflow_clip_rect: Option<[f32; 4]>,
    /// `position: fixed`：逃逸祖先 overflow clip，仅受视口约束。
    pub fixed_position: bool,
}

/// 单个节点的 clip 求解结果。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ClipResolution {
    /// `border_box ∩ 祖先 overflow 交集 ∩ 视口`（fixed 时跳过祖先 overflow 交集）。
    pub clip_rect: [f32; 4],
    /// [`FLAG_CLIPPED`] / [`FLAG_FIXED`] / [`FLAG_FIXED_CLIP_ESCAPED`] 位掩码。
    pub flags: u32,
}

/// 纯函数：把单个节点的 border box 与祖先 overflow clip / 视口求交。
///
/// - `fixed_position == true`：按 CSS（CSS 2.1 §11.1.1 / CSS Overflow 3）fixed 元素不被祖先
///   overflow 裁剪，忽略 `overflow_clip_rect`，仅与 `viewport_rect` 求交；蓝图的「fixed 逃逸哨兵」
///   在此刻意用**有限视口矩形 + [`FLAG_FIXED_CLIP_ESCAPED`]** 表达，输出恒有限（无 ±Inf/NaN）；
/// - `fixed_position == false`：`overflow_clip_rect`（祖先 overflow 交集，`None` 表示无祖先裁剪）
///   与 `viewport_rect` 求交后再与 `border_box` 求交；
/// - 空交集返回 `w = h = 0`（x/y 停在交点上界）。
pub fn compute_clip_rect(
    border_box: [f32; 4],
    overflow_clip_rect: Option<[f32; 4]>,
    fixed_position: bool,
    viewport_rect: [f32; 4],
) -> [f32; 4] {
    let viewport = sanitize_rect(viewport_rect);
    let border = sanitize_rect(border_box);
    let effective = if fixed_position {
        viewport
    } else {
        match overflow_clip_rect {
            Some(clip) => intersect_rects(clip, viewport),
            None => viewport,
        }
    };
    intersect_rects(border, effective)
}

/// 迭代记忆化求解每节点祖先 overflow clip 交集（O(n) 均摊，纯迭代、无递归）。
///
/// 契约与算法：
/// - 行号即节点下标；`parent_index = None` 为根（允许森林）；父索引允许出现在子之后，
///   只要无环；
/// - 每个节点的「输入裁剪区」`incoming[i]`：
///   - 根：`viewport`；
///   - 非根且自身 `fixed_position`：`viewport`（逃逸祖先 overflow clip，符合 CSS）；
///   - 非根：`incoming[parent]`，若父节点 `overflow_clip_rect = Some(c)` 再与 `sanitize(c)` 求交；
/// - `clip_rect = border_box ∩ incoming[i]`（见 [`intersect_rects_flagged`]，`border_box` 完整被包含时
///   保留原值逐位不变）；
/// - `flags`：[`FLAG_FIXED`] + [`FLAG_FIXED_CLIP_ESCAPED`] 只要 `fixed_position`；
///   [`FLAG_CLIPPED`] 当交集收缩了 border box（含空交集 `w = h = 0`）；
/// - 记忆化：每个未解析节点沿父链上溯收集路径直到命中已解析祖先或根，再逆序回填整条路径；
///   每条边最多走两次，故整体 O(n)。父索引越界返回 [`RichOutputError::ParentOutOfRange`]，
///   父链成环返回 [`RichOutputError::ParentNotBeforeChild`]。
pub fn compute_ancestor_clip_rects(
    nodes: &[ClipTreeNode],
    viewport_rect: [f32; 4],
) -> Result<Vec<ClipResolution>, RichOutputError> {
    let count = nodes.len();
    let viewport = sanitize_rect(viewport_rect);
    let mut incoming: Vec<Option<[f32; 4]>> = vec![None; count];
    let mut resolved: Vec<Option<ClipResolution>> = vec![None; count];
    let mut mark: Vec<u32> = vec![0; count];
    let mut stamp: u32 = 0;
    let mut path: Vec<usize> = Vec::new();
    for start in 0..count {
        if resolved[start].is_some() {
            continue;
        }
        stamp = stamp.wrapping_add(1);
        if stamp == 0 {
            mark.fill(0);
            stamp = 1;
        }
        path.clear();
        let mut current = start;
        loop {
            if resolved[current].is_some() {
                break;
            }
            if mark[current] == stamp {
                let parent = nodes[current].parent_index.unwrap_or(current);
                return Err(RichOutputError::ParentNotBeforeChild { node_index: current, parent_index: parent });
            }
            mark[current] = stamp;
            path.push(current);
            match nodes[current].parent_index {
                None => break,
                Some(parent) => {
                    if parent >= count {
                        return Err(RichOutputError::ParentOutOfRange { node_index: current, parent_index: parent });
                    }
                    current = parent;
                }
            }
        }
        for &index in path.iter().rev() {
            let node = &nodes[index];
            let node_incoming = match node.parent_index {
                None => viewport,
                Some(parent) => {
                    let parent_in = incoming[parent].unwrap_or(viewport);
                    if node.fixed_position {
                        viewport
                    } else {
                        match nodes[parent].overflow_clip_rect {
                            Some(clip) => intersect_sanitized(parent_in, sanitize_rect(clip)),
                            None => parent_in,
                        }
                    }
                }
            };
            incoming[index] = Some(node_incoming);
            let border = sanitize_rect(node.border_box);
            let (clip_rect, clipped) = intersect_rects_flagged(border, node_incoming);
            let mut flags = 0u32;
            if node.fixed_position {
                flags |= FLAG_FIXED | FLAG_FIXED_CLIP_ESCAPED;
            }
            if clipped {
                flags |= FLAG_CLIPPED;
            }
            resolved[index] = Some(ClipResolution { clip_rect, flags });
        }
    }
    Ok(resolved.into_iter().map(|entry| entry.unwrap_or(ClipResolution { clip_rect: [0.0; 4], flags: 0 })).collect())
}

// ---------------------------------------------------------------------------
// baseline_y：真实首基线 + CSS 几何边回退
// ---------------------------------------------------------------------------

/// 解析基线 y 与「是否真实基线」标志。
///
/// 规则（全部以真实引擎数据为输入，绝不按字号比例估算）：
/// 1. `real_first_baseline` 为有限 `Some(v)` → 原样返回 `(v, true)`（调用方置 [`FLAG_HAS_BASELINE`]）；
/// 2. 否则无行盒（或真实值非有限）按 CSS 真实几何边回退，返回 `(y, false)`：
///    - `is_inline_block`（`display: inline-block`）：CSS 2.1 inline-block 基线规则 —— 无 in-flow 行盒
///      （或 overflow 计算值非 visible）时基线是**底 margin 边** `context.margin_bottom`；
///    - 非 inline-block 且 `overflow_visible == false`（overflow 裁剪的块盒）：**底 border 边**
///      `context.border_bottom`；
///    - 其余块容器：**底 content 边** `context.content_bottom`。
/// 非有限回退值按 0 净化，输出恒有限。
pub fn resolve_baseline_y(real_first_baseline: Option<f32>, context: &BaselineContext) -> (f32, bool) {
    if let Some(value) = real_first_baseline {
        if value.is_finite() {
            return (finite_bounded(value, 0.0), true);
        }
    }
    let fallback = if context.is_inline_block {
        context.margin_bottom
    } else if !context.overflow_visible {
        context.border_bottom
    } else {
        context.content_bottom
    };
    (finite_bounded(fallback, 0.0), false)
}

// ---------------------------------------------------------------------------
// paint_order_key
// ---------------------------------------------------------------------------

/// `(z_index, 树序)` 升序排序键：高 32 位为有符号偏置 z-index（保序映射到 u32），
/// 低 32 位为树序（行号）。
pub fn paint_order_key(z_index: i32, tree_order: u32) -> u64 {
    let biased = ((z_index as i64 + 0x8000_0000i64) as u64) & 0xFFFF_FFFF;
    (biased << 32) | tree_order as u64
}

/// 从 [`paint_order_key`] 还原 z-index。
pub fn paint_order_key_z_index(key: u64) -> i32 {
    let biased = (key >> 32) as i64;
    (biased - 0x8000_0000i64) as i32
}

/// 从 [`paint_order_key`] 还原树序。
pub fn paint_order_key_tree_order(key: u64) -> u32 {
    key as u32
}

// ---------------------------------------------------------------------------
// 构建
// ---------------------------------------------------------------------------

#[inline]
fn usize_to_u32(value: usize) -> u32 {
    match u32::try_from(value) {
        Ok(v) => v,
        Err(_) => u32::MAX,
    }
}

/// 单行行盒高度：优先真实测量 `line_box_height`；缺失时用相邻真实基线步长（下一条优先，
/// 末行取上一条），单行且无测量时为 0（不估算）。
fn line_height_for(lines: &[LineBox], index: usize, hint: LineMetricsHint) -> f32 {
    if let Some(height) = hint.line_box_height {
        if height.is_finite() && height >= 0.0 {
            return finite_bounded(height, 0.0).max(0.0);
        }
    }
    if index + 1 < lines.len() {
        let delta = lines[index + 1].baseline - lines[index].baseline;
        if delta.is_finite() && delta > 0.0 {
            return finite_bounded(delta, 0.0);
        }
    }
    if index > 0 {
        let delta = lines[index].baseline - lines[index - 1].baseline;
        if delta.is_finite() && delta > 0.0 {
            return finite_bounded(delta, 0.0);
        }
    }
    0.0
}

/// 行盒顶到基线的距离：优先真实测量 `line_ascent`；缺失时基线落在行盒底边（取行盒高度）。
fn line_ascent_for(hint: LineMetricsHint, height: f32) -> f32 {
    match hint.line_ascent {
        Some(ascent) if ascent.is_finite() && ascent >= 0.0 => finite_bounded(ascent, 0.0),
        _ => height,
    }
}

/// 由真实 [`BoxRecord`]（含 [`LineBox`] 行盒表）构建 ABI v2 富输出三表。
///
/// - 每输入节点一行（含调用方合成的伪盒；`display: none` 通过 `display_none` 输入标记为
///   [`FLAG_DISPLAY_NONE`] 行）；行号 = 树序 = `paint_order_key` 低 32 位；
/// - `rect_border` / `rect_content` 直接来自 `record.rect` / `record.content`；
///   `rect_margin` 来自已解析 auto 边距后的 `margin_box`；
/// - `clip_rect` / `FLAG_CLIPPED` / `FLAG_FIXED` / `FLAG_FIXED_CLIP_ESCAPED` 由
///   [`compute_ancestor_clip_rects`] 迭代记忆化父链求解（O(n) 均摊，纯迭代无递归）；
/// - `baseline_y`：`first_baseline` 有限值优先，否则 `record.lines[0].baseline`（真实首基线）；
///   都没有则走 [`resolve_baseline_y`] 的 CSS 几何边回退；
/// - 行表逐行盒生成 [`RichLineRow`]，`x/y/w/h/baseline_y` 由真实行盒与行度量求出，
///   `line_start` / `line_count` 指回行表；`ellipsis` 节点末行带 [`LINE_FLAG_ELLIPSIS`]；
/// - 所有浮点输出净化为有限有界值（非有限几何按 0，transform 非有限分量回退单位矩阵，
///   scroll 宽高与盒宽高夹到 `>= 0`）；
/// - sticky 列初始为 [`RICH_STICKY_INDEX_NONE`] 且不置 [`FLAG_STICKY`]，由 [`apply_sticky_rows`] 桥接填充。
pub fn build_rich_output(input: RichOutputBuildInput<'_, '_>) -> Result<RichOutputTables, RichOutputError> {
    let nodes = input.nodes;
    let count = nodes.len();
    let clip_nodes: Vec<ClipTreeNode> = nodes
        .iter()
        .map(|node| ClipTreeNode {
            parent_index: node.parent_index,
            border_box: node.record.rect,
            overflow_clip_rect: node.overflow_clip_rect,
            fixed_position: node.is_fixed,
        })
        .collect();
    let clips = compute_ancestor_clip_rects(&clip_nodes, input.viewport_rect)?;
    let mut rows: Vec<RichOutputRow> = Vec::with_capacity(count);
    let mut lines: Vec<RichLineRow> = Vec::new();
    for (index, node) in nodes.iter().enumerate() {
        let record = node.record;
        let rect_border = sanitize_rect(record.rect);
        let rect_content = sanitize_rect(record.content);
        let rect_margin = sanitize_rect(node.margin_box);
        let clip = clips[index];
        let mut flags = clip.flags;
        if node.is_pseudo {
            flags |= FLAG_PSEUDO;
        }
        if node.ellipsis {
            flags |= FLAG_ELLIPSIS;
        }
        if node.display_none {
            flags |= FLAG_DISPLAY_NONE;
        }
        if node.transform_cb {
            flags |= FLAG_TRANSFORM_CB;
        }
        let transform_pct_flags = node.transform_pct_flags & TRANSFORM_PCT_MASK;
        if transform_pct_flags != 0 {
            flags |= FLAG_PCT_TRANSFORM;
        }
        let real_baseline = node
            .first_baseline
            .filter(|value| value.is_finite())
            .or_else(|| record.lines.first().map(|line| line.baseline).filter(|value| value.is_finite()));
        let (baseline_y, has_real_baseline) = resolve_baseline_y(real_baseline, &node.baseline_context);
        if has_real_baseline {
            flags |= FLAG_HAS_BASELINE;
        }
        let line_start = usize_to_u32(lines.len());
        let line_count = usize_to_u32(record.lines.len());
        let row_index = usize_to_u32(index);
        for (line_index, line) in record.lines.iter().enumerate() {
            let height = line_height_for(&record.lines, line_index, node.line_metrics);
            let ascent = line_ascent_for(node.line_metrics, height);
            let baseline = finite_bounded(line.baseline, 0.0);
            let mut line_flags = 0u32;
            if line_index == 0 {
                line_flags |= LINE_FLAG_FIRST;
            }
            if line_index + 1 == record.lines.len() {
                line_flags |= LINE_FLAG_LAST;
                if node.ellipsis {
                    line_flags |= LINE_FLAG_ELLIPSIS;
                }
            }
            if line.justify_extra > 0.0 {
                line_flags |= LINE_FLAG_JUSTIFY;
            }
            if line.soft_hyphen.is_some() {
                line_flags |= LINE_FLAG_SOFT_HYPHEN;
            }
            lines.push(RichLineRow {
                node_row: row_index,
                line_index: usize_to_u32(line_index),
                start_char: usize_to_u32(line.start),
                end_char: usize_to_u32(line.end),
                x: finite_bounded(line.x, 0.0),
                y: finite_bounded(baseline - ascent, 0.0),
                w: finite_bounded(line.width, 0.0).max(0.0),
                h: height,
                baseline_y: baseline,
                flags: line_flags,
            });
        }
        rows.push(RichOutputRow {
            paint_order_key: paint_order_key(node.z_index, row_index),
            rect_border,
            rect_content,
            rect_margin,
            clip_rect: clip.clip_rect,
            transform_resolved: sanitize_transform(node.transform_resolved),
            baseline_y,
            line_start,
            line_count,
            scroll_w: finite_bounded(node.scroll_w, 0.0).max(0.0),
            scroll_h: finite_bounded(node.scroll_h, 0.0).max(0.0),
            flags_out: flags,
            sticky_index: RICH_STICKY_INDEX_NONE,
            transform_pct_flags,
            clip_resolved: node.clip_resolved,
            external_node_id: node.external_node_id,
        });
    }
    Ok(RichOutputTables { rows, lines, sticky_rows: Vec::new() })
}

// ---------------------------------------------------------------------------
// M1450 sticky 桥
// ---------------------------------------------------------------------------

/// 把 M1450 [`solve_sticky_tree`](super::positioning::solve_sticky_tree) 的真实输出
/// [`StickyTreeSolution`] 桥接进节点行表：
/// - 校验长度与双向映射（任何不一致返回 [`RichOutputError`]，且不产生部分修改）；
/// - 每行 `sticky_index = solution.sticky_index[i]`（-1 = 非 sticky）；
/// - 仅 `sticky_index >= 0` 的节点置 [`FLAG_STICKY`]（并保证上一轮残留的该位被清除）；
/// - 每行 `rect_margin` 更新为 `solution.node_margin_boxes[i]`（sticky 节点为位移后的 margin box，
///   非 sticky 节点为 M1450 净化后的 pre-sticky margin box；`rect_border` / `rect_content`
///   保持布局静态值，宿主按 sticky 行 `[node_index, subtree_end)` 区间平移子树）；
/// - 紧凑 sticky 表 `sticky_rows` 克隆自 `solution.sticky_rows`。
pub fn apply_sticky_rows(tables: &mut RichOutputTables, solution: &StickyTreeSolution) -> Result<(), RichOutputError> {
    let row_count = tables.rows.len();
    if solution.sticky_index.len() != row_count || solution.node_margin_boxes.len() != row_count {
        return Err(RichOutputError::StickyLengthMismatch {
            node_rows: row_count,
            sticky_index_len: solution.sticky_index.len(),
            margin_boxes_len: solution.node_margin_boxes.len(),
        });
    }
    for (slot, sticky_row) in solution.sticky_rows.iter().enumerate() {
        let node_index = sticky_row.node_index as usize;
        if node_index >= row_count {
            return Err(RichOutputError::StickyRowOutOfRange { sticky_slot: slot, node_index: sticky_row.node_index });
        }
        if (sticky_row.flags & STICKY_FLAG_IS_STICKY) == 0 {
            return Err(RichOutputError::StickyRowFlagMissing { node_index: sticky_row.node_index });
        }
        let mapped = solution.sticky_index[node_index];
        if mapped != slot as i32 {
            return Err(RichOutputError::StickyRowNodeMismatch {
                node_index,
                sticky_index: mapped,
                row_node_index: sticky_row.node_index,
            });
        }
    }
    for (node_index, &sticky_index) in solution.sticky_index.iter().enumerate() {
        if sticky_index < -1 {
            return Err(RichOutputError::StickyIndexOutOfRange { node_index, sticky_index });
        }
        if sticky_index >= 0 {
            let slot = sticky_index as usize;
            if slot >= solution.sticky_rows.len() {
                return Err(RichOutputError::StickyIndexOutOfRange { node_index, sticky_index });
            }
            let row_node_index = solution.sticky_rows[slot].node_index;
            if row_node_index != node_index as u32 {
                return Err(RichOutputError::StickyRowNodeMismatch { node_index, sticky_index, row_node_index });
            }
        }
    }
    for (node_index, row) in tables.rows.iter_mut().enumerate() {
        let sticky_index = solution.sticky_index[node_index];
        row.sticky_index = sticky_index;
        if sticky_index >= 0 {
            row.flags_out |= FLAG_STICKY;
        } else {
            row.flags_out &= !FLAG_STICKY;
        }
        let margin_box = solution.node_margin_boxes[node_index];
        row.rect_margin = sanitize_rect([margin_box.x, margin_box.y, margin_box.w, margin_box.h]);
    }
    tables.sticky_rows = solution.sticky_rows.clone();
    Ok(())
}

// ---------------------------------------------------------------------------
// 小端字节写出辅助
// ---------------------------------------------------------------------------

#[inline]
fn put_u32(out: &mut [u8], offset: usize, value: u32) {
    out[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

#[inline]
fn put_f32(out: &mut [u8], offset: usize, value: f32) {
    out[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

#[inline]
fn put_u64(out: &mut [u8], offset: usize, value: u64) {
    out[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

fn put_rect(out: &mut [u8], offset: usize, rect: [f32; 4]) {
    let mut i = 0;
    while i < 4 {
        put_f32(out, offset + i * 4, rect[i]);
        i += 1;
    }
}

fn put_matrix(out: &mut [u8], offset: usize, matrix: [f32; 6]) {
    let mut i = 0;
    while i < 6 {
        put_f32(out, offset + i * 4, matrix[i]);
        i += 1;
    }
}

fn write_header(out: &mut Vec<u8>, magic: u32, stride: usize, count: usize, kind: u32, column_count: usize) {
    let mut header = [0u8; RICH_HEADER_BYTES];
    put_u32(&mut header, RICH_HEADER_OFF_MAGIC, magic);
    put_u32(&mut header, RICH_HEADER_OFF_VERSION, RICH_OUTPUT_FORMAT_VERSION);
    put_u32(&mut header, RICH_HEADER_OFF_STRIDE, usize_to_u32(stride));
    put_u32(&mut header, RICH_HEADER_OFF_COUNT, usize_to_u32(count));
    put_u32(&mut header, RICH_HEADER_OFF_KIND, kind);
    put_u32(&mut header, RICH_HEADER_OFF_COLUMN_COUNT, usize_to_u32(column_count));
    put_u32(&mut header, RICH_HEADER_OFF_HEADER_BYTES, usize_to_u32(RICH_HEADER_BYTES));
    put_u32(&mut header, RICH_HEADER_OFF_RESERVED, 0);
    out.extend_from_slice(&header);
}

fn write_row_le(row: &RichOutputRow, out: &mut [u8]) {
    put_u64(out, RICH_OUT_OFF_PAINT_ORDER_KEY, row.paint_order_key);
    put_rect(out, RICH_OUT_OFF_RECT_BORDER, row.rect_border);
    put_rect(out, RICH_OUT_OFF_RECT_CONTENT, row.rect_content);
    put_rect(out, RICH_OUT_OFF_RECT_MARGIN, row.rect_margin);
    put_rect(out, RICH_OUT_OFF_CLIP_RECT, row.clip_rect);
    put_matrix(out, RICH_OUT_OFF_TRANSFORM_RESOLVED, row.transform_resolved);
    put_f32(out, RICH_OUT_OFF_BASELINE_Y, row.baseline_y);
    put_u32(out, RICH_OUT_OFF_LINE_START, row.line_start);
    put_u32(out, RICH_OUT_OFF_LINE_COUNT, row.line_count);
    put_f32(out, RICH_OUT_OFF_SCROLL_W, row.scroll_w);
    put_f32(out, RICH_OUT_OFF_SCROLL_H, row.scroll_h);
    put_u32(out, RICH_OUT_OFF_FLAGS_OUT, row.flags_out);
    put_u32(out, RICH_OUT_OFF_STICKY_INDEX, row.sticky_index as u32);
    put_u32(out, RICH_OUT_OFF_TRANSFORM_PCT_FLAGS, row.transform_pct_flags);
    put_u32(out, RICH_OUT_OFF_CLIP_RESOLVED, row.clip_resolved);
    put_u32(out, RICH_OUT_OFF_EXTERNAL_NODE_ID, row.external_node_id);
}

fn write_line_le(line: &RichLineRow, out: &mut [u8]) {
    put_u32(out, RICH_LINE_OFF_NODE_ROW, line.node_row);
    put_u32(out, RICH_LINE_OFF_LINE_INDEX, line.line_index);
    put_u32(out, RICH_LINE_OFF_START_CHAR, line.start_char);
    put_u32(out, RICH_LINE_OFF_END_CHAR, line.end_char);
    put_f32(out, RICH_LINE_OFF_X, line.x);
    put_f32(out, RICH_LINE_OFF_Y, line.y);
    put_f32(out, RICH_LINE_OFF_W, line.w);
    put_f32(out, RICH_LINE_OFF_H, line.h);
    put_f32(out, RICH_LINE_OFF_BASELINE_Y, line.baseline_y);
    put_u32(out, RICH_LINE_OFF_FLAGS, line.flags);
}

// ---------------------------------------------------------------------------
// 测试（>= 22 项）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::super::positioning::{
        solve_sticky_tree, StickyEdges, StickyInsets, StickyOffset, StickyRect, StickyTreeInput,
        STICKY_FLAG_SHIFTED_Y,
    };
    use super::*;
    use std::time::Instant;

    fn rec(rect: [f32; 4], content: [f32; 4], lines: Vec<LineBox>) -> BoxRecord {
        BoxRecord { rect, content, lines }
    }

    fn base_node<'a>(record: &'a BoxRecord) -> RichNodeInput<'a> {
        RichNodeInput {
            record,
            parent_index: None,
            margin_box: record.rect,
            overflow_clip_rect: None,
            external_node_id: 0,
            z_index: 0,
            is_fixed: false,
            is_pseudo: false,
            ellipsis: false,
            display_none: false,
            transform_cb: false,
            transform_resolved: IDENTITY_TRANSFORM,
            transform_pct_flags: 0,
            clip_resolved: RICH_CLIP_RESOLVED_NONE,
            scroll_w: record.rect[2],
            scroll_h: record.rect[3],
            first_baseline: None,
            baseline_context: BaselineContext::from_boxes(record.content, record.rect, record.rect, false, true),
            line_metrics: LineMetricsHint::default(),
        }
    }

    fn build(nodes: &[RichNodeInput<'_>], viewport: [f32; 4]) -> RichOutputTables {
        build_rich_output(RichOutputBuildInput { viewport_rect: viewport, nodes }).expect("build_rich_output must succeed")
    }

    fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
        let mut raw = [0u8; 4];
        raw.copy_from_slice(&bytes[offset..offset + 4]);
        u32::from_le_bytes(raw)
    }

    fn read_i32_le(bytes: &[u8], offset: usize) -> i32 {
        read_u32_le(bytes, offset) as i32
    }

    fn read_f32_le(bytes: &[u8], offset: usize) -> f32 {
        let mut raw = [0u8; 4];
        raw.copy_from_slice(&bytes[offset..offset + 4]);
        f32::from_le_bytes(raw)
    }

    fn read_u64_le(bytes: &[u8], offset: usize) -> u64 {
        let mut raw = [0u8; 8];
        raw.copy_from_slice(&bytes[offset..offset + 8]);
        u64::from_le_bytes(raw)
    }

    fn row_column_bits(row: &RichOutputRow, col: u32, elem: usize) -> u64 {
        match col {
            RICH_COL_PAINT_ORDER_KEY => row.paint_order_key,
            RICH_COL_RECT_BORDER => row.rect_border[elem].to_bits() as u64,
            RICH_COL_RECT_CONTENT => row.rect_content[elem].to_bits() as u64,
            RICH_COL_RECT_MARGIN => row.rect_margin[elem].to_bits() as u64,
            RICH_COL_CLIP_RECT => row.clip_rect[elem].to_bits() as u64,
            RICH_COL_TRANSFORM_RESOLVED => row.transform_resolved[elem].to_bits() as u64,
            RICH_COL_BASELINE_Y => row.baseline_y.to_bits() as u64,
            RICH_COL_LINE_START => row.line_start as u64,
            RICH_COL_LINE_COUNT => row.line_count as u64,
            RICH_COL_SCROLL_W => row.scroll_w.to_bits() as u64,
            RICH_COL_SCROLL_H => row.scroll_h.to_bits() as u64,
            RICH_COL_FLAGS_OUT => row.flags_out as u64,
            RICH_COL_STICKY_INDEX => row.sticky_index as u32 as u64,
            RICH_COL_TRANSFORM_PCT_FLAGS => row.transform_pct_flags as u64,
            RICH_COL_CLIP_RESOLVED => row.clip_resolved as u64,
            RICH_COL_EXTERNAL_NODE_ID => row.external_node_id as u64,
            other => panic!("unknown column id {other}"),
        }
    }

    fn buffer_column_bits(body: &[u8], row_index: usize, def: &RichOutputColumnDef, elem: usize) -> u64 {
        let offset = row_index * RICH_OUTPUT_STRIDE_BYTES + def.offset + elem * def.elem_bytes;
        if def.elem_bytes == 8 {
            read_u64_le(body, offset)
        } else {
            read_u32_le(body, offset) as u64
        }
    }

    fn sample_row() -> RichOutputRow {
        RichOutputRow {
            paint_order_key: 0x8000_0000_0000_1234,
            rect_border: [1.5, 2.25, 300.125, 40.5],
            rect_content: [2.5, 3.25, 298.125, 36.5],
            rect_margin: [0.5, 1.0, 302.0, 42.0],
            clip_rect: [0.0, 0.0, 200.0, 30.0],
            transform_resolved: [1.0, 0.25, -0.5, 1.0, 12.5, -7.75],
            baseline_y: 14.3,
            line_start: 3,
            line_count: 2,
            scroll_w: 640.5,
            scroll_h: 1200.25,
            flags_out: FLAG_CLIPPED | FLAG_HAS_BASELINE | FLAG_FIXED,
            sticky_index: -1,
            transform_pct_flags: TRANSFORM_PCT_TRANSLATE_X,
            clip_resolved: 7,
            external_node_id: 42,
        }
    }

    fn sibling_nodes<'a>(records: &'a [BoxRecord], margins: &[[f32; 4]]) -> Vec<RichNodeInput<'a>> {
        records
            .iter()
            .enumerate()
            .map(|(index, record)| {
                let mut node = base_node(record);
                node.margin_box = margins[index];
                if index > 0 {
                    node.parent_index = Some(0);
                }
                node
            })
            .collect()
    }

    fn sticky_solution_with_offset(scroll_y: f32) -> (StickyTreeSolution, Vec<BoxRecord>, Vec<[f32; 4]>) {
        let inputs = vec![
            StickyTreeInput::non_sticky(None, StickyRect::new(0.0, 0.0, 800.0, 1000.0)),
            StickyTreeInput {
                parent_index: Some(0),
                border_box: StickyRect::new(0.0, 100.0, 800.0, 40.0),
                margins: StickyEdges { top: 5.0, right: 0.0, bottom: 5.0, left: 0.0 },
                containing_block: StickyRect::new(0.0, 0.0, 800.0, 1000.0),
                scrollport: StickyRect::new(0.0, 0.0, 800.0, 600.0),
                scroll_offset: StickyOffset::new(0.0, scroll_y),
                is_sticky: true,
                insets: StickyInsets { top: Some(10.0), right: None, bottom: None, left: None },
            },
            StickyTreeInput::non_sticky(Some(0), StickyRect::new(0.0, 500.0, 800.0, 40.0)),
        ];
        let solution = solve_sticky_tree(&inputs).expect("M1450 sticky tree fixture must solve");
        let records = vec![
            rec([0.0, 0.0, 800.0, 1000.0], [0.0, 0.0, 800.0, 1000.0], Vec::new()),
            rec([0.0, 100.0, 800.0, 40.0], [0.0, 100.0, 800.0, 40.0], Vec::new()),
            rec([0.0, 500.0, 800.0, 40.0], [0.0, 500.0, 800.0, 40.0], Vec::new()),
        ];
        let margins = vec![[0.0, 0.0, 800.0, 1000.0], [0.0, 95.0, 800.0, 50.0], [0.0, 500.0, 800.0, 40.0]];
        (solution, records, margins)
    }

    // 1
    #[test]
    fn row_struct_size_and_offsets_match_constants_and_offset_of() {
        assert_eq!(core::mem::size_of::<RichOutputRow>(), RICH_OUTPUT_STRIDE_BYTES);
        assert_eq!(RICH_OUTPUT_STRIDE_BYTES, 136);
        assert_eq!(RICH_OUTPUT_STRIDE_WORDS, 34);
        assert_eq!(core::mem::align_of::<RichOutputRow>(), 8);
        assert_eq!(core::mem::offset_of!(RichOutputRow, paint_order_key), RICH_OUT_OFF_PAINT_ORDER_KEY);
        assert_eq!(core::mem::offset_of!(RichOutputRow, rect_border), RICH_OUT_OFF_RECT_BORDER);
        assert_eq!(core::mem::offset_of!(RichOutputRow, rect_content), RICH_OUT_OFF_RECT_CONTENT);
        assert_eq!(core::mem::offset_of!(RichOutputRow, rect_margin), RICH_OUT_OFF_RECT_MARGIN);
        assert_eq!(core::mem::offset_of!(RichOutputRow, clip_rect), RICH_OUT_OFF_CLIP_RECT);
        assert_eq!(core::mem::offset_of!(RichOutputRow, transform_resolved), RICH_OUT_OFF_TRANSFORM_RESOLVED);
        assert_eq!(core::mem::offset_of!(RichOutputRow, baseline_y), RICH_OUT_OFF_BASELINE_Y);
        assert_eq!(core::mem::offset_of!(RichOutputRow, line_start), RICH_OUT_OFF_LINE_START);
        assert_eq!(core::mem::offset_of!(RichOutputRow, line_count), RICH_OUT_OFF_LINE_COUNT);
        assert_eq!(core::mem::offset_of!(RichOutputRow, scroll_w), RICH_OUT_OFF_SCROLL_W);
        assert_eq!(core::mem::offset_of!(RichOutputRow, scroll_h), RICH_OUT_OFF_SCROLL_H);
        assert_eq!(core::mem::offset_of!(RichOutputRow, flags_out), RICH_OUT_OFF_FLAGS_OUT);
        assert_eq!(core::mem::offset_of!(RichOutputRow, sticky_index), RICH_OUT_OFF_STICKY_INDEX);
        assert_eq!(core::mem::offset_of!(RichOutputRow, transform_pct_flags), RICH_OUT_OFF_TRANSFORM_PCT_FLAGS);
        assert_eq!(core::mem::offset_of!(RichOutputRow, clip_resolved), RICH_OUT_OFF_CLIP_RESOLVED);
        assert_eq!(core::mem::offset_of!(RichOutputRow, external_node_id), RICH_OUT_OFF_EXTERNAL_NODE_ID);
        assert_eq!(RICH_OUT_OFF_EXTERNAL_NODE_ID + 4, RICH_OUTPUT_STRIDE_BYTES);

        let expected_offsets = [
            RICH_OUT_OFF_PAINT_ORDER_KEY,
            RICH_OUT_OFF_RECT_BORDER,
            RICH_OUT_OFF_RECT_CONTENT,
            RICH_OUT_OFF_RECT_MARGIN,
            RICH_OUT_OFF_CLIP_RECT,
            RICH_OUT_OFF_TRANSFORM_RESOLVED,
            RICH_OUT_OFF_BASELINE_Y,
            RICH_OUT_OFF_LINE_START,
            RICH_OUT_OFF_LINE_COUNT,
            RICH_OUT_OFF_SCROLL_W,
            RICH_OUT_OFF_SCROLL_H,
            RICH_OUT_OFF_FLAGS_OUT,
            RICH_OUT_OFF_STICKY_INDEX,
            RICH_OUT_OFF_TRANSFORM_PCT_FLAGS,
            RICH_OUT_OFF_CLIP_RESOLVED,
            RICH_OUT_OFF_EXTERNAL_NODE_ID,
        ];
        let directory = RichOutputTables::column_directory();
        assert_eq!(directory.len(), RICH_OUTPUT_COLUMN_COUNT);
        assert_eq!(directory.len(), 16);
        let mut cursor = 0usize;
        for (index, def) in directory.iter().enumerate() {
            assert_eq!(def.id as usize, index, "column ids dense");
            assert_eq!(def.offset, expected_offsets[index], "column {} offset", def.name);
            assert_eq!(def.offset, cursor, "column {} contiguous", def.name);
            assert_eq!(def.stride, def.elem_bytes * def.elements);
            assert!(def.elem_bytes == 4 || def.elem_bytes == 8);
            cursor += def.stride;
        }
        assert_eq!(cursor, RICH_OUTPUT_STRIDE_BYTES);
    }

    // 2
    #[test]
    fn line_row_struct_size_and_offsets_match_constants_and_offset_of() {
        assert_eq!(core::mem::size_of::<RichLineRow>(), RICH_LINE_STRIDE_BYTES);
        assert_eq!(RICH_LINE_STRIDE_BYTES, 40);
        assert_eq!(RICH_LINE_STRIDE_BYTES % 8, 0);
        assert_eq!(core::mem::align_of::<RichLineRow>(), 4);
        assert_eq!(core::mem::offset_of!(RichLineRow, node_row), RICH_LINE_OFF_NODE_ROW);
        assert_eq!(core::mem::offset_of!(RichLineRow, line_index), RICH_LINE_OFF_LINE_INDEX);
        assert_eq!(core::mem::offset_of!(RichLineRow, start_char), RICH_LINE_OFF_START_CHAR);
        assert_eq!(core::mem::offset_of!(RichLineRow, end_char), RICH_LINE_OFF_END_CHAR);
        assert_eq!(core::mem::offset_of!(RichLineRow, x), RICH_LINE_OFF_X);
        assert_eq!(core::mem::offset_of!(RichLineRow, y), RICH_LINE_OFF_Y);
        assert_eq!(core::mem::offset_of!(RichLineRow, w), RICH_LINE_OFF_W);
        assert_eq!(core::mem::offset_of!(RichLineRow, h), RICH_LINE_OFF_H);
        assert_eq!(core::mem::offset_of!(RichLineRow, baseline_y), RICH_LINE_OFF_BASELINE_Y);
        assert_eq!(core::mem::offset_of!(RichLineRow, flags), RICH_LINE_OFF_FLAGS);
        assert_eq!(RICH_LINE_OFF_FLAGS + 4, RICH_LINE_STRIDE_BYTES);
    }

    // 3
    #[test]
    fn to_le_bytes_header_and_field_offsets_exact() {
        let row = sample_row();
        let tables = RichOutputTables { rows: vec![row], lines: Vec::new(), sticky_rows: Vec::new() };
        let bytes = tables.to_le_bytes();
        assert_eq!(bytes.len(), RICH_HEADER_BYTES + RICH_OUTPUT_STRIDE_BYTES);
        assert_eq!(&bytes[RICH_HEADER_BYTES..], &row.to_le_bytes()[..]);
        assert_eq!(&bytes[0..4], b"R2RO");
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_MAGIC), RICH_OUTPUT_MAGIC);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_VERSION), RICH_OUTPUT_FORMAT_VERSION);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_STRIDE), 136);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_COUNT), 1);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_KIND), RICH_OUTPUT_KIND_ROWS);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_COLUMN_COUNT), 16);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_HEADER_BYTES), 32);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_RESERVED), 0);

        let body = &bytes[RICH_HEADER_BYTES..];
        assert_eq!(read_u64_le(body, RICH_OUT_OFF_PAINT_ORDER_KEY), 0x8000_0000_0000_1234);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_RECT_BORDER), 1.5);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_RECT_BORDER + 8), 300.125);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_RECT_CONTENT + 12), 36.5);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_RECT_MARGIN + 4), 1.0);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_CLIP_RECT + 8), 200.0);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_TRANSFORM_RESOLVED + 20), -7.75);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_BASELINE_Y), 14.3);
        assert_eq!(read_u32_le(body, RICH_OUT_OFF_LINE_START), 3);
        assert_eq!(read_u32_le(body, RICH_OUT_OFF_LINE_COUNT), 2);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_SCROLL_W), 640.5);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_SCROLL_H), 1200.25);
        assert_eq!(read_u32_le(body, RICH_OUT_OFF_FLAGS_OUT), FLAG_CLIPPED | FLAG_HAS_BASELINE | FLAG_FIXED);
        assert_eq!(read_i32_le(body, RICH_OUT_OFF_STICKY_INDEX), -1);
        assert_eq!(read_u32_le(body, RICH_OUT_OFF_TRANSFORM_PCT_FLAGS), TRANSFORM_PCT_TRANSLATE_X);
        assert_eq!(read_u32_le(body, RICH_OUT_OFF_CLIP_RESOLVED), 7);
        assert_eq!(read_u32_le(body, RICH_OUT_OFF_EXTERNAL_NODE_ID), 42);
        for def in RICH_OUTPUT_COLUMN_DIRECTORY.iter() {
            for elem in 0..def.elements {
                assert_eq!(
                    buffer_column_bits(body, 0, def, elem),
                    row_column_bits(&row, def.id, elem),
                    "column {} element {elem}",
                    def.name
                );
            }
        }
    }

    // 4
    #[test]
    fn to_le_bytes_multiple_rows_roundtrip_by_column_directory() {
        let records = vec![
            rec([0.0, 0.0, 400.0, 300.0], [0.0, 0.0, 400.0, 300.0], Vec::new()),
            rec([10.25, 20.5, 100.5, 30.25], [12.25, 22.5, 96.5, 22.25], Vec::new()),
            rec([-5.5, 8.75, 50.0, 20.0], [-3.5, 10.75, 46.0, 12.0], Vec::new()),
        ];
        let mut nodes: Vec<RichNodeInput<'_>> = records.iter().map(base_node).collect();
        nodes[1].parent_index = Some(0);
        nodes[2].parent_index = Some(0);
        nodes[0].overflow_clip_rect = Some([0.0, 0.0, 390.0, 300.0]);
        nodes[1].z_index = -3;
        nodes[2].z_index = 5;
        nodes[1].external_node_id = 9001;
        nodes[2].external_node_id = 9002;
        let tables = build(&nodes, [0.0, 0.0, 400.0, 300.0]);
        assert_eq!(tables.rows.len(), 3);
        let bytes = tables.to_le_bytes();
        assert_eq!(bytes.len(), RICH_HEADER_BYTES + 3 * RICH_OUTPUT_STRIDE_BYTES);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_COUNT), 3);
        let body = &bytes[RICH_HEADER_BYTES..];
        for (row_index, row) in tables.rows.iter().enumerate() {
            assert_eq!(&body[row_index * RICH_OUTPUT_STRIDE_BYTES..(row_index + 1) * RICH_OUTPUT_STRIDE_BYTES], &row.to_le_bytes()[..]);
            for def in RICH_OUTPUT_COLUMN_DIRECTORY.iter() {
                for elem in 0..def.elements {
                    assert_eq!(
                        buffer_column_bits(body, row_index, def, elem),
                        row_column_bits(row, def.id, elem),
                        "row {row_index} column {} element {elem}",
                        def.name
                    );
                }
            }
        }
        assert_eq!(tables.rows[1].external_node_id, 9001);
        assert_eq!(tables.rows[2].external_node_id, 9002);
        assert_eq!(paint_order_key_z_index(tables.rows[1].paint_order_key), -3);
        assert_eq!(paint_order_key_z_index(tables.rows[2].paint_order_key), 5);
    }

    // 5
    #[test]
    fn lines_to_le_bytes_header_and_field_offsets_exact() {
        let record = rec(
            [0.0, 0.0, 200.0, 60.0],
            [0.0, 0.0, 200.0, 60.0],
            vec![
                LineBox { start: 0, end: 5, x: 5.0, width: 48.0, baseline: 14.3, ..LineBox::default() },
                LineBox { start: 6, end: 8, x: 5.25, width: 20.5, baseline: 34.3, ..LineBox::default() },
            ],
        );
        let mut node = base_node(&record);
        node.line_metrics = LineMetricsHint { line_ascent: Some(11.5), line_box_height: Some(20.0) };
        let tables = build(&[node], [0.0, 0.0, 400.0, 300.0]);
        assert_eq!(tables.lines.len(), 2);
        let bytes = tables.lines_to_le_bytes();
        assert_eq!(bytes.len(), RICH_HEADER_BYTES + 2 * RICH_LINE_STRIDE_BYTES);
        assert_eq!(&bytes[0..4], b"R2RL");
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_MAGIC), RICH_LINES_MAGIC);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_VERSION), RICH_OUTPUT_FORMAT_VERSION);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_STRIDE), 40);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_COUNT), 2);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_KIND), RICH_OUTPUT_KIND_LINES);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_COLUMN_COUNT), 10);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_HEADER_BYTES), 32);
        assert_eq!(read_u32_le(&bytes, RICH_HEADER_OFF_RESERVED), 0);
        let body = &bytes[RICH_HEADER_BYTES..];
        for (index, line) in tables.lines.iter().enumerate() {
            let base = index * RICH_LINE_STRIDE_BYTES;
            assert_eq!(&body[base..base + RICH_LINE_STRIDE_BYTES], &line.to_le_bytes()[..]);
            assert_eq!(read_u32_le(body, base + RICH_LINE_OFF_NODE_ROW), line.node_row);
            assert_eq!(read_u32_le(body, base + RICH_LINE_OFF_LINE_INDEX), line.line_index);
            assert_eq!(read_u32_le(body, base + RICH_LINE_OFF_START_CHAR), line.start_char);
            assert_eq!(read_u32_le(body, base + RICH_LINE_OFF_END_CHAR), line.end_char);
            assert_eq!(read_f32_le(body, base + RICH_LINE_OFF_X).to_bits(), line.x.to_bits());
            assert_eq!(read_f32_le(body, base + RICH_LINE_OFF_Y).to_bits(), line.y.to_bits());
            assert_eq!(read_f32_le(body, base + RICH_LINE_OFF_W).to_bits(), line.w.to_bits());
            assert_eq!(read_f32_le(body, base + RICH_LINE_OFF_H).to_bits(), line.h.to_bits());
            assert_eq!(read_f32_le(body, base + RICH_LINE_OFF_BASELINE_Y).to_bits(), line.baseline_y.to_bits());
            assert_eq!(read_u32_le(body, base + RICH_LINE_OFF_FLAGS), line.flags);
        }
    }

    // 6
    #[test]
    fn build_sanitizes_nan_and_infinity_into_finite_bounded_output() {
        let record = rec(
            [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 25.0],
            [f32::NAN, f32::NAN, f32::NAN, f32::NAN],
            vec![LineBox { start: 0, end: 1, x: f32::NAN, width: f32::INFINITY, baseline: f32::NAN, ..LineBox::default() }],
        );
        let mut node = base_node(&record);
        node.margin_box = [f32::NEG_INFINITY, f32::NAN, f32::INFINITY, 10.0];
        node.transform_resolved = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, f32::NAN, 1.0e38, -1.0e38];
        node.scroll_w = f32::NAN;
        node.scroll_h = -12.5;
        node.first_baseline = Some(f32::NAN);
        node.baseline_context = BaselineContext::from_boxes(record.content, record.rect, node.margin_box, false, true);
        let tables = build(&[node], [0.0, 0.0, 800.0, 600.0]);
        let row = tables.rows[0];
        assert!(row.all_finite());
        assert_eq!(row.rect_border, [0.0, 0.0, 0.0, 25.0]);
        assert_eq!(row.rect_content, [0.0, 0.0, 0.0, 0.0]);
        assert_eq!(row.rect_margin, [0.0, 0.0, 0.0, 10.0]);
        assert_eq!(row.transform_resolved, [1.0, 0.0, 0.0, 1.0, 1.0e30, -1.0e30]);
        assert_eq!(row.scroll_w, 0.0);
        assert_eq!(row.scroll_h, 0.0);
        assert_eq!(row.baseline_y, 0.0);
        assert!(!row.has_flag(FLAG_HAS_BASELINE));
        assert_eq!(row.clip_rect, [0.0, 0.0, 0.0, 25.0]);
        let line = tables.lines[0];
        assert!(line.all_finite());
        assert_eq!(line.x, 0.0);
        assert_eq!(line.w, 0.0);
        assert_eq!(line.baseline_y, 0.0);
    }

    // 7
    #[test]
    fn clip_intersection_three_nested_overflow_ancestors_partial_clipping() {
        let records = vec![
            rec([0.0, 0.0, 1000.0, 1000.0], [0.0, 0.0, 1000.0, 1000.0], Vec::new()),
            rec([20.0, 20.0, 600.0, 600.0], [20.0, 20.0, 600.0, 600.0], Vec::new()),
            rec([60.0, 60.0, 400.0, 400.0], [60.0, 60.0, 400.0, 400.0], Vec::new()),
            rec([120.0, 150.0, 400.0, 400.0], [120.0, 150.0, 400.0, 400.0], Vec::new()),
        ];
        let mut nodes: Vec<RichNodeInput<'_>> = records.iter().map(base_node).collect();
        nodes[0].overflow_clip_rect = Some([0.0, 0.0, 500.0, 500.0]);
        nodes[1].parent_index = Some(0);
        nodes[1].overflow_clip_rect = Some([40.0, 40.0, 300.0, 300.0]);
        nodes[2].parent_index = Some(1);
        nodes[2].overflow_clip_rect = Some([100.0, 100.0, 250.0, 250.0]);
        nodes[3].parent_index = Some(2);
        let tables = build(&nodes, [0.0, 0.0, 800.0, 600.0]);
        assert_eq!(tables.rows[0].clip_rect, [0.0, 0.0, 800.0, 600.0]);
        assert!(tables.rows[0].has_flag(FLAG_CLIPPED));
        assert_eq!(tables.rows[1].clip_rect, [20.0, 20.0, 480.0, 480.0]);
        assert!(tables.rows[1].has_flag(FLAG_CLIPPED));
        assert_eq!(tables.rows[2].clip_rect, [60.0, 60.0, 280.0, 280.0]);
        assert!(tables.rows[2].has_flag(FLAG_CLIPPED));
        // 第三层祖先的 overflow clip [100,100,250,250] 先被上层链夹到
        // [100,100,240,240]，叶子的 clip 再与 border [120,150,400,400] 求交。
        assert_eq!(tables.rows[3].clip_rect, [120.0, 150.0, 220.0, 190.0]);
        assert!(tables.rows[3].has_flag(FLAG_CLIPPED));
        assert!(!tables.rows[3].has_flag(FLAG_FIXED));
        for row in &tables.rows {
            assert!(row.all_finite());
        }
    }

    // 8
    #[test]
    fn clip_disjoint_ancestor_yields_zero_size_and_clipped_flag() {
        let records = vec![
            rec([0.0, 0.0, 100.0, 100.0], [0.0, 0.0, 100.0, 100.0], Vec::new()),
            rec([200.0, 200.0, 50.0, 50.0], [200.0, 200.0, 50.0, 50.0], Vec::new()),
        ];
        let mut nodes: Vec<RichNodeInput<'_>> = records.iter().map(base_node).collect();
        nodes[0].overflow_clip_rect = Some([0.0, 0.0, 100.0, 100.0]);
        nodes[1].parent_index = Some(0);
        let tables = build(&nodes, [0.0, 0.0, 800.0, 600.0]);
        assert_eq!(tables.rows[1].clip_rect, [200.0, 200.0, 0.0, 0.0]);
        assert!(tables.rows[1].has_flag(FLAG_CLIPPED));
        assert_eq!(tables.rows[1].rect_border, [200.0, 200.0, 50.0, 50.0]);
        let body = tables.to_le_bytes();
        let body = &body[RICH_HEADER_BYTES..];
        assert_eq!(read_f32_le(body, RICH_OUTPUT_STRIDE_BYTES + RICH_OUT_OFF_CLIP_RECT + 8), 0.0);
        assert_eq!(read_f32_le(body, RICH_OUTPUT_STRIDE_BYTES + RICH_OUT_OFF_CLIP_RECT + 12), 0.0);
    }

    // 9
    #[test]
    fn compute_clip_rect_pure_function_covers_partial_none_viewport_and_fixed() {
        let viewport = [0.0, 0.0, 800.0, 600.0];
        assert_eq!(compute_clip_rect([10.0, 10.0, 100.0, 100.0], Some([0.0, 0.0, 50.0, 50.0]), false, viewport), [10.0, 10.0, 40.0, 40.0]);
        assert_eq!(compute_clip_rect([10.0, 10.0, 100.0, 100.0], None, false, viewport), [10.0, 10.0, 100.0, 100.0]);
        assert_eq!(compute_clip_rect([10.0, 10.0, 100.0, 100.0], None, false, [0.0, 0.0, 50.0, 50.0]), [10.0, 10.0, 40.0, 40.0]);
        // fixed ignores ancestor overflow clip, still clamped by viewport.
        assert_eq!(compute_clip_rect([10.0, 10.0, 100.0, 100.0], Some([0.0, 0.0, 50.0, 50.0]), true, [0.0, 0.0, 200.0, 200.0]), [10.0, 10.0, 100.0, 100.0]);
        assert_eq!(compute_clip_rect([150.0, 10.0, 100.0, 100.0], Some([0.0, 0.0, 50.0, 50.0]), true, [0.0, 0.0, 200.0, 200.0]), [150.0, 10.0, 50.0, 100.0]);
        // empty intersection -> zero size
        assert_eq!(compute_clip_rect([300.0, 300.0, 10.0, 10.0], Some([0.0, 0.0, 100.0, 100.0]), false, viewport), [300.0, 300.0, 0.0, 0.0]);
        // non-finite sanitized and output finite
        let sanitized = compute_clip_rect([f32::NAN, 0.0, 10.0, 10.0], Some([0.0, 0.0, 5.0, f32::INFINITY]), false, [0.0, 0.0, 800.0, 600.0]);
        assert!(sanitized.iter().all(|v| v.is_finite()));
        // 非有限高按 0 净化（clip 高 0），交集为 5x0 的空高条带。
        assert_eq!(sanitized, [0.0, 0.0, 5.0, 0.0]);
        // 负宽夹到 0：border 净化后是 0 宽条带，与视口交集为 0x6。
        assert_eq!(compute_clip_rect([f32::NAN, f32::NEG_INFINITY, -3.0, 10.0], None, false, [0.0, 0.0, 6.0, 6.0]), [0.0, 0.0, 0.0, 6.0]);
    }

    // 10
    #[test]
    fn fixed_position_child_escapes_overflow_ancestor_clip_and_stays_in_viewport() {
        let records = vec![
            rec([0.0, 0.0, 800.0, 600.0], [0.0, 0.0, 800.0, 600.0], Vec::new()),
            rec([500.0, 350.0, 100.0, 100.0], [500.0, 350.0, 100.0, 100.0], Vec::new()),
            rec([350.0, 250.0, 100.0, 100.0], [350.0, 250.0, 100.0, 100.0], Vec::new()),
            rec([700.0, 500.0, 200.0, 200.0], [700.0, 500.0, 200.0, 200.0], Vec::new()),
        ];
        let mut nodes: Vec<RichNodeInput<'_>> = records.iter().map(base_node).collect();
        nodes[0].overflow_clip_rect = Some([0.0, 0.0, 400.0, 300.0]);
        nodes[1].parent_index = Some(0);
        nodes[1].is_fixed = true;
        nodes[2].parent_index = Some(0);
        nodes[3].parent_index = Some(0);
        nodes[3].is_fixed = true;
        let tables = build(&nodes, [0.0, 0.0, 800.0, 600.0]);

        let fixed_inside = tables.rows[1];
        assert_eq!(fixed_inside.clip_rect, [500.0, 350.0, 100.0, 100.0]);
        assert!(fixed_inside.has_flag(FLAG_FIXED));
        assert!(fixed_inside.has_flag(FLAG_FIXED_CLIP_ESCAPED));
        assert!(!fixed_inside.has_flag(FLAG_CLIPPED));

        let in_flow = tables.rows[2];
        assert_eq!(in_flow.clip_rect, [350.0, 250.0, 50.0, 50.0]);
        assert!(in_flow.has_flag(FLAG_CLIPPED));
        assert!(!in_flow.has_flag(FLAG_FIXED));
        assert!(!in_flow.has_flag(FLAG_FIXED_CLIP_ESCAPED));

        let fixed_viewport_clipped = tables.rows[3];
        assert_eq!(fixed_viewport_clipped.clip_rect, [700.0, 500.0, 100.0, 100.0]);
        assert!(fixed_viewport_clipped.has_flag(FLAG_FIXED));
        assert!(fixed_viewport_clipped.has_flag(FLAG_FIXED_CLIP_ESCAPED));
        assert!(fixed_viewport_clipped.has_flag(FLAG_CLIPPED));
    }

    // 11
    #[test]
    fn ancestor_clip_helper_memoizes_reverse_parent_order_and_rejects_bad_parents() {
        let count = 6usize;
        let mut clip_nodes = vec![
            ClipTreeNode { parent_index: None, border_box: [0.0, 0.0, 100.0, 100.0], overflow_clip_rect: None, fixed_position: false };
            count
        ];
        for (index, node) in clip_nodes.iter_mut().enumerate().take(count - 1) {
            node.parent_index = Some(index + 1);
        }
        clip_nodes[count - 1].overflow_clip_rect = Some([0.0, 0.0, 50.0, 50.0]);
        let started = Instant::now();
        let resolved = compute_ancestor_clip_rects(&clip_nodes, [0.0, 0.0, 800.0, 600.0]).expect("acyclic reverse chain");
        assert!(started.elapsed().as_millis() < 2_000);
        for entry in resolved.iter().take(count - 1) {
            assert_eq!(entry.clip_rect, [0.0, 0.0, 50.0, 50.0]);
            assert_eq!(entry.flags & FLAG_CLIPPED, FLAG_CLIPPED);
        }
        assert_eq!(resolved[count - 1].clip_rect, [0.0, 0.0, 100.0, 100.0]);
        assert_eq!(resolved[count - 1].flags & FLAG_CLIPPED, 0);

        let out_of_range = vec![ClipTreeNode {
            parent_index: Some(5),
            border_box: [0.0, 0.0, 10.0, 10.0],
            overflow_clip_rect: None,
            fixed_position: false,
        }];
        assert_eq!(
            compute_ancestor_clip_rects(&out_of_range, [0.0, 0.0, 100.0, 100.0]),
            Err(RichOutputError::ParentOutOfRange { node_index: 0, parent_index: 5 })
        );

        let cycle = vec![
            ClipTreeNode { parent_index: Some(1), border_box: [0.0, 0.0, 10.0, 10.0], overflow_clip_rect: None, fixed_position: false },
            ClipTreeNode { parent_index: Some(0), border_box: [0.0, 0.0, 10.0, 10.0], overflow_clip_rect: None, fixed_position: false },
        ];
        assert_eq!(
            compute_ancestor_clip_rects(&cycle, [0.0, 0.0, 100.0, 100.0]),
            Err(RichOutputError::ParentNotBeforeChild { node_index: 0, parent_index: 1 })
        );
    }

    // 12
    #[test]
    fn build_errors_on_invalid_parent_chain() {
        let records = vec![rec([0.0, 0.0, 10.0, 10.0], [0.0, 0.0, 10.0, 10.0], Vec::new())];
        let mut node = base_node(&records[0]);
        node.parent_index = Some(3);
        assert_eq!(
            build_rich_output(RichOutputBuildInput { viewport_rect: [0.0, 0.0, 100.0, 100.0], nodes: &[node] }),
            Err(RichOutputError::ParentOutOfRange { node_index: 0, parent_index: 3 })
        );

        let records2 = vec![
            rec([0.0, 0.0, 10.0, 10.0], [0.0, 0.0, 10.0, 10.0], Vec::new()),
            rec([0.0, 0.0, 10.0, 10.0], [0.0, 0.0, 10.0, 10.0], Vec::new()),
        ];
        let mut nodes: Vec<RichNodeInput<'_>> = records2.iter().map(base_node).collect();
        nodes[0].parent_index = Some(1);
        nodes[1].parent_index = Some(0);
        assert_eq!(
            build_rich_output(RichOutputBuildInput { viewport_rect: [0.0, 0.0, 100.0, 100.0], nodes: &nodes }),
            Err(RichOutputError::ParentNotBeforeChild { node_index: 0, parent_index: 1 })
        );
    }

    // 13
    #[test]
    fn baseline_uses_real_line_baseline_exact_for_non_integer_font_13_7() {
        let record = rec(
            [0.0, 0.0, 100.0, 40.0],
            [0.0, 0.0, 100.0, 40.0],
            vec![
                LineBox { start: 0, end: 4, x: 0.0, width: 30.0, baseline: 15.41, ..LineBox::default() },
                LineBox { start: 4, end: 8, x: 0.0, width: 30.0, baseline: 35.41, ..LineBox::default() },
            ],
        );
        let tables = build(&[base_node(&record)], [0.0, 0.0, 400.0, 300.0]);
        let row = tables.rows[0];
        assert_eq!(row.baseline_y.to_bits(), 15.41f32.to_bits());
        assert!(row.has_flag(FLAG_HAS_BASELINE));
        // 字号 13.7px 的比例估算会得到 10.96，真实行基线 15.41 必须逐位保留。
        assert_ne!(row.baseline_y, 13.7f32 * (8.0f32 / 10.0f32));
        assert_eq!(tables.lines[0].baseline_y.to_bits(), row.baseline_y.to_bits());
        assert_eq!(tables.lines[1].baseline_y.to_bits(), 35.41f32.to_bits());

        // 显式真实首基线优先于行盒表，逐位保留。
        let mut explicit = base_node(&record);
        explicit.first_baseline = Some(14.37);
        let tables2 = build(&[explicit], [0.0, 0.0, 400.0, 300.0]);
        assert_eq!(tables2.rows[0].baseline_y.to_bits(), 14.37f32.to_bits());
        assert!(tables2.rows[0].has_flag(FLAG_HAS_BASELINE));
    }

    // 14
    #[test]
    fn resolve_baseline_inline_block_without_text_uses_bottom_margin_edge() {
        let context = BaselineContext {
            is_inline_block: true,
            overflow_visible: true,
            content_bottom: 50.0,
            border_bottom: 52.0,
            margin_bottom: 56.0,
        };
        assert_eq!(resolve_baseline_y(None, &context), (56.0, false));
        let clipped_context = BaselineContext { overflow_visible: false, ..context };
        assert_eq!(resolve_baseline_y(None, &clipped_context), (56.0, false), "CSS 2.1 inline-block bottom margin edge");

        let record = rec([10.0, 10.0, 100.0, 40.0], [12.0, 12.0, 96.0, 30.0], Vec::new());
        let margin_box = [5.0, 5.0, 110.0, 50.0];
        let mut node = base_node(&record);
        node.margin_box = margin_box;
        node.baseline_context = BaselineContext::from_boxes(record.content, record.rect, margin_box, true, true);
        let tables = build(&[node], [0.0, 0.0, 400.0, 300.0]);
        assert_eq!(tables.rows[0].baseline_y, 55.0);
        assert!(!tables.rows[0].has_flag(FLAG_HAS_BASELINE));
    }

    // 15
    #[test]
    fn resolve_baseline_block_without_lines_uses_content_bottom_and_overflow_border_bottom() {
        let block = BaselineContext {
            is_inline_block: false,
            overflow_visible: true,
            content_bottom: 42.0,
            border_bottom: 50.0,
            margin_bottom: 55.0,
        };
        assert_eq!(resolve_baseline_y(None, &block), (42.0, false));
        let overflow_block = BaselineContext { overflow_visible: false, ..block };
        assert_eq!(resolve_baseline_y(None, &overflow_block), (50.0, false));

        let record = rec([10.0, 10.0, 100.0, 40.0], [12.0, 12.0, 96.0, 30.0], Vec::new());
        let margin_box = [5.0, 5.0, 110.0, 50.0];
        let mut node = base_node(&record);
        node.margin_box = margin_box;
        node.baseline_context = BaselineContext::from_boxes(record.content, record.rect, margin_box, false, true);
        let tables = build(&[node], [0.0, 0.0, 400.0, 300.0]);
        assert_eq!(tables.rows[0].baseline_y, 42.0);
        assert!(!tables.rows[0].has_flag(FLAG_HAS_BASELINE));
    }

    // 16
    #[test]
    fn resolve_baseline_rejects_non_finite_real_values_and_sanitizes_fallback() {
        let context = BaselineContext {
            is_inline_block: false,
            overflow_visible: true,
            content_bottom: 42.0,
            border_bottom: 50.0,
            margin_bottom: 55.0,
        };
        assert_eq!(resolve_baseline_y(Some(f32::NAN), &context), (42.0, false));
        assert_eq!(resolve_baseline_y(Some(f32::INFINITY), &context), (42.0, false));
        assert_eq!(resolve_baseline_y(Some(f32::NEG_INFINITY), &context), (42.0, false));
        assert_eq!(resolve_baseline_y(Some(15.25), &context), (15.25, true));
        let bad_inline_block = BaselineContext {
            is_inline_block: true,
            overflow_visible: true,
            content_bottom: 42.0,
            border_bottom: 50.0,
            margin_bottom: f32::NAN,
        };
        assert_eq!(resolve_baseline_y(None, &bad_inline_block), (0.0, false));
    }

    // 17
    #[test]
    fn source_contains_no_font_ratio_baseline_estimate() {
        let source = include_str!("rich_output.rs");
        let forbidden = concat!("0", ".", "8");
        assert!(!source.contains(forbidden), "source must not contain a font-size ratio baseline estimate literal");
        assert!(source.contains("resolve_baseline_y"));
        assert!(source.contains("FLAG_HAS_BASELINE"));
    }

    // 18
    #[test]
    fn margin_box_auto_resolved_input_preserved_in_row_and_bytes() {
        let record = rec([20.0, 10.0, 360.0, 100.0], [20.0, 10.0, 360.0, 100.0], Vec::new());
        let auto_resolved_margin_box = [0.0, 10.0, 400.0, 120.0];
        let mut node = base_node(&record);
        node.margin_box = auto_resolved_margin_box;
        let tables = build(&[node], [0.0, 0.0, 400.0, 300.0]);
        assert_eq!(tables.rows[0].rect_margin, auto_resolved_margin_box);
        assert_eq!(tables.rows[0].rect_border, [20.0, 10.0, 360.0, 100.0]);
        let bytes = tables.to_le_bytes();
        let body = &bytes[RICH_HEADER_BYTES..];
        for elem in 0..4 {
            assert_eq!(
                read_f32_le(body, RICH_OUT_OFF_RECT_MARGIN + elem * 4).to_bits(),
                auto_resolved_margin_box[elem].to_bits()
            );
        }
        let def = RICH_OUTPUT_COLUMN_DIRECTORY[RICH_COL_RECT_MARGIN as usize];
        for elem in 0..4 {
            assert_eq!(buffer_column_bits(body, 0, &def, elem), auto_resolved_margin_box[elem].to_bits() as u64);
        }
    }

    // 19
    #[test]
    fn sticky_bridge_consumes_real_m1450_solution_and_shifts_margin_box() {
        let (solution, records, margins) = sticky_solution_with_offset(200.0);
        assert_eq!(solution.sticky_index, vec![-1, 0, -1]);
        assert_eq!(solution.sticky_rows.len(), 1);
        assert_eq!(solution.sticky_rows[0].node_index, 1);
        assert_eq!(solution.sticky_rows[0].margin_box, StickyRect::new(0.0, 210.0, 800.0, 50.0));
        assert_eq!(solution.sticky_rows[0].subtree_end, 2);
        assert_ne!(solution.sticky_rows[0].flags & STICKY_FLAG_IS_STICKY, 0);

        let mut nodes: Vec<RichNodeInput<'_>> = records.iter().enumerate().map(|(i, record)| {
            let mut node = base_node(record);
            node.margin_box = margins[i];
            if i > 0 {
                node.parent_index = Some(0);
            }
            node.external_node_id = 100 + i as u32;
            node
        }).collect();
        nodes[0].overflow_clip_rect = None;
        let mut tables = build(&nodes, [0.0, 0.0, 800.0, 600.0]);
        assert_eq!(tables.rows[1].sticky_index, RICH_STICKY_INDEX_NONE);
        assert!(!tables.rows[1].has_flag(FLAG_STICKY));

        apply_sticky_rows(&mut tables, &solution).expect("bridge accepts real M1450 solution");
        assert_eq!(tables.rows[0].sticky_index, -1);
        assert_eq!(tables.rows[1].sticky_index, 0);
        assert_eq!(tables.rows[2].sticky_index, -1);
        assert!(!tables.rows[0].has_flag(FLAG_STICKY));
        assert!(tables.rows[1].has_flag(FLAG_STICKY));
        assert!(!tables.rows[2].has_flag(FLAG_STICKY));
        assert_eq!(tables.rows[1].rect_margin, [0.0, 210.0, 800.0, 50.0]);
        assert_eq!(tables.rows[0].rect_margin, [0.0, 0.0, 800.0, 1000.0]);
        assert_eq!(tables.rows[2].rect_margin, [0.0, 500.0, 800.0, 40.0]);
        // border / content stay layout-static; the sticky table carries the shift.
        assert_eq!(tables.rows[1].rect_border, [0.0, 100.0, 800.0, 40.0]);
        assert_eq!(tables.rows[1].rect_content, [0.0, 100.0, 800.0, 40.0]);
        assert_eq!(tables.sticky_rows, solution.sticky_rows);
        assert_eq!(tables.sticky_rows[0].node_index, 1);

        let bytes = tables.to_le_bytes();
        let body = &bytes[RICH_HEADER_BYTES..];
        let row1 = RICH_OUTPUT_STRIDE_BYTES;
        assert_eq!(read_f32_le(body, row1 + RICH_OUT_OFF_RECT_MARGIN + 4), 210.0);
        assert_eq!(read_i32_le(body, row1 + RICH_OUT_OFF_STICKY_INDEX), 0);
        assert_eq!(read_u32_le(body, row1 + RICH_OUT_OFF_FLAGS_OUT) & FLAG_STICKY, FLAG_STICKY);

        // Threshold not crossed: sticky row still exists (sticky_index 0, FLAG_STICKY) but margin stays static.
        let (solution_static, records_static, margins_static) = sticky_solution_with_offset(0.0);
        assert_eq!(solution_static.sticky_rows[0].margin_box, StickyRect::new(0.0, 95.0, 800.0, 50.0));
        assert_eq!(solution_static.sticky_rows[0].flags & STICKY_FLAG_SHIFTED_Y, 0);
        let nodes_static: Vec<RichNodeInput<'_>> = records_static.iter().enumerate().map(|(i, record)| {
            let mut node = base_node(record);
            node.margin_box = margins_static[i];
            if i > 0 {
                node.parent_index = Some(0);
            }
            node
        }).collect();
        let mut tables_static = build(&nodes_static, [0.0, 0.0, 800.0, 600.0]);
        apply_sticky_rows(&mut tables_static, &solution_static).expect("static sticky solution");
        assert_eq!(tables_static.rows[1].sticky_index, 0);
        assert!(tables_static.rows[1].has_flag(FLAG_STICKY));
        assert_eq!(tables_static.rows[1].rect_margin, [0.0, 95.0, 800.0, 50.0]);
        assert_eq!(tables_static.sticky_rows.len(), 1);
    }

    // 20
    #[test]
    fn sticky_bridge_rejects_length_index_flag_and_mapping_errors_without_partial_writes() {
        let (solution, records, margins) = sticky_solution_with_offset(200.0);
        let nodes = sibling_nodes(&records, &margins);
        let mut tables = build(&nodes, [0.0, 0.0, 800.0, 600.0]);

        // length mismatch
        let short_records = vec![rec([0.0, 0.0, 10.0, 10.0], [0.0, 0.0, 10.0, 10.0], Vec::new())];
        let short_nodes = vec![base_node(&short_records[0])];
        let mut short_tables = build(&short_nodes, [0.0, 0.0, 800.0, 600.0]);
        assert_eq!(
            apply_sticky_rows(&mut short_tables, &solution),
            Err(RichOutputError::StickyLengthMismatch { node_rows: 1, sticky_index_len: 3, margin_boxes_len: 3 })
        );
        assert_eq!(short_tables.rows[0].sticky_index, -1);
        assert!(short_tables.sticky_rows.is_empty());

        // out-of-range sticky row node_index
        let mut out_row = solution.clone();
        out_row.sticky_rows[0].node_index = 99;
        assert_eq!(
            apply_sticky_rows(&mut tables, &out_row),
            Err(RichOutputError::StickyRowOutOfRange { sticky_slot: 0, node_index: 99 })
        );

        // sticky row missing STICKY_FLAG_IS_STICKY
        let mut no_flag = solution.clone();
        no_flag.sticky_rows[0].flags &= !STICKY_FLAG_IS_STICKY;
        assert_eq!(
            apply_sticky_rows(&mut tables, &no_flag),
            Err(RichOutputError::StickyRowFlagMissing { node_index: 1 })
        );

        // reverse mapping mismatch
        let mut mismatch = solution.clone();
        mismatch.sticky_index[1] = -1;
        assert_eq!(
            apply_sticky_rows(&mut tables, &mismatch),
            Err(RichOutputError::StickyRowNodeMismatch { node_index: 1, sticky_index: -1, row_node_index: 1 })
        );

        // index out of range on a plain (no-sticky) solution
        let plain_inputs = vec![
            StickyTreeInput::non_sticky(None, StickyRect::new(0.0, 0.0, 800.0, 1000.0)),
            StickyTreeInput::non_sticky(Some(0), StickyRect::new(0.0, 100.0, 800.0, 40.0)),
            StickyTreeInput::non_sticky(Some(0), StickyRect::new(0.0, 500.0, 800.0, 40.0)),
        ];
        let plain = solve_sticky_tree(&plain_inputs).expect("plain fixture");
        let mut negative = plain.clone();
        negative.sticky_index[0] = -2;
        assert_eq!(
            apply_sticky_rows(&mut tables, &negative),
            Err(RichOutputError::StickyIndexOutOfRange { node_index: 0, sticky_index: -2 })
        );
        let mut positive = plain.clone();
        positive.sticky_index[0] = 0;
        assert_eq!(
            apply_sticky_rows(&mut tables, &positive),
            Err(RichOutputError::StickyIndexOutOfRange { node_index: 0, sticky_index: 0 })
        );

        // failed applies must not have mutated any row or sticky_rows
        for row in &tables.rows {
            assert_eq!(row.sticky_index, RICH_STICKY_INDEX_NONE);
            assert!(!row.has_flag(FLAG_STICKY));
            assert!(row.rect_margin != [0.0, 210.0, 800.0, 50.0]);
        }
        assert!(tables.sticky_rows.is_empty());
    }

    // 21
    #[test]
    fn apply_sticky_rows_clears_sticky_flag_and_table_when_reapplied_without_sticky() {
        let (solution, records, margins) = sticky_solution_with_offset(200.0);
        let mut nodes: Vec<RichNodeInput<'_>> = records.iter().enumerate().map(|(i, record)| {
            let mut node = base_node(record);
            node.margin_box = margins[i];
            if i > 0 {
                node.parent_index = Some(0);
            }
            node
        }).collect();
        nodes[1].is_pseudo = true;
        let mut tables = build(&nodes, [0.0, 0.0, 800.0, 600.0]);
        apply_sticky_rows(&mut tables, &solution).expect("first apply");
        assert_eq!(tables.sticky_rows.len(), 1);
        assert!(tables.rows[1].has_flag(FLAG_STICKY));
        assert!(tables.rows[1].has_flag(FLAG_PSEUDO));

        let plain_inputs = vec![
            StickyTreeInput::non_sticky(None, StickyRect::new(0.0, 0.0, 800.0, 1000.0)),
            StickyTreeInput::non_sticky(Some(0), StickyRect::new(0.0, 100.0, 800.0, 40.0)),
            StickyTreeInput::non_sticky(Some(0), StickyRect::new(0.0, 500.0, 800.0, 40.0)),
        ];
        let plain = solve_sticky_tree(&plain_inputs).expect("plain fixture");
        apply_sticky_rows(&mut tables, &plain).expect("second apply");
        assert!(tables.sticky_rows.is_empty());
        for row in &tables.rows {
            assert_eq!(row.sticky_index, RICH_STICKY_INDEX_NONE);
            assert!(!row.has_flag(FLAG_STICKY));
        }
        assert_eq!(tables.rows[1].rect_margin, [0.0, 100.0, 800.0, 40.0]);
        assert!(tables.rows[1].has_flag(FLAG_PSEUDO), "unrelated flags preserved");
    }

    // 22
    #[test]
    fn paint_order_key_roundtrip_and_sort_order() {
        assert_eq!(paint_order_key_z_index(paint_order_key(i32::MIN, 0)), i32::MIN);
        assert_eq!(paint_order_key_z_index(paint_order_key(0, 0)), 0);
        assert_eq!(paint_order_key_z_index(paint_order_key(i32::MAX, 0)), i32::MAX);
        assert_eq!(paint_order_key_tree_order(paint_order_key(7, 42)), 42);
        let key_neg = paint_order_key(-2, 7);
        let key_neg2 = paint_order_key(-1, 0);
        let key_zero = paint_order_key(0, 5);
        let key_zero_late = paint_order_key(0, 9);
        let key_pos = paint_order_key(3, 1);
        assert!(key_neg < key_neg2);
        assert!(key_neg2 < key_zero);
        assert!(key_zero < key_zero_late, "tree order breaks z ties");
        assert!(key_zero_late < key_pos);
        assert_eq!(paint_order_key_z_index(key_neg), -2);
        assert_eq!(paint_order_key_tree_order(key_neg), 7);
        assert_eq!(paint_order_key_z_index(key_pos), 3);
        assert_eq!(paint_order_key_tree_order(key_pos), 1);
        assert_eq!(paint_order_key(0, 0), 0x8000_0000_0000_0000);
    }

    // 23
    #[test]
    fn line_table_offsets_and_baseline_match_node_rows() {
        let records = vec![
            rec(
                [0.0, 0.0, 200.0, 60.0],
                [0.0, 0.0, 200.0, 60.0],
                vec![
                    LineBox { start: 0, end: 5, x: 5.0, width: 48.0, baseline: 14.3, ..LineBox::default() },
                    LineBox { start: 6, end: 8, x: 5.0, width: 20.0, baseline: 34.3, ..LineBox::default() },
                ],
            ),
            rec(
                [0.0, 60.0, 200.0, 20.0],
                [0.0, 60.0, 200.0, 20.0],
                vec![LineBox { start: 0, end: 1, x: 2.0, width: 10.0, baseline: 12.0, ..LineBox::default() }],
            ),
        ];
        let mut nodes: Vec<RichNodeInput<'_>> = records.iter().map(base_node).collect();
        nodes[1].parent_index = Some(0);
        nodes[0].ellipsis = true;
        nodes[0].line_metrics = LineMetricsHint { line_ascent: Some(11.5), line_box_height: Some(20.0) };
        let tables = build(&nodes, [0.0, 0.0, 400.0, 300.0]);
        assert_eq!(tables.rows[0].line_start, 0);
        assert_eq!(tables.rows[0].line_count, 2);
        assert_eq!(tables.rows[1].line_start, 2);
        assert_eq!(tables.rows[1].line_count, 1);
        assert_eq!(tables.lines.len(), 3);

        let first = tables.lines[0];
        assert_eq!(first.node_row, 0);
        assert_eq!(first.line_index, 0);
        assert_eq!((first.start_char, first.end_char), (0, 5));
        assert_eq!((first.x, first.w, first.h), (5.0, 48.0, 20.0));
        assert_eq!(first.y.to_bits(), (14.3f32 - 11.5f32).to_bits());
        assert_eq!(first.baseline_y.to_bits(), 14.3f32.to_bits());
        assert_eq!(first.flags, LINE_FLAG_FIRST);
        assert!(first.has_flag(LINE_FLAG_FIRST));
        assert!(!first.has_flag(LINE_FLAG_LAST));

        let second = tables.lines[1];
        assert_eq!(second.node_row, 0);
        assert_eq!(second.line_index, 1);
        assert_eq!((second.start_char, second.end_char), (6, 8));
        assert_eq!((second.x, second.w, second.h), (5.0, 20.0, 20.0));
        assert_eq!(second.y.to_bits(), (34.3f32 - 11.5f32).to_bits());
        assert_eq!(second.baseline_y.to_bits(), 34.3f32.to_bits());
        assert_eq!(second.flags, LINE_FLAG_LAST | LINE_FLAG_ELLIPSIS);

        let third = tables.lines[2];
        assert_eq!(third.node_row, 1);
        assert_eq!(third.line_index, 0);
        assert_eq!(third.flags, LINE_FLAG_FIRST | LINE_FLAG_LAST);
        assert_eq!(third.h, 0.0);
        assert_eq!(third.y.to_bits(), 12.0f32.to_bits());
        assert_eq!(third.baseline_y.to_bits(), 12.0f32.to_bits());

        assert_eq!(tables.rows[0].baseline_y.to_bits(), tables.lines[0].baseline_y.to_bits());
        assert_eq!(tables.rows[1].baseline_y.to_bits(), tables.lines[2].baseline_y.to_bits());
        assert!(tables.rows[0].has_flag(FLAG_HAS_BASELINE));
        assert!(tables.rows[1].has_flag(FLAG_HAS_BASELINE));
        assert!(tables.rows[0].has_flag(FLAG_ELLIPSIS));
    }

    // 24
    #[test]
    fn line_height_fallback_uses_wrapped_baseline_step_and_zero_without_metrics() {
        let two_lines = vec![
            LineBox { start: 0, end: 2, x: 0.0, width: 10.0, baseline: 14.0, ..LineBox::default() },
            LineBox { start: 2, end: 4, x: 0.0, width: 10.0, baseline: 34.0, ..LineBox::default() },
        ];
        let record = rec([0.0, 0.0, 100.0, 40.0], [0.0, 0.0, 100.0, 40.0], two_lines);
        let tables = build(&[base_node(&record)], [0.0, 0.0, 200.0, 200.0]);
        assert_eq!(tables.lines.len(), 2);
        assert_eq!(tables.lines[0].h, 20.0);
        assert_eq!(tables.lines[1].h, 20.0);
        assert_eq!(tables.lines[0].y, -6.0);
        assert_eq!(tables.lines[1].y, 14.0);

        let mut with_ascent = base_node(&record);
        with_ascent.line_metrics = LineMetricsHint { line_ascent: Some(10.0), line_box_height: None };
        let tables2 = build(&[with_ascent], [0.0, 0.0, 200.0, 200.0]);
        assert_eq!(tables2.lines[0].h, 20.0);
        assert_eq!(tables2.lines[0].y, 4.0);
        assert_eq!(tables2.lines[1].y, 24.0);

        let single_record = rec(
            [0.0, 0.0, 100.0, 20.0],
            [0.0, 0.0, 100.0, 20.0],
            vec![LineBox { start: 0, end: 1, x: 0.0, width: 10.0, baseline: 14.0, ..LineBox::default() }],
        );
        let tables3 = build(&[base_node(&single_record)], [0.0, 0.0, 200.0, 200.0]);
        assert_eq!(tables3.lines[0].h, 0.0);
        assert_eq!(tables3.lines[0].y, 14.0);
    }

    // 25
    #[test]
    fn flags_out_mapping_pseudo_ellipsis_display_none_transform_cb_pct_and_sentinels() {
        let records = vec![
            rec([0.0, 0.0, 100.0, 40.0], [0.0, 0.0, 100.0, 40.0], Vec::new()),
            rec([0.0, 40.0, 100.0, 40.0], [0.0, 40.0, 100.0, 40.0], Vec::new()),
        ];
        let mut nodes: Vec<RichNodeInput<'_>> = records.iter().map(base_node).collect();
        nodes[0].is_pseudo = true;
        nodes[0].ellipsis = true;
        nodes[0].display_none = true;
        nodes[0].transform_cb = true;
        nodes[0].transform_pct_flags = TRANSFORM_PCT_SCALE_Y | 0x10;
        nodes[1].parent_index = Some(0);
        nodes[1].clip_resolved = 5;
        nodes[1].transform_pct_flags = 0;
        let tables = build(&nodes, [0.0, 0.0, 400.0, 300.0]);
        let row0 = tables.rows[0];
        assert!(row0.has_flag(FLAG_PSEUDO));
        assert!(row0.has_flag(FLAG_ELLIPSIS));
        assert!(row0.has_flag(FLAG_DISPLAY_NONE));
        assert!(row0.has_flag(FLAG_TRANSFORM_CB));
        assert!(row0.has_flag(FLAG_PCT_TRANSFORM));
        assert!(!row0.has_flag(FLAG_CLIPPED));
        assert!(!row0.has_flag(FLAG_FIXED));
        assert!(!row0.has_flag(FLAG_STICKY));
        assert!(!row0.has_flag(FLAG_HAS_BASELINE));
        assert_eq!(row0.transform_pct_flags, TRANSFORM_PCT_SCALE_Y, "unknown high bits cleared");
        assert_eq!(row0.sticky_index, RICH_STICKY_INDEX_NONE);
        assert_eq!(row0.sticky_index, -1);
        assert_eq!(row0.clip_resolved, RICH_CLIP_RESOLVED_NONE);
        assert_eq!(row0.clip_resolved, u32::MAX);
        assert_eq!(row0.flags_out & FLAG_STICKY, 0);
        assert_eq!(row0.flags_out & FLAG_FIXED, 0);

        let row1 = tables.rows[1];
        assert_eq!(row1.clip_resolved, 5);
        assert_eq!(row1.transform_pct_flags, 0);
        assert!(!row1.has_flag(FLAG_PCT_TRANSFORM));
        assert_eq!(row1.transform_resolved, IDENTITY_TRANSFORM);

        let flags = [
            FLAG_CLIPPED,
            FLAG_FIXED,
            FLAG_STICKY,
            FLAG_PSEUDO,
            FLAG_ELLIPSIS,
            FLAG_DISPLAY_NONE,
            FLAG_TRANSFORM_CB,
            FLAG_PCT_TRANSFORM,
            FLAG_HAS_BASELINE,
            FLAG_FIXED_CLIP_ESCAPED,
        ];
        for (i, a) in flags.iter().enumerate() {
            assert_eq!(a.count_ones(), 1);
            for b in flags.iter().skip(i + 1) {
                assert_eq!(*a & *b, 0, "flag bits must be disjoint");
            }
        }
        let pct = [
            TRANSFORM_PCT_TRANSLATE_X,
            TRANSFORM_PCT_TRANSLATE_Y,
            TRANSFORM_PCT_SCALE_X,
            TRANSFORM_PCT_SCALE_Y,
        ];
        for (i, a) in pct.iter().enumerate() {
            assert_eq!(a.count_ones(), 1);
            for b in pct.iter().skip(i + 1) {
                assert_eq!(*a & *b, 0);
            }
        }
        assert_eq!(TRANSFORM_PCT_MASK, TRANSFORM_PCT_TRANSLATE_X | TRANSFORM_PCT_TRANSLATE_Y | TRANSFORM_PCT_SCALE_X | TRANSFORM_PCT_SCALE_Y);
    }

    // 26
    #[test]
    fn scroll_extents_and_default_tables_serialize_finite_columns() {
        let records = vec![rec([0.0, 0.0, 100.0, 100.0], [0.0, 0.0, 100.0, 100.0], Vec::new())];
        let mut node = base_node(&records[0]);
        node.scroll_w = 640.5;
        node.scroll_h = 1200.25;
        node.clip_resolved = 12;
        let tables = build(&[node], [0.0, 0.0, 400.0, 300.0]);
        assert_eq!(tables.rows[0].scroll_w, 640.5);
        assert_eq!(tables.rows[0].scroll_h, 1200.25);
        assert_eq!(tables.rows[0].clip_resolved, 12);
        let bytes = tables.to_le_bytes();
        let body = &bytes[RICH_HEADER_BYTES..];
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_SCROLL_W), 640.5);
        assert_eq!(read_f32_le(body, RICH_OUT_OFF_SCROLL_H), 1200.25);
        assert_eq!(read_u32_le(body, RICH_OUT_OFF_CLIP_RESOLVED), 12);

        let empty = RichOutputTables::default();
        let empty_rows = empty.to_le_bytes();
        assert_eq!(empty_rows.len(), RICH_HEADER_BYTES);
        assert_eq!(&empty_rows[0..4], b"R2RO");
        assert_eq!(read_u32_le(&empty_rows, RICH_HEADER_OFF_COUNT), 0);
        assert_eq!(read_u32_le(&empty_rows, RICH_HEADER_OFF_STRIDE), 136);
        assert_eq!(read_u32_le(&empty_rows, RICH_HEADER_OFF_KIND), RICH_OUTPUT_KIND_ROWS);
        assert_eq!(read_u32_le(&empty_rows, RICH_HEADER_OFF_COLUMN_COUNT), 16);
        assert_eq!(read_u32_le(&empty_rows, RICH_HEADER_OFF_HEADER_BYTES), 32);
        let empty_lines = empty.lines_to_le_bytes();
        assert_eq!(empty_lines.len(), RICH_HEADER_BYTES);
        assert_eq!(&empty_lines[0..4], b"R2RL");
        assert_eq!(read_u32_le(&empty_lines, RICH_HEADER_OFF_COUNT), 0);
        assert_eq!(read_u32_le(&empty_lines, RICH_HEADER_OFF_STRIDE), 40);
        assert_eq!(read_u32_le(&empty_lines, RICH_HEADER_OFF_KIND), RICH_OUTPUT_KIND_LINES);
        assert_eq!(read_u32_le(&empty_lines, RICH_HEADER_OFF_COLUMN_COUNT), 10);
        assert_eq!(
            RichOutputTables::parse_le_header(&empty_rows),
            Some((RICH_OUTPUT_MAGIC, RICH_OUTPUT_FORMAT_VERSION, 136, 0, RICH_OUTPUT_KIND_ROWS, 16))
        );
        assert_eq!(
            RichOutputTables::parse_le_header(&empty_lines),
            Some((RICH_LINES_MAGIC, RICH_OUTPUT_FORMAT_VERSION, 40, 0, RICH_OUTPUT_KIND_LINES, 10))
        );
        assert_eq!(RichOutputTables::parse_le_header(&empty_rows[..16]), None);
    }

    // 27
    #[test]
    fn ancestor_clip_helper_handles_100k_deep_chain_iteratively() {
        let count = 100_000usize;
        let mut clip_nodes = vec![
            ClipTreeNode { parent_index: None, border_box: [0.0, 0.0, 100.0, 150.0], overflow_clip_rect: None, fixed_position: false };
            count
        ];
        for (index, node) in clip_nodes.iter_mut().enumerate() {
            if index > 0 {
                node.parent_index = Some(index - 1);
            }
        }
        clip_nodes[0].overflow_clip_rect = Some([0.0, 0.0, 80.0, 120.0]);
        let started = Instant::now();
        let resolved = compute_ancestor_clip_rects(&clip_nodes, [0.0, 0.0, 800.0, 600.0]).expect("100k chain");
        let elapsed = started.elapsed();
        assert_eq!(resolved.len(), count);
        assert_eq!(resolved[0].clip_rect, [0.0, 0.0, 100.0, 150.0]);
        assert_eq!(resolved[0].flags & FLAG_CLIPPED, 0);
        assert_eq!(resolved[count - 1].clip_rect, [0.0, 0.0, 80.0, 120.0]);
        assert_eq!(resolved[count - 1].flags & FLAG_CLIPPED, FLAG_CLIPPED);
        assert!(elapsed.as_millis() < 15_000, "100k ancestor clip chain took {elapsed:?}");
    }

    // 28
    #[test]
    fn build_100k_node_chain_performance_and_geometry() {
        let count = 100_000usize;
        let mut records: Vec<BoxRecord> = Vec::with_capacity(count);
        for _ in 0..count {
            records.push(rec([0.0, 0.0, 100.0, 150.0], [0.0, 0.0, 100.0, 150.0], Vec::new()));
        }
        let mut nodes: Vec<RichNodeInput<'_>> = Vec::with_capacity(count);
        for (index, record) in records.iter().enumerate() {
            let mut node = base_node(record);
            node.parent_index = if index == 0 { None } else { Some(index - 1) };
            node.external_node_id = index as u32;
            if index == 0 {
                node.overflow_clip_rect = Some([0.0, 0.0, 80.0, 120.0]);
            }
            nodes.push(node);
        }
        let started = Instant::now();
        let tables = build(&nodes, [0.0, 0.0, 800.0, 600.0]);
        let elapsed = started.elapsed();
        assert_eq!(tables.rows.len(), count);
        assert!(tables.lines.is_empty());
        assert_eq!(tables.rows[0].clip_rect, [0.0, 0.0, 100.0, 150.0]);
        assert!(!tables.rows[0].has_flag(FLAG_CLIPPED));
        assert_eq!(tables.rows[count - 1].clip_rect, [0.0, 0.0, 80.0, 120.0]);
        assert!(tables.rows[count - 1].has_flag(FLAG_CLIPPED));
        assert_eq!(tables.rows[count - 1].external_node_id, (count - 1) as u32);
        assert_eq!(paint_order_key_tree_order(tables.rows[count - 1].paint_order_key), (count - 1) as u32);
        assert_eq!(tables.rows[count - 1].baseline_y, 150.0);
        assert!(!tables.rows[count - 1].has_flag(FLAG_HAS_BASELINE));
        assert!(tables.rows[count - 1].all_finite());
        assert!(elapsed.as_millis() < 15_000, "100k-node iterative build took {elapsed:?}");
    }

    // 29
    #[test]
    fn line_row_all_finite_and_serialization_matches_struct_bits() {
        let line = RichLineRow {
            node_row: 4,
            line_index: 2,
            start_char: 10,
            end_char: 18,
            x: 3.5,
            y: 12.25,
            w: 64.125,
            h: 19.75,
            baseline_y: 26.5,
            flags: LINE_FLAG_LAST | LINE_FLAG_ELLIPSIS,
        };
        assert!(line.all_finite());
        assert!(line.has_flag(LINE_FLAG_ELLIPSIS));
        assert!(!line.has_flag(LINE_FLAG_FIRST));
        let bytes = line.to_le_bytes();
        assert_eq!(bytes.len(), RICH_LINE_STRIDE_BYTES);
        assert_eq!(read_u32_le(&bytes, RICH_LINE_OFF_NODE_ROW), 4);
        assert_eq!(read_u32_le(&bytes, RICH_LINE_OFF_LINE_INDEX), 2);
        assert_eq!(read_u32_le(&bytes, RICH_LINE_OFF_START_CHAR), 10);
        assert_eq!(read_u32_le(&bytes, RICH_LINE_OFF_END_CHAR), 18);
        assert_eq!(read_f32_le(&bytes, RICH_LINE_OFF_X), 3.5);
        assert_eq!(read_f32_le(&bytes, RICH_LINE_OFF_Y), 12.25);
        assert_eq!(read_f32_le(&bytes, RICH_LINE_OFF_W), 64.125);
        assert_eq!(read_f32_le(&bytes, RICH_LINE_OFF_H), 19.75);
        assert_eq!(read_f32_le(&bytes, RICH_LINE_OFF_BASELINE_Y), 26.5);
        assert_eq!(read_u32_le(&bytes, RICH_LINE_OFF_FLAGS), LINE_FLAG_LAST | LINE_FLAG_ELLIPSIS);
    }
}

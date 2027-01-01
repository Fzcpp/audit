// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! ABI v2 会话 → 布局引擎接线桥（`V2LayoutDriver`）。
//!
//! 对应 `docs/ARCHITECTURE-NO-COMPROMISE.md` §3.3「唯一布局引擎 = Rust 增量持久内核
//! （ABI v2）」：把 [`crate::v2_session::V2Session`] 的持久节点列 / children CSR / typed
//! StyleTable / 代次，接到现有 `run_layout_source` 真实布局引擎（flex/grid/block/inline
//! 与持久子树缓存 [`crate::layout::LayoutCache`]）上，产出按行号的布局盒行。
//!
//! 本模块是 crate 内部桥（wasm `air_layout_*` 导出层在 `v2_abi.rs` 中直接薄包一层），遵循以下约束：
//!
//! - **真实引擎**：不写迷你布局求解器。把 v2 节点列适配成 [`LayoutSource`]，调用
//!   `run_layout_source(viewport, source, styles, Some(LayoutCache))`，盒结果直接取
//!   `BoxRecord { rect, content, lines }`（border box / content box / 首基线）。
//! - **样式解码去重与缓存**：[`V2StyleTableCache`] 按 `style_id` 逐条调用
//!   [`style_from_typed_words`]，以 `(style_gen, 128-word 记录内容哈希)` 为缓存键；同一
//!   StyleTable 版本重复调用不重复解码，样式增量只解码变化的 style_id。解码先在局部
//!   候选完成再提交，非法 word 整笔失败且不污染缓存/样式槽。
//! - **flags 覆盖语义**：`v2_tree` 节点 flags 中的 `DISPLAY_NONE` / `FIXED` / `ABSOLUTE` /
//!   `STICKY` 是宿主显式声明，优先于样式槽：若样式槽与 flag 不一致，driver 从同一
//!   128-word 记录出发（仅改 display/position 枚举 word）经 `style_from_typed_words`
//!   解码一条覆盖样式并缓存（`override_map`），保证 `display:none` 子树与脱离文档流
//!   语义对引擎生效。多个 position 位同时置位时优先级 `FIXED > ABSOLUTE > STICKY`。
//!   `TRANSFORM_CB` 映射到 `LayoutSource::transform_containing_block`，
//!   `REPLACED_INTRINSIC` 开启 `intrinsic_w/h` 列（经 `sanitized_intrinsic_pair`）。
//!   无 flag 时样式槽原样生效。
//! - **文本输入 fail-closed**：文本宽度只来自调用方逐行提供的 [`V2TextInput`]（逐字符
//!   `advances` + 字体度量），由 driver 校验后求和，**绝不调用 JS、绝不按 0.5em 猜宽**。
//!   `HAS_TEXT` 节点缺输入 → [`V2LayoutDriverError::TextAdvanceMissing`]；未置
//!   `HAS_TEXT` 却提供输入、`advances` 计数/值非法、度量非法一律结构化报错，不产出
//!   部分结果。
//! - **增量复用**：不手写盒缓存。driver 保存引擎自己的持久子树缓存
//!   （`LayoutCache` entries + `CacheScratch`）与上次运行的节点代次/行身份/文本输入/
//!   viewport。首帧、viewport 变化或行身份（external_id 序列）变化 → 全量失效（清空
//!   引擎缓存按全脏行重排）；否则脏行 = `node_gen` 变化行 ∪ 文本输入变化行 ∪ 调用方
//!   `dirty_rows`，再向上闭包到根，
//!   交给真实 `LayoutCache` 复用干净子树变体；每次仍从引擎 `out` 槽位返回**全量最新**
//!   输出行。增量结果与新建 driver 的全量重排逐行对拍由测试保证。
//! - **确定性输出**：`boxes` 按会话节点列行号 `0..node_count` 升序（= 输入节点列行序，
//!   非 DFS 前序；`external_node_id` 保留用于跨行重排回映射），`lines` 按行号升序、
//!   行内 `line_index` 升序。`display:none` / 无盒节点输出全零盒且 `box_flags == 0`。
//! - **边界**：wasm 导出层只在 `v2_abi.rs`（旧 v1 `audit_*` 导出已在 Phase E 删除）。v2 节点列没有
//!   `tag` / `first_line` 样式槽，`LayoutSource::tag`/`tag_flags`/`first_line_*` 恒为空。
//!   伪元素合成由 `V2AbiSession` 经 `layout::pseudo_box::synthesize_pseudo_rows` 展开为
//!   前序展开视图（M39：`V2AbiSession` 持久缓存该视图，连续 relayout 复用、基础会话变化
//!   时原位更新）后再交给本桥（伪盒获得真实引擎盒/行）；sticky 视口求解
//!   （`layout::positioning::solve_sticky_tree` + Header `scroll_x/y`）与 resolved clip /
//!   伪盒元数据/rich 输出列在 `v2_abi` 输出组装阶段接线。
//!
//! 经 `v2_abi::V2AbiSession` 与 wasm `air_layout_*` 导出面使用；模块级 `allow(dead_code)`
//! 保留给尚未接线的辅助（与 `v2_session` / `v2_tree` / `style::typed_style_v2` 同惯例）。
#![allow(dead_code)]

use crate::fx_hash::{FxHashMap, FxHashSet};
use crate::input::{
    bounded_table_span, is_valid_viewport_dimension, sanitized_intrinsic_pair, FontMetrics,
    InlineEntry, LineBox, TextMetrics, Viewport,
};
use crate::layout::side_tables::V2SideTables;
#[cfg(feature = "hooks-v1")]
use crate::layout::extras::LayoutExtrasTable;
use crate::layout::{
    run_layout_source, CacheScratch, CachedSubtree, CompiledStyle, LayoutCache, LayoutSource,
    TemplateMode, WASM_BODY10_FAST, WASM_BODY11_FAST,
};
#[cfg(all(not(feature = "math-expr-v1"), not(feature = "hooks-v1")))]
use crate::style::style_from_typed_words_with_side;
use crate::style::{
    TypedStyleError, TYPED_STYLE_DISPLAY_KEYWORDS,
    TYPED_STYLE_POSITION_KEYWORDS, TYPED_STYLE_STRIDE_WORDS, TYPED_STYLE_WORD_DISPLAY,
    TYPED_STYLE_WORD_POSITION,
};
use crate::v2_session::V2Session;
use crate::v2_tree::{V2NodeFlags, V2OwnedTreeColumns, V2ValidatedTree};
use std::fmt;

// ABI v2 StyleTable 固定步长：128×u32 / 512 B（§3.3.1）。
const _: () = assert!(TYPED_STYLE_STRIDE_WORDS == 128);

// ---------------------------------------------------------------------------
// Public request / output / error types
// ---------------------------------------------------------------------------

/// 逐节点文本运行输入（调用方按节点列行号提供）。
///
/// 文本宽度由 `advances` 逐字符求和得到（引擎按字符边界断行），driver 不调用任何
/// 宿主测宽回调，也不在缺失时回退 0.5em。调用方必须提供真实度量：
/// - `advances.len() == text.chars().count()`，每个值有限且 `>= 0`；
/// - `ascent` / `descent` 有限且 `>= 0`；
/// - `normal_line_height` 有限且 `> 0`（`line-height: normal` 的自然行高）；
/// - 可选 `line_ascent` / `line_box_height` / `trim_width` / `x_height` 有限且 `>= 0`。
///
/// 派生出的引擎输入：`InlineEntry::Text`（带
/// `width`/`advances`/`text`/`text_offset: 0`）、`TextMetrics`、`FontMetrics`。
#[derive(Clone, Debug, PartialEq)]
pub struct V2TextInput {
    pub text: String,
    /// 逐字符 advance（按 `char` 边界，与 `text.chars()` 一一对应）。
    pub advances: Vec<f32>,
    pub ascent: f32,
    pub descent: f32,
    /// normal 行高（自然行盒高度）。
    pub normal_line_height: f32,
    /// 按实际 line-height 量的行盒上沿；缺省用 `ascent`。
    pub line_ascent: Option<f32>,
    /// 按实际 line-height 量的行盒高；缺省用 `normal_line_height`。
    pub line_box_height: Option<f32>,
    /// 裁掉首尾空白后的宽度（flex 匿名项用）；缺省沿用 `None`（引擎按 `width` 处理）。
    pub trim_width: Option<f32>,
    /// x 高度（`vertical-align: middle` 用）；缺省 0，由引擎自身规则处理。
    pub x_height: Option<f32>,
    /// M271: provider 实测的 U+002D 连字符 advance（px，按运行字号）。
    /// 软连字符 U+00AD 软折行行尾替换用它；`None` = 不可实测，fail-safe 不显形。
    pub soft_hyphen_advance: Option<f32>,
}

/// 一次布局求值的请求：viewport + 额外脏行 + 行索引文本输入。
#[derive(Clone, Copy, Debug)]
pub struct V2LayoutRequest<'a> {
    pub viewport_w: f32,
    pub viewport_h: f32,
    /// 额外强制脏行（会话节点列行号 `0..node_count`）；与 driver 自行推导的变化行一起
    /// 向上闭包到根。viewport 变化/行身份变化/首帧时整体全量失效。
    pub dirty_rows: &'a [u32],
    /// 按会话节点列行号索引的文本输入。空 slice 等价全部 `None`；非空时长度必须等于
    /// `node_count`。`HAS_TEXT` 节点必须提供 `Some`，非文本节点必须为 `None`。
    pub text_inputs: &'a [Option<V2TextInput>],
}

impl<'a> V2LayoutRequest<'a> {
    pub fn new(viewport_w: f32, viewport_h: f32) -> Self {
        Self {
            viewport_w,
            viewport_h,
            dirty_rows: &[],
            text_inputs: &[],
        }
    }

    pub fn with_dirty_rows(mut self, dirty_rows: &'a [u32]) -> Self {
        self.dirty_rows = dirty_rows;
        self
    }

    pub fn with_text_inputs(mut self, text_inputs: &'a [Option<V2TextInput>]) -> Self {
        self.text_inputs = text_inputs;
        self
    }
}

/// 输出盒行标志位。
pub const V2_DRIVER_BOX_FLAG_RECT: u32 = 1 << 0;
pub const V2_DRIVER_BOX_FLAG_CONTENT: u32 = 1 << 1;

/// 每节点一条的布局输出行（真实 `BoxRecord` 字段；`display:none`/无盒节点全零且 flags=0）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct V2DriverBoxRow {
    /// 外部节点 id（来自 `columns.external_node_id`，跨行重排稳定）。
    pub external_node_id: u32,
    /// 会话节点列行号（= `boxes` 中下标）。
    pub row: u32,
    /// border box `[x, y, w, h]`（来自 `BoxRecord::rect`）。
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    /// content box `[x, y, w, h]`（来自 `BoxRecord::content`）。
    pub content_x: f32,
    pub content_y: f32,
    pub content_w: f32,
    pub content_h: f32,
    /// 首行基线 y（`BoxRecord::lines` 第一条的 `baseline`；无行盒为 0.0）。
    pub baseline_y: f32,
    /// 该节点排出的行盒数（`BoxRecord::lines.len()`）。
    pub line_count: u32,
    /// [`V2_DRIVER_BOX_FLAG_RECT`] | [`V2_DRIVER_BOX_FLAG_CONTENT`]（有盒时）；无盒为 0。
    pub box_flags: u32,
}

/// 行盒输出行（来自引擎真实 `LineBox`；按行号升序、行内 `line_index` 升序）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct V2DriverLineRow {
    pub external_node_id: u32,
    pub row: u32,
    pub line_index: u32,
    /// 相对节点文本的字符起止（`char` 边界，与 `V2TextInput::advances` 对齐）。
    pub start: usize,
    pub end: usize,
    pub x: f32,
    pub width: f32,
    pub baseline_y: f32,
    /// M271: 本行在软折行行尾显形的软连字符 advance（px）；`None` = 未显形。
    /// `width` 已包含该 advance。
    pub soft_hyphen: Option<f32>,
    /// M271: 本行的 CSS Text 3 §7.3 justify 每空格分摊量（px）；0 = 未拉伸。
    /// `width` 已包含展开总量。
    pub justify_extra: f32,
}

/// 单次布局求值统计（缓存/解码计数用于测试与后续诊断）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct V2LayoutStats {
    /// 本次基础 StyleTable 经 `style_from_typed_words` 新解码条数（每个变化 style_id ≤1）。
    pub styles_decoded: u32,
    /// 本次从解码缓存复用的基础样式条数。
    pub styles_reused: u32,
    /// 本次因节点 flags 覆盖（display:none / position）新解码的样式条数。
    pub override_styles_decoded: u32,
    /// 本次交给引擎的脏行数（变化行 ∪ 显式脏行，含根祖先闭包）。
    pub dirty_rows: u32,
    /// 本次是否全量失效（首帧 / viewport 变化 / 行身份变化）。
    pub full: bool,
    /// 引擎子树缓存命中 / 未命中 / 重排节点计数（`LayoutCache` 返回的真实统计）。
    pub cache_hits: u32,
    pub cache_misses: u32,
    pub reflow_nodes: u32,
}

/// 单次布局求值结果：全量最新盒行 + 行盒行 + 统计。
#[derive(Clone, Debug, PartialEq)]
pub struct V2LayoutOutput {
    pub boxes: Vec<V2DriverBoxRow>,
    pub lines: Vec<V2DriverLineRow>,
    pub stats: V2LayoutStats,
}

/// driver 错误。任何变体返回时都不产出部分输出；在校验阶段失败时 driver 的运行状态
/// （引擎缓存/代次记录/上次文本输入）保持调用前状态。
#[derive(Clone, Debug, PartialEq)]
pub enum V2LayoutDriverError {
    /// viewport 宽高必须有限、`> 0` 且 `<= MAX_VIEWPORT_DIMENSION`（与引擎入口同口径）。
    InvalidViewport { width: f32, height: f32 },
    /// 扁平 StyleTable word 总数不等于 `style_gen` 条数 × 128。
    StyleTableLengthMismatch { flat_words_len: usize, style_count: usize },
    /// 某 style_id 的 128-word typed 记录解码失败（整笔失败，缓存/样式槽不变）。
    StyleDecode { style_id: u32, source: TypedStyleError },
    /// `text_inputs` 既非空、长度也不等于 `node_count`。
    TextInputLengthMismatch { expected: usize, actual: usize },
    /// 节点带 `HAS_TEXT` flag 但调用方未提供文本输入（fail-closed，绝不猜宽）。
    TextAdvanceMissing { row: u32, external_node_id: u32 },
    /// 节点未置 `HAS_TEXT` flag 却提供了文本输入。
    TextInputWithoutHasTextFlag { row: u32, external_node_id: u32 },
    /// `advances` 长度与文本 `char` 数不一致。
    AdvanceCountMismatch { row: u32, text_chars: usize, advances: usize },
    /// 文本输入数值非有限（advance / 字体度量 / 合计宽度）。
    NonFiniteTextInput { row: u32, field: &'static str, value: f32 },
    /// 文本输入数值为负。
    NegativeTextInput { row: u32, field: &'static str, value: f32 },
    /// `normal_line_height` 必须 `> 0`。
    ZeroNormalLineHeight { row: u32 },
    /// `dirty_rows` 中出现 `row >= node_count`。
    DirtyRowOutOfRange { row: u32, node_count: usize },
}

impl fmt::Display for V2LayoutDriverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            V2LayoutDriverError::InvalidViewport { width, height } => write!(
                f,
                "invalid viewport {width}x{height} (must be finite, > 0 and <= max dimension)"
            ),
            V2LayoutDriverError::StyleTableLengthMismatch {
                flat_words_len,
                style_count,
            } => write!(
                f,
                "style table word length {flat_words_len} does not match {style_count} styles * {TYPED_STYLE_STRIDE_WORDS}"
            ),
            V2LayoutDriverError::StyleDecode { style_id, source } => {
                write!(f, "style {style_id} decode failed: {source}")
            }
            V2LayoutDriverError::TextInputLengthMismatch { expected, actual } => write!(
                f,
                "text_inputs length {actual} does not match node_count {expected} (empty slice allowed)"
            ),
            V2LayoutDriverError::TextAdvanceMissing {
                row,
                external_node_id,
            } => write!(
                f,
                "node row {row} (external {external_node_id}) has HAS_TEXT flag but no text input advances"
            ),
            V2LayoutDriverError::TextInputWithoutHasTextFlag {
                row,
                external_node_id,
            } => write!(
                f,
                "node row {row} (external {external_node_id}) has text input but no HAS_TEXT flag"
            ),
            V2LayoutDriverError::AdvanceCountMismatch {
                row,
                text_chars,
                advances,
            } => write!(
                f,
                "node row {row} has {text_chars} text chars but {advances} advances"
            ),
            V2LayoutDriverError::NonFiniteTextInput { row, field, value } => {
                write!(f, "node row {row} text input `{field}` is not finite ({value})")
            }
            V2LayoutDriverError::NegativeTextInput { row, field, value } => {
                write!(f, "node row {row} text input `{field}` is negative ({value})")
            }
            V2LayoutDriverError::ZeroNormalLineHeight { row } => {
                write!(f, "node row {row} normal_line_height must be > 0")
            }
            V2LayoutDriverError::DirtyRowOutOfRange { row, node_count } => {
                write!(f, "dirty row {row} is out of range for node_count {node_count}")
            }
        }
    }
}

impl std::error::Error for V2LayoutDriverError {}

// ---------------------------------------------------------------------------
// StyleTable decode cache
// ---------------------------------------------------------------------------

/// StyleTable v2 解码缓存统计。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct StyleSyncStats {
    /// 本次经 `style_from_typed_words` 新解码的 style_id 数。
    pub decoded: u32,
    /// 本次复用缓存（`(style_gen, record_hash)` 命中）的 style_id 数。
    pub reused: u32,
}

/// ABI v2 typed StyleTable 解码缓存。
///
/// 调用方持有已编译样式槽（`0..style_count` 对应基础 StyleTable）；本结构只保存每个
/// style_id 上次解码的 `(style_gen, 128-word 内容哈希, 侧表内容哈希)` 与累计解码计数。缓存键
/// 同时包含 `style_gen`、记录哈希与侧表哈希：同一会话无变化提交直接复用；两个不同会话 gen
/// 相同但记录不同也不会误复用；侧表仅部分 style 变化时只重解码内容改变的 style_id。
#[derive(Clone, Debug, Default)]
pub(crate) struct V2StyleTableCache {
    gens: Vec<u64>,
    hashes: Vec<u64>,
    side_hashes: Vec<u64>,
    last_decoded_ids: Vec<u32>,
    decode_count: u64,
}

impl V2StyleTableCache {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 已缓存的基础 style 槽数。
    pub(crate) fn cached_len(&self) -> usize {
        self.gens.len()
    }

    /// 累计 `style_from_typed_words` 调用次数（仅基础 StyleTable，不含 flags 覆盖样式）。
    pub(crate) fn decode_count(&self) -> u64 {
        self.decode_count
    }

    /// 当前已同步的各 style_id 内容代次（与输入 `style_gens` 对齐）。
    pub(crate) fn style_gens(&self) -> &[u64] {
        &self.gens
    }

    /// 当前已同步的各 style_id 128-word 记录内容哈希（与输入表对齐）。
    pub(crate) fn style_hashes(&self) -> &[u64] {
        &self.hashes
    }

    /// 当前已同步的各 style_id 侧表内容哈希（与输入表对齐）。
    pub(crate) fn style_side_hashes(&self) -> &[u64] {
        &self.side_hashes
    }

    /// 最近一次成功 `sync` 实际重解码的 style_id（升序，空表示全部缓存命中）。
    pub(crate) fn decoded_ids(&self) -> &[u32] {
        &self.last_decoded_ids
    }

    /// 丢弃解码缓存（侧表内容变化时强制下一次 `sync` 按新覆盖重解码全部 style）。
    pub(crate) fn clear(&mut self) {
        self.gens.clear();
        self.hashes.clear();
        self.side_hashes.clear();
        self.last_decoded_ids.clear();
    }

    /// 同步基础样式到 `styles[0..style_gens.len()]`。
    ///
    /// - 每个 style_id 每笔至多调用一次 `style_from_typed_words`；缓存命中直接复用
    ///   `styles[id]`。
    /// - 原子性：需要解码的记录全部先在局部候选完成解码，全部成功后才写回 `styles`
    ///   与本缓存；任一失败返回 [`V2LayoutDriverError::StyleDecode`]，`styles`、缓存内容与
    ///   `decode_count` 逐位不变（不产生部分输出）。
    /// - 约定：调用前 `styles.len() >= style_gens.len()`（`0..style_count` 为基础槽位）；
    ///   超出 `style_count` 的尾部槽位（覆盖样式）不由本函数管理，也不会被本函数触碰。
    pub(crate) fn sync(
        &mut self,
        styles: &mut Vec<CompiledStyle>,
        flat_words: &[u32],
        style_gens: &[u64],
        side_tables: &V2SideTables,
        #[cfg(feature = "hooks-v1")] layout_extras: &LayoutExtrasTable,
        #[cfg(feature = "math-expr-v1")] math_exprs: &MathExprTable,
    ) -> Result<StyleSyncStats, V2LayoutDriverError> {
        let style_count = style_gens.len();
        let required = style_count
            .checked_mul(TYPED_STYLE_STRIDE_WORDS)
            .ok_or(V2LayoutDriverError::StyleTableLengthMismatch {
                flat_words_len: flat_words.len(),
                style_count,
            })?;
        if flat_words.len() != required {
            return Err(V2LayoutDriverError::StyleTableLengthMismatch {
                flat_words_len: flat_words.len(),
                style_count,
            });
        }
        debug_assert!(styles.len() >= self.gens.len());

        let mut hashes: Vec<u64> = Vec::with_capacity(style_count);
        let mut side_hashes: Vec<u64> = Vec::with_capacity(style_count);
        let mut pending: Vec<(usize, CompiledStyle)> = Vec::new();
        let mut decoded_ids: Vec<u32> = Vec::new();
        let mut decoded = 0u32;
        let mut reused = 0u32;
        for id in 0..style_count {
            let start = id * TYPED_STYLE_STRIDE_WORDS;
            let words = &flat_words[start..start + TYPED_STYLE_STRIDE_WORDS];
            let hash = hash_style_words(words);
            hashes.push(hash);
            let side_hash = side_tables.style_hash(id as u32);
            #[cfg(feature = "hooks-v1")]
            let side_hash = {
                let extras_hash = layout_extras.row_state_hash(id as u32);
                let mut mixed = side_hash ^ 0x9e37_79b9_7f4a_7c15u64;
                mixed = mixed.rotate_left(17) ^ extras_hash;
                mixed
            };
            #[cfg(feature = "math-expr-v1")]
            let side_hash = {
                let math_hash = math_exprs.row_state_hash(id as u32);
                if math_hash == 0 {
                    side_hash
                } else {
                    let mut mixed = side_hash ^ 0x51ed_270b_8a7d_95b7u64;
                    mixed = mixed.rotate_left(23) ^ math_hash;
                    mixed
                }
            };
            side_hashes.push(side_hash);
            let cached = id < self.gens.len()
                && id < styles.len()
                && self.gens[id] == style_gens[id]
                && self.hashes[id] == hash
                && id < self.side_hashes.len()
                && self.side_hashes[id] == side_hash;
            if cached {
                reused += 1;
            } else {
                let side = side_tables.side_style_for_words(id as u32, words);
                #[cfg(feature = "math-expr-v1")]
                let compiled = crate::style::style_from_typed_words_with_math(
                    words,
                    side.as_ref(),
                    true,
                    math_exprs.row(id as u32),
                    #[cfg(feature = "hooks-v1")]
                    layout_extras.style_for_row(id as u32).as_ref(),
                )
                .map_err(|source| V2LayoutDriverError::StyleDecode {
                    style_id: id as u32,
                    source,
                })?;
                #[cfg(all(not(feature = "math-expr-v1"), feature = "hooks-v1"))]
                let compiled = {
                    let extras_style = layout_extras.style_for_row(id as u32);
                    crate::style::style_from_typed_words_with_side_and_extras(
                        words,
                        side.as_ref(),
                        true,
                        extras_style.as_ref(),
                    )
                }
                .map_err(|source| V2LayoutDriverError::StyleDecode {
                    style_id: id as u32,
                    source,
                })?;
                #[cfg(all(not(feature = "math-expr-v1"), not(feature = "hooks-v1")))]
                let compiled = style_from_typed_words_with_side(
                    words,
                    side.as_ref(),
                    true,
                )
                .map_err(|source| V2LayoutDriverError::StyleDecode {
                    style_id: id as u32,
                    source,
                })?;
                pending.push((id, compiled));
                decoded_ids.push(id as u32);
                decoded += 1;
            }
        }

        // ---- Atomic commit: no fallible operations below this line ----
        for (id, compiled) in pending {
            if id < styles.len() {
                styles[id] = compiled;
            } else {
                styles.push(compiled);
            }
        }
        self.gens = style_gens.to_vec();
        self.hashes = hashes;
        self.side_hashes = side_hashes;
        self.last_decoded_ids = decoded_ids;
        self.decode_count = self.decode_count.saturating_add(u64::from(decoded));
        Ok(StyleSyncStats { decoded, reused })
    }
}

fn hash_style_words(words: &[u32]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for &word in words {
        for byte in word.to_le_bytes() {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x100_0000_01b3);
        }
    }
    hash
}

#[cfg(feature = "math-expr-v1")]
pub const MXM1_MAGIC: u32 = 0x314d_584d;
#[cfg(feature = "math-expr-v1")]
pub const MXM1_VERSION: u32 = 1;
#[cfg(feature = "math-expr-v1")]
pub const MXM1_HEADER_BYTES: usize = 24;
#[cfg(feature = "math-expr-v1")]
pub const MXM1_RECORD_WORDS: usize = 4;

pub const MATH_EXPR_PROP_WIDTH: u32 = 1;
pub const MATH_EXPR_PROP_HEIGHT: u32 = 2;
pub const MATH_EXPR_PROP_MIN_WIDTH: u32 = 3;
pub const MATH_EXPR_PROP_MAX_WIDTH: u32 = 4;
pub const MATH_EXPR_PROP_MIN_HEIGHT: u32 = 5;
pub const MATH_EXPR_PROP_MAX_HEIGHT: u32 = 6;
pub const MATH_EXPR_PROP_LEFT: u32 = 7;
pub const MATH_EXPR_PROP_RIGHT: u32 = 8;
pub const MATH_EXPR_PROP_TOP: u32 = 9;
pub const MATH_EXPR_PROP_BOTTOM: u32 = 10;

#[cfg(feature = "math-expr-v1")]
const MXM1_MAX_RECORDS: usize = 1024 * 1024;

#[cfg(feature = "math-expr-v1")]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MathExprStyleRow {
    pub math: [Option<String>; 10],
    pub math_mask: u32,
    pub orig_margin_px: [f32; 4],
    pub margin_auto_mask: u32,
}

#[cfg(feature = "math-expr-v1")]
impl MathExprStyleRow {
    pub fn is_empty(&self) -> bool {
        self.math_mask == 0 && self.margin_auto_mask == 0 && self.orig_margin_px.iter().all(|v| *v == 0.0)
    }

    pub fn state_hash(&self) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        let mut mix = |b: u8| {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x100_0000_01b3);
        };
        for b in self.math_mask.to_le_bytes() {
            mix(b);
        }
        for v in self.orig_margin_px {
            for b in v.to_bits().to_le_bytes() {
                mix(b);
            }
        }
        for b in self.margin_auto_mask.to_le_bytes() {
            mix(b);
        }
        for expr in &self.math {
            match expr {
                Some(s) => {
                    mix(1);
                    for b in s.as_bytes() {
                        mix(*b);
                    }
                }
                None => mix(0),
            }
        }
        hash
    }
}

#[cfg(feature = "math-expr-v1")]
thread_local! {
    static MATH_EXPR_OVERRIDES: std::cell::RefCell<MathExprTable> =
        const { std::cell::RefCell::new(MathExprTable::new()) };
}

#[cfg(feature = "math-expr-v1")]
#[derive(Clone, Debug, Default)]
pub struct MathExprTable {
    rows: std::collections::BTreeMap<u32, MathExprStyleRow>,
    generation: u64,
}

#[cfg(feature = "math-expr-v1")]
impl MathExprTable {
    pub const fn new() -> Self {
        Self {
            rows: std::collections::BTreeMap::new(),
            generation: 0,
        }
    }

    pub fn row(&self, style_key: u32) -> Option<&MathExprStyleRow> {
        self.rows.get(&style_key)
    }

    pub fn row_state_hash(&self, style_key: u32) -> u64 {
        match self.rows.get(&style_key) {
            Some(row) => row.state_hash(),
            None => 0,
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }
}

#[cfg(feature = "math-expr-v1")]
pub(crate) fn math_expr_table_snapshot() -> MathExprTable {
    MATH_EXPR_OVERRIDES.with(|cell| cell.borrow().clone())
}

#[cfg(feature = "math-expr-v1")]
pub(crate) fn replace_math_expr_table(
    new_rows: std::collections::BTreeMap<u32, MathExprStyleRow>,
) -> u64 {
    MATH_EXPR_OVERRIDES.with(|cell| {
        let mut guard = cell.borrow_mut();
        if guard.rows != new_rows {
            guard.rows = new_rows;
            guard.generation = guard.generation.saturating_add(1);
        }
        guard.generation
    })
}

/// Decode an `MXM1` v1 byte stream into per-`style_key` override rows.
///
/// Exact layout (all integers little-endian):
/// - Header (24 B): `[magic, version, recordCount C, marginRecordCount M, flags=0, reserved=0]`.
/// - `M` margin records at offset 24, each 7 u32 words (28 B):
///   `[styleKey u32, origTopPx f32bits, origRightPx f32bits, origBottomPx f32bits, origLeftPx f32bits, marginAutoMask u32 (0..=0xf), reserved u32 = 0]`.
/// - Math records follow immediately at `24 + M * 28`, each `[styleKey u32, propCode u32 (1..=10), byteLen u32, utf8Bytes[byteLen]]` packed with NO alignment padding between records.
/// - Total byte length must equal `24 + M * 28 + sum(12 + byteLen_i)` EXACTLY (no trailing bytes).
/// - `styleKey` is `u32` non-zero or zero (any u32 style key / style row index); `propCode` in `1..=10` (1=width, 2=height, 3=minWidth, 4=maxWidth, 5=minHeight, 6=maxHeight, 7=left, 8=right, 9=top, 10=bottom); `utf8Bytes` must be non-empty valid UTF-8 CSS math expression (`calc(`/`min(`/`max(`/`clamp(` prefix); duplicate `(styleKey, propCode)` or duplicate `styleKey` margin records fail closed.
#[cfg(feature = "math-expr-v1")]
pub fn decode_mxm1_stream(bytes: &[u8]) -> Result<std::collections::BTreeMap<u32, MathExprStyleRow>, u32> {
    if bytes.len() < MXM1_HEADER_BYTES {
        return Err(1);
    }
    let word = |at: usize| -> u32 {
        u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
    };
    if word(0) != MXM1_MAGIC {
        return Err(2);
    }
    if word(4) != MXM1_VERSION {
        return Err(3);
    }
    let math_count = word(8) as usize;
    let margin_count = word(12) as usize;
    let flags = word(16);
    let reserved = word(20);
    if flags != 0 || reserved != 0 {
        return Err(4);
    }
    if math_count > MXM1_MAX_RECORDS || margin_count > MXM1_MAX_RECORDS {
        return Err(5);
    }
    let margin_bytes = margin_count.checked_mul(28).ok_or(6u32)?;
    let mut offset = MXM1_HEADER_BYTES.checked_add(margin_bytes).ok_or(6u32)?;
    if offset > bytes.len() {
        return Err(6);
    }
    let mut rows: std::collections::BTreeMap<u32, MathExprStyleRow> = std::collections::BTreeMap::new();
    let mut margin_keys = std::collections::HashSet::new();
    let mut moffset = MXM1_HEADER_BYTES;
    for _ in 0..margin_count {
        let style_key = word(moffset);
        let top = f32::from_bits(word(moffset + 4));
        let right = f32::from_bits(word(moffset + 8));
        let bottom = f32::from_bits(word(moffset + 12));
        let left = f32::from_bits(word(moffset + 16));
        let auto_mask = word(moffset + 20);
        let m_reserved = word(moffset + 24);
        moffset += 28;
        if !top.is_finite() || !right.is_finite() || !bottom.is_finite() || !left.is_finite() {
            return Err(7);
        }
        if auto_mask > 0xf || m_reserved != 0 {
            return Err(8);
        }
        if !margin_keys.insert(style_key) {
            return Err(9);
        }
        rows.entry(style_key).or_default().orig_margin_px = [top, right, bottom, left];
        rows.get_mut(&style_key).unwrap().margin_auto_mask = auto_mask;
    }

    let mut seen_math = std::collections::HashSet::new();
    for _ in 0..math_count {
        if offset + 12 > bytes.len() {
            return Err(10);
        }
        let style_key = word(offset);
        let prop_code = word(offset + 4);
        let byte_len = word(offset + 8) as usize;
        offset += 12;
        let end = offset.checked_add(byte_len).ok_or(10u32)?;
        if end > bytes.len() {
            return Err(10);
        }
        if !(1..=10).contains(&prop_code) {
            return Err(11);
        }
        if byte_len == 0 {
            return Err(12);
        }
        if !seen_math.insert((style_key, prop_code)) {
            return Err(13);
        }
        let text = std::str::from_utf8(&bytes[offset..end]).map_err(|_| 14u32)?;
        if !is_valid_math_expr_text(text) {
            return Err(15);
        }
        offset = end;
        let entry = rows.entry(style_key).or_default();
        entry.math[(prop_code - 1) as usize] = Some(text.to_string());
        entry.math_mask |= 1u32 << (prop_code - 1);
    }
    if offset != bytes.len() {
        return Err(16);
    }
    rows.retain(|_, row| !row.is_empty());
    Ok(rows)
}

#[cfg(feature = "math-expr-v1")]
fn is_valid_math_expr_text(text: &str) -> bool {
    let trimmed = text.trim();
    for name in ["calc", "min", "max", "clamp"] {
        if trimmed.len() > name.len()
            && trimmed.as_bytes()[..name.len()].eq_ignore_ascii_case(name.as_bytes())
        {
            let rest = trimmed[name.len()..].trim_start();
            if rest.starts_with('(') && rest.ends_with(')') {
                return crate::style::resolved(trimmed, 100.0, 16.0, 8.0).is_some();
            }
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Text input derivation
// ---------------------------------------------------------------------------

/// 引擎消费的逐行文本包（按行号直存避免哈希查找）。
struct V2RowText {
    text: String,
    inline: Vec<InlineEntry>,
    text_metrics: TextMetrics,
    font_metrics: FontMetrics,
}

fn check_text_metric(
    row: u32,
    field: &'static str,
    value: f32,
) -> Result<(), V2LayoutDriverError> {
    if !value.is_finite() {
        return Err(V2LayoutDriverError::NonFiniteTextInput { row, field, value });
    }
    if value < 0.0 {
        return Err(V2LayoutDriverError::NegativeTextInput { row, field, value });
    }
    Ok(())
}

fn build_row_text(row: u32, input: &V2TextInput) -> Result<V2RowText, V2LayoutDriverError> {
    let text_chars = input.text.chars().count();
    if input.advances.len() != text_chars {
        return Err(V2LayoutDriverError::AdvanceCountMismatch {
            row,
            text_chars,
            advances: input.advances.len(),
        });
    }
    let mut width = 0.0f32;
    for &advance in &input.advances {
        check_text_metric(row, "advances", advance)?;
        width += advance;
    }
    check_text_metric(row, "advance_sum", width)?;
    check_text_metric(row, "ascent", input.ascent)?;
    check_text_metric(row, "descent", input.descent)?;
    check_text_metric(row, "normal_line_height", input.normal_line_height)?;
    if input.normal_line_height <= 0.0 {
        return Err(V2LayoutDriverError::ZeroNormalLineHeight { row });
    }
    if let Some(value) = input.line_ascent {
        check_text_metric(row, "line_ascent", value)?;
    }
    if let Some(value) = input.line_box_height {
        check_text_metric(row, "line_box_height", value)?;
    }
    if let Some(value) = input.trim_width {
        check_text_metric(row, "trim_width", value)?;
    }
    if let Some(value) = input.x_height {
        check_text_metric(row, "x_height", value)?;
    }

    let line_ascent = input.line_ascent.unwrap_or(input.ascent);
    let line_box_height = input.line_box_height.unwrap_or(input.normal_line_height);
    let normal_line_height = Some(input.normal_line_height);
    let inline = vec![InlineEntry::Text {
        width,
        ascent: input.ascent,
        descent: input.descent,
        normal_line_height,
        trim_width: input.trim_width,
        strut_ascent: input.ascent,
        text: Some(input.text.clone()),
        text_offset: Some(0),
        advances: Some(input.advances.clone()),
        soft_hyphen_advance: input.soft_hyphen_advance,
        line_ascent,
        line_box_height,
        advance_only: false,
        natural_line_height: normal_line_height,
        first_line: None,
    }];
    let text_metrics = TextMetrics {
        width,
        ascent: input.ascent,
        descent: input.descent,
        normal_line_height,
        x_height: input.x_height.unwrap_or(0.0),
        strut_ascent: input.ascent,
        line_ascent,
        line_box_height,
    };
    let font_metrics = FontMetrics {
        ascent: input.ascent,
        descent: input.descent,
        strut_ascent: input.ascent,
        normal_line_height,
        line_ascent,
        line_box_height,
        primary_normal_line_height: normal_line_height,
        primary_line_ascent: Some(input.ascent),
    };
    Ok(V2RowText {
        text: input.text.clone(),
        inline,
        text_metrics,
        font_metrics,
    })
}

// ---------------------------------------------------------------------------
// Node flags overrides (display:none / position)
// ---------------------------------------------------------------------------

const OVERRIDE_DISPLAY_NONE: u32 = 1 << 0;
const OVERRIDE_POSITION_SHIFT: u32 = 1;

fn enum_code(table: &[&str], keyword: &str) -> Option<u32> {
    table
        .iter()
        .position(|item| *item == keyword)
        .map(|index| index as u32)
}

fn position_keyword_for_code(code: u32) -> Option<&'static str> {
    match code {
        1 => Some("fixed"),
        2 => Some("absolute"),
        3 => Some("sticky"),
        _ => None,
    }
}

/// 节点 flags → 覆盖变体位。bit0 = display:none；bit1..2 = position 覆盖码
/// （1 fixed / 2 absolute / 3 sticky，优先级 FIXED > ABSOLUTE > STICKY）。
fn override_variant_of_flags(flags: u32) -> u32 {
    let mut variant = 0u32;
    if flags & V2NodeFlags::DISPLAY_NONE != 0 {
        variant |= OVERRIDE_DISPLAY_NONE;
    }
    let position = if flags & V2NodeFlags::FIXED != 0 {
        1
    } else if flags & V2NodeFlags::ABSOLUTE != 0 {
        2
    } else if flags & V2NodeFlags::STICKY != 0 {
        3
    } else {
        0
    };
    variant |= position << OVERRIDE_POSITION_SHIFT;
    variant
}

fn override_variant_is_noop(style: &CompiledStyle, variant: u32) -> bool {
    if variant & OVERRIDE_DISPLAY_NONE != 0 && style.display() != "none" {
        return false;
    }
    let position = (variant >> OVERRIDE_POSITION_SHIFT) & 3;
    if let Some(keyword) = position_keyword_for_code(position) {
        if style.position() != keyword {
            return false;
        }
    }
    true
}

fn override_style_words(base_words: &[u32], variant: u32) -> Vec<u32> {
    let mut words = base_words[..TYPED_STYLE_STRIDE_WORDS].to_vec();
    if variant & OVERRIDE_DISPLAY_NONE != 0 {
        words[TYPED_STYLE_WORD_DISPLAY] =
            enum_code(&TYPED_STYLE_DISPLAY_KEYWORDS, "none").expect("display table has none");
    }
    let position = (variant >> OVERRIDE_POSITION_SHIFT) & 3;
    if let Some(keyword) = position_keyword_for_code(position) {
        words[TYPED_STYLE_WORD_POSITION] =
            enum_code(&TYPED_STYLE_POSITION_KEYWORDS, keyword).expect("position table has keyword");
    }
    words
}

// ---------------------------------------------------------------------------
// LayoutSource adapter
// ---------------------------------------------------------------------------

const V2_NODE_FLAG_BUTTON_TAG: u32 = 1 << 7;

struct V2SourceBuffers {
    live: Vec<usize>,
    roots: Vec<usize>,
    children_offsets: Vec<usize>,
    children_flat: Vec<usize>,
    parents: Vec<Option<usize>>,
    style_indices: Vec<usize>,
    intrinsic: Vec<Option<[f32; 2]>>,
    col_spans: Vec<usize>,
    row_spans: Vec<usize>,
    tag_flags: Vec<u8>,
    transform_cb: Vec<bool>,
    texts: Vec<Option<V2RowText>>,
    fixed_slots: Vec<usize>,
}

impl V2SourceBuffers {
    fn build(
        columns: &V2OwnedTreeColumns,
        tree: &V2ValidatedTree,
        style_indices: Vec<usize>,
        styles: &[CompiledStyle],
        texts: Vec<Option<V2RowText>>,
        #[cfg(feature = "hooks-v1")] layout_extras: &LayoutExtrasTable,
    ) -> Self {
        let n = columns.parent_index.len();
        let live: Vec<usize> = (0..n).collect();
        let roots: Vec<usize> = tree.root_rows().iter().map(|&row| row as usize).collect();
        let children_offsets: Vec<usize> =
            tree.child_offset().iter().map(|&value| value as usize).collect();
        let children_flat: Vec<usize> =
            tree.child_index().iter().map(|&row| row as usize).collect();
        let parents: Vec<Option<usize>> = (0..n as u32)
            .map(|row| tree.parent_of_row(row).map(|parent| parent as usize))
            .collect();
        let mut intrinsic = Vec::with_capacity(n);
        let mut col_spans = Vec::with_capacity(n);
        let mut row_spans = Vec::with_capacity(n);
        let mut tag_flags = Vec::with_capacity(n);
        let mut transform_cb = Vec::with_capacity(n);
        let mut fixed_slots = Vec::new();
        for row in 0..n {
            let flags = columns.flags[row];
            let pseudo_bits = flags & V2NodeFlags::PSEUDO_KIND_MASK;
            let is_button = flags & V2_NODE_FLAG_BUTTON_TAG != 0
                && pseudo_bits == 0
                && styles[style_indices[row]].display() != "table-cell";
            tag_flags.push(if is_button { crate::layout::TAG_BUTTON } else { 0 });
            intrinsic.push(if flags & V2NodeFlags::REPLACED_INTRINSIC != 0 {
                sanitized_intrinsic_pair(columns.intrinsic_w[row], columns.intrinsic_h[row])
            } else {
                None
            });
            #[cfg(feature = "hooks-v1")]
            {
                let mut col_span = columns.col_span[row];
                let mut row_span = columns.row_span[row];
                if let Some(extras_row) = layout_extras.row(row as u32) {
                    if extras_row.has_flag(crate::layout::extras::LAYOUT_EXTRAS_FLAG_TABLE_SPAN) {
                        if extras_row.table_span_col != 0 {
                            col_span = extras_row.table_span_col as u16;
                        }
                        if extras_row.table_span_row != 0 {
                            row_span = extras_row.table_span_row as u16;
                        }
                    }
                }
                col_spans.push(bounded_table_span(col_span as usize));
                row_spans.push(bounded_table_span(row_span as usize));
            }
            #[cfg(not(feature = "hooks-v1"))]
            {
                col_spans.push(bounded_table_span(columns.col_span[row] as usize));
                row_spans.push(bounded_table_span(columns.row_span[row] as usize));
            }
            transform_cb.push(flags & V2NodeFlags::TRANSFORM_CB != 0);
            if styles[style_indices[row]].is_fixed() {
                fixed_slots.push(row);
            }
        }
        Self {
            live,
            roots,
            children_offsets,
            children_flat,
            parents,
            style_indices,
            intrinsic,
            col_spans,
            row_spans,
            tag_flags,
            transform_cb,
            texts,
            fixed_slots,
        }
    }
}

#[derive(Clone, Copy)]
struct V2Source<'a> {
    columns: &'a V2OwnedTreeColumns,
    buffers: &'a V2SourceBuffers,
}

impl<'a> LayoutSource<'a> for V2Source<'a> {
    fn slot_count(&self) -> usize {
        self.columns.parent_index.len()
    }

    fn live_slots(&self) -> &'a [usize] {
        &self.buffers.live
    }

    fn roots(&self) -> &'a [usize] {
        &self.buffers.roots
    }

    fn children(&self, index: usize) -> &'a [usize] {
        let offsets = &self.buffers.children_offsets;
        if index + 1 >= offsets.len() {
            return &[];
        }
        let start = offsets[index];
        let end = offsets[index + 1];
        &self.buffers.children_flat[start..end]
    }

    fn parent(&self, index: usize) -> Option<usize> {
        self.buffers.parents.get(index).copied().flatten()
    }

    fn lookup_path(&self, _path: &str) -> Option<usize> {
        None
    }

    fn style_index(&self, index: usize) -> usize {
        self.buffers.style_indices.get(index).copied().unwrap_or(0)
    }

    fn first_line_style_index(&self, _index: usize) -> Option<usize> {
        None
    }

    fn first_line_font_metrics(&self, _index: usize) -> Option<&'a FontMetrics> {
        None
    }

    fn text(&self, index: usize) -> &'a str {
        self.buffers
            .texts
            .get(index)
            .and_then(|entry| entry.as_ref())
            .map(|entry| entry.text.as_str())
            .unwrap_or("")
    }

    fn tag(&self, index: usize) -> &'a str {
        if self.buffers.tag_flags.get(index).copied().unwrap_or(0) & crate::layout::TAG_BUTTON != 0 {
            "button"
        } else {
            ""
        }
    }

    fn tag_flags(&self, index: usize) -> u8 {
        self.buffers.tag_flags.get(index).copied().unwrap_or(0)
    }

    fn intrinsic(&self, index: usize) -> Option<[f32; 2]> {
        self.buffers.intrinsic.get(index).copied().flatten()
    }

    fn col_span(&self, index: usize) -> usize {
        self.buffers.col_spans.get(index).copied().unwrap_or(1)
    }

    fn row_span(&self, index: usize) -> usize {
        self.buffers.row_spans.get(index).copied().unwrap_or(1)
    }

    fn transform_containing_block(&self, index: usize) -> bool {
        self.buffers.transform_cb.get(index).copied().unwrap_or(false)
    }

    fn text_metrics(&self, index: usize) -> Option<&'a TextMetrics> {
        self.buffers
            .texts
            .get(index)
            .and_then(|entry| entry.as_ref())
            .map(|entry| &entry.text_metrics)
    }

    fn font_metrics(&self, index: usize) -> Option<&'a FontMetrics> {
        self.buffers
            .texts
            .get(index)
            .and_then(|entry| entry.as_ref())
            .map(|entry| &entry.font_metrics)
    }

    fn inline(&self, index: usize) -> Option<&'a Vec<InlineEntry>> {
        self.buffers
            .texts
            .get(index)
            .and_then(|entry| entry.as_ref())
            .map(|entry| &entry.inline)
    }

    fn metrics_rev(&self, _index: usize) -> u32 {
        0
    }

    fn fixed_slots(&self) -> Option<&'a [usize]> {
        Some(&self.buffers.fixed_slots)
    }

    fn inline_tree_flow(&self) -> bool {
        true
    }
}

/// 同一行 9 列（parent/style_id/flags/text_run_id/intrinsic_w/h/col_span/row_span/
/// external_node_id）按 bit 精确相等；`-0.0` 与 `+0.0` 视为不同（与 `v2_session` 同口径）。
fn row_columns_bit_equal(
    previous: &V2OwnedTreeColumns,
    current: &V2OwnedTreeColumns,
    row: usize,
) -> bool {
    if row >= previous.parent_index.len() || row >= current.parent_index.len() {
        return false;
    }
    previous.parent_index[row] == current.parent_index[row]
        && previous.style_id[row] == current.style_id[row]
        && previous.flags[row] == current.flags[row]
        && previous.text_run_id[row] == current.text_run_id[row]
        && previous.intrinsic_w[row].to_bits() == current.intrinsic_w[row].to_bits()
        && previous.intrinsic_h[row].to_bits() == current.intrinsic_h[row].to_bits()
        && previous.col_span[row] == current.col_span[row]
        && previous.row_span[row] == current.row_span[row]
        && previous.external_node_id[row] == current.external_node_id[row]
}

/// 指定 style_id 的 `(style_gen, 128-word 内容哈希)` 签名是否一致；缺失槽位视为不一致。
fn style_signature_match(
    previous_gens: &[u64],
    previous_hashes: &[u64],
    current_gens: &[u64],
    current_hashes: &[u64],
    style_id: u32,
) -> bool {
    let index = style_id as usize;
    previous_gens.get(index) == current_gens.get(index)
        && previous_hashes.get(index) == current_hashes.get(index)
}

/// 脏行推导用的完整样式签名：基础样式 `(style_gen, 记录哈希)` 或该 style 的侧表内容哈希
/// 任一变化即视为行样式改变（侧表变化不推进 `style_gen`，必须靠侧表哈希单独标脏）。
fn style_signature_match_with_side(
    previous_gens: &[u64],
    previous_hashes: &[u64],
    previous_side_hashes: &[u64],
    current_gens: &[u64],
    current_hashes: &[u64],
    current_side_hashes: &[u64],
    style_id: u32,
) -> bool {
    style_signature_match(previous_gens, previous_hashes, current_gens, current_hashes, style_id)
        && previous_side_hashes.get(style_id as usize) == current_side_hashes.get(style_id as usize)
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/// v2 会话 → 真实布局引擎的增量 driver。
///
/// 跨调用保持：typed StyleTable 解码缓存、引擎持久子树缓存（`LayoutCache` 的
/// `entries` + `CacheScratch`）、上次运行的 viewport / 行身份（`external_node_id`
/// 序列）/ `node_gen` / 9 列快照 / StyleTable 签名 / 文本输入，用于推导增量脏行集合。
///
/// 引擎 `LayoutCache` 按 slot 下标 + 上下文键缓存，不含节点自身样式与子结构；同一会话
/// 内这些变化会推进引用行 `node_gen`，driver 再做祖先闭包。跨 `V2Session` 复用一个 driver
/// 时两个新会话的 `node_gen` 都从 1 开始，因此增量分支还做**血缘碰撞检测**：若某行
/// `node_gen` 与上次相同、但该行 9 列或引用 style 的 `(style_gen, 记录哈希)` 与上次不同，
/// 则判定上次运行来自别的会话状态并强制全量失效（全脏行 + 清空引擎缓存/scratch；
/// 已解码样式缓存保留）。结构边变化（parent_index 改写）还会显式标脏旧父行。侧表变化各
/// style 独立：只有内容哈希改变的 style_id 重新解码，引用这些样式（或受 flags 覆盖）的行
/// 在增量分支按侧表哈希差异标脏，其余行与引擎缓存继续复用。输出仍是每次引擎求值后的
/// 全量最新行（`out_boxes` 逐槽位提取），不手写局部盒缓存。
pub struct V2LayoutDriver {
    style_cache: V2StyleTableCache,
    /// 当前生效的 ABI v2 侧表（grid/table/display 覆盖）；驱动解码样式时按 style_id 合并。
    side_tables: V2SideTables,
    /// M462 `hooks-v1` 类型化 layout extras 表（按 style 行索引）；驱动解码样式与 source
    /// buffer 时并入内部 side record（空表 = 无覆盖，默认特性路径行为不变）。
    #[cfg(feature = "hooks-v1")]
    layout_extras: LayoutExtrasTable,
    /// 连续样式切片：`0..style_count` 为基础解码样式，尾部为 flags 覆盖样式。
    styles: Vec<CompiledStyle>,
    /// `(style_id, override_variant)` → `styles` 下标。
    override_map: FxHashMap<(u32, u32), usize>,
    override_decode_count: u64,
    /// 引擎持久子树缓存（真正由 `LayoutCache` 读写）。
    cache_entries: FxHashMap<usize, Vec<CachedSubtree>>,
    cache_scratch: CacheScratch,
    has_last_run: bool,
    last_viewport_bits: (u32, u32),
    last_row_external: Vec<u32>,
    last_node_gen: Vec<u64>,
    /// 上次成功运行的 9 列快照（bit 比较），用于跨会话血缘碰撞与旧父行标脏。
    last_columns: V2OwnedTreeColumns,
    /// 上次成功运行同步后的 StyleTable 签名 `(style_gen[], 记录哈希[], 侧表哈希[])`。
    last_style_gens: Vec<u64>,
    last_style_hashes: Vec<u64>,
    last_style_side_hashes: Vec<u64>,
    last_text_inputs: Vec<Option<V2TextInput>>,
    layout_run_count: u64,
}

impl Default for V2LayoutDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl V2LayoutDriver {
    pub fn new() -> Self {
        Self {
            style_cache: V2StyleTableCache::new(),
            side_tables: V2SideTables::default(),
            #[cfg(feature = "hooks-v1")]
            layout_extras: LayoutExtrasTable::default(),
            styles: Vec::new(),
            override_map: FxHashMap::default(),
            override_decode_count: 0,
            cache_entries: FxHashMap::default(),
            cache_scratch: CacheScratch::default(),
            has_last_run: false,
            last_viewport_bits: (0, 0),
            last_row_external: Vec::new(),
            last_node_gen: Vec::new(),
            last_columns: V2OwnedTreeColumns::default(),
            last_style_gens: Vec::new(),
            last_style_hashes: Vec::new(),
            last_style_side_hashes: Vec::new(),
            last_text_inputs: Vec::new(),
            layout_run_count: 0,
        }
    }

    /// 丢弃引擎子树缓存与代次/文本记录（下次 `run` 按首帧全量重排；已解码样式缓存保留）。
    pub fn reset(&mut self) {
        // 覆盖样式依赖上次的 flags 组合，清空映射时一并截掉尾部覆盖槽，避免遗留无人引用的样式。
        self.styles.truncate(self.style_cache.cached_len());
        self.override_map.clear();
        self.cache_entries.clear();
        self.cache_scratch = CacheScratch::default();
        self.has_last_run = false;
        self.last_viewport_bits = (0, 0);
        self.last_row_external.clear();
        self.last_node_gen.clear();
        self.last_columns = V2OwnedTreeColumns::default();
        self.last_style_gens.clear();
        self.last_style_hashes.clear();
        self.last_style_side_hashes.clear();
        self.last_text_inputs.clear();
    }

    /// 更新 ABI v2 侧表；内容变化时按 style_id 粒度失效：不整体清空已解码样式缓存
    /// （`V2StyleTableCache` 逐 style 比对侧表哈希，仅重解码变化 style），只丢弃受影响
    /// style 的 flags 覆盖槽；引擎子树缓存与上次运行记录保留，下一次 `run` 的逐行样式
    /// 签名（含侧表哈希）只把引用变化 style 的行及其祖先标脏。
    pub fn set_side_tables(&mut self, side_tables: &V2SideTables) {
        if *side_tables == self.side_tables {
            return;
        }
        let changed = if self.side_tables.invalidates_all_styles(side_tables) {
            let mut keys: Vec<u32> = self.override_map.keys().map(|key| key.0).collect();
            keys.sort_unstable();
            keys.dedup();
            keys
        } else {
            self.side_tables.changed_style_ids(side_tables)
        };
        self.side_tables = side_tables.clone();
        self.drop_override_slots_for_styles(&changed);
    }

    /// M462 `hooks-v1`: 更新类型化 layout extras 表；内容变化时按 style_id 粒度失效
    /// （`V2StyleTableCache` 逐 style 比对行内容哈希，只重解码引用变化 style 的行及其祖先）。
    #[cfg(feature = "hooks-v1")]
    pub fn set_layout_extras(&mut self, layout_extras: &LayoutExtrasTable) {
        if *layout_extras == self.layout_extras {
            return;
        }
        let mut changed: Vec<u32> = Vec::new();
        let max_rows = layout_extras.row_count().max(self.layout_extras.row_count());
        for row in 0..max_rows as u32 {
            if layout_extras.row_state_hash(row) != self.layout_extras.row_state_hash(row) {
                changed.push(row);
            }
        }
        self.layout_extras = layout_extras.clone();
        self.drop_override_slots_for_styles(&changed);
    }

    /// 当前生效的类型化 layout extras 表。
    #[cfg(feature = "hooks-v1")]
    pub fn layout_extras(&self) -> &LayoutExtrasTable {
        &self.layout_extras
    }

    /// 丢弃 `changed_style_ids` 的 flags 覆盖样式槽（其余覆盖槽按 `(style_id, variant)`
    /// 升序重排，保持确定性下标），不触碰基础样式槽与 `style_cache`。
    fn drop_override_slots_for_styles(&mut self, changed_style_ids: &[u32]) {
        if changed_style_ids.is_empty() || self.override_map.is_empty() {
            return;
        }
        let mut kept: Vec<((u32, u32), usize)> = Vec::new();
        for (&key, &index) in &self.override_map {
            if changed_style_ids.binary_search(&key.0).is_err() {
                kept.push((key, index));
            }
        }
        if kept.len() == self.override_map.len() {
            return;
        }
        kept.sort_unstable_by_key(|&(key, _)| key);
        let base_len = self.style_cache.cached_len();
        let mut old_slots: Vec<Option<CompiledStyle>> = std::mem::take(&mut self.styles)
            .into_iter()
            .map(Some)
            .collect();
        let mut new_styles: Vec<CompiledStyle> = Vec::with_capacity(base_len + kept.len());
        for slot in old_slots.iter_mut().take(base_len) {
            if let Some(style) = slot.take() {
                new_styles.push(style);
            }
        }
        self.override_map.clear();
        for (key, old_index) in kept {
            if let Some(style) = old_slots.get_mut(old_index).and_then(Option::take) {
                let new_index = new_styles.len();
                new_styles.push(style);
                self.override_map.insert(key, new_index);
            }
        }
        self.styles = new_styles;
    }

    /// 当前生效的 ABI v2 侧表。
    pub fn side_tables(&self) -> &V2SideTables {
        &self.side_tables
    }

    /// 累计基础 StyleTable `style_from_typed_words` 解码次数。
    pub fn style_decode_count(&self) -> u64 {
        self.style_cache.decode_count()
    }

    /// 累计 flags 覆盖样式解码次数。
    pub fn override_style_decode_count(&self) -> u64 {
        self.override_decode_count
    }

    pub fn layout_run_count(&self) -> u64 {
        self.layout_run_count
    }

    /// 当前样式切片长度（基础 + 已缓存覆盖样式）。
    pub fn cached_style_slot_count(&self) -> usize {
        self.styles.len()
    }

    /// 对当前会话状态与请求求值一次布局，返回全量最新输出行。
    ///
    /// 校验顺序固定（任一失败返回 `Err` 且不更新运行状态/上次代次）：
    /// 1. viewport 合法；
    /// 2. `text_inputs` 长度（0 或 `node_count`）与 `dirty_rows` 越界；
    /// 3. 逐行文本输入校验与引擎文本包构造（`HAS_TEXT` 必须给、非 `HAS_TEXT` 不得给）；
    /// 4. 基础 StyleTable 同步解码（缓存优先；失败不污染缓存）；
    /// 5. flags 覆盖样式准备；
    /// 6. 脏行推导 + 向上祖先闭包（或全量失效）；
    /// 7. 调用真实引擎 `run_layout_source`（带持久 `LayoutCache`），提取全量盒/行行。
    pub fn run(
        &mut self,
        session: &V2Session,
        request: &V2LayoutRequest<'_>,
    ) -> Result<V2LayoutOutput, V2LayoutDriverError> {
        let viewport_w = request.viewport_w;
        let viewport_h = request.viewport_h;
        if !is_valid_viewport_dimension(viewport_w) || !is_valid_viewport_dimension(viewport_h) {
            return Err(V2LayoutDriverError::InvalidViewport {
                width: viewport_w,
                height: viewport_h,
            });
        }

        let columns = session.columns();
        let tree = session.validated_tree();
        let n = columns.parent_index.len();
        let text_inputs = request.text_inputs;
        if !text_inputs.is_empty() && text_inputs.len() != n {
            return Err(V2LayoutDriverError::TextInputLengthMismatch {
                expected: n,
                actual: text_inputs.len(),
            });
        }
        for &row in request.dirty_rows {
            if row as usize >= n {
                return Err(V2LayoutDriverError::DirtyRowOutOfRange {
                    row,
                    node_count: n,
                });
            }
        }

        // ---- Per-row text validation + engine text bundles ----
        let mut texts: Vec<Option<V2RowText>> = Vec::with_capacity(n);
        let mut current_text_inputs: Vec<Option<V2TextInput>> = Vec::with_capacity(n);
        for row in 0..n {
            let flags = columns.flags[row];
            let has_text = flags & V2NodeFlags::HAS_TEXT != 0;
            let external_node_id = columns.external_node_id[row];
            let input = text_inputs.get(row).and_then(|slot| slot.as_ref());
            match (has_text, input) {
                (true, None) => {
                    return Err(V2LayoutDriverError::TextAdvanceMissing {
                        row: row as u32,
                        external_node_id,
                    });
                }
                (false, Some(_)) => {
                    return Err(V2LayoutDriverError::TextInputWithoutHasTextFlag {
                        row: row as u32,
                        external_node_id,
                    });
                }
                (true, Some(input)) => {
                    texts.push(Some(build_row_text(row as u32, input)?));
                    current_text_inputs.push(Some(input.clone()));
                }
                (false, None) => {
                    texts.push(None);
                    current_text_inputs.push(None);
                }
            }
        }

        // ---- StyleTable sync + flags override styles ----
        let style_count = session.style_count();
        let flat_words = session.style_raw_words_flat();
        let style_gens = session.style_gen();
        let prev_base = self.style_cache.cached_len();
        debug_assert!(self.styles.len() >= prev_base);
        if style_count != prev_base {
            // 基础样式条数变化：先丢弃尾部覆盖样式，保持 0..prev_base 为基础槽位。
            self.styles.truncate(prev_base.min(self.styles.len()));
            self.override_map.clear();
        }
        #[cfg(feature = "math-expr-v1")]
        let math_table = math_expr_table_snapshot();
        let sync_stats = self.style_cache.sync(
            &mut self.styles,
            flat_words,
            style_gens,
            &self.side_tables,
            #[cfg(feature = "hooks-v1")]
            &self.layout_extras,
            #[cfg(feature = "math-expr-v1")]
            &math_table,
        )?;
        if style_count != prev_base {
            self.styles.truncate(style_count);
            self.override_map.clear();
        } else if sync_stats.decoded > 0 {
            // 只丢弃重解码基础样式对应的 flags 覆盖槽，其余覆盖槽继续复用。
            let decoded_ids = self.style_cache.decoded_ids().to_vec();
            self.drop_override_slots_for_styles(&decoded_ids);
        }

        let mut style_indices: Vec<usize> = Vec::with_capacity(n);
        let mut pending_overrides: Vec<((u32, u32), CompiledStyle)> = Vec::new();
        let mut pending_override_map: FxHashMap<(u32, u32), usize> = FxHashMap::default();
        let mut override_styles_decoded = 0u32;
        for row in 0..n {
            let style_id = columns.style_id[row];
            let base_index = style_id as usize;
            debug_assert!(base_index < style_count);
            let variant = override_variant_of_flags(columns.flags[row]);
            if variant == 0 || override_variant_is_noop(&self.styles[base_index], variant) {
                style_indices.push(base_index);
                continue;
            }
            let key = (style_id, variant);
            if let Some(&index) = self.override_map.get(&key) {
                style_indices.push(index);
                continue;
            }
            if let Some(&index) = pending_override_map.get(&key) {
                style_indices.push(index);
                continue;
            }
            let start = base_index * TYPED_STYLE_STRIDE_WORDS;
            let base_words = &flat_words[start..start + TYPED_STYLE_STRIDE_WORDS];
            let words = override_style_words(base_words, variant);
            // flags 覆盖样式：DISPLAY_NONE 变体必须压过侧表 raw display 覆盖，其余侧表
            // 字段（grid/table/position 等）照常生效。
            let side = self.side_tables.side_style_for_words(style_id, &words);
            #[cfg(feature = "math-expr-v1")]
            let compiled = crate::style::style_from_typed_words_with_math(
                &words,
                side.as_ref(),
                variant & OVERRIDE_DISPLAY_NONE == 0,
                math_table.row(style_id),
                #[cfg(feature = "hooks-v1")]
                self.layout_extras.style_for_row(style_id).as_ref(),
            )
            .map_err(|source| V2LayoutDriverError::StyleDecode {
                style_id,
                source,
            })?;
            #[cfg(all(not(feature = "math-expr-v1"), feature = "hooks-v1"))]
            let compiled = {
                let extras_style = self.layout_extras.style_for_row(style_id);
                crate::style::style_from_typed_words_with_side_and_extras(
                    &words,
                    side.as_ref(),
                    variant & OVERRIDE_DISPLAY_NONE == 0,
                    extras_style.as_ref(),
                )
            }
            .map_err(|source| V2LayoutDriverError::StyleDecode {
                style_id,
                source,
            })?;
            #[cfg(all(not(feature = "math-expr-v1"), not(feature = "hooks-v1")))]
            let compiled = style_from_typed_words_with_side(
                &words,
                side.as_ref(),
                variant & OVERRIDE_DISPLAY_NONE == 0,
            )
            .map_err(|source| V2LayoutDriverError::StyleDecode {
                style_id,
                source,
            })?;
            let index = self.styles.len() + pending_overrides.len();
            pending_overrides.push((key, compiled));
            pending_override_map.insert(key, index);
            override_styles_decoded += 1;
            style_indices.push(index);
        }
        for (key, compiled) in pending_overrides {
            let index = self.styles.len();
            self.styles.push(compiled);
            self.override_map.insert(key, index);
            debug_assert_eq!(
                pending_override_map.get(&key).copied(),
                Some(index),
                "override index order must match consecutive pushes"
            );
        }

        // ---- Full vs incremental + dirty row closure ----
        let viewport_bits = (viewport_w.to_bits(), viewport_h.to_bits());
        let row_identity_same = self.has_last_run
            && self.last_row_external.len() == n
            && self
                .last_row_external
                .iter()
                .zip(columns.external_node_id.iter())
                .all(|(previous, current)| previous == current);
        let viewport_same = self.has_last_run && self.last_viewport_bits == viewport_bits;
        let current_style_gens: Vec<u64> = self.style_cache.style_gens().to_vec();
        let current_style_hashes: Vec<u64> = self.style_cache.style_hashes().to_vec();
        let current_style_side_hashes: Vec<u64> = self.style_cache.style_side_hashes().to_vec();
        let node_gen = session.node_gen();

        // 跨会话血缘碰撞检测：同一会话里列/引用样式任何变化都会推进该行 node_gen；若某行
        // node_gen 与上次相同、但自身 9 列或引用 style 的 (style_gen, 记录哈希) 变了，说明
        // 上次运行不是同一会话状态（两个新会话 node_gen 恒为 1），引擎按 slot 建键的缓存
        // 不可复用 → 强制整树全量失效（样式解码缓存仍保留）。
        let mut stale_lineage = false;
        if self.has_last_run && viewport_same && row_identity_same {
            if self.last_columns.parent_index.len() != n {
                stale_lineage = true;
            } else {
                for row in 0..n {
                    let same_gen = self.last_node_gen.get(row).copied() == Some(node_gen[row]);
                    if !same_gen {
                        continue;
                    }
                    if !row_columns_bit_equal(&self.last_columns, columns, row) {
                        stale_lineage = true;
                        break;
                    }
                    let style_id = columns.style_id[row];
                    if !style_signature_match(
                        &self.last_style_gens,
                        &self.last_style_hashes,
                        &current_style_gens,
                        &current_style_hashes,
                        style_id,
                    ) {
                        stale_lineage = true;
                        break;
                    }
                }
            }
        }
        let full = !self.has_last_run || !viewport_same || !row_identity_same || stale_lineage;
        let mut dirty_set: FxHashSet<usize> = FxHashSet::default();
        if full {
            dirty_set.extend(0..n);
            self.cache_entries.clear();
            self.cache_scratch = CacheScratch::default();
        } else {
            let mut roots_to_mark: Vec<usize> = Vec::new();
            for row in 0..n {
                let node_changed =
                    self.last_node_gen.get(row).copied() != Some(node_gen[row]);
                let text_changed = self.last_text_inputs.get(row) != Some(&current_text_inputs[row]);
                let columns_changed = !row_columns_bit_equal(&self.last_columns, columns, row);
                let style_changed = !style_signature_match_with_side(
                    &self.last_style_gens,
                    &self.last_style_hashes,
                    &self.last_style_side_hashes,
                    &current_style_gens,
                    &current_style_hashes,
                    &current_style_side_hashes,
                    columns.style_id[row],
                );
                if node_changed || text_changed || columns_changed || style_changed {
                    roots_to_mark.push(row);
                }
                // 结构边变化：旧父行的直接子集合改变（新父行会经祖先闭包标脏），旧父行必须显式标脏。
                if self.last_columns.parent_index.len() == n {
                    let old_parent = self.last_columns.parent_index[row];
                    let new_parent = columns.parent_index[row];
                    if old_parent != new_parent && old_parent >= 0 && (old_parent as usize) < n {
                        roots_to_mark.push(old_parent as usize);
                    }
                }
            }
            for &row in request.dirty_rows {
                roots_to_mark.push(row as usize);
            }
            for root in roots_to_mark {
                let mut cursor = Some(root);
                while let Some(row) = cursor {
                    dirty_set.insert(row);
                    cursor = tree.parent_of_row(row as u32).map(|parent| parent as usize);
                }
            }
        }

        // ---- Real Engine layout via persistent LayoutCache ----
        let buffers = V2SourceBuffers::build(
            columns,
            tree,
            style_indices,
            &self.styles,
            texts,
            #[cfg(feature = "hooks-v1")]
            &self.layout_extras,
        );
        let source = V2Source {
            columns,
            buffers: &buffers,
        };
        let viewport = Viewport {
            width: viewport_w,
            height: viewport_h,
        };
        let dirty_rows_count = dirty_set.len() as u32;
        let entries = std::mem::take(&mut self.cache_entries);
        let scratch = std::mem::take(&mut self.cache_scratch);
        let mut cache = LayoutCache::new_with_scratch(dirty_set, entries, scratch);
        cache.configure_template(TemplateMode::Off, true);
        let (mut out_boxes, cache_out) =
            run_layout_source(&viewport, source, &self.styles, Some(cache));
        let (
            entries,
            cache_hits,
            cache_misses,
            reflow_nodes,
            touched_out,
            _dirty_out,
            mut cache_scratch,
        ) = cache_out
            .expect("cached layout returns cache")
            .into_parts_with_scratch();
        cache_scratch.put_touched(touched_out);

        let mut boxes: Vec<V2DriverBoxRow> = Vec::with_capacity(n);
        let mut lines: Vec<V2DriverLineRow> = Vec::new();
        for row in 0..n {
            let external_node_id = columns.external_node_id[row];
            let record = out_boxes.get(row).and_then(|slot| slot.as_ref());
            match record {
                Some(record) => {
                    let [x, y, w, h] = record.rect;
                    let [content_x, content_y, content_w, content_h] = record.content;
                    let baseline_y = record
                        .lines
                        .first()
                        .map(|line| line.baseline)
                        .unwrap_or(0.0);
                    boxes.push(V2DriverBoxRow {
                        external_node_id,
                        row: row as u32,
                        x,
                        y,
                        w,
                        h,
                        content_x,
                        content_y,
                        content_w,
                        content_h,
                        baseline_y,
                        line_count: record.lines.len() as u32,
                        box_flags: V2_DRIVER_BOX_FLAG_RECT | V2_DRIVER_BOX_FLAG_CONTENT,
                    });
                    for (line_index, line) in record.lines.iter().enumerate() {
                        lines.push(V2DriverLineRow {
                            external_node_id,
                            row: row as u32,
                            line_index: line_index as u32,
                            start: line.start,
                            end: line.end,
                            x: line.x,
                            width: line.width,
                            baseline_y: line.baseline,
                            soft_hyphen: line.soft_hyphen,
                            justify_extra: line.justify_extra,
                        });
                    }
                }
                None => boxes.push(V2DriverBoxRow {
                    external_node_id,
                    row: row as u32,
                    x: 0.0,
                    y: 0.0,
                    w: 0.0,
                    h: 0.0,
                    content_x: 0.0,
                    content_y: 0.0,
                    content_w: 0.0,
                    content_h: 0.0,
                    baseline_y: 0.0,
                    line_count: 0,
                    box_flags: 0,
                }),
            }
        }

        // 回收行盒/输出槽缓冲。
        if WASM_BODY10_FAST {
            for slot in out_boxes.iter_mut() {
                if let Some(record) = slot.as_mut() {
                    let line_buf: Vec<LineBox> = std::mem::take(&mut record.lines);
                    cache_scratch.recycle_output_lines(line_buf);
                }
            }
        }
        if WASM_BODY11_FAST {
            cache_scratch.put_engine_out(std::mem::take(&mut out_boxes));
        }

        self.cache_entries = entries;
        self.cache_scratch = cache_scratch;
        let stats = V2LayoutStats {
            styles_decoded: sync_stats.decoded,
            styles_reused: sync_stats.reused,
            override_styles_decoded,
            dirty_rows: dirty_rows_count,
            full,
            cache_hits,
            cache_misses,
            reflow_nodes,
        };

        // ---- Commit run tracking (only after successful layout) ----
        self.last_viewport_bits = viewport_bits;
        self.last_row_external = columns.external_node_id.clone();
        self.last_node_gen = node_gen.to_vec();
        self.last_columns = columns.clone();
        self.last_style_gens = current_style_gens;
        self.last_style_hashes = current_style_hashes;
        self.last_style_side_hashes = current_style_side_hashes;
        self.last_text_inputs = current_text_inputs;
        self.has_last_run = true;
        self.layout_run_count = self.layout_run_count.saturating_add(1);
        self.override_decode_count = self
            .override_decode_count
            .saturating_add(u64::from(override_styles_decoded));

        Ok(V2LayoutOutput {
            boxes,
            lines,
            stats,
        })
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::{Node, Response};
    use crate::layout::side_tables::*;

    fn sync_cache(
        cache: &mut V2StyleTableCache,
        styles: &mut Vec<CompiledStyle>,
        flat: &[u32],
        gens: &[u64],
        side: &V2SideTables,
    ) -> Result<StyleSyncStats, V2LayoutDriverError> {
        cache.sync(
            styles,
            flat,
            gens,
            side,
            #[cfg(feature = "hooks-v1")]
            &LayoutExtrasTable::default(),
            #[cfg(feature = "math-expr-v1")]
            &MathExprTable::default(),
        )
    }
    use crate::layout::Field;
    use crate::style::*;
    use crate::v2_session::{V2NodePatch, V2RowSelector, V2SessionDelta, V2SessionInput};

    // -----------------------------------------------------------------
    // Test helpers: typed 128-word StyleRecord v2 encoders
    // -----------------------------------------------------------------

    fn words() -> Vec<u32> {
        vec![0u32; TYPED_STYLE_STRIDE_WORDS]
    }

    fn code_of(table: &[&str], keyword: &str) -> u32 {
        table
            .iter()
            .position(|item| *item == keyword)
            .unwrap_or_else(|| panic!("keyword {keyword} present in table")) as u32
    }

    fn set_display(target: &mut [u32], keyword: &str) {
        target[TYPED_STYLE_WORD_DISPLAY] = code_of(&TYPED_STYLE_DISPLAY_KEYWORDS, keyword);
    }

    fn set_position(target: &mut [u32], keyword: &str) {
        target[TYPED_STYLE_WORD_POSITION] = code_of(&TYPED_STYLE_POSITION_KEYWORDS, keyword);
    }

    fn set_px(target: &mut [u32], unit_word: usize, value_word: usize, value: f32) {
        target[unit_word] = TYPED_STYLE_UNIT_PX;
        target[value_word] = value.to_bits();
    }

    fn set_percent(target: &mut [u32], unit_word: usize, value_word: usize, value: f32) {
        target[unit_word] = TYPED_STYLE_UNIT_PERCENT;
        target[value_word] = value.to_bits();
    }

    fn set_auto(target: &mut [u32], unit_word: usize) {
        target[unit_word] = TYPED_STYLE_UNIT_AUTO_KEYWORD;
    }

    fn set_enum_word(target: &mut [u32], word: usize, table: &[&str], keyword: &str) {
        target[word] = code_of(table, keyword);
    }

    fn set_scalar(target: &mut [u32], kind_word: usize, value_word: usize, value: f32) {
        target[kind_word] = TYPED_STYLE_SCALAR_KIND_VALUE;
        target[value_word] = value.to_bits();
    }

    fn set_width(target: &mut [u32], value: f32) {
        set_px(
            target,
            TYPED_STYLE_WORD_WIDTH_UNIT,
            TYPED_STYLE_WORD_WIDTH_VALUE,
            value,
        );
    }

    fn set_height(target: &mut [u32], value: f32) {
        set_px(
            target,
            TYPED_STYLE_WORD_HEIGHT_UNIT,
            TYPED_STYLE_WORD_HEIGHT_VALUE,
            value,
        );
    }

    fn set_margin(target: &mut [u32], top: f32, right: f32, bottom: f32, left: f32) {
        set_px(target, TYPED_STYLE_WORD_MARGIN_TOP_UNIT, TYPED_STYLE_WORD_MARGIN_TOP_VALUE, top);
        set_px(target, TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE, right);
        set_px(target, TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT, TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE, bottom);
        set_px(target, TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, TYPED_STYLE_WORD_MARGIN_LEFT_VALUE, left);
    }

    fn set_padding(target: &mut [u32], top: f32, right: f32, bottom: f32, left: f32) {
        set_px(target, TYPED_STYLE_WORD_PADDING_TOP_UNIT, TYPED_STYLE_WORD_PADDING_TOP_VALUE, top);
        set_px(target, TYPED_STYLE_WORD_PADDING_RIGHT_UNIT, TYPED_STYLE_WORD_PADDING_RIGHT_VALUE, right);
        set_px(target, TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT, TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE, bottom);
        set_px(target, TYPED_STYLE_WORD_PADDING_LEFT_UNIT, TYPED_STYLE_WORD_PADDING_LEFT_VALUE, left);
    }

    fn set_border(target: &mut [u32], top: f32, right: f32, bottom: f32, left: f32) {
        set_px(target, TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE, top);
        set_px(target, TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE, right);
        set_px(target, TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE, bottom);
        set_px(target, TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT, TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE, left);
    }

    fn block(width: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "block");
        set_width(&mut target, width);
        set_height(&mut target, height);
        target
    }

    fn auto_block() -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "block");
        target
    }

    fn bfc_block(width: f32, height: f32) -> Vec<u32> {
        let mut target = block(width, height);
        set_enum_word(
            &mut target,
            TYPED_STYLE_WORD_OVERFLOW,
            &TYPED_STYLE_OVERFLOW_KEYWORDS,
            "hidden",
        );
        target
    }

    fn flex_row(width: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "flex");
        set_enum_word(
            &mut target,
            TYPED_STYLE_WORD_FLEX_DIRECTION,
            &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS,
            "row",
        );
        set_width(&mut target, width);
        set_height(&mut target, height);
        target
    }

    fn flex_column(width: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "flex");
        set_enum_word(
            &mut target,
            TYPED_STYLE_WORD_FLEX_DIRECTION,
            &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS,
            "column",
        );
        set_width(&mut target, width);
        set_height(&mut target, height);
        target
    }

    fn flex_grow_item(grow: f32, height: f32) -> Vec<u32> {
        let mut target = words();
        set_height(&mut target, height);
        set_scalar(
            &mut target,
            TYPED_STYLE_WORD_FLEX_GROW_KIND,
            TYPED_STYLE_WORD_FLEX_GROW_VALUE,
            grow,
        );
        target
    }

    fn text_input(text: &str, advances: &[f32]) -> V2TextInput {
        V2TextInput {
            text: text.to_string(),
            advances: advances.to_vec(),
            ascent: 12.0,
            descent: 4.0,
            normal_line_height: 20.0,
            line_ascent: Some(12.0),
            line_box_height: Some(20.0),
            trim_width: None,
            x_height: Some(6.0),
            soft_hyphen_advance: None,
        }
    }

    // -----------------------------------------------------------------
    // Test helpers: sessions and assertions
    // -----------------------------------------------------------------

    struct Spec {
        parent: i32,
        style_id: u32,
        external: u32,
        flags: u32,
        intrinsic: Option<(f32, f32)>,
    }

    fn plain(parent: i32, style_id: u32, external: u32) -> Spec {
        Spec {
            parent,
            style_id,
            external,
            flags: 0,
            intrinsic: None,
        }
    }

    fn session_from(styles: Vec<Vec<u32>>, specs: &[Spec]) -> V2Session {
        let n = specs.len();
        let mut cols = V2OwnedTreeColumns::initialized(n);
        for (row, spec) in specs.iter().enumerate() {
            cols.parent_index[row] = spec.parent;
            cols.style_id[row] = spec.style_id;
            cols.external_node_id[row] = spec.external;
            cols.flags[row] = spec.flags;
            if let Some((w, h)) = spec.intrinsic {
                cols.intrinsic_w[row] = w;
                cols.intrinsic_h[row] = h;
            }
            if spec.flags & V2NodeFlags::HAS_TEXT != 0 {
                cols.text_run_id[row] = 0;
            }
        }
        let text_run_count = if specs.iter().any(|spec| spec.flags & V2NodeFlags::HAS_TEXT != 0) {
            1
        } else {
            0
        };
        let mut session = V2Session::new();
        session
            .set_full_tree(V2SessionInput {
                columns: cols,
                styles,
                text_run_count,
            })
            .expect("valid session input");
        session
    }

    fn build_session(styles: Vec<Vec<u32>>, parents: &[i32], style_ids: &[u32]) -> V2Session {
        assert_eq!(parents.len(), style_ids.len());
        let specs: Vec<Spec> = (0..parents.len())
            .map(|row| plain(parents[row], style_ids[row], 100 + row as u32))
            .collect();
        session_from(styles, &specs)
    }

    fn run_layout(
        driver: &mut V2LayoutDriver,
        session: &V2Session,
        width: f32,
        height: f32,
        text_inputs: &[Option<V2TextInput>],
    ) -> V2LayoutOutput {
        let request = V2LayoutRequest::new(width, height).with_text_inputs(text_inputs);
        driver.run(session, &request).expect("layout run succeeds")
    }

    fn box_row(output: &V2LayoutOutput, external: u32) -> V2DriverBoxRow {
        *output
            .boxes
            .iter()
            .find(|row| row.external_node_id == external)
            .unwrap_or_else(|| panic!("external id {external} in output"))
    }

    fn assert_close(actual: f32, expected: f32, what: &str) {
        assert!(
            (actual - expected).abs() <= 0.05,
            "{what}: expected {expected}, got {actual}"
        );
    }

    fn assert_box_close(actual: V2DriverBoxRow, expected: [f32; 4], what: &str) {
        assert_close(actual.x, expected[0], &format!("{what} x"));
        assert_close(actual.y, expected[1], &format!("{what} y"));
        assert_close(actual.w, expected[2], &format!("{what} w"));
        assert_close(actual.h, expected[3], &format!("{what} h"));
    }

    fn assert_outputs_close(left: &V2LayoutOutput, right: &V2LayoutOutput, tol: f32, what: &str) {
        assert_eq!(left.boxes.len(), right.boxes.len(), "{what}: box count");
        for (a, b) in left.boxes.iter().zip(right.boxes.iter()) {
            assert_eq!(a.external_node_id, b.external_node_id, "{what}: external id order");
            assert_eq!(a.row, b.row, "{what}: row order");
            assert_eq!(a.box_flags, b.box_flags, "{what}: flags ext {}", a.external_node_id);
            assert_eq!(a.line_count, b.line_count, "{what}: line_count ext {}", a.external_node_id);
            let fields = [
                ("x", a.x, b.x),
                ("y", a.y, b.y),
                ("w", a.w, b.w),
                ("h", a.h, b.h),
                ("content_x", a.content_x, b.content_x),
                ("content_y", a.content_y, b.content_y),
                ("content_w", a.content_w, b.content_w),
                ("content_h", a.content_h, b.content_h),
                ("baseline_y", a.baseline_y, b.baseline_y),
            ];
            for (name, x, y) in fields {
                assert!(
                    (x - y).abs() <= tol,
                    "{what}: ext {} {name}: {x} vs {y} (tol {tol})",
                    a.external_node_id
                );
            }
        }
        assert_eq!(left.lines.len(), right.lines.len(), "{what}: line count");
        for (a, b) in left.lines.iter().zip(right.lines.iter()) {
            assert_eq!(
                (a.external_node_id, a.row, a.line_index, a.start, a.end),
                (b.external_node_id, b.row, b.line_index, b.start, b.end),
                "{what}: line identity"
            );
            for (name, x, y) in [
                ("x", a.x, b.x),
                ("width", a.width, b.width),
                ("baseline_y", a.baseline_y, b.baseline_y),
            ] {
                assert!(
                    (x - y).abs() <= tol,
                    "{what}: line {name}: {x} vs {y} (tol {tol})"
                );
            }
        }
    }

    fn assert_outputs_bit_equal(left: &V2LayoutOutput, right: &V2LayoutOutput, what: &str) {
        assert_eq!(left.boxes, right.boxes, "{what}: boxes");
        assert_eq!(left.lines, right.lines, "{what}: lines");
    }

    /// 用既有 `layout::run_nodes`（v1 JSON 参考路径，同一 Engine）求盒，供对拍。
    fn legacy_run_nodes(
        session: &V2Session,
        text_inputs: &[Option<V2TextInput>],
        style_json: &[serde_json::Value],
        viewport_w: f32,
        viewport_h: f32,
    ) -> Response {
        let columns = session.columns();
        let n = columns.parent_index.len();
        assert_eq!(style_json.len(), n);
        let mut nodes = Vec::with_capacity(n);
        for row in 0..n {
            let parent = if columns.parent_index[row] >= 0 {
                Some(format!("n{}", columns.parent_index[row]))
            } else {
                None
            };
            let mut node = Node {
                path: format!("n{row}"),
                parent,
                tag: String::new(),
                text: String::new(),
                style: style_json[row].clone(),
                text_metrics: None,
                inline: None,
                font_metrics: None,
                first_line: None,
                intrinsic: if columns.flags[row] & V2NodeFlags::REPLACED_INTRINSIC != 0 {
                    Some([columns.intrinsic_w[row], columns.intrinsic_h[row]])
                } else {
                    None
                },
                col_span: columns.col_span[row] as usize,
                row_span: columns.row_span[row] as usize,
                order_index: 0,
                transform_containing_block: columns.flags[row] & V2NodeFlags::TRANSFORM_CB != 0,
            };
            if let Some(Some(input)) = text_inputs.get(row) {
                let bundle = build_row_text(row as u32, input).expect("valid text input");
                node.text = bundle.text;
                node.inline = Some(bundle.inline);
                node.text_metrics = Some(bundle.text_metrics);
                node.font_metrics = Some(bundle.font_metrics);
            }
            nodes.push(node);
        }
        crate::layout::run_nodes(
            &Viewport {
                width: viewport_w,
                height: viewport_h,
            },
            &nodes,
        )
    }

    fn assert_legacy_parity(
        output: &V2LayoutOutput,
        legacy: &Response,
        text_inputs: &[Option<V2TextInput>],
        what: &str,
    ) {
        assert_eq!(output.boxes.len(), legacy.nodes.len(), "{what}: node count");
        for (row, box_row) in output.boxes.iter().enumerate() {
            let legacy_row = &legacy.nodes[row];
            assert_eq!(legacy_row.path, format!("n{row}"));
            let has_text = text_inputs
                .get(row)
                .and_then(|slot| slot.as_ref())
                .is_some();
            if has_text {
                assert_eq!(box_row.box_flags, V2_DRIVER_BOX_FLAG_RECT | V2_DRIVER_BOX_FLAG_CONTENT);
            }
            let rect = legacy_row.rect;
            let content = legacy_row.content;
            assert_close(box_row.x, rect[0], &format!("{what}: row {row} legacy x"));
            assert_close(box_row.y, rect[1], &format!("{what}: row {row} legacy y"));
            assert_close(box_row.w, rect[2], &format!("{what}: row {row} legacy w"));
            assert_close(box_row.h, rect[3], &format!("{what}: row {row} legacy h"));
            assert_close(box_row.content_x, content[0], &format!("{what}: row {row} legacy cx"));
            assert_close(box_row.content_y, content[1], &format!("{what}: row {row} legacy cy"));
            assert_close(box_row.content_w, content[2], &format!("{what}: row {row} legacy cw"));
            assert_close(box_row.content_h, content[3], &format!("{what}: row {row} legacy ch"));
        }
        // 行盒对拍：先按 (row, line_index) 取 driver 行。
        let mut driver_lines = output.lines.iter().peekable();
        for (row, legacy_row) in legacy.nodes.iter().enumerate() {
            for (line_index, line) in legacy_row.lines.iter().enumerate() {
                let driver_line = driver_lines
                    .next()
                    .unwrap_or_else(|| panic!("{what}: missing driver line row {row} idx {line_index}"));
                assert_eq!(driver_line.row, row as u32, "{what}: line row");
                assert_eq!(driver_line.line_index, line_index as u32, "{what}: line index");
                assert_eq!((driver_line.start, driver_line.end), (line.start, line.end), "{what}: char range");
                assert_close(driver_line.x, line.x, &format!("{what}: line x"));
                assert_close(driver_line.width, line.width, &format!("{what}: line width"));
                assert_close(driver_line.baseline_y, line.baseline, &format!("{what}: line baseline"));
            }
        }
        assert!(driver_lines.next().is_none(), "{what}: extra driver lines");
    }

    // -----------------------------------------------------------------
    // 1. Typed StyleRecord encoding sanity
    // -----------------------------------------------------------------

    #[test]
    fn typed_style_words_helper_matches_style_from_typed_words_fields() {
        let mut flex_words = words();
        set_display(&mut flex_words, "flex");
        set_width(&mut flex_words, 300.0);
        set_height(&mut flex_words, 100.0);
        set_enum_word(
            &mut flex_words,
            TYPED_STYLE_WORD_FLEX_DIRECTION,
            &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS,
            "row",
        );
        set_scalar(
            &mut flex_words,
            TYPED_STYLE_WORD_FLEX_GROW_KIND,
            TYPED_STYLE_WORD_FLEX_GROW_VALUE,
            2.0,
        );
        set_enum_word(
            &mut flex_words,
            TYPED_STYLE_WORD_JUSTIFY_CONTENT,
            &TYPED_STYLE_ALIGNMENT_KEYWORDS,
            "space-between",
        );
        let compiled = style_from_typed_words(&flex_words).expect("valid typed record");
        assert_eq!(compiled.get(Field::Display), "flex");
        assert_eq!(compiled.get(Field::Width), "300px");
        assert_eq!(compiled.get(Field::Height), "100px");
        assert_eq!(compiled.get(Field::FlexDirection), "row");
        assert_eq!(compiled.get(Field::FlexGrow), "2");
        assert_eq!(compiled.get(Field::JustifyContent), "space-between");
        assert_eq!(compiled.display(), "flex");

        let mut block_words = block(50.0, 40.0);
        set_margin(&mut block_words, 1.0, 2.0, 3.0, 4.0);
        set_enum_word(&mut block_words, TYPED_STYLE_WORD_POSITION, &TYPED_STYLE_POSITION_KEYWORDS, "relative");
        let compiled = style_from_typed_words(&block_words).expect("valid block record");
        assert_eq!(compiled.get(Field::Display), "block");
        assert_eq!(compiled.get(Field::Width), "50px");
        assert_eq!(compiled.get(Field::Height), "40px");
        assert_eq!(compiled.get(Field::MarginTop), "1px");
        assert_eq!(compiled.get(Field::MarginLeft), "4px");
        assert_eq!(compiled.get(Field::Position), "relative");
        assert_eq!(compiled.display(), "block");
        assert!(style_from_typed_words(&words()).is_ok(), "all-zero record is valid");
    }

    // -----------------------------------------------------------------
    // 2. Block flow hand-computed
    // -----------------------------------------------------------------

    #[test]
    fn block_flow_vertical_stacking_with_margins_hand_computed() {
        let mut first = block(100.0, 40.0);
        set_margin(&mut first, 10.0, 0.0, 10.0, 0.0);
        let mut second = block(100.0, 30.0);
        set_margin(&mut second, 5.0, 0.0, 0.0, 0.0);
        let styles = vec![bfc_block(300.0, 200.0), first, second];
        let session = build_session(styles, &[-1, 0, 0], &[0, 1, 2]);
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 300.0, 200.0, &[]);

        assert_eq!(out.boxes.len(), 3);
        assert_box_close(box_row(&out, 100), [0.0, 0.0, 300.0, 200.0], "root");
        // root overflow:hidden 建立 BFC，首子盒 10px 上边距留在里面。
        assert_box_close(box_row(&out, 101), [0.0, 10.0, 100.0, 40.0], "A");
        // 兄弟垂直相邻边距折叠：max(A margin-bottom 10, B margin-top 5) = 10。
        assert_box_close(box_row(&out, 102), [0.0, 60.0, 100.0, 30.0], "B");
        let a = box_row(&out, 101);
        assert_eq!(a.box_flags, V2_DRIVER_BOX_FLAG_RECT | V2_DRIVER_BOX_FLAG_CONTENT);
    }

    #[test]
    fn padding_and_border_offsets_hand_computed() {
        let mut root = block(100.0, 50.0);
        set_padding(&mut root, 10.0, 20.0, 30.0, 40.0);
        set_border(&mut root, 1.0, 2.0, 3.0, 4.0);
        let styles = vec![root, block(20.0, 10.0)];
        let session = build_session(styles, &[-1, 0], &[0, 1]);
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 800.0, 600.0, &[]);

        let root = box_row(&out, 100);
        // content-box: width 100 + padding(40+20) + border(4+2) = 166；height 50 + (10+30) + (1+3) = 94。
        assert_box_close(root, [0.0, 0.0, 166.0, 94.0], "root border box");
        assert_close(root.content_x, 4.0 + 40.0, "root content x");
        assert_close(root.content_y, 1.0 + 10.0, "root content y");
        assert_close(root.content_w, 100.0, "root content w");
        assert_close(root.content_h, 50.0, "root content h");
        let child = box_row(&out, 101);
        assert_box_close(child, [44.0, 11.0, 20.0, 10.0], "child");
    }

    #[test]
    fn inline_block_border_box_sizing_hand_computed() {
        let mut root = block(120.0, 60.0);
        set_enum_word(
            &mut root,
            TYPED_STYLE_WORD_BOX_SIZING,
            &TYPED_STYLE_BOX_SIZING_KEYWORDS,
            "border-box",
        );
        set_padding(&mut root, 5.0, 5.0, 5.0, 5.0);
        set_border(&mut root, 1.0, 1.0, 1.0, 1.0);
        let session = build_session(vec![root, block(10.0, 10.0)], &[-1, 0], &[0, 1]);
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 800.0, 600.0, &[]);
        let root = box_row(&out, 100);
        // border-box 宽高 120x60 即 border box；content = 120 - 2*(5+1) = 108, 60 - 12 = 48。
        assert_box_close(root, [0.0, 0.0, 120.0, 60.0], "border-box root");
        assert_close(root.content_x, 6.0, "content x");
        assert_close(root.content_y, 6.0, "content y");
        assert_close(root.content_w, 108.0, "content w");
        assert_close(root.content_h, 48.0, "content h");
        assert_box_close(box_row(&out, 101), [6.0, 6.0, 10.0, 10.0], "child");
    }

    // -----------------------------------------------------------------
    // 3. Flex hand-computed + parity
    // -----------------------------------------------------------------

    #[test]
    fn flex_row_flex_grow_distributes_free_space_hand_computed() {
        let styles = vec![
            flex_row(300.0, 100.0),
            flex_grow_item(1.0, 40.0),
            flex_grow_item(2.0, 40.0),
        ];
        let session = build_session(styles, &[-1, 0, 0], &[0, 1, 2]);
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        assert_box_close(box_row(&out, 100), [0.0, 0.0, 300.0, 100.0], "root");
        // 主轴剩余 300 按 flex-grow 1:2 → 100 / 200。
        assert_box_close(box_row(&out, 101), [0.0, 0.0, 100.0, 40.0], "grow 1");
        assert_box_close(box_row(&out, 102), [100.0, 0.0, 200.0, 40.0], "grow 2");
    }

    #[test]
    fn flex_row_justify_between_and_align_center_hand_computed() {
        let mut root = flex_row(300.0, 100.0);
        set_enum_word(
            &mut root,
            TYPED_STYLE_WORD_JUSTIFY_CONTENT,
            &TYPED_STYLE_ALIGNMENT_KEYWORDS,
            "space-between",
        );
        set_enum_word(
            &mut root,
            TYPED_STYLE_WORD_ALIGN_ITEMS,
            &TYPED_STYLE_ALIGNMENT_KEYWORDS,
            "center",
        );
        let styles = vec![root, block(50.0, 20.0), block(60.0, 40.0)];
        let session = build_session(styles, &[-1, 0, 0], &[0, 1, 2]);
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        // space-between: 剩余 300-50-60=190 全部落在两子项之间 → 第二项 x=50+190=240。
        assert_box_close(box_row(&out, 101), [0.0, 40.0, 50.0, 20.0], "item A");
        assert_box_close(box_row(&out, 102), [240.0, 30.0, 60.0, 40.0], "item B");
    }

    #[test]
    fn nested_flex_child_width_change_via_delta_matches_full_oracle() {
        let styles = vec![
            flex_row(300.0, 100.0),
            block(50.0, 40.0),
            flex_grow_item(1.0, 40.0),
            block(100.0, 20.0),
        ];
        // 结构：0 root(flex row) → 1 A(宽 50), 2 B(flex-grow) → 3 C(在 B 内宽 100)。
        let mut session = build_session(styles, &[-1, 0, 0, 2], &[0, 1, 2, 3]);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 50.0, 40.0], "A initial");
        assert_box_close(box_row(&first, 102), [50.0, 0.0, 250.0, 40.0], "B initial");
        assert_box_close(box_row(&first, 103), [50.0, 0.0, 100.0, 20.0], "C initial");
        assert_eq!(driver.style_decode_count(), 4);

        let generation = session
            .apply_delta(V2SessionDelta {
                style_updates: vec![(1, block(80.0, 40.0))],
                ..Default::default()
            })
            .expect("style delta");
        assert_eq!(generation, 2);

        let incremental = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        assert!(!incremental.stats.full);
        assert_eq!(incremental.stats.styles_decoded, 1, "only style 1 re-decoded");
        assert_eq!(incremental.stats.styles_reused, 3);
        assert_eq!(driver.style_decode_count(), 5);
        assert_box_close(box_row(&incremental, 101), [0.0, 0.0, 80.0, 40.0], "A updated");
        assert_box_close(box_row(&incremental, 102), [80.0, 0.0, 220.0, 40.0], "B shifted");
        assert_box_close(box_row(&incremental, 103), [80.0, 0.0, 100.0, 20.0], "C moved with B");

        let mut oracle_driver = V2LayoutDriver::new();
        let oracle = run_layout(&mut oracle_driver, &session, 300.0, 100.0, &[]);
        assert_outputs_close(&incremental, &oracle, 1e-3, "nested flex delta vs full oracle");
    }

    // -----------------------------------------------------------------
    // 4. display:none / flags overrides
    // -----------------------------------------------------------------

    #[test]
    fn display_none_style_subtree_does_not_displace_siblings() {
        let mut hidden = block(100.0, 50.0);
        set_display(&mut hidden, "none");
        let styles = vec![
            bfc_block(300.0, 200.0),
            block(100.0, 30.0),
            hidden,
            block(40.0, 20.0),
            block(100.0, 20.0),
        ];
        // 0 root → 1 A, 2 hidden B → 3 B 子节点；4 C。
        let session = build_session(styles, &[-1, 0, 0, 2, 0], &[0, 1, 2, 3, 4]);
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 300.0, 200.0, &[]);

        assert_box_close(box_row(&out, 101), [0.0, 0.0, 100.0, 30.0], "A");
        let hidden_box = box_row(&out, 102);
        assert_eq!(hidden_box.box_flags, 0, "display:none node has no box");
        assert_eq!(
            (hidden_box.x, hidden_box.y, hidden_box.w, hidden_box.h),
            (0.0, 0.0, 0.0, 0.0)
        );
        assert_eq!(box_row(&out, 103).box_flags, 0, "display:none descendant has no box");
        // C 紧贴 A 底部，不被隐藏子树高度 50 推下去。
        assert_box_close(box_row(&out, 104), [0.0, 30.0, 100.0, 20.0], "C");
    }

    #[test]
    fn display_none_flag_overrides_style_and_caches_override_style() {
        let styles = vec![
            bfc_block(300.0, 200.0),
            block(100.0, 30.0),
            block(100.0, 50.0),
            block(100.0, 20.0),
        ];
        let specs = vec![
            Spec { parent: -1, style_id: 0, external: 100, flags: 0, intrinsic: None },
            Spec { parent: 0, style_id: 1, external: 101, flags: 0, intrinsic: None },
            Spec {
                parent: 0,
                style_id: 2,
                external: 102,
                flags: V2NodeFlags::DISPLAY_NONE,
                intrinsic: None,
            },
            Spec { parent: 0, style_id: 3, external: 103, flags: 0, intrinsic: None },
        ];
        let session = session_from(styles, &specs);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 300.0, 200.0, &[]);
        assert_eq!(first.stats.styles_decoded, 4);
        assert_eq!(first.stats.override_styles_decoded, 1);
        assert_eq!(box_row(&first, 102).box_flags, 0, "flag override hides node");
        assert_box_close(box_row(&first, 103), [0.0, 30.0, 100.0, 20.0], "sibling pulled up");

        let second = run_layout(&mut driver, &session, 300.0, 200.0, &[]);
        assert_eq!(second.stats.styles_decoded, 0);
        assert_eq!(second.stats.override_styles_decoded, 0, "override style cached");
        assert_eq!(second.stats.styles_reused, 4);
        assert_eq!(driver.override_style_decode_count(), 1);
        assert_eq!(driver.cached_style_slot_count(), 5);
        assert_outputs_bit_equal(&first, &second, "unchanged rerun with override style");
    }

    // -----------------------------------------------------------------
    // 5. Text inputs fail-closed + real text layout
    // -----------------------------------------------------------------

    fn text_session() -> V2Session {
        let specs = vec![
            Spec { parent: -1, style_id: 0, external: 100, flags: 0, intrinsic: None },
            Spec {
                parent: 0,
                style_id: 1,
                external: 101,
                flags: V2NodeFlags::HAS_TEXT,
                intrinsic: None,
            },
        ];
        session_from(vec![bfc_block(200.0, 100.0), auto_block()], &specs)
    }

    #[test]
    fn text_node_missing_advance_fails_closed() {
        let session = text_session();
        let mut driver = V2LayoutDriver::new();
        let request = V2LayoutRequest::new(200.0, 100.0);
        let error = driver
            .run(&session, &request)
            .expect_err("missing text advance must fail closed");
        assert_eq!(
            error,
            V2LayoutDriverError::TextAdvanceMissing {
                row: 1,
                external_node_id: 101
            }
        );
        assert_eq!(driver.layout_run_count(), 0, "failed run must not advance state");

        let inputs = vec![None, Some(text_input("ab", &[10.0, 20.0]))];
        let out = run_layout(&mut driver, &session, 200.0, 100.0, &inputs);
        assert_eq!(out.boxes.len(), 2);
        assert_eq!(driver.layout_run_count(), 1);
    }

    #[test]
    fn text_advance_count_and_metric_errors_fail_closed() {
        let session = text_session();
        let mut driver = V2LayoutDriver::new();
        let request_for =
            |input: V2TextInput| vec![None, Some(input)];

        let short = request_for(text_input("ab", &[10.0]));
        let err = driver
            .run(&session, &V2LayoutRequest::new(200.0, 100.0).with_text_inputs(&short))
            .expect_err("advance count mismatch");
        assert_eq!(
            err,
            V2LayoutDriverError::AdvanceCountMismatch {
                row: 1,
                text_chars: 2,
                advances: 1
            }
        );

        let nan = request_for(text_input("ab", &[10.0, f32::NAN]));
        let err = driver
            .run(&session, &V2LayoutRequest::new(200.0, 100.0).with_text_inputs(&nan))
            .expect_err("NaN advance");
        assert!(matches!(
            err,
            V2LayoutDriverError::NonFiniteTextInput {
                row: 1,
                field: "advances",
                value
            } if value.is_nan()
        ));

        let negative = request_for(text_input("ab", &[10.0, -2.0]));
        let err = driver
            .run(&session, &V2LayoutRequest::new(200.0, 100.0).with_text_inputs(&negative))
            .expect_err("negative advance");
        assert_eq!(
            err,
            V2LayoutDriverError::NegativeTextInput {
                row: 1,
                field: "advances",
                value: -2.0
            }
        );

        let mut zero_line = text_input("ab", &[10.0, 20.0]);
        zero_line.normal_line_height = 0.0;
        let zero = request_for(zero_line);
        let err = driver
            .run(&session, &V2LayoutRequest::new(200.0, 100.0).with_text_inputs(&zero))
            .expect_err("zero normal line height");
        assert_eq!(err, V2LayoutDriverError::ZeroNormalLineHeight { row: 1 });

        let mut bad_metric = text_input("ab", &[10.0, 20.0]);
        bad_metric.ascent = f32::INFINITY;
        let bad = request_for(bad_metric);
        let err = driver
            .run(&session, &V2LayoutRequest::new(200.0, 100.0).with_text_inputs(&bad))
            .expect_err("infinite ascent");
        assert!(matches!(
            err,
            V2LayoutDriverError::NonFiniteTextInput {
                row: 1,
                field: "ascent",
                value
            } if value.is_infinite()
        ));
        assert_eq!(driver.layout_run_count(), 0);
    }

    #[test]
    fn text_input_length_mismatch_rejected() {
        let session = text_session();
        let mut driver = V2LayoutDriver::new();
        let inputs = vec![None];
        let request = V2LayoutRequest::new(200.0, 100.0).with_text_inputs(&inputs);
        let err = driver.run(&session, &request).expect_err("length mismatch");
        assert_eq!(
            err,
            V2LayoutDriverError::TextInputLengthMismatch {
                expected: 2,
                actual: 1
            }
        );
        assert_eq!(driver.layout_run_count(), 0);
    }

    #[test]
    fn text_input_without_has_text_flag_rejected() {
        let session = build_session(vec![bfc_block(200.0, 100.0), auto_block()], &[-1, 0], &[0, 1]);
        let mut driver = V2LayoutDriver::new();
        let inputs = vec![None, Some(text_input("ab", &[10.0, 20.0]))];
        let request = V2LayoutRequest::new(200.0, 100.0).with_text_inputs(&inputs);
        let err = driver.run(&session, &request).expect_err("unexpected text input");
        assert_eq!(
            err,
            V2LayoutDriverError::TextInputWithoutHasTextFlag {
                row: 1,
                external_node_id: 101
            }
        );
    }

    #[test]
    fn text_node_box_baseline_and_line_rows_hand_computed() {
        let session = text_session();
        let inputs = vec![None, Some(text_input("ab", &[10.0, 20.0]))];
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 200.0, 100.0, &inputs);

        let leaf = box_row(&out, 101);
        // 块级文字盒 width:auto 填满 root 内容宽 200；一行行盒高 20（normal_line_height），基线 12。
        assert_box_close(leaf, [0.0, 0.0, 200.0, 20.0], "text leaf");
        assert_close(leaf.baseline_y, 12.0, "leaf baseline");
        assert_eq!(leaf.line_count, 1);
        assert_eq!(leaf.box_flags, V2_DRIVER_BOX_FLAG_RECT | V2_DRIVER_BOX_FLAG_CONTENT);
        assert_eq!(out.lines.len(), 1);
        let line = out.lines[0];
        assert_eq!(
            (line.external_node_id, line.row, line.line_index, line.start, line.end),
            (101, 1, 0, 0, 2)
        );
        assert_close(line.x, 0.0, "line x");
        assert_close(line.width, 30.0, "line width = sum advances");
        assert_close(line.baseline_y, 12.0, "line baseline");
    }

    #[test]
    fn text_input_change_between_runs_relayouts_matches_full_oracle() {
        let session = text_session();
        let mut driver = V2LayoutDriver::new();
        let inputs_first = vec![None, Some(text_input("ab", &[10.0, 20.0]))];
        let first = run_layout(&mut driver, &session, 200.0, 100.0, &inputs_first);
        assert_close(box_row(&first, 101).line_count as f32, 1.0, "first line count");
        assert_close(first.lines[0].width, 30.0, "first width");

        let inputs_second = vec![None, Some(text_input("ab", &[10.0, 50.0]))];
        let second = run_layout(&mut driver, &session, 200.0, 100.0, &inputs_second);
        assert!(!second.stats.full, "same session tree/viewport stays incremental");
        assert_eq!(second.stats.dirty_rows, 2, "text row 1 plus root ancestor 0");
        assert_close(second.lines[0].width, 60.0, "updated line width");
        assert_box_close(box_row(&second, 101), [0.0, 0.0, 200.0, 20.0], "text leaf");

        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session, 200.0, 100.0, &inputs_second);
        assert_outputs_close(&second, &oracle, 1e-3, "text change incremental vs full");
    }

    // -----------------------------------------------------------------
    // 6. Cache reuse / incremental == full oracle
    // -----------------------------------------------------------------

    #[test]
    fn unchanged_second_run_reuses_style_decodes_and_engine_cache() {
        let styles = vec![flex_row(300.0, 100.0), block(50.0, 40.0), block(80.0, 40.0)];
        // 4 节点只引用 3 个 style_id（style 1 被两行引用）→ 首帧只解码 3 条。
        let session = build_session(styles, &[-1, 0, 0, 0], &[0, 1, 1, 2]);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        assert_eq!(first.stats.styles_decoded, 3);
        assert_eq!(first.stats.styles_reused, 0);
        assert!(first.stats.full);
        assert_eq!(driver.style_decode_count(), 3);

        let second = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        assert_eq!(second.stats.styles_decoded, 0, "no style re-decode when table unchanged");
        assert_eq!(second.stats.styles_reused, 3);
        assert!(!second.stats.full);
        assert_eq!(second.stats.dirty_rows, 0);
        assert_eq!(driver.style_decode_count(), 3);
        assert!(
            second.stats.cache_hits >= 1,
            "engine subtree cache must serve unchanged flex root: {second:?}"
        );
        assert_eq!(
            second.stats.reflow_nodes, 0,
            "unchanged run must not reflow any cached node: {second:?}"
        );
        assert_outputs_bit_equal(&first, &second, "unchanged second run");

        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session, 300.0, 100.0, &[]);
        assert_outputs_bit_equal(&second, &oracle, "unchanged second run vs fresh full");
    }

    #[test]
    fn intrinsic_replaced_item_patch_moves_flex_siblings_and_matches_full_oracle() {
        let styles = vec![
            flex_row(300.0, 100.0),
            { let mut target = words(); set_height(&mut target, 20.0); target },
            flex_grow_item(1.0, 20.0),
        ];
        let specs = vec![
            Spec { parent: -1, style_id: 0, external: 100, flags: 0, intrinsic: None },
            Spec {
                parent: 0,
                style_id: 1,
                external: 101,
                flags: V2NodeFlags::REPLACED_INTRINSIC,
                intrinsic: Some((40.0, 20.0)),
            },
            Spec { parent: 0, style_id: 2, external: 102, flags: 0, intrinsic: None },
        ];
        let mut session = session_from(styles, &specs);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 40.0, 20.0], "replaced item");
        assert_box_close(box_row(&first, 102), [40.0, 0.0, 260.0, 20.0], "grow sibling");

        session
            .apply_delta(V2SessionDelta {
                node_patches: vec![V2NodePatch::at_external(101).with_intrinsic(100.0, 20.0)],
                ..Default::default()
            })
            .expect("intrinsic patch");
        let incremental = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        assert!(!incremental.stats.full);
        assert_box_close(box_row(&incremental, 101), [0.0, 0.0, 100.0, 20.0], "item patched");
        assert_box_close(box_row(&incremental, 102), [100.0, 0.0, 200.0, 20.0], "sibling shifted");

        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session, 300.0, 100.0, &[]);
        assert_outputs_close(&incremental, &oracle, 1e-3, "intrinsic patch vs full");
    }

    #[test]
    fn incremental_ancestor_shift_after_height_change_matches_full_oracle() {
        let styles = vec![
            bfc_block(200.0, 200.0),
            block(100.0, 30.0),
            block(100.0, 40.0),
            block(20.0, 10.0),
        ];
        let mut session = build_session(styles, &[-1, 0, 0, 2], &[0, 1, 2, 3]);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 200.0, 200.0, &[]);
        assert_box_close(box_row(&first, 102), [0.0, 30.0, 100.0, 40.0], "B initial");
        assert_box_close(box_row(&first, 103), [0.0, 30.0, 20.0, 10.0], "C initial");

        session
            .apply_delta(V2SessionDelta {
                style_updates: vec![(1, block(100.0, 50.0))],
                ..Default::default()
            })
            .expect("height delta");
        let incremental = run_layout(&mut driver, &session, 200.0, 200.0, &[]);
        assert!(!incremental.stats.full);
        assert_box_close(box_row(&incremental, 101), [0.0, 0.0, 100.0, 50.0], "A taller");
        assert_box_close(box_row(&incremental, 102), [0.0, 50.0, 100.0, 40.0], "B shifted down");
        assert_box_close(box_row(&incremental, 103), [0.0, 50.0, 20.0, 10.0], "C shifted with B");

        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session, 200.0, 200.0, &[]);
        assert_outputs_close(&incremental, &oracle, 1e-3, "ancestor shift vs full");
    }

    #[test]
    fn viewport_change_forces_full_relayout_and_matches_fresh_driver() {
        let mut root = words();
        set_display(&mut root, "flex");
        set_percent(
            &mut root,
            TYPED_STYLE_WORD_WIDTH_UNIT,
            TYPED_STYLE_WORD_WIDTH_VALUE,
            100.0,
        );
        set_height(&mut root, 50.0);
        let styles = vec![root, flex_grow_item(1.0, 20.0), flex_grow_item(1.0, 20.0)];
        let session = build_session(styles, &[-1, 0, 0], &[0, 1, 2]);
        let mut driver = V2LayoutDriver::new();

        let first = run_layout(&mut driver, &session, 400.0, 300.0, &[]);
        assert_box_close(box_row(&first, 100), [0.0, 0.0, 400.0, 50.0], "root at 400");
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 200.0, 20.0], "grow 1 at 400");
        assert_box_close(box_row(&first, 102), [200.0, 0.0, 200.0, 20.0], "grow 2 at 400");

        let second = run_layout(&mut driver, &session, 200.0, 300.0, &[]);
        assert!(second.stats.full, "viewport change must invalidate the whole cache");
        assert_eq!(second.stats.dirty_rows, 3);
        assert_box_close(box_row(&second, 100), [0.0, 0.0, 200.0, 50.0], "root at 200");
        assert_box_close(box_row(&second, 101), [0.0, 0.0, 100.0, 20.0], "grow 1 at 200");
        assert_box_close(box_row(&second, 102), [100.0, 0.0, 100.0, 20.0], "grow 2 at 200");

        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session, 200.0, 300.0, &[]);
        assert_outputs_bit_equal(&second, &oracle, "resized full relayout vs fresh");
    }

    #[test]
    fn row_removal_invalidates_engine_cache_and_preserves_external_ids() {
        let styles = vec![
            bfc_block(300.0, 200.0),
            block(100.0, 30.0),
            block(100.0, 40.0),
            block(100.0, 20.0),
        ];
        let mut session = build_session(styles, &[-1, 0, 0, 0], &[0, 1, 2, 3]);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 300.0, 200.0, &[]);
        assert_eq!(
            first.boxes.iter().map(|row| row.external_node_id).collect::<Vec<_>>(),
            vec![100, 101, 102, 103]
        );
        assert_box_close(box_row(&first, 103), [0.0, 70.0, 100.0, 20.0], "C before removal");

        session
            .apply_delta(V2SessionDelta {
                remove_rows: vec![V2RowSelector::External(102)],
                ..Default::default()
            })
            .expect("remove middle sibling");
        let second = run_layout(&mut driver, &session, 300.0, 200.0, &[]);
        assert!(second.stats.full, "row identity change invalidates slot-indexed cache");
        assert_eq!(
            second
                .boxes
                .iter()
                .map(|row| (row.external_node_id, row.row))
                .collect::<Vec<_>>(),
            vec![(100, 0), (101, 1), (103, 2)]
        );
        assert_box_close(box_row(&second, 103), [0.0, 30.0, 100.0, 20.0], "C after removal");

        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session, 300.0, 200.0, &[]);
        assert_outputs_bit_equal(&second, &oracle, "row removal vs fresh");
    }

    #[test]
    fn explicit_dirty_rows_force_recompute_and_match_full_oracle() {
        let styles = vec![flex_row(300.0, 100.0), block(100.0, 40.0), block(20.0, 10.0)];
        let session = build_session(styles, &[-1, 0, 1], &[0, 1, 2]);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 300.0, 100.0, &[]);
        let request = V2LayoutRequest::new(300.0, 100.0).with_dirty_rows(&[2]);
        let second = driver.run(&session, &request).expect("dirty run");
        assert!(!second.stats.full);
        assert_eq!(second.stats.dirty_rows, 3, "row 2 plus ancestors 1 and 0");
        assert_outputs_close(&second, &first, 1e-3, "explicit dirty equals full layout");
    }

    #[test]
    fn dirty_row_out_of_range_rejected() {
        let session = build_session(vec![bfc_block(200.0, 100.0), block(20.0, 10.0)], &[-1, 0], &[0, 1]);
        let mut driver = V2LayoutDriver::new();
        let request = V2LayoutRequest::new(200.0, 100.0).with_dirty_rows(&[2]);
        let err = driver.run(&session, &request).expect_err("out of range dirty row");
        assert_eq!(
            err,
            V2LayoutDriverError::DirtyRowOutOfRange {
                row: 2,
                node_count: 2
            }
        );
    }

    // -----------------------------------------------------------------
    // 7. Viewport validation
    // -----------------------------------------------------------------

    #[test]
    fn non_finite_or_out_of_range_viewport_rejected() {
        let session = build_session(vec![bfc_block(200.0, 100.0)], &[-1], &[0]);
        let mut driver = V2LayoutDriver::new();
        let cases = [
            (f32::NAN, 100.0f32),
            (100.0, f32::INFINITY),
            (0.0, 100.0),
            (-5.0, 100.0),
            (100.0, 0.0),
            (100_001.0, 100.0),
        ];
        for (width, height) in cases {
            let request = V2LayoutRequest::new(width, height);
            let err = driver.run(&session, &request).expect_err("invalid viewport");
            match err {
                V2LayoutDriverError::InvalidViewport { width: w, height: h } => {
                    assert_eq!(w.to_bits(), width.to_bits());
                    assert_eq!(h.to_bits(), height.to_bits());
                }
                other => panic!("unexpected error: {other:?}"),
            }
        }
        assert_eq!(driver.layout_run_count(), 0, "rejected viewports must not run");
        let ok = run_layout(&mut driver, &session, 200.0, 100.0, &[]);
        assert_eq!(ok.boxes.len(), 1);
    }

    // -----------------------------------------------------------------
    // 8. Deterministic order + legacy reference parity + style cache
    // -----------------------------------------------------------------

    #[test]
    fn deterministic_row_order_across_runs_with_non_preorder_rows() {
        let styles = vec![
            bfc_block(300.0, 200.0),
            block(100.0, 40.0),
            block(100.0, 30.0),
            block(50.0, 10.0),
        ];
        // rows 0(root), 1(A child of root), 2(B child of root), 3(A1 child of A)；
        // preorder = [0,1,3,2]，输出行序必须保持节点列行号 0,1,2,3。
        let session = build_session(styles, &[-1, 0, 0, 1], &[0, 1, 2, 3]);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 300.0, 200.0, &[]);
        assert_eq!(
            first.boxes.iter().map(|row| (row.external_node_id, row.row)).collect::<Vec<_>>(),
            vec![(100, 0), (101, 1), (102, 2), (103, 3)]
        );
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 100.0, 40.0], "A");
        assert_box_close(box_row(&first, 102), [0.0, 40.0, 100.0, 30.0], "B");
        assert_box_close(box_row(&first, 103), [0.0, 0.0, 50.0, 10.0], "A1 inside A");

        let mut other = V2LayoutDriver::new();
        let second = run_layout(&mut other, &session, 300.0, 200.0, &[]);
        assert_outputs_bit_equal(&first, &second, "deterministic output rows");
    }

    #[test]
    fn legacy_reference_path_parity_flex_layout_within_half_pixel() {
        let mut root = flex_row(300.0, 100.0);
        set_enum_word(
            &mut root,
            TYPED_STYLE_WORD_JUSTIFY_CONTENT,
            &TYPED_STYLE_ALIGNMENT_KEYWORDS,
            "space-between",
        );
        set_enum_word(
            &mut root,
            TYPED_STYLE_WORD_ALIGN_ITEMS,
            &TYPED_STYLE_ALIGNMENT_KEYWORDS,
            "center",
        );
        set_padding(&mut root, 10.0, 10.0, 10.0, 10.0);
        let child_a = block(50.0, 20.0);
        let child_b = block(60.0, 40.0);
        let styles = vec![root, child_a, child_b];
        let session = build_session(styles, &[-1, 0, 0], &[0, 1, 2]);
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 400.0, 300.0, &[]);
        assert_box_close(box_row(&out, 100), [0.0, 0.0, 320.0, 120.0], "padded flex root");
        assert_box_close(box_row(&out, 101), [10.0, 50.0, 50.0, 20.0], "space-between first");
        assert_box_close(box_row(&out, 102), [250.0, 40.0, 60.0, 40.0], "space-between second");

        let style_json = vec![
            serde_json::json!({
                "display": "flex",
                "width": "300px",
                "height": "100px",
                "justifyContent": "space-between",
                "alignItems": "center",
                "paddingTop": "10px",
                "paddingRight": "10px",
                "paddingBottom": "10px",
                "paddingLeft": "10px"
            }),
            serde_json::json!({"display": "block", "width": "50px", "height": "20px"}),
            serde_json::json!({"display": "block", "width": "60px", "height": "40px"}),
        ];
        let legacy = legacy_run_nodes(&session, &[], &style_json, 400.0, 300.0);
        assert_legacy_parity(&out, &legacy, &[], "flex legacy parity");
    }

    #[test]
    fn legacy_reference_path_parity_nested_flex_and_text_within_half_pixel() {
        let root = flex_column(200.0, 150.0);
        let text_leaf = auto_block();
        let mut nested_row = flex_row(200.0, 40.0);
        set_enum_word(
            &mut nested_row,
            TYPED_STYLE_WORD_FLEX_DIRECTION,
            &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS,
            "row",
        );
        let mut item_with_margin = block(30.0, 20.0);
        set_px(
            &mut item_with_margin,
            TYPED_STYLE_WORD_MARGIN_LEFT_UNIT,
            TYPED_STYLE_WORD_MARGIN_LEFT_VALUE,
            5.0,
        );
        let grow_item = flex_grow_item(1.0, 10.0);
        let styles = vec![root, text_leaf, nested_row, item_with_margin, grow_item];
        let specs = vec![
            Spec { parent: -1, style_id: 0, external: 100, flags: 0, intrinsic: None },
            Spec {
                parent: 0,
                style_id: 1,
                external: 101,
                flags: V2NodeFlags::HAS_TEXT,
                intrinsic: None,
            },
            Spec { parent: 0, style_id: 2, external: 102, flags: 0, intrinsic: None },
            Spec { parent: 2, style_id: 3, external: 103, flags: 0, intrinsic: None },
            Spec { parent: 2, style_id: 4, external: 104, flags: 0, intrinsic: None },
        ];
        let session = session_from(styles, &specs);
        let inputs = vec![None, Some(text_input("ab", &[10.0, 20.0])), None, None, None];
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 200.0, 150.0, &inputs);
        // hand-computed sanity: column flex 里文本块被 stretch 到 200 宽，高 20，基线 12；
        // 嵌套 row flex 高 40 落在 y=20；子项 x=5 宽 30 与 flex-grow 1 余宽 165。
        assert_box_close(box_row(&out, 101), [0.0, 0.0, 200.0, 20.0], "text leaf");
        assert_close(box_row(&out, 101).baseline_y, 12.0, "text baseline");
        assert_box_close(box_row(&out, 102), [0.0, 20.0, 200.0, 40.0], "nested flex row");
        assert_box_close(box_row(&out, 103), [5.0, 20.0, 30.0, 20.0], "margin item");
        assert_box_close(box_row(&out, 104), [35.0, 20.0, 165.0, 10.0], "grow item");

        let style_json = vec![
            serde_json::json!({
                "display": "flex",
                "flexDirection": "column",
                "width": "200px",
                "height": "150px"
            }),
            serde_json::json!({"display": "block"}),
            serde_json::json!({
                "display": "flex",
                "flexDirection": "row",
                "width": "200px",
                "height": "40px"
            }),
            serde_json::json!({
                "display": "block",
                "width": "30px",
                "height": "20px",
                "marginLeft": "5px"
            }),
            serde_json::json!({"height": "10px", "flexGrow": "1"}),
        ];
        let legacy = legacy_run_nodes(&session, &inputs, &style_json, 200.0, 150.0);
        assert_legacy_parity(&out, &legacy, &inputs, "nested flex + text parity");
    }

    #[test]
    fn style_table_cache_reuses_unchanged_records_and_is_atomic_on_invalid_word() {
        let style_a = block(50.0, 40.0);
        let style_b = block(80.0, 40.0);
        let mut flat = Vec::new();
        flat.extend_from_slice(&style_a);
        flat.extend_from_slice(&style_b);
        let gens = [1u64, 1];
        let mut styles: Vec<CompiledStyle> = Vec::new();
        let mut cache = V2StyleTableCache::new();
        let first = sync_cache(&mut cache, &mut styles, &flat, &gens, &V2SideTables::default()).expect("valid sync");
        assert_eq!(first, StyleSyncStats { decoded: 2, reused: 0 });
        assert_eq!(cache.decode_count(), 2);
        assert_eq!(styles.len(), 2);
        assert_eq!(styles[0].get(Field::Width), "50px");
        assert_eq!(styles[1].get(Field::Width), "80px");

        // 只有尾部 word 数不对：长度校验失败，缓存与样式槽不变。
        let err = sync_cache(&mut cache, &mut styles, &flat[..200], &gens, &V2SideTables::default())
            .expect_err("flat length mismatch");
        assert_eq!(
            err,
            V2LayoutDriverError::StyleTableLengthMismatch {
                flat_words_len: 200,
                style_count: 2
            }
        );
        assert_eq!(cache.decode_count(), 2);

        // style 0 合法新词 + style 1 非法 enum word：整笔失败，style 0 不得被部分写回。
        let mut bad_flat = Vec::new();
        bad_flat.extend_from_slice(&block(99.0, 40.0));
        let mut bad_b = block(80.0, 40.0);
        bad_b[TYPED_STYLE_WORD_DISPLAY] = 15;
        bad_flat.extend_from_slice(&bad_b);
        let err = sync_cache(&mut cache, &mut styles, &bad_flat, &[2, 2], &V2SideTables::default())
            .expect_err("invalid typed style word must fail closed");
        assert!(matches!(
            err,
            V2LayoutDriverError::StyleDecode {
                style_id: 1,
                source: TypedStyleError::UnknownEnumCode { word, code: 15, .. }
            } if word == TYPED_STYLE_WORD_DISPLAY
        ));
        assert_eq!(styles.len(), 2);
        assert_eq!(styles[0].get(Field::Width), "50px", "style 0 stays untouched");
        assert_eq!(styles[1].get(Field::Width), "80px");
        assert_eq!(cache.decode_count(), 2, "failed sync must not count decodes");

        // 失败后合法同步：style 0 新词（gen 2）解码 1 条，style 1 记录/gen 未变复用。
        let mut next_valid = Vec::new();
        next_valid.extend_from_slice(&block(99.0, 40.0));
        next_valid.extend_from_slice(&style_b);
        let next = sync_cache(&mut cache, &mut styles, &next_valid, &[2, 1], &V2SideTables::default())
            .expect("valid sync after failure");
        assert_eq!(next, StyleSyncStats { decoded: 1, reused: 1 });
        assert_eq!(cache.decode_count(), 3);
        assert_eq!(styles[0].get(Field::Width), "99px");
        assert_eq!(styles[1].get(Field::Width), "80px");
    }

    #[test]
    fn style_cache_does_not_confuse_equal_gen_different_words_across_sessions() {
        let session_a = build_session(vec![block(50.0, 40.0)], &[-1], &[0]);
        let session_b = build_session(vec![block(90.0, 40.0)], &[-1], &[0]);
        assert_eq!(session_a.style_gen(), session_b.style_gen());
        let mut driver = V2LayoutDriver::new();
        let out_a = run_layout(&mut driver, &session_a, 200.0, 100.0, &[]);
        assert_box_close(box_row(&out_a, 100), [0.0, 0.0, 50.0, 40.0], "session A");
        let out_b = run_layout(&mut driver, &session_b, 200.0, 100.0, &[]);
        assert!(out_b.stats.full, "cross-session style change with same node_gen forces full");
        assert_eq!(out_b.stats.styles_decoded, 1, "different words re-decode despite same gen");
        assert_eq!(driver.style_decode_count(), 2);
        assert_box_close(box_row(&out_b, 100), [0.0, 0.0, 90.0, 40.0], "session B");
    }

    #[test]
    fn empty_session_returns_empty_rows() {
        let session = V2Session::new();
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 100.0, 50.0, &[]);
        assert!(first.boxes.is_empty());
        assert!(first.lines.is_empty());
        assert!(first.stats.full);
        assert_eq!(first.stats.dirty_rows, 0);
        let second = run_layout(&mut driver, &session, 100.0, 50.0, &[]);
        assert!(!second.stats.full);
        assert!(second.boxes.is_empty());
    }

    // -----------------------------------------------------------------
    // 9. Cross-session incremental validity (P1 regression: stale Engine cache)
    // -----------------------------------------------------------------

    #[test]
    fn cross_session_style_word_change_forces_full_relayout_matches_oracle() {
        // Reviewer repro 1: two fresh same-shape sessions, BFC root, style 1 width changes.
        let session_a = session_from(
            vec![bfc_block(300.0, 200.0), block(100.0, 40.0)],
            &[plain(-1, 0, 100), plain(0, 1, 101)],
        );
        let session_b = session_from(
            vec![bfc_block(300.0, 200.0), block(150.0, 40.0)],
            &[plain(-1, 0, 100), plain(0, 1, 101)],
        );
        assert_eq!(session_a.node_gen(), session_b.node_gen());
        assert_eq!(session_a.columns().external_node_id, session_b.columns().external_node_id);

        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session_a, 400.0, 400.0, &[]);
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 100.0, 40.0], "session A child");
        let second = run_layout(&mut driver, &session_b, 400.0, 400.0, &[]);
        assert!(
            second.stats.full,
            "same node_gen + different referenced style content must invalidate cache"
        );
        assert_eq!(second.stats.styles_decoded, 1);
        assert_eq!(second.stats.dirty_rows, 2);
        assert_box_close(box_row(&second, 101), [0.0, 0.0, 150.0, 40.0], "session B child");
        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session_b, 400.0, 400.0, &[]);
        assert_outputs_close(&second, &oracle, 1e-3, "cross-session style change vs full oracle");
    }

    #[test]
    fn cross_session_root_only_style_change_matches_oracle() {
        // Reviewer repro 2: single BFC root, style words differ, both node_gen = [1].
        let session_a = build_session(vec![bfc_block(50.0, 40.0)], &[-1], &[0]);
        let session_b = build_session(vec![bfc_block(90.0, 40.0)], &[-1], &[0]);
        assert_eq!(session_a.node_gen(), session_b.node_gen());

        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session_a, 400.0, 400.0, &[]);
        assert_box_close(box_row(&first, 100), [0.0, 0.0, 50.0, 40.0], "session A root");
        let second = run_layout(&mut driver, &session_b, 400.0, 400.0, &[]);
        assert!(second.stats.full);
        assert_eq!(second.stats.styles_decoded, 1);
        assert_eq!(second.stats.dirty_rows, 1);
        assert_box_close(box_row(&second, 100), [0.0, 0.0, 90.0, 40.0], "session B root");
        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session_b, 400.0, 400.0, &[]);
        assert_outputs_close(&second, &oracle, 1e-3, "cross-session root style vs full oracle");
    }

    #[test]
    fn cross_session_structure_change_under_same_node_gen_matches_oracle() {
        // Reviewer repro 3: same ext ids / style table / node_gen, row 2 reparented 0 -> 1.
        let styles = vec![flex_column(200.0, 100.0), block(100.0, 40.0), block(100.0, 20.0)];
        let session_a = session_from(
            styles.clone(),
            &[plain(-1, 0, 100), plain(0, 1, 101), plain(0, 2, 102)],
        );
        let session_b = session_from(
            styles,
            &[plain(-1, 0, 100), plain(0, 1, 101), plain(1, 2, 102)],
        );
        assert_eq!(session_a.node_gen(), session_b.node_gen());

        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session_a, 200.0, 100.0, &[]);
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 100.0, 40.0], "A row 1");
        assert_box_close(box_row(&first, 102), [0.0, 40.0, 100.0, 20.0], "A row 2 sibling");
        let second = run_layout(&mut driver, &session_b, 200.0, 100.0, &[]);
        assert!(second.stats.full, "same node_gen + parent_index change forces full");
        assert_eq!(second.stats.dirty_rows, 3);
        assert_box_close(box_row(&second, 101), [0.0, 0.0, 100.0, 40.0], "B row 1");
        assert_box_close(box_row(&second, 102), [0.0, 0.0, 100.0, 20.0], "B row 2 child");
        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session_b, 200.0, 100.0, &[]);
        assert_outputs_close(&second, &oracle, 1e-3, "cross-session structure vs full oracle");
    }

    #[test]
    fn cross_session_node_gen_advance_uses_incremental_dirty_path_matches_oracle() {
        // Same shape as repro 1 but style 1 changed through a session delta (gen advances),
        // so lineage collision does not trigger full and dirty propagation must stay sound.
        let session_a = session_from(
            vec![bfc_block(300.0, 200.0), block(100.0, 40.0)],
            &[plain(-1, 0, 100), plain(0, 1, 101)],
        );
        let mut session_b = session_from(
            vec![bfc_block(300.0, 200.0), block(100.0, 40.0)],
            &[plain(-1, 0, 100), plain(0, 1, 101)],
        );
        session_b
            .apply_delta(V2SessionDelta {
                style_updates: vec![(1, block(150.0, 40.0))],
                ..Default::default()
            })
            .expect("style delta");
        assert_eq!(session_b.node_gen(), &[1, 2]);

        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session_a, 400.0, 400.0, &[]);
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 100.0, 40.0], "session A child");
        let second = run_layout(&mut driver, &session_b, 400.0, 400.0, &[]);
        assert!(!second.stats.full, "node_gen advance marks the changed row, not full");
        assert_eq!(second.stats.dirty_rows, 2, "row 1 + root ancestor 0");
        assert_box_close(box_row(&second, 101), [0.0, 0.0, 150.0, 40.0], "session B child");
        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session_b, 400.0, 400.0, &[]);
        assert_outputs_close(&second, &oracle, 1e-3, "cross-session delta vs full oracle");
    }

    #[test]
    fn cross_session_intrinsic_column_change_same_styles_matches_oracle() {
        // Identical style table/hashes and node_gen; only row 1 intrinsic_w column differs.
        let styles = vec![
            flex_row(300.0, 100.0),
            { let mut target = words(); set_height(&mut target, 20.0); target },
            flex_grow_item(1.0, 20.0),
        ];
        let session_a = session_from(
            styles.clone(),
            &[
                plain(-1, 0, 100),
                Spec {
                    parent: 0,
                    style_id: 1,
                    external: 101,
                    flags: V2NodeFlags::REPLACED_INTRINSIC,
                    intrinsic: Some((40.0, 20.0)),
                },
                plain(0, 2, 102),
            ],
        );
        let session_b = session_from(
            styles,
            &[
                plain(-1, 0, 100),
                Spec {
                    parent: 0,
                    style_id: 1,
                    external: 101,
                    flags: V2NodeFlags::REPLACED_INTRINSIC,
                    intrinsic: Some((100.0, 20.0)),
                },
                plain(0, 2, 102),
            ],
        );
        assert_eq!(session_a.node_gen(), session_b.node_gen());

        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session_a, 300.0, 100.0, &[]);
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 40.0, 20.0], "A item");
        assert_box_close(box_row(&first, 102), [40.0, 0.0, 260.0, 20.0], "A grow");
        let second = run_layout(&mut driver, &session_b, 300.0, 100.0, &[]);
        assert!(second.stats.full, "same node_gen + column change forces full");
        assert_eq!(second.stats.styles_decoded, 0);
        assert_eq!(second.stats.styles_reused, 3);
        assert_eq!(second.stats.dirty_rows, 3);
        assert_box_close(box_row(&second, 101), [0.0, 0.0, 100.0, 20.0], "B item");
        assert_box_close(box_row(&second, 102), [100.0, 0.0, 200.0, 20.0], "B grow");
        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session_b, 300.0, 100.0, &[]);
        assert_outputs_close(&second, &oracle, 1e-3, "cross-session intrinsic vs full oracle");
    }

    #[test]
    fn cross_session_display_none_flag_change_matches_oracle() {
        // Identical styles/columns except row 1 flags gain DISPLAY_NONE, same node_gen.
        let styles = vec![bfc_block(300.0, 200.0), block(100.0, 40.0), block(100.0, 20.0)];
        let session_a = session_from(
            styles.clone(),
            &[plain(-1, 0, 100), plain(0, 1, 101), plain(0, 2, 102)],
        );
        let session_b = session_from(
            styles,
            &[
                plain(-1, 0, 100),
                Spec {
                    parent: 0,
                    style_id: 1,
                    external: 101,
                    flags: V2NodeFlags::DISPLAY_NONE,
                    intrinsic: None,
                },
                plain(0, 2, 102),
            ],
        );
        assert_eq!(session_a.node_gen(), session_b.node_gen());

        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session_a, 300.0, 200.0, &[]);
        assert_box_close(box_row(&first, 102), [0.0, 40.0, 100.0, 20.0], "A row 2");
        let second = run_layout(&mut driver, &session_b, 300.0, 200.0, &[]);
        assert!(second.stats.full, "same node_gen + flags change forces full");
        assert_eq!(second.stats.override_styles_decoded, 1);
        assert_eq!(box_row(&second, 101).box_flags, 0, "flag override hides row 1");
        assert_box_close(box_row(&second, 102), [0.0, 0.0, 100.0, 20.0], "B row 2 pulled up");
        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session_b, 300.0, 200.0, &[]);
        assert_outputs_close(&second, &oracle, 1e-3, "cross-session flag change vs full oracle");
    }

    #[test]
    fn identical_content_across_sessions_reuses_engine_cache_safely() {
        // Same columns/style signatures/text/viewport => cache reuse is mathematically sound
        // and must stay incremental (no spurious full invalidation).
        let styles = vec![flex_row(300.0, 100.0), block(50.0, 40.0), block(80.0, 60.0)];
        let session_a = build_session(styles.clone(), &[-1, 0, 0], &[0, 1, 2]);
        let session_b = build_session(styles, &[-1, 0, 0], &[0, 1, 2]);
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session_a, 300.0, 100.0, &[]);
        let second = run_layout(&mut driver, &session_b, 300.0, 100.0, &[]);
        assert!(!second.stats.full, "identical content must not force full");
        assert_eq!(second.stats.dirty_rows, 0);
        assert_eq!(second.stats.styles_decoded, 0);
        assert_eq!(second.stats.styles_reused, 3);
        assert!(second.stats.cache_hits >= 1, "engine cache hit is sound here: {second:?}");
        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session_b, 300.0, 100.0, &[]);
        assert_outputs_bit_equal(&second, &oracle, "identical cross-session vs fresh");
        assert_outputs_bit_equal(&first, &second, "identical cross-session boxes stable");
    }

    #[test]
    fn cross_session_reparent_with_advanced_child_gen_marks_old_parent_dirty() {
        // 4 rows: root(0) -> row1(1), row2(2); row3 moves from old parent row2 (in A) to new
        // parent row1 (in B). row3 node_gen advances (incremental path, not full) while old
        // parent row2's node_gen stays 1 and row2 is not an ancestor of the new chain: the
        // old parent row2 must be explicitly dirtied so its cached subtree cannot leak stale
        // row3 geometry.
        let styles = vec![
            flex_column(200.0, 100.0),
            flex_column(100.0, 40.0),
            flex_column(100.0, 30.0),
            block(20.0, 10.0),
        ];
        let session_a = session_from(
            styles.clone(),
            &[
                plain(-1, 0, 100),
                plain(0, 1, 101),
                plain(0, 2, 102),
                plain(2, 3, 103),
            ],
        );
        let mut session_b = session_from(
            styles,
            &[
                plain(-1, 0, 100),
                plain(0, 1, 101),
                plain(0, 2, 102),
                plain(1, 3, 103),
            ],
        );
        session_b
            .apply_delta(V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(3).with_intrinsic_h(1.0)],
                ..Default::default()
            })
            .expect("intrinsic column patch");
        assert_eq!(session_b.node_gen(), &[1, 1, 1, 2]);

        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session_a, 200.0, 100.0, &[]);
        assert_box_close(box_row(&first, 101), [0.0, 0.0, 100.0, 40.0], "A row 1");
        assert_box_close(box_row(&first, 102), [0.0, 40.0, 100.0, 30.0], "A row 2");
        assert_box_close(box_row(&first, 103), [0.0, 40.0, 20.0, 10.0], "A row 3 inside row 2");
        let second = run_layout(&mut driver, &session_b, 200.0, 100.0, &[]);
        assert!(
            !second.stats.full,
            "child node_gen advanced so lineage collision does not force full"
        );
        assert_eq!(
            second.stats.dirty_rows, 4,
            "row 3, new parent 1, old parent 2, root 0"
        );
        assert_box_close(box_row(&second, 102), [0.0, 40.0, 100.0, 30.0], "B row 2 empty");
        assert_box_close(box_row(&second, 103), [0.0, 0.0, 20.0, 10.0], "B row 3 inside row 1");
        let mut fresh = V2LayoutDriver::new();
        let oracle = run_layout(&mut fresh, &session_b, 200.0, 100.0, &[]);
        assert_outputs_close(&second, &oracle, 1e-3, "cross-session reparent vs full oracle");
    }

    #[test]
    fn reset_truncates_override_styles_and_preserves_decoded_base_cache() {
        let styles = vec![bfc_block(300.0, 200.0), block(100.0, 40.0), block(100.0, 20.0)];
        let session = session_from(
            styles,
            &[
                plain(-1, 0, 100),
                Spec {
                    parent: 0,
                    style_id: 1,
                    external: 101,
                    flags: V2NodeFlags::DISPLAY_NONE,
                    intrinsic: None,
                },
                plain(0, 2, 102),
            ],
        );
        let mut driver = V2LayoutDriver::new();
        let first = run_layout(&mut driver, &session, 300.0, 200.0, &[]);
        assert_eq!(first.stats.styles_decoded, 3);
        assert_eq!(first.stats.override_styles_decoded, 1);
        assert_eq!(driver.cached_style_slot_count(), 4, "3 base + 1 override");

        driver.reset();
        assert_eq!(
            driver.cached_style_slot_count(),
            3,
            "reset must truncate orphaned override styles"
        );
        let second = run_layout(&mut driver, &session, 300.0, 200.0, &[]);
        assert!(second.stats.full);
        assert_eq!(second.stats.styles_decoded, 0, "decoded base styles stay cached");
        assert_eq!(second.stats.styles_reused, 3);
        assert_eq!(second.stats.override_styles_decoded, 1, "override rebuilt after reset");
        assert_eq!(driver.cached_style_slot_count(), 4);
        assert_eq!(box_row(&second, 101).box_flags, 0);
        assert_box_close(box_row(&second, 102), [0.0, 0.0, 100.0, 20.0], "row 2 after reset");
    }

    // -----------------------------------------------------------------
    // ABI v2 side tables + inline tree flow + flex align-content
    // -----------------------------------------------------------------

    fn side_blob(out: &mut Vec<u32>, text: &str) {
        let bytes = text.as_bytes();
        out.push(bytes.len() as u32);
        out.extend(bytes.iter().map(|&byte| u32::from(byte)));
    }

    fn side_stream(records: &[(u32, Vec<(u32, Vec<u32>)>)]) -> Vec<u32> {
        let mut out = vec![SIDE_TABLE_MAGIC, SIDE_TABLE_VERSION, records.len() as u32];
        for (style_id, fields) in records {
            out.push(*style_id);
            out.push(fields.len() as u32);
            for (field_id, payload) in fields {
                out.push(*field_id);
                out.push(payload.len() as u32);
                out.extend_from_slice(payload);
            }
        }
        out
    }

    fn track_length(unit: u32, value: f32) -> Vec<u32> {
        vec![SIDE_TRACK_KIND_LENGTH, unit, value.to_bits()]
    }

    fn track_fr(value: f32) -> Vec<u32> {
        vec![SIDE_TRACK_KIND_FR, value.to_bits()]
    }

    fn set_line_height_px(target: &mut [u32], value: f32) {
        target[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
        target[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = value.to_bits();
    }

    #[test]
    fn side_tables_feed_grid_tracks_gap_and_placement() {
        let mut grid = words();
        set_display(&mut grid, "grid");
        set_width(&mut grid, 300.0);
        set_px(&mut grid, TYPED_STYLE_WORD_COLUMN_GAP_UNIT, TYPED_STYLE_WORD_COLUMN_GAP_VALUE, 10.0);
        set_px(&mut grid, TYPED_STYLE_WORD_ROW_GAP_UNIT, TYPED_STYLE_WORD_ROW_GAP_VALUE, 4.0);
        let mut item = words();
        set_display(&mut item, "block");
        set_height(&mut item, 20.0);
        let session = session_from(
            vec![grid.clone(), item.clone()],
            &[plain(-1, 0, 100), plain(0, 1, 101), plain(0, 1, 102), plain(0, 1, 103)],
        );
        let mut columns = vec![2u32];
        columns.extend(track_length(SIDE_UNIT_PX, 100.0));
        columns.extend(track_fr(1.0));
        let stream = side_stream(&[(
            0,
            vec![
                (SIDE_FIELD_GRID_TEMPLATE_COLUMNS, columns),
                (SIDE_FIELD_GRID_AUTO_FLOW, vec![0]),
            ],
        )]);
        let tables = parse_side_tables_words(&stream).expect("side tables parse");
        let mut driver = V2LayoutDriver::new();
        driver.set_side_tables(&tables);
        let out = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert_box_close(box_row(&out, 101), [0.0, 0.0, 100.0, 20.0], "grid a");
        assert_box_close(box_row(&out, 102), [110.0, 0.0, 190.0, 20.0], "grid b");
        assert_box_close(box_row(&out, 103), [0.0, 24.0, 100.0, 20.0], "grid c");

        // Column auto-flow + line placement + auto-columns.
        let mut root = words();
        set_display(&mut root, "grid");
        set_width(&mut root, 300.0);
        let mut pin = words();
        set_display(&mut pin, "block");
        set_height(&mut pin, 10.0);
        let mut flow = words();
        set_display(&mut flow, "block");
        set_height(&mut flow, 10.0);
        let session2 = session_from(
            vec![root, pin, flow],
            &[plain(-1, 0, 200), plain(0, 1, 201), plain(0, 2, 202), plain(0, 2, 203)],
        );
        let mut tcols = vec![3u32];
        tcols.extend(track_length(SIDE_UNIT_PX, 50.0));
        tcols.extend(track_length(SIDE_UNIT_PX, 100.0));
        tcols.extend(track_length(SIDE_UNIT_PX, 150.0));
        let mut trows = vec![2u32];
        trows.extend(track_length(SIDE_UNIT_PX, 20.0));
        trows.extend(track_length(SIDE_UNIT_PX, 30.0));
        let mut auto_cols = vec![1u32];
        auto_cols.extend(track_length(SIDE_UNIT_PX, 40.0));
        let stream2 = side_stream(&[
            (
                0,
                vec![
                    (SIDE_FIELD_GRID_TEMPLATE_COLUMNS, tcols),
                    (SIDE_FIELD_GRID_TEMPLATE_ROWS, trows),
                    (SIDE_FIELD_GRID_AUTO_FLOW, vec![1]),
                    (SIDE_FIELD_GRID_AUTO_COLUMNS, auto_cols),
                ],
            ),
            (
                1,
                vec![
                    (SIDE_FIELD_GRID_COLUMN_START, vec![SIDE_LINE_INTEGER, 2]),
                    (SIDE_FIELD_GRID_COLUMN_END, vec![SIDE_LINE_SPAN, 2]),
                    (SIDE_FIELD_GRID_ROW_START, vec![SIDE_LINE_INTEGER, 1]),
                ],
            ),
        ]);
        let tables2 = parse_side_tables_words(&stream2).expect("side tables 2 parse");
        let mut driver2 = V2LayoutDriver::new();
        driver2.set_side_tables(&tables2);
        let out2 = run_layout(&mut driver2, &session2, 300.0, 600.0, &[]);
        let pin_box = box_row(&out2, 201);
        assert_box_close(pin_box, [50.0, 0.0, 250.0, 10.0], "grid pin");
        let flow1 = box_row(&out2, 202);
        let flow2 = box_row(&out2, 203);
        assert_close(flow1.x, 0.0, "flow1 x");
        assert_close(flow1.y, 0.0, "flow1 y");
        assert_close(flow2.x, 0.0, "flow2 x");
        assert_close(flow2.y, 20.0, "flow2 y");
    }

    #[test]
    fn side_tables_feed_table_display_override_style_spacing_and_caption() {
        let mut root_style = words();
        set_display(&mut root_style, "block");
        set_width(&mut root_style, 300.0);
        let mut table = words();
        set_display(&mut table, "table");
        set_width(&mut table, 200.0);
        let mut row = words();
        set_display(&mut row, "block");
        let mut td1 = words();
        set_display(&mut td1, "table-cell");
        set_width(&mut td1, 100.0);
        set_height(&mut td1, 10.0);
        let mut td2 = words();
        set_display(&mut td2, "table-cell");
        set_width(&mut td2, 80.0);
        set_height(&mut td2, 15.0);
        let session = session_from(
            vec![root_style, table.clone(), row.clone(), td1, td2],
            &[
                plain(-1, 0, 100),
                plain(0, 1, 101),
                plain(1, 2, 102),
                plain(2, 3, 103),
                plain(2, 4, 104),
            ],
        );
        let mut driver = V2LayoutDriver::new();
        let stream = side_stream(&[(2, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_ROW])])]);
        driver.set_side_tables(&parse_side_tables_words(&stream).unwrap());
        let out = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert_box_close(box_row(&out, 103), [0.0, 0.0, 100.0 * 200.0 / 180.0, 15.0], "table td1 auto");
        assert_box_close(
            box_row(&out, 104),
            [100.0 * 200.0 / 180.0, 0.0, 80.0 * 200.0 / 180.0, 15.0],
            "table td2 auto",
        );

        // Fixed layout + border-spacing through side fields.
        let mut spacing = vec![2u32, SIDE_UNIT_PX, 5.0f32.to_bits(), SIDE_UNIT_PX, 3.0f32.to_bits()];
        let stream2 = side_stream(&[
            (2, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_ROW])]),
            (
                1,
                vec![
                    (SIDE_FIELD_TABLE_LAYOUT, vec![2]),
                    (SIDE_FIELD_BORDER_SPACING, std::mem::take(&mut spacing)),
                ],
            ),
        ]);
        driver.set_side_tables(&parse_side_tables_words(&stream2).unwrap());
        let out2 = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert_box_close(box_row(&out2, 103), [5.0, 3.0, 100.0, 15.0], "table td1 fixed+spacing");
        assert_box_close(box_row(&out2, 104), [110.0, 3.0, 80.0, 15.0], "table td2 fixed+spacing");

        // Caption display override + caption-side bottom.
        let mut caption = words();
        set_display(&mut caption, "block");
        set_height(&mut caption, 12.0);
        let mut tr_td1 = words();
        set_display(&mut tr_td1, "table-cell");
        set_width(&mut tr_td1, 100.0);
        set_height(&mut tr_td1, 10.0);
        let session3 = session_from(
            vec![root_style_clone(), table, row, tr_td1, caption],
            &[
                plain(-1, 0, 100),
                plain(0, 1, 101),
                plain(1, 2, 102),
                plain(2, 3, 103),
                plain(1, 4, 105),
            ],
        );
        let stream3 = side_stream(&[
            (2, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_ROW])]),
            (
                4,
                vec![
                    (SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_CAPTION]),
                    (SIDE_FIELD_CAPTION_SIDE, vec![2]),
                ],
            ),
        ]);
        let tables3 = parse_side_tables_words(&stream3).unwrap();
        let mut driver3 = V2LayoutDriver::new();
        driver3.set_side_tables(&tables3);
        let out3 = run_layout(&mut driver3, &session3, 300.0, 600.0, &[]);
        assert_box_close(box_row(&out3, 103), [0.0, 0.0, 200.0, 10.0], "caption bottom td");
        let cap_box = box_row(&out3, 105);
        assert_close(cap_box.x, 0.0, "caption x");
        assert_close(cap_box.y, 10.0, "caption y");
        assert_close(cap_box.w, 200.0, "caption w");
        assert_close(cap_box.h, 12.0, "caption h");
    }

    fn root_style_clone() -> Vec<u32> {
        let mut root_style = words();
        set_display(&mut root_style, "block");
        set_width(&mut root_style, 300.0);
        root_style
    }

    #[test]
    fn inline_tree_flow_flattens_multiple_text_runs_and_inline_wrapper() {
        let mut p_style = words();
        set_display(&mut p_style, "block");
        set_width(&mut p_style, 100.0);
        set_line_height_px(&mut p_style, 20.0);
        set_scalar(&mut p_style, TYPED_STYLE_WORD_FONT_SIZE_KIND, TYPED_STYLE_WORD_FONT_SIZE_VALUE, 20.0);
        let mut b_style = words();
        set_display(&mut b_style, "inline");
        set_line_height_px(&mut b_style, 20.0);
        set_scalar(&mut b_style, TYPED_STYLE_WORD_FONT_SIZE_KIND, TYPED_STYLE_WORD_FONT_SIZE_VALUE, 20.0);
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_line_height_px(&mut text_style, 20.0);
        set_scalar(&mut text_style, TYPED_STYLE_WORD_FONT_SIZE_KIND, TYPED_STYLE_WORD_FONT_SIZE_VALUE, 20.0);
        let specs = vec![
            plain(-1, 0, 100),
            Spec { parent: 0, style_id: 2, external: 101, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
            plain(0, 1, 102),
            Spec { parent: 2, style_id: 2, external: 103, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
            Spec { parent: 0, style_id: 2, external: 104, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
        ];
        let session = session_from(vec![p_style, b_style, text_style], &specs);
        let mk_input = |text: &str| {
            V2TextInput {
                text: text.to_string(),
                advances: text.chars().map(|_| 10.0).collect(),
                ascent: 16.0,
                descent: 4.0,
                normal_line_height: 20.0,
                line_ascent: Some(16.0),
                line_box_height: Some(20.0),
                trim_width: None,
                x_height: Some(10.0),
                soft_hyphen_advance: None,
            }
        };
        let inputs = vec![
            None,
            Some(mk_input("一二三")),
            None,
            Some(mk_input("四五六")),
            Some(mk_input("七八九十甲乙丙丁戊己庚辛")),
        ];
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 800.0, 600.0, &inputs);
        assert_box_close(box_row(&out, 100), [0.0, 0.0, 100.0, 40.0], "inline p");
        assert_box_close(box_row(&out, 101), [0.0, 0.0, 30.0, 20.0], "t1 box");
        assert_box_close(box_row(&out, 102), [30.0, 0.0, 30.0, 20.0], "b wrapper box");
        assert_box_close(box_row(&out, 103), [30.0, 0.0, 30.0, 20.0], "bt box");
        assert_box_close(box_row(&out, 104), [0.0, 0.0, 100.0, 40.0], "t2 union box");
        let t2_lines: Vec<V2DriverLineRow> = out.lines.iter().copied().filter(|line| line.row == 4).collect();
        assert_eq!(t2_lines.len(), 2, "tail run splits across two lines");
        assert_close(t2_lines[0].x, 60.0, "t2 line0 x");
        assert_close(t2_lines[0].width, 40.0, "t2 line0 width");
        assert_eq!(t2_lines[0].start, 0);
        assert_eq!(t2_lines[0].end, 4);
        assert_close(t2_lines[1].x, 0.0, "t2 line1 x");
        assert_close(t2_lines[1].width, 80.0, "t2 line1 width");
        assert_eq!(t2_lines[1].start, 4);
        assert_eq!(t2_lines[1].end, 12);
        let t1_lines: Vec<V2DriverLineRow> = out.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(t1_lines.len(), 1);
        assert_close(t1_lines[0].x, 0.0, "t1 line x");
        assert_close(t1_lines[0].width, 30.0, "t1 line width");
        let b_lines = out.lines.iter().filter(|line| line.row == 3).count();
        assert_eq!(b_lines, 1, "wrapper child text has one line");
    }

    fn flex_root_style(direction: &str, wrap: &str, align_items: &str, align_content: &str) -> Vec<u32> {
        let mut target = words();
        set_display(&mut target, "flex");
        set_enum_word(&mut target, TYPED_STYLE_WORD_FLEX_DIRECTION, &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS, direction);
        set_enum_word(&mut target, TYPED_STYLE_WORD_FLEX_WRAP, &TYPED_STYLE_FLEX_WRAP_KEYWORDS, wrap);
        set_enum_word(&mut target, TYPED_STYLE_WORD_ALIGN_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, align_items);
        if !align_content.is_empty() {
            set_enum_word(&mut target, TYPED_STYLE_WORD_ALIGN_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, align_content);
        }
        set_width(&mut target, 100.0);
        set_height(&mut target, 100.0);
        target
    }

    fn assert_flex_pair(driver: &mut V2LayoutDriver, session: &V2Session, a: [f32; 4], b: [f32; 4], label: &str) {
        let out = run_layout(driver, session, 200.0, 200.0, &[]);
        assert_box_close(box_row(&out, 101), a, &format!("{label} a"));
        assert_box_close(box_row(&out, 102), b, &format!("{label} b"));
    }

    #[test]
    fn flex_align_content_distributes_wrapped_lines_and_mirrors_wrap_reverse() {
        let mut item = words();
        set_display(&mut item, "block");
        set_width(&mut item, 60.0);
        set_height(&mut item, 20.0);
        let row_specs = [plain(-1, 0, 100), plain(0, 1, 101), plain(0, 1, 102)];
        let mut driver = V2LayoutDriver::new();
        {
            let session = session_from(vec![flex_root_style("row", "wrap", "flex-start", "space-between"), item.clone()], &row_specs);
            assert_flex_pair(&mut driver, &session, [0.0, 0.0, 60.0, 20.0], [0.0, 80.0, 60.0, 20.0], "space-between");
        }
        {
            let session = session_from(vec![flex_root_style("row", "wrap", "flex-start", "flex-end"), item.clone()], &row_specs);
            assert_flex_pair(&mut driver, &session, [0.0, 60.0, 60.0, 20.0], [0.0, 80.0, 60.0, 20.0], "flex-end");
        }
        {
            let session = session_from(vec![flex_root_style("row", "wrap", "flex-start", "center"), item.clone()], &row_specs);
            assert_flex_pair(&mut driver, &session, [0.0, 30.0, 60.0, 20.0], [0.0, 50.0, 60.0, 20.0], "center");
        }
        {
            let session = session_from(vec![flex_root_style("row", "wrap", "flex-start", "stretch"), item.clone()], &row_specs);
            assert_flex_pair(&mut driver, &session, [0.0, 0.0, 60.0, 20.0], [0.0, 50.0, 60.0, 20.0], "stretch");
        }
        {
            let session = session_from(vec![flex_root_style("row", "wrap-reverse", "flex-start", "center"), item.clone()], &row_specs);
            assert_flex_pair(&mut driver, &session, [0.0, 50.0, 60.0, 20.0], [0.0, 30.0, 60.0, 20.0], "wrap-reverse center");
        }
        {
            let session = session_from(vec![flex_root_style("row", "wrap-reverse", "flex-start", ""), item.clone()], &row_specs);
            assert_flex_pair(&mut driver, &session, [0.0, 20.0, 60.0, 20.0], [0.0, 0.0, 60.0, 20.0], "wrap-reverse legacy");
        }
        {
            let mut col_item = words();
            set_display(&mut col_item, "block");
            set_height(&mut col_item, 60.0);
            set_width(&mut col_item, 20.0);
            let session = session_from(
                vec![flex_root_style("column", "wrap-reverse", "flex-start", "center"), col_item],
                &row_specs,
            );
            assert_flex_pair(&mut driver, &session, [180.0, 0.0, 20.0, 60.0], [80.0, 0.0, 20.0, 60.0], "column wrap-reverse");
        }
    }

    #[test]
    fn m1441_tagline_real_metrics_centered_split_geometry() {
        fn set_max_width_px(target: &mut [u32], value: f32) {
            target[TYPED_STYLE_WORD_MAX_WIDTH_UNIT] = TYPED_STYLE_UNIT_PX;
            target[TYPED_STYLE_WORD_MAX_WIDTH_VALUE] = value.to_bits();
        }
        fn set_font_px(target: &mut [u32], value: f32) {
            target[TYPED_STYLE_WORD_FONT_SIZE_KIND] = TYPED_STYLE_SCALAR_KIND_VALUE;
            target[TYPED_STYLE_WORD_FONT_SIZE_VALUE] = value.to_bits();
        }
        fn set_margin_auto(target: &mut [u32], top: Option<()>, right: bool, bottom: Option<()>, left: bool) {
            if top.is_some() {
                target[TYPED_STYLE_WORD_MARGIN_TOP_UNIT] = TYPED_STYLE_UNIT_AUTO_KEYWORD;
            }
            if right {
                target[TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT] = TYPED_STYLE_UNIT_AUTO_KEYWORD;
            }
            if bottom.is_some() {
                target[TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT] = TYPED_STYLE_UNIT_AUTO_KEYWORD;
            }
            if left {
                target[TYPED_STYLE_WORD_MARGIN_LEFT_UNIT] = TYPED_STYLE_UNIT_AUTO_KEYWORD;
            }
        }
        let mut root_style = words();
        set_display(&mut root_style, "block");
        set_width(&mut root_style, 710.0);
        let mut p_style = words();
        set_display(&mut p_style, "block");
        set_max_width_px(&mut p_style, 540.0);
        set_margin_auto(&mut p_style, Some(()), true, Some(()), true);
        set_font_px(&mut p_style, 15.0);
        set_line_height_px(&mut p_style, 24.75);
        p_style[TYPED_STYLE_WORD_TEXT_ALIGN] = 3; // center
        let mut b_style = words();
        set_display(&mut b_style, "inline");
        set_font_px(&mut b_style, 15.0);
        set_line_height_px(&mut b_style, 24.75);
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_font_px(&mut text_style, 15.0);
        set_line_height_px(&mut text_style, 24.75);
        let specs = vec![
            plain(-1, 0, 100),
            plain(0, 1, 101),
            Spec { parent: 1, style_id: 2, external: 102, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
            plain(1, 3, 103),
            Spec { parent: 3, style_id: 2, external: 104, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
            Spec { parent: 1, style_id: 2, external: 105, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
        ];
        let session = session_from(vec![root_style, p_style, text_style, b_style], &specs);
        let mk_input = |text: &str| V2TextInput {
            text: text.to_string(),
            advances: text.chars().map(|_| 15.0).collect(),
            ascent: 16.875,
            descent: 7.875,
            normal_line_height: 24.75,
            line_ascent: Some(16.875),
            line_box_height: Some(24.75),
            trim_width: None,
            x_height: Some(7.5),
            soft_hyphen_advance: None,
        };
        let inputs = vec![
            None,
            None,
            Some(mk_input("把叠成小山的图案搬进卡槽，")),
            None,
            Some(mk_input("三张一样")),
            Some(mk_input("就消掉。地形会越来越陡，你能爬到第几层？")),
        ];
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 1000.0, 900.0, &inputs);
        assert_box_close(box_row(&out, 101), [85.0, 0.0, 540.0, 49.5], "tagline p");
        assert_box_close(box_row(&out, 102), [92.5, 0.0, 195.0, 24.75], "t1");
        assert_box_close(box_row(&out, 103), [287.5, 0.0, 60.0, 24.75], "b wrapper");
        assert_box_close(box_row(&out, 104), [287.5, 0.0, 60.0, 24.75], "bt");
        assert_box_close(box_row(&out, 105), [340.0, 0.0, 277.5, 49.5], "tail union");
        let tail_lines: Vec<V2DriverLineRow> = out.lines.iter().copied().filter(|line| line.row == 5).collect();
        assert_eq!(tail_lines.len(), 2, "tail lines");
        assert_close(tail_lines[0].x, 347.5, "tail line0 x");
        assert_close(tail_lines[0].width, 270.0, "tail line0 width");
        assert_eq!((tail_lines[0].start, tail_lines[0].end), (0, 18));
        assert_close(tail_lines[0].baseline_y, 16.875, "tail line0 baseline");
        assert_close(tail_lines[1].x, 340.0, "tail line1 x");
        assert_close(tail_lines[1].width, 30.0, "tail line1 width");
        assert_eq!((tail_lines[1].start, tail_lines[1].end), (18, 20));
        assert_close(tail_lines[1].baseline_y, 41.625, "tail line1 baseline");
    }

    #[test]
    fn m1441_grid_item_max_width_center_wraps_cjk_text() {
        fn set_max_width_px(target: &mut [u32], value: f32) {
            target[TYPED_STYLE_WORD_MAX_WIDTH_UNIT] = TYPED_STYLE_UNIT_PX;
            target[TYPED_STYLE_WORD_MAX_WIDTH_VALUE] = value.to_bits();
        }
        fn set_font_px(target: &mut [u32], value: f32) {
            target[TYPED_STYLE_WORD_FONT_SIZE_KIND] = TYPED_STYLE_SCALAR_KIND_VALUE;
            target[TYPED_STYLE_WORD_FONT_SIZE_VALUE] = value.to_bits();
        }
        let mut grid_style = words();
        set_display(&mut grid_style, "grid");
        set_width(&mut grid_style, 600.0);
        grid_style[TYPED_STYLE_WORD_JUSTIFY_ITEMS] = 4; // center
        let mut item_style = words();
        set_display(&mut item_style, "block");
        set_max_width_px(&mut item_style, 200.0);
        set_font_px(&mut item_style, 15.0);
        set_line_height_px(&mut item_style, 24.75);
        let mut text_style = words();
        set_display(&mut text_style, "inline-block");
        set_font_px(&mut text_style, 15.0);
        set_line_height_px(&mut text_style, 24.75);
        let specs = vec![
            plain(-1, 0, 200),
            plain(0, 1, 201),
            Spec { parent: 1, style_id: 2, external: 202, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
        ];
        let session = session_from(vec![grid_style, item_style, text_style], &specs);
        let columns = vec![1u32, SIDE_TRACK_KIND_FR, 1.0f32.to_bits()];
        let stream = side_stream(&[(0, vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, columns)])]);
        let tables = parse_side_tables_words(&stream).unwrap();
        let mut driver = V2LayoutDriver::new();
        driver.set_side_tables(&tables);
        let text = "一二三四五六七八九十".repeat(3);
        let input = V2TextInput {
            text: text.clone(),
            advances: text.chars().map(|_| 15.0).collect(),
            ascent: 16.875,
            descent: 7.875,
            normal_line_height: 24.75,
            line_ascent: Some(16.875),
            line_box_height: Some(24.75),
            trim_width: None,
            x_height: Some(7.5),
            soft_hyphen_advance: None,
        };
        let inputs = vec![None, None, Some(input)];
        let out = run_layout(&mut driver, &session, 1000.0, 900.0, &inputs);
        let item = box_row(&out, 201);
        assert_close(item.x, 200.0, "grid item x");
        assert_close(item.w, 200.0, "grid item w");
        let text_box = box_row(&out, 202);
        assert!(text_box.line_count >= 3, "CJK wraps into >=3 lines, got {}", text_box.line_count);
        assert_close(item.h, text_box.line_count as f32 * 24.75, "item height matches wrapped lines");
        let lines: Vec<V2DriverLineRow> = out.lines.iter().copied().filter(|line| line.row == 2).collect();
        for line in &lines {
            assert!(line.width <= 200.0 + 0.01, "wrapped line width {} <= 200", line.width);
        }
        let first = lines.first().unwrap();
        let last = lines.last().unwrap();
        assert_close(last.baseline_y - first.baseline_y, (lines.len() - 1) as f32 * 24.75, "line spacing");
    }

    #[test]
    fn table_caption_uses_own_width_height_and_advances_table_flow() {
        let mut root = words();
        set_display(&mut root, "block");
        set_width(&mut root, 300.0);
        let mut table = words();
        set_display(&mut table, "table");
        set_width(&mut table, 200.0);
        let mut caption = words();
        set_display(&mut caption, "block");
        set_width(&mut caption, 150.0);
        set_height(&mut caption, 6.0);
        let mut row = words();
        set_display(&mut row, "block");
        let mut cell_a = words();
        set_display(&mut cell_a, "table-cell");
        set_width(&mut cell_a, 100.0);
        set_height(&mut cell_a, 7.0);
        let mut cell_b = words();
        set_display(&mut cell_b, "table-cell");
        set_width(&mut cell_b, 80.0);
        set_height(&mut cell_b, 8.0);
        let session = session_from(
            vec![root, table, caption, row, cell_a, cell_b],
            &[
                plain(-1, 0, 300),
                plain(0, 1, 301),
                plain(1, 2, 302),
                plain(1, 3, 303),
                plain(3, 4, 304),
                plain(1, 3, 305),
                plain(5, 5, 306),
            ],
        );
        let stream = side_stream(&[
            (2, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_CAPTION])]),
            (3, vec![(SIDE_FIELD_DISPLAY_OVERRIDE, vec![SIDE_DISPLAY_TABLE_ROW])]),
        ]);
        let tables = parse_side_tables_words(&stream).unwrap();
        let mut driver = V2LayoutDriver::new();
        driver.set_side_tables(&tables);
        let out = run_layout(&mut driver, &session, 600.0, 900.0, &[]);
        assert_box_close(box_row(&out, 302), [0.0, 0.0, 150.0, 6.0], "caption own width/height");
        let header = box_row(&out, 304);
        assert_close(header.y, 6.0, "header cell y below caption");
        assert_close(header.h, 7.0, "header cell h");
        let body = box_row(&out, 306);
        assert_close(body.y, 13.0, "body cell y below header");
        assert_close(body.h, 8.0, "body cell h");
        let table_box = box_row(&out, 301);
        assert_close(table_box.h, 21.0, "table height includes caption + rows");
    }

    fn grid_tracks_px_fr(first_px: f32) -> Vec<u32> {
        let mut columns = vec![2u32];
        columns.extend(track_length(SIDE_UNIT_PX, first_px));
        columns.extend(track_fr(1.0));
        columns
    }

    #[test]
    fn granular_side_table_change_redecodes_only_changed_style_and_matches_fresh_oracle() {
        let mut root = auto_block();
        set_width(&mut root, 300.0);
        let mut grid = words();
        set_display(&mut grid, "grid");
        set_width(&mut grid, 300.0);
        let mut item = auto_block();
        set_height(&mut item, 20.0);
        let sibling = block(100.0, 10.0);
        let session = session_from(
            vec![root, grid, item, sibling],
            &[
                plain(-1, 0, 100),
                plain(0, 1, 101),
                plain(1, 2, 102),
                plain(1, 2, 103),
                plain(1, 2, 104),
                plain(0, 3, 105),
            ],
        );
        let stream_a = side_stream(&[(
            1,
            vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, grid_tracks_px_fr(100.0))],
        )]);
        let tables_a = parse_side_tables_words(&stream_a).unwrap();
        let mut driver = V2LayoutDriver::new();
        driver.set_side_tables(&tables_a);
        let first = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert!(first.stats.full);
        assert_eq!(first.stats.styles_decoded, 4);
        assert_eq!(driver.style_decode_count(), 4);
        assert_box_close(box_row(&first, 102), [0.0, 0.0, 100.0, 20.0], "item a");
        assert_box_close(box_row(&first, 103), [100.0, 0.0, 200.0, 20.0], "item b");
        assert_box_close(box_row(&first, 104), [0.0, 20.0, 100.0, 20.0], "item c");
        assert_box_close(box_row(&first, 105), [0.0, 40.0, 100.0, 10.0], "sibling below grid");

        // 只改 style 1 的 grid 列定义：仅 style 1 重解码，仅引用它的 row 1 + 祖先 root 标脏。
        let stream_b = side_stream(&[(
            1,
            vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, grid_tracks_px_fr(50.0))],
        )]);
        let tables_b = parse_side_tables_words(&stream_b).unwrap();
        driver.set_side_tables(&tables_b);
        let second = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert!(!second.stats.full, "side table edit keeps incremental path");
        assert_eq!(second.stats.styles_decoded, 1, "only changed style 1 re-decoded");
        assert_eq!(second.stats.styles_reused, 3);
        assert_eq!(driver.style_decode_count(), 5);
        assert_eq!(second.stats.dirty_rows, 2, "grid row 1 + root ancestor only");
        assert_eq!(second.stats.override_styles_decoded, 0);
        assert_box_close(box_row(&second, 102), [0.0, 0.0, 50.0, 20.0], "item a shrunk");
        assert_box_close(box_row(&second, 103), [50.0, 0.0, 250.0, 20.0], "item b widened");
        assert_box_close(box_row(&second, 104), [0.0, 20.0, 50.0, 20.0], "item c shrunk");
        assert_box_close(box_row(&second, 105), [0.0, 40.0, 100.0, 10.0], "sibling unchanged");

        let mut fresh = V2LayoutDriver::new();
        fresh.set_side_tables(&tables_b);
        let oracle = run_layout(&mut fresh, &session, 300.0, 600.0, &[]);
        assert_outputs_bit_equal(&second, &oracle, "granular side-table change vs fresh driver");

        // 清空侧表：只有原来有侧表记录的 style 1 重解码，输出回到无网格轨道状态。
        let cleared = parse_side_tables_words(&[]).unwrap();
        driver.set_side_tables(&cleared);
        let third = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert!(!third.stats.full);
        assert_eq!(third.stats.styles_decoded, 1, "clearing only re-decodes style 1");
        assert_eq!(third.stats.styles_reused, 3);
        let mut fresh_clear = V2LayoutDriver::new();
        fresh_clear.set_side_tables(&cleared);
        let oracle_clear = run_layout(&mut fresh_clear, &session, 300.0, 600.0, &[]);
        assert_outputs_bit_equal(&third, &oracle_clear, "cleared side table vs fresh driver");
    }

    #[test]
    fn granular_side_table_change_keeps_unaffected_override_slots() {
        let mut root = auto_block();
        set_width(&mut root, 300.0);
        let mut grid = words();
        set_display(&mut grid, "grid");
        set_width(&mut grid, 200.0);
        let mut item = auto_block();
        set_height(&mut item, 20.0);
        let hidden_style = block(100.0, 10.0);
        let specs = vec![
            plain(-1, 0, 100),
            plain(0, 1, 101),
            Spec { parent: 1, style_id: 2, external: 102, flags: 0, intrinsic: None },
            Spec {
                parent: 0,
                style_id: 3,
                external: 103,
                flags: V2NodeFlags::DISPLAY_NONE,
                intrinsic: None,
            },
        ];
        let session = session_from(vec![root, grid, item, hidden_style], &specs);
        let stream_a = side_stream(&[(
            1,
            vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, grid_tracks_px_fr(50.0))],
        )]);
        let tables_a = parse_side_tables_words(&stream_a).unwrap();
        let mut driver = V2LayoutDriver::new();
        driver.set_side_tables(&tables_a);
        let first = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert_eq!(first.stats.styles_decoded, 4);
        assert_eq!(first.stats.override_styles_decoded, 1);
        assert_eq!(driver.cached_style_slot_count(), 5);

        // 只改 style 1 的侧表：style 3 的 DISPLAY_NONE 覆盖槽保持缓存，不重解码。
        let stream_b = side_stream(&[(
            1,
            vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, grid_tracks_px_fr(120.0))],
        )]);
        let tables_b = parse_side_tables_words(&stream_b).unwrap();
        driver.set_side_tables(&tables_b);
        let second = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert!(!second.stats.full);
        assert_eq!(second.stats.styles_decoded, 1, "only style 1");
        assert_eq!(second.stats.override_styles_decoded, 0, "style 3 override slot reused");
        assert_eq!(driver.cached_style_slot_count(), 5);
        assert_eq!(second.stats.dirty_rows, 2, "grid row + root");
        assert_eq!(box_row(&second, 103).box_flags, 0, "hidden row stays hidden");
        let mut fresh = V2LayoutDriver::new();
        fresh.set_side_tables(&tables_b);
        let oracle = run_layout(&mut fresh, &session, 300.0, 600.0, &[]);
        assert_outputs_bit_equal(&second, &oracle, "override reuse vs fresh driver");

        // 再改 style 3 的侧表：其覆盖槽被丢弃并重解码；style 1 的基础样式复用缓存。
        let stream_c = side_stream(&[
            (
                1,
                vec![(SIDE_FIELD_GRID_TEMPLATE_COLUMNS, grid_tracks_px_fr(120.0))],
            ),
            (3, vec![(SIDE_FIELD_TABLE_LAYOUT, vec![1])]),
        ]);
        let tables_c = parse_side_tables_words(&stream_c).unwrap();
        driver.set_side_tables(&tables_c);
        let third = run_layout(&mut driver, &session, 300.0, 600.0, &[]);
        assert!(!third.stats.full);
        assert_eq!(third.stats.styles_decoded, 1, "only style 3");
        assert_eq!(third.stats.styles_reused, 3);
        assert_eq!(third.stats.override_styles_decoded, 1, "style 3 override rebuilt");
        assert_eq!(driver.cached_style_slot_count(), 5);
        assert_eq!(third.stats.dirty_rows, 2, "hidden row 3 + root");
        let mut fresh_c = V2LayoutDriver::new();
        fresh_c.set_side_tables(&tables_c);
        let oracle_c = run_layout(&mut fresh_c, &session, 300.0, 600.0, &[]);
        assert_outputs_bit_equal(&third, &oracle_c, "override rebuild vs fresh driver");
        assert_eq!(
            box_row(&third, 103).box_flags,
            0,
            "hidden row stays hidden after side flip"
        );
    }

    // -----------------------------------------------------------------
    // M271: text-align justify expansion + soft-hyphen line-end replacement
    // -----------------------------------------------------------------
    fn m271_text_run(text: &str, advances: &[f32], soft_hyphen_advance: Option<f32>) -> V2TextInput {
        V2TextInput {
            text: text.to_string(),
            advances: advances.to_vec(),
            ascent: 12.0,
            descent: 4.0,
            normal_line_height: 16.0,
            line_ascent: Some(12.0),
            line_box_height: Some(16.0),
            trim_width: None,
            x_height: Some(6.0),
            soft_hyphen_advance,
        }
    }

    fn m271_block_with_text_style(width: f32, align: &str, white_space: &str) -> (Vec<u32>, Vec<u32>) {
        let mut root = words();
        set_display(&mut root, "block");
        set_width(&mut root, width);
        set_scalar(&mut root, TYPED_STYLE_WORD_FONT_SIZE_KIND, TYPED_STYLE_WORD_FONT_SIZE_VALUE, 16.0);
        set_line_height_px(&mut root, 16.0);
        set_enum_word(&mut root, TYPED_STYLE_WORD_TEXT_ALIGN, &TYPED_STYLE_TEXT_ALIGN_KEYWORDS, align);
        set_enum_word(&mut root, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, white_space);
        let mut text = words();
        set_display(&mut text, "inline-block");
        set_scalar(&mut text, TYPED_STYLE_WORD_FONT_SIZE_KIND, TYPED_STYLE_WORD_FONT_SIZE_VALUE, 16.0);
        set_line_height_px(&mut text, 16.0);
        set_enum_word(&mut text, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, white_space);
        (root, text)
    }

    #[test]
    fn m271_justify_expands_soft_wrapped_lines_only() {
        let specs = vec![
            plain(-1, 0, 100),
            Spec { parent: 0, style_id: 1, external: 101, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
        ];
        let (root, text_style) = m271_block_with_text_style(40.0, "justify", "normal");
        let session = session_from(vec![root, text_style], &specs);
        // "aa bb cc dd": a=7 space=4 b=8 c=6 d=7 -> "aa bb"=34, "cc dd"=30.
        let advances = vec![7.0, 7.0, 4.0, 8.0, 8.0, 4.0, 6.0, 6.0, 4.0, 7.0, 7.0];
        let inputs = vec![None, Some(m271_text_run("aa bb cc dd", &advances, None))];
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 200.0, 200.0, &inputs);
        let lines: Vec<V2DriverLineRow> = out.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(lines.len(), 2, "two lines");
        assert_close(lines[0].width, 40.0, "justified line 0 fills the content width");
        assert_close(lines[0].justify_extra, 6.0, "one internal space absorbs 40-34");
        assert_eq!((lines[0].start, lines[0].end), (0, 5), "line 0 source range");
        assert_close(lines[1].width, 30.0, "last line stays natural width");
        assert_close(lines[1].justify_extra, 0.0, "last line not justified");
        assert_eq!((lines[1].start, lines[1].end), (6, 11), "line 1 source range");
        assert_eq!(box_row(&out, 101).line_count, 2);

        // Control: text-align left keeps the natural 34px line.
        let (root_left, text_left) = m271_block_with_text_style(40.0, "left", "normal");
        let session_left = session_from(vec![root_left, text_left], &specs);
        let mut driver_left = V2LayoutDriver::new();
        let out_left = run_layout(&mut driver_left, &session_left, 200.0, 200.0, &inputs);
        let lines_left: Vec<V2DriverLineRow> = out_left.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(lines_left.len(), 2);
        assert_close(lines_left[0].width, 34.0, "left line 0 natural width");
        assert_close(lines_left[0].justify_extra, 0.0, "left line 0 not justified");

        // Warm cache pass (same driver/session) must preserve justify_extra.
        let cached = run_layout(&mut driver, &session, 200.0, 200.0, &inputs);
        let cached_lines: Vec<V2DriverLineRow> = cached.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(cached_lines, lines, "cached relayout preserves justify_extra");
    }

    #[test]
    fn m271_justify_skips_hard_break_and_spaceless_lines() {
        let specs = vec![
            plain(-1, 0, 100),
            Spec { parent: 0, style_id: 1, external: 101, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
        ];
        // Hard break (pre-wrap newline) before paragraph end must not stretch.
        let (root, text_style) = m271_block_with_text_style(40.0, "justify", "pre-wrap");
        let session = session_from(vec![root, text_style], &specs);
        let advances = vec![7.0, 7.0, 4.0, 8.0, 8.0, 0.0, 6.0, 6.0, 4.0, 7.0, 7.0];
        let inputs = vec![None, Some(m271_text_run("aa bb\ncc dd", &advances, None))];
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 200.0, 200.0, &inputs);
        let lines: Vec<V2DriverLineRow> = out.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(lines.len(), 2, "hard break produces two lines");
        assert_close(lines[0].width, 34.0, "hard-break line is a paragraph end (not stretched)");
        assert_close(lines[0].justify_extra, 0.0, "hard-break line has no justify extra");
        assert_close(lines[1].width, 30.0, "tail line natural");
        assert_close(lines[1].justify_extra, 0.0, "tail line has no justify extra");

        // Soft-wrapped CJK line without any U+0020 space: no expansion point, no stretch.
        let (root_cjk, text_cjk) = m271_block_with_text_style(30.0, "justify", "normal");
        let session_cjk = session_from(vec![root_cjk, text_cjk], &specs);
        let inputs_cjk = vec![None, Some(m271_text_run("中文字体", &[12.0, 12.0, 12.0, 12.0], None))];
        let mut driver_cjk = V2LayoutDriver::new();
        let out_cjk = run_layout(&mut driver_cjk, &session_cjk, 200.0, 200.0, &inputs_cjk);
        let lines_cjk: Vec<V2DriverLineRow> = out_cjk.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(lines_cjk.len(), 2, "CJK wraps between characters");
        assert_close(lines_cjk[0].width, 24.0, "spaceless line keeps natural width");
        assert_close(lines_cjk[0].justify_extra, 0.0, "no justify point -> no extra");
    }

    #[test]
    fn m271_soft_hyphen_line_end_replacement_driver() {
        let specs = vec![
            plain(-1, 0, 100),
            Spec { parent: 0, style_id: 1, external: 101, flags: V2NodeFlags::HAS_TEXT, intrinsic: None },
        ];
        let (root, text_style) = m271_block_with_text_style(40.0, "left", "normal");
        let session = session_from(vec![root, text_style], &specs);
        // "aaaa\u{ad}bb": a=8, shy=0, b=8; provider hyphen advance = 6.
        let advances = vec![8.0, 8.0, 8.0, 8.0, 0.0, 8.0, 8.0];
        let inputs = vec![None, Some(m271_text_run("aaaa\u{ad}bb", &advances, Some(6.0)))];
        let mut driver = V2LayoutDriver::new();
        let out = run_layout(&mut driver, &session, 200.0, 200.0, &inputs);
        let lines: Vec<V2DriverLineRow> = out.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(lines.len(), 2, "soft wrap after the soft hyphen");
        assert_close(lines[0].width, 38.0, "line 0 = 32 content + 6 hyphen advance");
        assert_eq!(lines[0].soft_hyphen, Some(6.0), "line 0 renders the hyphen");
        assert_eq!((lines[0].start, lines[0].end), (0, 5), "line 0 includes the U+00AD slot");
        assert_close(lines[1].width, 16.0, "line 1 natural width");
        assert_eq!(lines[1].soft_hyphen, None);
        assert_eq!((lines[1].start, lines[1].end), (5, 7), "line 1 starts after the soft hyphen");

        // Warm cache pass (same driver/session) must preserve the line metadata.
        let cached = run_layout(&mut driver, &session, 200.0, 200.0, &inputs);
        let cached_lines: Vec<V2DriverLineRow> = cached.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(cached_lines, lines, "cached relayout preserves soft-hyphen metadata");

        // M748: content + hyphen > limit disables the soft-hyphen breakpoint;
        // the whole segment stays on one line with the hyphen hidden.
        let (root_narrow, text_narrow) = m271_block_with_text_style(32.0, "left", "normal");
        let session_narrow = session_from(vec![root_narrow, text_narrow], &specs);
        let mut driver_narrow = V2LayoutDriver::new();
        let out_narrow = run_layout(&mut driver_narrow, &session_narrow, 200.0, 200.0, &inputs);
        let lines_narrow: Vec<V2DriverLineRow> = out_narrow.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(lines_narrow.len(), 1, "over-wide hyphen breakpoint stays one line");
        assert_close(lines_narrow[0].width, 48.0, "whole segment overflow width (hyphen hidden)");
        assert_eq!(lines_narrow[0].soft_hyphen, None, "no hyphen when the breakpoint is rejected");

        // No provider hyphen metric: fail-safe (break still applies, no hyphen advance).
        let inputs_no_metric = vec![None, Some(m271_text_run("aaaa\u{ad}bb", &advances, None))];
        let mut driver_no_metric = V2LayoutDriver::new();
        let out_no_metric = run_layout(&mut driver_no_metric, &session, 200.0, 200.0, &inputs_no_metric);
        let lines_no_metric: Vec<V2DriverLineRow> = out_no_metric.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(lines_no_metric.len(), 2);
        assert_close(lines_no_metric[0].width, 32.0, "no hyphen advance without provider metric");
        assert_eq!(lines_no_metric[0].soft_hyphen, None);

        // Paragraph-end soft hyphen (no following content) never renders a hyphen.
        let inputs_end = vec![None, Some(m271_text_run("aaaa\u{ad}", &[8.0, 8.0, 8.0, 8.0, 0.0], Some(6.0)))];
        let mut driver_end = V2LayoutDriver::new();
        let out_end = run_layout(&mut driver_end, &session, 200.0, 200.0, &inputs_end);
        let lines_end: Vec<V2DriverLineRow> = out_end.lines.iter().copied().filter(|line| line.row == 1).collect();
        assert_eq!(lines_end.len(), 1);
        assert_close(lines_end[0].width, 32.0, "paragraph-end soft hyphen stays hidden");
        assert_eq!(lines_end[0].soft_hyphen, None);
    }

}


#[cfg(test)]
mod btnshrinkua_driver_tests {
    use super::*;
    use crate::layout::TAG_BUTTON;
    use crate::style::{style_from_typed_words, TYPED_STYLE_WORD_BOX_SIZING, TYPED_STYLE_WORD_DISPLAY};
    use crate::v2_tree::validate_and_build;

    fn driver_tests_word_table(table: &[&str], key: &str) -> u32 {
        table.iter().position(|item| *item == key).unwrap_or(0) as u32
    }

    fn build_source(columns: &V2OwnedTreeColumns, tree: &V2ValidatedTree) -> V2SourceBuffers {
        let n = columns.parent_index.len();
        let styles: Vec<CompiledStyle> = (0..n)
            .map(|id| {
                let mut words = vec![0u32; TYPED_STYLE_STRIDE_WORDS];
                words[TYPED_STYLE_WORD_DISPLAY] = driver_tests_word_table(
                    &crate::style::TYPED_STYLE_DISPLAY_KEYWORDS,
                    if id == 0 && n == 2 { "table-cell" } else { "block" },
                );
                words[TYPED_STYLE_WORD_BOX_SIZING] = driver_tests_word_table(
                    &crate::style::TYPED_STYLE_BOX_SIZING_KEYWORDS,
                    "border-box",
                );
                style_from_typed_words(&words).unwrap()
            })
            .collect();
        V2SourceBuffers::build(
            columns,
            tree,
            (0..n).collect(),
            &styles,
            vec![None, None],
            #[cfg(feature = "hooks-v1")]
            &LayoutExtrasTable::default(),
        )
    }

    #[test]
    fn m860_button_tag_bit_maps_to_button_tag_and_flags() {
        let mut columns = V2OwnedTreeColumns::initialized(2);
        columns.parent_index[0] = -1;
        columns.parent_index[1] = 0;
        // Row 0 (style 0 = table-cell, button bit set) is excluded; row 1 (style 1 = block) is button.
        columns.flags[0] = V2_NODE_FLAG_BUTTON_TAG;
        columns.flags[1] = V2_NODE_FLAG_BUTTON_TAG;
        let tree = validate_and_build(
            &columns.as_columns(),
            crate::v2_tree::V2TreeOptions {
                allow_empty: false,
                allow_forest: false,
                require_preorder: false,
                style_count: Some(2),
            },
        )
        .unwrap();
        let buffers = build_source(&columns, &tree);
        let source = V2Source {
            columns: &columns,
            buffers: &buffers,
        };
        assert_eq!(source.tag(0), "");
        assert_eq!(source.tag_flags(0), 0, "table-cell role keeps non-button tag flags");
        assert_eq!(source.tag(1), "button");
        assert_eq!(source.tag_flags(1), TAG_BUTTON);
        assert_ne!(V2NodeFlags::KNOWN_MASK, 0, "KNOWN_MASK constant unchanged at 0x07FF");
        assert_eq!(V2NodeFlags::KNOWN_MASK, 0x07FF);
    }

    #[test]
    fn m860_unflagged_and_pseudo_rows_have_legacy_empty_tag() {
        let mut columns = V2OwnedTreeColumns::initialized(3);
        columns.parent_index[0] = -1;
        columns.parent_index[1] = 0;
        columns.parent_index[2] = 0;
        columns.flags[1] = V2NodeFlags::PSEUDO_BEFORE | V2_NODE_FLAG_BUTTON_TAG;
        columns.flags[2] = 0;
        let tree = validate_and_build(
            &columns.as_columns(),
            crate::v2_tree::V2TreeOptions {
                allow_empty: false,
                allow_forest: false,
                require_preorder: false,
                style_count: Some(2),
            },
        )
        .unwrap();
        let buffers = build_source(&columns, &tree);
        let source = V2Source {
            columns: &columns,
            buffers: &buffers,
        };
        assert_eq!(source.tag(0), "");
        assert_eq!(source.tag_flags(0), 0);
        assert_eq!(source.tag(1), "", "pseudo kind rows never get button tag");
        assert_eq!(source.tag_flags(1), 0);
        assert_eq!(source.tag(2), "");
        assert_eq!(source.tag_flags(2), 0, "unflagged row stays zero");
    }
}

#[cfg(all(test, feature = "hooks-v1"))]
mod m462_extras_driver_tests {
    use super::*;
    use crate::layout::extras::{
        decode_layout_extras_words, LAYOUT_EXTRAS_FLAG_MARGIN_AUTO, LAYOUT_EXTRAS_FLAG_TABLE_SPAN,
        LAYOUT_EXTRAS_MAGIC, LAYOUT_EXTRAS_MARGIN_LEFT_AUTO,
        LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO, LAYOUT_EXTRAS_STRIDE_WORDS, LAYOUT_EXTRAS_VERSION,
    };
    use crate::v2_session::V2SessionInput;
    use crate::style::{style_from_typed_words, TYPED_STYLE_STRIDE_WORDS};
    use crate::v2_tree::{validate_and_build, V2OwnedTreeColumns, V2TreeOptions};

    fn extras_stream(rows: &[[u32; LAYOUT_EXTRAS_STRIDE_WORDS]]) -> Vec<u32> {
        let mut words = vec![
            LAYOUT_EXTRAS_MAGIC,
            LAYOUT_EXTRAS_VERSION,
            rows.len() as u32,
            0,
            0,
            0,
        ];
        for row in rows {
            words.extend_from_slice(row);
        }
        words
    }

    #[test]
    fn m462_extras_table_span_overrides_driver_source_columns() {
        let mut columns = V2OwnedTreeColumns::initialized(2);
        columns.parent_index[1] = 0;
        columns.col_span[1] = 1;
        columns.row_span[1] = 1;
        let tree = validate_and_build(
            &columns.as_columns(),
            V2TreeOptions {
                allow_empty: false,
                allow_forest: false,
                require_preorder: false,
                style_count: Some(2),
            },
        )
        .expect("valid tree");
        let styles: Vec<CompiledStyle> = (0..2)
            .map(|_| style_from_typed_words(&vec![0u32; TYPED_STYLE_STRIDE_WORDS]).unwrap())
            .collect();
        let texts: Vec<Option<V2RowText>> = vec![None, None];

        let mut row = [0u32; LAYOUT_EXTRAS_STRIDE_WORDS];
        row[0] = LAYOUT_EXTRAS_FLAG_TABLE_SPAN;
        row[2] = 3;
        row[3] = 2;
        let table = decode_layout_extras_words(
            &extras_stream(&[[0u32; LAYOUT_EXTRAS_STRIDE_WORDS], row]),
            2,
        )
        .expect("extras decode");
        let buffers = V2SourceBuffers::build(&columns, &tree, vec![0, 1], &styles, texts, &table);
        assert_eq!(buffers.col_spans[0], 1, "row 0 has no span extras");
        assert_eq!(buffers.row_spans[0], 1);
        assert_eq!(buffers.col_spans[1], 3, "extras span col overrides node column");
        assert_eq!(buffers.row_spans[1], 2, "extras span row overrides node column");
    }

    #[test]
    fn m462_driver_compiles_margin_auto_extras_and_centers_child() {
        // Root width 200, child width 50 with zero margins in the style record; the
        // extras row supplies left+right auto margins -> child centers at x=75.
        let mut style_root = vec![0u32; TYPED_STYLE_STRIDE_WORDS];
        style_root[1] = 2; // display block
        style_root[7] = 1; // width unit px
        style_root[8] = 200.0f32.to_bits();
        let mut style_child = vec![0u32; TYPED_STYLE_STRIDE_WORDS];
        style_child[1] = 2;
        style_child[7] = 1;
        style_child[8] = 50.0f32.to_bits();
        for (unit_word, value_word) in [(19usize, 20usize), (21, 22), (23, 24), (25, 26)] {
            style_child[unit_word] = 1;
            style_child[value_word] = 0.0f32.to_bits();
        }
        let mut columns = V2OwnedTreeColumns::initialized(2);
        columns.parent_index[1] = 0;
        columns.style_id[0] = 0;
        columns.style_id[1] = 1;
        let mut session = V2Session::new();
        session
            .set_full_tree(V2SessionInput {
                columns,
                styles: vec![style_root, style_child],
                text_run_count: 0,
            })
            .expect("set tree");

        let mut row = [0u32; LAYOUT_EXTRAS_STRIDE_WORDS];
        row[0] = LAYOUT_EXTRAS_FLAG_MARGIN_AUTO;
        row[1] = LAYOUT_EXTRAS_MARGIN_LEFT_AUTO | LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO;
        let table = decode_layout_extras_words(
            &extras_stream(&[[0u32; LAYOUT_EXTRAS_STRIDE_WORDS], row]),
            2,
        )
        .expect("extras decode");

        let mut driver = V2LayoutDriver::new();
        driver.set_layout_extras(&table);
        let request = V2LayoutRequest::new(400.0, 300.0);
        let out = driver.run(&session, &request).expect("layout run");
        let root = out.boxes.iter().find(|b| b.external_node_id == 0).expect("root box");
        let child = out.boxes.iter().find(|b| b.external_node_id == 1).expect("child box");
        assert!(
            (child.x - 75.0).abs() < 0.01,
            "child x expected 75, got {} (root x={} w={}, child w={})",
            child.x, root.x, root.w, child.w
        );
        assert!((child.w - 50.0).abs() < 0.01, "child w expected 50, got {}", child.w);

        // Clearing extras re-runs the same session: the child returns to x=0.
        driver.set_layout_extras(&Default::default());
        let out2 = driver.run(&session, &request).expect("layout run after clear");
        let child2 = out2.boxes.iter().find(|b| b.external_node_id == 1).expect("child box");
        assert!(child2.x.abs() < 0.01, "child x expected 0, got {}", child2.x);
    }
}

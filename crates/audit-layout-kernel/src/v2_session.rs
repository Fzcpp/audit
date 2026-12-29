// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! ABI v2 会话状态：持久树/样式缓冲、原子增量提交、dirty 子树与行输出代次记账。
//!
//! 对应 `docs/ARCHITECTURE-NO-COMPROMISE.md` §3.3.1–§3.3.2 与 §3.3 入口导出清单的增量语义
//! （`session_new` / `set_tree` 全量列 / `apply_delta` 节点/样式/文本增量 / `relayout`
//! dirty + viewport）。本模块是纯 Rust 会话状态机，**不调用布局引擎**（真实 Engine run 的
//! 接线属于后续 ABI 集成 PR），但把 ABI v2 需要的持久缓冲、代次键与 touched 范围全部备好：
//!
//! - **持久树列**：上次提交的 [`V2OwnedTreeColumns`]（9 列 SoA）与已校验的
//!   [`V2ValidatedTree`]（children CSR / 前序 / 子树区间 / external 反查）。树校验与区间
//!   合并复用 [`crate::v2_tree`]。
//! - **持久 typed StyleTable**：每条 `TYPED_STYLE_STRIDE_WORDS`（128）个 u32 word，插入/更新时
//!   全部经 [`crate::style::style_from_typed_words`] 解码为 [`CompiledStyle`]；解码失败即整笔
//!   事务失败。`style_raw_words` 保存 128 word 原始记录（步长固定），`style_gen` 记录每个
//!   style_id 的内容代次。超过 128 word 的记录只读前 128 word、尾部忽略（与
//!   `style_from_typed_words` 的契约一致）。
//! - **代次**：
//!   - `node_gen[row]`：行自身 9 列（parent/style_id/flags/text_run_id/intrinsic_w/h/
//!     col_span/row_span/external_node_id）任一变化、或该行引用的 style_id 的 `style_gen`
//!     变化、或父子挂接结构变化（见 `structural_dirty_mask`）时 `+1`；新行从 1 开始；
//!     未变化行保持原值（幂等 `set_full_tree` / 无变化 delta 不推进任何 node_gen）。
//!   - `style_gen[style_id]`：仅当该 style_id 的 128 word 记录内容变化时 `+1`（新 style 从 1
//!     开始）。引用该 style 的行在同一笔提交里推进 `node_gen`，缓存键可立即看到变化。
//!   - `row_output_gen[row]`：输出行代次，只在 `mark_relayout_complete` / `consume_touched`
//!     对 touched 行 `+1`，宿主据此重传/重画输出行；未 touched 行保持原值。新行初始 0，
//!     行数变化时按行号截断/补 0。
//!   - `session_generation`：每次成功提交（`set_full_tree` / `apply_delta`）单调 `+1`，作为
//!     提交版本返回给调用方；`relayout_begin` 生成的计划绑定该版本，过期计划被拒绝。
//! - **原子性（M110 原则）**：`set_full_tree` / `apply_delta` 先在局部候选值上完成全部
//!   结构修改、style 解码、树校验与 text_run_id 校验，任何一步失败立即返回
//!   [`V2SessionError`]；`self` 在整个失败路径上逐位不变（可用
//!   [`V2Session::serialize_state_hash`] 与 `PartialEq` 验证）。全部校验通过后才进入唯一的
//!   提交段，提交段内没有可失败操作。
//! - **touched 语义**：每次成功提交把「本笔实际变化行 ∪ 尚未被消费的旧 pending 行（按
//!   external_node_id 映射到新行表，已删除的外部 id 丢弃）」经
//!   [`crate::v2_tree::merge_touched_ranges`] 归一成有序、互不重叠、相邻合并的前序半开区间
//!   `pending_touched`。`relayout_begin` 只读不写，把额外 `dirty_rows` 的子树区间与
//!   `pending_touched` 合并成计划；`mark_relayout_complete` 校验计划版本与区间后推进
//!   touched 行的 `row_output_gen` 并清空 `pending_touched`。
//!
//! 由 [`crate::v2_abi::V2AbiSession`] 组合并经由 wasm `air_layout_*` 导出面驱动；
//! 模块级 `allow(dead_code)` 保留给尚未接线的查询辅助（与 `v2_tree` /
//! `style::typed_style_v2` 同惯例）。
#![allow(dead_code)]

use crate::layout::CompiledStyle;
use crate::style::{style_from_typed_words, TypedStyleError, TYPED_STYLE_STRIDE_WORDS};
use crate::v2_tree::{
    merge_touched_ranges, validate_and_build, V2OwnedTreeColumns, V2TreeColumns, V2TreeError,
    V2TreeOptions, V2ValidatedTree, V2_KNOWN_FLAGS_MASK, NONE_TEXT_RUN,
};
use std::collections::BTreeMap;
use std::fmt;

// ABI v2 StyleTable 固定步长：128×u32 / 512 B（§3.3.1）。
const _: () = assert!(TYPED_STYLE_STRIDE_WORDS == 128);

// ---------------------------------------------------------------------------
// Input / delta types
// ---------------------------------------------------------------------------

/// 全量建树输入（对应 ABI v2 `set_tree` 全量列 + StyleTable + Header 的 `text_run_count`）。
#[derive(Clone, Debug, PartialEq)]
pub struct V2SessionInput {
    /// 完整 9 列节点表（所有权容器；校验与索引构建复用 `crate::v2_tree`）。
    pub columns: V2OwnedTreeColumns,
    /// 完整 typed StyleTable：下标即 style_id，每条记录至少 128 word（只读前 128 word）。
    pub styles: Vec<Vec<u32>>,
    /// 文本运行表行数；节点 `text_run_id != NONE_TEXT_RUN` 时必须 `< text_run_count`。
    pub text_run_count: u32,
}

/// 行选择器：按当前候选行号或按外部节点 id 定位一行。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum V2RowSelector {
    /// 行号（`0..node_count`）。
    Row(u32),
    /// 外部节点 id（候选行表内必须恰好匹配一行）。
    External(u32),
}

/// 局部节点列补丁：`Some` 字段覆盖候选行对应列，`None` 保持原值。
///
/// 补丁按 `V2SessionDelta::node_patches` 顺序依次应用；选择器针对「应用当时」的候选行表
/// 解析（前面的补丁若改了 `external_node_id`，后续 `External` 选择器看到的是新值）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct V2NodePatch {
    pub selector: V2RowSelector,
    pub parent_index: Option<i32>,
    pub style_id: Option<u32>,
    pub flags: Option<u32>,
    pub text_run_id: Option<u32>,
    pub intrinsic_w: Option<f32>,
    pub intrinsic_h: Option<f32>,
    pub col_span: Option<u16>,
    pub row_span: Option<u16>,
    pub external_node_id: Option<u32>,
}

impl V2NodePatch {
    fn selector_only(selector: V2RowSelector) -> Self {
        Self {
            selector,
            parent_index: None,
            style_id: None,
            flags: None,
            text_run_id: None,
            intrinsic_w: None,
            intrinsic_h: None,
            col_span: None,
            row_span: None,
            external_node_id: None,
        }
    }

    /// 按行号定位的空白补丁。
    pub fn at_row(row: u32) -> Self {
        Self::selector_only(V2RowSelector::Row(row))
    }

    /// 按外部节点 id 定位的空白补丁。
    pub fn at_external(external_node_id: u32) -> Self {
        Self::selector_only(V2RowSelector::External(external_node_id))
    }

    pub fn with_parent_index(mut self, parent_index: i32) -> Self {
        self.parent_index = Some(parent_index);
        self
    }

    pub fn with_style_id(mut self, style_id: u32) -> Self {
        self.style_id = Some(style_id);
        self
    }

    pub fn with_flags(mut self, flags: u32) -> Self {
        self.flags = Some(flags);
        self
    }

    pub fn with_text_run_id(mut self, text_run_id: u32) -> Self {
        self.text_run_id = Some(text_run_id);
        self
    }

    pub fn with_intrinsic_w(mut self, intrinsic_w: f32) -> Self {
        self.intrinsic_w = Some(intrinsic_w);
        self
    }

    pub fn with_intrinsic_h(mut self, intrinsic_h: f32) -> Self {
        self.intrinsic_h = Some(intrinsic_h);
        self
    }

    pub fn with_intrinsic(mut self, intrinsic_w: f32, intrinsic_h: f32) -> Self {
        self.intrinsic_w = Some(intrinsic_w);
        self.intrinsic_h = Some(intrinsic_h);
        self
    }

    pub fn with_col_span(mut self, col_span: u16) -> Self {
        self.col_span = Some(col_span);
        self
    }

    pub fn with_row_span(mut self, row_span: u16) -> Self {
        self.row_span = Some(row_span);
        self
    }

    pub fn with_external_node_id(mut self, external_node_id: u32) -> Self {
        self.external_node_id = Some(external_node_id);
        self
    }
}

/// 追加到候选行表末尾的新行（9 列完整取值）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct V2NewRow {
    pub parent_index: i32,
    pub style_id: u32,
    pub flags: u32,
    pub text_run_id: u32,
    pub intrinsic_w: f32,
    pub intrinsic_h: f32,
    pub col_span: u16,
    pub row_span: u16,
    pub external_node_id: u32,
}

impl V2NewRow {
    /// 以 ABI v2 缺省值构造挂到 `parent_index` 下的新行：`style_id=0`、`flags=0`、
    /// `text_run_id=NONE_TEXT_RUN`、固有尺寸 `0.0`、跨度 `1`。`parent_index = -1` 为根。
    pub fn child(parent_index: i32, external_node_id: u32) -> Self {
        Self {
            parent_index,
            style_id: 0,
            flags: 0,
            text_run_id: NONE_TEXT_RUN,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
            col_span: 1,
            row_span: 1,
            external_node_id,
        }
    }

    /// 单根新建行（`parent_index = -1`）。
    pub fn root(external_node_id: u32) -> Self {
        Self::child(-1, external_node_id)
    }

    pub fn with_style_id(mut self, style_id: u32) -> Self {
        self.style_id = style_id;
        self
    }

    pub fn with_flags(mut self, flags: u32) -> Self {
        self.flags = flags;
        self
    }

    pub fn with_text_run_id(mut self, text_run_id: u32) -> Self {
        self.text_run_id = text_run_id;
        self
    }

    pub fn with_intrinsic(mut self, intrinsic_w: f32, intrinsic_h: f32) -> Self {
        self.intrinsic_w = intrinsic_w;
        self.intrinsic_h = intrinsic_h;
        self
    }

    pub fn with_spans(mut self, col_span: u16, row_span: u16) -> Self {
        self.col_span = col_span;
        self.row_span = row_span;
        self
    }
}

/// 增量提交输入（对应 ABI v2 `apply_delta` 的节点/样式/文本增量）。
///
/// 候选状态按以下固定顺序在局部副本上构建与校验（任意一步失败都不修改会话）：
/// 1. 树基础：`replace_tree` 若为 `Some` 整表替换节点列，否则克隆当前已提交列；
/// 2. `node_patches`：按顺序逐条应用（选择器针对应用当时的候选行表解析）；
/// 3. `append_rows`：按顺序追加到候选行表末尾；
/// 4. `remove_rows`：在补丁/追加后的候选行表上解析全部选择器（去重），删除这些行并把
///    剩余行的 `parent_index` 重映射到新行号；若某个未被删除的行仍以被删行为父，返回
///    [`V2SessionError::RemoveRowHasChildren`]；
/// 5. `style_updates`：按顺序应用（`style_id < style_count` 更新已有记录，
///    `style_id == style_count` 追加新记录，`style_id > style_count` 报
///    [`V2SessionError::StyleUpdateOutOfRange`]）；每条记录都必须通过
///    `style_from_typed_words` 解码；同一 style_id 多次更新按顺序后者生效，内容未变时
///    `style_gen` 不推进；
/// 6. 树校验（`validate_and_build`：单根/非空/列长/父链/span/flags/固有尺寸/外部 id 唯一/
///    `style_id < style_count`）；
/// 7. `text_run_id` 校验：`text_run_id != NONE_TEXT_RUN` 时必须 `< 候选 text_run_count`
///    （`text_run_count` 为 `Some` 时替换，否则沿用当前值）；
/// 8. 计算变化行 / `node_gen` / `pending_touched` 并原子提交。
///
/// 文本内容本体属于后续 ABI 文本运行表；本会话跟踪 `text_run_count` 与逐行 `text_run_id`，
/// 文本增量即通过 `node_patches` 改 `text_run_id`（可同时用 `text_run_count` 扩容）或改
/// `intrinsic_w/h` 等列。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct V2SessionDelta {
    /// 整表替换节点列（可选）；不提供则在当前已提交节点列副本上做补丁/追加/删除。
    pub replace_tree: Option<V2OwnedTreeColumns>,
    /// 逐行局部列补丁（顺序应用）。
    pub node_patches: Vec<V2NodePatch>,
    /// 追加到行表末尾的新行（顺序应用）。
    pub append_rows: Vec<V2NewRow>,
    /// 要删除的已有行（在补丁/追加之后解析；被删行不得仍有未删子行）。
    pub remove_rows: Vec<V2RowSelector>,
    /// typed StyleTable 更新/追加：`(style_id, words)`（顺序应用，每条须可解码）。
    pub style_updates: Vec<(u32, Vec<u32>)>,
    /// 新文本运行表行数；`None` 沿用当前值。
    pub text_run_count: Option<u32>,
}

/// 借用版增量输入（FFI 零拷贝路径）：节点列替换视图与扁平 style word 表直接借用输入切片，
/// `style_update_words.len()` 必须等于 `style_update_ids.len() * 128`。
///
/// 语义与校验顺序与 [`V2SessionDelta`] 完全一致；唯一差别是 style 记录直接按 128 word
/// 步长从借用切片解码，不构造逐条 `Vec<u32>` 中间副本。
#[derive(Clone, Debug)]
pub struct V2SessionDeltaView<'a> {
    /// 整表替换节点列借用视图（可选）。
    pub replace_tree: Option<V2TreeColumns<'a>>,
    /// 逐行局部列补丁（顺序应用）。
    pub node_patches: &'a [V2NodePatch],
    /// 追加到行表末尾的新行（顺序应用）。
    pub append_rows: &'a [V2NewRow],
    /// 要删除的已有行（在补丁/追加之后解析）。
    pub remove_rows: &'a [V2RowSelector],
    /// style upsert id 列表。
    pub style_update_ids: &'a [u32],
    /// 扁平 128 word 记录表（长度 = `style_update_ids.len() * 128`）。
    pub style_update_words: &'a [u32],
    /// 新文本运行表行数；`None` 沿用当前值。
    pub text_run_count: Option<u32>,
}

/// style upsert 来源抽象：所有权路径（`(id, Vec<u32>)`）与借用扁平路径共享同一提交核心。
enum StyleUpdatesSource<'a> {
    Pairs(&'a [(u32, &'a [u32])]),
    Flat {
        ids: &'a [u32],
        words: &'a [u32],
    },
}

impl<'a> StyleUpdatesSource<'a> {
    fn len(&self) -> usize {
        match self {
            StyleUpdatesSource::Pairs(list) => list.len(),
            StyleUpdatesSource::Flat { ids, .. } => ids.len(),
        }
    }

    fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn get(&self, index: usize) -> (u32, &'a [u32]) {
        match self {
            StyleUpdatesSource::Pairs(list) => list[index],
            StyleUpdatesSource::Flat { ids, words } => {
                let ids: &'a [u32] = ids;
                let words: &'a [u32] = words;
                let start = index * TYPED_STYLE_STRIDE_WORDS;
                (ids[index], &words[start..start + TYPED_STYLE_STRIDE_WORDS])
            }
        }
    }
}

/// 增量输入里的可选整表替换节点列来源（所有权或借用视图）。
enum ColumnsReplacement<'a> {
    Owned(V2OwnedTreeColumns),
    Borrowed(V2TreeColumns<'a>),
}

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

/// 会话操作错误。任何变体返回时 `V2Session` 均保持调用前状态不变。
#[derive(Clone, Debug, PartialEq)]
pub enum V2SessionError {
    /// 树校验 / touched 范围 / dirty 行错误（透传 [`V2TreeError`]）。
    Tree(V2TreeError),
    /// style 记录解码失败；`style_id` 为候选表目标行号。
    StyleDecode {
        style_id: u32,
        source: TypedStyleError,
    },
    /// `style_updates` 的目标 id 既不是已有行也不是紧邻末尾的新增行。
    StyleUpdateOutOfRange {
        style_id: u32,
        style_count: usize,
    },
    /// style 表行数超出 u32 索引容量。
    TooManyStyles { count: usize },
    /// 扁平 style word 表长度不是 128 word 步长的整数倍或与 `style_count` 不匹配。
    StyleTableLengthMismatch { style_count: usize, words: usize },
    /// 节点带文本但 `text_run_id >= text_run_count`。
    TextRunIdOutOfRange {
        node: usize,
        text_run_id: u32,
        text_run_count: u32,
    },
    /// 行选择器越界。
    RowOutOfRange { row: u32, node_count: usize },
    /// `External` 选择器没有匹配行。
    UnknownExternalNodeId { external_node_id: u32 },
    /// `External` 选择器匹配到多行（候选表存在重复 external_node_id）。
    AmbiguousExternalNodeId { external_node_id: u32 },
    /// 被删除的行仍有未删除的子行。
    RemoveRowHasChildren { row: u32, child: u32 },
    /// viewport 宽高非有限或 `<= 0`。
    InvalidViewport { width: f32, height: f32 },
    /// scroll 偏移非有限。
    InvalidScroll { x: f32, y: f32 },
    /// relayout 计划生成后会话已提交新版本。
    StaleRelayoutPlan {
        plan_generation: u64,
        session_generation: u64,
    },
    /// relayout 计划区间非法（越界/空/未排序/重叠）。
    InvalidRelayoutRange {
        start: u32,
        end: u32,
        node_count: usize,
    },
}

impl fmt::Display for V2SessionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            V2SessionError::Tree(error) => write!(f, "tree validation error: {error}"),
            V2SessionError::StyleDecode { style_id, source } => {
                write!(f, "style {style_id} decode failed: {source}")
            }
            V2SessionError::StyleUpdateOutOfRange {
                style_id,
                style_count,
            } => write!(
                f,
                "style update id {style_id} is out of range for style_count {style_count} (only == style_count may append)"
            ),
            V2SessionError::TooManyStyles { count } => {
                write!(f, "style_count {count} exceeds u32 index capacity")
            }
            V2SessionError::StyleTableLengthMismatch { style_count, words } => write!(
                f,
                "flat style table has {words} words, expected {style_count} * {TYPED_STYLE_STRIDE_WORDS}"
            ),
            V2SessionError::TextRunIdOutOfRange {
                node,
                text_run_id,
                text_run_count,
            } => write!(
                f,
                "node {node} text_run_id {text_run_id} is out of range for text_run_count {text_run_count}"
            ),
            V2SessionError::RowOutOfRange { row, node_count } => {
                write!(f, "row {row} is out of range for node_count {node_count}")
            }
            V2SessionError::UnknownExternalNodeId { external_node_id } => {
                write!(f, "external_node_id {external_node_id} not found")
            }
            V2SessionError::AmbiguousExternalNodeId { external_node_id } => {
                write!(f, "external_node_id {external_node_id} matches multiple rows")
            }
            V2SessionError::RemoveRowHasChildren { row, child } => {
                write!(f, "cannot remove row {row}: remaining child row {child}")
            }
            V2SessionError::InvalidViewport { width, height } => {
                write!(f, "invalid viewport {width}x{height} (must be finite and > 0)")
            }
            V2SessionError::InvalidScroll { x, y } => {
                write!(f, "invalid scroll offsets ({x}, {y}) (must be finite)")
            }
            V2SessionError::StaleRelayoutPlan {
                plan_generation,
                session_generation,
            } => write!(
                f,
                "relayout plan generation {plan_generation} is stale (session generation is {session_generation})"
            ),
            V2SessionError::InvalidRelayoutRange {
                start,
                end,
                node_count,
            } => write!(
                f,
                "invalid relayout touched range [{start}, {end}) for node_count {node_count}"
            ),
        }
    }
}

impl std::error::Error for V2SessionError {}

impl From<V2TreeError> for V2SessionError {
    fn from(error: V2TreeError) -> Self {
        V2SessionError::Tree(error)
    }
}

// ---------------------------------------------------------------------------
// Relayout plan
// ---------------------------------------------------------------------------

/// `relayout_begin` 生成的只读重排/输出上传计划。
///
/// `touched_subtree_ranges` 是有序、互不重叠、相邻合并的前序半开区间
/// `[start, end)`（覆盖 `dirty_rows` 各子树 ∪ 会话 `pending_touched`）；
/// `touched_rows()` 按前序顺序逐个产出被覆盖的行号，每行恰好一次。
#[derive(Clone, Debug, PartialEq)]
pub struct V2RelayoutPlan {
    /// 计划生成时的会话版本；`mark_relayout_complete` 要求会话仍是该版本。
    pub session_generation: u64,
    pub viewport_w: f32,
    pub viewport_h: f32,
    pub scroll_x: f32,
    pub scroll_y: f32,
    /// 合并后的 touched 前序半开区间（升序、不重叠）。
    pub touched_subtree_ranges: Vec<(u32, u32)>,
    /// 被 touched 的行数（= 各区间长度之和，= `touched_rows().count()`）。
    pub touched_row_count: u32,
    /// 前序顺序展开的 touched 行号（每行一次），经 `touched_rows()` 只读访问。
    touched_rows: Vec<u32>,
}

impl V2RelayoutPlan {
    /// 按前序位置顺序逐个产出被 touched 的行号（每个行号恰好一次）。
    pub fn touched_rows(&self) -> impl Iterator<Item = u32> + '_ {
        self.touched_rows.iter().copied()
    }

    /// 展开后的 touched 行号切片（前序顺序，无重复）。
    pub fn touched_rows_slice(&self) -> &[u32] {
        &self.touched_rows
    }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/// 持久 ABI v2 会话状态机（纯状态记账，不调用布局引擎）。
///
/// 生命周期示例：
/// 1. `V2Session::new()` 建空会话（`session_generation == 0`）；
/// 2. `set_full_tree(input)` 提交全量树与样式表（返回 1）；
/// 3. `relayout_begin(&[], w, h, sx, sy)` 取初始全树计划 → `mark_relayout_complete(&plan)`
///    推进全树 `row_output_gen` 并清空 `pending_touched`；
/// 4. 后续 `apply_delta(delta)` 原子提交增量并返回新版本号；
/// 5. `relayout_begin(dirty_rows, ...)` 合并本笔 pending touched 与额外 dirty 行；
/// 6. `mark_relayout_complete(&plan)` / `consume_touched(&plan)` 推进 touched 行输出代次。
#[derive(Clone, PartialEq)]
pub struct V2Session {
    /// 上次提交的 9 列 SoA 节点表。
    columns: V2OwnedTreeColumns,
    /// 上次提交的已校验树索引（CSR / 前序 / 子树区间 / external 反查）。
    tree: V2ValidatedTree,
    /// 每行节点代次（新行从 1 开始；仅变化行推进）。
    node_gen: Vec<u64>,
    /// 每行输出代次（仅 `mark_relayout_complete` 对 touched 行推进）。
    row_output_gen: Vec<u64>,
    /// 外部节点 id → 当前行号（跨行重排保持稳定映射，BTreeMap 保证确定性遍历）。
    external_to_row: BTreeMap<u32, u32>,
    /// 每个 style_id 已解码的编译样式。
    styles: Vec<CompiledStyle>,
    /// 每个 style_id 的 128 word 原始 typed 记录（扁平表，长度 = style_count * 128）。
    style_raw_words: Vec<u32>,
    /// 每个 style_id 的内容代次。
    style_gen: Vec<u64>,
    /// 当前文本运行表行数。
    text_run_count: u32,
    /// 尚未被 `mark_relayout_complete` 消费的 touched 前序区间（升序、不重叠）。
    pending_touched: Vec<(u32, u32)>,
    /// 会话提交版本号（每次成功提交 +1）。
    session_generation: u64,
}

impl Default for V2Session {
    fn default() -> Self {
        Self::new()
    }
}

impl V2Session {
    /// 新建空会话：0 节点、0 样式、0 文本运行、`session_generation == 0`。
    pub fn new() -> Self {
        let columns = V2OwnedTreeColumns::default();
        let tree = validate_and_build(
            &columns.as_columns(),
            V2TreeOptions::default_for_abi().with_allow_empty(true),
        )
        .expect("empty column table validates with allow_empty");
        Self {
            columns,
            tree,
            node_gen: Vec::new(),
            row_output_gen: Vec::new(),
            external_to_row: BTreeMap::new(),
            styles: Vec::new(),
            style_raw_words: Vec::new(),
            style_gen: Vec::new(),
            text_run_count: 0,
            pending_touched: Vec::new(),
            session_generation: 0,
        }
    }

    // ---- Read-only accessors ----

    pub fn session_generation(&self) -> u64 {
        self.session_generation
    }

    pub fn columns(&self) -> &V2OwnedTreeColumns {
        &self.columns
    }

    pub fn validated_tree(&self) -> &V2ValidatedTree {
        &self.tree
    }

    pub fn node_count(&self) -> usize {
        self.columns.parent_index.len()
    }

    pub fn style_count(&self) -> usize {
        self.styles.len()
    }

    pub fn text_run_count(&self) -> u32 {
        self.text_run_count
    }

    pub fn node_gen(&self) -> &[u64] {
        &self.node_gen
    }

    pub fn row_output_gen(&self) -> &[u64] {
        &self.row_output_gen
    }

    pub fn style_gen(&self) -> &[u64] {
        &self.style_gen
    }

    pub fn pending_touched(&self) -> &[(u32, u32)] {
        &self.pending_touched
    }

    pub fn external_to_row(&self) -> &BTreeMap<u32, u32> {
        &self.external_to_row
    }

    pub fn styles(&self) -> &[CompiledStyle] {
        &self.styles
    }

    /// 指定 style_id 的已解码编译样式。
    pub fn compiled_style(&self, style_id: u32) -> Option<&CompiledStyle> {
        self.styles.get(style_id as usize)
    }

    /// 指定 style_id 的 128 word 原始 typed 记录切片。
    pub fn style_raw_words(&self, style_id: u32) -> Option<&[u32]> {
        let id = style_id as usize;
        if id >= self.styles.len() {
            return None;
        }
        let start = id * TYPED_STYLE_STRIDE_WORDS;
        Some(&self.style_raw_words[start..start + TYPED_STYLE_STRIDE_WORDS])
    }

    /// 完整扁平 typed StyleTable word 缓冲（长度 = style_count * 128）。
    pub fn style_raw_words_flat(&self) -> &[u32] {
        &self.style_raw_words
    }

    /// 外部节点 id 当前的稳定行号映射。
    pub fn row_for_external_id(&self, external_node_id: u32) -> Option<u32> {
        self.external_to_row.get(&external_node_id).copied()
    }

    /// 行号当前的外部节点 id。
    pub fn external_id_for_row(&self, row: u32) -> Option<u32> {
        self.columns.external_node_id.get(row as usize).copied()
    }

    /// 便捷方法：委托给自由函数 [`subtree_descendants_rows`] 遍历当前已提交树。
    pub fn subtree_descendants_rows(&self, root_rows: &[u32]) -> Result<Vec<u32>, V2TreeError> {
        subtree_descendants_rows(&self.tree, root_rows)
    }

    /// 全状态确定性摘要（FNV-1a 64，逐位覆盖所有已提交字段与派生映射）。
    ///
    /// 仅作状态对拍/原子性验证辅助：任何失败事务后该值必须与调用前完全一致。
    pub fn serialize_state_hash(&self) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        fnv1a64_update(&mut hash, b"v2-session-state-v1");
        hash_u64(&mut hash, self.session_generation);
        hash_u32(&mut hash, self.text_run_count);
        hash_u64(&mut hash, self.columns.parent_index.len() as u64);
        for &value in &self.columns.parent_index {
            hash_i32(&mut hash, value);
        }
        for &value in &self.columns.style_id {
            hash_u32(&mut hash, value);
        }
        for &value in &self.columns.flags {
            hash_u32(&mut hash, value);
        }
        for &value in &self.columns.text_run_id {
            hash_u32(&mut hash, value);
        }
        for &value in &self.columns.intrinsic_w {
            hash_u32(&mut hash, value.to_bits());
        }
        for &value in &self.columns.intrinsic_h {
            hash_u32(&mut hash, value.to_bits());
        }
        for &value in &self.columns.col_span {
            hash_u16(&mut hash, value);
        }
        for &value in &self.columns.row_span {
            hash_u16(&mut hash, value);
        }
        for &value in &self.columns.external_node_id {
            hash_u32(&mut hash, value);
        }
        hash_u64(&mut hash, self.node_gen.len() as u64);
        for &value in &self.node_gen {
            hash_u64(&mut hash, value);
        }
        hash_u64(&mut hash, self.row_output_gen.len() as u64);
        for &value in &self.row_output_gen {
            hash_u64(&mut hash, value);
        }
        hash_u64(&mut hash, self.external_to_row.len() as u64);
        for (&external, &row) in &self.external_to_row {
            hash_u32(&mut hash, external);
            hash_u32(&mut hash, row);
        }
        hash_u64(&mut hash, self.styles.len() as u64);
        hash_u64(&mut hash, self.style_raw_words.len() as u64);
        for &value in &self.style_raw_words {
            hash_u32(&mut hash, value);
        }
        hash_u64(&mut hash, self.style_gen.len() as u64);
        for &value in &self.style_gen {
            hash_u64(&mut hash, value);
        }
        hash_u64(&mut hash, self.pending_touched.len() as u64);
        for &(start, end) in &self.pending_touched {
            hash_u32(&mut hash, start);
            hash_u32(&mut hash, end);
        }
        hash
    }

    // ---- Atomic commits ----

    /// 全量替换树与 typed StyleTable，原子提交；返回提交后的 `session_generation`。
    ///
    /// 校验顺序：style 表逐条解码（`style_from_typed_words`）→ 树校验
    /// （`validate_and_build`，含 `style_id < style_count`）→ `text_run_id` 范围校验。
    /// 任意一步失败返回 `Err` 且 `self` 保持调用前状态逐位不变。成功时与已提交状态做
    /// 行级 diff：未变化行保持 `node_gen` / 对应 `style_gen` 原值（幂等全量提交不推进代次），
    /// 变化行推进代次并按 `pending_touched` 规则合并 touched 区间。
    pub fn set_full_tree(&mut self, input: V2SessionInput) -> Result<u64, V2SessionError> {
        let V2SessionInput {
            columns,
            styles,
            text_run_count,
        } = input;
        let style_count = styles.len();
        let records = styles.iter().map(|words| words.as_slice());
        self.set_full_tree_records(columns, style_count, records, text_run_count)
    }

    /// 全量替换树与 typed StyleTable（借用列视图 + 扁平 128 word 步长 style 表）。
    ///
    /// FFI 零拷贝路径：逐条 style 记录直接从借用切片解码并写入会话自有 `style_raw_words`，
    /// 不构造 `Vec<Vec<u32>>` 中间副本。校验顺序、原子性与 [`Self::set_full_tree`] 逐位一致。
    pub fn set_full_tree_flat(
        &mut self,
        columns: &V2TreeColumns<'_>,
        flat_style_words: &[u32],
        text_run_count: u32,
    ) -> Result<u64, V2SessionError> {
        let style_count = flat_style_words.len() / TYPED_STYLE_STRIDE_WORDS;
        if flat_style_words.len() % TYPED_STYLE_STRIDE_WORDS != 0 {
            return Err(V2SessionError::StyleTableLengthMismatch {
                style_count,
                words: flat_style_words.len(),
            });
        }
        let columns = V2OwnedTreeColumns::from_view(columns);
        self.set_full_tree_records(
            columns,
            style_count,
            flat_style_words.chunks_exact(TYPED_STYLE_STRIDE_WORDS),
            text_run_count,
        )
    }

    fn set_full_tree_records<'r, I>(
        &mut self,
        columns: V2OwnedTreeColumns,
        style_count: usize,
        style_records: I,
        text_run_count: u32,
    ) -> Result<u64, V2SessionError>
    where
        I: Iterator<Item = &'r [u32]>,
    {
        if style_count > u32::MAX as usize {
            return Err(V2SessionError::TooManyStyles { count: style_count });
        }
        let total_words = style_count
            .checked_mul(TYPED_STYLE_STRIDE_WORDS)
            .ok_or(V2SessionError::TooManyStyles { count: style_count })?;

        let mut cand_styles: Vec<CompiledStyle> = Vec::with_capacity(style_count);
        let mut cand_words: Vec<u32> = Vec::with_capacity(total_words);
        let mut cand_gen: Vec<u64> = Vec::with_capacity(style_count);
        for (id, words) in style_records.enumerate() {
            if id >= style_count {
                return Err(V2SessionError::StyleTableLengthMismatch {
                    style_count,
                    words: (id + 1) * TYPED_STYLE_STRIDE_WORDS,
                });
            }
            let compiled = style_from_typed_words(words).map_err(|source| {
                V2SessionError::StyleDecode {
                    style_id: id as u32,
                    source,
                }
            })?;
            let record = &words[..TYPED_STYLE_STRIDE_WORDS];
            let gen = if id < self.style_gen.len() {
                let start = id * TYPED_STYLE_STRIDE_WORDS;
                if self.style_raw_words[start..start + TYPED_STYLE_STRIDE_WORDS] != *record {
                    self.style_gen[id].saturating_add(1)
                } else {
                    self.style_gen[id]
                }
            } else {
                1
            };
            cand_words.extend_from_slice(record);
            cand_styles.push(compiled);
            cand_gen.push(gen);
        }
        if cand_styles.len() != style_count {
            return Err(V2SessionError::StyleTableLengthMismatch {
                style_count,
                words: cand_styles.len() * TYPED_STYLE_STRIDE_WORDS,
            });
        }

        let tree = validate_candidate(&columns, style_count, text_run_count)?;
        let new_external_to_row = build_external_to_row(&columns);
        let forced = structural_dirty_mask(
            &self.columns,
            &self.external_to_row,
            &columns,
            &new_external_to_row,
        );
        let (node_gen, changed_rows) = compute_row_generations(
            &self.columns,
            &self.node_gen,
            &self.style_gen,
            &columns,
            &cand_gen,
            &forced,
        );
        let pending_touched = compute_pending_touched(
            &self.tree,
            &self.columns,
            &self.pending_touched,
            &changed_rows,
            &new_external_to_row,
            &tree,
        )?;

        let new_n = columns.parent_index.len();
        let mut row_output_gen = self.row_output_gen.clone();
        row_output_gen.resize(new_n, 0);

        // ---- Atomic commit: no fallible operations below this line ----
        self.columns = columns;
        self.tree = tree;
        self.node_gen = node_gen;
        self.row_output_gen = row_output_gen;
        self.external_to_row = new_external_to_row;
        self.styles = cand_styles;
        self.style_raw_words = cand_words;
        self.style_gen = cand_gen;
        self.text_run_count = text_run_count;
        self.pending_touched = pending_touched;
        self.session_generation += 1;
        Ok(self.session_generation)
    }

    /// 仅替换节点列（复用当前已解码的 StyleTable 与各 `style_gen`），原子提交并返回
    /// 新的 `session_generation`。
    ///
    /// 供持久伪盒展开视图在基础会话节点列/拓扑变化后原位更新展开行：不重复拷贝或解码
    /// 128-word 样式表，只校验新树并重算 `node_gen` / `pending_touched` / `external_to_row`。
    /// 校验与失败语义同 [`Self::set_full_tree`]：任一失败返回 `Err` 且 `self` 逐位不变。
    pub(crate) fn replace_columns_keep_styles(
        &mut self,
        columns: V2OwnedTreeColumns,
        text_run_count: u32,
    ) -> Result<u64, V2SessionError> {
        check_column_lengths(&columns)?;
        if columns.parent_index.len() > u32::MAX as usize {
            return Err(V2SessionError::Tree(V2TreeError::TooManyNodes {
                count: columns.parent_index.len(),
            }));
        }
        let tree = validate_candidate(&columns, self.styles.len(), text_run_count)?;
        let new_external_to_row = build_external_to_row(&columns);
        let forced = structural_dirty_mask(
            &self.columns,
            &self.external_to_row,
            &columns,
            &new_external_to_row,
        );
        let (node_gen, changed_rows) = compute_row_generations(
            &self.columns,
            &self.node_gen,
            &self.style_gen,
            &columns,
            &self.style_gen,
            &forced,
        );
        let pending_touched = compute_pending_touched(
            &self.tree,
            &self.columns,
            &self.pending_touched,
            &changed_rows,
            &new_external_to_row,
            &tree,
        )?;

        let new_n = columns.parent_index.len();
        let mut row_output_gen = self.row_output_gen.clone();
        row_output_gen.resize(new_n, 0);

        // ---- Atomic commit: no fallible operations below this line ----
        self.columns = columns;
        self.tree = tree;
        self.node_gen = node_gen;
        self.row_output_gen = row_output_gen;
        self.external_to_row = new_external_to_row;
        self.text_run_count = text_run_count;
        self.pending_touched = pending_touched;
        self.session_generation += 1;
        Ok(self.session_generation)
    }

    /// 仅 `node_patches` 的增量快路径（无结构/样式表/文本表变化）。
    ///
    /// 与通用路径逐位等价：只保存被触及行的撤销快照（touched-row undo），按顺序应用补丁后
    /// 只校验这些行的树级不变量（顺序同 `validate_and_build`：flags → 固有尺寸 → 跨度 →
    /// `style_id`，再按 `validate_candidate` 校验 `text_run_id` 界），再只对内容确实改变的
    /// 行推进 `node_gen` 并把其子树区间与旧 `pending_touched` 合并。任何失败按撤销快照逐位
    /// 恢复；不克隆/重建树、样式表、`external_to_row` 或 `row_output_gen`。含 `parent_index`
    /// 或 `external_node_id` 补丁、`replace_tree`、追加/删除、样式更新或 `text_run_count`
    /// 变化的增量不进入此路径（调用方回退通用全量校验路径）。
    fn apply_patch_only_delta(&mut self, patches: &[V2NodePatch]) -> Result<u64, V2SessionError> {
        struct RowSnapshot {
            row: usize,
            parent_index: i32,
            style_id: u32,
            flags: u32,
            text_run_id: u32,
            intrinsic_w: f32,
            intrinsic_h: f32,
            col_span: u16,
            row_span: u16,
            external_node_id: u32,
        }

        let node_count = self.columns.parent_index.len();
        let mut targets: Vec<usize> = Vec::with_capacity(patches.len());
        for patch in patches {
            let row = match patch.selector {
                V2RowSelector::Row(row) => {
                    if row as usize >= node_count {
                        return Err(V2SessionError::RowOutOfRange { row, node_count });
                    }
                    row as usize
                }
                V2RowSelector::External(external_node_id) => {
                    match self.external_to_row.get(&external_node_id).copied() {
                        Some(row) => row as usize,
                        None => {
                            return Err(V2SessionError::UnknownExternalNodeId {
                                external_node_id,
                            })
                        }
                    }
                }
            };
            targets.push(row);
        }

        let mut unique_targets = targets.clone();
        unique_targets.sort_unstable();
        unique_targets.dedup();
        let mut undo: Vec<RowSnapshot> = Vec::with_capacity(unique_targets.len());
        for &row in &unique_targets {
            undo.push(RowSnapshot {
                row,
                parent_index: self.columns.parent_index[row],
                style_id: self.columns.style_id[row],
                flags: self.columns.flags[row],
                text_run_id: self.columns.text_run_id[row],
                intrinsic_w: self.columns.intrinsic_w[row],
                intrinsic_h: self.columns.intrinsic_h[row],
                col_span: self.columns.col_span[row],
                row_span: self.columns.row_span[row],
                external_node_id: self.columns.external_node_id[row],
            });
        }
        let restore = |columns: &mut V2OwnedTreeColumns, undo: &[RowSnapshot]| {
            for snapshot in undo {
                let row = snapshot.row;
                columns.parent_index[row] = snapshot.parent_index;
                columns.style_id[row] = snapshot.style_id;
                columns.flags[row] = snapshot.flags;
                columns.text_run_id[row] = snapshot.text_run_id;
                columns.intrinsic_w[row] = snapshot.intrinsic_w;
                columns.intrinsic_h[row] = snapshot.intrinsic_h;
                columns.col_span[row] = snapshot.col_span;
                columns.row_span[row] = snapshot.row_span;
                columns.external_node_id[row] = snapshot.external_node_id;
            }
        };

        for (patch, &row) in patches.iter().zip(targets.iter()) {
            if let Some(value) = patch.style_id {
                self.columns.style_id[row] = value;
            }
            if let Some(value) = patch.flags {
                self.columns.flags[row] = value;
            }
            if let Some(value) = patch.text_run_id {
                self.columns.text_run_id[row] = value;
            }
            if let Some(value) = patch.intrinsic_w {
                self.columns.intrinsic_w[row] = value;
            }
            if let Some(value) = patch.intrinsic_h {
                self.columns.intrinsic_h[row] = value;
            }
            if let Some(value) = patch.col_span {
                self.columns.col_span[row] = value;
            }
            if let Some(value) = patch.row_span {
                self.columns.row_span[row] = value;
            }
        }

        let style_count = self.styles.len();
        for snapshot in &undo {
            let row = snapshot.row;
            let flags = self.columns.flags[row];
            let unknown = flags & !V2_KNOWN_FLAGS_MASK;
            if unknown != 0 {
                restore(&mut self.columns, &undo);
                return Err(V2SessionError::Tree(V2TreeError::UnknownFlags {
                    node: row,
                    bits: unknown,
                }));
            }
            let intrinsic_w = self.columns.intrinsic_w[row];
            let intrinsic_h = self.columns.intrinsic_h[row];
            if !intrinsic_w.is_finite() || !intrinsic_h.is_finite() {
                restore(&mut self.columns, &undo);
                return Err(V2SessionError::Tree(V2TreeError::NonFiniteIntrinsic {
                    node: row,
                }));
            }
            if intrinsic_w < 0.0 || intrinsic_h < 0.0 {
                restore(&mut self.columns, &undo);
                return Err(V2SessionError::Tree(V2TreeError::NegativeIntrinsic {
                    node: row,
                }));
            }
            let col_span = self.columns.col_span[row];
            let row_span = self.columns.row_span[row];
            if col_span == 0 || row_span == 0 {
                restore(&mut self.columns, &undo);
                return Err(V2SessionError::Tree(V2TreeError::InvalidSpan {
                    node: row,
                    col_span,
                    row_span,
                }));
            }
            let style_id = self.columns.style_id[row];
            if u64::from(style_id) >= style_count as u64 {
                restore(&mut self.columns, &undo);
                return Err(V2SessionError::Tree(V2TreeError::StyleIdOutOfRange {
                    node: row,
                    style_id,
                    style_count,
                }));
            }
        }
        let text_run_count = self.text_run_count;
        for snapshot in &undo {
            let row = snapshot.row;
            let text_run_id = self.columns.text_run_id[row];
            if text_run_id != NONE_TEXT_RUN && text_run_id >= text_run_count {
                restore(&mut self.columns, &undo);
                return Err(V2SessionError::TextRunIdOutOfRange {
                    node: row,
                    text_run_id,
                    text_run_count,
                });
            }
        }

        let mut changed_rows: Vec<u32> = Vec::new();
        for snapshot in &undo {
            let row = snapshot.row;
            let changed = snapshot.parent_index != self.columns.parent_index[row]
                || snapshot.style_id != self.columns.style_id[row]
                || snapshot.flags != self.columns.flags[row]
                || snapshot.text_run_id != self.columns.text_run_id[row]
                || snapshot.intrinsic_w.to_bits() != self.columns.intrinsic_w[row].to_bits()
                || snapshot.intrinsic_h.to_bits() != self.columns.intrinsic_h[row].to_bits()
                || snapshot.col_span != self.columns.col_span[row]
                || snapshot.row_span != self.columns.row_span[row]
                || snapshot.external_node_id != self.columns.external_node_id[row];
            if changed {
                changed_rows.push(row as u32);
            }
        }
        if changed_rows.is_empty() {
            self.session_generation += 1;
            return Ok(self.session_generation);
        }
        let merged_pending = {
            let mut dirty_roots: Vec<u32> = Vec::with_capacity(changed_rows.len());
            dirty_roots.extend_from_slice(&changed_rows);
            for &(start, end) in &self.pending_touched {
                for position in start as usize..end as usize {
                    dirty_roots.push(self.tree.preorder_row(position));
                }
            }
            match merge_touched_ranges(&dirty_roots, &self.tree) {
                Ok(merged) => merged,
                Err(error) => {
                    restore(&mut self.columns, &undo);
                    return Err(error.into());
                }
            }
        };

        // ---- Commit: no fallible operations below this line ----
        for &row in &changed_rows {
            let index = row as usize;
            self.node_gen[index] = self.node_gen[index].saturating_add(1);
        }
        self.pending_touched = merged_pending;
        self.session_generation += 1;
        Ok(self.session_generation)
    }

    /// 应用节点/样式/文本增量，原子提交；返回提交后的 `session_generation`。
    ///
    /// 仅 `node_patches`（无结构/样式表/文本表变化）的增量走 [`Self::apply_patch_only_delta`]
    /// 快路径（touched-row undo 快照，不克隆列/样式表、不重建树索引）；其余增量在局部副本上
    /// 完成全部构建与校验（详见 [`V2SessionDelta`] 文档的顺序）。任何失败返回 `Err` 且 `self`
    /// 逐位不变；全部通过后一次提交并重算变化行、`node_gen`、`pending_touched`。
    pub fn apply_delta(&mut self, delta: V2SessionDelta) -> Result<u64, V2SessionError> {
        let V2SessionDelta {
            replace_tree,
            node_patches,
            append_rows,
            remove_rows,
            style_updates,
            text_run_count,
        } = delta;
        let style_pairs: Vec<(u32, &[u32])> = style_updates
            .iter()
            .map(|(style_id, words)| (*style_id, words.as_slice()))
            .collect();
        self.apply_delta_core(
            replace_tree.map(ColumnsReplacement::Owned),
            &node_patches,
            &append_rows,
            &remove_rows,
            StyleUpdatesSource::Pairs(&style_pairs),
            text_run_count,
        )
    }

    /// 借用版增量提交（FFI 零拷贝路径）；语义与校验顺序与 [`Self::apply_delta`] 逐位一致。
    pub fn apply_delta_view(&mut self, delta: V2SessionDeltaView<'_>) -> Result<u64, V2SessionError> {
        let expected_words = delta
            .style_update_ids
            .len()
            .checked_mul(TYPED_STYLE_STRIDE_WORDS);
        if expected_words != Some(delta.style_update_words.len()) {
            return Err(V2SessionError::StyleTableLengthMismatch {
                style_count: delta.style_update_ids.len(),
                words: delta.style_update_words.len(),
            });
        }
        self.apply_delta_core(
            delta.replace_tree.map(ColumnsReplacement::Borrowed),
            delta.node_patches,
            delta.append_rows,
            delta.remove_rows,
            StyleUpdatesSource::Flat {
                ids: delta.style_update_ids,
                words: delta.style_update_words,
            },
            delta.text_run_count,
        )
    }

    fn apply_delta_core(
        &mut self,
        replace_tree: Option<ColumnsReplacement<'_>>,
        node_patches: &[V2NodePatch],
        append_rows: &[V2NewRow],
        remove_rows: &[V2RowSelector],
        style_updates: StyleUpdatesSource<'_>,
        text_run_count: Option<u32>,
    ) -> Result<u64, V2SessionError> {
        // 快路径准入：仅非结构、非样式表、非文本表行数变化的节点列补丁（空会话回退通用路径
        // 以保留 EmptyTree 等全量校验语义）。
        let patch_only = self.node_count() > 0
            && replace_tree.is_none()
            && append_rows.is_empty()
            && remove_rows.is_empty()
            && style_updates.is_empty()
            && text_run_count.map_or(true, |count| count == self.text_run_count)
            && node_patches
                .iter()
                .all(|patch| patch.parent_index.is_none() && patch.external_node_id.is_none());
        if patch_only {
            return self.apply_patch_only_delta(node_patches);
        }

        // ---- Candidate tree columns (local until commit) ----
        let mut cand_cols = match replace_tree {
            Some(ColumnsReplacement::Owned(cols)) => cols,
            Some(ColumnsReplacement::Borrowed(view)) => V2OwnedTreeColumns::from_view(&view),
            None => self.columns.clone(),
        };
        check_column_lengths(&cand_cols)?;
        if cand_cols.parent_index.len() > u32::MAX as usize {
            return Err(V2SessionError::Tree(V2TreeError::TooManyNodes {
                count: cand_cols.parent_index.len(),
            }));
        }
        for patch in node_patches {
            let row = resolve_selector(&cand_cols, patch.selector)? as usize;
            if let Some(value) = patch.parent_index {
                cand_cols.parent_index[row] = value;
            }
            if let Some(value) = patch.style_id {
                cand_cols.style_id[row] = value;
            }
            if let Some(value) = patch.flags {
                cand_cols.flags[row] = value;
            }
            if let Some(value) = patch.text_run_id {
                cand_cols.text_run_id[row] = value;
            }
            if let Some(value) = patch.intrinsic_w {
                cand_cols.intrinsic_w[row] = value;
            }
            if let Some(value) = patch.intrinsic_h {
                cand_cols.intrinsic_h[row] = value;
            }
            if let Some(value) = patch.col_span {
                cand_cols.col_span[row] = value;
            }
            if let Some(value) = patch.row_span {
                cand_cols.row_span[row] = value;
            }
            if let Some(value) = patch.external_node_id {
                cand_cols.external_node_id[row] = value;
            }
        }
        for new_row in append_rows {
            cand_cols.parent_index.push(new_row.parent_index);
            cand_cols.style_id.push(new_row.style_id);
            cand_cols.flags.push(new_row.flags);
            cand_cols.text_run_id.push(new_row.text_run_id);
            cand_cols.intrinsic_w.push(new_row.intrinsic_w);
            cand_cols.intrinsic_h.push(new_row.intrinsic_h);
            cand_cols.col_span.push(new_row.col_span);
            cand_cols.row_span.push(new_row.row_span);
            cand_cols.external_node_id.push(new_row.external_node_id);
        }
        apply_removals(&mut cand_cols, remove_rows)?;

        // ---- Candidate style table (local until commit) ----
        // 无样式更新的增量不克隆已解码样式表（O(styles) CompiledStyle + 128-word 记录）。
        let has_style_updates = !style_updates.is_empty();
        let mut cand_styles = if has_style_updates {
            self.styles.clone()
        } else {
            Vec::new()
        };
        let mut cand_words = if has_style_updates {
            self.style_raw_words.clone()
        } else {
            Vec::new()
        };
        let mut cand_gen = if has_style_updates {
            self.style_gen.clone()
        } else {
            Vec::new()
        };
        let old_style_len = self.styles.len();
        for index in 0..style_updates.len() {
            let (style_id, words) = style_updates.get(index);
            let id = style_id as usize;
            if id > cand_gen.len() {
                return Err(V2SessionError::StyleUpdateOutOfRange {
                    style_id,
                    style_count: cand_gen.len(),
                });
            }
            let compiled = style_from_typed_words(words).map_err(|source| {
                V2SessionError::StyleDecode {
                    style_id,
                    source,
                }
            })?;
            let record = &words[..TYPED_STYLE_STRIDE_WORDS];
            if id == cand_gen.len() {
                if cand_gen.len() >= u32::MAX as usize {
                    return Err(V2SessionError::TooManyStyles {
                        count: cand_gen.len().saturating_add(1),
                    });
                }
                cand_words.extend_from_slice(record);
                cand_styles.push(compiled);
                cand_gen.push(1);
            } else {
                let start = id * TYPED_STYLE_STRIDE_WORDS;
                if cand_words[start..start + TYPED_STYLE_STRIDE_WORDS] != *record {
                    cand_words[start..start + TYPED_STYLE_STRIDE_WORDS].copy_from_slice(record);
                    cand_styles[id] = compiled;
                }
            }
        }
        if has_style_updates {
            // Coalesce per-style generations within one atomic delta: multiple upserts of the
            // same style compare final committed words only (+1 max), matching set_full_tree.
            let mut touched: Vec<usize> = (0..style_updates.len())
                .map(|index| style_updates.get(index).0 as usize)
                .collect();
            touched.sort_unstable();
            touched.dedup();
            for id in touched {
                if id < old_style_len {
                    let start = id * TYPED_STYLE_STRIDE_WORDS;
                    let old_words = &self.style_raw_words[start..start + TYPED_STYLE_STRIDE_WORDS];
                    let new_words = &cand_words[start..start + TYPED_STYLE_STRIDE_WORDS];
                    cand_gen[id] = if old_words != new_words {
                        self.style_gen[id].saturating_add(1)
                    } else {
                        self.style_gen[id]
                    };
                } else {
                    cand_gen[id] = 1;
                }
            }
        }

        let text_run_count = text_run_count.unwrap_or(self.text_run_count);
        let style_count = if has_style_updates {
            cand_styles.len()
        } else {
            self.styles.len()
        };
        let tree = validate_candidate(&cand_cols, style_count, text_run_count)?;
        let new_external_to_row = build_external_to_row(&cand_cols);
        let forced = structural_dirty_mask(
            &self.columns,
            &self.external_to_row,
            &cand_cols,
            &new_external_to_row,
        );
        let (node_gen, changed_rows) = compute_row_generations(
            &self.columns,
            &self.node_gen,
            &self.style_gen,
            &cand_cols,
            if has_style_updates {
                &cand_gen
            } else {
                &self.style_gen
            },
            &forced,
        );
        let pending_touched = compute_pending_touched(
            &self.tree,
            &self.columns,
            &self.pending_touched,
            &changed_rows,
            &new_external_to_row,
            &tree,
        )?;

        let new_n = cand_cols.parent_index.len();
        let mut row_output_gen = self.row_output_gen.clone();
        row_output_gen.resize(new_n, 0);

        // ---- Atomic commit: no fallible operations below this line ----
        self.columns = cand_cols;
        self.tree = tree;
        self.node_gen = node_gen;
        self.row_output_gen = row_output_gen;
        self.external_to_row = new_external_to_row;
        if has_style_updates {
            self.styles = cand_styles;
            self.style_raw_words = cand_words;
            self.style_gen = cand_gen;
        }
        self.text_run_count = text_run_count;
        self.pending_touched = pending_touched;
        self.session_generation += 1;
        Ok(self.session_generation)
    }

    // ---- Relayout bookkeeping ----

    /// 生成重排/输出上传计划（只读，不修改会话状态）。
    ///
    /// 校验顺序：viewport 宽高有限且 `> 0` → scroll 有限 → `dirty_rows` 全部
    /// `< node_count`（否则 [`V2TreeError::DirtyRowOutOfRange`]）。计划包含
    /// `dirty_rows` 子树区间 ∪ `pending_touched` 合并后的 `touched_subtree_ranges`，
    /// 并把对应前序行号展开为去重后的 `touched_rows()`。真正的 `row_output_gen` 推进与
    /// `pending_touched` 清空只发生在 [`Self::mark_relayout_complete`] /
    /// [`Self::consume_touched`] 成功之后。
    pub fn relayout_begin(
        &self,
        dirty_rows: &[u32],
        viewport_w: f32,
        viewport_h: f32,
        scroll_x: f32,
        scroll_y: f32,
    ) -> Result<V2RelayoutPlan, V2SessionError> {
        if !viewport_w.is_finite() || !viewport_h.is_finite() || viewport_w <= 0.0 || viewport_h <= 0.0
        {
            return Err(V2SessionError::InvalidViewport {
                width: viewport_w,
                height: viewport_h,
            });
        }
        if !scroll_x.is_finite() || !scroll_y.is_finite() {
            return Err(V2SessionError::InvalidScroll {
                x: scroll_x,
                y: scroll_y,
            });
        }
        let dirty_ranges = merge_touched_ranges(dirty_rows, &self.tree)?;
        let touched_subtree_ranges = merge_interval_lists(&self.pending_touched, &dirty_ranges);
        let mut touched_rows: Vec<u32> = Vec::with_capacity(self.tree.node_count());
        for &(start, end) in &touched_subtree_ranges {
            for position in start as usize..end as usize {
                touched_rows.push(self.tree.preorder_row(position));
            }
        }
        let touched_row_count = touched_rows.len() as u32;
        Ok(V2RelayoutPlan {
            session_generation: self.session_generation,
            viewport_w,
            viewport_h,
            scroll_x,
            scroll_y,
            touched_subtree_ranges,
            touched_row_count,
            touched_rows,
        })
    }

    /// 校验计划来自当前会话版本且区间合法后，把所有 touched 行的 `row_output_gen` 各 `+1`，
    /// 并清空 `pending_touched`；返回被推进的行数（= 计划 touched 行数）。
    ///
    /// 任一校验失败（版本过期或区间非法）返回 `Err` 且不修改任何状态。
    pub fn mark_relayout_complete(
        &mut self,
        plan: &V2RelayoutPlan,
    ) -> Result<u32, V2SessionError> {
        if plan.session_generation != self.session_generation {
            return Err(V2SessionError::StaleRelayoutPlan {
                plan_generation: plan.session_generation,
                session_generation: self.session_generation,
            });
        }
        let node_count = self.tree.node_count();
        let mut prev_end = 0u32;
        for &(start, end) in &plan.touched_subtree_ranges {
            if start >= end || end as usize > node_count || start < prev_end {
                return Err(V2SessionError::InvalidRelayoutRange {
                    start,
                    end,
                    node_count,
                });
            }
            prev_end = end;
        }
        // All validation passed: mutate row_output_gen and clear pending_touched.
        let mut bumped = 0u32;
        for &(start, end) in &plan.touched_subtree_ranges {
            for position in start as usize..end as usize {
                let row = self.tree.preorder_row(position) as usize;
                self.row_output_gen[row] = self.row_output_gen[row].saturating_add(1);
                bumped += 1;
            }
        }
        self.pending_touched.clear();
        Ok(bumped)
    }

    /// [`Self::mark_relayout_complete`] 的别名：消费 plan 的 touched 范围并清空 pending。
    pub fn consume_touched(&mut self, plan: &V2RelayoutPlan) -> Result<u32, V2SessionError> {
        self.mark_relayout_complete(plan)
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// 遍历 `root_rows` 各自子树（含自身）的全部后代行号，迭代式 DFS（显式栈 + visited），
/// 任意深链/环外合法树都不会栈溢出；重叠根（后代根被祖先根包含）只产出一次。
///
/// 顺序：根按输入顺序 DFS，每节点子行按 CSR 升序（与 `V2ValidatedTree` 前序一致）；
/// 输入顺序保持稳定结果。任一 `root_rows` 越界返回 [`V2TreeError::DirtyRowOutOfRange`]
/// （fail-fast，不返回部分结果）。
pub fn subtree_descendants_rows(
    tree: &V2ValidatedTree,
    root_rows: &[u32],
) -> Result<Vec<u32>, V2TreeError> {
    let node_count = tree.node_count();
    for &row in root_rows {
        if row as usize >= node_count {
            return Err(V2TreeError::DirtyRowOutOfRange { row, node_count });
        }
    }
    if root_rows.is_empty() {
        return Ok(Vec::new());
    }
    let mut visited = vec![false; node_count];
    let mut out: Vec<u32> = Vec::with_capacity(root_rows.len());
    let mut stack: Vec<u32> = Vec::with_capacity(root_rows.len().min(64));
    for &root in root_rows.iter().rev() {
        stack.push(root);
    }
    while let Some(row) = stack.pop() {
        let index = row as usize;
        if visited[index] {
            continue;
        }
        visited[index] = true;
        out.push(row);
        for &child in tree.children_of(row).iter().rev() {
            stack.push(child);
        }
    }
    Ok(out)
}

fn validate_candidate(
    columns: &V2OwnedTreeColumns,
    style_count: usize,
    text_run_count: u32,
) -> Result<V2ValidatedTree, V2SessionError> {
    let options = V2TreeOptions::default_for_abi().with_style_count(style_count);
    let tree = validate_and_build(&columns.as_columns(), options)?;
    let node_count = tree.node_count();
    for row in 0..node_count {
        let text_run_id = columns.text_run_id[row];
        if text_run_id != NONE_TEXT_RUN && text_run_id >= text_run_count {
            return Err(V2SessionError::TextRunIdOutOfRange {
                node: row,
                text_run_id,
                text_run_count,
            });
        }
    }
    Ok(tree)
}

fn check_column_lengths(columns: &V2OwnedTreeColumns) -> Result<(), V2SessionError> {
    let n = columns.parent_index.len();
    let checks: [(&'static str, usize); 8] = [
        ("style_id", columns.style_id.len()),
        ("flags", columns.flags.len()),
        ("text_run_id", columns.text_run_id.len()),
        ("intrinsic_w", columns.intrinsic_w.len()),
        ("intrinsic_h", columns.intrinsic_h.len()),
        ("col_span", columns.col_span.len()),
        ("row_span", columns.row_span.len()),
        ("external_node_id", columns.external_node_id.len()),
    ];
    for (column, actual) in checks {
        if actual != n {
            return Err(V2SessionError::Tree(V2TreeError::LengthMismatch {
                column,
                expected: n,
                actual,
            }));
        }
    }
    Ok(())
}

fn build_external_to_row(columns: &V2OwnedTreeColumns) -> BTreeMap<u32, u32> {
    let mut map = BTreeMap::new();
    for (row, &external) in columns.external_node_id.iter().enumerate() {
        map.insert(external, row as u32);
    }
    map
}

fn resolve_selector(
    columns: &V2OwnedTreeColumns,
    selector: V2RowSelector,
) -> Result<u32, V2SessionError> {
    let node_count = columns.parent_index.len();
    match selector {
        V2RowSelector::Row(row) => {
            if row as usize >= node_count {
                Err(V2SessionError::RowOutOfRange { row, node_count })
            } else {
                Ok(row)
            }
        }
        V2RowSelector::External(external_node_id) => {
            let mut found: Option<u32> = None;
            for row in 0..node_count {
                if columns.external_node_id[row] == external_node_id {
                    if found.is_some() {
                        return Err(V2SessionError::AmbiguousExternalNodeId { external_node_id });
                    }
                    found = Some(row as u32);
                }
            }
            found.ok_or(V2SessionError::UnknownExternalNodeId { external_node_id })
        }
    }
}

fn apply_removals(
    columns: &mut V2OwnedTreeColumns,
    selectors: &[V2RowSelector],
) -> Result<(), V2SessionError> {
    if selectors.is_empty() {
        return Ok(());
    }
    let n = columns.parent_index.len();
    let mut ext_unique: BTreeMap<u32, Option<u32>> = BTreeMap::new();
    for row in 0..n {
        ext_unique
            .entry(columns.external_node_id[row])
            .and_modify(|slot| *slot = None)
            .or_insert(Some(row as u32));
    }
    let mut remove_mask = vec![false; n];
    for &selector in selectors {
        let row = match selector {
            V2RowSelector::Row(row) => {
                if row as usize >= n {
                    return Err(V2SessionError::RowOutOfRange {
                        row,
                        node_count: n,
                    });
                }
                row
            }
            V2RowSelector::External(external_node_id) => {
                match ext_unique.get(&external_node_id).copied().flatten() {
                    Some(row) => row,
                    None => {
                        return if ext_unique.contains_key(&external_node_id) {
                            Err(V2SessionError::AmbiguousExternalNodeId { external_node_id })
                        } else {
                            Err(V2SessionError::UnknownExternalNodeId { external_node_id })
                        };
                    }
                }
            }
        };
        remove_mask[row as usize] = true;
    }
    for row in 0..n {
        if remove_mask[row] {
            continue;
        }
        let parent = columns.parent_index[row];
        if parent >= 0 {
            let parent_idx = parent as usize;
            if parent_idx < n && remove_mask[parent_idx] {
                return Err(V2SessionError::RemoveRowHasChildren {
                    row: parent as u32,
                    child: row as u32,
                });
            }
        }
    }
    let mut remap: Vec<u32> = vec![u32::MAX; n];
    let mut kept = 0u32;
    for row in 0..n {
        if !remove_mask[row] {
            remap[row] = kept;
            kept += 1;
        }
    }
    let kept_usize = kept as usize;
    let mut write = 0usize;
    for read in 0..n {
        if remove_mask[read] {
            continue;
        }
        if write != read {
            let parent = columns.parent_index[read];
            columns.parent_index[write] = parent;
            columns.style_id[write] = columns.style_id[read];
            columns.flags[write] = columns.flags[read];
            columns.text_run_id[write] = columns.text_run_id[read];
            columns.intrinsic_w[write] = columns.intrinsic_w[read];
            columns.intrinsic_h[write] = columns.intrinsic_h[read];
            columns.col_span[write] = columns.col_span[read];
            columns.row_span[write] = columns.row_span[read];
            columns.external_node_id[write] = columns.external_node_id[read];
        }
        write += 1;
    }
    columns.parent_index.truncate(kept_usize);
    columns.style_id.truncate(kept_usize);
    columns.flags.truncate(kept_usize);
    columns.text_run_id.truncate(kept_usize);
    columns.intrinsic_w.truncate(kept_usize);
    columns.intrinsic_h.truncate(kept_usize);
    columns.col_span.truncate(kept_usize);
    columns.row_span.truncate(kept_usize);
    columns.external_node_id.truncate(kept_usize);
    for row in 0..kept_usize {
        let parent = columns.parent_index[row];
        if parent >= 0 {
            let parent_idx = parent as usize;
            if parent_idx < n {
                columns.parent_index[row] = remap[parent_idx] as i32;
            }
        }
    }
    Ok(())
}

fn parent_external_id(columns: &V2OwnedTreeColumns, row: usize) -> Option<u32> {
    let parent = columns.parent_index[row];
    if parent >= 0 && (parent as usize) < columns.parent_index.len() {
        Some(columns.external_node_id[parent as usize])
    } else {
        None
    }
}

/// 计算「父子挂接结构变化」强制脏行：子行新增/删除/换父时，其旧/新父行的直接子集合改变，
/// 父行自身列可能未变，但仍需推进 `node_gen` 并进入 touched 子树。纯列值/样式更新不会
/// 触发任何父行，避免把无关兄弟子树拖入 touched 范围。
fn structural_dirty_mask(
    old_cols: &V2OwnedTreeColumns,
    old_external_to_row: &BTreeMap<u32, u32>,
    new_cols: &V2OwnedTreeColumns,
    new_external_to_row: &BTreeMap<u32, u32>,
) -> Vec<bool> {
    let n_old = old_cols.parent_index.len();
    let n_new = new_cols.parent_index.len();
    let mut mask = vec![false; n_new];
    for old_row in 0..n_old {
        let external = old_cols.external_node_id[old_row];
        let old_parent_external = parent_external_id(old_cols, old_row);
        match new_external_to_row.get(&external) {
            Some(&new_row) => {
                let new_parent_external = parent_external_id(new_cols, new_row as usize);
                if old_parent_external != new_parent_external {
                    mask[new_row as usize] = true;
                    if let Some(parent_ext) = old_parent_external {
                        if let Some(&parent_row) = new_external_to_row.get(&parent_ext) {
                            mask[parent_row as usize] = true;
                        }
                    }
                    if let Some(parent_ext) = new_parent_external {
                        if let Some(&parent_row) = new_external_to_row.get(&parent_ext) {
                            mask[parent_row as usize] = true;
                        }
                    }
                }
            }
            None => {
                if let Some(parent_ext) = old_parent_external {
                    if let Some(&parent_row) = new_external_to_row.get(&parent_ext) {
                        mask[parent_row as usize] = true;
                    }
                }
            }
        }
    }
    for new_row in 0..n_new {
        let external = new_cols.external_node_id[new_row];
        if !old_external_to_row.contains_key(&external) {
            if let Some(parent_ext) = parent_external_id(new_cols, new_row) {
                if let Some(&parent_row) = new_external_to_row.get(&parent_ext) {
                    mask[parent_row as usize] = true;
                }
            }
        }
    }
    mask
}

/// 对比已提交行表与候选行表，计算新 `node_gen` 与变化行（升序）。
///
/// 行 `i` 变化判定（`i >= old_n` 恒为变化的新行）：
/// - 9 列任一不同（f32 按 `to_bits` 比较，`-0.0` 与 `+0.0` 视为不同）；
/// - `forced[i]`（父子挂接结构变化）；
/// - 候选行引用的 `style_id` 在旧表中存在且 `style_gen` 已推进（样式内容变化）。
///
/// 新行 `node_gen = 1`；已存在行变化 `node_gen = old_node_gen + 1`；未变化行保持原值。
fn compute_row_generations(
    old_cols: &V2OwnedTreeColumns,
    old_node_gen: &[u64],
    old_style_gen: &[u64],
    new_cols: &V2OwnedTreeColumns,
    new_style_gen: &[u64],
    forced: &[bool],
) -> (Vec<u64>, Vec<u32>) {
    let old_n = old_cols.parent_index.len();
    let new_n = new_cols.parent_index.len();
    let mut node_gen: Vec<u64> = Vec::with_capacity(new_n);
    let mut changed_rows: Vec<u32> = Vec::new();
    for row in 0..new_n {
        let changed = if row >= old_n {
            true
        } else {
            let columns_differ = old_cols.parent_index[row] != new_cols.parent_index[row]
                || old_cols.style_id[row] != new_cols.style_id[row]
                || old_cols.flags[row] != new_cols.flags[row]
                || old_cols.text_run_id[row] != new_cols.text_run_id[row]
                || old_cols.intrinsic_w[row].to_bits() != new_cols.intrinsic_w[row].to_bits()
                || old_cols.intrinsic_h[row].to_bits() != new_cols.intrinsic_h[row].to_bits()
                || old_cols.col_span[row] != new_cols.col_span[row]
                || old_cols.row_span[row] != new_cols.row_span[row]
                || old_cols.external_node_id[row] != new_cols.external_node_id[row];
            if columns_differ || forced.get(row).copied().unwrap_or(false) {
                true
            } else {
                let style_id = new_cols.style_id[row] as usize;
                match (
                    old_style_gen.get(style_id).copied(),
                    new_style_gen.get(style_id).copied(),
                ) {
                    (Some(old_g), Some(new_g)) => old_g != new_g,
                    _ => false,
                }
            }
        };
        if changed {
            let previous = if row < old_n { old_node_gen[row] } else { 0 };
            node_gen.push(previous.saturating_add(1));
            changed_rows.push(row as u32);
        } else {
            node_gen.push(old_node_gen[row]);
        }
    }
    (node_gen, changed_rows)
}

/// 把本笔变化行与旧 `pending_touched` 覆盖的旧行（经 external_node_id 映射到新行表）
/// 合并成新树前序上的 `pending_touched` 区间。
fn compute_pending_touched(
    old_tree: &V2ValidatedTree,
    old_cols: &V2OwnedTreeColumns,
    old_pending: &[(u32, u32)],
    changed_rows: &[u32],
    new_external_to_row: &BTreeMap<u32, u32>,
    new_tree: &V2ValidatedTree,
) -> Result<Vec<(u32, u32)>, V2SessionError> {
    let mut dirty_roots: Vec<u32> = Vec::with_capacity(changed_rows.len());
    dirty_roots.extend_from_slice(changed_rows);
    for &(start, end) in old_pending {
        for position in start as usize..end as usize {
            let old_row = old_tree.preorder_row(position) as usize;
            let external = old_cols.external_node_id[old_row];
            if let Some(&new_row) = new_external_to_row.get(&external) {
                dirty_roots.push(new_row);
            }
        }
    }
    let merged = merge_touched_ranges(&dirty_roots, new_tree)?;
    Ok(merged)
}

fn merge_interval_lists(a: &[(u32, u32)], b: &[(u32, u32)]) -> Vec<(u32, u32)> {
    if a.is_empty() {
        return b.to_vec();
    }
    if b.is_empty() {
        return a.to_vec();
    }
    let mut all: Vec<(u32, u32)> = Vec::with_capacity(a.len() + b.len());
    all.extend_from_slice(a);
    all.extend_from_slice(b);
    all.sort_unstable();
    let mut merged: Vec<(u32, u32)> = Vec::with_capacity(all.len());
    for (start, end) in all {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                if end > last.1 {
                    last.1 = end;
                }
                continue;
            }
        }
        merged.push((start, end));
    }
    merged
}

// ---------------------------------------------------------------------------
// Deterministic state hash helpers (FNV-1a 64)
// ---------------------------------------------------------------------------

fn fnv1a64_update(hash: &mut u64, bytes: &[u8]) {
    for &byte in bytes {
        *hash ^= u64::from(byte);
        *hash = hash.wrapping_mul(0x100_0000_01b3);
    }
}

fn hash_u16(hash: &mut u64, value: u16) {
    fnv1a64_update(hash, &value.to_le_bytes());
}

fn hash_u32(hash: &mut u64, value: u32) {
    fnv1a64_update(hash, &value.to_le_bytes());
}

fn hash_i32(hash: &mut u64, value: i32) {
    fnv1a64_update(hash, &value.to_le_bytes());
}

fn hash_u64(hash: &mut u64, value: u64) {
    fnv1a64_update(hash, &value.to_le_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::Field;
    use crate::style::{
        TYPED_STYLE_DISPLAY_KEYWORDS, TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE,
        TYPED_STYLE_REV1_WORD_FONT_CHAIN_ID, TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW,
        TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS, TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT,
        TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE, TYPED_STYLE_SCHEMA_REV_V1,
        TYPED_STYLE_UNIT_PX, TYPED_STYLE_WORD_DISPLAY, TYPED_STYLE_WORD_FLEX_GROW_KIND,
        TYPED_STYLE_WORD_POSITION, TYPED_STYLE_WORD_RESERVED_0, TYPED_STYLE_WORD_SCHEMA_REV,
        TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_WORD_WIDTH_VALUE,
    };
    use crate::v2_tree::{V2NodeFlags, V2_KNOWN_FLAGS_MASK};

    fn zero_words() -> Vec<u32> {
        vec![0u32; TYPED_STYLE_STRIDE_WORDS]
    }

    fn enum_code(table: &[&str], keyword: &str) -> u32 {
        table
            .iter()
            .position(|item| *item == keyword)
            .expect("keyword present in enum table") as u32
    }

    fn style_words(width_px: f32) -> Vec<u32> {
        let mut words = zero_words();
        words[TYPED_STYLE_WORD_DISPLAY] = enum_code(&TYPED_STYLE_DISPLAY_KEYWORDS, "block");
        words[TYPED_STYLE_WORD_WIDTH_UNIT] = TYPED_STYLE_UNIT_PX;
        words[TYPED_STYLE_WORD_WIDTH_VALUE] = width_px.to_bits();
        words
    }

    /// 样例树（4 行）：
    /// - row 0: root, ext 100, style 0
    /// - row 1: A, parent 0, ext 101, style 1
    /// - row 3: A 的子节点, parent 1, ext 103, style 1, HAS_TEXT + text_run_id 2, 固有 10x20
    /// - row 2: B（无关兄弟子树）, parent 0, ext 102, style 2, col_span 2
    /// 前序为 `[0, 1, 3, 2]`。
    fn sample_columns() -> V2OwnedTreeColumns {
        let mut cols = V2OwnedTreeColumns::initialized(4);
        cols.parent_index = vec![-1, 0, 0, 1];
        cols.style_id = vec![0, 1, 2, 1];
        cols.flags = vec![0, 0, 0, V2NodeFlags::HAS_TEXT];
        cols.text_run_id = vec![NONE_TEXT_RUN, NONE_TEXT_RUN, NONE_TEXT_RUN, 2];
        cols.intrinsic_w = vec![0.0, 0.0, 0.0, 10.0];
        cols.intrinsic_h = vec![0.0, 0.0, 0.0, 20.0];
        cols.col_span = vec![1, 1, 2, 1];
        cols.row_span = vec![1, 1, 1, 1];
        cols.external_node_id = vec![100, 101, 102, 103];
        cols
    }

    fn sample_input() -> V2SessionInput {
        V2SessionInput {
            columns: sample_columns(),
            styles: vec![style_words(100.0), style_words(50.0), style_words(10.0)],
            text_run_count: 4,
        }
    }

    /// 做完初始全量提交并完成一次 relayout（清空 pending_touched，row_output_gen 全 1）。
    fn baseline_session() -> V2Session {
        let mut session = V2Session::new();
        assert_eq!(session.set_full_tree(sample_input()).unwrap(), 1);
        let plan = session
            .relayout_begin(&[], 800.0, 600.0, 0.0, 0.0)
            .expect("initial relayout plan");
        assert_eq!(plan.touched_subtree_ranges, vec![(0, 4)]);
        assert_eq!(plan.touched_row_count, 4);
        assert_eq!(session.mark_relayout_complete(&plan).unwrap(), 4);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 1]);
        session
    }

    fn replace_permuted_columns() -> V2OwnedTreeColumns {
        // 新行序 [old 0(root), old 2(B), old 1(A), old 3(A 的子节点，父改指新行 2)]。
        let old = sample_columns();
        let perm = [0usize, 2, 1, 3];
        let mut cols = V2OwnedTreeColumns::initialized(4);
        cols.parent_index = vec![-1, 0, 0, 2];
        cols.style_id = perm.iter().map(|&row| old.style_id[row]).collect();
        cols.flags = perm.iter().map(|&row| old.flags[row]).collect();
        cols.text_run_id = perm.iter().map(|&row| old.text_run_id[row]).collect();
        cols.intrinsic_w = perm.iter().map(|&row| old.intrinsic_w[row]).collect();
        cols.intrinsic_h = perm.iter().map(|&row| old.intrinsic_h[row]).collect();
        cols.col_span = perm.iter().map(|&row| old.col_span[row]).collect();
        cols.row_span = perm.iter().map(|&row| old.row_span[row]).collect();
        cols.external_node_id = perm.iter().map(|&row| old.external_node_id[row]).collect();
        cols
    }

    fn assert_delta_rejected(
        session: &mut V2Session,
        before: &V2Session,
        hash: u64,
        delta: V2SessionDelta,
        check: impl Fn(&V2SessionError) -> bool,
    ) {
        match session.apply_delta(delta) {
            Err(error) => assert!(check(&error), "unexpected delta error: {error:?}"),
            Ok(generation) => panic!("expected delta rejection, got Ok({generation})"),
        }
        assert!(*session == *before, "failed delta mutated session state");
        assert_eq!(session.serialize_state_hash(), hash);
    }

    fn assert_style_update_rejected(
        session: &mut V2Session,
        before: &V2Session,
        hash: u64,
        words: Vec<u32>,
        check: impl Fn(&V2SessionError) -> bool,
    ) {
        let delta = V2SessionDelta {
            style_updates: vec![(1, words)],
            ..Default::default()
        };
        assert_delta_rejected(session, before, hash, delta, check);
        assert_eq!(session.session_generation(), 1);
    }

    // -----------------------------------------------------------------
    // 1. 空会话
    // -----------------------------------------------------------------

    #[test]
    fn new_session_is_empty_and_relayout_on_empty_tree() {
        let mut session = V2Session::new();
        assert_eq!(session.session_generation(), 0);
        assert_eq!(session.node_count(), 0);
        assert_eq!(session.style_count(), 0);
        assert_eq!(session.text_run_count(), 0);
        assert!(session.node_gen().is_empty());
        assert!(session.row_output_gen().is_empty());
        assert!(session.style_gen().is_empty());
        assert!(session.pending_touched().is_empty());
        assert!(session.external_to_row().is_empty());
        assert_eq!(
            session.serialize_state_hash(),
            V2Session::default().serialize_state_hash()
        );

        let plan = session.relayout_begin(&[], 100.0, 50.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.session_generation, 0);
        assert_eq!(plan.touched_subtree_ranges, Vec::<(u32, u32)>::new());
        assert_eq!(plan.touched_row_count, 0);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), Vec::<u32>::new());

        assert!(matches!(
            session.relayout_begin(&[0], 100.0, 50.0, 0.0, 0.0),
            Err(V2SessionError::Tree(V2TreeError::DirtyRowOutOfRange {
                row: 0,
                node_count: 0
            }))
        ));
        assert!(matches!(
            session.apply_delta(V2SessionDelta::default()),
            Err(V2SessionError::Tree(V2TreeError::EmptyTree))
        ));
        assert_eq!(session.session_generation(), 0);
        assert_eq!(session.node_count(), 0);
    }

    // -----------------------------------------------------------------
    // 2. 全量建树与初始代次
    // -----------------------------------------------------------------

    #[test]
    fn set_full_tree_builds_session_generation_one() {
        let mut session = V2Session::new();
        let input = sample_input();
        assert_eq!(session.set_full_tree(input.clone()).unwrap(), 1);
        assert_eq!(session.session_generation(), 1);
        assert_eq!(session.node_count(), 4);
        assert_eq!(session.style_count(), 3);
        assert_eq!(session.text_run_count(), 4);
        assert_eq!(session.node_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.style_gen(), &[1, 1, 1]);
        assert_eq!(session.row_output_gen(), &[0, 0, 0, 0]);
        assert_eq!(session.pending_touched(), &[(0, 4)]);
        assert_eq!(session.columns(), &input.columns);

        assert_eq!(session.validated_tree().preorder(), &[0, 1, 3, 2]);
        assert_eq!(session.validated_tree().root_rows(), &[0]);
        assert_eq!(session.validated_tree().children_of(0), &[1, 2]);
        assert_eq!(session.validated_tree().children_of(1), &[3]);
        assert_eq!(session.external_to_row().len(), 4);
        for (external, row) in [(100u32, 0u32), (101, 1), (102, 2), (103, 3)] {
            assert_eq!(session.row_for_external_id(external), Some(row));
            assert_eq!(session.external_id_for_row(row), Some(external));
        }

        assert_eq!(session.style_raw_words_flat().len(), 3 * TYPED_STYLE_STRIDE_WORDS);
        for style_id in 0..3u32 {
            assert_eq!(
                session.style_raw_words(style_id),
                Some(input.styles[style_id as usize].as_slice())
            );
        }
        assert_eq!(session.style_raw_words(3), None);
        assert_eq!(
            session.compiled_style(0).unwrap().get(Field::Width),
            "100px"
        );
        assert_eq!(session.compiled_style(1).unwrap().get(Field::Width), "50px");
        assert_eq!(session.compiled_style(2).unwrap().get(Field::Width), "10px");
        assert_eq!(session.compiled_style(1).unwrap().get(Field::Display), "block");
        assert!(session.compiled_style(3).is_none());
    }

    #[test]
    fn set_full_tree_idempotent_does_not_bump_generations() {
        let mut session = baseline_session();
        let before_tree = session.validated_tree().clone();
        let before_hash = session.serialize_state_hash();

        assert_eq!(session.set_full_tree(sample_input()).unwrap(), 2);
        assert_eq!(session.session_generation(), 2);
        assert_eq!(session.node_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.style_gen(), &[1, 1, 1]);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);
        assert_eq!(session.validated_tree(), &before_tree);
        assert_ne!(session.serialize_state_hash(), before_hash);

        // 未消费 pending 时幂等提交也不应凭空制造新的 touched。
        let mut pending_session = V2Session::new();
        assert_eq!(pending_session.set_full_tree(sample_input()).unwrap(), 1);
        assert_eq!(pending_session.pending_touched(), &[(0, 4)]);
        assert_eq!(pending_session.set_full_tree(sample_input()).unwrap(), 2);
        assert_eq!(pending_session.node_gen(), &[1, 1, 1, 1]);
        assert_eq!(pending_session.style_gen(), &[1, 1, 1]);
        assert_eq!(pending_session.pending_touched(), &[(0, 4)]);
    }

    #[test]
    fn set_full_tree_changed_row_bumps_only_changed_node_gen() {
        let mut session = baseline_session();
        let mut input = sample_input();
        input.columns.flags[2] = V2NodeFlags::FIXED;
        assert_eq!(session.set_full_tree(input.clone()).unwrap(), 2);

        assert_eq!(session.node_gen(), &[1, 1, 2, 1]);
        assert_eq!(session.style_gen(), &[1, 1, 1]);
        // row 2 前序位置 3 -> 子树区间 [3, 4)。
        assert_eq!(session.pending_touched(), &[(3, 4)]);
        assert_eq!(session.columns().flags[2], V2NodeFlags::FIXED);

        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, vec![(3, 4)]);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![2]);
        assert_eq!(plan.touched_row_count, 1);
        assert_eq!(session.mark_relayout_complete(&plan).unwrap(), 1);
        assert_eq!(session.row_output_gen(), &[1, 1, 2, 1]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);

        // 改父行（row 1）自身属性只推进 row 1，不连带子行 row 3 的 node_gen，
        // 但 touched 子树覆盖 row 1 的子树 [1, 3)（前序行 1、3）；row 2 保持上一笔后的 gen。
        let mut input2 = input;
        input2.columns.flags[1] = V2NodeFlags::STICKY;
        assert_eq!(session.set_full_tree(input2).unwrap(), 3);
        assert_eq!(session.node_gen(), &[1, 2, 2, 1]);
        assert_eq!(session.pending_touched(), &[(1, 3)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, vec![(1, 3)]);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 3]);
        assert_eq!(session.mark_relayout_complete(&plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[1, 2, 2, 2]);
    }

    #[test]
    fn set_full_tree_changed_style_words_bumps_style_and_referencing_nodes() {
        let mut session = baseline_session();
        let mut input = sample_input();
        input.styles[1] = style_words(99.0);
        assert_eq!(session.set_full_tree(input).unwrap(), 2);

        assert_eq!(session.style_gen(), &[1, 2, 1]);
        assert_eq!(session.node_gen(), &[1, 2, 1, 2]);
        assert_eq!(session.compiled_style(1).unwrap().get(Field::Width), "99px");
        // row 1 子树（row 1 与其子 row 3）前序区间 [1, 3)；row 2（无关兄弟）不在内。
        assert_eq!(session.pending_touched(), &[(1, 3)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        let touched: Vec<u32> = plan.touched_rows().collect();
        assert_eq!(touched, vec![1, 3]);
        assert!(!touched.contains(&2));
        assert!(!touched.contains(&0));
    }

    #[test]
    fn set_full_tree_invalid_inputs_are_atomic() {
        let mut session = baseline_session();
        let before = session.clone();
        let hash = session.serialize_state_hash();

        // 重复 external id
        let mut input = sample_input();
        input.columns.external_node_id[3] = 101;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::DuplicateExternalId(101)))
        ));

        // 父链成环
        let mut input = sample_input();
        input.columns.parent_index[0] = 3;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::CycleDetected { .. }))
        ));

        // style_id 越界
        let mut input = sample_input();
        input.columns.style_id[1] = 3;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::StyleIdOutOfRange {
                node: 1,
                style_id: 3,
                style_count: 3
            }))
        ));

        // 非有限固有尺寸
        let mut input = sample_input();
        input.columns.intrinsic_w[3] = f32::NAN;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::NonFiniteIntrinsic { node: 3 }))
        ));

        // 负固有尺寸
        let mut input = sample_input();
        input.columns.intrinsic_h[2] = -1.0;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::NegativeIntrinsic {
                node: 2
            }))
        ));

        // 零跨度
        let mut input = sample_input();
        input.columns.col_span[2] = 0;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::InvalidSpan {
                node: 2,
                col_span: 0,
                row_span: 1
            }))
        ));

        // 未知 flags 位
        let mut input = sample_input();
        input.columns.flags[1] = V2_KNOWN_FLAGS_MASK | (1 << 11);
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::UnknownFlags {
                node: 1,
                bits: 0x800
            }))
        ));

        // style 表非法（display 枚举码 15 越界）
        let mut input = sample_input();
        input.styles[1][TYPED_STYLE_WORD_DISPLAY] = 15;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::StyleDecode {
                style_id: 1,
                source: TypedStyleError::UnknownEnumCode { word, code: 15, .. }
            }) if word == TYPED_STYLE_WORD_DISPLAY
        ));

        // style 记录长度不足 128
        let mut input = sample_input();
        input.styles[0].pop();
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::StyleDecode {
                style_id: 0,
                source: TypedStyleError::TooShort {
                    len: 127,
                    required: 128
                }
            })
        ));

        // text_run_id 越界
        let mut input = sample_input();
        input.columns.text_run_id[3] = 4;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::TextRunIdOutOfRange {
                node: 3,
                text_run_id: 4,
                text_run_count: 4
            })
        ));

        // 多根（单根 ABI 约束）
        let mut input = sample_input();
        input.columns.parent_index[2] = -1;
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::MultipleRoots {
                count: 2
            }))
        ));

        // 列长不一致
        let mut input = sample_input();
        input.columns.style_id.pop();
        let result = session.set_full_tree(input);
        assert!(matches!(
            result,
            Err(V2SessionError::Tree(V2TreeError::LengthMismatch {
                column: "style_id",
                expected: 4,
                actual: 3
            }))
        ));

        assert!(session == before, "failed set_full_tree mutated state");
        assert_eq!(session.serialize_state_hash(), hash);
        assert_eq!(session.session_generation(), 1);
    }

    // -----------------------------------------------------------------
    // 3. 样式增量与原子性
    // -----------------------------------------------------------------

    #[test]
    fn apply_delta_style_update_bumps_referencing_nodes_only() {
        let mut session = baseline_session();
        let generation = session
            .apply_delta(V2SessionDelta {
                style_updates: vec![(1, style_words(77.0))],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(generation, 2);
        assert_eq!(session.session_generation(), 2);
        assert_eq!(session.style_gen(), &[1, 2, 1]);
        assert_eq!(session.node_gen(), &[1, 2, 1, 2]);
        assert_eq!(session.pending_touched(), &[(1, 3)]);
        assert_eq!(session.style_raw_words(1), Some(style_words(77.0).as_slice()));
        assert_eq!(session.compiled_style(1).unwrap().get(Field::Width), "77px");
        assert_eq!(session.compiled_style(0).unwrap().get(Field::Width), "100px");
        assert_eq!(session.compiled_style(2).unwrap().get(Field::Width), "10px");

        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.session_generation, 2);
        assert_eq!(plan.touched_subtree_ranges, vec![(1, 3)]);
        assert_eq!(plan.touched_row_count, 2);
        let touched: Vec<u32> = plan.touched_rows().collect();
        assert_eq!(touched, vec![1, 3]);
        assert!(!touched.contains(&2));
        assert!(!touched.contains(&0));

        // relayout_begin 只读：输出行代次在 consume 前不变。
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[1, 2, 1, 2]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);
        assert_eq!(session.node_gen(), &[1, 2, 1, 2]);
        assert_eq!(session.style_gen(), &[1, 2, 1]);
    }

    #[test]
    fn apply_delta_style_update_identical_words_no_bump() {
        let mut session = baseline_session();
        let unchanged = sample_input().styles[2].clone();
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    style_updates: vec![(2, unchanged)],
                    ..Default::default()
                })
                .unwrap(),
            2
        );
        assert_eq!(session.style_gen(), &[1, 1, 1]);
        assert_eq!(session.node_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, Vec::<(u32, u32)>::new());
        assert_eq!(plan.touched_row_count, 0);

        // 完全空 delta 同样不推进任何代次，但会话版本单调递增。
        assert_eq!(session.apply_delta(V2SessionDelta::default()).unwrap(), 3);
        assert_eq!(session.node_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.style_gen(), &[1, 1, 1]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 1]);
    }

    #[test]
    fn rev1_style_rows_accepted_in_set_full_tree_and_apply_delta_atomically() {
        let mut rev1 = style_words(33.0);
        rev1[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
        rev1[TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE] = 14; // table-row
        rev1[TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW] = 2; // ellipsis
        rev1[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = 1; // px
        rev1[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = 7.0f32.to_bits();
        rev1[TYPED_STYLE_REV1_WORD_FONT_CHAIN_ID] = 3;
        rev1[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] = 5;

        let mut input = sample_input();
        input.styles[1] = rev1.clone();
        let mut session = V2Session::new();
        assert_eq!(session.set_full_tree(input).unwrap(), 1);
        assert_eq!(session.style_raw_words(1), Some(rev1.as_slice()));
        let compiled = session.compiled_style(1).unwrap();
        assert_eq!(compiled.display(), "table-row");
        assert_eq!(compiled.get(Field::VerticalAlign), "7px");
        assert_eq!(session.style_gen(), &[1, 1, 1]);

        // rev 1 delta update accepted, preserves raw words and bumps referencing rows only.
        let mut rev1b = rev1.clone();
        rev1b[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] = 1;
        let generation = session
            .apply_delta(V2SessionDelta {
                style_updates: vec![(1, rev1b.clone())],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(generation, 2);
        assert_eq!(session.style_raw_words(1), Some(rev1b.as_slice()));
        assert_eq!(session.style_gen(), &[1, 2, 1]);
        assert_eq!(session.node_gen(), &[1, 2, 1, 2]);

        // invalid rev 1 update is atomic: previous rev 1 row and generations survive.
        let before = session.clone();
        let hash = session.serialize_state_hash();
        let mut bad = rev1b.clone();
        bad[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = 0;
        bad[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = 1; // unit 0 + nonzero value
        let delta = V2SessionDelta {
            style_updates: vec![(1, bad)],
            ..Default::default()
        };
        assert_delta_rejected(&mut session, &before, hash, delta, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::InconsistentRev1 { .. }
                }
            )
        });
        assert_eq!(session.style_raw_words(1), Some(rev1b.as_slice()));
        assert_eq!(session.style_gen(), &[1, 2, 1]);
    }

    #[test]
    fn apply_delta_multi_style_atomic_valid_plus_invalid() {
        let mut session = baseline_session();
        let before = session.clone();
        let hash = session.serialize_state_hash();

        let mut bad = style_words(5.0);
        bad[TYPED_STYLE_WORD_POSITION] = 99;
        let delta = V2SessionDelta {
            style_updates: vec![(1, style_words(77.0)), (2, bad)],
            ..Default::default()
        };
        match session.apply_delta(delta) {
            Err(V2SessionError::StyleDecode {
                style_id: 2,
                source: TypedStyleError::UnknownEnumCode { word, code: 99, .. },
            }) => {
                assert_eq!(word, TYPED_STYLE_WORD_POSITION);
            }
            other => panic!("unexpected result: {other:?}"),
        }
        assert!(session == before, "partial style decode leaked into session");
        assert_eq!(session.serialize_state_hash(), hash);
        assert_eq!(session.style_gen(), &[1, 1, 1]);
        assert_eq!(session.node_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.session_generation(), 1);
        assert_eq!(
            session.style_raw_words(1),
            Some(sample_input().styles[1].as_slice())
        );
        assert_eq!(session.compiled_style(1).unwrap().get(Field::Width), "50px");
    }

    #[test]
    fn apply_delta_invalid_style_word_variants_atomic() {
        let mut session = baseline_session();
        let before = session.clone();
        let hash = session.serialize_state_hash();

        let mut words = style_words(1.0);
        words[TYPED_STYLE_WORD_DISPLAY] = 15;
        assert_style_update_rejected(&mut session, &before, hash, words, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::UnknownEnumCode { word, code: 15, .. }
                } if *word == TYPED_STYLE_WORD_DISPLAY
            )
        });

        let mut words = style_words(1.0);
        words[TYPED_STYLE_WORD_POSITION] = 99;
        assert_style_update_rejected(&mut session, &before, hash, words, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::UnknownEnumCode { word, code: 99, .. }
                } if *word == TYPED_STYLE_WORD_POSITION
            )
        });

        let mut words = style_words(1.0);
        words[TYPED_STYLE_WORD_WIDTH_UNIT] = 8;
        assert_style_update_rejected(&mut session, &before, hash, words, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::UnknownUnitTag { word, unit: 8, .. }
                } if *word == TYPED_STYLE_WORD_WIDTH_UNIT
            )
        });

        let mut words = style_words(1.0);
        words[TYPED_STYLE_WORD_FLEX_GROW_KIND] = 9;
        assert_style_update_rejected(&mut session, &before, hash, words, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::UnknownKindCode { word, kind: 9, .. }
                } if *word == TYPED_STYLE_WORD_FLEX_GROW_KIND
            )
        });

        let mut words = style_words(1.0);
        words[TYPED_STYLE_WORD_RESERVED_0] = 7;
        assert_style_update_rejected(&mut session, &before, hash, words, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::ReservedWordNonZero { word, value: 7 }
                } if *word == TYPED_STYLE_WORD_RESERVED_0
            )
        });

        let mut words = style_words(1.0);
        words[0] = 2;
        assert_style_update_rejected(&mut session, &before, hash, words, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::UnsupportedSchemaRev {
                        found: 2,
                        expected: 0
                    }
                }
            )
        });

        let mut words = style_words(1.0);
        words[TYPED_STYLE_WORD_WIDTH_VALUE] = f32::NAN.to_bits();
        assert_style_update_rejected(&mut session, &before, hash, words, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::NonFiniteF32 { word, .. }
                } if *word == TYPED_STYLE_WORD_WIDTH_VALUE
            )
        });

        let mut words = style_words(1.0);
        words.pop();
        assert_style_update_rejected(&mut session, &before, hash, words, |error| {
            matches!(
                error,
                V2SessionError::StyleDecode {
                    style_id: 1,
                    source: TypedStyleError::TooShort {
                        len: 127,
                        required: 128
                    }
                }
            )
        });
    }

    // -----------------------------------------------------------------
    // 4. 节点补丁 / 样式追加 / 结构变化
    // -----------------------------------------------------------------

    #[test]
    fn apply_delta_patch_partial_preserves_other_rows() {
        let mut session = baseline_session();
        let before_columns = session.columns().clone();
        let delta = V2SessionDelta {
            node_patches: vec![
                V2NodePatch::at_external(103)
                    .with_intrinsic(33.0, 44.0)
                    .with_text_run_id(1),
                V2NodePatch::at_row(2)
                    .with_col_span(3)
                    .with_flags(V2NodeFlags::FIXED),
            ],
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 2);

        assert_eq!(session.node_gen(), &[1, 1, 2, 2]);
        assert_eq!(session.style_gen(), &[1, 1, 1]);
        // row 3（前序 2）与 row 2（前序 3）相邻区间合并为 [2, 4)。
        assert_eq!(session.pending_touched(), &[(2, 4)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, vec![(2, 4)]);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![3, 2]);
        assert_eq!(plan.touched_row_count, 2);
        assert_eq!(session.consume_touched(&plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[1, 1, 2, 2]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);

        let columns = session.columns();
        // 未触及的行逐列保持原值。
        for row in [0usize, 1] {
            assert_eq!(columns.parent_index[row], before_columns.parent_index[row]);
            assert_eq!(columns.style_id[row], before_columns.style_id[row]);
            assert_eq!(columns.flags[row], before_columns.flags[row]);
            assert_eq!(columns.text_run_id[row], before_columns.text_run_id[row]);
            assert_eq!(columns.intrinsic_w[row].to_bits(), before_columns.intrinsic_w[row].to_bits());
            assert_eq!(columns.intrinsic_h[row].to_bits(), before_columns.intrinsic_h[row].to_bits());
            assert_eq!(columns.col_span[row], before_columns.col_span[row]);
            assert_eq!(columns.row_span[row], before_columns.row_span[row]);
            assert_eq!(columns.external_node_id[row], before_columns.external_node_id[row]);
        }
        assert_eq!(columns.intrinsic_w[3], 33.0);
        assert_eq!(columns.intrinsic_h[3], 44.0);
        assert_eq!(columns.text_run_id[3], 1);
        assert_eq!(columns.flags[3], V2NodeFlags::HAS_TEXT);
        assert_eq!(columns.style_id[3], 1);
        assert_eq!(columns.parent_index[3], 1);
        assert_eq!(columns.col_span[3], 1);
        assert_eq!(columns.external_node_id[3], 103);

        assert_eq!(columns.col_span[2], 3);
        assert_eq!(columns.flags[2], V2NodeFlags::FIXED);
        assert_eq!(columns.style_id[2], 2);
        assert_eq!(columns.text_run_id[2], NONE_TEXT_RUN);
        assert_eq!(columns.intrinsic_w[2].to_bits(), 0.0f32.to_bits());
        assert_eq!(columns.row_span[2], 1);
        assert_eq!(columns.external_node_id[2], 102);

        // 非法 text_run_id 事务原子失败。
        let before = session.clone();
        let hash = session.serialize_state_hash();
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(3).with_text_run_id(5)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::TextRunIdOutOfRange {
                        node: 3,
                        text_run_id: 5,
                        text_run_count: 4
                    }
                )
            },
        );

        // 扩容 text_run_count + 修改 row 1 的 text_run_id：只改 row 1，但 touched 覆盖其子树
        // [1, 3)（前序行 1、3），子行 row 3 的 node_gen 不变。
        let delta = V2SessionDelta {
            node_patches: vec![V2NodePatch::at_row(1)
                .with_text_run_id(7)
                .with_flags(V2NodeFlags::HAS_TEXT)],
            text_run_count: Some(8),
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 3);
        assert_eq!(session.text_run_count(), 8);
        assert_eq!(session.columns().text_run_id[1], 7);
        assert_eq!(session.columns().flags[1], V2NodeFlags::HAS_TEXT);
        assert_eq!(session.node_gen(), &[1, 2, 2, 2]);
        assert_eq!(session.pending_touched(), &[(1, 3)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 3]);
    }

    #[test]
    fn apply_delta_style_append_switch_and_out_of_range() {
        let mut session = baseline_session();
        let delta = V2SessionDelta {
            style_updates: vec![(3, style_words(20.0))],
            node_patches: vec![V2NodePatch::at_external(102).with_style_id(3)],
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 2);
        assert_eq!(session.style_count(), 4);
        assert_eq!(session.style_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.node_gen(), &[1, 1, 2, 1]);
        assert_eq!(session.columns().style_id[2], 3);
        assert_eq!(session.style_raw_words_flat().len(), 4 * TYPED_STYLE_STRIDE_WORDS);
        assert_eq!(session.compiled_style(3).unwrap().get(Field::Width), "20px");
        assert_eq!(session.pending_touched(), &[(3, 4)]);

        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![2]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 1);
        assert_eq!(session.row_output_gen(), &[1, 1, 2, 1]);

        // 更新被引用的新增 style：style_gen 与引用行 node_gen 同笔推进。
        let delta = V2SessionDelta {
            style_updates: vec![(3, style_words(21.0))],
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 3);
        assert_eq!(session.style_gen(), &[1, 1, 1, 2]);
        assert_eq!(session.node_gen(), &[1, 1, 3, 1]);
        assert_eq!(session.pending_touched(), &[(3, 4)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(session.consume_touched(&plan).unwrap(), 1);

        // 超范围 style_id 更新原子失败。
        let before = session.clone();
        let hash = session.serialize_state_hash();
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                style_updates: vec![(5, style_words(1.0))],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::StyleUpdateOutOfRange {
                        style_id: 5,
                        style_count: 4
                    }
                )
            },
        );

        // 紧邻末尾的下标 4 允许追加，且不改变任何已有引用行。
        let delta = V2SessionDelta {
            style_updates: vec![(4, style_words(30.0))],
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 4);
        assert_eq!(session.style_count(), 5);
        assert_eq!(session.style_gen(), &[1, 1, 1, 2, 1]);
        assert_eq!(session.node_gen(), &[1, 1, 3, 1]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);

        let before = session.clone();
        let hash = session.serialize_state_hash();
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                style_updates: vec![(6, style_words(1.0))],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::StyleUpdateOutOfRange {
                        style_id: 6,
                        style_count: 5
                    }
                )
            },
        );
    }

    #[test]
    fn apply_delta_parent_cycle_rejected_atomically() {
        let mut session = baseline_session();
        let before = session.clone();
        let hash = session.serialize_state_hash();
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(0).with_parent_index(3)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::CycleDetected { .. })
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_external(101).with_parent_index(1)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::CycleDetected { start: 1 })
                )
            },
        );
        assert_eq!(session.session_generation(), 1);
        assert_eq!(session.node_gen(), &[1, 1, 1, 1]);
    }

    #[test]
    fn apply_delta_invalid_values_and_selectors_atomic() {
        let mut session = baseline_session();
        let before = session.clone();
        let hash = session.serialize_state_hash();

        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(1).with_style_id(99)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::StyleIdOutOfRange {
                        node: 1,
                        style_id: 99,
                        style_count: 3
                    })
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(3).with_intrinsic_w(f32::NAN)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::NonFiniteIntrinsic { node: 3 })
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(3).with_intrinsic_h(-1.0)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::NegativeIntrinsic { node: 3 })
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(2).with_col_span(0)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::InvalidSpan {
                        node: 2,
                        col_span: 0,
                        row_span: 1
                    })
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(2).with_flags(1 << 12)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::UnknownFlags {
                        node: 2,
                        bits: 0x1000
                    })
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(3).with_text_run_id(4)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::TextRunIdOutOfRange {
                        node: 3,
                        text_run_id: 4,
                        text_run_count: 4
                    }
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                text_run_count: Some(1),
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::TextRunIdOutOfRange {
                        node: 3,
                        text_run_id: 2,
                        text_run_count: 1
                    }
                )
            },
        );

        // 选择器越界 / 未知 / 歧义
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(9).with_flags(0)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::RowOutOfRange {
                        row: 9,
                        node_count: 4
                    }
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_external(999).with_flags(0)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::UnknownExternalNodeId {
                        external_node_id: 999
                    }
                )
            },
        );
        let mut duplicate_external = sample_columns();
        duplicate_external.external_node_id[1] = 100;
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                replace_tree: Some(duplicate_external.clone()),
                node_patches: vec![V2NodePatch::at_external(100).with_flags(0)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::AmbiguousExternalNodeId {
                        external_node_id: 100
                    }
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                replace_tree: Some(duplicate_external),
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::DuplicateExternalId(100))
                )
            },
        );
        let mut mismatched = sample_columns();
        mismatched.style_id.pop();
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                replace_tree: Some(mismatched),
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::LengthMismatch {
                        column: "style_id",
                        expected: 4,
                        actual: 3
                    })
                )
            },
        );

        // 删除行错误：仍有子行 / 越界 / 未知 / 歧义。
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                remove_rows: vec![V2RowSelector::Row(1)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::RemoveRowHasChildren { row: 1, child: 3 }
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                remove_rows: vec![V2RowSelector::Row(9)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::RowOutOfRange {
                        row: 9,
                        node_count: 4
                    }
                )
            },
        );
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                remove_rows: vec![V2RowSelector::External(999)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::UnknownExternalNodeId {
                        external_node_id: 999
                    }
                )
            },
        );
        let mut duplicate_external = sample_columns();
        duplicate_external.external_node_id[2] = 101;
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                replace_tree: Some(duplicate_external),
                remove_rows: vec![V2RowSelector::External(101)],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::AmbiguousExternalNodeId {
                        external_node_id: 101
                    }
                )
            },
        );

        assert_eq!(session.session_generation(), 1);
        assert_eq!(session.serialize_state_hash(), hash);
    }

    #[test]
    fn apply_delta_row_reordering_updates_external_mapping() {
        let mut session = baseline_session();
        let delta = V2SessionDelta {
            replace_tree: Some(replace_permuted_columns()),
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 2);

        // 外部 id 稳定映射到新行号。
        let expected = [(100u32, 0u32), (102, 1), (101, 2), (103, 3)];
        assert_eq!(session.external_to_row().len(), 4);
        for (external, row) in expected {
            assert_eq!(session.row_for_external_id(external), Some(row));
            assert_eq!(session.external_id_for_row(row), Some(external));
        }
        assert_eq!(session.columns().external_node_id, vec![100, 102, 101, 103]);
        assert_eq!(session.columns().parent_index, vec![-1, 0, 0, 2]);
        assert_eq!(session.validated_tree().preorder(), &[0, 1, 2, 3]);
        assert_eq!(session.validated_tree().children_of(0), &[1, 2]);
        assert_eq!(session.validated_tree().children_of(2), &[3]);

        // row 0 未动；row 1/2 身份互换、row 3 父行号改变 -> 均推进。
        assert_eq!(session.node_gen(), &[1, 2, 2, 2]);
        assert_eq!(session.pending_touched(), &[(1, 4)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, vec![(1, 4)]);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 2, 3]);
        assert_eq!(plan.touched_row_count, 3);
        assert_eq!(session.consume_touched(&plan).unwrap(), 3);
        assert_eq!(session.row_output_gen(), &[1, 2, 2, 2]);
    }

    #[test]
    fn apply_delta_append_and_remove_rows_structural_dirty() {
        let mut session = baseline_session();

        // 追加 row 4（ext 104，style 0）为 row 3 的子行：新行 gen=1，父行 row 3 结构脏 gen=2。
        let delta = V2SessionDelta {
            append_rows: vec![V2NewRow::child(3, 104).with_style_id(0)],
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 2);
        assert_eq!(session.node_count(), 5);
        assert_eq!(session.node_gen(), &[1, 1, 1, 2, 1]);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 1, 0]);
        assert_eq!(session.pending_touched(), &[(2, 4)]);
        assert_eq!(session.validated_tree().preorder(), &[0, 1, 3, 4, 2]);
        assert_eq!(session.row_for_external_id(104), Some(4));
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, vec![(2, 4)]);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![3, 4]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 2, 1]);

        // 按外部 id 删除 row 4：父行 row 3 结构脏 gen=3，其余行保持。
        let delta = V2SessionDelta {
            remove_rows: vec![V2RowSelector::External(104)],
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 3);
        assert_eq!(session.node_count(), 4);
        assert_eq!(session.columns().parent_index, vec![-1, 0, 0, 1]);
        assert_eq!(session.columns().external_node_id, vec![100, 101, 102, 103]);
        assert_eq!(session.node_gen(), &[1, 1, 1, 3]);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 2]);
        assert_eq!(session.row_for_external_id(104), None);
        assert_eq!(session.pending_touched(), &[(2, 3)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![3]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 1);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 3]);

        // 同时删除 row 1（A）与其子 row 3：剩余行父行号重映射，根因失去子行结构脏。
        let delta = V2SessionDelta {
            remove_rows: vec![V2RowSelector::Row(1), V2RowSelector::Row(3)],
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 4);
        assert_eq!(session.node_count(), 2);
        assert_eq!(session.columns().parent_index, vec![-1, 0]);
        assert_eq!(session.columns().external_node_id, vec![100, 102]);
        assert_eq!(session.columns().style_id, vec![0, 2]);
        assert_eq!(session.validated_tree().preorder(), &[0, 1]);
        assert_eq!(session.row_for_external_id(100), Some(0));
        assert_eq!(session.row_for_external_id(102), Some(1));
        assert_eq!(session.row_for_external_id(101), None);
        assert_eq!(session.row_for_external_id(103), None);
        assert_eq!(session.node_gen(), &[2, 2]);
        assert_eq!(session.row_output_gen(), &[1, 1]);
        assert_eq!(session.pending_touched(), &[(0, 2)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![0, 1]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[2, 2]);

        // 重复选择器（行号 + 外部 id 指向同一行）只删一次。
        let mut duplicate_session = baseline_session();
        let delta = V2SessionDelta {
            remove_rows: vec![V2RowSelector::Row(2), V2RowSelector::External(102)],
            ..Default::default()
        };
        assert_eq!(duplicate_session.apply_delta(delta).unwrap(), 2);
        assert_eq!(duplicate_session.node_count(), 3);
        assert_eq!(duplicate_session.columns().external_node_id, vec![100, 101, 103]);
        assert_eq!(duplicate_session.columns().parent_index, vec![-1, 0, 1]);
        assert_eq!(duplicate_session.row_for_external_id(103), Some(2));
        assert_eq!(duplicate_session.row_for_external_id(102), None);
    }

    #[test]
    fn structural_parent_dirty_only_for_structural_changes() {
        let mut session = baseline_session();
        // 纯样式更新：只改 row 2（leaf child of root），父行 row 0 不结构脏。
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    style_updates: vec![(2, style_words(11.0))],
                    ..Default::default()
                })
                .unwrap(),
            2
        );
        assert_eq!(session.node_gen(), &[1, 1, 2, 1]);
        assert_eq!(session.pending_touched(), &[(3, 4)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![2]);
        assert!(!plan.touched_rows().collect::<Vec<_>>().contains(&0));
        assert_eq!(session.consume_touched(&plan).unwrap(), 1);
        assert_eq!(session.row_output_gen(), &[1, 1, 2, 1]);

        // 给 row 2 追加子行：row 2 结构脏 gen 2->3，新行 gen=1，其余行不变。
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    append_rows: vec![V2NewRow::child(2, 104).with_style_id(0)],
                    ..Default::default()
                })
                .unwrap(),
            3
        );
        assert_eq!(session.node_count(), 5);
        assert_eq!(session.validated_tree().preorder(), &[0, 1, 3, 2, 4]);
        assert_eq!(session.node_gen(), &[1, 1, 3, 1, 1]);
        assert_eq!(session.pending_touched(), &[(3, 5)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![2, 4]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[1, 1, 3, 1, 1]);
    }

    // -----------------------------------------------------------------
    // 5. touched 去重 / relayout 计划与消费
    // -----------------------------------------------------------------

    #[test]
    fn touched_rows_dedupes_overlapping_dirty_inputs() {
        let session = baseline_session();

        let plan = session.relayout_begin(&[3, 1, 3], 640.0, 480.0, 1.5, -2.5).unwrap();
        assert_eq!(plan.session_generation, 1);
        assert_eq!(plan.viewport_w, 640.0);
        assert_eq!(plan.viewport_h, 480.0);
        assert_eq!(plan.scroll_x, 1.5);
        assert_eq!(plan.scroll_y, -2.5);
        assert_eq!(plan.touched_subtree_ranges, vec![(1, 3)]);
        assert_eq!(plan.touched_row_count, 2);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 3]);

        let plan = session.relayout_begin(&[2, 1, 2], 640.0, 480.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, vec![(1, 4)]);
        assert_eq!(plan.touched_row_count, 3);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 3, 2]);

        let plan = session.relayout_begin(&[3, 3, 3], 640.0, 480.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, vec![(2, 3)]);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![3]);

        // 会话便捷方法委托自由函数 `subtree_descendants_rows`（CSR children 迭代 DFS）。
        assert_eq!(session.subtree_descendants_rows(&[1]).unwrap(), vec![1, 3]);
        assert_eq!(
            session.subtree_descendants_rows(&[4]),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: 4,
                node_count: 4
            })
        );

        // pending_touched（row 2 -> [(3,4)]）与额外 dirty row 1（[(1,3)]）合并相邻区间。
        let mut session = session;
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    style_updates: vec![(2, style_words(11.0))],
                    ..Default::default()
                })
                .unwrap(),
            2
        );
        assert_eq!(session.pending_touched(), &[(3, 4)]);
        let plan = session.relayout_begin(&[1], 640.0, 480.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.session_generation, 2);
        assert_eq!(plan.touched_subtree_ranges, vec![(1, 4)]);
        assert_eq!(plan.touched_row_count, 3);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 3, 2]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 3);
        assert_eq!(session.row_output_gen(), &[1, 2, 2, 2]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);
    }

    #[test]
    fn relayout_begin_rejects_invalid_viewport_and_scroll() {
        let session = baseline_session();
        let before = session.clone();
        let hash = session.serialize_state_hash();

        let invalid_viewports = [
            (0.0f32, 600.0f32),
            (-1.0, 600.0),
            (f32::NAN, 600.0),
            (f32::INFINITY, 600.0),
            (f32::NEG_INFINITY, 600.0),
            (800.0, 0.0),
            (800.0, -3.0),
            (800.0, f32::NAN),
            (800.0, f32::INFINITY),
            (0.0, 0.0),
        ];
        for (width, height) in invalid_viewports {
            let error = session
                .relayout_begin(&[], width, height, 0.0, 0.0)
                .expect_err("invalid viewport must be rejected");
            assert!(
                matches!(error, V2SessionError::InvalidViewport { .. }),
                "width={width} height={height} produced {error:?}"
            );
            assert!(session == before);
            assert_eq!(session.serialize_state_hash(), hash);
        }

        let invalid_scrolls = [
            (f32::NAN, 0.0f32),
            (0.0, f32::NAN),
            (f32::INFINITY, 0.0),
            (0.0, f32::NEG_INFINITY),
            (-f32::INFINITY, f32::INFINITY),
        ];
        for (scroll_x, scroll_y) in invalid_scrolls {
            let error = session
                .relayout_begin(&[], 800.0, 600.0, scroll_x, scroll_y)
                .expect_err("invalid scroll must be rejected");
            assert!(
                matches!(error, V2SessionError::InvalidScroll { .. }),
                "scroll=({scroll_x},{scroll_y}) produced {error:?}"
            );
            assert!(session == before);
            assert_eq!(session.serialize_state_hash(), hash);
        }

        // dirty 行越界也 fail-fast，不改变状态。
        let error = session
            .relayout_begin(&[0, 4], 800.0, 600.0, 0.0, 0.0)
            .expect_err("out-of-range dirty row must be rejected");
        assert_eq!(
            error,
            V2SessionError::Tree(V2TreeError::DirtyRowOutOfRange {
                row: 4,
                node_count: 4
            })
        );
        assert!(session == before);
        assert_eq!(session.serialize_state_hash(), hash);

        // 负的有限 scroll 合法。
        let plan = session.relayout_begin(&[], 800.0, 600.0, -10.0, 25.0).unwrap();
        assert_eq!(plan.scroll_x, -10.0);
        assert_eq!(plan.scroll_y, 25.0);
        assert!(session == before);
        assert_eq!(session.serialize_state_hash(), hash);
    }

    #[test]
    fn relayout_complete_lifecycle_stale_and_invalid_plan() {
        let mut session = baseline_session();
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    style_updates: vec![(2, style_words(11.0))],
                    ..Default::default()
                })
                .unwrap(),
            2
        );
        assert_eq!(session.pending_touched(), &[(3, 4)]);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 1]);

        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.session_generation, 2);
        assert_eq!(plan.touched_subtree_ranges, vec![(3, 4)]);
        assert_eq!(plan.touched_row_count, 1);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![2]);
        // begin 只读。
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 1]);
        assert_eq!(session.pending_touched(), &[(3, 4)]);

        assert_eq!(session.mark_relayout_complete(&plan).unwrap(), 1);
        assert_eq!(session.row_output_gen(), &[1, 1, 2, 1]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);

        // 新提交推进版本 -> 旧计划过期。
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    style_updates: vec![(1, style_words(51.0))],
                    ..Default::default()
                })
                .unwrap(),
            3
        );
        assert_eq!(session.pending_touched(), &[(1, 3)]);
        assert_eq!(session.row_output_gen(), &[1, 1, 2, 1]);
        let before = session.clone();
        let hash = session.serialize_state_hash();
        let stale = session.mark_relayout_complete(&plan);
        match stale {
            Err(V2SessionError::StaleRelayoutPlan {
                plan_generation: 2,
                session_generation: 3,
            }) => {}
            other => panic!("unexpected stale result: {other:?}"),
        }
        assert!(session == before);
        assert_eq!(session.serialize_state_hash(), hash);

        // 区间非法（越界 / 空区间 / 未排序重叠）均拒绝且不修改状态。
        let current_plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(current_plan.touched_subtree_ranges, vec![(1, 3)]);

        let mut out_of_bounds = current_plan.clone();
        out_of_bounds.touched_subtree_ranges = vec![(2, 9)];
        let error = session.mark_relayout_complete(&out_of_bounds).unwrap_err();
        assert_eq!(
            error,
            V2SessionError::InvalidRelayoutRange {
                start: 2,
                end: 9,
                node_count: 4
            }
        );
        assert!(session == before);
        assert_eq!(session.serialize_state_hash(), hash);

        let mut empty_range = current_plan.clone();
        empty_range.touched_subtree_ranges = vec![(2, 2)];
        assert!(matches!(
            session.mark_relayout_complete(&empty_range),
            Err(V2SessionError::InvalidRelayoutRange { .. })
        ));
        assert!(session == before);
        assert_eq!(session.serialize_state_hash(), hash);

        let mut overlapping = current_plan.clone();
        overlapping.touched_subtree_ranges = vec![(2, 3), (1, 2)];
        let error = session.mark_relayout_complete(&overlapping).unwrap_err();
        assert_eq!(
            error,
            V2SessionError::InvalidRelayoutRange {
                start: 1,
                end: 2,
                node_count: 4
            }
        );
        assert!(session == before);
        assert_eq!(session.serialize_state_hash(), hash);

        // consume_touched 别名只推进 touched 行（row 1、row 3），row 2 保持 2。
        assert_eq!(session.mark_relayout_complete(&current_plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[1, 2, 2, 2]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);

        // 再来一轮用 consume_touched 验证别名路径。
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(2).with_col_span(4)],
                    ..Default::default()
                })
                .unwrap(),
            4
        );
        assert_eq!(session.pending_touched(), &[(3, 4)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(session.consume_touched(&plan).unwrap(), 1);
        assert_eq!(session.row_output_gen(), &[1, 2, 3, 2]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);
    }

    #[test]
    fn pending_touched_accumulates_across_deltas_until_consumed() {
        let mut session = baseline_session();
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    style_updates: vec![(2, style_words(11.0))],
                    ..Default::default()
                })
                .unwrap(),
            2
        );
        assert_eq!(session.pending_touched(), &[(3, 4)]);
        assert_eq!(session.node_gen(), &[1, 1, 2, 1]);

        // 第二笔 delta 不改 style 2，但旧 pending 的 row 2 必须继续保留在 touched 中。
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    style_updates: vec![(1, style_words(51.0))],
                    ..Default::default()
                })
                .unwrap(),
            3
        );
        assert_eq!(session.node_gen(), &[1, 2, 2, 2]);
        assert_eq!(session.style_gen(), &[1, 2, 2]);
        assert_eq!(session.pending_touched(), &[(1, 4)]);
        assert_eq!(session.row_output_gen(), &[1, 1, 1, 1]);

        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, vec![(1, 4)]);
        assert_eq!(plan.touched_row_count, 3);
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 3, 2]);
        assert_eq!(session.mark_relayout_complete(&plan).unwrap(), 3);
        assert_eq!(session.row_output_gen(), &[1, 2, 2, 2]);
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);
    }

    #[test]
    fn set_full_tree_shrink_truncates_row_output_gen_and_bumps_parents() {
        let mut session = baseline_session();
        let mut shrunk = sample_columns();
        // 只保留前两行：root (ext 100) 与 A (ext 101, 仍是 root 的子行)。
        shrunk.parent_index.truncate(2);
        shrunk.style_id.truncate(2);
        shrunk.flags.truncate(2);
        shrunk.text_run_id.truncate(2);
        shrunk.intrinsic_w.truncate(2);
        shrunk.intrinsic_h.truncate(2);
        shrunk.col_span.truncate(2);
        shrunk.row_span.truncate(2);
        shrunk.external_node_id.truncate(2);
        let input = V2SessionInput {
            columns: shrunk.clone(),
            styles: sample_input().styles,
            text_run_count: 4,
        };
        assert_eq!(session.set_full_tree(input).unwrap(), 2);
        assert_eq!(session.node_count(), 2);
        assert_eq!(session.columns(), &shrunk);
        // 两个被删子行（B 与 A 的子行）分别让新父行 root 与 A 结构脏。
        assert_eq!(session.node_gen(), &[2, 2]);
        assert_eq!(session.row_output_gen(), &[1, 1]);
        assert_eq!(session.style_gen(), &[1, 1, 1]);
        assert_eq!(session.row_for_external_id(102), None);
        assert_eq!(session.row_for_external_id(103), None);
        assert_eq!(session.pending_touched(), &[(0, 2)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![0, 1]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[2, 2]);

        // 追加新行：row_output_gen 补 0，consume 后新行 0 -> 1。
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    append_rows: vec![V2NewRow::child(1, 105).with_style_id(0)],
                    ..Default::default()
                })
                .unwrap(),
            3
        );
        assert_eq!(session.node_count(), 3);
        assert_eq!(session.row_output_gen(), &[2, 2, 0]);
        assert_eq!(session.node_gen(), &[2, 3, 1]);
        assert_eq!(session.pending_touched(), &[(1, 3)]);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 2]);
        assert_eq!(session.consume_touched(&plan).unwrap(), 2);
        assert_eq!(session.row_output_gen(), &[2, 3, 1]);
    }

    // -----------------------------------------------------------------
    // 6. 规模 / 迭代遍历 / 哈希与错误
    // -----------------------------------------------------------------

    #[test]
    fn subtree_descendants_rows_50k_chain_iterative_no_stack_overflow() {
        let n = 50_000usize;
        let mut cols = V2OwnedTreeColumns::initialized(n);
        let mut parent = vec![0i32; n];
        parent[0] = -1;
        for row in 1..n {
            parent[row] = (row - 1) as i32;
        }
        cols.parent_index = parent;
        cols.external_node_id = (0..n as u32).map(|row| row + 1_000).collect();
        let tree = validate_and_build(&cols.as_columns(), V2TreeOptions::default_for_abi())
            .expect("50k chain validates iteratively");
        assert_eq!(tree.node_count(), n);

        let all = subtree_descendants_rows(&tree, &[0]).unwrap();
        assert_eq!(all.len(), n);
        assert_eq!(all[0], 0);
        assert_eq!(all[25_000], 25_000);
        assert_eq!(all[n - 1], (n - 1) as u32);
        let mut seen = vec![false; n];
        for &row in &all {
            assert!(!seen[row as usize], "row {row} yielded twice");
            seen[row as usize] = true;
        }
        assert!(seen.iter().all(|&flag| flag));

        let middle = subtree_descendants_rows(&tree, &[25_000]).unwrap();
        assert_eq!(middle.len(), n - 25_000);
        assert_eq!(middle[0], 25_000);
        assert_eq!(*middle.last().unwrap(), (n - 1) as u32);

        // 重叠根（后代根 + 祖先根）仍每行只产出一次。
        let overlapping = subtree_descendants_rows(&tree, &[25_000, 0]).unwrap();
        assert_eq!(overlapping.len(), n);
        let mut overlap_seen = vec![false; n];
        for &row in &overlapping {
            assert!(!overlap_seen[row as usize]);
            overlap_seen[row as usize] = true;
        }
        assert!(overlap_seen.iter().all(|&flag| flag));

        assert_eq!(
            subtree_descendants_rows(&tree, &[0, n as u32]),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: n as u32,
                node_count: n
            })
        );
        assert_eq!(
            subtree_descendants_rows(&tree, &[]).unwrap(),
            Vec::<u32>::new()
        );
    }

    #[test]
    fn session_50k_chain_delta_updates_only_leaf_subtree() {
        let n = 50_000usize;
        let mut cols = V2OwnedTreeColumns::initialized(n);
        let mut parent = vec![0i32; n];
        parent[0] = -1;
        for row in 1..n {
            parent[row] = (row - 1) as i32;
        }
        cols.parent_index = parent;
        cols.external_node_id = (0..n as u32).map(|row| row + 1_000).collect();

        let mut session = V2Session::new();
        assert_eq!(
            session
                .set_full_tree(V2SessionInput {
                    columns: cols,
                    styles: vec![style_words(10.0)],
                    text_run_count: 0,
                })
                .unwrap(),
            1
        );
        assert_eq!(session.node_count(), n);
        assert_eq!(session.node_gen().len(), n);
        assert!(session.node_gen().iter().all(|&gen| gen == 1));
        assert_eq!(session.pending_touched(), &[(0, n as u32)]);

        let baseline_plan = session
            .relayout_begin(&[], 1000.0, 800.0, 0.0, 0.0)
            .expect("full tree relayout plan");
        assert_eq!(baseline_plan.touched_row_count, n as u32);
        assert_eq!(
            session.mark_relayout_complete(&baseline_plan).unwrap(),
            n as u32
        );
        assert_eq!(session.pending_touched(), &[] as &[(u32, u32)]);

        // 只改最深叶子固有尺寸：仅 leaf 的 node_gen 推进、touched 仅 leaf 的 [n-1, n)。
        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row((n - 1) as u32)
                        .with_intrinsic(5.0, 6.0)],
                    ..Default::default()
                })
                .unwrap(),
            2
        );
        assert_eq!(session.node_gen()[0], 1);
        assert_eq!(session.node_gen()[n - 1], 2);
        assert!(session.node_gen()[..n - 1].iter().all(|&gen| gen == 1));
        assert_eq!(
            session.pending_touched(),
            &[((n - 1) as u32, n as u32)]
        );
        let plan = session.relayout_begin(&[], 1000.0, 800.0, 0.0, 0.0).unwrap();
        assert_eq!(
            plan.touched_subtree_ranges,
            vec![((n - 1) as u32, n as u32)]
        );
        assert_eq!(
            plan.touched_rows().collect::<Vec<_>>(),
            vec![(n - 1) as u32]
        );
        assert_eq!(session.consume_touched(&plan).unwrap(), 1);
        assert_eq!(session.row_output_gen()[0], 1);
        assert_eq!(session.row_output_gen()[n - 1], 2);
    }

    #[test]
    fn state_hash_tracks_commits_and_error_display_trait() {
        let mut session = baseline_session();
        let hash0 = session.serialize_state_hash();
        let clone = session.clone();
        assert_eq!(clone.serialize_state_hash(), hash0);
        assert!(session == clone);

        assert_eq!(
            session
                .apply_delta(V2SessionDelta {
                    style_updates: vec![(1, style_words(55.0))],
                    ..Default::default()
                })
                .unwrap(),
            2
        );
        let hash1 = session.serialize_state_hash();
        assert_ne!(hash0, hash1);
        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(session.consume_touched(&plan).unwrap(), 2);
        let hash2 = session.serialize_state_hash();
        assert_ne!(hash1, hash2);

        let samples: Vec<V2SessionError> = vec![
            V2SessionError::Tree(V2TreeError::EmptyTree),
            V2SessionError::StyleDecode {
                style_id: 3,
                source: TypedStyleError::TooShort {
                    len: 4,
                    required: 128,
                },
            },
            V2SessionError::StyleUpdateOutOfRange {
                style_id: 9,
                style_count: 3,
            },
            V2SessionError::TooManyStyles { count: 7 },
            V2SessionError::TextRunIdOutOfRange {
                node: 1,
                text_run_id: 5,
                text_run_count: 4,
            },
            V2SessionError::RowOutOfRange {
                row: 8,
                node_count: 4,
            },
            V2SessionError::UnknownExternalNodeId {
                external_node_id: 42,
            },
            V2SessionError::AmbiguousExternalNodeId {
                external_node_id: 43,
            },
            V2SessionError::RemoveRowHasChildren { row: 1, child: 2 },
            V2SessionError::InvalidViewport {
                width: 0.0,
                height: 600.0,
            },
            V2SessionError::InvalidScroll {
                x: 0.0,
                y: f32::INFINITY,
            },
            V2SessionError::StaleRelayoutPlan {
                plan_generation: 1,
                session_generation: 2,
            },
            V2SessionError::InvalidRelayoutRange {
                start: 2,
                end: 9,
                node_count: 4,
            },
        ];
        for error in &samples {
            let text = error.to_string();
            assert!(!text.is_empty());
            assert_eq!(&error.clone(), error);
            assert!(!format!("{error:?}").is_empty());
            let dyn_error: &dyn std::error::Error = error;
            assert_eq!(dyn_error.to_string(), text);
        }
        assert!(samples[1].to_string().contains("style 3"));
        assert!(samples[5].to_string().contains("8"));
        assert!(samples[6].to_string().contains("42"));
        let converted: V2SessionError = V2TreeError::EmptyTree.into();
        assert_eq!(converted, V2SessionError::Tree(V2TreeError::EmptyTree));
    }

    #[test]
    fn replace_columns_keep_styles_reuses_style_table_and_updates_generations() {
        let styles = vec![style_words(100.0), style_words(50.0), style_words(25.0)];
        let mut session = V2Session::new();
        session
            .set_full_tree(V2SessionInput {
                columns: sample_columns(),
                styles,
                text_run_count: 3,
            })
            .unwrap();
        let style_words_before = session.style_raw_words_flat().to_vec();
        let style_gens_before = session.style_gen().to_vec();
        let node_gen_before = session.node_gen().to_vec();

        // 只改 row 2 的 style_id（2→0）：保留样式表与 style_gen，仅该行 node_gen 推进。
        let mut next = sample_columns();
        next.style_id[2] = 0;
        let generation = session
            .replace_columns_keep_styles(next.clone(), 3)
            .expect("columns-only update succeeds");
        assert_eq!(generation, 2);
        assert_eq!(session.columns().style_id, next.style_id);
        assert_eq!(session.style_raw_words_flat(), style_words_before.as_slice());
        assert_eq!(session.style_gen(), style_gens_before.as_slice());
        assert_eq!(session.node_gen()[0], node_gen_before[0]);
        assert_eq!(session.node_gen()[1], node_gen_before[1]);
        assert_eq!(session.node_gen()[2], node_gen_before[2] + 1);
        assert_eq!(session.node_gen()[3], node_gen_before[3]);

        // 失败原子性：文本 run 越界与非法父链拒绝且状态逐位不变。
        let hash_before = session.serialize_state_hash();
        let mut bad_run = next.clone();
        bad_run.text_run_id[3] = 9;
        let err = session.replace_columns_keep_styles(bad_run, 3).unwrap_err();
        assert!(matches!(err, V2SessionError::TextRunIdOutOfRange { node: 3, .. }));
        assert_eq!(session.serialize_state_hash(), hash_before);
        let mut bad_parent = next.clone();
        bad_parent.parent_index[2] = 2;
        let err = session.replace_columns_keep_styles(bad_parent, 3).unwrap_err();
        assert!(matches!(err, V2SessionError::Tree(_)));
        assert_eq!(session.serialize_state_hash(), hash_before);

        // 叶子行删除后的列替换同样更新树索引并保持样式表不变。
        let mut removed = next.clone();
        removed.parent_index.remove(2);
        removed.style_id.remove(2);
        removed.flags.remove(2);
        removed.text_run_id.remove(2);
        removed.intrinsic_w.remove(2);
        removed.intrinsic_h.remove(2);
        removed.col_span.remove(2);
        removed.row_span.remove(2);
        removed.external_node_id.remove(2);
        let generation = session.replace_columns_keep_styles(removed, 3).unwrap();
        assert_eq!(generation, 3);
        assert_eq!(session.node_count(), 3);
        assert_eq!(session.style_gen(), style_gens_before.as_slice());
        assert_eq!(session.style_raw_words_flat(), style_words_before.as_slice());
        assert_eq!(
            session.columns().external_node_id,
            vec![100, 101, 103],
            "row 3 shifts to row 2 after removing leaf row 2"
        );
    }

    fn style_table_of(session: &V2Session) -> Vec<Vec<u32>> {
        session
            .style_raw_words_flat()
            .chunks(TYPED_STYLE_STRIDE_WORDS)
            .map(|chunk| chunk.to_vec())
            .collect()
    }

    fn apply_patch_to_columns(columns: &mut V2OwnedTreeColumns, patch: &V2NodePatch) {
        let row = match patch.selector {
            V2RowSelector::Row(row) => row as usize,
            V2RowSelector::External(external) => columns
                .external_node_id
                .iter()
                .position(|&value| value == external)
                .expect("external id present in oracle columns"),
        };
        if let Some(value) = patch.style_id {
            columns.style_id[row] = value;
        }
        if let Some(value) = patch.flags {
            columns.flags[row] = value;
        }
        if let Some(value) = patch.text_run_id {
            columns.text_run_id[row] = value;
        }
        if let Some(value) = patch.intrinsic_w {
            columns.intrinsic_w[row] = value;
        }
        if let Some(value) = patch.intrinsic_h {
            columns.intrinsic_h[row] = value;
        }
        if let Some(value) = patch.col_span {
            columns.col_span[row] = value;
        }
        if let Some(value) = patch.row_span {
            columns.row_span[row] = value;
        }
    }

    #[test]
    fn apply_delta_patch_fast_path_matches_set_full_tree_oracle() {
        let mut session = baseline_session();
        let mut oracle = session.clone();
        let before_columns = session.columns().clone();
        let styles = style_table_of(&session);

        let delta = V2SessionDelta {
            node_patches: vec![
                V2NodePatch::at_external(103)
                    .with_intrinsic(33.0, 44.0)
                    .with_text_run_id(1)
                    .with_row_span(2),
                V2NodePatch::at_row(2)
                    .with_col_span(3)
                    .with_flags(V2NodeFlags::FIXED)
                    .with_style_id(0),
                // 同一行重复补丁：后者覆盖前者。
                V2NodePatch::at_row(2).with_col_span(1),
                // -0.0 与 +0.0 位模式不同：按列变化推进 node_gen（非负仍合法）。
                V2NodePatch::at_row(1).with_intrinsic_w(-0.0),
            ],
            ..Default::default()
        };
        assert_eq!(session.apply_delta(delta).unwrap(), 2);

        let mut expected_columns = before_columns;
        expected_columns.intrinsic_w[3] = 33.0;
        expected_columns.intrinsic_h[3] = 44.0;
        expected_columns.text_run_id[3] = 1;
        expected_columns.row_span[3] = 2;
        expected_columns.col_span[2] = 1;
        expected_columns.flags[2] = V2NodeFlags::FIXED;
        expected_columns.style_id[2] = 0;
        expected_columns.intrinsic_w[1] = -0.0;
        assert_eq!(
            oracle
                .set_full_tree(V2SessionInput {
                    columns: expected_columns.clone(),
                    styles,
                    text_run_count: 4,
                })
                .unwrap(),
            2
        );

        assert_eq!(session.columns(), &expected_columns);
        assert_eq!(session.node_gen(), &[1, 2, 2, 2]);
        assert_eq!(session.pending_touched(), oracle.pending_touched());
        assert_eq!(session.pending_touched(), &[(1, 4)]);
        assert_eq!(session.serialize_state_hash(), oracle.serialize_state_hash());
        assert_eq!(session.node_gen(), oracle.node_gen());
        assert_eq!(session.row_output_gen(), oracle.row_output_gen());
        assert_eq!(session.style_gen(), oracle.style_gen());
        assert_eq!(session.session_generation(), oracle.session_generation());

        let plan = session.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        let oracle_plan = oracle.relayout_begin(&[], 800.0, 600.0, 0.0, 0.0).unwrap();
        assert_eq!(plan.touched_subtree_ranges, oracle_plan.touched_subtree_ranges);
        assert_eq!(
            plan.touched_rows().collect::<Vec<_>>(),
            oracle_plan.touched_rows().collect::<Vec<_>>()
        );
        assert_eq!(plan.touched_rows().collect::<Vec<_>>(), vec![1, 3, 2]);
    }

    #[test]
    fn apply_delta_patch_fast_path_sequence_and_noop_match_oracle() {
        let mut session = baseline_session();
        let mut oracle = session.clone();
        let steps: Vec<V2SessionDelta> = vec![
            // no-op 补丁（值与原值相同）：代数推进，但 node_gen / pending_touched 不变。
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(1)
                    .with_style_id(1)
                    .with_intrinsic(0.0, 0.0)],
                ..Default::default()
            },
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(3).with_text_run_id(0)],
                ..Default::default()
            },
            V2SessionDelta {
                node_patches: vec![
                    V2NodePatch::at_row(3).with_flags(V2NodeFlags::HAS_TEXT | V2NodeFlags::FIXED),
                    V2NodePatch::at_row(2).with_intrinsic(7.0, 8.0),
                ],
                ..Default::default()
            },
            // 值等于原值（col_span 原本就是 2）：no-op，且不清空累积 pending。
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_external(102).with_col_span(2)],
                ..Default::default()
            },
            V2SessionDelta {
                node_patches: vec![V2NodePatch::at_row(2).with_col_span(3)],
                ..Default::default()
            },
        ];
        let mut expected_generation = 1u64;
        for (step, delta) in steps.into_iter().enumerate() {
            expected_generation += 1;
            let mut expected_columns = oracle.columns().clone();
            for patch in &delta.node_patches {
                apply_patch_to_columns(&mut expected_columns, patch);
            }
            let styles = style_table_of(&oracle);
            let text_run_count = oracle.text_run_count();
            assert_eq!(session.apply_delta(delta).unwrap(), expected_generation, "step {step}");
            assert_eq!(
                oracle
                    .set_full_tree(V2SessionInput {
                        columns: expected_columns,
                        styles,
                        text_run_count,
                    })
                    .unwrap(),
                expected_generation,
                "oracle step {step}"
            );
            assert_eq!(
                session.serialize_state_hash(),
                oracle.serialize_state_hash(),
                "fast path state hash must equal set_full_tree oracle at step {step}"
            );
            assert_eq!(session.columns(), oracle.columns(), "columns at step {step}");
            assert_eq!(session.node_gen(), oracle.node_gen(), "node_gen at step {step}");
            assert_eq!(
                session.pending_touched(),
                oracle.pending_touched(),
                "pending_touched at step {step}"
            );
            assert_eq!(
                session.row_output_gen(),
                oracle.row_output_gen(),
                "row_output_gen at step {step}"
            );
            assert_eq!(session.style_gen(), oracle.style_gen(), "style_gen at step {step}");
        }
        // 第 0/3 步 no-op 不推 node_gen；row 3 在步骤 1、2 各 +1，row 2 在步骤 2、4 各 +1。
        assert_eq!(session.node_gen(), &[1, 1, 3, 3]);
    }

    #[test]
    fn apply_delta_patch_fast_path_rolls_back_touched_rows_on_error() {
        let mut session = baseline_session();
        let before = session.clone();
        let hash = session.serialize_state_hash();

        // 同一笔里前两条合法补丁已写入候选，第三条非法 → 全部 touched 行按快照恢复。
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![
                    V2NodePatch::at_row(1).with_intrinsic(12.0, 13.0),
                    V2NodePatch::at_row(2).with_flags(V2NodeFlags::FIXED),
                    V2NodePatch::at_row(3).with_flags(1 << 12),
                ],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::UnknownFlags {
                        node: 3,
                        bits: 0x1000
                    })
                )
            },
        );

        // 同一行先后两次补丁（先合法后非法）：恢复到触及前快照（col_span 2）。
        assert_delta_rejected(
            &mut session,
            &before,
            hash,
            V2SessionDelta {
                node_patches: vec![
                    V2NodePatch::at_row(2).with_col_span(3),
                    V2NodePatch::at_row(2).with_col_span(0),
                ],
                ..Default::default()
            },
            |error| {
                matches!(
                    error,
                    V2SessionError::Tree(V2TreeError::InvalidSpan {
                        node: 2,
                        col_span: 0,
                        row_span: 1
                    })
                )
            },
        );

        // 错误顺序与通用路径一致：validate_and_build（行号升序的 style_id 校验）先于
        // text_run_id 校验，行号小的 text_run_id 越界不掩盖行号大的 style_id 越界。
        let style_and_text_delta = V2SessionDelta {
            node_patches: vec![
                V2NodePatch::at_row(1).with_text_run_id(9),
                V2NodePatch::at_row(2).with_style_id(99),
            ],
            ..Default::default()
        };
        assert_delta_rejected(&mut session, &before, hash, style_and_text_delta, |error| {
            matches!(
                error,
                V2SessionError::Tree(V2TreeError::StyleIdOutOfRange {
                    node: 2,
                    style_id: 99,
                    style_count: 3
                })
            )
        });
        let mut oracle_columns = before.columns().clone();
        oracle_columns.text_run_id[1] = 9;
        oracle_columns.style_id[2] = 99;
        let mut oracle = before.clone();
        let oracle_error = oracle
            .apply_delta(V2SessionDelta {
                replace_tree: Some(oracle_columns),
                ..Default::default()
            })
            .unwrap_err();
        assert!(matches!(
            oracle_error,
            V2SessionError::Tree(V2TreeError::StyleIdOutOfRange {
                node: 2,
                style_id: 99,
                style_count: 3
            })
        ));

        assert_eq!(session.session_generation(), 1);
        assert_eq!(session.serialize_state_hash(), hash);
        assert!(session == before);
    }

    // -----------------------------------------------------------------
    // M126: deterministic delta-state fuzz vs set_full_tree oracle
    // -----------------------------------------------------------------

    struct M126SessionRng {
        state: u64,
    }

    impl M126SessionRng {
        fn new(seed: u64) -> Self {
            Self {
                state: (seed ^ 0x9E37_79B9_7F4A_7C15).max(1),
            }
        }

        fn next_u64(&mut self) -> u64 {
            let mut x = self.state;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.state = x;
            x
        }

        fn below(&mut self, bound: u32) -> u32 {
            if bound <= 1 {
                0
            } else {
                (self.next_u64() % u64::from(bound)) as u32
            }
        }

        fn chance(&mut self, numerator: u32, denominator: u32) -> bool {
            self.below(denominator) < numerator
        }
    }

    #[derive(Clone)]
    struct M126SessionShadow {
        columns: V2OwnedTreeColumns,
        styles: Vec<Vec<u32>>,
        text_run_count: u32,
        next_external: u32,
    }

    fn m126_shadow_initial() -> M126SessionShadow {
        M126SessionShadow {
            columns: sample_columns(),
            styles: vec![style_words(100.0), style_words(50.0), style_words(10.0)],
            text_run_count: 4,
            next_external: 1000,
        }
    }

    fn m126_shadow_resolve(columns: &V2OwnedTreeColumns, selector: V2RowSelector) -> usize {
        match selector {
            V2RowSelector::Row(row) => row as usize,
            V2RowSelector::External(external) => columns
                .external_node_id
                .iter()
                .position(|&value| value == external)
                .expect("shadow external selector present"),
        }
    }

    fn m126_shadow_apply_patch(columns: &mut V2OwnedTreeColumns, patch: &V2NodePatch) {
        let row = m126_shadow_resolve(columns, patch.selector);
        if let Some(value) = patch.parent_index {
            columns.parent_index[row] = value;
        }
        if let Some(value) = patch.style_id {
            columns.style_id[row] = value;
        }
        if let Some(value) = patch.flags {
            columns.flags[row] = value;
        }
        if let Some(value) = patch.text_run_id {
            columns.text_run_id[row] = value;
        }
        if let Some(value) = patch.intrinsic_w {
            columns.intrinsic_w[row] = value;
        }
        if let Some(value) = patch.intrinsic_h {
            columns.intrinsic_h[row] = value;
        }
        if let Some(value) = patch.col_span {
            columns.col_span[row] = value;
        }
        if let Some(value) = patch.row_span {
            columns.row_span[row] = value;
        }
        if let Some(value) = patch.external_node_id {
            columns.external_node_id[row] = value;
        }
    }

    fn m126_shadow_leaves(columns: &V2OwnedTreeColumns) -> Vec<usize> {
        let n = columns.parent_index.len();
        let mut has_child = vec![false; n];
        for &parent in columns.parent_index.iter() {
            if parent >= 0 && (parent as usize) < n {
                has_child[parent as usize] = true;
            }
        }
        (1..n).filter(|&row| !has_child[row]).collect()
    }

    fn m126_shadow_remove(columns: &mut V2OwnedTreeColumns, rows: &[usize]) {
        let n = columns.parent_index.len();
        let mut remove = vec![false; n];
        for &row in rows {
            remove[row] = true;
        }
        let kept: Vec<usize> = (0..n).filter(|&row| !remove[row]).collect();
        let mut remap = vec![u32::MAX; n];
        for (new_row, &old_row) in kept.iter().enumerate() {
            remap[old_row] = new_row as u32;
        }
        let mut out = V2OwnedTreeColumns::initialized(kept.len());
        for (new_row, &old_row) in kept.iter().enumerate() {
            let parent = columns.parent_index[old_row];
            out.parent_index[new_row] = if parent >= 0 {
                remap[parent as usize] as i32
            } else {
                -1
            };
            out.style_id[new_row] = columns.style_id[old_row];
            out.flags[new_row] = columns.flags[old_row];
            out.text_run_id[new_row] = columns.text_run_id[old_row];
            out.intrinsic_w[new_row] = columns.intrinsic_w[old_row];
            out.intrinsic_h[new_row] = columns.intrinsic_h[old_row];
            out.col_span[new_row] = columns.col_span[old_row];
            out.row_span[new_row] = columns.row_span[old_row];
            out.external_node_id[new_row] = columns.external_node_id[old_row];
        }
        *columns = out;
    }

    fn m126_session_flags(rng: &mut M126SessionRng, text_run_count: u32) -> (u32, Option<u32>) {
        const CHOICES: [u32; 8] = [
            0,
            V2NodeFlags::HAS_TEXT,
            V2NodeFlags::DISPLAY_NONE,
            V2NodeFlags::FIXED,
            V2NodeFlags::ABSOLUTE,
            V2NodeFlags::TRANSFORM_CB,
            V2NodeFlags::HAS_TEXT | V2NodeFlags::FIXED,
            V2NodeFlags::STICKY,
        ];
        let flags = CHOICES[rng.below(CHOICES.len() as u32) as usize];
        let run = if flags & V2NodeFlags::HAS_TEXT != 0 {
            Some(rng.below(text_run_count.max(1)))
        } else {
            None
        };
        (flags, run)
    }

    fn m126_valid_basic_patch(
        shadow: &M126SessionShadow,
        rng: &mut M126SessionRng,
    ) -> V2NodePatch {
        let n = shadow.columns.parent_index.len() as u32;
        let style_count = shadow.styles.len() as u32;
        let run_count = shadow.text_run_count;
        let row = rng.below(n);
        let patch = if rng.chance(1, 3) {
            V2NodePatch::at_external(shadow.columns.external_node_id[row as usize])
        } else {
            V2NodePatch::at_row(row)
        };
        match rng.below(7) {
            0 => patch.with_style_id(rng.below(style_count)),
            1 => {
                let (flags, run) = m126_session_flags(rng, run_count);
                let mut value = patch.with_flags(flags);
                if let Some(run) = run {
                    value = value.with_text_run_id(run);
                }
                value
            }
            2 => patch.with_text_run_id(if rng.chance(1, 3) {
                NONE_TEXT_RUN
            } else {
                rng.below(run_count)
            }),
            3 => {
                let choices = [0.0f32, 5.0, 12.5, 33.5, -0.0];
                patch.with_intrinsic(
                    choices[rng.below(choices.len() as u32) as usize],
                    choices[rng.below(choices.len() as u32) as usize],
                )
            }
            4 => patch
                .with_col_span(1 + rng.below(3) as u16)
                .with_row_span(1 + rng.below(3) as u16),
            5 => patch.with_flags(
                [0u32, V2NodeFlags::DISPLAY_NONE, V2NodeFlags::FIXED, V2NodeFlags::TRANSFORM_CB]
                    [rng.below(4) as usize],
            ),
            _ => patch
                .with_style_id(rng.below(style_count))
                .with_intrinsic(
                    (rng.below(4) as f32) * 5.0,
                    (rng.below(4) as f32) * 4.0,
                ),
        }
    }

    fn m126_append_shadow_row(
        temp: &mut M126SessionShadow,
        row: &V2NewRow,
    ) {
        temp.columns.parent_index.push(row.parent_index);
        temp.columns.style_id.push(row.style_id);
        temp.columns.flags.push(row.flags);
        temp.columns.text_run_id.push(row.text_run_id);
        temp.columns.intrinsic_w.push(row.intrinsic_w);
        temp.columns.intrinsic_h.push(row.intrinsic_h);
        temp.columns.col_span.push(row.col_span);
        temp.columns.row_span.push(row.row_span);
        temp.columns.external_node_id.push(row.external_node_id);
    }

    fn m126_gen_valid_delta(
        base: &M126SessionShadow,
        rng: &mut M126SessionRng,
    ) -> (V2SessionDelta, M126SessionShadow) {
        let mut temp = base.clone();
        let mut delta = V2SessionDelta::default();
        match rng.below(7) {
            0 => {
                let count = 1 + rng.below(3) as usize;
                for _ in 0..count {
                    let patch = m126_valid_basic_patch(&temp, rng);
                    m126_shadow_apply_patch(&mut temp.columns, &patch);
                    delta.node_patches.push(patch);
                }
            }
            1 => {
                let row = rng.below(temp.columns.parent_index.len() as u32);
                let patch = if row > 0 && rng.chance(1, 2) {
                    V2NodePatch::at_row(row).with_parent_index(rng.below(row) as i32)
                } else {
                    let external = temp.next_external;
                    temp.next_external += 1;
                    let mut value = V2NodePatch::at_row(row).with_external_node_id(external);
                    if rng.chance(1, 2) {
                        value = value.with_style_id(rng.below(temp.styles.len() as u32));
                    }
                    value
                };
                m126_shadow_apply_patch(&mut temp.columns, &patch);
                delta.node_patches.push(patch);
            }
            2 => {
                let count = 1 + rng.below(2) as usize;
                for _ in 0..count {
                    let id = if rng.chance(1, 3) {
                        let id = temp.styles.len() as u32;
                        temp.styles.push(style_words(10.0 + rng.below(10) as f32 * 7.5));
                        id
                    } else {
                        let id = rng.below(temp.styles.len() as u32);
                        temp.styles[id as usize] = style_words(10.0 + rng.below(10) as f32 * 7.5);
                        id
                    };
                    delta.style_updates.push((id, temp.styles[id as usize].clone()));
                }
            }
            3 => {
                let count = 1 + rng.below(2) as usize;
                for _ in 0..count {
                    let n_before = temp.columns.parent_index.len() as u32;
                    let parent = rng.below(n_before) as i32;
                    let style = rng.below(temp.styles.len() as u32);
                    let (flags, run) = m126_session_flags(rng, temp.text_run_count);
                    let mut row = V2NewRow::child(parent, temp.next_external)
                        .with_style_id(style)
                        .with_flags(flags)
                        .with_intrinsic((rng.below(4) as f32) * 4.0, (rng.below(4) as f32) * 3.0)
                        .with_spans(1 + rng.below(3) as u16, 1 + rng.below(2) as u16);
                    temp.next_external += 1;
                    if let Some(run) = run {
                        row = row.with_text_run_id(run);
                    }
                    m126_append_shadow_row(&mut temp, &row);
                    delta.append_rows.push(row);
                }
                if rng.chance(1, 3) {
                    temp.text_run_count += 1;
                    delta.text_run_count = Some(temp.text_run_count);
                }
            }
            4 => {
                let leaves = m126_shadow_leaves(&temp.columns);
                if leaves.is_empty() {
                    let patch = m126_valid_basic_patch(&temp, rng);
                    m126_shadow_apply_patch(&mut temp.columns, &patch);
                    delta.node_patches.push(patch);
                } else {
                    let first = leaves[rng.below(leaves.len() as u32) as usize];
                    let mut picked = vec![first];
                    if leaves.len() > 1 && rng.chance(1, 2) {
                        let second = leaves[rng.below(leaves.len() as u32) as usize];
                        if second != first {
                            picked.push(second);
                        }
                    }
                    for &row in &picked {
                        if rng.chance(1, 2) {
                            delta.remove_rows.push(V2RowSelector::Row(row as u32));
                        } else {
                            delta
                                .remove_rows
                                .push(V2RowSelector::External(temp.columns.external_node_id[row]));
                        }
                    }
                    m126_shadow_remove(&mut temp.columns, &picked);
                }
            }
            5 => {
                let patch_count = 1 + rng.below(2) as usize;
                for _ in 0..patch_count {
                    let patch = m126_valid_basic_patch(&temp, rng);
                    m126_shadow_apply_patch(&mut temp.columns, &patch);
                    delta.node_patches.push(patch);
                }
                if rng.chance(1, 2) {
                    let n_before = temp.columns.parent_index.len() as u32;
                    let parent = rng.below(n_before) as i32;
                    let style = rng.below(temp.styles.len() as u32);
                    let (flags, run) = m126_session_flags(rng, temp.text_run_count);
                    let mut row = V2NewRow::child(parent, temp.next_external)
                        .with_style_id(style)
                        .with_flags(flags);
                    temp.next_external += 1;
                    if let Some(run) = run {
                        row = row.with_text_run_id(run);
                    }
                    m126_append_shadow_row(&mut temp, &row);
                    delta.append_rows.push(row);
                }
                let style_id = rng.below(temp.styles.len() as u32);
                temp.styles[style_id as usize] = style_words(15.0 + rng.below(8) as f32 * 5.0);
                delta
                    .style_updates
                    .push((style_id, temp.styles[style_id as usize].clone()));
                if rng.chance(1, 3) {
                    temp.text_run_count += 1;
                    delta.text_run_count = Some(temp.text_run_count);
                }
            }
            _ => {
                let mut columns = temp.columns.clone();
                let row = rng.below(columns.parent_index.len() as u32) as usize;
                match rng.below(4) {
                    0 => columns.style_id[row] = rng.below(temp.styles.len() as u32),
                    1 => {
                        let (flags, run) = m126_session_flags(rng, temp.text_run_count);
                        columns.flags[row] = flags;
                        if let Some(run) = run {
                            columns.text_run_id[row] = run;
                        }
                    }
                    2 => {
                        columns.intrinsic_w[row] = (rng.below(4) as f32) * 4.0;
                        columns.intrinsic_h[row] = (rng.below(4) as f32) * 3.0;
                    }
                    _ => {
                        if row > 0 {
                            columns.parent_index[row] = rng.below(row as u32) as i32;
                        } else {
                            columns.col_span[row] = 1 + rng.below(2) as u16;
                        }
                    }
                }
                delta.replace_tree = Some(columns.clone());
                temp.columns = columns;
            }
        }
        (delta, temp)
    }

    fn m126_gen_invalid_delta(
        shadow: &M126SessionShadow,
        rng: &mut M126SessionRng,
    ) -> (V2SessionDelta, &'static str) {
        let n = shadow.columns.parent_index.len() as u32;
        let style_count = shadow.styles.len() as u32;
        let run_count = shadow.text_run_count;
        let fresh_external = shadow.next_external;
        match rng.below(27) {
            0 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(n)],
                    ..Default::default()
                },
                "patch row out of range",
            ),
            1 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_external(999_999_999)],
                    ..Default::default()
                },
                "patch external unknown",
            ),
            2 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0).with_style_id(style_count)],
                    ..Default::default()
                },
                "patch style out of range",
            ),
            3 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0).with_flags(1 << 20)],
                    ..Default::default()
                },
                "patch unknown flags",
            ),
            4 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0).with_intrinsic(-1.0, 0.0)],
                    ..Default::default()
                },
                "patch negative intrinsic",
            ),
            5 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0)
                        .with_intrinsic(f32::NAN, 0.0)],
                    ..Default::default()
                },
                "patch NaN intrinsic",
            ),
            6 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0).with_col_span(0)],
                    ..Default::default()
                },
                "patch zero span",
            ),
            7 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0).with_text_run_id(run_count)],
                    ..Default::default()
                },
                "patch text run out of range",
            ),
            8 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0)
                        .with_parent_index(n as i32 + 5)],
                    ..Default::default()
                },
                "patch parent out of range",
            ),
            9 => {
                let row = if n > 1 { 1u32 } else { 0u32 };
                (
                    V2SessionDelta {
                        node_patches: vec![V2NodePatch::at_row(row)
                            .with_parent_index(row as i32)],
                        ..Default::default()
                    },
                    "patch self cycle",
                )
            }
            10 => (
                V2SessionDelta {
                    append_rows: vec![V2NewRow::child(0, shadow.columns.external_node_id[0])],
                    ..Default::default()
                },
                "append duplicate external",
            ),
            11 => (
                V2SessionDelta {
                    append_rows: vec![V2NewRow::child(0, fresh_external)
                        .with_style_id(style_count)],
                    ..Default::default()
                },
                "append style out of range",
            ),
            12 => (
                V2SessionDelta {
                    append_rows: vec![V2NewRow::child(0, fresh_external).with_flags(1 << 20)],
                    ..Default::default()
                },
                "append unknown flags",
            ),
            13 => (
                V2SessionDelta {
                    append_rows: vec![V2NewRow::child(9999, fresh_external)],
                    ..Default::default()
                },
                "append parent out of range",
            ),
            14 => (
                V2SessionDelta {
                    append_rows: vec![V2NewRow::child(0, fresh_external).with_spans(0, 1)],
                    ..Default::default()
                },
                "append zero span",
            ),
            15 => (
                V2SessionDelta {
                    append_rows: vec![V2NewRow::child(0, fresh_external)
                        .with_text_run_id(run_count)],
                    ..Default::default()
                },
                "append text run out of range",
            ),
            16 => (
                V2SessionDelta {
                    remove_rows: vec![V2RowSelector::Row(n)],
                    ..Default::default()
                },
                "remove row out of range",
            ),
            17 => (
                V2SessionDelta {
                    remove_rows: vec![V2RowSelector::External(999_999_999)],
                    ..Default::default()
                },
                "remove external unknown",
            ),
            18 => {
                let mut internal: Option<u32> = None;
                for &parent in shadow.columns.parent_index.iter() {
                    if parent >= 0 && (parent as usize) < n as usize {
                        internal = Some(parent as u32);
                        break;
                    }
                }
                let row = internal.unwrap_or(0);
                (
                    V2SessionDelta {
                        remove_rows: vec![V2RowSelector::Row(row)],
                        ..Default::default()
                    },
                    "remove root or non-leaf",
                )
            }
            19 => {
                let mut bad = style_words(10.0);
                bad[TYPED_STYLE_WORD_RESERVED_0] = 7;
                (
                    V2SessionDelta {
                        style_updates: vec![(0, bad)],
                        ..Default::default()
                    },
                    "style update invalid word",
                )
            }
            20 => (
                V2SessionDelta {
                    style_updates: vec![(style_count + 3, style_words(10.0))],
                    ..Default::default()
                },
                "style update out of range",
            ),
            21 => {
                let mut columns = shadow.columns.clone();
                columns.parent_index.pop();
                (
                    V2SessionDelta {
                        replace_tree: Some(columns),
                        ..Default::default()
                    },
                    "replace tree length mismatch",
                )
            }
            22 => {
                if n > 1 {
                    let mut columns = shadow.columns.clone();
                    columns.external_node_id[1] = columns.external_node_id[0];
                    (
                        V2SessionDelta {
                            replace_tree: Some(columns),
                            ..Default::default()
                        },
                        "replace tree duplicate external",
                    )
                } else {
                    let mut bad = style_words(10.0);
                    bad[TYPED_STYLE_WORD_RESERVED_0] = 9;
                    (
                        V2SessionDelta {
                            style_updates: vec![(0, bad)],
                            ..Default::default()
                        },
                        "style update invalid word fallback",
                    )
                }
            }
            23 => {
                if shadow
                    .columns
                    .text_run_id
                    .iter()
                    .any(|&run| run != NONE_TEXT_RUN)
                {
                    (
                        V2SessionDelta {
                            text_run_count: Some(0),
                            ..Default::default()
                        },
                        "text run count shrink below refs",
                    )
                } else {
                    (
                        V2SessionDelta {
                            node_patches: vec![V2NodePatch::at_row(0).with_style_id(style_count)],
                            ..Default::default()
                        },
                        "patch style out of range fallback",
                    )
                }
            }
            24 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0).with_style_id(0)],
                    append_rows: vec![V2NewRow::child(0, shadow.columns.external_node_id[0])],
                    ..Default::default()
                },
                "multi-op valid patch + invalid append",
            ),
            25 => (
                V2SessionDelta {
                    node_patches: vec![V2NodePatch::at_row(0)
                        .with_flags(V2NodeFlags::HAS_TEXT)
                        .with_text_run_id(run_count)],
                    ..Default::default()
                },
                "patch out-of-range text run with HAS_TEXT",
            ),
            _ => {
                // Default branch: append with duplicate style + duplicate external.
                let mut rows = vec![
                    V2NewRow::child(0, shadow.columns.external_node_id[0]).with_style_id(style_count),
                ];
                rows[0].flags = 1 << 20;
                (
                    V2SessionDelta {
                        append_rows: rows,
                        ..Default::default()
                    },
                    "append duplicate ext/style/flags",
                )
            }
        }
    }

    fn m126_assert_session_parity(session: &V2Session, oracle: &V2Session, what: &str) {
        assert_eq!(session.columns(), oracle.columns(), "{what}: columns");
        assert_eq!(session.node_gen(), oracle.node_gen(), "{what}: node_gen");
        assert_eq!(session.style_gen(), oracle.style_gen(), "{what}: style_gen");
        assert_eq!(
            session.row_output_gen(),
            oracle.row_output_gen(),
            "{what}: row_output_gen"
        );
        assert_eq!(
            session.pending_touched(),
            oracle.pending_touched(),
            "{what}: pending_touched"
        );
        assert_eq!(
            session.session_generation(),
            oracle.session_generation(),
            "{what}: generation"
        );
        assert_eq!(
            session.text_run_count(),
            oracle.text_run_count(),
            "{what}: text_run_count"
        );
        assert_eq!(
            session.serialize_state_hash(),
            oracle.serialize_state_hash(),
            "{what}: state hash"
        );
        assert!(session == oracle, "{what}: full session state");
    }

    #[test]
    fn m126_apply_delta_duplicate_style_upserts_coalesce_generation_like_full_oracle() {
        let mut session = baseline_session();
        let before = session.clone();
        let delta = V2SessionDelta {
            style_updates: vec![(1, style_words(30.0)), (1, style_words(70.0))],
            ..Default::default()
        };
        let generation = session.apply_delta(delta).unwrap();
        let mut oracle = before.clone();
        let mut oracle_styles = style_table_of(&before);
        oracle_styles[1] = style_words(70.0);
        oracle
            .set_full_tree(V2SessionInput {
                columns: before.columns().clone(),
                styles: oracle_styles,
                text_run_count: before.text_run_count(),
            })
            .unwrap();
        assert_eq!(session.style_gen(), oracle.style_gen());
        assert_eq!(session.style_gen()[1], before.style_gen()[1] + 1);
        assert_eq!(generation, oracle.session_generation());
        assert_eq!(session.serialize_state_hash(), oracle.serialize_state_hash());
        assert_eq!(session.columns(), oracle.columns());
        assert_eq!(session.node_gen(), oracle.node_gen());
        assert_eq!(session.row_output_gen(), oracle.row_output_gen());
        assert_eq!(session.pending_touched(), oracle.pending_touched());

        // Final content equal to the committed record (A -> B -> A): no generation bump.
        let before2 = session.clone();
        let committed = style_table_of(&before2)[1].clone();
        let delta2 = V2SessionDelta {
            style_updates: vec![(1, style_words(30.0)), (1, committed.clone())],
            ..Default::default()
        };
        session.apply_delta(delta2).unwrap();
        let mut oracle2 = before2.clone();
        let mut oracle_styles2 = style_table_of(&before2);
        oracle_styles2[1] = committed;
        oracle2
            .set_full_tree(V2SessionInput {
                columns: before2.columns().clone(),
                styles: oracle_styles2,
                text_run_count: before2.text_run_count(),
            })
            .unwrap();
        assert_eq!(session.style_gen(), oracle2.style_gen());
        assert_eq!(session.style_gen()[1], before2.style_gen()[1]);
        assert_eq!(session.serialize_state_hash(), oracle2.serialize_state_hash());

        // Appending a style and updating it again in one delta still yields generation 1.
        let before3 = session.clone();
        let delta3 = V2SessionDelta {
            style_updates: vec![(3, style_words(20.0)), (3, style_words(40.0))],
            ..Default::default()
        };
        session.apply_delta(delta3).unwrap();
        let mut oracle3 = before3.clone();
        let mut oracle_styles3 = style_table_of(&before3);
        oracle_styles3.push(style_words(40.0));
        oracle3
            .set_full_tree(V2SessionInput {
                columns: before3.columns().clone(),
                styles: oracle_styles3,
                text_run_count: before3.text_run_count(),
            })
            .unwrap();
        assert_eq!(session.style_gen(), oracle3.style_gen());
        assert_eq!(session.style_gen()[3], 1);
        assert_eq!(session.serialize_state_hash(), oracle3.serialize_state_hash());
    }

    #[test]
    fn m126_fuzz_delta_state_matches_set_full_tree_oracle() {
        const SEEDS: [u64; 4] = [0x1264_0001, 0x1264_0002, 0x1264_00A5, 0x1264_BEEF];
        for &seed in &SEEDS {
            let mut rng = M126SessionRng::new(seed);
            let mut session = baseline_session();
            let mut shadow = m126_shadow_initial();
            let mut last_oracle: Option<V2Session> = None;
            for step in 0..80u32 {
                let what = format!("session seed {seed:#x} step {step}");
                if rng.chance(7, 10) {
                    let (delta, next_shadow) = m126_gen_valid_delta(&shadow, &mut rng);
                    let before = session.clone();
                    let generation = session
                        .apply_delta(delta)
                        .unwrap_or_else(|error| panic!("{what}: valid delta rejected: {error:?}"));
                    assert_eq!(
                        generation,
                        before.session_generation() + 1,
                        "{what}: generation bump"
                    );
                    let mut oracle = before.clone();
                    oracle
                        .set_full_tree(V2SessionInput {
                            columns: next_shadow.columns.clone(),
                            styles: next_shadow.styles.clone(),
                            text_run_count: next_shadow.text_run_count,
                        })
                        .expect("oracle set_full_tree");
                    shadow = next_shadow;
                    m126_assert_session_parity(&session, &oracle, &what);
                    if step % 5 == 0 && session.node_count() > 0 {
                        let plan = session
                            .relayout_begin(&[], 800.0, 600.0, 0.0, 0.0)
                            .expect("session plan");
                        let oracle_plan = oracle
                            .relayout_begin(&[], 800.0, 600.0, 0.0, 0.0)
                            .expect("oracle plan");
                        assert_eq!(
                            plan.touched_subtree_ranges, oracle_plan.touched_subtree_ranges,
                            "{what}: touched ranges"
                        );
                        assert_eq!(
                            plan.touched_rows().collect::<Vec<_>>(),
                            oracle_plan.touched_rows().collect::<Vec<_>>(),
                            "{what}: touched rows"
                        );
                        assert_eq!(
                            session.mark_relayout_complete(&plan).unwrap(),
                            oracle.mark_relayout_complete(&oracle_plan).unwrap(),
                            "{what}: bumped rows"
                        );
                        assert_eq!(
                            session.row_output_gen(),
                            oracle.row_output_gen(),
                            "{what}: row_output_gen after relayout"
                        );
                        assert_eq!(
                            session.pending_touched(),
                            oracle.pending_touched(),
                            "{what}: pending_touched after relayout"
                        );
                    }
                    last_oracle = Some(oracle);
                } else {
                    let before = session.clone();
                    let hash = session.serialize_state_hash();
                    let (delta, label) = m126_gen_invalid_delta(&shadow, &mut rng);
                    match session.apply_delta(delta) {
                        Err(_) => {}
                        Ok(generation) => panic!(
                            "{what}: invalid op `{label}` unexpectedly succeeded ({generation})"
                        ),
                    }
                    assert!(
                        session == before,
                        "{what}: invalid op `{label}` mutated session"
                    );
                    assert_eq!(
                        session.serialize_state_hash(),
                        hash,
                        "{what}: invalid op `{label}` changed state hash"
                    );
                }
            }
            if let Some(oracle) = last_oracle {
                m126_assert_session_parity(&session, &oracle, &format!("seed {seed:#x} final"));
            }
        }
    }
}

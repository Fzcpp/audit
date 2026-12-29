// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! ABI v2 节点列（SoA 列 + children CSR）输入校验与 touched 子树范围。
//!
//! 对应 `docs/ARCHITECTURE-NO-COMPROMISE.md` §3.3.1（节点列：`parent_index` / `children_csr` /
//! `style_id` / `flags` / `text_run_id` / `intrinsic_w/h` / `col_span` / `row_span` /
//! `external_node_id`）与 §3.3.2（dirty/touched 范围：行号表 + 子树 `[start, end)` 区间，
//! 宿主只重传/重画 touched 行），以及增量语义里按子树区间复用子树缓存的需要。
//!
//! 设计约束：
//! - 纯 Rust、无 wasm/DOM 依赖，供后续 ABI v2 session 的 `set_tree` / `apply_delta` 调用。
//! - 所有图遍历（父链环检测、DFS 前序、子树大小累加）都用显式 `Vec` 栈迭代实现，绝不对
//!   不可信输入递归；200,000 层深链与任意环图都不会栈溢出或死循环。
//! - 索引任何列之前先校验全部 9 列长度都等于 `parent_index.len()`；越界输入只返回
//!   [`V2TreeError`]，[`validate_and_build`] 自身永不 panic。
//! - 行号（row）= ABI v2 节点列行号（`node_index`）；前序位置（preorder position）= 从根
//!   （森林按根行号升序）出发、每个节点按子行号升序 DFS 得到的 `0..node_count` 排列。
//!   touched 区间一律用前序位置 `[start, end)` 表示。
//!
//! 经 `v2_session` / `v2_abi` 与 wasm `air_layout_*` 导出面使用；模块级
//! `allow(dead_code)` 保留给尚未接线的辅助（与 `style::typed_style_v2` 同惯例）。
#![allow(dead_code)]

use crate::fx_hash::FxHashMap;
use std::fmt;

/// ABI v2 节点列 `flags`（u32）位分配（`docs/ARCHITECTURE-NO-COMPROMISE.md` §3.3.1）。
///
/// | bit | 常量 | 含义 |
/// | ---: | --- | --- |
/// | 0 | `HAS_TEXT` | 节点带文本（`text_run_id` 有效） |
/// | 1 | `DISPLAY_NONE` | `display:none` 子树不参与布局 |
/// | 2 | `FIXED` | `position:fixed` |
/// | 3 | `ABSOLUTE` | `position:absolute` |
/// | 4 | `STICKY` | `position:sticky` |
/// | 5 | `PSEUDO_BEFORE` | 伪元素 kind 位：`::before` |
/// | 6 | `PSEUDO_AFTER` | 伪元素 kind 位：`::after` |
/// | 7 | `FIRST_LINE` | 带 `::first-line` 样式 |
/// | 8 | `TRANSFORM_CB` | transform 建立包含块（fixed 后代相对它定位） |
/// | 9 | `REPLACED_INTRINSIC` | replaced 元素带固有尺寸 |
/// | 10 | `HAS_ORDER` | 带显式 `order` 存在位 |
///
/// bit 11..31 为保留位；校验时任何保留位置位 → [`V2TreeError::UnknownFlags`]。
pub struct V2NodeFlags;

impl V2NodeFlags {
    pub const HAS_TEXT: u32 = 1 << 0;
    pub const DISPLAY_NONE: u32 = 1 << 1;
    pub const FIXED: u32 = 1 << 2;
    pub const ABSOLUTE: u32 = 1 << 3;
    pub const STICKY: u32 = 1 << 4;
    pub const PSEUDO_BEFORE: u32 = 1 << 5;
    pub const PSEUDO_AFTER: u32 = 1 << 6;
    pub const FIRST_LINE: u32 = 1 << 7;
    pub const TRANSFORM_CB: u32 = 1 << 8;
    pub const REPLACED_INTRINSIC: u32 = 1 << 9;
    pub const HAS_ORDER: u32 = 1 << 10;

    /// 伪元素 kind 占用的两位（`PSEUDO_BEFORE` | `PSEUDO_AFTER`）。
    pub const PSEUDO_KIND_MASK: u32 = Self::PSEUDO_BEFORE | Self::PSEUDO_AFTER;

    /// 全部合法位（bit 0..=10，即 `0x07FF`）。
    pub const KNOWN_MASK: u32 = Self::HAS_TEXT
        | Self::DISPLAY_NONE
        | Self::FIXED
        | Self::ABSOLUTE
        | Self::STICKY
        | Self::PSEUDO_BEFORE
        | Self::PSEUDO_AFTER
        | Self::FIRST_LINE
        | Self::TRANSFORM_CB
        | Self::REPLACED_INTRINSIC
        | Self::HAS_ORDER;

    /// `bits` 是否只含已知位。
    pub const fn is_known(bits: u32) -> bool {
        bits & !Self::KNOWN_MASK == 0
    }

    /// `bits` 中超出 [`Self::KNOWN_MASK`] 的未知位。
    pub const fn unknown_bits(bits: u32) -> u32 {
        bits & !Self::KNOWN_MASK
    }

    /// `bits` 是否置位了 `flag`（`flag` 应为单个已知位常量）。
    pub const fn has(bits: u32, flag: u32) -> bool {
        bits & flag != 0
    }

    /// 伪元素 kind 位（[`Self::PSEUDO_KIND_MASK`] 子集）。
    pub const fn pseudo_kind(bits: u32) -> u32 {
        bits & Self::PSEUDO_KIND_MASK
    }
}

/// 合法 flags 位掩码（bit 0..=10 = `0x07FF`）；`flags & !V2_KNOWN_FLAGS_MASK != 0` 报
/// [`V2TreeError::UnknownFlags`]。
pub const V2_KNOWN_FLAGS_MASK: u32 = V2NodeFlags::KNOWN_MASK;

/// 缺失文本运行时的 `text_run_id` 哨兵（§3.3.1 `u32 / NONE`）。
pub const NONE_TEXT_RUN: u32 = u32::MAX;

/// ABI v2 节点列（SoA）借用视图：每列长度必须等于 `parent_index.len()`（节点数 n）。
///
/// 借用输入切片、零拷贝；字段公开，也可用 [`V2TreeColumns::from_columns`] 构造。
/// 若调用方持有所有权 `Vec`，可用 [`V2OwnedTreeColumns`] 并经
/// [`V2TreeColumns::from_owned`] / [`V2OwnedTreeColumns::as_columns`] 取得借用视图。
#[derive(Clone, Copy, Debug)]
pub struct V2TreeColumns<'a> {
    /// 父行号：`-1` 为根，其余必须在 `[0, n)`。
    pub parent_index: &'a [i32],
    /// StyleRecord v2 表行号（可选由 [`V2TreeOptions::style_count`] 上界校验）。
    pub style_id: &'a [u32],
    /// 节点标志位，见 [`V2NodeFlags`]。
    pub flags: &'a [u32],
    /// 文本运行表行号，缺失用 [`NONE_TEXT_RUN`]。
    pub text_run_id: &'a [u32],
    /// replaced 元素固有宽（有限且 `>= 0.0`）。
    pub intrinsic_w: &'a [f32],
    /// replaced 元素固有高（有限且 `>= 0.0`）。
    pub intrinsic_h: &'a [f32],
    /// 表格列跨度（`>= 1`）。
    pub col_span: &'a [u16],
    /// 表格行跨度（`>= 1`）。
    pub row_span: &'a [u16],
    /// 外部节点 id（整棵树内唯一）。
    pub external_node_id: &'a [u32],
}

impl<'a> V2TreeColumns<'a> {
    /// 由 9 个切片构造借用视图；不校验长度，校验在 [`validate_and_build`] 完成。
    #[allow(clippy::too_many_arguments)]
    pub const fn from_columns(
        parent_index: &'a [i32],
        style_id: &'a [u32],
        flags: &'a [u32],
        text_run_id: &'a [u32],
        intrinsic_w: &'a [f32],
        intrinsic_h: &'a [f32],
        col_span: &'a [u16],
        row_span: &'a [u16],
        external_node_id: &'a [u32],
    ) -> Self {
        Self {
            parent_index,
            style_id,
            flags,
            text_run_id,
            intrinsic_w,
            intrinsic_h,
            col_span,
            row_span,
            external_node_id,
        }
    }

    /// 借用所有权列容器构造视图。
    pub fn from_owned(owned: &'a V2OwnedTreeColumns) -> Self {
        Self::from_columns(
            &owned.parent_index,
            &owned.style_id,
            &owned.flags,
            &owned.text_run_id,
            &owned.intrinsic_w,
            &owned.intrinsic_h,
            &owned.col_span,
            &owned.row_span,
            &owned.external_node_id,
        )
    }

    /// 节点数（以 `parent_index` 长度为基准）。
    pub const fn len(&self) -> usize {
        self.parent_index.len()
    }

    /// 是否为空树视图。
    pub const fn is_empty(&self) -> bool {
        self.parent_index.is_empty()
    }
}

/// 所有权版 ABI v2 节点列容器（便于测试/宿主侧按列构造后借出 [`V2TreeColumns`]）。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct V2OwnedTreeColumns {
    pub parent_index: Vec<i32>,
    pub style_id: Vec<u32>,
    pub flags: Vec<u32>,
    pub text_run_id: Vec<u32>,
    pub intrinsic_w: Vec<f32>,
    pub intrinsic_h: Vec<f32>,
    pub col_span: Vec<u16>,
    pub row_span: Vec<u16>,
    pub external_node_id: Vec<u32>,
}

impl V2OwnedTreeColumns {
    /// 按 ABI v2 缺省语义初始化 `node_count` 行：全部 `parent_index = -1`（森林，需
    /// `allow_forest` 才通过校验）、`style_id = 0`、`flags = 0`、`text_run_id = NONE_TEXT_RUN`、
    /// 固有尺寸 `0.0`、跨度 `1`、`external_node_id` 为行号 `0..node_count`。
    pub fn initialized(node_count: usize) -> Self {
        Self {
            parent_index: vec![-1; node_count],
            style_id: vec![0; node_count],
            flags: vec![0; node_count],
            text_run_id: vec![NONE_TEXT_RUN; node_count],
            intrinsic_w: vec![0.0; node_count],
            intrinsic_h: vec![0.0; node_count],
            col_span: vec![1; node_count],
            row_span: vec![1; node_count],
            external_node_id: (0..node_count).map(|row| row as u32).collect(),
        }
    }

    /// 借出切片视图。
    pub fn as_columns(&self) -> V2TreeColumns<'_> {
        V2TreeColumns::from_owned(self)
    }

    /// 从借用列视图拷贝构造所有权容器（每列一次 `to_vec`，不含中间副本）。
    pub fn from_view(columns: &V2TreeColumns<'_>) -> Self {
        Self {
            parent_index: columns.parent_index.to_vec(),
            style_id: columns.style_id.to_vec(),
            flags: columns.flags.to_vec(),
            text_run_id: columns.text_run_id.to_vec(),
            intrinsic_w: columns.intrinsic_w.to_vec(),
            intrinsic_h: columns.intrinsic_h.to_vec(),
            col_span: columns.col_span.to_vec(),
            row_span: columns.row_span.to_vec(),
            external_node_id: columns.external_node_id.to_vec(),
        }
    }
}

/// ABI v2 树校验错误。所有字段都足以定位出错的行号/列名，便于宿主对拍与报错。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum V2TreeError {
    /// 某列长度与 `parent_index.len()`（expected = 节点数 n）不一致。
    LengthMismatch {
        column: &'static str,
        expected: usize,
        actual: usize,
    },
    /// `parent_index[node]` 既不是 `-1` 也不在 `[0, n)`。
    ParentOutOfRange { node: usize, parent: i32 },
    /// 父链成环（含自环）；`start` 是进入环的节点（自环时为该节点本身）。
    CycleDetected { start: usize },
    /// 启用 `require_preorder` 时 `parent_row >= child_row`（`node` 为子行号，`parent` 为父行号）。
    NotPreorder { node: usize, parent: usize },
    /// `n == 0` 且未启用 `allow_empty`。
    EmptyTree,
    /// `external_node_id` 重复。
    DuplicateExternalId(u32),
    /// `intrinsic_w` 或 `intrinsic_h` 为 NaN/±Inf。
    NonFiniteIntrinsic { node: usize },
    /// `intrinsic_w` 或 `intrinsic_h` 为负（`-0.0` 不算负）。
    NegativeIntrinsic { node: usize },
    /// `col_span == 0` 或 `row_span == 0`。
    InvalidSpan {
        node: usize,
        col_span: u16,
        row_span: u16,
    },
    /// `flags` 含 [`V2_KNOWN_FLAGS_MASK`] 之外的位；`bits` 仅含未知位。
    UnknownFlags { node: usize, bits: u32 },
    /// 启用 `style_count` 上界校验时 `style_id >= style_count`。
    StyleIdOutOfRange {
        node: usize,
        style_id: u32,
        style_count: usize,
    },
    /// 未启用 `allow_forest` 时存在多个根。
    MultipleRoots { count: usize },
    /// `dirty_rows` 中出现 `row >= node_count`。
    DirtyRowOutOfRange { row: u32, node_count: usize },
    /// 节点数超出 u32 索引容量（列内行号/偏移均为 u32）。
    TooManyNodes { count: usize },
}

impl fmt::Display for V2TreeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            V2TreeError::LengthMismatch {
                column,
                expected,
                actual,
            } => write!(
                f,
                "column `{column}` length mismatch: expected {expected}, got {actual}"
            ),
            V2TreeError::ParentOutOfRange { node, parent } => {
                write!(f, "node {node} has out-of-range parent_index {parent}")
            }
            V2TreeError::CycleDetected { start } => {
                write!(f, "parent cycle detected at node {start}")
            }
            V2TreeError::NotPreorder { node, parent } => write!(
                f,
                "node {node} precedes its parent {parent} in row order (preorder required)"
            ),
            V2TreeError::EmptyTree => write!(f, "tree has zero nodes"),
            V2TreeError::DuplicateExternalId(id) => {
                write!(f, "duplicate external_node_id {id}")
            }
            V2TreeError::NonFiniteIntrinsic { node } => {
                write!(f, "node {node} has non-finite intrinsic size")
            }
            V2TreeError::NegativeIntrinsic { node } => {
                write!(f, "node {node} has negative intrinsic size")
            }
            V2TreeError::InvalidSpan {
                node,
                col_span,
                row_span,
            } => write!(
                f,
                "node {node} has invalid span col_span={col_span} row_span={row_span} (must be >= 1)"
            ),
            V2TreeError::UnknownFlags { node, bits } => {
                write!(f, "node {node} has unknown flag bits {bits:#x}")
            }
            V2TreeError::StyleIdOutOfRange {
                node,
                style_id,
                style_count,
            } => write!(
                f,
                "node {node} style_id {style_id} is out of range for style_count {style_count}"
            ),
            V2TreeError::MultipleRoots { count } => {
                write!(f, "tree has {count} roots; forest mode is not enabled")
            }
            V2TreeError::DirtyRowOutOfRange { row, node_count } => {
                write!(f, "dirty row {row} is out of range for node_count {node_count}")
            }
            V2TreeError::TooManyNodes { count } => {
                write!(f, "node_count {count} exceeds u32 index capacity")
            }
        }
    }
}

impl std::error::Error for V2TreeError {}

/// [`validate_and_build`] 的校验选项。
///
/// [`Self::default_for_abi`] 的默认语义（供 ABI v2 `set_tree` 使用）：
/// - `allow_empty: false`：文档树至少有一个根节点，0 节点视为协议错误（[`V2TreeError::EmptyTree`]）。
/// - `allow_forest: false`：文档树必须恰好一个根（`parent_index == -1` 的行仅允许 1 个）。
/// - `require_preorder: false`：ABI v2 节点列以 `node_index` 行号组织，不强制行序即前序；
///   校验器总会计算前序映射；设为 `true` 时额外要求每行满足 `parent_row < child_row`
///   （祖先行先于后代行的拓扑序，见 [`V2TreeOptions::require_preorder`] 说明）。
/// - `style_count: None`：style 表行数由 ABI v2 头部携带，调用方可传入 `Some(style_count)`
///   让校验器一并检查 `style_id < style_count`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2TreeOptions {
    /// `n == 0` 时是否允许通过（默认 `false`，返回 [`V2TreeError::EmptyTree`]）。
    pub allow_empty: bool,
    /// 是否允许森林（多个 `parent_index == -1` 的根，默认 `false`）。
    pub allow_forest: bool,
    /// 是否要求 `parent_row < child_row`（默认 `false`）。
    ///
    /// 注意：这是「祖先行号先于后代行号」的拓扑约束（满足它的行序不一定等于按子行号升序
    /// 的严格 DFS 前序，例如 `parent=[-1,0,0,1]` 的行序 0,1,2,3 也通过）；严格 DFS 前序映射
    /// 始终由 [`V2ValidatedTree::preorder`] 给出。
    pub require_preorder: bool,
    /// 可选 style 表行数上界；`Some(count)` 时校验 `style_id < count`。
    pub style_count: Option<usize>,
}

impl V2TreeOptions {
    /// ABI v2 默认选项（见类型文档）。
    pub const fn default_for_abi() -> Self {
        Self {
            allow_empty: false,
            allow_forest: false,
            require_preorder: false,
            style_count: None,
        }
    }

    /// 最严格序列化契约：非空、单根、且每行 `parent_row < child_row`。
    pub const fn strict() -> Self {
        Self {
            allow_empty: false,
            allow_forest: false,
            require_preorder: true,
            style_count: None,
        }
    }

    pub const fn with_allow_empty(mut self, allow_empty: bool) -> Self {
        self.allow_empty = allow_empty;
        self
    }

    pub const fn with_allow_forest(mut self, allow_forest: bool) -> Self {
        self.allow_forest = allow_forest;
        self
    }

    pub const fn with_require_preorder(mut self, require_preorder: bool) -> Self {
        self.require_preorder = require_preorder;
        self
    }

    pub const fn with_style_count(mut self, style_count: usize) -> Self {
        self.style_count = Some(style_count);
        self
    }
}

impl Default for V2TreeOptions {
    fn default() -> Self {
        Self::default_for_abi()
    }
}

/// 校验通过后的 ABI v2 树索引结构：children CSR、DFS 前序、子树 `[start, end)` 区间、
/// `external_node_id → 前序位置` 反查表。
///
/// 不变量（由 [`validate_and_build`] 建立）：
/// - `child_offset.len() == node_count + 1`；`child_offset[node_count] == child_index.len() == node_count - root_count`。
/// - 每个父节点的子行号在 `child_index` 中按行号升序排列。
/// - `preorder` 是 `0..node_count` 的排列（森林按根行号升序）。
/// - `subtree_end_pre[p] >= p + 1`，且任意两个子树区间要么互不相交、要么彼此包含。
/// - `external_to_preposition` 含全部节点，键为 `external_node_id`，值为前序位置。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct V2ValidatedTree {
    node_count: usize,
    root_count: usize,
    /// 行号 → 父行号；根为 [`ROOT_SENTINEL`]。
    parent_row: Vec<u32>,
    /// 根行号（升序）。
    roots: Vec<u32>,
    /// `node_count + 1` 个前缀和，子区间 `[child_offset[row], child_offset[row + 1])`。
    child_offset: Vec<u32>,
    /// 子行号数组（每个父节点的孩子按行号升序）。
    child_index: Vec<u32>,
    /// 前序位置 → 行号。
    preorder: Vec<u32>,
    /// 行号 → 前序位置。
    pre_pos_of_row: Vec<u32>,
    /// 前序位置 p → 子树在前序位置上的半开区间终点（区间为 `[p, subtree_end_pre[p])`）。
    subtree_end_pre: Vec<u32>,
    /// `external_node_id` → 前序位置（唯一性已校验）。
    external_to_preposition: FxHashMap<u32, u32>,
}

/// `parent_row` 中表示根的哨兵（行号最大为 `u32::MAX - 1`，不会冲突）。
const ROOT_SENTINEL: u32 = u32::MAX;

impl V2ValidatedTree {
    /// 节点数（= ABI v2 节点列行数）。
    pub fn node_count(&self) -> usize {
        self.node_count
    }

    /// 是否为空树（仅在 `allow_empty` 时出现）。
    pub fn is_empty(&self) -> bool {
        self.node_count == 0
    }

    /// 根数量（单根树为 1，森林 ≥ 1，空树为 0）。
    pub fn root_count(&self) -> usize {
        self.root_count
    }

    /// 根行号（升序）。
    pub fn root_rows(&self) -> &[u32] {
        &self.roots
    }

    /// 行号 → 父行号；根返回 `None`。
    ///
    /// # Panics
    /// `row >= node_count` 时 panic（校验后的结构内部调用不会越界；外部行号请先判界）。
    pub fn parent_of_row(&self, row: u32) -> Option<u32> {
        let row_idx = self.row_index_or_panic("parent_of_row", row);
        let parent = self.parent_row[row_idx];
        if parent == ROOT_SENTINEL {
            None
        } else {
            Some(parent)
        }
    }

    /// children CSR 偏移表（长度 `node_count + 1`）。
    pub fn child_offset(&self) -> &[u32] {
        &self.child_offset
    }

    /// children CSR 子行号数组（长度 `node_count - root_count`）。
    pub fn child_index(&self) -> &[u32] {
        &self.child_index
    }

    /// 行号 `row` 的直接子行号切片（零分配，直接借用 `child_index` CSR）。
    ///
    /// # Panics
    /// `row >= node_count` 时 panic。
    pub fn children_of(&self, row: u32) -> &[u32] {
        let row_idx = self.row_index_or_panic("children_of", row);
        let start = self.child_offset[row_idx] as usize;
        let end = self.child_offset[row_idx + 1] as usize;
        &self.child_index[start..end]
    }

    /// 前序位置 → 原始行号。
    ///
    /// # Panics
    /// `p >= node_count` 时 panic。
    pub fn preorder_row(&self, p: usize) -> u32 {
        assert!(
            p < self.node_count,
            "preorder_row: position {p} out of range for node_count {}",
            self.node_count
        );
        self.preorder[p]
    }

    /// 前序数组（位置 → 行号）。
    pub fn preorder(&self) -> &[u32] {
        &self.preorder
    }

    /// 行号 → 前序位置（[`Self::preorder`] 的逆映射）。
    ///
    /// # Panics
    /// `row >= node_count` 时 panic。
    pub fn preorder_position_of_row(&self, row: u32) -> u32 {
        let row_idx = self.row_index_or_panic("preorder_position_of_row", row);
        self.pre_pos_of_row[row_idx]
    }

    /// 前序位置数组：p → 子树区间终点（半开区间 `[p, subtree_end_pre[p])`）。
    pub fn subtree_end_pre(&self) -> &[u32] {
        &self.subtree_end_pre
    }

    /// 行号 `row` 的子树在前序位置上的半开区间 `[start, end)`。
    ///
    /// # Panics
    /// `row >= node_count` 时 panic。
    pub fn subtree_pre_range_of_row(&self, row: u32) -> (usize, usize) {
        let row_idx = self.row_index_or_panic("subtree_pre_range_of_row", row);
        let pos = self.pre_pos_of_row[row_idx] as usize;
        (pos, self.subtree_end_pre[pos] as usize)
    }

    /// 前序位置 `p` 对应节点的子树半开区间 `[p, end)`。
    ///
    /// # Panics
    /// `p >= node_count` 时 panic。
    pub fn subtree_pre_range_of_position(&self, p: usize) -> (usize, usize) {
        assert!(
            p < self.node_count,
            "subtree_pre_range_of_position: position {p} out of range for node_count {}",
            self.node_count
        );
        (p, self.subtree_end_pre[p] as usize)
    }

    /// 行号 `row` 的子树节点数（= `subtree_end_pre[pos] - pos`）。
    ///
    /// # Panics
    /// `row >= node_count` 时 panic。
    pub fn subtree_size_of_row(&self, row: u32) -> usize {
        let (start, end) = self.subtree_pre_range_of_row(row);
        end - start
    }

    /// `external_node_id` → 前序位置；不存在返回 `None`。
    pub fn external_preposition(&self, external_node_id: u32) -> Option<u32> {
        self.external_to_preposition.get(&external_node_id).copied()
    }

    /// 完整 `external_node_id → 前序位置` 反查表（只读）。
    pub fn external_to_preposition(&self) -> &FxHashMap<u32, u32> {
        &self.external_to_preposition
    }

    /// 便捷方法：委托给自由函数 [`merge_touched_ranges`]。
    pub fn merge_touched_ranges(&self, dirty_rows: &[u32]) -> Result<Vec<(u32, u32)>, V2TreeError> {
        merge_touched_ranges(dirty_rows, self)
    }

    /// 向上脏传播辅助：返回从 `row` 开始沿父链直到根的链 `[row, parent, ..., root]`。
    /// 根节点的链只含自己；`row >= node_count` 返回 [`V2TreeError::DirtyRowOutOfRange`]。
    pub fn dirty_ancestor_chain(&self, row: u32) -> Result<Vec<u32>, V2TreeError> {
        if row as usize >= self.node_count {
            return Err(V2TreeError::DirtyRowOutOfRange {
                row,
                node_count: self.node_count,
            });
        }
        let mut chain = Vec::new();
        let mut current = row;
        loop {
            chain.push(current);
            match self.parent_of_row(current) {
                Some(parent) => current = parent,
                None => break,
            }
        }
        Ok(chain)
    }

    fn row_index_or_panic(&self, context: &str, row: u32) -> usize {
        let row_idx = row as usize;
        assert!(
            row_idx < self.node_count,
            "{context}: row {row} out of range for node_count {}",
            self.node_count
        );
        row_idx
    }
}

/// 校验 ABI v2 节点列并构建索引结构（[`V2ValidatedTree`]）。
///
/// 校验顺序（固定、可复现；任何一步失败立即返回，不 panic）：
/// 1. 全部 9 列长度必须等于 `parent_index.len()`（[`V2TreeError::LengthMismatch`]），先于
///    任何按下标访问；
/// 2. `n == 0`：仅 `options.allow_empty` 时返回空树，否则 [`V2TreeError::EmptyTree`]；
/// 3. 按行号升序逐行校验（同一行内固定顺序）：
///    - `parent_index` 范围（`-1` 或 `[0, n)`，否则 [`V2TreeError::ParentOutOfRange`]）与
///      自环（[`V2TreeError::CycleDetected`]）；
///    - `flags` 未知位（[`V2TreeError::UnknownFlags`]）；
///    - `intrinsic_w/h` 有限性与非负性（[`V2TreeError::NonFiniteIntrinsic`] /
///      [`V2TreeError::NegativeIntrinsic`]；`-0.0` 合法）；
///    - `col_span` / `row_span` 非 0（[`V2TreeError::InvalidSpan`]）；
///    - `style_id` 上界（仅 `options.style_count == Some(count)`，
///      [`V2TreeError::StyleIdOutOfRange`]）；
///    - `external_node_id` 唯一性（[`V2TreeError::DuplicateExternalId`]）；
/// 4. 迭代式 O(n) 父链颜色标记环检测（即使行序不是前序也能抓出与根不相连的环；
///    [`V2TreeError::CycleDetected`]）；
/// 5. 根数检查：无根（n > 0 时已被环检测覆盖，防御性返回 `CycleDetected`）；多根且未
///    `allow_forest` → [`V2TreeError::MultipleRoots`]；
/// 6. `options.require_preorder` 时逐行要求 `parent_row < child_row`，否则
///    [`V2TreeError::NotPreorder`]；
/// 7. 确定性地构建 children CSR（子行号按行号升序）、迭代 DFS 前序、`pre_pos_of_row`、
///    `subtree_end_pre`（`[p, p + subtree_size)`）与 `external_to_preposition`。
pub fn validate_and_build(
    cols: &V2TreeColumns<'_>,
    options: V2TreeOptions,
) -> Result<V2ValidatedTree, V2TreeError> {
    let n = cols.parent_index.len();

    fn check_len(column: &'static str, expected: usize, actual: usize) -> Result<(), V2TreeError> {
        if actual == expected {
            Ok(())
        } else {
            Err(V2TreeError::LengthMismatch {
                column,
                expected,
                actual,
            })
        }
    }

    check_len("style_id", n, cols.style_id.len())?;
    check_len("flags", n, cols.flags.len())?;
    check_len("text_run_id", n, cols.text_run_id.len())?;
    check_len("intrinsic_w", n, cols.intrinsic_w.len())?;
    check_len("intrinsic_h", n, cols.intrinsic_h.len())?;
    check_len("col_span", n, cols.col_span.len())?;
    check_len("row_span", n, cols.row_span.len())?;
    check_len("external_node_id", n, cols.external_node_id.len())?;

    if n > u32::MAX as usize {
        return Err(V2TreeError::TooManyNodes { count: n });
    }

    if n == 0 {
        if options.allow_empty {
            return Ok(V2ValidatedTree {
                node_count: 0,
                root_count: 0,
                parent_row: Vec::new(),
                roots: Vec::new(),
                child_offset: vec![0],
                child_index: Vec::new(),
                preorder: Vec::new(),
                pre_pos_of_row: Vec::new(),
                subtree_end_pre: Vec::new(),
                external_to_preposition: FxHashMap::default(),
            });
        }
        return Err(V2TreeError::EmptyTree);
    }

    // Per-node validation (row ascending, fixed field order inside a row).
    let mut parent_row: Vec<u32> = Vec::with_capacity(n);
    let mut roots: Vec<u32> = Vec::new();
    let mut child_count: Vec<u32> = vec![0; n];
    // Temporarily maps external_node_id -> row; converted in place to preorder position below.
    let mut external_to_preposition: FxHashMap<u32, u32> =
        FxHashMap::with_capacity_and_hasher(n, Default::default());

    for row in 0..n {
        let parent = cols.parent_index[row];
        let parent_u32 = if parent == -1 {
            roots.push(row as u32);
            ROOT_SENTINEL
        } else if parent < -1 || parent as usize >= n {
            return Err(V2TreeError::ParentOutOfRange {
                node: row,
                parent,
            });
        } else if parent as usize == row {
            return Err(V2TreeError::CycleDetected { start: row });
        } else {
            let parent_row_idx = parent as usize;
            child_count[parent_row_idx] = child_count[parent_row_idx].saturating_add(1);
            parent_row_idx as u32
        };

        let flags = cols.flags[row];
        let unknown = flags & !V2_KNOWN_FLAGS_MASK;
        if unknown != 0 {
            return Err(V2TreeError::UnknownFlags {
                node: row,
                bits: unknown,
            });
        }

        let intrinsic_w = cols.intrinsic_w[row];
        let intrinsic_h = cols.intrinsic_h[row];
        if !intrinsic_w.is_finite() || !intrinsic_h.is_finite() {
            return Err(V2TreeError::NonFiniteIntrinsic { node: row });
        }
        if intrinsic_w < 0.0 || intrinsic_h < 0.0 {
            return Err(V2TreeError::NegativeIntrinsic { node: row });
        }

        let col_span = cols.col_span[row];
        let row_span = cols.row_span[row];
        if col_span == 0 || row_span == 0 {
            return Err(V2TreeError::InvalidSpan {
                node: row,
                col_span,
                row_span,
            });
        }

        if let Some(style_count) = options.style_count {
            let style_id = cols.style_id[row];
            if u64::from(style_id) >= style_count as u64 {
                return Err(V2TreeError::StyleIdOutOfRange {
                    node: row,
                    style_id,
                    style_count,
                });
            }
        }

        let external = cols.external_node_id[row];
        if external_to_preposition.insert(external, row as u32).is_some() {
            return Err(V2TreeError::DuplicateExternalId(external));
        }

        parent_row.push(parent_u32);
    }

    // Iterative O(n) color-mark cycle detection over parent links. Works for any
    // row order; each node is pushed at most once, so hostile graphs never loop
    // forever and no recursion is used (deep chains/cycles cannot overflow).
    // color: 0 = unvisited, 1 = on the current parent walk, 2 = known acyclic.
    let mut color: Vec<u8> = vec![0; n];
    let mut path: Vec<usize> = Vec::new();
    for start in 0..n {
        if color[start] != 0 {
            continue;
        }
        path.clear();
        let mut current = start;
        loop {
            match color[current] {
                0 => {
                    color[current] = 1;
                    path.push(current);
                    let parent = parent_row[current];
                    if parent == ROOT_SENTINEL {
                        for &node in &path {
                            color[node] = 2;
                        }
                        break;
                    }
                    current = parent as usize;
                }
                1 => return Err(V2TreeError::CycleDetected { start: current }),
                2 => {
                    for &node in &path {
                        color[node] = 2;
                    }
                    break;
                }
                _ => unreachable!("color marks are 0, 1 or 2"),
            }
        }
    }

    // A non-empty acyclic validation must have at least one root (the cycle pass
    // above already rejected graphs where every parent chain loops).
    if roots.is_empty() {
        return Err(V2TreeError::CycleDetected { start: 0 });
    }
    if roots.len() > 1 && !options.allow_forest {
        return Err(V2TreeError::MultipleRoots {
            count: roots.len(),
        });
    }

    if options.require_preorder {
        for row in 0..n {
            let parent = parent_row[row];
            if parent != ROOT_SENTINEL && parent as usize >= row {
                return Err(V2TreeError::NotPreorder {
                    node: row,
                    parent: parent as usize,
                });
            }
        }
    }

    // Deterministic children CSR: children listed in ascending row order.
    let mut child_offset: Vec<u32> = Vec::with_capacity(n + 1);
    let mut running = 0u32;
    child_offset.push(0);
    for &count in &child_count {
        running += count;
        child_offset.push(running);
    }
    let edge_count = running as usize;
    let mut child_cursor: Vec<u32> = child_offset[..n].to_vec();
    let mut child_index: Vec<u32> = vec![0; edge_count];
    for row in 0..n {
        let parent = parent_row[row];
        if parent != ROOT_SENTINEL {
            let slot = &mut child_cursor[parent as usize];
            child_index[*slot as usize] = row as u32;
            *slot += 1;
        }
    }

    // Iterative DFS preorder from roots in ascending row order, children in
    // ascending row order (pushed reversed onto the explicit stack).
    let mut preorder: Vec<u32> = Vec::with_capacity(n);
    let mut pre_pos_of_row: Vec<u32> = vec![u32::MAX; n];
    let mut stack: Vec<u32> = Vec::with_capacity(n.min(64));
    for &root in roots.iter().rev() {
        stack.push(root);
    }
    while let Some(row) = stack.pop() {
        let position = preorder.len() as u32;
        preorder.push(row);
        pre_pos_of_row[row as usize] = position;
        let row_idx = row as usize;
        let start = child_offset[row_idx] as usize;
        let end = child_offset[row_idx + 1] as usize;
        for &kid in child_index[start..end].iter().rev() {
            stack.push(kid);
        }
    }
    debug_assert_eq!(preorder.len(), n);

    // Subtree sizes via reverse preorder accumulation (parent always precedes
    // its descendants in preorder, so reverse order sees completed subtrees).
    let mut subtree_size: Vec<u32> = vec![1; n];
    for position in (0..n).rev() {
        let row = preorder[position] as usize;
        let parent = parent_row[row];
        if parent != ROOT_SENTINEL {
            subtree_size[parent as usize] += subtree_size[row];
        }
    }
    let mut subtree_end_pre: Vec<u32> = Vec::with_capacity(n);
    for position in 0..n {
        let row = preorder[position] as usize;
        let end = position as u32 + subtree_size[row];
        subtree_end_pre.push(end);
    }
    debug_assert!(subtree_end_pre
        .iter()
        .enumerate()
        .all(|(position, &end)| end as usize >= position + 1 && end as usize <= n));

    // Convert the temporary external_node_id -> row map to -> preorder position.
    for slot in external_to_preposition.values_mut() {
        *slot = pre_pos_of_row[*slot as usize];
    }

    Ok(V2ValidatedTree {
        node_count: n,
        root_count: roots.len(),
        parent_row,
        roots,
        child_offset,
        child_index,
        preorder,
        pre_pos_of_row,
        subtree_end_pre,
        external_to_preposition,
    })
}

/// 把脏行号列表归并成最小、有序、互不重叠的前序位置半开区间，覆盖每个脏行号的
/// **整棵子树**（§3.3.2 dirty/touched 范围）。
///
/// - `dirty_rows` 是 ABI v2 节点列的行号（`0..node_count`）；顺序任意，可重复。
/// - 每个脏行号展开为 [`V2ValidatedTree::subtree_pre_range_of_row`] 的区间；相邻/重叠区间
///   合并（`[a, b)` 与 `[b, c)` 合并成 `[a, c)`），被祖先子树吸收的嵌套区间自然折叠。
/// - 空输入返回空 `Vec`；任一脏行号 `>= node_count` → [`V2TreeError::DirtyRowOutOfRange`]
///   （fail-fast，不返回部分结果）。
/// - 等价于 `validated.merge_touched_ranges(dirty_rows)`。
pub fn merge_touched_ranges(
    dirty_rows: &[u32],
    validated: &V2ValidatedTree,
) -> Result<Vec<(u32, u32)>, V2TreeError> {
    let node_count = validated.node_count();
    let mut intervals: Vec<(u32, u32)> = Vec::with_capacity(dirty_rows.len());
    for &row in dirty_rows {
        if row as usize >= node_count {
            return Err(V2TreeError::DirtyRowOutOfRange { row, node_count });
        }
        let (start, end) = validated.subtree_pre_range_of_row(row);
        intervals.push((start as u32, end as u32));
    }
    if intervals.len() <= 1 {
        return Ok(intervals);
    }
    intervals.sort_unstable();
    let mut merged: Vec<(u32, u32)> = Vec::with_capacity(intervals.len());
    for (start, end) in intervals {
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
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owned_from_parents(parent_index: Vec<i32>) -> V2OwnedTreeColumns {
        let mut owned = V2OwnedTreeColumns::initialized(parent_index.len());
        owned.parent_index = parent_index;
        owned
    }

    fn abi() -> V2TreeOptions {
        V2TreeOptions::default_for_abi()
    }

    fn build_tree(owned: &V2OwnedTreeColumns) -> Result<V2ValidatedTree, V2TreeError> {
        validate_and_build(&owned.as_columns(), abi())
    }

    fn build_with(
        owned: &V2OwnedTreeColumns,
        options: V2TreeOptions,
    ) -> Result<V2ValidatedTree, V2TreeError> {
        validate_and_build(&owned.as_columns(), options)
    }

    fn brute_force_subtree_rows(parent_index: &[i32], row: usize) -> Vec<usize> {
        let n = parent_index.len();
        let mut out = Vec::new();
        for x in 0..n {
            let mut current = x;
            let mut guard = 0usize;
            loop {
                assert!(guard <= n, "brute force walk must terminate on acyclic input");
                guard += 1;
                if current == row {
                    out.push(x);
                    break;
                }
                let parent = parent_index[current];
                if parent == -1 {
                    break;
                }
                current = parent as usize;
            }
        }
        out
    }

    fn balanced_tree_reversed_rows(n: usize) -> V2OwnedTreeColumns {
        assert!(n >= 1);
        let mut parent = vec![-1i32; n];
        for logical in 1..n {
            let parent_logical = (logical - 1) / 2;
            parent[n - 1 - logical] = (n - 1 - parent_logical) as i32;
        }
        owned_from_parents(parent)
    }

    fn permuted_chain_tree(n: usize) -> V2OwnedTreeColumns {
        let row_of = |logical: usize| -> usize { (logical * 17 + 5) % n };
        let mut parent = vec![-1i32; n];
        for logical in 1..n {
            parent[row_of(logical)] = row_of(logical - 1) as i32;
        }
        assert_eq!(parent[row_of(0)], -1);
        owned_from_parents(parent)
    }

    fn brute_force_merged_ranges(
        parent_index: &[i32],
        tree: &V2ValidatedTree,
        dirty_rows: &[u32],
    ) -> Vec<(u32, u32)> {
        let n = tree.node_count();
        let mut marked = vec![false; n];
        for &row in dirty_rows {
            for node in brute_force_subtree_rows(parent_index, row as usize) {
                let position = tree.preorder_position_of_row(node as u32) as usize;
                marked[position] = true;
            }
        }
        let mut out = Vec::new();
        let mut position = 0usize;
        while position < n {
            if !marked[position] {
                position += 1;
                continue;
            }
            let start = position;
            while position < n && marked[position] {
                position += 1;
            }
            out.push((start as u32, position as u32));
        }
        out
    }

    // ---------------------------------------------------------------------
    // Flags / constants / options / error
    // ---------------------------------------------------------------------

    #[test]
    fn node_flag_bit_layout_and_masks() {
        assert_eq!(V2NodeFlags::HAS_TEXT, 1 << 0);
        assert_eq!(V2NodeFlags::DISPLAY_NONE, 1 << 1);
        assert_eq!(V2NodeFlags::FIXED, 1 << 2);
        assert_eq!(V2NodeFlags::ABSOLUTE, 1 << 3);
        assert_eq!(V2NodeFlags::STICKY, 1 << 4);
        assert_eq!(V2NodeFlags::PSEUDO_BEFORE, 1 << 5);
        assert_eq!(V2NodeFlags::PSEUDO_AFTER, 1 << 6);
        assert_eq!(V2NodeFlags::FIRST_LINE, 1 << 7);
        assert_eq!(V2NodeFlags::TRANSFORM_CB, 1 << 8);
        assert_eq!(V2NodeFlags::REPLACED_INTRINSIC, 1 << 9);
        assert_eq!(V2NodeFlags::HAS_ORDER, 1 << 10);
        assert_eq!(V2NodeFlags::PSEUDO_KIND_MASK, (1 << 5) | (1 << 6));
        let mut expected_mask = 0u32;
        for bit in 0..=10 {
            expected_mask |= 1 << bit;
        }
        assert_eq!(expected_mask, 0x07FF);
        assert_eq!(V2_KNOWN_FLAGS_MASK, expected_mask);
        assert_eq!(V2NodeFlags::KNOWN_MASK, V2_KNOWN_FLAGS_MASK);
        assert_eq!(NONE_TEXT_RUN, u32::MAX);

        assert!(V2NodeFlags::is_known(0));
        assert!(V2NodeFlags::is_known(V2_KNOWN_FLAGS_MASK));
        assert!(!V2NodeFlags::is_known(V2_KNOWN_FLAGS_MASK | (1 << 11)));
        assert!(!V2NodeFlags::is_known(1 << 31));
        assert_eq!(
            V2NodeFlags::unknown_bits(u32::MAX),
            u32::MAX & !V2_KNOWN_FLAGS_MASK
        );
        assert_eq!(V2NodeFlags::unknown_bits(V2_KNOWN_FLAGS_MASK), 0);
        assert!(V2NodeFlags::has(
            V2NodeFlags::HAS_TEXT | V2NodeFlags::STICKY,
            V2NodeFlags::STICKY
        ));
        assert!(!V2NodeFlags::has(V2NodeFlags::HAS_TEXT, V2NodeFlags::FIXED));
        assert_eq!(
            V2NodeFlags::pseudo_kind(V2NodeFlags::PSEUDO_AFTER | V2NodeFlags::HAS_TEXT),
            V2NodeFlags::PSEUDO_AFTER
        );
        assert_eq!(V2NodeFlags::pseudo_kind(V2NodeFlags::FIXED), 0);
    }

    #[test]
    fn error_display_error_trait_and_clone_eq() {
        let samples = vec![
            V2TreeError::LengthMismatch {
                column: "flags",
                expected: 3,
                actual: 2,
            },
            V2TreeError::ParentOutOfRange {
                node: 4,
                parent: -2,
            },
            V2TreeError::CycleDetected { start: 7 },
            V2TreeError::NotPreorder {
                node: 1,
                parent: 2,
            },
            V2TreeError::EmptyTree,
            V2TreeError::DuplicateExternalId(42),
            V2TreeError::NonFiniteIntrinsic { node: 5 },
            V2TreeError::NegativeIntrinsic { node: 6 },
            V2TreeError::InvalidSpan {
                node: 8,
                col_span: 0,
                row_span: 1,
            },
            V2TreeError::UnknownFlags {
                node: 9,
                bits: 0x800,
            },
            V2TreeError::StyleIdOutOfRange {
                node: 10,
                style_id: 11,
                style_count: 11,
            },
            V2TreeError::MultipleRoots { count: 2 },
            V2TreeError::DirtyRowOutOfRange {
                row: 12,
                node_count: 12,
            },
            V2TreeError::TooManyNodes { count: 13 },
        ];
        for err in &samples {
            let text = err.to_string();
            assert!(!text.is_empty());
            assert_eq!(&err.clone(), err);
            assert!(!format!("{:?}", err).is_empty());
            let dyn_err: &dyn std::error::Error = err;
            assert_eq!(dyn_err.to_string(), text);
        }
        assert!(samples[0].to_string().contains("flags"));
        assert!(samples[1].to_string().contains("-2"));
        assert!(samples[5].to_string().contains("42"));
        assert!(samples[9].to_string().contains("0x800"));
        assert!(samples[12].to_string().contains("12"));
    }

    #[test]
    fn options_default_for_abi_and_strict() {
        let defaults = V2TreeOptions::default_for_abi();
        assert!(!defaults.allow_empty);
        assert!(!defaults.allow_forest);
        assert!(!defaults.require_preorder);
        assert_eq!(defaults.style_count, None);
        assert_eq!(V2TreeOptions::default(), defaults);

        let strict = V2TreeOptions::strict();
        assert!(!strict.allow_empty);
        assert!(!strict.allow_forest);
        assert!(strict.require_preorder);
        assert_eq!(strict.style_count, None);

        let built = defaults
            .with_style_count(4)
            .with_allow_forest(true)
            .with_allow_empty(true)
            .with_require_preorder(true);
        assert_eq!(built.style_count, Some(4));
        assert!(built.allow_forest);
        assert!(built.allow_empty);
        assert!(built.require_preorder);

        let owned = owned_from_parents(vec![1, -1]);
        assert!(matches!(
            build_with(&owned, strict),
            Err(V2TreeError::NotPreorder { node: 0, parent: 1 })
        ));
        assert!(build_with(&owned, defaults).is_ok());
    }

    #[test]
    fn owned_columns_adapter_roundtrip() {
        let mut owned = owned_from_parents(vec![-1, 0, 0]);
        owned.style_id = vec![3, 4, 5];
        owned.flags = vec![V2NodeFlags::HAS_TEXT, 0, V2NodeFlags::FIXED];
        owned.text_run_id = vec![7, NONE_TEXT_RUN, 9];
        owned.intrinsic_w = vec![1.0, 2.0, 3.0];
        owned.intrinsic_h = vec![4.0, 5.0, 6.0];
        owned.col_span = vec![2, 1, 3];
        owned.row_span = vec![1, 2, 1];
        owned.external_node_id = vec![100, 101, 102];

        let cols = owned.as_columns();
        let manual = V2TreeColumns::from_columns(
            &owned.parent_index,
            &owned.style_id,
            &owned.flags,
            &owned.text_run_id,
            &owned.intrinsic_w,
            &owned.intrinsic_h,
            &owned.col_span,
            &owned.row_span,
            &owned.external_node_id,
        );
        assert_eq!(cols.len(), 3);
        assert!(!cols.is_empty());
        assert_eq!(cols.parent_index, manual.parent_index);
        assert_eq!(cols.style_id, manual.style_id);
        assert_eq!(cols.flags, manual.flags);
        assert_eq!(cols.text_run_id, manual.text_run_id);
        assert_eq!(cols.intrinsic_w, manual.intrinsic_w);
        assert_eq!(cols.intrinsic_h, manual.intrinsic_h);
        assert_eq!(cols.col_span, manual.col_span);
        assert_eq!(cols.row_span, manual.row_span);
        assert_eq!(cols.external_node_id, manual.external_node_id);

        let borrowed = V2TreeColumns::from_owned(&owned);
        assert_eq!(borrowed.len(), 3);
        assert!(build_tree(&owned).is_ok());

        let empty = V2OwnedTreeColumns::initialized(0);
        assert!(empty.as_columns().is_empty());
        assert_eq!(empty.as_columns().len(), 0);
    }

    #[test]
    fn owned_columns_initialized_defaults_and_forest() {
        let owned = V2OwnedTreeColumns::initialized(4);
        assert_eq!(owned.parent_index, vec![-1; 4]);
        assert_eq!(owned.style_id, vec![0; 4]);
        assert_eq!(owned.flags, vec![0; 4]);
        assert_eq!(owned.text_run_id, vec![NONE_TEXT_RUN; 4]);
        assert_eq!(owned.intrinsic_w, vec![0.0; 4]);
        assert_eq!(owned.intrinsic_h, vec![0.0; 4]);
        assert_eq!(owned.col_span, vec![1; 4]);
        assert_eq!(owned.row_span, vec![1; 4]);
        assert_eq!(owned.external_node_id, vec![0, 1, 2, 3]);

        assert_eq!(
            build_tree(&owned),
            Err(V2TreeError::MultipleRoots { count: 4 })
        );
        let forest = build_with(&owned, abi().with_allow_forest(true)).expect("forest allowed");
        assert_eq!(forest.root_rows(), &[0, 1, 2, 3]);
        assert_eq!(forest.root_count(), 4);
    }

    // ---------------------------------------------------------------------
    // Exact CSR / preorder / subtree arrays
    // ---------------------------------------------------------------------

    #[test]
    fn single_node_tree_exact_arrays() {
        let owned = owned_from_parents(vec![-1]);
        let tree = build_with(&owned, abi().with_require_preorder(true)).expect("single node");
        assert_eq!(tree.node_count(), 1);
        assert!(!tree.is_empty());
        assert_eq!(tree.root_count(), 1);
        assert_eq!(tree.root_rows(), &[0]);
        assert_eq!(tree.child_offset(), &[0, 0]);
        assert_eq!(tree.child_index(), &[] as &[u32]);
        assert_eq!(tree.children_of(0), &[] as &[u32]);
        assert_eq!(tree.parent_of_row(0), None);
        assert_eq!(tree.preorder(), &[0]);
        assert_eq!(tree.preorder_row(0), 0);
        assert_eq!(tree.preorder_position_of_row(0), 0);
        assert_eq!(tree.subtree_end_pre(), &[1]);
        assert_eq!(tree.subtree_pre_range_of_row(0), (0, 1));
        assert_eq!(tree.subtree_pre_range_of_position(0), (0, 1));
        assert_eq!(tree.subtree_size_of_row(0), 1);
        assert_eq!(tree.external_preposition(0), Some(0));
        assert_eq!(merge_touched_ranges(&[0], &tree).unwrap(), vec![(0, 1)]);
        assert_eq!(tree.dirty_ancestor_chain(0).unwrap(), vec![0]);
    }

    #[test]
    fn simple_tree_csr_exact_arrays() {
        // 0 -> [1, 2]; 1 -> [3].
        let owned = owned_from_parents(vec![-1, 0, 0, 1]);
        let tree = build_tree(&owned).expect("valid simple tree");
        assert_eq!(tree.node_count(), 4);
        assert_eq!(tree.root_count(), 1);
        assert_eq!(tree.root_rows(), &[0]);
        assert_eq!(tree.child_offset(), &[0, 2, 3, 3, 3]);
        assert_eq!(tree.child_index(), &[1, 2, 3]);
        assert_eq!(tree.children_of(0), &[1, 2]);
        assert_eq!(tree.children_of(1), &[3]);
        assert_eq!(tree.children_of(2), &[] as &[u32]);
        assert_eq!(tree.children_of(3), &[] as &[u32]);
        assert_eq!(tree.parent_of_row(0), None);
        assert_eq!(tree.parent_of_row(1), Some(0));
        assert_eq!(tree.parent_of_row(2), Some(0));
        assert_eq!(tree.parent_of_row(3), Some(1));
        assert_eq!(tree.preorder(), &[0, 1, 3, 2]);
        assert_eq!(tree.preorder_row(0), 0);
        assert_eq!(tree.preorder_row(1), 1);
        assert_eq!(tree.preorder_row(2), 3);
        assert_eq!(tree.preorder_row(3), 2);
        assert_eq!(tree.preorder_position_of_row(0), 0);
        assert_eq!(tree.preorder_position_of_row(1), 1);
        assert_eq!(tree.preorder_position_of_row(2), 3);
        assert_eq!(tree.preorder_position_of_row(3), 2);
        assert_eq!(tree.subtree_end_pre(), &[4, 3, 3, 4]);
        assert_eq!(tree.subtree_pre_range_of_row(0), (0, 4));
        assert_eq!(tree.subtree_pre_range_of_row(1), (1, 3));
        assert_eq!(tree.subtree_pre_range_of_row(2), (3, 4));
        assert_eq!(tree.subtree_pre_range_of_row(3), (2, 3));
        assert_eq!(tree.subtree_pre_range_of_position(0), (0, 4));
        assert_eq!(tree.subtree_pre_range_of_position(1), (1, 3));
        assert_eq!(tree.subtree_pre_range_of_position(2), (2, 3));
        assert_eq!(tree.subtree_pre_range_of_position(3), (3, 4));
        assert_eq!(tree.subtree_size_of_row(0), 4);
        assert_eq!(tree.subtree_size_of_row(1), 2);
        assert_eq!(tree.subtree_size_of_row(2), 1);
        assert_eq!(tree.subtree_size_of_row(3), 1);
    }

    #[test]
    fn multi_child_order_preservation() {
        // Row order interleaves children across parents; CSR must keep ascending row order.
        let owned = owned_from_parents(vec![-1, 0, 0, 1, 0, 1, 0]);
        let tree = build_tree(&owned).expect("valid tree");
        assert_eq!(tree.child_offset(), &[0, 4, 6, 6, 6, 6, 6, 6]);
        assert_eq!(tree.child_index(), &[1, 2, 4, 6, 3, 5]);
        assert_eq!(tree.children_of(0), &[1, 2, 4, 6]);
        assert_eq!(tree.children_of(1), &[3, 5]);
        assert_eq!(tree.children_of(2), &[] as &[u32]);
        assert_eq!(tree.preorder(), &[0, 1, 3, 5, 2, 4, 6]);
        assert_eq!(tree.subtree_end_pre(), &[7, 4, 3, 4, 5, 6, 7]);
        assert_eq!(tree.subtree_pre_range_of_row(1), (1, 4));
        assert_eq!(tree.subtree_pre_range_of_row(3), (2, 3));
        assert_eq!(tree.subtree_pre_range_of_row(5), (3, 4));
        assert_eq!(tree.subtree_pre_range_of_row(0), (0, 7));
    }

    #[test]
    fn children_of_slices_and_parent_accessors() {
        // 0 -> [1, 2]; 1 -> [3]; 2 -> [4, 5].
        let owned = owned_from_parents(vec![-1, 0, 0, 1, 2, 2]);
        let tree = build_tree(&owned).expect("valid tree");
        assert_eq!(tree.child_offset(), &[0, 2, 3, 5, 5, 5, 5]);
        assert_eq!(tree.child_index(), &[1, 2, 3, 4, 5]);
        assert_eq!(tree.preorder(), &[0, 1, 3, 2, 4, 5]);

        let child_index = tree.child_index();
        let kids0 = tree.children_of(0);
        assert_eq!(kids0, &[1, 2]);
        // Zero-allocation proof: the returned slice points inside child_index at
        // exactly child_offset[0] * size_of::<u32>() bytes.
        let offset_bytes = kids0.as_ptr() as usize - child_index.as_ptr() as usize;
        assert_eq!(
            offset_bytes,
            tree.child_offset()[0] as usize * std::mem::size_of::<u32>()
        );
        let kids2 = tree.children_of(2);
        assert_eq!(kids2, &[4, 5]);
        let offset_bytes_2 = kids2.as_ptr() as usize - child_index.as_ptr() as usize;
        assert_eq!(
            offset_bytes_2,
            tree.child_offset()[2] as usize * std::mem::size_of::<u32>()
        );
        assert_eq!(tree.children_of(1), &[3]);
        assert_eq!(tree.children_of(3), &[] as &[u32]);
        assert_eq!(tree.children_of(4), &[] as &[u32]);
        assert_eq!(tree.children_of(5), &[] as &[u32]);

        assert_eq!(tree.parent_of_row(0), None);
        assert_eq!(tree.parent_of_row(1), Some(0));
        assert_eq!(tree.parent_of_row(2), Some(0));
        assert_eq!(tree.parent_of_row(3), Some(1));
        assert_eq!(tree.parent_of_row(4), Some(2));
        assert_eq!(tree.parent_of_row(5), Some(2));

        let total_children: usize = (0..6u32).map(|row| tree.children_of(row).len()).sum();
        assert_eq!(total_children, tree.child_index().len());
    }

    #[test]
    fn non_preorder_rows_valid_by_default_and_rejected_when_required() {
        // Rows: 0 -> parent 2, 1 -> parent 2, 2 -> root, 3 -> parent 0.
        let owned = owned_from_parents(vec![2, 2, -1, 0]);
        let tree = build_tree(&owned).expect("non-preorder rows are valid by default");
        assert_eq!(tree.root_rows(), &[2]);
        assert_eq!(tree.child_offset(), &[0, 1, 1, 3, 3]);
        assert_eq!(tree.child_index(), &[3, 0, 1]);
        assert_eq!(tree.children_of(2), &[0, 1]);
        assert_eq!(tree.children_of(0), &[3]);
        assert_eq!(tree.preorder(), &[2, 0, 3, 1]);
        assert_eq!(tree.preorder_position_of_row(0), 1);
        assert_eq!(tree.preorder_position_of_row(1), 3);
        assert_eq!(tree.preorder_position_of_row(2), 0);
        assert_eq!(tree.preorder_position_of_row(3), 2);
        assert_eq!(tree.subtree_end_pre(), &[4, 3, 3, 4]);
        assert_eq!(tree.subtree_pre_range_of_row(2), (0, 4));
        assert_eq!(tree.subtree_pre_range_of_row(0), (1, 3));
        assert_eq!(tree.subtree_pre_range_of_row(3), (2, 3));
        assert_eq!(tree.subtree_pre_range_of_row(1), (3, 4));

        assert_eq!(
            build_with(&owned, abi().with_require_preorder(true)),
            Err(V2TreeError::NotPreorder { node: 0, parent: 2 })
        );
    }

    #[test]
    fn require_preorder_checks_parent_row_before_child_row_only() {
        // Row order 0,1,2,3 has parent_row < child_row everywhere but is not the
        // DFS preorder (which is 0,1,3,2); require_preorder enforces the former.
        let owned = owned_from_parents(vec![-1, 0, 0, 1]);
        let tree = build_with(&owned, abi().with_require_preorder(true))
            .expect("topological row order passes require_preorder");
        assert_eq!(tree.preorder(), &[0, 1, 3, 2]);
        assert_ne!(tree.preorder(), &[0, 1, 2, 3]);
        assert_eq!(tree.child_offset(), &[0, 2, 3, 3, 3]);
        assert_eq!(tree.child_index(), &[1, 2, 3]);
    }

    // ---------------------------------------------------------------------
    // Forest / empty
    // ---------------------------------------------------------------------

    #[test]
    fn forest_rejected_by_default() {
        let owned = owned_from_parents(vec![-1, 0, -1]);
        assert_eq!(
            build_tree(&owned),
            Err(V2TreeError::MultipleRoots { count: 2 })
        );
        let single = owned_from_parents(vec![-1, 0, 0]);
        assert!(build_tree(&single).is_ok());
    }

    #[test]
    fn forest_mode_allows_multiple_roots_order_and_ranges() {
        // Roots rows 0 and 2; row 1 child of 0; row 3 child of 2.
        let owned = owned_from_parents(vec![-1, 0, -1, 2]);
        let opts = abi().with_allow_forest(true);
        let tree = build_with(&owned, opts).expect("forest allowed");
        assert_eq!(tree.root_count(), 2);
        assert_eq!(tree.root_rows(), &[0, 2]);
        assert_eq!(tree.child_offset(), &[0, 1, 1, 2, 2]);
        assert_eq!(tree.child_index(), &[1, 3]);
        assert_eq!(tree.preorder(), &[0, 1, 2, 3]);
        assert_eq!(tree.subtree_end_pre(), &[2, 2, 4, 4]);
        assert_eq!(tree.subtree_pre_range_of_row(0), (0, 2));
        assert_eq!(tree.subtree_pre_range_of_row(1), (1, 2));
        assert_eq!(tree.subtree_pre_range_of_row(2), (2, 4));
        assert_eq!(tree.subtree_pre_range_of_row(3), (3, 4));
        assert_eq!(merge_touched_ranges(&[1, 3], &tree).unwrap(), vec![(1, 2), (3, 4)]);
        assert_eq!(merge_touched_ranges(&[0, 3], &tree).unwrap(), vec![(0, 2), (3, 4)]);
        assert_eq!(merge_touched_ranges(&[1, 2], &tree).unwrap(), vec![(1, 4)]);
        assert_eq!(tree.external_preposition(2), Some(2));
        assert_eq!(tree.external_preposition(1), Some(1));
        assert_eq!(tree.external_preposition(3), Some(3));
    }

    #[test]
    fn forest_all_isolated_roots_merges_touched_adjacent() {
        let owned = owned_from_parents(vec![-1, -1, -1]);
        let tree = build_with(&owned, abi().with_allow_forest(true)).expect("forest");
        assert_eq!(tree.child_offset(), &[0, 0, 0, 0]);
        assert_eq!(tree.child_index(), &[] as &[u32]);
        assert_eq!(tree.preorder(), &[0, 1, 2]);
        assert_eq!(tree.subtree_end_pre(), &[1, 2, 3]);
        for row in 0..3u32 {
            assert_eq!(tree.subtree_pre_range_of_row(row), (row as usize, row as usize + 1));
            assert_eq!(tree.children_of(row), &[] as &[u32]);
        }
        assert_eq!(merge_touched_ranges(&[0, 1, 2], &tree).unwrap(), vec![(0, 3)]);
        assert_eq!(merge_touched_ranges(&[2, 0], &tree).unwrap(), vec![(0, 1), (2, 3)]);
    }

    #[test]
    fn empty_tree_rejected_unless_allow_empty() {
        let empty = V2OwnedTreeColumns::initialized(0);
        assert_eq!(build_with(&empty, abi()), Err(V2TreeError::EmptyTree));
        assert_eq!(
            build_with(&empty, abi().with_require_preorder(true)),
            Err(V2TreeError::EmptyTree)
        );
        let tree = build_with(&empty, abi().with_allow_empty(true)).expect("empty allowed");
        assert_eq!(tree.node_count(), 0);
        assert!(tree.is_empty());
        assert_eq!(tree.root_count(), 0);
        assert_eq!(tree.root_rows(), &[] as &[u32]);
        assert_eq!(tree.child_offset(), &[0]);
        assert_eq!(tree.child_index(), &[] as &[u32]);
        assert_eq!(tree.preorder(), &[] as &[u32]);
        assert_eq!(tree.subtree_end_pre(), &[] as &[u32]);
        assert_eq!(tree.external_preposition(0), None);
        assert!(tree.external_to_preposition().is_empty());
        assert_eq!(merge_touched_ranges(&[], &tree).unwrap(), Vec::<(u32, u32)>::new());
        assert_eq!(
            merge_touched_ranges(&[0], &tree),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: 0,
                node_count: 0
            })
        );
        assert_eq!(
            tree.dirty_ancestor_chain(0),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: 0,
                node_count: 0
            })
        );
    }

    // ---------------------------------------------------------------------
    // Length mismatch
    // ---------------------------------------------------------------------

    #[test]
    fn length_mismatch_each_column() {
        let opts = abi();
        macro_rules! assert_mismatch {
            ($field:ident, $column:literal) => {{
                let mut c = owned_from_parents(vec![-1, 0, 0]);
                c.$field.pop();
                assert_eq!(
                    build_with(&c, opts),
                    Err(V2TreeError::LengthMismatch {
                        column: $column,
                        expected: 3,
                        actual: 2,
                    })
                );
            }};
        }
        assert_mismatch!(style_id, "style_id");
        assert_mismatch!(flags, "flags");
        assert_mismatch!(text_run_id, "text_run_id");
        assert_mismatch!(intrinsic_w, "intrinsic_w");
        assert_mismatch!(intrinsic_h, "intrinsic_h");
        assert_mismatch!(col_span, "col_span");
        assert_mismatch!(row_span, "row_span");
        assert_mismatch!(external_node_id, "external_node_id");

        let mut extended = owned_from_parents(vec![-1, 0, 0]);
        extended.flags.push(0);
        assert_eq!(
            build_with(&extended, opts),
            Err(V2TreeError::LengthMismatch {
                column: "flags",
                expected: 3,
                actual: 4,
            })
        );
    }

    #[test]
    fn length_mismatch_parent_shorter_and_validation_order() {
        let opts = abi();
        // parent_index is the reference for n: shorter parent_index flips expected/actual.
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.parent_index.pop();
        assert_eq!(
            build_with(&c, opts),
            Err(V2TreeError::LengthMismatch {
                column: "style_id",
                expected: 2,
                actual: 3,
            })
        );

        // Zero-length parent_index with a non-empty other column -> LengthMismatch,
        // not EmptyTree.
        let mut empty_parent = V2OwnedTreeColumns::initialized(1);
        empty_parent.parent_index.clear();
        assert_eq!(
            build_with(&empty_parent, opts),
            Err(V2TreeError::LengthMismatch {
                column: "style_id",
                expected: 0,
                actual: 1,
            })
        );

        // Length checks run before per-node scalar validation.
        let mut bad = owned_from_parents(vec![-1, 0, 0]);
        bad.flags[0] = u32::MAX;
        bad.row_span.pop();
        assert_eq!(
            build_with(&bad, opts),
            Err(V2TreeError::LengthMismatch {
                column: "row_span",
                expected: 3,
                actual: 2,
            })
        );

        // First mismatching column in the fixed check order wins.
        let mut multi = owned_from_parents(vec![-1, 0, 0]);
        multi.flags.pop();
        multi.external_node_id.pop();
        assert_eq!(
            build_with(&multi, opts),
            Err(V2TreeError::LengthMismatch {
                column: "flags",
                expected: 3,
                actual: 2,
            })
        );
    }

    // ---------------------------------------------------------------------
    // Parent range / cycles / deep iterativity
    // ---------------------------------------------------------------------

    #[test]
    fn parent_out_of_range_values() {
        let opts = abi();
        assert_eq!(
            build_with(&owned_from_parents(vec![-2]), opts),
            Err(V2TreeError::ParentOutOfRange { node: 0, parent: -2 })
        );
        assert_eq!(
            build_with(&owned_from_parents(vec![-1, -2]), opts),
            Err(V2TreeError::ParentOutOfRange { node: 1, parent: -2 })
        );
        assert_eq!(
            build_with(&owned_from_parents(vec![-1, 2]), opts),
            Err(V2TreeError::ParentOutOfRange { node: 1, parent: 2 })
        );
        assert_eq!(
            build_with(&owned_from_parents(vec![1]), opts),
            Err(V2TreeError::ParentOutOfRange { node: 0, parent: 1 })
        );
        assert_eq!(
            build_with(&owned_from_parents(vec![-1, 0, 3]), opts),
            Err(V2TreeError::ParentOutOfRange { node: 2, parent: 3 })
        );
        assert_eq!(
            build_with(&owned_from_parents(vec![-1, i32::MIN]), opts),
            Err(V2TreeError::ParentOutOfRange {
                node: 1,
                parent: i32::MIN
            })
        );
        assert_eq!(
            build_with(&owned_from_parents(vec![-1, 0, i32::MAX]), opts),
            Err(V2TreeError::ParentOutOfRange {
                node: 2,
                parent: i32::MAX
            })
        );
    }

    #[test]
    fn self_loop_detected() {
        assert_eq!(
            build_tree(&owned_from_parents(vec![0])),
            Err(V2TreeError::CycleDetected { start: 0 })
        );
        assert_eq!(
            build_tree(&owned_from_parents(vec![-1, 1, 0])),
            Err(V2TreeError::CycleDetected { start: 1 })
        );
        // Self-parent is reported as a cycle even when require_preorder is on.
        assert_eq!(
            build_with(&owned_from_parents(vec![-1, 1, 0]), abi().with_require_preorder(true)),
            Err(V2TreeError::CycleDetected { start: 1 })
        );
    }

    #[test]
    fn two_cycle_detected() {
        assert_eq!(
            build_tree(&owned_from_parents(vec![-1, 2, 1])),
            Err(V2TreeError::CycleDetected { start: 1 })
        );
        assert_eq!(
            build_tree(&owned_from_parents(vec![1, 0])),
            Err(V2TreeError::CycleDetected { start: 0 })
        );
    }

    #[test]
    fn cycle_disconnected_from_root_detected() {
        // Root 0 -> 1; disconnected cycle 2 -> 3 -> 4 -> 2; row 5 hangs off 2.
        assert_eq!(
            build_tree(&owned_from_parents(vec![-1, 0, 3, 4, 2, 2])),
            Err(V2TreeError::CycleDetected { start: 2 })
        );
        // Lasso: 1000-node chain feeding into a 0 <-> 1 cycle.
        let n = 1000usize;
        let mut parent = vec![0i32; n];
        parent[0] = 1;
        parent[1] = 0;
        for i in 2..n {
            parent[i] = (i - 1) as i32;
        }
        assert_eq!(
            build_tree(&owned_from_parents(parent)),
            Err(V2TreeError::CycleDetected { start: 0 })
        );
    }

    #[test]
    fn deep_chain_200000_validates_without_stack_overflow() {
        let n = 200_000usize;
        let mut parent = vec![0i32; n];
        parent[0] = -1;
        for i in 1..n {
            parent[i] = (i - 1) as i32;
        }
        let owned = owned_from_parents(parent);
        let tree = build_with(&owned, abi().with_require_preorder(true))
            .expect("deep chain must validate iteratively");
        assert_eq!(tree.node_count(), n);
        assert_eq!(tree.root_rows(), &[0]);
        assert_eq!(tree.preorder().len(), n);
        for &position in &[0usize, 1, 2, 100, 99_999, n - 2, n - 1] {
            assert_eq!(tree.preorder_row(position), position as u32);
            assert_eq!(tree.preorder_position_of_row(position as u32), position as u32);
            assert_eq!(tree.subtree_pre_range_of_row(position as u32), (position, n));
            assert_eq!(tree.subtree_end_pre()[position] as usize, n);
            assert_eq!(tree.subtree_size_of_row(position as u32), n - position);
        }
        assert_eq!(tree.subtree_size_of_row(0), n);
        assert_eq!(tree.children_of(12_345), &[12_346u32]);
        assert_eq!(tree.children_of((n - 1) as u32), &[] as &[u32]);
        assert_eq!(tree.child_offset().len(), n + 1);
        assert_eq!(tree.child_offset()[0], 0);
        assert_eq!(tree.child_offset()[n], (n - 1) as u32);
        assert_eq!(tree.child_index().len(), n - 1);

        assert_eq!(merge_touched_ranges(&[0], &tree).unwrap(), vec![(0, n as u32)]);
        assert_eq!(
            merge_touched_ranges(&[(n - 1) as u32, (n - 2) as u32], &tree).unwrap(),
            vec![((n - 2) as u32, n as u32)]
        );
        assert_eq!(
            merge_touched_ranges(&[100, 150], &tree).unwrap(),
            vec![(100, n as u32)]
        );
        assert_eq!(tree.external_preposition(199_999), Some(199_999));
        let chain = tree.dirty_ancestor_chain((n - 1) as u32).unwrap();
        assert_eq!(chain.len(), n);
        assert_eq!(chain[0], (n - 1) as u32);
        assert_eq!(chain[n - 1], 0);
    }

    #[test]
    fn deep_reverse_chain_200000_non_preorder() {
        let n = 200_000usize;
        let mut parent = vec![0i32; n];
        for i in 0..n - 1 {
            parent[i] = (i + 1) as i32;
        }
        parent[n - 1] = -1;
        let owned = owned_from_parents(parent);
        let tree = build_tree(&owned).expect("reverse-row chain must validate iteratively");
        assert_eq!(tree.root_rows(), &[(n - 1) as u32]);
        assert_eq!(tree.preorder_row(0), (n - 1) as u32);
        for &position in &[0usize, 1, 77, 100_000, n - 1] {
            let expected_row = (n - 1 - position) as u32;
            assert_eq!(tree.preorder_row(position), expected_row);
            assert_eq!(tree.preorder_position_of_row(expected_row), position as u32);
            assert_eq!(tree.subtree_end_pre()[position] as usize, n);
            assert_eq!(tree.subtree_pre_range_of_row(expected_row), (position, n));
        }
        assert_eq!(tree.subtree_pre_range_of_row(0), (n - 1, n));
        assert_eq!(tree.subtree_pre_range_of_row((n - 1) as u32), (0, n));
        assert_eq!(tree.children_of((n - 1) as u32), &[(n - 2) as u32]);
        assert_eq!(tree.children_of(0), &[] as &[u32]);
        assert_eq!(
            build_with(&owned, abi().with_require_preorder(true)),
            Err(V2TreeError::NotPreorder { node: 0, parent: 1 })
        );
    }

    #[test]
    fn deep_cycle_200000_detected_without_stack_overflow() {
        let n = 200_000usize;
        let mut parent = vec![0i32; n];
        parent[0] = (n - 1) as i32;
        for i in 1..n {
            parent[i] = (i - 1) as i32;
        }
        assert_eq!(
            build_tree(&owned_from_parents(parent)),
            Err(V2TreeError::CycleDetected { start: 0 })
        );
    }

    // ---------------------------------------------------------------------
    // Column validation
    // ---------------------------------------------------------------------

    #[test]
    fn duplicate_external_id_rejected() {
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.external_node_id = vec![10, 20, 10];
        assert_eq!(build_tree(&c), Err(V2TreeError::DuplicateExternalId(10)));

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.external_node_id = vec![7, 7, 8];
        assert_eq!(build_tree(&c), Err(V2TreeError::DuplicateExternalId(7)));

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.external_node_id = vec![8, 7, 7];
        assert_eq!(build_tree(&c), Err(V2TreeError::DuplicateExternalId(7)));

        // u32::MAX is a legal external id as long as it is unique.
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.external_node_id = vec![u32::MAX, 0, 1];
        let tree = build_tree(&c).expect("unique external ids");
        assert_eq!(tree.external_preposition(u32::MAX), Some(0));
    }

    #[test]
    fn non_finite_intrinsic_rejected() {
        let cases = [
            (f32::NAN, 1.0f32, 0usize),
            (f32::INFINITY, 1.0, 0),
            (1.0, f32::NEG_INFINITY, 1),
            (1.0, f32::NAN, 2),
            // Non-finite wins over negative on the same node.
            (f32::NEG_INFINITY, 1.0, 2),
        ];
        for (w, h, node) in cases {
            let mut c = owned_from_parents(vec![-1, 0, 0]);
            c.intrinsic_w[node] = w;
            c.intrinsic_h[node] = h;
            assert_eq!(
                build_tree(&c),
                Err(V2TreeError::NonFiniteIntrinsic { node }),
                "w={w} h={h} node={node}"
            );
        }
    }

    #[test]
    fn negative_intrinsic_rejected_and_negative_zero_accepted() {
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.intrinsic_w[1] = -0.5;
        assert_eq!(build_tree(&c), Err(V2TreeError::NegativeIntrinsic { node: 1 }));

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.intrinsic_h[2] = -1.0e-6;
        assert_eq!(build_tree(&c), Err(V2TreeError::NegativeIntrinsic { node: 2 }));

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.intrinsic_w[0] = -0.0;
        c.intrinsic_h[1] = -0.0;
        assert!(build_tree(&c).is_ok(), "-0.0 intrinsic is accepted");

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.intrinsic_w[2] = 300.0;
        c.intrinsic_h[2] = 150.0;
        assert!(build_tree(&c).is_ok(), "positive finite intrinsic is accepted");
    }

    #[test]
    fn invalid_span_zero_rejected() {
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.col_span[1] = 0;
        assert_eq!(
            build_tree(&c),
            Err(V2TreeError::InvalidSpan {
                node: 1,
                col_span: 0,
                row_span: 1
            })
        );

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.row_span[2] = 0;
        assert_eq!(
            build_tree(&c),
            Err(V2TreeError::InvalidSpan {
                node: 2,
                col_span: 1,
                row_span: 0
            })
        );

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.col_span[0] = 0;
        c.row_span[0] = 0;
        assert_eq!(
            build_tree(&c),
            Err(V2TreeError::InvalidSpan {
                node: 0,
                col_span: 0,
                row_span: 0
            })
        );

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.col_span[1] = u16::MAX;
        c.row_span[1] = u16::MAX;
        assert!(build_tree(&c).is_ok(), "non-zero spans up to u16::MAX accepted");
    }

    #[test]
    fn unknown_flag_bits_rejected_and_all_known_accepted() {
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.flags[1] = V2_KNOWN_FLAGS_MASK | (1 << 11);
        assert_eq!(
            build_tree(&c),
            Err(V2TreeError::UnknownFlags {
                node: 1,
                bits: 1 << 11
            })
        );

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.flags[2] = V2NodeFlags::FIXED | (1 << 31);
        assert_eq!(
            build_tree(&c),
            Err(V2TreeError::UnknownFlags {
                node: 2,
                bits: 1 << 31
            })
        );

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.flags[0] = u32::MAX;
        assert_eq!(
            build_tree(&c),
            Err(V2TreeError::UnknownFlags {
                node: 0,
                bits: u32::MAX & !V2_KNOWN_FLAGS_MASK
            })
        );

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.flags = vec![V2_KNOWN_FLAGS_MASK; 3];
        assert!(build_tree(&c).is_ok(), "all known flags accepted");
    }

    #[test]
    fn style_id_out_of_range_with_style_count() {
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.style_id = vec![0, 2, 3];
        let opts = abi().with_style_count(3);
        assert_eq!(
            build_with(&c, opts),
            Err(V2TreeError::StyleIdOutOfRange {
                node: 2,
                style_id: 3,
                style_count: 3
            })
        );
        c.style_id = vec![0, 2, 2];
        assert!(build_with(&c, opts).is_ok());

        // Default options do not bound style ids.
        c.style_id = vec![u32::MAX, 0, 1];
        assert!(build_with(&c, abi()).is_ok());

        // style_count == 0 rejects every node.
        let mut single = owned_from_parents(vec![-1]);
        single.style_id = vec![0];
        assert_eq!(
            build_with(&single, abi().with_style_count(0)),
            Err(V2TreeError::StyleIdOutOfRange {
                node: 0,
                style_id: 0,
                style_count: 0
            })
        );
    }

    #[test]
    fn error_precedence_is_deterministic() {
        let opts = abi();

        // Parent range check runs before scalar columns on the same row.
        let mut c = owned_from_parents(vec![-1, 5, 0]);
        c.flags[1] = u32::MAX;
        assert_eq!(
            build_with(&c, opts),
            Err(V2TreeError::ParentOutOfRange { node: 1, parent: 5 })
        );

        // Flags before intrinsic before span before duplicate external id on the same row.
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.flags[2] = 1 << 12;
        c.intrinsic_w[2] = -1.0;
        assert_eq!(
            build_with(&c, opts),
            Err(V2TreeError::UnknownFlags {
                node: 2,
                bits: 1 << 12
            })
        );

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.intrinsic_w[2] = -1.0;
        c.col_span[2] = 0;
        assert_eq!(
            build_with(&c, opts),
            Err(V2TreeError::NegativeIntrinsic { node: 2 })
        );

        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.col_span[2] = 0;
        let duplicate = c.external_node_id[0];
        c.external_node_id[2] = duplicate;
        assert_eq!(
            build_with(&c, opts),
            Err(V2TreeError::InvalidSpan {
                node: 2,
                col_span: 0,
                row_span: 1
            })
        );

        // Earlier rows win over later rows.
        let mut c = owned_from_parents(vec![-1, 0, 0]);
        c.intrinsic_w[1] = -1.0;
        c.flags[2] = 1 << 12;
        assert_eq!(
            build_with(&c, opts),
            Err(V2TreeError::NegativeIntrinsic { node: 1 })
        );
    }

    // ---------------------------------------------------------------------
    // Subtree intervals (brute-force verified)
    // ---------------------------------------------------------------------

    #[test]
    fn subtree_ranges_balanced_tree_match_brute_force() {
        let n = 63usize;
        let owned = balanced_tree_reversed_rows(n);
        let tree = build_tree(&owned).expect("valid balanced tree");

        let mut seen = vec![false; n];
        for position in 0..n {
            let row = tree.preorder_row(position) as usize;
            assert!(!seen[row]);
            seen[row] = true;
            assert_eq!(tree.preorder_position_of_row(row as u32) as usize, position);
            let end = tree.subtree_end_pre()[position] as usize;
            assert!(end >= position + 1);
            assert!(end <= n);
        }
        assert!(seen.iter().all(|&flag| flag));

        for row in 0..n {
            let position = tree.preorder_position_of_row(row as u32) as usize;
            let (lo, hi) = tree.subtree_pre_range_of_row(row as u32);
            assert_eq!(lo, position);
            let mut expected = brute_force_subtree_rows(&owned.parent_index, row);
            expected.sort_unstable();
            let mut actual: Vec<usize> = tree.preorder()[lo..hi]
                .iter()
                .map(|&r| r as usize)
                .collect();
            actual.sort_unstable();
            assert_eq!(actual, expected, "row {row} subtree rows");
            assert_eq!(hi - lo, expected.len());
            assert_eq!(tree.subtree_size_of_row(row as u32), expected.len());
        }

        // Nested-or-disjoint interval property for every pair.
        for a in 0..n {
            let (a_lo, a_hi) = tree.subtree_pre_range_of_position(a);
            for b in 0..n {
                let (b_lo, b_hi) = tree.subtree_pre_range_of_position(b);
                let disjoint = a_hi <= b_lo || b_hi <= a_lo;
                let a_contains_b = a_lo <= b_lo && b_hi <= a_hi;
                let b_contains_a = b_lo <= a_lo && a_hi <= b_hi;
                assert!(
                    disjoint || a_contains_b || b_contains_a,
                    "intervals for positions {a} [{a_lo},{a_hi}) and {b} [{b_lo},{b_hi}) must nest or be disjoint"
                );
            }
        }

        assert!(matches!(
            build_with(&owned, abi().with_require_preorder(true)),
            Err(V2TreeError::NotPreorder { .. })
        ));
    }

    #[test]
    fn subtree_ranges_star_tree_and_leaf_ranges() {
        let n = 101usize;
        let mut parent = vec![0i32; n];
        parent[0] = -1;
        let owned = owned_from_parents(parent);
        let tree = build_with(&owned, abi().with_require_preorder(true)).expect("star tree");

        let expected_preorder: Vec<u32> = (0..n as u32).collect();
        assert_eq!(tree.preorder(), expected_preorder.as_slice());
        let expected_offsets: Vec<u32> = (0..=n)
            .map(|i| if i == 0 { 0 } else { (n - 1) as u32 })
            .collect();
        assert_eq!(tree.child_offset(), expected_offsets.as_slice());
        let expected_children: Vec<u32> = (1..n as u32).collect();
        assert_eq!(tree.child_index(), expected_children.as_slice());
        assert_eq!(tree.children_of(0), expected_children.as_slice());

        assert_eq!(tree.subtree_pre_range_of_row(0), (0, n));
        assert_eq!(tree.subtree_size_of_row(0), n);
        for row in 1..n as u32 {
            assert_eq!(tree.children_of(row), &[] as &[u32]);
            assert_eq!(
                tree.subtree_pre_range_of_row(row),
                (row as usize, row as usize + 1)
            );
            assert_eq!(tree.subtree_size_of_row(row), 1);
        }
    }

    #[test]
    fn subtree_ranges_permuted_chain_match_brute_force() {
        let n = 50usize;
        let owned = permuted_chain_tree(n);
        let tree = build_tree(&owned).expect("valid permuted chain");
        let row_of = |logical: usize| -> usize { (logical * 17 + 5) % n };
        assert_eq!(tree.root_rows(), &[row_of(0) as u32]);

        for row in 0..n {
            let logical = (0..n).find(|&l| row_of(l) == row).unwrap();
            assert_eq!(
                tree.subtree_size_of_row(row as u32),
                n - logical,
                "row {row} logical {logical}"
            );
            let (lo, hi) = tree.subtree_pre_range_of_row(row as u32);
            let mut expected = brute_force_subtree_rows(&owned.parent_index, row);
            expected.sort_unstable();
            let mut actual: Vec<usize> = tree.preorder()[lo..hi]
                .iter()
                .map(|&r| r as usize)
                .collect();
            actual.sort_unstable();
            assert_eq!(actual, expected, "row {row} logical {logical}");
        }
    }

    // ---------------------------------------------------------------------
    // Touched range merging
    // ---------------------------------------------------------------------

    #[test]
    fn touched_ranges_merge_adjacent_siblings() {
        // 0 -> [1, 2, 3].
        let owned = owned_from_parents(vec![-1, 0, 0, 0]);
        let tree = build_tree(&owned).expect("valid tree");
        assert_eq!(merge_touched_ranges(&[1, 2], &tree).unwrap(), vec![(1, 3)]);
        assert_eq!(tree.merge_touched_ranges(&[1, 2, 3]).unwrap(), vec![(1, 4)]);
        assert_eq!(merge_touched_ranges(&[2, 1], &tree).unwrap(), vec![(1, 3)]);
        assert_eq!(
            merge_touched_ranges(&[3, 1], &tree).unwrap(),
            vec![(1, 2), (3, 4)]
        );
        assert_eq!(
            merge_touched_ranges(&[], &tree).unwrap(),
            Vec::<(u32, u32)>::new()
        );
        assert_eq!(merge_touched_ranges(&[0], &tree).unwrap(), vec![(0, 4)]);
        assert_eq!(merge_touched_ranges(&[0, 2], &tree).unwrap(), vec![(0, 4)]);
    }

    #[test]
    fn touched_ranges_nested_subtree_absorbed_into_ancestor() {
        // 0 -> [1, 2]; 1 -> [3, 4]; 3 -> [5].
        // Preorder: 0,1,3,5,4,2 ; row1 subtree = [1,5), row3 = [2,4), row5 = [3,4).
        let owned = owned_from_parents(vec![-1, 0, 0, 1, 1, 3]);
        let tree = build_tree(&owned).expect("valid tree");
        assert_eq!(tree.preorder(), &[0, 1, 3, 5, 4, 2]);
        assert_eq!(tree.subtree_pre_range_of_row(1), (1, 5));
        assert_eq!(tree.subtree_pre_range_of_row(3), (2, 4));

        assert_eq!(merge_touched_ranges(&[5, 1], &tree).unwrap(), vec![(1, 5)]);
        assert_eq!(merge_touched_ranges(&[1, 3], &tree).unwrap(), vec![(1, 5)]);
        assert_eq!(merge_touched_ranges(&[3, 5, 4], &tree).unwrap(), vec![(2, 5)]);
        assert_eq!(merge_touched_ranges(&[4, 5], &tree).unwrap(), vec![(3, 5)]);
        assert_eq!(merge_touched_ranges(&[2, 4], &tree).unwrap(), vec![(4, 6)]);
        assert_eq!(
            merge_touched_ranges(&[5, 2], &tree).unwrap(),
            vec![(3, 4), (5, 6)]
        );
        assert_eq!(merge_touched_ranges(&[1, 1, 5, 1], &tree).unwrap(), vec![(1, 5)]);
    }

    #[test]
    fn touched_ranges_disjoint_stay_separate() {
        // 0 -> [1, 2]; 1 -> [3]; 2 -> [4].
        // Preorder: 0,1,3,2,4 ; row1 = [1,3), row3 = [2,3), row2 = [3,5), row4 = [4,5).
        let owned = owned_from_parents(vec![-1, 0, 0, 1, 2]);
        let tree = build_tree(&owned).expect("valid tree");
        assert_eq!(tree.preorder(), &[0, 1, 3, 2, 4]);
        assert_eq!(
            merge_touched_ranges(&[1, 4], &tree).unwrap(),
            vec![(1, 3), (4, 5)]
        );
        assert_eq!(
            merge_touched_ranges(&[4, 1], &tree).unwrap(),
            vec![(1, 3), (4, 5)]
        );
        assert_eq!(
            merge_touched_ranges(&[3, 4], &tree).unwrap(),
            vec![(2, 3), (4, 5)]
        );
        // row3 [2,3) touches row2 [3,5) -> merge.
        assert_eq!(merge_touched_ranges(&[3, 2], &tree).unwrap(), vec![(2, 5)]);
        // row3 is contained in row1 -> absorbed.
        assert_eq!(merge_touched_ranges(&[3, 1], &tree).unwrap(), vec![(1, 3)]);
    }

    #[test]
    fn touched_ranges_out_of_range_returns_err() {
        let owned = owned_from_parents(vec![-1, 0, 0, 0]);
        let tree = build_tree(&owned).expect("valid tree");
        assert_eq!(
            merge_touched_ranges(&[0, 4], &tree),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: 4,
                node_count: 4
            })
        );
        assert_eq!(
            merge_touched_ranges(&[1, 99], &tree),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: 99,
                node_count: 4
            })
        );
        assert_eq!(
            merge_touched_ranges(&[u32::MAX], &tree),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: u32::MAX,
                node_count: 4
            })
        );
        assert_eq!(
            tree.merge_touched_ranges(&[3, 4]),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: 4,
                node_count: 4
            })
        );
        assert!(merge_touched_ranges(&[0, 1, 2, 3], &tree).is_ok());
    }

    #[test]
    fn touched_ranges_bruteforce_equivalence_on_shapes() {
        // Balanced tree with reversed rows (31 nodes).
        let balanced = balanced_tree_reversed_rows(31);
        let balanced_tree = build_tree(&balanced).expect("balanced tree");
        let balanced_root = balanced_tree.root_rows()[0];
        let balanced_dirty = vec![30, 14, 7, 0, 22, 22, 5, 19];
        assert_eq!(
            merge_touched_ranges(&balanced_dirty, &balanced_tree).unwrap(),
            brute_force_merged_ranges(&balanced.parent_index, &balanced_tree, &balanced_dirty)
        );
        assert_eq!(
            merge_touched_ranges(&[balanced_root], &balanced_tree).unwrap(),
            vec![(0, 31)]
        );
        let all_rows: Vec<u32> = (0..31u32).rev().collect();
        assert_eq!(
            merge_touched_ranges(&all_rows, &balanced_tree).unwrap(),
            vec![(0, 31)]
        );
        assert_eq!(
            merge_touched_ranges(&[], &balanced_tree).unwrap(),
            Vec::<(u32, u32)>::new()
        );

        // Permuted chain (50 nodes).
        let chain = permuted_chain_tree(50);
        let chain_tree = build_tree(&chain).expect("permuted chain");
        let chain_dirty = vec![49, 10, 25, 0, 33, 10];
        assert_eq!(
            merge_touched_ranges(&chain_dirty, &chain_tree).unwrap(),
            brute_force_merged_ranges(&chain.parent_index, &chain_tree, &chain_dirty)
        );
        let chain_all: Vec<u32> = (0..50u32).collect();
        assert_eq!(
            merge_touched_ranges(&chain_all, &chain_tree).unwrap(),
            vec![(0, 50)]
        );
    }

    #[test]
    fn dirty_ancestor_chain_upward() {
        // 0 -> [1, 2]; 1 -> [3, 4]; 3 -> [5].
        let owned = owned_from_parents(vec![-1, 0, 0, 1, 1, 3]);
        let tree = build_tree(&owned).expect("valid tree");
        assert_eq!(tree.dirty_ancestor_chain(5).unwrap(), vec![5, 3, 1, 0]);
        assert_eq!(tree.dirty_ancestor_chain(3).unwrap(), vec![3, 1, 0]);
        assert_eq!(tree.dirty_ancestor_chain(0).unwrap(), vec![0]);
        assert_eq!(tree.dirty_ancestor_chain(2).unwrap(), vec![2, 0]);
        assert_eq!(tree.dirty_ancestor_chain(4).unwrap(), vec![4, 1, 0]);
        assert_eq!(
            tree.dirty_ancestor_chain(6),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: 6,
                node_count: 6
            })
        );
        assert_eq!(
            tree.dirty_ancestor_chain(u32::MAX),
            Err(V2TreeError::DirtyRowOutOfRange {
                row: u32::MAX,
                node_count: 6
            })
        );
    }

    #[test]
    fn external_to_preposition_lookup() {
        // 0 -> [1, 2]; 1 -> [3]. Preorder: 0,1,3,2 -> positions row0=0,row1=1,row2=3,row3=2.
        let mut owned = owned_from_parents(vec![-1, 0, 0, 1]);
        owned.external_node_id = vec![1000, 42, 43, 77];
        let tree = build_tree(&owned).expect("valid tree");
        assert_eq!(tree.external_preposition(1000), Some(0));
        assert_eq!(tree.external_preposition(42), Some(1));
        assert_eq!(tree.external_preposition(43), Some(3));
        assert_eq!(tree.external_preposition(77), Some(2));
        assert_eq!(tree.external_preposition(5), None);
        let map = tree.external_to_preposition();
        assert_eq!(map.len(), 4);
        assert_eq!(map.get(&42), Some(&1));
        assert_eq!(map.get(&43), Some(&3));

        // Forest: roots rows 0 and 2, external ids map to preorder positions.
        let mut forest = owned_from_parents(vec![-1, 0, -1]);
        forest.external_node_id = vec![9, 10, 11];
        let forest_tree = build_with(&forest, abi().with_allow_forest(true)).expect("forest");
        assert_eq!(forest_tree.external_preposition(9), Some(0));
        assert_eq!(forest_tree.external_preposition(10), Some(1));
        assert_eq!(forest_tree.external_preposition(11), Some(2));
    }
}

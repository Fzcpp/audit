// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! M1504：`::before` / `::after` 伪元素盒合成（Rust 侧展开 ABI v2 输入行）。
//!
//! 对应 `docs/ARCHITECTURE-NO-COMPROMISE.md` §3.3.1「伪元素输入」与 §3.3.2「输出列
//! `pseudo_kind` / `origin_index`」：宿主把每个文档节点的伪元素样式描述为
//! [`OriginPseudoSpecs`]（按**原始输入行号**索引），本模块把 `::before` / `::after`
//! 合成盒展开进 ABI v2 节点输入行。
//!
//! # 输出列
//!
//! 输出 [`ExpandedNodeRow`] 在输入节点列字段（`parent_index` / `style_id` / `flags` /
//! `text_run_id` / `intrinsic_w/h` / `external_node_id`）之外增加两列：
//!
//! - `pseudo_kind`：`0` = 真实节点（[`PSEUDO_KIND_NONE`]），`1` = `::before`
//!   （[`PSEUDO_KIND_BEFORE`]），`2` = `::after`（[`PSEUDO_KIND_AFTER`]）；
//! - `origin_index`：来源元素的**原始输入行号**。真实行 = 自身原始行号；伪行 = 其来源
//!   元素（origin）的原始行号。
//!
//! 伪行 `flags` 直接复用 [`V2NodeFlags`] 的 kind 位（bit 5 = `PSEUDO_BEFORE`、bit 6 =
//! `PSEUDO_AFTER`），与 `v2_tree` 节点列编码一致；`pseudo_kind` 列与 `flags` kind 位
//! 一一对应（见 [`pseudo_kind_flag_bits`]），两 kind 位互斥且真实行两位均为 0。
//!
//! 另提供两张回映射表：
//!
//! - `source_row_of_expanded`：`Some(original_row)` 表示真实行、`None` 表示合成伪行；
//! - `original_row_to_expanded`：原始输入行号 → 其在展开结果中的前序行号（宿主把布局
//!   输出回映射到文档节点时使用）。
//!
//! # 伪元素输入语义
//!
//! - [`OriginPseudoSpecs::before`] / [`OriginPseudoSpecs::after`]：`None` 等价 CSS
//!   `content: none`，**不生成**伪盒；`Some(spec)` 表示 `content` 存在（含空字符串文本
//!   `text_run_id: Some(id)` 或无文本替换盒 `text_run_id: None`）。
//! - [`PseudoBoxSpec::text_run_id`]：`Some(id)` 表示伪盒带文本运行表行号 `id`（含 `0`；
//!   `Some(u32::MAX)` 与哨兵 [`NONE_TEXT_RUN`] 冲突，报 [`PseudoBoxError::InvalidTextRunId`]），
//!   输出行置 `V2NodeFlags::HAS_TEXT` 位并写 `text_run_id = id`；`None` 表示无文本内容，
//!   输出行不置 `HAS_TEXT` 位并写 `text_run_id = NONE_TEXT_RUN`（`u32::MAX`，与 `v2_tree`
//!   同值）。
//! - [`PseudoBoxSpec::flags_extra`]：伪样式携带的其它节点标志位，只允许
//!   [`PSEUDO_FLAGS_EXTRA_ALLOWED_MASK`] 中的位（`FIXED` / `ABSOLUTE` / `STICKY` /
//!   `FIRST_LINE` / `TRANSFORM_CB` / `REPLACED_INTRINSIC` / `HAS_ORDER`）。`HAS_TEXT`
//!   由 `text_run_id` 计算、`DISPLAY_NONE` 由 `display_none` 字段控制、kind 位由模块写入，
//!   这三类位出现在 `flags_extra` 中一律报 [`PseudoBoxError::InvalidFlags`]。
//! - 伪行 `external_node_id` 固定为 [`NONE_EXTERNAL_NODE_ID`]（`u32::MAX`）：伪盒没有文档
//!   节点，宿主据 `origin_index` + `pseudo_kind` 回映射到来源 DOM 节点；真实行的
//!   `external_node_id` 原样透传。（后续若把展开行直接喂给要求 `external_node_id` 全树
//!   唯一的 `v2_tree` 校验器，调用方需把哨兵重映射为合成唯一 id。）
//! - `specs` 仅按原始输入行号索引：`specs.len()` 可短于 `nodes.len()`（缺失表项视为
//!   [`OriginPseudoSpecs::default`]，无伪盒），也可更长（下标 `>= nodes.len()` 的表项永远
//!   不参与展开也不参与校验——伪元素不能有自己的伪元素，不会出现嵌套伪行）。
//!
//! # display:none 策略
//!
//! - 真实输入行**永远原样保留**（含 `DISPLAY_NONE` 位与 `display:none` 子树内的真实行），
//!   便于宿主用 `original_row_to_expanded` 回映射每一原始行。
//! - 来源元素自身或其任一祖先带 `DISPLAY_NONE` 位时，该来源的 `::before` / `::after`
//!   一律不发射（`display:none` 子树不生成任何盒，其内部的伪元素同样不生成盒）。
//! - `spec.display_none == true` 时该伪盒永不发射（不产生任何行，也不写 `DISPLAY_NONE`
//!   位到任何伪行）。
//! - 所有**被查询**的 spec（`specs[0..min(specs.len(), nodes.len())]`）无论是否会被
//!   display:none 抑制都先校验，非法输入 fail-closed。
//!
//! # 前序顺序与 CSR
//!
//! 展开顺序为确定性**前序 DFS**（CSS 生成内容 / 盒子树顺序）：根按原始行号升序，子按
//! 原始行号升序；每个来源节点输出
//! `[来源真实行] -> [::before 伪行（若有且未抑制）] -> [各真实子子树（各自递归展开其伪行）] -> [::after 伪行（若有且未抑制）]`。
//! 伪元素不能有嵌套伪元素，故伪行总是来源真实行的直接子、且无子节点。伪行的
//! `parent_index` 指向来源真实行在**展开结果**中的行号（不是原始行号）。展开结果保持
//! 「根数不变」与「每个父行号 < 子行号」的前序不变量，且子树在展开行区间内连续。
//!
//! [`PseudoExpansion::build_children_csr`] 由展开行 `parent_index` 计数排序生成 `child_offset`
//! （长度 `rows.len() + 1`）与 `child_index`（子行号按展开行号升序，即前序子顺序）。
//! 该构建器要求前序不变量 `parent_index == -1 || parent_index < row_index`，违反（含
//! 父行在后、自指或越界）报 [`PseudoBoxError::ParentOutOfRange`]。
//!
//! # 校验、失败关闭与复杂度
//!
//! 校验顺序（逐原始行升序，行内固定）：`parent_index` 范围 → `flags` → `intrinsic_w/h`
//! 有限且非负 → `style_id < style_count` → `before` spec → `after` spec（spec 内顺序：
//! `flags_extra` → `intrinsic_w/h` → `style_id` → `text_run_id`）。逐行校验通过后做全局
//! 迭代环检测（[`PseudoBoxError::CycleDetected`]，`index` 为所检出环上最小的原始行号）。
//!
//! 所有图遍历（环检测、`display:none` 传播、前序展开、CSR 构建）都用显式 `Vec` 栈迭代，
//! 绝不递归：100,000 层深链与任意环图都不会栈溢出或死循环；输出全为平坦 `Vec`，析构同样
//! 不递归。空输入返回空展开（`child_offset == [0]`）；非空无环父链必至少有一个根。
#![allow(dead_code)]

use crate::v2_tree::{V2NodeFlags, NONE_TEXT_RUN};
use std::fmt;

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

/// `pseudo_kind` 列值：真实节点（非伪元素）。
pub const PSEUDO_KIND_NONE: u32 = 0;
/// `pseudo_kind` 列值：`::before` 伪盒。
pub const PSEUDO_KIND_BEFORE: u32 = 1;
/// `pseudo_kind` 列值：`::after` 伪盒。
pub const PSEUDO_KIND_AFTER: u32 = 2;

/// 伪行 `external_node_id` 哨兵（伪盒无文档节点；真实行原样透传自身 id）。
pub const NONE_EXTERNAL_NODE_ID: u32 = u32::MAX;

/// `PseudoBoxSpec::flags_extra` 允许携带的节点标志位（与 [`V2NodeFlags::KNOWN_MASK`] 对齐：
/// 除 `HAS_TEXT` / `DISPLAY_NONE` / 伪 kind 位之外的全部已知位）。
pub const PSEUDO_FLAGS_EXTRA_ALLOWED_MASK: u32 = V2NodeFlags::KNOWN_MASK
    & !(V2NodeFlags::HAS_TEXT | V2NodeFlags::DISPLAY_NONE | V2NodeFlags::PSEUDO_KIND_MASK);

/// `PseudoBoxSpec::flags_extra` 禁止携带的已知位：`HAS_TEXT` 由 `text_run_id` 计算，
/// `DISPLAY_NONE` 由 `display_none` 字段控制，kind 位由模块按 `before` / `after` 写入。
pub const PSEUDO_FLAGS_EXTRA_FORBIDDEN_MASK: u32 =
    V2NodeFlags::HAS_TEXT | V2NodeFlags::DISPLAY_NONE | V2NodeFlags::PSEUDO_KIND_MASK;

/// `pseudo_kind` 列值 → `flags` 中的 kind 位（bit 5 = `PSEUDO_BEFORE`、bit 6 = `PSEUDO_AFTER`）。
/// 仅 [`PSEUDO_KIND_BEFORE`] / [`PSEUDO_KIND_AFTER`] 有效，其余值返回 0（模块永不产出）。
pub const fn pseudo_kind_flag_bits(kind: u32) -> u32 {
    match kind {
        PSEUDO_KIND_BEFORE => V2NodeFlags::PSEUDO_BEFORE,
        PSEUDO_KIND_AFTER => V2NodeFlags::PSEUDO_AFTER,
        _ => 0,
    }
}

// ---------------------------------------------------------------------------
// Input / output / error types
// ---------------------------------------------------------------------------

/// 错误位置槽位：区分出错值来自原始节点行还是该行的 `::before` / `::after` 伪样式。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PseudoSlot {
    /// 原始输入节点行 `nodes[index]`。
    Row,
    /// 原始行 `index` 的 `::before` 伪样式 `specs[index].before`。
    BeforeSpec,
    /// 原始行 `index` 的 `::after` 伪样式 `specs[index].after`。
    AfterSpec,
}

/// 单个伪元素（`::before` 或 `::after`）的盒样式输入。
///
/// `text_run_id`：`Some(id)` = 带文本运行表行号 `id` 的内容（`0` 合法；`Some(u32::MAX)` 与
/// 哨兵冲突被拒绝）；`None` = 无文本内容（例如仅装饰/替换盒），输出写
/// `NONE_TEXT_RUN (u32::MAX)` 且不置 `HAS_TEXT`。
///
/// `display_none`：`true` 时该伪盒不生成任何输出行（CSS `display:none` 生成盒不产生盒）；
/// `false` 时才可能发射。`flags_extra` 仅允许 [`PSEUDO_FLAGS_EXTRA_ALLOWED_MASK`] 内的位。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PseudoBoxSpec {
    pub style_id: u32,
    pub text_run_id: Option<u32>,
    pub display_none: bool,
    pub flags_extra: u32,
    pub intrinsic_w: f32,
    pub intrinsic_h: f32,
}

/// 一个来源元素的伪元素样式描述（按原始输入行号索引）。
///
/// `None` = CSS `content: none`（不生成伪盒）；`Some(spec)` = `content` 存在（含空字符串
/// 文本或纯替换盒），是否发射还受 `spec.display_none` 与来源/祖先 `display:none` 抑制。
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct OriginPseudoSpecs {
    pub before: Option<PseudoBoxSpec>,
    pub after: Option<PseudoBoxSpec>,
}

/// 原始输入节点行（ABI v2 节点列的每节点一行，不含伪元素列）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PseudoInputRow {
    /// 父原始行号：`-1` 为根，其余必须在 `[0, nodes.len())`。
    pub parent_index: i32,
    pub style_id: u32,
    /// 节点 flags，见 [`V2NodeFlags`]；不得含未知位或伪 kind 位（伪 kind 位只属于合成伪行）。
    pub flags: u32,
    /// 文本运行表行号，缺失用 [`NONE_TEXT_RUN`]。
    pub text_run_id: u32,
    pub intrinsic_w: f32,
    pub intrinsic_h: f32,
    pub external_node_id: u32,
}

/// 展开后的平坦节点输入行（真实行 + 合成伪行，按前序排列）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExpandedNodeRow {
    /// 展开结果中的父行号（`-1` 为根）；伪行指向其来源真实行的展开行号。
    pub parent_index: i32,
    pub style_id: u32,
    /// 真实行原样透传输入 flags；伪行 = `flags_extra | kind 位 | (HAS_TEXT 若 text_run_id 为 Some)`。
    pub flags: u32,
    pub text_run_id: u32,
    pub intrinsic_w: f32,
    pub intrinsic_h: f32,
    /// 真实行透传输入 `external_node_id`；伪行为 [`NONE_EXTERNAL_NODE_ID`]。
    pub external_node_id: u32,
    /// [`PSEUDO_KIND_NONE`] / [`PSEUDO_KIND_BEFORE`] / [`PSEUDO_KIND_AFTER`]。
    pub pseudo_kind: u32,
    /// 来源元素的原始输入行号（真实行 = 自身原始行号，伪行 = 其来源元素原始行号）。
    pub origin_index: u32,
}

impl ExpandedNodeRow {
    /// 该展开行是否为合成伪行。
    pub fn is_pseudo(&self) -> bool {
        self.pseudo_kind != PSEUDO_KIND_NONE
    }
}

/// 展开行的 children CSR（`child_offset` 长度 `rows.len() + 1`，`child_index` 长度
/// `rows.len() - root_count`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChildrenCsr {
    pub child_offset: Vec<u32>,
    pub child_index: Vec<u32>,
}

impl ChildrenCsr {
    /// 节点 `node` 的子展开行号切片（按展开行号升序 = 前序子顺序）。
    pub fn children(&self, node: usize) -> &[u32] {
        let start = self.child_offset[node] as usize;
        let end = self.child_offset[node + 1] as usize;
        &self.child_index[start..end]
    }

    /// CSR 覆盖的节点数。
    pub fn node_count(&self) -> usize {
        self.child_offset.len().saturating_sub(1)
    }
}

/// 伪盒合成的失败原因（全部为结构化错误，绝不 panic、绝不产出部分结果）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PseudoBoxError {
    /// 输入行 `index` 的 `parent_index` 越界（`synthesize` 要求 `-1` 或 `[0, n)`；
    /// [`PseudoExpansion::build_children_csr`] 还要求 `parent_index < row_index` 的前序不变量）。
    ParentOutOfRange { index: u32, parent_index: i32 },
    /// 父链成环（含自环）；`index` 为所检出环上最小的原始行号。
    CycleDetected { index: u32 },
    /// `intrinsic_w` 或 `intrinsic_h` 为 NaN/±Inf；`index` 为原始行号，`slot` 指出槽位。
    NonFiniteIntrinsic { index: u32, slot: PseudoSlot },
    /// `intrinsic_w` 或 `intrinsic_h` 为负（`-0.0` 不算负，与 `v2_tree` 一致）。
    NegativeIntrinsic { index: u32, slot: PseudoSlot },
    /// `flags` / `flags_extra` 含非法位；`bits` 仅含违规位（未知位与/或禁止位）。
    InvalidFlags { index: u32, slot: PseudoSlot, bits: u32 },
    /// `style_id >= style_count`；`index` 为原始行号，`slot` 指出槽位。
    StyleIdOutOfRange { index: u32, slot: PseudoSlot, style_id: u32, style_count: u32 },
    /// `PseudoBoxSpec::text_run_id` 为 `Some(NONE_TEXT_RUN)`（`u32::MAX` 是缺失哨兵）。
    InvalidTextRunId { index: u32, slot: PseudoSlot, text_run_id: u32 },
    /// 行数超出 u32 索引容量。
    TooManyRows { count: usize },
}

impl fmt::Display for PseudoBoxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PseudoBoxError::ParentOutOfRange { index, parent_index } => {
                write!(f, "row {index} has out-of-range parent_index {parent_index}")
            }
            PseudoBoxError::CycleDetected { index } => {
                write!(f, "parent cycle detected involving row {index}")
            }
            PseudoBoxError::NonFiniteIntrinsic { index, slot } => {
                write!(f, "{slot:?} at row {index} has non-finite intrinsic size")
            }
            PseudoBoxError::NegativeIntrinsic { index, slot } => {
                write!(f, "{slot:?} at row {index} has negative intrinsic size")
            }
            PseudoBoxError::InvalidFlags { index, slot, bits } => {
                write!(f, "{slot:?} at row {index} has invalid flags bits 0x{bits:08x}")
            }
            PseudoBoxError::StyleIdOutOfRange {
                index,
                slot,
                style_id,
                style_count,
            } => write!(
                f,
                "{slot:?} at row {index} style_id {style_id} is out of range for style_count {style_count}"
            ),
            PseudoBoxError::InvalidTextRunId { index, slot, text_run_id } => write!(
                f,
                "{slot:?} at row {index} text_run_id {text_run_id} collides with NONE_TEXT_RUN sentinel"
            ),
            PseudoBoxError::TooManyRows { count } => {
                write!(f, "row count {count} exceeds u32 index capacity")
            }
        }
    }
}

impl std::error::Error for PseudoBoxError {}

/// 伪盒合成的完整结果：前序展开行 + 双回映射表 + children CSR。
#[derive(Clone, Debug, PartialEq)]
pub struct PseudoExpansion {
    /// 前序展开行（真实行 + 合成伪行）。
    pub rows: Vec<ExpandedNodeRow>,
    /// 展开行 → 原始输入行号；真实行 `Some(original)`，合成伪行 `None`。
    pub source_row_of_expanded: Vec<Option<u32>>,
    /// 原始输入行号 → 展开行号（长度 = 原始节点数）。
    pub original_row_to_expanded: Vec<u32>,
    /// children CSR 偏移（长度 = `rows.len() + 1`）。
    pub child_offset: Vec<u32>,
    /// children CSR 子行号（按展开行号升序）。
    pub child_index: Vec<u32>,
}

impl PseudoExpansion {
    /// 由展开行构建 children CSR。
    ///
    /// 要求前序不变量：每行 `parent_index == -1` 或 `0 <= parent_index < row_index`；
    /// 违反（含父行在后、自指、越界或 `< -1`）报 [`PseudoBoxError::ParentOutOfRange`]。
    /// 计数排序按行号升序把每个子行放入其父桶，子顺序 = 展开行升序；递归深度为零。
    pub fn build_children_csr(rows: &[ExpandedNodeRow]) -> Result<ChildrenCsr, PseudoBoxError> {
        let len = rows.len();
        if len > u32::MAX as usize {
            return Err(PseudoBoxError::TooManyRows { count: len });
        }
        let mut child_count: Vec<u32> = vec![0; len];
        for (row_index, row) in rows.iter().enumerate() {
            let parent = row.parent_index;
            if parent == -1 {
                continue;
            }
            if parent < -1 || parent as usize >= len || parent as usize >= row_index {
                return Err(PseudoBoxError::ParentOutOfRange {
                    index: row_index as u32,
                    parent_index: parent,
                });
            }
            child_count[parent as usize] += 1;
        }
        let mut child_offset: Vec<u32> = Vec::with_capacity(len + 1);
        let mut running = 0u32;
        child_offset.push(0);
        for &count in &child_count {
            running += count;
            child_offset.push(running);
        }
        let mut cursor: Vec<u32> = child_offset[..len].to_vec();
        let mut child_index: Vec<u32> = vec![0; running as usize];
        for (row_index, row) in rows.iter().enumerate() {
            if row.parent_index >= 0 {
                let p = row.parent_index as usize;
                let slot = &mut cursor[p];
                child_index[*slot as usize] = row_index as u32;
                *slot += 1;
            }
        }
        Ok(ChildrenCsr {
            child_offset,
            child_index,
        })
    }

    /// 展开行数。
    pub fn len(&self) -> usize {
        self.rows.len()
    }

    /// 是否为空展开。
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    /// 展开行 `expanded_index` 的子行号切片（按前序子顺序）。
    ///
    /// 调用方需保证 `expanded_index < self.len()`。
    pub fn children(&self, expanded_index: usize) -> &[u32] {
        let start = self.child_offset[expanded_index] as usize;
        let end = self.child_offset[expanded_index + 1] as usize;
        &self.child_index[start..end]
    }

    /// 根行的展开行号（按展开行号升序）。
    pub fn root_indices(&self) -> Vec<u32> {
        self.rows
            .iter()
            .enumerate()
            .filter_map(|(i, row)| (row.parent_index == -1).then_some(i as u32))
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

fn validate_intrinsic(index: u32, slot: PseudoSlot, w: f32, h: f32) -> Result<(), PseudoBoxError> {
    if !w.is_finite() || !h.is_finite() {
        return Err(PseudoBoxError::NonFiniteIntrinsic { index, slot });
    }
    if w < 0.0 || h < 0.0 {
        return Err(PseudoBoxError::NegativeIntrinsic { index, slot });
    }
    Ok(())
}

fn validate_style_id(
    index: u32,
    slot: PseudoSlot,
    style_id: u32,
    style_count: u32,
) -> Result<(), PseudoBoxError> {
    if u64::from(style_id) >= u64::from(style_count) {
        return Err(PseudoBoxError::StyleIdOutOfRange {
            index,
            slot,
            style_id,
            style_count,
        });
    }
    Ok(())
}

fn validate_pseudo_spec(
    index: u32,
    slot: PseudoSlot,
    spec: &PseudoBoxSpec,
    style_count: u32,
) -> Result<(), PseudoBoxError> {
    let bad = V2NodeFlags::unknown_bits(spec.flags_extra)
        | (spec.flags_extra & PSEUDO_FLAGS_EXTRA_FORBIDDEN_MASK);
    if bad != 0 {
        return Err(PseudoBoxError::InvalidFlags {
            index,
            slot,
            bits: bad,
        });
    }
    validate_intrinsic(index, slot, spec.intrinsic_w, spec.intrinsic_h)?;
    validate_style_id(index, slot, spec.style_id, style_count)?;
    if let Some(text_run_id) = spec.text_run_id {
        if text_run_id == NONE_TEXT_RUN {
            return Err(PseudoBoxError::InvalidTextRunId {
                index,
                slot,
                text_run_id,
            });
        }
    }
    Ok(())
}

fn emit_pseudo_row(
    rows: &mut Vec<ExpandedNodeRow>,
    source_row_of_expanded: &mut Vec<Option<u32>>,
    origin: u32,
    origin_expanded: u32,
    kind: u32,
    spec: &PseudoBoxSpec,
) {
    debug_assert!(kind == PSEUDO_KIND_BEFORE || kind == PSEUDO_KIND_AFTER);
    let mut flags = spec.flags_extra | pseudo_kind_flag_bits(kind);
    if spec.text_run_id.is_some() {
        flags |= V2NodeFlags::HAS_TEXT;
    }
    rows.push(ExpandedNodeRow {
        parent_index: origin_expanded as i32,
        style_id: spec.style_id,
        flags,
        text_run_id: spec.text_run_id.unwrap_or(NONE_TEXT_RUN),
        intrinsic_w: spec.intrinsic_w,
        intrinsic_h: spec.intrinsic_h,
        external_node_id: NONE_EXTERNAL_NODE_ID,
        pseudo_kind: kind,
        origin_index: origin,
    });
    source_row_of_expanded.push(None);
}

// ---------------------------------------------------------------------------
// Synthesis
// ---------------------------------------------------------------------------

/// 把 `::before` / `::after` 伪元素合成盒展开进 ABI v2 节点输入行。
///
/// 返回确定性的前序展开（详见模块文档）：真实行原样保留；伪行插在来源行之后（`::before`
/// 在来源全部子子树之前、`::after` 在来源全部子子树之后），`parent_index` 指向来源行的
/// 展开行号，`origin_index` 指向来源原始行号。`specs` 仅按原始输入行号索引，多余表项
/// 不参与展开/校验。所有校验在分配输出前完成，任何非法输入返回 [`PseudoBoxError`]。
///
/// 全流程（校验、环检测、display:none 传播、前序展开、CSR 构建）为零递归迭代实现，
/// 时间复杂度 O(nodes + 实际展开行数)。
pub fn synthesize_pseudo_rows(
    nodes: &[PseudoInputRow],
    specs: &[OriginPseudoSpecs],
    style_count: u32,
) -> Result<PseudoExpansion, PseudoBoxError> {
    let n = nodes.len();
    if n > u32::MAX as usize {
        return Err(PseudoBoxError::TooManyRows { count: n });
    }

    // Pass 1: per-row validation (row ascending) + consulted-spec validation +
    // original children counting.
    let mut orig_child_count: Vec<u32> = vec![0; n];
    let mut roots: Vec<u32> = Vec::new();
    for (index, row) in nodes.iter().enumerate() {
        let index_u32 = index as u32;
        let parent = row.parent_index;
        if parent == -1 {
            roots.push(index_u32);
        } else if parent < -1 || parent as usize >= n {
            return Err(PseudoBoxError::ParentOutOfRange {
                index: index_u32,
                parent_index: parent,
            });
        } else {
            orig_child_count[parent as usize] += 1;
        }

        let unknown = V2NodeFlags::unknown_bits(row.flags);
        let kind_bits = row.flags & V2NodeFlags::PSEUDO_KIND_MASK;
        if unknown != 0 || kind_bits != 0 {
            return Err(PseudoBoxError::InvalidFlags {
                index: index_u32,
                slot: PseudoSlot::Row,
                bits: unknown | kind_bits,
            });
        }
        validate_intrinsic(index_u32, PseudoSlot::Row, row.intrinsic_w, row.intrinsic_h)?;
        validate_style_id(index_u32, PseudoSlot::Row, row.style_id, style_count)?;

        if let Some(origin_specs) = specs.get(index) {
            if let Some(spec) = origin_specs.before.as_ref() {
                validate_pseudo_spec(index_u32, PseudoSlot::BeforeSpec, spec, style_count)?;
            }
            if let Some(spec) = origin_specs.after.as_ref() {
                validate_pseudo_spec(index_u32, PseudoSlot::AfterSpec, spec, style_count)?;
            }
        }
    }

    // Pass 2: iterative color-mark cycle detection over parent links. Every row's
    // parent is already known to be -1 or in [0, n). `CycleDetected.index` is the
    // smallest row index on the detected cycle.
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
                    let parent = nodes[current].parent_index;
                    if parent == -1 {
                        for &node in &path {
                            color[node] = 2;
                        }
                        break;
                    }
                    current = parent as usize;
                }
                1 => {
                    let pos = path
                        .iter()
                        .position(|&node| node == current)
                        .expect("visiting node is on the current path");
                    let mut smallest = current;
                    for &node in &path[pos..] {
                        if node < smallest {
                            smallest = node;
                        }
                    }
                    return Err(PseudoBoxError::CycleDetected {
                        index: smallest as u32,
                    });
                }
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

    // Original children CSR (children ascending original row order).
    let mut orig_child_offset: Vec<u32> = Vec::with_capacity(n + 1);
    let mut running = 0u32;
    orig_child_offset.push(0);
    for &count in &orig_child_count {
        running += count;
        orig_child_offset.push(running);
    }
    let mut cursor: Vec<u32> = orig_child_offset[..n].to_vec();
    let mut orig_child_index: Vec<u32> = vec![0; running as usize];
    for (row, node) in nodes.iter().enumerate() {
        if node.parent_index >= 0 {
            let p = node.parent_index as usize;
            let slot = &mut cursor[p];
            orig_child_index[*slot as usize] = row as u32;
            *slot += 1;
        }
    }

    // Pass 3: display:none propagation (own DISPLAY_NONE or any ancestor's),
    // iterative from roots; parents are always popped before their children.
    let mut hidden: Vec<bool> = vec![false; n];
    let mut walk: Vec<u32> = Vec::with_capacity(n);
    for &root in roots.iter().rev() {
        walk.push(root);
    }
    while let Some(node) = walk.pop() {
        let node_idx = node as usize;
        let parent_hidden = match nodes[node_idx].parent_index {
            -1 => false,
            p => hidden[p as usize],
        };
        hidden[node_idx] =
            parent_hidden || V2NodeFlags::has(nodes[node_idx].flags, V2NodeFlags::DISPLAY_NONE);
        let start = orig_child_offset[node_idx] as usize;
        let end = orig_child_offset[node_idx + 1] as usize;
        for &kid in &orig_child_index[start..end] {
            walk.push(kid);
        }
    }

    // Pass 4: iterative preorder emission with before/after pseudo rows.
    enum Task {
        Enter {
            orig: u32,
        },
        EmitPseudo {
            orig: u32,
            origin_expanded: u32,
            kind: u32,
            spec: PseudoBoxSpec,
        },
    }

    let mut rows: Vec<ExpandedNodeRow> =
        Vec::with_capacity(n.saturating_add(specs.len().min(n).saturating_mul(2)));
    let mut source_row_of_expanded: Vec<Option<u32>> = Vec::with_capacity(rows.capacity());
    let mut original_row_to_expanded: Vec<u32> = vec![u32::MAX; n];

    let mut tasks: Vec<Task> = Vec::with_capacity(n.min(64));
    for &root in roots.iter().rev() {
        tasks.push(Task::Enter { orig: root });
    }
    while let Some(task) = tasks.pop() {
        match task {
            Task::Enter { orig } => {
                if rows.len() > i32::MAX as usize {
                    return Err(PseudoBoxError::TooManyRows {
                        count: rows.len() + 1,
                    });
                }
                let orig_idx = orig as usize;
                let node = &nodes[orig_idx];
                let parent_expanded = if node.parent_index == -1 {
                    -1
                } else {
                    original_row_to_expanded[node.parent_index as usize] as i32
                };
                let expanded_index = rows.len() as u32;
                original_row_to_expanded[orig_idx] = expanded_index;
                rows.push(ExpandedNodeRow {
                    parent_index: parent_expanded,
                    style_id: node.style_id,
                    flags: node.flags,
                    text_run_id: node.text_run_id,
                    intrinsic_w: node.intrinsic_w,
                    intrinsic_h: node.intrinsic_h,
                    external_node_id: node.external_node_id,
                    pseudo_kind: PSEUDO_KIND_NONE,
                    origin_index: orig,
                });
                source_row_of_expanded.push(Some(orig));

                let suppressed = hidden[orig_idx];
                let origin_specs = specs.get(orig_idx);
                let before_spec = if suppressed {
                    None
                } else {
                    origin_specs
                        .and_then(|s| s.before)
                        .filter(|s| !s.display_none)
                };
                let after_spec = if suppressed {
                    None
                } else {
                    origin_specs
                        .and_then(|s| s.after)
                        .filter(|s| !s.display_none)
                };

                // LIFO stack: pushed after -> children (reversed) -> before, so the
                // pop order is before -> children in order -> after.
                if let Some(spec) = after_spec {
                    tasks.push(Task::EmitPseudo {
                        orig,
                        origin_expanded: expanded_index,
                        kind: PSEUDO_KIND_AFTER,
                        spec,
                    });
                }
                let start = orig_child_offset[orig_idx] as usize;
                let end = orig_child_offset[orig_idx + 1] as usize;
                for &kid in orig_child_index[start..end].iter().rev() {
                    tasks.push(Task::Enter { orig: kid });
                }
                if let Some(spec) = before_spec {
                    tasks.push(Task::EmitPseudo {
                        orig,
                        origin_expanded: expanded_index,
                        kind: PSEUDO_KIND_BEFORE,
                        spec,
                    });
                }
            }
            Task::EmitPseudo {
                orig,
                origin_expanded,
                kind,
                spec,
            } => {
                emit_pseudo_row(
                    &mut rows,
                    &mut source_row_of_expanded,
                    orig,
                    origin_expanded,
                    kind,
                    &spec,
                );
            }
        }
    }

    if rows.len() > u32::MAX as usize {
        return Err(PseudoBoxError::TooManyRows { count: rows.len() });
    }
    let csr = PseudoExpansion::build_children_csr(&rows)?;
    Ok(PseudoExpansion {
        rows,
        source_row_of_expanded,
        original_row_to_expanded,
        child_offset: csr.child_offset,
        child_index: csr.child_index,
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn node(parent: i32, style: u32, flags: u32, text: u32, ext: u32) -> PseudoInputRow {
        PseudoInputRow {
            parent_index: parent,
            style_id: style,
            flags,
            text_run_id: text,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
            external_node_id: ext,
        }
    }

    fn spec(style: u32, text: Option<u32>) -> PseudoBoxSpec {
        PseudoBoxSpec {
            style_id: style,
            text_run_id: text,
            display_none: false,
            flags_extra: 0,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
        }
    }

    fn spec_with(
        mut s: PseudoBoxSpec,
        display_none: bool,
        flags_extra: u32,
        w: f32,
        h: f32,
    ) -> PseudoBoxSpec {
        s.display_none = display_none;
        s.flags_extra = flags_extra;
        s.intrinsic_w = w;
        s.intrinsic_h = h;
        s
    }

    fn origin(before: Option<PseudoBoxSpec>, after: Option<PseudoBoxSpec>) -> OriginPseudoSpecs {
        OriginPseudoSpecs { before, after }
    }

    /// `(pseudo_kind, origin_index, source_row_of_expanded, style_id, parent_index)` 快照。
    fn shape(exp: &PseudoExpansion) -> Vec<(u32, u32, Option<u32>, u32, i32)> {
        exp.rows
            .iter()
            .enumerate()
            .map(|(i, row)| {
                (
                    row.pseudo_kind,
                    row.origin_index,
                    exp.source_row_of_expanded[i],
                    row.style_id,
                    row.parent_index,
                )
            })
            .collect()
    }

    fn expanded_row(parent: i32, kind: u32, origin: u32) -> ExpandedNodeRow {
        ExpandedNodeRow {
            parent_index: parent,
            style_id: 0,
            flags: pseudo_kind_flag_bits(kind),
            text_run_id: NONE_TEXT_RUN,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
            external_node_id: if kind == PSEUDO_KIND_NONE { origin } else { NONE_EXTERNAL_NODE_ID },
            pseudo_kind: kind,
            origin_index: origin,
        }
    }

    /// 校验展开结果的全部结构不变量（前序、父子关系、origin 映射、CSR、双回映射）。
    fn assert_expansion_invariants(exp: &PseudoExpansion, original_count: usize, root_count: usize) {
        let len = exp.rows.len();
        assert_eq!(exp.source_row_of_expanded.len(), len);
        assert_eq!(exp.original_row_to_expanded.len(), original_count);
        assert_eq!(exp.child_offset.len(), len + 1);
        assert_eq!(exp.child_offset[0], 0);
        assert!(exp.child_offset.windows(2).all(|w| w[0] <= w[1]));
        let total_children = *exp.child_offset.last().unwrap() as usize;
        assert_eq!(total_children, exp.child_index.len());

        let roots = exp.root_indices();
        assert_eq!(roots.len(), root_count);
        assert_eq!(total_children, len - root_count);
        assert_eq!(roots, (0..len as u32).filter(|&i| exp.rows[i as usize].parent_index == -1).collect::<Vec<_>>());

        for (i, row) in exp.rows.iter().enumerate() {
            assert_eq!(
                V2NodeFlags::pseudo_kind(row.flags),
                pseudo_kind_flag_bits(row.pseudo_kind),
                "row {i} flags kind bits must match pseudo_kind column"
            );
            if row.pseudo_kind == PSEUDO_KIND_NONE {
                assert_eq!(exp.source_row_of_expanded[i], Some(row.origin_index));
                let mapped = exp.original_row_to_expanded[row.origin_index as usize];
                assert_eq!(mapped as usize, i);
            } else {
                assert_eq!(exp.source_row_of_expanded[i], None);
                assert_eq!(row.external_node_id, NONE_EXTERNAL_NODE_ID);
            }
            if row.parent_index == -1 {
                assert_eq!(row.pseudo_kind, PSEUDO_KIND_NONE);
            } else {
                let p = row.parent_index as usize;
                assert!(p < i, "row {i} parent {p} must precede it");
                if row.pseudo_kind != PSEUDO_KIND_NONE {
                    assert_eq!(exp.rows[p].pseudo_kind, PSEUDO_KIND_NONE);
                    assert_eq!(exp.rows[p].origin_index, row.origin_index);
                    assert_eq!(p, exp.original_row_to_expanded[row.origin_index as usize] as usize);
                }
            }
        }

        // Iterative preorder DFS from roots via CSR reproduces 0..len exactly.
        let mut visited = vec![false; len];
        let mut seen: Vec<u32> = Vec::with_capacity(len);
        let mut stack: Vec<u32> = roots.iter().rev().copied().collect();
        while let Some(idx) = stack.pop() {
            let idx_usize = idx as usize;
            assert!(!visited[idx_usize], "node {idx} visited twice");
            visited[idx_usize] = true;
            seen.push(idx);
            for &kid in exp.children(idx_usize).iter().rev() {
                stack.push(kid);
            }
        }
        assert_eq!(seen, (0..len as u32).collect::<Vec<_>>());
        assert!(visited.iter().all(|&v| v));

        // Every non-root appears exactly once across child slices and has a matching parent.
        let mut hits = vec![0u8; len];
        for i in 0..len {
            for &kid in exp.children(i) {
                let kid_idx = kid as usize;
                assert!(kid_idx > i);
                assert_eq!(exp.rows[kid_idx].parent_index, i as i32);
                hits[kid_idx] += 1;
            }
        }
        for (i, row) in exp.rows.iter().enumerate() {
            let expected = u8::from(row.parent_index != -1);
            assert_eq!(hits[i], expected, "row {i} child-slice hit count");
        }

        // original_row_to_expanded is a bijection onto real rows.
        let mut mapped = vec![false; len];
        for &e in &exp.original_row_to_expanded {
            let e = e as usize;
            assert!(!mapped[e], "expanded row {e} mapped twice");
            mapped[e] = true;
            assert_eq!(exp.rows[e].pseudo_kind, PSEUDO_KIND_NONE);
            assert_eq!(exp.source_row_of_expanded[e], Some(exp.rows[e].origin_index));
        }
        for (i, row) in exp.rows.iter().enumerate() {
            if row.pseudo_kind == PSEUDO_KIND_NONE {
                assert!(mapped[i], "real row {i} missing from original_row_to_expanded");
            } else {
                assert!(!mapped[i]);
            }
        }
    }

    fn complex_nodes() -> Vec<PseudoInputRow> {
        vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 100),
            node(0, 2, 0, NONE_TEXT_RUN, 101),
            node(0, 3, 0, NONE_TEXT_RUN, 102),
            node(2, 4, 0, NONE_TEXT_RUN, 103),
            node(1, 5, 0, NONE_TEXT_RUN, 104),
            node(-1, 6, 0, NONE_TEXT_RUN, 105),
            node(5, 7, 0, NONE_TEXT_RUN, 106),
        ]
    }

    fn complex_specs() -> Vec<OriginPseudoSpecs> {
        vec![
            origin(Some(spec(20, Some(0))), Some(spec(21, Some(1)))),
            OriginPseudoSpecs::default(),
            origin(Some(spec(22, None)), Some(spec(23, Some(3)))),
            OriginPseudoSpecs::default(),
            origin(Some(spec(24, Some(4))), None),
            origin(None, Some(spec(25, None))),
            OriginPseudoSpecs::default(),
        ]
    }

    // 1
    #[test]
    fn single_origin_before_and_after_expands_in_css_preorder() {
        let nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 100),
            node(0, 2, 0, NONE_TEXT_RUN, 101),
            node(0, 3, 0, NONE_TEXT_RUN, 102),
            node(2, 4, 0, NONE_TEXT_RUN, 103),
        ];
        let specs = vec![
            origin(Some(spec(10, Some(0))), Some(spec(11, Some(2)))),
            OriginPseudoSpecs::default(),
            origin(Some(spec(12, None)), Some(spec(13, Some(5)))),
            OriginPseudoSpecs::default(),
        ];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 20).expect("valid expansion");
        let expected: Vec<(u32, u32, Option<u32>, u32, i32)> = vec![
            (0, 0, Some(0), 1, -1),   // origin
            (1, 0, None, 10, 0),      // origin ::before
            (0, 1, Some(1), 2, 0),    // child1
            (0, 2, Some(2), 3, 0),    // child2
            (1, 2, None, 12, 3),      // child2 ::before
            (0, 3, Some(3), 4, 3),    // child2's real child
            (2, 2, None, 13, 3),      // child2 ::after
            (2, 0, None, 11, 0),      // origin ::after
        ];
        assert_eq!(shape(&exp), expected);
        assert_eq!(exp.len(), 8);
        assert_eq!(exp.original_row_to_expanded, vec![0, 2, 3, 5]);
        assert_eq!(exp.root_indices(), vec![0]);
        assert_eq!(exp.children(0), &[1u32, 2, 3, 7][..]);
        assert_eq!(exp.children(1), &[0u32; 0][..]);
        assert_eq!(exp.children(3), &[4u32, 5, 6][..]);
        assert_eq!(exp.children(4), &[0u32; 0][..]);
        assert_eq!(exp.child_index.len(), 7);
        assert_eq!(exp.child_offset.len(), 9);

        // before of origin carries text_run 0 + HAS_TEXT; before of child2 has neither.
        let before0 = exp.rows[1];
        assert_eq!(before0.text_run_id, 0);
        assert!(V2NodeFlags::has(before0.flags, V2NodeFlags::HAS_TEXT));
        assert!(V2NodeFlags::has(before0.flags, V2NodeFlags::PSEUDO_BEFORE));
        assert!(!V2NodeFlags::has(before0.flags, V2NodeFlags::PSEUDO_AFTER));
        let before2 = exp.rows[4];
        assert_eq!(before2.text_run_id, NONE_TEXT_RUN);
        assert!(!V2NodeFlags::has(before2.flags, V2NodeFlags::HAS_TEXT));
        assert!(V2NodeFlags::has(before2.flags, V2NodeFlags::PSEUDO_BEFORE));
        let after2 = exp.rows[6];
        assert_eq!(after2.text_run_id, 5);
        assert!(V2NodeFlags::has(after2.flags, V2NodeFlags::HAS_TEXT));
        assert!(V2NodeFlags::has(after2.flags, V2NodeFlags::PSEUDO_AFTER));
        assert!(!V2NodeFlags::has(after2.flags, V2NodeFlags::PSEUDO_BEFORE));
        let after0 = exp.rows[7];
        assert_eq!(after0.text_run_id, 2);
        assert!(V2NodeFlags::has(after0.flags, V2NodeFlags::PSEUDO_AFTER));
    }

    // 2
    #[test]
    fn pseudo_row_parent_uses_expanded_origin_index_not_original_row() {
        // Row 1 (second root) is emitted at expanded index 2; its ::before parent
        // must be 2, not the original row index 1.
        let nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 0),
            node(-1, 2, 0, NONE_TEXT_RUN, 1),
            node(0, 3, 0, NONE_TEXT_RUN, 2),
        ];
        let specs = vec![
            OriginPseudoSpecs::default(),
            origin(Some(spec(30, None)), None),
            OriginPseudoSpecs::default(),
        ];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 40).unwrap();
        assert_eq!(
            shape(&exp),
            vec![
                (0, 0, Some(0), 1, -1),
                (0, 2, Some(2), 3, 0),
                (0, 1, Some(1), 2, -1),
                (1, 1, None, 30, 2),
            ]
        );
        assert_eq!(exp.original_row_to_expanded, vec![0, 2, 1]);
        assert_eq!(exp.rows[3].parent_index, 2);
        assert_eq!(exp.children(2), &[3u32][..]);
        assert_eq!(exp.children(1), &[0u32; 0][..]);
    }

    // 3
    #[test]
    fn root_level_before_and_after_attach_to_root() {
        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 9)];
        let specs = vec![origin(Some(spec(2, Some(0))), Some(spec(3, Some(1))))];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 4).unwrap();
        assert_eq!(
            shape(&exp),
            vec![
                (0, 0, Some(0), 1, -1),
                (1, 0, None, 2, 0),
                (2, 0, None, 3, 0),
            ]
        );
        assert_eq!(exp.children(0), &[1u32, 2][..]);
        assert!(exp.children(1).is_empty());
        assert!(exp.children(2).is_empty());
        assert_expansion_invariants(&exp, 1, 1);
    }

    // 4
    #[test]
    fn forest_roots_and_children_follow_ascending_original_row_order() {
        // Input row order is deliberately not preorder: row 0 is a child of row 1.
        let nodes = vec![
            node(1, 1, 0, NONE_TEXT_RUN, 0),
            node(-1, 2, 0, NONE_TEXT_RUN, 1),
            node(-1, 3, 0, NONE_TEXT_RUN, 2),
            node(2, 4, 0, NONE_TEXT_RUN, 3),
            node(1, 5, 0, NONE_TEXT_RUN, 4),
        ];
        let specs = vec![
            OriginPseudoSpecs::default(),
            origin(Some(spec(20, None)), None),
            origin(None, Some(spec(21, Some(7)))),
            OriginPseudoSpecs::default(),
            OriginPseudoSpecs::default(),
        ];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 30).unwrap();
        // Roots ascending: row 1 then row 2. Children of row 1 ascending: row 0, row 4.
        assert_eq!(
            shape(&exp),
            vec![
                (0, 1, Some(1), 2, -1), // real row 1 (root R1)
                (1, 1, None, 20, 0),    // R1 ::before
                (0, 0, Some(0), 1, 0),  // row 0 child A
                (0, 4, Some(4), 5, 0),  // row 4 child C
                (0, 2, Some(2), 3, -1), // real row 2 (root R2)
                (0, 3, Some(3), 4, 4),  // row 3 child B
                (2, 2, None, 21, 4),    // R2 ::after
            ]
        );
        assert_eq!(exp.original_row_to_expanded, vec![2, 0, 4, 5, 3]);
        assert_eq!(exp.root_indices(), vec![0, 4]);
        assert_eq!(exp.root_indices().len(), 2, "root count preserved");
        assert_eq!(exp.children(0), &[1u32, 2, 3][..]);
        assert_eq!(exp.children(4), &[5u32, 6][..]);
        assert_expansion_invariants(&exp, 5, 2);
    }

    // 5
    #[test]
    fn nested_origins_keep_pseudo_rows_inside_child_subtrees() {
        let nodes = complex_nodes();
        let specs = complex_specs();
        let exp = synthesize_pseudo_rows(&nodes, &specs, 40).unwrap();
        assert_eq!(
            shape(&exp),
            vec![
                (0, 0, Some(0), 1, -1),  // e0 real 0
                (1, 0, None, 20, 0),     // e1 ::before 0
                (0, 1, Some(1), 2, 0),   // e2 real 1
                (0, 4, Some(4), 5, 2),   // e3 real 4 (child of 1)
                (1, 4, None, 24, 3),     // e4 ::before 4
                (0, 2, Some(2), 3, 0),   // e5 real 2 (child of 0)
                (1, 2, None, 22, 5),     // e6 ::before 2
                (0, 3, Some(3), 4, 5),   // e7 real 3 (child of 2)
                (2, 2, None, 23, 5),     // e8 ::after 2
                (2, 0, None, 21, 0),     // e9 ::after 0
                (0, 5, Some(5), 6, -1),  // e10 real 5 (second root)
                (0, 6, Some(6), 7, 10),  // e11 real 6 (child of 5)
                (2, 5, None, 25, 10),    // e12 ::after 5
            ]
        );
        // Subtree of real row 2 (e5) is the contiguous interval e5..=e8.
        let subtree = [5usize, 6, 7, 8];
        let mut descendants = 0usize;
        for i in 0..exp.len() {
            let mut cur = i64::from(exp.rows[i].parent_index);
            let mut in_subtree = false;
            while cur >= 0 {
                if cur == 5 {
                    in_subtree = true;
                    break;
                }
                cur = i64::from(exp.rows[cur as usize].parent_index);
            }
            if in_subtree {
                assert!(subtree.contains(&i), "row {i} belongs to e5 subtree but leaves interval");
                descendants += 1;
            }
        }
        assert_eq!(descendants, 3, "e5 subtree descendants: e6, e7, e8");
        // Parent chains of nested pseudo rows stay inside their origin subtree.
        assert_eq!(exp.rows[4].parent_index, 3);
        assert_eq!(exp.rows[3].parent_index, 2);
        assert_eq!(exp.rows[2].parent_index, 0);
        assert_eq!(exp.rows[6].parent_index, 5);
        assert_eq!(exp.rows[8].parent_index, 5);
        assert_eq!(exp.rows[12].parent_index, 10);
        assert_expansion_invariants(&exp, 7, 2);
    }

    // 6
    #[test]
    fn longer_specs_slice_never_creates_nested_pseudos() {
        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0), node(0, 2, 0, NONE_TEXT_RUN, 1)];
        // specs has 4 entries for 2 original rows; indices >= 2 would correspond to
        // expanded pseudo rows and must never be consulted.
        let specs = vec![
            origin(Some(spec(40, None)), None),
            OriginPseudoSpecs::default(),
            origin(Some(spec(41, Some(0))), Some(spec(42, Some(1)))),
            origin(Some(spec(43, None)), Some(spec(44, None))),
        ];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 50).unwrap();
        assert_eq!(
            shape(&exp),
            vec![(0, 0, Some(0), 1, -1), (1, 0, None, 40, 0), (0, 1, Some(1), 2, 0)]
        );
        assert_eq!(exp.len(), 3);
        assert_eq!(exp.children(0), &[1u32, 2][..]);
        assert_expansion_invariants(&exp, 2, 1);
    }

    // 7
    #[test]
    fn content_none_specs_emit_no_rows() {
        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0), node(0, 2, 0, NONE_TEXT_RUN, 1)];
        let specs = vec![origin(None, None), OriginPseudoSpecs::default()];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 8).unwrap();
        assert_eq!(
            shape(&exp),
            vec![(0, 0, Some(0), 1, -1), (0, 1, Some(1), 2, 0)]
        );
        assert!(exp.rows.iter().all(|r| r.pseudo_kind == PSEUDO_KIND_NONE));
        assert!(exp.rows.iter().all(|r| !r.is_pseudo()));

        // Missing trailing specs entries behave like content:none as well.
        let exp_short = synthesize_pseudo_rows(&nodes, &[], 8).unwrap();
        assert_eq!(shape(&exp_short), shape(&exp));
        assert_eq!(shape(&exp_short), shape(&synthesize_pseudo_rows(&nodes, &[origin(None, None)], 8).unwrap()));
    }

    // 8
    #[test]
    fn display_none_spec_never_emits_pseudo_row() {
        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0), node(0, 2, 0, NONE_TEXT_RUN, 1)];
        let specs = vec![
            origin(
                Some(spec_with(spec(10, Some(0)), true, 0, 0.0, 0.0)),
                Some(spec(11, None)),
            ),
            origin(
                Some(spec_with(spec(12, None), true, 0, 0.0, 0.0)),
                Some(spec_with(spec(13, None), true, 0, 0.0, 0.0)),
            ),
        ];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 20).unwrap();
        assert_eq!(
            shape(&exp),
            vec![
                (0, 0, Some(0), 1, -1),
                (0, 1, Some(1), 2, 0),
                (2, 0, None, 11, 0),
            ]
        );
        let after = exp.rows[2];
        assert!(!V2NodeFlags::has(after.flags, V2NodeFlags::DISPLAY_NONE));
        assert!(V2NodeFlags::has(after.flags, V2NodeFlags::PSEUDO_AFTER));
        assert!(!V2NodeFlags::has(after.flags, V2NodeFlags::HAS_TEXT));
        assert_expansion_invariants(&exp, 2, 1);
    }

    // 9
    #[test]
    fn display_none_origin_suppresses_pseudos_but_keeps_real_rows() {
        let nodes = vec![
            node(-1, 1, V2NodeFlags::DISPLAY_NONE, NONE_TEXT_RUN, 0),
            node(0, 2, 0, NONE_TEXT_RUN, 1),
        ];
        let specs = vec![
            origin(Some(spec(10, None)), Some(spec(11, None))),
            origin(Some(spec(12, None)), Some(spec(13, None))),
        ];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 20).unwrap();
        assert_eq!(
            shape(&exp),
            vec![(0, 0, Some(0), 1, -1), (0, 1, Some(1), 2, 0)]
        );
        assert!(V2NodeFlags::has(exp.rows[0].flags, V2NodeFlags::DISPLAY_NONE));
        assert_eq!(exp.rows[1].flags, 0);
        assert!(exp.rows.iter().all(|r| !r.is_pseudo()));
        assert_expansion_invariants(&exp, 2, 1);
    }

    // 10
    #[test]
    fn display_none_ancestor_suppresses_descendant_pseudos() {
        let nodes = vec![
            node(-1, 1, V2NodeFlags::DISPLAY_NONE, NONE_TEXT_RUN, 0),
            node(0, 2, 0, NONE_TEXT_RUN, 1),
            node(1, 3, 0, NONE_TEXT_RUN, 2),
            node(-1, 4, 0, NONE_TEXT_RUN, 3),
        ];
        let specs = vec![
            OriginPseudoSpecs::default(),
            origin(Some(spec(10, None)), Some(spec(11, None))),
            origin(Some(spec(12, None)), Some(spec(13, None))),
            origin(Some(spec(14, Some(0))), Some(spec(15, None))),
        ];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 20).unwrap();
        assert_eq!(
            shape(&exp),
            vec![
                (0, 0, Some(0), 1, -1),  // real 0 (display:none root)
                (0, 1, Some(1), 2, 0),   // real 1 kept, no pseudos (ancestor hidden)
                (0, 2, Some(2), 3, 1),   // real 2 kept, no pseudos (ancestor hidden)
                (0, 3, Some(3), 4, -1),  // real 3 (visible root)
                (1, 3, None, 14, 3),     // 3 ::before
                (2, 3, None, 15, 3),     // 3 ::after
            ]
        );
        assert!(V2NodeFlags::has(exp.rows[0].flags, V2NodeFlags::DISPLAY_NONE));
        assert_eq!(exp.rows[1].flags, 0);
        assert_eq!(exp.rows[2].flags, 0);
        assert_eq!(exp.children(3), &[4u32, 5][..]);
        assert_expansion_invariants(&exp, 4, 2);
    }

    // 11
    #[test]
    fn text_run_some_zero_kept_and_none_uses_none_sentinel() {
        let nodes = vec![node(-1, 1, V2NodeFlags::HAS_TEXT, 42, 0)];
        let specs = vec![origin(
            Some(spec(10, Some(0))),
            Some(spec(11, None)),
        )];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 20).unwrap();
        assert_eq!(exp.rows[1].text_run_id, 0, "Some(0) is text run 0, not a sentinel");
        assert!(V2NodeFlags::has(exp.rows[1].flags, V2NodeFlags::HAS_TEXT));
        assert_eq!(exp.rows[2].text_run_id, NONE_TEXT_RUN);
        assert_eq!(exp.rows[2].text_run_id, u32::MAX);
        assert!(!V2NodeFlags::has(exp.rows[2].flags, V2NodeFlags::HAS_TEXT));
        assert_eq!(exp.rows[0].text_run_id, 42);
        assert!(V2NodeFlags::has(exp.rows[0].flags, V2NodeFlags::HAS_TEXT));

        // A nonzero Some(id) is copied verbatim.
        let both = vec![origin(Some(spec(10, Some(7))), Some(spec(11, Some(3))))];
        let exp_both = synthesize_pseudo_rows(&nodes, &both, 20).unwrap();
        assert_eq!(exp_both.rows[1].text_run_id, 7);
        assert_eq!(exp_both.rows[2].text_run_id, 3);
        assert!(V2NodeFlags::has(exp_both.rows[2].flags, V2NodeFlags::HAS_TEXT));

        // Some(u32::MAX) collides with NONE_TEXT_RUN and must be rejected.
        let bad_before = vec![origin(Some(spec(10, Some(NONE_TEXT_RUN))), None)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &bad_before, 20),
            Err(PseudoBoxError::InvalidTextRunId {
                index: 0,
                slot: PseudoSlot::BeforeSpec,
                text_run_id: NONE_TEXT_RUN,
            })
        );
        let bad_after = vec![origin(None, Some(spec(10, Some(NONE_TEXT_RUN))))];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &bad_after, 20),
            Err(PseudoBoxError::InvalidTextRunId {
                index: 0,
                slot: PseudoSlot::AfterSpec,
                text_run_id: NONE_TEXT_RUN,
            })
        );
    }

    // 12
    #[test]
    fn pseudo_flags_set_kind_and_has_text_bits_and_keep_allowed_extra() {
        assert_eq!(
            PSEUDO_FLAGS_EXTRA_ALLOWED_MASK | PSEUDO_FLAGS_EXTRA_FORBIDDEN_MASK,
            V2NodeFlags::KNOWN_MASK
        );
        assert_eq!(PSEUDO_FLAGS_EXTRA_ALLOWED_MASK & PSEUDO_FLAGS_EXTRA_FORBIDDEN_MASK, 0);
        assert_eq!(pseudo_kind_flag_bits(PSEUDO_KIND_NONE), 0);
        assert_eq!(pseudo_kind_flag_bits(PSEUDO_KIND_BEFORE), 1 << 5);
        assert_eq!(pseudo_kind_flag_bits(PSEUDO_KIND_BEFORE), V2NodeFlags::PSEUDO_BEFORE);
        assert_eq!(pseudo_kind_flag_bits(PSEUDO_KIND_AFTER), 1 << 6);
        assert_eq!(pseudo_kind_flag_bits(PSEUDO_KIND_AFTER), V2NodeFlags::PSEUDO_AFTER);

        let nodes = vec![node(-1, 1, V2NodeFlags::FIXED | V2NodeFlags::HAS_ORDER, NONE_TEXT_RUN, 0)];
        let before = spec_with(
            spec(10, Some(1)),
            false,
            V2NodeFlags::FIXED | V2NodeFlags::TRANSFORM_CB,
            0.0,
            0.0,
        );
        let after = spec_with(
            spec(11, None),
            false,
            V2NodeFlags::FIRST_LINE
                | V2NodeFlags::REPLACED_INTRINSIC
                | V2NodeFlags::HAS_ORDER
                | V2NodeFlags::ABSOLUTE
                | V2NodeFlags::STICKY,
            0.0,
            0.0,
        );
        let specs = vec![origin(Some(before), Some(after))];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 20).unwrap();

        // Real row flags pass through unchanged.
        assert_eq!(exp.rows[0].flags, V2NodeFlags::FIXED | V2NodeFlags::HAS_ORDER);
        assert_eq!(exp.rows[0].pseudo_kind, PSEUDO_KIND_NONE);
        assert_eq!(V2NodeFlags::pseudo_kind(exp.rows[0].flags), 0);

        let before_row = exp.rows[1];
        assert_eq!(
            before_row.flags,
            V2NodeFlags::FIXED | V2NodeFlags::TRANSFORM_CB | V2NodeFlags::PSEUDO_BEFORE | V2NodeFlags::HAS_TEXT
        );
        assert_eq!(before_row.pseudo_kind, PSEUDO_KIND_BEFORE);
        assert!(V2NodeFlags::has(before_row.flags, V2NodeFlags::PSEUDO_BEFORE));
        assert!(!V2NodeFlags::has(before_row.flags, V2NodeFlags::PSEUDO_AFTER));
        assert_eq!(
            V2NodeFlags::pseudo_kind(before_row.flags),
            pseudo_kind_flag_bits(before_row.pseudo_kind)
        );

        let after_row = exp.rows[2];
        assert_eq!(
            after_row.flags,
            V2NodeFlags::FIRST_LINE
                | V2NodeFlags::REPLACED_INTRINSIC
                | V2NodeFlags::HAS_ORDER
                | V2NodeFlags::ABSOLUTE
                | V2NodeFlags::STICKY
                | V2NodeFlags::PSEUDO_AFTER
        );
        assert_eq!(after_row.pseudo_kind, PSEUDO_KIND_AFTER);
        assert!(V2NodeFlags::has(after_row.flags, V2NodeFlags::PSEUDO_AFTER));
        assert!(!V2NodeFlags::has(after_row.flags, V2NodeFlags::PSEUDO_BEFORE));
        assert!(!V2NodeFlags::has(after_row.flags, V2NodeFlags::HAS_TEXT));

        // Every allowed extra bit is accepted when used alone.
        for bit in 0..32u32 {
            let mask = 1u32 << bit;
            if PSEUDO_FLAGS_EXTRA_ALLOWED_MASK & mask == 0 {
                continue;
            }
            let s = spec_with(spec(10, None), false, mask, 0.0, 0.0);
            let exp_one = synthesize_pseudo_rows(&nodes, &[origin(Some(s), None)], 20).unwrap();
            assert_eq!(exp_one.rows[1].flags, mask | V2NodeFlags::PSEUDO_BEFORE);
        }
    }

    // 13
    #[test]
    fn origin_row_invalid_flags_rejected() {
        let unknown = 1u32 << 11;
        let nodes = vec![node(-1, 1, unknown, NONE_TEXT_RUN, 0)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::InvalidFlags {
                index: 0,
                slot: PseudoSlot::Row,
                bits: unknown,
            })
        );

        let nodes = vec![node(-1, 1, V2NodeFlags::PSEUDO_BEFORE, NONE_TEXT_RUN, 0)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::InvalidFlags {
                index: 0,
                slot: PseudoSlot::Row,
                bits: V2NodeFlags::PSEUDO_BEFORE,
            })
        );

        let both = (1u32 << 31) | V2NodeFlags::PSEUDO_BEFORE | V2NodeFlags::PSEUDO_AFTER;
        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0), node(0, 2, both, NONE_TEXT_RUN, 1)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::InvalidFlags {
                index: 1,
                slot: PseudoSlot::Row,
                bits: (1u32 << 31) | V2NodeFlags::PSEUDO_BEFORE | V2NodeFlags::PSEUDO_AFTER,
            })
        );

        // All real-node known bits (except the pseudo kind bits) are accepted
        // unchanged on origin rows.
        let all_real = V2NodeFlags::KNOWN_MASK & !V2NodeFlags::PSEUDO_KIND_MASK;
        let nodes = vec![node(-1, 1, all_real, 0, 0)];
        let exp = synthesize_pseudo_rows(&nodes, &[], 4).unwrap();
        assert_eq!(exp.rows[0].flags, all_real);
    }

    // 14
    #[test]
    fn pseudo_spec_flags_extra_invalid_bits_rejected() {
        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0)];
        let cases: [(u32, PseudoSlot, u32); 7] = [
            (V2NodeFlags::HAS_TEXT, PseudoSlot::BeforeSpec, V2NodeFlags::HAS_TEXT),
            (V2NodeFlags::DISPLAY_NONE, PseudoSlot::BeforeSpec, V2NodeFlags::DISPLAY_NONE),
            (V2NodeFlags::PSEUDO_BEFORE, PseudoSlot::BeforeSpec, V2NodeFlags::PSEUDO_BEFORE),
            (V2NodeFlags::PSEUDO_AFTER, PseudoSlot::BeforeSpec, V2NodeFlags::PSEUDO_AFTER),
            (1u32 << 12, PseudoSlot::BeforeSpec, 1u32 << 12),
            (
                V2NodeFlags::HAS_TEXT | V2NodeFlags::PSEUDO_BEFORE | (1u32 << 12),
                PseudoSlot::BeforeSpec,
                V2NodeFlags::HAS_TEXT | V2NodeFlags::PSEUDO_BEFORE | (1u32 << 12),
            ),
            (V2NodeFlags::DISPLAY_NONE, PseudoSlot::AfterSpec, V2NodeFlags::DISPLAY_NONE),
        ];
        for (flags_extra, slot, expected_bits) in cases {
            let s = spec_with(spec(10, None), false, flags_extra, 0.0, 0.0);
            let specs = match slot {
                PseudoSlot::BeforeSpec => vec![origin(Some(s), None)],
                PseudoSlot::AfterSpec => vec![origin(None, Some(s))],
                PseudoSlot::Row => unreachable!(),
            };
            assert_eq!(
                synthesize_pseudo_rows(&nodes, &specs, 20),
                Err(PseudoBoxError::InvalidFlags {
                    index: 0,
                    slot,
                    bits: expected_bits,
                }),
                "flags_extra 0x{flags_extra:08x}"
            );
        }
    }

    // 15
    #[test]
    fn non_finite_and_negative_intrinsic_on_origin_rows_rejected() {
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0), node(0, 2, 0, NONE_TEXT_RUN, 1)];
            nodes[1].intrinsic_w = bad;
            assert_eq!(
                synthesize_pseudo_rows(&nodes, &[], 4),
                Err(PseudoBoxError::NonFiniteIntrinsic {
                    index: 1,
                    slot: PseudoSlot::Row,
                })
            );
            let mut nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0)];
            nodes[0].intrinsic_h = bad;
            assert_eq!(
                synthesize_pseudo_rows(&nodes, &[], 4),
                Err(PseudoBoxError::NonFiniteIntrinsic {
                    index: 0,
                    slot: PseudoSlot::Row,
                })
            );
        }

        let mut nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0)];
        nodes[0].intrinsic_w = -0.5;
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::NegativeIntrinsic {
                index: 0,
                slot: PseudoSlot::Row,
            })
        );
        let mut nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0)];
        nodes[0].intrinsic_h = -1.0e-6;
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::NegativeIntrinsic {
                index: 0,
                slot: PseudoSlot::Row,
            })
        );

        // -0.0 and positive finite intrinsics are accepted (matching v2_tree).
        let mut nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0)];
        nodes[0].intrinsic_w = -0.0;
        nodes[0].intrinsic_h = -0.0;
        assert!(synthesize_pseudo_rows(&nodes, &[], 4).is_ok());
        nodes[0].intrinsic_w = 300.0;
        nodes[0].intrinsic_h = 150.0;
        assert!(synthesize_pseudo_rows(&nodes, &[], 4).is_ok());
    }

    // 16
    #[test]
    fn non_finite_and_negative_intrinsic_on_pseudo_specs_rejected() {
        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0)];
        for (bad_w, bad_h) in [
            (f32::NAN, 0.0),
            (0.0, f32::NAN),
            (f32::INFINITY, 0.0),
            (0.0, f32::NEG_INFINITY),
            (-0.25, 0.0),
            (0.0, -1.0),
        ] {
            let s = spec_with(spec(10, None), false, 0, bad_w, bad_h);
            let expected = if !bad_w.is_finite() || !bad_h.is_finite() {
                PseudoBoxError::NonFiniteIntrinsic {
                    index: 0,
                    slot: PseudoSlot::BeforeSpec,
                }
            } else {
                PseudoBoxError::NegativeIntrinsic {
                    index: 0,
                    slot: PseudoSlot::BeforeSpec,
                }
            };
            assert_eq!(
                synthesize_pseudo_rows(&nodes, &[origin(Some(s), None)], 20),
                Err(expected),
                "before spec intrinsic ({bad_w}, {bad_h})"
            );

            let s = spec_with(spec(10, None), false, 0, bad_w, bad_h);
            let expected_after = match expected {
                PseudoBoxError::NonFiniteIntrinsic { index, .. } => {
                    PseudoBoxError::NonFiniteIntrinsic {
                        index,
                        slot: PseudoSlot::AfterSpec,
                    }
                }
                other => match other {
                    PseudoBoxError::NegativeIntrinsic { index, .. } => {
                        PseudoBoxError::NegativeIntrinsic {
                            index,
                            slot: PseudoSlot::AfterSpec,
                        }
                    }
                    _ => unreachable!(),
                },
            };
            assert_eq!(
                synthesize_pseudo_rows(&nodes, &[origin(None, Some(s))], 20),
                Err(expected_after),
                "after spec intrinsic ({bad_w}, {bad_h})"
            );
        }

        // Consulted specs are validated even when the origin or spec is display:none.
        let hidden_nodes = vec![node(-1, 1, V2NodeFlags::DISPLAY_NONE, NONE_TEXT_RUN, 0)];
        let bad = spec_with(spec(10, None), false, 0, f32::NAN, 0.0);
        assert_eq!(
            synthesize_pseudo_rows(&hidden_nodes, &[origin(Some(bad), None)], 20),
            Err(PseudoBoxError::NonFiniteIntrinsic {
                index: 0,
                slot: PseudoSlot::BeforeSpec,
            })
        );
        let suppressed = spec_with(spec(10, None), true, 0, 0.0, f32::INFINITY);
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[origin(None, Some(suppressed))], 20),
            Err(PseudoBoxError::NonFiniteIntrinsic {
                index: 0,
                slot: PseudoSlot::AfterSpec,
            })
        );
    }

    // 17
    #[test]
    fn parent_out_of_range_rejected() {
        for bad_parent in [-2i32, -100, 2, 99, i32::MIN, i32::MAX] {
            let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0), node(bad_parent, 2, 0, NONE_TEXT_RUN, 1)];
            assert_eq!(
                synthesize_pseudo_rows(&nodes, &[], 4),
                Err(PseudoBoxError::ParentOutOfRange {
                    index: 1,
                    parent_index: bad_parent,
                }),
                "parent {bad_parent}"
            );
        }
        // Parent pointing at a later row is legal input ordering for synthesize.
        let nodes = vec![node(1, 1, 0, NONE_TEXT_RUN, 0), node(-1, 2, 0, NONE_TEXT_RUN, 1)];
        let exp = synthesize_pseudo_rows(&nodes, &[], 4).unwrap();
        assert_eq!(shape(&exp), vec![(0, 1, Some(1), 2, -1), (0, 0, Some(0), 1, 0)]);
    }

    // 18
    #[test]
    fn self_loop_and_cycles_rejected_deterministically() {
        let nodes = vec![node(0, 1, 0, NONE_TEXT_RUN, 0)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::CycleDetected { index: 0 })
        );

        let nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 0),
            node(2, 1, 0, NONE_TEXT_RUN, 1),
            node(1, 1, 0, NONE_TEXT_RUN, 2),
        ];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::CycleDetected { index: 1 })
        );

        // Tail (row 1) feeds into cycle {2, 3}; min cycle row is 2.
        let nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 0),
            node(2, 1, 0, NONE_TEXT_RUN, 1),
            node(3, 1, 0, NONE_TEXT_RUN, 2),
            node(2, 1, 0, NONE_TEXT_RUN, 3),
        ];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::CycleDetected { index: 2 })
        );

        // 3-cycle {1, 2, 3}, min row 1 even though the walk enters at 1 -> 3 -> 2.
        let nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 0),
            node(3, 1, 0, NONE_TEXT_RUN, 1),
            node(1, 1, 0, NONE_TEXT_RUN, 2),
            node(2, 1, 0, NONE_TEXT_RUN, 3),
        ];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::CycleDetected { index: 1 })
        );

        // Two disjoint cycles {0, 1} and {2, 3}; first detected wins.
        let nodes = vec![
            node(1, 1, 0, NONE_TEXT_RUN, 0),
            node(0, 1, 0, NONE_TEXT_RUN, 1),
            node(3, 1, 0, NONE_TEXT_RUN, 2),
            node(2, 1, 0, NONE_TEXT_RUN, 3),
        ];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::CycleDetected { index: 0 })
        );

        // Cycle with a separate valid root present is still rejected.
        let nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 0),
            node(2, 1, 0, NONE_TEXT_RUN, 1),
            node(1, 1, 0, NONE_TEXT_RUN, 2),
        ];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::CycleDetected { index: 1 })
        );
    }

    // 19
    #[test]
    fn style_id_out_of_range_rejected_for_rows_and_specs() {
        let nodes = vec![node(-1, 4, 0, NONE_TEXT_RUN, 0)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::StyleIdOutOfRange {
                index: 0,
                slot: PseudoSlot::Row,
                style_id: 4,
                style_count: 4,
            })
        );
        // style_count == 0 rejects every row.
        let nodes = vec![node(-1, 0, 0, NONE_TEXT_RUN, 0)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 0),
            Err(PseudoBoxError::StyleIdOutOfRange {
                index: 0,
                slot: PseudoSlot::Row,
                style_id: 0,
                style_count: 0,
            })
        );
        // Style 0 is fine when style_count >= 1.
        assert!(synthesize_pseudo_rows(&nodes, &[], 1).is_ok());

        // Pseudo spec style_id bounds (before and after distinguished).
        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0)];
        let bad_before = spec(5, None);
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[origin(Some(bad_before), None)], 3),
            Err(PseudoBoxError::StyleIdOutOfRange {
                index: 0,
                slot: PseudoSlot::BeforeSpec,
                style_id: 5,
                style_count: 3,
            })
        );
        let bad_after = spec(3, None);
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[origin(None, Some(bad_after))], 3),
            Err(PseudoBoxError::StyleIdOutOfRange {
                index: 0,
                slot: PseudoSlot::AfterSpec,
                style_id: 3,
                style_count: 3,
            })
        );

        // u32::MAX edge cases compared in u64 without overflow.
        let nodes = vec![node(-1, u32::MAX, 0, NONE_TEXT_RUN, 0)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], u32::MAX),
            Err(PseudoBoxError::StyleIdOutOfRange {
                index: 0,
                slot: PseudoSlot::Row,
                style_id: u32::MAX,
                style_count: u32::MAX,
            })
        );
        let nodes = vec![node(-1, u32::MAX - 1, 0, NONE_TEXT_RUN, 0)];
        assert!(synthesize_pseudo_rows(&nodes, &[], u32::MAX).is_ok());
    }

    // 20
    #[test]
    fn csr_builder_and_children_slices() {
        let nodes = complex_nodes();
        let specs = complex_specs();
        let exp = synthesize_pseudo_rows(&nodes, &specs, 40).unwrap();

        // children(origin) returns [before_exp, child1_exp, child2_exp, after_exp]
        // in exact order for a direct tree.
        let direct_nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 0),
            node(0, 2, 0, NONE_TEXT_RUN, 1),
            node(0, 3, 0, NONE_TEXT_RUN, 2),
        ];
        let direct_specs = vec![
            origin(Some(spec(10, None)), Some(spec(11, None))),
            OriginPseudoSpecs::default(),
            OriginPseudoSpecs::default(),
        ];
        let direct = synthesize_pseudo_rows(&direct_nodes, &direct_specs, 20).unwrap();
        assert_eq!(direct.children(0), &[1u32, 2, 3, 4][..]);

        // Complex tree CSR slices match the preorder children order.
        assert_eq!(exp.children(0), &[1u32, 2, 5, 9][..]);
        assert_eq!(exp.children(2), &[3u32][..]);
        assert_eq!(exp.children(3), &[4u32][..]);
        assert_eq!(exp.children(5), &[6u32, 7, 8][..]);
        assert_eq!(exp.children(10), &[11u32, 12][..]);
        for i in [1usize, 4, 6, 7, 8, 9, 11, 12] {
            assert!(exp.children(i).is_empty(), "row {i} should be a leaf");
        }

        // Rebuilding CSR from rows reproduces the stored columns.
        let csr = PseudoExpansion::build_children_csr(&exp.rows).unwrap();
        assert_eq!(csr.child_offset, exp.child_offset);
        assert_eq!(csr.child_index, exp.child_index);
        assert_eq!(csr.node_count(), exp.rows.len());
        assert_eq!(csr.children(0), exp.children(0));
        assert_eq!(exp.child_offset.len(), exp.rows.len() + 1);
        assert_eq!(exp.child_index.len(), exp.rows.len() - exp.root_indices().len());
        assert_eq!(*exp.child_offset.last().unwrap() as usize, exp.child_index.len());

        // Every non-root appears exactly once in child_index; roots never appear.
        let mut seen = vec![0u32; exp.rows.len()];
        for &child in &exp.child_index {
            seen[child as usize] += 1;
        }
        for (i, row) in exp.rows.iter().enumerate() {
            assert_eq!(seen[i], u32::from(row.parent_index != -1), "row {i}");
        }

        // Manual preorder rows: root, two children.
        let manual = vec![
            expanded_row(-1, PSEUDO_KIND_NONE, 0),
            expanded_row(0, PSEUDO_KIND_BEFORE, 0),
            expanded_row(0, PSEUDO_KIND_AFTER, 0),
        ];
        let manual_csr = PseudoExpansion::build_children_csr(&manual).unwrap();
        assert_eq!(manual_csr.child_offset, vec![0, 2, 2, 2]);
        assert_eq!(manual_csr.child_index, vec![1, 2]);
        assert_eq!(manual_csr.children(0), &[1u32, 2][..]);
        let empty = PseudoExpansion::build_children_csr(&[]).unwrap();
        assert_eq!(empty.child_offset, vec![0]);
        assert!(empty.child_index.is_empty());
    }

    // 21
    #[test]
    fn csr_builder_rejects_non_preorder_or_out_of_range_parents() {
        // Parent appears later (not preorder): row 0 -> parent 1.
        let rows = vec![
            expanded_row(1, PSEUDO_KIND_NONE, 0),
            expanded_row(-1, PSEUDO_KIND_NONE, 1),
        ];
        assert_eq!(
            PseudoExpansion::build_children_csr(&rows),
            Err(PseudoBoxError::ParentOutOfRange {
                index: 0,
                parent_index: 1,
            })
        );

        // Self-parent.
        let rows = vec![expanded_row(0, PSEUDO_KIND_NONE, 0)];
        assert_eq!(
            PseudoExpansion::build_children_csr(&rows),
            Err(PseudoBoxError::ParentOutOfRange {
                index: 0,
                parent_index: 0,
            })
        );

        // Out-of-range parent and parent < -1.
        let rows = vec![expanded_row(-1, PSEUDO_KIND_NONE, 0), expanded_row(5, PSEUDO_KIND_NONE, 1)];
        assert_eq!(
            PseudoExpansion::build_children_csr(&rows),
            Err(PseudoBoxError::ParentOutOfRange {
                index: 1,
                parent_index: 5,
            })
        );
        let rows = vec![expanded_row(-2, PSEUDO_KIND_NONE, 0)];
        assert_eq!(
            PseudoExpansion::build_children_csr(&rows),
            Err(PseudoBoxError::ParentOutOfRange {
                index: 0,
                parent_index: -2,
            })
        );

        // A later legal child after a bad first row still reports the first bad row.
        let rows = vec![
            expanded_row(-1, PSEUDO_KIND_NONE, 0),
            expanded_row(0, PSEUDO_KIND_NONE, 1),
            expanded_row(1, PSEUDO_KIND_NONE, 2),
            expanded_row(9, PSEUDO_KIND_NONE, 3),
        ];
        assert_eq!(
            PseudoExpansion::build_children_csr(&rows),
            Err(PseudoBoxError::ParentOutOfRange {
                index: 3,
                parent_index: 9,
            })
        );
    }

    // 22
    #[test]
    fn origin_and_source_maps_cover_real_and_pseudo_rows() {
        let nodes = complex_nodes();
        let specs = complex_specs();
        let exp = synthesize_pseudo_rows(&nodes, &specs, 40).unwrap();

        // original_row_to_expanded: every original row maps to its real expanded row.
        let expected_map = [0u32, 2, 5, 7, 3, 10, 11];
        assert_eq!(exp.original_row_to_expanded, expected_map);
        for (orig, &expanded) in expected_map.iter().enumerate() {
            let row = exp.rows[expanded as usize];
            assert_eq!(row.pseudo_kind, PSEUDO_KIND_NONE);
            assert_eq!(row.origin_index, orig as u32);
            assert_eq!(exp.source_row_of_expanded[expanded as usize], Some(orig as u32));
            assert_eq!(row.external_node_id, nodes[orig].external_node_id);
            assert_eq!(row.style_id, nodes[orig].style_id);
        }

        // Pseudo rows: source None, origin_index = origin original row, parent =
        // expanded origin row.
        let pseudo_expectations = [
            (1usize, 0u32, 0usize),  // e1 before origin row 0
            (4usize, 4u32, 3usize),  // e4 before origin row 4
            (6usize, 2u32, 5usize),  // e6 before origin row 2
            (8usize, 2u32, 5usize),  // e8 after origin row 2
            (9usize, 0u32, 0usize),  // e9 after origin row 0
            (12usize, 5u32, 10usize), // e12 after origin row 5
        ];
        assert_eq!(
            exp.rows.iter().filter(|r| r.is_pseudo()).count(),
            pseudo_expectations.len()
        );
        for (expanded, origin, origin_expanded) in pseudo_expectations {
            let row = exp.rows[expanded];
            assert!(row.is_pseudo());
            assert_eq!(exp.source_row_of_expanded[expanded], None);
            assert_eq!(row.origin_index, origin);
            assert_eq!(row.parent_index, origin_expanded as i32);
            assert_eq!(exp.original_row_to_expanded[origin as usize] as usize, origin_expanded);
            assert_eq!(exp.rows[origin_expanded].pseudo_kind, PSEUDO_KIND_NONE);
        }
    }

    // 23
    #[test]
    fn expansion_invariants_hold_for_complex_tree() {
        let nodes = complex_nodes();
        let specs = complex_specs();
        let exp = synthesize_pseudo_rows(&nodes, &specs, 40).unwrap();
        assert_expansion_invariants(&exp, 7, 2);

        // Same tree, but with every pseudo visible/none mixed and row order shuffled
        // for a second invariant sweep: attach specs to every row.
        let every_specs = vec![
            origin(Some(spec(20, None)), Some(spec(21, Some(1)))),
            origin(None, Some(spec(22, Some(2)))),
            origin(Some(spec(23, Some(3))), None),
            origin(Some(spec(24, None)), Some(spec(25, None))),
            origin(Some(spec(26, Some(0))), Some(spec(27, Some(4)))),
            origin(None, None),
            origin(Some(spec(28, None)), None),
        ];
        let exp_all = synthesize_pseudo_rows(&nodes, &every_specs, 40).unwrap();
        // 7 real + 2 (row0) + 1 (row1) + 1 (row2) + 2 (row3) + 2 (row4) + 0 (row5) + 1 (row6) = 16
        assert_eq!(exp_all.len(), 16);
        assert_expansion_invariants(&exp_all, 7, 2);
    }

    // 24
    #[test]
    fn empty_inputs_and_identity_expansion() {
        let exp = synthesize_pseudo_rows(&[], &[], 0).unwrap();
        assert!(exp.is_empty());
        assert_eq!(exp.len(), 0);
        assert_eq!(exp.child_offset, vec![0]);
        assert!(exp.child_index.is_empty());
        assert!(exp.rows.is_empty());
        assert!(exp.source_row_of_expanded.is_empty());
        assert!(exp.original_row_to_expanded.is_empty());
        assert!(exp.root_indices().is_empty());

        // Extra specs with no nodes are ignored.
        let exp_extra = synthesize_pseudo_rows(
            &[],
            &[origin(Some(spec(10, None)), Some(spec(11, None)))],
            20,
        )
        .unwrap();
        assert!(exp_extra.is_empty());

        // Preorder input with no specs is an identity expansion.
        let nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 0),
            node(0, 2, 0, NONE_TEXT_RUN, 1),
            node(1, 3, 0, NONE_TEXT_RUN, 2),
        ];
        let exp = synthesize_pseudo_rows(&nodes, &[], 4).unwrap();
        assert_eq!(shape(&exp), vec![
            (0, 0, Some(0), 1, -1),
            (0, 1, Some(1), 2, 0),
            (0, 2, Some(2), 3, 1),
        ]);
        assert_eq!(exp.original_row_to_expanded, vec![0, 1, 2]);
        assert_expansion_invariants(&exp, 3, 1);

        // Out-of-order input rows are emitted in deterministic preorder.
        let shuffled = vec![node(1, 2, 0, NONE_TEXT_RUN, 1), node(-1, 1, 0, NONE_TEXT_RUN, 0)];
        let exp = synthesize_pseudo_rows(&shuffled, &[], 4).unwrap();
        assert_eq!(shape(&exp), vec![(0, 1, Some(1), 1, -1), (0, 0, Some(0), 2, 0)]);
        assert_eq!(exp.original_row_to_expanded, vec![1, 0]);
        assert_expansion_invariants(&exp, 2, 1);
    }

    // 25
    #[test]
    fn pseudo_row_copies_spec_fields_and_uses_sentinels() {
        let nodes = vec![
            node(-1, 1, V2NodeFlags::REPLACED_INTRINSIC, 7, 50),
            node(0, 2, 0, NONE_TEXT_RUN, 51),
        ];
        let before = spec_with(spec(9, Some(4)), false, V2NodeFlags::REPLACED_INTRINSIC, 12.5, 7.25);
        let after = spec_with(spec(8, None), false, V2NodeFlags::FIXED, 3.0, 4.5);
        let specs = vec![origin(Some(before), Some(after)), OriginPseudoSpecs::default()];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 10).unwrap();
        assert_eq!(NONE_EXTERNAL_NODE_ID, u32::MAX);
        assert_eq!(NONE_TEXT_RUN, u32::MAX);

        let b = exp.rows[1];
        assert_eq!(b.pseudo_kind, PSEUDO_KIND_BEFORE);
        assert_eq!(b.origin_index, 0);
        assert_eq!(b.parent_index, 0);
        assert_eq!(b.style_id, 9);
        assert_eq!(b.text_run_id, 4);
        assert_eq!(b.intrinsic_w, 12.5);
        assert_eq!(b.intrinsic_h, 7.25);
        assert_eq!(b.external_node_id, NONE_EXTERNAL_NODE_ID);
        assert_eq!(
            b.flags,
            V2NodeFlags::REPLACED_INTRINSIC | V2NodeFlags::HAS_TEXT | V2NodeFlags::PSEUDO_BEFORE
        );

        // Order is [real0, before0, real child, after0].
        let a = exp.rows[3];
        assert_eq!(a.pseudo_kind, PSEUDO_KIND_AFTER);
        assert_eq!(a.origin_index, 0);
        assert_eq!(a.parent_index, 0);
        assert_eq!(a.style_id, 8);
        assert_eq!(a.text_run_id, NONE_TEXT_RUN);
        assert_eq!(a.intrinsic_w, 3.0);
        assert_eq!(a.intrinsic_h, 4.5);
        assert_eq!(a.external_node_id, NONE_EXTERNAL_NODE_ID);
        assert_eq!(a.flags, V2NodeFlags::FIXED | V2NodeFlags::PSEUDO_AFTER);

        // Real rows keep their own fields untouched.
        assert_eq!(exp.rows[0].external_node_id, 50);
        assert_eq!(exp.rows[0].intrinsic_w, 0.0);
        assert_eq!(exp.rows[0].style_id, 1);
        assert_eq!(exp.rows[0].text_run_id, 7);
        assert_eq!(exp.rows[0].flags, V2NodeFlags::REPLACED_INTRINSIC);
        assert_eq!(exp.rows[2].pseudo_kind, PSEUDO_KIND_NONE);
        assert_eq!(exp.rows[2].parent_index, 0);
        assert_eq!(exp.rows[2].external_node_id, 51);
        assert_eq!(exp.rows[2].style_id, 2);
        assert_eq!(exp.rows[2].text_run_id, NONE_TEXT_RUN);
        assert_eq!(exp.rows[2].flags, 0);
        assert_eq!(exp.children(0), &[1u32, 2, 3][..]);
        assert_expansion_invariants(&exp, 2, 1);
    }

    // 26
    #[test]
    fn validation_order_is_fail_fast_and_documented() {
        // parent range before flags on the same row.
        let nodes = vec![
            node(-1, 1, 0, NONE_TEXT_RUN, 0),
            node(-2, 1, 1u32 << 11, NONE_TEXT_RUN, 1),
        ];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::ParentOutOfRange {
                index: 1,
                parent_index: -2,
            })
        );

        // Earlier row error wins over later row error.
        let nodes = vec![
            node(-1, 1, 1u32 << 11, NONE_TEXT_RUN, 0),
            PseudoInputRow {
                parent_index: 0,
                style_id: 1,
                flags: 0,
                text_run_id: NONE_TEXT_RUN,
                intrinsic_w: f32::NAN,
                intrinsic_h: 0.0,
                external_node_id: 1,
            },
        ];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::InvalidFlags {
                index: 0,
                slot: PseudoSlot::Row,
                bits: 1u32 << 11,
            })
        );

        // Within a row: flags -> intrinsic -> style_id -> before spec -> after spec.
        let nodes = vec![PseudoInputRow {
            parent_index: -1,
            style_id: 99,
            flags: 0,
            text_run_id: NONE_TEXT_RUN,
            intrinsic_w: f32::NAN,
            intrinsic_h: 0.0,
            external_node_id: 0,
        }];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::NonFiniteIntrinsic {
                index: 0,
                slot: PseudoSlot::Row,
            })
        );
        let nodes = vec![node(-1, 99, 0, NONE_TEXT_RUN, 0)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[origin(Some(spec(10, None)), None)], 4),
            Err(PseudoBoxError::StyleIdOutOfRange {
                index: 0,
                slot: PseudoSlot::Row,
                style_id: 99,
                style_count: 4,
            })
        );

        let nodes = vec![node(-1, 1, 0, NONE_TEXT_RUN, 0)];
        let bad_flags = spec_with(spec(10, None), false, V2NodeFlags::HAS_TEXT, 0.0, 0.0);
        let bad_intrinsic = spec_with(spec(10, None), false, 0, f32::NAN, 0.0);
        assert_eq!(
            synthesize_pseudo_rows(
                &nodes,
                &[origin(Some(bad_flags), Some(bad_intrinsic))],
                20
            ),
            Err(PseudoBoxError::InvalidFlags {
                index: 0,
                slot: PseudoSlot::BeforeSpec,
                bits: V2NodeFlags::HAS_TEXT,
            })
        );
        let bad_style = spec(50, Some(NONE_TEXT_RUN));
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[origin(Some(bad_style), None)], 20),
            Err(PseudoBoxError::StyleIdOutOfRange {
                index: 0,
                slot: PseudoSlot::BeforeSpec,
                style_id: 50,
                style_count: 20,
            })
        );
        // Cycle detection runs after per-row validation: invalid flags beat a cycle.
        let nodes = vec![node(0, 1, 1u32 << 30, NONE_TEXT_RUN, 0)];
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 4),
            Err(PseudoBoxError::InvalidFlags {
                index: 0,
                slot: PseudoSlot::Row,
                bits: 1u32 << 30,
            })
        );
    }

    // 27
    #[test]
    fn error_display_and_std_error() {
        fn assert_error<E: std::error::Error>(_: &E) {}
        let errors = [
            PseudoBoxError::ParentOutOfRange { index: 2, parent_index: -7 },
            PseudoBoxError::CycleDetected { index: 3 },
            PseudoBoxError::NonFiniteIntrinsic {
                index: 4,
                slot: PseudoSlot::BeforeSpec,
            },
            PseudoBoxError::NegativeIntrinsic {
                index: 5,
                slot: PseudoSlot::AfterSpec,
            },
            PseudoBoxError::InvalidFlags {
                index: 6,
                slot: PseudoSlot::Row,
                bits: 1 << 11,
            },
            PseudoBoxError::StyleIdOutOfRange {
                index: 7,
                slot: PseudoSlot::BeforeSpec,
                style_id: 9,
                style_count: 8,
            },
            PseudoBoxError::InvalidTextRunId {
                index: 8,
                slot: PseudoSlot::AfterSpec,
                text_run_id: u32::MAX,
            },
            PseudoBoxError::TooManyRows { count: 10 },
        ];
        for err in errors {
            assert_error(&err);
            let text = format!("{err}");
            assert!(!text.is_empty());
            assert!(text.contains("row") || text.contains("row count"), "{text}");
        }
        assert!(PseudoBoxError::CycleDetected { index: 3 }.to_string().contains('3'));
        assert!(PseudoBoxError::InvalidFlags {
            index: 6,
            slot: PseudoSlot::Row,
            bits: 1 << 11
        }
        .to_string()
        .contains("0x00000800"));
    }

    // 28
    #[test]
    fn deep_chain_100k_expands_and_builds_csr_and_drops_iteratively() {
        let n = 100_000usize;
        let nodes: Vec<PseudoInputRow> = (0..n)
            .map(|i| {
                let parent = if i == 0 { -1 } else { (i - 1) as i32 };
                node(parent, (i % 16) as u32, 0, NONE_TEXT_RUN, i as u32)
            })
            .collect();
        let specs = vec![
            origin(Some(spec(100, Some(0))), Some(spec(101, None)));
            n
        ];
        let exp = synthesize_pseudo_rows(&nodes, &specs, 200).expect("deep chain must expand");

        // Chain preorder: real_0, before_0, real_1, before_1, ..., real_{n-1},
        // before_{n-1}, after_{n-1}, ..., after_0.
        assert_eq!(exp.len(), 3 * n);
        assert_eq!(exp.rows.len(), 300_000);
        assert_eq!(exp.rows[0].pseudo_kind, PSEUDO_KIND_NONE);
        assert_eq!(exp.rows[0].origin_index, 0);
        assert_eq!(exp.rows[0].parent_index, -1);
        assert_eq!(exp.rows[1].pseudo_kind, PSEUDO_KIND_BEFORE);
        assert_eq!(exp.rows[1].origin_index, 0);
        assert_eq!(exp.rows[1].parent_index, 0);
        assert_eq!(exp.rows[1].style_id, 100);
        assert_eq!(exp.rows[1].text_run_id, 0);
        assert!(V2NodeFlags::has(exp.rows[1].flags, V2NodeFlags::HAS_TEXT));
        assert!(V2NodeFlags::has(exp.rows[1].flags, V2NodeFlags::PSEUDO_BEFORE));
        assert_eq!(exp.rows[299_999].pseudo_kind, PSEUDO_KIND_AFTER);
        assert_eq!(exp.rows[299_999].origin_index, 0);
        assert_eq!(exp.rows[299_999].parent_index, 0);
        assert_eq!(exp.rows[299_999].style_id, 101);
        assert_eq!(exp.rows[299_999].text_run_id, NONE_TEXT_RUN);
        assert!(!V2NodeFlags::has(exp.rows[299_999].flags, V2NodeFlags::HAS_TEXT));

        for &i in &[1usize, 50_000, n - 1] {
            let real = 2 * i;
            let before = real + 1;
            let after = 3 * n - 1 - i;
            let parent_real = if i == 0 { -1 } else { (2 * (i - 1)) as i32 };
            assert_eq!(exp.rows[real].pseudo_kind, PSEUDO_KIND_NONE, "real_{i}");
            assert_eq!(exp.rows[real].origin_index, i as u32);
            assert_eq!(exp.rows[real].parent_index, parent_real);
            assert_eq!(exp.rows[real].external_node_id, i as u32);
            assert_eq!(exp.rows[before].pseudo_kind, PSEUDO_KIND_BEFORE, "before_{i}");
            assert_eq!(exp.rows[before].origin_index, i as u32);
            assert_eq!(exp.rows[before].parent_index, real as i32);
            assert_eq!(exp.rows[after].pseudo_kind, PSEUDO_KIND_AFTER, "after_{i}");
            assert_eq!(exp.rows[after].origin_index, i as u32);
            assert_eq!(exp.rows[after].parent_index, real as i32);
        }

        // CSR derived iteratively and consistent with the chain shape.
        assert_eq!(exp.child_offset.len(), 300_001);
        assert_eq!(exp.child_index.len(), 299_999);
        assert_eq!(exp.root_indices(), vec![0]);
        assert_eq!(exp.children(0), &[1u32, 2, 299_999][..]);
        assert_eq!(
            exp.children(2 * (n - 2)),
            &[(2 * (n - 2) + 1) as u32, (2 * (n - 2) + 2) as u32, (2 * n + 1) as u32][..]
        );
        assert_eq!(exp.children(2 * (n - 1)), &[(2 * (n - 1) + 1) as u32, (2 * (n - 1) + 2) as u32][..]);
        assert!(exp.children(1).is_empty());
        assert_eq!(exp.source_row_of_expanded[1], None);
        assert_eq!(exp.source_row_of_expanded[2], Some(1));
        assert_eq!(exp.original_row_to_expanded[0], 0);
        assert_eq!(exp.original_row_to_expanded[n - 1], (2 * (n - 1)) as u32);

        // Explicit drop: flat Vecs only, no recursive drop chain.
        drop(exp);
    }

    // 29
    #[test]
    fn deep_cycle_100k_rejected_fast_without_hang() {
        let n = 100_000usize;
        let chain = |i: usize| node(if i == 0 { -1 } else { (i - 1) as i32 }, 0, 0, NONE_TEXT_RUN, i as u32);

        // Giant cycle through all rows: row 0's parent points at the tail.
        let mut nodes: Vec<PseudoInputRow> = (0..n).map(chain).collect();
        nodes[0].parent_index = (n - 1) as i32;
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 1),
            Err(PseudoBoxError::CycleDetected { index: 0 })
        );

        // Self-loop only at the deepest row; the rest of the chain is acyclic.
        let mut nodes: Vec<PseudoInputRow> = (0..n).map(chain).collect();
        nodes[n - 1].parent_index = (n - 1) as i32;
        assert_eq!(
            synthesize_pseudo_rows(&nodes, &[], 1),
            Err(PseudoBoxError::CycleDetected { index: (n - 1) as u32 })
        );

        // Deep acyclic chain succeeds (sanity check that depth itself is not rejected).
        let nodes: Vec<PseudoInputRow> = (0..n).map(chain).collect();
        let exp = synthesize_pseudo_rows(&nodes, &[], 1).unwrap();
        assert_eq!(exp.len(), n);
        assert_eq!(exp.original_row_to_expanded[n - 1], (n - 1) as u32);
        drop(exp);
    }
}

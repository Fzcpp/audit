// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! M1466: CSS stacking contexts 与 paint order 的纯数据模型（CSS 2.1 Appendix E /
//! CSS Position 3 / CSS Color 3/4 §3.2 opacity / CSS Transforms 1 / CSS Compositing 1
//! isolation / CSS Containment contain:paint|layout / Flexbox & Grid item z-index）。
//!
//! 本模块补齐 blueprint §3.3.2 的 `paint_order_key`（"(z_index, 树序) 排序键"）输出列
//! 与 §4.1 的「场景节点按树 paint order / z-index 展开」所需的精确画序、原子子树边界与
//! 命中序。全部为纯函数 + `Vec`，不依赖 layout 引擎状态，不递归（10 万节点深链安全）。
//!
//! # 输入模型
//!
//! 每个节点是一条 [`PaintOrderNodeInput`]：
//! - `parent_index`：`-1` 表示根（文档根，或多根森林中的一个根）；否则为父节点下标。
//!   输入数组顺序即文档树序（兄弟按输入下标升序），`tree_order` 由本模块按前序遍历重新编号。
//! - `kind`：[`PaintBoxKind`] 显式区分根 / 块 / 浮动 / 行内 / 定位盒，避免 bool 组合出非法态。
//! - `z_index`：`None` 等价 CSS `z-index: auto`；`Some(v)` 等价整数 z-index。
//! - `creates_stacking_context`：由调用方按计算样式权威计算，本模块绝不重新推导。
//!   典型触发条件（任一成立）：
//!   - 根元素（`parent_index == -1`，本模块始终视为堆叠上下文根）；
//!   - 定位元素（relative/absolute/fixed/sticky）且 `z-index != auto`；
//!   - `position: fixed` / `position: sticky`（CSS Position 3：无论 z-index 均建立堆叠上下文）；
//!   - flex / grid item 且 `z-index != auto`（即使 `position: static`）；
//!   - `opacity < 1`、`transform != none`、`filter != none`、`backdrop-filter != none`、
//!     `perspective != none`、`clip-path != none`、`mask != none`；
//!   - `mix-blend-mode != normal`、`isolation: isolate`；
//!   - `contain: paint | layout | strict | content`；
//!   - `will-change` 指定了上述任一属性。
//!
//! # 堆叠上下文内的 6 个参与层（[`css_paint_layer`]）
//!
//! 根节点自身背景/边框是层 0（[`PAINT_LAYER_ROOT_BACKGROUND`]），先于一切子项。
//! 其余参与最近祖先「真实堆叠上下文」的节点按下表分层（数值越大越靠上/后画）：
//!
//! | 层 | 常量 | CSS Appendix E 步骤 | 成员 |
//! |----|------|----------------------|------|
//! | 1 | [`PAINT_LAYER_NEGATIVE_Z`] | 步骤 3 | 负 z-index 子堆叠上下文（含负 z 定位盒），按 `(z_index, tree_order)` 升序 |
//! | 2 | [`PAINT_LAYER_IN_FLOW_BLOCK`] | 步骤 4 | 流内、非行内级、非定位后代（Block 背景/边框），按 tree order |
//! | 3 | [`PAINT_LAYER_IN_FLOW_FLOAT`] | 步骤 5 | 非定位浮动，按 tree order |
//! | 4 | [`PAINT_LAYER_IN_FLOW_INLINE`] | 步骤 6 | 流内行内级后代（Inline/文本），按 tree order |
//! | 5 | [`PAINT_LAYER_ZERO_OR_AUTO_POSITIONED`] | 步骤 8 | stack level 为 0 的子堆叠上下文（`z-index: 0/auto` 定位盒、`opacity<1`/`transform` 等非定位堆叠上下文）与 `z-index: auto` 定位后代，按 tree order |
//! | 6 | [`PAINT_LAYER_POSITIVE_Z`] | 步骤 9 | 正 z-index 子堆叠上下文（含正 z 定位盒），按 `(z_index, tree_order)` 升序 |
//!
//! ## 规则细节（逐条对应 CSS 规范）
//!
//! 1. **非定位节点永不使用 z-index**：`Block`/`Float`/`Inline` 且 `creates_stacking_context == false`
//!    时，`z_index` 被忽略（CSS 2.1 §9.9.1 / Appendix E），分别落层 2/3/4。
//!    例外是 flex/grid item：它们虽 `position: static`，但 `z-index != auto` 时由调用方置
//!    `creates_stacking_context = true`，此时按 stack level = z_index 落层 1/5/6。
//! 2. **非定位堆叠上下文落层 5**：`opacity < 1`、`transform`、`filter`、`mix-blend-mode`、
//!    `isolation: isolate`、`contain: paint/layout` 等非定位堆叠上下文是 stack level 0 的子堆叠
//!    上下文，与 `position: relative; z-index: 0` 同层（CSS Color 3/4 §3.2："must paint the layer
//!    it creates ... at the same stacking order that would be used if it were a positioned element
//!    with z-index: 0 and opacity: 1"；Appendix E 步骤 8："the child stacking contexts with stack
//!    level 0"）。它晚于全部层 2/3/4 的流内块/浮动/行内，与其它层 5 项按 tree order 交错。
//!    不落层 4：落层 4 会让它早于其后出现的定位 `z-index: 0` 元素，与规范相反。
//! 3. **定位 `z-index: auto`（不建立堆叠上下文）是伪堆叠上下文**：本身落层 5，按 tree order
//!    与其它层 5 项排序；其**非定位、非堆叠上下文**后代紧随其后、在内部按 2/3/4 层绘制；
//!    但其**定位后代与真正建立堆叠上下文的后代**被提升回最近祖先真实堆叠上下文，按各自层参与
//!    （Appendix E 步骤 8："treat the element as if it created a new stacking context, but any
//!    positioned descendants and descendants which actually create a new stacking context should
//!    be considered part of the parent stacking context, not this new one"）。
//! 4. **真实堆叠上下文原子性**：建立堆叠上下文的节点（非根）在父上下文中是单个原子项，它的
//!    整棵子树在内部排好后连续输出，外部节点绝不插入其间。因此嵌套堆叠上下文内再大的 z-index
//!    （如 z=9999）也不能越过父上下文里排在它之后的兄弟（如 z=2）。
//! 5. **非堆叠上下文父节点不创建界限**：负 z-index 子节点（自身建立堆叠上下文）越过非堆叠的
//!    父节点，直接参与最近祖先堆叠上下文：
//!    - 祖父是堆叠上下文、父是非定位非堆叠块时，负 z 子节点在层 1，**早于**父块背景（层 2）
//!      ——即被父背景盖住（经典 Appendix E 负 z 用例）；
//!    - 父自身就是堆叠上下文（如 `position: relative; z-index: 0`）时，负 z 子节点参与父上下文
//!      的层 1，**晚于**父自身背景（层 0），即画在父背景之上。
//! 6. **层 1 / 层 6 的排序**：按 `(z_index, tree_order)` 升序（层 1 最负的先画，层 6 最小正数先画；
//!    同 z 按 tree order）。层 2/3/4/5 只按 tree order。
//! 7. **根节点**：`parent_index == -1` 的节点一律视为堆叠上下文根（其 `kind`/`z_index`/
//!    `creates_stacking_context` 不参与分层；`StackingRoot` 仅允许出现在根，非根出现返回
//!    [`PaintOrderError::StackingRootNotRoot`]）。支持多根森林，各根按输入顺序输出、互不交错。
//! 8. **`creates_stacking_context` 权威**：即使 `kind == Positioned` 且 `z_index == Some(v)`，若
//!    调用方置 `creates_stacking_context == false`，本模块仍按 v 落层 1/6，但把它当作**非原子**
//!    伪上下文（其定位/堆叠上下文后代照常提升）。规范下定位盒整数 z 必然建立堆叠上下文，
//!    调用方应置 true。
//!
//! # 输出语义（node-box paint events，不是每节点子树块）
//!
//! [`compute_paint_order`] 返回长度为 `nodes.len()` 的下标序列，每个节点恰好出现一次，代表
//! 「该节点自身盒（背景/边框，或文本节点的字形盒）的一次绘制事件」；后代是独立条目。
//! 文本 run 应建模为独立的 `Inline` 节点（与内核 `DomNode` / `DomTextNode` 展开一致）；块元素
//! 若有直接文本，由调用方拆成 Inline 子节点，才能得到 CSS「块背景 → 浮动 → 行内文字」的精确
//! 相对序。
//!
//! 不变式：
//! - 每个真实堆叠上下文根（根节点或 `creates_stacking_context == true`）的整棵子树在输出中
//!   连续，且以该根自身开头（原子块 / GroupNode 边界可由 `PaintedNodeOrder::stacking_context_parent`
//!   与连续区间求出）；
//! - 非堆叠上下文节点的子树**不保证**连续：被提升的定位/堆叠上下文后代按 CSS 规则绘制在祖先
//!   上下文的其他层（如负 z 子节点先于父块背景），这正是规范行为；
//! - 定位 `z-index: auto` 伪上下文（非堆叠上下文）自身的「非定位流内」子树紧随其盒之后，
//!   被提升的后代除外。
//!
//! # `paint_order_key`
//!
//! [`pack_paint_order_key`] 把 `(z_index, tree_order)` 双射、保序地压进 `u64`：
//! `biased_z = (z_index as i64 - i32::MIN as i64) as u64`（值域 0..=u32::MAX），
//! `key = (biased_z << 32) | tree_order as u64`。`u64` 升序 == `(z_index, tree_order)` 字典序升序。
//!
//! [`paint_order_key_for_output`] 是 blueprint §3.3.2 输出列 `paint_order_key` 的取值函数：
//! 调用方传入**解析后的有效 z**（[`resolved_effective_z_index`]：层 1 为负 z、层 6 为正 z、
//! 层 0/2/3/4/5（非定位、`z-index: auto`、`z-index: 0` 堆叠上下文）一律 0）与 tree_order。
//! 注意：层 2/3/4/5 的有效 z 都是 0，单靠 `(z, tree_order)` 无法区分这些层的先后（例如定位
//! `z-index: auto` 与流内块同为 z=0，但流内块先画）；需要精确画序/命中序时必须以
//! [`compute_node_paint_sequence`] 的 `paint_pos`（或 [`compute_paint_order`] 序列）为准，
//! `paint_order_key` 只承担 ABI v2 输出列 `(z_index, 树序)` 的编码职责。

#![allow(dead_code)]

/// 根节点自身背景/边框层（先于 1..=6 全部参与层）。
pub const PAINT_LAYER_ROOT_BACKGROUND: u8 = 0;
/// 层 1：负 z-index 子堆叠上下文（含负 z 定位盒），按 `(z_index, tree_order)` 升序。
pub const PAINT_LAYER_NEGATIVE_Z: u8 = 1;
/// 层 2：流内、非行内级、非定位后代（Block 背景/边框），按 tree order。
pub const PAINT_LAYER_IN_FLOW_BLOCK: u8 = 2;
/// 层 3：非定位浮动，按 tree order。
pub const PAINT_LAYER_IN_FLOW_FLOAT: u8 = 3;
/// 层 4：流内行内级后代（Inline/文本），按 tree order。
pub const PAINT_LAYER_IN_FLOW_INLINE: u8 = 4;
/// 层 5：stack level 为 0 的子堆叠上下文与 `z-index: auto/0` 定位后代，按 tree order。
pub const PAINT_LAYER_ZERO_OR_AUTO_POSITIONED: u8 = 5;
/// 层 6：正 z-index 子堆叠上下文（含正 z 定位盒），按 `(z_index, tree_order)` 升序。
pub const PAINT_LAYER_POSITIVE_Z: u8 = 6;

/// 盒的分类：显式区分根 / 块级 / 浮动 / 行内（含文本）/ 定位盒。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PaintBoxKind {
    /// 文档根（仅允许 `parent_index == -1`）；自身是堆叠上下文根，背景/边框是层 0。
    StackingRoot,
    /// 非定位块级盒（`display: block | flex | grid | table | list-item | ...`）。
    Block,
    /// 非定位浮动盒（`float: left | right`；CSS 中 `float` 使盒块化）。
    Float,
    /// 非定位行内级盒（`display: inline | inline-block | inline-flex | ...` 与文本 run）。
    Inline,
    /// 定位盒（`position: relative | absolute | fixed | sticky`）。
    Positioned,
}

impl PaintBoxKind {
    /// 非定位、非根盒的分类助手：`is_float` 优先（CSS `float` 使盒块化），其次
    /// `is_inline_or_text`，否则块级。定位盒一律直接传 [`PaintBoxKind::Positioned`]。
    pub fn for_non_positioned(is_float: bool, is_inline_or_text: bool) -> Self {
        if is_float {
            PaintBoxKind::Float
        } else if is_inline_or_text {
            PaintBoxKind::Inline
        } else {
            PaintBoxKind::Block
        }
    }
}

/// 一个待排序节点的堆叠输入（见模块文档「输入模型」）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PaintOrderNodeInput {
    /// 父节点下标；`-1` 表示根（文档根或多根森林中的一个根）。
    pub parent_index: i32,
    /// 盒的分类；[`PaintBoxKind::StackingRoot`] 仅允许出现在根（`parent_index == -1`）。
    pub kind: PaintBoxKind,
    /// `None` = CSS `z-index: auto`；`Some(v)` = 整数 z-index。
    pub z_index: Option<i32>,
    /// 调用方计算的「本节点建立堆叠上下文」权威标志（触发条件见模块文档）。
    pub creates_stacking_context: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PaintOrderError {
    /// `parent_index` 既不是 `-1` 也不在 `0..nodes.len()` 内。
    InvalidParentIndex { index: usize, parent: i32 },
    /// [`PaintBoxKind::StackingRoot`] 只允许出现在 `parent_index == -1` 的根节点。
    StackingRootNotRoot { index: usize },
    /// `parent_index` 链上存在环（含自指 `parent_index == index`）；`index` 为环上节点。
    Cycle { index: usize },
    /// 防御性不变量错误：非根节点找不到绘制容器（根校验与无环校验通过后不可达）。
    MissingPaintContainer { index: usize },
    /// 防御性不变量错误：遍历输出节点数与输入不一致（无环校验通过后不可达）。
    IncompleteTraversal { visited: usize, expected: usize },
}

impl std::fmt::Display for PaintOrderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PaintOrderError::InvalidParentIndex { index, parent } => {
                write!(f, "paint order node {index} has invalid parent_index {parent}")
            }
            PaintOrderError::StackingRootNotRoot { index } => {
                write!(f, "paint order node {index} uses PaintBoxKind::StackingRoot but parent_index != -1")
            }
            PaintOrderError::Cycle { index } => {
                write!(f, "paint order parent chain contains a cycle through node {index}")
            }
            PaintOrderError::MissingPaintContainer { index } => {
                write!(f, "paint order node {index} has no ancestor paint container")
            }
            PaintOrderError::IncompleteTraversal { visited, expected } => {
                write!(f, "paint order traversal visited {visited} of {expected} nodes")
            }
        }
    }
}

impl std::error::Error for PaintOrderError {}

/// [`compute_node_paint_sequence`] 的每节点结果（按原节点下标索引）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PaintedNodeOrder {
    /// 全局绘制序号：0 = 最先绘制/最底层；`nodes.len() - 1` = 最后绘制/最顶层。
    pub paint_pos: u32,
    /// `pack_paint_order_key(effective_z_index, tree_order)`；blueprint §3.3.2 `paint_order_key` 列。
    pub paint_order_key: u64,
    /// 最近的祖先真实堆叠上下文根下标（hoist 过伪上下文与非堆叠祖先）；根节点为 `-1`。
    pub stacking_context_parent: i32,
    /// 0 起文档前序序号（兄弟按输入顺序）。
    pub tree_order: u32,
    /// 参与层：根为 0，其余 1..=6（见模块文档表格）。
    pub paint_layer: u8,
    /// 解析后的有效 z：层 1/6 为 `z_index`，其余层为 0。
    pub effective_z_index: i32,
}

/// 单一节点（按自身字段分类）在父堆叠上下文中的参与层：根为 0，其余 1..=6。
///
/// 规则（见模块文档）：
/// - `StackingRoot` → 0；
/// - `Positioned`：`Some(z<0)` → 1，`Some(z>0)` → 6，`Some(0)` / `None`(auto) → 5；
/// - `Block` / `Float` / `Inline`：
///   - `creates_stacking_context == false`：`z_index` 被忽略，按 kind 落 2 / 3 / 4；
///   - `creates_stacking_context == true`：按 stack level = `z_index.unwrap_or(0)` 落 1 / 5 / 6
///     （非定位堆叠上下文 level 0 落层 5；flex/grid item 的整数 z 落 1/6）。
pub fn css_paint_layer(node: &PaintOrderNodeInput) -> u8 {
    match node.kind {
        PaintBoxKind::StackingRoot => PAINT_LAYER_ROOT_BACKGROUND,
        PaintBoxKind::Positioned => stack_level_layer(node.z_index.unwrap_or(0)),
        PaintBoxKind::Block | PaintBoxKind::Float | PaintBoxKind::Inline => {
            if node.creates_stacking_context {
                stack_level_layer(node.z_index.unwrap_or(0))
            } else {
                match node.kind {
                    PaintBoxKind::Float => PAINT_LAYER_IN_FLOW_FLOAT,
                    PaintBoxKind::Inline => PAINT_LAYER_IN_FLOW_INLINE,
                    _ => PAINT_LAYER_IN_FLOW_BLOCK,
                }
            }
        }
    }
}

#[inline]
fn stack_level_layer(stack_level: i32) -> u8 {
    if stack_level < 0 {
        PAINT_LAYER_NEGATIVE_Z
    } else if stack_level > 0 {
        PAINT_LAYER_POSITIVE_Z
    } else {
        PAINT_LAYER_ZERO_OR_AUTO_POSITIONED
    }
}

/// 节点作为父堆叠上下文参与者时用于排序的有效 z：
/// 层 1/6 为 `z_index`（一定 `Some(v != 0)`），其余层为 0（非定位、`z-index: auto`、z=0）。
///
/// 注意：根节点自身有效 z 恒为 0（[`compute_node_paint_sequence`] 对根直接置 0）；本函数只按
/// 节点字段分类，不读取 `parent_index`。
pub fn resolved_effective_z_index(node: &PaintOrderNodeInput) -> i32 {
    match css_paint_layer(node) {
        PAINT_LAYER_NEGATIVE_Z | PAINT_LAYER_POSITIVE_Z => node.z_index.unwrap_or(0),
        _ => 0,
    }
}

/// 把 `(z_index, tree_order)` 双射、保序压进 `u64`：
/// `((z_index - i32::MIN) as u64) << 32 | tree_order as u64`。
/// 升序 `u64` 排序 == `(z_index, tree_order)` 字典序升序排序。
pub const fn pack_paint_order_key(z_index: i32, tree_order: u32) -> u64 {
    let biased_z = (z_index as i64 - i32::MIN as i64) as u64;
    (biased_z << 32) | tree_order as u64
}

/// blueprint §3.3.2 输出列 `paint_order_key` 的取值函数。
///
/// `z_index_resolved` 传解析后的有效 z（[`resolved_effective_z_index`]：层 1 负 z、层 6 正 z，
/// 非定位 / `z-index: auto` / `z-index: 0` 堆叠上下文一律 0），`tree_order` 传
/// [`PaintedNodeOrder::tree_order`]。等价于 [`pack_paint_order_key`]。
pub const fn paint_order_key_for_output(z_index_resolved: i32, tree_order: u32) -> u64 {
    pack_paint_order_key(z_index_resolved, tree_order)
}

/// 计算精确的 back-to-front 绘制序列（node-box paint events，长度 == `nodes.len()`，每节点恰一次）。
///
/// 真实堆叠上下文根的整棵子树连续且以根自身开头（原子块）；非堆叠上下文子树按 CSS 规则允许
/// 被提升后代打断（见模块文档「输出语义」）。校验失败返回 [`PaintOrderError`]，不 panic。
pub fn compute_paint_order(nodes: &[PaintOrderNodeInput]) -> Result<Vec<u32>, PaintOrderError> {
    Ok(compute_core(nodes)?.order)
}

/// 计算每节点的绘制序信息（按原节点下标索引），含全局 `paint_pos`、`paint_order_key`、
/// 最近祖先堆叠上下文根 `stacking_context_parent`、`tree_order`、`paint_layer`、
/// `effective_z_index`。
pub fn compute_node_paint_sequence(
    nodes: &[PaintOrderNodeInput],
) -> Result<Vec<PaintedNodeOrder>, PaintOrderError> {
    let core = compute_core(nodes)?;
    let n = nodes.len();
    let mut result = vec![
        PaintedNodeOrder {
            paint_pos: 0,
            paint_order_key: 0,
            stacking_context_parent: -1,
            tree_order: 0,
            paint_layer: 0,
            effective_z_index: 0,
        };
        n
    ];
    for (pos, &node) in core.order.iter().enumerate() {
        let ni = node as usize;
        result[ni] = PaintedNodeOrder {
            paint_pos: pos as u32,
            paint_order_key: pack_paint_order_key(core.effective_z_index[ni], core.tree_order[ni]),
            stacking_context_parent: core.stacking_context_parent[ni],
            tree_order: core.tree_order[ni],
            paint_layer: core.paint_layer[ni],
            effective_z_index: core.effective_z_index[ni],
        };
    }
    Ok(result)
}

/// 命中测试序：精确反转绘制序列（最后画的/最顶层的先测）。调用方仍按自身规则跳过
/// 零尺寸 / `visibility:hidden` / `pointer-events:none` 等不可命中盒。
pub fn compute_hit_test_order(paint_sequence: &[u32]) -> Vec<u32> {
    let mut out = paint_sequence.to_vec();
    out.reverse();
    out
}

#[derive(Clone, Copy)]
struct PaintEntry {
    container: u32,
    layer: u8,
    z_sort: i32,
    tree_order: u32,
    node: u32,
}

struct PaintOrderCore {
    order: Vec<u32>,
    tree_order: Vec<u32>,
    stacking_context_parent: Vec<i32>,
    paint_layer: Vec<u8>,
    effective_z_index: Vec<i32>,
}

fn compute_core(nodes: &[PaintOrderNodeInput]) -> Result<PaintOrderCore, PaintOrderError> {
    let n = nodes.len();
    if n == 0 {
        return Ok(PaintOrderCore {
            order: Vec::new(),
            tree_order: Vec::new(),
            stacking_context_parent: Vec::new(),
            paint_layer: Vec::new(),
            effective_z_index: Vec::new(),
        });
    }

    // 1) 校验 parent_index，按输入顺序建立子链（first_child / next_sibling / last_child）。
    let mut parent: Vec<i32> = Vec::with_capacity(n);
    let mut first_child: Vec<i32> = vec![-1; n];
    let mut next_sibling: Vec<i32> = vec![-1; n];
    let mut last_child: Vec<i32> = vec![-1; n];
    let mut roots: Vec<u32> = Vec::new();
    for (index, node) in nodes.iter().enumerate() {
        let p = node.parent_index;
        if p == -1 {
            roots.push(index as u32);
        } else {
            if node.kind == PaintBoxKind::StackingRoot {
                return Err(PaintOrderError::StackingRootNotRoot { index });
            }
            if p < 0 || p as usize >= n {
                return Err(PaintOrderError::InvalidParentIndex { index, parent: p });
            }
            let pi = p as usize;
            let idx = index as i32;
            if first_child[pi] == -1 {
                first_child[pi] = idx;
            } else {
                next_sibling[last_child[pi] as usize] = idx;
            }
            last_child[pi] = idx;
        }
        parent.push(p);
    }

    // 2) 迭代环检测（parent 链状态机：0 未访 / 1 当前链 / 2 完成）。
    let mut state: Vec<u8> = vec![0; n];
    let mut path: Vec<usize> = Vec::new();
    for start in 0..n {
        if state[start] != 0 {
            continue;
        }
        path.clear();
        let mut cur = start as i32;
        while cur != -1 {
            let u = cur as usize;
            match state[u] {
                0 => {
                    state[u] = 1;
                    path.push(u);
                    cur = parent[u];
                }
                1 => return Err(PaintOrderError::Cycle { index: u }),
                _ => break,
            }
        }
        for &u in &path {
            state[u] = 2;
        }
    }

    // 3) 迭代前序（文档树序）：根按输入顺序，兄弟按输入下标升序。
    let mut preorder: Vec<u32> = Vec::with_capacity(n);
    let mut tree_order: Vec<u32> = vec![0; n];
    let mut stack: Vec<u32> = Vec::new();
    let mut scratch: Vec<u32> = Vec::new();
    for &r in roots.iter().rev() {
        stack.push(r);
    }
    while let Some(u) = stack.pop() {
        let ui = u as usize;
        tree_order[ui] = preorder.len() as u32;
        preorder.push(u);
        let mut c = first_child[ui];
        if c != -1 {
            scratch.clear();
            while c != -1 {
                scratch.push(c as u32);
                c = next_sibling[c as usize];
            }
            for &child in scratch.iter().rev() {
                stack.push(child);
            }
        }
    }
    if preorder.len() != n {
        return Err(PaintOrderError::IncompleteTraversal { visited: preorder.len(), expected: n });
    }

    // 4) 节点分类：真实堆叠上下文 / 定位 auto 伪上下文（容器）/ 流内非定位节点。
    let mut is_stacking_context = vec![false; n];
    let mut is_pseudo_context = vec![false; n];
    let mut is_container = vec![false; n];
    let mut paint_layer: Vec<u8> = vec![0; n];
    let mut effective_z_index: Vec<i32> = vec![0; n];
    for (index, node) in nodes.iter().enumerate() {
        let is_root = parent[index] == -1;
        let sc = is_root
            || node.kind == PaintBoxKind::StackingRoot
            || node.creates_stacking_context;
        let pseudo = !sc && node.kind == PaintBoxKind::Positioned;
        is_stacking_context[index] = sc;
        is_pseudo_context[index] = pseudo;
        is_container[index] = sc || pseudo;
        paint_layer[index] = if is_root {
            PAINT_LAYER_ROOT_BACKGROUND
        } else {
            css_paint_layer(node)
        };
        effective_z_index[index] = if is_root {
            0
        } else {
            resolved_effective_z_index(node)
        };
    }

    // 5) 前序内传播：最近祖先真实堆叠上下文根 / 最近祖先绘制容器（真实 SC 或伪上下文）。
    let mut stacking_context_parent: Vec<i32> = vec![-1; n];
    let mut flow_owner: Vec<i32> = vec![-1; n];
    for &u in &preorder {
        let ui = u as usize;
        let p = parent[ui];
        if p == -1 {
            continue;
        }
        let pi = p as usize;
        stacking_context_parent[ui] = if is_stacking_context[pi] {
            p
        } else {
            stacking_context_parent[pi]
        };
        flow_owner[ui] = if is_container[pi] { p } else { flow_owner[pi] };
    }

    // 6) 每个非根节点归属到一个容器 + 一个层：
    //    - 真实 SC 根与定位伪上下文：参与最近祖先真实堆叠上下文（按 (layer, z?, tree)）；
    //    - 流内非定位节点：参与最近祖先容器（真实 SC 的 2/3/4 层，或伪上下文的内部 2/3/4 层）。
    let mut entries: Vec<PaintEntry> = Vec::with_capacity(n - roots.len());
    for &u in &preorder {
        let ui = u as usize;
        if parent[ui] == -1 {
            continue;
        }
        let layer = paint_layer[ui];
        let container = if is_stacking_context[ui] || is_pseudo_context[ui] {
            stacking_context_parent[ui]
        } else {
            flow_owner[ui]
        };
        if container < 0 {
            return Err(PaintOrderError::MissingPaintContainer { index: ui });
        }
        let z_sort = if layer == PAINT_LAYER_NEGATIVE_Z || layer == PAINT_LAYER_POSITIVE_Z {
            effective_z_index[ui]
        } else {
            0
        };
        entries.push(PaintEntry {
            container: container as u32,
            layer,
            z_sort,
            tree_order: tree_order[ui],
            node: u,
        });
    }

    // 层 1/6 按 (z, tree) 排；层 2/3/4/5 的 z_sort 恒 0 → 只按 tree 排。容器分组为主键。
    entries.sort_unstable_by_key(|e| (e.container, e.layer, e.z_sort, e.tree_order));

    // 7) 物化每容器的有序子项为 CSR 区间（flat[start[c]..start[c+1]]）。
    let mut start: Vec<u32> = vec![0; n + 1];
    for e in &entries {
        start[e.container as usize + 1] += 1;
    }
    for i in 0..n {
        start[i + 1] += start[i];
    }
    let mut cursor: Vec<u32> = start[..n].to_vec();
    let mut flat: Vec<u32> = vec![0; entries.len()];
    for e in &entries {
        let c = e.container as usize;
        let pos = cursor[c] as usize;
        flat[pos] = e.node;
        cursor[c] += 1;
    }
    drop(entries);
    drop(cursor);

    // 8) 迭代展开容器树：先输出节点自身盒，再顺序展开其子项（容器项整体连续 = 原子块）。
    let mut order: Vec<u32> = Vec::with_capacity(n);
    stack.clear();
    for &r in roots.iter().rev() {
        stack.push(r);
    }
    while let Some(u) = stack.pop() {
        order.push(u);
        let ui = u as usize;
        if is_container[ui] {
            let lo = start[ui] as usize;
            let hi = start[ui + 1] as usize;
            for &child in flat[lo..hi].iter().rev() {
                stack.push(child);
            }
        }
    }
    if order.len() != n {
        return Err(PaintOrderError::IncompleteTraversal { visited: order.len(), expected: n });
    }

    Ok(PaintOrderCore {
        order,
        tree_order,
        stacking_context_parent,
        paint_layer,
        effective_z_index,
    })
}


#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PaintOrderNodeInput {
        PaintOrderNodeInput {
            parent_index: -1,
            kind: PaintBoxKind::StackingRoot,
            z_index: None,
            creates_stacking_context: false,
        }
    }

    fn block(parent: i32) -> PaintOrderNodeInput {
        PaintOrderNodeInput {
            parent_index: parent,
            kind: PaintBoxKind::Block,
            z_index: None,
            creates_stacking_context: false,
        }
    }

    fn float_node(parent: i32) -> PaintOrderNodeInput {
        PaintOrderNodeInput {
            parent_index: parent,
            kind: PaintBoxKind::Float,
            z_index: None,
            creates_stacking_context: false,
        }
    }

    fn inline_node(parent: i32) -> PaintOrderNodeInput {
        PaintOrderNodeInput {
            parent_index: parent,
            kind: PaintBoxKind::Inline,
            z_index: None,
            creates_stacking_context: false,
        }
    }

    fn positioned(
        parent: i32,
        z_index: Option<i32>,
        creates_stacking_context: bool,
    ) -> PaintOrderNodeInput {
        PaintOrderNodeInput {
            parent_index: parent,
            kind: PaintBoxKind::Positioned,
            z_index,
            creates_stacking_context,
        }
    }

    fn sc_block(parent: i32, z_index: Option<i32>) -> PaintOrderNodeInput {
        PaintOrderNodeInput {
            parent_index: parent,
            kind: PaintBoxKind::Block,
            z_index,
            creates_stacking_context: true,
        }
    }

    fn block_with_z(parent: i32, z_index: Option<i32>) -> PaintOrderNodeInput {
        PaintOrderNodeInput {
            parent_index: parent,
            kind: PaintBoxKind::Block,
            z_index,
            creates_stacking_context: false,
        }
    }

    fn order(nodes: &[PaintOrderNodeInput]) -> Vec<u32> {
        compute_paint_order(nodes).expect("paint order must succeed")
    }

    fn pos_of(paint: &[u32], node: u32) -> usize {
        paint
            .iter()
            .position(|&n| n == node)
            .expect("node must be painted exactly once")
    }

    fn descendants_mask(nodes: &[PaintOrderNodeInput], root_idx: usize) -> Vec<bool> {
        let mut in_subtree = vec![false; nodes.len()];
        in_subtree[root_idx] = true;
        let mut changed = true;
        while changed {
            changed = false;
            for (i, node) in nodes.iter().enumerate() {
                if !in_subtree[i]
                    && node.parent_index >= 0
                    && in_subtree[node.parent_index as usize]
                {
                    in_subtree[i] = true;
                    changed = true;
                }
            }
        }
        in_subtree
    }

    fn assert_subtree_contiguous(
        nodes: &[PaintOrderNodeInput],
        paint: &[u32],
        sc_root: usize,
        expect_contiguous: bool,
    ) {
        let mask = descendants_mask(nodes, sc_root);
        let positions: Vec<usize> = paint
            .iter()
            .enumerate()
            .filter(|(_, &n)| mask[n as usize])
            .map(|(p, _)| p)
            .collect();
        let size = mask.iter().filter(|&&b| b).count();
        let contiguous = positions.len() == size
            && !positions.is_empty()
            && positions[positions.len() - 1] - positions[0] + 1 == positions.len();
        assert_eq!(
            contiguous, expect_contiguous,
            "subtree of node {sc_root}: positions {positions:?}"
        );
        if expect_contiguous {
            assert_eq!(
                paint[positions[0]], sc_root as u32,
                "contiguous subtree of {sc_root} must start at its own box"
            );
        }
    }

    struct Lcg(u64);

    impl Lcg {
        fn next_u64(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            self.0
        }

        fn next_u32(&mut self) -> u32 {
            (self.next_u64() >> 32) as u32
        }

        fn next_usize(&mut self, bound: usize) -> usize {
            (self.next_u64() % bound as u64) as usize
        }
    }

    #[test]
    fn m1466_empty_and_single_root() {
        assert_eq!(compute_paint_order(&[]).unwrap(), Vec::<u32>::new());
        assert_eq!(
            compute_node_paint_sequence(&[]).unwrap(),
            Vec::<PaintedNodeOrder>::new()
        );
        assert_eq!(compute_hit_test_order(&[]), Vec::<u32>::new());

        let nodes = [root()];
        assert_eq!(order(&nodes), vec![0]);
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq.len(), 1);
        assert_eq!(seq[0].paint_pos, 0);
        assert_eq!(seq[0].paint_order_key, pack_paint_order_key(0, 0));
        assert_eq!(seq[0].stacking_context_parent, -1);
        assert_eq!(seq[0].tree_order, 0);
        assert_eq!(seq[0].paint_layer, PAINT_LAYER_ROOT_BACKGROUND);
        assert_eq!(seq[0].effective_z_index, 0);
        assert_eq!(compute_hit_test_order(&[0]), vec![0]);
    }

    #[test]
    fn m1466_css_paint_layer_kinds_and_stack_levels() {
        let with = |kind, z_index, creates_stacking_context| PaintOrderNodeInput {
            parent_index: 0,
            kind,
            z_index,
            creates_stacking_context,
        };

        // StackingRoot 始终层 0，z 不参与分层。
        assert_eq!(css_paint_layer(&root()), PAINT_LAYER_ROOT_BACKGROUND);
        assert_eq!(
            css_paint_layer(&PaintOrderNodeInput {
                parent_index: -1,
                kind: PaintBoxKind::StackingRoot,
                z_index: Some(5),
                creates_stacking_context: false,
            }),
            PAINT_LAYER_ROOT_BACKGROUND
        );

        // 非定位非堆叠上下文：z_index 被忽略，按 kind 落 2/3/4。
        for z in [None, Some(0), Some(-5), Some(9), Some(i32::MIN), Some(i32::MAX)] {
            assert_eq!(css_paint_layer(&with(PaintBoxKind::Block, z, false)), 2);
            assert_eq!(css_paint_layer(&with(PaintBoxKind::Float, z, false)), 3);
            assert_eq!(css_paint_layer(&with(PaintBoxKind::Inline, z, false)), 4);
            assert_eq!(
                resolved_effective_z_index(&with(PaintBoxKind::Block, z, false)),
                0
            );
            assert_eq!(
                resolved_effective_z_index(&with(PaintBoxKind::Float, z, false)),
                0
            );
            assert_eq!(
                resolved_effective_z_index(&with(PaintBoxKind::Inline, z, false)),
                0
            );
        }

        // Positioned：z<0 → 1，z>0 → 6，Some(0)/None → 5（与 flag 无关）。
        for flag in [false, true] {
            assert_eq!(css_paint_layer(&with(PaintBoxKind::Positioned, None, flag)), 5);
            assert_eq!(css_paint_layer(&with(PaintBoxKind::Positioned, Some(0), flag)), 5);
            assert_eq!(css_paint_layer(&with(PaintBoxKind::Positioned, Some(-1), flag)), 1);
            assert_eq!(
                css_paint_layer(&with(PaintBoxKind::Positioned, Some(i32::MIN), flag)),
                1
            );
            assert_eq!(css_paint_layer(&with(PaintBoxKind::Positioned, Some(1), flag)), 6);
            assert_eq!(
                css_paint_layer(&with(PaintBoxKind::Positioned, Some(i32::MAX), flag)),
                6
            );
            assert_eq!(
                resolved_effective_z_index(&with(PaintBoxKind::Positioned, None, flag)),
                0
            );
            assert_eq!(
                resolved_effective_z_index(&with(PaintBoxKind::Positioned, Some(0), flag)),
                0
            );
            assert_eq!(
                resolved_effective_z_index(&with(PaintBoxKind::Positioned, Some(-7), flag)),
                -7
            );
            assert_eq!(
                resolved_effective_z_index(&with(PaintBoxKind::Positioned, Some(4), flag)),
                4
            );
        }

        // 非定位但 creates_stacking_context=true：stack level 0 → 层 5；整数 z（flex/grid item）→ 1/6。
        for kind in [PaintBoxKind::Block, PaintBoxKind::Float, PaintBoxKind::Inline] {
            assert_eq!(css_paint_layer(&with(kind, None, true)), 5);
            assert_eq!(css_paint_layer(&with(kind, Some(0), true)), 5);
            assert_eq!(css_paint_layer(&with(kind, Some(-3), true)), 1);
            assert_eq!(css_paint_layer(&with(kind, Some(7), true)), 6);
            assert_eq!(resolved_effective_z_index(&with(kind, None, true)), 0);
            assert_eq!(resolved_effective_z_index(&with(kind, Some(-3), true)), -3);
            assert_eq!(resolved_effective_z_index(&with(kind, Some(7), true)), 7);
        }
    }

    #[test]
    fn m1466_non_positioned_stacking_context_paints_in_layer_five() {
        // [root, positioned z=0 SC, opacity<1 block SC, block, inline]
        let nodes = [
            root(),
            positioned(0, Some(0), true),
            sc_block(0, None),
            block(0),
            inline_node(0),
        ];
        assert_eq!(order(&nodes), vec![0, 3, 4, 1, 2]);

        // 反向树序：opacity 块在前，仍与 positioned z=0 同层按 tree order 排在块/行内之后。
        let nodes = [
            root(),
            sc_block(0, None),
            positioned(0, Some(0), true),
            block(0),
        ];
        assert_eq!(order(&nodes), vec![0, 3, 1, 2]);
    }

    #[test]
    fn m1466_positioned_auto_paints_after_non_positioned_block_even_earlier_in_tree_order() {
        let nodes = [root(), positioned(0, None, false), block(0)];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 2, 1]);
        assert!(pos_of(&paint, 2) < pos_of(&paint, 1));
    }

    #[test]
    fn m1466_negative_z_child_behind_non_stacking_parent_background() {
        // root(SC) → A(block, 非 SC) → [Aneg(positioned z=-1 SC), Ablock]；另有 B(block)。
        let nodes = [
            root(),
            block(0),
            positioned(1, Some(-1), true),
            block(1),
            block(0),
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 2, 1, 3, 4]);
        // Aneg 在 A 自己的背景之前绘制 → 被 A 的背景盖住。
        assert!(pos_of(&paint, 2) < pos_of(&paint, 1));
        assert!(pos_of(&paint, 1) < pos_of(&paint, 3));

        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[2].paint_layer, PAINT_LAYER_NEGATIVE_Z);
        assert_eq!(seq[2].effective_z_index, -1);
        assert_eq!(seq[2].stacking_context_parent, 0);
        assert_eq!(seq[1].paint_layer, PAINT_LAYER_IN_FLOW_BLOCK);
    }

    #[test]
    fn m1466_negative_z_child_above_stacking_context_parent_own_background() {
        // root → P(positioned z=0 SC) → [Pneg(z=-1 SC), Pblock]；另有 A(block) 在 P 之后。
        let nodes = [
            root(),
            positioned(0, Some(0), true),
            positioned(1, Some(-1), true),
            block(1),
            block(0),
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 4, 1, 2, 3]);
        assert!(pos_of(&paint, 1) < pos_of(&paint, 2)); // P 自身背景先于 Pneg
        assert!(pos_of(&paint, 2) < pos_of(&paint, 3)); // Pneg 早于 P 内流内块
        assert!(pos_of(&paint, 4) < pos_of(&paint, 1)); // A 在 P 整个原子块之前

        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[2].stacking_context_parent, 1);
        assert_eq!(seq[3].stacking_context_parent, 1);

        // 对照：同一形状但父节点是非定位非 SC 块 → Pneg 提升到 root 层 1，画在父背景之前。
        let contrast = [
            root(),
            block(0),
            positioned(1, Some(-1), true),
            block(1),
            block(0),
        ];
        assert_eq!(order(&contrast), vec![0, 2, 1, 3, 4]);
    }

    #[test]
    fn m1466_sibling_z_index_ordering_minus_one_zero_auto_one() {
        let nodes = [
            root(),
            positioned(0, Some(1), true),  // 1: z=1
            positioned(0, None, false),    // 2: z=auto（伪上下文）
            positioned(0, Some(0), true),  // 3: z=0 SC
            positioned(0, Some(-1), true), // 4: z=-1 SC
            positioned(0, Some(0), true),  // 5: z=0 SC
            positioned(0, Some(1), true),  // 6: z=1 SC
            positioned(0, Some(-2), true), // 7: z=-2 SC
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 7, 4, 2, 3, 5, 1, 6]);
    }

    #[test]
    fn m1466_floats_paint_between_blocks_and_inline_text() {
        let nodes = [
            root(),
            inline_node(0),
            block(0),
            float_node(0),
            inline_node(0),
            block(0),
            float_node(0),
        ];
        assert_eq!(order(&nodes), vec![0, 2, 5, 3, 6, 1, 4]);
    }

    #[test]
    fn m1466_nested_stacking_context_huge_z_cannot_overtake_parent_sibling() {
        let nodes = [
            root(),
            positioned(0, Some(1), true),    // 1: S1 SC z=1
            positioned(1, Some(9999), true), // 2: S1child SC z=9999
            positioned(0, Some(2), true),    // 3: S2 SC z=2
            block(2),                        // 4: S1child 的流内子块
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 1, 2, 4, 3]);
        assert!(pos_of(&paint, 2) < pos_of(&paint, 3));
        assert!(pos_of(&paint, 4) < pos_of(&paint, 3));
        // S1 子树（1,2,4）连续占据位置 [1,3]。
        let mut s1_positions = vec![
            pos_of(&paint, 1),
            pos_of(&paint, 2),
            pos_of(&paint, 4),
        ];
        s1_positions.sort_unstable();
        assert_eq!(s1_positions, vec![1, 2, 3]);
    }

    #[test]
    fn m1466_non_stacking_parent_child_with_huge_z_overtakes_grandparent_sibling() {
        let nodes = [
            root(),
            block(0),                        // 1: A 非 SC
            positioned(1, Some(9999), true), // 2: Achild SC z=9999
            positioned(0, Some(2), true),    // 3: S2 SC z=2
            block(2),                        // 4
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 1, 3, 2, 4]);
        assert!(pos_of(&paint, 2) > pos_of(&paint, 3));
    }

    #[test]
    fn m1466_negative_and_positive_layers_sort_by_z_then_tree_order() {
        let nodes = [
            root(),
            positioned(0, Some(5), true),
            positioned(0, Some(-1), true),
            positioned(0, Some(5), true),
            positioned(0, Some(-3), true),
            positioned(0, Some(2), true),
            positioned(0, Some(-1), true),
        ];
        assert_eq!(order(&nodes), vec![0, 4, 2, 6, 5, 1, 3]);
    }

    #[test]
    fn m1466_positioned_auto_pseudo_context_children_follow_parent_box() {
        let nodes = [
            root(),
            block(0),                   // 1: A
            positioned(0, None, false), // 2: P（z-auto 伪上下文）
            block(2),                   // 3: Pblock
            float_node(2),              // 4: Pfloat
            inline_node(2),             // 5: Pinline
            block(0),                   // 6: B
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 1, 6, 2, 3, 4, 5]);
        assert!(pos_of(&paint, 6) < pos_of(&paint, 2));
        assert_eq!(pos_of(&paint, 2) + 1, pos_of(&paint, 3));
        assert_eq!(pos_of(&paint, 3) + 1, pos_of(&paint, 4));
        assert_eq!(pos_of(&paint, 4) + 1, pos_of(&paint, 5));
    }

    #[test]
    fn m1466_positioned_auto_pseudo_context_hoists_positioned_and_sc_descendants() {
        let nodes = [
            root(),                        // 0
            positioned(0, None, false),    // 1: P（z-auto 伪上下文）
            positioned(1, Some(-1), true), // 2: Pneg SC z=-1
            block(1),                      // 3: Pblock
            positioned(1, Some(5), true),  // 4: Pz5 SC z=5
            sc_block(1, None),             // 5: Psc（opacity<1 非定位 SC）
            block(3),                      // 6: Pchild（Pblock 的子块）
            block(0),                      // 7: A
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 2, 7, 1, 3, 6, 5, 4]);
        assert!(pos_of(&paint, 2) < pos_of(&paint, 1)); // Pneg 提升到 root 层 1，早于 P 自身
        assert_eq!(pos_of(&paint, 1) + 1, pos_of(&paint, 3)); // P 后紧跟伪上下文内部块
        assert_eq!(pos_of(&paint, 3) + 1, pos_of(&paint, 6));
        assert!(pos_of(&paint, 6) < pos_of(&paint, 5)); // Psc 提升到 root 层 5，按 tree order 在 P 之后
        assert!(pos_of(&paint, 5) < pos_of(&paint, 4)); // Pz5 在层 6

        let seq = compute_node_paint_sequence(&nodes).unwrap();
        for node in [1usize, 2, 3, 4, 5, 6] {
            assert_eq!(seq[node].stacking_context_parent, 0, "node {node}");
        }
        assert_eq!(seq[2].paint_layer, PAINT_LAYER_NEGATIVE_Z);
        assert_eq!(seq[5].paint_layer, PAINT_LAYER_ZERO_OR_AUTO_POSITIONED);
        assert_eq!(seq[4].paint_layer, PAINT_LAYER_POSITIVE_Z);
    }

    #[test]
    fn m1466_tree_order_is_preorder_not_raw_input_index() {
        // 输入顺序非前序：root 子节点按输入顺序为 B(1), A1(2), A2(4)；A1 有子 A1a(3)；B 有子 B1(5)。
        let nodes = [
            root(),   // 0
            block(0), // 1: B
            block(0), // 2: A1
            block(2), // 3: A1a
            block(0), // 4: A2
            block(1), // 5: B1
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 1, 5, 2, 3, 4]);
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[0].tree_order, 0);
        assert_eq!(seq[1].tree_order, 1);
        assert_eq!(seq[5].tree_order, 2);
        assert_eq!(seq[2].tree_order, 3);
        assert_eq!(seq[3].tree_order, 4);
        assert_eq!(seq[4].tree_order, 5);
        assert_eq!(seq[5].paint_order_key, pack_paint_order_key(0, 2));
        assert_eq!(seq[5].paint_pos, 2);
    }

    #[test]
    fn m1466_parent_index_may_exceed_child_index() {
        let nodes = [
            root(),                        // 0
            block(2),                      // 1: 节点 2 的子块
            block(0),                      // 2
            positioned(1, Some(-1), true), // 3: 节点 1 的负 z 子节点
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 3, 2, 1]);
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[0].tree_order, 0);
        assert_eq!(seq[2].tree_order, 1);
        assert_eq!(seq[1].tree_order, 2);
        assert_eq!(seq[3].tree_order, 3);
        assert_eq!(seq[1].stacking_context_parent, 0);
        assert_eq!(seq[2].stacking_context_parent, 0);
        assert_eq!(seq[3].stacking_context_parent, 0);
        assert_eq!(seq[3].paint_layer, PAINT_LAYER_NEGATIVE_Z);
    }

    #[test]
    fn m1466_multiple_roots_form_forest_painted_in_input_order() {
        let nodes = [
            root(),                        // 0: root A
            block(0),                      // 1
            root(),                        // 2: root B
            block(2),                      // 3
            positioned(2, Some(-1), true), // 4: root B 的负 z 子节点
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 1, 2, 4, 3]);
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[0].stacking_context_parent, -1);
        assert_eq!(seq[2].stacking_context_parent, -1);
        assert_eq!(seq[4].stacking_context_parent, 2);
        assert_eq!(seq[2].paint_layer, PAINT_LAYER_ROOT_BACKGROUND);
        assert_eq!(seq[2].tree_order, 2);
    }

    #[test]
    fn m1466_root_is_always_a_stacking_context_and_ignores_its_kind_and_z() {
        let nodes = [
            PaintOrderNodeInput {
                parent_index: -1,
                kind: PaintBoxKind::Block,
                z_index: Some(5),
                creates_stacking_context: false,
            },
            positioned(0, Some(-1), true),
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 1]); // 负 z 子节点在 root 背景之上，不逃到 root 之前
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[0].paint_layer, PAINT_LAYER_ROOT_BACKGROUND);
        assert_eq!(seq[0].effective_z_index, 0);
        assert_eq!(seq[0].paint_order_key, pack_paint_order_key(0, 0));
        assert_eq!(seq[1].paint_layer, PAINT_LAYER_NEGATIVE_Z);
        assert_eq!(seq[1].stacking_context_parent, 0);
    }

    #[test]
    fn m1466_pack_paint_order_key_min_max_and_bijection() {
        assert_eq!(pack_paint_order_key(i32::MIN, 0), 0);
        assert_eq!(pack_paint_order_key(i32::MIN, u32::MAX), u32::MAX as u64);
        assert_eq!(pack_paint_order_key(i32::MIN + 1, 0), 1u64 << 32);
        assert_eq!(pack_paint_order_key(-1, 0), (i32::MAX as u64) << 32);
        assert_eq!(pack_paint_order_key(0, 0), (1u64 << 31) << 32);
        assert_eq!(pack_paint_order_key(i32::MAX, 0), u64::MAX & !(u32::MAX as u64));
        assert_eq!(pack_paint_order_key(i32::MAX, u32::MAX), u64::MAX);

        let zs = [
            i32::MIN,
            i32::MIN + 1,
            -1000,
            -1,
            0,
            1,
            1000,
            i32::MAX - 1,
            i32::MAX,
        ];
        let ts = [0u32, 1, 2, 7, u32::MAX - 1, u32::MAX];
        let mut pairs: Vec<(i32, u32)> = Vec::new();
        for &z in &zs {
            for &t in &ts {
                pairs.push((z, t));
            }
        }
        let mut by_key = pairs.clone();
        by_key.sort_unstable_by_key(|&(z, t)| pack_paint_order_key(z, t));
        let mut by_tuple = pairs;
        by_tuple.sort_unstable();
        assert_eq!(by_key, by_tuple);
        let keys: std::collections::BTreeSet<u64> = by_key
            .iter()
            .map(|&(z, t)| pack_paint_order_key(z, t))
            .collect();
        assert_eq!(keys.len(), by_key.len());
    }

    #[test]
    fn m1466_pack_paint_order_key_order_equivalence_randomized() {
        let mut rng = Lcg(0x9E37_79B9_7F4A_7C15);
        let mut pairs: Vec<(i32, u32)> = Vec::with_capacity(2048);
        for i in 0..2048 {
            let z = match i % 17 {
                0 => i32::MIN,
                1 => i32::MAX,
                2 => (rng.next_u32() as i32) % 4,
                _ => rng.next_u32() as i32,
            };
            let t = match i % 13 {
                0 => u32::MAX,
                1 => 0,
                _ => rng.next_u32(),
            };
            pairs.push((z, t));
        }
        let mut sorted_by_tuple = pairs.clone();
        sorted_by_tuple.sort_unstable_by_key(|&(z, t)| (z, t));
        let mut sorted_by_key = pairs.clone();
        sorted_by_key.sort_unstable_by_key(|&(z, t)| pack_paint_order_key(z, t));
        assert_eq!(sorted_by_key, sorted_by_tuple);

        for a in pairs.iter().step_by(53) {
            for b in pairs.iter().step_by(67) {
                assert_eq!(
                    pack_paint_order_key(a.0, a.1) == pack_paint_order_key(b.0, b.1),
                    a == b
                );
                assert_eq!(
                    pack_paint_order_key(a.0, a.1) < pack_paint_order_key(b.0, b.1),
                    a < b
                );
            }
        }
    }

    #[test]
    fn m1466_paint_order_key_for_output_uses_resolved_effective_z() {
        let nodes = [
            root(),
            block_with_z(0, Some(5)),      // 1: 静态块忽略 z → 0
            positioned(0, None, false),    // 2: z-auto → 0
            positioned(0, Some(-3), true), // 3: → -3
            positioned(0, Some(0), true),  // 4: → 0
            positioned(0, Some(4), true),  // 5: → 4
            sc_block(0, None),             // 6: 非定位 SC → 0
            sc_block(0, Some(2)),          // 7: flex item 整数 z → 2
        ];
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        let expect_z = [0, 0, 0, -3, 0, 4, 0, 2];
        for (i, &ez) in expect_z.iter().enumerate() {
            assert_eq!(seq[i].effective_z_index, ez, "node {i}");
            assert_eq!(
                seq[i].paint_order_key,
                paint_order_key_for_output(ez, seq[i].tree_order),
                "node {i}"
            );
            assert_eq!(
                seq[i].paint_order_key,
                pack_paint_order_key(ez, seq[i].tree_order),
                "node {i}"
            );
        }
        assert_eq!(paint_order_key_for_output(-1, 7), pack_paint_order_key(-1, 7));
        assert_eq!(paint_order_key_for_output(i32::MIN, 0), 0);
        assert_eq!(paint_order_key_for_output(i32::MAX, u32::MAX), u64::MAX);
    }

    #[test]
    fn m1466_node_paint_sequence_fields_and_stacking_context_parent() {
        let nodes = [
            root(),                        // 0
            block(0),                      // 1: A
            positioned(1, Some(0), true),  // 2: S1（A 内 SC，提升到 root 层 5）
            block(2),                      // 3: S1child
            positioned(3, Some(1), true),  // 4: S1grand
            positioned(1, None, false),    // 5: P（A 内 z-auto 伪上下文）
            block(5),                      // 6: Pblock
            positioned(1, Some(-1), true), // 7: Aneg
            block(0),                      // 8: B
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 7, 1, 8, 2, 3, 4, 5, 6]);
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq.len(), nodes.len());
        let expect_sc_parent = [-1, 0, 0, 2, 2, 0, 0, 0, 0];
        let expect_layer = [0, 2, 5, 2, 6, 5, 2, 1, 2];
        let expect_ez = [0, 0, 0, 0, 1, 0, 0, -1, 0];
        for i in 0..nodes.len() {
            assert_eq!(seq[i].stacking_context_parent, expect_sc_parent[i], "sc_parent {i}");
            assert_eq!(seq[i].paint_layer, expect_layer[i], "layer {i}");
            assert_eq!(seq[i].effective_z_index, expect_ez[i], "ez {i}");
            assert_eq!(seq[i].tree_order, i as u32, "tree {i}");
            assert_eq!(
                seq[i].paint_order_key,
                pack_paint_order_key(expect_ez[i], i as u32),
                "key {i}"
            );
            assert_eq!(paint[seq[i].paint_pos as usize], i as u32, "pos {i}");
        }
        let mut by_pos: Vec<(u32, u32)> = seq
            .iter()
            .enumerate()
            .map(|(i, s)| (s.paint_pos, i as u32))
            .collect();
        by_pos.sort_unstable();
        assert_eq!(
            by_pos.into_iter().map(|(_, n)| n).collect::<Vec<_>>(),
            paint
        );
    }

    #[test]
    fn m1466_stacking_context_subtree_is_contiguous_while_non_sc_subtree_can_split() {
        let nodes = [
            root(),                        // 0
            block(0),                      // 1: B
            block(0),                      // 2: A（非 SC）
            positioned(2, Some(-1), true), // 3: Aneg
            block(2),                      // 4: Ablock
            positioned(0, Some(0), true),  // 5: S SC z=0
            block(5),                      // 6: Schild
            positioned(5, Some(5), true),  // 7: Sz5 SC z=5
            block(7),                      // 8: Sz5block
            positioned(0, None, false),    // 9: P 伪上下文
            block(9),                      // 10: Pblock
            positioned(9, Some(-1), true), // 11: Pneg
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 3, 11, 1, 2, 4, 5, 6, 7, 8, 9, 10]);

        // 每个真实堆叠上下文根的子树连续且以自身开头。
        for sc_root in [0usize, 3, 5, 7, 11] {
            assert_subtree_contiguous(&nodes, &paint, sc_root, true);
        }
        // 非 SC 的 A 子树被提升的 Aneg 打断（不连续）。
        assert_subtree_contiguous(&nodes, &paint, 2, false);
        // 伪上下文 P 的子树被提升的 Pneg 打断，但其流内子块紧随 P。
        assert_subtree_contiguous(&nodes, &paint, 9, false);
        assert_eq!(pos_of(&paint, 10), pos_of(&paint, 9) + 1);
    }

    #[test]
    fn m1466_random_forests_keep_permutation_and_atomic_sc_contiguity() {
        let mut rng = Lcg(0xC0FF_EE00_1234_5678);
        for _round in 0..24 {
            let n = 1 + rng.next_usize(70);
            let mut nodes: Vec<PaintOrderNodeInput> = Vec::with_capacity(n);
            nodes.push(root());
            for _ in 1..n {
                let parent = rng.next_usize(nodes.len()) as i32;
                let kind = match rng.next_usize(10) {
                    0..=3 => PaintBoxKind::Block,
                    4..=5 => PaintBoxKind::Float,
                    6..=7 => PaintBoxKind::Inline,
                    _ => PaintBoxKind::Positioned,
                };
                let z_index = match rng.next_usize(10) {
                    0..=3 => None,
                    4..=5 => Some(0),
                    6..=7 => Some(-(1 + rng.next_usize(5) as i32)),
                    _ => Some(1 + rng.next_usize(5) as i32),
                };
                let creates_sc = match kind {
                    PaintBoxKind::Positioned => z_index.is_some() || rng.next_usize(3) == 0,
                    _ => rng.next_usize(4) == 0,
                };
                nodes.push(PaintOrderNodeInput {
                    parent_index: parent,
                    kind,
                    z_index,
                    creates_stacking_context: creates_sc,
                });
            }
            if rng.next_usize(4) == 0 {
                nodes.push(root());
                let second_root = nodes.len() as i32 - 1;
                for _ in 0..rng.next_usize(4) {
                    nodes.push(block(second_root));
                }
            }

            let paint = compute_paint_order(&nodes).expect("random forest must be valid");
            let seq = compute_node_paint_sequence(&nodes).expect("random forest must be valid");
            assert_eq!(paint.len(), nodes.len());
            let mut seen = vec![false; nodes.len()];
            for (pos, &node) in paint.iter().enumerate() {
                let ni = node as usize;
                assert!(!seen[ni], "duplicate node {ni}");
                seen[ni] = true;
                assert_eq!(seq[ni].paint_pos, pos as u32);
                assert_eq!(
                    seq[ni].paint_order_key,
                    pack_paint_order_key(seq[ni].effective_z_index, seq[ni].tree_order)
                );
            }
            assert!(seen.iter().all(|&s| s));
            let mut tree_orders: Vec<u32> = seq.iter().map(|s| s.tree_order).collect();
            tree_orders.sort_unstable();
            assert_eq!(tree_orders, (0..nodes.len() as u32).collect::<Vec<_>>());
            let hit = compute_hit_test_order(&paint);
            assert_eq!(hit, paint.iter().rev().copied().collect::<Vec<_>>());

            for i in 0..nodes.len() {
                let is_sc_root = nodes[i].parent_index == -1 || nodes[i].creates_stacking_context;
                if is_sc_root {
                    assert_subtree_contiguous(&nodes, &paint, i, true);
                }
            }
        }
    }

    #[test]
    fn m1466_hit_test_order_is_exact_reverse_of_paint_order() {
        let nodes = [
            root(),
            block(0),
            positioned(1, Some(-1), true),
            float_node(0),
            inline_node(0),
            positioned(0, Some(2), true),
            positioned(0, Some(-5), true),
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 6, 2, 1, 3, 4, 5]);
        let hit = compute_hit_test_order(&paint);
        assert_eq!(hit.len(), paint.len());
        assert_eq!(hit, paint.iter().rev().copied().collect::<Vec<_>>());
        assert_eq!(hit.first().copied(), paint.last().copied());
        assert_eq!(hit[0], 5);
        assert_eq!(compute_hit_test_order(&[]), Vec::<u32>::new());
    }

    #[test]
    fn m1466_invalid_parent_index_returns_typed_error() {
        let too_high = [root(), block(2)];
        assert_eq!(
            compute_paint_order(&too_high),
            Err(PaintOrderError::InvalidParentIndex { index: 1, parent: 2 })
        );
        assert_eq!(
            compute_node_paint_sequence(&too_high),
            Err(PaintOrderError::InvalidParentIndex { index: 1, parent: 2 })
        );

        let negative = [root(), block(-2)];
        assert_eq!(
            compute_paint_order(&negative),
            Err(PaintOrderError::InvalidParentIndex { index: 1, parent: -2 })
        );

        let huge = [root(), block(i32::MAX)];
        assert_eq!(
            compute_paint_order(&huge),
            Err(PaintOrderError::InvalidParentIndex { index: 1, parent: i32::MAX })
        );

        let stacking_root_non_root = [
            root(),
            PaintOrderNodeInput {
                parent_index: 0,
                kind: PaintBoxKind::StackingRoot,
                z_index: None,
                creates_stacking_context: false,
            },
        ];
        assert_eq!(
            compute_paint_order(&stacking_root_non_root),
            Err(PaintOrderError::StackingRootNotRoot { index: 1 })
        );
        assert_eq!(
            compute_paint_order(&stacking_root_non_root)
                .unwrap_err()
                .to_string(),
            "paint order node 1 uses PaintBoxKind::StackingRoot but parent_index != -1"
        );
    }

    #[test]
    fn m1466_cycles_return_typed_error_instead_of_looping() {
        let self_parent = [root(), block(1)];
        assert_eq!(
            compute_paint_order(&self_parent),
            Err(PaintOrderError::Cycle { index: 1 })
        );

        let two_cycle = [root(), block(2), block(1)];
        assert_eq!(
            compute_paint_order(&two_cycle),
            Err(PaintOrderError::Cycle { index: 1 })
        );
        assert_eq!(
            compute_node_paint_sequence(&two_cycle),
            Err(PaintOrderError::Cycle { index: 1 })
        );

        let mixed = [root(), block(0), block(3), block(2)];
        assert_eq!(
            compute_paint_order(&mixed),
            Err(PaintOrderError::Cycle { index: 2 })
        );
        assert!(compute_paint_order(&mixed).unwrap_err().to_string().contains("cycle"));
    }

    #[test]
    fn m1466_deep_100k_block_chain_is_iterative() {
        const N: usize = 100_000;
        let mut nodes: Vec<PaintOrderNodeInput> = Vec::with_capacity(N);
        nodes.push(root());
        for i in 1..N {
            nodes.push(block(i as i32 - 1));
        }
        let paint = compute_paint_order(&nodes).expect("deep chain must succeed");
        assert_eq!(paint.len(), N);
        for (i, &node) in paint.iter().enumerate() {
            assert_eq!(node, i as u32);
        }
        let seq = compute_node_paint_sequence(&nodes).expect("deep chain sequence must succeed");
        assert_eq!(seq[N - 1].paint_pos, (N - 1) as u32);
        assert_eq!(seq[N - 1].tree_order, (N - 1) as u32);
        assert_eq!(
            seq[N - 1].paint_order_key,
            pack_paint_order_key(0, (N - 1) as u32)
        );
        assert_eq!(seq[N - 1].stacking_context_parent, 0);
        assert_eq!(seq[N - 1].paint_layer, PAINT_LAYER_IN_FLOW_BLOCK);
    }

    #[test]
    fn m1466_deep_100k_nested_stacking_context_chain_is_iterative() {
        const N: usize = 100_000;
        let mut nodes: Vec<PaintOrderNodeInput> = Vec::with_capacity(N);
        nodes.push(root());
        for i in 1..N {
            nodes.push(positioned(i as i32 - 1, Some(0), true));
        }
        let paint = compute_paint_order(&nodes).expect("deep SC chain must succeed");
        assert_eq!(paint.len(), N);
        for (i, &node) in paint.iter().enumerate() {
            assert_eq!(node, i as u32);
        }
        let seq = compute_node_paint_sequence(&nodes).expect("deep SC sequence must succeed");
        assert_eq!(seq[N - 1].stacking_context_parent, (N - 2) as i32);
        assert_eq!(seq[N - 1].paint_layer, PAINT_LAYER_ZERO_OR_AUTO_POSITIONED);
        assert_eq!(seq[N - 1].paint_pos, (N - 1) as u32);
    }

    #[test]
    fn m1466_deep_chain_cycle_at_tail_returns_error() {
        const N: usize = 100_000;
        let mut nodes: Vec<PaintOrderNodeInput> = Vec::with_capacity(N);
        nodes.push(root());
        for i in 1..N {
            nodes.push(block(i as i32 - 1));
        }
        // 尾部自指：沿 10 万链走完后在 N-1 处闭环。
        nodes[N - 1].parent_index = (N - 1) as i32;
        assert_eq!(
            compute_paint_order(&nodes),
            Err(PaintOrderError::Cycle { index: N - 1 })
        );
        assert_eq!(
            compute_node_paint_sequence(&nodes),
            Err(PaintOrderError::Cycle { index: N - 1 })
        );
        // 10 万节点长环：节点 1 的父改为尾部 N-1，环为 1 → N-1 → N-2 → ... → 1。
        nodes[N - 1].parent_index = (N - 2) as i32;
        nodes[1].parent_index = (N - 1) as i32;
        assert_eq!(
            compute_paint_order(&nodes),
            Err(PaintOrderError::Cycle { index: 1 })
        );
        assert_eq!(
            compute_node_paint_sequence(&nodes),
            Err(PaintOrderError::Cycle { index: 1 })
        );
    }

    #[test]
    fn m1466_static_block_ignores_z_index() {
        let nodes = [
            root(),
            block_with_z(0, Some(-5)),
            block_with_z(0, Some(9)),
            positioned(0, Some(1), true),
        ];
        assert_eq!(order(&nodes), vec![0, 1, 2, 3]);
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[1].paint_layer, PAINT_LAYER_IN_FLOW_BLOCK);
        assert_eq!(seq[1].effective_z_index, 0);
        assert_eq!(seq[2].paint_layer, PAINT_LAYER_IN_FLOW_BLOCK);
        assert_eq!(seq[2].effective_z_index, 0);
        assert_eq!(seq[1].paint_order_key, pack_paint_order_key(0, 1));
        assert_eq!(seq[2].paint_order_key, pack_paint_order_key(0, 2));
    }

    #[test]
    fn m1466_non_positioned_stacking_context_with_integer_z_uses_stack_level() {
        let nodes = [
            root(),
            sc_block(0, Some(3)),          // 1: flex item z=3 → 层 6
            sc_block(0, Some(-2)),         // 2: flex item z=-2 → 层 1
            sc_block(0, None),             // 3: opacity<1 块 → 层 5
            block(0),                      // 4: 流内块 → 层 2
            positioned(0, Some(1), true),  // 5: 定位 z=1 → 层 6
        ];
        assert_eq!(order(&nodes), vec![0, 2, 4, 3, 5, 1]);
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[1].paint_layer, PAINT_LAYER_POSITIVE_Z);
        assert_eq!(seq[1].effective_z_index, 3);
        assert_eq!(seq[2].paint_layer, PAINT_LAYER_NEGATIVE_Z);
        assert_eq!(seq[2].effective_z_index, -2);
        assert_eq!(seq[3].paint_layer, PAINT_LAYER_ZERO_OR_AUTO_POSITIONED);
        assert_eq!(seq[3].effective_z_index, 0);
    }

    #[test]
    fn m1466_authoritative_flag_positioned_with_explicit_z_but_false_stays_non_atomic() {
        let nodes = [
            root(),
            positioned(0, Some(-2), false), // 1: 非原子伪上下文，落层 1
            positioned(1, Some(5), true),   // 2: 提升到 root 层 6
            block(1),                       // 3: 留在 P 伪上下文内部
            block(0),                       // 4: 流内块
        ];
        let paint = order(&nodes);
        assert_eq!(paint, vec![0, 1, 3, 4, 2]);
        assert_eq!(pos_of(&paint, 1) + 1, pos_of(&paint, 3));
        assert!(pos_of(&paint, 2) > pos_of(&paint, 4));
        let seq = compute_node_paint_sequence(&nodes).unwrap();
        assert_eq!(seq[1].paint_layer, PAINT_LAYER_NEGATIVE_Z);
        assert_eq!(seq[1].effective_z_index, -2);
        assert_eq!(seq[2].stacking_context_parent, 0);
        assert_eq!(seq[3].stacking_context_parent, 0);
    }

    #[test]
    fn m1466_paint_box_kind_for_non_positioned_precedence() {
        assert_eq!(
            PaintBoxKind::for_non_positioned(false, false),
            PaintBoxKind::Block
        );
        assert_eq!(
            PaintBoxKind::for_non_positioned(false, true),
            PaintBoxKind::Inline
        );
        assert_eq!(
            PaintBoxKind::for_non_positioned(true, false),
            PaintBoxKind::Float
        );
        // float 使盒块化：同时给 float 与 inline 标志时按 Float。
        assert_eq!(
            PaintBoxKind::for_non_positioned(true, true),
            PaintBoxKind::Float
        );
    }
}

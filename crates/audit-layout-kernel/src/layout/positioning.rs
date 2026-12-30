// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;

/// M1230: 非有限值不算定位尺寸/偏移。样式层对动态表达式已滤非有限，
/// 但缓存系数路径（Percent/Em/Rem/Ch 的系数由 numparse 直存）可为
/// ±Inf（如 `1e999%`、`1e999em`），乘以 basis/font 后仍非有限；
/// 这里在进入绝对定位公式前统一拒绝，None 语义与 auto/none 一致。
fn fin_opt(value: Option<f32>) -> Option<f32> {
    value.filter(|v| v.is_finite())
}

/// M1230: 非有限标量按 fallback 计（见 fin_opt 的系数来源说明）。
fn fin_or(value: f32, fallback: f32) -> f32 {
    if value.is_finite() { value } else { fallback }
}

/// M1230: 边值逐边净化为有限值。负边距是合法 CSS，保持原样；
/// 非有限边（系数溢出）按 0 计，避免 margin/padding/border 的
/// horizontal()/vertical() 和为 NaN/Inf 后毒化可用宽与锚点。
fn sanitize_edges(edges: Edges) -> Edges {
    Edges {
        top: fin_or(edges.top, 0.0),
        right: fin_or(edges.right, 0.0),
        bottom: fin_or(edges.bottom, 0.0),
        left: fin_or(edges.left, 0.0),
    }
}

/// M1431: CSS `position: sticky` 四边物理 inset；`None` 表示 `auto`。
/// 非有限值（NaN/±Inf）在 [`resolve_sticky_position`] 内按 `auto` 处理，
/// 与 `fin_opt` 的 M1230 口径一致。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StickyInsets {
    pub top: Option<f32>,
    pub right: Option<f32>,
    pub bottom: Option<f32>,
    pub left: Option<f32>,
}

/// M1431: 粘性几何输入标量的有限有界护栏上限。所有输入先夹到
/// `±STICKY_COORD_LIMIT`，后续 `view + scroll + inset` 等加减法最多放大到
/// 数倍 `1e30`，远低于 `f32::MAX`（~3.4e38），不会二次溢出成 ±Inf。
const STICKY_COORD_LIMIT: f32 = 1.0e30;

/// M1431: 非有限标量回退到 `fallback`，有限标量夹到 `±STICKY_COORD_LIMIT`。
#[inline]
fn sticky_clamp(value: f32, fallback: f32) -> f32 {
    fin_or(value, fallback).clamp(-STICKY_COORD_LIMIT, STICKY_COORD_LIMIT)
}

/// M1431/M1450: 单轴粘性求解明细：最终起点 + 生效位移 + 包含块钳制方向。
struct StickyAxisOutcome {
    /// 该轴最终起点坐标（文档坐标系）。
    start: f32,
    /// 实际生效位移（最终起点 - 静态起点）。
    shift: f32,
    /// 负向位移被包含块起点边钳制（纵轴 = top，横轴 = left）。
    clamped_start: bool,
    /// 正向位移被包含块终点边钳制（纵轴 = bottom，横轴 = right）。
    clamped_end: bool,
}

/// M1431/M1450: 单轴粘性求解（明细版：最终起点 + 生效位移 + 包含块钳制方向）。
///
/// `start_inset` / `end_inset` 是书写模式起点/终点侧 inset：纵轴为
/// `top` / `bottom`；横轴按物理 LTR 映射为 `left` / `right`。
/// 规则见 [`resolve_sticky_position`] 的文档注释；sticky 树输出表的 flags
/// 复用这里报告的包含块钳制方向，几何结果与 M1431 单返回值版本逐位一致。
#[allow(clippy::too_many_arguments)]
fn resolve_sticky_axis_details(
    static_start: f32,
    size: f32,
    scroll_offset: f32,
    cb_start: f32,
    cb_size: f32,
    view_start: f32,
    view_size: f32,
    start_inset: Option<f32>,
    end_inset: Option<f32>,
) -> StickyAxisOutcome {
    // CSS Position 3 §3.4：同一轴两条 inset 都是 auto 时不产生任何偏移，
    // 元素停留在静态布局位置（不受 sticky view rect 与包含块夹取影响）。
    if start_inset.is_none() && end_inset.is_none() {
        return StickyAxisOutcome { start: static_start, shift: 0.0, clamped_start: false, clamped_end: false };
    }
    // 只要有一条非 auto，auto 侧就按 0 inset 参与 sticky view rectangle 计算。
    let start = start_inset.unwrap_or(0.0);
    let end = end_inset.unwrap_or(0.0);

    // 当前可见 scrollport 在文档坐标系中的区间（view 为 scroll=0 时的位置）。
    let viewport_start = view_start + scroll_offset;
    let viewport_end = viewport_start + view_size;

    // Sticky view rectangle：scrollport 按 inset 内缩后的区间。
    let sticky_start = viewport_start + start;
    let mut sticky_end = viewport_end - end;

    // CSS Position 3 §3.4：若 sticky view rectangle 在该轴小于盒子 border box，
    // 则把终点侧（end-edge）有效 inset 减小（可为负）到刚好容纳盒子的大小。
    // 起点侧 inset 因此保持不变并优先：例 viewport 100 高、盒子 200 高、
    // top:20px ⇒ 有效 bottom inset = 0 - 120 = -120px，sticky rect = [top+20, top+220]。
    if sticky_end - sticky_start < size {
        sticky_end = sticky_start + size;
    }

    // 松弛后 sticky rect 尺寸 >= 盒子尺寸，起点侧与终点侧约束不可能同时违例：
    // 起点侧非 auto 且盒子起点边在 sticky 起点之前 ⇒ 向终点方向推；
    // 否则终点侧非 auto 且盒子终点边在 sticky 终点之后 ⇒ 向起点方向拉。
    let mut shift = 0.0f32;
    if start_inset.is_some() && static_start < sticky_start {
        shift = sticky_start - static_start;
    } else if end_inset.is_some() && static_start + size > sticky_end {
        shift = sticky_end - (static_start + size);
    }

    // 包含块约束（“insofar as it can while its position box remains contained
    // within its containing block”）：向终点方向的位移不超过盒子终点到包含块
    // 终点的剩余空间，向起点方向的位移不超过盒子起点到包含块起点的剩余空间。
    // 盒子大于包含块或静态位置已溢出时该方向可用空间为负，夹到 0：绝不反向
    // 位移，也不把已经溢出的盒子朝同方向推得更远。仅当包含块边界**减小**了
    // 请求位移时置钳制标志（恰好贴边不算钳制）。
    let mut clamped_start = false;
    let mut clamped_end = false;
    if shift > 0.0 {
        let max_forward = ((cb_start + cb_size) - (static_start + size)).max(0.0);
        if max_forward < shift {
            shift = max_forward;
            clamped_end = true;
        }
    } else if shift < 0.0 {
        let max_backward = (cb_start - static_start).min(0.0);
        if shift < max_backward {
            shift = max_backward;
            clamped_start = true;
        }
    }

    // 输入已夹在 ±STICKY_COORD_LIMIT，结果必然有限；仍用 fin_or 兜底。
    let start = fin_or(static_start + shift, static_start);
    let eff_shift = if start.is_finite() { start - static_start } else { 0.0 };
    StickyAxisOutcome { start, shift: eff_shift, clamped_start, clamped_end }
}

/// M1431: CSS `position: sticky` 纯几何求解器（纯函数、零外部依赖）。
///
/// # 坐标系约定（文档坐标系 / document coordinates）
///
/// 所有矩形使用同一文档坐标系：最近滚动容器的已滚动内容坐标系，即布局内核
/// 输出 rect 所用的坐标（根滚动容器原点在页面内容左上角，不随滚动平移）。
/// - `(static_x, static_y, width, height)`：粘性盒静态流中的矩形（左上角 +
///   尺寸）。按规范应传包含 margin 的 position box（margin box 矩形）；无
///   margin 元素即 border box，返回值同坐标系的最终左上角 `(x, y)`。
/// - `(cb_x, cb_y, cb_w, cb_h)`：包含块 content box 矩形（父级约束）。
/// - `(view_x, view_y, view_w, view_h)`：最近滚动容器 scrollport 在
///   **scroll offset = 0** 时的文档坐标矩形；根滚动容器通常为
///   `(0, 0, innerWidth, innerHeight)`。嵌套滚动容器加上外层已滚动偏移即可。
/// - `(scroll_x, scroll_y)`：该滚动容器当前滚动偏移（正值 = 内容向左/向上
///   滚出）。因此当前可见 scrollport 在文档坐标系中位于
///   `(view_x + scroll_x, view_y + scroll_y, view_w, view_h)`。
///
/// # 规则（CSS Positioned Layout Module Level 3 §3.4 Sticky positioning）
///
/// 1. 某轴两条 inset 都为 `None`(auto) ⇒ 该轴零偏移，直接返回静态坐标。
/// 2. 否则 auto 侧按 0 inset 计：sticky view rectangle 的起点/终点边为
///    `view + scroll + start_inset` 与 `view + scroll + view_size - end_inset`。
/// 3. 若 sticky view rectangle 尺寸小于盒子尺寸，终点侧 inset 被减小（可为负）
///    直到 sticky view rectangle 恰好容纳盒子；起点侧 inset 因此优先胜出
///    （例：viewport 100 高、盒子 200 高、`top: 20px` ⇒ 有效 bottom inset 变为
///    `-120px`，sticky rect 为 `[top+20, top+220]`；`top:20px; bottom:20px`
///    同场景 ⇒ 有效 bottom inset 变为 `-120px`，盒子顶边钉在 `top+20`）。
///    纵轴起点/终点为 `top`/`bottom`；横轴按物理 LTR 映射 `left`/`right`：
///    RTL 调用方若要按书写模式松弛 `left`，传入前交换 left/right 即可。
/// 4. 起点侧非 auto 且盒子起点边 < sticky 起点 ⇒ 向终点方向推；否则终点侧
///    非 auto 且盒子终点边 > sticky 终点 ⇒ 向起点方向拉。
/// 5. 位移受包含块 content box 限制：向终点不超过 `cb_end - box_end`，向起点
///    不超过 `cb_start - box_start`（父级底/顶/右/左边界到达时盒子停止并随
///    父级滚走）；盒子已溢出或大于包含块时该方向位移为 0，不反向、不推更远。
/// 6. 非有限输入（NaN/±Inf）：矩形/偏移标量按 `0.0` 净化（负宽高按 `0.0`），
///    inset 按 `auto` 处理；有限输入先夹到 `±1e30` 防运算溢出。返回值恒为
///    有限有界数，最坏回退为净化后的静态坐标。
///
/// 负 `scroll_y`/`scroll_x`（橡皮筋 overscroll）按真实 scrollport 文档位置
/// 参与计算，不做 `max(0, scroll)` 截断：top/left 侧不会被错误向下/向右推，
/// bottom/right 侧随 scrollport 边缘同向移动。
/// M1450: [`resolve_sticky_position`] 的明细结果：最终位置 + 逐轴生效位移 +
/// 包含块四侧钳制方向 + 净化后的 inset 解析值。
struct StickyBoxOutcome {
    x: f32,
    y: f32,
    shift_x: f32,
    shift_y: f32,
    clamped_top: bool,
    clamped_bottom: bool,
    clamped_left: bool,
    clamped_right: bool,
    inset_top: Option<f32>,
    inset_right: Option<f32>,
    inset_bottom: Option<f32>,
    inset_left: Option<f32>,
}

/// M1450: [`resolve_sticky_position`] 的明细实现（输入净化顺序与 M1431 完全一致）。
#[allow(clippy::too_many_arguments)]
fn resolve_sticky_box_details(
    static_x: f32,
    static_y: f32,
    width: f32,
    height: f32,
    scroll_x: f32,
    scroll_y: f32,
    cb_x: f32,
    cb_y: f32,
    cb_w: f32,
    cb_h: f32,
    view_x: f32,
    view_y: f32,
    view_w: f32,
    view_h: f32,
    insets: &StickyInsets,
) -> StickyBoxOutcome {
    let static_x = sticky_clamp(static_x, 0.0);
    let static_y = sticky_clamp(static_y, 0.0);
    let width = sticky_clamp(width, 0.0).max(0.0);
    let height = sticky_clamp(height, 0.0).max(0.0);
    let scroll_x = sticky_clamp(scroll_x, 0.0);
    let scroll_y = sticky_clamp(scroll_y, 0.0);
    let cb_x = sticky_clamp(cb_x, 0.0);
    let cb_y = sticky_clamp(cb_y, 0.0);
    let cb_w = sticky_clamp(cb_w, 0.0).max(0.0);
    let cb_h = sticky_clamp(cb_h, 0.0).max(0.0);
    let view_x = sticky_clamp(view_x, 0.0);
    let view_y = sticky_clamp(view_y, 0.0);
    let view_w = sticky_clamp(view_w, 0.0).max(0.0);
    let view_h = sticky_clamp(view_h, 0.0).max(0.0);

    // 非有限 inset 视同 auto（None），有限 inset 夹到有界范围。
    let top = fin_opt(insets.top).map(|v| sticky_clamp(v, 0.0));
    let right = fin_opt(insets.right).map(|v| sticky_clamp(v, 0.0));
    let bottom = fin_opt(insets.bottom).map(|v| sticky_clamp(v, 0.0));
    let left = fin_opt(insets.left).map(|v| sticky_clamp(v, 0.0));

    let x = resolve_sticky_axis_details(static_x, width, scroll_x, cb_x, cb_w, view_x, view_w, left, right);
    let y = resolve_sticky_axis_details(static_y, height, scroll_y, cb_y, cb_h, view_y, view_h, top, bottom);
    StickyBoxOutcome {
        x: fin_or(x.start, static_x),
        y: fin_or(y.start, static_y),
        shift_x: x.shift,
        shift_y: y.shift,
        clamped_top: y.clamped_start,
        clamped_bottom: y.clamped_end,
        clamped_left: x.clamped_start,
        clamped_right: x.clamped_end,
        inset_top: top,
        inset_right: right,
        inset_bottom: bottom,
        inset_left: left,
    }
}

#[allow(dead_code, clippy::too_many_arguments)]
pub fn resolve_sticky_position(
    static_x: f32,
    static_y: f32,
    width: f32,
    height: f32,
    scroll_x: f32,
    scroll_y: f32,
    cb_x: f32,
    cb_y: f32,
    cb_w: f32,
    cb_h: f32,
    view_x: f32,
    view_y: f32,
    view_w: f32,
    view_h: f32,
    insets: &StickyInsets,
) -> (f32, f32) {
    let out = resolve_sticky_box_details(
        static_x, static_y, width, height, scroll_x, scroll_y,
        cb_x, cb_y, cb_w, cb_h, view_x, view_y, view_w, view_h, insets,
    );
    (out.x, out.y)
}

// ---- M1450: sticky 后布局树求解与输出表（蓝图 §3.3.1 / §3.3.2） ----

/// M1450: 矩形（左上角 `(x, y)` + 宽高 `(w, h)`，文档坐标系）。
/// 坐标约定同 [`resolve_sticky_position`]：最近滚动容器的已滚动内容坐标系。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StickyRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[allow(dead_code)]
impl StickyRect {
    pub const fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self { x, y, w, h }
    }

    pub fn right(&self) -> f32 {
        self.x + self.w
    }

    pub fn bottom(&self) -> f32 {
        self.y + self.h
    }

    pub fn is_finite(&self) -> bool {
        self.x.is_finite() && self.y.is_finite() && self.w.is_finite() && self.h.is_finite()
    }
}

/// M1450: 二维滚动偏移（正值 = 内容向左/向上滚出；负值为 overscroll）。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StickyOffset {
    pub x: f32,
    pub y: f32,
}

#[allow(dead_code)]
impl StickyOffset {
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }
}

/// M1450: 四边物理 margin（px，负边距合法）。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StickyEdges {
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
    pub left: f32,
}

#[allow(dead_code)]
impl StickyEdges {
    pub const fn uniform(value: f32) -> Self {
        Self { top: value, right: value, bottom: value, left: value }
    }
}

/// M1450: 由 border box 与四边 margin 求 margin box（CSS position box）的原始公式。
/// [`solve_sticky_tree`] 内部先净化非有限/超界值再计算（见 [`StickyTreeInput::margin_box`]）。
#[allow(dead_code)]
pub fn sticky_margin_box(border_box: StickyRect, margins: StickyEdges) -> StickyRect {
    StickyRect {
        x: border_box.x - margins.left,
        y: border_box.y - margins.top,
        w: border_box.w + margins.left + margins.right,
        h: border_box.h + margins.top + margins.bottom,
    }
}

/// M1450: sticky 树求解的单行输入（扁平 preorder 节点表的一行，行号即 node_index）。
///
/// # 树结构契约
/// - 行按**前序（preorder）**排列：父节点必须在子节点之前，且同一父节点的整棵子树
///   在数组中连续（不能出现 `[root0, root1, child_of_root0]` 这种交叉顺序）。
/// - `parent_index = None` 表示根；允许森林（多个根按出现顺序各占一段连续区间）。
///   ABI 层的 `-1` 映射为 `None`。
/// - 违反契约（越界父索引、`parent >= index` 的环/自指、非前序父）由
///   [`solve_sticky_tree`] 返回 [`StickyError`]，绝不 panic。
///
/// # 几何契约
/// - `border_box`：布局输出的**静态（未 sticky 位移）border box**；`margins` 为已解析
///   px 四边 margin。CSS sticky 约束作用在 margin box（position box）上，
///   [`StickyTreeInput::margin_box`] 给出 pre-sticky margin box。
/// - `containing_block`：sticky 约束包含块（最近的块容器祖先的 **content box**），
///   由调用方显式传入，本模块保持纯函数、零引擎依赖。
/// - `scrollport`：最近滚动容器 scrollport 在 `scroll_offset = 0` 时的文档坐标矩形；
///   可见 scrollport = `scrollport` 平移 `(scroll_offset.x, scroll_offset.y)`。
///   嵌套滚动容器只使用**最近（最内层）** scrollport：外层滚动通过平移整个内层
///   容器（`border_box` / `containing_block` / `scrollport` 同步平移）体现，不叠加到
///   `scroll_offset`。
/// - `is_sticky`：对应 `position: sticky`；非 sticky 行忽略几何与 inset，
///   输出中 `sticky_index = -1` 且 margin box 原样透传。
/// - `insets`：四边 inset，`None` = CSS `auto`（同一轴两端都 auto 时该轴零位移）。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StickyTreeInput {
    pub parent_index: Option<usize>,
    pub border_box: StickyRect,
    pub margins: StickyEdges,
    pub containing_block: StickyRect,
    pub scrollport: StickyRect,
    pub scroll_offset: StickyOffset,
    pub is_sticky: bool,
    pub insets: StickyInsets,
}

#[allow(dead_code)]
impl StickyTreeInput {
    /// 非 sticky 节点的最小输入（几何为 pre-sticky 静态盒，其余字段为默认零值）。
    pub fn non_sticky(parent_index: Option<usize>, border_box: StickyRect) -> Self {
        Self {
            parent_index,
            border_box,
            margins: StickyEdges::default(),
            containing_block: StickyRect::default(),
            scrollport: StickyRect::default(),
            scroll_offset: StickyOffset::default(),
            is_sticky: false,
            insets: StickyInsets::default(),
        }
    }

    /// sticky 节点的零 margin 构造器。
    pub fn sticky(
        parent_index: Option<usize>,
        border_box: StickyRect,
        containing_block: StickyRect,
        scrollport: StickyRect,
        scroll_offset: StickyOffset,
        insets: StickyInsets,
    ) -> Self {
        Self {
            parent_index,
            border_box,
            margins: StickyEdges::default(),
            containing_block,
            scrollport,
            scroll_offset,
            is_sticky: true,
            insets,
        }
    }

    /// pre-sticky margin box（原始公式，不做净化；求解内部用净化版本）。
    pub fn margin_box(&self) -> StickyRect {
        sticky_margin_box(self.border_box, self.margins)
    }
}

/// M1450: ABI v2 sticky 表 `inset_*` 列中 `auto` 的显式哨兵（`f32::MIN` ≈ -3.4028235e38）。
///
/// 选有限负哨兵而不是 NaN/±Inf：整张 SoA 表保持「每个 f32 都有限」的硬保证
/// （NaN 会破坏下游比较/序列化/等值检查）；所有合法解析值都夹在
/// `±STICKY_COORD_LIMIT`（±1e30）以内，永远不会与哨兵混淆。Rust 结构体字段用
/// `Option<f32>`（`None` = auto），只在写入/读取 ABI 列时经 [`sticky_inset_to_f32`] /
/// [`sticky_inset_from_f32`] 转换。
#[allow(dead_code)]
pub const STICKY_AUTO_INSET_SENTINEL: f32 = f32::MIN;

/// M1450: Rust `Option<f32>` inset → ABI 列 f32（`None`/非有限 → 哨兵，有限值原样）。
#[allow(dead_code)]
pub fn sticky_inset_to_f32(value: Option<f32>) -> f32 {
    match value {
        Some(v) if v.is_finite() => v,
        _ => STICKY_AUTO_INSET_SENTINEL,
    }
}

/// M1450: ABI 列 f32 → Rust `Option<f32>` inset（哨兵/非有限 → `None` = auto）。
#[allow(dead_code)]
pub fn sticky_inset_from_f32(raw: f32) -> Option<f32> {
    if raw.is_finite() && raw != STICKY_AUTO_INSET_SENTINEL {
        Some(raw)
    } else {
        None
    }
}

/// M1450: sticky 输出行 flags 位掩码（u32，见 [`StickyOutputRow::flags`]）。
/// 紧凑 sticky 表只含 sticky 节点，因此每个 sticky 行都带 `IS_STICKY`。
#[allow(dead_code)]
pub const STICKY_FLAG_IS_STICKY: u32 = 1 << 0;
/// 该节点实际发生了横向 sticky 位移（`shift_x != 0`）。
#[allow(dead_code)]
pub const STICKY_FLAG_SHIFTED_X: u32 = 1 << 1;
/// 该节点实际发生了纵向 sticky 位移（`shift_y != 0`）。
#[allow(dead_code)]
pub const STICKY_FLAG_SHIFTED_Y: u32 = 1 << 2;
/// 负向（向上）位移被包含块**顶边**限制（盒子顶边停在 `cb.y`）。
#[allow(dead_code)]
pub const STICKY_FLAG_CLAMPED_TOP: u32 = 1 << 3;
/// 正向（向下）位移被包含块**底边**限制（盒子底边停在 `cb.bottom()`）。
#[allow(dead_code)]
pub const STICKY_FLAG_CLAMPED_BOTTOM: u32 = 1 << 4;
/// 负向（向左）位移被包含块**左边**限制（盒子左边停在 `cb.x`）。
#[allow(dead_code)]
pub const STICKY_FLAG_CLAMPED_LEFT: u32 = 1 << 5;
/// 正向（向右）位移被包含块**右边**限制（盒子右边停在 `cb.right()`）。
#[allow(dead_code)]
pub const STICKY_FLAG_CLAMPED_RIGHT: u32 = 1 << 6;

/// M1450: 紧凑 sticky 表的一行（蓝图 §3.3.2 sticky 表 / 每节点 `sticky_index` 列）。
/// 所有坐标/尺寸均为有限有界值（净化规则同 [`resolve_sticky_position`]）。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StickyOutputRow {
    /// 输入节点行号（前序表下标，u32 以对应 ABI 输出表 node 列）。
    pub node_index: u32,
    /// sticky 位移后的 margin box（`x/y` 已钳制，`w/h` 与 pre-sticky 相同）。
    pub margin_box: StickyRect,
    /// 参与包含块钳制的 containing block 矩形（净化后）。
    pub constraint_cb_rect: StickyRect,
    /// 解析后四边 inset（px，夹到 ±1e30；`None` = auto/非有限按 auto）。
    /// 写入 ABI 列时 `None` → [`STICKY_AUTO_INSET_SENTINEL`]。
    pub inset_top: Option<f32>,
    pub inset_right: Option<f32>,
    pub inset_bottom: Option<f32>,
    pub inset_left: Option<f32>,
    /// [`STICKY_FLAG_IS_STICKY`] 等位掩码。
    pub flags: u32,
    /// 该节点子树前序半开区间终点：子树为 `[node_index, subtree_end)`（不含）。
    pub subtree_end: u32,
}

/// M1450: sticky 树求解错误（结构化、不 panic、不做部分输出）。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StickyError {
    /// `parent_index >= rows.len()`。
    ParentOutOfRange { node_index: usize, parent_index: usize },
    /// `parent_index >= node_index`（自指或环；前序父必须严格在子之前）。
    ParentNotBeforeChild { node_index: usize, parent_index: usize },
    /// 父索引在之前出现过但不在当前祖先栈上（行序破坏 preorder 的子树连续性）。
    NotPreorder { node_index: usize, parent_index: usize },
    /// `scroll_offset.x` 或 `.y` 非有限（NaN/±Inf）。
    NonFiniteScrollOffset { node_index: usize },
}

#[allow(dead_code)]
impl core::fmt::Display for StickyError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            StickyError::ParentOutOfRange { node_index, parent_index } => {
                write!(f, "sticky row {node_index} references parent {parent_index} out of range")
            }
            StickyError::ParentNotBeforeChild { node_index, parent_index } => {
                write!(f, "sticky row {node_index} references parent {parent_index} not before child")
            }
            StickyError::NotPreorder { node_index, parent_index } => {
                write!(f, "sticky row {node_index} references parent {parent_index} outside preorder ancestor stack")
            }
            StickyError::NonFiniteScrollOffset { node_index } => {
                write!(f, "sticky row {node_index} has non-finite scroll offset")
            }
        }
    }
}

impl std::error::Error for StickyError {}

/// M1450: [`solve_sticky_tree`] 的完整输出。
///
/// - 紧凑 sticky 表 `sticky_rows`：只含 `is_sticky` 节点，按输入前序排列；
/// - `sticky_index`：每个输入节点的表行号（`i32`，非 sticky = -1），对应蓝图
///   §3.3.2 每节点输出行的 `sticky_index` 列；
/// - `node_margin_boxes`：每个输入节点的 margin box——sticky 节点为位移后的
///   margin box（等于对应 sticky 行的 `margin_box`），非 sticky 节点原样透传
///   （净化后）pre-sticky margin box。
#[allow(dead_code)]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct StickyTreeSolution {
    pub sticky_rows: Vec<StickyOutputRow>,
    pub sticky_index: Vec<i32>,
    pub node_margin_boxes: Vec<StickyRect>,
}

#[allow(dead_code)]
impl StickyTreeSolution {
    /// 按节点行号取紧凑 sticky 表行；非 sticky 或越界返回 `None`。
    pub fn sticky_row(&self, node_index: usize) -> Option<&StickyOutputRow> {
        let slot = *self.sticky_index.get(node_index)?;
        if slot < 0 {
            return None;
        }
        self.sticky_rows.get(slot as usize)
    }
}

/// M1450: 矩形净化：非有限标量按 0，宽高再夹到 >= 0；有限值夹到 ±STICKY_COORD_LIMIT。
fn sanitize_sticky_rect(rect: StickyRect) -> StickyRect {
    StickyRect {
        x: sticky_clamp(rect.x, 0.0),
        y: sticky_clamp(rect.y, 0.0),
        w: sticky_clamp(rect.w, 0.0).max(0.0),
        h: sticky_clamp(rect.h, 0.0).max(0.0),
    }
}

/// M1450: 净化后的 margin box：先净化 border box 与四边 margin 再套公式；
/// 与 M1431 输入净化口径一致（负 margin 合法保留）。
pub(crate) fn finite_sticky_margin_box(border_box: StickyRect, margins: StickyEdges) -> StickyRect {
    let b = sanitize_sticky_rect(border_box);
    let top = sticky_clamp(margins.top, 0.0);
    let right = sticky_clamp(margins.right, 0.0);
    let bottom = sticky_clamp(margins.bottom, 0.0);
    let left = sticky_clamp(margins.left, 0.0);
    StickyRect {
        x: sticky_clamp(b.x - left, 0.0),
        y: sticky_clamp(b.y - top, 0.0),
        w: sticky_clamp(b.w + left + right, 0.0).max(0.0),
        h: sticky_clamp(b.h + top + bottom, 0.0).max(0.0),
    }
}

/// M1450: 校验 preorder 森林并计算每节点半开子树区间终点。
/// 栈保存当前未闭合祖先路径；新行父必须恰在栈上，否则即非 preorder。
fn compute_sticky_subtree_ends(rows: &[StickyTreeInput]) -> Result<Vec<u32>, StickyError> {
    let n = rows.len();
    let mut ends = vec![0u32; n];
    let mut stack: Vec<usize> = Vec::new();
    for i in 0..n {
        match rows[i].parent_index {
            None => {
                while let Some(open) = stack.pop() {
                    ends[open] = i as u32;
                }
                stack.push(i);
            }
            Some(parent) => {
                if parent >= n {
                    return Err(StickyError::ParentOutOfRange { node_index: i, parent_index: parent });
                }
                if parent >= i {
                    return Err(StickyError::ParentNotBeforeChild { node_index: i, parent_index: parent });
                }
                match stack.iter().rposition(|&open| open == parent) {
                    Some(pos) => {
                        while stack.len() > pos + 1 {
                            if let Some(open) = stack.pop() {
                                ends[open] = i as u32;
                            }
                        }
                        stack.push(i);
                    }
                    None => {
                        return Err(StickyError::NotPreorder { node_index: i, parent_index: parent });
                    }
                }
            }
        }
    }
    while let Some(open) = stack.pop() {
        ends[open] = n as u32;
    }
    Ok(ends)
}

/// M1450: sticky 后布局树求解（纯函数，蓝图 §3.3.1 sticky 输入 + §3.3.2 sticky 输出表）。
///
/// `rows` 必须是前序森林（见 [`StickyTreeInput`] 契约），行号即 `node_index`。
/// 计算口径与 [`resolve_sticky_position`] 完全一致：逐 sticky 行以其 pre-sticky
/// margin box、调用方传入的 containing block（最近的块容器祖先 content box）、
/// 最近滚动容器 scrollport + `scroll_offset`、`StickyInsets` 求解，并记录包含块
/// 钳制方向 flags 与子树区间。
///
/// 契约：
/// - 非 sticky 行不进入 `sticky_rows`；`sticky_index[i] = -1`；
///   `node_margin_boxes[i]` 为净化后的 pre-sticky margin box 原样透传。
///   sticky 行的 `node_margin_boxes[i]` 等于其 sticky 行的 `margin_box`。
/// - sticky 行 `margin_box` 是位移后的 margin box；祖先 sticky 位移不在此处向后代
///   传播——宿主按每个 sticky 行的 `[node_index, subtree_end)` 区间平移整个子树
///   （与 M845 js-layout sticky meta 的 `recordRange` 语义一致）。
/// - 每个 sticky 行带 `STICKY_FLAG_IS_STICKY`；`SHIFTED_X/Y` 仅在实际位移非 0 时
///   置位；`CLAMPED_*` 仅在包含块边界**减小**了请求位移时置位（恰好贴边不算钳制）。
/// - 非有限矩形/边距/inset：与 M1431 相同——矩形标量按 0 净化、宽高 >= 0、有限值
///   夹到 ±1e30，非有限 inset 视同 auto；输出恒有限有界。
/// - `scroll_offset` 非有限视为宿主帧契约破坏，返回
///   [`StickyError::NonFiniteScrollOffset`]（不静默当 0）。
#[allow(dead_code)]
pub fn solve_sticky_tree(rows: &[StickyTreeInput]) -> Result<StickyTreeSolution, StickyError> {
    let subtree_ends = compute_sticky_subtree_ends(rows)?;
    for (index, row) in rows.iter().enumerate() {
        if !row.scroll_offset.x.is_finite() || !row.scroll_offset.y.is_finite() {
            return Err(StickyError::NonFiniteScrollOffset { node_index: index });
        }
    }

    let mut solution = StickyTreeSolution {
        sticky_rows: Vec::new(),
        sticky_index: Vec::with_capacity(rows.len()),
        node_margin_boxes: Vec::with_capacity(rows.len()),
    };

    for (index, row) in rows.iter().enumerate() {
        let pre_margin_box = finite_sticky_margin_box(row.border_box, row.margins);
        if !row.is_sticky {
            solution.node_margin_boxes.push(pre_margin_box);
            solution.sticky_index.push(-1);
            continue;
        }
        let cb = sanitize_sticky_rect(row.containing_block);
        let viewport = sanitize_sticky_rect(row.scrollport);
        let outcome = resolve_sticky_box_details(
            pre_margin_box.x,
            pre_margin_box.y,
            pre_margin_box.w,
            pre_margin_box.h,
            row.scroll_offset.x,
            row.scroll_offset.y,
            cb.x,
            cb.y,
            cb.w,
            cb.h,
            viewport.x,
            viewport.y,
            viewport.w,
            viewport.h,
            &row.insets,
        );
        let shifted = StickyRect {
            x: outcome.x,
            y: outcome.y,
            w: pre_margin_box.w,
            h: pre_margin_box.h,
        };
        let mut flags = STICKY_FLAG_IS_STICKY;
        if outcome.shift_x != 0.0 {
            flags |= STICKY_FLAG_SHIFTED_X;
        }
        if outcome.shift_y != 0.0 {
            flags |= STICKY_FLAG_SHIFTED_Y;
        }
        if outcome.clamped_top {
            flags |= STICKY_FLAG_CLAMPED_TOP;
        }
        if outcome.clamped_bottom {
            flags |= STICKY_FLAG_CLAMPED_BOTTOM;
        }
        if outcome.clamped_left {
            flags |= STICKY_FLAG_CLAMPED_LEFT;
        }
        if outcome.clamped_right {
            flags |= STICKY_FLAG_CLAMPED_RIGHT;
        }
        let slot = solution.sticky_rows.len() as i32;
        solution.sticky_rows.push(StickyOutputRow {
            node_index: index as u32,
            margin_box: shifted,
            constraint_cb_rect: cb,
            inset_top: outcome.inset_top,
            inset_right: outcome.inset_right,
            inset_bottom: outcome.inset_bottom,
            inset_left: outcome.inset_left,
            flags,
            subtree_end: subtree_ends[index],
        });
        solution.node_margin_boxes.push(shifted);
        solution.sticky_index.push(slot);
    }
    Ok(solution)
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    pub(super) fn shift_subtree(&mut self, root: usize, dx: f32, dy: f32) {
        // M1230: 非有限位移直接拒绝，否则整棵子树的 rect/content/行盒
        // 坐标被一次性毒成 NaN/Inf 并写回 out[]。
        if !dx.is_finite() || !dy.is_finite() {
            return;
        }
        let mut stack = vec![root];
        let mut members: Vec<usize> = Vec::new();
        // M1230: children 图去环去重。正常树无环无共享，但源数据若含环
        // （父子互指）旧实现会无限循环（成员表无界增长），含共享子节点
        // （菱形）会把同一节点平移两次；每个节点至多入表一次。
        let mut seen: std::collections::HashSet<usize> = std::collections::HashSet::new();
        while let Some(node) = stack.pop() {
            // M1230: 越界索引（野值子节点）不得穿透到 kids_of/out 下标。
            if node >= self.out.len() || !seen.insert(node) {
                continue;
            }
            members.push(node);
            for kid in self.kids_of(node).iter().copied() {
                stack.push(kid);
            }
        }
        for node in members {
            if node == root {
                continue;
            }
            self.mark_touched(node);
            if let Some(entry) = self.out[node].as_mut() {
                entry.rect[0] += dx;
                entry.rect[1] += dy;
                entry.content[0] += dx;
                entry.content[1] += dy;
                for line in entry.lines.iter_mut() {
                    line.x += dx;
                    line.baseline += dy;
                }
            }
            if let Some(lines) = self.lines_of.get_mut(node) {
                for line in lines.iter_mut() {
                    line.x += dx;
                    line.baseline += dy;
                }
            }
        }
    }


    /// 绝对定位：containing block 是最近定位祖先的 padding box。
    pub(super) fn layout_absolute(&mut self, index: usize, base: [f32; 4], font: f32) -> Laid {
        // M1230: index 越界不得穿透到 style_of/out 下标（野值调用点）。
        if index >= self.out.len() {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let style_value = self.style_of(index);
        if if crate::layout::WASM_BODY6_FAST { style_value.is_display_none() } else { self.is_display_none(index) } {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        // M1230: base 为非有限/负尺寸时整条定位公式无意义（包含块来自
        // 上层测量，畸形值可沿调用链传入）；零尺寸包含块仍合法 layout。
        if !base.iter().all(|v| v.is_finite()) || base[2] < 0.0 || base[3] < 0.0 {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        // M1230: font 继承链可传非有限值（上层 font_size_pre 直接返回预解析
        // 值）；非有限字号让所有 em/rem 长度与行盒全毒。回退到 16px 基线，
        // 与 font_size_for 对非正字号的回退口径一致。
        let font = if font.is_finite() && font > 0.0 { font } else { 16.0 };
        let margin = sanitize_edges(self.margin_edges(index, &style_value, base[2], font_size));
        let padding = sanitize_edges(self.padding_edges(index, &style_value, base[2], font_size));
        let border = sanitize_edges(self.border_edges(index, &style_value, base[2], font_size));
        let box_sizing = if crate::layout::WASM_BODY6_FAST { "" } else { self.field_keyword(index, Field::BoxSizing, "content-box") };
        let border_box = if crate::layout::WASM_BODY6_FAST { style_value.is_border_box() } else { box_sizing == "border-box" };
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();
        // M1230: inset 与显式尺寸先滤非有限（None = 未指定，与 auto 一致）。
        // 关键路径是百分比/系数溢出：`left: -1e999%` 的系数为 -Inf，乘以
        // base 后 border_x = base[0] + (-Inf) + margin.left = -Inf，
        // 且 `-Inf.max(0.0)` 在 f32::max 下仍是 -Inf 毒化 content_w。
        let left = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.left_len(base[2], font_size) } else { self.length_key(index, "left", base[2], font_size) });
        let right = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.right_len(base[2], font_size) } else { self.length_key(index, "right", base[2], font_size) });
        let top = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.top_len(base[3], font_size) } else { self.length_key(index, "top", base[3], font_size) });
        let bottom = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.bottom_len(base[3], font_size) } else { self.length_key(index, "bottom", base[3], font_size) });
        let width_css = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.width_len(base[2], font_size) } else { self.length_key(index, "width", base[2], font_size) });
        let height_css = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.height_len(base[3], font_size) } else { self.length_key(index, "height", base[3], font_size) });

        let content_w = match width_css {
            Some(value) => {
                let mut inner = value;
                if border_box { inner -= chrome; }
                inner.max(0.0)
            }
            None => match (left, right) {
                (Some(l), Some(r)) => (base[2] - l - r - margin.horizontal() - chrome).max(0.0),
                // 只给一侧 inset：宽度是 **shrink-to-fit** = min(max-content, 可用宽)，
                // 不是包含块整宽。按整宽算的话关卡卡徽标会变成横贯卡片的长条，
                // `right:6px` 也就落到外面去了。
                (l, r) => {
                    let offset = l.or(r).unwrap_or(0.0);
                    let available = (base[2] - margin.horizontal() - chrome - offset).max(0.0);
                    // CSS 2.1 §10.3.7 / CSS Sizing §5.1：shrink-to-fit = min(max(min-content, available), max-content)。
                    // 补上 min-content 下限：left/right inset 较大使 available 低于内容最小宽时（如 left:50% 的
                    // 4 个 min-width:44px 按钮 flex 栏 available 183 < min-content 191），不能被压破最小内容宽。
                    // M1230: 内在宽来自内容量测路径，同样可能非有限
                    // （文本度量溢出/负步进累加）；available/min/max 三者
                    // 都进 max().min() 链，任一非有限即短路整链：+Inf 的
                    // available 会被 min(max_content) 截住尚可，NaN 则直通。
                    let max_content = fin_or(self.intrinsic_width(index, base[2], font_size), 0.0);
                    let min_content = fin_or(self.min_content_width(index, base[2], font_size), 0.0);
                    min_content.max(available).min(max_content).max(0.0)
                }
            },
        };
        let content_h = match height_css {
            Some(value) => {
                let mut inner = value;
                if border_box { inner -= chrome_v; }
                inner.max(0.0)
            }
            None => match (top, bottom) {
                (Some(t), Some(b)) => (base[3] - t - b - margin.vertical() - chrome_v).max(0.0),
                _ => 0.0,
            },
        };
        // min/max-width/height must clamp the size BEFORE it feeds a right/bottom
        // anchor: layout_box would otherwise widen the box after border_x/y were
        // derived from the unclamped shrink-to-fit size and overflow the inset
        // (boxhead .hud-tr right:1.2rem + min-width:7rem). Same box-sizing
        // semantics as layout_box; percentage min/max resolve against base as usual.
        // M1230: min/max 先滤非有限再经 shrink_w。与 insets 同源（系数
        // 可为 ±Inf）：+Inf 的 max-width 在 clamp_to 里 `out > limit`
        // 恒 false 恰好无害，但 +Inf 的 min-width 会在
        // `out < limit` 为 true 时把 content 直接拉成 +Inf 进
        // border_x 与 layout_box 的 forced 宽；NaN 的任一界则让
        // 对应的比较恒 false 而被静默忽略——两种结果都不可接受，
        // 统一按“该界未声明”（None）处理。
        let shrink_w = |value: Option<f32>| fin_opt(value).map(|px| if border_box { (px - chrome).max(0.0) } else { px.max(0.0) });
        let min_w = shrink_w(if crate::layout::WASM_BODY6_FAST { style_value.min_width_len(base[2], font_size) } else { self.length_key(index, "minWidth", base[2], font_size) });
        let max_w = shrink_w(if crate::layout::WASM_BODY6_FAST { style_value.max_width_len(base[2], font_size) } else { self.length_key(index, "maxWidth", base[2], font_size) });
        let shrink_h = |value: Option<f32>| fin_opt(value).map(|px| if border_box { (px - chrome_v).max(0.0) } else { px.max(0.0) });
        let min_h = shrink_h(if crate::layout::WASM_BODY6_FAST { style_value.min_height_len(base[3], font_size) } else { self.length_key(index, "minHeight", base[3], font_size) });
        let max_h = shrink_h(if crate::layout::WASM_BODY6_FAST { style_value.max_height_len(base[3], font_size) } else { self.length_key(index, "maxHeight", base[3], font_size) });
        // M1230: clamp_to 的比较式对非有限值恒 false 时是恒等的
        // （NaN 透传、+Inf 在 out > limit 为 true 时被 max 拉住…），
        // 但 content_w/h 的公式输入（insets/chrome/内在宽）已逐一净化，
        // 此处只需防乘法溢出到 +Inf 的边界（如 -1e-30% × 200 的符号
        // 残留）——统一收敛为有限值再进锚点式。
        let content_w = fin_or(clamp_to(fin_or(content_w, 0.0), min_w, max_w), 0.0);
        let content_h = fin_or(clamp_to(fin_or(content_h, 0.0), min_h, max_h), 0.0);
        // CSS 2.1 §10.3.7 / §10.6.4：绝对定位非替换元素在 inset 两侧与宽/高都为确定值、
        // 且对应轴外边距为 auto 时，按方程把剩余空间分给 auto margin（双 auto 平分，
        // 单 auto 吃满；负剩余双 auto 时起始侧归 0、末侧吸收）。
        let auto_left = style_value.margin_left_auto();
        let auto_right = style_value.margin_right_auto();
        let auto_top = style_value.margin_top_auto();
        let auto_bottom = style_value.margin_bottom_auto();
        let mut margin_left = margin.left;
        let mut margin_right = margin.right;
        let mut margin_top = margin.top;
        let mut margin_bottom = margin.bottom;
        if width_css.is_some() && left.is_some() && right.is_some() && (auto_left || auto_right) {
            let border_box_w = content_w + chrome;
            let free = base[2] - left.unwrap() - right.unwrap() - border_box_w;
            let free = if free.is_finite() { free } else { 0.0 };
            if auto_left && auto_right {
                if free >= 0.0 {
                    margin_left = free / 2.0;
                    margin_right = free / 2.0;
                } else {
                    margin_left = 0.0;
                    margin_right = free;
                }
            } else if auto_left {
                margin_left = free;
            } else {
                margin_right = free;
            }
        }
        if height_css.is_some() && top.is_some() && bottom.is_some() && (auto_top || auto_bottom) {
            let border_box_h = content_h + chrome_v;
            let free = base[3] - top.unwrap() - bottom.unwrap() - border_box_h;
            let free = if free.is_finite() { free } else { 0.0 };
            if auto_top && auto_bottom {
                if free >= 0.0 {
                    margin_top = free / 2.0;
                    margin_bottom = free / 2.0;
                } else {
                    margin_top = 0.0;
                    margin_bottom = free;
                }
            } else if auto_top {
                margin_top = free;
            } else {
                margin_bottom = free;
            }
        }
        let border_x = match (left, right) {
            (Some(value), _) => base[0] + value + margin_left,
            (None, Some(value)) => base[0] + base[2] - value - margin_right - (content_w + chrome),
            _ => base[0] + margin_left,
        };
        let mut border_y = match (top, bottom) {
            (Some(value), _) => base[1] + value + margin_top,
            (None, Some(value)) => base[1] + base[3] - value - margin_bottom - (content_h + chrome_v),
            _ => base[1] + margin_top,
        };
        let forced_h = if height_css.is_some() || (top.is_some() && bottom.is_some()) { Some(content_h) } else { None };
        // 只给 bottom 且高度由内容决定：上面的 border_y 是按 auto=0 算的，直接画会把
        // 元素顶到 bottom 位置，实际盒高再往下长出去（羊了个羊工具栏/卡槽下移、被截断）。
        // 先在临时 y 上跑一遍拿到真实高度，再按底边对齐重排一次。
        if top.is_none() && bottom.is_some() && forced_h.is_none() {
            let probe = self.layout_box_measure(index, border_x, 0.0, base[2], base[3], font, Some(base), Some((content_w, forced_h)), &[]);
            // M1230: 探针高非有限时 bottom 锚点式整体失效；按探针高 0 处理
            // （元素贴底边排），而不是把 NaN/Inf 写进 border_y 毒化整棵盒。
            let probe_h = fin_or(probe.rect[3], 0.0);
            border_y = base[1] + base[3] - bottom.unwrap() - margin_bottom - probe_h;
        }
        self.layout_box(index, border_x, border_y, base[2], base[3], font, Some(base), Some((content_w, forced_h)), &[])
    }
}

#[cfg(test)]
mod audit_inv_tests {
    use super::*;
    use crate::layout::CompiledStyle;
    use serde_json::json;

    // M1230 切片 A：纯标量不变量（无 Engine 依赖）。
    #[test]
    fn nonfinite_lengths_are_rejected_but_finite_ones_survive() {
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert_eq!(fin_opt(Some(bad)), None, "{bad} must be rejected");
            assert_eq!(fin_or(bad, 7.0), 7.0);
        }
        assert_eq!(fin_opt(Some(-12.5)), Some(-12.5), "负 inset/负边距是合法 CSS");
        assert_eq!(fin_opt(None), None);
        assert_eq!(fin_or(3.25, 0.0), 3.25);
    }

    #[test]
    fn sanitize_edges_zeroes_only_nonfinite_sides() {
        let out = sanitize_edges(Edges {
            top: f32::NAN,
            right: -4.0,
            bottom: f32::INFINITY,
            left: 9.0,
        });
        assert_eq!(out.top, 0.0);
        assert_eq!(out.right, -4.0, "负边距保持");
        assert_eq!(out.bottom, 0.0);
        assert_eq!(out.left, 9.0);
        assert!(out.horizontal().is_finite() && out.vertical().is_finite());
    }

    #[test]
    fn coefficient_overflow_stays_nonfinite_through_percent_em_scaling() {
        // 文档化 M1230 修复的系数路径：`1e999%` 的系数经 numparse 为
        // +Inf，Percent 乘 basis 后仍非有限，必须由 fin_opt 在定位点过滤。
        let style = CompiledStyle::from_value(&json!({
            "left": "1e999%", "minWidth": "1e999em", "width": "1e999%"
        }));
        let left = style.left_len(200.0, 16.0);
        assert_eq!(fin_opt(left), None, "left_len={left:?} must be filtered");
        let min_w = style.min_width_len(200.0, 16.0);
        assert_eq!(fin_opt(min_w), None, "min_width_len={min_w:?} must be filtered");
        let width = style.width_len(200.0, 16.0);
        assert_eq!(fin_opt(width), None, "width_len={width:?} must be filtered");
        // 有限百分比不受影响。
        let ok = CompiledStyle::from_value(&json!({ "left": "50%" }));
        assert_eq!(fin_opt(ok.left_len(200.0, 16.0)), Some(100.0));
    }

    // ---- 切片 B：Engine 集成（假源最小实现，节点为块级空节点） ----

    #[derive(Clone, Copy)]
    struct FakeSource<'a> {
        children: &'a [Vec<usize>],
        live: &'a [usize],
        roots: &'a [usize],
        slot_count: usize,
    }

    impl<'a> LayoutSource<'a> for FakeSource<'a> {
        fn slot_count(&self) -> usize { self.slot_count }
        fn live_slots(&self) -> &'a [usize] { self.live }
        fn roots(&self) -> &'a [usize] { self.roots }
        fn children(&self, index: usize) -> &'a [usize] {
            self.children.get(index).map(|v| v.as_slice()).unwrap_or(&[])
        }
        fn parent(&self, _index: usize) -> Option<usize> { None }
        fn lookup_path(&self, _path: &str) -> Option<usize> { None }
        fn style_index(&self, index: usize) -> usize { index }
        fn first_line_style_index(&self, _index: usize) -> Option<usize> { None }
        fn first_line_font_metrics(&self, _index: usize) -> Option<&'a FontMetrics> { None }
        fn text(&self, _index: usize) -> &'a str { "" }
        fn tag(&self, _index: usize) -> &'a str { "div" }
        fn tag_flags(&self, _index: usize) -> u8 { 0 }
        fn intrinsic(&self, _index: usize) -> Option<[f32; 2]> { None }
        fn col_span(&self, _index: usize) -> usize { 1 }
        fn row_span(&self, _index: usize) -> usize { 1 }
        fn transform_containing_block(&self, _index: usize) -> bool { false }
        fn text_metrics(&self, _index: usize) -> Option<&'a TextMetrics> { None }
        fn font_metrics(&self, _index: usize) -> Option<&'a FontMetrics> { None }
        fn inline(&self, _index: usize) -> Option<&'a Vec<InlineEntry>> { None }
    }

    fn test_engine<'a>(source: FakeSource<'a>, styles: &'a [CompiledStyle]) -> Engine<'a, FakeSource<'a>> {
        let n = source.slot_count;
        Engine {
            nodes: source,
            styles,
            padding_boxes: vec![None; n],
            effective_fonts: vec![None; n],
            out: vec![None; n],
            lines_of: LinesOf {
                map: FxHashMap::default(),
                slots: vec![None; n],
                touched: Vec::new(),
                count: 0,
            },
            grid_parents: Vec::new(),
            subgrid_origins: FxHashMap::default(),
            out_of_flow_cache: FxHashMap::default(),
            out_of_flow_cache_fast: vec![0u8; n],
            cache_store_stack: Vec::new(),
            template_preorder_scratch: Vec::new(),
            min_content_width_cache: std::cell::RefCell::new(WidthCache::default()),
            intrinsic_width_cache: std::cell::RefCell::new(WidthCache::default()),
            measure_depth: 0,
            measure_abs_skip: false,
            cache: None,
            padding_touched: Vec::new(),
            out_touched: Vec::new(),
            oof_touched: Vec::new(),
            width_dirty_epochs: vec![0; n],
            viewport_w: 800.0,
            viewport_h: 600.0,
            root_font_size: 16.0,
        }
    }

    fn box_rec(x: f32) -> BoxRecord {
        BoxRecord {
            rect: [x, 0.0, 10.0, 10.0],
            content: [x, 0.0, 10.0, 10.0],
            lines: vec![LineBox { start: 0, end: 1, x, width: 5.0, baseline: 8.0, ..LineBox::default() }],
        }
    }

    #[test]
    fn shift_subtree_rejects_nonfinite_and_skips_cycles_and_diamonds_once() {
        // 环：0 -> 1 -> 0；钻石：2 -> {3,4} -> 5。旧实现环会死循环、
        // 钻石 5 会被平移两次（x+=10 变 20）。
        let children: Vec<Vec<usize>> = vec![
            vec![1],
            vec![0],
            vec![3, 4],
            vec![5],
            vec![5],
            vec![],
            vec![999],
        ];
        let live: Vec<usize> = (0..7).collect();
        let styles: Vec<CompiledStyle> = (0..7)
            .map(|_| CompiledStyle::from_value(&json!({})))
            .collect();
        let source = FakeSource { children: &children, live: &live, roots: &[0], slot_count: 7 };
        let mut engine = test_engine(source, &styles);
        for i in 0..6 {
            engine.out[i] = Some(box_rec(i as f32));
        }
        engine.out[6] = Some(box_rec(60.0));

        // 非有限位移拒绝：整棵不动。
        engine.shift_subtree(2, f32::NAN, 0.0);
        assert_eq!(engine.out[3].as_ref().unwrap().rect[0], 3.0);
        assert_eq!(engine.out[5].as_ref().unwrap().rect[0], 5.0);

        // 钻石：5 只平移一次；越界子节点 999（挂在 6 下，经 2 不可达）不触发。
        engine.shift_subtree(2, 10.0, 0.0);
        assert_eq!(engine.out[2].as_ref().unwrap().rect[0], 2.0, "root 不动");
        assert_eq!(engine.out[3].as_ref().unwrap().rect[0], 13.0);
        assert_eq!(engine.out[4].as_ref().unwrap().rect[0], 14.0);
        assert_eq!(engine.out[5].as_ref().unwrap().rect[0], 15.0, "共享子节点只平移一次");
        // 行盒双写（out.lines + lines_of）都在：此处 out.lines 随矩形同步。
        assert_eq!(engine.out[5].as_ref().unwrap().lines[0].x, 5.0 + 10.0);

        // 环不死循环（测试能返回即证），且成员只移一次。
        engine.shift_subtree(0, 1.0, 0.0);
        assert_eq!(engine.out[0].as_ref().unwrap().rect[0], 0.0);
        assert_eq!(engine.out[1].as_ref().unwrap().rect[0], 2.0);
    }

    #[test]
    fn layout_absolute_survives_nonfinite_base_and_overflow_insets() {
        let children: Vec<Vec<usize>> = vec![vec![]];
        let live = [0usize];
        // 注：minWidth 系数溢出的过滤由标量用例
        // coefficient_overflow_stays_nonfinite_through_percent_em_scaling
        // 覆盖；此处集成用例只放溢出 left，因为 layout_box（scope 外）
        // 会重新解析 min-width 再夹一次，其非有限重夹属下游独立缺陷。
        let styles = [CompiledStyle::from_value(&json!({
            "position": "absolute", "left": "1e999%", "width": "50%",
            "height": "10px"
        }))];
        let source = FakeSource { children: &children, live: &live, roots: &[0], slot_count: 1 };
        let mut engine = test_engine(source, &styles);

        // 非有限包含块 -> 零盒返回，不 panic。
        let laid = engine.layout_absolute(0, [0.0, 0.0, f32::NAN, 100.0], 16.0);
        assert_eq!(laid.rect, [0.0; 4]);
        assert!(laid.rect.iter().all(|v| v.is_finite()));

        // 系数溢出的 left/minWidth 被过滤：按无 inset + 无 min-width 定位，
        // x = base.x + margin.left(0) = 0。rect 宽必须有限——这是定位路径
        // 的硬不变量：非有限 forced 宽不得进入 layout_box（box_model 内部
        // 还会用同一 min-width 再夹一次，但那是下游纵深防御，本文件断言的是
        // 传入前的净化结果）。
        let laid = engine.layout_absolute(0, [0.0, 0.0, 200.0, 100.0], 16.0);
        assert!(laid.rect.iter().all(|v| v.is_finite()), "rect={:?}", laid.rect);
        assert_eq!(laid.rect[0], 0.0);
        assert_eq!(laid.rect[2], 100.0, "50% of 200, overflow left filtered");
    }

    #[test]
    fn layout_absolute_out_of_range_index_is_zero_box() {
        let children: Vec<Vec<usize>> = vec![vec![]];
        let live = [0usize];
        let styles = [CompiledStyle::from_value(&json!({}))];
        let source = FakeSource { children: &children, live: &live, roots: &[0], slot_count: 1 };
        let mut engine = test_engine(source, &styles);
        let laid = engine.layout_absolute(999, [0.0, 0.0, 200.0, 100.0], 16.0);
        assert_eq!(laid.rect, [0.0; 4]);
    }

    // ---- M1431: CSS position: sticky 求解器纯几何单测 ----
    // 坐标系：文档坐标；view 为 scroll=0 时 scrollport 矩形，可见 scrollport
    // = view + scroll。所有期望值均由注释中的手算推导给出。

    fn assert_close(actual: f32, expected: f32, tol: f32, label: &str) {
        assert!(actual.is_finite(), "{label}: {actual} must be finite");
        assert!(
            (actual - expected).abs() <= tol,
            "{label}: got {actual}, want {expected} ±{tol}"
        );
    }

    #[test]
    fn sticky_top_sticks_after_scroll_passes_threshold() {
        // view=(0,0,800,600)，cb=(0,0,800,2000)，盒子 static=(100,100,200,50)，
        // top:20，scroll_y=150：可见 scrollport 顶部 = view_y+scroll_y = 150，
        // sticky 顶边 = 150+20 = 170 > 静态顶边 100 ⇒ 下推 70，y = 170。
        let insets = StickyInsets { top: Some(20.0), right: None, bottom: None, left: None };
        let (x, y) = resolve_sticky_position(
            100.0, 100.0, 200.0, 50.0,
            0.0, 150.0,
            0.0, 0.0, 800.0, 2000.0,
            0.0, 0.0, 800.0, 600.0,
            &insets,
        );
        assert_eq!((x, y), (100.0, 170.0));
        // 视口相对坐标（文档坐标 - scroll_y）= view_y + top = 20。
        assert_eq!(y - 150.0, 20.0);
        // 嵌套滚动容器：view_y=40 ⇒ 可见 scrollport 顶部 40+150=190，
        // sticky 顶边 190+20=210。
        let (_, y2) = resolve_sticky_position(
            100.0, 100.0, 200.0, 50.0,
            0.0, 150.0,
            0.0, 0.0, 800.0, 2000.0,
            0.0, 40.0, 800.0, 600.0,
            &insets,
        );
        assert_eq!(y2, 210.0);
    }

    #[test]
    fn sticky_top_stays_at_static_before_threshold() {
        // 同 test 1 几何；sticky 顶边 = scroll_y + 20，静止顶边 100 ⇒ 阈值 scroll_y=80。
        let insets = StickyInsets { top: Some(20.0), ..Default::default() };
        for scroll_y in [0.0f32, 50.0, 79.5, 80.0] {
            let (x, y) = resolve_sticky_position(
                100.0, 100.0, 200.0, 50.0,
                0.0, scroll_y,
                0.0, 0.0, 800.0, 2000.0,
                0.0, 0.0, 800.0, 600.0,
                &insets,
            );
            assert_eq!((x, y), (100.0, 100.0), "scroll_y={scroll_y} 未过阈值不得提前跳动");
        }
        // 越过阈值 0.5px：sticky 顶边 = 80.5+20 = 100.5。
        let (_, y) = resolve_sticky_position(
            100.0, 100.0, 200.0, 50.0,
            0.0, 80.5,
            0.0, 0.0, 800.0, 2000.0,
            0.0, 0.0, 800.0, 600.0,
            &insets,
        );
        assert_eq!(y, 100.5);
    }

    #[test]
    fn sticky_top_stops_at_containing_block_bottom() {
        // view=(0,0,800,400)，cb=(0,100,800,500) ⇒ 包含块底边 = 600；
        // 盒子 static=(50,120,200,60)，top:20。父级底边最多允许下移
        // max_forward = 600 - (120+60) = 420。
        let insets = StickyInsets { top: Some(20.0), ..Default::default() };
        let call = |scroll_y: f32| {
            resolve_sticky_position(
                50.0, 120.0, 200.0, 60.0,
                0.0, scroll_y,
                0.0, 100.0, 800.0, 500.0,
                0.0, 0.0, 800.0, 400.0,
                &insets,
            )
        };
        // scroll_y=500：sticky 顶边 520 ⇒ 期望位移 400 ≤ 420，仍吸顶 y=520。
        assert_eq!(call(500.0), (50.0, 520.0));
        // scroll_y=560：sticky 顶边 580 ⇒ 期望位移 460 > 420，被父级底边夹住：
        // y = cb_y + cb_h - height = 100 + 500 - 60 = 540，盒子底边 = 600。
        let (_, y) = call(560.0);
        assert_eq!(y, 540.0);
        assert_eq!(y, 100.0 + 500.0 - 60.0);
        assert_eq!(y + 60.0, 600.0, "盒子底边贴住包含块底边，不溢出父级");
        assert!(y < 560.0 + 20.0, "父级到底后不再吸顶，随父级滚走");
        // 继续滚动仍钉在 y=540，绝不越过 600。
        assert_eq!(call(700.0), (50.0, 540.0));
    }

    #[test]
    fn sticky_bottom_symmetric_to_top() {
        // view=(0,0,800,400)，cb=(0,0,800,2000)，盒子 static=(50,300,200,50)，
        // bottom:20。sticky 底边 = view_y + scroll_y + 400 - 20 = scroll_y + 380。
        let insets = StickyInsets { bottom: Some(20.0), ..Default::default() };
        let call = |scroll_y: f32| {
            resolve_sticky_position(
                50.0, 300.0, 200.0, 50.0,
                0.0, scroll_y,
                0.0, 0.0, 800.0, 2000.0,
                0.0, 0.0, 800.0, 400.0,
                &insets,
            )
        };
        // scroll_y=0：sticky 底边 380，盒子底边 350 ≤ 380 ⇒ 停在静态 y=300。
        assert_eq!(call(0.0), (50.0, 300.0));
        // scroll_y=-60（视口上移 60）：sticky 底边 320，盒子底 350 > 320 ⇒
        // 上拉 30：y = 320 - 50 = 270，盒子底边 = -60 + 400 - 20 = 320。
        let (_, y) = call(-60.0);
        assert_eq!(y, 270.0);
        assert_eq!(y + 50.0, -60.0 + 400.0 - 20.0);
        // scroll_y=40：sticky 底边 420，350 ≤ 420 ⇒ 不影响，仍 y=300。
        assert_eq!(call(40.0), (50.0, 300.0));
    }

    #[test]
    fn sticky_left_horizontal() {
        // view=(0,0,800,600)，cb=(0,0,2000,600)，盒子 static=(100,50,80,40)，
        // left:20，scroll_x=130：可见 scrollport 左 = 130，sticky 左 = 150 > 100
        // ⇒ 右推 50，x=150；y 轴全 auto 保持 50。
        let insets = StickyInsets { left: Some(20.0), ..Default::default() };
        let call = |scroll_x: f32| {
            resolve_sticky_position(
                100.0, 50.0, 80.0, 40.0,
                scroll_x, 0.0,
                0.0, 0.0, 2000.0, 600.0,
                0.0, 0.0, 800.0, 600.0,
                &insets,
            )
        };
        assert_eq!(call(0.0), (100.0, 50.0));
        assert_eq!(call(130.0), (150.0, 50.0));
        assert_eq!(call(130.0).0 - 130.0, 20.0, "视口相对 x = view_x + left");
    }

    #[test]
    fn sticky_right_symmetric_to_left() {
        // view=(0,0,800,600)，cb=(0,0,2000,600)，盒子 static=(650,50,80,40)，
        // right:20。sticky 右 = view_x + scroll_x + 800 - 20 = scroll_x + 780。
        let insets = StickyInsets { right: Some(20.0), ..Default::default() };
        let call = |scroll_x: f32| {
            resolve_sticky_position(
                650.0, 50.0, 80.0, 40.0,
                scroll_x, 0.0,
                0.0, 0.0, 2000.0, 600.0,
                0.0, 0.0, 800.0, 600.0,
                &insets,
            )
        };
        // scroll_x=0：盒子右 730 ≤ 780 ⇒ 静态 x=650。
        assert_eq!(call(0.0), (650.0, 50.0));
        // scroll_x=-60：sticky 右 = 720，盒子右 730 > 720 ⇒ 左拉 10，x=640。
        let (x, y) = call(-60.0);
        assert_eq!((x, y), (640.0, 50.0));
        assert_eq!(x + 80.0, -60.0 + 800.0 - 20.0);
        // scroll_x=50：sticky 右 = 830 ⇒ 静态不动。
        assert_eq!(call(50.0), (650.0, 50.0));
    }

    #[test]
    fn sticky_both_top_and_bottom_normal_height() {
        // view=(0,0,800,300)，cb=(0,0,800,3000)，盒子 static=(0,100,100,40)，
        // top:10 bottom:20。sticky rect = [scroll_y+10, scroll_y+280]，高 270 ≥ 40
        // 无需松弛。
        let insets = StickyInsets { top: Some(10.0), bottom: Some(20.0), ..Default::default() };
        let call = |scroll_y: f32| {
            resolve_sticky_position(
                0.0, 100.0, 100.0, 40.0,
                0.0, scroll_y,
                0.0, 0.0, 800.0, 3000.0,
                0.0, 0.0, 800.0, 300.0,
                &insets,
            )
        };
        // scroll_y=0：sticky rect [10,280]，盒子 [100,140] 在内 ⇒ y=100。
        assert_eq!(call(0.0).1, 100.0);
        // scroll_y=150：sticky rect [160,430]，顶边 100 < 160 ⇒ 下推到 160
        // （底边 200 ≤ 430，底 inset 不触发）。
        assert_eq!(call(150.0).1, 160.0);
        // scroll_y=-180：sticky rect [-170,100]，顶边满足（100 ≥ -170），
        // 底边 140 > 100 ⇒ 上拉 40 ⇒ y=60（包含块顶边 0 允许上移 100），
        // 盒子底边 100 = scroll_y+300-20。
        let y = call(-180.0).1;
        assert_eq!(y, 60.0);
        assert_eq!(y + 40.0, -180.0 + 300.0 - 20.0);
    }

    #[test]
    fn sticky_taller_than_scrollport_relaxes_end_inset_negative() {
        // viewport 高 100，盒子高 200（大于 scrollport）。
        // CSS Position 3 §3.4 示例：scrollport 300 高、top:20 时 sticky rect
        // 280 高；scrollport 仅 100 高时有效 bottom inset 变成 0-120 = -120，
        // sticky rect 变为 [scroll_y+20, scroll_y+220]（高 200，恰好容纳盒子）。
        let view = |scroll_y: f32, static_y: f32, insets: &StickyInsets| {
            resolve_sticky_position(
                0.0, static_y, 100.0, 200.0,
                0.0, scroll_y,
                0.0, 0.0, 800.0, 3000.0,
                0.0, 0.0, 800.0, 100.0,
                insets,
            )
        };
        // 子例 A：仅 top:20（bottom auto=0），scroll_y=0，static_y=0。
        // sticky_start=20，sticky_end 初始=100；短 120 ⇒ 有效 bottom=-120，
        // sticky_end=220；顶边 0<20 ⇒ y=20，盒子底边 220。
        let a = StickyInsets { top: Some(20.0), ..Default::default() };
        let (_, y) = view(0.0, 0.0, &a);
        assert_eq!(y, 20.0);
        assert_eq!(100.0 - (y + 200.0), -120.0, "有效 bottom inset = -120");
        // 子例 B：top:0 bottom:0，scroll_y=30，static_y=50。
        // sticky rect 初始 [30,130] 高 100 < 200 ⇒ 有效 bottom=-100，
        // sticky rect [30,230]；顶边 50 ≥ 30，底边 250 > 230 ⇒ 上拉 20 ⇒ y=30，
        // 相对视口底 130 的底 inset = 130-230 = -100。
        let b = StickyInsets { top: Some(0.0), bottom: Some(0.0), ..Default::default() };
        let (_, y) = view(30.0, 50.0, &b);
        assert_eq!(y, 30.0);
        assert_eq!((30.0 + 100.0) - (y + 200.0), -100.0, "top:0 bottom:0 有效 bottom = -100");
        // 子例 C：top:20 bottom:20，scroll_y=40。
        // sticky_start = 40+20 = 60；sticky_end 初始 = 140-20 = 120；短 140 ⇒
        // 有效 bottom = 20-140 = -120，sticky_end = 60+200 = 260。
        // 起点侧优先：static_y=0（顶边 0<60 下推）与 static_y=100（底边
        // 300>260 上拉）最终都钉在 y=60，底边 260。
        let c = StickyInsets { top: Some(20.0), bottom: Some(20.0), ..Default::default() };
        assert_eq!(view(40.0, 0.0, &c).1, 60.0);
        assert_eq!(view(40.0, 100.0, &c).1, 60.0);
        let y = view(40.0, 0.0, &c).1;
        assert_eq!((40.0 + 100.0) - (y + 200.0), -120.0, "top:20 bottom:20 有效 bottom = -120，起点侧胜出");
        // 子例 D：top:0 bottom:0，scroll_y=0，static_y=500 远在下方 ⇒ 上拉到 y=0。
        assert_eq!(view(0.0, 500.0, &b).1, 0.0);
    }

    #[test]
    fn sticky_horizontal_rtl_and_overflow_finite_bounded() {
        // RTL 常见 scrollLeft < 0：view=(0,0,400,600)，cb=(0,0,1000,600)，
        // 盒子 static=(300,10,80,40)，仅 right:16（RTL 的 inline-start 侧）。
        // visible 视口 x = [-300, 100]；sticky 右 = 100-16 = 84；盒子右 380 > 84
        // ⇒ 左拉 296；包含块起点限制 max_backward = 0-300 = -300，-296 允许
        // ⇒ x = 300-296 = 4，盒子 [4,84] 落在包含块内，有限有界。
        let insets = StickyInsets { right: Some(16.0), ..Default::default() };
        let (x, y) = resolve_sticky_position(
            300.0, 10.0, 80.0, 40.0,
            -300.0, 0.0,
            0.0, 0.0, 1000.0, 600.0,
            0.0, 0.0, 400.0, 600.0,
            &insets,
        );
        assert_eq!((x, y), (4.0, 10.0));
        assert!(x >= 0.0 && x + 80.0 <= 1000.0);

        // 溢出/极端输入：有限超大值与非有限值都产生有限且有界输出。
        let bound = 8.0 * 1.0e30_f32;
        let extremes: [f32; 8] = [0.0, 1.0e35, -1.0e35, f32::MAX, f32::MIN, f32::NAN, f32::INFINITY, f32::NEG_INFINITY];
        let insets_both = StickyInsets { top: Some(10.0), right: Some(1.0e35), bottom: Some(-1.0e35), left: Some(1.0e35) };
        for &v in &extremes {
            let (x, y) = resolve_sticky_position(v, -v, v.abs(), v, v, -v, v, v, v, v, -v, v, v, v, &insets_both);
            assert!(x.is_finite() && y.is_finite(), "({x}, {y}) must be finite for {v}");
            assert!(x.abs() <= bound && y.abs() <= bound, "({x}, {y}) must be bounded for {v}");
        }
    }

    #[test]
    fn sticky_auto_insets_keep_static_position() {
        // 四边全 auto ⇒ 任何轴都不产生偏移，停在静态位置，哪怕静态盒在视口
        // 之外、滚动偏移极大、包含块为 0。
        let insets = StickyInsets { top: None, right: None, bottom: None, left: None };
        assert_eq!(insets, StickyInsets::default());
        let (x, y) = resolve_sticky_position(
            123.5, 456.25, 80.0, 40.0,
            9999.0, 9999.0,
            0.0, 0.0, 0.0, 0.0,
            0.0, 0.0, 100.0, 100.0,
            &insets,
        );
        assert_eq!((x, y), (123.5, 456.25));
        let (x, y) = resolve_sticky_position(
            123.5, 456.25, 80.0, 40.0,
            -500.0, -500.0,
            10.0, 10.0, 50.0, 50.0,
            0.0, 0.0, 800.0, 600.0,
            &insets,
        );
        assert_eq!((x, y), (123.5, 456.25));
    }

    #[test]
    fn sticky_negative_scroll_overscroll_no_wrong_direction_jump() {
        // 橡皮筋 overscroll（scroll_y < 0）按真实 scrollport 文档位置计算。
        let top_insets = StickyInsets { top: Some(20.0), ..Default::default() };
        for scroll_y in [-400.0f32, -200.0, -50.0, -0.5, 0.0, 50.0, 80.0] {
            let (_, y) = resolve_sticky_position(
                100.0, 100.0, 200.0, 50.0,
                0.0, scroll_y,
                0.0, 0.0, 800.0, 5000.0,
                0.0, 0.0, 800.0, 600.0,
                &top_insets,
            );
            assert_eq!(y, 100.0, "top:20 在 scroll_y={scroll_y} 时不得跳错方向");
        }
        // scroll_y=100：sticky 顶边 = 120 > 100 ⇒ 正确下推到 120。
        let (_, y) = resolve_sticky_position(
            100.0, 100.0, 200.0, 50.0,
            0.0, 100.0,
            0.0, 0.0, 800.0, 5000.0,
            0.0, 0.0, 800.0, 600.0,
            &top_insets,
        );
        assert_eq!(y, 120.0);
        // bottom:20：scroll_y 为负时按视口底边（scroll_y+400-20）同向跟随，
        // 只可能向上拉，不会向下跳。
        let bottom_insets = StickyInsets { bottom: Some(20.0), ..Default::default() };
        let call = |scroll_y: f32| {
            resolve_sticky_position(
                0.0, 200.0, 100.0, 50.0,
                0.0, scroll_y,
                0.0, 0.0, 800.0, 5000.0,
                0.0, 0.0, 800.0, 400.0,
                &bottom_insets,
            )
            .1
        };
        assert_eq!(call(0.0), 200.0);    // sticky 底边 380 ≥ 盒子底 250
        assert_eq!(call(-100.0), 200.0); // sticky 底边 280 ≥ 250
        assert_eq!(call(-200.0), 130.0); // sticky 底边 180，盒子底 250 ⇒ 上拉 70
        assert!(call(-200.0) <= 200.0, "overscroll 不得把 bottom-sticky 盒向下推");
    }

    #[test]
    fn sticky_fractional_px_preserved_within_tolerance() {
        // 小数尺寸/偏移：static=(12.5, 37.25, 50.5, 20.5)，top:13.25，
        // scroll_y=100.13 ⇒ sticky 顶边 = 0 + 100.13 + 13.25 = 113.38；
        // 37.25 < 113.38 ⇒ y = 113.38；x 轴全 auto 精确保留 12.5。
        let insets = StickyInsets { top: Some(13.25), ..Default::default() };
        let (x, y) = resolve_sticky_position(
            12.5, 37.25, 50.5, 20.5,
            0.0, 100.13,
            0.0, 0.0, 1024.5, 4096.75,
            0.0, 0.0, 1024.5, 768.25,
            &insets,
        );
        assert_eq!(x, 12.5);
        assert_close(y, 113.38, 1.0e-4, "fractional sticky y");
        // 未过阈值时精确停在静态小数位置。
        let (x0, y0) = resolve_sticky_position(
            12.5, 37.25, 50.5, 20.5,
            0.0, 0.0,
            0.0, 0.0, 1024.5, 4096.75,
            0.0, 0.0, 1024.5, 768.25,
            &insets,
        );
        assert_eq!((x0, y0), (12.5, 37.25));
        // 部分触发（位移非零但不贴边）：static_y=113.0，scroll_y=100.13，
        // top=13.25 ⇒ sticky 顶边 113.38，位移 0.38，y=113.38；left:7.5、
        // scroll_x=100.0 ⇒ x = 100 + 7.5 = 107.5。
        let mixed = StickyInsets { top: Some(13.25), left: Some(7.5), ..Default::default() };
        let (x1, y1) = resolve_sticky_position(
            12.5, 113.0, 50.5, 20.5,
            100.0, 100.13,
            0.0, 0.0, 1024.5, 4096.75,
            0.0, 0.0, 1024.5, 768.25,
            &mixed,
        );
        assert_eq!(x1, 107.5, "left:7.5 ⇒ x = scroll_x(100.0) + 7.5");
        assert_close(y1, 113.38, 1.0e-4, "fractional partial shift");
    }

    #[test]
    fn sticky_oversized_horizontal_box_bounded() {
        // 盒子宽 500 > 视口宽 300，left:10 right:10，scroll_x=20：
        // visible 视口 x = [20, 320]；sticky_start = 30；sticky_end 初始 = 310；
        // 短 220 ⇒ 有效 right inset = 10-220 = -210，sticky_end = 30+500 = 530。
        // 盒子 static x=100（左满足 100 ≥ 30），右 600 > 530 ⇒ 左拉 70 ⇒ x=30，
        // 盒子 [30,530]；有限且被包含块约束。
        let insets = StickyInsets { left: Some(10.0), right: Some(10.0), ..Default::default() };
        let call = |cb_w: f32| {
            resolve_sticky_position(
                100.0, 50.0, 500.0, 40.0,
                20.0, 0.0,
                0.0, 0.0, cb_w, 600.0,
                0.0, 0.0, 300.0, 600.0,
                &insets,
            )
        };
        let (x, y) = call(2000.0);
        assert_eq!((x, y), (30.0, 50.0));
        assert_eq!(x + 500.0, 30.0 + 500.0);
        assert_eq!(320.0 - (x + 500.0), -210.0, "有效 right inset = -210");
        // 包含块比盒子还窄（400 < 500）时仍有限：max_backward = 0-100 = -100，
        // 位移 -70 合法，盒子不越过包含块起点。
        let (x2, _) = call(400.0);
        assert_eq!(x2, 30.0);
        assert!(x2 >= 0.0 && x2.is_finite());
    }

    #[test]
    fn sticky_zero_height_containing_block_safe() {
        // 退化零高包含块：cb=(0,100,500,0)，盒子 static=(10,100,80,50)。
        // top:20 scroll_y=120：sticky 顶边 140 ⇒ 期望下推 40，但父级底边=顶边=100，
        // max_forward = 100 - 150 = -50 ⇒ 夹到 0，y 停在 100，结果有限。
        let top_insets = StickyInsets { top: Some(20.0), ..Default::default() };
        let (x, y) = resolve_sticky_position(
            10.0, 100.0, 80.0, 50.0,
            0.0, 120.0,
            0.0, 100.0, 500.0, 0.0,
            0.0, 0.0, 500.0, 300.0,
            &top_insets,
        );
        assert_eq!((x, y), (10.0, 100.0));
        assert!(x.is_finite() && y.is_finite());
        // bottom:10、view_h=100、scroll_y=0：sticky 底边 90，盒子底 150 > 90 ⇒
        // 期望上拉 60，但 max_backward = cb_y - static_y = 0 ⇒ 夹到 0，y=100。
        let bottom_insets = StickyInsets { bottom: Some(10.0), ..Default::default() };
        let (_, y) = resolve_sticky_position(
            10.0, 100.0, 80.0, 50.0,
            0.0, 0.0,
            0.0, 100.0, 500.0, 0.0,
            0.0, 0.0, 500.0, 100.0,
            &bottom_insets,
        );
        assert_eq!(y, 100.0);
        // 负高度包含块与负尺寸盒子同样安全（尺寸净化按 0），输出有限。
        let (x, y) = resolve_sticky_position(
            10.0, 100.0, -80.0, -50.0,
            f32::NAN, 5.0,
            0.0, 100.0, 500.0, -10.0,
            0.0, 0.0, 500.0, 300.0,
            &StickyInsets { top: Some(20.0), left: Some(5.0), ..Default::default() },
        );
        assert!(x.is_finite() && y.is_finite());
    }

    #[test]
    fn sticky_nonfinite_inputs_return_finite_fallback() {
        // 全部输入非有限：标量净化按 0、inset 按 auto ⇒ (0, 0)，有限。
        let all_bad = StickyInsets {
            top: Some(f32::NAN),
            right: Some(f32::INFINITY),
            bottom: Some(f32::NEG_INFINITY),
            left: Some(f32::NAN),
        };
        let (x, y) = resolve_sticky_position(
            f32::NAN, f32::NEG_INFINITY, f32::NAN, f32::INFINITY,
            f32::NAN, f32::NAN,
            f32::NAN, f32::NAN, f32::NAN, f32::NAN,
            f32::NAN, f32::NAN, f32::NAN, f32::NAN,
            &all_bad,
        );
        assert_eq!((x, y), (0.0, 0.0));
        assert!(x.is_finite() && y.is_finite());

        // 非有限 top 视同 auto；仅 bottom:20 生效。static_y=100 盒高 30，
        // scroll_y=150、view_h=200 ⇒ sticky 底边 = 150+200-20 = 330，
        // 盒底 130 ≤ 330 ⇒ 停在 100；若 NaN 被误当 0 参与，sticky 顶边 150
        // 会触发下推 50，此断言可区分“按 auto 处理”与“按 0 处理”。
        let bad_top = StickyInsets { top: Some(f32::NAN), bottom: Some(20.0), ..Default::default() };
        let (_, y) = resolve_sticky_position(
            0.0, 100.0, 50.0, 30.0,
            0.0, 150.0,
            0.0, 0.0, 400.0, 1000.0,
            0.0, 0.0, 400.0, 200.0,
            &bad_top,
        );
        assert_eq!(y, 100.0);
        // 仅 top 非有限且 bottom auto ⇒ 该轴两条都视同 auto，零偏移。
        let only_bad_top = StickyInsets { top: Some(f32::NAN), ..Default::default() };
        let (_, y) = resolve_sticky_position(
            0.0, 0.0, 50.0, 30.0,
            0.0, 150.0,
            0.0, 0.0, 400.0, 1000.0,
            0.0, 0.0, 400.0, 200.0,
            &only_bad_top,
        );
        assert_eq!(y, 0.0, "非有限 inset 视同 auto，不产生粘性偏移");
        // 单侧非有限静态坐标：y 净化到 0；x 正常求解（left:5、scroll_x=0）。
        let (x, y) = resolve_sticky_position(
            10.0, f32::NAN, 50.0, 30.0,
            0.0, 0.0,
            0.0, 0.0, 400.0, 1000.0,
            0.0, 0.0, 400.0, 200.0,
            &StickyInsets { left: Some(5.0), ..Default::default() },
        );
        assert_eq!((x, y), (10.0, 0.0));
    }

    #[test]
    fn sticky_parent_start_edges_clamp_bottom_and_right() {
        // 包含块顶边限制：view=(0,0,800,400)，cb=(0,100,800,500)，
        // 盒子 static=(50,120,200,60)，bottom:20，scroll_y=-250：
        // visible 视口 y=[-250,150]；sticky 底边 = 150-20 = 130；盒子底 180 > 130
        // ⇒ 期望上拉 50；max_backward = cb_y - static_y = 100-120 = -20 ⇒
        // 位移夹到 -20：y = 100 = cb_y（盒子顶边停住，不越过父级顶边）。
        let bottom_insets = StickyInsets { bottom: Some(20.0), ..Default::default() };
        let (x, y) = resolve_sticky_position(
            50.0, 120.0, 200.0, 60.0,
            0.0, -250.0,
            0.0, 100.0, 800.0, 500.0,
            0.0, 0.0, 800.0, 400.0,
            &bottom_insets,
        );
        assert_eq!((x, y), (50.0, 100.0));
        assert_eq!(y, 100.0, "盒子顶边贴住包含块顶边 cb_y");

        // 包含块左边限制（right inset 左拉）：view=(0,0,400,600)，
        // cb=(100,0,800,600)，盒子 static=(120,10,60,40)，right:20，
        // scroll_x=-250：visible 视口 x=[-250,150]；sticky 右 = 150-20 = 130；
        // 盒子右 180 > 130 ⇒ 期望左拉 50；max_backward = 100-120 = -20 ⇒
        // 夹到 -20：x = 100 = cb_x。
        let right_insets = StickyInsets { right: Some(20.0), ..Default::default() };
        let (x, y) = resolve_sticky_position(
            120.0, 10.0, 60.0, 40.0,
            -250.0, 0.0,
            100.0, 0.0, 800.0, 600.0,
            0.0, 0.0, 400.0, 600.0,
            &right_insets,
        );
        assert_eq!((x, y), (100.0, 10.0));
        // 无包含块约束（cb_x=0）时同一几何完整左拉 50 ⇒ x=70，证明是父级边界
        // 而非别的原因钳住了位移。
        let (x2, _) = resolve_sticky_position(
            120.0, 10.0, 60.0, 40.0,
            -250.0, 0.0,
            0.0, 0.0, 800.0, 600.0,
            0.0, 0.0, 400.0, 600.0,
            &right_insets,
        );
        assert_eq!(x2, 70.0);
    }

    #[test]
    fn sticky_large_opposing_insets_relax_end_even_when_view_h_taller_than_box() {
        // viewport 高 300 > 盒子高 150，但 top:100 bottom:100 让 sticky rect
        // 只剩 100 高（< 150）：按 §3.4 仍需把终点侧 inset 减小 50。
        // view=(0,0,800,300)，scroll_y=20，static_y=0，cb 足够大。
        // sticky_start = 20+100 = 120；sticky_end 初始 = 320-100 = 220；
        // 高 100 < 150 ⇒ 有效 bottom = 100-50 = 50，sticky_end = 120+150 = 270。
        // 顶边 0 < 120 ⇒ y=120，盒子 [120,270]，相对视口底 320 的底 inset = 50。
        let insets = StickyInsets { top: Some(100.0), bottom: Some(100.0), ..Default::default() };
        let (_, y) = resolve_sticky_position(
            0.0, 0.0, 100.0, 150.0,
            0.0, 20.0,
            0.0, 0.0, 800.0, 3000.0,
            0.0, 0.0, 800.0, 300.0,
            &insets,
        );
        assert_eq!(y, 120.0);
        assert_eq!(y + 150.0, 270.0);
        assert_eq!(320.0 - (y + 150.0), 50.0, "有效 bottom inset 从 100 松弛到 50");
    }
}

#[cfg(test)]
mod m1450_sticky_tree_tests {
    use super::*;

    fn r(x: f32, y: f32, w: f32, h: f32) -> StickyRect {
        StickyRect::new(x, y, w, h)
    }

    fn top(v: f32) -> StickyInsets {
        StickyInsets { top: Some(v), ..Default::default() }
    }

    fn sticky(
        parent: Option<usize>,
        border_box: StickyRect,
        cb: StickyRect,
        view: StickyRect,
        scroll: (f32, f32),
        insets: StickyInsets,
    ) -> StickyTreeInput {
        StickyTreeInput::sticky(parent, border_box, cb, view, StickyOffset::new(scroll.0, scroll.1), insets)
    }

    fn solve_one(row: StickyTreeInput) -> StickyTreeSolution {
        solve_sticky_tree(&[row]).expect("valid single-row sticky tree")
    }

    #[test]
    fn sticky_tree_top_sticks_after_scroll_passes_threshold() {
        let row = sticky(
            None,
            r(100.0, 100.0, 200.0, 50.0),
            r(0.0, 0.0, 800.0, 2000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (0.0, 150.0),
            top(20.0),
        );
        let sol = solve_one(row);
        assert_eq!(sol.sticky_rows.len(), 1);
        assert_eq!(sol.sticky_index, vec![0]);
        let out = sol.sticky_rows[0];
        assert_eq!(out.node_index, 0);
        assert_eq!(out.margin_box, r(100.0, 170.0, 200.0, 50.0));
        assert_eq!(out.constraint_cb_rect, r(0.0, 0.0, 800.0, 2000.0));
        assert_eq!(out.inset_top, Some(20.0));
        assert_eq!((out.inset_right, out.inset_bottom, out.inset_left), (None, None, None));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        assert_eq!(out.subtree_end, 1);
        assert_eq!(sol.node_margin_boxes, vec![r(100.0, 170.0, 200.0, 50.0)]);
        assert_eq!(out.margin_box.y - 150.0, 20.0, "视口相对位置 = 可见 scrollport 顶 + top inset");
    }

    #[test]
    fn sticky_tree_stays_at_static_before_threshold() {
        for scroll_y in [0.0f32, 50.0, 79.5, 80.0] {
            let row = sticky(
                None,
                r(100.0, 100.0, 200.0, 50.0),
                r(0.0, 0.0, 800.0, 2000.0),
                r(0.0, 0.0, 800.0, 600.0),
                (0.0, scroll_y),
                top(20.0),
            );
            let out = solve_one(row).sticky_rows[0];
            assert_eq!(out.margin_box, r(100.0, 100.0, 200.0, 50.0), "scroll_y={scroll_y}");
            assert_eq!(out.flags, STICKY_FLAG_IS_STICKY, "scroll_y={scroll_y} 未过阈值不得提前跳动或置位移位");
        }
        let row = sticky(
            None,
            r(100.0, 100.0, 200.0, 50.0),
            r(0.0, 0.0, 800.0, 2000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (0.0, 80.5),
            top(20.0),
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box.y, 100.5);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
    }

    #[test]
    fn sticky_tree_bottom_inset_sticks() {
        let row_at = |scroll_y: f32| {
            sticky(
                None,
                r(50.0, 300.0, 200.0, 50.0),
                r(0.0, 0.0, 800.0, 2000.0),
                r(0.0, 0.0, 800.0, 400.0),
                (0.0, scroll_y),
                StickyInsets { bottom: Some(20.0), ..Default::default() },
            )
        };
        let at0 = solve_one(row_at(0.0)).sticky_rows[0];
        assert_eq!(at0.margin_box, r(50.0, 300.0, 200.0, 50.0));
        assert_eq!(at0.flags, STICKY_FLAG_IS_STICKY);
        assert_eq!(solve_one(row_at(40.0)).sticky_rows[0].margin_box.y, 300.0);
        // scroll_y=-60：sticky 底边 = -60+400-20 = 320，盒底 350 > 320 ⇒ 上拉 30。
        let pulled = solve_one(row_at(-60.0)).sticky_rows[0];
        assert_eq!(pulled.margin_box, r(50.0, 270.0, 200.0, 50.0));
        assert_eq!(pulled.margin_box.bottom(), -60.0 + 400.0 - 20.0);
        assert_eq!(pulled.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        assert_eq!(pulled.inset_bottom, Some(20.0));
        assert_eq!(pulled.inset_top, None);
    }

    #[test]
    fn sticky_tree_left_horizontal_sticks() {
        let row_at = |scroll_x: f32| {
            sticky(
                None,
                r(100.0, 50.0, 80.0, 40.0),
                r(0.0, 0.0, 2000.0, 600.0),
                r(0.0, 0.0, 800.0, 600.0),
                (scroll_x, 0.0),
                StickyInsets { left: Some(20.0), ..Default::default() },
            )
        };
        let at0 = solve_one(row_at(0.0)).sticky_rows[0];
        assert_eq!(at0.margin_box, r(100.0, 50.0, 80.0, 40.0));
        assert_eq!(at0.flags, STICKY_FLAG_IS_STICKY);
        let shifted = solve_one(row_at(130.0)).sticky_rows[0];
        assert_eq!(shifted.margin_box, r(150.0, 50.0, 80.0, 40.0));
        assert_eq!(shifted.margin_box.x - 130.0, 20.0, "视口相对 x = view_x + left");
        assert_eq!(shifted.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_X);
        assert_eq!((shifted.inset_left, shifted.inset_right), (Some(20.0), None));
    }

    #[test]
    fn sticky_tree_right_horizontal_sticks() {
        let row_at = |scroll_x: f32| {
            sticky(
                None,
                r(650.0, 50.0, 80.0, 40.0),
                r(0.0, 0.0, 2000.0, 600.0),
                r(0.0, 0.0, 800.0, 600.0),
                (scroll_x, 0.0),
                StickyInsets { right: Some(20.0), ..Default::default() },
            )
        };
        assert_eq!(solve_one(row_at(0.0)).sticky_rows[0].margin_box, r(650.0, 50.0, 80.0, 40.0));
        let pulled = solve_one(row_at(-60.0)).sticky_rows[0];
        assert_eq!(pulled.margin_box, r(640.0, 50.0, 80.0, 40.0));
        assert_eq!(pulled.margin_box.right(), -60.0 + 800.0 - 20.0);
        assert_eq!(pulled.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_X);
        assert_eq!(pulled.inset_right, Some(20.0));
        assert_eq!(solve_one(row_at(50.0)).sticky_rows[0].margin_box.x, 650.0);
    }

    #[test]
    fn sticky_tree_two_axis_sticky_shifts_both_axes() {
        let row = sticky(
            None,
            r(100.0, 100.0, 200.0, 50.0),
            r(0.0, 0.0, 2000.0, 3000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (130.0, 150.0),
            StickyInsets { top: Some(20.0), left: Some(20.0), ..Default::default() },
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box, r(150.0, 170.0, 200.0, 50.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_X | STICKY_FLAG_SHIFTED_Y);
        assert_eq!((out.inset_top, out.inset_left), (Some(20.0), Some(20.0)));
        assert_eq!((out.inset_right, out.inset_bottom), (None, None));
    }

    #[test]
    fn sticky_tree_auto_insets_never_shift_that_axis() {
        // 仅 top:20：scroll_x 再大也不得横向偏移（横轴 left/right 都 auto）。
        let row = sticky(
            None,
            r(100.0, 100.0, 200.0, 50.0),
            r(0.0, 0.0, 2000.0, 3000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (500.0, 150.0),
            top(20.0),
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box, r(100.0, 170.0, 200.0, 50.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        // 四边全 auto：sticky 标记保留但两轴都停在静态位置。
        let no_insets = sticky(
            None,
            r(100.0, 100.0, 200.0, 50.0),
            r(0.0, 0.0, 2000.0, 3000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (500.0, 150.0),
            StickyInsets::default(),
        );
        let out = solve_one(no_insets).sticky_rows[0];
        assert_eq!(out.margin_box, r(100.0, 100.0, 200.0, 50.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY);
    }

    #[test]
    fn sticky_tree_cb_bottom_clamping_header_in_section() {
        // section at y=500..800 (content box h=300)，header 高 40，top:0。
        let row_at = |scroll_y: f32| {
            sticky(
                None,
                r(0.0, 500.0, 800.0, 40.0),
                r(0.0, 500.0, 800.0, 300.0),
                r(0.0, 0.0, 800.0, 600.0),
                (0.0, scroll_y),
                top(0.0),
            )
        };
        // scroll 0 / 480：未超过 section 顶（500），停在静态位。
        assert_eq!(solve_one(row_at(0.0)).sticky_rows[0].margin_box.y, 500.0);
        assert_eq!(solve_one(row_at(480.0)).sticky_rows[0].margin_box.y, 500.0);
        // scroll 520：吸在 scrollport 顶（y=520），section 允许下移余量 260 足够。
        let at520 = solve_one(row_at(520.0)).sticky_rows[0];
        assert_eq!(at520.margin_box.y, 520.0);
        assert_eq!(at520.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        // scroll 760：恰好贴住 section 底（800），未钳制。
        let at760 = solve_one(row_at(760.0)).sticky_rows[0];
        assert_eq!(at760.margin_box.y, 760.0);
        assert_eq!(at760.margin_box.bottom(), 800.0);
        assert_eq!(at760.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        // scroll 800：请求下移 300 > 余量 260 ⇒ 钳在 y=760，盒底 = section 底 800。
        let at800 = solve_one(row_at(800.0)).sticky_rows[0];
        assert_eq!(at800.margin_box.y, 760.0);
        assert_eq!(at800.margin_box.bottom(), 800.0);
        assert_eq!(at800.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y | STICKY_FLAG_CLAMPED_BOTTOM);
        // scroll 900：section 顶已滚出 400px，header 随 section 底走（不再吸顶）。
        let at900 = solve_one(row_at(900.0)).sticky_rows[0];
        assert_eq!(at900.margin_box.y, 760.0);
        assert_eq!(at900.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y | STICKY_FLAG_CLAMPED_BOTTOM);
        assert!(at900.margin_box.y < 900.0, "父级到底后不再跟随 scrollport 顶");
    }

    #[test]
    fn sticky_tree_cb_top_clamps_bottom_sticky_box() {
        let insets = StickyInsets { bottom: Some(20.0), ..Default::default() };
        // cb 顶在 y=100：请求上拉 50，但盒子顶只能到 cb 顶（位移 -20）。
        let clamped = sticky(
            None,
            r(50.0, 120.0, 200.0, 60.0),
            r(0.0, 100.0, 800.0, 500.0),
            r(0.0, 0.0, 800.0, 400.0),
            (0.0, -250.0),
            insets,
        );
        let out = solve_one(clamped).sticky_rows[0];
        assert_eq!(out.margin_box, r(50.0, 100.0, 200.0, 60.0));
        assert_eq!(out.margin_box.y, 100.0, "盒子顶边贴住包含块顶边 cb.y");
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y | STICKY_FLAG_CLAMPED_TOP);
        // 同盒但 cb 顶在 y=0：-50 位移完整生效（y=70），无钳制。
        let free = sticky(
            None,
            r(50.0, 120.0, 200.0, 60.0),
            r(0.0, 0.0, 800.0, 500.0),
            r(0.0, 0.0, 800.0, 400.0),
            (0.0, -250.0),
            insets,
        );
        let out = solve_one(free).sticky_rows[0];
        assert_eq!(out.margin_box, r(50.0, 70.0, 200.0, 60.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
    }

    #[test]
    fn sticky_tree_cb_left_and_right_clamp_horizontal_sticky() {
        // right:20，scroll_x=-250 ⇒ 请求左拉 50；cb.x=100 只允许 -20 ⇒ x=100。
        let right_insets = StickyInsets { right: Some(20.0), ..Default::default() };
        let clamped = sticky(
            None,
            r(120.0, 10.0, 60.0, 40.0),
            r(100.0, 0.0, 800.0, 600.0),
            r(0.0, 0.0, 400.0, 600.0),
            (-250.0, 0.0),
            right_insets,
        );
        let out = solve_one(clamped).sticky_rows[0];
        assert_eq!(out.margin_box, r(100.0, 10.0, 60.0, 40.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_X | STICKY_FLAG_CLAMPED_LEFT);
        // cb.x=0 时同几何完整左拉 50 ⇒ x=70，证明是 cb 左边界钳住。
        let free = sticky(
            None,
            r(120.0, 10.0, 60.0, 40.0),
            r(0.0, 0.0, 800.0, 600.0),
            r(0.0, 0.0, 400.0, 600.0),
            (-250.0, 0.0),
            right_insets,
        );
        let out = solve_one(free).sticky_rows[0];
        assert_eq!(out.margin_box.x, 70.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_X);

        // left:20，scroll_x=550 ⇒ 请求右推 70；cb 右边 600 只允许 20 ⇒ x=520。
        let left_insets = StickyInsets { left: Some(20.0), ..Default::default() };
        let clamped = sticky(
            None,
            r(500.0, 10.0, 80.0, 40.0),
            r(0.0, 0.0, 600.0, 600.0),
            r(0.0, 0.0, 400.0, 600.0),
            (550.0, 0.0),
            left_insets,
        );
        let out = solve_one(clamped).sticky_rows[0];
        assert_eq!(out.margin_box, r(520.0, 10.0, 80.0, 40.0));
        assert_eq!(out.margin_box.right(), 600.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_X | STICKY_FLAG_CLAMPED_RIGHT);
    }

    #[test]
    fn sticky_tree_box_taller_than_cb_and_zero_height_cb_stay_finite() {
        // 盒高 60 > cb 高 30：向下请求 20 但余量 max_forward=0 ⇒ 不反向、不推更远，
        // y 保持 120，CLAMPED_BOTTOM 置位，位移 0 故 SHIFTED_Y 不置位。
        let tall = sticky(
            None,
            r(0.0, 120.0, 80.0, 60.0),
            r(0.0, 100.0, 800.0, 30.0),
            r(0.0, 0.0, 800.0, 300.0),
            (0.0, 120.0),
            top(20.0),
        );
        let out = solve_one(tall).sticky_rows[0];
        assert_eq!(out.margin_box, r(0.0, 120.0, 80.0, 60.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_CLAMPED_BOTTOM);
        assert_eq!(out.margin_box.y + out.margin_box.h, 180.0, "盒子停留静态溢出位");

        // 零高 cb：top 方向可用空间 = 100-150 = -50 → 夹 0，y 停在 100。
        let zero_h = sticky(
            None,
            r(10.0, 100.0, 80.0, 50.0),
            r(0.0, 100.0, 500.0, 0.0),
            r(0.0, 0.0, 500.0, 300.0),
            (0.0, 120.0),
            top(20.0),
        );
        let out = solve_one(zero_h).sticky_rows[0];
        assert_eq!(out.margin_box, r(10.0, 100.0, 80.0, 50.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_CLAMPED_BOTTOM);

        // 零高 cb + bottom:10：请求上拉 60 但 max_backward=0 ⇒ 夹 0，y 停在 100。
        let bottom_insets = StickyInsets { bottom: Some(10.0), ..Default::default() };
        let zero_h_bottom = sticky(
            None,
            r(10.0, 100.0, 80.0, 50.0),
            r(0.0, 100.0, 500.0, 0.0),
            r(0.0, 0.0, 500.0, 100.0),
            (0.0, 0.0),
            bottom_insets,
        );
        let out = solve_one(zero_h_bottom).sticky_rows[0];
        assert_eq!(out.margin_box.y, 100.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_CLAMPED_TOP);
    }

    #[test]
    fn sticky_tree_box_taller_than_scrollport_relaxes_end_inset() {
        // viewport 高 100、盒高 200、top:20 bottom:20、scroll_y=40：
        // sticky_start=60，sticky_end 初始 120 短 80 ⇒ 有效 bottom=20-140=-120，
        // sticky_end=260；static_y=0<60 ⇒ 下推 60 → y=60（盒底 260）。
        let insets = StickyInsets { top: Some(20.0), bottom: Some(20.0), ..Default::default() };
        let above = sticky(
            None,
            r(0.0, 0.0, 100.0, 200.0),
            r(0.0, 0.0, 800.0, 3000.0),
            r(0.0, 0.0, 800.0, 100.0),
            (0.0, 40.0),
            insets,
        );
        let out = solve_one(above).sticky_rows[0];
        assert_eq!(out.margin_box.y, 60.0);
        assert_eq!(out.margin_box.bottom(), 260.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        // static_y=100：顶边满足（100>=60），底边 300>260 ⇒ 上拉 40，同样钉在 y=60。
        let below = sticky(
            None,
            r(0.0, 100.0, 100.0, 200.0),
            r(0.0, 0.0, 800.0, 3000.0),
            r(0.0, 0.0, 800.0, 100.0),
            (0.0, 40.0),
            insets,
        );
        let out = solve_one(below).sticky_rows[0];
        assert_eq!(out.margin_box.y, 60.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
    }

    #[test]
    fn sticky_tree_nested_scroll_containers_use_innermost_scrollport() {
        // 内层滚动容器位于文档 y=300、高 200；内部内容高 1000；内层只滚了 50。
        let insets = top(10.0);
        let inner = sticky(
            None,
            r(0.0, 300.0, 400.0, 40.0),
            r(0.0, 300.0, 400.0, 1000.0),
            r(0.0, 300.0, 400.0, 200.0),
            (0.0, 50.0),
            insets,
        );
        let out = solve_one(inner).sticky_rows[0];
        // 可见内层 scrollport 顶 = 300+50=350，sticky 顶 = 360。
        assert_eq!(out.margin_box.y, 360.0);
        assert_eq!(out.margin_box.y - 300.0, 60.0, "相对 scrollport(0) 偏移 = 内层 scroll 50 + top 10");
        assert_eq!(out.margin_box.y - 350.0, 10.0, "相对可见 scrollport 顶部 = top inset");
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);

        // 外层再滚 100：内层容器整体在文档坐标上移 100（static/cb/scrollport 同步平移），
        // 内层 scroll_offset 仍 50。sticky 随内层容器一起上移，相对内层 scrollport 不变；
        // 若误把外层 100 叠加进 scroll_offset，此处会得到 360 而非 260。
        let outer = sticky(
            None,
            r(0.0, 200.0, 400.0, 40.0),
            r(0.0, 200.0, 400.0, 1000.0),
            r(0.0, 200.0, 400.0, 200.0),
            (0.0, 50.0),
            insets,
        );
        let out = solve_one(outer).sticky_rows[0];
        assert_eq!(out.margin_box.y, 260.0);
        assert_eq!(out.margin_box.y - 200.0, 60.0, "外层滚动不改变内层 sticky 相对位置");
        assert_eq!(out.margin_box.y - 250.0, 10.0);
    }

    #[test]
    fn sticky_tree_non_sticky_rows_pass_through_with_minus_one_index() {
        let rows = vec![
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 800.0, 1000.0)),
            sticky(
                Some(0),
                r(0.0, 100.0, 800.0, 50.0),
                r(0.0, 0.0, 800.0, 1000.0),
                r(0.0, 0.0, 800.0, 600.0),
                (0.0, 150.0),
                top(20.0),
            ),
            StickyTreeInput::non_sticky(Some(0), r(10.0, 200.0, 300.0, 40.0)),
        ];
        let sol = solve_sticky_tree(&rows).unwrap();
        assert_eq!(sol.sticky_index, vec![-1, 0, -1]);
        assert_eq!(sol.sticky_rows.len(), 1);
        assert_eq!(sol.sticky_rows[0].node_index, 1);
        assert_eq!(sol.sticky_rows[0].margin_box, r(0.0, 170.0, 800.0, 50.0));
        assert_eq!(sol.sticky_rows[0].subtree_end, 2);
        assert_eq!(
            sol.node_margin_boxes,
            vec![r(0.0, 0.0, 800.0, 1000.0), r(0.0, 170.0, 800.0, 50.0), r(10.0, 200.0, 300.0, 40.0)]
        );
        assert!(sol.sticky_row(0).is_none());
        assert_eq!(sol.sticky_row(1), Some(&sol.sticky_rows[0]));
        assert!(sol.sticky_row(2).is_none());
        assert!(sol.sticky_row(99).is_none());
    }

    #[test]
    fn sticky_tree_multiple_roots_forest_subtree_ranges() {
        let rows = vec![
            sticky(
                None,
                r(0.0, 0.0, 800.0, 40.0),
                r(0.0, 0.0, 800.0, 2000.0),
                r(0.0, 0.0, 800.0, 600.0),
                (0.0, 150.0),
                top(0.0),
            ),
            StickyTreeInput::non_sticky(Some(0), r(0.0, 40.0, 800.0, 100.0)),
            sticky(
                None,
                r(0.0, 0.0, 800.0, 40.0),
                r(0.0, 0.0, 800.0, 2000.0),
                r(0.0, 0.0, 800.0, 600.0),
                (0.0, 150.0),
                top(10.0),
            ),
            StickyTreeInput::non_sticky(Some(2), r(0.0, 40.0, 800.0, 100.0)),
        ];
        let sol = solve_sticky_tree(&rows).unwrap();
        assert_eq!(sol.sticky_index, vec![0, -1, 1, -1]);
        assert_eq!(sol.sticky_rows.iter().map(|row| row.node_index).collect::<Vec<_>>(), vec![0, 2]);
        assert_eq!(sol.sticky_rows.iter().map(|row| row.subtree_end).collect::<Vec<_>>(), vec![2, 4]);
        assert_eq!(sol.sticky_rows[0].margin_box.y, 150.0);
        assert_eq!(sol.sticky_rows[1].margin_box.y, 160.0);
    }

    #[test]
    fn sticky_tree_parent_out_of_range_returns_err() {
        let rows = vec![
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(Some(5), r(0.0, 0.0, 10.0, 10.0)),
        ];
        assert_eq!(solve_sticky_tree(&rows), Err(StickyError::ParentOutOfRange { node_index: 1, parent_index: 5 }));
        // rows.len() 边界：parent == len 同样越界。
        let rows = vec![StickyTreeInput::non_sticky(Some(1), r(0.0, 0.0, 10.0, 10.0))];
        assert_eq!(solve_sticky_tree(&rows), Err(StickyError::ParentOutOfRange { node_index: 0, parent_index: 1 }));
    }

    #[test]
    fn sticky_tree_parent_not_before_child_and_cycles_return_err() {
        let self_parent = vec![StickyTreeInput::non_sticky(Some(0), r(0.0, 0.0, 10.0, 10.0))];
        assert_eq!(
            solve_sticky_tree(&self_parent),
            Err(StickyError::ParentNotBeforeChild { node_index: 0, parent_index: 0 })
        );
        // 2-环：1 的父是 2，2 的父是 1；1 处即触发 parent >= index。
        let two_cycle = vec![
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(Some(2), r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(Some(1), r(0.0, 0.0, 10.0, 10.0)),
        ];
        assert_eq!(
            solve_sticky_tree(&two_cycle),
            Err(StickyError::ParentNotBeforeChild { node_index: 1, parent_index: 2 })
        );
        let forward = vec![
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(Some(2), r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 10.0, 10.0)),
        ];
        assert_eq!(
            solve_sticky_tree(&forward),
            Err(StickyError::ParentNotBeforeChild { node_index: 1, parent_index: 2 })
        );
    }

    #[test]
    fn sticky_tree_non_preorder_parent_returns_err() {
        let sibling_root_first = vec![
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(Some(0), r(0.0, 0.0, 10.0, 10.0)),
        ];
        assert_eq!(
            solve_sticky_tree(&sibling_root_first),
            Err(StickyError::NotPreorder { node_index: 2, parent_index: 0 })
        );
        let reopened_parent = vec![
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(Some(0), r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 10.0, 10.0)),
            StickyTreeInput::non_sticky(Some(0), r(0.0, 0.0, 10.0, 10.0)),
        ];
        assert_eq!(
            solve_sticky_tree(&reopened_parent),
            Err(StickyError::NotPreorder { node_index: 3, parent_index: 0 })
        );
    }

    #[test]
    fn sticky_tree_nonfinite_scroll_offset_rejected() {
        for (sx, sy) in [(f32::NAN, 0.0), (0.0, f32::INFINITY), (f32::NEG_INFINITY, 1.0), (0.0, f32::NAN)] {
            let row = sticky(
                None,
                r(0.0, 0.0, 100.0, 40.0),
                r(0.0, 0.0, 800.0, 2000.0),
                r(0.0, 0.0, 800.0, 600.0),
                (sx, sy),
                top(0.0),
            );
            assert_eq!(
                solve_sticky_tree(&[row]),
                Err(StickyError::NonFiniteScrollOffset { node_index: 0 }),
                "scroll=({sx},{sy})"
            );
        }
        // 非 sticky 行的 scroll_offset 同样属于输入契约。
        let mut non_sticky_row = StickyTreeInput::non_sticky(None, r(0.0, 0.0, 100.0, 40.0));
        non_sticky_row.scroll_offset = StickyOffset::new(0.0, f32::NAN);
        assert_eq!(
            solve_sticky_tree(&[non_sticky_row]),
            Err(StickyError::NonFiniteScrollOffset { node_index: 0 })
        );
        // 第二行非法时报告其行号。
        let ok_row = StickyTreeInput::non_sticky(None, r(0.0, 0.0, 100.0, 40.0));
        let bad_child = sticky(
            Some(0),
            r(0.0, 40.0, 100.0, 40.0),
            r(0.0, 0.0, 800.0, 2000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (f32::INFINITY, 0.0),
            top(0.0),
        );
        assert_eq!(
            solve_sticky_tree(&[ok_row, bad_child]),
            Err(StickyError::NonFiniteScrollOffset { node_index: 1 })
        );
        // 极大但有限的 offset 允许（净化到 ±1e30），结果仍有限。
        let finite_extreme = sticky(
            None,
            r(0.0, 0.0, 100.0, 40.0),
            r(0.0, 0.0, 800.0, 2000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (1.0e35, -1.0e35),
            top(0.0),
        );
        let sol = solve_sticky_tree(&[finite_extreme]).unwrap();
        assert!(sol.sticky_rows[0].margin_box.is_finite());
    }

    #[test]
    fn sticky_tree_subtree_end_preorder_intervals() {
        // 树：0 -> [1 -> [2, 3], 4]，5 -> [6]；前序行号 0..6。
        let parents: [Option<usize>; 7] = [None, Some(0), Some(1), Some(1), Some(0), None, Some(5)];
        let rows: Vec<StickyTreeInput> = parents
            .iter()
            .map(|&parent| {
                sticky(
                    parent,
                    r(0.0, 0.0, 100.0, 40.0),
                    r(0.0, 0.0, 800.0, 2000.0),
                    r(0.0, 0.0, 800.0, 600.0),
                    (0.0, 0.0),
                    StickyInsets::default(),
                )
            })
            .collect();
        let sol = solve_sticky_tree(&rows).unwrap();
        assert_eq!(sol.sticky_index, vec![0, 1, 2, 3, 4, 5, 6]);
        let ends: Vec<u32> = sol.sticky_rows.iter().map(|row| row.subtree_end).collect();
        // 0 子树 [0,5)、1 子树 [1,4)、2 [2,3)、3 [3,4)、4 [4,5)、5 [5,7)、6 [6,7)。
        assert_eq!(ends, vec![5, 4, 3, 4, 5, 7, 7]);
        assert_eq!(
            sol.sticky_rows.iter().map(|row| row.node_index).collect::<Vec<_>>(),
            vec![0, 1, 2, 3, 4, 5, 6]
        );
    }

    #[test]
    fn sticky_tree_margin_box_uses_border_box_plus_margins() {
        let mut row = sticky(
            None,
            r(100.0, 50.0, 200.0, 30.0),
            r(0.0, 0.0, 800.0, 2000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (0.0, 150.0),
            top(20.0),
        );
        row.margins = StickyEdges { top: 5.0, right: 10.0, bottom: 15.0, left: 20.0 };
        assert_eq!(row.margin_box(), r(80.0, 45.0, 230.0, 50.0));
        let out = solve_one(row).sticky_rows[0];
        // sticky 约束作用在 margin box（y=45、高 50）上：sticky 顶 170 ⇒ 下推 125 到 y=170。
        assert_eq!(out.margin_box, r(80.0, 170.0, 230.0, 50.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        // 负 margin 合法：margin box 相对 border box 外扩/收缩。
        let mut neg = sticky(
            None,
            r(100.0, 50.0, 200.0, 30.0),
            r(0.0, 0.0, 800.0, 2000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (0.0, 0.0),
            StickyInsets::default(),
        );
        neg.margins = StickyEdges { top: -5.0, right: 0.0, bottom: 0.0, left: -10.0 };
        assert_eq!(neg.margin_box(), r(110.0, 55.0, 190.0, 25.0));
        let out = solve_one(neg).sticky_rows[0];
        assert_eq!(out.margin_box, r(110.0, 55.0, 190.0, 25.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY);
    }

    #[test]
    fn sticky_tree_auto_side_counts_zero_in_view_rect_and_nonfinite_inset_is_auto() {
        // top auto, bottom:20，scroll_y=100：sticky rect 顶按 0 内缩成 100，
        // 但 top 是 auto 不触发下推；盒底 50 <= sticky_end 480 ⇒ 停在 y=0。
        let bottom_only = StickyInsets { top: None, bottom: Some(20.0), ..Default::default() };
        let row = sticky(
            None,
            r(0.0, 0.0, 100.0, 50.0),
            r(0.0, 0.0, 800.0, 3000.0),
            r(0.0, 0.0, 800.0, 400.0),
            (0.0, 100.0),
            bottom_only,
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box.y, 0.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY);
        assert_eq!(out.inset_top, None);
        assert_eq!(out.inset_bottom, Some(20.0));

        // 同 inset，scroll_y=-40 且盒底 350 > sticky_end 340：bottom 触发上拉 10 ⇒ y=290。
        let row = sticky(
            None,
            r(0.0, 300.0, 100.0, 50.0),
            r(0.0, 0.0, 800.0, 3000.0),
            r(0.0, 0.0, 800.0, 400.0),
            (0.0, -40.0),
            bottom_only,
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box.y, 290.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);

        // 非有限 inset 视同 auto：结果与显式 None 一致，输出 inset 为 None。
        let nonfinite = StickyInsets {
            top: Some(f32::NAN),
            right: Some(f32::INFINITY),
            bottom: Some(20.0),
            left: Some(f32::NEG_INFINITY),
        };
        let row = sticky(
            None,
            r(0.0, 300.0, 100.0, 50.0),
            r(0.0, 0.0, 800.0, 3000.0),
            r(0.0, 0.0, 800.0, 400.0),
            (0.0, -40.0),
            nonfinite,
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box.y, 290.0);
        assert_eq!((out.inset_top, out.inset_right, out.inset_left), (None, None, None));
        assert_eq!(out.inset_bottom, Some(20.0));
    }

    #[test]
    fn sticky_tree_extreme_inputs_stay_finite_and_bounded() {
        let row = StickyTreeInput {
            parent_index: None,
            border_box: r(f32::NAN, f32::INFINITY, f32::NEG_INFINITY, f32::NAN),
            margins: StickyEdges { top: f32::NAN, right: f32::INFINITY, bottom: f32::NEG_INFINITY, left: 1.0e35 },
            containing_block: r(f32::NAN, f32::INFINITY, -10.0, f32::NAN),
            scrollport: r(f32::INFINITY, f32::NAN, f32::NEG_INFINITY, 1.0e35),
            scroll_offset: StickyOffset::new(1.0e35, -1.0e35),
            is_sticky: true,
            insets: StickyInsets {
                top: Some(f32::NAN),
                right: Some(f32::INFINITY),
                bottom: Some(f32::NEG_INFINITY),
                left: Some(1.0e35),
            },
        };
        let sol = solve_one(row);
        let out = sol.sticky_rows[0];
        assert!(out.margin_box.is_finite());
        assert!(out.constraint_cb_rect.is_finite());
        assert_eq!(out.constraint_cb_rect, r(0.0, 0.0, 0.0, 0.0));
        assert!(out.margin_box.x.abs() <= 8.0e30 && out.margin_box.y.abs() <= 8.0e30);
        assert!(out.margin_box.w >= 0.0 && out.margin_box.w <= 8.0e30);
        assert!(out.margin_box.h >= 0.0 && out.margin_box.h <= 8.0e30);
        assert_eq!((out.inset_top, out.inset_right, out.inset_bottom), (None, None, None));
        assert_eq!(out.inset_left, Some(1.0e30));
        assert_eq!(out.margin_box, r(-1.0e30, 0.0, 1.0e30, 0.0));
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_CLAMPED_RIGHT);
        assert!(sol.node_margin_boxes[0].is_finite());
    }

    #[test]
    fn sticky_tree_empty_input_returns_empty_solution() {
        let sol = solve_sticky_tree(&[]).unwrap();
        assert!(sol.sticky_rows.is_empty());
        assert!(sol.sticky_index.is_empty());
        assert!(sol.node_margin_boxes.is_empty());
        assert_eq!(sol, StickyTreeSolution::default());
    }

    #[test]
    fn sticky_tree_sticky_index_maps_sticky_nodes_to_table_rows() {
        let parents: [Option<usize>; 5] = [None, Some(0), Some(1), Some(2), Some(3)];
        let rows: Vec<StickyTreeInput> = parents
            .iter()
            .enumerate()
            .map(|(i, &parent)| {
                if i % 2 == 0 {
                    sticky(
                        parent,
                        r(0.0, 0.0, 100.0, 40.0),
                        r(0.0, 0.0, 800.0, 2000.0),
                        r(0.0, 0.0, 800.0, 600.0),
                        (0.0, 0.0),
                        StickyInsets::default(),
                    )
                } else {
                    StickyTreeInput::non_sticky(parent, r(0.0, 0.0, 100.0, 40.0))
                }
            })
            .collect();
        let sol = solve_sticky_tree(&rows).unwrap();
        assert_eq!(sol.sticky_index, vec![0, -1, 1, -1, 2]);
        assert_eq!(sol.sticky_rows.iter().map(|row| row.node_index).collect::<Vec<_>>(), vec![0, 2, 4]);
        assert_eq!(sol.sticky_rows.iter().map(|row| row.subtree_end).collect::<Vec<_>>(), vec![5, 5, 5]);
        for node in [0usize, 2, 4] {
            assert_eq!(sol.sticky_row(node).unwrap().node_index, node as u32);
        }
        assert!(sol.sticky_row(1).is_none());
        assert!(sol.sticky_row(3).is_none());
    }

    #[test]
    fn sticky_tree_node_margin_boxes_match_rows_and_pass_through() {
        let mut non_sticky = StickyTreeInput::non_sticky(Some(0), r(50.0, 60.0, 100.0, 20.0));
        non_sticky.margins = StickyEdges { top: 2.0, right: 4.0, bottom: 6.0, left: 8.0 };
        let rows = vec![
            StickyTreeInput::non_sticky(None, r(0.0, 0.0, 800.0, 1000.0)),
            sticky(
                Some(0),
                r(0.0, 100.0, 800.0, 50.0),
                r(0.0, 0.0, 800.0, 1000.0),
                r(0.0, 0.0, 800.0, 600.0),
                (0.0, 150.0),
                top(20.0),
            ),
            non_sticky,
        ];
        let sol = solve_sticky_tree(&rows).unwrap();
        assert_eq!(sol.node_margin_boxes[0], r(0.0, 0.0, 800.0, 1000.0));
        assert_eq!(sol.node_margin_boxes[1], sol.sticky_rows[0].margin_box);
        // 非 sticky：净化后的 pre-sticky margin box 原样透传（x=42,y=58,w=112,h=28）。
        assert_eq!(sol.node_margin_boxes[2], r(42.0, 58.0, 112.0, 28.0));
        assert_eq!(sol.node_margin_boxes[2], rows[2].margin_box());
        assert_eq!(sol.sticky_index[2], -1);
        assert_eq!(sol.sticky_rows.len(), 1);
    }

    #[test]
    fn sticky_tree_matches_resolve_sticky_position_for_nonfinite_insets() {
        let insets = StickyInsets {
            top: Some(f32::NAN),
            right: Some(0.0),
            bottom: Some(20.0),
            left: Some(f32::INFINITY),
        };
        let row = sticky(
            None,
            r(10.0, 50.0, 100.0, 40.0),
            r(0.0, 0.0, 800.0, 1000.0),
            r(0.0, 0.0, 800.0, 300.0),
            (20.0, -40.0),
            insets,
        );
        let out = solve_one(row).sticky_rows[0];
        let (x, y) = resolve_sticky_position(
            10.0, 50.0, 100.0, 40.0,
            20.0, -40.0,
            0.0, 0.0, 800.0, 1000.0,
            0.0, 0.0, 800.0, 300.0,
            &insets,
        );
        assert_eq!((out.margin_box.x, out.margin_box.y), (x, y));
        assert_eq!(out.inset_top, None);
        assert_eq!(out.inset_left, None);
        assert_eq!(out.inset_right, Some(0.0));
        assert_eq!(out.inset_bottom, Some(20.0));
    }

    #[test]
    fn sticky_tree_matches_resolve_sticky_position_matrix() {
        let insets_cases = [
            StickyInsets::default(),
            top(20.0),
            StickyInsets { bottom: Some(20.0), ..Default::default() },
            StickyInsets { left: Some(15.0), ..Default::default() },
            StickyInsets { right: Some(15.0), ..Default::default() },
            StickyInsets { top: Some(10.0), bottom: Some(20.0), ..Default::default() },
            StickyInsets { left: Some(10.0), right: Some(20.0), ..Default::default() },
            StickyInsets { top: Some(10.0), right: Some(5.0), bottom: Some(15.0), left: Some(20.0) },
        ];
        let scroll_cases = [-250.0f32, -40.0, 0.0, 50.0, 150.0, 800.0];
        let boxes = [(10.0f32, 50.0f32, 100.0f32, 40.0f32), (100.0, 100.0, 200.0, 50.0), (0.0, 0.0, 300.0, 120.0)];
        let cbs = [(0.0f32, 0.0f32, 800.0f32, 2000.0f32), (0.0, 100.0, 800.0, 500.0), (0.0, 0.0, 120.0, 60.0)];
        let mut checked = 0usize;
        for insets in &insets_cases {
            for &scroll_y in &scroll_cases {
                for &scroll_x in &[-120.0f32, 0.0, 60.0, 300.0] {
                    for &(bx, by, bw, bh) in &boxes {
                        for &(cx, cy, cw, ch) in &cbs {
                            let row = sticky(
                                None,
                                r(bx, by, bw, bh),
                                r(cx, cy, cw, ch),
                                r(0.0, 0.0, 800.0, 600.0),
                                (scroll_x, scroll_y),
                                *insets,
                            );
                            let out = solve_one(row).sticky_rows[0];
                            let (x, y) = resolve_sticky_position(
                                bx, by, bw, bh,
                                scroll_x, scroll_y,
                                cx, cy, cw, ch,
                                0.0, 0.0, 800.0, 600.0,
                                insets,
                            );
                            assert_eq!(
                                (out.margin_box.x, out.margin_box.y),
                                (x, y),
                                "insets={insets:?} scroll=({scroll_x},{scroll_y}) box=({bx},{by},{bw},{bh}) cb=({cx},{cy},{cw},{ch})"
                            );
                            assert_eq!(out.margin_box.w, bw);
                            assert_eq!(out.margin_box.h, bh);
                            checked += 1;
                        }
                    }
                }
            }
        }
        assert_eq!(checked, 8 * 6 * 4 * 3 * 3);
    }

    #[test]
    fn sticky_inset_sentinel_conversion_is_finite_and_bijective() {
        assert!(STICKY_AUTO_INSET_SENTINEL.is_finite());
        assert_eq!(STICKY_AUTO_INSET_SENTINEL, f32::MIN);
        assert!(STICKY_AUTO_INSET_SENTINEL < -1.0e30, "哨兵在所有合法解析值（±1e30）之外");
        assert_eq!(sticky_inset_to_f32(None), STICKY_AUTO_INSET_SENTINEL);
        assert_eq!(sticky_inset_to_f32(Some(f32::NAN)), STICKY_AUTO_INSET_SENTINEL);
        assert_eq!(sticky_inset_to_f32(Some(f32::INFINITY)), STICKY_AUTO_INSET_SENTINEL);
        assert_eq!(sticky_inset_to_f32(Some(12.5)), 12.5);
        assert_eq!(sticky_inset_to_f32(Some(-7.25)), -7.25);
        assert_eq!(sticky_inset_from_f32(STICKY_AUTO_INSET_SENTINEL), None);
        assert_eq!(sticky_inset_from_f32(f32::NAN), None);
        assert_eq!(sticky_inset_from_f32(f32::INFINITY), None);
        assert_eq!(sticky_inset_from_f32(20.0), Some(20.0));
        assert_eq!(sticky_inset_from_f32(-12.5), Some(-12.5));
        for v in [0.0f32, 12.5, -7.25, 1.0e30, -1.0e30] {
            assert_eq!(sticky_inset_from_f32(sticky_inset_to_f32(Some(v))), Some(v));
        }
        assert_eq!(sticky_inset_from_f32(sticky_inset_to_f32(None)), None);
        // 输出行：auto inset 经 ABI 转换得到哨兵，px inset 原样保留。
        let row = sticky(
            None,
            r(0.0, 0.0, 100.0, 40.0),
            r(0.0, 0.0, 800.0, 2000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (0.0, 0.0),
            top(20.0),
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(sticky_inset_to_f32(out.inset_top), 20.0);
        assert_eq!(sticky_inset_to_f32(out.inset_right), STICKY_AUTO_INSET_SENTINEL);
        assert_eq!(sticky_inset_to_f32(out.inset_bottom), STICKY_AUTO_INSET_SENTINEL);
        assert_eq!(sticky_inset_to_f32(out.inset_left), STICKY_AUTO_INSET_SENTINEL);
    }

    #[test]
    fn sticky_flag_bit_constants_are_distinct_and_pinned() {
        let flags = [
            STICKY_FLAG_IS_STICKY,
            STICKY_FLAG_SHIFTED_X,
            STICKY_FLAG_SHIFTED_Y,
            STICKY_FLAG_CLAMPED_TOP,
            STICKY_FLAG_CLAMPED_BOTTOM,
            STICKY_FLAG_CLAMPED_LEFT,
            STICKY_FLAG_CLAMPED_RIGHT,
        ];
        assert_eq!(flags, [1, 2, 4, 8, 16, 32, 64]);
        let mut combined = 0u32;
        for flag in flags {
            assert_eq!(combined & flag, 0, "flag {flag} must be a single bit");
            combined |= flag;
        }
        assert_eq!(combined, 0x7f);
    }

    #[test]
    fn sticky_tree_scrolled_viewport_origin_is_respected() {
        // view=(0,40,800,600)，scroll_y=150 ⇒ 可见 scrollport 顶 190，
        // sticky 顶 210 > static 100 ⇒ y=210（相对可见顶 20）。
        let row = sticky(
            None,
            r(100.0, 100.0, 200.0, 50.0),
            r(0.0, 0.0, 800.0, 2000.0),
            r(0.0, 40.0, 800.0, 600.0),
            (0.0, 150.0),
            top(20.0),
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box.y, 210.0);
        assert_eq!(out.margin_box.y - 190.0, 20.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        // 横向同样：view_x=30、scroll_x=130 ⇒ sticky 左 180 > static 100 ⇒ x=180。
        let row = sticky(
            None,
            r(100.0, 50.0, 80.0, 40.0),
            r(0.0, 0.0, 2000.0, 600.0),
            r(30.0, 0.0, 800.0, 600.0),
            (130.0, 0.0),
            StickyInsets { left: Some(20.0), ..Default::default() },
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box.x, 180.0);
        assert_eq!(out.margin_box.x - (30.0 + 130.0), 20.0);
    }

    #[test]
    fn sticky_tree_negative_scroll_overscroll_does_not_jump_top_sticky() {
        for scroll_y in [-400.0f32, -200.0, -50.0, -0.5, 0.0, 50.0, 80.0] {
            let row = sticky(
                None,
                r(100.0, 100.0, 200.0, 50.0),
                r(0.0, 0.0, 800.0, 5000.0),
                r(0.0, 0.0, 800.0, 600.0),
                (0.0, scroll_y),
                top(20.0),
            );
            let out = solve_one(row).sticky_rows[0];
            assert_eq!(out.margin_box.y, 100.0, "scroll_y={scroll_y}");
            assert_eq!(out.flags, STICKY_FLAG_IS_STICKY);
        }
        let row = sticky(
            None,
            r(100.0, 100.0, 200.0, 50.0),
            r(0.0, 0.0, 800.0, 5000.0),
            r(0.0, 0.0, 800.0, 600.0),
            (0.0, 100.0),
            top(20.0),
        );
        let out = solve_one(row).sticky_rows[0];
        assert_eq!(out.margin_box.y, 120.0);
        assert_eq!(out.flags, STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
    }
}

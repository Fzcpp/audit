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

/// M1431: 单轴粘性求解，返回该轴最终起点坐标（文档坐标系）。
///
/// `start_inset` / `end_inset` 是书写模式起点/终点侧 inset：纵轴为
/// `top` / `bottom`；横轴按物理 LTR 映射为 `left` / `right`。
/// 规则见 [`resolve_sticky_position`] 的文档注释。
fn resolve_sticky_axis(
    static_start: f32,
    size: f32,
    scroll_offset: f32,
    cb_start: f32,
    cb_size: f32,
    view_start: f32,
    view_size: f32,
    start_inset: Option<f32>,
    end_inset: Option<f32>,
) -> f32 {
    // CSS Position 3 §3.4：同一轴两条 inset 都是 auto 时不产生任何偏移，
    // 元素停留在静态布局位置（不受 sticky view rect 与包含块夹取影响）。
    if start_inset.is_none() && end_inset.is_none() {
        return static_start;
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
    // 位移，也不把已经溢出的盒子朝同方向推得更远。
    if shift > 0.0 {
        let max_forward = (cb_start + cb_size) - (static_start + size);
        shift = shift.min(max_forward.max(0.0));
    } else if shift < 0.0 {
        let max_backward = cb_start - static_start;
        shift = shift.max(max_backward.min(0.0));
    }

    // 输入已夹在 ±STICKY_COORD_LIMIT，结果必然有限；仍用 fin_or 兜底。
    fin_or(static_start + shift, static_start)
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

    let x = resolve_sticky_axis(static_x, width, scroll_x, cb_x, cb_w, view_x, view_w, left, right);
    let y = resolve_sticky_axis(static_y, height, scroll_y, cb_y, cb_h, view_y, view_h, top, bottom);
    (fin_or(x, static_x), fin_or(y, static_y))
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
        let border_x = match (left, right) {
            (Some(value), _) => base[0] + value + margin.left,
            (None, Some(value)) => base[0] + base[2] - value - margin.right - (content_w + chrome),
            _ => base[0] + margin.left,
        };
        let mut border_y = match (top, bottom) {
            (Some(value), _) => base[1] + value + margin.top,
            (None, Some(value)) => base[1] + base[3] - value - margin.bottom - (content_h + chrome_v),
            _ => base[1] + margin.top,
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
            border_y = base[1] + base[3] - bottom.unwrap() - margin.bottom - probe_h;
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
        }
    }

    fn box_rec(x: f32) -> BoxRecord {
        BoxRecord {
            rect: [x, 0.0, 10.0, 10.0],
            content: [x, 0.0, 10.0, 10.0],
            lines: vec![LineBox { start: 0, end: 1, x, width: 5.0, baseline: 8.0 }],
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

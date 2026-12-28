// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;

use super::block::{finite_or_zero, FloatBox};
use super::cache::CacheLookup;

/// 几何量上限（px）：CSS 布局坐标按 f32 存储，超过此界的值在显示/命中/裁剪
/// 阶段都会溢出瓦片与帧缓冲范围；且 `∞/NaN` 会污染所有下游比较
/// （`f32::clamp` 对 NaN 直接传播、`.max()/.min()` 对 NaN 丢弃另一侧）。
/// 任何来自未受信样式（width/height/percentage/calc/fr）的长度/尺寸在进入
/// 盒模型加减与除法前先过 [`sanitize_len`]：非有限→0，有限但超出 ±上限→截断。
/// 正常文档的长度远小于此上限（视口至多几万 px），故合法布局逐位不变。
pub(super) const MAX_LAYOUT_LEN: f32 = 1.0e7;

/// 清洗一条未受信长度：NaN/±∞ → 0（按 CSS「非法长度按 auto/0」回退语义，
/// 与 `resolved_px` 对无法解析 token 返回 0.0 一致）；超出 ±[`MAX_LAYOUT_LEN`]
/// 的有限值截断到上限，避免后续 `value * ratio`、`value / per_width`、
/// `a + b` 溢出为 ∞ 并污染整盒几何。
#[inline]
pub(super) fn sanitize_len(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(-MAX_LAYOUT_LEN, MAX_LAYOUT_LEN)
    } else {
        0.0
    }
}

/// 清洗一条「非负几何量」（内容宽/高、padding、border、行高基数等）：
/// 在 [`sanitize_len`] 之上把负数下限收为 0（CSS 规定 width/height/
/// padding/border-width 的负值非法，calc 结果为负同样按 0 计）。
#[inline]
pub(super) fn sanitize_nonnegative(value: f32) -> f32 {
    sanitize_len(value).max(0.0)
}

/// 清洗一条 min/max 约束值：`Some(非有限)` 视作「无约束」（CSS 中
/// `min-width: calc(1/0)` 这类非法值应按初始值 none/0 处理，而非 0 长度
/// 或 ∞ 上限）；有限值过 [`sanitize_len`]。调用方用 `Option::and_then`。
#[inline]
pub(super) fn sanitize_constraint(value: f32) -> Option<f32> {
    if value.is_finite() {
        Some(value.clamp(-MAX_LAYOUT_LEN, MAX_LAYOUT_LEN))
    } else {
        None
    }
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// flex/grid item 建立独立格式化上下文（Flexbox §3 / Grid §4）：其自身与子盒的
    /// margin 不能穿出到容器外。匿名文本项不在这里（它们没有节点）。
    pub(super) fn is_flex_or_grid_item(&self, index: usize) -> bool {
        if self.is_out_of_flow(index) {
            return false;
        }
        let Some(parent) = self.nodes.parent(index) else {
            return false;
        };
        self.is_flex_container(parent) || self.is_grid_container(parent)
    }


    #[inline]
    pub(super) fn is_bfc_root_with_style(&self, index: usize, style: &CompiledStyle) -> bool {
        if style.has_bfc_style() { return true; }
        if style.is_out_of_flow() { return false; }
        let Some(parent) = self.nodes.parent(index) else { return false; };
        let parent_style = self.style_of(parent);
        parent_style.is_flex_container() || parent_style.is_grid_container()
    }

    /// 建 BFC 的盒不会和自己的子盒合并外边距（CSS 2.1 §8.3.1）。
    /// 少了这一条：`overflow:hidden` 的面板会把子元素的 12px 边距顶到 body 外面。
    pub(super) fn is_bfc_root(&self, index: usize) -> bool {
        if crate::layout::WASM_BODY4_FAST {
            self.is_bfc_root_with_style(index, self.style_of(index))
        } else if crate::layout::WASM_BODY2_FAST {
            let style = self.style_of(index);
            if style.has_bfc_style() { return true; }
            if style.is_out_of_flow() { return false; }
            let Some(parent) = self.nodes.parent(index) else { return false; };
            let parent_style = self.style_of(parent);
            parent_style.is_flex_container() || parent_style.is_grid_container()
        } else {
            self.style_of(index).has_bfc_style() || self.is_flex_or_grid_item(index)
        }
    }


    /// 可穿透到父级外面的顶边距（自身没有上边框/内边距/文本、且不建 BFC 时）。
    #[allow(dead_code)]
    pub(super) fn escaping_top(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY2_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let margin = self.margin_edges(index, &style_value, containing_width, font_size);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        if border.top > 0.0 || padding.top > 0.0 || !style::trim_ws(self.nodes.text(index)).is_empty()
            || if crate::layout::WASM_BODY4_FAST { self.is_bfc_root_with_style(index, style_value) } else { self.is_bfc_root(index) }
        {
            return margin.top;
        }
        for kid in self.kids_of(index).iter().copied() {
            if crate::layout::WASM_BODY6_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() { continue; }
                if kid_style.is_inline_display() { return margin.top; }
            } else {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if self.is_inline_display(kid) {
                    return margin.top;
                }
            }
            return collapse(margin.top, self.escaping_top(kid, containing_width, font_size));
        }
        margin.top
    }


    /// 唯一入口：盒模型 + 尺寸覆盖 + 分派到块流或 flex。
    pub(super) fn layout_box(
        &mut self,
        index: usize,
        border_x: f32,
        border_y: f32,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        base: Option<[f32; 4]>,
        forced: Forced,
        // 同一块级格式化上下文中、当前仍可能影响行盒的浮动排除区（绝对坐标）。
        floats: &[FloatBox],
    ) -> Laid {
        self.layout_box_inner(index, border_x, border_y, containing_width, containing_height, font, base, forced, floats, false, false)
    }

    /// 测量/探测入口：深度计数传播到整棵子树，期间跳过 out-of-flow 子盒布局。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn layout_box_measure(
        &mut self,
        index: usize,
        border_x: f32,
        border_y: f32,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        base: Option<[f32; 4]>,
        forced: Forced,
        floats: &[FloatBox],
    ) -> Laid {
        if self.measure_abs_skip { self.measure_depth += 1; }
        let laid = self.layout_box(index, border_x, border_y, containing_width, containing_height, font, base, forced, floats);
        if self.measure_abs_skip { self.measure_depth -= 1; }
        laid
    }

    /// 以 auto 高量内容高度（列向 flex 自动最小尺寸的 content size suggestion）：
    /// 忽略自身显式 height 与 forced height，其余盒模型/宽度/内容照常排一遍；
    /// 不走子树缓存，避免把测量结果写成正式布局键。
    pub(super) fn layout_box_auto_height(
        &mut self,
        index: usize,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        forced_width: Option<f32>,
    ) -> Laid {
        if self.measure_abs_skip { self.measure_depth += 1; }
        let laid = self.layout_box_inner(
            index, 0.0, 0.0, containing_width, containing_height, font, None,
            forced_width.map(|width| (width, None)), &[], true, false,
        );
        if self.measure_abs_skip { self.measure_depth -= 1; }
        laid
    }

    /// M1503 (CSS Flexbox §4.5): column flex automatic-minimum content size
    /// suggestion. Same speculative pass as `layout_box_auto_height`, but the
    /// item's own `height`, `min-height`, `max-height` (and their math-function
    /// channels, which resolve through the same fields) are cleared so a
    /// definite height/flex-basis cannot leak into the content suggestion;
    /// descendant heights stay active. The caller applies the max-height clamp.
    pub(super) fn layout_box_flex_content_min_height(
        &mut self,
        index: usize,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        forced_width: Option<f32>,
    ) -> Laid {
        if self.measure_abs_skip { self.measure_depth += 1; }
        let laid = self.layout_box_inner(
            index, 0.0, 0.0, containing_width, containing_height, font, None,
            forced_width.map(|width| (width, None)), &[], true, true,
        );
        if self.measure_abs_skip { self.measure_depth -= 1; }
        laid
    }

    #[allow(clippy::too_many_arguments)]
    fn layout_box_inner(
        &mut self,
        index: usize,
        border_x: f32,
        border_y: f32,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        base: Option<[f32; 4]>,
        forced: Forced,
        floats: &[FloatBox],
        ignore_height: bool,
        ignore_block_constraints: bool,
    ) -> Laid {
        let early_style = if crate::layout::WASM_BODY4_FAST { Some(self.style_of(index)) } else { None };
        let display_none = match early_style {
            Some(style) => style.is_display_none(),
            None => self.is_display_none(index),
        };
        if display_none {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let call_border_x = border_x;
        let call_border_y = border_y;
        // 调用方传入的边框原点同样可能被上游非有限长度污染（缓存键保持原始
        // bits 不变，仅几何计算用清洗值）：NaN/∞ 原点会让整棵子树的
        // content_x/content_y 与 abs_base 全变 NaN。
        let border_x = finite_or_zero(border_x);
        let border_y = finite_or_zero(border_y);
        let style_value = match early_style {
            Some(style) => style,
            None => self.style_of(index),
        };
        let font_size = if crate::layout::WASM_BODY2_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let margin = self.margin_edges(index, &style_value, containing_width, font_size);
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let border_box = style_value.is_border_box();
        // 未受信长度收口：padding/border 来自 calc/百分比/calc 乘法链，可能为
        // NaN/∞（如 `calc(1/0)`、`calc(1e38 * 10px)`，numparse 的慢路径走
        // f32::from_str 会直接得到 ±∞）。负 padding/border 按 CSS 契约钳 0。
        // margin 允许负值（CSS 契约），只清洗非有限不钳负——但 margin 是解构
        // 字段直接被多处读取，在此就地清洗，避免牵动 Edges 结构。
        let margin = Edges {
            top: sanitize_len(margin.top),
            right: sanitize_len(margin.right),
            bottom: sanitize_len(margin.bottom),
            left: sanitize_len(margin.left),
        };
        let padding = Edges {
            top: sanitize_nonnegative(padding.top),
            right: sanitize_nonnegative(padding.right),
            bottom: sanitize_nonnegative(padding.bottom),
            left: sanitize_nonnegative(padding.left),
        };
        let border = Edges {
            top: sanitize_nonnegative(border.top),
            right: sanitize_nonnegative(border.right),
            bottom: sanitize_nonnegative(border.bottom),
            left: sanitize_nonnegative(border.left),
        };
        let chrome = sanitize_nonnegative(padding.horizontal() + border.horizontal());
        let chrome_v = sanitize_nonnegative(padding.vertical() + border.vertical());

        let is_cell = style_value.is_table_cell();
        let is_flex_container = if crate::layout::WASM_BODY2_FAST { style_value.is_flex_container() } else { self.is_flex_container(index) };
        let is_table_container = if crate::layout::WASM_BODY2_FAST { style_value.is_table_container() } else { self.is_table_container(index) };
        let is_grid_container = if crate::layout::WASM_BODY2_FAST { style_value.is_grid_container() } else { self.is_grid_container(index) };
        let containing_width = sanitize_nonnegative(containing_width);
        let width_css = if crate::layout::WASM_BODY6_FAST { style_value.width_len(containing_width, font_size) } else { style_value.length_key("width", containing_width, font_size) }
            .map(sanitize_len);
        let mut content_w = match forced {
            Some((value, _)) => sanitize_nonnegative(value),
            None => match width_css {
                // 表格格子的 width 也是边框盒（见 cell_outer_width）。
                Some(value) if border_box || is_cell => (value - chrome).max(0.0),
                Some(value) => value.max(0.0),
                None => (containing_width - margin.horizontal() - chrome).max(0.0),
            },
        };
        if content_w < 0.0 { content_w = 0.0; }
        content_w = sanitize_nonnegative(content_w);
        // min/max-width 也受 box-sizing 影响：border-box 时它包含 padding+border，
        // 直接当内容宽 clamp 会让 `min-width:131px; padding:0 24px` 的按钮宽出 50px。
        // M396：min/max 解析与 border-box 折算冷分支 extracted to CompiledStyle。
        let (min_w, max_w) = if crate::layout::WASM_BODY6_FAST {
            style_value.min_max_width_len(containing_width, font_size, border_box, chrome)
        } else {
            let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome).max(0.0) } else { px });
            (
                shrink(style_value.length_key("minWidth", containing_width, font_size)),
                shrink(style_value.length_key("maxWidth", containing_width, font_size)),
            )
        };
        // min/max 约束同样来自未受信样式：非有限值视作无约束（而不是让
        // clamp_to 把 content_w 拉成 ∞ 或 NaN），有限值截断到布局上限内。
        let min_w = min_w.and_then(sanitize_constraint);
        let max_w = max_w.and_then(sanitize_constraint);
        content_w = clamp_to(content_w, min_w, max_w);
        // 表格 auto 宽是 shrink-to-fit（列自然宽 + 间距），不是填满包含块。
        // M396：表格 auto 宽判断与计算移入冷 helper（241-node 场景无 table 容器）。
        if is_table_container {
            content_w = self.table_auto_width(
                index, content_w, width_css, forced, containing_width, font_size,
                margin.horizontal(), chrome, min_w, max_w,
            );
        }
        // 容器尺寸 containment（container-type: size/inline-size）：auto 宽按 0 内容尺寸算
        // （spec §尺寸 containment 不看内容）。显式 width / forced 不受影响。
        let (container_size, container_strict_size) = if crate::layout::WASM_BODY2_FAST {
            (style_value.is_size_container(), style_value.is_strict_size_container())
        } else {
            let container_type = self.field_keyword(index, Field::ContainerType, "normal");
            (container_type == "size" || container_type == "inline-size", container_type == "size")
        };
        if container_size {
            content_w = Self::container_size_width(content_w, width_css, forced, min_w, max_w);
        }
        // min/max-height 同样是边框盒语义（CSS 2.1 §10.7）：border-box 时先减掉 padding+border。
        // 直接当内容盒夹会让 `min-height:84px; padding:16px 18px; border:1px` 的卡片高 118
        // 而不是 84（打砖块/水果忍者的模式卡整体高 34px，并把整页往下推）。
        // M396：min/max 解析与百分比保护 extracted to CompiledStyle cold helper。
        let containing_height = sanitize_len(containing_height);
        let (min_h_css, max_h_css) = if crate::layout::WASM_BODY2_FAST {
            style_value.min_max_height_len(containing_height, font_size, border_box, chrome_v)
        } else {
            let shrink_v = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_v).max(0.0) } else { px });
            let min_h_raw = self.field(index, Field::MinHeight);
            let min_h_css = match self.length_key(index, "minHeight", containing_height, font_size) {
                Some(_) if min_h_raw.contains('%') && containing_height <= 0.0 => None,
                other => shrink_v(other),
            };
            let max_h_raw = self.field(index, Field::MaxHeight);
            let max_h_css = match self.length_key(index, "maxHeight", containing_height, font_size) {
                Some(_) if max_h_raw.contains('%') && containing_height <= 0.0 => None,
                other => shrink_v(other),
            };
            (min_h_css, max_h_css)
        };
        // min/max-height 约束与宽同规（见上）：非有限视作无约束。
        let min_h_css = if ignore_block_constraints { None } else { min_h_css.and_then(sanitize_constraint) };
        let max_h_css = if ignore_block_constraints { None } else { max_h_css.and_then(sanitize_constraint) };

        // `margin-left/right: auto`：定宽/受限宽块级盒的水平居中（CSS 2.1 §10.3.3）。
        // 少了它，`max-width:540px; margin:0 auto` 的文字整体贴左。
        let auto_left = style_value.margin_left_auto();
        let auto_right = style_value.margin_right_auto();
        let mut border_x = border_x;
        // 只在**普通块流**里做：flex/grid 项的主轴 auto 外边距由父级的 flex 算法吸收
        // （§9.5），这里再按整行宽居中会叠加两次。
        if (auto_left || auto_right) && !style_value.is_out_of_flow() {
            border_x = self.auto_margin_border_x(
                index, border_x, containing_width, margin.horizontal(), chrome, content_w, auto_left, auto_right,
            );
        }
        let content_x = border_x + border.left + padding.left;
        let content_y = border_y + border.top + padding.top;
        // Step2c：普通子树缓存与模板 probe 放在几何原点确定之后（模板 constraint 的 float_env 相对根内容原点）。
        let cache_ticket = if ignore_height {
            None
        } else {
            match self.cache_lookup(
                index, call_border_x, call_border_y,
                containing_width, containing_height, font, base, forced, floats,
                content_x, content_y,
            ) {
                CacheLookup::Hit(laid) => return laid,
                CacheLookup::Store(ticket) => Some(ticket),
                CacheLookup::None => None,
            }
        };
        if !ignore_height && self.cache.is_some() && cache_ticket.is_none() {
            if let Some(cache) = self.cache.as_mut() { cache.note_reflow(); }
        }
        // 百分比高度按包含块的内容高度解；包含块高度不确定（auto）时按 CSS 语义退回 auto。
        let height_css = if ignore_height {
            None
        } else if crate::layout::WASM_BODY2_FAST {
            style_value.height_len_guarded(containing_height, font_size)
        } else {
            let height_raw = self.field(index, Field::Height);
            match self.length_key(index, "height", containing_height, font_size) {
                Some(_) if height_raw.contains('%') && containing_height <= 0.0 => None,
                other => other,
            }
        }.map(sanitize_len);
        let forced_h = if ignore_height { None } else { match forced { Some((_, Some(value))) => Some(sanitize_nonnegative(value)), _ => None } };
        let mut content_h = match forced_h {
            Some(value) => value.max(0.0),
            None => match height_css {
                Some(value) if border_box => (value - chrome_v).max(0.0),
                Some(value) => value.max(0.0),
                None => 0.0,
            },
        };
        content_h = sanitize_nonnegative(content_h);

        // 表单控件（button/input/select/textarea）的 width:auto 是 shrink-to-fit，不是填满容器：
        // Chrome 把控件当「按内容定宽」的盒子，一个按钮在块流里不会横跨父级。
        // 表单控件「收缩到内容宽」只适用于**行内级**盒子（inline-block 的 button/input）。
        // 块级或网格/弹性项上的 width:auto 是填满/拉伸：Chrome 里 display:grid 的
        // <button> 作为网格项会被 stretch 到列宽。不加这个判断，模式卡会先被量成
        // 99.15 宽（46 + 12 + 9.15）并把行高算成 113.5，外层再按它定行高——
        // 打砖块与水果忍者的模式卡都因此高 45px。
        // M396：整段控件收缩判断提取为冷 helper（241-node 场景 tag 均为 div/section/span）。
        let tag_flags = self.nodes.tag_flags(index);
        let form_control = tag_flags & crate::layout::TAG_FORM_CONTROL != 0;
        if form_control {
            let inline_level = if crate::layout::WASM_BODY2_FAST { style_value.is_inline_start() } else { self.is_inline_start(index) };
            content_w = self.shrink_form_control_if_needed(
                index, width_css, forced, inline_level, content_w, containing_width, font_size,
            );
        }

        // replaced 元素：固有尺寸当默认内容尺寸，只给一个轴时按固有宽高比缩放另一个轴
        // （CSS 2.1 §10.3.2 / §10.6.2）。canvas 的 width/height 属性就是它的固有尺寸。
        let mut replaced_h: Option<f32> = None;
        if let Some(intrinsic) = self.nodes.intrinsic(index) {
            // intrinsic 尺寸来自节点固有尺寸（canvas 属性等），同样可能非有限；
            // 在 helper 内做除法前先清洗，helper 的返回值在上面统一再清洗。
            let intrinsic = [sanitize_nonnegative(intrinsic[0]), sanitize_nonnegative(intrinsic[1])];
            let (next_w, next_h) = self.replaced_intrinsic_size(
                intrinsic, width_css, height_css, forced_h, content_w, border_box, chrome_v,
                style_value, containing_width, font_size,
            );
            content_w = next_w;
            replaced_h = next_h;
        }
        // aspect-ratio：高定算宽、宽定算高、两轴都 auto 时按宽度算高度。
        // 比例作用在**内容盒**上（border-box 的宽高已经在上面折算过了）。
        // M396：比例字符串读取/解析/折算整段在 apply_aspect_ratio 冷 helper 内
        // （241-node 场景无 aspect-ratio；热路径只查样式 flag）。
        if replaced_h.is_none() && if crate::layout::WASM_BODY2_FAST { style_value.has_aspect_ratio() } else { true } {
            let (next_w, next_h) = self.apply_aspect_ratio(
                index, width_css, height_css, matches!(forced, Some(_)), forced_h,
                content_w, content_h, style_value, containing_width, font_size,
            );
            content_w = next_w;
            replaced_h = next_h;
        }

        if let Some(value) = replaced_h {
            content_h = sanitize_nonnegative(value);
        }
        content_w = sanitize_nonnegative(content_w);

        // 高度 auto 时 min-height 先定下内容高度：交叉轴对齐（align-items:center）、
        // stretch 的拉伸目标与绝对定位基准都按它算，否则子盒会对齐进 0 高的内容盒、贴顶。
        if height_css.is_none() && forced_h.is_none() && replaced_h.is_none() {
            if let Some(value) = min_h_css {
                content_h = content_h.max(value);
            }
        }

        let positioned = if crate::layout::WASM_BODY2_FAST { style_value.is_positioned() } else { self.is_positioned(index) };
        let abs_base = [
            border_x + border.left,
            border_y + border.top,
            content_w + padding.horizontal(),
            content_h + padding.vertical(),
        ];
        self.write_padding_font(index, Some(abs_base), Some(font_size));
        let child_base = if positioned { Some(abs_base) } else { base };

        let self_text_early = if crate::layout::WASM_BODY5_FAST {
            if is_flex_container || is_table_container || is_grid_container {
                None
            } else {
                Some(!style::trim_ws(self.nodes.text(index)).is_empty())
            }
        } else {
            None
        };
        let inline_content = if crate::layout::WASM_BODY3_FAST {
            if is_flex_container || is_table_container || is_grid_container {
                false
            } else if crate::layout::WASM_BODY5_FAST {
                self.has_inline_content_with_text(index, self_text_early.unwrap_or(false))
            } else {
                self.has_inline_content(index)
            }
        } else {
            self.has_inline_content(index)
        };
        // M396：flex/table/grid/multicol 容器分派整体移入 special_container_layout 冷
        // helper；241-node 场景无这些容器，入口只做样式 flag 判断，helper 不被调用/
        // 不进入 Liftoff touched 集。BODY6_FAST=false 的回退分支保留原 multicol_params 判定。
        let special_container = if is_flex_container || is_table_container || is_grid_container
            || (crate::layout::WASM_BODY6_FAST && style_value.has_multicol_style())
        {
            self.special_container_layout(
                index, is_flex_container, is_table_container, is_grid_container,
                content_x, content_y, content_w, content_h, font_size, child_base,
                style_value, height_css, forced_h,
            )
        } else {
            None
        };
        let (mut used_h, mut escaped_bottom) = if let Some(layout) = special_container {
            layout
        } else if !crate::layout::WASM_BODY6_FAST && self.multicol_params(index, content_w, font_size).is_some() {
            self.multicol_layout(index, content_x, content_y, content_w, content_h, font_size, child_base)
        } else if inline_content {
            (self.inline_fill(index, content_x, content_y, content_w, content_h, font_size, child_base, false, floats), 0.0)
        } else {
            self.block_fill(index, content_x, content_y, content_w, content_h, font_size, child_base, floats)
        };
        // 控件（button）的内容在内容盒里垂直居中：Chrome 的 UA 样式给按钮内部块
        // align-items: center。高度被外面定住（flex stretch 或固定高）时，内容上下各留一半。
        // ui-controls 的 .btn：内容盒 18、行盒 16，基线因此比内容盒顶低 1+12。
        // M396：flex/grid/table 排除、定高与 content_h 余量判断一并移进 center_button_content
        // 冷 helper（241-node 场景无 button 节点，热路径只查 tag flag）。
        if tag_flags & crate::layout::TAG_BUTTON != 0 {
            let (height, escaped) = self.center_button_content(
                index, inline_content, content_x, content_y, content_w, content_h,
                used_h, font_size, child_base, floats,
                is_flex_container, is_grid_container, is_table_container,
                forced_h.is_some() || height_css.is_some(),
            );
            used_h = height;
            if let Some(escaped) = escaped {
                escaped_bottom = escaped;
            }
        }

        // replaced 元素的高度已经由固有尺寸定下来了，别再按子内容算一遍。
        if forced_h.is_none() && replaced_h.is_none() {
            let has_text = if crate::layout::WASM_BODY5_FAST {
                match self_text_early {
                    Some(value) => value,
                    None => !style::trim_ws(self.nodes.text(index)).is_empty(),
                }
            } else {
                !style::trim_ws(self.nodes.text(index)).is_empty()
            };
            let text_h = if has_text {
                if crate::layout::WASM_BODY6_FAST { self.line_height_of_for_style(index, style_value, font_size) } else { self.line_height_of(index, font_size) }
            } else { 0.0 };
            content_h = match height_css {
                Some(value) if border_box => (value - chrome_v).max(0.0),
                Some(value) => value.max(0.0),
                // size containment：auto 高的内容尺寸为 0（子盒照常排、溢出可见），min/max 随后仍夹。
                None if container_strict_size => 0.0,
                None => used_h.max(text_h).max(0.0),
            };
            // -webkit-line-clamp：盒高被夹到 N 行（Chrome 只在 overflow 裁切时才钳）。
            // M396：原串读取移进冷 helper，热路径只查字段是否存在（241-node 无此字段）。
            if !crate::layout::WASM_BODY6_FAST || style_value.has_line_clamp_field() {
                content_h = self.clamp_content_h_by_line_clamp(index, style_value, font_size, content_h);
            }
            content_h = clamp_to(content_h, min_h_css, max_h_css);
        }
        // used_h（flex/grid/table/block 子布局的回传高度）不归本文件管辖，
        // 且 forced/replaced 高度路径绕过上面的 clamp_to：记录矩形前做最后
        // 一道收口，非有限/溢出尺寸截断为有限值，合法值逐位不变。
        content_w = sanitize_nonnegative(content_w);
        content_h = sanitize_nonnegative(content_h);

        let rect = [border_x, border_y, sanitize_nonnegative(content_w + chrome), sanitize_nonnegative(content_h + chrome_v)];
        self.record(index, rect, [content_x, content_y, content_w, content_h]);

        let abs_base = [
            border_x + border.left,
            border_y + border.top,
            content_w + padding.horizontal(),
            content_h + padding.vertical(),
        ];
        let base_for_abs = if positioned { abs_base } else { base.unwrap_or(abs_base) };
        // 测量/探测 pass 只需要流内几何（out-of-flow 子盒不影响父级 Laid），跳过它们；
        // 最终 pass 仍会为每个 abs 槽位完整排一次。fixed 本就在主流程后统一布局。
        if self.measure_depth == 0 {
            for &kid in self.nodes.children(index) {
                if crate::layout::WASM_BODY6_FAST {
                    let kid_style = self.style_of(kid);
                    if kid_style.is_out_of_flow() && !kid_style.is_display_none() {
                        if kid_style.is_fixed() { continue; }
                        self.layout_absolute(kid, base_for_abs, font_size);
                    }
                } else if self.is_out_of_flow(kid) && !self.is_display_none(kid) {
                    // fixed 一律延后到主流程结束后按包含块规则统一布局（相对视口或最近 transform 祖先）。
                    if self.is_fixed(kid) { continue; }
                    self.layout_absolute(kid, base_for_abs, font_size);
                }
            }
        }

        // M1505: block flow keeps the trailing child margin inside the parent's
        // auto height (`block_fill` adds it to used_h); parent-child/root margin
        // collapse is not performed, so the laid bottom margin is always the
        // box's own margin-bottom.
        let _ = escaped_bottom;
        let bottom_margin = margin.bottom;
        let laid = Laid { rect, content: [content_x, content_y, content_w, content_h], bottom_margin };
        if let Some(ticket) = cache_ticket { self.cache_store(ticket, laid); }
        laid
    }

    /// M396: flex/table/grid/multicol 容器分派冷分支助手。返回 None 表示该节点
    /// 不是多列容器（例如带 multicol 样式但参数不可用），调用方继续 inline/block 流。
    /// 241-node 场景无这些容器，本函数不被调用，不进入 Liftoff touched 集。
    #[cold]
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn special_container_layout(
        &mut self,
        index: usize,
        is_flex_container: bool,
        is_table_container: bool,
        is_grid_container: bool,
        content_x: f32,
        content_y: f32,
        content_w: f32,
        content_h: f32,
        font_size: f32,
        child_base: Option<[f32; 4]>,
        style_value: &CompiledStyle,
        height_css: Option<f32>,
        forced_h: Option<f32>,
    ) -> Option<(f32, f32)> {
        if is_flex_container {
            // 只有显式 height / forced 才算“确定高度”；height:auto 时 content_h 可能被
            // min-height 预置成下限，但那不是确定交叉尺寸（row flex 的 line 仍可长大）。
            let height_definite = height_css.is_some() || forced_h.is_some();
            return Some((self.flex_layout(index, content_x, content_y, content_w, content_h, font_size, child_base, height_definite), 0.0));
        }
        if is_table_container {
            return Some((self.table_layout(index, content_x, content_y, content_w, content_h, font_size, child_base), 0.0));
        }
        if is_grid_container {
            // #220：height:auto 时 content_h 可能是 min-height 预置下限而非确定高，不能把预置值当定高传给 grid。
            // 回退开关经 extras 样式键 __typoraDisableFlexWrapCrossIntrinsicFix="1" 传入时恢复修前按 ch>0 判定的口径。
            let grid_ch_definite = if style_value.extra_raw("__typoraDisableFlexWrapCrossIntrinsicFix") == "1" { true } else { height_css.is_some() || forced_h.is_some() };
            return Some((self.grid_layout(index, content_x, content_y, content_w, content_h, font_size, child_base, grid_ch_definite), 0.0));
        }
        let multicol = if crate::layout::WASM_BODY6_FAST {
            style_value.has_multicol_style() && self.multicol_params(index, content_w, font_size).is_some()
        } else {
            self.multicol_params(index, content_w, font_size).is_some()
        };
        if multicol {
            return Some(self.multicol_layout(index, content_x, content_y, content_w, content_h, font_size, child_base));
        }
        None
    }

    /// M396: `margin-left/right:auto` 水平居中冷分支助手；241-node 场景外边距
    /// 均非 auto，因此不会被调用/进入 Liftoff touched 集。语义与原内联块逐项一致。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn auto_margin_border_x(
        &self,
        index: usize,
        border_x: f32,
        containing_width: f32,
        margin_h: f32,
        chrome: f32,
        content_w: f32,
        auto_left: bool,
        auto_right: bool,
    ) -> f32 {
        // 只在**普通块流**里做：flex/grid 项的主轴 auto 外边距由父级的 flex 算法吸收
        // （§9.5），这里再按整行宽居中会叠加两次。
        if self.is_stretched_item(index) { return border_x; }
        let free = (containing_width - margin_h - chrome - content_w).max(0.0);
        // auto margin 居中的增量来自包含块宽：非有限包含宽按无自由空间处理，
        // 否则 border_x 被拖成 ∞/NaN 污染整棵子树原点。
        let free = if free.is_finite() { free } else { 0.0 };
        border_x + if auto_left && auto_right { free / 2.0 } else if auto_left { free } else { 0.0 }
    }

    /// M396: 表单控件（button/input/select/textarea）width:auto shrink-to-fit 冷分支
    /// 助手（241-node 场景 tag 均为 div/section/span，不会调用本函数）。
    #[cold]
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn shrink_form_control_if_needed(
        &self,
        index: usize,
        width_css: Option<f32>,
        forced: Forced,
        inline_level: bool,
        content_w: f32,
        containing_width: f32,
        font_size: f32,
    ) -> f32 {
        if crate::layout::WASM_BODY3_FAST {
            if width_css.is_none() && !matches!(forced, Some(_))
                && (inline_level || !self.is_stretched_item(index))
            {
                return self.shrink_form_control_width(index, containing_width, font_size, content_w);
            }
        } else {
            let shrinkable_control = inline_level || !self.is_stretched_item(index);
            if shrinkable_control && width_css.is_none() && !matches!(forced, Some(_)) {
                return self.shrink_form_control_width(index, containing_width, font_size, content_w);
            }
        }
        content_w
    }

    /// M396: 表格 auto 宽 shrink-to-fit 冷分支入口（241-node 场景无 table 容器）。
    #[cold]
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn table_auto_width(
        &self,
        index: usize,
        content_w: f32,
        width_css: Option<f32>,
        forced: Forced,
        containing_width: f32,
        font_size: f32,
        margin_h: f32,
        chrome: f32,
        min_w: Option<f32>,
        max_w: Option<f32>,
    ) -> f32 {
        if width_css.is_none() && forced.is_none() {
            self.table_natural_content_width(index, containing_width, font_size, margin_h, chrome, min_w, max_w)
        } else {
            content_w
        }
    }

    /// M396: 容器尺寸 containment `container-type: size/inline-size` auto 宽清零冷分支
    /// （241-node 场景无 container-type，热路径只查样式 flag，不调用本 helper）。
    #[cold]
    #[inline(never)]
    fn container_size_width(content_w: f32, width_css: Option<f32>, forced: Forced, min_w: Option<f32>, max_w: Option<f32>) -> f32 {
        if width_css.is_none() && forced.is_none() { clamp_to(0.0, min_w, max_w) } else { content_w }
    }

    /// M342：表格 auto 宽 shrink-to-fit 的冷分支助手；241-node 场景无 table 容器，
    /// 该函数不会被调用，因此不进入冷挂载的 Liftoff touched 集。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn table_natural_content_width(
        &self,
        index: usize,
        containing_width: f32,
        font_size: f32,
        margin_h: f32,
        chrome: f32,
        min_w: Option<f32>,
        max_w: Option<f32>,
    ) -> f32 {
        let natural = self.table_natural_width(index, containing_width, font_size);
        let avail = (containing_width - margin_h - chrome).max(0.0);
        // 表格自然宽/可用宽非有限时按 0 收（clamp_to 对 NaN 直接透传）。
        let natural = if natural.is_finite() { natural } else { 0.0 };
        let avail = if avail.is_finite() { avail } else { 0.0 };
        clamp_to(natural.min(avail).max(0.0), min_w, max_w)
    }

    /// M342：表单控件（button/input/select/textarea）width:auto shrink-to-fit 冷分支助手。
    #[inline(never)]
    fn shrink_form_control_width(
        &self,
        index: usize,
        containing_width: f32,
        font_size: f32,
        content_w: f32,
    ) -> f32 {
        let fit = self.intrinsic_width(index, containing_width, font_size);
        // 固有宽非有限（NaN 恒假会错误地落回 content_w 还算安全，但 ∞ 会让
        // `fit < content_w` 为假、同样回退——真正危险的是 finite 溢出值把
        // 后续居中/对齐算成 ∞）：先清洗再比较。
        let fit = sanitize_nonnegative(fit);
        if fit > 0.0 && fit < content_w { fit } else { content_w }
    }

    /// M342：replaced 元素（canvas 等带固有尺寸节点）冷分支助手。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn replaced_intrinsic_size(
        &self,
        intrinsic: [f32; 2],
        width_css: Option<f32>,
        height_css: Option<f32>,
        forced_h: Option<f32>,
        content_w: f32,
        border_box: bool,
        chrome_v: f32,
        style_value: &CompiledStyle,
        containing_width: f32,
        font_size: f32,
    ) -> (f32, Option<f32>) {
        let [intrinsic_w, intrinsic_h] = intrinsic;
        let mut content_w = content_w;
        let mut replaced_h: Option<f32> = None;
        let ratio = if intrinsic_w > 0.0 && intrinsic_h > 0.0 {
            // 两轴都已清洗为有限正数，但极小 intrinsic_w（如 1e-30）仍会让
            // 比值溢出为 ∞；按 0 比例回退到固有高，避免污染 content_h。
            let r = intrinsic_h / intrinsic_w;
            if r.is_finite() { r } else { 0.0 }
        } else { 0.0 };
        match (width_css, height_css) {
            (Some(_), None) => {
                if forced_h.is_none() {
                    replaced_h = Some(if ratio > 0.0 { content_w * ratio } else { intrinsic_h });
                }
            }
            (None, Some(value)) => {
                let inner_h = if border_box { (value - chrome_v).max(0.0) } else { value };
                let raw_w = if ratio > 0.0 { inner_h / ratio } else { intrinsic_w };
                let width = if raw_w.is_finite() { raw_w } else { intrinsic_w };
                let min_w = style_value.length_key("minWidth", containing_width, font_size).and_then(sanitize_constraint);
                let max_w = style_value.length_key("maxWidth", containing_width, font_size).and_then(sanitize_constraint);
                content_w = clamp_to(width, min_w, max_w);
            }
            (None, None) => {
                let min_w = style_value.length_key("minWidth", containing_width, font_size).and_then(sanitize_constraint);
                let max_w = style_value.length_key("maxWidth", containing_width, font_size).and_then(sanitize_constraint);
                content_w = clamp_to(intrinsic_w, min_w, max_w);
                replaced_h = Some(intrinsic_h);
            }
            _ => {}
        }
        (content_w, replaced_h)
    }

    /// M342：aspect-ratio 解析与折算冷分支助手（比例字符串解析 + min/max-width clamp）。
    /// M396：比例字符串读取与 `auto`/空值判断也移入本 helper；241-node 场景无
    /// aspect-ratio，调用点只做样式 flag 判断，不会 Liftoff 编译本函数。
    #[cold]
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn apply_aspect_ratio(
        &self,
        index: usize,
        width_css: Option<f32>,
        height_css: Option<f32>,
        forced_any: bool,
        forced_h: Option<f32>,
        content_w: f32,
        content_h: f32,
        style_value: &CompiledStyle,
        containing_width: f32,
        font_size: f32,
    ) -> (f32, Option<f32>) {
        let ratio_text = if crate::layout::WASM_BODY2_FAST {
            if style_value.has_aspect_ratio() { style_value.get(Field::AspectRatio) } else { "" }
        } else {
            self.field(index, Field::AspectRatio)
        };
        if ratio_text.is_empty() || ratio_text == "auto" {
            return (content_w, None);
        }
        let mut parts = ratio_text.split('/');
        let rw = crate::layout::numparse::parse_f32(style::trim_ws(parts.next().unwrap_or(""))).unwrap_or(0.0);
        let rh = match parts.next() {
            Some(value) => crate::layout::numparse::parse_f32(style::trim_ws(value)).unwrap_or(0.0),
            None => 1.0,
        };
        let mut content_w = content_w;
        let mut replaced_h: Option<f32> = None;
        // rw/rh 来自 `rw/rh` 文本解析：`1e-40/1` 之类极小正数会让 per_width
        // 溢出为 ∞，进而 `content_w * ∞` 与 `content_h / ∞` 污染整盒；
        // 非有限比例按「无有效比例」处理（同 aspect-ratio: auto 回退）。
        if rw > 0.0 && rh > 0.0 {
            let per_width = rh / rw;
            if per_width.is_finite() && per_width > 0.0 {
                let width_auto = width_css.is_none() && !forced_any;
                // 高度是否是「确定的」：CSS 写了 height，或外面强制给了高度。
                let height_definite = height_css.is_some() || forced_h.is_some();
                if !height_definite {
                    replaced_h = Some(sanitize_nonnegative(content_w * per_width));
                } else if width_auto {
                    let raw_w = content_h / per_width;
                    let raw_w = if raw_w.is_finite() { raw_w } else { 0.0 };
                    let min_w = style_value.length_key("minWidth", containing_width, font_size).and_then(sanitize_constraint);
                    let max_w = style_value.length_key("maxWidth", containing_width, font_size).and_then(sanitize_constraint);
                    content_w = clamp_to(raw_w, min_w, max_w);
                }
            }
        }
        (content_w, replaced_h)
    }

    /// M342：button 内容垂直居中冷分支助手；返回 (used_h, escaped_bottom-or-None)。
    /// M396：flex/grid/table 按钮排除、定高与余量判断移入本 helper（241-node 场景
    /// 无 button 节点，热路径只做 tag flag 检查，不 Liftoff 编译本函数）。
    #[cold]
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn center_button_content(
        &mut self,
        index: usize,
        inline_content: bool,
        content_x: f32,
        content_y: f32,
        content_w: f32,
        content_h: f32,
        used_h: f32,
        font_size: f32,
        child_base: Option<[f32; 4]>,
        floats: &[FloatBox],
        is_flex_container: bool,
        is_grid_container: bool,
        is_table_container: bool,
        height_definite: bool,
    ) -> (f32, Option<f32>) {
        // Flex/grid/table buttons already center their contents through their
        // own layout algorithm and the CSS align-items/justify-content. Running
        // the inline fallback here would overwrite that layout with an inline
        // flow (e.g. .btn { display:inline-flex; align-items:center } loses both
        // axes and its label lands at the content-box's left/top edge).
        if is_flex_container
            || is_grid_container
            || is_table_container
            || !height_definite
            || !(content_h > used_h + 0.01)
        {
            return (used_h, None);
        }
        let shifted = content_y + (content_h - used_h) / 2.0;
        if inline_content {
            (self.inline_fill(index, content_x, shifted, content_w, content_h, font_size, child_base, false, floats), None)
        } else {
            let (height, escaped) = self.block_fill(index, content_x, shifted, content_w, content_h, font_size, child_base, floats);
            (height, Some(escaped))
        }
    }

    /// M342：-webkit-line-clamp 高度钳制冷分支助手（解析数字 + 行高计算）。
    /// M396：line-clamp 原串读取移入本 helper（241-node 无该字段，热路径不调用）。
    #[cold]
    #[inline(never)]
    fn clamp_content_h_by_line_clamp(
        &self,
        index: usize,
        style_value: &CompiledStyle,
        font_size: f32,
        content_h: f32,
    ) -> f32 {
        let line_clamp_raw = if crate::layout::WASM_BODY2_FAST { style_value.get(Field::WebkitLineClamp) } else { self.field(index, Field::WebkitLineClamp) };
        let mut content_h = content_h;
        if let Ok(limit) = crate::layout::numparse::parse_f32(line_clamp_raw) {
            if limit > 0.0 && limit.is_finite() {
                let line_height = if crate::layout::WASM_BODY6_FAST {
                    self.line_height_of_for_style(index, style_value, font_size)
                } else {
                    self.line_height_of(index, font_size)
                };
                // limit×line_height 可能溢出为 ∞（limit 极大 × 行高极大）：
                // min(x, ∞) 虽等于 x，但 line_height 本身为 NaN 时 min 会丢弃
                // 约束方，结果回退为 NaN——先清洗行高再作乘法。
                let line_height = sanitize_nonnegative(line_height);
                let cap = limit * line_height;
                if cap.is_finite() {
                    content_h = content_h.min(cap);
                }
            }
        }
        content_h
    }
}

#[cfg(test)]
mod audit_inv_tests {
    use super::*;

    #[test]
    fn sanitize_len_rejects_nonfinite_and_clamps_to_cap() {
        assert_eq!(sanitize_len(f32::NAN), 0.0);
        assert_eq!(sanitize_len(f32::INFINITY), 0.0);
        assert_eq!(sanitize_len(f32::NEG_INFINITY), 0.0);
        assert_eq!(sanitize_len(1.0e30), MAX_LAYOUT_LEN);
        assert_eq!(sanitize_len(-1.0e30), -MAX_LAYOUT_LEN);
        assert_eq!(sanitize_len(12.25), 12.25);
        assert_eq!(sanitize_len(-12.25), -12.25, "sanitize_len 保留有限负数（margin 合法负值）");
    }

    #[test]
    fn sanitize_nonnegative_floors_negative_and_nonfinite_to_zero() {
        assert_eq!(sanitize_nonnegative(-5.0), 0.0);
        assert_eq!(sanitize_nonnegative(f32::NAN), 0.0);
        assert_eq!(sanitize_nonnegative(f32::INFINITY), 0.0);
        assert_eq!(sanitize_nonnegative(3.0e30), MAX_LAYOUT_LEN);
        assert_eq!(sanitize_nonnegative(7.5), 7.5);
    }

    #[test]
    fn sanitize_constraint_drops_nonfinite_to_unconstrained() {
        assert_eq!(sanitize_constraint(f32::INFINITY), None);
        assert_eq!(sanitize_constraint(f32::NAN), None);
        assert_eq!(sanitize_constraint(f32::NEG_INFINITY), None);
        assert_eq!(sanitize_constraint(1.0e30), Some(MAX_LAYOUT_LEN));
        assert_eq!(sanitize_constraint(-2.0), Some(-2.0));
    }

    #[test]
    fn sanitize_helpersnever_produce_nonfinite() {
        // 组合语义：清洗后的值再做乘除/加减仍须有限（引擎里 ratio/clamp 链的契约）。
        // MAX_LAYOUT_LEN * 2 远在 f32 范围内，2.0 * MAX_LAYOUT_LEN 有限。
        let big = sanitize_nonnegative(3.0e38);
        assert!(big.is_finite() && big <= MAX_LAYOUT_LEN);
        assert!((big * 2.0).is_finite());
        assert!((sanitize_len(f32::INFINITY) * 1.0e30).is_finite(), "清洗后的 0 乘任何有限值仍有限");
        let zero = sanitize_len(f32::NAN);
        assert!((zero / 0.0).is_nan() || !(zero / 0.0).is_finite(), "0/0 仍 NaN——除法守卫必须在 ratio 处，本 helper 不承诺除数");
        assert!(sanitize_nonnegative(-0.0) == 0.0);
    }
}

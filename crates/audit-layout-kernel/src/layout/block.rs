// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;
use crate::audit_abi::FxHashMap;


/// 浮动盒的 margin box（绝对坐标，已经含四边 margin）：行盒需要避让的区域。
#[derive(Clone, Copy)]
pub(super) struct FloatBox {
    left: bool,
    top: f32,
    bottom: f32,
    x: f32,
    w: f32,
}

impl FloatBox {
    /// 模板 constraintKey.float_env 原料：side(0=left,1=right) + 绝对 x/top/bottom/w（由 cache.rs 转相对根内容原点）。
    pub(super) fn template_parts(&self) -> (u8, f32, f32, f32, f32) {
        (if self.left { 0 } else { 1 }, self.x, self.top, self.bottom, self.w)
    }
    pub(super) fn cache_bits(&self) -> [u32; 5] {
        [
            if self.left { 1 } else { 0 },
            self.top.to_bits(),
            self.bottom.to_bits(),
            self.x.to_bits(),
            self.w.to_bits(),
        ]
    }
}

/// 非负 finite 边界清洗（block 几何）：NaN→0、±∞ 向 0 收（按 CSS 的非有限长度
/// 失效语义回退到 0 贡献），有限负数按调用方约定保留或由上层 max(0) 处理。
/// FloatBox 的 x/w/top/bottom 来自已排版盒的 margin box，正常路径恒 finite；
/// 脏来源只能是上游非有限 CSS 长度（calc(1/0)、`* 1e40`、`100%/0` 等字面量经
/// numparse 落地为 ±∞/NaN，见 box_model 的同名 helper）。
#[inline]
pub(super) fn finite_or_zero(value: f32) -> f32 {
    if value.is_finite() { value } else { 0.0 }
}

#[inline]
fn finite_nonneg(value: f32) -> f32 {
    finite_or_zero(value).max(0.0)
}

/// 给定行盒纵向区间 [top, bottom]，返回相对包含块内容宽度 cw 的左右内缩。
/// 与 float 外盒纵向相交才避让：左浮动累加最大右边界，右浮动取最小左边界。
#[inline(never)]
pub(super) fn float_line_insets(floats: &[FloatBox], cx: f32, cw: f32, top: f32, bottom: f32) -> (f32, f32) {
    // 非有限几何一律按「无避让」处理：NaN 比较全假会让 left_edge/right_edge 停在
    // 初值、再经 clamp(NaN) 传播为 NaN 内缩；±∞ 的 cw 则让 clamp 的上限本身变
    // ±∞。行盒宽度的消费者（inline wrap）对 NaN 会走错折行分支，先在这里收口。
    if floats.is_empty() || bottom <= top || !cx.is_finite() || !cw.is_finite() {
        return (0.0, 0.0);
    }
    let width = cw.max(0.0);
    let mut left_edge = cx;
    let mut right_edge = cx + width;
    for item in floats {
        if top < item.bottom - 0.01 && bottom > item.top + 0.01 {
            if item.left {
                left_edge = left_edge.max(finite_or_zero(item.x) + finite_or_zero(item.w).max(0.0));
            } else {
                right_edge = right_edge.min(finite_or_zero(item.x));
            }
        }
    }
    // 浮动外盒可能比包含块还宽甚至与对侧浮动重叠，左右内缩不能各自吃满整宽
    // 却互不相让——消费者把 (left, right) 叠加成可用行宽时 total > cw 会让
    // wrap 求解退化：内缩总和并进 cw 是保守且与「两浮动重叠时行盒被挤空」
    // 一致的语义（合法布局中两浮动不重叠、且和 ≤ cw 时行为逐位不变）。
    let left = (left_edge - cx).clamp(0.0, width);
    let mut right = ((cx + width) - right_edge).clamp(0.0, width);
    if left + right > width {
        right = (width - left).max(0.0);
    }
    (left, right)
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// M351：block_fill 的 inline 序列扫描冷路径助手（241-node 冷场景块容器无 inline 条目）。
    #[inline(never)]
    fn scan_block_inline_entries(
        &self,
        entries: &[InlineEntry],
        runs_before: &mut FxHashMap<usize, Vec<(usize, usize)>>,
        trailing_runs: &mut Vec<(usize, usize)>,
        saw_text_entry: &mut bool,
    ) {
        let mut pending_run: Option<(usize, usize)> = None;
        let mut pending_visible = false;
        for (entry_index, entry) in entries.iter().enumerate() {
            match entry {
                InlineEntry::Text { text, trim_width, width, .. } => {
                    *saw_text_entry = true;
                    let visible = match text.as_deref() {
                        Some(value) => !style::trim_ws(value).is_empty(),
                        None => trim_width.unwrap_or(*width) > 0.01,
                    };
                    match pending_run.as_mut() {
                        Some((_, end)) => *end = entry_index + 1,
                        None => pending_run = Some((entry_index, entry_index + 1)),
                    }
                    pending_visible |= visible;
                }
                InlineEntry::Element { path } => {
                    let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                    if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                        continue;
                    }
                    if let Some(run) = pending_run.take() {
                        if pending_visible {
                            runs_before.entry(kid).or_default().push(run);
                        }
                        pending_visible = false;
                    }
                }
            }
        }
        if let Some(run) = pending_run.take() {
            if pending_visible {
                trailing_runs.push(run);
            }
        }
    }

    /// M351：block_fill 浮动子盒落位冷路径助手（241-node 冷场景无 float）。
    /// M1505 起 `float` 仅作为垂直 margin 合并分隔边界，不再产生浮动位移；
    /// 保留该助手供参考/回退，不在热路径调用。
    #[allow(dead_code, clippy::too_many_arguments)]
    #[inline(never)]
    fn block_fill_float_child(
        &mut self,
        kid: usize,
        kid_margin: Edges,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        kid_font: f32,
        base: Option<[std::primitive::f32; 4]>,
        cursor: f32,
        floats: &mut Vec<FloatBox>,
        float_value: &str,
    ) {
        let is_left = float_value == "left";
        let width = self.used_content_width(kid, cw, kid_font) + kid_margin.horizontal();
        // 从当前流位置往下找第一个放得下的位置（同带内左右并排）。
        let mut y = cursor.max(cy);
        for _ in 0..64 {
            let mut used_left = 0.0f32;
            let mut used_right = 0.0f32;
            let mut lowest = y + 0.01;
            for item in floats.iter() {
                if item.bottom <= y + 0.01 || item.top >= y + 0.01 {
                    continue;
                }
                if item.left { used_left += item.w; } else { used_right += item.w; }
                lowest = lowest.max(item.bottom);
            }
            let room = cw - used_left - used_right;
            if width <= room + 0.01 || (used_left + used_right) <= 0.01 {
                break;
            }
            y = lowest;
        }
        let mut used_left = 0.0f32;
        let mut used_right = 0.0f32;
        for item in floats.iter() {
            if item.bottom <= y + 0.01 || item.top >= y + 0.01 {
                continue;
            }
            if item.left { used_left += item.w; } else { used_right += item.w; }
        }
        let x = if is_left { cx + used_left } else { cx + cw - used_right - width };
        let laid = self.layout_box(kid, x + kid_margin.left, y + kid_margin.top, cw, ch, kid_font, base, None, &[]);
        floats.push(FloatBox {
            left: is_left,
            top: y,
            bottom: laid.rect[1] + laid.rect[3] + kid_margin.bottom,
            x,
            w: width,
        });
    }

    /// M351：block_fill 行内级子盒（inline-block/flex/grid）冷路径助手（241-node 冷场景无此类子盒）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn block_fill_inline_level_child(
        &mut self,
        kid: usize,
        index: usize,
        kid_margin: Edges,
        kid_font: f32,
        cx: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[std::primitive::f32; 4]>,
        mut cursor: f32,
        mut pending: f32,
        mut first: bool,
        absorbs_top: bool,
    ) -> (f32, f32, bool) {
        let fit = self.used_content_width(kid, cw, kid_font).min((cw - kid_margin.horizontal()).max(0.0));
        let top0 = cursor + (if first && absorbs_top { 0.0 } else { collapse(pending, 0.0) });
        let probe = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, kid_font, base, Some((fit, None)), &[]);
        let kid_style = self.style_of(kid);
        let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
        let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
        let first_child = self.kids_of(kid).iter().copied().find(|k| !self.is_display_none(*k) && !self.is_out_of_flow(*k));
        // 有元素子盒（inline-flex/inline-grid/含元素 inline-block）沿用首子盒底边的合成基线；
        // 纯文本 inline-block 的基线是最后行盒的文本基线，不是底边框（PAT-22）。
        let mut text_baseline = false;
        let base_off = match first_child {
            Some(first_kid) => self.out.get(first_kid).and_then(|slot| slot.as_ref())
                .map(|entry| entry.rect[1] + entry.rect[3] - probe.rect[1])
                .unwrap_or(probe.rect[3]),
            None => match self.nodes.text_metrics(kid) {
                Some(metrics) => {
                    text_baseline = true;
                    let measured_line_ascent = self.nodes.font_metrics(kid)
                        .map(|font| font.line_ascent).unwrap_or(0.0)
                        .max(metrics.line_ascent);
                    let base_ascent = if measured_line_ascent > 0.0 {
                        measured_line_ascent
                    } else {
                        let font_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                        let natural = metrics.normal_line_height.unwrap_or(font_ascent + metrics.descent);
                        let line_box = self.line_height_of(kid, kid_font);
                        (line_box - natural) / 2.0 + font_ascent
                    };
                    kid_border.top + kid_padding.top + base_ascent
                }
                None => probe.rect[3],
            },
        };
        let (strut_ascent, strut_descent) = self.strut_of(index, font_size);
        let lead = (strut_ascent - base_off).max(0.0);
        let outer = probe.rect[3] + kid_margin.top + kid_margin.bottom;
        // 行内块原子行盒：上沿取 max(strut 上沿, 项上沿+上外边距)，下沿取
        // max(strut 下沿, 项下沿+下外边距)；纯文本基线的行高由两侧共同撑起。
        let line_box = if text_baseline {
            let item_ascent = base_off + kid_margin.top;
            let item_descent = (probe.rect[3] - base_off).max(0.0) + kid_margin.bottom;
            strut_ascent.max(item_ascent) + strut_descent.max(item_descent)
        } else {
            self.line_height_of(index, font_size).max(lead + outer)
        };
        let top_offset = if text_baseline {
            let item_ascent = base_off + kid_margin.top;
            strut_ascent.max(item_ascent) - base_off
        } else {
            lead + kid_margin.top
        };
        // 块容器里的行内级子盒同受 text-align/direction 影响（原实现一律贴左）。
        let rtl = self.field_keyword(index, Field::Direction, "ltr") == "rtl";
        let align = match self.field_keyword(index, Field::TextAlign, "start") {
            "start" => if rtl { "right" } else { "left" },
            "end" => if rtl { "left" } else { "right" },
            "-webkit-center" => "center",
            other => other,
        };
        let line_width = fit + kid_padding.horizontal() + kid_border.horizontal() + kid_margin.horizontal();
        let aligned = match align {
            "center" => ((cw - line_width) / 2.0).max(0.0),
            "right" | "end" => (cw - line_width).max(0.0),
            _ => 0.0,
        };
        let x = cx + aligned + kid_margin.left;
        let laid = self.layout_box(kid, x, top0 + top_offset, cw, ch, kid_font, base, Some((fit, None)), &[]);
        let used = if text_baseline {
            top_offset + laid.rect[3]
        } else {
            lead + laid.rect[3] + kid_margin.top + kid_margin.bottom
        };
        cursor = top0 + line_box.max(used);
        pending = 0.0;
        first = false;
        (cursor, pending, first)
    }

    /// M351：block_fill 裸行内元素子盒冷路径助手（241-node 冷场景无 display:inline 子盒）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn block_fill_bare_inline_child(
        &mut self,
        kid: usize,
        index: usize,
        kid_margin: Edges,
        kid_font: f32,
        cx: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[std::primitive::f32; 4]>,
        mut cursor: f32,
        mut pending: f32,
        mut first: bool,
        absorbs_top: bool,
    ) -> (f32, f32, bool) {
        let top = cursor + (if first && absorbs_top { 0.0 } else { collapse(pending, 0.0) });
        let fit = self.used_content_width(kid, cw, kid_font);
        // 块容器里混有块级兄弟时，行内元素会被包进匿名块盒；这一行同样受
        // text-align 影响。旧实现一律贴 cx，居中容器里的裸 <span> 会跑到左边。
        let rtl = self.field_keyword(index, Field::Direction, "ltr") == "rtl";
        let align = match self.field_keyword(index, Field::TextAlign, "start") {
            "start" => if rtl { "right" } else { "left" },
            "end" => if rtl { "left" } else { "right" },
            "-webkit-center" => "center",
            other => other,
        };
        let line_width = fit + kid_margin.horizontal();
        let aligned = match align {
            "center" => ((cw - line_width) / 2.0).max(0.0),
            "right" | "end" => (cw - line_width).max(0.0),
            _ => 0.0,
        };
        let x = cx + aligned + kid_margin.left;
        match self.nodes.text_metrics(kid).cloned() {
            Some(metrics) => {
                let child_line_height = self.line_height_of(kid, kid_font);
                let child_ascent = if metrics.line_ascent > 0.0 {
                    metrics.line_ascent
                } else {
                    let font_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                    let natural = metrics.normal_line_height.unwrap_or(font_ascent + metrics.descent);
                    (child_line_height - natural) / 2.0 + font_ascent
                };
                // 混有块级兄弟时裸行内元素进匿名块：按基线对齐到父块 strut（CSS 2.1 §10.8）。
                // M1505: shared baseline = max(parent strut ascent, child ascent);
                // line box = max ascent + max descent.
                let (parent_ascent, parent_descent) = self.strut_of(index, font_size);
                let shared_ascent = parent_ascent.max(child_ascent);
                let baseline = top + shared_ascent;
                let child_top = baseline - child_ascent;
                self.layout_box(kid, x, child_top, cw, ch, kid_font, base, Some((fit, None)), &[]);
                // Chrome 对外报的 inline 盒是字体盒（ascent+descent），基线在行盒基线上。
                let mut box_h = metrics.ascent + metrics.descent;
                if box_h <= 0.0 {
                    box_h = metrics.normal_line_height.filter(|value| *value > 0.0).unwrap_or(0.0);
                }
                let box_top = child_top + (child_line_height - box_h) / 2.0;
                if let Some(entry) = self.out[kid].as_mut() {
                    entry.rect = [x, box_top, metrics.width, box_h];
                    entry.content = [x, box_top, metrics.width, box_h];
                }
                // 行盒高：父 strut 与子行内盒按基线对齐后的上/下沿各自取大求和。
                let line_box = shared_ascent
                    + parent_descent.max(child_line_height - child_ascent);
                cursor = top + line_box;
            }
            None => {
                // display:inline 内含块级子盒（CSS 2.1 §9.2.1.1 block-in-inline）：块子盒在包含块内容宽里排版，
                // 不能按 max-content 的 fit 强塞 forced 宽（否则 fit 比父内宽多出 border/padding 差时行内壳与块子盒
                // 一起超宽、该折行的文本不折行，如 Flippy .mode-copy 得 154 而非父内容宽 152）。
                let has_block_child = self.kids_of(kid).iter().copied()
                    .any(|c| !self.is_display_none(c) && !self.is_out_of_flow(c) && !self.is_inline_display(c));
                let forced = if has_block_child { None } else { Some((fit, None)) };
                let bx = if has_block_child { cx + kid_margin.left } else { x };
                let laid = self.layout_box(kid, bx, top, cw, ch, kid_font, base, forced, &[]);
                cursor = laid.rect[1] + laid.rect[3];
            }
        }
        pending = 0.0;
        first = false;
        (cursor, pending, first)
    }

    /// M426：block_fill 单子在流子盒处理冷路径助手（按 M405 计划；241-node FULL 场景中的容器
    /// 子盒全为脱流绝对定位，从不进入这里）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn block_fill_flow_child(
        &mut self,
        index: usize,
        kid: usize,
        kid_style: &CompiledStyle,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[std::primitive::f32; 4]>,
        mut cursor: f32,
        mut pending: f32,
        mut first: bool,
        absorbs_top: bool,
        mut anon_lines_started: bool,
        floats: &mut Vec<FloatBox>,
        runs_before: &FxHashMap<usize, Vec<(usize, usize)>>,
    ) -> (f32, f32, bool, bool) {
        if let Some(runs) = runs_before.get(&kid) {
            self.lay_anonymous_runs(
                index, runs, cx, cw, ch, font_size, base, floats,
                &mut cursor, &mut pending, &mut first, absorbs_top, &mut anon_lines_started,
            );
        }
        let kid_font = self.font_size_of(kid, font_size);
        let kid_margin = self.margin_edges(kid, kid_style, cw, kid_font);
        let margin_top = finite_or_zero(kid_margin.top);
        let margin_bottom = finite_or_zero(kid_margin.bottom);

        // 块容器里的**行内级**子盒（inline-flex / inline-grid / inline-block）：要包成匿名块
        // 并建行内格式化上下文（CSS 2.1 §9.2.1.1）：宽度收缩到内容宽，按合成基线（第一个
        // 在流子盒的底边；flex 容器的基线取自第一个弹性项）对齐到容器 strut。少了这条
        // .brand 会矮 6.5px——打砖块/水果忍者首页因此整页下移 3.28px。
        // M1505: inline tokens are never float/clear margin-collapse boundaries.
        let kid_display = self.display_of(kid);
        if kid_display.starts_with("inline") && kid_display != "inline" {
            let (new_cursor, new_pending, new_first) = self.block_fill_inline_level_child(
                kid, index, kid_margin, kid_font, cx, cw, ch, font_size, base, cursor, pending, first, absorbs_top,
            );
            return (new_cursor, new_pending, new_first, anon_lines_started);
        }

        // 块容器里的裸行内元素：对外报**文字盒**，但内容仍要真排一遍——
        // 只 record 一个字体盒的话，它既没有行盒（绘制端画不出来），也没有 text-align。
        if kid_display == "inline" && self.intrinsic_chrome(kid, cw, font_size) <= 0.01 {
            let (new_cursor, new_pending, new_first) = self.block_fill_bare_inline_child(
                kid, index, kid_margin, kid_font, cx, cw, ch, font_size, base, cursor, pending, first, absorbs_top,
            );
            return (new_cursor, new_pending, new_first, anon_lines_started);
        }

        // M1505: float / clear are collapse boundaries only (no float displacement;
        // `float`/`clear` have no StyleRecord slot in ABI v2). Adjoining margins
        // across them never collapse.
        let float_value = self.field_keyword(kid, Field::Float, "none");
        let floated = matches!(float_value, "left" | "right" | "inline-start" | "inline-end");
        let clear_value = kid_style.field_keyword(Field::Clear, "none");
        let clearance = !clear_value.is_empty() && clear_value != "none";
        if floated || clearance {
            let flow_top = finite_or_zero(cursor) + finite_or_zero(pending) + margin_top;
            let child_floats: &[FloatBox] = if self.is_bfc_root(kid) { &[] } else { &floats[..] };
            let laid = self.layout_box(kid, cx + finite_or_zero(kid_margin.left), flow_top, cw, ch, font_size, base, None, child_floats);
            let child_h = finite_nonneg(laid.rect[3]);
            if floated {
                cursor = finite_or_zero(flow_top + child_h + margin_bottom);
                pending = 0.0;
            } else {
                cursor = finite_or_zero(flow_top + child_h);
                pending = margin_bottom;
            }
            first = false;
            return (cursor, pending, first, anon_lines_started);
        }

        // M1505: adjacent in-flow block siblings collapse their adjoining margins
        // (`max(positive) + min(negative)`); empty blocks (zero height, zero
        // vertical border/padding, non-clipping, no flow content) collapse through
        // and join the running margin chain without advancing the cursor.
        let gap = collapse(finite_or_zero(pending), margin_top);
        let flow_top = finite_or_zero(cursor) + gap;
        let child_floats: &[FloatBox] = if self.is_bfc_root(kid) { &[] } else { &floats[..] };
        let laid = self.layout_box(kid, cx + finite_or_zero(kid_margin.left), flow_top, cw, ch, font_size, base, None, child_floats);
        let child_h = finite_nonneg(laid.rect[3]);
        let collapses_through = child_h == 0.0
            && !kid_style.clips_overflow()
            && self.block_border_padding_vertical_zero(kid, kid_style, cw, kid_font)
            && self.is_flow_empty_block(kid);
        if collapses_through {
            pending = collapse(collapse(finite_or_zero(pending), margin_top), margin_bottom);
        } else {
            cursor = finite_or_zero(flow_top + child_h);
            pending = margin_bottom;
        }
        first = false;
        (cursor, pending, first, anon_lines_started)
    }

    /// M1505: block_fill 末尾匿名行与最终高度结算（pending 折叠保证金计入父块自动高度，
    /// 不再向父级逃逸做父子折叠）。返回 (内容高度, 0)。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn block_fill_tail(
        &mut self,
        index: usize,
        trailing_runs: &[(usize, usize)],
        cx: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[std::primitive::f32; 4]>,
        floats: &[FloatBox],
        absorbs_top: bool,
        mut anon_lines_started: bool,
        cy: f32,
        mut cursor: f32,
        mut pending: f32,
        mut first: bool,
    ) -> (std::primitive::f32, std::primitive::f32) {
        if !trailing_runs.is_empty() {
            self.lay_anonymous_runs(
                index, trailing_runs, cx, cw, ch, font_size, base, floats,
                &mut cursor, &mut pending, &mut first, absorbs_top, &mut anon_lines_started,
            );
        }
        let total = finite_or_zero(cursor) + finite_or_zero(pending) - finite_or_zero(cy);
        (if total > 0.0 { total } else { 0.0 }, 0.0)
    }

    /// M1505：判断块容器是否没有任何在流内容（对应 JS `flowEmpty`）：
    /// 无自身非空文本、无可见 inline 条目、无非折叠穿透的在流子盒。
    fn is_flow_empty_block(&self, index: usize) -> bool {
        if !style::trim_ws(self.nodes.text(index)).is_empty() {
            return false;
        }
        for entry in self.inline_of(index) {
            match entry {
                InlineEntry::Text { width, trim_width, text, advance_only, .. } => {
                    let measured = finite_or_zero(trim_width.unwrap_or(*width));
                    let visible = match text.as_deref() {
                        Some(value) => !style::trim_ws(value).is_empty(),
                        None => measured > 0.01,
                    };
                    if visible || (*advance_only && measured > 0.01) {
                        return false;
                    }
                }
                InlineEntry::Element { path } => {
                    let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                    let kid_style = self.style_of(kid);
                    if !kid_style.is_display_none() && !kid_style.is_out_of_flow() {
                        return false;
                    }
                }
            }
        }
        for kid in self.kids_of(index).iter().copied() {
            let kid_style = self.style_of(kid);
            if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                continue;
            }
            if kid_style.is_inline_display() {
                return false;
            }
            if kid_style.is_flex_container() || kid_style.is_grid_container() || kid_style.is_table_container() {
                return false;
            }
            let float_value = kid_style.field_keyword(Field::Float, "none");
            if matches!(float_value, "left" | "right" | "inline-start" | "inline-end") {
                return false;
            }
            let clear_value = kid_style.field_keyword(Field::Clear, "none");
            if !clear_value.is_empty() && clear_value != "none" {
                return false;
            }
            if !self.block_child_can_collapse_through_style(kid, kid_style) {
                return false;
            }
            if !self.is_flow_empty_block(kid) {
                return false;
            }
        }
        true
    }

    fn block_child_can_collapse_through_style(&self, index: usize, style_value: &CompiledStyle) -> bool {
        let font_size = self.font_size_of(index, 16.0);
        let padding = self.padding_edges(index, style_value, 0.0, font_size);
        let border = self.border_edges(index, style_value, 0.0, font_size);
        if finite_or_zero(padding.top) != 0.0 || finite_or_zero(padding.bottom) != 0.0
            || finite_or_zero(border.top) != 0.0 || finite_or_zero(border.bottom) != 0.0
        {
            return false;
        }
        if style_value.clips_overflow() {
            return false;
        }
        if style_value.height_len(0.0, font_size).map(|value| value > 0.0).unwrap_or(false) {
            return false;
        }
        if style_value.min_height_len(0.0, font_size).map(|value| value > 0.0).unwrap_or(false) {
            return false;
        }
        true
    }

    fn block_border_padding_vertical_zero(&self, index: usize, style_value: &CompiledStyle, cw: f32, font: f32) -> bool {
        let padding = self.padding_edges(index, style_value, cw, font);
        let border = self.border_edges(index, style_value, cw, font);
        finite_or_zero(padding.top) == 0.0
            && finite_or_zero(padding.bottom) == 0.0
            && finite_or_zero(border.top) == 0.0
            && finite_or_zero(border.bottom) == 0.0
    }

    /// 普通流堆叠。返回用掉的内容高度。
    pub(super) fn block_fill(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[std::primitive::f32; 4]>,
        inherited_floats: &[FloatBox],
    ) -> (std::primitive::f32, std::primitive::f32) {
        let entries = self.inline_of(index);
        let self_text_empty = style::trim_ws(self.nodes.text(index)).is_empty();
        // M351：无子盒、无自身文本、无 inline 条目的叶子盒直接返回 (0, 0)，与下方
        // 第一轮 `first` 仍为 true 时的返回逐位一致（241-node 冷场景 173 个向量叶）。
        if self.kids_of(index).is_empty() && self_text_empty && entries.is_empty() {
            return (0.0, 0.0);
        }
        let style_value = self.style_of(index);
        let font_size = self.font_size_of(index, font);
        let padding = self.padding_edges(index, &style_value, cw, font_size);
        let border = self.border_edges(index, &style_value, cw, font_size);
        let self_bfc_root = self.is_bfc_root(index);
        // M1505: parent-child margin collapse is not implemented; every child's
        // top margin stays inside the parent (start pending at 0).
        let _ = (border.top, padding.top, self_bfc_root);
        let absorbs_top = false;

        // 浮动：贴在当前流位置，按左/右并排；浮动不推进 cursor、也不撑高父盒。
        // 继承同一 BFC 祖先块已登记的浮动盒；后续普通块子盒的行盒也要按它们避让。
        let mut floats: Vec<FloatBox> = if inherited_floats.is_empty() { Vec::new() } else { clone_float_boxes(inherited_floats) };

        // 块容器自身文本/行内子盒与块级子盒混排（CSS 2.1 §9.2.1.1）：连续的行内级内容
        // 要包成匿名块盒，再与块级子盒按 DOM 顺序依次堆叠。按 inline 序列把文本段归属到
        // 其后的第一个在流子盒，没有后继的归到末尾；脱流元素不打断匿名块。
        let own_text = !self_text_empty;
        let mut runs_before: FxHashMap<usize, Vec<(usize, usize)>> = FxHashMap::default();
        let mut trailing_runs: Vec<(usize, usize)> = Vec::new();
        let mut saw_text_entry = false;
        if !entries.is_empty() {
            self.scan_block_inline_entries(entries, &mut runs_before, &mut trailing_runs, &mut saw_text_entry);
        }
        let own_text_fallback = own_text && !saw_text_entry;
        let mut anon_lines_started = false;

        let mut cursor = cy;
        let mut pending = 0.0f32;
        let mut first = true;
        if own_text_fallback {
            // 合成请求缺 inline 文本条目时，用 textMetrics 退路把容器自身文本排成匿名块。
            let top = cursor + if first && absorbs_top { 0.0 } else { collapse(pending, 0.0) };
            let height = self.inline_fill_own_text(index, cx, top, cw, ch, font_size, base, &floats);
            cursor = top + height;
            pending = 0.0;
            first = false;
        }
        for kid in self.kids_of(index).iter().copied() {
            let kid_style = self.style_of(kid);
            if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                continue;
            }
            let (new_cursor, new_pending, new_first, new_anon) = self.block_fill_flow_child(
                index, kid, kid_style, cx, cy, cw, ch, font_size, base, cursor, pending, first, absorbs_top,
                anon_lines_started, &mut floats, &runs_before,
            );
            cursor = new_cursor;
            pending = new_pending;
            first = new_first;
            anon_lines_started = new_anon;
        }
        self.block_fill_tail(
            index, &trailing_runs, cx, cw, ch, font_size, base, &floats,
            absorbs_top, anon_lines_started,
            cy, cursor, pending, first,
        )
    }

    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn lay_anonymous_runs(
        &mut self,
        index: usize,
        runs: &[(usize, usize)],
        cx: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[std::primitive::f32; 4]>,
        floats: &[FloatBox],
        cursor: &mut std::primitive::f32,
        pending: &mut std::primitive::f32,
        first: &mut bool,
        absorbs_top: bool,
        anon_lines_started: &mut bool,
    ) {
        for &(start, end) in runs {
            let top = *cursor + if *first && absorbs_top { 0.0 } else { collapse(*pending, 0.0) };
            let height = self.inline_fill_anon_run(
                index, cx, top, cw, ch, font_size, base, floats, start, end, *anon_lines_started,
            );
            *anon_lines_started = true;
            *cursor = top + height;
            *pending = 0.0;
            *first = false;
        }
    }
}

/// M351：block_fill 的 clear 冷路径助手；等价于原 float_bottom + below > cursor 推进。
/// M1505 起 float 列表不再产生真实浮动，保留供旧测试/参考调用。
#[allow(dead_code)]
#[inline(never)]
fn block_fill_clear_child(floats: &[FloatBox], clear: &str, cursor: f32, pending: f32) -> (f32, f32) {
    let clear_left = clear == "left" || clear == "both";
    let clear_right = clear == "right" || clear == "both";
    let mut bottom = cursor;
    for item in floats {
        if (item.left && clear_left) || (!item.left && clear_right) {
            // 非有限 float.bottom（上游溢出）不能把 cursor 拖成 ∞/NaN：
            // 清洗后按 0 底边参与比较，finite 行为逐位不变。
            bottom = bottom.max(finite_or_zero(item.bottom));
        }
    }
    if bottom > cursor {
        (bottom, 0.0)
    } else {
        (cursor, pending)
    }
}

/// M426：block_fill 继承浮动列表拷贝冷路径助手（按 M405 计划；241-node FULL 场景
/// inherited_floats 恒空）。
#[inline(never)]
fn clone_float_boxes(src: &[FloatBox]) -> Vec<FloatBox> {
    src.to_vec()
}


#[cfg(test)]
mod float_inline_tests {
    use super::{block_fill_clear_child, finite_or_zero, float_line_insets, FloatBox};

    #[test]
    fn float_line_insets_respects_side_margins_and_vertical_overlap() {
        let left = FloatBox { left: true, top: 16.0, bottom: 172.0, x: 16.0, w: 156.0 };
        let right = FloatBox { left: false, top: 16.0, bottom: 100.0, x: 356.0, w: 140.0 };
        // 行盒 16..48 与两个浮动都纵向相交：左内缩 156（外盒 16..172），右内缩 140（496-356）。
        assert_eq!(float_line_insets(&[left, right], 16.0, 480.0, 16.0, 48.0), (156.0, 140.0));
        // 行盒 144..176 仍与左浮动底边 172 相交（第 5 行），右浮动已结束。
        assert_eq!(float_line_insets(&[left, right], 16.0, 480.0, 144.0, 176.0), (156.0, 0.0));
        // 行盒 176..208 完全不与左浮动相交（底边 172），恢复整宽。
        assert_eq!(float_line_insets(&[left, right], 16.0, 480.0, 176.0, 208.0), (0.0, 0.0));
        // 无 float 快速返回 0；行盒恰好贴着浮动上沿不算相交。
        assert_eq!(float_line_insets(&[], 16.0, 480.0, 0.0, 32.0), (0.0, 0.0));
        assert_eq!(float_line_insets(&[left], 16.0, 480.0, 0.0, 16.0), (0.0, 0.0));
    }

    #[test]
    fn float_line_insets_nonfinite_geometry_is_zero_inset_and_no_panic() {
        let left = FloatBox { left: true, top: 16.0, bottom: 172.0, x: 16.0, w: 156.0 };
        // 非有限 cx/cw：NaN 的 clamp 本会透传 NaN 内缩，∞ 上限会吃满整宽——
        // 两者都被收口为无避让，且不 panic（clamp 对 NaN 不 panic，但对
        // min>max 才 panic；这里 min=0、max=cw.max(0)，∞ 分支曾能返回 (∞, _))。
        assert_eq!(float_line_insets(&[left], f32::NAN, 480.0, 16.0, 48.0), (0.0, 0.0));
        assert_eq!(float_line_insets(&[left], f32::INFINITY, 480.0, 16.0, 48.0), (0.0, 0.0));
        assert_eq!(float_line_insets(&[left], 16.0, f32::NAN, 16.0, 48.0), (0.0, 0.0));
        assert_eq!(float_line_insets(&[left], 16.0, f32::INFINITY, 16.0, 48.0), (0.0, 0.0));
        // NaN 行盒区间：bottom <= top 恒假，且区间比较全假——显式守卫保证 (0,0)。
        assert_eq!(float_line_insets(&[left], 16.0, 480.0, f32::NAN, f32::NAN), (0.0, 0.0));
        // 浮动外盒非有限：x/w/bottom 各取一例，最终内缩必须是有限值。
        let bads = [
            FloatBox { left: true, top: 16.0, bottom: f32::INFINITY, x: 16.0, w: 156.0 },
            FloatBox { left: true, top: 16.0, bottom: 172.0, x: f32::NAN, w: 156.0 },
            FloatBox { left: true, top: 16.0, bottom: 172.0, x: 16.0, w: f32::INFINITY },
            FloatBox { left: false, top: 16.0, bottom: 172.0, x: f32::NEG_INFINITY, w: 10.0 },
        ];
        for bad in bads {
            let (l, r) = float_line_insets(&[bad], 16.0, 480.0, 16.0, 48.0);
            assert!(l.is_finite() && r.is_finite(), "non-finite float leaked into insets: ({l}, {r})");
            assert!(l >= 0.0 && r >= 0.0 && l + r <= 480.0, "insets out of range: ({l}, {r})");
        }
    }

    #[test]
    fn float_line_insets_overlapping_floats_do_not_exceed_containing_width() {
        // 左浮动外盒 300 宽 + 右浮动左界在 180，两侧声明内缩和 492 > cw 480：
        // 收口后和恰为 cw（左先取 300，右只剩 180），且保持合法路径不变。
        let left = FloatBox { left: true, top: 0.0, bottom: 100.0, x: 0.0, w: 300.0 };
        let right = FloatBox { left: false, top: 0.0, bottom: 100.0, x: 180.0, w: 300.0 };
        let (l, r) = float_line_insets(&[left, right], 0.0, 480.0, 0.0, 32.0);
        assert_eq!((l, r), (300.0, 180.0));
        assert!(l + r <= 480.0);
    }

    #[test]
    fn finite_or_zero_rejects_nonfinite_and_keeps_finite() {
        assert_eq!(finite_or_zero(f32::NAN), 0.0);
        assert_eq!(finite_or_zero(f32::INFINITY), 0.0);
        assert_eq!(finite_or_zero(f32::NEG_INFINITY), 0.0);
        assert_eq!(finite_or_zero(-12.5), -12.5);
        assert_eq!(finite_or_zero(0.0), 0.0);
    }

    #[test]
    fn block_fill_clear_child_ignores_nonfinite_float_bottom() {
        let floats = [
            FloatBox { left: true, top: 0.0, bottom: f32::INFINITY, x: 0.0, w: 10.0 },
            FloatBox { left: false, top: 0.0, bottom: f32::NAN, x: 0.0, w: 10.0 },
            FloatBox { left: true, top: 0.0, bottom: 40.0, x: 0.0, w: 10.0 },
        ];
        assert_eq!(block_fill_clear_child(&floats, "left", 10.0, 5.0), (40.0, 0.0), "只有有限左底边参与 clear");
        assert_eq!(block_fill_clear_child(&floats, "right", 10.0, 5.0), (10.0, 5.0), "右浮底边非有限 → 不推进");
        assert_eq!(block_fill_clear_child(&floats[..1], "both", 10.0, 5.0), (10.0, 5.0), "纯 ∞ 浮动不把 cursor 拖成 ∞");
    }
}

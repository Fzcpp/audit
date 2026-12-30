// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;
use super::intrinsic::text_min_content_width;
use super::inline::{can_break_between_fast, char_is_whitespace_fast};
use super::text::can_break_between;

/// M1223：非有限浮点（NaN/±Inf）归零、有限值不变；字距/字宽/advance 等
/// 平台与样式输入可被未信任风格污染，归一后布局算术只见有限数。
#[inline]
fn finite_or_zero(value: f32) -> f32 {
    if value.is_finite() { value } else { 0.0 }
}

#[inline]
fn finite_nonneg(value: f32) -> f32 {
    let value = finite_or_zero(value);
    if value > 0.0 { value } else { 0.0 }
}

#[inline]
fn sat_add_nonneg(a: f32, b: f32) -> f32 {
    let sum = finite_nonneg(a) + finite_nonneg(b);
    if sum.is_finite() { sum } else { f32::MAX }
}

/// flex 对齐关键字分类（fast 路径避免每 item 分配 String）。
const FLEX_ALIGN_OTHER: u8 = 0;
const FLEX_ALIGN_STRETCH: u8 = 1;
const FLEX_ALIGN_BASELINE: u8 = 2;
const FLEX_ALIGN_CENTER: u8 = 3;
const FLEX_ALIGN_FLEX_END: u8 = 4;
const FLEX_ALIGN_END: u8 = 5;

#[inline]
fn flex_align_kind_of(align: &str) -> u8 {
    match align {
        "stretch" => FLEX_ALIGN_STRETCH,
        "baseline" => FLEX_ALIGN_BASELINE,
        "center" => FLEX_ALIGN_CENTER,
        "flex-end" => FLEX_ALIGN_FLEX_END,
        "end" => FLEX_ALIGN_END,
        _ => FLEX_ALIGN_OTHER,
    }
}

#[inline]
fn flex_align_is_stretch(align: &str, align_kind: u8) -> bool {
    if crate::layout::INLINE_BOX_FLEX_FAST { align_kind == FLEX_ALIGN_STRETCH } else { align == "stretch" }
}

#[inline]
fn flex_align_is_baseline(align: &str, align_kind: u8) -> bool {
    if crate::layout::INLINE_BOX_FLEX_FAST { align_kind == FLEX_ALIGN_BASELINE } else { align == "baseline" }
}

/// 把一段非换行匿名文本单元并入 units（空白折叠/可断点/词拼接语义与原实现一致）。
#[inline]
#[allow(clippy::too_many_arguments)]
fn push_anon_unit(
    units: &mut Vec<AnonUnit>,
    prev_kept: &mut Option<char>,
    text_offset: usize,
    start_local: usize,
    end_local: usize,
    ch: char,
    advance_in: f32,
    space: bool,
) {
    // M1223：advance 非有限（NaN/±Inf）或负数归零，防止污染折行宽累加与行盒宽；
    // start/end 未信任 offsets 以 saturating_add 饱和，避免 usize 溢出回绕成倒序区间。
    let advance = finite_nonneg(advance_in);
    let end_local = end_local.max(start_local);
    let breakable = match *prev_kept {
        Some(previous) => if crate::layout::WASM_BODY3_FAST { can_break_between_fast(previous, ch) } else { can_break_between(previous, ch) },
        None => false,
    };
    let abs_start = text_offset.saturating_add(start_local);
    let abs_end = text_offset.saturating_add(end_local).max(abs_start);
    let last_is_word = units.last().map(|unit| !unit.space && !unit.force_break).unwrap_or(false);
    if space {
        if last_is_word {
            units.push(AnonUnit { start: abs_start, end: abs_end, width: advance, space: true, force_break: false });
        }
    } else if let Some(last) = units.last_mut() {
        if last.space || last.force_break || breakable {
            units.push(AnonUnit { start: abs_start, end: abs_end, width: advance, space: false, force_break: false });
        } else {
            last.end = abs_end.max(last.start);
            last.width = sat_add_nonneg(last.width, advance);
        }
    } else {
        units.push(AnonUnit { start: abs_start, end: abs_end, width: advance, space: false, force_break: false });
    }
    *prev_kept = Some(ch);
}


/// flex 匿名文本 item 的文本源：trim 后的字符区间、行高与首基线偏移。
#[derive(Clone, Copy)]
struct AnonText<'a> {
    text_offset: usize,
    trim_start: usize,
    trim_end: usize,
    /// 绝对字符偏移（相对 node.text），首尾空白已裁。
    start: usize,
    end: usize,
    /// trim 后的自然宽度（未收缩时的匿名 item 主轴宽）。
    max_content: f32,
    base_ascent: f32,
    line_height: f32,
    text: Option<&'a str>,
    advances: Option<&'a [f32]>,
}

#[derive(Clone, Copy)]
struct AnonLine {
    start: usize,
    end: usize,
    width: f32,
}

#[derive(Clone, Copy)]
struct AnonUnit {
    start: usize,
    end: usize,
    width: f32,
    space: bool,
    force_break: bool,
}

/// 把匿名 flex 文本 item 的字符区间按可用宽折成若干行（与行内断行同一套断点规则：
/// 拉丁整词不断、CJK 逐字可断、空白折叠；nowrap/pre 不折）。单行时宽度沿用 item.main。
fn wrap_anon_lines(anon: &AnonText, max_width_in: f32, nowrap: bool, preserve: bool) -> Vec<AnonLine> {
    // M1223：max_width 非有限归零（Inf 会让所有单元同行；有限正值不变）。
    let max_width = finite_nonneg(max_width_in);
    let single = AnonLine { start: anon.start.min(anon.end), end: anon.end.max(anon.start), width: max_width };
    if nowrap {
        return vec![single];
    }
    let (Some(text), Some(advances)) = (anon.text, anon.advances) else {
        return vec![single];
    };
    if anon.trim_end <= anon.trim_start || text.is_empty() || advances.is_empty() {
        return Vec::new();
    }
    let mut units: Vec<AnonUnit> = if crate::layout::WASM_BODY2_FAST {
        Vec::with_capacity((anon.trim_end.saturating_sub(anon.trim_start)).min(32).max(1))
    } else {
        Vec::new()
    };
    let mut prev_kept: Option<char> = None;
    if crate::layout::INLINE_BOX_FLEX_FAST {
        let mut iter = text
            .chars()
            .enumerate()
            .skip(anon.trim_start)
            .take_while(|&(idx, _)| idx < anon.trim_end)
            .peekable();
        while let Some((i, ch)) = iter.next() {
            if ch == '\r' {
                continue;
            }
            let advance = finite_nonneg(advances.get(i).copied().unwrap_or(0.0));
            let start_local = i;
            let space = if crate::layout::WASM_BODY3_FAST { char_is_whitespace_fast(ch) } else { ch.is_whitespace() };
            if preserve && ch == '\n' {
                units.push(AnonUnit {
                    start: anon.text_offset + start_local,
                    end: anon.text_offset + start_local,
                    width: 0.0,
                    space: false,
                    force_break: true,
                });
                prev_kept = None;
                continue;
            }
            let mut end_local = i + 1;
            if space && !preserve {
                while let Some(&(next_idx, next)) = iter.peek() {
                    let next_space = if crate::layout::WASM_BODY3_FAST { char_is_whitespace_fast(next) } else { next.is_whitespace() };
                    if !next_space || next == '\r' {
                        break;
                    }
                    iter.next();
                    end_local = next_idx + 1;
                }
            }
            push_anon_unit(&mut units, &mut prev_kept, anon.text_offset, start_local, end_local, ch, advance, space);
        }
    } else {
        let chars: Vec<char> = text.chars().collect();
        if chars.is_empty() {
            return Vec::new();
        }
        let mut i = anon.trim_start;
        while i < anon.trim_end {
            let ch = chars.get(i).copied().unwrap_or(' ');
            if ch == '\r' {
                i += 1;
                continue;
            }
            let advance = finite_nonneg(advances.get(i).copied().unwrap_or(0.0));
            let start_local = i;
            let space = ch.is_whitespace();
            if preserve && ch == '\n' {
                units.push(AnonUnit {
                    start: anon.text_offset + start_local,
                    end: anon.text_offset + start_local,
                    width: 0.0,
                    space: false,
                    force_break: true,
                });
                prev_kept = None;
                i += 1;
                continue;
            }
            let mut end_local = i + 1;
            if space && !preserve {
                while end_local < anon.trim_end {
                    let next = chars.get(end_local).copied().unwrap_or(' ');
                    if !next.is_whitespace() || next == '\r' {
                        break;
                    }
                    end_local += 1;
                }
            }
            i = end_local;
            push_anon_unit(&mut units, &mut prev_kept, anon.text_offset, start_local, end_local, ch, advance, space);
        }
    }
    let limit = max_width.max(0.0);
    let mut lines: Vec<AnonLine> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(2) } else { Vec::new() };
    let mut current: Vec<AnonUnit> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(8) } else { Vec::new() };
    let mut used = 0.0f32;
    fn flush(current: &mut Vec<AnonUnit>, used: &mut f32, lines: &mut Vec<AnonLine>) {
        while current.last().map(|unit| unit.space).unwrap_or(false) {
            if let Some(removed) = current.pop() {
                *used -= removed.width;
            }
        }
        if let (Some(first), Some(last)) = (current.first(), current.last()) {
            if last.end > first.start {
                lines.push(AnonLine { start: first.start, end: last.end.max(first.start), width: finite_nonneg(*used) });
            }
        }
        current.clear();
        *used = 0.0;
    }
    for unit in units {
        if unit.force_break {
            flush(&mut current, &mut used, &mut lines);
            continue;
        }
        if unit.space {
            if current.is_empty() {
                continue;
            }
            current.push(unit);
            used += unit.width;
            continue;
        }
        if !current.is_empty() && used + unit.width > limit + 0.05 {
            flush(&mut current, &mut used, &mut lines);
        }
        current.push(unit);
        used += unit.width;
    }
    flush(&mut current, &mut used, &mut lines);
    if lines.is_empty() { vec![single] } else { lines }
}

/// 主轴内容 min-content 宽：flex 自动最小尺寸的 content size suggestion。
/// 固定宽子盒按 border-box 外宽计入；块容器取各在流子盒最大贡献；文字取整段宽（保守上界）。
/// 保留 PAT-156 overflow 口径；新 auto_min 用 intrinsic::min_content_width 的精确口径。
#[allow(dead_code)]
pub(super) fn flex_content_min_width<'a, S: LayoutSource<'a>>(engine: &Engine<'a, S>, index: usize, containing_width: f32, font: f32) -> f32 {
    // M1223：未信任 basis/字号非有限归零，避免百分比/绝对单位解析把内容宽污染成 NaN/±Inf。
    let containing_width = finite_nonneg(containing_width);
    let font = finite_nonneg(font);
    let font_size = engine.font_size_of(index, font);
    let mut widest = 0.0f32;
    if !style::trim_ws(engine.nodes.text(index)).is_empty() {
        if let Some(metrics) = engine.nodes.text_metrics(index) {
            widest = widest.max(finite_nonneg(metrics.width));
        }
        if let Some(entries) = engine.nodes.inline(index) {
            let mut inline_w = 0.0f32;
            for entry in entries {
                if let InlineEntry::Text { width, trim_width, .. } = entry {
                    inline_w += finite_nonneg(trim_width.unwrap_or(*width));
                }
            }
            widest = widest.max(inline_w);
        }
    }
    for kid in engine.kids_of(index).iter().copied() {
        if engine.is_display_none(kid) || engine.is_out_of_flow(kid) { continue; }
        let kid_style = engine.style_of(kid);
        let kid_font = engine.font_size_of(kid, font_size);
        let kid_margin = engine.margin_edges(kid, &kid_style, containing_width, kid_font);
        let kid_padding = engine.padding_edges(kid, &kid_style, containing_width, kid_font);
        let kid_border = engine.border_edges(kid, &kid_style, containing_width, kid_font);
        let chrome = kid_padding.horizontal() + kid_border.horizontal();
        let border_box = kid_style.is_border_box();
        let outer = match engine.length_key(kid, "width", containing_width, kid_font) {
            Some(value) => if border_box { value.max(0.0) } else { value.max(0.0) + chrome },
            None => {
                let inner = if engine.is_flex_container(kid) || engine.is_grid_container(kid) {
                    engine.intrinsic_width(kid, containing_width, kid_font)
                } else {
                    flex_content_min_width(engine, kid, containing_width, kid_font)
                };
                inner + chrome
            }
        };
        widest = widest.max(finite_nonneg(outer + finite_or_zero(kid_margin.horizontal())));
    }
    finite_nonneg(widest)
}

#[inline]
fn flex_min_main_with_style(style_value: &CompiledStyle, row_axis: bool, chrome_main: f32, basis: f32, font: f32, auto_min: f32) -> f32 {
    // M1223：chrome/basis/font 与样式解析值、auto_min 全部非有限归零/钳非负，
    // 保证主轴最小值有限非负（CSS min-* 不得为负或非有限）。
    let chrome_main = finite_nonneg(chrome_main);
    let border_box = style_value.is_border_box();
    let (min_key, _) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
    let shrink = |value: Option<f32>| value.map(|px| if border_box { finite_nonneg(px - chrome_main) } else { finite_nonneg(px) });
    let auto_min = finite_nonneg(auto_min);
    shrink(style_value.length_key(min_key, finite_nonneg(basis), finite_nonneg(font))).unwrap_or(auto_min)
}

/// flex item 主轴的有效最小值：显式 min-width/min-height 优先，缺省（auto）回落到自动最小值。
pub(super) fn flex_min_main<'a, S: LayoutSource<'a>>(engine: &Engine<'a, S>, index: usize, row_axis: bool, chrome_main: f32, basis: f32, font: f32, auto_min: f32) -> f32 {
    if crate::layout::WASM_BODY3_FAST {
        flex_min_main_with_style(engine.style_of(index), row_axis, chrome_main, basis, font, auto_min)
    } else {
        let chrome_main = finite_nonneg(chrome_main);
        let border_box = engine.style_of(index).is_border_box();
        let (min_key, _) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
        let shrink = |value: Option<f32>| value.map(|px| if border_box { finite_nonneg(px - chrome_main) } else { finite_nonneg(px) });
        shrink(engine.length_key(index, min_key, finite_nonneg(basis), finite_nonneg(font))).unwrap_or(finite_nonneg(auto_min))
    }
}

/// flex item 的主轴尺寸按 min/max 夹一遍（box-sizing 语义与 layout_box 一致：
/// border-box 时 min/max 含 padding+border）。
pub(super) fn clamp_main_size<'a, S: LayoutSource<'a>>(engine: &Engine<'a, S>, index: usize, row_axis: bool, chrome_main: f32, basis: f32, font: f32, main: f32, auto_min: f32) -> f32 {
    // M1223：入参 main 非有限归零；max 解析值非有限忽略、负值钳 0（CSS max-* 不得为负）；
    // 结果再钳有限非负，避免把污染传给分配/落位。
    let chrome_main = finite_nonneg(chrome_main);
    let border_box = engine.style_of(index).is_border_box();
    let (_, max_key) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
    let shrink = |value: Option<f32>| value.and_then(|px| if border_box { if px.is_finite() { Some(finite_nonneg(px - chrome_main)) } else { None } } else { if px.is_finite() { Some(finite_nonneg(px)) } else { None } });
    let min = Some(flex_min_main(engine, index, row_axis, chrome_main, basis, font, auto_min));
    let max = shrink(engine.length_key(index, max_key, finite_nonneg(basis), finite_nonneg(font)));
    finite_nonneg(clamp_to(finite_or_zero(main), min, max))
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// 首行基线绝对 y：优先本盒行盒；无行盒时沿在流子盒找第一个可用基线
    /// （空的块级首子盒要跳过，继续找后续有文字/嵌套 flex 的子盒）。
    fn first_line_baseline_abs(&self, index: usize) -> Option<f32> {
        let record = self.out.get(index).and_then(|slot| slot.as_ref())?;
        if let Some(line) = record.lines.first() {
            return Some(finite_or_zero(line.baseline));
        }
        for kid in self.kids_of(index).iter().copied() {
            if crate::layout::WASM_BODY6_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() { continue; }
            } else if self.is_display_none(kid) || self.is_out_of_flow(kid) { continue; }
            if let Some(baseline) = self.first_line_baseline_abs(kid) {
                return Some(baseline);
            }
        }
        None
    }

    /// 子项首基线到边框盒顶的距离；无可用基线返回 None（调用方按外框底合成）。
    fn flex_item_baseline_from_border_top(&self, index: usize) -> Option<f32> {
        let record = self.out.get(index).and_then(|slot| slot.as_ref())?;
        Some(finite_nonneg(self.first_line_baseline_abs(index)? - finite_or_zero(record.rect[1])))
    }

    /// flex：主轴分配（basis → grow/shrink）、交叉轴对齐（含 stretch）、wrap、gap、order。
    /// 返回用掉的内容高度。
    pub(super) fn flex_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        height_definite: bool,
    ) -> f32 {
        // M1223：未信任容器几何/字号非有限归零（负 extents 沿既有路径按 0 处理，负 origin 保留）。
        let cx = finite_or_zero(cx);
        let cy = finite_or_zero(cy);
        let cw = if cw.is_finite() { cw } else { 0.0 };
        let ch = if ch.is_finite() { ch } else { 0.0 };
        let font = finite_nonneg(font);
        let container_style = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY2_FAST { self.font_size_for(container_style, font) } else { self.font_size_of(index, font) };
        let direction = container_style.keyword("flexDirection", "row");
        let row_axis = direction.starts_with("row");
        // CSS Flexbox main axis direction: -reverse flips main-start/main-end; row axis also flips with direction:rtl.
        // (column main axis is the block axis and is not flipped by direction.)
        let direction_reverse = matches!(direction, "row-reverse" | "column-reverse");
        // 注意 "nowrap" 里也含 "wrap"，不能用 contains 判。
        let wrap_value = container_style.keyword("flexWrap", "nowrap");
        let wrap = wrap_value == "wrap" || wrap_value == "wrap-reverse";
        // Chrome 会把 flex-end 序列化成 flow-end（对齐关键字走的是 box-alignment 词表），统一归一化。
        let mut justify = container_style.keyword("justifyContent", "normal");
        let mut safe_center = false;
        if justify == "normal" || justify == "flow-start" { justify = "flex-start"; }
        if justify == "flow-end" { justify = "flex-end"; }
        // Box Alignment: default center is unsafe (symmetric overflow); only safe center falls back to start.
        if justify == "safe center" { justify = "center"; safe_center = true; }
        if justify == "unsafe center" { justify = "center"; }
        // align-items: normal 才算 stretch；flex-start 的计算值是 flow-start，
        // 它**不是** stretch（写成 stretch 会让 column 容器的子项全部填满宽度）。
        let mut align_items = container_style.keyword("alignItems", "normal");
        if align_items.is_empty() || align_items == "normal" { align_items = "stretch"; }
        if align_items == "flow-start" { align_items = "flex-start"; }
        if align_items == "flow-end" { align_items = "flex-end"; }
        let column_gap = finite_nonneg(if crate::layout::WASM_BODY6_FAST { container_style.column_gap_len(0.0, font_size).unwrap_or(0.0) } else if crate::layout::WASM_BODY2_FAST { container_style.length_key("columnGap", 0.0, font_size).unwrap_or(0.0) } else { self.resolved_px_key(index, "columnGap", 0.0, font_size) });
        let row_gap = finite_nonneg(if crate::layout::WASM_BODY6_FAST { container_style.row_gap_len(0.0, font_size).unwrap_or(0.0) } else if crate::layout::WASM_BODY2_FAST { container_style.length_key("rowGap", 0.0, font_size).unwrap_or(0.0) } else { self.resolved_px_key(index, "rowGap", 0.0, font_size) });
        let gap_main = if row_axis { column_gap } else { row_gap };
        let gap_cross = if row_axis { row_gap } else { column_gap };
        let main_extent = if row_axis { cw } else { ch };
        let main_definite = if crate::layout::FLEX_END_OVERFLOW_COLLAPSE_FIX && row_axis {
            true
        } else {
            main_extent > 0.0
        };
        let cross_extent = if row_axis { ch } else { cw };
        let (anon_preserve, anon_nowrap) = if crate::layout::WASM_BODY2_FAST {
            container_style.white_space_flags()
        } else {
            let white_space = self.keyword(index, "whiteSpace", "normal");
            (style::contains_sub(white_space, "pre"), style::contains_sub(white_space, "nowrap") || white_space == "pre")
        };
        let rtl = if crate::layout::WASM_BODY2_FAST { container_style.is_rtl() } else { self.keyword(index, "direction", "ltr") == "rtl" };
        let main_axis_reverse = direction_reverse ^ (row_axis && rtl);
        let text_align_kind: u8 = if crate::layout::INLINE_BOX_FLEX_FAST {
            container_style.text_align_kind()
        } else {
            match self.keyword(index, "textAlign", "start") {
                "start" => if rtl { 1 } else { 0 },
                "end" => if rtl { 0 } else { 1 },
                "-webkit-center" => 2,
                other => match other {
                    "center" => 2,
                    "right" | "end" => 1,
                    _ => 0,
                },
            }
        };

        struct Item<'a> {
            node: Option<usize>,
            grow: f32,
            shrink: f32,
            /// Working main size (hypothetical main size before §9.7 resolution; final after).
            main: f32,
            /// M1503: unclamped flex base size (content box).
            flex_base: f32,
            /// M1503: effective min/max main size (content box; explicit or automatic min).
            min_main: f32,
            max_main: f32,
            /// M1503: preferred main size (width/height) as content box for automatic minimum cap.
            preferred_content: Option<f32>,
            /// CSS Flexbox §4.5 自动最小主轴尺寸（内容盒；主/交叉 overflow 滚动容器时为 0）。
            auto_min: f32,
            /// 主轴来自 auto（进分配前未定，由量内容得到）。
            auto_main: bool,
            /// WasmBody4：构造时按主轴解析的 min/max/size，避免 clamps 循环重复查样式。
            min_css: Option<f32>,
            max_css: Option<f32>,
            size_css: Option<f32>,
            main_lead: f32,
            main_trail: f32,
            cross_lead: f32,
            cross_trail: f32,
            cross_css: Option<f32>,
            align: String,
            align_kind: u8,
            chrome_main: f32,
            /// 交叉轴上的内边距 + 边框：行高与对齐按**边框盒**算，强制尺寸按内容盒传。
            chrome_cross: f32,
            /// 主轴 margin:auto：CSS Flexbox §9.5，先于 justify-content 吸收剩余空间。
            margin_auto_lead: bool,
            margin_auto_trail: bool,
            /// 交叉轴 margin:auto：CSS Flexbox §9.5，优先于 align-self（居中/靠端由 auto 外边距吸收）。
            margin_auto_cross_lead: bool,
            margin_auto_cross_trail: bool,
            /// 匿名文字 item：文本来源与折行结果（要回填行盒给绘制端）。
            span: Option<AnonText<'a>>,
            anon_lines: Vec<AnonLine>,
            /// 列向匿名项 fit-content 宽（交叉轴自然宽）。
            anon_width: f32,
        }

        // 条目顺序：inline 序列（文本段 + 元素）优先，没有就退回子元素。
        // 文本段是 flex 的「匿名 item」：宽度用裁掉首尾空白的那个，可收缩并在主轴宽内折行。
        struct Raw<'a> {
            order: f32,
            node: Option<usize>,
            width: f32,
            cross: Option<f32>,
            auto_min: f32,
            span: Option<AnonText<'a>>,
        }
        let entries = self.inline_of(index);
        let raw_cap = if crate::layout::INLINE_BOX_FLEX_FAST {
            if !entries.is_empty() { entries.len() } else { self.nodes.children(index).len() }
        } else { 0 };
        let mut raw: Vec<Raw> = if raw_cap > 0 { Vec::with_capacity(raw_cap) } else { Vec::new() };
        let mut cached_line_box: Option<f32> = None;
        if !entries.is_empty() {
            for entry in entries {
                match entry {
                    InlineEntry::Text { width, ascent, descent, trim_width, normal_line_height, strut_ascent, text, text_offset, advances, natural_line_height, line_ascent, .. } => {
                        let text_w = finite_nonneg(trim_width.unwrap_or(*width));
                        // 匿名 item 的行盒高按**容器**的 line-height（文本就是容器的内容）：
                        // 拿字身自然高会让 line-height:1 的 26px 字算出 31 的行盒、基线整体下沉。
                        let line_box = if crate::layout::WASM_BODY3_FAST {
                            match cached_line_box {
                                Some(value) => value,
                                None => {
                                    let value = self.line_height_of(index, font_size);
                                    cached_line_box = Some(value);
                                    value
                                }
                            }
                        } else {
                            self.line_height_of(index, font_size)
                        };
                        let _ = normal_line_height;
                        let offset = (*text_offset).unwrap_or(0);
                        let count = text.as_deref().map(|value| value.chars().count())
                            .or_else(|| advances.as_ref().map(|list| list.len()))
                            .unwrap_or(0);
                        // 基线在匿名 item 的行盒里要算上半行距：
                        // 行盒高 = line-box，字身自然高 = natural，半行距 = (line-box − natural) / 2。
                        let natural = finite_or_zero(natural_line_height.unwrap_or(*ascent + *descent));
                        let half = finite_or_zero((finite_nonneg(line_box) - natural) / 2.0);
                        // 实测基线偏移优先（平台按实际 line-height 量的上沿）。
                        let base = finite_nonneg(if *line_ascent > 0.0 { *line_ascent } else { half + if *strut_ascent > 0.0 { *strut_ascent } else { *ascent } });
                        // 匿名 flex item 的首尾空白被裁掉（width 用的是 trimWidth），行盒的字符
                        // 区间也要一起裁，否则回填出来的行文本带着前后换行与空格。
                        let text_ref = text.as_deref();
                        let advances_ref = advances.as_deref();
                        let mut trimmed_start = 0usize;
                        let mut trimmed_end = count;
                        if crate::layout::INLINE_BOX_FLEX_FAST {
                            if let Some(value) = text_ref {
                                if crate::layout::WASM_BODY6_FAST {
                                    let total = count;
                                    let leading = if value.chars().next().map(|ch| ch.is_whitespace()).unwrap_or(false) {
                                        value.chars().take_while(|ch| ch.is_whitespace()).count()
                                    } else { 0 };
                                    let trailing = if value.chars().next_back().map(|ch| ch.is_whitespace()).unwrap_or(false) {
                                        value.chars().rev().take_while(|ch| ch.is_whitespace()).count()
                                    } else { 0 };
                                    trimmed_start = leading.min(total);
                                    trimmed_end = total.saturating_sub(trailing).max(trimmed_start);
                                } else {
                                    let total = value.chars().count();
                                    let leading = value.chars().take_while(|ch| ch.is_whitespace()).count();
                                    let trailing = value.chars().rev().take_while(|ch| ch.is_whitespace()).count();
                                    trimmed_start = leading.min(total);
                                    trimmed_end = total.saturating_sub(trailing).max(trimmed_start);
                                }
                            }
                        } else if let Some(value) = text_ref {
                            let chars: Vec<char> = value.chars().collect();
                            while trimmed_start < chars.len() && chars[trimmed_start].is_whitespace() { trimmed_start += 1; }
                            while trimmed_end > trimmed_start && chars[trimmed_end - 1].is_whitespace() { trimmed_end -= 1; }
                        }
                        let text_auto_min = finite_nonneg(text_min_content_width(*width, *trim_width, text_ref, advances_ref, anon_nowrap, anon_preserve));
                        let anon = AnonText {
                            text_offset: offset,
                            trim_start: trimmed_start,
                            trim_end: trimmed_end,
                            start: offset.saturating_add(trimmed_start),
                            end: offset.saturating_add(trimmed_end).max(offset.saturating_add(trimmed_start)),
                            max_content: text_w,
                            base_ascent: base,
                            line_height: finite_nonneg(line_box),
                            text: text_ref,
                            advances: advances_ref,
                        };
                        raw.push(Raw {
                            order: 0.0,
                            node: None,
                            width: text_w,
                            cross: Some(line_box),
                            auto_min: text_auto_min,
                            span: Some(anon),
                        });
                    }
                    InlineEntry::Element { path } => {
                        let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                        if crate::layout::WASM_BODY2_FAST {
                            let kid_style = self.style_of(kid);
                            if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                                continue;
                            }
                            let order = finite_or_zero(if crate::layout::WASM_BODY6_FAST { kid_style.order_len(0.0, font_size).unwrap_or(0.0) } else { kid_style.length_key("order", 0.0, font_size).unwrap_or(0.0) });
                            raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, auto_min: 0.0, span: None });
                        } else {
                            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                                continue;
                            }
                            let order = finite_or_zero(self.resolved_px_key(kid, "order", 0.0, font_size));
                            raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, auto_min: 0.0, span: None });
                        }
                    }
                }
            }
        } else {
            for kid in self.kids_of(index).iter().copied() {
                if crate::layout::WASM_BODY2_FAST {
                    let kid_style = self.style_of(kid);
                    if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                        continue;
                    }
                    let order = if crate::layout::WASM_BODY6_FAST { kid_style.order_len(0.0, font_size).unwrap_or(0.0) } else { kid_style.length_key("order", 0.0, font_size).unwrap_or(0.0) };
                    raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, auto_min: 0.0, span: None });
                } else {
                    if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                        continue;
                    }
                    let order = self.resolved_px_key(kid, "order", 0.0, font_size);
                    raw.push(Raw { order, node: Some(kid), width: 0.0, cross: None, auto_min: 0.0, span: None });
                }
            }
        }
        if crate::layout::WASM_BODY2_FAST {
            if raw.len() > 1 && !raw.iter().all(|entry| entry.order == raw[0].order) {
                raw.sort_by(|left, right| left.order.partial_cmp(&right.order).unwrap_or(std::cmp::Ordering::Equal));
            }
        } else {
            raw.sort_by(|left, right| left.order.partial_cmp(&right.order).unwrap_or(std::cmp::Ordering::Equal));
        }

        let raw_len = raw.len();
        let mut items: Vec<Item<'a>> = if crate::layout::INLINE_BOX_FLEX_FAST && raw_len > 0 { Vec::with_capacity(raw_len) } else { Vec::new() };
        for entry in raw {
            let kid = match entry.node {
                None => {
                    // 被裁成零宽的匿名文本（纯空白）在 flex 里不占位，否则会白吃一个 gap。
                    if entry.width <= 0.01 {
                        continue;
                    }
                    let span = entry.span;
                    let (main, cross_css, auto_min, anon_lines) = if row_axis {
                        // 行向匿名 item：主轴宽取 trim 宽，可收缩并在该宽内折行。
                        (entry.width, entry.cross, entry.auto_min, Vec::new())
                    } else if let Some(anon) = span {
                        // 列向匿名 item：主轴是文字折行后的内容高，交叉轴宽按 fit-content/stretch。
                        let stretch = align_items == "stretch";
                        let avail_w = if stretch { cw } else { anon.max_content.min(cw) };
                        let lines = wrap_anon_lines(&anon, avail_w, anon_nowrap, anon_preserve);
                        let height = finite_nonneg(lines.len().max(1) as f32 * finite_nonneg(anon.line_height));
                        let cross = if stretch { None } else { Some(finite_nonneg(anon.max_content.min(if cw.is_finite() { cw } else { 0.0 }))) };
                        (height, cross, height, lines)
                    } else {
                        (entry.width, entry.cross, entry.auto_min, Vec::new())
                    };
                    let anon_width = span.map(|anon| finite_nonneg(anon.max_content.min(if cw.is_finite() { cw } else { 0.0 }))).unwrap_or(0.0);
                    items.push(Item {
                        node: None,
                        grow: 0.0,
                        shrink: 1.0,
                        main,
                        flex_base: finite_nonneg(main),
                        min_main: 0.0,
                        max_main: f32::INFINITY,
                        preferred_content: None,
                        auto_min,
                        auto_main: false,
                        min_css: None,
                        max_css: None,
                        size_css: None,
                        main_lead: 0.0,
                        main_trail: 0.0,
                        margin_auto_lead: false,
                        margin_auto_trail: false,
                        margin_auto_cross_lead: false,
                        margin_auto_cross_trail: false,
                        cross_lead: 0.0,
                        cross_trail: 0.0,
                        cross_css,
                        align: if crate::layout::INLINE_BOX_FLEX_FAST { String::new() } else { align_items.to_string() },
                        align_kind: flex_align_kind_of(align_items),
                        chrome_main: 0.0,
                        chrome_cross: 0.0,
                        span,
                        anon_lines,
                        anon_width,
                    });
                    continue;
                }
                Some(value) => value,
            };
            let kid_style = self.style_of(kid);
            let kid_font = if crate::layout::WASM_BODY2_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
            let kid_ch = if crate::layout::WASM_BODY2_FAST { kid_style.ch_width() } else { self.ch_width(kid) };
            let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
            // margin:auto 在主轴上要先于 justify-content 吸收剩余空间（CSS Flexbox §9.5），
            // 不能靠 layout_box 里那条**块级**居中规则——那是按整行宽减自身宽算的，
            // 会把 .progress-note 推到行外 122px。
            let auto_left = kid_style.margin_left_auto();
            let auto_right = kid_style.margin_right_auto();
            let auto_top = kid_style.margin_top_auto();
            let auto_bottom = kid_style.margin_bottom_auto();
            let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
            let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
            // M1223：flexGrow/flexShrink 按 CSS 不得为负；非有限归零（grow）/归默认 1（shrink 缺省口径）。
            let grow = finite_nonneg(if crate::layout::WASM_BODY6_FAST { kid_style.flex_grow_len(0.0, kid_font).unwrap_or(0.0) } else if crate::layout::WASM_BODY2_FAST { kid_style.length_key("flexGrow", 0.0, kid_font).unwrap_or(0.0) } else { self.resolved_px_key(kid, "flexGrow", 0.0, kid_font) });
            // 缺省 flex-shrink 是 CSS 初值 1（resolved_px_key 的 1.0 只是百分比 basis，
            // 属性缺省时会落到 unwrap_or(0.0)，定宽 flex 子项因此不收缩）。
            let shrink_raw = if crate::layout::WASM_BODY6_FAST { kid_style.flex_shrink_len(1.0, kid_font).unwrap_or(1.0) } else if crate::layout::WASM_BODY2_FAST { kid_style.length_key("flexShrink", 1.0, kid_font).unwrap_or(1.0) } else { self.length_key(kid, "flexShrink", 1.0, kid_font).unwrap_or(1.0) };
            let shrink = if shrink_raw.is_finite() { shrink_raw.max(0.0) } else { 1.0 };
            let basis_raw = if crate::layout::WASM_BODY5_FAST && main_extent > 0.0 {
                ""
            } else if crate::layout::WASM_BODY2_FAST {
                kid_style.raw("flexBasis")
            } else {
                self.raw(kid, "flexBasis")
            };
            let basis = if main_extent > 0.0 {
                if crate::layout::WASM_BODY6_FAST {
                    kid_style.flex_basis_len(main_extent, kid_font)
                } else if crate::layout::WASM_BODY5_FAST {
                    kid_style.length_key("flexBasis", main_extent, kid_font)
                } else {
                    style::resolved(&basis_raw, main_extent, kid_font, kid_ch)
                }
            } else {
                style::length(&basis_raw)
            };
            let basis = basis.and_then(|value| if value.is_finite() { Some(value.max(0.0)) } else { None });
            let size_css = if row_axis {
                if crate::layout::WASM_BODY6_FAST { kid_style.width_len(cw, kid_font) } else if crate::layout::WASM_BODY2_FAST { kid_style.length_key("width", cw, kid_font) } else { self.length_key(kid, "width", cw, kid_font) }
            } else if crate::layout::WASM_BODY6_FAST {
                kid_style.height_len(if ch > 0.0 { ch } else { 0.0 }, kid_font)
            } else if crate::layout::WASM_BODY2_FAST {
                kid_style.length_key("height", if ch > 0.0 { ch } else { 0.0 }, kid_font)
            } else {
                self.length_key(kid, "height", if ch > 0.0 { ch } else { 0.0 }, kid_font)
            };
            let size_css = size_css.and_then(|value| if value.is_finite() { Some(value.max(0.0)) } else { None });
            let cross_key = if row_axis { "height" } else { "width" };
            let cross_basis = if cross_extent > 0.0 { cross_extent } else { cw };
            let cross_raw = if crate::layout::WASM_BODY5_FAST {
                ""
            } else if crate::layout::WASM_BODY2_FAST {
                kid_style.raw(cross_key)
            } else {
                self.raw(kid, cross_key)
            };
            let border_box_early = if crate::layout::WASM_BODY3_FAST { Some(kid_style.is_border_box()) } else { None };
            let mut cross_css = if crate::layout::WASM_BODY6_FAST {
                if row_axis { kid_style.height_len(cross_basis, kid_font) } else { kid_style.width_len(cross_basis, kid_font) }
            } else if crate::layout::WASM_BODY5_FAST {
                kid_style.length_key(cross_key, cross_basis, kid_font)
            } else if style::trim_ws(cross_raw) == "auto" {
                None
            } else {
                style::resolved(&cross_raw, cross_basis, kid_font, kid_ch)
            };
            if let Some(value) = cross_css {
                if border_box_early.unwrap_or_else(|| kid_style.is_border_box()) {
                    let chrome_cross = if row_axis {
                        kid_padding.vertical() + kid_border.vertical()
                    } else {
                        kid_padding.horizontal() + kid_border.horizontal()
                    };
                    cross_css = Some(finite_nonneg(value - chrome_cross));
                }
            }
            let mut align = if crate::layout::WASM_BODY2_FAST { kid_style.keyword("alignSelf", "auto") } else { self.keyword(kid, "alignSelf", "auto") };
            if align == "flow-end" { align = "flex-end"; }
            if align == "flow-start" { align = "flex-start"; }
            if align == "auto" || align == "normal" { align = align_items; }
            let border_box = border_box_early.unwrap_or_else(|| kid_style.is_border_box());
            let chrome_main = finite_nonneg(if row_axis {
                kid_padding.horizontal() + kid_border.horizontal()
            } else {
                kid_padding.vertical() + kid_border.vertical()
            });
            let chrome_cross = finite_nonneg(if row_axis {
                kid_padding.vertical() + kid_border.vertical()
            } else {
                kid_padding.horizontal() + kid_border.horizontal()
            });
            let cross_css = cross_css.and_then(|value| if value.is_finite() { Some(finite_nonneg(value)) } else { None });
            let main_basis = if row_axis { cw } else { ch };
            let (min_axis_key, max_axis_key) = if row_axis { ("minWidth", "maxWidth") } else { ("minHeight", "maxHeight") };
            let shrink_main = |value: Option<f32>| value.map(|px| if border_box { finite_nonneg(px - chrome_main) } else { finite_nonneg(px) });
            let min_css_early = shrink_main(if crate::layout::WASM_BODY6_FAST {
                if row_axis { kid_style.min_width_len(main_basis, kid_font) } else { kid_style.min_height_len(main_basis, kid_font) }
            } else {
                kid_style.length_key(min_axis_key, main_basis, kid_font)
            });
            let max_css_early = shrink_main(if crate::layout::WASM_BODY6_FAST {
                if row_axis { kid_style.max_width_len(main_basis, kid_font) } else { kid_style.max_height_len(main_basis, kid_font) }
            } else {
                kid_style.length_key(max_axis_key, main_basis, kid_font)
            });
            let preferred_content = size_css.map(|px| if border_box { finite_nonneg(px - chrome_main) } else { finite_nonneg(px) });
            let mut main = basis.or(size_css).unwrap_or(-1.0);
            let auto_main = main < 0.0 || !main.is_finite();
            if main.is_finite() && main >= 0.0 {
                if border_box {
                    main = finite_nonneg(main - chrome_main);
                }
                main = finite_nonneg(main);
            } else {
                main = -1.0;
            }
            items.push(Item {
                node: Some(kid),
                grow,
                shrink,
                main,
                flex_base: 0.0,
                min_main: 0.0,
                max_main: f32::INFINITY,
                preferred_content,
                auto_min: 0.0,
                auto_main,
                min_css: min_css_early,
                max_css: max_css_early,
                size_css,
                main_lead: finite_or_zero(if row_axis { kid_margin.left } else { kid_margin.top }),
                main_trail: finite_or_zero(if row_axis { kid_margin.right } else { kid_margin.bottom }),
                cross_lead: finite_or_zero(if row_axis { kid_margin.top } else { kid_margin.left }),
                cross_trail: finite_or_zero(if row_axis { kid_margin.bottom } else { kid_margin.right }),
                cross_css,
                align: if crate::layout::INLINE_BOX_FLEX_FAST { String::new() } else { align.to_string() },
                align_kind: flex_align_kind_of(align),
                chrome_main,
                chrome_cross,
                margin_auto_lead: if row_axis { auto_left } else { auto_top },
                margin_auto_trail: if row_axis { auto_right } else { auto_bottom },
                margin_auto_cross_lead: if row_axis { auto_top } else { auto_left },
                margin_auto_cross_trail: if row_axis { auto_bottom } else { auto_right },
                span: None,
                anon_lines: Vec::new(),
                anon_width: 0.0,
            });
        }

        // 主轴 auto：量一次内容尺寸（row 用宽度，column 用高度）。
        for slot in 0..items.len() {
            if items[slot].main >= 0.0 {
                continue;
            }
            let kid = match items[slot].node { Some(value) => value, None => continue };
            if row_axis {
                // 主轴 auto 的 flex item 是 fit-content：max-content 夹到可用主轴宽。
                // 拿容器宽去排一遍会得到「填满容器」的宽度，一排按钮就全被撑开。
                let max_content = finite_nonneg(self.intrinsic_width(kid, main_extent.max(0.0), font_size));
                items[slot].main = if main_extent > 0.0 { max_content.min(main_extent) } else { max_content };
            } else {
                // M1503: column flex base size measures at the cross width target
                // (stretch width, explicit width, or fit-content), not the full
                // container width, so wrapped content yields the right auto height.
                let kid_style = self.style_of(kid);
                let kid_font = if crate::layout::WASM_BODY2_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                let cross_css = items[slot].cross_css;
                let cross_auto = items[slot].margin_auto_cross_lead || items[slot].margin_auto_cross_trail;
                let stretch_width = flex_align_is_stretch(&items[slot].align, items[slot].align_kind) && cross_css.is_none() && !cross_auto;
                let mut forced_width = cross_css;
                if !stretch_width && forced_width.is_none() {
                    let fit = finite_nonneg(self.intrinsic_width(kid, cw, kid_font));
                    let avail = (cw - items[slot].cross_lead - items[slot].cross_trail - items[slot].chrome_cross).max(0.0);
                    forced_width = Some(fit.min(avail).max(0.0));
                }
                let laid = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, font_size, base, forced_width.map(|width| (width, None)), &[]);
                items[slot].main = finite_nonneg(laid.content[3]);
            }
        }
        for slot in 0..items.len() {
            items[slot].flex_base = finite_nonneg(items[slot].main);
        }

        // M1503 (CSS Flexbox §4.5): automatic minimum main size. Applies only when
        // the main-axis min-size property is auto (initial/unset); authored lengths
        // (including min-width: 0) keep their exact floor. Only a main-axis scroll
        // container (overflow hidden/scroll/auto, or CSS Overflow 3 §3.1 cross-axis
        // pairing) zeroes the automatic minimum; overflow: clip is non-scrollable.
        // Content size suggestion = min-content main size clamped by a definite max
        // main size and capped by the specified size suggestion (preferred main size,
        // NOT flex-basis). Column block-axis suggestion measures at the cross width
        // with the item's own height/min/max suppressed.
        for slot in 0..items.len() {
            let kid = match items[slot].node { Some(value) => value, None => continue };
            if items[slot].min_css.is_some() {
                items[slot].auto_min = 0.0;
                continue;
            }
            let kid_style = self.style_of(kid);
            let kid_font = if crate::layout::WASM_BODY2_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
            if kid_style.flex_main_axis_clips_overflow(row_axis) {
                items[slot].auto_min = 0.0;
                continue;
            }
            let mut content_min = if row_axis {
                finite_nonneg(self.min_content_width(kid, cw, kid_font))
            } else if items[slot].auto_main {
                finite_nonneg(items[slot].flex_base)
            } else {
                let mut forced_width = items[slot].cross_css;
                let cross_auto = items[slot].margin_auto_cross_lead || items[slot].margin_auto_cross_trail;
                let stretch_width = flex_align_is_stretch(&items[slot].align, items[slot].align_kind) && forced_width.is_none() && !cross_auto;
                if !stretch_width && forced_width.is_none() {
                    let fit = finite_nonneg(self.intrinsic_width(kid, cw, kid_font));
                    let avail = (cw - items[slot].cross_lead - items[slot].cross_trail - items[slot].chrome_cross).max(0.0);
                    forced_width = Some(fit.min(avail).max(0.0));
                }
                let laid_min = self.layout_box_flex_content_min_height(kid, cw, ch, kid_font, forced_width);
                finite_nonneg(laid_min.content[3])
            };
            if let Some(max_css) = items[slot].max_css {
                content_min = content_min.min(max_css.max(0.0));
            }
            if let Some(preferred) = items[slot].preferred_content {
                content_min = content_min.min(preferred.max(0.0));
            }
            items[slot].auto_min = content_min.max(0.0);
        }

        // M1503 (CSS Flexbox §9.7): hypothetical main size = flex base clamped by
        // min/max, used for line breaking and for choosing grow vs shrink.
        for slot in 0..items.len() {
            let min_main = items[slot].min_css.unwrap_or(items[slot].auto_min).max(0.0);
            let max_main = items[slot].max_css.map(|value| finite_nonneg(value)).unwrap_or(f32::INFINITY);
            items[slot].min_main = finite_nonneg(min_main);
            items[slot].max_main = if max_main.is_finite() { max_main.max(0.0) } else { f32::INFINITY };
            items[slot].main = finite_nonneg(clamp_to(finite_or_zero(items[slot].flex_base), Some(items[slot].min_main), Some(items[slot].max_main)));
        }

        // 分行。
        let limit = if main_definite { main_extent } else { f32::INFINITY };
        let mut lines: Vec<Vec<usize>> = if crate::layout::INLINE_BOX_FLEX_FAST {
            Vec::with_capacity(if wrap { 2 } else { 1 })
        } else {
            Vec::new()
        };
        let mut current: Vec<usize> = if crate::layout::INLINE_BOX_FLEX_FAST && items.len() > 0 {
            Vec::with_capacity(items.len())
        } else {
            Vec::new()
        };
        let mut used = 0.0f32;
        for slot in 0..items.len() {
            let outer = items[slot].main + items[slot].main_lead + items[slot].main_trail + items[slot].chrome_main;
            let extra = if current.is_empty() { outer } else { outer + gap_main };
            if wrap && !current.is_empty() && used + extra > limit + 0.01 {
                lines.push(std::mem::take(&mut current));
                used = outer;
            } else {
                used += extra;
            }
            current.push(slot);
        }
        if !current.is_empty() {
            lines.push(current);
        }

        // M1503 (CSS Flexbox §9.7 Resolving Flexible Lengths): choose grow vs shrink
        // from the sum of hypothetical main sizes, then distribute free space
        // starting from unclamped flex base sizes, freeze min/max violators and
        // redistribute until every item is frozen. An unfrozen factor sum below
        // one caps the distributed share by scaling the initial free space.
        let flex_eps = 0.01f32;
        let violate_eps = 1e-4f32;
        let resolve_flex_main = |items: &mut [Item], line: &[usize], avail: f32, growing: bool| {
            let n = line.len();
            if n == 0 { return; }
            let mut frozen: Vec<bool> = vec![false; n];
            let mut main_sizes: Vec<f32> = vec![0.0; n];
            let mut violations: Vec<i8> = vec![0; n];
            let factor_of = |item: &Item| -> f32 {
                let raw = if growing { item.grow } else { item.shrink };
                if raw.is_finite() && raw > 0.0 { raw } else { 0.0 }
            };
            let base_of = |item: &Item| -> f32 { finite_nonneg(item.flex_base) };
            let clamp_item = |item: &Item, target: f32| -> f32 {
                let mut out = finite_or_zero(target);
                if out > item.max_main { out = item.max_main; }
                if out < item.min_main { out = item.min_main; }
                finite_nonneg(out)
            };
            for i in 0..n {
                let item = &items[line[i]];
                let fb = base_of(item);
                let hypot = clamp_item(item, fb);
                main_sizes[i] = hypot;
                if !(factor_of(item) > 0.0) || (if growing { fb > hypot } else { fb < hypot }) {
                    frozen[i] = true;
                }
            }
            let mut initial_free = avail;
            for i in 0..n {
                if frozen[i] {
                    initial_free -= main_sizes[i];
                } else {
                    initial_free -= base_of(&items[line[i]]);
                }
            }
            let max_iter = n + 2;
            for _ in 0..max_iter {
                let mut unfrozen_count = 0usize;
                let mut frozen_sum = 0.0f32;
                let mut unfrozen_base = 0.0f32;
                let mut factor_sum = 0.0f32;
                let mut scaled_shrink_sum = 0.0f32;
                for i in 0..n {
                    let item = &items[line[i]];
                    if frozen[i] {
                        frozen_sum += main_sizes[i];
                    } else {
                        unfrozen_count += 1;
                        let fb = base_of(item);
                        unfrozen_base += fb;
                        let factor = factor_of(item);
                        factor_sum += factor;
                        if !growing { scaled_shrink_sum += factor * fb; }
                    }
                }
                if unfrozen_count == 0 { break; }
                let mut rem_free = avail - frozen_sum - unfrozen_base;
                if factor_sum < 1.0 && factor_sum.is_finite() {
                    let capped_free = initial_free * factor_sum;
                    if capped_free.abs() < rem_free.abs() { rem_free = capped_free; }
                }
                for i in 0..n {
                    if frozen[i] { continue; }
                    let item = &items[line[i]];
                    let fb = base_of(item);
                    if rem_free == 0.0 || !(factor_sum > 0.0) || !factor_sum.is_finite() {
                        main_sizes[i] = fb;
                    } else if growing {
                        let factor = factor_of(item);
                        main_sizes[i] = finite_or_zero(fb + (rem_free * factor) / factor_sum);
                    } else if scaled_shrink_sum > 0.0 && scaled_shrink_sum.is_finite() {
                        let factor = factor_of(item);
                        main_sizes[i] = finite_or_zero(fb - (rem_free.abs() * factor * fb) / scaled_shrink_sum);
                    } else {
                        main_sizes[i] = fb;
                    }
                }
                let mut total_violation = 0.0f32;
                for i in 0..n {
                    let item = &items[line[i]];
                    let target = main_sizes[i];
                    let clamped = clamp_item(item, target);
                    main_sizes[i] = clamped;
                    let diff = clamped - target;
                    if diff > 0.0 {
                        violations[i] = 1;
                        total_violation += diff;
                    } else if diff < 0.0 {
                        violations[i] = -1;
                        total_violation += diff;
                    } else {
                        violations[i] = 0;
                    }
                }
                if total_violation.abs() <= violate_eps {
                    for i in 0..n { frozen[i] = true; }
                    break;
                }
                if total_violation > 0.0 {
                    for i in 0..n { if !frozen[i] && violations[i] > 0 { frozen[i] = true; } }
                } else {
                    for i in 0..n { if !frozen[i] && violations[i] < 0 { frozen[i] = true; } }
                }
            }
            for i in 0..n {
                let value = clamp_item(&items[line[i]], main_sizes[i]);
                items[line[i]].main = finite_nonneg(value);
            }
        };
        for line in &lines {
            let mut fixed = finite_nonneg(gap_main) * line.len().saturating_sub(1) as f32;
            let mut sum_base = 0.0f32;
            for slot in line {
                let item = &items[*slot];
                fixed += finite_or_zero(item.main_lead) + finite_or_zero(item.main_trail) + finite_nonneg(item.chrome_main);
                sum_base += finite_nonneg(item.main);
            }
            if !main_definite || !fixed.is_finite() || !sum_base.is_finite() || !limit.is_finite() { continue; }
            let avail = limit - fixed;
            let free = avail - sum_base;
            if free > flex_eps {
                resolve_flex_main(&mut items, line, avail, true);
            } else if free < -flex_eps {
                resolve_flex_main(&mut items, line, avail, false);
            }
        }

        // 行向匿名文本 item 在主轴上最终定宽后折行：多行时交叉轴自然高 = 行数 × line-height。
        if row_axis {
            for slot in 0..items.len() {
                if items[slot].node.is_some() { continue; }
                let Some(anon) = items[slot].span else { continue };
                let lines = wrap_anon_lines(&anon, finite_nonneg(items[slot].main), anon_nowrap, anon_preserve);
                let height = finite_nonneg(lines.len().max(1) as f32 * finite_nonneg(anon.line_height));
                items[slot].anon_lines = lines;
                items[slot].cross_css = Some(height);
            }
        }

        // 交叉轴两趟：先算每行自然交叉尺寸/基线，再按 align-content（含 wrap-reverse
        // 镜像）分配行间位置，最后逐行逐项落位。
        let align_content = {
            let raw = if crate::layout::WASM_BODY2_FAST { container_style.raw("alignContent") } else { self.raw(index, "alignContent") };
            if raw.is_empty() {
                None
            } else {
                match raw {
                    "stretch" | "normal" => Some("stretch"),
                    "center" | "safe center" | "unsafe center" => Some("center"),
                    "end" | "flex-end" | "flow-end" | "right" | "bottom" | "self-end" => Some("end"),
                    "start" | "flex-start" | "flow-start" | "left" | "top" | "self-start" => Some("start"),
                    "space-between" => Some("space-between"),
                    "space-around" => Some("space-around"),
                    "space-evenly" => Some("space-evenly"),
                    _ => None,
                }
            }
        };
        let wrap_reverse = wrap_value == "wrap-reverse";
        let cross_start = if row_axis { cy } else { cx };
        let mut flex_lines: Vec<LineBox> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(2) } else { Vec::new() };
        let mut item_naturals: Vec<f32> = vec![0.0; items.len()];
        let mut item_baselines: Vec<f32> = vec![0.0; items.len()];
        let mut line_crosses: Vec<f32> = Vec::with_capacity(lines.len());
        let mut line_has_baseline: Vec<bool> = Vec::with_capacity(lines.len());
        let mut line_baseline_ascent: Vec<f32> = Vec::with_capacity(lines.len());
        let cross_definite = if row_axis { height_definite } else { true };
        for line in lines.iter() {
            let mut natural_max = 0.0f32;
            for slot in line.iter().copied() {
                let item = &items[slot];
                let value = match item.cross_css {
                    Some(size) => size,
                    None => match item.node {
                        Some(kid) => {
                            if row_axis {
                                let laid = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, font_size, base, Some((item.main, None)), &[]);
                                laid.content[3]
                            } else {
                                let max_content = self.intrinsic_width(kid, cw, font_size);
                                let laid = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, font_size, base, Some((max_content, Some(item.main))), &[]);
                                laid.content[2]
                            }
                        }
                        None => if row_axis { 0.0 } else { item.anon_width },
                    },
                };
                let outer_cross = finite_nonneg(finite_or_zero(value) + finite_or_zero(item.cross_lead) + finite_or_zero(item.cross_trail) + finite_nonneg(item.chrome_cross));
                item_naturals[slot] = outer_cross;
                if outer_cross > natural_max { natural_max = outer_cross; }
                if row_axis && flex_align_is_baseline(&item.align, item.align_kind) {
                    let synth_ascent = outer_cross - item.cross_trail;
                    let ascent = if let Some(kid) = item.node {
                        if item.cross_css.is_some() {
                            let content_h = item.cross_css.unwrap_or(value);
                            self.layout_box_measure(kid, 0.0, 0.0, cw, ch, font_size, base, Some((item.main, Some(content_h))), &[]);
                        }
                        self.flex_item_baseline_from_border_top(kid)
                            .map(|base_ascent| item.cross_lead + base_ascent)
                            .unwrap_or(synth_ascent)
                    } else if let Some(anon) = item.span {
                        item.cross_lead + anon.base_ascent
                    } else {
                        synth_ascent
                    };
                    item_baselines[slot] = finite_or_zero(ascent).clamp(0.0, outer_cross);
                }
            }
            let mut has_baseline = false;
            let mut baseline_ascent = 0.0f32;
            let mut baseline_descent = 0.0f32;
            if row_axis {
                for slot in line.iter().copied() {
                    let item = &items[slot];
                    if !flex_align_is_baseline(&item.align, item.align_kind) { continue; }
                    has_baseline = true;
                    let ascent = item_baselines[slot];
                    let descent = (item_naturals[slot] - ascent).max(0.0);
                    baseline_ascent = baseline_ascent.max(ascent);
                    baseline_descent = baseline_descent.max(descent);
                }
            }
            let baseline_cross = baseline_ascent + baseline_descent;
            let line_cross = if !row_axis && cross_extent > 0.0 {
                cross_extent
            } else if !wrap && cross_extent > 0.0 {
                if cross_definite { cross_extent } else { cross_extent.max(natural_max).max(baseline_cross) }
            } else {
                natural_max.max(baseline_cross)
            };
            line_crosses.push(line_cross);
            line_has_baseline.push(has_baseline);
            line_baseline_ascent.push(baseline_ascent);
        }

        let mut total_cross = finite_nonneg(gap_cross) * lines.len().saturating_sub(1) as f32;
        for value in &line_crosses { total_cross = finite_nonneg(total_cross) + finite_nonneg(*value); }
        let definite_cross: Option<f32> = if row_axis {
            if height_definite && ch > 0.0 { Some(ch) } else { None }
        } else if cross_extent > 0.0 {
            Some(cross_extent)
        } else {
            None
        };
        let free_cross = match definite_cross { Some(definite) => finite_or_zero(definite - total_cross), None => 0.0 };
        let mut lead_offsets = vec![0.0f32; lines.len()];
        let mut cross_start_phys = vec![0.0f32; lines.len()];
        let mut stretched_line_crosses = false;
        if lines.len() > 1 && free_cross > 0.01 {
            if let Some(ac) = align_content {
                match ac {
                    "stretch" => {
                        let share = free_cross / lines.len() as f32;
                        for value in line_crosses.iter_mut() {
                            *value = finite_nonneg(*value + share);
                        }
                        stretched_line_crosses = true;
                    }
                    "center" => {
                        for value in lead_offsets.iter_mut() { *value = free_cross / 2.0; }
                    }
                    "end" => {
                        for value in lead_offsets.iter_mut() { *value = free_cross; }
                    }
                    "space-between" => {
                        let spacing = free_cross / (lines.len() - 1) as f32;
                        for (li, value) in lead_offsets.iter_mut().enumerate() {
                            *value = spacing * li as f32;
                        }
                    }
                    "space-around" => {
                        let spacing = free_cross / lines.len() as f32;
                        for (li, value) in lead_offsets.iter_mut().enumerate() {
                            *value = spacing / 2.0 + spacing * li as f32;
                        }
                    }
                    "space-evenly" => {
                        let spacing = free_cross / (lines.len() + 1) as f32;
                        for (li, value) in lead_offsets.iter_mut().enumerate() {
                            *value = spacing * (li + 1) as f32;
                        }
                    }
                    _ => {}
                }
                if wrap_reverse && ac != "stretch" {
                    for li in 0..lines.len() {
                        cross_start_phys[li] = finite_or_zero(lead_offsets[li]) - free_cross;
                    }
                }
            }
        }
        let total_cross_final = if stretched_line_crosses {
            definite_cross.map(finite_or_zero).unwrap_or(total_cross)
        } else {
            total_cross
        };

        let mut line_offset = 0.0f32;
        for (line_index, line) in lines.iter().enumerate() {
            let line_cross = line_crosses[line_index];
            let has_baseline = line_has_baseline[line_index];
            let baseline_ascent = line_baseline_ascent[line_index];
            let count = line.len();
            let mut main_used = 0.0f32;
            for slot in line {
                main_used += finite_or_zero(items[*slot].main) + finite_or_zero(items[*slot].main_lead) + finite_or_zero(items[*slot].main_trail) + finite_nonneg(items[*slot].chrome_main);
            }
            let gaps = if count > 1 { finite_nonneg(gap_main) * (count as f32 - 1.0) } else { 0.0 };
            // 同上：主轴未定时没有剩余空间，justify 按 0 剩余排布（防 Inf/NaN 污染起点）。
            let rest_raw = if limit.is_finite() && main_used.is_finite() { finite_or_zero(limit - main_used - finite_or_zero(gaps)) } else { 0.0 };
            let rest = if main_definite {
                if crate::layout::FLEX_END_OVERFLOW_COLLAPSE_FIX && matches!(justify, "flex-end" | "end" | "right") {
                    rest_raw
                } else if justify == "center" && !safe_center {
                    rest_raw
                } else {
                    finite_nonneg(rest_raw)
                }
            } else {
                0.0
            };
            // CSS Flexbox §9.5：这一行的 auto 外边距先平分剩余空间，剩下的才交给 justify-content。
            // 打砖块/水果忍者的 .progress-note（margin-left:auto）就是这条。
            let mut auto_units = 0usize;
            for slot in line {
                if items[*slot].margin_auto_lead { auto_units += 1; }
                if items[*slot].margin_auto_trail { auto_units += 1; }
            }
            let rest = if auto_units > 0 && rest > 0.01 {
                let each = finite_nonneg(rest / auto_units as f32);
                for slot in line {
                    if items[*slot].margin_auto_lead { items[*slot].main_lead = each; }
                    if items[*slot].margin_auto_trail { items[*slot].main_trail = each; }
                }
                0.0
            } else {
                rest
            };
            let (mut start, mut between) = (0.0f32, 0.0f32);
            match justify {
                "flex-end" | "end" | "right" => start = finite_or_zero(rest),
                "center" => start = finite_or_zero(rest) / 2.0,
                "space-between" => {
                    if count > 1 { between = finite_or_zero(rest / (count as f32 - 1.0)); }
                }
                "space-around" => {
                    if count > 0 {
                        let unit = finite_or_zero(rest) / count as f32;
                        start = unit / 2.0;
                        between = unit;
                    }
                }
                "space-evenly" => {
                    if count > 0 {
                        let unit = finite_or_zero(rest) / (count as f32 + 1.0);
                        start = unit;
                        between = unit;
                    }
                }
                _ => {}
            }

            let mut main_cursor = start;
            for (slot_index, slot) in line.iter().enumerate() {
                let item = &items[*slot];
                // cross_used 是**内容**尺寸（forced 传的是内容盒）。
                // 交叉轴 auto margin 优先于 align-self（CSS Flexbox §9.5）：有 auto 时
                // align 不再拉伸/居中/靠端，剩余交叉空间全归 auto 外边距（双 auto 居中，
                // 单 auto 把项推向对端）。.modal-card::before 的 margin:0 auto 2px 靠这条居中。
                let cross_auto_lead = item.margin_auto_cross_lead;
                let cross_auto_trail = item.margin_auto_cross_trail;
                let cross_auto = cross_auto_lead || cross_auto_trail;
                let outer_cross = finite_or_zero(line_cross) - finite_or_zero(item.cross_lead) - finite_or_zero(item.cross_trail) - finite_nonneg(item.chrome_cross);
                let cross_used = if flex_align_is_stretch(&item.align, item.align_kind) && item.cross_css.is_none() && !cross_auto {
                    finite_nonneg(outer_cross)
                } else if !row_axis && !wrap && item.cross_css.is_none() && !cross_auto && cross_extent > 0.0 {
                    // PM-HUD-1（#211）：列向 nowrap width:auto 非 stretch 交叉宽取 fit-content 而非纯 max-content。
                    // fit-content = min(max-content, max(min-content, avail))，再夹显式 min-width/max-width（内容盒口径）。
                    let natural_c = finite_nonneg(finite_or_zero(item_naturals[*slot]) - finite_or_zero(item.cross_lead) - finite_or_zero(item.cross_trail) - finite_nonneg(item.chrome_cross));
                    let avail_c = finite_nonneg(outer_cross);
                    match item.node {
                        Some(kid) => {
                            let kid_style = self.style_of(kid);
                            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                            let border_box = kid_style.is_border_box();
                            let to_cw = |px: f32| if border_box { finite_nonneg(px - finite_nonneg(item.chrome_cross)) } else { finite_nonneg(px) };
                            let mc_c = finite_nonneg(self.min_content_width(kid, cw, kid_font));
                            let min_w_c = (if crate::layout::WASM_BODY6_FAST { kid_style.min_width_len(cw, kid_font) } else { self.length_key(kid, "minWidth", cw, kid_font) }).map(to_cw).unwrap_or(0.0);
                            let max_w_c = (if crate::layout::WASM_BODY6_FAST { kid_style.max_width_len(cw, kid_font) } else { self.length_key(kid, "maxWidth", cw, kid_font) }).map(to_cw);
                            let fit_c = finite_nonneg(natural_c.min(avail_c.max(mc_c)).max(min_w_c));
                            let clamped = match max_w_c { Some(mw) => fit_c.min(finite_nonneg(mw)), None => fit_c };
                            // 交叉 auto margin 已排除；cross_offset 非 auto 分支用 line_cross - outer 支持 flex-end 负偏移。
                            clamped
                        }
                        None => natural_c.min(avail_c),
                    }
                } else {
                    finite_nonneg(finite_or_zero(item_naturals[*slot]) - finite_or_zero(item.cross_lead) - finite_or_zero(item.cross_trail) - finite_nonneg(item.chrome_cross))
                };
                let mut cross_used = finite_nonneg(cross_used);
                // 交叉轴 min/max 尺寸约束（CSS Flexbox §4.5/§9.4）：stretch 目标或自然/显式交叉尺寸
                // 在传入 layout_box 前按内容盒口径钳制（border-box 先扣自身 padding+border）。
                // 无 min/max 时三个分支完全不变；stretch 无 auto margin 被 max 截断后 cross_offset 对 stretch 仍为 0（贴 cross-start），
                // 非 stretch 偏移按钳后 outer 重算，cross auto margin 继续按钳后尺寸吸收剩余空间。
                if let Some(kid) = item.node {
                    let kid_style = self.style_of(kid);
                    let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                    let border_box = kid_style.is_border_box();
                    let to_cw = |px: f32| if border_box { finite_nonneg(px - finite_nonneg(item.chrome_cross)) } else { finite_nonneg(px) };
                    let basis = if row_axis { ch } else { cw };
                    let min_key = if row_axis { "minHeight" } else { "minWidth" };
                    let max_key = if row_axis { "maxHeight" } else { "maxWidth" };
                    let min_c = (if crate::layout::WASM_BODY6_FAST {
                        if row_axis { kid_style.min_height_len(basis, kid_font) } else { kid_style.min_width_len(basis, kid_font) }
                    } else {
                        self.length_key(kid, min_key, basis, kid_font)
                    }).map(to_cw);
                    let max_c = (if crate::layout::WASM_BODY6_FAST {
                        if row_axis { kid_style.max_height_len(basis, kid_font) } else { kid_style.max_width_len(basis, kid_font) }
                    } else {
                        self.length_key(kid, max_key, basis, kid_font)
                    }).map(to_cw);
                    if let Some(mx) = max_c { cross_used = finite_nonneg(cross_used).min(finite_nonneg(mx)); }
                    if let Some(mn) = min_c { cross_used = finite_nonneg(cross_used).max(finite_nonneg(mn)); }
                    cross_used = finite_nonneg(cross_used);
                }
                // 偏移也按边框盒算：cross_used 是内容尺寸，要补回 leads/trails 与 chrome。
                let outer = finite_nonneg(cross_used) + finite_or_zero(item.cross_lead) + finite_or_zero(item.cross_trail) + finite_nonneg(item.chrome_cross);
                let cross_offset = if cross_auto {
                    let free = finite_nonneg(finite_or_zero(line_cross) - outer);
                    if cross_auto_lead && cross_auto_trail { free / 2.0 }
                    else if cross_auto_lead { free }
                    else { 0.0 }
                } else {
                    if crate::layout::INLINE_BOX_FLEX_FAST {
                        match item.align_kind {
                            FLEX_ALIGN_CENTER => (line_cross - outer) / 2.0,
                            FLEX_ALIGN_FLEX_END | FLEX_ALIGN_END => line_cross - outer,
                            FLEX_ALIGN_BASELINE if row_axis && has_baseline => baseline_ascent - item_baselines[*slot],
                            _ => 0.0,
                        }
                    } else {
                        match item.align.as_str() {
                            "center" => (line_cross - outer) / 2.0,
                            "flex-end" | "end" => line_cross - outer,
                            "baseline" if row_axis && has_baseline => baseline_ascent - item_baselines[*slot],
                            _ => 0.0,
                        }
                    }
                };
                // Reverse main axis: mirror outer interval across content-box main center; physical margins keep their sides.
                let border_main_est = finite_nonneg(item.main) + finite_nonneg(item.chrome_main);
                let main_pos = if main_axis_reverse && main_definite && limit.is_finite() {
                    finite_or_zero(limit - finite_or_zero(main_cursor) - border_main_est - finite_or_zero(item.main_trail))
                } else {
                    finite_or_zero(main_cursor) + finite_or_zero(item.main_lead)
                };
                let inner_cross = finite_or_zero(item.cross_lead) + finite_or_zero(cross_offset);
                let border_cross = finite_nonneg(cross_used) + finite_nonneg(item.chrome_cross);
                let cross_pos = if wrap_reverse {
                    finite_or_zero(cross_start) + finite_or_zero(total_cross_final)
                        - finite_or_zero(line_offset)
                        - inner_cross
                        - border_cross
                        - finite_or_zero(cross_start_phys[line_index])
                } else {
                    finite_or_zero(cross_start) + finite_or_zero(line_offset)
                        + finite_or_zero(lead_offsets[line_index]) + inner_cross
                };
                let (bx, by) = if row_axis { (cx + main_pos, cross_pos) } else { (cross_pos, cy + main_pos) };
                let forced = if row_axis {
                    Some((finite_nonneg(item.main), Some(finite_nonneg(cross_used))))
                } else {
                    Some((finite_nonneg(cross_used), Some(finite_nonneg(item.main))))
                };
                if item.node.is_none() {
                    // 匿名文字 item：按最终主轴宽折出的各行回填行盒；基线 = 行盒上沿 + 上沿高度。
                    if let Some(anon) = item.span {
                        let item_width = finite_nonneg(if row_axis { item.main } else { cross_used });
                        let align_offset = |line_width: f32| -> f32 {
                            match text_align_kind {
                                2 => finite_nonneg((item_width - finite_nonneg(line_width)) / 2.0),
                                1 => finite_nonneg(item_width - finite_nonneg(line_width)),
                                _ => 0.0,
                            }
                        };
                        if item.anon_lines.is_empty() {
                            if anon.end > anon.start {
                                let width = if row_axis { finite_nonneg(item.main) } else { finite_nonneg(anon.max_content).min(item_width) };
                                flex_lines.push(LineBox {
                                    start: anon.start,
                                    end: anon.end,
                                    x: bx + align_offset(width),
                                    width,
                                    baseline: by + anon.base_ascent,
                                    soft_hyphen: None,
                                    justify_extra: 0.0,
                                });
                            }
                        } else {
                            let line_count = item.anon_lines.len();
                            for (line_index, line) in item.anon_lines.iter().enumerate() {
                                if line.end <= line.start { continue; }
                                // 单行行向保持旧口径 width = item.main；折行后按行内容宽。
                                let width = finite_nonneg(if line_count == 1 && row_axis { item.main } else { line.width });
                                flex_lines.push(LineBox {
                                    start: line.start,
                                    end: line.end,
                                    x: bx + align_offset(width),
                                    width,
                                    baseline: by + line_index as f32 * anon.line_height + anon.base_ascent,
                                    soft_hyphen: None,
                                    justify_extra: 0.0,
                                });
                            }
                        }
                    }
                }
                if let Some(kid) = item.node {
                    self.layout_box(kid, bx, by, cw, ch, font_size, base, forced, &[]);
                }
                // 游标按**落位后的实际外框**走：layout_box 里的 min/max、控件 shrink-to-fit、
                // 固有尺寸都可能让实际尺寸与度量时的 item.main 不同。
                let used_main = match item.node {
                    Some(kid) => self
                        .out
                        .get(kid)
                        .and_then(|slot| slot.as_ref())
                        .map(|entry| finite_nonneg(if row_axis { entry.rect[2] } else { entry.rect[3] }))
                        .unwrap_or_else(|| finite_nonneg(item.main) + finite_nonneg(item.chrome_main)),
                    None => finite_nonneg(item.main) + finite_nonneg(item.chrome_main),
                };
                main_cursor = finite_or_zero(main_cursor) + finite_nonneg(used_main) + finite_or_zero(item.main_lead) + finite_or_zero(item.main_trail) + finite_nonneg(gap_main) + finite_or_zero(between);
                let _ = slot_index;
            }
            line_offset = finite_or_zero(line_offset) + finite_nonneg(line_cross);
            if line_index + 1 < lines.len() {
                line_offset = finite_or_zero(line_offset) + finite_nonneg(gap_cross);
            }
        }

        self.lines_of.insert(index, flex_lines);
        if row_axis {
            finite_nonneg(total_cross_final)
        } else {
            // column：高度是主轴总长（auto 高度时就是各行内容之和）。
            let mut main_total = 0.0f32;
            for (line_index, line) in lines.iter().enumerate() {
                let mut total = 0.0f32;
                for slot in line {
                    total += finite_or_zero(items[*slot].main) + finite_or_zero(items[*slot].main_lead) + finite_or_zero(items[*slot].main_trail) + finite_nonneg(items[*slot].chrome_main);
                }
                if line.len() > 1 { total += finite_nonneg(gap_main) * (line.len() as f32 - 1.0); }
                main_total = finite_nonneg(main_total).max(finite_nonneg(total));
                if line_index + 1 < lines.len() { main_total = finite_nonneg(main_total) + finite_nonneg(gap_cross); }
            }
            let _ = cross_start;
            finite_nonneg(main_total)
        }
    }
}

#[cfg(test)]
mod audit_inv_tests {
    use super::*;

    fn node(path: &str, parent: Option<&str>, style: serde_json::Value) -> Node {
        Node {
            path: path.to_string(),
            parent: parent.map(|value| value.to_string()),
            tag: "div".to_string(),
            text: String::new(),
            style,
            text_metrics: None,
            inline: None,
            font_metrics: None,
            first_line: None,
            intrinsic: None,
            col_span: 1,
            row_span: 1,
            order_index: 0,
            transform_containing_block: false,
        }
    }

    fn by_path<'a>(resp: &'a Response, path: &str) -> &'a Box0 {
        resp.nodes.iter().find(|item| item.path == path).expect("node present")
    }

    fn assert_all_finite(resp: &Response) {
        for item in &resp.nodes {
            for value in item.rect.iter().chain(item.content.iter()) {
                assert!(value.is_finite(), "{} rect/content must stay finite, got {value}", item.path);
            }
            for line in &item.lines {
                assert!(line.x.is_finite() && line.width.is_finite() && line.baseline.is_finite(), "{} line must stay finite", item.path);
                assert!(line.end >= line.start, "{} line interval reversed", item.path);
            }
        }
    }

    #[test]
    fn negative_flex_grow_clamped_to_zero() {
        // 旧行为：grow_sum = -2+1 = -1 <= 0，整行不分配；钳零后 b 独得自由空间。
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "400px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "40px", "height": "10px", "flexGrow": "-2"})),
            node("b", Some("root"), serde_json::json!({"width": "40px", "height": "10px", "flexGrow": "1"})),
        ];
        let resp = run_nodes(&Viewport { width: 400.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        assert!((by_path(&resp, "a").rect[2] - 40.0).abs() < 0.01, "a {:?}", by_path(&resp, "a").rect);
        assert!((by_path(&resp, "b").rect[2] - 360.0).abs() < 0.01, "b {:?}", by_path(&resp, "b").rect);
    }

    #[test]
    fn negative_gap_clamped_to_zero() {
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "300px", "height": "40px", "columnGap": "-20px"})),
            node("a", Some("root"), serde_json::json!({"width": "100px", "height": "10px"})),
            node("b", Some("root"), serde_json::json!({"width": "100px", "height": "10px"})),
        ];
        let resp = run_nodes(&Viewport { width: 300.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        assert!((by_path(&resp, "b").rect[0] - 100.0).abs() < 0.01, "b {:?}", by_path(&resp, "b").rect);
    }

    #[test]
    fn shrink_below_negative_min_stays_finite_and_clamped() {
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "100px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "200px", "height": "10px", "flexShrink": "1", "minWidth": "-50px"})),
        ];
        let resp = run_nodes(&Viewport { width: 100.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        assert!((by_path(&resp, "a").rect[2] - 100.0).abs() < 0.01, "a {:?}", by_path(&resp, "a").rect);
    }

    #[test]
    fn nonfinite_gap_and_basis_stay_finite() {
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "300px", "height": "40px", "columnGap": "calc(10px / 0)"})),
            node("a", Some("root"), serde_json::json!({"width": "100px", "height": "10px", "flexBasis": "calc(10px / 0)"})),
            node("b", Some("root"), serde_json::json!({"width": "100px", "height": "10px", "flexGrow": "calc(1 / 0)"})),
        ];
        let resp = run_nodes(&Viewport { width: 300.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
    }

    #[test]
    fn finite_helpers_preserve_finite_and_zero_nonfinite() {
        assert_eq!(finite_or_zero(3.5), 3.5);
        assert_eq!(finite_or_zero(-2.0), -2.0);
        assert_eq!(finite_or_zero(f32::NAN), 0.0);
        assert_eq!(finite_or_zero(f32::INFINITY), 0.0);
        assert_eq!(finite_or_zero(f32::NEG_INFINITY), 0.0);
        assert_eq!(finite_nonneg(3.5), 3.5);
        assert_eq!(finite_nonneg(-2.0), 0.0);
        assert_eq!(finite_nonneg(f32::INFINITY), 0.0);
    }

    #[test]
    fn wrap_anon_lines_nonfinite_advances_become_zero() {
        let advances = [f32::NAN, 10.0, -5.0, f32::INFINITY];
        let anon = AnonText {
            text_offset: 0,
            trim_start: 0,
            trim_end: 4,
            start: 0,
            end: 4,
            max_content: 10.0,
            base_ascent: 8.0,
            line_height: 10.0,
            text: Some("abcd"),
            advances: Some(&advances),
        };
        let lines = wrap_anon_lines(&anon, 100.0, false, false);
        assert_eq!(lines.len(), 1, "{lines:?}", lines = lines.len());
        assert!((lines[0].width - 10.0).abs() < 0.01, "width {}", lines[0].width);
        assert!(lines[0].end >= lines[0].start);
    }

    #[test]
    fn wrap_anon_lines_nonfinite_max_width_becomes_zero() {
        let advances = [10.0, 10.0];
        let anon = AnonText {
            text_offset: 0,
            trim_start: 0,
            trim_end: 2,
            start: 0,
            end: 2,
            max_content: 20.0,
            base_ascent: 8.0,
            line_height: 10.0,
            text: Some("ab"),
            advances: Some(&advances),
        };
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -3.0] {
            let lines = wrap_anon_lines(&anon, bad, true, false);
            assert_eq!(lines.len(), 1);
            assert_eq!(lines[0].width, 0.0, "bad={bad}");
        }
    }

    #[test]
    fn push_anon_unit_saturates_offsets_and_width() {
        let mut units: Vec<AnonUnit> = Vec::new();
        let mut prev: Option<char> = None;
        push_anon_unit(&mut units, &mut prev, usize::MAX, 5, 3, 'a', f32::NAN, false);
        assert_eq!(units.len(), 1);
        assert!(units[0].end >= units[0].start);
        assert_eq!(units[0].width, 0.0);
        push_anon_unit(&mut units, &mut prev, 0, 6, 7, 'b', f32::INFINITY, false);
        assert!(units.iter().all(|unit| unit.width.is_finite() && unit.end >= unit.start));
    }

    #[test]
    fn auto_margin_zero_on_negative_free_space() {
        // CSS Flexbox §9.5: auto margins only absorb positive remaining free space.
        // 200px container, two non-shrinking 150px items -> deficit -100px;
        // b's margin-left:auto must resolve to 0, so b stays at x=150 (overflow right)
        // instead of getting a negative auto margin pulling it left.
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "200px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "150px", "height": "10px", "flexShrink": "0"})),
            node("b", Some("root"), serde_json::json!({"width": "150px", "height": "10px", "flexShrink": "0", "marginLeft": "auto"})),
        ];
        let resp = run_nodes(&Viewport { width: 400.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        let a = by_path(&resp, "a");
        let b = by_path(&resp, "b");
        assert!((a.rect[0] - 0.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((a.rect[2] - 150.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((b.rect[0] - 150.0).abs() < 0.01, "auto margin must be 0 under deficit, b {:?}", b.rect);
        assert!((b.rect[2] - 150.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[0] + b.rect[2] - 300.0).abs() < 0.01, "b {:?}", b.rect);
    }

    #[test]
    fn auto_margin_zero_after_shrink_consumes_free_space() {
        // Default flex-shrink:1 shrinks 2×150 items into 200 -> 100 each, leaving
        // 0 free space; margin-left:auto still resolves to 0 and b sits at x=100.
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "200px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "150px", "height": "10px"})),
            node("b", Some("root"), serde_json::json!({"width": "150px", "height": "10px", "marginLeft": "auto"})),
        ];
        let resp = run_nodes(&Viewport { width: 400.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        let b = by_path(&resp, "b");
        assert!((b.rect[0] - 100.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[2] - 100.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[0] + b.rect[2] - 200.0).abs() < 0.01, "b {:?}", b.rect);
    }

    #[test]
    fn auto_margin_positive_free_space_splits_evenly() {
        // 400px container, 2×100px items, both margin-left:auto: 200px free space
        // splits into 100/100 -> a at x=100, b at x=300, right edge flush at 400.
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "400px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "100px", "height": "10px", "marginLeft": "auto"})),
            node("b", Some("root"), serde_json::json!({"width": "100px", "height": "10px", "marginLeft": "auto"})),
        ];
        let resp = run_nodes(&Viewport { width: 400.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        let a = by_path(&resp, "a");
        let b = by_path(&resp, "b");
        assert!((a.rect[0] - 100.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((a.rect[2] - 100.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((b.rect[0] - 300.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[2] - 100.0).abs() < 0.01, "b {:?}", b.rect);
        assert!(b.rect[0] + b.rect[2] <= 400.0 + 0.01, "right edge must stay inside container: {:?}", b.rect);

        // Opposing auto margins (a margin-right:auto, b margin-left:auto) share the
        // 200px free space equally: 100px each, leaving a 200px gap between items.
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "400px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "100px", "height": "10px", "marginRight": "auto"})),
            node("b", Some("root"), serde_json::json!({"width": "100px", "height": "10px", "marginLeft": "auto"})),
        ];
        let resp = run_nodes(&Viewport { width: 400.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        let a = by_path(&resp, "a");
        let b = by_path(&resp, "b");
        assert!((a.rect[0] - 0.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((b.rect[0] - 300.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[0] - (a.rect[0] + a.rect[2]) - 200.0).abs() < 0.01, "gap a={:?} b={:?}", a.rect, b.rect);
        assert!(b.rect[0] + b.rect[2] <= 400.0 + 0.01, "right edge must stay inside container: {:?}", b.rect);
    }

    #[test]
    fn flex_shrink_min_width_floor_all_items_clamped() {
        // CSS Flexbox §9.7: min-width is a hard floor. 200px container with two
        // 150px items at min-width:120px cannot shrink past 120 each, so both freeze
        // at 120 (total 240) and overflow the container instead of violating min-width.
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "200px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "150px", "height": "10px", "minWidth": "120px"})),
            node("b", Some("root"), serde_json::json!({"width": "150px", "height": "10px", "minWidth": "120px"})),
        ];
        let resp = run_nodes(&Viewport { width: 400.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        let a = by_path(&resp, "a");
        let b = by_path(&resp, "b");
        assert!((a.rect[0] - 0.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((a.rect[2] - 120.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((b.rect[0] - 120.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[2] - 120.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[0] + b.rect[2] - 240.0).abs() < 0.01, "b {:?}", b.rect);
    }

    #[test]
    fn flex_shrink_freezes_min_width_item_and_refits_sibling() {
        // 200px container, a=150 min-width:120, b=150 auto min. First pass gives
        // tentative 100/100; a violates min-width and freezes at 120, then the
        // remaining -70 deficit lands on b alone: b = 150 - 70 = 80, total 200.
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "200px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "150px", "height": "10px", "minWidth": "120px"})),
            node("b", Some("root"), serde_json::json!({"width": "150px", "height": "10px"})),
        ];
        let resp = run_nodes(&Viewport { width: 400.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        let a = by_path(&resp, "a");
        let b = by_path(&resp, "b");
        assert!((a.rect[0] - 0.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((a.rect[2] - 120.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((b.rect[0] - 120.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[2] - 80.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[0] + b.rect[2] - 200.0).abs() < 0.01, "b {:?}", b.rect);
    }

    #[test]
    fn flex_shrink_scales_proportionally_with_equal_factors() {
        // 300px container, two 200px items -> deficit -100 split by equal
        // shrink×base weights: each shrinks by 50 to 150, filling the row exactly.
        let nodes = vec![
            node("root", None, serde_json::json!({"display": "flex", "flexDirection": "row", "width": "300px", "height": "40px"})),
            node("a", Some("root"), serde_json::json!({"width": "200px", "height": "10px"})),
            node("b", Some("root"), serde_json::json!({"width": "200px", "height": "10px"})),
        ];
        let resp = run_nodes(&Viewport { width: 400.0, height: 100.0 }, &nodes);
        assert_all_finite(&resp);
        let a = by_path(&resp, "a");
        let b = by_path(&resp, "b");
        assert!((a.rect[2] - 150.0).abs() < 0.01, "a {:?}", a.rect);
        assert!((b.rect[0] - 150.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[2] - 150.0).abs() < 0.01, "b {:?}", b.rect);
        assert!((b.rect[0] + b.rect[2] - 300.0).abs() < 0.01, "b {:?}", b.rect);
    }
}

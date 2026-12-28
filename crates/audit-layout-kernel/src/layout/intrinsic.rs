// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;

/// 纯百分比（`100%` / `50.5%`）：intrinsic sizing 里按 auto 处理。
/// `min(620px, 100%)` / `calc(100% - 20px)` 是混算，含确定项，不得当纯百分比跳过，
/// 否则 `width: min(620px, 100%)` 的网格项会退化成 max-content 把父容器撑出视口（PAT-12 390）。
fn pure_percentage(text: &str) -> bool {
    match style::trim_ws(text).strip_suffix('%') {
        // `inf%` / `nan%` parse via numparse's std fallback, but a non-finite
        // percentage is not a definite percentage here: the whole value must
        // fall through to the length resolver, which filters non-finite
        // results to None (auto), instead of being treated as a pure
        // percentage and skipped as indefinite. Either way the size is
        // auto, but only the resolver path honors min()/calc() siblings.
        Some(number) => crate::layout::numparse::parse_f32(style::trim_ws(number))
            .map(|value| value.is_finite())
            .unwrap_or(false),
        None => false,
    }
}

/// 文本段在 min-content 约束下的宽：最长不可断片段。
/// 规则与行内断行一致（CJK 逐字可断、数字/拉丁整词不断、空白可断）；nowrap/pre 不折行取整段。
pub(super) fn text_min_content_width(
    width: f32,
    trim_width: Option<f32>,
    text: Option<&str>,
    advances: Option<&[f32]>,
    nowrap: bool,
    preserve: bool,
) -> f32 {
    // Advances/widths come from the host payload: a NaN/Infinity/negative
    // value must never poison intrinsic widths downstream (grid track
    // sizing, boxes). Treat any non-finite metric as 0, matching the
    // per-advance `advance.max(0.0)` guards below, which pass NaN through.
    let fallback = {
        let candidate = trim_width.unwrap_or(width);
        if candidate.is_finite() { candidate.max(0.0) } else { 0.0 }
    };
    if nowrap {
        return fallback;
    }
    let (Some(value), Some(list)) = (text, advances) else {
        return fallback;
    };
    if value.is_empty() || list.is_empty() {
        return fallback;
    }
    if crate::layout::WASM_BODY6_FAST && value.is_ascii() {
        let bytes = value.as_bytes();
        let mut widest = 0.0f32;
        let mut run = 0.0f32;
        let mut has_run = false;
        let mut prev: Option<u8> = None;
        for (index, &byte) in bytes.iter().enumerate() {
            let advance = list.get(index).copied().unwrap_or(0.0);
            if byte == b'\r' { continue; }
            if preserve && byte == b'\n' {
                if has_run {
                    widest = widest.max(run);
                    run = 0.0;
                    has_run = false;
                }
                prev = None;
                continue;
            }
            if matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c) && !preserve {
                if has_run {
                    widest = widest.max(run);
                    run = 0.0;
                    has_run = false;
                }
                prev = None;
                continue;
            }
            if let Some(previous) = prev {
                if super::inline::ascii_can_break_between_fast(previous, byte) {
                    if has_run { widest = widest.max(run); }
                    run = 0.0;
                }
            }
            run += if advance.is_finite() { advance.max(0.0) } else { 0.0 };
            has_run = true;
            prev = Some(byte);
        }
        if has_run { widest = widest.max(run); }
        return if widest.is_finite() { widest.max(0.0) } else { 0.0 };
    }
    let mut widest = 0.0f32;
    let mut run = 0.0f32;
    let mut has_run = false;
    let mut prev: Option<char> = None;
    for (index, ch) in value.chars().enumerate() {
        let advance = *list.get(index).unwrap_or(&0.0);
        if ch == '\r' { continue; }
        if preserve && ch == '\n' {
            if has_run {
                widest = widest.max(run);
                run = 0.0;
                has_run = false;
            }
            prev = None;
            continue;
        }
        if ch.is_whitespace() && !preserve {
            if has_run {
                widest = widest.max(run);
                run = 0.0;
                has_run = false;
            }
            prev = None;
            continue;
        }
        if let Some(previous) = prev {
            if super::text::can_break_between(previous, ch) {
                if has_run { widest = widest.max(run); }
                run = 0.0;
            }
        }
        run += if advance.is_finite() { advance.max(0.0) } else { 0.0 };
        has_run = true;
        prev = Some(ch);
    }
    if has_run { widest = widest.max(run); }
    if widest.is_finite() { widest.max(0.0) } else { 0.0 }
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// 节点的内容宽按自身 min-width/max-width 夹一遍（box-sizing 语义同 layout_box）。
    /// flex 容器的 max-content 主轴贡献必须含子项 min/max 钳制，否则子项 min-width 被忽略：
    /// wrap 容器会按被低估的宽定宽，随后子项在窄宽内被迫换行（PAT-34 #169）。
    pub(super) fn clamp_intrinsic_width(&self, index: usize, containing_width: f32, font: f32, content_w: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let chrome = padding.horizontal() + border.horizontal();
        let box_sizing = if crate::layout::WASM_BODY6_FAST { "" } else { self.keyword(index, "boxSizing", "content-box") };
        let border_box = if crate::layout::WASM_BODY6_FAST { style_value.is_border_box() } else { box_sizing == "border-box" };
        // A NaN/Infinity bound (e.g. `max-width: inf%` that escaped the
        // pure-percentage guard via a calc, or a % of an infinite basis)
        // must read as "no bound", not swallow the content width: drop
        // non-finite bounds before clamping. Negative bounds clamp to 0
        // in the shrink arms below, as before.
        let finite = |value: Option<f32>| value.filter(|px| px.is_finite());
        let shrink = |value: Option<f32>| finite(value).map(|px| if border_box { (px - chrome).max(0.0) } else { px.max(0.0) });
        // Percentage min/max-width is indefinite during intrinsic sizing (CSS
        // Sizing): treat it as auto/none instead of resolving against the
        // containing block width, which would make max-content depend on it.
        let min_w = if pure_percentage(if crate::layout::WASM_BODY6_FAST { style_value.raw("minWidth") } else { self.raw(index, "minWidth") }) {
            None
        } else {
            shrink(if crate::layout::WASM_BODY6_FAST { style_value.min_width_len(containing_width, font_size) } else { self.length_key(index, "minWidth", containing_width, font_size) })
        };
        let max_w = if pure_percentage(if crate::layout::WASM_BODY6_FAST { style_value.raw("maxWidth") } else { self.raw(index, "maxWidth") }) {
            None
        } else {
            shrink(if crate::layout::WASM_BODY6_FAST { style_value.max_width_len(containing_width, font_size) } else { self.length_key(index, "maxWidth", containing_width, font_size) })
        };
        clamp_to(content_w, min_w, max_w)
    }

    /// 子盒的 min-content 主轴贡献（外框宽 = 内容 min-content 夹取后 + padding/border）：
    /// 显式 width（非纯百分比）按 width 尺寸，否则按内容 min-content。
    fn min_content_outer_width(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let chrome = padding.horizontal() + border.horizontal();
        let box_sizing = if crate::layout::WASM_BODY6_FAST { "" } else { self.keyword(index, "boxSizing", "content-box") };
        let border_box = if crate::layout::WASM_BODY6_FAST { style_value.is_border_box() } else { box_sizing == "border-box" };
        let width_raw = if crate::layout::WASM_BODY6_FAST { style_value.raw("width") } else { self.raw(index, "width") };
        let base_content = if !pure_percentage(width_raw) {
            // Non-finite explicit width (percent-of-infinite-basis, huge
            // literal) reads as auto here, matching style::resolved's
            // finite filter on the non-fast path.
            if let Some(value) = (if crate::layout::WASM_BODY6_FAST { style_value.width_len(containing_width, font_size) } else { self.length_key(index, "width", containing_width, font_size) }).filter(|value| value.is_finite()) {
                if border_box { (value - chrome).max(0.0) } else { value.max(0.0) }
            } else {
                self.min_content_width(index, containing_width, font_size)
            }
        } else {
            self.min_content_width(index, containing_width, font_size)
        };
        let clamped = self.clamp_intrinsic_width(index, containing_width, font_size, base_content);
        clamped + chrome
    }

    /// WasmBody8：帧内 min-content 宽纯函数备忘（同 index + 宽度/字号 bits 复用）。
    pub(super) fn min_content_width(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        if !crate::layout::WASM_BODY8_FAST {
            return self.min_content_width_uncached(index, containing_width, font);
        }
        let cw_bits = containing_width.to_bits();
        let font_bits = font.to_bits();
        let epoch = self.width_epoch_for(index);
        {
            let cache = self.min_content_width_cache.borrow();
            if let Some(value) = cache.get(index, cw_bits, font_bits, epoch) {
                return f32::from_bits(value);
            }
        }
        let value = self.min_content_width_uncached(index, containing_width, font);
        self.min_content_width_cache.borrow_mut().put(index, cw_bits, font_bits, epoch, value.to_bits());
        value
    }

    /// 内容盒 min-content 宽（CSS Sizing/Flexbox §4.5 content size suggestion）。
    /// 文本取最长不可断片段；row flex 各项 outer min-content contribution（wrap 取最大、
    /// 单行求和+gap）；column flex/块容器取最大；replaced 取固有宽。
    fn min_content_width_uncached(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let container_type = if crate::layout::WASM_BODY6_FAST { "" } else { self.keyword(index, "containerType", "normal") };
        if if crate::layout::WASM_BODY6_FAST { style_value.is_size_container() } else { container_type == "size" || container_type == "inline-size" } {
            return 0.0;
        }
        if if crate::layout::WASM_BODY6_FAST { style_value.is_table_container() } else { self.is_table_container(index) } {
            return self.table_natural_width(index, containing_width, font);
        }
        let (preserve, nowrap) = if crate::layout::WASM_BODY6_FAST {
            style_value.white_space_flags()
        } else {
            let white_space = self.keyword(index, "whiteSpace", "normal");
            (style::contains_sub(white_space, "pre"), style::contains_sub(white_space, "nowrap") || white_space == "pre")
        };
        if if crate::layout::WASM_BODY6_FAST { style_value.is_flex_container() } else { self.is_flex_container(index) } {
            let row_flex = if crate::layout::WASM_BODY6_FAST { style_value.keyword("flexDirection", "row") } else { self.keyword(index, "flexDirection", "row") }.starts_with("row");
            let wrap_value = if crate::layout::WASM_BODY6_FAST { style_value.keyword("flexWrap", "nowrap") } else { self.keyword(index, "flexWrap", "nowrap") };
            let wraps = wrap_value == "wrap" || wrap_value == "wrap-reverse";
            let mut single = 0.0f32;
            let mut total = 0.0f32;
            let mut count = 0usize;
            let entries = self.inline_of(index);
            if !entries.is_empty() {
                for entry in entries {
                    let outer = match entry {
                        InlineEntry::Text { width, trim_width, text, advances, .. } => {
                            let trimmed = trim_width.unwrap_or(*width);
                            if trimmed <= 0.01 { continue; }
                            text_min_content_width(*width, *trim_width, text.as_deref(), advances.as_deref(), nowrap, preserve)
                        }
                        InlineEntry::Element { path } => {
                            let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                            let kid_style = self.style_of(kid);
                            if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } { continue; }
                            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                            let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                            self.min_content_outer_width(kid, containing_width, kid_font) + kid_margin.horizontal()
                        }
                    };
                    single = single.max(outer);
                    total += outer;
                    count += 1;
                }
            } else {
                for kid in self.kids_of(index).iter().copied() {
                    let kid_style = self.style_of(kid);
                    if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } { continue; }
                    let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                    let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                    let outer = self.min_content_outer_width(kid, containing_width, kid_font) + kid_margin.horizontal();
                    single = single.max(outer);
                    total += outer;
                    count += 1;
                }
            }
            if row_flex {
                if wraps { return if single.is_finite() { single.max(0.0) } else { 0.0 }; }
                let gap = if crate::layout::WASM_BODY6_FAST { style_value.column_gap_len(0.0, font_size).unwrap_or(0.0) } else { self.resolved_px_key(index, "columnGap", 0.0, font_size) };
                // A non-finite container gap must not poison the row total;
                // finite gaps keep the historical arithmetic exactly.
                let gap = if gap.is_finite() { gap } else { 0.0 };
                if count > 1 { total += gap * (count as f32 - 1.0); }
                return if total.is_finite() { total.max(0.0) } else { 0.0 };
            }
            return if single.is_finite() { single.max(0.0) } else { 0.0 };
        }
        if let Some([intrinsic_w, _]) = self.nodes.intrinsic(index) {
            return intrinsic_w.max(0.0);
        }
        if self.has_inline_content(index) {
            let entries = self.inline_of(index);
            let mut widest = 0.0f32;
            if !entries.is_empty() {
                for entry in entries {
                    match entry {
                        InlineEntry::Text { width, trim_width, text, advances, .. } => {
                            let trimmed = trim_width.unwrap_or(*width);
                            if trimmed <= 0.01 { continue; }
                            widest = widest.max(text_min_content_width(*width, *trim_width, text.as_deref(), advances.as_deref(), nowrap, preserve));
                        }
                        InlineEntry::Element { path } => {
                            let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                            let kid_style = self.style_of(kid);
                            if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } { continue; }
                            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                            let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                            widest = widest.max(self.min_content_outer_width(kid, containing_width, kid_font) + kid_margin.horizontal());
                        }
                    }
                }
                let text_indent = self.intrinsic_text_indent(index, font_size);
                return if widest > 0.0 { (widest + text_indent).max(0.0) } else { 0.0 };
            }
            if let Some(metrics) = self.nodes.text_metrics(index) {
                let m = metrics.width;
                widest = widest.max(if m > 0.0 { (m + self.intrinsic_text_indent(index, font_size)).max(0.0) } else { m });
            }
            for kid in self.kids_of(index).iter().copied() {
                let kid_style = self.style_of(kid);
                if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } { continue; }
                let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                widest = widest.max(self.min_content_outer_width(kid, containing_width, kid_font) + kid_margin.horizontal());
            }
            return widest.max(0.0);
        }
        let mut widest = 0.0f32;
        let entries = self.inline_of(index);
        let has_text_entry = entries.iter().any(|entry| matches!(entry, InlineEntry::Text { .. }));
        // 没有 inline 文本条目的合成请求才退回 textMetrics 整段宽。
        // 有文本条目时按最长不可断片段逐段算：块容器自身文本与块子盒混排时，
        // textMetrics.width 是全段宽（还含尾随空白），会把 auto_min 抬高成整行宽。
        let text_indent = self.intrinsic_text_indent(index, font_size);
        if !has_text_entry {
            if let Some(metrics) = self.nodes.text_metrics(index) {
                let m = metrics.width;
                widest = widest.max(if m > 0.0 { (m + text_indent).max(0.0) } else { m });
            }
        }
        // 块容器自身文本（与块子盒混排时）也按最长不可断片段参与（首行片段加一次 text-indent）。
        for entry in entries {
            if let InlineEntry::Text { width, trim_width, text, advances, .. } = entry {
                let trimmed = trim_width.unwrap_or(*width);
                if trimmed <= 0.01 { continue; }
                let seg_min = text_min_content_width(*width, *trim_width, text.as_deref(), advances.as_deref(), nowrap, preserve);
                widest = widest.max((seg_min + text_indent).max(0.0));
            }
        }
        for kid in self.kids_of(index).iter().copied() {
            let kid_style = self.style_of(kid);
            if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } { continue; }
            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
            let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
            widest = widest.max(self.min_content_outer_width(kid, containing_width, kid_font) + kid_margin.horizontal());
        }
        widest.max(0.0)
    }

    /// 内容盒 min-content 高度（列向 flex 自动最小尺寸的 content size suggestion）：
    /// 在给定交叉宽下按 auto 高量一遍内容（忽略自身显式 height），保留自身 min/max-height 夹取。
    /// 尺寸 containment 的 auto 高贡献为 0（与 min_content_width 同口径）。
    pub(super) fn min_content_height(
        &mut self,
        index: usize,
        containing_width: f32,
        containing_height: f32,
        font: f32,
        forced_width: Option<f32>,
    ) -> f32 {
        let container_type = if crate::layout::WASM_BODY6_FAST { "" } else { self.keyword(index, "containerType", "normal") };
        let is_size_container = if crate::layout::WASM_BODY6_FAST { self.style_of(index).is_size_container() } else { container_type == "size" || container_type == "inline-size" };
        if is_size_container {
            return 0.0;
        }
        let laid = self.layout_box_auto_height(
            index, containing_width, containing_height.max(0.0), font, forced_width,
        );
        laid.content[3].max(0.0)
    }

    /// WasmBody8：帧内 max-content 宽纯函数备忘（同 index + 宽度/字号 bits 复用）。
    pub(super) fn intrinsic_width(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        if !crate::layout::WASM_BODY8_FAST {
            return self.intrinsic_width_uncached(index, containing_width, font);
        }
        let cw_bits = containing_width.to_bits();
        let font_bits = font.to_bits();
        let epoch = self.width_epoch_for(index);
        {
            let cache = self.intrinsic_width_cache.borrow();
            if let Some(value) = cache.get(index, cw_bits, font_bits, epoch) {
                return f32::from_bits(value);
            }
        }
        let value = self.intrinsic_width_uncached(index, containing_width, font);
        self.intrinsic_width_cache.borrow_mut().put(index, cw_bits, font_bits, epoch, value.to_bits());
        value
    }

    /// 内容宽度：显式宽度优先，否则取「文本宽度 / 子盒最大宽度」当最大内容宽。
    fn intrinsic_width_uncached(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let padding = self.padding_edges(index, &style_value, containing_width, font_size);
        let border = self.border_edges(index, &style_value, containing_width, font_size);
        let chrome = padding.horizontal() + border.horizontal();
        let box_sizing = if crate::layout::WASM_BODY6_FAST { "" } else { self.keyword(index, "boxSizing", "content-box") };
        let border_box = if crate::layout::WASM_BODY6_FAST { style_value.is_border_box() } else { box_sizing == "border-box" };
        // Percentage width is indefinite for max-content sizing: a child with
        // width:100% (e.g. boxhead .hpbar i) must contribute its own content
        // width, not 100% of the containing block — otherwise shrink-to-fit
        // ancestors (.hud-bl) get stretched to the available width.
        let width_raw = if crate::layout::WASM_BODY6_FAST { style_value.raw("width") } else { self.raw(index, "width") };
        if !pure_percentage(width_raw) {
            if let Some(value) = (if crate::layout::WASM_BODY6_FAST { style_value.width_len(containing_width, font_size) } else { self.length_key(index, "width", containing_width, font_size) }).filter(|value| value.is_finite()) {
                return if border_box { (value - chrome).max(0.0) } else { value.max(0.0) };
            }
        }
        // 尺寸 containment：auto 宽的 max-content 就是 0（不看内容）。
        let container_type = if crate::layout::WASM_BODY6_FAST { "" } else { self.keyword(index, "containerType", "normal") };
        if if crate::layout::WASM_BODY6_FAST { style_value.is_size_container() } else { container_type == "size" || container_type == "inline-size" } {
            return 0.0;
        }
        // 表格的 max-content 就是自然列宽总和（+间距/半边框）。
        if if crate::layout::WASM_BODY6_FAST { style_value.is_table_container() } else { self.is_table_container(index) } {
            return self.table_natural_width(index, containing_width, font);
        }
        // flex 容器的 max-content 按实际 flex 子项算：文本段用**裁掉首尾空白**的宽度
        // （匿名 flex item 就是裁过的，直接拿 text_metrics 会多算一截空白），
        // 行方向是各 item 之和 + gap；列方向取最宽的那一项。
        // ABI v2 行内树流下子项不在 inline 条目表里（文本是独立子行），inline 序列为空时
        // 必须回退到 kids（与 flex_layout 的 entries→kids 回退同源），否则 inline-flex /
        // 绝对定位 flex 的 shrink-to-fit 宽恒为 0，子项被压塌。
        if if crate::layout::WASM_BODY6_FAST { style_value.is_flex_container() } else { self.is_flex_container(index) } {
            let row_flex = if crate::layout::WASM_BODY6_FAST { style_value.keyword("flexDirection", "row") } else { self.keyword(index, "flexDirection", "row") }.starts_with("row");
            let mut single = 0.0f32;
            let mut total = 0.0f32;
            let mut count = 0usize;
            let entries = self.inline_of(index);
            if !entries.is_empty() {
                for entry in entries {
                    let outer = match entry {
                        InlineEntry::Text { width, trim_width, .. } => {
                            let trimmed = trim_width.unwrap_or(*width);
                            if trimmed <= 0.01 {
                                continue;
                            }
                            trimmed
                        }
                        InlineEntry::Element { path } => {
                            let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                            let kid_style = self.style_of(kid);
                            if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } {
                                continue;
                            }
                            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                            let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                            let intrinsic = self.intrinsic_width(kid, containing_width, kid_font);
                            self.clamp_intrinsic_width(kid, containing_width, kid_font, intrinsic)
                                + kid_margin.horizontal()
                                + self.intrinsic_chrome(kid, containing_width, kid_font)
                        }
                    };
                    single = single.max(outer);
                    total += outer;
                    count += 1;
                }
            } else {
                for kid in self.kids_of(index).iter().copied() {
                    let kid_style = self.style_of(kid);
                    if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } {
                        continue;
                    }
                    let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                    let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                    let intrinsic = self.intrinsic_width(kid, containing_width, kid_font);
                    let outer = self.clamp_intrinsic_width(kid, containing_width, kid_font, intrinsic)
                        + kid_margin.horizontal()
                        + self.intrinsic_chrome(kid, containing_width, kid_font);
                    single = single.max(outer);
                    total += outer;
                    count += 1;
                }
            }
            if row_flex {
                let gap = if crate::layout::WASM_BODY6_FAST { style_value.column_gap_len(0.0, font_size).unwrap_or(0.0) } else { self.resolved_px_key(index, "columnGap", 0.0, font_size) };
                let gap = if gap.is_finite() { gap } else { 0.0 };
                if count > 1 {
                    total += gap * (count as f32 - 1.0);
                }
                return if total.is_finite() { total.max(0.0) } else { 0.0 };
            }
            return if single.is_finite() { single.max(0.0) } else { 0.0 };
        }
        // replaced 元素（canvas/img/svg/video）没有 CSS 宽时，max-content 就是固有宽：
        // 漏了它，行内项会按 0 宽推进（svg 图标互相叠在同一起点上），
        // 弹性项里量到的宽也会是 0。盒尺寸本身由 layout_box 的 replaced 分支定，不受影响。
        if let Some([intrinsic_w, _]) = self.nodes.intrinsic(index) {
            return intrinsic_w.max(0.0);
        }
        // 行内格式化上下文的 max-content 是全部行内项之和（空白段取折叠后的单个空格宽）：
        // 绝对定位/浮动的面板 width:auto 按它收缩，只取最宽子项会把一排图标挤成竖排。
        if self.has_inline_content(index) {
            let mut total = 0.0f32;
            let entries = self.inline_of(index);
            if !entries.is_empty() {
                for entry in entries {
                    match entry {
                        InlineEntry::Text { width, .. } => total += *width,
                        InlineEntry::Element { path } => {
                            let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                            let kid_style = self.style_of(kid);
                            if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } {
                                continue;
                            }
                            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                            let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                            total += self.intrinsic_width(kid, containing_width, kid_font)
                                + kid_margin.horizontal()
                                + self.intrinsic_chrome(kid, containing_width, kid_font);
                        }
                    }
                }
                let text_indent = self.intrinsic_text_indent(index, font_size);
                return if total > 0.0 { (total + text_indent).max(0.0) } else { 0.0 };
            }
            for kid in self.kids_of(index).iter().copied() {
                let kid_style = self.style_of(kid);
                if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } {
                    continue;
                }
                let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                total += self.intrinsic_width(kid, containing_width, kid_font)
                    + kid_margin.horizontal()
                    + self.intrinsic_chrome(kid, containing_width, kid_font);
            }
            if total > 0.0 {
                return (total + self.intrinsic_text_indent(index, font_size)).max(0.0);
            }
        }
        let mut widest = 0.0f32;
        // 块容器自身文本/行内子盒被块级子盒切成若干匿名行内块：max-content 取各段最大宽，
        // 段边界上的首尾空白按 trimWidth 裁掉（.meta span 的 "击杀 " 宽 = 33.125 而非 38.052）。
        let text_indent = self.intrinsic_text_indent(index, font_size);
        if let Some(mixed) = self.anonymous_inline_max_width(index, containing_width, font_size) {
            widest = widest.max(if mixed > 0.0 { (mixed + text_indent).max(0.0) } else { mixed });
        } else if let Some(metrics) = self.nodes.text_metrics(index) {
            let m = metrics.width;
            widest = widest.max(if m > 0.0 { (m + text_indent).max(0.0) } else { m });
        }
        for kid in self.kids_of(index).iter().copied() {
            let kid_style = self.style_of(kid);
            if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } {
                continue;
            }
            let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
            let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
            widest = widest.max(self.intrinsic_width(kid, containing_width, kid_font) + kid_margin.horizontal());
        }
        widest
    }

    /// Used content-box width when an element is laid out directly (inline
    /// formatting, floats, inline-level atoms). A percentage width resolves
    /// against the definite containing width here; only max-content contribution
    /// calculations treat it as indefinite/auto.
    pub(super) fn used_content_width(&self, index: usize, containing_width: f32, font: f32) -> f32 {
        if crate::layout::WASM_BODY6_FAST {
            let style_value = self.style_of(index);
            if style_value.raw("width").contains('%') {
                let font_size = self.font_size_for(style_value, font);
                if let Some(value) = style_value.width_len(containing_width, font_size).filter(|value| value.is_finite()) {
                    let padding = self.padding_edges(index, &style_value, containing_width, font_size);
                    let border = self.border_edges(index, &style_value, containing_width, font_size);
                    let chrome = padding.horizontal() + border.horizontal();
                    return if style_value.is_border_box() { (value - chrome).max(0.0) } else { value.max(0.0) };
                }
            }
            return self.intrinsic_width(index, containing_width, font);
        }
        if self.raw(index, "width").contains('%') {
            let style_value = self.style_of(index);
            let font_size = self.font_size_of(index, font);
            if let Some(value) = self.length_key(index, "width", containing_width, font_size).filter(|value| value.is_finite()) {
                let padding = self.padding_edges(index, &style_value, containing_width, font_size);
                let border = self.border_edges(index, &style_value, containing_width, font_size);
                let chrome = padding.horizontal() + border.horizontal();
                let box_sizing = self.keyword(index, "boxSizing", "content-box");
                return if box_sizing == "border-box" { (value - chrome).max(0.0) } else { value.max(0.0) };
            }
        }
        self.intrinsic_width(index, containing_width, font)
    }

    /// 固有宽（min/max-content）里首行 text-indent 对行内格式化上下文整行的外宽贡献。
    /// 以 basis=0 解析：百分比 text-indent 在固有尺寸中按 0 计（Chrome 实测 min/max-content 均不加 % 缩进），
    /// px/em/rem 正常折算；`hanging` 关键字在 Chrome 固有宽中也贡献 0；`each-line` 剥掉关键字后按长度解析。
    pub(super) fn intrinsic_text_indent(&self, index: usize, font_size: f32) -> f32 {
        let style_value = self.style_of(index);
        let raw = if crate::layout::WASM_BODY6_FAST { style_value.raw("textIndent") } else { self.raw(index, "textIndent") };
        let trimmed = style::trim_ws(raw);
        if trimmed.is_empty() || trimmed == "none" || trimmed == "0" || trimmed == "0px" || style::contains_sub(trimmed, "hanging") {
            return 0.0;
        }
        if style::contains_sub(trimmed, "each-line") {
            let cleaned = trimmed.split_whitespace().filter(|part| *part != "each-line").collect::<Vec<_>>().join(" ");
            return match style::resolved(cleaned.as_str(), 0.0, font_size, 0.0) {
                Some(value) if value.is_finite() => value,
                _ => 0.0,
            };
        }
        if let Some(value) = style_value.text_indent_len(0.0, font_size) {
            return if value.is_finite() { value } else { 0.0 };
        }
        match style::resolved(trimmed, 0.0, font_size, 0.0) {
            Some(value) if value.is_finite() => value,
            _ => 0.0,
        }
    }

    pub(super) fn intrinsic_chrome(&self, index: usize, cw: f32, font: f32) -> f32 {
        let style_value = self.style_of(index);
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        let padding = self.padding_edges(index, &style_value, cw, font_size);
        let border = self.border_edges(index, &style_value, cw, font_size);
        padding.horizontal() + border.horizontal()
    }


    /// 匿名网格项的最大内容宽：容器自己的文本段（裁掉首尾空白）之和。
    pub(super) fn anonymous_text_width(&self, index: usize) -> f32 {
        match self.nodes.inline(index) {
            Some(entries) => {
                let total: f32 = entries
                    .iter()
                    .map(|entry| match entry {
                        InlineEntry::Text { width, trim_width, .. } => trim_width.unwrap_or(*width),
                        InlineEntry::Element { .. } => 0.0,
                    })
                    .sum();
                if total.is_finite() { total.max(0.0) } else { 0.0 }
            }
            None => match self.nodes.text_metrics(index).map(|metrics| metrics.width) {
                Some(width) if width.is_finite() && width > 0.0 => width,
                _ => 0.0,
            },
        }
    }
}

#[cfg(test)]
mod m1229_tests {
    use super::*;

    // INV-1229-1: pure_percentage must reject non-finite literals. `inf%`
    // parses through numparse's std fallback, but treating it as a pure
    // percentage skips the width resolver entirely (indefinite/auto) while
    // the value is not a definite percentage either. Non-finite must fall
    // through to the resolver path, which filters it to auto.
    #[test]
    fn pure_percentage_rejects_non_finite_literals() {
        assert!(pure_percentage("100%"));
        assert!(pure_percentage("50.5%"));
        assert!(pure_percentage(" -12.5% "));
        assert!(pure_percentage("1e2%"));
        assert!(!pure_percentage("inf%"), "inf% is not a definite percentage");
        assert!(!pure_percentage("-inf%"));
        assert!(!pure_percentage("NaN%"));
        assert!(!pure_percentage("1e999%"), "overflow to inf is not definite");
        assert!(!pure_percentage("10px"));
        assert!(!pure_percentage("min(620px, 100%)"));
        assert!(!pure_percentage("%"));
        assert!(!pure_percentage("%x"));
    }

    // INV-1229-2: nowrap/preserve fallback width. NaN width or trim width
    // must collapse to 0, never propagate; plain negative clamps to 0.
    #[test]
    fn text_min_content_fallback_sanitizes_widths() {
        assert_eq!(text_min_content_width(f32::NAN, None, None, None, true, false), 0.0);
        assert_eq!(text_min_content_width(f32::INFINITY, None, None, None, true, false), 0.0);
        assert_eq!(text_min_content_width(10.0, Some(f32::NAN), None, None, true, false), 0.0);
        assert_eq!(text_min_content_width(10.0, Some(f32::INFINITY), None, None, true, false), 0.0);
        assert_eq!(text_min_content_width(-5.0, None, None, None, true, false), 0.0);
        assert_eq!(text_min_content_width(10.0, Some(4.0), None, None, true, false), 4.0);
        // Short/missing advances fall back to the width (existing behavior).
        assert_eq!(text_min_content_width(7.5, None, Some(""), Some(&[]), false, false), 7.5);
    }

    // INV-1229-3: per-glyph advances. Negative clamps to 0 per glyph;
    // NaN/Infinity poison a run under `.max(0.0)` (NaN propagates through
    // max, Infinity is the widest). Both char and ASCII fast loops.
    // MUTATION NOTE: reverting the `is_finite` advance guards in either
    // loop, or the widest/result finiteness checks, makes this fail.
    #[test]
    fn text_min_content_sanitizes_advances() {
        // "ab cdef" → runs "ab" (3+2=5) and "cdef" (4 + NaN + Inf + 1).
        let text = "ab cdef";
        let list = [3.0f32, 2.0, 99.0, 4.0, f32::NAN, f32::INFINITY, 1.0];
        let got = text_min_content_width(0.0, None, Some(text), Some(&list), false, false);
        assert!(got.is_finite() && got >= 0.0, "min-content must stay finite, got {got}");
        assert_eq!(got, 5.0, "widest unbreakable run is 'ab' (3+2); later runs sanitize to 5");

        // Every advance non-finite: widest run is 0, result finite.
        let bad = [f32::NAN, f32::INFINITY];
        let got = text_min_content_width(0.0, None, Some("ab"), Some(&bad), false, false);
        assert_eq!(got, 0.0, "non-finite advances contribute 0");

        // Negative advances clamp per glyph (existing contract).
        let neg = [-3.0f32, 2.0];
        let got = text_min_content_width(0.0, None, Some("ab"), Some(&neg), false, false);
        assert_eq!(got, 2.0, "negative glyph advance contributes 0");
    }

    // INV-1229-4: a short advances list pads with 0 (existing `.get`
    // behavior); guards the index arithmetic against panic on mismatch.
    #[test]
    fn text_min_content_short_advances_pad_zero() {
        let list = [5.0f32];
        let got = text_min_content_width(0.0, None, Some("abcd"), Some(&list), false, false);
        assert_eq!(got, 5.0);
        let got = text_min_content_width(0.0, None, Some("ab cd"), Some(&list), false, false);
        assert_eq!(got, 5.0, "first run keeps its single advance; missing advances are 0");
    }
}

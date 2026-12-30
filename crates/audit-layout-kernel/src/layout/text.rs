// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;
use super::inline::InlineItem;


/// CJK 与全角标点：这些字符之间可以逐字断行。
pub(super) fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x2E80..=0x9FFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x3000..=0x303F)
}

/// 不能出现在行首的字符（避头点）+ 日文行首禁则小假名（UAX #14 NS/CJ 非起头字符：
/// 长音符 ー、重复符 々ゝゞヽヾ、小假名与促音、片假名中点 ・）。
/// 与 JS text-layout.mjs 的 LINE_BREAK_PROHIBIT_START 单一事实源对齐（M1430），
/// 另保留 Rust 既有 ‥‰℃． 四项（JS 表外，属刻意保留的禁则）。
pub(super) const NO_BREAK_BEFORE: &str = "。、，．：；！？）］｝〉》」』】〕〗〙〛｝｡｣…‥％‰℃’”,.:;!?)]}%ー々ゝゞヽヾぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ・";
/// 不能出现在行尾的字符（避尾点）：开括号与开引号。
/// 与 JS text-layout.mjs 的 LINE_BREAK_PROHIBIT_END 单一事实源对齐（M1430）。
pub(super) const NO_BREAK_AFTER: &str = "（［｛〈《「『【〔〖〘〚｢‘“([{<";

/// 两个字符之间能不能断开。拉丁整词不断、CJK 逐字可断、标点遵守避头尾。
pub(super) fn can_break_between(prev: char, cur: char) -> bool {
    if prev.is_whitespace() || cur.is_whitespace() { return true; }
    if NO_BREAK_BEFORE.contains(cur) || NO_BREAK_AFTER.contains(prev) { return false; }
    // UAX #14 BA：软连字符 U+00AD 之后可断（行内保持隐藏零宽，软折行行尾替换为
    // 可见连字符 U+002D）。之前断行只在 CJK 前一并放开（与 JS canBreakAtBoundary
    // 的 isCjkBreakCodePoint(left) 一致）。
    if prev == '\u{ad}' { return true; }
    if prev == '-' || prev == '/' { return true; }
    is_cjk(prev) || is_cjk(cur)
}
/// M271: 单元附加语义（justify 展开点 / 软连字符行尾替换）。
#[derive(Clone, Copy, Default)]
pub(super) struct UnitTail {
    pub(super) justify_space: bool,
    pub(super) soft_hyphen: bool,
    pub(super) soft_hyphen_advance: Option<f32>,
}

/// 把一段字符区间做成一个行内单元。
#[allow(clippy::too_many_arguments)]
pub(super) fn push_unit(
    items: &mut Vec<InlineItem>,
    template: &InlineItem,
    run: usize,
    offset: usize,
    start: usize,
    end: usize,
    width: f32,
    first_width: f32,
    space: bool,
    strut: f32,
    tail: UnitTail,
) {
    let mut unit = template.clone();
    unit.run = Some(run);
    unit.start = offset + start;
    unit.end = offset + end;
    unit.width = width;
    if let Some(first) = unit.first.as_mut() {
        first.width = first_width;
    }
    unit.space = space;
    unit.is_space = space;
    unit.justify_space = tail.justify_space;
    unit.soft_hyphen = tail.soft_hyphen;
    unit.soft_hyphen_advance = tail.soft_hyphen_advance;
    // 纯空白段没有墨迹，但它的行内盒照样参与行盒增长：按 line-height（strut）算。
    // 按字身 content area 算的话，font-size:96px / line-height:.84 的标题行盒会从
    // 80.64 涨到 108.3——真实页面里 h1 与 span 之间的换行缩进就是一个纯空白段。
    if space {
        // A space inside a text run is still part of that run's inline box. Using
        // the container strut here made whitespace carry the parent's half-leading
        // instead of the run's (normal line-height mixed-size rows grew 3px).
        mark_space_unit(&mut unit);
    }
    items.push(unit);
}

/// M408：空白单元的 line_metrics 回填冷路径助手（241-node 场景文本无空白）。
#[inline(never)]
fn mark_space_unit(unit: &mut InlineItem) {
    unit.line_metrics = Some((unit.ascent, unit.descent));
    if let Some(first) = unit.first.as_mut() {
        first.line_metrics = Some((first.ascent, first.descent));
    }
}

/// M1505 (CSS 2.1 §10.8.1) fallback strut split without platform font metrics:
/// ascent = (lineHeight - fontSize)/2 + 0.8em, descent = lineHeight - ascent.
/// Keeps strutAscent + strutDescent === lineHeight even under negative half-leading.
#[inline]
pub(super) fn strut_fallback(line_height: f32, font_size: f32) -> (f32, f32) {
    let line_height = if line_height.is_finite() { line_height } else { 0.0 };
    let font_size = if font_size.is_finite() && font_size > 0.0 { font_size } else { 0.0 };
    if line_height <= 0.0 {
        return (0.0, 0.0);
    }
    let ascent = (line_height - font_size) / 2.0 + font_size * 0.8;
    (ascent, line_height - ascent)
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    /// strut 行盒：优先用平台给的字体度量（ascent/descent 或 normal 行高），
    /// 没有再退回 font*1.2 的估计。
    pub(super) fn strut_of(&self, index: usize, font: f32) -> (f32, f32) {
        if crate::layout::WASM_BODY5_FAST {
            let style = self.style_of(index);
            let font_size = self.font_size_for(style, font);
            let line_height = self.line_height_with_style(index, style, font_size);
            return self.strut_of_for_style(index, style, font_size, line_height, style.line_height_kind());
        }
        let font_size = self.font_size_of(index, font);
        let line_height = self.line_height_of(index, font_size);
        let raw = self.field(index, Field::LineHeight);
        // CSS line-height:normal resolves its strut from the element's primary
        // font. Content fallback metrics (CJK on a Latin stack) must grow only
        // the lines that use them, not every line of the block.
        if matches!(self.style_of(index).line_height_kind(), LineHeightKind::Normal) {
            if let Some(metrics) = self.nodes.font_metrics(index) {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    let ascent = metrics.primary_line_ascent.unwrap_or(metrics.ascent);
                    if ascent > 0.0 {
                        return (ascent, natural - ascent);
                    }
                }
            }
        }
        let (ascent, descent) = match self.nodes.font_metrics(index) {
            // 平台量过基线偏移：上沿用实测值，盒高仍是容器的 line-height。
            // 试过改回半行距公式：行盒判定 55 → 50、盒 61 → 59，所以实测整体更准。
            // 它在少数样本上偏低（transform-units 96px 字号差 6.8px、13px 差 1px），另记。
            Some(metrics) if metrics.line_ascent > 0.0 => {
                (metrics.line_ascent, line_height - metrics.line_ascent)
            }
            Some(metrics) if metrics.strut_ascent > 0.0 || metrics.ascent > 0.0 || metrics.descent > 0.0 => {
                // 上沿优先用 DOM 探针量的（CJK 回退字体只有探针量得对）。
                let base_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                let natural = metrics.normal_line_height.unwrap_or(base_ascent + metrics.descent);
                // line-height: normal 就是自然行盒，没有半行距；显式行高才算半行距。
                let line_box = if raw == "normal" || raw.is_empty() { natural } else { line_height };
                let half = (line_box - natural) / 2.0;
                (half + base_ascent, half + (natural - base_ascent).max(0.0))
            }
            _ => strut_fallback(line_height, font_size),
        };
        // 下沿不夹到 0：line-height 小于字身时它是负的，夹了行盒就会高出来。
        (ascent.max(0.0), descent)
    }

    fn line_height_with_style(&self, index: usize, style_value: &CompiledStyle, font_size: f32) -> f32 {
        match style_value.line_height_kind() {
            LineHeightKind::Normal => {
                if let Some(metrics) = self.nodes.font_metrics(index) {
                    if let Some(natural) = metrics.normal_line_height {
                        if natural > 0.0 { return natural; }
                    }
                }
                font_size * 1.2
            }
            LineHeightKind::Factor(factor) => factor * font_size,
            LineHeightKind::Absolute(value) => value,
            LineHeightKind::Dynamic => {
                let value = style_value.resolved_px(Field::LineHeight, font_size * 1.2, font_size);
                if value > 0.0 { value } else { font_size * 1.2 }
            }
        }
    }

    pub(super) fn line_height_of_for_style(&self, index: usize, style_value: &CompiledStyle, font_size: f32) -> f32 {
        if crate::layout::WASM_BODY5_FAST {
            self.line_height_with_style(index, style_value, font_size)
        } else {
            self.line_height_of(index, font_size)
        }
    }

    /// M408：line-height:normal 的 primary font strut（绝对 lineHeight 冷路径）。
    #[inline(never)]
    fn strut_of_normal(&self, index: usize) -> Option<(f32, f32)> {
        let metrics = self.nodes.font_metrics(index)?;
        let natural = metrics.primary_normal_line_height.filter(|value| *value > 0.0)?;
        let ascent = metrics.primary_line_ascent.unwrap_or(metrics.ascent);
        if ascent > 0.0 { Some((ascent, natural - ascent)) } else { None }
    }

    pub(super) fn strut_of_for_style(&self, index: usize, style_value: &CompiledStyle, font_size: f32, line_height: f32, kind: LineHeightKind) -> (f32, f32) {
        let raw = if crate::layout::WASM_BODY6_FAST { "" } else { style_value.get(Field::LineHeight) };
        if matches!(kind, LineHeightKind::Normal) {
            if let Some(pair) = self.strut_of_normal(index) {
                return pair;
            }
        }
        let (ascent, descent) = match self.nodes.font_metrics(index) {
            Some(metrics) if metrics.line_ascent > 0.0 => {
                (metrics.line_ascent, line_height - metrics.line_ascent)
            }
            Some(metrics) if metrics.strut_ascent > 0.0 || metrics.ascent > 0.0 || metrics.descent > 0.0 => {
                let base_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                let natural = metrics.normal_line_height.unwrap_or(base_ascent + metrics.descent);
                let line_box = if crate::layout::WASM_BODY6_FAST {
                    let raw = style_value.get(Field::LineHeight);
                    if raw == "normal" || raw.is_empty() { natural } else { line_height }
                } else if raw == "normal" || raw.is_empty() { natural } else { line_height };
                let half = (line_box - natural) / 2.0;
                (half + base_ascent, half + (natural - base_ascent).max(0.0))
            }
            _ => strut_fallback(line_height, font_size),
        };
        (ascent.max(0.0), descent)
    }


    /// 首行行盒：按节点的 ::first-line 样式与字体度量算 (line-height, 上沿, 下沿)。
    /// 无首行样式时返回 None，首行沿用基础 strut。
    pub(super) fn first_line_strut(&self, index: usize, fallback_font: f32) -> Option<(f32, f32, f32)> {
        let first_style_index = self.nodes.first_line_style_index(index)?;
        Some(self.first_line_strut_slow(first_style_index, index, fallback_font))
    }

    #[inline(never)]
    fn first_line_strut_slow(&self, first_style_index: usize, index: usize, fallback_font: f32) -> (f32, f32, f32) {
        let first_style = &self.styles[first_style_index];
        let font_size = first_style.resolved_px(Field::FontSize, 16.0, fallback_font);
        let raw = first_style.get(Field::LineHeight);
        let kind = line_height_kind(raw, cached_length(raw));
        let normal = matches!(kind, LineHeightKind::Normal);
        let metrics = self.nodes.first_line_font_metrics(index);
        let mut line_height = match kind {
            LineHeightKind::Normal => metrics
                .and_then(|m| m.normal_line_height)
                .filter(|value| *value > 0.0)
                .unwrap_or(font_size * 1.2),
            LineHeightKind::Factor(factor) => factor * font_size,
            LineHeightKind::Absolute(value) => value,
            LineHeightKind::Dynamic => {
                let value = first_style.resolved_px(Field::LineHeight, font_size * 1.2, font_size);
                if value > 0.0 { value } else { font_size * 1.2 }
            }
        };
        let mut measured_ascent: Option<f32> = None;
        if normal {
            if let Some(metrics) = metrics {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0) {
                    line_height = natural;
                    let ascent = metrics.primary_line_ascent.unwrap_or(metrics.ascent);
                    if ascent > 0.0 { measured_ascent = Some(ascent); }
                }
            }
        }
        let ascent = if let Some(ascent) = measured_ascent {
            ascent
        } else if let Some(metrics) = metrics {
            if metrics.line_ascent > 0.0 {
                metrics.line_ascent
            } else if metrics.strut_ascent > 0.0 || metrics.ascent > 0.0 || metrics.descent > 0.0 {
                let base_ascent = if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent };
                let natural = metrics.normal_line_height.unwrap_or(base_ascent + metrics.descent);
                let line_box = if raw == "normal" || raw.is_empty() { natural } else { line_height };
                let half = (line_box - natural) / 2.0;
                half + base_ascent
            } else {
                strut_fallback(line_height, font_size).0
            }
        } else {
            strut_fallback(line_height, font_size).0
        };
        let ascent = ascent.max(0.0);
        (line_height, ascent, line_height - ascent)
    }


    pub(super) fn line_height_of(&self, index: usize, font: f32) -> f32 {
        if crate::layout::WASM_BODY5_FAST {
            let style = self.style_of(index);
            let font_size = self.font_size_for(style, font);
            return self.line_height_with_style(index, style, font_size);
        }
        let font_size = self.font_size_of(index, font);
        // line-height: normal 用平台量到的自然行高（DOM 探针版，CJK 回退字体才对）；
        // 退回 font*1.2 会让行内盒半行距多算 2px（line-height-normal 的 p[5]/span）。
        match self.style_of(index).line_height_kind() {
            LineHeightKind::Normal => {
                if let Some(metrics) = self.nodes.font_metrics(index) {
                    if let Some(natural) = metrics.normal_line_height {
                        if natural > 0.0 { return natural; }
                    }
                }
                font_size * 1.2
            }
            // 无单位 line-height 是**倍数**（`font: 14px/1.5` → 21px）。
            LineHeightKind::Factor(factor) => factor * font_size,
            LineHeightKind::Absolute(value) => value,
            LineHeightKind::Dynamic => {
                let value = self.style_of(index).resolved_px(Field::LineHeight, font_size * 1.2, font_size);
                if value > 0.0 { value } else { font_size * 1.2 }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // M1430：行首禁则日文小假名 / 长音符 / 重复符 / 中点（与 JS LINE_BREAK_PROHIBIT_START 对齐）。
    // 每个代表字前断行禁止，字后（接普通 CJK）允许断行。
    #[test]
    fn nonstarters_cannot_start_line() {
        for ch in ['ー', '々', 'ぁ', 'っ', 'ャ', 'ゝ', 'ゞ', 'ヽ', '・', '。', '，', '」'] {
            assert!(!can_break_between('汉', ch), "break before {:#x}", ch as u32);
            assert!(can_break_between(ch, '汉'), "break after {:#x}", ch as u32);
        }
    }

    #[test]
    fn normal_cjk_can_start_line() {
        for ch in ['中', 'あ', '汉'] {
            assert!(can_break_between('汉', ch), "break before {:#x}", ch as u32);
        }
        assert!(can_break_between('中', '文'));
        assert!(can_break_between('汉', '字'));
    }

    #[test]
    fn no_break_before_table_covers_prohibit_start() {
        // JS LINE_BREAK_PROHIBIT_START（text-layout.mjs）逐字：不得缺项。
        let prohibit_start = [
            '，', '。', '、', '；', '：', '！', '？', '）', '】', '』', '」', '》', '〉',
            '〕', '〗', '〙', '〛', '｝', '］', '｡', '｣', '’', '”', '…', '％',
            ',', '.', ';', ':', '!', '?', ')', ']', '}', '%',
            'ー', '々', 'ゝ', 'ゞ', 'ヽ', 'ヾ', 'ぁ', 'ぃ', 'ぅ', 'ぇ', 'ぉ', 'っ',
            'ゃ', 'ゅ', 'ょ', 'ゎ', 'ゕ', 'ゖ', 'ァ', 'ィ', 'ゥ', 'ェ', 'ォ', 'ッ',
            'ャ', 'ュ', 'ョ', 'ヮ', 'ヵ', 'ヶ', '・',
        ];
        assert_eq!(prohibit_start.len(), 66);
        for ch in prohibit_start {
            assert!(NO_BREAK_BEFORE.contains(ch), "missing {:#x}", ch as u32);
        }
        // Rust 既有四项刻意保留（JS 表外；原表 ｝ 重复一处已去重并入上表）。
        for ch in ['．', '‥', '‰', '℃'] {
            assert!(NO_BREAK_BEFORE.contains(ch), "kept {:#x}", ch as u32);
        }
    }

    #[test]
    fn open_brackets_and_quotes_cannot_end_line() {
        // JS LINE_BREAK_PROHIBIT_END（含 ‘ “ 与 <）逐字 + 既有 Rust 项。
        let prohibit_end = [
            '（', '【', '「', '『', '《', '〈', '〔', '〖', '〘', '〚', '｛', '［', '｢',
            '‘', '“', '(', '[', '{', '<',
        ];
        assert_eq!(prohibit_end.len(), 19);
        for ch in prohibit_end {
            assert!(NO_BREAK_AFTER.contains(ch), "missing {:#x}", ch as u32);
            assert!(!can_break_between(ch, '汉'), "break after {:#x}", ch as u32);
        }
        // ‘“ 在旧表缺项时曾可断行（prev 非 CJK、cur CJK 即放行）；现显式禁止。
        assert!(!can_break_between('‘', '汉'));
        assert!(!can_break_between('“', '汉'));
    }

    #[test]
    fn soft_hyphen_is_a_break_after_opportunity() {
        // UAX #14 BA: break after U+00AD (the hyphen stays hidden unless it ends a soft wrap).
        assert!(can_break_between('\u{ad}', 'b'));
        assert!(can_break_between('\u{ad}', '中'));
        // Never a break before U+00AD after a Latin letter; CJK before it is a normal CJK break.
        assert!(!can_break_between('a', '\u{ad}'));
        assert!(can_break_between('中', '\u{ad}'));
        // Prohibit-line-start still wins over the break-after rule.
        assert!(!can_break_between('\u{ad}', '。'));
    }

    #[test]
    fn latin_word_integrity_preserved() {
        assert!(!can_break_between('a', 'b'));
        assert!(can_break_between('汉', 'a'));
        assert!(can_break_between('a', '汉'));
        assert!(can_break_between('a', ' '));
        assert!(can_break_between(' ', 'b'));
        // ASCII ‘<’ 属行尾禁则：其后断行禁止（can_break_between 不读 ASCII 快表，仍被 NO_BREAK_AFTER 挡）。
        assert!(!can_break_between('<', 'a'));
        assert!(!can_break_between('1', '%'));
    }
}

// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;

use super::block::{float_line_insets, FloatBox};
use super::text::{can_break_between, push_unit, UnitTail};

/// M1223：非有限浮点（NaN/±Inf）归零、有限值不变；字距/advance/度量等未信任输入
/// 经此归一后布局算术只见有限数（与 flex.rs 同口径，本文件私有副本）。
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

/// 显式 line-height 容器里，文本条目自带的 line_ascent/line_box_height 若只是自然行高
/// （盒高 == 自然行高），它不是显式行高的度量，应让 inline_text_item 按容器 strut 的
/// 半行距模型计算行盒；只有真正来自显式行高的条目度量才直用。
#[inline]
fn effective_entry_line_metrics(
    line_ascent: f32,
    line_box_height: f32,
    normal_line_height: Option<f32>,
    natural_line_height: Option<f32>,
    explicit_line_height: bool,
) -> (f32, f32) {
    if !explicit_line_height || !(line_ascent > 0.0 && line_ascent.is_finite()) {
        return (line_ascent, line_box_height);
    }
    let Some(natural) = natural_line_height.or(normal_line_height).filter(|value| value.is_finite() && *value > 0.0) else {
        return (line_ascent, line_box_height);
    };
    let box_height = if line_box_height > 0.0 && line_box_height.is_finite() { line_box_height } else { natural };
    if (box_height - natural).abs() <= 0.01 {
        (0.0, 0.0)
    } else {
        (line_ascent, line_box_height)
    }
}

/// 与 text.rs 同语义的 ASCII 快路径：避免逐字符 Unicode 空白表与跨模块断点查询。
#[inline]
pub(super) fn char_is_whitespace_fast(ch: char) -> bool {
    if ch.is_ascii() {
        matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c')
    } else if (ch as u32) > 0x3000 {
        false
    } else {
        ch.is_whitespace()
    }
}

#[inline]
fn is_cjk_fast(ch: char) -> bool {
    matches!(ch as u32,
        0x2E80..=0x9FFF | 0xAC00..=0xD7AF
        | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF)
}

#[inline]
fn no_break_before_fast(ch: char) -> bool {
    if ch.is_ascii() {
        matches!(ch, ',' | '.' | ':' | ';' | '!' | '?' | ')' | ']' | '}' | '%')
    } else {
        // M1430：与 text.rs NO_BREAK_BEFORE 对齐（含 〗〙〛｡｣’” 及 ー々ゝゞヽヾ小假名促音・）。
        matches!(ch,
            '。' | '、' | '，' | '．' | '：' | '；' | '！' | '？' | '）' | '］' | '｝'
            | '〉' | '》' | '」' | '』' | '】' | '〕' | '〗' | '〙' | '〛' | '｡' | '｣'
            | '…' | '‥' | '％' | '‰' | '℃' | '’' | '”'
            | 'ー' | '々' | 'ゝ' | 'ゞ' | 'ヽ' | 'ヾ'
            | 'ぁ' | 'ぃ' | 'ぅ' | 'ぇ' | 'ぉ' | 'っ' | 'ゃ' | 'ゅ' | 'ょ' | 'ゎ' | 'ゕ' | 'ゖ'
            | 'ァ' | 'ィ' | 'ゥ' | 'ェ' | 'ォ' | 'ッ' | 'ャ' | 'ュ' | 'ョ' | 'ヮ' | 'ヵ' | 'ヶ' | '・')
    }
}

#[inline]
fn no_break_after_fast(ch: char) -> bool {
    if ch.is_ascii() {
        matches!(ch, '(' | '[' | '{' | '<')
    } else {
        // M1430：与 text.rs NO_BREAK_AFTER 对齐（含 〖〘〚｢‘“）。
        matches!(ch, '（' | '［' | '｛' | '〈' | '《' | '「' | '『' | '【' | '〔' | '〖' | '〘' | '〚' | '｢' | '‘' | '“')
    }
}

#[inline]
pub(super) fn ascii_can_break_between_fast(prev: u8, cur: u8) -> bool {
    // M1430：prev=='<' 与 slow 一致（NO_BREAK_AFTER 含 <，慢路 can_break_between 挡 ascii 对）。
    if matches!(prev, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
        || matches!(cur, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
    {
        return true;
    }
    if matches!(cur, b',' | b'.' | b':' | b';' | b'!' | b'?' | b')' | b']' | b'}' | b'%')
        || matches!(prev, b'(' | b'[' | b'{' | b'<')
    {
        return false;
    }
    prev == b'-' || prev == b'/'
}

#[inline]
pub(super) fn can_break_between_fast(prev: char, cur: char) -> bool {
    if prev.is_ascii() && cur.is_ascii() {
        if matches!(prev, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c')
            || matches!(cur, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c')
        {
            return true;
        }
        if matches!(cur, ',' | '.' | ':' | ';' | '!' | '?' | ')' | ']' | '}' | '%')
            || matches!(prev, '(' | '[' | '{' | '<')
        {
            return false;
        }
        return prev == '-' || prev == '/';
    }
    if char_is_whitespace_fast(prev) || char_is_whitespace_fast(cur) { return true; }
    if no_break_before_fast(cur) || no_break_after_fast(prev) { return false; }
    // UAX #14 BA：软连字符 U+00AD 之后可断（与 text.rs can_break_between 同口径）。
    if prev == '\u{ad}' { return true; }
    if prev == '-' || prev == '/' { return true; }
    is_cjk_fast(prev) || is_cjk_fast(cur)
}

#[inline]
fn canonical_valign(raw: &str, fast: bool) -> String {
    if fast && raw == "baseline" { String::new() } else { raw.to_string() }
}

#[inline]
fn valign_text(value: &str, fast: bool) -> &str {
    if fast && value.is_empty() { "baseline" } else { value }
}

const VALIGN_BASELINE: u8 = 0;
const VALIGN_MIDDLE: u8 = 1;
const VALIGN_TOP: u8 = 2;
const VALIGN_BOTTOM: u8 = 3;
const VALIGN_TEXT_TOP: u8 = 4;
const VALIGN_TEXT_BOTTOM: u8 = 5;
const VALIGN_SUB: u8 = 6;
const VALIGN_SUPER: u8 = 7;
const VALIGN_RAISE: u8 = 8;

#[inline]
fn valign_kind_of(raw: &str) -> u8 {
    match raw {
        "middle" => VALIGN_MIDDLE,
        "top" | "text-top" => VALIGN_TOP,
        "bottom" | "text-bottom" => VALIGN_BOTTOM,
        _ => VALIGN_BASELINE,
    }
}

/// M1505: strip `!important` suffix and outer whitespace from a vertical-align token.
fn clean_valign_token(raw: &str) -> &str {
    let trimmed = style::trim_ws(raw);
    if trimmed.ends_with('!') || trimmed.ends_with("important") || trimmed.ends_with("IMPORTANT") || trimmed.ends_with("Important") {
        if let Some(index) = trimmed.rfind('!') {
            let suffix = style::trim_ws(&trimmed[index + 1..]);
            if suffix.eq_ignore_ascii_case("important") {
                return style::trim_ws(&trimmed[..index]);
            }
        }
    }
    trimmed
}

/// Parse one `<length>` / `<percentage>` vertical-align token into (value, unit).
/// Bare zero (including `0.0` / `+0`) is a valid px length; any other bare number
/// or unknown unit is invalid (caller falls back to baseline).
fn parse_valign_length_token(token: &str) -> Option<(f32, &str)> {
    if token.is_empty() { return None; }
    let bytes = token.as_bytes();
    let mut index = 0usize;
    if bytes[0] == b'+' || bytes[0] == b'-' { index = 1; }
    let mut saw_digit = false;
    let mut saw_dot = false;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte.is_ascii_digit() {
            saw_digit = true;
            index += 1;
        } else if byte == b'.' && !saw_dot {
            saw_dot = true;
            index += 1;
        } else {
            break;
        }
    }
    if !saw_digit { return None; }
    let number_text = &token[..index];
    let unit = &token[index..];
    let value = crate::layout::numparse::parse_f32(number_text).ok()?;
    if !value.is_finite() { return None; }
    if unit.is_empty() {
        return if value == 0.0 { Some((0.0, "px")) } else { None };
    }
    const UNITS: [&str; 15] = [
        "px", "em", "rem", "ex", "ch", "vw", "vh", "vmin", "vmax", "cm", "mm", "q", "in", "pt", "pc",
    ];
    if unit == "%" {
        return Some((value, "%"));
    }
    for known in UNITS {
        if unit.eq_ignore_ascii_case(known) {
            return Some((value, known));
        }
    }
    None
}

/// M1505 CSS2.1 §10.8.1 vertical-align classification (declared/undeclared baseline
/// share the baseline path; invalid strings fall back to baseline).
fn classify_valign_value(raw: &str) -> u8 {
    let token = clean_valign_token(raw);
    if token.is_empty() || token.eq_ignore_ascii_case("baseline") { return VALIGN_BASELINE; }
    if token.eq_ignore_ascii_case("middle") { return VALIGN_MIDDLE; }
    if token.eq_ignore_ascii_case("top") { return VALIGN_TOP; }
    if token.eq_ignore_ascii_case("bottom") { return VALIGN_BOTTOM; }
    if token.eq_ignore_ascii_case("text-top") { return VALIGN_TEXT_TOP; }
    if token.eq_ignore_ascii_case("text-bottom") { return VALIGN_TEXT_BOTTOM; }
    if token.eq_ignore_ascii_case("sub") { return VALIGN_SUB; }
    if token.eq_ignore_ascii_case("super") { return VALIGN_SUPER; }
    if parse_valign_length_token(token).is_some() { return VALIGN_RAISE; }
    VALIGN_BASELINE
}

#[inline]
fn item_valign_kind(item: &InlineItem) -> u8 {
    item.valign_kind
}


/// ::first-line 下的同一单元的宽度与垂直度量。
#[derive(Clone)]
pub(super) struct FirstLineMetrics {
    pub(super) width: f32,
    pub(super) ascent: f32,
    pub(super) descent: f32,
    pub(super) line_metrics: Option<(f32, f32)>,
}

/// 行内项：文本单元（index 为 None）或 inline 级子盒。
#[derive(Clone)]
pub(super) struct InlineItem {
    /// ::first-line 样式下的宽度与行盒度量（没有首行样式时为 None）。
    pub(super) first: Option<FirstLineMetrics>,
    pub(super) index: Option<usize>,
    /// 纯空白（折叠空格）：行首行尾要裁掉。
    pub(super) is_space: bool,
    /// M271: 单个 U+0020 空格单元（CSS Text 3 §7.3 justify 展开点；制表符/定宽空格不是）。
    pub(super) justify_space: bool,
    /// M271: 单元以 U+00AD 软连字符结尾（软折行行尾可替换为可见连字符 U+002D）。
    pub(super) soft_hyphen: bool,
    /// M271: provider 实测的连字符 advance（px，U+002D 度量）；`None` 时 fail-safe 不替换。
    pub(super) soft_hyphen_advance: Option<f32>,
    pub(super) width: f32,
    /// 定位用：盒顶到基线的距离（含边框/内边距，行内元素的外溢也算）。
    pub(super) ascent: f32,
    pub(super) descent: f32,
    /// 行盒增长用：非原子行内盒只按 line-height 算，垂直边框/内边距不撑行盒
    /// （CSS 2.1 §10.8；inline-boxes 的 kbd 上下各 1px 内边距 + 2px 底边框，撑出来就多 1px）。
    /// 为 None 时就用 ascent/descent。
    pub(super) line_metrics: Option<(f32, f32)>,
    pub(super) margin_left: f32,
    pub(super) margin_right: f32,
    /// 行内级盒的垂直外边距参与行盒基线对齐（display:inline 的上下外边距不适用，恒 0）。
    pub(super) margin_top: f32,
    pub(super) margin_bottom: f32,
    pub(super) valign: String,
    pub(super) valign_kind: u8,
    /// M1505: positive raises the box above the shared line baseline, negative lowers it
    /// (px; sub/super/&lt;length&gt;/&lt;percentage&gt; values resolved against parent/element metrics).
    pub(super) valign_raise: f32,
    /// M1505: settled border-box top offset from the line top for this line.
    pub(super) valign_offset: f32,
    /// M1505: text-run item (inline Text unit or text-node inline box) used for
    /// the `text-bottom` reference baseline.
    pub(super) is_text: bool,
    /// 文本单元：属于哪一段（inline 序列里的序号）。
    pub(super) run: Option<usize>,
    /// 单元在 node.text 里的字符区间（结束不含）。
    pub(super) start: usize,
    pub(super) end: usize,
    /// 折叠空白：行尾不计宽，行首裁掉。
    pub(super) space: bool,
    /// 强制换行（white-space: pre 里的 \n）。
    pub(super) force_break: bool,
}

/// 行内包装盒的水平 chrome（内边距 + 边框）折叠进首/末真实内容项的左右外边距：
/// 左 chrome 跟随首个内容片段、右 chrome 跟随末个内容片段，换行时不会与内容分离
/// （CSS 2.1 §9.4.2 inline 分片）。
fn fold_wrapper_chrome(items: &mut [InlineItem], chrome_left: f32, chrome_right: f32) {
    if items.is_empty() {
        return;
    }
    let chrome_left = finite_nonneg(chrome_left);
    let chrome_right = finite_nonneg(chrome_right);
    if chrome_left > 0.0 {
        // 折叠空白与强制换行项在行首可能被裁掉/单独置位，优先挂到真实内容项；
        // 纯空白/纯 <br> 内容退回首项保持原有宽度推进。
        if let Some(first) = items.iter_mut().find(|item| !item.space && !item.force_break) {
            first.margin_left = finite_or_zero(first.margin_left) + chrome_left;
        } else {
            items[0].margin_left = finite_or_zero(items[0].margin_left) + chrome_left;
        }
    }
    if chrome_right > 0.0 {
        if let Some(last) = items.iter_mut().rev().find(|item| !item.space && !item.force_break) {
            last.margin_right = finite_or_zero(last.margin_right) + chrome_right;
        } else {
            let last = items.len() - 1;
            items[last].margin_right = finite_or_zero(items[last].margin_right) + chrome_right;
        }
    }
}

#[inline(never)]
fn note_vertical_cold(item: &InlineItem, item_ascent: f32, item_descent: f32, _x_height: f32, ascent: &mut f32, descent: &mut f32) {
    // M1223: sanitize non-finite metrics; M1505: only baseline-aligned items join the
    // shared line ascent/descent during packing (explicit vertical-align values settle
    // against the shared baseline later).
    let item_ascent = finite_or_zero(item_ascent);
    let item_descent = finite_or_zero(item_descent);
    *ascent = finite_or_zero(*ascent);
    *descent = finite_or_zero(*descent);
    if item_valign_kind(item) == VALIGN_BASELINE {
        *ascent = finite_or_zero(ascent.max(item_ascent));
        *descent = finite_or_zero(descent.max(item_descent));
    }
}

/// M271: 行收尾种类（justify 段落末行判定 / 软连字符行尾显形判定）。
/// 0 = 段尾/文本末尾收尾，1 = 软折行（CSS Text 3 §7.3 可拉伸；行尾 U+00AD 显形连字符），
/// 2 = 硬换行（`<br>` / pre 换行符）前收尾（段落末行，不拉伸不显形）。
const LINE_END_PARAGRAPH: u8 = 0;
const LINE_END_SOFT_WRAP: u8 = 1;
const LINE_END_HARD_BREAK: u8 = 2;

/// M271: 软折行候选的软连字符信息 `(hyphen_advance, trailing_space_width)`。
/// 仅当 `current` 的最后一个非空白单元以 U+00AD 结尾且 provider 实测了 U+002D
/// advance（`soft_hyphen_advance`）时返回 Some；`trailing_space_width` 是行尾空白
/// 单元已计入 `used` 的宽度（preserve 模式），wrap 判定要与 JS M748 一样把显形连字符
/// advance 计入折行宽度探针（content + hyphen > limit 时禁用该断点、整段续排）。
#[inline]
fn trailing_soft_hyphen(
    current: &[usize],
    items: &[InlineItem],
    preserve: bool,
    on_first: bool,
) -> Option<(f32, f32)> {
    let mut trailing_used = 0.0f32;
    let mut last_content: Option<&InlineItem> = None;
    for &slot in current.iter().rev() {
        let Some(item) = items.get(slot) else { continue; };
        if item.space {
            if preserve {
                let width = if on_first {
                    item.first.as_ref().map(|first| first.width).unwrap_or(item.width)
                } else {
                    item.width
                };
                trailing_used = finite_or_zero(trailing_used)
                    + finite_or_zero(item.margin_left)
                    + finite_nonneg(width)
                    + finite_or_zero(item.margin_right);
            }
            continue;
        }
        last_content = Some(item);
        break;
    }
    let item = last_content?;
    if !item.soft_hyphen {
        return None;
    }
    let advance = item.soft_hyphen_advance?;
    if !advance.is_finite() || advance < 0.0 {
        return None;
    }
    Some((advance, trailing_used))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn pack_force_break(
    item_has_index: bool,
    slot: usize,
    current: &mut Vec<usize>,
    lines: &mut Vec<Vec<usize>>,
    line_kinds: &mut Vec<u8>,
    group_line_top: &mut f32,
    group_ascent: &mut f32,
    group_descent: &mut f32,
    strut_ascent: f32,
    strut_descent: f32,
    used: &mut f32,
    pending_gap: &mut f32,
    first_line: &mut bool,
) {
    if item_has_index && !current.is_empty() {
        current.push(slot);
    }
    if !current.is_empty() {
        lines.push(std::mem::take(current));
        line_kinds.push(LINE_END_HARD_BREAK);
        *group_line_top = finite_or_zero(*group_line_top) + finite_nonneg(*group_ascent) + finite_nonneg(*group_descent);
    }
    *group_ascent = finite_nonneg(strut_ascent);
    *group_descent = finite_nonneg(strut_descent);
    *used = 0.0;
    *pending_gap = 0.0;
    *first_line = false;
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn pack_space_item(
    item: &InlineItem,
    on_first: bool,
    preserve: bool,
    extra: f32,
    slot: usize,
    x_height: f32,
    current: &mut Vec<usize>,
    used: &mut f32,
    pending_gap: &mut f32,
    group_ascent: &mut f32,
    group_descent: &mut f32,
) {
    let (item_ascent, item_descent) = if on_first {
        match item.first.as_ref() {
            Some(first) => first.line_metrics.unwrap_or((first.ascent, first.descent)),
            None => item.line_metrics.unwrap_or((item.ascent, item.descent)),
        }
    } else {
        item.line_metrics.unwrap_or((item.ascent, item.descent))
    };
    let extra = finite_nonneg(extra);
    if preserve {
        *used = sat_add_nonneg(*used, extra);
    } else {
        *pending_gap = sat_add_nonneg(*pending_gap, extra);
    }
    current.push(slot);
    note_vertical_cold(item, item_ascent, item_descent, x_height, group_ascent, group_descent);
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn pack_wrap_line(
    current: &mut Vec<usize>,
    items: &[InlineItem],
    lines: &mut Vec<Vec<usize>>,
    line_kinds: &mut Vec<u8>,
    group_line_top: &mut f32,
    group_ascent: &mut f32,
    group_descent: &mut f32,
    strut_ascent: f32,
    strut_descent: f32,
    used: &mut f32,
    pending_gap: &mut f32,
    first_line: &mut bool,
    base_extra: f32,
) {
    while let Some(last) = current.last() {
        // M1223：slot 越界时停下（不 panic），正常调用方只传装行阶段生成的合法下标。
        match items.get(*last) {
            Some(item) if item.space => { current.pop(); }
            _ => break,
        }
    }
    if !current.is_empty() {
        lines.push(std::mem::take(current));
        line_kinds.push(LINE_END_SOFT_WRAP);
    }
    *group_line_top = finite_or_zero(*group_line_top) + finite_nonneg(*group_ascent) + finite_nonneg(*group_descent);
    *group_ascent = finite_nonneg(strut_ascent);
    *group_descent = finite_nonneg(strut_descent);
    *used = finite_nonneg(base_extra);
    *pending_gap = 0.0;
    *first_line = false;
}

#[allow(dead_code)]
#[inline(never)]
fn apply_edge_valign(line: &[usize], items: &[InlineItem], on_first: bool, ascent: &mut f32, descent: &mut f32) {
    // M1223：slot 越界跳过（不 panic）；度量非有限归零，避免 NaN 污染行盒上下沿。
    *ascent = finite_or_zero(*ascent);
    *descent = finite_or_zero(*descent);
    for slot in line {
        let Some(item) = items.get(*slot) else { continue; };
        let (item_ascent, item_descent) = if on_first {
            match item.first.as_ref() {
                Some(first) => (first.ascent, first.descent),
                None => (item.ascent, item.descent),
            }
        } else {
            (item.ascent, item.descent)
        };
        let height = finite_or_zero(item_ascent) + finite_or_zero(item_descent);
        let line_height = *ascent + *descent;
        if height <= line_height + 0.01 {
            continue;
        }
        match item_valign_kind(item) {
            VALIGN_TOP => *descent = finite_or_zero(descent.max(height - *ascent)),
            VALIGN_BOTTOM => *ascent = finite_or_zero(ascent.max(height - *descent)),
            _ => {}
        }
    }
}

#[inline(never)]
fn emit_space_item(
    item: &InlineItem,
    run_index: usize,
    selected_width: f32,
    justify_extra: f32,
    open: &Option<(usize, usize, usize, f32, f32, Option<f32>)>,
    spanned: &mut Option<(usize, f32)>,
    cursor: f32,
) -> f32 {
    let justify_extra = finite_nonneg(justify_extra);
    if let Some((run_now, _, end, _, width, _)) = *open {
        if run_now == run_index {
            let (base_end, base_width) = spanned.unwrap_or((end, width));
            // M1223：end<start 的倒序区间按 0 跨度（旧式减法在 debug 下溢 panic）；宽度非有限归零。
            *spanned = Some((base_end.saturating_add(item.end.saturating_sub(item.start)), finite_nonneg(base_width) + finite_nonneg(selected_width) + justify_extra));
        }
    }
    finite_or_zero(cursor) + finite_nonneg(selected_width) + justify_extra + finite_or_zero(item.margin_right)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn push_forced_break_unit(
    items: &mut Vec<InlineItem>,
    template: &InlineItem,
    run: usize,
    offset: usize,
    index: usize,
    open: &mut bool,
    width: &mut f32,
    first_width: &mut f32,
    start_original: &mut usize,
    unit_space: &mut bool,
    prev: &mut Option<u8>,
    strut: f32,
) {
    if *open && index > *start_original {
        push_unit(items, template, run, offset, *start_original, index, finite_nonneg(*width), finite_nonneg(*first_width), *unit_space, strut, UnitTail::default());
    }
    let mut forced = template.clone();
    forced.run = Some(run);
    forced.start = offset.saturating_add(index);
    forced.end = offset.saturating_add(index);
    forced.width = 0.0;
    if let Some(first) = forced.first.as_mut() { first.width = 0.0; }
    forced.force_break = true;
    items.push(forced);
    *open = false;
    *width = 0.0;
    *first_width = 0.0;
    *start_original = index + 1;
    *unit_space = false;
    *prev = None;
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn push_text_units_ascii_first_line(
    items: &mut Vec<InlineItem>,
    template: &InlineItem,
    run: usize,
    text: &str,
    advances: &[f32],
    first_line: Option<&FirstLineText>,
    offset: usize,
    preserve: bool,
    strut: f32,
) {
    let bytes = text.as_bytes();
    let first_advances = first_line.and_then(|first| first.advances.as_deref());
    let mut start_original = 0usize;
    let mut unit_space = false;
    let mut unit_justify_space = false;
    let mut width = 0.0f32;
    let mut first_width = 0.0f32;
    let mut open = false;
    let mut prev: Option<u8> = None;
    let mut total = 0usize;
    let mut prev_emitted_space = false;
    for (index, &byte) in bytes.iter().enumerate() {
        total = index + 1;
        if byte == b'\r' { continue; }
        let raw_space = matches!(byte, b' ' | b'\t' | b'\n' | 0x0b | 0x0c);
        let mut ch = byte;
        if raw_space && !preserve {
            if prev_emitted_space { continue; }
            prev_emitted_space = true;
            ch = b' ';
        } else {
            prev_emitted_space = false;
        }
        let advance = finite_nonneg(advances.get(index).copied().unwrap_or(0.0));
        let first_advance = finite_nonneg(match first_advances {
            Some(list) => list.get(index).copied().unwrap_or(advance),
            None => advance,
        });
        if ch == b'\n' && preserve {
            push_forced_break_unit(items, template, run, offset, index, &mut open, &mut width, &mut first_width, &mut start_original, &mut unit_space, &mut prev, strut);
            unit_justify_space = false;
            continue;
        }
        let space = raw_space;
        let justify_space = ch == b' ';
        let breakable = match prev {
            Some(previous) => ascii_can_break_between_fast(previous, ch),
            None => false,
        };
        if open && breakable {
            push_unit(items, template, run, offset, start_original, index, width, first_width, unit_space, strut, UnitTail { justify_space: unit_justify_space, ..UnitTail::default() });
            start_original = index;
            unit_space = space;
            unit_justify_space = justify_space;
            width = 0.0;
            first_width = 0.0;
        } else if !open {
            start_original = index;
            unit_space = space;
            unit_justify_space = justify_space;
            width = 0.0;
            first_width = 0.0;
        }
        open = true;
        width = sat_add_nonneg(width, advance);
        first_width = sat_add_nonneg(first_width, first_advance);
        prev = Some(ch);
    }
    if open {
        push_unit(items, template, run, offset, start_original, total, finite_nonneg(width), finite_nonneg(first_width), unit_space, strut, UnitTail { justify_space: unit_justify_space, ..UnitTail::default() });
    }
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {
    /// 自己带文本，或**所有**在流子盒都是 inline 级 → 走行内格式化。
    ///
    /// 只看第一个子盒不够：.brand 的首个子盒是 p.eyebrow（inline-flex），整块被降级成
    /// 行内流，后面的块级 h1 / p.lead 被行内流直接跳过——打砖块的标题区整块消失就是这个
    /// 原因（h1 连 layout_box 都没进过）。CSS 的语义是：有块级子盒时容器是块格式化上下文。
    pub(super) fn has_inline_content(&self, index: usize) -> bool {
        if crate::layout::WASM_BODY3_FAST && self.nodes.children(index).is_empty() {
            return !style::trim_ws(self.nodes.text(index)).is_empty();
        }
        let mut saw_inline = false;
        for kid in self.kids_of(index).iter().copied() {
            if crate::layout::WASM_BODY2_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                    continue;
                }
                if !kid_style.is_inline_display() {
                    return false;
                }
            } else {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if !self.is_inline_display(kid) {
                    return false;
                }
            }
            saw_inline = true;
        }
        if saw_inline {
            return true;
        }
        !style::trim_ws(self.nodes.text(index)).is_empty()
    }

    pub(super) fn has_inline_content_with_text(&self, index: usize, self_has_text: bool) -> bool {
        if crate::layout::WASM_BODY6_FAST && self.nodes.children(index).is_empty() {
            return self_has_text;
        }
        let mut saw_inline = false;
        for kid in self.kids_of(index).iter().copied() {
            if crate::layout::WASM_BODY2_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                    continue;
                }
                if !kid_style.is_inline_display() {
                    return false;
                }
            } else {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if !self.is_inline_display(kid) {
                    return false;
                }
            }
            saw_inline = true;
        }
        saw_inline || self_has_text
    }


    /// 行内项：文本段或 inline 级子盒。
    /// 文本项的上下沿：优先用 DOM 探针量到的行盒上沿（CJK 回退字体才对），
    /// 没有就用 canvas 的 fontBoundingBox。
    pub(super) fn inline_text_item(&self, width: f32, ascent: f32, descent: f32, strut: f32, normal: Option<f32>, strut_ascent: f32) -> InlineItem {
        // M1223：width 非有限归零；ascent/descent/strut/normal 非有限归零（半行距与
        // 上下沿保持 Chrome 负半行距口径，不钳下限），避免 NaN 污染行盒。
        let width = finite_nonneg(width);
        let ascent = finite_or_zero(ascent);
        let descent = finite_or_zero(descent);
        let strut = finite_or_zero(strut);
        let strut_ascent = finite_or_zero(strut_ascent);
        let normal = normal.map(finite_or_zero);
        let base_ascent = if strut_ascent > 0.0 { strut_ascent } else { ascent };
        // CSS 的半行距模型：inline box 高 = line-height，上沿 = 半行距 + 字身上沿。
        // line-height 小于字身时半行距是负的，下沿也会是负的（Chrome 同样如此）。
        let natural = normal.unwrap_or(ascent + descent);
        let half = (strut - natural) / 2.0;
        InlineItem {
            first: None,
            index: None,
            is_space: false,
            justify_space: false,
            soft_hyphen: false,
            soft_hyphen_advance: None,
            width,
            ascent: finite_or_zero(half + base_ascent),
            descent: finite_or_zero(half + (natural - base_ascent).max(0.0)),
            margin_left: 0.0,
            margin_right: 0.0,
            margin_top: 0.0,
            margin_bottom: 0.0,
            valign: if crate::layout::INLINE_BOX_FLEX_FAST || crate::layout::LAYOUT_TRIM_FAST { String::new() } else { "baseline".to_string() },
            valign_kind: VALIGN_BASELINE,
            valign_raise: 0.0,
            valign_offset: 0.0,
            is_text: true,
            line_metrics: None,
            run: None,
            start: 0,
            end: 0,
            space: false,
            force_break: false,
        }
    }


    /// M1505: baseline offset (relative to the element's border-box top) taken from the
    /// in-flow text line boxes laid out in this subtree. Atomic inlines use their last
    /// in-flow text line baseline (inline-flex/inline-grid: first in-flow line).
    fn inline_subtree_text_baseline(&self, root: usize, prefer_first: bool, root_top: f32) -> Option<f32> {
        let mut stack: Vec<usize> = vec![root];
        let mut first: Option<f32> = None;
        let mut last: Option<f32> = None;
        while let Some(node) = stack.pop() {
            if node != root {
                let node_style = self.style_of(node);
                if node_style.is_display_none() || node_style.is_out_of_flow() { continue; }
            }
            if let Some(record) = self.out.get(node).and_then(|slot| slot.as_ref()) {
                if !record.lines.is_empty() {
                    if prefer_first {
                        if first.is_none() {
                            if let Some(line) = record.lines.first() {
                                first = Some(finite_or_zero(line.baseline) - finite_or_zero(root_top));
                            }
                        }
                    } else if let Some(line) = record.lines.last() {
                        last = Some(finite_or_zero(line.baseline) - finite_or_zero(root_top));
                    }
                }
            }
            let kids = self.nodes.children(node);
            for kid in kids.iter().rev() { stack.push(*kid); }
        }
        if prefer_first { first } else { last }
    }

    fn resolve_vertical_align_raise(&self, token: &str, index: usize, style_value: &CompiledStyle, font_size: f32) -> Option<f32> {
        let (value, unit) = parse_valign_length_token(token)?;
        let font = finite_nonneg(font_size);
        let line_height = finite_or_zero(self.line_height_of_for_style(index, style_value, font));
        let viewport_w = if self.viewport_w.is_finite() { self.viewport_w.max(0.0) } else { 0.0 };
        let viewport_h = if self.viewport_h.is_finite() { self.viewport_h.max(0.0) } else { 0.0 };
        let rem = if self.root_font_size.is_finite() && self.root_font_size > 0.0 { self.root_font_size } else { 16.0 };
        let out = match unit {
            "px" => value,
            "%" => line_height * value / 100.0,
            "em" => value * font,
            "rem" => value * rem,
            "ex" | "ch" => value * font * 0.5,
            "vw" => viewport_w * value / 100.0,
            "vh" => viewport_h * value / 100.0,
            "vmin" => viewport_w.min(viewport_h) * value / 100.0,
            "vmax" => viewport_w.max(viewport_h) * value / 100.0,
            "cm" => value * (96.0 / 2.54),
            "mm" => value * (96.0 / 25.4),
            "q" => value * (96.0 / 101.6),
            "in" => value * 96.0,
            "pt" => value * (96.0 / 72.0),
            "pc" => value * 16.0,
            _ => return None,
        };
        if out.is_finite() { Some(out) } else { None }
    }

    pub(super) fn inline_element_item(&mut self, kid: usize, cw: f32, ch: f32, font_size: f32, base: Option<[f32; 4]>) -> InlineItem {
        let kid_style = self.style_of(kid);
        let kid_font = if crate::layout::WASM_BODY3_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
        let kid_margin = self.margin_edges(kid, &kid_style, cw, kid_font);
        let kid_padding = self.padding_edges(kid, &kid_style, cw, kid_font);
        let kid_border = self.border_edges(kid, &kid_style, cw, kid_font);
        let content_w = finite_nonneg(self.used_content_width(kid, cw, kid_font));
        let laid = self.layout_box_measure(kid, 0.0, 0.0, cw, ch, kid_font, base, Some((content_w, None)), &[]);
        let border_box_h = finite_nonneg(laid.rect[3]);
        // display:inline 的垂直外边距不适用；inline-block/inline-flex/inline-grid 的上下外边距属于行盒对齐尺寸。
        let is_inline_display = if crate::layout::WASM_BODY2_FAST {
            kid_style.is_display_inline_exact()
        } else {
            self.display_of(kid) == "inline"
        };
        let margin_top = if is_inline_display { 0.0 } else { finite_or_zero(kid_margin.top) };
        let margin_bottom = if is_inline_display { 0.0 } else { finite_or_zero(kid_margin.bottom) };
        // 平台实测的「行盒顶到基线」距离：有它就直用（已含半行距，且用的是这段文本
        // 真正解析到的字体）。它挂在 fontMetrics 上（每个节点都有），textMetrics 只兜底。
        let measured_line_ascent = finite_nonneg(self.nodes.font_metrics(kid)
            .map(|font| font.line_ascent)
            .unwrap_or(0.0)
            .max(self.nodes.text_metrics(kid).map(|metrics| metrics.line_ascent).unwrap_or(0.0)));
        let kid_line_box = finite_nonneg(self.line_height_of(kid, kid_font));
        // 非原子行内盒（display: inline）的垂直内边距与边框只外溢，不撑行盒。
        // M1505: only single-line inner content may use the font line metrics; a
        // multi-line inline box (e.g. a wrapped text run) aligns by its last inner
        // line baseline instead.
        let single_line_inline_box = laid.content[3] <= kid_line_box + 0.01;
        let line_metrics = if is_inline_display && measured_line_ascent > 0.0 && kid_line_box > 0.0 && single_line_inline_box {
            Some((measured_line_ascent, finite_nonneg(kid_line_box - measured_line_ascent)))
        } else {
            None
        };
        // 基线：
        // - inline-flex / inline-grid：取**第一个 item** 的基线（flex 规范如此）；
        // - 有文本的 inline-block：取它第一行的基线（含半行距）；
        // - 都没文本：底外边距边。
        let flex_or_grid = if crate::layout::WASM_BODY3_FAST {
            kid_style.is_flex_container() || kid_style.is_grid_container()
        } else {
            self.is_flex_container(kid) || self.is_grid_container(kid)
        };
        // M1505 (CSS 2.1 §10.8.1): atomic inline baseline = last in-flow text line
        // baseline (inline-flex/inline-grid: first line); overflow != visible or no
        // in-flow line boxes use the bottom margin edge. Non-replaced inline boxes
        // use their inner line baseline (margin-bottom does not apply).
        let clips_self = kid_style.clips_overflow();
        let mut border_ascent = if !is_inline_display && clips_self {
            border_box_h + margin_bottom
        } else {
            match self.inline_subtree_text_baseline(kid, flex_or_grid, finite_or_zero(laid.rect[1])) {
                Some(relative) => relative,
                None => {
                    if is_inline_display {
                        match self.nodes.text_metrics(kid) {
                            Some(metrics) => {
                                let base_ascent = if measured_line_ascent > 0.0 {
                                    measured_line_ascent
                                } else {
                                    let font_ascent = finite_or_zero(if metrics.strut_ascent > 0.0 { metrics.strut_ascent } else { metrics.ascent });
                                    let natural = finite_or_zero(metrics.normal_line_height.unwrap_or(font_ascent + finite_or_zero(metrics.descent)));
                                    let line_box = finite_or_zero(self.line_height_of(kid, kid_font));
                                    finite_or_zero((line_box - natural) / 2.0 + font_ascent)
                                };
                                finite_or_zero(finite_or_zero(kid_border.top) + finite_or_zero(kid_padding.top) + base_ascent)
                            }
                            None => border_box_h,
                        }
                    } else {
                        border_box_h + margin_bottom
                    }
                }
            }
        };
        let mut line_metrics = line_metrics;
        let cleaned_valign = clean_valign_token(kid_style.field_keyword(Field::VerticalAlign, "baseline"));
        let mut valign_kind = classify_valign_value(cleaned_valign);
        let mut valign_raise = match valign_kind {
            VALIGN_SUB => -0.2 * finite_nonneg(font_size),
            VALIGN_SUPER => 0.34 * finite_nonneg(font_size),
            VALIGN_RAISE => match self.resolve_vertical_align_raise(cleaned_valign, kid, kid_style, kid_font) {
                Some(raise) => raise,
                None => { valign_kind = VALIGN_BASELINE; 0.0 }
            },
            _ => 0.0,
        };
        let mut valign = if crate::layout::INLINE_BOX_FLEX_FAST { String::new() } else { cleaned_valign.to_string() };
        // 嵌套行内扁平化（单子情形）：display:inline 包装本身不建行盒（CSS 行内盒扁平化），
        // 它唯一的行内级原子子项的对齐与基线应直接作用于外层行：
        // `<span><svg style="vertical-align:middle">` 里 svg 按外层行盒 middle 对齐，
        // 在这里按 span 自己的小行盒排会整体偏低一截。
        if is_inline_display && style::trim_ws(self.nodes.text(kid)).is_empty() {
            let mut only_kid: Option<usize> = None;
            let mut inline_kid_count = 0usize;
            for candidate in self.kids_of(kid).iter().copied() {
                if crate::layout::WASM_BODY2_FAST {
                    let candidate_style = self.style_of(candidate);
                    if candidate_style.is_display_none() || candidate_style.is_out_of_flow() { continue; }
                } else if self.is_display_none(candidate) || self.is_out_of_flow(candidate) { continue; }
                inline_kid_count += 1;
                if inline_kid_count > 1 { break; }
                only_kid = Some(candidate);
            }
            if inline_kid_count == 1 {
                if let Some(inner_kid) = only_kid {
                    if self.is_inline_display(inner_kid) {
                        let inner = self.inline_element_item(inner_kid, cw, ch, font_size, base);
                        border_ascent = finite_or_zero(finite_or_zero(kid_border.top) + finite_or_zero(kid_padding.top) + finite_or_zero(inner.ascent));
                        valign = inner.valign;
                        valign_kind = inner.valign_kind;
                        valign_raise = inner.valign_raise;
                        line_metrics = None;
                    }
                }
            }
        }
        let is_text = is_inline_display
            && (self.nodes.text_metrics(kid).is_some() || !style::trim_ws(self.nodes.text(kid)).is_empty());
        InlineItem {
            first: None,
            index: Some(kid),
            is_space: false,
            justify_space: false,
            soft_hyphen: false,
            soft_hyphen_advance: None,
            width: finite_nonneg(content_w + finite_nonneg(kid_padding.horizontal()) + finite_nonneg(kid_border.horizontal())),
            ascent: finite_or_zero(finite_or_zero(margin_top) + finite_or_zero(border_ascent)),
            descent: finite_nonneg(finite_nonneg(border_box_h) - finite_or_zero(border_ascent)) + finite_nonneg(margin_bottom),
            margin_left: finite_or_zero(kid_margin.left),
            margin_right: finite_or_zero(kid_margin.right),
            margin_top,
            margin_bottom,
            valign,
            valign_kind,
            valign_raise,
            valign_offset: 0.0,
            is_text,
            line_metrics,
            run: None,
            start: 0,
            end: 0,
            space: false,
            force_break: false,
        }
    }


    /// ::first-line 文本项的模板：按首行样式量出的上沿/下沿与自然行高。
    pub(super) fn first_text_item(&self, first: &FirstLineText, strut: f32) -> InlineItem {
        let natural = first.natural_line_height.or(first.normal_line_height).map(finite_or_zero);
        let mut item = self.inline_text_item(first.width, first.ascent, first.descent, strut, natural, first.strut_ascent);
        if first.line_ascent > 0.0 && first.line_ascent.is_finite() {
            item.ascent = first.line_ascent;
            let box_h = if first.line_box_height > 0.0 && first.line_box_height.is_finite() { first.line_box_height } else if strut.is_finite() { strut } else { 0.0 };
            item.descent = finite_or_zero(box_h - first.line_ascent);
        }
        item
    }


    /// 把一段文本按断行规则切成单元。
    ///
    /// `advances` 是逐字符步进（按字符边界切）：断行只用它，内核不碰字体。
    /// 非 `pre` 模式下连续空白折叠成一个空格；`pre` 模式下 `\n` 是强制换行。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn push_text_units(
        &self,
        items: &mut Vec<InlineItem>,
        run: usize,
        text: &str,
        advances: &[f32],
        first_line: Option<&FirstLineText>,
        first_strut: f32,
        offset: usize,
        ascent: f32,
        descent: f32,
        normal: Option<f32>,
        strut: f32,
        strut_ascent: f32,
        preserve: bool,
        line_ascent: f32,
        line_box_height: f32,
        soft_hyphen_advance: Option<f32>,
    ) {
        let mut template = self.inline_text_item(0.0, ascent, descent, strut, normal, strut_ascent);
        if line_ascent > 0.0 && line_ascent.is_finite() {
            template.ascent = line_ascent;
            // The probe's box height belongs to this text run (normal line-height
            // uses the real font box, not the container's strut). Subtracting the
            // container strut inflated mixed-size lines by the difference.
            template.descent = finite_or_zero((if line_box_height > 0.0 && line_box_height.is_finite() { line_box_height } else if strut.is_finite() { strut } else { 0.0 }) - line_ascent);
        }
        if let Some(first) = first_line {
            self.apply_first_line_to_template(&mut template, first, first_strut);
        }
        if crate::layout::INLINE_BOX_FLEX_FAST {
            if crate::layout::WASM_BODY4_FAST && text.is_ascii() {
                if template.first.is_some() {
                push_text_units_ascii_first_line(items, &template, run, text, advances, first_line, offset, preserve, strut);
                return;
            }
            let bytes = text.as_bytes();
            let mut start_original = 0usize;
            let mut unit_space = false;
            let mut unit_justify_space = false;
            let mut width = 0.0f32;
            let mut first_width = 0.0f32;
            let mut open = false;
            let mut prev: Option<u8> = None;
            let mut total = 0usize;
            let mut prev_emitted_space = false;
            for (index, &byte) in bytes.iter().enumerate() {
                total = index + 1;
                if byte == b'\r' { continue; }
                let raw_space = matches!(byte, b' ' | b'\t' | b'\n' | 0x0b | 0x0c);
                let mut ch = byte;
                if raw_space && !preserve {
                    if prev_emitted_space { continue; }
                    prev_emitted_space = true;
                    ch = b' ';
                } else {
                    prev_emitted_space = false;
                }
                let advance = finite_nonneg(advances.get(index).copied().unwrap_or(0.0));
                if ch == b'\n' && preserve {
                    push_forced_break_unit(items, &template, run, offset, index, &mut open, &mut width, &mut first_width, &mut start_original, &mut unit_space, &mut prev, strut);
                    unit_justify_space = false;
                    continue;
                }
                let space = raw_space;
                let justify_space = ch == b' ';
                let breakable = match prev {
                    Some(previous) => ascii_can_break_between_fast(previous, ch),
                    None => false,
                };
                if open && breakable {
                    push_unit(items, &template, run, offset, start_original, index, finite_nonneg(width), 0.0, unit_space, strut, UnitTail { justify_space: unit_justify_space, ..UnitTail::default() });
                    start_original = index;
                    unit_space = space;
                    unit_justify_space = justify_space;
                    width = 0.0;
                } else if !open {
                    start_original = index;
                    unit_space = space;
                    unit_justify_space = justify_space;
                    width = 0.0;
                }
                open = true;
                width = sat_add_nonneg(width, advance);
                prev = Some(ch);
            }
            if open {
                push_unit(items, &template, run, offset, start_original, total, finite_nonneg(width), 0.0, unit_space, strut, UnitTail { justify_space: unit_justify_space, ..UnitTail::default() });
            }
            return;
        }
            self.push_text_units_non_ascii(items, &template, run, text, advances, first_line, offset, preserve, strut, soft_hyphen_advance);
            return;
        }
        let first_advances = first_line.and_then(|first| first.advances.as_deref());
        let total = text.chars().count();
        // (字符, 步进, 首行步进, 原文本里的字符序号)
        let mut chars: Vec<(char, f32, f32, usize)> = Vec::new();
        for (index, ch) in text.chars().enumerate() {
            if ch == '\r' { continue; }
            let advance = finite_nonneg(*advances.get(index).unwrap_or(&0.0));
            let first_advance = finite_nonneg(first_advances
                .and_then(|list| list.get(index).copied())
                .unwrap_or(advance));
            if ch.is_whitespace() && !preserve {
                if let Some((prev, _, _, _)) = chars.last() {
                    if prev.is_whitespace() { continue; }
                }
                chars.push((' ', advance, first_advance, index));
                continue;
            }
            chars.push((ch, advance, first_advance, index));
        }
        let mut start_original = chars.first().map(|entry| entry.3).unwrap_or(0);
        let mut unit_space = chars.first().map(|entry| entry.0.is_whitespace()).unwrap_or(false);
        let mut unit_justify_space = chars.first().map(|entry| entry.0 == ' ').unwrap_or(false);
        let mut width = 0.0f32;
        let mut first_width = 0.0f32;
        let mut open = false;
        let mut prev: Option<char> = None;
        for (ch, advance, first_advance, original) in &chars {
            if *ch == '\n' && preserve {
                if open && *original > start_original {
                    push_unit(items, &template, run, offset, start_original, *original, finite_nonneg(width), finite_nonneg(first_width), unit_space, strut, UnitTail { justify_space: unit_justify_space, soft_hyphen: prev == Some('\u{ad}'), soft_hyphen_advance });
                }
                let mut forced = template.clone();
                forced.run = Some(run);
                forced.start = offset.saturating_add(*original);
                forced.end = offset.saturating_add(*original);
                forced.width = 0.0;
                if let Some(first) = forced.first.as_mut() { first.width = 0.0; }
                forced.force_break = true;
                items.push(forced);
                open = false;
                width = 0.0;
                first_width = 0.0;
                prev = None;
                start_original = original + 1;
                unit_space = false;
                unit_justify_space = false;
                continue;
            }
            let space = ch.is_whitespace();
            let justify_space = *ch == ' ';
            let breakable = match prev {
                Some(previous) => can_break_between(previous, *ch),
                None => false,
            };
            if open && breakable {
                push_unit(items, &template, run, offset, start_original, *original, finite_nonneg(width), finite_nonneg(first_width), unit_space, strut, UnitTail { justify_space: unit_justify_space, soft_hyphen: prev == Some('\u{ad}'), soft_hyphen_advance });
                start_original = *original;
                unit_space = space;
                unit_justify_space = justify_space;
                width = 0.0;
                first_width = 0.0;
            } else if !open {
                start_original = *original;
                unit_space = space;
                unit_justify_space = justify_space;
                width = 0.0;
                first_width = 0.0;
            }
            open = true;
            width = sat_add_nonneg(width, *advance);
            first_width = sat_add_nonneg(first_width, *first_advance);
            prev = Some(*ch);
        }
        if open {
            push_unit(items, &template, run, offset, start_original, total, finite_nonneg(width), finite_nonneg(first_width), unit_space, strut, UnitTail { justify_space: unit_justify_space, soft_hyphen: prev == Some('\u{ad}'), soft_hyphen_advance });
        }
    }

    /// M351：::first-line 模板冷路径助手（241-node 冷场景无首行样式）。
    #[inline(never)]
    fn apply_first_line_to_template(&self, template: &mut InlineItem, first: &FirstLineText, first_strut: f32) {
        let first_item = self.first_text_item(first, first_strut);
        template.first = Some(FirstLineMetrics {
            width: first_item.width,
            ascent: first_item.ascent,
            descent: first_item.descent,
            line_metrics: first_item.line_metrics,
        });
    }

    /// M351：非 ASCII 文本切单元冷路径助手（241-node 冷场景全为 ASCII）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn push_text_units_non_ascii(
        &self,
        items: &mut Vec<InlineItem>,
        template: &InlineItem,
        run: usize,
        text: &str,
        advances: &[f32],
        first_line: Option<&FirstLineText>,
        offset: usize,
        preserve: bool,
        strut: f32,
        soft_hyphen_advance: Option<f32>,
    ) {
        let has_first = template.first.is_some();
        let first_advances = if has_first { first_line.and_then(|first| first.advances.as_deref()) } else { None };
        let mut start_original = 0usize;
        let mut unit_space = false;
        let mut unit_justify_space = false;
        let mut width = 0.0f32;
        let mut first_width = 0.0f32;
        let mut open = false;
        let mut prev: Option<char> = None;
        let mut total = 0usize;
        let mut prev_emitted_space = false;
        for (index, raw_ch) in text.chars().enumerate() {
            total = index + 1;
            if raw_ch == '\r' { continue; }
            let raw_space = if crate::layout::WASM_BODY3_FAST { char_is_whitespace_fast(raw_ch) } else { raw_ch.is_whitespace() };
            let mut ch = raw_ch;
            if raw_space && !preserve {
                if prev_emitted_space { continue; }
                prev_emitted_space = true;
                ch = ' ';
            } else {
                prev_emitted_space = false;
            }
            let advance = finite_nonneg(advances.get(index).copied().unwrap_or(0.0));
            let first_advance = if has_first {
                finite_nonneg(match first_advances {
                    Some(list) => list.get(index).copied().unwrap_or(advance),
                    None => advance,
                })
            } else {
                0.0
            };
            if ch == '\n' && preserve {
                if open && index > start_original {
                    push_unit(items, template, run, offset, start_original, index, finite_nonneg(width), finite_nonneg(first_width), unit_space, strut, UnitTail { justify_space: unit_justify_space, soft_hyphen: prev == Some('\u{ad}'), soft_hyphen_advance });
                }
                let mut forced = template.clone();
                forced.run = Some(run);
                forced.start = offset.saturating_add(index);
                forced.end = offset.saturating_add(index);
                forced.width = 0.0;
                if let Some(first) = forced.first.as_mut() { first.width = 0.0; }
                forced.force_break = true;
                items.push(forced);
                open = false;
                width = 0.0;
                first_width = 0.0;
                prev = None;
                start_original = index + 1;
                unit_space = false;
                unit_justify_space = false;
                continue;
            }
            let space = raw_space;
            // M271: U+0020（含折叠为 ' ' 的可折叠空白）是 justify 展开点；NBSP/定宽空格/U+3000 不是。
            let justify_space = ch == ' '
                && matches!(raw_ch, ' ' | '\t' | '\n' | '\r' | '\u{b}' | '\u{c}' | '\u{85}');
            let breakable = match prev {
                Some(previous) => if crate::layout::WASM_BODY3_FAST { can_break_between_fast(previous, ch) } else { can_break_between(previous, ch) },
                None => false,
            };
            if open && breakable {
                push_unit(items, template, run, offset, start_original, index, finite_nonneg(width), finite_nonneg(first_width), unit_space, strut, UnitTail { justify_space: unit_justify_space, soft_hyphen: prev == Some('\u{ad}'), soft_hyphen_advance });
                start_original = index;
                unit_space = space;
                unit_justify_space = justify_space;
                width = 0.0;
                first_width = 0.0;
            } else if !open {
                start_original = index;
                unit_space = space;
                unit_justify_space = justify_space;
                width = 0.0;
                first_width = 0.0;
            }
            open = true;
            width = sat_add_nonneg(width, advance);
            if has_first { first_width = sat_add_nonneg(first_width, first_advance); }
            prev = Some(ch);
        }
        if open {
            push_unit(items, template, run, offset, start_original, total, finite_nonneg(width), finite_nonneg(first_width), unit_space, strut, UnitTail { justify_space: unit_justify_space, soft_hyphen: prev == Some('\u{ad}'), soft_hyphen_advance });
        }
    }


    /// 行内格式化上下文（IFC）。
    ///
    /// 文字度量由平台给（`textMetrics` / `inline` 段），这里负责：按逐字符步进切成断行单元
    /// → 按可用宽度装行（CJK 逐字可断、拉丁整词不断、标点不落行首）→ 行盒上下沿取
    /// 「行内各项与容器 strut 的最大值」→ 逐项落位 → 把每段文字的行盒回填给绘制端。
    /// 未做：双向文字、跨元素的行内盒子折断（inline 元素整体不可分）。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn inline_fill(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        // 只排容器自己的文本段：grid 的匿名网格项用（元素子盒另有自己的格子）。
        text_only: bool,
        // 同一 BFC 内当前可能影响本块行盒的浮动排除区。
        floats: &[FloatBox],
    ) -> f32 {
        self.inline_fill_entries(index, cx, cy, cw, ch, font, base, text_only, floats, None, true, false)
    }

    /// 块容器里的匿名行内块：只排 inline 序列 [entry_start, entry_end) 这一段（文本/行内项），
    /// 行盒按需追加到宿主节点（同一块容器的多个匿名块共用该节点的 lines）。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn inline_fill_anon_run(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        floats: &[FloatBox],
        entry_start: usize,
        entry_end: usize,
        append_lines: bool,
    ) -> f32 {
        self.inline_fill_entries(index, cx, cy, cw, ch, font, base, false, floats, Some((entry_start, entry_end)), true, append_lines)
    }

    /// 仅排容器自己的文本（用 textMetrics 退路，不碰 inline 元素子盒）：合成请求缺 inline 文本条目时兜底。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn inline_fill_own_text(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        floats: &[FloatBox],
    ) -> f32 {
        self.inline_fill_entries(index, cx, cy, cw, ch, font, base, true, floats, None, false, false)
    }

    /// M351：前进占位文本段冷路径助手（241-node 冷场景 advance_only 全为 false）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn push_advance_only_text_entry(
        &self,
        items: &mut Vec<InlineItem>,
        width: f32,
        ascent: f32,
        descent: f32,
        strut: f32,
        natural: Option<f32>,
        strut_ascent: f32,
        line_ascent: f32,
        line_box_height: f32,
    ) {
        let mut item = self.inline_text_item(width, ascent, descent, strut, natural, strut_ascent);
        if line_ascent > 0.0 && line_ascent.is_finite() {
            item.ascent = line_ascent;
            item.descent = finite_or_zero((if line_box_height > 0.0 && line_box_height.is_finite() { line_box_height } else if strut.is_finite() { strut } else { 0.0 }) - line_ascent);
        }
        item.run = None;
        items.push(item);
    }

    /// M351：缺逐字符步进的原子文本段冷路径助手（241-node 冷场景文本段都有 advances）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn push_atomic_text_entry(
        &mut self,
        index: usize,
        font_size: f32,
        items: &mut Vec<InlineItem>,
        run: usize,
        width: f32,
        ascent: f32,
        descent: f32,
        trim_width: Option<f32>,
        strut: f32,
        strut_ascent: f32,
        natural: Option<f32>,
        text: Option<&str>,
        line_ascent: f32,
        line_box_height: f32,
        first_line_opt: Option<&FirstLineText>,
        first_strut_line: f32,
        first_ascent: f32,
        first_descent: f32,
        offset: usize,
    ) {
        // 纯空白文本段（span 之间的换行缩进）：它没有墨迹，只推进游标。
        let blank_text = text.map(|value| style::trim_ws(value).is_empty()).unwrap_or(false);
        let mut item = self.inline_text_item(width, ascent, descent, strut, natural, strut_ascent);
        if line_ascent > 0.0 && line_ascent.is_finite() {
            item.ascent = line_ascent;
            item.descent = finite_or_zero((if line_box_height > 0.0 && line_box_height.is_finite() { line_box_height } else if strut.is_finite() { strut } else { 0.0 }) - line_ascent);
        }
        // 纯空白段（span 之间的换行缩进）：平台给的 ascent/descent 是 0/0，
        // 走半行距公式会得到 (strut/2, strut/2)，再和 strut 自身的上沿 68
        // 取 max，行盒就涨成 68+40.32=108.32（该是 80.64）。
        // 空白段对行盒的贡献就是容器 strut 本身。
        // M1223：空白判定的 width 已在 inline_text_item 钳为有限非负；这里用钳后宽判定，
        // 防止 width=NaN/Inf 与 trimWidth=0 组合误判，且 item.width 不被 line_ascent 覆盖回污染。
        item.is_space = (trim_width == Some(0.0) || blank_text) && item.width > 0.0;
        item.space = item.is_space;
        if item.is_space {
            // 用**容器**的 strut 上沿：空白段自己的 strutAscent 常缺（没有墨迹），
            // 拿 0.8*strut 兜底会和容器上沿 68 取 max，行盒仍多出 3.5px。
            let (sa, _) = self.strut_of(index, font_size);
            let sa = if sa > 0.0 && sa.is_finite() { sa } else { finite_or_zero(strut) * 0.8 };
            item.ascent = sa;
            item.descent = finite_or_zero(finite_or_zero(strut) - item.ascent);
            item.line_metrics = Some((item.ascent, item.descent));
        }
        if let Some(first) = first_line_opt {
            let first_item = self.first_text_item(first, first_strut_line);
            let space = item.is_space;
            item.first = Some(FirstLineMetrics {
                width: finite_nonneg(first.width),
                ascent: finite_or_zero(if space { first_ascent } else { first_item.ascent }),
                descent: finite_or_zero(if space { first_descent } else { first_item.descent }),
                line_metrics: if space {
                    Some((finite_or_zero(first_ascent), finite_or_zero(first_descent)))
                } else {
                    first_item.line_metrics
                },
            });
        }
        item.run = Some(run);
        item.start = offset;
        item.end = offset;
        items.push(item);
    }

    /// M351：inline 序列里的元素条目冷路径助手（241-node 冷场景只有文本条目）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn push_inline_element_entry(
        &mut self,
        path: &str,
        text_only: bool,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[f32; 4]>,
        items: &mut Vec<InlineItem>,
    ) {
        if text_only {
            return;
        }
        let Some(kid) = self.nodes.lookup_path(path) else { return; };
        if crate::layout::WASM_BODY6_FAST {
            let kid_style = self.style_of(kid);
            if kid_style.is_display_none() || kid_style.is_out_of_flow() { return; }
            if !kid_style.is_inline_display() { return; }
        } else {
            if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                return;
            }
            if !self.is_inline_display(kid) {
                return;
            }
        }
        // <br> 是**强制换行**：它把当前行封掉，后面的内容另起一行。
        // 不认它时两句话接成一长串（羊了个羊的提示行差 8142px）。
        let mut item = self.inline_element_item(kid, cw, ch, font_size, base);
        if self.nodes.tag_flags(kid) & crate::layout::TAG_BR != 0 {
            item.force_break = true;
        }
        items.push(item);
    }

    /// M351：无 inline 序列时的退路冷路径助手（自身文本 + inline 子盒）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn inline_fill_fallback_items(
        &mut self,
        index: usize,
        text_only: bool,
        strut: f32,
        font_size: f32,
        cw: f32,
        ch: f32,
        base: Option<[f32; 4]>,
        items: &mut Vec<InlineItem>,
    ) {
        if let Some(metrics) = self.nodes.text_metrics(index).cloned() {
            let mut item = self.inline_text_item(metrics.width, metrics.ascent, metrics.descent, strut, metrics.normal_line_height, metrics.strut_ascent);
            item.run = Some(0);
            items.push(item);
        }
        for kid in self.kids_of(index).iter().copied() {
            if text_only {
                break;
            }
            if crate::layout::WASM_BODY2_FAST {
                let kid_style = self.style_of(kid);
                if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                    continue;
                }
                if !kid_style.is_inline_display() {
                    continue;
                }
            } else {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                if !self.is_inline_display(kid) {
                    continue;
                }
            }
            let mut item = self.inline_element_item(kid, cw, ch, font_size, base);
            if self.nodes.tag_flags(kid) & crate::layout::TAG_BR != 0 {
                item.force_break = true;
            }
            items.push(item);
        }
    }

    /// M351：行内元素子盒落位冷路径助手（241-node 冷场景行内项全是文本单元，index=None）。
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    fn place_inline_element(
        &mut self,
        kid: usize,
        item: &InlineItem,
        cursor_in: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[f32; 4]>,
        line_top_in: f32,
        ascent_in: f32,
        line_height_in: f32,
        x_height_in: f32,
    ) {
        // M1223：游标/行盒几何非有限归零，item 度量按有限钳，放置与回写只见有限数。
        let cursor = finite_or_zero(cursor_in);
        let line_top = finite_or_zero(line_top_in);
        let ascent = finite_or_zero(ascent_in);
        let line_height = finite_or_zero(line_height_in);
        let x_height = finite_or_zero(x_height_in);
        let _ = (ascent, line_height, x_height);
        // M1505: valign_offset (settled per line relative to line top) places the
        // border box; layout_box positions at the border-box edge, so margin-top is
        // included in the offset calculation's coordinate pair.
        let y = finite_or_zero(line_top + finite_or_zero(item.valign_offset) + finite_or_zero(item.margin_top));
        let content_w = finite_nonneg(finite_nonneg(item.width) - finite_nonneg(self.intrinsic_chrome(kid, cw, font_size)));
        self.layout_box(kid, cursor, y, cw, ch, font_size, base, Some((content_w, None)), &[]);
        // 行内盒对外报的是**字体盒**（ascent + descent）再套上内边距与边框，不是内容盒：
        // Chrome 的 client rect 对 inline 元素就是各片段字体盒的并集；line-height 只决定
        // 行盒，不决定这个盒自己的高度（gradient-text 的 .tag 因此差 4px）。
        let is_inline_box = if crate::layout::WASM_BODY3_FAST {
            self.style_of(kid).is_display_inline_exact()
        } else {
            self.display_of(kid) == "inline"
        };
        if is_inline_box {
            if let Some(metrics) = self.nodes.text_metrics(kid).cloned() {
                let kid_style = self.style_of(kid);
                let kid_font = if crate::layout::WASM_BODY3_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                let padding = self.padding_edges(kid, &kid_style, cw, kid_font);
                let border = self.border_edges(kid, &kid_style, cw, kid_font);
                let content_top = finite_or_zero(y + finite_or_zero(item.ascent) - finite_or_zero(metrics.ascent));
                let content_h = finite_nonneg(finite_or_zero(metrics.ascent) + finite_or_zero(metrics.descent));
                let content_x = finite_or_zero(cursor + finite_or_zero(border.left) + finite_or_zero(padding.left));
                let rect_w = finite_nonneg(content_w + finite_nonneg(padding.horizontal()) + finite_nonneg(border.horizontal()));
                let rect_h = finite_nonneg(content_h + finite_nonneg(padding.vertical()) + finite_nonneg(border.vertical()));
                // M1223：kid 越界时跳过回写（旧式 self.out[kid] 会 panic）；正常 kid 必在界内。
                if let Some(entry) = self.out.get_mut(kid).and_then(|slot| slot.as_mut()) {
                    entry.rect = [
                        cursor,
                        finite_or_zero(content_top - finite_nonneg(border.top) - finite_nonneg(padding.top)),
                        rect_w,
                        rect_h,
                    ];
                    entry.content = [content_x, content_top, content_w, content_h];
                }
            }
        }
        // <br>：Chrome 报的是行尾处「宽 0、高为字体盒」的盒子，垂直居中在本行的行盒里，
        // 不是它自己排出来的内容盒（12px + line-height 1.6 时是 16 高、下沉 1.575）。
        if self.nodes.tag_flags(kid) & crate::layout::TAG_BR != 0 {
            let kid_font = self.font_size_of(kid, font_size);
            let kid_font = finite_nonneg(kid_font);
            let (font_ascent, font_descent) = match self.nodes.font_metrics(kid) {
                Some(metrics) => (finite_or_zero(metrics.ascent), finite_or_zero(metrics.descent)),
                None => (kid_font * 0.8, kid_font * 0.2),
            };
            let font_box = if font_ascent + font_descent > 0.0 {
                font_ascent + font_descent
            } else {
                kid_font
            };
            // Chrome aligns the zero-width <br> box on the line baseline, not
            // centered in the line box: normal line-height rows offset it by
            // (line ascent - font ascent), while the old centering formula was
            // 1px off when the primary strut differed from fallback metrics.
            let _ = (line_height, font_box);
            let br_y = finite_or_zero(line_top + ascent - font_ascent);
            if let Some(entry) = self.out.get_mut(kid).and_then(|slot| slot.as_mut()) {
                entry.rect = [cursor, br_y, 0.0, finite_nonneg(font_box)];
                entry.content = [cursor, br_y, 0.0, finite_nonneg(font_box)];
            }
        }
    }

    /// 原子行内级盒（inline-block/inline-flex/inline-grid）带显式盒尺寸或非文本内容时
    /// 不能当作文本行扁平化：ABI v2 宿主把匿名文本行也编码成 display:inline-block，
    /// 但它们没有显式 width/height 且只有文本 run，仍须按文本行走。
    fn is_atomic_inline_box(&self, kid: usize, kid_style: &CompiledStyle) -> bool {
        let display = kid_style.display();
        let atomic = crate::style::contains_sub(display, "inline-block")
            || crate::style::contains_sub(display, "inline-flex")
            || crate::style::contains_sub(display, "inline-grid")
            || crate::style::contains_sub(display, "inline-table");
        if !atomic { return false; }
        let font = self.font_size_of(kid, 16.0);
        let explicit_w = kid_style.width_len(0.0, font).map(|v| v > 0.0).unwrap_or(false);
        let explicit_h = kid_style.height_len(0.0, font).map(|v| v > 0.0).unwrap_or(false);
        explicit_w || explicit_h || !self.nodes.children(kid).is_empty()
    }

    /// ABI v2 行内树流：文本节点是独立行，没有挂在父行上的 inline 条目。检查 `parent`
    /// 是否只有行内级子节点（文本行或 inline 子盒），用于决定 inline 包装盒是否可扁平化。
    fn v2_flow_children_all_inline(&self, parent: usize) -> bool {
        let mut any = false;
        for kid in self.nodes.children(parent).iter().copied() {
            let kid_style = self.style_of(kid);
            if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                continue;
            }
            any = true;
            let is_text_row = !self.inline_of(kid).is_empty() && self.nodes.children(kid).is_empty() && !self.is_atomic_inline_box(kid, &kid_style);
            if is_text_row {
                continue;
            }
            if !kid_style.is_inline_display() {
                return false;
            }
        }
        any
    }

    /// ABI v2 行内树流收集：DFS 扁平化 inline 包装盒与文本行，把同一行内流中的
    /// 多个文本 run 依次推入 `items`（各自 `run` 下标记录在 `flow_owners`）。文本行
    /// 的盒子与行盒由外层 `inline_fill_entries` 的发射回路按 run 归属回填。
    #[allow(clippy::too_many_arguments)]
    fn collect_v2_inline_flow(
        &mut self,
        parent: usize,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[f32; 4]>,
        first_strut_line: f32,
        strut: f32,
        explicit_line_height: bool,
        items: &mut Vec<InlineItem>,
        flow_owners: &mut Vec<Option<usize>>,
        wrappers: &mut Vec<usize>,
        depth: usize,
    ) -> bool {
        if depth > 128 {
            return false;
        }
        let kids: Vec<usize> = self.nodes.children(parent).to_vec();
        let mut pushed_any = false;
        for kid in kids {
            let kid_style = self.style_of(kid);
            if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                continue;
            }
            let entries: Vec<InlineEntry> = self.inline_of(kid).to_vec();
            let is_text_row = !entries.is_empty() && self.nodes.children(kid).is_empty() && !self.is_atomic_inline_box(kid, &kid_style);
            if is_text_row {
                let (run_preserve, _) = kid_style.white_space_flags();
                for entry in entries.iter() {
                    let InlineEntry::Text {
                        width,
                        ascent,
                        descent,
                        normal_line_height,
                        trim_width,
                        strut_ascent: entry_strut_ascent,
                        text,
                        text_offset,
                        advances,
                        soft_hyphen_advance,
                        line_ascent,
                        line_box_height,
                        advance_only,
                        natural_line_height,
                        ..
                    } = entry
                    else {
                        continue;
                    };
                    if *advance_only {
                        continue;
                    }
                    let offset = (*text_offset).unwrap_or(0);
                    let natural = natural_line_height.or(*normal_line_height);
                    let (entry_ascent, entry_box_height) = effective_entry_line_metrics(
                        *line_ascent, *line_box_height, *normal_line_height, *natural_line_height, explicit_line_height,
                    );
                    let run_index = flow_owners.len();
                    let units = advances.as_ref().filter(|list| !list.is_empty());
                    match (text.as_deref(), units) {
                        (Some(value), Some(list)) if !value.is_empty() => {
                            flow_owners.push(Some(kid));
                            self.push_text_units(
                                items, run_index, value, list, None, first_strut_line, offset,
                                *ascent, *descent, natural, strut, *entry_strut_ascent,
                                run_preserve, entry_ascent, entry_box_height, *soft_hyphen_advance,
                            );
                        }
                        _ => {
                            flow_owners.push(Some(kid));
                            self.push_atomic_text_entry(
                                kid, font_size, items, run_index, *width, *ascent, *descent,
                                *trim_width, strut, *entry_strut_ascent, natural, text.as_deref(),
                                entry_ascent, entry_box_height, None, first_strut_line,
                                0.0, 0.0, offset,
                            );
                        }
                    }
                    pushed_any = true;
                }
                continue;
            }
            if kid_style.is_display_inline_exact() && self.nodes.intrinsic(kid).is_none() {
                let before_items = items.len();
                let before_runs = flow_owners.len();
                let before_wrappers = wrappers.len();
                if self.v2_flow_children_all_inline(kid) {
                    let kid_font = if crate::layout::WASM_BODY3_FAST {
                        self.font_size_for(kid_style, font_size)
                    } else {
                        self.font_size_of(kid, font_size)
                    };
                    let padding = self.padding_edges(kid, kid_style, cw, kid_font);
                    let border = self.border_edges(kid, kid_style, cw, kid_font);
                    let chrome_left = finite_nonneg(padding.left) + finite_nonneg(border.left);
                    let chrome_right = finite_nonneg(padding.right) + finite_nonneg(border.right);
                    wrappers.push(kid);
                    let content_start = items.len();
                    let got = self.collect_v2_inline_flow(
                        kid, cw, ch, font_size, base, first_strut_line, strut, explicit_line_height,
                        items, flow_owners, wrappers, depth + 1,
                    );
                    if got && items.len() > content_start && items.len() > before_items {
                        // Inline box horizontal chrome stays bound to the first/last real
                        // content item across line breaks (folded into their margins).
                        let content_end = items.len();
                        fold_wrapper_chrome(&mut items[content_start..content_end], chrome_left, chrome_right);
                        pushed_any = true;
                        continue;
                    }
                    wrappers.truncate(before_wrappers);
                    flow_owners.truncate(before_runs);
                    items.truncate(before_items);
                }
            }
            if kid_style.is_inline_display() {
                let mut item = self.inline_element_item(kid, cw, ch, font_size, base);
                if self.nodes.tag_flags(kid) & crate::layout::TAG_BR != 0 {
                    item.force_break = true;
                }
                items.push(item);
                pushed_any = true;
            }
        }
        pushed_any
    }

    #[allow(clippy::too_many_arguments)]
    fn inline_fill_entries(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font: f32,
        base: Option<[f32; 4]>,
        // 只排容器自己的文本段：grid 的匿名网格项用（元素子盒另有自己的格子）。
        text_only: bool,
        // 同一 BFC 内当前可能影响本块行盒的浮动排除区。
        floats: &[FloatBox],
        entry_range: Option<(usize, usize)>,
        use_entries: bool,
        append_lines: bool,
    ) -> f32 {
        // M1223：未信任容器几何/字号非有限归零（负 extent 沿既有 .max(0.0) 路径处理，负 origin 保留）。
        let cx = finite_or_zero(cx);
        let cy = finite_or_zero(cy);
        let cw = if cw.is_finite() { cw } else { 0.0 };
        let ch = if ch.is_finite() { ch } else { 0.0 };
        let font = finite_nonneg(font);
        let container_style = if crate::layout::WASM_BODY3_FAST { Some(self.style_of(index)) } else { None };
        let font_size = match container_style {
            Some(style) => self.font_size_for(style, font),
            None => self.font_size_of(index, font),
        };
        let line_height_value = if crate::layout::WASM_BODY5_FAST {
            match container_style {
                Some(style) => self.line_height_of_for_style(index, style, font_size),
                None => self.line_height_of(index, font_size),
            }
        } else {
            self.line_height_of(index, font_size)
        };
        let mut strut = finite_or_zero(line_height_value);
        let line_height_kind = match container_style {
            Some(style) => style.line_height_kind(),
            None => self.style_of(index).line_height_kind(),
        };
        if matches!(line_height_kind, LineHeightKind::Normal) {
            if let Some(metrics) = self.nodes.font_metrics(index) {
                if let Some(natural) = metrics.primary_normal_line_height.filter(|value| *value > 0.0 && value.is_finite()) {
                    strut = natural;
                }
            }
        }
        // Explicit line-height containers own the line box: text-entry line metrics that
        // merely mirror the natural font box (V2 text rows set line-height = normal line
        // height) must not inflate the line past the container strut's half-leading box.
        let explicit_line_height = !matches!(line_height_kind, LineHeightKind::Normal) && strut > 0.0;
        let (preserve, nowrap) = if crate::layout::WASM_BODY2_FAST {
            match container_style {
                Some(style) => style.white_space_flags(),
                None => self.style_of(index).white_space_flags(),
            }
        } else {
            let white_space = self.field_keyword(index, Field::WhiteSpace, "normal");
            (style::contains_sub(white_space, "pre"), style::contains_sub(white_space, "nowrap") || white_space == "pre")
        };
        // text-align 的 start/end 取决于书写方向：rtl 下 start 就是右对齐。
        let align_kind: u8 = if crate::layout::INLINE_BOX_FLEX_FAST {
            match container_style {
                Some(style) => style.text_align_kind(),
                None => self.style_of(index).text_align_kind(),
            }
        } else {
            let rtl = self.field_keyword(index, Field::Direction, "ltr") == "rtl";
            let align_owned: String;
            let align: &str = if crate::layout::LAYOUT_TRIM_FAST {
                match self.field_keyword(index, Field::TextAlign, "start") {
                    "start" => if rtl { "right" } else { "left" },
                    "end" => if rtl { "left" } else { "right" },
                    // Blink 给 <caption> 的 UA 值是内部关键字 -webkit-center，计算样式原样带出。
                    "-webkit-center" => "center",
                    other => other,
                }
            } else {
                align_owned = match self.field_keyword(index, Field::TextAlign, "start") {
                    "start" => if rtl { "right".to_string() } else { "left".to_string() },
                    "end" => if rtl { "left".to_string() } else { "right".to_string() },
                    "-webkit-center" => "center".to_string(),
                    other => other.to_string(),
                };
                align_owned.as_str()
            };
            match align { "center" => 2, "right" | "end" => 1, _ => 0 }
        };
        let indent = finite_or_zero(match container_style {
            Some(style) => style.text_indent_len(cw, font_size).unwrap_or(0.0),
            None => self.style_of(index).text_indent_len(cw, font_size).unwrap_or(0.0),
        });
        let x_height = finite_nonneg(match self.nodes.text_metrics(index) {
            Some(metrics) if metrics.x_height > 0.0 => metrics.x_height,
            _ => finite_or_zero(font_size) * 0.5,
        });
        let (strut_ascent_raw, strut_descent_raw) = if crate::layout::WASM_BODY5_FAST {
            match container_style {
                Some(style) => self.strut_of_for_style(index, style, font_size, line_height_value, line_height_kind),
                None => self.strut_of(index, font_size),
            }
        } else {
            self.strut_of(index, font_size)
        };
        let strut_ascent = finite_or_zero(strut_ascent_raw);
        let strut_descent = finite_or_zero(strut_descent_raw);
        // ::first-line 的行盒 strut（没有首行样式时为 None，沿用基础 strut）。
        let first_strut = self.first_line_strut(index, font_size);
        let first_strut_line = first_strut.map(|(height, _, _)| finite_or_zero(height)).unwrap_or(strut);
        let (first_ascent, first_descent) = first_strut
            .map(|(_, ascent, descent)| (finite_or_zero(ascent), finite_or_zero(descent)))
            .unwrap_or((strut_ascent, strut_descent));

        let entries = self.inline_of(index);
        let mut items: Vec<InlineItem> = if crate::layout::WASM_BODY2_FAST {
            let capacity = if use_entries { entries.len().max(2) + 2 } else { 4 };
            Vec::with_capacity(capacity)
        } else {
            Vec::new()
        };
        let tree_flow = use_entries && entries.is_empty() && !text_only && self.nodes.inline_tree_flow();
        let mut flow_owners: Vec<Option<usize>> = Vec::new();
        let mut flow_wrappers: Vec<usize> = Vec::new();
        let mut run = 0usize;
        if use_entries && !entries.is_empty() {
            let (range_start, range_end) = entry_range.unwrap_or((0, entries.len()));
            let range_end = range_end.min(entries.len());
            let range_start = range_start.min(range_end);
            for entry in &entries[range_start..range_end] {
                match entry {
                    InlineEntry::Text { width, ascent, descent, normal_line_height, trim_width, strut_ascent, text, text_offset, advances, soft_hyphen_advance, natural_line_height, line_ascent, line_box_height, advance_only, first_line: first_line_opt } => {
                        let offset = (*text_offset).unwrap_or(0);
                        // 字身自然高：按这段真实文本量出来的那个（缺口就退回 normal 行高）。
                        let natural = natural_line_height.or(*normal_line_height);
                        let (entry_ascent, entry_box_height) = effective_entry_line_metrics(
                            *line_ascent, *line_box_height, *normal_line_height, *natural_line_height, explicit_line_height,
                        );
                        if *advance_only {
                            // 生成内容占位：只推进游标，不发行盒（伪元素盒由判定口径侧直接量）。
                            self.push_advance_only_text_entry(
                                &mut items, *width, *ascent, *descent, strut, natural, *strut_ascent,
                                entry_ascent, entry_box_height,
                            );
                            continue;
                        }
                        let units = advances.as_ref().filter(|list| !list.is_empty());
                        match (text.as_deref(), units) {
                            (Some(value), Some(list)) if !value.is_empty() => {
                                self.push_text_units(&mut items, run, value, list, first_line_opt.as_ref(), first_strut_line, offset, *ascent, *descent, natural, strut, *strut_ascent, preserve, entry_ascent, entry_box_height, *soft_hyphen_advance);
                            }
                            _ => {
                                // 没有逐字符步进：整段当原子项（断点由外面保证）。
                                self.push_atomic_text_entry(
                                    index, font_size, &mut items, run, *width, *ascent, *descent,
                                    *trim_width, strut, *strut_ascent, natural, text.as_deref(),
                                    entry_ascent, entry_box_height, first_line_opt.as_ref(), first_strut_line,
                                    first_ascent, first_descent, offset,
                                );
                            }
                        }
                        run += 1;
                    }
                    InlineEntry::Element { path } => {
                        self.push_inline_element_entry(path.as_str(), text_only, cw, ch, font_size, base, &mut items);
                    }
                }
            }
        } else if tree_flow {
            self.collect_v2_inline_flow(
                index, cw, ch, font_size, base, first_strut_line, strut, explicit_line_height,
                &mut items, &mut flow_owners, &mut flow_wrappers, 0,
            );
        } else {
            // 退路：没有 inline 序列时用「自身文本 + inline 子盒」。
            self.inline_fill_fallback_items(index, text_only, strut, font_size, cw, ch, base, &mut items);
        }

        // 装行：单元级贪心。空白单元不参与「这一行是否超宽」，行首行尾的空白要裁掉。
        // group_line_top/group_ascent/group_descent 维护当前行的纵向区间，用来判断当前行
        // 是否与同一 BFC 的 float 外盒相交（float 行盒避让，CSS 2.1 §9.5）。
        let width_for = |item: &InlineItem, on_first: bool| -> f32 {
            if on_first {
                if let Some(first) = &item.first {
                    return finite_nonneg(first.width);
                }
            }
            finite_nonneg(item.width)
        };
        let line_metrics_for = |item: &InlineItem, on_first: bool| -> (f32, f32) {
            if on_first {
                if let Some(first) = &item.first {
                    let (a, d) = first.line_metrics.unwrap_or((first.ascent, first.descent));
                    return (finite_or_zero(a), finite_or_zero(d));
                }
            }
            let (a, d) = item.line_metrics.unwrap_or((item.ascent, item.descent));
            (finite_or_zero(a), finite_or_zero(d))
        };
        let mut lines: Vec<Vec<usize>> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(2) } else { Vec::new() };
        let mut line_kinds: Vec<u8> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(2) } else { Vec::new() };
        let mut current: Vec<usize> = if crate::layout::WASM_BODY2_FAST && !items.is_empty() { Vec::with_capacity(items.len()) } else { Vec::new() };
        let mut used = 0.0f32;
        let mut pending_gap = 0.0f32;
        let mut first_line = true;
        let mut group_line_top = cy;
        let mut group_ascent = first_ascent;
        let mut group_descent = first_descent;
        let note_vertical = |item: &InlineItem, item_ascent: f32, item_descent: f32, ascent: &mut f32, descent: &mut f32| {
            // M1223：与 note_vertical_cold 同口径，非有限归零。
            let item_ascent = finite_or_zero(item_ascent);
            let item_descent = finite_or_zero(item_descent);
            *ascent = finite_or_zero(*ascent);
            *descent = finite_or_zero(*descent);
            let _ = x_height;
            // M1505: only baseline-aligned items join the shared line ascent/descent.
            if item_valign_kind(item) == VALIGN_BASELINE {
                *ascent = finite_or_zero(ascent.max(item_ascent));
                *descent = finite_or_zero(descent.max(item_descent));
            }
        };
        for (slot, item) in items.iter().enumerate() {
            let base_extra = finite_nonneg(finite_or_zero(item.margin_left) + finite_nonneg(item.width) + finite_or_zero(item.margin_right));
            let extra = if first_line {
                if crate::layout::WASM_BODY5_FAST {
                    match item.first.as_ref() {
                        Some(first) => finite_nonneg(finite_or_zero(item.margin_left) + finite_nonneg(first.width) + finite_or_zero(item.margin_right)),
                        None => base_extra,
                    }
                } else {
                    finite_nonneg(finite_or_zero(item.margin_left) + width_for(item, true) + finite_or_zero(item.margin_right))
                }
            } else {
                base_extra
            };
            if item.force_break {
                // <br> 自己的盒子落在**本行行尾**（宽 0、高为字体盒）：先把它挂进本行再封行，
                // 否则它的 rect 停在 (0,0,0,0)，盒对拍恒差一个。
                pack_force_break(
                    item.index.is_some(), slot, &mut current, &mut lines, &mut line_kinds, &mut group_line_top,
                    &mut group_ascent, &mut group_descent, strut_ascent, strut_descent, &mut used,
                    &mut pending_gap, &mut first_line,
                );
                continue;
            }
            if item.space {
                // 行首空白：折叠模式下裁掉；pre 模式下它是真实宽度，要保留（影响 x）。
                if current.is_empty() && !preserve { continue; }
                pack_space_item(
                    item, first_line, preserve, extra, slot, x_height, &mut current, &mut used,
                    &mut pending_gap, &mut group_ascent, &mut group_descent,
                );
                continue;
            }
            let (inset_left, inset_right) = if crate::layout::WASM_BODY5_FAST && floats.is_empty() {
                (0.0, 0.0)
            } else {
                float_line_insets(
                    floats, cx, cw, group_line_top, group_line_top + group_ascent + group_descent,
                )
            };
            let available = finite_nonneg(finite_or_zero(cw) - finite_or_zero(inset_left) - finite_or_zero(inset_right));
            let limit = if nowrap { f32::INFINITY } else if first_line { finite_nonneg(available - indent) } else { available };
            let need = finite_nonneg(used) + finite_nonneg(pending_gap) + finite_nonneg(extra);
            // 容差 0.25px：逐字符步进是 2 位小数的量，累加后会比强制宽度多出零点几像素，
            // 不放这点余量，一个 fit-content 的 inline 元素自己会「多换一行」。
            if !nowrap && !current.is_empty() && need > limit + 0.25 {
                // M271（JS M748 同口径）：本断点若使软连字符在软折行行尾显形，折行宽度探针
                // 必须含连字符 advance；content + hyphen 超限时禁用该断点（不换行，继续排，
                // 由后续断点或整段溢出兜底），绝不让显形连字符行超宽。
                let mut allow_wrap = true;
                if let Some((hyphen, trailing_used)) =
                    trailing_soft_hyphen(&current, &items, preserve, first_line)
                {
                    let content = finite_or_zero(finite_nonneg(used) - finite_nonneg(trailing_used));
                    if content + hyphen > limit + 0.25 {
                        allow_wrap = false;
                    }
                }
                if allow_wrap {
                    // 行尾的空白不带进下一行，也不计入这一行的宽度。
                    pack_wrap_line(
                        &mut current, &items, &mut lines, &mut line_kinds, &mut group_line_top,
                        &mut group_ascent, &mut group_descent, strut_ascent, strut_descent, &mut used,
                        &mut pending_gap, &mut first_line, base_extra,
                    );
                } else {
                    used = finite_nonneg(need);
                    pending_gap = 0.0;
                }
            } else {
                used = finite_nonneg(need);
                pending_gap = 0.0;
            }
            current.push(slot);
            let (item_ascent, item_descent) = line_metrics_for(item, first_line);
            note_vertical(item, item_ascent, item_descent, &mut group_ascent, &mut group_descent);
        }
        if !current.is_empty() {
            lines.push(current);
            line_kinds.push(LINE_END_PARAGRAPH);
        }

        // M1505 (CSS 2.1 §10.8.1): resolve every line from the shared line baseline
        // (parent strut + baseline-aligned items) and settle each vertical-align
        // value against it. Line box spans max ascent above / max descent below
        // the baseline; bottom-aligned items settle in a second pass against the
        // final line bottom so middle/length/sub items can extend the line.
        let mut line_top = cy;
        // 用量高度直接从 0 累加（不经 absolute cursor - origin 相减），使几何尺寸与容器
        // 绝对 y 解耦：缓存相对快照与按新原点 fresh 重排逐 bit 一致。
        let mut used_height = 0.0f32;
        let mut emitted: Vec<LineBox> = if crate::layout::WASM_BODY2_FAST { Vec::with_capacity(4) } else { Vec::new() };
        let mut emitted_meta: Vec<(Option<usize>, f32, f32)> = Vec::new();
        let synthetic_explicit_strut = explicit_line_height && self.nodes.font_metrics(index).is_none();
        let mut is_first_line = true;
        for (line_index, line) in lines.iter().enumerate() {
            let line_kind = line_kinds.get(line_index).copied().unwrap_or(LINE_END_PARAGRAPH);
            let mut line_strut_ascent = if is_first_line { first_ascent } else { strut_ascent };
            let mut line_strut_descent = if is_first_line { first_descent } else { strut_descent };
            // M852: on a container row with explicit line-height and no own font metrics,
            // strut_fallback splits line-height by a synthetic 0.8em/0.2em font box, which
            // then competes with real FontAsset item half-leading in max-ascent/max-descent
            // (11.6 + 4.53125 = 16.13125 at lh 16). When the line carries real baseline-aligned
            // text items, anchor the container strut half-leading to the primary text item's
            // line metrics so strut ascent + descent stays exactly the explicit line-height.
            if synthetic_explicit_strut && (!is_first_line || first_strut.is_none()) {
                let primary_text = line.iter().find_map(|slot| {
                    let item = items.get(*slot)?;
                    if !item.is_text || item.run.is_none() || item.space || item_valign_kind(item) != VALIGN_BASELINE {
                        return None;
                    }
                    let (a, d) = line_metrics_for(item, is_first_line);
                    if a.is_finite() && d.is_finite() && a + d > 0.0 { Some((a, d)) } else { None }
                });
                if let Some((m_ascent, m_descent)) = primary_text {
                    let half = (strut - (m_ascent + m_descent)) / 2.0;
                    line_strut_ascent = half + m_ascent;
                    line_strut_descent = strut - line_strut_ascent;
                }
            }
            let mut shared_ascent = finite_or_zero(line_strut_ascent);
            let mut shared_descent = finite_or_zero(line_strut_descent);
            let mut max_outer = 0.0f32;
            let mut text_bottom_offset = 0.0f32;
            let mut saw_text = false;
            let mut first_item_outer = 0.0f32;
            let mut first_item_set = false;
            for slot in line {
                let Some(item) = items.get(*slot) else { continue; };
                let (item_ascent, item_descent) = line_metrics_for(item, is_first_line);
                let item_ascent = finite_or_zero(item_ascent);
                let item_descent = finite_or_zero(item_descent);
                let outer = item_ascent + item_descent;
                if !first_item_set {
                    first_item_outer = outer;
                    first_item_set = true;
                }
                if outer > max_outer { max_outer = outer; }
                if item_valign_kind(item) == VALIGN_BASELINE {
                    if item_ascent > shared_ascent { shared_ascent = item_ascent; }
                    if item_descent > shared_descent { shared_descent = item_descent; }
                }
                if item.is_text {
                    if !saw_text || outer > text_bottom_offset { text_bottom_offset = outer; }
                    saw_text = true;
                }
            }
            if !saw_text { text_bottom_offset = first_item_outer; }
            let row_bottom = max_outer.max(shared_ascent + shared_descent).max(0.0);
            let mut final_bottom = row_bottom;
            let mut bottom_slots: Vec<usize> = Vec::new();
            let mut offsets: Vec<(usize, f32)> = Vec::with_capacity(line.len());
            for slot in line {
                let Some(item) = items.get(*slot) else { continue; };
                if item.index.is_none() {
                    offsets.push((*slot, finite_or_zero(shared_ascent - finite_or_zero(item.ascent))));
                    continue;
                }
                let kind = item_valign_kind(item);
                if kind == VALIGN_BOTTOM {
                    bottom_slots.push(*slot);
                    continue;
                }
                let (item_ascent, item_descent) = line_metrics_for(item, is_first_line);
                let outer = finite_or_zero(item_ascent) + finite_or_zero(item_descent);
                let margin_top = finite_or_zero(item.margin_top);
                let offset = match kind {
                    VALIGN_TOP => 0.0,
                    VALIGN_TEXT_TOP => -margin_top,
                    VALIGN_MIDDLE => shared_ascent - finite_or_zero(x_height) / 2.0 - outer / 2.0,
                    VALIGN_SUB | VALIGN_SUPER | VALIGN_RAISE => {
                        shared_ascent - finite_or_zero(item.valign_raise) - finite_or_zero(item.ascent)
                    }
                    VALIGN_TEXT_BOTTOM => text_bottom_offset - outer,
                    _ => shared_ascent - finite_or_zero(item.ascent),
                };
                let offset = finite_or_zero(offset);
                offsets.push((*slot, offset));
                let moved_bottom = offset + outer;
                if moved_bottom > final_bottom { final_bottom = moved_bottom; }
            }
            for slot in bottom_slots {
                let Some(item) = items.get(slot) else { continue; };
                let (item_ascent, item_descent) = line_metrics_for(item, is_first_line);
                let outer = finite_or_zero(item_ascent) + finite_or_zero(item_descent);
                offsets.push((slot, finite_or_zero(final_bottom - outer)));
            }
            for (slot, offset) in offsets {
                if let Some(item) = items.get_mut(slot) { item.valign_offset = offset; }
            }
            let ascent = finite_or_zero(shared_ascent);
            let line_height = if final_bottom.is_finite() && final_bottom > 0.0 { final_bottom } else { max_outer.max(0.0) };
            let (inset_left, inset_right) = if crate::layout::WASM_BODY6_FAST && floats.is_empty() {
                (0.0, 0.0)
            } else {
                let (l, r) = float_line_insets(floats, cx, cw, line_top, finite_or_zero(line_top) + line_height);
                (finite_or_zero(l), finite_or_zero(r))
            };
            let line_avail = finite_nonneg(finite_or_zero(cw) - inset_left - inset_right);
            let line_limit = if nowrap { line_avail } else if is_first_line { finite_nonneg(line_avail - indent) } else { line_avail };
            // 可见宽度：首尾空白之后的区间，对齐只用它。
            let mut visible = 0.0f32;
            if !(crate::layout::WASM_BODY6_FAST && align_kind == 0) {
                let first_vis = line.iter().position(|slot| items.get(*slot).map(|it| !it.space).unwrap_or(false)).unwrap_or(line.len());
                let last_vis = line.iter().rposition(|slot| items.get(*slot).map(|it| !it.space).unwrap_or(false)).map(|value| value + 1).unwrap_or(first_vis);
                if first_vis < last_vis {
                    for slot in &line[first_vis..last_vis] {
                        let Some(item) = items.get(*slot) else { continue; };
                        visible = finite_nonneg(visible) + finite_or_zero(item.margin_left) + width_for(item, is_first_line) + finite_or_zero(item.margin_right);
                    }
                }
            }
            // M271: 软连字符行尾显形（软折行行尾且最后非空白单元以 U+00AD 结尾 + provider
            // 实测了 U+002D advance）。行宽/对齐量度与游标均计入该连字符 advance。
            let mut last_content_pos: Option<usize> = None;
            for (pos, slot) in line.iter().enumerate().rev() {
                if items.get(*slot).map(|it| !it.space).unwrap_or(false) {
                    last_content_pos = Some(pos);
                    break;
                }
            }
            let soft_hyphen: Option<(usize, f32)> = match (line_kind, last_content_pos) {
                (LINE_END_SOFT_WRAP, Some(pos)) => {
                    let slot = line[pos];
                    items
                        .get(slot)
                        .filter(|item| item.soft_hyphen)
                        .and_then(|item| item.soft_hyphen_advance)
                        .filter(|advance| advance.is_finite() && *advance >= 0.0)
                        .map(|advance| (slot, advance))
                }
                _ => None,
            };
            if let Some((_, advance)) = soft_hyphen {
                visible = finite_nonneg(visible) + finite_nonneg(advance);
            }
            // M271: CSS Text 3 §7.3 text-align: justify —— 仅软折行收尾的非段落末行参与拉伸；
            // 展开点只有 U+0020 空格单元（item.justify_space），行尾连续空格不作展开点；
            // 每空格等额分摊 (line_limit - visible) / count，字形 advance 不变、分摊量记在
            // justify_extra 上（glyph x / LineBox 宽按 pen + advance + justify_extra 连续）。
            let mut justify_extra = 0.0f32;
            if align_kind == 3 && line_kind == LINE_END_SOFT_WRAP {
                let mut last_eligible: Option<usize> = None;
                for (pos, slot) in line.iter().enumerate() {
                    if let Some(item) = items.get(*slot) {
                        if !item.justify_space {
                            last_eligible = Some(pos);
                        }
                    }
                }
                if let Some(last) = last_eligible {
                    let mut count = 0usize;
                    for pos in 0..=last {
                        if let Some(item) = line.get(pos).and_then(|slot| items.get(*slot)) {
                            if item.justify_space {
                                count += 1;
                            }
                        }
                    }
                    if count > 0 && line_limit > visible {
                        justify_extra = (line_limit - visible) / count as f32;
                        if !justify_extra.is_finite() || justify_extra < 0.0 {
                            justify_extra = 0.0;
                        }
                    }
                }
            }
            let aligned = match align_kind {
                2 => finite_nonneg((finite_nonneg(line_limit) - finite_nonneg(visible)) / 2.0),
                1 => finite_nonneg(finite_nonneg(line_limit) - finite_nonneg(visible)),
                _ => 0.0,
            };
            let mut cursor = finite_or_zero(cx + inset_left + if is_first_line { indent } else { 0.0 } + aligned);
            // 同一文本段在同一行里的连续单元合并成一个行盒（Chrome 也是按文本节点报）。
            // 6 元组末位：本行盒尾部的软连字符显形 advance（None = 无）。
            let mut open: Option<(usize, usize, usize, f32, f32, Option<f32>)> = None;
            let mut spanned: Option<(usize, f32)> = None;
            let flush = |open: &mut Option<(usize, usize, usize, f32, f32, Option<f32>)>,
                         emitted: &mut Vec<LineBox>,
                         emitted_meta: &mut Vec<(Option<usize>, f32, f32)>,
                         owners: &[Option<usize>],
                         baseline: f32,
                         line_top: f32,
                         line_height: f32| {
                if let Some((run_index, start, end, x, width, soft_hyphen_end)) = open.take() {
                    let width = finite_nonneg(width);
                    if end > start && width > 0.0 {
                        let owner = owners.get(run_index).copied().flatten();
                        emitted.push(LineBox {
                            start,
                            end,
                            x: finite_or_zero(x),
                            width,
                            baseline: finite_or_zero(baseline),
                            soft_hyphen: soft_hyphen_end,
                            justify_extra,
                        });
                        emitted_meta.push((owner, finite_or_zero(line_top), finite_nonneg(line_height)));
                    }
                }
            };
            for slot in line {
                let Some(item) = items.get(*slot) else { continue; };
                cursor = finite_or_zero(cursor) + finite_or_zero(item.margin_left);
                if let Some(kid) = item.index {
                    self.place_inline_element(
                        kid, item, cursor, cw, ch, font_size, base, line_top, ascent, line_height, x_height,
                    );
                    cursor = finite_or_zero(cursor) + finite_nonneg(item.width) + finite_or_zero(item.margin_right);
                    continue;
                }
                let selected_width = width_for(item, is_first_line);
                let justify_item = if justify_extra > 0.0 && item.justify_space { justify_extra } else { 0.0 };
                let hyphen_item = match soft_hyphen {
                    Some((hyphen_slot, advance)) if *slot == hyphen_slot => advance,
                    _ => 0.0,
                };
                let item_extra = finite_nonneg(justify_item) + finite_nonneg(hyphen_item);
                let Some(run_index) = item.run else {
                    cursor = finite_or_zero(cursor) + selected_width + item_extra + finite_or_zero(item.margin_right);
                    continue;
                };
                if item.space {
                    // 行内空白：先记成「待提交」，同一段后面还有字才算进这一行。
                    cursor = emit_space_item(item, run_index, selected_width, justify_item, &open, &mut spanned, cursor);
                    continue;
                }
                let span_soft = if hyphen_item > 0.0 { Some(hyphen_item) } else { None };
                match open {
                    Some((run_now, start, end, x, width, soft_end)) if run_now == run_index => {
                        let (end, width) = spanned.take().unwrap_or((end, width));
                        // M1223：倒序区间 (end<start) 按 0 跨度（旧减法 debug 下溢 panic）。
                        open = Some((
                            run_now,
                            start,
                            end.saturating_add(item.end.saturating_sub(item.start)),
                            x,
                            finite_nonneg(width) + selected_width + item_extra,
                            span_soft.or(soft_end),
                        ));
                    }
                    _ => {
                        flush(&mut open, &mut emitted, &mut emitted_meta, &flow_owners, line_top + ascent, line_top, line_height);
                        spanned = None;
                        open = Some((
                            run_index,
                            item.start,
                            item.end.max(item.start),
                            cursor,
                            selected_width + item_extra,
                            span_soft,
                        ));
                    }
                }
                cursor = finite_or_zero(cursor) + selected_width + item_extra + finite_or_zero(item.margin_right);
            }
            flush(&mut open, &mut emitted, &mut emitted_meta, &flow_owners, line_top + ascent, line_top, line_height);
            line_top = finite_or_zero(line_top) + finite_or_zero(line_height);
            used_height = finite_or_zero(used_height) + finite_or_zero(line_height);
            is_first_line = false;
        }
        let mut container_lines: Vec<LineBox> = Vec::with_capacity(emitted.len());
        let mut owner_lines: FxHashMap<usize, Vec<LineBox>> = FxHashMap::default();
        let mut owner_bounds: FxHashMap<usize, [f32; 4]> = FxHashMap::default();
        let mut owner_counts: FxHashMap<usize, usize> = FxHashMap::default();
        let mut owner_single: FxHashMap<usize, (f32, f32, f32, f32)> = FxHashMap::default();
        if !flow_owners.is_empty() {
            for (line, (owner, top, height)) in emitted.into_iter().zip(emitted_meta.into_iter()) {
                match owner {
                    None => container_lines.push(line),
                    Some(owner) => {
                        let right = line.x + line.width;
                        let bottom = top + height;
                        let bounds = owner_bounds.entry(owner).or_insert([line.x, top, right, bottom]);
                        bounds[0] = bounds[0].min(line.x);
                        bounds[1] = bounds[1].min(top);
                        bounds[2] = bounds[2].max(right);
                        bounds[3] = bounds[3].max(bottom);
                        let count = owner_counts.entry(owner).or_insert(0);
                        *count += 1;
                        if *count == 1 {
                            owner_single.insert(owner, (line.x, line.width, top, height));
                        }
                        owner_lines.entry(owner).or_default().push(line);
                    }
                }
            }
        } else {
            container_lines = emitted;
        }
        // 文本行盒与盒几何：按行内流里的 run 归属回填到各自文本节点行。
        // 单行 owner 直接取行盒宽高，避免 (top+height)-top 绝对坐标相减引入 1 ulp 漂移。
        for (owner, lines) in owner_lines {
            let bounds = owner_bounds.get(&owner).copied().unwrap_or([0.0; 4]);
            let rect = if owner_counts.get(&owner).copied() == Some(1) {
                let (x, width, top, height) = owner_single
                    .get(&owner)
                    .copied()
                    .unwrap_or((bounds[0], 0.0, bounds[1], 0.0));
                [x, top, finite_nonneg(width), finite_nonneg(height)]
            } else {
                [
                    bounds[0],
                    bounds[1],
                    finite_nonneg(bounds[2] - bounds[0]),
                    finite_nonneg(bounds[3] - bounds[1]),
                ]
            };
            self.set_out(owner, Some(BoxRecord { rect, content: rect, lines }));
            self.mark_touched(owner);
        }
        // inline 包装盒（<b>/<span> 等扁平化后无独立布局入口）：几何取行内子树并集。
        if !flow_wrappers.is_empty() {
            for &wrapper in flow_wrappers.iter().rev() {
                let kids: Vec<usize> = self.nodes.children(wrapper).to_vec();
                let mut min_x = f32::INFINITY;
                let mut min_y = f32::INFINITY;
                let mut max_x = f32::NEG_INFINITY;
                let mut max_y = f32::NEG_INFINITY;
                let mut any = false;
                if let Some(existing) = self.out.get(wrapper).and_then(|slot| slot.as_ref()) {
                    if existing.rect[2] > 0.0 || existing.rect[3] > 0.0 || !existing.lines.is_empty() {
                        min_x = existing.rect[0];
                        min_y = existing.rect[1];
                        max_x = existing.rect[0] + existing.rect[2];
                        max_y = existing.rect[1] + existing.rect[3];
                        any = true;
                    }
                }
                for kid in kids {
                    let kid_style = self.style_of(kid);
                    if kid_style.is_display_none() || kid_style.is_out_of_flow() {
                        continue;
                    }
                    if let Some(entry) = self.out.get(kid).and_then(|slot| slot.as_ref()) {
                        if entry.rect[2] <= 0.0 && entry.rect[3] <= 0.0 && entry.lines.is_empty() {
                            continue;
                        }
                        let x = entry.rect[0];
                        let y = entry.rect[1];
                        min_x = min_x.min(x);
                        min_y = min_y.min(y);
                        max_x = max_x.max(x + entry.rect[2]);
                        max_y = max_y.max(y + entry.rect[3]);
                        any = true;
                    }
                }
                if any {
                    let lines = self
                        .out
                        .get(wrapper)
                        .and_then(|slot| slot.as_ref())
                        .map(|entry| entry.lines.clone())
                        .unwrap_or_default();
                    // Wrapper horizontal padding/border is folded into the first/last content
                    // item margins during flow collection (it tracks line fragments and
                    // advances the flow); the wrapper border box expands the child union by
                    // its own padding+border once. Vertical padding/border on non-replaced
                    // inlines is visual overflow only (CSS 2.1 §9.4.2 / §10.8.1) and does not
                    // expand the reported box. For multi-line wrappers the box remains a
                    // single union expansion (not per-fragment padding).
                    let wrapper_style = self.style_of(wrapper);
                    let wrapper_font = if crate::layout::WASM_BODY3_FAST {
                        self.font_size_for(wrapper_style, font_size)
                    } else {
                        self.font_size_of(wrapper, font_size)
                    };
                    let padding = self.padding_edges(wrapper, wrapper_style, cw, wrapper_font);
                    let border = self.border_edges(wrapper, wrapper_style, cw, wrapper_font);
                    let pad_l = finite_nonneg(padding.left) + finite_nonneg(border.left);
                    let pad_r = finite_nonneg(padding.right) + finite_nonneg(border.right);
                    let content = [
                        min_x,
                        min_y,
                        finite_nonneg(max_x - min_x),
                        finite_nonneg(max_y - min_y),
                    ];
                    let rect = [
                        finite_or_zero(min_x - pad_l),
                        finite_or_zero(min_y),
                        finite_nonneg(content[2] + pad_l + pad_r),
                        finite_nonneg(content[3]),
                    ];
                    self.set_out(wrapper, Some(BoxRecord { rect, content, lines }));
                    self.mark_touched(wrapper);
                }
            }
        }
        if append_lines {
            self.lines_of.append(index, container_lines);
        } else {
            self.lines_of.insert(index, container_lines);
        }
        finite_nonneg(used_height)
    }

    /// 块容器（自身文本/行内子盒与块级子盒混排）里各匿名行内块的最大内容宽：
    /// 连续的行内级条目（文本段或 inline 级元素）按块级元素切段，逐段求 max-content 宽后取最大。
    /// 没有内联条目（无文本段也无 inline 级元素）时返回 None（调用方退回 textMetrics）。
    pub(super) fn anonymous_inline_max_width(&self, index: usize, containing_width: f32, font_size: f32) -> Option<f32> {
        let entries = self.inline_of(index);
        if entries.is_empty() {
            return None;
        }
        let mut widest = 0.0f32;
        let mut saw_inline_entry = false;
        let mut run_full = 0.0f32;
        let mut run_entries = 0usize;
        let mut run_single_text: Option<f32> = None;
        let containing_width = if containing_width.is_finite() { containing_width } else { 0.0 };
        let font_size = finite_nonneg(font_size);
        let flush_run = |widest: &mut f32, run_full: &mut f32, run_entries: &mut usize, run_single_text: &mut Option<f32>| {
            if *run_entries > 0 {
                let width = run_single_text.take().unwrap_or(*run_full);
                *widest = finite_nonneg(*widest).max(finite_nonneg(width));
            }
            *run_full = 0.0;
            *run_entries = 0;
            *run_single_text = None;
        };
        for entry in entries {
            match entry {
                InlineEntry::Text { width, trim_width, .. } => {
                    saw_inline_entry = true;
                    let trimmed = finite_nonneg(trim_width.unwrap_or(*width));
                    if run_entries == 0 {
                        run_single_text = Some(trimmed);
                    } else {
                        run_single_text = None;
                    }
                    run_full = finite_nonneg(run_full) + finite_nonneg(*width);
                    run_entries += 1;
                }
                InlineEntry::Element { path } => {
                    let Some(kid) = self.nodes.lookup_path(path.as_str()) else { continue; };
                    let kid_style = self.style_of(kid);
                    if if crate::layout::WASM_BODY6_FAST { kid_style.is_display_none() || kid_style.is_out_of_flow() } else { self.is_display_none(kid) || self.is_out_of_flow(kid) } {
                        continue;
                    }
                    if if crate::layout::WASM_BODY6_FAST { !kid_style.is_inline_display() } else { !self.is_inline_display(kid) } {
                        flush_run(&mut widest, &mut run_full, &mut run_entries, &mut run_single_text);
                        continue;
                    }
                    saw_inline_entry = true;
                    let kid_font = if crate::layout::WASM_BODY6_FAST { self.font_size_for(kid_style, font_size) } else { self.font_size_of(kid, font_size) };
                    let kid_margin = self.margin_edges(kid, &kid_style, containing_width, kid_font);
                    let kid_width = finite_nonneg(self.intrinsic_width(kid, containing_width, kid_font))
                        + finite_nonneg(self.intrinsic_chrome(kid, containing_width, kid_font))
                        + finite_or_zero(kid_margin.horizontal());
                    run_full = finite_nonneg(run_full) + finite_nonneg(kid_width);
                    run_entries += 1;
                    run_single_text = None;
                }
            }
        }
        flush_run(&mut widest, &mut run_full, &mut run_entries, &mut run_single_text);
        if saw_inline_entry { Some(finite_nonneg(widest)) } else { None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_valign_fast_matches_slow_semantics() {
        for raw in ["baseline", "middle", "top", "text-top", "bottom", "text-bottom", "sub", "super"] {
            let fast = canonical_valign(raw, true);
            let slow = canonical_valign(raw, false);
            assert_eq!(valign_text(&fast, true), valign_text(&slow, false), "{raw}");
            if raw == "baseline" { assert!(fast.is_empty(), "baseline sentinel must not allocate"); }
            else { assert_eq!(fast, raw); }
        }
    }

    #[test]
    fn valign_kind_dispatch_matches_text_semantics() {
        for raw in ["baseline", "middle", "top", "text-top", "bottom", "text-bottom", "sub", "super"] {
            let slow = valign_kind_of(valign_text(&canonical_valign(raw, false), false));
            let fast = valign_kind_of(raw);
            assert_eq!(fast, slow, "{raw}");
        }
        assert_eq!(valign_kind_of("baseline"), VALIGN_BASELINE);
        assert_eq!(valign_kind_of("middle"), VALIGN_MIDDLE);
        assert_eq!(valign_kind_of("top"), VALIGN_TOP);
        assert_eq!(valign_kind_of("text-bottom"), VALIGN_BOTTOM);
        assert_eq!(valign_kind_of("super"), VALIGN_BASELINE);
    }

    #[test]
    fn whitespace_and_break_fast_match_text_semantics() {
        let mut chars: Vec<char> = Vec::new();
        for code in 0u32..=0x7F {
            chars.push(char::from_u32(code).unwrap());
        }
        for ch in super::text::NO_BREAK_BEFORE.chars().chain(super::text::NO_BREAK_AFTER.chars()) {
            chars.push(ch);
        }
        for ch in [
            '\u{0085}', '\u{00A0}', '\u{1680}', '\u{2000}', '\u{2003}', '\u{200B}',
            '\u{2028}', '\u{2029}', '\u{202F}', '\u{205F}', '\u{3000}', '\u{2E80}',
            '\u{3008}', '\u{303F}', '\u{3040}', '\u{30FF}', '\u{9FFF}', '\u{AC00}',
            '\u{D7AF}', '\u{F900}', '\u{FAFF}', '\u{FE30}', '\u{FE4F}', '\u{FF00}',
            '\u{FFEF}', '\u{1F600}',
        ] {
            chars.push(ch);
        }
        chars.sort_unstable();
        chars.dedup();
        for &ch in &chars {
            assert_eq!(char_is_whitespace_fast(ch), ch.is_whitespace(), "ws {:#x}", ch as u32);
            assert_eq!(is_cjk_fast(ch), super::text::is_cjk(ch), "cjk {:#x}", ch as u32);
            assert_eq!(no_break_before_fast(ch), super::text::NO_BREAK_BEFORE.contains(ch), "nbb {:#x}", ch as u32);
            assert_eq!(no_break_after_fast(ch), super::text::NO_BREAK_AFTER.contains(ch), "nba {:#x}", ch as u32);
        }
        for &a in &chars {
            for &b in &chars {
                assert_eq!(can_break_between_fast(a, b), can_break_between(a, b), "pair {:#x} {:#x}", a as u32, b as u32);
            }
        }
        for a in 0u8..=0x7F {
            for b in 0u8..=0x7F {
                assert_eq!(ascii_can_break_between_fast(a, b), can_break_between_fast(a as char, b as char), "ascii {:#x} {:#x}", a, b);
            }
        }
        for code in 0u32..=0xFFFF {
            let Some(ch) = char::from_u32(code) else { continue; };
            assert_eq!(char_is_whitespace_fast(ch), ch.is_whitespace(), "bmp ws {:#x}", code);
            assert_eq!(is_cjk_fast(ch), super::text::is_cjk(ch), "bmp cjk {:#x}", code);
            assert_eq!(no_break_before_fast(ch), super::text::NO_BREAK_BEFORE.contains(ch), "bmp nbb {:#x}", code);
            assert_eq!(no_break_after_fast(ch), super::text::NO_BREAK_AFTER.contains(ch), "bmp nba {:#x}", code);
        }
    }

    // M1430：默认快路（WASM_BODY3_FAST）同样禁止行首小假名等非起头字符。
    #[test]
    fn fast_path_nonstarters_cannot_start_line() {
        for ch in ['ー', '々', 'ぁ', 'っ', '・'] {
            assert!(!can_break_between_fast('汉', ch), "fast break before {:#x}", ch as u32);
            assert!(!can_break_between('汉', ch), "slow break before {:#x}", ch as u32);
        }
        for ch in ['中', 'あ'] {
            assert!(can_break_between_fast('汉', ch), "fast break before {:#x}", ch as u32);
        }
        assert!(!can_break_between_fast('“', '汉'));
        assert!(!can_break_between_fast('‘', '汉'));
        assert!(!can_break_between_fast('<', 'a'));
    }
}

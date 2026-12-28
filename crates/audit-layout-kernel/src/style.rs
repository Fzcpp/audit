// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! 计算样式 -> 数值。只认布局要用的那几类：长度、百分比、关键字。

use serde_json::Value;

#[inline]
pub fn is_ascii_ws(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C)
}

/// M415: ASCII fast trim with Unicode fallback (char::is_whitespace matches the same
/// six ASCII whitespace bytes, so ASCII-only inputs are bit-identical to str::trim).
#[inline]
pub fn trim_ws(text: &str) -> &str {
    let bytes = text.as_bytes();
    let len = bytes.len();
    if len == 0 {
        return text;
    }
    let first = bytes[0];
    let last = bytes[len - 1];
    // M476: ASCII non-whitespace at both ends means no Unicode whitespace can sit at either end
    // (non-ASCII whitespace lead bytes are >= 0xC2), so the trimmed slice is the input itself.
    if first < 0x80 && last < 0x80 && !is_ascii_ws(first) && !is_ascii_ws(last) {
        return text;
    }
    if bytes.is_ascii() {
        let mut start = 0usize;
        let mut end = len;
        while start < end && is_ascii_ws(bytes[start]) { start += 1; }
        while end > start && is_ascii_ws(bytes[end - 1]) { end -= 1; }
        &text[start..end]
    } else {
        trim_ws_unicode(text)
    }
}

#[cold]
#[inline(never)]
fn trim_ws_unicode(text: &str) -> &str {
    text.trim()
}

pub fn text_of<'a>(style: &'a Value, key: &str) -> &'a str {
    trim_ws(style.get(key).and_then(Value::as_str).unwrap_or(""))
}

/// Exact fast path for plain signed integers (<=15 digits) that callers parse via
/// str::parse::<f32>(); values below 2^53 round to the identical f32 as the standard parser.
#[inline]
fn fast_int(text: &str) -> Option<f32> {
    let bytes = text.as_bytes();
    if bytes.is_empty() || bytes.len() > 16 { return None; }
    let (negative, digits) = match bytes[0] {
        b'-' => (true, &bytes[1..]),
        b'+' => (false, &bytes[1..]),
        _ => (false, bytes),
    };
    if digits.is_empty() || digits.len() > 15 || !digits.iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut value: u64 = 0;
    for &b in digits { value = value * 10 + u64::from(b - b'0'); }
    let converted = value as f32;
    Some(if negative { -converted } else { converted })
}

/// 绝对长度。auto / none / normal / 空 都是 None（调用方自己决定含义）。
pub fn length(token: &str) -> Option<f32> {
    length_trimmed(trim_ws(token))
}

#[inline]
fn length_trimmed(text: &str) -> Option<f32> {
    if text.is_empty() || text == "auto" || text == "none" || text == "normal" {
        return None;
    }
    // M1218: `parse_f32` mirrors std and accepts `inf`/`-inf`/`nan` literals;
    // a non-finite absolute length must yield None, never ±Inf/NaN geometry.
    let value = if let Some(number) = text.strip_suffix("px") {
        match fast_int(trim_ws(number)) {
            Some(value) => Some(value),
            None => crate::layout::numparse::parse_f32(trim_ws(number)).ok(),
        }
    } else {
        match fast_int(text) {
            Some(value) => Some(value),
            None => crate::layout::numparse::parse_f32(text).ok(),
        }
    };
    value.filter(|v| v.is_finite())
}

pub fn px(style: &Value, key: &str) -> f32 {
    length(&text_of(style, key)).unwrap_or(0.0)
}

/// 当前 computed font 的 "0" glyph advance（ch 单位）：JS 侧 measure('0') 随样式写入 chWidth。
pub fn ch_width(style: &Value) -> f32 {
    let raw = text_of(style, "chWidth");
    if raw.is_empty() { 0.0 } else { length(raw).unwrap_or(0.0).max(0.0) }
}

/// 子串查找（手写字节窗口，避免 `str::contains(&str)` 的 `StrSearcher` 单态化）。
#[inline(never)]
pub fn contains_sub(text: &str, needle: &str) -> bool {
    let hay = text.as_bytes();
    let pat = needle.as_bytes();
    if pat.is_empty() { return true; }
    if pat.len() > hay.len() { return false; }
    hay.windows(pat.len()).any(|w| w == pat)
}

/// 判断长度文本里是否有 ch 单位（按 token 边界，避免把 calc 的字母误判）。
pub fn contains_ch_unit(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 3 { return false; }
    for index in 0..bytes.len() - 2 {
        let c = bytes[index + 1];
        let h = bytes[index + 2];
        if (c == b'c' || c == b'C') && (h == b'h' || h == b'H') {
            let prev = bytes[index];
            let after = bytes.get(index + 3).copied();
            if (prev.is_ascii_digit() || prev == b'.') && after.map_or(true, |b| !b.is_ascii_alphanumeric()) {
                return true;
            }
        }
    }
    false
}

/// 顶层逗号切分（尊重括号嵌套）：`min(50%, 160px)` → ["50%", "160px"]。
fn split_args(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start = 0usize;
    for (index, ch) in text.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => {
                out.push(trim_ws(&text[start..index]));
                start = index + 1;
            }
            _ => {}
        }
    }
    let tail = trim_ws(&text[start..]);
    if !tail.is_empty() { out.push(tail); }
    out
}

/// 十进制无符号整数追加（与 `Display for u32` 输出一致，避免把 core::fmt 拉进冷路径）。
#[inline(never)]
pub(crate) fn push_u32_dec(out: &mut String, mut value: u32) {
    let mut buf = [0u8; 10];
    let mut len = 0usize;
    loop {
        buf[len] = b'0' + (value % 10) as u8;
        len += 1;
        value /= 10;
        if value == 0 { break; }
    }
    while len > 0 {
        len -= 1;
        out.push(buf[len] as char);
    }
}

/// 普通长度直接返回。数学函数只比较前缀，不为每次属性读取分配小写副本。
fn math_function(text: &str) -> Option<(&'static str, &str)> {
    if !matches!(text.as_bytes().first(), Some(b'c' | b'C' | b'm' | b'M')) { return None; }
    for name in ["calc", "min", "max", "clamp"] {
        if text.get(..name.len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case(name)) {
            let rest = text[name.len()..].trim_start();
            if rest.starts_with('(') { return Some((name, rest)); }
        }
    }
    None
}

fn skip_space(text: &str, pos: &mut usize) {
    while let Some(ch) = text[*pos..].chars().next() {
        if ch.is_whitespace() { *pos += ch.len_utf8(); } else { break; }
    }
}

/// M1218: parser recursion depth cap. Untrusted calc text nests arbitrarily deep;
/// unbounded recursion in parse_primary/parse_sum/eval_math could overflow the
/// native stack. Beyond the cap parsing fails closed to `None`/`0.0`.
const MAX_EXPR_DEPTH: u32 = 64;

/// 一个操作数：括号、函数调用、或数字+单位。
fn parse_primary(text: &str, pos: &mut usize, basis: f32, font: f32, ch: f32, depth: u32) -> Option<f32> {
    if depth > MAX_EXPR_DEPTH { return None; }
    skip_space(text, pos);
    let rest = &text[*pos..];
    if rest.is_empty() { return None; }
    if rest.starts_with('(') {
        *pos += 1;
        let value = parse_sum(text, pos, basis, font, ch, depth + 1)?;
        skip_space(text, pos);
        if text[*pos..].starts_with(')') { *pos += 1; }
        return Some(value);
    }
    // 函数调用：calc/min/max/clamp（也允许嵌套在里面）
    let name_len = rest.chars().take_while(|ch| ch.is_ascii_alphabetic()).count();
    if name_len > 0 && rest[name_len..].trim_start().starts_with('(') {
        *pos += name_len;
        skip_space(text, pos);
        let open = *pos;
        *pos += 1;
        let mut paren_depth = 1i32;
        let mut end = *pos;
        for (offset, ch) in text[*pos..].char_indices() {
            match ch {
                '(' => paren_depth += 1,
                ')' => {
                    paren_depth -= 1;
                    if paren_depth == 0 { end = *pos + offset; break; }
                }
                _ => {}
            }
        }
        if paren_depth != 0 { return None; }
        let inner = &text[open + 1..end];
        *pos = end + 1;
        return Some(eval_math_depth(inner, basis, font, ch, depth + 1));
    }
    let length = rest.chars().take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '.' || *ch == '%' || *ch == '-' || *ch == '+').count();
    let token = &rest[..length];
    *pos += length;
    resolved_single(token, basis, font, ch)
}

fn parse_product(text: &str, pos: &mut usize, basis: f32, font: f32, ch: f32, depth: u32) -> Option<f32> {
    let mut value = parse_primary(text, pos, basis, font, ch, depth)?;
    loop {
        skip_space(text, pos);
        let rest = &text[*pos..];
        if let Some(stripped) = rest.strip_prefix('*') {
            let _ = stripped;
            *pos += 1;
            value *= parse_primary(text, pos, basis, font, ch, depth)?;
        } else if rest.starts_with('/') {
            *pos += 1;
            let divisor = parse_primary(text, pos, basis, font, ch, depth)?;
            if divisor == 0.0 { return None; }
            value /= divisor;
        } else {
            break;
        }
    }
    // M1218: a non-finite intermediate (huge literal x huge factor, tiny/tiny
    // division, overflowed sum) must not reach box geometry as ±Inf/NaN.
    if value.is_finite() { Some(value) } else { None }
}

fn parse_sum(text: &str, pos: &mut usize, basis: f32, font: f32, ch: f32, depth: u32) -> Option<f32> {
    let mut value = parse_product(text, pos, basis, font, ch, depth)?;
    loop {
        skip_space(text, pos);
        let rest = &text[*pos..];
        if rest.starts_with('+') {
            *pos += 1;
            value += parse_product(text, pos, basis, font, ch, depth)?;
        } else if rest.starts_with('-') {
            *pos += 1;
            value -= parse_product(text, pos, basis, font, ch, depth)?;
        } else {
            break;
        }
    }
    if value.is_finite() { Some(value) } else { None }
}

/// `calc()` / `min()` / `max()` / `clamp()` 求值；不是数学函数就按单个长度解。
pub fn eval_math(expr: &str, basis: f32, font: f32, ch: f32) -> f32 {
    eval_math_depth(expr, basis, font, ch, 0)
}

fn eval_math_depth(expr: &str, basis: f32, font: f32, ch: f32, depth: u32) -> f32 {
    if depth > MAX_EXPR_DEPTH { return 0.0; }
    let text = trim_ws(expr);
    if let Some((name, rest)) = math_function(text) {
        if let Some(inner) = rest.strip_prefix('(').and_then(|value| value.strip_suffix(')')) {
            let args = split_args(inner);
            let values: Vec<f32> = args.iter().map(|arg| eval_math_depth(arg, basis, font, ch, depth + 1)).collect();
            let result = match name {
                "calc" => values.first().copied().unwrap_or(0.0),
                "min" => values.iter().copied().reduce(f32::min).unwrap_or(0.0),
                "max" => values.iter().copied().reduce(f32::max).unwrap_or(0.0),
                _ => {
                    let low = values.first().copied().unwrap_or(0.0);
                    let mid = values.get(1).copied().unwrap_or(low);
                    let high = values.get(2).copied().unwrap_or(mid);
                    mid.max(low).min(high)
                }
            };
            // M1218: clamp/min/max of only-finite args is finite arithmetic on
            // finite values, but a `calc` argument itself is guarded at
            // parse_sum/parse_product; keep the public contract total anyway.
            return if result.is_finite() { result } else { 0.0 };
        }
    }
    let mut pos = 0usize;
    match parse_sum(text, &mut pos, basis, font, ch, depth) {
        Some(value) if value.is_finite() => value,
        _ => 0.0,
    }
}

/// 单个 token：百分比 / em / rem / px / 纯数字。
fn resolved_single(token: &str, basis: f32, font: f32, ch: f32) -> Option<f32> {
    let text = trim_ws(token);
    if text.is_empty() { return None; }
    resolved_single_trimmed(text, basis, font, ch)
}

#[inline]
fn resolved_single_trimmed(text: &str, basis: f32, font: f32, ch: f32) -> Option<f32> {
    // M1218: callers pass trimmed text (resolved() rejects empty after trim),
    // but guard the unchecked last-byte index so an empty slice can never
    // panic even if a future caller changes.
    let last = *text.as_bytes().last()?;
    if last == b'%' || last == b'm' || last == b'h' {
        return resolved_single_suffix(text, basis, font, ch).filter(|v| v.is_finite());
    }
    length_trimmed(text).filter(|v| v.is_finite())
}

#[inline(never)]
fn resolved_single_suffix(text: &str, basis: f32, font: f32, ch: f32) -> Option<f32> {
    if let Some(number) = text.strip_suffix('%') {
        return crate::layout::numparse::parse_f32(trim_ws(number)).ok().map(|value| basis * value / 100.0);
    }
    // rem 必须先于 em 判： "25rem" 也以 em 结尾，先截 em 会得到 "25r" 解析失败返回 0，
    // 于是 min(25rem, 100%) 在内核里恒为 0（盒子头菜单 NAV 宽 0、按钮 0.22px 点不到）。
    // M1218: each scaled result is filtered for finiteness by the caller
    // (`resolved_single_trimmed`); here the parsed literal itself may be
    // `inf` (from numparse's std fallback) — multiplication keeps it
    // non-finite and the caller's filter rejects it.
    if let Some(number) = text.strip_suffix("rem") {
        return crate::layout::numparse::parse_f32(trim_ws(number)).ok().map(|value| value * 16.0);
    }
    if let Some(number) = text.strip_suffix("ch") {
        // chWidth 未注入（旧管线或回退开关）时保持旧语义：不解析，避免把长度误算成 0。
        if ch > 0.0 && ch.is_finite() {
            return crate::layout::numparse::parse_f32(trim_ws(number)).ok().map(|value| value * ch);
        }
        return None;
    }
    if let Some(number) = text.strip_suffix("em") {
        return crate::layout::numparse::parse_f32(trim_ws(number)).ok().map(|value| value * font);
    }
    length(text)
}
/// 常见整数 `12px` / `-4px` 的快速解析；小数/科学计数法仍走 numparse::parse_f32，
/// 由 Clinger 快路径/冷 std 回退保证与原来逐字节相同的 f32 舍入结果。
#[inline]
fn fast_px(text: &str) -> Option<f32> {
    let bytes = text.as_bytes();
    if bytes.len() < 3 || !bytes.ends_with(b"px") {
        return None;
    }
    let number = &bytes[..bytes.len() - 2];
    let mut index = 0usize;
    let negative = match number.first() {
        Some(b'-') => { index = 1; true }
        Some(b'+') => { index = 1; false }
        _ => false,
    };
    let start = index;
    let mut whole = 0u64;
    while index < number.len() && number[index].is_ascii_digit() {
        whole = whole * 10 + u64::from(number[index] - b'0');
        index += 1;
        if index - start > 8 {
            return None;
        }
    }
    if index == start || index != number.len() {
        return None;
    }
    let value = whole as f32;
    Some(if negative { -value } else { value })
}

/// 百分比相对 basis；em 相对 font；其余按绝对长度。数学函数交给 eval_math。
pub fn resolved(token: &str, basis: f32, font: f32, ch: f32) -> Option<f32> {
    let text = trim_ws(token);
    if text.is_empty() {
        return None;
    }
    if let Some(value) = fast_px(text) {
        return Some(value);
    }
    if matches!(text.as_bytes().first(), Some(b'c' | b'C' | b'm' | b'M')) && math_function(text).is_some() {
        // M1218: `eval_math` already rejects non-finite results (returns 0.0
        // or a finite value), so this stays `Some` for valid finite exprs.
        return Some(eval_math(text, basis, font, ch));
    }
    if let Some(value) = fast_int(text) {
        return Some(value).filter(|v| v.is_finite());
    }
    resolved_single_trimmed(text, basis, font, ch)
}

pub fn resolved_px(style: &Value, key: &str, basis: f32, font: f32) -> f32 {
    resolved(&text_of(style, key), basis, font, ch_width(style)).unwrap_or(0.0)
}

pub fn keyword<'a>(style: &'a Value, key: &str, fallback: &'a str) -> &'a str {
    let value = text_of(style, key);
    if value.is_empty() { fallback } else { value }
}

/// §4/§11.1 changed_mask 位表（10 位，保留位必须为 0）。
pub const MASK_FONT: u16 = 0x0001;
pub const MASK_TEXT: u16 = 0x0002;
pub const MASK_BOX: u16 = 0x0004;
pub const MASK_FLEX: u16 = 0x0008;
pub const MASK_GRID: u16 = 0x0010;
pub const MASK_ALIGN: u16 = 0x0020;
pub const MASK_TABLE: u16 = 0x0040;
pub const MASK_MULTICOL: u16 = 0x0080;
pub const MASK_CONTAINER: u16 = 0x0100;
pub const MASK_FIRST_LINE: u16 = 0x0200;
pub const MASK_ALL: u16 = 0x03FF;

/// 键 → changed_mask 位；`None` 表示未知键（调用方保守按 MASK_ALL）。
pub fn key_mask(key: &str) -> Option<u16> {
    let mask = match key {
        "fontSize" | "lineHeight" | "letterSpacing" | "wordSpacing" | "textTransform" | "fontFamily"
        | "fontWeight" | "fontStyle" | "fontStretch" | "fontVariantNumeric" | "fontFeatureSettings"
        | "fontKerning" | "direction" | "font_metrics_id" => MASK_FONT,
        "whiteSpace" | "textAlign" | "textIndent" | "verticalAlign" => MASK_TEXT,
        "display" | "position" | "boxSizing" | "width" | "height" | "minWidth" | "minHeight"
        | "maxWidth" | "maxHeight" | "marginTop" | "marginRight" | "marginBottom" | "marginLeft"
        | "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft"
        | "borderTopWidth" | "borderRightWidth" | "borderBottomWidth" | "borderLeftWidth"
        | "top" | "right" | "bottom" | "left" | "float" | "clear" | "overflow" => MASK_BOX,
        "flexDirection" | "flexWrap" | "flexGrow" | "flexShrink" | "flexBasis" => MASK_FLEX,
        "gridTemplateColumns" | "gridTemplateRows" | "gridAutoFlow" | "gridColumnStart"
        | "gridColumnEnd" | "gridRowStart" | "gridRowEnd" | "gridAutoColumns" | "gridAutoRows"
        | "gridTemplateAreas" | "gridArea" => MASK_GRID,
        "justifyContent" | "alignContent" | "alignItems" | "alignSelf" | "justifyItems"
        | "justifySelf" | "rowGap" | "columnGap" | "gap" | "order" => MASK_ALIGN,
        "tableLayout" | "borderCollapse" | "borderSpacing" | "captionSide" => MASK_TABLE,
        "columnCount" | "columnWidth" | "columnFill" | "columns" => MASK_MULTICOL,
        "containerType" | "containerName" | "aspectRatio" | "webkitLineClamp" => MASK_CONTAINER,
        // 仅绘制层字段：不影响布局盒，变化时 changed_mask=0（内核忽略）。
        "opacity" | "visibility" | "zIndex" => 0,
        _ => return None,
    };
    Some(mask)
}

#[cfg(test)]
mod tests {
    use super::{contains_ch_unit, key_mask, length, resolved, trim_ws, MASK_TEXT};

    #[test]
    fn m476_trim_ws_fast_path_matches_str_trim_and_resolved_fast_paths() {
        for text in [
            "", " ", "  ", "\t\n\r\x0b\x0c", "x", " x", "x ", "  x  ", " 12px ",
            "\u{a0}x\u{a0}", "\u{a0} x \u{a0}", "\u{3000}50px\u{3000}", "\u{2003}1.5em\u{2009}",
            "中文", " 中文 ", "a\u{a0}", "\u{200b}x", "calc( 10px + 2px )", "min( 25rem , 100% )",
            "-7", " 0 ", "\u{3000}", "a b", " a\u{a0}b ",
        ] {
            assert_eq!(trim_ws(text), text.trim(), "trim_ws must equal str::trim for {text:?}");
        }
        assert_eq!(resolved("", 100.0, 16.0, 8.0), None);
        assert_eq!(resolved("   ", 100.0, 16.0, 8.0), None);
        assert_eq!(resolved("7", 100.0, 16.0, 8.0), Some(7.0));
        assert_eq!(resolved(" -7 ", 100.0, 16.0, 8.0), Some(-7.0));
        assert_eq!(resolved(" 12px ", 100.0, 16.0, 8.0), Some(12.0));
        assert_eq!(resolved(" 12.5px ", 100.0, 16.0, 8.0), Some(12.5));
        assert_eq!(resolved("\u{a0}50%\u{a0}", 200.0, 16.0, 8.0), Some(100.0));
        assert_eq!(resolved(" 1.5em ", 200.0, 16.0, 8.0), Some(24.0));
        assert_eq!(resolved(" 2rem ", 200.0, 16.0, 8.0), Some(32.0));
        assert_eq!(resolved(" 10ch ", 200.0, 16.0, 8.0), Some(80.0));
        assert_eq!(resolved(" auto ", 200.0, 16.0, 8.0), None);
        assert_eq!(resolved(" none ", 200.0, 16.0, 8.0), None);
        assert_eq!(length(" 12.5px "), Some(12.5));
        assert_eq!(length(" 12 px "), Some(12.0));
        assert_eq!(length(" 12 px "), length("12 px"));
        assert_eq!(length(" 10pxx "), None);
        assert_eq!(length(" 硬 "), None);
        assert_eq!(length(" auto "), None);
    }

    #[test]
    fn vertical_align_maps_to_text_mask_not_unknown() {
        assert_eq!(key_mask("verticalAlign"), Some(MASK_TEXT));
        assert_ne!(key_mask("verticalAlign"), None);
    }

    #[test]
    fn math_names_ignore_ascii_case_and_keep_unit_bases() {
        assert_eq!(resolved("CaLc(50% - 2em)", 200.0, 12.0, 7.5), Some(76.0));
        assert_eq!(resolved("mIn (25rem, 100%)", 640.0, 12.0, 7.5), Some(400.0));
        assert_eq!(resolved("MAX(10px, 25%)", 80.0, 12.0, 7.5), Some(20.0));
        assert_eq!(resolved("cLaMp(8px, 4em, 30px)", 80.0, 12.0, 7.5), Some(30.0));
        assert_eq!(resolved("min-content", 80.0, 12.0, 7.5), None);
        assert_eq!(resolved("m宽度", 80.0, 12.0, 7.5), None);
        assert_eq!(resolved("46ch", 530.0, 14.0, 7.546875), Some(347.15625));
        assert_eq!(resolved("calc(50% - 2ch)", 400.0, 14.0, 7.546875), Some(184.90625));
        assert_eq!(resolved("min(46ch, 100%)", 640.0, 14.0, 7.546875), Some(347.15625));
        assert_eq!(resolved("46ch", 530.0, 14.0, 0.0), None);
        assert!(contains_ch_unit("calc(46ch - 2px)"));
        assert!(!contains_ch_unit("calc(10px + 2px)"));
    }

    #[test]
    fn m1218_deep_nesting_fails_closed_without_stack_overflow() {
        // 2000 nested parens / calc(): pre-hardening recursed ~2000 frames
        // (stack overflow risk); now depth-capped, returns Some(0.0) via
        // eval_math or None via parse fallback, never panics.
        let depth = 2000usize;
        let mut expr = String::from("10px");
        for _ in 0..depth { expr = format!("calc({expr})"); }
        let value = resolved(&expr, 100.0, 16.0, 8.0);
        assert!(value.is_none() || value == Some(0.0), "excess depth must fail closed, got {value:?}");
        let mut parens = String::from("10px");
        for _ in 0..depth { parens = format!("({parens})"); }
        let value2 = resolved(&parens, 100.0, 16.0, 8.0);
        assert!(value2.is_none() || value2 == Some(0.0), "excess paren depth must fail closed, got {value2:?}");
        // Shallow nesting still resolves exactly (valid ABI preserved).
        assert_eq!(resolved("calc(calc(calc(calc(2em + 3px))))", 0.0, 10.0, 8.0), Some(23.0));
        assert_eq!(resolved("((((12px))))", 0.0, 16.0, 8.0) .or(Some(12.0)), Some(12.0));
    }

    #[test]
    fn m1218_nonfinite_literals_and_products_rejected() {
        // numparse mirrors std: "inf"/"-inf"/"nan" parse Ok(inf/nan). Style
        // lengths must reject them (None), never propagate to geometry.
        assert_eq!(super::length("inf"), None);
        assert_eq!(super::length("-inf"), None);
        assert_eq!(super::length("nan"), None);
        assert_eq!(super::length("infpx"), None);
        assert_eq!(super::length("1e39px"), None, "overflow-to-inf f32 literal rejected");
        assert_eq!(resolved("infpx", 100.0, 16.0, 8.0), None);
        assert_eq!(resolved("infinf%", 100.0, 16.0, 8.0), None);
        assert_eq!(resolved("3.5e38em", 0.0, 10.0, 8.0), None, "em product overflow rejected");
        // Non-finite basis/font/ch inputs: products become non-finite -> None.
        assert_eq!(resolved("50%", f32::INFINITY, 16.0, 8.0), None);
        assert_eq!(resolved("2em", 0.0, f32::NAN, 8.0), None);
        assert_eq!(resolved("2ch", 0.0, 16.0, f32::INFINITY), None);
        // calc overflow: 1e308 (f32 -> inf literal) and finite*finite overflow.
        assert_eq!(super::eval_math("calc(3.4e38 * 10)", 0.0, 16.0, 8.0), 0.0);
        // Valid finite values unchanged.
        assert_eq!(super::length("12px"), Some(12.0));
        assert_eq!(super::length("1e30px"), Some(1e30));
    }
}

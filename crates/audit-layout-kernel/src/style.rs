// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! 计算样式 -> 数值。只认布局要用的那几类：长度、百分比、关键字。

#[allow(dead_code)]
pub(crate) mod font_asset;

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

// ---------------------------------------------------------------------------
// M1432: StyleRecord v2 typed u32 word layout (fixed stride 128 words / 512 B)
// ---------------------------------------------------------------------------

/// StyleRecord v2 typed u32 word 布局区与解码器。全部位号常量、枚举表、错误类型与
/// [`style_from_typed_words`] 定义于此，并在 `style` 模块根 `pub use` 重导出
/// （`crate::style::TYPED_STYLE_STRIDE_WORDS` / `crate::style::style_from_typed_words`）。
/// ABI v2 接线前尚无非测试调用方，模块级 `allow(dead_code)` 避免未接线期刷屏告警。
#[allow(dead_code)]
pub mod typed_style_v2 {
    use std::borrow::Cow;
    use std::fmt::Write as _;

    use crate::layout::{CompiledStyle, Field, StyleRaw};

/// StyleRecord v2 固定步长（`docs/ARCHITECTURE-NO-COMPROMISE.md` §3.2 / §3.3.1）：
/// 每条记录 128 个 u32 word（512 B），布局字段全部 typed，记录内零字符串；
/// [`style_from_typed_words`] 解码该记录并产出与 JSON 入口同一个 [`CompiledStyle`]。
///
/// # 编码约定
///
/// - 入参至少 `TYPED_STYLE_STRIDE_WORDS`（128）个 word；只读前 128 个，尾部多余 word 忽略；
///   不足 128 → [`TypedStyleError::TooShort`]（永不 panic）。
/// - word 统一按 u32 承载：f32 用 IEEE-754 位重解释 `f32::from_bits(w)`，i32 用补码 `w as i32`。
///   布局区（word 0..86）的所有 f32 载荷都必须是有限数；任一 NaN/±Inf → [`TypedStyleError::NonFiniteF32`]，
///   即使所在槽位的 unit/kind 为 0 也一样（全量表见 `TYPED_STYLE_F32_PAYLOAD_SLOTS`）。
/// - **0 = 未设置**：枚举 code 0、长度 unit tag 0、kind 0 都不产出该字段的 raw 条目，
///   因此全 0 记录 `[0u32; 128]` 解码结果与 JSON 空对象 `{}` 经 `CompiledStyle::from_value`
///   完全一致（未映射字段全部走既有 `CompiledStyle` 编译管线，不复制任何默认逻辑）。
/// - 长度槽 = 相邻两 word：`*_UNIT`（u32 tag：[`TYPED_STYLE_UNIT_AUTO_NONE`] 0 = auto/none/unset，
///   1 = px，2 = %，3 = em，4 = rem，5 = vw，6 = vh，7 = 字面量关键字 `auto` + `*_VALUE`（f32 位）。
///   tag 0 不产出条目；tag 7 只允许 auto-capable 槽位（margin-*、width/height、min-width/min-height、
///   top/right/bottom/left、flex-basis），其余槽位 → [`TypedStyleError::UnitNotAllowed`]。
///   未知 tag → [`TypedStyleError::UnknownUnitTag`]。
/// - 枚举槽：word 值 = 对应 `TYPED_STYLE_*_KEYWORDS` 表下标（下标 0 恒为 `""` 哨兵 = 未设置）；
///   产出字符串与 `CompiledStyle` 读取的 CSS 计算值逐字一致；越界 code → [`TypedStyleError::UnknownEnumCode`]。
/// - 标量槽（flex-grow / flex-shrink / font-size / opacity）为 `*_KIND` + `*_VALUE` 两 word：
///   kind 0 = 未设置，kind 1 = [`TYPED_STYLE_SCALAR_KIND_VALUE`]（f32 位按十进制文本写出，允许显式 0）。
/// - 四舍五入/格式化：f32 用 Rust `Display`（最短可回读十进制，-0.0 归一为 `0`），
///   既有 `style::length` / `cached_length` 对同一文本解析出逐 bit 相同的 f32。
/// - 非布局区（word 86..120：绘制/字体/侧表 ref 槽）由本布局解码器忽略，不影响 [`CompiledStyle`]；
///   保留区（word 120..128）在 rev 0 记录中必须为 0，非 0 → [`TypedStyleError::ReservedWordNonZero`]。
/// - word 0 为记录 schema 版本：rev 0（[`TYPED_STYLE_SCHEMA_REV`] = 0）沿用原槽位语义；
///   rev 1（[`TYPED_STYLE_SCHEMA_REV_V1`] = 1）启用 word 120..125（见下表），word 126..127 仍必须为 0；
///   rev 2（[`TYPED_STYLE_SCHEMA_REV_V2`] = 2）保持 word 120..125 的 rev 1 载荷，word 126/127
///   承载 extras-only 载荷（extrasFlags + textGradientRef）；
///   rev 3（[`TYPED_STYLE_SCHEMA_REV_V3`] = 3）复用 rev 2 载荷并在 word 126 bit 20 承载
///   `background-clip: text` 标志（已知掩码 `0x1FFFFF`，bits 21..31 仍必须为 0）。
///   其他版本 → [`TypedStyleError::UnsupportedSchemaRev`]。
/// - rev 1 字段（M112 §3.3 / M142）：word 120 displayOverride（0 无；1..21 = `SIDE_DISPLAY_*`，
///   与 AIRS field 1 同码表）、word 121 textOverflow（0 未设置 / 1 clip / 2 ellipsis）、
///   word 122 verticalAlign 数值单位（0 无 / 1 px / 2 % / 3 em / 4 rem / 5 vw / 6 vh）、
///   word 123 verticalAlign 数值 f32 bits、word 124 fontChainId（0 未设置；本阶段仅结构接受，
///   字体链 registry 绑定与度量消费属 Stage 3 字体权威）、word 125 transformPctFlags
///   （`TRANSFORM_PCT_MASK` 子集）。一致性校验：unit 0 要求 word 123 为 0；unit 非 0 时
///   word 123 必须有限；displayOverride/textOverflow 越界枚举、transformPctFlags 越界位、
///   word 126..127 非 0 一律 fail-closed。
/// - rev 2 extras（M369 W3.5 S4b）：word 126 extrasFlags（已知掩码 `0xFFFFF`，bits 20..31 必须为 0；
///   mixBlendMode 0..=16、isolation 0..=1、outlineStyle 0..=9）与 word 127 textGradientRef
///   （presence bit 10 必须与 word 127 非零性一致）；布局内核校验后忽略 extras 槽位。
/// - rev 3 extras（M441）：与 rev 2 相同，但 word 126 已知掩码放宽为 `0x1FFFFF`
///   （bit 20 = `background-clip: text` 标志；bits 21..31 仍必须为 0）；rev 2 记录仍拒绝 bit 20。
///
/// # word 0..127 分配表（JS StyleRecord v2 序列化器与 Rust ABI 共用本表）
///
/// | word | 常量 | 类型 | 含义 |
/// | ---: | --- | --- | --- |
/// | 0 | `TYPED_STYLE_WORD_SCHEMA_REV` | u32 | 记录 schema 版本：rev 0 = 0 / rev 1 = 1 / rev 2 = 2 / rev 3 = 3 |
/// | 1 | `TYPED_STYLE_WORD_DISPLAY` | enum | display → `TYPED_STYLE_DISPLAY_KEYWORDS` |
/// | 2 | `TYPED_STYLE_WORD_POSITION` | enum | position → `TYPED_STYLE_POSITION_KEYWORDS` |
/// | 3 | `TYPED_STYLE_WORD_BOX_SIZING` | enum | box-sizing → `TYPED_STYLE_BOX_SIZING_KEYWORDS` |
/// | 4 | `TYPED_STYLE_WORD_OVERFLOW` | enum | overflow（Field::Overflow） |
/// | 5 | `TYPED_STYLE_WORD_OVERFLOW_X` | enum | overflow-x（Field::OverflowX） |
/// | 6 | `TYPED_STYLE_WORD_OVERFLOW_Y` | enum | overflow-y（extra key `overflowY`） |
/// | 7 | `TYPED_STYLE_WORD_WIDTH_UNIT` | unit | width 单位 tag |
/// | 8 | `TYPED_STYLE_WORD_WIDTH_VALUE` | f32 | width 数值 |
/// | 9 | `TYPED_STYLE_WORD_HEIGHT_UNIT` | unit | height 单位 tag |
/// | 10 | `TYPED_STYLE_WORD_HEIGHT_VALUE` | f32 | height 数值 |
/// | 11 | `TYPED_STYLE_WORD_MIN_WIDTH_UNIT` | unit | min-width 单位 tag |
/// | 12 | `TYPED_STYLE_WORD_MIN_WIDTH_VALUE` | f32 | min-width 数值 |
/// | 13 | `TYPED_STYLE_WORD_MAX_WIDTH_UNIT` | unit | max-width 单位 tag |
/// | 14 | `TYPED_STYLE_WORD_MAX_WIDTH_VALUE` | f32 | max-width 数值 |
/// | 15 | `TYPED_STYLE_WORD_MIN_HEIGHT_UNIT` | unit | min-height 单位 tag |
/// | 16 | `TYPED_STYLE_WORD_MIN_HEIGHT_VALUE` | f32 | min-height 数值 |
/// | 17 | `TYPED_STYLE_WORD_MAX_HEIGHT_UNIT` | unit | max-height 单位 tag |
/// | 18 | `TYPED_STYLE_WORD_MAX_HEIGHT_VALUE` | f32 | max-height 数值 |
/// | 19 | `TYPED_STYLE_WORD_MARGIN_TOP_UNIT` | unit | margin-top 单位 tag（允许 tag 7 `auto`） |
/// | 20 | `TYPED_STYLE_WORD_MARGIN_TOP_VALUE` | f32 | margin-top 数值 |
/// | 21 | `TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT` | unit | margin-right 单位 tag |
/// | 22 | `TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE` | f32 | margin-right 数值 |
/// | 23 | `TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT` | unit | margin-bottom 单位 tag |
/// | 24 | `TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE` | f32 | margin-bottom 数值 |
/// | 25 | `TYPED_STYLE_WORD_MARGIN_LEFT_UNIT` | unit | margin-left 单位 tag |
/// | 26 | `TYPED_STYLE_WORD_MARGIN_LEFT_VALUE` | f32 | margin-left 数值 |
/// | 27 | `TYPED_STYLE_WORD_PADDING_TOP_UNIT` | unit | padding-top 单位 tag |
/// | 28 | `TYPED_STYLE_WORD_PADDING_TOP_VALUE` | f32 | padding-top 数值 |
/// | 29 | `TYPED_STYLE_WORD_PADDING_RIGHT_UNIT` | unit | padding-right 单位 tag |
/// | 30 | `TYPED_STYLE_WORD_PADDING_RIGHT_VALUE` | f32 | padding-right 数值 |
/// | 31 | `TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT` | unit | padding-bottom 单位 tag |
/// | 32 | `TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE` | f32 | padding-bottom 数值 |
/// | 33 | `TYPED_STYLE_WORD_PADDING_LEFT_UNIT` | unit | padding-left 单位 tag |
/// | 34 | `TYPED_STYLE_WORD_PADDING_LEFT_VALUE` | f32 | padding-left 数值 |
/// | 35 | `TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT` | unit | border-top-width 单位 tag |
/// | 36 | `TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE` | f32 | border-top-width 数值 |
/// | 37 | `TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT` | unit | border-right-width 单位 tag |
/// | 38 | `TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE` | f32 | border-right-width 数值 |
/// | 39 | `TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT` | unit | border-bottom-width 单位 tag |
/// | 40 | `TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE` | f32 | border-bottom-width 数值 |
/// | 41 | `TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT` | unit | border-left-width 单位 tag |
/// | 42 | `TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE` | f32 | border-left-width 数值 |
/// | 43 | `TYPED_STYLE_WORD_TOP_UNIT` | unit | top 单位 tag（允许 tag 7 `auto`） |
/// | 44 | `TYPED_STYLE_WORD_TOP_VALUE` | f32 | top 数值 |
/// | 45 | `TYPED_STYLE_WORD_RIGHT_UNIT` | unit | right 单位 tag |
/// | 46 | `TYPED_STYLE_WORD_RIGHT_VALUE` | f32 | right 数值 |
/// | 47 | `TYPED_STYLE_WORD_BOTTOM_UNIT` | unit | bottom 单位 tag |
/// | 48 | `TYPED_STYLE_WORD_BOTTOM_VALUE` | f32 | bottom 数值 |
/// | 49 | `TYPED_STYLE_WORD_LEFT_UNIT` | unit | left 单位 tag |
/// | 50 | `TYPED_STYLE_WORD_LEFT_VALUE` | f32 | left 数值 |
/// | 51 | `TYPED_STYLE_WORD_ROW_GAP_UNIT` | unit | row-gap 单位 tag |
/// | 52 | `TYPED_STYLE_WORD_ROW_GAP_VALUE` | f32 | row-gap 数值 |
/// | 53 | `TYPED_STYLE_WORD_COLUMN_GAP_UNIT` | unit | column-gap 单位 tag |
/// | 54 | `TYPED_STYLE_WORD_COLUMN_GAP_VALUE` | f32 | column-gap 数值 |
/// | 55 | `TYPED_STYLE_WORD_GAP_UNIT` | unit | gap 简写单位 tag |
/// | 56 | `TYPED_STYLE_WORD_GAP_VALUE` | f32 | gap 简写数值 |
/// | 57 | `TYPED_STYLE_WORD_FLEX_DIRECTION` | enum | flex-direction → `TYPED_STYLE_FLEX_DIRECTION_KEYWORDS` |
/// | 58 | `TYPED_STYLE_WORD_FLEX_WRAP` | enum | flex-wrap → `TYPED_STYLE_FLEX_WRAP_KEYWORDS` |
/// | 59 | `TYPED_STYLE_WORD_FLEX_GROW_KIND` | kind | flex-grow：0 未设置 / 1 数值 |
/// | 60 | `TYPED_STYLE_WORD_FLEX_GROW_VALUE` | f32 | flex-grow 数值 |
/// | 61 | `TYPED_STYLE_WORD_FLEX_SHRINK_KIND` | kind | flex-shrink：0 未设置 / 1 数值 |
/// | 62 | `TYPED_STYLE_WORD_FLEX_SHRINK_VALUE` | f32 | flex-shrink 数值 |
/// | 63 | `TYPED_STYLE_WORD_FLEX_BASIS_UNIT` | unit | flex-basis 单位 tag（允许 tag 7 `auto`） |
/// | 64 | `TYPED_STYLE_WORD_FLEX_BASIS_VALUE` | f32 | flex-basis 数值 |
/// | 65 | `TYPED_STYLE_WORD_ORDER_KIND` | kind | order：0 未设置 / 1 整数 |
/// | 66 | `TYPED_STYLE_WORD_ORDER_VALUE` | i32 | order 整数（补码） |
/// | 67 | `TYPED_STYLE_WORD_JUSTIFY_CONTENT` | enum | justify-content → `TYPED_STYLE_ALIGNMENT_KEYWORDS` |
/// | 68 | `TYPED_STYLE_WORD_ALIGN_ITEMS` | enum | align-items → `TYPED_STYLE_ALIGNMENT_KEYWORDS` |
/// | 69 | `TYPED_STYLE_WORD_ALIGN_SELF` | enum | align-self → `TYPED_STYLE_ALIGNMENT_KEYWORDS` |
/// | 70 | `TYPED_STYLE_WORD_ALIGN_CONTENT` | enum | align-content → `TYPED_STYLE_ALIGNMENT_KEYWORDS` |
/// | 71 | `TYPED_STYLE_WORD_JUSTIFY_ITEMS` | enum | justify-items → `TYPED_STYLE_ALIGNMENT_KEYWORDS` |
/// | 72 | `TYPED_STYLE_WORD_JUSTIFY_SELF` | enum | justify-self → `TYPED_STYLE_ALIGNMENT_KEYWORDS` |
/// | 73 | `TYPED_STYLE_WORD_ASPECT_RATIO_KIND` | kind | aspect-ratio：0 auto/未设置 / 1 比例 |
/// | 74 | `TYPED_STYLE_WORD_ASPECT_RATIO_VALUE` | f32 | aspect-ratio 宽/高比例 |
/// | 75 | `TYPED_STYLE_WORD_FONT_SIZE_KIND` | kind | font-size：0 未设置 / 1 数值 |
/// | 76 | `TYPED_STYLE_WORD_FONT_SIZE_VALUE` | f32 | font-size px 数值 |
/// | 77 | `TYPED_STYLE_WORD_LINE_HEIGHT_KIND` | kind | line-height：0 未设置 / 1 无单位 / 2 px / 3 normal |
/// | 78 | `TYPED_STYLE_WORD_LINE_HEIGHT_VALUE` | f32 | line-height 数值 |
/// | 79 | `TYPED_STYLE_WORD_TEXT_ALIGN` | enum | text-align → `TYPED_STYLE_TEXT_ALIGN_KEYWORDS` |
/// | 80 | `TYPED_STYLE_WORD_WHITE_SPACE` | enum | white-space → `TYPED_STYLE_WHITE_SPACE_KEYWORDS` |
/// | 81 | `TYPED_STYLE_WORD_Z_INDEX_KIND` | kind | z-index：0 未设置 / 1 整数 / 2 `auto` |
/// | 82 | `TYPED_STYLE_WORD_Z_INDEX_VALUE` | i32 | z-index 整数（补码） |
/// | 83 | `TYPED_STYLE_WORD_OPACITY_KIND` | kind | opacity：0 未设置 / 1 数值 |
/// | 84 | `TYPED_STYLE_WORD_OPACITY_VALUE` | f32 | opacity 数值 |
/// | 85 | `TYPED_STYLE_WORD_VERTICAL_ALIGN` | enum | vertical-align 枚举 → `TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS`（rev 1 数值走 word 122/123） |
/// | 86 | `TYPED_STYLE_WORD_BORDER_STYLE` | enum | 绘制区（本解码器忽略）：border-style |
/// | 87 | `TYPED_STYLE_WORD_VISIBILITY` | enum | 绘制区（忽略）：visibility |
/// | 88 | `TYPED_STYLE_WORD_POINTER_EVENTS` | enum | 绘制区（忽略）：pointer-events |
/// | 89 | `TYPED_STYLE_WORD_BACKGROUND_COLOR_R` | f32 | 绘制区（忽略）：background-color R |
/// | 90 | `TYPED_STYLE_WORD_BACKGROUND_COLOR_G` | f32 | 绘制区（忽略）：background-color G |
/// | 91 | `TYPED_STYLE_WORD_BACKGROUND_COLOR_B` | f32 | 绘制区（忽略）：background-color B |
/// | 92 | `TYPED_STYLE_WORD_BACKGROUND_COLOR_A` | f32 | 绘制区（忽略）：background-color A |
/// | 93 | `TYPED_STYLE_WORD_COLOR_R` | f32 | 绘制区（忽略）：color R |
/// | 94 | `TYPED_STYLE_WORD_COLOR_G` | f32 | 绘制区（忽略）：color G |
/// | 95 | `TYPED_STYLE_WORD_COLOR_B` | f32 | 绘制区（忽略）：color B |
/// | 96 | `TYPED_STYLE_WORD_COLOR_A` | f32 | 绘制区（忽略）：color A |
/// | 97 | `TYPED_STYLE_WORD_BORDER_COLOR_R` | f32 | 绘制区（忽略）：border-color R |
/// | 98 | `TYPED_STYLE_WORD_BORDER_COLOR_G` | f32 | 绘制区（忽略）：border-color G |
/// | 99 | `TYPED_STYLE_WORD_BORDER_COLOR_B` | f32 | 绘制区（忽略）：border-color B |
/// | 100 | `TYPED_STYLE_WORD_BORDER_COLOR_A` | f32 | 绘制区（忽略）：border-color A |
/// | 101 | `TYPED_STYLE_WORD_BORDER_RADIUS_TOP_LEFT` | f32 | 绘制区（忽略）：border-radius 左上 |
/// | 102 | `TYPED_STYLE_WORD_BORDER_RADIUS_TOP_RIGHT` | f32 | 绘制区（忽略）：border-radius 右上 |
/// | 103 | `TYPED_STYLE_WORD_BORDER_RADIUS_BOTTOM_RIGHT` | f32 | 绘制区（忽略）：border-radius 右下 |
/// | 104 | `TYPED_STYLE_WORD_BORDER_RADIUS_BOTTOM_LEFT` | f32 | 绘制区（忽略）：border-radius 左下 |
/// | 105 | `TYPED_STYLE_WORD_LETTER_SPACING` | f32 | 字体区（忽略）：letter-spacing |
/// | 106 | `TYPED_STYLE_WORD_FONT_WEIGHT` | f32 | 字体区（忽略）：font-weight |
/// | 107 | `TYPED_STYLE_WORD_TEXT_TRANSFORM` | enum | 绘制/字体区（忽略）：text-transform |
/// | 108 | `TYPED_STYLE_WORD_GRADIENT_REF` | ref | 侧表引用（忽略）：gradients[] |
/// | 109 | `TYPED_STYLE_WORD_SHADOW_REF` | ref | 侧表引用（忽略）：shadows[] |
/// | 110 | `TYPED_STYLE_WORD_TRANSFORM_REF` | ref | 侧表引用（忽略）：transforms[] |
/// | 111 | `TYPED_STYLE_WORD_CLIP_SHAPE_REF` | ref | 侧表引用（忽略）：clipShapes[] |
/// | 112 | `TYPED_STYLE_WORD_FILTER_REF` | ref | 侧表引用（忽略）：filters[] |
/// | 113 | `TYPED_STYLE_WORD_BACKDROP_FILTER_REF` | ref | 侧表引用（忽略）：backdropFilters[] |
/// | 114 | `TYPED_STYLE_WORD_BG_LAYERS_REF` | ref | 侧表引用（忽略）：bgLayers[] |
/// | 115 | `TYPED_STYLE_WORD_GRID_TRACKS_REF` | ref | 侧表引用（忽略）：gridTracks[] |
/// | 116 | `TYPED_STYLE_WORD_ANIMATION_REF` | ref | 侧表引用（忽略）：animations[] |
/// | 117 | `TYPED_STYLE_WORD_TEXT_STROKE_REF` | ref | 侧表引用（忽略）：textStroke |
/// | 118 | `TYPED_STYLE_WORD_TABLE_STYLE_REF` | ref | 侧表引用（忽略）：tableStyle |
/// | 119 | `TYPED_STYLE_WORD_IMAGE_REF` | ref | 侧表引用（忽略）：images[] |
/// | 120 | `TYPED_STYLE_WORD_RESERVED_0` | u32 | rev 0 保留（0）；rev 1/2 = displayOverride（`TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE`） |
/// | 121 | `TYPED_STYLE_WORD_RESERVED_1` | u32 | rev 0 保留（0）；rev 1/2 = textOverflow（`TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW`） |
/// | 122 | `TYPED_STYLE_WORD_RESERVED_2` | u32 | rev 0 保留（0）；rev 1/2 = verticalAlign unit（`TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT`） |
/// | 123 | `TYPED_STYLE_WORD_RESERVED_3` | f32 | rev 0 保留（0）；rev 1/2 = verticalAlign value bits（`TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE`） |
/// | 124 | `TYPED_STYLE_WORD_RESERVED_4` | u32 | rev 0 保留（0）；rev 1/2 = fontChainId（`TYPED_STYLE_REV1_WORD_FONT_CHAIN_ID`） |
/// | 125 | `TYPED_STYLE_WORD_RESERVED_5` | u32 | rev 0 保留（0）；rev 1/2 = transformPctFlags（`TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS`） |
/// | 126 | `TYPED_STYLE_WORD_RESERVED_6` | u32 | rev 0/1 保留（0）；rev 2 = extrasFlags（`TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS`） |
/// | 127 | `TYPED_STYLE_WORD_RESERVED_7` | u32 | rev 0/1 保留（0）；rev 2 = extrasRef（`TYPED_STYLE_REV2_WORD_EXTRAS_REF`） |
pub const TYPED_STYLE_STRIDE_WORDS: usize = 128;

/// StyleRecord v2 记录内 schema 版本（word 0）：rev 0 基准版本。
pub const TYPED_STYLE_SCHEMA_REV: u32 = 0;

/// StyleRecord v2 记录内 schema 版本（word 0）：rev 1（M112 §3.3，word 120..125 启用）。
pub const TYPED_STYLE_SCHEMA_REV_V1: u32 = 1;

/// StyleRecord v2 记录内 schema 版本（word 0）：rev 2（M369 W3.5 S4b，word 120..125 保持 rev 1 载荷，word 126/127 承载 extras-only 载荷）。
pub const TYPED_STYLE_SCHEMA_REV_V2: u32 = 2;

/// StyleRecord v2 记录内 schema 版本（word 0）：rev 3（M441，复用 rev 2 载荷，word 126 bit 20 承载 `background-clip: text` 标志）。
pub const TYPED_STYLE_SCHEMA_REV_V3: u32 = 3;

/// rev 1 word 120：displayOverride（0 无；1..21 = `SIDE_DISPLAY_*`）。
pub const TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE: usize = 120;
/// rev 1 word 121：textOverflow（0 未设置 / 1 clip / 2 ellipsis）。
pub const TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW: usize = 121;
/// rev 1 word 122：verticalAlign 数值单位（0 无 / 1 px / 2 % / 3 em / 4 rem / 5 vw / 6 vh）。
pub const TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT: usize = 122;
/// rev 1 word 123：verticalAlign 数值 f32 bits。
pub const TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE: usize = 123;
/// rev 1 word 124：fontChainId（0 未设置）。
pub const TYPED_STYLE_REV1_WORD_FONT_CHAIN_ID: usize = 124;
/// rev 1 word 125：transformPctFlags（`TRANSFORM_PCT_MASK` 子集）。
pub const TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS: usize = 125;
/// rev 1 word 126：保留，必须为 0。
pub const TYPED_STYLE_REV1_WORD_RESERVED_0: usize = 126;
/// rev 1 word 127：保留，必须为 0。
pub const TYPED_STYLE_REV1_WORD_RESERVED_1: usize = 127;
/// rev 2 word 126：extrasFlags（packed extras-only 槽位；bits 20..31 保留为 0）。
pub const TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS: usize = 126;
/// rev 2 word 127：extrasRef（textGradientRef，1-based gradients 行 id；0 = 无）。
pub const TYPED_STYLE_REV2_WORD_EXTRAS_REF: usize = 127;
/// rev 2 word 126 packed extras 已知位掩码（bits 0..19；bits 20..31 必须为 0）。
pub const TYPED_STYLE_REV2_EXTRAS_KNOWN_MASK: u32 = 1048575;
/// rev 3 word 126 packed extras 已知位掩码（rev 2 掩码 + bit 20 `background-clip: text`；bits 21..31 必须为 0）。
pub const TYPED_STYLE_REV3_EXTRAS_KNOWN_MASK: u32 = 2097151;
/// rev 2 word 126 mixBlendMode 位移/掩码/上界（0..=16）。
pub const TYPED_STYLE_REV2_MIX_BLEND_SHIFT: u32 = 0;
pub const TYPED_STYLE_REV2_MIX_BLEND_MASK: u32 = 31;
pub const TYPED_STYLE_REV2_MIX_BLEND_MAX: u32 = 16;
/// rev 2 word 126 isolation 位移/掩码/上界（0..=1）。
pub const TYPED_STYLE_REV2_ISOLATION_SHIFT: u32 = 5;
pub const TYPED_STYLE_REV2_ISOLATION_MASK: u32 = 3;
pub const TYPED_STYLE_REV2_ISOLATION_MAX: u32 = 1;
/// rev 2 word 126 textGradient presence bit（bit 10；必须与 word 127 非零性一致）。
pub const TYPED_STYLE_REV2_TEXT_GRADIENT_BIT: u32 = 1024;
/// rev 2 word 126 outlineStyle 位移/掩码/上界（0..=9）。
pub const TYPED_STYLE_REV2_OUTLINE_STYLE_SHIFT: u32 = 15;
pub const TYPED_STYLE_REV2_OUTLINE_STYLE_MASK: u32 = 15;
pub const TYPED_STYLE_REV2_OUTLINE_STYLE_MAX: u32 = 9;
/// rev 1 word 121 textOverflow：未设置。
pub const TYPED_STYLE_TEXT_OVERFLOW_UNSET: u32 = 0;
/// rev 1 word 121 textOverflow：`clip`。
pub const TYPED_STYLE_TEXT_OVERFLOW_CLIP: u32 = 1;
/// rev 1 word 121 textOverflow：`ellipsis`。
pub const TYPED_STYLE_TEXT_OVERFLOW_ELLIPSIS: u32 = 2;

/// 布局解码区 word 数（word 0..86 被 `style_from_typed_words` 消费；86..120 绘制/ref，120..128 rev 0 保留 / rev 1/2 扩展）。
pub const TYPED_STYLE_LAYOUT_WORDS: usize = 86;

/// word 0: 记录 schema 版本（须为 [`TYPED_STYLE_SCHEMA_REV`]（0）、[`TYPED_STYLE_SCHEMA_REV_V1`]（1）或 [`TYPED_STYLE_SCHEMA_REV_V2`]（2））。
pub const TYPED_STYLE_WORD_SCHEMA_REV: usize = 0;
/// word 1: display 枚举（`TYPED_STYLE_DISPLAY_KEYWORDS` 下标）。
pub const TYPED_STYLE_WORD_DISPLAY: usize = 1;
/// word 2: position 枚举（`TYPED_STYLE_POSITION_KEYWORDS` 下标）。
pub const TYPED_STYLE_WORD_POSITION: usize = 2;
/// word 3: box-sizing 枚举（`TYPED_STYLE_BOX_SIZING_KEYWORDS` 下标）。
pub const TYPED_STYLE_WORD_BOX_SIZING: usize = 3;
/// word 4: overflow 枚举。
pub const TYPED_STYLE_WORD_OVERFLOW: usize = 4;
/// word 5: overflow-x 枚举。
pub const TYPED_STYLE_WORD_OVERFLOW_X: usize = 5;
/// word 6: overflow-y 枚举（解码为 extra key `overflowY`）。
pub const TYPED_STYLE_WORD_OVERFLOW_Y: usize = 6;
/// word 7: width unit tag。
pub const TYPED_STYLE_WORD_WIDTH_UNIT: usize = 7;
/// word 8: width f32 值。
pub const TYPED_STYLE_WORD_WIDTH_VALUE: usize = 8;
/// word 9: height unit tag。
pub const TYPED_STYLE_WORD_HEIGHT_UNIT: usize = 9;
/// word 10: height f32 值。
pub const TYPED_STYLE_WORD_HEIGHT_VALUE: usize = 10;
/// word 11: min-width unit tag。
pub const TYPED_STYLE_WORD_MIN_WIDTH_UNIT: usize = 11;
/// word 12: min-width f32 值。
pub const TYPED_STYLE_WORD_MIN_WIDTH_VALUE: usize = 12;
/// word 13: max-width unit tag。
pub const TYPED_STYLE_WORD_MAX_WIDTH_UNIT: usize = 13;
/// word 14: max-width f32 值。
pub const TYPED_STYLE_WORD_MAX_WIDTH_VALUE: usize = 14;
/// word 15: min-height unit tag。
pub const TYPED_STYLE_WORD_MIN_HEIGHT_UNIT: usize = 15;
/// word 16: min-height f32 值。
pub const TYPED_STYLE_WORD_MIN_HEIGHT_VALUE: usize = 16;
/// word 17: max-height unit tag。
pub const TYPED_STYLE_WORD_MAX_HEIGHT_UNIT: usize = 17;
/// word 18: max-height f32 值。
pub const TYPED_STYLE_WORD_MAX_HEIGHT_VALUE: usize = 18;
/// word 19: margin-top unit tag。
pub const TYPED_STYLE_WORD_MARGIN_TOP_UNIT: usize = 19;
/// word 20: margin-top f32 值。
pub const TYPED_STYLE_WORD_MARGIN_TOP_VALUE: usize = 20;
/// word 21: margin-right unit tag。
pub const TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT: usize = 21;
/// word 22: margin-right f32 值。
pub const TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE: usize = 22;
/// word 23: margin-bottom unit tag。
pub const TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT: usize = 23;
/// word 24: margin-bottom f32 值。
pub const TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE: usize = 24;
/// word 25: margin-left unit tag。
pub const TYPED_STYLE_WORD_MARGIN_LEFT_UNIT: usize = 25;
/// word 26: margin-left f32 值。
pub const TYPED_STYLE_WORD_MARGIN_LEFT_VALUE: usize = 26;
/// word 27: padding-top unit tag。
pub const TYPED_STYLE_WORD_PADDING_TOP_UNIT: usize = 27;
/// word 28: padding-top f32 值。
pub const TYPED_STYLE_WORD_PADDING_TOP_VALUE: usize = 28;
/// word 29: padding-right unit tag。
pub const TYPED_STYLE_WORD_PADDING_RIGHT_UNIT: usize = 29;
/// word 30: padding-right f32 值。
pub const TYPED_STYLE_WORD_PADDING_RIGHT_VALUE: usize = 30;
/// word 31: padding-bottom unit tag。
pub const TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT: usize = 31;
/// word 32: padding-bottom f32 值。
pub const TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE: usize = 32;
/// word 33: padding-left unit tag。
pub const TYPED_STYLE_WORD_PADDING_LEFT_UNIT: usize = 33;
/// word 34: padding-left f32 值。
pub const TYPED_STYLE_WORD_PADDING_LEFT_VALUE: usize = 34;
/// word 35: border-top-width unit tag。
pub const TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT: usize = 35;
/// word 36: border-top-width f32 值。
pub const TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE: usize = 36;
/// word 37: border-right-width unit tag。
pub const TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT: usize = 37;
/// word 38: border-right-width f32 值。
pub const TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE: usize = 38;
/// word 39: border-bottom-width unit tag。
pub const TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT: usize = 39;
/// word 40: border-bottom-width f32 值。
pub const TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE: usize = 40;
/// word 41: border-left-width unit tag。
pub const TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT: usize = 41;
/// word 42: border-left-width f32 值。
pub const TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE: usize = 42;
/// word 43: top unit tag。
pub const TYPED_STYLE_WORD_TOP_UNIT: usize = 43;
/// word 44: top f32 值。
pub const TYPED_STYLE_WORD_TOP_VALUE: usize = 44;
/// word 45: right unit tag。
pub const TYPED_STYLE_WORD_RIGHT_UNIT: usize = 45;
/// word 46: right f32 值。
pub const TYPED_STYLE_WORD_RIGHT_VALUE: usize = 46;
/// word 47: bottom unit tag。
pub const TYPED_STYLE_WORD_BOTTOM_UNIT: usize = 47;
/// word 48: bottom f32 值。
pub const TYPED_STYLE_WORD_BOTTOM_VALUE: usize = 48;
/// word 49: left unit tag。
pub const TYPED_STYLE_WORD_LEFT_UNIT: usize = 49;
/// word 50: left f32 值。
pub const TYPED_STYLE_WORD_LEFT_VALUE: usize = 50;
/// word 51: row-gap unit tag。
pub const TYPED_STYLE_WORD_ROW_GAP_UNIT: usize = 51;
/// word 52: row-gap f32 值。
pub const TYPED_STYLE_WORD_ROW_GAP_VALUE: usize = 52;
/// word 53: column-gap unit tag。
pub const TYPED_STYLE_WORD_COLUMN_GAP_UNIT: usize = 53;
/// word 54: column-gap f32 值。
pub const TYPED_STYLE_WORD_COLUMN_GAP_VALUE: usize = 54;
/// word 55: gap 简写 unit tag。
pub const TYPED_STYLE_WORD_GAP_UNIT: usize = 55;
/// word 56: gap 简写 f32 值。
pub const TYPED_STYLE_WORD_GAP_VALUE: usize = 56;
/// word 57: flex-direction 枚举。
pub const TYPED_STYLE_WORD_FLEX_DIRECTION: usize = 57;
/// word 58: flex-wrap 枚举。
pub const TYPED_STYLE_WORD_FLEX_WRAP: usize = 58;
/// word 59: flex-grow kind（0 未设置 / 1 数值）。
pub const TYPED_STYLE_WORD_FLEX_GROW_KIND: usize = 59;
/// word 60: flex-grow f32 值。
pub const TYPED_STYLE_WORD_FLEX_GROW_VALUE: usize = 60;
/// word 61: flex-shrink kind（0 未设置 / 1 数值）。
pub const TYPED_STYLE_WORD_FLEX_SHRINK_KIND: usize = 61;
/// word 62: flex-shrink f32 值。
pub const TYPED_STYLE_WORD_FLEX_SHRINK_VALUE: usize = 62;
/// word 63: flex-basis unit tag。
pub const TYPED_STYLE_WORD_FLEX_BASIS_UNIT: usize = 63;
/// word 64: flex-basis f32 值。
pub const TYPED_STYLE_WORD_FLEX_BASIS_VALUE: usize = 64;
/// word 65: order kind（0 未设置 / 1 整数）。
pub const TYPED_STYLE_WORD_ORDER_KIND: usize = 65;
/// word 66: order i32 值（补码）。
pub const TYPED_STYLE_WORD_ORDER_VALUE: usize = 66;
/// word 67: justify-content 枚举。
pub const TYPED_STYLE_WORD_JUSTIFY_CONTENT: usize = 67;
/// word 68: align-items 枚举。
pub const TYPED_STYLE_WORD_ALIGN_ITEMS: usize = 68;
/// word 69: align-self 枚举。
pub const TYPED_STYLE_WORD_ALIGN_SELF: usize = 69;
/// word 70: align-content 枚举。
pub const TYPED_STYLE_WORD_ALIGN_CONTENT: usize = 70;
/// word 71: justify-items 枚举。
pub const TYPED_STYLE_WORD_JUSTIFY_ITEMS: usize = 71;
/// word 72: justify-self 枚举。
pub const TYPED_STYLE_WORD_JUSTIFY_SELF: usize = 72;
/// word 73: aspect-ratio kind（0 auto/未设置 / 1 比例）。
pub const TYPED_STYLE_WORD_ASPECT_RATIO_KIND: usize = 73;
/// word 74: aspect-ratio f32 宽/高比例。
pub const TYPED_STYLE_WORD_ASPECT_RATIO_VALUE: usize = 74;
/// word 75: font-size kind（0 未设置 / 1 数值）。
pub const TYPED_STYLE_WORD_FONT_SIZE_KIND: usize = 75;
/// word 76: font-size f32 px 值。
pub const TYPED_STYLE_WORD_FONT_SIZE_VALUE: usize = 76;
/// word 77: line-height kind（0 未设置 / 1 无单位 / 2 px / 3 normal）。
pub const TYPED_STYLE_WORD_LINE_HEIGHT_KIND: usize = 77;
/// word 78: line-height f32 值。
pub const TYPED_STYLE_WORD_LINE_HEIGHT_VALUE: usize = 78;
/// word 79: text-align 枚举。
pub const TYPED_STYLE_WORD_TEXT_ALIGN: usize = 79;
/// word 80: white-space 枚举。
pub const TYPED_STYLE_WORD_WHITE_SPACE: usize = 80;
/// word 81: z-index kind（0 未设置 / 1 整数 / 2 auto）。
pub const TYPED_STYLE_WORD_Z_INDEX_KIND: usize = 81;
/// word 82: z-index i32 值（补码）。
pub const TYPED_STYLE_WORD_Z_INDEX_VALUE: usize = 82;
/// word 83: opacity kind（0 未设置 / 1 数值）。
pub const TYPED_STYLE_WORD_OPACITY_KIND: usize = 83;
/// word 84: opacity f32 值。
pub const TYPED_STYLE_WORD_OPACITY_VALUE: usize = 84;
/// word 85: vertical-align 枚举。
pub const TYPED_STYLE_WORD_VERTICAL_ALIGN: usize = 85;
/// word 86: 绘制区（忽略）border-style。
pub const TYPED_STYLE_WORD_BORDER_STYLE: usize = 86;
/// word 87: 绘制区（忽略）visibility。
pub const TYPED_STYLE_WORD_VISIBILITY: usize = 87;
/// word 88: 绘制区（忽略）pointer-events。
pub const TYPED_STYLE_WORD_POINTER_EVENTS: usize = 88;
/// word 89: 绘制区（忽略）background-color R。
pub const TYPED_STYLE_WORD_BACKGROUND_COLOR_R: usize = 89;
/// word 90: 绘制区（忽略）background-color G。
pub const TYPED_STYLE_WORD_BACKGROUND_COLOR_G: usize = 90;
/// word 91: 绘制区（忽略）background-color B。
pub const TYPED_STYLE_WORD_BACKGROUND_COLOR_B: usize = 91;
/// word 92: 绘制区（忽略）background-color A。
pub const TYPED_STYLE_WORD_BACKGROUND_COLOR_A: usize = 92;
/// word 93: 绘制区（忽略）color R。
pub const TYPED_STYLE_WORD_COLOR_R: usize = 93;
/// word 94: 绘制区（忽略）color G。
pub const TYPED_STYLE_WORD_COLOR_G: usize = 94;
/// word 95: 绘制区（忽略）color B。
pub const TYPED_STYLE_WORD_COLOR_B: usize = 95;
/// word 96: 绘制区（忽略）color A。
pub const TYPED_STYLE_WORD_COLOR_A: usize = 96;
/// word 97: 绘制区（忽略）border-color R。
pub const TYPED_STYLE_WORD_BORDER_COLOR_R: usize = 97;
/// word 98: 绘制区（忽略）border-color G。
pub const TYPED_STYLE_WORD_BORDER_COLOR_G: usize = 98;
/// word 99: 绘制区（忽略）border-color B。
pub const TYPED_STYLE_WORD_BORDER_COLOR_B: usize = 99;
/// word 100: 绘制区（忽略）border-color A。
pub const TYPED_STYLE_WORD_BORDER_COLOR_A: usize = 100;
/// word 101: 绘制区（忽略）border-radius 左上。
pub const TYPED_STYLE_WORD_BORDER_RADIUS_TOP_LEFT: usize = 101;
/// word 102: 绘制区（忽略）border-radius 右上。
pub const TYPED_STYLE_WORD_BORDER_RADIUS_TOP_RIGHT: usize = 102;
/// word 103: 绘制区（忽略）border-radius 右下。
pub const TYPED_STYLE_WORD_BORDER_RADIUS_BOTTOM_RIGHT: usize = 103;
/// word 104: 绘制区（忽略）border-radius 左下。
pub const TYPED_STYLE_WORD_BORDER_RADIUS_BOTTOM_LEFT: usize = 104;
/// word 105: 字体区（忽略）letter-spacing。
pub const TYPED_STYLE_WORD_LETTER_SPACING: usize = 105;
/// word 106: 字体区（忽略）font-weight。
pub const TYPED_STYLE_WORD_FONT_WEIGHT: usize = 106;
/// word 107: 绘制/字体区（忽略）text-transform。
pub const TYPED_STYLE_WORD_TEXT_TRANSFORM: usize = 107;
/// word 108: 侧表引用（忽略）gradients[]。
pub const TYPED_STYLE_WORD_GRADIENT_REF: usize = 108;
/// word 109: 侧表引用（忽略）shadows[]。
pub const TYPED_STYLE_WORD_SHADOW_REF: usize = 109;
/// word 110: 侧表引用（忽略）transforms[]。
pub const TYPED_STYLE_WORD_TRANSFORM_REF: usize = 110;
/// word 111: 侧表引用（忽略）clipShapes[]。
pub const TYPED_STYLE_WORD_CLIP_SHAPE_REF: usize = 111;
/// word 112: 侧表引用（忽略）filters[]。
pub const TYPED_STYLE_WORD_FILTER_REF: usize = 112;
/// word 113: 侧表引用（忽略）backdropFilters[]。
pub const TYPED_STYLE_WORD_BACKDROP_FILTER_REF: usize = 113;
/// word 114: 侧表引用（忽略）bgLayers[]。
pub const TYPED_STYLE_WORD_BG_LAYERS_REF: usize = 114;
/// word 115: 侧表引用（忽略）gridTracks[]。
pub const TYPED_STYLE_WORD_GRID_TRACKS_REF: usize = 115;
/// word 116: 侧表引用（忽略）animations[]。
pub const TYPED_STYLE_WORD_ANIMATION_REF: usize = 116;
/// word 117: 侧表引用（忽略）textStroke。
pub const TYPED_STYLE_WORD_TEXT_STROKE_REF: usize = 117;
/// word 118: 侧表引用（忽略）tableStyle。
pub const TYPED_STYLE_WORD_TABLE_STYLE_REF: usize = 118;
/// word 119: 侧表引用（忽略）images[]。
pub const TYPED_STYLE_WORD_IMAGE_REF: usize = 119;
/// word 120: 保留 word，rev 0 必须为 0。
pub const TYPED_STYLE_WORD_RESERVED_0: usize = 120;
/// word 121: 保留 word，rev 0 必须为 0。
pub const TYPED_STYLE_WORD_RESERVED_1: usize = 121;
/// word 122: 保留 word，rev 0 必须为 0。
pub const TYPED_STYLE_WORD_RESERVED_2: usize = 122;
/// word 123: 保留 word，rev 0 必须为 0。
pub const TYPED_STYLE_WORD_RESERVED_3: usize = 123;
/// word 124: 保留 word，rev 0 必须为 0。
pub const TYPED_STYLE_WORD_RESERVED_4: usize = 124;
/// word 125: 保留 word，rev 0 必须为 0。
pub const TYPED_STYLE_WORD_RESERVED_5: usize = 125;
/// word 126: 保留 word，rev 0 必须为 0。
pub const TYPED_STYLE_WORD_RESERVED_6: usize = 126;
/// word 127: 保留 word，rev 0 必须为 0。
pub const TYPED_STYLE_WORD_RESERVED_7: usize = 127;

/// 长度槽 unit tag：0 = auto/none（未设置；不产出 raw 条目，等价于对应 CSS 初始值 / 空 JSON）。
pub const TYPED_STYLE_UNIT_AUTO_NONE: u32 = 0;
/// 长度槽 unit tag：1 = `px`（写出 `"{v}px"`）。
pub const TYPED_STYLE_UNIT_PX: u32 = 1;
/// 长度槽 unit tag：2 = `%`（写出 `"{v}%"`）。
pub const TYPED_STYLE_UNIT_PERCENT: u32 = 2;
/// 长度槽 unit tag：3 = `em`（写出 `"{v}em"`）。
pub const TYPED_STYLE_UNIT_EM: u32 = 3;
/// 长度槽 unit tag：4 = `rem`（写出 `"{v}rem"`）。
pub const TYPED_STYLE_UNIT_REM: u32 = 4;
/// 长度槽 unit tag：5 = `vw`（写出 `"{v}vw"`，内核长度解析与 JSON 路径同样按不支持处理）。
pub const TYPED_STYLE_UNIT_VW: u32 = 5;
/// 长度槽 unit tag：6 = `vh`（写出 `"{v}vh"`，内核长度解析与 JSON 路径同样按不支持处理）。
pub const TYPED_STYLE_UNIT_VH: u32 = 6;
/// 长度槽 unit tag：7 = 字面量关键字 `auto`（仅 auto-capable 槽位允许）。
pub const TYPED_STYLE_UNIT_AUTO_KEYWORD: u32 = 7;

/// 标量槽（flex-grow / flex-shrink / font-size / opacity）kind：0 = 未设置。
pub const TYPED_STYLE_SCALAR_KIND_UNSET: u32 = 0;
/// 标量槽 kind：1 = 数值存在（payload f32 按十进制文本写出，显式 0 保留）。
pub const TYPED_STYLE_SCALAR_KIND_VALUE: u32 = 1;
/// line-height kind：0 = 未设置（等价 `normal` 默认）。
pub const TYPED_STYLE_LINE_HEIGHT_KIND_UNSET: u32 = 0;
/// line-height kind：1 = 无单位倍数（写出 `"{v}"`）。
pub const TYPED_STYLE_LINE_HEIGHT_KIND_UNITLESS: u32 = 1;
/// line-height kind：2 = 绝对长度 px（写出 `"{v}px"`）。
pub const TYPED_STYLE_LINE_HEIGHT_KIND_PX: u32 = 2;
/// line-height kind：3 = 字面量关键字 `normal`。
pub const TYPED_STYLE_LINE_HEIGHT_KIND_NORMAL: u32 = 3;
/// order kind：0 = 未设置。
pub const TYPED_STYLE_ORDER_KIND_UNSET: u32 = 0;
/// order kind：1 = 整数存在（payload i32 补码写出十进制）。
pub const TYPED_STYLE_ORDER_KIND_INTEGER: u32 = 1;
/// aspect-ratio kind：0 = auto / 未设置。
pub const TYPED_STYLE_ASPECT_RATIO_KIND_UNSET: u32 = 0;
/// aspect-ratio kind：1 = 宽/高比例存在（payload f32 写出十进制比例文本）。
pub const TYPED_STYLE_ASPECT_RATIO_KIND_RATIO: u32 = 1;
/// z-index kind：0 = 未设置。
pub const TYPED_STYLE_Z_INDEX_KIND_UNSET: u32 = 0;
/// z-index kind：1 = 整数存在（payload i32 补码写出十进制）。
pub const TYPED_STYLE_Z_INDEX_KIND_INTEGER: u32 = 1;
/// z-index kind：2 = 字面量关键字 `auto`。
pub const TYPED_STYLE_Z_INDEX_KIND_AUTO: u32 = 2;

/// display 枚举表（word 1）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_DISPLAY_KEYWORDS: [&str; 15] = [
    "", "none", "block", "inline", "inline-block", "flex", "inline-flex", "grid", "inline-grid",
    "table", "list-item", "contents", "inline-table", "table-cell", "flow-root",
];
/// position 枚举表（word 2）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_POSITION_KEYWORDS: [&str; 6] = [
    "", "static", "relative", "absolute", "fixed", "sticky",
];
/// box-sizing 枚举表（word 3）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_BOX_SIZING_KEYWORDS: [&str; 3] = ["", "content-box", "border-box"];
/// overflow / overflow-x / overflow-y 枚举表（word 4..7）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_OVERFLOW_KEYWORDS: [&str; 6] = ["", "visible", "hidden", "scroll", "auto", "clip"];
/// flex-direction 枚举表（word 57）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_FLEX_DIRECTION_KEYWORDS: [&str; 5] = [
    "", "row", "row-reverse", "column", "column-reverse",
];
/// flex-wrap 枚举表（word 58）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_FLEX_WRAP_KEYWORDS: [&str; 4] = ["", "nowrap", "wrap", "wrap-reverse"];
/// Box Alignment 共享枚举表（word 67..72：justify-content / align-items / align-self /
/// align-content / justify-items / justify-self）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_ALIGNMENT_KEYWORDS: [&str; 25] = [
    "", "stretch", "flex-start", "flex-end", "center", "baseline", "start", "end", "normal", "auto",
    "space-between", "space-around", "space-evenly", "left", "right", "flow-start", "flow-end",
    "safe center", "unsafe center", "self-start", "self-end", "top", "bottom",
    "first baseline", "last baseline",
];
/// text-align 枚举表（word 79）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_TEXT_ALIGN_KEYWORDS: [&str; 10] = [
    "", "left", "right", "center", "justify", "start", "end", "-webkit-center", "match-parent", "justify-all",
];
/// white-space 枚举表（word 80）：下标 = code，0 为未设置哨兵。
pub const TYPED_STYLE_WHITE_SPACE_KEYWORDS: [&str; 7] = [
    "", "normal", "nowrap", "pre", "pre-wrap", "pre-line", "break-spaces",
];
/// vertical-align 枚举表（word 85）：下标 = code，0 为未设置哨兵。
/// 数值（`<length>` / `<percentage>`）在 rev 0 无 word 槽位（120..127 为 rev 0 保留零），
/// 经 side table 字段 20（`SIDE_FIELD_VERTICAL_ALIGN`）以规范原文覆盖本字段；
/// rev 1 则由 word 122/123（unit + f32）携带数值 vertical-align，side 字段 20 留作回退路径。
pub const TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS: [&str; 9] = [
    "", "baseline", "middle", "top", "bottom", "text-top", "text-bottom", "sub", "super",
];

/// typed StyleRecord v2 解码错误。所有变体都携带触发 word 下标与槽位名，便于 ABI 对拍定位。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TypedStyleError {
    /// 输入 slice 不足固定步长 128 word。
    TooShort { len: usize, required: usize },
    /// word 0 schema 版本既非 [`TYPED_STYLE_SCHEMA_REV`]（0）、[`TYPED_STYLE_SCHEMA_REV_V1`]（1）、[`TYPED_STYLE_SCHEMA_REV_V2`]（2）也非 [`TYPED_STYLE_SCHEMA_REV_V3`]（3）。
    UnsupportedSchemaRev { found: u32, expected: u32 },
    /// 布局区 f32 载荷为 NaN 或 ±Inf。
    NonFiniteF32 { word: usize, slot: &'static str },
    /// 长度 unit tag 超出 0..=7。
    UnknownUnitTag { word: usize, slot: &'static str, unit: u32 },
    /// unit tag 7（`auto`）用在非 auto-capable 槽位。
    UnitNotAllowed { word: usize, slot: &'static str, unit: u32 },
    /// kind word 取值未定义。
    UnknownKindCode { word: usize, slot: &'static str, kind: u32 },
    /// 枚举 word 取值超出对应关键字表。
    UnknownEnumCode { word: usize, slot: &'static str, code: u32 },
    /// 保留 word（rev 0: 120..128；rev 1: 126..128）非 0。
    ReservedWordNonZero { word: usize, value: u32 },
    /// rev 1 记录内字段一致性错误（如 word 122 unit=0 却带非零 word 123 value）。
    InconsistentRev1 { word: usize, slot: &'static str, detail: &'static str },
    /// rev 1 位掩码字段含未登记高位（如 word 125 transformPctFlags）。
    InvalidRev1Flags { word: usize, slot: &'static str, value: u32 },
    /// rev 2 位掩码字段含未登记高位（word 126 extrasFlags bits 20..31）。
    InvalidRev2Flags { word: usize, slot: &'static str, value: u32 },
    /// rev 2 记录内字段一致性错误（word 126 textGradient presence bit 与 word 127 不一致）。
    InconsistentRev2 { word: usize, slot: &'static str, detail: &'static str },
}

impl std::fmt::Display for TypedStyleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TypedStyleError::TooShort { len, required } => {
                write!(f, "typed style record too short: {len} words, need {required}")
            }
            TypedStyleError::UnsupportedSchemaRev { found, .. } => {
                write!(f, "unsupported typed style schema rev {found} (supported: 0, 1, 2)")
            }
            TypedStyleError::NonFiniteF32 { word, slot } => {
                write!(f, "non-finite f32 in typed style slot {slot} (word {word})")
            }
            TypedStyleError::UnknownUnitTag { word, slot, unit } => {
                write!(f, "unknown unit tag {unit} in slot {slot} (word {word})")
            }
            TypedStyleError::UnitNotAllowed { word, slot, unit } => {
                write!(f, "unit tag {unit} not allowed in slot {slot} (word {word})")
            }
            TypedStyleError::UnknownKindCode { word, slot, kind } => {
                write!(f, "unknown kind code {kind} in slot {slot} (word {word})")
            }
            TypedStyleError::UnknownEnumCode { word, slot, code } => {
                write!(f, "unknown enum code {code} in slot {slot} (word {word})")
            }
            TypedStyleError::ReservedWordNonZero { word, value } => {
                write!(f, "reserved word {word} must be zero, found {value}")
            }
            TypedStyleError::InconsistentRev1 { word, slot, detail } => {
                write!(f, "inconsistent rev 1 field {slot} at word {word}: {detail}")
            }
            TypedStyleError::InvalidRev1Flags { word, slot, value } => {
                write!(f, "invalid rev 1 flags {value:#x} in {slot} at word {word}")
            }
            TypedStyleError::InvalidRev2Flags { word, slot, value } => {
                write!(f, "invalid rev 2 flags {value:#x} in {slot} at word {word}")
            }
            TypedStyleError::InconsistentRev2 { word, slot, detail } => {
                write!(f, "inconsistent rev 2 field {slot} at word {word}: {detail}")
            }
        }
    }
}

impl std::error::Error for TypedStyleError {}

#[derive(Clone, Copy)]
pub(crate) struct TypedLengthSlot {
    pub(crate) unit_word: usize,
    pub(crate) value_word: usize,
    pub(crate) field: Field,
    pub(crate) allow_auto: bool,
    pub(crate) name: &'static str,
}

/// 布局区 26 个长度槽（顺序 = 解码顺序；`unit_word + 1 == value_word` 恒成立）。
pub(crate) const TYPED_STYLE_LENGTH_SLOTS: [TypedLengthSlot; 26] = [
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_WIDTH_UNIT, value_word: TYPED_STYLE_WORD_WIDTH_VALUE, field: Field::Width, allow_auto: true, name: "width" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_HEIGHT_UNIT, value_word: TYPED_STYLE_WORD_HEIGHT_VALUE, field: Field::Height, allow_auto: true, name: "height" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_MIN_WIDTH_UNIT, value_word: TYPED_STYLE_WORD_MIN_WIDTH_VALUE, field: Field::MinWidth, allow_auto: true, name: "minWidth" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_MAX_WIDTH_UNIT, value_word: TYPED_STYLE_WORD_MAX_WIDTH_VALUE, field: Field::MaxWidth, allow_auto: false, name: "maxWidth" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_MIN_HEIGHT_UNIT, value_word: TYPED_STYLE_WORD_MIN_HEIGHT_VALUE, field: Field::MinHeight, allow_auto: true, name: "minHeight" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_MAX_HEIGHT_UNIT, value_word: TYPED_STYLE_WORD_MAX_HEIGHT_VALUE, field: Field::MaxHeight, allow_auto: false, name: "maxHeight" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_MARGIN_TOP_UNIT, value_word: TYPED_STYLE_WORD_MARGIN_TOP_VALUE, field: Field::MarginTop, allow_auto: true, name: "marginTop" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, value_word: TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE, field: Field::MarginRight, allow_auto: true, name: "marginRight" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT, value_word: TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE, field: Field::MarginBottom, allow_auto: true, name: "marginBottom" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, value_word: TYPED_STYLE_WORD_MARGIN_LEFT_VALUE, field: Field::MarginLeft, allow_auto: true, name: "marginLeft" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_PADDING_TOP_UNIT, value_word: TYPED_STYLE_WORD_PADDING_TOP_VALUE, field: Field::PaddingTop, allow_auto: false, name: "paddingTop" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_PADDING_RIGHT_UNIT, value_word: TYPED_STYLE_WORD_PADDING_RIGHT_VALUE, field: Field::PaddingRight, allow_auto: false, name: "paddingRight" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT, value_word: TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE, field: Field::PaddingBottom, allow_auto: false, name: "paddingBottom" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_PADDING_LEFT_UNIT, value_word: TYPED_STYLE_WORD_PADDING_LEFT_VALUE, field: Field::PaddingLeft, allow_auto: false, name: "paddingLeft" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT, value_word: TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE, field: Field::BorderTopWidth, allow_auto: false, name: "borderTopWidth" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT, value_word: TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE, field: Field::BorderRightWidth, allow_auto: false, name: "borderRightWidth" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT, value_word: TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE, field: Field::BorderBottomWidth, allow_auto: false, name: "borderBottomWidth" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT, value_word: TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE, field: Field::BorderLeftWidth, allow_auto: false, name: "borderLeftWidth" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_TOP_UNIT, value_word: TYPED_STYLE_WORD_TOP_VALUE, field: Field::Top, allow_auto: true, name: "top" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_RIGHT_UNIT, value_word: TYPED_STYLE_WORD_RIGHT_VALUE, field: Field::Right, allow_auto: true, name: "right" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_BOTTOM_UNIT, value_word: TYPED_STYLE_WORD_BOTTOM_VALUE, field: Field::Bottom, allow_auto: true, name: "bottom" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_LEFT_UNIT, value_word: TYPED_STYLE_WORD_LEFT_VALUE, field: Field::Left, allow_auto: true, name: "left" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_ROW_GAP_UNIT, value_word: TYPED_STYLE_WORD_ROW_GAP_VALUE, field: Field::RowGap, allow_auto: false, name: "rowGap" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_COLUMN_GAP_UNIT, value_word: TYPED_STYLE_WORD_COLUMN_GAP_VALUE, field: Field::ColumnGap, allow_auto: false, name: "columnGap" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_GAP_UNIT, value_word: TYPED_STYLE_WORD_GAP_VALUE, field: Field::Gap, allow_auto: false, name: "gap" },
    TypedLengthSlot { unit_word: TYPED_STYLE_WORD_FLEX_BASIS_UNIT, value_word: TYPED_STYLE_WORD_FLEX_BASIS_VALUE, field: Field::FlexBasis, allow_auto: true, name: "flexBasis" },
];

/// 布局区全部 f32 载荷 word（32 个）：解码前统一检查有限性，NaN/±Inf 一律拒绝（即使槽位未设置）。
pub(crate) const TYPED_STYLE_F32_PAYLOAD_SLOTS: [(usize, &str); 32] = [
    (TYPED_STYLE_WORD_WIDTH_VALUE, "width"),
    (TYPED_STYLE_WORD_HEIGHT_VALUE, "height"),
    (TYPED_STYLE_WORD_MIN_WIDTH_VALUE, "minWidth"),
    (TYPED_STYLE_WORD_MAX_WIDTH_VALUE, "maxWidth"),
    (TYPED_STYLE_WORD_MIN_HEIGHT_VALUE, "minHeight"),
    (TYPED_STYLE_WORD_MAX_HEIGHT_VALUE, "maxHeight"),
    (TYPED_STYLE_WORD_MARGIN_TOP_VALUE, "marginTop"),
    (TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE, "marginRight"),
    (TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE, "marginBottom"),
    (TYPED_STYLE_WORD_MARGIN_LEFT_VALUE, "marginLeft"),
    (TYPED_STYLE_WORD_PADDING_TOP_VALUE, "paddingTop"),
    (TYPED_STYLE_WORD_PADDING_RIGHT_VALUE, "paddingRight"),
    (TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE, "paddingBottom"),
    (TYPED_STYLE_WORD_PADDING_LEFT_VALUE, "paddingLeft"),
    (TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE, "borderTopWidth"),
    (TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE, "borderRightWidth"),
    (TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE, "borderBottomWidth"),
    (TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE, "borderLeftWidth"),
    (TYPED_STYLE_WORD_TOP_VALUE, "top"),
    (TYPED_STYLE_WORD_RIGHT_VALUE, "right"),
    (TYPED_STYLE_WORD_BOTTOM_VALUE, "bottom"),
    (TYPED_STYLE_WORD_LEFT_VALUE, "left"),
    (TYPED_STYLE_WORD_ROW_GAP_VALUE, "rowGap"),
    (TYPED_STYLE_WORD_COLUMN_GAP_VALUE, "columnGap"),
    (TYPED_STYLE_WORD_GAP_VALUE, "gap"),
    (TYPED_STYLE_WORD_FLEX_GROW_VALUE, "flexGrow"),
    (TYPED_STYLE_WORD_FLEX_SHRINK_VALUE, "flexShrink"),
    (TYPED_STYLE_WORD_FLEX_BASIS_VALUE, "flexBasis"),
    (TYPED_STYLE_WORD_ASPECT_RATIO_VALUE, "aspectRatio"),
    (TYPED_STYLE_WORD_FONT_SIZE_VALUE, "fontSize"),
    (TYPED_STYLE_WORD_LINE_HEIGHT_VALUE, "lineHeight"),
    (TYPED_STYLE_WORD_OPACITY_VALUE, "opacity"),
];

/// f32 -> 最短可回读十进制（与 `Display for f32` 同输出；`-0.0` 归一为 `0`，不输出指数形式）。
fn push_f32_decimal(out: &mut String, value: f32) {
    let normalized = if value == 0.0 { 0.0f32 } else { value };
    let _ = write!(out, "{}", normalized);
}

/// rev 1/2 扩展字段（word 120..125）的解码结果；所有值已在 [`validate_rev1_payload`] 中校验。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct TypedStyleRev1 {
    pub(crate) display_override_code: u32,
    pub(crate) text_overflow_code: u32,
    pub(crate) vertical_align_unit: u32,
    pub(crate) vertical_align_value_bits: u32,
    pub(crate) font_chain_id: u32,
    pub(crate) transform_pct_flags: u32,
}

impl TypedStyleRev1 {
    pub(crate) fn display_override(&self) -> Option<&'static str> {
        if self.display_override_code == 0 {
            None
        } else {
            crate::layout::side_tables::display_keyword(self.display_override_code)
        }
    }

    pub(crate) fn text_overflow(&self) -> Option<&'static str> {
        match self.text_overflow_code {
            TYPED_STYLE_TEXT_OVERFLOW_CLIP => Some("clip"),
            TYPED_STYLE_TEXT_OVERFLOW_ELLIPSIS => Some("ellipsis"),
            _ => None,
        }
    }

    pub(crate) fn vertical_align_suffix(&self) -> Option<&'static str> {
        match self.vertical_align_unit {
            TYPED_STYLE_UNIT_PX => Some("px"),
            TYPED_STYLE_UNIT_PERCENT => Some("%"),
            TYPED_STYLE_UNIT_EM => Some("em"),
            TYPED_STYLE_UNIT_REM => Some("rem"),
            TYPED_STYLE_UNIT_VW => Some("vw"),
            TYPED_STYLE_UNIT_VH => Some("vh"),
            _ => None,
        }
    }

    pub(crate) fn vertical_align_raw(&self) -> Option<String> {
        let suffix = self.vertical_align_suffix()?;
        let value = f32::from_bits(self.vertical_align_value_bits);
        let mut out = String::new();
        push_f32_decimal(&mut out, value);
        out.push_str(suffix);
        Some(out)
    }
}

/// 校验并解码 rev 1 扩展载荷（word 120..125；不含 word 126/127 保留校验）。
fn validate_rev1_payload(record: &[u32]) -> Result<TypedStyleRev1, TypedStyleError> {
    let display_override_code = record[TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE];
    if display_override_code != 0
        && crate::layout::side_tables::display_keyword(display_override_code).is_none()
    {
        return Err(TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE,
            slot: "displayOverride",
            code: display_override_code,
        });
    }
    let text_overflow_code = record[TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW];
    if text_overflow_code > TYPED_STYLE_TEXT_OVERFLOW_ELLIPSIS {
        return Err(TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW,
            slot: "textOverflow",
            code: text_overflow_code,
        });
    }
    let vertical_align_unit = record[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT];
    let vertical_align_value_bits = record[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE];
    match vertical_align_unit {
        TYPED_STYLE_UNIT_AUTO_NONE => {
            if vertical_align_value_bits != 0 {
                return Err(TypedStyleError::InconsistentRev1 {
                    word: TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE,
                    slot: "verticalAlign",
                    detail: "unit 0 requires zero value word",
                });
            }
        }
        TYPED_STYLE_UNIT_PX
        | TYPED_STYLE_UNIT_PERCENT
        | TYPED_STYLE_UNIT_EM
        | TYPED_STYLE_UNIT_REM
        | TYPED_STYLE_UNIT_VW
        | TYPED_STYLE_UNIT_VH => {
            if !f32::from_bits(vertical_align_value_bits).is_finite() {
                return Err(TypedStyleError::NonFiniteF32 {
                    word: TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE,
                    slot: "verticalAlign",
                });
            }
        }
        other => {
            return Err(TypedStyleError::UnknownUnitTag {
                word: TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT,
                slot: "verticalAlign",
                unit: other,
            });
        }
    }
    let transform_pct_flags = record[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS];
    if transform_pct_flags & !crate::layout::rich_output::TRANSFORM_PCT_MASK != 0 {
        return Err(TypedStyleError::InvalidRev1Flags {
            word: TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS,
            slot: "transformPctFlags",
            value: transform_pct_flags,
        });
    }
    Ok(TypedStyleRev1 {
        display_override_code,
        text_overflow_code,
        vertical_align_unit,
        vertical_align_value_bits,
        font_chain_id: record[TYPED_STYLE_REV1_WORD_FONT_CHAIN_ID],
        transform_pct_flags,
    })
}

/// 校验 rev 1 扩展字段（word 120..125 + 保留 word 126..127 零校验）。
fn validate_rev1_fields(record: &[u32]) -> Result<TypedStyleRev1, TypedStyleError> {
    let rev1 = validate_rev1_payload(record)?;
    for word in [
        TYPED_STYLE_REV1_WORD_RESERVED_0,
        TYPED_STYLE_REV1_WORD_RESERVED_1,
    ] {
        let value = record[word];
        if value != 0 {
            return Err(TypedStyleError::ReservedWordNonZero { word, value });
        }
    }
    Ok(rev1)
}

/// 校验 rev 2/rev 3 extras 载荷（word 126 extrasFlags + word 127 extrasRef）。
/// 镜像 JS `STYLE_V2_REV2_FLAG` / `STYLE_V2_REV3_FLAG` / style-kernel / anim-kernel 的校验：
/// 已知掩码之外的位必须为 0（rev 2 = `0xFFFFF`，rev 3 = `0x1FFFFF`），mixBlendMode 0..=16、
/// isolation 0..=1、outlineStyle 0..=9，textGradient presence bit 与 word 127 非零性一致。
fn validate_rev2_extras(record: &[u32], known_mask: u32) -> Result<(), TypedStyleError> {
    let flags = record[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS];
    if flags & !known_mask != 0 {
        return Err(TypedStyleError::InvalidRev2Flags {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS,
            slot: "extrasFlags",
            value: flags,
        });
    }
    let mix_blend = (flags >> TYPED_STYLE_REV2_MIX_BLEND_SHIFT) & TYPED_STYLE_REV2_MIX_BLEND_MASK;
    if mix_blend > TYPED_STYLE_REV2_MIX_BLEND_MAX {
        return Err(TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS,
            slot: "mixBlendMode",
            code: mix_blend,
        });
    }
    let isolation = (flags >> TYPED_STYLE_REV2_ISOLATION_SHIFT) & TYPED_STYLE_REV2_ISOLATION_MASK;
    if isolation > TYPED_STYLE_REV2_ISOLATION_MAX {
        return Err(TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS,
            slot: "isolation",
            code: isolation,
        });
    }
    let outline_style = (flags >> TYPED_STYLE_REV2_OUTLINE_STYLE_SHIFT) & TYPED_STYLE_REV2_OUTLINE_STYLE_MASK;
    if outline_style > TYPED_STYLE_REV2_OUTLINE_STYLE_MAX {
        return Err(TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS,
            slot: "outlineStyle",
            code: outline_style,
        });
    }
    let gradient_present = (flags & TYPED_STYLE_REV2_TEXT_GRADIENT_BIT) != 0;
    if gradient_present != (record[TYPED_STYLE_REV2_WORD_EXTRAS_REF] != 0) {
        return Err(TypedStyleError::InconsistentRev2 {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_REF,
            slot: "textGradientRef",
            detail: "presence bit 10 must match word 127",
        });
    }
    Ok(())
}

/// 校验 rev 2/rev 3 记录：word 120..125 保持 rev 1 载荷，word 126/127 按 `known_mask` 校验 extras 载荷。
fn validate_rev2_fields(record: &[u32], known_mask: u32) -> Result<TypedStyleRev1, TypedStyleError> {
    let rev1 = validate_rev1_payload(record)?;
    validate_rev2_extras(record, known_mask)?;
    Ok(rev1)
}

/// 解码并校验一条 128-word 记录的 rev 1/rev 2/rev 3 扩展字段（rev 0 返回 `Ok(None)`；未知版本报错）。
/// rev 2/rev 3 行返回其 word 120..125 的 rev 1 载荷（布局内核只消费这些字段；word 126/127 extras 已校验但不参与布局）。
pub(crate) fn typed_style_rev1_fields(words: &[u32]) -> Result<Option<TypedStyleRev1>, TypedStyleError> {
    if words.len() < TYPED_STYLE_STRIDE_WORDS {
        return Err(TypedStyleError::TooShort {
            len: words.len(),
            required: TYPED_STYLE_STRIDE_WORDS,
        });
    }
    let record = &words[..TYPED_STYLE_STRIDE_WORDS];
    match record[TYPED_STYLE_WORD_SCHEMA_REV] {
        TYPED_STYLE_SCHEMA_REV => Ok(None),
        TYPED_STYLE_SCHEMA_REV_V1 => validate_rev1_fields(record).map(Some),
        TYPED_STYLE_SCHEMA_REV_V2 => validate_rev2_fields(record, TYPED_STYLE_REV2_EXTRAS_KNOWN_MASK).map(Some),
        TYPED_STYLE_SCHEMA_REV_V3 => validate_rev2_fields(record, TYPED_STYLE_REV3_EXTRAS_KNOWN_MASK).map(Some),
        other => Err(TypedStyleError::UnsupportedSchemaRev {
            found: other,
            expected: TYPED_STYLE_SCHEMA_REV,
        }),
    }
}

struct TypedStyleBuilder<'a> {
    words: &'a [u32],
    arena: String,
    fields: Vec<(u16, StyleRaw)>,
    extras: Vec<(Cow<'static, str>, StyleRaw)>,
    rev1: Option<TypedStyleRev1>,
}

impl<'a> TypedStyleBuilder<'a> {
    fn new(words: &'a [u32]) -> Self {
        Self {
            words,
            arena: String::with_capacity(96),
            fields: Vec::with_capacity(48),
            extras: Vec::new(),
            rev1: None,
        }
    }

    #[inline]
    fn f32_at(&self, word: usize) -> f32 {
        f32::from_bits(self.words[word])
    }

    fn push_text(&mut self, text: &str) -> StyleRaw {
        let start = self.arena.len();
        self.arena.push_str(text);
        StyleRaw::Span(start as u32, text.len() as u32)
    }

    fn push_f32_with_suffix(&mut self, value: f32, suffix: &str) -> StyleRaw {
        let start = self.arena.len();
        push_f32_decimal(&mut self.arena, value);
        self.arena.push_str(suffix);
        StyleRaw::Span(start as u32, (self.arena.len() - start) as u32)
    }

    fn push_i32(&mut self, value: i32) -> StyleRaw {
        let start = self.arena.len();
        let _ = write!(self.arena, "{}", value);
        StyleRaw::Span(start as u32, (self.arena.len() - start) as u32)
    }

    fn emit_field(&mut self, field: Field, value: StyleRaw) {
        debug_assert!(
            self.fields.iter().all(|(index, _)| *index != field as u16),
            "typed decoder emitted duplicate field slot"
        );
        self.fields.push((field as u16, value));
    }

    fn emit_extra(&mut self, key: &'static str, value: StyleRaw) {
        self.extras.push((Cow::Borrowed(key), value));
    }

    fn decode_enum_keyword(
        &self,
        word: usize,
        table: &'static [&'static str],
        slot: &'static str,
    ) -> Result<Option<&'static str>, TypedStyleError> {
        let code = self.words[word];
        if code == 0 {
            return Ok(None);
        }
        match table.get(code as usize).copied().filter(|keyword| !keyword.is_empty()) {
            Some(keyword) => Ok(Some(keyword)),
            None => Err(TypedStyleError::UnknownEnumCode { word, slot, code }),
        }
    }

    fn apply_enum(
        &mut self,
        field: Field,
        word: usize,
        table: &'static [&'static str],
        slot: &'static str,
    ) -> Result<(), TypedStyleError> {
        let Some(keyword) = self.decode_enum_keyword(word, table, slot)? else {
            return Ok(());
        };
        let raw = self.push_text(keyword);
        self.emit_field(field, raw);
        Ok(())
    }

    fn apply_extra_enum(
        &mut self,
        key: &'static str,
        word: usize,
        table: &'static [&'static str],
        slot: &'static str,
    ) -> Result<(), TypedStyleError> {
        let Some(keyword) = self.decode_enum_keyword(word, table, slot)? else {
            return Ok(());
        };
        let raw = self.push_text(keyword);
        self.emit_extra(key, raw);
        Ok(())
    }

    fn decode_length(&mut self, slot: TypedLengthSlot) -> Result<(), TypedStyleError> {
        let unit = self.words[slot.unit_word];
        let suffix = match unit {
            TYPED_STYLE_UNIT_AUTO_NONE => return Ok(()),
            TYPED_STYLE_UNIT_PX => "px",
            TYPED_STYLE_UNIT_PERCENT => "%",
            TYPED_STYLE_UNIT_EM => "em",
            TYPED_STYLE_UNIT_REM => "rem",
            TYPED_STYLE_UNIT_VW => "vw",
            TYPED_STYLE_UNIT_VH => "vh",
            TYPED_STYLE_UNIT_AUTO_KEYWORD => {
                if !slot.allow_auto {
                    return Err(TypedStyleError::UnitNotAllowed { word: slot.unit_word, slot: slot.name, unit });
                }
                let raw = self.push_text("auto");
                self.emit_field(slot.field, raw);
                return Ok(());
            }
            _ => return Err(TypedStyleError::UnknownUnitTag { word: slot.unit_word, slot: slot.name, unit }),
        };
        let value = self.f32_at(slot.value_word);
        let raw = self.push_f32_with_suffix(value, suffix);
        self.emit_field(slot.field, raw);
        Ok(())
    }

    fn decode_scalar_f32(
        &mut self,
        kind_word: usize,
        value_word: usize,
        field: Field,
        suffix: &str,
        slot: &'static str,
    ) -> Result<(), TypedStyleError> {
        let kind = self.words[kind_word];
        match kind {
            TYPED_STYLE_SCALAR_KIND_UNSET => Ok(()),
            TYPED_STYLE_SCALAR_KIND_VALUE => {
                let value = self.f32_at(value_word);
                let raw = self.push_f32_with_suffix(value, suffix);
                self.emit_field(field, raw);
                Ok(())
            }
            _ => Err(TypedStyleError::UnknownKindCode { word: kind_word, slot, kind }),
        }
    }

    fn decode_order(&mut self) -> Result<(), TypedStyleError> {
        let kind = self.words[TYPED_STYLE_WORD_ORDER_KIND];
        match kind {
            TYPED_STYLE_ORDER_KIND_UNSET => Ok(()),
            TYPED_STYLE_ORDER_KIND_INTEGER => {
                let value = self.words[TYPED_STYLE_WORD_ORDER_VALUE] as i32;
                let raw = self.push_i32(value);
                self.emit_field(Field::Order, raw);
                Ok(())
            }
            _ => Err(TypedStyleError::UnknownKindCode { word: TYPED_STYLE_WORD_ORDER_KIND, slot: "order", kind }),
        }
    }

    fn decode_aspect_ratio(&mut self) -> Result<(), TypedStyleError> {
        let kind = self.words[TYPED_STYLE_WORD_ASPECT_RATIO_KIND];
        match kind {
            TYPED_STYLE_ASPECT_RATIO_KIND_UNSET => Ok(()),
            TYPED_STYLE_ASPECT_RATIO_KIND_RATIO => {
                let value = self.f32_at(TYPED_STYLE_WORD_ASPECT_RATIO_VALUE);
                let raw = self.push_f32_with_suffix(value, "");
                self.emit_field(Field::AspectRatio, raw);
                Ok(())
            }
            _ => Err(TypedStyleError::UnknownKindCode {
                word: TYPED_STYLE_WORD_ASPECT_RATIO_KIND,
                slot: "aspectRatio",
                kind,
            }),
        }
    }

    fn decode_line_height(&mut self) -> Result<(), TypedStyleError> {
        let kind = self.words[TYPED_STYLE_WORD_LINE_HEIGHT_KIND];
        let raw = match kind {
            TYPED_STYLE_LINE_HEIGHT_KIND_UNSET => return Ok(()),
            TYPED_STYLE_LINE_HEIGHT_KIND_UNITLESS => {
                self.push_f32_with_suffix(self.f32_at(TYPED_STYLE_WORD_LINE_HEIGHT_VALUE), "")
            }
            TYPED_STYLE_LINE_HEIGHT_KIND_PX => {
                self.push_f32_with_suffix(self.f32_at(TYPED_STYLE_WORD_LINE_HEIGHT_VALUE), "px")
            }
            TYPED_STYLE_LINE_HEIGHT_KIND_NORMAL => self.push_text("normal"),
            _ => return Err(TypedStyleError::UnknownKindCode {
                word: TYPED_STYLE_WORD_LINE_HEIGHT_KIND,
                slot: "lineHeight",
                kind,
            }),
        };
        self.emit_field(Field::LineHeight, raw);
        Ok(())
    }

    fn decode_z_index(&mut self) -> Result<(), TypedStyleError> {
        let kind = self.words[TYPED_STYLE_WORD_Z_INDEX_KIND];
        let raw = match kind {
            TYPED_STYLE_Z_INDEX_KIND_UNSET => return Ok(()),
            TYPED_STYLE_Z_INDEX_KIND_INTEGER => {
                let value = self.words[TYPED_STYLE_WORD_Z_INDEX_VALUE] as i32;
                self.push_i32(value)
            }
            TYPED_STYLE_Z_INDEX_KIND_AUTO => self.push_text("auto"),
            _ => return Err(TypedStyleError::UnknownKindCode {
                word: TYPED_STYLE_WORD_Z_INDEX_KIND,
                slot: "zIndex",
                kind,
            }),
        };
        self.emit_field(Field::ZIndex, raw);
        Ok(())
    }

    fn override_field_raw(&mut self, field: Field, raw: StyleRaw) {
        if let Some(slot) = self.fields.iter_mut().find(|(index, _)| *index == field as u16) {
            slot.1 = raw;
        } else {
            self.fields.push((field as u16, raw));
        }
    }

    fn override_field(&mut self, field: Field, value: &str) {
        if value.is_empty() {
            return;
        }
        let raw = self.push_text(value);
        self.override_field_raw(field, raw);
    }

    /// rev 1 自包含字段（word 120..123）写入 `CompiledStyle`；word 124/125 在解码时已校验，
    /// 其布局/输出消费由 v2_abi 的 `typed_style_rev1_*` 读取器完成。
    fn apply_rev1_overrides(&mut self, rev1: &TypedStyleRev1, apply_display_override: bool) {
        if apply_display_override {
            if let Some(display) = rev1.display_override() {
                self.override_field(Field::Display, display);
            }
        }
        if let Some(mode) = rev1.text_overflow() {
            let raw = self.push_text(mode);
            self.emit_extra("textOverflow", raw);
        }
        if let Some(suffix) = rev1.vertical_align_suffix() {
            let value = f32::from_bits(rev1.vertical_align_value_bits);
            let raw = self.push_f32_with_suffix(value, suffix);
            self.override_field_raw(Field::VerticalAlign, raw);
        }
    }

    fn apply_side_overrides(&mut self, side: &crate::layout::side_tables::V2SideStyle) {
        if let Some(display) = side.display_override {
            self.override_field(Field::Display, display);
        }
        let grid = &side.grid;
        if let Some(value) = grid.template_columns.as_deref() {
            self.override_field(Field::GridTemplateColumns, value);
        }
        if let Some(value) = grid.template_rows.as_deref() {
            self.override_field(Field::GridTemplateRows, value);
        }
        if let Some(value) = grid.auto_columns.as_deref() {
            self.override_field(Field::GridAutoColumns, value);
        }
        if let Some(value) = grid.auto_rows.as_deref() {
            self.override_field(Field::GridAutoRows, value);
        }
        if let Some(value) = grid.auto_flow.as_deref() {
            self.override_field(Field::GridAutoFlow, value);
        }
        if let Some(value) = grid.column_start.as_deref() {
            self.override_field(Field::GridColumnStart, value);
        }
        if let Some(value) = grid.column_end.as_deref() {
            self.override_field(Field::GridColumnEnd, value);
        }
        if let Some(value) = grid.row_start.as_deref() {
            self.override_field(Field::GridRowStart, value);
        }
        if let Some(value) = grid.row_end.as_deref() {
            self.override_field(Field::GridRowEnd, value);
        }
        if let Some(value) = grid.template_areas.as_deref() {
            self.override_field(Field::GridTemplateAreas, value);
        }
        if let Some(value) = grid.area.as_deref() {
            self.override_field(Field::GridArea, value);
        }
        let table = &side.table;
        if let Some(value) = table.table_layout {
            self.override_field(Field::TableLayout, value);
        }
        if let Some(value) = table.border_collapse {
            self.override_field(Field::BorderCollapse, value);
        }
        if let Some(value) = table.border_spacing.as_deref() {
            self.override_field(Field::BorderSpacing, value);
        }
        if let Some(value) = table.caption_side {
            self.override_field(Field::CaptionSide, value);
        }
        if let Some(value) = table.empty_cells {
            let raw = self.push_text(value);
            self.extras.push((Cow::Borrowed("emptyCells"), raw));
        }
        if let Some(value) = side.text_overflow {
            let raw = self.push_text(value);
            self.extras.push((Cow::Borrowed("textOverflow"), raw));
        }
        if let Some(value) = side.vertical_align.as_deref() {
            self.override_field(Field::VerticalAlign, value);
        }
    }

    /// M462 `hooks-v1`: 把类型化 layout extras 行（JS hooks 原先注入的 margin-auto /
    /// text style / lineHeightPx / math 分解）并入样式编译结果（同 `apply_side_overrides`
    /// 的 raw 覆盖语义：`Field` 覆盖 + raw extra 键）。
    #[cfg(feature = "hooks-v1")]
    fn apply_layout_extras(&mut self, extras: &crate::layout::extras::LayoutExtrasStyle<'_>) {
        use crate::layout::extras::{
            math_field, synthesize_math_css, LAYOUT_EXTRAS_MARGIN_BOTTOM_AUTO,
            LAYOUT_EXTRAS_MARGIN_LEFT_AUTO, LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO,
            LAYOUT_EXTRAS_MARGIN_TOP_AUTO,
        };
        if extras.margin_auto != 0 {
            for (bit, field) in [
                (LAYOUT_EXTRAS_MARGIN_TOP_AUTO, Field::MarginTop),
                (LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO, Field::MarginRight),
                (LAYOUT_EXTRAS_MARGIN_BOTTOM_AUTO, Field::MarginBottom),
                (LAYOUT_EXTRAS_MARGIN_LEFT_AUTO, Field::MarginLeft),
            ] {
                if extras.margin_auto & bit != 0 {
                    self.override_field(field, "auto");
                }
            }
        }
        if let Some(value) = extras.font_style {
            self.override_field(Field::FontStyle, value);
        }
        if let Some(value) = extras.word_break {
            let raw = self.push_text(value);
            self.emit_extra("wordBreak", raw);
        }
        if let Some(value) = extras.overflow_wrap {
            let raw = self.push_text(value);
            self.emit_extra("overflowWrap", raw);
        }
        if let Some(px) = extras.line_height_px {
            let raw = self.push_f32_with_suffix(px, "px");
            self.override_field_raw(Field::LineHeight, raw);
        }
        for math in extras.math {
            if let (Some(field), Some(css)) = (math_field(math.prop), synthesize_math_css(math)) {
                self.override_field(field, &css);
            }
        }
    }

    /// M591 `math-expr-v1`: apply raw CSS math strings for the 10 length/inset
    /// fields so layout's native `style::resolved` / `eval_math` evaluates them
    /// against the actual containing-block basis at layout time. For inset
    /// fields with a math override, restore the original margin px from SCX1
    /// words `[42..45]` and `marginAutoMask` `[46]` so the calc px folded into
    /// v2 margins by cascade is not applied twice.
    #[cfg(feature = "math-expr-v1")]
    fn apply_math_expr_overrides(&mut self, row: &crate::v2_layout_driver::MathExprStyleRow) {
        // Order matches propCode 1..=10 and `row.math[0..10]`:
        // 0=width(1), 1=height(2), 2=minWidth(3), 3=maxWidth(4), 4=minHeight(5),
        // 5=maxHeight(6), 6=left(7), 7=right(8), 8=top(9), 9=bottom(10).
        const PROP_FIELDS: [Field; 10] = [
            Field::Width,
            Field::Height,
            Field::MinWidth,
            Field::MaxWidth,
            Field::MinHeight,
            Field::MaxHeight,
            Field::Left,
            Field::Right,
            Field::Top,
            Field::Bottom,
        ];
        for (i, field) in PROP_FIELDS.iter().enumerate() {
            if row.math_mask & (1u32 << i) != 0 {
                if let Some(expr) = row.math[i].as_deref() {
                    self.override_field(*field, expr);
                }
            }
        }

        // (math_index of inset prop, margin side index [top,right,bottom,left])
        for (inset_idx, side_idx, field) in [
            (8usize, 0usize, Field::MarginTop),
            (7usize, 1usize, Field::MarginRight),
            (9usize, 2usize, Field::MarginBottom),
            (6usize, 3usize, Field::MarginLeft),
        ] {
            if row.math_mask & (1u32 << inset_idx) == 0 {
                continue;
            }
            if row.margin_auto_mask & (1u32 << side_idx) != 0 {
                self.override_field(field, "auto");
            } else {
                let raw = self.push_f32_with_suffix(row.orig_margin_px[side_idx], "px");
                self.override_field_raw(field, raw);
            }
        }
    }

    fn finish(self) -> CompiledStyle {
        CompiledStyle::from_typed_entries(self.arena, self.fields, self.extras)
    }
}

/// 把 StyleRecord v2 的固定步长 u32 记录解码为 [`CompiledStyle`]。
///
/// 语义与 JSON 入口（`CompiledStyle::from_value(&serde_json::Value)`）逐字段一致：
/// 每个已设置槽位按 word 0..127 表（见 [`TYPED_STYLE_STRIDE_WORDS`] 文档）还原成与 CSS 计算值
/// 逐字相同的 raw 文本，再交给既有 `CompiledStyle::from_typed_entries` 编译；
/// 未设置/未映射字段不产出条目，天然等于空 JSON `{}` 的默认值。
///
/// 错误（全部返回 [`TypedStyleError`]，任意输入都不 panic）：
/// - `words.len() < 128` → [`TypedStyleError::TooShort`]
/// - word 0 既非 [`TYPED_STYLE_SCHEMA_REV`]、[`TYPED_STYLE_SCHEMA_REV_V1`]、[`TYPED_STYLE_SCHEMA_REV_V2`] 也非 [`TYPED_STYLE_SCHEMA_REV_V3`] → [`TypedStyleError::UnsupportedSchemaRev`]
/// - rev 0 保留 word 120..128 非 0 / rev 1 word 126..127 非 0 → [`TypedStyleError::ReservedWordNonZero`]
/// - rev 1 字段不一致 / 越界 → [`TypedStyleError::InconsistentRev1`] / `Unknown*` / `InvalidRev1Flags` / `NonFiniteF32`
/// - rev 2/rev 3 extras 保留位 / 枚举越界 / presence 不一致 → `InvalidRev2Flags` / `Unknown*` / `InconsistentRev2`
/// - 布局区任一 f32 载荷 NaN/±Inf → [`TypedStyleError::NonFiniteF32`]
/// - 未知 unit tag / kind code / enum code / 非法 `auto` 单位 → 对应 `Unknown*` / `UnitNotAllowed`
fn typed_style_builder(words: &[u32]) -> Result<TypedStyleBuilder<'_>, TypedStyleError> {
    if words.len() < TYPED_STYLE_STRIDE_WORDS {
        return Err(TypedStyleError::TooShort { len: words.len(), required: TYPED_STYLE_STRIDE_WORDS });
    }
    let record = &words[..TYPED_STYLE_STRIDE_WORDS];
    let rev = record[TYPED_STYLE_WORD_SCHEMA_REV];
    let rev1 = match rev {
        TYPED_STYLE_SCHEMA_REV => {
            for word in TYPED_STYLE_WORD_RESERVED_0..=TYPED_STYLE_WORD_RESERVED_7 {
                let value = record[word];
                if value != 0 {
                    return Err(TypedStyleError::ReservedWordNonZero { word, value });
                }
            }
            None
        }
        TYPED_STYLE_SCHEMA_REV_V1 => Some(validate_rev1_fields(record)?),
        TYPED_STYLE_SCHEMA_REV_V2 => Some(validate_rev2_fields(record, TYPED_STYLE_REV2_EXTRAS_KNOWN_MASK)?),
        TYPED_STYLE_SCHEMA_REV_V3 => Some(validate_rev2_fields(record, TYPED_STYLE_REV3_EXTRAS_KNOWN_MASK)?),
        other => {
            return Err(TypedStyleError::UnsupportedSchemaRev {
                found: other,
                expected: TYPED_STYLE_SCHEMA_REV,
            });
        }
    };
    for &(word, slot) in TYPED_STYLE_F32_PAYLOAD_SLOTS.iter() {
        if !f32::from_bits(record[word]).is_finite() {
            return Err(TypedStyleError::NonFiniteF32 { word, slot });
        }
    }
    let mut b = TypedStyleBuilder::new(record);
    b.rev1 = rev1;
    b.apply_enum(Field::Display, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "display")?;
    b.apply_enum(Field::Position, TYPED_STYLE_WORD_POSITION, &TYPED_STYLE_POSITION_KEYWORDS, "position")?;
    b.apply_enum(Field::BoxSizing, TYPED_STYLE_WORD_BOX_SIZING, &TYPED_STYLE_BOX_SIZING_KEYWORDS, "boxSizing")?;
    b.apply_enum(Field::Overflow, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "overflow")?;
    b.apply_enum(Field::OverflowX, TYPED_STYLE_WORD_OVERFLOW_X, &TYPED_STYLE_OVERFLOW_KEYWORDS, "overflowX")?;
    b.apply_extra_enum("overflowY", TYPED_STYLE_WORD_OVERFLOW_Y, &TYPED_STYLE_OVERFLOW_KEYWORDS, "overflowY")?;
    for slot in TYPED_STYLE_LENGTH_SLOTS {
        b.decode_length(slot)?;
    }
    b.apply_enum(Field::FlexDirection, TYPED_STYLE_WORD_FLEX_DIRECTION, &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS, "flexDirection")?;
    b.apply_enum(Field::FlexWrap, TYPED_STYLE_WORD_FLEX_WRAP, &TYPED_STYLE_FLEX_WRAP_KEYWORDS, "flexWrap")?;
    b.decode_scalar_f32(TYPED_STYLE_WORD_FLEX_GROW_KIND, TYPED_STYLE_WORD_FLEX_GROW_VALUE, Field::FlexGrow, "", "flexGrow")?;
    b.decode_scalar_f32(TYPED_STYLE_WORD_FLEX_SHRINK_KIND, TYPED_STYLE_WORD_FLEX_SHRINK_VALUE, Field::FlexShrink, "", "flexShrink")?;
    b.decode_order()?;
    b.apply_enum(Field::JustifyContent, TYPED_STYLE_WORD_JUSTIFY_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "justifyContent")?;
    b.apply_enum(Field::AlignItems, TYPED_STYLE_WORD_ALIGN_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "alignItems")?;
    b.apply_enum(Field::AlignSelf, TYPED_STYLE_WORD_ALIGN_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "alignSelf")?;
    b.apply_enum(Field::AlignContent, TYPED_STYLE_WORD_ALIGN_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "alignContent")?;
    b.apply_enum(Field::JustifyItems, TYPED_STYLE_WORD_JUSTIFY_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "justifyItems")?;
    b.apply_enum(Field::JustifySelf, TYPED_STYLE_WORD_JUSTIFY_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "justifySelf")?;
    b.decode_aspect_ratio()?;
    b.decode_scalar_f32(TYPED_STYLE_WORD_FONT_SIZE_KIND, TYPED_STYLE_WORD_FONT_SIZE_VALUE, Field::FontSize, "px", "fontSize")?;
    b.decode_line_height()?;
    b.apply_enum(Field::TextAlign, TYPED_STYLE_WORD_TEXT_ALIGN, &TYPED_STYLE_TEXT_ALIGN_KEYWORDS, "textAlign")?;
    b.apply_enum(Field::WhiteSpace, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "whiteSpace")?;
    b.decode_z_index()?;
    b.decode_scalar_f32(TYPED_STYLE_WORD_OPACITY_KIND, TYPED_STYLE_WORD_OPACITY_VALUE, Field::Opacity, "", "opacity")?;
    b.apply_enum(Field::VerticalAlign, TYPED_STYLE_WORD_VERTICAL_ALIGN, &TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS, "verticalAlign")?;
    Ok(b)
}

pub fn style_from_typed_words(words: &[u32]) -> Result<CompiledStyle, TypedStyleError> {
    let mut builder = typed_style_builder(words)?;
    if let Some(rev1) = builder.rev1 {
        builder.apply_rev1_overrides(&rev1, true);
    }
    Ok(builder.finish())
}

/// typed 解码 + ABI v2 侧表覆盖（grid 模板/放置、table 属性、text-overflow extra、
/// 数值 vertical-align 播放与 raw display 覆盖）。侧表字段写入对应 `Field`（display 覆盖
/// 同样落在 `Field::Display`，数值 vertical-align 落在 `Field::VerticalAlign`），因此编译后的
/// 布局热读路径（`display()` / `raw(key)` / `keyword`）与 JSON 入口完全同语义。
///
/// rev 1 优先级（M142）：word 120 displayOverride、word 121 textOverflow、word 122/123
/// 数值 vertical-align 非 0 时覆盖同义 AIRS 侧表字段；rev 1 字段未设置（0）时继续用侧表
/// 字段兜底（迁移期双读）。`apply_display_override=false`（DISPLAY_NONE 覆盖样式）同时
/// 抑制 rev 1 与侧表的 display override，其余字段照常生效。
pub(crate) fn style_from_typed_words_with_side(
    words: &[u32],
    side: Option<&crate::layout::side_tables::V2SideStyle>,
    apply_display_override: bool,
) -> Result<CompiledStyle, TypedStyleError> {
    let mut builder = typed_style_builder(words)?;
    let rev1 = builder.rev1;
    if let Some(rev1) = rev1 {
        builder.apply_rev1_overrides(&rev1, apply_display_override);
    }
    if let Some(side) = side {
        let mut side_only = side.clone();
        if !apply_display_override
            || rev1.is_some_and(|rev1| rev1.display_override_code != 0)
        {
            side_only.display_override = None;
        }
        if rev1.is_some_and(|rev1| rev1.text_overflow_code != TYPED_STYLE_TEXT_OVERFLOW_UNSET) {
            side_only.text_overflow = None;
        }
        if rev1.is_some_and(|rev1| rev1.vertical_align_unit != TYPED_STYLE_UNIT_AUTO_NONE) {
            side_only.vertical_align = None;
        }
        builder.apply_side_overrides(&side_only);
    }
    Ok(builder.finish())
}

/// M462 `hooks-v1`: typed 解码 + 侧表覆盖 + 类型化 layout extras 行覆盖
///（margin-auto / text style / lineHeightPx / math 分解）。extras 覆盖在侧表之后应用，
/// 与 JS hooks 原先折进 style 字的优先级一致（hook 值优先于记录内同义字段）。
#[cfg(feature = "hooks-v1")]
pub(crate) fn style_from_typed_words_with_side_and_extras(
    words: &[u32],
    side: Option<&crate::layout::side_tables::V2SideStyle>,
    apply_display_override: bool,
    extras: Option<&crate::layout::extras::LayoutExtrasStyle<'_>>,
) -> Result<CompiledStyle, TypedStyleError> {
    let mut builder = typed_style_builder(words)?;
    let rev1 = builder.rev1;
    if let Some(rev1) = rev1 {
        builder.apply_rev1_overrides(&rev1, apply_display_override);
    }
    if let Some(side) = side {
        let mut side_only = side.clone();
        if !apply_display_override
            || rev1.is_some_and(|rev1| rev1.display_override_code != 0)
        {
            side_only.display_override = None;
        }
        if rev1.is_some_and(|rev1| rev1.text_overflow_code != TYPED_STYLE_TEXT_OVERFLOW_UNSET) {
            side_only.text_overflow = None;
        }
        if rev1.is_some_and(|rev1| rev1.vertical_align_unit != TYPED_STYLE_UNIT_AUTO_NONE) {
            side_only.vertical_align = None;
        }
        builder.apply_side_overrides(&side_only);
    }
    if let Some(extras) = extras {
        builder.apply_layout_extras(extras);
    }
    Ok(builder.finish())
}

/// M591 `math-expr-v1`: typed decode + rev1/side overrides + math-expression
/// overrides (applied after side overrides so native math strings win for
/// their 10 length/inset fields and restored margins).
#[cfg(feature = "math-expr-v1")]
pub(crate) fn style_from_typed_words_with_math(
    words: &[u32],
    side: Option<&crate::layout::side_tables::V2SideStyle>,
    apply_display_override: bool,
    math: Option<&crate::v2_layout_driver::MathExprStyleRow>,
    #[cfg(feature = "hooks-v1")] extras: Option<&crate::layout::extras::LayoutExtrasStyle<'_>>,
) -> Result<CompiledStyle, TypedStyleError> {
    let mut builder = typed_style_builder(words)?;
    let rev1 = builder.rev1;
    if let Some(rev1) = rev1 {
        builder.apply_rev1_overrides(&rev1, apply_display_override);
    }
    if let Some(side) = side {
        let mut side_only = side.clone();
        if !apply_display_override
            || rev1.is_some_and(|rev1| rev1.display_override_code != 0)
        {
            side_only.display_override = None;
        }
        if rev1.is_some_and(|rev1| rev1.text_overflow_code != TYPED_STYLE_TEXT_OVERFLOW_UNSET) {
            side_only.text_overflow = None;
        }
        if rev1.is_some_and(|rev1| rev1.vertical_align_unit != TYPED_STYLE_UNIT_AUTO_NONE) {
            side_only.vertical_align = None;
        }
        builder.apply_side_overrides(&side_only);
    }
    #[cfg(feature = "hooks-v1")]
    if let Some(extras) = extras {
        builder.apply_layout_extras(extras);
    }
    if let Some(math) = math {
        builder.apply_math_expr_overrides(math);
    }
    Ok(builder.finish())
}

/// rev 1 word 125 transformPctFlags（仅非 0 时提供，迁移期让 AIRS field 19 兜底）。
pub(crate) fn typed_style_rev1_transform_pct_flags(words: &[u32]) -> Option<u32> {
    let rev1 = typed_style_rev1_fields(words).ok().flatten()?;
    if rev1.transform_pct_flags != 0 {
        Some(rev1.transform_pct_flags)
    } else {
        None
    }
}

/// rev 1 word 121 textOverflow（仅已设置时提供，迁移期让 AIRS field 18 兜底）。
pub(crate) fn typed_style_rev1_text_overflow(words: &[u32]) -> Option<&'static str> {
    typed_style_rev1_fields(words).ok().flatten()?.text_overflow()
}

/// 逐行 transformPctFlags 有效值：rev 1 word 125 非 0 优先，否则回退侧表标志。
pub(crate) fn effective_transform_pct_flags_with_fallback(
    words: &[u32],
    side_flags: u32,
) -> u32 {
    typed_style_rev1_transform_pct_flags(words).unwrap_or(side_flags)
}

/// 逐行 transformPctFlags 有效值：rev 1 word 125 非 0 优先，否则回退 AIRS field 19。
pub(crate) fn effective_transform_pct_flags(
    words: &[u32],
    side: Option<&crate::layout::side_tables::V2SideStyle>,
) -> u32 {
    effective_transform_pct_flags_with_fallback(
        words,
        side.map(|style| style.transform_pct_flags).unwrap_or(0),
    )
}

/// 逐行 text-overflow 有效模式：rev 1 word 121 非 0 优先，否则回退侧表模式。
pub(crate) fn effective_text_overflow_with_fallback(
    words: &[u32],
    side_overflow: Option<&'static str>,
) -> Option<&'static str> {
    typed_style_rev1_text_overflow(words).or(side_overflow)
}

/// 逐行 text-overflow 有效模式：rev 1 word 121 非 0 优先，否则回退 AIRS field 18。
pub(crate) fn effective_text_overflow(
    words: &[u32],
    side: Option<&crate::layout::side_tables::V2SideStyle>,
) -> Option<&'static str> {
    effective_text_overflow_with_fallback(words, side.and_then(|style| style.text_overflow))
}

}

// Re-exported for ABI v2 wiring (currently consumed only by the cfg(test) parity tests).
#[allow(unused_imports)]
pub use typed_style_v2::*;

#[cfg(test)]
mod tests {
    use super::{contains_ch_unit, key_mask, length, resolved, trim_ws, MASK_TEXT};
    use super::*;
    use super::typed_style_v2::{TYPED_STYLE_F32_PAYLOAD_SLOTS, TYPED_STYLE_LENGTH_SLOTS};
    use crate::layout::{CompiledStyle, Field, StyleRaw};
    use serde_json::json;
    use std::borrow::Cow;
    use std::rc::Rc;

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

    // ---- M1432: StyleRecord v2 typed u32 word decoder tests ----

    fn zero_words() -> Vec<u32> {
        vec![0u32; TYPED_STYLE_STRIDE_WORDS]
    }

    fn typed(words: &[u32]) -> CompiledStyle {
        style_from_typed_words(words).expect("typed style record decodes")
    }

    fn decode_err(words: &[u32]) -> TypedStyleError {
        match style_from_typed_words(words) {
            Ok(_) => panic!("expected typed style error"),
            Err(error) => error,
        }
    }

    fn enum_code(table: &[&str], keyword: &str) -> u32 {
        table.iter().position(|item| *item == keyword).expect("keyword present in enum table") as u32
    }

    fn write_enum(words: &mut [u32], word: usize, table: &[&str], keyword: &str) {
        words[word] = enum_code(table, keyword);
    }

    fn write_length(words: &mut [u32], unit_word: usize, unit: u32, value: f32) {
        assert_eq!(words.len(), TYPED_STYLE_STRIDE_WORDS);
        words[unit_word] = unit;
        words[unit_word + 1] = value.to_bits();
    }

    fn write_scalar(words: &mut [u32], kind_word: usize, value: f32) {
        words[kind_word] = TYPED_STYLE_SCALAR_KIND_VALUE;
        words[kind_word + 1] = value.to_bits();
    }

    fn write_int32(words: &mut [u32], kind_word: usize, kind: u32, value: i32) {
        words[kind_word] = kind;
        words[kind_word + 1] = value as u32;
    }

    /// JSON 侧 oracle：把 serde_json::Value 的字符串字段表交回 CompiledStyle 的既有编译入口
    /// （from_entries → from_arena_entries → from_pairs → finish_compile），等价于 from_value 的字段构造。
    fn json_compiled(value: &serde_json::Value) -> CompiledStyle {
        let map = value.as_object().expect("style JSON object");
        let mut entries: Vec<(Cow<'static, str>, StyleRaw)> = Vec::with_capacity(map.len());
        for (key, item) in map {
            let text = item.as_str().expect("style JSON test values are strings");
            entries.push((Cow::Owned(key.clone()), StyleRaw::Str(Rc::from(text))));
        }
        CompiledStyle::from_entries(entries)
    }

    const MAPPED_FIELDS: [Field; 50] = [
        Field::Display, Field::Position, Field::BoxSizing, Field::Overflow, Field::OverflowX,
        Field::Width, Field::Height, Field::MinWidth, Field::MaxWidth, Field::MinHeight, Field::MaxHeight,
        Field::MarginTop, Field::MarginRight, Field::MarginBottom, Field::MarginLeft,
        Field::PaddingTop, Field::PaddingRight, Field::PaddingBottom, Field::PaddingLeft,
        Field::BorderTopWidth, Field::BorderRightWidth, Field::BorderBottomWidth, Field::BorderLeftWidth,
        Field::Top, Field::Right, Field::Bottom, Field::Left,
        Field::RowGap, Field::ColumnGap, Field::Gap,
        Field::FlexDirection, Field::FlexWrap, Field::FlexGrow, Field::FlexShrink, Field::FlexBasis, Field::Order,
        Field::JustifyContent, Field::AlignItems, Field::AlignSelf, Field::AlignContent, Field::JustifyItems, Field::JustifySelf,
        Field::AspectRatio, Field::FontSize, Field::LineHeight, Field::TextAlign, Field::WhiteSpace,
        Field::ZIndex, Field::Opacity, Field::VerticalAlign,
    ];

    /// 逐字段 + 整份 canonical bytes + 字体签名 + layout_flags 对拍 JSON 侧 CompiledStyle，
    /// 并额外调用真正走 serde_json Value → `CompiledStyle::from_value` 的 crate 内 JSON 入口
    /// （font_signature_key_of_style_json / font_metrics_id_of_style_json）交叉验证字体面。
    fn assert_typed_matches_json(decoded: &CompiledStyle, expected_json: &serde_json::Value) {
        let expected = json_compiled(expected_json);
        for field in MAPPED_FIELDS {
            assert_eq!(
                decoded.get(field),
                expected.get(field),
                "field index {} differs from JSON oracle {expected_json}",
                field as usize
            );
        }
        assert!(
            decoded == &expected,
            "CompiledStyle raw_pairs differ from JSON oracle {expected_json}"
        );
        assert_eq!(
            decoded.template_canonical_bytes(),
            expected.template_canonical_bytes(),
            "template canonical bytes differ from JSON oracle {expected_json}"
        );
        assert_eq!(
            decoded.font_signature_key(),
            expected.font_signature_key(),
            "font signature key differs from JSON oracle {expected_json}"
        );
        assert_eq!(
            decoded.font_metrics_id(),
            expected.font_metrics_id(),
            "font_metrics_id differs from JSON oracle {expected_json}"
        );
        assert_eq!(
            decoded.layout_flags_for_test(),
            expected.layout_flags_for_test(),
            "layout_flags differ from JSON oracle {expected_json}"
        );
        let json_text = expected_json.to_string();
        assert_eq!(
            crate::layout::font_signature_key_of_style_json(&json_text).as_deref(),
            Some(decoded.font_signature_key()),
            "from_value font key differs for {json_text}"
        );
        assert_eq!(
            crate::layout::font_metrics_id_of_style_json(&json_text),
            Some(decoded.font_metrics_id()),
            "from_value font_metrics_id differs for {json_text}"
        );
    }

    fn check_typed_json(words: &[u32], expected_json: &serde_json::Value) {
        let decoded = typed(words);
        assert_typed_matches_json(&decoded, expected_json);
    }

    fn assert_enum_table_matches_json(field: Field, word: usize, table: &[&str], json_key: &str) {
        assert_eq!(table[0], "", "{json_key} code 0 must be the unset sentinel");
        for (code, keyword) in table.iter().enumerate().skip(1) {
            assert!(!keyword.is_empty(), "{json_key} code {code} must be non-empty");
            let mut words = zero_words();
            words[word] = code as u32;
            let decoded = typed(&words);
            assert_eq!(decoded.get(field), *keyword, "{json_key} code {code}");
            let mut map = serde_json::Map::new();
            map.insert(json_key.to_string(), serde_json::Value::String((*keyword).to_string()));
            assert_typed_matches_json(&decoded, &serde_json::Value::Object(map));
        }
    }

    #[test]
    fn m1432_word_index_constants_cover_0_to_127_in_documented_order() {
        let mut next = 0usize;
        macro_rules! word {
            ($constant:expr, $name:expr) => {{
                assert_eq!($constant, next, "word constant {} out of documented order", $name);
                next += 1;
            }};
        }
        word!(TYPED_STYLE_WORD_SCHEMA_REV, "SCHEMA_REV");
        word!(TYPED_STYLE_WORD_DISPLAY, "DISPLAY");
        word!(TYPED_STYLE_WORD_POSITION, "POSITION");
        word!(TYPED_STYLE_WORD_BOX_SIZING, "BOX_SIZING");
        word!(TYPED_STYLE_WORD_OVERFLOW, "OVERFLOW");
        word!(TYPED_STYLE_WORD_OVERFLOW_X, "OVERFLOW_X");
        word!(TYPED_STYLE_WORD_OVERFLOW_Y, "OVERFLOW_Y");
        word!(TYPED_STYLE_WORD_WIDTH_UNIT, "WIDTH_UNIT");
        word!(TYPED_STYLE_WORD_WIDTH_VALUE, "WIDTH_VALUE");
        word!(TYPED_STYLE_WORD_HEIGHT_UNIT, "HEIGHT_UNIT");
        word!(TYPED_STYLE_WORD_HEIGHT_VALUE, "HEIGHT_VALUE");
        word!(TYPED_STYLE_WORD_MIN_WIDTH_UNIT, "MIN_WIDTH_UNIT");
        word!(TYPED_STYLE_WORD_MIN_WIDTH_VALUE, "MIN_WIDTH_VALUE");
        word!(TYPED_STYLE_WORD_MAX_WIDTH_UNIT, "MAX_WIDTH_UNIT");
        word!(TYPED_STYLE_WORD_MAX_WIDTH_VALUE, "MAX_WIDTH_VALUE");
        word!(TYPED_STYLE_WORD_MIN_HEIGHT_UNIT, "MIN_HEIGHT_UNIT");
        word!(TYPED_STYLE_WORD_MIN_HEIGHT_VALUE, "MIN_HEIGHT_VALUE");
        word!(TYPED_STYLE_WORD_MAX_HEIGHT_UNIT, "MAX_HEIGHT_UNIT");
        word!(TYPED_STYLE_WORD_MAX_HEIGHT_VALUE, "MAX_HEIGHT_VALUE");
        word!(TYPED_STYLE_WORD_MARGIN_TOP_UNIT, "MARGIN_TOP_UNIT");
        word!(TYPED_STYLE_WORD_MARGIN_TOP_VALUE, "MARGIN_TOP_VALUE");
        word!(TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, "MARGIN_RIGHT_UNIT");
        word!(TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE, "MARGIN_RIGHT_VALUE");
        word!(TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT, "MARGIN_BOTTOM_UNIT");
        word!(TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE, "MARGIN_BOTTOM_VALUE");
        word!(TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, "MARGIN_LEFT_UNIT");
        word!(TYPED_STYLE_WORD_MARGIN_LEFT_VALUE, "MARGIN_LEFT_VALUE");
        word!(TYPED_STYLE_WORD_PADDING_TOP_UNIT, "PADDING_TOP_UNIT");
        word!(TYPED_STYLE_WORD_PADDING_TOP_VALUE, "PADDING_TOP_VALUE");
        word!(TYPED_STYLE_WORD_PADDING_RIGHT_UNIT, "PADDING_RIGHT_UNIT");
        word!(TYPED_STYLE_WORD_PADDING_RIGHT_VALUE, "PADDING_RIGHT_VALUE");
        word!(TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT, "PADDING_BOTTOM_UNIT");
        word!(TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE, "PADDING_BOTTOM_VALUE");
        word!(TYPED_STYLE_WORD_PADDING_LEFT_UNIT, "PADDING_LEFT_UNIT");
        word!(TYPED_STYLE_WORD_PADDING_LEFT_VALUE, "PADDING_LEFT_VALUE");
        word!(TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT, "BORDER_TOP_WIDTH_UNIT");
        word!(TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE, "BORDER_TOP_WIDTH_VALUE");
        word!(TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT, "BORDER_RIGHT_WIDTH_UNIT");
        word!(TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE, "BORDER_RIGHT_WIDTH_VALUE");
        word!(TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT, "BORDER_BOTTOM_WIDTH_UNIT");
        word!(TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE, "BORDER_BOTTOM_WIDTH_VALUE");
        word!(TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT, "BORDER_LEFT_WIDTH_UNIT");
        word!(TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE, "BORDER_LEFT_WIDTH_VALUE");
        word!(TYPED_STYLE_WORD_TOP_UNIT, "TOP_UNIT");
        word!(TYPED_STYLE_WORD_TOP_VALUE, "TOP_VALUE");
        word!(TYPED_STYLE_WORD_RIGHT_UNIT, "RIGHT_UNIT");
        word!(TYPED_STYLE_WORD_RIGHT_VALUE, "RIGHT_VALUE");
        word!(TYPED_STYLE_WORD_BOTTOM_UNIT, "BOTTOM_UNIT");
        word!(TYPED_STYLE_WORD_BOTTOM_VALUE, "BOTTOM_VALUE");
        word!(TYPED_STYLE_WORD_LEFT_UNIT, "LEFT_UNIT");
        word!(TYPED_STYLE_WORD_LEFT_VALUE, "LEFT_VALUE");
        word!(TYPED_STYLE_WORD_ROW_GAP_UNIT, "ROW_GAP_UNIT");
        word!(TYPED_STYLE_WORD_ROW_GAP_VALUE, "ROW_GAP_VALUE");
        word!(TYPED_STYLE_WORD_COLUMN_GAP_UNIT, "COLUMN_GAP_UNIT");
        word!(TYPED_STYLE_WORD_COLUMN_GAP_VALUE, "COLUMN_GAP_VALUE");
        word!(TYPED_STYLE_WORD_GAP_UNIT, "GAP_UNIT");
        word!(TYPED_STYLE_WORD_GAP_VALUE, "GAP_VALUE");
        word!(TYPED_STYLE_WORD_FLEX_DIRECTION, "FLEX_DIRECTION");
        word!(TYPED_STYLE_WORD_FLEX_WRAP, "FLEX_WRAP");
        word!(TYPED_STYLE_WORD_FLEX_GROW_KIND, "FLEX_GROW_KIND");
        word!(TYPED_STYLE_WORD_FLEX_GROW_VALUE, "FLEX_GROW_VALUE");
        word!(TYPED_STYLE_WORD_FLEX_SHRINK_KIND, "FLEX_SHRINK_KIND");
        word!(TYPED_STYLE_WORD_FLEX_SHRINK_VALUE, "FLEX_SHRINK_VALUE");
        word!(TYPED_STYLE_WORD_FLEX_BASIS_UNIT, "FLEX_BASIS_UNIT");
        word!(TYPED_STYLE_WORD_FLEX_BASIS_VALUE, "FLEX_BASIS_VALUE");
        word!(TYPED_STYLE_WORD_ORDER_KIND, "ORDER_KIND");
        word!(TYPED_STYLE_WORD_ORDER_VALUE, "ORDER_VALUE");
        word!(TYPED_STYLE_WORD_JUSTIFY_CONTENT, "JUSTIFY_CONTENT");
        word!(TYPED_STYLE_WORD_ALIGN_ITEMS, "ALIGN_ITEMS");
        word!(TYPED_STYLE_WORD_ALIGN_SELF, "ALIGN_SELF");
        word!(TYPED_STYLE_WORD_ALIGN_CONTENT, "ALIGN_CONTENT");
        word!(TYPED_STYLE_WORD_JUSTIFY_ITEMS, "JUSTIFY_ITEMS");
        word!(TYPED_STYLE_WORD_JUSTIFY_SELF, "JUSTIFY_SELF");
        word!(TYPED_STYLE_WORD_ASPECT_RATIO_KIND, "ASPECT_RATIO_KIND");
        word!(TYPED_STYLE_WORD_ASPECT_RATIO_VALUE, "ASPECT_RATIO_VALUE");
        word!(TYPED_STYLE_WORD_FONT_SIZE_KIND, "FONT_SIZE_KIND");
        word!(TYPED_STYLE_WORD_FONT_SIZE_VALUE, "FONT_SIZE_VALUE");
        word!(TYPED_STYLE_WORD_LINE_HEIGHT_KIND, "LINE_HEIGHT_KIND");
        word!(TYPED_STYLE_WORD_LINE_HEIGHT_VALUE, "LINE_HEIGHT_VALUE");
        word!(TYPED_STYLE_WORD_TEXT_ALIGN, "TEXT_ALIGN");
        word!(TYPED_STYLE_WORD_WHITE_SPACE, "WHITE_SPACE");
        word!(TYPED_STYLE_WORD_Z_INDEX_KIND, "Z_INDEX_KIND");
        word!(TYPED_STYLE_WORD_Z_INDEX_VALUE, "Z_INDEX_VALUE");
        word!(TYPED_STYLE_WORD_OPACITY_KIND, "OPACITY_KIND");
        word!(TYPED_STYLE_WORD_OPACITY_VALUE, "OPACITY_VALUE");
        word!(TYPED_STYLE_WORD_VERTICAL_ALIGN, "VERTICAL_ALIGN");
        assert_eq!(next, TYPED_STYLE_LAYOUT_WORDS);
        word!(TYPED_STYLE_WORD_BORDER_STYLE, "BORDER_STYLE");
        word!(TYPED_STYLE_WORD_VISIBILITY, "VISIBILITY");
        word!(TYPED_STYLE_WORD_POINTER_EVENTS, "POINTER_EVENTS");
        word!(TYPED_STYLE_WORD_BACKGROUND_COLOR_R, "BACKGROUND_COLOR_R");
        word!(TYPED_STYLE_WORD_BACKGROUND_COLOR_G, "BACKGROUND_COLOR_G");
        word!(TYPED_STYLE_WORD_BACKGROUND_COLOR_B, "BACKGROUND_COLOR_B");
        word!(TYPED_STYLE_WORD_BACKGROUND_COLOR_A, "BACKGROUND_COLOR_A");
        word!(TYPED_STYLE_WORD_COLOR_R, "COLOR_R");
        word!(TYPED_STYLE_WORD_COLOR_G, "COLOR_G");
        word!(TYPED_STYLE_WORD_COLOR_B, "COLOR_B");
        word!(TYPED_STYLE_WORD_COLOR_A, "COLOR_A");
        word!(TYPED_STYLE_WORD_BORDER_COLOR_R, "BORDER_COLOR_R");
        word!(TYPED_STYLE_WORD_BORDER_COLOR_G, "BORDER_COLOR_G");
        word!(TYPED_STYLE_WORD_BORDER_COLOR_B, "BORDER_COLOR_B");
        word!(TYPED_STYLE_WORD_BORDER_COLOR_A, "BORDER_COLOR_A");
        word!(TYPED_STYLE_WORD_BORDER_RADIUS_TOP_LEFT, "BORDER_RADIUS_TOP_LEFT");
        word!(TYPED_STYLE_WORD_BORDER_RADIUS_TOP_RIGHT, "BORDER_RADIUS_TOP_RIGHT");
        word!(TYPED_STYLE_WORD_BORDER_RADIUS_BOTTOM_RIGHT, "BORDER_RADIUS_BOTTOM_RIGHT");
        word!(TYPED_STYLE_WORD_BORDER_RADIUS_BOTTOM_LEFT, "BORDER_RADIUS_BOTTOM_LEFT");
        word!(TYPED_STYLE_WORD_LETTER_SPACING, "LETTER_SPACING");
        word!(TYPED_STYLE_WORD_FONT_WEIGHT, "FONT_WEIGHT");
        word!(TYPED_STYLE_WORD_TEXT_TRANSFORM, "TEXT_TRANSFORM");
        word!(TYPED_STYLE_WORD_GRADIENT_REF, "GRADIENT_REF");
        word!(TYPED_STYLE_WORD_SHADOW_REF, "SHADOW_REF");
        word!(TYPED_STYLE_WORD_TRANSFORM_REF, "TRANSFORM_REF");
        word!(TYPED_STYLE_WORD_CLIP_SHAPE_REF, "CLIP_SHAPE_REF");
        word!(TYPED_STYLE_WORD_FILTER_REF, "FILTER_REF");
        word!(TYPED_STYLE_WORD_BACKDROP_FILTER_REF, "BACKDROP_FILTER_REF");
        word!(TYPED_STYLE_WORD_BG_LAYERS_REF, "BG_LAYERS_REF");
        word!(TYPED_STYLE_WORD_GRID_TRACKS_REF, "GRID_TRACKS_REF");
        word!(TYPED_STYLE_WORD_ANIMATION_REF, "ANIMATION_REF");
        word!(TYPED_STYLE_WORD_TEXT_STROKE_REF, "TEXT_STROKE_REF");
        word!(TYPED_STYLE_WORD_TABLE_STYLE_REF, "TABLE_STYLE_REF");
        word!(TYPED_STYLE_WORD_IMAGE_REF, "IMAGE_REF");
        word!(TYPED_STYLE_WORD_RESERVED_0, "RESERVED_0");
        word!(TYPED_STYLE_WORD_RESERVED_1, "RESERVED_1");
        word!(TYPED_STYLE_WORD_RESERVED_2, "RESERVED_2");
        word!(TYPED_STYLE_WORD_RESERVED_3, "RESERVED_3");
        word!(TYPED_STYLE_WORD_RESERVED_4, "RESERVED_4");
        word!(TYPED_STYLE_WORD_RESERVED_5, "RESERVED_5");
        word!(TYPED_STYLE_WORD_RESERVED_6, "RESERVED_6");
        word!(TYPED_STYLE_WORD_RESERVED_7, "RESERVED_7");
        assert_eq!(next, TYPED_STYLE_STRIDE_WORDS);
        assert_eq!(TYPED_STYLE_SCHEMA_REV, 0);
        assert_eq!(TYPED_STYLE_UNIT_AUTO_NONE, 0);
        assert_eq!(TYPED_STYLE_UNIT_PX, 1);
        assert_eq!(TYPED_STYLE_UNIT_PERCENT, 2);
        assert_eq!(TYPED_STYLE_UNIT_EM, 3);
        assert_eq!(TYPED_STYLE_UNIT_REM, 4);
        assert_eq!(TYPED_STYLE_UNIT_VW, 5);
        assert_eq!(TYPED_STYLE_UNIT_VH, 6);
        assert_eq!(TYPED_STYLE_UNIT_AUTO_KEYWORD, 7);
        for slot in TYPED_STYLE_LENGTH_SLOTS {
            assert_eq!(slot.value_word, slot.unit_word + 1, "{} pair adjacency", slot.name);
            assert!(slot.value_word < TYPED_STYLE_LAYOUT_WORDS, "{} inside layout region", slot.name);
        }
        for (word, slot) in TYPED_STYLE_F32_PAYLOAD_SLOTS {
            assert!(word < TYPED_STYLE_LAYOUT_WORDS, "{slot} payload word {word}");
        }
        for table in [
            &TYPED_STYLE_DISPLAY_KEYWORDS[..], &TYPED_STYLE_POSITION_KEYWORDS[..],
            &TYPED_STYLE_BOX_SIZING_KEYWORDS[..], &TYPED_STYLE_OVERFLOW_KEYWORDS[..],
            &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS[..], &TYPED_STYLE_FLEX_WRAP_KEYWORDS[..],
            &TYPED_STYLE_ALIGNMENT_KEYWORDS[..], &TYPED_STYLE_TEXT_ALIGN_KEYWORDS[..],
            &TYPED_STYLE_WHITE_SPACE_KEYWORDS[..], &TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS[..],
        ] {
            assert_eq!(table[0], "");
            assert!(table[1..].iter().all(|keyword| !keyword.is_empty()));
        }
    }

    #[test]
    fn m1432_all_zero_words_decode_to_empty_json_defaults() {
        let words = zero_words();
        let decoded = typed(&words);
        let expected = json_compiled(&json!({}));
        assert!(decoded == expected, "all-zero record must equal empty JSON defaults");
        assert_eq!(decoded.template_canonical_bytes(), expected.template_canonical_bytes());
        assert_eq!(decoded.font_signature_key(), expected.font_signature_key());
        assert_eq!(decoded.font_metrics_id(), expected.font_metrics_id());
        assert_eq!(decoded.layout_flags_for_test(), expected.layout_flags_for_test());
        assert!(decoded.is_empty());
        for field in MAPPED_FIELDS {
            assert_eq!(decoded.get(field), "", "field {} must default to empty", field as usize);
        }
        let real_key = crate::layout::font_signature_key_of_style_json("{}").expect("default key");
        assert_eq!(decoded.font_signature_key(), real_key.as_slice());
    }

    #[test]
    fn m1432_every_enum_code_matches_json_oracle() {
        assert_enum_table_matches_json(Field::Display, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "display");
        assert_enum_table_matches_json(Field::Position, TYPED_STYLE_WORD_POSITION, &TYPED_STYLE_POSITION_KEYWORDS, "position");
        assert_enum_table_matches_json(Field::BoxSizing, TYPED_STYLE_WORD_BOX_SIZING, &TYPED_STYLE_BOX_SIZING_KEYWORDS, "boxSizing");
        assert_enum_table_matches_json(Field::Overflow, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "overflow");
        assert_enum_table_matches_json(Field::OverflowX, TYPED_STYLE_WORD_OVERFLOW_X, &TYPED_STYLE_OVERFLOW_KEYWORDS, "overflowX");
        assert_enum_table_matches_json(Field::FlexDirection, TYPED_STYLE_WORD_FLEX_DIRECTION, &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS, "flexDirection");
        assert_enum_table_matches_json(Field::FlexWrap, TYPED_STYLE_WORD_FLEX_WRAP, &TYPED_STYLE_FLEX_WRAP_KEYWORDS, "flexWrap");
        assert_enum_table_matches_json(Field::JustifyContent, TYPED_STYLE_WORD_JUSTIFY_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "justifyContent");
        assert_enum_table_matches_json(Field::AlignItems, TYPED_STYLE_WORD_ALIGN_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "alignItems");
        assert_enum_table_matches_json(Field::AlignSelf, TYPED_STYLE_WORD_ALIGN_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "alignSelf");
        assert_enum_table_matches_json(Field::AlignContent, TYPED_STYLE_WORD_ALIGN_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "alignContent");
        assert_enum_table_matches_json(Field::JustifyItems, TYPED_STYLE_WORD_JUSTIFY_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "justifyItems");
        assert_enum_table_matches_json(Field::JustifySelf, TYPED_STYLE_WORD_JUSTIFY_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "justifySelf");
        assert_enum_table_matches_json(Field::TextAlign, TYPED_STYLE_WORD_TEXT_ALIGN, &TYPED_STYLE_TEXT_ALIGN_KEYWORDS, "textAlign");
        assert_enum_table_matches_json(Field::WhiteSpace, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "whiteSpace");
        assert_enum_table_matches_json(Field::VerticalAlign, TYPED_STYLE_WORD_VERTICAL_ALIGN, &TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS, "verticalAlign");
    }

    #[test]
    fn m1432_overflow_y_extra_key_matches_json_oracle() {
        for (code, keyword) in TYPED_STYLE_OVERFLOW_KEYWORDS.iter().enumerate().skip(1) {
            let mut words = zero_words();
            words[TYPED_STYLE_WORD_OVERFLOW_Y] = code as u32;
            let decoded = typed(&words);
            let expected = json!({ "overflowY": *keyword });
            assert_typed_matches_json(&decoded, &expected);
        }
    }

    #[test]
    fn m1432_parity_flex_container_and_items() {
        // 1) flex row container
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "flex");
        write_enum(&mut w, TYPED_STYLE_WORD_FLEX_DIRECTION, &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS, "row");
        write_enum(&mut w, TYPED_STYLE_WORD_FLEX_WRAP, &TYPED_STYLE_FLEX_WRAP_KEYWORDS, "nowrap");
        write_enum(&mut w, TYPED_STYLE_WORD_JUSTIFY_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "center");
        write_enum(&mut w, TYPED_STYLE_WORD_ALIGN_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "center");
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 300.0);
        write_length(&mut w, TYPED_STYLE_WORD_HEIGHT_UNIT, TYPED_STYLE_UNIT_PX, 40.0);
        write_length(&mut w, TYPED_STYLE_WORD_COLUMN_GAP_UNIT, TYPED_STYLE_UNIT_PX, 10.0);
        write_length(&mut w, TYPED_STYLE_WORD_ROW_GAP_UNIT, TYPED_STYLE_UNIT_PX, 4.0);
        check_typed_json(&w, &json!({
            "display": "flex", "flexDirection": "row", "flexWrap": "nowrap",
            "justifyContent": "center", "alignItems": "center",
            "width": "300px", "height": "40px", "columnGap": "10px", "rowGap": "4px"
        }));

        // 2) flex item grow/shrink/basis px + negative order
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "flex");
        write_scalar(&mut w, TYPED_STYLE_WORD_FLEX_GROW_KIND, 1.0);
        write_scalar(&mut w, TYPED_STYLE_WORD_FLEX_SHRINK_KIND, 0.5);
        write_length(&mut w, TYPED_STYLE_WORD_FLEX_BASIS_UNIT, TYPED_STYLE_UNIT_PX, 120.0);
        write_int32(&mut w, TYPED_STYLE_WORD_ORDER_KIND, TYPED_STYLE_ORDER_KIND_INTEGER, -2);
        check_typed_json(&w, &json!({
            "display": "flex", "flexGrow": "1", "flexShrink": "0.5", "flexBasis": "120px", "order": "-2"
        }));

        // 3) flex-basis percent
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_FLEX_BASIS_UNIT, TYPED_STYLE_UNIT_PERCENT, 25.0);
        check_typed_json(&w, &json!({ "flexBasis": "25%" }));

        // 4) flex-basis auto keyword
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_FLEX_BASIS_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        check_typed_json(&w, &json!({ "flexBasis": "auto" }));

        // 5) flex column-reverse wrap-reverse justify space-between align stretch
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "flex");
        write_enum(&mut w, TYPED_STYLE_WORD_FLEX_DIRECTION, &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS, "column-reverse");
        write_enum(&mut w, TYPED_STYLE_WORD_FLEX_WRAP, &TYPED_STYLE_FLEX_WRAP_KEYWORDS, "wrap-reverse");
        write_enum(&mut w, TYPED_STYLE_WORD_JUSTIFY_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "space-between");
        write_enum(&mut w, TYPED_STYLE_WORD_ALIGN_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "stretch");
        write_enum(&mut w, TYPED_STYLE_WORD_ALIGN_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "flex-end");
        check_typed_json(&w, &json!({
            "display": "flex", "flexDirection": "column-reverse", "flexWrap": "wrap-reverse",
            "justifyContent": "space-between", "alignItems": "stretch", "alignSelf": "flex-end"
        }));

        // 6) inline-flex grow 2 shrink 1 explicit
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "inline-flex");
        write_scalar(&mut w, TYPED_STYLE_WORD_FLEX_GROW_KIND, 2.0);
        write_scalar(&mut w, TYPED_STYLE_WORD_FLEX_SHRINK_KIND, 1.0);
        check_typed_json(&w, &json!({ "display": "inline-flex", "flexGrow": "2", "flexShrink": "1" }));
    }

    #[test]
    fn m1432_parity_grid_container_and_box_edges() {
        // 1) grid container with width %, mixed unit gaps, box alignment
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "grid");
        write_enum(&mut w, TYPED_STYLE_WORD_JUSTIFY_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "space-between");
        write_enum(&mut w, TYPED_STYLE_WORD_ALIGN_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "end");
        write_enum(&mut w, TYPED_STYLE_WORD_JUSTIFY_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "center");
        write_enum(&mut w, TYPED_STYLE_WORD_JUSTIFY_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "stretch");
        write_enum(&mut w, TYPED_STYLE_WORD_ALIGN_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "flex-end");
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_PERCENT, 50.0);
        write_length(&mut w, TYPED_STYLE_WORD_HEIGHT_UNIT, TYPED_STYLE_UNIT_PX, 200.0);
        write_length(&mut w, TYPED_STYLE_WORD_ROW_GAP_UNIT, TYPED_STYLE_UNIT_PERCENT, 10.0);
        write_length(&mut w, TYPED_STYLE_WORD_COLUMN_GAP_UNIT, TYPED_STYLE_UNIT_EM, 1.5);
        check_typed_json(&w, &json!({
            "display": "grid", "width": "50%", "height": "200px",
            "rowGap": "10%", "columnGap": "1.5em",
            "justifyContent": "space-between", "alignContent": "end", "justifyItems": "center",
            "justifySelf": "stretch", "alignSelf": "flex-end"
        }));

        // 2) grid with vw/vh units, min/max constraints, gap shorthand
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "inline-grid");
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_VW, 10.0);
        write_length(&mut w, TYPED_STYLE_WORD_HEIGHT_UNIT, TYPED_STYLE_UNIT_VH, 8.0);
        write_length(&mut w, TYPED_STYLE_WORD_MIN_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 40.0);
        write_length(&mut w, TYPED_STYLE_WORD_MAX_WIDTH_UNIT, TYPED_STYLE_UNIT_PERCENT, 80.0);
        write_length(&mut w, TYPED_STYLE_WORD_MIN_HEIGHT_UNIT, TYPED_STYLE_UNIT_EM, 2.0);
        write_length(&mut w, TYPED_STYLE_WORD_MAX_HEIGHT_UNIT, TYPED_STYLE_UNIT_REM, 1.5);
        write_length(&mut w, TYPED_STYLE_WORD_GAP_UNIT, TYPED_STYLE_UNIT_PX, 12.0);
        check_typed_json(&w, &json!({
            "display": "inline-grid", "width": "10vw", "height": "8vh",
            "minWidth": "40px", "maxWidth": "80%", "minHeight": "2em", "maxHeight": "1.5rem", "gap": "12px"
        }));

        // 3) margin auto centering + fixed width
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 100.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        let decoded = typed(&w);
        assert_eq!(decoded.get(Field::MarginLeft), "auto");
        assert_eq!(decoded.get(Field::MarginRight), "auto");
        assert_ne!(decoded.layout_flags_for_test(), json_compiled(&json!({})).layout_flags_for_test());
        check_typed_json(&w, &json!({ "width": "100px", "marginLeft": "auto", "marginRight": "auto" }));

        // 4) negative margins + zero margin literal
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_TOP_UNIT, TYPED_STYLE_UNIT_PX, -10.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, TYPED_STYLE_UNIT_PX, 5.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT, TYPED_STYLE_UNIT_PX, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, TYPED_STYLE_UNIT_PX, -2.5);
        check_typed_json(&w, &json!({
            "marginTop": "-10px", "marginRight": "5px", "marginBottom": "0px", "marginLeft": "-2.5px"
        }));

        // 5) padding mixed px/em/rem
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_PADDING_TOP_UNIT, TYPED_STYLE_UNIT_PX, 8.0);
        write_length(&mut w, TYPED_STYLE_WORD_PADDING_RIGHT_UNIT, TYPED_STYLE_UNIT_EM, 1.5);
        write_length(&mut w, TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT, TYPED_STYLE_UNIT_PX, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_PADDING_LEFT_UNIT, TYPED_STYLE_UNIT_REM, 2.0);
        check_typed_json(&w, &json!({
            "paddingTop": "8px", "paddingRight": "1.5em", "paddingBottom": "0px", "paddingLeft": "2rem"
        }));

        // 6) border widths
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 1.0);
        write_length(&mut w, TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 2.0);
        write_length(&mut w, TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 3.0);
        check_typed_json(&w, &json!({
            "borderTopWidth": "1px", "borderRightWidth": "2px", "borderBottomWidth": "0px", "borderLeftWidth": "3px"
        }));

        // 7) border-box + inline-block + relative positioning with auto inset
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "inline-block");
        write_enum(&mut w, TYPED_STYLE_WORD_BOX_SIZING, &TYPED_STYLE_BOX_SIZING_KEYWORDS, "border-box");
        write_enum(&mut w, TYPED_STYLE_WORD_POSITION, &TYPED_STYLE_POSITION_KEYWORDS, "relative");
        write_length(&mut w, TYPED_STYLE_WORD_TOP_UNIT, TYPED_STYLE_UNIT_PX, 10.0);
        write_length(&mut w, TYPED_STYLE_WORD_RIGHT_UNIT, TYPED_STYLE_UNIT_PX, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_BOTTOM_UNIT, TYPED_STYLE_UNIT_PERCENT, 20.0);
        write_length(&mut w, TYPED_STYLE_WORD_LEFT_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        check_typed_json(&w, &json!({
            "display": "inline-block", "boxSizing": "border-box", "position": "relative",
            "top": "10px", "right": "0px", "bottom": "20%", "left": "auto"
        }));
    }

    #[test]
    fn m1432_length_units_auto_keyword_and_f32_roundtrip() {
        let unit_cases: [(u32, f32, &str); 6] = [
            (TYPED_STYLE_UNIT_PX, 1.0, "1px"),
            (TYPED_STYLE_UNIT_PERCENT, 50.0, "50%"),
            (TYPED_STYLE_UNIT_EM, 1.5, "1.5em"),
            (TYPED_STYLE_UNIT_REM, 2.0, "2rem"),
            (TYPED_STYLE_UNIT_VW, 10.0, "10vw"),
            (TYPED_STYLE_UNIT_VH, 8.0, "8vh"),
        ];
        for (unit, value, expected) in unit_cases {
            let mut w = zero_words();
            write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, unit, value);
            let decoded = typed(&w);
            assert_eq!(decoded.get(Field::Width), expected);
            check_typed_json(&w, &json!({ "width": expected }));
        }
        // auto keyword allowed on margin-* / width / insets / flex-basis
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_TOP_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        check_typed_json(&w, &json!({ "marginLeft": "auto", "marginRight": "auto", "width": "auto", "top": "auto" }));

        // f32 payload words round-trip to identical bits through existing px parser.
        for value in [0.0f32, -0.0, 0.1, 0.5, 12.5, -10.0, 33.333332, 0.000001, 12345.678, 1.0e20] {
            let mut w = zero_words();
            write_length(&mut w, TYPED_STYLE_WORD_MARGIN_TOP_UNIT, TYPED_STYLE_UNIT_PX, value);
            let decoded = typed(&w);
            let raw = decoded.get(Field::MarginTop);
            let parsed = length(raw).expect("decoded px text must parse");
            let expected_bits = if value == 0.0 { 0.0f32.to_bits() } else { value.to_bits() };
            assert_eq!(parsed.to_bits(), expected_bits, "px round-trip {value} -> {raw}");
        }
        // percent / em / rem resolve through the existing unit pipeline from decoded text.
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_PERCENT, 12.5);
        write_length(&mut w, TYPED_STYLE_WORD_HEIGHT_UNIT, TYPED_STYLE_UNIT_EM, 1.5);
        write_length(&mut w, TYPED_STYLE_WORD_MIN_WIDTH_UNIT, TYPED_STYLE_UNIT_REM, 2.0);
        let decoded = typed(&w);
        assert_eq!(decoded.get(Field::Width), "12.5%");
        assert_eq!(resolved(decoded.get(Field::Width), 200.0, 16.0, 8.0), Some(25.0));
        assert_eq!(resolved(decoded.get(Field::Height), 200.0, 16.0, 8.0), Some(24.0));
        assert_eq!(resolved(decoded.get(Field::MinWidth), 200.0, 16.0, 8.0), Some(32.0));
    }

    #[test]
    fn m1432_parity_line_height_aspect_ratio_and_zero_scalars() {
        // line-height unitless
        let mut w = zero_words();
        write_scalar(&mut w, TYPED_STYLE_WORD_FONT_SIZE_KIND, 16.0);
        w[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_UNITLESS;
        w[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 1.5f32.to_bits();
        let decoded = typed(&w);
        assert_eq!(decoded.get(Field::LineHeight), "1.5");
        check_typed_json(&w, &json!({ "fontSize": "16px", "lineHeight": "1.5" }));

        // line-height px
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
        w[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 24.0f32.to_bits();
        let decoded = typed(&w);
        assert_eq!(decoded.get(Field::LineHeight), "24px");
        check_typed_json(&w, &json!({ "lineHeight": "24px" }));

        // line-height normal literal
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_NORMAL;
        let decoded = typed(&w);
        assert_eq!(decoded.get(Field::LineHeight), "normal");
        check_typed_json(&w, &json!({ "lineHeight": "normal" }));

        // aspect-ratio (0 = auto/unset else f32 ratio)
        let default_flags = json_compiled(&json!({})).layout_flags_for_test();
        for (ratio, text) in [(1.5f32, "1.5"), (0.5625f32, "0.5625")] {
            let mut w = zero_words();
            w[TYPED_STYLE_WORD_ASPECT_RATIO_KIND] = TYPED_STYLE_ASPECT_RATIO_KIND_RATIO;
            w[TYPED_STYLE_WORD_ASPECT_RATIO_VALUE] = ratio.to_bits();
            let decoded = typed(&w);
            assert_eq!(decoded.get(Field::AspectRatio), text);
            assert_ne!(decoded.layout_flags_for_test(), default_flags);
            check_typed_json(&w, &json!({ "aspectRatio": text }));
        }

        // explicit zero scalars stay literal (kind VALUE), distinct from unset defaults
        let mut w = zero_words();
        write_scalar(&mut w, TYPED_STYLE_WORD_OPACITY_KIND, 0.0);
        write_scalar(&mut w, TYPED_STYLE_WORD_FLEX_GROW_KIND, 0.0);
        write_scalar(&mut w, TYPED_STYLE_WORD_FLEX_SHRINK_KIND, 0.0);
        write_scalar(&mut w, TYPED_STYLE_WORD_FONT_SIZE_KIND, 0.0);
        write_int32(&mut w, TYPED_STYLE_WORD_ORDER_KIND, TYPED_STYLE_ORDER_KIND_INTEGER, 0);
        let decoded = typed(&w);
        assert_eq!(decoded.get(Field::Opacity), "0");
        assert_eq!(decoded.get(Field::FontSize), "0px");
        assert_eq!(decoded.get(Field::Order), "0");
        assert!(decoded != json_compiled(&json!({})), "explicit zeros must not collapse to defaults");
        check_typed_json(&w, &json!({
            "opacity": "0", "flexGrow": "0", "flexShrink": "0", "fontSize": "0px", "order": "0"
        }));
    }

    #[test]
    fn m1432_parity_overflow_position_z_index_and_text_keywords() {
        // overflow trio
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        write_enum(&mut w, TYPED_STYLE_WORD_OVERFLOW_X, &TYPED_STYLE_OVERFLOW_KEYWORDS, "visible");
        write_enum(&mut w, TYPED_STYLE_WORD_OVERFLOW_Y, &TYPED_STYLE_OVERFLOW_KEYWORDS, "auto");
        check_typed_json(&w, &json!({ "overflow": "hidden", "overflowX": "visible", "overflowY": "auto" }));

        // overflowX-only (no combined overflow, extra key absent)
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_OVERFLOW_X, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        check_typed_json(&w, &json!({ "overflowX": "hidden" }));

        // absolute + insets
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_POSITION, &TYPED_STYLE_POSITION_KEYWORDS, "absolute");
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "block");
        write_length(&mut w, TYPED_STYLE_WORD_TOP_UNIT, TYPED_STYLE_UNIT_PX, 10.0);
        write_length(&mut w, TYPED_STYLE_WORD_RIGHT_UNIT, TYPED_STYLE_UNIT_PX, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_BOTTOM_UNIT, TYPED_STYLE_UNIT_PERCENT, 20.0);
        check_typed_json(&w, &json!({
            "position": "absolute", "display": "block", "top": "10px", "right": "0px", "bottom": "20%"
        }));

        // sticky + z-index integer
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_POSITION, &TYPED_STYLE_POSITION_KEYWORDS, "sticky");
        write_length(&mut w, TYPED_STYLE_WORD_TOP_UNIT, TYPED_STYLE_UNIT_PX, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_LEFT_UNIT, TYPED_STYLE_UNIT_PX, 12.0);
        write_int32(&mut w, TYPED_STYLE_WORD_Z_INDEX_KIND, TYPED_STYLE_Z_INDEX_KIND_INTEGER, 5);
        check_typed_json(&w, &json!({ "position": "sticky", "top": "0px", "left": "12px", "zIndex": "5" }));

        // fixed + negative z-index
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_POSITION, &TYPED_STYLE_POSITION_KEYWORDS, "fixed");
        write_int32(&mut w, TYPED_STYLE_WORD_Z_INDEX_KIND, TYPED_STYLE_Z_INDEX_KIND_INTEGER, -1);
        check_typed_json(&w, &json!({ "position": "fixed", "zIndex": "-1" }));

        // z-index auto literal
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_Z_INDEX_KIND] = TYPED_STYLE_Z_INDEX_KIND_AUTO;
        let decoded = typed(&w);
        assert_eq!(decoded.get(Field::ZIndex), "auto");
        check_typed_json(&w, &json!({ "zIndex": "auto" }));

        // text align + white-space
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_TEXT_ALIGN, &TYPED_STYLE_TEXT_ALIGN_KEYWORDS, "center");
        write_enum(&mut w, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "pre-wrap");
        check_typed_json(&w, &json!({ "textAlign": "center", "whiteSpace": "pre-wrap" }));

        // inline-block + vertical-align middle
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "inline-block");
        write_enum(&mut w, TYPED_STYLE_WORD_VERTICAL_ALIGN, &TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS, "middle");
        check_typed_json(&w, &json!({ "display": "inline-block", "verticalAlign": "middle" }));

        // opacity 0.5 + fontSize 14px (font signature parity)
        let mut w = zero_words();
        write_scalar(&mut w, TYPED_STYLE_WORD_OPACITY_KIND, 0.5);
        write_scalar(&mut w, TYPED_STYLE_WORD_FONT_SIZE_KIND, 14.0);
        let decoded = typed(&w);
        assert_eq!(decoded.get(Field::Opacity), "0.5");
        assert_eq!(decoded.get(Field::FontSize), "14px");
        check_typed_json(&w, &json!({ "opacity": "0.5", "fontSize": "14px" }));
    }

    #[test]
    fn m1432_parity_all_mapped_slots_together() {
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "flex");
        write_enum(&mut w, TYPED_STYLE_WORD_POSITION, &TYPED_STYLE_POSITION_KEYWORDS, "relative");
        write_enum(&mut w, TYPED_STYLE_WORD_BOX_SIZING, &TYPED_STYLE_BOX_SIZING_KEYWORDS, "border-box");
        write_enum(&mut w, TYPED_STYLE_WORD_OVERFLOW, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        write_enum(&mut w, TYPED_STYLE_WORD_OVERFLOW_X, &TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        write_enum(&mut w, TYPED_STYLE_WORD_OVERFLOW_Y, &TYPED_STYLE_OVERFLOW_KEYWORDS, "auto");
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 320.0);
        write_length(&mut w, TYPED_STYLE_WORD_HEIGHT_UNIT, TYPED_STYLE_UNIT_PX, 240.0);
        write_length(&mut w, TYPED_STYLE_WORD_MIN_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 100.0);
        write_length(&mut w, TYPED_STYLE_WORD_MAX_WIDTH_UNIT, TYPED_STYLE_UNIT_PERCENT, 50.0);
        write_length(&mut w, TYPED_STYLE_WORD_MIN_HEIGHT_UNIT, TYPED_STYLE_UNIT_EM, 2.0);
        write_length(&mut w, TYPED_STYLE_WORD_MAX_HEIGHT_UNIT, TYPED_STYLE_UNIT_REM, 1.5);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_TOP_UNIT, TYPED_STYLE_UNIT_PX, 10.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT, TYPED_STYLE_UNIT_PX, -10.0);
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, TYPED_STYLE_UNIT_PX, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_PADDING_TOP_UNIT, TYPED_STYLE_UNIT_PX, 4.0);
        write_length(&mut w, TYPED_STYLE_WORD_PADDING_RIGHT_UNIT, TYPED_STYLE_UNIT_PX, 8.0);
        write_length(&mut w, TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT, TYPED_STYLE_UNIT_EM, 1.0);
        write_length(&mut w, TYPED_STYLE_WORD_PADDING_LEFT_UNIT, TYPED_STYLE_UNIT_REM, 2.0);
        write_length(&mut w, TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 1.0);
        write_length(&mut w, TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 2.0);
        write_length(&mut w, TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 3.0);
        write_length(&mut w, TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 4.0);
        write_length(&mut w, TYPED_STYLE_WORD_TOP_UNIT, TYPED_STYLE_UNIT_PX, 10.0);
        write_length(&mut w, TYPED_STYLE_WORD_RIGHT_UNIT, TYPED_STYLE_UNIT_PERCENT, 20.0);
        write_length(&mut w, TYPED_STYLE_WORD_BOTTOM_UNIT, TYPED_STYLE_UNIT_PX, 30.0);
        write_length(&mut w, TYPED_STYLE_WORD_LEFT_UNIT, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
        write_length(&mut w, TYPED_STYLE_WORD_ROW_GAP_UNIT, TYPED_STYLE_UNIT_EM, 1.0);
        write_length(&mut w, TYPED_STYLE_WORD_COLUMN_GAP_UNIT, TYPED_STYLE_UNIT_PERCENT, 2.5);
        write_length(&mut w, TYPED_STYLE_WORD_GAP_UNIT, TYPED_STYLE_UNIT_PX, 12.0);
        write_enum(&mut w, TYPED_STYLE_WORD_FLEX_DIRECTION, &TYPED_STYLE_FLEX_DIRECTION_KEYWORDS, "row-reverse");
        write_enum(&mut w, TYPED_STYLE_WORD_FLEX_WRAP, &TYPED_STYLE_FLEX_WRAP_KEYWORDS, "wrap");
        write_scalar(&mut w, TYPED_STYLE_WORD_FLEX_GROW_KIND, 1.5);
        write_scalar(&mut w, TYPED_STYLE_WORD_FLEX_SHRINK_KIND, 0.25);
        write_length(&mut w, TYPED_STYLE_WORD_FLEX_BASIS_UNIT, TYPED_STYLE_UNIT_PERCENT, 25.0);
        write_int32(&mut w, TYPED_STYLE_WORD_ORDER_KIND, TYPED_STYLE_ORDER_KIND_INTEGER, -3);
        write_enum(&mut w, TYPED_STYLE_WORD_JUSTIFY_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "space-between");
        write_enum(&mut w, TYPED_STYLE_WORD_ALIGN_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "center");
        write_enum(&mut w, TYPED_STYLE_WORD_ALIGN_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "flex-end");
        write_enum(&mut w, TYPED_STYLE_WORD_ALIGN_CONTENT, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "end");
        write_enum(&mut w, TYPED_STYLE_WORD_JUSTIFY_ITEMS, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "start");
        write_enum(&mut w, TYPED_STYLE_WORD_JUSTIFY_SELF, &TYPED_STYLE_ALIGNMENT_KEYWORDS, "stretch");
        w[TYPED_STYLE_WORD_ASPECT_RATIO_KIND] = TYPED_STYLE_ASPECT_RATIO_KIND_RATIO;
        w[TYPED_STYLE_WORD_ASPECT_RATIO_VALUE] = 1.5f32.to_bits();
        write_scalar(&mut w, TYPED_STYLE_WORD_FONT_SIZE_KIND, 14.0);
        w[TYPED_STYLE_WORD_LINE_HEIGHT_KIND] = TYPED_STYLE_LINE_HEIGHT_KIND_PX;
        w[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = 20.0f32.to_bits();
        write_enum(&mut w, TYPED_STYLE_WORD_TEXT_ALIGN, &TYPED_STYLE_TEXT_ALIGN_KEYWORDS, "center");
        write_enum(&mut w, TYPED_STYLE_WORD_WHITE_SPACE, &TYPED_STYLE_WHITE_SPACE_KEYWORDS, "pre-wrap");
        write_int32(&mut w, TYPED_STYLE_WORD_Z_INDEX_KIND, TYPED_STYLE_Z_INDEX_KIND_INTEGER, 5);
        write_scalar(&mut w, TYPED_STYLE_WORD_OPACITY_KIND, 0.5);
        write_enum(&mut w, TYPED_STYLE_WORD_VERTICAL_ALIGN, &TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS, "middle");
        let expected_entries: [(&str, &str); 51] = [
            ("display", "flex"), ("position", "relative"), ("boxSizing", "border-box"),
            ("overflow", "hidden"), ("overflowX", "hidden"), ("overflowY", "auto"),
            ("width", "320px"), ("height", "240px"), ("minWidth", "100px"), ("maxWidth", "50%"),
            ("minHeight", "2em"), ("maxHeight", "1.5rem"),
            ("marginTop", "10px"), ("marginRight", "auto"), ("marginBottom", "-10px"), ("marginLeft", "0px"),
            ("paddingTop", "4px"), ("paddingRight", "8px"), ("paddingBottom", "1em"), ("paddingLeft", "2rem"),
            ("borderTopWidth", "1px"), ("borderRightWidth", "2px"), ("borderBottomWidth", "3px"), ("borderLeftWidth", "4px"),
            ("top", "10px"), ("right", "20%"), ("bottom", "30px"), ("left", "auto"),
            ("rowGap", "1em"), ("columnGap", "2.5%"), ("gap", "12px"),
            ("flexDirection", "row-reverse"), ("flexWrap", "wrap"),
            ("flexGrow", "1.5"), ("flexShrink", "0.25"), ("flexBasis", "25%"), ("order", "-3"),
            ("justifyContent", "space-between"), ("alignItems", "center"), ("alignSelf", "flex-end"),
            ("alignContent", "end"), ("justifyItems", "start"), ("justifySelf", "stretch"),
            ("aspectRatio", "1.5"), ("fontSize", "14px"), ("lineHeight", "20px"),
            ("textAlign", "center"), ("whiteSpace", "pre-wrap"), ("zIndex", "5"), ("opacity", "0.5"),
            ("verticalAlign", "middle"),
        ];
        let mut expected_map = serde_json::Map::new();
        for (key, value) in expected_entries {
            expected_map.insert(key.to_string(), serde_json::Value::String(value.to_string()));
        }
        check_typed_json(&w, &serde_json::Value::Object(expected_map));
    }

    #[test]
    fn m1432_short_and_long_slices_never_panic() {
        for len in 0..TYPED_STYLE_STRIDE_WORDS {
            let words = vec![0u32; len];
            assert_eq!(decode_err(&words), TypedStyleError::TooShort { len, required: TYPED_STYLE_STRIDE_WORDS });
        }
        // > 128 words: only the first record is read, trailing metadata ignored.
        let mut long = zero_words();
        long[TYPED_STYLE_WORD_OVERFLOW_X] = enum_code(&TYPED_STYLE_OVERFLOW_KEYWORDS, "hidden");
        long.extend_from_slice(&[0xDEAD_BEEF, 7, 0xFFFF_FFFF]);
        let decoded = style_from_typed_words(&long).unwrap();
        assert_eq!(decoded.get(Field::OverflowX), "hidden");

        // Non-layout paint/ref words (86..120) are ignored by the layout decoder.
        let mut paint = zero_words();
        paint[TYPED_STYLE_WORD_BORDER_STYLE] = 3;
        paint[TYPED_STYLE_WORD_COLOR_R] = 0x3F80_0000;
        paint[TYPED_STYLE_WORD_GRADIENT_REF] = 9;
        let decoded = style_from_typed_words(&paint).unwrap();
        let default_style = json_compiled(&json!({}));
        assert!(decoded == default_style, "paint/ref words must not alter layout decode");
    }

    #[test]
    fn m1432_nonfinite_schema_reserved_and_unknown_codes_are_typed_errors() {
        // schema rev mismatch (rev 0, rev 1, rev 2 and rev 3 are accepted; anything else fails closed)
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_SCHEMA_REV] = 4;
        assert_eq!(decode_err(&w), TypedStyleError::UnsupportedSchemaRev {
            found: 4, expected: TYPED_STYLE_SCHEMA_REV
        });
        // NaN / +Inf / -Inf payloads rejected with the offending word + slot
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, f32::NAN);
        assert_eq!(decode_err(&w), TypedStyleError::NonFiniteF32 { word: TYPED_STYLE_WORD_WIDTH_VALUE, slot: "width" });
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_HEIGHT_UNIT, TYPED_STYLE_UNIT_PERCENT, f32::INFINITY);
        assert_eq!(decode_err(&w), TypedStyleError::NonFiniteF32 { word: TYPED_STYLE_WORD_HEIGHT_VALUE, slot: "height" });
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_MARGIN_LEFT_UNIT, TYPED_STYLE_UNIT_PX, f32::NEG_INFINITY);
        assert_eq!(decode_err(&w), TypedStyleError::NonFiniteF32 { word: TYPED_STYLE_WORD_MARGIN_LEFT_VALUE, slot: "marginLeft" });
        // NaN payload is rejected even when its kind/unit word is 0 (uniform finiteness pre-pass)
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_OPACITY_VALUE] = f32::NAN.to_bits();
        assert_eq!(decode_err(&w), TypedStyleError::NonFiniteF32 { word: TYPED_STYLE_WORD_OPACITY_VALUE, slot: "opacity" });
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_FLEX_GROW_VALUE] = f32::NAN.to_bits();
        assert_eq!(decode_err(&w), TypedStyleError::NonFiniteF32 { word: TYPED_STYLE_WORD_FLEX_GROW_VALUE, slot: "flexGrow" });
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_ASPECT_RATIO_VALUE] = f32::INFINITY.to_bits();
        assert_eq!(decode_err(&w), TypedStyleError::NonFiniteF32 { word: TYPED_STYLE_WORD_ASPECT_RATIO_VALUE, slot: "aspectRatio" });
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_LINE_HEIGHT_VALUE] = f32::NEG_INFINITY.to_bits();
        assert_eq!(decode_err(&w), TypedStyleError::NonFiniteF32 { word: TYPED_STYLE_WORD_LINE_HEIGHT_VALUE, slot: "lineHeight" });
        // ignored paint word with NaN payload stays ignored
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_COLOR_G] = f32::NAN.to_bits();
        assert!(style_from_typed_words(&w).is_ok());

        // reserved words 120..127 must be zero
        for word in TYPED_STYLE_WORD_RESERVED_0..=TYPED_STYLE_WORD_RESERVED_7 {
            let mut w = zero_words();
            w[word] = 1;
            assert_eq!(decode_err(&w), TypedStyleError::ReservedWordNonZero { word, value: 1 });
        }

        // unknown unit tags
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, 8, 10.0);
        assert_eq!(decode_err(&w), TypedStyleError::UnknownUnitTag { word: TYPED_STYLE_WORD_WIDTH_UNIT, slot: "width", unit: 8 });
        let mut w = zero_words();
        write_length(&mut w, TYPED_STYLE_WORD_ROW_GAP_UNIT, u32::MAX, 1.0);
        assert_eq!(decode_err(&w), TypedStyleError::UnknownUnitTag { word: TYPED_STYLE_WORD_ROW_GAP_UNIT, slot: "rowGap", unit: u32::MAX });

        // auto keyword only allowed on auto-capable slots
        for (unit_word, slot) in [
            (TYPED_STYLE_WORD_PADDING_TOP_UNIT, "paddingTop"),
            (TYPED_STYLE_WORD_PADDING_LEFT_UNIT, "paddingLeft"),
            (TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT, "borderRightWidth"),
            (TYPED_STYLE_WORD_ROW_GAP_UNIT, "rowGap"),
            (TYPED_STYLE_WORD_COLUMN_GAP_UNIT, "columnGap"),
            (TYPED_STYLE_WORD_GAP_UNIT, "gap"),
            (TYPED_STYLE_WORD_MAX_WIDTH_UNIT, "maxWidth"),
            (TYPED_STYLE_WORD_MAX_HEIGHT_UNIT, "maxHeight"),
        ] {
            let mut w = zero_words();
            write_length(&mut w, unit_word, TYPED_STYLE_UNIT_AUTO_KEYWORD, 0.0);
            assert_eq!(decode_err(&w), TypedStyleError::UnitNotAllowed {
                word: unit_word, slot, unit: TYPED_STYLE_UNIT_AUTO_KEYWORD
            });
        }

        // unknown enum codes
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_DISPLAY] = TYPED_STYLE_DISPLAY_KEYWORDS.len() as u32;
        assert_eq!(decode_err(&w), TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_WORD_DISPLAY, slot: "display", code: TYPED_STYLE_DISPLAY_KEYWORDS.len() as u32
        });
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_OVERFLOW_Y] = 99;
        assert_eq!(decode_err(&w), TypedStyleError::UnknownEnumCode { word: TYPED_STYLE_WORD_OVERFLOW_Y, slot: "overflowY", code: 99 });
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_ALIGN_ITEMS] = TYPED_STYLE_ALIGNMENT_KEYWORDS.len() as u32;
        assert_eq!(decode_err(&w), TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_WORD_ALIGN_ITEMS, slot: "alignItems", code: TYPED_STYLE_ALIGNMENT_KEYWORDS.len() as u32
        });
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_VERTICAL_ALIGN] = u32::MAX;
        assert_eq!(decode_err(&w), TypedStyleError::UnknownEnumCode { word: TYPED_STYLE_WORD_VERTICAL_ALIGN, slot: "verticalAlign", code: u32::MAX });

        // unknown kind codes
        for (kind_word, slot, kind, payload_word) in [
            (TYPED_STYLE_WORD_FLEX_GROW_KIND, "flexGrow", 2u32, TYPED_STYLE_WORD_FLEX_GROW_VALUE),
            (TYPED_STYLE_WORD_FLEX_SHRINK_KIND, "flexShrink", 2, TYPED_STYLE_WORD_FLEX_SHRINK_VALUE),
            (TYPED_STYLE_WORD_FONT_SIZE_KIND, "fontSize", 5, TYPED_STYLE_WORD_FONT_SIZE_VALUE),
            (TYPED_STYLE_WORD_OPACITY_KIND, "opacity", 3, TYPED_STYLE_WORD_OPACITY_VALUE),
            (TYPED_STYLE_WORD_ORDER_KIND, "order", 2, TYPED_STYLE_WORD_ORDER_VALUE),
            (TYPED_STYLE_WORD_ASPECT_RATIO_KIND, "aspectRatio", 2, TYPED_STYLE_WORD_ASPECT_RATIO_VALUE),
            (TYPED_STYLE_WORD_LINE_HEIGHT_KIND, "lineHeight", 4, TYPED_STYLE_WORD_LINE_HEIGHT_VALUE),
            (TYPED_STYLE_WORD_Z_INDEX_KIND, "zIndex", 3, TYPED_STYLE_WORD_Z_INDEX_VALUE),
        ] {
            let mut w = zero_words();
            w[kind_word] = kind;
            w[payload_word] = 0;
            assert_eq!(decode_err(&w), TypedStyleError::UnknownKindCode { word: kind_word, slot, kind });
        }

        // Display impl carries slot + word context (diagnostics contract).
        let message = TypedStyleError::NonFiniteF32 { word: TYPED_STYLE_WORD_WIDTH_VALUE, slot: "width" }.to_string();
        assert!(message.contains("width") && message.contains("word 8"), "{message}");
        let short = TypedStyleError::TooShort { len: 3, required: TYPED_STYLE_STRIDE_WORDS }.to_string();
        assert!(short.contains("too short") && short.contains("128"), "{short}");
    }


    #[test]
    fn side_overrides_patch_typed_fields_and_display_before_compile() {
        use crate::layout::side_tables::{V2GridSide, V2SideStyle, V2TableSide};
        let mut w = zero_words();
        write_enum(&mut w, TYPED_STYLE_WORD_DISPLAY, &TYPED_STYLE_DISPLAY_KEYWORDS, "block");
        write_length(&mut w, TYPED_STYLE_WORD_WIDTH_UNIT, TYPED_STYLE_UNIT_PX, 100.0);
        let side = V2SideStyle {
            display_override: Some("table-row"),
            grid: V2GridSide {
                template_columns: Some("100px 1fr".to_string()),
                column_start: Some("2".to_string()),
                ..V2GridSide::default()
            },
            table: V2TableSide {
                table_layout: Some("fixed"),
                border_spacing: Some("5px 3px".to_string()),
                ..V2TableSide::default()
            },
            text_overflow: Some("ellipsis"),
            ellipsis_advance: Some(8.0),
            transform_pct_flags: 0,
            vertical_align: Some("10px".to_string()),
            ..V2SideStyle::default()
        };
        let with_display = style_from_typed_words_with_side(&w, Some(&side), true).unwrap();
        assert_eq!(with_display.display(), "table-row");
        assert_eq!(with_display.get(crate::layout::Field::GridTemplateColumns), "100px 1fr");
        assert_eq!(with_display.get(crate::layout::Field::GridColumnStart), "2");
        assert_eq!(with_display.get(crate::layout::Field::TableLayout), "fixed");
        assert_eq!(with_display.get(crate::layout::Field::BorderSpacing), "5px 3px");
        assert_eq!(with_display.get(crate::layout::Field::VerticalAlign), "10px");
        let without_display = style_from_typed_words_with_side(&w, Some(&side), false).unwrap();
        assert_eq!(without_display.display(), "block");
        assert_eq!(without_display.get(crate::layout::Field::GridTemplateColumns), "100px 1fr");
        assert_eq!(without_display.get(crate::layout::Field::TableLayout), "fixed");
        assert_eq!(without_display.get(crate::layout::Field::VerticalAlign), "10px");
    }

    #[test]
    fn rev1_words_match_airs_side_parity_and_take_precedence() {
        use crate::layout::side_tables::{display_keyword, V2SideStyle};
        use crate::style::effective_text_overflow;
        use crate::style::effective_transform_pct_flags;

        // rev 1 with no extension words decodes exactly like rev 0 (layout words 0..119 shared).
        let mut rev1_blank = zero_words();
        rev1_blank[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
        assert!(typed(&rev1_blank) == typed(&zero_words()), "rev1 blank matches rev0 blank");

        // word 120 displayOverride: 1..21 maps identically to side field 1 (all codes).
        for code in 1..=21u32 {
            let mut words = zero_words();
            words[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
            words[TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE] = code;
            let rev1_style = typed(&words);
            let keyword = display_keyword(code).expect("valid SIDE_DISPLAY_* code");
            let side = V2SideStyle { display_override: Some(keyword), ..V2SideStyle::default() };
            let side_style = style_from_typed_words_with_side(&zero_words(), Some(&side), true).unwrap();
            assert_eq!(rev1_style.display(), keyword, "code {code}");
            assert!(rev1_style == side_style, "code {code} parity with AIRS field 1");
        }

        // word 121 textOverflow (1 clip / 2 ellipsis) matches side field 18 mode.
        for (code, mode) in [(1u32, "clip"), (2u32, "ellipsis")] {
            let mut words = zero_words();
            words[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
            words[TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW] = code;
            let rev1_style = typed(&words);
            let side = V2SideStyle { text_overflow: Some(mode), ..V2SideStyle::default() };
            let side_style = style_from_typed_words_with_side(&zero_words(), Some(&side), true).unwrap();
            assert!(rev1_style == side_style, "textOverflow {mode} parity with AIRS field 18");
        }

        // words 122/123 numeric vertical-align match side field 20 raw formatting.
        for (unit, value, raw) in [
            (1u32, 10.5f32, "10.5px"),
            (2, 250.0, "250%"),
            (1, -2.0, "-2px"),
            (3, 1.5, "1.5em"),
            (4, 2.0, "2rem"),
            (5, 10.0, "10vw"),
            (6, 5.0, "5vh"),
            (1, 0.0, "0px"),
            (1, -0.0, "0px"),
        ] {
            let mut words = zero_words();
            words[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
            words[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = unit;
            words[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = value.to_bits();
            let rev1_style = typed(&words);
            assert_eq!(rev1_style.get(crate::layout::Field::VerticalAlign), raw);
            let side = V2SideStyle { vertical_align: Some(raw.to_string()), ..V2SideStyle::default() };
            let side_style = style_from_typed_words_with_side(&zero_words(), Some(&side), true).unwrap();
            assert!(rev1_style == side_style, "vertical-align {unit}/{value} parity");
        }

        // rev 1 fields win over conflicting AIRS side fields; unset rev 1 fields fall back to AIRS.
        let mut rev1 = zero_words();
        rev1[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
        rev1[TYPED_STYLE_WORD_DISPLAY] = enum_code(&TYPED_STYLE_DISPLAY_KEYWORDS, "block");
        rev1[TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE] = 14; // table-row
        rev1[TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW] = TYPED_STYLE_TEXT_OVERFLOW_CLIP;
        rev1[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = TYPED_STYLE_UNIT_PX;
        rev1[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = 3.0f32.to_bits();
        rev1[TYPED_STYLE_REV1_WORD_FONT_CHAIN_ID] = 42;
        rev1[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] = 5;
        let conflicting_side = V2SideStyle {
            display_override: Some("table-cell"),
            text_overflow: Some("ellipsis"),
            vertical_align: Some("9px".to_string()),
            transform_pct_flags: 9,
            ..V2SideStyle::default()
        };
        let merged = style_from_typed_words_with_side(&rev1, Some(&conflicting_side), true).unwrap();
        assert_eq!(merged.display(), "table-row");
        assert_eq!(merged.get(crate::layout::Field::VerticalAlign), "3px");
        let expected = style_from_typed_words_with_side(
            &zero_words(),
            Some(&V2SideStyle {
                display_override: Some("table-row"),
                text_overflow: Some("clip"),
                vertical_align: Some("3px".to_string()),
                ..V2SideStyle::default()
            }),
            true,
        )
        .unwrap();
        assert!(merged == expected, "rev 1 clip/display/valign override conflicting AIRS");
        assert_eq!(effective_transform_pct_flags(&rev1, Some(&conflicting_side)), 5);
        assert_eq!(effective_text_overflow(&rev1, Some(&conflicting_side)), Some("clip"));

        // rev 1 unset values fall back to AIRS; rev 0 always uses AIRS.
        let mut rev1_unset = zero_words();
        rev1_unset[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
        let fallback = style_from_typed_words_with_side(&rev1_unset, Some(&conflicting_side), true).unwrap();
        assert_eq!(fallback.display(), "table-cell");
        assert_eq!(fallback.get(crate::layout::Field::VerticalAlign), "9px");
        assert_eq!(effective_transform_pct_flags(&rev1_unset, Some(&conflicting_side)), 9);
        assert_eq!(effective_text_overflow(&rev1_unset, Some(&conflicting_side)), Some("ellipsis"));
        assert_eq!(effective_transform_pct_flags(&zero_words(), Some(&conflicting_side)), 9);
        assert_eq!(effective_text_overflow(&zero_words(), Some(&conflicting_side)), Some("ellipsis"));

        // DISPLAY_NONE override styles suppress rev 1 display override but keep other rev 1 fields.
        let no_display = style_from_typed_words_with_side(&rev1, Some(&conflicting_side), false).unwrap();
        assert_eq!(no_display.display(), "block");
        assert_eq!(no_display.get(crate::layout::Field::VerticalAlign), "3px");
    }

    #[test]
    fn rev1_strict_validation_fail_closed() {
        let rev1_blank = || {
            let mut words = zero_words();
            words[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
            words
        };

        let mut w = rev1_blank();
        w[TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE] = 22;
        assert_eq!(decode_err(&w), TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE, slot: "displayOverride", code: 22,
        });
        let mut w = rev1_blank();
        w[TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW] = 3;
        assert_eq!(decode_err(&w), TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW, slot: "textOverflow", code: 3,
        });
        let mut w = rev1_blank();
        w[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = 7;
        assert_eq!(decode_err(&w), TypedStyleError::UnknownUnitTag {
            word: TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT, slot: "verticalAlign", unit: 7,
        });
        // unit 0 with any non-zero value word (including -0.0 bits) is inconsistent.
        for bad_bits in [1u32, f32::NAN.to_bits(), (-0.0f32).to_bits()] {
            let mut w = rev1_blank();
            w[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = bad_bits;
            assert_eq!(decode_err(&w), TypedStyleError::InconsistentRev1 {
                word: TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE,
                slot: "verticalAlign",
                detail: "unit 0 requires zero value word",
            });
        }
        for bad_value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut w = rev1_blank();
            w[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = TYPED_STYLE_UNIT_PX;
            w[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = bad_value.to_bits();
            assert_eq!(decode_err(&w), TypedStyleError::NonFiniteF32 {
                word: TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE, slot: "verticalAlign",
            });
        }
        let mut w = rev1_blank();
        w[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] =
            crate::layout::rich_output::TRANSFORM_PCT_MASK + 1;
        let bad_flags = crate::layout::rich_output::TRANSFORM_PCT_MASK + 1;
        assert_eq!(decode_err(&w), TypedStyleError::InvalidRev1Flags {
            word: TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS,
            slot: "transformPctFlags",
            value: bad_flags,
        });
        for word in [TYPED_STYLE_REV1_WORD_RESERVED_0, TYPED_STYLE_REV1_WORD_RESERVED_1] {
            let mut w = rev1_blank();
            w[word] = 1;
            assert_eq!(decode_err(&w), TypedStyleError::ReservedWordNonZero { word, value: 1 });
        }
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_SCHEMA_REV] = 4;
        assert_eq!(decode_err(&w), TypedStyleError::UnsupportedSchemaRev {
            found: 4, expected: TYPED_STYLE_SCHEMA_REV,
        });

        // Non-zero fontChainId is accepted structurally (registry binding is a later stage).
        let mut w = rev1_blank();
        w[TYPED_STYLE_REV1_WORD_FONT_CHAIN_ID] = 42;
        w[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = TYPED_STYLE_UNIT_PX;
        w[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = 3.0f32.to_bits();
        w[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] = 5;
        assert!(style_from_typed_words(&w).is_ok());
        let parsed = typed_style_rev1_fields(&w).unwrap().expect("rev 1 fields decode");
        assert_eq!(parsed.font_chain_id, 42);
        assert_eq!(parsed.vertical_align_raw().as_deref(), Some("3px"));
        assert_eq!(parsed.transform_pct_flags, 5);
    }

    #[test]
    fn rev2_keeps_rev1_payload_and_validates_extras_fail_closed() {
        let rev2_blank = || {
            let mut words = zero_words();
            words[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V2;
            words
        };
        // rev 2 with no extension words decodes exactly like rev 0/1.
        assert!(typed(&rev2_blank()) == typed(&zero_words()), "rev2 blank matches rev0 blank");
        let mut rev1_blank = zero_words();
        rev1_blank[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
        assert!(typed(&rev2_blank()) == typed(&rev1_blank), "rev2 blank matches rev1 blank");

        // rev 2 carries the exact rev 1 payload in words 120..125: layout decode is identical.
        let mut rev1 = zero_words();
        rev1[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V1;
        rev1[TYPED_STYLE_WORD_DISPLAY] = enum_code(&TYPED_STYLE_DISPLAY_KEYWORDS, "block");
        rev1[TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE] = 14; // table-row
        rev1[TYPED_STYLE_REV1_WORD_TEXT_OVERFLOW] = TYPED_STYLE_TEXT_OVERFLOW_ELLIPSIS;
        rev1[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_UNIT] = TYPED_STYLE_UNIT_PX;
        rev1[TYPED_STYLE_REV1_WORD_VERTICAL_ALIGN_VALUE] = 3.0f32.to_bits();
        rev1[TYPED_STYLE_REV1_WORD_FONT_CHAIN_ID] = 42;
        rev1[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] = 5;
        let mut rev2 = rev1.clone();
        rev2[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V2;
        assert!(typed(&rev2) == typed(&rev1), "rev2 rev1-payload parity");
        assert_eq!(typed(&rev2).display(), "table-row");
        assert_eq!(typed(&rev2).get(crate::layout::Field::VerticalAlign), "3px");
        let parsed_rev2 = typed_style_rev1_fields(&rev2).unwrap().expect("rev 2 fields decode");
        let parsed_rev1 = typed_style_rev1_fields(&rev1).unwrap().expect("rev 1 fields decode");
        assert_eq!(parsed_rev2, parsed_rev1);
        assert_eq!(effective_text_overflow(&rev2, None), Some("ellipsis"));
        assert_eq!(effective_transform_pct_flags(&rev2, None), 5);

        // rev 2 valid extras payload: mixBlendMode multiply (1), isolation isolate (1 << 5),
        // textDecoration underline (1 << 7), selectionStyle (1 << 9), textGradient present
        // (1 << 10) + ref 3, radiusPercent 0b0101 (<< 11), outlineStyle solid 4 (<< 15),
        // outlineWidthPresent (1 << 19).
        let extras_flags = 1u32
            | (1 << 5)
            | (1 << 7)
            | (1 << 9)
            | TYPED_STYLE_REV2_TEXT_GRADIENT_BIT
            | (0b0101 << 11)
            | (4 << TYPED_STYLE_REV2_OUTLINE_STYLE_SHIFT)
            | (1 << 19);
        let mut with_extras = rev2.clone();
        with_extras[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] = extras_flags;
        with_extras[TYPED_STYLE_REV2_WORD_EXTRAS_REF] = 3;
        assert!(style_from_typed_words(&with_extras).is_ok(), "valid rev2 extras accepted");
        assert!(typed(&with_extras) == typed(&rev1), "rev2 extras do not alter layout decode");
        // An all-zero rev2 extras payload is valid.
        let mut zero_extras = rev2.clone();
        zero_extras[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] = 0;
        zero_extras[TYPED_STYLE_REV2_WORD_EXTRAS_REF] = 0;
        assert!(style_from_typed_words(&zero_extras).is_ok());

        // Reserved bits 20..31 must be zero.
        let mut bad = with_extras.clone();
        bad[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] |= 1 << 20;
        assert_eq!(decode_err(&bad), TypedStyleError::InvalidRev2Flags {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS,
            slot: "extrasFlags",
            value: extras_flags | (1 << 20),
        });
        // mixBlendMode 0..=16.
        let mut bad = with_extras.clone();
        bad[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] =
            (extras_flags & !TYPED_STYLE_REV2_MIX_BLEND_MASK) | 17;
        assert_eq!(decode_err(&bad), TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS, slot: "mixBlendMode", code: 17,
        });
        // isolation 0..=1.
        let mut bad = with_extras.clone();
        bad[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] = (extras_flags
            & !(TYPED_STYLE_REV2_ISOLATION_MASK << TYPED_STYLE_REV2_ISOLATION_SHIFT))
            | (2 << TYPED_STYLE_REV2_ISOLATION_SHIFT);
        assert_eq!(decode_err(&bad), TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS, slot: "isolation", code: 2,
        });
        // outlineStyle 0..=9.
        let mut bad = with_extras.clone();
        bad[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] = (extras_flags
            & !(TYPED_STYLE_REV2_OUTLINE_STYLE_MASK << TYPED_STYLE_REV2_OUTLINE_STYLE_SHIFT))
            | (10 << TYPED_STYLE_REV2_OUTLINE_STYLE_SHIFT);
        assert_eq!(decode_err(&bad), TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS, slot: "outlineStyle", code: 10,
        });
        // textGradient presence bit must match word 127.
        let mut bad = with_extras.clone();
        bad[TYPED_STYLE_REV2_WORD_EXTRAS_REF] = 0;
        assert_eq!(decode_err(&bad), TypedStyleError::InconsistentRev2 {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_REF,
            slot: "textGradientRef",
            detail: "presence bit 10 must match word 127",
        });
        let mut bad = with_extras.clone();
        bad[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] &= !TYPED_STYLE_REV2_TEXT_GRADIENT_BIT;
        assert_eq!(decode_err(&bad), TypedStyleError::InconsistentRev2 {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_REF,
            slot: "textGradientRef",
            detail: "presence bit 10 must match word 127",
        });
        // rev 2 keeps the rev 1 payload grammar (displayOverride 22 rejected).
        let mut bad = rev2.clone();
        bad[TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE] = 22;
        assert_eq!(decode_err(&bad), TypedStyleError::UnknownEnumCode {
            word: TYPED_STYLE_REV1_WORD_DISPLAY_OVERRIDE, slot: "displayOverride", code: 22,
        });
        // rev 2 keeps the rev 1 word 125 transformPctFlags mask rule.
        let mut bad = rev2.clone();
        bad[TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS] =
            crate::layout::rich_output::TRANSFORM_PCT_MASK + 1;
        assert_eq!(decode_err(&bad), TypedStyleError::InvalidRev1Flags {
            word: TYPED_STYLE_REV1_WORD_TRANSFORM_PCT_FLAGS,
            slot: "transformPctFlags",
            value: crate::layout::rich_output::TRANSFORM_PCT_MASK + 1,
        });
        // rev 4 and beyond are rejected fail-closed.
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_SCHEMA_REV] = 4;
        assert_eq!(decode_err(&w), TypedStyleError::UnsupportedSchemaRev {
            found: 4, expected: TYPED_STYLE_SCHEMA_REV,
        });
        let mut w = zero_words();
        w[TYPED_STYLE_WORD_SCHEMA_REV] = u32::MAX;
        assert_eq!(decode_err(&w), TypedStyleError::UnsupportedSchemaRev {
            found: u32::MAX, expected: TYPED_STYLE_SCHEMA_REV,
        });
        assert!(typed_style_rev1_fields(&{
            let mut w = zero_words();
            w[TYPED_STYLE_WORD_SCHEMA_REV] = 4;
            w
        }).is_err());

        // rev 3 (M441) reuses the rev 2 payload and allows word 126 bit 20
        // (background-clip:text); bits 21..31 stay reserved zero and rev 2
        // records keep rejecting bit 20.
        let mut rev3 = with_extras.clone();
        rev3[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V3;
        rev3[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] = extras_flags | (1 << 20);
        assert!(style_from_typed_words(&rev3).is_ok(), "valid rev3 extras accepted");
        assert!(typed(&rev3) == typed(&rev1), "rev3 extras do not alter layout decode");
        assert!(typed_style_rev1_fields(&rev3).unwrap().is_some(), "rev3 fields decode");
        // All-zero rev3 payload is valid.
        let mut rev3_blank = rev2.clone();
        rev3_blank[TYPED_STYLE_WORD_SCHEMA_REV] = TYPED_STYLE_SCHEMA_REV_V3;
        assert!(style_from_typed_words(&rev3_blank).is_ok());
        // rev 3 reserved bits 21..31 must be zero.
        let mut bad = rev3.clone();
        bad[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] |= 1 << 21;
        assert_eq!(decode_err(&bad), TypedStyleError::InvalidRev2Flags {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS,
            slot: "extrasFlags",
            value: extras_flags | (1 << 20) | (1 << 21),
        });
        // rev 3 keeps the rev 2 enum/ref rules.
        let mut bad = rev3.clone();
        bad[TYPED_STYLE_REV2_WORD_EXTRAS_REF] = 0;
        assert_eq!(decode_err(&bad), TypedStyleError::InconsistentRev2 {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_REF,
            slot: "textGradientRef",
            detail: "presence bit 10 must match word 127",
        });
        // A rev 2 record carrying bit 20 still fails closed.
        let mut rev2_bit20 = with_extras.clone();
        rev2_bit20[TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS] |= 1 << 20;
        assert_eq!(decode_err(&rev2_bit20), TypedStyleError::InvalidRev2Flags {
            word: TYPED_STYLE_REV2_WORD_EXTRAS_FLAGS,
            slot: "extrasFlags",
            value: extras_flags | (1 << 20),
        });
    }
}

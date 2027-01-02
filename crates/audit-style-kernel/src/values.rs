//! CSS value parsers ported for the PoC corpus (documented subset of
//! `src/air-style/values.mjs` + `resolver.mjs` transform/transform-origin +
//! `table-style.mjs`). Every parser is fail-closed: unsupported or malformed
//! input returns `None` and the caller applies the JS cascade fallback.
//! Unsupported families are listed in `crates/audit-style-kernel/README.md`.

use std::collections::BTreeMap;


#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Color {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    pub a: f64,
}

impl Color {
    pub const BLACK: Color = Color { r: 0.0, g: 0.0, b: 0.0, a: 1.0 };
}

pub fn clamp01(v: f64) -> f64 {
    if v <= 0.0 {
        0.0
    } else if v >= 1.0 {
        1.0
    } else {
        v
    }
}

fn rgba(r: f64, g: f64, b: f64, a: f64) -> Color {
    Color {
        r: clamp01(r),
        g: clamp01(g),
        b: clamp01(b),
        a: clamp01(a),
    }
}

pub fn is_css_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c')
}

pub fn trim_ws(s: &str) -> &str {
    s.trim_matches(is_css_ws)
}

fn starts_with_ci(text: &str, prefix: &str) -> bool {
    text.len() >= prefix.len()
        && text.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

fn ascii_lower_cow<'b>(s: &str, buf: &'b mut [u8]) -> std::borrow::Cow<'b, str> {
    if s.len() <= buf.len() && s.is_ascii() {
        let bytes = s.as_bytes();
        for (i, &b) in bytes.iter().enumerate() {
            buf[i] = b.to_ascii_lowercase();
        }
        if let Ok(v) = std::str::from_utf8(&buf[..bytes.len()]) {
            return std::borrow::Cow::Borrowed(v);
        }
    }
    std::borrow::Cow::Owned(s.to_lowercase())
}

fn parse_ascii_number_chars(chars: &[char]) -> Option<f64> {
    let len = chars.len();
    let mut stack_buf = [0u8; 64];
    if len <= stack_buf.len() {
        for (i, &c) in chars.iter().enumerate() {
            if !c.is_ascii() {
                return None;
            }
            stack_buf[i] = c as u8;
        }
        let s = std::str::from_utf8(&stack_buf[..len]).ok()?;
        return s.parse().ok();
    }
    let text: String = chars.iter().collect();
    text.parse().ok()
}

struct ValueTokenIter<'a> {
    text: &'a str,
    pos: usize,
    depth: i32,
    quote: Option<char>,
}

impl<'a> ValueTokenIter<'a> {
    fn new(text: &'a str) -> Self {
        Self { text, pos: 0, depth: 0, quote: None }
    }
}

impl<'a> Iterator for ValueTokenIter<'a> {
    type Item = &'a str;

    fn next(&mut self) -> Option<&'a str> {
        let mut start = self.pos;
        let mut started = false;
        while self.pos < self.text.len() {
            let ch = self.text[self.pos..].chars().next()?;
            let clen = ch.len_utf8();
            if let Some(q) = self.quote {
                if !started {
                    start = self.pos;
                    started = true;
                }
                if ch == '\\' {
                    let next = self.pos + clen;
                    if next < self.text.len() {
                        let nch = self.text[next..].chars().next()?;
                        self.pos = next + nch.len_utf8();
                    } else {
                        self.pos = next;
                    }
                    continue;
                }
                if ch == q {
                    self.quote = None;
                }
                self.pos += clen;
                continue;
            }
            if ch == '"' || ch == '\'' {
                if !started {
                    start = self.pos;
                    started = true;
                }
                self.quote = Some(ch);
                self.pos += clen;
                continue;
            }
            if ch == '(' {
                if !started {
                    start = self.pos;
                    started = true;
                }
                self.depth += 1;
                self.pos += clen;
                continue;
            }
            if ch == ')' {
                if !started {
                    start = self.pos;
                    started = true;
                }
                self.depth = (self.depth - 1).max(0);
                self.pos += clen;
                continue;
            }
            if self.depth == 0 && is_css_ws(ch) {
                let end = self.pos;
                self.pos += clen;
                if started {
                    return Some(&self.text[start..end]);
                }
                continue;
            }
            if !started {
                start = self.pos;
                started = true;
            }
            self.pos += clen;
        }
        if started {
            Some(&self.text[start..self.pos])
        } else {
            None
        }
    }
}

struct TopLevelSplit<'a> {
    text: &'a str,
    sep: char,
    pos: usize,
    depth: i32,
    quote: Option<char>,
    done: bool,
}

impl<'a> TopLevelSplit<'a> {
    fn new(text: &'a str, sep: char) -> Self {
        Self { text, sep, pos: 0, depth: 0, quote: None, done: false }
    }
}

impl<'a> Iterator for TopLevelSplit<'a> {
    type Item = &'a str;

    fn next(&mut self) -> Option<&'a str> {
        if self.done {
            return None;
        }
        let start = self.pos;
        while self.pos < self.text.len() {
            let ch = self.text[self.pos..].chars().next()?;
            let clen = ch.len_utf8();
            if let Some(q) = self.quote {
                if ch == '\\' {
                    let next = self.pos + clen;
                    if next < self.text.len() {
                        let nch = self.text[next..].chars().next()?;
                        self.pos = next + nch.len_utf8();
                    } else {
                        self.pos = next;
                    }
                    continue;
                }
                if ch == q {
                    self.quote = None;
                }
                self.pos += clen;
                continue;
            }
            if ch == '"' || ch == '\'' {
                self.quote = Some(ch);
                self.pos += clen;
                continue;
            }
            if ch == '(' {
                self.depth += 1;
                self.pos += clen;
                continue;
            }
            if ch == ')' {
                self.depth = (self.depth - 1).max(0);
                self.pos += clen;
                continue;
            }
            if ch == self.sep && self.depth == 0 {
                let end = self.pos;
                self.pos += clen;
                return Some(&self.text[start..end]);
            }
            self.pos += clen;
        }
        self.done = true;
        Some(&self.text[start..self.pos])
    }
}

pub fn split_value_tokens(text: &str) -> Vec<String> {
    ValueTokenIter::new(text).map(str::to_string).collect()
}

pub fn split_top_level(text: &str, sep: char) -> Vec<String> {
    TopLevelSplit::new(text, sep).map(str::to_string).collect()
}

/// JS `parseFloat` prefix semantics (leading whitespace, optional sign, digits,
/// optional fraction and exponent; stops at the first invalid character).
pub fn js_parse_float(s: &str) -> f64 {
    let t = s.trim_start_matches(|c: char| c.is_whitespace());
    let bytes: Vec<char> = t.chars().collect();
    let n = bytes.len();
    let mut i = 0usize;
    if i < n && (bytes[i] == '+' || bytes[i] == '-') {
        i += 1;
    }
    let mut saw_digit = false;
    while i < n && bytes[i].is_ascii_digit() {
        i += 1;
        saw_digit = true;
    }
    if i < n && bytes[i] == '.' {
        let mut j = i + 1;
        while j < n && bytes[j].is_ascii_digit() {
            j += 1;
            saw_digit = true;
        }
        if saw_digit {
            i = j;
        }
    }
    if !saw_digit {
        return f64::NAN;
    }
    if i < n && (bytes[i] == 'e' || bytes[i] == 'E') {
        let mut j = i + 1;
        if j < n && (bytes[j] == '+' || bytes[j] == '-') {
            j += 1;
        }
        let digits_start = j;
        while j < n && bytes[j].is_ascii_digit() {
            j += 1;
        }
        if j > digits_start {
            i = j;
        }
    }
    let prefix: String = bytes[..i].iter().collect();
    prefix.parse::<f64>().unwrap_or(f64::NAN)
}

pub fn is_number_token(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() {
        return false;
    }
    let mut i = 0usize;
    if b[i] == b'+' || b[i] == b'-' {
        i += 1;
    }
    let start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let had_int = i > start;
    if i < b.len() && b[i] == b'.' {
        let dot = i;
        i += 1;
        let frac_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == frac_start && !had_int {
            let _ = dot;
            return false;
        }
        if i == frac_start && had_int {
            // trailing dot accepted by `\d+\.?\d*`
        }
    } else if !had_int {
        return false;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return false;
        }
    }
    i == b.len()
}

#[derive(Debug, Clone, PartialEq)]
pub enum LenUnit {
    Px,
    Em,
    Rem,
    Ch,
    Percent,
    Vw,
    Vh,
    Auto,
    None,
    Calc,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Length {
    pub value: f64,
    pub unit: LenUnit,
    pub expression: String,
}

impl Length {
    fn simple(value: f64, unit: LenUnit) -> Self {
        Self {
            value,
            unit,
            expression: String::new(),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct LengthCtx {
    pub parent_font_size: f64,
    pub root_font_size: f64,
    pub viewport_w: f64,
    pub viewport_h: f64,
    pub percent_base: Option<f64>,
    /// Safe-area insets `[top, right, bottom, left]` in CSS px feeding
    /// `env(safe-area-inset-*)` (M236). Defaults to zeros (desktop default);
    /// emit-time contexts intentionally leave it zero so side-table calc()
    /// evaluations mirror the JS emitter's viewport (which drops the insets
    /// during `normalizeViewport`).
    pub safe_area: [f64; 4],
}

impl LengthCtx {
    pub fn new(parent_font_size: f64, root_font_size: f64, viewport_w: f64, viewport_h: f64) -> Self {
        Self {
            parent_font_size,
            root_font_size,
            viewport_w,
            viewport_h,
            percent_base: None,
            safe_area: [0.0; 4],
        }
    }

    pub fn with_percent_base(mut self, base: f64) -> Self {
        self.percent_base = Some(base);
        self
    }

    pub fn with_safe_area(mut self, safe_area: [f64; 4]) -> Self {
        self.safe_area = safe_area;
        self
    }

    /// Mirror JS `hasUsableViewportDims`: finite width >= 0 and height >= 0
    /// (a 0x0 viewport is usable and resolves safe-area insets to 0px).
    pub fn has_usable_viewport(&self) -> bool {
        self.viewport_w.is_finite()
            && self.viewport_w >= 0.0
            && self.viewport_h.is_finite()
            && self.viewport_h >= 0.0
    }
}

fn font_size_base_or_default(raw: f64) -> f64 {
    if raw.is_finite() && raw >= 0.0 {
        raw
    } else {
        16.0
    }
}

fn percent_base_to_px(value: f64, base: f64) -> Option<f64> {
    if !value.is_finite() || !base.is_finite() {
        return None;
    }
    let product = value * base;
    let scaled = if product.is_finite() && product != 0.0 {
        product / 100.0
    } else {
        (value / 100.0) * base
    };
    if scaled.is_finite() {
        Some(if scaled == 0.0 { 0.0 } else { scaled })
    } else {
        None
    }
}

fn is_math_expression(text: &str) -> bool {
    starts_with_ci(text, "calc(")
        || starts_with_ci(text, "clamp(")
        || starts_with_ci(text, "min(")
        || starts_with_ci(text, "max(")
}

/// Scan the `LENGTH_RE` shape `NUMBER[unit]` from a trimmed token and return
/// `(value, unit_slice, numeric_text)` borrowed from the input.
fn scan_length_dimension(trimmed: &str) -> Option<(f64, &str, &str)> {
    let bytes = trimmed.as_bytes();
    let n = bytes.len();
    let mut i = 0usize;
    if i < n && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    let int_start = i;
    while i < n && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let mut had_digit = i > int_start;
    if i < n && bytes[i] == b'.' {
        let dot = i;
        i += 1;
        let frac_start = i;
        while i < n && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i > frac_start {
            had_digit = true;
        } else if dot == int_start && i == int_start + 1 {
            // ".5" requires digits after dot
        }
    }
    if !had_digit {
        return None;
    }
    if i < n && (bytes[i] == b'e' || bytes[i] == b'E') {
        let save = i;
        i += 1;
        if i < n && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < n && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            i = save;
        }
    }
    let num_end = i;
    let mut unit_end = i;
    while unit_end < n && (bytes[unit_end].is_ascii_alphabetic() || bytes[unit_end] == b'%') {
        unit_end += 1;
    }
    if unit_end != n {
        return None;
    }
    let num_str = &trimmed[..num_end];
    let value: f64 = num_str.parse().ok()?;
    if !value.is_finite() {
        return None;
    }
    let unit = &trimmed[num_end..unit_end];
    Some((value, unit, num_str))
}

fn parse_length_core(trimmed: &str) -> Option<Length> {
    if trimmed.eq_ignore_ascii_case("auto") {
        return Some(Length::simple(0.0, LenUnit::Auto));
    }
    if trimmed.eq_ignore_ascii_case("none") {
        return Some(Length::simple(0.0, LenUnit::None));
    }
    if is_math_expression(trimmed) {
        return Some(Length {
            value: 0.0,
            unit: LenUnit::Calc,
            expression: trimmed.to_string(),
        });
    }
    let (value, unit, _num_str) = scan_length_dimension(trimmed)?;
    if unit.is_empty() {
        if value != 0.0 {
            return None;
        }
        return Some(Length::simple(0.0, LenUnit::Px));
    }
    let unit_enum = if unit.eq_ignore_ascii_case("px") {
        LenUnit::Px
    } else if unit.eq_ignore_ascii_case("em") {
        LenUnit::Em
    } else if unit.eq_ignore_ascii_case("rem") {
        LenUnit::Rem
    } else if unit.eq_ignore_ascii_case("ch") {
        LenUnit::Ch
    } else if unit == "%" {
        LenUnit::Percent
    } else if unit.eq_ignore_ascii_case("vw") {
        LenUnit::Vw
    } else if unit.eq_ignore_ascii_case("vh") {
        LenUnit::Vh
    } else {
        return None;
    };
    Some(Length::simple(value, unit_enum))
}

pub fn parse_length(text: &str) -> Option<Length> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    parse_length_core(trimmed)
}

/// Replacement text for an extended-unit dimension inside a margin math
/// expression, expressed with the base units the math evaluator understands.
fn extended_math_unit_replacement(value: f64, num_text: &str, unit: &str) -> Option<String> {
    match unit {
        "in" => Some(format!("{}px", format_js_number(value * 96.0))),
        "cm" => Some(format!("{}px", format_js_number(value * 96.0 / 2.54))),
        "mm" => Some(format!("{}px", format_js_number(value * 96.0 / 25.4))),
        "q" => Some(format!("{}px", format_js_number(value * 96.0 / 101.6))),
        "pt" => Some(format!("{}px", format_js_number(value * 96.0 / 72.0))),
        "pc" => Some(format!("{}px", format_js_number(value * 16.0))),
        "vmin" | "svmin" | "lvmin" | "dvmin" => Some(format!("min({}vw, {}vh)", num_text, num_text)),
        "vmax" | "svmax" | "lvmax" | "dvmax" => Some(format!("max({}vw, {}vh)", num_text, num_text)),
        "svw" | "lvw" | "dvw" | "vi" | "svi" | "lvi" | "dvi" => Some(format!("{}vw", num_text)),
        "svh" | "lvh" | "dvh" | "vb" | "svb" | "lvb" | "dvb" => Some(format!("{}vh", num_text)),
        "ex" => Some(format!("{}em", format_js_number(value * 0.5))),
        "cap" => Some(format!("{}em", format_js_number(value * 0.7))),
        "ic" => Some(format!("{}em", format_js_number(value))),
        "lh" => Some(format!("{}em", format_js_number(value * 1.2))),
        "rlh" => Some(format!("{}rem", format_js_number(value * 1.2))),
        _ => None,
    }
}

/// Rewrite extended-unit dimensions inside a math expression to base units;
/// base units and unknown tokens stay verbatim (unknown units fail closed in
/// the evaluator).
fn rewrite_margin_math_units(expr: &str) -> String {
    let bytes = expr.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(expr.len() + 16);
    let mut i = 0usize;
    while i < n {
        let c = bytes[i];
        let prev_allows_sign = if i == 0 {
            true
        } else {
            let prev_byte = bytes[i - 1];
            !(prev_byte.is_ascii_alphanumeric() || prev_byte == b'%' || prev_byte == b')')
        };
        let signed_start = (c == b'+' || c == b'-')
            && prev_allows_sign
            && i + 1 < n
            && (bytes[i + 1].is_ascii_digit()
                || (bytes[i + 1] == b'.' && i + 2 < n && bytes[i + 2].is_ascii_digit()));
        let starts_number = c.is_ascii_digit()
            || (c == b'.' && i + 1 < n && bytes[i + 1].is_ascii_digit());
        if !signed_start && !starts_number {
            let ch = expr[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let start = i;
        if signed_start {
            i += 1;
        }
        while i < n && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i < n && bytes[i] == b'.' {
            i += 1;
            while i < n && bytes[i].is_ascii_digit() {
                i += 1;
            }
        }
        if i < n && (bytes[i] == b'e' || bytes[i] == b'E') {
            let save = i;
            i += 1;
            if i < n && (bytes[i] == b'+' || bytes[i] == b'-') {
                i += 1;
            }
            let exp_start = i;
            while i < n && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i == exp_start {
                i = save;
            }
        }
        let num_end = i;
        while i < n && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        let original = &expr[start..i];
        let num_text = &expr[start..num_end];
        let mut ubuf = [0u8; 16];
        let unit_raw = &bytes[num_end..i];
        let unit_cow: std::borrow::Cow<'_, str> = if unit_raw.len() <= ubuf.len() {
            for (idx, &b) in unit_raw.iter().enumerate() {
                ubuf[idx] = b.to_ascii_lowercase();
            }
            std::borrow::Cow::Borrowed(std::str::from_utf8(&ubuf[..unit_raw.len()]).unwrap())
        } else {
            std::borrow::Cow::Owned(expr[num_end..i].to_lowercase())
        };
        let value: f64 = num_text.parse().unwrap_or(f64::NAN);
        let replacement = if value.is_finite() {
            extended_math_unit_replacement(value, num_text, &unit_cow)
        } else {
            None
        };
        match replacement {
            Some(rep) => out.push_str(&rep),
            None => out.push_str(original),
        }
    }
    out
}

/// Margin-only extended length parser used by the cascade margin validator and
/// resolver. Accepts the base [`parse_length`] grammar plus CSS absolute units
/// (96dpi px conversion: `1in`=96px, `1cm`=96/2.54px, `1mm`=96/25.4px,
/// `1q`=96/101.6px, `1pt`=96/72px, `1pc`=16px), small/large/dynamic viewport
/// units, and font-relative/logical units mapped to the project's existing
/// fallbacks (`ex`/`ch`=0.5em, `cap`=0.7em, `ic`=1em, `lh`=1.2em,
/// `rlh`=1.2rem, `vi`/`vb`=`vw`/`vh` in horizontal writing mode). Math
/// expressions have extended unit tokens rewritten before evaluation.
/// Unknown units and malformed tokens fail closed with `None`.
pub fn parse_margin_length(text: &str) -> Option<Length> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("auto") || trimmed.eq_ignore_ascii_case("none") {
        return parse_length(trimmed);
    }
    if is_math_expression(trimmed) {
        if has_env_call(trimmed) {
            return parse_length(trimmed);
        }
        return Some(Length {
            value: 0.0,
            unit: LenUnit::Calc,
            expression: rewrite_margin_math_units(trimmed),
        });
    }
    if let Some(len) = parse_length(trimmed) {
        return Some(len);
    }
    let (value, unit, num_text) = scan_length_dimension(trimmed)?;
    let mut ubuf = [0u8; 8];
    let ub = unit.as_bytes();
    if ub.len() > ubuf.len() || !unit.is_ascii() {
        return None;
    }
    for (idx, &b) in ub.iter().enumerate() {
        ubuf[idx] = b.to_ascii_lowercase();
    }
    let len = match &ubuf[..ub.len()] {
        b"in" => Length::simple(value * 96.0, LenUnit::Px),
        b"cm" => Length::simple(value * 96.0 / 2.54, LenUnit::Px),
        b"mm" => Length::simple(value * 96.0 / 25.4, LenUnit::Px),
        b"q" => Length::simple(value * 96.0 / 101.6, LenUnit::Px),
        b"pt" => Length::simple(value * 96.0 / 72.0, LenUnit::Px),
        b"pc" => Length::simple(value * 16.0, LenUnit::Px),
        b"vmin" | b"svmin" | b"lvmin" | b"dvmin" => Length {
            value: 0.0,
            unit: LenUnit::Calc,
            expression: format!("min({}vw, {}vh)", num_text, num_text),
        },
        b"vmax" | b"svmax" | b"lvmax" | b"dvmax" => Length {
            value: 0.0,
            unit: LenUnit::Calc,
            expression: format!("max({}vw, {}vh)", num_text, num_text),
        },
        b"svw" | b"lvw" | b"dvw" | b"vi" | b"svi" | b"lvi" | b"dvi" => Length::simple(value, LenUnit::Vw),
        b"svh" | b"lvh" | b"dvh" | b"vb" | b"svb" | b"lvb" | b"dvb" => Length::simple(value, LenUnit::Vh),
        b"ex" => Length::simple(value * 0.5, LenUnit::Em),
        b"cap" => Length::simple(value * 0.7, LenUnit::Em),
        b"ic" => Length::simple(value, LenUnit::Em),
        b"lh" => Length::simple(value * 1.2, LenUnit::Em),
        b"rlh" => Length::simple(value * 1.2, LenUnit::Rem),
        _ => return None,
    };
    if !len.value.is_finite() {
        return None;
    }
    Some(len)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CalcResult {
    pub value: f64,
    pub is_length: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum TermKind {
    Num,
    Len,
}

struct CalcParser<'a> {
    chars: Vec<char>,
    pos: usize,
    vw_base: f64,
    vh_base: f64,
    parent_font_size: f64,
    root_font_size: f64,
    percent_base: f64,
    ch_base: f64,
    _marker: std::marker::PhantomData<&'a ()>,
}

impl<'a> CalcParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.chars.len() && self.chars[self.pos].is_whitespace() {
            self.pos += 1;
        }
    }

    fn parse_number(&mut self) -> Option<f64> {
        let start = self.pos;
        let mut saw_digit = false;
        while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
            self.pos += 1;
            saw_digit = true;
        }
        if self.pos < self.chars.len() && self.chars[self.pos] == '.' {
            self.pos += 1;
            while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                self.pos += 1;
                saw_digit = true;
            }
        }
        if !saw_digit {
            self.pos = start;
            return None;
        }
        if self.pos < self.chars.len() && (self.chars[self.pos] == 'e' || self.chars[self.pos] == 'E') {
            let exp_start = self.pos;
            self.pos += 1;
            if self.pos < self.chars.len() && (self.chars[self.pos] == '+' || self.chars[self.pos] == '-') {
                self.pos += 1;
            }
            if self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                    self.pos += 1;
                }
            } else {
                self.pos = exp_start;
            }
        }
        let value: f64 = parse_ascii_number_chars(&self.chars[start..self.pos])?;
        if value.is_finite() {
            Some(value)
        } else {
            None
        }
    }

    fn make_term(kind: TermKind, value: f64) -> Option<(TermKind, f64)> {
        if value.is_finite() {
            Some((kind, if value == 0.0 { 0.0 } else { value }))
        } else {
            None
        }
    }

    fn parse_number_with_unit(&mut self, sign: f64) -> Option<(TermKind, f64)> {
        if self.pos >= self.chars.len() {
            return None;
        }
        let num = self.parse_number()?;
        let signed = sign * num;
        let mut ubuf = [0u8; 4];
        let ulen;
        if self.pos < self.chars.len() && self.chars[self.pos] == '%' {
            ubuf[0] = b'%';
            ulen = 1;
            self.pos += 1;
        } else {
            let u_start = self.pos;
            while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_alphabetic() {
                self.pos += 1;
            }
            ulen = self.pos - u_start;
            if ulen > ubuf.len() {
                return None;
            }
            for (idx, &c) in self.chars[u_start..self.pos].iter().enumerate() {
                ubuf[idx] = (c as u8).to_ascii_lowercase();
            }
        }
        match &ubuf[..ulen] {
            b"" => Self::make_term(TermKind::Num, signed),
            b"px" => Self::make_term(TermKind::Len, signed),
            b"em" => Self::make_term(TermKind::Len, signed * self.parent_font_size),
            b"rem" => Self::make_term(TermKind::Len, signed * self.root_font_size),
            b"ch" => Self::make_term(TermKind::Len, signed * self.ch_base),
            b"vw" => Self::make_term(TermKind::Len, percent_base_to_px(signed, self.vw_base)?),
            b"vh" => Self::make_term(TermKind::Len, percent_base_to_px(signed, self.vh_base)?),
            b"%" => Self::make_term(TermKind::Len, percent_base_to_px(signed, self.percent_base)?),
            _ => None,
        }
    }

    fn parse_value(&mut self) -> Option<(TermKind, f64)> {
        self.skip_ws();
        if self.pos >= self.chars.len() {
            return None;
        }
        let ch = self.chars[self.pos];
        if ch == '(' {
            self.pos += 1;
            let inner = self.parse_sum()?;
            self.skip_ws();
            if self.pos >= self.chars.len() || self.chars[self.pos] != ')' {
                return None;
            }
            self.pos += 1;
            return Some(inner);
        }
        if ch == '+' || ch == '-' {
            self.pos += 1;
            let sign = if ch == '-' { -1.0 } else { 1.0 };
            return self.parse_number_with_unit(sign);
        }
        if ch.is_ascii_digit() || ch == '.' {
            return self.parse_number_with_unit(1.0);
        }
        if ch.is_ascii_alphabetic() || ch == '_' || ch == '-' {
            return self.parse_function();
        }
        None
    }

    fn parse_function(&mut self) -> Option<(TermKind, f64)> {
        let name_start = self.pos;
        while self.pos < self.chars.len() {
            let c = self.chars[self.pos];
            if c.is_ascii_alphabetic() || c.is_ascii_digit() || c == '_' || c == '-' {
                self.pos += 1;
            } else {
                break;
            }
        }
        let nlen = self.pos - name_start;
        if nlen == 0 || nlen > 5 || self.pos >= self.chars.len() || self.chars[self.pos] != '(' {
            return None;
        }
        let mut nbuf = [0u8; 5];
        for (idx, &c) in self.chars[name_start..self.pos].iter().enumerate() {
            nbuf[idx] = (c as u8).to_ascii_lowercase();
        }
        let name = match std::str::from_utf8(&nbuf[..nlen]) {
            Ok(s) => s,
            Err(_) => return None,
        };
        if name != "calc" && name != "clamp" && name != "min" && name != "max" {
            return None;
        }
        self.pos += 1;
        self.skip_ws();
        if self.pos >= self.chars.len() || self.chars[self.pos] == ')' {
            return None;
        }
        let mut args: Vec<(TermKind, f64)> = Vec::new();
        loop {
            let arg = self.parse_sum()?;
            args.push(arg);
            self.skip_ws();
            if self.pos < self.chars.len() && self.chars[self.pos] == ',' {
                self.pos += 1;
                self.skip_ws();
                continue;
            }
            if self.pos < self.chars.len() && self.chars[self.pos] == ')' {
                self.pos += 1;
                break;
            }
            return None;
        }
        if name == "calc" {
            return if args.len() == 1 { Some(args[0]) } else { None };
        }
        if name == "clamp" {
            if args.len() != 3 {
                return None;
            }
            let kind = args[0].0;
            if args[1].0 != kind || args[2].0 != kind {
                return None;
            }
            let v = args[0].1.max(args[1].1.min(args[2].1));
            return Self::make_term(kind, v);
        }
        let kind = args[0].0;
        for a in args.iter().skip(1) {
            if a.0 != kind {
                return None;
            }
        }
        let mut value = args[0].1;
        for a in args.iter().skip(1) {
            value = if name == "min" { value.min(a.1) } else { value.max(a.1) };
        }
        Self::make_term(kind, value)
    }

    fn apply_product(&self, left: (TermKind, f64), right: (TermKind, f64), is_mul: bool) -> Option<(TermKind, f64)> {
        if is_mul {
            if left.0 == TermKind::Len && right.0 == TermKind::Len {
                return None;
            }
            let kind = if left.0 == TermKind::Len || right.0 == TermKind::Len {
                TermKind::Len
            } else {
                TermKind::Num
            };
            Self::make_term(kind, left.1 * right.1)
        } else {
            if right.0 != TermKind::Num || right.1 == 0.0 {
                return None;
            }
            Self::make_term(left.0, left.1 / right.1)
        }
    }

    fn parse_product(&mut self) -> Option<(TermKind, f64)> {
        let mut left = self.parse_value()?;
        loop {
            self.skip_ws();
            if self.pos >= self.chars.len() {
                break;
            }
            let ch = self.chars[self.pos];
            if ch != '*' && ch != '/' {
                break;
            }
            self.pos += 1;
            let right = self.parse_value()?;
            left = self.apply_product(left, right, ch == '*')?;
        }
        Some(left)
    }

    fn parse_sum(&mut self) -> Option<(TermKind, f64)> {
        let mut left = self.parse_product()?;
        loop {
            self.skip_ws();
            if self.pos >= self.chars.len() {
                break;
            }
            let ch = self.chars[self.pos];
            if ch != '+' && ch != '-' {
                break;
            }
            // CSS Values 4: binary + and - require whitespace on both sides.
            let prev_ws = self.pos > 0 && self.chars[self.pos - 1].is_whitespace();
            let next_ws = self.pos + 1 < self.chars.len() && self.chars[self.pos + 1].is_whitespace();
            if self.pos == 0 || !prev_ws || !next_ws {
                return None;
            }
            self.pos += 1;
            let right = self.parse_product()?;
            if left.0 != right.0 {
                return None;
            }
            let value = if ch == '+' { left.1 + right.1 } else { left.1 - right.1 };
            left = Self::make_term(left.0, value)?;
        }
        Some(left)
    }
}

/// True when `text` contains an `env(` call token (JS
/// `SAFE_AREA_ENV_CALL_RE = /(?:^|[^A-Za-z0-9_-])env\s*\(/i`, identifier
/// boundary aware, optional whitespace between `env` and `(`).
pub fn has_env_call(text: &str) -> bool {
    let bytes = text.as_bytes();
    let n = bytes.len();
    let mut idx = 0usize;
    while idx + 3 <= n {
        if bytes[idx].eq_ignore_ascii_case(&b'e')
            && bytes[idx + 1].eq_ignore_ascii_case(&b'n')
            && bytes[idx + 2].eq_ignore_ascii_case(&b'v')
        {
            let before_ok = idx == 0 || {
                let b = bytes[idx - 1];
                !(b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            };
            let mut j = idx + 3;
            while j < n && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if before_ok && j < n && bytes[j] == b'(' {
                return true;
            }
        }
        idx += 1;
    }
    false
}

/// True when `text` starts with an `env(` call token (JS `/^env\s*\(/i`,
/// used by the filter-list length parser to route bare `env()` through the
/// calc path like `calc(env(...))`).
pub fn starts_with_env_call(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 4 || !text.is_char_boundary(3) {
        return false;
    }
    if !text[..3].eq_ignore_ascii_case("env") {
        return false;
    }
    let mut i = 3usize;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i < bytes.len() && bytes[i] == b'('
}

fn has_env_paren(text: &str) -> bool {
    let b = text.as_bytes();
    b.windows(4).any(|w| w.eq_ignore_ascii_case(b"env("))
}

fn positive_finite_or_zero(value: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        0.0
    }
}

fn camel_to_kebab(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut out = String::with_capacity(name.len() + 4);
    for (i, &ch) in chars.iter().enumerate() {
        if i > 0 && ch.is_ascii_uppercase() {
            let prev = chars[i - 1];
            if prev.is_ascii_lowercase() || prev.is_ascii_digit() {
                out.push('-');
            }
        }
        out.push(ch.to_ascii_lowercase());
    }
    out
}

/// JS `safeAreaEdgeForEnvName`: camelCase -> kebab, `_` -> `-`, lower-cased,
/// matched against the four safe-area env names. Returns the
/// `LengthCtx::safe_area` index (top=0, right=1, bottom=2, left=3).
fn safe_area_edge_for_env_name(name: &str) -> Option<usize> {
    let kebab = camel_to_kebab(trim_ws(name)).replace('_', "-").to_ascii_lowercase();
    match kebab.as_str() {
        "safe-area-inset-top" => Some(0),
        "safe-area-inset-right" => Some(1),
        "safe-area-inset-bottom" => Some(2),
        "safe-area-inset-left" => Some(3),
        _ => None,
    }
}

/// Split an `env()` call body at the first top-level comma into the trimmed
/// variable name and optional non-empty fallback text.
fn parse_env_call_body(body: &str) -> (String, Option<String>) {
    let chars: Vec<char> = body.chars().collect();
    let mut depth = 0i32;
    let mut comma: Option<usize> = None;
    for (i, &ch) in chars.iter().enumerate() {
        match ch {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => {
                comma = Some(i);
                break;
            }
            _ => {}
        }
    }
    let (name_text, fallback_text) = match comma {
        Some(idx) => (
            chars[..idx].iter().collect::<String>(),
            Some(chars[idx + 1..].iter().collect::<String>()),
        ),
        None => (body.to_string(), None),
    };
    let name = trim_ws(&name_text).to_string();
    let fallback = fallback_text.and_then(|fb| {
        let t = trim_ws(&fb).to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });
    (name, fallback)
}

/// JS `substituteSafeAreaEnvTerms`: replace every `env(...)` call in `text`
/// with `<inset>px` (known safe-area names) or its fallback text (unknown
/// names with a fallback). Returns `None` for an unterminated `env(`, or an
/// unknown name without a fallback (fail-closed). Quoted strings are copied
/// verbatim.
fn substitute_safe_area_env_terms(text: &str, ctx: &LengthCtx) -> Option<String> {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < n {
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let quote = ch;
            out.push(ch);
            i += 1;
            while i < n && chars[i] != quote {
                if chars[i] == '\\' && i + 1 < n {
                    out.push(chars[i]);
                    out.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                out.push(chars[i]);
                i += 1;
            }
            if i < n {
                out.push(chars[i]);
                i += 1;
            }
            continue;
        }
        let is_env = (ch == 'e' || ch == 'E')
            && i + 4 <= n
            && chars[i + 1].eq_ignore_ascii_case(&'n')
            && chars[i + 2].eq_ignore_ascii_case(&'v')
            && chars[i + 3] == '('
            && (i == 0 || {
                let prev = chars[i - 1];
                !(prev.is_ascii_alphanumeric() || prev == '_' || prev == '-')
            });
        if is_env {
            let mut depth = 0i32;
            let mut body_end: Option<usize> = None;
            for j in i..n {
                if chars[j] == '(' {
                    depth += 1;
                } else if chars[j] == ')' {
                    depth -= 1;
                    if depth == 0 {
                        body_end = Some(j);
                        break;
                    }
                }
            }
            let end = body_end?;
            let body: String = chars[i + 4..end].iter().collect();
            let (name, fallback) = parse_env_call_body(&body);
            match safe_area_edge_for_env_name(&name) {
                Some(edge) => {
                    let value = positive_finite_or_zero(ctx.safe_area[edge]);
                    out.push_str(&format!("{}px", value));
                }
                None => {
                    let fb = fallback?;
                    out.push_str(&fb);
                }
            }
            i = end + 1;
            continue;
        }
        out.push(ch);
        i += 1;
    }
    Some(out)
}

fn norm_zero(value: f64) -> f64 {
    if value == 0.0 {
        0.0
    } else {
        value
    }
}

fn resolve_plain_length_px_ch(text: &str, ctx: &LengthCtx, ch: Option<f64>) -> Option<f64> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    if is_math_expression(trimmed) {
        let res = evaluate_calc_core_ch(trimmed, ctx, ch)?;
        return if res.is_length && res.value.is_finite() {
            Some(norm_zero(res.value))
        } else {
            None
        };
    }
    let len = parse_length(trimmed)?;
    if len.unit == LenUnit::Calc {
        return None;
    }
    resolve_length_ch(&len, ctx, ch).map(norm_zero)
}

/// JS `resolveSafeAreaLengthPx`: resolve a plain length, a bare
/// `env(safe-area-inset-*)`, or a math expression containing `env()` terms to
/// pixels against `ctx.safe_area`. Known safe-area names read the inset
/// (0 when absent), unknown names use their fallback, unknown names without a
/// fallback and malformed calls fail closed (`None`). Mirrors the 8-round
/// nested-fallback substitution loop and the usable-viewport gate.
pub fn resolve_env_length_px(text: &str, ctx: &LengthCtx) -> Option<f64> {
    resolve_env_length_px_ch(text, ctx, None)
}

pub fn resolve_env_length_px_ch(text: &str, ctx: &LengthCtx, ch: Option<f64>) -> Option<f64> {
    if !ctx.has_usable_viewport() {
        return None;
    }
    let mut substituted = substitute_safe_area_env_terms(text, ctx)?;
    for _ in 0..8 {
        if !has_env_paren(&substituted) {
            break;
        }
        let next = substitute_safe_area_env_terms(&substituted, ctx)?;
        if next == substituted {
            break;
        }
        substituted = next;
    }
    if has_env_paren(&substituted) {
        return None;
    }
    if substituted == trim_ws(text) {
        return resolve_plain_length_px_ch(text, ctx, ch);
    }
    let res = evaluate_calc_core_ch(&substituted, ctx, ch)?;
    if res.is_length && res.value.is_finite() {
        Some(norm_zero(res.value))
    } else {
        None
    }
}

/// True when every `env()` term in `text` resolves to a safe-area inset or a
/// fallback (nested fallbacks included, bounded to 8 rounds). Used by the
/// cascade fail-closed pre-scan: unresolvable `env()` (unknown name without a
/// fallback, malformed call, unusable viewport) reports the typed unsupported
/// row error instead of silently dropping the declaration.
pub fn env_terms_resolvable(text: &str, ctx: &LengthCtx) -> bool {
    if !has_env_call(text) {
        return true;
    }
    if !ctx.has_usable_viewport() {
        return false;
    }
    let mut substituted = match substitute_safe_area_env_terms(text, ctx) {
        Some(s) => s,
        None => return false,
    };
    for _ in 0..8 {
        if !has_env_paren(&substituted) {
            break;
        }
        let next = match substitute_safe_area_env_terms(&substituted, ctx) {
            Some(s) => s,
            None => return false,
        };
        if next == substituted {
            break;
        }
        substituted = next;
    }
    !has_env_paren(&substituted)
}

pub fn evaluate_calc(text: &str, ctx: &LengthCtx) -> Option<CalcResult> {
    evaluate_calc_ch(text, ctx, None)
}

pub fn evaluate_calc_ch(text: &str, ctx: &LengthCtx, ch: Option<f64>) -> Option<CalcResult> {
    if has_env_call(text) {
        // JS `evaluateCalcInner`: any expression containing an env() call is
        // routed through resolveSafeAreaLengthPx and yields a px length.
        let value = resolve_env_length_px_ch(text, ctx, ch)?;
        if !value.is_finite() {
            return None;
        }
        return Some(CalcResult {
            value: norm_zero(value),
            is_length: true,
        });
    }
    evaluate_calc_core_ch(text, ctx, ch)
}

fn evaluate_calc_core_ch(text: &str, ctx: &LengthCtx, ch: Option<f64>) -> Option<CalcResult> {
    let source = text.trim();
    if source.is_empty() {
        return None;
    }
    let vw_base = if ctx.viewport_w.is_finite() && ctx.viewport_w >= 0.0 { ctx.viewport_w } else { 0.0 };
    let vh_base = if ctx.viewport_h.is_finite() && ctx.viewport_h >= 0.0 { ctx.viewport_h } else { 0.0 };
    let parent_font_size = font_size_base_or_default(ctx.parent_font_size);
    let root_font_size = font_size_base_or_default(ctx.root_font_size);
    let percent_base = match ctx.percent_base {
        Some(v) if v.is_finite() => v,
        _ => vw_base,
    };
    let ch_base = ch.unwrap_or(parent_font_size * 0.5);
    let mut parser = CalcParser {
        chars: source.chars().collect(),
        pos: 0,
        vw_base,
        vh_base,
        parent_font_size,
        root_font_size,
        percent_base,
        ch_base,
        _marker: std::marker::PhantomData,
    };
    let result = parser.parse_sum()?;
    parser.skip_ws();
    if parser.pos != parser.chars.len() {
        return None;
    }
    if !result.1.is_finite() {
        return None;
    }
    Some(CalcResult {
        value: result.1,
        is_length: result.0 == TermKind::Len,
    })
}

// ---------------------------------------------------------------------------
// Exact affine-in-percent decomposition of calc()/min()/max()/clamp()
// (mirrors JS `decomposeAffinePercentCalc` in src/air-style/values.mjs).
//
// A length as a function of the percentage base B (B >= 0) is a sorted
// piecewise-affine list: on [start_i, start_{i+1}) the value is
// `p_i * B / 100 + c_i`. Only a single segment is representable as one rev-0
// length row; min()/max()/clamp() with mixed percentage/px branches produce
// multiple segments and must fail closed (JS `calcLengthOrLinear` throws
// RangeError).
// ---------------------------------------------------------------------------

const AFFINE_MAX_SEGMENTS: usize = 32;
const AFFINE_EPS: f64 = 1e-12;

#[derive(Debug, Clone, Copy)]
struct AffineSeg {
    start: f64,
    p: f64,
    c: f64,
}

#[derive(Debug, Clone)]
enum AffineTerm {
    Num(f64),
    Len(Vec<AffineSeg>),
}

fn affine_finite(value: f64) -> Option<f64> {
    if value.is_finite() {
        Some(if value == 0.0 { 0.0 } else { value })
    } else {
        None
    }
}

fn affine_close(a: f64, b: f64) -> bool {
    (a - b).abs() <= AFFINE_EPS * 1.0f64.max(a.abs()).max(b.abs())
}

fn affine_len_term(segments: Vec<AffineSeg>) -> Option<Vec<AffineSeg>> {
    if segments.is_empty() || segments.len() > AFFINE_MAX_SEGMENTS {
        return None;
    }
    let mut out: Vec<AffineSeg> = Vec::with_capacity(segments.len());
    for (i, seg) in segments.iter().enumerate() {
        let start = affine_finite(seg.start)?;
        let p = affine_finite(seg.p)?;
        let c = affine_finite(seg.c)?;
        if i == 0 && start != 0.0 {
            return None;
        }
        if i > 0 && !(start > out[i - 1].start) {
            return None;
        }
        out.push(AffineSeg { start, p, c });
    }
    Some(out)
}

fn affine_const_len(px: f64) -> Option<Vec<AffineSeg>> {
    let c = affine_finite(px)?;
    affine_len_term(vec![AffineSeg { start: 0.0, p: 0.0, c }])
}

fn affine_percent_len(pct: f64) -> Option<Vec<AffineSeg>> {
    let p = affine_finite(pct)?;
    affine_len_term(vec![AffineSeg { start: 0.0, p, c: 0.0 }])
}

fn affine_push_segment(out: &mut Vec<AffineSeg>, start: f64, p: f64, c: f64) -> bool {
    if let Some(prev) = out.last() {
        if prev.start == start {
            let last = out.len() - 1;
            out[last] = AffineSeg { start, p, c };
            return true;
        }
        if affine_close(prev.p, p) && affine_close(prev.c, c) {
            return true;
        }
    }
    if out.len() >= AFFINE_MAX_SEGMENTS {
        return false;
    }
    out.push(AffineSeg { start, p, c });
    true
}

fn affine_breakpoints(a: &[AffineSeg], b: &[AffineSeg]) -> Vec<f64> {
    let mut points: Vec<f64> = Vec::with_capacity(a.len() + b.len() + 1);
    points.push(0.0);
    for seg in a {
        points.push(seg.start);
    }
    for seg in b {
        points.push(seg.start);
    }
    points.sort_by(|x, y| x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal));
    points.dedup();
    points
}

fn affine_segment_at(segs: &[AffineSeg], x: f64) -> AffineSeg {
    let mut lo = 0usize;
    let mut hi = segs.len() - 1;
    while lo < hi {
        let mid = (lo + hi + 1) >> 1;
        if segs[mid].start <= x {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    segs[lo]
}

fn affine_linear_combine(a: &[AffineSeg], b: &[AffineSeg], sign: f64) -> Option<Vec<AffineSeg>> {
    let points = affine_breakpoints(a, b);
    let mut out: Vec<AffineSeg> = Vec::new();
    for i in 0..points.len() {
        let start = points[i];
        let end = if i + 1 < points.len() { points[i + 1] } else { f64::INFINITY };
        if end <= start {
            continue;
        }
        let sa = affine_segment_at(a, start);
        let sb = affine_segment_at(b, start);
        let p = affine_finite(sa.p + sign * sb.p)?;
        let c = affine_finite(sa.c + sign * sb.c)?;
        if !affine_push_segment(&mut out, start, p, c) {
            return None;
        }
    }
    affine_len_term(out)
}

fn affine_scale(a: &[AffineSeg], factor: f64, divide: bool) -> Option<Vec<AffineSeg>> {
    let k = affine_finite(factor)?;
    if divide && k == 0.0 {
        return None;
    }
    let mut out: Vec<AffineSeg> = Vec::new();
    for seg in a {
        let p = affine_finite(if divide { seg.p / k } else { seg.p * k })?;
        let c = affine_finite(if divide { seg.c / k } else { seg.c * k })?;
        if !affine_push_segment(&mut out, seg.start, p, c) {
            return None;
        }
    }
    affine_len_term(out)
}

fn affine_min_max(a: &[AffineSeg], b: &[AffineSeg], is_min: bool) -> Option<Vec<AffineSeg>> {
    let points = affine_breakpoints(a, b);
    let mut out: Vec<AffineSeg> = Vec::new();
    for i in 0..points.len() {
        let lo = points[i];
        let hi = if i + 1 < points.len() { points[i + 1] } else { f64::INFINITY };
        if hi <= lo {
            continue;
        }
        let sa = affine_segment_at(a, lo);
        let sb = affine_segment_at(b, lo);
        let dp = sa.p - sb.p;
        let dc = sa.c - sb.c;
        let mut cuts: Vec<f64> = vec![lo];
        if !affine_close(dp, 0.0) {
            // Crossing of the two affine branches: (dp * B) / 100 + dc = 0.
            let root = (-dc * 100.0) / dp;
            let hi_abs = if hi.is_finite() { hi.abs() } else { 0.0 };
            let eps = AFFINE_EPS * 1.0f64.max(lo.abs()).max(hi_abs);
            if root.is_finite() && root > lo + eps && (!hi.is_finite() || root < hi - eps) {
                cuts.push(root);
            }
        }
        for k in 0..cuts.len() {
            let start = cuts[k];
            let end = if k + 1 < cuts.len() { cuts[k + 1] } else { hi };
            if end <= start {
                continue;
            }
            let pick_a;
            if affine_close(dp, 0.0) && affine_close(dc, 0.0) {
                pick_a = true;
            } else if affine_close(dp, 0.0) {
                pick_a = if is_min { dc <= 0.0 } else { dc >= 0.0 };
            } else {
                let finite_end = end.is_finite();
                let mut probe = if finite_end {
                    start + (end - start) / 2.0
                } else if start > 0.0 {
                    start * 2.0
                } else {
                    1.0
                };
                let mut diff = (dp * probe) / 100.0 + dc;
                if !diff.is_finite() || affine_close(diff, 0.0) {
                    probe = if finite_end {
                        start + (end - start) * 0.75
                    } else if start > 0.0 {
                        start * 1.5
                    } else {
                        1.5
                    };
                    diff = (dp * probe) / 100.0 + dc;
                    if !diff.is_finite() || affine_close(diff, 0.0) {
                        diff = dp;
                    }
                }
                pick_a = if is_min { diff <= 0.0 } else { diff >= 0.0 };
            }
            let chosen = if pick_a { sa } else { sb };
            if !affine_push_segment(&mut out, start, chosen.p, chosen.c) {
                return None;
            }
        }
    }
    affine_len_term(out)
}

struct AffineCalcParser {
    chars: Vec<char>,
    pos: usize,
    vw_base: f64,
    vh_base: f64,
    parent_font_size: f64,
    root_font_size: f64,
    ch_base: f64,
}

impl AffineCalcParser {
    fn skip_ws(&mut self) {
        while self.pos < self.chars.len() && self.chars[self.pos].is_whitespace() {
            self.pos += 1;
        }
    }

    fn parse_number(&mut self) -> Option<f64> {
        let start = self.pos;
        let mut saw_digit = false;
        while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
            self.pos += 1;
            saw_digit = true;
        }
        if self.pos < self.chars.len() && self.chars[self.pos] == '.' {
            self.pos += 1;
            while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                self.pos += 1;
                saw_digit = true;
            }
        }
        if !saw_digit {
            self.pos = start;
            return None;
        }
        if self.pos < self.chars.len() && (self.chars[self.pos] == 'e' || self.chars[self.pos] == 'E') {
            let exp_start = self.pos;
            self.pos += 1;
            if self.pos < self.chars.len() && (self.chars[self.pos] == '+' || self.chars[self.pos] == '-') {
                self.pos += 1;
            }
            if self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                    self.pos += 1;
                }
            } else {
                self.pos = exp_start;
            }
        }
        let value: f64 = parse_ascii_number_chars(&self.chars[start..self.pos])?;
        if value.is_finite() {
            Some(value)
        } else {
            None
        }
    }

    fn make_num(value: f64) -> Option<AffineTerm> {
        affine_finite(value).map(AffineTerm::Num)
    }

    fn parse_number_with_unit(&mut self, sign: f64) -> Option<AffineTerm> {
        if self.pos >= self.chars.len() {
            return None;
        }
        let num = self.parse_number()?;
        let signed = sign * num;
        let mut ubuf = [0u8; 4];
        let ulen;
        if self.pos < self.chars.len() && self.chars[self.pos] == '%' {
            ubuf[0] = b'%';
            ulen = 1;
            self.pos += 1;
        } else {
            let u_start = self.pos;
            while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_alphabetic() {
                self.pos += 1;
            }
            ulen = self.pos - u_start;
            if ulen > ubuf.len() {
                return None;
            }
            for (idx, &c) in self.chars[u_start..self.pos].iter().enumerate() {
                ubuf[idx] = (c as u8).to_ascii_lowercase();
            }
        }
        match &ubuf[..ulen] {
            b"" => Self::make_num(signed),
            b"px" => affine_const_len(signed).map(AffineTerm::Len),
            b"em" => affine_const_len(signed * self.parent_font_size).map(AffineTerm::Len),
            b"rem" => affine_const_len(signed * self.root_font_size).map(AffineTerm::Len),
            b"ch" => affine_const_len(signed * self.ch_base).map(AffineTerm::Len),
            b"vw" => affine_const_len(percent_base_to_px(signed, self.vw_base)?).map(AffineTerm::Len),
            b"vh" => affine_const_len(percent_base_to_px(signed, self.vh_base)?).map(AffineTerm::Len),
            b"%" => affine_percent_len(signed).map(AffineTerm::Len),
            _ => None,
        }
    }

    fn parse_value(&mut self) -> Option<AffineTerm> {
        self.skip_ws();
        if self.pos >= self.chars.len() {
            return None;
        }
        let ch = self.chars[self.pos];
        if ch == '(' {
            self.pos += 1;
            let inner = self.parse_sum()?;
            self.skip_ws();
            if self.pos >= self.chars.len() || self.chars[self.pos] != ')' {
                return None;
            }
            self.pos += 1;
            return Some(inner);
        }
        if ch == '+' || ch == '-' {
            self.pos += 1;
            let sign = if ch == '-' { -1.0 } else { 1.0 };
            return self.parse_number_with_unit(sign);
        }
        if ch.is_ascii_digit() || ch == '.' {
            return self.parse_number_with_unit(1.0);
        }
        if ch.is_ascii_alphabetic() || ch == '_' || ch == '-' {
            return self.parse_function();
        }
        None
    }

    fn parse_function(&mut self) -> Option<AffineTerm> {
        let name_start = self.pos;
        while self.pos < self.chars.len() {
            let c = self.chars[self.pos];
            if c.is_ascii_alphabetic() || c.is_ascii_digit() || c == '_' || c == '-' {
                self.pos += 1;
            } else {
                break;
            }
        }
        let nlen = self.pos - name_start;
        if nlen == 0 || nlen > 5 || self.pos >= self.chars.len() || self.chars[self.pos] != '(' {
            return None;
        }
        let mut nbuf = [0u8; 5];
        for (idx, &c) in self.chars[name_start..self.pos].iter().enumerate() {
            nbuf[idx] = (c as u8).to_ascii_lowercase();
        }
        let name = match std::str::from_utf8(&nbuf[..nlen]) {
            Ok(s) => s,
            Err(_) => return None,
        };
        if name != "calc" && name != "clamp" && name != "min" && name != "max" {
            return None;
        }
        self.pos += 1;
        self.skip_ws();
        if self.pos >= self.chars.len() || self.chars[self.pos] == ')' {
            return None;
        }
        let mut args: Vec<AffineTerm> = Vec::new();
        loop {
            let arg = self.parse_sum()?;
            args.push(arg);
            self.skip_ws();
            if self.pos < self.chars.len() && self.chars[self.pos] == ',' {
                self.pos += 1;
                self.skip_ws();
                continue;
            }
            if self.pos < self.chars.len() && self.chars[self.pos] == ')' {
                self.pos += 1;
                break;
            }
            return None;
        }
        if name == "calc" {
            return if args.len() == 1 { args.pop() } else { None };
        }
        let first_is_num = matches!(args[0], AffineTerm::Num(_));
        for arg in args.iter().skip(1) {
            if matches!(arg, AffineTerm::Num(_)) != first_is_num {
                return None;
            }
        }
        if first_is_num {
            let values: Vec<f64> = args
                .iter()
                .map(|arg| if let AffineTerm::Num(v) = arg { *v } else { 0.0 })
                .collect();
            if name == "clamp" {
                if values.len() != 3 {
                    return None;
                }
                return Self::make_num(values[0].max(values[1].min(values[2])));
            }
            let mut value = values[0];
            for v in values.iter().skip(1) {
                value = if name == "min" { value.min(*v) } else { value.max(*v) };
            }
            return Self::make_num(value);
        }
        let mut segs: Vec<Vec<AffineSeg>> = Vec::with_capacity(args.len());
        for arg in args {
            if let AffineTerm::Len(s) = arg {
                segs.push(s);
            } else {
                return None;
            }
        }
        if name == "clamp" {
            if segs.len() != 3 {
                return None;
            }
            let inner = affine_min_max(&segs[1], &segs[2], true)?;
            return affine_min_max(&segs[0], &inner, false).map(AffineTerm::Len);
        }
        let mut value = segs[0].clone();
        for s in segs.iter().skip(1) {
            value = affine_min_max(&value, s, name == "min")?;
        }
        Some(AffineTerm::Len(value))
    }

    fn parse_product(&mut self) -> Option<AffineTerm> {
        let mut left = self.parse_value()?;
        loop {
            self.skip_ws();
            if self.pos >= self.chars.len() {
                break;
            }
            let ch = self.chars[self.pos];
            if ch != '*' && ch != '/' {
                break;
            }
            self.pos += 1;
            let right = self.parse_value()?;
            if ch == '*' {
                left = match (&left, &right) {
                    (AffineTerm::Len(_), AffineTerm::Len(_)) => return None,
                    (AffineTerm::Num(a), AffineTerm::Num(b)) => Self::make_num(*a * *b)?,
                    (AffineTerm::Len(segs), AffineTerm::Num(n)) => {
                        AffineTerm::Len(affine_scale(segs, *n, false)?)
                    }
                    (AffineTerm::Num(n), AffineTerm::Len(segs)) => {
                        AffineTerm::Len(affine_scale(segs, *n, false)?)
                    }
                };
            } else {
                let k = match right {
                    AffineTerm::Num(k) => k,
                    AffineTerm::Len(_) => return None,
                };
                if k == 0.0 {
                    return None;
                }
                left = match left {
                    AffineTerm::Num(a) => Self::make_num(a / k)?,
                    AffineTerm::Len(segs) => AffineTerm::Len(affine_scale(&segs, k, true)?),
                };
            }
        }
        Some(left)
    }

    fn parse_sum(&mut self) -> Option<AffineTerm> {
        let mut left = self.parse_product()?;
        loop {
            self.skip_ws();
            if self.pos >= self.chars.len() {
                break;
            }
            let ch = self.chars[self.pos];
            if ch != '+' && ch != '-' {
                break;
            }
            // CSS Values 4 §10.8: binary + and - require whitespace on both sides.
            if self.pos == 0
                || !self.chars[self.pos - 1].is_whitespace()
                || self.pos + 1 >= self.chars.len()
                || !self.chars[self.pos + 1].is_whitespace()
            {
                return None;
            }
            self.pos += 1;
            let right = self.parse_product()?;
            let left_is_num = matches!(left, AffineTerm::Num(_));
            let right_is_num = matches!(right, AffineTerm::Num(_));
            if left_is_num != right_is_num {
                return None;
            }
            left = if left_is_num {
                let (AffineTerm::Num(a), AffineTerm::Num(b)) = (left, right) else {
                    return None;
                };
                Self::make_num(if ch == '+' { a + b } else { a - b })?
            } else {
                let (AffineTerm::Len(a), AffineTerm::Len(b)) = (left, right) else {
                    return None;
                };
                let sign = if ch == '+' { 1.0 } else { -1.0 };
                AffineTerm::Len(affine_linear_combine(&a, &b, sign)?)
            };
        }
        Some(left)
    }
}

/// Exact affine decomposition `pct% of base + px` for a percentage math
/// expression (JS `decomposeAffinePercentCalc`). Returns `None` for env(),
/// malformed expressions, non-length results and piecewise min/max/clamp.
pub fn decompose_affine_percent_calc(text: &str, ctx: &LengthCtx) -> Option<(f64, f64)> {
    decompose_affine_percent_calc_ch(text, ctx, None)
}

pub fn decompose_affine_percent_calc_ch(
    text: &str,
    ctx: &LengthCtx,
    ch: Option<f64>,
) -> Option<(f64, f64)> {
    if has_env_call(text) {
        return None;
    }
    let source = text.trim();
    if source.is_empty() {
        return None;
    }
    let vw_base = if ctx.viewport_w.is_finite() && ctx.viewport_w >= 0.0 { ctx.viewport_w } else { 0.0 };
    let vh_base = if ctx.viewport_h.is_finite() && ctx.viewport_h >= 0.0 { ctx.viewport_h } else { 0.0 };
    let parent_font_size = font_size_base_or_default(ctx.parent_font_size);
    let root_font_size = font_size_base_or_default(ctx.root_font_size);
    let ch_base = ch.unwrap_or(parent_font_size * 0.5);
    let mut parser = AffineCalcParser {
        chars: source.chars().collect(),
        pos: 0,
        vw_base,
        vh_base,
        parent_font_size,
        root_font_size,
        ch_base,
    };
    let result = parser.parse_sum()?;
    parser.skip_ws();
    if parser.pos != parser.chars.len() {
        return None;
    }
    let AffineTerm::Len(segs) = result else {
        return None;
    };
    if segs.len() != 1 {
        return None;
    }
    let seg = segs[0];
    let pct = affine_finite(seg.p)?;
    let px = affine_finite(seg.c)?;
    Some((pct, px))
}

pub fn resolve_length(len: &Length, ctx: &LengthCtx) -> Option<f64> {
    resolve_length_ch(len, ctx, None)
}

pub fn resolve_length_ch(len: &Length, ctx: &LengthCtx, ch: Option<f64>) -> Option<f64> {
    if len.unit == LenUnit::Calc && has_env_call(&len.expression) {
        return resolve_env_length_px_ch(&len.expression, ctx, ch);
    }
    let len_value = if len.unit == LenUnit::Calc {
        0.0
    } else if len.value.is_finite() {
        len.value
    } else {
        return None;
    };
    let parent_font_size = font_size_base_or_default(ctx.parent_font_size);
    let root_font_size = font_size_base_or_default(ctx.root_font_size);
    let vw = if ctx.viewport_w.is_finite() && ctx.viewport_w >= 0.0 { ctx.viewport_w } else { 0.0 };
    let vh = if ctx.viewport_h.is_finite() && ctx.viewport_h >= 0.0 { ctx.viewport_h } else { 0.0 };
    match len.unit {
        LenUnit::Px => Some(len_value),
        LenUnit::Em => finite_or_none(len_value * parent_font_size),
        LenUnit::Rem => finite_or_none(len_value * root_font_size),
        LenUnit::Ch => finite_or_none(len_value * ch.unwrap_or(parent_font_size * 0.5)),
        LenUnit::Percent => {
            let base = ctx.percent_base.unwrap_or(vw);
            percent_base_to_px(len_value, base)
        }
        LenUnit::Vw => percent_base_to_px(len_value, vw),
        LenUnit::Vh => percent_base_to_px(len_value, vh),
        LenUnit::Calc => {
            let calc_ctx = LengthCtx {
                parent_font_size,
                root_font_size,
                viewport_w: vw,
                viewport_h: vh,
                percent_base: Some(ctx.percent_base.unwrap_or(vw)),
                safe_area: ctx.safe_area,
            };
            let res = evaluate_calc_ch(&len.expression, &calc_ctx, ch)?;
            if res.is_length {
                Some(res.value)
            } else {
                None
            }
        }
        LenUnit::Auto | LenUnit::None => None,
    }
}

fn finite_or_none(v: f64) -> Option<f64> {
    if v.is_finite() {
        Some(if v == 0.0 { 0.0 } else { v })
    } else {
        None
    }
}

/// Resolver `resolvePxValue`: parse + resolve, auto/none -> null.
pub fn resolve_px_value(raw: &str, ctx: &LengthCtx) -> Option<f64> {
    if has_env_call(raw) {
        return resolve_env_length_px(raw, ctx);
    }
    let len = parse_length(raw)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    resolve_length(&len, ctx)
}

/// Margin cascade resolver: like [`resolve_px_value`] but also accepts the
/// extended CSS units handled by [`parse_margin_length`].
pub fn resolve_margin_px_value(raw: &str, ctx: &LengthCtx) -> Option<f64> {
    if has_env_call(raw) {
        return resolve_env_length_px(raw, ctx);
    }
    let len = parse_margin_length(raw)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    resolve_length(&len, ctx)
}

pub fn parse_number_or_percent(raw: &str, ctx: &LengthCtx) -> Option<f64> {
    let s = trim_ws(raw);
    if s.is_empty() {
        return None;
    }
    if is_math_expression(s) {
        let res = evaluate_calc(s, ctx)?;
        return if !res.is_length && res.value.is_finite() {
            Some(res.value)
        } else {
            None
        };
    }
    if let Some(prefix) = s.strip_suffix('%') {
        let n = js_parse_float(prefix);
        return if n.is_finite() { Some(n / 100.0) } else { None };
    }
    if !is_number_token(s) {
        return None;
    }
    let n: f64 = s.parse().ok()?;
    if n.is_finite() {
        Some(n)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------

fn named_color(lower: &str) -> Option<[u8; 4]> {
    Some(match lower {
        "aliceblue" => [240, 248, 255, 1],
        "antiquewhite" => [250, 235, 215, 1],
        "aqua" | "cyan" => [0, 255, 255, 1],
        "aquamarine" => [127, 255, 212, 1],
        "azure" => [240, 255, 255, 1],
        "beige" => [245, 245, 220, 1],
        "bisque" => [255, 228, 196, 1],
        "black" => [0, 0, 0, 1],
        "blanchedalmond" => [255, 235, 205, 1],
        "blue" => [0, 0, 255, 1],
        "blueviolet" => [138, 43, 226, 1],
        "brown" => [165, 42, 42, 1],
        "burlywood" => [222, 184, 135, 1],
        "cadetblue" => [95, 158, 160, 1],
        "chartreuse" => [127, 255, 0, 1],
        "chocolate" => [210, 105, 30, 1],
        "coral" => [255, 127, 80, 1],
        "cornflowerblue" => [100, 149, 237, 1],
        "cornsilk" => [255, 248, 220, 1],
        "crimson" => [220, 20, 60, 1],
        "darkblue" => [0, 0, 139, 1],
        "darkcyan" => [0, 139, 139, 1],
        "darkgoldenrod" => [184, 134, 11, 1],
        "darkgray" | "darkgrey" => [169, 169, 169, 1],
        "darkgreen" => [0, 100, 0, 1],
        "darkkhaki" => [189, 183, 107, 1],
        "darkmagenta" => [139, 0, 139, 1],
        "darkolivegreen" => [85, 107, 47, 1],
        "darkorange" => [255, 140, 0, 1],
        "darkorchid" => [153, 50, 204, 1],
        "darkred" => [139, 0, 0, 1],
        "darksalmon" => [233, 150, 122, 1],
        "darkseagreen" => [143, 188, 143, 1],
        "darkslateblue" => [72, 61, 139, 1],
        "darkslategray" | "darkslategrey" => [47, 79, 79, 1],
        "darkturquoise" => [0, 206, 209, 1],
        "darkviolet" => [148, 0, 211, 1],
        "deeppink" => [255, 20, 147, 1],
        "deepskyblue" => [0, 191, 255, 1],
        "dimgray" | "dimgrey" => [105, 105, 105, 1],
        "dodgerblue" => [30, 144, 255, 1],
        "firebrick" => [178, 34, 34, 1],
        "floralwhite" => [255, 250, 240, 1],
        "forestgreen" => [34, 139, 34, 1],
        "fuchsia" | "magenta" => [255, 0, 255, 1],
        "gainsboro" => [220, 220, 220, 1],
        "ghostwhite" => [248, 248, 255, 1],
        "gold" => [255, 215, 0, 1],
        "goldenrod" => [218, 165, 32, 1],
        "gray" | "grey" => [128, 128, 128, 1],
        "green" => [0, 128, 0, 1],
        "greenyellow" => [173, 255, 47, 1],
        "honeydew" => [240, 255, 240, 1],
        "hotpink" => [255, 105, 180, 1],
        "indianred" => [205, 92, 92, 1],
        "indigo" => [75, 0, 130, 1],
        "ivory" => [255, 255, 240, 1],
        "khaki" => [240, 230, 140, 1],
        "lavender" => [230, 230, 250, 1],
        "lavenderblush" => [255, 240, 245, 1],
        "lawngreen" => [124, 252, 0, 1],
        "lemonchiffon" => [255, 250, 205, 1],
        "lightblue" => [173, 216, 230, 1],
        "lightcoral" => [240, 128, 128, 1],
        "lightcyan" => [224, 255, 255, 1],
        "lightgoldenrodyellow" => [250, 250, 210, 1],
        "lightgray" | "lightgrey" => [211, 211, 211, 1],
        "lightgreen" => [144, 238, 144, 1],
        "lightpink" => [255, 182, 193, 1],
        "lightsalmon" => [255, 160, 122, 1],
        "lightseagreen" => [32, 178, 170, 1],
        "lightskyblue" => [135, 206, 250, 1],
        "lightslategray" | "lightslategrey" => [119, 136, 153, 1],
        "lightsteelblue" => [176, 196, 222, 1],
        "lightyellow" => [255, 255, 224, 1],
        "lime" => [0, 255, 0, 1],
        "limegreen" => [50, 205, 50, 1],
        "linen" => [250, 240, 230, 1],
        "maroon" => [128, 0, 0, 1],
        "mediumaquamarine" => [102, 205, 170, 1],
        "mediumblue" => [0, 0, 205, 1],
        "mediumorchid" => [186, 85, 211, 1],
        "mediumpurple" => [147, 112, 219, 1],
        "mediumseagreen" => [60, 179, 113, 1],
        "mediumslateblue" => [123, 104, 238, 1],
        "mediumspringgreen" => [0, 250, 154, 1],
        "mediumturquoise" => [72, 209, 204, 1],
        "mediumvioletred" => [199, 21, 133, 1],
        "midnightblue" => [25, 25, 112, 1],
        "mintcream" => [245, 255, 250, 1],
        "mistyrose" => [255, 228, 225, 1],
        "moccasin" => [255, 228, 181, 1],
        "navajowhite" => [255, 222, 173, 1],
        "navy" => [0, 0, 128, 1],
        "oldlace" => [253, 245, 230, 1],
        "olive" => [128, 128, 0, 1],
        "olivedrab" => [107, 142, 35, 1],
        "orange" => [255, 165, 0, 1],
        "orangered" => [255, 69, 0, 1],
        "orchid" => [218, 112, 214, 1],
        "palegoldenrod" => [238, 232, 170, 1],
        "palegreen" => [152, 251, 152, 1],
        "paleturquoise" => [175, 238, 238, 1],
        "palevioletred" => [219, 112, 147, 1],
        "papayawhip" => [255, 239, 213, 1],
        "peachpuff" => [255, 218, 185, 1],
        "peru" => [205, 133, 63, 1],
        "pink" => [255, 192, 203, 1],
        "plum" => [221, 160, 221, 1],
        "powderblue" => [176, 224, 230, 1],
        "purple" => [128, 0, 128, 1],
        "rebeccapurple" => [102, 51, 153, 1],
        "red" => [255, 0, 0, 1],
        "rosybrown" => [188, 143, 143, 1],
        "royalblue" => [65, 105, 225, 1],
        "saddlebrown" => [139, 69, 19, 1],
        "salmon" => [250, 128, 114, 1],
        "sandybrown" => [244, 164, 96, 1],
        "seagreen" => [46, 139, 87, 1],
        "seashell" => [255, 245, 238, 1],
        "sienna" => [160, 82, 45, 1],
        "silver" => [192, 192, 192, 1],
        "skyblue" => [135, 206, 235, 1],
        "slateblue" => [106, 90, 205, 1],
        "slategray" | "slategrey" => [112, 128, 144, 1],
        "snow" => [255, 250, 250, 1],
        "springgreen" => [0, 255, 127, 1],
        "steelblue" => [70, 130, 180, 1],
        "tan" => [210, 180, 140, 1],
        "teal" => [0, 128, 128, 1],
        "thistle" => [216, 191, 216, 1],
        "tomato" => [255, 99, 71, 1],
        "transparent" => [0, 0, 0, 0],
        "turquoise" => [64, 224, 208, 1],
        "violet" => [238, 130, 238, 1],
        "wheat" => [245, 222, 179, 1],
        "white" => [255, 255, 255, 1],
        "whitesmoke" => [245, 245, 245, 1],
        "yellow" => [255, 255, 0, 1],
        "yellowgreen" => [154, 205, 50, 1],
        _ => return None,
    })
}

fn parse_hex_color(text: &str) -> Option<Color> {
    let hex = &text[1..];
    if hex.is_empty() || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let chars: Vec<char> = hex.chars().collect();
    let hex_val = |c: char| c.to_digit(16).unwrap_or(0) as f64;
    let parse_pair = |a: char, b: char| -> f64 { (hex_val(a) * 16.0 + hex_val(b)) / 255.0 };
    match chars.len() {
        3 | 4 => {
            let r = parse_pair(chars[0], chars[0]);
            let g = parse_pair(chars[1], chars[1]);
            let b = parse_pair(chars[2], chars[2]);
            let a = if chars.len() == 4 { parse_pair(chars[3], chars[3]) } else { 1.0 };
            Some(rgba(r, g, b, a))
        }
        6 | 8 => {
            let r = parse_pair(chars[0], chars[1]);
            let g = parse_pair(chars[2], chars[3]);
            let b = parse_pair(chars[4], chars[5]);
            let a = if chars.len() == 8 { parse_pair(chars[6], chars[7]) } else { 1.0 };
            Some(rgba(r, g, b, a))
        }
        _ => None,
    }
}

fn parse_channel(token: &str) -> Option<f64> {
    let t = trim_ws(token);
    if t.is_empty() {
        return None;
    }
    if let Some(p) = t.strip_suffix('%') {
        let n = js_parse_float(p);
        if !n.is_finite() {
            return None;
        }
        return Some(clamp01(n / 100.0));
    }
    let n = js_parse_float(t);
    if !n.is_finite() {
        return None;
    }
    Some(clamp01(n / 255.0))
}

fn parse_alpha(token: &str) -> Option<f64> {
    let t = trim_ws(token);
    if t.is_empty() {
        return None;
    }
    if let Some(p) = t.strip_suffix('%') {
        let n = js_parse_float(p);
        if !n.is_finite() {
            return None;
        }
        return Some(clamp01(n / 100.0));
    }
    let n = js_parse_float(t);
    if !n.is_finite() {
        return None;
    }
    Some(clamp01(n))
}

fn parse_functional_rgb(text: &str) -> Option<Color> {
    let prefix = if starts_with_ci(text, "rgba(") {
        5
    } else if starts_with_ci(text, "rgb(") {
        4
    } else {
        return None;
    };
    if !text.ends_with(')') {
        return None;
    }
    let inner = trim_ws(&text[prefix..text.len() - 1]);
    if inner.is_empty() {
        return None;
    }
    let (rgb_part, alpha_part) = match inner.find('/') {
        Some(idx) => (trim_ws(&inner[..idx]), Some(trim_ws(&inner[idx + 1..]))),
        None => (inner, None),
    };
    let mut buf: [&str; 4] = [""; 4];
    let mut count = 0usize;
    let mut overflow = false;
    if rgb_part.contains(',') {
        for p in rgb_part.split(',') {
            if count < 4 {
                buf[count] = trim_ws(p);
            } else {
                overflow = true;
            }
            count += 1;
        }
    } else {
        for t in ValueTokenIter::new(rgb_part) {
            if count < 4 {
                buf[count] = t;
            } else {
                overflow = true;
            }
            count += 1;
        }
    }
    let mut alpha: Option<&str> = alpha_part;
    if rgb_part.contains(',') && count == 4 && !overflow && alpha.is_none() {
        alpha = Some(buf[3]);
        count = 3;
    }
    if overflow || count != 3 {
        return None;
    }
    let r = parse_channel(buf[0])?;
    let g = parse_channel(buf[1])?;
    let b = parse_channel(buf[2])?;
    let a = match alpha {
        Some(token) => parse_alpha(token)?,
        None => 1.0,
    };
    Some(rgba(r, g, b, a))
}

// ---------------------------------------------------------------------------
// CSS Color 4 functional colors (mirror src/air-style/values.mjs parseColor)
// ---------------------------------------------------------------------------

fn strict_numeric_prefix_len(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let n = b.len();
    let mut i = 0usize;
    if i < n && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let int_start = i;
    while i < n && b[i].is_ascii_digit() {
        i += 1;
    }
    let mut had_digit = i > int_start;
    if i < n && b[i] == b'.' {
        let frac_start = i + 1;
        let mut j = frac_start;
        while j < n && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > frac_start {
            had_digit = true;
            i = j;
        } else if !had_digit {
            return None;
        }
    }
    if !had_digit {
        return None;
    }
    if i < n && (b[i] == b'e' || b[i] == b'E') {
        let save = i;
        let mut j = i + 1;
        if j < n && (b[j] == b'+' || b[j] == b'-') {
            j += 1;
        }
        let exp_start = j;
        while j < n && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > exp_start {
            i = j;
        } else {
            let _ = save;
        }
    }
    Some(i)
}

fn split_functional_args(inner: &str) -> Option<(Vec<&str>, Option<&str>)> {
    let text = trim_ws(inner);
    if text.is_empty() {
        return None;
    }
    let mut rgb_part: &str = text;
    let mut alpha_part: Option<&str> = None;
    if let Some(slash) = text.find('/') {
        rgb_part = trim_ws(&text[..slash]);
        let alpha = trim_ws(&text[slash + 1..]);
        if alpha.is_empty() || alpha.contains('/') {
            return None;
        }
        alpha_part = Some(alpha);
    }
    let mut channels: Vec<&str> = Vec::with_capacity(4);
    if rgb_part.contains(',') {
        for p in rgb_part.split(',') {
            channels.push(trim_ws(p));
        }
        if channels.len() == 4 && alpha_part.is_none() {
            alpha_part = channels.pop();
        }
    } else {
        for s in rgb_part.split(|c: char| c.is_whitespace()) {
            if !s.is_empty() {
                channels.push(s);
            }
        }
    }
    Some((channels, alpha_part))
}

fn parse_alpha_token(token: &str) -> Option<f64> {
    let t = token.trim();
    if t.eq_ignore_ascii_case("none") {
        return Some(1.0);
    }
    parse_alpha(t)
}

fn parse_scaled_token(token: &str, percent_scale: f64, none_value: f64) -> Option<f64> {
    let t = token.trim();
    if t.eq_ignore_ascii_case("none") {
        return Some(none_value);
    }
    if let Some(num_part) = t.strip_suffix('%') {
        if !is_number_token(num_part) {
            return None;
        }
        let n: f64 = num_part.parse().ok()?;
        return if n.is_finite() {
            Some((n / 100.0) * percent_scale)
        } else {
            None
        };
    }
    if !is_number_token(t) {
        return None;
    }
    let n: f64 = t.parse().ok()?;
    if n.is_finite() {
        Some(n)
    } else {
        None
    }
}

fn parse_percent_token(token: &str) -> Option<f64> {
    let t = token.trim();
    if t.eq_ignore_ascii_case("none") {
        return Some(0.0);
    }
    let num_part = t.strip_suffix('%')?;
    if !is_number_token(num_part) {
        return None;
    }
    let n: f64 = num_part.parse().ok()?;
    if n.is_finite() {
        Some(n / 100.0)
    } else {
        None
    }
}

fn parse_hue_token(token: &str) -> Option<f64> {
    let t = token.trim();
    if t.eq_ignore_ascii_case("none") {
        return Some(0.0);
    }
    let end = strict_numeric_prefix_len(t)?;
    let num_part = &t[..end];
    let unit = &t[end..];
    if !is_number_token(num_part) {
        return None;
    }
    let v: f64 = num_part.parse().ok()?;
    if !v.is_finite() {
        return None;
    }
    if unit.is_empty() || unit.eq_ignore_ascii_case("deg") {
        Some(v)
    } else if unit.eq_ignore_ascii_case("turn") {
        Some(v * 360.0)
    } else if unit.eq_ignore_ascii_case("grad") {
        Some(v * 0.9)
    } else if unit.eq_ignore_ascii_case("rad") {
        Some((v * 180.0) / std::f64::consts::PI)
    } else {
        None
    }
}

fn hue_to_rgb_channel(p: f64, q: f64, t: f64) -> f64 {
    let mut x = t;
    if x < 0.0 {
        x += 1.0;
    }
    if x > 1.0 {
        x -= 1.0;
    }
    if x < 1.0 / 6.0 {
        return p + (q - p) * 6.0 * x;
    }
    if x < 1.0 / 2.0 {
        return q;
    }
    if x < 2.0 / 3.0 {
        return p + (q - p) * (2.0 / 3.0 - x) * 6.0;
    }
    p
}

fn hsl_to_rgb(h_deg: f64, s: f64, l: f64, a: f64) -> Color {
    let h = ((((h_deg % 360.0) + 360.0) % 360.0)) / 360.0;
    if s == 0.0 {
        return rgba(l, l, l, a);
    }
    let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
    let p = 2.0 * l - q;
    rgba(
        hue_to_rgb_channel(p, q, h + 1.0 / 3.0),
        hue_to_rgb_channel(p, q, h),
        hue_to_rgb_channel(p, q, h - 1.0 / 3.0),
        a,
    )
}

fn color_alpha(alpha_part: Option<&str>) -> Option<f64> {
    match alpha_part {
        None => Some(1.0),
        Some(token) => parse_alpha_token(token),
    }
}

fn functional_inner<'a>(text: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    if !text.ends_with(')') {
        return None;
    }
    let mut matched = 0usize;
    for p in prefixes {
        if starts_with_ci(text, p) {
            matched = p.len();
            break;
        }
    }
    if matched == 0 || text.len() <= matched {
        return None;
    }
    Some(&text[matched..text.len() - 1])
}

fn parse_hsl_color(text: &str) -> Option<Color> {
    let inner = functional_inner(text, &["hsla(", "hsl("])?;
    let (channels, alpha_part) = split_functional_args(inner)?;
    if channels.len() != 3 {
        return None;
    }
    let h = parse_hue_token(&channels[0])?;
    let s = parse_percent_token(&channels[1])?;
    let l = parse_percent_token(&channels[2])?;
    let a = color_alpha(alpha_part)?;
    Some(hsl_to_rgb(h, clamp01(s), clamp01(l), a))
}

fn rgb_from_hwb(h: f64, w: f64, b: f64, a: f64) -> Color {
    if w + b >= 1.0 {
        let gray = w / (w + b);
        return rgba(gray, gray, gray, a);
    }
    let pure = hsl_to_rgb(h, 1.0, 0.5, 1.0);
    let f = 1.0 - w - b;
    rgba(pure.r * f + w, pure.g * f + w, pure.b * f + w, a)
}

fn parse_hwb_color(text: &str) -> Option<Color> {
    let inner = functional_inner(text, &["hwb("])?;
    if inner.contains(',') {
        return None;
    }
    let (channels, alpha_part) = split_functional_args(inner)?;
    if channels.len() != 3 {
        return None;
    }
    let h = parse_hue_token(&channels[0])?;
    let w_raw = parse_percent_token(&channels[1])?;
    let b_raw = parse_percent_token(&channels[2])?;
    let a = color_alpha(alpha_part)?;
    Some(rgb_from_hwb(h, clamp01(w_raw), clamp01(b_raw), a))
}

fn srgb_from_linear(r: f64, g: f64, b: f64, a: f64) -> Color {
    let enc = |c: f64| -> f64 {
        if c <= 0.0031308 {
            12.92 * c
        } else {
            1.055 * c.powf(1.0 / 2.4) - 0.055
        }
    };
    rgba(enc(r), enc(g), enc(b), a)
}

fn srgb_from_oklab(l: f64, a_ch: f64, b_ch: f64, alpha: f64) -> Color {
    let l3 = (l + 0.3963377774 * a_ch + 0.2158037573 * b_ch).powf(3.0);
    let m3 = (l - 0.1055613458 * a_ch - 0.0638541728 * b_ch).powf(3.0);
    let s3 = (l - 0.0894841775 * a_ch - 1.291485548 * b_ch).powf(3.0);
    let r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
    let g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
    let b = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;
    srgb_from_linear(r, g, b, alpha)
}

fn srgb_from_lab(l100: f64, a_ch: f64, b_ch: f64, alpha: f64) -> Color {
    let fy = (l100 + 16.0) / 116.0;
    let fx = fy + a_ch / 500.0;
    let fz = fy - b_ch / 200.0;
    let eps = 216.0 / 24389.0;
    let kappa = 24389.0 / 27.0;
    let fx3 = fx.powf(3.0);
    let xr = if fx3 > eps { fx3 } else { (116.0 * fx - 16.0) / kappa };
    let yr = if l100 > kappa * eps { fy.powf(3.0) } else { l100 / kappa };
    let fz3 = fz.powf(3.0);
    let zr = if fz3 > eps { fz3 } else { (116.0 * fz - 16.0) / kappa };
    let x = xr * 0.95047;
    let y = yr;
    let z = zr * 1.08883;
    let r = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
    let g = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
    let b = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
    srgb_from_linear(r, g, b, alpha)
}

const LINEAR_SRGB_TO_XYZ_D65: [[f64; 3]; 3] = [
    [0.41245643226823603, 0.3575760762800275, 0.18043748029445011],
    [0.21267284631836203, 0.715152167154881, 0.07217499957321263],
    [0.019333904103299025, 0.11919202824322098, 0.9503040736774041],
];

fn srgb_channel_to_linear(c: f64) -> f64 {
    let abs = c.abs();
    let mag = if abs <= 0.04045 {
        abs / 12.92
    } else {
        ((abs + 0.055) / 1.055).powf(2.4)
    };
    if c < 0.0 { -mag } else { mag }
}

fn srgb_linear_channel_to_gamma(c: f64) -> f64 {
    let abs = c.abs();
    let mag = if abs <= 0.0031308 {
        12.92 * abs
    } else {
        1.055 * abs.powf(1.0 / 2.4) - 0.055
    };
    if c < 0.0 { -mag } else { mag }
}

fn oklab_from_srgb(r: f64, g: f64, b: f64) -> [f64; 3] {
    let lr = srgb_channel_to_linear(r);
    let lg = srgb_channel_to_linear(g);
    let lb = srgb_channel_to_linear(b);
    let l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
    let m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
    let s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
    let l_ = l.cbrt();
    let m_ = m.cbrt();
    let s_ = s.cbrt();
    [
        0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
        1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
        0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
    ]
}

fn lab_from_srgb(r: f64, g: f64, b: f64) -> [f64; 3] {
    let lr = srgb_channel_to_linear(r);
    let lg = srgb_channel_to_linear(g);
    let lb = srgb_channel_to_linear(b);
    let xr = (LINEAR_SRGB_TO_XYZ_D65[0][0] * lr + LINEAR_SRGB_TO_XYZ_D65[0][1] * lg + LINEAR_SRGB_TO_XYZ_D65[0][2] * lb) / 0.95047;
    let yr = LINEAR_SRGB_TO_XYZ_D65[1][0] * lr + LINEAR_SRGB_TO_XYZ_D65[1][1] * lg + LINEAR_SRGB_TO_XYZ_D65[1][2] * lb;
    let zr = (LINEAR_SRGB_TO_XYZ_D65[2][0] * lr + LINEAR_SRGB_TO_XYZ_D65[2][1] * lg + LINEAR_SRGB_TO_XYZ_D65[2][2] * lb) / 1.08883;
    let eps = 216.0 / 24389.0;
    let kappa = 24389.0 / 27.0;
    let f = |t: f64| -> f64 {
        if t > eps {
            t.cbrt()
        } else {
            (kappa * t + 16.0) / 116.0
        }
    };
    let fx = f(xr);
    let fy = f(yr);
    let fz = f(zr);
    [116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)]
}

fn normalize_hue_degrees(h: f64) -> f64 {
    ((h % 360.0) + 360.0) % 360.0
}

fn polar_coords_from_cartesian(l: f64, a: f64, b: f64, hue_epsilon: f64) -> [f64; 3] {
    let c = a.hypot(b);
    if c <= hue_epsilon {
        return [l, 0.0, f64::NAN];
    }
    [l, c, normalize_hue_degrees((b.atan2(a) * 180.0) / std::f64::consts::PI)]
}

fn oklch_from_srgb(r: f64, g: f64, b: f64) -> [f64; 3] {
    let [l, a, b_ch] = oklab_from_srgb(r, g, b);
    polar_coords_from_cartesian(l, a, b_ch, 0.000004)
}

fn lch_from_srgb(r: f64, g: f64, b: f64) -> [f64; 3] {
    let [l, a, b_ch] = lab_from_srgb(r, g, b);
    polar_coords_from_cartesian(l, a, b_ch, 0.0015)
}

fn hsl_from_srgb(r: f64, g: f64, b: f64) -> [f64; 3] {
    let eps = 1e-5;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    let d = max - min;
    if d == 0.0 || l.min(1.0 - l) <= eps {
        return [f64::NAN, 0.0, l];
    }
    let s = (max - l) / l.min(1.0 - l);
    if s <= eps {
        return [f64::NAN, 0.0, l];
    }
    let h = if max == r {
        (g - b) / d + if g < b { 6.0 } else { 0.0 }
    } else if max == g {
        (b - r) / d + 2.0
    } else {
        (r - g) / d + 4.0
    };
    [normalize_hue_degrees(h * 60.0), s, l]
}

fn hwb_from_srgb(r: f64, g: f64, b: f64) -> [f64; 3] {
    let w = r.min(g).min(b);
    let bl = 1.0 - r.max(g).max(b);
    if w + bl >= 1.0 - 1e-5 {
        return [f64::NAN, w, bl];
    }
    let h = hsl_from_srgb(r, g, b)[0];
    [h, w, bl]
}

fn parse_oklab_color(text: &str) -> Option<Color> {
    let inner = functional_inner(text, &["oklab("])?;
    if inner.contains(',') {
        return None;
    }
    let (channels, alpha_part) = split_functional_args(inner)?;
    if channels.len() != 3 {
        return None;
    }
    let l = parse_scaled_token(&channels[0], 1.0, 0.0)?;
    let ca = parse_scaled_token(&channels[1], 0.4, 0.0)?;
    let cb = parse_scaled_token(&channels[2], 0.4, 0.0)?;
    let a = color_alpha(alpha_part)?;
    Some(srgb_from_oklab(l, ca, cb, a))
}

fn parse_oklch_color(text: &str) -> Option<Color> {
    let inner = functional_inner(text, &["oklch("])?;
    if inner.contains(',') {
        return None;
    }
    let (channels, alpha_part) = split_functional_args(inner)?;
    if channels.len() != 3 {
        return None;
    }
    let l = parse_scaled_token(&channels[0], 1.0, 0.0)?;
    let c_raw = parse_scaled_token(&channels[1], 0.4, 0.0)?;
    let h = parse_hue_token(&channels[2])?;
    let a = color_alpha(alpha_part)?;
    let c = c_raw.max(0.0);
    let rad = (h * std::f64::consts::PI) / 180.0;
    Some(srgb_from_oklab(l, c * rad.cos(), c * rad.sin(), a))
}

fn parse_lab_color(text: &str) -> Option<Color> {
    let inner = functional_inner(text, &["lab("])?;
    if inner.contains(',') {
        return None;
    }
    let (channels, alpha_part) = split_functional_args(inner)?;
    if channels.len() != 3 {
        return None;
    }
    let l = parse_scaled_token(&channels[0], 100.0, 0.0)?;
    let ca = parse_scaled_token(&channels[1], 125.0, 0.0)?;
    let cb = parse_scaled_token(&channels[2], 125.0, 0.0)?;
    let a = color_alpha(alpha_part)?;
    Some(srgb_from_lab(l, ca, cb, a))
}

fn parse_lch_color(text: &str) -> Option<Color> {
    let inner = functional_inner(text, &["lch("])?;
    if inner.contains(',') {
        return None;
    }
    let (channels, alpha_part) = split_functional_args(inner)?;
    if channels.len() != 3 {
        return None;
    }
    let l = parse_scaled_token(&channels[0], 100.0, 0.0)?;
    let c_raw = parse_scaled_token(&channels[1], 150.0, 0.0)?;
    let h = parse_hue_token(&channels[2])?;
    let a = color_alpha(alpha_part)?;
    let c = c_raw.max(0.0);
    let rad = (h * std::f64::consts::PI) / 180.0;
    Some(srgb_from_lab(l, c * rad.cos(), c * rad.sin(), a))
}

const QUAL_POLAR_SPACES: [&str; 4] = ["hsl", "hwb", "lch", "oklch"];
const COLOR_MIX_HUE_METHODS: [&str; 4] = ["shorter", "longer", "increasing", "decreasing"];
const COLOR_MIX_MAX_DEPTH: usize = VAR_MAX_DEPTH;

fn has_only_percentage_math_terms(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0usize;
    let mut saw_percent = false;
    while i < chars.len() {
        let ch = chars[i];
        let is_digit_start = ch.is_ascii_digit()
            || (ch == '.' && i + 1 < chars.len() && chars[i + 1].is_ascii_digit());
        if !is_digit_start {
            i += 1;
            continue;
        }
        // consume the numeric portion (`\d+\.?\d*|\.\d+`, optional exponent)
        while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
            i += 1;
        }
        if i < chars.len() && (chars[i] == 'e' || chars[i] == 'E') {
            let mut j = i + 1;
            if j < chars.len() && (chars[j] == '+' || chars[j] == '-') {
                j += 1;
            }
            let start = j;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j > start {
                i = j;
            }
        }
        let mut unit = String::new();
        while i < chars.len() && (chars[i].is_ascii_alphabetic() || chars[i] == '%') {
            unit.push(chars[i].to_ascii_lowercase());
            i += 1;
        }
        if unit == "%" {
            saw_percent = true;
        } else if !unit.is_empty() {
            return false;
        }
    }
    saw_percent
}

fn parse_color_mix_percent_token(token: &str) -> Option<f64> {
    let tok = trim_ws(token);
    if let Some(num_part) = tok.strip_suffix('%') {
        let num_part = trim_ws(num_part);
        if is_number_token(num_part) {
            let n: f64 = num_part.parse().ok()?;
            return if n.is_finite() { Some(n) } else { None };
        }
    }
    if is_math_expression(tok) && has_only_percentage_math_terms(tok) {
        let ctx = LengthCtx {
            parent_font_size: 16.0,
            root_font_size: 16.0,
            viewport_w: 0.0,
            viewport_h: 0.0,
            percent_base: Some(100.0),
            safe_area: [0.0; 4],
        };
        let res = evaluate_calc(tok, &ctx)?;
        if !res.is_length || !res.value.is_finite() {
            return None;
        }
        return Some(res.value);
    }
    None
}

fn interpolate_hue_angle(hue_a: f64, hue_b: f64, weight_a: f64, weight_b: f64, method: &str) -> f64 {
    let a_missing = !hue_a.is_finite();
    let b_missing = !hue_b.is_finite();
    if a_missing && b_missing {
        return 0.0;
    }
    let mut h1 = normalize_hue_degrees(if a_missing { hue_b } else { hue_a });
    let mut h2 = normalize_hue_degrees(if b_missing { hue_a } else { hue_b });
    if method == "shorter" {
        if h2 - h1 > 180.0 {
            h1 += 360.0;
        } else if h2 - h1 < -180.0 {
            h2 += 360.0;
        }
    } else if method == "longer" {
        if h2 - h1 > 0.0 && h2 - h1 < 180.0 {
            h1 += 360.0;
        } else if h2 - h1 > -180.0 && h2 - h1 <= 0.0 {
            h2 += 360.0;
        }
    } else if method == "increasing" {
        if h2 < h1 {
            h2 += 360.0;
        }
    } else if method == "decreasing" {
        if h1 < h2 {
            h1 += 360.0;
        }
    }
    normalize_hue_degrees(h1 * weight_a + h2 * weight_b)
}

fn mix_color_in_space(space: &str, hue_method: &str, color_a: Color, color_b: Color, wa: f64, wb: f64, sum: f64) -> Option<Color> {
    let premul_a = color_a.a * wa + color_b.a * wb;
    let alpha_mult = (sum / 100.0).min(1.0);
    let mixed_a = premul_a * alpha_mult;
    if !(premul_a > 0.0) {
        return Some(rgba(0.0, 0.0, 0.0, 0.0));
    }
    let ca: [f64; 3];
    let cb: [f64; 3];
    let polar: bool;
    let hue_index: usize;
    match space {
        "lab" => {
            ca = lab_from_srgb(color_a.r, color_a.g, color_a.b);
            cb = lab_from_srgb(color_b.r, color_b.g, color_b.b);
            polar = false;
            hue_index = 0;
        }
        "oklab" => {
            ca = oklab_from_srgb(color_a.r, color_a.g, color_a.b);
            cb = oklab_from_srgb(color_b.r, color_b.g, color_b.b);
            polar = false;
            hue_index = 0;
        }
        "lch" => {
            ca = lch_from_srgb(color_a.r, color_a.g, color_a.b);
            cb = lch_from_srgb(color_b.r, color_b.g, color_b.b);
            polar = true;
            hue_index = 2;
        }
        "oklch" => {
            ca = oklch_from_srgb(color_a.r, color_a.g, color_a.b);
            cb = oklch_from_srgb(color_b.r, color_b.g, color_b.b);
            polar = true;
            hue_index = 2;
        }
        "hsl" => {
            ca = hsl_from_srgb(color_a.r, color_a.g, color_a.b);
            cb = hsl_from_srgb(color_b.r, color_b.g, color_b.b);
            polar = true;
            hue_index = 0;
        }
        "hwb" => {
            ca = hwb_from_srgb(color_a.r, color_a.g, color_a.b);
            cb = hwb_from_srgb(color_b.r, color_b.g, color_b.b);
            polar = true;
            hue_index = 0;
        }
        _ => return None,
    }
    let mut mixed = [0.0f64; 3];
    for i in 0..3 {
        if polar && i == hue_index {
            continue;
        }
        mixed[i] = (ca[i] * color_a.a * wa + cb[i] * color_b.a * wb) / premul_a;
    }
    if polar {
        mixed[hue_index] = interpolate_hue_angle(ca[hue_index], cb[hue_index], wa, wb, hue_method);
    }
    let out = match space {
        "lab" => srgb_from_lab(mixed[0], mixed[1], mixed[2], mixed_a),
        "oklab" => srgb_from_oklab(mixed[0], mixed[1], mixed[2], mixed_a),
        "lch" => {
            let chroma = mixed[1].max(0.0);
            let rad = (mixed[2] * std::f64::consts::PI) / 180.0;
            srgb_from_lab(mixed[0], chroma * rad.cos(), chroma * rad.sin(), mixed_a)
        }
        "oklch" => {
            let chroma = mixed[1].max(0.0);
            let rad = (mixed[2] * std::f64::consts::PI) / 180.0;
            srgb_from_oklab(mixed[0], chroma * rad.cos(), chroma * rad.sin(), mixed_a)
        }
        "hsl" => hsl_to_rgb(mixed[0], clamp01(mixed[1]), clamp01(mixed[2]), mixed_a),
        "hwb" => rgb_from_hwb(mixed[0], clamp01(mixed[1]), clamp01(mixed[2]), mixed_a),
        _ => return None,
    };
    Some(out)
}

fn parse_color_mix_method(method_text: &str) -> Option<(String, Option<String>)> {
    let tokens: Vec<String> = method_text
        .trim()
        .to_lowercase()
        .split(|c: char| c.is_whitespace())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();
    if tokens.is_empty() {
        return None;
    }
    for tok in &tokens {
        let mut chars = tok.chars();
        let first = chars.next()?;
        if !first.is_ascii_lowercase() {
            return None;
        }
        if !tok.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
            return None;
        }
    }
    if tokens[0] != "in" {
        return None;
    }
    let space_tokens = &tokens[1..];
    if space_tokens.len() == 1 {
        let space = space_tokens[0].as_str();
        if space == "srgb" {
            return Some(("gamma".to_string(), None));
        }
        if space == "srgb-linear" {
            return Some(("linear".to_string(), None));
        }
        if space == "oklab" || space == "lab" {
            return Some((space.to_string(), None));
        }
        if QUAL_POLAR_SPACES.contains(&space) {
            return Some((space.to_string(), Some("shorter".to_string())));
        }
        return None;
    }
    if space_tokens.len() == 2 {
        if space_tokens[0] != "srgb" {
            return None;
        }
        if space_tokens[1] == "linear" {
            return Some(("linear".to_string(), None));
        }
        if space_tokens[1] == "gamma" {
            return Some(("gamma".to_string(), None));
        }
        return None;
    }
    if space_tokens.len() == 3 {
        let space = space_tokens[0].as_str();
        let method = space_tokens[1].as_str();
        let hue = space_tokens[2].as_str();
        if hue != "hue" || !COLOR_MIX_HUE_METHODS.contains(&method) {
            return None;
        }
        if !QUAL_POLAR_SPACES.contains(&space) {
            return None;
        }
        return Some((space.to_string(), Some(method.to_string())));
    }
    None
}

fn parse_color_mix_side(side: &str, current: Option<Color>, depth: usize) -> Option<(Color, Option<f64>)> {
    let tokens = split_value_tokens(side);
    if tokens.is_empty() || tokens.len() > 2 {
        return None;
    }
    let mut color_token: Option<String> = None;
    let mut percent: Option<f64> = None;
    for tok in &tokens {
        if let Some(pct) = parse_color_mix_percent_token(tok) {
            if percent.is_some() {
                return None;
            }
            percent = Some(pct);
            continue;
        }
        if color_token.is_some() {
            return None;
        }
        color_token = Some(tok.clone());
    }
    let color_token = color_token?;
    let color = parse_color_depth(&color_token, current, depth + 1)?;
    if let Some(p) = percent {
        if !(p >= 0.0) {
            return None;
        }
    }
    Some((color, percent))
}

fn parse_color_mix(text: &str, current: Option<Color>, depth: usize) -> Option<Color> {
    if depth > COLOR_MIX_MAX_DEPTH {
        return None;
    }
    let trimmed = trim_ws(text);
    let lower = trimmed.to_lowercase();
    if !lower.starts_with("color-mix(") || !trimmed.ends_with(')') {
        return None;
    }
    let inner = trim_ws(&trimmed["color-mix(".len()..trimmed.len() - 1]);
    if inner.is_empty() {
        return None;
    }
    let comma = inner.find(',')?;
    let method_prefix = &inner[..comma];
    // JS: /^in\b([^,]*),/i — method starts with the word "in" (word boundary)
    if method_prefix.len() < 2 {
        return None;
    }
    let head_lower = method_prefix.to_lowercase();
    if !head_lower.starts_with("in") {
        return None;
    }
    if method_prefix.len() > 2 {
        let after = method_prefix.as_bytes()[2] as char;
        if after.is_ascii_alphanumeric() || after == '_' {
            return None;
        }
    }
    let method = parse_color_mix_method(method_prefix)?;
    let rest = &inner[comma + 1..];
    let parts: Vec<String> = split_top_level(rest, ',')
        .into_iter()
        .map(|p| trim_ws(&p).to_string())
        .collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return None;
    }
    let a = parse_color_mix_side(&parts[0], current, depth)?;
    let b = parse_color_mix_side(&parts[1], current, depth)?;
    let mut pa = a.1;
    let mut pb = b.1;
    if pa.is_none() && pb.is_none() {
        pa = Some(50.0);
        pb = Some(50.0);
    } else if pa.is_none() {
        pa = Some((100.0 - pb.unwrap()).max(0.0));
    } else if pb.is_none() {
        pb = Some((100.0 - pa.unwrap()).max(0.0));
    }
    let pa = pa?;
    let pb = pb?;
    let sum = pa + pb;
    if !(sum > 0.0) || !sum.is_finite() {
        return None;
    }
    let wa = pa / sum;
    let wb = pb / sum;
    let (interpolation, hue_method) = method;
    if interpolation != "gamma" && interpolation != "linear" {
        return mix_color_in_space(
            &interpolation,
            hue_method.as_deref().unwrap_or("shorter"),
            a.0,
            b.0,
            wa,
            wb,
            sum,
        );
    }
    let premul_a = a.0.a * wa + b.0.a * wb;
    let alpha_mult = (sum / 100.0).min(1.0);
    let mixed_a = premul_a * alpha_mult;
    let unpremultiply = |ca: f64, cb: f64| -> f64 {
        if !(premul_a > 0.0) {
            return 0.0;
        }
        (ca * a.0.a * wa + cb * b.0.a * wb) / premul_a
    };
    if interpolation == "linear" {
        let lin = |c: f64| -> f64 {
            if c <= 0.04045 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }
        };
        let mix_channel = |ca: f64, cb: f64| -> f64 {
            let la = lin(ca.max(0.0).min(1.0));
            let lb = lin(cb.max(0.0).min(1.0));
            let pre_a = la * a.0.a * wa;
            let pre_b = lb * b.0.a * wb;
            if !(premul_a > 0.0) {
                return 0.0;
            }
            let linear_mixed = (pre_a + pre_b) / premul_a;
            let clamped = linear_mixed.max(0.0).min(1.0);
            srgb_linear_channel_to_gamma(clamped)
        };
        return Some(rgba(
            mix_channel(a.0.r, b.0.r),
            mix_channel(a.0.g, b.0.g),
            mix_channel(a.0.b, b.0.b),
            mixed_a,
        ));
    }
    Some(rgba(
        unpremultiply(a.0.r, b.0.r),
        unpremultiply(a.0.g, b.0.g),
        unpremultiply(a.0.b, b.0.b),
        mixed_a,
    ))
}

const LINEAR_P3_TO_XYZ_D65: [[f64; 3]; 3] = [
    [0.4865709486482162, 0.26566769316909306, 0.1982172852343625],
    [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
    [0.0, 0.04511338185890264, 1.043944368900976],
];
const XYZ_D65_TO_LINEAR_SRGB: [[f64; 3]; 3] = [
    [3.240969941904521, -1.537383177570093, -0.498610760293],
    [-0.96924363628087, 1.87596750150772, 0.041555057407175],
    [0.055630079696993, -0.20397695888897, 1.056971514242878],
];

fn apply_matrix3(m: &[[f64; 3]; 3], x: f64, y: f64, z: f64) -> [f64; 3] {
    [
        m[0][0] * x + m[0][1] * y + m[0][2] * z,
        m[1][0] * x + m[1][1] * y + m[1][2] * z,
        m[2][0] * x + m[2][1] * y + m[2][2] * z,
    ]
}

fn parse_color_function(text: &str) -> Option<Color> {
    let inner = functional_inner(text, &["color("])?;
    if inner.contains(',') {
        return None;
    }
    let (channels, alpha_part) = split_functional_args(inner)?;
    if channels.len() != 4 {
        return None;
    }
    let space = channels[0].trim();
    let r = parse_scaled_token(channels[1], 1.0, 0.0)?;
    let g = parse_scaled_token(channels[2], 1.0, 0.0)?;
    let b = parse_scaled_token(channels[3], 1.0, 0.0)?;
    let a = color_alpha(alpha_part)?;
    if space.eq_ignore_ascii_case("srgb") {
        return Some(rgba(r, g, b, a));
    }
    if space.eq_ignore_ascii_case("srgb-linear") {
        return Some(rgba(
            srgb_linear_channel_to_gamma(r),
            srgb_linear_channel_to_gamma(g),
            srgb_linear_channel_to_gamma(b),
            a,
        ));
    }
    if space.eq_ignore_ascii_case("display-p3") {
        let xyz = apply_matrix3(
            &LINEAR_P3_TO_XYZ_D65,
            srgb_channel_to_linear(r),
            srgb_channel_to_linear(g),
            srgb_channel_to_linear(b),
        );
        let lin = apply_matrix3(&XYZ_D65_TO_LINEAR_SRGB, xyz[0], xyz[1], xyz[2]);
        return Some(rgba(
            srgb_linear_channel_to_gamma(lin[0]),
            srgb_linear_channel_to_gamma(lin[1]),
            srgb_linear_channel_to_gamma(lin[2]),
            a,
        ));
    }
    None
}

fn parse_color_depth(text: &str, current: Option<Color>, depth: usize) -> Option<Color> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("currentcolor") {
        let cur = current?;
        return Some(rgba(cur.r, cur.g, cur.b, cur.a));
    }
    if trimmed.starts_with('#') {
        return parse_hex_color(trimmed);
    }
    if starts_with_ci(trimmed, "rgb(") || starts_with_ci(trimmed, "rgba(") {
        return parse_functional_rgb(trimmed);
    }
    if starts_with_ci(trimmed, "hsl(") || starts_with_ci(trimmed, "hsla(") {
        return parse_hsl_color(trimmed);
    }
    if starts_with_ci(trimmed, "hwb(") {
        return parse_hwb_color(trimmed);
    }
    if starts_with_ci(trimmed, "oklab(") {
        return parse_oklab_color(trimmed);
    }
    if starts_with_ci(trimmed, "oklch(") {
        return parse_oklch_color(trimmed);
    }
    if starts_with_ci(trimmed, "lab(") {
        return parse_lab_color(trimmed);
    }
    if starts_with_ci(trimmed, "lch(") {
        return parse_lch_color(trimmed);
    }
    if starts_with_ci(trimmed, "color-mix(") {
        return parse_color_mix(trimmed, current, depth);
    }
    if starts_with_ci(trimmed, "color(") {
        return parse_color_function(trimmed);
    }
    let mut nbuf = [0u8; 64];
    if let Some(rgba_bytes) = named_color(&ascii_lower_cow(trimmed, &mut nbuf)) {
        return Some(rgba(
            rgba_bytes[0] as f64 / 255.0,
            rgba_bytes[1] as f64 / 255.0,
            rgba_bytes[2] as f64 / 255.0,
            rgba_bytes[3] as f64,
        ));
    }
    None
}

/// CSS Color 4 subset mirroring JS `parseColor`: `#rgb/#rgba/#rrggbb/#rrggbbaa`,
/// `rgb()/rgba()` (comma and space/slash syntax, percent channels),
/// `hsl()/hsla()`, `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()`,
/// `color(srgb|srgb-linear|display-p3 ...)`, `color-mix()` in every color
/// context (nested mixes included), the named table from `values.mjs`, and
/// `currentcolor`. Unrecognized or invalid input returns None so callers apply
/// the JS drop/default fallback.
pub fn parse_color(text: &str, current: Option<Color>) -> Option<Color> {
    parse_color_depth(text, current, 0)
}

// ---------------------------------------------------------------------------
// var() resolution
// ---------------------------------------------------------------------------

pub fn find_var_end(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut depth: i32 = 1;
    let mut quote: Option<u8> = None;
    let mut i = start;
    while i < bytes.len() {
        let ch = bytes[i];
        if let Some(q) = quote {
            if ch == b'\\' {
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == b'"' || ch == b'\'' {
            quote = Some(ch);
            i += 1;
            continue;
        }
        if ch == b'(' {
            depth += 1;
        } else if ch == b')' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

const VAR_MAX_DEPTH: usize = 10;

/// Port of `resolveVars` for lookup callbacks returning raw custom values.
pub fn resolve_vars<F>(text: &str, lookup: &F) -> Option<String>
where
    F: Fn(&str) -> Option<String> + ?Sized,
{
    fn resolve_string<F: Fn(&str) -> Option<String> + ?Sized>(
        input: &str,
        depth: usize,
        active: &mut Vec<String>,
        lookup: &F,
    ) -> Option<String> {
        if depth > VAR_MAX_DEPTH {
            return None;
        }
        let mut out = String::new();
        let bytes = input.as_bytes();
        let mut i = 0usize;
        while i < input.len() {
            let idx = match input[i..].find("var(") {
                Some(rel) => i + rel,
                None => {
                    out.push_str(&input[i..]);
                    break;
                }
            };
            if idx > 0 {
                let before = bytes[idx - 1] as char;
                if before.is_ascii_alphanumeric() || before == '_' || before == '-' {
                    out.push_str(&input[i..idx + 4]);
                    i = idx + 4;
                    continue;
                }
            }
            out.push_str(&input[i..idx]);
            let close = find_var_end(input, idx + 4)?;
            let inner = &input[idx + 4..close];
            let mut name = inner;
            let mut fallback: Option<&str> = None;
            let mut depth_paren: i32 = 0;
            let mut quote: Option<u8> = None;
            let inner_bytes = inner.as_bytes();
            let mut k = 0usize;
            while k < inner_bytes.len() {
                let ch = inner_bytes[k];
                if let Some(q) = quote {
                    if ch == b'\\' {
                        k += 2;
                        continue;
                    }
                    if ch == q {
                        quote = None;
                    }
                    k += 1;
                    continue;
                }
                if ch == b'"' || ch == b'\'' {
                    quote = Some(ch);
                    k += 1;
                    continue;
                }
                if ch == b'(' {
                    depth_paren += 1;
                } else if ch == b')' {
                    depth_paren -= 1;
                } else if ch == b',' && depth_paren == 0 {
                    name = &inner[..k];
                    fallback = Some(&inner[k + 1..]);
                    break;
                }
                k += 1;
            }
            let name = name.trim();
            let valid_name = name.starts_with("--")
                && name.len() > 2
                && name[2..].chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
            if !valid_name {
                return None;
            }
            let raw = lookup(name);
            let replacement = match raw {
                None => {
                    let fb = fallback?;
                    resolve_string(fb.trim(), depth + 1, active, lookup)?
                }
                Some(value) => {
                    if active.iter().any(|a| a == name) {
                        return None;
                    }
                    active.push(name.to_string());
                    let res = resolve_string(&value, depth + 1, active, lookup);
                    active.pop();
                    res?
                }
            };
            out.push_str(&replacement);
            i = close + 1;
        }
        Some(out)
    }
    let mut active = Vec::new();
    resolve_string(text, 0, &mut active, lookup)
}

// ---------------------------------------------------------------------------
// Shorthands
// ---------------------------------------------------------------------------

pub fn is_known_shorthand(prop: &str) -> bool {
    matches!(
        prop,
        "margin"
            | "padding"
            | "inset"
            | "border-width"
            | "border-radius"
            | "overflow"
            | "flex"
            | "gap"
            | "grid-gap"
            | "border"
            | "border-top"
            | "border-right"
            | "border-bottom"
            | "border-left"
            | "text-stroke"
            | "background"
            | "animation"
            | "transition"
            | "grid-column"
            | "grid-row"
            | "grid-area"
            | "grid-template"
            | "font"
            | "place-items"
            | "place-self"
    )
}

pub fn shorthand_longhands(prop: &str) -> Vec<&'static str> {
    match prop {
        "animation" => ANIMATION_LONGHAND_PROPS.to_vec(),
        "transition" => TRANSITION_LONGHAND_PROPS.to_vec(),
        "margin" => vec!["margin-top", "margin-right", "margin-bottom", "margin-left"],
        "padding" => vec!["padding-top", "padding-right", "padding-bottom", "padding-left"],
        "inset" => vec!["top", "right", "bottom", "left"],
        "border-width" => vec![
            "border-top-width",
            "border-right-width",
            "border-bottom-width",
            "border-left-width",
        ],
        "border-radius" => vec![
            "border-top-left-radius",
            "border-top-right-radius",
            "border-bottom-right-radius",
            "border-bottom-left-radius",
        ],
        "border" => vec![
            "border-top-width", "border-top-style", "border-top-color",
            "border-right-width", "border-right-style", "border-right-color",
            "border-bottom-width", "border-bottom-style", "border-bottom-color",
            "border-left-width", "border-left-style", "border-left-color",
        ],
        "border-top" => vec!["border-top-width", "border-top-style", "border-top-color"],
        "border-right" => vec!["border-right-width", "border-right-style", "border-right-color"],
        "border-bottom" => vec!["border-bottom-width", "border-bottom-style", "border-bottom-color"],
        "border-left" => vec!["border-left-width", "border-left-style", "border-left-color"],
        "flex" => vec!["flex-grow", "flex-shrink", "flex-basis"],
        "gap" | "grid-gap" => vec!["row-gap", "column-gap"],
        "grid-column" => vec!["grid-column-start", "grid-column-end"],
        "grid-row" => vec!["grid-row-start", "grid-row-end"],
        "grid-area" => vec![
            "grid-row-start",
            "grid-column-start",
            "grid-row-end",
            "grid-column-end",
        ],
        "grid-template" => vec!["grid-template-rows", "grid-template-columns"],
        "font" => vec![
            "font-style",
            "font-size",
            "font-weight",
            "font-family",
            "line-height",
        ],
        "place-items" => vec!["align-items", "justify-items"],
        "place-self" => vec!["align-self", "justify-self"],
        "overflow" => vec!["overflow-x", "overflow-y"],
        "text-stroke" => vec!["text-stroke-width", "text-stroke-color"],
        "background" => vec![
            "background-image",
            "background-position",
            "background-size",
            "background-repeat",
            "background-attachment",
            "background-origin",
            "background-clip",
            "background-color",
        ],
        _ => Vec::new(),
    }
}

fn expand_trbl(keys: &[&'static str], value: &str) -> Option<Vec<(String, String)>> {
    let mut buf: [&str; 5] = [""; 5];
    let mut count = 0usize;
    for tok in ValueTokenIter::new(value) {
        if count < 5 {
            buf[count] = tok;
        }
        count += 1;
    }
    if count == 0 || count > 4 {
        return None;
    }
    let tokens = &buf[..count];
    if tokens.iter().any(|t| t.contains('/')) {
        return None;
    }
    let (t, r, b, l) = match tokens.len() {
        1 => (tokens[0], tokens[0], tokens[0], tokens[0]),
        2 => (tokens[0], tokens[1], tokens[0], tokens[1]),
        3 => (tokens[0], tokens[1], tokens[2], tokens[1]),
        _ => (tokens[0], tokens[1], tokens[2], tokens[3]),
    };
    Some(vec![
        (keys[0].to_string(), t.to_string()),
        (keys[1].to_string(), r.to_string()),
        (keys[2].to_string(), b.to_string()),
        (keys[3].to_string(), l.to_string()),
    ])
}

fn flex_factor_value(text: &str) -> Option<String> {
    let s = trim_ws(text);
    if !is_number_token(s) {
        return None;
    }
    let n: f64 = s.parse().ok()?;
    if n.is_finite() && n >= 0.0 {
        Some(s.to_string())
    } else {
        None
    }
}

pub fn parse_flex_basis(text: &str) -> Option<FlexBasis> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("auto") {
        return Some(FlexBasis::Auto);
    }
    if trimmed.eq_ignore_ascii_case("content") {
        return Some(FlexBasis::Content);
    }
    let len = parse_length(trimmed)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    if len.unit == LenUnit::Calc {
        if !check_math_expression_valid(&len.expression) || check_math_provably_negative(&len.expression) {
            return None;
        }
        return Some(FlexBasis::Calc { expression: len.expression });
    }
    if !(len.value >= 0.0) {
        return None;
    }
    Some(FlexBasis::Length {
        value: len.value,
        unit: len.unit,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub enum FlexBasis {
    Auto,
    Content,
    Length { value: f64, unit: LenUnit },
    Calc { expression: String },
}

fn expand_flex(value: &str) -> Option<Vec<(String, String)>> {
    let trimmed = trim_ws(value);
    if trimmed.eq_ignore_ascii_case("none") {
        return Some(vec![
            ("flex-grow".into(), "0".into()),
            ("flex-shrink".into(), "0".into()),
            ("flex-basis".into(), "auto".into()),
        ]);
    }
    if trimmed.eq_ignore_ascii_case("auto") {
        return Some(vec![
            ("flex-grow".into(), "1".into()),
            ("flex-shrink".into(), "1".into()),
            ("flex-basis".into(), "auto".into()),
        ]);
    }
    if trimmed.eq_ignore_ascii_case("initial") {
        return Some(vec![
            ("flex-grow".into(), "0".into()),
            ("flex-shrink".into(), "1".into()),
            ("flex-basis".into(), "auto".into()),
        ]);
    }
    let tokens = split_value_tokens(value);
    match tokens.len() {
        1 => {
            if let Some(grow) = flex_factor_value(&tokens[0]) {
                return Some(vec![
                    ("flex-grow".into(), grow),
                    ("flex-shrink".into(), "1".into()),
                    ("flex-basis".into(), "0%".into()),
                ]);
            }
            if parse_flex_basis(&tokens[0]).is_some() {
                return Some(vec![
                    ("flex-grow".into(), "1".into()),
                    ("flex-shrink".into(), "1".into()),
                    ("flex-basis".into(), tokens[0].clone()),
                ]);
            }
            None
        }
        2 => {
            let grow = flex_factor_value(&tokens[0])?;
            if let Some(shrink) = flex_factor_value(&tokens[1]) {
                return Some(vec![
                    ("flex-grow".into(), grow),
                    ("flex-shrink".into(), shrink),
                    ("flex-basis".into(), "0%".into()),
                ]);
            }
            if parse_flex_basis(&tokens[1]).is_some() {
                return Some(vec![
                    ("flex-grow".into(), grow),
                    ("flex-shrink".into(), "1".into()),
                    ("flex-basis".into(), tokens[1].clone()),
                ]);
            }
            None
        }
        3 => {
            let grow = flex_factor_value(&tokens[0])?;
            let shrink = flex_factor_value(&tokens[1])?;
            if parse_flex_basis(&tokens[2]).is_some() {
                return Some(vec![
                    ("flex-grow".into(), grow),
                    ("flex-shrink".into(), shrink),
                    ("flex-basis".into(), tokens[2].clone()),
                ]);
            }
            None
        }
        _ => None,
    }
}

fn expand_gap(value: &str) -> Option<Vec<(String, String)>> {
    let mut buf: [&str; 3] = [""; 3];
    let mut count = 0usize;
    for tok in ValueTokenIter::new(value) {
        if count < 3 {
            buf[count] = tok;
        }
        count += 1;
    }
    if count == 0 || count > 2 {
        return None;
    }
    Some(vec![
        ("row-gap".to_string(), buf[0].to_string()),
        (
            "column-gap".to_string(),
            if count == 2 { buf[1].to_string() } else { buf[0].to_string() },
        ),
    ])
}

fn expand_border(prop: &str, value: &str, current: Option<Color>) -> Option<Vec<(String, String)>> {
    let mut buf: [&str; 4] = [""; 4];
    let mut count = 0usize;
    for tok in ValueTokenIter::new(value) {
        if count < 4 {
            buf[count] = tok;
        }
        count += 1;
    }
    if count == 0 || count > 3 {
        return None;
    }
    let mut width = "medium";
    let mut style = "none";
    let mut color = "currentcolor";
    let mut has_width = false;
    let mut has_style = false;
    let mut has_color = false;
    for &tok in &buf[..count] {
        let mut lbuf = [0u8; 64];
        let low = ascii_lower_cow(tok, &mut lbuf);
        if matches!(low.as_ref(), "none" | "hidden" | "solid" | "dashed" | "dotted" | "double" | "groove" | "ridge" | "inset" | "outset") {
            if has_style {
                return None;
            }
            style = tok;
            has_style = true;
            continue;
        }
        if matches!(low.as_ref(), "thin" | "medium" | "thick") {
            if has_width {
                return None;
            }
            width = tok;
            has_width = true;
            continue;
        }
        let len = parse_length(tok);
        if let Some(l) = len {
            if l.unit != LenUnit::Auto && l.unit != LenUnit::None {
                if has_width {
                    return None;
                }
                width = tok;
                has_width = true;
                continue;
            }
        }
        if low.as_ref() == "currentcolor" || parse_color(tok, current).is_some() {
            if has_color {
                return None;
            }
            color = tok;
            has_color = true;
            continue;
        }
        return None;
    }
    let sides: Vec<&str> = match prop {
        "border" => vec!["top", "right", "bottom", "left"],
        "border-top" => vec!["top"],
        "border-right" => vec!["right"],
        "border-bottom" => vec!["bottom"],
        _ => vec!["left"],
    };
    let mut out = Vec::new();
    for side in sides {
        out.push((format!("border-{side}-width"), width.to_string()));
        out.push((format!("border-{side}-style"), style.to_string()));
        out.push((format!("border-{side}-color"), color.to_string()));
    }
    Some(out)
}

fn expand_text_stroke(value: &str) -> Option<Vec<(String, String)>> {
    let mut buf: [&str; 3] = [""; 3];
    let mut count = 0usize;
    for tok in ValueTokenIter::new(value) {
        if count < 3 {
            buf[count] = tok;
        }
        count += 1;
    }
    if count == 0 || count > 2 {
        return None;
    }
    let mut width: Option<&str> = None;
    let mut color: Option<&str> = None;
    for &tok in &buf[..count] {
        if tok.eq_ignore_ascii_case("currentcolor") {
            if color.is_some() {
                return None;
            }
            color = Some(tok);
            continue;
        }
        if parse_color(tok, None).is_some() {
            if color.is_some() {
                return None;
            }
            color = Some(tok);
            continue;
        }
        if width.is_some() {
            return None;
        }
        let len = parse_length(tok)?;
        if matches!(len.unit, LenUnit::Auto | LenUnit::None | LenUnit::Percent) {
            return None;
        }
        if len.unit == LenUnit::Calc {
            if !check_math_expression_valid(&len.expression) || check_math_provably_negative(&len.expression) {
                return None;
            }
        } else if !(len.value >= 0.0) {
            return None;
        }
        width = Some(tok);
    }
    if width.is_none() && color.is_none() {
        return None;
    }
    Some(vec![
        (
            "text-stroke-width".to_string(),
            width.unwrap_or("0").to_string(),
        ),
        (
            "text-stroke-color".to_string(),
            color.unwrap_or("currentcolor").to_string(),
        ),
    ])
}

pub fn expand_shorthand(prop: &str, value: &str, current: Option<Color>) -> Option<Vec<(String, String)>> {
    let p = trim_ws(prop).to_lowercase();
    let v = trim_ws(value);
    if v.is_empty() || v.to_lowercase().contains("var(") {
        return None;
    }
    match p.as_str() {
        "margin" => expand_trbl(&["margin-top", "margin-right", "margin-bottom", "margin-left"], v),
        "padding" => expand_trbl(&["padding-top", "padding-right", "padding-bottom", "padding-left"], v),
        "inset" => expand_trbl(&["top", "right", "bottom", "left"], v),
        "border-width" => expand_trbl(
            &["border-top-width", "border-right-width", "border-bottom-width", "border-left-width"],
            v,
        ),
        "border-radius" => expand_trbl(
            &[
                "border-top-left-radius",
                "border-top-right-radius",
                "border-bottom-right-radius",
                "border-bottom-left-radius",
            ],
            v,
        ),
        "flex" => expand_flex(v),
        "gap" | "grid-gap" => expand_gap(v),
        "overflow" => {
            let tokens = split_value_tokens(v);
            if tokens.is_empty() || tokens.len() > 2 {
                return None;
            }
            Some(vec![
                ("overflow-x".to_string(), tokens[0].clone()),
                (
                    "overflow-y".to_string(),
                    if tokens.len() == 2 { tokens[1].clone() } else { tokens[0].clone() },
                ),
            ])
        }
        "border" | "border-top" | "border-right" | "border-bottom" | "border-left" => {
            expand_border(&p, v, current)
        }
        "text-stroke" => expand_text_stroke(v),
        "background" => expand_background(v),
        "animation" => expand_animation_shorthand(v),
        "transition" => expand_transition_shorthand(v),
        "grid-column" | "grid-row" => crate::grid::expand_grid_line_shorthand(&p, v),
        "grid-area" => crate::grid::expand_grid_area(v),
        "grid-template" => crate::grid::expand_grid_template(v),
        "font" => expand_font(v),
        "place-items" | "place-self" => expand_place(&p, v),
        "margin-inline" | "margin-block" | "padding-inline" | "padding-block" | "inset-inline"
        | "inset-block" => expand_logical_shorthand_default(&p, v),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// `background` shorthand (port of `expandBackground` in values.mjs)
// ---------------------------------------------------------------------------

fn is_bg_position_keyword(low: &str) -> bool {
    matches!(low, "left" | "right" | "top" | "bottom" | "center")
}

fn is_bg_repeat_keyword(low: &str) -> bool {
    matches!(low, "repeat" | "no-repeat" | "repeat-x" | "repeat-y" | "round" | "space")
}

fn is_bg_attachment_keyword(low: &str) -> bool {
    matches!(low, "scroll" | "fixed" | "local")
}

fn is_bg_box_keyword(low: &str) -> bool {
    matches!(low, "padding-box" | "border-box" | "content-box" | "text")
}

fn is_plain_keyword_token(tok: &str) -> bool {
    !tok.is_empty() && tok.chars().all(|c| c.is_ascii_alphabetic() || c == '-')
}

/// Split one shorthand layer at the single top-level `/` (size separator).
/// Returns `Ok((head, None))` without a slash, `Ok((head, Some(size)))` with
/// one slash, `Err(())` with more than one slash.
fn split_background_layer_slash(layer_text: &str) -> Result<(String, Option<String>), ()> {
    let chars: Vec<char> = layer_text.chars().collect();
    let mut cuts: Vec<usize> = Vec::new();
    let mut depth: i32 = 0;
    let mut quote: Option<char> = None;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if let Some(q) = quote {
            if c == '\\' {
                i += 2;
                continue;
            }
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
            i += 1;
            continue;
        }
        if c == '(' {
            depth += 1;
        } else if c == ')' {
            depth = (depth - 1).max(0);
        } else if c == '/' && depth == 0 {
            cuts.push(i);
        }
        i += 1;
    }
    if cuts.is_empty() {
        return Ok((layer_text.to_string(), None));
    }
    if cuts.len() > 1 {
        return Err(());
    }
    let cut = cuts[0];
    let head: String = chars[..cut].iter().collect();
    let size: String = chars[cut + 1..].iter().collect();
    Ok((head, Some(size)))
}

struct BgLayerScan {
    saw_none: bool,
    image: Option<String>,
    color: Option<String>,
    repeat: Option<String>,
    attachment: Option<String>,
    boxes: Vec<String>,
    is_final_layer: bool,
}

impl BgLayerScan {
    fn consume_other(&mut self, tok: &str) -> bool {
        let low = tok.to_lowercase();
        if low == "none" {
            self.saw_none = true;
            return true;
        }
        if low.starts_with("url(") || is_gradient_function_start(tok) {
            if self.image.is_some() {
                return false;
            }
            self.image = Some(tok.to_string());
            return true;
        }
        if low == "currentcolor" || parse_color(tok, None).is_some() {
            if self.color.is_some() {
                return false;
            }
            if !self.is_final_layer {
                return false;
            }
            self.color = Some(tok.to_string());
            return true;
        }
        if is_bg_repeat_keyword(&low) {
            if self.repeat.is_some() {
                return false;
            }
            self.repeat = Some(low);
            return true;
        }
        if is_bg_attachment_keyword(&low) {
            if self.attachment.is_some() {
                return false;
            }
            self.attachment = Some(low);
            return true;
        }
        if is_bg_box_keyword(&low) {
            self.boxes.push(low);
            return true;
        }
        false
    }
}

pub fn expand_background(value: &str) -> Option<Vec<(String, String)>> {
    let layer_texts = split_top_level(value, ',');
    if layer_texts.is_empty() {
        return None;
    }
    let mut color: Option<String> = None;
    let mut images: Vec<String> = Vec::new();
    let mut positions: Vec<String> = Vec::new();
    let mut sizes: Vec<String> = Vec::new();
    let mut repeats: Vec<String> = Vec::new();
    let mut attachments: Vec<String> = Vec::new();
    let mut origins: Vec<String> = Vec::new();
    let mut clips: Vec<String> = Vec::new();
    let mut saw_none = false;
    let layer_count = layer_texts.len();
    for (layer_index, raw_layer) in layer_texts.iter().enumerate() {
        let layer_text = trim_ws(raw_layer).to_string();
        if layer_text.is_empty() {
            return None;
        }
        let (head, size_text_raw) = split_background_layer_slash(&layer_text).ok()?;
        let is_final_layer = layer_index == layer_count - 1;
        let tokens = split_value_tokens(&head);
        let mut size_text: Option<String> = None;
        let mut position_tokens: Vec<String> = Vec::new();
        let mut after_leading: Vec<String> = Vec::new();
        if let Some(size_text_raw) = &size_text_raw {
            let size_tokens_raw = split_value_tokens(size_text_raw);
            let mut size_count = 0usize;
            if !size_tokens_raw.is_empty() {
                let first_low = size_tokens_raw[0].to_lowercase();
                if first_low == "cover" || first_low == "contain" {
                    size_count = 1;
                } else if size_tokens_raw.len() >= 2 {
                    let second = &size_tokens_raw[1];
                    let second_low = second.to_lowercase();
                    if second_low == "auto" || is_bg_position_length_token(second) {
                        size_count = 2;
                    } else {
                        size_count = 1;
                    }
                } else {
                    size_count = 1;
                }
            }
            if size_count == 0 {
                return None;
            }
            size_text = Some(parse_bg_size_layer(&size_tokens_raw[..size_count])?);
            after_leading = size_tokens_raw[size_count..].to_vec();
        }
        let mut scan = BgLayerScan {
            saw_none: false,
            image: None,
            color: None,
            repeat: None,
            attachment: None,
            boxes: Vec::new(),
            is_final_layer,
        };
        for tok in &tokens {
            let low = tok.to_lowercase();
            if is_bg_position_keyword(&low) || is_bg_position_length_token(tok) {
                if scan.consume_other(tok) {
                    continue;
                }
                position_tokens.push(tok.clone());
                continue;
            }
            if !scan.consume_other(tok) {
                if is_bg_repeat_keyword(&low)
                    || is_bg_attachment_keyword(&low)
                    || is_bg_box_keyword(&low)
                    || low == "currentcolor"
                    || parse_color(tok, None).is_some()
                {
                    return None;
                }
                if is_plain_keyword_token(tok) {
                    continue;
                }
                return None;
            }
        }
        for tok in &after_leading {
            if !scan.consume_other(tok) {
                let low = tok.to_lowercase();
                if is_plain_keyword_token(tok) && !is_bg_position_keyword(&low) {
                    continue;
                }
                return None;
            }
        }
        if scan.saw_none {
            saw_none = true;
        }
        if scan.boxes.len() > 2 {
            return None;
        }
        if scan.image.is_none() && scan.color.is_some() && !saw_none {
            if color.is_none() {
                color = scan.color.clone();
            }
            continue;
        }
        let mut layer_position = "0% 0%".to_string();
        if !position_tokens.is_empty() {
            layer_position = parse_bg_position_layer(&position_tokens)?;
        }
        if size_text_raw.is_some() && position_tokens.is_empty() {
            return None;
        }
        images.push(scan.image.clone().unwrap_or_else(|| "none".to_string()));
        positions.push(layer_position);
        sizes.push(size_text.unwrap_or_else(|| "auto".to_string()));
        repeats.push(scan.repeat.unwrap_or_else(|| "repeat".to_string()));
        attachments.push(scan.attachment.unwrap_or_else(|| "scroll".to_string()));
        origins.push(
            scan.boxes
                .first()
                .cloned()
                .unwrap_or_else(|| "padding-box".to_string()),
        );
        clips.push(if scan.boxes.len() >= 2 {
            scan.boxes[1].clone()
        } else if let Some(first) = scan.boxes.first() {
            first.clone()
        } else {
            "border-box".to_string()
        });
        if let Some(layer_color) = scan.color {
            color = Some(layer_color);
        }
    }
    if images.is_empty() {
        images.push("none".to_string());
        positions.push("0% 0%".to_string());
        sizes.push("auto".to_string());
        repeats.push("repeat".to_string());
        attachments.push("scroll".to_string());
        origins.push("padding-box".to_string());
        clips.push("border-box".to_string());
    }
    let has_image = images.iter().any(|img| img != "none");
    if color.is_none() && !has_image && !saw_none {
        return None;
    }
    Some(vec![
        ("background-image".to_string(), images.join(", ")),
        ("background-position".to_string(), positions.join(", ")),
        ("background-size".to_string(), sizes.join(", ")),
        ("background-repeat".to_string(), repeats.join(", ")),
        ("background-attachment".to_string(), attachments.join(", ")),
        ("background-origin".to_string(), origins.join(", ")),
        ("background-clip".to_string(), clips.join(", ")),
        (
            "background-color".to_string(),
            color.unwrap_or_else(|| "transparent".to_string()),
        ),
    ])
}

// ---------------------------------------------------------------------------
// Math validity probes
// ---------------------------------------------------------------------------

pub fn check_math_expression_valid(expression: &str) -> bool {
    let ctx = LengthCtx {
        parent_font_size: 16.0,
        root_font_size: 16.0,
        viewport_w: 0.0,
        viewport_h: 0.0,
        percent_base: Some(0.0),
        safe_area: [0.0; 4],
    };
    match evaluate_calc(expression, &ctx) {
        Some(res) => res.is_length,
        None => false,
    }
}

/// Port of the JS interval analysis `isProvablyNegativeMathExpression`
/// (`src/air-style/values.mjs`): true only when the expression's interval upper
/// bound stays below zero for every non-negative percentage/viewport base.
/// Expressions whose sign depends on the context (`calc(100% - 10px)`,
/// `calc(50% - 2000px)`) stay symbolic (false) exactly like the JS oracle.
pub fn check_math_provably_negative(expression: &str) -> bool {
    #[derive(Clone, Copy)]
    struct Iv {
        lo: f64,
        hi: f64,
    }
    #[derive(Clone, Copy)]
    struct Val {
        is_len: bool,
        iv: Iv,
    }
    fn whole() -> Iv {
        Iv {
            lo: f64::NEG_INFINITY,
            hi: f64::INFINITY,
        }
    }
    fn exact(v: f64) -> Iv {
        Iv { lo: v, hi: v }
    }
    fn tidy(lo: f64, hi: f64) -> Iv {
        if lo.is_nan() || hi.is_nan() {
            whole()
        } else {
            Iv { lo, hi }
        }
    }
    fn base_interval(coeff: f64) -> Iv {
        if coeff == 0.0 {
            exact(0.0)
        } else if coeff > 0.0 {
            Iv {
                lo: 0.0,
                hi: f64::INFINITY,
            }
        } else {
            Iv {
                lo: f64::NEG_INFINITY,
                hi: 0.0,
            }
        }
    }
    fn is_zero(a: Iv) -> bool {
        a.lo == 0.0 && a.hi == 0.0
    }
    fn add_i(a: Iv, b: Iv) -> Iv {
        tidy(a.lo + b.lo, a.hi + b.hi)
    }
    fn sub_i(a: Iv, b: Iv) -> Iv {
        tidy(a.lo - b.hi, a.hi - b.lo)
    }
    fn scale_i(a: Iv, factor: f64) -> Iv {
        if factor == 0.0 || is_zero(a) {
            return exact(0.0);
        }
        if factor > 0.0 {
            tidy(a.lo * factor, a.hi * factor)
        } else {
            tidy(a.hi * factor, a.lo * factor)
        }
    }
    fn mul_i(a: Iv, b: Iv) -> Iv {
        if is_zero(a) || is_zero(b) {
            return exact(0.0);
        }
        let products = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        for p in products {
            if p.is_nan() {
                return whole();
            }
            if p < lo {
                lo = p;
            }
            if p > hi {
                hi = p;
            }
        }
        Iv { lo, hi }
    }
    fn div_i(a: Iv, b: Iv) -> Option<Iv> {
        if b.lo == 0.0 && b.hi == 0.0 {
            return None;
        }
        if is_zero(a) {
            return Some(exact(0.0));
        }
        if b.lo == b.hi {
            return Some(scale_i(a, 1.0 / b.hi));
        }
        Some(whole())
    }
    fn min_i(a: Iv, b: Iv) -> Iv {
        Iv {
            lo: a.lo.min(b.lo),
            hi: a.hi.min(b.hi),
        }
    }
    fn max_i(a: Iv, b: Iv) -> Iv {
        Iv {
            lo: a.lo.max(b.lo),
            hi: a.hi.max(b.hi),
        }
    }

    struct P {
        chars: Vec<char>,
        pos: usize,
    }
    impl P {
        fn skip_ws(&mut self) {
            while self.pos < self.chars.len() && self.chars[self.pos].is_whitespace() {
                self.pos += 1;
            }
        }
        fn parse_number(&mut self) -> Option<f64> {
            let start = self.pos;
            let mut saw_digit = false;
            while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                self.pos += 1;
                saw_digit = true;
            }
            if self.pos < self.chars.len() && self.chars[self.pos] == '.' {
                self.pos += 1;
                while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                    self.pos += 1;
                    saw_digit = true;
                }
            }
            if !saw_digit {
                self.pos = start;
                return None;
            }
            if self.pos < self.chars.len()
                && (self.chars[self.pos] == 'e' || self.chars[self.pos] == 'E')
            {
                let exp_start = self.pos;
                self.pos += 1;
                if self.pos < self.chars.len()
                    && (self.chars[self.pos] == '+' || self.chars[self.pos] == '-')
                {
                    self.pos += 1;
                }
                if self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                    while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_digit() {
                        self.pos += 1;
                    }
                } else {
                    self.pos = exp_start;
                }
            }
            let text: String = self.chars[start..self.pos].iter().collect();
            let value: f64 = text.parse().ok()?;
            if value.is_finite() {
                Some(value)
            } else {
                None
            }
        }
        fn parse_number_with_unit(&mut self, sign: f64) -> Option<Val> {
            if self.pos >= self.chars.len() {
                return None;
            }
            let num = self.parse_number()?;
            let signed = sign * num;
            let mut unit = String::new();
            if self.pos < self.chars.len() && self.chars[self.pos] == '%' {
                unit.push('%');
                self.pos += 1;
            } else {
                let u_start = self.pos;
                while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_alphabetic() {
                    self.pos += 1;
                }
                unit = self.chars[u_start..self.pos]
                    .iter()
                    .collect::<String>()
                    .to_lowercase();
            }
            match unit.as_str() {
                "" => Some(Val {
                    is_len: false,
                    iv: exact(signed),
                }),
                "px" => Some(Val {
                    is_len: true,
                    iv: exact(signed),
                }),
                "em" | "rem" | "ch" | "vw" | "vh" | "%" => Some(Val {
                    is_len: true,
                    iv: base_interval(signed),
                }),
                _ => None,
            }
        }
        fn parse_sum(&mut self) -> Option<Val> {
            let mut left = self.parse_product()?;
            loop {
                self.skip_ws();
                let ch = self.chars.get(self.pos).copied();
                if ch != Some('+') && ch != Some('-') {
                    break;
                }
                self.pos += 1;
                let right = self.parse_product()?;
                if left.is_len != right.is_len {
                    return None;
                }
                left.iv = if ch == Some('+') {
                    add_i(left.iv, right.iv)
                } else {
                    sub_i(left.iv, right.iv)
                };
            }
            Some(left)
        }
        fn parse_product(&mut self) -> Option<Val> {
            let mut left = self.parse_value()?;
            loop {
                self.skip_ws();
                let ch = self.chars.get(self.pos).copied();
                if ch != Some('*') && ch != Some('/') {
                    break;
                }
                self.pos += 1;
                let right = self.parse_value()?;
                if ch == Some('*') {
                    if left.is_len && right.is_len {
                        return None;
                    }
                    let is_len = left.is_len || right.is_len;
                    left = Val {
                        is_len,
                        iv: mul_i(left.iv, right.iv),
                    };
                } else {
                    if right.is_len {
                        return None;
                    }
                    let iv = div_i(left.iv, right.iv)?;
                    left = Val {
                        is_len: left.is_len,
                        iv,
                    };
                }
            }
            Some(left)
        }
        fn parse_function(&mut self) -> Option<Val> {
            let name_start = self.pos;
            while self.pos < self.chars.len()
                && (self.chars[self.pos].is_ascii_alphabetic()
                    || self.chars[self.pos].is_ascii_digit()
                    || self.chars[self.pos] == '_'
                    || self.chars[self.pos] == '-')
            {
                self.pos += 1;
            }
            let name: String = self.chars[name_start..self.pos]
                .iter()
                .collect::<String>()
                .to_lowercase();
            if name.is_empty() || self.chars.get(self.pos) != Some(&'(') {
                return None;
            }
            if !matches!(name.as_str(), "calc" | "clamp" | "min" | "max") {
                return None;
            }
            self.pos += 1;
            self.skip_ws();
            if self.pos >= self.chars.len() || self.chars[self.pos] == ')' {
                return None;
            }
            let mut args: Vec<Val> = Vec::new();
            loop {
                let arg = self.parse_sum()?;
                args.push(arg);
                self.skip_ws();
                if self.chars.get(self.pos) == Some(&',') {
                    self.pos += 1;
                    self.skip_ws();
                    continue;
                }
                if self.chars.get(self.pos) == Some(&')') {
                    self.pos += 1;
                    break;
                }
                return None;
            }
            if name == "calc" {
                return if args.len() == 1 { Some(args[0]) } else { None };
            }
            let is_len = args[0].is_len;
            for arg in args.iter().skip(1) {
                if arg.is_len != is_len {
                    return None;
                }
            }
            if name == "clamp" {
                if args.len() != 3 {
                    return None;
                }
                return Some(Val {
                    is_len,
                    iv: max_i(args[0].iv, min_i(args[1].iv, args[2].iv)),
                });
            }
            let mut iv = args[0].iv;
            for arg in args.iter().skip(1) {
                iv = if name == "min" {
                    min_i(iv, arg.iv)
                } else {
                    max_i(iv, arg.iv)
                };
            }
            Some(Val { is_len, iv })
        }
        fn parse_value(&mut self) -> Option<Val> {
            self.skip_ws();
            if self.pos >= self.chars.len() {
                return None;
            }
            let ch = self.chars[self.pos];
            if ch == '(' {
                self.pos += 1;
                let inner = self.parse_sum()?;
                self.skip_ws();
                if self.chars.get(self.pos) != Some(&')') {
                    return None;
                }
                self.pos += 1;
                return Some(inner);
            }
            if ch == '+' || ch == '-' {
                self.pos += 1;
                return self.parse_number_with_unit(if ch == '-' { -1.0 } else { 1.0 });
            }
            if ch.is_ascii_digit() || ch == '.' {
                return self.parse_number_with_unit(1.0);
            }
            if ch.is_ascii_alphabetic() || ch == '_' || ch == '-' {
                return self.parse_function();
            }
            None
        }
    }

    let source: Vec<char> = expression.trim().chars().collect();
    if source.is_empty() {
        return false;
    }
    let mut parser = P {
        chars: source.clone(),
        pos: 0,
    };
    let result = match parser.parse_sum() {
        Some(r) => r,
        None => return false,
    };
    parser.skip_ws();
    if parser.pos != source.len() {
        return false;
    }
    if !result.is_len {
        return false;
    }
    result.iv.hi < 0.0
}

// ---------------------------------------------------------------------------
// Angles / transforms
// ---------------------------------------------------------------------------

/// JS `parseAngleDegrees` number syntax: plain decimal (no exponent), matching
/// `/^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/i`.
fn is_angle_number_token(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() {
        return false;
    }
    let mut i = 0usize;
    if b[i] == b'+' || b[i] == b'-' {
        i += 1;
    }
    let start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let had_int = i > start;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == frac_start && !had_int {
            return false;
        }
    } else if !had_int {
        return false;
    }
    i == b.len()
}

pub fn parse_angle_degrees(text: &str) -> Option<f64> {
    let s = trim_ws(text).to_lowercase();
    // `grad` must be tested before `rad`: "100grad" ends with both suffixes.
    let (num_str, unit) = if let Some(p) = s.strip_suffix("deg") {
        (p, "deg")
    } else if let Some(p) = s.strip_suffix("grad") {
        (p, "grad")
    } else if let Some(p) = s.strip_suffix("rad") {
        (p, "rad")
    } else if let Some(p) = s.strip_suffix("turn") {
        (p, "turn")
    } else {
        return None;
    };
    if !is_angle_number_token(num_str) {
        return None;
    }
    let value: f64 = num_str.parse().ok()?;
    if !value.is_finite() {
        return None;
    }
    Some(match unit {
        "deg" => value,
        "rad" => (value * 180.0) / std::f64::consts::PI,
        "grad" => value * 0.9,
        "turn" => value * 360.0,
        _ => return None,
    })
}

pub fn parse_direction_degrees(text: &str) -> Option<f64> {
    let norm: String = trim_ws(text).to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ");
    Some(match norm.as_str() {
        "to top" => 0.0,
        "to right" => 90.0,
        "to bottom" => 180.0,
        "to left" => 270.0,
        "to top right" | "to right top" => 45.0,
        "to bottom right" | "to right bottom" => 135.0,
        "to bottom left" | "to left bottom" => 225.0,
        "to top left" | "to left top" => 315.0,
        _ => return None,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct TransformResult {
    pub matrix: [f64; 6],
    pub pct_w: [f64; 2],
    pub pct_h: [f64; 2],
    pub has_percent: bool,
}

impl TransformResult {
    pub fn identity() -> Self {
        Self {
            matrix: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            pct_w: [0.0, 0.0],
            pct_h: [0.0, 0.0],
            has_percent: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum TransformOutcome {
    Ok(TransformResult),
    Invalid,
}

fn multiply_matrices(m1: &[f64; 6], m2: &[f64; 6]) -> [f64; 6] {
    [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ]
}

fn clean_val(v: f64) -> f64 {
    if v.abs() < 1e-12 {
        0.0
    } else if v == 0.0 {
        0.0
    } else {
        v
    }
}

fn parse_transform_length(raw: &str, ctx: &LengthCtx, percent_base: f64) -> Option<f64> {
    let s = trim_ws(raw);
    if s == "0" {
        return Some(0.0);
    }
    let len = parse_length(s)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    resolve_length(
        &len,
        &LengthCtx {
            parent_font_size: ctx.parent_font_size,
            root_font_size: ctx.root_font_size,
            viewport_w: ctx.viewport_w,
            viewport_h: ctx.viewport_h,
            percent_base: Some(percent_base),
            safe_area: ctx.safe_area,
        },
    )
}

fn parse_transform_angle(raw: &str, ctx: &LengthCtx) -> Option<f64> {
    if let Some(deg) = parse_angle_degrees(raw) {
        return Some(deg);
    }
    let s = trim_ws(raw);
    if is_math_expression(s) {
        let res = evaluate_calc(s, ctx)?;
        if res.is_length || !res.value.is_finite() {
            return None;
        }
        return Some(res.value);
    }
    None
}

fn parse_scale_factor(raw: &str, ctx: &LengthCtx) -> Option<f64> {
    let s = trim_ws(raw);
    if let Some(p) = s.strip_suffix('%') {
        let n = js_parse_float(p);
        return if n.is_finite() { Some(n / 100.0) } else { None };
    }
    if is_number_token(s) {
        let n: f64 = s.parse().ok()?;
        return if n.is_finite() { Some(n) } else { None };
    }
    if is_math_expression(s) {
        let res = evaluate_calc(s, ctx)?;
        if res.is_length || !res.value.is_finite() {
            return None;
        }
        return Some(res.value);
    }
    None
}

fn parse_transform_number(raw: &str, ctx: &LengthCtx) -> Option<f64> {
    parse_scale_factor(raw, ctx)
}

fn math_has_percent_under_branch_decision(expr: &str) -> bool {
    let chars: Vec<char> = expr.chars().collect();
    let mut stack: Vec<bool> = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '(' {
            let mut start = i as isize - 1;
            while start >= 0 && (chars[start as usize].is_ascii_alphanumeric() || chars[start as usize] == '_' || chars[start as usize] == '-') {
                start -= 1;
            }
            let name_start = (start + 1) as usize;
            let slice = &chars[name_start..i];
            let is_branch_fn = (slice.len() == 3
                && (slice.iter().map(|c| c.to_ascii_lowercase()).eq(['m', 'i', 'n'].into_iter())
                    || slice.iter().map(|c| c.to_ascii_lowercase()).eq(['m', 'a', 'x'].into_iter())))
                || (slice.len() == 5
                    && slice.iter().map(|c| c.to_ascii_lowercase()).eq(['c', 'l', 'a', 'm', 'p'].into_iter()));
            let inside = stack.last().copied().unwrap_or(false);
            stack.push(inside || is_branch_fn);
        } else if ch == ')' {
            stack.pop();
        } else if ch == '%' {
            if stack.last().copied().unwrap_or(false) {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn parse_transform_translate_parts(raw: &str, ctx: &LengthCtx) -> Option<(f64, f64)> {
    let s = trim_ws(raw);
    if s == "0" {
        return Some((0.0, 0.0));
    }
    let len = parse_length(s)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    if len.unit == LenUnit::Calc && math_has_percent_under_branch_decision(&len.expression) {
        return None;
    }
    let at = |percent_base: f64| -> Option<f64> {
        resolve_length(
            &len,
            &LengthCtx {
                parent_font_size: ctx.parent_font_size,
                root_font_size: ctx.root_font_size,
                viewport_w: ctx.viewport_w,
                viewport_h: ctx.viewport_h,
                percent_base: Some(percent_base),
                safe_area: ctx.safe_area,
            },
        )
    };
    let v0 = at(0.0)?;
    let v100 = at(100.0)?;
    if !v0.is_finite() || !v100.is_finite() {
        return None;
    }
    let pct = v100 - v0;
    let v37 = at(37.0)?;
    if !v37.is_finite() {
        return None;
    }
    if (v37 - (v0 + (pct * 37.0) / 100.0)).abs() > 1e-6 * (1.0 + v37.abs()) {
        return None;
    }
    Some((v0, pct))
}

/// Transform parser (mirror `parseTransform` in resolver.mjs): translate/
/// translateX/Y/Z/3d, scale/scaleX/Y/Z/3d, rotate/rotateZ/X/Y/3d, skew/
/// skewX/Y, matrix, matrix3d with their exact 2D projections.
pub fn parse_transform(text: &str, ctx: &LengthCtx) -> TransformOutcome {
    let s = trim_ws(text);
    if s.is_empty() {
        return TransformOutcome::Invalid;
    }
    if s.eq_ignore_ascii_case("none") {
        return TransformOutcome::Invalid;
    }
    let math_ctx = LengthCtx {
        parent_font_size: ctx.parent_font_size,
        root_font_size: ctx.root_font_size,
        viewport_w: ctx.viewport_w,
        viewport_h: ctx.viewport_h,
        percent_base: None,
        safe_area: ctx.safe_area,
    };
    let mut combined = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    let mut pct_w = [0.0f64, 0.0];
    let mut pct_h = [0.0f64, 0.0];
    let mut has_percent = false;
    let bytes = s.as_bytes();
    let blen = bytes.len();
    let mut pos = 0usize;
    let mut consumed = 0usize;
    while pos < blen {
        while pos < blen {
            let ch = s[pos..].chars().next().unwrap();
            if ch.is_whitespace() || ch == ',' {
                pos += ch.len_utf8();
            } else {
                break;
            }
        }
        if pos >= blen {
            break;
        }
        // function name: [a-zA-Z][a-zA-Z0-9]* followed by '('
        if !bytes[pos].is_ascii_alphabetic() {
            return TransformOutcome::Invalid;
        }
        let name_start = pos;
        pos += 1;
        while pos < blen && bytes[pos].is_ascii_alphanumeric() {
            pos += 1;
        }
        let fn_name_raw = &s[name_start..pos];
        let mut fbuf = [0u8; 16];
        if fn_name_raw.len() > fbuf.len() {
            return TransformOutcome::Invalid;
        }
        for (idx, &b) in fn_name_raw.as_bytes().iter().enumerate() {
            fbuf[idx] = b.to_ascii_lowercase();
        }
        let fn_name: &str = std::str::from_utf8(&fbuf[..fn_name_raw.len()]).unwrap();
        if pos >= blen || bytes[pos] != b'(' {
            return TransformOutcome::Invalid;
        }
        let open = pos + 1;
        let mut depth = 1i32;
        let mut i = open;
        while i < blen && depth > 0 {
            if bytes[i] == b'(' {
                depth += 1;
            } else if bytes[i] == b')' {
                depth -= 1;
            }
            i += 1;
        }
        if depth != 0 {
            return TransformOutcome::Invalid;
        }
        let args_raw = &s[open..i - 1];
        pos = i;
        consumed += 1;
        let mut args_buf: [&str; 16] = [""; 16];
        let mut args_len = 0usize;
        let mut args_overflow = false;
        for part in TopLevelSplit::new(args_raw, ',') {
            let a = trim_ws(part);
            if a.is_empty() {
                continue;
            }
            if args_len < 16 {
                args_buf[args_len] = a;
                args_len += 1;
            } else {
                args_overflow = true;
            }
        }
        if args_overflow {
            return TransformOutcome::Invalid;
        }
        let args: &[&str] = &args_buf[..args_len];
        let m: [f64; 6];
        match fn_name {
            "translate" | "translatex" | "translatey" | "translatez" | "translate3d" => {
                if fn_name == "translate" {
                    if args.is_empty() || args.len() > 2 {
                        return TransformOutcome::Invalid;
                    }
                } else if fn_name == "translate3d" {
                    if args.len() != 3 {
                        return TransformOutcome::Invalid;
                    }
                } else if args.len() != 1 {
                    return TransformOutcome::Invalid;
                }
                if fn_name == "translatez" {
                    if parse_transform_length(&args[0], &math_ctx, ctx.viewport_w).is_none() {
                        return TransformOutcome::Invalid;
                    }
                    m = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
                } else if fn_name == "translate3d" {
                    if parse_transform_length(&args[2], &math_ctx, ctx.viewport_w).is_none() {
                        return TransformOutcome::Invalid;
                    }
                    let tx = match parse_transform_translate_parts(&args[0], &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    let ty = match parse_transform_translate_parts(&args[1], &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    m = [1.0, 0.0, 0.0, 1.0, tx.0, ty.0];
                    if tx.1 != 0.0 || ty.1 != 0.0 {
                        has_percent = true;
                        pct_w[0] += combined[0] * tx.1;
                        pct_w[1] += combined[1] * tx.1;
                        pct_h[0] += combined[2] * ty.1;
                        pct_h[1] += combined[3] * ty.1;
                    }
                } else {
                    let tx_raw: &str = if fn_name == "translatey" { "0" } else { args[0] };
                    let ty_raw: &str = if fn_name == "translatey" {
                        args[0]
                    } else if fn_name == "translatex" {
                        "0"
                    } else if args.len() > 1 {
                        args[1]
                    } else {
                        "0"
                    };
                    let tx = match parse_transform_translate_parts(&tx_raw, &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    let ty = match parse_transform_translate_parts(&ty_raw, &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    m = [1.0, 0.0, 0.0, 1.0, tx.0, ty.0];
                    if tx.1 != 0.0 || ty.1 != 0.0 {
                        has_percent = true;
                        pct_w[0] += combined[0] * tx.1;
                        pct_w[1] += combined[1] * tx.1;
                        pct_h[0] += combined[2] * ty.1;
                        pct_h[1] += combined[3] * ty.1;
                    }
                }
            }
            "scale" | "scalex" | "scaley" | "scalez" | "scale3d" => {
                if fn_name == "scale" {
                    if args.is_empty() || args.len() > 2 {
                        return TransformOutcome::Invalid;
                    }
                } else if fn_name == "scale3d" {
                    if args.len() != 3 {
                        return TransformOutcome::Invalid;
                    }
                } else if args.len() != 1 {
                    return TransformOutcome::Invalid;
                }
                if fn_name == "scalez" {
                    if parse_scale_factor(&args[0], &math_ctx).is_none() && parse_transform_number(&args[0], &math_ctx).is_none() {
                        return TransformOutcome::Invalid;
                    }
                    m = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
                } else if fn_name == "scale3d" {
                    let sx = match parse_transform_number(&args[0], &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    let sy = match parse_transform_number(&args[1], &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    if parse_transform_number(&args[2], &math_ctx).is_none() {
                        return TransformOutcome::Invalid;
                    }
                    m = [sx, 0.0, 0.0, sy, 0.0, 0.0];
                } else {
                    let sx_raw: &str = if fn_name == "scaley" { "1" } else { args[0] };
                    let sy_raw: &str = if fn_name == "scalex" {
                        "1"
                    } else if args.len() > 1 {
                        args[1]
                    } else {
                        args[0]
                    };
                    let sx = match parse_transform_number(&sx_raw, &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    let sy = match parse_transform_number(&sy_raw, &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    m = [sx, 0.0, 0.0, sy, 0.0, 0.0];
                }
            }
            "rotate" | "rotatez" | "rotatex" | "rotatey" | "rotate3d" => {
                if fn_name == "rotate3d" {
                    if args.len() != 4 {
                        return TransformOutcome::Invalid;
                    }
                    let mut axis = [0.0f64; 3];
                    for (idx, a) in args[..3].iter().enumerate() {
                        axis[idx] = match parse_transform_number(a, &math_ctx) {
                            Some(v) if v.is_finite() => v,
                            _ => return TransformOutcome::Invalid,
                        };
                    }
                    let deg = match parse_transform_angle(&args[3], &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    let is_full_turn = (deg % 360.0).abs() < 1e-9;
                    if axis[0] == 0.0 && axis[1] == 0.0 && axis[2] != 0.0 {
                        let sign = if axis[2] > 0.0 { 1.0 } else { -1.0 };
                        let rad = ((deg * sign) * std::f64::consts::PI) / 180.0;
                        let cos = rad.cos();
                        let sin = rad.sin();
                        m = [cos, sin, -sin, cos, 0.0, 0.0];
                    } else if is_full_turn {
                        m = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
                    } else {
                        return TransformOutcome::Invalid;
                    }
                } else {
                    if args.len() != 1 {
                        return TransformOutcome::Invalid;
                    }
                    let deg = match parse_transform_angle(&args[0], &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    if fn_name == "rotatex" || fn_name == "rotatey" {
                        if (deg % 360.0).abs() >= 1e-9 {
                            return TransformOutcome::Invalid;
                        }
                        m = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
                    } else {
                        let rad = (deg * std::f64::consts::PI) / 180.0;
                        let cos = rad.cos();
                        let sin = rad.sin();
                        m = [cos, sin, -sin, cos, 0.0, 0.0];
                    }
                }
            }
            "skew" | "skewx" | "skewy" => {
                if fn_name == "skew" {
                    if args.is_empty() || args.len() > 2 {
                        return TransformOutcome::Invalid;
                    }
                } else if args.len() != 1 {
                    return TransformOutcome::Invalid;
                }
                let ax = if fn_name == "skewy" {
                    Some(0.0)
                } else {
                    parse_transform_angle(&args[0], &math_ctx)
                };
                let ay_arg = if fn_name == "skew" {
                    if args.len() > 1 { args[1] } else { "0deg" }
                } else {
                    args[0]
                };
                let ay = if fn_name == "skewx" {
                    Some(0.0)
                } else {
                    parse_transform_angle(ay_arg, &math_ctx)
                };
                let (ax, ay) = match (ax, ay) {
                    (Some(a), Some(b)) => (a, b),
                    _ => return TransformOutcome::Invalid,
                };
                m = [
                    1.0,
                    ((ay * std::f64::consts::PI) / 180.0).tan(),
                    ((ax * std::f64::consts::PI) / 180.0).tan(),
                    1.0,
                    0.0,
                    0.0,
                ];
            }
            "matrix3d" => {
                if args.len() != 16 {
                    return TransformOutcome::Invalid;
                }
                let mut nums = [0.0f64; 16];
                for (idx, a) in args.iter().enumerate() {
                    nums[idx] = match parse_transform_number(a, &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                }
                if nums[2] != 0.0 || nums[6] != 0.0 || nums[8] != 0.0 || nums[9] != 0.0
                    || nums[10] != 1.0 || nums[11] != 0.0 || nums[14] != 0.0 || nums[15] != 1.0
                    || nums[3] != 0.0 || nums[7] != 0.0
                {
                    return TransformOutcome::Invalid;
                }
                m = [nums[0], nums[1], nums[4], nums[5], nums[12], nums[13]];
            }
            "matrix" => {
                if args.len() != 6 {
                    return TransformOutcome::Invalid;
                }
                let mut nums = [0.0f64; 6];
                for (idx, a) in args.iter().enumerate() {
                    nums[idx] = match parse_transform_number(a, &math_ctx) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                }
                m = nums;
            }
            _ => return TransformOutcome::Invalid,
        }
        combined = multiply_matrices(&combined, &m);
    }
    if consumed == 0 {
        return TransformOutcome::Invalid;
    }
    let matrix = [
        clean_val(combined[0]),
        clean_val(combined[1]),
        clean_val(combined[2]),
        clean_val(combined[3]),
        clean_val(combined[4]),
        clean_val(combined[5]),
    ];
    pct_w = [clean_val(pct_w[0]), clean_val(pct_w[1])];
    pct_h = [clean_val(pct_h[0]), clean_val(pct_h[1])];
    TransformOutcome::Ok(TransformResult {
        matrix,
        pct_w,
        pct_h,
        has_percent,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct TransformOrigin {
    pub x: String,
    pub y: String,
    pub z: Option<String>,
}

fn is_transform_origin_length_token(tok: &str) -> bool {
    let len = match parse_length(tok) {
        Some(l) => l,
        None => return false,
    };
    match len.unit {
        LenUnit::Px | LenUnit::Em | LenUnit::Rem | LenUnit::Percent | LenUnit::Vw | LenUnit::Vh => true,
        LenUnit::Calc => {
            // Spaced calc operators are required by the JS parser
            // (`hasSpacedCalcOps`, used by `parseTransformOrigin`). In
            // particular a hyphen inside a function name such as
            // `env(safe-area-inset-left)` has no surrounding spaces and
            // rejects the token exactly like JS.
            let has_spaced_ops = {
                let chars: Vec<char> = tok.chars().collect();
                let mut depth = 0i32;
                let mut ok = true;
                for i in 0..chars.len() {
                    let ch = chars[i];
                    if ch == '(' {
                        depth += 1;
                    } else if ch == ')' {
                        depth = (depth - 1).max(0);
                    } else if depth >= 1 && (ch == '+' || ch == '-') {
                        let mut prev_idx = i as isize - 1;
                        while prev_idx >= 0 && chars[prev_idx as usize].is_whitespace() {
                            prev_idx -= 1;
                        }
                        if prev_idx < 0 {
                            continue;
                        }
                        let prev_char = chars[prev_idx as usize];
                        if matches!(prev_char, '(' | ',' | '+' | '-' | '*' | '/') {
                            continue;
                        }
                        if (prev_char == 'e' || prev_char == 'E')
                            && prev_idx >= 1
                            && (chars[prev_idx as usize - 1].is_ascii_digit()
                                || chars[prev_idx as usize - 1] == '.')
                        {
                            continue;
                        }
                        let prev_is_space = i > 0 && chars[i - 1].is_whitespace();
                        let next_is_space = i + 1 < chars.len() && chars[i + 1].is_whitespace();
                        if !prev_is_space || !next_is_space {
                            ok = false;
                            break;
                        }
                    }
                }
                ok
            };
            has_spaced_ops && check_math_expression_valid(&len.expression)
        }
        _ => false,
    }
}

pub fn parse_transform_origin(text: &str) -> Option<TransformOrigin> {
    let s = trim_ws(text);
    if s.is_empty() {
        return None;
    }
    let tokens = split_value_tokens(s);
    if tokens.is_empty() || tokens.len() > 3 {
        return None;
    }
    #[derive(Clone)]
    struct Item {
        kind: &'static str,
        axis: Option<&'static str>,
        value: String,
    }
    let classify = |tok: &str| -> Option<Item> {
        let low = tok.to_lowercase();
        let kw = match low.as_str() {
            "left" | "top" => Some("0%"),
            "center" => Some("50%"),
            "right" | "bottom" => Some("100%"),
            _ => None,
        };
        if let Some(v) = kw {
            let axis = if matches!(low.as_str(), "left" | "right") {
                Some("x")
            } else if matches!(low.as_str(), "top" | "bottom") {
                Some("y")
            } else {
                None
            };
            return Some(Item {
                kind: "keyword",
                axis,
                value: v.to_string(),
            });
        }
        if is_transform_origin_length_token(tok) {
            return Some(Item {
                kind: "length",
                axis: None,
                value: tok.to_string(),
            });
        }
        None
    };
    let parsed: Vec<Option<Item>> = tokens.iter().map(|t| classify(t)).collect();
    if parsed.iter().any(|p| p.is_none()) {
        return None;
    }
    let parsed: Vec<Item> = parsed.into_iter().map(|p| p.unwrap()).collect();
    let (x, y, z);
    if tokens.len() == 1 {
        let only = &parsed[0];
        if only.kind == "keyword" && only.axis == Some("y") {
            x = Some("50%".to_string());
            y = Some(only.value.clone());
        } else {
            x = Some(only.value.clone());
            y = Some("50%".to_string());
        }
        z = None;
    } else {
        let first_axis = parsed[0].axis;
        let second_axis = parsed[1].axis;
        if first_axis == Some("y") && second_axis != Some("y") {
            y = Some(parsed[0].value.clone());
            x = Some(parsed[1].value.clone());
        } else if second_axis == Some("x") && first_axis != Some("x") {
            x = Some(parsed[1].value.clone());
            y = Some(parsed[0].value.clone());
        } else {
            let a0 = parsed[0].axis;
            let a1 = parsed[1].axis;
            if a0.is_some() && a1.is_some() && a0 == a1 {
                return None;
            }
            if a0 == Some("y") || a1 == Some("x") {
                return None;
            }
            x = Some(parsed[0].value.clone());
            y = Some(parsed[1].value.clone());
        }
        if tokens.len() == 3 {
            if parsed[2].kind != "length" {
                return None;
            }
            z = Some(parsed[2].value.clone());
        } else {
            z = None;
        }
    }
    Some(TransformOrigin {
        x: x?,
        y: y?,
        z,
    })
}

// ---------------------------------------------------------------------------
// Animations / transitions (mirror values.mjs parse*Animation/Transition)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum AnimationIteration {
    Finite(f64),
    Infinite,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AnimationRecord {
    pub name: Option<String>,
    pub duration: f64,
    pub delay: f64,
    pub timing_function: String,
    pub iteration_count: AnimationIteration,
    pub direction: String,
    pub fill_mode: String,
    pub play_state: String,
}

impl AnimationRecord {
    pub fn defaults() -> Self {
        Self {
            name: None,
            duration: 0.0,
            delay: 0.0,
            timing_function: "ease".to_string(),
            iteration_count: AnimationIteration::Finite(1.0),
            direction: "normal".to_string(),
            fill_mode: "none".to_string(),
            play_state: "running".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TransitionRecord {
    pub property: String,
    pub duration: f64,
    pub delay: f64,
    pub timing_function: String,
}

impl TransitionRecord {
    pub fn defaults() -> Self {
        Self {
            property: "all".to_string(),
            duration: 0.0,
            delay: 0.0,
            timing_function: "ease".to_string(),
        }
    }
}

pub const ANIMATION_LONGHAND_PROPS: &[&str] = &[
    "animation-name",
    "animation-duration",
    "animation-delay",
    "animation-timing-function",
    "animation-iteration-count",
    "animation-direction",
    "animation-fill-mode",
    "animation-play-state",
];
pub const TRANSITION_LONGHAND_PROPS: &[&str] = &[
    "transition-property",
    "transition-duration",
    "transition-delay",
    "transition-timing-function",
];

fn parse_css_time_seconds(token: &str) -> Option<f64> {
    let t = trim_ws(token);
    let lower = t.to_lowercase();
    let (num_part, unit) = if lower.ends_with("ms") {
        (&t[..t.len() - 2], "ms")
    } else if lower.ends_with('s') {
        (&t[..t.len() - 1], "s")
    } else {
        return None;
    };
    if !is_number_token(num_part) {
        return None;
    }
    let n: f64 = num_part.parse().ok()?;
    if !n.is_finite() {
        return None;
    }
    Some(if unit == "ms" { n / 1000.0 } else { n })
}

fn is_css_ident(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return false;
    }
    let mut i = 0usize;
    if chars[0] == '-' {
        i = 1;
        if i >= chars.len() {
            return false;
        }
    }
    if i >= chars.len() {
        return false;
    }
    let first = chars[i];
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    for c in chars[i + 1..].iter() {
        if !(c.is_ascii_alphanumeric() || *c == '_' || *c == '-') {
            return false;
        }
    }
    true
}

fn is_iteration_number_token(tok: &str) -> bool {
    // /^\d+\.?\d*$/ or /^\.\d+$/
    let b = tok.as_bytes();
    if b.is_empty() {
        return false;
    }
    if b[0] == b'.' {
        return b.len() >= 2 && b[1..].iter().all(|c| c.is_ascii_digit());
    }
    let mut i = 0usize;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return false;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    i == b.len()
}

fn is_animation_timing_token(token: &str) -> bool {
    let t = trim_ws(token);
    let low = t.to_lowercase();
    if matches!(
        low.as_str(),
        "linear" | "ease" | "ease-in" | "ease-out" | "ease-in-out" | "step-start" | "step-end"
    ) {
        return true;
    }
    if low.starts_with("cubic-bezier(") && low.ends_with(')') {
        let open = t.find('(').unwrap_or(0);
        let inner = &t[open + 1..t.len() - 1];
        let parts: Vec<String> = inner.split(',').map(|p| trim_ws(p).to_string()).collect();
        if parts.len() != 4 {
            return false;
        }
        let mut nums = [0.0f64; 4];
        for (i, p) in parts.iter().enumerate() {
            if !is_number_token(p) {
                return false;
            }
            nums[i] = match p.parse::<f64>() {
                Ok(v) if v.is_finite() => v,
                _ => return false,
            };
        }
        return nums[0] >= 0.0 && nums[0] <= 1.0 && nums[2] >= 0.0 && nums[2] <= 1.0;
    }
    if low.starts_with("steps(") && low.ends_with(')') {
        let open = t.find('(').unwrap_or(0);
        let inner = &t[open + 1..t.len() - 1];
        let parts: Vec<String> = inner.split(',').map(|p| trim_ws(p).to_string()).collect();
        if parts.is_empty() || parts.len() > 2 {
            return false;
        }
        // /^[+]?\d+$/
        let count_tok = &parts[0];
        let digits = count_tok.strip_prefix('+').unwrap_or(count_tok);
        if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
        let count: i64 = match digits.parse() {
            Ok(v) => v,
            Err(_) => return false,
        };
        if count < 1 {
            return false;
        }
        if parts.len() == 2 {
            let pos = parts[1].to_lowercase();
            if !matches!(
                pos.as_str(),
                "jump-start" | "jump-end" | "jump-none" | "jump-both" | "start" | "end"
            ) {
                return false;
            }
            if pos == "jump-none" && count < 2 {
                return false;
            }
        }
        return true;
    }
    false
}

fn split_comma_list(text: &str) -> Option<Vec<String>> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    let parts: Vec<String> = split_top_level(trimmed, ',')
        .into_iter()
        .map(|p| trim_ws(&p).to_string())
        .collect();
    if parts.is_empty() || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    Some(parts)
}

pub fn parse_animation_shorthand(text: &str) -> Option<Vec<AnimationRecord>> {
    let items = split_comma_list(text)?;
    let mut records = Vec::with_capacity(items.len());
    for item in &items {
        let tokens = split_value_tokens(item);
        if tokens.is_empty() {
            return None;
        }
        let mut rec = AnimationRecord::defaults();
        let mut time_count = 0usize;
        let mut seen_timing = false;
        let mut seen_direction = false;
        let mut seen_fill = false;
        let mut seen_play = false;
        let mut seen_iteration = false;
        let mut seen_name = false;
        for tok in &tokens {
            let low = tok.to_lowercase();
            if let Some(secs) = parse_css_time_seconds(tok) {
                if time_count == 0 {
                    if secs < 0.0 {
                        return None;
                    }
                    rec.duration = secs;
                } else if time_count == 1 {
                    rec.delay = secs;
                } else {
                    return None;
                }
                time_count += 1;
                continue;
            }
            if is_animation_timing_token(tok) {
                if seen_timing {
                    return None;
                }
                seen_timing = true;
                rec.timing_function = tok.clone();
                continue;
            }
            if low == "infinite" {
                if seen_iteration {
                    return None;
                }
                seen_iteration = true;
                rec.iteration_count = AnimationIteration::Infinite;
                continue;
            }
            if is_iteration_number_token(tok) {
                if seen_iteration {
                    return None;
                }
                let n: f64 = match tok.parse() {
                    Ok(v) => v,
                    Err(_) => return None,
                };
                if !n.is_finite() || !(n > 0.0) {
                    return None;
                }
                seen_iteration = true;
                rec.iteration_count = AnimationIteration::Finite(n);
                continue;
            }
            if matches!(low.as_str(), "normal" | "reverse" | "alternate" | "alternate-reverse") {
                if seen_direction {
                    return None;
                }
                seen_direction = true;
                rec.direction = low;
                continue;
            }
            if matches!(low.as_str(), "none" | "forwards" | "backwards" | "both") {
                if seen_fill {
                    if seen_name {
                        return None;
                    }
                    seen_name = true;
                    rec.name = Some(tok.clone());
                    continue;
                }
                seen_fill = true;
                rec.fill_mode = low;
                continue;
            }
            if matches!(low.as_str(), "running" | "paused") {
                if seen_play {
                    return None;
                }
                seen_play = true;
                rec.play_state = low;
                continue;
            }
            if low == "none" {
                if seen_name {
                    return None;
                }
                seen_name = true;
                rec.name = None;
                continue;
            }
            if !is_css_ident(tok) {
                return None;
            }
            if seen_name {
                return None;
            }
            seen_name = true;
            rec.name = Some(tok.clone());
        }
        records.push(rec);
    }
    Some(records)
}

pub fn parse_transition_shorthand(text: &str) -> Option<Vec<TransitionRecord>> {
    let items = split_comma_list(text)?;
    let mut records = Vec::with_capacity(items.len());
    for item in &items {
        let tokens = split_value_tokens(item);
        if tokens.is_empty() {
            return None;
        }
        let mut rec = TransitionRecord::defaults();
        let mut time_count = 0usize;
        let mut seen_timing = false;
        let mut seen_property = false;
        for tok in &tokens {
            let low = tok.to_lowercase();
            if let Some(secs) = parse_css_time_seconds(tok) {
                if time_count == 0 {
                    if secs < 0.0 {
                        return None;
                    }
                    rec.duration = secs;
                } else if time_count == 1 {
                    rec.delay = secs;
                } else {
                    return None;
                }
                time_count += 1;
                continue;
            }
            if is_animation_timing_token(tok) {
                if seen_timing {
                    return None;
                }
                seen_timing = true;
                rec.timing_function = tok.clone();
                continue;
            }
            if low == "all" || low == "none" || is_css_ident(tok) || tok.starts_with("--") {
                if seen_property {
                    return None;
                }
                seen_property = true;
                rec.property = tok.clone();
                continue;
            }
            return None;
        }
        records.push(rec);
    }
    Some(records)
}

fn apply_animation_longhand(prop: &str, value: &str, rec: &mut AnimationRecord) -> Option<()> {
    let v = trim_ws(value);
    let low = v.to_lowercase();
    match prop {
        "animation-name" => {
            if low == "none" {
                rec.name = None;
            } else if is_css_ident(v) {
                rec.name = Some(v.to_string());
            } else {
                return None;
            }
        }
        "animation-duration" => {
            let s = parse_css_time_seconds(v)?;
            if s < 0.0 {
                return None;
            }
            rec.duration = s;
        }
        "animation-delay" => {
            rec.delay = parse_css_time_seconds(v)?;
        }
        "animation-timing-function" => {
            if !is_animation_timing_token(v) {
                return None;
            }
            rec.timing_function = v.to_string();
        }
        "animation-iteration-count" => {
            if low == "infinite" {
                rec.iteration_count = AnimationIteration::Infinite;
            } else {
                if !is_iteration_number_token(v) {
                    return None;
                }
                let n: f64 = v.parse().ok()?;
                if !n.is_finite() || !(n > 0.0) {
                    return None;
                }
                rec.iteration_count = AnimationIteration::Finite(n);
            }
        }
        "animation-direction" => {
            if !matches!(low.as_str(), "normal" | "reverse" | "alternate" | "alternate-reverse") {
                return None;
            }
            rec.direction = low;
        }
        "animation-fill-mode" => {
            if !matches!(low.as_str(), "none" | "forwards" | "backwards" | "both") {
                return None;
            }
            rec.fill_mode = low;
        }
        "animation-play-state" => {
            if !matches!(low.as_str(), "running" | "paused") {
                return None;
            }
            rec.play_state = low;
        }
        _ => return None,
    }
    Some(())
}

fn apply_transition_longhand(prop: &str, value: &str, rec: &mut TransitionRecord) -> Option<()> {
    let v = trim_ws(value);
    let low = v.to_lowercase();
    match prop {
        "transition-property" => {
            if low == "all" || low == "none" {
                rec.property = low;
            } else if is_css_ident(v) || v.starts_with("--") {
                rec.property = v.to_string();
            } else {
                return None;
            }
        }
        "transition-duration" => {
            let s = parse_css_time_seconds(v)?;
            if s < 0.0 {
                return None;
            }
            rec.duration = s;
        }
        "transition-delay" => {
            rec.delay = parse_css_time_seconds(v)?;
        }
        "transition-timing-function" => {
            if !is_animation_timing_token(v) {
                return None;
            }
            rec.timing_function = v.to_string();
        }
        _ => return None,
    }
    Some(())
}

pub fn parse_animation_longhands(decls: &BTreeMap<String, String>) -> Option<Vec<AnimationRecord>> {
    let mut lists: Vec<(String, Vec<String>)> = Vec::new();
    let mut max_len = 1usize;
    for p in ANIMATION_LONGHAND_PROPS {
        if let Some(raw) = decls.get(*p) {
            let parts = split_comma_list(raw)?;
            if parts.len() > max_len {
                max_len = parts.len();
            }
            lists.push(((*p).to_string(), parts));
        }
    }
    let mut records = Vec::with_capacity(max_len);
    for i in 0..max_len {
        let mut rec = AnimationRecord::defaults();
        for (prop, parts) in &lists {
            let raw = &parts[i % parts.len()];
            apply_animation_longhand(prop, raw, &mut rec)?;
        }
        records.push(rec);
    }
    Some(records)
}

pub fn parse_transition_longhands(decls: &BTreeMap<String, String>) -> Option<Vec<TransitionRecord>> {
    let mut lists: Vec<(String, Vec<String>)> = Vec::new();
    let mut max_len = 1usize;
    for p in TRANSITION_LONGHAND_PROPS {
        if let Some(raw) = decls.get(*p) {
            let parts = split_comma_list(raw)?;
            if parts.len() > max_len {
                max_len = parts.len();
            }
            lists.push(((*p).to_string(), parts));
        }
    }
    let mut records = Vec::with_capacity(max_len);
    for i in 0..max_len {
        let mut rec = TransitionRecord::defaults();
        for (prop, parts) in &lists {
            let raw = &parts[i % parts.len()];
            apply_transition_longhand(prop, raw, &mut rec)?;
        }
        records.push(rec);
    }
    Some(records)
}

pub fn is_valid_animation_longhand(prop: &str, value: &str) -> bool {
    if !ANIMATION_LONGHAND_PROPS.contains(&prop) {
        return false;
    }
    let parts = match split_comma_list(value) {
        Some(p) => p,
        None => return false,
    };
    for raw in &parts {
        let mut rec = AnimationRecord::defaults();
        if apply_animation_longhand(prop, raw, &mut rec).is_none() {
            return false;
        }
    }
    true
}

pub fn is_valid_transition_longhand(prop: &str, value: &str) -> bool {
    if !TRANSITION_LONGHAND_PROPS.contains(&prop) {
        return false;
    }
    let parts = match split_comma_list(value) {
        Some(p) => p,
        None => return false,
    };
    for raw in &parts {
        let mut rec = TransitionRecord::defaults();
        if apply_transition_longhand(prop, raw, &mut rec).is_none() {
            return false;
        }
    }
    true
}

fn format_js_number(n: f64) -> String {
    if n == 0.0 {
        return "0".to_string();
    }
    format!("{}", n)
}

fn format_css_seconds(seconds: f64) -> String {
    format!("{}s", format_js_number(seconds))
}

pub fn expand_animation_shorthand(value: &str) -> Option<Vec<(String, String)>> {
    let records = parse_animation_shorthand(value)?;
    let join = |f: &dyn Fn(&AnimationRecord) -> String| -> String {
        records.iter().map(f).collect::<Vec<_>>().join(", ")
    };
    Some(vec![
        (
            "animation-name".to_string(),
            join(&|r| r.name.clone().unwrap_or_else(|| "none".to_string())),
        ),
        (
            "animation-duration".to_string(),
            join(&|r| format_css_seconds(r.duration)),
        ),
        (
            "animation-delay".to_string(),
            join(&|r| format_css_seconds(r.delay)),
        ),
        (
            "animation-timing-function".to_string(),
            join(&|r| r.timing_function.clone()),
        ),
        (
            "animation-iteration-count".to_string(),
            join(&|r| match &r.iteration_count {
                AnimationIteration::Infinite => "infinite".to_string(),
                AnimationIteration::Finite(n) => format_js_number(*n),
            }),
        ),
        (
            "animation-direction".to_string(),
            join(&|r| r.direction.clone()),
        ),
        (
            "animation-fill-mode".to_string(),
            join(&|r| r.fill_mode.clone()),
        ),
        (
            "animation-play-state".to_string(),
            join(&|r| r.play_state.clone()),
        ),
    ])
}

pub fn expand_transition_shorthand(value: &str) -> Option<Vec<(String, String)>> {
    let records = parse_transition_shorthand(value)?;
    let join = |f: &dyn Fn(&TransitionRecord) -> String| -> String {
        records.iter().map(f).collect::<Vec<_>>().join(", ")
    };
    Some(vec![
        (
            "transition-property".to_string(),
            join(&|r| r.property.clone()),
        ),
        (
            "transition-duration".to_string(),
            join(&|r| format_css_seconds(r.duration)),
        ),
        (
            "transition-delay".to_string(),
            join(&|r| format_css_seconds(r.delay)),
        ),
        (
            "transition-timing-function".to_string(),
            join(&|r| r.timing_function.clone()),
        ),
    ])
}

// ---------------------------------------------------------------------------
// Shadows
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct ShadowLayer {
    pub offset_x: f64,
    pub offset_y: f64,
    pub blur: f64,
    pub spread: f64,
    pub color: Color,
    pub inset: bool,
}

pub fn parse_shadow_list(text: &str, current: Option<Color>, ctx: &LengthCtx) -> Option<Vec<ShadowLayer>> {
    let s = trim_ws(text);
    if s.is_empty() {
        return None;
    }
    if s.to_lowercase() == "none" {
        return Some(Vec::new());
    }
    let fallback = current.unwrap_or(Color::BLACK);
    let parts = split_top_level(s, ',');
    let mut layers = Vec::new();
    for part in &parts {
        let tokens = split_value_tokens(trim_ws(part));
        if tokens.len() < 2 {
            return None;
        }
        let mut lengths: Vec<Length> = Vec::new();
        let mut color: Option<Color> = None;
        let mut inset = false;
        for tok in &tokens {
            let low = tok.to_lowercase();
            if low == "inset" {
                if inset {
                    return None;
                }
                inset = true;
                continue;
            }
            if low == "currentcolor" {
                if color.is_some() {
                    return None;
                }
                color = Some(fallback);
                continue;
            }
            if let Some(c) = parse_color(tok, Some(fallback)) {
                if color.is_some() {
                    return None;
                }
                color = Some(c);
                continue;
            }
            if let Some(len) = parse_length(tok) {
                if len.unit != LenUnit::Auto && len.unit != LenUnit::None {
                    lengths.push(len);
                    continue;
                }
            }
            return None;
        }
        if lengths.len() < 2 || lengths.len() > 4 {
            return None;
        }
        let mut numbers = Vec::with_capacity(lengths.len());
        for len in &lengths {
            if len.unit == LenUnit::Px {
                numbers.push(len.value);
                continue;
            }
            let px = resolve_length(len, ctx)?;
            numbers.push(px);
        }
        layers.push(ShadowLayer {
            offset_x: numbers[0],
            offset_y: numbers[1],
            blur: if numbers.len() > 2 { numbers[2] } else { 0.0 },
            spread: if numbers.len() > 3 { numbers[3] } else { 0.0 },
            color: color.unwrap_or(fallback),
            inset,
        });
    }
    Some(layers)
}

// ---------------------------------------------------------------------------
// Gradients and background images
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct GradientStop {
    pub color: Color,
    pub position: Option<f64>,
    pub length: Option<Length>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum GradientType {
    Linear,
    Radial,
    Conic,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Gradient {
    pub kind: GradientType,
    pub repeating: bool,
    pub angle: Option<f64>,
    pub descriptor: Option<String>,
    pub stops: Vec<GradientStop>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BgImageLayer {
    Gradient(Gradient),
    Url(String),
}

fn is_gradient_function_start(part: &str) -> bool {
    let lower = part.to_lowercase();
    let prefix_trimmed = lower
        .strip_prefix("-webkit-")
        .or_else(|| lower.strip_prefix("-moz-"))
        .or_else(|| lower.strip_prefix("-ms-"))
        .unwrap_or(&lower);
    let prefix_trimmed = prefix_trimmed.strip_prefix("repeating-").unwrap_or(prefix_trimmed);
    prefix_trimmed.starts_with("linear-gradient(")
        || prefix_trimmed.starts_with("radial-gradient(")
        || prefix_trimmed.starts_with("conic-gradient(")
}

fn gradient_position_token(tok: &str, is_conic: bool) -> Option<GradientStopPosition> {
    if let Some(p) = tok.strip_suffix('%') {
        if is_number_token(p) {
            let n: f64 = p.parse().ok()?;
            return Some(GradientStopPosition::Position(n / 100.0));
        }
    }
    if tok == "0" {
        return Some(GradientStopPosition::Position(0.0));
    }
    if is_conic {
        if let Some(deg) = parse_angle_degrees(tok) {
            return Some(GradientStopPosition::Position(deg / 360.0));
        }
    }
    if let Some(len) = parse_length(tok) {
        match len.unit {
            LenUnit::Px | LenUnit::Em | LenUnit::Rem | LenUnit::Ch | LenUnit::Vw | LenUnit::Vh => {
                return Some(GradientStopPosition::Length(len));
            }
            LenUnit::Calc => {
                if check_math_expression_valid(&len.expression) {
                    return Some(GradientStopPosition::Length(len));
                }
            }
            _ => {}
        }
    }
    None
}

enum GradientStopPosition {
    Position(f64),
    Length(Length),
}

fn parse_gradient_color_stop_token(tok: &str, fallback: Color) -> Option<Color> {
    if tok.to_lowercase() == "currentcolor" {
        return Some(fallback);
    }
    parse_color(tok, Some(fallback))
}

fn starts_with_word_boundary(low: &str, word: &str) -> bool {
    if !low.starts_with(word) {
        return false;
    }
    match low[word.len()..].chars().next() {
        None => true,
        Some(c) => !(c.is_ascii_alphanumeric() || c == '_'),
    }
}

fn normalize_ws_lower(text: &str) -> String {
    text.split_whitespace()
        .map(|t| t.to_lowercase())
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_gradient_function(text: &str, current: Option<Color>) -> Option<Gradient> {
    let s = trim_ws(text);
    let lower = s.to_lowercase();
    let open = s.find('(')?;
    if !s.ends_with(')') {
        return None;
    }
    let mut name = lower[..open].to_string();
    let stripped = name
        .strip_prefix("-webkit-")
        .or_else(|| name.strip_prefix("-moz-"))
        .or_else(|| name.strip_prefix("-ms-"))
        .map(|s| s.to_string());
    if let Some(rest) = stripped {
        name = rest;
    }
    let repeating = name.starts_with("repeating-");
    if repeating {
        name = name["repeating-".len()..].to_string();
    }
    let kind = match name.as_str() {
        "linear-gradient" => GradientType::Linear,
        "radial-gradient" => GradientType::Radial,
        "conic-gradient" => GradientType::Conic,
        _ => return None,
    };
    let inner = trim_ws(&s[open + 1..s.len() - 1]);
    if inner.is_empty() {
        return None;
    }
    let fallback = current.unwrap_or(Color::BLACK);
    let parts = split_top_level(inner, ',');
    let mut angle: Option<f64> = None;
    let mut descriptor: Option<String> = None;
    let mut stop_start = 0usize;
    let first_raw = trim_ws(&parts[0]);
    match kind {
        GradientType::Linear => {
            if let Some(deg) = parse_angle_degrees(first_raw) {
                angle = Some(deg);
                stop_start = 1;
            } else if let Some(dir) = parse_direction_degrees(first_raw) {
                angle = Some(dir);
                stop_start = 1;
            }
        }
        GradientType::Radial => {
            let first_tokens = split_value_tokens(first_raw);
            let first_low = first_raw.to_lowercase();
            let first_color = if first_tokens.is_empty() {
                None
            } else {
                parse_gradient_color_stop_token(&first_tokens[0], fallback)
            };
            let first_is_color = first_low == "currentcolor"
                || (first_tokens.len() <= 2
                    && first_color.is_some()
                    && !first_low.contains("gradient")
                    && !first_low.contains("at")
                    && !first_low.contains("circle")
                    && !first_low.contains("ellipse")
                    && !first_low.contains("closest")
                    && !first_low.contains("farthest"));
            if !first_is_color {
                descriptor = Some(first_low);
                stop_start = 1;
            }
        }
        GradientType::Conic => {
            let first_tokens = split_value_tokens(first_raw);
            let first_low = first_raw.to_lowercase();
            let first_color = if first_tokens.is_empty() {
                None
            } else {
                parse_gradient_color_stop_token(&first_tokens[0], fallback)
            };
            let first_is_color = first_low == "currentcolor"
                || (first_color.is_some()
                    && !starts_with_word_boundary(&first_low, "from")
                    && !starts_with_word_boundary(&first_low, "at"));
            if !first_is_color {
                let mut consumed_preamble = false;
                // `/^at\s+([\s\S]+)$/i`
                let at_prefix = starts_with_word_boundary(&first_low, "at")
                    && first_low.len() > 2
                    && first_low.as_bytes()[2].is_ascii_whitespace();
                if at_prefix {
                    let rest = trim_ws(&first_raw[2..]);
                    if rest.is_empty() {
                        return None;
                    }
                    descriptor = Some(format!("at {}", normalize_ws_lower(rest)));
                    consumed_preamble = true;
                } else {
                    // `/^from\s+(\S+)\s*(?:\s+([\s\S]+))?$/i`
                    let from_prefix = starts_with_word_boundary(&first_low, "from")
                        && first_low.len() > 4
                        && first_low.as_bytes()[4].is_ascii_whitespace();
                    if from_prefix {
                        let rest = trim_ws(&first_raw[4..]);
                        if rest.is_empty() {
                            return None;
                        }
                        let tok_end = rest
                            .find(|c: char| c.is_whitespace())
                            .unwrap_or(rest.len());
                        let deg_token = &rest[..tok_end];
                        let deg = parse_angle_degrees(deg_token)?;
                        angle = Some(deg);
                        consumed_preamble = true;
                        let remainder = trim_ws(&rest[tok_end..]);
                        if !remainder.is_empty() {
                            let rem_lower = remainder.to_lowercase();
                            let rest_at_prefix = starts_with_word_boundary(&rem_lower, "at")
                                && rem_lower.len() > 2
                                && rem_lower.as_bytes()[2].is_ascii_whitespace();
                            if !rest_at_prefix {
                                return None;
                            }
                            let at_rest = trim_ws(&remainder[2..]);
                            if at_rest.is_empty() {
                                return None;
                            }
                            descriptor = Some(format!("at {}", normalize_ws_lower(at_rest)));
                        }
                    }
                }
                if !consumed_preamble {
                    return None;
                }
                stop_start = 1;
            }
        }
    }
    let is_conic = kind == GradientType::Conic;
    let mut stops: Vec<GradientStop> = Vec::new();
    for part in parts.iter().skip(stop_start) {
        let tokens = split_value_tokens(trim_ws(part));
        if tokens.is_empty() {
            return None;
        }
        let mut color: Option<Color> = None;
        let mut positions: Vec<GradientStopPosition> = Vec::new();
        for tok in &tokens {
            if let Some(col) = parse_gradient_color_stop_token(tok, fallback) {
                if color.is_some() {
                    return None;
                }
                color = Some(col);
                continue;
            }
            let pos = gradient_position_token(tok, is_conic)?;
            if positions.len() >= 2 {
                return None;
            }
            positions.push(pos);
        }
        let color = color?;
        if positions.is_empty() {
            stops.push(GradientStop {
                color,
                position: None,
                length: None,
            });
        } else {
            for pos in positions {
                match pos {
                    GradientStopPosition::Position(p) => stops.push(GradientStop {
                        color,
                        position: Some(p),
                        length: None,
                    }),
                    GradientStopPosition::Length(len) => stops.push(GradientStop {
                        color,
                        position: None,
                        length: Some(len),
                    }),
                }
            }
        }
    }
    if stops.len() < 2 {
        return None;
    }
    Some(Gradient {
        kind,
        repeating,
        angle,
        descriptor,
        stops,
    })
}

pub fn parse_gradient(text: &str, current: Option<Color>) -> Option<Gradient> {
    parse_gradient_function(text, current)
}

pub fn parse_url_function(text: &str) -> Option<String> {
    let s = trim_ws(text);
    let lower = s.to_lowercase();
    if !lower.starts_with("url(") || !s.ends_with(')') {
        return None;
    }
    let inner = trim_ws(&s[4..s.len() - 1]);
    let unquoted = if (inner.starts_with('"') && inner.ends_with('"') && inner.len() >= 2)
        || (inner.starts_with('\'') && inner.ends_with('\'') && inner.len() >= 2)
    {
        &inner[1..inner.len() - 1]
    } else {
        inner
    };
    if unquoted.is_empty() {
        None
    } else {
        Some(unquoted.to_string())
    }
}

pub fn parse_background_image_layers(text: &str, current: Option<Color>) -> Option<Vec<BgImageLayer>> {
    let s = trim_ws(text);
    if s.is_empty() {
        return None;
    }
    if s.to_lowercase() == "none" {
        return Some(Vec::new());
    }
    let parts = split_top_level(s, ',');
    let mut layers = Vec::new();
    for raw_part in &parts {
        let part = trim_ws(raw_part);
        if part.is_empty() {
            return None;
        }
        if part.to_lowercase().starts_with("url(") {
            layers.push(BgImageLayer::Url(parse_url_function(part)?));
            continue;
        }
        if is_gradient_function_start(part) {
            layers.push(BgImageLayer::Gradient(parse_gradient(part, current)?));
            continue;
        }
        return None;
    }
    Some(layers)
}

/// True when `text` contains a CSS function token whose identifier is one of
/// `names` (case-insensitive, identifier boundary aware, quoted strings skipped).
fn contains_function_ident(text: &str, names: &[&str]) -> bool {
    let lower = text.to_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let ch = bytes[i];
        if let Some(q) = quote {
            if ch == b'\\' {
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == b'"' || ch == b'\'' {
            quote = Some(ch);
            i += 1;
            continue;
        }
        let starts_dash_ident = ch == b'-'
            && i + 1 < bytes.len()
            && bytes[i + 1].is_ascii_alphabetic();
        let starts_ident = ch.is_ascii_alphabetic() || ch == b'_';
        let prev_is_ident = i > 0 && {
            let p = bytes[i - 1];
            p.is_ascii_alphanumeric() || p == b'_'
        };
        if (starts_ident || starts_dash_ident) && !prev_is_ident {
            let start = i;
            i += 1;
            while i < bytes.len() {
                let c = bytes[i];
                if c.is_ascii_alphanumeric() || c == b'_' || c == b'-' {
                    i += 1;
                } else {
                    break;
                }
            }
            let ident = &lower[start..i];
            let stripped = ident
                .strip_prefix("-webkit-")
                .or_else(|| ident.strip_prefix("-moz-"))
                .or_else(|| ident.strip_prefix("-ms-"))
                .or_else(|| ident.strip_prefix("-o-"))
                .or_else(|| ident.strip_prefix("-khtml-"))
                .unwrap_or(ident);
            let mut j = i;
            while j < bytes.len() && (bytes[j] as char).is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len()
                && bytes[j] == b'('
                && (names.contains(&ident) || names.contains(&stripped))
            {
                return true;
            }
            continue;
        }
        i += 1;
    }
    false
}

/// True when `text` contains an `env()` function token (case-insensitive,
/// identifier boundary aware, quoted strings skipped). Kept as the generic
/// detector for callers/tests; M236 routes env() through
/// `resolve_env_length_px` / `env_terms_resolvable` instead of failing every
/// declaration closed.
pub fn has_env_function(text: &str) -> bool {
    const NAMES: &[&str] = &["env"];
    contains_function_ident(text, NAMES)
}

// ---------------------------------------------------------------------------
// Background position/size + object-position canonicalizers
// ---------------------------------------------------------------------------

fn is_bg_position_length_token(tok: &str) -> bool {
    match parse_length(tok) {
        Some(len) => match len.unit {
            LenUnit::Auto | LenUnit::None => false,
            LenUnit::Calc => check_math_expression_valid(&len.expression),
            _ => true,
        },
        None => false,
    }
}

#[derive(Clone)]
struct PosItem {
    kind: &'static str,
    axis: &'static str,
    text: String,
    value: String,
}

fn classify_bg_position_token(tok: &str, allow_bg_keywords: bool) -> Option<PosItem> {
    let low = tok.trim().to_lowercase();
    let is_kw = matches!(low.as_str(), "left" | "right" | "top" | "bottom" | "center");
    if is_kw && (allow_bg_keywords || matches!(low.as_str(), "left" | "right" | "top" | "bottom" | "center")) {
        let axis = if matches!(low.as_str(), "left" | "right") {
            "h"
        } else if matches!(low.as_str(), "top" | "bottom") {
            "v"
        } else {
            "both"
        };
        return Some(PosItem {
            kind: "keyword",
            axis,
            text: low.clone(),
            value: low,
        });
    }
    if is_bg_position_length_token(tok) {
        return Some(PosItem {
            kind: "length",
            axis: "both",
            text: tok.trim().to_string(),
            value: tok.trim().to_string(),
        });
    }
    None
}

fn parse_bg_position_layer(tokens: &[String]) -> Option<String> {
    if tokens.is_empty() || tokens.len() > 4 {
        return None;
    }
    let items: Vec<Option<PosItem>> = tokens
        .iter()
        .map(|t| classify_bg_position_token(t, true))
        .collect();
    if items.iter().any(|i| i.is_none()) {
        return None;
    }
    let items: Vec<PosItem> = items.into_iter().map(|i| i.unwrap()).collect();
    if tokens.len() <= 2 {
        if items.len() == 1 {
            let it = &items[0];
            return Some(if it.axis == "v" {
                format!("center {}", it.text)
            } else {
                format!("{} center", it.text)
            });
        }
        let mut a = items[0].clone();
        let mut b = items[1].clone();
        if a.axis == "v" && (b.axis == "h" || (b.kind == "keyword" && b.value == "center")) {
            std::mem::swap(&mut a, &mut b);
        } else if a.kind == "keyword" && a.value == "center" && b.axis == "h" {
            std::mem::swap(&mut a, &mut b);
        }
        if a.axis == "v" || b.axis == "h" {
            return None;
        }
        if a.axis == "h" && b.axis == "h" {
            return None;
        }
        if a.axis == "v" && b.axis == "v" {
            return None;
        }
        return Some(format!("{} {}", a.text, b.text));
    }
    let mut x: Option<String> = None;
    let mut y: Option<String> = None;
    let mut centers = 0usize;
    let mut i = 0usize;
    while i < tokens.len() {
        let kw = classify_bg_position_token(&tokens[i], true)?;
        if kw.kind != "keyword" {
            return None;
        }
        if kw.value == "center" {
            centers += 1;
            i += 1;
            continue;
        }
        let is_x = kw.axis == "h";
        let mut item_text = kw.text;
        let mut consumed = 1usize;
        if i + 1 < tokens.len() {
            if let Some(maybe) = classify_bg_position_token(&tokens[i + 1], true) {
                if maybe.kind == "length" {
                    item_text = format!("{} {}", item_text, maybe.text);
                    consumed = 2;
                }
            }
        }
        if is_x {
            if x.is_some() {
                return None;
            }
            x = Some(item_text);
        } else {
            if y.is_some() {
                return None;
            }
            y = Some(item_text);
        }
        i += consumed;
    }
    if centers > 0 {
        if centers != 1 {
            return None;
        }
        if x.is_none() && y.is_some() {
            x = Some("center".to_string());
        } else if y.is_none() && x.is_some() {
            y = Some("center".to_string());
        } else {
            return None;
        }
    }
    Some(format!("{} {}", x?, y?))
}

pub fn parse_background_position(text: &str) -> Option<String> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    let layers = split_top_level(trimmed, ',');
    if layers.is_empty() {
        return None;
    }
    let mut out = Vec::new();
    for layer in &layers {
        let tokens = split_value_tokens(trim_ws(layer));
        out.push(parse_bg_position_layer(&tokens)?);
    }
    Some(out.join(", "))
}

fn parse_bg_size_layer(tokens: &[String]) -> Option<String> {
    if tokens.is_empty() || tokens.len() > 2 {
        return None;
    }
    let lows: Vec<String> = tokens.iter().map(|t| trim_ws(t).to_lowercase()).collect();
    if lows.len() == 1 && (lows[0] == "cover" || lows[0] == "contain") {
        return Some(lows[0].clone());
    }
    let ok = |tok: &str, low: &str| -> bool {
        if low == "auto" {
            return true;
        }
        if low == "cover" || low == "contain" {
            return false;
        }
        is_bg_position_length_token(tok)
    };
    for (idx, tok) in tokens.iter().enumerate() {
        if !ok(tok, &lows[idx]) {
            return None;
        }
    }
    let parts: Vec<String> = tokens
        .iter()
        .enumerate()
        .map(|(idx, t)| {
            if lows[idx] == "auto" {
                "auto".to_string()
            } else {
                t.trim().to_string()
            }
        })
        .collect();
    Some(parts.join(" "))
}

pub fn parse_background_size(text: &str) -> Option<String> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    let layers = split_top_level(trimmed, ',');
    if layers.is_empty() {
        return None;
    }
    let mut out = Vec::new();
    for layer in &layers {
        let tokens = split_value_tokens(trim_ws(layer));
        out.push(parse_bg_size_layer(&tokens)?);
    }
    Some(out.join(", "))
}

/// Normalizes `object-position` to canonical "x y" text (1-2 values).
pub fn parse_object_position(text: &str) -> Option<String> {
    let tokens = split_value_tokens(trim_ws(text));
    if tokens.is_empty() || tokens.len() > 2 {
        return None;
    }
    let items: Vec<Option<PosItem>> = tokens
        .iter()
        .map(|t| classify_bg_position_token(t, true))
        .collect();
    if items.iter().any(|i| i.is_none()) {
        return None;
    }
    let items: Vec<PosItem> = items.into_iter().map(|i| i.unwrap()).collect();
    let center = PosItem {
        kind: "keyword",
        axis: "both",
        text: "center".to_string(),
        value: "center".to_string(),
    };
    let (x, y);
    if items.len() == 1 {
        let it = &items[0];
        if it.axis == "v" {
            x = center.clone();
            y = it.clone();
        } else {
            x = it.clone();
            y = center.clone();
        }
    } else {
        let mut a = items[0].clone();
        let mut b = items[1].clone();
        if a.axis == "v" && (b.axis == "h" || (b.kind == "keyword" && b.value == "center")) {
            std::mem::swap(&mut a, &mut b);
        } else if a.kind == "keyword" && a.value == "center" && b.axis == "h" {
            std::mem::swap(&mut a, &mut b);
        }
        if a.axis == "h" && b.axis == "h" {
            return None;
        }
        if a.axis == "v" && b.axis == "v" {
            return None;
        }
        if a.axis == "v" {
            return None;
        }
        if b.axis == "h" {
            return None;
        }
        x = a;
        y = b;
    }
    if (x.kind == "keyword" && x.axis == "v") || (y.kind == "keyword" && y.axis == "h") {
        return None;
    }
    Some(format!("{} {}", x.text, y.text))
}

// ---------------------------------------------------------------------------
// clip-path
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct ClipLength {
    pub value: f64,
    pub unit: LenUnit,
    pub expression: String,
}

impl ClipLength {
    fn from_len(len: Length) -> Self {
        Self {
            value: len.value,
            unit: len.unit,
            expression: len.expression,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClipValue {
    Keyword(String),
    Length(ClipLength),
    Offset { keyword: String, offset: ClipLength },
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClipShape {
    Polygon {
        fill_rule: &'static str,
        points: Vec<(ClipLength, ClipLength)>,
    },
    Inset {
        top: ClipLength,
        right: ClipLength,
        bottom: ClipLength,
        left: ClipLength,
        round_horizontal: Option<[ClipLength; 4]>,
        round_vertical: Option<[ClipLength; 4]>,
    },
    Circle {
        radius: ClipValue,
        position_x: ClipValue,
        position_y: ClipValue,
    },
    Ellipse {
        radius_x: ClipValue,
        radius_y: ClipValue,
        position_x: ClipValue,
        position_y: ClipValue,
    },
}

fn split_function_token(token: &str) -> Option<(String, String)> {
    let text = trim_ws(token);
    let open = text.find('(')?;
    if open == 0 {
        return None;
    }
    let name: String = text[..open].chars().collect();
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return None;
    }
    let chars: Vec<char> = text.chars().collect();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut i = open;
    let mut close = None;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(q) = quote {
            if ch == '\\' {
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            i += 1;
            continue;
        }
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth -= 1;
            if depth == 0 {
                close = Some(i);
                break;
            }
        }
        i += 1;
    }
    let close = close?;
    if close != chars.len() - 1 {
        return None;
    }
    let inner: String = chars[open + 1..close].iter().collect();
    Some((name.to_lowercase(), trim_ws(&inner).to_string()))
}

fn parse_clip_length_token(token: &str, non_negative: bool) -> Option<ClipLength> {
    let len = parse_length(token)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    if len.unit == LenUnit::Calc {
        if !check_math_expression_valid(&len.expression) {
            return None;
        }
        if non_negative && check_math_provably_negative(&len.expression) {
            return None;
        }
        return Some(ClipLength {
            value: 0.0,
            unit: LenUnit::Calc,
            expression: len.expression,
        });
    }
    if non_negative && len.value < 0.0 {
        return None;
    }
    Some(ClipLength::from_len(len))
}

fn parse_clip_radius(token: &str) -> Option<ClipValue> {
    let low = trim_ws(token).to_lowercase();
    if matches!(low.as_str(), "closest-side" | "farthest-side" | "closest-corner" | "farthest-corner") {
        return Some(ClipValue::Keyword(low));
    }
    parse_clip_length_token(token, true).map(ClipValue::Length)
}

fn expand_four<T: Clone>(values: &[T]) -> [T; 4] {
    match values.len() {
        1 => [values[0].clone(), values[0].clone(), values[0].clone(), values[0].clone()],
        2 => [values[0].clone(), values[1].clone(), values[0].clone(), values[1].clone()],
        3 => [values[0].clone(), values[1].clone(), values[2].clone(), values[1].clone()],
        _ => [values[0].clone(), values[1].clone(), values[2].clone(), values[3].clone()],
    }
}

fn parse_clip_position(tokens: &[String]) -> Option<(ClipValue, ClipValue)> {
    if tokens.is_empty() || tokens.len() > 4 {
        return None;
    }
    let kw_of = |tok: &str| -> Option<ClipValue> {
        let low = trim_ws(tok).to_lowercase();
        if matches!(low.as_str(), "left" | "right" | "top" | "bottom" | "center") {
            Some(ClipValue::Keyword(low))
        } else {
            None
        }
    };
    let len_of = |tok: &str| -> Option<ClipValue> {
        parse_clip_length_token(tok, false).map(ClipValue::Length)
    };
    let classify = |tok: &str| -> Option<ClipValue> { kw_of(tok).or_else(|| len_of(tok)) };
    let is_v = |it: &ClipValue| matches!(it, ClipValue::Keyword(k) if k == "top" || k == "bottom");
    let is_h = |it: &ClipValue| matches!(it, ClipValue::Keyword(k) if k == "left" || k == "right");
    let is_c = |it: &ClipValue| matches!(it, ClipValue::Keyword(k) if k == "center");
    let center = || ClipValue::Keyword("center".to_string());
    if tokens.len() <= 2 {
        let mut items = Vec::new();
        for tok in tokens {
            items.push(classify(tok)?);
        }
        if items.len() == 1 {
            let it = items[0].clone();
            if is_v(&it) {
                return Some((center(), it));
            }
            if is_h(&it) || is_c(&it) || matches!(it, ClipValue::Length(_)) {
                return Some((it, center()));
            }
            return None;
        }
        let mut a = items[0].clone();
        let mut b = items[1].clone();
        if is_v(&a) && (is_h(&b) || is_c(&b)) {
            std::mem::swap(&mut a, &mut b);
        } else if is_c(&a) && is_h(&b) {
            std::mem::swap(&mut a, &mut b);
        }
        if is_v(&a) {
            return None;
        }
        if is_h(&b) {
            return None;
        }
        return Some((a, b));
    }
    let mut x: Option<ClipValue> = None;
    let mut y: Option<ClipValue> = None;
    let mut centers = 0usize;
    let mut i = 0usize;
    while i < tokens.len() {
        let kw = match kw_of(&tokens[i]) {
            Some(ClipValue::Keyword(k)) => k,
            _ => return None,
        };
        if kw == "center" {
            centers += 1;
            i += 1;
            continue;
        }
        let is_x = kw == "left" || kw == "right";
        let off = if i + 1 < tokens.len() { len_of(&tokens[i + 1]) } else { None };
        let item = match off {
            Some(ClipValue::Length(offset)) => ClipValue::Offset {
                keyword: kw.clone(),
                offset,
            },
            _ => ClipValue::Keyword(kw.clone()),
        };
        let consumed = if matches!(item, ClipValue::Offset { .. }) { 2 } else { 1 };
        if is_x {
            if x.is_some() {
                return None;
            }
            x = Some(item);
        } else {
            if y.is_some() {
                return None;
            }
            y = Some(item);
        }
        i += consumed;
    }
    if centers > 0 {
        if centers != 1 {
            return None;
        }
        if x.is_none() && y.is_some() {
            x = Some(center());
        } else if y.is_none() && x.is_some() {
            y = Some(center());
        } else {
            return None;
        }
    }
    Some((x?, y?))
}

pub fn parse_clip_path(text: &str) -> Option<ClipShape> {
    let s = trim_ws(text);
    if s.is_empty() {
        return None;
    }
    let (name, inner) = split_function_token(s)?;
    match name.as_str() {
        "polygon" => {
            if inner.is_empty() {
                return None;
            }
            let parts: Vec<String> = split_top_level(&inner, ',')
                .into_iter()
                .map(|p| trim_ws(&p).to_string())
                .collect();
            if parts.iter().any(|p| p.is_empty()) {
                return None;
            }
            let mut fill_rule = "nonzero";
            let mut start = 0usize;
            let first_low = parts[0].to_lowercase();
            if first_low == "nonzero" || first_low == "evenodd" {
                fill_rule = if first_low == "evenodd" { "evenodd" } else { "nonzero" };
                start = 1;
            }
            let point_parts = &parts[start..];
            if point_parts.len() < 3 {
                return None;
            }
            let mut points = Vec::new();
            for part in point_parts {
                let toks = split_value_tokens(part);
                if toks.len() != 2 {
                    return None;
                }
                let x = parse_clip_length_token(&toks[0], false)?;
                let y = parse_clip_length_token(&toks[1], false)?;
                points.push((x, y));
            }
            Some(ClipShape::Polygon { fill_rule, points })
        }
        "inset" => {
            if inner.is_empty() {
                return None;
            }
            let tokens = split_value_tokens(&inner);
            let lower: Vec<String> = tokens.iter().map(|t| t.to_lowercase()).collect();
            let round_idx = lower.iter().position(|t| t == "round");
            if let Some(ri) = round_idx {
                if lower[ri + 1..].iter().any(|t| t == "round") {
                    return None;
                }
            }
            let offset_tokens: &[String] = match round_idx {
                Some(ri) => &tokens[..ri],
                None => &tokens[..],
            };
            if offset_tokens.is_empty() || offset_tokens.len() > 4 {
                return None;
            }
            let mut offsets = Vec::new();
            for t in offset_tokens {
                offsets.push(parse_clip_length_token(t, false)?);
            }
            let [top, right, bottom, left] = expand_four(&offsets);
            let mut round_horizontal: Option<[ClipLength; 4]> = None;
            let mut round_vertical: Option<[ClipLength; 4]> = None;
            if let Some(ri) = round_idx {
                let round_text = tokens[ri + 1..].join(" ");
                if round_text.is_empty() {
                    return None;
                }
                let groups: Vec<String> = split_top_level(&round_text, '/')
                    .into_iter()
                    .map(|g| trim_ws(&g).to_string())
                    .collect();
                if groups.is_empty() || groups.len() > 2 || groups.iter().any(|g| g.is_empty()) {
                    return None;
                }
                let expand_radii = |group: &str| -> Option<[ClipLength; 4]> {
                    let toks = split_value_tokens(group);
                    if toks.is_empty() || toks.len() > 4 {
                        return None;
                    }
                    let mut vals = Vec::new();
                    for t in &toks {
                        vals.push(parse_clip_length_token(t, true)?);
                    }
                    Some(expand_four(&vals))
                };
                round_horizontal = Some(expand_radii(&groups[0])?);
                if groups.len() == 2 {
                    round_vertical = Some(expand_radii(&groups[1])?);
                }
            }
            Some(ClipShape::Inset {
                top,
                right,
                bottom,
                left,
                round_horizontal,
                round_vertical,
            })
        }
        "circle" | "ellipse" => {
            let tokens = if inner.is_empty() { Vec::new() } else { split_value_tokens(&inner) };
            let lower: Vec<String> = tokens.iter().map(|t| t.to_lowercase()).collect();
            let at_indexes: Vec<usize> = lower
                .iter()
                .enumerate()
                .filter(|(_, t)| t.as_str() == "at")
                .map(|(i, _)| i)
                .collect();
            if at_indexes.len() > 1 {
                return None;
            }
            let at_idx = at_indexes.first().copied().unwrap_or(tokens.len());
            let radius_tokens = &tokens[..at_idx];
            let (position_x, position_y) = if at_idx != tokens.len() {
                let pos_tokens = &tokens[at_idx + 1..];
                if pos_tokens.is_empty() {
                    return None;
                }
                parse_clip_position(pos_tokens)?
            } else {
                (
                    ClipValue::Keyword("center".to_string()),
                    ClipValue::Keyword("center".to_string()),
                )
            };
            let default_radius = || ClipValue::Keyword("closest-side".to_string());
            if name == "circle" {
                if radius_tokens.len() > 1 {
                    return None;
                }
                let radius = if radius_tokens.len() == 1 {
                    parse_clip_radius(&radius_tokens[0])?
                } else {
                    default_radius()
                };
                Some(ClipShape::Circle {
                    radius,
                    position_x,
                    position_y,
                })
            } else {
                if radius_tokens.len() != 0 && radius_tokens.len() != 2 {
                    return None;
                }
                let (radius_x, radius_y) = if radius_tokens.len() == 2 {
                    (
                        parse_clip_radius(&radius_tokens[0])?,
                        parse_clip_radius(&radius_tokens[1])?,
                    )
                } else {
                    (default_radius(), default_radius())
                };
                Some(ClipShape::Ellipse {
                    radius_x,
                    radius_y,
                    position_x,
                    position_y,
                })
            }
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum FilterStep {
    Url { url: String },
    DropShadow {
        offset_x: f64,
        offset_y: f64,
        blur: f64,
        color: Color,
    },
    Blur { value: f64 },
    HueRotate { value: f64 },
    Adjust { kind: &'static str, value: f64 },
}

impl FilterStep {
    pub fn type_name(&self) -> &'static str {
        match self {
            FilterStep::Url { .. } => "url",
            FilterStep::DropShadow { .. } => "drop-shadow",
            FilterStep::Blur { .. } => "blur",
            FilterStep::HueRotate { .. } => "hue-rotate",
            FilterStep::Adjust { kind, .. } => kind,
        }
    }
}

fn split_filter_function_tokens(text: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut pos = 0usize;
    let mut tokens = Vec::new();
    while pos < n {
        while pos < n && chars[pos].is_whitespace() {
            pos += 1;
        }
        if pos >= n {
            break;
        }
        let start = pos;
        while pos < n && (chars[pos].is_ascii_alphanumeric() || chars[pos] == '-') {
            pos += 1;
        }
        if pos == start || pos >= n || chars[pos] != '(' {
            return None;
        }
        let mut depth = 0i32;
        let mut quote: Option<char> = None;
        while pos < n {
            let ch = chars[pos];
            if let Some(q) = quote {
                if ch == '\\' {
                    pos += 2;
                    continue;
                }
                if ch == q {
                    quote = None;
                }
                pos += 1;
                continue;
            }
            if ch == '"' || ch == '\'' {
                quote = Some(ch);
                pos += 1;
                continue;
            }
            if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth -= 1;
                if depth == 0 {
                    pos += 1;
                    break;
                }
            }
            pos += 1;
        }
        if depth != 0 || quote.is_some() {
            return None;
        }
        let tok: String = chars[start..pos].iter().collect();
        tokens.push(tok);
    }
    Some(tokens)
}

fn parse_filter_length_token(tok: &str) -> Option<Length> {
    if let Some(len) = parse_length(tok) {
        return Some(len);
    }
    // JS `parseFilterLengthToken`: bare `env(...)` is a function token rather
    // than a calc() token, so route it through the calc path like
    // `calc(env(...))` (both share resolveEnvLengthPxSafe and the viewport gate).
    if starts_with_env_call(tok) {
        return Some(Length {
            value: 0.0,
            unit: LenUnit::Calc,
            expression: tok.to_string(),
        });
    }
    None
}

fn resolve_filter_length(
    len: &Length,
    ctx: &LengthCtx,
    allow_negative: bool,
    ch: Option<f64>,
) -> Option<f64> {
    let px = match len.unit {
        LenUnit::Px => len.value,
        LenUnit::Rem | LenUnit::Em | LenUnit::Ch => resolve_length_ch(len, ctx, ch)?,
        LenUnit::Calc => {
            // JS gates calc()/viewport/env terms on a usable lengthCtx
            // viewport; env() then resolves through resolveLength with the
            // lengthCtx safe-area insets.
            let expr_low = len.expression.to_lowercase();
            let has_viewport_term = expr_low.contains("vw")
                || expr_low.contains("vh")
                || has_env_call(&len.expression);
            if has_viewport_term && !ctx.has_usable_viewport() {
                return None;
            }
            resolve_length_ch(len, ctx, ch)?
        }
        LenUnit::Vw | LenUnit::Vh => {
            // JS gates literal vw/vh filter lengths on a usable viewport
            // (finite width/height >= 0; a 0x0 viewport resolves to 0px).
            if !ctx.has_usable_viewport() {
                return None;
            }
            resolve_length_ch(len, ctx, ch)?
        }
        LenUnit::Percent => return None,
        _ => return None,
    };
    if !px.is_finite() {
        return None;
    }
    if !allow_negative && px < 0.0 {
        return None;
    }
    Some(px)
}

fn filter_number_re(s: &str) -> bool {
    is_number_token(s)
}

pub fn parse_filter_list(text: &str, current: Color, ctx: &LengthCtx) -> Option<Vec<FilterStep>> {
    parse_filter_list_ch(text, current, ctx, None)
}

pub fn parse_filter_list_ch(
    text: &str,
    current: Color,
    ctx: &LengthCtx,
    ch: Option<f64>,
) -> Option<Vec<FilterStep>> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.to_lowercase() == "none" {
        return Some(Vec::new());
    }
    let tokens = split_filter_function_tokens(trimmed)?;
    if tokens.is_empty() {
        return None;
    }
    let fallback = current;
    let mut out = Vec::new();
    for token in &tokens {
        let (name, inner) = split_function_token(token)?;
        match name.as_str() {
            "url" => {
                if inner.is_empty() {
                    return None;
                }
                let args = split_value_tokens(&inner);
                if args.len() != 1 {
                    return None;
                }
                let mut url = args[0].clone();
                if (url.starts_with('"') && url.ends_with('"') && url.len() >= 2)
                    || (url.starts_with('\'') && url.ends_with('\'') && url.len() >= 2)
                {
                    url = url[1..url.len() - 1].to_string();
                }
                if url.is_empty() {
                    return None;
                }
                out.push(FilterStep::Url { url });
            }
            "drop-shadow" => {
                let args = if inner.is_empty() { Vec::new() } else { split_value_tokens(&inner) };
                if args.len() < 2 || args.len() > 4 {
                    return None;
                }
                let mut lengths: Vec<f64> = Vec::new();
                let mut color: Option<Color> = None;
                for tok in &args {
                    let low = tok.to_lowercase();
                    if low == "inset" {
                        return None;
                    }
                    if low == "currentcolor" {
                        if color.is_some() {
                            return None;
                        }
                        color = Some(fallback);
                        continue;
                    }
                    if let Some(c) = parse_color(tok, Some(fallback)) {
                        if color.is_some() {
                            return None;
                        }
                        color = Some(c);
                        continue;
                    }
                    if low.starts_with("color-mix") {
                        return None;
                    }
                    let len = parse_filter_length_token(tok)?;
                    if len.unit == LenUnit::Percent || len.unit == LenUnit::Auto || len.unit == LenUnit::None {
                        return None;
                    }
                    let allow_negative = lengths.len() < 2;
                    let px = resolve_filter_length(&len, ctx, allow_negative, ch)?;
                    lengths.push(px);
                }
                if lengths.len() < 2 || lengths.len() > 3 {
                    return None;
                }
                out.push(FilterStep::DropShadow {
                    offset_x: lengths[0],
                    offset_y: lengths[1],
                    blur: if lengths.len() == 3 { lengths[2] } else { 0.0 },
                    color: color.unwrap_or(fallback),
                });
            }
            "blur" => {
                let args = if inner.is_empty() { Vec::new() } else { split_value_tokens(&inner) };
                if args.len() > 1 {
                    return None;
                }
                let mut radius = 0.0;
                if args.len() == 1 {
                    let len = parse_filter_length_token(&args[0])?;
                    if len.unit == LenUnit::Percent || len.unit == LenUnit::Auto || len.unit == LenUnit::None {
                        return None;
                    }
                    radius = resolve_filter_length(&len, ctx, false, ch)?;
                    if radius < 0.0 {
                        return None;
                    }
                }
                out.push(FilterStep::Blur { value: radius });
            }
            "hue-rotate" => {
                let args = if inner.is_empty() { Vec::new() } else { split_value_tokens(&inner) };
                if args.len() > 1 {
                    return None;
                }
                let mut value = 0.0;
                if args.len() == 1 {
                    let mut deg = parse_angle_degrees(&args[0]);
                    if deg.is_none() {
                        let lower = args[0].to_lowercase();
                        if lower.starts_with("calc(")
                            || lower.starts_with("clamp(")
                            || lower.starts_with("min(")
                            || lower.starts_with("max(")
                        {
                            if let Some(res) = evaluate_calc_ch(&args[0], ctx, ch) {
                                if !res.is_length && res.value.is_finite() {
                                    deg = Some(res.value);
                                }
                            }
                        }
                    }
                    if deg.is_none() && filter_number_re(&trim_ws(&args[0])) {
                        let n: f64 = trim_ws(&args[0]).parse().ok()?;
                        if n == 0.0 {
                            deg = Some(0.0);
                        }
                    }
                    value = deg?;
                }
                out.push(FilterStep::HueRotate { value });
            }
            "brightness" | "contrast" | "grayscale" | "invert" | "opacity" | "saturate" | "sepia" => {
                let args = if inner.is_empty() { Vec::new() } else { split_value_tokens(&inner) };
                if args.len() > 1 {
                    return None;
                }
                let mut value = 1.0;
                if args.len() == 1 {
                    let tok = &args[0];
                    let parsed: Option<f64>;
                    if let Some(p) = tok.strip_suffix('%') {
                        if filter_number_re(p) {
                            let n: f64 = p.parse().ok()?;
                            parsed = if n.is_finite() { Some(n / 100.0) } else { None };
                        } else {
                            parsed = None;
                        }
                    } else if is_number_token(tok) {
                        parsed = tok.parse::<f64>().ok().filter(|n| n.is_finite());
                    } else {
                        let lower = tok.to_lowercase();
                        if lower.starts_with("calc(")
                            || lower.starts_with("clamp(")
                            || lower.starts_with("min(")
                            || lower.starts_with("max(")
                        {
                            parsed = evaluate_calc_ch(tok, ctx, ch)
                                .filter(|r| !r.is_length && r.value.is_finite())
                                .map(|r| r.value);
                        } else {
                            parsed = None;
                        }
                    }
                    let mut v = parsed?;
                    if !v.is_finite() || v < 0.0 {
                        return None;
                    }
                    if matches!(name.as_str(), "grayscale" | "invert" | "opacity" | "sepia") {
                        v = v.min(1.0);
                    }
                    value = v;
                }
                let kind: &'static str = match name.as_str() {
                    "brightness" => "brightness",
                    "contrast" => "contrast",
                    "grayscale" => "grayscale",
                    "invert" => "invert",
                    "opacity" => "opacity",
                    "saturate" => "saturate",
                    _ => "sepia",
                };
                out.push(FilterStep::Adjust { kind, value });
            }
            _ => return None,
        }
    }
    Some(out)
}

// ---------------------------------------------------------------------------
// Font / table helpers
// ---------------------------------------------------------------------------

pub fn parse_font_style(text: &str) -> Option<&'static str> {
    let tokens: Vec<String> = trim_ws(text).to_lowercase().split_whitespace().map(|s| s.to_string()).collect();
    if tokens.len() == 1 {
        return match tokens[0].as_str() {
            "normal" => Some("normal"),
            "italic" => Some("italic"),
            "oblique" => Some("oblique"),
            _ => None,
        };
    }
    if tokens.len() == 2 && tokens[0] == "oblique" && parse_angle_degrees(&tokens[1]).is_some() {
        return Some("oblique");
    }
    None
}

pub fn parse_font_variant_numeric(text: &str) -> Option<Vec<String>> {
    let tokens: Vec<String> = trim_ws(text).to_lowercase().split_whitespace().map(|s| s.to_string()).collect();
    if tokens.is_empty() {
        return None;
    }
    if tokens.iter().any(|t| t == "normal") {
        return if tokens.len() == 1 { Some(tokens) } else { None };
    }
    const KEYWORDS: &[&str] = &[
        "lining-nums",
        "oldstyle-nums",
        "proportional-nums",
        "tabular-nums",
        "diagonal-fractions",
        "stacked-fractions",
        "ordinal",
        "slashed-zero",
    ];
    let mut seen: Vec<String> = Vec::new();
    for tok in &tokens {
        if !KEYWORDS.contains(&tok.as_str()) || seen.contains(tok) {
            return None;
        }
        seen.push(tok.clone());
    }
    let conflicts = [
        ("lining-nums", "oldstyle-nums"),
        ("proportional-nums", "tabular-nums"),
        ("diagonal-fractions", "stacked-fractions"),
    ];
    for (a, b) in conflicts {
        if seen.iter().any(|s| s == a) && seen.iter().any(|s| s == b) {
            return None;
        }
    }
    Some(tokens)
}

pub fn parse_table_layout(text: &str) -> Option<&'static str> {
    ascii_trim_lower(text).map(|low| match low.as_str() {
        "auto" => "auto",
        "fixed" => "fixed",
        _ => "",
    }).filter(|s| !s.is_empty())
}

pub fn parse_border_collapse(text: &str) -> Option<&'static str> {
    ascii_trim_lower(text).map(|low| match low.as_str() {
        "collapse" => "collapse",
        "separate" => "separate",
        _ => "",
    }).filter(|s| !s.is_empty())
}

pub fn parse_caption_side(text: &str) -> Option<&'static str> {
    ascii_trim_lower(text).map(|low| match low.as_str() {
        "top" => "top",
        "bottom" => "bottom",
        "left" => "left",
        "right" => "right",
        "block-start" => "block-start",
        "block-end" => "block-end",
        "inline" => "inline",
        "inline-start" => "inline-start",
        "inline-end" => "inline-end",
        _ => "",
    }).filter(|s| !s.is_empty())
}

pub fn parse_empty_cells(text: &str) -> Option<&'static str> {
    ascii_trim_lower(text).map(|low| match low.as_str() {
        "show" => "show",
        "hide" => "hide",
        _ => "",
    }).filter(|s| !s.is_empty())
}

fn ascii_trim_lower(text: &str) -> Option<String> {
    let trimmed = trim_ws(text);
    let low: String = trimmed
        .chars()
        .map(|c| if c.is_ascii_uppercase() { c.to_ascii_lowercase() } else { c })
        .collect();
    Some(low)
}

fn border_spacing_math_ok(token: &str, expression: &str, ctx: &LengthCtx) -> bool {
    if token.len() > 4096 || token.contains('%') {
        return false;
    }
    if has_env_call(token) {
        return false;
    }
    // single math function token check
    let open = match token.find('(') {
        Some(i) => i,
        None => return false,
    };
    let lower = token[..open].to_lowercase();
    if !matches!(lower.as_str(), "calc" | "min" | "max" | "clamp") {
        return false;
    }
    if !token.ends_with(')') {
        return false;
    }
    // only px/em/rem/vw/vh units allowed (no ch/%/env) — scan number+unit pairs
    let chars: Vec<char> = token.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c.is_ascii_digit() || (c == '.' && i + 1 < chars.len() && chars[i + 1].is_ascii_digit()) {
            // scan number
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                i += 1;
            }
            if i < chars.len() && (chars[i] == 'e' || chars[i] == 'E') {
                let save = i;
                i += 1;
                if i < chars.len() && (chars[i] == '+' || chars[i] == '-') {
                    i += 1;
                }
                let ds = i;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                }
                if i == ds {
                    i = save;
                }
            }
            let us = i;
            while i < chars.len() && chars[i].is_ascii_alphabetic() {
                i += 1;
            }
            let unit: String = chars[us..i].iter().collect::<String>().to_lowercase();
            if !unit.is_empty() && !matches!(unit.as_str(), "px" | "em" | "rem" | "vw" | "vh") {
                return false;
            }
        } else {
            i += 1;
        }
    }
    match evaluate_calc(expression, ctx) {
        Some(res) => res.is_length && res.value.is_finite() && res.value >= 0.0,
        None => false,
    }
}

pub fn parse_border_spacing(text: &str, ctx: &LengthCtx) -> Option<Vec<String>> {
    let tokens = split_value_tokens(trim_ws(text));
    if tokens.is_empty() || tokens.len() > 2 {
        return None;
    }
    for token in &tokens {
        let len = parse_length(token)?;
        if len.unit == LenUnit::Calc {
            if !border_spacing_math_ok(token, &len.expression, ctx) {
                return None;
            }
            continue;
        }
        // literal grammar: optional sign + number + optional unit px/em/rem/vw/vh (no ch, no exponent)
        let low = token.to_lowercase();
        let (num_part, unit_part) = split_number_unit(&low);
        if !matches!(unit_part, "" | "px" | "em" | "rem" | "vw" | "vh") {
            return None;
        }
        if num_part.contains('e') && !unit_part.is_empty() {
            // exponent is accepted by parseLength; the spacing literal regex has no exponent group
        }
        if !is_number_token(num_part) || !len.value.is_finite() || len.value < 0.0 {
            return None;
        }
        if num_part.contains('e') {
            return None;
        }
        if unit_part.is_empty() && len.unit != LenUnit::Px {
            return None;
        }
    }
    Some(tokens)
}

fn split_number_unit(token: &str) -> (&str, &str) {
    let bytes = token.as_bytes();
    let mut i = 0usize;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
        i += 1;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        let save = i;
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let ds = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == ds {
            i = save;
        }
    }
    (&token[..i], &token[i..])
}

pub fn parse_alignment_keyword(prop: &str, text: &str) -> Option<String> {
    let p = trim_ws(prop).to_lowercase();
    let norm: String = trim_ws(text).to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ");
    let allowed: &[&str] = match p.as_str() {
        "align-items" => &[
            "normal", "stretch", "center", "start", "end", "flex-start", "flex-end",
            "self-start", "self-end", "baseline", "first baseline", "last baseline",
        ],
        "justify-items" => &[
            "normal", "stretch", "center", "start", "end", "flex-start", "flex-end",
            "self-start", "self-end", "baseline", "first baseline", "last baseline",
            "left", "right",
        ],
        "align-self" => &[
            "auto", "normal", "stretch", "center", "start", "end", "flex-start", "flex-end",
            "self-start", "self-end", "baseline", "first baseline", "last baseline",
        ],
        "justify-self" => &[
            "auto", "normal", "stretch", "center", "start", "end", "flex-start", "flex-end",
            "self-start", "self-end", "baseline", "first baseline", "last baseline",
            "left", "right",
        ],
        _ => return None,
    };
    if allowed.contains(&norm.as_str()) {
        Some(norm)
    } else {
        None
    }
}

/// Trim, lowercase and strip one trailing `!important` suffix (mirrors JS
/// `cleanBypassKeyword` in `src/air-assembly/layout-options.mjs`).
pub fn clean_css_keyword(raw: &str) -> String {
    let lower = trim_ws(raw).to_lowercase();
    let mut text = lower.as_str();
    if let Some(idx) = text.rfind('!') {
        if &text[idx + 1..] == "important" {
            text = trim_ws(&text[..idx]);
        }
    }
    text.to_string()
}

/// `align-content` keyword grammar accepted by the layout bridge
/// (`ALIGN_CONTENT_KEYWORDS` in `src/air-assembly/layout-options.mjs`).
/// Returns the cleaned keyword only when it maps onto `V2_ALIGNMENT`.
pub fn parse_align_content_keyword(raw: &str) -> Option<String> {
    let keyword = clean_css_keyword(raw);
    let allowed = [
        "stretch",
        "normal",
        "center",
        "end",
        "flex-end",
        "start",
        "flex-start",
        "space-between",
        "space-around",
        "space-evenly",
    ];
    if allowed.contains(&keyword.as_str()) && crate::contract::lookup(crate::contract::V2_ALIGNMENT, &keyword).is_some() {
        Some(keyword)
    } else {
        None
    }
}

/// `vertical-align` keyword grammar accepted by `V2_VERTICAL_ALIGN`.
pub fn parse_vertical_align_keyword(raw: &str) -> Option<String> {
    let keyword = clean_css_keyword(raw);
    if crate::contract::lookup(crate::contract::V2_VERTICAL_ALIGN, &keyword).is_some() {
        Some(keyword)
    } else {
        None
    }
}

fn normalize_decimal_text(text: &str) -> String {
    let (sign, body) = if let Some(rest) = text.strip_prefix('+') {
        ("", rest)
    } else if let Some(rest) = text.strip_prefix('-') {
        ("-", rest)
    } else {
        ("", text)
    };
    let mut out = String::with_capacity(body.len() + 3);
    out.push_str(sign);
    if body.starts_with('.') {
        out.push('0');
    }
    out.push_str(body);
    if out.ends_with('.') {
        out.push('0');
    }
    out
}

/// CSS `<ratio>` string grammar accepted by the layout bridge
/// (`parseAspectRatio` in `src/air-layout/rust-layout.mjs`): a positive
/// decimal/exponent component, `a / b`, or `auto && <ratio>`. Returns the
/// numeric width/height ratio; `auto`, CSS-wide keywords and invalid values
/// return `None` (leave words 73/74 unset).
pub fn parse_aspect_ratio_ratio(raw: &str) -> Option<f64> {
    let cleaned = clean_css_keyword(raw);
    if cleaned.is_empty() || cleaned == "auto" {
        return None;
    }
    let parts: Vec<&str> = cleaned.split("&&").map(trim_ws).collect();
    let ratio_text: String;
    let s: &str = if parts.len() == 2 {
        let non_auto: Vec<&str> = parts.iter().copied().filter(|p| *p != "auto").collect();
        if non_auto.len() != 1 || non_auto[0].is_empty() {
            return None;
        }
        ratio_text = non_auto[0].to_string();
        ratio_text.as_str()
    } else if parts.len() > 2 {
        return None;
    } else {
        cleaned.as_str()
    };
    if s == "auto" {
        return None;
    }
    let slash: Vec<&str> = s.split('/').collect();
    if slash.len() > 2 {
        return None;
    }
    let parse_component = |text: &str| -> Option<f64> {
        let t = trim_ws(text);
        if t.is_empty() || t.starts_with('-') || !is_number_token(t) {
            return None;
        }
        let n: f64 = normalize_decimal_text(t).parse().ok()?;
        if n.is_finite() && n > 0.0 { Some(n) } else { None }
    };
    let ratio = if slash.len() == 1 {
        parse_component(slash[0])?
    } else {
        let w = parse_component(slash[0])?;
        let h = parse_component(slash[1])?;
        w / h
    };
    if ratio.is_finite() && ratio > 0.0 { Some(ratio) } else { None }
}

/// `order` integer grammar accepted by the layout bridge
/// (`normalizeFlexOrderBypass` in `src/air-assembly/layout-options.mjs`):
/// plain decimal text (no exponent), truncated toward zero, i32 range.
pub fn parse_order_value(raw: &str) -> Option<i32> {
    let text = clean_css_keyword(raw);
    if text.is_empty() || text.contains('e') || text.contains('E') || !is_number_token(&text) {
        return None;
    }
    let n: f64 = normalize_decimal_text(&text).parse().ok()?;
    if !n.is_finite() {
        return None;
    }
    let truncated = n.trunc();
    if !(-2147483648.0..=2147483647.0).contains(&truncated) {
        return None;
    }
    Some(truncated as i32)
}

/// Resolver `parseFontSize` keywords and `resolveFontSize`.
pub fn resolve_font_size(raw: &str, parent_font_size: f64, root_font_size: f64, viewport_w: f64, viewport_h: f64, safe_area: [f64; 4]) -> Option<f64> {
    let s = trim_ws(raw).to_lowercase();
    if s.is_empty() {
        return None;
    }
    let keyword = match s.as_str() {
        "xx-small" => Some(9.0),
        "x-small" => Some(10.0),
        "small" => Some(13.0),
        "medium" => Some(16.0),
        "large" => Some(18.0),
        "x-large" => Some(24.0),
        "xx-large" => Some(32.0),
        "xxx-large" => Some(48.0),
        _ => None,
    };
    if let Some(v) = keyword {
        return Some(v);
    }
    if s == "smaller" {
        return Some(parent_font_size * 0.8333333333);
    }
    if s == "larger" {
        return Some(parent_font_size * 1.2);
    }
    let len = parse_length(&s)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    let px = resolve_length(
        &len,
        &LengthCtx::new(parent_font_size, root_font_size, viewport_w, viewport_h)
            .with_percent_base(parent_font_size)
            .with_safe_area(safe_area),
    )?;
    if !px.is_finite() {
        return None;
    }
    Some(px.max(0.0))
}

pub fn resolve_font_weight(raw: &str, parent_weight: f64) -> Option<f64> {
    let s = trim_ws(raw).to_lowercase();
    match s.as_str() {
        "normal" => Some(400.0),
        "bold" => Some(700.0),
        "bolder" => Some(if parent_weight < 600.0 { 700.0 } else { 900.0 }),
        "lighter" => Some(if parent_weight > 500.0 { 400.0 } else { 300.0 }),
        _ => {
            if is_number_token(&s) {
                let n: f64 = s.parse().ok()?;
                if n.is_finite() {
                    Some(n)
                } else {
                    None
                }
            } else {
                None
            }
        }
    }
}

pub fn resolve_line_height(raw: &str, font_size: f64, _parent_font_size: f64, root_font_size: f64, viewport_w: f64, viewport_h: f64, safe_area: [f64; 4]) -> Option<f64> {
    let s = trim_ws(raw).to_lowercase();
    if s.is_empty() {
        return None;
    }
    if s == "normal" {
        return Some(font_size * 1.2);
    }
    if is_number_token(&s) {
        let n: f64 = s.parse().ok()?;
        return if n.is_finite() { Some((n * font_size).max(0.0)) } else { None };
    }
    let len = parse_length(&s)?;
    if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
        return None;
    }
    if len.unit == LenUnit::Calc {
        let res = evaluate_calc(
            &len.expression,
            &LengthCtx::new(font_size, root_font_size, viewport_w, viewport_h)
                .with_percent_base(font_size)
                .with_safe_area(safe_area),
        )?;
        if !res.value.is_finite() {
            return None;
        }
        if !res.is_length {
            return Some((res.value * font_size).max(0.0));
        }
        return Some(res.value.max(0.0));
    }
    let px = resolve_length(
        &len,
        &LengthCtx::new(font_size, root_font_size, viewport_w, viewport_h)
            .with_percent_base(font_size)
            .with_safe_area(safe_area),
    )?;
    Some(px.max(0.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> LengthCtx {
        LengthCtx::new(16.0, 16.0, 1000.0, 800.0)
    }

    #[test]
    fn lengths_and_calc() {
        assert_eq!(parse_length("auto").unwrap().unit, LenUnit::Auto);
        assert_eq!(parse_length("0").unwrap().unit, LenUnit::Px);
        assert_eq!(parse_length("12.5px").unwrap().value, 12.5);
        assert!(parse_length("2").is_none());
        assert_eq!(resolve_length(&parse_length("2em").unwrap(), &ctx()).unwrap(), 32.0);
        let res = evaluate_calc("calc(50% - 10px)", &ctx().with_percent_base(1000.0)).unwrap();
        assert_eq!(res.value, 490.0);
        assert!(res.is_length);
        let res2 = evaluate_calc("calc(2 * 40px)", &ctx()).unwrap();
        assert_eq!(res2.value, 80.0);
        let res3 = evaluate_calc("min(10px, 20px)", &ctx()).unwrap();
        assert_eq!(res3.value, 10.0);
        assert!(evaluate_calc("calc(10px+5px)", &ctx()).is_none());
    }

    #[test]
    fn colors() {
        let c = parse_color("#102030", None).unwrap();
        assert!((c.r - 16.0 / 255.0).abs() < 1e-12);
        assert_eq!(c.a, 1.0);
        let r = parse_color("rgba(1, 2, 3, 0.25)", None).unwrap();
        assert!((r.r - 1.0 / 255.0).abs() < 1e-12);
        assert_eq!(r.a, 0.25);
        let n = parse_color("red", None).unwrap();
        assert_eq!((n.r, n.g, n.b, n.a), (1.0, 0.0, 0.0, 1.0));
        assert_eq!(parse_color("rgb(10 20 30 / 50%)", None).unwrap().a, 0.5);
        let hsl = parse_color("hsl(120 100% 50%)", None).unwrap();
        assert_eq!((hsl.r, hsl.g, hsl.b, hsl.a), (0.0, 1.0, 0.0, 1.0));
        let hsla = parse_color("hsla(0, 100%, 50%, .5)", None).unwrap();
        assert_eq!((hsla.r, hsla.g, hsla.b, hsla.a), (1.0, 0.0, 0.0, 0.5));
        let hwb = parse_color("hwb(0 20% 30%)", None).unwrap();
        assert!((hwb.r - 0.7).abs() < 1e-12 && (hwb.g - 0.2).abs() < 1e-12);
        let lab = parse_color("lab(50% 40 59.5)", None).unwrap();
        assert!((lab.r - 0.76601661413742939).abs() < 1e-12);
        assert!((lab.g - 0.34002947466780614).abs() < 1e-12);
        let oklab = parse_color("oklab(0.5 0.1 -0.1)", None).unwrap();
        assert!((oklab.r - 0.50500783016257966).abs() < 1e-12);
        let oklch = parse_color("oklch(0.6 0.15 120)", None).unwrap();
        assert!((oklch.r - 0.46083669814375255).abs() < 1e-12);
        let p3 = parse_color("color(display-p3 1 0 0)", None).unwrap();
        assert_eq!((p3.r, p3.g, p3.b), (1.0, 0.0, 0.0));
        let mix = parse_color("color-mix(in srgb, red 50%, blue)", None).unwrap();
        assert_eq!((mix.r, mix.g, mix.b, mix.a), (0.5, 0.0, 0.5, 1.0));
        let mix2 = parse_color("color-mix(in oklch, red, blue)", None).unwrap();
        assert!((mix2.r - 0.72990655210401734).abs() < 1e-12);
        assert!(parse_color("hsl(bogus)", None).is_none());
    }

    #[test]
    fn named_colors_complete() {
        // M523: the full 149-name CSS table, not the old 47-name subset.
        for name in ["goldenrod", "aliceblue", "tan", "orchid", "rebeccapurple", "transparent"] {
            assert!(named_color(name).is_some(), "missing named color {name}");
            assert!(parse_color(name, None).is_some(), "parse_color rejected {name}");
            let upper = name.to_uppercase();
            assert!(parse_color(&upper, None).is_some(), "parse_color rejected {upper}");
        }
        assert_eq!(named_color("transparent"), Some([0, 0, 0, 0]));
        assert_eq!(named_color("goldenrod"), Some([218, 165, 32, 1]));
        assert_eq!(named_color("aliceblue"), Some([240, 248, 255, 1]));
        assert!(named_color("notacolor").is_none());
        assert!(parse_color("notacolor", None).is_none());
        // Exact cross-check against the shared 149-name grammar table.
        #[cfg(feature = "inline-parse")]
        for name in crate::inline_grammar::NAMED_COLORS {
            assert!(named_color(name).is_some(), "named_color missing {name}");
            assert!(parse_color(name, None).is_some(), "parse_color rejected {name}");
            assert!(parse_color(&name.to_uppercase(), None).is_some(), "parse_color rejected uppercase {name}");
        }
    }

    #[test]
    fn vars_and_shorthand() {
        let vars = resolve_vars("var(--accent)", &|name| {
            if name == "--accent" {
                Some("#abcdef".to_string())
            } else {
                None
            }
        })
        .unwrap();
        assert_eq!(vars, "#abcdef");
        let fallback = resolve_vars("var(--missing, 4px)", &|_| None).unwrap();
        assert_eq!(fallback, "4px");
        let margin = expand_shorthand("margin", "10px 20px 30px 40px", None).unwrap();
        assert_eq!(margin[0].1, "10px");
        assert_eq!(margin[1].1, "20px");
        assert_eq!(margin[2].1, "30px");
        assert_eq!(margin[3].1, "40px");
        let flex = expand_shorthand("flex", "1 0 120px", None).unwrap();
        assert_eq!(flex[0].1, "1");
        assert_eq!(flex[1].1, "0");
        assert_eq!(flex[2].1, "120px");
    }

    #[test]
    fn shadows_gradients_and_transforms() {
        let c = ctx();
        let layers = parse_shadow_list("2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red", None, &c).unwrap();
        assert_eq!(layers.len(), 2);
        assert_eq!((layers[0].offset_x, layers[0].offset_y, layers[0].blur), (2.0, 3.0, 4.0));
        assert!(layers[1].inset);
        let g = parse_gradient("linear-gradient(90deg, #ff0000 0%, #00ff00 100%)", None).unwrap();
        assert_eq!(g.kind, GradientType::Linear);
        assert_eq!(g.angle, Some(90.0));
        assert_eq!(g.stops.len(), 2);
        assert_eq!(g.stops[0].position, Some(0.0));
        let rg = parse_gradient("radial-gradient(circle at 25% 75%, red, blue)", None).unwrap();
        assert_eq!(rg.kind, GradientType::Radial);
        assert_eq!(rg.descriptor.as_deref(), Some("circle at 25% 75%"));
        let cg = parse_gradient("conic-gradient(from 45deg at 25% 75%, red, blue)", None).unwrap();
        assert_eq!(cg.kind, GradientType::Conic);
        assert_eq!(cg.angle, Some(45.0));
        assert_eq!(cg.descriptor.as_deref(), Some("at 25% 75%"));
        let c = ctx();
        match parse_transform("translate(10px, 20px) scale(1.5)", &c) {
            TransformOutcome::Ok(t) => {
                assert_eq!(t.matrix[4], 10.0);
                assert_eq!(t.matrix[5], 20.0);
                assert_eq!(t.matrix[0], 1.5);
                assert_eq!(t.matrix[3], 1.5);
            }
            other => panic!("unexpected {other:?}"),
        }
        match parse_transform("rotate(30deg)", &c) {
            TransformOutcome::Ok(t) => {
                assert!((t.matrix[0] - 0.8660254037844387).abs() < 1e-12);
                assert!((t.matrix[1] - 0.49999999999999994).abs() < 1e-12);
            }
            other => panic!("unexpected {other:?}"),
        }
        match parse_transform("skew(10deg, 20deg)", &c) {
            TransformOutcome::Ok(t) => {
                assert!((t.matrix[1] - 0.36397023426620234).abs() < 1e-12);
                assert!((t.matrix[2] - 0.17632698070846498).abs() < 1e-12);
            }
            other => panic!("unexpected {other:?}"),
        }
        match parse_transform("skewY(30deg)", &c) {
            TransformOutcome::Ok(t) => {
                assert_eq!(t.matrix[2], 0.0);
                assert!((t.matrix[1] - 0.5773502691896257).abs() < 1e-12);
            }
            other => panic!("unexpected {other:?}"),
        }
        match parse_transform("skewX(30deg)", &c) {
            TransformOutcome::Ok(t) => {
                assert_eq!(t.matrix[1], 0.0);
                assert!((t.matrix[2] - 0.5773502691896257).abs() < 1e-12);
            }
            other => panic!("unexpected {other:?}"),
        }
        let origin = parse_transform_origin("25% 75%").unwrap();
        assert_eq!((origin.x.as_str(), origin.y.as_str()), ("25%", "75%"));
        let origin2 = parse_transform_origin("top").unwrap();
        assert_eq!((origin2.x.as_str(), origin2.y.as_str()), ("50%", "0%"));
    }

    #[test]
    fn clip_and_filters() {
        let p = parse_clip_path("polygon(0 0, 100% 0, 100% 50%, 0 100%)").unwrap();
        match p {
            ClipShape::Polygon { fill_rule, points } => {
                assert_eq!(fill_rule, "nonzero");
                assert_eq!(points.len(), 4);
                assert_eq!(points[1].0.unit, LenUnit::Percent);
            }
            _ => panic!("unexpected clip shape"),
        }
        let c = ctx();
        let chain = parse_filter_list("blur(4px) brightness(120%)", Color::BLACK, &c).unwrap();
        assert_eq!(chain.len(), 2);
        assert_eq!(chain[0].type_name(), "blur");
    }

    #[test]
    fn filter_viewport_lengths() {
        let c = ctx();
        let blur = |text: &str, ctx: &LengthCtx| match parse_filter_list(text, Color::BLACK, ctx) {
            Some(steps) => match steps.as_slice() {
                [FilterStep::Blur { value }] => Some(*value),
                _ => panic!("expected one blur step for {text}"),
            },
            None => None,
        };
        // vw/vh resolve against ctx viewport (1000x800) like JS resolveLength.
        assert_eq!(blur("blur(2vw)", &c), Some(20.0));
        assert_eq!(blur("blur(2vh)", &c), Some(16.0));
        assert_eq!(blur("blur(3.5vh)", &c), Some(28.0));
        assert!(parse_filter_list("blur(2vw) brightness(120%)", Color::BLACK, &c).is_some());
        // Negative blur is disallowed; negative drop-shadow offsets are allowed.
        assert_eq!(blur("blur(-2vw)", &c), None);
        match parse_filter_list("drop-shadow(2vw -1vh 4px rgb(0, 0, 0, 0.5))", Color::BLACK, &c) {
            Some(steps) => match steps.as_slice() {
                [FilterStep::DropShadow {
                    offset_x,
                    offset_y,
                    blur: b,
                    ..
                }] => {
                    assert_eq!(*offset_x, 20.0);
                    assert_eq!(*offset_y, -8.0);
                    assert_eq!(*b, 4.0);
                }
                _ => panic!("expected one drop-shadow step"),
            },
            None => panic!("drop-shadow vw/vh should resolve"),
        }
        assert!(parse_filter_list("drop-shadow(2vw -1vh -4px)", Color::BLACK, &c).is_none());
        // Percent filter lengths stay rejected (oracle rejects len.unit === '%').
        assert_eq!(blur("blur(10%)", &c), None);
        assert!(parse_filter_list("drop-shadow(10% 0 2px)", Color::BLACK, &c).is_none());
        assert!(parse_filter_list("drop-shadow(2px 10% 2px)", Color::BLACK, &c).is_none());
        // Missing (NaN) or negative viewport dims fail closed.
        let missing_vp = LengthCtx::new(16.0, 16.0, f64::NAN, f64::NAN);
        assert_eq!(blur("blur(2vw)", &missing_vp), None);
        assert_eq!(blur("blur(2vh)", &missing_vp), None);
        let nan_h = LengthCtx::new(16.0, 16.0, 800.0, f64::NAN);
        assert_eq!(blur("blur(2vw)", &nan_h), None);
        assert_eq!(blur("blur(2vh)", &nan_h), None);
        let negative_vp = LengthCtx::new(16.0, 16.0, -1.0, 600.0);
        assert_eq!(blur("blur(2vw)", &negative_vp), None);
        assert_eq!(blur("blur(2vh)", &negative_vp), None);
        // A 0x0 viewport is usable and resolves to 0px (JS parity).
        let zero_vp = LengthCtx::new(16.0, 16.0, 0.0, 0.0);
        assert_eq!(blur("blur(2vw)", &zero_vp), Some(0.0));
        assert_eq!(blur("blur(2vh)", &zero_vp), Some(0.0));
        assert_eq!(blur("blur(-2vw)", &zero_vp), Some(0.0));
    }

    #[test]
    fn transform_origin_and_table_helpers() {
        assert_eq!(parse_table_layout("FIXED"), Some("fixed"));
        assert!(parse_table_layout("bogus").is_none());
        assert_eq!(parse_border_collapse("collapse"), Some("collapse"));
        let c = ctx();
        assert_eq!(parse_border_spacing("4px 8px", &c), Some(vec!["4px".to_string(), "8px".to_string()]));
        assert!(parse_border_spacing("8px", &c).is_some());
        assert_eq!(parse_alignment_keyword("align-items", "FLEX-START"), Some("flex-start".to_string()));
    }

    #[test]
    fn function_detectors_and_animation_parsers() {
        assert!(has_env_function("env(safe-area-inset-left)"));
        assert!(has_env_function("calc(10px + ENV(safe-area-inset-left))"));
        assert!(has_env_function("blur(env(unknown-var, 12px))"));
        assert!(has_env_function("translateX(calc(5px + env(safe-area-inset-left)))"));
        assert!(!has_env_function("url(\"env(icon).png\")"));
        assert!(!has_env_function("environment"));
        assert!(!has_env_function("myenv(x)"));
        assert!(!has_env_function("10px"));
        let anim = parse_animation_shorthand("spin 1s linear").unwrap();
        assert_eq!(anim.len(), 1);
        assert_eq!(anim[0].name.as_deref(), Some("spin"));
        assert_eq!(anim[0].duration, 1.0);
        assert_eq!(anim[0].timing_function, "linear");
        let trans = parse_transition_shorthand("opacity 0.3s ease, transform 200ms linear").unwrap();
        assert_eq!(trans.len(), 2);
        assert_eq!(trans[0].property, "opacity");
        assert_eq!(trans[0].duration, 0.3);
        assert_eq!(trans[1].property, "transform");
        assert_eq!(trans[1].duration, 0.2);
        assert!(parse_animation_shorthand("spin -1s linear").is_none());
        assert!(parse_transition_shorthand("opacity 1s 2s 3s").is_none());
    }

    #[test]
    fn grad_angles_and_background_shorthand() {
        // P1-1: `grad` must not be swallowed by the `rad` suffix check.
        assert_eq!(parse_angle_degrees("100grad"), Some(90.0));
        assert_eq!(parse_angle_degrees("50grad"), Some(45.0));
        assert_eq!(parse_angle_degrees("200grad"), Some(180.0));
        assert!((parse_angle_degrees("1rad").unwrap() - 57.29577951308232).abs() < 1e-12);
        assert!(parse_angle_degrees("100gra").is_none());
        let c = ctx();
        match parse_transform("rotate(100grad)", &c) {
            TransformOutcome::Ok(t) => {
                assert!(t.matrix[0].abs() < 1e-12);
                assert!((t.matrix[1] - 1.0).abs() < 1e-12);
                assert!((t.matrix[2] + 1.0).abs() < 1e-12);
            }
            other => panic!("unexpected {other:?}"),
        }
        let g = parse_gradient("linear-gradient(100grad, red, blue)", None).unwrap();
        assert_eq!(g.angle, Some(90.0));
        let cg = parse_gradient("conic-gradient(from 100grad, red, blue)", None).unwrap();
        assert_eq!(cg.angle, Some(90.0));
        let prefixed = parse_gradient("-webkit-linear-gradient(100grad, red, blue)", None).unwrap();
        assert_eq!(prefixed.angle, Some(90.0));
        assert!(is_gradient_function_start("-webkit-linear-gradient(red, blue)"));
        assert!(is_gradient_function_start("-moz-repeating-radial-gradient(red, blue)"));
        assert!(!is_gradient_function_start("-webkit-foo-gradient(red, blue)"));

        // P1-2: background shorthand expands like JS `expandBackground`.
        let plain = expand_shorthand("background", "#ff0000", None).unwrap();
        assert_eq!(
            plain,
            vec![
                ("background-image".to_string(), "none".to_string()),
                ("background-position".to_string(), "0% 0%".to_string()),
                ("background-size".to_string(), "auto".to_string()),
                ("background-repeat".to_string(), "repeat".to_string()),
                ("background-attachment".to_string(), "scroll".to_string()),
                ("background-origin".to_string(), "padding-box".to_string()),
                ("background-clip".to_string(), "border-box".to_string()),
                ("background-color".to_string(), "#ff0000".to_string()),
            ]
        );
        let hsl = expand_shorthand("background", "hsl(120 100% 50%)", None).unwrap();
        assert_eq!(hsl[0].1, "none");
        assert_eq!(hsl[7].1, "hsl(120 100% 50%)");
        let grad = expand_shorthand(
            "background",
            "radial-gradient(circle, red, blue) no-repeat center / cover padding-box content-box fixed",
            None,
        )
        .unwrap();
        assert_eq!(grad[0].1, "radial-gradient(circle, red, blue)");
        assert_eq!(grad[1].1, "center center");
        assert_eq!(grad[2].1, "cover");
        assert_eq!(grad[3].1, "no-repeat");
        assert_eq!(grad[4].1, "fixed");
        assert_eq!(grad[5].1, "padding-box");
        assert_eq!(grad[6].1, "content-box");
        assert_eq!(grad[7].1, "transparent");
        let multi = expand_shorthand("background", "linear-gradient(red, blue), url(a.png) center / 50% 50% no-repeat, #00ff00", None).unwrap();
        assert_eq!(multi[0].1, "linear-gradient(red, blue), url(a.png)");
        assert_eq!(multi[1].1, "0% 0%, center center");
        assert_eq!(multi[2].1, "auto, 50% 50%");
        assert_eq!(multi[3].1, "repeat, no-repeat");
        assert_eq!(multi[4].1, "scroll, scroll");
        assert_eq!(multi[5].1, "padding-box, padding-box");
        assert_eq!(multi[6].1, "border-box, border-box");
        assert_eq!(multi[7].1, "#00ff00");
        assert!(expand_shorthand("background", "bogus", None).is_none());
        assert!(expand_shorthand("background", "red, blue", None).is_none());
        assert!(expand_shorthand("background", "10px / cover", None).is_none());
        assert!(expand_shorthand("background", "url(a.png) / cover / auto", None).is_none());
        assert!(expand_shorthand("background", "", None).is_none());
        assert!(expand_shorthand("background", "none", None).is_some());
    }

    #[test]
    fn affine_percent_calc_decomposition() {
        let c = ctx().with_percent_base(1000.0);
        // Single-segment affine expressions.
        assert_eq!(decompose_affine_percent_calc("calc(10% + 2px)", &c), Some((10.0, 2.0)));
        assert_eq!(decompose_affine_percent_calc("calc(50%)", &c), Some((50.0, 0.0)));
        assert_eq!(decompose_affine_percent_calc("calc(2em + 10%)", &c), Some((10.0, 32.0)));
        assert_eq!(decompose_affine_percent_calc("calc(10% * 2)", &c), Some((20.0, 0.0)));
        assert_eq!(decompose_affine_percent_calc("calc(10% / 2)", &c), Some((5.0, 0.0)));
        assert_eq!(decompose_affine_percent_calc("min(10% + 5px, 10% + 20px)", &c), Some((10.0, 5.0)));
        // Same-kind percentage min/max/clamp stay affine (JS same-kind rule).
        assert_eq!(decompose_affine_percent_calc("calc(min(10%, 100%) + 2px)", &c), Some((10.0, 2.0)));
        assert_eq!(decompose_affine_percent_calc("calc(max(10%, 50%) + 2px)", &c), Some((50.0, 2.0)));
        assert_eq!(decompose_affine_percent_calc("calc(clamp(10%, 20%, 30%) + 1px)", &c), Some((20.0, 1.0)));
        // Piecewise mixed-unit min/max/clamp are not a single affine row.
        assert_eq!(decompose_affine_percent_calc("clamp(100px, 50%, 300px)", &c), None);
        assert_eq!(decompose_affine_percent_calc("calc(1px + clamp(10%, 5px, 20%))", &c), None);
        assert_eq!(decompose_affine_percent_calc("calc(clamp(10%, 5px, 20%) - 1px)", &c), None);
        assert_eq!(decompose_affine_percent_calc("min(10%, 20px)", &c), None);
        assert_eq!(decompose_affine_percent_calc("max(20px, 10%)", &c), None);
        // env() and malformed math fail closed.
        assert_eq!(decompose_affine_percent_calc("calc(10% + env(x))", &c), None);
        assert_eq!(decompose_affine_percent_calc("calc(10%+)", &c), None);
        assert_eq!(decompose_affine_percent_calc("", &c), None);
    }

    #[test]
    fn env_length_resolution_matches_js_semantics() {
        let insets = [47.0, 5.0, 34.0, 2.0];
        let env_ctx = ctx().with_safe_area(insets);
        // Known safe-area names read the insets; camelCase/underscore spellings
        // normalize like JS safeAreaEdgeForEnvName.
        assert_eq!(resolve_env_length_px("env(safe-area-inset-top)", &env_ctx), Some(47.0));
        assert_eq!(resolve_env_length_px("env(safeAreaInsetLeft)", &env_ctx), Some(2.0));
        assert_eq!(resolve_env_length_px("env(safe_area_inset_bottom)", &env_ctx), Some(34.0));
        assert_eq!(resolve_env_length_px("calc(10px + env(safe-area-inset-left))", &env_ctx), Some(12.0));
        assert_eq!(resolve_env_length_px("max(10px, env(safe-area-inset-right))", &env_ctx), Some(10.0));
        assert_eq!(resolve_env_length_px("calc(50% + env(safe-area-inset-left))", &env_ctx.with_percent_base(400.0)), Some(202.0));
        // Unknown names use their fallback; nested fallbacks resolve (bounded).
        assert_eq!(resolve_env_length_px("env(unknown-var, 12px)", &env_ctx), Some(12.0));
        assert_eq!(resolve_env_length_px("env(a, env(b, 9px))", &env_ctx), Some(9.0));
        assert_eq!(resolve_env_length_px("env(a, env(safe-area-inset-top))", &env_ctx), Some(47.0));
        assert_eq!(resolve_env_length_px("env(unknown, calc(2px + 3px))", &env_ctx), Some(5.0));
        // Unknown names without a fallback fail closed; malformed calls too.
        assert_eq!(resolve_env_length_px("env(no-such-var)", &env_ctx), None);
        assert_eq!(resolve_env_length_px("env(a, env(no-such-var))", &env_ctx), None);
        assert_eq!(resolve_env_length_px("calc(10px + env(no-such-var))", &env_ctx), None);
        assert_eq!(resolve_env_length_px("env(safe-area-inset-top", &env_ctx), None);
        // A 0x0 viewport is usable and resolves insets to 0px (JS desktop
        // default); negative/non-finite viewports fail closed.
        let zero_vp = LengthCtx::new(16.0, 16.0, 0.0, 0.0);
        assert_eq!(resolve_env_length_px("env(safe-area-inset-top)", &zero_vp), Some(0.0));
        let negative_vp = LengthCtx::new(16.0, 16.0, -1.0, 800.0);
        assert_eq!(resolve_env_length_px("env(safe-area-inset-top)", &negative_vp), None);
        // evaluate_calc / resolve_length / resolve_px_value route env().
        let res = evaluate_calc("calc(5px + env(safe-area-inset-left))", &env_ctx).unwrap();
        assert_eq!(res.value, 7.0);
        assert!(res.is_length);
        assert!(evaluate_calc("calc(5px + env(no-such-var))", &env_ctx).is_none());
        let len = parse_length("calc(env(safe-area-inset-bottom) + 1px)").unwrap();
        assert_eq!(resolve_length(&len, &env_ctx), Some(35.0));
        assert_eq!(resolve_px_value("env(safe-area-inset-left)", &env_ctx), Some(2.0));
        assert_eq!(resolve_px_value("env(no-such-var)", &env_ctx), None);
        // env_terms_resolvable mirrors the substitution loop.
        assert!(env_terms_resolvable("env(a, 1px)", &env_ctx));
        assert!(!env_terms_resolvable("env(no-such-var)", &env_ctx));
        assert!(!env_terms_resolvable("env(a, env(no-such-var))", &env_ctx));
        // Quoted strings are not substituted.
        let quoted = substitute_safe_area_env_terms("url(\"env(x).png\") env(a, 1px)", &env_ctx).unwrap();
        assert!(quoted.contains("env(x).png"));
        assert!(quoted.ends_with(" 1px"));
        // decompose_affine_percent_calc keeps failing closed on env() like JS.
        assert_eq!(decompose_affine_percent_calc("calc(10% + env(safe-area-inset-left))", &env_ctx), None);
    }

    #[test]
    fn gap_value_parsers_mirror_layout_bridge() {
        assert_eq!(clean_css_keyword("  Middle !IMPORTANT "), "middle");
        assert_eq!(clean_css_keyword("space-between"), "space-between");
        assert_eq!(clean_css_keyword("  "), "");
        assert_eq!(parse_align_content_keyword("Space-Between"), Some("space-between".to_string()));
        assert_eq!(parse_align_content_keyword("flex-end !important"), Some("flex-end".to_string()));
        assert_eq!(parse_align_content_keyword("auto"), None);
        assert_eq!(parse_align_content_keyword("bogus"), None);
        for (kw, code) in [
            ("baseline", 1u32),
            ("middle", 2),
            ("top", 3),
            ("bottom", 4),
            ("text-top", 5),
            ("text-bottom", 6),
            ("sub", 7),
            ("super", 8),
        ] {
            assert_eq!(parse_vertical_align_keyword(kw), Some(kw.to_string()));
            assert_eq!(
                crate::contract::lookup(crate::contract::V2_VERTICAL_ALIGN, kw),
                Some(code),
                "vertical-align keyword code {kw}"
            );
        }
        assert_eq!(parse_vertical_align_keyword("2px"), None);
        assert_eq!(parse_vertical_align_keyword("bogus"), None);
        assert_eq!(parse_aspect_ratio_ratio("16 / 9"), Some(16.0 / 9.0));
        assert_eq!(parse_aspect_ratio_ratio("2"), Some(2.0));
        assert_eq!(parse_aspect_ratio_ratio("+.5"), Some(0.5));
        assert_eq!(parse_aspect_ratio_ratio("auto && 3 / 4"), Some(0.75));
        assert_eq!(parse_aspect_ratio_ratio("auto"), None);
        assert_eq!(parse_aspect_ratio_ratio("16 / 0"), None);
        assert_eq!(parse_aspect_ratio_ratio("-1"), None);
        assert_eq!(parse_aspect_ratio_ratio("1 / 2 / 3"), None);
        assert_eq!(parse_aspect_ratio_ratio("bogus"), None);
        assert_eq!(parse_aspect_ratio_ratio("auto && auto"), None);
        assert_eq!(parse_aspect_ratio_ratio("inherit"), None);
        assert_eq!(parse_order_value("3"), Some(3));
        assert_eq!(parse_order_value("-2"), Some(-2));
        assert_eq!(parse_order_value("2.9"), Some(2));
        assert_eq!(parse_order_value("-.5"), Some(0));
        assert_eq!(parse_order_value("+4 !important"), Some(4));
        assert_eq!(parse_order_value("1e2"), None);
        assert_eq!(parse_order_value("bogus"), None);
        assert_eq!(parse_order_value("99999999999999999999"), None);
    }

}

// M514: CSS `clip-path` <geometry-box> keyword parsing (default-off
// `clip-geometry-box` feature). Appended at end-of-file so the default-profile
// source line layout stays byte-stable.
#[cfg(feature = "clip-geometry-box")]
pub const CLIP_GEOMETRY_BOX_KEYWORDS: [&str; 7] = [
    "border-box",
    "padding-box",
    "content-box",
    "margin-box",
    "fill-box",
    "stroke-box",
    "view-box",
];

/// Map a CSS `clip-path` `<geometry-box>` keyword to the UST1 reference-box
/// code consumed by the render kernel `air_render_set_clip_refbox` row kind
/// (`1` border-box, `2` padding-box, `3` content-box, `4` fill-box,
/// `5` stroke-box; `margin-box` / `view-box` follow the JS oracle fallback to
/// the border box `1`). Unknown keywords return `None`.
#[cfg(feature = "clip-geometry-box")]
pub fn clip_geometry_box_code(keyword: &str) -> Option<u32> {
    match trim_ws(keyword).to_lowercase().as_str() {
        "border-box" | "margin-box" | "view-box" => Some(1),
        "padding-box" => Some(2),
        "content-box" => Some(3),
        "fill-box" => Some(4),
        "stroke-box" => Some(5),
        _ => None,
    }
}

/// M514: parse a CSS `clip-path` declaration with an optional
/// `<geometry-box>` keyword in prefix (`padding-box inset(0)`), suffix
/// (`inset(0) padding-box`) or bare (`padding-box` -> `inset(0)` on that box)
/// position. Returns `(parsed shape, refbox code)` where `0` means no explicit
/// geometry-box keyword was present (plain shape, historical behavior) and
/// `1..=5` is the reference-box code from [`clip_geometry_box_code`]. All
/// basic-shape parsing is delegated to the feature-off [`parse_clip_path`] on
/// the remaining shape text so the shape grammar is shared verbatim. Returns
/// `None` for malformed input (unknown box keyword, `none`, `url()`, or a
/// shape parse failure) without panicking.
#[cfg(feature = "clip-geometry-box")]
pub fn parse_clip_path_with_box(text: &str) -> Option<(ClipShape, u32)> {
    let s = trim_ws(text);
    if s.is_empty() {
        return None;
    }
    let tokens = split_value_tokens(s);
    if tokens.is_empty() {
        return None;
    }
    if tokens.len() == 1 {
        let low = tokens[0].to_lowercase();
        if let Some(code) = clip_geometry_box_code(&low) {
            return parse_clip_path("inset(0)").map(|shape| (shape, code));
        }
        return parse_clip_path(s).map(|shape| (shape, 0));
    }
    if tokens.len() == 2 {
        let first = tokens[0].to_lowercase();
        let second = tokens[1].to_lowercase();
        if let Some(code) = clip_geometry_box_code(&first) {
            return parse_clip_path(&tokens[1]).map(|shape| (shape, code));
        }
        if let Some(code) = clip_geometry_box_code(&second) {
            return parse_clip_path(&tokens[0]).map(|shape| (shape, code));
        }
    }
    parse_clip_path(s).map(|shape| (shape, 0))
}

// ---------------------------------------------------------------------------
// M142 VALABI: 24 value-kernel C ABI ports and helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct KeyframesBlock {
    pub name: String,
    pub frames: Vec<KeyframeFrame>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct KeyframeFrame {
    pub offset: f64,
    pub declarations: Vec<(String, String)>,
}

fn strip_css_comments_for_keyframes(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut out = String::new();
    let mut quote: Option<char> = None;
    let mut i = 0usize;
    while i < n {
        let ch = chars[i];
        if let Some(q) = quote {
            out.push(ch);
            if ch == '\\' && i + 1 < n {
                out.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            out.push(ch);
            i += 1;
            continue;
        }
        if ch == '/' && i + 1 < n && chars[i + 1] == '*' {
            let mut j = i + 2;
            let mut end: Option<usize> = None;
            while j + 1 < n {
                if chars[j] == '*' && chars[j + 1] == '/' {
                    end = Some(j);
                    break;
                }
                j += 1;
            }
            i = match end {
                Some(pos) => pos + 2,
                None => n,
            };
            continue;
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn find_matching_brace(chars: &[char], open_index: usize) -> Option<usize> {
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut i = open_index;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(q) = quote {
            if ch == '\\' && i + 1 < chars.len() {
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            i += 1;
            continue;
        }
        if ch == '{' {
            depth += 1;
        } else if ch == '}' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn parse_keyframe_selector_offset(token: &str) -> Option<f64> {
    let t = trim_ws(token).to_lowercase();
    if t == "from" {
        return Some(0.0);
    }
    if t == "to" {
        return Some(1.0);
    }
    let pct = t.strip_suffix('%')?;
    if !is_number_token(pct) {
        return None;
    }
    let value: f64 = pct.parse().ok()?;
    if !value.is_finite() || value < 0.0 || value > 100.0 {
        return None;
    }
    Some(value / 100.0)
}

fn normalize_keyframe_property_name(prop: &str) -> String {
    let p = trim_ws(prop);
    if p.is_empty() || p.starts_with("--") {
        return p.to_string();
    }
    let chars: Vec<char> = p.chars().collect();
    let mut out = String::new();
    for (i, ch) in chars.iter().enumerate() {
        if ch.is_ascii_uppercase() {
            if i > 0 {
                let prev = chars[i - 1];
                if prev.is_ascii_lowercase() || prev.is_ascii_digit() {
                    out.push('-');
                } else if prev.is_ascii_uppercase() {
                    if matches!(chars.get(i + 1), Some(nc) if nc.is_ascii_lowercase()) {
                        out.push('-');
                    }
                }
            }
        }
        out.push(ch.to_ascii_lowercase());
    }
    let stripped = out
        .strip_prefix("-webkit-")
        .or_else(|| out.strip_prefix("-moz-"))
        .or_else(|| out.strip_prefix("-ms-"))
        .or_else(|| out.strip_prefix("-o-"))
        .unwrap_or(&out);
    let stripped = stripped
        .strip_prefix("webkit-")
        .or_else(|| stripped.strip_prefix("moz-"))
        .or_else(|| stripped.strip_prefix("ms-"))
        .or_else(|| stripped.strip_prefix("o-"))
        .unwrap_or(stripped);
    stripped.to_string()
}

fn parse_keyframe_declarations(text: &str) -> Option<Vec<(String, String)>> {
    let parts = split_top_level(text, ';');
    let mut decls: Vec<(String, String)> = Vec::new();
    for part in &parts {
        let piece = trim_ws(part);
        if piece.is_empty() {
            continue;
        }
        let colon = piece.find(':')?;
        if colon == 0 {
            return None;
        }
        let prop = normalize_keyframe_property_name(&piece[..colon]);
        let mut value = trim_ws(&piece[colon + 1..]).to_string();
        if prop.is_empty() || value.is_empty() {
            return None;
        }
        let lower = value.to_lowercase();
        if lower.ends_with("!important") {
            let cut = value.len() - "!important".len();
            value = trim_ws(&value[..cut]).to_string();
        }
        if value.is_empty() {
            return None;
        }
        let mut replaced = false;
        for entry in decls.iter_mut() {
            if entry.0 == prop {
                entry.1 = value.clone();
                replaced = true;
                break;
            }
        }
        if !replaced {
            decls.push((prop, value));
        }
    }
    Some(decls)
}

fn parse_keyframe_body(body: &str) -> Option<Vec<KeyframeFrame>> {
    let chars: Vec<char> = body.chars().collect();
    let n = chars.len();
    let mut frames: Vec<KeyframeFrame> = Vec::new();
    let mut pos = 0usize;
    while pos < n {
        while pos < n && (chars[pos].is_whitespace() || chars[pos] == ';') {
            pos += 1;
        }
        if pos >= n {
            break;
        }
        let mut open: Option<usize> = None;
        let mut k = pos;
        while k < n {
            if chars[k] == '{' {
                open = Some(k);
                break;
            }
            k += 1;
        }
        let open = open?;
        let selector_raw: String = chars[pos..open].iter().collect();
        let selector_raw = trim_ws(&selector_raw).to_string();
        if selector_raw.is_empty() {
            return None;
        }
        let close = find_matching_brace(&chars, open)?;
        let decl_text: String = chars[open + 1..close].iter().collect();
        let declarations = parse_keyframe_declarations(&decl_text)?;
        let selectors: Vec<String> = selector_raw
            .split(',')
            .map(|s| trim_ws(s).to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if selectors.is_empty() {
            return None;
        }
        for sel in &selectors {
            let offset = parse_keyframe_selector_offset(sel)?;
            frames.push(KeyframeFrame {
                offset,
                declarations: declarations.clone(),
            });
        }
        pos = close + 1;
    }
    if frames.is_empty() {
        None
    } else {
        Some(frames)
    }
}

/// Match `^@(?:-(?:webkit|moz|ms|o)-)?keyframes\s+([^\s{]+)\s*\{` at the start
/// of `rest`, returning `(name, matched_char_len)`.
fn parse_keyframes_head(rest: &str) -> Option<(String, usize)> {
    let chars: Vec<char> = rest.chars().collect();
    let n = chars.len();
    if n == 0 || chars[0] != '@' {
        return None;
    }
    let mut i = 1usize;
    if i < n && chars[i] == '-' {
        let mut j = i + 1;
        while j < n && chars[j].is_ascii_alphabetic() {
            j += 1;
        }
        let name: String = chars[i + 1..j].iter().collect::<String>().to_lowercase();
        if matches!(name.as_str(), "webkit" | "moz" | "ms" | "o") && chars.get(j) == Some(&'-') {
            i = j + 1;
        }
    }
    let kw = "keyframes";
    if i + kw.len() > n {
        return None;
    }
    let got: String = chars[i..i + kw.len()].iter().collect::<String>().to_lowercase();
    if got != kw {
        return None;
    }
    i += kw.len();
    if i >= n || !chars[i].is_whitespace() {
        return None;
    }
    while i < n && chars[i].is_whitespace() {
        i += 1;
    }
    let name_start = i;
    while i < n && !chars[i].is_whitespace() && chars[i] != '{' {
        i += 1;
    }
    let name: String = chars[name_start..i].iter().collect();
    if name.is_empty() {
        return None;
    }
    while i < n && chars[i].is_whitespace() {
        i += 1;
    }
    if i >= n || chars[i] != '{' {
        return None;
    }
    Some((name, i + 1))
}

/// Port of `parseKeyframes` (`src/air-style/values.mjs`): accepts one or more
/// `@keyframes <name> { ... }` blocks (vendor prefixes allowed) and yields
/// structured frame records with kebab-case declaration maps.
pub fn parse_keyframes(text: &str) -> Option<Vec<KeyframesBlock>> {
    let src = strip_css_comments_for_keyframes(text);
    let chars: Vec<char> = src.chars().collect();
    let n = chars.len();
    let mut blocks: Vec<KeyframesBlock> = Vec::new();
    let mut pos = 0usize;
    while pos < n {
        while pos < n && (chars[pos].is_whitespace() || chars[pos] == ';') {
            pos += 1;
        }
        if pos >= n {
            break;
        }
        let rest: String = chars[pos..].iter().collect();
        let (name, head_len) = parse_keyframes_head(&rest)?;
        if name.is_empty() || name == "{" || name == "}" {
            return None;
        }
        let open = pos + head_len - 1;
        if chars.get(open) != Some(&'{') {
            return None;
        }
        let close = find_matching_brace(&chars, open)?;
        let body: String = chars[open + 1..close].iter().collect();
        let frames = parse_keyframe_body(&body)?;
        blocks.push(KeyframesBlock { name, frames });
        pos = close + 1;
    }
    if blocks.is_empty() {
        None
    } else {
        Some(blocks)
    }
}

fn is_fill_mode_keyword(low: &str) -> bool {
    matches!(low, "none" | "forwards" | "backwards" | "both")
}

fn is_animation_direction_keyword(low: &str) -> bool {
    matches!(low, "normal" | "reverse" | "alternate" | "alternate-reverse")
}

fn is_animation_play_state_keyword(low: &str) -> bool {
    matches!(low, "running" | "paused")
}

fn format_iteration_count(iteration: &AnimationIteration) -> String {
    match iteration {
        AnimationIteration::Infinite => "infinite".to_string(),
        AnimationIteration::Finite(n) => format_js_number(*n),
    }
}

/// Port of `serializeAnimationShorthand` (`src/air-style/values.mjs`):
/// initial-value fields are elided; ambiguous names and fill-mode keywords are
/// ordered so a parse round-trips; a fully default list serializes to `none`.
pub fn serialize_animation_shorthand(records: &[AnimationRecord]) -> Option<String> {
    if records.is_empty() {
        return None;
    }
    let mut parts: Vec<String> = Vec::with_capacity(records.len());
    for rec in records {
        if !rec.duration.is_finite() || rec.duration < 0.0 || !rec.delay.is_finite() {
            return None;
        }
        if !is_animation_timing_token(&rec.timing_function) {
            return None;
        }
        match &rec.iteration_count {
            AnimationIteration::Infinite => {}
            AnimationIteration::Finite(n) => {
                if !n.is_finite() || !(*n > 0.0) {
                    return None;
                }
            }
        }
        let direction = rec.direction.to_lowercase();
        let fill_mode = rec.fill_mode.to_lowercase();
        let play_state = rec.play_state.to_lowercase();
        if !is_animation_direction_keyword(&direction) {
            return None;
        }
        if !is_fill_mode_keyword(&fill_mode) {
            return None;
        }
        if !is_animation_play_state_keyword(&play_state) {
            return None;
        }
        if let Some(name) = &rec.name {
            if !is_css_ident(name) {
                return None;
            }
        }
        let mut tokens: Vec<String> = Vec::new();
        let ambiguous = match &rec.name {
            None => fill_mode != "none",
            Some(name) => is_fill_mode_keyword(&name.to_lowercase()),
        };
        if ambiguous {
            tokens.push(fill_mode.clone());
        } else if let Some(name) = &rec.name {
            tokens.push(name.clone());
        }
        if rec.duration != 0.0 || rec.delay != 0.0 {
            tokens.push(format_css_seconds(rec.duration));
        }
        if rec.delay != 0.0 {
            tokens.push(format_css_seconds(rec.delay));
        }
        if rec.timing_function.to_lowercase() != "ease" {
            tokens.push(rec.timing_function.clone());
        }
        if rec.iteration_count != AnimationIteration::Finite(1.0) {
            tokens.push(format_iteration_count(&rec.iteration_count));
        }
        if direction != "normal" {
            tokens.push(direction.clone());
        }
        if ambiguous && rec.name.is_some() {
            tokens.push(rec.name.clone().unwrap());
        } else if ambiguous {
            tokens.push("none".to_string());
        } else if rec.name.is_none() {
            tokens.push("none".to_string());
        } else if fill_mode != "none" {
            tokens.push(fill_mode.clone());
        }
        if play_state != "running" {
            tokens.push(play_state.clone());
        }
        parts.push(tokens.join(" "));
    }
    Some(parts.join(", "))
}

/// Port of `serializeTransitionShorthand` (`src/air-style/values.mjs`).
pub fn serialize_transition_shorthand(records: &[TransitionRecord]) -> Option<String> {
    if records.is_empty() {
        return None;
    }
    let mut parts: Vec<String> = Vec::with_capacity(records.len());
    for rec in records {
        let property = if rec.property.is_empty() {
            "all".to_string()
        } else {
            rec.property.clone()
        };
        if !rec.duration.is_finite() || rec.duration < 0.0 || !rec.delay.is_finite() {
            return None;
        }
        if !is_animation_timing_token(&rec.timing_function) {
            return None;
        }
        if !(property == "all"
            || property == "none"
            || is_css_ident(&property)
            || property.starts_with("--"))
        {
            return None;
        }
        let mut tokens: Vec<String> = vec![property];
        if rec.duration != 0.0 || rec.delay != 0.0 {
            tokens.push(format_css_seconds(rec.duration));
        }
        if rec.delay != 0.0 {
            tokens.push(format_css_seconds(rec.delay));
        }
        if rec.timing_function.to_lowercase() != "ease" {
            tokens.push(rec.timing_function.clone());
        }
        parts.push(tokens.join(" "));
    }
    Some(parts.join(", "))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleDirection {
    Normal,
    Reverse,
    Alternate,
    AlternateReverse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleFillMode {
    None,
    Forwards,
    Backwards,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SamplePhase {
    Before,
    Active,
    After,
}

impl SamplePhase {
    pub const fn code(self) -> u32 {
        match self {
            SamplePhase::Before => 1,
            SamplePhase::Active => 2,
            SamplePhase::After => 3,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SampleProgress {
    pub phase: SamplePhase,
    pub progress: f64,
    pub iteration: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SampleSpec {
    pub duration: f64,
    pub delay: f64,
    pub iteration_count: Option<f64>,
    pub infinite: bool,
    pub direction: SampleDirection,
    pub fill_mode: SampleFillMode,
}

fn directed_progress(local_progress: f64, iteration_index: f64, direction: SampleDirection) -> f64 {
    let odd = (iteration_index as i64) % 2 == 1;
    match direction {
        SampleDirection::Reverse => 1.0 - local_progress,
        SampleDirection::Alternate => {
            if odd {
                1.0 - local_progress
            } else {
                local_progress
            }
        }
        SampleDirection::AlternateReverse => {
            if !odd {
                1.0 - local_progress
            } else {
                local_progress
            }
        }
        SampleDirection::Normal => local_progress,
    }
}

fn sample_at_local(
    local_ms: f64,
    duration_ms: f64,
    total_ms: f64,
    iterations: f64,
    direction: SampleDirection,
    fill_mode: SampleFillMode,
    infinite: bool,
) -> Option<SampleProgress> {
    let fills_forward = matches!(fill_mode, SampleFillMode::Forwards | SampleFillMode::Both);
    if !(duration_ms > 0.0) {
        if fills_forward {
            let last_iteration = if infinite { 0.0 } else { iterations.ceil() - 1.0 };
            let clamped = if last_iteration > 0.0 { last_iteration } else { 0.0 };
            return Some(SampleProgress {
                phase: SamplePhase::After,
                progress: directed_progress(1.0, clamped, direction),
                iteration: clamped,
            });
        }
        return None;
    }
    let near_total = total_ms.is_finite() && total_ms - local_ms >= 0.0 && total_ms - local_ms < 1e-6;
    if local_ms >= total_ms || near_total {
        if fills_forward {
            let last_iteration = iterations.ceil() - 1.0;
            let frac = iterations - iterations.floor();
            let end_local = if frac == 0.0 { 1.0 } else { frac };
            return Some(SampleProgress {
                phase: SamplePhase::After,
                progress: directed_progress(end_local, last_iteration, direction),
                iteration: last_iteration,
            });
        }
        return None;
    }
    let mut iteration = (local_ms / duration_ms).floor();
    let mut local_progress = (local_ms - iteration * duration_ms) / duration_ms;
    if local_progress > 1.0 - 1e-9
        && local_progress <= 1.0
        && total_ms.is_finite()
        && iteration == iterations.ceil() - 1.0
    {
        if fills_forward {
            let last_iteration = iterations.ceil() - 1.0;
            let frac = iterations - iterations.floor();
            let end_local = if frac == 0.0 { 1.0 } else { frac };
            return Some(SampleProgress {
                phase: SamplePhase::After,
                progress: directed_progress(end_local, last_iteration, direction),
                iteration: last_iteration,
            });
        }
        return None;
    }
    if local_progress > 1.0 - 1e-9 && local_progress <= 1.0 {
        iteration += 1.0;
        local_progress = 0.0;
    } else if local_progress < 1e-9 && local_progress >= 0.0 {
        local_progress = 0.0;
    }
    Some(SampleProgress {
        phase: SamplePhase::Active,
        progress: directed_progress(local_progress, iteration, direction),
        iteration,
    })
}

/// Port of `sampleAnimationProgress` (`src/air-style/values.mjs`): a pure
/// virtual-clock sampler returning phase / direction-adjusted progress /
/// zero-based iteration index.
pub fn sample_animation_progress(spec: &SampleSpec, elapsed_ms: f64) -> Option<SampleProgress> {
    if !elapsed_ms.is_finite() {
        return None;
    }
    if !spec.duration.is_finite() || spec.duration < 0.0 {
        return None;
    }
    if !spec.delay.is_finite() {
        return None;
    }
    let (infinite, iterations) = if spec.infinite {
        (true, 1.0)
    } else {
        let count = spec.iteration_count?;
        if !count.is_finite() || !(count > 0.0) {
            return None;
        }
        (false, count)
    };
    let local_ms = elapsed_ms - spec.delay * 1000.0;
    let duration_ms = spec.duration * 1000.0;
    let total_ms = if infinite {
        f64::INFINITY
    } else {
        duration_ms * iterations
    };
    if local_ms < 0.0 && local_ms > -1e-6 {
        return sample_at_local(
            0.0,
            duration_ms,
            total_ms,
            iterations,
            spec.direction,
            spec.fill_mode,
            false,
        );
    }
    if local_ms < 0.0 {
        if matches!(spec.fill_mode, SampleFillMode::Backwards | SampleFillMode::Both) {
            return Some(SampleProgress {
                phase: SamplePhase::Before,
                progress: directed_progress(0.0, 0.0, spec.direction),
                iteration: 0.0,
            });
        }
        return None;
    }
    sample_at_local(
        local_ms,
        duration_ms,
        total_ms,
        iterations,
        spec.direction,
        spec.fill_mode,
        infinite,
    )
}

/// JS `stripTrailingImportant` (values.mjs:3738) for the side-table keyword
/// validators: trims, lowercases, rejects > 4096 chars and strips one trailing
/// `!important`.
pub fn strip_trailing_important(raw: &str) -> Option<String> {
    if raw.len() > 4096 {
        return None;
    }
    let mut token = trim_ws(raw).to_lowercase();
    if token.is_empty() {
        return None;
    }
    if token.ends_with("!important") {
        let cut = token.len() - "!important".len();
        token = token[..cut]
            .trim_end_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .to_string();
    }
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

pub const MIX_BLEND_MODE_KEYWORDS: &[&str] = &[
    "normal",
    "multiply",
    "screen",
    "overlay",
    "darken",
    "lighten",
    "color-dodge",
    "color-burn",
    "hard-light",
    "soft-light",
    "difference",
    "exclusion",
    "hue",
    "saturation",
    "color",
    "luminosity",
];

/// Port of `isValidMixBlendMode` (values.mjs:3768).
pub fn is_valid_mix_blend_mode(text: &str) -> bool {
    match strip_trailing_important(text) {
        Some(token) => MIX_BLEND_MODE_KEYWORDS.contains(&token.as_str()),
        None => false,
    }
}

/// Normalized `mix-blend-mode` keyword (mirrors `normalizeMixBlendModeToken`).
pub fn normalize_mix_blend_mode(text: &str) -> Option<String> {
    let token = strip_trailing_important(text)?;
    if MIX_BLEND_MODE_KEYWORDS.contains(&token.as_str()) {
        Some(token)
    } else {
        None
    }
}

pub const ISOLATION_KEYWORDS: &[&str] = &["auto", "isolate"];

/// Port of `isValidIsolation` (values.mjs:3814).
pub fn is_valid_isolation(text: &str) -> bool {
    match strip_trailing_important(text) {
        Some(token) => ISOLATION_KEYWORDS.contains(&token.as_str()),
        None => false,
    }
}

/// Port of `isValidTextDecoration` (values.mjs:3907): `none` alone or up to
/// two distinct `underline` / `line-through` keywords.
pub fn is_valid_text_decoration(text: &str) -> bool {
    let token = match strip_trailing_important(text) {
        Some(t) => t,
        None => return false,
    };
    let parts: Vec<&str> = token.split_whitespace().collect();
    if parts.len() == 1 && parts[0] == "none" {
        return true;
    }
    if parts.is_empty() || parts.len() > 2 {
        return false;
    }
    let mut has_underline = false;
    let mut has_line_through = false;
    for part in &parts {
        if *part == "underline" && !has_underline {
            has_underline = true;
        } else if *part == "line-through" && !has_line_through {
            has_line_through = true;
        } else {
            return false;
        }
    }
    true
}

fn is_logical_shorthand_prop(p: &str) -> bool {
    matches!(
        p,
        "margin-inline"
            | "margin-block"
            | "padding-inline"
            | "padding-block"
            | "inset-inline"
            | "inset-block"
    )
}

fn is_logical_longhand_prop(p: &str) -> bool {
    matches!(
        p,
        "margin-inline-start"
            | "margin-inline-end"
            | "margin-block-start"
            | "margin-block-end"
            | "padding-inline-start"
            | "padding-inline-end"
            | "padding-block-start"
            | "padding-block-end"
            | "inset-inline-start"
            | "inset-inline-end"
            | "inset-block-start"
            | "inset-block-end"
            | "inline-size"
            | "block-size"
            | "min-inline-size"
            | "max-inline-size"
            | "min-block-size"
            | "max-block-size"
    )
}

fn logical_shorthand_longhands(prop: &str) -> [&'static str; 2] {
    match prop {
        "margin-inline" => ["margin-inline-start", "margin-inline-end"],
        "margin-block" => ["margin-block-start", "margin-block-end"],
        "padding-inline" => ["padding-inline-start", "padding-inline-end"],
        "padding-block" => ["padding-block-start", "padding-block-end"],
        "inset-inline" => ["inset-inline-start", "inset-inline-end"],
        _ => ["inset-block-start", "inset-block-end"],
    }
}

/// Port of `logicalToPhysical` for the default writing context
/// (`horizontal-tb` / `ltr`), matching the `expandLogicalShorthand(p, v, {})`
/// call inside JS `expandShorthandUncached`.
fn logical_to_physical_default(prop: &str) -> Option<&'static str> {
    match prop {
        "margin-inline-start" => Some("margin-left"),
        "margin-inline-end" => Some("margin-right"),
        "margin-block-start" => Some("margin-top"),
        "margin-block-end" => Some("margin-bottom"),
        "padding-inline-start" => Some("padding-left"),
        "padding-inline-end" => Some("padding-right"),
        "padding-block-start" => Some("padding-top"),
        "padding-block-end" => Some("padding-bottom"),
        "inset-inline-start" => Some("left"),
        "inset-inline-end" => Some("right"),
        "inset-block-start" => Some("top"),
        "inset-block-end" => Some("bottom"),
        "inline-size" => Some("width"),
        "block-size" => Some("height"),
        "min-inline-size" => Some("min-width"),
        "max-inline-size" => Some("max-width"),
        "min-block-size" => Some("min-height"),
        "max-block-size" => Some("max-height"),
        _ => None,
    }
}

fn expand_logical_shorthand_default(prop: &str, value: &str) -> Option<Vec<(String, String)>> {
    let v = trim_ws(value);
    if v.is_empty() || v.to_lowercase().contains("var(") {
        return None;
    }
    let tokens = split_value_tokens(v);
    if tokens.is_empty() || tokens.len() > 2 || tokens.iter().any(|t| t.contains('/')) {
        return None;
    }
    if is_logical_shorthand_prop(prop) {
        let [start_prop, end_prop] = logical_shorthand_longhands(prop);
        let start_physical = logical_to_physical_default(start_prop)?;
        let end_physical = logical_to_physical_default(end_prop)?;
        let end_value = if tokens.len() == 2 {
            tokens[1].clone()
        } else {
            tokens[0].clone()
        };
        return Some(vec![
            (start_physical.to_string(), tokens[0].clone()),
            (end_physical.to_string(), end_value),
        ]);
    }
    if is_logical_longhand_prop(prop) {
        if tokens.len() != 1 {
            return None;
        }
        let physical = logical_to_physical_default(prop)?;
        return Some(vec![(physical.to_string(), tokens[0].clone())]);
    }
    None
}

/// Port of JS `expandPlace` (`place-items` / `place-self`).
fn expand_place(prop: &str, value: &str) -> Option<Vec<(String, String)>> {
    let tokens: Vec<String> = split_value_tokens(value)
        .into_iter()
        .map(|t| t.to_lowercase())
        .collect();
    if tokens.is_empty() || tokens.len() > 4 {
        return None;
    }
    let (align_prop, justify_prop) = if prop == "place-items" {
        ("align-items", "justify-items")
    } else {
        ("align-self", "justify-self")
    };
    let mut values: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < tokens.len() {
        if (tokens[i] == "first" || tokens[i] == "last")
            && tokens.get(i + 1).map(|s| s.as_str()) == Some("baseline")
        {
            values.push(format!("{} baseline", tokens[i]));
            i += 2;
            continue;
        }
        values.push(tokens[i].clone());
        i += 1;
    }
    if values.is_empty() || values.len() > 2 {
        return None;
    }
    let (align_kw, justify_kw) = if values.len() == 1 {
        let align = parse_alignment_keyword(align_prop, &values[0])?;
        let justify = parse_alignment_keyword(justify_prop, &values[0])?;
        (align, justify)
    } else {
        let align = parse_alignment_keyword(align_prop, &values[0])?;
        let justify = parse_alignment_keyword(justify_prop, &values[1])?;
        (align, justify)
    };
    Some(vec![
        (align_prop.to_string(), align_kw),
        (justify_prop.to_string(), justify_kw),
    ])
}

/// Port of JS `expandFont` (values.mjs:2582): `<style>? <weight>? <size>
/// [ / <line-height> ] <family>`.
fn expand_font(value: &str) -> Option<Vec<(String, String)>> {
    let s = trim_ws(value);
    if s.is_empty() {
        return None;
    }
    let low_all = s.to_lowercase();
    if matches!(
        low_all.as_str(),
        "caption" | "icon" | "menu" | "message-box" | "small-caption" | "status-bar"
    ) {
        return None;
    }
    let tokens = split_value_tokens(s);
    if tokens.is_empty() {
        return None;
    }
    let is_size_token = |tok: &str| -> bool {
        let low = tok.to_lowercase();
        if matches!(
            low.as_str(),
            "xx-small"
                | "x-small"
                | "small"
                | "medium"
                | "large"
                | "x-large"
                | "xx-large"
                | "smaller"
                | "larger"
        ) {
            return true;
        }
        let base = match low.find('/') {
            Some(idx) => &low[..idx],
            None => &low[..],
        };
        if base.is_empty() {
            return false;
        }
        parse_length(base).is_some()
    };
    let mut size_idx: Option<usize> = None;
    for (i, tok) in tokens.iter().enumerate() {
        if is_size_token(tok) {
            size_idx = Some(i);
            break;
        }
    }
    let size_idx = size_idx?;
    let size_tok = tokens[size_idx].clone();
    let (size, line_height) = match size_tok.find('/') {
        Some(idx) => (
            size_tok[..idx].trim().to_string(),
            Some(size_tok[idx + 1..].trim().to_string()),
        ),
        None => (size_tok.clone(), None),
    };
    if size.is_empty() {
        return None;
    }
    if line_height.as_deref() == Some("") {
        return None;
    }
    let family: String = tokens[size_idx + 1..].join(" ");
    if family.is_empty() {
        return None;
    }
    let mut out: Vec<(String, String)> = vec![
        ("font-style".to_string(), "normal".to_string()),
        ("font-size".to_string(), size),
    ];
    if let Some(lh) = line_height {
        out.push(("line-height".to_string(), lh));
    }
    if size_idx > 0 {
        let prefix = &tokens[..size_idx];
        let mut ti = 0usize;
        while ti < prefix.len() {
            let tok = &prefix[ti];
            let low = tok.to_lowercase();
            if low == "italic" || low == "oblique" {
                for entry in out.iter_mut() {
                    if entry.0 == "font-style" {
                        entry.1 = low.clone();
                    }
                }
                if low == "oblique"
                    && ti + 1 < prefix.len()
                    && parse_angle_degrees(&prefix[ti + 1]).is_some()
                {
                    ti += 1;
                }
            } else if low == "bold" || low == "bolder" || low == "lighter" {
                out.push(("font-weight".to_string(), low));
            } else if matches!(
                low.as_str(),
                "100" | "200" | "300" | "400" | "500" | "600" | "700" | "800" | "900"
            ) {
                out.push(("font-weight".to_string(), low));
            } else if low == "normal" || low == "small-caps" {
                // accepted, no modeled slot
            } else {
                return None;
            }
            ti += 1;
        }
    }
    out.push(("font-family".to_string(), family));
    Some(out)
}

/// Port of `resolveClipPath` (`src/air-style/values.mjs`): resolve a parsed
/// `clip-path` shape against a concrete reference box into absolute px
/// geometry, including the CSS corner-overlap radius scaling rule.
#[derive(Debug, Clone, Copy)]
pub struct ResolveBox {
    pub width: f64,
    pub height: f64,
    pub viewport_w: f64,
    pub viewport_h: f64,
    pub parent_font_size: f64,
    pub root_font_size: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ResolvedClipPath {
    Polygon {
        fill_rule: &'static str,
        points: Vec<(f64, f64)>,
    },
    Inset {
        top: f64,
        right: f64,
        bottom: f64,
        left: f64,
        round: Option<([f64; 4], [f64; 4])>,
    },
    Circle {
        radius: f64,
        center_x: f64,
        center_y: f64,
    },
    Ellipse {
        radius_x: f64,
        radius_y: f64,
        center_x: f64,
        center_y: f64,
    },
}

fn clip_ctx(box_: &ResolveBox, percent_base: f64) -> LengthCtx {
    LengthCtx::new(
        box_.parent_font_size,
        box_.root_font_size,
        box_.viewport_w,
        box_.viewport_h,
    )
    .with_percent_base(percent_base)
}

fn clip_length_value_px(len: &ClipLength, axis_base: f64, box_: &ResolveBox) -> Option<f64> {
    if len.unit == LenUnit::Calc {
        let ctx = clip_ctx(box_, axis_base);
        let res = evaluate_calc(&len.expression, &ctx)?;
        if !res.is_length || !res.value.is_finite() {
            return None;
        }
        return Some(res.value);
    }
    let parsed = Length {
        value: len.value,
        unit: len.unit.clone(),
        expression: String::new(),
    };
    let ctx = clip_ctx(box_, axis_base);
    let px = resolve_length(&parsed, &ctx)?;
    if px.is_finite() {
        Some(px)
    } else {
        None
    }
}

fn clip_position_px(item: &ClipValue, axis_base: f64, box_: &ResolveBox, is_x: bool) -> Option<f64> {
    match item {
        ClipValue::Offset { keyword, offset } => {
            let off = clip_length_value_px(offset, axis_base, box_)?;
            match keyword.as_str() {
                "left" => {
                    if is_x {
                        Some(off)
                    } else {
                        None
                    }
                }
                "right" => {
                    if is_x {
                        Some(axis_base - off)
                    } else {
                        None
                    }
                }
                "top" => {
                    if is_x {
                        None
                    } else {
                        Some(off)
                    }
                }
                "bottom" => {
                    if is_x {
                        None
                    } else {
                        Some(axis_base - off)
                    }
                }
                _ => None,
            }
        }
        ClipValue::Length(len) => clip_length_value_px(len, axis_base, box_),
        ClipValue::Keyword(keyword) => match keyword.as_str() {
            "left" => {
                if is_x {
                    Some(0.0)
                } else {
                    None
                }
            }
            "right" => {
                if is_x {
                    Some(axis_base)
                } else {
                    None
                }
            }
            "top" => {
                if is_x {
                    None
                } else {
                    Some(0.0)
                }
            }
            "bottom" => {
                if is_x {
                    None
                } else {
                    Some(axis_base)
                }
            }
            "center" => Some(axis_base / 2.0),
            _ => None,
        },
    }
}

fn clip_side_distance_px(
    item: &ClipValue,
    cx: f64,
    cy: f64,
    is_x: Option<bool>,
    box_: &ResolveBox,
) -> Option<f64> {
    let keyword = match item {
        ClipValue::Keyword(k) => k.as_str(),
        _ => return None,
    };
    let width = box_.width;
    let height = box_.height;
    match keyword {
        "closest-side" | "farthest-side" => {
            if is_x.is_none() {
                let distances = [cx, width - cx, cy, height - cy];
                let value = if keyword == "closest-side" {
                    distances.iter().cloned().fold(f64::INFINITY, f64::min)
                } else {
                    distances.iter().cloned().fold(f64::NEG_INFINITY, f64::max)
                };
                return Some(value);
            }
            let is_x = is_x.unwrap();
            let base = if is_x { width } else { height };
            let c = if is_x { cx } else { cy };
            let value = if keyword == "closest-side" {
                f64::min(c, base - c)
            } else {
                f64::max(c, base - c)
            };
            Some(value)
        }
        "closest-corner" => Some(
            [
                cx.hypot(cy),
                (width - cx).hypot(cy),
                cx.hypot(height - cy),
                (width - cx).hypot(height - cy),
            ]
            .iter()
            .cloned()
            .fold(f64::INFINITY, f64::min),
        ),
        "farthest-corner" => Some(
            [
                cx.hypot(cy),
                (width - cx).hypot(cy),
                cx.hypot(height - cy),
                (width - cx).hypot(height - cy),
            ]
            .iter()
            .cloned()
            .fold(f64::NEG_INFINITY, f64::max),
        ),
        _ => None,
    }
}

fn clip_radius_px(
    item: &ClipValue,
    cx: f64,
    cy: f64,
    is_x: bool,
    box_: &ResolveBox,
) -> Option<f64> {
    match item {
        ClipValue::Length(len) => {
            let base = if is_x { box_.width } else { box_.height };
            let px = clip_length_value_px(len, base, box_)?;
            Some(if px > 0.0 { px } else { 0.0 })
        }
        ClipValue::Keyword(_) => {
            let value = clip_side_distance_px(item, cx, cy, Some(is_x), box_)?;
            Some(if value > 0.0 { value } else { 0.0 })
        }
        ClipValue::Offset { .. } => None,
    }
}

/// Resolve a parsed `clip-path` shape against a concrete reference box into
/// absolute px geometry (JS `resolveClipPath`, values.mjs:4945).
pub fn resolve_clip_path(shape: &ClipShape, box_: &ResolveBox) -> Option<ResolvedClipPath> {
    if !box_.width.is_finite()
        || !box_.height.is_finite()
        || box_.width <= 0.0
        || box_.height <= 0.0
    {
        return None;
    }
    if !box_.parent_font_size.is_finite() || !box_.root_font_size.is_finite() {
        return None;
    }
    if !box_.viewport_w.is_finite() || !box_.viewport_h.is_finite() {
        return None;
    }
    let width = box_.width;
    let height = box_.height;
    match shape {
        ClipShape::Polygon { fill_rule, points } => {
            if points.len() < 3 {
                return None;
            }
            let mut out: Vec<(f64, f64)> = Vec::with_capacity(points.len());
            for (x, y) in points {
                let px = clip_position_px(&ClipValue::Length(x.clone()), width, box_, true)?;
                let py = clip_position_px(&ClipValue::Length(y.clone()), height, box_, false)?;
                out.push((px, py));
            }
            Some(ResolvedClipPath::Polygon {
                fill_rule: if *fill_rule == "evenodd" {
                    "evenodd"
                } else {
                    "nonzero"
                },
                points: out,
            })
        }
        ClipShape::Inset {
            top,
            right,
            bottom,
            left,
            round_horizontal,
            round_vertical,
        } => {
            let top_px = clip_length_value_px(top, height, box_)?;
            let right_px = clip_length_value_px(right, width, box_)?;
            let bottom_px = clip_length_value_px(bottom, height, box_)?;
            let left_px = clip_length_value_px(left, width, box_)?;
            let mut round: Option<([f64; 4], [f64; 4])> = None;
            if let Some(horiz_items) = round_horizontal {
                let mut horizontal = [0.0f64; 4];
                for (i, item) in horiz_items.iter().enumerate() {
                    let px = clip_length_value_px(item, width, box_)?;
                    horizontal[i] = if px > 0.0 { px } else { 0.0 };
                }
                let mut vertical = [0.0f64; 4];
                match round_vertical {
                    Some(vert_items) => {
                        for (i, item) in vert_items.iter().enumerate() {
                            let px = clip_length_value_px(item, height, box_)?;
                            vertical[i] = if px > 0.0 { px } else { 0.0 };
                        }
                    }
                    None => {
                        for (i, item) in horiz_items.iter().enumerate() {
                            let px = clip_length_value_px(item, height, box_)?;
                            vertical[i] = if px > 0.0 { px } else { 0.0 };
                        }
                    }
                }
                let inner_w = f64::max(0.0, width - left_px - right_px);
                let inner_h = f64::max(0.0, height - top_px - bottom_px);
                let mut scale = 1.0f64;
                let edge_checks = [
                    (horizontal[0] + horizontal[1], inner_w),
                    (horizontal[3] + horizontal[2], inner_w),
                    (vertical[0] + vertical[3], inner_h),
                    (vertical[1] + vertical[2], inner_h),
                ];
                for (sum, edge) in edge_checks {
                    if sum > edge && sum > 0.0 {
                        scale = f64::min(scale, edge / sum);
                    }
                }
                if scale < 1.0 {
                    for value in horizontal.iter_mut() {
                        *value *= scale;
                    }
                    for value in vertical.iter_mut() {
                        *value *= scale;
                    }
                }
                round = Some((horizontal, vertical));
            }
            Some(ResolvedClipPath::Inset {
                top: top_px,
                right: right_px,
                bottom: bottom_px,
                left: left_px,
                round,
            })
        }
        ClipShape::Circle {
            radius,
            position_x,
            position_y,
        } => {
            let cx = clip_position_px(position_x, width, box_, true)?;
            let cy = clip_position_px(position_y, height, box_, false)?;
            let value = match radius {
                ClipValue::Length(len) => {
                    let px = if len.unit == LenUnit::Percent || len.unit == LenUnit::Calc {
                        let pct_base =
                            (width * width + height * height).sqrt() / std::f64::consts::SQRT_2;
                        clip_length_value_px(len, pct_base, box_)?
                    } else {
                        clip_length_value_px(len, width, box_)?
                    };
                    if px > 0.0 {
                        px
                    } else {
                        0.0
                    }
                }
                ClipValue::Keyword(keyword) => {
                    let circle_is_x = if keyword == "closest-side" || keyword == "farthest-side" {
                        None
                    } else {
                        Some(true)
                    };
                    let value = clip_side_distance_px(radius, cx, cy, circle_is_x, box_)?;
                    if value > 0.0 {
                        value
                    } else {
                        0.0
                    }
                }
                ClipValue::Offset { .. } => return None,
            };
            Some(ResolvedClipPath::Circle {
                radius: value,
                center_x: cx,
                center_y: cy,
            })
        }
        ClipShape::Ellipse {
            radius_x,
            radius_y,
            position_x,
            position_y,
        } => {
            let cx = clip_position_px(position_x, width, box_, true)?;
            let cy = clip_position_px(position_y, height, box_, false)?;
            let rx = clip_radius_px(radius_x, cx, cy, true, box_)?;
            let ry = clip_radius_px(radius_y, cx, cy, false, box_)?;
            Some(ResolvedClipPath::Ellipse {
                radius_x: rx,
                radius_y: ry,
                center_x: cx,
                center_y: cy,
            })
        }
    }
}

/// Evaluate a CSS timing function via the shared anim-kernel easing engine
/// (`audit-anim-kernel/src/easing.rs`, `#[path]`-included as `crate::easing`).
pub fn evaluate_timing_function_value(spec: &str, progress: f64) -> Option<f64> {
    crate::easing::evaluate_timing_function(spec, progress)
}

/// Port of JS `resolveVars` with a plain `HashMap` custom-property table and
/// an explicit max depth (the C ABI has no callback support).
pub fn resolve_vars_with_table(
    text: &str,
    vars: &std::collections::HashMap<String, String>,
    max_depth: usize,
) -> Option<String> {
    if !text.contains("var(") {
        return Some(text.to_string());
    }
    resolve_vars_bounded(text, &|name| vars.get(name).cloned(), max_depth)
}

fn resolve_vars_bounded<F>(text: &str, lookup: &F, max_depth: usize) -> Option<String>
where
    F: Fn(&str) -> Option<String> + ?Sized,
{
    fn resolve_string<F: Fn(&str) -> Option<String> + ?Sized>(
        input: &str,
        depth: usize,
        max_depth: usize,
        active: &mut Vec<String>,
        lookup: &F,
    ) -> Option<String> {
        if depth > max_depth {
            return None;
        }
        let mut out = String::new();
        let bytes = input.as_bytes();
        let mut i = 0usize;
        while i < input.len() {
            let idx = match input[i..].find("var(") {
                Some(rel) => i + rel,
                None => {
                    out.push_str(&input[i..]);
                    break;
                }
            };
            if idx > 0 {
                let before = bytes[idx - 1] as char;
                if before.is_ascii_alphanumeric() || before == '_' || before == '-' {
                    out.push_str(&input[i..idx + 4]);
                    i = idx + 4;
                    continue;
                }
            }
            out.push_str(&input[i..idx]);
            let close = find_var_end(input, idx + 4)?;
            let inner = &input[idx + 4..close];
            let mut name = inner;
            let mut fallback: Option<&str> = None;
            let mut depth_paren: i32 = 0;
            let mut quote: Option<u8> = None;
            let inner_bytes = inner.as_bytes();
            let mut k = 0usize;
            while k < inner_bytes.len() {
                let ch = inner_bytes[k];
                if let Some(q) = quote {
                    if ch == b'\\' {
                        k += 2;
                        continue;
                    }
                    if ch == q {
                        quote = None;
                    }
                    k += 1;
                    continue;
                }
                if ch == b'"' || ch == b'\'' {
                    quote = Some(ch);
                    k += 1;
                    continue;
                }
                if ch == b'(' {
                    depth_paren += 1;
                } else if ch == b')' {
                    depth_paren -= 1;
                } else if ch == b',' && depth_paren == 0 {
                    name = &inner[..k];
                    fallback = Some(&inner[k + 1..]);
                    break;
                }
                k += 1;
            }
            let name = name.trim();
            let valid_name = name.starts_with("--")
                && name.len() > 2
                && name[2..]
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
            if !valid_name {
                return None;
            }
            let raw = lookup(name);
            let replacement = match raw {
                None => {
                    let fb = fallback?;
                    resolve_string(fb.trim(), depth + 1, max_depth, active, lookup)?
                }
                Some(value) => {
                    if active.iter().any(|a| a == name) {
                        return None;
                    }
                    active.push(name.to_string());
                    let res = resolve_string(&value, depth + 1, max_depth, active, lookup);
                    active.pop();
                    res?
                }
            };
            out.push_str(&replacement);
            i = close + 1;
        }
        Some(out)
    }
    let mut active = Vec::new();
    resolve_string(text, 0, max_depth, &mut active, lookup)
}

// M142 VALABI port unit tests (appended at end-of-file so the earlier line
// layout stays byte-stable).
#[cfg(test)]
mod valabi_tests {
    use super::*;

    fn box_100x80() -> ResolveBox {
        ResolveBox {
            width: 100.0,
            height: 80.0,
            viewport_w: 1000.0,
            viewport_h: 800.0,
            parent_font_size: 16.0,
            root_font_size: 16.0,
        }
    }

    #[test]
    fn keyframes_port_matches_oracle_shapes() {
        let parsed = parse_keyframes(
            "@keyframes pulse { from { opacity: 0 } 50% { opacity: .5 } to { opacity: 1 } }",
        )
        .unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "pulse");
        assert_eq!(parsed[0].frames.len(), 3);
        assert_eq!(parsed[0].frames[0].offset, 0.0);
        assert_eq!(parsed[0].frames[1].offset, 0.5);
        assert_eq!(parsed[0].frames[2].offset, 1.0);
        assert_eq!(
            parsed[0].frames[0].declarations,
            vec![("opacity".to_string(), "0".to_string())]
        );

        // Vendor prefix, comment stripping, camelCase -> kebab, !important.
        let vendor = parse_keyframes(
            "/* c */ @-webkit-keyframes fade { 0% { backgroundColor: red !important; -webkit-transform: none; } }",
        )
        .unwrap();
        assert_eq!(vendor[0].name, "fade");
        assert_eq!(
            vendor[0].frames[0].declarations,
            vec![
                ("background-color".to_string(), "red".to_string()),
                ("transform".to_string(), "none".to_string()),
            ]
        );

        // Multiple blocks and duplicate offsets keep every declaration in order.
        let multi = parse_keyframes(
            "@keyframes a { to { opacity: 1 } } @keyframes b { from, 50% { opacity: 0 } }",
        )
        .unwrap();
        assert_eq!(multi.len(), 2);
        assert_eq!(multi[1].frames.len(), 2);
        assert_eq!(multi[1].frames[0].offset, 0.0);
        assert_eq!(multi[1].frames[1].offset, 0.5);

        assert!(parse_keyframes("").is_none());
        assert!(parse_keyframes("@keyframes bad { bogus { opacity: 0 } }").is_none());
        assert!(parse_keyframes("not-keyframes").is_none());
    }

    #[test]
    fn animation_and_transition_serializers_round_trip() {
        let rec = AnimationRecord {
            name: Some("fade".to_string()),
            duration: 3.0,
            delay: 0.0,
            timing_function: "ease-in".to_string(),
            iteration_count: AnimationIteration::Finite(2.0),
            direction: "normal".to_string(),
            fill_mode: "both".to_string(),
            play_state: "running".to_string(),
        };
        let text = serialize_animation_shorthand(&[rec]).unwrap();
        assert_eq!(text, "fade 3s ease-in 2 both");
        let parsed = parse_animation_shorthand(&text).unwrap();
        assert_eq!(parsed[0].name.as_deref(), Some("fade"));
        assert_eq!(parsed[0].fill_mode, "both");

        // Ambiguous fill-mode name goes last so the parse round-trips.
        let ambiguous = AnimationRecord {
            name: Some("none".to_string()),
            ..AnimationRecord::defaults()
        };
        let text = serialize_animation_shorthand(&[ambiguous.clone()]).unwrap();
        assert_eq!(text, "none none");
        let parsed = parse_animation_shorthand(&text).unwrap();
        assert_eq!(parsed[0].name.as_deref(), Some("none"));
        assert_eq!(parsed[0].fill_mode, "none");

        // Fully default list serializes to `none`.
        let default = AnimationRecord::defaults();
        assert_eq!(serialize_animation_shorthand(&[default]).unwrap(), "none");
        // Malformed records fail closed.
        let bad = AnimationRecord {
            duration: -1.0,
            ..AnimationRecord::defaults()
        };
        assert!(serialize_animation_shorthand(&[bad]).is_none());
        assert!(serialize_animation_shorthand(&[]).is_none());

        let trans = TransitionRecord {
            property: "opacity".to_string(),
            duration: 0.3,
            delay: 0.0,
            timing_function: "linear".to_string(),
        };
        assert_eq!(
            serialize_transition_shorthand(&[trans]).unwrap(),
            "opacity 0.3s linear"
        );
        let default_trans = TransitionRecord::defaults();
        assert_eq!(
            serialize_transition_shorthand(&[default_trans]).unwrap(),
            "all"
        );
    }

    #[test]
    fn sample_animation_progress_matches_js_boundaries() {
        let spec = SampleSpec {
            duration: 2.0,
            delay: 0.0,
            iteration_count: Some(1.0),
            infinite: false,
            direction: SampleDirection::Normal,
            fill_mode: SampleFillMode::Both,
        };
        let mid = sample_animation_progress(&spec, 1000.0).unwrap();
        assert_eq!(mid.phase, SamplePhase::Active);
        assert!((mid.progress - 0.5).abs() < 1e-12);
        assert_eq!(mid.iteration, 0.0);
        // 2.007s sampled at 2007ms snaps to the final `after` phase.
        let edge = SampleSpec {
            duration: 2.007,
            delay: 0.0,
            iteration_count: Some(1.0),
            infinite: false,
            direction: SampleDirection::Normal,
            fill_mode: SampleFillMode::Forwards,
        };
        let done = sample_animation_progress(&edge, 2007.0).unwrap();
        assert_eq!(done.phase, SamplePhase::After);
        assert!((done.progress - 1.0).abs() < 1e-12);
        // Before the delay with backwards fill.
        let delayed = SampleSpec {
            duration: 1.0,
            delay: 2.0,
            iteration_count: Some(1.0),
            infinite: false,
            direction: SampleDirection::Alternate,
            fill_mode: SampleFillMode::Backwards,
        };
        let before = sample_animation_progress(&delayed, 500.0).unwrap();
        assert_eq!(before.phase, SamplePhase::Before);
        assert_eq!(before.progress, 0.0);
        // Infinite iterations keep running.
        let infinite = SampleSpec {
            duration: 1.0,
            delay: 0.0,
            iteration_count: None,
            infinite: true,
            direction: SampleDirection::Alternate,
            fill_mode: SampleFillMode::None,
        };
        let second = sample_animation_progress(&infinite, 1500.0).unwrap();
        assert_eq!(second.phase, SamplePhase::Active);
        assert_eq!(second.iteration, 1.0);
        assert!((second.progress - 0.5).abs() < 1e-12);
        assert!(sample_animation_progress(&spec, f64::NAN).is_none());
    }

    #[test]
    fn keyword_validators_and_trim_important() {
        assert!(is_valid_mix_blend_mode("multiply"));
        assert!(is_valid_mix_blend_mode("  COLOR-DODGE !important "));
        assert!(!is_valid_mix_blend_mode("bogus"));
        assert!(!is_valid_mix_blend_mode(""));
        assert_eq!(normalize_mix_blend_mode("Luminosity"), Some("luminosity".to_string()));
        assert!(is_valid_isolation("isolate"));
        assert!(is_valid_isolation("AUTO"));
        assert!(!is_valid_isolation("none"));
        assert!(is_valid_text_decoration("none"));
        assert!(is_valid_text_decoration("underline line-through"));
        assert!(is_valid_text_decoration("line-through underline"));
        assert!(!is_valid_text_decoration("underline underline"));
        assert!(!is_valid_text_decoration("none underline"));
        assert!(!is_valid_text_decoration("underline overline"));
    }

    #[test]
    fn resolve_clip_path_geometry_matches_js() {
        let b = box_100x80();
        let circle = parse_clip_path("circle(10px at 20px 30px)").unwrap();
        match resolve_clip_path(&circle, &b).unwrap() {
            ResolvedClipPath::Circle {
                radius,
                center_x,
                center_y,
            } => {
                assert_eq!(radius, 10.0);
                assert_eq!(center_x, 20.0);
                assert_eq!(center_y, 30.0);
            }
            other => panic!("unexpected {other:?}"),
        }
        // Circle percentage radius uses sqrt(w^2+h^2)/sqrt(2).
        let pct = parse_clip_path("circle(50%)").unwrap();
        match resolve_clip_path(&pct, &b).unwrap() {
            ResolvedClipPath::Circle { radius, .. } => {
                let expected = (100.0f64 * 100.0 + 80.0 * 80.0).sqrt() / std::f64::consts::SQRT_2 * 0.5;
                assert!((radius - expected).abs() < 1e-9);
            }
            other => panic!("unexpected {other:?}"),
        }
        // Inset with calc() offsets and corner-overlap radius scaling.
        let inset = parse_clip_path("inset(10% 20px round 50px)").unwrap();
        match resolve_clip_path(&inset, &b).unwrap() {
            ResolvedClipPath::Inset {
                top,
                right,
                bottom,
                left,
                round,
            } => {
                assert_eq!(top, 8.0);
                assert_eq!(right, 20.0);
                assert_eq!(bottom, 8.0);
                assert_eq!(left, 20.0);
                let (h, v) = round.unwrap();
                // innerW = 60, innerH = 64; horizontal[0]+horizontal[1] = 100 -> scale 0.6.
                assert!((h[0] - 30.0).abs() < 1e-9);
                assert!((v[0] - 30.0).abs() < 1e-9);
            }
            other => panic!("unexpected {other:?}"),
        }
        // Polygon points resolve against box width / height.
        let poly = parse_clip_path("polygon(evenodd, 0 0, 50% 0, 100% 100%)").unwrap();
        match resolve_clip_path(&poly, &b).unwrap() {
            ResolvedClipPath::Polygon { fill_rule, points } => {
                assert_eq!(fill_rule, "evenodd");
                assert_eq!(points, vec![(0.0, 0.0), (50.0, 0.0), (100.0, 80.0)]);
            }
            other => panic!("unexpected {other:?}"),
        }
        // Non-positive boxes fail closed.
        let mut bad = b;
        bad.width = 0.0;
        assert!(resolve_clip_path(&circle, &bad).is_none());
    }

    #[test]
    fn shorthand_expansion_covers_font_place_and_logical_branches() {
        let font = expand_shorthand("font", "italic bold 16px/1.5 'Inter', sans-serif", None).unwrap();
        assert_eq!(
            font,
            vec![
                ("font-style".to_string(), "italic".to_string()),
                ("font-size".to_string(), "16px".to_string()),
                ("line-height".to_string(), "1.5".to_string()),
                ("font-weight".to_string(), "bold".to_string()),
                ("font-family".to_string(), "'Inter', sans-serif".to_string()),
            ]
        );
        assert!(expand_shorthand("font", "caption", None).is_none());
        assert!(expand_shorthand("font", "16px", None).is_none());

        let place = expand_shorthand("place-items", "center start", None).unwrap();
        assert_eq!(
            place,
            vec![
                ("align-items".to_string(), "center".to_string()),
                ("justify-items".to_string(), "start".to_string()),
            ]
        );
        let place_baseline = expand_shorthand("place-self", "first baseline", None).unwrap();
        assert_eq!(place_baseline[0].1, "first baseline");
        assert_eq!(place_baseline[1].1, "first baseline");

        let margin_inline = expand_shorthand("margin-inline", "10px 20px", None).unwrap();
        assert_eq!(
            margin_inline,
            vec![
                ("margin-left".to_string(), "10px".to_string()),
                ("margin-right".to_string(), "20px".to_string()),
            ]
        );
        let inset_block = expand_shorthand("inset-block", "4px", None).unwrap();
        assert_eq!(inset_block[0].0, "top");
        assert_eq!(inset_block[1].0, "bottom");
        // Existing branches stay intact.
        assert_eq!(expand_shorthand("margin", "1px 2px", None).unwrap().len(), 4);
        assert_eq!(expand_shorthand("flex", "1 0 120px", None).unwrap()[2].1, "120px");
    }

    #[test]
    fn vars_table_and_timing_function_reuse() {
        let mut vars = std::collections::HashMap::new();
        vars.insert("--accent".to_string(), "#abcdef".to_string());
        vars.insert("--width".to_string(), "calc(10px + var(--accent))".to_string());
        assert_eq!(
            resolve_vars_with_table("1px solid var(--accent)", &vars, 10),
            Some("1px solid #abcdef".to_string())
        );
        assert_eq!(
            resolve_vars_with_table("var(--missing, 4px)", &vars, 10),
            Some("4px".to_string())
        );
        // Cycle fails closed.
        let mut cyclic = std::collections::HashMap::new();
        cyclic.insert("--a".to_string(), "var(--a)".to_string());
        assert_eq!(resolve_vars_with_table("var(--a)", &cyclic, 10), None);

        assert_eq!(evaluate_timing_function_value("linear", 0.25), Some(0.25));
        assert!((evaluate_timing_function_value("ease", 0.5).unwrap() - 0.8024033875848567).abs() < 1e-12);
        assert_eq!(evaluate_timing_function_value("bogus", 0.5), None);
        assert_eq!(evaluate_timing_function_value("linear", f64::NAN), None);
    }

    #[test]
    fn provably_negative_math_matches_js_interval_analysis() {
        // Context-dependent signs stay symbolic (false).
        assert!(!check_math_provably_negative("calc(100% - 10px)"));
        assert!(!check_math_provably_negative("calc(50% - 2000px)"));
        assert!(!check_math_provably_negative("clamp(10px, 2vw, 40px)"));
        // Provably negative expressions are flagged.
        assert!(check_math_provably_negative("calc(-5px)"));
        assert!(check_math_provably_negative("calc(-10% - 5px)"));
        assert!(check_math_provably_negative("min(-5px, -1px)"));
        // Malformed / non-length expressions are not flagged (validity is a
        // separate gate).
        assert!(!check_math_provably_negative("calc(1px +)"));
        assert!(!check_math_provably_negative("calc(1px + 2)"));
        // parse_flex_basis keeps math symbolic like the JS oracle.
        assert_eq!(
            parse_flex_basis("calc(100% - 10px)"),
            Some(FlexBasis::Calc { expression: "calc(100% - 10px)".to_string() })
        );
        assert!(parse_flex_basis("calc(-5px)").is_none());
        assert!(parse_flex_basis("calc(1px +)").is_none());
    }
}

#[cfg(test)]
mod alloc_equiv_tests {
    use super::*;

    fn ref_split_top_level(text: &str, sep: char) -> Vec<String> {
        let mut out = Vec::new();
        let mut cur = String::new();
        let mut depth: i32 = 0;
        let mut quote: Option<char> = None;
        let chars: Vec<char> = text.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            let ch = chars[i];
            if let Some(q) = quote {
                cur.push(ch);
                if ch == '\\' && i + 1 < chars.len() {
                    cur.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if ch == q {
                    quote = None;
                }
                i += 1;
                continue;
            }
            if ch == '"' || ch == '\'' {
                quote = Some(ch);
                cur.push(ch);
                i += 1;
                continue;
            }
            if ch == '(' {
                depth += 1;
                cur.push(ch);
                i += 1;
                continue;
            }
            if ch == ')' {
                depth = (depth - 1).max(0);
                cur.push(ch);
                i += 1;
                continue;
            }
            if ch == sep && depth == 0 {
                out.push(std::mem::take(&mut cur));
                i += 1;
                continue;
            }
            cur.push(ch);
            i += 1;
        }
        out.push(cur);
        out
    }

    fn ref_split_value_tokens(text: &str) -> Vec<String> {
        let mut tokens = Vec::new();
        let mut cur = String::new();
        let mut depth: i32 = 0;
        let mut quote: Option<char> = None;
        let chars: Vec<char> = text.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            let ch = chars[i];
            if let Some(q) = quote {
                cur.push(ch);
                if ch == '\\' && i + 1 < chars.len() {
                    cur.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if ch == q {
                    quote = None;
                }
                i += 1;
                continue;
            }
            if ch == '"' || ch == '\'' {
                quote = Some(ch);
                cur.push(ch);
                i += 1;
                continue;
            }
            if ch == '(' {
                depth += 1;
                cur.push(ch);
                i += 1;
                continue;
            }
            if ch == ')' {
                depth = (depth - 1).max(0);
                cur.push(ch);
                i += 1;
                continue;
            }
            if depth == 0 && is_css_ws(ch) {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
                i += 1;
                continue;
            }
            cur.push(ch);
            i += 1;
        }
        if !cur.is_empty() {
            tokens.push(cur);
        }
        tokens
    }

    #[test]
    fn values_parse_alloc_equiv_test() {
        let splitter_inputs = [
            "",
            "   \t\n",
            "1px 2em 3% calc(10px + min(2vw, 5px))",
            "url('a,b c') \"q\\\"x\" rgb(1, 2, 3) tail",
            "a\\,b,c\\)d,'unterminated\\",
            ")))) , , , ((((",
            "é😀\u{212a} 10PX  calc(1PX + 2EM)  ",
            "\"\\\\\"",
        ];
        for &s in &splitter_inputs {
            let expected_v: Vec<String> = ref_split_value_tokens(s);
            assert_eq!(split_value_tokens(s), expected_v, "split_value_tokens {s:?}");
            assert_eq!(ValueTokenIter::new(s).collect::<Vec<_>>(), expected_v.iter().map(|x| x.as_str()).collect::<Vec<_>>());
            for sep in [',', '/', ';'] {
                let expected_t = ref_split_top_level(s, sep);
                assert_eq!(split_top_level(s, sep), expected_t, "split_top_level {s:?} {sep}");
                assert_eq!(TopLevelSplit::new(s, sep).collect::<Vec<_>>(), expected_t.iter().map(|x| x.as_str()).collect::<Vec<_>>());
            }
        }

        let ctx = LengthCtx::new(16.0, 16.0, 1280.0, 800.0).with_percent_base(200.0);
        let long_px = format!("{}px", "1".repeat(150));
        let lengths = [
            "", "  ", "0", "0PX", "12Px", ".5EM", "-2.5e1ReM", "25%", "1vw", "2VH",
            "AUTO", "None", "calc(50% - 10px)", "CALC(1PX + 2PX)", "Clamp(1px, 2vw, 5px)",
            "5in", "2CM", "3mm", "1q", "12PT", "1pc", "2vmin", "3SVMAX", "4DVI", "5dvb",
            "1ex", "2cap", "3ic", "4lh", "5RLH", "1ch", "1xyz", "1pxjunk", "foo",
            "00000000000000000000000000000000000000000000000000000000000000000000000000000000000001px",
            long_px.as_str(),
        ];
        for &l in &lengths {
            let pl = parse_length(l);
            let pm = parse_margin_length(l);
            match l.trim().to_lowercase().as_str() {
                "" => { assert!(pl.is_none()); assert!(pm.is_none()); }
                "auto" => { assert_eq!(pl.unwrap().unit, LenUnit::Auto); assert_eq!(pm.unwrap().unit, LenUnit::Auto); }
                "none" => { assert_eq!(pl.unwrap().unit, LenUnit::None); assert_eq!(pm.unwrap().unit, LenUnit::None); }
                _ => {}
            }
            let _ = resolve_px_value(l, &ctx);
            let _ = resolve_margin_px_value(l, &ctx);
            let _ = evaluate_calc(l, &ctx);
        }
        assert_eq!(parse_margin_length("1IN").unwrap().value, 96.0);
        assert_eq!(parse_margin_length("2sVmIn").unwrap().expression, "min(2vw, 2vh)");
        assert_eq!(parse_margin_length("CALC(1IN + 2EX)").unwrap().expression, "CALC(96px + 1em)");

        let cur = Some(Color { r: 0.1, g: 0.2, b: 0.3, a: 0.4 });
        let color_inputs = [
            ("ReBeccAPurPle", None),
            ("DARKKHAKI", None),
            ("darkKhaki", None),
            ("CURRENTCOLOR", cur),
            ("CurrentColor", None),
            ("#AbCdEf80", None),
            ("#f0a", None),
            ("RGB(255, 0, 128)", None),
            ("rgba(10%, 20%, 30%, 0.5)", None),
            ("RGB(1 2 3 / 50%)", None),
            ("rgba(1, 2, 3, 0.25)", None),
            ("rgb(1, 2, 3 / 0.5)", None),
            ("rgb(1 2 3 4)", None),
            ("rgb(1,2,3,0.5,9)", None),
            ("HSL(120DEG, 50%, 25%, NONE)", None),
            ("hsla(0.5turn 100% 50% / 25%)", None),
            ("HSLA(1RAD, 50%, 50%, 50%)", None),
            ("hwb(90deg 10% 20% / None)", None),
            ("OKLAB(0.5 0.1 -0.1 / NONE)", None),
            ("oklch(60% 0.15 120DEG)", None),
            ("LAB(50% 10 -10)", None),
            ("LCH(50% 30 90GRAD)", None),
            ("color(SRGB 0.1 0.2 0.3 / 0.5)", None),
            ("COLOR(SRGB-LINEAR 0.1 0.2 0.3)", None),
            ("Color(Display-P3 1 0 0 / none)", None),
            ("color-mix(in srgb, red 40%, blue 60%)", None),
            ("color-mix(in OKLCH longer hue, red, blue)", None),
            ("hsl(1, 2%,)", None),
            ("hsl(1 2% 3% /)", None),
            ("", None),
        ];
        for (input, cur_col) in color_inputs {
            let got = parse_color(input, cur_col);
            if input.eq_ignore_ascii_case("ReBeccAPurPle") {
                assert_eq!(got, parse_color("rebeccapurple", cur_col));
                assert!(got.is_some());
            }
            if input == "darkKhaki" {
                assert_eq!(got, parse_color("darkkhaki", None));
            }
            if input == "HSL(120DEG, 50%, 25%, NONE)" || input == "hwb(90deg 10% 20% / None)" || input.starts_with("Color(") || input.starts_with("COLOR(") {
                assert!(got.is_some(), "expected color for {input}");
            }
        }

        let valid_transforms = [
            "translate(10px, 20%) scale(1.5, 2) rotate(45deg)",
            "TRANSLATEX(10px) translateY(-5%) scaleX(2) scaleY(0.5)",
            "translate3d(1px, 2%, 3px) scale3d(1, 2, 3)",
            "rotate3d(0, 0, 1, 90deg) skew(10deg, 5deg) skewX(2deg) skewY(3deg)",
            "matrix(1, 0, 0, 1, 10, 20)",
            "matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)",
            "translate(calc(10px + 5%), min(2px, 4px))",
        ];
        for t in valid_transforms {
            assert!(matches!(parse_transform(t, &ctx), TransformOutcome::Ok(_)), "expected Ok transform for {t}");
        }
        let invalid_transforms = [
            "none", "", "   ", "translate()", "translate(1px, 2px, 3px)",
            "translate(1px, 2px, 3px, 4px, 5px, 6px, 7px, 8px, 9px, 10px, 11px, 12px, 13px, 14px, 15px, 16px, 17px)",
            "rotate(abc) translate(10px)", "scale(1, 2, 3)", "matrix(1,2,3)",
        ];
        for t in invalid_transforms {
            assert_eq!(parse_transform(t, &ctx), TransformOutcome::Invalid, "expected Invalid for {t}");
        }

        let shorthands = [
            "1px solid RED", "THIN Dashed currentColor", "medium groove #123456", "",
            "1px solid red blue", "1px 2px solid", "SOLID", "bogus",
        ];
        for s in shorthands {
            let b = expand_border("border", s, None);
            if s == "1px solid RED" || s == "THIN Dashed currentColor" || s == "medium groove #123456" || s == "SOLID" {
                assert!(b.is_some(), "expand_border {s} should succeed");
            } else {
                assert!(b.is_none(), "expand_border {s} should fail");
            }
            let _ = expand_text_stroke(s);
        }
        assert_eq!(expand_gap("1px 2em").unwrap().len(), 2);
        assert!(expand_gap("1px 2px 3px").is_none());
        assert_eq!(expand_trbl(&["t", "r", "b", "l"], "1px 2px 3px").unwrap()[3].1, "2px");

        let num_pcts = ["50%", "0.5", "1E2%", "calc(50% + 10px)", "MIN(1, 2)", "", "abc"];
        for s in num_pcts {
            let _ = parse_number_or_percent(s, &ctx);
        }
        assert_eq!(parse_number_or_percent("1E2%", &ctx), Some(1.0));
        assert_eq!(parse_number_or_percent("calc(1E2 + 0)", &ctx), Some(100.0));
        assert!(has_env_call("ENV( safe-area-inset-top )"));
        assert!(!has_env_call("myenv(1px)"));
        assert!(!has_env_call("envx(1px)"));
        assert!(has_env_paren("CALC(1PX + ENV(safe-area-inset-top))"));
    }
}

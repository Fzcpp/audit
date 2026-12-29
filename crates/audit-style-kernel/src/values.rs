//! CSS value parsers ported for the PoC corpus (documented subset of
//! `src/air-style/values.mjs` + `resolver.mjs` transform/transform-origin +
//! `table-style.mjs`). Every parser is fail-closed: unsupported or malformed
//! input returns `None` and the caller applies the JS cascade fallback.
//! Unsupported families are listed in `crates/audit-style-kernel/README.md`.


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

pub fn split_value_tokens(text: &str) -> Vec<String> {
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

pub fn split_top_level(text: &str, sep: char) -> Vec<String> {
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
}

impl LengthCtx {
    pub fn new(parent_font_size: f64, root_font_size: f64, viewport_w: f64, viewport_h: f64) -> Self {
        Self {
            parent_font_size,
            root_font_size,
            viewport_w,
            viewport_h,
            percent_base: None,
        }
    }

    pub fn with_percent_base(mut self, base: f64) -> Self {
        self.percent_base = Some(base);
        self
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
    let lower = text.to_lowercase();
    lower.starts_with("calc(")
        || lower.starts_with("clamp(")
        || lower.starts_with("min(")
        || lower.starts_with("max(")
}

fn parse_length_core(trimmed: &str, lower: &str) -> Option<Length> {
    if lower == "auto" {
        return Some(Length::simple(0.0, LenUnit::Auto));
    }
    if lower == "none" {
        return Some(Length::simple(0.0, LenUnit::None));
    }
    if is_math_expression(trimmed) {
        return Some(Length {
            value: 0.0,
            unit: LenUnit::Calc,
            expression: trimmed.to_string(),
        });
    }
    // LENGTH_RE: ^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z%]*)$
    let chars: Vec<char> = trimmed.chars().collect();
    let n = chars.len();
    let mut i = 0usize;
    if i < n && (chars[i] == '+' || chars[i] == '-') {
        i += 1;
    }
    let int_start = i;
    while i < n && chars[i].is_ascii_digit() {
        i += 1;
    }
    let mut had_digit = i > int_start;
    if i < n && chars[i] == '.' {
        let dot = i;
        i += 1;
        let frac_start = i;
        while i < n && chars[i].is_ascii_digit() {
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
    if i < n && (chars[i] == 'e' || chars[i] == 'E') {
        let save = i;
        i += 1;
        if i < n && (chars[i] == '+' || chars[i] == '-') {
            i += 1;
        }
        let exp_start = i;
        while i < n && chars[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            i = save;
        }
    }
    let num_end = i;
    let mut unit_end = i;
    while unit_end < n && (chars[unit_end].is_ascii_alphabetic() || chars[unit_end] == '%') {
        unit_end += 1;
    }
    if unit_end != n {
        return None;
    }
    let num_str: String = chars[..num_end].iter().collect();
    let value: f64 = num_str.parse().ok()?;
    if !value.is_finite() {
        return None;
    }
    let unit: String = chars[num_end..unit_end].iter().collect::<String>().to_lowercase();
    if unit.is_empty() {
        if value != 0.0 {
            return None;
        }
        return Some(Length::simple(0.0, LenUnit::Px));
    }
    let unit_enum = match unit.as_str() {
        "px" => LenUnit::Px,
        "em" => LenUnit::Em,
        "rem" => LenUnit::Rem,
        "ch" => LenUnit::Ch,
        "%" => LenUnit::Percent,
        "vw" => LenUnit::Vw,
        "vh" => LenUnit::Vh,
        _ => return None,
    };
    Some(Length::simple(value, unit_enum))
}

pub fn parse_length(text: &str) -> Option<Length> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_lowercase();
    parse_length_core(trimmed, &lower)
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
        let text: String = self.chars[start..self.pos].iter().collect();
        let value: f64 = text.parse().ok()?;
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
        let mut unit = String::new();
        if self.pos < self.chars.len() && self.chars[self.pos] == '%' {
            unit.push('%');
            self.pos += 1;
        } else {
            let u_start = self.pos;
            while self.pos < self.chars.len() && self.chars[self.pos].is_ascii_alphabetic() {
                self.pos += 1;
            }
            unit = self.chars[u_start..self.pos].iter().collect::<String>().to_lowercase();
        }
        match unit.as_str() {
            "" => Self::make_term(TermKind::Num, signed),
            "px" => Self::make_term(TermKind::Len, signed),
            "em" => Self::make_term(TermKind::Len, signed * self.parent_font_size),
            "rem" => Self::make_term(TermKind::Len, signed * self.root_font_size),
            "ch" => Self::make_term(TermKind::Len, signed * self.ch_base),
            "vw" => Self::make_term(TermKind::Len, percent_base_to_px(signed, self.vw_base)?),
            "vh" => Self::make_term(TermKind::Len, percent_base_to_px(signed, self.vh_base)?),
            "%" => Self::make_term(TermKind::Len, percent_base_to_px(signed, self.percent_base)?),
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
        let name: String = self.chars[name_start..self.pos].iter().collect::<String>().to_lowercase();
        if name.is_empty() || self.pos >= self.chars.len() || self.chars[self.pos] != '(' {
            return None;
        }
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

fn has_env_call(text: &str) -> bool {
    let lower = text.to_lowercase();
    let bytes = lower.as_bytes();
    let mut idx = 0usize;
    while let Some(found) = lower[idx..].find("env") {
        let abs = idx + found;
        let before_ok = abs == 0 || {
            let b = bytes[abs - 1];
            !(b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        };
        let mut j = abs + 3;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if before_ok && j < bytes.len() && bytes[j] == b'(' {
            return true;
        }
        idx = abs + 1;
        if idx >= lower.len() {
            break;
        }
    }
    false
}

pub fn evaluate_calc(text: &str, ctx: &LengthCtx) -> Option<CalcResult> {
    if has_env_call(text) {
        // env()/safe-area resolution is out of the PoC slice (documented).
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
    let percent_base = match ctx.percent_base {
        Some(v) if v.is_finite() => v,
        _ => vw_base,
    };
    let ch_base = parent_font_size * 0.5;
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

pub fn resolve_length(len: &Length, ctx: &LengthCtx) -> Option<f64> {
    if len.unit == LenUnit::Calc && has_env_call(&len.expression) {
        return None;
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
        LenUnit::Ch => finite_or_none(len_value * (parent_font_size * 0.5)),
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
            };
            let res = evaluate_calc(&len.expression, &calc_ctx)?;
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
        return None;
    }
    let len = parse_length(raw)?;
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
    let lower = s.to_lowercase();
    if lower.starts_with("calc(")
        || lower.starts_with("clamp(")
        || lower.starts_with("min(")
        || lower.starts_with("max(")
    {
        let res = evaluate_calc(s, ctx)?;
        return if !res.is_length && res.value.is_finite() {
            Some(res.value)
        } else {
            None
        };
    }
    if let Some(prefix) = lower.strip_suffix('%') {
        let n = js_parse_float(prefix);
        return if n.is_finite() { Some(n / 100.0) } else { None };
    }
    if !is_number_token(&lower) {
        return None;
    }
    let n: f64 = lower.parse().ok()?;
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
        "transparent" => [0, 0, 0, 0],
        "black" => [0, 0, 0, 1],
        "white" => [255, 255, 255, 1],
        "red" => [255, 0, 0, 1],
        "green" => [0, 128, 0, 1],
        "lime" => [0, 255, 0, 1],
        "blue" => [0, 0, 255, 1],
        "yellow" => [255, 255, 0, 1],
        "cyan" | "aqua" => [0, 255, 255, 1],
        "magenta" | "fuchsia" => [255, 0, 255, 1],
        "gray" | "grey" => [128, 128, 128, 1],
        "silver" => [192, 192, 192, 1],
        "maroon" => [128, 0, 0, 1],
        "olive" => [128, 128, 0, 1],
        "teal" => [0, 128, 128, 1],
        "navy" => [0, 0, 128, 1],
        "purple" => [128, 0, 128, 1],
        "orange" => [255, 165, 0, 1],
        "gold" => [255, 215, 0, 1],
        "pink" => [255, 192, 203, 1],
        "brown" => [165, 42, 42, 1],
        "indigo" => [75, 0, 130, 1],
        "violet" => [238, 130, 238, 1],
        "coral" => [255, 127, 80, 1],
        "tomato" => [255, 99, 71, 1],
        "crimson" => [220, 20, 60, 1],
        "darkgray" | "darkgrey" => [169, 169, 169, 1],
        "lightgray" | "lightgrey" => [211, 211, 211, 1],
        "dimgray" => [105, 105, 105, 1],
        "whitesmoke" => [245, 245, 245, 1],
        "beige" => [245, 245, 220, 1],
        "ivory" => [255, 255, 240, 1],
        "khaki" => [240, 230, 140, 1],
        "skyblue" => [135, 206, 235, 1],
        "steelblue" => [70, 130, 180, 1],
        "slategray" => [112, 128, 144, 1],
        "midnightblue" => [25, 25, 112, 1],
        "darkblue" => [0, 0, 139, 1],
        "darkgreen" => [0, 100, 0, 1],
        "darkred" => [139, 0, 0, 1],
        "darkorange" => [255, 140, 0, 1],
        "rebeccapurple" => [102, 51, 153, 1],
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
    let lower = text.to_lowercase();
    let prefix = if lower.starts_with("rgba(") {
        5
    } else if lower.starts_with("rgb(") {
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
    let mut parts: Vec<String>;
    let mut alpha = alpha_part.map(|s| s.to_string());
    if rgb_part.contains(',') {
        parts = rgb_part.split(',').map(|p| trim_ws(p).to_string()).collect();
        if parts.len() == 4 && alpha.is_none() {
            alpha = parts.pop();
        }
    } else {
        parts = split_value_tokens(rgb_part);
    }
    if parts.len() != 3 {
        return None;
    }
    let r = parse_channel(&parts[0])?;
    let g = parse_channel(&parts[1])?;
    let b = parse_channel(&parts[2])?;
    let a = match alpha {
        Some(token) => parse_alpha(&token)?,
        None => 1.0,
    };
    Some(rgba(r, g, b, a))
}

/// Supported color subset: `#rgb/#rgba/#rrggbb/#rrggbbaa`, `rgb()/rgba()`
/// (comma and space syntax, slash alpha, percent channels), named table from
/// `values.mjs` (list copied verbatim), and `currentcolor`. Other color
/// spaces/functions (hsl/hwb/lab/oklab/color()/color-mix()) return None.
pub fn parse_color(text: &str, current: Option<Color>) -> Option<Color> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_lowercase();
    if lower == "currentcolor" {
        let cur = current?;
        return Some(rgba(cur.r, cur.g, cur.b, cur.a));
    }
    if trimmed.starts_with('#') {
        return parse_hex_color(trimmed);
    }
    if lower.starts_with("rgb(") || lower.starts_with("rgba(") {
        return parse_functional_rgb(trimmed);
    }
    if let Some(rgba_bytes) = named_color(&lower) {
        return Some(rgba(
            rgba_bytes[0] as f64 / 255.0,
            rgba_bytes[1] as f64 / 255.0,
            rgba_bytes[2] as f64 / 255.0,
            rgba_bytes[3] as f64,
        ));
    }
    None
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
    )
}

pub fn shorthand_longhands(prop: &str) -> Vec<&'static str> {
    match prop {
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
        "overflow" => vec!["overflow-x", "overflow-y"],
        "text-stroke" => vec!["text-stroke-width", "text-stroke-color"],
        _ => Vec::new(),
    }
}

fn expand_trbl(keys: &[&'static str], value: &str) -> Option<Vec<(String, String)>> {
    let tokens = split_value_tokens(value);
    if tokens.is_empty() || tokens.len() > 4 {
        return None;
    }
    if tokens.iter().any(|t| t.contains('/')) {
        return None;
    }
    let (t, r, b, l) = match tokens.len() {
        1 => (&tokens[0], &tokens[0], &tokens[0], &tokens[0]),
        2 => (&tokens[0], &tokens[1], &tokens[0], &tokens[1]),
        3 => (&tokens[0], &tokens[1], &tokens[2], &tokens[1]),
        _ => (&tokens[0], &tokens[1], &tokens[2], &tokens[3]),
    };
    Some(vec![
        (keys[0].to_string(), t.clone()),
        (keys[1].to_string(), r.clone()),
        (keys[2].to_string(), b.clone()),
        (keys[3].to_string(), l.clone()),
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
    let low = trimmed.to_lowercase();
    if low == "auto" {
        return Some(FlexBasis::Auto);
    }
    if low == "content" {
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
    let lower = trim_ws(value).to_lowercase();
    if lower == "none" {
        return Some(vec![
            ("flex-grow".into(), "0".into()),
            ("flex-shrink".into(), "0".into()),
            ("flex-basis".into(), "auto".into()),
        ]);
    }
    if lower == "auto" {
        return Some(vec![
            ("flex-grow".into(), "1".into()),
            ("flex-shrink".into(), "1".into()),
            ("flex-basis".into(), "auto".into()),
        ]);
    }
    if lower == "initial" {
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
    let tokens = split_value_tokens(value);
    if tokens.is_empty() || tokens.len() > 2 {
        return None;
    }
    Some(vec![
        ("row-gap".to_string(), tokens[0].clone()),
        (
            "column-gap".to_string(),
            if tokens.len() == 2 { tokens[1].clone() } else { tokens[0].clone() },
        ),
    ])
}

fn expand_border(prop: &str, value: &str, current: Option<Color>) -> Option<Vec<(String, String)>> {
    let tokens = split_value_tokens(value);
    if tokens.is_empty() || tokens.len() > 3 {
        return None;
    }
    let mut width = "medium".to_string();
    let mut style = "none".to_string();
    let mut color = "currentcolor".to_string();
    let mut has_width = false;
    let mut has_style = false;
    let mut has_color = false;
    for tok in &tokens {
        let low = tok.to_lowercase();
        if matches!(low.as_str(), "none" | "hidden" | "solid" | "dashed" | "dotted" | "double" | "groove" | "ridge" | "inset" | "outset") {
            if has_style {
                return None;
            }
            style = tok.clone();
            has_style = true;
            continue;
        }
        if matches!(low.as_str(), "thin" | "medium" | "thick") {
            if has_width {
                return None;
            }
            width = tok.clone();
            has_width = true;
            continue;
        }
        let len = parse_length(tok);
        if let Some(l) = len {
            if l.unit != LenUnit::Auto && l.unit != LenUnit::None {
                if has_width {
                    return None;
                }
                width = tok.clone();
                has_width = true;
                continue;
            }
        }
        if low == "currentcolor" || parse_color(tok, current).is_some() {
            if has_color {
                return None;
            }
            color = tok.clone();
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
        out.push((format!("border-{side}-width"), width.clone()));
        out.push((format!("border-{side}-style"), style.clone()));
        out.push((format!("border-{side}-color"), color.clone()));
    }
    Some(out)
}

fn expand_text_stroke(value: &str) -> Option<Vec<(String, String)>> {
    let tokens = split_value_tokens(value);
    if tokens.is_empty() || tokens.len() > 2 {
        return None;
    }
    let mut width: Option<String> = None;
    let mut color: Option<String> = None;
    for tok in &tokens {
        let low = tok.to_lowercase();
        if low == "currentcolor" {
            if color.is_some() {
                return None;
            }
            color = Some(tok.clone());
            continue;
        }
        if parse_color(tok, None).is_some() {
            if color.is_some() {
                return None;
            }
            color = Some(tok.clone());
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
        width = Some(tok.clone());
    }
    if width.is_none() && color.is_none() {
        return None;
    }
    Some(vec![
        (
            "text-stroke-width".to_string(),
            width.unwrap_or_else(|| "0".to_string()),
        ),
        (
            "text-stroke-color".to_string(),
            color.unwrap_or_else(|| "currentcolor".to_string()),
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
        _ => None,
    }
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
    };
    evaluate_calc(expression, &ctx).is_some()
}

/// Conservative "provably negative in every non-negative base" probe used by
/// the PoC in place of the JS interval analysis: evaluate at zero bases.
pub fn check_math_provably_negative(expression: &str) -> bool {
    let ctx = LengthCtx {
        parent_font_size: 0.0,
        root_font_size: 0.0,
        viewport_w: 0.0,
        viewport_h: 0.0,
        percent_base: Some(0.0),
    };
    match evaluate_calc(expression, &ctx) {
        Some(res) => res.value < 0.0,
        None => true,
    }
}

// ---------------------------------------------------------------------------
// Angles / transforms
// ---------------------------------------------------------------------------

pub fn parse_angle_degrees(text: &str) -> Option<f64> {
    let s = trim_ws(text).to_lowercase();
    let (num_str, unit) = if let Some(p) = s.strip_suffix("deg") {
        (p, "deg")
    } else if let Some(p) = s.strip_suffix("rad") {
        (p, "rad")
    } else if let Some(p) = s.strip_suffix("grad") {
        (p, "grad")
    } else if let Some(p) = s.strip_suffix("turn") {
        (p, "turn")
    } else {
        return None;
    };
    if !is_number_token(num_str) {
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
    /// `rotate`/`skew` family is supported by JS but out of the PoC slice.
    Unsupported,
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

fn parse_transform_length(raw: &str, parent_font_size: f64, root_font_size: f64, viewport_w: f64, viewport_h: f64, percent_base: f64) -> Option<f64> {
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
        &LengthCtx::new(parent_font_size, root_font_size, viewport_w, viewport_h).with_percent_base(percent_base),
    )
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
    let lower = s.to_lowercase();
    if lower.starts_with("calc(") || lower.starts_with("clamp(") || lower.starts_with("min(") || lower.starts_with("max(") {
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
            let name: String = chars[name_start..i].iter().collect::<String>().to_lowercase();
            let inside = stack.last().copied().unwrap_or(false);
            stack.push(inside || name == "min" || name == "max" || name == "clamp");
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

fn parse_transform_translate_parts(raw: &str, parent_font_size: f64, root_font_size: f64, viewport_w: f64, viewport_h: f64) -> Option<(f64, f64)> {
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
            &LengthCtx::new(parent_font_size, root_font_size, viewport_w, viewport_h).with_percent_base(percent_base),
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

fn split_transform_args(args_raw: &str) -> Vec<String> {
    split_top_level(args_raw, ',')
        .into_iter()
        .map(|a| trim_ws(&a).to_string())
        .filter(|a| !a.is_empty())
        .collect()
}

/// Transform parser for the PoC slice: translate/translateX/Y/3d, scale/
/// scaleX/Y/3d, matrix, matrix3d. rotate/skew family returns Unsupported.
pub fn parse_transform(text: &str) -> TransformOutcome {
    let s = trim_ws(text);
    if s.is_empty() {
        return TransformOutcome::Invalid;
    }
    if s.to_lowercase() == "none" {
        return TransformOutcome::Invalid;
    }
    let vp_w = 0.0;
    let vp_h = 0.0;
    let parent_font_size = 16.0;
    let root_font_size = 16.0;
    let math_ctx = LengthCtx::new(parent_font_size, root_font_size, vp_w, vp_h);
    let mut combined = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    let mut pct_w = [0.0f64, 0.0];
    let mut pct_h = [0.0f64, 0.0];
    let mut has_percent = false;
    let chars: Vec<char> = s.chars().collect();
    let mut pos = 0usize;
    let mut consumed = 0usize;
    while pos < chars.len() {
        while pos < chars.len() && (chars[pos].is_whitespace() || chars[pos] == ',') {
            pos += 1;
        }
        if pos >= chars.len() {
            break;
        }
        // function name: [a-zA-Z][a-zA-Z0-9]* followed by '('
        if !chars[pos].is_ascii_alphabetic() {
            return TransformOutcome::Invalid;
        }
        let name_start = pos;
        pos += 1;
        while pos < chars.len() && chars[pos].is_ascii_alphanumeric() {
            pos += 1;
        }
        let fn_name: String = chars[name_start..pos].iter().collect::<String>().to_lowercase();
        if pos >= chars.len() || chars[pos] != '(' {
            return TransformOutcome::Invalid;
        }
        let open = pos + 1;
        let mut depth = 1i32;
        let mut i = open;
        while i < chars.len() && depth > 0 {
            if chars[i] == '(' {
                depth += 1;
            } else if chars[i] == ')' {
                depth -= 1;
            }
            i += 1;
        }
        if depth != 0 {
            return TransformOutcome::Invalid;
        }
        let args_raw: String = chars[open..i - 1].iter().collect();
        pos = i;
        consumed += 1;
        let args = split_transform_args(&args_raw);
        let m: [f64; 6];
        match fn_name.as_str() {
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
                    if parse_transform_length(&args[0], parent_font_size, root_font_size, vp_w, vp_h, vp_w).is_none() {
                        return TransformOutcome::Invalid;
                    }
                    m = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
                } else if fn_name == "translate3d" {
                    if parse_transform_length(&args[2], parent_font_size, root_font_size, vp_w, vp_h, vp_w).is_none() {
                        return TransformOutcome::Invalid;
                    }
                    let tx = match parse_transform_translate_parts(&args[0], parent_font_size, root_font_size, vp_w, vp_h) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    let ty = match parse_transform_translate_parts(&args[1], parent_font_size, root_font_size, vp_w, vp_h) {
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
                    let tx_raw = if fn_name == "translatey" { "0".to_string() } else { args[0].clone() };
                    let ty_raw = if fn_name == "translatey" {
                        args[0].clone()
                    } else if fn_name == "translatex" {
                        "0".to_string()
                    } else if args.len() > 1 {
                        args[1].clone()
                    } else {
                        "0".to_string()
                    };
                    let tx = match parse_transform_translate_parts(&tx_raw, parent_font_size, root_font_size, vp_w, vp_h) {
                        Some(v) => v,
                        None => return TransformOutcome::Invalid,
                    };
                    let ty = match parse_transform_translate_parts(&ty_raw, parent_font_size, root_font_size, vp_w, vp_h) {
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
                    let sx_raw = if fn_name == "scaley" { "1".to_string() } else { args[0].clone() };
                    let sy_raw = if fn_name == "scalex" {
                        "1".to_string()
                    } else if args.len() > 1 {
                        args[1].clone()
                    } else {
                        args[0].clone()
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
            "rotate" | "rotatez" | "rotatex" | "rotatey" | "rotate3d" | "skew" | "skewx" | "skewy" => {
                return TransformOutcome::Unsupported;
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
            // Spaced calc operators are required by the JS parser.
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
                        let prev = if i > 0 { Some(chars[i - 1]) } else { None };
                        let next = if i + 1 < chars.len() { Some(chars[i + 1]) } else { None };
                        if prev == Some('(') || prev == Some(',') {
                            continue;
                        }
                        if ch == '-' {
                            continue;
                        }
                        if !matches!(prev, Some(' ')) || !matches!(next, Some(' ')) {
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

#[derive(Debug, Clone, PartialEq)]
pub struct LinearGradient {
    pub repeating: bool,
    pub angle: Option<f64>,
    pub stops: Vec<GradientStop>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BgImageLayer {
    Gradient(LinearGradient),
    Url(String),
}

fn is_gradient_function_start(part: &str) -> bool {
    let lower = part.to_lowercase();
    let prefix_trimmed = if lower.starts_with("-webkit-") || lower.starts_with("-moz-") || lower.starts_with("-ms-") {
        match lower.find('-') {
            Some(i) => &lower[i + 1..],
            None => &lower[..],
        }
    } else {
        &lower[..]
    };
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

fn parse_gradient_function(text: &str, current: Option<Color>) -> Option<GradientValue> {
    let s = trim_ws(text);
    let lower = s.to_lowercase();
    let open = s.find('(')?;
    if !s.ends_with(')') {
        return None;
    }
    let mut name = lower[..open].to_string();
    if name.starts_with("-webkit-") || name.starts_with("-moz-") || name.starts_with("-ms-") {
        name = name[name.find('-').unwrap() + 1..].to_string();
    }
    let repeating = name.starts_with("repeating-");
    if repeating {
        name = name["repeating-".len()..].to_string();
    }
    let is_linear = name == "linear-gradient";
    let is_radial = name == "radial-gradient";
    let is_conic = name == "conic-gradient";
    if !is_linear && !is_radial && !is_conic {
        return None;
    }
    if !is_linear {
        // radial/conic gradients are outside the PoC slice (typed error).
        return None;
    }
    let inner = trim_ws(&s[open + 1..s.len() - 1]);
    if inner.is_empty() {
        return None;
    }
    let fallback = current.unwrap_or(Color::BLACK);
    let parts = split_top_level(inner, ',');
    let mut angle: Option<f64> = None;
    let mut stop_start = 0usize;
    let first = trim_ws(&parts[0]);
    if let Some(deg) = parse_angle_degrees(first) {
        angle = Some(deg);
        stop_start = 1;
    } else if let Some(dir) = parse_direction_degrees(first) {
        angle = Some(dir);
        stop_start = 1;
    }
    let mut stops: Vec<GradientStop> = Vec::new();
    for part in parts.iter().skip(stop_start) {
        let tokens = split_value_tokens(trim_ws(part));
        if tokens.is_empty() {
            return None;
        }
        let mut color: Option<Color> = None;
        let mut positions: Vec<GradientStopPosition> = Vec::new();
        for tok in &tokens {
            let low = tok.to_lowercase();
            let c = if low == "currentcolor" {
                Some(fallback)
            } else {
                parse_color(tok, Some(fallback))
            };
            if let Some(col) = c {
                if color.is_some() {
                    return None;
                }
                color = Some(col);
                continue;
            }
            let pos = gradient_position_token(tok, false)?;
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
    Some(GradientValue::Linear(LinearGradient {
        repeating,
        angle,
        stops,
    }))
}

#[derive(Debug, Clone, PartialEq)]
pub enum GradientValue {
    Linear(LinearGradient),
}

pub fn parse_gradient(text: &str, current: Option<Color>) -> Option<GradientValue> {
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
            match parse_gradient(part, current)? {
                GradientValue::Linear(g) => layers.push(BgImageLayer::Gradient(g)),
            }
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

/// True when `text` uses a CSS color function outside the supported subset
/// (`hsl()/hsla()/hwb()/lab()/lch()/oklab()/oklch()/color()/color-mix()`).
/// The JS resolver supports these families, so the kernel reports a typed
/// `NODE_ERR_UNSUPPORTED` row error instead of silently dropping the value.
pub fn has_unsupported_color_function(text: &str) -> bool {
    const NAMES: &[&str] = &[
        "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color", "color-mix",
    ];
    contains_function_ident(text, NAMES)
}

/// True when `text` uses a `radial-gradient()` / `conic-gradient()` family
/// function (including vendor-prefixed and `repeating-` forms).
pub fn has_unsupported_gradient_function(text: &str) -> bool {
    const NAMES: &[&str] = &[
        "radial-gradient",
        "repeating-radial-gradient",
        "conic-gradient",
        "repeating-conic-gradient",
    ];
    contains_function_ident(text, NAMES)
}

/// True when `text` contains an `env()` function token (case-insensitive,
/// identifier boundary aware, quoted strings skipped). `env()`/safe-area
/// resolution is out of the PoC slice while the JS resolver implements it, so
/// the kernel routes any non-custom declaration value containing `env()` to
/// `NODE_ERR_UNSUPPORTED` instead of silently dropping the declaration.
pub fn has_env_function(text: &str) -> bool {
    const NAMES: &[&str] = &["env"];
    contains_function_ident(text, NAMES)
}

/// True when `text` is a 3/4-value CSS `<position>` (`object-position`), e.g.
/// `left 10px top` or `left 10px top 20px`. The JS resolver rejects >2-token
/// object-position (falling back to 50% 50%) but still emits a box-extras row
/// for the declaration; the kernel fails closed with `NODE_ERR_UNSUPPORTED`.
pub fn is_unsupported_object_position(text: &str) -> bool {
    let tokens = split_value_tokens(trim_ws(text));
    if tokens.len() < 3 || tokens.len() > 4 {
        return false;
    }
    tokens
        .iter()
        .all(|t| classify_bg_position_token(t, true).is_some())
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
    parse_length(tok)
}

fn resolve_filter_length(len: &Length, ctx: &LengthCtx, allow_negative: bool) -> Option<f64> {
    let px = match len.unit {
        LenUnit::Px => len.value,
        LenUnit::Rem | LenUnit::Em | LenUnit::Ch => resolve_length(len, ctx)?,
        LenUnit::Calc => {
            let expr_low = len.expression.to_lowercase();
            if expr_low.contains("vw") || expr_low.contains("vh") || expr_low.contains("env(") {
                return None;
            }
            resolve_length(len, ctx)?
        }
        LenUnit::Vw | LenUnit::Vh | LenUnit::Percent => return None,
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
                    let px = resolve_filter_length(&len, ctx, allow_negative)?;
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
                    radius = resolve_filter_length(&len, ctx, false)?;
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
                            if let Some(res) = evaluate_calc(&args[0], ctx) {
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
                            parsed = evaluate_calc(tok, ctx)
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

/// Resolver `parseFontSize` keywords and `resolveFontSize`.
pub fn resolve_font_size(raw: &str, parent_font_size: f64, root_font_size: f64, viewport_w: f64, viewport_h: f64) -> Option<f64> {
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
        &LengthCtx::new(parent_font_size, root_font_size, viewport_w, viewport_h).with_percent_base(parent_font_size),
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

pub fn resolve_line_height(raw: &str, font_size: f64, parent_font_size: f64, root_font_size: f64, viewport_w: f64, viewport_h: f64) -> Option<f64> {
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
            &LengthCtx::new(parent_font_size, root_font_size, viewport_w, viewport_h).with_percent_base(font_size),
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
        &LengthCtx::new(parent_font_size, root_font_size, viewport_w, viewport_h).with_percent_base(font_size),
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
        assert!(parse_color("hsl(0, 100%, 50%)", None).is_none());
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
        match g {
            GradientValue::Linear(lin) => {
                assert_eq!(lin.angle, Some(90.0));
                assert_eq!(lin.stops.len(), 2);
                assert_eq!(lin.stops[0].position, Some(0.0));
            }
        }
        assert!(parse_gradient("radial-gradient(circle, red, blue)", None).is_none());
        match parse_transform("translate(10px, 20px) scale(1.5)") {
            TransformOutcome::Ok(t) => {
                assert_eq!(t.matrix[4], 10.0);
                assert_eq!(t.matrix[5], 20.0);
                assert_eq!(t.matrix[0], 1.5);
                assert_eq!(t.matrix[3], 1.5);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(parse_transform("rotate(30deg)"), TransformOutcome::Unsupported);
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
    fn unsupported_function_detectors() {
        assert!(has_unsupported_color_function("hsl(120 100% 50%)"));
        assert!(has_unsupported_color_function("HSLA(0, 100%, 50%, .5)"));
        assert!(has_unsupported_color_function("color-mix(in srgb, red 50%, blue)"));
        assert!(has_unsupported_color_function("linear-gradient(90deg, hsl(0 100% 50%), blue)"));
        assert!(has_unsupported_color_function("color(display-p3 1 0 0)"));
        assert!(!has_unsupported_color_function("#112233"));
        assert!(!has_unsupported_color_function("rgb(1 2 3 / 50%)"));
        assert!(!has_unsupported_color_function("rgba(1, 2, 3, 0.5)"));
        assert!(!has_unsupported_color_function("currentcolor"));
        assert!(!has_unsupported_color_function("url(\"color(1).png\")"));
        assert!(has_unsupported_gradient_function("radial-gradient(circle, #ff0000, #0000ff)"));
        assert!(has_unsupported_gradient_function("-webkit-repeating-conic-gradient(red, blue)"));
        assert!(!has_unsupported_gradient_function("linear-gradient(90deg, red, blue)"));
        assert!(is_unsupported_object_position("left 10px top"));
        assert!(is_unsupported_object_position("left 10px top 20px"));
        assert!(!is_unsupported_object_position("25% 75%"));
        assert!(!is_unsupported_object_position("left 10px"));
        assert!(!is_unsupported_object_position("bogus bogus bogus"));
        assert!(has_env_function("env(safe-area-inset-left)"));
        assert!(has_env_function("calc(10px + ENV(safe-area-inset-left))"));
        assert!(has_env_function("blur(env(unknown-var, 12px))"));
        assert!(has_env_function("translateX(calc(5px + env(safe-area-inset-left)))"));
        assert!(!has_env_function("url(\"env(icon).png\")"));
        assert!(!has_env_function("environment"));
        assert!(!has_env_function("myenv(x)"));
        assert!(!has_env_function("10px"));
    }

}

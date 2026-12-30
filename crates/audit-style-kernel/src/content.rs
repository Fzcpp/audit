//! CSS `content` / counter support (M252): JS-parity parsing of `content`
//! declaration values (`parseCssContent` in `src/air-style/values.mjs`) and
//! `counter-reset` / `counter-set` / `counter-increment` lists
//! (`parseCounterList` in `src/air-style/resolver.mjs`), counter-stack
//! resolution along ancestors/siblings (`_resolveCounterText` +
//! `resolveCounterContentText` in `src/air-style/resolver.mjs`) and the
//! `SCT1` content-table wire format emitted under the default-off
//! `content-info` cargo feature.
//!
//! The parser and counter list validators always run: they gate the cascade
//! exactly like JS `isValidSideTableValue` drops malformed `content` /
//! `counter-*` declarations. The resolved content rows and the `SCT1` stream
//! are only built/emitted under `cfg(feature = "content-info")` so the
//! default (15 `air_style_*` / 18 wasm exports) and `abi-v3` (17 / 20)
//! export surfaces stay frozen.
//!
//! Semantics mirrored from JS:
//!   - `parse_css_content`: `none` / `normal` keywords, adjacent CSS string
//!     literals with CSS escapes (up to 6 hex digits + one trailing CSS
//!     whitespace, line continuations, escaped quotes/backslashes, U+FFFD
//!     for NUL / out-of-range / surrogate code points), and the unsupported
//!     component names `attr()`, `counter()`, `counters()`, `url()`,
//!     `open-quote`, `close-quote`, `no-open-quote`, `no-close-quote`
//!     (unique, first-encounter order). Anything else fails closed (`None`),
//!     matching the JS cascade dropping the declaration.
//!   - `parse_counter_list`: `none` -> empty op list; CSS-wide keywords
//!     (`initial` / `inherit` / `unset` / `revert` / `revert-layer`) -> `None`;
//!     `<name> <integer>?` pairs with JS `Number` integer validation
//!     (non-finite / non-integer values reject the whole declaration).
//!     Defaults: `counter-reset` / `counter-set` value 0, `counter-increment`
//!     value 1; the default pushed onto an empty stack is `def[0]` (0 for
//!     reset/set, 1 for increment), matching the JS `applyOps` closure.
//!   - counter resolution walks the origin element's ancestor path from the
//!     topmost element ancestor down to the origin in document DFS order,
//!     applying each visited element's ops followed (for every visited
//!     element except the origin itself) by that element's pseudo entry of
//!     the same normalized pseudo name. This mirrors JS `_resolveCounterText`
//!     exactly, including the JS behavior that the origin's own pseudo ops
//!     are not applied. Counter stacks are per-name `Vec<f64>` instances:
//!     `counter-reset` pushes a new instance, `counter-set` / `counter-increment`
//!     create a default instance when the stack is empty and mutate the top.
//!     `counter(name)` formats the top value; `counters(name, sep, style?)`
//!     joins every instance in push order with the CSS-string separator.
//!     Missing counters mark the resolution failed -> the original
//!     `unsupported` ContentInfo is returned (JS parity, no fabricated 0).
//!   - `formatCounterValue`: `decimal`, `decimal-leading-zero`,
//!     `lower-roman` / `upper-roman` (1..=3999, otherwise `String(v)`),
//!     `lower-latin` / `upper-latin` / `lower-alpha` / `upper-alpha`; JS
//!     `Number#toString` integer formatting (fixed decimal below 1e21,
//!     exponent form with `e+` at/above 1e21).

use std::collections::{BTreeMap, HashMap};
#[cfg(feature = "content-info")]
use std::collections::HashSet;

#[cfg(feature = "content-info")]
use crate::cascade::ComputedEntry;
#[cfg(feature = "content-info")]
use crate::tree::Tree;
use crate::values::is_css_ws;

/// `SCT1` content-table magic (`b"SCT1"`).
pub const SCT1_MAGIC: [u8; 4] = *b"SCT1";
/// `SCT1` wire version.
pub const SCT1_VERSION: u32 = 1;
/// Fixed `SCT1` header size in bytes.
pub const SCT1_HEADER_BYTES: usize = 24;
/// Fixed `SCT1` row record size in bytes.
pub const SCT1_ROW_BYTES: usize = 16;
/// Header flags known to this version (reserved; must be 0).
pub const SCT1_FLAGS_KNOWN: u32 = 0;

/// Row kind: no content declaration (JS `contentInfo === null`).
pub const CONTENT_KIND_ABSENT: u32 = 0;
/// Row kind: `string` (parsed string literals, possibly counter-resolved).
pub const CONTENT_KIND_STRING: u32 = 1;
/// Row kind: `none` keyword.
pub const CONTENT_KIND_NONE: u32 = 2;
/// Row kind: `normal` keyword.
pub const CONTENT_KIND_NORMAL: u32 = 3;
/// Row kind: `unsupported` (attr / url / quote keywords / unresolved counter).
pub const CONTENT_KIND_UNSUPPORTED: u32 = 4;

/// Unsupported-name nibble codes for the offset-12 `unsupported_codes` word
/// (4 bits each, first encountered in the lowest nibble, `0` terminates).
pub const CONTENT_CODE_ATTR: u32 = 1;
pub const CONTENT_CODE_COUNTER: u32 = 2;
pub const CONTENT_CODE_COUNTERS: u32 = 3;
pub const CONTENT_CODE_URL: u32 = 4;
pub const CONTENT_CODE_OPEN_QUOTE: u32 = 5;
pub const CONTENT_CODE_CLOSE_QUOTE: u32 = 6;
pub const CONTENT_CODE_NO_OPEN_QUOTE: u32 = 7;
pub const CONTENT_CODE_NO_CLOSE_QUOTE: u32 = 8;

/// Maximum unsupported names encoded in one row's `unsupported_codes` word.
pub const SCT1_MAX_UNSUPPORTED_CODES: usize = 8;

const CONTENT_UNSUPPORTED_FUNCTIONS: [&str; 4] = ["attr", "counter", "counters", "url"];
const CONTENT_QUOTE_KEYWORDS: [&str; 4] =
    ["open-quote", "close-quote", "no-open-quote", "no-close-quote"];
#[cfg(any(feature = "content-info", test))]
const COUNTER_STYLES: [&str; 8] = [
    "decimal",
    "decimal-leading-zero",
    "lower-roman",
    "upper-roman",
    "lower-latin",
    "upper-latin",
    "lower-alpha",
    "upper-alpha",
];

/// ECMAScript whitespace + line terminator set (JS `\s` / `String#trim`).
pub fn is_js_ws(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{000B}' | '\u{000C}' | '\r' | ' '
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_ws)
}

fn is_hex_digit(c: char) -> bool {
    c.is_ascii_hexdigit()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentKind {
    String,
    None,
    Normal,
    Unsupported,
}

impl ContentKind {
    pub const fn code(self) -> u32 {
        match self {
            ContentKind::String => CONTENT_KIND_STRING,
            ContentKind::None => CONTENT_KIND_NONE,
            ContentKind::Normal => CONTENT_KIND_NORMAL,
            ContentKind::Unsupported => CONTENT_KIND_UNSUPPORTED,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            ContentKind::String => "string",
            ContentKind::None => "none",
            ContentKind::Normal => "normal",
            ContentKind::Unsupported => "unsupported",
        }
    }
}

/// ContentInfo-equivalent record (`src/air-style/resolver.mjs`
/// `getPseudoContent` / entry `contentInfo` shape).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentInfo {
    pub kind: ContentKind,
    pub raw: String,
    pub text: String,
    pub unsupported: Vec<String>,
}

impl ContentInfo {
    fn keyword(kind: ContentKind, raw: &str) -> Self {
        Self { kind, raw: raw.to_string(), text: String::new(), unsupported: Vec::new() }
    }
}

/// One `counter-reset` / `counter-set` / `counter-increment` operation.
#[derive(Debug, Clone, PartialEq)]
pub struct CounterOp {
    pub name: String,
    /// Explicit or default integer increment value (stored as `f64` to match
    /// JS `Number` arithmetic and formatting).
    pub value: f64,
    /// `def[0]` pushed onto an empty stack: 0 for reset/set, 1 for increment.
    pub default_value: f64,
}

/// Decode one CSS string literal (`"..."` / `'...'`) starting at `start`
/// (the opening quote). Returns `(decoded_text, index_after_closing_quote)`
/// or `None` for an unterminated literal / unescaped newline (CSS bad-string).
fn decode_css_string_literal(chars: &[char], start: usize) -> Option<(String, usize)> {
    let quote = *chars.get(start)?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let mut i = start + 1;
    let mut out = String::new();
    while i < chars.len() {
        let ch = chars[i];
        if ch == quote {
            return Some((out, i + 1));
        }
        if ch == '\\' {
            if i + 1 >= chars.len() {
                return None;
            }
            let next = chars[i + 1];
            if next == '\n' || next == '\x0c' {
                i += 2;
                continue;
            }
            if next == '\r' {
                i += if chars.get(i + 2) == Some(&'\n') { 3 } else { 2 };
                continue;
            }
            if is_hex_digit(next) {
                let mut j = i + 1;
                let mut hex = String::new();
                while j < chars.len() && hex.len() < 6 && is_hex_digit(chars[j]) {
                    hex.push(chars[j]);
                    j += 1;
                }
                if j < chars.len() && is_css_ws(chars[j]) {
                    if chars[j] == '\r' && chars.get(j + 1) == Some(&'\n') {
                        j += 2;
                    } else {
                        j += 1;
                    }
                }
                let code = u32::from_str_radix(&hex, 16).unwrap_or(0);
                let c = if code == 0 || code > 0x10ffff || (0xd800..=0xdfff).contains(&code) {
                    '\u{fffd}'
                } else {
                    char::from_u32(code).unwrap_or('\u{fffd}')
                };
                out.push(c);
                i = j;
                continue;
            }
            out.push(next);
            i += 2;
            continue;
        }
        if ch == '\n' || ch == '\r' || ch == '\x0c' {
            return None;
        }
        out.push(ch);
        i += 1;
    }
    None
}

/// Port of JS `parseCssContent` (`src/air-style/values.mjs`). Returns `None`
/// fail-closed for malformed values (the cascade then drops the declaration,
/// matching JS `isValidSideTableValue`).
pub fn parse_css_content(text: &str) -> Option<ContentInfo> {
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_lowercase();
    if lower == "none" {
        return Some(ContentInfo::keyword(ContentKind::None, trimmed));
    }
    if lower == "normal" {
        return Some(ContentInfo::keyword(ContentKind::Normal, trimmed));
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let mut unsupported: Vec<String> = Vec::new();
    let mut decoded = String::new();
    let mut saw_component = false;
    let mut i = 0usize;
    while i < chars.len() {
        while i < chars.len() && is_css_ws(chars[i]) {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let (literal, end) = decode_css_string_literal(&chars, i)?;
            saw_component = true;
            decoded.push_str(&literal);
            i = end;
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' || ch == '-' {
            let mut j = i + 1;
            while j < chars.len()
                && (chars[j].is_ascii_alphanumeric() || chars[j] == '_' || chars[j] == '-')
            {
                j += 1;
            }
            let name: String = chars[i..j]
                .iter()
                .collect::<String>()
                .to_ascii_lowercase();
            if j < chars.len() && chars[j] == '(' {
                let mut depth: i32 = 0;
                let mut k = j;
                while k < chars.len() {
                    let c = chars[k];
                    if c == '"' || c == '\'' {
                        let (_, end) = decode_css_string_literal(&chars, k)?;
                        k = end;
                        continue;
                    }
                    if c == '\\' {
                        k += 2;
                        continue;
                    }
                    if c == '(' {
                        depth += 1;
                    } else if c == ')' {
                        depth -= 1;
                        if depth == 0 {
                            k += 1;
                            break;
                        }
                    }
                    k += 1;
                }
                if depth != 0 {
                    return None;
                }
                if !CONTENT_UNSUPPORTED_FUNCTIONS.contains(&name.as_str()) {
                    return None;
                }
                saw_component = true;
                if !unsupported.contains(&name) {
                    unsupported.push(name);
                }
                i = k;
                continue;
            }
            if !CONTENT_QUOTE_KEYWORDS.contains(&name.as_str()) {
                return None;
            }
            saw_component = true;
            if !unsupported.contains(&name) {
                unsupported.push(name);
            }
            i = j;
            continue;
        }
        return None;
    }
    if !saw_component {
        return None;
    }
    let raw = trimmed.to_string();
    if !unsupported.is_empty() {
        return Some(ContentInfo {
            kind: ContentKind::Unsupported,
            raw,
            text: String::new(),
            unsupported,
        });
    }
    Some(ContentInfo { kind: ContentKind::String, raw, text: decoded, unsupported: Vec::new() })
}

fn is_counter_name_token(tok: &str) -> bool {
    let mut chars = tok.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// JS number-token regex `/^[+-]?(?:\d+\.?\d*|\.\d+)$/` (no exponent).
fn is_number_token(tok: &str) -> bool {
    let bytes = tok.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut i = 0usize;
    if bytes[i] == b'+' || bytes[i] == b'-' {
        i += 1;
    }
    let mut digits_before = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
        digits_before += 1;
    }
    let mut digits_after = 0usize;
    let mut saw_dot = false;
    if i < bytes.len() && bytes[i] == b'.' {
        saw_dot = true;
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
            digits_after += 1;
        }
    }
    if i != bytes.len() {
        return false;
    }
    if saw_dot {
        digits_before > 0 || digits_after > 0
    } else {
        digits_before > 0
    }
}

fn parse_number_token(tok: &str) -> Option<f64> {
    if !is_number_token(tok) {
        return None;
    }
    let (sign, rest) = match tok.as_bytes()[0] {
        b'+' => ("", &tok[1..]),
        b'-' => ("-", &tok[1..]),
        _ => ("", tok),
    };
    let (int_part, frac_part) = match rest.find('.') {
        Some(p) => (&rest[..p], &rest[p + 1..]),
        None => (rest, ""),
    };
    let int_part = if int_part.is_empty() { "0" } else { int_part };
    let frac_part = if frac_part.is_empty() { "0" } else { frac_part };
    format!("{}{}.{}", sign, int_part, frac_part).parse::<f64>().ok()
}

/// Port of JS `parseCounterList` (`src/air-style/resolver.mjs`).
///
/// `prop` is `"counter-reset"`, `"counter-set"` or `"counter-increment"`
/// (any other spelling falls back to the increment default like JS).
pub fn parse_counter_list(raw: &str, prop: &str) -> Option<Vec<CounterOp>> {
    let t = js_trim(raw);
    if t.is_empty() {
        return None;
    }
    let low = t.to_lowercase();
    if low == "none" {
        return Some(Vec::new());
    }
    if matches!(
        low.as_str(),
        "initial" | "inherit" | "unset" | "revert" | "revert-layer"
    ) {
        return None;
    }
    let default_value =
        if prop == "counter-reset" || prop == "counter-set" { 0.0 } else { 1.0 };
    let toks: Vec<&str> = t.split(is_js_ws).filter(|s| !s.is_empty()).collect();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < toks.len() {
        let name = toks[i];
        if !is_counter_name_token(name) {
            return None;
        }
        let mut value = if prop == "counter-increment" { 1.0 } else { 0.0 };
        if i + 1 < toks.len() && is_number_token(toks[i + 1]) {
            let parsed = parse_number_token(toks[i + 1])?;
            if !parsed.is_finite() || parsed.trunc() != parsed {
                return None;
            }
            value = parsed;
            i += 2;
        } else {
            i += 1;
        }
        out.push(CounterOp { name: name.to_string(), value, default_value });
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// JS `String(number)` for integer-valued `f64` (covers the counter value
/// domain after `Math.trunc`). Below 1e21 JS prints fixed decimal digits
/// (identical to Rust `Display`), at/above 1e21 JS switches to exponent form
/// with an explicit `+` sign.
pub fn js_number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value < 0.0 { "-Infinity".to_string() } else { "Infinity".to_string() };
    }
    if value == 0.0 {
        return "0".to_string();
    }
    let abs = value.abs();
    if abs < 1e21 {
        return format!("{}", value);
    }
    let exp = format!("{:e}", value);
    match exp.split_once('e') {
        Some((mantissa, exponent)) => {
            if exponent.starts_with('-') {
                format!("{}e{}", mantissa, exponent)
            } else {
                format!("{}e+{}", mantissa, exponent)
            }
        }
        None => exp,
    }
}

/// Port of JS `formatCounterValue` (`src/air-style/resolver.mjs`).
pub fn format_counter_value(value: f64, style: &str) -> String {
    let st_raw = js_trim(style).to_lowercase();
    let st = if st_raw.is_empty() { "decimal".to_string() } else { st_raw };
    let mut v = if value.is_finite() { value } else { 0.0 };
    v = v.trunc();
    if st == "decimal-leading-zero" {
        let neg = v < 0.0;
        let digits = js_number_to_string(v.abs());
        let padded = if digits.len() < 2 { format!("0{}", digits) } else { digits };
        return if neg { format!("-{}", padded) } else { padded };
    }
    if st == "lower-roman" || st == "upper-roman" {
        if !(1.0..=3999.0).contains(&v) {
            return js_number_to_string(v);
        }
        let table: [(f64, &str); 13] = [
            (1000.0, "M"),
            (900.0, "CM"),
            (500.0, "D"),
            (400.0, "CD"),
            (100.0, "C"),
            (90.0, "XC"),
            (50.0, "L"),
            (40.0, "XL"),
            (10.0, "X"),
            (9.0, "IX"),
            (5.0, "V"),
            (4.0, "IV"),
            (1.0, "I"),
        ];
        let mut n = v;
        let mut out = String::new();
        for (num, sym) in table {
            while n >= num {
                out.push_str(sym);
                n -= num;
            }
        }
        return if st == "lower-roman" { out.to_lowercase() } else { out };
    }
    if matches!(
        st.as_str(),
        "lower-latin" | "upper-latin" | "lower-alpha" | "upper-alpha"
    ) {
        if v < 1.0 {
            return js_number_to_string(v);
        }
        let mut n = v;
        let mut out = String::new();
        while n > 0.0 {
            n -= 1.0;
            let code = 97.0 + (n % 26.0);
            out.insert(0, char::from_u32(code as u32).unwrap_or('?'));
            n = (n / 26.0).floor();
        }
        return if st.starts_with("upper") { out.to_uppercase() } else { out };
    }
    js_number_to_string(v)
}

#[cfg(any(feature = "content-info", test))]
fn decode_counter_separator(raw: &str) -> Option<String> {
    let t = js_trim(raw);
    let chars: Vec<char> = t.chars().collect();
    let first = *chars.first()?;
    let last = *chars.last()?;
    if !((first == '"' && last == '"') || (first == '\'' && last == '\'')) {
        return None;
    }
    let parsed = parse_css_content(t)?;
    if parsed.kind == ContentKind::String {
        Some(parsed.text)
    } else {
        None
    }
}

/// JS `splitCounterArgs`: split on top-level commas, keeping quoted strings
/// (with backslash escapes) and nested parentheses intact.
#[cfg(any(feature = "content-info", test))]
fn split_counter_args(inner: &[char]) -> Vec<String> {
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut depth: i32 = 0;
    let mut i = 0usize;
    while i < inner.len() {
        let ch = inner[i];
        if let Some(q) = quote {
            cur.push(ch);
            if ch == '\\' && i + 1 < inner.len() {
                cur.push(inner[i + 1]);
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
        } else if ch == ')' {
            depth -= 1;
        }
        if ch == ',' && depth == 0 {
            parts.push(cur);
            cur = String::new();
            i += 1;
            continue;
        }
        cur.push(ch);
        i += 1;
    }
    parts.push(cur);
    parts
}

/// Match JS `/^(counter|counters)\s*\(/i` at `chars[start..]`. Returns
/// `(is_counters, open_paren_index)`.
#[cfg(any(feature = "content-info", test))]
fn match_counter_fn(chars: &[char], start: usize) -> Option<(bool, usize)> {
    let n = chars.len();
    for (name, is_counters) in [("counter", false), ("counters", true)] {
        let len = name.len();
        if start + len > n {
            continue;
        }
        let mut ok = true;
        for (k, expected) in name.chars().enumerate() {
            if chars[start + k].to_ascii_lowercase() != expected {
                ok = false;
                break;
            }
        }
        if !ok {
            continue;
        }
        let mut k = start + len;
        while k < n && is_js_ws(chars[k]) {
            k += 1;
        }
        if k < n && chars[k] == '(' {
            return Some((is_counters, k));
        }
    }
    None
}

/// Port of JS `resolveCounterContentText` (`src/air-style/resolver.mjs`)
/// with the JS `countersOf` closure semantics: string literals plus
/// `counter()` / `counters()` calls, fail-closed when a counter is missing
/// (`missing_counter`) or the grammar is malformed.
#[cfg(any(feature = "content-info", test))]
fn resolve_counter_content_text(
    raw: &str,
    entries: &HashMap<String, Vec<f64>>,
) -> Option<String> {
    let t = js_trim(raw);
    if t.is_empty() {
        return None;
    }
    let chars: Vec<char> = t.chars().collect();
    let n = chars.len();
    let mut out = String::new();
    let mut i = 0usize;
    let mut saw = false;
    let mut missing_counter = false;
    while i < n {
        while i < n && is_js_ws(chars[i]) {
            i += 1;
        }
        if i >= n {
            break;
        }
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let mut j = i + 1;
            let mut closed = false;
            while j < n {
                if chars[j] == '\\' {
                    j += 2;
                    continue;
                }
                if chars[j] == ch {
                    closed = true;
                    break;
                }
                j += 1;
            }
            if !closed {
                return None;
            }
            let slice: String = chars[i..=j].iter().collect();
            let parsed = parse_css_content(&slice)?;
            if parsed.kind != ContentKind::String {
                return None;
            }
            out.push_str(&parsed.text);
            saw = true;
            i = j + 1;
            while i < n && is_js_ws(chars[i]) {
                i += 1;
            }
            continue;
        }
        let (is_counters, open_idx) = match_counter_fn(&chars, i)?;
        let mut depth: i32 = 0;
        let mut close: Option<usize> = None;
        let mut quote: Option<char> = None;
        let mut k = open_idx;
        while k < n {
            let c = chars[k];
            if let Some(q) = quote {
                if c == '\\' {
                    k += 1;
                } else if c == q {
                    quote = None;
                }
                k += 1;
                continue;
            }
            if c == '"' || c == '\'' {
                quote = Some(c);
                k += 1;
                continue;
            }
            if c == '(' {
                depth += 1;
            } else if c == ')' {
                depth -= 1;
                if depth == 0 {
                    close = Some(k);
                    break;
                }
            }
            k += 1;
        }
        let close = close?;
        let parts = split_counter_args(&chars[open_idx + 1..close]);
        let args: Vec<String> = parts.iter().map(|s| js_trim(s).to_string()).collect();
        let name = args.first().map(|s| s.as_str()).unwrap_or("");
        if name.is_empty() || !is_counter_name_token(name) {
            return None;
        }
        let mut style = "decimal".to_string();
        if !is_counters {
            if args.len() == 2 {
                style = args[1].to_lowercase();
                if !COUNTER_STYLES.contains(&style.as_str()) {
                    return None;
                }
            } else if args.len() != 1 {
                return None;
            }
            let stack = entries.get(name);
            let missing = stack.map_or(true, |s| s.is_empty());
            if missing {
                missing_counter = true;
            }
            let val = if missing { 0.0 } else { *stack.unwrap().last().unwrap() };
            out.push_str(&format_counter_value(val, &style));
        } else {
            if args.len() < 2 || args.len() > 3 {
                return None;
            }
            let sep = decode_counter_separator(&args[1])?;
            if args.len() == 3 {
                style = args[2].to_lowercase();
                if !COUNTER_STYLES.contains(&style.as_str()) {
                    return None;
                }
            }
            let stack = entries.get(name);
            let missing = stack.map_or(true, |s| s.is_empty());
            if missing {
                missing_counter = true;
            }
            if missing {
                out.push_str(&format_counter_value(0.0, &style));
            } else {
                let formatted: Vec<String> = stack
                    .unwrap()
                    .iter()
                    .map(|v| format_counter_value(*v, &style))
                    .collect();
                out.push_str(&formatted.join(&sep));
            }
        }
        saw = true;
        i = close + 1;
    }
    if !saw || missing_counter {
        None
    } else {
        Some(out)
    }
}

/// Parsed counter operations of one resolved node entry.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ContentOps {
    pub reset: Option<Vec<CounterOp>>,
    pub set: Option<Vec<CounterOp>>,
    pub increment: Option<Vec<CounterOp>>,
}

impl ContentOps {
    pub fn from_effective(effective: &BTreeMap<String, String>) -> Self {
        Self {
            reset: effective
                .get("counter-reset")
                .and_then(|v| parse_counter_list(v, "counter-reset")),
            set: effective
                .get("counter-set")
                .and_then(|v| parse_counter_list(v, "counter-set")),
            increment: effective
                .get("counter-increment")
                .and_then(|v| parse_counter_list(v, "counter-increment")),
        }
    }
}

#[cfg(feature = "content-info")]
fn apply_ops(ops: &ContentOps, entries: &mut HashMap<String, Vec<f64>>) {
    if let Some(reset) = &ops.reset {
        for op in reset {
            entries.entry(op.name.clone()).or_default().push(op.value);
        }
    }
    if let Some(set) = &ops.set {
        for op in set {
            let stack = entries.entry(op.name.clone()).or_default();
            if stack.is_empty() {
                stack.push(op.default_value);
            }
            if let Some(last) = stack.last_mut() {
                *last = op.value;
            }
        }
    }
    if let Some(increment) = &ops.increment {
        for op in increment {
            let stack = entries.entry(op.name.clone()).or_default();
            if stack.is_empty() {
                stack.push(op.default_value);
            }
            if let Some(last) = stack.last_mut() {
                *last += op.value;
            }
        }
    }
}

#[cfg(feature = "content-info")]
fn apply_visit(
    el: u32,
    origin: u32,
    wanted: &str,
    ops: &[Option<ContentOps>],
    pseudo_by_origin: &HashMap<u32, Vec<(String, u32)>>,
    entries: &mut HashMap<String, Vec<f64>>,
) {
    if let Some(Some(entry_ops)) = ops.get(el as usize) {
        apply_ops(entry_ops, entries);
    }
    if el != origin {
        if let Some(list) = pseudo_by_origin.get(&el) {
            if let Some((_, pseudo_index)) = list.iter().find(|(name, _)| name == wanted) {
                if let Some(Some(pseudo_ops)) = ops.get(*pseudo_index as usize) {
                    apply_ops(pseudo_ops, entries);
                }
            }
        }
    }
}

/// Iterative DFS mirror of JS `walkFrom`: visit `el`, then descend into
/// element children in order, stopping when `origin` is reached (visiting
/// it once). Non-element children are skipped. `seen` guards against cycles.
#[allow(clippy::too_many_arguments)]
#[cfg(feature = "content-info")]
fn walk_from(
    el: u32,
    origin: u32,
    wanted: &str,
    tree: &Tree,
    ops: &[Option<ContentOps>],
    pseudo_by_origin: &HashMap<u32, Vec<(String, u32)>>,
    seen: &mut HashSet<u32>,
    entries: &mut HashMap<String, Vec<f64>>,
) -> bool {
    apply_visit(el, origin, wanted, ops, pseudo_by_origin, entries);
    let mut stack: Vec<(u32, usize)> = vec![(el, 0)];
    while let Some((node_idx, next_child)) = stack.last_mut() {
        let node = *node_idx;
        let children = &tree.nodes[node as usize].children;
        if *next_child >= children.len() {
            stack.pop();
            continue;
        }
        let kid = children[*next_child];
        *next_child += 1;
        if kid == origin {
            apply_visit(kid, origin, wanted, ops, pseudo_by_origin, entries);
            return true;
        }
        if tree.nodes[kid as usize].is_element() && seen.insert(kid) {
            apply_visit(kid, origin, wanted, ops, pseudo_by_origin, entries);
            stack.push((kid, 0));
        }
    }
    false
}

/// Resolve the counter stack for `origin` + `wanted` pseudo name and evaluate
/// `raw` (`resolveCounterContentText`). Returns `None` fail-closed when a
/// referenced counter is missing or `raw` is malformed.
#[cfg(feature = "content-info")]
fn resolve_counter_text_for_node(
    raw: &str,
    origin: u32,
    wanted: &str,
    tree: &Tree,
    ops: &[Option<ContentOps>],
    pseudo_by_origin: &HashMap<u32, Vec<(String, u32)>>,
) -> Option<String> {
    let mut path: Vec<u32> = Vec::new();
    let mut path_seen: HashSet<u32> = HashSet::new();
    let mut cur = Some(origin);
    while let Some(idx) = cur {
        if !path_seen.insert(idx) {
            break;
        }
        let node = tree.nodes.get(idx as usize)?;
        if node.is_element() {
            path.push(idx);
        }
        cur = node.parent;
    }
    path.reverse();
    let mut entries: HashMap<String, Vec<f64>> = HashMap::new();
    for &el in &path {
        if el == origin {
            apply_visit(el, origin, wanted, ops, pseudo_by_origin, &mut entries);
            break;
        }
        let mut walk_seen: HashSet<u32> = HashSet::new();
        walk_seen.insert(el);
        if walk_from(
            el,
            origin,
            wanted,
            tree,
            ops,
            pseudo_by_origin,
            &mut walk_seen,
            &mut entries,
        ) {
            break;
        }
    }
    resolve_counter_content_text(raw, &entries)
}

/// Build the per-node ContentInfo rows (aligned with the AST1 node index /
/// `records` rows). Element rows carry the parse-only `contentInfo` of
/// JS `computeElementEntry`; resolved pseudo rows carry the
/// `getPseudoContent` result (counter resolution included).
#[cfg(feature = "content-info")]
pub(crate) fn build_content_rows(
    tree: &Tree,
    entries: &[Option<ComputedEntry>],
) -> Vec<Option<ContentInfo>> {
    let node_count = tree.nodes.len();
    let ops: Vec<Option<ContentOps>> = (0..node_count)
        .map(|idx| {
            entries
                .get(idx)
                .and_then(|e| e.as_ref())
                .filter(|entry| entry.error.is_none())
                .map(|entry| ContentOps::from_effective(&entry.effective))
        })
        .collect();
    let mut pseudo_by_origin: HashMap<u32, Vec<(String, u32)>> = HashMap::new();
    for (idx, node) in tree.nodes.iter().enumerate() {
        if !node.is_pseudo() {
            continue;
        }
        if entries
            .get(idx)
            .and_then(|e| e.as_ref())
            .filter(|entry| entry.error.is_none())
            .is_none()
        {
            continue;
        }
        if let (Some(origin), Some(name)) = (node.parent, node.pseudo.as_deref()) {
            pseudo_by_origin
                .entry(origin)
                .or_default()
                .push((name.to_string(), idx as u32));
        }
    }
    let mut rows: Vec<Option<ContentInfo>> = Vec::with_capacity(node_count);
    for (idx, node) in tree.nodes.iter().enumerate() {
        let entry = match entries
            .get(idx)
            .and_then(|e| e.as_ref())
            .filter(|entry| entry.error.is_none())
        {
            Some(entry) => entry,
            None => {
                rows.push(None);
                continue;
            }
        };
        let mut info = match entry.effective.get("content") {
            Some(raw) => parse_css_content(raw),
            None => None,
        };
        if node.is_pseudo() {
            if let (Some(parsed), Some(origin), Some(name)) =
                (info.as_ref(), node.parent, node.pseudo.as_deref())
            {
                let counters_only = parsed.kind == ContentKind::Unsupported
                    && !parsed.unsupported.is_empty()
                    && parsed
                        .unsupported
                        .iter()
                        .all(|n| n == "counter" || n == "counters");
                if counters_only {
                    if let Some(text) = resolve_counter_text_for_node(
                        &parsed.raw,
                        origin,
                        name,
                        tree,
                        &ops,
                        &pseudo_by_origin,
                    ) {
                        info = Some(ContentInfo {
                            kind: ContentKind::String,
                            raw: parsed.raw.clone(),
                            text,
                            unsupported: Vec::new(),
                        });
                    }
                }
            }
        }
        rows.push(info);
    }
    rows
}

/// `SCT1` content-table encode failure (fail-closed; maps to ABI status 30
/// `STATUS_SIDE_ENCODE_FAILED`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentTableError {
    TooLarge,
}

fn unsupported_code(name: &str) -> u32 {
    match name {
        "attr" => CONTENT_CODE_ATTR,
        "counter" => CONTENT_CODE_COUNTER,
        "counters" => CONTENT_CODE_COUNTERS,
        "url" => CONTENT_CODE_URL,
        "open-quote" => CONTENT_CODE_OPEN_QUOTE,
        "close-quote" => CONTENT_CODE_CLOSE_QUOTE,
        "no-open-quote" => CONTENT_CODE_NO_OPEN_QUOTE,
        "no-close-quote" => CONTENT_CODE_NO_CLOSE_QUOTE,
        _ => 0,
    }
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

/// Encode per-node content rows as an `SCT1` v1 table.
///
/// Layout (little-endian):
///   header (24 B): magic `SCT1`, version u32 = 1, node_count u32,
///     string_count u32, pool_bytes u32, flags u32 (0),
///   string pool: `string_count` entries of `u32 byte_len` + UTF-8 bytes,
///     1-based ids in encounter order (row order: raw then text, non-empty
///     strings only; id 0 is the empty string),
///   node_count rows (16 B each): kind u32, raw_id u32, text_id u32,
///     unsupported_codes u32 (4-bit codes, lowest nibble first, 0 = end).
pub fn encode_content_table(
    rows: &[Option<ContentInfo>],
) -> Result<Vec<u8>, ContentTableError> {
    let node_count = u32::try_from(rows.len()).map_err(|_| ContentTableError::TooLarge)?;
    let mut pool: Vec<String> = Vec::new();
    let mut index: HashMap<String, u32> = HashMap::new();
    let mut records: Vec<[u32; 4]> = Vec::with_capacity(rows.len());
    for row in rows {
        let record = match row {
            None => [CONTENT_KIND_ABSENT, 0, 0, 0],
            Some(info) => {
                let raw_id = intern_string(&mut pool, &mut index, &info.raw);
                let text_id = intern_string(&mut pool, &mut index, &info.text);
                let mut codes: u32 = 0;
                let mut shift: u32 = 0;
                for name in &info.unsupported {
                    if shift >= 32 || shift as usize / 4 >= SCT1_MAX_UNSUPPORTED_CODES {
                        break;
                    }
                    let code = unsupported_code(name);
                    if code == 0 {
                        break;
                    }
                    codes |= (code & 0xf) << shift;
                    shift += 4;
                }
                [info.kind.code(), raw_id, text_id, codes]
            }
        };
        records.push(record);
    }
    let string_count = u32::try_from(pool.len()).map_err(|_| ContentTableError::TooLarge)?;
    let mut pool_bytes: u64 = 0;
    for s in &pool {
        pool_bytes += 4 + s.len() as u64;
    }
    let pool_bytes_u32 =
        u32::try_from(pool_bytes).map_err(|_| ContentTableError::TooLarge)?;
    let body_len = SCT1_HEADER_BYTES
        .checked_add(pool_bytes as usize)
        .and_then(|v| v.checked_add(rows.len().checked_mul(SCT1_ROW_BYTES)?))
        .ok_or(ContentTableError::TooLarge)?;
    let mut out = Vec::with_capacity(body_len);
    out.extend_from_slice(&SCT1_MAGIC);
    push_u32(&mut out, SCT1_VERSION);
    push_u32(&mut out, node_count);
    push_u32(&mut out, string_count);
    push_u32(&mut out, pool_bytes_u32);
    push_u32(&mut out, 0);
    for s in &pool {
        let len = u32::try_from(s.len()).map_err(|_| ContentTableError::TooLarge)?;
        push_u32(&mut out, len);
        out.extend_from_slice(s.as_bytes());
    }
    for record in &records {
        for word in record {
            push_u32(&mut out, *word);
        }
    }
    Ok(out)
}

fn intern_string(pool: &mut Vec<String>, index: &mut HashMap<String, u32>, value: &str) -> u32 {
    if value.is_empty() {
        return 0;
    }
    if let Some(&id) = index.get(value) {
        return id;
    }
    pool.push(value.to_string());
    let id = pool.len() as u32;
    index.insert(value.to_string(), id);
    id
}

/// Test-side mirror of the `SCT1` decoder (used by Rust tests and parity
/// assertions).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedContentRow {
    pub kind: u32,
    pub raw: String,
    pub text: String,
    pub unsupported: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedContentTable {
    pub version: u32,
    pub flags: u32,
    pub rows: Vec<DecodedContentRow>,
}

fn code_to_name(code: u32) -> Option<&'static str> {
    match code {
        CONTENT_CODE_ATTR => Some("attr"),
        CONTENT_CODE_COUNTER => Some("counter"),
        CONTENT_CODE_COUNTERS => Some("counters"),
        CONTENT_CODE_URL => Some("url"),
        CONTENT_CODE_OPEN_QUOTE => Some("open-quote"),
        CONTENT_CODE_CLOSE_QUOTE => Some("close-quote"),
        CONTENT_CODE_NO_OPEN_QUOTE => Some("no-open-quote"),
        CONTENT_CODE_NO_CLOSE_QUOTE => Some("no-close-quote"),
        _ => None,
    }
}

/// Decode an `SCT1` v1 table, failing closed on any structural mismatch.
pub fn decode_content_table(bytes: &[u8]) -> Result<DecodedContentTable, &'static str> {
    if bytes.len() < SCT1_HEADER_BYTES {
        return Err("truncated header");
    }
    if bytes[0..4] != SCT1_MAGIC {
        return Err("bad magic");
    }
    let read_u32 = |at: usize| -> u32 {
        u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
    };
    let version = read_u32(4);
    if version != SCT1_VERSION {
        return Err("bad version");
    }
    let node_count = read_u32(8) as usize;
    let string_count = read_u32(12) as usize;
    let pool_bytes = read_u32(16) as usize;
    let flags = read_u32(20);
    if flags & !SCT1_FLAGS_KNOWN != 0 {
        return Err("unknown flags");
    }
    let mut offset = SCT1_HEADER_BYTES;
    let pool_end = offset.checked_add(pool_bytes).ok_or("overflow")?;
    if pool_end > bytes.len() {
        return Err("truncated pool");
    }
    let mut pool: Vec<String> = Vec::with_capacity(string_count);
    for _ in 0..string_count {
        if offset + 4 > pool_end {
            return Err("truncated pool length");
        }
        let len = read_u32(offset) as usize;
        offset += 4;
        if offset + len > pool_end {
            return Err("truncated pool entry");
        }
        let text = std::str::from_utf8(&bytes[offset..offset + len]).map_err(|_| "bad utf8")?;
        pool.push(text.to_string());
        offset += len;
    }
    if offset != pool_end {
        return Err("pool length mismatch");
    }
    let rows_end = pool_end
        .checked_add(node_count.checked_mul(SCT1_ROW_BYTES).ok_or("overflow")?)
        .ok_or("overflow")?;
    if rows_end != bytes.len() {
        return Err("row bytes mismatch");
    }
    let lookup = |id: u32| -> Result<String, &'static str> {
        if id == 0 {
            return Ok(String::new());
        }
        pool.get((id - 1) as usize).cloned().ok_or("bad string id")
    };
    let mut rows: Vec<DecodedContentRow> = Vec::with_capacity(node_count);
    let mut pos = pool_end;
    for _ in 0..node_count {
        let kind = read_u32(pos);
        let raw_id = read_u32(pos + 4);
        let text_id = read_u32(pos + 8);
        let codes = read_u32(pos + 12);
        pos += SCT1_ROW_BYTES;
        if kind > CONTENT_KIND_UNSUPPORTED {
            return Err("bad row kind");
        }
        let mut unsupported: Vec<String> = Vec::new();
        let mut word = codes;
        while word != 0 {
            let code = word & 0xf;
            if code == 0 {
                return Err("bad unsupported code");
            }
            let name = code_to_name(code).ok_or("bad unsupported code")?;
            unsupported.push(name.to_string());
            word >>= 4;
        }
        rows.push(DecodedContentRow {
            kind,
            raw: lookup(raw_id)?,
            text: lookup(text_id)?,
            unsupported,
        });
    }
    Ok(DecodedContentTable { version, flags, rows })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(text: &str) -> ContentInfo {
        parse_css_content(text).expect("parse_css_content")
    }

    #[test]
    fn keywords_and_raw_trim() {
        assert_eq!(
            info("none"),
            ContentInfo { kind: ContentKind::None, raw: "none".into(), text: String::new(), unsupported: Vec::new() }
        );
        assert_eq!(info("  NoRmAl  ").kind, ContentKind::Normal);
        assert_eq!(info("  NoRmAl  ").raw, "NoRmAl");
        assert_eq!(parse_css_content("   "), None);
        assert_eq!(parse_css_content(""), None);
    }

    #[test]
    fn string_literals_and_escapes() {
        let parsed = info("\"LOCKED\"");
        assert_eq!(parsed.kind, ContentKind::String);
        assert_eq!(parsed.raw, "\"LOCKED\"");
        assert_eq!(parsed.text, "LOCKED");
        assert_eq!(info("'a' \"b\"").text, "ab");
        assert_eq!(info("\"\"").kind, ContentKind::String);
        assert_eq!(info("\"\"").text, "");
        assert_eq!(info("\"a\"\"b\"").text, "ab");
        assert_eq!(info("\"  spaced  \"").text, "  spaced  ");
        assert_eq!(info("  \"trim-raw\"  ").raw, "\"trim-raw\"");
        assert_eq!(info("\"\\2022\"").text, "\u{2022}");
        assert_eq!(info("\"\\2022 LOCKED\"").text, "\u{2022}LOCKED");
        assert_eq!(info("\"\\2022  LOCKED\"").text, "\u{2022} LOCKED");
        assert_eq!(info("\"\\41 B\"").text, "AB");
        assert_eq!(info("\"\\41  B\"").text, "A B");
        assert_eq!(info("\"\\000041\"").text, "A");
        assert_eq!(info("\"\\0\"").text, "\u{fffd}");
        assert_eq!(info("\"\\110000\"").text, "\u{fffd}");
        assert_eq!(info("\"\\D800\"").text, "\u{fffd}");
        assert_eq!(info("\"\\a b\"").text, "\nb");
        assert_eq!(info("\"\\2022\\2022\"").text, "\u{2022}\u{2022}");
        assert_eq!(info("\"a\\\"b\"").text, "a\"b");
        assert_eq!(info("'it\\'s'").text, "it's");
        assert_eq!(info("\"a\\\\b\"").text, "a\\b");
        assert_eq!(info("\"\\n\"").text, "n");
        assert_eq!(info("\"line1\\\nline2\"").text, "line1line2");
        assert_eq!(info("\"line1\\\r\nline2\"").text, "line1line2");
        assert_eq!(info("\"\\41\\42\"").text, "AB");
    }

    #[test]
    fn unsupported_functions_and_quote_keywords() {
        let mixed = info("\"x\" attr(data-y) attr(data-z) counter(item)");
        assert_eq!(mixed.kind, ContentKind::Unsupported);
        assert_eq!(mixed.text, "");
        assert_eq!(mixed.unsupported, vec!["attr", "counter"]);
        assert_eq!(mixed.raw, "\"x\" attr(data-y) attr(data-z) counter(item)");
        assert_eq!(info("counters(item, \".\")").unsupported, vec!["counters"]);
        assert_eq!(info("url(icon.png)").unsupported, vec!["url"]);
        assert_eq!(info("ATTR(data-x)").unsupported, vec!["attr"]);
        assert_eq!(info("open-quote").unsupported, vec!["open-quote"]);
        assert_eq!(info("no-close-quote").unsupported, vec!["no-close-quote"]);
        let quoted = info("\"attr(data-x) counter(item)\"");
        assert_eq!(quoted.kind, ContentKind::String);
        assert_eq!(quoted.text, "attr(data-x) counter(item)");
        let nested = info("counters(item, \")\")");
        assert_eq!(nested.kind, ContentKind::Unsupported);
    }

    #[test]
    fn malformed_content_rejected() {
        for bad in [
            "",
            "   ",
            "banana",
            "12px",
            "\"unterminated",
            "'unterminated",
            "\"a\nb\"",
            "attr(data-x",
            "foo(data)",
            "\"a\" / \"b\"",
            "none extra",
            "\"\"\"",
            "attr(\"unterminated)",
        ] {
            assert_eq!(parse_css_content(bad), None, "expected None for {bad:?}");
        }
    }

    #[test]
    fn counter_lists() {
        assert_eq!(parse_counter_list("none", "counter-reset"), Some(Vec::new()));
        for kw in ["initial", "inherit", "unset", "revert", "revert-layer"] {
            assert_eq!(parse_counter_list(kw, "counter-reset"), None, "{kw}");
        }
        let ops = parse_counter_list("rank 5 other -2", "counter-reset").unwrap();
        assert_eq!(ops.len(), 2);
        assert_eq!(ops[0], CounterOp { name: "rank".into(), value: 5.0, default_value: 0.0 });
        assert_eq!(ops[1], CounterOp { name: "other".into(), value: -2.0, default_value: 0.0 });
        let inc = parse_counter_list("rank", "counter-increment").unwrap();
        assert_eq!(inc[0], CounterOp { name: "rank".into(), value: 1.0, default_value: 1.0 });
        let inc2 = parse_counter_list("rank -3", "counter-increment").unwrap();
        assert_eq!(inc2[0].value, -3.0);
        let set = parse_counter_list("rank 10", "counter-set").unwrap();
        assert_eq!(set[0], CounterOp { name: "rank".into(), value: 10.0, default_value: 0.0 });
        assert_eq!(parse_counter_list("1bad", "counter-reset"), None);
        assert_eq!(parse_counter_list("rank 1.5", "counter-reset"), None);
        assert_eq!(parse_counter_list("rank 1e3", "counter-reset"), None);
        assert_eq!(parse_counter_list("", "counter-reset"), None);
        // JS Number token spellings: "+2", "1.", ".5" (non-integer rejects).
        assert_eq!(parse_counter_list("rank +2", "counter-reset").unwrap()[0].value, 2.0);
        assert_eq!(parse_counter_list("rank 1.", "counter-reset").unwrap()[0].value, 1.0);
        assert_eq!(parse_counter_list("rank .5", "counter-reset"), None);
        assert_eq!(parse_counter_list("rank -0", "counter-reset").unwrap()[0].value, 0.0);
    }

    #[test]
    fn counter_value_formatting() {
        assert_eq!(format_counter_value(3.0, "decimal"), "3");
        assert_eq!(format_counter_value(-3.0, "decimal"), "-3");
        assert_eq!(format_counter_value(0.0, "decimal"), "0");
        assert_eq!(format_counter_value(-0.0, "decimal"), "0");
        assert_eq!(format_counter_value(6.0, "decimal-leading-zero"), "06");
        assert_eq!(format_counter_value(123.0, "decimal-leading-zero"), "123");
        assert_eq!(format_counter_value(-5.0, "decimal-leading-zero"), "-05");
        assert_eq!(format_counter_value(1994.0, "upper-roman"), "MCMXCIV");
        assert_eq!(format_counter_value(3999.0, "lower-roman"), "mmmcmxcix");
        assert_eq!(format_counter_value(4000.0, "lower-roman"), "4000");
        assert_eq!(format_counter_value(0.0, "upper-roman"), "0");
        assert_eq!(format_counter_value(1.0, "lower-latin"), "a");
        assert_eq!(format_counter_value(26.0, "upper-alpha"), "Z");
        assert_eq!(format_counter_value(27.0, "lower-alpha"), "aa");
        assert_eq!(format_counter_value(0.0, "upper-alpha"), "0");
        assert_eq!(format_counter_value(1e21, "decimal"), "1e+21");
        assert_eq!(format_counter_value(1e20, "decimal"), "100000000000000000000");
    }

    #[test]
    fn resolve_counter_text_forms_and_missing() {
        let mut entries: HashMap<String, Vec<f64>> = HashMap::new();
        entries.insert("rank".into(), vec![5.0, 7.0]);
        assert_eq!(
            resolve_counter_content_text("\"[\" counter(rank, decimal-leading-zero) \"]\"", &entries),
            Some("[07]".to_string())
        );
        assert_eq!(
            resolve_counter_content_text("counters(rank, \".\", upper-roman)", &entries),
            Some("V.VII".to_string())
        );
        assert_eq!(
            resolve_counter_content_text("counter(rank) \"!\"", &entries),
            Some("7!".to_string())
        );
        assert_eq!(resolve_counter_content_text("counter(missing)", &entries), None);
        assert_eq!(resolve_counter_content_text("counters(missing, \".\")", &entries), None);
        assert_eq!(resolve_counter_content_text("counter(rank, bogus)", &entries), None);
        assert_eq!(resolve_counter_content_text("counters(rank)", &entries), None);
        assert_eq!(resolve_counter_content_text("", &entries), None);
        let empty: HashMap<String, Vec<f64>> = HashMap::new();
        assert_eq!(resolve_counter_content_text("counter(rank)", &empty), None);
    }

    #[test]
    fn sct1_roundtrip_and_determinism() {
        let rows = vec![
            Some(ContentInfo { kind: ContentKind::String, raw: "\"x\"".into(), text: "x".into(), unsupported: Vec::new() }),
            Some(ContentInfo { kind: ContentKind::Unsupported, raw: "attr(data-x) counter(i)".into(), text: String::new(), unsupported: vec!["attr".into(), "counter".into()] }),
            Some(ContentInfo { kind: ContentKind::None, raw: "none".into(), text: String::new(), unsupported: Vec::new() }),
            None,
        ];
        let bytes = encode_content_table(&rows).unwrap();
        assert_eq!(&bytes[0..4], b"SCT1");
        assert_eq!(bytes, encode_content_table(&rows).unwrap(), "deterministic bytes");
        let decoded = decode_content_table(&bytes).unwrap();
        assert_eq!(decoded.version, SCT1_VERSION);
        assert_eq!(decoded.flags, 0);
        assert_eq!(decoded.rows.len(), 4);
        assert_eq!(decoded.rows[0], DecodedContentRow { kind: CONTENT_KIND_STRING, raw: "\"x\"".into(), text: "x".into(), unsupported: Vec::new() });
        assert_eq!(decoded.rows[1].kind, CONTENT_KIND_UNSUPPORTED);
        assert_eq!(decoded.rows[1].unsupported, vec!["attr", "counter"]);
        assert_eq!(decoded.rows[2].kind, CONTENT_KIND_NONE);
        assert_eq!(decoded.rows[2].raw, "none");
        assert_eq!(decoded.rows[3], DecodedContentRow { kind: CONTENT_KIND_ABSENT, raw: String::new(), text: String::new(), unsupported: Vec::new() });
        // Empty table still has a valid header.
        let empty = encode_content_table(&[]).unwrap();
        assert_eq!(empty.len(), SCT1_HEADER_BYTES);
        assert_eq!(decode_content_table(&empty).unwrap().rows.len(), 0);
        // Negative decodes fail closed.
        let mut bad = bytes.clone();
        bad[0] = b'X';
        assert_eq!(decode_content_table(&bad), Err("bad magic"));
        assert_eq!(decode_content_table(&bytes[..bytes.len() - 1]), Err("row bytes mismatch"));
    }
}

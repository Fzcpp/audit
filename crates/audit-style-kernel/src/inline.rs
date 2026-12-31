//! M501 `inline-parse` feature (default off): bounded C ABI + Rust port of
//! the inline CSSOM declaration parser and shorthand expansion semantics from
//! `src/air-vnode/style.mjs` (PolyForm Noncommercial 1.0.0, this repository)
//! and `src/air-vnode/style-grammar.mjs` ([`crate::inline_grammar`]).
//!
//! Ported behavior (1:1 with the JS oracle):
//! - `stripCssComments` / `splitTopLevelSemicolons` / `indexOfTopLevelColon` /
//!   `splitTrailingImportant` / `parseCssText` + `_applyCssText` merge:
//!   comments stripped (quotes and escapes respected, unclosed comment eats
//!   the tail), top-level `;` split with `()`/quotes/escapes protected, first
//!   top-level `:` splits name/value, names containing whitespace dropped,
//!   trailing top-level `!important` (case-insensitive) split, empty name or
//!   empty value dropped, `canonicalStyleName` (custom properties
//!   case-sensitive, standard names ASCII case-insensitive, vendor camel
//!   canonicalization, `cssFloat`/`css-float` -> `float`), shorthand expansion
//!   or longhand grammar validation, later declarations override earlier at
//!   the first-seen index, invalid declarations dropped;
//! - `SHORTHAND_LONGHANDS` exact families: box 1-4 tokens (`margin`,
//!   `padding`, `inset`, `borderWidth`, `borderStyle`, `borderColor`),
//!   `overflow` / `gap` (1-2 tokens), `borderRadius` (optional single
//!   top-level `/`, 1-2 token corner normalization), `border` +
//!   `borderTop/Right/Bottom/Left` (width/style/color triple with
//!   `medium none currentcolor` defaults), `background` (comma layers, 9
//!   longhands, position 1-4 tokens, glued `pos/size` and spaced `pos / size`
//!   slash, last-layer color);
//! - `_setProp` / `_expandForWrite`: whitespace-only value clears, corner
//!   radius longhand 1-2 token normalization, shorthand empty clears every
//!   longhand, dynamic/CSS-wide shorthand pass-through skips per-longhand
//!   validation, shorthand placement at the first replaced longhand index,
//!   invalid declarations ignored with unchanged entries, same-value writes
//!   report [`INLINE_NO_CHANGE`];
//! - `serializeEntries` (used for the shorthand same-value comparison, ported
//!   verbatim including the `background` synthesis).
//!
//! The wasm exports (`air_style_inline_*`, 11 functions) live in `abi.rs`
//! behind `#[cfg(feature = "inline-parse")]`; input text is UTF-8 borrowed
//! from the shared `audit-arena` Style slot window (status `11` out-of-bounds
//! / `12` misaligned; `len == 0` accepted at any pointer). Output entries are
//! written into persistent wasm-owned thread-local buffers (see
//! [`ENTRY_STRIDE_U32`] and [`abi_state`]); no caller pointer is ever wrapped
//! in a `Vec` or freed.

use crate::inline_grammar::{
    has_js_ws, is_dynamic_declaration_value, is_valid_longhand_value, js_trim,
};

/// `air_style_inline_abi_version()`.
pub const INLINE_ABI_VERSION: u32 = 1;

/// Typed status codes. `11` / `12` reuse the crate-wide input statuses.
pub const INLINE_OK: u32 = 0;
/// `parse_css_text`: input is empty (whitespace-only or `len == 0`).
pub const INLINE_ERR_EMPTY: u32 = 1;
/// `set_property`: declaration rejected by grammar / shorthand expansion;
/// entries unchanged.
pub const INLINE_ERR_INVALID: u32 = 2;
/// Input bytes are not valid UTF-8.
pub const INLINE_ERR_BAD_INPUT: u32 = 3;
/// Bounded limit exceeded (input size, nesting depth, token/entry/pool caps).
pub const INLINE_ERR_LIMIT: u32 = 4;
/// `set_property`: declaration was valid but the entries are unchanged
/// (same value/priority, clear of an absent property, ...).
pub const INLINE_NO_CHANGE: u32 = 5;

/// Byte stride of one entry record in the entry buffer (`8` little-endian
/// `u32` words = 32 bytes).
pub const ENTRY_STRIDE_U32: u32 = 8;
/// Entry record words: `[name_off, name_len, value_off, value_len, prio_off,
/// prio_len, flags, reserved]`. Offsets and lengths are UTF-8 byte spans into
/// the text pool; empty strings report offset `0` / length `0`.
pub const ENTRY_WORD_NAME_OFF: usize = 0;
pub const ENTRY_WORD_NAME_LEN: usize = 1;
pub const ENTRY_WORD_VALUE_OFF: usize = 2;
pub const ENTRY_WORD_VALUE_LEN: usize = 3;
pub const ENTRY_WORD_PRIO_OFF: usize = 4;
pub const ENTRY_WORD_PRIO_LEN: usize = 5;
pub const ENTRY_WORD_FLAGS: usize = 6;
pub const ENTRY_WORD_RESERVED: usize = 7;
/// Entry flags word: bit 0 = priority is `important`; bit 1 = custom
/// property (`--` name, case-sensitive).
pub const ENTRY_FLAG_IMPORTANT: u32 = 1 << 0;
pub const ENTRY_FLAG_CUSTOM: u32 = 1 << 1;

/// Maximum inline CSS text bytes per call (1 MiB).
pub const MAX_INPUT_BYTES: usize = 1024 * 1024;
/// Maximum stored entries (`parse_css_text` / `set_property`).
pub const MAX_ENTRIES: usize = 4096;
/// Maximum UTF-8 string-pool bytes across all stored entries.
pub const MAX_POOL_BYTES: usize = 4 * 1024 * 1024;
/// Maximum parenthesis nesting depth in any scanner.
pub const MAX_PAREN_DEPTH: usize = 256;
/// Maximum top-level declaration chunks per `parse_css_text` call.
pub const MAX_DECLARATIONS: usize = 8192;
/// Maximum shorthand value tokens / background layers per expansion.
pub const MAX_SHORTHAND_TOKENS: usize = 1024;

// ---------------------------------------------------------------------------
// JS scanner primitives (UTF-16 semantics reproduced over Unicode chars)
// ---------------------------------------------------------------------------

/// `consumeCssEscapeEnd`: index just past the CSS escape starting at `i`.
fn consume_escape_end(chars: &[char], i: usize) -> usize {
    if i + 1 >= chars.len() {
        return i + 1;
    }
    let next = chars[i + 1];
    if next == '\r' {
        return if i + 2 < chars.len() && chars[i + 2] == '\n' {
            i + 3
        } else {
            i + 2
        };
    }
    if next == '\n' || next == '\x0c' {
        return i + 2;
    }
    if next.is_ascii_hexdigit() {
        let mut j = i + 1;
        let mut count = 0usize;
        while j < chars.len() && count < 6 && chars[j].is_ascii_hexdigit() {
            j += 1;
            count += 1;
        }
        if j < chars.len() {
            if chars[j] == '\r' && j + 1 < chars.len() && chars[j + 1] == '\n' {
                j += 2;
            } else if matches!(chars[j], ' ' | '\t' | '\n' | '\r' | '\x0c') {
                j += 1;
            }
        }
        return j;
    }
    i + 2
}

/// `stripCssComments`: drops `/* ... */` outside quotes/escapes; an unclosed
/// comment swallows the rest of the text.
fn strip_css_comments(chars: &[char]) -> String {
    let mut out = String::new();
    let mut quote: Option<char> = None;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let end = consume_escape_end(chars, i);
            out.extend(&chars[i..end.min(chars.len())]);
            i = end;
            continue;
        }
        if let Some(q) = quote {
            out.push(c);
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
            out.push(c);
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
            let mut end = None;
            let mut k = i + 2;
            while k + 1 < chars.len() {
                if chars[k] == '*' && chars[k + 1] == '/' {
                    end = Some(k);
                    break;
                }
                k += 1;
            }
            match end {
                Some(e) => i = e + 2,
                None => break,
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

/// `splitTopLevelSemicolons`: split on top-level `;` (quotes, escapes and
/// parentheses protected).
fn split_top_level_semicolons(chars: &[char]) -> Result<Vec<String>, u32> {
    let mut out: Vec<String> = Vec::new();
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    let mut cur = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let end = consume_escape_end(chars, i);
            cur.extend(&chars[i..end.min(chars.len())]);
            i = end;
            continue;
        }
        if let Some(q) = quote {
            cur.push(c);
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
            cur.push(c);
            i += 1;
            continue;
        }
        if c == '(' {
            depth += 1;
            if depth > MAX_PAREN_DEPTH {
                return Err(INLINE_ERR_LIMIT);
            }
            cur.push(c);
            i += 1;
            continue;
        }
        if c == ')' && depth > 0 {
            depth -= 1;
            cur.push(c);
            i += 1;
            continue;
        }
        if c == ';' && depth == 0 {
            out.push(std::mem::take(&mut cur));
            if out.len() > MAX_DECLARATIONS {
                return Err(INLINE_ERR_LIMIT);
            }
            i += 1;
            continue;
        }
        cur.push(c);
        i += 1;
    }
    out.push(cur);
    if out.len() > MAX_DECLARATIONS {
        return Err(INLINE_ERR_LIMIT);
    }
    Ok(out)
}

/// `indexOfTopLevelColon`: first top-level `:` (char index).
fn index_of_top_level_colon(chars: &[char]) -> Result<Option<usize>, u32> {
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            i = consume_escape_end(chars, i);
            continue;
        }
        if let Some(q) = quote {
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
            if depth > MAX_PAREN_DEPTH {
                return Err(INLINE_ERR_LIMIT);
            }
            i += 1;
            continue;
        }
        if c == ')' && depth > 0 {
            depth -= 1;
            i += 1;
            continue;
        }
        if c == ':' && depth == 0 {
            return Ok(Some(i));
        }
        i += 1;
    }
    Ok(None)
}

/// `splitTrailingImportant`: split a trailing top-level `!important`
/// (case-insensitive, JS `\s` padding) and JS-trim the value.
fn split_trailing_important(chars: &[char]) -> (String, &'static str) {
    let mut quote: Option<char> = None;
    let mut last_bang: Option<usize> = None;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            i = consume_escape_end(chars, i);
            continue;
        }
        if let Some(q) = quote {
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
        if c == '!' {
            last_bang = Some(i);
        }
        i += 1;
    }
    if let Some(bang) = last_bang {
        let rest_str: String = chars[bang + 1..].iter().collect();
        let trimmed = js_trim(&rest_str);
        if trimmed.eq_ignore_ascii_case("important") {
            let head_str: String = chars[..bang].iter().collect();
            return (js_trim(&head_str).to_string(), "important");
        }
    }
    (
        js_trim(&chars.iter().collect::<String>()).to_string(),
        "",
    )
}

/// `splitTopLevelWhitespace`: split on top-level ASCII whitespace.
fn split_top_level_whitespace(chars: &[char]) -> Result<Vec<String>, u32> {
    let mut out: Vec<String> = Vec::new();
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    let mut cur = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let end = consume_escape_end(chars, i);
            cur.extend(&chars[i..end.min(chars.len())]);
            i = end;
            continue;
        }
        if let Some(q) = quote {
            cur.push(c);
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
            cur.push(c);
            i += 1;
            continue;
        }
        if c == '(' {
            depth += 1;
            if depth > MAX_PAREN_DEPTH {
                return Err(INLINE_ERR_LIMIT);
            }
        } else if c == ')' && depth > 0 {
            depth -= 1;
        }
        if depth == 0 && matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c') {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
                if out.len() > MAX_SHORTHAND_TOKENS {
                    return Err(INLINE_ERR_LIMIT);
                }
            }
            i += 1;
            continue;
        }
        cur.push(c);
        i += 1;
    }
    if !cur.is_empty() {
        out.push(cur);
        if out.len() > MAX_SHORTHAND_TOKENS {
            return Err(INLINE_ERR_LIMIT);
        }
    }
    Ok(out)
}

/// `splitTopLevelCommas` (background layers and `serializeEntries`).
fn split_top_level_commas(chars: &[char]) -> Result<Vec<String>, u32> {
    let mut out: Vec<String> = Vec::new();
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    let mut cur = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let end = consume_escape_end(chars, i);
            cur.extend(&chars[i..end.min(chars.len())]);
            i = end;
            continue;
        }
        if let Some(q) = quote {
            cur.push(c);
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
            cur.push(c);
            i += 1;
            continue;
        }
        if c == '(' {
            depth += 1;
            if depth > MAX_PAREN_DEPTH {
                return Err(INLINE_ERR_LIMIT);
            }
        } else if c == ')' && depth > 0 {
            depth -= 1;
        }
        if c == ',' && depth == 0 {
            out.push(std::mem::take(&mut cur));
            if out.len() > MAX_SHORTHAND_TOKENS {
                return Err(INLINE_ERR_LIMIT);
            }
            i += 1;
            continue;
        }
        cur.push(c);
        i += 1;
    }
    out.push(cur);
    if out.len() > MAX_SHORTHAND_TOKENS {
        return Err(INLINE_ERR_LIMIT);
    }
    Ok(out)
}

enum SlashSplit {
    None,
    Invalid,
    Pair(String, String),
}

/// `splitTopLevelSlash`: zero top-level `/` -> `None`, more than one ->
/// `Invalid`, exactly one -> `(hText, vText)` (glued `1px/2px` included).
fn split_top_level_slash(chars: &[char]) -> Result<SlashSplit, u32> {
    let mut cuts: Vec<usize> = Vec::new();
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            i = consume_escape_end(chars, i);
            continue;
        }
        if let Some(q) = quote {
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
            if depth > MAX_PAREN_DEPTH {
                return Err(INLINE_ERR_LIMIT);
            }
        } else if c == ')' && depth > 0 {
            depth -= 1;
        } else if c == '/' && depth == 0 {
            cuts.push(i);
        }
        i += 1;
    }
    if cuts.is_empty() {
        return Ok(SlashSplit::None);
    }
    if cuts.len() > 1 {
        return Ok(SlashSplit::Invalid);
    }
    let at = cuts[0];
    Ok(SlashSplit::Pair(
        chars[..at].iter().collect(),
        chars[at + 1..].iter().collect(),
    ))
}

// ---------------------------------------------------------------------------
// Name canonicalization (canonicalStyleName / styleNameToKebab)
// ---------------------------------------------------------------------------

fn is_ascii_upper_word(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_uppercase())
}

fn is_capitalized_word(s: &str) -> bool {
    let mut it = s.bytes();
    match it.next() {
        Some(first) if first.is_ascii_uppercase() => {
            let rest: Vec<u8> = it.collect();
            !rest.is_empty() && rest.iter().all(|b| b.is_ascii_lowercase())
        }
        _ => false,
    }
}

fn is_vendor_camel(s: &str) -> bool {
    for prefix in ["webkit", "moz", "ms", "o"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            if let Some(first) = rest.bytes().next() {
                if first.is_ascii_uppercase() {
                    return true;
                }
            }
        }
    }
    false
}

/// `kebabToCamel`: `-x` (ASCII letter) -> uppercase `X`.
fn kebab_to_camel(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut out = String::with_capacity(name.len());
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '-' && i + 1 < chars.len() && chars[i + 1].is_ascii_alphabetic() {
            out.push(chars[i + 1].to_ascii_uppercase());
            i += 2;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// `toCamelStyleProp`.
fn to_camel_style_prop(name: &str) -> String {
    if name.starts_with("--") {
        return name.to_string();
    }
    if name == "cssFloat" {
        return "float".to_string();
    }
    kebab_to_camel(name)
}

/// `camelToKebab`: every ASCII uppercase char becomes `-` + lowercase.
fn camel_to_kebab(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

/// `styleNameToKebab`.
pub fn style_name_to_kebab(camel_name: &str) -> String {
    if camel_name.starts_with("--") {
        return camel_name.to_string();
    }
    if camel_name == "cssFloat" {
        return "float".to_string();
    }
    let kebab = camel_to_kebab(camel_name);
    if is_vendor_camel(camel_name) {
        format!("-{}", kebab)
    } else {
        kebab
    }
}

/// `canonicalStyleName`: standard names ASCII case-insensitive, `--custom`
/// names case-sensitive, vendor camel canonicalization, `cssFloat` /
/// `css-float` -> `float`.
pub fn canonical_style_name(raw: &str) -> String {
    let s = js_trim(raw);
    if s.starts_with("--") {
        return s.to_string();
    }
    let low = s.to_lowercase();
    if low == "cssfloat" || low == "css-float" {
        return "float".to_string();
    }
    if s.contains('-') {
        return to_camel_style_prop(&low);
    }
    if is_vendor_camel(s) {
        let mut chars = s.chars();
        let first = chars.next().unwrap_or(' ');
        return format!("{}{}", first.to_ascii_uppercase(), chars.as_str());
    }
    if is_ascii_upper_word(s) || is_capitalized_word(s) {
        return s.to_lowercase();
    }
    to_camel_style_prop(s)
}

/// `normalizePriority`: trimmed ASCII case-insensitive `important`.
pub fn normalize_priority(priority: &str) -> String {
    if js_trim(priority).to_lowercase() == "important" {
        "important".to_string()
    } else {
        String::new()
    }
}

// ---------------------------------------------------------------------------
// Shorthand table (SHORTHAND_LONGHANDS / BOX_LONGHANDS)
// ---------------------------------------------------------------------------

const MARGIN_LONGHANDS: [&str; 4] = ["marginTop", "marginRight", "marginBottom", "marginLeft"];
const PADDING_LONGHANDS: [&str; 4] = [
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
];
const INSET_LONGHANDS: [&str; 4] = ["top", "right", "bottom", "left"];
const BORDER_WIDTH_LONGHANDS: [&str; 4] = [
    "borderTopWidth",
    "borderRightWidth",
    "borderBottomWidth",
    "borderLeftWidth",
];
const BORDER_STYLE_LONGHANDS: [&str; 4] = [
    "borderTopStyle",
    "borderRightStyle",
    "borderBottomStyle",
    "borderLeftStyle",
];
const BORDER_COLOR_LONGHANDS: [&str; 4] = [
    "borderTopColor",
    "borderRightColor",
    "borderBottomColor",
    "borderLeftColor",
];
const BORDER_RADIUS_LONGHANDS: [&str; 4] = [
    "borderTopLeftRadius",
    "borderTopRightRadius",
    "borderBottomRightRadius",
    "borderBottomLeftRadius",
];
const OVERFLOW_LONGHANDS: [&str; 2] = ["overflowX", "overflowY"];
const GAP_LONGHANDS: [&str; 2] = ["rowGap", "columnGap"];
const BACKGROUND_LONGHANDS: [&str; 9] = [
    "backgroundImage",
    "backgroundPositionX",
    "backgroundPositionY",
    "backgroundSize",
    "backgroundRepeat",
    "backgroundAttachment",
    "backgroundOrigin",
    "backgroundClip",
    "backgroundColor",
];
const BORDER_LONGHANDS: [&str; 12] = [
    "borderTopWidth",
    "borderTopStyle",
    "borderTopColor",
    "borderRightWidth",
    "borderRightStyle",
    "borderRightColor",
    "borderBottomWidth",
    "borderBottomStyle",
    "borderBottomColor",
    "borderLeftWidth",
    "borderLeftStyle",
    "borderLeftColor",
];
const BORDER_TOP_LONGHANDS: [&str; 3] =
    ["borderTopWidth", "borderTopStyle", "borderTopColor"];
const BORDER_RIGHT_LONGHANDS: [&str; 3] = [
    "borderRightWidth",
    "borderRightStyle",
    "borderRightColor",
];
const BORDER_BOTTOM_LONGHANDS: [&str; 3] = [
    "borderBottomWidth",
    "borderBottomStyle",
    "borderBottomColor",
];
const BORDER_LEFT_LONGHANDS: [&str; 3] = [
    "borderLeftWidth",
    "borderLeftStyle",
    "borderLeftColor",
];

/// `shorthandLonghands`: the longhand camel names of a shorthand property.
pub fn shorthand_longhands(camel_name: &str) -> Option<&'static [&'static str]> {
    match camel_name {
        "margin" => Some(&MARGIN_LONGHANDS),
        "padding" => Some(&PADDING_LONGHANDS),
        "inset" => Some(&INSET_LONGHANDS),
        "borderWidth" => Some(&BORDER_WIDTH_LONGHANDS),
        "borderStyle" => Some(&BORDER_STYLE_LONGHANDS),
        "borderColor" => Some(&BORDER_COLOR_LONGHANDS),
        "borderRadius" => Some(&BORDER_RADIUS_LONGHANDS),
        "overflow" => Some(&OVERFLOW_LONGHANDS),
        "gap" => Some(&GAP_LONGHANDS),
        "background" => Some(&BACKGROUND_LONGHANDS),
        "border" => Some(&BORDER_LONGHANDS),
        "borderTop" => Some(&BORDER_TOP_LONGHANDS),
        "borderRight" => Some(&BORDER_RIGHT_LONGHANDS),
        "borderBottom" => Some(&BORDER_BOTTOM_LONGHANDS),
        "borderLeft" => Some(&BORDER_LEFT_LONGHANDS),
        _ => None,
    }
}

fn is_radius_longhand(camel_name: &str) -> bool {
    BORDER_RADIUS_LONGHANDS.contains(&camel_name)
}

// ---------------------------------------------------------------------------
// Shorthand expansion (expandShorthandValue and helpers)
// ---------------------------------------------------------------------------

/// `expandBoxTokens`: 1-4 tokens -> `[top, right, bottom, left]`.
fn expand_box_tokens(tokens: &[String]) -> Option<[String; 4]> {
    if tokens.is_empty() || tokens.len() > 4 {
        return None;
    }
    let a = tokens[0].clone();
    match tokens.len() {
        1 => Some([a.clone(), a.clone(), a.clone(), a]),
        2 => {
            let b = tokens[1].clone();
            Some([a.clone(), b.clone(), a, b])
        }
        3 => {
            let b = tokens[1].clone();
            let c = tokens[2].clone();
            Some([a, b.clone(), c, b])
        }
        _ => Some([
            tokens[0].clone(),
            tokens[1].clone(),
            tokens[2].clone(),
            tokens[3].clone(),
        ]),
    }
}

/// `normalizeRadiusLonghandValue`: 1 token as-is; 2 tokens fold equal values,
/// otherwise `h v`; any other token count is `None`.
fn normalize_radius_longhand_value(value: &str) -> Result<Option<String>, u32> {
    let chars: Vec<char> = js_trim(value).chars().collect();
    let tokens = split_top_level_whitespace(&chars)?;
    if tokens.len() == 1 {
        return Ok(Some(tokens[0].clone()));
    }
    if tokens.len() == 2 {
        if tokens[0] == tokens[1] {
            return Ok(Some(tokens[0].clone()));
        }
        return Ok(Some(format!("{} {}", tokens[0], tokens[1])));
    }
    Ok(None)
}

const BORDER_STYLE_KEYWORDS: [&str; 10] = [
    "none", "hidden", "dotted", "dashed", "solid", "double", "groove", "ridge", "inset", "outset",
];
const BORDER_WIDTH_KEYWORDS: [&str; 3] = ["thin", "medium", "thick"];

const BG_REPEAT_KEYWORDS: [&str; 6] = [
    "repeat",
    "repeat-x",
    "repeat-y",
    "no-repeat",
    "space",
    "round",
];
const BG_ATTACHMENT_KEYWORDS: [&str; 3] = ["scroll", "fixed", "local"];
const BG_BOX_KEYWORDS: [&str; 4] = ["border-box", "padding-box", "content-box", "text"];
const BG_POSITION_KEYWORDS: [&str; 5] = ["left", "right", "top", "bottom", "center"];
const BG_SIZE_KEYWORDS: [&str; 2] = ["cover", "contain"];

/// `LENGTH_TOKEN_RE` / `BG_LENGTH_TOKEN_RE`:
/// `/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:[a-z%]+)?$/i`.
fn is_length_token(tok: &str) -> bool {
    let bytes = tok.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut i = 0usize;
    if bytes[i] == b'+' || bytes[i] == b'-' {
        i += 1;
    }
    let int_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - int_start;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == frac_start {
            return false;
        }
    } else if int_digits == 0 {
        return false;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        let save = i;
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            i = save;
        }
    }
    bytes[i..]
        .iter()
        .all(|b| b.is_ascii_alphabetic() || *b == b'%')
}

fn is_border_width_token(tok: &str) -> bool {
    if BORDER_WIDTH_KEYWORDS.contains(&tok.to_ascii_lowercase().as_str()) {
        return true;
    }
    is_length_token(tok)
}

fn is_border_color_token(tok: &str) -> bool {
    is_valid_longhand_value("borderTopColor", tok)
}

fn is_bg_position_token(tok: &str) -> bool {
    let low = tok.to_ascii_lowercase();
    BG_POSITION_KEYWORDS.contains(&low.as_str()) || is_length_token(tok)
}

fn is_bg_image_function(tok: &str) -> bool {
    let low = tok.to_ascii_lowercase();
    low.starts_with("url(")
        || low.contains("linear-gradient(")
        || low.contains("radial-gradient(")
        || low.contains("conic-gradient(")
        || low.starts_with("image-set(")
        || low.starts_with("cross-fade(")
        || low.starts_with("element(")
}

/// `expandBorderValue`: `border` / `borderTop|Right|Bottom|Left` triple.
fn expand_border_value(
    camel_name: &str,
    value: &str,
) -> Result<Option<Vec<(String, String)>>, u32> {
    let chars: Vec<char> = js_trim(value).chars().collect();
    let tokens = split_top_level_whitespace(&chars)?;
    if tokens.is_empty() || tokens.len() > 3 {
        return Ok(None);
    }
    let mut width = "medium".to_string();
    let mut style = "none".to_string();
    let mut color = "currentcolor".to_string();
    let mut has_width = false;
    let mut has_style = false;
    let mut has_color = false;
    for tok in &tokens {
        let low = tok.to_ascii_lowercase();
        if BORDER_STYLE_KEYWORDS.contains(&low.as_str()) {
            if has_style {
                return Ok(None);
            }
            style = tok.clone();
            has_style = true;
            continue;
        }
        if BORDER_WIDTH_KEYWORDS.contains(&low.as_str()) {
            if has_width {
                return Ok(None);
            }
            width = tok.clone();
            has_width = true;
            continue;
        }
        if is_border_width_token(tok) && !is_border_color_token(tok) {
            if has_width {
                return Ok(None);
            }
            width = tok.clone();
            has_width = true;
            continue;
        }
        if is_border_color_token(tok) {
            if has_color {
                return Ok(None);
            }
            color = tok.clone();
            has_color = true;
            continue;
        }
        if is_border_width_token(tok) {
            if has_width {
                return Ok(None);
            }
            width = tok.clone();
            has_width = true;
            continue;
        }
        return Ok(None);
    }
    let sides: Vec<&str> = if camel_name == "border" {
        vec!["Top", "Right", "Bottom", "Left"]
    } else {
        vec![&camel_name[6..]]
    };
    let mut out = Vec::with_capacity(sides.len() * 3);
    for side in sides {
        out.push((format!("border{}Width", side), width.clone()));
        out.push((format!("border{}Style", side), style.clone()));
        out.push((format!("border{}Color", side), color.clone()));
    }
    Ok(Some(out))
}

struct BgLayer {
    image: String,
    px: String,
    py: String,
    size: String,
    repeat: String,
    attachment: String,
    origin: String,
    clip: String,
    color: Option<String>,
}

/// `expandBackgroundValue`: comma-layer background shorthand -> 9 longhands.
fn expand_background_value(value: &str) -> Result<Option<Vec<(String, String)>>, u32> {
    let raw = js_trim(value);
    if raw.is_empty() {
        return Ok(None);
    }
    let layer_chars: Vec<char> = raw.chars().collect();
    let layers_raw = split_top_level_commas(&layer_chars)?;
    let layers: Vec<String> = layers_raw.iter().map(|s| js_trim(s).to_string()).collect();
    if layers.is_empty() || layers.iter().any(|l| l.is_empty()) {
        return Ok(None);
    }
    let mut layer_vals: Vec<BgLayer> = Vec::new();
    for (li, layer) in layers.iter().enumerate() {
        let is_last = li == layers.len() - 1;
        let lchars: Vec<char> = layer.chars().collect();
        let tokens = split_top_level_whitespace(&lchars)?;
        let mut image = "none".to_string();
        let mut has_image = false;
        let mut pos_tokens: Vec<String> = Vec::new();
        let mut size: Option<String> = None;
        let mut after_slash = false;
        let mut repeat: Vec<String> = Vec::new();
        let mut attachment: Option<String> = None;
        let mut boxes: Vec<String> = Vec::new();
        let mut color: Option<String> = None;
        let mut ti = 0usize;
        while ti < tokens.len() {
            let tok = tokens[ti].clone();
            if tok == "/" {
                if pos_tokens.is_empty() || size.is_some() {
                    return Ok(None);
                }
                after_slash = true;
                ti += 1;
                continue;
            }
            if after_slash {
                let size_low = size
                    .as_deref()
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if BG_SIZE_KEYWORDS.contains(&size_low.as_str()) {
                    return Ok(None);
                }
                let tok_low = tok.to_ascii_lowercase();
                let tok_size = BG_SIZE_KEYWORDS.contains(&tok_low.as_str())
                    || is_length_token(&tok)
                    || tok_low == "auto";
                if size.is_none() {
                    if !tok_size {
                        return Ok(None);
                    }
                    size = Some(tok.clone());
                    if BG_SIZE_KEYWORDS.contains(&tok_low.as_str()) {
                        after_slash = false;
                    }
                    ti += 1;
                    continue;
                }
                if tok_size {
                    let combined = format!("{} {}", size.as_deref().unwrap_or(""), tok);
                    size = Some(combined);
                    after_slash = false;
                    ti += 1;
                    continue;
                }
                after_slash = false;
                // Fall through: this token is re-processed as a normal
                // background component (JS fallthrough).
            }
            if !tok.contains('(') {
                if let Some(si) = tok.find('/') {
                    let before = &tok[..si];
                    let after = &tok[si + 1..];
                    if before.is_empty() || after.is_empty() || after.contains('/') {
                        return Ok(None);
                    }
                    if !is_bg_position_token(before) {
                        return Ok(None);
                    }
                    pos_tokens.push(before.to_string());
                    if pos_tokens.len() > 4 {
                        return Ok(None);
                    }
                    size = Some(after.to_string());
                    after_slash = true;
                    ti += 1;
                    continue;
                }
            }
            let low = tok.to_ascii_lowercase();
            if low == "none" || is_bg_image_function(&tok) {
                if has_image {
                    return Ok(None);
                }
                image = tok;
                has_image = true;
                ti += 1;
                continue;
            }
            if BG_ATTACHMENT_KEYWORDS.contains(&low.as_str()) {
                if attachment.is_some() {
                    return Ok(None);
                }
                attachment = Some(tok);
                ti += 1;
                continue;
            }
            if BG_BOX_KEYWORDS.contains(&low.as_str()) {
                if boxes.len() >= 2 {
                    return Ok(None);
                }
                boxes.push(tok);
                ti += 1;
                continue;
            }
            if BG_REPEAT_KEYWORDS.contains(&low.as_str()) {
                if repeat.len() >= 2 {
                    return Ok(None);
                }
                repeat.push(tok);
                ti += 1;
                continue;
            }
            if is_bg_position_token(&tok) {
                if pos_tokens.len() >= 4 {
                    return Ok(None);
                }
                pos_tokens.push(tok);
                ti += 1;
                continue;
            }
            if is_border_color_token(&tok) {
                if !is_last {
                    return Ok(None);
                }
                if color.is_some() {
                    return Ok(None);
                }
                color = Some(tok);
                ti += 1;
                continue;
            }
            return Ok(None);
        }
        if after_slash && size.is_none() {
            return Ok(None);
        }
        let mut px = "0%".to_string();
        let mut py = "0%".to_string();
        if !pos_tokens.is_empty() {
            let lows: Vec<String> = pos_tokens.iter().map(|t| t.to_ascii_lowercase()).collect();
            let is_len = |t: &str| {
                is_length_token(t)
                    && !BG_POSITION_KEYWORDS.contains(&t.to_ascii_lowercase().as_str())
            };
            if pos_tokens.len() == 1 {
                if lows[0] == "top" || lows[0] == "bottom" {
                    px = "center".to_string();
                    py = pos_tokens[0].clone();
                } else {
                    px = pos_tokens[0].clone();
                    py = "center".to_string();
                }
            } else if pos_tokens.len() == 2 {
                if lows[0] == "top" || lows[0] == "bottom" {
                    if lows[1] == "left" || lows[1] == "right" {
                        px = pos_tokens[1].clone();
                        py = pos_tokens[0].clone();
                    } else {
                        return Ok(None);
                    }
                } else if lows[1] == "left" || lows[1] == "right" {
                    return Ok(None);
                } else {
                    px = pos_tokens[0].clone();
                    py = pos_tokens[1].clone();
                }
            } else {
                let axis_of = |t: &str| -> char {
                    let l = t.to_ascii_lowercase();
                    match l.as_str() {
                        "left" | "right" => 'x',
                        "top" | "bottom" => 'y',
                        "center" => 'c',
                        _ => 'l',
                    }
                };
                let mut i = 0usize;
                let mut x_tok: Option<String> = None;
                let mut y_tok: Option<String> = None;
                let mut ok = true;
                while i < pos_tokens.len() {
                    let ax = axis_of(&pos_tokens[i]);
                    if ax == 'x' || ax == 'y' {
                        let mut v = pos_tokens[i].clone();
                        if i + 1 < pos_tokens.len() && is_len(&pos_tokens[i + 1]) {
                            v = format!("{} {}", v, pos_tokens[i + 1]);
                            i += 1;
                        }
                        if ax == 'x' {
                            if x_tok.is_some() {
                                ok = false;
                                break;
                            }
                            x_tok = Some(v);
                        } else {
                            if y_tok.is_some() {
                                ok = false;
                                break;
                            }
                            y_tok = Some(v);
                        }
                    } else if ax == 'c' {
                        if x_tok.is_none() {
                            x_tok = Some(pos_tokens[i].clone());
                        } else if y_tok.is_none() {
                            y_tok = Some(pos_tokens[i].clone());
                        } else {
                            ok = false;
                            break;
                        }
                    } else {
                        ok = false;
                        break;
                    }
                    i += 1;
                }
                if !ok || x_tok.is_none() || y_tok.is_none() {
                    return Ok(None);
                }
                px = x_tok.unwrap_or_default();
                py = y_tok.unwrap_or_default();
            }
        }
        layer_vals.push(BgLayer {
            image,
            px,
            py,
            size: size.unwrap_or_else(|| "auto".to_string()),
            repeat: if repeat.is_empty() {
                "repeat".to_string()
            } else {
                repeat.join(" ")
            },
            attachment: attachment.unwrap_or_else(|| "scroll".to_string()),
            origin: if boxes.is_empty() {
                "border-box".to_string()
            } else {
                boxes[0].clone()
            },
            clip: if boxes.len() > 1 {
                boxes[1].clone()
            } else if boxes.len() == 1 {
                boxes[0].clone()
            } else {
                "border-box".to_string()
            },
            color: if is_last {
                Some(color.unwrap_or_else(|| "transparent".to_string()))
            } else {
                None
            },
        });
    }
    let join = |f: fn(&BgLayer) -> &str| -> String {
        layer_vals
            .iter()
            .map(|l| f(l))
            .collect::<Vec<&str>>()
            .join(", ")
    };
    let last_color = layer_vals
        .last()
        .and_then(|l| l.color.clone())
        .unwrap_or_else(|| "transparent".to_string());
    Ok(Some(vec![
        ("backgroundImage".to_string(), join(|l| &l.image)),
        ("backgroundPositionX".to_string(), join(|l| &l.px)),
        ("backgroundPositionY".to_string(), join(|l| &l.py)),
        ("backgroundSize".to_string(), join(|l| &l.size)),
        ("backgroundRepeat".to_string(), join(|l| &l.repeat)),
        (
            "backgroundAttachment".to_string(),
            join(|l| &l.attachment),
        ),
        ("backgroundOrigin".to_string(), join(|l| &l.origin)),
        ("backgroundClip".to_string(), join(|l| &l.clip)),
        ("backgroundColor".to_string(), last_color),
    ]))
}

/// `expandShorthandValue`: shorthand camel name + raw value -> longhand
/// `(name, value)` pairs; `None` when invalid / not a shorthand.
fn expand_shorthand_value(
    camel_name: &str,
    value: &str,
) -> Result<Option<Vec<(String, String)>>, u32> {
    let longhands = match shorthand_longhands(camel_name) {
        Some(l) => l,
        None => return Ok(None),
    };
    if camel_name == "background" {
        return expand_background_value(value);
    }
    let raw = js_trim(value);
    if camel_name == "gap" {
        let chars: Vec<char> = raw.chars().collect();
        let tokens = split_top_level_whitespace(&chars)?;
        if tokens.is_empty() || tokens.len() > 2 {
            return Ok(None);
        }
        let pair = if tokens.len() == 1 {
            vec![tokens[0].clone(), tokens[0].clone()]
        } else {
            tokens
        };
        return Ok(Some(
            longhands
                .iter()
                .enumerate()
                .map(|(i, n)| (n.to_string(), pair[i].clone()))
                .collect(),
        ));
    }
    if camel_name == "border"
        || camel_name == "borderTop"
        || camel_name == "borderRight"
        || camel_name == "borderBottom"
        || camel_name == "borderLeft"
    {
        return expand_border_value(camel_name, value);
    }
    if camel_name == "borderRadius" {
        let rchars: Vec<char> = raw.chars().collect();
        match split_top_level_slash(&rchars)? {
            SlashSplit::Invalid => return Ok(None),
            SlashSplit::None => {
                let tokens = split_top_level_whitespace(&rchars)?;
                let quad = match expand_box_tokens(&tokens) {
                    Some(q) => q,
                    None => return Ok(None),
                };
                return Ok(Some(
                    longhands
                        .iter()
                        .enumerate()
                        .map(|(i, n)| (n.to_string(), quad[i].clone()))
                        .collect(),
                ));
            }
            SlashSplit::Pair(h_text, v_text) => {
                let h_chars: Vec<char> = js_trim(&h_text).chars().collect();
                let v_chars: Vec<char> = js_trim(&v_text).chars().collect();
                let h_quad = match expand_box_tokens(&split_top_level_whitespace(&h_chars)?) {
                    Some(q) => q,
                    None => return Ok(None),
                };
                let v_quad = match expand_box_tokens(&split_top_level_whitespace(&v_chars)?) {
                    Some(q) => q,
                    None => return Ok(None),
                };
                return Ok(Some(
                    longhands
                        .iter()
                        .enumerate()
                        .map(|(i, n)| {
                            let v = if h_quad[i] == v_quad[i] {
                                h_quad[i].clone()
                            } else {
                                format!("{} {}", h_quad[i], v_quad[i])
                            };
                            (n.to_string(), v)
                        })
                        .collect(),
                ));
            }
        }
    }
    let chars: Vec<char> = raw.chars().collect();
    let tokens = split_top_level_whitespace(&chars)?;
    if camel_name == "overflow" {
        if tokens.is_empty() || tokens.len() > 2 {
            return Ok(None);
        }
        let pair = if tokens.len() == 1 {
            vec![tokens[0].clone(), tokens[0].clone()]
        } else {
            tokens
        };
        return Ok(Some(
            longhands
                .iter()
                .enumerate()
                .map(|(i, n)| (n.to_string(), pair[i].clone()))
                .collect(),
        ));
    }
    let quad = match expand_box_tokens(&tokens) {
        Some(q) => q,
        None => return Ok(None),
    };
    Ok(Some(
        longhands
            .iter()
            .enumerate()
            .map(|(i, n)| (n.to_string(), quad[i].clone()))
            .collect(),
    ))
}

// ---------------------------------------------------------------------------
// Entries, serialization (_applyCssText / _setProp / serializeEntries)
// ---------------------------------------------------------------------------

/// One stored inline declaration (camelCase name, raw value, priority
/// `""` or `"important"`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InlineEntry {
    pub name: String,
    pub value: String,
    pub priority: String,
}

fn format_entry(e: &InlineEntry) -> String {
    format!(
        "{}: {}{}",
        style_name_to_kebab(&e.name),
        e.value,
        if e.priority.is_empty() {
            ""
        } else {
            " !important"
        }
    )
}

/// `serializeEntries`: used for the shorthand same-value no-change check.
pub fn serialize_entries(entries: &[InlineEntry]) -> Result<String, u32> {
    let bg_at = entries.iter().position(|e| e.name == "backgroundImage");
    if bg_at.is_none() {
        return Ok(entries
            .iter()
            .map(format_entry)
            .collect::<Vec<String>>()
            .join("; "));
    }
    let names = BACKGROUND_LONGHANDS;
    let mut hits: Vec<Option<&InlineEntry>> = Vec::with_capacity(9);
    for nm in names {
        hits.push(entries.iter().find(|e| e.name == nm));
    }
    let synth = if hits.iter().any(|h| h.is_none()) {
        None
    } else {
        let prio = hits[0].map(|h| h.priority.clone()).unwrap_or_default();
        if !hits
            .iter()
            .all(|h| h.map(|e| e.priority == prio).unwrap_or(false))
        {
            None
        } else {
            let mut lists: Vec<Vec<String>> = Vec::with_capacity(8);
            let mut ok = true;
            for h in hits.iter().take(8) {
                let val = h.map(|e| e.value.as_str()).unwrap_or("");
                let chars: Vec<char> = val.chars().collect();
                match split_top_level_commas(&chars) {
                    Ok(parts) => lists.push(parts.iter().map(|s| js_trim(s).to_string()).collect()),
                    Err(e) => return Err(e),
                }
            }
            let n = lists[0].len();
            for list in lists.iter_mut() {
                if list.len() > n {
                    ok = false;
                    break;
                }
                while list.len() < n {
                    let first = list[0].clone();
                    list.push(first);
                }
            }
            if !ok || n == 0 {
                None
            } else {
                let mut layers: Vec<String> = Vec::with_capacity(n);
                for li in 0..n {
                    let img = &lists[0][li];
                    let px = &lists[1][li];
                    let py = &lists[2][li];
                    let sz = &lists[3][li];
                    let rep = &lists[4][li];
                    let att = &lists[5][li];
                    let org = &lists[6][li];
                    let clp = &lists[7][li];
                    let mut parts: Vec<String> = Vec::new();
                    if img != "none" {
                        parts.push(img.clone());
                    }
                    if !(px == "0%" && py == "0%") {
                        let mut pos = if py == "center" {
                            px.clone()
                        } else {
                            format!("{} {}", px, py)
                        };
                        if sz != "auto" {
                            pos = format!("{} / {}", pos, sz);
                        }
                        parts.push(pos);
                    } else if sz != "auto" {
                        parts.push(format!("0% 0% / {}", sz));
                    }
                    if rep != "repeat" {
                        parts.push(rep.clone());
                    }
                    if att != "scroll" {
                        parts.push(att.clone());
                    }
                    if !(org == "border-box" && clp == "border-box") {
                        if org == clp {
                            parts.push(org.clone());
                        } else {
                            parts.push(org.clone());
                            parts.push(clp.clone());
                        }
                    }
                    let color_val = hits[8].map(|e| e.value.as_str()).unwrap_or("transparent");
                    if li == n - 1 && color_val != "transparent" {
                        parts.push(color_val.to_string());
                    }
                    layers.push(if parts.is_empty() {
                        "none".to_string()
                    } else {
                        parts.join(" ")
                    });
                }
                Some((layers.join(", "), prio))
            }
        }
    };
    if let Some((value, prio)) = synth {
        let mut out: Vec<String> = Vec::new();
        let mut placed = false;
        for e in entries {
            if BACKGROUND_LONGHANDS.contains(&e.name.as_str()) {
                if !placed {
                    out.push(format!(
                        "background: {}{}",
                        value,
                        if prio.is_empty() { "" } else { " !important" }
                    ));
                    placed = true;
                }
                continue;
            }
            out.push(format_entry(e));
        }
        return Ok(out.join("; "));
    }
    Ok(entries
        .iter()
        .map(format_entry)
        .collect::<Vec<String>>()
        .join("; "))
}

/// `_expandForWrite`: expand a shorthand value and validate every longhand
/// unless the whole declaration is dynamic / CSS-wide.
fn expand_for_write(
    camel_name: &str,
    value: &str,
    priority: &str,
) -> Result<Option<Vec<InlineEntry>>, u32> {
    let expanded = match expand_shorthand_value(camel_name, value)? {
        Some(e) => e,
        None => return Ok(None),
    };
    if !is_dynamic_declaration_value(value) {
        for (name, v) in &expanded {
            if !is_valid_longhand_value(name, v) {
                return Ok(None);
            }
        }
    }
    let prio = normalize_priority(priority);
    Ok(Some(
        expanded
            .into_iter()
            .map(|(name, v)| InlineEntry {
                name,
                value: v,
                priority: prio.clone(),
            })
            .collect(),
    ))
}

/// Apply `cssText` (`parseCssText` + `_applyCssText`) to a fresh entry list.
fn apply_css_text(text: &str) -> Result<Vec<InlineEntry>, u32> {
    let chars: Vec<char> = text.chars().collect();
    let cleaned = strip_css_comments(&chars);
    let cleaned_chars: Vec<char> = cleaned.chars().collect();
    let chunks = split_top_level_semicolons(&cleaned_chars)?;
    let mut next: Vec<InlineEntry> = Vec::new();
    for chunk in chunks {
        let t = js_trim(&chunk);
        if t.is_empty() {
            continue;
        }
        let tchars: Vec<char> = t.chars().collect();
        let idx = match index_of_top_level_colon(&tchars)? {
            Some(i) => i,
            None => continue,
        };
        let raw_name: String = tchars[..idx].iter().collect();
        let raw_name = js_trim(&raw_name);
        if raw_name.is_empty() || has_js_ws(raw_name) {
            continue;
        }
        let (value, priority) = split_trailing_important(&tchars[idx + 1..]);
        if value.is_empty() {
            continue;
        }
        let name = canonical_style_name(raw_name);
        if shorthand_longhands(&name).is_some() {
            let expanded = match expand_for_write(&name, &value, priority)? {
                Some(e) => e,
                None => continue,
            };
            for e in expanded {
                if let Some(at) = next.iter().position(|x| x.name == e.name) {
                    next[at] = e;
                } else {
                    next.push(e);
                    if next.len() > MAX_ENTRIES {
                        return Err(INLINE_ERR_LIMIT);
                    }
                }
            }
        } else {
            if !is_valid_longhand_value(&name, &value) {
                continue;
            }
            let entry = InlineEntry {
                name: name.clone(),
                value,
                priority: priority.to_string(),
            };
            if let Some(at) = next.iter().position(|x| x.name == name) {
                next[at] = entry;
            } else {
                next.push(entry);
                if next.len() > MAX_ENTRIES {
                    return Err(INLINE_ERR_LIMIT);
                }
            }
        }
    }
    Ok(next)
}

fn pool_bytes(entries: &[InlineEntry]) -> usize {
    entries
        .iter()
        .map(|e| e.name.len() + e.value.len() + e.priority.len())
        .sum()
}

fn commit_entries(state: &mut abi_state::InlineState, next: Vec<InlineEntry>) -> Result<(), u32> {
    if next.len() > MAX_ENTRIES || pool_bytes(&next) > MAX_POOL_BYTES {
        return Err(INLINE_ERR_LIMIT);
    }
    state.entries = next;
    state.rebuild_buffers();
    state.entry_stride = ENTRY_STRIDE_U32;
    Ok(())
}

/// `_setProp` on the thread-local state; returns the typed status.
fn set_prop_impl(
    state: &mut abi_state::InlineState,
    camel_name: &str,
    mut value: String,
    prio: String,
) -> u32 {
    if js_trim(&value).is_empty() {
        value.clear();
    }
    if is_radius_longhand(camel_name) && !value.is_empty() {
        match normalize_radius_longhand_value(&value) {
            Ok(Some(norm)) => value = norm,
            Ok(None) => {
                state.error_code = INLINE_ERR_INVALID;
                return INLINE_ERR_INVALID;
            }
            Err(e) => {
                state.fail_closed(e);
                return e;
            }
        }
    }
    if let Some(longhands) = shorthand_longhands(camel_name) {
        if value.is_empty() {
            let before = state.entries.len();
            state
                .entries
                .retain(|e| !longhands.contains(&e.name.as_str()));
            if state.entries.len() == before {
                state.error_code = INLINE_NO_CHANGE;
                return INLINE_NO_CHANGE;
            }
            state.rebuild_buffers();
            state.entry_stride = ENTRY_STRIDE_U32;
            state.error_code = INLINE_OK;
            return INLINE_OK;
        }
        let expanded = match expand_for_write(camel_name, &value, &prio) {
            Ok(Some(e)) => e,
            Ok(None) => {
                state.error_code = INLINE_ERR_INVALID;
                return INLINE_ERR_INVALID;
            }
            Err(e) => {
                state.fail_closed(e);
                return e;
            }
        };
        let mut at: Option<usize> = None;
        let mut rest: Vec<InlineEntry> = Vec::with_capacity(state.entries.len());
        for e in &state.entries {
            if longhands.contains(&e.name.as_str()) {
                if at.is_none() {
                    at = Some(rest.len());
                }
                continue;
            }
            rest.push(e.clone());
        }
        let at = at.unwrap_or(rest.len());
        let mut next: Vec<InlineEntry> = Vec::with_capacity(rest.len() + expanded.len());
        next.extend(rest[..at].iter().cloned());
        next.extend(expanded);
        next.extend(rest[at..].iter().cloned());
        if next.len() > MAX_ENTRIES {
            state.fail_closed(INLINE_ERR_LIMIT);
            return INLINE_ERR_LIMIT;
        }
        let before_ser = match serialize_entries(&state.entries) {
            Ok(s) => s,
            Err(e) => {
                state.fail_closed(e);
                return e;
            }
        };
        let after_ser = match serialize_entries(&next) {
            Ok(s) => s,
            Err(e) => {
                state.fail_closed(e);
                return e;
            }
        };
        if before_ser == after_ser {
            state.error_code = INLINE_NO_CHANGE;
            return INLINE_NO_CHANGE;
        }
        if let Err(e) = commit_entries(state, next) {
            state.fail_closed(e);
            return e;
        }
        state.error_code = INLINE_OK;
        return INLINE_OK;
    }
    let idx = state.entries.iter().position(|e| e.name == camel_name);
    if value.is_empty() {
        match idx {
            None => {
                state.error_code = INLINE_NO_CHANGE;
                INLINE_NO_CHANGE
            }
            Some(i) => {
                state.entries.remove(i);
                state.rebuild_buffers();
                state.entry_stride = ENTRY_STRIDE_U32;
                state.error_code = INLINE_OK;
                INLINE_OK
            }
        }
    } else {
        if !is_valid_longhand_value(camel_name, &value) {
            state.error_code = INLINE_ERR_INVALID;
            return INLINE_ERR_INVALID;
        }
        if let Some(i) = idx {
            let cur = &state.entries[i];
            if cur.value == value && cur.priority == prio {
                state.error_code = INLINE_NO_CHANGE;
                return INLINE_NO_CHANGE;
            }
            state.entries[i] = InlineEntry {
                name: camel_name.to_string(),
                value,
                priority: prio,
            };
            state.rebuild_buffers();
            state.entry_stride = ENTRY_STRIDE_U32;
            state.error_code = INLINE_OK;
            INLINE_OK
        } else {
            if state.entries.len() + 1 > MAX_ENTRIES {
                state.fail_closed(INLINE_ERR_LIMIT);
                return INLINE_ERR_LIMIT;
            }
            state.entries.push(InlineEntry {
                name: camel_name.to_string(),
                value,
                priority: prio,
            });
            state.rebuild_buffers();
            state.entry_stride = ENTRY_STRIDE_U32;
            state.error_code = INLINE_OK;
            INLINE_OK
        }
    }
}

// ---------------------------------------------------------------------------
// Public Rust entry points (called by the `abi.rs` exports)
// ---------------------------------------------------------------------------

/// `air_style_inline_parse_css_text` core: replace the thread-local entries
/// with the applied `cssText` declarations. Returns the typed status.
pub fn parse_css_text_state(text: &str) -> u32 {
    if js_trim(text).is_empty() {
        abi_state::fail_closed(INLINE_ERR_EMPTY);
        return INLINE_ERR_EMPTY;
    }
    if text.len() > MAX_INPUT_BYTES {
        abi_state::fail_closed(INLINE_ERR_LIMIT);
        return INLINE_ERR_LIMIT;
    }
    let next = match apply_css_text(text) {
        Ok(n) => n,
        Err(e) => {
            abi_state::fail_closed(e);
            return e;
        }
    };
    if pool_bytes(&next) > MAX_POOL_BYTES {
        abi_state::fail_closed(INLINE_ERR_LIMIT);
        return INLINE_ERR_LIMIT;
    }
    abi_state::with_state(|state| {
        state.entries = next;
        state.rebuild_buffers();
        state.entry_stride = ENTRY_STRIDE_U32;
        state.error_code = INLINE_OK;
    });
    INLINE_OK
}

/// `air_style_inline_set_property` core: mirror `style.setProperty(name,
/// value, priority)` on the thread-local entries. Returns the typed status.
pub fn set_property_state(name: &str, value: &str, priority: &str) -> u32 {
    if name.len() + value.len() + priority.len() > MAX_INPUT_BYTES {
        abi_state::fail_closed(INLINE_ERR_LIMIT);
        return INLINE_ERR_LIMIT;
    }
    let camel = canonical_style_name(name);
    if camel.is_empty() {
        abi_state::with_state(|state| {
            state.error_code = INLINE_ERR_INVALID;
        });
        return INLINE_ERR_INVALID;
    }
    let prio = normalize_priority(priority);
    abi_state::with_state(|state| set_prop_impl(state, &camel, value.to_string(), prio))
}

/// `air_style_inline_validate_longhand` core: `1` when the declaration is
/// valid, `0` otherwise (mirror `isValidLonghandValue`).
pub fn validate_longhand_state(name: &str, value: &str) -> u32 {
    if name.len() + value.len() > MAX_INPUT_BYTES {
        abi_state::set_error(INLINE_ERR_LIMIT);
        return INLINE_ERR_LIMIT;
    }
    let ok = is_valid_longhand_value(name, value);
    abi_state::set_error(INLINE_OK);
    if ok {
        1
    } else {
        0
    }
}

/// `air_style_inline_is_dynamic` core: `1` for a CSS-wide keyword or a
/// leading dynamic function call, `0` otherwise (mirror
/// `isDynamicDeclarationValue`).
pub fn is_dynamic_state(text: &str) -> u32 {
    if text.len() > MAX_INPUT_BYTES {
        abi_state::set_error(INLINE_ERR_LIMIT);
        return INLINE_ERR_LIMIT;
    }
    let ok = is_dynamic_declaration_value(text);
    abi_state::set_error(INLINE_OK);
    if ok {
        1
    } else {
        0
    }
}

/// Thread-local last-result state for the `inline-parse` ABI (no mutable
/// static globals; single-threaded on `wasm32-unknown-unknown`).
pub mod abi_state {
    use super::{InlineEntry, ENTRY_FLAG_CUSTOM, ENTRY_FLAG_IMPORTANT, ENTRY_STRIDE_U32};

    pub struct InlineState {
        /// Current entries (camelCase names).
        pub entries: Vec<InlineEntry>,
        /// Fixed-stride entry records (`8` u32 words per entry).
        pub entry_words: Vec<u32>,
        /// Deterministic UTF-8 string pool for entry name/value/priority.
        pub pool: Vec<u8>,
        /// `8` after a successful call, `0` before any call or after a
        /// fail-closed clear.
        pub entry_stride: u32,
        /// Status code of the last inline call (`0` = ok).
        pub error_code: u32,
    }

    impl Default for InlineState {
        fn default() -> Self {
            InlineState {
                entries: Vec::new(),
                entry_words: Vec::new(),
                pool: Vec::new(),
                entry_stride: 0,
                error_code: 0,
            }
        }
    }

    impl InlineState {
        /// Rebuild the entry records and string pool from `entries`
        /// (deterministic: entries in order, each entry appends name, value
        /// and non-empty priority UTF-8 bytes; empty strings use offset 0 /
        /// length 0).
        pub fn rebuild_buffers(&mut self) {
            self.entry_words.clear();
            self.pool.clear();
            self.entry_words
                .reserve(self.entries.len() * ENTRY_STRIDE_U32 as usize);
            for e in &self.entries {
                let name_off = self.pool.len() as u32;
                self.pool.extend_from_slice(e.name.as_bytes());
                let name_len = e.name.len() as u32;
                let value_off = self.pool.len() as u32;
                self.pool.extend_from_slice(e.value.as_bytes());
                let value_len = e.value.len() as u32;
                let (prio_off, prio_len) = if e.priority.is_empty() {
                    (0u32, 0u32)
                } else {
                    let off = self.pool.len() as u32;
                    self.pool.extend_from_slice(e.priority.as_bytes());
                    (off, e.priority.len() as u32)
                };
                let mut flags = 0u32;
                if !e.priority.is_empty() {
                    flags |= ENTRY_FLAG_IMPORTANT;
                }
                if e.name.starts_with("--") {
                    flags |= ENTRY_FLAG_CUSTOM;
                }
                self.entry_words.push(name_off);
                self.entry_words.push(name_len);
                self.entry_words.push(value_off);
                self.entry_words.push(value_len);
                self.entry_words.push(prio_off);
                self.entry_words.push(prio_len);
                self.entry_words.push(flags);
                self.entry_words.push(0);
            }
        }

        /// Fail-closed clear: drops every entry/buffer and records the
        /// status code.
        pub fn fail_closed(&mut self, code: u32) {
            self.entries.clear();
            self.entry_words.clear();
            self.pool.clear();
            self.entry_stride = 0;
            self.error_code = code;
        }
    }

    thread_local! {
        static INLINE_STATE: std::cell::RefCell<InlineState> =
            std::cell::RefCell::new(InlineState::default());
    }

    /// Materialize the thread-local inline state (embedder `init` hook).
    pub fn touch_state() {
        INLINE_STATE.with(|cell| {
            let _ = cell.borrow();
        });
    }

    pub fn with_state<R>(f: impl FnOnce(&mut InlineState) -> R) -> R {
        INLINE_STATE.with(|cell| f(&mut cell.borrow_mut()))
    }

    /// Fail-closed clear with a status code.
    pub fn fail_closed(code: u32) {
        with_state(|st| st.fail_closed(code));
    }

    /// Record a status code without touching the entry buffers.
    pub fn set_error(code: u32) {
        with_state(|st| st.error_code = code);
    }

    pub fn entry_count() -> u32 {
        with_state(|st| st.entries.len() as u32)
    }

    pub fn entry_stride() -> u32 {
        with_state(|st| st.entry_stride)
    }

    pub fn entry_ptr() -> u32 {
        with_state(|st| {
            if st.entry_words.is_empty() {
                0
            } else {
                st.entry_words.as_ptr() as usize as u32
            }
        })
    }

    pub fn text_pool_ptr() -> u32 {
        with_state(|st| {
            if st.pool.is_empty() {
                0
            } else {
                st.pool.as_ptr() as usize as u32
            }
        })
    }

    pub fn text_pool_len() -> u32 {
        with_state(|st| st.pool.len() as u32)
    }

    pub fn error_code() -> u32 {
        with_state(|st| st.error_code)
    }

    /// Native pointer analogue of [`entry_ptr`] for 64-bit Rust callers.
    pub fn entry_pointer() -> usize {
        with_state(|st| {
            if st.entry_words.is_empty() {
                0
            } else {
                st.entry_words.as_ptr() as usize
            }
        })
    }

    /// Test/embedding accessor (owned copy of the entries).
    pub fn entries() -> Vec<InlineEntry> {
        with_state(|st| st.entries.clone())
    }

    /// Test/embedding accessor (owned copy of the entry record words).
    pub fn entry_words() -> Vec<u32> {
        with_state(|st| st.entry_words.clone())
    }

    /// Test/embedding accessor (owned copy of the UTF-8 string pool).
    pub fn pool() -> Vec<u8> {
        with_state(|st| st.pool.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inline_grammar::LONGHAND_GRAMMAR_PROPERTIES;

    fn fresh_thread(f: impl FnOnce() + Send + 'static) {
        std::thread::spawn(f).join().expect("inline test thread panicked");
    }

    fn names_values() -> Vec<(String, String, String)> {
        abi_state::entries()
            .into_iter()
            .map(|e| (e.name, e.value, e.priority))
            .collect()
    }

    fn triple(name: &str, value: &str, prio: &str) -> (String, String, String) {
        (name.to_string(), value.to_string(), prio.to_string())
    }

    #[test]
    fn canonical_style_name_rules() {
        assert_eq!(canonical_style_name("COLOR"), "color");
        assert_eq!(canonical_style_name("Color"), "color");
        assert_eq!(canonical_style_name("font-weight"), "fontWeight");
        assert_eq!(canonical_style_name("FONT-WEIGHT"), "fontWeight");
        assert_eq!(canonical_style_name("webkitTransform"), "WebkitTransform");
        assert_eq!(canonical_style_name("-webkit-transform"), "WebkitTransform");
        assert_eq!(canonical_style_name("cssFloat"), "float");
        assert_eq!(canonical_style_name("css-float"), "float");
        assert_eq!(canonical_style_name("--MyVar"), "--MyVar");
        assert_eq!(canonical_style_name("  --x  "), "--x");
        assert_eq!(canonical_style_name("marginTop"), "marginTop");
        assert_eq!(style_name_to_kebab("WebkitTransform"), "-webkit-transform");
        assert_eq!(style_name_to_kebab("webkitTransform"), "-webkit-transform");
        assert_eq!(style_name_to_kebab("marginTop"), "margin-top");
    }

    #[test]
    fn parse_css_text_merges_and_validates() {
        fresh_thread(|| {
            assert_eq!(
                parse_css_text_state("color: red; margin: 1px 2px; margin-top: 3px;"),
                INLINE_OK
            );
            assert_eq!(
                names_values(),
                vec![
                    triple("color", "red", ""),
                    triple("marginTop", "3px", ""),
                    triple("marginRight", "2px", ""),
                    triple("marginBottom", "1px", ""),
                    triple("marginLeft", "2px", ""),
                ]
            );
            // Invalid declarations dropped, later overrides at first-seen.
            assert_eq!(
                parse_css_text_state(
                    "margin-top: banana; color: red !important; color: blue; width: 10;"
                ),
                INLINE_OK
            );
            assert_eq!(
                names_values(),
                vec![triple("color", "blue", ""),]
            );
            // Empty input -> typed empty status, fail-closed clear.
            assert_eq!(parse_css_text_state("   "), INLINE_ERR_EMPTY);
            assert_eq!(abi_state::entry_count(), 0);
            assert_eq!(abi_state::entry_stride(), 0);
            assert_eq!(abi_state::error_code(), INLINE_ERR_EMPTY);
        });
    }

    #[test]
    fn background_and_border_radius_expansion() {
        fresh_thread(|| {
            assert_eq!(
                parse_css_text_state(
                    "background: url(a.png) center / cover no-repeat, linear-gradient(red, blue) padding-box content-box fixed #fff"
                ),
                INLINE_OK
            );
            assert_eq!(
                names_values(),
                vec![
                    triple("backgroundImage", "url(a.png), linear-gradient(red, blue)", ""),
                    triple("backgroundPositionX", "center, 0%", ""),
                    triple("backgroundPositionY", "center, 0%", ""),
                    triple("backgroundSize", "cover, auto", ""),
                    triple("backgroundRepeat", "no-repeat, repeat", ""),
                    triple("backgroundAttachment", "scroll, fixed", ""),
                    triple("backgroundOrigin", "border-box, padding-box", ""),
                    triple("backgroundClip", "border-box, content-box", ""),
                    triple("backgroundColor", "#fff", ""),
                ]
            );
            assert_eq!(parse_css_text_state("border-radius: 1px 2px / 3px"), INLINE_OK);
            assert_eq!(
                names_values(),
                vec![
                    triple("borderTopLeftRadius", "1px 3px", ""),
                    triple("borderTopRightRadius", "2px 3px", ""),
                    triple("borderBottomRightRadius", "1px 3px", ""),
                    triple("borderBottomLeftRadius", "2px 3px", ""),
                ]
            );
        });
    }

    #[test]
    fn set_property_semantics() {
        fresh_thread(|| {
            assert_eq!(parse_css_text_state("color: red;"), INLINE_OK);
            // Same value -> no change.
            assert_eq!(set_property_state("color", "red", ""), INLINE_NO_CHANGE);
            // Invalid ignored, unchanged output.
            assert_eq!(
                set_property_state("marginTop", "banana", ""),
                INLINE_ERR_INVALID
            );
            assert_eq!(abi_state::entry_count(), 1);
            // Shorthand placement at first replaced longhand index.
            assert_eq!(
                parse_css_text_state("margin-top: 1px; color: red; margin-left: 2px;"),
                INLINE_OK
            );
            assert_eq!(set_property_state("margin", "4px", "IMPORTANT"), INLINE_OK);
            assert_eq!(
                names_values(),
                vec![
                    triple("marginTop", "4px", "important"),
                    triple("marginRight", "4px", "important"),
                    triple("marginBottom", "4px", "important"),
                    triple("marginLeft", "4px", "important"),
                    triple("color", "red", ""),
                ]
            );
            // Clearing an absent property -> no change.
            assert_eq!(
                set_property_state("padding", "  ", ""),
                INLINE_NO_CHANGE
            );
            // Shorthand clear removes every longhand.
            assert_eq!(set_property_state("margin", "", ""), INLINE_OK);
            assert_eq!(names_values(), vec![triple("color", "red", "")]);
            // Dynamic pass-through skips per-longhand validation.
            assert_eq!(set_property_state("margin", "var(--x)", ""), INLINE_OK);
            assert_eq!(abi_state::entry_count(), 5);
            assert_eq!(
                set_property_state("borderTopLeftRadius", "1px 1px", ""),
                INLINE_OK
            );
            let e = abi_state::entries();
            assert_eq!(e[5].value, "1px");
        });
    }

    #[test]
    fn grammar_properties_and_dynamic_predicates() {
        fresh_thread(|| {
            for name in LONGHAND_GRAMMAR_PROPERTIES {
                assert_eq!(
                    validate_longhand_state(name, "inherit"),
                    1,
                    "{name} must accept CSS-wide keywords"
                );
            }
            assert_eq!(validate_longhand_state("marginTop", "banana"), 0);
            assert_eq!(validate_longhand_state("marginTop", "10px"), 1);
            assert_eq!(is_dynamic_state("var(--x)"), 1);
            assert_eq!(is_dynamic_state("revert-layer"), 1);
            assert_eq!(is_dynamic_state("red"), 0);
        });
    }

    #[test]
    fn string_pool_and_record_layout() {
        fresh_thread(|| {
            assert_eq!(
                parse_css_text_state("color: red !important; --X: 1;"),
                INLINE_OK
            );
            let words = abi_state::entry_words();
            let pool = abi_state::pool();
            assert_eq!(words.len(), 16);
            assert_eq!(abi_state::entry_stride(), ENTRY_STRIDE_U32);
            assert_eq!(abi_state::entry_count(), 2);
            // Entry 0: color / red / important.
            let n_off = words[0] as usize;
            let n_len = words[1] as usize;
            let v_off = words[2] as usize;
            let v_len = words[3] as usize;
            let p_off = words[4] as usize;
            let p_len = words[5] as usize;
            assert_eq!(&pool[n_off..n_off + n_len], b"color");
            assert_eq!(&pool[v_off..v_off + v_len], b"red");
            assert_eq!(&pool[p_off..p_off + p_len], b"important");
            assert_eq!(words[6], ENTRY_FLAG_IMPORTANT);
            assert_eq!(words[7], 0);
            // Entry 1: --X custom property (case preserved).
            let n_off = words[8] as usize;
            let n_len = words[9] as usize;
            assert_eq!(&pool[n_off..n_off + n_len], b"--X");
            assert_eq!(words[14], ENTRY_FLAG_CUSTOM);
            assert_eq!(words[12], 0);
            assert_eq!(words[13], 0);
            assert_eq!(abi_state::text_pool_len() as usize, pool.len());
        });
    }

    #[test]
    fn state_is_thread_local() {
        fresh_thread(|| {
            assert_eq!(parse_css_text_state("color: red"), INLINE_OK);
            let (count, stride, err) = std::thread::spawn(|| {
                (
                    abi_state::entry_count(),
                    abi_state::entry_stride(),
                    abi_state::error_code(),
                )
            })
            .join()
            .unwrap();
            assert_eq!((count, stride, err), (0, 0, 0));
        });
    }
}

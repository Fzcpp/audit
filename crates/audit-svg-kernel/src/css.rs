//! Byte-parity port of the CSS/URL sanitizer helpers in
//! `src/air-svg/serialize.mjs`: comment stripping, CSS escape decoding, URL
//! token scanning/masking, resource-function validation, paint/declaration
//! sanitizers, paint-server fallback recovery and `var()` token resolution /
//! `<style>` rewriting.

use std::collections::HashMap;

use crate::text::{
    has_at_import, has_expression_call, has_script_scheme, has_script_scheme_anchored,
    has_var_token, has_xml_invalid_char, is_custom_prop_name, is_ident_name, is_js_space, js_trim,
    js_to_lower, xml_safe_text,
};

/// `CssUrl` scan record; `start`/`end` are char indices into the scanned text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CssUrl {
    pub target: String,
    pub malformed: bool,
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, Default)]
pub struct CssUrlScan {
    pub urls: Vec<CssUrl>,
    pub malformed: bool,
}

fn to_chars(s: &str) -> Vec<char> {
    s.chars().collect()
}

fn chars_to_string(chars: &[char]) -> String {
    chars.iter().collect()
}

fn find_ci_chars(chars: &[char], from: usize, needle: &str) -> Option<usize> {
    let n: Vec<char> = needle.chars().collect();
    if n.is_empty() {
        return Some(from.min(chars.len()));
    }
    if from + n.len() > chars.len() {
        return None;
    }
    for i in from..=(chars.len() - n.len()) {
        let mut ok = true;
        for (k, nc) in n.iter().enumerate() {
            if !chars[i + k].eq_ignore_ascii_case(nc) {
                ok = false;
                break;
            }
        }
        if ok {
            return Some(i);
        }
    }
    None
}

pub(crate) fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-' || (c as u32) >= 0x80
}

fn newline_len(chars: &[char], i: usize) -> usize {
    match chars.get(i) {
        Some('\r') => {
            if chars.get(i + 1) == Some(&'\n') {
                2
            } else {
                1
            }
        }
        Some('\n') | Some('\x0c') => 1,
        _ => 0,
    }
}

fn is_valid_escape_at(chars: &[char], i: usize) -> bool {
    chars.get(i) == Some(&'\\') && i + 1 < chars.len() && newline_len(chars, i + 1) == 0
}

fn consume_escape_end(chars: &[char], i: usize) -> usize {
    let len = chars.len();
    let next = match chars.get(i + 1) {
        Some(c) => *c,
        None => return i + 1,
    };
    if next == '\r' {
        return if chars.get(i + 2) == Some(&'\n') {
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
        let mut count = 0;
        while j < len && count < 6 && chars[j].is_ascii_hexdigit() {
            j += 1;
            count += 1;
        }
        if j < len {
            if chars[j] == '\r' && chars.get(j + 1) == Some(&'\n') {
                j += 2;
            } else if matches!(chars[j], ' ' | '\t' | '\n' | '\r' | '\x0c') {
                j += 1;
            }
        }
        return j;
    }
    i + 2
}

fn is_ident_start_at(chars: &[char], i: usize) -> bool {
    let ch = match chars.get(i) {
        Some(c) => *c,
        None => return false,
    };
    let code = ch as u32;
    if ch.is_ascii_alphabetic() || ch == '_' || code >= 0x80 {
        return true;
    }
    if ch == '-' {
        let next = match chars.get(i + 1) {
            Some(c) => *c,
            None => return false,
        };
        if next == '-' || next == '_' || next.is_ascii_alphabetic() || (next as u32) >= 0x80 {
            return true;
        }
        return is_valid_escape_at(chars, i + 1);
    }
    is_valid_escape_at(chars, i)
}

fn consume_ident_end(chars: &[char], i: usize) -> usize {
    let len = chars.len();
    let mut j = i;
    while j < len {
        if is_valid_escape_at(chars, j) {
            j = consume_escape_end(chars, j);
            continue;
        }
        let ch = chars[j];
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || (ch as u32) >= 0x80 {
            j += 1;
            continue;
        }
        break;
    }
    j
}

/// `stripCssComments(text)`.
pub fn strip_css_comments(text: &str) -> String {
    let chars = to_chars(text);
    let len = chars.len();
    let mut out: Vec<char> = Vec::new();
    let mut i = 0;
    while i < len {
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let q = ch;
            out.push(ch);
            i += 1;
            while i < len {
                let c = chars[i];
                if c == '\\' {
                    let end = consume_escape_end(&chars, i);
                    out.extend_from_slice(&chars[i..end]);
                    i = end;
                    continue;
                }
                if c == q {
                    out.push(c);
                    i += 1;
                    break;
                }
                if newline_len(&chars, i) > 0 {
                    break;
                }
                out.push(c);
                i += 1;
            }
            continue;
        }
        if ch == '/' && chars.get(i + 1) == Some(&'*') {
            let mut found: Option<usize> = None;
            let mut k = i + 2;
            while k + 1 < len {
                if chars[k] == '*' && chars[k + 1] == '/' {
                    found = Some(k);
                    break;
                }
                k += 1;
            }
            match found {
                Some(end) => {
                    i = end + 2;
                    continue;
                }
                None => break,
            }
        }
        if is_ident_start_at(&chars, i) {
            let ident_end = consume_ident_end(&chars, i);
            if ident_end < len && chars[ident_end] == '(' {
                let ident: String = chars[i..ident_end].iter().collect();
                if js_to_lower(&decode_css_escapes(&ident)) == "url" {
                    let mut look = ident_end + 1;
                    while look < len {
                        let nl = newline_len(&chars, look);
                        if nl > 0 {
                            look += nl;
                        } else if chars[look] == ' ' || chars[look] == '\t' {
                            look += 1;
                        } else {
                            break;
                        }
                    }
                    let quoted = look < len && (chars[look] == '"' || chars[look] == '\'');
                    if !quoted {
                        let mut j = ident_end + 1;
                        while j < len {
                            let c = chars[j];
                            if c == '\\' {
                                j = consume_escape_end(&chars, j);
                                continue;
                            }
                            if c == ')' {
                                j += 1;
                                break;
                            }
                            j += 1;
                        }
                        out.extend_from_slice(&chars[i..j]);
                        i = j;
                        continue;
                    }
                }
            }
            out.extend_from_slice(&chars[i..ident_end]);
            i = ident_end;
            continue;
        }
        if ch == '\\' {
            let end = consume_escape_end(&chars, i);
            out.extend_from_slice(&chars[i..end]);
            i = end;
            continue;
        }
        out.push(ch);
        i += 1;
    }
    chars_to_string(&out)
}

fn decode_css_escapes_chars(chars: &[char]) -> Vec<char> {
    let len = chars.len();
    let mut out: Vec<char> = Vec::new();
    let mut i = 0;
    while i < len {
        let ch = chars[i];
        if ch != '\\' {
            out.push(ch);
            i += 1;
            continue;
        }
        if i + 1 >= len {
            i += 1;
            continue;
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
        if next.is_ascii_hexdigit() {
            let mut hex = String::new();
            let mut j = i + 1;
            while j < len && hex.len() < 6 && chars[j].is_ascii_hexdigit() {
                hex.push(chars[j]);
                j += 1;
            }
            if j < len {
                if chars[j] == '\r' && chars.get(j + 1) == Some(&'\n') {
                    j += 2;
                } else if matches!(chars[j], ' ' | '\t' | '\n' | '\r' | '\x0c') {
                    j += 1;
                }
            }
            let mut cp = u32::from_str_radix(&hex, 16).unwrap_or(0);
            if cp == 0 || cp > 0x10ffff || (0xd800..=0xdfff).contains(&cp) {
                cp = 0xfffd;
            }
            out.push(char::from_u32(cp).unwrap_or('\u{fffd}'));
            i = j;
            continue;
        }
        out.push(next);
        i += 2;
    }
    out
}

/// `decodeCssEscapes(text)`.
pub fn decode_css_escapes(text: &str) -> String {
    chars_to_string(&decode_css_escapes_chars(&to_chars(text)))
}

/// `decodeCssForScan(text)`.
pub fn decode_css_for_scan(text: &str) -> String {
    decode_css_escapes(&strip_css_comments(text))
}

/// `scanCssUrls(decoded)`.
pub fn scan_css_urls(decoded: &str) -> CssUrlScan {
    let chars = to_chars(decoded);
    let len = chars.len();
    let mut urls: Vec<CssUrl> = Vec::new();
    let mut malformed = false;
    let mut i = 0;
    while i < len {
        let idx = match find_ci_chars(&chars, i, "url") {
            Some(x) => x,
            None => break,
        };
        let prev = if idx > 0 { Some(chars[idx - 1]) } else { None };
        if prev.map(is_ident_char).unwrap_or(false) {
            i = idx + 3;
            continue;
        }
        let mut j = idx + 3;
        while j < len && is_js_space(chars[j]) {
            j += 1;
        }
        if j >= len || chars[j] != '(' {
            i = idx + 3;
            continue;
        }
        let start = idx;
        j += 1;
        while j < len && is_js_space(chars[j]) {
            j += 1;
        }
        let mut target: Vec<char> = Vec::new();
        let mut token_bad = false;
        if j < len && (chars[j] == '"' || chars[j] == '\'') {
            let q = chars[j];
            j += 1;
            let mut closed = false;
            while j < len {
                let c = chars[j];
                if c == '\\' {
                    target.push(c);
                    if j + 1 < len {
                        target.push(chars[j + 1]);
                        j += 2;
                    } else {
                        j += 1;
                    }
                    continue;
                }
                if c == q {
                    closed = true;
                    j += 1;
                    break;
                }
                if c == '\n' || c == '\r' || c == '\x0c' {
                    break;
                }
                target.push(c);
                j += 1;
            }
            if !closed {
                token_bad = true;
            } else {
                while j < len && is_js_space(chars[j]) {
                    j += 1;
                }
                if j < len && chars[j] == ')' {
                    j += 1;
                } else {
                    token_bad = true;
                }
            }
        } else {
            let mut closed = false;
            while j < len {
                let c = chars[j];
                if c == ')' {
                    closed = true;
                    j += 1;
                    break;
                }
                let code = c as u32;
                if c == '"'
                    || c == '\''
                    || c == '('
                    || c == '\\'
                    || c == '{'
                    || c == '}'
                    || c == '<'
                    || c == '>'
                    || c == ' '
                    || c == '\t'
                    || c == '\n'
                    || c == '\r'
                    || c == '\x0c'
                    || code < 0x20
                    || code == 0x7f
                {
                    break;
                }
                target.push(c);
                j += 1;
            }
            if !closed {
                token_bad = true;
            }
        }
        let end = j;
        urls.push(CssUrl {
            target: chars_to_string(&target),
            malformed: token_bad,
            start,
            end,
        });
        if token_bad {
            malformed = true;
        }
        i = std::cmp::max(j, idx + 3);
    }
    CssUrlScan { urls, malformed }
}

fn mask_chars(chars: &[char], urls: &[CssUrl]) -> Vec<char> {
    if urls.is_empty() {
        return chars.to_vec();
    }
    let mut out: Vec<char> = Vec::new();
    let mut last = 0usize;
    for u in urls {
        if u.start < last {
            continue;
        }
        out.extend_from_slice(&chars[last..u.start]);
        out.extend("url()".chars());
        last = u.end;
    }
    if last < chars.len() {
        out.extend_from_slice(&chars[last..]);
    }
    out
}

/// `maskCssUrlTokens(s, urls)`.
pub fn mask_css_url_tokens(s: &str, urls: &[CssUrl]) -> String {
    chars_to_string(&mask_chars(&to_chars(s), urls))
}

fn contains_chars(hay: &[char], needle: &str) -> bool {
    let n = to_chars(needle);
    if n.is_empty() {
        return true;
    }
    if n.len() > hay.len() {
        return false;
    }
    (0..=(hay.len() - n.len())).any(|i| hay[i..i + n.len()] == n[..])
}

/// `normalizeUrlProbe(value)`: trim leading/trailing U+0000..U+0020, then
/// remove every U+0000..U+001F and U+007F.
pub fn normalize_url_probe(value: &str) -> String {
    let chars = to_chars(value);
    let mut start = 0;
    let mut end = chars.len();
    while start < end && (chars[start] as u32) <= 0x20 {
        start += 1;
    }
    while end > start && (chars[end - 1] as u32) <= 0x20 {
        end -= 1;
    }
    let mut out = String::new();
    for c in &chars[start..end] {
        let code = *c as u32;
        if code <= 0x1f || code == 0x7f {
            continue;
        }
        out.push(*c);
    }
    out
}

/// `isSafeFragmentUrl(value)`.
pub fn is_safe_fragment_url(value: &str) -> bool {
    let t = js_trim(value);
    let chars = to_chars(t);
    if chars.first() != Some(&'#') {
        return false;
    }
    chars[1..].iter().all(|c| {
        !(is_js_space(*c)
            || matches!(
                *c,
                '"' | '\'' | '(' | ')' | '\\' | '<' | '>' | ';' | '{' | '}'
            ))
    })
}

fn has_data_url_forbidden(c: char) -> bool {
    is_js_space(c) || matches!(c, '"' | '\'' | '(' | ')' | '<' | '>' | '\\')
}

/// `isSafeDataImageUrl(value)`.
pub fn is_safe_data_image_url(value: &str) -> bool {
    let t = normalize_url_probe(value);
    if !t.to_ascii_lowercase().starts_with("data:image/") {
        return false;
    }
    !t.chars().any(has_data_url_forbidden)
}

/// `isSafeDataFontUrl(value)`.
pub fn is_safe_data_font_url(value: &str) -> bool {
    let t = normalize_url_probe(value);
    let lower = t.to_ascii_lowercase();
    let prefix_len = if lower.starts_with("data:font/") {
        "data:font/".len()
    } else if lower.starts_with("data:application/font-") {
        "data:application/font-".len()
    } else if lower.starts_with("data:application/x-font-") {
        "data:application/x-font-".len()
    } else {
        return false;
    };
    let rest: Vec<char> = t.chars().skip(prefix_len).collect();
    let first_ok = match rest.first() {
        Some(c) => *c != ';' && *c != ',',
        None => false,
    };
    if !first_ok {
        return false;
    }
    !t.chars().any(has_data_url_forbidden)
}

/// `isSafeStyleUrlTarget(value)`.
pub fn is_safe_style_url_target(value: &str) -> bool {
    is_safe_fragment_url(value) || is_safe_data_image_url(value) || is_safe_data_font_url(value)
}

/// `isSafeUrlAttrValue(value)`.
pub fn is_safe_url_attr_value(value: &str) -> bool {
    let probe = normalize_url_probe(value);
    if has_script_scheme_anchored(&probe) {
        return false;
    }
    is_safe_fragment_url(&probe) || is_safe_data_image_url(&probe)
}

fn strip_vendor_prefix(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    for p in ["-webkit-", "-moz-", "-ms-", "-o-"] {
        if let Some(rest) = lower.strip_prefix(p) {
            return rest.to_string();
        }
    }
    lower
}

fn normalize_resource_function_name(ident: &str) -> Option<String> {
    let name = strip_vendor_prefix(ident);
    if matches!(name.as_str(), "image-set" | "image" | "src") {
        Some(name)
    } else {
        None
    }
}

pub(crate) fn find_matching_paren(chars: &[char], open_index: usize) -> i64 {
    let len = chars.len();
    let mut depth = 0i32;
    let mut i = open_index;
    while i < len {
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let q = ch;
            i += 1;
            while i < len {
                let c = chars[i];
                if c == '\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                i += 1;
                if c == q {
                    break;
                }
            }
            continue;
        }
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth -= 1;
            if depth == 0 {
                return i as i64;
            }
        }
        i += 1;
    }
    -1
}

pub(crate) fn index_of_top_level_comma(chars: &[char]) -> i64 {
    let len = chars.len();
    let mut depth = 0i32;
    let mut i = 0;
    while i < len {
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let q = ch;
            i += 1;
            while i < len {
                let c = chars[i];
                if c == '\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                i += 1;
                if c == q {
                    break;
                }
            }
            continue;
        }
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth = std::cmp::max(0, depth - 1);
        } else if ch == ',' && depth == 0 {
            return i as i64;
        }
        i += 1;
    }
    -1
}

fn resource_arg_is_unsafe(value: &str, allow_data_image: bool) -> bool {
    let probe = normalize_url_probe(value);
    if is_safe_fragment_url(&probe) {
        return false;
    }
    if allow_data_image && is_safe_data_image_url(&probe) {
        return false;
    }
    true
}

fn is_allowed_resource_bare_token(token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if token.starts_with('#') {
        return is_safe_fragment_url(token);
    }
    if is_density_token(token) {
        return true;
    }
    is_ident_name(token)
}

fn is_density_token(t: &str) -> bool {
    // ^\d+(?:\.\d+)?(?:x|dppx|dpi|dpcm)?$ (case-insensitive)
    let b = t.as_bytes();
    let mut i = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return false;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    let rest = &t[i..];
    rest.is_empty()
        || rest.eq_ignore_ascii_case("x")
        || rest.eq_ignore_ascii_case("dppx")
        || rest.eq_ignore_ascii_case("dpi")
        || rest.eq_ignore_ascii_case("dpcm")
}

fn validate_resource_function_args(inner: &[char], allow_data_image: bool, depth: usize) -> bool {
    if depth > 16 {
        return false;
    }
    let len = inner.len();
    let mut i = 0;
    while i < len {
        let ch = inner[i];
        if is_js_space(ch) || ch == ',' {
            i += 1;
            continue;
        }
        if ch == ')' {
            return false;
        }
        if ch == '"' || ch == '\'' {
            let q = ch;
            let mut j = i + 1;
            let mut val: Vec<char> = Vec::new();
            let mut closed = false;
            while j < len {
                let c = inner[j];
                if c == '\\' && j + 1 < len {
                    val.push(c);
                    val.push(inner[j + 1]);
                    j += 2;
                    continue;
                }
                if c == q {
                    closed = true;
                    j += 1;
                    break;
                }
                val.push(c);
                j += 1;
            }
            if !closed {
                return false;
            }
            if resource_arg_is_unsafe(&chars_to_string(&val), allow_data_image) {
                return false;
            }
            i = j;
            continue;
        }
        if ch == '(' {
            let close = find_matching_paren(inner, i);
            if close < 0 {
                return false;
            }
            let nested: Vec<char> = inner[i + 1..close as usize].to_vec();
            if !validate_resource_function_args(&nested, allow_data_image, depth + 1) {
                return false;
            }
            i = close as usize + 1;
            continue;
        }
        let mut j = i;
        while j < len
            && !(is_js_space(inner[j]) || matches!(inner[j], '(' | ')' | ',' | '"' | '\''))
        {
            j += 1;
        }
        let token: String = inner[i..j].iter().collect();
        if j < len && inner[j] == '(' {
            let close = find_matching_paren(inner, j);
            if close < 0 {
                return false;
            }
            let nested_name = strip_vendor_prefix(&js_to_lower(&token));
            let nested: Vec<char> = inner[j + 1..close as usize].to_vec();
            if nested_name == "type" {
                // image-set() type() hints carry a MIME type string, never a URL.
            } else if nested_name == "url" {
                let nested_str: String = nested.iter().collect();
                let trimmed = js_trim(&nested_str);
                let mut target: Vec<char> = trimmed.chars().collect();
                if !target.is_empty() {
                    let first = target[0];
                    let last = *target.last().unwrap();
                    if (first == '"' || first == '\'') && last == first {
                        if target.len() == 1 {
                            target.clear();
                        } else {
                            target = target[1..target.len() - 1].to_vec();
                        }
                    }
                }
                if resource_arg_is_unsafe(&chars_to_string(&target), allow_data_image) {
                    return false;
                }
            } else if !validate_resource_function_args(&nested, allow_data_image, depth + 1) {
                return false;
            }
            i = close as usize + 1;
            continue;
        }
        if !is_allowed_resource_bare_token(&token) {
            return false;
        }
        i = j;
    }
    true
}

/// `cssResourceFunctionsAreSafe(decoded)`.
pub fn css_resource_functions_are_safe(decoded: &str) -> bool {
    let chars = to_chars(decoded);
    let len = chars.len();
    let mut i = 0;
    while i < len {
        if !is_ident_char(chars[i]) {
            i += 1;
            continue;
        }
        if i > 0 && is_ident_char(chars[i - 1]) {
            i += 1;
            continue;
        }
        let mut j = i;
        while j < len && is_ident_char(chars[j]) {
            j += 1;
        }
        let ident: String = chars[i..j].iter().collect();
        let name = normalize_resource_function_name(&ident);
        i = j;
        if name.is_none() {
            continue;
        }
        let mut k = j;
        while k < len && is_js_space(chars[k]) {
            k += 1;
        }
        if k >= len || chars[k] != '(' {
            continue;
        }
        let close = find_matching_paren(&chars, k);
        if close < 0 {
            return false;
        }
        let inner: Vec<char> = chars[k + 1..close as usize].to_vec();
        if !validate_resource_function_args(&inner, true, 0) {
            return false;
        }
    }
    true
}

fn quotes_only_inside_urls(chars: &[char], urls: &[CssUrl]) -> bool {
    for (i, ch) in chars.iter().enumerate() {
        if *ch != '"' && *ch != '\'' {
            continue;
        }
        if !urls.iter().any(|u| i >= u.start && i < u.end) {
            return false;
        }
    }
    true
}

fn is_forbidden_control(c: char) -> bool {
    let code = c as u32;
    code <= 0x08 || code == 0x0b || code == 0x0c || (0x0e..=0x1f).contains(&code) || code == 0x7f
}

/// `analyzeCssTokens(value, { allowDataImage, rejectStrayQuotes })`.
pub fn analyze_css_tokens(value: &str, allow_data_image: bool, reject_stray_quotes: bool) -> bool {
    let raw = js_trim(value);
    if raw.is_empty() {
        return false;
    }
    let raw_chars = to_chars(raw);
    let scan_raw = scan_css_urls(raw);
    let masked_raw = mask_chars(&raw_chars, &scan_raw.urls);
    if masked_raw
        .iter()
        .any(|c| matches!(c, ';' | '{' | '='))
    {
        return false;
    }
    let decoded = decode_css_for_scan(raw);
    let decoded_chars = to_chars(&decoded);
    let scan_decoded = scan_css_urls(&decoded);
    let masked_decoded = mask_chars(&decoded_chars, &scan_decoded.urls);
    if masked_decoded
        .iter()
        .any(|c| matches!(c, ';' | '{' | '='))
    {
        return false;
    }
    if has_expression_call(&decoded) {
        return false;
    }
    if has_script_scheme(&decoded) {
        return false;
    }
    if has_at_import(&decoded) {
        return false;
    }
    if scan_decoded.malformed {
        return false;
    }
    if reject_stray_quotes && !quotes_only_inside_urls(&decoded_chars, &scan_decoded.urls) {
        return false;
    }
    for u in &scan_decoded.urls {
        if is_safe_fragment_url(&u.target) {
            continue;
        }
        if allow_data_image && is_safe_data_image_url(&u.target) {
            continue;
        }
        return false;
    }
    if !css_resource_functions_are_safe(&decoded) {
        return false;
    }
    true
}

/// `sanitizeCssPaintValue(raw)` for string inputs.
pub fn sanitize_css_paint_value(raw: &str) -> Option<String> {
    if has_xml_invalid_char(raw) {
        return None;
    }
    let s = js_trim(raw);
    if s.is_empty() {
        return None;
    }
    let chars = to_chars(s);
    let scan = scan_css_urls(s);
    let masked = mask_chars(&chars, &scan.urls);
    if masked
        .iter()
        .any(|c| matches!(c, ';' | '{' | '}' | '\\' | '\r' | '\n' | '<' | '>'))
    {
        return None;
    }
    if contains_chars(&masked, "/*") || contains_chars(&masked, "*/") {
        return None;
    }
    if s.chars().any(is_forbidden_control) {
        return None;
    }
    if !analyze_css_tokens(s, true, true) {
        return None;
    }
    Some(s.to_string())
}

fn has_odd_trailing_backslash(chars: &[char]) -> bool {
    let mut count = 0usize;
    for c in chars.iter().rev() {
        if *c == '\\' {
            count += 1;
        } else {
            break;
        }
    }
    count % 2 == 1
}

fn is_structural_css_escape_code(code: u32) -> bool {
    matches!(
        code,
        0x28 | 0x29 | 0x22 | 0x27 | 0x3b | 0x7b | 0x7d | 0x5c | 0x0a | 0x0d | 0x0c
    )
}

fn has_structural_css_escape(chars: &[char]) -> bool {
    let len = chars.len();
    let mut i = 0;
    while i < len {
        if chars[i] != '\\' {
            i += 1;
            continue;
        }
        if i + 1 >= len {
            return true;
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
        if next.is_ascii_hexdigit() {
            let mut j = i + 1;
            let mut hex = String::new();
            while j < len && hex.len() < 6 && chars[j].is_ascii_hexdigit() {
                hex.push(chars[j]);
                j += 1;
            }
            if j < len {
                if chars[j] == '\r' && chars.get(j + 1) == Some(&'\n') {
                    j += 2;
                } else if matches!(chars[j], ' ' | '\t' | '\n' | '\r' | '\x0c') {
                    j += 1;
                }
            }
            let mut cp = u32::from_str_radix(&hex, 16).unwrap_or(0);
            if cp == 0 || cp > 0x10ffff || (0xd800..=0xdfff).contains(&cp) {
                cp = 0xfffd;
            }
            if is_structural_css_escape_code(cp) {
                return true;
            }
            i = j;
            continue;
        }
        if next == '\\' {
            i += 2;
            continue;
        }
        if is_structural_css_escape_code(next as u32) {
            return true;
        }
        i += 2;
    }
    false
}

fn has_unclosed_css_string(chars: &[char]) -> bool {
    let len = chars.len();
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < len {
        let ch = chars[i];
        if let Some(q) = quote {
            if ch == '\\' {
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            } else if ch == '\n' || ch == '\r' || ch == '\x0c' {
                return true;
            }
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
        } else if ch == '\\' {
            i += 1;
        }
        i += 1;
    }
    quote.is_some()
}

/// `sanitizeCssDeclarationValue(raw)`.
pub fn sanitize_css_declaration_value(raw: &str) -> Option<String> {
    let cleaned = xml_safe_text(raw);
    let s = js_trim(&cleaned).to_string();
    if s.is_empty() {
        return None;
    }
    let comment_scanned = strip_css_comments(&s);
    let cs_scan = scan_css_urls(&comment_scanned);
    if cs_scan
        .urls
        .iter()
        .any(|u| !is_safe_fragment_url(&u.target) && !is_safe_data_image_url(&u.target))
    {
        return None;
    }
    if !css_resource_functions_are_safe(&comment_scanned) {
        return None;
    }
    if has_expression_call(&comment_scanned) {
        return None;
    }
    if has_at_import(&comment_scanned) {
        return None;
    }
    let chars = to_chars(&s);
    let scan = scan_css_urls(&s);
    let masked = mask_chars(&chars, &scan.urls);
    if masked.iter().any(|c| matches!(c, ';' | '{' | '}')) {
        return None;
    }
    if contains_chars(&masked, "/*") || contains_chars(&masked, "*/") {
        return None;
    }
    if s.chars().any(is_forbidden_control) {
        return None;
    }
    if has_odd_trailing_backslash(&chars) {
        return None;
    }
    if has_structural_css_escape(&chars) {
        return None;
    }
    if has_unclosed_css_string(&chars) {
        return None;
    }
    let decoded = decode_css_for_scan(&s);
    let dec_chars = to_chars(&decoded);
    let dec_scan = scan_css_urls(&decoded);
    let dec_masked = mask_chars(&dec_chars, &dec_scan.urls);
    if dec_masked.iter().any(|c| matches!(c, ';' | '{' | '}')) {
        return None;
    }
    if has_expression_call(&decoded) {
        return None;
    }
    if has_script_scheme(&decoded) {
        return None;
    }
    if has_at_import(&decoded) {
        return None;
    }
    if dec_scan.malformed {
        return None;
    }
    for u in &dec_scan.urls {
        if !is_safe_fragment_url(&u.target) && !is_safe_data_image_url(&u.target) {
            return None;
        }
    }
    if !css_resource_functions_are_safe(&decoded) {
        return None;
    }
    Some(s)
}

/// `sanitizeFontFamilyValue(raw)`.
pub fn sanitize_font_family_value(raw: &str) -> Option<String> {
    if has_xml_invalid_char(raw) {
        return None;
    }
    let s = js_trim(raw).to_string();
    if s.is_empty() {
        return None;
    }
    sanitize_css_declaration_value(&s)
}

pub fn is_wide_keyword(value: &str) -> bool {
    matches!(
        js_to_lower(value).as_str(),
        "initial" | "inherit" | "unset" | "revert" | "revert-layer"
    )
}

pub fn is_paint_server_prop(prop_lower: &str) -> bool {
    prop_lower == "fill" || prop_lower == "stroke"
}

fn is_paint_fallback_fn_name(low: &str) -> bool {
    matches!(
        low,
        "rgb"
            | "rgba"
            | "hsl"
            | "hsla"
            | "hwb"
            | "lab"
            | "lch"
            | "oklab"
            | "oklch"
            | "color"
            | "color-mix"
            | "var"
    )
}

fn is_hex_color_token(t: &str) -> bool {
    let chars: Vec<char> = t.chars().collect();
    if chars.first() != Some(&'#') {
        return false;
    }
    let rest = &chars[1..];
    if !rest.iter().all(|c| c.is_ascii_hexdigit()) {
        return false;
    }
    matches!(rest.len(), 3 | 4 | 6 | 8)
}

/// `isValidPaintFallbackToken(token)`.
pub fn is_valid_paint_fallback_token(token: &str) -> bool {
    let t = js_trim(token);
    if t.is_empty() {
        return false;
    }
    if t.chars()
        .any(|c| matches!(c, '\\' | ';' | '{' | '}' | '"' | '\''))
    {
        return false;
    }
    if t.contains("/*") || t.contains("*/") {
        return false;
    }
    if is_wide_keyword(t) {
        return false;
    }
    if !analyze_css_tokens(t, false, true) {
        return false;
    }
    let low = js_to_lower(t);
    if low == "none" || low == "currentcolor" {
        return true;
    }
    if is_hex_color_token(t) {
        return true;
    }
    if is_ident_name(t) {
        return true;
    }
    let chars = to_chars(t);
    if chars.is_empty() || !chars[0].is_ascii_alphabetic() {
        return false;
    }
    let mut i = 1;
    while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '-') {
        i += 1;
    }
    if i >= chars.len() || chars[i] != '(' {
        return false;
    }
    let fn_name: String = chars[..i].iter().collect();
    if !is_paint_fallback_fn_name(&js_to_lower(&fn_name)) {
        return false;
    }
    let open = i;
    let close = find_matching_paren(&chars, open);
    close == chars.len() as i64 - 1
}

/// `recoverPaintServerFallback(raw)`.
pub fn recover_paint_server_fallback(raw: &str) -> Option<String> {
    let decoded = decode_css_for_scan(raw);
    if decoded.is_empty() {
        return None;
    }
    let chars = to_chars(&decoded);
    let scan0 = scan_css_urls(&decoded);
    let masked = mask_chars(&chars, &scan0.urls);
    if masked.iter().any(|c| matches!(c, ';' | '{' | '}')) {
        return None;
    }
    if has_expression_call(&decoded) || has_script_scheme(&decoded) || has_at_import(&decoded) {
        return None;
    }
    let scan = scan_css_urls(&decoded);
    if scan.malformed || scan.urls.len() != 1 {
        return None;
    }
    let u = &scan.urls[0];
    let prefix: String = chars[..u.start].iter().collect();
    if !js_trim(&prefix).is_empty() {
        return None;
    }
    if is_safe_fragment_url(&u.target) || is_safe_data_image_url(&u.target) {
        return None;
    }
    let suffix: String = chars[u.end.min(chars.len())..].iter().collect();
    let fallback = js_trim(&suffix).to_string();
    if !is_valid_paint_fallback_token(&fallback) {
        return None;
    }
    Some(fallback)
}

/// `sanitizePaintServerValue(raw, sanitizeBase)`.
pub fn sanitize_paint_server_value(raw: &str, base: fn(&str) -> Option<String>) -> Option<String> {
    let direct = base(raw);
    if direct.is_some() || raw.is_empty() {
        return direct;
    }
    let recovered = recover_paint_server_fallback(raw)?;
    base(&recovered)
}

/// `sanitizeResolvedPresentationValue(prop, raw)`.
pub fn sanitize_resolved_presentation_value(prop: &str, raw: &str) -> Option<String> {
    if is_paint_server_prop(prop) {
        return sanitize_paint_server_value(raw, sanitize_css_paint_value);
    }
    if prop == "font-family" {
        return sanitize_font_family_value(raw);
    }
    sanitize_css_paint_value(raw)
}

pub fn is_url_attr(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "href"
            | "xlink:href"
            | "src"
            | "action"
            | "formaction"
            | "poster"
            | "background"
            | "cite"
            | "longdesc"
            | "ping"
            | "dynsrc"
            | "lowsrc"
            | "usemap"
    )
}

pub fn is_css_presentation_attr(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "fill"
            | "stroke"
            | "color"
            | "opacity"
            | "stop-color"
            | "flood-color"
            | "lighting-color"
            | "fill-opacity"
            | "stroke-opacity"
            | "stroke-width"
            | "stroke-dasharray"
            | "stroke-dashoffset"
            | "stroke-linecap"
            | "stroke-linejoin"
            | "stroke-miterlimit"
            | "fill-rule"
            | "clip-rule"
    )
}

/// `isSafeAttrValueClean(nameLower, value)` (value already xmlSafeText-cleaned
/// by the caller, matching the JS split).
pub fn is_safe_attr_value_clean(name_lower: &str, value: &str) -> bool {
    if name_lower == "xml:base" {
        return false;
    }
    if is_url_attr(name_lower) {
        return is_safe_url_attr_value(value);
    }
    if is_css_presentation_attr(name_lower) {
        if is_paint_server_prop(name_lower) {
            return sanitize_paint_server_value(value, sanitize_css_paint_value).is_some();
        }
        return sanitize_css_paint_value(value).is_some();
    }
    let probe = normalize_url_probe(value);
    if has_script_scheme_anchored(&probe) {
        return false;
    }
    let decoded = decode_css_for_scan(value);
    if has_at_import(&decoded) {
        return false;
    }
    if has_script_scheme(&decoded) {
        return false;
    }
    if has_expression_call(&decoded) {
        return false;
    }
    let scan = scan_css_urls(&decoded);
    if scan.malformed {
        return false;
    }
    for u in &scan.urls {
        if !is_safe_fragment_url(&u.target) && !is_safe_data_image_url(&u.target) {
            return false;
        }
    }
    if !css_resource_functions_are_safe(&decoded) {
        return false;
    }
    true
}

fn length_token_re(t: &str) -> bool {
    let b = t.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let mut digits = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return false;
    }
    if i < b.len() {
        let start = i;
        while i < b.len() && (b[i].is_ascii_alphabetic() || b[i] == b'%') {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    i == b.len()
}

fn calc_re(t: &str) -> bool {
    let chars = to_chars(t);
    if chars.len() < 7 {
        return false;
    }
    let prefix: String = chars[..5].iter().collect();
    if !prefix.eq_ignore_ascii_case("calc(") {
        return false;
    }
    chars.last() == Some(&')')
}

fn miter_re(t: &str) -> bool {
    let b = t.as_bytes();
    let mut i = 0;
    if i < b.len() && b[i] == b'+' {
        i += 1;
    }
    let mut digits = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            digits += 1;
        }
    }
    digits > 0 && i == b.len()
}

/// `isValidStrictFoldValue(prop, raw)` (M982 r2).
pub fn is_valid_strict_fold_value(prop: &str, raw: &str) -> bool {
    let t = js_trim(raw);
    if t.is_empty() {
        return false;
    }
    let low = js_to_lower(t);
    let is_length_token = |tok: &str| length_token_re(tok) || calc_re(tok);
    match prop {
        "stroke-linecap" => matches!(low.as_str(), "butt" | "round" | "square"),
        "stroke-linejoin" => matches!(low.as_str(), "miter" | "round" | "bevel" | "arcs"),
        "stroke-miterlimit" => miter_re(t),
        "vector-effect" => matches!(
            low.as_str(),
            "none" | "non-scaling-stroke" | "non-scaling-size" | "non-rotation" | "fixed-position"
        ),
        "stroke-dasharray" => {
            if low == "none" {
                true
            } else {
                let toks: Vec<&str> = t
                    .split(|c: char| is_js_space(c) || c == ',')
                    .filter(|s| !s.is_empty())
                    .collect();
                !toks.is_empty() && toks.iter().all(|tk| is_length_token(tk))
            }
        }
        "font-size" => {
            is_length_token(t)
                || matches!(
                    low.as_str(),
                    "xx-small"
                        | "x-small"
                        | "small"
                        | "medium"
                        | "large"
                        | "x-large"
                        | "xx-large"
                        | "xxx-large"
                        | "larger"
                        | "smaller"
                        | "math"
                )
        }
        "letter-spacing" | "word-spacing" => low == "normal" || is_length_token(t),
        _ => is_length_token(t),
    }
}

/// `resolveVarTokens(value, scope, depth, active, useFallback)`.
pub fn resolve_var_tokens(
    value: &str,
    scope: Option<&HashMap<String, String>>,
    depth: usize,
    active: &mut Vec<String>,
    use_fallback: bool,
) -> String {
    if !has_var_token(value) {
        return value.to_string();
    }
    if depth > 16 {
        return value.to_string();
    }
    let chars = to_chars(value);
    let len = chars.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < len {
        let idx = match find_ci_chars(&chars, i, "var(") {
            Some(x) => x,
            None => {
                out.extend(chars[i..].iter());
                break;
            }
        };
        let prev = if idx > 0 { Some(chars[idx - 1]) } else { None };
        if prev.map(is_ident_char).unwrap_or(false) {
            let end = std::cmp::min(idx + 4, len);
            out.extend(chars[i..end].iter());
            i = idx + 4;
            continue;
        }
        let open = idx + 3;
        let close = find_matching_paren(&chars, open);
        if close < 0 {
            out.extend(chars[i..].iter());
            break;
        }
        let close = close as usize;
        let inner: Vec<char> = chars[open + 1..close].to_vec();
        let comma = index_of_top_level_comma(&inner);
        let name_chars: Vec<char> = if comma < 0 {
            inner.clone()
        } else {
            inner[..comma as usize].to_vec()
        };
        let name: String = js_trim(&chars_to_string(&name_chars)).to_string();
        if !is_custom_prop_name(&name) {
            out.extend(chars[i..=close].iter());
            i = close + 1;
            continue;
        }
        let raw: Option<String> = scope.and_then(|m| m.get(&name).cloned());
        out.extend(chars[i..idx].iter());
        let is_active = active.iter().any(|a| a == &name);
        let unresolved = raw.is_none() || is_active;
        if unresolved {
            let mut resolved_fallback = false;
            if comma >= 0 && !is_active {
                if use_fallback
                    || fallback_resolves_concretely(
                        &inner[comma as usize + 1..],
                        scope,
                        depth,
                        active,
                    )
                {
                    let fb: String = chars_to_string(&inner[comma as usize + 1..]);
                    let fb = js_trim(&fb).to_string();
                    out.push_str(&resolve_var_tokens(&fb, scope, depth + 1, active, use_fallback));
                    resolved_fallback = true;
                }
            }
            if !resolved_fallback {
                out.extend(chars[idx..=close].iter());
            }
        } else if let Some(raw) = raw {
            active.push(name.clone());
            let sub = resolve_var_tokens(js_trim(&raw), scope, depth + 1, active, use_fallback);
            active.pop();
            out.push_str(&sub);
        }
        i = close + 1;
    }
    out
}

fn fallback_resolves_concretely(
    fallback: &[char],
    scope: Option<&HashMap<String, String>>,
    depth: usize,
    active: &mut Vec<String>,
) -> bool {
    if depth > 15 {
        return false;
    }
    let raw_str = chars_to_string(fallback);
    let raw = js_trim(&raw_str);
    if !has_var_token(raw) {
        return false;
    }
    let resolved = resolve_var_tokens(raw, scope, depth + 1, active, false);
    !js_trim(&resolved).is_empty() && !has_var_token(&resolved)
}

/// Locate a trailing `/\s*!\s*important\s*$/i` match; returns the char index
/// where the match starts (leftmost whitespace run before `!`).
pub(crate) fn important_suffix_start(chars: &[char]) -> Option<usize> {
    let mut end = chars.len();
    while end > 0 && is_js_space(chars[end - 1]) {
        end -= 1;
    }
    let word: Vec<char> = "important".chars().collect();
    if end < word.len() {
        return None;
    }
    let start_word = end - word.len();
    for (k, wc) in word.iter().enumerate() {
        if !chars[start_word + k].eq_ignore_ascii_case(wc) {
            return None;
        }
    }
    let mut k = start_word;
    while k > 0 && is_js_space(chars[k - 1]) {
        k -= 1;
    }
    if k == 0 || chars[k - 1] != '!' {
        return None;
    }
    let mut bang = k - 1;
    while bang > 0 && is_js_space(chars[bang - 1]) {
        bang -= 1;
    }
    Some(bang)
}

/// `STYLE_VAR_PROPS` membership for `<style>` var() substitution (M830).
pub fn is_style_var_prop(prop_lower: &str) -> bool {
    matches!(
        prop_lower,
        "fill"
            | "stroke"
            | "color"
            | "stop-color"
            | "flood-color"
            | "lighting-color"
            | "opacity"
            | "fill-opacity"
            | "stroke-opacity"
            | "stop-opacity"
            | "flood-opacity"
            | "stroke-width"
            | "stroke-dasharray"
            | "stroke-dashoffset"
            | "stroke-linecap"
            | "stroke-linejoin"
            | "stroke-miterlimit"
            | "font-size"
            | "letter-spacing"
            | "word-spacing"
            | "vector-effect"
            | "font-family"
            | "font-weight"
            | "font-style"
            | "text-anchor"
            | "visibility"
    )
}

struct DeclSpan {
    start: usize,
    end: usize,
    prop: String,
}

fn collect_decl_spans(
    chars: &[char],
    want_prop: impl Fn(&str) -> bool,
) -> Vec<DeclSpan> {
    let len = chars.len();
    let mut spans: Vec<DeclSpan> = Vec::new();
    let mut i = 0usize;
    let mut brace_depth = 0i32;
    let mut paren_depth = 0i32;
    let mut at_decl_start = false;
    while i < len {
        let ch = chars[i];
        if ch == '/' && chars.get(i + 1) == Some(&'*') {
            let mut k = i + 2;
            let mut end = None;
            while k + 1 < len {
                if chars[k] == '*' && chars[k + 1] == '/' {
                    end = Some(k + 2);
                    break;
                }
                k += 1;
            }
            i = end.unwrap_or(len);
            continue;
        }
        if ch == '"' || ch == '\'' {
            let q = ch;
            i += 1;
            while i < len {
                let c = chars[i];
                if c == '\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                i += 1;
                if c == q {
                    break;
                }
            }
            i += 1;
            at_decl_start = false;
            continue;
        }
        if ch == '{' {
            brace_depth += 1;
            paren_depth = 0;
            at_decl_start = true;
            i += 1;
            continue;
        }
        if ch == '}' {
            brace_depth = std::cmp::max(0, brace_depth - 1);
            at_decl_start = false;
            i += 1;
            continue;
        }
        if ch == ';' && paren_depth == 0 {
            at_decl_start = true;
            i += 1;
            continue;
        }
        if ch == '(' {
            paren_depth += 1;
            i += 1;
            continue;
        }
        if ch == ')' {
            paren_depth = std::cmp::max(0, paren_depth - 1);
            i += 1;
            continue;
        }
        if is_js_space(ch) {
            i += 1;
            continue;
        }
        if at_decl_start && brace_depth > 0 && paren_depth == 0 {
            at_decl_start = false;
            let name_start = i;
            while i < len && (chars[i].is_ascii_alphabetic() || chars[i] == '-') {
                i += 1;
            }
            let prop_lower: String = chars[name_start..i]
                .iter()
                .collect::<String>()
                .to_lowercase();
            let mut colon_pos = i;
            while colon_pos < len && is_js_space(chars[colon_pos]) {
                colon_pos += 1;
            }
            if want_prop(&prop_lower) && chars.get(colon_pos) == Some(&':') {
                let val_start = colon_pos + 1;
                let mut j = val_start;
                let mut depth = 0i32;
                let mut value_end: i64 = -1;
                while j < len {
                    let cj = chars[j];
                    if cj == '/' && chars.get(j + 1) == Some(&'*') {
                        let mut k = j + 2;
                        let mut end = None;
                        while k + 1 < len {
                            if chars[k] == '*' && chars[k + 1] == '/' {
                                end = Some(k + 2);
                                break;
                            }
                            k += 1;
                        }
                        j = end.unwrap_or(len);
                        continue;
                    }
                    if cj == '"' || cj == '\'' {
                        let q = cj;
                        j += 1;
                        while j < len {
                            let c = chars[j];
                            if c == '\\' && j + 1 < len {
                                j += 2;
                                continue;
                            }
                            j += 1;
                            if c == q {
                                break;
                            }
                        }
                        j += 1;
                        continue;
                    }
                    if cj == '(' {
                        depth += 1;
                        j += 1;
                        continue;
                    }
                    if cj == ')' {
                        if depth == 0 {
                            value_end = j as i64;
                            break;
                        }
                        depth -= 1;
                        j += 1;
                        continue;
                    }
                    if depth == 0 && (cj == ';' || cj == '}') {
                        value_end = j as i64;
                        break;
                    }
                    j += 1;
                }
                if value_end < 0 {
                    value_end = len as i64;
                }
                let ve = value_end as usize;
                spans.push(DeclSpan {
                    start: val_start,
                    end: ve,
                    prop: prop_lower,
                });
                i = ve;
                at_decl_start = chars.get(i) == Some(&';');
                continue;
            }
            i = name_start + 1;
            continue;
        }
        at_decl_start = false;
        i += 1;
    }
    spans
}

/// `rewriteStyleVarTokens(text, scope)` (M830).
pub fn rewrite_style_var_tokens(text: &str, scope: &HashMap<String, String>) -> String {
    if scope.is_empty() {
        return text.to_string();
    }
    if !has_var_token(text) {
        return text.to_string();
    }
    let chars = to_chars(text);
    let len = chars.len();
    let spans = collect_decl_spans(&chars, is_style_var_prop);
    if spans.is_empty() {
        return text.to_string();
    }
    let mut out = String::new();
    let mut last = 0usize;
    let mut changed = false;
    for span in &spans {
        let raw_val: String = chars[span.start..span.end].iter().collect();
        if !has_var_token(&raw_val) {
            continue;
        }
        let raw_chars = to_chars(&raw_val);
        let mut imp_suffix = "";
        let mut core: String = raw_val.clone();
        if let Some(idx) = important_suffix_start(&raw_chars) {
            imp_suffix = " !important";
            core = raw_chars[..idx].iter().collect();
        }
        let core_trim = js_trim(&core).to_string();
        let mut active = Vec::new();
        let sub = resolve_var_tokens(&core_trim, Some(scope), 0, &mut active, false);
        if sub == core_trim || has_var_token(&sub) {
            continue;
        }
        let check = if span.prop == "font-family" {
            sanitize_font_family_value(&sub)
        } else {
            sanitize_css_paint_value(&sub)
        };
        let Some(check) = check else { continue };
        let before = if span.start > 0 {
            Some(chars[span.start - 1])
        } else {
            None
        };
        let after = chars.get(span.end).copied();
        let lead = if before.map(is_js_space).unwrap_or(false) {
            ""
        } else {
            " "
        };
        let tail = match after {
            None => "",
            Some(';') => "",
            Some(c) if is_js_space(c) => "",
            _ => " ",
        };
        out.extend(chars[last..span.start].iter());
        out.push_str(lead);
        out.push_str(&check);
        out.push_str(imp_suffix);
        out.push_str(tail);
        last = span.end;
        changed = true;
    }
    if !changed {
        return text.to_string();
    }
    out.extend(chars[last..].iter());
    let _ = len;
    out
}

/// `rewriteStylePaintFallbacks(text)`.
pub fn rewrite_style_paint_fallbacks(text: &str) -> String {
    if text.is_empty() || (!text.contains('(') && !text.contains('\\')) {
        return text.to_string();
    }
    let chars = to_chars(text);
    let len = chars.len();
    let spans = collect_decl_spans(&chars, is_paint_server_prop);
    if spans.is_empty() {
        return text.to_string();
    }
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    for span in &spans {
        let raw_chars: Vec<char> = chars[span.start..span.end].to_vec();
        let mut imp_suffix = "";
        let mut raw_val = raw_chars.clone();
        if let Some(idx) = important_suffix_start(&raw_chars) {
            imp_suffix = " !important";
            raw_val.truncate(idx);
        }
        let raw_val_str: String = raw_val.iter().collect();
        let fallback = recover_paint_server_fallback(&raw_val_str);
        if let Some(fb) = fallback {
            if sanitize_css_paint_value(&fb).is_some() {
                let before = if span.start > 0 {
                    Some(chars[span.start - 1])
                } else {
                    None
                };
                let after = chars.get(span.end).copied();
                let lead = if before.map(is_js_space).unwrap_or(false) {
                    ""
                } else {
                    " "
                };
                let tail = match after {
                    None => "",
                    Some(';') => "",
                    Some(c) if is_js_space(c) => "",
                    _ => " ",
                };
                edits.push((
                    span.start,
                    span.end,
                    format!("{}{}{}{}", lead, fb, imp_suffix, tail),
                ));
            }
        }
    }
    if edits.is_empty() {
        return text.to_string();
    }
    let mut out = String::new();
    let mut last = 0usize;
    for (start, end, text_new) in &edits {
        out.extend(chars[last..*start].iter());
        out.push_str(text_new);
        last = *end;
    }
    out.extend(chars[last..len].iter());
    out
}


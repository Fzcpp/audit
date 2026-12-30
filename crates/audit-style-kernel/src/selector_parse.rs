//! Selector parser slice (VNODE-1a, M392): Rust port of the two JS selector
//! parsers that currently live in the runtime:
//!
//! - **style dialect** — `src/air-style/selector.mjs` `parseSelectorList`
//!   (cascade subset: namespaces, legacy pseudo-elements, `:not/:is/:where/
//!   :has`, `:nth-*(An+B of S)`, 16 simple pseudos, specificity triples,
//!   `SelectorError` message/position parity);
//! - **query dialect** — `src/air-vnode/query.mjs` `parseSelectorGroup` /
//!   `parseComplexSelector` / `parseCompound` / `parseAttrSelector` /
//!   `parseNth` (DOM superset: 26 state pseudos, structural pseudos,
//!   `:lang()/:dir()`, `:is/:where/:matches/:not/:has`, `:nth-*(of S)`,
//!   pseudo-elements and unknown pseudos marked `unsupported` without
//!   throwing, `SelectorSyntaxError` message parity).
//!
//! The JS oracle parsers stay untouched; this module is the first Rust slice
//! of the VNODE-1 plan (M357 survey §2.3 / §9 S1). It is always compiled for
//! Rust callers and tests; the wasm ABI (`air_style_selector_*`, namespace
//! `air_style_*`, 8 functions) is gated behind the default-off `selector-parse`
//! Cargo feature (see `abi.rs` / `core_embed.rs`), so the committed default /
//! `abi-v3` / `content-info` dist surfaces stay frozen.
//!
//! ## Output program (CSP1)
//!
//! Parsing produces a deterministic little-endian binary program mirroring
//! the oracle AST shape of the selected dialect, so JS tests can decode it
//! and `assert.deepEqual` against the JS parser output directly:
//!
//! ```text
//! header  : "CSP1" | u32 version=1 | u32 dialect (0 style, 1 query) |
//!           u32 flags=0 | u32 selector_count
//! string  : u32 utf16_unit_count | unit_count * u16 LE
//! optstr  : u8 present (0/1) | [string]
//! spec    : u32[3]  (id, classAttrPseudo, type)
//! ```
//!
//! Style payload (after the header): `text:string`, `spec`, then each complex
//! selector: `spec`, `pseudoElement:optstr`, `u32 part_count`,
//! `part_count * compound`, `u32 combinator_count`, `combinator_count * u8`
//! (`0 ' ' 1 '>' 2 '+' 3 '~'`). Compound: `spec`, `pseudoElement:optstr`,
//! `u32 simple_count`, `simple_count * simple`. Simple: `u8 kind` (`1 type,
//! 2 universal, 3 id, 4 class, 5 attr, 6 pseudo`) + `spec` + payload:
//! type/id/class = `name:string`; attr = `name:string, u8 op (0 none, 1 '=',
//! 2 '~=', 3 '|=', 4 '^=', 5 '$=', 6 '*='), value:optstr, u8 ci`;
//! pseudo = `name:string, u8 variant`:
//! `0` simple (no payload), `1` selectors (`u32 count`, complexes),
//! `2` has (`u32 count`, each `u8 anchor (0 ' ' 1 '>' 2 '+' 3 '~')` +
//! complex), `3` nth (`f64 a, f64 b, arg:string, of:u8 present [+ u32 count,
//! complexes]`).
//!
//! Query payload (after the header): `u32 selector_count`, then each complex
//! selector (the `parseComplexSelector` array): `u32 part_count`, each part
//! `u8 combinator (0 null, 1 ' ', 2 '>', 3 '+', 4 '~')` + compound. Compound:
//! `tag:optstr, id:optstr, u32 class_count, classes, u32 attr_count, attrs
//! (name:string, u8 op, value:optstr, u8 ci), u32 pseudo_count, pseudos,
//! u8 unsupported`. Pseudo: `name:string, u8 variant`: `0` plain,
//! `1` groups (`u32 count`, complexes), `2` has (`u32 count`, each
//! `u8 combinator (1..4)` + complex), `3` arg (`string`), `4` nth
//! (`f64 a, f64 b`), `5` nth-of (`f64 a, f64 b, u32 count`, complexes).
//!
//! Strings are UTF-16 code units (matching JS string semantics, including
//! lone surrogates produced by query-dialect hex escapes). The UTF-8 ABI
//! entry point decodes UTF-8 first, so lone surrogates can only be produced
//! by escape sequences in the input text, never by raw UTF-8 bytes.

pub type JsString = Vec<u16>;
pub type Spec = [u32; 3];

pub const CSP1_MAGIC: [u8; 4] = *b"CSP1";
pub const CSP1_VERSION: u32 = 1;
pub const DIALECT_STYLE: u32 = 0;
pub const DIALECT_QUERY: u32 = 1;
pub const SELECTOR_ABI_VERSION: u32 = 1;

pub const ERR_OK: u32 = 0;
/// Generic syntax error (`SelectorError` / `SelectorSyntaxError`).
pub const ERR_SYNTAX: u32 = 1;
/// Nesting depth or complex-chain length limit.
pub const ERR_LIMIT: u32 = 2;
/// Unsupported pseudo-class / functional pseudo (style dialect).
pub const ERR_UNSUPPORTED_PSEUDO: u32 = 3;
/// Unterminated bracket / parenthesis / string.
pub const ERR_UNTERMINATED: u32 = 4;
/// Dangling CSS escape.
pub const ERR_ESCAPE: u32 = 5;
/// Invalid `:nth-*()` argument.
pub const ERR_NTH: u32 = 6;
/// Invalid attribute selector.
pub const ERR_ATTRIBUTE: u32 = 7;
/// Empty selector / empty list member / missing required argument.
pub const ERR_EMPTY: u32 = 8;
/// Malformed ABI input (invalid UTF-8 or unknown dialect).
pub const ERR_BAD_INPUT: u32 = 9;

/// `ParseError::position` sentinel for JS errors that carry no `position`.
pub const NO_POSITION: u32 = u32::MAX;

/// Selector parser failure mirroring `SelectorError` (style) /
/// `SelectorSyntaxError` (query): `code` is the ABI status category,
/// `message` is the exact JS message text, `position` is the UTF-16 code
/// unit offset (or [`NO_POSITION`]), `selector` is the JS `.selector` context
/// string (or `None`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError {
    pub code: u32,
    pub position: u32,
    pub message: JsString,
    pub selector: Option<JsString>,
}

impl ParseError {
    /// Lossy UTF-8 view of the message (debug/tests).
    pub fn message_string(&self) -> String {
        String::from_utf16_lossy(&self.message)
    }

    /// Lossy UTF-8 view of the JS `.selector` context (debug/tests).
    pub fn selector_string(&self) -> Option<String> {
        self.selector.as_ref().map(|s| String::from_utf16_lossy(s))
    }
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message_string())
    }
}

impl std::error::Error for ParseError {}

// ---------------------------------------------------------------------------
// Shared helpers (UTF-16 code-unit strings, JS whitespace, escapes, casing)
// ---------------------------------------------------------------------------

fn units(s: &str) -> JsString {
    s.encode_utf16().collect()
}

fn eq_ascii(s: &[u16], ascii: &str) -> bool {
    s.len() == ascii.len() && s.iter().zip(ascii.bytes()).all(|(a, b)| *a == b as u16)
}

fn cat(parts: &[&[u16]]) -> JsString {
    let mut out = Vec::new();
    let mut total = 0;
    for p in parts {
        total += p.len();
    }
    out.reserve(total);
    for p in parts {
        out.extend_from_slice(p);
    }
    out
}

fn cat_pos(prefix: &str, pos: usize, suffix: &str) -> JsString {
    let mut out = units(prefix);
    out.extend(pos.to_string().encode_utf16());
    out.extend(units(suffix));
    out
}

fn cat_char(prefix: &str, ch: u16, suffix: &str) -> JsString {
    let mut out = units(prefix);
    out.push(ch);
    out.extend(units(suffix));
    out
}

fn err(
    code: u32,
    position: Option<usize>,
    message: JsString,
    selector: Option<&[u16]>,
) -> ParseError {
    ParseError {
        code,
        position: position.map(|p| p as u32).unwrap_or(NO_POSITION),
        message,
        selector: selector.map(|s| s.to_vec()),
    }
}

fn is_ascii_alpha(c: u16) -> bool {
    (0x61..=0x7a).contains(&c) || (0x41..=0x5a).contains(&c)
}

fn is_digit(c: u16) -> bool {
    (0x30..=0x39).contains(&c)
}

fn is_hex_u16(c: u16) -> bool {
    is_digit(c) || (0x61..=0x66).contains(&c) || (0x41..=0x46).contains(&c)
}

fn hex_digit(c: u16) -> u32 {
    if is_digit(c) {
        (c - 0x30) as u32
    } else if (0x61..=0x66).contains(&c) {
        (c - 0x61 + 10) as u32
    } else {
        (c - 0x41 + 10) as u32
    }
}

fn ascii_lower_u16(c: u16) -> u16 {
    if (0x41..=0x5a).contains(&c) {
        c + 0x20
    } else {
        c
    }
}

fn ascii_upper_u16(c: u16) -> u16 {
    if (0x61..=0x7a).contains(&c) {
        c - 0x20
    } else {
        c
    }
}

/// JS `String.prototype.toLowerCase` over UTF-16 code units: ASCII fast path,
/// Unicode full lowercase for scalar values, lone surrogates pass through.
pub(crate) fn js_to_lowercase(s: &[u16]) -> JsString {
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c < 0x80 {
            out.push(ascii_lower_u16(c));
            i += 1;
            continue;
        }
        if (0xd800..=0xdbff).contains(&c)
            && i + 1 < s.len()
            && (0xdc00..=0xdfff).contains(&s[i + 1])
        {
            let cp = 0x10000 + (((c as u32 - 0xd800) << 10) | (s[i + 1] as u32 - 0xdc00));
            if let Some(ch) = char::from_u32(cp) {
                let mut tmp = [0u16; 12];
                let n = push_lowercase(ch, &mut tmp);
                out.extend_from_slice(&tmp[..n]);
                i += 2;
                continue;
            }
        } else if let Some(ch) = char::from_u32(c as u32) {
            let mut tmp = [0u16; 12];
            let n = push_lowercase(ch, &mut tmp);
            out.extend_from_slice(&tmp[..n]);
            i += 1;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn push_lowercase(ch: char, tmp: &mut [u16; 12]) -> usize {
    let mut n = 0;
    for lc in ch.to_lowercase() {
        let mut b = [0u16; 2];
        let u = lc.encode_utf16(&mut b);
        tmp[n..n + u.len()].copy_from_slice(u);
        n += u.len();
    }
    n
}

/// JS `String.prototype.toUpperCase` over UTF-16 code units.
fn js_to_uppercase(s: &[u16]) -> JsString {
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c < 0x80 {
            out.push(ascii_upper_u16(c));
            i += 1;
            continue;
        }
        if (0xd800..=0xdbff).contains(&c)
            && i + 1 < s.len()
            && (0xdc00..=0xdfff).contains(&s[i + 1])
        {
            let cp = 0x10000 + (((c as u32 - 0xd800) << 10) | (s[i + 1] as u32 - 0xdc00));
            if let Some(ch) = char::from_u32(cp) {
                let mut tmp = [0u16; 12];
                let n = push_uppercase(ch, &mut tmp);
                out.extend_from_slice(&tmp[..n]);
                i += 2;
                continue;
            }
        } else if let Some(ch) = char::from_u32(c as u32) {
            let mut tmp = [0u16; 12];
            let n = push_uppercase(ch, &mut tmp);
            out.extend_from_slice(&tmp[..n]);
            i += 1;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn push_uppercase(ch: char, tmp: &mut [u16; 12]) -> usize {
    let mut n = 0;
    for uc in ch.to_uppercase() {
        let mut b = [0u16; 2];
        let u = uc.encode_utf16(&mut b);
        tmp[n..n + u.len()].copy_from_slice(u);
        n += u.len();
    }
    n
}

/// A decoded escape: one or two UTF-16 code units.
struct Esc {
    units: [u16; 2],
    len: usize,
}

fn encode_utf16_units(cp: u32) -> Esc {
    if cp <= 0xffff {
        Esc {
            units: [cp as u16, 0],
            len: 1,
        }
    } else {
        let v = cp - 0x10000;
        Esc {
            units: [0xd800 + (v >> 10) as u16, 0xdc00 + (v & 0x3ff) as u16],
            len: 2,
        }
    }
}

// ---------------------------------------------------------------------------
// Style dialect (src/air-style/selector.mjs)
// ---------------------------------------------------------------------------

const MAX_SELECTOR_DEPTH: usize = 64;
const MAX_COMPLEX_PARTS: usize = 256;

fn is_ws_style(c: u16) -> bool {
    matches!(c, 0x20 | 0x09 | 0x0a | 0x0d | 0x0c)
}

fn skip_ws_style(text: &[u16], pos: usize) -> usize {
    let mut i = pos;
    while i < text.len() && is_ws_style(text[i]) {
        i += 1;
    }
    i
}

fn is_ident_start_style(c: u16) -> bool {
    is_ascii_alpha(c) || c == b'_' as u16 || c == b'-' as u16 || c == b'\\' as u16 || c >= 0x80
}

fn is_ident_char_style(c: u16) -> bool {
    is_ident_start_style(c) || is_digit(c)
}

fn add_spec(a: Spec, b: Spec) -> Spec {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

fn cmp_spec(a: Spec, b: Spec) -> std::cmp::Ordering {
    a.cmp(&b)
}

fn max_spec(a: Spec, b: Spec) -> Spec {
    if cmp_spec(a, b) != std::cmp::Ordering::Less {
        a
    } else {
        b
    }
}

fn is_simple_pseudo_style(name: &[u16]) -> bool {
    const NAMES: [&str; 16] = [
        "hover",
        "active",
        "focus",
        "focus-visible",
        "focus-within",
        "disabled",
        "checked",
        "enabled",
        "first-child",
        "last-child",
        "only-child",
        "first-of-type",
        "last-of-type",
        "only-of-type",
        "empty",
        "root",
    ];
    NAMES.iter().any(|n| eq_ascii(name, n))
}

fn is_nth_pseudo_style(name: &[u16]) -> bool {
    const NAMES: [&str; 4] = [
        "nth-child",
        "nth-last-child",
        "nth-of-type",
        "nth-last-of-type",
    ];
    NAMES.iter().any(|n| eq_ascii(name, n))
}

fn is_legacy_pseudo_element_style(name: &[u16]) -> bool {
    const NAMES: [&str; 10] = [
        "before",
        "after",
        "first-line",
        "first-letter",
        "selection",
        "placeholder",
        "marker",
        "backdrop",
        "cue",
        "file-selector-button",
    ];
    NAMES.iter().any(|n| eq_ascii(name, n))
}

fn is_state_pseudo_style(name: &[u16]) -> bool {
    const NAMES: [&str; 5] = ["hover", "active", "focus", "focus-visible", "focus-within"];
    NAMES.iter().any(|n| eq_ascii(name, n))
}

/// `normalizePseudoElement` (selector.mjs): normalize a pseudo-element name or
/// selector suffix to `::name` (lower-case name, optional parenthesized
/// argument kept trimmed). Returns `None` for malformed input.
pub fn normalize_pseudo_element(value: &[u16]) -> Option<JsString> {
    let mut s = trim_js(value);
    if s.is_empty() {
        return None;
    }
    if s.len() >= 2 && s[0] == b':' as u16 && s[1] == b':' as u16 {
        s = &s[2..];
    } else if s[0] == b':' as u16 {
        s = &s[1..];
    }
    if s.is_empty() {
        return None;
    }
    let first = s[0];
    if !(is_ascii_alpha(first) || first == b'_' as u16 || first == b'-' as u16) {
        return None;
    }
    let mut i = 1;
    while i < s.len() {
        let c = s[i];
        if is_ascii_alpha(c) || is_digit(c) || c == b'_' as u16 || c == b'-' as u16 {
            i += 1;
        } else {
            break;
        }
    }
    let name = js_to_lowercase(&s[..i]);
    let rest = &s[i..];
    let args = if rest.is_empty() {
        Vec::new()
    } else {
        if rest.len() < 2 || rest[0] != b'(' as u16 || rest[rest.len() - 1] != b')' as u16 {
            return None;
        }
        let inner = trim_js(&rest[1..rest.len() - 1]);
        if inner.is_empty() {
            return None;
        }
        let mut a = vec![b'(' as u16];
        a.extend_from_slice(inner);
        a.push(b')' as u16);
        a
    };
    let mut out = vec![b':' as u16, b':' as u16];
    out.extend_from_slice(&name);
    out.extend_from_slice(&args);
    Some(out)
}

/// `normalizePseudoElement` over a Rust `&str` (convenience wrapper).
pub fn normalize_pseudo_element_str(value: &str) -> Option<String> {
    let u = units(value);
    normalize_pseudo_element(&u).map(|v| String::from_utf16_lossy(&v))
}

fn read_escape_style(text: &[u16], pos: usize) -> Result<(Esc, usize), ParseError> {
    if pos + 1 >= text.len() {
        return Err(err(
            ERR_ESCAPE,
            Some(pos),
            units("Dangling escape"),
            Some(text),
        ));
    }
    let next = text[pos + 1];
    if is_hex_u16(next) {
        let mut i = pos + 1;
        let mut hex: u32 = 0;
        let mut count = 0;
        while i < text.len() && count < 6 && is_hex_u16(text[i]) {
            hex = hex * 16 + hex_digit(text[i]);
            i += 1;
            count += 1;
        }
        if i < text.len() && is_ws_style(text[i]) {
            i += 1;
        }
        let cp = if hex == 0 || hex > 0x10ffff || (0xd800..=0xdfff).contains(&hex) {
            0xfffd
        } else {
            hex
        };
        Ok((encode_utf16_units(cp), i))
    } else {
        Ok((
            Esc {
                units: [next, 0],
                len: 1,
            },
            pos + 2,
        ))
    }
}

fn read_ident_style(text: &[u16], pos: usize) -> Result<(JsString, usize), ParseError> {
    if pos >= text.len() {
        return Err(err(
            ERR_SYNTAX,
            Some(pos),
            units("Expected identifier"),
            Some(text),
        ));
    }
    let mut out = Vec::new();
    let mut i = pos;
    let ch = text[i];
    if ch == b'\\' as u16 {
        let (esc, next) = read_escape_style(text, i)?;
        out.extend_from_slice(&esc.units[..esc.len]);
        i = next;
    } else if !is_ident_start_style(ch) {
        return Err(err(
            ERR_SYNTAX,
            Some(i),
            cat_pos("Expected identifier at position ", i, ""),
            Some(text),
        ));
    } else {
        out.push(ch);
        i += 1;
    }
    while i < text.len() {
        let c = text[i];
        if c == b'\\' as u16 {
            let (esc, next) = read_escape_style(text, i)?;
            out.extend_from_slice(&esc.units[..esc.len]);
            i = next;
            continue;
        }
        if !is_ident_char_style(c) {
            break;
        }
        out.push(c);
        i += 1;
    }
    Ok((out, i))
}

fn read_paren_content_style(text: &[u16], pos: usize) -> Result<(JsString, usize), ParseError> {
    let mut i = pos;
    let mut depth: usize = 1;
    let mut out = Vec::new();
    while i < text.len() {
        let c = text[i];
        if c == b'"' as u16 || c == b'\'' as u16 {
            let quote = c;
            out.push(c);
            i += 1;
            while i < text.len() {
                let d = text[i];
                out.push(d);
                i += 1;
                if d == b'\\' as u16 && i < text.len() {
                    out.push(text[i]);
                    i += 1;
                    continue;
                }
                if d == quote {
                    break;
                }
            }
            continue;
        }
        if c == b'(' as u16 {
            depth += 1;
            out.push(c);
            i += 1;
            continue;
        }
        if c == b')' as u16 {
            depth -= 1;
            if depth == 0 {
                return Ok((out, i + 1));
            }
            out.push(c);
            i += 1;
            continue;
        }
        out.push(c);
        i += 1;
    }
    Err(err(
        ERR_UNTERMINATED,
        Some(pos),
        units("Unterminated pseudo-class parentheses"),
        Some(text),
    ))
}

fn find_top_level_of_keyword(content: &[u16]) -> Option<usize> {
    let mut depth_paren: i32 = 0;
    let mut depth_bracket: i32 = 0;
    let mut quote: u16 = 0;
    let mut i = 0usize;
    while i < content.len() {
        let c = content[i];
        if quote != 0 {
            if c == b'\\' as u16 {
                i += 1;
            } else if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'(' as u16 {
            depth_paren += 1;
        } else if c == b')' as u16 {
            depth_paren -= 1;
        } else if c == b'[' as u16 {
            depth_bracket += 1;
        } else if c == b']' as u16 {
            depth_bracket -= 1;
        } else if depth_paren == 0 && depth_bracket == 0 {
            if i + 2 <= content.len()
                && ascii_lower_u16(c) == b'o' as u16
                && ascii_lower_u16(content[i + 1]) == b'f' as u16
            {
                let next_ok = if i + 2 >= content.len() {
                    true
                } else {
                    let n = content[i + 2];
                    !(is_ascii_alpha(n) || is_digit(n) || n == b'_' as u16 || n == b'-' as u16)
                };
                if next_ok && (i == 0 || is_ws_style(content[i - 1])) {
                    return Some(i);
                }
            }
        }
        i += 1;
    }
    None
}

/// JS `Number(s)` for a string that already matched `^[+-]?\d+$`, with
/// `Number.isSafeInteger` validation. Returns `None` when not a safe integer.
fn js_safe_integer(s: &[u16]) -> Option<f64> {
    let text: String = String::from_utf16_lossy(s);
    let n: f64 = text.parse().ok()?;
    if n.is_finite() && n.fract() == 0.0 && n.abs() <= 9007199254740991.0 {
        Some(n)
    } else {
        None
    }
}

/// JS `Number(s)` for a decimal-integer string (no safe-integer check; query
/// dialect keeps `Infinity`/rounded doubles like `Number`).
fn js_number(s: &[u16]) -> f64 {
    let text: String = String::from_utf16_lossy(s);
    text.parse::<f64>().unwrap_or(f64::NAN)
}

fn is_signed_digits(s: &[u16]) -> bool {
    if s.is_empty() {
        return false;
    }
    let mut i = 0;
    if s[0] == b'+' as u16 || s[0] == b'-' as u16 {
        i = 1;
    }
    if i >= s.len() {
        return false;
    }
    s[i..].iter().all(|c| is_digit(*c))
}

struct StyleNth {
    a: f64,
    b: f64,
    of: Option<Vec<StyleComplex>>,
}

fn msg_nth_invalid_style(text: &[u16]) -> JsString {
    let mut out = units("Invalid :nth-child() argument '");
    out.extend_from_slice(text);
    out.push(b'\'' as u16);
    out
}

fn parse_nth_style(
    raw: &[u16],
    source: &[u16],
    position: usize,
    depth: usize,
) -> Result<StyleNth, ParseError> {
    let text = trim_js(raw);
    if text.is_empty() {
        return Err(err(
            ERR_NTH,
            Some(position),
            units("Empty :nth-child() argument"),
            Some(source),
        ));
    }
    let of_at = find_top_level_of_keyword(text);
    let mut an_plus_b: &[u16] = text;
    let mut of_selectors: Option<Vec<StyleComplex>> = None;
    if let Some(at) = of_at {
        an_plus_b = trim_js(&text[..at]);
        let of_text = trim_js(&text[at + 2..]);
        if an_plus_b.is_empty() {
            return Err(err(
                ERR_NTH,
                Some(position),
                msg_nth_invalid_style(text),
                Some(source),
            ));
        }
        if of_text.is_empty() {
            return Err(err(
                ERR_NTH,
                Some(position),
                units("':nth-child() 'of' requires a selector"),
                Some(source),
            ));
        }
        if let Some(second) = find_top_level_of_keyword(of_text) {
            if second > 0 && is_ws_style(of_text[second - 1]) {
                return Err(err(
                    ERR_NTH,
                    Some(position),
                    msg_nth_invalid_style(text),
                    Some(source),
                ));
            }
        }
        let inner = parse_selector_list_units(of_text, depth + 1)?;
        of_selectors = Some(inner.selectors);
    }
    let compact: Vec<u16> = an_plus_b
        .iter()
        .copied()
        .filter(|c| !is_js_ws(*c))
        .map(ascii_lower_u16)
        .collect();
    if compact.is_empty() {
        return Err(err(
            ERR_NTH,
            Some(position),
            units("Empty :nth-child() argument"),
            Some(source),
        ));
    }
    let invalid = || {
        err(
            ERR_NTH,
            Some(position),
            msg_nth_invalid_style(text),
            Some(source),
        )
    };
    let (a, b) = if eq_ascii(&compact, "odd") {
        (2.0, 1.0)
    } else if eq_ascii(&compact, "even") {
        (2.0, 0.0)
    } else if is_signed_digits(&compact) {
        let b = js_safe_integer(&compact).ok_or_else(invalid)?;
        (0.0, b)
    } else {
        let mut idx = 0usize;
        if idx < compact.len() && (compact[idx] == b'+' as u16 || compact[idx] == b'-' as u16) {
            idx += 1;
        }
        while idx < compact.len() && is_digit(compact[idx]) {
            idx += 1;
        }
        if idx >= compact.len() || compact[idx] != b'n' as u16 {
            return Err(invalid());
        }
        let a_str = &compact[..idx];
        let b_str = &compact[idx + 1..];
        if !b_str.is_empty() && !is_signed_digits(b_str) {
            return Err(invalid());
        }
        let a = if a_str.is_empty() || eq_ascii(a_str, "+") {
            1.0
        } else if eq_ascii(a_str, "-") {
            -1.0
        } else {
            js_safe_integer(a_str).ok_or_else(invalid)?
        };
        let b = if b_str.is_empty() {
            0.0
        } else {
            js_safe_integer(b_str).ok_or_else(invalid)?
        };
        (a, b)
    };
    Ok(StyleNth {
        a,
        b,
        of: of_selectors,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttrOp {
    None,
    Equals,
    Includes,
    DashMatch,
    Prefix,
    Suffix,
    Substring,
}

impl AttrOp {
    pub fn code(self) -> u8 {
        match self {
            AttrOp::None => 0,
            AttrOp::Equals => 1,
            AttrOp::Includes => 2,
            AttrOp::DashMatch => 3,
            AttrOp::Prefix => 4,
            AttrOp::Suffix => 5,
            AttrOp::Substring => 6,
        }
    }

    pub fn js_str(self) -> Option<&'static str> {
        match self {
            AttrOp::None => None,
            AttrOp::Equals => Some("="),
            AttrOp::Includes => Some("~="),
            AttrOp::DashMatch => Some("|="),
            AttrOp::Prefix => Some("^="),
            AttrOp::Suffix => Some("$="),
            AttrOp::Substring => Some("*="),
        }
    }
}

fn parse_attribute_style(text: &[u16], pos: usize) -> Result<(StyleSimple, usize), ParseError> {
    let mut i = skip_ws_style(text, pos);
    let (name_raw, name_end) = read_ident_style(text, i)?;
    let name = js_to_lowercase(&name_raw);
    i = skip_ws_style(text, name_end);
    if text.get(i) == Some(&(b']' as u16)) {
        return Ok((
            StyleSimple::Attr {
                name,
                op: AttrOp::None,
                value: None,
                case_insensitive: false,
                spec: [0, 1, 0],
            },
            i + 1,
        ));
    }
    let ch = text.get(i).copied();
    let op = if ch == Some(b'=' as u16) {
        i += 1;
        AttrOp::Equals
    } else if matches!(ch, Some(c) if c == b'~' as u16 || c == b'^' as u16 || c == b'$' as u16 || c == b'*' as u16 || c == b'|' as u16)
        && text.get(i + 1) == Some(&(b'=' as u16))
    {
        let op = match ch.unwrap() as u8 {
            b'~' => AttrOp::Includes,
            b'^' => AttrOp::Prefix,
            b'$' => AttrOp::Suffix,
            b'*' => AttrOp::Substring,
            _ => AttrOp::DashMatch,
        };
        i += 2;
        op
    } else {
        return Err(err(
            ERR_ATTRIBUTE,
            Some(i),
            cat_pos("Invalid attribute operator at position ", i, ""),
            Some(text),
        ));
    };
    i = skip_ws_style(text, i);
    let mut value: JsString = Vec::new();
    let first = text.get(i).copied();
    if first == Some(b'"' as u16) || first == Some(b'\'' as u16) {
        let quote = first.unwrap();
        i += 1;
        let mut closed = false;
        while i < text.len() {
            let c = text[i];
            if c == b'\\' as u16 && i + 1 < text.len() {
                let next = text[i + 1];
                if next != b'\n' as u16 && next != b'\r' as u16 {
                    let (esc, next_pos) = read_escape_style(text, i)?;
                    value.extend_from_slice(&esc.units[..esc.len]);
                    i = next_pos;
                    continue;
                }
                i += 2;
                continue;
            }
            if c == quote {
                closed = true;
                i += 1;
                break;
            }
            value.push(c);
            i += 1;
        }
        if !closed {
            return Err(err(
                ERR_ATTRIBUTE,
                Some(i),
                units("Unterminated attribute string"),
                Some(text),
            ));
        }
    } else {
        let val_start = i;
        while i < text.len() && !is_ws_style(text[i]) && text[i] != b']' as u16 {
            if text[i] == b'\\' as u16 && i + 1 < text.len() {
                let next = text[i + 1];
                if next == b'\n' as u16 || next == b'\r' as u16 {
                    return Err(err(
                        ERR_ATTRIBUTE,
                        Some(i),
                        units("Invalid attribute value escape"),
                        Some(text),
                    ));
                }
                let (esc, next_pos) = read_escape_style(text, i)?;
                value.extend_from_slice(&esc.units[..esc.len]);
                i = next_pos;
                continue;
            }
            let c = text[i];
            if c == b'=' as u16
                || c == b'"' as u16
                || c == b'\'' as u16
                || c == b'[' as u16
            {
                return Err(err(
                    ERR_ATTRIBUTE,
                    Some(i),
                    cat_char("Invalid attribute value character '", c, "'"),
                    Some(text),
                ));
            }
            value.push(c);
            i += 1;
        }
        if i == val_start {
            return Err(err(
                ERR_ATTRIBUTE,
                Some(i),
                units("Expected attribute value"),
                Some(text),
            ));
        }
    }
    i = skip_ws_style(text, i);
    let mut case_insensitive = false;
    if i < text.len() {
        let c = text[i];
        if c == b'i' as u16 || c == b'I' as u16 || c == b's' as u16 || c == b'S' as u16 {
            let next = text.get(i + 1).copied();
            if next.is_none()
                || next == Some(b']' as u16)
                || next.map(is_ws_style).unwrap_or(false)
            {
                case_insensitive = c == b'i' as u16 || c == b'I' as u16;
                i += 1;
            }
        }
    }
    i = skip_ws_style(text, i);
    if text.get(i) != Some(&(b']' as u16)) {
        return Err(err(
            ERR_ATTRIBUTE,
            Some(i),
            units("Expected ']'"),
            Some(text),
        ));
    }
    Ok((
        StyleSimple::Attr {
            name,
            op,
            value: Some(value),
            case_insensitive,
            spec: [0, 1, 0],
        },
        i + 1,
    ))
}

fn read_namespace_element_style(
    text: &[u16],
    pos: usize,
    simples: &mut Vec<StyleSimple>,
) -> Result<usize, ParseError> {
    if pos >= text.len()
        || is_ws_style(text[pos])
        || text[pos] == b',' as u16
        || text[pos] == b'>' as u16
        || text[pos] == b'+' as u16
        || text[pos] == b'~' as u16
    {
        return Err(err(
            ERR_SYNTAX,
            Some(pos),
            units("Namespace separator \"|\" must be followed by a type or universal selector"),
            Some(text),
        ));
    }
    if text[pos] == b'*' as u16 {
        simples.push(StyleSimple::Universal { spec: [0, 0, 0] });
        return Ok(pos + 1);
    }
    if is_ident_start_style(text[pos]) {
        let (name, end) = read_ident_style(text, pos)?;
        simples.push(StyleSimple::Type {
            name: js_to_uppercase(&name),
            spec: [0, 0, 1],
        });
        return Ok(end);
    }
    if text[pos] == b'.' as u16
        || text[pos] == b'#' as u16
        || text[pos] == b'[' as u16
        || text[pos] == b':' as u16
    {
        return Ok(pos);
    }
    Err(err(
        ERR_SYNTAX,
        Some(pos),
        cat_char("Unexpected character '", text[pos], "' after namespace separator"),
        Some(text),
    ))
}

fn parse_compound_style(
    text: &[u16],
    start_pos: usize,
    depth: usize,
) -> Result<(StyleCompound, Option<JsString>, usize), ParseError> {
    if depth > MAX_SELECTOR_DEPTH {
        return Err(err(
            ERR_LIMIT,
            Some(start_pos),
            units("Selector nesting too deep"),
            Some(text),
        ));
    }
    let mut pos = start_pos;
    let mut simples: Vec<StyleSimple> = Vec::new();
    let mut pseudo_element: Option<JsString> = None;
    while pos < text.len() {
        let ch = text[pos];
        if is_ws_style(ch)
            || ch == b',' as u16
            || ch == b'>' as u16
            || ch == b'+' as u16
            || ch == b'~' as u16
        {
            break;
        }
        if let Some(pe) = pseudo_element.clone() {
            if ch != b':' as u16 || text.get(pos + 1) == Some(&(b':' as u16)) {
                return Err(err(
                    ERR_SYNTAX,
                    Some(pos),
                    cat(&[&units("Unexpected content after pseudo-element '"), &pe, &units("'")]),
                    Some(text),
                ));
            }
            let (after_name, after_end) = read_ident_style(text, pos + 1)?;
            let after_lower = js_to_lowercase(&after_name);
            if text.get(after_end) == Some(&(b'(' as u16)) || !is_state_pseudo_style(&after_lower) {
                return Err(err(
                    ERR_SYNTAX,
                    Some(pos),
                    cat(&[
                        &units("Only user-action pseudo-classes may follow pseudo-element '"),
                        &pe,
                        &units("'"),
                    ]),
                    Some(text),
                ));
            }
            simples.push(StyleSimple::Pseudo(StylePseudo {
                name: after_lower,
                spec: [0, 1, 0],
                kind: StylePseudoKind::Simple,
            }));
            pos = after_end;
            continue;
        }
        if ch == b'|' as u16 {
            if !simples.is_empty() {
                return Err(err(
                    ERR_SYNTAX,
                    Some(pos),
                    units("Namespace selector must come first"),
                    Some(text),
                ));
            }
            pos = read_namespace_element_style(text, pos + 1, &mut simples)?;
            continue;
        }
        if ch == b'*' as u16 {
            if !simples.is_empty() {
                return Err(err(
                    ERR_SYNTAX,
                    Some(pos),
                    units("Universal selector must come first"),
                    Some(text),
                ));
            }
            if text.get(pos + 1) == Some(&(b'|' as u16)) {
                pos = read_namespace_element_style(text, pos + 2, &mut simples)?;
                continue;
            }
            simples.push(StyleSimple::Universal { spec: [0, 0, 0] });
            pos += 1;
            continue;
        }
        if ch == b'#' as u16 {
            let (name, end) = read_ident_style(text, pos + 1)?;
            simples.push(StyleSimple::Id {
                name,
                spec: [1, 0, 0],
            });
            pos = end;
            continue;
        }
        if ch == b'.' as u16 {
            let (name, end) = read_ident_style(text, pos + 1)?;
            simples.push(StyleSimple::Class {
                name,
                spec: [0, 1, 0],
            });
            pos = end;
            continue;
        }
        if ch == b'[' as u16 {
            let (simple, end) = parse_attribute_style(text, pos + 1)?;
            simples.push(simple);
            pos = end;
            continue;
        }
        if ch == b':' as u16 {
            if text.get(pos + 1) == Some(&(b':' as u16)) {
                let (name, mut end) = read_ident_style(text, pos + 2)?;
                let name_lower = js_to_lowercase(&name);
                let mut suffix: Vec<u16> = Vec::new();
                if text.get(end) == Some(&(b'(' as u16)) {
                    let (content, after) = read_paren_content_style(text, end + 1)?;
                    end = after;
                    suffix.push(b'(' as u16);
                    suffix.extend_from_slice(trim_js(&content));
                    suffix.push(b')' as u16);
                }
                let mut candidate = vec![b':' as u16, b':' as u16];
                candidate.extend_from_slice(&name_lower);
                candidate.extend_from_slice(&suffix);
                match normalize_pseudo_element(&candidate) {
                    Some(pe) => pseudo_element = Some(pe),
                    None => {
                        return Err(err(
                            ERR_SYNTAX,
                            Some(end),
                            units("Invalid pseudo-element name"),
                            Some(text),
                        ))
                    }
                }
                pos = end;
                continue;
            }
            let (name, mut end) = read_ident_style(text, pos + 1)?;
            let name_lower = js_to_lowercase(&name);
            if is_legacy_pseudo_element_style(&name_lower) {
                if text.get(end) == Some(&(b'(' as u16)) {
                    return Err(err(
                        ERR_SYNTAX,
                        Some(end),
                        cat(&[
                            &units("Legacy pseudo-element ':"),
                            &name_lower,
                            &units("' does not take arguments"),
                        ]),
                        Some(text),
                    ));
                }
                let mut pe = vec![b':' as u16, b':' as u16];
                pe.extend_from_slice(&name_lower);
                pseudo_element = Some(pe);
                pos = end;
                continue;
            }
            if text.get(end) == Some(&(b'(' as u16)) {
                let (content, after) = read_paren_content_style(text, end + 1)?;
                end = after;
                if eq_ascii(&name_lower, "not")
                    || eq_ascii(&name_lower, "is")
                    || eq_ascii(&name_lower, "where")
                {
                    let inner = trim_js(&content);
                    if inner.is_empty() {
                        return Err(err(
                            ERR_EMPTY,
                            Some(end),
                            cat(&[&units(":"), &name_lower, &units("() requires a selector")]),
                            Some(text),
                        ));
                    }
                    let inner_ast = parse_selector_list_units(inner, depth + 1)?;
                    let spec = if eq_ascii(&name_lower, "where") {
                        [0, 0, 0]
                    } else {
                        inner_ast.spec
                    };
                    simples.push(StyleSimple::Pseudo(StylePseudo {
                        name: name_lower,
                        spec,
                        kind: StylePseudoKind::Selectors(inner_ast.selectors),
                    }));
                    pos = end;
                    continue;
                }
                if eq_ascii(&name_lower, "has") {
                    let relatives = if trim_js(&content).is_empty() {
                        None
                    } else {
                        Some(parse_relative_selector_list(&content, depth)?)
                    };
                    let relatives = match relatives {
                        Some(r) if !r.is_empty() => r,
                        _ => {
                            return Err(err(
                                ERR_EMPTY,
                                Some(end),
                                units(":has() requires a selector"),
                                Some(text),
                            ))
                        }
                    };
                    let mut spec = [0, 0, 0];
                    for r in &relatives {
                        spec = max_spec(spec, r.selector.spec);
                    }
                    simples.push(StyleSimple::Pseudo(StylePseudo {
                        name: name_lower,
                        spec,
                        kind: StylePseudoKind::Has(relatives),
                    }));
                    pos = end;
                    continue;
                }
                if is_nth_pseudo_style(&name_lower) {
                    let nth = parse_nth_style(&content, text, end, depth)?;
                    let arg = trim_js(&content).to_vec();
                    let (spec, of) = match nth.of {
                        Some(of) => {
                            let mut best = [0, 0, 0];
                            for c in &of {
                                best = max_spec(best, c.spec);
                            }
                            (add_spec([0, 1, 0], best), Some(of))
                        }
                        None => ([0, 1, 0], None),
                    };
                    simples.push(StyleSimple::Pseudo(StylePseudo {
                        name: name_lower,
                        spec,
                        kind: StylePseudoKind::Nth {
                            a: nth.a,
                            b: nth.b,
                            arg,
                            of,
                        },
                    }));
                    pos = end;
                    continue;
                }
                return Err(err(
                    ERR_UNSUPPORTED_PSEUDO,
                    Some(end),
                    cat(&[
                        &units("Unsupported functional pseudo-class ':"),
                        &name_lower,
                        &units("()'"),
                    ]),
                    Some(text),
                ));
            }
            if !is_simple_pseudo_style(&name_lower) {
                return Err(err(
                    ERR_UNSUPPORTED_PSEUDO,
                    Some(end),
                    cat(&[&units("Unsupported pseudo-class ':"), &name_lower, &units("'")]),
                    Some(text),
                ));
            }
            simples.push(StyleSimple::Pseudo(StylePseudo {
                name: name_lower,
                spec: [0, 1, 0],
                kind: StylePseudoKind::Simple,
            }));
            pos = end;
            continue;
        }
        if is_ident_start_style(ch) {
            if !simples.is_empty() {
                return Err(err(
                    ERR_SYNTAX,
                    Some(pos),
                    cat_pos("Unexpected type selector at position ", pos, ""),
                    Some(text),
                ));
            }
            let (name, end) = read_ident_style(text, pos)?;
            if text.get(end) == Some(&(b'|' as u16)) {
                pos = read_namespace_element_style(text, end + 1, &mut simples)?;
                continue;
            }
            simples.push(StyleSimple::Type {
                name: js_to_uppercase(&name),
                spec: [0, 0, 1],
            });
            pos = end;
            continue;
        }
        return Err(err(
            ERR_SYNTAX,
            Some(pos),
            cat_char("Unexpected character '", ch, "'"),
            Some(text),
        ));
    }
    if simples.is_empty() && pseudo_element.is_none() {
        return Err(err(
            ERR_SYNTAX,
            Some(start_pos),
            units("Expected a simple selector"),
            Some(text),
        ));
    }
    let mut spec = [0, 0, 0];
    for s in &simples {
        spec = add_spec(spec, simple_spec(s));
    }
    if pseudo_element.is_some() {
        spec = add_spec(spec, [0, 0, 1]);
    }
    Ok((
        StyleCompound {
            simples,
            pseudo_element: pseudo_element.clone(),
            spec,
        },
        pseudo_element,
        pos,
    ))
}

fn simple_spec(s: &StyleSimple) -> Spec {
    match s {
        StyleSimple::Type { spec, .. }
        | StyleSimple::Universal { spec }
        | StyleSimple::Id { spec, .. }
        | StyleSimple::Class { spec, .. }
        | StyleSimple::Attr { spec, .. } => *spec,
        StyleSimple::Pseudo(p) => p.spec,
    }
}

fn combinator_code(c: u16) -> u8 {
    match c as u8 {
        b'>' => 1,
        b'+' => 2,
        b'~' => 3,
        _ => 0,
    }
}

fn parse_complex_style(
    text: &[u16],
    start_pos: usize,
    depth: usize,
) -> Result<(StyleComplex, Option<JsString>, usize), ParseError> {
    let (first, first_pe, mut pos) = parse_compound_style(text, start_pos, depth)?;
    let mut parts = vec![first];
    let mut combinators: Vec<u8> = Vec::new();
    let mut pseudo_element = first_pe;
    loop {
        let ws_start = pos;
        pos = skip_ws_style(text, pos);
        let had_ws = pos > ws_start;
        if pos >= text.len() {
            break;
        }
        let ch = text[pos];
        if ch == b',' as u16 {
            break;
        }
        if let Some(pe) = &pseudo_element {
            return Err(err(
                ERR_SYNTAX,
                Some(pos),
                cat(&[&units("Pseudo-element '"), pe, &units("' must be last in selector")]),
                Some(text),
            ));
        }
        if ch == b'>' as u16 || ch == b'+' as u16 || ch == b'~' as u16 {
            pos = skip_ws_style(text, pos + 1);
            if pos >= text.len()
                || text[pos] == b',' as u16
                || text[pos] == b'>' as u16
                || text[pos] == b'+' as u16
                || text[pos] == b'~' as u16
            {
                return Err(err(
                    ERR_SYNTAX,
                    Some(pos),
                    cat_char("Dangling combinator '", ch, "'"),
                    Some(text),
                ));
            }
            if parts.len() >= MAX_COMPLEX_PARTS {
                return Err(err(
                    ERR_LIMIT,
                    Some(pos),
                    units("Too many compound selectors in chain"),
                    Some(text),
                ));
            }
            let (next, next_pe, next_pos) = parse_compound_style(text, pos, depth)?;
            combinators.push(combinator_code(ch));
            parts.push(next);
            if next_pe.is_some() {
                pseudo_element = next_pe;
            }
            pos = next_pos;
            continue;
        }
        if had_ws {
            if parts.len() >= MAX_COMPLEX_PARTS {
                return Err(err(
                    ERR_LIMIT,
                    Some(pos),
                    units("Too many compound selectors in chain"),
                    Some(text),
                ));
            }
            let (next, next_pe, next_pos) = parse_compound_style(text, pos, depth)?;
            combinators.push(0);
            parts.push(next);
            if next_pe.is_some() {
                pseudo_element = next_pe;
            }
            pos = next_pos;
            continue;
        }
        return Err(err(
            ERR_SYNTAX,
            Some(pos),
            cat_char("Unexpected character '", ch, "'"),
            Some(text),
        ));
    }
    let mut spec = [0, 0, 0];
    for p in &parts {
        spec = add_spec(spec, p.spec);
    }
    Ok((
        StyleComplex {
            parts,
            combinators,
            spec,
            pseudo_element: pseudo_element.clone(),
        },
        pseudo_element,
        pos,
    ))
}

fn parse_selector_list_units(text: &[u16], depth: usize) -> Result<StyleList, ParseError> {
    if depth > MAX_SELECTOR_DEPTH {
        return Err(err(
            ERR_LIMIT,
            Some(0),
            units("Selector nesting too deep"),
            Some(text),
        ));
    }
    let mut pos = skip_ws_style(text, 0);
    if pos >= text.len() {
        return Err(err(
            ERR_EMPTY,
            Some(0),
            units("Empty selector list"),
            Some(text),
        ));
    }
    let mut selectors: Vec<StyleComplex> = Vec::new();
    loop {
        pos = skip_ws_style(text, pos);
        if pos >= text.len() {
            return Err(err(
                ERR_EMPTY,
                Some(pos),
                units("Expected a selector after comma"),
                Some(text),
            ));
        }
        let (complex, _pe, end) = parse_complex_style(text, pos, depth)?;
        selectors.push(complex);
        pos = skip_ws_style(text, end);
        if pos >= text.len() {
            break;
        }
        if text[pos] == b',' as u16 {
            pos += 1;
            continue;
        }
        return Err(err(
            ERR_SYNTAX,
            Some(pos),
            cat_char("Unexpected character '", text[pos], "'"),
            Some(text),
        ));
    }
    let mut spec = [0, 0, 0];
    for c in &selectors {
        spec = max_spec(spec, c.spec);
    }
    Ok(StyleList {
        text: trim_js(text).to_vec(),
        selectors,
        spec,
    })
}

fn parse_relative_selector_list(
    content: &[u16],
    depth: usize,
) -> Result<Vec<StyleRelative>, ParseError> {
    if depth > MAX_SELECTOR_DEPTH {
        return Err(err(
            ERR_LIMIT,
            None,
            units("Selector nesting too deep"),
            Some(content),
        ));
    }
    let mut segments: Vec<&[u16]> = Vec::new();
    let mut depth_paren: i32 = 0;
    let mut depth_bracket: i32 = 0;
    let mut quote: u16 = 0;
    let mut start = 0usize;
    let mut i = 0usize;
    while i < content.len() {
        let c = content[i];
        if quote != 0 {
            if c == b'\\' as u16 {
                i += 1;
            } else if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 {
            quote = c;
        } else if c == b'(' as u16 {
            depth_paren += 1;
        } else if c == b')' as u16 {
            depth_paren -= 1;
        } else if c == b'[' as u16 {
            depth_bracket += 1;
        } else if c == b']' as u16 {
            depth_bracket -= 1;
        } else if c == b',' as u16 && depth_paren == 0 && depth_bracket == 0 {
            segments.push(&content[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    segments.push(&content[start..]);
    let mut relatives: Vec<StyleRelative> = Vec::new();
    for segment in segments {
        let trimmed = trim_js(segment);
        if trimmed.is_empty() {
            return Err(err(
                ERR_EMPTY,
                None,
                units("Empty selector inside :has()"),
                Some(content),
            ));
        }
        let mut anchor = 0u8;
        let mut body = trimmed;
        if body[0] == b'>' as u16 || body[0] == b'+' as u16 || body[0] == b'~' as u16 {
            anchor = combinator_code(body[0]);
            body = trim_js(&body[1..]);
            if body.is_empty() {
                return Err(err(
                    ERR_SYNTAX,
                    None,
                    units(":has() requires a selector after combinator"),
                    Some(content),
                ));
            }
        }
        let ast = parse_selector_list_units(body, depth + 1)?;
        if ast.selectors.len() != 1 {
            return Err(err(
                ERR_SYNTAX,
                None,
                units("Invalid :has() argument"),
                Some(content),
            ));
        }
        let selector = ast.selectors.into_iter().next().unwrap();
        relatives.push(StyleRelative { anchor, selector });
    }
    Ok(relatives)
}

// ---------------------------------------------------------------------------
// Query dialect (src/air-vnode/query.mjs)
// ---------------------------------------------------------------------------

fn is_js_ws(c: u16) -> bool {
    matches!(
        c,
        0x09 | 0x0a | 0x0b | 0x0c | 0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a
            | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff
    )
}

fn trim_js(s: &[u16]) -> &[u16] {
    let mut a = 0;
    let mut b = s.len();
    while a < b && is_js_ws(s[a]) {
        a += 1;
    }
    while b > a && is_js_ws(s[b - 1]) {
        b -= 1;
    }
    &s[a..b]
}

fn is_ident_char_query(c: u16) -> bool {
    c >= 0x80
        || (0x41..=0x5a).contains(&c)
        || (0x61..=0x7a).contains(&c)
        || (0x30..=0x39).contains(&c)
        || c == b'_' as u16
        || c == b'-' as u16
}

/// ASCII `[\w-]` (JS regex class) used by the query-dialect pseudo and tag
/// token regexes; unlike `isIdentChar` this excludes non-ASCII code units.
fn is_word_or_dash_ascii(c: u16) -> bool {
    is_ascii_alpha(c) || is_digit(c) || c == b'_' as u16 || c == b'-' as u16
}

fn skip_escape_end(s: &[u16], i: usize) -> usize {
    if i + 1 >= s.len() {
        return i + 1;
    }
    if !is_hex_u16(s[i + 1]) {
        return i + 2;
    }
    let mut j = i + 1;
    let mut count = 0;
    while j < s.len() && count < 6 && is_hex_u16(s[j]) {
        j += 1;
        count += 1;
    }
    if j < s.len() && is_js_ws(s[j]) {
        j += 1;
    }
    j
}

fn read_css_escape(s: &[u16], i: usize) -> (Esc, usize) {
    if i + 1 >= s.len() {
        return (
            Esc {
                units: [0, 0],
                len: 0,
            },
            i + 1,
        );
    }
    let next = s[i + 1];
    if is_hex_u16(next) {
        let mut j = i + 1;
        let mut hex: u32 = 0;
        let mut count = 0;
        while j < s.len() && count < 6 && is_hex_u16(s[j]) {
            hex = hex * 16 + hex_digit(s[j]);
            j += 1;
            count += 1;
        }
        if j < s.len() && is_js_ws(s[j]) {
            j += 1;
        }
        let esc = if hex > 0 && hex <= 0x10ffff {
            encode_utf16_units(hex)
        } else {
            Esc {
                units: [0xfffd, 0],
                len: 1,
            }
        };
        (esc, j)
    } else {
        (
            Esc {
                units: [next, 0],
                len: 1,
            },
            i + 2,
        )
    }
}

fn read_ident_query(s: &[u16], start: usize) -> (JsString, usize) {
    let mut i = start;
    let mut out = Vec::new();
    while i < s.len() {
        let c = s[i];
        if c == b'\\' as u16 {
            let (esc, next) = read_css_escape(s, i);
            out.extend_from_slice(&esc.units[..esc.len]);
            i = next;
            continue;
        }
        if !is_ident_char_query(c) {
            break;
        }
        out.push(c);
        i += 1;
    }
    (out, i)
}

fn msg_malformed_attr(inner: &[u16]) -> JsString {
    cat(&[
        &units("malformed attribute selector ["),
        inner,
        &units("]"),
    ])
}

fn msg_unterminated_attr_string(inner: &[u16]) -> JsString {
    cat(&[
        &units("unterminated string in attribute selector ["),
        inner,
        &units("]"),
    ])
}

/// `parseAttrSelector(inner, selector)` (query.mjs).
pub fn parse_query_attr_selector_units(
    inner: &[u16],
    selector: &[u16],
) -> Result<QueryAttr, ParseError> {
    let s = trim_js(inner);
    let n = s.len();
    let mut i = 0usize;
    let mut name: JsString = Vec::new();
    while i < n {
        let c = s[i];
        if c == b'\\' as u16 {
            let (esc, next) = read_css_escape(s, i);
            name.extend_from_slice(&esc.units[..esc.len]);
            i = next;
            continue;
        }
        if is_js_ws(c)
            || c == b'=' as u16
            || c == b'~' as u16
            || c == b'^' as u16
            || c == b'$' as u16
            || c == b'*' as u16
            || c == b'|' as u16
            || c == b']' as u16
        {
            break;
        }
        name.push(c);
        i += 1;
    }
    if name.is_empty() {
        return Err(err(
            ERR_ATTRIBUTE,
            None,
            msg_malformed_attr(inner),
            Some(selector),
        ));
    }
    while i < n && is_js_ws(s[i]) {
        i += 1;
    }
    if i >= n {
        return Ok(QueryAttr {
            name,
            op: AttrOp::None,
            value: None,
            case_insensitive: false,
        });
    }
    let op = if i + 1 < n && s[i] == b'~' as u16 && s[i + 1] == b'=' as u16 {
        i += 2;
        AttrOp::Includes
    } else if i + 1 < n && s[i] == b'|' as u16 && s[i + 1] == b'=' as u16 {
        i += 2;
        AttrOp::DashMatch
    } else if i + 1 < n && s[i] == b'^' as u16 && s[i + 1] == b'=' as u16 {
        i += 2;
        AttrOp::Prefix
    } else if i + 1 < n && s[i] == b'$' as u16 && s[i + 1] == b'=' as u16 {
        i += 2;
        AttrOp::Suffix
    } else if i + 1 < n && s[i] == b'*' as u16 && s[i + 1] == b'=' as u16 {
        i += 2;
        AttrOp::Substring
    } else if s[i] == b'=' as u16 {
        i += 1;
        AttrOp::Equals
    } else {
        return Err(err(
            ERR_ATTRIBUTE,
            None,
            msg_malformed_attr(inner),
            Some(selector),
        ));
    };
    while i < n && is_js_ws(s[i]) {
        i += 1;
    }
    if i >= n {
        return Err(err(
            ERR_ATTRIBUTE,
            None,
            msg_malformed_attr(inner),
            Some(selector),
        ));
    }
    let mut value: JsString = Vec::new();
    let q = s[i];
    if q == b'"' as u16 || q == b'\'' as u16 {
        i += 1;
        let mut closed = false;
        while i < n {
            let c = s[i];
            if c == b'\\' as u16 {
                let (esc, next) = read_css_escape(s, i);
                value.extend_from_slice(&esc.units[..esc.len]);
                i = next;
                continue;
            }
            if c == q {
                closed = true;
                i += 1;
                break;
            }
            value.push(c);
            i += 1;
        }
        if !closed {
            return Err(err(
                ERR_ATTRIBUTE,
                None,
                msg_unterminated_attr_string(inner),
                Some(selector),
            ));
        }
    } else {
        while i < n {
            let c = s[i];
            if c == b'\\' as u16 {
                let (esc, next) = read_css_escape(s, i);
                value.extend_from_slice(&esc.units[..esc.len]);
                i = next;
                continue;
            }
            if is_js_ws(c) {
                break;
            }
            value.push(c);
            i += 1;
        }
        if value.is_empty() {
            return Err(err(
                ERR_ATTRIBUTE,
                None,
                msg_malformed_attr(inner),
                Some(selector),
            ));
        }
    }
    while i < n && is_js_ws(s[i]) {
        i += 1;
    }
    let mut case_insensitive = false;
    if i < n {
        let flag = js_to_lowercase(&s[i..]);
        if eq_ascii(&flag, "i") {
            case_insensitive = true;
        } else if !eq_ascii(&flag, "s") {
            return Err(err(
                ERR_ATTRIBUTE,
                None,
                msg_malformed_attr(inner),
                Some(selector),
            ));
        }
    }
    Ok(QueryAttr {
        name,
        op,
        value: Some(value),
        case_insensitive,
    })
}

fn msg_query_nth_invalid(arg: &[u16]) -> JsString {
    let mut out = units("invalid :nth-child() argument \"");
    out.extend_from_slice(arg);
    out.push(b'"' as u16);
    out
}

/// `parseNth(arg, selector)` (query.mjs).
pub fn parse_query_nth_units(arg: &[u16], selector: &[u16]) -> Result<(f64, f64), ParseError> {
    let lower: Vec<u16> = trim_js(arg).iter().map(|c| ascii_lower_u16(*c)).collect();
    let s: Vec<u16> = lower.iter().copied().filter(|c| !is_js_ws(*c)).collect();
    if s.is_empty() {
        return Err(err(
            ERR_NTH,
            None,
            units("empty :nth-child() argument"),
            Some(selector),
        ));
    }
    let invalid = || err(ERR_NTH, None, msg_query_nth_invalid(arg), Some(selector));
    if eq_ascii(&s, "odd") {
        return Ok((2.0, 1.0));
    }
    if eq_ascii(&s, "even") {
        return Ok((2.0, 0.0));
    }
    if is_signed_digits(&s) {
        return Ok((0.0, js_number(&s)));
    }
    let mut idx = 0usize;
    if idx < s.len() && (s[idx] == b'+' as u16 || s[idx] == b'-' as u16) {
        idx += 1;
    }
    while idx < s.len() && is_digit(s[idx]) {
        idx += 1;
    }
    if idx >= s.len() || s[idx] != b'n' as u16 {
        return Err(invalid());
    }
    let a_str = &s[..idx];
    let b_str = &s[idx + 1..];
    if !b_str.is_empty() && !is_signed_digits(b_str) {
        return Err(invalid());
    }
    let a = if a_str.is_empty() || eq_ascii(a_str, "+") {
        1.0
    } else if eq_ascii(a_str, "-") {
        -1.0
    } else {
        js_number(a_str)
    };
    let b = if b_str.is_empty() {
        0.0
    } else {
        js_number(b_str)
    };
    Ok((a, b))
}

fn token_is_of(token: &[u16]) -> bool {
    token.len() == 2
        && ascii_lower_u16(token[0]) == b'o' as u16
        && ascii_lower_u16(token[1]) == b'f' as u16
}

fn split_nth_of_clause(text: &[u16]) -> Result<Option<(JsString, JsString)>, ParseError> {
    let s = text;
    let mut depth: i32 = 0;
    let mut quote: u16 = 0;
    let mut token: Vec<u16> = Vec::new();
    let mut token_start = 0usize;
    let mut hits: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i < s.len() {
        let c = s[i];
        if c == b'\\' as u16 {
            let end = skip_escape_end(s, i);
            if token.is_empty() {
                token_start = i;
            }
            let end_clamped = end.min(s.len());
            token.extend_from_slice(&s[i..end_clamped]);
            i = end;
            continue;
        }
        if quote != 0 {
            token.push(c);
            if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 {
            if token.is_empty() {
                token_start = i;
            }
            quote = c;
            token.push(c);
            i += 1;
            continue;
        }
        if c == b'(' as u16 || c == b'[' as u16 {
            if token.is_empty() {
                token_start = i;
            }
            depth += 1;
            token.push(c);
            i += 1;
            continue;
        }
        if c == b')' as u16 || c == b']' as u16 {
            depth -= 1;
            token.push(c);
            i += 1;
            continue;
        }
        if depth == 0 && is_js_ws(c) {
            if token_is_of(&token) {
                hits.push((token_start, i));
            }
            token.clear();
            i += 1;
            continue;
        }
        if token.is_empty() {
            token_start = i;
        }
        token.push(c);
        i += 1;
    }
    if token_is_of(&token) {
        hits.push((token_start, s.len()));
    }
    if hits.is_empty() {
        return Ok(None);
    }
    if hits.len() > 1 {
        return Err(err(
            ERR_NTH,
            None,
            msg_query_nth_invalid(text),
            Some(text),
        ));
    }
    let (start, end) = hits[0];
    Ok(Some((
        trim_js(&s[..start]).to_vec(),
        trim_js(&s[end..]).to_vec(),
    )))
}

fn find_closing_bracket(s: &[u16], start: usize, selector: &[u16]) -> Result<usize, ParseError> {
    let mut quote: u16 = 0;
    let mut i = start + 1;
    while i < s.len() {
        let c = s[i];
        if c == b'\\' as u16 {
            i = skip_escape_end(s, i);
            continue;
        }
        if quote != 0 {
            if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 {
            quote = c;
            i += 1;
            continue;
        }
        if c == b']' as u16 {
            return Ok(i);
        }
        i += 1;
    }
    Err(err(
        ERR_UNTERMINATED,
        None,
        units("unterminated \"[\" in selector"),
        Some(selector),
    ))
}

fn find_closing_paren(s: &[u16], open_idx: usize, selector: &[u16]) -> Result<usize, ParseError> {
    let mut depth: i32 = 0;
    let mut quote: u16 = 0;
    let mut i = open_idx;
    while i < s.len() {
        let c = s[i];
        if c == b'\\' as u16 {
            i = skip_escape_end(s, i);
            continue;
        }
        if quote != 0 {
            if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'(' as u16 {
            depth += 1;
        } else if c == b')' as u16 {
            depth -= 1;
            if depth == 0 {
                return Ok(i);
            }
        }
        i += 1;
    }
    Err(err(
        ERR_UNTERMINATED,
        None,
        units("unterminated \"(\" in selector"),
        Some(selector),
    ))
}

fn split_top_level(text: &[u16], sep: u16) -> Vec<&[u16]> {
    let mut out: Vec<&[u16]> = Vec::new();
    let mut depth: i32 = 0;
    let mut quote: u16 = 0;
    let mut start = 0usize;
    let mut i = 0usize;
    while i < text.len() {
        let c = text[i];
        if c == b'\\' as u16 {
            i = skip_escape_end(text, i);
            continue;
        }
        if quote != 0 {
            if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 {
            quote = c;
            i += 1;
            continue;
        }
        if c == b'(' as u16 || c == b'[' as u16 {
            depth += 1;
        } else if c == b')' as u16 || c == b']' as u16 {
            depth -= 1;
        }
        if c == sep && depth == 0 {
            out.push(&text[start..i]);
            start = i + 1;
            i += 1;
            continue;
        }
        i += 1;
    }
    out.push(&text[start..]);
    out
}

fn is_state_pseudo_query(name: &[u16]) -> bool {
    const NAMES: [&str; 26] = [
        "hover",
        "active",
        "focus",
        "focus-visible",
        "focus-within",
        "visited",
        "target",
        "checked",
        "disabled",
        "enabled",
        "required",
        "optional",
        "indeterminate",
        "default",
        "read-only",
        "read-write",
        "placeholder-shown",
        "autofill",
        "user-invalid",
        "user-valid",
        "valid",
        "invalid",
        "in-range",
        "out-of-range",
        "link",
        "any-link",
    ];
    if NAMES.iter().any(|n| eq_ascii(name, n)) {
        return true;
    }
    eq_ascii(name, "local-link")
}

fn is_structural_pseudo_query(name: &[u16]) -> bool {
    const NAMES: [&str; 9] = [
        "first-child",
        "last-child",
        "only-child",
        "first-of-type",
        "last-of-type",
        "only-of-type",
        "empty",
        "root",
        "scope",
    ];
    NAMES.iter().any(|n| eq_ascii(name, n))
}

fn is_nth_pseudo_query(name: &[u16]) -> bool {
    const NAMES: [&str; 4] = [
        "nth-child",
        "nth-last-child",
        "nth-of-type",
        "nth-last-of-type",
    ];
    NAMES.iter().any(|n| eq_ascii(name, n))
}

fn is_selector_list_pseudo_query(name: &[u16]) -> bool {
    eq_ascii(name, "not")
        || eq_ascii(name, "is")
        || eq_ascii(name, "where")
        || eq_ascii(name, "matches")
}

/// `parseComplexSelector(text, selector)` (query.mjs).
pub fn parse_query_complex_selector_units(
    text: &[u16],
    selector: &[u16],
) -> Result<QueryComplex, ParseError> {
    let s = text;
    let mut parts: QueryComplex = Vec::new();
    let mut i = 0usize;
    let mut combinator: u8 = 0; // 0 = null, 1 ' ', 2 '>', 3 '+', 4 '~'
    while i < s.len() {
        let ch = s[i];
        if is_js_ws(ch) {
            i += 1;
            continue;
        }
        if ch == b'>' as u16 || ch == b'+' as u16 || ch == b'~' as u16 {
            if parts.is_empty() {
                return Err(err(
                    ERR_SYNTAX,
                    None,
                    cat_char("selector must not start with combinator \"", ch, "\""),
                    Some(selector),
                ));
            }
            if combinator != 0 {
                return Err(err(
                    ERR_SYNTAX,
                    None,
                    cat(&[&units("duplicate combinator in \""), text, &units("\"")]),
                    Some(selector),
                ));
            }
            combinator = query_combinator_code(ch);
            i += 1;
            continue;
        }
        let start = i;
        let mut depth: i32 = 0;
        let mut quote: u16 = 0;
        while i < s.len() {
            let c = s[i];
            if c == b'\\' as u16 {
                i = skip_escape_end(s, i);
                continue;
            }
            if quote != 0 {
                if c == quote {
                    quote = 0;
                }
                i += 1;
                continue;
            }
            if c == b'"' as u16 || c == b'\'' as u16 {
                quote = c;
                i += 1;
                continue;
            }
            if c == b'(' as u16 || c == b'[' as u16 {
                depth += 1;
                i += 1;
                continue;
            }
            if c == b')' as u16 || c == b']' as u16 {
                depth -= 1;
                i += 1;
                continue;
            }
            if depth == 0
                && (is_js_ws(c)
                    || c == b'>' as u16
                    || c == b'+' as u16
                    || c == b'~' as u16)
            {
                break;
            }
            i += 1;
        }
        let compound_text = &s[start..i];
        if compound_text.is_empty() {
            return Err(err(
                ERR_SYNTAX,
                None,
                cat(&[&units("invalid selector \""), text, &units("\"")]),
                Some(selector),
            ));
        }
        let comb = if parts.is_empty() {
            0
        } else if combinator != 0 {
            combinator
        } else {
            1
        };
        let compound = parse_query_compound_units(compound_text, selector)?;
        parts.push(QueryPart {
            combinator: comb,
            compound,
        });
        combinator = 0;
    }
    if combinator != 0 {
        return Err(err(
            ERR_SYNTAX,
            None,
            cat(&[&units("selector \""), text, &units("\" ends with a combinator")]),
            Some(selector),
        ));
    }
    if parts.is_empty() {
        return Err(err(
            ERR_EMPTY,
            None,
            units("empty selector"),
            Some(selector),
        ));
    }
    Ok(parts)
}

fn query_combinator_code(c: u16) -> u8 {
    match c as u8 {
        b'>' => 2,
        b'+' => 3,
        b'~' => 4,
        _ => 1,
    }
}

/// `parseCompound(text, selector)` (query.mjs).
pub fn parse_query_compound_units(
    text: &[u16],
    selector: &[u16],
) -> Result<QueryCompound, ParseError> {
    let s = text;
    let mut compound = QueryCompound {
        tag: None,
        id: None,
        classes: Vec::new(),
        attrs: Vec::new(),
        pseudos: Vec::new(),
        unsupported: false,
    };
    let mut i = 0usize;
    while i < s.len() {
        let ch = s[i];
        if ch == b'*' as u16 {
            compound.tag = Some(vec![b'*' as u16]);
            i += 1;
            continue;
        }
        if ch == b'#' as u16 {
            let (value, end) = read_ident_query(s, i + 1);
            if value.is_empty() {
                return Err(err(
                    ERR_SYNTAX,
                    None,
                    cat(&[&units("invalid id selector in \""), text, &units("\"")]),
                    Some(selector),
                ));
            }
            compound.id = Some(value);
            i = end;
            continue;
        }
        if ch == b'.' as u16 {
            let (value, end) = read_ident_query(s, i + 1);
            if value.is_empty() {
                return Err(err(
                    ERR_SYNTAX,
                    None,
                    cat(&[&units("invalid class selector in \""), text, &units("\"")]),
                    Some(selector),
                ));
            }
            compound.classes.push(value);
            i = end;
            continue;
        }
        if ch == b'[' as u16 {
            let end = find_closing_bracket(s, i, selector)?;
            let attr = parse_query_attr_selector_units(&s[i + 1..end], selector)?;
            compound.attrs.push(attr);
            i = end + 1;
            continue;
        }
        if ch == b':' as u16 {
            let rest = &s[i..];
            if rest.len() >= 2 && rest[1] == b':' as u16 {
                // pseudo-element: valid selector syntax, never matches an element
                let mut k = 2usize;
                while k < rest.len() && is_word_or_dash_ascii(rest[k]) {
                    k += 1;
                }
                if k == 2 {
                    return Err(err(
                        ERR_SYNTAX,
                        None,
                        cat(&[&units("invalid pseudo-element in \""), text, &units("\"")]),
                        Some(selector),
                    ));
                }
                let mut consumed = k;
                if rest.get(consumed) == Some(&(b'(' as u16)) {
                    consumed = find_closing_paren(rest, consumed, selector)? + 1;
                }
                compound.unsupported = true;
                i += consumed;
                continue;
            }
            let mut k = 1usize;
            while k < rest.len() && is_word_or_dash_ascii(rest[k]) {
                k += 1;
            }
            if k == 1 {
                return Err(err(
                    ERR_SYNTAX,
                    None,
                    cat(&[&units("invalid pseudo-class in \""), text, &units("\"")]),
                    Some(selector),
                ));
            }
            let name = js_to_lowercase(&rest[1..k]);
            let mut consumed = k;
            let mut arg: Option<Vec<u16>> = None;
            if rest.get(consumed) == Some(&(b'(' as u16)) {
                let close = find_closing_paren(rest, consumed, selector)?;
                arg = Some(trim_js(&rest[consumed + 1..close]).to_vec());
                consumed = close + 1;
            }
            if is_selector_list_pseudo_query(&name) {
                let arg = match &arg {
                    Some(a) if !a.is_empty() => a,
                    _ => {
                        return Err(err(
                            ERR_EMPTY,
                            None,
                            cat(&[
                                &units(":"),
                                &name,
                                &units("() requires a selector argument"),
                            ]),
                            Some(selector),
                        ))
                    }
                };
                let member_texts: Vec<&[u16]> = split_top_level(arg, b',' as u16)
                    .into_iter()
                    .map(trim_js)
                    .collect();
                if member_texts.iter().any(|t| t.is_empty()) {
                    return Err(err(
                        ERR_EMPTY,
                        None,
                        cat(&[
                            &units(":"),
                            &name,
                            &units("() has an empty selector in its list"),
                        ]),
                        Some(selector),
                    ));
                }
                let mut groups: Vec<QueryComplex> = Vec::with_capacity(member_texts.len());
                for t in member_texts {
                    groups.push(parse_query_complex_selector_units(t, selector)?);
                }
                compound.pseudos.push(QueryPseudo {
                    name,
                    kind: QueryPseudoKind::Groups(groups),
                });
            } else if eq_ascii(&name, "has") {
                let arg = match &arg {
                    Some(a) if !a.is_empty() => a,
                    _ => {
                        return Err(err(
                            ERR_EMPTY,
                            None,
                            units(":has() requires a selector argument"),
                            Some(selector),
                        ))
                    }
                };
                let member_texts: Vec<&[u16]> = split_top_level(arg, b',' as u16)
                    .into_iter()
                    .map(trim_js)
                    .collect();
                if member_texts.iter().any(|t| t.is_empty()) {
                    return Err(err(
                        ERR_EMPTY,
                        None,
                        units(":has() has an empty selector in its list"),
                        Some(selector),
                    ));
                }
                let mut rels: Vec<QueryRelative> = Vec::with_capacity(member_texts.len());
                for t in member_texts {
                    let mut comb: u8 = 1; // ' '
                    let mut body: &[u16] = t;
                    if !body.is_empty()
                        && (body[0] == b'>' as u16
                            || body[0] == b'+' as u16
                            || body[0] == b'~' as u16)
                    {
                        comb = query_combinator_code(body[0]);
                        let mut rest = &body[1..];
                        let mut w = 0usize;
                        while w < rest.len() && is_js_ws(rest[w]) {
                            w += 1;
                        }
                        rest = &rest[w..];
                        if rest.is_empty() {
                            return Err(err(
                                ERR_SYNTAX,
                                None,
                                units(":has() relative selector must not end with a combinator"),
                                Some(selector),
                            ));
                        }
                        body = rest;
                    }
                    let parts = parse_query_complex_selector_units(body, selector)?;
                    rels.push(QueryRelative {
                        combinator: comb,
                        parts,
                    });
                }
                compound.pseudos.push(QueryPseudo {
                    name,
                    kind: QueryPseudoKind::Has(rels),
                });
            } else if eq_ascii(&name, "lang") || eq_ascii(&name, "dir") {
                let arg = match &arg {
                    Some(a) if !a.is_empty() => a.clone(),
                    _ => {
                        return Err(err(
                            ERR_EMPTY,
                            None,
                            cat(&[&units(":"), &name, &units("() requires an argument")]),
                            Some(selector),
                        ))
                    }
                };
                let mut lang_arg = arg;
                if !lang_arg.is_empty() {
                    let first = lang_arg[0];
                    let last = lang_arg[lang_arg.len() - 1];
                    if (first == b'"' as u16 && last == b'"' as u16)
                        || (first == b'\'' as u16 && last == b'\'' as u16)
                    {
                        lang_arg = if lang_arg.len() <= 1 {
                            Vec::new()
                        } else {
                            lang_arg[1..lang_arg.len() - 1].to_vec()
                        };
                    }
                }
                if eq_ascii(&name, "dir") {
                    let trimmed = trim_js(&lang_arg);
                    if !(eq_ascii_ci(trimmed, "ltr") || eq_ascii_ci(trimmed, "rtl")) {
                        return Err(err(
                            ERR_SYNTAX,
                            None,
                            cat(&[
                                &units(":dir() argument must be ltr or rtl in \""),
                                text,
                                &units("\""),
                            ]),
                            Some(selector),
                        ));
                    }
                }
                compound.pseudos.push(QueryPseudo {
                    name,
                    kind: QueryPseudoKind::Arg(lang_arg),
                });
            } else if is_structural_pseudo_query(&name) {
                if arg.is_some() {
                    return Err(err(
                        ERR_SYNTAX,
                        None,
                        cat(&[&units(":"), &name, &units(" takes no argument")]),
                        Some(selector),
                    ));
                }
                compound.pseudos.push(QueryPseudo {
                    name,
                    kind: QueryPseudoKind::Plain,
                });
            } else if is_nth_pseudo_query(&name) {
                let arg = match &arg {
                    Some(a) if !a.is_empty() => a.clone(),
                    _ => {
                        return Err(err(
                            ERR_EMPTY,
                            None,
                            cat(&[&units(":"), &name, &units("() requires an argument")]),
                            Some(selector),
                        ))
                    }
                };
                match split_nth_of_clause(&arg)? {
                    Some((nth_text, of_text)) => {
                        let (a, b) = parse_query_nth_units(&nth_text, selector)?;
                        let of_texts: Vec<&[u16]> = split_top_level(&of_text, b',' as u16)
                            .into_iter()
                            .map(trim_js)
                            .collect();
                        if of_texts.iter().any(|t| t.is_empty()) {
                            return Err(err(
                                ERR_EMPTY,
                                None,
                                cat(&[
                                    &units(":"),
                                    &name,
                                    &units("() of clause has an empty selector"),
                                ]),
                                Some(selector),
                            ));
                        }
                        let mut of_groups: Vec<QueryComplex> = Vec::with_capacity(of_texts.len());
                        for t in of_texts {
                            of_groups.push(parse_query_complex_selector_units(t, selector)?);
                        }
                        compound.pseudos.push(QueryPseudo {
                            name,
                            kind: QueryPseudoKind::NthOf { a, b, of_groups },
                        });
                    }
                    None => {
                        let (a, b) = parse_query_nth_units(&arg, selector)?;
                        compound.pseudos.push(QueryPseudo {
                            name,
                            kind: QueryPseudoKind::Nth { a, b },
                        });
                    }
                }
            } else if is_state_pseudo_query(&name) {
                if arg.is_some() {
                    return Err(err(
                        ERR_SYNTAX,
                        None,
                        cat(&[&units(":"), &name, &units(" takes no argument")]),
                        Some(selector),
                    ));
                }
                compound.pseudos.push(QueryPseudo {
                    name,
                    kind: QueryPseudoKind::Plain,
                });
            } else {
                compound.unsupported = true;
            }
            i += consumed;
            continue;
        }
        // tag: /^[a-zA-Z][\w-]*/
        if is_ascii_alpha(ch) {
            let mut k = i + 1;
            while k < s.len() && is_word_or_dash_ascii(s[k]) {
                k += 1;
            }
            let tag: Vec<u16> = s[i..k].iter().map(|c| ascii_upper_u16(*c)).collect();
            compound.tag = Some(tag);
            i = k;
            continue;
        }
        return Err(err(
            ERR_SYNTAX,
            None,
            cat(&[
                &units("unsupported selector syntax at \""),
                &s[i..],
                &units("\" in \""),
                text,
                &units("\""),
            ]),
            Some(selector),
        ));
    }
    Ok(compound)
}

fn eq_ascii_ci(s: &[u16], ascii: &str) -> bool {
    s.len() == ascii.len()
        && s.iter()
            .zip(ascii.bytes())
            .all(|(a, b)| ascii_lower_u16(*a) == b as u16)
}

/// `parseSelectorGroup(selector)` (query.mjs).
pub fn parse_query_selector_group_units(selector: &[u16]) -> Result<QueryGroup, ParseError> {
    let s = trim_js(selector);
    if s.is_empty() {
        return Err(err(
            ERR_EMPTY,
            None,
            units("selector must not be empty"),
            Some(selector),
        ));
    }
    let mut out: QueryGroup = Vec::new();
    for part in split_top_level(s, b',' as u16) {
        let t = trim_js(part);
        if t.is_empty() {
            return Err(err(
                ERR_EMPTY,
                None,
                units("empty selector in list"),
                Some(selector),
            ));
        }
        out.push(parse_query_complex_selector_units(t, selector)?);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// AST types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum StyleSimple {
    Type {
        name: JsString,
        spec: Spec,
    },
    Universal {
        spec: Spec,
    },
    Id {
        name: JsString,
        spec: Spec,
    },
    Class {
        name: JsString,
        spec: Spec,
    },
    Attr {
        name: JsString,
        op: AttrOp,
        value: Option<JsString>,
        case_insensitive: bool,
        spec: Spec,
    },
    Pseudo(StylePseudo),
}

#[derive(Debug, Clone, PartialEq)]
pub struct StylePseudo {
    pub name: JsString,
    pub spec: Spec,
    pub kind: StylePseudoKind,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StylePseudoKind {
    Simple,
    Selectors(Vec<StyleComplex>),
    Has(Vec<StyleRelative>),
    Nth {
        a: f64,
        b: f64,
        arg: JsString,
        of: Option<Vec<StyleComplex>>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct StyleRelative {
    pub anchor: u8,
    pub selector: StyleComplex,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StyleCompound {
    pub simples: Vec<StyleSimple>,
    pub pseudo_element: Option<JsString>,
    pub spec: Spec,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StyleComplex {
    pub parts: Vec<StyleCompound>,
    pub combinators: Vec<u8>,
    pub spec: Spec,
    pub pseudo_element: Option<JsString>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StyleList {
    pub text: JsString,
    pub selectors: Vec<StyleComplex>,
    pub spec: Spec,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueryAttr {
    pub name: JsString,
    pub op: AttrOp,
    pub value: Option<JsString>,
    pub case_insensitive: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum QueryPseudoKind {
    Plain,
    Groups(Vec<QueryComplex>),
    Has(Vec<QueryRelative>),
    Arg(JsString),
    Nth {
        a: f64,
        b: f64,
    },
    NthOf {
        a: f64,
        b: f64,
        of_groups: Vec<QueryComplex>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct QueryPseudo {
    pub name: JsString,
    pub kind: QueryPseudoKind,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QueryRelative {
    pub combinator: u8,
    pub parts: QueryComplex,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QueryCompound {
    pub tag: Option<JsString>,
    pub id: Option<JsString>,
    pub classes: Vec<JsString>,
    pub attrs: Vec<QueryAttr>,
    pub pseudos: Vec<QueryPseudo>,
    pub unsupported: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QueryPart {
    pub combinator: u8,
    pub compound: QueryCompound,
}

pub type QueryComplex = Vec<QueryPart>;
pub type QueryGroup = Vec<QueryComplex>;

// ---------------------------------------------------------------------------
// Public UTF-8 entry points
// ---------------------------------------------------------------------------

/// `parseSelectorList(text)` (style dialect, `depth = 0`).
pub fn parse_style_selector_list(text: &str) -> Result<StyleList, ParseError> {
    parse_selector_list_units(&units(text), 0)
}

/// `parseSelectorGroup(selector)` (query dialect).
pub fn parse_query_selector_group(selector: &str) -> Result<QueryGroup, ParseError> {
    parse_query_selector_group_units(&units(selector))
}

/// `parseComplexSelector(text, selector)` (query dialect).
pub fn parse_query_complex_selector(text: &str, selector: &str) -> Result<QueryComplex, ParseError> {
    parse_query_complex_selector_units(&units(text), &units(selector))
}

/// `parseCompound(text, selector)` (query dialect).
pub fn parse_query_compound(text: &str, selector: &str) -> Result<QueryCompound, ParseError> {
    parse_query_compound_units(&units(text), &units(selector))
}

/// `parseAttrSelector(inner, selector)` (query dialect).
pub fn parse_query_attr_selector(inner: &str, selector: &str) -> Result<QueryAttr, ParseError> {
    parse_query_attr_selector_units(&units(inner), &units(selector))
}

/// `parseNth(arg, selector)` (query dialect).
pub fn parse_query_nth(arg: &str, selector: &str) -> Result<(f64, f64), ParseError> {
    parse_query_nth_units(&units(arg), &units(selector))
}

// ---------------------------------------------------------------------------
// CSP1 program encoding
// ---------------------------------------------------------------------------

struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    fn new() -> Self {
        Writer { buf: Vec::new() }
    }

    fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    fn u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn string(&mut self, s: &[u16]) {
        self.u32(s.len() as u32);
        for u in s {
            self.buf.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn opt_string(&mut self, s: &Option<JsString>) {
        match s {
            Some(v) => {
                self.u8(1);
                self.string(v);
            }
            None => self.u8(0),
        }
    }
}

fn write_spec(w: &mut Writer, spec: Spec) {
    for v in spec {
        w.u32(v);
    }
}

fn write_style_complex(w: &mut Writer, c: &StyleComplex) {
    write_spec(w, c.spec);
    w.opt_string(&c.pseudo_element);
    w.u32(c.parts.len() as u32);
    for p in &c.parts {
        write_style_compound(w, p);
    }
    w.u32(c.combinators.len() as u32);
    for &k in &c.combinators {
        w.u8(k);
    }
}

fn write_style_compound(w: &mut Writer, p: &StyleCompound) {
    write_spec(w, p.spec);
    w.opt_string(&p.pseudo_element);
    w.u32(p.simples.len() as u32);
    for s in &p.simples {
        write_style_simple(w, s);
    }
}

fn write_style_simple(w: &mut Writer, s: &StyleSimple) {
    match s {
        StyleSimple::Type { name, spec } => {
            w.u8(1);
            write_spec(w, *spec);
            w.string(name);
        }
        StyleSimple::Universal { spec } => {
            w.u8(2);
            write_spec(w, *spec);
        }
        StyleSimple::Id { name, spec } => {
            w.u8(3);
            write_spec(w, *spec);
            w.string(name);
        }
        StyleSimple::Class { name, spec } => {
            w.u8(4);
            write_spec(w, *spec);
            w.string(name);
        }
        StyleSimple::Attr {
            name,
            op,
            value,
            case_insensitive,
            spec,
        } => {
            w.u8(5);
            write_spec(w, *spec);
            w.string(name);
            w.u8(op.code());
            w.opt_string(value);
            w.u8(if *case_insensitive { 1 } else { 0 });
        }
        StyleSimple::Pseudo(p) => {
            w.u8(6);
            write_spec(w, p.spec);
            w.string(&p.name);
            match &p.kind {
                StylePseudoKind::Simple => w.u8(0),
                StylePseudoKind::Selectors(list) => {
                    w.u8(1);
                    w.u32(list.len() as u32);
                    for c in list {
                        write_style_complex(w, c);
                    }
                }
                StylePseudoKind::Has(rels) => {
                    w.u8(2);
                    w.u32(rels.len() as u32);
                    for r in rels {
                        w.u8(r.anchor);
                        write_style_complex(w, &r.selector);
                    }
                }
                StylePseudoKind::Nth { a, b, arg, of } => {
                    w.u8(3);
                    w.f64(*a);
                    w.f64(*b);
                    w.string(arg);
                    match of {
                        Some(list) => {
                            w.u8(1);
                            w.u32(list.len() as u32);
                            for c in list {
                                write_style_complex(w, c);
                            }
                        }
                        None => w.u8(0),
                    }
                }
            }
        }
    }
}

fn write_query_complex(w: &mut Writer, parts: &QueryComplex) {
    w.u32(parts.len() as u32);
    for p in parts {
        w.u8(p.combinator);
        write_query_compound(w, &p.compound);
    }
}

fn write_query_compound(w: &mut Writer, c: &QueryCompound) {
    w.opt_string(&c.tag);
    w.opt_string(&c.id);
    w.u32(c.classes.len() as u32);
    for s in &c.classes {
        w.string(s);
    }
    w.u32(c.attrs.len() as u32);
    for a in &c.attrs {
        w.string(&a.name);
        w.u8(a.op.code());
        w.opt_string(&a.value);
        w.u8(if a.case_insensitive { 1 } else { 0 });
    }
    w.u32(c.pseudos.len() as u32);
    for p in &c.pseudos {
        w.string(&p.name);
        match &p.kind {
            QueryPseudoKind::Plain => w.u8(0),
            QueryPseudoKind::Groups(groups) => {
                w.u8(1);
                w.u32(groups.len() as u32);
                for g in groups {
                    write_query_complex(w, g);
                }
            }
            QueryPseudoKind::Has(rels) => {
                w.u8(2);
                w.u32(rels.len() as u32);
                for r in rels {
                    w.u8(r.combinator);
                    write_query_complex(w, &r.parts);
                }
            }
            QueryPseudoKind::Arg(arg) => {
                w.u8(3);
                w.string(arg);
            }
            QueryPseudoKind::Nth { a, b } => {
                w.u8(4);
                w.f64(*a);
                w.f64(*b);
            }
            QueryPseudoKind::NthOf { a, b, of_groups } => {
                w.u8(5);
                w.f64(*a);
                w.f64(*b);
                w.u32(of_groups.len() as u32);
                for g in of_groups {
                    write_query_complex(w, g);
                }
            }
        }
    }
    w.u8(if c.unsupported { 1 } else { 0 });
}

fn write_header(w: &mut Writer, dialect: u32, selector_count: usize) {
    w.buf.extend_from_slice(&CSP1_MAGIC);
    w.u32(CSP1_VERSION);
    w.u32(dialect);
    w.u32(0);
    w.u32(selector_count as u32);
}

/// Encode a style-dialect selector list as a deterministic CSP1 program.
pub fn encode_style_program(list: &StyleList) -> Vec<u8> {
    let mut w = Writer::new();
    write_header(&mut w, DIALECT_STYLE, list.selectors.len());
    w.string(&list.text);
    write_spec(&mut w, list.spec);
    for c in &list.selectors {
        write_style_complex(&mut w, c);
    }
    w.buf
}

/// Encode a query-dialect selector group as a deterministic CSP1 program.
pub fn encode_query_program(group: &QueryGroup) -> Vec<u8> {
    let mut w = Writer::new();
    write_header(&mut w, DIALECT_QUERY, group.len());
    for c in group {
        write_query_complex(&mut w, c);
    }
    w.buf
}

/// Parse UTF-8 selector bytes in `dialect` (`0` style, `1` query) and return
/// the CSP1 program bytes. Invalid UTF-8 / unknown dialect fail closed with
/// [`ERR_BAD_INPUT`].
pub fn parse_to_program(input: &[u8], dialect: u32) -> Result<Vec<u8>, ParseError> {
    let text = match std::str::from_utf8(input) {
        Ok(s) => s,
        Err(_) => {
            return Err(err(
                ERR_BAD_INPUT,
                None,
                units("selector input is not valid UTF-8"),
                None,
            ))
        }
    };
    let u = units(text);
    match dialect {
        DIALECT_STYLE => {
            let list = parse_selector_list_units(&u, 0)?;
            Ok(encode_style_program(&list))
        }
        DIALECT_QUERY => {
            let group = parse_query_selector_group_units(&u)?;
            Ok(encode_query_program(&group))
        }
        _ => Err(err(
            ERR_BAD_INPUT,
            None,
            units("unknown selector dialect"),
            None,
        )),
    }
}

// ---------------------------------------------------------------------------
// ABI state (default-off `selector-parse` feature)
// ---------------------------------------------------------------------------

#[cfg(feature = "selector-parse")]
pub mod abi_state {
    use super::*;
    use std::cell::RefCell;

    pub struct SelectorState {
        /// CSP1 program from the last successful parse (empty otherwise).
        pub program: Vec<u8>,
        /// Status code of the last parse (`0` = ok, `1..=9` parse categories,
        /// `11` out-of-bounds, `12` misaligned).
        pub error_code: u32,
        /// UTF-16 offset of the last error, or [`NO_POSITION`].
        pub error_position: u32,
        /// UTF-16 message of the last error (empty on success).
        pub error_message: JsString,
    }

    impl Default for SelectorState {
        fn default() -> Self {
            SelectorState {
                program: Vec::new(),
                error_code: ERR_OK,
                error_position: NO_POSITION,
                error_message: Vec::new(),
            }
        }
    }

    thread_local! {
        static SELECTOR_STATE: RefCell<SelectorState> = RefCell::new(SelectorState::default());
    }

    /// Materialize the thread-local selector state (embedder `init` hook).
    pub fn touch_state() {
        SELECTOR_STATE.with(|cell| {
            let _ = cell.borrow();
        });
    }

    /// Record a successful parse: replaces the program and clears the error.
    pub fn set_ok(program: Vec<u8>) {
        SELECTOR_STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            st.program = program;
            st.error_code = ERR_OK;
            st.error_position = NO_POSITION;
            st.error_message.clear();
        });
    }

    /// Record a failed parse: clears the program (fail-closed: no stale
    /// program may be read after an error) and stores the error.
    pub fn set_err(code: u32, position: u32, message: JsString) {
        SELECTOR_STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            st.program.clear();
            st.error_code = code;
            st.error_position = position;
            st.error_message = message;
        });
    }

    pub fn program_ptr() -> u32 {
        SELECTOR_STATE.with(|cell| {
            let st = cell.borrow();
            if st.program.is_empty() {
                0
            } else {
                st.program.as_ptr() as usize as u32
            }
        })
    }

    pub fn program_len() -> u32 {
        SELECTOR_STATE.with(|cell| cell.borrow().program.len() as u32)
    }

    /// Native pointer analogue of [`program_ptr`] for 64-bit Rust callers.
    pub fn program_pointer() -> usize {
        SELECTOR_STATE.with(|cell| {
            let st = cell.borrow();
            if st.program.is_empty() {
                0
            } else {
                st.program.as_ptr() as usize
            }
        })
    }

    pub fn error_code() -> u32 {
        SELECTOR_STATE.with(|cell| cell.borrow().error_code)
    }

    pub fn error_position() -> u32 {
        SELECTOR_STATE.with(|cell| cell.borrow().error_position)
    }

    pub fn error_message_ptr() -> u32 {
        SELECTOR_STATE.with(|cell| {
            let st = cell.borrow();
            if st.error_message.is_empty() {
                0
            } else {
                st.error_message.as_ptr() as usize as u32
            }
        })
    }

    pub fn error_message_len() -> u32 {
        SELECTOR_STATE.with(|cell| (cell.borrow().error_message.len() * 2) as u32)
    }

    /// Test/embedding accessors (owned copies).
    pub fn program() -> Vec<u8> {
        SELECTOR_STATE.with(|cell| cell.borrow().program.clone())
    }

    /// Copy `len` program bytes at `ptr` when the span lies inside the stored
    /// program buffer. `Ok(None)` = pointer outside this buffer;
    /// `Err(12)` = inside the buffer but not 4-byte aligned (the buffer's own
    /// base pointer is accepted at any allocator alignment).
    pub fn program_copy_span(ptr: usize, len: usize) -> Result<Option<Vec<u8>>, u32> {
        SELECTOR_STATE.with(|cell| {
            let st = cell.borrow();
            if st.program.is_empty() || len == 0 {
                return Ok(None);
            }
            let base = st.program.as_ptr() as usize;
            let Some(rel) = ptr.checked_sub(base) else {
                return Ok(None);
            };
            let Some(end) = rel.checked_add(len) else {
                return Ok(None);
            };
            if end > st.program.len() {
                return Ok(None);
            }
            if ptr % 4 != 0 && ptr != base {
                return Err(crate::STATUS_INPUT_MISALIGNED);
            }
            Ok(Some(st.program[rel..rel + len].to_vec()))
        })
    }

    pub fn error_message() -> JsString {
        SELECTOR_STATE.with(|cell| cell.borrow().error_message.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> JsString {
        units(s)
    }

    #[test]
    fn normalize_pseudo_element_matches_js() {
        assert_eq!(
            normalize_pseudo_element_str("::BEFORE"),
            Some("::before".to_string())
        );
        assert_eq!(
            normalize_pseudo_element_str(":before"),
            Some("::before".to_string())
        );
        assert_eq!(
            normalize_pseudo_element_str("::before( x )"),
            Some("::before(x)".to_string())
        );
        assert_eq!(normalize_pseudo_element_str("::before()"), None);
        assert_eq!(normalize_pseudo_element_str("::part()"), None);
        assert_eq!(normalize_pseudo_element_str(":before()"), None);
        assert_eq!(normalize_pseudo_element_str(""), None);
        assert_eq!(normalize_pseudo_element_str("  "), None);
        assert_eq!(normalize_pseudo_element_str("::"), None);
        assert_eq!(normalize_pseudo_element_str("::1bad"), None);
    }

    #[test]
    fn escape_semantics_style_vs_query() {
        // style: surrogates and 0 map to U+FFFD
        let text = u("\\d800");
        let (esc, next) = read_escape_style(&text, 0).unwrap();
        assert_eq!(&esc.units[..esc.len], &[0xfffd]);
        assert_eq!(next, 5);
        // query: String.fromCodePoint keeps the lone surrogate as one unit
        let (esc, next) = read_css_escape(&text, 0);
        assert_eq!(&esc.units[..esc.len], &[0xd800]);
        assert_eq!(next, 5);
        // astral code point -> surrogate pair in both dialects
        let text = u("\\1f600");
        let (esc, _) = read_escape_style(&text, 0).unwrap();
        assert_eq!(&esc.units[..esc.len], &[0xd83d, 0xde00]);
        let (esc, _) = read_css_escape(&text, 0);
        assert_eq!(&esc.units[..esc.len], &[0xd83d, 0xde00]);
        // trailing whitespace consumed after hex escape
        let text = u("\\31 23");
        let (esc, next) = read_escape_style(&text, 0).unwrap();
        assert_eq!(&esc.units[..esc.len], &[0x31]);
        assert_eq!(next, 4);
    }

    #[test]
    fn program_header_and_determinism() {
        let a = parse_to_program(b"div.card > span", DIALECT_STYLE).unwrap();
        let b = parse_to_program(b"div.card > span", DIALECT_STYLE).unwrap();
        assert_eq!(a, b);
        assert_eq!(&a[..4], b"CSP1");
        assert_eq!(u32::from_le_bytes([a[4], a[5], a[6], a[7]]), 1);
        assert_eq!(u32::from_le_bytes([a[8], a[9], a[10], a[11]]), DIALECT_STYLE);
        assert_eq!(u32::from_le_bytes([a[12], a[13], a[14], a[15]]), 0);
        assert_eq!(u32::from_le_bytes([a[16], a[17], a[18], a[19]]), 1);
        let q = parse_to_program(b"div.card > span", DIALECT_QUERY).unwrap();
        assert_eq!(u32::from_le_bytes([q[8], q[9], q[10], q[11]]), DIALECT_QUERY);
        assert_ne!(a, q);
    }

    #[test]
    fn bad_input_and_dialect_fail_closed() {
        let e = parse_to_program(&[0xff, 0xfe], DIALECT_STYLE).unwrap_err();
        assert_eq!(e.code, ERR_BAD_INPUT);
        assert_eq!(e.position, NO_POSITION);
        let e = parse_to_program(b"div", 7).unwrap_err();
        assert_eq!(e.code, ERR_BAD_INPUT);
        assert_eq!(e.message_string(), "unknown selector dialect");
    }
}

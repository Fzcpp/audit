//! Text/number helpers that reproduce the exact JavaScript semantics used by
//! `src/air-svg/serialize.mjs`: JS whitespace trimming, JS `Number()` /
//! `parseFloat()` parsing, `Math.round` + `Number#toString` formatting, XML 1.0
//! safety filtering (with noncharacter drops) and the two XML escape passes.

/// JS `\s` (WhiteSpace + LineTerminator, including U+FEFF BOM).
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000a}'
            | '\u{000b}'
            | '\u{000c}'
            | '\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

/// JS `String.prototype.trim()`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// JS `String.prototype.toLowerCase()` (approximate Unicode mapping; all
/// protocol tokens are ASCII so parity-critical paths are unaffected).
pub fn js_to_lower(s: &str) -> String {
    s.to_lowercase()
}

/// ASCII case-insensitive `indexOf(needle)` equivalent for the ASCII protocol
/// tokens used by the serializer (JS lowercases the whole haystack, which can
/// change length only for non-ASCII special cases; ASCII byte scanning matches
/// JavaScript `indexOf` on ASCII text).
pub fn find_ci_ascii(hay: &str, needle: &str) -> Option<usize> {
    let h = hay.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return Some(0);
    }
    if n.len() > h.len() {
        return None;
    }
    for i in 0..=(h.len() - n.len()) {
        if h[i..i + n.len()].eq_ignore_ascii_case(n) {
            // Only accept matches that start on a char boundary and where the
            // needle bytes are ASCII (they are); non-boundary bytes are >= 0x80
            // and never equal ASCII needle bytes, so this is always a boundary.
            return Some(i);
        }
    }
    None
}

/// `find_ci_ascii` starting at byte index `from`.
pub fn find_ci_ascii_from(hay: &str, needle: &str, from: usize) -> Option<usize> {
    if from > hay.len() {
        return None;
    }
    find_ci_ascii(&hay[from..], needle).map(|i| i + from)
}

/// Regex `/pattern/i.test(s)` for a plain ASCII substring.
pub fn contains_ci(s: &str, needle: &str) -> bool {
    find_ci_ascii(s, needle).is_some()
}

/// Regex `/var\(/i`.
pub fn has_var_token(s: &str) -> bool {
    contains_ci(s, "var(")
}

/// Regex `/(?:javascript|vbscript|livescript)\s*:/i`.
pub fn has_script_scheme(s: &str) -> bool {
    for word in ["javascript", "vbscript", "livescript"] {
        let mut from = 0;
        while let Some(pos) = find_ci_ascii_from(s, word, from) {
            let mut hit = false;
            for ch in s[pos + word.len()..].chars() {
                if is_js_space(ch) {
                    continue;
                }
                hit = ch == ':';
                break;
            }
            if hit {
                return true;
            }
            from = pos + 1;
            if from >= s.len() {
                break;
            }
        }
    }
    false
}

/// Regex `/^(?:javascript|vbscript|livescript)\s*:/i` (anchored at string start).
pub fn has_script_scheme_anchored(s: &str) -> bool {
    for word in ["javascript", "vbscript", "livescript"] {
        if s.len() >= word.len()
            && s.as_bytes()[..word.len()].eq_ignore_ascii_case(word.as_bytes())
        {
            for ch in s[word.len()..].chars() {
                if is_js_space(ch) {
                    continue;
                }
                if ch == ':' {
                    return true;
                }
                break;
            }
        }
    }
    false
}

/// Regex `/expression\s*\(/i`.
pub fn has_expression_call(s: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = find_ci_ascii_from(s, "expression", from) {
        let mut it = s[pos + "expression".len()..].chars();
        let mut hit = false;
        while let Some(ch) = it.next() {
            if is_js_space(ch) {
                continue;
            }
            hit = ch == '(';
            break;
        }
        if hit {
            return true;
        }
        from = pos + 1;
        if from >= s.len() {
            break;
        }
    }
    false
}

/// Regex `/@import\b/i`.
pub fn has_at_import(s: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = find_ci_ascii_from(s, "@import", from) {
        let next = s[pos + "@import".len()..].chars().next();
        let boundary = match next {
            None => true,
            Some(c) => !(c.is_ascii_alphanumeric() || c == '_'),
        };
        if boundary {
            return true;
        }
        from = pos + 1;
        if from >= s.len() {
            break;
        }
    }
    false
}

/// Regex `/(?:^|[;{}\s])(?:behavior|-moz-binding|binding)\s*:/i`.
pub fn has_behavior_colon(s: &str) -> bool {
    for word in ["behavior", "-moz-binding", "binding"] {
        let mut from = 0;
        while let Some(pos) = find_ci_ascii_from(s, word, from) {
            let prev_ok = if pos == 0 {
                true
            } else {
                match s[..pos].chars().next_back() {
                    Some(c) => matches!(c, ';' | '{' | '}' | ' ') || is_js_space(c),
                    None => true,
                }
            };
            if prev_ok {
                let mut it = s[pos + word.len()..].chars();
                let mut hit = false;
                while let Some(ch) = it.next() {
                    if is_js_space(ch) {
                        continue;
                    }
                    hit = ch == ':';
                    break;
                }
                if hit {
                    return true;
                }
            }
            from = pos + 1;
            if from >= s.len() {
                break;
            }
        }
    }
    false
}

/// `^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$`
pub fn is_xml_attr_name(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() {
        return false;
    }
    let mut i = 0;
    if !(b[0].is_ascii_alphabetic() || b[0] == b'_') {
        return false;
    }
    i += 1;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_alphanumeric() || c == b'.' || c == b'_' || c == b'-' {
            i += 1;
        } else if c == b':' {
            i += 1;
            if i >= b.len() || !(b[i].is_ascii_alphabetic() || b[i] == b'_') {
                return false;
            }
            i += 1;
            while i < b.len() {
                let d = b[i];
                if d.is_ascii_alphanumeric() || d == b'.' || d == b'_' || d == b'-' {
                    i += 1;
                } else {
                    return false;
                }
            }
            return true;
        } else {
            return false;
        }
    }
    true
}

/// `^[A-Za-z][A-Za-z0-9._-]*$`
pub fn is_svg_local_name(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || !b[0].is_ascii_alphabetic() {
        return false;
    }
    b[1..]
        .iter()
        .all(|c| c.is_ascii_alphanumeric() || *c == b'.' || *c == b'_' || *c == b'-')
}

/// `^(?:--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9-]*)$`
pub fn is_css_prop_name(s: &str) -> bool {
    if let Some(rest) = s.strip_prefix("--") {
        return !rest.is_empty()
            && rest
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-');
    }
    let b = s.as_bytes();
    let start = if b.first() == Some(&b'-') { 1 } else { 0 };
    if start >= b.len() || !b[start].is_ascii_alphabetic() {
        return false;
    }
    b[start + 1..]
        .iter()
        .all(|c| c.is_ascii_alphanumeric() || *c == b'-')
}

/// `^--[A-Za-z0-9_-]+$`
pub fn is_custom_prop_name(s: &str) -> bool {
    match s.strip_prefix("--") {
        Some(rest) => {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        }
        None => false,
    }
}

/// `^[A-Za-z][A-Za-z0-9-]*$`
pub fn is_ident_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b[0].is_ascii_alphabetic()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == b'-')
}

fn is_xml_noncharacter(cp: u32) -> bool {
    (0xfdd0..=0xfdef).contains(&cp) || (cp <= 0x10ffff && (cp & 0xffff) >= 0xfffe)
}

fn is_xml_safe_bmp_code(code: u32) -> bool {
    code == 0x9
        || code == 0xa
        || code == 0xd
        || (0x20..=0x7e).contains(&code)
        || (0x80..=0xd7ff).contains(&code)
        || ((0xe000..=0xfffd).contains(&code) && !(0xfdd0..=0xfdef).contains(&code))
}

fn is_xml_safe_char(c: char) -> bool {
    let cp = c as u32;
    if cp <= 0xffff {
        is_xml_safe_bmp_code(cp)
    } else {
        !is_xml_noncharacter(cp)
    }
}

/// JS `xmlSafeText`: drops XML 1.0-invalid control characters and
/// noncharacters. Unpaired UTF-16 surrogates cannot occur in valid Rust
/// strings (the SVG1 pool rejects invalid UTF-8), so the JS throw path has no
/// Rust counterpart.
pub fn xml_safe_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        if is_xml_safe_char(c) {
            out.push(c);
        }
    }
    out
}

/// JS `hasXmlInvalidChar` over a valid UTF-8 string.
pub fn has_xml_invalid_char(value: &str) -> bool {
    value.chars().any(|c| !is_xml_safe_char(c))
}

/// JS `escapeText`: `xmlSafeText` then `&`/`<`/`>` entity escaping.
pub fn escape_text(s: &str) -> String {
    let safe = xml_safe_text(s);
    let mut out = String::with_capacity(safe.len());
    for c in safe.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(c),
        }
    }
    out
}

/// JS `escapeAttr`: `xmlSafeText` then `&`/`"`/`<` entity escaping.
pub fn escape_attr(s: &str) -> String {
    let safe = xml_safe_text(s);
    let mut out = String::with_capacity(safe.len());
    for c in safe.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            _ => out.push(c),
        }
    }
    out
}

/// JS `Number(str)`: returns NaN (`f64::NAN`) for invalid input.
pub fn js_number_strict(raw: &str) -> f64 {
    let t = js_trim(raw);
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let b = t.as_bytes();
    if b.len() > 2 && b[0] == b'0' {
        let radix = match b[1] {
            b'x' | b'X' => Some(16u32),
            b'b' | b'B' => Some(2u32),
            b'o' | b'O' => Some(8u32),
            _ => None,
        };
        if let Some(radix) = radix {
            let digits = &b[2..];
            if digits.is_empty() {
                return f64::NAN;
            }
            let mut acc: f64 = 0.0;
            for &d in digits {
                let v = match d {
                    b'0'..=b'9' => (d - b'0') as u32,
                    b'a'..=b'f' => (d - b'a' + 10) as u32,
                    b'A'..=b'F' => (d - b'A' + 10) as u32,
                    _ => return f64::NAN,
                };
                if v >= radix {
                    return f64::NAN;
                }
                acc = acc * radix as f64 + v as f64;
            }
            return acc;
        }
    }
    if !is_js_decimal_literal(b) {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

fn is_js_decimal_literal(b: &[u8]) -> bool {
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
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let mut exp_digits = 0;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            exp_digits += 1;
        }
        if exp_digits == 0 {
            return false;
        }
    }
    i == b.len()
}

/// JS `Number.isFinite`.
pub fn is_finite(n: f64) -> bool {
    n.is_finite()
}

/// JS `parseFloat(str)` (leading numeric prefix; NaN when none).
pub fn js_parse_float_prefix(raw: &str) -> f64 {
    let t = raw.trim_start_matches(is_js_space);
    let b = t.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    if t[i..].starts_with("Infinity") {
        return if b.first() == Some(&b'-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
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
        return f64::NAN;
    }
    let mut end = i;
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'+' || b[j] == b'-') {
            j += 1;
        }
        let mut exp_digits = 0;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
            exp_digits += 1;
        }
        if exp_digits > 0 {
            end = j;
        }
    }
    t[..end].parse::<f64>().unwrap_or(f64::NAN)
}

/// JS `Math.round` (ties round toward +Infinity; `-0.5..0` yields -0).
/// Implemented with `floor` + fractional test instead of `floor(x + 0.5)`
/// so values at or above 2^52 (where adding 0.5 rounds the double up) keep
/// the JS integer result: `Math.round(8904419165528015) === 8904419165528015`
/// while `(x + 0.5).floor()` returns `8904419165528016`.
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let floor = x.floor();
    let frac = x - floor;
    let rounded = if frac >= 0.5 { floor + 1.0 } else { floor };
    if rounded == 0.0 && x < 0.0 {
        -0.0
    } else {
        rounded
    }
}

/// JS `Number.prototype.toString()` (ECMAScript `Number::toString`): shortest
/// round-trip decimal digits chosen with round-half-even ties, printed in
/// decimal for `1e-6 <= |n| < 1e21` and as `d.dddde±x` outside that range.
/// Rust's `Display` for `f64` picks the shortest digits too but breaks exact
/// ties differently (it prints `1344264530367879.3` for the double whose V8
/// spelling is `1344264530367879.2`) and a fixed `{:.0}` integer branch
/// prints the exact binary integer (`815923816990107264` vs V8's
/// `815923816990107300`). The digits are therefore recovered from
/// fixed-precision scientific formatting (which rounds half-even) at the
/// first precision whose output parses back to the same double.
pub fn js_number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n == 0.0 {
        return "0".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    let neg = n < 0.0;
    let x = n.abs();
    let mut digits = String::new();
    let mut exp10: i32 = 0;
    for k in 1..=17 {
        let sci = format!("{:.*e}", k - 1, x);
        if let Ok(parsed) = sci.parse::<f64>() {
            if parsed.to_bits() == x.to_bits() {
                if let Some((mant, exp)) = sci.split_once('e') {
                    exp10 = exp.parse::<i32>().unwrap_or(0);
                    digits = mant.chars().filter(|c| c.is_ascii_digit()).collect();
                    while digits.len() > 1 && digits.ends_with('0') {
                        digits.pop();
                    }
                    break;
                }
            }
        }
    }
    if digits.is_empty() {
        // Defensive fallback: Rust's own shortest representation.
        let fallback = format!("{}", x);
        return if neg { format!("-{}", fallback) } else { fallback };
    }
    let k = digits.len() as i32;
    let s = exp10 + 1;
    let mut out = String::new();
    if neg {
        out.push('-');
    }
    if k <= s && s <= 21 {
        out.push_str(&digits);
        for _ in 0..(s - k) {
            out.push('0');
        }
    } else if 0 < s && s <= 21 {
        let cut = s as usize;
        out.push_str(&digits[..cut]);
        out.push('.');
        out.push_str(&digits[cut..]);
    } else if -6 < s && s <= 0 {
        out.push_str("0.");
        for _ in 0..(-s) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        let e = s - 1;
        out.push_str(&digits[..1]);
        if digits.len() > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        if e >= 0 {
            out.push('+');
        }
        out.push_str(&e.to_string());
    }
    out
}

/// JS `String(Math.round(n * 10000) / 10000)`.
pub fn fmt_num(n: f64) -> String {
    js_number_to_string(js_round(n * 10000.0) / 10000.0)
}

/// JS `Number.isInteger(n)`.
pub fn is_integer(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0
}

/// JS `Number.isInteger(n) ? String(n) : fmtNum(n)`.
pub fn fmt_dim(n: f64) -> String {
    if is_integer(n) {
        js_number_to_string(n)
    } else {
        fmt_num(n)
    }
}

/// JS `kebabToCamel(name)` from `src/air-vnode/helpers.mjs`.
pub fn kebab_to_camel(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut out = String::with_capacity(name.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '-' && i + 1 < chars.len() && chars[i + 1].is_ascii_alphabetic() {
            out.push(chars[i + 1].to_ascii_uppercase());
            i += 2;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

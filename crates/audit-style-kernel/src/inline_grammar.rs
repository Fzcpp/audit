//! M501 `inline-parse` feature: Rust port of the per-property longhand value
//! grammar registry from `src/air-vnode/style-grammar.mjs` (PolyForm
//! Noncommercial 1.0.0, same project; see crate `Cargo.toml`).
//!
//! Mirrors the JS oracle 1:1:
//! - only registered longhand properties (see [`LONGHAND_GRAMMAR_PROPERTIES`])
//!   are validated; unknown properties and `--custom` names stay permissive;
//! - CSS-wide keywords (`inherit` / `initial` / `unset` / `revert` /
//!   `revert-layer`, trimmed, ASCII case-insensitive) are always accepted;
//! - dynamic function pass-through: values whose trimmed prefix is
//!   `var(` / `env(` / `calc(` / `clamp(` / `min(` / `max(` / `attr(` /
//!   `fit-content(` (optionally preceded by `-`) are accepted wholesale;
//! - static literals are validated per property category: length/percentage
//!   (unit whitelist, negative policy), colors (named/system/hex/function),
//!   integers/numbers, keyword sets, transform function lists, radius 1-2
//!   tokens, and the permissive-token background longhand grammar.
//!
//! Every helper is a direct port of the corresponding JS function (including
//! the JS `String#trim` / `\s` whitespace set and the grammar-local
//! `splitTokens` escape handling).

/// CSS-wide keywords accepted for every registered longhand.
pub const CSS_WIDE_KEYWORDS: [&str; 5] = ["inherit", "initial", "unset", "revert", "revert-layer"];

/// Dynamic function names accepted as wholesale pass-through declarations.
pub const DYNAMIC_NAMES: [&str; 8] = [
    "var",
    "env",
    "calc",
    "clamp",
    "min",
    "max",
    "attr",
    "fit-content",
];

/// Modern CSS length unit whitelist (matches `LENGTH_UNITS` in
/// `style-grammar.mjs`, including small/large/dynamic viewport and container
/// query units).
pub const LENGTH_UNITS: [&str; 45] = [
    "px", "cm", "mm", "q", "in", "pt", "pc", "em", "rem", "ex", "ch", "cap", "ic", "lh", "rlh",
    "vw", "vh", "vi", "vb", "vmin", "vmax", "svw", "svh", "svi", "svb", "svmin", "svmax", "lvw",
    "lvh", "lvi", "lvb", "lvmin", "lvmax", "dvw", "dvh", "dvi", "dvb", "dvmin", "dvmax", "cqw",
    "cqh", "cqi", "cqb", "cqmin", "cqmax",
];

/// Angle unit whitelist.
pub const ANGLE_UNITS: [&str; 4] = ["deg", "grad", "rad", "turn"];

/// Full 149-name CSS named color table (keys of `NAMED_COLORS` in
/// `src/air-style/values.mjs`, plus `transparent` which `isColorValue` also
/// accepts explicitly).
pub const NAMED_COLORS: [&str; 149] = [
    "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black",
    "blanchedalmond", "blue", "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse",
    "chocolate", "coral", "cornflowerblue", "cornsilk", "crimson", "cyan", "darkblue", "darkcyan",
    "darkgoldenrod", "darkgray", "darkgreen", "darkgrey", "darkkhaki", "darkmagenta",
    "darkolivegreen", "darkorange", "darkorchid", "darkred", "darksalmon", "darkseagreen",
    "darkslateblue", "darkslategray", "darkslategrey", "darkturquoise", "darkviolet", "deeppink",
    "deepskyblue", "dimgray", "dimgrey", "dodgerblue", "firebrick", "floralwhite", "forestgreen",
    "fuchsia", "gainsboro", "ghostwhite", "gold", "goldenrod", "gray", "green", "greenyellow",
    "grey", "honeydew", "hotpink", "indianred", "indigo", "ivory", "khaki", "lavender",
    "lavenderblush", "lawngreen", "lemonchiffon", "lightblue", "lightcoral", "lightcyan",
    "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey", "lightpink", "lightsalmon",
    "lightseagreen", "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue",
    "lightyellow", "lime", "limegreen", "linen", "magenta", "maroon", "mediumaquamarine",
    "mediumblue", "mediumorchid", "mediumpurple", "mediumseagreen", "mediumslateblue",
    "mediumspringgreen", "mediumturquoise", "mediumvioletred", "midnightblue", "mintcream",
    "mistyrose", "moccasin", "navajowhite", "navy", "oldlace", "olive", "olivedrab", "orange",
    "orangered", "orchid", "palegoldenrod", "palegreen", "paleturquoise", "palevioletred",
    "papayawhip", "peachpuff", "peru", "pink", "plum", "powderblue", "purple", "rebeccapurple",
    "red", "rosybrown", "royalblue", "saddlebrown", "salmon", "sandybrown", "seagreen", "seashell",
    "sienna", "silver", "skyblue", "slateblue", "slategray", "slategrey", "snow", "springgreen",
    "steelblue", "tan", "teal", "thistle", "tomato", "transparent", "turquoise", "violet", "wheat",
    "white", "whitesmoke", "yellow", "yellowgreen",
];

/// CSS system colors (42 names, lowercase).
pub const SYSTEM_COLORS: [&str; 42] = [
    "accentcolor", "accentcolortext", "activeborder", "activecaption", "activetext", "appworkspace",
    "background", "buttonborder", "buttonface", "buttonhighlight", "buttonshadow", "buttontext",
    "canvas", "canvastext", "captiontext", "field", "fieldtext", "graytext", "highlight",
    "highlighttext", "inactiveborder", "inactivecaption", "inactivecaptiontext", "infobackground",
    "infotext", "linktext", "mark", "marktext", "menu", "menutext", "scrollbar", "selecteditem",
    "selecteditemtext", "threeddarkshadow", "threedface", "threedhighlight", "threedlightshadow",
    "threedshadow", "visitedtext", "window", "windowframe", "windowtext",
];

/// Color function names recognized grammatically (14 names).
pub const COLOR_FUNCTION_NAMES: [&str; 14] = [
    "color",
    "color-mix",
    "contrast-color",
    "device-cmyk",
    "hsl",
    "hsla",
    "hwb",
    "lab",
    "lch",
    "light-dark",
    "oklab",
    "oklch",
    "rgb",
    "rgba",
];

/// Transform function names accepted in a `<transform-list>`.
pub const TRANSFORM_FUNCTION_NAMES: [&str; 20] = [
    "matrix",
    "matrix3d",
    "translate",
    "translate3d",
    "translatex",
    "translatey",
    "translatez",
    "scale",
    "scale3d",
    "scalex",
    "scaley",
    "scalez",
    "rotate",
    "rotate3d",
    "rotatex",
    "rotatey",
    "rotatez",
    "skew",
    "skewx",
    "skewy",
];

/// Registered longhand property keys in registration order (exact mirror of
/// `LONGHAND_GRAMMAR_PROPERTIES` in `style-grammar.mjs`; `perspective` is
/// registered after `backfaceVisibility` and before `transform`).
pub const LONGHAND_GRAMMAR_PROPERTIES: [&str; 130] = [
    "marginTop",
    "marginRight",
    "marginBottom",
    "marginLeft",
    "top",
    "right",
    "bottom",
    "left",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "width",
    "height",
    "inlineSize",
    "blockSize",
    "minWidth",
    "minHeight",
    "minInlineSize",
    "minBlockSize",
    "maxWidth",
    "maxHeight",
    "maxInlineSize",
    "maxBlockSize",
    "borderTopWidth",
    "borderRightWidth",
    "borderBottomWidth",
    "borderLeftWidth",
    "outlineWidth",
    "outlineOffset",
    "borderTopLeftRadius",
    "borderTopRightRadius",
    "borderBottomRightRadius",
    "borderBottomLeftRadius",
    "borderSpacing",
    "columnGap",
    "rowGap",
    "columnWidth",
    "columnCount",
    "letterSpacing",
    "wordSpacing",
    "verticalAlign",
    "fontSize",
    "lineHeight",
    "fontWeight",
    "fontStyle",
    "flexGrow",
    "flexShrink",
    "flexBasis",
    "order",
    "opacity",
    "zIndex",
    "color",
    "backgroundColor",
    "borderTopColor",
    "borderRightColor",
    "borderBottomColor",
    "borderLeftColor",
    "textDecorationColor",
    "textEmphasisColor",
    "columnRuleColor",
    "caretColor",
    "accentColor",
    "outlineColor",
    "display",
    "position",
    "visibility",
    "pointerEvents",
    "overflowX",
    "overflowY",
    "float",
    "clear",
    "boxSizing",
    "direction",
    "textAlign",
    "textAlignLast",
    "textTransform",
    "whiteSpace",
    "textOverflow",
    "wordBreak",
    "overflowWrap",
    "flexDirection",
    "flexWrap",
    "justifyContent",
    "justifyItems",
    "alignItems",
    "alignContent",
    "placeItems",
    "placeContent",
    "justifySelf",
    "alignSelf",
    "placeSelf",
    "borderTopStyle",
    "borderRightStyle",
    "borderBottomStyle",
    "borderLeftStyle",
    "outlineStyle",
    "textDecorationLine",
    "textDecorationStyle",
    "listStylePosition",
    "objectFit",
    "userSelect",
    "resize",
    "tableLayout",
    "borderCollapse",
    "emptyCells",
    "captionSide",
    "writingMode",
    "contain",
    "isolation",
    "mixBlendMode",
    "overflowAnchor",
    "overscrollBehaviorX",
    "overscrollBehaviorY",
    "touchAction",
    "scrollBehavior",
    "transformStyle",
    "backfaceVisibility",
    "perspective",
    "transform",
    "all",
    "backgroundImage",
    "backgroundPositionX",
    "backgroundPositionY",
    "backgroundPosition",
    "backgroundSize",
    "backgroundRepeat",
    "backgroundAttachment",
    "backgroundOrigin",
    "backgroundClip",
];

/// JS `String#trim` whitespace set (Unicode White_Space + BOM; excludes
/// U+0085 NEL which Rust `char::is_whitespace` would trim).
pub fn is_js_ws(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | ' '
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

/// JS `String#trim`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_ws)
}

/// JS `/\s/.test(s)` over the JS whitespace set.
pub fn has_js_ws(s: &str) -> bool {
    s.chars().any(is_js_ws)
}

/// JS `CSS_WIDE_RE.test(trimmed)` (`/^(?:inherit|initial|unset|revert|revert-layer)$/i`).
pub fn is_css_wide_keyword(s: &str) -> bool {
    let low = s.to_ascii_lowercase();
    matches!(
        low.as_str(),
        "inherit" | "initial" | "unset" | "revert" | "revert-layer"
    )
}

/// JS `isDynamicValue`: trimmed-prefix check for an unquoted dynamic function
/// call (`var(`, `env(`, `calc(`, `clamp(`, `min(`, `max(`, `attr(`,
/// `fit-content(`), optionally preceded by a single `-`.
pub fn is_dynamic_value(value: &str) -> bool {
    let bytes = value.as_bytes();
    let start = if bytes.first() == Some(&b'-') { 1 } else { 0 };
    let first = match bytes.get(start) {
        Some(b) => *b,
        None => return false,
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    for name in DYNAMIC_NAMES {
        let n = name.len();
        if bytes.len() - start <= n {
            continue;
        }
        if bytes[start + n] != b'(' {
            continue;
        }
        let mut ok = true;
        for (k, nb) in name.as_bytes().iter().enumerate() {
            let ch = bytes[start + k];
            let low = if ch.is_ascii_uppercase() { ch + 32 } else { ch };
            if low != *nb {
                ok = false;
                break;
            }
        }
        if ok {
            return true;
        }
    }
    false
}

/// JS `isDynamicDeclarationValue`: trimmed empty is false; CSS-wide keywords
/// and dynamic function calls are true.
pub fn is_dynamic_declaration_value(value: &str) -> bool {
    let trimmed = js_trim(value);
    if trimmed.is_empty() {
        return false;
    }
    if is_css_wide_keyword(trimmed) {
        return true;
    }
    is_dynamic_value(trimmed)
}

/// JS `isValidLonghandValue`: empty value, CSS-wide keywords and dynamic
/// declarations are always valid; unregistered properties are permissive
/// (true); registered properties use [`grammar_validate`].
pub fn is_valid_longhand_value(camel_name: &str, value: &str) -> bool {
    let trimmed = js_trim(value);
    if trimmed.is_empty() {
        return true;
    }
    if is_css_wide_keyword(trimmed) {
        return true;
    }
    if is_dynamic_value(trimmed) {
        return true;
    }
    match grammar_validate(camel_name, trimmed) {
        Some(ok) => ok,
        None => true,
    }
}

/// JS `hasLonghandGrammar`.
pub fn has_longhand_grammar(camel_name: &str) -> bool {
    LONGHAND_GRAMMAR_PROPERTIES.contains(&camel_name)
}

// ---------------------------------------------------------------------------
// Number / token scanners
// ---------------------------------------------------------------------------

/// Scan `NUMBER_PATTERN` (`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?`)
/// from the start of `bytes`; returns the matched byte length.
fn scan_number(bytes: &[u8]) -> Option<usize> {
    let mut i = 0usize;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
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
        let frac_digits = i - frac_start;
        if frac_digits == 0 {
            return None;
        }
    } else if int_digits == 0 {
        return None;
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
    Some(i)
}

fn parse_number_str(tok: &str) -> Option<f64> {
    let mut owned = tok.to_string();
    if let Some(rest) = tok.strip_prefix('+') {
        owned = rest.to_string();
    }
    if owned.starts_with('.') {
        owned = format!("0{}", owned);
    } else if owned.starts_with("-.") {
        owned = format!("-0{}", &owned[1..]);
    }
    owned.parse::<f64>().ok()
}

fn is_number_token(tok: &str) -> bool {
    !tok.is_empty() && scan_number(tok.as_bytes()) == Some(tok.len())
}

fn parse_number_token(tok: &str) -> Option<f64> {
    if !is_number_token(tok) {
        return None;
    }
    parse_number_str(tok)
}

fn is_integer_token(tok: &str) -> bool {
    let bytes = tok.as_bytes();
    let mut i = 0usize;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    let start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    i > start && i == bytes.len()
}

/// Split `NUMBER%` and return the numeric value.
fn percent_value(tok: &str) -> Option<f64> {
    let body = tok.strip_suffix('%')?;
    if !is_number_token(body) {
        return None;
    }
    parse_number_str(body)
}

/// Split `NUMBER[a-zA-Z]+` and return `(number_text, unit_text)`.
fn dimension_parts(tok: &str) -> Option<(&str, &str)> {
    let bytes = tok.as_bytes();
    let end = scan_number(bytes)?;
    if end >= bytes.len() {
        return None;
    }
    let unit = &tok[end..];
    if !unit.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    Some((&tok[..end], unit))
}

fn token_length_percentage(tok: &str, percent: bool, negative: bool) -> bool {
    if tok.is_empty() {
        return false;
    }
    if is_number_token(tok) {
        return parse_number_token(tok).map(|n| n == 0.0).unwrap_or(false);
    }
    if let Some(value) = percent_value(tok) {
        if !percent {
            return false;
        }
        return negative || !(value < 0.0);
    }
    if let Some((num, unit)) = dimension_parts(tok) {
        if !LENGTH_UNITS.contains(&unit.to_ascii_lowercase().as_str()) {
            return false;
        }
        let n = parse_number_token(num).unwrap_or(f64::NAN);
        return negative || !(n < 0.0);
    }
    false
}

fn token_number(tok: &str, negative: bool) -> bool {
    match parse_number_token(tok) {
        Some(n) => negative || !(n < 0.0),
        None => false,
    }
}

fn token_integer(tok: &str, negative: bool) -> bool {
    if !is_integer_token(tok) {
        return false;
    }
    let n = parse_number_str(tok).unwrap_or(f64::NAN);
    negative || !(n < 0.0)
}

fn token_angle(tok: &str) -> bool {
    if is_number_token(tok) {
        return parse_number_token(tok).map(|n| n == 0.0).unwrap_or(false);
    }
    match dimension_parts(tok) {
        Some((_, unit)) => ANGLE_UNITS.contains(&unit.to_ascii_lowercase().as_str()),
        None => false,
    }
}

/// Grammar-local `splitTokens`: top-level ASCII whitespace split, escapes
/// consume the next char (`\` + char kept verbatim), quotes/parens protected.
pub fn split_tokens(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut depth: i32 = 0;
    let mut quote: Option<char> = None;
    let mut cur = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            cur.push(c);
            cur.push(chars[i + 1]);
            i += 2;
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
        } else if c == ')' && depth > 0 {
            depth -= 1;
        }
        if depth == 0 && matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c') {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            i += 1;
            continue;
        }
        cur.push(c);
        i += 1;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn single_token(value: &str) -> Option<String> {
    let tokens = split_tokens(js_trim(value));
    if tokens.len() == 1 {
        tokens.into_iter().next()
    } else {
        None
    }
}

/// JS `isSingleFunctionName`: whole string is one balanced function call with
/// a name in `names`.
fn is_single_function_name(value: &str, names: &[&str]) -> bool {
    let chars: Vec<char> = value.chars().collect();
    if chars.is_empty() || !chars[0].is_ascii_alphabetic() {
        return false;
    }
    let mut n = 1usize;
    while n < chars.len() && (chars[n].is_ascii_alphanumeric() || chars[n] == '-') {
        n += 1;
    }
    if n >= chars.len() || chars[n] != '(' {
        return false;
    }
    let name: String = chars[..n].iter().collect();
    if !names.iter().any(|x| x.eq_ignore_ascii_case(&name)) {
        return false;
    }
    let mut depth: i32 = 0;
    let mut quote: Option<char> = None;
    let mut i = n;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            i += 2;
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
        } else if c == ')' {
            depth -= 1;
            if depth == 0 {
                return i == chars.len() - 1;
            }
            if depth < 0 {
                return false;
            }
        }
        i += 1;
    }
    false
}

fn is_hex_color(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'#') {
        return false;
    }
    let digits = &bytes[1..];
    if !matches!(digits.len(), 3 | 4 | 6 | 8) {
        return false;
    }
    digits.iter().all(|c| c.is_ascii_hexdigit())
}

fn is_color_value(value: &str) -> bool {
    let s = js_trim(value);
    let low = s.to_ascii_lowercase();
    if NAMED_COLORS.contains(&low.as_str())
        || SYSTEM_COLORS.contains(&low.as_str())
        || low == "transparent"
        || low == "currentcolor"
    {
        return true;
    }
    if is_hex_color(s) {
        return true;
    }
    is_single_function_name(s, &COLOR_FUNCTION_NAMES)
}

fn is_transform_list(value: &str) -> bool {
    let s = js_trim(value);
    if s.to_ascii_lowercase() == "none" {
        return true;
    }
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    let mut count = 0usize;
    while i < chars.len() {
        while i < chars.len() && is_js_ws(chars[i]) {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        if !chars[i].is_ascii_alphabetic() {
            return false;
        }
        let name_start = i;
        i += 1;
        while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '-') {
            i += 1;
        }
        if i >= chars.len() || chars[i] != '(' {
            return false;
        }
        let name: String = chars[name_start..i].iter().collect();
        if !TRANSFORM_FUNCTION_NAMES
            .iter()
            .any(|x| x.eq_ignore_ascii_case(&name))
        {
            return false;
        }
        let mut depth: i32 = 0;
        let mut quote: Option<char> = None;
        let mut closed = false;
        let mut j = i;
        while j < chars.len() {
            let c = chars[j];
            if c == '\\' {
                j += 2;
                continue;
            }
            if let Some(q) = quote {
                if c == q {
                    quote = None;
                }
                j += 1;
                continue;
            }
            if c == '"' || c == '\'' {
                quote = Some(c);
                j += 1;
                continue;
            }
            if c == '(' {
                depth += 1;
            } else if c == ')' {
                depth -= 1;
                if depth == 0 {
                    i = j + 1;
                    closed = true;
                    break;
                }
                if depth < 0 {
                    return false;
                }
            }
            j += 1;
        }
        if !closed {
            return false;
        }
        count += 1;
    }
    count > 0
}

fn keywords_only(
    value: &str,
    keywords: &[&str],
    min: usize,
    max: usize,
    exclusive: &[&str],
) -> bool {
    let tokens = split_tokens(value);
    if tokens.len() < min || tokens.len() > max {
        return false;
    }
    for t in &tokens {
        let low = t.to_ascii_lowercase();
        if !keywords.iter().any(|k| *k == low) {
            return false;
        }
        if exclusive.iter().any(|k| *k == low) && tokens.len() != 1 {
            return false;
        }
    }
    true
}

fn one_of_or(value: &str, keywords: &[&str], token_check: impl Fn(&str) -> bool) -> bool {
    match single_token(value) {
        Some(t) => keywords.iter().any(|k| k.eq_ignore_ascii_case(&t)) || token_check(&t),
        None => false,
    }
}

fn length_pct_non_neg(v: &str) -> bool {
    single_token(v)
        .map(|t| token_length_percentage(&t, true, false))
        .unwrap_or(false)
}

fn length_non_neg(v: &str) -> bool {
    single_token(v)
        .map(|t| token_length_percentage(&t, false, false))
        .unwrap_or(false)
}

fn length_any(v: &str) -> bool {
    single_token(v)
        .map(|t| token_length_percentage(&t, false, true))
        .unwrap_or(false)
}

fn length_pct_or(v: &str, keywords: &[&str], negative: bool) -> bool {
    match single_token(v) {
        Some(t) => {
            keywords.iter().any(|k| k.eq_ignore_ascii_case(&t))
                || token_length_percentage(&t, true, negative)
        }
        None => false,
    }
}

fn color_or(v: &str, keywords: &[&str]) -> bool {
    let low = js_trim(v).to_ascii_lowercase();
    keywords.iter().any(|k| *k == low) || is_color_value(v)
}

// ---------------------------------------------------------------------------
// Background longhand grammars (permissive-token, comma-layer aware)
// ---------------------------------------------------------------------------

fn bg_layer_tokens(v: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth: i32 = 0;
    let mut quote: Option<char> = None;
    let mut cur = String::new();
    for c in v.chars() {
        if let Some(q) = quote {
            cur.push(c);
            if c == q {
                quote = None;
            }
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
            cur.push(c);
            continue;
        }
        if c == '(' {
            depth += 1;
        } else if c == ')' && depth > 0 {
            depth -= 1;
        }
        if c == ',' && depth == 0 {
            out.push(std::mem::take(&mut cur));
            continue;
        }
        cur.push(c);
    }
    out.push(cur);
    out.iter().map(|t| js_trim(t).to_string()).collect()
}

fn is_bg_length_token(tok: &str) -> bool {
    let bytes = tok.as_bytes();
    let end = match scan_number(bytes) {
        Some(e) => e,
        None => return false,
    };
    let rest = &tok[end..];
    rest.chars().all(|c| c.is_ascii_alphabetic() || c == '%')
}

fn bg_position_token_ok(tok: &str) -> bool {
    let low = tok.to_ascii_lowercase();
    matches!(low.as_str(), "left" | "right" | "top" | "bottom" | "center")
        || is_bg_length_token(tok)
}

fn split_js_ws_tokens(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for c in s.chars() {
        if is_js_ws(c) {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn bg_image_token_ok(tok: &str) -> bool {
    let low = tok.to_ascii_lowercase();
    if low == "none" {
        return true;
    }
    let chars: Vec<char> = tok.chars().collect();
    if chars.last() == Some(&'(') {
        let body = &chars[..chars.len() - 1];
        let mut idx = 0usize;
        if body.first() == Some(&'-') {
            idx = 1;
        }
        if idx < body.len()
            && body[idx].is_ascii_alphabetic()
            && body[idx + 1..]
                .iter()
                .all(|c| c.is_ascii_alphanumeric() || *c == '-')
        {
            return false;
        }
    }
    if !tok.contains('(') || !tok.ends_with(')') {
        return false;
    }
    let names = [
        "url(",
        "linear-gradient(",
        "radial-gradient(",
        "conic-gradient(",
        "repeating-linear-gradient(",
        "repeating-radial-gradient(",
        "repeating-conic-gradient(",
        "image-set(",
        "cross-fade(",
        "element(",
        "paint(",
    ];
    names.iter().any(|n| low.starts_with(n))
}

fn background_image_ok(v: &str) -> bool {
    let layers = bg_layer_tokens(v);
    layers.len() >= 1 && layers.iter().all(|l| !l.is_empty() && bg_image_token_ok(l))
}

fn background_position_ok(v: &str, max_tokens: usize) -> bool {
    let layers = bg_layer_tokens(v);
    layers.len() >= 1
        && layers.iter().all(|l| {
            let toks = split_js_ws_tokens(l);
            toks.len() >= 1
                && toks.len() <= max_tokens
                && toks.iter().all(|t| bg_position_token_ok(t))
        })
}

fn bg_cover_contain(t: &str) -> bool {
    t.eq_ignore_ascii_case("cover") || t.eq_ignore_ascii_case("contain")
}

fn background_size_ok(v: &str) -> bool {
    let layers = bg_layer_tokens(v);
    layers.len() >= 1
        && layers.iter().all(|l| {
            let toks = split_js_ws_tokens(l);
            if toks.len() == 1 {
                return toks[0].eq_ignore_ascii_case("auto")
                    || bg_cover_contain(&toks[0])
                    || toks.iter().all(|t| bg_position_token_ok(t));
            }
            if toks.len() == 2 {
                return toks
                    .iter()
                    .all(|t| t.eq_ignore_ascii_case("auto") || bg_position_token_ok(t))
                    && !(bg_cover_contain(&toks[0]) || bg_cover_contain(&toks[1]));
            }
            false
        })
}

fn background_repeat_ok(v: &str) -> bool {
    let layers = bg_layer_tokens(v);
    let ok = [
        "repeat",
        "repeat-x",
        "repeat-y",
        "no-repeat",
        "space",
        "round",
    ];
    layers.len() >= 1
        && layers.iter().all(|l| {
            let toks = split_js_ws_tokens(l);
            toks.len() >= 1
                && toks.len() <= 2
                && toks
                    .iter()
                    .all(|t| ok.contains(&t.to_ascii_lowercase().as_str()))
        })
}

fn background_attachment_ok(v: &str) -> bool {
    let layers = bg_layer_tokens(v);
    layers.len() >= 1
        && layers.iter().all(|l| {
            let t = js_trim(l).to_ascii_lowercase();
            matches!(t.as_str(), "scroll" | "fixed" | "local")
        })
}

fn background_box_ok(v: &str) -> bool {
    let layers = bg_layer_tokens(v);
    layers.len() >= 1
        && layers.iter().all(|l| {
            let t = js_trim(l).to_ascii_lowercase();
            matches!(
                t.as_str(),
                "border-box" | "padding-box" | "content-box" | "text"
            )
        })
}

// ---------------------------------------------------------------------------
// Grammar dispatch (mirror of the `defineGrammar` registrations)
// ---------------------------------------------------------------------------

const ALIGN_KEYWORDS: [&str; 21] = [
    "normal",
    "stretch",
    "center",
    "start",
    "end",
    "flex-start",
    "flex-end",
    "self-start",
    "self-end",
    "left",
    "right",
    "baseline",
    "first",
    "last",
    "space-between",
    "space-around",
    "space-evenly",
    "safe",
    "unsafe",
    "anchor-center",
    "legacy",
];

const BORDER_STYLE_KEYWORDS: [&str; 10] = [
    "none", "hidden", "dotted", "dashed", "solid", "double", "groove", "ridge", "inset", "outset",
];

const DISPLAY_KEYWORDS: [&str; 34] = [
    "none",
    "contents",
    "block",
    "inline",
    "run-in",
    "flow",
    "flow-root",
    "table",
    "flex",
    "grid",
    "ruby",
    "list-item",
    "inline-block",
    "inline-table",
    "inline-flex",
    "inline-grid",
    "table-row",
    "table-row-group",
    "table-header-group",
    "table-footer-group",
    "table-cell",
    "table-column",
    "table-column-group",
    "table-caption",
    "ruby-base",
    "ruby-text",
    "ruby-base-container",
    "ruby-text-container",
    "-webkit-box",
    "-webkit-inline-box",
    "-webkit-flex",
    "-webkit-inline-flex",
    "-ms-flexbox",
    "-ms-inline-flexbox",
];

const POINTER_EVENTS_KEYWORDS: [&str; 10] = [
    "auto",
    "none",
    "visiblepainted",
    "visiblefill",
    "visiblestroke",
    "visible",
    "painted",
    "fill",
    "stroke",
    "all",
];

const TEXT_ALIGN_KEYWORDS: [&str; 12] = [
    "left",
    "right",
    "center",
    "justify",
    "start",
    "end",
    "match-parent",
    "justify-all",
    "-webkit-left",
    "-webkit-right",
    "-webkit-center",
    "-webkit-auto",
];

const MIX_BLEND_MODE_KEYWORDS: [&str; 18] = [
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
    "plus-darker",
    "plus-lighter",
];

const TOUCH_ACTION_KEYWORDS: [&str; 10] = [
    "auto",
    "none",
    "pan-x",
    "pan-y",
    "pan-left",
    "pan-right",
    "pan-up",
    "pan-down",
    "manipulation",
    "pinch-zoom",
];

const CONTAIN_KEYWORDS: [&str; 8] = [
    "none",
    "strict",
    "content",
    "size",
    "inline-size",
    "layout",
    "style",
    "paint",
];

const CAPTION_SIDE_KEYWORDS: [&str; 9] = [
    "top",
    "bottom",
    "left",
    "right",
    "block-start",
    "block-end",
    "inline",
    "inline-start",
    "inline-end",
];

/// Validate `value` (already trimmed by the caller) against the grammar
/// registered for `camel_name`; `None` when the property is unregistered
/// (permissive contract).
pub fn grammar_validate(camel_name: &str, value: &str) -> Option<bool> {
    let ok = match camel_name {
        // ---- box model / positioning ----
        "marginTop" | "marginRight" | "marginBottom" | "marginLeft" | "top" | "right" | "bottom"
        | "left" => length_pct_or(value, &["auto"], true),
        "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft" => {
            length_pct_non_neg(value)
        }
        "width" | "height" | "inlineSize" | "blockSize" => length_pct_or(
            value,
            &[
                "auto",
                "min-content",
                "max-content",
                "fit-content",
                "stretch",
                "-webkit-fill-available",
                "available",
            ],
            false,
        ),
        "minWidth" | "minHeight" | "minInlineSize" | "minBlockSize" => length_pct_or(
            value,
            &[
                "auto",
                "min-content",
                "max-content",
                "fit-content",
                "stretch",
                "-webkit-fill-available",
            ],
            false,
        ),
        "maxWidth" | "maxHeight" | "maxInlineSize" | "maxBlockSize" => length_pct_or(
            value,
            &[
                "none",
                "min-content",
                "max-content",
                "fit-content",
                "stretch",
                "-webkit-fill-available",
            ],
            false,
        ),
        "borderTopWidth" | "borderRightWidth" | "borderBottomWidth" | "borderLeftWidth"
        | "outlineWidth" => one_of_or(value, &["thin", "medium", "thick"], |t| {
            token_length_percentage(t, false, false)
        }),
        "outlineOffset" => length_any(value),
        "borderTopLeftRadius" | "borderTopRightRadius" | "borderBottomRightRadius"
        | "borderBottomLeftRadius" => {
            let tokens = split_tokens(value);
            tokens.len() >= 1
                && tokens.len() <= 2
                && tokens
                    .iter()
                    .all(|t| token_length_percentage(t, true, false))
        }
        "borderSpacing" => {
            let tokens = split_tokens(value);
            tokens.len() >= 1
                && tokens.len() <= 2
                && tokens
                    .iter()
                    .all(|t| token_length_percentage(t, false, false))
        }
        "columnGap" | "rowGap" => one_of_or(value, &["normal"], |t| {
            token_length_percentage(t, true, false)
        }),
        "columnWidth" => one_of_or(value, &["auto"], |t| {
            token_length_percentage(t, false, false)
        }),
        "columnCount" => match single_token(value) {
            Some(t) => {
                if t.eq_ignore_ascii_case("auto") {
                    true
                } else {
                    token_integer(&t, false)
                        && parse_number_token(&t).map(|n| n > 0.0).unwrap_or(false)
                }
            }
            None => false,
        },
        "letterSpacing" => one_of_or(value, &["normal"], |t| {
            token_length_percentage(t, false, true)
        }),
        "wordSpacing" => one_of_or(value, &["normal"], |t| {
            token_length_percentage(t, true, true)
        }),
        "verticalAlign" => length_pct_or(
            value,
            &[
                "baseline",
                "sub",
                "super",
                "text-top",
                "text-bottom",
                "middle",
                "top",
                "bottom",
            ],
            true,
        ),
        // ---- font / typography ----
        "fontSize" => length_pct_or(
            value,
            &[
                "xx-small",
                "x-small",
                "small",
                "medium",
                "large",
                "x-large",
                "xx-large",
                "xxx-large",
                "smaller",
                "larger",
                "math",
            ],
            false,
        ),
        "lineHeight" => match single_token(value) {
            Some(t) => {
                if t.eq_ignore_ascii_case("normal") {
                    true
                } else {
                    token_number(&t, false) || token_length_percentage(&t, true, false)
                }
            }
            None => false,
        },
        "fontWeight" => match single_token(value) {
            Some(t) => {
                let low = t.to_ascii_lowercase();
                if matches!(low.as_str(), "normal" | "bold" | "bolder" | "lighter") {
                    true
                } else if !is_number_token(&t) {
                    false
                } else {
                    parse_number_token(&t)
                        .map(|n| (1.0..=1000.0).contains(&n))
                        .unwrap_or(false)
                }
            }
            None => false,
        },
        "fontStyle" => {
            let tokens = split_tokens(value);
            if tokens.len() == 1 {
                let low = tokens[0].to_ascii_lowercase();
                matches!(low.as_str(), "normal" | "italic" | "oblique")
            } else {
                tokens.len() == 2
                    && tokens[0].eq_ignore_ascii_case("oblique")
                    && token_angle(&tokens[1])
            }
        }
        // ---- flex / numbers ----
        "flexGrow" | "flexShrink" => single_token(value)
            .map(|t| token_number(&t, false))
            .unwrap_or(false),
        "flexBasis" => length_pct_or(
            value,
            &[
                "auto",
                "content",
                "min-content",
                "max-content",
                "fit-content",
            ],
            false,
        ),
        "order" => single_token(value)
            .map(|t| token_integer(&t, true))
            .unwrap_or(false),
        "opacity" => match single_token(value) {
            Some(t) => token_number(&t, true) || percent_value(&t).is_some(),
            None => false,
        },
        "zIndex" => match single_token(value) {
            Some(t) => t.eq_ignore_ascii_case("auto") || token_integer(&t, true),
            None => false,
        },
        // ---- colors ----
        "color" | "backgroundColor" | "borderTopColor" | "borderRightColor"
        | "borderBottomColor" | "borderLeftColor" | "textDecorationColor" | "textEmphasisColor"
        | "columnRuleColor" => is_color_value(value),
        "caretColor" => color_or(value, &["auto"]),
        "accentColor" => color_or(value, &["auto"]),
        "outlineColor" => color_or(value, &["invert", "auto"]),
        // ---- keyword sets ----
        "display" => keywords_only(value, &DISPLAY_KEYWORDS, 1, 3, &["none", "contents"]),
        "position" => keywords_only(
            value,
            &[
                "static",
                "relative",
                "absolute",
                "fixed",
                "sticky",
                "-webkit-sticky",
            ],
            1,
            1,
            &[],
        ),
        "visibility" => keywords_only(value, &["visible", "hidden", "collapse"], 1, 1, &[]),
        "pointerEvents" => keywords_only(value, &POINTER_EVENTS_KEYWORDS, 1, 1, &[]),
        "overflowX" | "overflowY" => keywords_only(
            value,
            &["visible", "hidden", "clip", "scroll", "auto", "overlay"],
            1,
            1,
            &[],
        ),
        "float" => keywords_only(
            value,
            &["left", "right", "none", "inline-start", "inline-end"],
            1,
            1,
            &[],
        ),
        "clear" => keywords_only(
            value,
            &["none", "left", "right", "both", "inline-start", "inline-end"],
            1,
            1,
            &[],
        ),
        "boxSizing" => keywords_only(value, &["content-box", "border-box"], 1, 1, &[]),
        "direction" => keywords_only(value, &["ltr", "rtl"], 1, 1, &[]),
        "textAlign" => keywords_only(value, &TEXT_ALIGN_KEYWORDS, 1, 1, &[]),
        "textAlignLast" => keywords_only(
            value,
            &["auto", "start", "end", "left", "right", "center", "justify"],
            1,
            1,
            &[],
        ),
        "textTransform" => keywords_only(
            value,
            &[
                "none",
                "capitalize",
                "uppercase",
                "lowercase",
                "full-width",
                "full-size-kana",
            ],
            1,
            2,
            &["none"],
        ),
        "whiteSpace" => keywords_only(
            value,
            &[
                "normal",
                "nowrap",
                "pre",
                "pre-wrap",
                "pre-line",
                "break-spaces",
            ],
            1,
            1,
            &[],
        ),
        "textOverflow" => keywords_only(value, &["clip", "ellipsis"], 1, 2, &[]),
        "wordBreak" => keywords_only(
            value,
            &["normal", "break-all", "keep-all", "break-word"],
            1,
            1,
            &[],
        ),
        "overflowWrap" => keywords_only(
            value,
            &["normal", "break-word", "anywhere"],
            1,
            1,
            &[],
        ),
        "flexDirection" => keywords_only(
            value,
            &["row", "row-reverse", "column", "column-reverse"],
            1,
            1,
            &[],
        ),
        "flexWrap" => keywords_only(value, &["nowrap", "wrap", "wrap-reverse"], 1, 1, &[]),
        "justifyContent" | "justifyItems" | "alignItems" | "alignContent" | "placeItems"
        | "placeContent" => keywords_only(value, &ALIGN_KEYWORDS, 1, 3, &[]),
        "justifySelf" | "alignSelf" | "placeSelf" => {
            let mut kws = Vec::with_capacity(ALIGN_KEYWORDS.len() + 1);
            kws.push("auto");
            kws.extend_from_slice(&ALIGN_KEYWORDS);
            keywords_only(value, &kws, 1, 3, &[])
        }
        "borderTopStyle" | "borderRightStyle" | "borderBottomStyle" | "borderLeftStyle" => {
            keywords_only(value, &BORDER_STYLE_KEYWORDS, 1, 1, &[])
        }
        "outlineStyle" => {
            let mut kws = Vec::with_capacity(BORDER_STYLE_KEYWORDS.len() + 1);
            kws.push("auto");
            kws.extend_from_slice(&BORDER_STYLE_KEYWORDS);
            keywords_only(value, &kws, 1, 1, &[])
        }
        "textDecorationLine" => keywords_only(
            value,
            &["none", "underline", "overline", "line-through", "blink"],
            1,
            3,
            &["none"],
        ),
        "textDecorationStyle" => {
            keywords_only(value, &["solid", "double", "dotted", "dashed", "wavy"], 1, 1, &[])
        }
        "listStylePosition" => keywords_only(value, &["inside", "outside"], 1, 1, &[]),
        "objectFit" => keywords_only(
            value,
            &["fill", "contain", "cover", "none", "scale-down"],
            1,
            1,
            &[],
        ),
        "userSelect" => keywords_only(
            value,
            &["auto", "text", "none", "contain", "all"],
            1,
            1,
            &[],
        ),
        "resize" => keywords_only(
            value,
            &["none", "both", "horizontal", "vertical", "block", "inline"],
            1,
            1,
            &[],
        ),
        "tableLayout" => keywords_only(value, &["auto", "fixed"], 1, 1, &[]),
        "borderCollapse" => keywords_only(value, &["collapse", "separate"], 1, 1, &[]),
        "emptyCells" => keywords_only(value, &["show", "hide"], 1, 1, &[]),
        "captionSide" => keywords_only(value, &CAPTION_SIDE_KEYWORDS, 1, 1, &[]),
        "writingMode" => keywords_only(
            value,
            &[
                "horizontal-tb",
                "vertical-rl",
                "vertical-lr",
                "sideways-rl",
                "sideways-lr",
            ],
            1,
            1,
            &[],
        ),
        "contain" => keywords_only(
            value,
            &CONTAIN_KEYWORDS,
            1,
            5,
            &["none", "strict", "content"],
        ),
        "isolation" => keywords_only(value, &["auto", "isolate"], 1, 1, &[]),
        "mixBlendMode" => keywords_only(value, &MIX_BLEND_MODE_KEYWORDS, 1, 1, &[]),
        "overflowAnchor" => keywords_only(value, &["auto", "none"], 1, 1, &[]),
        "overscrollBehaviorX" | "overscrollBehaviorY" => {
            keywords_only(value, &["auto", "contain", "none"], 1, 1, &[])
        }
        "touchAction" => keywords_only(
            value,
            &TOUCH_ACTION_KEYWORDS,
            1,
            5,
            &["auto", "none", "manipulation"],
        ),
        "scrollBehavior" => keywords_only(value, &["auto", "smooth"], 1, 1, &[]),
        "transformStyle" => keywords_only(value, &["flat", "preserve-3d"], 1, 1, &[]),
        "backfaceVisibility" => keywords_only(value, &["visible", "hidden"], 1, 1, &[]),
        "perspective" => one_of_or(value, &["none"], length_non_neg),
        "transform" => is_transform_list(value),
        "all" => false,
        // ---- background longhands ----
        "backgroundImage" => background_image_ok(value),
        "backgroundPositionX" | "backgroundPositionY" => background_position_ok(value, 2),
        "backgroundPosition" => background_position_ok(value, 4),
        "backgroundSize" => background_size_ok(value),
        "backgroundRepeat" => background_repeat_ok(value),
        "backgroundAttachment" => background_attachment_ok(value),
        "backgroundOrigin" | "backgroundClip" => background_box_ok(value),
        _ => return None,
    };
    Some(ok)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grammar_property_list_matches_dispatch() {
        for name in LONGHAND_GRAMMAR_PROPERTIES {
            assert!(
                grammar_validate(name, "initial").is_some(),
                "{name} listed but not dispatched"
            );
        }
        assert!(grammar_validate("notAProperty", "x").is_none());
    }

    #[test]
    fn dynamic_and_wide_pass_through() {
        assert!(is_dynamic_declaration_value("inherit"));
        assert!(is_dynamic_declaration_value("  VAR(--x)  "));
        assert!(!is_dynamic_declaration_value("  "));
        assert!(!is_dynamic_declaration_value("-webkit-calc(1px)"));
        assert!(is_valid_longhand_value("marginTop", "var(--m)"));
        assert!(!is_valid_longhand_value("marginTop", "banana"));
        assert!(is_valid_longhand_value("unknownProperty", "anything"));
        assert!(!is_valid_longhand_value("marginTop", "10px 20px"));
        assert!(is_valid_longhand_value("marginTop", "-5px"));
        assert!(is_valid_longhand_value("paddingTop", "0"));
        assert!(!is_valid_longhand_value("paddingTop", "-1px"));
        assert!(!is_valid_longhand_value("width", "10"));
        assert!(is_valid_longhand_value("width", "10cqw"));
    }
}

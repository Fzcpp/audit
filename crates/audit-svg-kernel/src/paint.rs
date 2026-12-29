//! Paint/color helpers ported from `src/air-svg/serialize.mjs`:
//! `bakeCurrentColor`, `splitOpaquePaintColor`, `hslChannelsToOpaqueRgb`,
//! `parsePaintAlphaToken`, `parseOpacityValue`, `clamp01`, `isCurrentColorValue`.

use crate::css::{find_matching_paren, index_of_top_level_comma, is_ident_char};
use crate::text::{
    contains_ci, is_js_space, js_number_strict, js_parse_float_prefix, js_to_lower, js_trim,
};

pub fn clamp01(n: f64) -> f64 {
    if n < 0.0 {
        0.0
    } else if n > 1.0 {
        1.0
    } else {
        n
    }
}

/// `isCurrentColorValue(v)`.
pub fn is_current_color_value(v: &str) -> bool {
    js_to_lower(js_trim(v)) == "currentcolor"
}

/// `bakeCurrentColor(value, color)` — replace standalone CSS `currentColor`
/// tokens (outside quoted strings, url(...) tokens and var() names; a
/// currentColor fallback after the comma in var(--name, fallback) is baked).
pub fn bake_current_color(value: &str, color: &str) -> String {
    if !contains_ci(value, "currentcolor") {
        return value.to_string();
    }
    let chars: Vec<char> = value.chars().collect();
    let len = chars.len();
    let mut out = String::new();
    let mut i = 0usize;
    while i < len {
        let ch = chars[i];
        if ch == '"' || ch == '\'' {
            let q = ch;
            out.push(ch);
            i += 1;
            while i < len {
                let c = chars[i];
                out.push(c);
                if c == '\\' && i + 1 < len {
                    out.push(chars[i + 1]);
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
        let prev = if i > 0 { Some(chars[i - 1]) } else { None };
        if !prev.map(is_ident_char).unwrap_or(false)
            && (ch.is_ascii_alphabetic() || ch == '_' || ch == '-')
        {
            let mut j = i;
            while j < len && is_ident_char(chars[j]) {
                j += 1;
            }
            let word: String = chars[i..j].iter().collect::<String>().to_lowercase();
            if word == "url" || word == "var" {
                let mut k = j;
                while k < len && is_js_space(chars[k]) {
                    k += 1;
                }
                if chars.get(k) == Some(&'(') {
                    let close = find_matching_paren(&chars, k);
                    if close < 0 {
                        out.extend(chars[i..].iter());
                        break;
                    }
                    let close = close as usize;
                    if word == "url" {
                        out.extend(chars[i..=close].iter());
                        i = close + 1;
                        continue;
                    }
                    let inner: Vec<char> = chars[k + 1..close].to_vec();
                    let comma = index_of_top_level_comma(&inner);
                    if comma < 0 {
                        out.extend(chars[i..=close].iter());
                    } else {
                        let name_part: String = inner[..comma as usize].iter().collect();
                        let fallback: String = inner[comma as usize + 1..].iter().collect();
                        out.extend(chars[i..=k].iter());
                        out.push_str(&name_part);
                        out.push(',');
                        out.push_str(&bake_current_color(&fallback, color));
                        out.push(')');
                    }
                    i = close + 1;
                    continue;
                }
            }
            let token: String = chars[i..j].iter().collect();
            if js_to_lower(&token) == "currentcolor" {
                out.push_str(color);
            } else {
                out.push_str(&token);
            }
            i = j;
            continue;
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn split_top_level_slash(text: &[char]) -> i64 {
    let mut depth = 0i32;
    for (i, ch) in text.iter().enumerate() {
        if *ch == '(' {
            depth += 1;
        } else if *ch == ')' {
            if depth == 0 {
                return -1;
            }
            depth -= 1;
        } else if *ch == '/' && depth == 0 {
            return i as i64;
        }
    }
    -1
}

fn parse_paint_alpha_token(raw: Option<&str>) -> Option<f64> {
    let text = match raw {
        Some(r) => js_trim(r),
        None => return Some(1.0),
    };
    if text.is_empty() {
        return Some(1.0);
    }
    if let Some(prefix) = text.strip_suffix('%') {
        let n = js_number_strict(prefix);
        return if n.is_finite() {
            Some(clamp01(n / 100.0))
        } else {
            None
        };
    }
    let n = js_number_strict(text);
    if n.is_finite() {
        Some(clamp01(n))
    } else {
        None
    }
}

fn parse_deg(raw: &str) -> f64 {
    let lower = js_to_lower(raw);
    let stripped = lower.strip_suffix("deg").unwrap_or(&lower);
    js_number_strict(stripped)
}

fn parse_pct(raw: &str) -> f64 {
    let stripped = raw.strip_suffix('%').unwrap_or(raw);
    js_number_strict(stripped)
}

fn hsl_channels_to_opaque_rgb(parts: &[String]) -> Option<String> {
    let h = parse_deg(&parts[0]);
    let s = parse_pct(&parts[1]) / 100.0;
    let l = parse_pct(&parts[2]) / 100.0;
    if !(h.is_finite() && s.is_finite() && l.is_finite()) {
        return None;
    }
    let hue = (((h % 360.0) + 360.0) % 360.0) / 360.0;
    let sat = clamp01(s);
    let lig = clamp01(l);
    let q = if lig <= 0.5 {
        lig * (1.0 + sat)
    } else {
        lig + sat - lig * sat
    };
    let p = 2.0 * lig - q;
    let chan = |t: f64| -> f64 {
        let mut tt = t;
        if tt < 0.0 {
            tt += 1.0;
        }
        if tt > 1.0 {
            tt -= 1.0;
        }
        if tt < 1.0 / 6.0 {
            return p + (q - p) * 6.0 * tt;
        }
        if tt < 1.0 / 2.0 {
            return q;
        }
        if tt < 2.0 / 3.0 {
            return p + (q - p) * (2.0 / 3.0 - tt) * 6.0;
        }
        p
    };
    let to_byte = |v: f64| -> u32 {
        let rounded = crate::text::js_round(clamp01(v) * 255.0);
        rounded as u32
    };
    if sat == 0.0 {
        let gray = to_byte(lig);
        return Some(format!("rgb({}, {}, {})", gray, gray, gray));
    }
    Some(format!(
        "rgb({}, {}, {})",
        to_byte(chan(hue + 1.0 / 3.0)),
        to_byte(chan(hue)),
        to_byte(chan(hue - 1.0 / 3.0))
    ))
}

/// `splitOpaquePaintColor(color)` — returns `(opaque, alpha)` when the color
/// carries alpha < 1 in a supported spelling, else `None`.
pub fn split_opaque_paint_color(color: &str) -> Option<(String, f64)> {
    let s = js_trim(color);
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len();
    // /^(rgba?|hsla?)\((.*)\)$/i (`.` does not match newlines)
    let mut fn_kind: Option<&'static str> = None;
    let mut paren_at: Option<usize> = None;
    for (kind, kw) in [
        ("rgb", "rgb("),
        ("rgba", "rgba("),
        ("hsl", "hsl("),
        ("hsla", "hsla("),
    ] {
        let kw_chars: Vec<char> = kw.chars().collect();
        let is_prefix = chars.len() >= kw_chars.len()
            && chars[..kw_chars.len()]
                .iter()
                .zip(kw_chars.iter())
                .all(|(a, b)| a.eq_ignore_ascii_case(b));
        if is_prefix {
            // Prefer the longest matching keyword ("rgba(" before "rgb("? both
            // end with '(' so only one can match).
            fn_kind = Some(kind);
            paren_at = Some(kw_chars.len() - 1);
            break;
        }
    }
    if let (Some(kind), Some(paren)) = (fn_kind, paren_at) {
        if chars.last() == Some(&')') && len > paren + 1 {
            let inner: Vec<char> = chars[paren + 1..len - 1].to_vec();
            // JS `.` in /^(rgba?|hsla?)\((.*)\)$/ also excludes U+2028/U+2029.
            if !inner
                .iter()
                .any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
            {
                let slash_at = split_top_level_slash(&inner);
                let (channels_raw, mut alpha_raw): (Vec<char>, Option<String>) = if slash_at >= 0 {
                    (
                        inner[..slash_at as usize].to_vec(),
                        Some(inner[slash_at as usize + 1..].iter().collect()),
                    )
                } else {
                    (inner.clone(), None)
                };
                let channels_str: String = channels_raw.iter().collect();
                let mut parts: Vec<String> = channels_str
                    .split(|c: char| is_js_space(c) || c == ',')
                    .filter(|p| !p.is_empty())
                    .map(|p| p.to_string())
                    .collect();
                if slash_at < 0 && parts.len() == 4 {
                    alpha_raw = parts.pop();
                }
                if parts.len() != 3 {
                    return None;
                }
                let alpha = parse_paint_alpha_token(alpha_raw.as_deref())?;
                if alpha >= 0.9995 {
                    return None;
                }
                let opaque = if kind.starts_with("rgb") {
                    format!("rgb({}, {}, {})", parts[0], parts[1], parts[2])
                } else {
                    hsl_channels_to_opaque_rgb(&parts)?
                };
                return Some((opaque, alpha));
            }
        }
    }
    // /^#([0-9a-f]{4}|[0-9a-f]{8})$/i
    if chars.first() == Some(&'#') {
        let hex: Vec<char> = chars[1..].to_vec();
        if (hex.len() == 4 || hex.len() == 8) && hex.iter().all(|c| c.is_ascii_hexdigit()) {
            let h: String = hex.iter().collect();
            let (alpha, opaque) = if h.len() == 8 {
                let a = u32::from_str_radix(&h[6..8], 16).unwrap_or(0) as f64 / 255.0;
                (a, format!("#{}", &h[..6]))
            } else {
                let d3 = &h[3..4];
                let a = u32::from_str_radix(&format!("{}{}", d3, d3), 16).unwrap_or(0) as f64
                    / 255.0;
                let hc: Vec<char> = h.chars().collect();
                (
                    a,
                    format!(
                        "#{}{}{}{}{}{}",
                        hc[0], hc[0], hc[1], hc[1], hc[2], hc[2]
                    ),
                )
            };
            if alpha >= 0.9995 {
                return None;
            }
            return Some((opaque, alpha));
        }
    }
    None
}

/// `parseOpacityValue(v)` for string inputs.
pub fn parse_opacity_value(v: &str) -> Option<f64> {
    let s = js_trim(v);
    if s.is_empty() {
        return None;
    }
    if let Some(prefix) = s.strip_suffix('%') {
        let n = js_parse_float_prefix(prefix);
        return if n.is_finite() {
            Some(clamp01(n / 100.0))
        } else {
            None
        };
    }
    let n = js_number_strict(s);
    if n.is_finite() {
        Some(clamp01(n))
    } else {
        None
    }
}

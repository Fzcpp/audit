//! SCX1 (computed extras) and SCR1 (raw custom properties) session-owned side
//! tables behind the default-off `computed-extras` feature (M591).
//!
//! Both buffers are owned by `KernelSession` (`extras_bytes`,
//! `custom_props_bytes`) and rebuilt atomically on every successful
//! `KernelSession::resolve`. Pointers returned by the C ABI point directly
//! into those session-owned `Vec<u8>` allocations (never `Vec::from_raw_parts`
//! over caller pointers, never `thread_local` scratch buffers) and stay valid
//! until the next `register_rules` / `set_tree` / `resolve` / `session_free`
//! call on that handle (or any handle on that session).

use std::collections::HashMap;

use crate::cascade::ComputedEntry;
use crate::contract::U1_AUTO;
use crate::tree::Tree;
use crate::values::{
    evaluate_calc, parse_angle_degrees, parse_color, parse_length, resolve_px_value,
    split_top_level, split_value_tokens, trim_ws, Color, LenUnit, LengthCtx,
};

pub const SCX1_MAGIC: u32 = 0x3158_4353;
pub const SCX1_VERSION: u32 = 1;
pub const SCX1_HEADER_BYTES: usize = 24;
pub const SCX1_STRIDE_U32: usize = 48;
pub const SCX1_ROW_BYTES: usize = SCX1_STRIDE_U32 * 4;
pub const SCX1_FLAGS_KNOWN: u32 = 0x7f;
pub const SCX1_FLAG_TRANSLATE_RAW: u32 = 1 << 0;
pub const SCX1_FLAG_ROTATE_RAW: u32 = 1 << 1;
pub const SCX1_FLAG_SCALE_RAW: u32 = 1 << 2;
pub const SCX1_FLAG_PERSPECTIVE_RAW: u32 = 1 << 3;
pub const SCX1_FLAG_OUTLINE_COLOR_SPECIFIED: u32 = 1 << 4;
pub const SCX1_FLAG_OUTLINE_WIDTH_SPECIFIED: u32 = 1 << 5;
pub const SCX1_FLAG_WORD_SPACING_DECLARED: u32 = 1 << 6;

pub const SCR1_MAGIC: u32 = 0x3152_4353;
pub const SCR1_VERSION: u32 = 1;
pub const SCR1_HEADER_BYTES: usize = 20;
pub const SCR1_STRIDE_U32: usize = 5;
pub const SCR1_ENTRY_BYTES: usize = SCR1_STRIDE_U32 * 4;

/// Frozen cursor keyword table: index 1..=36 maps to `CURSOR_KEYWORDS_V1[id - 1]`.
pub const CURSOR_KEYWORDS_V1: [&str; 36] = [
    "auto",
    "default",
    "none",
    "context-menu",
    "help",
    "pointer",
    "progress",
    "wait",
    "cell",
    "crosshair",
    "text",
    "vertical-text",
    "alias",
    "copy",
    "move",
    "no-drop",
    "not-allowed",
    "e-resize",
    "n-resize",
    "ne-resize",
    "nw-resize",
    "s-resize",
    "se-resize",
    "sw-resize",
    "w-resize",
    "ew-resize",
    "ns-resize",
    "nesw-resize",
    "nwse-resize",
    "col-resize",
    "row-resize",
    "all-scroll",
    "zoom-in",
    "zoom-out",
    "grab",
    "grabbing",
];

const MATH_PROPS: [&str; 10] = [
    "width",
    "height",
    "min-width",
    "max-width",
    "min-height",
    "max-height",
    "left",
    "right",
    "top",
    "bottom",
];

/// 10 math property names in SCX1 words `[32..41]` order (camelCase keys used
/// by consumers, CSS dashed names in parentheses for reference).
pub const SCX1_MATH_PROPERTY_ORDER: [&str; 10] = [
    "width",
    "height",
    "minWidth",
    "maxWidth",
    "minHeight",
    "maxHeight",
    "left",
    "right",
    "top",
    "bottom",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComputedExtrasError {
    TooLarge,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ComputedExtraRow {
    pub words: [u32; SCX1_STRIDE_U32],
    pub cursor_url_prefix: String,
    pub translate_raw: String,
    pub rotate_raw: String,
    pub scale_raw: String,
    pub perspective_raw: String,
    pub math: [String; 10],
}

impl Default for ComputedExtraRow {
    fn default() -> Self {
        Self {
            words: [0; SCX1_STRIDE_U32],
            cursor_url_prefix: String::new(),
            translate_raw: String::new(),
            rotate_raw: String::new(),
            scale_raw: String::new(),
            perspective_raw: String::new(),
            math: Default::default(),
        }
    }
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn align4(value: usize) -> usize {
    (value + 3) & !3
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

fn f32_word(value: f64) -> u32 {
    let v = if value.is_finite() { value } else { 0.0 };
    (v as f32).to_bits()
}

fn color_channel_u8(channel: f64) -> u32 {
    (channel.clamp(0.0, 1.0) * 255.0).round() as u32
}

/// Extract `(urlPrefix, keywordCode)` for `cursor`. `urlPrefix` is empty or a
/// trimmed `url(...)` comma-list ending in `", "`. Invalid keywords fail soft
/// to `'auto'` (`code = 1`) with `rowError = None`.
pub fn parse_cursor(value: &str) -> (String, u32) {
    let trimmed = trim_ws(value);
    if trimmed.is_empty() {
        return (String::new(), 1);
    }
    let parts = split_top_level(trimmed, ',');
    if parts.len() > 1 {
        let last_kw = trim_ws(parts.last().map(|s| s.as_str()).unwrap_or(""));
        let mut prefix = String::new();
        let mut urls_ok = !parts[..parts.len() - 1].is_empty();
        for part in &parts[..parts.len() - 1] {
            let p = trim_ws(part);
            if !is_valid_cursor_url(p) {
                urls_ok = false;
                break;
            }
            if !prefix.is_empty() {
                prefix.push_str(", ");
            }
            prefix.push_str(p);
        }
        if urls_ok {
            prefix.push_str(", ");
            let code = cursor_keyword_code(last_kw).unwrap_or(1);
            return (prefix, code);
        }
        return (String::new(), 1);
    }

    let tokens = split_value_tokens(trimmed);
    if tokens.len() > 1 {
        let mut prefix = String::new();
        let mut urls_ok = true;
        for t in &tokens[..tokens.len() - 1] {
            if !is_valid_cursor_url(t) {
                urls_ok = false;
                break;
            }
            if !prefix.is_empty() {
                prefix.push_str(", ");
            }
            prefix.push_str(t);
        }
        let last = &tokens[tokens.len() - 1];
        if urls_ok {
            if let Some(code) = cursor_keyword_code(last) {
                prefix.push_str(", ");
                return (prefix, code);
            }
        }
        return (String::new(), 1);
    }

    let code = cursor_keyword_code(trimmed).unwrap_or(1);
    (String::new(), code)
}

fn is_valid_cursor_url(token: &str) -> bool {
    let s = trim_ws(token);
    if !s.to_ascii_lowercase().starts_with("url(") || !s.ends_with(')') {
        return false;
    }
    let inner = trim_ws(&s[4..s.len() - 1]);
    !inner.is_empty()
}

fn cursor_keyword_code(keyword: &str) -> Option<u32> {
    let low = trim_ws(keyword).to_lowercase();
    CURSOR_KEYWORDS_V1
        .iter()
        .position(|k| *k == low)
        .map(|idx| (idx + 1) as u32)
}

fn direction_code(effective: &std::collections::BTreeMap<String, String>) -> u32 {
    match effective.get("direction").map(|s| trim_ws(s).to_lowercase()) {
        Some(ref v) if v == "rtl" => 2,
        _ => 0,
    }
}

fn writing_mode_code(effective: &std::collections::BTreeMap<String, String>) -> u32 {
    match effective.get("writing-mode").map(|s| trim_ws(s).to_lowercase()) {
        Some(ref v) if v == "vertical-rl" => 2,
        Some(ref v) if v == "vertical-lr" => 3,
        Some(ref v) if v == "sideways-rl" => 4,
        Some(ref v) if v == "sideways-lr" => 5,
        _ => 0,
    }
}

fn word_spacing_parts(
    effective: &std::collections::BTreeMap<String, String>,
    ctx: &LengthCtx,
) -> (u32, f64) {
    let Some(raw) = effective.get("word-spacing") else {
        return (0, 0.0);
    };
    let trimmed = trim_ws(raw);
    if trimmed.eq_ignore_ascii_case("normal") || trimmed.is_empty() {
        return (0, 0.0);
    }
    if let Some(len) = parse_length(trimmed) {
        if len.unit == LenUnit::Percent {
            let v = resolve_px_value(trimmed, &ctx.clone().with_percent_base(100.0)).unwrap_or(len.value);
            return (2, v);
        }
        if let Some(px) = resolve_length_px(&len, ctx) {
            return (1, px);
        }
    }
    (0, 0.0)
}

fn resolve_length_px(len: &crate::values::Length, ctx: &LengthCtx) -> Option<f64> {
    crate::values::resolve_length(len, ctx)
}

const OUTLINE_STYLE_KEYWORDS: [&str; 11] = [
    "none", "hidden", "solid", "dashed", "dotted", "double", "groove", "ridge", "inset", "outset",
    "auto",
];

fn outline_shorthand_from_tokens(tokens: &[String], current: Color) -> Option<(String, String, String, bool, bool)> {
    if tokens.is_empty() || tokens.len() > 3 {
        return None;
    }
    let mut width = "medium".to_string();
    let mut style = "none".to_string();
    let mut color = "currentcolor".to_string();
    let (mut has_w, mut has_s, mut has_c) = (false, false, false);
    for tok in tokens {
        let low = tok.to_lowercase();
        if OUTLINE_STYLE_KEYWORDS.contains(&low.as_str()) {
            if has_s {
                return None;
            }
            style = tok.clone();
            has_s = true;
            continue;
        }
        if matches!(low.as_str(), "thin" | "medium" | "thick") {
            if has_w {
                return None;
            }
            width = tok.clone();
            has_w = true;
            continue;
        }
        if let Some(len) = parse_length(tok) {
            if matches!(len.unit, LenUnit::Px | LenUnit::Em | LenUnit::Rem | LenUnit::Ch | LenUnit::Vw | LenUnit::Vh | LenUnit::Calc) {
                if has_w {
                    return None;
                }
                width = tok.clone();
                has_w = true;
                continue;
            }
        }
        if low == "currentcolor" || parse_color(tok, Some(current)).is_some() {
            if has_c {
                return None;
            }
            color = tok.clone();
            has_c = true;
            continue;
        }
        return None;
    }
    Some((width, style, color, has_w, has_c))
}

/// Resolve outline longhands for SCX1 WITHOUT touching `effective` (keeps v2
/// word 126 / rev3 `extras_rev2` emission byte-identical). Returns
/// `(width_px, offset_px, r, g, b, a, color_mode, color_specified, width_specified)`.
#[allow(clippy::type_complexity)]
fn outline_values(
    effective: &std::collections::BTreeMap<String, String>,
    text_color: Color,
    ctx: &LengthCtx,
) -> (f64, f64, u32, u32, u32, u32, u32, bool, bool) {
    let mut width_str = effective.get("outline-width").cloned();
    let mut color_str = effective.get("outline-color").cloned();
    let mut color_specified = color_str.is_some();
    let mut width_specified = width_str.is_some();

    if let Some(raw) = effective.get("outline") {
        let tokens = split_value_tokens(trim_ws(raw));
        if let Some((w, _s, c, hw, hc)) = outline_shorthand_from_tokens(&tokens, text_color) {
            if width_str.is_none() {
                width_str = Some(w);
            }
            if color_str.is_none() {
                color_str = Some(c);
            }
            if hc {
                color_specified = true;
            }
            if hw {
                width_specified = true;
            }
        }
    }

    let width_px = match width_str.as_deref().map(|s| trim_ws(s).to_lowercase()) {
        Some(ref s) if s == "thin" => 1.0,
        Some(ref s) if s == "medium" || s.is_empty() => 3.0,
        Some(ref s) if s == "thick" => 5.0,
        Some(ref s) => {
            if let Some(len) = parse_length(s) {
                if matches!(len.unit, LenUnit::Auto | LenUnit::None) {
                    3.0
                } else {
                    resolve_length_px(&len, ctx).unwrap_or(3.0).max(0.0)
                }
            } else {
                3.0
            }
        }
        None => 3.0,
    };

    let offset_px = effective
        .get("outline-offset")
        .and_then(|raw| resolve_px_value(raw, ctx))
        .filter(|v| v.is_finite())
        .unwrap_or(0.0);

    let (r, g, b, a, mode) = match color_str.as_deref().map(|s| trim_ws(s).to_lowercase()) {
        None => (0, 0, 0, 0, 1u32),
        Some(ref s) if s == "currentcolor" || s == "invert" || s == "auto" => (0, 0, 0, 0, 1u32),
        Some(ref s) => match parse_color(s, Some(text_color)) {
            Some(c) => (
                color_channel_u8(c.r),
                color_channel_u8(c.g),
                color_channel_u8(c.b),
                color_channel_u8(c.a),
                0u32,
            ),
            None => (0, 0, 0, 0, 1u32),
        },
    };

    (width_px, offset_px, r, g, b, a, mode, color_specified, width_specified)
}

fn is_math_prefix(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    for name in ["calc", "min", "max", "clamp"] {
        if bytes.len() > name.len()
            && bytes[..name.len()].eq_ignore_ascii_case(name.as_bytes())
        {
            let mut i = name.len();
            while i < bytes.len() && (bytes[i] as char).is_whitespace() {
                i += 1;
            }
            if i < bytes.len() && bytes[i] == b'(' {
                return true;
            }
        }
    }
    false
}

fn valid_math_length_expression(raw: &str, ctx: &LengthCtx) -> Option<String> {
    let trimmed = trim_ws(raw);
    if !is_math_prefix(trimmed) {
        return None;
    }
    let len = parse_length(trimmed)?;
    if len.unit != LenUnit::Calc {
        return None;
    }
    let res = evaluate_calc(trimmed, ctx)?;
    if res.is_length && res.value.is_finite() {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// Original margin px before cascade `calc_lengths` px fold, plus auto mask
/// bits `[top, right, bottom, left]`.
fn original_margins(
    effective: &std::collections::BTreeMap<String, String>,
    ctx: &LengthCtx,
) -> ([f64; 4], u32) {
    let props = ["margin-top", "margin-right", "margin-bottom", "margin-left"];
    let mut px = [0.0f64; 4];
    let mut mask = 0u32;
    for (i, prop) in props.iter().enumerate() {
        let raw = effective.get(*prop).map(|s| s.as_str()).unwrap_or("0");
        if trim_ws(raw).eq_ignore_ascii_case("auto") {
            mask |= 1 << i;
            px[i] = 0.0;
        } else if let Some(v) = resolve_px_value(raw, ctx) {
            px[i] = if v.is_finite() { v } else { 0.0 };
        }
    }
    (px, mask)
}

fn build_translate(
    effective: &std::collections::BTreeMap<String, String>,
    ctx: &LengthCtx,
) -> (u32, f64, f64, f64, String) {
    let Some(raw) = effective.get("translate").map(|s| trim_ws(s)) else {
        return (0, 0.0, 0.0, 0.0, String::new());
    };
    if raw.eq_ignore_ascii_case("none") || raw.is_empty() {
        return (0, 0.0, 0.0, 0.0, String::new());
    }
    let tokens = split_value_tokens(raw);
    if tokens.is_empty() || tokens.len() > 3 {
        return (0, 0.0, 0.0, 0.0, String::new());
    }
    let mut vals = [0.0f64; 3];
    let mut all_simple_px = true;
    for (i, tok) in tokens.iter().enumerate() {
        if i == 2 && trim_ws(tok).eq_ignore_ascii_case("auto") {
            all_simple_px = false;
            break;
        }
        let Some(len) = parse_length(tok) else {
            return (0, 0.0, 0.0, 0.0, String::new());
        };
        if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
            return (0, 0.0, 0.0, 0.0, String::new());
        }
        match resolve_length_px(&len, &ctx.clone().with_percent_base(0.0)) {
            Some(v) if v.is_finite() => vals[i] = v,
            _ => return (0, 0.0, 0.0, 0.0, String::new()),
        }
        if len.unit != LenUnit::Px || len.unit == LenUnit::Percent {
            all_simple_px = false;
        }
        if len.unit == LenUnit::Percent {
            all_simple_px = false;
        }
    }
    // Percentages stay raw strings (computed CSS percentage translate preserves %).
    let has_pct_or_math = tokens.iter().any(|t| {
        t.contains('%') || is_math_prefix(trim_ws(t))
    });
    if has_pct_or_math {
        let canonical = tokens
            .iter()
            .map(|t| trim_ws(t).to_string())
            .collect::<Vec<_>>()
            .join(" ");
        return (0, vals[0], vals[1], vals[2], canonical);
    }
    if all_simple_px || tokens.len() <= 3 {
        let kind = if tokens.len() >= 3 { 2 } else { 1 };
        return (kind, vals[0], vals[1], vals[2], String::new());
    }
    (0, 0.0, 0.0, 0.0, String::new())
}

fn build_rotate(
    effective: &std::collections::BTreeMap<String, String>,
) -> (u32, f64, String) {
    let Some(raw) = effective.get("rotate").map(|s| trim_ws(s)) else {
        return (0, 0.0, String::new());
    };
    if raw.eq_ignore_ascii_case("none") || raw.is_empty() {
        return (0, 0.0, String::new());
    }
    if let Some(deg) = parse_angle_degrees(raw) {
        if deg.is_finite() {
            return (1, deg, String::new());
        }
    }
    // Axis-angle or CSS math angle: carry verbatim string with raw flag.
    (0, 0.0, raw.to_string())
}

fn is_number_or_math_token(tok: &str) -> Option<f64> {
    let s = trim_ws(tok);
    if s.is_empty() {
        return None;
    }
    if let Ok(v) = s.parse::<f64>() {
        if v.is_finite() {
            return Some(v);
        }
        return None;
    }
    if is_math_prefix(s) {
        let res = evaluate_calc(s, &LengthCtx::new(16.0, 16.0, 1000.0, 1000.0).with_percent_base(100.0))?;
        if !res.is_length && res.value.is_finite() {
            return Some(res.value);
        }
    }
    None
}

fn build_scale(
    effective: &std::collections::BTreeMap<String, String>,
) -> (u32, f64, f64, f64, String) {
    let Some(raw) = effective.get("scale").map(|s| trim_ws(s)) else {
        return (0, 1.0, 1.0, 1.0, String::new());
    };
    if raw.eq_ignore_ascii_case("none") || raw.is_empty() {
        return (0, 1.0, 1.0, 1.0, String::new());
    }
    let tokens = split_value_tokens(raw);
    if tokens.is_empty() || tokens.len() > 3 {
        return (0, 1.0, 1.0, 1.0, String::new());
    }
    let mut nums = [1.0f64, 1.0, 1.0];
    for (i, tok) in tokens.iter().enumerate() {
        if trim_ws(tok).contains('%') || is_math_prefix(trim_ws(tok)) {
            let canonical = tokens
                .iter()
                .map(|t| trim_ws(t).to_string())
                .collect::<Vec<_>>()
                .join(" ");
            return (0, 1.0, 1.0, 1.0, canonical);
        }
        match is_number_or_math_token(tok) {
            Some(v) => nums[i] = v,
            None => return (0, 1.0, 1.0, 1.0, String::new()),
        }
    }
    (tokens.len() as u32, nums[0], nums[1], nums[2], String::new())
}

fn build_perspective(
    effective: &std::collections::BTreeMap<String, String>,
    ctx: &LengthCtx,
) -> (u32, f64, String) {
    let Some(raw) = effective.get("perspective").map(|s| trim_ws(s)) else {
        return (0, 0.0, String::new());
    };
    if raw.eq_ignore_ascii_case("none") || raw.is_empty() {
        return (0, 0.0, String::new());
    }
    if let Some(len) = parse_length(raw) {
        if len.unit == LenUnit::Px {
            if len.value > 0.0 && len.value.is_finite() {
                return (1, len.value, String::new());
            }
            return (0, 0.0, String::new());
        }
        if len.unit != LenUnit::Auto && len.unit != LenUnit::None {
            if let Some(px) = resolve_length_px(&len, ctx) {
                if px > 0.0 && px.is_finite() {
                    if len.unit == LenUnit::Calc {
                        return (0, px, raw.to_string());
                    }
                    return (1, px, String::new());
                }
            }
            return (0, 0.0, String::new());
        }
    }
    (0, 0.0, String::new())
}

/// Build a single 48-word SCX1 row from a resolved post-var cascade entry.
pub(crate) fn build_computed_extra_row(entry: &ComputedEntry, tree: &Tree) -> ComputedExtraRow {
    let ctx = LengthCtx::new(entry.font_size, entry.root_font_size_for_children, tree.viewport_w, tree.viewport_h)
        .with_percent_base(tree.viewport_w)
        .with_safe_area(tree.safe_area);
    let mut out = ComputedExtraRow::default();
    let w = &mut out.words;

    let (cursor_prefix, cursor_code) = entry
        .effective
        .get("cursor")
        .map(|s| parse_cursor(s))
        .unwrap_or_else(|| (String::new(), 1));
    w[1] = cursor_code;
    out.cursor_url_prefix = cursor_prefix;

    w[3] = direction_code(&entry.effective);
    w[4] = writing_mode_code(&entry.effective);
    let (ws_kind, ws_val) = word_spacing_parts(&entry.effective, &ctx);
    w[5] = ws_kind;
    w[6] = f32_word(if ws_kind == 0 { 0.0 } else { ws_val });

    let (ow, oo, r, g, b, a, omode, ospec_c, ospec_w) =
        outline_values(&entry.effective, entry.color, &ctx);
    w[7] = f32_word(ow);
    w[8] = f32_word(oo);
    w[9] = r;
    w[10] = g;
    w[11] = b;
    w[12] = a;
    w[13] = omode;

    let mut flags = 0u32;
    if entry.word_spacing_declared {
        flags |= SCX1_FLAG_WORD_SPACING_DECLARED;
    }
    if ospec_c {
        flags |= SCX1_FLAG_OUTLINE_COLOR_SPECIFIED;
    }
    if ospec_w {
        flags |= SCX1_FLAG_OUTLINE_WIDTH_SPECIFIED;
    }

    let (tkind, tx, ty, tz, traw) = build_translate(&entry.effective, &ctx);
    w[14] = tkind;
    w[15] = f32_word(tx);
    w[16] = f32_word(ty);
    w[17] = f32_word(tz);
    w[18] = 0;
    if !traw.is_empty() {
        flags |= SCX1_FLAG_TRANSLATE_RAW;
        out.translate_raw = traw;
    }

    let (rkind, rdeg, rraw) = build_rotate(&entry.effective);
    w[20] = rkind;
    w[21] = f32_word(rdeg);
    w[22] = 0;
    if !rraw.is_empty() {
        flags |= SCX1_FLAG_ROTATE_RAW;
        out.rotate_raw = rraw;
    }

    let (skind, sx, sy, sz, sraw) = build_scale(&entry.effective);
    w[24] = skind;
    w[25] = f32_word(sx);
    w[26] = f32_word(sy);
    w[28] = f32_word(sz);
    if !sraw.is_empty() {
        flags |= SCX1_FLAG_SCALE_RAW;
        out.scale_raw = sraw;
    }

    let (pkind, ppx, praw) = build_perspective(&entry.effective, &ctx);
    w[29] = pkind;
    w[30] = f32_word(ppx);
    if !praw.is_empty() {
        flags |= SCX1_FLAG_PERSPECTIVE_RAW;
        out.perspective_raw = praw;
    }

    for (i, prop) in MATH_PROPS.iter().enumerate() {
        if let Some(raw) = entry.effective.get(*prop) {
            if let Some(expr) = valid_math_length_expression(raw, &ctx) {
                out.math[i] = expr;
            }
        }
    }

    let (orig_px, auto_mask) = original_margins(&entry.effective, &ctx);
    w[42] = f32_word(orig_px[0]);
    w[43] = f32_word(orig_px[1]);
    w[44] = f32_word(orig_px[2]);
    w[45] = f32_word(orig_px[3]);
    w[46] = auto_mask & 0xf;
    w[47] = 0;
    w[0] = flags;
    out
}

pub fn default_computed_extra_row() -> ComputedExtraRow {
    let mut row = ComputedExtraRow::default();
    row.words[1] = 1; // cursorCode default 'auto'
    row.words[7] = 3.0f32.to_bits();
    row.words[25] = 1.0f32.to_bits();
    row.words[26] = 1.0f32.to_bits();
    row.words[28] = 1.0f32.to_bits();
    row
}

/// Build per-node SCX1 rows aligned with `out.records` / tree `node_index`.
/// Nodes with `entry == None` or `errors[node_index] != 0` get a default row.
pub(crate) fn build_computed_extra_rows(
    tree: &Tree,
    entries: &[Option<ComputedEntry>],
    errors: &[u32],
) -> Vec<ComputedExtraRow> {
    let node_count = tree.nodes.len();
    let mut rows = Vec::with_capacity(node_count);
    for i in 0..node_count {
        match entries.get(i).and_then(|e| e.as_ref()) {
            Some(entry) if errors.get(i).copied().unwrap_or(0) == 0 => {
                rows.push(build_computed_extra_row(entry, tree));
            }
            _ => rows.push(default_computed_extra_row()),
        }
    }
    rows
}

pub fn encode_scx1_table(rows: &[ComputedExtraRow]) -> Result<Vec<u8>, ComputedExtrasError> {
    let node_count = u32::try_from(rows.len()).map_err(|_| ComputedExtrasError::TooLarge)?;
    let mut pool: Vec<String> = Vec::new();
    let mut index: HashMap<String, u32> = HashMap::new();
    let mut encoded_rows: Vec<[u32; SCX1_STRIDE_U32]> = Vec::with_capacity(rows.len());
    for row in rows {
        let mut w = row.words;
        w[0] &= SCX1_FLAGS_KNOWN;
        w[18] = 0;
        w[22] = 0;
        w[47] = 0;
        if w[14] > 2 {
            w[14] = 0;
        }
        if w[20] > 1 {
            w[20] = 0;
        }
        if w[24] > 3 {
            w[24] = 0;
        }
        if w[29] > 1 {
            w[29] = 0;
        }
        if w[5] > 2 {
            w[5] = 0;
        }
        if w[13] > 1 {
            w[13] = 1;
        }
        for c in 0..4 {
            if w[9 + c] > 255 {
                w[9 + c] = 255;
            }
        }
        w[2] = intern_string(&mut pool, &mut index, &row.cursor_url_prefix);
        w[19] = intern_string(&mut pool, &mut index, &row.translate_raw);
        w[23] = intern_string(&mut pool, &mut index, &row.rotate_raw);
        w[27] = intern_string(&mut pool, &mut index, &row.scale_raw);
        w[31] = intern_string(&mut pool, &mut index, &row.perspective_raw);
        for (i, expr) in row.math.iter().enumerate() {
            w[32 + i] = intern_string(&mut pool, &mut index, expr);
        }
        encoded_rows.push(w);
    }

    let string_count = u32::try_from(pool.len()).map_err(|_| ComputedExtrasError::TooLarge)?;
    let mut pool_bytes: u64 = 0;
    for s in &pool {
        pool_bytes += 4 + s.len() as u64;
    }
    let pool_bytes_u32 = u32::try_from(pool_bytes).map_err(|_| ComputedExtrasError::TooLarge)?;
    let pool_bytes_usize = pool_bytes as usize;
    let rows_offset = SCX1_HEADER_BYTES
        .checked_add(align4(pool_bytes_usize))
        .ok_or(ComputedExtrasError::TooLarge)?;
    let total = rows_offset
        .checked_add(rows.len().checked_mul(SCX1_ROW_BYTES).ok_or(ComputedExtrasError::TooLarge)?)
        .ok_or(ComputedExtrasError::TooLarge)?;
    let mut out = Vec::with_capacity(total);
    push_u32(&mut out, SCX1_MAGIC);
    push_u32(&mut out, SCX1_VERSION);
    push_u32(&mut out, node_count);
    push_u32(&mut out, string_count);
    push_u32(&mut out, pool_bytes_u32);
    push_u32(&mut out, 0);
    for s in &pool {
        push_u32(&mut out, u32::try_from(s.len()).map_err(|_| ComputedExtrasError::TooLarge)?);
        out.extend_from_slice(s.as_bytes());
    }
    while out.len() < rows_offset {
        out.push(0);
    }
    for row in &encoded_rows {
        for word in row {
            push_u32(&mut out, *word);
        }
    }
    Ok(out)
}

pub fn encode_scr1_table(
    rows: &[(u32, std::collections::BTreeMap<String, String>)],
) -> Result<(Vec<u8>, u32), ComputedExtrasError> {
    let mut pool: Vec<String> = Vec::new();
    let mut index: HashMap<String, u32> = HashMap::new();
    let mut records: Vec<[u32; SCR1_STRIDE_U32]> = Vec::new();
    for (row_index, raw_custom) in rows {
        for (name, value) in raw_custom {
            if !name.starts_with("--") || name.len() < 3 {
                continue;
            }
            let name_id = intern_string(&mut pool, &mut index, name);
            let value_id = intern_string(&mut pool, &mut index, value);
            records.push([*row_index, name_id, value_id, 0, 0]);
        }
    }
    let entry_count = u32::try_from(records.len()).map_err(|_| ComputedExtrasError::TooLarge)?;
    let string_count = u32::try_from(pool.len()).map_err(|_| ComputedExtrasError::TooLarge)?;
    let mut pool_bytes: u64 = 0;
    for s in &pool {
        pool_bytes += 4 + s.len() as u64;
    }
    let pool_bytes_u32 = u32::try_from(pool_bytes).map_err(|_| ComputedExtrasError::TooLarge)?;
    let pool_offset = SCR1_HEADER_BYTES
        .checked_add(records.len().checked_mul(SCR1_ENTRY_BYTES).ok_or(ComputedExtrasError::TooLarge)?)
        .ok_or(ComputedExtrasError::TooLarge)?;
    let total = pool_offset
        .checked_add(pool_bytes as usize)
        .ok_or(ComputedExtrasError::TooLarge)?;
    let mut out = Vec::with_capacity(total);
    push_u32(&mut out, SCR1_MAGIC);
    push_u32(&mut out, SCR1_VERSION);
    push_u32(&mut out, entry_count);
    push_u32(&mut out, string_count);
    push_u32(&mut out, pool_bytes_u32);
    for rec in &records {
        for word in rec {
            push_u32(&mut out, *word);
        }
    }
    for s in &pool {
        push_u32(&mut out, u32::try_from(s.len()).map_err(|_| ComputedExtrasError::TooLarge)?);
        out.extend_from_slice(s.as_bytes());
    }
    Ok((out, entry_count))
}

// ---------------------------------------------------------------------------
// Strict decoders (test verification + consumers)
// ---------------------------------------------------------------------------

fn read_u32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn decode_pool<'a>(
    bytes: &'a [u8],
    start: usize,
    string_count: usize,
    pool_bytes: usize,
) -> Result<(Vec<String>, usize), &'static str> {
    let pool_end = start.checked_add(pool_bytes).ok_or("pool overflow")?;
    if pool_end > bytes.len() {
        return Err("pool out of bounds");
    }
    let mut strings = Vec::with_capacity(string_count);
    let mut offset = start;
    for _ in 0..string_count {
        if offset + 4 > pool_end {
            return Err("string header past pool end");
        }
        let len = read_u32(bytes, offset) as usize;
        offset += 4;
        let end = offset.checked_add(len).ok_or("string overflow")?;
        if end > pool_end {
            return Err("string past pool end");
        }
        let text = std::str::from_utf8(&bytes[offset..end]).map_err(|_| "invalid utf-8")?;
        strings.push(text.to_string());
        offset = end;
    }
    if offset != pool_end {
        return Err("pool byte length mismatch");
    }
    Ok((strings, pool_end))
}

fn string_at<'a>(strings: &'a [String], id: u32) -> Result<&'a str, &'static str> {
    if id == 0 {
        return Ok("");
    }
    strings
        .get((id - 1) as usize)
        .map(|s| s.as_str())
        .ok_or("string id out of range")
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedScx1Table {
    pub node_count: usize,
    pub string_count: usize,
    pub pool_bytes: usize,
    pub rows: Vec<[u32; SCX1_STRIDE_U32]>,
}

pub fn decode_scx1_table(bytes: &[u8]) -> Result<DecodedScx1Table, &'static str> {
    if bytes.len() < SCX1_HEADER_BYTES {
        return Err("truncated header");
    }
    if read_u32(bytes, 0) != SCX1_MAGIC {
        return Err("bad magic");
    }
    if read_u32(bytes, 4) != SCX1_VERSION {
        return Err("bad version");
    }
    let node_count = read_u32(bytes, 8) as usize;
    let string_count = read_u32(bytes, 12) as usize;
    let pool_bytes = read_u32(bytes, 16) as usize;
    if read_u32(bytes, 20) != 0 {
        return Err("nonzero header flags");
    }
    let (strings, pool_end) = decode_pool(bytes, SCX1_HEADER_BYTES, string_count, pool_bytes)?;
    let rows_offset = SCX1_HEADER_BYTES + align4(pool_bytes);
    if pool_end > rows_offset || rows_offset > bytes.len() {
        return Err("bad rows offset");
    }
    for b in &bytes[pool_end..rows_offset] {
        if *b != 0 {
            return Err("nonzero pool padding");
        }
    }
    let expected_len = rows_offset
        .checked_add(node_count.checked_mul(SCX1_ROW_BYTES).ok_or("row bytes overflow")?)
        .ok_or("total overflow")?;
    if bytes.len() != expected_len {
        return Err("total length mismatch");
    }
    let mut rows = Vec::with_capacity(node_count);
    let mut offset = rows_offset;
    for _ in 0..node_count {
        let mut row = [0u32; SCX1_STRIDE_U32];
        for w in row.iter_mut() {
            *w = read_u32(bytes, offset);
            offset += 4;
        }
        if row[0] & !SCX1_FLAGS_KNOWN != 0 {
            return Err("unknown row flag bits");
        }
        if row[1] > 36 || row[3] > 2 || row[4] > 5 || row[5] > 2 || row[13] > 1 {
            return Err("enum out of range");
        }
        if row[14] > 2 || row[20] > 1 || row[24] > 3 || row[29] > 1 {
            return Err("transform kind out of range");
        }
        for c in 0..4 {
            if row[9 + c] > 255 {
                return Err("color channel out of range");
            }
        }
        for idx in [2usize, 19, 23, 27, 31] {
            let s = string_at(&strings, row[idx])?;
            if idx == 2 && !s.is_empty() && !s.ends_with(", ") {
                return Err("cursor url prefix must end with ', '");
            }
        }
        for i in 0..10 {
            string_at(&strings, row[32 + i])?;
        }
        if row[18] != 0 || row[22] != 0 || row[47] != 0 || row[46] & !0xf != 0 {
            return Err("reserved word nonzero");
        }
        for idx in [6usize, 7, 8, 15, 16, 17, 21, 25, 26, 28, 30, 42, 43, 44, 45] {
            if !f32::from_bits(row[idx]).is_finite() {
                return Err("non-finite f32 slot");
            }
        }
        rows.push(row);
    }
    Ok(DecodedScx1Table {
        node_count,
        string_count,
        pool_bytes,
        rows,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedScr1Entry {
    pub row_index: u32,
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedScr1Table {
    pub entry_count: usize,
    pub string_count: usize,
    pub pool_bytes: usize,
    pub entries: Vec<DecodedScr1Entry>,
}

pub fn decode_scr1_table(bytes: &[u8], expected_node_count: usize) -> Result<DecodedScr1Table, &'static str> {
    if bytes.len() < SCR1_HEADER_BYTES {
        return Err("truncated header");
    }
    if read_u32(bytes, 0) != SCR1_MAGIC {
        return Err("bad magic");
    }
    if read_u32(bytes, 4) != SCR1_VERSION {
        return Err("bad version");
    }
    let entry_count = read_u32(bytes, 8) as usize;
    let string_count = read_u32(bytes, 12) as usize;
    let pool_bytes = read_u32(bytes, 16) as usize;
    let pool_offset = SCR1_HEADER_BYTES
        .checked_add(entry_count.checked_mul(SCR1_ENTRY_BYTES).ok_or("entries overflow")?)
        .ok_or("pool offset overflow")?;
    let expected_len = pool_offset.checked_add(pool_bytes).ok_or("total overflow")?;
    if bytes.len() != expected_len {
        return Err("total length mismatch");
    }
    let (strings, pool_end) = decode_pool(bytes, pool_offset, string_count, pool_bytes)?;
    if pool_end != bytes.len() {
        return Err("pool end mismatch");
    }
    let mut entries = Vec::with_capacity(entry_count);
    let mut prev_row: Option<u32> = None;
    for i in 0..entry_count {
        let base = SCR1_HEADER_BYTES + i * SCR1_ENTRY_BYTES;
        let row_index = read_u32(bytes, base);
        let name_id = read_u32(bytes, base + 4);
        let value_id = read_u32(bytes, base + 8);
        let flags = read_u32(bytes, base + 12);
        let reserved = read_u32(bytes, base + 16);
        if flags != 0 || reserved != 0 {
            return Err("entry flags/reserved nonzero");
        }
        if row_index as usize >= expected_node_count {
            return Err("row index out of range");
        }
        if let Some(prev) = prev_row {
            if row_index < prev {
                return Err("row index not non-decreasing");
            }
        }
        prev_row = Some(row_index);
        if name_id == 0 || name_id as usize > string_count {
            return Err("bad name string id");
        }
        let name = string_at(&strings, name_id)?;
        if !name.starts_with("--") || name.len() < 3 {
            return Err("invalid custom property name");
        }
        if value_id as usize > string_count {
            return Err("value string id out of range");
        }
        let value = string_at(&strings, value_id)?;
        entries.push(DecodedScr1Entry {
            row_index,
            name: name.to_string(),
            value: value.to_string(),
        });
    }
    Ok(DecodedScr1Table {
        entry_count,
        string_count,
        pool_bytes,
        entries,
    })
}

/// Reference helper for U1 margin unit tag (7 = auto keyword in StyleRecord v2).
#[allow(dead_code)]
pub fn margin_v2_unit_is_auto(unit_word: u32) -> bool {
    unit_word == U1_AUTO
}

//! CSS grid track / line / auto-flow parsing (M236).
//!
//! Port of the JS resolver semantics in `src/air-style/values.mjs`:
//! `parseGridTrackList` + `tokenizeGridTemplate` + `parseSingleTrack` +
//! `parseGridTrackTokens`, `normalizeGridLine`, `parseGridAutoFlow`,
//! `expandGridLineShorthand`, `expandGridArea`, `expandGridTemplate`.
//! Values the JS resolver drops fall back identically (template -> `[]`,
//! auto -> `[auto]`, lines -> `auto`, auto-flow -> `row`) so the kernel never
//! diverges silently; the cascade filters invalid grid declarations the same
//! way `isValidSideTableValue` / `isValidSideTableShorthand` do.

use crate::values::{
    check_math_expression_valid, check_math_provably_negative, parse_length, split_top_level,
    trim_ws, LenUnit,
};

#[derive(Debug, Clone, PartialEq)]
pub enum RepeatCount {
    Integer(u32),
    AutoFill,
    AutoFit,
}

#[derive(Debug, Clone, PartialEq)]
pub enum GridTrack {
    Auto,
    MinContent,
    MaxContent,
    /// Length track (`unit == LenUnit::Calc` carries `expression`).
    Length {
        value: f64,
        unit: LenUnit,
        expression: String,
    },
    Fr(f64),
    MinMax {
        min: Box<GridTrack>,
        max: Box<GridTrack>,
    },
    FitContent {
        value: Box<GridTrack>,
    },
    Repeat {
        count: RepeatCount,
        tracks: Vec<GridTrack>,
    },
    LineNames {
        names: Vec<String>,
    },
}

const GRID_RESERVED_IDENTS: [&str; 7] = [
    "none",
    "inherit",
    "initial",
    "unset",
    "revert",
    "revert-layer",
    "default",
];

/// JS `GRID_IDENT_RE = /^-?[A-Za-z_][A-Za-z0-9_-]*$/`.
pub fn is_grid_ident(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut i = 0usize;
    if bytes[i] == b'-' {
        i += 1;
        if i >= bytes.len() {
            return false;
        }
    }
    let first = bytes[i];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    i += 1;
    while i < bytes.len() {
        let b = bytes[i];
        if !(b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            return false;
        }
        i += 1;
    }
    true
}

/// JS `isValidGridLineName`.
pub fn is_valid_grid_line_name(name: &str) -> bool {
    if !is_grid_ident(name) {
        return false;
    }
    let low = name.to_ascii_lowercase();
    if low == "auto" || low == "span" {
        return false;
    }
    !GRID_RESERVED_IDENTS.contains(&low.as_str())
}

fn is_grid_custom_ident(normalized: &str) -> bool {
    let low = normalized.to_ascii_lowercase();
    if low == "auto" || low == "span" || GRID_RESERVED_IDENTS.contains(&low.as_str()) {
        return false;
    }
    is_grid_ident(normalized)
}

fn is_integer_token(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut i = 0usize;
    if bytes[i] == b'+' || bytes[i] == b'-' {
        i += 1;
    }
    if i >= bytes.len() {
        return false;
    }
    bytes[i..].iter().all(|b| b.is_ascii_digit())
}

/// JS `splitFunctionToken`: `name(inner)` with name matching
/// `^[a-zA-Z][a-zA-Z0-9-]*$` and balanced parentheses ending at the last
/// character (quotes respected). Returns the raw name and raw inner text.
fn split_function_token(token: &str) -> Option<(String, String)> {
    let open = token.find('(')?;
    if open == 0 || !token.ends_with(')') {
        return None;
    }
    let name = &token[..open];
    let mut chars = name.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    let body: Vec<char> = token[open..].chars().collect();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut i = 0usize;
    while i < body.len() {
        let ch = body[i];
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
            if depth < 0 {
                return None;
            }
            if depth == 0 && i != body.len() - 1 {
                return None;
            }
        }
        i += 1;
    }
    if depth != 0 || quote.is_some() {
        return None;
    }
    let inner: String = body[1..body.len() - 1].iter().collect();
    Some((name.to_string(), inner))
}

/// JS `tokenizeGridTemplate`.
fn tokenize_grid_template(text: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut tokens: Vec<String> = Vec::new();
    let mut pos = 0usize;
    while pos < n {
        while pos < n && chars[pos].is_whitespace() {
            pos += 1;
        }
        if pos >= n {
            break;
        }
        let ch = chars[pos];
        if ch == '[' {
            let mut end: Option<usize> = None;
            for (j, &c) in chars.iter().enumerate().skip(pos + 1) {
                if c == ']' {
                    end = Some(j);
                    break;
                }
            }
            let end = end?;
            let inner: String = chars[pos + 1..end].iter().collect();
            let inner = trim_ws(&inner);
            if !inner.is_empty() {
                let names: Vec<&str> = inner.split_whitespace().collect();
                for name in &names {
                    if !is_valid_grid_line_name(name) {
                        return None;
                    }
                }
                tokens.push(format!("[{}]", names.join(" ")));
            } else {
                tokens.push("[]".to_string());
            }
            pos = end + 1;
            continue;
        }
        if ch == ']' || ch == ',' || ch == '/' {
            return None;
        }
        let start = pos;
        let mut paren = 0i32;
        let mut quote: Option<char> = None;
        while pos < n {
            let c = chars[pos];
            if let Some(q) = quote {
                if c == '\\' {
                    pos += 2;
                    continue;
                }
                if c == q {
                    quote = None;
                }
                pos += 1;
                continue;
            }
            if c == '"' || c == '\'' {
                quote = Some(c);
                pos += 1;
                continue;
            }
            if c == '(' {
                paren += 1;
                pos += 1;
                continue;
            }
            if c == ')' {
                if paren == 0 {
                    return None;
                }
                paren -= 1;
                pos += 1;
                continue;
            }
            if paren == 0 && (c.is_whitespace() || c == '[' || c == ']' || c == '/') {
                break;
            }
            pos += 1;
        }
        if paren != 0 || quote.is_some() {
            return None;
        }
        if start == pos {
            return None;
        }
        tokens.push(chars[start..pos].iter().collect());
    }
    Some(tokens)
}

fn is_fixed_breadth_track(track: &GridTrack) -> bool {
    matches!(track, GridTrack::Length { .. })
}

fn is_inflexible_breadth_track(track: &GridTrack) -> bool {
    matches!(
        track,
        GridTrack::Length { .. }
            | GridTrack::Auto
            | GridTrack::MinContent
            | GridTrack::MaxContent
    )
}

fn is_track_breadth_track(track: &GridTrack) -> bool {
    is_inflexible_breadth_track(track) || matches!(track, GridTrack::Fr(_))
}

fn is_fixed_size_track(track: &GridTrack) -> bool {
    if is_fixed_breadth_track(track) {
        return true;
    }
    if let GridTrack::MinMax { min, max } = track {
        return (is_fixed_breadth_track(min) && is_track_breadth_track(max))
            || (is_inflexible_breadth_track(min) && is_fixed_breadth_track(max));
    }
    false
}

fn is_fixed_repeat_track(track: &GridTrack) -> bool {
    let GridTrack::Repeat { count, tracks } = track else {
        return false;
    };
    if !matches!(count, RepeatCount::Integer(_)) {
        return false;
    }
    let mut fixed_tracks = 0usize;
    for t in tracks {
        if matches!(t, GridTrack::LineNames { .. }) {
            continue;
        }
        fixed_tracks += 1;
        if !is_fixed_size_track(t) {
            return false;
        }
    }
    fixed_tracks > 0
}

fn is_fr_token(token: &str) -> Option<f64> {
    let low = token.to_ascii_lowercase();
    let num = low.strip_suffix("fr")?;
    let bytes = num.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let mut i = 0usize;
    if bytes[0] == b'+' {
        i = 1;
        if i >= bytes.len() {
            return None;
        }
    }
    // /^(\d+\.?\d*|\.\d+)$/
    let mut digits = 0usize;
    let mut j = i;
    while j < bytes.len() && bytes[j].is_ascii_digit() {
        j += 1;
        digits += 1;
    }
    if j < bytes.len() && bytes[j] == b'.' {
        j += 1;
        let frac_start = j;
        while j < bytes.len() && bytes[j].is_ascii_digit() {
            j += 1;
            digits += 1;
        }
        if j == frac_start && digits == 0 {
            return None;
        }
    }
    if digits == 0 || j != bytes.len() {
        return None;
    }
    let value: f64 = num.parse().ok()?;
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    Some(value)
}

fn parse_single_track(token: &str, allow_repeat: bool) -> Option<GridTrack> {
    let low = token.to_ascii_lowercase();
    if low == "auto" {
        return Some(GridTrack::Auto);
    }
    if low == "min-content" {
        return Some(GridTrack::MinContent);
    }
    if low == "max-content" {
        return Some(GridTrack::MaxContent);
    }
    if let Some((name, inner)) = split_function_token(token) {
        let name = name.to_ascii_lowercase();
        if matches!(name.as_str(), "calc" | "clamp" | "min" | "max") {
            let len = parse_length(token)?;
            if matches!(len.unit, LenUnit::Auto | LenUnit::None) {
                return None;
            }
            if len.unit == LenUnit::Calc {
                if !check_math_expression_valid(&len.expression)
                    || check_math_provably_negative(&len.expression)
                {
                    return None;
                }
                return Some(GridTrack::Length {
                    value: 0.0,
                    unit: LenUnit::Calc,
                    expression: len.expression,
                });
            }
            if !(len.value >= 0.0) {
                return None;
            }
            return Some(GridTrack::Length {
                value: len.value,
                unit: len.unit,
                expression: String::new(),
            });
        }
        if name == "minmax" {
            let args = split_top_level(&inner, ',');
            if args.len() != 2 {
                return None;
            }
            let min_tok = trim_ws(&args[0]);
            let max_tok = trim_ws(&args[1]);
            if min_tok.is_empty() || max_tok.is_empty() {
                return None;
            }
            let min = parse_single_track(min_tok, false)?;
            let max = parse_single_track(max_tok, false)?;
            let forbidden = |t: &GridTrack| {
                matches!(t, GridTrack::MinMax { .. } | GridTrack::FitContent { .. })
            };
            if forbidden(&min) || forbidden(&max) {
                return None;
            }
            if matches!(min, GridTrack::Fr(_)) {
                return None;
            }
            return Some(GridTrack::MinMax {
                min: Box::new(min),
                max: Box::new(max),
            });
        }
        if name == "fit-content" {
            let inner_trim = trim_ws(&inner);
            if inner_trim.is_empty() || inner_trim.contains(',') {
                return None;
            }
            let len = parse_length(inner_trim)?;
            if matches!(len.unit, LenUnit::Auto | LenUnit::None) {
                return None;
            }
            if len.unit == LenUnit::Calc {
                if !check_math_expression_valid(&len.expression)
                    || check_math_provably_negative(&len.expression)
                {
                    return None;
                }
                return Some(GridTrack::FitContent {
                    value: Box::new(GridTrack::Length {
                        value: 0.0,
                        unit: LenUnit::Calc,
                        expression: len.expression,
                    }),
                });
            }
            if !(len.value >= 0.0) {
                return None;
            }
            return Some(GridTrack::FitContent {
                value: Box::new(GridTrack::Length {
                    value: len.value,
                    unit: len.unit,
                    expression: String::new(),
                }),
            });
        }
        if name == "repeat" {
            if !allow_repeat {
                return None;
            }
            let args = split_top_level(&inner, ',');
            if args.len() != 2 {
                return None;
            }
            let count_raw = trim_ws(&args[0]).to_ascii_lowercase();
            let (count, auto_repeat) = if count_raw == "auto-fill" {
                (RepeatCount::AutoFill, true)
            } else if count_raw == "auto-fit" {
                (RepeatCount::AutoFit, true)
            } else {
                let num = count_raw.strip_prefix('+').unwrap_or(&count_raw);
                if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                let n: u32 = num.parse().ok()?;
                if n < 1 {
                    return None;
                }
                (RepeatCount::Integer(n), false)
            };
            let body_text = trim_ws(&args[1]).to_string();
            if body_text.is_empty() {
                return None;
            }
            let body_tokens = tokenize_grid_template(&body_text)?;
            if body_tokens.is_empty() {
                return None;
            }
            let tracks = parse_grid_track_tokens(&body_tokens, false)?;
            if auto_repeat {
                for t in &tracks {
                    if matches!(t, GridTrack::LineNames { .. }) {
                        continue;
                    }
                    if matches!(t, GridTrack::Fr(_)) {
                        return None;
                    }
                    if !is_fixed_size_track(t) {
                        return None;
                    }
                }
            }
            return Some(GridTrack::Repeat { count, tracks });
        }
        return None;
    }
    if let Some(value) = is_fr_token(token) {
        return Some(GridTrack::Fr(value));
    }
    let len = parse_length(token)?;
    if matches!(len.unit, LenUnit::Auto | LenUnit::None) {
        return None;
    }
    if len.unit == LenUnit::Calc {
        if !check_math_expression_valid(&len.expression)
            || check_math_provably_negative(&len.expression)
        {
            return None;
        }
        return Some(GridTrack::Length {
            value: 0.0,
            unit: LenUnit::Calc,
            expression: len.expression,
        });
    }
    if !(len.value >= 0.0) {
        return None;
    }
    Some(GridTrack::Length {
        value: len.value,
        unit: len.unit,
        expression: String::new(),
    })
}

fn parse_grid_track_tokens(tokens: &[String], allow_repeat: bool) -> Option<Vec<GridTrack>> {
    if tokens.is_empty() {
        return None;
    }
    let mut tracks: Vec<GridTrack> = Vec::new();
    let mut track_count = 0usize;
    let mut auto_repeat_index: Option<usize> = None;
    let mut prev_bracket = false;
    for tok in tokens {
        if tok.starts_with('[') && tok.ends_with(']') {
            if prev_bracket {
                return None;
            }
            prev_bracket = true;
            let inner = trim_ws(&tok[1..tok.len() - 1]);
            if inner.is_empty() {
                continue;
            }
            let names: Vec<&str> = inner.split_whitespace().collect();
            for name in &names {
                if !is_valid_grid_line_name(name) {
                    return None;
                }
            }
            tracks.push(GridTrack::LineNames {
                names: names.iter().map(|s| s.to_string()).collect(),
            });
            continue;
        }
        prev_bracket = false;
        let parsed = parse_single_track(tok, allow_repeat)?;
        if let GridTrack::Repeat { count, .. } = &parsed {
            if matches!(count, RepeatCount::AutoFill | RepeatCount::AutoFit) {
                if auto_repeat_index.is_some() {
                    return None;
                }
                auto_repeat_index = Some(tracks.len());
            }
        }
        tracks.push(parsed);
        track_count += 1;
    }
    if track_count == 0 {
        return None;
    }
    if let Some(auto_idx) = auto_repeat_index {
        for (i, t) in tracks.iter().enumerate() {
            if i == auto_idx {
                continue;
            }
            if matches!(t, GridTrack::LineNames { .. }) {
                continue;
            }
            if matches!(t, GridTrack::Repeat { .. }) {
                if !is_fixed_repeat_track(t) {
                    return None;
                }
            } else if !is_fixed_size_track(t) {
                return None;
            }
        }
    }
    Some(tracks)
}

/// JS `parseGridTrackList(text, { kind })`: `kind_auto` selects the
/// `<track-size>+` grammar for `grid-auto-rows/columns`. `none` yields `[]`
/// for template lists and `None` for auto lists.
pub fn parse_grid_track_list(text: &str, kind_auto: bool) -> Option<Vec<GridTrack>> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("none") {
        return if kind_auto { None } else { Some(Vec::new()) };
    }
    let tokens = tokenize_grid_template(trimmed)?;
    if kind_auto {
        for tok in &tokens {
            if tok.starts_with('[') {
                return None;
            }
            if let Some((name, _)) = split_function_token(tok) {
                if name.eq_ignore_ascii_case("repeat") {
                    return None;
                }
            }
        }
        return parse_grid_track_tokens(&tokens, false);
    }
    parse_grid_track_tokens(&tokens, true)
}

/// JS `normalizeGridLine`: normalizes `auto`, an integer, `span N`, a
/// custom-ident with optional integer, or `span N ident` into a canonical
/// string. Zero integers, invalid span forms and unknown tokens return None.
pub fn normalize_grid_line(text: &str) -> Option<String> {
    let trimmed: String = trim_ws(text).split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("auto") {
        return Some("auto".to_string());
    }
    if is_integer_token(&trimmed) {
        let n: i64 = trimmed.parse().ok()?;
        if n == 0 {
            return None;
        }
        return Some(n.to_string());
    }
    let tokens: Vec<&str> = trimmed.split(' ').collect();
    if tokens.len() > 3 {
        return None;
    }
    let mut span = false;
    let mut int_val: Option<i64> = None;
    let mut ident: Option<String> = None;
    for tok in &tokens {
        let low = tok.to_ascii_lowercase();
        if low == "span" {
            if span {
                return None;
            }
            span = true;
            continue;
        }
        if is_integer_token(&low) {
            if int_val.is_some() {
                return None;
            }
            let n: i64 = low.parse().ok()?;
            if n == 0 {
                return None;
            }
            int_val = Some(n);
            continue;
        }
        if low == "auto" {
            return None;
        }
        if GRID_RESERVED_IDENTS.contains(&low.as_str()) {
            return None;
        }
        if is_grid_ident(tok) {
            if ident.is_some() {
                return None;
            }
            ident = Some((*tok).to_string());
            continue;
        }
        return None;
    }
    if span {
        if int_val.is_none() && ident.is_none() {
            return None;
        }
        if let Some(n) = int_val {
            if n < 1 {
                return None;
            }
        }
        let mut parts: Vec<String> = vec!["span".to_string()];
        if let Some(n) = int_val {
            parts.push(n.to_string());
        }
        if let Some(id) = &ident {
            parts.push(id.clone());
        }
        return Some(parts.join(" "));
    }
    if let Some(n) = int_val {
        if let Some(id) = &ident {
            return Some(format!("{} {}", id, n));
        }
        return Some(n.to_string());
    }
    ident
}

/// JS `parseGridAutoFlow`: `row` / `column` + optional `dense` -> normalized
/// `row`, `column`, `row dense` or `column dense`. Invalid/duplicate keywords
/// return None.
pub fn parse_grid_auto_flow(text: &str) -> Option<String> {
    let tokens: Vec<String> = trim_ws(text)
        .to_ascii_lowercase()
        .split_whitespace()
        .map(|s| s.to_string())
        .collect();
    if tokens.is_empty() || tokens.len() > 2 {
        return None;
    }
    let mut axis: Option<&str> = None;
    let mut dense = false;
    for tok in &tokens {
        match tok.as_str() {
            "row" | "column" => {
                if axis.is_some() {
                    return None;
                }
                axis = Some(if tok == "row" { "row" } else { "column" });
            }
            "dense" => {
                if dense {
                    return None;
                }
                dense = true;
            }
            _ => return None,
        }
    }
    let out = axis.unwrap_or("row");
    if dense {
        Some(format!("{} dense", out))
    } else {
        Some(out.to_string())
    }
}

/// JS `expandGridLineShorthand` for `grid-column` / `grid-row`.
pub fn expand_grid_line_shorthand(prop: &str, value: &str) -> Option<Vec<(String, String)>> {
    let parts: Vec<String> = split_top_level(value, '/')
        .into_iter()
        .map(|p| trim_ws(&p).to_string())
        .collect();
    if parts.is_empty() || parts.len() > 2 || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let start = normalize_grid_line(&parts[0])?;
    let end = if parts.len() == 2 {
        normalize_grid_line(&parts[1])?
    } else if is_grid_custom_ident(&start) {
        start.clone()
    } else {
        "auto".to_string()
    };
    if prop.eq_ignore_ascii_case("grid-column") {
        Some(vec![
            ("grid-column-start".to_string(), start),
            ("grid-column-end".to_string(), end),
        ])
    } else {
        Some(vec![
            ("grid-row-start".to_string(), start),
            ("grid-row-end".to_string(), end),
        ])
    }
}

/// JS `expandGridArea`.
pub fn expand_grid_area(value: &str) -> Option<Vec<(String, String)>> {
    let parts: Vec<String> = split_top_level(value, '/')
        .into_iter()
        .map(|p| trim_ws(&p).to_string())
        .collect();
    if parts.is_empty() || parts.len() > 4 || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let mut lines: Vec<String> = Vec::with_capacity(parts.len());
    for p in &parts {
        lines.push(normalize_grid_line(p)?);
    }
    let row_start = lines[0].clone();
    let column_start = if lines.len() >= 2 {
        lines[1].clone()
    } else if is_grid_custom_ident(&row_start) {
        row_start.clone()
    } else {
        "auto".to_string()
    };
    let row_end = if lines.len() >= 3 {
        lines[2].clone()
    } else if is_grid_custom_ident(&row_start) {
        row_start.clone()
    } else {
        "auto".to_string()
    };
    let column_end = if lines.len() >= 4 {
        lines[3].clone()
    } else if is_grid_custom_ident(&column_start) {
        column_start.clone()
    } else {
        "auto".to_string()
    };
    Some(vec![
        ("grid-row-start".to_string(), row_start),
        ("grid-column-start".to_string(), column_start),
        ("grid-row-end".to_string(), row_end),
        ("grid-column-end".to_string(), column_end),
    ])
}

/// JS `expandGridTemplate`: `none` maps both template axes to `none`; named
/// area string syntax returns None (unsupported); otherwise two parseable
/// track lists separated by `/`.
pub fn expand_grid_template(value: &str) -> Option<Vec<(String, String)>> {
    let s = trim_ws(value);
    if s.eq_ignore_ascii_case("none") {
        return Some(vec![
            ("grid-template-rows".to_string(), "none".to_string()),
            ("grid-template-columns".to_string(), "none".to_string()),
        ]);
    }
    if s.contains('"') || s.contains('\'') {
        return None;
    }
    let parts: Vec<String> = split_top_level(s, '/')
        .into_iter()
        .map(|p| trim_ws(&p).to_string())
        .collect();
    if parts.len() == 1 && !parts[0].is_empty() && parse_grid_track_list(&parts[0], false).is_some() {
        return Some(vec![
            ("grid-template-rows".to_string(), parts[0].clone()),
            ("grid-template-columns".to_string(), "none".to_string()),
        ]);
    }
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return None;
    }
    if parse_grid_track_list(&parts[0], false).is_none()
        || parse_grid_track_list(&parts[1], false).is_none()
    {
        return None;
    }
    Some(vec![
        ("grid-template-rows".to_string(), parts[0].clone()),
        ("grid-template-columns".to_string(), parts[1].clone()),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn track_lists_match_js_shapes() {
        let tracks = parse_grid_track_list("100px 1fr [main] minmax(10px, 2fr) repeat(2, 20% 1fr)", false).unwrap();
        assert_eq!(tracks.len(), 5);
        assert!(matches!(tracks[0], GridTrack::Length { value: 100.0, unit: LenUnit::Px, .. }));
        assert!(matches!(tracks[1], GridTrack::Fr(v) if v == 1.0));
        assert!(matches!(&tracks[2], GridTrack::LineNames { names } if names == &vec!["main".to_string()]));
        assert!(matches!(tracks[3], GridTrack::MinMax { .. }));
        assert!(matches!(&tracks[4], GridTrack::Repeat { count: RepeatCount::Integer(2), tracks } if tracks.len() == 2));
        assert_eq!(parse_grid_track_list("none", false).unwrap(), Vec::new());
        assert_eq!(parse_grid_track_list("none", true), None);
        assert!(parse_grid_track_list("repeat(auto-fill, 40px)", false).is_some());
        assert!(parse_grid_track_list("repeat(auto-fill, 1fr)", false).is_none());
        assert!(parse_grid_track_list("subgrid", false).is_none());
        assert!(parse_grid_track_list("0 1fr", false).is_some());
        assert!(parse_grid_track_list("-1px", false).is_none());
        // auto kind rejects repeat()/line-name brackets but accepts sizes.
        let auto = parse_grid_track_list("40px minmax(10px, auto)", true).unwrap();
        assert_eq!(auto.len(), 2);
        assert!(parse_grid_track_list("repeat(2, 1fr)", true).is_none());
        assert!(parse_grid_track_list("[a] 1fr", true).is_none());
        // env() is not a grid math function in JS; bare env track lists fail.
        assert!(parse_grid_track_list("env(safe-area-inset-left) 1fr", false).is_none());
        assert!(parse_grid_track_list("calc(10px + env(safe-area-inset-left)) 1fr", false).is_some());
    }

    #[test]
    fn grid_lines_and_auto_flow_normalize_like_js() {
        assert_eq!(normalize_grid_line("auto").as_deref(), Some("auto"));
        assert_eq!(normalize_grid_line(" +2 ").as_deref(), Some("2"));
        assert_eq!(normalize_grid_line("0"), None);
        assert_eq!(normalize_grid_line("span 2 header").as_deref(), Some("span 2 header"));
        assert_eq!(normalize_grid_line("span main").as_deref(), Some("span main"));
        assert_eq!(normalize_grid_line("header 3").as_deref(), Some("header 3"));
        assert_eq!(normalize_grid_line("span 0"), None);
        assert_eq!(normalize_grid_line("span -1"), None);
        assert_eq!(normalize_grid_line("header foo"), None);
        assert_eq!(normalize_grid_line("default"), None);
        assert_eq!(parse_grid_auto_flow("column dense").as_deref(), Some("column dense"));
        assert_eq!(parse_grid_auto_flow("dense").as_deref(), Some("row dense"));
        assert_eq!(parse_grid_auto_flow("row row"), None);
        assert_eq!(parse_grid_auto_flow("bogus"), None);
        let area = expand_grid_area("header / 1 / 3 / span 2").unwrap();
        assert!(area.contains(&("grid-row-start".to_string(), "header".to_string())));
        assert!(area.contains(&("grid-column-start".to_string(), "1".to_string())));
        assert!(area.contains(&("grid-row-end".to_string(), "3".to_string())));
        assert!(area.contains(&("grid-column-end".to_string(), "span 2".to_string())));
        let line = expand_grid_line_shorthand("grid-column", "header").unwrap();
        assert_eq!(line[0], ("grid-column-start".to_string(), "header".to_string()));
        assert_eq!(line[1], ("grid-column-end".to_string(), "header".to_string()));
        let tpl = expand_grid_template("1fr / 20px 1fr").unwrap();
        assert_eq!(tpl[0], ("grid-template-rows".to_string(), "1fr".to_string()));
        assert_eq!(tpl[1], ("grid-template-columns".to_string(), "20px 1fr".to_string()));
        let rows_only = expand_grid_template("80px").unwrap();
        assert_eq!(rows_only[0], ("grid-template-rows".to_string(), "80px".to_string()));
        assert_eq!(rows_only[1], ("grid-template-columns".to_string(), "none".to_string()));
        assert!(expand_grid_template("bogus").is_none());
        assert!(expand_grid_template("'a' 10px / 1fr").is_none());
    }
}

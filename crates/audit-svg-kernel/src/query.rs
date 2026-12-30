//! M393 SVG-1 query compute slice: pure-Rust ports of the compute helpers in
//! `src/air-svg/svg-query.mjs` that `registry.mjs` / `raster-cache.mjs` /
//! `svg1-packer.mjs` call on every SVG mutation/serialize:
//!
//! - `resolveVarTokens` / `resolveVarTokenValue` (reusing the byte-parity
//!   `css::resolve_var_tokens` port),
//! - `customScopeFor` / `mergeCustomPropsIntoScope` ordering + filter,
//! - `parseViewBox` / `parseSvgLengthAttr` / `parseCssLengthPx`,
//! - `svgIntrinsicSizeOf` / `svgAspectRatioOf`,
//! - `svgCssWidthPxOf` (channel precedence over StyleRecord / raw string /
//!   raw number / inline declaration width candidates),
//! - `resolvedStyleSignature` (prop list + flags + direct cascades + resets).
//!
//! The JS module keeps its oracle implementations and stays the default;
//! this module is the additive Rust surface behind the default-off
//! `svg-query` Cargo feature (see `wasm_abi` and `README.md`). The
//! `air_svg_query_*` exports take a self-contained "SVGQ" u32 request blob
//! (header + args + string pool) and write the op result to a thread-local
//! output buffer; see [`decode_query_request`] / [`run_query`].

use std::collections::HashMap;

use crate::css::resolve_var_tokens;
use crate::text::{
    has_var_token, is_custom_prop_name, is_finite, is_js_space, js_number_strict, js_trim,
};

/// Query namespace ABI version (`air_svg_query_abi_version()`).
pub const QUERY_ABI_VERSION: u32 = 1;
/// SVGQ request blob magic word (LE bytes `53 56 47 51` = `"SVGQ"`).
pub const QUERY_MAGIC: u32 = 0x5147_5653;
pub const QUERY_VERSION: u32 = 1;
pub const QUERY_HEADER_WORDS: usize = 8;
/// Upper bound for the query input blob / staging buffer (64 MiB).
pub const QUERY_MAX_INPUT_BYTES: usize = 64 * 1024 * 1024;
/// String-id sentinel for an absent optional string argument.
pub const QUERY_NO_STRING: u32 = u32::MAX;

/// Typed status codes, distinct from the SVG1 decode codes `100..=123` and
/// the option codes `200..=203` so callers can tell the two surfaces apart.
pub const QUERY_STATUS_OK: u32 = 0;
pub const QUERY_BAD_MAGIC: u32 = 300;
pub const QUERY_UNSUPPORTED_VERSION: u32 = 301;
pub const QUERY_TRUNCATED: u32 = 302;
pub const QUERY_TOTAL_WORDS_MISMATCH: u32 = 303;
pub const QUERY_UNKNOWN_OP: u32 = 304;
pub const QUERY_INVALID_ARGS: u32 = 305;
pub const QUERY_STRING_ID_OUT_OF_RANGE: u32 = 306;
pub const QUERY_INVALID_UTF8: u32 = 307;
pub const QUERY_STRING_POOL_INVALID: u32 = 308;
pub const QUERY_INPUT_TOO_LARGE: u32 = 309;
/// `resolveVarTokenValue` typed "a `var()` token survived" result.
pub const QUERY_UNRESOLVED: u32 = 310;
/// Sentinel stored in `air_svg_query_last_status` while a request is being
/// dispatched: a trap (panic = abort on wasm) leaves this non-OK status and an
/// empty output buffer behind instead of stale OK data from an earlier call.
pub const QUERY_IN_PROGRESS: u32 = 311;

/// Op codes for the SVGQ request header.
pub const OP_RESOLVE_VAR_TOKENS: u32 = 1;
pub const OP_RESOLVE_VAR_TOKEN_VALUE: u32 = 2;
pub const OP_CUSTOM_SCOPE: u32 = 3;
pub const OP_INTRINSIC_SIZE: u32 = 4;
pub const OP_ASPECT_RATIO: u32 = 5;
pub const OP_PARSE_VIEW_BOX: u32 = 6;
pub const OP_PARSE_SVG_LENGTH_ATTR: u32 = 7;
pub const OP_PARSE_CSS_LENGTH_PX: u32 = 8;
pub const OP_CSS_WIDTH_PX: u32 = 9;
pub const OP_RESOLVED_STYLE_SIGNATURE: u32 = 10;

/// Op flag bits.
pub const FLAG_VAR_USE_FALLBACK: u32 = 1;
pub const FLAG_CUSTOM_FILTER: u32 = 1;
pub const FLAG_SIGNATURE_RECORD_NORMALIZED: u32 = 1;
pub const FLAG_SIGNATURE_OPACITY_CASCADE: u32 = 2;

/// `UNIT` enum values from `src/air-contracts/style-contract.mjs`.
pub const UNIT_PX: u32 = 0;
pub const UNIT_PCT: u32 = 1;
pub const UNIT_AUTO: u32 = 2;
pub const UNIT_EM: u32 = 3;
pub const UNIT_REM: u32 = 4;
pub const UNIT_NONE: u32 = 7;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ViewBox {
    pub min_x: f64,
    pub min_y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CssWidth {
    None,
    Px(f64),
    Unconvertible,
}

/// One width candidate of `svgCssWidthPxOf`, in JS precedence order.
#[derive(Debug, Clone, PartialEq)]
pub enum WidthChannel {
    /// StyleRecord width: `unit` = `STYLE_U32.WIDTH_U` u32, `value` = the
    /// f32 read at `WIDTH_U + 1` widened to f64 (AUTO/NONE skip the channel).
    Record { unit: u32, value: f64 },
    /// Raw string width (`{ width: '304px' }` / effective-map string).
    RawString(String),
    /// Raw number width (`{ width: 304 }`).
    RawNumber(f64),
    /// Winning inline style declaration width value.
    InlineString(String),
}

/// `parseViewBox(raw)`: four finite numbers, positive width/height.
pub fn parse_view_box(raw: &str) -> Option<ViewBox> {
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in js_trim(raw).chars() {
        if ch == ',' || is_js_space(ch) {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    if tokens.len() != 4 {
        return None;
    }
    let nums: Vec<f64> = tokens.iter().map(|t| js_number_strict(t)).collect();
    if nums.iter().any(|n| !is_finite(*n)) {
        return None;
    }
    if !(nums[2] > 0.0) || !(nums[3] > 0.0) {
        return None;
    }
    Some(ViewBox {
        min_x: nums[0],
        min_y: nums[1],
        width: nums[2],
        height: nums[3],
    })
}

/// `parseSvgLengthAttr(value)`: `/^(\d+\.?\d*|\.\d+)(?:px)?$/` on the trimmed
/// string, positive finite value only.
pub fn parse_svg_length_attr(value: &str) -> Option<f64> {
    let t = js_trim(value);
    let b = t.as_bytes();
    let mut i = 0usize;
    let digits_start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - digits_start;
    let mut frac_digits = 0usize;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - frac_start;
    }
    if int_digits == 0 && frac_digits == 0 {
        return None;
    }
    let num_end = i;
    if i + 2 <= b.len() && &b[i..i + 2] == b"px" {
        i += 2;
    }
    if i != b.len() {
        return None;
    }
    let n: f64 = t[..num_end].parse().ok()?;
    if !is_finite(n) || !(n > 0.0) {
        return None;
    }
    Some(n)
}

/// `parseCssLengthPx(text, rootFontSize)`: `/^(\d+\.?\d*|\.\d+)(px|rem|em)?$/i`
/// (no trimming here — callers pass the trimmed string), `px` literal, `rem`/
/// `em` scaled by a positive finite root font size.
pub fn parse_css_length_px(text: &str, root_font_size: Option<f64>) -> Option<f64> {
    let b = text.as_bytes();
    let mut i = 0usize;
    let digits_start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - digits_start;
    let mut frac_digits = 0usize;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - frac_start;
    }
    if int_digits == 0 && frac_digits == 0 {
        return None;
    }
    let num_end = i;
    let rest = &text[i..];
    let unit = if rest.is_empty() {
        "px"
    } else if rest.eq_ignore_ascii_case("px") {
        "px"
    } else if rest.eq_ignore_ascii_case("rem") {
        "rem"
    } else if rest.eq_ignore_ascii_case("em") {
        "em"
    } else {
        return None;
    };
    let n: f64 = text[..num_end].parse().ok()?;
    if !is_finite(n) || !(n > 0.0) {
        return None;
    }
    if unit == "px" {
        return Some(n);
    }
    let base = root_font_size.filter(|v| is_finite(*v) && *v > 0.0)?;
    Some(n * base)
}

/// `recordLengthPx(record, unitSlot, rootFontSize)` over the two decoded
/// record slots (unit u32 + f32 value widened to f64).
pub fn record_length_px(unit: u32, value: f64, root_font_size: Option<f64>) -> Option<f64> {
    let n = value;
    if !is_finite(n) || !(n > 0.0) {
        return None;
    }
    if unit == UNIT_PX {
        return Some(n);
    }
    if unit == UNIT_REM || unit == UNIT_EM {
        let base = root_font_size.filter(|v| is_finite(*v) && *v > 0.0)?;
        return Some(n * base);
    }
    None
}

/// `cssWidthFromRaw(styleRecord, rootFontSize)` channel semantics: AUTO/NONE
/// skip the channel (`CssWidth::None`), an unconvertible non-AUTO unit stops
/// the search (`CssWidth::Unconvertible`).
pub fn css_width_from_record(unit: u32, value: f64, root_font_size: Option<f64>) -> CssWidth {
    if unit == UNIT_AUTO || unit == UNIT_NONE {
        return CssWidth::None;
    }
    match record_length_px(unit, value, root_font_size) {
        Some(px) => CssWidth::Px(px),
        None => CssWidth::Unconvertible,
    }
}

/// Raw string width channel (`{ width: '304px' }`, effective-map or inline
/// declaration string): empty/whitespace skips, unparsable is unconvertible.
pub fn css_width_from_string(raw: &str, root_font_size: Option<f64>) -> CssWidth {
    let t = js_trim(raw);
    if t.is_empty() {
        return CssWidth::None;
    }
    match parse_css_length_px(t, root_font_size) {
        Some(px) => CssWidth::Px(px),
        None => CssWidth::Unconvertible,
    }
}

/// Raw number width channel (`{ width: 304 }`): positive finite only.
pub fn css_width_from_number(value: f64) -> CssWidth {
    if is_finite(value) && value > 0.0 {
        CssWidth::Px(value)
    } else {
        CssWidth::None
    }
}

/// `svgCssWidthPxOf` channel evaluation: first channel that does not skip
/// wins (`Px` or `Unconvertible`), otherwise `None`.
pub fn svg_css_width_px_of(channels: &[WidthChannel], root_font_size: Option<f64>) -> CssWidth {
    for ch in channels {
        let result = match ch {
            WidthChannel::Record { unit, value } => {
                css_width_from_record(*unit, *value, root_font_size)
            }
            WidthChannel::RawString(s) | WidthChannel::InlineString(s) => {
                css_width_from_string(s, root_font_size)
            }
            WidthChannel::RawNumber(n) => css_width_from_number(*n),
        };
        if result != CssWidth::None {
            return result;
        }
    }
    CssWidth::None
}

/// `svgIntrinsicSizeOf`: authored width/height pair, else viewBox (single
/// authored axis rescales through the viewBox aspect), else null.
pub fn svg_intrinsic_size_of(
    width: Option<&str>,
    height: Option<&str>,
    viewbox: Option<&str>,
) -> Option<Size> {
    let vb = viewbox.and_then(parse_view_box);
    let attr_w = width.and_then(parse_svg_length_attr);
    let attr_h = height.and_then(parse_svg_length_attr);
    if let (Some(w), Some(h)) = (attr_w, attr_h) {
        return Some(Size { width: w, height: h });
    }
    let vb = vb?;
    if let Some(w) = attr_w {
        return Some(Size {
            width: w,
            height: (w * vb.height) / vb.width,
        });
    }
    if let Some(h) = attr_h {
        return Some(Size {
            width: (h * vb.width) / vb.height,
            height: h,
        });
    }
    Some(Size {
        width: vb.width,
        height: vb.height,
    })
}

/// `svgAspectRatioOf`: viewBox aspect first, else authored width/height pair.
pub fn svg_aspect_ratio_of(
    width: Option<&str>,
    height: Option<&str>,
    viewbox: Option<&str>,
) -> Option<Size> {
    if let Some(vb) = viewbox.and_then(parse_view_box) {
        return Some(Size {
            width: vb.width,
            height: vb.height,
        });
    }
    match (
        width.and_then(parse_svg_length_attr),
        height.and_then(parse_svg_length_attr),
    ) {
        (Some(w), Some(h)) => Some(Size { width: w, height: h }),
        _ => None,
    }
}

fn map_set(pairs: &mut Vec<(String, String)>, key: String, value: String) {
    if let Some(slot) = pairs.iter_mut().find(|(k, _)| *k == key) {
        slot.1 = value;
    } else {
        pairs.push((key, value));
    }
}

/// `customScopeFor` / `mergeCustomPropsIntoScope` map semantics: ordered
/// `entries` are applied first (last-wins, first-insertion order like
/// `Map.set`), then `custom_props`. With `filter_custom` the custom props go
/// through the `mergeCustomPropsIntoScope` filter (`--name` shape, trimmed
/// non-empty); entries are never filtered.
pub fn build_custom_scope(
    entries: &[(String, String)],
    custom_props: &[(String, String)],
    filter_custom: bool,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (k, v) in entries {
        map_set(&mut out, k.clone(), v.clone());
    }
    for (k, v) in custom_props {
        if filter_custom {
            if !is_custom_prop_name(k) {
                continue;
            }
            let t = js_trim(v);
            if t.is_empty() {
                continue;
            }
            map_set(&mut out, k.clone(), t.to_string());
        } else {
            map_set(&mut out, k.clone(), v.clone());
        }
    }
    out
}

/// `resolveVarTokens(value, scope, 0, new Set(), useFallback)` over the
/// collected scope pairs.
pub fn resolve_var_tokens_query(
    value: &str,
    scope_pairs: &[(String, String)],
    use_fallback: bool,
) -> String {
    let mut scope: HashMap<String, String> = HashMap::new();
    for (k, v) in scope_pairs {
        scope.insert(k.clone(), v.clone());
    }
    let mut active: Vec<String> = Vec::new();
    resolve_var_tokens(value, Some(&scope), 0, &mut active, use_fallback)
}

/// `resolveVarTokenValue(value, scope)`: strict fallback semantics; `None`
/// when a `var()` token survives resolution.
pub fn resolve_var_token_value_query(
    value: &str,
    scope_pairs: &[(String, String)],
) -> Option<String> {
    if !has_var_token(value) {
        return Some(value.to_string());
    }
    let out = resolve_var_tokens_query(value, scope_pairs, true);
    if has_var_token(&out) {
        None
    } else {
        Some(out)
    }
}

/// `resolvedStyleSignature` formatting over already-extracted resolved props
/// (in `PRESENTATION_PLUS_EXTRA_PROPS` order), flags, direct cascades and
/// resets. Sorting matches JS `Array.prototype.sort()` for the ASCII prop
/// names the resolver emits.
pub fn resolved_style_signature(
    props: &[(String, String)],
    flags: u32,
    direct: &[String],
    resets: &[(String, String)],
) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(props.len() + 4 + resets.len());
    for (prop, value) in props {
        parts.push(format!("{}={}", prop, value));
    }
    if flags & FLAG_SIGNATURE_RECORD_NORMALIZED != 0 {
        parts.push("#record".to_string());
    }
    if flags & FLAG_SIGNATURE_OPACITY_CASCADE != 0 {
        parts.push("#opacity-cascade".to_string());
    }
    if !direct.is_empty() {
        let mut sorted: Vec<&str> = direct.iter().map(|s| s.as_str()).collect();
        sorted.sort_unstable();
        parts.push(format!("#direct={}", sorted.join(",")));
    }
    if !resets.is_empty() {
        let mut sorted: Vec<&(String, String)> = resets.iter().collect();
        sorted.sort_by(|a, b| a.0.cmp(&b.0));
        for (k, v) in sorted {
            parts.push(format!("~{}={}", k, v));
        }
    }
    parts.join("\u{0001}")
}

// ---------------------------------------------------------------------------
// SVGQ request blob
// ---------------------------------------------------------------------------

/// Decoded SVGQ request: header + args slice + string table.
#[derive(Debug)]
pub struct QueryRequest<'a> {
    pub op: u32,
    pub flags: u32,
    pub args: &'a [u32],
    pub strings: Vec<String>,
}

/// Result of one `run_query` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueryResponse {
    pub status: u32,
    pub output: Vec<u8>,
}

/// Decode + validate an SVGQ word stream:
///
/// ```text
/// w0 magic (0x51475653 "SVGQ")  w1 version (1)  w2 totalWords  w3 op
/// w4 flags                      w5 argCount     w6 stringCount w7 poolOffset
/// [w8 .. w8+argCount)           args
/// [poolOffset .. totalWords)    stringCount entries: [u32 byteLen, UTF-8
///                               bytes zero-padded to a 4-byte boundary]
/// ```
///
/// Every section must lie inside the stream, the pool must consume exactly
/// through `totalWords`, padding bytes must be zero and strings must be
/// valid UTF-8. Any violation is a typed status (never a panic).
pub fn decode_query_request(words: &[u32]) -> Result<QueryRequest<'_>, u32> {
    if words.len() < QUERY_HEADER_WORDS {
        return Err(QUERY_TRUNCATED);
    }
    if words[0] != QUERY_MAGIC {
        return Err(QUERY_BAD_MAGIC);
    }
    if words[1] != QUERY_VERSION {
        return Err(QUERY_UNSUPPORTED_VERSION);
    }
    if words[2] as usize != words.len() {
        return Err(QUERY_TOTAL_WORDS_MISMATCH);
    }
    let op = words[3];
    let flags = words[4];
    let arg_count = words[5] as usize;
    let string_count = words[6] as usize;
    let pool_offset = words[7] as usize;
    let args_start = QUERY_HEADER_WORDS;
    let args_end = args_start.checked_add(arg_count).ok_or(QUERY_INVALID_ARGS)?;
    if args_end > words.len() {
        return Err(QUERY_INVALID_ARGS);
    }
    if pool_offset < args_end || pool_offset > words.len() {
        return Err(QUERY_STRING_POOL_INVALID);
    }
    let pool_words = words.len() - pool_offset;
    if string_count > pool_words {
        return Err(QUERY_STRING_POOL_INVALID);
    }
    let mut strings: Vec<String> = Vec::new();
    if strings.try_reserve(string_count).is_err() {
        return Err(QUERY_STRING_POOL_INVALID);
    }
    let mut cursor = pool_offset;
    for _ in 0..string_count {
        if cursor >= words.len() {
            return Err(QUERY_STRING_POOL_INVALID);
        }
        let byte_len = words[cursor] as usize;
        cursor += 1;
        let word_len = byte_len
            .checked_add(3)
            .ok_or(QUERY_STRING_POOL_INVALID)?
            / 4;
        let end = cursor
            .checked_add(word_len)
            .ok_or(QUERY_STRING_POOL_INVALID)?;
        if end > words.len() {
            return Err(QUERY_STRING_POOL_INVALID);
        }
        let mut bytes: Vec<u8> = Vec::with_capacity(word_len * 4);
        for w in &words[cursor..end] {
            bytes.extend_from_slice(&w.to_le_bytes());
        }
        if bytes[byte_len..].iter().any(|b| *b != 0) {
            return Err(QUERY_STRING_POOL_INVALID);
        }
        bytes.truncate(byte_len);
        let s = String::from_utf8(bytes).map_err(|_| QUERY_INVALID_UTF8)?;
        strings.push(s);
        cursor = end;
    }
    if cursor != words.len() {
        return Err(QUERY_STRING_POOL_INVALID);
    }
    Ok(QueryRequest {
        op,
        flags,
        args: &words[args_start..args_end],
        strings,
    })
}

fn words_f64(lo: u32, hi: u32) -> f64 {
    f64::from_bits(((hi as u64) << 32) | lo as u64)
}

fn push_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn push_f64(out: &mut Vec<u8>, v: f64) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn size_output(size: Option<Size>) -> Vec<u8> {
    let mut out = Vec::with_capacity(20);
    match size {
        Some(s) => {
            push_u32(&mut out, 1);
            push_f64(&mut out, s.width);
            push_f64(&mut out, s.height);
        }
        None => {
            push_u32(&mut out, 0);
            push_f64(&mut out, 0.0);
            push_f64(&mut out, 0.0);
        }
    }
    out
}

fn view_box_output(vb: Option<ViewBox>) -> Vec<u8> {
    let mut out = Vec::with_capacity(36);
    match vb {
        Some(v) => {
            push_u32(&mut out, 1);
            push_f64(&mut out, v.min_x);
            push_f64(&mut out, v.min_y);
            push_f64(&mut out, v.width);
            push_f64(&mut out, v.height);
        }
        None => {
            push_u32(&mut out, 0);
            for _ in 0..4 {
                push_f64(&mut out, 0.0);
            }
        }
    }
    out
}

fn number_output(v: Option<f64>) -> Vec<u8> {
    let mut out = Vec::with_capacity(12);
    match v {
        Some(n) => {
            push_u32(&mut out, 1);
            push_f64(&mut out, n);
        }
        None => {
            push_u32(&mut out, 0);
            push_f64(&mut out, 0.0);
        }
    }
    out
}

fn css_width_output(w: CssWidth) -> Vec<u8> {
    let mut out = Vec::with_capacity(12);
    match w {
        CssWidth::None => {
            push_u32(&mut out, 0);
            push_f64(&mut out, 0.0);
        }
        CssWidth::Px(px) => {
            push_u32(&mut out, 1);
            push_f64(&mut out, px);
        }
        CssWidth::Unconvertible => {
            push_u32(&mut out, 2);
            push_f64(&mut out, 0.0);
        }
    }
    out
}

fn push_string(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    push_u32(out, bytes.len() as u32);
    out.extend_from_slice(bytes);
    while out.len() % 4 != 0 {
        out.push(0);
    }
}

fn pairs_output(pairs: &[(String, String)]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    push_u32(&mut out, pairs.len() as u32);
    for (k, v) in pairs {
        push_string(&mut out, k);
        push_string(&mut out, v);
    }
    out
}

fn string_arg<'a>(req: &'a QueryRequest, sid: u32) -> Result<&'a str, u32> {
    req.strings
        .get(sid as usize)
        .map(|s| s.as_str())
        .ok_or(QUERY_STRING_ID_OUT_OF_RANGE)
}

fn opt_string_arg<'a>(req: &'a QueryRequest, sid: u32) -> Result<Option<&'a str>, u32> {
    if sid == QUERY_NO_STRING {
        Ok(None)
    } else {
        string_arg(req, sid).map(Some)
    }
}

fn expect_args(req: &QueryRequest, n: usize) -> Result<(), u32> {
    if req.args.len() != n {
        Err(QUERY_INVALID_ARGS)
    } else {
        Ok(())
    }
}

fn expect_strings(req: &QueryRequest, n: usize) -> Result<(), u32> {
    if req.strings.len() != n {
        Err(QUERY_INVALID_ARGS)
    } else {
        Ok(())
    }
}

fn collect_pairs(
    strings: &[String],
    offset: usize,
    count: usize,
) -> Result<Vec<(String, String)>, u32> {
    // Callers validate the string count with checked arithmetic first; this
    // stays defensive: the capacity is bounded by the real slice length and
    // every index is a checked `get`, so a crafted count can never allocate
    // from the raw argument or panic on an out-of-bounds index.
    let mut pairs = Vec::with_capacity(count.min(strings.len() / 2));
    let end = offset
        .checked_add(count.checked_mul(2).ok_or(QUERY_INVALID_ARGS)?)
        .ok_or(QUERY_INVALID_ARGS)?;
    if end > strings.len() {
        return Err(QUERY_INVALID_ARGS);
    }
    for i in 0..count {
        let base = offset + i * 2;
        let name = strings.get(base).ok_or(QUERY_INVALID_ARGS)?;
        let value = strings.get(base + 1).ok_or(QUERY_INVALID_ARGS)?;
        pairs.push((name.clone(), value.clone()));
    }
    Ok(pairs)
}

fn root_font_size_arg(has_rfs: u32, lo: u32, hi: u32) -> Result<Option<f64>, u32> {
    match has_rfs {
        0 => Ok(None),
        1 => Ok(Some(words_f64(lo, hi))),
        _ => Err(QUERY_INVALID_ARGS),
    }
}

fn dispatch(req: &QueryRequest) -> Result<Vec<u8>, u32> {
    match req.op {
        OP_RESOLVE_VAR_TOKENS => {
            expect_args(req, 1)?;
            let pair_count = req.args[0] as usize;
            let expected = pair_count
                .checked_mul(2)
                .and_then(|n| n.checked_add(1))
                .ok_or(QUERY_INVALID_ARGS)?;
            expect_strings(req, expected)?;
            let value = req.strings[0].as_str();
            let pairs = collect_pairs(&req.strings, 1, pair_count)?;
            let use_fallback = req.flags & FLAG_VAR_USE_FALLBACK != 0;
            Ok(resolve_var_tokens_query(value, &pairs, use_fallback).into_bytes())
        }
        OP_RESOLVE_VAR_TOKEN_VALUE => {
            expect_args(req, 1)?;
            let pair_count = req.args[0] as usize;
            let expected = pair_count
                .checked_mul(2)
                .and_then(|n| n.checked_add(1))
                .ok_or(QUERY_INVALID_ARGS)?;
            expect_strings(req, expected)?;
            let value = req.strings[0].as_str();
            let pairs = collect_pairs(&req.strings, 1, pair_count)?;
            match resolve_var_token_value_query(value, &pairs) {
                Some(out) => Ok(out.into_bytes()),
                None => Err(QUERY_UNRESOLVED),
            }
        }
        OP_CUSTOM_SCOPE => {
            expect_args(req, 2)?;
            let entry_count = req.args[0] as usize;
            let custom_count = req.args[1] as usize;
            let total_pairs = entry_count
                .checked_add(custom_count)
                .ok_or(QUERY_INVALID_ARGS)?;
            let expected = total_pairs.checked_mul(2).ok_or(QUERY_INVALID_ARGS)?;
            expect_strings(req, expected)?;
            let entries = collect_pairs(&req.strings, 0, entry_count)?;
            let custom_offset = entry_count.checked_mul(2).ok_or(QUERY_INVALID_ARGS)?;
            let customs = collect_pairs(&req.strings, custom_offset, custom_count)?;
            let filter_custom = req.flags & FLAG_CUSTOM_FILTER != 0;
            let pairs = build_custom_scope(&entries, &customs, filter_custom);
            Ok(pairs_output(&pairs))
        }
        OP_INTRINSIC_SIZE => {
            expect_args(req, 3)?;
            let width = opt_string_arg(req, req.args[0])?;
            let height = opt_string_arg(req, req.args[1])?;
            let viewbox = opt_string_arg(req, req.args[2])?;
            Ok(size_output(svg_intrinsic_size_of(width, height, viewbox)))
        }
        OP_ASPECT_RATIO => {
            expect_args(req, 3)?;
            let width = opt_string_arg(req, req.args[0])?;
            let height = opt_string_arg(req, req.args[1])?;
            let viewbox = opt_string_arg(req, req.args[2])?;
            Ok(size_output(svg_aspect_ratio_of(width, height, viewbox)))
        }
        OP_PARSE_VIEW_BOX => {
            expect_args(req, 1)?;
            let raw = opt_string_arg(req, req.args[0])?;
            Ok(view_box_output(raw.and_then(parse_view_box)))
        }
        OP_PARSE_SVG_LENGTH_ATTR => {
            expect_args(req, 1)?;
            let raw = opt_string_arg(req, req.args[0])?;
            Ok(number_output(raw.and_then(parse_svg_length_attr)))
        }
        OP_PARSE_CSS_LENGTH_PX => {
            expect_args(req, 4)?;
            let text = opt_string_arg(req, req.args[0])?;
            let rfs = root_font_size_arg(req.args[1], req.args[2], req.args[3])?;
            Ok(number_output(
                text.and_then(|t| parse_css_length_px(t, rfs)),
            ))
        }
        OP_CSS_WIDTH_PX => {
            if req.args.len() < 4 {
                return Err(QUERY_INVALID_ARGS);
            }
            let channel_count = req.args[0] as usize;
            let expected = 4usize
                .checked_add(channel_count.checked_mul(3).ok_or(QUERY_INVALID_ARGS)?)
                .ok_or(QUERY_INVALID_ARGS)?;
            if req.args.len() != expected {
                return Err(QUERY_INVALID_ARGS);
            }
            let rfs = root_font_size_arg(req.args[1], req.args[2], req.args[3])?;
            let mut channels: Vec<WidthChannel> = Vec::with_capacity(channel_count);
            for i in 0..channel_count {
                let base = 4 + i * 3;
                let kind = req.args[base];
                let a = req.args[base + 1];
                let b = req.args[base + 2];
                let ch = match kind {
                    0 => WidthChannel::Record {
                        unit: a,
                        value: f32::from_bits(b) as f64,
                    },
                    1 => WidthChannel::RawString(string_arg(req, a)?.to_string()),
                    2 => WidthChannel::RawNumber(words_f64(a, b)),
                    3 => WidthChannel::InlineString(string_arg(req, a)?.to_string()),
                    _ => return Err(QUERY_INVALID_ARGS),
                };
                channels.push(ch);
            }
            Ok(css_width_output(svg_css_width_px_of(&channels, rfs)))
        }
        OP_RESOLVED_STYLE_SIGNATURE => {
            expect_args(req, 3)?;
            let prop_count = req.args[0] as usize;
            let direct_count = req.args[1] as usize;
            let reset_count = req.args[2] as usize;
            let total = prop_count
                .checked_mul(2)
                .and_then(|n| n.checked_add(direct_count))
                .and_then(|n| n.checked_add(reset_count.checked_mul(2)?))
                .ok_or(QUERY_INVALID_ARGS)?;
            expect_strings(req, total)?;
            let props = collect_pairs(&req.strings, 0, prop_count)?;
            let direct_offset = prop_count.checked_mul(2).ok_or(QUERY_INVALID_ARGS)?;
            let direct_end = direct_offset
                .checked_add(direct_count)
                .ok_or(QUERY_INVALID_ARGS)?;
            let direct: Vec<String> = req
                .strings
                .get(direct_offset..direct_end)
                .ok_or(QUERY_INVALID_ARGS)?
                .to_vec();
            let resets = collect_pairs(&req.strings, direct_end, reset_count)?;
            Ok(resolved_style_signature(&props, req.flags, &direct, &resets).into_bytes())
        }
        _ => Err(QUERY_UNKNOWN_OP),
    }
}

/// Run one SVGQ request: decode, dispatch and return the typed status plus
/// the op output (empty on any non-OK status).
pub fn run_query(words: &[u32]) -> QueryResponse {
    let req = match decode_query_request(words) {
        Ok(req) => req,
        Err(status) => {
            return QueryResponse {
                status,
                output: Vec::new(),
            }
        }
    };
    match dispatch(&req) {
        Ok(output) => QueryResponse {
            status: QUERY_STATUS_OK,
            output,
        },
        Err(status) => QueryResponse {
            status,
            output: Vec::new(),
        },
    }
}

/// Encode an SVGQ request blob (helper for tests and native callers; the JS
/// adapter builds the identical word layout).
pub fn encode_query_request(
    op: u32,
    flags: u32,
    args: &[u32],
    strings: &[&str],
) -> Vec<u32> {
    let arg_count = args.len();
    let pool_offset = QUERY_HEADER_WORDS + arg_count;
    let mut words: Vec<u32> = Vec::with_capacity(pool_offset);
    words.push(QUERY_MAGIC);
    words.push(QUERY_VERSION);
    words.push(0); // totalWords, patched below
    words.push(op);
    words.push(flags);
    words.push(arg_count as u32);
    words.push(strings.len() as u32);
    words.push(pool_offset as u32);
    words.extend_from_slice(args);
    for s in strings {
        let bytes = s.as_bytes();
        words.push(bytes.len() as u32);
        let mut i = 0usize;
        while i < bytes.len() {
            let mut chunk = [0u8; 4];
            let take = std::cmp::min(4, bytes.len() - i);
            chunk[..take].copy_from_slice(&bytes[i..i + take]);
            words.push(u32::from_le_bytes(chunk));
            i += 4;
        }
    }
    let total = words.len() as u32;
    words[2] = total;
    words
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_request_round_trip_and_rejections() {
        let words = encode_query_request(OP_PARSE_VIEW_BOX, 0, &[0], &["0 0 24 12"]);
        let resp = run_query(&words);
        assert_eq!(resp.status, QUERY_STATUS_OK);
        assert_eq!(resp.output.len(), 36);
        let present = u32::from_le_bytes(resp.output[0..4].try_into().unwrap());
        assert_eq!(present, 1);
        assert_eq!(
            f64::from_le_bytes(resp.output[4..12].try_into().unwrap()),
            0.0
        );
        assert_eq!(
            f64::from_le_bytes(resp.output[20..28].try_into().unwrap()),
            24.0
        );

        let mut bad = words.clone();
        bad[0] = 0;
        assert_eq!(run_query(&bad).status, QUERY_BAD_MAGIC);
        let mut bad = words.clone();
        bad[1] = 2;
        assert_eq!(run_query(&bad).status, QUERY_UNSUPPORTED_VERSION);
        let mut bad = words.clone();
        bad[2] = bad.len() as u32 + 1;
        assert_eq!(run_query(&bad).status, QUERY_TOTAL_WORDS_MISMATCH);
        let mut bad = words.clone();
        bad[3] = 999;
        assert_eq!(run_query(&bad).status, QUERY_UNKNOWN_OP);
        assert_eq!(run_query(&words[..4]).status, QUERY_TRUNCATED);
        assert_eq!(run_query(&[]).status, QUERY_TRUNCATED);

        let bad_utf8 = encode_query_request(OP_PARSE_VIEW_BOX, 0, &[0], &["0 0 1 1"]);
        let mut bad_utf8 = bad_utf8;
        // Corrupt a string byte to 0xFF (invalid UTF-8 lead byte).
        let last_word = *bad_utf8.last().unwrap();
        let mut bytes = last_word.to_le_bytes();
        bytes[0] = 0xff;
        *bad_utf8.last_mut().unwrap() = u32::from_le_bytes(bytes);
        assert_eq!(run_query(&bad_utf8).status, QUERY_INVALID_UTF8);
    }
}

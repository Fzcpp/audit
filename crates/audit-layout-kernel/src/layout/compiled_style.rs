// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;

use serde_json::Value;

use super::*;

type StyleKey = Cow<'static, str>;

#[derive(Clone, Copy, PartialEq, Eq)]
struct StyleSpan {
    start: u32,
    len: u32,
}

/// 原始样式值（仅用于 changed_mask 对拍与未编译键兜底，热布局路径不读）。
/// WasmBody9 快路径用 Span 引用 CompiledStyle.arena 内的连续字符串，解码零散分配。
#[allow(dead_code)]
#[derive(Clone, PartialEq)]
pub(crate) enum StyleRaw {
    Null,
    Str(Rc<str>),
    Span(u32, u32),
    Num(f64),
    Bool(bool),
    Other(Box<str>),
}

macro_rules! style_fields {
    ($($name:ident => $key:literal,)*) => {
        #[derive(Clone, Copy)]
        #[repr(usize)]
        pub(crate) enum Field { $($name,)* }
        const FIELD_COUNT: usize = [$(Field::$name,)*].len();
        const FIELD_SPECS: &[(Field, &str)] = &[$( (Field::$name, $key), )*];
        fn field_index(key: &str) -> Option<usize> {
            let mut lo = 0usize;
            let mut hi = FIELD_SORT_ORDER.len();
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                let candidate = FIELD_SORT_ORDER[mid] as usize;
                match FIELD_SPECS[candidate].1.as_bytes().cmp(key.as_bytes()) {
                    std::cmp::Ordering::Less => lo = mid + 1,
                    std::cmp::Ordering::Greater => hi = mid,
                    std::cmp::Ordering::Equal => return Some(candidate),
                }
            }
            None
        }
        /// Field 下标 → 该 key 在 FIELD_SPECS 全部 key 字典序中的 rank（测试校验用）。
        #[cfg(test)]
        const FIELD_SORT_RANK: [u16; FIELD_COUNT] = [23, 75, 11, 87, 52, 66, 65, 64, 63, 62, 61, 59, 60, 74, 73, 71, 72, 9, 7, 4, 6, 82, 76, 10, 56, 29, 14, 69, 70, 25, 28, 26, 27, 24, 53, 54, 1, 2, 0, 55, 68, 77, 17, 38, 15, 18, 16, 19, 50, 51, 49, 41, 40, 42, 45, 44, 48, 47, 39, 43, 46, 78, 5, 8, 12, 21, 20, 3, 85, 33, 58, 57, 88, 81, 79, 80, 86, 22, 30, 37, 35, 34, 36, 31, 32, 83, 13, 67, 84, 89];
        /// rank → Field 下标（typed 无 extra 时按此顺序直接产出有序 raw_pairs，免排序）。
        const FIELD_SORT_ORDER: [u16; FIELD_COUNT] = [38, 36, 37, 67, 19, 62, 20, 18, 63, 17, 23, 2, 64, 86, 26, 44, 46, 42, 45, 47, 66, 65, 77, 0, 33, 29, 31, 32, 30, 25, 78, 83, 84, 69, 81, 80, 82, 79, 43, 58, 52, 51, 53, 59, 55, 54, 60, 57, 56, 50, 48, 49, 4, 34, 35, 39, 24, 71, 70, 11, 12, 10, 9, 8, 7, 6, 5, 87, 40, 27, 28, 15, 16, 14, 13, 1, 22, 41, 61, 74, 75, 73, 21, 85, 88, 68, 76, 3, 72, 89];
    };
}

style_fields! {
    Display => "display",
    Position => "position",
    BoxSizing => "boxSizing",
    Width => "width",
    Height => "height",
    MinWidth => "minWidth",
    MinHeight => "minHeight",
    MaxWidth => "maxWidth",
    MaxHeight => "maxHeight",
    MarginTop => "marginTop",
    MarginRight => "marginRight",
    MarginBottom => "marginBottom",
    MarginLeft => "marginLeft",
    PaddingTop => "paddingTop",
    PaddingRight => "paddingRight",
    PaddingBottom => "paddingBottom",
    PaddingLeft => "paddingLeft",
    BorderTopWidth => "borderTopWidth",
    BorderRightWidth => "borderRightWidth",
    BorderBottomWidth => "borderBottomWidth",
    BorderLeftWidth => "borderLeftWidth",
    Top => "top",
    Right => "right",
    Bottom => "bottom",
    Left => "left",
    Float => "float",
    Clear => "clear",
    Overflow => "overflow",
    OverflowX => "overflowX",
    FlexDirection => "flexDirection",
    FlexWrap => "flexWrap",
    FlexGrow => "flexGrow",
    FlexShrink => "flexShrink",
    FlexBasis => "flexBasis",
    JustifyContent => "justifyContent",
    JustifyItems => "justifyItems",
    AlignItems => "alignItems",
    AlignSelf => "alignSelf",
    AlignContent => "alignContent",
    JustifySelf => "justifySelf",
    Order => "order",
    RowGap => "rowGap",
    ColumnGap => "columnGap",
    Gap => "gap",
    ColumnCount => "columnCount",
    ColumnWidth => "columnWidth",
    ColumnFill => "columnFill",
    Columns => "columns",
    GridTemplateColumns => "gridTemplateColumns",
    GridTemplateRows => "gridTemplateRows",
    GridTemplateAreas => "gridTemplateAreas",
    GridAutoFlow => "gridAutoFlow",
    GridAutoColumns => "gridAutoColumns",
    GridAutoRows => "gridAutoRows",
    GridColumnStart => "gridColumnStart",
    GridColumnEnd => "gridColumnEnd",
    GridRowStart => "gridRowStart",
    GridRowEnd => "gridRowEnd",
    GridArea => "gridArea",
    GridColumn => "gridColumn",
    GridRow => "gridRow",
    TableLayout => "tableLayout",
    BorderCollapse => "borderCollapse",
    BorderSpacing => "borderSpacing",
    CaptionSide => "captionSide",
    ContainerType => "containerType",
    ContainerName => "containerName",
    AspectRatio => "aspectRatio",
    WebkitLineClamp => "webkitLineClamp",
    FontSize => "fontSize",
    LineHeight => "lineHeight",
    LetterSpacing => "letterSpacing",
    WordSpacing => "wordSpacing",
    TextTransform => "textTransform",
    TextAlign => "textAlign",
    TextIndent => "textIndent",
    WhiteSpace => "whiteSpace",
    Direction => "direction",
    FontFamily => "fontFamily",
    FontWeight => "fontWeight",
    FontStyle => "fontStyle",
    FontStretch => "fontStretch",
    FontVariantNumeric => "fontVariantNumeric",
    FontFeatureSettings => "fontFeatureSettings",
    FontKerning => "fontKerning",
    VerticalAlign => "verticalAlign",
    ChWidth => "chWidth",
    Opacity => "opacity",
    Visibility => "visibility",
    ZIndex => "zIndex",
}

/// M466 prototype / M469: table-driven length cache slots (array instead of 19
/// named fields so finish_compile fills them in one loop; accessors use const indices).
#[derive(Clone, Copy)]
#[repr(usize)]
enum LengthSlot {
    LineHeight,
    Width,
    Height,
    MinWidth,
    MinHeight,
    MaxWidth,
    MaxHeight,
    Top,
    Right,
    Bottom,
    Left,
    ColumnWidth,
    ColumnGap,
    RowGap,
    FlexBasis,
    FlexGrow,
    FlexShrink,
    Order,
    TextIndent,
}
const LENGTH_SLOT_COUNT: usize = 19;
const LENGTH_FIELDS: [Field; LENGTH_SLOT_COUNT] = [
    Field::LineHeight,
    Field::Width,
    Field::Height,
    Field::MinWidth,
    Field::MinHeight,
    Field::MaxWidth,
    Field::MaxHeight,
    Field::Top,
    Field::Right,
    Field::Bottom,
    Field::Left,
    Field::ColumnWidth,
    Field::ColumnGap,
    Field::RowGap,
    Field::FlexBasis,
    Field::FlexGrow,
    Field::FlexShrink,
    Field::Order,
    Field::TextIndent,
];
const EDGE_FIELDS: [Field; 12] = [
    Field::MarginTop,
    Field::MarginRight,
    Field::MarginBottom,
    Field::MarginLeft,
    Field::PaddingTop,
    Field::PaddingRight,
    Field::PaddingBottom,
    Field::PaddingLeft,
    Field::BorderTopWidth,
    Field::BorderRightWidth,
    Field::BorderBottomWidth,
    Field::BorderLeftWidth,
];

#[inline(never)]
fn cached_edge_value(raw: &str, ch_width: f32) -> Option<f32> {
    if raw.is_empty() {
        return Some(0.0);
    }
    cached_edge_value_nonempty(raw, ch_width)
}

#[inline(never)]
fn cached_edge_value_nonempty(raw: &str, ch_width: f32) -> Option<f32> {
    if raw.contains('%') || style::contains_sub(raw, "em") || style::contains_ch_unit(raw) {
        return None;
    }
    Some(style::resolved(raw, 0.0, 0.0, ch_width).unwrap_or(0.0))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum FsPx {
    Resolved(u32),
    Raw(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum FsField<T> {
    Value(T),
    Raw(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FsStyleField {
    /// 0 = normal, 1 = italic, 2 = oblique, 3 = raw unresolved
    kind: u8,
    angle_bits: Option<u32>,
    raw: String,
}

impl FsStyleField {
    fn normal() -> Self {
        Self { kind: 0, angle_bits: None, raw: String::new() }
    }
}

/// 字体 shaping 签名：字段语义与 src/text/font-signature.js 的 L2FS1 元组 1:1。
/// key 是 UTF-8 规范 JSON tuple（无 "|" 拼接），与 JS FontSignature.key / keyBytes 同字节。
#[allow(dead_code)]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct FontSignature {
    pub(crate) family: Rc<Vec<String>>,
    pub(crate) size_bits: Option<u32>,
    pub(crate) size_raw: String,
    pub(crate) weight: Option<u16>,
    pub(crate) weight_raw: String,
    pub(crate) style_kind: u8,
    pub(crate) style_angle_bits: Option<u32>,
    pub(crate) style_raw: String,
    pub(crate) stretch_bits: Option<u32>,
    pub(crate) stretch_raw: String,
    pub(crate) letter_spacing_bits: Option<u32>,
    pub(crate) letter_spacing_raw: String,
    pub(crate) word_spacing_bits: Option<u32>,
    pub(crate) word_spacing_raw: String,
    pub(crate) text_transform: String,
    pub(crate) text_transform_raw: String,
    pub(crate) variant_numeric: Vec<String>,
    pub(crate) variant_numeric_raw: String,
    pub(crate) feature_entries: Vec<(String, String)>,
    pub(crate) feature_raw: String,
    pub(crate) kerning: String,
    pub(crate) kerning_raw: String,
    pub(crate) direction: String,
    pub(crate) direction_raw: String,
    pub(crate) extra: Vec<String>,
    pub(crate) optional: Vec<String>,
    pub(crate) unresolved: Vec<String>,
    pub(crate) unsupported: Vec<String>,
    pub(crate) key: Vec<u8>,
}

/// 与 split_whitespace + join(" ") 语义一致；输入已规范时借用零分配。
/// M415: ASCII fast path (normalized inputs borrow without Unicode iterator work);
/// allocation/Unicode collapse moved to a cold outlined helper.
#[inline(never)]
fn fs_trim_collapse_cow(value: &str) -> Cow<'_, str> {
    let bytes = value.as_bytes();
    if bytes.is_ascii() {
        let mut start = 0usize;
        let mut end = bytes.len();
        while start < end && style::is_ascii_ws(bytes[start]) { start += 1; }
        while end > start && style::is_ascii_ws(bytes[end - 1]) { end -= 1; }
        let mut prev_ws = false;
        let mut normalized = true;
        let mut i = start;
        while i < end {
            if style::is_ascii_ws(bytes[i]) {
                if prev_ws || bytes[i] != b' ' { normalized = false; break; }
                prev_ws = true;
            } else {
                prev_ws = false;
            }
            i += 1;
        }
        if normalized {
            return Cow::Borrowed(&value[start..end]);
        }
    }
    Cow::Owned(fs_trim_collapse_owned(value))
}

#[cold]
#[inline(never)]
fn fs_trim_collapse_owned(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut first = true;
    for word in value.split_whitespace() {
        if !first { out.push(' '); }
        first = false;
        out.push_str(word);
    }
    out
}

#[inline(never)]
fn fs_ascii_lowercase_cow(value: Cow<'_, str>) -> Cow<'_, str> {
    if value.bytes().any(|byte| byte.is_ascii_uppercase()) {
        Cow::Owned(value.to_ascii_lowercase())
    } else {
        value
    }
}

fn fs_ends_with_ignore_ascii_case(text: &str, suffix: &str) -> bool {
    let text = text.as_bytes();
    let suffix = suffix.as_bytes();
    text.len() >= suffix.len() && text[text.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}

#[inline(never)]
fn fs_is_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() { return false; }
    let mut i = 0usize;
    if bytes[i] == b'+' || bytes[i] == b'-' { i += 1; }
    let mut digits = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; digits += 1; }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; digits += 1; }
    }
    if digits == 0 { return false; }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') { i += 1; }
        let mut exp_digits = 0usize;
        while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; exp_digits += 1; }
        if exp_digits == 0 { return false; }
    }
    i == bytes.len()
}

#[inline(never)]
fn fs_parse_number(text: &str) -> Option<f64> {
    if !fs_is_number(text) { return None; }
    let bytes = text.as_bytes();
    if bytes.len() <= 15 && bytes.iter().all(|b| b.is_ascii_digit()) {
        let mut value: u64 = 0;
        for &b in bytes { value = value * 10 + u64::from(b - b'0'); }
        return Some(value as f64);
    }
    crate::layout::numparse::parse_f64(text).ok().filter(|value| value.is_finite())
}

fn fs_f32_bits(value: f32) -> u32 {
    if value == 0.0 { 0 } else { value.to_bits() }
}

/// 入参必须已 fs_trim_collapse。
/// M415: lowercase integer `NNpx` fast path; the arbitrary-number/suffix branch is
/// outlined cold so its numparse f64 fast path / cold std fallback is not compiled for the common case.
fn fs_parse_px(normalized: &str) -> FsPx {
    let bytes = normalized.as_bytes();
    if bytes.len() >= 3 && bytes.len() <= 17 && bytes[bytes.len() - 2] == b'p' && bytes[bytes.len() - 1] == b'x' {
        let number = &bytes[..bytes.len() - 2];
        if number.len() <= 15 && number.iter().all(|b| b.is_ascii_digit()) {
            let mut value: u64 = 0;
            for &b in number { value = value * 10 + u64::from(b - b'0'); }
            return FsPx::Resolved(fs_f32_bits(value as f32));
        }
    }
    fs_parse_px_slow(normalized)
}

#[cold]
#[inline(never)]
fn fs_parse_px_slow(normalized: &str) -> FsPx {
    if normalized.is_empty() { return FsPx::Raw(String::new()); }
    let bytes = normalized.as_bytes();
    let has_px_suffix = bytes.len() >= 2
        && (bytes[bytes.len() - 2] == b'p' || bytes[bytes.len() - 2] == b'P')
        && (bytes[bytes.len() - 1] == b'x' || bytes[bytes.len() - 1] == b'X');
    let number_part = if has_px_suffix {
        let prefix = style::trim_ws(&normalized[..normalized.len() - 2]);
        if fs_is_number(prefix) { Some(prefix) } else { None }
    } else if fs_is_number(normalized) {
        Some(normalized)
    } else {
        None
    };
    if let Some(text) = number_part {
        if let Some(number) = fs_parse_number(text) {
            return FsPx::Resolved(fs_f32_bits(number as f32));
        }
    }
    FsPx::Raw(normalized.to_string())
}

fn fs_is_generic_family(token: &str) -> bool {
    const GENERIC: [&str; 13] = [
        "sans-serif", "serif", "monospace", "cursive", "fantasy", "system-ui",
        "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded", "math", "emoji", "fangsong",
    ];
    GENERIC.iter().any(|item| token.eq_ignore_ascii_case(item))
}

fn fs_push_family_token(part: String, tokens: &mut Vec<String>) {
    if part.is_empty() { return; }
    let whole = match fs_trim_collapse_cow(&part) {
        Cow::Borrowed(text) => text.len() == part.len(),
        Cow::Owned(_) => false,
    };
    let mut token = if whole { part } else { fs_trim_collapse_cow(&part).into_owned() };
    if token.is_empty() { return; }
    if fs_is_generic_family(&token) {
        token.make_ascii_lowercase();
        tokens.push(token);
    } else {
        tokens.push(token);
    }
}

const FAMILY_CACHE_LIMIT: usize = 16;

thread_local! {
    static FAMILY_PARSE_CACHE: RefCell<Vec<(String, Rc<Vec<String>>)>> = const { RefCell::new(Vec::new()) };
}

#[inline(never)]
fn cached_parse_family(raw: &str) -> Rc<Vec<String>> {
    let hit = FAMILY_PARSE_CACHE.with(|cell| {
        let cache = cell.borrow();
        for (key, value) in cache.iter().rev() {
            if key.as_str() == raw { return Some(Rc::clone(value)); }
        }
        None
    });
    if let Some(hit) = hit { return hit; }
    let parsed = Rc::new(fs_parse_family(raw));
    FAMILY_PARSE_CACHE.with(|cell| {
        let mut cache = cell.borrow_mut();
        if cache.len() >= FAMILY_CACHE_LIMIT { cache.remove(0); }
        cache.push((raw.to_string(), Rc::clone(&parsed)));
    });
    parsed
}

#[inline(never)]
fn fs_parse_family(raw: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::with_capacity(6);
    let mut current = String::with_capacity(32);
    let mut quote: Option<char> = None;
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                } else {
                    current.push(ch);
                }
                continue;
            }
            if ch == q {
                quote = None;
                continue;
            }
            current.push(ch);
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            continue;
        }
        if ch == ',' {
            let finished = std::mem::replace(&mut current, String::with_capacity(32));
            fs_push_family_token(finished, &mut tokens);
            continue;
        }
        current.push(ch);
    }
    fs_push_family_token(current, &mut tokens);
    if tokens.is_empty() { tokens.push("sans-serif".to_string()); }
    tokens
}

#[inline(never)]
fn fs_parse_weight(raw: &str) -> FsField<u16> {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() { return FsField::Value(400); }
    if normalized.eq_ignore_ascii_case("normal") { return FsField::Value(400); }
    if normalized.eq_ignore_ascii_case("bold") { return FsField::Value(700); }
    if let Some(number) = fs_parse_number(&normalized) {
        let clamped = (number.round() as i64).clamp(1, 1000) as u16;
        return FsField::Value(clamped);
    }
    FsField::Raw(normalized.into_owned())
}

#[inline(never)]
fn fs_parse_angle_bits(raw: &str) -> Option<u32> {
    let normalized = fs_trim_collapse_cow(raw);
    let suffixes = [("deg", 1u8), ("grad", 2), ("rad", 3), ("turn", 4)];
    for (suffix, kind) in suffixes {
        if fs_ends_with_ignore_ascii_case(&normalized, suffix) {
            let prefix = style::trim_ws(&normalized[..normalized.len() - suffix.len()]);
            let number = fs_parse_number(prefix)?;
            let degrees = match kind {
                1 => number,
                2 => number * 0.9,
                3 => number * 180.0 / std::f64::consts::PI,
                _ => number * 360.0,
            };
            return Some(fs_f32_bits(degrees as f32));
        }
    }
    None
}

#[inline(never)]
fn fs_parse_style(raw: &str) -> FsStyleField {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() { return FsStyleField::normal(); }
    if normalized.eq_ignore_ascii_case("normal") {
        return FsStyleField::normal();
    }
    if normalized.eq_ignore_ascii_case("italic") {
        return FsStyleField { kind: 1, angle_bits: None, raw: String::new() };
    }
    if normalized.eq_ignore_ascii_case("oblique") {
        return FsStyleField { kind: 2, angle_bits: None, raw: String::new() };
    }
    if normalized.len() >= 7 && normalized.as_bytes()[..7].eq_ignore_ascii_case(b"oblique") {
        let rest = style::trim_ws(&normalized[7..]);
        if !rest.is_empty() {
            if let Some(bits) = fs_parse_angle_bits(rest) {
                return FsStyleField { kind: 2, angle_bits: Some(bits), raw: String::new() };
            }
        }
    }
    FsStyleField { kind: 3, angle_bits: None, raw: normalized.into_owned() }
}

#[inline(never)]
fn fs_parse_stretch(raw: &str) -> FsField<u32> {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() { return FsField::Value(fs_f32_bits(100.0)); }
    let keyword = if normalized.eq_ignore_ascii_case("ultra-condensed") { Some(50.0f64) }
        else if normalized.eq_ignore_ascii_case("extra-condensed") { Some(62.5) }
        else if normalized.eq_ignore_ascii_case("condensed") { Some(75.0) }
        else if normalized.eq_ignore_ascii_case("semi-condensed") { Some(87.5) }
        else if normalized.eq_ignore_ascii_case("normal") { Some(100.0) }
        else if normalized.eq_ignore_ascii_case("semi-expanded") { Some(112.5) }
        else if normalized.eq_ignore_ascii_case("expanded") { Some(125.0) }
        else if normalized.eq_ignore_ascii_case("extra-expanded") { Some(150.0) }
        else if normalized.eq_ignore_ascii_case("ultra-expanded") { Some(200.0) }
        else { None };
    if let Some(value) = keyword {
        return FsField::Value(fs_f32_bits(value as f32));
    }
    if normalized.ends_with('%') {
        let prefix = style::trim_ws(&normalized[..normalized.len() - 1]);
        if let Some(number) = fs_parse_number(prefix) {
            return FsField::Value(fs_f32_bits(number as f32));
        }
    }
    FsField::Raw(normalized.into_owned())
}

#[inline(never)]
fn fs_parse_spacing(raw: &str) -> FsField<u32> {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() || normalized.eq_ignore_ascii_case("normal") {
        return FsField::Value(0);
    }
    match fs_parse_px(&normalized) {
        FsPx::Resolved(bits) => FsField::Value(bits),
        FsPx::Raw(raw) => FsField::Raw(raw),
    }
}

#[inline(never)]
fn fs_parse_enum(raw: &str, default: &str, allowed: &[&str]) -> FsField<String> {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() {
        return FsField::Value(default.to_string());
    }
    if let Some(item) = allowed.iter().find(|item| normalized.eq_ignore_ascii_case(item)) {
        return FsField::Value((*item).to_string());
    }
    FsField::Raw(normalized.into_owned())
}

#[inline(never)]
fn fs_sort_strings(items: &mut [String]) {
    let mut i = 1usize;
    while i < items.len() {
        let mut j = i;
        while j > 0 && items[j - 1] > items[j] {
            items.swap(j - 1, j);
            j -= 1;
        }
        i += 1;
    }
}

#[inline(never)]
fn fs_parse_variant_numeric(raw: &str) -> (Vec<String>, bool, String) {
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() || normalized.eq_ignore_ascii_case("normal") {
        return (Vec::new(), false, String::new());
    }
    let mut tokens: Vec<String> = Vec::new();
    let mut unresolved = false;
    for token in normalized.split_whitespace() {
        if token.eq_ignore_ascii_case("normal") {
            unresolved = true;
            continue;
        }
        let mapped = if token.eq_ignore_ascii_case("tnum") { Some("tabular-nums") }
            else if token.eq_ignore_ascii_case("lnum") { Some("lining-nums") }
            else if token.eq_ignore_ascii_case("onum") { Some("oldstyle-nums") }
            else if token.eq_ignore_ascii_case("pnum") { Some("proportional-nums") }
            else if token.eq_ignore_ascii_case("zero") { Some("slashed-zero") }
            else if token.eq_ignore_ascii_case("ordn") { Some("ordinal") }
            else if token.eq_ignore_ascii_case("frac") { Some("diagonal-fractions") }
            else if token.eq_ignore_ascii_case("afrc") { Some("stacked-fractions") }
            else { None };
        if let Some(mapped) = mapped {
            tokens.push(mapped.to_string());
            continue;
        }
        let lower = token.to_ascii_lowercase();
        if !matches!(
            lower.as_str(),
            "ordinal" | "slashed-zero" | "lining-nums" | "oldstyle-nums" | "proportional-nums"
                | "tabular-nums" | "diagonal-fractions" | "stacked-fractions" | "small-caps"
        ) {
            unresolved = true;
        }
        tokens.push(lower);
    }
    if tokens.len() > 1 { fs_sort_strings(&mut tokens); }
    tokens.dedup();
    let raw = if unresolved { normalized.into_owned() } else { String::new() };
    (tokens, unresolved, raw)
}

#[inline(never)]
fn fs_normalize_feature_value(raw: &str) -> Option<String> {
    let lower = style::trim_ws(raw).to_ascii_lowercase();
    if lower.is_empty() || lower == "on" || lower == "1" { return Some("1".to_string()); }
    if lower == "off" || lower == "0" { return Some("0".to_string()); }
    if let Ok(value) = lower.parse::<i64>() {
        return Some(fs_i64_to_string(value));
    }
    None
}

fn fs_i64_to_string(value: i64) -> String {
    let mut out = String::with_capacity(20);
    if value < 0 { out.push('-'); }
    let mut magnitude = value.unsigned_abs();
    let mut buf = [0u8; 20];
    let mut len = 0usize;
    loop {
        buf[len] = b'0' + (magnitude % 10) as u8;
        len += 1;
        magnitude /= 10;
        if magnitude == 0 { break; }
    }
    while len > 0 {
        len -= 1;
        out.push(buf[len] as char);
    }
    out
}

fn fs_is_signed_integer(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() { return false; }
    let start = if bytes[0] == b'+' || bytes[0] == b'-' { 1 } else { 0 };
    if start >= bytes.len() { return false; }
    bytes[start..].iter().all(|byte| byte.is_ascii_digit())
}

#[inline(never)]
fn fs_parse_features(raw: &str) -> FsField<Vec<(String, String)>> {
    if raw.is_empty() || raw.eq_ignore_ascii_case("normal") {
        return FsField::Value(Vec::new());
    }
    let normalized = fs_trim_collapse_cow(raw);
    if normalized.is_empty() || normalized.eq_ignore_ascii_case("normal") {
        return FsField::Value(Vec::new());
    }
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    let mut unresolved = false;
    for part in normalized.split(',') {
        let piece = style::trim_ws(part);
        if piece.is_empty() { continue; }
        let chars: Vec<char> = piece.chars().collect();
        let first = chars[0];
        let (tag, rest) = if first == '"' || first == '\'' {
            let close = chars.iter().skip(1).position(|&ch| ch == first);
            match close {
                Some(offset) => {
                    let close_index = offset + 1;
                    let tag: String = chars[1..close_index].iter().collect();
                    let rest: String = chars[close_index + 1..].iter().collect();
                    (tag, style::trim_ws(&rest).to_string())
                }
                None => { unresolved = true; break; }
            }
        } else {
            let mut split = piece.splitn(2, char::is_whitespace);
            let tag = split.next().unwrap_or("").to_string();
            let rest = style::trim_ws(split.next().unwrap_or("")).to_string();
            (tag, rest)
        };
        if tag.is_empty() || tag.chars().any(|ch| ch.is_whitespace() || ch == '"' || ch == '\'')
            || tag.contains('\'')
        {
            unresolved = true;
            break;
        }
        let value = if rest.is_empty() {
            "1".to_string()
        } else if fs_is_signed_integer(style::trim_ws(&rest)) {
            fs_normalize_feature_value(style::trim_ws(&rest)).unwrap_or_default()
        } else {
            match fs_normalize_feature_value(&rest) {
                Some(value) => value,
                None => { unresolved = true; break; }
            }
        };
        if value.is_empty() { unresolved = true; break; }
        map.insert(tag, value);
    }
    if unresolved {
        return FsField::Raw(normalized.into_owned());
    }
    FsField::Value(map.into_iter().collect())
}

fn key_value_string(key: &str, value: &str) -> String {
    let mut out = String::with_capacity(key.len() + 1 + value.len());
    out.push_str(key);
    out.push('=');
    out.push_str(value);
    out
}

/// M415: keep the compact UTF-16 loop; \uXXXX escape emission is outlined cold.
fn fs_push_quote(out: &mut String, text: &str) {
    out.push('"');
    for unit in text.encode_utf16() {
        if unit == 0x22 {
            out.push_str("\\\"");
        } else if unit == 0x5c {
            out.push_str("\\\\");
        } else if (0x20..=0x7e).contains(&unit) {
            out.push(unit as u8 as char);
        } else {
            fs_push_quote_escaped_unit(out, unit);
        }
    }
    out.push('"');
}

#[cold]
#[inline(never)]
fn fs_push_quote_escaped_unit(out: &mut String, unit: u16) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push_str("\\u");
    out.push(HEX[((unit >> 12) & 0xF) as usize] as char);
    out.push(HEX[((unit >> 8) & 0xF) as usize] as char);
    out.push(HEX[((unit >> 4) & 0xF) as usize] as char);
    out.push(HEX[(unit & 0xF) as usize] as char);
}

#[inline(never)]
fn fs_push_raw_pair(out: &mut String, raw: &str) {
    out.push_str("[\"raw\",");
    fs_push_quote(out, raw);
    out.push(']');
}

fn fs_push_str_array(out: &mut String, items: &[String]) {
    out.push('[');
    for (index, item) in items.iter().enumerate() {
        if index > 0 { out.push(','); }
        fs_push_quote(out, item);
    }
    out.push(']');
}

fn fs_push_tagged_bits(out: &mut String, tag: &str, field: &FsField<u32>) {
    match field {
        FsField::Value(bits) => {
            out.push_str("[\"");
            out.push_str(tag);
            out.push_str("\",");
            crate::style::push_u32_dec(out, *bits);
            out.push(']');
        }
        FsField::Raw(raw) => fs_push_raw_pair(out, raw),
    }
}

fn fs_push_weight_rep(out: &mut String, field: &FsField<u16>) {
    match field {
        FsField::Value(weight) => {
            out.push_str("[\"w\",");
            crate::style::push_u32_dec(out, *weight as u32);
            out.push(']');
        }
        FsField::Raw(raw) => fs_push_raw_pair(out, raw),
    }
}

fn fs_push_style_rep(out: &mut String, field: &FsStyleField) {
    match field.kind {
        0 => out.push_str("[\"n\"]"),
        1 => out.push_str("[\"i\"]"),
        2 => {
            if let Some(bits) = field.angle_bits {
                out.push_str("[\"o\",");
                crate::style::push_u32_dec(out, bits);
                out.push(']');
            } else {
                out.push_str("[\"o\"]");
            }
        }
        _ => fs_push_raw_pair(out, &field.raw),
    }
}

fn fs_push_keyword_rep(out: &mut String, field: &FsField<String>) {
    match field {
        FsField::Value(value) => fs_push_quote(out, value),
        FsField::Raw(raw) => fs_push_raw_pair(out, raw),
    }
}

fn fs_push_feature_rep(out: &mut String, field: &FsField<Vec<(String, String)>>) {
    match field {
        FsField::Value(entries) => {
            out.push_str("[\"entries\"");
            for (tag, value) in entries {
                out.push(',');
                // Feature entries use a single space separator
                // (`format!("{} {}", tag, value)`), matching the JS oracle
                // (`tag + ' ' + value`); the '=' form is only for extras.
                let mut entry = String::with_capacity(tag.len() + 1 + value.len());
                entry.push_str(tag);
                entry.push(' ');
                entry.push_str(value);
                fs_push_quote(out, &entry);
            }
            out.push(']');
        }
        FsField::Raw(raw) => fs_push_raw_pair(out, raw),
    }
}

struct FontSignatureCacheEntry {
    fingerprint: u64,
    packed: Vec<u8>,
    signature: Rc<FontSignature>,
    font_metrics_id: u32,
}

const FONT_SIGNATURE_CACHE_LIMIT: usize = 32;
const FONT_SIGNATURE_EXTRA_KEYS: [&str; 7] = [
    "writingMode", "textOrientation", "unicodeBidi", "lang",
    "opticalSizing", "variationSettings", "synthesis",
];

thread_local! {
    static FONT_SIGNATURE_CACHE: RefCell<Vec<FontSignatureCacheEntry>> = const { RefCell::new(Vec::new()) };
}

const FONT_INPUT_FIELDS: [Field; 12] = [
    Field::FontFamily,
    Field::FontSize,
    Field::FontWeight,
    Field::FontStyle,
    Field::FontStretch,
    Field::LetterSpacing,
    Field::WordSpacing,
    Field::TextTransform,
    Field::FontVariantNumeric,
    Field::FontFeatureSettings,
    Field::FontKerning,
    Field::Direction,
];

fn font_signature_inputs(style: &CompiledStyle) -> [&str; 19] {
    let mut inputs: [&str; 19] = [""; 19];
    for (slot, field) in inputs[..12].iter_mut().zip(FONT_INPUT_FIELDS) {
        *slot = style.get(field);
    }
    if style.has_extra_keys {
        inputs[12..].copy_from_slice(&font_signature_extra_inputs(style));
    }
    inputs
}

#[inline(never)]
fn font_signature_extra_inputs<'a>(style: &'a CompiledStyle) -> [&'a str; 7] {
    let mut extra: [&str; 7] = [""; 7];
    for (slot, key) in extra.iter_mut().zip(FONT_SIGNATURE_EXTRA_KEYS) {
        *slot = style.extra_raw(key);
    }
    extra
}

#[inline(never)]
fn fs_fingerprint_chunks(bytes: &[u8], mut hash: u64) -> u64 {
    for chunk in bytes.chunks_exact(8) {
        let word = u64::from_le_bytes(chunk.try_into().unwrap());
        hash ^= word;
        hash = hash.wrapping_mul(0x94d049bb133111eb).rotate_left(27);
    }
    hash
}

fn font_inputs_fingerprint(inputs: &[&str; 19]) -> u64 {
    let mut hash: u64 = 0x9e3779b97f4a7c15;
    for input in inputs {
        let bytes = input.as_bytes();
        hash ^= bytes.len() as u64;
        hash = hash.wrapping_mul(0xbf58476d1ce4e5b9);
        if bytes.len() >= 8 {
            hash = fs_fingerprint_chunks(bytes, hash);
        }
        let rem = &bytes[bytes.len() & !7usize..];
        if !rem.is_empty() {
            let mut tail = [0u8; 8];
            tail[..rem.len()].copy_from_slice(rem);
            hash ^= u64::from_le_bytes(tail);
            hash = hash.wrapping_mul(0x94d049bb133111eb).rotate_left(31);
        }
    }
    hash ^= hash >> 33;
    hash = hash.wrapping_mul(0xff51afd7ed558ccd);
    hash ^ (hash >> 33)
}

fn packed_inputs_equal(packed: &[u8], inputs: &[&str; 19]) -> bool {
    let mut pos = 0usize;
    for input in inputs {
        if pos + 4 > packed.len() { return false; }
        let len = u32::from_le_bytes([packed[pos], packed[pos + 1], packed[pos + 2], packed[pos + 3]]) as usize;
        pos += 4;
        if len != input.len() || packed.len() - pos < len { return false; }
        if &packed[pos..pos + len] != input.as_bytes() { return false; }
        pos += len;
    }
    pos == packed.len()
}

/// WasmBody9：复用同字体输入组合的 FontSignature 与 font_metrics_id，避免重复解析与哈希。
/// 指纹先筛候选，再按长度前缀打包字节精确比对；命中/未命中路径均不按输入串逐项分配。
fn cached_font_signature(style: &CompiledStyle) -> (Rc<FontSignature>, u32) {
    let inputs = font_signature_inputs(style);
    let fingerprint = font_inputs_fingerprint(&inputs);
    let hit = FONT_SIGNATURE_CACHE.with(|cell| {
        let cache = cell.borrow();
        for entry in cache.iter().rev() {
            if entry.fingerprint == fingerprint && packed_inputs_equal(&entry.packed, &inputs) {
                return Some((Rc::clone(&entry.signature), entry.font_metrics_id));
            }
        }
        None
    });
    if let Some(hit) = hit { return hit; }
    let signature = compile_font_signature(style);
    let font_metrics_id = fnv1a32(&signature.key);
    let signature = Rc::new(signature);
    let mut packed: Vec<u8> = Vec::with_capacity(16 + inputs.iter().map(|input| input.len() + 4).sum::<usize>());
    for input in &inputs {
        packed.extend_from_slice(&(input.len() as u32).to_le_bytes());
        packed.extend_from_slice(input.as_bytes());
    }
    FONT_SIGNATURE_CACHE.with(|cell| {
        let mut cache = cell.borrow_mut();
        if cache.len() >= FONT_SIGNATURE_CACHE_LIMIT { fs_font_cache_evict_oldest(&mut cache); }
        cache.push(FontSignatureCacheEntry {
            fingerprint,
            packed,
            signature: Rc::clone(&signature),
            font_metrics_id,
        });
    });
    (signature, font_metrics_id)
}

#[inline(never)]
fn fs_font_cache_evict_oldest(cache: &mut Vec<FontSignatureCacheEntry>) {
    cache.remove(0);
}

const FS_UNRESOLVED_SIZE: u32 = 1 << 0;
const FS_UNRESOLVED_WEIGHT: u32 = 1 << 1;
const FS_UNRESOLVED_STYLE: u32 = 1 << 2;
const FS_UNRESOLVED_STRETCH: u32 = 1 << 3;
const FS_UNRESOLVED_LETTER_SPACING: u32 = 1 << 4;
const FS_UNRESOLVED_WORD_SPACING: u32 = 1 << 5;
const FS_UNRESOLVED_TEXT_TRANSFORM: u32 = 1 << 6;
const FS_UNRESOLVED_VARIANT_NUMERIC: u32 = 1 << 7;
const FS_UNRESOLVED_FEATURE_SETTINGS: u32 = 1 << 8;
const FS_UNRESOLVED_KERNING: u32 = 1 << 9;
const FS_UNRESOLVED_DIRECTION: u32 = 1 << 10;

#[inline(never)]
fn fs_font_extra_fields(style: &CompiledStyle) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut extra: Vec<String> = Vec::new();
    let mut optional: Vec<String> = Vec::new();
    let mut unsupported: Vec<String> = Vec::new();
    let raw_writing_mode = style.extra_raw("writingMode");
    if !raw_writing_mode.is_empty() {
        let writing_mode = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_writing_mode));
        if !writing_mode.is_empty() && writing_mode != "horizontal-tb" {
            extra.push(key_value_string("writingMode", writing_mode.as_ref()));
        }
    }
    let raw_text_orientation = style.extra_raw("textOrientation");
    if !raw_text_orientation.is_empty() {
        let text_orientation = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_text_orientation));
        if !text_orientation.is_empty() && text_orientation != "mixed" {
            extra.push(key_value_string("textOrientation", text_orientation.as_ref()));
        }
    }
    let raw_unicode_bidi = style.extra_raw("unicodeBidi");
    if !raw_unicode_bidi.is_empty() {
        let unicode_bidi = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_unicode_bidi));
        if !unicode_bidi.is_empty() && unicode_bidi != "normal" {
            extra.push(key_value_string("unicodeBidi", unicode_bidi.as_ref()));
        }
    }
    if extra.len() > 1 { fs_sort_strings(&mut extra); }
    let raw_lang = style.extra_raw("lang");
    if !raw_lang.is_empty() {
        let lang = fs_trim_collapse_cow(raw_lang);
        if !lang.is_empty() {
            optional.push(key_value_string("lang", fs_ascii_lowercase_cow(lang).as_ref()));
            unsupported.push("lang".to_string());
        }
    }
    let raw_optical_sizing = style.extra_raw("opticalSizing");
    if !raw_optical_sizing.is_empty() {
        let optical_sizing = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_optical_sizing));
        if !optical_sizing.is_empty() && optical_sizing != "auto" {
            optional.push(key_value_string("opticalSizing", optical_sizing.as_ref()));
            unsupported.push("opticalSizing".to_string());
        }
    }
    let raw_variation_settings = style.extra_raw("variationSettings");
    if !raw_variation_settings.is_empty() {
        let variation_settings = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_variation_settings));
        if !variation_settings.is_empty() {
            optional.push(key_value_string("variationSettings", variation_settings.as_ref()));
            unsupported.push("variationSettings".to_string());
        }
    }
    let raw_synthesis = style.extra_raw("synthesis");
    if !raw_synthesis.is_empty() {
        let synthesis = fs_ascii_lowercase_cow(fs_trim_collapse_cow(raw_synthesis));
        if !synthesis.is_empty() && synthesis != "weight style" {
            optional.push(key_value_string("synthesis", synthesis.as_ref()));
            unsupported.push("synthesis".to_string());
        }
    }
    if optional.len() > 1 { fs_sort_strings(&mut optional); }
    if unsupported.len() > 1 { fs_sort_strings(&mut unsupported); }
    (extra, optional, unsupported)
}

const FS_UNRESOLVED_NAMES: [&str; 11] = [
    "size", "weight", "style", "stretch", "letterSpacing", "wordSpacing",
    "textTransform", "variantNumeric", "featureSettings", "kerning", "direction",
];

#[inline(never)]
fn fs_font_unresolved_names(mask: u32) -> Vec<String> {
    let mut unresolved: Vec<String> = Vec::new();
    for (index, name) in FS_UNRESOLVED_NAMES.iter().enumerate() {
        if mask & (1u32 << index) != 0 { unresolved.push((*name).to_string()); }
    }
    if unresolved.len() > 1 { fs_sort_strings(&mut unresolved); }
    unresolved
}

#[inline(never)]
fn compile_font_signature(style: &CompiledStyle) -> FontSignature {
    if !style.has_extra_keys && font_signature_is_default_shaped(style) {
        return compile_default_font_signature(style);
    }
    compile_font_signature_general(style)
}

/// All non-size font inputs are absent/default and there are no extra keys: the signature can
/// be built from the static default template instead of parsing the 10 optional font properties.
#[inline]
fn font_field_empty_or_normal(style: &CompiledStyle, field: Field) -> bool {
    match style.fields[field as usize] {
        None => true,
        Some(span) => style.arena_slice(span).eq_ignore_ascii_case("normal"),
    }
}

#[inline]
fn font_signature_is_default_shaped(style: &CompiledStyle) -> bool {
    style.fields[Field::FontFamily as usize].is_none()
        && style.fields[Field::FontWeight as usize].is_none()
        && font_field_empty_or_normal(style, Field::FontStyle)
        && style.fields[Field::FontStretch as usize].is_none()
        && font_field_empty_or_normal(style, Field::LetterSpacing)
        && font_field_empty_or_normal(style, Field::WordSpacing)
        && style.fields[Field::TextTransform as usize].is_none()
        && font_field_empty_or_normal(style, Field::FontVariantNumeric)
        && font_field_empty_or_normal(style, Field::FontFeatureSettings)
        && style.fields[Field::FontKerning as usize].is_none()
        && style.fields[Field::Direction as usize].is_none()
}

/// Sorted uint decimal formatting for the fixed template's numeric fields (avoids pulling the
/// full font key helpers into the touched set for the default-shape path).
#[inline]
fn push_u32_decimal(out: &mut String, mut value: u32) {
    let mut buffer = [0u8; 10];
    let mut len = 0usize;
    loop {
        buffer[len] = b'0' + (value % 10) as u8;
        len += 1;
        value /= 10;
        if value == 0 { break; }
    }
    while len > 0 {
        len -= 1;
        out.push(buffer[len] as char);
    }
}

/// M458: measured skip — default-shaped styles in the frozen 241-node scene all
/// carry a non-empty fontSize, so outlining the default size parse and
/// fs_parse_px moved touched helpers into the executed set (+496 B touched
/// codesize) on top of M415's already-cold general/rare sub-parsers.
fn compile_default_font_signature(style: &CompiledStyle) -> FontSignature {
    let raw_size = style.get(Field::FontSize);
    let size_field = if raw_size.is_empty() {
        FsField::Value(fs_f32_bits(16.0))
    } else {
        let size_raw_input = if raw_size.is_ascii() && !raw_size.bytes().any(style::is_ascii_ws) {
            Cow::Borrowed(raw_size)
        } else {
            fs_trim_collapse_cow(raw_size)
        };
        if size_raw_input.is_empty() {
            FsField::Value(fs_f32_bits(16.0))
        } else {
            match fs_parse_px(size_raw_input.as_ref()) {
                FsPx::Resolved(bits) => FsField::Value(bits),
                FsPx::Raw(raw) => FsField::Raw(raw),
            }
        }
    };
    let mut key = String::with_capacity(160);
    key.push_str("[\"L2FS1\",[\"sans-serif\"],");
    match size_field {
        FsField::Value(bits) => {
            key.push_str("[\"px\",");
            push_u32_decimal(&mut key, bits);
            key.push(']');
        }
        FsField::Raw(ref raw) => fs_push_raw_pair(&mut key, raw),
    }
    key.push_str(",[\"w\",400],[\"n\"],[\"pct\",1120403456],[\"px\",0],[\"px\",0],\"none\",[],[\"entries\"],\"auto\",\"ltr\",[],[]]");
    let (size_bits, size_raw) = match size_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let unresolved = if size_bits.is_none() { fs_font_unresolved_names(FS_UNRESOLVED_SIZE) } else { Vec::new() };
    FontSignature {
        family: Rc::new(vec![String::from("sans-serif")]),
        size_bits,
        size_raw,
        weight: Some(400),
        weight_raw: String::new(),
        style_kind: 0,
        style_angle_bits: None,
        style_raw: String::new(),
        stretch_bits: Some(fs_f32_bits(100.0)),
        stretch_raw: String::new(),
        letter_spacing_bits: Some(0),
        letter_spacing_raw: String::new(),
        word_spacing_bits: Some(0),
        word_spacing_raw: String::new(),
        text_transform: "none".to_string(),
        text_transform_raw: String::new(),
        variant_numeric: Vec::new(),
        variant_numeric_raw: String::new(),
        feature_entries: Vec::new(),
        feature_raw: String::new(),
        kerning: "auto".to_string(),
        kerning_raw: String::new(),
        direction: "ltr".to_string(),
        direction_raw: String::new(),
        extra: Vec::new(),
        optional: Vec::new(),
        unresolved,
        unsupported: Vec::new(),
        key: key.into_bytes(),
    }
}

#[cold]
#[inline(never)]
fn compile_font_signature_general(style: &CompiledStyle) -> FontSignature {
    let raw_family = style.get(Field::FontFamily);
    let family = if raw_family.is_empty() {
        Rc::new(vec![String::from("sans-serif")])
    } else {
        cached_parse_family(raw_family)
    };
    let raw_size = style.get(Field::FontSize);
    let size_field = if raw_size.is_empty() {
        FsField::Value(fs_f32_bits(16.0))
    } else {
        let size_raw_input = fs_trim_collapse_cow(raw_size);
        if size_raw_input.is_empty() {
            FsField::Value(fs_f32_bits(16.0))
        } else {
            match fs_parse_px(size_raw_input.as_ref()) {
                FsPx::Resolved(bits) => FsField::Value(bits),
                FsPx::Raw(raw) => FsField::Raw(raw),
            }
        }
    };
    let raw_weight = style.get(Field::FontWeight);
    let weight_field = if raw_weight.is_empty() { FsField::Value(400) } else { fs_parse_weight(raw_weight) };
    let raw_style = style.get(Field::FontStyle);
    let style_field = if raw_style.is_empty() || raw_style.eq_ignore_ascii_case("normal") {
        FsStyleField::normal()
    } else {
        fs_parse_style(raw_style)
    };
    let raw_stretch = style.get(Field::FontStretch);
    let stretch_field = if raw_stretch.is_empty() { FsField::Value(fs_f32_bits(100.0)) } else { fs_parse_stretch(raw_stretch) };
    let raw_letter_spacing = style.get(Field::LetterSpacing);
    let letter_spacing_field = if raw_letter_spacing.is_empty() || raw_letter_spacing.eq_ignore_ascii_case("normal") {
        FsField::Value(0)
    } else {
        fs_parse_spacing(raw_letter_spacing)
    };
    let raw_word_spacing = style.get(Field::WordSpacing);
    let word_spacing_field = if raw_word_spacing.is_empty() || raw_word_spacing.eq_ignore_ascii_case("normal") {
        FsField::Value(0)
    } else {
        fs_parse_spacing(raw_word_spacing)
    };
    let raw_text_transform = style.get(Field::TextTransform);
    let text_transform = if raw_text_transform.is_empty() {
        FsField::Value("none".to_string())
    } else {
        fs_parse_enum(raw_text_transform, "none", &["none", "uppercase", "lowercase", "capitalize"])
    };
    let raw_variant_numeric = style.get(Field::FontVariantNumeric);
    let (variant_numeric, variant_numeric_unresolved, variant_numeric_raw) =
        if raw_variant_numeric.is_empty() || raw_variant_numeric.eq_ignore_ascii_case("normal") {
            (Vec::new(), false, String::new())
        } else {
            fs_parse_variant_numeric(raw_variant_numeric)
        };
    let raw_feature_settings = style.get(Field::FontFeatureSettings);
    let feature_field = if raw_feature_settings.is_empty() || raw_feature_settings.eq_ignore_ascii_case("normal") {
        FsField::Value(Vec::new())
    } else {
        fs_parse_features(raw_feature_settings)
    };
    let raw_kerning = style.get(Field::FontKerning);
    let kerning = if raw_kerning.is_empty() {
        FsField::Value("auto".to_string())
    } else {
        fs_parse_enum(raw_kerning, "auto", &["auto", "normal", "none"])
    };
    let raw_direction = style.get(Field::Direction);
    let direction = if raw_direction.is_empty() {
        FsField::Value("ltr".to_string())
    } else {
        fs_parse_enum(raw_direction, "ltr", &["ltr", "rtl"])
    };

    let (extra, optional, unsupported) = if style.has_extra_keys {
        fs_font_extra_fields(style)
    } else {
        (Vec::new(), Vec::new(), Vec::new())
    };

    let mut unresolved_mask = 0u32;
    if matches!(size_field, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_SIZE; }
    if matches!(weight_field, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_WEIGHT; }
    if style_field.kind == 3 { unresolved_mask |= FS_UNRESOLVED_STYLE; }
    if matches!(stretch_field, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_STRETCH; }
    if matches!(letter_spacing_field, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_LETTER_SPACING; }
    if matches!(word_spacing_field, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_WORD_SPACING; }
    if matches!(text_transform, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_TEXT_TRANSFORM; }
    if variant_numeric_unresolved { unresolved_mask |= FS_UNRESOLVED_VARIANT_NUMERIC; }
    if matches!(feature_field, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_FEATURE_SETTINGS; }
    if matches!(kerning, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_KERNING; }
    if matches!(direction, FsField::Raw(_)) { unresolved_mask |= FS_UNRESOLVED_DIRECTION; }
    let unresolved = if unresolved_mask == 0 { Vec::new() } else { fs_font_unresolved_names(unresolved_mask) };

    let mut key = String::with_capacity(160 + style.get(Field::FontFamily).len());
    key.push_str("[\"L2FS1\",");
    fs_push_str_array(&mut key, family.as_slice());
    key.push(',');
    fs_push_tagged_bits(&mut key, "px", &size_field);
    key.push(',');
    fs_push_weight_rep(&mut key, &weight_field);
    key.push(',');
    fs_push_style_rep(&mut key, &style_field);
    key.push(',');
    fs_push_tagged_bits(&mut key, "pct", &stretch_field);
    key.push(',');
    fs_push_tagged_bits(&mut key, "px", &letter_spacing_field);
    key.push(',');
    fs_push_tagged_bits(&mut key, "px", &word_spacing_field);
    key.push(',');
    fs_push_keyword_rep(&mut key, &text_transform);
    key.push(',');
    fs_push_str_array(&mut key, &variant_numeric);
    key.push(',');
    fs_push_feature_rep(&mut key, &feature_field);
    key.push(',');
    fs_push_keyword_rep(&mut key, &kerning);
    key.push(',');
    fs_push_keyword_rep(&mut key, &direction);
    key.push(',');
    fs_push_str_array(&mut key, &extra);
    key.push(',');
    fs_push_str_array(&mut key, &optional);
    key.push(']');

    let (size_bits, size_raw) = match size_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (weight, weight_raw) = match weight_field {
        FsField::Value(value) => (Some(value), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (stretch_bits, stretch_raw) = match stretch_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (letter_spacing_bits, letter_spacing_raw) = match letter_spacing_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (word_spacing_bits, word_spacing_raw) = match word_spacing_field {
        FsField::Value(bits) => (Some(bits), String::new()),
        FsField::Raw(raw) => (None, raw),
    };
    let (text_transform_value, text_transform_raw) = match text_transform {
        FsField::Value(value) => (value, String::new()),
        FsField::Raw(raw) => (raw.clone(), raw),
    };
    let (feature_entries, feature_raw) = match feature_field {
        FsField::Value(entries) => (entries, String::new()),
        FsField::Raw(raw) => (Vec::new(), raw),
    };
    let (kerning_value, kerning_raw) = match kerning {
        FsField::Value(value) => (value, String::new()),
        FsField::Raw(raw) => (raw.clone(), raw),
    };
    let (direction_value, direction_raw) = match direction {
        FsField::Value(value) => (value, String::new()),
        FsField::Raw(raw) => (raw.clone(), raw),
    };

    FontSignature {
        family,
        size_bits,
        size_raw,
        weight,
        weight_raw,
        style_kind: style_field.kind,
        style_angle_bits: style_field.angle_bits,
        style_raw: style_field.raw,
        stretch_bits,
        stretch_raw,
        letter_spacing_bits,
        letter_spacing_raw,
        word_spacing_bits,
        word_spacing_raw,
        text_transform: text_transform_value,
        text_transform_raw,
        variant_numeric,
        variant_numeric_raw,
        feature_entries,
        feature_raw,
        kerning: kerning_value,
        kerning_raw,
        direction: direction_value,
        direction_raw,
        extra,
        optional,
        unresolved,
        unsupported,
        key: key.into_bytes(),
    }
}

pub(crate) const STYLE_FIELD_COUNT: usize = FIELD_COUNT;

/// Field 枚举 → 规范 style key（typed CompiledStyle 解码用）。
pub(crate) fn style_field_key(index: usize) -> Option<&'static str> {
    FIELD_SPECS.get(index).map(|(_, key)| *key)
}

/// 规范 style key → Field 枚举下标（JS/Rust 键表一致性由跨语言测试守护）。
pub(crate) fn style_field_index(key: &str) -> Option<usize> { field_index(key) }

/// 确定性 32 位 FNV-1a（与 JS font-signature.js::fnv1a32Bytes 同实现；空 key 返回 0 保留给缺省）。
pub(crate) fn fnv1a32(bytes: &[u8]) -> u32 {
    if bytes.is_empty() { return 0; }
    let mut hash: u32 = 0x811c9dc5;
    for byte in bytes {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}

/// 与 inline/flex 对齐分支等价的 textAlign 归一分类：0=left/other，1=right/end，2=center，
/// 3=justify（CSS Text 3 §7.3；仅行内流软折行非段落末行参与拉伸，flex/grid 匿名项按 0 处理）。
#[inline]
fn normalized_text_align_kind(raw: &str, rtl: bool) -> u8 {
    match raw {
        "start" => if rtl { 1 } else { 0 },
        "end" => if rtl { 0 } else { 1 },
        "-webkit-center" => 2,
        other => match other { "center" => 2, "right" | "end" => 1, "justify" => 3, _ => 0 },
    }
}

const LF_DISPLAY_NONE: u32 = 1 << 0;
const LF_FLEX_CONTAINER: u32 = 1 << 1;
const LF_GRID_CONTAINER: u32 = 1 << 2;
const LF_INLINE_DISPLAY: u32 = 1 << 3;
const LF_INLINE_START: u32 = 1 << 4;
const LF_TABLE_CONTAINER: u32 = 1 << 5;
const LF_OUT_OF_FLOW: u32 = 1 << 6;
const LF_FIXED: u32 = 1 << 7;
const LF_POSITIONED: u32 = 1 << 8;
const LF_BFC_STYLE: u32 = 1 << 9;
const LF_BOX_SIZING_BORDER_BOX: u32 = 1 << 10;
const LF_TABLE_CELL: u32 = 1 << 11;
const LF_MARGIN_TOP_AUTO: u32 = 1 << 12;
const LF_MARGIN_RIGHT_AUTO: u32 = 1 << 13;
const LF_MARGIN_BOTTOM_AUTO: u32 = 1 << 14;
const LF_MARGIN_LEFT_AUTO: u32 = 1 << 15;
const LF_OVERFLOW_X_VISIBLE: u32 = 1 << 16;
const LF_OVERFLOW_Y_VISIBLE: u32 = 1 << 17;
const LF_DISPLAY_INLINE_EXACT: u32 = 1 << 18;
const LF_WHITE_SPACE_PRE: u32 = 1 << 19;
const LF_WHITE_SPACE_NOWRAP: u32 = 1 << 20;
const LF_RTL: u32 = 1 << 21;
const LF_CONTAINER_SIZE_INLINE: u32 = 1 << 22;
const LF_CONTAINER_STRICT_SIZE: u32 = 1 << 23;
const LF_HAS_ASPECT_RATIO: u32 = 1 << 24;
const LF_MULTICOL_RAW: u32 = 1 << 25;

#[inline]
fn position_layout_flags(position: &str) -> u32 {
    match position {
        "static" | "" => 0,
        "fixed" => LF_OUT_OF_FLOW | LF_FIXED | LF_POSITIONED | LF_BFC_STYLE,
        "absolute" => LF_OUT_OF_FLOW | LF_POSITIONED | LF_BFC_STYLE,
        _ => LF_POSITIONED,
    }
}

#[inline]
fn first_token_is_visible(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_ascii() {
        let mut start = 0usize;
        while start < bytes.len() && style::is_ascii_ws(bytes[start]) { start += 1; }
        let mut end = start;
        while end < bytes.len() && !style::is_ascii_ws(bytes[end]) { end += 1; }
        if end == start { return true; }
        &text[start..end] == "visible"
    } else {
        first_token_is_visible_unicode(text)
    }
}

#[cold]
#[inline(never)]
fn first_token_is_visible_unicode(text: &str) -> bool {
    let token = text.split_whitespace().next().unwrap_or("visible");
    token.is_empty() || token == "visible"
}

#[inline]
fn overflow_axis_visible_raw(primary: &str, fallback: &str) -> bool {
    let chosen = if style::trim_ws(primary).is_empty() { fallback } else { primary };
    first_token_is_visible(chosen)
}

#[inline]
fn overflow_effective_token<'a>(primary: &'a str, shorthand: &'a str, y_axis: bool) -> &'a str {
    let primary = style::trim_ws(primary);
    if !primary.is_empty() {
        return primary.split_whitespace().next().unwrap_or("visible");
    }
    let shorthand = style::trim_ws(shorthand);
    if shorthand.is_empty() {
        return "visible";
    }
    let mut tokens = shorthand.split_whitespace();
    let first = tokens.next().unwrap_or("visible");
    if y_axis { tokens.next().unwrap_or(first) } else { first }
}

#[inline]
fn overflow_token_visible(token: &str) -> bool {
    token.is_empty() || token.eq_ignore_ascii_case("visible")
}

#[inline]
fn overflow_token_is_scroll(token: &str) -> bool {
    token.eq_ignore_ascii_case("hidden")
        || token.eq_ignore_ascii_case("scroll")
        || token.eq_ignore_ascii_case("auto")
}

#[inline(never)]
fn display_layout_flags(display: &str) -> u32 {
    let mut flags = 0u32;
    if display == "none" { flags |= LF_DISPLAY_NONE; }
    if style::contains_sub(display, "flex") { flags |= LF_FLEX_CONTAINER; }
    if style::contains_sub(display, "grid") { flags |= LF_GRID_CONTAINER; }
    if style::contains_sub(display, "inline") { flags |= LF_INLINE_DISPLAY; }
    if display.starts_with("inline") { flags |= LF_INLINE_START; }
    if matches!(display, "table" | "inline-table") { flags |= LF_TABLE_CONTAINER; }
    if style::contains_sub(display, "inline-block") || style::contains_sub(display, "inline-flex")
        || style::contains_sub(display, "inline-grid") || style::contains_sub(display, "inline-table")
        || display == "flow-root" || display == "table-cell" || display == "flex" || display == "grid" {
        flags |= LF_BFC_STYLE;
    }
    if display == "table-cell" { flags |= LF_TABLE_CELL; }
    if display == "inline" { flags |= LF_DISPLAY_INLINE_EXACT; }
    flags
}

#[inline(never)]
fn container_layout_flags(container_type: &str) -> u32 {
    let mut flags = 0u32;
    if container_type == "size" || container_type == "inline-size" { flags |= LF_CONTAINER_SIZE_INLINE; }
    if container_type == "size" { flags |= LF_CONTAINER_STRICT_SIZE; }
    flags
}

#[inline(never)]
fn fs_ch_width_slow(raw: &str) -> f32 {
    style::length(raw).unwrap_or(0.0).max(0.0)
}

#[inline]
fn raw_text_in<'a>(arena: &'a str, value: &'a StyleRaw) -> &'a str {
    match value {
        StyleRaw::Span(start, len) => {
            let start = *start as usize;
            &arena[start..start + *len as usize]
        }
        StyleRaw::Str(text) => text.as_ref(),
        _ => "",
    }
}

#[inline]
fn raw_kind(value: &StyleRaw) -> u8 {
    match value {
        StyleRaw::Null => 0,
        StyleRaw::Str(_) | StyleRaw::Span(..) => 1,
        StyleRaw::Num(_) => 2,
        StyleRaw::Bool(_) => 3,
        StyleRaw::Other(_) => 4,
    }
}

fn raw_value_eq(a_arena: &str, a: &StyleRaw, b_arena: &str, b: &StyleRaw) -> bool {
    if raw_kind(a) != raw_kind(b) { return false; }
    match a {
        StyleRaw::Null => true,
        StyleRaw::Str(_) | StyleRaw::Span(..) => raw_text_in(a_arena, a) == raw_text_in(b_arena, b),
        StyleRaw::Num(x) => matches!(b, StyleRaw::Num(y) if x == y),
        StyleRaw::Bool(x) => matches!(b, StyleRaw::Bool(y) if x == y),
        StyleRaw::Other(x) => matches!(b, StyleRaw::Other(y) if x == y),
    }
}

#[inline]
fn field_span_from_value(arena: &str, value: &StyleRaw) -> Option<StyleSpan> {
    let StyleRaw::Span(start, len) = value else { return None; };
    let start = *start as usize;
    let text = &arena[start..start + *len as usize];
    let trimmed = style::trim_ws(text);
    if trimmed.is_empty() {
        None
    } else {
        let lead = trimmed.as_ptr() as usize - text.as_ptr() as usize;
        Some(StyleSpan { start: start as u32 + lead as u32, len: trimmed.len() as u32 })
    }
}

fn fields_from_raw_pairs(arena: &str, raw_pairs: &[(StyleKey, StyleRaw)]) -> [Option<StyleSpan>; FIELD_COUNT] {
    let mut fields: [Option<StyleSpan>; FIELD_COUNT] = [None; FIELD_COUNT];
    for (key, value) in raw_pairs {
        let Some(index) = field_index(key.as_ref()) else { continue; };
        fields[index] = field_span_from_value(arena, value);
    }
    fields
}

/// 编译后的节点样式：布局热读键为定长字段（trim 后原文），长度/边距/字号/ch 在编译期预解析；
/// raw_pairs 只用于 SetStyle 的 changed_mask 权威对拍与未编译键兜底，热路径不触碰。
/// WasmBody9：所有字符串值/字段统一落在按样式分配的 arena 内（Span 索引），解码不再逐串分配。
#[derive(Clone)]
pub struct CompiledStyle {
    arena: String,
    fields: [Option<StyleSpan>; FIELD_COUNT],
    lengths: [CachedLength; LENGTH_SLOT_COUNT],
    line_height_kind: LineHeightKind,
    edge_px: [[Option<f32>; 4]; 3],
    ch_width: f32,
    font_size_pre: Option<f32>,
    font_signature: Option<Rc<FontSignature>>,
    font_metrics_id: u32,
    layout_flags: u32,
    text_align_kind: u8,
    has_extra_keys: bool,
    raw_pairs: Vec<(StyleKey, StyleRaw)>,
    template_canonical_cache: RefCell<Option<Rc<Vec<u8>>>>,
}

impl PartialEq for CompiledStyle {
    fn eq(&self, other: &Self) -> bool {
        if self.raw_pairs.len() != other.raw_pairs.len() { return false; }
        self.raw_pairs.iter().zip(other.raw_pairs.iter()).all(|((left_key, left_value), (right_key, right_value))| {
            left_key.as_ref() == right_key.as_ref()
                && raw_value_eq(&self.arena, left_value, &other.arena, right_value)
        })
    }
}

#[inline(never)]
fn typed_slots_with_extras(
    arena: &mut String,
    slots: &mut [std::mem::MaybeUninit<StyleRaw>; FIELD_COUNT],
    present: &[bool; FIELD_COUNT],
    mut extras: Vec<(StyleKey, StyleRaw)>,
    field_spans: &mut [Option<StyleSpan>; FIELD_COUNT],
) -> Vec<(StyleKey, StyleRaw)> {
    for (_, value) in extras.iter_mut() {
        if let StyleRaw::Str(text) = value {
            let start = arena.len() as u32;
            arena.push_str(text);
            *value = StyleRaw::Span(start, text.len() as u32);
        }
    }
    let mut raw_pairs: Vec<(StyleKey, StyleRaw)> = Vec::with_capacity(present.iter().filter(|p| **p).count() + extras.len());
    for idx in 0..FIELD_COUNT {
        if present[idx] {
            // SAFETY: present bit is set only after slots[idx].write(value); read once.
            let value = unsafe { slots[idx].assume_init_read() };
            field_spans[idx] = field_span_from_value(arena, &value);
            raw_pairs.push((Cow::Borrowed(FIELD_SPECS[idx].1), value));
        }
    }
    raw_pairs.append(&mut extras);
    raw_pairs.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    raw_pairs
}

impl CompiledStyle {
    #[inline]
    fn arena_slice(&self, span: StyleSpan) -> &str {
        let start = span.start as usize;
        &self.arena[start..start + span.len as usize]
    }

    #[inline]
    fn raw_text<'a>(&'a self, value: &'a StyleRaw) -> &'a str {
        raw_text_in(&self.arena, value)
    }

    #[inline]
    pub(crate) fn get(&self, field: Field) -> &str {
        match self.fields[field as usize] {
            Some(span) => self.arena_slice(span),
            None => "",
        }
    }

    pub(super) fn from_value(value: &Value) -> Self {
        let mut arena = String::new();
        let mut pairs: BTreeMap<StyleKey, StyleRaw> = BTreeMap::new();
        if let Some(map) = value.as_object() {
            for (key, item) in map {
                let raw = match item {
                    Value::Null => StyleRaw::Null,
                    Value::String(text) => {
                        let start = arena.len() as u32;
                        arena.push_str(text);
                        StyleRaw::Span(start, text.len() as u32)
                    }
                    Value::Number(number) => StyleRaw::Num(number.as_f64().unwrap_or(0.0)),
                    Value::Bool(flag) => StyleRaw::Bool(*flag),
                    other => StyleRaw::Other(format!("{:?}", other).into_boxed_str()),
                };
                pairs.insert(Cow::Owned(key.clone()), raw);
            }
        }
        Self::from_pairs(arena, pairs)
    }

    pub(crate) fn from_entries(entries: Vec<(StyleKey, StyleRaw)>) -> Self {
        Self::from_arena_entries(String::new(), entries)
    }

    /// WasmBody9 快路径：arena 由解码器按 wire 顺序预填，entries 值已是 Span；复用同一 arena 零拷贝。
    pub(crate) fn from_arena_entries(mut arena: String, mut entries: Vec<(StyleKey, StyleRaw)>) -> Self {
        let has_owned = entries.iter().any(|(_, value)| matches!(value, StyleRaw::Str(_)));
        if has_owned {
            for (_, value) in entries.iter_mut() {
                if let StyleRaw::Str(text) = value {
                    let start = arena.len() as u32;
                    arena.push_str(text);
                    *value = StyleRaw::Span(start, text.len() as u32);
                }
            }
        }
        if crate::layout::WASM_BODY5_FAST {
            // W5：按 key 原地稳定排序并保留同键最后写入，等价于 BTreeMap 插入后的升序表；
            // 字段一次直填，省去 BTreeMap 分配与逐字段查表。raw_pairs 有序性（changed_mask/
            // template canonical bytes 依赖）与同键后写覆盖语义保持不变。
            let mut raw_pairs = entries;
            raw_pairs.sort_by(|a, b| a.0.cmp(&b.0));
            let mut write = 0usize;
            let len = raw_pairs.len();
            for read in 0..len {
                if read + 1 < len && raw_pairs[read].0 == raw_pairs[read + 1].0 {
                    continue;
                }
                if write != read {
                    raw_pairs.swap(write, read);
                }
                write += 1;
            }
            raw_pairs.truncate(write);
            let has_extra_keys = raw_pairs.iter().any(|(key, _)| field_index(key.as_ref()).is_none());
            let fields = fields_from_raw_pairs(&arena, &raw_pairs);
            return Self::from_fields_and_raw(arena, fields, raw_pairs, has_extra_keys);
        }
        // 同键后写覆盖（与 serde_json Map 行为一致）。
        let mut pairs: BTreeMap<StyleKey, StyleRaw> = BTreeMap::new();
        for (key, value) in entries {
            pairs.insert(key, value);
        }
        Self::from_pairs(arena, pairs)
    }

    /// typed 快路径：解码头保证已知字段按 Field 下标严格递增且无重复、extra 唯一且非字段键。
    /// 无 extra 时按静态 FIELD_SORT_ORDER 把字段值直接排入字典序位置，零比较、零排序；
    /// 有 extra 时按 key 排序合并（协议保证键唯一，无需去重）。
    pub(crate) fn from_typed_entries(arena: String, fields: Vec<(u16, StyleRaw)>, extras: Vec<(StyleKey, StyleRaw)>) -> Self {
        debug_assert!(fields.iter().all(|(_, value)| !matches!(value, StyleRaw::Str(_))));
        let field_count = fields.len();
        let mut slots: [std::mem::MaybeUninit<StyleRaw>; FIELD_COUNT] =
            [const { std::mem::MaybeUninit::uninit() }; FIELD_COUNT];
        let mut present = [false; FIELD_COUNT];
        for (index, value) in fields {
            let idx = index as usize;
            slots[idx].write(value);
            present[idx] = true;
        }
        Self::from_typed_slots(arena, &mut slots, &present, field_count, extras)
    }

    /// M476: typed decode fills the stack slot array directly (present mask marks initialized
    /// indices); no per-style `fields` Vec is allocated, copied or dropped.
    /// SAFETY invariant: `slots[i]` is initialized iff `present[i]` is true, and each set slot
    /// is read at most once via `assume_init_read`.
    pub(crate) fn from_typed_slots(
        mut arena: String,
        slots: &mut [std::mem::MaybeUninit<StyleRaw>; FIELD_COUNT],
        present: &[bool; FIELD_COUNT],
        field_count: usize,
        extras: Vec<(StyleKey, StyleRaw)>,
    ) -> Self {
        debug_assert!(field_count <= FIELD_COUNT);
        debug_assert_eq!(present.iter().filter(|p| **p).count(), field_count, "present mask must mark exactly the decoded fields");
        let has_extra_keys = !extras.is_empty();
        let mut field_spans: [Option<StyleSpan>; FIELD_COUNT] = [None; FIELD_COUNT];
        let raw_pairs: Vec<(StyleKey, StyleRaw)> = if extras.is_empty() {
            let mut raw_pairs: Vec<(StyleKey, StyleRaw)> = Vec::with_capacity(field_count);
            for &index in FIELD_SORT_ORDER.iter() {
                let idx = index as usize;
                if present[idx] {
                    // SAFETY: set bit => slots[idx] was written exactly once and is still unread.
                    let value = unsafe { slots[idx].assume_init_read() };
                    field_spans[idx] = field_span_from_value(&arena, &value);
                    raw_pairs.push((Cow::Borrowed(FIELD_SPECS[idx].1), value));
                }
            }
            raw_pairs
        } else {
            typed_slots_with_extras(&mut arena, slots, present, extras, &mut field_spans)
        };
        Self::from_fields_and_raw(arena, field_spans, raw_pairs, has_extra_keys)
    }

    fn from_pairs(arena: String, pairs: BTreeMap<StyleKey, StyleRaw>) -> Self {
        let raw_pairs: Vec<(StyleKey, StyleRaw)> = pairs.into_iter().collect();
        let has_extra_keys = raw_pairs.iter().any(|(key, _)| field_index(key.as_ref()).is_none());
        let fields = fields_from_raw_pairs(&arena, &raw_pairs);
        Self::from_fields_and_raw(arena, fields, raw_pairs, has_extra_keys)
    }

    fn from_fields_and_raw(arena: String, fields: [Option<StyleSpan>; FIELD_COUNT], raw_pairs: Vec<(StyleKey, StyleRaw)>, has_extra_keys: bool) -> Self {
        let mut style = CompiledStyle {
            arena,
            fields,
            lengths: [CachedLength::Dynamic; LENGTH_SLOT_COUNT],
            line_height_kind: LineHeightKind::Normal,
            edge_px: [[None; 4]; 3],
            ch_width: 0.0,
            font_size_pre: None,
            font_signature: None,
            font_metrics_id: 0,
            layout_flags: 0,
            text_align_kind: 0,
            has_extra_keys,
            raw_pairs,
            template_canonical_cache: RefCell::new(None),
        };
        style.finish_compile();
        style
    }

    /// 未知键/兜底原文（与旧 style::text_of 同语义：仅字符串值，trim 后返回）。
    pub(super) fn raw(&self, key: &str) -> &str {
        if let Some(index) = field_index(key) {
            return match self.fields[index] {
                Some(span) => self.arena_slice(span),
                None => "",
            };
        }
        self.extra_raw(key)
    }

    /// M375：仅用于已确认不属于 Field 的额外键（如 overflowY / writingMode / 内部回退键），
    /// 直接查 raw_pairs，跳过 field_index 的 90 字段字符串二分；trim/缺失语义与 raw() 相同。
    pub(super) fn extra_raw(&self, key: &str) -> &str {
        if !self.has_extra_keys { return ""; }
        if crate::layout::WASM_BODY9_FAST {
            if let Ok(index) = self.raw_pairs.binary_search_by(|(candidate, _)| candidate.as_ref().cmp(key)) {
                return style::trim_ws(self.raw_text(&self.raw_pairs[index].1));
            }
            return "";
        }
        for (candidate, value) in &self.raw_pairs {
            if candidate.as_ref() == key {
                return style::trim_ws(self.raw_text(value));
            }
        }
        ""
    }

    #[inline]
    pub(super) fn field_keyword<'b>(&'b self, field: Field, fallback: &'b str) -> &'b str {
        let value = self.get(field);
        if value.is_empty() { fallback } else { value }
    }

    pub(super) fn keyword<'b>(&'b self, key: &str, fallback: &'b str) -> &'b str {
        let value = self.raw(key);
        if value.is_empty() { fallback } else { value }
    }

    fn finish_compile(&mut self) {
        let ch_raw = self.get(Field::ChWidth);
        let ch_width = if ch_raw.is_empty() { 0.0 } else { fs_ch_width_slow(ch_raw) };
        self.ch_width = ch_width;
        for (slot, field) in LENGTH_FIELDS.iter().enumerate() {
            self.lengths[slot] = cached_length(self.get(*field));
        }
        let lh = self.get(Field::LineHeight);
        self.line_height_kind = line_height_kind(lh, self.lengths[LengthSlot::LineHeight as usize]);
        let mut edge_px = [[None; 4]; 3];
        for (index, field) in EDGE_FIELDS.iter().enumerate() {
            edge_px[index >> 2][index & 3] = cached_edge_value(self.get(*field), ch_width);
        }
        self.edge_px = edge_px;
        let raw_font = self.get(Field::FontSize);
        self.font_size_pre = if raw_font.is_empty() || style::contains_sub(raw_font, "em") || style::contains_ch_unit(raw_font) {
            None
        } else {
            style::resolved(raw_font, 16.0, 16.0, ch_width).filter(|size| *size > 0.0)
        };
        if crate::layout::WASM_BODY9_FAST {
            let (signature, font_metrics_id) = cached_font_signature(self);
            self.font_metrics_id = font_metrics_id;
            self.font_signature = Some(signature);
        } else {
            let signature = compile_font_signature(self);
            self.font_metrics_id = fnv1a32(&signature.key);
            self.font_signature = Some(Rc::new(signature));
        }
        self.layout_flags = self.compute_layout_flags();
        self.text_align_kind = normalized_text_align_kind(
            self.field_keyword(Field::TextAlign, "start"),
            (self.layout_flags & LF_RTL) != 0,
        );
    }

    #[cold]
    #[inline(never)]
    fn extended_layout_flags(&self) -> u32 {
        let mut flags = 0u32;
        if self.has_extra_keys || self.fields[Field::OverflowX as usize].is_some() {
            flags |= self.overflow_axis_flags();
        }
        if self.fields[Field::MarginTop as usize].is_some()
            || self.fields[Field::MarginRight as usize].is_some()
            || self.fields[Field::MarginBottom as usize].is_some()
            || self.fields[Field::MarginLeft as usize].is_some()
        {
            flags |= self.margin_auto_flags();
        }
        if self.fields[Field::ContainerType as usize].is_some() {
            flags |= container_layout_flags(self.get(Field::ContainerType));
        }
        if self.fields[Field::AspectRatio as usize].is_some() {
            let aspect_ratio = self.get(Field::AspectRatio);
            if !aspect_ratio.is_empty() && aspect_ratio != "auto" { flags |= LF_HAS_ASPECT_RATIO; }
        }
        if crate::layout::WASM_BODY6_FAST
            && (self.fields[Field::ColumnCount as usize].is_some()
                || self.fields[Field::ColumnWidth as usize].is_some()
                || self.fields[Field::Columns as usize].is_some())
        {
            flags |= LF_MULTICOL_RAW;
        }
        flags
    }

    fn compute_layout_flags(&self) -> u32 {
        let display = self.display();
        let position = self.position();
        let overflow = self.field_keyword(Field::Overflow, "visible");
        let float_value = self.field_keyword(Field::Float, "none");
        let mut flags = if display == "block" { 0 } else { display_layout_flags(display) };
        flags |= position_layout_flags(position);
        if overflow != "visible" || float_value != "none" { flags |= LF_BFC_STYLE; }
        if self.get(Field::BoxSizing) == "border-box" { flags |= LF_BOX_SIZING_BORDER_BOX; }
        let overflow_axis_slow = self.has_extra_keys || self.fields[Field::OverflowX as usize].is_some();
        if !overflow_axis_slow && first_token_is_visible(overflow) {
            flags |= LF_OVERFLOW_X_VISIBLE | LF_OVERFLOW_Y_VISIBLE;
        }
        if overflow_axis_slow
            || self.fields[Field::MarginTop as usize].is_some()
            || self.fields[Field::MarginRight as usize].is_some()
            || self.fields[Field::MarginBottom as usize].is_some()
            || self.fields[Field::MarginLeft as usize].is_some()
            || self.fields[Field::ContainerType as usize].is_some()
            || self.fields[Field::AspectRatio as usize].is_some()
            || (crate::layout::WASM_BODY6_FAST
                && (self.fields[Field::ColumnCount as usize].is_some()
                    || self.fields[Field::ColumnWidth as usize].is_some()
                    || self.fields[Field::Columns as usize].is_some()))
        {
            flags |= self.extended_layout_flags();
        }
        let white_space = self.field_keyword(Field::WhiteSpace, "normal");
        match white_space {
            "normal" => {}
            "pre" => flags |= LF_WHITE_SPACE_PRE | LF_WHITE_SPACE_NOWRAP,
            "nowrap" => flags |= LF_WHITE_SPACE_NOWRAP,
            other => {
                if style::contains_sub(other, "pre") { flags |= LF_WHITE_SPACE_PRE; }
                if style::contains_sub(other, "nowrap") || other == "pre" { flags |= LF_WHITE_SPACE_NOWRAP; }
            }
        }
        if self.get(Field::Direction) == "rtl" { flags |= LF_RTL; }
        flags
    }

    #[inline(never)]
    fn margin_auto_flags(&self) -> u32 {
        let mut flags = 0u32;
        if self.get(Field::MarginTop) == "auto" { flags |= LF_MARGIN_TOP_AUTO; }
        if self.get(Field::MarginRight) == "auto" { flags |= LF_MARGIN_RIGHT_AUTO; }
        if self.get(Field::MarginBottom) == "auto" { flags |= LF_MARGIN_BOTTOM_AUTO; }
        if self.get(Field::MarginLeft) == "auto" { flags |= LF_MARGIN_LEFT_AUTO; }
        flags
    }

    #[inline(never)]
    fn overflow_axis_flags(&self) -> u32 {
        let overflow = self.get(Field::Overflow);
        let mut flags = 0u32;
        if overflow_axis_visible_raw(self.get(Field::OverflowX), overflow) { flags |= LF_OVERFLOW_X_VISIBLE; }
        if overflow_axis_visible_raw(self.extra_raw("overflowY"), overflow) { flags |= LF_OVERFLOW_Y_VISIBLE; }
        flags
    }

    #[allow(dead_code)]
    pub(crate) fn font_signature(&self) -> &FontSignature {
        self.font_signature.as_deref().expect("font signature not compiled")
    }
    pub(crate) fn font_signature_key(&self) -> &[u8] {
        &self.font_signature.as_deref().expect("font signature not compiled").key
    }
    pub(crate) fn font_metrics_id(&self) -> u32 { self.font_metrics_id }
    pub(crate) fn is_empty(&self) -> bool { self.raw_pairs.is_empty() }

    /// Step2c TemplateKey 结构规范字节：raw_pairs 逐键（BTreeMap→key 升序）编码 + font_signature_key。
    /// 数值 -0.0 归一为 +0.0（仅键）；未知键保留（StyleRaw::Other 用 tag=4 兜底）。
    pub(crate) fn template_canonical_bytes(&self) -> Rc<Vec<u8>> {
        if let Some(cached) = self.template_canonical_cache.borrow().as_ref() {
            return Rc::clone(cached);
        }
        fn push_str(out: &mut Vec<u8>, text: &str) {
            out.extend_from_slice(&(text.len() as u32).to_le_bytes());
            out.extend_from_slice(text.as_bytes());
        }
        let mut out: Vec<u8> = Vec::new();
        for (key, value) in &self.raw_pairs {
            push_str(&mut out, key);
            match value {
                StyleRaw::Null => out.push(0),
                StyleRaw::Str(_) | StyleRaw::Span(..) => { out.push(1); push_str(&mut out, self.raw_text(value)); }
                StyleRaw::Num(number) => {
                    out.push(2);
                    let normalized = if *number == 0.0 { 0.0f64 } else { *number };
                    out.extend_from_slice(&normalized.to_bits().to_le_bytes());
                }
                StyleRaw::Bool(flag) => { out.push(3); out.push(if *flag { 1 } else { 0 }); }
                StyleRaw::Other(text) => { out.push(4); push_str(&mut out, text); }
            }
        }
        let font_key = self.font_signature_key();
        out.extend_from_slice(&(font_key.len() as u32).to_le_bytes());
        out.extend_from_slice(font_key);
        let cached = Rc::new(out);
        *self.template_canonical_cache.borrow_mut() = Some(Rc::clone(&cached));
        cached
    }

    pub(super) fn ch_width(&self) -> f32 { self.ch_width }
    pub(super) fn font_size_pre(&self) -> Option<f32> { self.font_size_pre }
    /// M476: true when the typed style carries a non-empty fontSize field (span trimmed).
    pub(super) fn has_font_size_field(&self) -> bool { self.fields[Field::FontSize as usize].is_some() }
    pub(super) fn margin_px(&self) -> &[Option<f32>; 4] { &self.edge_px[0] }
    pub(super) fn padding_px(&self) -> &[Option<f32>; 4] { &self.edge_px[1] }
    pub(super) fn border_px(&self) -> &[Option<f32>; 4] { &self.edge_px[2] }
    pub(super) fn line_height_kind(&self) -> LineHeightKind { self.line_height_kind }

    pub(crate) fn display(&self) -> &str {
        let value = self.get(Field::Display);
        if value.is_empty() { "block" } else { value }
    }
    pub(crate) fn position(&self) -> &str {
        let value = self.get(Field::Position);
        if value.is_empty() { "static" } else { value }
    }
    pub(super) fn is_display_none(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_DISPLAY_NONE) != 0 } else { self.display() == "none" }
    }
    pub(crate) fn is_out_of_flow(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_OUT_OF_FLOW) != 0 } else { matches!(self.position(), "absolute" | "fixed") }
    }
    pub(crate) fn is_fixed(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_FIXED) != 0 } else { self.position() == "fixed" }
    }
    pub(super) fn is_positioned(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_POSITIONED) != 0 } else { self.position() != "static" }
    }
    pub(super) fn is_flex_container(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_FLEX_CONTAINER) != 0 } else { style::contains_sub(self.display(), "flex") }
    }
    pub(crate) fn is_grid_container(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_GRID_CONTAINER) != 0 } else { style::contains_sub(self.display(), "grid") }
    }
    pub(super) fn is_inline_display(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_INLINE_DISPLAY) != 0 } else { style::contains_sub(self.display(), "inline") }
    }
    pub(super) fn is_inline_start(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_INLINE_START) != 0 } else { self.display().starts_with("inline") }
    }
    pub(super) fn is_table_container(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST { (self.layout_flags & LF_TABLE_CONTAINER) != 0 } else { matches!(self.display(), "table" | "inline-table") }
    }
    pub(super) fn has_bfc_style(&self) -> bool {
        if crate::layout::LAYOUT_TRIM_FAST {
            (self.layout_flags & LF_BFC_STYLE) != 0
        } else {
            let display = self.display();
            let overflow = self.field_keyword(Field::Overflow, "visible");
            let float_value = self.field_keyword(Field::Float, "none");
            let position = self.position();
            !matches!(overflow, "visible") || float_value != "none" || matches!(position, "absolute" | "fixed")
                || style::contains_sub(display, "inline-block") || style::contains_sub(display, "inline-flex")
                || style::contains_sub(display, "inline-grid") || style::contains_sub(display, "inline-table")
                || display == "flow-root" || display == "table-cell" || display == "flex" || display == "grid"
        }
    }
    pub(super) fn text_align_kind(&self) -> u8 {
        if crate::layout::INLINE_BOX_FLEX_FAST {
            self.text_align_kind
        } else {
            normalized_text_align_kind(self.field_keyword(Field::TextAlign, "start"), self.field_keyword(Field::Direction, "ltr") == "rtl")
        }
    }
    pub(super) fn is_border_box(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_BOX_SIZING_BORDER_BOX) != 0 } else { self.field_keyword(Field::BoxSizing, "content-box") == "border-box" }
    }
    pub(super) fn is_table_cell(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_TABLE_CELL) != 0 } else { self.display() == "table-cell" }
    }
    pub(super) fn margin_top_auto(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_MARGIN_TOP_AUTO) != 0 } else { self.get(Field::MarginTop) == "auto" }
    }
    pub(super) fn margin_right_auto(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_MARGIN_RIGHT_AUTO) != 0 } else { self.get(Field::MarginRight) == "auto" }
    }
    pub(super) fn margin_bottom_auto(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_MARGIN_BOTTOM_AUTO) != 0 } else { self.get(Field::MarginBottom) == "auto" }
    }
    pub(super) fn margin_left_auto(&self) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST { (self.layout_flags & LF_MARGIN_LEFT_AUTO) != 0 } else { self.get(Field::MarginLeft) == "auto" }
    }
    pub(super) fn overflow_visible_axis(&self, row_axis: bool) -> bool {
        if crate::layout::INLINE_BOX_FLEX_FAST {
            if row_axis { (self.layout_flags & LF_OVERFLOW_X_VISIBLE) != 0 } else { (self.layout_flags & LF_OVERFLOW_Y_VISIBLE) != 0 }
        } else if row_axis {
            overflow_axis_visible_raw(self.get(Field::OverflowX), self.get(Field::Overflow))
        } else {
            overflow_axis_visible_raw(self.extra_raw("overflowY"), self.get(Field::Overflow))
        }
    }

    /// M1503: resolved `overflow-x` / `overflow-y` token, honoring two-value
    /// `overflow` shorthand (first = x, second = y) and the explicit axis keys.
    pub(super) fn overflow_axis_token(&self, x_axis: bool) -> &str {
        let primary = if x_axis { self.get(Field::OverflowX) } else { self.extra_raw("overflowY") };
        overflow_effective_token(primary, self.get(Field::Overflow), !x_axis)
    }

    /// M1503 (CSS Overflow 3 §3.1 + Flexbox §4.5): true when the item's main
    /// axis makes it a scroll container. Only hidden/scroll/auto are scroll
    /// containers; `clip` is non-scrollable like visible. When the cross axis
    /// is a scroll container and the main axis is visible/clip, the computed
    /// main value pairs to auto/hidden, so a scroll-container cross axis also
    /// counts.
    pub(super) fn flex_main_axis_clips_overflow(&self, row_axis: bool) -> bool {
        let (main, cross) = if row_axis {
            (self.overflow_axis_token(true), self.overflow_axis_token(false))
        } else {
            (self.overflow_axis_token(false), self.overflow_axis_token(true))
        };
        overflow_token_is_scroll(main) || overflow_token_is_scroll(cross)
    }

    /// M1505: true when either axis clips (hidden/scroll/auto/clip): atomic
    /// inline boxes then use the bottom margin edge as their baseline and an
    /// empty block does not collapse through.
    pub(super) fn clips_overflow(&self) -> bool {
        !overflow_token_visible(self.overflow_axis_token(true))
            || !overflow_token_visible(self.overflow_axis_token(false))
    }
    pub(super) fn is_display_inline_exact(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST { (self.layout_flags & LF_DISPLAY_INLINE_EXACT) != 0 } else { self.display() == "inline" }
    }
    pub(super) fn white_space_flags(&self) -> (bool, bool) {
        if crate::layout::WASM_BODY2_FAST {
            ((self.layout_flags & LF_WHITE_SPACE_PRE) != 0, (self.layout_flags & LF_WHITE_SPACE_NOWRAP) != 0)
        } else {
            let white_space = self.field_keyword(Field::WhiteSpace, "normal");
            (style::contains_sub(white_space, "pre"), style::contains_sub(white_space, "nowrap") || white_space == "pre")
        }
    }
    pub(super) fn is_rtl(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST { (self.layout_flags & LF_RTL) != 0 } else { self.field_keyword(Field::Direction, "ltr") == "rtl" }
    }
    pub(super) fn is_size_container(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST {
            (self.layout_flags & LF_CONTAINER_SIZE_INLINE) != 0
        } else {
            let container_type = self.field_keyword(Field::ContainerType, "normal");
            container_type == "size" || container_type == "inline-size"
        }
    }
    pub(super) fn is_strict_size_container(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST {
            (self.layout_flags & LF_CONTAINER_STRICT_SIZE) != 0
        } else {
            self.field_keyword(Field::ContainerType, "normal") == "size"
        }
    }
    pub(super) fn has_aspect_ratio(&self) -> bool {
        if crate::layout::WASM_BODY2_FAST {
            (self.layout_flags & LF_HAS_ASPECT_RATIO) != 0
        } else {
            let raw = self.get(Field::AspectRatio);
            !raw.is_empty() && raw != "auto"
        }
    }
    #[cfg(test)]
    pub(crate) fn layout_flags_for_test(&self) -> u32 { self.layout_flags }

    pub(super) fn resolved_px(&self, field: Field, basis: f32, font: f32) -> f32 {
        style::resolved(self.get(field), basis, font, self.ch_width).unwrap_or(0.0)
    }

    #[inline]
    pub(super) fn has_multicol_style(&self) -> bool {
        if crate::layout::WASM_BODY6_FAST {
            (self.layout_flags & LF_MULTICOL_RAW) != 0
        } else {
            !self.get(Field::ColumnCount).is_empty()
                || !self.get(Field::ColumnWidth).is_empty()
                || !self.get(Field::Columns).is_empty()
        }
    }

    /// M396: inline fast path only resolves pre-parsed px lengths; percent/em/
    /// rem/ch/dynamic unit math moves to a cold helper so the 241-node FULL
    /// cold mount (all px lengths) does not Liftoff-compile it at every call site.
    #[inline]
    fn resolve_length_slot(&self, slot: CachedLength, field: Field, basis: f32, font: f32) -> Option<f32> {
        match slot {
            CachedLength::Known(value) => value,
            other => self.resolve_length_slot_slow(other, field, basis, font),
        }
    }

    #[cold]
    #[inline(never)]
    fn resolve_length_slot_slow(&self, slot: CachedLength, field: Field, basis: f32, font: f32) -> Option<f32> {
        match slot {
            CachedLength::Known(value) => value,
            CachedLength::Percent(value) => Some(basis * value / 100.0),
            CachedLength::Em(value) => Some(value * font),
            CachedLength::Rem(value) => Some(value * 16.0),
            CachedLength::Ch(value) => if self.ch_width > 0.0 { Some(value * self.ch_width) } else { None },
            _ => self.resolve_length_dynamic(field, basis, font),
        }
    }

    /// M396: min/max-width resolution + border-box shrink cold branch. The
    /// 241-node FULL scene has neither min-width nor max-width, so both slots
    /// are Known(None) and this returns without compiling the slow helper.
    #[inline]
    pub(super) fn min_max_width_len(
        &self,
        basis: f32,
        font: f32,
        border_box: bool,
        chrome: f32,
    ) -> (Option<f32>, Option<f32>) {
        if matches!(self.lengths[LengthSlot::MinWidth as usize], CachedLength::Known(None))
            && matches!(self.lengths[LengthSlot::MaxWidth as usize], CachedLength::Known(None))
        {
            return (None, None);
        }
        self.min_max_width_len_slow(basis, font, border_box, chrome)
    }

    #[cold]
    #[inline(never)]
    fn min_max_width_len_slow(
        &self,
        basis: f32,
        font: f32,
        border_box: bool,
        chrome: f32,
    ) -> (Option<f32>, Option<f32>) {
        let shrink = |value: Option<f32>| value.map(|px| if border_box { (px - chrome).max(0.0) } else { px });
        let min_w = shrink(if crate::layout::WASM_BODY6_FAST { self.min_width_len(basis, font) } else { self.length_key("minWidth", basis, font) });
        let max_w = shrink(if crate::layout::WASM_BODY6_FAST { self.max_width_len(basis, font) } else { self.length_key("maxWidth", basis, font) });
        (min_w, max_w)
    }

    /// M396: min/max-height resolution + percentage guard + border-box shrink
    /// cold branch (both slots Known(None) in the 241-node FULL scene).
    #[inline]
    pub(super) fn min_max_height_len(
        &self,
        basis: f32,
        font: f32,
        border_box: bool,
        chrome_v: f32,
    ) -> (Option<f32>, Option<f32>) {
        if matches!(self.lengths[LengthSlot::MinHeight as usize], CachedLength::Known(None))
            && matches!(self.lengths[LengthSlot::MaxHeight as usize], CachedLength::Known(None))
        {
            return (None, None);
        }
        self.min_max_height_len_slow(basis, font, border_box, chrome_v)
    }

    #[cold]
    #[inline(never)]
    fn min_max_height_len_slow(
        &self,
        basis: f32,
        font: f32,
        border_box: bool,
        chrome_v: f32,
    ) -> (Option<f32>, Option<f32>) {
        let shrink_v = |value: Option<f32>| value.map(|px| if border_box { (px - chrome_v).max(0.0) } else { px });
        let min_h_raw = if crate::layout::WASM_BODY6_FAST { self.min_height_len(basis, font) } else { self.length_key("minHeight", basis, font) };
        let min_h = match min_h_raw {
            Some(_) if basis <= 0.0 && self.get(Field::MinHeight).contains('%') => None,
            other => shrink_v(other),
        };
        let max_h_raw = if crate::layout::WASM_BODY6_FAST { self.max_height_len(basis, font) } else { self.length_key("maxHeight", basis, font) };
        let max_h = match max_h_raw {
            Some(_) if basis <= 0.0 && self.get(Field::MaxHeight).contains('%') => None,
            other => shrink_v(other),
        };
        (min_h, max_h)
    }

    /// M396: height resolution with the indefinite-containing-block percent
    /// guard split to a cold helper; the 241-node FULL scene always lays out
    /// against a positive containing height and px lengths.
    #[inline]
    pub(super) fn height_len_guarded(&self, basis: f32, font: f32) -> Option<f32> {
        let raw = if crate::layout::WASM_BODY6_FAST { self.height_len(basis, font) } else { self.length_key("height", basis, font) };
        match raw {
            Some(value) if basis <= 0.0 => self.height_len_indefinite(value, font),
            other => other,
        }
    }

    #[cold]
    #[inline(never)]
    fn height_len_indefinite(&self, value: f32, _font: f32) -> Option<f32> {
        if self.get(Field::Height).contains('%') { None } else { Some(value) }
    }

    #[inline]
    pub(super) fn has_line_clamp_field(&self) -> bool {
        self.fields[Field::WebkitLineClamp as usize].is_some()
    }

    #[cold]
    #[inline(never)]
    fn resolve_length_dynamic(&self, field: Field, basis: f32, font: f32) -> Option<f32> {
        style::resolved(self.get(field), basis, font, self.ch_width)
    }

    #[inline] pub(super) fn line_height_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::LineHeight as usize], Field::LineHeight, basis, font) }
    #[inline] pub(super) fn width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Width as usize], Field::Width, basis, font) }
    #[inline] pub(super) fn height_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Height as usize], Field::Height, basis, font) }
    #[inline] pub(super) fn min_width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::MinWidth as usize], Field::MinWidth, basis, font) }
    #[inline] pub(super) fn min_height_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::MinHeight as usize], Field::MinHeight, basis, font) }
    #[inline] pub(super) fn max_width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::MaxWidth as usize], Field::MaxWidth, basis, font) }
    #[inline] pub(super) fn max_height_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::MaxHeight as usize], Field::MaxHeight, basis, font) }
    #[inline] pub(super) fn top_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Top as usize], Field::Top, basis, font) }
    #[inline] pub(super) fn right_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Right as usize], Field::Right, basis, font) }
    #[inline] pub(super) fn bottom_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Bottom as usize], Field::Bottom, basis, font) }
    #[inline] pub(super) fn left_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Left as usize], Field::Left, basis, font) }
    #[inline] pub(super) fn column_width_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::ColumnWidth as usize], Field::ColumnWidth, basis, font) }
    #[inline] pub(super) fn column_gap_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::ColumnGap as usize], Field::ColumnGap, basis, font) }
    #[inline] pub(super) fn row_gap_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::RowGap as usize], Field::RowGap, basis, font) }
    #[inline] pub(super) fn flex_basis_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::FlexBasis as usize], Field::FlexBasis, basis, font) }
    #[inline] pub(super) fn flex_grow_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::FlexGrow as usize], Field::FlexGrow, basis, font) }
    #[inline] pub(super) fn flex_shrink_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::FlexShrink as usize], Field::FlexShrink, basis, font) }
    #[inline] pub(super) fn order_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::Order as usize], Field::Order, basis, font) }
    #[inline] pub(super) fn text_indent_len(&self, basis: f32, font: f32) -> Option<f32> { self.resolve_length_slot(self.lengths[LengthSlot::TextIndent as usize], Field::TextIndent, basis, font) }

    pub(super) fn length_key(&self, key: &str, basis: f32, font: f32) -> Option<f32> {
        let lengths = &self.lengths;
        let slot = match key {
            "lineHeight" => Some(lengths[LengthSlot::LineHeight as usize]),
            "width" => Some(lengths[LengthSlot::Width as usize]),
            "height" => Some(lengths[LengthSlot::Height as usize]),
            "minWidth" => Some(lengths[LengthSlot::MinWidth as usize]),
            "minHeight" => Some(lengths[LengthSlot::MinHeight as usize]),
            "maxWidth" => Some(lengths[LengthSlot::MaxWidth as usize]),
            "maxHeight" => Some(lengths[LengthSlot::MaxHeight as usize]),
            "top" => Some(lengths[LengthSlot::Top as usize]),
            "right" => Some(lengths[LengthSlot::Right as usize]),
            "bottom" => Some(lengths[LengthSlot::Bottom as usize]),
            "left" => Some(lengths[LengthSlot::Left as usize]),
            "columnWidth" => Some(lengths[LengthSlot::ColumnWidth as usize]),
            "columnGap" => Some(lengths[LengthSlot::ColumnGap as usize]),
            "rowGap" => Some(lengths[LengthSlot::RowGap as usize]),
            "flexBasis" => Some(lengths[LengthSlot::FlexBasis as usize]),
            "flexGrow" => Some(lengths[LengthSlot::FlexGrow as usize]),
            "flexShrink" => Some(lengths[LengthSlot::FlexShrink as usize]),
            "order" => Some(lengths[LengthSlot::Order as usize]),
            "textIndent" => Some(lengths[LengthSlot::TextIndent as usize]),
            _ => None,
        };
        match slot {
            Some(CachedLength::Known(value)) => value,
            Some(CachedLength::Percent(value)) => Some(basis * value / 100.0),
            Some(CachedLength::Em(value)) => Some(value * font),
            Some(CachedLength::Rem(value)) => Some(value * 16.0),
            Some(CachedLength::Ch(value)) => if self.ch_width > 0.0 { Some(value * self.ch_width) } else { None },
            _ => style::resolved(self.raw(key), basis, font, self.ch_width),
        }
    }

    /// 与旧 `style_changed_mask(&Value,&Value)` 等价的权威 changed_mask（按原始键值对逐键对拍）。
    pub(crate) fn changed_mask(&self, next: &CompiledStyle) -> u16 {
        let mut mask = if self.font_metrics_id != next.font_metrics_id { style::MASK_FONT } else { 0u16 };
        let (mut i, mut j) = (0usize, 0usize);
        while i < self.raw_pairs.len() || j < next.raw_pairs.len() {
            let (key, changed) = if j >= next.raw_pairs.len() {
                let (key, _) = &self.raw_pairs[i];
                i += 1;
                (key.as_ref(), true)
            } else if i >= self.raw_pairs.len() {
                let (key, _) = &next.raw_pairs[j];
                j += 1;
                (key.as_ref(), true)
            } else {
                let (left_key, left_value) = &self.raw_pairs[i];
                let (right_key, right_value) = &next.raw_pairs[j];
                match left_key.cmp(right_key) {
                    std::cmp::Ordering::Less => { i += 1; (left_key.as_ref(), true) }
                    std::cmp::Ordering::Greater => { j += 1; (right_key.as_ref(), true) }
                    std::cmp::Ordering::Equal => {
                        i += 1;
                        j += 1;
                        (left_key.as_ref(), !raw_value_eq(&self.arena, left_value, &next.arena, right_value))
                    }
                }
            };
            if changed {
                match style::key_mask(key) {
                    Some(bits) => mask |= bits,
                    None => return style::MASK_ALL,
                }
            }
        }
        mask & style::MASK_ALL
    }
}

// M469 length/edge table contract: LENGTH_FIELDS[slot] must equal the Field named
// by LengthSlot (the enum order is the slot index); EDGE_FIELDS groups 4 margin,
// 4 padding, 4 border entries filled into edge_px[index >> 2][index & 3].
const _: () = {
    assert!(LengthSlot::TextIndent as usize + 1 == LENGTH_SLOT_COUNT);
    assert!(LENGTH_FIELDS[LengthSlot::LineHeight as usize] as usize == Field::LineHeight as usize);
    assert!(LENGTH_FIELDS[LengthSlot::Width as usize] as usize == Field::Width as usize);
    assert!(LENGTH_FIELDS[LengthSlot::Height as usize] as usize == Field::Height as usize);
    assert!(LENGTH_FIELDS[LengthSlot::MinWidth as usize] as usize == Field::MinWidth as usize);
    assert!(LENGTH_FIELDS[LengthSlot::MinHeight as usize] as usize == Field::MinHeight as usize);
    assert!(LENGTH_FIELDS[LengthSlot::MaxWidth as usize] as usize == Field::MaxWidth as usize);
    assert!(LENGTH_FIELDS[LengthSlot::MaxHeight as usize] as usize == Field::MaxHeight as usize);
    assert!(LENGTH_FIELDS[LengthSlot::Top as usize] as usize == Field::Top as usize);
    assert!(LENGTH_FIELDS[LengthSlot::Right as usize] as usize == Field::Right as usize);
    assert!(LENGTH_FIELDS[LengthSlot::Bottom as usize] as usize == Field::Bottom as usize);
    assert!(LENGTH_FIELDS[LengthSlot::Left as usize] as usize == Field::Left as usize);
    assert!(LENGTH_FIELDS[LengthSlot::ColumnWidth as usize] as usize == Field::ColumnWidth as usize);
    assert!(LENGTH_FIELDS[LengthSlot::ColumnGap as usize] as usize == Field::ColumnGap as usize);
    assert!(LENGTH_FIELDS[LengthSlot::RowGap as usize] as usize == Field::RowGap as usize);
    assert!(LENGTH_FIELDS[LengthSlot::FlexBasis as usize] as usize == Field::FlexBasis as usize);
    assert!(LENGTH_FIELDS[LengthSlot::FlexGrow as usize] as usize == Field::FlexGrow as usize);
    assert!(LENGTH_FIELDS[LengthSlot::FlexShrink as usize] as usize == Field::FlexShrink as usize);
    assert!(LENGTH_FIELDS[LengthSlot::Order as usize] as usize == Field::Order as usize);
    assert!(LENGTH_FIELDS[LengthSlot::TextIndent as usize] as usize == Field::TextIndent as usize);
    assert!(EDGE_FIELDS[0] as usize == Field::MarginTop as usize);
    assert!(EDGE_FIELDS[1] as usize == Field::MarginRight as usize);
    assert!(EDGE_FIELDS[2] as usize == Field::MarginBottom as usize);
    assert!(EDGE_FIELDS[3] as usize == Field::MarginLeft as usize);
    assert!(EDGE_FIELDS[4] as usize == Field::PaddingTop as usize);
    assert!(EDGE_FIELDS[5] as usize == Field::PaddingRight as usize);
    assert!(EDGE_FIELDS[6] as usize == Field::PaddingBottom as usize);
    assert!(EDGE_FIELDS[7] as usize == Field::PaddingLeft as usize);
    assert!(EDGE_FIELDS[8] as usize == Field::BorderTopWidth as usize);
    assert!(EDGE_FIELDS[9] as usize == Field::BorderRightWidth as usize);
    assert!(EDGE_FIELDS[10] as usize == Field::BorderBottomWidth as usize);
    assert!(EDGE_FIELDS[11] as usize == Field::BorderLeftWidth as usize);
    assert!(FONT_INPUT_FIELDS[0] as usize == Field::FontFamily as usize);
    assert!(FONT_INPUT_FIELDS[1] as usize == Field::FontSize as usize);
    assert!(FONT_INPUT_FIELDS[2] as usize == Field::FontWeight as usize);
    assert!(FONT_INPUT_FIELDS[3] as usize == Field::FontStyle as usize);
    assert!(FONT_INPUT_FIELDS[4] as usize == Field::FontStretch as usize);
    assert!(FONT_INPUT_FIELDS[5] as usize == Field::LetterSpacing as usize);
    assert!(FONT_INPUT_FIELDS[6] as usize == Field::WordSpacing as usize);
    assert!(FONT_INPUT_FIELDS[7] as usize == Field::TextTransform as usize);
    assert!(FONT_INPUT_FIELDS[8] as usize == Field::FontVariantNumeric as usize);
    assert!(FONT_INPUT_FIELDS[9] as usize == Field::FontFeatureSettings as usize);
    assert!(FONT_INPUT_FIELDS[10] as usize == Field::FontKerning as usize);
    assert!(FONT_INPUT_FIELDS[11] as usize == Field::Direction as usize);
};

#[cfg(test)]
mod tests {
    use super::*;

    fn style(value: serde_json::Value) -> CompiledStyle {
        CompiledStyle::from_value(&value)
    }

    #[test]
    fn font_metrics_id_matches_canonical_key_and_mask_rules() {
        let base = style(serde_json::json!({ "fontSize": "12px", "lineHeight": "20px", "opacity": "1" }));
        assert_eq!(base.font_metrics_id(), fnv1a32(base.font_signature_key()));
        assert_ne!(base.font_metrics_id(), 0);

        // lineHeight 改变 → STYLE_FONT，但不属于 FontSignature，font_metrics_id 不变
        let lh = style(serde_json::json!({ "fontSize": "12px", "lineHeight": "26px", "opacity": "1" }));
        assert_eq!(lh.font_metrics_id(), base.font_metrics_id());
        assert_eq!(base.changed_mask(&lh) & style::MASK_FONT, style::MASK_FONT);

        // fontSize 改变 → font_metrics_id 与 STYLE_FONT 同步变化
        let fs = style(serde_json::json!({ "fontSize": "16px", "lineHeight": "20px", "opacity": "1" }));
        assert_ne!(fs.font_metrics_id(), base.font_metrics_id());
        assert_eq!(base.changed_mask(&fs), style::MASK_FONT);

        // paint-only 变化 → changed_mask 0 且 font_metrics_id 不变
        let paint = style(serde_json::json!({ "fontSize": "12px", "lineHeight": "20px", "opacity": "0.5" }));
        assert_eq!(paint.font_metrics_id(), base.font_metrics_id());
        assert_eq!(base.changed_mask(&paint), 0);
    }

    #[test]
    fn text_align_kind_matches_baseline_normalization() {
        let cases = [
            ("start", 0u8), ("end", 1), ("center", 2), ("right", 1), ("left", 0),
            ("-webkit-center", 2), ("unknown", 0),
        ];
        for (align, expected_ltr) in cases {
            for (direction, rtl) in [("ltr", false), ("rtl", true)] {
                let style = style(serde_json::json!({ "textAlign": align, "direction": direction }));
                let raw = style.keyword("textAlign", "start");
                let actual = style.text_align_kind();
                assert_eq!(actual, normalized_text_align_kind(raw, rtl), "align={align} dir={direction}");
                if !rtl { assert_eq!(actual, expected_ltr, "align={align} ltr"); }
                else if align == "start" { assert_eq!(actual, 1); }
                else if align == "end" { assert_eq!(actual, 0); }
                else { assert_eq!(actual, expected_ltr, "align={align} rtl"); }
            }
        }
    }

    #[test]
    fn layout_flags_match_string_predicates() {
        let cases = [
            serde_json::json!({}),
            serde_json::json!({ "display": "none" }),
            serde_json::json!({ "display": "flex" }),
            serde_json::json!({ "display": "inline-flex" }),
            serde_json::json!({ "display": "grid" }),
            serde_json::json!({ "display": "inline-grid" }),
            serde_json::json!({ "display": "inline" }),
            serde_json::json!({ "display": "inline-block" }),
            serde_json::json!({ "display": "table" }),
            serde_json::json!({ "display": "inline-table" }),
            serde_json::json!({ "display": "flow-root" }),
            serde_json::json!({ "display": "table-cell" }),
            serde_json::json!({ "position": "relative" }),
            serde_json::json!({ "position": "absolute" }),
            serde_json::json!({ "position": "fixed" }),
            serde_json::json!({ "overflow": "hidden" }),
            serde_json::json!({ "float": "left" }),
        ];
        for value in cases {
            let style = style(value.clone());
            let display = style.display();
            let position = style.position();
            let overflow = style.keyword("overflow", "visible");
            let float_value = style.keyword("float", "none");
            let flags = style.layout_flags_for_test();
            let expect_bfc = !matches!(overflow, "visible") || float_value != "none"
                || matches!(position, "absolute" | "fixed")
                || display.contains("inline-block") || display.contains("inline-flex")
                || display.contains("inline-grid") || display.contains("inline-table")
                || display == "flow-root" || display == "table-cell" || display == "flex" || display == "grid";
            assert_eq!(style.is_display_none(), display == "none", "{value}");
            assert_eq!(style.is_out_of_flow(), matches!(position, "absolute" | "fixed"), "{value}");
            assert_eq!(style.is_fixed(), position == "fixed", "{value}");
            assert_eq!(style.is_positioned(), position != "static", "{value}");
            assert_eq!(style.is_flex_container(), display.contains("flex"), "{value}");
            assert_eq!(style.is_grid_container(), display.contains("grid"), "{value}");
            assert_eq!(style.is_inline_display(), display.contains("inline"), "{value}");
            assert_eq!(style.is_inline_start(), display.starts_with("inline"), "{value}");
            assert_eq!(style.is_table_container(), matches!(display, "table" | "inline-table"), "{value}");
            assert_eq!(style.has_bfc_style(), expect_bfc, "{value}");
            assert_eq!((flags & LF_DISPLAY_NONE) != 0, display == "none", "{value}");
            assert_eq!((flags & LF_OUT_OF_FLOW) != 0, matches!(position, "absolute" | "fixed"), "{value}");
            assert_eq!((flags & LF_BFC_STYLE) != 0, expect_bfc, "{value}");
        }
    }

    #[test]
    fn layout_flags_extra_box_predicates_match_baseline() {
        let cases = [
            serde_json::json!({}),
            serde_json::json!({ "boxSizing": "border-box" }),
            serde_json::json!({ "boxSizing": "content-box" }),
            serde_json::json!({ "display": "table-cell" }),
            serde_json::json!({ "display": "table-cell", "boxSizing": "border-box" }),
            serde_json::json!({ "marginTop": "auto", "marginLeft": "auto" }),
            serde_json::json!({ "marginRight": "auto", "marginBottom": "auto" }),
            serde_json::json!({ "marginTop": "4px", "marginRight": "0px", "marginBottom": "auto", "marginLeft": "auto" }),
            serde_json::json!({ "overflow": "hidden" }),
            serde_json::json!({ "overflow": "visible" }),
            serde_json::json!({ "overflow": "hidden", "overflowX": "visible" }),
            serde_json::json!({ "overflow": "hidden", "overflowY": "visible" }),
            serde_json::json!({ "overflow": "auto", "overflowX": "hidden visible" }),
            serde_json::json!({ "overflowX": "scroll", "overflowY": "visible" }),
            serde_json::json!({ "overflow": "hidden", "overflowX": "   ", "overflowY": "" }),
            serde_json::json!({ "overflow": " visible  hidden ", "overflowX": "  " }),
        ];
        let axis_visible = |primary: &str, fallback: &str| -> bool {
            let chosen = if style::trim_ws(primary).is_empty() { fallback } else { primary };
            let token = chosen.split_whitespace().next().unwrap_or("visible");
            token.is_empty() || token == "visible"
        };
        for value in cases {
            let style = style(value.clone());
            let flags = style.layout_flags_for_test();
            let border_box = style.keyword("boxSizing", "content-box") == "border-box";
            let table_cell = style.display() == "table-cell";
            assert_eq!(style.is_border_box(), border_box, "{value}");
            assert_eq!((flags & LF_BOX_SIZING_BORDER_BOX) != 0, border_box, "{value}");
            assert_eq!(style.is_table_cell(), table_cell, "{value}");
            assert_eq!((flags & LF_TABLE_CELL) != 0, table_cell, "{value}");
            assert_eq!(style.margin_top_auto(), style.raw("marginTop") == "auto", "{value}");
            assert_eq!(style.margin_right_auto(), style.raw("marginRight") == "auto", "{value}");
            assert_eq!(style.margin_bottom_auto(), style.raw("marginBottom") == "auto", "{value}");
            assert_eq!(style.margin_left_auto(), style.raw("marginLeft") == "auto", "{value}");
            assert_eq!((flags & LF_MARGIN_TOP_AUTO) != 0, style.raw("marginTop") == "auto", "{value}");
            assert_eq!((flags & LF_MARGIN_RIGHT_AUTO) != 0, style.raw("marginRight") == "auto", "{value}");
            assert_eq!((flags & LF_MARGIN_BOTTOM_AUTO) != 0, style.raw("marginBottom") == "auto", "{value}");
            assert_eq!((flags & LF_MARGIN_LEFT_AUTO) != 0, style.raw("marginLeft") == "auto", "{value}");
            let overflow = style.raw("overflow");
            let x_visible = axis_visible(style.raw("overflowX"), overflow);
            let y_visible = axis_visible(style.raw("overflowY"), overflow);
            assert_eq!(style.overflow_visible_axis(true), x_visible, "{value}");
            assert_eq!(style.overflow_visible_axis(false), y_visible, "{value}");
            assert_eq!((flags & LF_OVERFLOW_X_VISIBLE) != 0, x_visible, "{value}");
            assert_eq!((flags & LF_OVERFLOW_Y_VISIBLE) != 0, y_visible, "{value}");
        }
    }

    #[test]
    fn layout_flags_body2_predicates_match_baseline() {
        let cases = [
            serde_json::json!({}),
            serde_json::json!({ "display": "inline" }),
            serde_json::json!({ "display": "inline-block" }),
            serde_json::json!({ "display": "block" }),
            serde_json::json!({ "whiteSpace": "normal" }),
            serde_json::json!({ "whiteSpace": "pre" }),
            serde_json::json!({ "whiteSpace": "pre-wrap" }),
            serde_json::json!({ "whiteSpace": "nowrap" }),
            serde_json::json!({ "whiteSpace": "pre-line" }),
            serde_json::json!({ "direction": "ltr" }),
            serde_json::json!({ "direction": "rtl" }),
            serde_json::json!({ "containerType": "size" }),
            serde_json::json!({ "containerType": "inline-size" }),
            serde_json::json!({ "containerType": "normal" }),
            serde_json::json!({ "aspectRatio": "16 / 9" }),
            serde_json::json!({ "aspectRatio": "auto" }),
            serde_json::json!({ "aspectRatio": "" }),
            serde_json::json!({ "aspectRatio": "1" }),
        ];
        for value in cases {
            let style = style(value.clone());
            let flags = style.layout_flags_for_test();
            let display_inline = style.display() == "inline";
            let white_space = style.keyword("whiteSpace", "normal");
            let preserve = white_space.contains("pre");
            let nowrap = white_space.contains("nowrap") || white_space == "pre";
            let rtl = style.keyword("direction", "ltr") == "rtl";
            let container_type = style.keyword("containerType", "normal");
            let size_any = container_type == "size" || container_type == "inline-size";
            let size_strict = container_type == "size";
            let aspect = style.raw("aspectRatio");
            let has_aspect = !aspect.is_empty() && aspect != "auto";
            assert_eq!(style.is_display_inline_exact(), display_inline, "{value}");
            assert_eq!((flags & LF_DISPLAY_INLINE_EXACT) != 0, display_inline, "{value}");
            assert_eq!(style.white_space_flags(), (preserve, nowrap), "{value}");
            assert_eq!((flags & LF_WHITE_SPACE_PRE) != 0, preserve, "{value}");
            assert_eq!((flags & LF_WHITE_SPACE_NOWRAP) != 0, nowrap, "{value}");
            assert_eq!(style.is_rtl(), rtl, "{value}");
            assert_eq!((flags & LF_RTL) != 0, rtl, "{value}");
            assert_eq!(style.is_size_container(), size_any, "{value}");
            assert_eq!((flags & LF_CONTAINER_SIZE_INLINE) != 0, size_any, "{value}");
            assert_eq!(style.is_strict_size_container(), size_strict, "{value}");
            assert_eq!((flags & LF_CONTAINER_STRICT_SIZE) != 0, size_strict, "{value}");
            assert_eq!(style.has_aspect_ratio(), has_aspect, "{value}");
            assert_eq!((flags & LF_HAS_ASPECT_RATIO) != 0, has_aspect, "{value}");
        }
    }

    const FONT_CACHE_TEST_INPUTS: [(&str, &str); 19] = [
        ("fontFamily", "\"Inter\", sans-serif"),
        ("fontSize", "14px"),
        ("fontWeight", "700"),
        ("fontStyle", "italic"),
        ("fontStretch", "75%"),
        ("letterSpacing", "0.5px"),
        ("wordSpacing", "2px"),
        ("textTransform", "uppercase"),
        ("fontVariantNumeric", "tabular-nums"),
        ("fontFeatureSettings", "\"kern\" 1"),
        ("fontKerning", "normal"),
        ("direction", "rtl"),
        ("writingMode", "vertical-rl"),
        ("textOrientation", "upright"),
        ("unicodeBidi", "embed"),
        ("lang", "zh-CN"),
        ("opticalSizing", "none"),
        ("variationSettings", "\"wght\" 600"),
        ("synthesis", "none"),
    ];

    fn style_with_pairs(pairs: &[(&str, &str)]) -> CompiledStyle {
        let mut map = serde_json::Map::new();
        for (key, value) in pairs {
            map.insert((*key).to_string(), serde_json::Value::String((*value).to_string()));
        }
        CompiledStyle::from_value(&serde_json::Value::Object(map))
    }

    #[test]
    fn wasm_body9_font_signature_cache_matches_uncached_for_all_inputs() {
        let base_pairs: Vec<(&str, &str)> = FONT_CACHE_TEST_INPUTS.to_vec();
        let base = style_with_pairs(&base_pairs);
        let reference = compile_font_signature(&base);
        assert_eq!(base.font_signature(), &reference);
        assert_eq!(base.font_metrics_id(), fnv1a32(&reference.key));
        let base_inputs = font_signature_inputs(&base);
        let expected_inputs: Vec<&str> = FONT_CACHE_TEST_INPUTS.iter().map(|(_, value)| *value).collect();
        assert_eq!(base_inputs.iter().copied().collect::<Vec<&str>>(), expected_inputs);

        let (cached_a, id_a) = cached_font_signature(&base);
        let (cached_b, id_b) = cached_font_signature(&base);
        assert_eq!(cached_a.as_ref(), &reference);
        assert_eq!(id_a, fnv1a32(&reference.key));
        assert_eq!(id_a, id_b);
        assert!(Rc::ptr_eq(&cached_a, &cached_b), "同输入应命中缓存并复用 FontSignature");

        // 仅非字体字段变化时缓存输入不变，仍应命中同一 Rc。
        let mut paint_pairs = base_pairs.clone();
        paint_pairs.push(("opacity", "0.5"));
        paint_pairs.push(("display", "flex"));
        let paint = style_with_pairs(&paint_pairs);
        let (cached_paint, id_paint) = cached_font_signature(&paint);
        assert_eq!(cached_paint.as_ref(), &compile_font_signature(&paint));
        assert_eq!(id_paint, id_a);
        assert!(Rc::ptr_eq(&cached_a, &cached_paint), "非字体字段变化不应使字体缓存失效");

        // 逐个改动 19 个字体输入：缓存结果必须始终等于无缓存编译。
        let variants: [(&str, &str); 19] = [
            ("fontFamily", "\"Roboto\", monospace"),
            ("fontSize", "18px"),
            ("fontWeight", "400"),
            ("fontStyle", "oblique 10deg"),
            ("fontStretch", "125%"),
            ("letterSpacing", "1px"),
            ("wordSpacing", "3px"),
            ("textTransform", "lowercase"),
            ("fontVariantNumeric", "oldstyle-nums"),
            ("fontFeatureSettings", "\"liga\" 0"),
            ("fontKerning", "none"),
            ("direction", "ltr"),
            ("writingMode", "sideways-rl"),
            ("textOrientation", "mixed"),
            ("unicodeBidi", "bidi-override"),
            ("lang", "ja"),
            ("opticalSizing", "auto"),
            ("variationSettings", "\"wght\" 300"),
            ("synthesis", "weight"),
        ];
        for (key, value) in variants {
            let mut pairs = base_pairs.clone();
            pairs.iter_mut().find(|(k, _)| *k == key).unwrap().1 = value;
            let variant = style_with_pairs(&pairs);
            let expected = compile_font_signature(&variant);
            let (cached, id) = cached_font_signature(&variant);
            assert_eq!(cached.as_ref(), &expected, "variant {key}");
            assert_eq!(id, fnv1a32(&expected.key), "variant {key}");
            assert_ne!(font_signature_inputs(&variant), base_inputs, "variant {key} 必须改变缓存输入");
            assert_ne!(cached.key, reference.key, "variant {key} 必须改变字体签名");
        }
    }

    #[test]
    fn wasm_body9_entries_share_arena_and_raw_lookup_matches_baseline() {
        let entries: Vec<(Cow<'static, str>, StyleRaw)> = vec![
            (Cow::Borrowed("fontFamily"), StyleRaw::Str(Rc::from("Inter"))),
            (Cow::Borrowed("fontSize"), StyleRaw::Str(Rc::from("  Roboto  "))),
            (Cow::Borrowed("fontWeight"), StyleRaw::Str(Rc::from("700"))),
            (Cow::Owned("aaaUnknown".to_string()), StyleRaw::Str(Rc::from("  x  "))),
            (Cow::Owned("zzzUnknown".to_string()), StyleRaw::Str(Rc::from(" y "))),
            (Cow::Owned("zzzUnknown".to_string()), StyleRaw::Str(Rc::from("z"))),
        ];
        let style = CompiledStyle::from_entries(entries);

        // 字符串全部并入 arena Span；未裁剪字段与 raw_pairs 共用同一字节区间，裁剪字段仅偏移切片。
        assert_eq!(style.get(Field::FontFamily), "Inter");
        assert_eq!(style.get(Field::FontSize), "Roboto");
        let (_, raw_family) = style.raw_pairs.iter().find(|(k, _)| k == "fontFamily").unwrap();
        let StyleRaw::Span(start, len) = raw_family else { panic!("fontFamily should be span"); };
        assert_eq!(&style.arena.as_str()[*start as usize..(*start + *len) as usize], "Inter");
        let family_field = style.fields[Field::FontFamily as usize].unwrap();
        assert_eq!((family_field.start, family_field.len), (*start, *len));
        let (_, raw_size) = style.raw_pairs.iter().find(|(k, _)| k == "fontSize").unwrap();
        let StyleRaw::Span(start, len) = raw_size else { panic!("fontSize should be span"); };
        assert_eq!(&style.arena.as_str()[*start as usize..(*start + *len) as usize], "  Roboto  ");
        let size_field = style.fields[Field::FontSize as usize].unwrap();
        assert_eq!(style.arena_slice(size_field), "Roboto");
        assert_eq!(size_field.start, *start + 2);
        assert_eq!(size_field.len, 6);

        // raw_pairs 必须按 key 升序且同键后写覆盖（二分查找前提）。
        let keys_order: Vec<&str> = style.raw_pairs.iter().map(|(k, _)| k.as_ref()).collect();
        let mut sorted = keys_order.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(keys_order, sorted);
        assert_eq!(style.raw("zzzUnknown"), "z");

        // 二分查找结果与基线线性扫描逐 key 一致（含未知键、缺失键、大小写不同）。
        let baseline_raw = |key: &str| -> &str {
            if let Some(index) = field_index(key) {
                return match style.fields[index] {
                    Some(span) => style.arena_slice(span),
                    None => "",
                };
            }
            for (candidate, value) in &style.raw_pairs {
                if candidate.as_ref() == key { return style::trim_ws(style.raw_text(value)); }
            }
            ""
        };
        let keys = [
            "aaaUnknown", "fontFamily", "fontSize", "fontWeight", "zzzUnknown", "zzzUnknown ",
            "AAAUNKNOWN", "missing", "",
        ];
        for key in keys {
            assert_eq!(style.raw(key), baseline_raw(key), "raw({key:?})");
        }
        assert_eq!(style.raw("aaaUnknown"), "x");
        assert_eq!(style.raw("missing"), "");
    }

    #[test]
    fn wasm_body9_family_cache_reuses_parsed_tokens() {
        let raw = "\"Inter\", system-ui, sans-serif";
        let first = cached_parse_family(raw);
        let second = cached_parse_family(raw);
        assert!(Rc::ptr_eq(&first, &second));
        assert_eq!(first.as_slice(), fs_parse_family(raw).as_slice());
        let other_raw = "\"Roboto\", monospace";
        let other = cached_parse_family(other_raw);
        assert!(!Rc::ptr_eq(&first, &other));
        assert_eq!(other.as_slice(), fs_parse_family(other_raw).as_slice());
    }

    #[test]
    fn field_sort_rank_matches_lexicographic_field_keys() {
        let mut order: Vec<usize> = (0..FIELD_COUNT).collect();
        order.sort_by(|a, b| FIELD_SPECS[*a].1.cmp(FIELD_SPECS[*b].1));
        for (rank, index) in order.iter().enumerate() {
            assert_eq!(FIELD_SORT_RANK[*index] as usize, rank);
            assert_eq!(FIELD_SORT_ORDER[rank] as usize, *index);
        }
    }

    #[test]
    fn typed_fast_sort_matches_generic_sort_with_arena() {
        let order = [0usize, 1, 2, 69, 79]; // display, position, boxSizing, fontSize, fontWeight
        let values = [" block ", " relative ", " border-box ", " 14px ", "700"];
        let generic_entries: Vec<(Cow<'static, str>, StyleRaw)> = order.iter().zip(values.iter())
            .map(|(index, value)| (Cow::Borrowed(style_field_key(*index).unwrap()), StyleRaw::Str(Rc::from(*value))))
            .collect();
        let generic = CompiledStyle::from_entries(generic_entries);

        let mut arena = String::new();
        let mut typed_fields: Vec<(u16, StyleRaw)> = Vec::new();
        for (index, value) in order.iter().zip(values.iter()) {
            let start = arena.len() as u32;
            arena.push_str(value);
            typed_fields.push((*index as u16, StyleRaw::Span(start, value.len() as u32)));
        }
        let typed = CompiledStyle::from_typed_entries(arena, typed_fields, Vec::new());
        assert!(typed == generic);
        assert_eq!(typed.template_canonical_bytes(), generic.template_canonical_bytes());
        assert_eq!(typed.font_metrics_id(), generic.font_metrics_id());
        assert_eq!(typed.font_signature(), generic.font_signature());
        assert_eq!(typed.raw("display"), "block");
        assert_eq!(typed.raw("fontSize"), "14px");
    }

    #[test]
    fn m375_field_get_and_field_keyword_match_string_raw_for_all_fields() {
        let mut map = serde_json::Map::new();
        for (_, key) in FIELD_SPECS.iter() {
            map.insert((*key).to_string(), serde_json::Value::String(format!("  {key}-value  ")));
        }
        map.insert("zzzExtra".to_string(), serde_json::Value::String("  e  ".to_string()));
        map.insert("overflowY".to_string(), serde_json::Value::String("  hidden  ".to_string()));
        map.insert("AAAUnknown".to_string(), serde_json::Value::String(" q ".to_string()));
        let all_style = CompiledStyle::from_value(&serde_json::Value::Object(map));
        for (field, key) in FIELD_SPECS.iter() {
            let expected = format!("{key}-value");
            assert_eq!(all_style.get(*field), expected, "get({key})");
            assert_eq!(all_style.get(*field), all_style.raw(key), "get vs raw({key})");
            assert_eq!(all_style.field_keyword(*field, "FALLBACK"), expected, "field_keyword({key})");
        }
        // 空白值裁剪后等价于缺省：raw / get 同为 ""，field_keyword 回退。
        let blank = style(serde_json::json!({ "height": "   ", "width": "\t " }));
        assert_eq!(blank.get(Field::Height), "");
        assert_eq!(blank.get(Field::Height), blank.raw("height"));
        assert_eq!(blank.field_keyword(Field::Height, "FALLBACK"), "FALLBACK");
        assert_eq!(blank.get(Field::Width), "");
        assert_eq!(blank.field_keyword(Field::Width, "FALLBACK"), "FALLBACK");

        // 空样式：get/get_keyword 回退与 raw 一致。
        let empty = style(serde_json::json!({}));
        for (field, key) in FIELD_SPECS.iter() {
            assert_eq!(empty.get(*field), "");
            assert_eq!(empty.get(*field), empty.raw(key));
            assert_eq!(empty.field_keyword(*field, "FALLBACK"), "FALLBACK");
        }
    }

    #[test]
    fn m375_extra_raw_matches_raw_for_non_field_keys_and_matches_case_sensitivity() {
        let s = style(serde_json::json!({
            "height": " 40px ",
            "Height": " 99px ",
            "zzzUnknown": "  z  ",
            "overflowY": "  hidden  ",
            "writingMode": " vertical-rl ",
            "minheight": " 12px ",
            "emptyExtra": "  ",
            "nullExtra": null,
            "numExtra": 7,
            "boolExtra": true
        }));
        // 已知字段：大小写敏感（Height 只是额外键，不覆盖 height）。
        assert_eq!(s.get(Field::Height), "40px");
        assert_eq!(s.raw("height"), "40px");
        assert_eq!(s.raw("Height"), "99px");
        assert_eq!(s.raw("HEIGHT"), "");
        assert_eq!(s.field_keyword(Field::Height, "FALLBACK"), "40px");

        let non_field_keys = [
            "Height", "zzzUnknown", "overflowY", "writingMode", "minheight",
            "emptyExtra", "nullExtra", "numExtra", "boolExtra", "missing", "", "HEIGHT",
        ];
        for key in non_field_keys {
            assert_eq!(s.extra_raw(key), s.raw(key), "extra_raw({key:?})");
        }
        assert_eq!(s.extra_raw("zzzUnknown"), "z");
        assert_eq!(s.extra_raw("overflowY"), "hidden");
        assert_eq!(s.extra_raw("writingMode"), "vertical-rl");
        assert_eq!(s.extra_raw("Height"), "99px");
        assert_eq!(s.extra_raw("minheight"), "12px");
        assert_eq!(s.extra_raw("emptyExtra"), "");
        assert_eq!(s.extra_raw("nullExtra"), "");
        assert_eq!(s.extra_raw("numExtra"), "");
        assert_eq!(s.extra_raw("boolExtra"), "");
        assert_eq!(s.extra_raw("missing"), "");
        assert_eq!(s.extra_raw(""), "");
        assert_eq!(s.extra_raw("HEIGHT"), "");

        // 无 extras 时 extra_raw 恒空，与 raw 的缺省语义一致。
        let plain = style(serde_json::json!({ "display": "block" }));
        for key in ["overflowY", "zzzUnknown", "missing", ""] {
            assert_eq!(plain.extra_raw(key), "");
            assert_eq!(plain.extra_raw(key), plain.raw(key));
        }

        // typed 路径（无 extras / 有 extras）下 extra_raw 与 raw 等价。
        let mut arena = String::new();
        let mut fields = Vec::new();
        for (index, value) in [(Field::Display as u16, " block "), (Field::Height as u16, " 30px ")] {
            let start = arena.len() as u32;
            arena.push_str(value);
            fields.push((index, StyleRaw::Span(start, value.len() as u32)));
        }
        let typed = CompiledStyle::from_typed_entries(arena, fields, Vec::new());
        assert_eq!(typed.get(Field::Height), "30px");
        assert_eq!(typed.extra_raw("overflowY"), "");
        assert_eq!(typed.extra_raw("overflowY"), typed.raw("overflowY"));

        let mut arena = String::new();
        let mut fields = Vec::new();
        let value = " 44px ";
        let start = arena.len() as u32;
        arena.push_str(value);
        fields.push((Field::Height as u16, StyleRaw::Span(start, value.len() as u32)));
        let mut extras: Vec<(StyleKey, StyleRaw)> = Vec::new();
        let extra_start = arena.len() as u32;
        arena.push_str("  scroll ");
        extras.push((Cow::Borrowed("overflowY"), StyleRaw::Span(extra_start, "  scroll ".len() as u32)));
        let typed_extra = CompiledStyle::from_typed_entries(arena, fields, extras);
        assert_eq!(typed_extra.get(Field::Height), "44px");
        assert_eq!(typed_extra.extra_raw("overflowY"), "scroll");
        assert_eq!(typed_extra.extra_raw("overflowY"), typed_extra.raw("overflowY"));
    }

    #[test]
    fn m375_length_field_accessors_match_string_length_key() {
        let s = style(serde_json::json!({
            "width": "11px", "height": "12px", "minWidth": "13px", "minHeight": "14px",
            "maxWidth": "15px", "maxHeight": "16px", "lineHeight": "17px",
            "top": "18px", "right": "19px", "bottom": "20px", "left": "21px",
            "columnWidth": "22px", "columnGap": "23px", "rowGap": "24px",
            "flexBasis": "25px", "flexGrow": "26px", "flexShrink": "27px",
            "order": "28px", "textIndent": "29px"
        }));
        let checks: [(&str, Option<f32>, Option<f32>, Field); 19] = [
            ("lineHeight", s.line_height_len(100.0, 16.0), Some(17.0), Field::LineHeight),
            ("width", s.width_len(100.0, 16.0), Some(11.0), Field::Width),
            ("height", s.height_len(100.0, 16.0), Some(12.0), Field::Height),
            ("minWidth", s.min_width_len(100.0, 16.0), Some(13.0), Field::MinWidth),
            ("minHeight", s.min_height_len(100.0, 16.0), Some(14.0), Field::MinHeight),
            ("maxWidth", s.max_width_len(100.0, 16.0), Some(15.0), Field::MaxWidth),
            ("maxHeight", s.max_height_len(100.0, 16.0), Some(16.0), Field::MaxHeight),
            ("top", s.top_len(100.0, 16.0), Some(18.0), Field::Top),
            ("right", s.right_len(100.0, 16.0), Some(19.0), Field::Right),
            ("bottom", s.bottom_len(100.0, 16.0), Some(20.0), Field::Bottom),
            ("left", s.left_len(100.0, 16.0), Some(21.0), Field::Left),
            ("columnWidth", s.column_width_len(100.0, 16.0), Some(22.0), Field::ColumnWidth),
            ("columnGap", s.column_gap_len(100.0, 16.0), Some(23.0), Field::ColumnGap),
            ("rowGap", s.row_gap_len(100.0, 16.0), Some(24.0), Field::RowGap),
            ("flexBasis", s.flex_basis_len(100.0, 16.0), Some(25.0), Field::FlexBasis),
            ("flexGrow", s.flex_grow_len(100.0, 16.0), Some(26.0), Field::FlexGrow),
            ("flexShrink", s.flex_shrink_len(100.0, 16.0), Some(27.0), Field::FlexShrink),
            ("order", s.order_len(100.0, 16.0), Some(28.0), Field::Order),
            ("textIndent", s.text_indent_len(100.0, 16.0), Some(29.0), Field::TextIndent),
        ];
        for (key, actual, expected, field) in checks.into_iter() {
            assert_eq!(actual, expected, "{key} field accessor value");
            assert_eq!(actual, s.length_key(key, 100.0, 16.0), "{key} vs length_key");
            assert_eq!(s.get(field), s.raw(key), "{key} get vs raw");
        }

        let units = style(serde_json::json!({
            "width": "50%", "height": "2em", "minWidth": "2rem", "maxWidth": "3ch",
            "chWidth": "8px", "lineHeight": "120%", "flexBasis": "1.5rem",
            "columnGap": "1ch", "rowGap": "10%", "order": "3", "textIndent": "1em",
            "minHeight": "25%", "maxHeight": "1.25rem", "flexGrow": "2",
            "flexShrink": "0.5", "top": "5%", "right": "1em", "bottom": "1rem",
            "left": "2ch", "columnWidth": "40%"
        }));
        assert_eq!(units.width_len(200.0, 10.0), Some(100.0));
        assert_eq!(units.height_len(200.0, 10.0), Some(20.0));
        assert_eq!(units.min_width_len(200.0, 10.0), Some(32.0));
        assert_eq!(units.max_width_len(200.0, 10.0), Some(24.0));
        assert_eq!(units.line_height_len(200.0, 10.0), Some(240.0));
        assert_eq!(units.flex_basis_len(200.0, 10.0), Some(24.0));
        assert_eq!(units.column_gap_len(200.0, 10.0), Some(8.0));
        assert_eq!(units.row_gap_len(200.0, 10.0), Some(20.0));
        assert_eq!(units.order_len(200.0, 10.0), Some(3.0));
        assert_eq!(units.text_indent_len(200.0, 10.0), Some(10.0));
        assert_eq!(units.min_height_len(200.0, 10.0), Some(50.0));
        assert_eq!(units.max_height_len(200.0, 10.0), Some(20.0));
        assert_eq!(units.flex_grow_len(200.0, 10.0), Some(2.0));
        assert_eq!(units.flex_shrink_len(200.0, 10.0), Some(0.5));
        assert_eq!(units.top_len(200.0, 10.0), Some(10.0));
        assert_eq!(units.right_len(200.0, 10.0), Some(10.0));
        assert_eq!(units.bottom_len(200.0, 10.0), Some(16.0));
        assert_eq!(units.left_len(200.0, 10.0), Some(16.0));
        assert_eq!(units.column_width_len(200.0, 10.0), Some(80.0));
        for (key, method_bits) in [
            ("width", units.width_len(200.0, 10.0)),
            ("height", units.height_len(200.0, 10.0)),
            ("minWidth", units.min_width_len(200.0, 10.0)),
            ("maxWidth", units.max_width_len(200.0, 10.0)),
            ("lineHeight", units.line_height_len(200.0, 10.0)),
            ("flexBasis", units.flex_basis_len(200.0, 10.0)),
            ("columnGap", units.column_gap_len(200.0, 10.0)),
            ("rowGap", units.row_gap_len(200.0, 10.0)),
            ("order", units.order_len(200.0, 10.0)),
            ("textIndent", units.text_indent_len(200.0, 10.0)),
        ] {
            assert_eq!(method_bits, units.length_key(key, 200.0, 10.0), "{key} unit form");
        }

        // 动态表达式：fallback 走 style::resolved(get(field))，与按 key 取 raw 的基线等价。
        let dynamic = style(serde_json::json!({
            "width": "min(25rem, 100%)", "height": "calc(10px + 2em)", "fontSize": "1.5em",
            "lineHeight": "120%", "marginTop": "10px", "marginLeft": "1em"
        }));
        for (field, key) in [
            (Field::Width, "width"), (Field::Height, "height"), (Field::FontSize, "fontSize"),
            (Field::LineHeight, "lineHeight"), (Field::MarginTop, "marginTop"), (Field::MarginLeft, "marginLeft"),
        ] {
            let expected = style::resolved(dynamic.raw(key), 200.0, 16.0, dynamic.ch_width).unwrap_or(0.0);
            assert_eq!(dynamic.resolved_px(field, 200.0, 16.0), expected, "resolved_px({key})");
        }
        assert_eq!(dynamic.width_len(200.0, 16.0), style::resolved(dynamic.raw("width"), 200.0, 16.0, dynamic.ch_width));
        assert_eq!(dynamic.height_len(200.0, 16.0), style::resolved(dynamic.raw("height"), 200.0, 16.0, dynamic.ch_width));
    }

    #[test]
    fn m458_default_font_signature_size_parsing_matches_general_path() {
        let sizes = [
            "", "16px", "24px", "24PX", " 17.5px ", "17.5px", "0px", "1e2px", "1e39px", "+12px", "-4px",
            "\u{00a0}14px\u{00a0}", "14px\u{2003}", "1.5em", "auto", "calc(50% + 2px)", "16 px",
        ];
        for size in sizes {
            let default_shaped = style(serde_json::json!({ "fontSize": size }));
            let forced_general = style(serde_json::json!({ "fontSize": size, "fontFamily": "sans-serif" }));
            assert!(!default_shaped.has_extra_keys && font_signature_is_default_shaped(&default_shaped), "case {size:?} must take default fast path");
            assert!(forced_general.has_extra_keys || !font_signature_is_default_shaped(&forced_general), "case {size:?} must take general path");
            let fast = compile_font_signature(&default_shaped);
            let general = compile_font_signature(&forced_general);
            assert_eq!(fast.key, general.key, "case {size:?}: canonical key parity");
            assert_eq!(fast.size_bits, general.size_bits, "case {size:?}: size_bits parity");
            assert_eq!(fast.size_raw, general.size_raw, "case {size:?}: size_raw parity");
            assert_eq!(fast.unresolved, general.unresolved, "case {size:?}: unresolved parity");
        }
    }

    fn cached_length_bits(value: CachedLength) -> (u8, u32) {
        match value {
            CachedLength::Dynamic => (0, 0),
            CachedLength::Known(None) => (1, 0),
            CachedLength::Known(Some(value)) => (2, value.to_bits()),
            CachedLength::Percent(value) => (3, value.to_bits()),
            CachedLength::Em(value) => (4, value.to_bits()),
            CachedLength::Rem(value) => (5, value.to_bits()),
            CachedLength::Ch(value) => (6, value.to_bits()),
        }
    }

    fn line_height_kind_bits(value: LineHeightKind) -> (u8, u32) {
        match value {
            LineHeightKind::Normal => (0, 0),
            LineHeightKind::Factor(value) => (1, value.to_bits()),
            LineHeightKind::Absolute(value) => (2, value.to_bits()),
            LineHeightKind::Dynamic => (3, 0),
        }
    }

    #[test]
    fn m469_length_edge_and_font_tables_match_slot_contract() {
        let length_table: [(usize, Field, &str); 19] = [
            (LengthSlot::LineHeight as usize, Field::LineHeight, "lineHeight"),
            (LengthSlot::Width as usize, Field::Width, "width"),
            (LengthSlot::Height as usize, Field::Height, "height"),
            (LengthSlot::MinWidth as usize, Field::MinWidth, "minWidth"),
            (LengthSlot::MinHeight as usize, Field::MinHeight, "minHeight"),
            (LengthSlot::MaxWidth as usize, Field::MaxWidth, "maxWidth"),
            (LengthSlot::MaxHeight as usize, Field::MaxHeight, "maxHeight"),
            (LengthSlot::Top as usize, Field::Top, "top"),
            (LengthSlot::Right as usize, Field::Right, "right"),
            (LengthSlot::Bottom as usize, Field::Bottom, "bottom"),
            (LengthSlot::Left as usize, Field::Left, "left"),
            (LengthSlot::ColumnWidth as usize, Field::ColumnWidth, "columnWidth"),
            (LengthSlot::ColumnGap as usize, Field::ColumnGap, "columnGap"),
            (LengthSlot::RowGap as usize, Field::RowGap, "rowGap"),
            (LengthSlot::FlexBasis as usize, Field::FlexBasis, "flexBasis"),
            (LengthSlot::FlexGrow as usize, Field::FlexGrow, "flexGrow"),
            (LengthSlot::FlexShrink as usize, Field::FlexShrink, "flexShrink"),
            (LengthSlot::Order as usize, Field::Order, "order"),
            (LengthSlot::TextIndent as usize, Field::TextIndent, "textIndent"),
        ];
        assert_eq!(LENGTH_SLOT_COUNT, length_table.len());
        assert_eq!(LENGTH_FIELDS.len(), LENGTH_SLOT_COUNT);
        for (index, (slot, field, key)) in length_table.into_iter().enumerate() {
            assert_eq!(slot, index, "LengthSlot discriminant #{index} ({key})");
            assert_eq!(LENGTH_FIELDS[index] as usize, field as usize, "LENGTH_FIELDS[{index}] == {key}");
            assert_eq!(FIELD_SPECS[field as usize].1, key, "FIELD_SPECS key for slot #{index}");
        }

        let edge_table: [(Field, &str); 12] = [
            (Field::MarginTop, "marginTop"),
            (Field::MarginRight, "marginRight"),
            (Field::MarginBottom, "marginBottom"),
            (Field::MarginLeft, "marginLeft"),
            (Field::PaddingTop, "paddingTop"),
            (Field::PaddingRight, "paddingRight"),
            (Field::PaddingBottom, "paddingBottom"),
            (Field::PaddingLeft, "paddingLeft"),
            (Field::BorderTopWidth, "borderTopWidth"),
            (Field::BorderRightWidth, "borderRightWidth"),
            (Field::BorderBottomWidth, "borderBottomWidth"),
            (Field::BorderLeftWidth, "borderLeftWidth"),
        ];
        assert_eq!(EDGE_FIELDS.len(), edge_table.len());
        for (index, (field, key)) in edge_table.into_iter().enumerate() {
            assert_eq!(EDGE_FIELDS[index] as usize, field as usize, "EDGE_FIELDS[{index}] == {key}");
            assert_eq!(FIELD_SPECS[field as usize].1, key, "FIELD_SPECS edge key #{index}");
        }

        let font_table: [(Field, &str); 12] = [
            (Field::FontFamily, "fontFamily"),
            (Field::FontSize, "fontSize"),
            (Field::FontWeight, "fontWeight"),
            (Field::FontStyle, "fontStyle"),
            (Field::FontStretch, "fontStretch"),
            (Field::LetterSpacing, "letterSpacing"),
            (Field::WordSpacing, "wordSpacing"),
            (Field::TextTransform, "textTransform"),
            (Field::FontVariantNumeric, "fontVariantNumeric"),
            (Field::FontFeatureSettings, "fontFeatureSettings"),
            (Field::FontKerning, "fontKerning"),
            (Field::Direction, "direction"),
        ];
        assert_eq!(FONT_INPUT_FIELDS.len(), font_table.len());
        for (index, (field, key)) in font_table.into_iter().enumerate() {
            assert_eq!(FONT_INPUT_FIELDS[index] as usize, field as usize, "FONT_INPUT_FIELDS[{index}] == {key}");
        }
    }

    #[test]
    fn m469_finish_compile_fills_length_and_edge_slots_in_table_order() {
        let s = style(serde_json::json!({
            "lineHeight": "17px", "width": "11px", "height": "12px",
            "minWidth": "13px", "minHeight": "14px", "maxWidth": "15px", "maxHeight": "16px",
            "top": "18px", "right": "19px", "bottom": "20px", "left": "21px",
            "columnWidth": "22px", "columnGap": "23px", "rowGap": "24px",
            "flexBasis": "25px", "flexGrow": "26px", "flexShrink": "27px",
            "order": "28px", "textIndent": "29px",
            "marginTop": "1px", "marginRight": "2px", "marginBottom": "3px", "marginLeft": "4px",
            "paddingTop": "5px", "paddingRight": "6px", "paddingBottom": "7px", "paddingLeft": "8px",
            "borderTopWidth": "9px", "borderRightWidth": "10px", "borderBottomWidth": "11px", "borderLeftWidth": "12px",
            "chWidth": "8px", "fontSize": "16px"
        }));
        let keys = [
            "lineHeight", "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight",
            "top", "right", "bottom", "left", "columnWidth", "columnGap", "rowGap",
            "flexBasis", "flexGrow", "flexShrink", "order", "textIndent",
        ];
        let expected_values = [
            17.0f32, 11.0, 12.0, 13.0, 14.0, 15.0, 16.0, 18.0, 19.0, 20.0,
            21.0, 22.0, 23.0, 24.0, 25.0, 26.0, 27.0, 28.0, 29.0,
        ];
        let accessors: [fn(&CompiledStyle, f32, f32) -> Option<f32>; 19] = [
            |s, b, f| s.line_height_len(b, f),
            |s, b, f| s.width_len(b, f),
            |s, b, f| s.height_len(b, f),
            |s, b, f| s.min_width_len(b, f),
            |s, b, f| s.min_height_len(b, f),
            |s, b, f| s.max_width_len(b, f),
            |s, b, f| s.max_height_len(b, f),
            |s, b, f| s.top_len(b, f),
            |s, b, f| s.right_len(b, f),
            |s, b, f| s.bottom_len(b, f),
            |s, b, f| s.left_len(b, f),
            |s, b, f| s.column_width_len(b, f),
            |s, b, f| s.column_gap_len(b, f),
            |s, b, f| s.row_gap_len(b, f),
            |s, b, f| s.flex_basis_len(b, f),
            |s, b, f| s.flex_grow_len(b, f),
            |s, b, f| s.flex_shrink_len(b, f),
            |s, b, f| s.order_len(b, f),
            |s, b, f| s.text_indent_len(b, f),
        ];
        for index in 0..LENGTH_SLOT_COUNT {
            assert_eq!(
                cached_length_bits(s.lengths[index]),
                cached_length_bits(cached_length(s.get(LENGTH_FIELDS[index]))),
                "slot #{index} ({}) cached value", keys[index]
            );
            assert_eq!(accessors[index](&s, 100.0, 16.0), Some(expected_values[index]), "accessor #{index} ({})", keys[index]);
            assert_eq!(s.length_key(keys[index], 100.0, 16.0), Some(expected_values[index]), "length_key {}", keys[index]);
        }
        assert_eq!(
            line_height_kind_bits(s.line_height_kind()),
            line_height_kind_bits(line_height_kind(s.get(Field::LineHeight), s.lengths[LengthSlot::LineHeight as usize])),
            "line_height_kind stored field vs LineHeight slot"
        );
        for lh in ["", "normal", "20px", "1.5", "2", "120%", "1.25rem", "calc(1px + 2px)"] {
            let lh_style = style(serde_json::json!({ "lineHeight": lh, "fontSize": "16px" }));
            assert_eq!(
                line_height_kind_bits(lh_style.line_height_kind()),
                line_height_kind_bits(line_height_kind(lh_style.get(Field::LineHeight), cached_length(lh_style.get(Field::LineHeight)))),
                "lineHeight {lh:?}"
            );
        }

        assert_eq!(s.margin_px(), &[Some(1.0), Some(2.0), Some(3.0), Some(4.0)]);
        assert_eq!(s.padding_px(), &[Some(5.0), Some(6.0), Some(7.0), Some(8.0)]);
        assert_eq!(s.border_px(), &[Some(9.0), Some(10.0), Some(11.0), Some(12.0)]);
        for (index, field) in EDGE_FIELDS.iter().enumerate() {
            assert_eq!(s.edge_px[index >> 2][index & 3], cached_edge_value(s.get(*field), s.ch_width), "edge slot #{index}");
        }
        let units = style(serde_json::json!({
            "chWidth": "8px", "fontSize": "16px",
            "marginTop": "20px", "marginRight": "2em", "marginBottom": "10%", "marginLeft": "1ch",
            "paddingTop": "auto", "paddingRight": "5px", "paddingBottom": "8px"
        }));
        assert_eq!(units.margin_px()[0], Some(20.0));
        assert_eq!(units.margin_px()[1], None);
        assert_eq!(units.margin_px()[2], None);
        assert_eq!(units.margin_px()[3], None);
        assert_eq!(units.padding_px()[0], Some(0.0));
        assert_eq!(units.padding_px()[1], Some(5.0));
        assert_eq!(units.padding_px()[2], Some(8.0));
        assert_eq!(units.padding_px()[3], Some(0.0));
        assert_eq!(units.border_px(), &[Some(0.0), Some(0.0), Some(0.0), Some(0.0)]);
        for (index, field) in EDGE_FIELDS.iter().enumerate() {
            assert_eq!(units.edge_px[index >> 2][index & 3], cached_edge_value(units.get(*field), units.ch_width), "unit edge #{index}");
        }

        let minmax = style(serde_json::json!({ "minWidth": "10px", "maxWidth": "50px", "minHeight": "20px", "maxHeight": "40px" }));
        assert_eq!(minmax.min_max_width_len(100.0, 16.0, false, 0.0), (Some(10.0), Some(50.0)));
        assert_eq!(minmax.min_max_height_len(100.0, 16.0, false, 0.0), (Some(20.0), Some(40.0)));
        let empty = style(serde_json::json!({}));
        assert_eq!(empty.min_max_width_len(100.0, 16.0, false, 0.0), (None, None));
        assert_eq!(empty.min_max_height_len(100.0, 16.0, false, 0.0), (None, None));
    }

    #[test]
    fn m469_font_signature_inputs_follow_font_input_table_order() {
        let s = style(serde_json::json!({
            "fontFamily": "serif", "fontSize": "18px", "fontWeight": "700", "fontStyle": "italic",
            "fontStretch": "condensed", "letterSpacing": "2px", "wordSpacing": "3px",
            "textTransform": "uppercase", "fontVariantNumeric": "tabular-nums",
            "fontFeatureSettings": "\"tnum\" 1", "fontKerning": "none", "direction": "rtl",
            "writingMode": "vertical-rl", "textOrientation": "upright", "unicodeBidi": "bidi-override",
            "lang": "zh-CN", "opticalSizing": "none", "variationSettings": "\"wght\" 700",
            "synthesis": "weight"
        }));
        let inputs = font_signature_inputs(&s);
        for (slot, field) in FONT_INPUT_FIELDS.iter().enumerate() {
            assert_eq!(inputs[slot], s.get(*field), "font input slot #{slot}");
        }
        assert_eq!(inputs[0], "serif");
        assert_eq!(inputs[1], "18px");
        assert_eq!(inputs[11], "rtl");
        assert_eq!(inputs[12], "vertical-rl");
        assert_eq!(inputs[18], "weight");
        let plain = style(serde_json::json!({ "fontSize": "19px" }));
        let plain_inputs = font_signature_inputs(&plain);
        assert_eq!(plain_inputs[1], "19px");
        for slot in [0usize, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] {
            assert_eq!(plain_inputs[slot], "", "plain slot {slot}");
        }
        for slot in 12..19 {
            assert_eq!(plain_inputs[slot], "", "plain extras slot {slot}");
        }
    }
}


#[cfg(all(test, feature = "hooks-v1"))]
mod m462_extras_tests {
    use super::*;
    use crate::style::TYPED_STYLE_STRIDE_WORDS;
    use crate::layout::extras::{
        LayoutExtrasBranch, LayoutExtrasMathRow, LayoutExtrasStyle, LAYOUT_EXTRAS_MARGIN_BOTTOM_AUTO,
        LAYOUT_EXTRAS_MARGIN_LEFT_AUTO, LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO,
        LAYOUT_EXTRAS_MARGIN_TOP_AUTO, LAYOUT_EXTRAS_MATH_PROP_HEIGHT,
        LAYOUT_EXTRAS_MATH_PROP_MAX_WIDTH, LAYOUT_EXTRAS_MATH_PROP_WIDTH,
        LAYOUT_EXTRAS_MATH_TYPE_CALC, LAYOUT_EXTRAS_MATH_TYPE_CLAMP,
        LAYOUT_EXTRAS_MATH_TYPE_MAX, LAYOUT_EXTRAS_MATH_TYPE_MIN,
    };

    #[test]
    fn m462_layout_extras_merge_into_compiled_style_side_records() {
        let words = vec![0u32; TYPED_STYLE_STRIDE_WORDS];
        let math = [
            LayoutExtrasMathRow {
                prop: LAYOUT_EXTRAS_MATH_PROP_WIDTH,
                kind: LAYOUT_EXTRAS_MATH_TYPE_MIN,
                px: None,
                pct: None,
                branch_count: 2,
                branches: [
                    LayoutExtrasBranch { px: 10.0, pct: 50.0 },
                    LayoutExtrasBranch { px: 300.0, pct: 0.0 },
                    LayoutExtrasBranch { px: 0.0, pct: 0.0 },
                ],
            },
            LayoutExtrasMathRow {
                prop: LAYOUT_EXTRAS_MATH_PROP_MAX_WIDTH,
                kind: LAYOUT_EXTRAS_MATH_TYPE_MAX,
                px: None,
                pct: None,
                branch_count: 2,
                branches: [
                    LayoutExtrasBranch { px: 20.0, pct: 0.0 },
                    LayoutExtrasBranch { px: 400.0, pct: 0.0 },
                    LayoutExtrasBranch { px: 0.0, pct: 0.0 },
                ],
            },
            LayoutExtrasMathRow {
                prop: LAYOUT_EXTRAS_MATH_PROP_HEIGHT,
                kind: LAYOUT_EXTRAS_MATH_TYPE_CLAMP,
                px: None,
                pct: None,
                branch_count: 3,
                branches: [
                    LayoutExtrasBranch { px: 10.0, pct: 0.0 },
                    LayoutExtrasBranch { px: 0.0, pct: 50.0 },
                    LayoutExtrasBranch { px: 200.0, pct: 0.0 },
                ],
            },
        ];
        let extras = LayoutExtrasStyle {
            margin_auto: LAYOUT_EXTRAS_MARGIN_TOP_AUTO
                | LAYOUT_EXTRAS_MARGIN_RIGHT_AUTO
                | LAYOUT_EXTRAS_MARGIN_BOTTOM_AUTO
                | LAYOUT_EXTRAS_MARGIN_LEFT_AUTO,
            font_style: Some("italic"),
            word_break: Some("break-all"),
            overflow_wrap: Some("anywhere"),
            line_height_px: Some(24.0),
            math: &math,
        };
        let style = crate::style::style_from_typed_words_with_side_and_extras(
            &words,
            None,
            true,
            Some(&extras),
        )
        .expect("extras compile");
        assert_eq!(style.raw("marginTop"), "auto");
        assert_eq!(style.raw("marginRight"), "auto");
        assert_eq!(style.raw("marginBottom"), "auto");
        assert_eq!(style.raw("marginLeft"), "auto");
        assert_eq!(style.raw("fontStyle"), "italic");
        assert_eq!(style.raw("lineHeight"), "24px");
        assert_eq!(style.raw("wordBreak"), "break-all");
        assert_eq!(style.raw("overflowWrap"), "anywhere");
        assert_eq!(style.raw("width"), "min(calc(50% + 10px), 300px)");
        assert_eq!(style.raw("maxWidth"), "max(20px, 400px)");
        assert_eq!(style.raw("height"), "clamp(10px, 50%, 200px)");
        // Margin auto flags feed the compiled layout flags (auto margin distribution).
        assert_ne!(style.compute_layout_flags() & LF_MARGIN_LEFT_AUTO, 0);

        // Without extras the same record keeps zero margins / no font style.
        let plain = crate::style::style_from_typed_words_with_side_and_extras(&words, None, true, None)
            .expect("plain compile");
        assert_eq!(plain.raw("marginLeft"), "");
        assert_eq!(plain.raw("fontStyle"), "");
        assert_eq!(plain.raw("width"), "");
    }

    #[test]
    fn m462_math_calc_type_uses_linear_pct_px_branch() {
        let words = vec![0u32; TYPED_STYLE_STRIDE_WORDS];
        let math = [LayoutExtrasMathRow {
            prop: LAYOUT_EXTRAS_MATH_PROP_WIDTH,
            kind: LAYOUT_EXTRAS_MATH_TYPE_CALC,
            px: Some(-4.0),
            pct: Some(25.0),
            branch_count: 0,
            branches: [LayoutExtrasBranch { px: 0.0, pct: 0.0 }; 3],
        }];
        let extras = LayoutExtrasStyle {
            margin_auto: 0,
            font_style: None,
            word_break: None,
            overflow_wrap: None,
            line_height_px: None,
            math: &math,
        };
        let style = crate::style::style_from_typed_words_with_side_and_extras(
            &words,
            None,
            true,
            Some(&extras),
        )
        .expect("calc compile");
        assert_eq!(style.raw("width"), "calc(25% - 4px)");
    }
}

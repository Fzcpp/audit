//! SGP1 (SVG paint per-node extras) carrier behind the default-off `svg-paint`
//! feature (M486 / SVGPACT W1).
//!
//! Self-contained per-node word stream emitted beside SCX1/SCR1: it is NOT a
//! 13th UST1 table kind and NOT a StyleRecord word, so the 128-word
//! StyleRecord stride and the 12-kind UST1 table count stay untouched. The
//! cascade / `INHERITED_PROPS` / `emit` paths are not modified; this module
//! runs its own read-only pass over the already-decoded rule table + tree and
//! records the SVG paint declarations that won on each node together with
//! their provenance (`origin`) and `!important` bit.
//!
//! Binary layout (all words little-endian u32, all offsets in word units):
//!   Header (12 words):
//!     [0] magic 0x31504753 ("SGP1" LE bytes)   [1] version = 1
//!     [2] schemaRev = 1                        [3] nodeCount
//!     [4] flags (bit0 canonical rows)          [5] totalWords
//!     [6] rowDirOffsetWords = 12               [7] stringPoolOffsetWords
//!     [8] stringCount                          [9] stringPoolWordCount
//!     [10] checksum32 (FNV-1a-32 over the whole stream with word 10 zeroed)
//!     [11] reserved = 0
//!   Row directory: nodeCount x 2 words `[rowOffsetWords, rowWordCount]`
//!   (both 0 = no entries for that node); `rowOffsetWords` is absolute from
//!   word 0 of the stream.
//!   Row: `[entryCount u32][flags u32 = 0][reserved u32 = 0]` then entries:
//!     word0: propId (bits 0..15) | origin (bits 16..23) | valueKind (bits 24..31)
//!     word1: bit0 important | bits 8..31 auxiliary (paint kind)
//!     value words by kind:
//!       NONE 0; COLOR 4 f32 (r,g,b,a 0..1); PAINT 4 f32 + 1 word url StringId;
//!       OPACITY 1 f32; NUMBER 1 f32; LENGTH 3 words [unit u32, value f32,
//!       pxTerm f32]; KEYWORD 1 u32; IDENT 1 StringId; DASH_LIST 1 count +
//!       count x [value f32, unit u32]; URL_REF 1 StringId (1-based).
//!   String pool after the last row: `(stringCount + 1)` u32 byte offsets
//!   relative to the byte area start, then UTF-8 bytes zero-padded to a u32
//!   boundary (identical to the UST1 string pool layout).
//!
//! f32 payload words are finite only and `-0.0` is normalized to `+0.0`.
//! Every pointer returned by the C ABI points into the session-owned
//! `KernelSession::svg_paint_bytes` `Vec<u8>` (never `Vec::from_raw_parts`,
//! never a caller pointer); 0 imports, linear memory only.

use std::collections::{BTreeMap, HashMap};

use crate::apr1::RuleTable;
use crate::cascade::{normalize_property_name, split_important};
use crate::selector::{MediaEnv, SelectorIndex};
use crate::tree::Tree;
use crate::values::{
    parse_color, parse_length, parse_number_or_percent, resolve_px_value, resolve_vars,
    split_value_tokens, trim_ws, Color, LenUnit, LengthCtx,
};

pub const SGP1_MAGIC: u32 = 0x3150_4753;
pub const SGP1_VERSION: u32 = 1;
pub const SGP1_SCHEMA_REV: u32 = 1;
pub const SGP1_HEADER_WORDS: usize = 12;
pub const SGP1_ROW_DIR_OFFSET_WORDS: u32 = 12;
pub const SGP1_FLAG_CANONICAL_ROWS: u32 = 1 << 0;

/// `air_style_svg_paint_abi_version()` value.
pub const SVG_PAINT_ABI_VERSION: u32 = 1;

/// Origin codes (cascade provenance). Entry present only when origin != NONE.
pub const ORIGIN_NONE: u8 = 0;
pub const ORIGIN_INHERITED_ONLY: u8 = 1;
pub const ORIGIN_DIRECT: u8 = 2;
pub const ORIGIN_RESET_INITIAL: u8 = 3;
pub const ORIGIN_RESET_INHERIT: u8 = 4;
pub const ORIGIN_RESET_INHERIT_NO_ANCESTOR: u8 = 5;
pub const ORIGIN_UNRESOLVED_VAR: u8 = 6;
pub const ORIGIN_UNSET_INHERITED: u8 = 7;
pub const ORIGIN_UNSET_NON_INHERITED: u8 = 8;

/// Value kind codes stored in word0 bits 24..31.
pub const VK_NONE: u8 = 0;
pub const VK_COLOR: u8 = 1;
pub const VK_PAINT: u8 = 2;
pub const VK_OPACITY: u8 = 3;
pub const VK_NUMBER: u8 = 4;
pub const VK_LENGTH: u8 = 5;
pub const VK_KEYWORD: u8 = 6;
pub const VK_IDENT: u8 = 7;
pub const VK_DASH_LIST: u8 = 8;
pub const VK_URL_REF: u8 = 9;

/// Paint kinds in the PAINT auxiliary field.
pub const PAINT_NONE: u8 = 0;
pub const PAINT_COLOR: u8 = 1;
pub const PAINT_URL: u8 = 2;
pub const PAINT_CURRENT_COLOR: u8 = 3;
pub const PAINT_CONTEXT_STROKE: u8 = 4;

/// Length unit codes aligned with `SIDE_V2_UNIT` in
/// `src/air-contracts/style-side-tables-core.mjs`.
pub const UNIT_UNSET: u32 = 0;
pub const UNIT_PX: u32 = 1;
pub const UNIT_PERCENT: u32 = 2;
pub const UNIT_EM: u32 = 3;
pub const UNIT_REM: u32 = 4;
pub const UNIT_VW: u32 = 5;
pub const UNIT_VH: u32 = 6;
pub const UNIT_AUTO: u32 = 7;
pub const UNIT_LINEAR: u32 = 8;
pub const UNIT_CH: u32 = 9;

/// Stable, append-only property ID table (M353 §3.3): index + 1 is the propId.
pub const SVG_PAINT_PROP_NAMES: [&str; 50] = [
    "fill",
    "stroke",
    "fill-opacity",
    "stroke-opacity",
    "stroke-width",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "fill-rule",
    "clip-rule",
    "stop-color",
    "stop-opacity",
    "flood-color",
    "flood-opacity",
    "lighting-color",
    "vector-effect",
    "paint-order",
    "opacity",
    "color",
    "visibility",
    "clip-path",
    "mask",
    "filter",
    "marker-start",
    "marker-mid",
    "marker-end",
    "cursor",
    "display",
    "overflow",
    "pointer-events",
    "mix-blend-mode",
    "text-decoration",
    "font-variant-numeric",
    "shape-rendering",
    "text-rendering",
    "image-rendering",
    "color-interpolation",
    "color-rendering",
    "dominant-baseline",
    "alignment-baseline",
    "baseline-shift",
    "font-size",
    "font-family",
    "font-weight",
    "font-style",
    "letter-spacing",
    "word-spacing",
    "text-anchor",
];

pub const PROP_FILL: u16 = 1;
pub const PROP_STROKE: u16 = 2;
pub const PROP_COLOR: u16 = 21;
pub const PROP_FONT_SIZE: u16 = 44;

/// SVG2 inheritance set pinned here (NOT in `cascade::INHERITED_PROPS`):
/// `vector-effect` is non-inherited, `paint-order`/`cursor`/paint props are
/// inherited.
pub fn is_inherited_prop(prop_id: u16) -> bool {
    matches!(
        prop_id,
        1 | 2
            | 3
            | 4
            | 5
            | 6
            | 7
            | 8
            | 9
            | 10
            | 11
            | 12
            | 13
            | 14
            | 15
            | 16
            | 17
            | 19
            | 21
            | 22
            | 26
            | 27
            | 28
            | 29
            | 32
            | 35
            | 36
            | 37
            | 38
            | 39
            | 40
            | 44
            | 45
            | 46
            | 47
            | 48
            | 49
            | 50
    )
}

pub fn prop_id_of(name: &str) -> Option<u16> {
    SVG_PAINT_PROP_NAMES
        .iter()
        .position(|n| *n == name)
        .map(|i| (i + 1) as u16)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SvgPaintError {
    TooLarge,
    InvalidStringRef,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DashItem {
    pub value: f64,
    pub unit: u8,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SvgPaintValue {
    None,
    Color([f64; 4]),
    Paint { kind: u8, color: [f64; 4], url_id: u32 },
    Opacity(f64),
    Number(f64),
    Length { unit: u8, value: f64, px_term: f64 },
    Keyword(u32),
    Ident(u32),
    DashList(Vec<DashItem>),
    UrlRef(u32),
}

impl SvgPaintValue {
    pub fn kind_code(&self) -> u8 {
        match self {
            SvgPaintValue::None => VK_NONE,
            SvgPaintValue::Color(_) => VK_COLOR,
            SvgPaintValue::Paint { .. } => VK_PAINT,
            SvgPaintValue::Opacity(_) => VK_OPACITY,
            SvgPaintValue::Number(_) => VK_NUMBER,
            SvgPaintValue::Length { .. } => VK_LENGTH,
            SvgPaintValue::Keyword(_) => VK_KEYWORD,
            SvgPaintValue::Ident(_) => VK_IDENT,
            SvgPaintValue::DashList(_) => VK_DASH_LIST,
            SvgPaintValue::UrlRef(_) => VK_URL_REF,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SvgPaintEntry {
    pub prop_id: u16,
    pub origin: u8,
    pub value_kind: u8,
    pub important: bool,
    pub value: SvgPaintValue,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SvgPaintExtras {
    pub entries: Vec<SvgPaintEntry>,
}

// ---------------------------------------------------------------------------
// Property value tables
// ---------------------------------------------------------------------------

const KEYWORDS_STROKE_LINECAP: [&str; 3] = ["butt", "round", "square"];
const KEYWORDS_STROKE_LINEJOIN: [&str; 5] = ["miter", "miter-clip", "round", "bevel", "arcs"];
const KEYWORDS_FILL_RULE: [&str; 2] = ["nonzero", "evenodd"];
const KEYWORDS_VECTOR_EFFECT: [&str; 5] = [
    "none",
    "non-scaling-stroke",
    "non-scaling-size",
    "non-rotation",
    "fixed-position",
];
const KEYWORDS_PAINT_ORDER: [&str; 1] = ["normal"];
const KEYWORDS_VISIBILITY: [&str; 3] = ["visible", "hidden", "collapse"];
const KEYWORDS_DISPLAY: [&str; 11] = [
    "none",
    "inline",
    "block",
    "inline-block",
    "flex",
    "inline-flex",
    "grid",
    "inline-grid",
    "contents",
    "table",
    "list-item",
];
const KEYWORDS_OVERFLOW: [&str; 5] = ["visible", "hidden", "scroll", "auto", "clip"];
const KEYWORDS_POINTER_EVENTS: [&str; 10] = [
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
const KEYWORDS_MIX_BLEND_MODE: [&str; 16] = [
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
];
const KEYWORDS_TEXT_DECORATION: [&str; 1] = ["none"];
const KEYWORDS_FONT_VARIANT_NUMERIC: [&str; 9] = [
    "normal",
    "ordinal",
    "slashed-zero",
    "lining-nums",
    "oldstyle-nums",
    "proportional-nums",
    "tabular-nums",
    "diagonal-fractions",
    "stacked-fractions",
];
const KEYWORDS_SHAPE_RENDERING: [&str; 4] = [
    "auto",
    "optimizespeed",
    "crispedges",
    "geometricprecision",
];
const KEYWORDS_TEXT_RENDERING: [&str; 4] = [
    "auto",
    "optimizespeed",
    "optimizelegibility",
    "geometricprecision",
];
const KEYWORDS_IMAGE_RENDERING: [&str; 7] = [
    "auto",
    "optimizespeed",
    "optimizequality",
    "smooth",
    "high-quality",
    "pixelated",
    "crisp-edges",
];
const KEYWORDS_COLOR_INTERPOLATION: [&str; 3] = ["auto", "srgb", "linearrgb"];
const KEYWORDS_COLOR_RENDERING: [&str; 3] = ["auto", "optimizespeed", "optimizequality"];
const KEYWORDS_DOMINANT_BASELINE: [&str; 9] = [
    "auto",
    "text-bottom",
    "alphabetic",
    "ideographic",
    "middle",
    "central",
    "mathematical",
    "text-top",
    "hanging",
];
const KEYWORDS_ALIGNMENT_BASELINE: [&str; 12] = [
    "auto",
    "baseline",
    "before-edge",
    "text-before-edge",
    "middle",
    "central",
    "after-edge",
    "text-after-edge",
    "ideographic",
    "alphabetic",
    "mathematical",
    "hanging",
];
const KEYWORDS_BASELINE_SHIFT: [&str; 1] = ["baseline"];
const KEYWORDS_FONT_STYLE: [&str; 3] = ["normal", "italic", "oblique"];
const KEYWORDS_FONT_WEIGHT: [&str; 4] = ["normal", "bold", "bolder", "lighter"];
const KEYWORDS_TEXT_ANCHOR: [&str; 3] = ["start", "middle", "end"];

fn keyword_list(prop_id: u16) -> Option<&'static [&'static str]> {
    match prop_id {
        8 => Some(&KEYWORDS_STROKE_LINECAP),
        9 => Some(&KEYWORDS_STROKE_LINEJOIN),
        11 | 12 => Some(&KEYWORDS_FILL_RULE),
        18 => Some(&KEYWORDS_VECTOR_EFFECT),
        19 => Some(&KEYWORDS_PAINT_ORDER),
        22 => Some(&KEYWORDS_VISIBILITY),
        30 => Some(&KEYWORDS_DISPLAY),
        31 => Some(&KEYWORDS_OVERFLOW),
        32 => Some(&KEYWORDS_POINTER_EVENTS),
        33 => Some(&KEYWORDS_MIX_BLEND_MODE),
        34 => Some(&KEYWORDS_TEXT_DECORATION),
        35 => Some(&KEYWORDS_FONT_VARIANT_NUMERIC),
        36 => Some(&KEYWORDS_SHAPE_RENDERING),
        37 => Some(&KEYWORDS_TEXT_RENDERING),
        38 => Some(&KEYWORDS_IMAGE_RENDERING),
        39 => Some(&KEYWORDS_COLOR_INTERPOLATION),
        40 => Some(&KEYWORDS_COLOR_RENDERING),
        41 => Some(&KEYWORDS_DOMINANT_BASELINE),
        42 => Some(&KEYWORDS_ALIGNMENT_BASELINE),
        43 => Some(&KEYWORDS_BASELINE_SHIFT),
        46 => Some(&KEYWORDS_FONT_WEIGHT),
        47 => Some(&KEYWORDS_FONT_STYLE),
        50 => Some(&KEYWORDS_TEXT_ANCHOR),
        _ => None,
    }
}

fn keyword_code(prop_id: u16, lower: &str) -> Option<u32> {
    keyword_list(prop_id).and_then(|list| {
        list.iter()
            .position(|k| *k == lower)
            .map(|i| (i + 1) as u32)
    })
}

fn initial_value(prop_id: u16, pool: &mut StringPool) -> SvgPaintValue {
    let kw = |prop: u16, word: &str| -> SvgPaintValue {
        SvgPaintValue::Keyword(keyword_code(prop, word).unwrap_or(1))
    };
    match prop_id {
        1 => SvgPaintValue::Paint {
            kind: PAINT_COLOR,
            color: [0.0, 0.0, 0.0, 1.0],
            url_id: 0,
        },
        2 => SvgPaintValue::Paint {
            kind: PAINT_NONE,
            color: [0.0, 0.0, 0.0, 1.0],
            url_id: 0,
        },
        3 | 4 | 14 | 16 | 20 => SvgPaintValue::Opacity(1.0),
        5 => SvgPaintValue::Length {
            unit: UNIT_PX as u8,
            value: 1.0,
            px_term: 1.0,
        },
        6 => SvgPaintValue::DashList(Vec::new()),
        7 => SvgPaintValue::Length {
            unit: UNIT_PX as u8,
            value: 0.0,
            px_term: 0.0,
        },
        8 => kw(8, "butt"),
        9 => kw(9, "miter"),
        10 => SvgPaintValue::Number(4.0),
        11 | 12 => kw(11, "nonzero"),
        13 | 15 | 21 => SvgPaintValue::Color([0.0, 0.0, 0.0, 1.0]),
        17 => SvgPaintValue::Color([1.0, 1.0, 1.0, 1.0]),
        18 => kw(18, "none"),
        19 => kw(19, "normal"),
        22 => kw(22, "visible"),
        23 | 24 | 25 | 26 | 27 | 28 => SvgPaintValue::Ident(pool.intern("none")),
        29 => SvgPaintValue::Ident(pool.intern("auto")),
        30 => kw(30, "inline"),
        31 => kw(31, "visible"),
        32 => kw(32, "visiblepainted"),
        33 => kw(33, "normal"),
        34 => kw(34, "none"),
        35 => kw(35, "normal"),
        36 => kw(36, "auto"),
        37 => kw(37, "auto"),
        38 => kw(38, "auto"),
        39 => kw(39, "auto"),
        40 => kw(40, "auto"),
        41 => kw(41, "auto"),
        42 => kw(42, "auto"),
        43 => kw(43, "baseline"),
        44 => SvgPaintValue::Length {
            unit: UNIT_PX as u8,
            value: 16.0,
            px_term: 16.0,
        },
        45 => SvgPaintValue::Ident(0),
        46 => SvgPaintValue::Number(400.0),
        47 => kw(47, "normal"),
        48 | 49 => SvgPaintValue::Length {
            unit: UNIT_PX as u8,
            value: 0.0,
            px_term: 0.0,
        },
        50 => kw(50, "start"),
        _ => SvgPaintValue::None,
    }
}

// ---------------------------------------------------------------------------
// String pool
// ---------------------------------------------------------------------------

struct StringPool {
    strings: Vec<String>,
    index: HashMap<String, u32>,
}

impl StringPool {
    fn new() -> Self {
        Self {
            strings: Vec::new(),
            index: HashMap::new(),
        }
    }

    fn intern(&mut self, text: &str) -> u32 {
        if text.is_empty() {
            return 0;
        }
        if let Some(id) = self.index.get(text) {
            return *id;
        }
        self.strings.push(text.to_string());
        let id = self.strings.len() as u32;
        self.index.insert(text.to_string(), id);
        id
    }
}

fn length_unit_code(unit: &LenUnit) -> u8 {
    match unit {
        LenUnit::Px => UNIT_PX as u8,
        LenUnit::Percent => UNIT_PERCENT as u8,
        LenUnit::Em => UNIT_EM as u8,
        LenUnit::Rem => UNIT_REM as u8,
        LenUnit::Vw => UNIT_VW as u8,
        LenUnit::Vh => UNIT_VH as u8,
        LenUnit::Auto => UNIT_AUTO as u8,
        LenUnit::Calc => UNIT_LINEAR as u8,
        LenUnit::Ch => UNIT_CH as u8,
        LenUnit::None => UNIT_UNSET as u8,
    }
}

fn parse_opacity(raw: &str, ctx: &LengthCtx) -> Option<f64> {
    let v = parse_number_or_percent(raw, ctx)?;
    if !v.is_finite() {
        return None;
    }
    Some(if v < 0.0 { 0.0 } else if v > 1.0 { 1.0 } else { v })
}

fn parse_paint(raw: &str, current_color: Color, pool: &mut StringPool) -> Option<SvgPaintValue> {
    let trimmed = trim_ws(raw);
    let lower = trimmed.to_lowercase();
    if lower == "none" {
        return Some(SvgPaintValue::Paint {
            kind: PAINT_NONE,
            color: [0.0, 0.0, 0.0, 1.0],
            url_id: 0,
        });
    }
    if lower == "currentcolor" {
        return Some(SvgPaintValue::Paint {
            kind: PAINT_CURRENT_COLOR,
            color: [current_color.r, current_color.g, current_color.b, current_color.a],
            url_id: 0,
        });
    }
    if lower == "context-stroke" || lower == "context-fill" {
        return Some(SvgPaintValue::Paint {
            kind: PAINT_CONTEXT_STROKE,
            color: [current_color.r, current_color.g, current_color.b, current_color.a],
            url_id: 0,
        });
    }
    if lower.starts_with("url(") {
        let close = lower.find(')')?;
        let inner = trim_ws(&trimmed[4..close]);
        let url = inner
            .trim_matches('"')
            .trim_matches('\'')
            .to_string();
        let rest = trim_ws(&trimmed[close + 1..]);
        let fallback = if rest.is_empty() {
            None
        } else {
            parse_color(rest, Some(current_color))
        };
        let c = fallback.unwrap_or(Color::BLACK);
        let url_id = pool.intern(&url);
        return Some(SvgPaintValue::Paint {
            kind: PAINT_URL,
            color: [c.r, c.g, c.b, c.a],
            url_id,
        });
    }
    let c = parse_color(trimmed, Some(current_color))?;
    Some(SvgPaintValue::Paint {
        kind: PAINT_COLOR,
        color: [c.r, c.g, c.b, c.a],
        url_id: 0,
    })
}

fn parse_length_value(raw: &str, ctx: &LengthCtx) -> Option<SvgPaintValue> {
    let len = parse_length(raw)?;
    if len.unit == LenUnit::None {
        return None;
    }
    let px_term = resolve_px_value(raw, ctx).unwrap_or(0.0);
    Some(SvgPaintValue::Length {
        unit: length_unit_code(&len.unit),
        value: len.value,
        px_term,
    })
}

fn parse_dash_list(raw: &str, ctx: &LengthCtx) -> Option<SvgPaintValue> {
    let tokens = split_value_tokens(raw);
    if tokens.is_empty() {
        return None;
    }
    let mut items = Vec::with_capacity(tokens.len());
    for tok in &tokens {
        let len = parse_length(tok)?;
        if len.unit == LenUnit::None || len.unit == LenUnit::Auto {
            return None;
        }
        let _ = ctx;
        items.push(DashItem {
            value: len.value,
            unit: length_unit_code(&len.unit),
        });
    }
    Some(SvgPaintValue::DashList(items))
}

fn parse_svg_value(
    prop_id: u16,
    raw: &str,
    current_color: Color,
    ctx: &LengthCtx,
    pool: &mut StringPool,
) -> SvgPaintValue {
    let trimmed = trim_ws(raw);
    let lower = trimmed.to_lowercase();
    match prop_id {
        1 | 2 => {
            if let Some(v) = parse_paint(trimmed, current_color, pool) {
                return v;
            }
        }
        3 | 4 | 14 | 16 | 20 => {
            if let Some(v) = parse_opacity(trimmed, ctx) {
                return SvgPaintValue::Opacity(v);
            }
        }
        13 | 15 | 17 | 21 => {
            if let Some(c) = parse_color(trimmed, Some(current_color)) {
                return SvgPaintValue::Color([c.r, c.g, c.b, c.a]);
            }
        }
        5 | 7 | 44 | 48 | 49 => {
            if let Some(v) = parse_length_value(trimmed, ctx) {
                return v;
            }
        }
        10 => {
            if let Ok(v) = trimmed.parse::<f64>() {
                if v.is_finite() {
                    return SvgPaintValue::Number(v);
                }
            }
        }
        6 => {
            if lower == "none" {
                return SvgPaintValue::Keyword(1);
            }
            if let Some(v) = parse_dash_list(trimmed, ctx) {
                return v;
            }
        }
        43 => {
            if lower == "baseline" {
                return SvgPaintValue::Keyword(1);
            }
            if let Some(v) = parse_length_value(trimmed, ctx) {
                return v;
            }
        }
        46 => {
            if let Some(code) = keyword_code(46, &lower) {
                return SvgPaintValue::Keyword(code);
            }
            if let Ok(v) = trimmed.parse::<f64>() {
                if v.is_finite() {
                    return SvgPaintValue::Number(v);
                }
            }
        }
        23 | 24 | 25 | 26 | 27 | 28 | 29 | 45 => {
            return SvgPaintValue::Ident(pool.intern(trimmed));
        }
        _ => {
            if let Some(code) = keyword_code(prop_id, &lower) {
                return SvgPaintValue::Keyword(code);
            }
        }
    }
    SvgPaintValue::Ident(pool.intern(trimmed))
}

// ---------------------------------------------------------------------------
// Per-node SGP1 pass
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct SvgDecl {
    prop: String,
    value: String,
    important: bool,
    inline: bool,
    specificity: [u32; 3],
    order: f64,
    index: u32,
}

fn compare_priority(a: &SvgDecl, b: &SvgDecl) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    if a.important != b.important {
        return if a.important { Ordering::Greater } else { Ordering::Less };
    }
    if a.inline != b.inline {
        return if a.inline { Ordering::Greater } else { Ordering::Less };
    }
    for i in 0..3 {
        if a.specificity[i] != b.specificity[i] {
            return a.specificity[i].cmp(&b.specificity[i]);
        }
    }
    if a.order != b.order {
        return if a.order < b.order { Ordering::Less } else { Ordering::Greater };
    }
    a.index.cmp(&b.index)
}

fn push_rule_decls(
    table: &RuleTable,
    rule_index: u32,
    spec: crate::apr1::Spec,
    decls: &mut Vec<SvgDecl>,
) {
    let rule = &table.rules[rule_index as usize];
    let mut normalized_index = 0u32;
    for d in &rule.decls {
        let prop = normalize_property_name(&table.string_lossy(d.prop));
        if prop.is_empty() {
            continue;
        }
        let raw_value = table.string_lossy(d.value);
        let (value, important) = split_important(&raw_value, d.important);
        if value.is_empty() {
            continue;
        }
        decls.push(SvgDecl {
            prop,
            value,
            important,
            inline: false,
            specificity: spec.0,
            order: rule.order,
            index: normalized_index,
        });
        normalized_index += 1;
    }
}

fn is_svg_paint_property(raw_prop: &str) -> bool {
    if raw_prop.starts_with("--") || raw_prop.is_empty() {
        return false;
    }
    let normalized = normalize_property_name(raw_prop);
    !normalized.is_empty() && prop_id_of(&normalized).is_some()
}

/// True when no declaration anywhere in `table` (all rules, selectors, media
/// and pseudo branches) and no inline declaration on any tree node can supply
/// a value for any of `SVG_PAINT_PROP_NAMES`.
fn svg_paint_props_absent(table: &RuleTable, tree: &Tree) -> bool {
    for rule in &table.rules {
        for d in &rule.decls {
            if is_svg_paint_property(&table.string_lossy(d.prop)) {
                return false;
            }
        }
    }
    for node in &tree.nodes {
        for (raw_prop, _, _) in &node.inline {
            if is_svg_paint_property(raw_prop) {
                return false;
            }
        }
    }
    true
}

/// Build one `SvgPaintExtras` per tree node (aligned with `records`) plus the
/// interned string pool. Nodes that are not elements/pseudos or carry a
/// non-zero row error get an empty entry list.
pub fn build_svg_paint_rows(
    table: &RuleTable,
    tree: &Tree,
    errors: &[u32],
) -> (Vec<SvgPaintExtras>, Vec<String>) {
    if svg_paint_props_absent(table, tree) {
        return (vec![SvgPaintExtras::default(); tree.nodes.len()], Vec::new());
    }
    build_svg_paint_rows_full(table, tree, errors)
}

fn build_svg_paint_rows_full(
    table: &RuleTable,
    tree: &Tree,
    errors: &[u32],
) -> (Vec<SvgPaintExtras>, Vec<String>) {
    build_svg_paint_rows_impl(table, tree, errors, None)
}

#[cfg(test)]
pub fn build_svg_paint_rows_full_for_test(
    table: &RuleTable,
    tree: &Tree,
    errors: &[u32],
) -> (Vec<SvgPaintExtras>, Vec<String>) {
    build_svg_paint_rows_full(table, tree, errors)
}

pub fn build_svg_paint_rows_with_matches(
    table: &RuleTable,
    tree: &Tree,
    errors: &[u32],
    matched_per_node: &[Vec<(u32, crate::apr1::Spec)>],
) -> (Vec<SvgPaintExtras>, Vec<String>) {
    if svg_paint_props_absent(table, tree) {
        return (vec![SvgPaintExtras::default(); tree.nodes.len()], Vec::new());
    }
    build_svg_paint_rows_impl(table, tree, errors, Some(matched_per_node))
}

fn build_svg_paint_rows_impl(
    table: &RuleTable,
    tree: &Tree,
    errors: &[u32],
    matched_per_node: Option<&[Vec<(u32, crate::apr1::Spec)>]>,
) -> (Vec<SvgPaintExtras>, Vec<String>) {
    let (env, index) = if matched_per_node.is_none() {
        (Some(MediaEnv::from_tree(tree)), Some(SelectorIndex::build(table)))
    } else {
        (None, None)
    };
    let node_count = tree.nodes.len();
    let mut rows: Vec<SvgPaintExtras> = Vec::with_capacity(node_count);
    let mut node_values: Vec<HashMap<u16, SvgPaintValue>> = vec![HashMap::new(); node_count];
    let mut node_custom: Vec<BTreeMap<String, String>> = vec![BTreeMap::new(); node_count];
    let mut node_colors: Vec<Color> = vec![Color::BLACK; node_count];
    let mut node_font_sizes: Vec<f64> = vec![tree.default_font_size; node_count];
    let mut node_root_font_sizes: Vec<f64> = vec![tree.default_font_size; node_count];
    let mut pool = StringPool::new();

    for i in 0..node_count {
        let node = &tree.nodes[i];
        let resolved = errors.get(i).copied().unwrap_or(0) == 0;
        let is_element = node.is_element();
        let is_pseudo = node.is_pseudo();
        if !resolved || (!is_element && !is_pseudo) {
            rows.push(SvgPaintExtras::default());
            continue;
        }
        let mut decls: Vec<SvgDecl> = Vec::new();
        if is_element {
            if let Some(pre) = matched_per_node {
                if let Some(matched) = pre.get(i) {
                    for &(rule_index, spec) in matched {
                        push_rule_decls(table, rule_index, spec, &mut decls);
                    }
                }
            } else if let (Some(index), Some(env)) = (&index, &env) {
                for (rule_index, spec) in index.matching_rules(table, tree, i as u32, env) {
                    push_rule_decls(table, rule_index, spec, &mut decls);
                }
            }
            let mut inline_index = 0u32;
            for (raw_prop, raw_value, raw_important) in &node.inline {
                let prop = normalize_property_name(raw_prop);
                if prop.is_empty() {
                    continue;
                }
                let (value, important) = split_important(raw_value, *raw_important);
                if value.is_empty() {
                    continue;
                }
                decls.push(SvgDecl {
                    prop,
                    value,
                    important,
                    inline: true,
                    specificity: [0, 0, 0],
                    order: 0.0,
                    index: inline_index,
                });
                inline_index += 1;
            }
        } else {
            let (origin_index, pseudo_name) = match (node.parent, node.pseudo.as_deref()) {
                (Some(origin), Some(name)) => (origin, name),
                _ => {
                    rows.push(SvgPaintExtras::default());
                    continue;
                }
            };
            if let Some(pre) = matched_per_node {
                if let Some(matched) = pre.get(i) {
                    for &(rule_index, spec) in matched {
                        push_rule_decls(table, rule_index, spec, &mut decls);
                    }
                }
            } else if let (Some(index), Some(env)) = (&index, &env) {
                for (rule_index, spec) in
                    index.matching_pseudo_rules(table, tree, origin_index, pseudo_name, env)
                {
                    push_rule_decls(table, rule_index, spec, &mut decls);
                }
            }
        }

        let mut sorted = decls;
        sorted.sort_by(compare_priority);
        let mut winners: Vec<SvgDecl> = Vec::new();
        for d in &sorted {
            winners.retain(|x| x.prop != d.prop);
            winners.push(d.clone());
        }

        let parent_custom = node
            .parent
            .and_then(|p| node_custom.get(p as usize))
            .cloned()
            .unwrap_or_default();
        let mut raw_custom = parent_custom;
        for d in &winners {
            if !d.prop.starts_with("--") {
                continue;
            }
            let kw = trim_ws(&d.value).to_lowercase();
            if kw == "initial" {
                raw_custom.remove(&d.prop);
            } else if kw == "inherit" || kw == "unset" {
                // keep inherited entry
            } else {
                raw_custom.insert(d.prop.clone(), d.value.clone());
            }
        }
        let lookup = |name: &str| -> Option<String> { raw_custom.get(name).cloned() };

        let parent_values = node
            .parent
            .and_then(|p| node_values.get(p as usize))
            .cloned()
            .unwrap_or_default();
        let parent_color = node
            .parent
            .and_then(|p| node_colors.get(p as usize))
            .copied()
            .unwrap_or(Color::BLACK);
        let parent_font_size = node
            .parent
            .and_then(|p| node_font_sizes.get(p as usize))
            .copied()
            .unwrap_or(tree.default_font_size);
        let root_font_size = node
            .parent
            .and_then(|p| node_root_font_sizes.get(p as usize))
            .copied()
            .unwrap_or(tree.default_font_size);
        let ctx = LengthCtx::new(
            parent_font_size,
            root_font_size,
            tree.viewport_w,
            tree.viewport_h,
        )
        .with_safe_area(tree.safe_area);

        let winner_of = |name: &str| -> Option<&SvgDecl> { winners.iter().find(|d| d.prop == name) };

        let mut current_color = parent_color;
        let mut own_font_size = parent_font_size;
        if let Some(decl) = winner_of("color") {
            if let Some(resolved) = resolve_vars(&decl.value, &lookup) {
                let low = trim_ws(&resolved).to_lowercase();
                if !matches!(
                    low.as_str(),
                    "initial" | "inherit" | "unset" | "revert" | "revert-layer"
                ) {
                    if let Some(c) = parse_color(&resolved, Some(parent_color)) {
                        current_color = c;
                    }
                }
            }
        }
        if let Some(decl) = winner_of("font-size") {
            if let Some(resolved) = resolve_vars(&decl.value, &lookup) {
                if let Some(px) = resolve_px_value(&resolved, &ctx) {
                    if px.is_finite() && px >= 0.0 {
                        own_font_size = px;
                    }
                }
            }
        }
        let mut own_root_font_size = root_font_size;
        if node.parent.is_none() {
            own_root_font_size = own_font_size;
        }

        let mut effective: HashMap<u16, SvgPaintValue> = HashMap::new();
        let mut entries: Vec<SvgPaintEntry> = Vec::new();
        for (idx, name) in SVG_PAINT_PROP_NAMES.iter().enumerate() {
            let prop_id = (idx + 1) as u16;
            let parent_value = parent_values.get(&prop_id).cloned();
            let inherited = is_inherited_prop(prop_id);
            let own = winner_of(name);
            let (origin, important, value) = match own {
                None => {
                    if inherited {
                        match parent_value {
                            Some(pv) => (ORIGIN_INHERITED_ONLY, false, pv),
                            None => continue,
                        }
                    } else {
                        continue;
                    }
                }
                Some(decl) => {
                    let resolved = match resolve_vars(&decl.value, &lookup) {
                        Some(v) => trim_ws(&v).to_string(),
                        None => String::new(),
                    };
                    if resolved.is_empty() {
                        let v = initial_value(prop_id, &mut pool);
                        effective.insert(prop_id, v.clone());
                        entries.push(SvgPaintEntry {
                            prop_id,
                            origin: ORIGIN_UNRESOLVED_VAR,
                            value_kind: v.kind_code(),
                            important: decl.important,
                            value: v,
                        });
                        continue;
                    }
                    let low = resolved.to_lowercase();
                    if low == "initial" {
                        (
                            ORIGIN_RESET_INITIAL,
                            decl.important,
                            initial_value(prop_id, &mut pool),
                        )
                    } else if low == "inherit" {
                        match parent_value {
                            Some(pv) => (ORIGIN_RESET_INHERIT, decl.important, pv),
                            None => (
                                ORIGIN_RESET_INHERIT_NO_ANCESTOR,
                                decl.important,
                                initial_value(prop_id, &mut pool),
                            ),
                        }
                    } else if low == "unset" || low == "revert" || low == "revert-layer" {
                        if inherited {
                            match parent_value {
                                Some(pv) => (ORIGIN_UNSET_INHERITED, decl.important, pv),
                                None => (
                                    ORIGIN_RESET_INHERIT_NO_ANCESTOR,
                                    decl.important,
                                    initial_value(prop_id, &mut pool),
                                ),
                            }
                        } else {
                            (
                                ORIGIN_UNSET_NON_INHERITED,
                                decl.important,
                                initial_value(prop_id, &mut pool),
                            )
                        }
                    } else {
                        let v = parse_svg_value(prop_id, &resolved, current_color, &ctx, &mut pool);
                        (ORIGIN_DIRECT, decl.important, v)
                    }
                }
            };
            let value_kind = value.kind_code();
            effective.insert(prop_id, value.clone());
            entries.push(SvgPaintEntry {
                prop_id,
                origin,
                value_kind,
                important,
                value,
            });
        }

        node_values[i] = effective;
        node_custom[i] = raw_custom;
        node_colors[i] = current_color;
        node_font_sizes[i] = own_font_size;
        node_root_font_sizes[i] = own_root_font_size;
        rows.push(SvgPaintExtras { entries });
    }

    (rows, pool.strings)
}

// ---------------------------------------------------------------------------
// SGP1 encoder
// ---------------------------------------------------------------------------

fn f32_bits(value: f64) -> u32 {
    if !value.is_finite() {
        return 0;
    }
    let rounded = value as f32;
    if !rounded.is_finite() {
        return 0;
    }
    if rounded == 0.0 {
        return 0;
    }
    rounded.to_bits()
}

fn push_u32(out: &mut Vec<u8>, word: u32) {
    out.extend_from_slice(&word.to_le_bytes());
}

fn fnv1a32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in bytes {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

/// FNV-1a-32 over the whole SGP1 stream with header word 10 (bytes 40..44)
/// treated as zero (same checksum convention as UST1).
pub fn sgp1_checksum(bytes: &[u8]) -> u32 {
    let mut copy = bytes.to_vec();
    if copy.len() >= SGP1_HEADER_WORDS * 4 {
        copy[40..44].copy_from_slice(&[0, 0, 0, 0]);
    }
    fnv1a32(&copy)
}

fn build_string_pool_words(strings: &[String]) -> Result<Vec<u32>, SvgPaintError> {
    let mut bytes: Vec<u8> = Vec::new();
    let mut offsets: Vec<u32> = Vec::with_capacity(strings.len() + 1);
    offsets.push(0);
    for s in strings {
        bytes.extend_from_slice(s.as_bytes());
        let len = u32::try_from(bytes.len()).map_err(|_| SvgPaintError::TooLarge)?;
        offsets.push(len);
    }
    while bytes.len() % 4 != 0 {
        bytes.push(0);
    }
    let mut words = offsets;
    words.reserve(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        words.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(words)
}

fn encode_entry(entry: &SvgPaintEntry, string_count: u32) -> Result<Vec<u32>, SvgPaintError> {
    let kind = entry.value.kind_code();
    let mut words: Vec<u32> = Vec::new();
    let word0 = (entry.prop_id as u32)
        | ((entry.origin as u32) << 16)
        | ((kind as u32) << 24);
    words.push(word0);
    let aux: u32 = match &entry.value {
        SvgPaintValue::Paint { kind, .. } => *kind as u32,
        _ => 0,
    };
    words.push((if entry.important { 1 } else { 0 }) | (aux << 8));
    let check_ref = |id: u32| -> Result<u32, SvgPaintError> {
        if id > string_count {
            Err(SvgPaintError::InvalidStringRef)
        } else {
            Ok(id)
        }
    };
    match &entry.value {
        SvgPaintValue::None => {}
        SvgPaintValue::Color(c) => {
            for v in c {
                words.push(f32_bits(*v));
            }
        }
        SvgPaintValue::Paint { color, url_id, .. } => {
            for v in color {
                words.push(f32_bits(*v));
            }
            words.push(check_ref(*url_id)?);
        }
        SvgPaintValue::Opacity(v) | SvgPaintValue::Number(v) => {
            words.push(f32_bits(*v));
        }
        SvgPaintValue::Length {
            unit,
            value,
            px_term,
        } => {
            words.push(*unit as u32);
            words.push(f32_bits(*value));
            words.push(f32_bits(*px_term));
        }
        SvgPaintValue::Keyword(code) => words.push(*code),
        SvgPaintValue::Ident(id) => words.push(check_ref(*id)?),
        SvgPaintValue::DashList(items) => {
            words.push(u32::try_from(items.len()).map_err(|_| SvgPaintError::TooLarge)?);
            for item in items {
                words.push(f32_bits(item.value));
                words.push(item.unit as u32);
            }
        }
        SvgPaintValue::UrlRef(id) => words.push(check_ref(*id)?),
    }
    Ok(words)
}

/// Encode the per-node rows + interned string pool into the SGP1 word stream
/// (canonical rows: sorted by `(propId, origin, valueKind)` and deduped).
pub fn encode_sgp1_table(
    rows: &[SvgPaintExtras],
    strings: &[String],
) -> Result<Vec<u8>, SvgPaintError> {
    let node_count = u32::try_from(rows.len()).map_err(|_| SvgPaintError::TooLarge)?;
    let string_count = u32::try_from(strings.len()).map_err(|_| SvgPaintError::TooLarge)?;
    let mut encoded_rows: Vec<Vec<u32>> = Vec::with_capacity(rows.len());
    for row in rows {
        let mut entries: Vec<SvgPaintEntry> = row.entries.clone();
        entries.sort_by_key(|e| (e.prop_id, e.origin, e.value.kind_code()));
        entries.dedup_by_key(|e| (e.prop_id, e.origin, e.value.kind_code()));
        let mut words: Vec<u32> = Vec::new();
        words.push(u32::try_from(entries.len()).map_err(|_| SvgPaintError::TooLarge)?);
        words.push(0);
        words.push(0);
        for entry in &entries {
            words.extend(encode_entry(entry, string_count)?);
        }
        encoded_rows.push(words);
    }
    let row_dir_offset = SGP1_ROW_DIR_OFFSET_WORDS as usize;
    let row_dir_words = rows.len().checked_mul(2).ok_or(SvgPaintError::TooLarge)?;
    let rows_start = row_dir_offset
        .checked_add(row_dir_words)
        .ok_or(SvgPaintError::TooLarge)?;
    let mut row_offsets: Vec<(u32, u32)> = Vec::with_capacity(rows.len());
    let mut cursor = rows_start;
    for words in &encoded_rows {
        let len = u32::try_from(words.len()).map_err(|_| SvgPaintError::TooLarge)?;
        if words.is_empty() {
            row_offsets.push((0, 0));
        } else {
            row_offsets.push((u32::try_from(cursor).map_err(|_| SvgPaintError::TooLarge)?, len));
            cursor = cursor.checked_add(words.len()).ok_or(SvgPaintError::TooLarge)?;
        }
    }
    let pool_offset = cursor;
    let pool_words = build_string_pool_words(strings)?;
    let total_words = pool_offset
        .checked_add(pool_words.len())
        .ok_or(SvgPaintError::TooLarge)?;
    let total_bytes = total_words.checked_mul(4).ok_or(SvgPaintError::TooLarge)?;
    let mut out: Vec<u8> = Vec::with_capacity(total_bytes);
    push_u32(&mut out, SGP1_MAGIC);
    push_u32(&mut out, SGP1_VERSION);
    push_u32(&mut out, SGP1_SCHEMA_REV);
    push_u32(&mut out, node_count);
    push_u32(&mut out, SGP1_FLAG_CANONICAL_ROWS);
    push_u32(&mut out, u32::try_from(total_words).map_err(|_| SvgPaintError::TooLarge)?);
    push_u32(&mut out, SGP1_ROW_DIR_OFFSET_WORDS);
    push_u32(&mut out, u32::try_from(pool_offset).map_err(|_| SvgPaintError::TooLarge)?);
    push_u32(&mut out, string_count);
    push_u32(&mut out, u32::try_from(pool_words.len()).map_err(|_| SvgPaintError::TooLarge)?);
    push_u32(&mut out, 0);
    push_u32(&mut out, 0);
    for (offset, len) in &row_offsets {
        push_u32(&mut out, *offset);
        push_u32(&mut out, *len);
    }
    for words in &encoded_rows {
        for word in words {
            push_u32(&mut out, *word);
        }
    }
    for word in &pool_words {
        push_u32(&mut out, *word);
    }
    if out.len() != total_bytes {
        return Err(SvgPaintError::TooLarge);
    }
    let checksum = sgp1_checksum(&out);
    out[40..44].copy_from_slice(&checksum.to_le_bytes());
    Ok(out)
}

// ---------------------------------------------------------------------------
// Strict decoder (Rust tests + consumers)
// ---------------------------------------------------------------------------

fn read_u32(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn f64_from_bits(word: u32) -> f64 {
    f32::from_bits(word) as f64
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecodedSgp1Table {
    pub node_count: usize,
    pub flags: u32,
    pub rows: Vec<SvgPaintExtras>,
    pub strings: Vec<String>,
}

pub fn decode_sgp1_table(bytes: &[u8]) -> Result<DecodedSgp1Table, &'static str> {
    if bytes.len() < SGP1_HEADER_WORDS * 4 {
        return Err("truncated header");
    }
    if bytes.len() % 4 != 0 {
        return Err("length not word aligned");
    }
    let header_word = |i: usize| read_u32(bytes, i * 4).unwrap_or(0);
    if header_word(0) != SGP1_MAGIC {
        return Err("bad magic");
    }
    if header_word(1) != SGP1_VERSION {
        return Err("bad version");
    }
    if header_word(2) != SGP1_SCHEMA_REV {
        return Err("bad schema rev");
    }
    let total_words = header_word(5) as usize;
    if total_words * 4 != bytes.len() {
        return Err("totalWords mismatch");
    }
    if header_word(6) != SGP1_ROW_DIR_OFFSET_WORDS {
        return Err("bad rowDirOffsetWords");
    }
    if header_word(11) != 0 {
        return Err("reserved word not zero");
    }
    let stored_checksum = header_word(10);
    if sgp1_checksum(bytes) != stored_checksum {
        return Err("checksum mismatch");
    }
    let node_count = header_word(3) as usize;
    let flags = header_word(4);
    let pool_offset_words = header_word(7) as usize;
    let string_count = header_word(8) as usize;
    let pool_word_count = header_word(9) as usize;
    let row_dir_start = SGP1_ROW_DIR_OFFSET_WORDS as usize;
    let rows_start = row_dir_start
        .checked_add(node_count.checked_mul(2).ok_or("nodeCount overflow")?)
        .ok_or("row dir overflow")?;
    if rows_start > total_words || pool_offset_words < rows_start || pool_offset_words > total_words {
        return Err("section offsets out of bounds");
    }
    if pool_offset_words + pool_word_count != total_words {
        return Err("string pool extent mismatch");
    }
    let mut rows: Vec<SvgPaintExtras> = Vec::with_capacity(node_count);
    for n in 0..node_count {
        let dir_at = (row_dir_start + n * 2) * 4;
        let row_offset = read_u32(bytes, dir_at).ok_or("row dir truncated")? as usize;
        let row_len = read_u32(bytes, dir_at + 4).ok_or("row dir truncated")? as usize;
        if row_len == 0 {
            if row_offset != 0 {
                return Err("empty row with non-zero offset");
            }
            rows.push(SvgPaintExtras::default());
            continue;
        }
        if row_offset < rows_start || row_offset + row_len > pool_offset_words {
            return Err("row out of bounds");
        }
        let row_end = row_offset + row_len;
        let entry_count = read_u32(bytes, row_offset * 4).ok_or("row truncated")? as usize;
        if read_u32(bytes, row_offset * 4 + 4).ok_or("row truncated")? != 0 {
            return Err("row flags not zero");
        }
        if read_u32(bytes, row_offset * 4 + 8).ok_or("row truncated")? != 0 {
            return Err("row reserved not zero");
        }
        let mut cursor = row_offset + 3;
        let mut entries: Vec<SvgPaintEntry> = Vec::with_capacity(entry_count);
        for _ in 0..entry_count {
            if cursor + 2 > row_end {
                return Err("entry header past row end");
            }
            let word0 = read_u32(bytes, cursor * 4).ok_or("entry truncated")?;
            let word1 = read_u32(bytes, cursor * 4 + 4).ok_or("entry truncated")?;
            cursor += 2;
            let prop_id = (word0 & 0xffff) as u16;
            let origin = ((word0 >> 16) & 0xff) as u8;
            let value_kind = ((word0 >> 24) & 0xff) as u8;
            let important = (word1 & 1) != 0;
            let aux = (word1 >> 8) as u8;
            let read_f32 = |c: &mut usize| -> Result<f64, &'static str> {
                if *c >= row_end {
                    return Err("value word past row end");
                }
                let w = read_u32(bytes, *c * 4).ok_or("value truncated")?;
                *c += 1;
                Ok(f64_from_bits(w))
            };
            let value = match value_kind {
                VK_NONE => SvgPaintValue::None,
                VK_COLOR => {
                    let r = read_f32(&mut cursor)?;
                    let g = read_f32(&mut cursor)?;
                    let b = read_f32(&mut cursor)?;
                    let a = read_f32(&mut cursor)?;
                    SvgPaintValue::Color([r, g, b, a])
                }
                VK_PAINT => {
                    let r = read_f32(&mut cursor)?;
                    let g = read_f32(&mut cursor)?;
                    let b = read_f32(&mut cursor)?;
                    let a = read_f32(&mut cursor)?;
                    if cursor >= row_end {
                        return Err("paint url word past row end");
                    }
                    let url_id = read_u32(bytes, cursor * 4).ok_or("paint truncated")?;
                    cursor += 1;
                    SvgPaintValue::Paint {
                        kind: aux,
                        color: [r, g, b, a],
                        url_id,
                    }
                }
                VK_OPACITY => SvgPaintValue::Opacity(read_f32(&mut cursor)?),
                VK_NUMBER => SvgPaintValue::Number(read_f32(&mut cursor)?),
                VK_LENGTH => {
                    if cursor + 3 > row_end {
                        return Err("length past row end");
                    }
                    let unit = read_u32(bytes, cursor * 4).ok_or("length truncated")?;
                    cursor += 1;
                    let value = read_f32(&mut cursor)?;
                    let px_term = read_f32(&mut cursor)?;
                    SvgPaintValue::Length {
                        unit: unit as u8,
                        value,
                        px_term,
                    }
                }
                VK_KEYWORD => {
                    if cursor >= row_end {
                        return Err("keyword past row end");
                    }
                    let code = read_u32(bytes, cursor * 4).ok_or("keyword truncated")?;
                    cursor += 1;
                    SvgPaintValue::Keyword(code)
                }
                VK_IDENT => {
                    if cursor >= row_end {
                        return Err("ident past row end");
                    }
                    let id = read_u32(bytes, cursor * 4).ok_or("ident truncated")?;
                    cursor += 1;
                    SvgPaintValue::Ident(id)
                }
                VK_DASH_LIST => {
                    if cursor >= row_end {
                        return Err("dash list past row end");
                    }
                    let count = read_u32(bytes, cursor * 4).ok_or("dash truncated")? as usize;
                    cursor += 1;
                    let mut items = Vec::with_capacity(count);
                    for _ in 0..count {
                        let value = read_f32(&mut cursor)?;
                        if cursor >= row_end {
                            return Err("dash unit past row end");
                        }
                        let unit = read_u32(bytes, cursor * 4).ok_or("dash truncated")?;
                        cursor += 1;
                        items.push(DashItem {
                            value,
                            unit: unit as u8,
                        });
                    }
                    SvgPaintValue::DashList(items)
                }
                VK_URL_REF => {
                    if cursor >= row_end {
                        return Err("url ref past row end");
                    }
                    let id = read_u32(bytes, cursor * 4).ok_or("url ref truncated")?;
                    cursor += 1;
                    SvgPaintValue::UrlRef(id)
                }
                _ => return Err("unknown value kind"),
            };
            if value_kind != VK_NONE && value.kind_code() != value_kind {
                return Err("value kind mismatch");
            }
            entries.push(SvgPaintEntry {
                prop_id,
                origin,
                value_kind,
                important,
                value,
            });
        }
        if cursor != row_end {
            return Err("row trailing words");
        }
        rows.push(SvgPaintExtras { entries });
    }

    // String pool: (stringCount + 1) byte offsets + UTF-8 bytes padded to u32.
    let pool_words_start = pool_offset_words * 4;
    let pool_words = &bytes[pool_words_start..pool_words_start + pool_word_count * 4];
    let offset_words = string_count + 1;
    if pool_word_count < offset_words {
        return Err("string pool too short");
    }
    let byte_area_words = pool_word_count - offset_words;
    let byte_area = &pool_words[offset_words * 4..];
    let byte_area_len = byte_area_words * 4;
    let mut offsets: Vec<usize> = Vec::with_capacity(string_count + 1);
    for i in 0..offset_words {
        let off = read_u32(pool_words, i * 4).ok_or("pool offset truncated")? as usize;
        if off > byte_area_len {
            return Err("pool offset out of bounds");
        }
        if let Some(prev) = offsets.last() {
            if off < *prev {
                return Err("pool offsets not ascending");
            }
        }
        offsets.push(off);
    }
    if offsets[0] != 0 || *offsets.last().unwrap_or(&0) > byte_area_len {
        return Err("bad pool extent");
    }
    let mut strings: Vec<String> = Vec::with_capacity(string_count);
    for i in 0..string_count {
        let start = offsets[i];
        let end = offsets[i + 1];
        let text = std::str::from_utf8(&byte_area[start..end]).map_err(|_| "invalid utf-8")?;
        strings.push(text.to_string());
    }
    let used = *offsets.last().unwrap_or(&0);
    if byte_area[used..].iter().any(|&b| b != 0) {
        return Err("non-zero pool padding");
    }
    Ok(DecodedSgp1Table {
        node_count,
        flags,
        rows,
        strings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apr1::decode_apr1;
    use crate::tree::{decode_tree, encode_tree_for_test, KIND_DOCUMENT, KIND_ELEMENT};

    fn push_apr1_str(out: &mut Vec<u8>, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        out.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for u in units {
            out.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn push_spec(out: &mut Vec<u8>, spec: [u32; 3]) {
        for v in spec {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn apr1_class_rule(class: &str, decls: &[(&str, &str, bool)]) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(1); // LIST
        push_spec(&mut w, [0, 1, 0]);
        push_apr1_str(&mut w, &format!(".{class}"));
        w.extend_from_slice(&1u32.to_le_bytes()); // complexes
        w.push(2); // COMPLEX
        push_spec(&mut w, [0, 1, 0]);
        w.push(0); // pseudo element null
        w.extend_from_slice(&1u32.to_le_bytes()); // parts
        w.push(3); // COMPOUND
        push_spec(&mut w, [0, 1, 0]);
        w.push(0); // pseudo element null
        w.extend_from_slice(&1u32.to_le_bytes()); // simples
        w.push(7); // CLASS
        push_spec(&mut w, [0, 1, 0]);
        push_apr1_str(&mut w, class);
        w.extend_from_slice(&0u32.to_le_bytes()); // combinators
        w.extend_from_slice(&(decls.len() as u32).to_le_bytes());
        for (prop, value, important) in decls {
            push_apr1_str(&mut w, prop);
            push_apr1_str(&mut w, value);
            w.push(if *important { 1 } else { 0 });
        }
        w.push(0); // media none
        push_spec(&mut w, [0, 1, 0]);
        w.extend_from_slice(&0.0f64.to_le_bytes());
        w.push(0);
        w.push(0);
        w.push(0);
        w
    }

    fn rules_table(rules: &[Vec<u8>]) -> RuleTable {
        let mut w = Vec::new();
        w.extend_from_slice(&crate::apr1::APR1_MAGIC);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.extend_from_slice(&0u32.to_le_bytes());
        w.extend_from_slice(&(rules.len() as u32).to_le_bytes());
        for r in rules {
            w.extend_from_slice(r);
        }
        decode_apr1(&w).expect("decode apr1")
    }

    fn tree_of(nodes: &[(i32, u8, &str, &str)]) -> Tree {
        let encoded: Vec<(
            i32,
            u8,
            u32,
            u32,
            &str,
            &str,
            &str,
            Vec<(&str, &str)>,
            Vec<(&str, &str, bool)>,
        )> = nodes
            .iter()
            .map(|(parent, kind, tag, class)| {
                (*parent, *kind, 0u32, 0u32, *tag, "", *class, vec![], vec![])
            })
            .collect();
        decode_tree(&encode_tree_for_test(1000.0, 800.0, 16.0, &encoded)).unwrap()
    }

    #[test]
    fn empty_document_encodes_valid_header_with_zero_entries() {
        let table = rules_table(&[apr1_class_rule("x", &[("fill", "red", false)])]);
        let tree = tree_of(&[(-1, KIND_DOCUMENT, "#DOCUMENT", "")]);
        let (rows, strings) = build_svg_paint_rows(&table, &tree, &[0]);
        assert_eq!(rows.len(), 1);
        assert!(rows[0].entries.is_empty());
        let bytes = encode_sgp1_table(&rows, &strings).unwrap();
        let decoded = decode_sgp1_table(&bytes).unwrap();
        assert_eq!(decoded.node_count, 1);
        assert_eq!(decoded.flags, SGP1_FLAG_CANONICAL_ROWS);
        assert!(decoded.rows[0].entries.is_empty());
        assert!(decoded.strings.is_empty());
    }

    #[test]
    fn direct_inherit_and_important_provenance() {
        let table = rules_table(&[apr1_class_rule(
            "paint",
            &[
                ("fill", "#ff0000", true),
                ("stroke", "url(#grad) blue", false),
                ("fill-opacity", "0.5", false),
                ("stroke-width", "2px", false),
                ("stroke-linecap", "round", false),
                ("fill-rule", "evenodd", false),
                ("opacity", "1", true),
                ("stroke-miterlimit", "6", false),
            ],
        )]);
        let tree = tree_of(&[
            (-1, KIND_DOCUMENT, "#DOCUMENT", ""),
            (0, KIND_ELEMENT, "svg", "paint"),
            (1, KIND_ELEMENT, "g", ""),
        ]);
        let (rows, strings) = build_svg_paint_rows(&table, &tree, &[0, 0, 0]);
        let bytes = encode_sgp1_table(&rows, &strings).unwrap();
        let decoded = decode_sgp1_table(&bytes).unwrap();
        let child = &decoded.rows[2];
        let owner = &decoded.rows[1];
        let find_owner = |id: u16| owner.entries.iter().find(|e| e.prop_id == id).unwrap();
        let fill = find_owner(PROP_FILL);
        assert_eq!(fill.origin, ORIGIN_DIRECT);
        assert!(fill.important);
        assert_eq!(fill.value_kind, VK_PAINT);
        match &fill.value {
            SvgPaintValue::Paint { kind, color, .. } => {
                assert_eq!(*kind, PAINT_COLOR);
                assert!((color[0] - 1.0).abs() < 1e-6);
            }
            other => panic!("unexpected fill value {other:?}"),
        }
        let stroke = find_owner(PROP_STROKE);
        assert_eq!(stroke.value_kind, VK_PAINT);
        match &stroke.value {
            SvgPaintValue::Paint { kind, url_id, color } => {
                assert_eq!(*kind, PAINT_URL);
                assert_eq!(decoded.strings[(*url_id - 1) as usize], "#grad");
                assert!((color[2] - 1.0).abs() < 1e-6, "fallback color blue");
            }
            other => panic!("unexpected stroke value {other:?}"),
        }
        assert_eq!(find_owner(8).value, SvgPaintValue::Keyword(2));
        assert_eq!(find_owner(5).value_kind, VK_LENGTH);
        assert_eq!(find_owner(11).value, SvgPaintValue::Keyword(2));
        let opacity = find_owner(20);
        assert_eq!(opacity.origin, ORIGIN_DIRECT);
        assert!(opacity.important);
        assert_eq!(opacity.value, SvgPaintValue::Opacity(1.0));
        // The unclassed child inherits every inherited paint prop from the
        // ancestor; the `!important` bit is not carried by inheritance.
        let find = |id: u16| child.entries.iter().find(|e| e.prop_id == id).unwrap();
        let inherited_fill = find(PROP_FILL);
        assert_eq!(inherited_fill.origin, ORIGIN_INHERITED_ONLY);
        assert!(!inherited_fill.important);
        let miter = find(10);
        assert_eq!(miter.origin, ORIGIN_INHERITED_ONLY);
        assert!(!miter.important);
        assert_eq!(miter.value, SvgPaintValue::Number(6.0));
        assert_eq!(find(5).origin, ORIGIN_INHERITED_ONLY);
        assert!(child.entries.iter().all(|e| e.prop_id != 18));
    }

    #[test]
    fn reset_keywords_and_unresolved_var_origins() {
        let table = rules_table(&[apr1_class_rule(
            "reset",
            &[
                ("fill", "initial", false),
                ("stroke", "inherit", false),
                ("stroke-width", "unset", false),
                ("fill-opacity", "var(--missing)", false),
                ("opacity", "unset", true),
            ],
        )]);
        let tree = tree_of(&[
            (-1, KIND_DOCUMENT, "#DOCUMENT", ""),
            (0, KIND_ELEMENT, "rect", "reset"),
        ]);
        let (rows, strings) = build_svg_paint_rows(&table, &tree, &[0, 0]);
        let node = &rows[1];
        let find = |id: u16| node.entries.iter().find(|e| e.prop_id == id).unwrap();
        assert_eq!(find(PROP_FILL).origin, ORIGIN_RESET_INITIAL);
        assert_eq!(find(PROP_FILL).value_kind, VK_PAINT);
        assert_eq!(find(PROP_STROKE).origin, ORIGIN_RESET_INHERIT_NO_ANCESTOR);
        assert_eq!(find(5).origin, ORIGIN_RESET_INHERIT_NO_ANCESTOR);
        assert_eq!(find(3).origin, ORIGIN_UNRESOLVED_VAR);
        assert_eq!(find(3).value, SvgPaintValue::Opacity(1.0));
        assert_eq!(find(20).origin, ORIGIN_UNSET_NON_INHERITED);
        assert!(find(20).important);
        let bytes = encode_sgp1_table(&rows, &strings).unwrap();
        let decoded = decode_sgp1_table(&bytes).unwrap();
        assert_eq!(decoded.rows[1].entries.len(), node.entries.len());
    }

    fn assert_rows_byte_parity(table: &RuleTable, tree: &Tree, errors: &[u32], expect_early_out: bool) -> Vec<u8> {
        assert_eq!(
            svg_paint_props_absent(table, tree),
            expect_early_out,
            "unexpected svg_paint_props_absent result"
        );
        let fast = build_svg_paint_rows(table, tree, errors);
        let full = build_svg_paint_rows_full(table, tree, errors);
        assert_eq!(fast, full, "rows must match full build_svg_paint_rows_full");
        let fast_bytes = encode_sgp1_table(&fast.0, &fast.1).unwrap();
        let full_bytes = encode_sgp1_table(&full.0, &full.1).unwrap();
        assert_eq!(fast_bytes, full_bytes, "SGP1 bytes must match full pass");
        fast_bytes
    }

    #[test]
    fn svg_paint_early_out_no_svg_props_matches_baseline_bytes() {
        let table = rules_table(&[
            apr1_class_rule("box", &[("margin", "4px", false), ("padding-top", "8px", false), ("background-color", "#123456", false), ("--fill", "red", false), ("--stroke-width", "2px", false)]),
            apr1_class_rule("unused", &[("margin-left", "1px", false), ("border-color", "#000", true)]),
        ]);
        let encoded = crate::tree::encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "box", vec![("hidden", "")], vec![("MARGIN", "2px", false), ("--fill", "blue", false)]),
                (1, KIND_ELEMENT, 0, 0, "SPAN", "", "unused", vec![], vec![("margin-bottom", "2px", false)]),
                (1, crate::tree::KIND_TEXT, 0, 0, "#TEXT", "", "", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "h1", "", "", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "button", "", "", vec![], vec![]),
            ],
        );
        let tree = decode_tree(&encoded).unwrap();
        let bytes = assert_rows_byte_parity(&table, &tree, &[0; 6], true);
        let decoded = decode_sgp1_table(&bytes).unwrap();
        assert_eq!(decoded.node_count, 6);
        assert!(decoded.strings.is_empty());
        assert!(decoded.rows.iter().all(|r| r.entries.is_empty()));

        let minimal = encode_sgp1_table(&vec![SvgPaintExtras::default(); tree.nodes.len()], &[]).unwrap();
        assert_eq!(bytes, minimal);
        assert_eq!(bytes.len(), (13 + 5 * tree.nodes.len()) * 4);
    }

    #[test]
    fn svg_paint_early_out_skips_even_when_non_element_inline_has_fill() {
        let table = rules_table(&[]);
        let encoded = crate::tree::encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, crate::tree::KIND_TEXT, 0, 0, "#TEXT", "", "", vec![], vec![("fill", "red", false)]),
            ],
        );
        let tree = decode_tree(&encoded).unwrap();
        let full = build_svg_paint_rows_full(&table, &tree, &[0, 0]);
        assert!(full.0.iter().all(|r| r.entries.is_empty()));
        assert_rows_byte_parity(&table, &tree, &[0, 0], false);
    }

    #[test]
    fn svg_paint_early_out_triggers_only_for_exact_normalized_non_table_props() {
        let safe_cases: &[(&str, &str, bool)] = &[
            ("margin", "1px", false),
            ("paddingTop", "2px", false),
            ("--fill", "red", true),
            ("--stroke", "red !important", true),
            ("background-color", "fill", false),
            ("border-color", "stroke", false),
            ("fill-custom", "red", false),
            ("my-fill", "red", false),
            ("strokes", "red", false),
            ("fill-", "red", false),
            ("-fill", "red", false),
            ("color-scheme", "dark", false),
            ("font-size-adjust", "0.5", false),
            ("font-weight-bold", "1", false),
            ("display-mode", "inline", false),
            ("--FILL", "red", false),
        ];
        for (prop, value, important) in safe_cases {
            let table = rules_table(&[apr1_class_rule("x", &[(prop, value, *important)])]);
            let tree = tree_of(&[(-1, KIND_DOCUMENT, "#DOCUMENT", ""), (0, KIND_ELEMENT, "div", "x")]);
            assert_rows_byte_parity(&table, &tree, &[0, 0], true);
        }

        let table_case_variants: Vec<String> = SVG_PAINT_PROP_NAMES
            .iter()
            .flat_map(|name| {
                vec![
                    name.to_string(),
                    name.to_uppercase(),
                    format!(" {} \t", name),
                    format!("-webkit-{}", name),
                ]
            })
            .collect();
        for name in &table_case_variants {
            let table = rules_table(&[apr1_class_rule("x", &[(name.as_str(), "inherit", true)])]);
            let tree = tree_of(&[(-1, KIND_DOCUMENT, "#DOCUMENT", ""), (0, KIND_ELEMENT, "div", "x")]);
            assert_rows_byte_parity(&table, &tree, &[0, 0], false);
        }
        let camel_cases = [
            ("fillOpacity", "0.5"),
            ("strokeWidth", "2px"),
            ("fillRule", "evenodd"),
            ("stopColor", "red"),
            ("fontSize", "18px"),
            ("fontFamily", "serif"),
            ("fontWeight", "700"),
            ("fontStyle", "italic"),
            ("letterSpacing", "1px"),
            ("wordSpacing", "2px"),
            ("mixBlendMode", "multiply"),
            ("clipPath", "none"),
            ("pointerEvents", "none"),
            ("strokeLinecap", "round"),
        ];
        for (name, value) in camel_cases {
            let table = rules_table(&[apr1_class_rule("x", &[(name, value, false)])]);
            let tree = tree_of(&[(-1, KIND_DOCUMENT, "#DOCUMENT", ""), (0, KIND_ELEMENT, "div", "x")]);
            assert_rows_byte_parity(&table, &tree, &[0, 0], false);
        }
    }

    #[test]
    fn svg_paint_conservative_no_early_out_on_unmatched_media_or_pseudo_svg_rules() {
        // Unmatched selector with `fill` must still not early-out (and still emit byte-equal rows).
        let unmatched = rules_table(&[apr1_class_rule("does-not-exist", &[("fill", "red", false)])]);
        let tree = tree_of(&[(-1, KIND_DOCUMENT, "#DOCUMENT", ""), (0, KIND_ELEMENT, "div", "other")]);
        assert_rows_byte_parity(&unmatched, &tree, &[0, 0], false);

        // Inline fill variants: uppercase, whitespace, !important, empty value, vendor prefix, camelCase.
        let inline_variants = [
            vec![("FILL", "red", false)],
            vec![(" fill ", "red", false)],
            vec![("stroke", "blue !important", false)],
            vec![("fill", "", false)],
            vec![("fill", "!important", false)],
            vec![("-webkit-fill", "red", false)],
            vec![("fillOpacity", "0.3", false)],
            vec![("color", "rebeccapurple", false)],
            vec![("opacity", "0.5", false)],
            vec![("fontSize", "20px", true)],
            vec![("display", "flex", false)],
        ];
        for inline in inline_variants {
            let mut w = Vec::new();
            w.push(1u32); // version not needed for encode_tree_for_test
            let _ = w;
            let encoded = crate::tree::encode_tree_for_test(
                1000.0,
                800.0,
                16.0,
                &[
                    (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                    (0, KIND_ELEMENT, 0, 0, "rect", "", "", vec![], inline.clone()),
                    (0, KIND_ELEMENT, 0, 0, "rect", "", "", vec![], vec![("margin", "1px", false)]),
                ],
            );
            let tree = decode_tree(&encoded).unwrap();
            assert_rows_byte_parity(&unmatched, &tree, &[0, 0, 0], false);
        }
    }

    #[test]
    fn checksum_and_corruption_fail_closed() {
        let table = rules_table(&[apr1_class_rule("x", &[("fill", "red", false)])]);
        let tree = tree_of(&[
            (-1, KIND_DOCUMENT, "#DOCUMENT", ""),
            (0, KIND_ELEMENT, "rect", "x"),
        ]);
        let (rows, strings) = build_svg_paint_rows(&table, &tree, &[0, 0]);
        let mut bytes = encode_sgp1_table(&rows, &strings).unwrap();
        assert!(decode_sgp1_table(&bytes).is_ok());
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        assert_eq!(decode_sgp1_table(&bytes), Err("checksum mismatch"));
        assert_eq!(decode_sgp1_table(&bytes[..8]), Err("truncated header"));
    }
}

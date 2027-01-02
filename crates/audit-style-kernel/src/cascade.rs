//! Cascade, custom properties, shorthand expansion, inheritance and computed
//! legacy-record fields. Port of the supported subset of
//! `src/air-style/resolver.mjs` `computeElementEntry` + helper functions.
//!
//! M236 added CSS grid support (grid-template-columns/rows, grid-auto-rows/
//! columns, grid-auto-flow, grid-column/row/area/template shorthands and
//! grid-line placements, emitted as gridTracks side rows) and `env()`
//! resolution: `env(safe-area-inset-top/right/bottom/left)` reads the AST1
//! header safe-area insets (flag bit2, default 0), unknown names resolve
//! through their fallback (nested fallbacks bounded to 8 rounds) including
//! inside calc()/var() expansions. `env()` terms that cannot be resolved
//! (unknown name without a fallback, malformed call, unusable viewport) still
//! fail closed with the typed `NODE_ERR_UNSUPPORTED` row error. Pseudo-element
//! rules are supported through `KIND_PSEUDO` tree nodes: their declarations
//! come only from pseudo-element selectors matched against the originating
//! element (no UA defaults, no inline declarations) and they inherit from that
//! element's computed entry, mirroring JS `resolvePseudo`.
//! Other invalid values (unknown units, caption-side keywords outside
//! top/bottom/left/right, invalid 3/4-value object-position, invalid grid
//! track/line/auto-flow values that JS drops) follow JS drop/default handling
//! and stay error 0.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;

use crate::apr1::RuleTable;
use crate::content::{parse_counter_list, parse_css_content};
use crate::contract::*;
use crate::emit::emit_node;
use crate::selector::{get_attribute, node_id, pseudo_bit_for_name, MediaEnv, SelectorIndex};
use crate::side_tables::SideTables;
use crate::tree::Tree;
#[allow(unused_imports)] use crate::values::{
    self, clamp01, evaluate_calc, expand_shorthand, is_known_shorthand, is_number_token,
    parse_alignment_keyword, parse_animation_longhands, parse_background_image_layers,
    parse_border_collapse, parse_border_spacing, parse_caption_side, parse_clip_path, parse_color,
    parse_empty_cells, parse_filter_list, parse_flex_basis, parse_font_style,
    parse_font_variant_numeric, parse_length, parse_margin_length, parse_number_or_percent, parse_shadow_list,
    parse_table_layout, parse_transform, parse_transform_origin, parse_transition_longhands,
    resolve_font_size, resolve_font_weight, resolve_length, resolve_line_height, resolve_margin_px_value,
    resolve_px_value,
    resolve_vars, split_top_level, split_value_tokens, shorthand_longhands, trim_ws,
    AnimationRecord, BgImageLayer, ClipShape, Color,
    FilterStep, FlexBasis, Gradient, GradientType, LenUnit, LengthCtx, ShadowLayer,
    TransformOrigin, TransformOutcome, TransformResult, TransitionRecord,
};

pub const NODE_ERR_NONE: u32 = 0;
pub const NODE_ERR_NON_REPRESENTABLE: u32 = 1;
pub const NODE_ERR_UNSUPPORTED: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodeError(pub u32);

impl NodeError {
    fn non_representable() -> Self {
        NodeError(NODE_ERR_NON_REPRESENTABLE)
    }
    fn unsupported() -> Self {
        NodeError(NODE_ERR_UNSUPPORTED)
    }
}

const INHERITED_PROPS: &[&str] = &[
    "color",
    "font-size",
    "font-weight",
    "font-family",
    "font-style",
    "line-height",
    "letter-spacing",
    "text-align",
    "white-space",
    "text-transform",
    "visibility",
    "pointer-events",
    "text-shadow",
    "font-variant-numeric",
    "text-stroke-width",
    "text-stroke-color",
    "text-fill-color",
    "word-break",
    "overflow-wrap",
    "border-collapse",
    "border-spacing",
];

#[cfg(feature = "computed-extras")]
const EXTRA_INHERITED_PROPS: &[&str] = &[
    "cursor",
    "direction",
    "writing-mode",
    "word-spacing",
];

fn is_inherited_prop(p: &str) -> bool {
    #[cfg(feature = "computed-extras")]
    if EXTRA_INHERITED_PROPS.contains(&p) {
        return true;
    }
    INHERITED_PROPS.contains(&p)
}

const ANIMATION_LONGHANDS: &[&str] = &[
    "animation-name",
    "animation-duration",
    "animation-delay",
    "animation-timing-function",
    "animation-iteration-count",
    "animation-direction",
    "animation-fill-mode",
    "animation-play-state",
];
const TRANSITION_LONGHANDS: &[&str] = &[
    "transition-property",
    "transition-duration",
    "transition-delay",
    "transition-timing-function",
];

const BOX_EXTRAS_PROPS: &[&str] = &[
    "object-fit",
    "object-position",
    "clip-path",
    "background-clip",
    "text-fill-color",
    "filter",
    "backdrop-filter",
    "font-variant-numeric",
    "font-style",
    "white-space",
    "word-break",
    "overflow-wrap",
    "box-shadow",
    "text-shadow",
    "animation",
    "transition",
    "transform-origin",
    "animation-name",
    "animation-duration",
    "animation-delay",
    "animation-timing-function",
    "animation-iteration-count",
    "animation-direction",
    "animation-fill-mode",
    "animation-play-state",
    "transition-property",
    "transition-duration",
    "transition-delay",
    "transition-timing-function",
];

const TABLE_STYLE_PROPS: &[&str] = &[
    "table-layout",
    "border-collapse",
    "border-spacing",
    "caption-side",
    "empty-cells",
];

const MARGIN_LONGHANDS: &[&str] = &["margin-top", "margin-right", "margin-bottom", "margin-left"];
const GRID_EXTRA_LONGHANDS: &[&str] = &["justify-items", "align-items", "align-self", "justify-self"];

fn is_side_table_cascade_prop(prop: &str) -> bool {
    if MARGIN_LONGHANDS.contains(&prop) {
        return true;
    }
    if GRID_EXTRA_LONGHANDS.contains(&prop) {
        return true;
    }
    matches!(
        prop,
        "margin"
            | "content"
            | "counter-reset"
            | "counter-set"
            | "counter-increment"
            | "background-clip"
            | "grid-template-columns"
            | "grid-template-rows"
            | "grid-auto-rows"
            | "grid-auto-columns"
            | "grid-column-start"
            | "grid-column-end"
            | "grid-row-start"
            | "grid-row-end"
            | "grid-auto-flow"
            | "column-gap"
            | "row-gap"
            | "grid-column"
            | "grid-row"
            | "grid-area"
            | "grid-template"
            | "place-items"
            | "place-self"
            | "gap"
            | "grid-gap"
            | "text-stroke"
            | "text-stroke-width"
            | "text-stroke-color"
            | "object-fit"
            | "object-position"
            | "clip-path"
            | "text-fill-color"
            | "filter"
            | "backdrop-filter"
            | "font-variant-numeric"
            | "font-style"
            | "white-space"
            | "word-break"
            | "overflow-wrap"
            | "box-shadow"
            | "text-shadow"
            | "animation"
            | "transition"
            | "transform-origin"
            | "flex-basis"
            | "flex"
            | "table-layout"
            | "border-collapse"
            | "border-spacing"
            | "caption-side"
            | "empty-cells"
            | "mix-blend-mode"
            | "isolation"
            | "text-decoration"
    ) || ANIMATION_LONGHANDS.contains(&prop)
        || TRANSITION_LONGHANDS.contains(&prop)
        || prop.starts_with("grid-")
}

fn is_grid_related_prop(prop: &str) -> bool {
    prop.starts_with("grid-") || GRID_EXTRA_LONGHANDS.contains(&prop)
}

pub(crate) fn normalize_property_name(prop: &str) -> String {
    let trimmed = trim_ws(prop);
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("--") {
        return trimmed.to_string();
    }
    let bytes = trimmed.as_bytes();
    let mut buf = Vec::with_capacity(bytes.len() + 4);
    for (i, &b) in bytes.iter().enumerate() {
        if b.is_ascii_uppercase() {
            let prev_lower = i > 0 && (bytes[i - 1].is_ascii_lowercase() || bytes[i - 1].is_ascii_digit());
            let acronym_break = i > 0
                && bytes[i - 1].is_ascii_uppercase()
                && i + 1 < bytes.len()
                && bytes[i + 1].is_ascii_lowercase();
            if prev_lower || acronym_break {
                buf.push(b'-');
            }
        }
        buf.push(b.to_ascii_lowercase());
    }
    let mut p = String::from_utf8(buf).unwrap_or_else(|_| trimmed.to_ascii_lowercase());
    for prefix in ["-webkit-", "-moz-", "-ms-", "-o-", "webkit-", "moz-", "ms-", "o-"] {
        if let Some(rest) = p.strip_prefix(prefix) {
            p = rest.to_string();
            break;
        }
    }
    if p == "word-wrap" {
        return "overflow-wrap".to_string();
    }
    p
}

pub(crate) fn split_important(raw_value: &str, important: bool) -> (String, bool) {
    let mut value = trim_ws(raw_value).to_string();
    let mut imp = important;
    if !value.contains('!') {
        return (value, imp);
    }
    let lower = value.to_lowercase();
    if let Some(idx) = lower.rfind('!') {
        let after = trim_ws(&value[idx + 1..]).to_lowercase();
        if after == "important" {
            // JS regex `^(.*?)\s*!\s*important\s*$` strips the FIRST `!important`
            let mut m = None;
            let bytes = lower.as_bytes();
            for (i, b) in bytes.iter().enumerate() {
                if *b == b'!' {
                    let rest = trim_ws(&value[i + 1..]).to_lowercase();
                    if rest == "important" {
                        let prefix = trim_ws(&value[..i]).to_string();
                        m = Some(prefix);
                        break;
                    }
                }
            }
            if let Some(prefix) = m {
                value = prefix;
                imp = true;
            }
        }
    }
    (value, imp)
}

#[derive(Debug, Clone)]
pub(crate) struct ComputedEntry {
    pub font_size: f64,
    pub root_font_size_for_children: f64,
    pub font_weight: f64,
    pub line_height: f64,
    pub letter_spacing: f64,
    pub color: Color,
    pub raw_custom: Rc<BTreeMap<String, String>>,
    pub effective: BTreeMap<String, String>,
    pub inherited_effective: BTreeMap<String, String>,
    pub enum_computed: HashMap<String, u32>,
    pub text_shadow: Vec<ShadowLayer>,
    pub box_shadow: Vec<ShadowLayer>,
    pub text_stroke: Option<TextStroke>,
    pub text_paint: Option<TextPaint>,
    pub clip_path: Option<ClipShape>, #[cfg(feature = "clip-geometry-box")] pub clip_refbox_code: u32,
    pub box_extras: Option<BoxExtras>,
    pub white_space: String,
    pub word_break: String,
    pub overflow_wrap: String,
    pub flex_basis: Option<FlexBasis>,
    pub flex_class: FlexClass,
    pub transform: Option<TransformResult>,
    pub background_layers: Option<Vec<BgImageLayer>>,
    pub single_gradient: Option<Gradient>,
    pub single_url: Option<String>,
    pub font_family: Option<String>,
    pub margin_auto: [bool; 4],
    pub table_style: Option<TableStyle>,
    pub grid_style: Option<GridStyle>,
    pub animation_style: Option<AnimationStyle>,
    pub record: LegacyRecord,
    pub error: Option<NodeError>,
    /// M369 W3.5 S4b: rev2 extras-only pack (words 126/127), computed in the
    /// cascade from the same effective map the emitter/JS oracle read.
    pub extras_rev2: ExtrasRev2,
    /// True when this row is a `::selection` pseudo style (rev2 word 126
    /// selectionStyle bit; kept native outside rev2 by the fail-closed gate).
    pub is_selection_pseudo: bool,
    /// M479: z-index kind word 81 (`Z_KIND_AUTO` for unset/auto declarations,
    /// `Z_KIND_INTEGER` only for explicit integer declarations, including 0).
    pub z_index_kind: u32,
    /// M441: this node's own cascade declares `word-spacing` (a real
    /// declaration other than `inherit`/`initial`), so the SCX1 row's folded
    /// em/% value is the node's own computed value rather than an inherited
    /// declaration re-folded against this node's font-size.
    pub word_spacing_declared: bool,
    /// M674: non-uniform four-side border RGBA (f64 0..1, top/right/bottom/
    /// left) when the node paints per-side border colors; None keeps the
    /// single border color path.
    pub border_side_colors: Option<[[f64; 4]; 4]>,
}

/// Rev2 extras-only slot payload (mirrors JS `packStyleRecordV2Rev2Extras`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ExtrasRev2 {
    /// Word 126 packed flags (0 = no extras slots in use).
    pub flags: u32,
    /// Word 127 1-based gradients row id for an explicit `text-gradient`.
    pub text_gradient_ref: u32,
    /// Parsed explicit `text-gradient` (interned by the emitter when set).
    pub text_gradient: Option<values::Gradient>,
}

impl Default for ComputedEntry {
    fn default() -> Self {
        Self {
            font_size: 16.0,
            root_font_size_for_children: 16.0,
            font_weight: 400.0,
            line_height: 19.2,
            letter_spacing: 0.0,
            color: Color::BLACK,
            raw_custom: Rc::new(BTreeMap::new()),
            effective: BTreeMap::new(),
            inherited_effective: BTreeMap::new(),
            enum_computed: HashMap::new(),
            text_shadow: Vec::new(),
            box_shadow: Vec::new(),
            text_stroke: None,
            text_paint: None,
            clip_path: None, #[cfg(feature = "clip-geometry-box")] clip_refbox_code: 0,
            box_extras: None,
            white_space: "normal".to_string(),
            word_break: "normal".to_string(),
            overflow_wrap: "normal".to_string(),
            flex_basis: None,
            flex_class: FlexClass::unset(),
            transform: None,
            background_layers: None,
            single_gradient: None,
            single_url: None,
            font_family: None,
            margin_auto: [false; 4],
            table_style: None,
            grid_style: None,
            animation_style: None,
            record: LegacyRecord::new(),
            error: None,
            extras_rev2: ExtrasRev2::default(),
            is_selection_pseudo: false,
            z_index_kind: Z_KIND_AUTO,
            word_spacing_declared: false,
            border_side_colors: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct AnimationStyle {
    pub animations: Vec<AnimationRecord>,
    pub transitions: Vec<TransitionRecord>,
}

#[derive(Debug, Clone)]
pub(crate) struct TextStroke {
    pub width: f64,
    pub color: Color,
}

#[derive(Debug, Clone)]
pub(crate) struct TextPaint {
    pub background_clip: Option<String>,
    pub text_fill_color: Option<[f64; 4]>,
}

#[derive(Debug, Clone)]
pub(crate) struct BoxExtras {
    pub object_fit: String,
    pub object_position: String,
    pub clip_path: Option<ClipShape>,
    pub filter: Vec<FilterStep>,
    pub backdrop_filter: Vec<FilterStep>,
    pub font_variant_numeric: Vec<String>,
    pub font_style: String,
    pub white_space: String,
    pub word_break: String,
    pub overflow_wrap: String,
    pub background_clip: Option<String>,
    pub text_fill_color: Option<[f64; 4]>,
    pub transform_origin: Option<TransformOrigin>,
    pub text_stroke: Option<TextStroke>,
}

impl Default for BoxExtras {
    fn default() -> Self {
        Self {
            object_fit: "fill".to_string(),
            object_position: "50% 50%".to_string(),
            clip_path: None,
            filter: Vec::new(),
            backdrop_filter: Vec::new(),
            font_variant_numeric: vec!["normal".to_string()],
            font_style: "normal".to_string(),
            white_space: "normal".to_string(),
            word_break: "normal".to_string(),
            overflow_wrap: "normal".to_string(),
            background_clip: None,
            text_fill_color: None,
            transform_origin: None,
            text_stroke: None,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct TableStyle {
    pub table_layout: String,
    pub border_collapse: String,
    pub border_spacing: String,
    pub caption_side: String,
    pub empty_cells: String,
}

#[derive(Debug, Clone)]
pub(crate) struct GridStyle {
    pub align_self: String,
    pub justify_self: String,
    pub justify_items: String,
    pub template_columns: Vec<crate::grid::GridTrack>,
    pub template_rows: Vec<crate::grid::GridTrack>,
    pub auto_rows: Vec<crate::grid::GridTrack>,
    pub auto_columns: Vec<crate::grid::GridTrack>,
    pub auto_flow: String,
    pub column_start: String,
    pub column_end: String,
    pub row_start: String,
    pub row_end: String,
}

#[derive(Debug, Clone)]
pub(crate) enum FlexRecord {
    None,
    Number(f64),
    Auto,
    Length { value: f64, unit: u32 },
}

#[derive(Debug, Clone)]
pub(crate) struct FlexClass {
    pub record: FlexRecord,
    pub kind: u32,
    pub value: f64,
    pub px_term: f64,
}

impl FlexClass {
    pub fn unset() -> Self {
        Self {
            record: FlexRecord::None,
            kind: 0,
            value: 0.0,
            px_term: 0.0,
        }
    }
}

// ---------------------------------------------------------------------------
// Legacy 80-word record
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct LegacyRecord {
    pub words: [u32; 80],
}

impl LegacyRecord {
    pub fn new() -> Self {
        let mut rec = Self { words: [0; 80] };
        rec.write_defaults();
        rec
    }

    fn write_defaults(&mut self) {
        self.words = [0; 80];
        self.words[L_DISPLAY] = D_BLOCK;
        self.words[L_POSITION] = 0; // static
        self.words[L_BOX_SIZING] = 0; // content-box
        self.words[L_BORDER_STYLE] = BORDER_STYLE_NONE;
        for key in [
            L_LEFT_U, L_TOP_U, L_RIGHT_U, L_BOTTOM_U, L_WIDTH_U, L_HEIGHT_U, L_MIN_W_U, L_MAX_W_U,
            L_MIN_H_U, L_MAX_H_U,
        ] {
            self.words[key] = if key == L_MAX_W_U || key == L_MAX_H_U { U1_NONE } else { U1_AUTO };
            self.words[key + 1] = 0;
        }
        self.words[L_BG_COLOR_A] = 0f32.to_bits();
        self.words[L_COLOR_A] = 1f32.to_bits();
        self.words[L_BORDER_COLOR_A] = 1f32.to_bits();
        self.words[L_OPACITY] = 1f32.to_bits();
        self.words[L_Z_INDEX] = 0;
        self.words[L_OVERFLOW_X] = 0;
        self.words[L_OVERFLOW_Y] = 0;
        self.words[L_FLEX_DIR] = 0;
        self.words[L_FLEX_WRAP] = 0;
        self.words[L_ALIGN_ITEMS] = 0;
        self.words[L_JUSTIFY] = 0;
        self.words[L_FLEX_GROW] = 0f32.to_bits();
        self.words[L_FLEX_SHRINK] = 1f32.to_bits();
        self.words[L_FONT_SIZE] = 16f32.to_bits();
        self.words[L_LINE_HEIGHT] = (19.2f64 as f32).to_bits();
        self.words[L_FONT_WEIGHT] = 400f32.to_bits();
        self.words[L_TEXT_ALIGN] = 0;
        self.words[L_WHITE_SPACE] = 0;
        self.words[L_TEXT_TRANSFORM] = 0;
        self.words[L_VISIBILITY] = 0;
        self.words[L_POINTER_EVENTS] = 0;
        self.words[L_GRAD_REF] = AUX_NONE;
        self.words[L_BG_IMAGE_RES_ID] = AUX_NONE;
        self.words[L_AUX_SHADOW_REF] = AUX_NONE;
        self.words[L_TRANSFORM_REF] = AUX_NONE;
        self.words[L_FONT_FAMILY_STR_ID] = AUX_NONE;
        self.words[L_FLAGS] = 0;
    }

    pub fn write_u32(&mut self, slot: usize, value: u32) {
        self.words[slot] = value;
    }

    pub fn write_f32(&mut self, slot: usize, value: f64) {
        let f = value as f32;
        self.words[slot] = if f == 0.0 { 0 } else { f.to_bits() };
    }

    pub fn write_i32(&mut self, slot: usize, value: i32) {
        self.words[slot] = value as u32;
    }

    pub fn read_u32(&self, slot: usize) -> u32 {
        self.words[slot]
    }

    pub fn read_f32(&self, slot: usize) -> f32 {
        f32::from_bits(self.words[slot])
    }

    pub fn read_i32(&self, slot: usize) -> i32 {
        self.words[slot] as i32
    }

    pub fn write_color(&mut self, base: usize, c: Color) {
        self.write_f32(base, c.r);
        self.write_f32(base + 1, c.g);
        self.write_f32(base + 2, c.b);
        self.write_f32(base + 3, c.a);
    }
}

// ---------------------------------------------------------------------------
// Declaration collection
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct Decl {
    pub prop: Rc<str>,
    pub value: Rc<str>,
    pub important: bool,
    pub inline: bool,
    pub ua: bool,
    pub specificity: [u32; 3],
    pub order: f64,
    pub index: u32,
}

fn compare_priority(a: &Decl, b: &Decl) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    if a.ua != b.ua {
        return if a.ua { Ordering::Less } else { Ordering::Greater };
    }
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

struct UaRule {
    selector: &'static str,
    decls: &'static [(&'static str, &'static str)],
}

const UA_DEFAULT_RULES: &[UaRule] = &[
    UaRule {
        selector: "span, a, b, strong, em, i, kbd, small, code, label, sub, sup, mark, samp, var, abbr, cite, q, u, s, del, ins, time, dfn, font",
        decls: &[("display", "inline")],
    },
    UaRule {
        selector: "div, p, h1, h2, h3, h4, h5, h6, ul, ol, li, body, html, section, article, header, footer, nav, main, aside, figure, figcaption, blockquote, pre, hr, form, fieldset, legend, dl, dt, dd, address, details, summary",
        decls: &[("display", "block")],
    },
    UaRule {
        selector: "button, input, select, textarea",
        decls: &[("display", "inline-block")],
    },
    UaRule {
        selector: "button",
        decls: &[
            ("box-sizing", "border-box"),
            ("padding-top", "1px"),
            ("padding-right", "6px"),
            ("padding-bottom", "1px"),
            ("padding-left", "6px"),
            ("border-top-width", "2px"),
            ("border-right-width", "2px"),
            ("border-bottom-width", "2px"),
            ("border-left-width", "2px"),
            ("border-top-style", "solid"),
            ("border-right-style", "solid"),
            ("border-bottom-style", "solid"),
            ("border-left-style", "solid"),
        ],
    },
    UaRule { selector: "table", decls: &[("display", "table")] },
    UaRule { selector: "caption", decls: &[("display", "table-caption")] },
    UaRule { selector: "colgroup", decls: &[("display", "table-column-group")] },
    UaRule { selector: "col", decls: &[("display", "table-column")] },
    UaRule { selector: "thead", decls: &[("display", "table-header-group")] },
    UaRule { selector: "tbody", decls: &[("display", "table-row-group")] },
    UaRule { selector: "tfoot", decls: &[("display", "table-footer-group")] },
    UaRule { selector: "tr", decls: &[("display", "table-row")] },
    UaRule { selector: "td, th", decls: &[("display", "table-cell")] },
    UaRule { selector: "b, strong, h1, h2, h3, h4, h5, h6, th", decls: &[("font-weight", "bold")] },
    UaRule { selector: "h1", decls: &[("font-size", "2em"), ("margin", "0.67em 0")] },
    UaRule { selector: "h2", decls: &[("font-size", "1.5em"), ("margin", "0.83em 0")] },
    UaRule { selector: "h3", decls: &[("font-size", "1.17em"), ("margin", "1em 0")] },
    UaRule { selector: "h4", decls: &[("font-size", "1em"), ("margin", "1.33em 0")] },
    UaRule { selector: "h5", decls: &[("font-size", "0.83em"), ("margin", "1.67em 0")] },
    UaRule { selector: "h6", decls: &[("font-size", "0.67em"), ("margin", "2.33em 0")] },
    UaRule { selector: "kbd, code, pre, samp, tt", decls: &[("font-family", "monospace")] },
    UaRule { selector: "em, i", decls: &[("font-style", "italic")] },
    UaRule { selector: "small", decls: &[("font-size", "smaller")] },
    UaRule { selector: "sub, sup", decls: &[("font-size", "smaller"), ("line-height", "normal")] },
    UaRule { selector: "pre", decls: &[("white-space", "pre")] },
    UaRule { selector: "p, dl, pre", decls: &[("margin", "1em 0")] },
    UaRule { selector: "ul, ol", decls: &[("margin", "1em 0"), ("padding", "0 0 0 40px")] },
    UaRule { selector: "blockquote, figure", decls: &[("margin", "1em 40px")] },
    UaRule { selector: "dd", decls: &[("margin-left", "40px")] },
    UaRule { selector: "hr", decls: &[("margin", "0.5em 0")] },
];

fn collect_ua_declarations(tree: &Tree, node_index: u32, out: &mut Vec<Decl>) {
    let node = &tree.nodes[node_index as usize];
    if get_attribute(tree, node_index, "hidden").is_some() {
        out.push(Decl {
            prop: Rc::from("display"),
            value: Rc::from("none"),
            important: false,
            inline: false,
            ua: true,
            specificity: [0, 1, 0],
            order: -999999.0,
            index: 0,
        });
    }
    let tag = node.tag.to_lowercase();
    if tag.is_empty() {
        return;
    }
    for (rule_index, rule) in UA_DEFAULT_RULES.iter().enumerate() {
        let applies = rule
            .selector
            .split(',')
            .map(|t| trim_ws(t).to_lowercase())
            .any(|t| t == tag);
        if !applies {
            continue;
        }
        let order = -1_000_000.0 + rule_index as f64;
        for (j, (prop, value)) in rule.decls.iter().enumerate() {
            out.push(Decl {
                prop: Rc::from(*prop),
                value: Rc::from(*value),
                important: false,
                inline: false,
                ua: true,
                specificity: [0, 0, 1],
                order,
                index: j as u32,
            });
        }
    }
}

fn collect_inline_declarations(tree: &Tree, node_index: u32, out: &mut Vec<Decl>) {
    let node = &tree.nodes[node_index as usize];
    let mut index = 0u32;
    for (raw_prop, raw_value, raw_important) in &node.inline {
        let name = normalize_property_name(raw_prop);
        if name.is_empty() {
            continue;
        }
        let (value, important) = split_important(raw_value, *raw_important);
        if value.is_empty() {
            continue;
        }
        out.push(Decl {
            prop: Rc::from(name),
            value: Rc::from(value),
            important,
            inline: true,
            ua: false,
            specificity: [0, 0, 0],
            order: 0.0,
            index,
        });
        index += 1;
    }
}

enum LonghandsIter<'p> {
    Shorthand(std::vec::IntoIter<&'static str>),
    Single(std::iter::Once<&'p str>),
}

impl<'p> Iterator for LonghandsIter<'p> {
    type Item = &'p str;

    fn next(&mut self) -> Option<&'p str> {
        match self {
            LonghandsIter::Shorthand(it) => it.next(),
            LonghandsIter::Single(it) => it.next(),
        }
    }
}

fn longhands_of(prop: &str) -> LonghandsIter<'_> {
    if is_known_shorthand(prop) {
        LonghandsIter::Shorthand(shorthand_longhands(prop).into_iter())
    } else {
        LonghandsIter::Single(std::iter::once(prop))
    }
}

fn is_css_wide_keyword(lower: &str) -> bool {
    matches!(lower, "inherit" | "initial" | "unset" | "revert" | "revert-layer")
}

fn is_valid_margin_value(text: &str, opts: &FilterOpts) -> bool {
    let t = trim_ws(text);
    if t.is_empty() {
        return false;
    }
    if t.to_lowercase() == "auto" {
        return true;
    }
    if let Some(len) = parse_margin_length(t) {
        if len.unit == LenUnit::None {
            return false;
        }
        if len.unit == LenUnit::Calc {
            let ctx = LengthCtx {
                parent_font_size: opts.length_ctx.parent_font_size,
                root_font_size: opts.length_ctx.root_font_size,
                viewport_w: opts.length_ctx.viewport_w,
                viewport_h: opts.length_ctx.viewport_h,
                percent_base: Some(opts.length_ctx.viewport_w),
                safe_area: opts.length_ctx.safe_area,
            };
            if let Some(res) = evaluate_calc(&len.expression, &ctx) {
                if res.is_length && res.value.is_finite() {
                    return true;
                }
            }
            return false;
        }
        return len.value.is_finite();
    }
    false
}

struct FilterOpts {
    current_color: Color,
    length_ctx: LengthCtx,
}

fn is_valid_mix_blend_mode_value(low: &str) -> bool {
    matches!(
        low,
        "normal"
            | "multiply"
            | "screen"
            | "overlay"
            | "darken"
            | "lighten"
            | "color-dodge"
            | "color-burn"
            | "hard-light"
            | "soft-light"
            | "difference"
            | "exclusion"
            | "hue"
            | "saturation"
            | "color"
            | "luminosity"
    )
}

fn is_valid_isolation_value(low: &str) -> bool {
    matches!(low, "auto" | "isolate")
}

fn is_valid_text_decoration_value(low: &str) -> bool {
    let parts: Vec<&str> = low.split_whitespace().collect();
    if parts.len() == 1 && parts[0] == "none" {
        return true;
    }
    if parts.is_empty() || parts.len() > 2 {
        return false;
    }
    let mut underline = false;
    let mut line_through = false;
    for part in parts {
        match part {
            "underline" if !underline => underline = true,
            "line-through" if !line_through => line_through = true,
            _ => return false,
        }
    }
    underline || line_through
}

/// Extras-only declarations with no slot in the 128-word StyleRecord v2 or
/// the UST1 side tables. The kernel cannot represent them, so a valid
/// non-default effective value fails the row closed with
/// `NODE_ERR_UNSUPPORTED` instead of silently dropping it (M309).
///
/// M369 W3.5 S4b: under schema rev 2 the seven extras-only fields
/// (`mix-blend-mode`, `isolation`, `text-decoration`, `outline*`,
/// percentage `border-radius`, `text-gradient`, `::selection`) are carried
/// by the rev2 words 126/127 payload (`emit::rev2_extras`), so their
/// fail-closed gate is lifted. `background-clip: text` stays outside the rev2
/// payload and keeps failing closed in rev0/rev1/rev2.
///
/// M441: under schema rev 3 the single-keyword `background-clip: text` is
/// carried by word 126 bit 20 (`EXTRAS_BACKGROUND_CLIP_TEXT_BIT`), so its
/// gate is lifted for rev3 only; comma-list forms keep failing closed.
fn extras_only_unsupported(effective: &BTreeMap<String, String>, schema_rev: u32) -> bool {
    if schema_rev < STYLE_SCHEMA_REV_2 {
        if let Some(raw) = effective.get("mix-blend-mode") {
            let low = trim_ws(raw).to_lowercase();
            if !low.is_empty() && low != "normal" {
                return true;
            }
        }
        if let Some(raw) = effective.get("isolation") {
            if trim_ws(raw).to_lowercase() == "isolate" {
                return true;
            }
        }
        if let Some(raw) = effective.get("text-decoration") {
            let low = trim_ws(raw).to_lowercase();
            if !low.is_empty() && low != "none" {
                return true;
            }
        }
        if let Some(raw) = effective.get("outline") {
            let low = trim_ws(raw).to_lowercase();
            if !low.is_empty() && low != "none" {
                return true;
            }
        }
        if let Some(raw) = effective.get("outline-style") {
            let low = trim_ws(raw).to_lowercase();
            if !low.is_empty() && low != "none" && low != "hidden" {
                return true;
            }
        }
        if let Some(raw) = effective.get("outline-width") {
            let low = trim_ws(raw).to_lowercase();
            if !low.is_empty() && low != "0" && low != "0px" && low != "none" {
                return true;
            }
        }
        for prop in [
            "border-top-left-radius",
            "border-top-right-radius",
            "border-bottom-right-radius",
            "border-bottom-left-radius",
        ] {
            if let Some(raw) = effective.get(prop) {
                if raw.contains('%') {
                    return true;
                }
            }
        }
        if let Some(raw) = effective.get("text-gradient") {
            let low = trim_ws(raw).to_lowercase();
            if !low.is_empty() && low != "none" {
                return true;
            }
        }
    }
    if let Some(raw) = effective.get("background-clip") {
        let has_text_part = raw
            .split(',')
            .any(|part| trim_ws(part).eq_ignore_ascii_case("text"));
        if has_text_part {
            if schema_rev < STYLE_SCHEMA_REV_3 {
                return true;
            }
            // Rev3 carries only the single-keyword `text` form (word 126
            // bit 20); list forms stay fail-closed.
            if !trim_ws(raw).eq_ignore_ascii_case("text") {
                return true;
            }
        }
    }
    false
}

/// Rev2 outline width token classification (`thin`/`medium`/`thick` count as
/// a declared width; positive px lengths count; zero/invalid do not).
fn rev2_outline_token_width(token: &str) -> Option<bool> {
    match token {
        "thin" | "medium" | "thick" => Some(true),
        _ => match parse_length(token) {
            Some(len) if len.unit == LenUnit::Px && len.value.is_finite() => Some(len.value > 0.0),
            _ => None,
        },
    }
}

/// Rev2 outline style + width-present markers from the raw effective
/// `outline` / `outline-style` / `outline-width` strings (mirrors JS
/// `rev2OutlineFromRaw`).
fn rev2_outline_markers(effective: &BTreeMap<String, String>) -> (u32, bool) {
    let mut style = 0u32;
    let mut width_present = false;
    if let Some(raw) = effective.get("outline") {
        let low = trim_ws(raw).to_lowercase();
        for tok in low.split_whitespace() {
            if tok == "none" || tok == "hidden" {
                style = 0;
                continue;
            }
            if let Some(code) = crate::rev1::outline_style_code(tok) {
                style = code;
                continue;
            }
            if let Some(width) = rev2_outline_token_width(tok) {
                width_present = width;
            }
        }
    }
    if let Some(raw) = effective.get("outline-style") {
        let low = trim_ws(raw).to_lowercase();
        if !low.is_empty() {
            style = crate::rev1::outline_style_code(&low).unwrap_or(0);
        }
    }
    if let Some(raw) = effective.get("outline-width") {
        let low = trim_ws(raw).to_lowercase();
        if !low.is_empty() {
            width_present = rev2_outline_token_width(&low) == Some(true);
        }
    }
    if style > OUTLINE_STYLE_MAX {
        style = 0;
    }
    (style, width_present)
}

/// Pack the rev2 words 126/127 payload from the effective map (mirrors JS
/// `packStyleRecordV2Rev2Extras`). Returns `ExtrasRev2` with `text_gradient`
/// parsed (its row ref is assigned by the emitter during interning). Under
/// schema rev 3 the single-keyword `background-clip: text` sets word 126
/// bit 20 (`EXTRAS_BACKGROUND_CLIP_TEXT_BIT`, M441).
fn pack_extras_rev2(
    effective: &BTreeMap<String, String>,
    current_color: Color,
    schema_rev: u32,
) -> ExtrasRev2 {
    let mut flags = 0u32;
    if let Some(raw) = effective.get("mix-blend-mode") {
        let low = trim_ws(raw).to_lowercase();
        if let Some(code) = crate::rev1::mix_blend_mode_code(&low) {
            flags |= (code & EXTRAS_MIX_BLEND_MASK) << EXTRAS_MIX_BLEND_SHIFT;
        }
    }
    if let Some(raw) = effective.get("isolation") {
        let low = trim_ws(raw).to_lowercase();
        let code = crate::rev1::isolation_code(&low);
        flags |= (code & EXTRAS_ISOLATION_MASK) << EXTRAS_ISOLATION_SHIFT;
    }
    if let Some(raw) = effective.get("text-decoration") {
        let low = trim_ws(raw).to_lowercase();
        let bits = crate::rev1::text_decoration_bits(&low);
        flags |= (bits & EXTRAS_TEXT_DECORATION_MASK) << EXTRAS_TEXT_DECORATION_SHIFT;
    }
    let mut radius_percent = 0u32;
    for (bit, prop) in [
        (RADIUS_PERCENT_TOP_LEFT, "border-top-left-radius"),
        (RADIUS_PERCENT_TOP_RIGHT, "border-top-right-radius"),
        (RADIUS_PERCENT_BOTTOM_RIGHT, "border-bottom-right-radius"),
        (RADIUS_PERCENT_BOTTOM_LEFT, "border-bottom-left-radius"),
    ] {
        if let Some(raw) = effective.get(prop) {
            if raw.contains('%') {
                radius_percent |= bit;
            }
        }
    }
    flags |= (radius_percent & EXTRAS_RADIUS_PERCENT_MASK) << EXTRAS_RADIUS_PERCENT_SHIFT;
    let (outline_style, outline_width_present) = rev2_outline_markers(effective);
    flags |= (outline_style & EXTRAS_OUTLINE_STYLE_MASK) << EXTRAS_OUTLINE_STYLE_SHIFT;
    if outline_width_present {
        flags |= EXTRAS_OUTLINE_WIDTH_PRESENT_BIT;
    }
    let mut text_gradient = None;
    if let Some(raw) = effective.get("text-gradient") {
        let low = trim_ws(raw).to_lowercase();
        if !low.is_empty() && low != "none" {
            if let Some(parsed) = values::parse_gradient(raw, Some(current_color)) {
                if !parsed.stops.is_empty() {
                    text_gradient = Some(parsed);
                }
            }
        }
    }
    if text_gradient.is_some() {
        flags |= EXTRAS_TEXT_GRADIENT_BIT;
    }
    if schema_rev >= STYLE_SCHEMA_REV_3 {
        if let Some(raw) = effective.get("background-clip") {
            if trim_ws(raw).eq_ignore_ascii_case("text") {
                flags |= EXTRAS_BACKGROUND_CLIP_TEXT_BIT;
            }
        }
    }
    ExtrasRev2 {
        flags,
        text_gradient_ref: 0,
        text_gradient,
    }
}

fn is_valid_side_value(prop: &str, text: &str, opts: &FilterOpts) -> bool {
    let t = trim_ws(text);
    if t.is_empty() {
        return false;
    }
    let low = t.to_lowercase();
    match prop {
        "mix-blend-mode" => is_valid_mix_blend_mode_value(&low),
        "isolation" => is_valid_isolation_value(&low),
        "text-decoration" => is_valid_text_decoration_value(&low),
        "table-layout" => parse_table_layout(t).is_some(),
        "border-collapse" => parse_border_collapse(t).is_some(),
        "border-spacing" => parse_border_spacing(t, &opts.length_ctx).is_some(),
        "caption-side" => parse_caption_side(t).is_some(),
        "empty-cells" => parse_empty_cells(t).is_some(),
        "column-gap" | "row-gap" => {
            if low == "normal" {
                return true;
            }
            let len = match parse_length(t) {
                Some(l) => l,
                None => return false,
            };
            if len.unit == LenUnit::Auto || len.unit == LenUnit::None {
                return false;
            }
            if len.unit == LenUnit::Calc {
                let ctx = LengthCtx {
                    parent_font_size: opts.length_ctx.parent_font_size,
                    root_font_size: opts.length_ctx.root_font_size,
                    viewport_w: opts.length_ctx.viewport_w,
                    viewport_h: opts.length_ctx.viewport_h,
                    percent_base: Some(if prop == "row-gap" {
                        opts.length_ctx.viewport_h
                    } else {
                        opts.length_ctx.viewport_w
                    }),
                    safe_area: opts.length_ctx.safe_area,
                };
                return match evaluate_calc(&len.expression, &ctx) {
                    Some(res) => res.is_length && res.value.is_finite() && res.value >= 0.0,
                    None => false,
                };
            }
            len.value >= 0.0
        }
        "justify-items" | "align-items" | "align-self" | "justify-self" => {
            parse_alignment_keyword(prop, t).is_some()
        }
        "grid-template-columns" | "grid-template-rows" => {
            crate::grid::parse_grid_track_list(t, false).is_some()
        }
        "grid-auto-rows" | "grid-auto-columns" => {
            crate::grid::parse_grid_track_list(t, true).is_some()
        }
        "grid-column-start" | "grid-column-end" | "grid-row-start" | "grid-row-end" => {
            crate::grid::normalize_grid_line(t).is_some()
        }
        "grid-auto-flow" => crate::grid::parse_grid_auto_flow(t).is_some(),
        "object-fit" => matches!(low.as_str(), "fill" | "contain" | "cover" | "none" | "scale-down"),
        "object-position" => values::parse_object_position(t).is_some(),
        "clip-path" => low == "none" || { #[cfg(feature = "clip-geometry-box")] { crate::values::parse_clip_path_with_box(t).is_some() } #[cfg(not(feature = "clip-geometry-box"))] { parse_clip_path(t).is_some() } },
        "filter" | "backdrop-filter" => parse_filter_list(t, opts.current_color, &opts.length_ctx).is_some(),
        "background-clip" => matches!(low.as_str(), "border-box" | "padding-box" | "content-box" | "text"),
        "text-fill-color" => low == "currentcolor" || parse_color(t, Some(opts.current_color)).is_some(),
        "font-variant-numeric" => parse_font_variant_numeric(t).is_some(),
        "font-style" => parse_font_style(t).is_some(),
        "white-space" => matches!(low.as_str(), "normal" | "nowrap" | "pre" | "pre-wrap" | "pre-line" | "break-spaces"),
        "word-break" => matches!(low.as_str(), "normal" | "break-all" | "keep-all" | "break-word"),
        "overflow-wrap" => matches!(low.as_str(), "normal" | "break-word" | "anywhere"),
        "box-shadow" | "text-shadow" => {
            if low == "none" {
                return true;
            }
            parse_shadow_list(t, Some(opts.current_color), &opts.length_ctx).is_some()
        }
        "transform-origin" => parse_transform_origin(t).is_some(),
        "margin-top" | "margin-right" | "margin-bottom" | "margin-left" => is_valid_margin_value(t, opts),
        "text-stroke-width" => {
            let len = match parse_length(t) {
                Some(l) => l,
                None => return false,
            };
            if matches!(len.unit, LenUnit::Auto | LenUnit::None | LenUnit::Percent) {
                return false;
            }
            if len.unit == LenUnit::Calc {
                let ctx = LengthCtx {
                    parent_font_size: opts.length_ctx.parent_font_size,
                    root_font_size: opts.length_ctx.root_font_size,
                    viewport_w: opts.length_ctx.viewport_w,
                    viewport_h: opts.length_ctx.viewport_h,
                    percent_base: Some(opts.length_ctx.viewport_w),
                    safe_area: opts.length_ctx.safe_area,
                };
                return match evaluate_calc(&len.expression, &ctx) {
                    Some(res) => res.is_length && res.value.is_finite() && res.value >= 0.0,
                    None => false,
                };
            }
            len.value.is_finite() && len.value >= 0.0
        }
        "text-stroke-color" => {
            low == "currentcolor" || parse_color(t, Some(opts.current_color)).is_some()
        }
        prop if values::ANIMATION_LONGHAND_PROPS.contains(&prop) => {
            values::is_valid_animation_longhand(prop, t)
        }
        prop if values::TRANSITION_LONGHAND_PROPS.contains(&prop) => {
            values::is_valid_transition_longhand(prop, t)
        }
        "flex-basis" => {
            let parsed = match parse_flex_basis(t) {
                Some(p) => p,
                None => return false,
            };
            if let FlexBasis::Calc { expression } = parsed {
                let ctx = LengthCtx {
                    parent_font_size: opts.length_ctx.parent_font_size,
                    root_font_size: opts.length_ctx.root_font_size,
                    viewport_w: opts.length_ctx.viewport_w,
                    viewport_h: opts.length_ctx.viewport_h,
                    percent_base: Some(opts.length_ctx.viewport_w),
                    safe_area: opts.length_ctx.safe_area,
                };
                return match evaluate_calc(&expression, &ctx) {
                    Some(res) => res.is_length && res.value.is_finite() && res.value >= 0.0,
                    None => false,
                };
            }
            true
        }
        "content" => parse_css_content(t).is_some(),
        "counter-reset" | "counter-set" | "counter-increment" => {
            parse_counter_list(t, prop).is_some()
        }
        _ => true,
    }
}

fn is_valid_side_shorthand(prop: &str, value: &str, opts: &FilterOpts) -> bool {
    match prop {
        "margin" => {
            if let Some(expanded) = expand_shorthand(prop, value, None) {
                for lp in MARGIN_LONGHANDS {
                    let v = expanded
                        .iter()
                        .find(|(k, _)| k == lp)
                        .map(|(_, v)| v.as_str())
                        .unwrap_or("");
                    if !is_valid_side_value(lp, v, opts) {
                        return false;
                    }
                }
                true
            } else {
                false
            }
        }
        "flex" => {
            if let Some(expanded) = expand_shorthand(prop, value, None) {
                let basis = expanded
                    .iter()
                    .find(|(k, _)| k == "flex-basis")
                    .map(|(_, v)| v.as_str())
                    .unwrap_or("");
                is_valid_side_value("flex-basis", basis, opts)
            } else {
                false
            }
        }
        "text-stroke" => {
            if let Some(expanded) = expand_shorthand(prop, value, None) {
                let w = expanded
                    .iter()
                    .find(|(k, _)| k == "text-stroke-width")
                    .map(|(_, v)| v.as_str())
                    .unwrap_or("");
                let c = expanded
                    .iter()
                    .find(|(k, _)| k == "text-stroke-color")
                    .map(|(_, v)| v.as_str())
                    .unwrap_or("");
                is_valid_side_value("text-stroke-width", w, opts)
                    && is_valid_side_value("text-stroke-color", c, opts)
            } else {
                false
            }
        }
        "animation" => values::parse_animation_shorthand(value).is_some(),
        "transition" => values::parse_transition_shorthand(value).is_some(),
        "grid-column" | "grid-row" | "grid-area" | "grid-template" => {
            expand_shorthand(prop, value, None).is_some()
        }
        "place-items" | "place-self" => expand_shorthand(prop, value, None).is_some(),
        "gap" | "grid-gap" => {
            if let Some(expanded) = expand_shorthand(prop, value, None) {
                let r = expanded
                    .iter()
                    .find(|(k, _)| k == "row-gap")
                    .map(|(_, v)| v.as_str())
                    .unwrap_or("");
                let c = expanded
                    .iter()
                    .find(|(k, _)| k == "column-gap")
                    .map(|(_, v)| v.as_str())
                    .unwrap_or("");
                is_valid_side_value("row-gap", r, opts) && is_valid_side_value("column-gap", c, opts)
            } else {
                false
            }
        }
        _ => true,
    }
}

/// Filter one declaration list exactly like `filterSideTableDecls`.
fn filter_side_table_decls<'a>(
    candidates: &'a [&'a Decl],
    lookup: &dyn Fn(&str) -> Option<String>,
    opts: &FilterOpts,
    accept_all_normal: bool,
) -> Vec<&'a Decl> {
    let mut sorted: Vec<&Decl> = candidates.to_vec();
    sorted.sort_by(|a, b| compare_priority(a, b));
    let mut accepted: Vec<&Decl> = Vec::new();
    for d in sorted {
        let prop = d.prop.as_ref();
        if prop.starts_with("--") {
            accepted.retain(|x| x.prop != d.prop);
            accepted.push(d);
            continue;
        }
        if prop == "color" {
            let value = match resolve_vars(&d.value, lookup) {
                Some(v) => v,
                None => continue,
            };
            let value = trim_ws(&value).to_string();
            if value.is_empty() {
                continue;
            }
            let lower = value.to_lowercase();
            if is_css_wide_keyword(&lower) {
                accepted.retain(|x| x.prop != d.prop);
            accepted.push(d);
                continue;
            }
            if parse_color(&value, Some(opts.current_color)).is_some() {
                accepted.retain(|x| x.prop != d.prop);
            accepted.push(d);
            }
            continue;
        }
        if !is_side_table_cascade_prop(prop) {
            if accept_all_normal {
                accepted.retain(|x| x.prop != d.prop);
            accepted.push(d);
            } else {
                accepted.retain(|x| x.prop != d.prop);
            accepted.push(d);
            }
            continue;
        }
        let value = match resolve_vars(&d.value, lookup) {
            Some(v) => v,
            None => continue,
        };
        let value = trim_ws(&value).to_string();
        if value.is_empty() {
            continue;
        }
        let lower = value.to_lowercase();
        if is_css_wide_keyword(&lower) {
            accepted.retain(|x| x.prop != d.prop);
            accepted.push(d);
            continue;
        }
        if is_known_shorthand(prop) {
            if is_valid_side_shorthand(prop, &value, opts) {
                accepted.retain(|x| x.prop != d.prop);
            accepted.push(d);
            }
            continue;
        }
        if is_valid_side_value(prop, &value, opts) {
            accepted.retain(|x| x.prop != d.prop);
            accepted.push(d);
        }
    }
    accepted
}

fn set_decl<'a>(list: &mut Vec<&'a Decl>, d: &'a Decl) {
    if let Some(existing) = list.iter_mut().find(|x| x.prop == d.prop) {
        *existing = d;
    } else {
        list.push(d);
    }
}

struct LonghandMap {
    longhands: HashMap<String, String>,
    reset_longhands: HashSet<String>,
}

fn build_longhand_map(
    sorted_winners: &[&Decl],
    lookup: &dyn Fn(&str) -> Option<String>,
) -> LonghandMap {
    let mut longhands: HashMap<String, String> = HashMap::new();
    let mut reset_longhands: HashSet<String> = HashSet::new();
    for &d in sorted_winners {
        let value = match resolve_vars(&d.value, lookup) {
            Some(v) => v,
            None => continue,
        };
        let value = trim_ws(&value).to_string();
        if value.is_empty() {
            continue;
        }
        let mut lower = value.to_lowercase();
        if matches!(lower.as_str(), "unset" | "revert" | "revert-layer") {
            lower = if is_inherited_prop(&d.prop) {
                "inherit".to_string()
            } else {
                "initial".to_string()
            };
        }
        if lower == "initial" {
            for lp in longhands_of(&d.prop) {
                reset_longhands.insert(lp.to_string());
                if is_inherited_prop(lp) {
                    longhands.insert(lp.to_string(), "initial".to_string());
                } else {
                    longhands.remove(lp);
                }
            }
            continue;
        }
        if lower == "inherit" {
            for lp in longhands_of(&d.prop) {
                longhands.insert(lp.to_string(), "inherit".to_string());
            }
            continue;
        }
        if is_known_shorthand(&d.prop) {
            if let Some(expanded) = expand_shorthand(&d.prop, &value, None) {
                for (lp, v) in expanded {
                    longhands.insert(lp, v);
                }
            }
            continue;
        }
        longhands.insert(d.prop.to_string(), value);
    }
    LonghandMap {
        longhands,
        reset_longhands,
    }
}

fn first_defined<'a>(effective: &'a BTreeMap<String, String>, props: &[&str]) -> Option<&'a String> {
    for p in props {
        if let Some(v) = effective.get(*p) {
            return Some(v);
        }
    }
    None
}

fn percent_decomp(expression: &str, ctx: LengthCtx) -> Option<(f64, f64)> {
    if expression.to_lowercase().contains("env(") {
        return None;
    }
    let lower = expression.to_lowercase();
    if lower.contains("min(") || lower.contains("max(") || lower.contains("clamp(") {
        return None;
    }
    let eval_at = |base: f64| -> Option<f64> {
        let c = LengthCtx {
            parent_font_size: ctx.parent_font_size,
            root_font_size: ctx.root_font_size,
            viewport_w: ctx.viewport_w,
            viewport_h: ctx.viewport_h,
            percent_base: Some(base),
            safe_area: ctx.safe_area,
        };
        let res = evaluate_calc(expression, &c)?;
        if res.is_length && res.value.is_finite() {
            Some(res.value)
        } else {
            None
        }
    };
    let v0 = eval_at(0.0)?;
    let v100 = eval_at(100.0)?;
    let v200 = eval_at(200.0)?;
    let pct = v100 - v0;
    if (v200 - (v0 + 2.0 * pct)).abs() > 1e-6 {
        return None;
    }
    Some((pct, v0))
}

fn classify_flex_basis(
    flex_basis: &Option<FlexBasis>,
    font_size: f64,
    root_font_size: f64,
    viewport_w: f64,
    viewport_h: f64,
    safe_area: [f64; 4],
) -> Result<FlexClass, NodeError> {
    let fb = match flex_basis {
        None => return Ok(FlexClass::unset()),
        Some(fb) => fb,
    };
    match fb {
        FlexBasis::Auto => Ok(FlexClass {
            record: FlexRecord::Auto,
            kind: 0,
            value: 0.0,
            px_term: 0.0,
        }),
        FlexBasis::Content => Ok(FlexClass {
            record: FlexRecord::None,
            kind: 1,
            value: 0.0,
            px_term: 0.0,
        }),
        FlexBasis::Length { value, unit } => match unit {
            LenUnit::Px => Ok(FlexClass {
                record: FlexRecord::Number(*value),
                kind: 0,
                value: 0.0,
                px_term: 0.0,
            }),
            LenUnit::Percent => Ok(FlexClass {
                record: FlexRecord::Length {
                    value: *value,
                    unit: U2_PERCENT,
                },
                kind: 0,
                value: 0.0,
                px_term: 0.0,
            }),
            LenUnit::Em => Ok(FlexClass {
                record: FlexRecord::Length { value: *value, unit: U2_EM },
                kind: 0,
                value: 0.0,
                px_term: 0.0,
            }),
            LenUnit::Rem => Ok(FlexClass {
                record: FlexRecord::Length { value: *value, unit: U2_REM },
                kind: 0,
                value: 0.0,
                px_term: 0.0,
            }),
            LenUnit::Vw => Ok(FlexClass {
                record: FlexRecord::Length { value: *value, unit: U2_VW },
                kind: 0,
                value: 0.0,
                px_term: 0.0,
            }),
            LenUnit::Vh => Ok(FlexClass {
                record: FlexRecord::Length { value: *value, unit: U2_VH },
                kind: 0,
                value: 0.0,
                px_term: 0.0,
            }),
            LenUnit::Ch => Ok(FlexClass {
                record: FlexRecord::None,
                kind: 2,
                value: *value,
                px_term: 0.0,
            }),
            _ => Err(NodeError::non_representable()),
        },
        FlexBasis::Calc { expression } => {
            let ctx = LengthCtx::new(font_size, root_font_size, viewport_w, viewport_h)
                .with_percent_base(viewport_w)
                .with_safe_area(safe_area);
            if expression.contains('%') {
                let (pct, px) = match percent_decomp(expression, ctx) {
                    Some(v) => v,
                    None => return Err(NodeError::non_representable()),
                };
                if pct != 0.0 && px != 0.0 {
                    return Ok(FlexClass {
                        record: FlexRecord::None,
                        kind: 3,
                        value: pct,
                        px_term: px,
                    });
                }
                if pct != 0.0 {
                    return Ok(FlexClass {
                        record: FlexRecord::Length {
                            value: pct,
                            unit: U2_PERCENT,
                        },
                        kind: 0,
                        value: 0.0,
                        px_term: 0.0,
                    });
                }
                return Ok(FlexClass {
                    record: FlexRecord::Number(px),
                    kind: 0,
                    value: 0.0,
                    px_term: 0.0,
                });
            }
            let res = match evaluate_calc(expression, &ctx) {
                Some(res) if res.is_length && res.value.is_finite() => res,
                _ => return Err(NodeError::non_representable()),
            };
            Ok(FlexClass {
                record: FlexRecord::Number(res.value),
                kind: 0,
                value: 0.0,
                px_term: 0.0,
            })
        }
    }
}

struct InheritedEnumSlot {
    prop: &'static str,
    slot: usize,
    map: &'static [(&'static str, u32)],
    fallback: u32,
}

const TEXT_ALIGN_MAP: &[(&str, u32)] = &[
    ("left", 0),
    ("center", 1),
    ("right", 2),
    ("justify", 3),
    ("start", 4),
    ("end", 5),
];
const WHITE_SPACE_LEGACY_MAP: &[(&str, u32)] = &[
    ("normal", 0),
    ("nowrap", 1),
    ("pre", 2),
    ("pre-wrap", 3),
    ("pre-line", 4),
];
const TEXT_TRANSFORM_MAP: &[(&str, u32)] = &[
    ("none", 0),
    ("uppercase", 1),
    ("lowercase", 2),
    ("capitalize", 3),
];
const VISIBILITY_MAP: &[(&str, u32)] = &[("visible", 0), ("hidden", 1), ("collapse", 2)];
const POINTER_EVENTS_MAP: &[(&str, u32)] = &[("auto", 0), ("none", 1)];

const INHERITED_ENUM_SLOTS: &[InheritedEnumSlot] = &[
    InheritedEnumSlot { prop: "text-align", slot: L_TEXT_ALIGN, map: TEXT_ALIGN_MAP, fallback: 0 },
    InheritedEnumSlot { prop: "white-space", slot: L_WHITE_SPACE, map: WHITE_SPACE_LEGACY_MAP, fallback: 0 },
    InheritedEnumSlot { prop: "text-transform", slot: L_TEXT_TRANSFORM, map: TEXT_TRANSFORM_MAP, fallback: 0 },
    InheritedEnumSlot { prop: "visibility", slot: L_VISIBILITY, map: VISIBILITY_MAP, fallback: 0 },
    InheritedEnumSlot { prop: "pointer-events", slot: L_POINTER_EVENTS, map: POINTER_EVENTS_MAP, fallback: 0 },
];

const DISPLAY_MAP: &[(&str, u32)] = &[
    ("none", 0),
    ("block", 1),
    ("inline", 2),
    ("inline-block", 3),
    ("flex", 4),
    ("inline-flex", 5),
    ("grid", 6),
    ("inline-grid", 7),
    ("contents", 8),
    ("table", 9),
    ("inline-table", 10),
    ("table-row-group", 11),
    ("table-header-group", 12),
    ("table-footer-group", 13),
    ("table-row", 14),
    ("table-cell", 15),
    ("table-column-group", 16),
    ("table-column", 17),
    ("table-caption", 18),
];
const POSITION_MAP: &[(&str, u32)] = &[
    ("static", 0),
    ("relative", 1),
    ("absolute", 2),
    ("fixed", 3),
    ("sticky", 4),
];
const BOX_SIZING_MAP: &[(&str, u32)] = &[("content-box", 0), ("border-box", 1)];
const OVERFLOW_MAP: &[(&str, u32)] = &[
    ("visible", 0),
    ("hidden", 1),
    ("scroll", 2),
    ("auto", 3),
    ("clip", 4),
];
const FLEX_DIRECTION_MAP: &[(&str, u32)] = &[
    ("row", 0),
    ("row-reverse", 1),
    ("column", 2),
    ("column-reverse", 3),
];
const FLEX_WRAP_MAP: &[(&str, u32)] = &[("nowrap", 0), ("wrap", 1), ("wrap-reverse", 2)];
const ALIGN_ITEMS_MAP: &[(&str, u32)] = &[
    ("stretch", 0),
    ("flex-start", 1),
    ("flex-end", 2),
    ("center", 3),
    ("baseline", 4),
    ("start", 5),
    ("end", 6),
    ("normal", 7),
];
const JUSTIFY_MAP: &[(&str, u32)] = &[
    ("flex-start", 0),
    ("start", 0),
    ("center", 1),
    ("flex-end", 2),
    ("end", 2),
    ("space-between", 3),
    ("space-around", 4),
    ("space-evenly", 5),
    ("normal", 6),
];
const BORDER_WIDTH_KEYWORDS: &[(&str, f64)] = &[("thin", 1.0), ("medium", 3.0), ("thick", 5.0)];

fn lookup_u32(map: &[(&str, u32)], key: &str) -> Option<u32> {
    map.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

fn write_unit_slot(rec: &mut LegacyRecord, slot: usize, unit: u32, value: f64) {
    rec.write_u32(slot, unit);
    rec.write_f32(slot + 1, value);
}

fn resolve_font_size_first(
    own: Option<&String>,
    parent_font_size: f64,
    root_font_size: f64,
    default_font_size: f64,
    viewport_w: f64,
    viewport_h: f64,
    safe_area: [f64; 4],
) -> f64 {
    if let Some(value) = own {
        let lv = value.to_lowercase();
        if lv == "initial" {
            return default_font_size;
        }
        if lv != "inherit" {
            if let Some(v) = resolve_font_size(value, parent_font_size, root_font_size, viewport_w, viewport_h, safe_area) {
                return v;
            }
        }
    }
    parent_font_size
}

fn normalize_white_space_keyword(raw: Option<&String>, fallback: &str) -> String {
    if let Some(v) = raw {
        let low = trim_ws(v).to_lowercase();
        if matches!(low.as_str(), "normal" | "nowrap" | "pre" | "pre-wrap" | "pre-line" | "break-spaces") {
            return low;
        }
    }
    fallback.to_string()
}

fn normalize_simple_keyword(raw: Option<&String>, allowed: &[&str], fallback: &str) -> String {
    if let Some(v) = raw {
        let low = trim_ws(v).to_lowercase();
        if allowed.contains(&low.as_str()) {
            return low;
        }
    }
    fallback.to_string()
}

fn white_space_by_enum(code: u32) -> &'static str {
    match code {
        0 => "normal",
        1 => "nowrap",
        2 => "pre",
        3 => "pre-wrap",
        4 => "pre-line",
        _ => "normal",
    }
}

pub struct ResolveOutput {
    pub records: Vec<[u32; 128]>,
    pub errors: Vec<u32>,
    pub side_tables: SideTables,
    pub resolved_nodes: u32,
    /// Per-node ContentInfo rows (aligned with `records`); only built under
    /// the default-off `content-info` feature (M252).
    #[cfg(feature = "content-info")]
    pub content_rows: Vec<Option<crate::content::ContentInfo>>,
    #[cfg(feature = "computed-extras")]
    pub computed_extra_rows: Vec<crate::computed_extras::ComputedExtraRow>,
    #[cfg(feature = "computed-extras")]
    pub custom_prop_rows: Vec<(u32, BTreeMap<String, String>)>,
}

/// Per-node matched `(rule_index, specificity)` lists from the main
/// cascade pass, aligned with `tree.nodes`. Non-element/non-pseudo nodes have
/// an empty entry.
pub type CascadeMatches = Vec<Vec<(u32, crate::apr1::Spec)>>;

/// Tree header identity (viewport/default font/flags/safe area/media/global
/// pseudo-state bits/node count) compared word-for-word before a dirty-subset
/// resolve may reuse cached entries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HeaderKey {
    viewport_w: u64,
    viewport_h: u64,
    default_font_size: u64,
    flags: u32,
    safe_area: [u64; 4],
    media: [u64; 7],
    global_pseudo_state_bits: u32,
    node_count: usize,
}

fn media_code_pointer(v: Option<crate::tree::MediaPointer>) -> u64 {
    use crate::tree::MediaPointer;
    match v {
        None => 0,
        Some(MediaPointer::Fine) => 1,
        Some(MediaPointer::Coarse) => 2,
        Some(MediaPointer::NoPointer) => 3,
    }
}

fn media_code_hover(v: Option<crate::tree::MediaHover>) -> u64 {
    use crate::tree::MediaHover;
    match v {
        None => 0,
        Some(MediaHover::Hover) => 1,
        Some(MediaHover::NoHover) => 2,
    }
}

pub fn header_key(tree: &Tree) -> HeaderKey {
    HeaderKey {
        viewport_w: tree.viewport_w.to_bits(),
        viewport_h: tree.viewport_h.to_bits(),
        default_font_size: tree.default_font_size.to_bits(),
        flags: (if tree.ua_defaults { 1 } else { 0 }) | (tree.schema_rev << 1),
        safe_area: [
            tree.safe_area[0].to_bits(),
            tree.safe_area[1].to_bits(),
            tree.safe_area[2].to_bits(),
            tree.safe_area[3].to_bits(),
        ],
        media: [
            media_code_pointer(tree.media.pointer),
            media_code_hover(tree.media.hover),
            media_code_pointer(tree.media.any_pointer),
            media_code_hover(tree.media.any_hover),
            if tree.media.prefers_reduced_motion { 1 } else { 0 },
            tree.media.aspect_ratio.map(|v| v.to_bits()).unwrap_or(0),
            0,
        ],
        global_pseudo_state_bits: tree.global_pseudo_state_bits,
        node_count: tree.nodes.len(),
    }
}

fn fnv_u32(mut h: u64, v: u32) -> u64 {
    for b in v.to_le_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn fnv_str(mut h: u64, s: &str) -> u64 {
    h = fnv_u32(h, s.len() as u32);
    for &b in s.as_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Cheap O(N) input fingerprint of every AST1 node row (parent link, kind,
/// flags, pseudo-state bits, tag, id, class list, attributes, inline style,
/// pseudo name). Any byte-level semantic change to a node's cascade input
/// changes its fingerprint, so the Rust side independently detects input
/// changes even when the JS dirty hint misses them.
pub fn node_fingerprints(tree: &Tree) -> Vec<u64> {
    let mut out = Vec::with_capacity(tree.nodes.len());
    write_node_fingerprints(tree, &mut out);
    out
}

pub(crate) fn write_node_fingerprints(tree: &Tree, out: &mut Vec<u64>) {
    out.clear();
    out.reserve(tree.nodes.len());
    out.extend(tree.nodes.iter().map(|n| {
            let mut h = 0xcbf29ce484222325u64;
            h = fnv_u32(h, n.parent.map(|p| p.wrapping_add(1)).unwrap_or(0));
            h = fnv_u32(h, n.kind as u32);
            h = fnv_u32(h, n.flags);
            h = fnv_u32(h, n.pseudo_bits);
            h = fnv_str(h, &n.tag);
            h = fnv_str(h, &n.id);
            h = fnv_str(h, &n.class_raw);
            h = fnv_u32(h, n.classes.len() as u32);
            for c in &n.classes {
                h = fnv_str(h, c);
            }
            h = fnv_u32(h, n.attrs.len() as u32);
            for (k, v) in &n.attrs {
                h = fnv_str(h, k);
                h = fnv_str(h, v);
            }
            h = fnv_u32(h, n.inline.len() as u32);
            for (p, v, imp) in &n.inline {
                h = fnv_str(h, p);
                h = fnv_str(h, v);
                h = fnv_u32(h, *imp as u32);
            }
            h = fnv_str(h, n.pseudo.as_deref().unwrap_or(""));
            h
    }))
}

/// Conservative rule-table dependency flags: any of these makes a node's
/// match result depend on sibling/descendant structure outside the node's own
/// ancestor chain, so the dirty-subset resolver falls back to the full path.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RuleDependencyFlags {
    pub sibling_combinator: bool,
    pub has_pseudo: bool,
    pub structural_pseudo: bool,
}

impl RuleDependencyFlags {
    pub fn any(self) -> bool {
        self.sibling_combinator || self.has_pseudo || self.structural_pseudo
    }
}

pub fn rule_dependency_flags(table: &RuleTable) -> RuleDependencyFlags {
    use crate::apr1::{PseudoKind, Simple};
    let mut flags = RuleDependencyFlags::default();
    for c in &table.complexes {
        for &comb in &c.combinators {
            if comb == 2 || comb == 3 {
                flags.sibling_combinator = true;
            }
        }
    }
    for s in &table.simples {
        if let Simple::Pseudo { name, kind, .. } = s {
            match kind {
                PseudoKind::Has(_) => flags.has_pseudo = true,
                PseudoKind::Nth { .. } => flags.structural_pseudo = true,
                PseudoKind::Simple => {
                    let name_str = table.string_lossy(*name);
                    if matches!(
                        name_str.as_str(),
                        "first-child"
                            | "last-child"
                            | "only-child"
                            | "first-of-type"
                            | "last-of-type"
                            | "only-of-type"
                            | "empty"
                            | "root"
                    ) {
                        flags.structural_pseudo = true;
                    }
                }
                PseudoKind::Selectors(_) => {}
            }
        }
    }
    flags
}

/// Atomic non-inherited properties that are safe to edit inline on a node
/// without invalidating descendants' computed styles, selector matches, or
/// custom properties. Anything outside this narrow whitelist — custom
/// properties (`--*`), `all`, shorthands like `font`/`border` that expand to
/// inherited longhands, inherited properties, or CSS-wide keywords — keeps
/// conservative downward propagation. Note: `visibility` is inherited and is
/// deliberately NOT in this list.
fn is_non_inherit_safe_prop(prop: &str) -> bool {
    matches!(
        prop,
        "margin"
            | "margin-top"
            | "margin-right"
            | "margin-bottom"
            | "margin-left"
            | "width"
            | "height"
            | "min-width"
            | "max-width"
            | "min-height"
            | "max-height"
            | "padding"
            | "padding-top"
            | "padding-right"
            | "padding-bottom"
            | "padding-left"
            | "opacity"
            | "left"
            | "top"
            | "right"
            | "bottom"
            | "z-index"
            | "background-color"
            | "border-top-width"
            | "border-right-width"
            | "border-bottom-width"
            | "border-left-width"
    )
}

/// Conservative rule-table query: only `[style]` (or namespaced `|style`)
/// attribute selectors read the style attribute string directly rather than
/// ordinary `attrs` (which `stable_parent_fingerprints` already hashes).
pub(crate) fn rule_table_has_attr_selector(table: &RuleTable) -> bool {
    table.simples.iter().any(|s| match s {
        crate::apr1::Simple::Attr { name, .. } => {
            let n = table.string_lossy(*name).to_ascii_lowercase();
            n == "style" || n.ends_with("|style")
        }
        _ => false,
    })
}

fn value_is_exact_inherit(v: &str) -> bool {
    trim_ws(v).eq_ignore_ascii_case("inherit")
}

fn has_standalone_inherit_word(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = bytes[i];
        if let Some(q) = quote {
            if ch == b'\\' {
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == b'"' || ch == b'\'' {
            quote = Some(ch);
            i += 1;
            continue;
        }
        if i + 7 <= bytes.len() && text[i..i + 7].eq_ignore_ascii_case("inherit") {
            let prev_ok = i == 0
                || matches!(bytes[i - 1], b' ' | b'\t' | b'\n' | b'\r' | b'\x0c' | b'(' | b',');
            let next = bytes.get(i + 7).copied();
            let next_ok = next
                .map(|c| matches!(c, b' ' | b'\t' | b'\n' | b'\r' | b'\x0c' | b')' | b',' | b'!'))
                .unwrap_or(true);
            if prev_ok && next_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn var_fallback_can_yield_inherit(val: &str) -> bool {
    let mut search_from = 0usize;
    while let Some(rel) = val[search_from..].find("var(") {
        let open_end = search_from + rel + 4;
        let Some(close) = crate::values::find_var_end(val, open_end) else {
            return has_standalone_inherit_word(&val[open_end..]);
        };
        let inner = &val[open_end..close];
        let bytes = inner.as_bytes();
        let mut depth: i32 = 0;
        let mut quote: Option<u8> = None;
        let mut first_comma: Option<usize> = None;
        let mut last_comma: Option<usize> = None;
        let mut k = 0usize;
        while k < bytes.len() {
            let ch = bytes[k];
            if let Some(q) = quote {
                if ch == b'\\' {
                    k += 2;
                    continue;
                }
                if ch == q {
                    quote = None;
                }
                k += 1;
                continue;
            }
            if ch == b'"' || ch == b'\'' {
                quote = Some(ch);
            } else if ch == b'(' {
                depth += 1;
            } else if ch == b')' {
                depth = (depth - 1).max(0);
            } else if ch == b',' && depth == 0 {
                if first_comma.is_none() {
                    first_comma = Some(k);
                }
                last_comma = Some(k);
            }
            k += 1;
        }
        for comma_idx in [first_comma, last_comma].into_iter().flatten() {
            let fb = trim_ws(&inner[comma_idx + 1..]);
            if value_is_exact_inherit(fb) {
                return true;
            }
            if fb.contains("var(") && has_standalone_inherit_word(fb) {
                return true;
            }
        }
        search_from = open_end;
    }
    false
}

fn decl_forces_wide_inherit_fallback(prop: &str, raw_value: &str, important: bool) -> bool {
    let norm = normalize_property_name(prop);
    if norm == "all" {
        return true;
    }
    let (val, _) = split_important(raw_value, important);
    if norm.starts_with("--") {
        return val.contains("var(") && var_fallback_can_yield_inherit(&val);
    }
    if !longhands_of(&norm)
        .any(|lp| is_non_inherit_safe_prop(lp))
    {
        return false;
    }
    value_is_exact_inherit(&val) || var_fallback_can_yield_inherit(&val)
}

/// `all` declarations or exact `inherit` on a non-inherited-safe property (or a
/// shorthand expanding to one) can couple a child's non-inherited value to its
/// parent's computed value (e.g. `margin-top: inherit`). Inherited-property
/// `inherit` (like `font: inherit` / `color: inherit`) already propagates via
/// the parent's `stable_fp`, and `unset`/`revert` on non-inherited properties
/// resolve to initial/cascade values rather than the parent's computed value.
fn has_wide_inherit_declarations(table: &RuleTable, tree: &Tree) -> bool {
    for node in &tree.nodes {
        for (p, v, imp) in &node.inline {
            if decl_forces_wide_inherit_fallback(p, v, *imp) {
                return true;
            }
        }
    }
    for rule in &table.rules {
        for d in &rule.decls {
            if decl_forces_wide_inherit_fallback(
                &table.string_lossy(d.prop),
                &table.string_lossy(d.value),
                d.important,
            ) {
                return true;
            }
        }
    }
    false
}

/// Propagation fingerprint of node `i`: content a descendant's cascade or a
/// descendant selector match can consume. Changes here (selector identity,
/// parent link, flags, pseudo bits, and every inline declaration that is not
/// on the narrow non-inherited safe whitelist) allow the dirty-subset resolver
/// to propagate invalidation down the subtree. A node whose inline edit stays
/// inside the safe whitelist (e.g. `margin-top` on `#rows`) changes only its
/// own `node_fp`, never this fingerprint, so its descendants are not
/// re-resolved.
pub(crate) fn stable_parent_fingerprints(tree: &Tree, has_attr_selector: bool) -> Vec<u64> {
    let mut out = Vec::with_capacity(tree.nodes.len());
    write_stable_parent_fingerprints(tree, has_attr_selector, &mut out);
    out
}

pub(crate) fn write_stable_parent_fingerprints(tree: &Tree, has_attr_selector: bool, out: &mut Vec<u64>) {
    out.clear();
    out.reserve(tree.nodes.len());
    out.extend(tree.nodes.iter().map(|n| {
            let mut h = 0xcbf29ce484222325u64;
            h = fnv_u32(h, n.parent.map(|p| p.wrapping_add(1)).unwrap_or(0));
            h = fnv_u32(h, n.kind as u32);
            h = fnv_u32(h, n.flags);
            h = fnv_u32(h, n.pseudo_bits);
            h = fnv_str(h, &n.tag);
            h = fnv_str(h, &n.id);
            h = fnv_str(h, &n.class_raw);
            h = fnv_u32(h, n.classes.len() as u32);
            for c in &n.classes {
                h = fnv_str(h, c);
            }
            h = fnv_u32(h, n.attrs.len() as u32);
            for (k, v) in &n.attrs {
                h = fnv_str(h, k);
                h = fnv_str(h, v);
            }
            h = fnv_str(h, n.pseudo.as_deref().unwrap_or(""));
            let inline_mode_is_all_safe = !has_attr_selector && n.inline.iter().all(|(p, v, imp)| {
                let norm = normalize_property_name(p);
                let val = split_important(v, *imp).0;
                !norm.starts_with("--")
                    && norm != "all"
                    && is_non_inherit_safe_prop(&norm)
                    && !is_inherited_prop(&norm)
                    && !value_is_exact_inherit(&val)
                    && !val.to_ascii_lowercase().contains("var(")
                    && !val.to_ascii_lowercase().contains("env(")
            });
            // When a node's inline declarations are ALL on the non-inherited
            // safe whitelist, its inline styles cannot affect any descendant:
            // encode an empty inline contribution regardless of safe values.
            // Otherwise include every inline declaration so adding or removing
            // a non-safe declaration always changes this fingerprint.
            if !inline_mode_is_all_safe {
            for (p, v, imp) in &n.inline {
                let norm = normalize_property_name(p);
                h = fnv_str(h, p);
                h = fnv_str(h, &norm);
                h = fnv_str(h, v);
                h = fnv_u32(h, *imp as u32);
            }
            }
            h
    }))
}

/// Per-node cascade state from a successful resolve: matched rule lists and
/// computed entries aligned with `tree.nodes`, plus the header, per-node input
/// fingerprints and per-node stable inheritance/selector fingerprints.
pub(crate) struct ResolveCache {
    pub header: HeaderKey,
    pub node_fp: Vec<u64>,
    pub stable_fp: Vec<u64>,
    pub matched: CascadeMatches,
    pub entries: Vec<Option<ComputedEntry>>,
}

pub fn resolve_all(table: &RuleTable, tree: &Tree) -> ResolveOutput {
    resolve_all_with_matches(table, tree).0
}

pub fn resolve_all_with_matches(
    table: &RuleTable,
    tree: &Tree,
) -> (ResolveOutput, CascadeMatches) {
    let (out, matched, _) = resolve_all_full(table, tree);
    (out, matched)
}

/// Full resolve returning the per-node matched lists and computed entries so
/// the session can retain them as the dirty-subset cache.
pub(crate) fn resolve_all_full(
    table: &RuleTable,
    tree: &Tree,
) -> (ResolveOutput, CascadeMatches, Vec<Option<ComputedEntry>>) {
    resolve_all_full_with_index(table, tree, &SelectorIndex::build(table))
}

pub(crate) fn resolve_all_full_with_index(
    table: &RuleTable,
    tree: &Tree,
    index: &SelectorIndex,
) -> (ResolveOutput, CascadeMatches, Vec<Option<ComputedEntry>>) {
    let env = MediaEnv::from_tree(tree);
    let node_count = tree.nodes.len();
    let mut matched_per_node: CascadeMatches = vec![Vec::new(); node_count];
    let mut entries: Vec<Option<ComputedEntry>> = vec![None; node_count];
    let mut pre_rule_decls: Vec<Option<Box<[PreRuleDecl]>>> =
        (0..table.rules.len()).map(|_| None).collect();
    let mut decls_scratch: Vec<Decl> = Vec::new();
    let mut cand_scratch: Vec<u32> = Vec::with_capacity(64);
    let mut complex_memo: HashMap<(u32, i32, u32), bool> = HashMap::new();
    for node_index in 0..node_count {
        let node = &tree.nodes[node_index as usize];
        let source = if node.is_pseudo() {
            match (node.parent, node.pseudo.as_deref()) {
                (Some(origin), Some(name)) => PseudoSource::Pseudo { origin, name },
                // decode_tree guarantees an element parent and a normalized
                // pseudo name; skip defensively without emitting a row.
                _ => continue,
            }
        } else if node.is_element() {
            PseudoSource::Element
        } else {
            continue;
        };
        let parent_entry = node
            .parent
            .and_then(|p| entries[p as usize].as_ref());
        let matched = match source {
            PseudoSource::Element => index.matching_rules_with_memo(
                table,
                tree,
                node_index as u32,
                &env,
                &mut cand_scratch,
                &mut complex_memo,
            ),
            PseudoSource::Pseudo { origin, name } => index.matching_pseudo_rules_with_memo(
                table,
                tree,
                origin,
                name,
                &env,
                &mut cand_scratch,
                &mut complex_memo,
            ),
        };
        let resolved = resolve_node(ResolveNodeInput {
            table,
            tree,
            node_index: node_index as u32,
            parent: parent_entry,
            source,
            matched: &matched,
            pre_rule_decls: &mut pre_rule_decls,
            decls_scratch: &mut decls_scratch,
        });
        matched_per_node[node_index] = matched;
        entries[node_index] = resolved;
    }
    let out = emit_all(tree, &entries);
    (out, matched_per_node, entries)
}

/// Emit every resolved entry through the normal side-table/StyleRecord
/// pipeline in node order; identical whether the entries came from a full
/// resolve or a dirty-subset recompute.
fn emit_all(tree: &Tree, entries: &[Option<ComputedEntry>]) -> ResolveOutput {
    let node_count = tree.nodes.len();
    let mut out = ResolveOutput {
        records: vec![[0u32; 128]; node_count],
        errors: vec![0u32; node_count],
        side_tables: SideTables::default(),
        resolved_nodes: 0,
        #[cfg(feature = "content-info")]
        content_rows: Vec::new(),
        #[cfg(feature = "computed-extras")]
        computed_extra_rows: Vec::new(),
        #[cfg(feature = "computed-extras")]
        custom_prop_rows: Vec::new(),
    };
    #[cfg(feature = "clip-geometry-box")]
    crate::clip_geometry_box::begin_build();
    for node_index in 0..node_count {
        let entry = match entries[node_index].as_ref() {
            Some(entry) => entry,
            None => continue,
        };
        let side_snapshot = out.side_tables.snapshot();
        match emit_node(entry, &mut out.side_tables, tree.viewport_w, tree.viewport_h, tree.schema_rev) {
            Ok(words) => {
                out.records[node_index] = words;
                out.errors[node_index] = NODE_ERR_NONE;
                out.resolved_nodes += 1;
                #[cfg(feature = "clip-geometry-box")]
                crate::clip_geometry_box::record(node_index as u32, entry.clip_refbox_code);
            }
            Err(err) => {
                out.side_tables.restore(side_snapshot);
                if entry.error.is_none() {
                    out.errors[node_index] = err.0;
                }
            }
        }
        if let Some(err) = entry.error {
            out.errors[node_index] = err.0;
        }
    }
    #[cfg(feature = "content-info")]
    {
        out.content_rows = crate::content::build_content_rows(tree, entries);
    }
    #[cfg(feature = "computed-extras")]
    {
        out.computed_extra_rows =
            crate::computed_extras::build_computed_extra_rows(tree, entries, &out.errors);
        let mut custom_rows: Vec<(u32, BTreeMap<String, String>)> = Vec::new();
        for (i, entry) in entries.iter().enumerate() {
            if let Some(entry) = entry.as_ref() {
                if !entry.raw_custom.is_empty() {
                    custom_rows.push((i as u32, entry.raw_custom.as_ref().clone()));
                }
            }
        }
        out.custom_prop_rows = custom_rows;
    }
    out
}

/// Dirty-subset incremental resolve: reuse the cached matched lists and
/// computed entries for every node outside the invalidated set and recompute
/// only nodes whose input fingerprint changed, hint-listed nodes, and all
/// their descendants (inheritance + custom properties + pseudo rows). Returns
/// `None` — the caller then runs the full resolve — when the header changed,
/// the rule table uses sibling combinators / `:has()` / structural pseudos,
/// the cached shape does not match, or any hint index is out of range.
#[derive(Default)]
pub(crate) struct DirtyScratch {
    pub current_fp: Vec<u64>,
    pub current_stable: Vec<u64>,
    pub self_seed: Vec<bool>,
    pub invalid: Vec<bool>,
    pub propagate: Vec<bool>,
}

pub(crate) fn resolve_dirty_with_cache(
    table: &RuleTable,
    tree: &Tree,
    cache: ResolveCache,
    dirty_indices: &[u32],
) -> Option<(ResolveOutput, CascadeMatches, Vec<Option<ComputedEntry>>)> {
    let mut scratch = DirtyScratch::default();
    resolve_dirty_with_cache_with_index(
        table,
        tree,
        cache,
        dirty_indices,
        &SelectorIndex::build(table),
        &mut scratch,
    )
}

pub(crate) fn resolve_dirty_with_cache_with_index(
    table: &RuleTable,
    tree: &Tree,
    cache: ResolveCache,
    dirty_indices: &[u32],
    index: &SelectorIndex,
    scratch: &mut DirtyScratch,
) -> Option<(ResolveOutput, CascadeMatches, Vec<Option<ComputedEntry>>)> {
    if header_key(tree) != cache.header {
        return None;
    }
    if rule_dependency_flags(table).any() {
        return None;
    }
    if has_wide_inherit_declarations(table, tree) {
        return None;
    }
    let node_count = tree.nodes.len();
    if cache.entries.len() != node_count
        || cache.matched.len() != node_count
        || cache.node_fp.len() != node_count
        || cache.stable_fp.len() != node_count
    {
        return None;
    }
    let has_attr_selector = rule_table_has_attr_selector(table);
    let DirtyScratch {
        current_fp,
        current_stable,
        self_seed,
        invalid,
        propagate,
    } = scratch;
    write_node_fingerprints(tree, current_fp);
    write_stable_parent_fingerprints(tree, has_attr_selector, current_stable);
    // `self_seed[i]`: node i itself must be recomputed (hint-listed or its
    // own input fingerprint changed). A seed no longer invalidates the whole
    // subtree by itself.
    self_seed.clear();
    self_seed.resize(node_count, false);
    for &idx in dirty_indices {
        if (idx as usize) >= node_count {
            return None;
        }
        self_seed[idx as usize] = true;
    }
    for i in 0..node_count {
        if current_fp[i] != cache.node_fp[i] {
            self_seed[i] = true;
        }
    }
    invalid.clear();
    invalid.resize(node_count, false);
    propagate.clear();
    propagate.resize(node_count, false);
    for i in 0..node_count {
        let from_parent = tree.nodes[i]
            .parent
            .map(|p| propagate[p as usize])
            .unwrap_or(false);
        invalid[i] = self_seed[i] || from_parent;
        // Descendants are re-resolved only when a node's selector-visible /
        // inherited-input state changed (stable fingerprint) or when this node
        // already received an ancestor propagation. Pure non-inherited inline
        // edits (e.g. `margin-top`) and stale/hint-only seeds (e.g. scrollTop)
        // recompute only this node's own row.
        let prev_matches = current_stable[i] == cache.stable_fp[i];
        propagate[i] = from_parent || !prev_matches;
    }
    let ResolveCache {
        header: _,
        node_fp: _,
        stable_fp: _,
        mut matched,
        mut entries,
    } = cache;
    if invalid.iter().any(|&v| v) {
        let env = MediaEnv::from_tree(tree);
        let mut pre_rule_decls: Vec<Option<Box<[PreRuleDecl]>>> =
        (0..table.rules.len()).map(|_| None).collect();
        let mut decls_scratch: Vec<Decl> = Vec::new();
        let mut cand_scratch: Vec<u32> = Vec::with_capacity(64);
        let mut complex_memo: HashMap<(u32, i32, u32), bool> = HashMap::new();
        for node_index in 0..node_count {
            if !invalid[node_index] {
                continue;
            }
            let node = &tree.nodes[node_index as usize];
            let source = if node.is_pseudo() {
                match (node.parent, node.pseudo.as_deref()) {
                    (Some(origin), Some(name)) => PseudoSource::Pseudo { origin, name },
                    _ => {
                        matched[node_index] = Vec::new();
                        entries[node_index] = None;
                        continue;
                    }
                }
            } else if node.is_element() {
                PseudoSource::Element
            } else {
                matched[node_index] = Vec::new();
                entries[node_index] = None;
                continue;
            };
            let matched_now = match source {
                PseudoSource::Element => index.matching_rules_with_memo(
                    table,
                    tree,
                    node_index as u32,
                    &env,
                    &mut cand_scratch,
                    &mut complex_memo,
                ),
                PseudoSource::Pseudo { origin, name } => index.matching_pseudo_rules_with_memo(
                    table,
                    tree,
                    origin,
                    name,
                    &env,
                    &mut cand_scratch,
                    &mut complex_memo,
                ),
            };
            let parent_idx = node.parent.map(|p| p as usize);
            let resolved = {
                let parent_entry = parent_idx.and_then(|p| entries[p].as_ref());
                resolve_node(ResolveNodeInput {
                    table,
                    tree,
                    node_index: node_index as u32,
                    parent: parent_entry,
                    source,
                    matched: &matched_now,
                    pre_rule_decls: &mut pre_rule_decls,
                    decls_scratch: &mut decls_scratch,
                })
            };
            matched[node_index] = matched_now;
            entries[node_index] = resolved;
        }
    }
    let out = emit_all(tree, &entries);
    Some((out, matched, entries))
}

/// Declaration source for one resolved row: an element (matched element rules
/// + UA defaults + inline declarations) or a pseudo element (pseudo-element
/// rules matched against the originating element only).
#[derive(Debug, Clone, Copy)]
enum PseudoSource<'a> {
    Element,
    Pseudo { origin: u32, name: &'a str },
}

struct PreRuleDecl {
    prop: Rc<str>,
    value: Rc<str>,
    important: bool,
    order: f64,
    index: u32,
}

struct ResolveNodeInput<'a, 'b> {
    table: &'a RuleTable,
    tree: &'a Tree,
    node_index: u32,
    parent: Option<&'a ComputedEntry>,
    source: PseudoSource<'b>,
    matched: &'a [(u32, crate::apr1::Spec)],
    pre_rule_decls: &'a mut Vec<Option<Box<[PreRuleDecl]>>>,
    decls_scratch: &'a mut Vec<Decl>,
}

fn collect_rule_declarations(
    table: &RuleTable,
    rule_index: u32,
    spec: crate::apr1::Spec,
    pre_rule_decls: &mut [Option<Box<[PreRuleDecl]>>],
    decls: &mut Vec<Decl>,
) {
    let slot = &mut pre_rule_decls[rule_index as usize];
    if slot.is_none() {
        let rule = &table.rules[rule_index as usize];
        let mut pre: Vec<PreRuleDecl> = Vec::with_capacity(rule.decls.len());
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
            pre.push(PreRuleDecl {
                prop: Rc::from(prop),
                value: Rc::from(value),
                important,
                order: rule.order,
                index: normalized_index,
            });
            normalized_index += 1;
        }
        *slot = Some(pre.into_boxed_slice());
    }
    for p in slot.as_ref().unwrap().iter() {
        decls.push(Decl {
            prop: p.prop.clone(),
            value: p.value.clone(),
            important: p.important,
            inline: false,
            ua: false,
            specificity: spec.0,
            order: p.order,
            index: p.index,
        });
    }
}

/// M479: returns whether a `border` / `border-<side>` shorthand value carries
/// an explicit width token (`thin`/`medium`/`thick` or a non-auto/none length).
/// Mirrors `values::expand_border`'s token grammar; `None` means the shorthand
/// is invalid and `build_longhand_map` drops it (so the prior explicit state
/// must be kept).
fn border_shorthand_width_explicit(value: &str) -> Option<bool> {
    let tokens = split_value_tokens(value);
    if tokens.is_empty() || tokens.len() > 3 {
        return None;
    }
    let mut has_width = false;
    let mut has_style = false;
    let mut has_color = false;
    for tok in &tokens {
        let low = tok.to_lowercase();
        if matches!(
            low.as_str(),
            "none" | "hidden" | "solid" | "dashed" | "dotted" | "double" | "groove" | "ridge" | "inset" | "outset"
        ) {
            if has_style {
                return None;
            }
            has_style = true;
            continue;
        }
        if matches!(low.as_str(), "thin" | "medium" | "thick") {
            if has_width {
                return None;
            }
            has_width = true;
            continue;
        }
        if let Some(l) = parse_length(tok) {
            if l.unit != LenUnit::Auto && l.unit != LenUnit::None {
                if has_width {
                    return None;
                }
                has_width = true;
                continue;
            }
        }
        if low == "currentcolor" || parse_color(tok, None).is_some() {
            if has_color {
                return None;
            }
            has_color = true;
            continue;
        }
        return None;
    }
    Some(has_width)
}

/// M479: CSS 2.1 computed border-width needs to know whether a side's width was
/// explicitly declared (longhand, `border-width`, or a `border`/`border-<side>`
/// shorthand with an explicit width token) vs merely defaulted to `medium` by
/// the shorthand expansion. Walks `sorted_winners` in cascade order exactly
/// like `build_longhand_map` (later wins). Index order: top, right, bottom,
/// left.
fn explicit_border_width_sides(
    sorted_winners: &[&Decl],
    lookup: &dyn Fn(&str) -> Option<String>,
) -> [bool; 4] {
    let mut explicit = [false; 4];
    for &d in sorted_winners {
        let value = match resolve_vars(&d.value, lookup) {
            Some(v) => v,
            None => continue,
        };
        let value = trim_ws(&value).to_string();
        if value.is_empty() {
            continue;
        }
        let mut lower = value.to_lowercase();
        if matches!(lower.as_str(), "unset" | "revert" | "revert-layer") {
            lower = if is_inherited_prop(&d.prop) {
                "inherit".to_string()
            } else {
                "initial".to_string()
            };
        }
        let sides: &[usize] = match d.prop.as_ref() {
            "border-top-width" | "border-top" => &[0],
            "border-right-width" | "border-right" => &[1],
            "border-bottom-width" | "border-bottom" => &[2],
            "border-left-width" | "border-left" => &[3],
            "border-width" | "border" => &[0, 1, 2, 3],
            _ => continue,
        };
        if lower == "initial" {
            for &s in sides {
                explicit[s] = false;
            }
            continue;
        }
        if lower == "inherit" {
            for &s in sides {
                explicit[s] = true;
            }
            continue;
        }
        let flag = if is_known_shorthand(&d.prop) {
            if expand_shorthand(&d.prop, &value, None).is_none() {
                continue;
            }
            if d.prop.as_ref() == "border-width" {
                true
            } else {
                match border_shorthand_width_explicit(&value) {
                    Some(f) => f,
                    None => continue,
                }
            }
        } else {
            true
        };
        for &s in sides {
            explicit[s] = flag;
        }
    }
    explicit
}

/// M479: effective style keyword for one border side (`border-<side>-style`
/// falls back to the `border-style` shorthand; an absent declaration keeps the
/// CSS initial `none`).
fn border_side_style(effective: &BTreeMap<String, String>, side_style_prop: &str) -> String {
    if let Some(raw) = effective.get(side_style_prop) {
        return trim_ws(raw).to_lowercase();
    }
    if let Some(raw) = effective.get("border-style") {
        return trim_ws(raw).to_lowercase();
    }
    "none".to_string()
}

/// M674: four-side border RGBA in [top, right, bottom, left] order when the
/// sides are not visually uniform (transparent sides compare equal as all
/// zero; dashed/dotted/complex border styles stay on the single-color path).
/// Returns None when uniform or unsupported.
fn resolve_border_side_colors(
    effective: &BTreeMap<String, String>,
    current: Color,
    rec: &LegacyRecord,
) -> Option<[[f64; 4]; 4]> {
    const BORDER_SIDE_STYLES: [&str; 4] = [
        "border-top-style",
        "border-right-style",
        "border-bottom-style",
        "border-left-style",
    ];
    const BORDER_SIDE_COLORS: [&str; 4] = [
        "border-top-color",
        "border-right-color",
        "border-bottom-color",
        "border-left-color",
    ];
    let width_slots = [L_BT, L_BR, L_BB, L_BL];
    let mut colors = [[0.0f64; 4]; 4];
    for i in 0..4 {
        let style = border_side_style(effective, BORDER_SIDE_STYLES[i]);
        match style.as_str() {
            "none" | "hidden" => continue,
            "dashed" | "dotted" | "double" | "groove" | "ridge" | "inset" | "outset" => return None,
            _ => {}
        }
        let width = rec.read_f32(width_slots[i]) as f64;
        if !(width > 0.0) {
            continue;
        }
        let raw = effective
            .get(BORDER_SIDE_COLORS[i])
            .or_else(|| effective.get("border-color"));
        let Some(raw) = raw else { continue };
        let Some(c) = parse_color(raw, Some(current)) else {
            return None;
        };
        let rgba = [c.r, c.g, c.b, c.a];
        if rgba[3] > 0.0 {
            colors[i] = rgba;
        }
    }
    let first = colors[0];
    if colors[1..].iter().all(|c| *c == first) {
        return None;
    }
    Some(colors)
}

fn resolve_node(input: ResolveNodeInput<'_, '_>) -> Option<ComputedEntry> {
    let ResolveNodeInput {
        table,
        tree,
        node_index,
        parent,
        source,
        matched,
        pre_rule_decls,
        decls_scratch,
    } = input;
    let viewport_w = tree.viewport_w;
    let viewport_h = tree.viewport_h;
    let default_font_size = tree.default_font_size;

    if matches!(source, PseudoSource::Pseudo { .. }) && matched.is_empty() {
        // No pseudo-element rule matches: JS `resolvePseudo` returns
        // null, so the kernel leaves the row unresolved.
        return None;
    }
    let decls = decls_scratch;
    decls.clear();
    for &(rule_index, spec) in matched {
        collect_rule_declarations(table, rule_index, spec, pre_rule_decls, decls);
    }
    if matches!(source, PseudoSource::Element) {
        if tree.ua_defaults {
            collect_ua_declarations(tree, node_index, decls);
        }
        collect_inline_declarations(tree, node_index, decls);
    }

    // cascadeRaw: priority sort, last (highest priority) declaration wins.
    decls.sort_by(compare_priority);
    let mut seen_props: HashSet<&str> = HashSet::with_capacity(decls.len());
    let mut keep: Vec<usize> = Vec::new();
    for (i, d) in decls.iter().enumerate().rev() {
        if seen_props.insert(d.prop.as_ref()) {
            keep.push(i);
        }
    }
    keep.reverse();
    drop(seen_props);

    let mut raw_custom: Rc<BTreeMap<String, String>> = match parent {
        Some(p) => Rc::clone(&p.raw_custom),
        None => Rc::new(BTreeMap::new()),
    };
    for &i in &keep {
        let d = &decls[i];
        if !d.prop.starts_with("--") {
            continue;
        }
        let kw = trim_ws(&d.value).to_lowercase();
        if kw == "initial" {
            Rc::make_mut(&mut raw_custom).remove(d.prop.as_ref());
        } else if kw == "inherit" || kw == "unset" {
            // keep inherited entry
        } else {
            Rc::make_mut(&mut raw_custom).insert(d.prop.to_string(), d.value.to_string());
        }
    }
    let lookup = |name: &str| -> Option<String> { raw_custom.get(name).cloned() };

    // Fail-closed detection for `env()` calls the kernel cannot resolve.
    // Known safe-area names (`safe-area-inset-top/right/bottom/left`) and
    // unknown names carrying a resolvable fallback resolve like JS; an unknown
    // env name without a fallback (or a malformed env call / nested
    // unresolvable fallback) reports the typed unsupported row error instead
    // of silently dropping the declaration. Unreferenced custom properties
    // holding env() stay error 0, matching JS.
    let parent_font_size = parent.map(|p| p.font_size).unwrap_or(default_font_size);
    let root_font_size = parent
        .map(|p| p.root_font_size_for_children)
        .unwrap_or(default_font_size);
    let env_scan_ctx = LengthCtx::new(parent_font_size, root_font_size, viewport_w, viewport_h)
        .with_safe_area(tree.safe_area);
    let mut unsupported_value = false;
    for d in decls.iter() {
        if d.prop.starts_with("--") {
            continue;
        }
        let value = match resolve_vars(&d.value, &lookup) {
            Some(v) => trim_ws(&v).to_string(),
            None => continue,
        };
        if value.is_empty() {
            continue;
        }
        if values::has_env_call(&value) && !values::env_terms_resolvable(&value, &env_scan_ctx) {
            unsupported_value = true;
        }
    }

    let parent_color = parent.map(|p| p.color).unwrap_or(Color::BLACK);

    let mut filter_opts = FilterOpts {
        current_color: parent_color,
        length_ctx: LengthCtx::new(parent_font_size, root_font_size, viewport_w, viewport_h).with_safe_area(tree.safe_area),
    };

    let mut normal_decls: Vec<&Decl> = Vec::with_capacity(decls.len());
    let mut side_decls: Vec<&Decl> = Vec::with_capacity(decls.len() / 2);
    for d in decls.iter() {
        if !d.prop.starts_with("--") && is_side_table_cascade_prop(&d.prop) {
            side_decls.push(d);
        } else {
            normal_decls.push(d);
        }
    }
    let filtered_normal = filter_side_table_decls(&normal_decls, &lookup, &filter_opts, true);
    let mut normal_sorted: Vec<&Decl> = filtered_normal
        .iter()
        .copied()
        .filter(|d| !d.prop.starts_with("--"))
        .collect();
    normal_sorted.sort_by(|a, b| compare_priority(a, b));
    let normal_longhands = build_longhand_map(&normal_sorted, &lookup).longhands;

    let font_size = resolve_font_size_first(
        normal_longhands.get("font-size"),
        parent_font_size,
        root_font_size,
        default_font_size,
        viewport_w,
        viewport_h,
        tree.safe_area,
    );
    let root_font_size_for_children = parent
        .map(|p| p.root_font_size_for_children)
        .unwrap_or(font_size);
    let rem_base = root_font_size_for_children;
    filter_opts.length_ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area);
    let accepted_side = filter_side_table_decls(&side_decls, &lookup, &filter_opts, false);
    let mut filtered_winners = filtered_normal;
    for d in accepted_side {
        set_decl(&mut filtered_winners, d);
    }

    let mut declared_side_props: HashSet<String> = HashSet::new();
    for d in &filtered_winners {
        if d.prop.starts_with("--") {
            continue;
        }
        for lp in longhands_of(&d.prop) {
            declared_side_props.insert(lp.to_string());
        }
        declared_side_props.insert(d.prop.to_string());
    }
    let mut all_decl_props: HashSet<String> = HashSet::new();
    for d in decls.iter() {
        if d.prop.starts_with("--") {
            continue;
        }
        all_decl_props.insert(d.prop.to_string());
        for lp in longhands_of(&d.prop) {
            all_decl_props.insert(lp.to_string());
        }
    }
    let mut sorted_winners: Vec<&Decl> = filtered_winners
        .iter()
        .copied()
        .filter(|d| !d.prop.starts_with("--"))
        .collect();
    sorted_winners.sort_by(|a, b| compare_priority(a, b));

    let longhand_map = build_longhand_map(&sorted_winners, &lookup);
    let longhands = &longhand_map.longhands;
    let reset_longhands = &longhand_map.reset_longhands;

    // Effective values.
    let mut effective: BTreeMap<String, String> = BTreeMap::new();
    let mut initial_set: HashSet<String> = HashSet::new();
    let mut inherited_longhands: HashSet<String> = HashSet::new();
    for (p, v) in longhands {
        let lv = v.to_lowercase();
        if lv == "initial" {
            initial_set.insert(p.clone());
            continue;
        }
        if lv == "inherit" {
            inherited_longhands.insert(p.clone());
            if let Some(parent) = parent {
                let pv = parent
                    .effective
                    .get(p)
                    .or_else(|| parent.inherited_effective.get(p));
                if let Some(pv) = pv {
                    effective.insert(p.clone(), pv.clone());
                }
            }
            continue;
        }
        effective.insert(p.clone(), v.clone());
    }
    let parent_inherited = parent.map(|p| &p.inherited_effective);
    for p in INHERITED_PROPS {
        if effective.contains_key(*p) || initial_set.contains(*p) {
            continue;
        }
        if let Some(pi) = parent_inherited {
            if let Some(v) = pi.get(*p) {
                effective.insert((*p).to_string(), v.clone());
            }
        }
    }
    #[cfg(feature = "computed-extras")]
    for p in EXTRA_INHERITED_PROPS {
        if effective.contains_key(*p) || initial_set.contains(*p) {
            continue;
        }
        if let Some(pi) = parent_inherited {
            if let Some(v) = pi.get(*p) {
                effective.insert((*p).to_string(), v.clone());
            }
        }
    }
    let mut inherited_effective: BTreeMap<String, String> = BTreeMap::new();
    for p in INHERITED_PROPS {
        if let Some(v) = effective.get(*p) {
            inherited_effective.insert((*p).to_string(), v.clone());
        }
    }
    #[cfg(feature = "computed-extras")]
    for p in EXTRA_INHERITED_PROPS {
        if let Some(v) = effective.get(*p) {
            inherited_effective.insert((*p).to_string(), v.clone());
        }
    }

    let explicit_border_width = explicit_border_width_sides(&sorted_winners, &lookup);
    let mut entry = ComputedEntry {
        font_size,
        root_font_size_for_children,
        raw_custom,
        effective: effective.clone(),
        inherited_effective,
        ..ComputedEntry::default()
    };
    entry.word_spacing_declared = longhands
        .get("word-spacing")
        .map(|v| {
            let low = v.trim().to_ascii_lowercase();
            !low.is_empty() && low != "inherit" && low != "initial"
        })
        .unwrap_or(false);

    let mut rec = LegacyRecord::new();
    rec.write_f32(L_FONT_SIZE, font_size);

    // color
    let mut color = if initial_set.contains("color") {
        Color::BLACK
    } else {
        parent_color
    };
    if let Some(raw) = effective.get("color") {
        if let Some(c) = parse_color(raw, Some(parent_color)) {
            color = c;
        }
    }
    rec.write_color(L_COLOR_R, color);
    entry.color = color;

    if let Some(raw) = effective.get("background-color") {
        if let Some(c) = parse_color(raw, Some(color)) {
            rec.write_color(L_BG_COLOR_R, c);
        }
    }
    if let Some(raw) = first_defined(
        &effective,
        &[
            "border-color",
            "border-top-color",
            "border-right-color",
            "border-bottom-color",
            "border-left-color",
        ],
    ) {
        if let Some(c) = parse_color(raw, Some(color)) {
            rec.write_color(L_BORDER_COLOR_R, c);
        }
    }
    if let Some(raw) = first_defined(
        &effective,
        &[
            "border-style",
            "border-top-style",
            "border-right-style",
            "border-bottom-style",
            "border-left-style",
        ],
    ) {
        let low = trim_ws(raw).to_lowercase();
        let code = match low.as_str() {
            "none" | "hidden" => Some(0u32),
            "solid" => Some(1),
            "dashed" => Some(2),
            "dotted" => Some(3),
            _ => None,
        };
        if let Some(code) = code {
            rec.write_u32(L_BORDER_STYLE, code);
        }
    }

    // font-weight
    let mut font_weight = parent.map(|p| p.font_weight).unwrap_or(400.0);
    if let Some(v) = longhands.get("font-weight") {
        let lv = v.to_lowercase();
        if lv == "initial" {
            font_weight = 400.0;
        } else if lv != "inherit" {
            if let Some(w) = resolve_font_weight(v, font_weight) {
                font_weight = w;
            }
        }
    }
    rec.write_f32(L_FONT_WEIGHT, font_weight);
    entry.font_weight = font_weight;

    // line-height
    let mut line_height = font_size * 1.2;
    if let Some(raw) = effective.get("line-height") {
        let low = trim_ws(raw).to_lowercase();
        let inherited = (!longhands.contains_key("line-height") && !initial_set.contains("line-height"))
            || inherited_longhands.contains("line-height");
        let is_factor = low == "normal" || is_number_token(&low);
        let resolved = if inherited && !is_factor {
            parent.map(|p| p.line_height)
        } else {
            None
        };
        if let Some(lh) = resolved {
            line_height = lh;
        } else if let Some(lh) = resolve_line_height(raw, font_size, parent_font_size, rem_base, viewport_w, viewport_h, tree.safe_area) {
            line_height = lh;
        }
    }
    rec.write_f32(L_LINE_HEIGHT, line_height);
    entry.line_height = line_height;

    // letter-spacing
    let mut letter_spacing = if initial_set.contains("letter-spacing") {
        0.0
    } else {
        parent.map(|p| p.letter_spacing).unwrap_or(0.0)
    };
    if let Some(raw) = effective.get("letter-spacing") {
        let inherited_from_parent = parent_inherited
            .map(|pi| pi.contains_key("letter-spacing") && !longhands.contains_key("letter-spacing"))
            .unwrap_or(false)
            && parent.is_some();
        if !inherited_longhands.contains("letter-spacing") && !inherited_from_parent {
            let s = trim_ws(raw).to_lowercase();
            if s == "normal" {
                letter_spacing = 0.0;
            } else {
                let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h)
                    .with_percent_base(font_size)
                    .with_safe_area(tree.safe_area);
                if let Some(px) = resolve_px_value(raw, &ctx) {
                    letter_spacing = px;
                }
            }
        }
    }
    rec.write_f32(L_LETTER_SPACING, letter_spacing);
    entry.letter_spacing = letter_spacing;

    // inherited enum slots
    for slot in INHERITED_ENUM_SLOTS {
        let mut value: Option<u32> = None;
        if let Some(raw) = effective.get(slot.prop) {
            if let Some(code) = lookup_u32(slot.map, &trim_ws(raw).to_lowercase()) {
                value = Some(code);
            }
        }
        let resolved = match value {
            Some(v) => v,
            None => {
                if !initial_set.contains(slot.prop) {
                    if let Some(parent) = parent {
                        if let Some(v) = parent.enum_computed.get(slot.prop) {
                            *v
                        } else {
                            slot.fallback
                        }
                    } else {
                        slot.fallback
                    }
                } else {
                    slot.fallback
                }
            }
        };
        rec.write_u32(slot.slot, resolved);
        entry.enum_computed.insert(slot.prop.to_string(), resolved);
    }

    // non-inherited enum slots
    let enum_slots: &[(&str, usize, &[(&str, u32)])] = &[
        ("display", L_DISPLAY, DISPLAY_MAP),
        ("position", L_POSITION, POSITION_MAP),
        ("box-sizing", L_BOX_SIZING, BOX_SIZING_MAP),
        ("overflow-x", L_OVERFLOW_X, OVERFLOW_MAP),
        ("overflow-y", L_OVERFLOW_Y, OVERFLOW_MAP),
        ("flex-direction", L_FLEX_DIR, FLEX_DIRECTION_MAP),
        ("flex-wrap", L_FLEX_WRAP, FLEX_WRAP_MAP),
        ("align-items", L_ALIGN_ITEMS, ALIGN_ITEMS_MAP),
        ("justify-content", L_JUSTIFY, JUSTIFY_MAP),
    ];
    for (prop, slot, map) in enum_slots {
        if let Some(raw) = effective.get(*prop) {
            if let Some(code) = lookup_u32(map, &trim_ws(raw).to_lowercase()) {
                rec.write_u32(*slot, code);
            }
        }
    }
    // CSS pseudo-elements have no UA default display rule; the initial value
    // is inline when no author declaration sets display.
    if matches!(source, PseudoSource::Pseudo { .. })
        && !effective.contains_key("display")
        && !initial_set.contains("display")
    {
        rec.write_u32(L_DISPLAY, 2);
    }

    // font-family
    if let Some(raw) = effective.get("font-family") {
        entry.font_family = Some(trim_ws(raw).to_string());
    }

    // shadows
    let shadow_ctx = LengthCtx::new(parent_font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area)
        .with_percent_base(viewport_w);
    let mut text_shadow: Vec<ShadowLayer> = if initial_set.contains("text-shadow") {
        Vec::new()
    } else {
        parent.map(|p| p.text_shadow.clone()).unwrap_or_default()
    };
    if let Some(raw) = effective.get("text-shadow") {
        if trim_ws(raw).to_lowercase() == "none" {
            text_shadow = Vec::new();
        } else if let Some(parsed) = parse_shadow_list(raw, Some(color), &shadow_ctx) {
            text_shadow = parsed;
        }
    }
    let mut box_shadow: Vec<ShadowLayer> = Vec::new();
    if let Some(raw) = effective.get("box-shadow") {
        if trim_ws(raw).to_lowercase() == "none" {
            box_shadow = Vec::new();
        } else if let Some(parsed) = parse_shadow_list(raw, Some(color), &shadow_ctx) {
            box_shadow = parsed;
        }
    }
    entry.text_shadow = text_shadow.clone();
    entry.box_shadow = box_shadow.clone();

    // computed typography strings
    let legacy_ws = *entry.enum_computed.get("white-space").unwrap_or(&0);
    let white_space = normalize_white_space_keyword(
        effective.get("white-space"),
        white_space_by_enum(legacy_ws),
    );
    let word_break = normalize_simple_keyword(
        effective.get("word-break"),
        &["normal", "break-all", "keep-all", "break-word"],
        "normal",
    );
    let overflow_wrap = normalize_simple_keyword(
        effective.get("overflow-wrap"),
        &["normal", "break-word", "anywhere"],
        "normal",
    );
    entry.white_space = white_space.clone();
    entry.word_break = word_break.clone();
    entry.overflow_wrap = overflow_wrap.clone();

    // transform
    if let Some(raw) = effective.get("transform") {
        if trim_ws(raw).to_lowercase() != "none" {
            let tctx = LengthCtx::new(parent_font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area);
            match parse_transform(raw, &tctx) {
                TransformOutcome::Ok(t) => entry.transform = Some(t),
                TransformOutcome::Invalid => {}
            }
        }
    }

    // background-image layers
    if let Some(raw) = effective.get("background-image") {
        if let Some(layers) = parse_background_image_layers(raw, Some(color)) {
            if layers.len() == 1 {
                match &layers[0] {
                    BgImageLayer::Gradient(g) => {
                        let has_length_stop = g.stops.iter().any(|s| s.length.is_some());
                        if !has_length_stop && g.kind != GradientType::Conic {
                            entry.single_gradient = Some(g.clone());
                        }
                    }
                    BgImageLayer::Url(url) => {
                        entry.single_url = Some(url.clone());
                    }
                }
            }
            entry.background_layers = Some(layers);
        }
    }

    // UNIT_SLOTS
    let unit_slots: &[(&str, usize, bool)] = &[
        ("left", L_LEFT_U, false),
        ("top", L_TOP_U, true),
        ("right", L_RIGHT_U, false),
        ("bottom", L_BOTTOM_U, true),
        ("width", L_WIDTH_U, false),
        ("height", L_HEIGHT_U, true),
        ("min-width", L_MIN_W_U, false),
        ("max-width", L_MAX_W_U, false),
        ("min-height", L_MIN_H_U, true),
        ("max-height", L_MAX_H_U, true),
    ];
    let mut calc_lengths: Vec<(String, (f64, f64))> = Vec::new();
    for (prop, slot, height_base) in unit_slots {
        let raw = match effective.get(*prop) {
            Some(r) => r,
            None => continue,
        };
        if values::has_env_call(raw) {
            // JS unit-slot env branch: resolveEnvLengthPx(raw, ...,
            // percentBase) with the tree safe-area insets; null/!finite keeps
            // the slot unset.
            let percent_base = if *height_base { viewport_h } else { viewport_w };
            let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h)
                .with_percent_base(percent_base)
                .with_safe_area(tree.safe_area);
            if let Some(px) = values::resolve_env_length_px(raw, &ctx) {
                if px.is_finite() {
                    write_unit_slot(&mut rec, *slot, U1_PX, px);
                }
            }
            continue;
        }
        let len = match parse_length(raw) {
            Some(l) => l,
            None => continue,
        };
        let percent_base = if *height_base { viewport_h } else { viewport_w };
        match len.unit {
            LenUnit::None => {
                if *prop != "max-width" && *prop != "max-height" {
                    continue;
                }
                write_unit_slot(&mut rec, *slot, U1_NONE, 0.0);
            }
            LenUnit::Calc => {
                if matches!(*prop, "left" | "right" | "top" | "bottom") {
                    let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area);
                    if let Some((pct, px)) = percent_decomp(&len.expression, ctx) {
                        if pct != 0.0 {
                            let margin_prop = format!("margin-{prop}");
                            let margin_raw = effective.get(&margin_prop);
                            let margin_is_auto = margin_raw
                                .map(|m| trim_ws(m).to_lowercase() == "auto")
                                .unwrap_or(false);
                            if !margin_is_auto {
                                calc_lengths.push(((*prop).to_string(), (pct, px)));
                                write_unit_slot(&mut rec, *slot, U1_PCT, pct);
                                continue;
                            }
                        }
                    }
                }
                let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area)
                    .with_percent_base(percent_base);
                if let Some(px) = resolve_length(&len, &ctx) {
                    if px.is_finite() {
                        write_unit_slot(&mut rec, *slot, U1_PX, px);
                    }
                }
            }
            LenUnit::Auto => {
                if *prop == "max-width" || *prop == "max-height" {
                    continue;
                }
                write_unit_slot(&mut rec, *slot, U1_AUTO, 0.0);
            }
            LenUnit::Px => write_unit_slot(&mut rec, *slot, U1_PX, len.value),
            LenUnit::Em => write_unit_slot(&mut rec, *slot, U1_PX, len.value * font_size),
            LenUnit::Rem => write_unit_slot(&mut rec, *slot, U1_PX, len.value * rem_base),
            LenUnit::Percent => write_unit_slot(&mut rec, *slot, U1_PCT, len.value),
            LenUnit::Vw => write_unit_slot(&mut rec, *slot, U1_VW, len.value),
            LenUnit::Vh => write_unit_slot(&mut rec, *slot, U1_VH, len.value),
            LenUnit::Ch => write_unit_slot(&mut rec, *slot, U1_PX, len.value * (font_size * 0.5)),
        }
    }

    // FLOAT_PX_SLOTS
    let float_px_slots: &[(&str, usize)] = &[
        ("margin-top", L_MT),
        ("margin-left", L_ML),
        ("margin-right", L_MR),
        ("margin-bottom", L_MB),
        ("padding-top", L_PT),
        ("padding-left", L_PL),
        ("padding-right", L_PR),
        ("padding-bottom", L_PB),
        ("border-top-width", L_BT),
        ("border-left-width", L_BL),
        ("border-right-width", L_BR),
        ("border-bottom-width", L_BB),
        ("border-top-left-radius", L_RADIUS_TL),
        ("border-top-right-radius", L_RADIUS_TR),
        ("border-bottom-right-radius", L_RADIUS_BR),
        ("border-bottom-left-radius", L_RADIUS_BL),
    ];
    for (prop, slot) in float_px_slots {
        let raw = match effective.get(*prop) {
            Some(r) => r,
            None => continue,
        };
        let px = if prop.starts_with("border-") && prop.ends_with("-width") {
            let (side_style_prop, side_index) = match *prop {
                "border-top-width" => ("border-top-style", 0usize),
                "border-right-width" => ("border-right-style", 1usize),
                "border-bottom-width" => ("border-bottom-style", 2usize),
                _ => ("border-left-style", 3usize),
            };
            let style = border_side_style(&effective, side_style_prop);
            if (style == "none" || style == "hidden") && !explicit_border_width[side_index] {
                // M479 CSS 2.1 computed border-width: a none/hidden side whose
                // width was only defaulted by the shorthand expansion computes
                // to 0; an explicitly declared width is kept.
                Some(0.0)
            } else {
                let low = trim_ws(raw).to_lowercase();
                if let Some((_, v)) = BORDER_WIDTH_KEYWORDS.iter().find(|(k, _)| *k == low) {
                    Some(*v)
                } else {
                    let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area);
                    resolve_px_value(raw, &ctx)
                }
            }
        } else {
            let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area);
            if prop.starts_with("margin-") {
                resolve_margin_px_value(raw, &ctx)
            } else {
                resolve_px_value(raw, &ctx)
            }
        };
        if let Some(px) = px {
            rec.write_f32(*slot, px);
        }
    }
    // M674: four-side border colors carrier for UST1 textExtras fieldMask bit1.
    entry.border_side_colors = resolve_border_side_colors(&effective, entry.color, &rec);

    for (prop, (_, px)) in &calc_lengths {
        let margin_slot = match prop.as_str() {
            "left" => L_ML,
            "right" => L_MR,
            "top" => L_MT,
            "bottom" => L_MB,
            _ => continue,
        };
        let current = rec.read_f32(margin_slot) as f64;
        let base = if current.is_finite() { current } else { 0.0 };
        rec.write_f32(margin_slot, base + px);
    }

    // row-gap / column-gap
    if let Some(raw) = effective.get("row-gap") {
        if trim_ws(raw).to_lowercase() != "normal" {
            let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area)
                .with_percent_base(viewport_h);
            if let Some(px) = resolve_px_value(raw, &ctx) {
                if px.is_finite() && px >= 0.0 {
                    rec.write_f32(L_GAP_Y, px);
                }
            }
        }
    }
    if let Some(raw) = effective.get("column-gap") {
        if trim_ws(raw).to_lowercase() != "normal" {
            let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area)
                .with_percent_base(viewport_w);
            if let Some(px) = resolve_px_value(raw, &ctx) {
                if px.is_finite() && px >= 0.0 {
                    rec.write_f32(L_GAP_X, px);
                }
            }
        }
    }

    // opacity
    if let Some(raw) = effective.get("opacity") {
        let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area);
        if let Some(v) = parse_number_or_percent(raw, &ctx) {
            rec.write_f32(L_OPACITY, v.min(1.0).max(0.0));
        }
    }
    // z-index (M479: only an explicit integer declaration is INTEGER kind;
    // unset/auto/initial keep Z_KIND_AUTO so computed-style can distinguish
    // `z-index: 0` from `auto`).
    let mut z_index_kind = Z_KIND_AUTO;
    if let Some(raw) = effective.get("z-index") {
        let s = trim_ws(raw).to_lowercase();
        if is_integer_token(&s) {
            if let Ok(v) = s.parse::<i64>() {
                rec.write_i32(L_Z_INDEX, v as i32);
                z_index_kind = Z_KIND_INTEGER;
            }
        } else if s == "auto" {
            rec.write_i32(L_Z_INDEX, 0);
        }
    }
    entry.z_index_kind = z_index_kind;
    // flex-grow / flex-shrink
    for (prop, slot) in [("flex-grow", L_FLEX_GROW), ("flex-shrink", L_FLEX_SHRINK)] {
        let raw = match effective.get(prop) {
            Some(r) => r,
            None => continue,
        };
        let s = trim_ws(raw).to_string();
        let lower = s.to_lowercase();
        if lower.starts_with("calc(")
            || lower.starts_with("clamp(")
            || lower.starts_with("min(")
            || lower.starts_with("max(")
        {
            let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area);
            if let Some(res) = evaluate_calc(&s, &ctx) {
                if !res.is_length && res.value.is_finite() && res.value >= 0.0 {
                    rec.write_f32(slot, res.value);
                }
            }
            continue;
        }
        if !is_number_token(&s) {
            continue;
        }
        if let Ok(n) = s.parse::<f64>() {
            if n.is_finite() && n >= 0.0 {
                rec.write_f32(slot, n);
            }
        }
    }
    // backdrop-filter record blur slot
    if let Some(raw) = effective.get("backdrop-filter") {
        let s = trim_ws(raw).to_lowercase();
        if s == "none" {
            rec.write_f32(L_BACKDROP_BLUR, 0.0);
        } else {
            let lower_raw = raw.to_lowercase();
            if let Some(pos) = lower_raw.find("blur(") {
                let arg_start = pos + 5;
                let chars: Vec<char> = raw.chars().collect();
                let lower_chars: Vec<char> = lower_raw.chars().collect();
                let mut depth = 1i32;
                let mut arg_end: Option<usize> = None;
                let mut i = arg_start;
                while i < chars.len() {
                    if chars[i] == '(' {
                        depth += 1;
                    } else if chars[i] == ')' {
                        depth -= 1;
                        if depth == 0 {
                            arg_end = Some(i);
                            break;
                        }
                    }
                    i += 1;
                }
                if let Some(end) = arg_end {
                    let _ = lower_chars;
                    let arg: String = chars[arg_start..end].iter().collect();
                    let arg = trim_ws(&arg);
                    let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area);
                    if let Some(px) = resolve_px_value(arg, &ctx) {
                        rec.write_f32(L_BACKDROP_BLUR, px.max(0.0));
                    }
                }
            }
        }
    }

    // margin auto flags
    let is_auto = |prop: &str| -> bool {
        effective
            .get(prop)
            .map(|v| trim_ws(v).to_lowercase() == "auto")
            .unwrap_or(false)
    };
    entry.margin_auto = [
        is_auto("margin-top"),
        is_auto("margin-right"),
        is_auto("margin-bottom"),
        is_auto("margin-left"),
    ];

    // flex-basis
    let has_flex_basis_decl = declared_side_props.contains("flex-basis") || longhands.contains_key("flex-basis");
    if has_flex_basis_decl {
        let raw = effective.get("flex-basis").map(|s| s.as_str()).unwrap_or("auto");
        let parsed = parse_flex_basis(raw).unwrap_or(FlexBasis::Auto);
        let value = match parsed {
            FlexBasis::Calc { expression } => {
                let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area)
                    .with_percent_base(viewport_w);
                match resolve_length(
                    &values::Length {
                        value: 0.0,
                        unit: LenUnit::Calc,
                        expression: expression.clone(),
                    },
                    &ctx,
                ) {
                    Some(px) if px.is_finite() => {
                        if px < 0.0 {
                            None
                        } else {
                            Some(FlexBasis::Length { value: px, unit: LenUnit::Px })
                        }
                    }
                    _ => Some(FlexBasis::Calc { expression }),
                }
            }
            other => Some(other),
        };
        if let Some(v) = value {
            entry.flex_basis = Some(v);
            match classify_flex_basis(&entry.flex_basis, font_size, rem_base, viewport_w, viewport_h, tree.safe_area) {
                Ok(fc) => entry.flex_class = fc,
                Err(err) => {
                    entry.error = Some(err);
                }
            }
        }
        // when value resolved to None (negative calc), JS buildFlexBasis returns null and
        // classifyFlexBasis receives null -> unset.
    }

    // text-stroke
    let width_touched = declared_side_props.contains("text-stroke-width");
    let color_touched = declared_side_props.contains("text-stroke-color");
    let width_inherited = inherited_longhands.contains("text-stroke-width");
    let parent_stroke = parent.and_then(|p| p.text_stroke.clone());
    if width_touched || color_touched || parent_stroke.is_some() {
        let width = if width_touched && !width_inherited {
            match effective.get("text-stroke-width") {
                None => 0.0,
                Some(raw) => {
                    let len = parse_length(raw);
                    let mut px: Option<f64> = None;
                    if let Some(l) = len {
                        if !matches!(l.unit, LenUnit::Auto | LenUnit::None | LenUnit::Percent) {
                            let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area)
                                .with_percent_base(viewport_w);
                            px = resolve_length(&l, &ctx);
                        }
                    }
                    match px {
                        Some(v) if v.is_finite() && v >= 0.0 => v,
                        _ => parent_stroke.as_ref().map(|s| s.width).unwrap_or(0.0),
                    }
                }
            }
        } else {
            parent_stroke.as_ref().map(|s| s.width).unwrap_or(0.0)
        };
        let mut stroke_color = color;
        if let Some(raw_color) = effective.get("text-stroke-color") {
            if let Some(parsed) = parse_color(raw_color, Some(color)) {
                stroke_color = parsed;
            } else if let Some(ps) = &parent_stroke {
                stroke_color = ps.color;
            }
        }
        entry.text_stroke = Some(TextStroke {
            width,
            color: stroke_color,
        });
    }

    // textPaint
    let clip_touched = declared_side_props.contains("background-clip");
    let fill_touched = declared_side_props.contains("text-fill-color");
    let parent_paint = parent.and_then(|p| p.text_paint.clone());
    if clip_touched || fill_touched || parent_paint.is_some() {
        let mut background_clip: Option<String> = None;
        if let Some(clip_raw) = effective.get("background-clip") {
            let low = trim_ws(clip_raw).to_lowercase();
            if matches!(low.as_str(), "border-box" | "padding-box" | "content-box" | "text") {
                background_clip = Some(low);
            }
        }
        let mut text_fill_color: Option<[f64; 4]> = parent_paint
            .as_ref()
            .and_then(|p| p.text_fill_color);
        if let Some(fill_raw) = effective.get("text-fill-color") {
            if let Some(parsed) = parse_color(fill_raw, Some(color)) {
                text_fill_color = Some([parsed.r, parsed.g, parsed.b, parsed.a]);
            } else if trim_ws(fill_raw).to_lowercase() == "currentcolor" {
                text_fill_color = Some([color.r, color.g, color.b, color.a]);
            }
        }
        let clip_is_none_or_border = match &background_clip {
            None => true,
            Some(c) => c == "border-box",
        };
        if clip_is_none_or_border {
            if text_fill_color.is_some() {
                entry.text_paint = Some(TextPaint {
                    background_clip: None,
                    text_fill_color,
                });
            }
        } else {
            entry.text_paint = Some(TextPaint {
                background_clip,
                text_fill_color,
            });
        }
    }

    // animation / transition records (mirror buildAnimationStyle)
    {
        let has_longhand_decl = |p: &str| -> bool {
            longhands.contains_key(p)
                || reset_longhands.contains(p)
                || declared_side_props.contains(p)
                || all_decl_props.contains(p)
        };
        let mut animation_records: Option<Vec<AnimationRecord>> = None;
        {
            let mut relevant = false;
            let mut decls_map: BTreeMap<String, String> = BTreeMap::new();
            for p in values::ANIMATION_LONGHAND_PROPS {
                if has_longhand_decl(p) || effective.contains_key(*p) {
                    relevant = true;
                }
                if let Some(v) = effective.get(*p) {
                    decls_map.insert((*p).to_string(), v.clone());
                }
            }
            if relevant && !decls_map.is_empty() {
                animation_records = parse_animation_longhands(&decls_map);
            }
        }
        let mut transition_records: Option<Vec<TransitionRecord>> = None;
        {
            let mut relevant = false;
            let mut decls_map: BTreeMap<String, String> = BTreeMap::new();
            for p in values::TRANSITION_LONGHAND_PROPS {
                if has_longhand_decl(p) || effective.contains_key(*p) {
                    relevant = true;
                }
                if let Some(v) = effective.get(*p) {
                    decls_map.insert((*p).to_string(), v.clone());
                }
            }
            if relevant && !decls_map.is_empty() {
                transition_records = parse_transition_longhands(&decls_map);
            }
        }
        if animation_records.is_some() || transition_records.is_some() {
            entry.animation_style = Some(AnimationStyle {
                animations: animation_records.unwrap_or_default(),
                transitions: transition_records.unwrap_or_default(),
            });
        }
    }

    // grid style
    let display_code = rec.read_u32(L_DISPLAY);
    let grid_relevant = display_code == D_GRID
        || display_code == D_INLINE_GRID
        || declared_side_props.iter().any(|p| is_grid_related_prop(p));
    if grid_relevant {
        let read_tracks = |prop: &str, kind_auto: bool, fallback: Vec<crate::grid::GridTrack>| -> Vec<crate::grid::GridTrack> {
            match effective.get(prop) {
                Some(raw) => crate::grid::parse_grid_track_list(raw, kind_auto).unwrap_or(fallback),
                None => fallback,
            }
        };
        let template_columns = read_tracks("grid-template-columns", false, Vec::new());
        let template_rows = read_tracks("grid-template-rows", false, Vec::new());
        let auto_rows = read_tracks("grid-auto-rows", true, vec![crate::grid::GridTrack::Auto]);
        let auto_columns = read_tracks("grid-auto-columns", true, vec![crate::grid::GridTrack::Auto]);
        let auto_flow = effective
            .get("grid-auto-flow")
            .and_then(|raw| crate::grid::parse_grid_auto_flow(raw))
            .unwrap_or_else(|| "row".to_string());
        let read_line = |prop: &str| -> String {
            effective
                .get(prop)
                .and_then(|raw| crate::grid::normalize_grid_line(raw))
                .unwrap_or_else(|| "auto".to_string())
        };
        let read_align = |prop: &str, fallback: &str| -> String {
            effective
                .get(prop)
                .and_then(|raw| parse_alignment_keyword(prop, raw))
                .unwrap_or_else(|| fallback.to_string())
        };
        entry.grid_style = Some(GridStyle {
            align_self: read_align("align-self", "auto"),
            justify_self: read_align("justify-self", "auto"),
            justify_items: read_align("justify-items", "normal"),
            template_columns,
            template_rows,
            auto_rows,
            auto_columns,
            auto_flow,
            column_start: read_line("grid-column-start"),
            column_end: read_line("grid-column-end"),
            row_start: read_line("grid-row-start"),
            row_end: read_line("grid-row-end"),
        });
    }

    // table style
    let table_relevant = TABLE_STYLE_PROPS
        .iter()
        .any(|p| declared_side_props.contains(*p) || effective.contains_key(*p));
    if table_relevant {
        let read_kw = |prop: &str, parser: fn(&str) -> Option<&'static str>, initial: &str| -> String {
            match effective.get(prop) {
                None => initial.to_string(),
                Some(raw) => parser(raw).unwrap_or(initial).to_string(),
            }
        };
        let table_layout = read_kw("table-layout", parse_table_layout, "auto");
        let border_collapse = read_kw("border-collapse", parse_border_collapse, "separate");
        let caption_side = read_kw("caption-side", parse_caption_side, "top");
        let empty_cells = read_kw("empty-cells", parse_empty_cells, "show");
        let mut border_spacing = "0px".to_string();
        if let Some(raw) = effective.get("border-spacing") {
            let ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area)
                .with_percent_base(viewport_w);
            if let Some(tokens) = parse_border_spacing(raw, &ctx) {
                border_spacing = tokens.join(" ");
            }
        }
        entry.table_style = Some(TableStyle {
            table_layout,
            border_collapse,
            border_spacing,
            caption_side,
            empty_cells,
        });
    }

    // boxExtras
    let box_relevant = entry.text_stroke.is_some()
        || entry.text_paint.is_some()
        || !box_shadow.is_empty()
        || !text_shadow.is_empty()
        || word_break != "normal"
        || overflow_wrap != "normal"
        || effective
            .get("transform")
            .map(|v| trim_ws(v).to_lowercase() != "none")
            .unwrap_or(false)
        || declared_side_props
            .iter()
            .any(|p| BOX_EXTRAS_PROPS.contains(&p.as_str()))
        || all_decl_props
            .iter()
            .any(|p| BOX_EXTRAS_PROPS.contains(&p.as_str()))
        || effective
            .keys()
            .any(|p| BOX_EXTRAS_PROPS.contains(&p.as_str()));
    if box_relevant {
        let mut extras = BoxExtras::default();
        if let Some(fit_raw) = effective.get("object-fit") {
            let low = trim_ws(fit_raw).to_lowercase();
            if matches!(low.as_str(), "fill" | "contain" | "cover" | "none" | "scale-down") {
                extras.object_fit = low;
            }
        }
        if let Some(pos_raw) = effective.get("object-position") {
            if let Some(parsed) = values::parse_object_position(pos_raw) {
                extras.object_position = parsed;
            }
        }
        let parent_clip = parent.and_then(|p| p.clip_path.clone());
        if let Some(clip_raw) = effective.get("clip-path") {
            if trim_ws(clip_raw).to_lowercase() != "none" { let clip_parsed = { #[cfg(feature = "clip-geometry-box")] { crate::values::parse_clip_path_with_box(clip_raw).map(|(shape, code)| { entry.clip_refbox_code = code; shape }) } #[cfg(not(feature = "clip-geometry-box"))] { parse_clip_path(clip_raw) } };
                if let Some(parsed) = clip_parsed {
                    extras.clip_path = Some(parsed.clone());
                    entry.clip_path = Some(parsed);
                } else if let Some(pc) = parent_clip { #[cfg(feature = "clip-geometry-box")] { entry.clip_refbox_code = parent.map(|p| p.clip_refbox_code).unwrap_or(0); }
                    extras.clip_path = Some(pc.clone());
                    entry.clip_path = Some(pc);
                }
            }
        }
        let filter_ctx = LengthCtx::new(font_size, rem_base, viewport_w, viewport_h).with_safe_area(tree.safe_area)
            .with_percent_base(viewport_w);
        if let Some(filter_raw) = effective.get("filter") {
            if let Some(parsed) = parse_filter_list(filter_raw, color, &filter_ctx) {
                extras.filter = parsed;
            }
        }
        if let Some(backdrop_raw) = effective.get("backdrop-filter") {
            if let Some(parsed) = parse_filter_list(backdrop_raw, color, &filter_ctx) {
                extras.backdrop_filter = parsed;
            }
        }
        if let Some(fvn_raw) = effective.get("font-variant-numeric") {
            if let Some(parsed) = parse_font_variant_numeric(fvn_raw) {
                extras.font_variant_numeric = parsed;
            }
        }
        if let Some(fs_raw) = effective.get("font-style") {
            if let Some(parsed) = parse_font_style(fs_raw) {
                extras.font_style = parsed.to_string();
            }
        }
        extras.white_space = white_space.clone();
        extras.word_break = word_break.clone();
        extras.overflow_wrap = overflow_wrap.clone();
        extras.background_clip = entry
            .text_paint
            .as_ref()
            .and_then(|p| p.background_clip.clone());
        extras.text_fill_color = entry.text_paint.as_ref().and_then(|p| p.text_fill_color);
        if let Some(origin_raw) = effective.get("transform-origin") {
            if let Some(parsed) = parse_transform_origin(origin_raw) {
                extras.transform_origin = Some(parsed);
            }
        } else if effective
            .get("transform")
            .map(|v| trim_ws(v).to_lowercase() != "none")
            .unwrap_or(false)
        {
            extras.transform_origin = Some(TransformOrigin {
                x: "50%".to_string(),
                y: "50%".to_string(),
                z: None,
            });
        }
        extras.text_stroke = entry.text_stroke.clone();
        entry.box_extras = Some(extras);
    } else {
        entry.clip_path = None;
    }

    entry.record = rec;
    entry.is_selection_pseudo =
        matches!(source, PseudoSource::Pseudo { name, .. } if name == "::selection");
    if tree.schema_rev >= STYLE_SCHEMA_REV_2 {
        entry.extras_rev2 = pack_extras_rev2(&entry.effective, entry.color, tree.schema_rev);
    }
    if unsupported_value {
        entry.error = Some(NodeError::unsupported());
    }
    if extras_only_unsupported(&effective, tree.schema_rev) {
        entry.error = Some(NodeError::unsupported());
    }
    if tree.schema_rev < STYLE_SCHEMA_REV_2
        && matches!(source, PseudoSource::Pseudo { name, .. } if name == "::selection")
    {
        entry.error = Some(NodeError::unsupported());
    }
    if matches!(source, PseudoSource::Pseudo { .. }) {
        // A pseudo element inherits its computed values from the origin
        // element. When the origin row failed closed (env()/unsupported/
        // non-representable), the inherited inputs are untrustworthy, so the
        // pseudo row fails closed with the same error instead of silently
        // diverging from JS `resolvePseudo`.
        if let Some(parent_err) = parent.and_then(|p| p.error) {
            if entry.error.is_none() {
                entry.error = Some(parent_err);
            }
        }
    }
    let _ = reset_longhands;
    let _ = node_id;
    let _ = pseudo_bit_for_name;
    let _ = split_top_level;
    let _ = split_value_tokens;
    let _ = clamp01;
    Some(entry)
}

fn is_integer_token(s: &str) -> bool {
    let mut chars = s.chars().peekable();
    if let Some(c) = chars.peek() {
        if *c == '+' || *c == '-' {
            chars.next();
        }
    }
    let mut any = false;
    for c in chars {
        if !c.is_ascii_digit() {
            return false;
        }
        any = true;
    }
    any
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apr1::{decode_apr1, RuleTable};
    use crate::rev1::{
        expected_transform_pct_flags, validate_style_record, ValidateOptions,
    };
    use crate::tree::{
        decode_tree, encode_tree_for_test, encode_tree_with_flags_for_test,
        encode_tree_with_pseudos_for_test, encode_tree_with_safe_area_for_test, KIND_DOCUMENT,
        KIND_ELEMENT, TREE_FLAG_SCHEMA_REV1, TREE_FLAG_SCHEMA_REV2, TREE_FLAG_SCHEMA_REV3,
        TREE_FLAG_UA_DEFAULTS,
    };

    fn enc_str(w: &mut Vec<u8>, s: &str) {
        let units: Vec<u16> = s.encode_utf16().collect();
        w.extend_from_slice(&(units.len() as u32).to_le_bytes());
        for u in units {
            w.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn enc_spec(w: &mut Vec<u8>, s: [u32; 3]) {
        for v in s {
            w.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn class_rule(class: &str, decls: &[(&str, &str)], order: f64) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(1); // LIST
        enc_spec(&mut w, [0, 1, 0]);
        enc_str(&mut w, &format!(".{class}"));
        w.extend_from_slice(&1u32.to_le_bytes()); // complexes
        // complex
        w.push(2);
        enc_spec(&mut w, [0, 1, 0]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes()); // parts
        // compound
        w.push(3);
        enc_spec(&mut w, [0, 1, 0]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes()); // simples
        // class simple
        w.push(7);
        enc_spec(&mut w, [0, 1, 0]);
        enc_str(&mut w, class);
        w.extend_from_slice(&0u32.to_le_bytes()); // combinators
        // declarations
        w.extend_from_slice(&(decls.len() as u32).to_le_bytes());
        for (prop, value) in decls {
            enc_str(&mut w, prop);
            enc_str(&mut w, value);
            w.push(0);
        }
        w.push(0); // media null
        enc_spec(&mut w, [0, 1, 0]);
        w.extend_from_slice(&order.to_le_bytes());
        w.push(0);
        w.push(0);
        w.push(0);
        w
    }

    fn pseudo_class_rule(class: &str, pseudo: &str, decls: &[(&str, &str)], order: f64) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(1); // LIST
        enc_spec(&mut w, [0, 1, 1]);
        enc_str(&mut w, &format!(".{class}{pseudo}"));
        w.extend_from_slice(&1u32.to_le_bytes()); // complexes
        // complex
        w.push(2);
        enc_spec(&mut w, [0, 1, 1]);
        w.push(1);
        enc_str(&mut w, pseudo);
        w.extend_from_slice(&1u32.to_le_bytes()); // parts
        // compound
        w.push(3);
        enc_spec(&mut w, [0, 1, 1]);
        w.push(1);
        enc_str(&mut w, pseudo);
        w.extend_from_slice(&1u32.to_le_bytes()); // simples
        // class simple
        w.push(7);
        enc_spec(&mut w, [0, 1, 0]);
        enc_str(&mut w, class);
        w.extend_from_slice(&0u32.to_le_bytes()); // combinators
        w.extend_from_slice(&(decls.len() as u32).to_le_bytes());
        for (prop, value) in decls {
            enc_str(&mut w, prop);
            enc_str(&mut w, value);
            w.push(0);
        }
        w.push(0); // media null
        enc_spec(&mut w, [0, 1, 1]);
        w.extend_from_slice(&order.to_le_bytes());
        w.push(0);
        w.push(0);
        w.push(0);
        w
    }

    fn table(rules: &[Vec<u8>]) -> RuleTable {
        let mut w = Vec::new();
        w.extend_from_slice(&crate::apr1::APR1_MAGIC);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.extend_from_slice(&0u32.to_le_bytes());
        w.extend_from_slice(&(rules.len() as u32).to_le_bytes());
        for r in rules {
            w.extend_from_slice(r);
        }
        decode_apr1(&w).expect("decode test rules")
    }

    fn tag_rule(selector: &str, decls: &[(&str, &str)], order: f64) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(1);
        enc_spec(&mut w, [0, 0, 1]);
        enc_str(&mut w, selector);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(2);
        enc_spec(&mut w, [0, 0, 1]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(3);
        enc_spec(&mut w, [0, 0, 1]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(4);
        enc_spec(&mut w, [0, 0, 1]);
        enc_str(&mut w, selector);
        w.extend_from_slice(&0u32.to_le_bytes());
        w.extend_from_slice(&(decls.len() as u32).to_le_bytes());
        for (prop, value) in decls {
            enc_str(&mut w, prop);
            enc_str(&mut w, value);
            w.push(0);
        }
        w.push(0);
        enc_spec(&mut w, [0, 0, 1]);
        w.extend_from_slice(&order.to_le_bytes());
        w.push(0);
        w.push(0);
        w.push(0);
        w
    }

    #[test]
    fn m860_button_ua_defaults_and_author_cascade() {
        let rules = table(&[
            class_rule(
                "fuzzbtn",
                &[
                    ("display", "block"),
                    ("margin-top", "0px"),
                    ("margin-left", "0px"),
                    ("padding-top", "0px"),
                    ("padding-left", "0px"),
                    ("border-top-width", "0px"),
                    ("border-top-style", "none"),
                    ("font-size", "12px"),
                    ("line-height", "16px"),
                ],
                0.0,
            ),
            class_rule(
                "pure-ua",
                &[
                    ("display", "inline-block"),
                    ("font-size", "12px"),
                    ("line-height", "16px"),
                ],
                1.0,
            ),
        ]);
        let tree_bytes = encode_tree_for_test(
            800.0,
            600.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "wrap", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "BUTTON", "", "", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "BUTTON", "", "pure-ua", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "BUTTON", "", "fuzzbtn", vec![], vec![]),
                (1, KIND_ELEMENT, 0, 0, "INPUT", "", "", vec![], vec![]),
            ],
        );
        let tree = decode_tree(&tree_bytes).unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(out.errors, vec![0, 0, 0, 0, 0, 0], "all rows resolve without errors");

        let fuzz = &out.records[4];
        assert_eq!(fuzz[W_DISPLAY], 2, "author display:block beats UA inline-block (STYLE_V2_ENUM display block = 2)");
        assert_eq!(fuzz[W_BOX_SIZING], 2, "button UA box-sizing border-box (STYLE_V2_ENUM.boxSizing border-box = 2)");
        assert_eq!(fuzz[W_WIDTH_UNIT], 7, "width stays auto keyword (STYLE_V2_UNIT.autoKeyword = 7)");
        assert_eq!(f32::from_bits(fuzz[W_WIDTH_VALUE]), 0.0);
        assert_eq!(f32::from_bits(fuzz[W_PADDING_TOP_VALUE]), 0.0, "author padding-top:0 overrides UA");
        assert_eq!(f32::from_bits(fuzz[W_PADDING_LEFT_VALUE]), 0.0, "author padding-left:0 overrides UA");
        assert_eq!(f32::from_bits(fuzz[W_PADDING_RIGHT_VALUE]), 6.0, "UA padding-right 6px survives");
        assert_eq!(f32::from_bits(fuzz[W_PADDING_BOTTOM_VALUE]), 1.0, "UA padding-bottom 1px survives");
        assert_eq!(f32::from_bits(fuzz[W_BORDER_TOP_WIDTH_VALUE]), 0.0, "author border-top-width:0 overrides UA");
        assert_eq!(f32::from_bits(fuzz[W_BORDER_RIGHT_WIDTH_VALUE]), 2.0, "UA border-right 2px");
        assert_eq!(f32::from_bits(fuzz[W_BORDER_BOTTOM_WIDTH_VALUE]), 2.0, "UA border-bottom 2px");
        assert_eq!(f32::from_bits(fuzz[W_BORDER_LEFT_WIDTH_VALUE]), 2.0, "UA border-left 2px");

        let pure = &out.records[2];
        assert_eq!(pure[W_DISPLAY], 4, "pure button UA display inline-block");
        assert_eq!(pure[W_BOX_SIZING], 2);
        assert_eq!(f32::from_bits(pure[W_PADDING_LEFT_VALUE]), 6.0, "pure UA padding-left 6px");
        assert_eq!(f32::from_bits(pure[W_PADDING_RIGHT_VALUE]), 6.0, "pure UA padding-right 6px");
        assert_eq!(f32::from_bits(pure[W_BORDER_TOP_WIDTH_VALUE]), 2.0, "pure UA border-top 2px");
        assert_eq!(f32::from_bits(pure[W_BORDER_LEFT_WIDTH_VALUE]), 2.0, "pure UA border-left 2px");

        let input = &out.records[5];
        assert_eq!(input[W_BOX_SIZING], 1, "input stays content-box (button-only UA rule)");
        assert_eq!(f32::from_bits(input[W_PADDING_RIGHT_VALUE]), 0.0, "input has no button UA padding");
        assert_eq!(f32::from_bits(input[W_BORDER_RIGHT_WIDTH_VALUE]), 0.0, "input has no button UA border");
    }

    #[test]
    fn resolves_supported_node_to_v2_words() {
        let rules = table(&[class_rule(
            "a",
            &[("color", "#ff0000"), ("width", "10px"), ("display", "flex")],
            0.0,
        )]);
        let tree_bytes = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "a", vec![], vec![]),
            ],
        );
        let tree = decode_tree(&tree_bytes).unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(out.errors, vec![0, 0]);
        assert_eq!(out.resolved_nodes, 1);
        let words = out.records[1];
        assert_eq!(words[W_DISPLAY], 5, "display flex");
        assert_eq!(words[W_WIDTH_UNIT], U2_PX);
        assert_eq!(words[W_WIDTH_VALUE], 0x41200000, "10.0f32 bits");
        assert_eq!(words[W_COLOR_R], 0x3f800000, "color red r=1.0f32");
        assert_eq!(words[W_COLOR_A], 0x3f800000, "color alpha=1.0f32");
        assert_eq!(words[W_SCHEMA_REV], 0);
        for w in 120..128 {
            assert_eq!(words[w], 0, "reserved word {w}");
        }
    }

    #[test]
    fn rev1_tree_emits_rev1_words_and_keeps_layout_words() {
        let rules = table(&[
            class_rule(
                "row",
                &[
                    ("display", "table-row"),
                    ("text-overflow", "ellipsis"),
                    ("vertical-align", "10%"),
                    ("transform", "translate(50%, 0)"),
                ],
                0.0,
            ),
            class_rule(
                "cell",
                &[
                    ("display", "table-cell"),
                    ("text-overflow", "clip"),
                    ("vertical-align", "0.5em"),
                ],
                1.0,
            ),
            class_rule(
                "plain",
                &[
                    ("color", "#00ff00"),
                    ("vertical-align", "middle"),
                    ("text-overflow", "bogus"),
                ],
                2.0,
            ),
            class_rule("zero", &[("vertical-align", "0")], 3.0),
            class_rule("ch", &[("vertical-align", "2ch")], 4.0),
            class_rule("neg", &[("vertical-align", "-2px"), ("text-overflow", "clip")], 5.0),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "row", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "cell", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "plain", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "zero", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ch", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "neg", vec![], vec![]),
        ];
        let rev0_tree = decode_tree(&encode_tree_for_test(1000.0, 800.0, 16.0, &nodes)).unwrap();
        let rev1_tree = decode_tree(&encode_tree_with_flags_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1,
            &nodes,
        ))
        .unwrap();
        assert_eq!(rev0_tree.schema_rev, 0);
        assert_eq!(rev1_tree.schema_rev, 1);
        let rev0 = resolve_all(&rules, &rev0_tree);
        let rev1 = resolve_all(&rules, &rev1_tree);
        assert_eq!(rev0.errors, rev1.errors);
        assert!(rev0.errors.iter().all(|&e| e == NODE_ERR_NONE));

        // Non-element rows (node 0 is the document root) stay all-zero in
        // both modes; resolved element rows carry the requested schema rev.
        assert!(rev0.records[0].iter().all(|&w| w == 0));
        assert!(rev1.records[0].iter().all(|&w| w == 0));
        for node in 1..rev0.records.len() {
            let a = &rev0.records[node];
            let b = &rev1.records[node];
            assert_eq!(a[W_SCHEMA_REV], STYLE_SCHEMA_REV_0, "rev0 schema word node {node}");
            for word in 120..128 {
                assert_eq!(a[word], 0, "rev0 reserved word {word} node {node}");
            }
            assert_eq!(b[W_SCHEMA_REV], STYLE_SCHEMA_REV_1, "rev1 schema word node {node}");
            for word in 1..120 {
                assert_eq!(b[word], a[word], "layout word {word} node {node}");
            }
            assert_eq!(b[W_RESERVED_126], 0);
            assert_eq!(b[W_RESERVED_127], 0);
            assert_eq!(b[W_FONT_CHAIN_ID], 0, "fontChainId placeholder node {node}");
            assert!(validate_style_record(a, &ValidateOptions::default()).is_ok());
            let expected = expected_transform_pct_flags(b, &rev1.side_tables.transforms);
            let opts = ValidateOptions {
                font_chain_registry_size: Some(0),
                expected_transform_pct_flags: expected,
                gradient_registry_size: None,
            };
            let out = validate_style_record(b, &opts).expect("emitted rev1 record must validate");
            assert_eq!(out.schema_rev, 1);
        }

        let row = &rev1.records[1];
        assert_eq!(row[W_DISPLAY], 2, "table-row degrades to block layout word");
        assert_eq!(row[W_DISPLAY_OVERRIDE], SIDE_DISPLAY_TABLE_ROW);
        assert_eq!(row[W_TEXT_OVERFLOW], TEXT_OVERFLOW_ELLIPSIS);
        assert_eq!(row[W_VERTICAL_ALIGN_UNIT], VA_UNIT_PERCENT);
        assert_eq!(row[W_VERTICAL_ALIGN_VALUE], 10.0f32.to_bits());
        assert_eq!(row[W_TRANSFORM_PCT_FLAGS], TRANSFORM_PCT_TRANSLATE_X);

        let cell = &rev1.records[2];
        assert_eq!(cell[W_DISPLAY_OVERRIDE], SIDE_DISPLAY_TABLE_CELL);
        assert_eq!(cell[W_DISPLAY], 13, "table-cell keeps V2 table-cell code");
        assert_eq!(cell[W_TEXT_OVERFLOW], TEXT_OVERFLOW_CLIP);
        assert_eq!(cell[W_VERTICAL_ALIGN_UNIT], VA_UNIT_EM);
        assert_eq!(cell[W_VERTICAL_ALIGN_VALUE], 0.5f32.to_bits());
        assert_eq!(cell[W_TRANSFORM_PCT_FLAGS], 0);

        let plain = &rev1.records[3];
        assert_eq!(plain[W_DISPLAY_OVERRIDE], SIDE_DISPLAY_BLOCK);
        assert_eq!(plain[W_TEXT_OVERFLOW], TEXT_OVERFLOW_UNSET);
        assert_eq!(plain[W_VERTICAL_ALIGN_UNIT], VA_UNIT_NONE);
        assert_eq!(plain[W_VERTICAL_ALIGN_VALUE], 0);

        let zero = &rev1.records[4];
        assert_eq!(zero[W_VERTICAL_ALIGN_UNIT], VA_UNIT_PX);
        assert_eq!(zero[W_VERTICAL_ALIGN_VALUE], 0);
        let ch = &rev1.records[5];
        assert_eq!(ch[W_VERTICAL_ALIGN_UNIT], VA_UNIT_NONE, "ch unit is out of rev1 grammar");
        assert_eq!(ch[W_VERTICAL_ALIGN_VALUE], 0);
        let neg = &rev1.records[6];
        assert_eq!(neg[W_VERTICAL_ALIGN_UNIT], VA_UNIT_PX);
        assert_eq!(neg[W_VERTICAL_ALIGN_VALUE], (-2.0f32).to_bits());
        assert_eq!(neg[W_TEXT_OVERFLOW], TEXT_OVERFLOW_CLIP);
        assert_eq!(neg[W_TRANSFORM_PCT_FLAGS], 0);
    }

    #[test]
    fn unsupported_declarations_report_typed_row_error() {
        let rules = table(&[
            class_rule("a", &[("color", "#00ff00")], 0.0),
            class_rule("rot", &[("transform", "rotate(10deg)")], 1.0),
            class_rule("anim", &[("animation", "x 1s linear")], 2.0),
            class_rule("gridt", &[("display", "grid"), ("grid-template-columns", "1fr 1fr")], 3.0),
            class_rule("calcenv", &[("width", "env(safe-area-inset-top)")], 4.0),
            class_rule("envnofb", &[("width", "env(no-such-var)")], 5.0),
        ]);
        let tree_bytes = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "a", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "rot", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "anim", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "gridt", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "calcenv", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envnofb", vec![], vec![]),
            ],
        );
        let tree = decode_tree(&tree_bytes).unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(out.errors[1], NODE_ERR_NONE);
        assert_eq!(out.errors[2], NODE_ERR_NONE, "rotate transform resolves");
        assert_eq!(out.errors[3], NODE_ERR_NONE, "animation resolves");
        assert_eq!(out.errors[4], NODE_ERR_NONE, "grid template resolves (M236)");
        assert_eq!(out.errors[5], NODE_ERR_NONE, "known safe-area env resolves (M236)");
        assert_eq!(out.errors[6], NODE_ERR_UNSUPPORTED, "unknown env without fallback fails closed");
        assert!(out.records[6].iter().all(|&w| w == 0));
        assert_eq!(out.resolved_nodes, 5);
        assert_eq!(out.side_tables.grid_tracks.len(), 1, "gridTracks side row interned");
        assert_eq!(out.side_tables.grid_tracks[0].axis, GRID_AXIS_COLUMNS);
        assert_eq!(out.side_tables.grid_tracks[0].tracks.len(), 2);
        assert_eq!(out.records[5][W_WIDTH_UNIT], U2_PX);
        assert_eq!(out.records[5][W_WIDTH_VALUE], 0);
    }

    #[test]
    fn sst1_string_pools_cover_all_four_interners_and_roundtrip() {
        let rules = table(&[class_rule(
            "pools",
            &[
                ("background-image", "url(\"a.png\")"),
                ("font-family", "\"Test Font\", monospace"),
                ("animation", "spin 1s linear"),
                ("transition", "opacity 0.3s ease"),
            ],
            0.0,
        )]);
        let tree_bytes = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "pools", vec![], vec![]),
            ],
        );
        let tree = decode_tree(&tree_bytes).unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(out.errors, vec![NODE_ERR_NONE, NODE_ERR_NONE]);
        assert_eq!(out.side_tables.resources, vec!["a.png".to_string()]);
        assert_eq!(out.side_tables.font_families, vec!["\"Test Font\", monospace".to_string()]);
        assert_eq!(out.side_tables.keyframes, vec!["spin".to_string()]);
        assert_eq!(out.side_tables.properties, vec!["opacity".to_string()]);
        let bytes = crate::side_tables::serialize_side_tables(&out.side_tables);
        let decoded = crate::side_tables::decode_side_tables(&bytes).expect("decode SST1 v2");
        assert_eq!(decoded, out.side_tables);
    }

    #[test]
    fn mid_emit_error_rolls_back_string_pools() {
        let rules = table(&[class_rule(
            "orphan",
            &[
                ("background-image", "url(\"orphan.png\")"),
                ("font-family", "Arial"),
                ("animation", "spin 1s linear"),
                ("transition", "opacity 0.3s ease"),
                ("background-repeat", "bogus"),
            ],
            0.0,
        )]);
        let tree_bytes = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "orphan", vec![], vec![]),
            ],
        );
        let tree = decode_tree(&tree_bytes).unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(out.errors[1], NODE_ERR_NON_REPRESENTABLE);
        assert!(out.side_tables.resources.is_empty(), "resource pool rolled back");
        assert!(out.side_tables.font_families.is_empty(), "fontFamilies pool rolled back");
        assert!(out.side_tables.keyframes.is_empty(), "keyframes pool rolled back");
        assert!(out.side_tables.properties.is_empty(), "properties pool rolled back");
        assert!(out.side_tables.gradients.is_empty());
        assert!(out.side_tables.background_layers.is_empty());
    }

    #[test]
    fn normalize_property_name_and_important() {
        assert_eq!(normalize_property_name("backgroundColor"), "background-color");
        assert_eq!(normalize_property_name("-webkit-text-stroke"), "text-stroke");
        assert_eq!(normalize_property_name("word-wrap"), "overflow-wrap");
        assert_eq!(normalize_property_name("--myVar"), "--myVar");
        assert_eq!(split_important(" 1px  solid ", false), ("1px  solid".to_string(), false));
        assert_eq!(split_important("red !important", false), ("red".to_string(), true));
    }

    #[test]
    fn supported_value_families_resolve_without_row_error() {
        let rules = table(&[
            class_rule("hsl", &[("color", "hsl(120 100% 50%)")], 0.0),
            class_rule("mix", &[("color", "color-mix(in srgb, red 50%, blue)")], 1.0),
            class_rule("radial", &[("background-image", "radial-gradient(circle, #ff0000, #0000ff)")], 2.0),
            class_rule("conic", &[("background-image", "conic-gradient(red, blue)")], 3.0),
            class_rule("obj3", &[("object-position", "left 10px top")], 4.0),
            class_rule("obj4", &[("object-position", "left 10px top 20px")], 5.0),
            class_rule("hslstop", &[("background-image", "linear-gradient(90deg, hsl(0 100% 50%), blue)")], 6.0),
            class_rule("hslshadow", &[("box-shadow", "1px 1px hsl(0 100% 50%)")], 7.0),
            class_rule("hslborder", &[("border", "1px solid hsl(0 100% 50%)")], 8.0),
            class_rule("ok", &[("color", "#00ff00")], 9.0),
        ]);
        let tree_bytes = encode_tree_for_test(
            1000.0,
            800.0,
            16.0,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "hsl", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "mix", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "radial", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "conic", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "obj3", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "obj4", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "hslstop", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "hslshadow", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "hslborder", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok", vec![], vec![]),
            ],
        );
        let tree = decode_tree(&tree_bytes).unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(out.errors[0], NODE_ERR_NONE);
        for idx in 1..=10 {
            assert_eq!(out.errors[idx], NODE_ERR_NONE, "node {idx} resolves");
        }
        assert_eq!(out.resolved_nodes, 10);
        // hsl(120 100% 50%) = pure green.
        assert_eq!(out.records[1][W_COLOR_R], 0);
        assert_eq!(out.records[1][W_COLOR_G], 0x3f800000);
        assert_eq!(out.records[1][W_COLOR_B], 0);
        // color-mix(in srgb, red 50%, blue) = rgb(0.5, 0, 0.5).
        let half = (0.5f32).to_bits();
        assert_eq!(out.records[2][W_COLOR_R], half);
        assert_eq!(out.records[2][W_COLOR_B], half);
    }

    #[test]
    fn env_functions_resolve_safe_area_and_fail_closed_for_unknown_without_fallback() {
        let rules = table(&[
            class_rule("envcalc", &[("padding-left", "calc(10px + env(safe-area-inset-left))")], 0.0),
            class_rule("envfallback", &[("padding-left", "env(unknown-var, 12px)")], 1.0),
            class_rule("envpad", &[("padding", "env(unknown-var, 12px)")], 2.0),
            class_rule("envfilter", &[("filter", "blur(env(safe-area-inset-left))")], 3.0),
            class_rule("envbackdrop", &[("backdrop-filter", "blur(env(unknown-var, 4px))")], 4.0),
            class_rule("envshadow", &[("box-shadow", "1px 1px calc(5px + env(safe-area-inset-left))")], 5.0),
            class_rule("envtransform", &[("transform", "translateX(calc(5px + env(safe-area-inset-left)))")], 6.0),
            class_rule("envclip", &[("clip-path", "inset(calc(5px + env(safe-area-inset-left)))")], 7.0),
            class_rule("envobj", &[("object-position", "calc(10px + env(safe-area-inset-left)) 25%")], 8.0),
            class_rule("envfont", &[("font-size", "calc(5px + env(safe-area-inset-left))")], 9.0),
            class_rule("envvar", &[("--x", "env(unknown-var, 12px)"), ("padding-left", "var(--x)")], 10.0),
            class_rule("unused", &[("--x", "env(unknown-var, 12px)"), ("color", "#00ff00")], 11.0),
            class_rule("ok", &[("color", "#ff0000")], 12.0),
            class_rule("nofb", &[("padding-left", "env(no-such-var)")], 13.0),
            class_rule("nofb-var", &[("--x", "env(no-such-var)"), ("padding-left", "var(--x)")], 14.0),
            class_rule("nofb-nested", &[("padding-left", "env(a, env(no-such-var))")], 15.0),
            class_rule("nested", &[("padding-left", "env(a, env(safe-area-inset-top, 7px))")], 16.0),
        ]);
        let tree_bytes = encode_tree_with_safe_area_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            Some([47.0, 5.0, 34.0, 2.0]),
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envcalc", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envfallback", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envpad", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envfilter", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envbackdrop", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envshadow", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envtransform", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envclip", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envobj", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envfont", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "envvar", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "unused", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "nofb", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "nofb-var", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "nofb-nested", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "", "nested", vec![], vec![]),
            ],
            &[],
        );
        let tree = decode_tree(&tree_bytes).unwrap();
        let out = resolve_all(&rules, &tree);
        for idx in 0..=13 {
            assert_eq!(out.errors[idx], NODE_ERR_NONE, "node {idx} resolves");
        }
        for idx in 14..=16 {
            assert_eq!(out.errors[idx], NODE_ERR_UNSUPPORTED, "node {idx} must fail closed");
            assert!(out.records[idx].iter().all(|&w| w == 0), "node {idx} record must be zeroed");
        }
        assert_eq!(out.resolved_nodes, 14);
        let px = |v: f32| v.to_bits();
        assert_eq!(out.records[1][W_PADDING_LEFT_UNIT], U2_PX);
        assert_eq!(out.records[1][W_PADDING_LEFT_VALUE], px(12.0), "calc(10px + 2px)");
        assert_eq!(out.records[2][W_PADDING_LEFT_VALUE], px(12.0), "fallback 12px");
        assert_eq!(out.records[3][W_PADDING_LEFT_VALUE], px(12.0), "padding shorthand");
        assert_eq!(out.records[11][W_PADDING_LEFT_VALUE], px(12.0), "var() -> env fallback");
        assert_eq!(out.records[17][W_PADDING_LEFT_VALUE], px(47.0), "nested fallback known inset");
        assert_eq!(out.records[10][W_FONT_SIZE_VALUE], px(7.0), "font-size calc(5px + 2px)");
        assert_eq!(out.side_tables.filters[0].steps[0].kind, 1, "blur filter step");
        assert_eq!(out.side_tables.filters[0].steps[0].value, 2.0);
        assert_eq!(out.side_tables.clip_shapes[0].inset_top.value, 5.0);
        assert!(
            out.side_tables.images.iter().any(|r| {
                r.object_position_x.value == 10.0 && r.object_position_y.value == 25.0
            }),
            "object-position calc env resolves at emit time with zero insets"
        );
        assert_eq!(out.side_tables.shadows[0].layers[0].blur, 7.0);
        assert_eq!(out.side_tables.transforms[0].matrix[4], 7.0);
        assert_eq!(out.records[12][W_COLOR_R], 0, "unreferenced custom prop env stays error 0");
    }

    #[test]
    fn pseudo_nodes_resolve_from_pseudo_rules_and_inherit_from_origin() {
        let rules = table(&[
            class_rule(
                "card",
                &[
                    ("color", "#ff0000"),
                    ("font-size", "20px"),
                    ("--accent", "#00ff00"),
                    ("padding-left", "3px"),
                ],
                0.0,
            ),
            pseudo_class_rule(
                "card",
                "::before",
                &[
                    ("display", "inline"),
                    ("content", "\"x\""),
                    ("color", "var(--accent)"),
                ],
                1.0,
            ),
            pseudo_class_rule(
                "card",
                "::after",
                &[("background-image", "linear-gradient(red, blue)"), ("width", "2em")],
                2.0,
            ),
            pseudo_class_rule(
                "card",
                "::marker",
                &[("padding-left", "env(unknown-var, 12px)")],
                3.0,
            ),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (
                0,
                KIND_ELEMENT,
                0,
                0,
                "DIV",
                "",
                "card",
                vec![],
                vec![("padding-left", "7px", false)],
            ),
        ];
        let tree = decode_tree(&encode_tree_with_pseudos_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            &nodes,
            &[
                (1, "::before"),
                (1, "::after"),
                (1, "::first-line"),
                (1, "::marker"),
            ],
        ))
        .unwrap();
        let out = resolve_all(&rules, &tree);
        // 0 document, 1 card, 2 ::before, 3 ::after, 4 ::first-line
        // (no matching rule -> unresolved), 5 ::marker (env fallback resolves).
        assert_eq!(out.errors, vec![0, 0, 0, 0, 0, 0]);
        assert_eq!(out.resolved_nodes, 4, "card + ::before + ::after + ::marker");
        assert!(out.records[4].iter().all(|&w| w == 0), "unmatched pseudo row stays zeroed");
        assert_eq!(out.records[5][W_PADDING_LEFT_UNIT], U2_PX);
        assert_eq!(out.records[5][W_PADDING_LEFT_VALUE], 12.0f32.to_bits());

        let card = out.records[1];
        assert_eq!(card[W_PADDING_LEFT_VALUE], 0x40e00000, "inline padding 7px");
        let before = out.records[2];
        assert_eq!(before[W_DISPLAY], 3, "pseudo rule display: inline");
        assert_eq!(
            before[W_FONT_SIZE_VALUE], card[W_FONT_SIZE_VALUE],
            "::before inherits font-size from origin"
        );
        assert_eq!(before[W_COLOR_R], 0, "color var(--accent) green r");
        assert_eq!(before[W_COLOR_G], 0x3f800000, "color var(--accent) green g");
        assert_eq!(before[W_COLOR_B], 0, "color var(--accent) green b");
        assert_eq!(
            before[W_PADDING_LEFT_VALUE], 0,
            "origin inline padding is not applied to the pseudo element"
        );
        assert_eq!(
            card[W_FONT_SIZE_VALUE], 0x41a00000,
            "origin font-size 20px"
        );

        let after = out.records[3];
        assert_eq!(after[W_WIDTH_UNIT], U2_PX, "width 2em resolves to px");
        assert_eq!(
            after[W_COLOR_R], 0x3f800000,
            "::after inherits origin red color"
        );
        assert_eq!(
            after[W_FONT_SIZE_VALUE], card[W_FONT_SIZE_VALUE],
            "::after inherits font-size"
        );
        assert_eq!(after[W_WIDTH_VALUE], 0x42200000, "2em @ origin 20px = 40px");
        assert!(
            !out.side_tables.gradients.is_empty(),
            "::after background gradient emits a side row"
        );
        assert!(
            !out.side_tables.background_layers.is_empty(),
            "::after background layers emits a side row"
        );

        // Determinism: resolving the same tree twice yields identical output.
        let out2 = resolve_all(&rules, &tree);
        assert_eq!(out.records, out2.records);
        assert_eq!(out.errors, out2.errors);
        assert_eq!(out.side_tables, out2.side_tables);
    }

    #[test]
    fn pseudo_nodes_fail_closed_when_origin_row_failed_closed() {
        let rules = table(&[
            class_rule("env-parent", &[("color", "env(no-such-var)")], 0.0),
            pseudo_class_rule("env-parent", "::before", &[("display", "inline")], 1.0),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "env-parent", vec![], vec![]),
        ];
        let tree = decode_tree(&encode_tree_with_pseudos_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            &nodes,
            &[(1, "::before")],
        ))
        .unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(out.errors, vec![0, NODE_ERR_UNSUPPORTED, NODE_ERR_UNSUPPORTED]);
        assert!(out.records[1].iter().all(|&w| w == 0), "origin row zeroed");
        assert!(
            out.records[2].iter().all(|&w| w == 0),
            "pseudo inheriting from a failed origin row fails closed"
        );
        assert_eq!(out.resolved_nodes, 0);
    }

    #[test]
    fn extras_only_declarations_fail_closed_and_invalid_values_drop_like_js() {
        let rules = table(&[
            class_rule(
                "ok-defaults",
                &[
                    ("mix-blend-mode", "normal"),
                    ("isolation", "auto"),
                    ("text-decoration", "none"),
                    ("outline", "none"),
                    ("border-top-left-radius", "4px"),
                    ("background-clip", "content-box"),
                    ("text-fill-color", "#ffffff"),
                ],
                0.0,
            ),
            class_rule("ok-outline-zero", &[("outline-width", "0px")], 1.0),
            class_rule("ok-radius-calc", &[("border-radius", "calc(4px + 2px)")], 2.0),
            class_rule("ok-invalid-blend", &[("mix-blend-mode", "bogus")], 3.0),
            class_rule("ok-invalid-iso", &[("isolation", "bogus")], 4.0),
            class_rule("ok-invalid-deco", &[("text-decoration", "wavy")], 5.0),
            class_rule("ok-dup-deco", &[("text-decoration", "underline underline")], 6.0),
            class_rule("bad-blend", &[("mix-blend-mode", "multiply")], 7.0),
            class_rule("bad-iso", &[("isolation", "isolate")], 8.0),
            class_rule("bad-deco-underline", &[("text-decoration", "underline")], 9.0),
            class_rule("bad-deco-lt", &[("text-decoration", "line-through")], 10.0),
            class_rule("bad-deco-both", &[("text-decoration", "underline line-through")], 11.0),
            class_rule("bad-outline", &[("outline", "2px solid red")], 12.0),
            class_rule("bad-outline-style", &[("outline-style", "solid")], 13.0),
            class_rule("bad-outline-width", &[("outline-width", "2px")], 14.0),
            class_rule("bad-radius-pct", &[("border-top-left-radius", "50%")], 15.0),
            class_rule("bad-radius-short-pct", &[("border-radius", "10%")], 16.0),
            class_rule("bad-radius-calc-pct", &[("border-radius", "calc(10% + 2px)")], 17.0),
            class_rule("bad-bgclip-text", &[("background-clip", "text")], 18.0),
            class_rule("bad-bgclip-list", &[("background-clip", "border-box, text")], 19.0),
            class_rule(
                "bad-text-gradient",
                &[("text-gradient", "linear-gradient(red, blue)")],
                20.0,
            ),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok-defaults", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok-outline-zero", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok-radius-calc", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok-invalid-blend", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok-invalid-iso", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok-invalid-deco", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ok-dup-deco", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-blend", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-iso", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-deco-underline", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-deco-lt", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-deco-both", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-outline", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-outline-style", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-outline-width", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-radius-pct", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-radius-short-pct", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-radius-calc-pct", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-bgclip-text", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-bgclip-list", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "bad-text-gradient", vec![], vec![]),
        ];
        let tree = decode_tree(&encode_tree_for_test(1000.0, 800.0, 16.0, &nodes)).unwrap();
        let out = resolve_all(&rules, &tree);
        for idx in 1..=7 {
            assert_eq!(out.errors[idx], NODE_ERR_NONE, "ok node {idx} resolves");
        }
        // `background-clip: border-box, text` is invalid for the JS resolver's
        // single-keyword validator too, so it is dropped with error 0.
        assert_eq!(out.errors[20], NODE_ERR_NONE, "invalid background-clip list drops like JS");
        for idx in 8..=19 {
            assert_eq!(out.errors[idx], NODE_ERR_UNSUPPORTED, "extras-only node {idx} fails closed");
            assert!(out.records[idx].iter().all(|&w| w == 0), "errored row {idx} stays zeroed");
        }
        assert_eq!(out.errors[21], NODE_ERR_UNSUPPORTED, "text-gradient fails closed");
        assert!(out.records[21].iter().all(|&w| w == 0), "errored row 21 stays zeroed");
        assert_eq!(out.resolved_nodes, 8);
    }

    #[test]
    fn rev3_lifts_background_clip_text_into_word_126_bit_20() {
        let rules = table(&[
            class_rule("clip", &[("background-clip", "text")], 0.0),
            class_rule(
                "clip-fill",
                &[("background-clip", "text"), ("text-fill-color", "#112233")],
                1.0,
            ),
            class_rule("plain", &[("color", "#445566")], 2.0),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "clip", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "clip-fill", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "plain", vec![], vec![]),
        ];
        let rev3_tree = decode_tree(&encode_tree_with_flags_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3,
            &nodes,
        ))
        .unwrap();
        assert_eq!(rev3_tree.schema_rev, 3);
        let out = resolve_all(&rules, &rev3_tree);
        assert_eq!(out.errors, vec![NODE_ERR_NONE; 4], "rev3 resolves background-clip:text");
        let clip = &out.records[1];
        assert_eq!(clip[W_SCHEMA_REV], STYLE_SCHEMA_REV_3, "clip row emits rev3");
        assert_ne!(clip[W_EXTRAS_FLAGS] & EXTRAS_BACKGROUND_CLIP_TEXT_BIT, 0, "bit 20 set");
        assert_eq!(clip[W_EXTRAS_REF], 0, "no textGradient ref");
        let clip_fill = &out.records[2];
        assert_eq!(clip_fill[W_SCHEMA_REV], STYLE_SCHEMA_REV_3);
        assert_ne!(clip_fill[W_EXTRAS_FLAGS] & EXTRAS_BACKGROUND_CLIP_TEXT_BIT, 0);
        // Extras-free rows under a rev3 tree stay byte-identical rev1.
        let plain = &out.records[3];
        assert_eq!(plain[W_SCHEMA_REV], STYLE_SCHEMA_REV_1, "plain row stays rev1");
        assert_eq!(plain[W_EXTRAS_FLAGS], 0);
        assert_eq!(plain[W_EXTRAS_REF], 0);
        let opts = ValidateOptions { gradient_registry_size: Some(0), ..ValidateOptions::default() };
        let decoded = validate_style_record(clip, &opts).expect("rev3 row validates");
        assert_eq!(decoded.schema_rev, 3);
        assert!(decoded.background_clip_text);
        let decoded_plain = validate_style_record(plain, &opts).expect("rev1 row validates");
        assert_eq!(decoded_plain.schema_rev, 1);
        assert!(!decoded_plain.background_clip_text);

        // Rev2 keeps failing closed: same fixture under a rev2 tree.
        let rev2_tree = decode_tree(&encode_tree_with_flags_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2,
            &nodes,
        ))
        .unwrap();
        let out2 = resolve_all(&rules, &rev2_tree);
        assert_eq!(out2.errors[1], NODE_ERR_UNSUPPORTED, "rev2 background-clip:text stays fail-closed");
        assert!(out2.records[1].iter().all(|&w| w == 0), "rev2 clip row zeroed");
        assert_eq!(out2.errors[3], NODE_ERR_NONE);
    }

    #[test]
    fn selection_pseudo_fails_closed_while_other_pseudos_resolve() {
        let rules = table(&[
            class_rule("sel", &[("color", "#0000ff")], 0.0),
            pseudo_class_rule("sel", "::selection", &[("color", "#ff0000")], 1.0),
            pseudo_class_rule("sel", "::before", &[("color", "#00ff00")], 2.0),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "sel", vec![], vec![]),
        ];
        let tree = decode_tree(&encode_tree_with_pseudos_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS,
            &nodes,
            &[(1, "::selection"), (1, "::before")],
        ))
        .unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(out.errors, vec![0, 0, NODE_ERR_UNSUPPORTED, 0]);
        assert!(out.records[2].iter().all(|&w| w == 0), "::selection row zeroed");
        assert_eq!(out.records[1][W_COLOR_B], 0x3f800000, "origin resolves blue");
        assert_eq!(out.records[3][W_COLOR_G], 0x3f800000, "::before resolves green");
        assert_eq!(out.resolved_nodes, 2, "origin + ::before rows resolve");
    }

    #[test]
    fn gap_words_order_align_content_aspect_ratio_and_vertical_align_keyword() {
        let rules = table(&[
            class_rule(
                "gap",
                &[
                    ("order", "3"),
                    ("align-content", "space-between"),
                    ("aspect-ratio", "16 / 9"),
                    ("vertical-align", "text-bottom"),
                    ("align-self", "center"),
                ],
                0.0,
            ),
            class_rule(
                "neg",
                &[
                    ("order", "-2"),
                    ("align-content", "bogus"),
                    ("aspect-ratio", "auto"),
                    ("vertical-align", "2px"),
                ],
                1.0,
            ),
            class_rule("ratio-and", &[("aspect-ratio", "auto && 3 / 4")], 2.0),
            class_rule("ratio-zero", &[("aspect-ratio", "16 / 0")], 3.0),
            class_rule("va-sub", &[("vertical-align", "sub")], 4.0),
            class_rule("order-float", &[("order", "2.9")], 5.0),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "gap", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "neg", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ratio-and", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "ratio-zero", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "va-sub", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "order-float", vec![], vec![]),
        ];
        let tree = decode_tree(&encode_tree_with_flags_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1,
            &nodes,
        ))
        .unwrap();
        let out = resolve_all(&rules, &tree);
        assert!(out.errors.iter().all(|&e| e == NODE_ERR_NONE), "errors: {:?}", out.errors);

        let gap = out.records[1];
        assert_eq!(gap[W_ORDER_KIND], ORDER_KIND_INTEGER);
        assert_eq!(gap[W_ORDER_VALUE], 3);
        assert_eq!(gap[W_ALIGN_CONTENT], lookup(V2_ALIGNMENT, "space-between").unwrap());
        assert_eq!(gap[W_ALIGN_SELF], lookup(V2_ALIGNMENT, "center").unwrap());
        assert_eq!(gap[W_ASPECT_RATIO_KIND], ASPECT_RATIO_KIND_RATIO);
        assert_eq!(
            f32::from_bits(gap[W_ASPECT_RATIO_VALUE]),
            (16.0_f64 / 9.0) as f32
        );
        assert_eq!(gap[W_VERTICAL_ALIGN], 6, "text-bottom keyword code");
        assert_eq!(gap[W_VERTICAL_ALIGN_UNIT], 0, "keyword leaves rev1 unit unset");
        assert_eq!(gap[W_VERTICAL_ALIGN_VALUE], 0, "keyword leaves rev1 value unset");

        let neg = out.records[2];
        assert_eq!(neg[W_ORDER_KIND], ORDER_KIND_INTEGER);
        assert_eq!(neg[W_ORDER_VALUE], (-2i32) as u32);
        assert_eq!(neg[W_ALIGN_CONTENT], 0, "invalid align-content stays unset");
        assert_eq!(neg[W_ASPECT_RATIO_KIND], 0, "aspect-ratio: auto stays unset");
        assert_eq!(neg[W_ASPECT_RATIO_VALUE], 0);
        assert_eq!(neg[W_VERTICAL_ALIGN], 0, "numeric vertical-align stays off word 85");
        assert_eq!(neg[W_VERTICAL_ALIGN_UNIT], VA_UNIT_PX);
        assert_eq!(f32::from_bits(neg[W_VERTICAL_ALIGN_VALUE]), 2.0);

        let ratio_and = out.records[3];
        assert_eq!(ratio_and[W_ASPECT_RATIO_KIND], ASPECT_RATIO_KIND_RATIO);
        assert_eq!(ratio_and[W_ASPECT_RATIO_VALUE], 0.75f32.to_bits());
        let ratio_zero = out.records[4];
        assert_eq!(ratio_zero[W_ASPECT_RATIO_KIND], 0);
        assert_eq!(ratio_zero[W_ASPECT_RATIO_VALUE], 0);
        assert_eq!(out.records[5][W_VERTICAL_ALIGN], 7, "sub keyword code");
        assert_eq!(out.records[6][W_ORDER_VALUE], 2, "fractional order truncates toward zero");
    }

    #[test]
    fn grid_style_baseline_keywords_now_representable_in_v2_alignment() {
        let rules = table(&[
            class_rule(
                "grid-baseline",
                &[
                    ("display", "grid"),
                    ("justify-items", "first baseline"),
                    ("align-self", "last baseline"),
                    ("align-content", "flex-end"),
                ],
                0.0,
            ),
            class_rule("block-baseline", &[("align-self", "last baseline")], 1.0),
            class_rule(
                "grid-valid",
                &[
                    ("display", "grid"),
                    ("justify-items", "center"),
                    ("align-self", "end"),
                    ("justify-self", "start"),
                ],
                2.0,
            ),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "grid-baseline", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "block-baseline", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "grid-valid", vec![], vec![]),
        ];
        let tree = decode_tree(&encode_tree_with_flags_for_test(
            1000.0,
            800.0,
            16.0,
            TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1,
            &nodes,
        ))
        .unwrap();
        let out = resolve_all(&rules, &tree);
        assert_eq!(
            out.errors,
            vec![NODE_ERR_NONE, NODE_ERR_NONE, NODE_ERR_NONE, NODE_ERR_NONE],
            "first/last baseline grid alignment maps onto V2_ALIGNMENT codes 23/24"
        );
        let baseline = out.records[1];
        assert_eq!(baseline[W_JUSTIFY_ITEMS], 23, "justify-items first baseline -> code 23");
        assert_eq!(baseline[W_ALIGN_SELF], 24, "align-self last baseline -> code 24");
        assert_eq!(baseline[W_ALIGN_CONTENT], lookup(V2_ALIGNMENT, "flex-end").unwrap());
        let block = out.records[2];
        assert_eq!(block[W_ALIGN_SELF], 24, "block align-self last baseline -> code 24");
        let valid = out.records[3];
        assert_eq!(valid[W_JUSTIFY_ITEMS], lookup(V2_ALIGNMENT, "center").unwrap());
        assert_eq!(valid[W_ALIGN_SELF], lookup(V2_ALIGNMENT, "end").unwrap());
        assert_eq!(valid[W_JUSTIFY_SELF], lookup(V2_ALIGNMENT, "start").unwrap());
        assert_eq!(valid[W_ALIGN_CONTENT], 0, "align-content not declared");
    }

    #[test]
    fn images_word_119_emitted_only_for_paint_relevant_nodes() {
        let rules = table(&[
            class_rule("shadow-only", &[("box-shadow", "1px 1px 2px red")], 0.0),
            class_rule("filter-only", &[("filter", "blur(2px)")], 1.0),
            class_rule("fit-cover", &[("object-fit", "cover")], 2.0),
            class_rule(
                "pos-default",
                &[("object-fit", "fill"), ("object-position", "50% 50%")],
                3.0,
            ),
            class_rule(
                "pos-center",
                &[("object-fit", "fill"), ("object-position", "center")],
                4.0,
            ),
            class_rule("pos-nondefault", &[("object-position", "25% 75%")], 5.0),
            class_rule("url", &[("background-image", "url(\"a.png\")")], 6.0),
            class_rule(
                "url-default",
                &[
                    ("background-image", "url(\"b.png\")"),
                    ("object-fit", "fill"),
                    ("object-position", "center"),
                ],
                7.0,
            ),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "shadow-only", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "filter-only", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "fit-cover", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "pos-default", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "pos-center", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "pos-nondefault", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "url", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "url-default", vec![], vec![]),
        ];
        let tree = decode_tree(&encode_tree_for_test(1000.0, 800.0, 16.0, &nodes)).unwrap();
        let out = resolve_all(&rules, &tree);
        assert!(out.errors.iter().all(|&e| e == NODE_ERR_NONE), "errors: {:?}", out.errors);
        assert_eq!(out.records[1][W_IMAGE_REF], 0, "box-shadow alone keeps word 119 unset");
        assert_eq!(out.records[2][W_IMAGE_REF], 0, "filter alone keeps word 119 unset");
        assert_ne!(out.records[3][W_IMAGE_REF], 0, "object-fit: cover emits images row");
        assert_eq!(out.records[4][W_IMAGE_REF], 0, "default object-fit/object-position keeps word 119 unset");
        assert_eq!(out.records[5][W_IMAGE_REF], 0, "object-position: center is the default axis");
        assert_ne!(out.records[6][W_IMAGE_REF], 0, "non-default object-position emits images row");
        assert_ne!(out.records[7][W_IMAGE_REF], 0, "single image url emits images row");
        assert_ne!(out.records[8][W_IMAGE_REF], 0, "single url emits images row even with default fit/position");
        assert_eq!(out.side_tables.images.len(), 4, "four paint-relevant images rows interned");
        let cover_row = &out.side_tables.images[(out.records[3][W_IMAGE_REF] - 1) as usize];
        assert_eq!(cover_row.object_fit, OBJECT_FIT_COVER, "object-fit: cover row uses cover code");
    }

    #[test]
    fn m479_z_index_kind_auto_for_unset_and_auto_integer_for_explicit() {
        let rules = table(&[
            class_rule("plain", &[("color", "red")], 0.0),
            class_rule("auto", &[("z-index", "auto")], 1.0),
            class_rule("zero", &[("z-index", "0")], 2.0),
            class_rule("pos", &[("z-index", "7")], 3.0),
            class_rule("neg", &[("z-index", "-3")], 4.0),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "plain", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "auto", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "zero", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "pos", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "neg", vec![], vec![]),
        ];
        let tree = decode_tree(&encode_tree_for_test(1000.0, 800.0, 16.0, &nodes)).unwrap();
        let out = resolve_all(&rules, &tree);
        assert!(out.errors.iter().all(|&e| e == NODE_ERR_NONE), "errors: {:?}", out.errors);
        assert_eq!(out.records[1][W_Z_INDEX_KIND], Z_KIND_AUTO, "unset z-index kind auto");
        assert_eq!(out.records[1][W_Z_INDEX_VALUE], 0);
        assert_eq!(out.records[2][W_Z_INDEX_KIND], Z_KIND_AUTO, "z-index:auto kind auto");
        assert_eq!(out.records[2][W_Z_INDEX_VALUE], 0);
        assert_eq!(out.records[3][W_Z_INDEX_KIND], Z_KIND_INTEGER, "explicit z-index:0 kind integer");
        assert_eq!(out.records[3][W_Z_INDEX_VALUE], 0);
        assert_eq!(out.records[4][W_Z_INDEX_KIND], Z_KIND_INTEGER, "z-index:7 kind integer");
        assert_eq!(out.records[4][W_Z_INDEX_VALUE], 7);
        assert_eq!(out.records[5][W_Z_INDEX_KIND], Z_KIND_INTEGER, "z-index:-3 kind integer");
        assert_eq!(out.records[5][W_Z_INDEX_VALUE], (-3i32) as u32);
    }

    #[test]
    fn m479_border_none_width_zero_and_explicit_width_kept() {
        let rules = table(&[
            class_rule("none", &[("border", "none")], 0.0),
            class_rule("none-width", &[("border", "none"), ("border-width", "2px")], 1.0),
            class_rule("solid", &[("border", "solid")], 2.0),
            class_rule("left-width-only", &[("border-left-width", "2px")], 3.0),
            class_rule("top-none", &[("border", "none"), ("border-top", "solid")], 4.0),
            class_rule("style-none", &[("border-style", "none"), ("border-width", "2px")], 5.0),
        ]);
        let nodes = [
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "none", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "none-width", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "solid", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "left-width-only", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "top-none", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "style-none", vec![], vec![]),
        ];
        let tree = decode_tree(&encode_tree_for_test(1000.0, 800.0, 16.0, &nodes)).unwrap();
        let out = resolve_all(&rules, &tree);
        assert!(out.errors.iter().all(|&e| e == NODE_ERR_NONE), "errors: {:?}", out.errors);
        for word in [
            W_BORDER_TOP_WIDTH_VALUE,
            W_BORDER_RIGHT_WIDTH_VALUE,
            W_BORDER_BOTTOM_WIDTH_VALUE,
            W_BORDER_LEFT_WIDTH_VALUE,
        ] {
            assert_eq!(out.records[1][word], 0, "border: none width word {word} is 0");
        }
        assert_eq!(out.records[1][W_BORDER_TOP_WIDTH_UNIT], U2_PX, "border: none keeps px unit");
        assert_eq!(
            out.records[2][W_BORDER_TOP_WIDTH_VALUE],
            2.0f32.to_bits(),
            "border: none; border-width: 2px keeps the explicit width"
        );
        assert_eq!(
            out.records[3][W_BORDER_TOP_WIDTH_VALUE],
            3.0f32.to_bits(),
            "border: solid keeps the medium 3px width"
        );
        assert_eq!(
            out.records[4][W_BORDER_LEFT_WIDTH_VALUE],
            2.0f32.to_bits(),
            "border-left-width alone keeps the explicit width"
        );
        assert_eq!(
            out.records[4][W_BORDER_TOP_WIDTH_VALUE],
            0,
            "undeclared sides stay 0"
        );
        assert_eq!(
            out.records[5][W_BORDER_TOP_WIDTH_VALUE],
            3.0f32.to_bits(),
            "border: none; border-top: solid keeps top medium 3px"
        );
        assert_eq!(
            out.records[5][W_BORDER_BOTTOM_WIDTH_VALUE],
            0,
            "border: none; border-top: solid zeroes the other none sides"
        );
        assert_eq!(
            out.records[6][W_BORDER_TOP_WIDTH_VALUE],
            2.0f32.to_bits(),
            "border-style: none; border-width: 2px keeps the explicit width"
        );
    }

    fn m971_compound_rule(
        tag: u8,
        name: &str,
        extra: Option<(&str, u8)>,
        decls: &[(&str, &str)],
        order: f64,
    ) -> Vec<u8> {
        let mut w = Vec::new();
        w.push(1);
        enc_spec(&mut w, [0, 2, 0]);
        enc_str(&mut w, "div.m971-fixture[data-selector=\"long-enough-selector-text\"]");
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(2);
        enc_spec(&mut w, [0, 2, 0]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(3);
        enc_spec(&mut w, [0, 2, 0]);
        w.push(0);
        w.extend_from_slice(&1u32.to_le_bytes());
        w.push(tag);
        enc_spec(&mut w, [0, 1, 0]);
        enc_str(&mut w, name);
        if tag == 8 {
            let (val, op) = extra.unwrap_or(("", 0));
            w.push(op);
            if op != 0 {
                w.push(1);
                enc_str(&mut w, val);
            } else {
                w.push(0);
            }
            w.push(0);
        }
        w.extend_from_slice(&0u32.to_le_bytes());
        w.extend_from_slice(&(decls.len() as u32).to_le_bytes());
        for (prop, value) in decls {
            enc_str(&mut w, prop);
            enc_str(&mut w, value);
            w.push(0);
        }
        w.push(0);
        enc_spec(&mut w, [0, 2, 0]);
        w.extend_from_slice(&order.to_le_bytes());
        w.push(0);
        w.push(0);
        w.push(0);
        w
    }

    fn m971_attr_rule(attr_name: &str, prop: &str, val: &str, order: f64) -> Vec<u8> {
        m971_compound_rule(8, attr_name, Some(("on", 1)), &[(prop, val)], order)
    }

    fn m971_cache(table: &RuleTable, tree: &Tree) -> ResolveCache {
        let (_, matched, entries) = resolve_all_full(table, tree);
        ResolveCache {
            header: header_key(tree),
            node_fp: node_fingerprints(tree),
            stable_fp: stable_parent_fingerprints(tree, rule_table_has_attr_selector(table)),
            matched,
            entries,
        }
    }

    fn m971_inline_tree(
        parent_inline: Vec<(&str, &str, bool)>,
        child_inline: Vec<(&str, &str, bool)>,
        data_k: &str,
        attrs_parent: &[(&str, &str)],
    ) -> Vec<u8> {
        let mut p_attrs = vec![("data-k", data_k)];
        for (k, v) in attrs_parent {
            p_attrs.push((k, v));
        }
        let flags = TREE_FLAG_UA_DEFAULTS
            | TREE_FLAG_SCHEMA_REV1
            | TREE_FLAG_SCHEMA_REV2
            | TREE_FLAG_SCHEMA_REV3;
        crate::tree::encode_tree_with_context_for_test(
            1000.0,
            800.0,
            16.0,
            flags,
            None,
            None,
            &[
                (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
                (0, KIND_ELEMENT, 0, 0, "DIV", "p", "p", p_attrs, parent_inline),
                (1, KIND_ELEMENT, 0, 0, "DIV", "", "c", vec![], child_inline.clone()),
                (2, KIND_ELEMENT, 0, 0, "SPAN", "", "leaf", vec![], child_inline),
            ],
            &[],
        )
    }

    #[test]
    fn m971_rule_table_attr_selector_only_matches_style() {
        let t1 = table(&[
            m971_attr_rule("data-k", "color", "#111111", 0.0),
            m971_compound_rule(8, "type", None, &[("color", "#222222")], 1.0),
        ]);
        assert!(!rule_table_has_attr_selector(&t1), "[data-k]/[type] must not gate inline mode");

        for name in ["style", "STYLE", "Style", "svg|style", "ns|STYLE"] {
            let t2 = table(&[m971_attr_rule(name, "color", "#111111", 0.0)]);
            assert!(rule_table_has_attr_selector(&t2), "{name} must match style attr selector");
        }
        for name in ["data-style", "mystyle", "|data-style"] {
            let t3 = table(&[m971_attr_rule(name, "color", "#111111", 0.0)]);
            assert!(!rule_table_has_attr_selector(&t3), "{name} must not match style attr selector");
        }
    }

    #[test]
    fn m971_exact_inherit_guard_narrowing() {
        assert!(decl_forces_wide_inherit_fallback("all", "10px", false));
        assert!(decl_forces_wide_inherit_fallback("margin", " inherit ", false));
        assert!(decl_forces_wide_inherit_fallback("MARGIN-TOP", "INHERIT !important", false));
        assert!(decl_forces_wide_inherit_fallback("margin-left", "inherit", true));
        assert!(!decl_forces_wide_inherit_fallback("margin-top", "unset", false));
        assert!(!decl_forces_wide_inherit_fallback("margin-top", "revert", false));
        assert!(!decl_forces_wide_inherit_fallback("margin-top", "revert-layer", false));
        assert!(decl_forces_wide_inherit_fallback("margin-top", "var(--m, inherit)", false));
        assert!(decl_forces_wide_inherit_fallback("margin-top", "  var(--m,   InHeRiT) !important  ", false));
        assert!(decl_forces_wide_inherit_fallback("margin-top", "var(--m, var(--n, inherit))", false));
        assert!(decl_forces_wide_inherit_fallback("margin-top", "var(--m, a,b,inherit)", false));
        assert!(!decl_forces_wide_inherit_fallback("margin-top", "var(--m, 7px)", false));
        assert!(!decl_forces_wide_inherit_fallback("margin-top", "var(--inherit)", false));
        assert!(!decl_forces_wide_inherit_fallback("margin-top", "var(--m, var(--inherit))", false));
        assert!(!decl_forces_wide_inherit_fallback("margin-top", "var(--m, \"inherit\")", false));
        assert!(!decl_forces_wide_inherit_fallback("margin-top", "var(--m, inherited)", false));
        assert!(!decl_forces_wide_inherit_fallback("font", "var(--f, inherit)", false));
        assert!(!decl_forces_wide_inherit_fallback("color", "var(--c, inherit)", false));
        assert!(!decl_forces_wide_inherit_fallback("content", "var(--ct, \"inherit\")", false));
        assert!(!decl_forces_wide_inherit_fallback("font", "inherit", false));
        assert!(!decl_forces_wide_inherit_fallback("color", "inherit", false));
        assert!(!decl_forces_wide_inherit_fallback("color", "unset", false));
        assert!(!decl_forces_wide_inherit_fallback("--custom", "inherit", false));
        assert!(decl_forces_wide_inherit_fallback("--m", "var(--u, inherit)", false));
        assert!(decl_forces_wide_inherit_fallback("--m", "var(--u, var(--n, inherit))", false));
        assert!(decl_forces_wide_inherit_fallback("--m", "var(--u, InHeRiT) !important", false));
        assert!(!decl_forces_wide_inherit_fallback("--m", "inherit", false));
        assert!(!decl_forces_wide_inherit_fallback("--m", "var(--u, 7px)", false));
        assert!(!decl_forces_wide_inherit_fallback("--m", "var(--u, \"inherit\")", false));
        assert!(!decl_forces_wide_inherit_fallback("--m", "var(--inherit)", false));
        assert!(!decl_forces_wide_inherit_fallback("font", "var(--f, inherit)", false));
        assert!(!decl_forces_wide_inherit_fallback("color", "var(--c, inherit)", false));
        assert!(!decl_forces_wide_inherit_fallback("content", "\"inherit\"", false));
    }

    #[test]
    fn m971_dirty_scope_with_data_attr_and_font_color_inherit_rules() {
        let rules = table(&[
            m971_attr_rule("data-k", "color", "#ff0000", 0.0),
            class_rule("c", &[("font", "inherit"), ("color", "inherit"), ("margin", "2px")], 1.0),
        ]);
        assert!(!rule_table_has_attr_selector(&rules));
        assert!(!has_wide_inherit_declarations(&rules, &decode_tree(&m971_inline_tree(
            vec![("margin-top", "10px", false)], vec![], "off", &[]
        )).unwrap()));

        // Parent margin edit (inline): child computed entries are reused (not re-resolved).
        let t1 = decode_tree(&m971_inline_tree(vec![("margin-top", "10px", false)], vec![], "off", &[])).unwrap();
        let t2 = decode_tree(&m971_inline_tree(vec![("margin-top", "24px", false)], vec![], "off", &[])).unwrap();
        assert_eq!(rule_table_has_attr_selector(&rules), false);
        assert_eq!(
            stable_parent_fingerprints(&t1, rule_table_has_attr_selector(&rules)),
            stable_parent_fingerprints(&t2, rule_table_has_attr_selector(&rules)),
        );
        let (_, _, base_entries) = resolve_all_full(&rules, &t1);
        let cache = m971_cache(&rules, &t1);
        let (out_inc, _, entries_inc) = resolve_dirty_with_cache(&rules, &t2, cache, &[1]).expect("dirty path");
        let (out_full, _, entries_full) = resolve_all_full(&rules, &t2);
        assert_eq!(out_inc.records, out_full.records);
        assert_eq!(out_inc.side_tables, out_full.side_tables);
        for i in 2..t2.nodes.len() {
            assert_eq!(
                format!("{:?}", entries_inc[i].as_ref().unwrap().effective),
                format!("{:?}", base_entries[i].as_ref().unwrap().effective),
                "child {i} entry not re-resolved on parent margin-only edit"
            );
            assert_eq!(
                format!("{:?}", entries_inc[i].as_ref().unwrap().effective),
                format!("{:?}", entries_full[i].as_ref().unwrap().effective),
                "child {i} entry must match full resolve"
            );
        }

        // Rule with margin: inherit present forces full fallback even on parent inline edit.
        let rules_inh = table(&[
            m971_attr_rule("data-k", "color", "#ff0000", 0.0),
            class_rule("c", &[("margin", "inherit")], 1.0),
        ]);
        let cache_inh = m971_cache(&rules_inh, &t1);
        assert!(resolve_dirty_with_cache(&rules_inh, &t2, cache_inh, &[1]).is_none());

        // Child inline margin: inherit or margin-top: INHERIT !important falls back to full.
        for val in ["inherit", "INHERIT !important"] {
            let c_inh = decode_tree(&m971_inline_tree(
                vec![("margin-top", "24px", false)],
                vec![("margin-top", val, false)],
                "off",
                &[],
            )).unwrap();
            let c_cache = m971_cache(&rules, &c_inh);
            assert!(resolve_dirty_with_cache(&rules, &c_inh, c_cache, &[2]).is_none());
        }

        // content: "inherit" and content: "unset" strings do NOT trigger full fallback.
        let rules_str = table(&[
            m971_attr_rule("data-k", "color", "#ff0000", 0.0),
            class_rule("c", &[("content", "\"inherit unset\""), ("font", "inherit"), ("color", "inherit")], 1.0),
        ]);
        assert!(!has_wide_inherit_declarations(&rules_str, &t2));
        let cache_str = m971_cache(&rules_str, &t1);
        assert!(resolve_dirty_with_cache(&rules_str, &t2, cache_str, &[1]).is_some());

        // [style*=margin] selector presence must keep inline declarations in stable_fp.
        let rules_style_attr = table(&[
            m971_compound_rule(8, "style", Some(("margin", 6)), &[("color", "#00ff00")], 0.0),
        ]);
        assert!(rule_table_has_attr_selector(&rules_style_attr));
        assert_ne!(
            stable_parent_fingerprints(&t1, rule_table_has_attr_selector(&rules_style_attr)),
            stable_parent_fingerprints(&t2, rule_table_has_attr_selector(&rules_style_attr)),
        );

        // [data-k] selector on parent still propagates when data-k attribute itself changes:
        // attrs are hashed in stable_parent_fingerprints, so child's [data-k] match updates.
        let t3 = decode_tree(&m971_inline_tree(
            vec![("margin-top", "10px", false)], vec![], "on", &[]
        )).unwrap();
        let cache3 = m971_cache(&rules, &t1);
        let (out_inc3, _, _) = resolve_dirty_with_cache(&rules, &t3, cache3, &[1]).expect("dirty path");
        let (out_full3, _, _) = resolve_all_full(&rules, &t3);
        assert_eq!(out_inc3.records, out_full3.records);
        assert_eq!(out_inc3.side_tables, out_full3.side_tables);
        assert_ne!(out_inc3.records[2], resolve_all_full(&rules, &t1).0.records[2], "child [data-k] must re-resolve via ancestor");
    }

    #[test]
    fn m971_var_fallback_inherit_rule_and_inline_stay_parity_with_full() {
        // 1) Inline margin-top: var(--m, inherit) on child -> fallback full resolve.
        let rules_plain = table(&[class_rule("c", &[("color", "#112233")], 0.0)]);
        let p10 = vec![("margin-top", "10px", false)];
        let p40 = vec![("margin-top", "40px", false)];
        let c_var = vec![("margin-top", "var(--m, inherit)", false)];

        let t1 = decode_tree(&m971_inline_tree(p10.clone(), c_var.clone(), "off", &[])).unwrap();
        let t2 = decode_tree(&m971_inline_tree(p40.clone(), c_var.clone(), "off", &[])).unwrap();
        assert!(has_wide_inherit_declarations(&rules_plain, &t1));
        assert!(resolve_dirty_with_cache(&rules_plain, &t2, m971_cache(&rules_plain, &t1), &[1]).is_none());

        let t2_explicit = decode_tree(&m971_inline_tree(
            p40.clone(),
            vec![("margin-top", "var(--m, inherit)", false)],
            "off",
            &[("--m", "15px")],
        )).unwrap();
        assert!(has_wide_inherit_declarations(&rules_plain, &t2_explicit));

        // 2) Rule margin-top: var(--m, inherit) on .c with parent inline 10px -> 40px.
        //    With --m undefined on the tree, has_wide_inherit_declarations triggers full fallback
        //    and both sessions produce identical child margin (40px).
        let apr1_var = {
            let mut w = Vec::new();
            w.extend_from_slice(&crate::apr1::APR1_MAGIC);
            w.extend_from_slice(&1u32.to_le_bytes());
            w.extend_from_slice(&0u32.to_le_bytes());
            w.extend_from_slice(&1u32.to_le_bytes());
            w.extend_from_slice(&class_rule("c", &[("margin-top", "var(--m, inherit)")], 1.0));
            w
        };
        assert!(has_wide_inherit_declarations(&table(&[class_rule("c", &[("margin-top", "var(--m, inherit)")], 1.0)]), &t1));

        let p10_m15 = vec![("margin-top", "10px", false), ("--m", "15px", false)];
        let p40_m15 = vec![("margin-top", "40px", false), ("--m", "15px", false)];
        let b_u1 = encode_tree_for_test(1000.0, 800.0, 16.0, &[
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "p", vec![], p10),
            (1, KIND_ELEMENT, 0, 0, "DIV", "", "c", vec![], vec![]),
        ]);
        let b_u2 = encode_tree_for_test(1000.0, 800.0, 16.0, &[
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "p", vec![], p40),
            (1, KIND_ELEMENT, 0, 0, "DIV", "", "c", vec![], vec![]),
        ]);
        let b_m1 = encode_tree_for_test(1000.0, 800.0, 16.0, &[
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "p", vec![], p10_m15),
            (1, KIND_ELEMENT, 0, 0, "DIV", "", "c", vec![], vec![]),
        ]);
        let b_m2 = encode_tree_for_test(1000.0, 800.0, 16.0, &[
            (-1, KIND_DOCUMENT, 0, 0, "#DOCUMENT", "", "", vec![], vec![]),
            (0, KIND_ELEMENT, 0, 0, "DIV", "", "p", vec![], p40_m15),
            (1, KIND_ELEMENT, 0, 0, "DIV", "", "c", vec![], vec![]),
        ]);

        // (--m undefined, parent 10px -> 40px) and (--m: 15px, parent 10px -> 40px)
        for (b1, b2) in [(&b_u1, &b_u2), (&b_m1, &b_m2)] {
            let mut s_full = crate::KernelSession::default();
            let mut s_dirty = crate::KernelSession::default();
            for s in [&mut s_full, &mut s_dirty] {
                s.register_rules(&apr1_var).unwrap();
                s.set_tree(b1).unwrap();
                assert_eq!(s.resolve(), 0);
            }
            s_dirty.pending_dirty = Some(vec![1]);
            s_dirty.set_tree(b2).unwrap();
            assert_eq!(s_dirty.resolve(), 0);
            s_full.set_tree(b2).unwrap();
            assert_eq!(s_full.resolve(), 0);
            assert_eq!(s_dirty.records(), s_full.records());
            assert_eq!(s_dirty.side_bytes, s_full.side_bytes);
        }
    }

    #[test]
    fn m971_custom_property_var_fallback_inherit_blocks_dirty_global_path() {
        // Inline custom property --m: var(--u, inherit) on child and on ancestor inline both trigger full fallback.
        let rules_plain = table(&[class_rule("c", &[("color", "#112233")], 0.0)]);
        for child_inl in [
            vec![("--m", "var(--u, inherit)", false), ("margin-top", "var(--m)", false)],
            vec![("--m", "var(--u, var(--n, inherit))", false), ("margin-top", "var(--m)", false)],
        ] {
            let t = decode_tree(&m971_inline_tree(
                vec![("margin-top", "10px", false)], child_inl, "off", &[]
            )).unwrap();
            assert!(has_wide_inherit_declarations(&rules_plain, &t));
        }

        // Rule custom property on child and on ancestor (.p) triggers full fallback via rule decls scan.
        let r_child = table(&[class_rule("c", &[("--m", "var(--u, inherit)"), ("margin-top", "var(--m)")], 0.0)]);
        let r_anc = table(&[class_rule("p", &[("--m", "var(--u, inherit)")], 0.0)]);
        let plain_t = decode_tree(&m971_inline_tree(vec![("margin-top", "10px", false)], vec![], "off", &[])).unwrap();
        assert!(has_wide_inherit_declarations(&r_child, &plain_t));
        assert!(has_wide_inherit_declarations(&r_anc, &plain_t));

        // Plain --m: inherit, --m: var(--u, 7px), font: var(--f, inherit) do NOT trigger global fallback.
        let r_safe = table(&[
            class_rule("c", &[
                ("--m", "inherit"),
                ("--n", "var(--u, 7px)"),
                ("font", "var(--f, inherit)"),
                ("color", "var(--c, inherit)"),
                ("content", "\"inherit\""),
            ], 0.0),
        ]);
        assert!(!has_wide_inherit_declarations(&r_safe, &plain_t));
    }
}

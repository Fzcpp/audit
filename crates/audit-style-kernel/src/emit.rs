//! StyleRecord v2 128-word emitter + typed side-row builders.
//!
//! Mirrors `src/air-style/style-record-v2-emit.mjs`
//! (`buildLayoutFields`, `buildStyleRecordV2FromResolved`, paint words,
//! `gradientRowFromParsed`, `shadowsRowFromLayers`/`combinedShadowsRow`,
//! `transformRowFromResolved`, `clipShapeRowFromPath`, `filterRowFromChain`,
//! `buildBackgroundLayersRow`, `textExtrasRowFromResolved`,
//! `tableStylesRowFromStyle`) for the documented PoC subset.

use crate::cascade::{
    AnimationStyle, ComputedEntry, FlexRecord, NodeError, NODE_ERR_NON_REPRESENTABLE,
};
use crate::contract::*;
use crate::rev1::{side_display_code, transform_pct_flags_from_row};
use crate::side_tables::*;
use crate::values::{
    self, clamp01, evaluate_calc, is_number_token, parse_background_position,
    parse_background_size, parse_length, parse_object_position, split_top_level,
    split_value_tokens, trim_ws, AnimationIteration, BgImageLayer, ClipShape, ClipValue,
    FilterStep, Gradient, GradientType, LenUnit, TransformOrigin,
};

fn err_non_rep() -> NodeError {
    NodeError(NODE_ERR_NON_REPRESENTABLE)
}

fn f32_bits(value: f64) -> Result<u32, NodeError> {
    if !value.is_finite() {
        return Err(err_non_rep());
    }
    let f = value as f32;
    if !f.is_finite() {
        return Err(err_non_rep());
    }
    Ok(if f == 0.0 { 0 } else { f.to_bits() })
}

fn color_from(c: values::Color) -> [f64; 4] {
    [clamp01(c.r), clamp01(c.g), clamp01(c.b), clamp01(c.a)]
}

fn len_ctx(entry: &ComputedEntry, viewport_w: f64, viewport_h: f64) -> values::LengthCtx {
    values::LengthCtx::new(
        entry.font_size,
        entry.root_font_size_for_children,
        viewport_w,
        viewport_h,
    )
    .with_percent_base(viewport_w)
}

fn length_unit_code(unit: &LenUnit) -> Result<u32, NodeError> {
    match unit {
        LenUnit::Px => Ok(SIDE_U2_PX),
        LenUnit::Percent => Ok(SIDE_U2_PERCENT),
        LenUnit::Em => Ok(SIDE_U2_EM),
        LenUnit::Rem => Ok(SIDE_U2_REM),
        LenUnit::Vw => Ok(SIDE_U2_VW),
        LenUnit::Vh => Ok(SIDE_U2_VH),
        LenUnit::Ch => Ok(SIDE_U2_CH),
        _ => Err(err_non_rep()),
    }
}

fn length_from_unit_enum(value: f64, unit: &LenUnit) -> Result<SideLength, NodeError> {
    if !value.is_finite() {
        return Err(err_non_rep());
    }
    Ok(SideLength::new(value, length_unit_code(unit)?))
}

fn calc_length_or_linear(
    expression: &str,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<SideLength, NodeError> {
    let ctx = len_ctx(entry, viewport_w, viewport_h);
    if expression.contains('%') {
        // Mirrors JS `calcLengthOrLinear`: percentage expressions must
        // decompose into one affine length (`pct% of base + px`). Piecewise
        // min()/max()/clamp() with mixed %/px branches and env() fail closed
        // with the typed error 1 (JS emitter throws RangeError).
        let (pct, px) = values::decompose_affine_percent_calc(expression, &ctx)
            .ok_or_else(err_non_rep)?;
        if pct != 0.0 && px != 0.0 {
            return Ok(SideLength::with_px_term(pct, SIDE_U2_LINEAR, Some(px)));
        }
        if pct != 0.0 {
            return Ok(SideLength::new(pct, SIDE_U2_PERCENT));
        }
        return Ok(SideLength::new(px, SIDE_U2_PX));
    }
    let res = evaluate_calc(expression, &ctx).ok_or_else(err_non_rep)?;
    if !res.is_length || !res.value.is_finite() {
        return Err(err_non_rep());
    }
    Ok(SideLength::new(res.value, SIDE_U2_PX))
}

fn length_from_css_token(token: &str, entry: &ComputedEntry, viewport_w: f64, viewport_h: f64) -> Result<SideLength, NodeError> {
    let parsed = parse_length(token).ok_or_else(err_non_rep)?;
    if parsed.unit == LenUnit::Calc {
        return calc_length_or_linear(&parsed.expression, entry, viewport_w, viewport_h);
    }
    if parsed.unit == LenUnit::Auto || parsed.unit == LenUnit::None {
        return Err(err_non_rep());
    }
    length_from_unit_enum(parsed.value, &parsed.unit)
}

// ---------------------------------------------------------------------------
// Layout fields (words 0..85)
// ---------------------------------------------------------------------------

const LEGACY_DISPLAY: &[&str] = &[
    "none", "block", "inline", "inline-block", "flex", "inline-flex", "grid", "inline-grid",
    "contents", "table", "inline-table", "table-row-group", "table-header-group",
    "table-footer-group", "table-row", "table-cell", "table-column-group", "table-column",
    "table-caption",
];
const LEGACY_POSITION: &[&str] = &["static", "relative", "absolute", "fixed", "sticky"];
const LEGACY_BOX_SIZING: &[&str] = &["content-box", "border-box"];
const LEGACY_OVERFLOW: &[&str] = &["visible", "hidden", "scroll", "auto", "clip"];
const LEGACY_FLEX_DIRECTION: &[&str] = &["row", "row-reverse", "column", "column-reverse"];
const LEGACY_FLEX_WRAP: &[&str] = &["nowrap", "wrap", "wrap-reverse"];
const LEGACY_ALIGN: &[&str] = &["stretch", "flex-start", "flex-end", "center", "baseline", "start", "end", "normal"];
const LEGACY_JUSTIFY: &[&str] = &["flex-start", "center", "flex-end", "space-between", "space-around", "space-evenly", "normal"];
const LEGACY_TEXT_ALIGN: &[&str] = &["left", "center", "right", "justify", "start", "end"];

const TABLE_INTERNAL_DISPLAYS: &[&str] = &[
    "table-row-group", "table-header-group", "table-footer-group", "table-row",
    "table-column-group", "table-column", "table-caption",
];

fn legacy_enum_name<'a>(table: &[&'a str], code: u32, field: &str) -> Result<&'a str, NodeError> {
    table.get(code as usize).copied().ok_or_else(|| {
        let _ = field;
        err_non_rep()
    })
}

fn enum_keyword(table: &[(&str, u32)], keyword: &str) -> Result<u32, NodeError> {
    lookup(table, keyword).ok_or_else(err_non_rep)
}

fn write_length_field(words: &mut [u32; 128], unit_word: usize, value_word: usize, tag: u32, bits: u32) {
    if tag == 0 {
        return;
    }
    words[unit_word] = tag;
    if tag != U2_AUTO {
        words[value_word] = bits;
    }
}

fn legacy_length_field(rec: &crate::cascade::LegacyRecord, unit_slot: usize, allow_auto: bool) -> Result<(u32, u32), NodeError> {
    let unit = rec.read_u32(unit_slot);
    let value = rec.read_f32(unit_slot + 1) as f64;
    match unit {
        U1_PX => Ok((U2_PX, f32_bits(value)?)),
        U1_PCT => Ok((U2_PERCENT, f32_bits(value)?)),
        U1_AUTO => {
            if allow_auto {
                Ok((U2_AUTO, 0))
            } else {
                Err(err_non_rep())
            }
        }
        U1_EM => Ok((U2_EM, f32_bits(value)?)),
        U1_REM => Ok((U2_REM, f32_bits(value)?)),
        U1_VW => Ok((U2_VW, f32_bits(value)?)),
        U1_VH => Ok((U2_VH, f32_bits(value)?)),
        U1_NONE => Ok((U2_NONE, 0)),
        _ => Err(err_non_rep()),
    }
}

fn write_px_len(words: &mut [u32; 128], unit_word: usize, value_word: usize, bits: u32) {
    words[unit_word] = U2_PX;
    words[value_word] = bits;
}

fn write_layout_fields(words: &mut [u32; 128], entry: &ComputedEntry) -> Result<&'static str, NodeError> {
    let rec = &entry.record;
    // display
    let display_name = legacy_enum_name(LEGACY_DISPLAY, rec.read_u32(L_DISPLAY), "display")?;
    let display_keyword = if lookup(V2_DISPLAY, display_name).is_some() {
        display_name
    } else if TABLE_INTERNAL_DISPLAYS.contains(&display_name) {
        "block"
    } else {
        return Err(err_non_rep());
    };
    words[W_DISPLAY] = enum_keyword(V2_DISPLAY, display_keyword)?;
    // position / box-sizing
    let position_name = legacy_enum_name(LEGACY_POSITION, rec.read_u32(L_POSITION), "position")?;
    words[W_POSITION] = enum_keyword(V2_POSITION, position_name)?;
    let box_sizing_name = legacy_enum_name(LEGACY_BOX_SIZING, rec.read_u32(L_BOX_SIZING), "box-sizing")?;
    words[W_BOX_SIZING] = enum_keyword(V2_BOX_SIZING, box_sizing_name)?;
    // overflow
    let ox = legacy_enum_name(LEGACY_OVERFLOW, rec.read_u32(L_OVERFLOW_X), "overflow-x")?;
    let oy = legacy_enum_name(LEGACY_OVERFLOW, rec.read_u32(L_OVERFLOW_Y), "overflow-y")?;
    words[W_OVERFLOW_X] = enum_keyword(V2_OVERFLOW, ox)?;
    words[W_OVERFLOW_Y] = enum_keyword(V2_OVERFLOW, oy)?;
    if ox == oy {
        words[W_OVERFLOW] = enum_keyword(V2_OVERFLOW, ox)?;
    }
    // flex direction / wrap
    let fd = legacy_enum_name(LEGACY_FLEX_DIRECTION, rec.read_u32(L_FLEX_DIR), "flex-direction")?;
    words[W_FLEX_DIRECTION] = enum_keyword(V2_FLEX_DIRECTION, fd)?;
    let fw = legacy_enum_name(LEGACY_FLEX_WRAP, rec.read_u32(L_FLEX_WRAP), "flex-wrap")?;
    words[W_FLEX_WRAP] = enum_keyword(V2_FLEX_WRAP, fw)?;
    // align-items / justify-content
    let ai = legacy_enum_name(LEGACY_ALIGN, rec.read_u32(L_ALIGN_ITEMS), "align-items")?;
    words[W_ALIGN_ITEMS] = enum_keyword(V2_ALIGNMENT, ai)?;
    if let Some(raw) = entry.effective.get("align-items") {
        if let Some(kw) = values::parse_alignment_keyword("align-items", raw) {
            words[W_ALIGN_ITEMS] = enum_keyword(V2_ALIGNMENT, &kw)?;
        }
    }
    let jc = legacy_enum_name(LEGACY_JUSTIFY, rec.read_u32(L_JUSTIFY), "justify-content")?;
    // CSS grid containers default `justify-content` to `normal` (auto-track
    // stretch); explicit declarations keep the legacy cascade mapping and flex
    // containers keep the flex-start default.
    let jc_keyword = if matches!(display_name, "grid" | "inline-grid")
        && !entry.effective.contains_key("justify-content")
    {
        "normal"
    } else {
        jc
    };
    words[W_JUSTIFY_CONTENT] = enum_keyword(V2_ALIGNMENT, jc_keyword)?;
    // gridStyle alignment words (baseline keywords ride V2_ALIGNMENT codes
    // 23/24; any keyword outside the table still fails closed with error 1).
    if let Some(gs) = &entry.grid_style {
        words[W_ALIGN_SELF] = enum_keyword(V2_ALIGNMENT, &gs.align_self.to_lowercase())?;
        words[W_JUSTIFY_ITEMS] = enum_keyword(V2_ALIGNMENT, &gs.justify_items.to_lowercase())?;
        words[W_JUSTIFY_SELF] = enum_keyword(V2_ALIGNMENT, &gs.justify_self.to_lowercase())?;
    }
    // M272 kernel-side gap words: existing StyleRecord v2 contract slots the
    // JS emitter leaves unset (layout falls back to side hooks there).
    if let Some(raw) = entry.effective.get("align-content") {
        if let Some(keyword) = values::parse_align_content_keyword(raw) {
            if let Some(code) = lookup(V2_ALIGNMENT, &keyword) {
                words[W_ALIGN_CONTENT] = code;
            }
        }
    }
    if let Some(raw) = entry.effective.get("order") {
        if let Some(order) = values::parse_order_value(raw) {
            words[W_ORDER_KIND] = ORDER_KIND_INTEGER;
            words[W_ORDER_VALUE] = order as u32;
        }
    }
    if let Some(raw) = entry.effective.get("aspect-ratio") {
        if let Some(ratio) = values::parse_aspect_ratio_ratio(raw) {
            words[W_ASPECT_RATIO_KIND] = ASPECT_RATIO_KIND_RATIO;
            words[W_ASPECT_RATIO_VALUE] = f32_bits(ratio)?;
        }
    }
    if let Some(raw) = entry.effective.get("vertical-align") {
        if let Some(keyword) = values::parse_vertical_align_keyword(raw) {
            if let Some(code) = lookup(V2_VERTICAL_ALIGN, &keyword) {
                words[W_VERTICAL_ALIGN] = code;
            }
        }
    }
    // text-align
    let ta = legacy_enum_name(LEGACY_TEXT_ALIGN, rec.read_u32(L_TEXT_ALIGN), "text-align")?;
    words[W_TEXT_ALIGN] = enum_keyword(V2_TEXT_ALIGN, ta)?;
    // white-space
    words[W_WHITE_SPACE] = enum_keyword(V2_WHITE_SPACE, &entry.white_space)?;

    // legacy length slots
    let length_slots: &[(usize, usize, usize, bool)] = &[
        (L_LEFT_U, W_LEFT_UNIT, W_LEFT_VALUE, true),
        (L_TOP_U, W_TOP_UNIT, W_TOP_VALUE, true),
        (L_RIGHT_U, W_RIGHT_UNIT, W_RIGHT_VALUE, true),
        (L_BOTTOM_U, W_BOTTOM_UNIT, W_BOTTOM_VALUE, true),
        (L_WIDTH_U, W_WIDTH_UNIT, W_WIDTH_VALUE, true),
        (L_HEIGHT_U, W_HEIGHT_UNIT, W_HEIGHT_VALUE, true),
        (L_MIN_W_U, W_MIN_WIDTH_UNIT, W_MIN_WIDTH_VALUE, true),
        (L_MAX_W_U, W_MAX_WIDTH_UNIT, W_MAX_WIDTH_VALUE, false),
        (L_MIN_H_U, W_MIN_HEIGHT_UNIT, W_MIN_HEIGHT_VALUE, true),
        (L_MAX_H_U, W_MAX_HEIGHT_UNIT, W_MAX_HEIGHT_VALUE, false),
    ];
    for (legacy_slot, unit_word, value_word, allow_auto) in length_slots {
        let (tag, bits) = legacy_length_field(rec, *legacy_slot, *allow_auto)?;
        write_length_field(words, *unit_word, *value_word, tag, bits);
    }

    // margins
    let margin_slots: &[(usize, usize, usize, usize)] = &[
        (0, L_MT, W_MARGIN_TOP_UNIT, W_MARGIN_TOP_VALUE),
        (1, L_MR, W_MARGIN_RIGHT_UNIT, W_MARGIN_RIGHT_VALUE),
        (2, L_MB, W_MARGIN_BOTTOM_UNIT, W_MARGIN_BOTTOM_VALUE),
        (3, L_ML, W_MARGIN_LEFT_UNIT, W_MARGIN_LEFT_VALUE),
    ];
    for (side_idx, legacy_slot, unit_word, value_word) in margin_slots {
        if entry.margin_auto[*side_idx] {
            words[*unit_word] = U2_AUTO;
        } else {
            let bits = f32_bits(rec.read_f32(*legacy_slot) as f64)?;
            write_px_len(words, *unit_word, *value_word, bits);
        }
    }
    // padding / border widths
    let px_slots: &[(usize, usize, usize)] = &[
        (L_PT, W_PADDING_TOP_UNIT, W_PADDING_TOP_VALUE),
        (L_PR, W_PADDING_RIGHT_UNIT, W_PADDING_RIGHT_VALUE),
        (L_PB, W_PADDING_BOTTOM_UNIT, W_PADDING_BOTTOM_VALUE),
        (L_PL, W_PADDING_LEFT_UNIT, W_PADDING_LEFT_VALUE),
        (L_BT, W_BORDER_TOP_WIDTH_UNIT, W_BORDER_TOP_WIDTH_VALUE),
        (L_BR, W_BORDER_RIGHT_WIDTH_UNIT, W_BORDER_RIGHT_WIDTH_VALUE),
        (L_BB, W_BORDER_BOTTOM_WIDTH_UNIT, W_BORDER_BOTTOM_WIDTH_VALUE),
        (L_BL, W_BORDER_LEFT_WIDTH_UNIT, W_BORDER_LEFT_WIDTH_VALUE),
        (L_GAP_Y, W_ROW_GAP_UNIT, W_ROW_GAP_VALUE),
        (L_GAP_X, W_COLUMN_GAP_UNIT, W_COLUMN_GAP_VALUE),
    ];
    for (legacy_slot, unit_word, value_word) in px_slots {
        let bits = f32_bits(rec.read_f32(*legacy_slot) as f64)?;
        write_px_len(words, *unit_word, *value_word, bits);
    }

    // flex-basis
    match &entry.flex_class.record {
        FlexRecord::None => {}
        FlexRecord::Number(v) => {
            write_length_field(
                words,
                W_FLEX_BASIS_UNIT,
                W_FLEX_BASIS_VALUE,
                U2_PX,
                f32_bits(*v)?,
            );
        }
        FlexRecord::Auto => {
            write_length_field(words, W_FLEX_BASIS_UNIT, W_FLEX_BASIS_VALUE, U2_AUTO, 0);
        }
        FlexRecord::Length { value, unit } => {
            write_length_field(
                words,
                W_FLEX_BASIS_UNIT,
                W_FLEX_BASIS_VALUE,
                *unit,
                f32_bits(*value)?,
            );
        }
    }

    // scalars
    let scalar_slots: &[(usize, usize, usize)] = &[
        (L_FLEX_GROW, W_FLEX_GROW_KIND, W_FLEX_GROW_VALUE),
        (L_FLEX_SHRINK, W_FLEX_SHRINK_KIND, W_FLEX_SHRINK_VALUE),
        (L_FONT_SIZE, W_FONT_SIZE_KIND, W_FONT_SIZE_VALUE),
        (L_OPACITY, W_OPACITY_KIND, W_OPACITY_VALUE),
    ];
    for (legacy_slot, kind_word, value_word) in scalar_slots {
        words[*kind_word] = KIND_VALUE;
        words[*value_word] = f32_bits(rec.read_f32(*legacy_slot) as f64)?;
    }
    // line-height (always px kind)
    words[W_LINE_HEIGHT_KIND] = LINE_KIND_PX;
    words[W_LINE_HEIGHT_VALUE] = f32_bits(rec.read_f32(L_LINE_HEIGHT) as f64)?;
    // z-index: kind auto for unset/auto, integer only for explicit integer declarations (M479)
    words[W_Z_INDEX_KIND] = entry.z_index_kind;
    words[W_Z_INDEX_VALUE] = rec.read_i32(L_Z_INDEX) as u32;
    // order / aspect-ratio / vertical-align are not written by the JS emitter.
    Ok(display_name)
}

// ---------------------------------------------------------------------------
// Rev1 extension words 120..125 (M112)
// ---------------------------------------------------------------------------

/// Rev1 word 121: `clip` -> 1, `ellipsis` -> 2, everything else unset (0).
fn text_overflow_code(entry: &ComputedEntry) -> u32 {
    match entry.effective.get("text-overflow") {
        Some(raw) => match trim_ws(raw).to_lowercase().as_str() {
            "clip" => TEXT_OVERFLOW_CLIP,
            "ellipsis" => TEXT_OVERFLOW_ELLIPSIS,
            _ => TEXT_OVERFLOW_UNSET,
        },
        None => TEXT_OVERFLOW_UNSET,
    }
}

/// Mirrors the JS `sideVerticalAlignPayload` zero regex `^[+-]?0+(?:\.0*)?$`.
fn is_zero_number_token(token: &str) -> bool {
    let bytes = token.as_bytes();
    let mut i = 0usize;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    let int_start = i;
    while i < bytes.len() && bytes[i] == b'0' {
        i += 1;
    }
    if i == int_start {
        return false;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i] == b'0' {
            i += 1;
        }
    }
    i == bytes.len()
}

/// Rev1 words 122/123: numeric `vertical-align` only, matching the M117 AIRS
/// field 20 payload grammar (`px/%/em/rem/vw/vh` and plain zero -> px 0).
/// Keywords, `ch`, `calc()` and invalid values stay unset (0 / 0).
fn vertical_align_numeric(entry: &ComputedEntry) -> (u32, u32) {
    let raw = match entry.effective.get("vertical-align") {
        Some(v) => trim_ws(v).to_lowercase(),
        None => return (VA_UNIT_NONE, 0),
    };
    if raw.is_empty() {
        return (VA_UNIT_NONE, 0);
    }
    if is_zero_number_token(&raw) {
        return (VA_UNIT_PX, 0);
    }
    let suffixes: &[(&str, u32)] = &[
        ("rem", VA_UNIT_REM),
        ("px", VA_UNIT_PX),
        ("em", VA_UNIT_EM),
        ("vw", VA_UNIT_VW),
        ("vh", VA_UNIT_VH),
        ("%", VA_UNIT_PERCENT),
    ];
    for (suffix, unit) in suffixes {
        if let Some(num) = raw.strip_suffix(suffix) {
            if !is_number_token(num) {
                return (VA_UNIT_NONE, 0);
            }
            let value: f64 = match num.parse() {
                Ok(v) => v,
                Err(_) => return (VA_UNIT_NONE, 0),
            };
            if !value.is_finite() {
                return (VA_UNIT_NONE, 0);
            }
            let f = value as f32;
            if !f.is_finite() {
                return (VA_UNIT_NONE, 0);
            }
            let bits = if f == 0.0 { 0 } else { f.to_bits() };
            return (*unit, bits);
        }
    }
    (VA_UNIT_NONE, 0)
}

// ---------------------------------------------------------------------------
// Side row builders
// ---------------------------------------------------------------------------

struct GradientDescriptorRow {
    center_x: SideLength,
    center_y: SideLength,
    shape: u32,
    size_kind: u32,
    size_x: SideLength,
    size_y: SideLength,
}

fn percent_length(value: f64) -> SideLength {
    SideLength::new(value, SIDE_U2_PERCENT)
}

fn gradient_center_axis_length(
    token: &str,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<SideLength, NodeError> {
    let low = trim_ws(token).to_lowercase();
    if low == "left" || low == "top" {
        return Ok(percent_length(0.0));
    }
    if low == "right" || low == "bottom" {
        return Ok(percent_length(100.0));
    }
    if low == "center" {
        return Ok(percent_length(50.0));
    }
    let parsed = parse_length(token).ok_or_else(err_non_rep)?;
    if parsed.unit == LenUnit::Calc {
        return calc_length_or_linear(&parsed.expression, entry, viewport_w, viewport_h);
    }
    length_from_unit_enum(parsed.value, &parsed.unit)
}

fn gradient_center_from_tokens(
    tokens: &[String],
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<(SideLength, SideLength), NodeError> {
    if tokens.is_empty() {
        return Ok((percent_length(50.0), percent_length(50.0)));
    }
    if tokens.len() > 2 {
        return Err(err_non_rep());
    }
    let canonical = parse_object_position(&tokens.join(" ")).ok_or_else(err_non_rep)?;
    let parts = split_value_tokens(&canonical);
    if parts.len() != 2 {
        return Err(err_non_rep());
    }
    Ok((
        gradient_center_axis_length(&parts[0], entry, viewport_w, viewport_h)?,
        gradient_center_axis_length(&parts[1], entry, viewport_w, viewport_h)?,
    ))
}

fn parse_gradient_descriptor(
    descriptor: Option<&str>,
    kind: GradientType,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<GradientDescriptorRow, NodeError> {
    let mut result = GradientDescriptorRow {
        center_x: percent_length(50.0),
        center_y: percent_length(50.0),
        shape: GRADIENT_SHAPE_UNSET,
        size_kind: GRADIENT_SIZE_UNSET,
        size_x: SideLength::unset(),
        size_y: SideLength::unset(),
    };
    let descriptor = match descriptor {
        None => {
            if kind == GradientType::Radial {
                result.shape = GRADIENT_SHAPE_ELLIPSE;
                result.size_kind = GRADIENT_SIZE_FARTHEST_CORNER;
            }
            return Ok(result);
        }
        Some(d) => trim_ws(d),
    };
    if descriptor.is_empty() {
        return Err(err_non_rep());
    }
    let tokens = split_value_tokens(&descriptor.to_lowercase());
    let mut before: Vec<String> = tokens.clone();
    let mut after: Vec<String> = Vec::new();
    if let Some(at_idx) = tokens.iter().position(|t| t == "at") {
        before = tokens[..at_idx].to_vec();
        after = tokens[at_idx + 1..].to_vec();
    } else if kind == GradientType::Conic {
        return Err(err_non_rep());
    }
    let (center_x, center_y) = gradient_center_from_tokens(&after, entry, viewport_w, viewport_h)?;
    result.center_x = center_x;
    result.center_y = center_y;
    if kind == GradientType::Conic {
        if !before.is_empty() {
            return Err(err_non_rep());
        }
        return Ok(result);
    }
    let mut shape: Option<u32> = None;
    let mut size_kind = GRADIENT_SIZE_UNSET;
    let mut explicit: Vec<SideLength> = Vec::new();
    let mut explicit_is_percent: Vec<bool> = Vec::new();
    for token in &before {
        let low = token.to_lowercase();
        match low.as_str() {
            "circle" => {
                shape = Some(GRADIENT_SHAPE_CIRCLE);
                continue;
            }
            "ellipse" => {
                shape = Some(GRADIENT_SHAPE_ELLIPSE);
                continue;
            }
            "closest-side" => {
                size_kind = GRADIENT_SIZE_CLOSEST_SIDE;
                continue;
            }
            "farthest-side" => {
                size_kind = GRADIENT_SIZE_FARTHEST_SIDE;
                continue;
            }
            "closest-corner" => {
                size_kind = GRADIENT_SIZE_CLOSEST_CORNER;
                continue;
            }
            "farthest-corner" => {
                size_kind = GRADIENT_SIZE_FARTHEST_CORNER;
                continue;
            }
            _ => {}
        }
        let parsed = parse_length(token).ok_or_else(err_non_rep)?;
        if parsed.unit == LenUnit::Calc {
            explicit.push(calc_length_or_linear(&parsed.expression, entry, viewport_w, viewport_h)?);
            explicit_is_percent.push(false);
        } else {
            let is_percent = parsed.unit == LenUnit::Percent;
            explicit.push(length_from_unit_enum(parsed.value, &parsed.unit)?);
            explicit_is_percent.push(is_percent);
        }
    }
    if explicit.len() > 2 {
        return Err(err_non_rep());
    }
    result.shape = match shape {
        Some(s) => s,
        None => {
            if explicit.len() == 1 && !explicit_is_percent[0] {
                GRADIENT_SHAPE_CIRCLE
            } else {
                GRADIENT_SHAPE_ELLIPSE
            }
        }
    };
    if !explicit.is_empty() {
        result.size_kind = GRADIENT_SIZE_EXPLICIT;
        result.size_x = explicit[0].clone();
        if explicit.len() == 2 {
            result.size_y = explicit[1].clone();
        }
    } else if size_kind == GRADIENT_SIZE_UNSET {
        result.size_kind = GRADIENT_SIZE_FARTHEST_CORNER;
    } else {
        result.size_kind = size_kind;
    }
    Ok(result)
}

fn gradient_row(entry: &ComputedEntry, g: &Gradient, viewport_w: f64, viewport_h: f64) -> Result<GradientRow, NodeError> {
    let kind = match (g.kind, g.repeating) {
        (GradientType::Linear, false) => GRADIENT_KIND_LINEAR,
        (GradientType::Linear, true) => GRADIENT_KIND_REPEATING_LINEAR,
        (GradientType::Radial, false) => GRADIENT_KIND_RADIAL,
        (GradientType::Radial, true) => GRADIENT_KIND_REPEATING_RADIAL,
        (GradientType::Conic, false) => GRADIENT_KIND_CONIC,
        (GradientType::Conic, true) => GRADIENT_KIND_REPEATING_CONIC,
    };
    let (angle_value, angle_unit) = match g.angle {
        Some(a) => {
            if !a.is_finite() {
                return Err(err_non_rep());
            }
            (a, 1u32) // SIDE_V2_ANGLE_UNIT.deg
        }
        None => (0.0, 0u32),
    };
    let mut center_x = SideLength::unset();
    let mut center_y = SideLength::unset();
    let mut shape = GRADIENT_SHAPE_UNSET;
    let mut size_kind = GRADIENT_SIZE_UNSET;
    let mut size_x = SideLength::unset();
    let mut size_y = SideLength::unset();
    if g.kind == GradientType::Linear {
        if g.descriptor.is_some() {
            return Err(err_non_rep());
        }
    } else {
        let parsed = parse_gradient_descriptor(g.descriptor.as_deref(), g.kind, entry, viewport_w, viewport_h)?;
        center_x = parsed.center_x;
        center_y = parsed.center_y;
        shape = parsed.shape;
        size_kind = parsed.size_kind;
        size_x = parsed.size_x;
        size_y = parsed.size_y;
    }
    let mut stops = Vec::with_capacity(g.stops.len());
    for stop in &g.stops {
        let offset = if let Some(pos) = stop.position {
            if !pos.is_finite() {
                return Err(err_non_rep());
            }
            SideLength::new(pos * 100.0, SIDE_U2_PERCENT)
        } else if let Some(len) = &stop.length {
            if len.unit == LenUnit::Calc {
                calc_length_or_linear(&len.expression, entry, viewport_w, viewport_h)?
            } else {
                length_from_unit_enum(len.value, &len.unit)?
            }
        } else {
            SideLength::unset()
        };
        stops.push(GradientStopRow {
            offset,
            color: color_from(stop.color),
        });
    }
    Ok(GradientRow {
        kind,
        angle_value,
        angle_unit,
        center_x,
        center_y,
        end_x: SideLength::unset(),
        end_y: SideLength::unset(),
        shape,
        size_kind,
        size_x,
        size_y,
        stops,
    })
}

fn shadow_layer_row(layer: &values::ShadowLayer) -> Result<ShadowLayerRow, NodeError> {
    for v in [layer.offset_x, layer.offset_y, layer.blur, layer.spread] {
        if !v.is_finite() {
            return Err(err_non_rep());
        }
    }
    Ok(ShadowLayerRow {
        offset_x: layer.offset_x,
        offset_y: layer.offset_y,
        blur: layer.blur,
        spread: layer.spread,
        color: color_from(layer.color),
        inset: layer.inset,
    })
}

fn build_shadows_row(entry: &ComputedEntry) -> Result<Option<ShadowsRow>, NodeError> {
    let box_layers = &entry.box_shadow;
    let text_layers = &entry.text_shadow;
    if !box_layers.is_empty() && !text_layers.is_empty() {
        let mut layers = Vec::with_capacity(box_layers.len() + text_layers.len());
        for l in box_layers {
            layers.push(shadow_layer_row(l)?);
        }
        for l in text_layers {
            layers.push(shadow_layer_row(l)?);
        }
        return Ok(Some(ShadowsRow {
            target: SHADOW_TARGET_COMBINED,
            box_layers: box_layers.len() as u32,
            text_layers: text_layers.len() as u32,
            layers,
        }));
    }
    if !box_layers.is_empty() {
        let mut layers = Vec::with_capacity(box_layers.len());
        for l in box_layers {
            layers.push(shadow_layer_row(l)?);
        }
        return Ok(Some(ShadowsRow {
            target: SHADOW_TARGET_BOX,
            box_layers: 0,
            text_layers: 0,
            layers,
        }));
    }
    if !text_layers.is_empty() {
        let mut layers = Vec::with_capacity(text_layers.len());
        for l in text_layers {
            layers.push(shadow_layer_row(l)?);
        }
        return Ok(Some(ShadowsRow {
            target: SHADOW_TARGET_TEXT,
            box_layers: 0,
            text_layers: 0,
            layers,
        }));
    }
    Ok(None)
}

fn transform_row(
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<Option<TransformRow>, NodeError> {
    let record = entry.transform.as_ref();
    let origin: Option<&TransformOrigin> = entry
        .box_extras
        .as_ref()
        .and_then(|e| e.transform_origin.as_ref());
    if record.is_none() && origin.is_none() {
        return Ok(None);
    }
    let matrix = record
        .map(|r| r.matrix)
        .unwrap_or([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
    for v in matrix {
        if !v.is_finite() {
            return Err(err_non_rep());
        }
    }
    let (translate_percent_x, translate_percent_y, translate_percent_cross_x, translate_percent_cross_y) =
        match record {
            Some(r) => {
                let pw = r.pct_w;
                let ph = r.pct_h;
                (pw[0], ph[1], ph[0], pw[1])
            }
            None => (0.0, 0.0, 0.0, 0.0),
        };
    let mut origin_x = SideLength::unset();
    let mut origin_y = SideLength::unset();
    let mut origin_z = SideLength::unset();
    if let Some(o) = origin {
        origin_x = length_from_css_token(&o.x, entry, viewport_w, viewport_h)?;
        origin_y = length_from_css_token(&o.y, entry, viewport_w, viewport_h)?;
        if let Some(z) = &o.z {
            origin_z = length_from_css_token(z, entry, viewport_w, viewport_h)?;
        }
    }
    Ok(Some(TransformRow {
        matrix,
        origin_x,
        origin_y,
        origin_z,
        translate_percent_x,
        translate_percent_y,
        translate_percent_cross_x,
        translate_percent_cross_y,
        perspective: SideLength::unset(),
    }))
}

fn clip_length(cl: &values::ClipLength, entry: &ComputedEntry, viewport_w: f64, viewport_h: f64) -> Result<SideLength, NodeError> {
    if cl.unit == LenUnit::Calc {
        calc_length_or_linear(&cl.expression, entry, viewport_w, viewport_h)
    } else {
        length_from_unit_enum(cl.value, &cl.unit)
    }
}

fn radius_from_item(item: &ClipValue, entry: &ComputedEntry, viewport_w: f64, viewport_h: f64) -> Result<AxisPos, NodeError> {
    match item {
        ClipValue::Keyword(k) => {
            let code = match k.as_str() {
                "closest-side" => 1,
                "farthest-side" => 2,
                "closest-corner" => 3,
                "farthest-corner" => 4,
                _ => return Err(err_non_rep()),
            };
            Ok(AxisPos {
                kind: 2,
                keyword: code,
                unit: 0,
                value: 0.0,
                px_term: None,
            })
        }
        ClipValue::Length(cl) => {
            let len = clip_length(cl, entry, viewport_w, viewport_h)?;
            if len.unit != SIDE_U2_LINEAR && len.value < 0.0 {
                return Err(err_non_rep());
            }
            Ok(AxisPos {
                kind: 1,
                keyword: 0,
                unit: len.unit,
                value: len.value,
                px_term: len.px_term,
            })
        }
        ClipValue::Offset { .. } => Err(err_non_rep()),
    }
}

fn position_keyword_code(k: &str) -> Option<u32> {
    Some(match k {
        "left" => POS_KEYWORD_LEFT,
        "right" => POS_KEYWORD_RIGHT,
        "top" => POS_KEYWORD_TOP,
        "bottom" => POS_KEYWORD_BOTTOM,
        "center" => POS_KEYWORD_CENTER,
        _ => return None,
    })
}

fn axis_from_clip_position(item: &ClipValue, entry: &ComputedEntry, viewport_w: f64, viewport_h: f64) -> Result<AxisPos, NodeError> {
    match item {
        ClipValue::Keyword(k) => {
            let code = position_keyword_code(k).ok_or_else(err_non_rep)?;
            Ok(AxisPos {
                kind: 1,
                keyword: code,
                unit: 0,
                value: 0.0,
                px_term: None,
            })
        }
        ClipValue::Length(cl) => {
            let len = clip_length(cl, entry, viewport_w, viewport_h)?;
            Ok(AxisPos {
                kind: 2,
                keyword: 0,
                unit: len.unit,
                value: len.value,
                px_term: len.px_term,
            })
        }
        ClipValue::Offset { keyword, offset } => {
            let code = position_keyword_code(keyword).ok_or_else(err_non_rep)?;
            let len = clip_length(offset, entry, viewport_w, viewport_h)?;
            Ok(AxisPos {
                kind: 3,
                keyword: code,
                unit: len.unit,
                value: len.value,
                px_term: len.px_term,
            })
        }
    }
}

fn clip_shape_row(
    shape: &ClipShape,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<ClipShapeRow, NodeError> {
    let mut row = ClipShapeRow {
        kind: CLIP_KIND_POLYGON,
        fill_rule: 0,
        points: Vec::new(),
        inset_top: SideLength::unset(),
        inset_right: SideLength::unset(),
        inset_bottom: SideLength::unset(),
        inset_left: SideLength::unset(),
        round_horizontal: Vec::new(),
        round_vertical: Vec::new(),
        radius: AxisPos {
            kind: 0,
            keyword: 0,
            unit: 0,
            value: 0.0,
            px_term: None,
        },
        radius_x: AxisPos {
            kind: 0,
            keyword: 0,
            unit: 0,
            value: 0.0,
            px_term: None,
        },
        radius_y: AxisPos {
            kind: 0,
            keyword: 0,
            unit: 0,
            value: 0.0,
            px_term: None,
        },
        position_x: AxisPos::unset(),
        position_y: AxisPos::unset(),
        ref_box_x: 0.0,
        ref_box_y: 0.0,
        ref_box_w: if viewport_w > 0.0 { viewport_w } else { 1.0 },
        ref_box_h: if viewport_h > 0.0 { viewport_h } else { 1.0 },
    };
    match shape {
        ClipShape::Polygon { fill_rule, points } => {
            row.kind = CLIP_KIND_POLYGON;
            row.fill_rule = if *fill_rule == "evenodd" {
                FILL_RULE_EVENODD
            } else {
                FILL_RULE_NONZERO
            };
            for (x, y) in points {
                row.points.push((
                    clip_length(x, entry, viewport_w, viewport_h)?,
                    clip_length(y, entry, viewport_w, viewport_h)?,
                ));
            }
        }
        ClipShape::Inset {
            top,
            right,
            bottom,
            left,
            round_horizontal,
            round_vertical,
        } => {
            row.kind = CLIP_KIND_INSET;
            row.inset_top = clip_length(top, entry, viewport_w, viewport_h)?;
            row.inset_right = clip_length(right, entry, viewport_w, viewport_h)?;
            row.inset_bottom = clip_length(bottom, entry, viewport_w, viewport_h)?;
            row.inset_left = clip_length(left, entry, viewport_w, viewport_h)?;
            if let Some(horizontal) = round_horizontal {
                let mut out = Vec::with_capacity(4);
                for item in horizontal {
                    let len = clip_length(item, entry, viewport_w, viewport_h)?;
                    if len.unit != SIDE_U2_LINEAR && len.value < 0.0 {
                        return Err(err_non_rep());
                    }
                    out.push(len);
                }
                row.round_horizontal = out;
                if let Some(vertical) = round_vertical {
                    let mut outv = Vec::with_capacity(4);
                    for item in vertical {
                        let len = clip_length(item, entry, viewport_w, viewport_h)?;
                        if len.unit != SIDE_U2_LINEAR && len.value < 0.0 {
                            return Err(err_non_rep());
                        }
                        outv.push(len);
                    }
                    row.round_vertical = outv;
                }
            }
        }
        ClipShape::Circle {
            radius,
            position_x,
            position_y,
        } => {
            row.kind = CLIP_KIND_CIRCLE;
            row.radius = radius_from_item(radius, entry, viewport_w, viewport_h)?;
            row.position_x = axis_from_clip_position(position_x, entry, viewport_w, viewport_h)?;
            row.position_y = axis_from_clip_position(position_y, entry, viewport_w, viewport_h)?;
        }
        ClipShape::Ellipse {
            radius_x,
            radius_y,
            position_x,
            position_y,
        } => {
            row.kind = CLIP_KIND_ELLIPSE;
            row.radius_x = radius_from_item(radius_x, entry, viewport_w, viewport_h)?;
            row.radius_y = radius_from_item(radius_y, entry, viewport_w, viewport_h)?;
            row.position_x = axis_from_clip_position(position_x, entry, viewport_w, viewport_h)?;
            row.position_y = axis_from_clip_position(position_y, entry, viewport_w, viewport_h)?;
        }
    }
    Ok(row)
}

fn filter_kind(type_name: &str) -> Option<u32> {
    Some(match type_name {
        "blur" => FILTER_KIND_BLUR,
        "brightness" => FILTER_KIND_BRIGHTNESS,
        "contrast" => FILTER_KIND_CONTRAST,
        "grayscale" => FILTER_KIND_GRAYSCALE,
        "invert" => FILTER_KIND_INVERT,
        "opacity" => FILTER_KIND_OPACITY,
        "saturate" => FILTER_KIND_SATURATE,
        "sepia" => FILTER_KIND_SEPIA,
        "hue-rotate" => FILTER_KIND_HUE_ROTATE,
        "url" => FILTER_KIND_URL,
        "drop-shadow" => FILTER_KIND_DROP_SHADOW,
        _ => return None,
    })
}

fn filter_row_from_chain(steps: &[FilterStep], side_tables: &mut SideTables) -> Result<Option<FiltersRow>, NodeError> {
    if steps.is_empty() {
        return Ok(None);
    }
    let mut rows = Vec::with_capacity(steps.len());
    for step in steps {
        let kind = filter_kind(step.type_name()).ok_or_else(err_non_rep)?;
        let mut row = FilterStepRow {
            kind,
            value: 0.0,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 0.0],
        };
        match step {
            FilterStep::Url { url } => {
                row.resource_id = side_tables.intern_resource(url);
            }
            FilterStep::DropShadow {
                offset_x,
                offset_y,
                blur,
                color,
            } => {
                if !offset_x.is_finite() || !offset_y.is_finite() || !blur.is_finite() {
                    return Err(err_non_rep());
                }
                if *blur < 0.0 {
                    return Err(err_non_rep());
                }
                row.offset_x = *offset_x;
                row.offset_y = *offset_y;
                row.blur = *blur;
                row.color = color_from(*color);
            }
            FilterStep::Blur { value } => {
                if !value.is_finite() {
                    return Err(err_non_rep());
                }
                row.value = *value;
            }
            FilterStep::HueRotate { value } => {
                if !value.is_finite() {
                    return Err(err_non_rep());
                }
                row.value = *value;
            }
            FilterStep::Adjust { value, .. } => {
                if !value.is_finite() {
                    return Err(err_non_rep());
                }
                row.value = *value;
            }
        }
        rows.push(row);
    }
    Ok(Some(FiltersRow { steps: rows }))
}

fn bg_position_keyword_code(k: &str) -> Option<u32> {
    position_keyword_code(k)
}

fn axis_from_length(len: SideLength) -> AxisPos {
    AxisPos {
        kind: AXIS_KIND_LENGTH,
        keyword: 0,
        unit: len.unit,
        value: len.value,
        px_term: len.px_term,
    }
}

fn background_position_axis(token: &str, entry: &ComputedEntry, viewport_w: f64, viewport_h: f64) -> Result<AxisPos, NodeError> {
    let low = trim_ws(token).to_lowercase();
    if let Some(code) = bg_position_keyword_code(&low) {
        return Ok(AxisPos::keyword(code));
    }
    let len = length_from_css_token(token, entry, viewport_w, viewport_h)?;
    Ok(axis_from_length(len))
}

fn position_offset_axis(
    edge_token: &str,
    offset_token: &str,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<AxisPos, NodeError> {
    let code = position_keyword_code(&trim_ws(edge_token).to_lowercase()).ok_or_else(err_non_rep)?;
    let len = length_from_css_token(offset_token, entry, viewport_w, viewport_h)?;
    Ok(AxisPos {
        kind: AXIS_KIND_EDGE_OFFSET,
        keyword: code,
        unit: len.unit,
        value: len.value,
        px_term: len.px_term,
    })
}

fn position_layer_from_tokens(
    tokens: &[String],
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<(AxisPos, AxisPos), NodeError> {
    let mut toks: Vec<String> = tokens.iter().map(|t| trim_ws(t).to_string()).collect();
    if toks.len() == 1 {
        if let Some(canonical) = parse_object_position(&toks[0]) {
            toks = split_value_tokens(&canonical);
        }
    }
    let low: Vec<String> = toks.iter().map(|t| t.to_lowercase()).collect();
    if toks.len() <= 2 {
        let x_token = toks[0].clone();
        let y_token = if toks.len() == 2 {
            toks[1].clone()
        } else {
            "center".to_string()
        };
        let x = background_position_axis(&x_token, entry, viewport_w, viewport_h)?;
        let y = background_position_axis(&y_token, entry, viewport_w, viewport_h)?;
        return Ok((x, y));
    }
    if toks.len() == 3 || toks.len() == 4 {
        let is_h = |t: &str| t == "left" || t == "right";
        let is_v = |t: &str| t == "top" || t == "bottom";
        let is_kw = |t: &str| matches!(t, "left" | "right" | "top" | "bottom" | "center");
        let has_offset_next = |i: usize| -> bool {
            i + 1 < low.len() && !is_h(&low[i + 1]) && !is_v(&low[i + 1])
        };
        let mut i = 0usize;
        let mut x: Option<AxisPos> = None;
        let mut y: Option<AxisPos> = None;
        while i < toks.len() {
            let t = low[i].as_str();
            let h = is_h(t);
            let v = is_v(t);
            if h || v {
                let has_offset = i + 1 < toks.len() && !is_kw(&low[i + 1]);
                let axis = if has_offset {
                    position_offset_axis(&toks[i], &toks[i + 1], entry, viewport_w, viewport_h)?
                } else {
                    background_position_axis(&toks[i], entry, viewport_w, viewport_h)?
                };
                if h {
                    if x.is_some() {
                        return Err(err_non_rep());
                    }
                    x = Some(axis);
                } else {
                    if y.is_some() {
                        return Err(err_non_rep());
                    }
                    y = Some(axis);
                }
                i += if has_offset { 2 } else { 1 };
                continue;
            }
            if x.is_none() && !has_offset_next(i) {
                x = Some(background_position_axis(&toks[i], entry, viewport_w, viewport_h)?);
                i += 1;
                continue;
            }
            return Err(err_non_rep());
        }
        let center = background_position_axis("center", entry, viewport_w, viewport_h)?;
        let position_x = x.unwrap_or_else(|| center.clone());
        let position_y = y.unwrap_or(center);
        return Ok((position_x, position_y));
    }
    Err(err_non_rep())
}

fn background_size_layer(
    text: &str,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<(u32, SideLength, SideLength), NodeError> {
    let low = trim_ws(text).to_lowercase();
    if low == "cover" {
        return Ok((BG_SIZE_COVER, SideLength::unset(), SideLength::unset()));
    }
    if low == "contain" {
        return Ok((BG_SIZE_CONTAIN, SideLength::unset(), SideLength::unset()));
    }
    if low == "auto" {
        return Ok((BG_SIZE_AUTO, SideLength::unset(), SideLength::unset()));
    }
    let tokens = split_value_tokens(text);
    if tokens.is_empty() || tokens.len() > 2 {
        return Err(err_non_rep());
    }
    let size_token = |token: &str| -> Result<SideLength, NodeError> {
        if token.to_lowercase() == "auto" {
            return Ok(SideLength::new(0.0, SIDE_U2_AUTO));
        }
        length_from_css_token(token, entry, viewport_w, viewport_h)
    };
    let size_x = size_token(&tokens[0])?;
    let size_y = if tokens.len() == 2 {
        size_token(&tokens[1])?
    } else {
        SideLength::new(0.0, SIDE_U2_AUTO)
    };
    Ok((BG_SIZE_EXPLICIT, size_x, size_y))
}

fn background_position_layer(
    text: &str,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<(AxisPos, AxisPos), NodeError> {
    let tokens = split_value_tokens(text);
    if tokens.is_empty() {
        return Err(err_non_rep());
    }
    position_layer_from_tokens(&tokens, entry, viewport_w, viewport_h)
}

fn background_repeat_layer(text: &str) -> Result<(u32, u32), NodeError> {
    let low = text.to_lowercase();
    let tokens: Vec<&str> = low.split_whitespace().collect();
    let code_of = |t: &str| -> Option<u32> {
        Some(match t {
            "repeat" => BG_REPEAT_REPEAT,
            "no-repeat" => BG_REPEAT_NO_REPEAT,
            "space" => BG_REPEAT_SPACE,
            "round" => BG_REPEAT_ROUND,
            _ => return None,
        })
    };
    if tokens.len() == 1 {
        match tokens[0] {
            "repeat-x" => return Ok((BG_REPEAT_REPEAT, BG_REPEAT_NO_REPEAT)),
            "repeat-y" => return Ok((BG_REPEAT_NO_REPEAT, BG_REPEAT_REPEAT)),
            _ => {}
        }
        let code = code_of(tokens[0]).ok_or_else(err_non_rep)?;
        return Ok((code, code));
    }
    if tokens.len() == 2 {
        let x = code_of(tokens[0]).ok_or_else(err_non_rep)?;
        let y = code_of(tokens[1]).ok_or_else(err_non_rep)?;
        return Ok((x, y));
    }
    Err(err_non_rep())
}

fn bg_clip_code(keyword: &str) -> Option<u32> {
    Some(match keyword {
        "border-box" => BG_CLIP_BORDER_BOX,
        "padding-box" => BG_CLIP_PADDING_BOX,
        "content-box" => BG_CLIP_CONTENT_BOX,
        "text" => BG_CLIP_TEXT,
        _ => return None,
    })
}

fn bg_origin_code(keyword: &str) -> Option<u32> {
    Some(match keyword {
        "border-box" => BG_ORIGIN_BORDER_BOX,
        "padding-box" => BG_ORIGIN_PADDING_BOX,
        "content-box" => BG_ORIGIN_CONTENT_BOX,
        _ => return None,
    })
}

fn bg_attachment_code(keyword: &str) -> Option<u32> {
    Some(match keyword {
        "scroll" => BG_ATTACHMENT_SCROLL,
        "fixed" => BG_ATTACHMENT_FIXED,
        "local" => BG_ATTACHMENT_LOCAL,
        _ => return None,
    })
}

fn split_css_list(raw: Option<&String>) -> Option<Vec<String>> {
    let text = trim_ws(raw?).to_string();
    if text.is_empty() {
        return None;
    }
    let parts: Vec<String> = split_top_level(&text, ',')
        .into_iter()
        .map(|p| trim_ws(&p).to_string())
        .collect();
    if parts.is_empty() || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    Some(parts)
}

fn normalize_background_size_layers(entry: &ComputedEntry) -> Option<Vec<String>> {
    let raw = entry.effective.get("background-size")?;
    let trimmed = trim_ws(raw);
    if trimmed.is_empty() {
        return None;
    }
    let low = trimmed.to_lowercase();
    if low == "initial" || low == "unset" {
        return None;
    }
    let canonical = parse_background_size(raw)?;
    split_css_list(Some(&canonical))
}

fn normalize_background_position_layers(entry: &ComputedEntry) -> Option<Vec<String>> {
    let raw = entry.effective.get("background-position")?;
    let trimmed = trim_ws(raw);
    if trimmed.is_empty() {
        return None;
    }
    let low = trimmed.to_lowercase();
    if low == "initial" || low == "unset" {
        return None;
    }
    let canonical = parse_background_position(raw)?;
    split_css_list(Some(&canonical))
}

fn layer_value<'a>(list: &'a Option<Vec<String>>, index: usize, fallback: &'a str) -> &'a str {
    match list {
        Some(items) if !items.is_empty() => items[index % items.len()].as_str(),
        _ => fallback,
    }
}

fn object_fit_code(keyword: &str) -> Option<u32> {
    Some(match keyword {
        "fill" => OBJECT_FIT_FILL,
        "contain" => OBJECT_FIT_CONTAIN,
        "cover" => OBJECT_FIT_COVER,
        "none" => OBJECT_FIT_NONE,
        "scale-down" => OBJECT_FIT_SCALE_DOWN,
        _ => return None,
    })
}

fn object_position_axes(
    text: &str,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<(AxisPos, AxisPos), NodeError> {
    let trimmed = trim_ws(text);
    if trimmed.is_empty() {
        return Ok((AxisPos::unset(), AxisPos::unset()));
    }
    let tokens = split_value_tokens(&trimmed.to_lowercase());
    if tokens.is_empty() {
        return Ok((AxisPos::unset(), AxisPos::unset()));
    }
    if tokens.len() <= 2 {
        let canonical = parse_object_position(&tokens.join(" ")).ok_or_else(err_non_rep)?;
        let parts = split_value_tokens(&canonical);
        if parts.len() != 2 {
            return Err(err_non_rep());
        }
        let x = background_position_axis(&parts[0], entry, viewport_w, viewport_h)?;
        let y = background_position_axis(&parts[1], entry, viewport_w, viewport_h)?;
        return Ok((x, y));
    }
    position_layer_from_tokens(&tokens, entry, viewport_w, viewport_h)
}

fn is_default_object_position_axis(axis: &AxisPos) -> bool {
    if axis.kind == AXIS_KIND_UNSET {
        return true;
    }
    if axis.kind == AXIS_KIND_KEYWORD {
        return axis.keyword == POS_KEYWORD_CENTER;
    }
    let is_fifty_percent = if axis.unit == SIDE_U2_PERCENT {
        axis.value == 50.0
    } else if axis.unit == SIDE_U2_LINEAR {
        axis.value == 50.0 && axis.px_term.unwrap_or(0.0) == 0.0
    } else {
        false
    };
    if axis.kind == AXIS_KIND_LENGTH || axis.kind == AXIS_KIND_EDGE_OFFSET {
        return is_fifty_percent;
    }
    false
}

fn font_variant_mask(keywords: &[String]) -> Result<u32, NodeError> {
    if keywords.is_empty() {
        return Ok(0);
    }
    let mut mask = 0u32;
    for kw in keywords {
        let bit = match kw.as_str() {
            "normal" => 1,
            "lining-nums" => 2,
            "oldstyle-nums" => 4,
            "proportional-nums" => 8,
            "tabular-nums" => 16,
            "diagonal-fractions" => 32,
            "stacked-fractions" => 64,
            "ordinal" => 128,
            "slashed-zero" => 256,
            _ => return Err(err_non_rep()),
        };
        mask |= bit;
    }
    Ok(mask)
}

fn font_style_code(keyword: &str) -> Option<u32> {
    Some(match keyword {
        "normal" => FONT_STYLE_NORMAL,
        "italic" => FONT_STYLE_ITALIC,
        "oblique" => FONT_STYLE_OBLIQUE,
        _ => return None,
    })
}

fn word_break_code(keyword: &str) -> Option<u32> {
    Some(match keyword {
        "normal" => WORD_BREAK_NORMAL,
        "break-all" => WORD_BREAK_BREAK_ALL,
        "keep-all" => WORD_BREAK_KEEP_ALL,
        "break-word" => WORD_BREAK_BREAK_WORD,
        _ => return None,
    })
}

fn overflow_wrap_code(keyword: &str) -> Option<u32> {
    Some(match keyword {
        "normal" => OVERFLOW_WRAP_NORMAL,
        "break-word" => OVERFLOW_WRAP_BREAK_WORD,
        "anywhere" => OVERFLOW_WRAP_ANYWHERE,
        _ => return None,
    })
}

fn text_extras_row(entry: &ComputedEntry, side_tables: &mut SideTables) -> Result<Option<TextExtrasRow>, NodeError> {
    let flex_kind = entry.flex_class.kind;
    if entry.box_extras.is_none()
        && entry.font_family.is_none()
        && flex_kind == 0
        && entry.border_side_colors.is_none()
    {
        return Ok(None);
    }
    let default_extras = values::parse_font_variant_numeric("normal").unwrap_or_default();
    let _ = default_extras;
    let extras = entry.box_extras.clone();
    let stroke = extras.as_ref().and_then(|e| e.text_stroke.clone());
    let fill = extras.as_ref().and_then(|e| e.text_fill_color);
    let fvn = extras
        .as_ref()
        .map(|e| e.font_variant_numeric.clone())
        .unwrap_or_else(|| vec!["normal".to_string()]);
    let font_style_keyword = extras
        .as_ref()
        .map(|e| e.font_style.clone())
        .unwrap_or_else(|| "normal".to_string());
    let font_style = font_style_code(&font_style_keyword).ok_or_else(err_non_rep)?;
    let ws_keyword = extras
        .as_ref()
        .map(|e| e.white_space.clone())
        .unwrap_or_else(|| entry.white_space.clone());
    let wb_keyword = extras
        .as_ref()
        .map(|e| e.word_break.clone())
        .unwrap_or_else(|| "normal".to_string());
    let ow_keyword = extras
        .as_ref()
        .map(|e| e.overflow_wrap.clone())
        .unwrap_or_else(|| "normal".to_string());
    let white_space = lookup(V2_WHITE_SPACE, &ws_keyword).ok_or_else(err_non_rep)?;
    let word_break = word_break_code(&wb_keyword).ok_or_else(err_non_rep)?;
    let overflow_wrap = overflow_wrap_code(&ow_keyword).ok_or_else(err_non_rep)?;
    let font_family_id = match &entry.font_family {
        Some(family) => side_tables.intern_font_family(family),
        None => 0,
    };
    let text_stroke_width = match &stroke {
        Some(s) => {
            if !s.width.is_finite() || s.width < 0.0 {
                return Err(err_non_rep());
            }
            s.width
        }
        None => 0.0,
    };
    Ok(Some(TextExtrasRow {
        has_text_stroke: stroke.is_some(),
        text_stroke_width,
        text_stroke_color: stroke
            .as_ref()
            .map(|s| color_from(s.color))
            .unwrap_or([0.0, 0.0, 0.0, 0.0]),
        has_text_fill_color: fill.is_some(),
        text_fill_color: fill.unwrap_or([0.0, 0.0, 0.0, 0.0]),
        font_variant_numeric_mask: font_variant_mask(&fvn)?,
        font_family_id,
        font_style,
        white_space,
        word_break,
        overflow_wrap,
        flex_basis_kind: flex_kind,
        flex_basis_value: entry.flex_class.value,
        flex_basis_px_term: entry.flex_class.px_term,
        border_colors: entry.border_side_colors,
    }))
}

fn border_spacing_length(len: SideLength) -> Result<SideLength, NodeError> {
    if len.unit == SIDE_U2_PERCENT || len.unit == SIDE_U2_LINEAR {
        return Err(err_non_rep());
    }
    if !len.value.is_finite() || len.value < 0.0 {
        return Err(err_non_rep());
    }
    Ok(len)
}

fn table_styles_row(
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
) -> Result<Option<TableStylesRow>, NodeError> {
    let ts = match &entry.table_style {
        Some(ts) => ts,
        None => return Ok(None),
    };
    let table_layout = match ts.table_layout.as_str() {
        "auto" => TABLE_LAYOUT_AUTO,
        "fixed" => TABLE_LAYOUT_FIXED,
        _ => return Err(err_non_rep()),
    };
    let border_collapse = match ts.border_collapse.as_str() {
        "separate" => BORDER_COLLAPSE_SEPARATE,
        "collapse" => BORDER_COLLAPSE_COLLAPSE,
        _ => return Err(err_non_rep()),
    };
    let caption_side = match ts.caption_side.as_str() {
        "top" => CAPTION_SIDE_TOP,
        "bottom" => CAPTION_SIDE_BOTTOM,
        "left" => CAPTION_SIDE_LEFT,
        "right" => CAPTION_SIDE_RIGHT,
        _ => return Err(err_non_rep()),
    };
    let empty_cells = match ts.empty_cells.as_str() {
        "show" => EMPTY_CELLS_SHOW,
        "hide" => EMPTY_CELLS_HIDE,
        _ => return Err(err_non_rep()),
    };
    let spacing_text = trim_ws(&ts.border_spacing);
    let tokens = if spacing_text.is_empty() {
        Vec::new()
    } else {
        split_value_tokens(spacing_text)
    };
    if tokens.is_empty() || tokens.len() > 2 {
        return Err(err_non_rep());
    }
    let x = border_spacing_length(length_from_css_token(&tokens[0], entry, viewport_w, viewport_h)?)?;
    let y = if tokens.len() == 2 {
        border_spacing_length(length_from_css_token(&tokens[1], entry, viewport_w, viewport_h)?)?
    } else {
        SideLength::unset()
    };
    Ok(Some(TableStylesRow {
        table_layout,
        border_collapse,
        border_spacing_x: x,
        border_spacing_y: y,
        border_spacing_count: tokens.len() as u32,
        caption_side,
        empty_cells,
    }))
}

struct EasingFields {
    kind: u32,
    keyword: u32,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    steps_count: u32,
    steps_position: u32,
}

fn parse_js_number_strict(token: &str) -> Option<f64> {
    let t = token.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    // JS Number(): accept decimal/scientific forms (optional sign, digits, dot)
    let lower = t.to_lowercase();
    if !is_number_token(&lower) {
        return None;
    }
    let n: f64 = lower.parse().ok()?;
    if n.is_finite() {
        Some(n)
    } else {
        None
    }
}

fn easing_row(timing_function: &str) -> Result<EasingFields, NodeError> {
    let token = trim_ws(timing_function);
    if token.is_empty() {
        return Err(err_non_rep());
    }
    let low = token.to_lowercase();
    let mut out = EasingFields {
        kind: EASING_KIND_UNSET,
        keyword: 0,
        x1: 0.0,
        y1: 0.0,
        x2: 0.0,
        y2: 0.0,
        steps_count: 0,
        steps_position: 0,
    };
    let kw = match low.as_str() {
        "linear" => Some(EASING_KEYWORD_LINEAR),
        "ease" => Some(EASING_KEYWORD_EASE),
        "ease-in" => Some(EASING_KEYWORD_EASE_IN),
        "ease-out" => Some(EASING_KEYWORD_EASE_OUT),
        "ease-in-out" => Some(EASING_KEYWORD_EASE_IN_OUT),
        "step-start" => Some(EASING_KEYWORD_STEP_START),
        "step-end" => Some(EASING_KEYWORD_STEP_END),
        _ => None,
    };
    if let Some(code) = kw {
        out.kind = EASING_KIND_KEYWORD;
        out.keyword = code;
        return Ok(out);
    }
    if low.starts_with("cubic-bezier(") && low.ends_with(')') {
        let open = token.find('(').unwrap_or(0);
        let inner = &token[open + 1..token.len() - 1];
        let parts: Vec<String> = inner.split(',').map(|p| trim_ws(p).to_string()).collect();
        if parts.len() != 4 {
            return Err(err_non_rep());
        }
        let mut nums = [0.0f64; 4];
        for (i, p) in parts.iter().enumerate() {
            let n = parse_js_number_strict(p).ok_or_else(err_non_rep)?;
            if !n.is_finite() {
                return Err(err_non_rep());
            }
            nums[i] = n;
        }
        if nums[0] < 0.0 || nums[0] > 1.0 || nums[2] < 0.0 || nums[2] > 1.0 {
            return Err(err_non_rep());
        }
        out.kind = EASING_KIND_CUBIC_BEZIER;
        out.x1 = nums[0];
        out.y1 = nums[1];
        out.x2 = nums[2];
        out.y2 = nums[3];
        return Ok(out);
    }
    if low.starts_with("steps(") && low.ends_with(')') {
        let open = token.find('(').unwrap_or(0);
        let inner = &token[open + 1..token.len() - 1];
        let parts: Vec<String> = inner.split(',').map(|p| trim_ws(p).to_string()).collect();
        if parts.is_empty() || parts.len() > 2 {
            return Err(err_non_rep());
        }
        let count_f = parse_js_number_strict(&parts[0]).ok_or_else(err_non_rep)?;
        if !count_f.is_finite() || count_f.fract() != 0.0 || count_f < 1.0 {
            return Err(err_non_rep());
        }
        let count = count_f as u32;
        let pos_token = if parts.len() == 2 {
            parts[1].to_lowercase()
        } else {
            "end".to_string()
        };
        let pos = match pos_token.as_str() {
            "jump-start" => STEPS_JUMP_START,
            "jump-end" => STEPS_JUMP_END,
            "jump-none" => STEPS_JUMP_NONE,
            "jump-both" => STEPS_JUMP_BOTH,
            "start" => STEPS_START,
            "end" => STEPS_END,
            _ => return Err(err_non_rep()),
        };
        if pos == STEPS_JUMP_NONE && count < 2 {
            return Err(err_non_rep());
        }
        out.kind = EASING_KIND_STEPS;
        out.steps_count = count;
        out.steps_position = pos;
        return Ok(out);
    }
    Err(err_non_rep())
}

fn animations_row(entry: &ComputedEntry, side_tables: &mut SideTables) -> Result<Option<AnimationsRow>, NodeError> {
    let style: &AnimationStyle = match &entry.animation_style {
        Some(s) => s,
        None => return Ok(None),
    };
    let mut entries: Vec<AnimationEntryRow> = Vec::new();
    for rec in &style.animations {
        let easing = easing_row(&rec.timing_function)?;
        let unnamed = match &rec.name {
            None => true,
            Some(name) => {
                let trimmed = trim_ws(name);
                trimmed.is_empty() || trimmed.to_lowercase() == "none"
            }
        };
        let direction = match rec.direction.as_str() {
            "normal" => ANIM_DIRECTION_NORMAL,
            "reverse" => ANIM_DIRECTION_REVERSE,
            "alternate" => ANIM_DIRECTION_ALTERNATE,
            "alternate-reverse" => ANIM_DIRECTION_ALTERNATE_REVERSE,
            _ => return Err(err_non_rep()),
        };
        let fill_mode = match rec.fill_mode.as_str() {
            "none" => FILL_MODE_NONE,
            "forwards" => FILL_MODE_FORWARDS,
            "backwards" => FILL_MODE_BACKWARDS,
            "both" => FILL_MODE_BOTH,
            _ => return Err(err_non_rep()),
        };
        let play_state = match rec.play_state.as_str() {
            "running" => PLAY_STATE_RUNNING,
            "paused" => PLAY_STATE_PAUSED,
            _ => return Err(err_non_rep()),
        };
        if !rec.duration.is_finite() || !rec.delay.is_finite() {
            return Err(err_non_rep());
        }
        let (iteration_kind, iteration_count) = match &rec.iteration_count {
            AnimationIteration::Infinite => (ITERATION_KIND_INFINITE, 0.0),
            AnimationIteration::Finite(n) => {
                if !n.is_finite() || !(*n > 0.0) {
                    return Err(err_non_rep());
                }
                (ITERATION_KIND_FINITE, *n)
            }
        };
        let keyframes_ref = if unnamed {
            0
        } else {
            side_tables.intern_keyframes(rec.name.as_deref().unwrap_or(""))
        };
        entries.push(AnimationEntryRow {
            entry_kind: ANIM_ENTRY_ANIMATION,
            keyframes_ref,
            property_id: 0,
            duration: rec.duration,
            delay: rec.delay,
            easing_kind: easing.kind,
            easing_keyword: easing.keyword,
            bezier_x1: easing.x1,
            bezier_y1: easing.y1,
            bezier_x2: easing.x2,
            bezier_y2: easing.y2,
            steps_count: easing.steps_count,
            steps_position: easing.steps_position,
            iteration_kind,
            iteration_count,
            direction,
            fill_mode,
            play_state,
            easing_stops: Vec::new(),
        });
    }
    for rec in &style.transitions {
        let easing = easing_row(&rec.timing_function)?;
        if !rec.duration.is_finite() || !rec.delay.is_finite() {
            return Err(err_non_rep());
        }
        let property_id = side_tables.intern_property(&rec.property);
        entries.push(AnimationEntryRow {
            entry_kind: ANIM_ENTRY_TRANSITION,
            keyframes_ref: 0,
            property_id,
            duration: rec.duration,
            delay: rec.delay,
            easing_kind: easing.kind,
            easing_keyword: easing.keyword,
            bezier_x1: easing.x1,
            bezier_y1: easing.y1,
            bezier_x2: easing.x2,
            bezier_y2: easing.y2,
            steps_count: easing.steps_count,
            steps_position: easing.steps_position,
            iteration_kind: ITERATION_KIND_UNSET,
            iteration_count: 0.0,
            direction: ANIM_DIRECTION_UNSET,
            fill_mode: FILL_MODE_UNSET,
            play_state: PLAY_STATE_UNSET,
            easing_stops: Vec::new(),
        });
    }
    if entries.is_empty() {
        return Ok(None);
    }
    Ok(Some(AnimationsRow { entries }))
}

// ---------------------------------------------------------------------------
// Grid tracks (M236, mirrors JS `gridTracksRowFromStyle`)
// ---------------------------------------------------------------------------

fn grid_integer_token(text: &str) -> bool {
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

fn grid_track_node_from(
    track: &crate::grid::GridTrack,
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
    side_tables: &mut SideTables,
) -> Result<GridTrackNode, NodeError> {
    use crate::grid::{GridTrack, RepeatCount};
    match track {
        GridTrack::Auto => Ok(GridTrackNode::simple(GRID_TRACK_AUTO)),
        GridTrack::MinContent => Ok(GridTrackNode::simple(GRID_TRACK_MIN_CONTENT)),
        GridTrack::MaxContent => Ok(GridTrackNode::simple(GRID_TRACK_MAX_CONTENT)),
        GridTrack::Length { value, unit, expression } => {
            let len = if *unit == LenUnit::Calc {
                calc_length_or_linear(expression, entry, viewport_w, viewport_h)?
            } else {
                length_from_unit_enum(*value, unit)?
            };
            if !len.value.is_finite() {
                return Err(err_non_rep());
            }
            if len.unit != SIDE_U2_LINEAR && len.value < 0.0 {
                return Err(err_non_rep());
            }
            if len.unit == SIDE_U2_UNSET {
                return Err(err_non_rep());
            }
            let mut node = GridTrackNode::simple(GRID_TRACK_LENGTH);
            node.unit = len.unit;
            node.value = len.value;
            node.px_term = len.px_term;
            Ok(node)
        }
        GridTrack::Fr(value) => {
            if !value.is_finite() || *value < 0.0 {
                return Err(err_non_rep());
            }
            let mut node = GridTrackNode::simple(GRID_TRACK_FR);
            node.value = *value;
            Ok(node)
        }
        GridTrack::MinMax { min, max } => {
            let mut node = GridTrackNode::simple(GRID_TRACK_MINMAX);
            node.min = Some(Box::new(grid_track_node_from(min, entry, viewport_w, viewport_h, side_tables)?));
            node.max = Some(Box::new(grid_track_node_from(max, entry, viewport_w, viewport_h, side_tables)?));
            Ok(node)
        }
        GridTrack::FitContent { value } => {
            let inner = grid_track_node_from(value, entry, viewport_w, viewport_h, side_tables)?;
            if inner.kind != GRID_TRACK_LENGTH {
                return Err(err_non_rep());
            }
            let mut node = GridTrackNode::simple(GRID_TRACK_FIT_CONTENT);
            node.fit_value = Some(Box::new(inner));
            Ok(node)
        }
        GridTrack::Repeat { count, tracks } => {
            let mut node = GridTrackNode::simple(GRID_TRACK_REPEAT);
            match count {
                RepeatCount::Integer(n) => {
                    if *n < 1 {
                        return Err(err_non_rep());
                    }
                    node.count_kind = GRID_REPEAT_INTEGER;
                    node.count = *n;
                }
                RepeatCount::AutoFill => {
                    node.count_kind = GRID_REPEAT_AUTO_FILL;
                    node.count = 0;
                }
                RepeatCount::AutoFit => {
                    node.count_kind = GRID_REPEAT_AUTO_FIT;
                    node.count = 0;
                }
            }
            if tracks.is_empty() {
                return Err(err_non_rep());
            }
            let mut out = Vec::with_capacity(tracks.len());
            for child in tracks {
                out.push(grid_track_node_from(child, entry, viewport_w, viewport_h, side_tables)?);
            }
            node.tracks = out;
            Ok(node)
        }
        GridTrack::LineNames { names } => {
            if names.is_empty() {
                return Err(err_non_rep());
            }
            let mut node = GridTrackNode::simple(GRID_TRACK_LINE_NAMES);
            let mut ids = Vec::with_capacity(names.len());
            for name in names {
                ids.push(side_tables.intern_grid_line_name(name));
            }
            node.name_ids = ids;
            Ok(node)
        }
    }
}

/// JS `gridLineFromStyle`: parse a normalized grid-line string into the UST1
/// extension `GridLine` record. `auto` returns `None` (omitted default).
fn grid_line_from_style(
    text: &str,
    side_tables: &mut SideTables,
) -> Result<Option<GridLineRow>, NodeError> {
    let trimmed: String = trim_ws(text).split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        return Err(err_non_rep());
    }
    if trimmed.eq_ignore_ascii_case("auto") {
        return Ok(None);
    }
    if grid_integer_token(&trimmed) {
        let n: i64 = trimmed.parse().map_err(|_| err_non_rep())?;
        if n == 0 || n.unsigned_abs() > (1u64 << 53) - 1 {
            return Err(err_non_rep());
        }
        return Ok(Some(GridLineRow {
            kind: GRID_LINE_INTEGER,
            value: (n as i32) as u32,
            name: 0,
        }));
    }
    let tokens: Vec<&str> = trimmed.split(' ').collect();
    if tokens.len() > 3 {
        return Err(err_non_rep());
    }
    let mut span = false;
    let mut int_val: Option<i64> = None;
    let mut ident: Option<String> = None;
    for tok in &tokens {
        let low = tok.to_ascii_lowercase();
        if low == "span" {
            if span {
                return Err(err_non_rep());
            }
            span = true;
            continue;
        }
        if grid_integer_token(&low) {
            if int_val.is_some() {
                return Err(err_non_rep());
            }
            let n: i64 = low.parse().map_err(|_| err_non_rep())?;
            if n == 0 || n.unsigned_abs() > (1u64 << 53) - 1 {
                return Err(err_non_rep());
            }
            int_val = Some(n);
            continue;
        }
        if low == "auto" || ident.is_some() {
            return Err(err_non_rep());
        }
        ident = Some((*tok).to_string());
    }
    if span {
        if let Some(name) = ident {
            let nth = int_val.unwrap_or(1);
            if nth < 1 {
                return Err(err_non_rep());
            }
            let name_id = side_tables.intern_grid_line_name(&name);
            return Ok(Some(GridLineRow {
                kind: GRID_LINE_SPAN_NAMED,
                value: nth as u32,
                name: name_id,
            }));
        }
        return match int_val {
            Some(n) if n >= 1 => Ok(Some(GridLineRow {
                kind: GRID_LINE_SPAN,
                value: n as u32,
                name: 0,
            })),
            _ => Err(err_non_rep()),
        };
    }
    if let Some(name) = ident {
        let nth = int_val.unwrap_or(1);
        let name_id = side_tables.intern_grid_line_name(&name);
        return Ok(Some(GridLineRow {
            kind: GRID_LINE_NAMED,
            value: (nth as i32) as u32,
            name: name_id,
        }));
    }
    Err(err_non_rep())
}

fn grid_auto_flow_bits(text: &str) -> Result<u32, NodeError> {
    let tokens: Vec<String> = trim_ws(text)
        .to_ascii_lowercase()
        .split_whitespace()
        .map(|s| s.to_string())
        .collect();
    if tokens.is_empty() {
        return Err(err_non_rep());
    }
    let mut axis: Option<&str> = None;
    let mut dense = false;
    for tok in &tokens {
        if tok == "row" || tok == "column" {
            if axis.is_some() {
                return Err(err_non_rep());
            }
            axis = Some(if tok == "row" { "row" } else { "column" });
            continue;
        }
        if tok == "dense" {
            if dense {
                return Err(err_non_rep());
            }
            dense = true;
            continue;
        }
        return Err(err_non_rep());
    }
    let resolved = axis.unwrap_or("row");
    if resolved == "row" && !dense {
        return Ok(0);
    }
    Ok((if resolved == "column" {
        GRID_AUTO_FLOW_COLUMN
    } else {
        GRID_AUTO_FLOW_ROW
    }) | if dense { GRID_AUTO_FLOW_DENSE } else { 0 })
}

fn grid_auto_tracks_from_style(
    tracks: &[crate::grid::GridTrack],
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
    side_tables: &mut SideTables,
) -> Result<Option<Vec<GridTrackNode>>, NodeError> {
    if tracks.is_empty() {
        return Ok(None);
    }
    // CSS initial `grid-auto-*: auto` ([{type:'auto'}]) is the omitted default.
    if tracks.len() == 1 && matches!(tracks[0], crate::grid::GridTrack::Auto) {
        return Ok(None);
    }
    let mut out = Vec::with_capacity(tracks.len());
    for t in tracks {
        out.push(grid_track_node_from(t, entry, viewport_w, viewport_h, side_tables)?);
    }
    Ok(Some(out))
}

fn grid_tracks_row(
    entry: &ComputedEntry,
    viewport_w: f64,
    viewport_h: f64,
    side_tables: &mut SideTables,
) -> Result<Option<GridTracksRow>, NodeError> {
    let gs = match &entry.grid_style {
        Some(g) => g,
        None => return Ok(None),
    };
    let columns = &gs.template_columns;
    let rows = &gs.template_rows;
    // Template tracks intern their line names first so the gridLineNames pool
    // keeps the pre-M459 insertion order; placement payload lines follow.
    let template_row = if !columns.is_empty() && !rows.is_empty() {
        let mut column_tracks = Vec::with_capacity(columns.len());
        for t in columns {
            column_tracks.push(grid_track_node_from(t, entry, viewport_w, viewport_h, side_tables)?);
        }
        let mut row_tracks = Vec::with_capacity(rows.len());
        for t in rows {
            row_tracks.push(grid_track_node_from(t, entry, viewport_w, viewport_h, side_tables)?);
        }
        GridTracksRow {
            axis: GRID_AXIS_BOTH,
            tracks: column_tracks.clone(),
            column_tracks,
            row_tracks,
            ..GridTracksRow::default()
        }
    } else if !columns.is_empty() {
        let mut tracks = Vec::with_capacity(columns.len());
        for t in columns {
            tracks.push(grid_track_node_from(t, entry, viewport_w, viewport_h, side_tables)?);
        }
        GridTracksRow {
            axis: GRID_AXIS_COLUMNS,
            tracks,
            ..GridTracksRow::default()
        }
    } else if !rows.is_empty() {
        let mut tracks = Vec::with_capacity(rows.len());
        for t in rows {
            tracks.push(grid_track_node_from(t, entry, viewport_w, viewport_h, side_tables)?);
        }
        GridTracksRow {
            axis: GRID_AXIS_ROWS,
            tracks,
            ..GridTracksRow::default()
        }
    } else {
        GridTracksRow::default()
    };
    let auto_flow = grid_auto_flow_bits(&gs.auto_flow)?;
    let column_start = grid_line_from_style(&gs.column_start, side_tables)?;
    let column_end = grid_line_from_style(&gs.column_end, side_tables)?;
    let row_start = grid_line_from_style(&gs.row_start, side_tables)?;
    let row_end = grid_line_from_style(&gs.row_end, side_tables)?;
    let auto_columns =
        grid_auto_tracks_from_style(&gs.auto_columns, entry, viewport_w, viewport_h, side_tables)?;
    let auto_rows =
        grid_auto_tracks_from_style(&gs.auto_rows, entry, viewport_w, viewport_h, side_tables)?;
    let has_payload = auto_flow != 0
        || column_start.is_some()
        || column_end.is_some()
        || row_start.is_some()
        || row_end.is_some()
        || auto_columns.is_some()
        || auto_rows.is_some();
    let mut row = if template_row.axis != 0 {
        template_row
    } else if has_payload {
        // Placement/auto-flow-only rows: UST1 tracks must stay non-empty, so
        // carry one implicit auto track alongside the extension payload.
        GridTracksRow {
            axis: GRID_AXIS_COLUMNS,
            tracks: vec![GridTrackNode::simple(GRID_TRACK_AUTO)],
            ..GridTracksRow::default()
        }
    } else {
        return Ok(None);
    };
    if has_payload {
        row.grid_flags = GRID_FLAG_EXPLICIT;
        row.auto_flow = auto_flow;
        if let Some(line) = column_start {
            row.column_start = line;
        }
        if let Some(line) = column_end {
            row.column_end = line;
        }
        if let Some(line) = row_start {
            row.row_start = line;
        }
        if let Some(line) = row_end {
            row.row_end = line;
        }
        if let Some(tracks) = auto_columns {
            row.auto_columns = tracks;
        }
        if let Some(tracks) = auto_rows {
            row.auto_rows = tracks;
        }
    }
    Ok(Some(row))
}

pub(crate) fn emit_node(
    entry: &ComputedEntry,
    side_tables: &mut SideTables,
    viewport_w: f64,
    viewport_h: f64,
    schema_rev: u32,
) -> Result<[u32; 128], NodeError> {
    if let Some(err) = entry.error {
        return Err(err);
    }
    let mut words = [0u32; 128];
    let raw_display = write_layout_fields(&mut words, entry)?;

    // 1. gradients (record-level single gradient)
    let mut gradient_ref = 0u32;
    if let Some(g) = &entry.single_gradient {
        let row = gradient_row(entry, g, viewport_w, viewport_h)?;
        gradient_ref = side_tables.intern_gradient(row);
    }
    // 2. shadows
    let mut shadow_ref = 0u32;
    if let Some(row) = build_shadows_row(entry)? {
        shadow_ref = side_tables.intern_shadows(row);
    }
    // 3. transforms
    let mut transform_ref = 0u32;
    let mut transform_pct_flags = 0u32;
    if let Some(row) = transform_row(entry, viewport_w, viewport_h)? {
        transform_pct_flags = transform_pct_flags_from_row(&row);
        transform_ref = side_tables.intern_transform(row);
    }
    // 4. clipShapes
    let mut clip_ref = 0u32;
    if let Some(shape) = entry.box_extras.as_ref().and_then(|e| e.clip_path.as_ref()) {
        let row = clip_shape_row(shape, entry, viewport_w, viewport_h)?;
        clip_ref = side_tables.intern_clip_shape(row);
    }
    // 5/6. filters + backdropFilters
    let mut filter_ref = 0u32;
    if let Some(extras) = &entry.box_extras {
        if let Some(row) = filter_row_from_chain(&extras.filter, side_tables)? {
            filter_ref = side_tables.intern_filters(row);
        }
    }
    let mut backdrop_ref = 0u32;
    if let Some(extras) = &entry.box_extras {
        if let Some(row) = filter_row_from_chain(&extras.backdrop_filter, side_tables)? {
            backdrop_ref = side_tables.intern_backdrop_filters(row);
        }
    }

    // 7. images
    // M255 word-119 policy: intern the images row (and set word 119) only
    // when paint-relevant — a real single image url, a non-default
    // `object-fit` (not `fill`) or a non-default `object-position` (not
    // `50% 50%` / center). Multi-url background layers intern their own
    // images rows through backgroundLayers[].imageRef and leave word 119 = 0.
    let layers = match &entry.background_layers {
        Some(l) if !l.is_empty() => Some(l),
        _ => None,
    };
    let single_url = entry.single_url.as_deref();
    let mut images_word_id = 0u32;
    let mut layer_image_ids: Vec<u32> = vec![0; layers.map(|l| l.len()).unwrap_or(0)];
    let box_present = entry.box_extras.is_some();
    let mut fit_code = 0u32;
    let mut pos_x = AxisPos::unset();
    let mut pos_y = AxisPos::unset();
    if let Some(extras) = &entry.box_extras {
        fit_code = object_fit_code(&extras.object_fit).ok_or_else(err_non_rep)?;
        let (x, y) = object_position_axes(&extras.object_position, entry, viewport_w, viewport_h)?;
        pos_x = x;
        pos_y = y;
    }
    let fit_non_default = box_present && fit_code != OBJECT_FIT_FILL;
    let position_non_default = box_present
        && !(is_default_object_position_axis(&pos_x) && is_default_object_position_axis(&pos_y));
    if single_url.is_some() || fit_non_default || position_non_default {
        let row = ImagesRow {
            resource_id: match single_url {
                Some(url) => side_tables.intern_resource(url),
                None => 0,
            },
            intrinsic_width: 0.0,
            intrinsic_height: 0.0,
            object_fit: fit_code,
            object_position_x: pos_x,
            object_position_y: pos_y,
        };
        images_word_id = side_tables.intern_images(row);
        if let (Some(url), Some(layers)) = (single_url, layers) {
            for (i, layer) in layers.iter().enumerate() {
                if let BgImageLayer::Url(u) = layer {
                    if u == url && i < layer_image_ids.len() {
                        layer_image_ids[i] = images_word_id;
                    }
                }
            }
        }
    }

    // 8. backgroundLayers
    let mut bg_layers_ref = 0u32;
    if let Some(layers) = layers {
        let size_list = normalize_background_size_layers(entry);
        let position_list = normalize_background_position_layers(entry);
        let repeat_list = split_css_list(entry.effective.get("background-repeat"));
        let clip_list = split_css_list(entry.effective.get("background-clip"));
        let origin_list = split_css_list(entry.effective.get("background-origin"));
        let attachment_list = split_css_list(entry.effective.get("background-attachment"));
        let box_clip_fallback = entry
            .box_extras
            .as_ref()
            .and_then(|e| e.background_clip.clone())
            .unwrap_or_else(|| "border-box".to_string());
        let mut row_layers = Vec::with_capacity(layers.len());
        for (index, layer) in layers.iter().enumerate() {
            let (kind, gradient_ref_layer, image_ref_layer) = match layer {
                BgImageLayer::Gradient(g) => {
                    let row = gradient_row(entry, g, viewport_w, viewport_h)?;
                    let id = side_tables.intern_gradient(row);
                    (BG_LAYER_GRADIENT, id, 0u32)
                }
                BgImageLayer::Url(url) => {
                    let mut id = layer_image_ids.get(index).copied().unwrap_or(0);
                    if id == 0 {
                        let row = ImagesRow {
                            resource_id: side_tables.intern_resource(url),
                            intrinsic_width: 0.0,
                            intrinsic_height: 0.0,
                            object_fit: 0,
                            object_position_x: AxisPos::unset(),
                            object_position_y: AxisPos::unset(),
                        };
                        id = side_tables.intern_images(row);
                        if index < layer_image_ids.len() {
                            layer_image_ids[index] = id;
                        }
                    }
                    (BG_LAYER_IMAGE, 0u32, id)
                }
            };
            let size_text = layer_value(&size_list, index, "auto").to_string();
            let (size_kind, size_x, size_y) =
                background_size_layer(&size_text, entry, viewport_w, viewport_h)?;
            let position_text = layer_value(&position_list, index, "0% 0%").to_string();
            let (position_x, position_y) =
                background_position_layer(&position_text, entry, viewport_w, viewport_h)?;
            let repeat_text = layer_value(&repeat_list, index, "repeat").to_string();
            let (repeat_x, repeat_y) = background_repeat_layer(&repeat_text)?;
            let clip_text = layer_value(&clip_list, index, &box_clip_fallback).to_string();
            let clip_low = trim_ws(&clip_text).to_lowercase();
            let clip_code = bg_clip_code(&clip_low)
                .or_else(|| bg_clip_code(&box_clip_fallback))
                .ok_or_else(err_non_rep)?;
            let origin_text = layer_value(&origin_list, index, "padding-box").to_string();
            let origin_low = trim_ws(&origin_text).to_lowercase();
            let origin_code = bg_origin_code(&origin_low).ok_or_else(err_non_rep)?;
            let attachment_text = layer_value(&attachment_list, index, "scroll").to_string();
            let attachment_low = trim_ws(&attachment_text).to_lowercase();
            let attachment_code = bg_attachment_code(&attachment_low).ok_or_else(err_non_rep)?;
            row_layers.push(BgLayerRow {
                kind,
                color: [0.0, 0.0, 0.0, 0.0],
                gradient_ref: gradient_ref_layer,
                image_ref: image_ref_layer,
                size_kind,
                size_x,
                size_y,
                position_x,
                position_y,
                repeat_x,
                repeat_y,
                clip: clip_code,
                origin: origin_code,
                attachment: attachment_code,
            });
        }
        let row_id = side_tables.intern_background_layers(BackgroundLayersRow { layers: row_layers });
        if row_id != 0 {
            bg_layers_ref = row_id;
        }
    }

    // 9. animations
    let mut animation_ref = 0u32;
    if let Some(row) = animations_row(entry, side_tables)? {
        animation_ref = side_tables.intern_animations(row);
    }
    // 10. textExtras
    let mut text_extras_ref = 0u32;
    if let Some(row) = text_extras_row(entry, side_tables)? {
        text_extras_ref = side_tables.intern_text_extras(row);
    }
    // 11. tableStyles
    let mut table_styles_ref = 0u32;
    if let Some(row) = table_styles_row(entry, viewport_w, viewport_h)? {
        table_styles_ref = side_tables.intern_table_styles(row);
    }
    // 12. gridTracks (M236)
    let mut grid_tracks_ref = 0u32;
    if let Some(row) = grid_tracks_row(entry, viewport_w, viewport_h, side_tables)? {
        grid_tracks_ref = side_tables.intern_grid_tracks(row);
    }

    words[W_GRADIENT_REF] = gradient_ref;
    words[W_SHADOW_REF] = shadow_ref;
    words[W_TRANSFORM_REF] = transform_ref;
    words[W_CLIP_SHAPE_REF] = clip_ref;
    words[W_FILTER_REF] = filter_ref;
    words[W_BACKDROP_FILTER_REF] = backdrop_ref;
    words[W_BG_LAYERS_REF] = bg_layers_ref;
    words[W_GRID_TRACKS_REF] = grid_tracks_ref;
    words[W_ANIMATION_REF] = animation_ref;
    words[W_TEXT_EXTRAS_REF] = text_extras_ref;
    words[W_TABLE_STYLE_REF] = table_styles_ref;
    words[W_IMAGE_REF] = images_word_id;

    // paint/font words
    let rec = &entry.record;
    words[W_BORDER_STYLE] = rec.read_u32(L_BORDER_STYLE);
    words[W_VISIBILITY] = rec.read_u32(L_VISIBILITY);
    words[W_POINTER_EVENTS] = rec.read_u32(L_POINTER_EVENTS);
    words[W_TEXT_TRANSFORM] = rec.read_u32(L_TEXT_TRANSFORM);
    let paint_f32_pairs: &[(usize, usize)] = &[
        (W_BG_COLOR_R, L_BG_COLOR_R),
        (W_BG_COLOR_G, L_BG_COLOR_G),
        (W_BG_COLOR_B, L_BG_COLOR_B),
        (W_BG_COLOR_A, L_BG_COLOR_A),
        (W_COLOR_R, L_COLOR_R),
        (W_COLOR_G, L_COLOR_G),
        (W_COLOR_B, L_COLOR_B),
        (W_COLOR_A, L_COLOR_A),
        (W_BORDER_COLOR_R, L_BORDER_COLOR_R),
        (W_BORDER_COLOR_G, L_BORDER_COLOR_G),
        (W_BORDER_COLOR_B, L_BORDER_COLOR_B),
        (W_BORDER_COLOR_A, L_BORDER_COLOR_A),
        (W_RADIUS_TL, L_RADIUS_TL),
        (W_RADIUS_TR, L_RADIUS_TR),
        (W_RADIUS_BR, L_RADIUS_BR),
        (W_RADIUS_BL, L_RADIUS_BL),
        (W_LETTER_SPACING, L_LETTER_SPACING),
        (W_FONT_WEIGHT, L_FONT_WEIGHT),
    ];
    for (word, slot) in paint_f32_pairs {
        let value = rec.read_f32(*slot) as f64;
        words[*word] = f32_bits(value)?;
    }

    // Rev2 (M369 W3.5 S4b) extras-only pack: computed first so a rev2 tree
    // whose node uses no extras slots emits exactly the byte-identical rev1
    // record (matching the JS emitter, which only flips word 0 to rev2 when
    // the packed extras are non-zero). Rev3 (M441) reuses the same payload
    // and adds word 126 bit 20 (`background-clip: text`); under a rev3 tree
    // rows that use any extras slot (including bit 20) emit schema rev 3 and
    // extras-free rows stay byte-identical rev1.
    let mut rev2_flags = 0u32;
    let mut rev2_ref = 0u32;
    let mut gradient_registry_size = None;
    if schema_rev >= STYLE_SCHEMA_REV_2 {
        let extras = &entry.extras_rev2;
        rev2_flags = extras.flags;
        if let Some(gradient) = &extras.text_gradient {
            let row = gradient_row(entry, gradient, viewport_w, viewport_h)?;
            rev2_ref = side_tables.intern_gradient(row);
            rev2_flags |= EXTRAS_TEXT_GRADIENT_BIT;
        } else {
            rev2_flags &= !EXTRAS_TEXT_GRADIENT_BIT;
        }
        // `::selection` pseudo rows carry the selectionStyle slot bit.
        if entry.is_selection_pseudo {
            rev2_flags |= EXTRAS_SELECTION_STYLE_BIT;
        }
        gradient_registry_size = Some(side_tables.gradients.len() as u32);
    }
    let has_extras = rev2_flags != 0 || rev2_ref != 0;
    let emitted_rev = if schema_rev == STYLE_SCHEMA_REV_3 && has_extras {
        STYLE_SCHEMA_REV_3
    } else if schema_rev == STYLE_SCHEMA_REV_2 && has_extras {
        STYLE_SCHEMA_REV_2
    } else if schema_rev >= STYLE_SCHEMA_REV_1 {
        STYLE_SCHEMA_REV_1
    } else {
        STYLE_SCHEMA_REV_0
    };

    // Rev1 extension words 120..125. Rev0 inputs leave them zero and keep
    // word 0 == 0 so the legacy 128-word record stays byte-identical.
    // Rev2/rev3 reuse the exact rev1 payload and add the extras-only pack in
    // words 126/127.
    if emitted_rev >= STYLE_SCHEMA_REV_1 {
        words[W_SCHEMA_REV] = emitted_rev;
        words[W_DISPLAY_OVERRIDE] = side_display_code(raw_display).ok_or_else(err_non_rep)?;
        words[W_TEXT_OVERFLOW] = text_overflow_code(entry);
        let (va_unit, va_value_bits) = vertical_align_numeric(entry);
        words[W_VERTICAL_ALIGN_UNIT] = va_unit;
        words[W_VERTICAL_ALIGN_VALUE] = va_value_bits;
        // Placeholder until the font chain registry comes online (M112).
        words[W_FONT_CHAIN_ID] = 0;
        words[W_TRANSFORM_PCT_FLAGS] = transform_pct_flags;
    }
    if emitted_rev == STYLE_SCHEMA_REV_2 || emitted_rev == STYLE_SCHEMA_REV_3 {
        words[W_EXTRAS_FLAGS] = rev2_flags;
        words[W_EXTRAS_REF] = rev2_ref;
    }
    // Release fail-closed self-check: an invalid rev0/rev1/rev2/rev3 record
    // would fail the row (error 1 + side-table rollback) instead of being
    // emitted.
    let validation = if emitted_rev >= STYLE_SCHEMA_REV_1 {
        crate::rev1::validate_style_record(
            &words,
            &crate::rev1::ValidateOptions {
                font_chain_registry_size: None,
                expected_transform_pct_flags: Some(transform_pct_flags),
                gradient_registry_size,
            },
        )
    } else {
        crate::rev1::validate_style_record(&words, &crate::rev1::ValidateOptions::default())
    };
    validation.map_err(|_| err_non_rep())?;
    Ok(words)
}

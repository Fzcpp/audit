//! Port of `sampleAnimatedStyle` / `sampleRecordAtElapsed` /
//! `sampleAnimationProgress` from `src/air-runtime/render-plan.mjs` and
//! `src/air-style/values.mjs`.
//!
//! Animations are pure per-time sampling of the structured animation records
//! decoded from the UST1 `animations` side row against KEY1 keyframes:
//! delay/iteration/direction/fill/paused progress, per-segment easing
//! (``animation-timing-function`` on the starting stop wins, else the
//! animation-level easing), multi-record composition in order (later
//! in-effect record wins per property; missing 0%/100% endpoints synthesize
//! from the previous record or the static style), premultiplied color mixes,
//! linear matrix/radius/length mixes, discrete border-style flips, the CSS
//! visibility interpolation rule, box/text shadow list interpolation with
//! inset-mismatch discrete fallback, and the two-pass `currentColor`
//! evaluation (`color` samples first; color-carrying properties re-parse with
//! the animated color as `currentColor`).

use std::collections::BTreeMap;

use crate::anim::{
    AnimationSpec, AnimationStyle, IterationCount, FILL_MODE_BACKWARDS, FILL_MODE_BOTH,
    FILL_MODE_FORWARDS, PLAY_STATE_PAUSED,
};
use crate::easing::evaluate_timing_function;
use crate::key1::{KeyframeFrame, KeyframesBlob};
use crate::style_row::{RuntimeShadowLayer, StyleStatic, TextShadowLayer, IDENTITY_MATRIX};
use crate::values::{self, Color, LengthCtx, LenUnit, TransformOutcome};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnimKind {
    Opacity,
    Transform,
    Color,
    BgColor,
    BorderColor,
    BorderWidth,
    BorderStyle,
    Radius,
    Visibility,
    Shadow,
    TextShadow,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PauseElapsed {
    /// Index into the AnimNodeRow table of the sampled call.
    pub node_row: u32,
    /// Index into the node's decoded animation records (AnimationsRow entries
    /// of kind animation, in row order).
    pub record_index: u32,
    pub elapsed_ms: f64,
}

/// Per-sample context supplied through the opt-in `anim-v2` context block
/// (`SAMPLE_FLAG_CONTEXT`, see `ABI.md`). The default matches the original
/// hardcoded `sampleAnimatedStyle` fallbacks: viewport `{0, 0}`,
/// `rootFontSize 16`, `startMs 0`, no per-record pause overrides.
#[derive(Debug, Clone, PartialEq)]
pub struct SampleContext {
    pub viewport_width: f64,
    pub viewport_height: f64,
    pub root_font_size: f64,
    pub start_ms: f64,
    pub pause_elapsed: Vec<PauseElapsed>,
}

impl Default for SampleContext {
    fn default() -> Self {
        Self {
            viewport_width: 0.0,
            viewport_height: 0.0,
            root_font_size: 16.0,
            start_ms: 0.0,
            pause_elapsed: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AnimOverrides {
    pub opacity: Option<f64>,
    pub transform: Option<[f64; 6]>,
    pub color: Option<[f64; 4]>,
    pub bg_color: Option<[f64; 4]>,
    pub border_color: Option<[f64; 4]>,
    pub border_width: Option<f64>,
    pub border_style: Option<u32>,
    pub radius: Option<[f64; 4]>,
    pub visibility: Option<u32>,
    pub shadow: Option<Vec<RuntimeShadowLayer>>,
    pub text_shadow: Option<Vec<TextShadowLayer>>,
}

impl AnimOverrides {
    pub fn is_empty(&self) -> bool {
        self.opacity.is_none()
            && self.transform.is_none()
            && self.color.is_none()
            && self.bg_color.is_none()
            && self.border_color.is_none()
            && self.border_width.is_none()
            && self.border_style.is_none()
            && self.radius.is_none()
            && self.visibility.is_none()
            && self.shadow.is_none()
            && self.text_shadow.is_none()
    }
}

fn clamp01(v: f64) -> f64 {
    if v.is_nan() || v < 0.0 {
        0.0
    } else if v > 1.0 {
        1.0
    } else {
        v
    }
}

fn finite_or(v: f64, fallback: f64) -> f64 {
    if v.is_finite() {
        v
    } else {
        fallback
    }
}

fn clean_matrix(mut m: [f64; 6]) -> [f64; 6] {
    for v in m.iter_mut() {
        if v.abs() < 1e-12 {
            *v = 0.0;
        }
    }
    m
}

fn to_values_color(c: [f64; 4]) -> Color {
    Color { r: c[0], g: c[1], b: c[2], a: c[3] }
}

fn from_values_color(c: Color) -> [f64; 4] {
    [clamp01(c.r), clamp01(c.g), clamp01(c.b), clamp01(c.a)]
}

/// Premultiplied color interpolation matching the shader mix used for
/// gradient stops (`mixAnimatedColors`).
pub(crate) fn mix_animated_colors(c0: [f64; 4], c1: [f64; 4], f: f64) -> [f64; 4] {
    let a0 = c0[3];
    let a1 = c1[3];
    let a = a0 + (a1 - a0) * f;
    if a <= 0.0 {
        return [0.0, 0.0, 0.0, 0.0];
    }
    let r = (c0[0] * a0 + (c1[0] * a1 - c0[0] * a0) * f) / a;
    let g = (c0[1] * a0 + (c1[1] * a1 - c0[1] * a0) * f) / a;
    let b = (c0[2] * a0 + (c1[2] * a1 - c0[2] * a0) * f) / a;
    [clamp01(r), clamp01(g), clamp01(b), clamp01(a)]
}

#[derive(Debug, Clone, PartialEq)]
enum SwValue {
    Str(String),
    Number(f64),
    Transform([f64; 6]),
    Color([f64; 4]),
    BorderStyle(u32),
    Visibility(u32),
    Shadow(Vec<RuntimeShadowLayer>),
    TextShadow(Vec<TextShadowLayer>),
}

#[derive(Debug, Clone)]
struct Stop {
    offset: f64,
    value: SwValue,
    timing_function: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
enum ParsedValue {
    Number(f64),
    Transform([f64; 6]),
    Color([f64; 4]),
    BorderStyle(u32),
    Visibility(u32),
    Shadow(Vec<RuntimeShadowLayer>),
    TextShadow(Vec<TextShadowLayer>),
}

struct Ctx {
    length_ctx: LengthCtx,
    transform_ctx: LengthCtx,
}

struct Sampler<'a> {
    spec: &'a AnimationSpec,
    progress: f64,
}

impl<'a> Sampler<'a> {
    fn ease_local(&self, local: f64) -> f64 {
        match self.spec.easing.evaluate(local) {
            Some(v) if v.is_finite() => v,
            _ => local,
        }
    }

    fn ease_segment(&self, stop: &Stop, local: f64) -> Option<f64> {
        let tf = stop.timing_function.as_deref()?;
        if tf.trim().is_empty() {
            return None;
        }
        evaluate_timing_function(tf, local)
    }
}

fn make_ctx(static_style: &StyleStatic, context: &SampleContext) -> Ctx {
    let font_size = if static_style.font_size.is_finite() && static_style.font_size > 0.0 {
        static_style.font_size
    } else {
        16.0
    };
    let root_font_size = if context.root_font_size.is_finite() && context.root_font_size >= 0.0 {
        context.root_font_size
    } else {
        16.0
    };
    let viewport_w = if context.viewport_width.is_finite() && context.viewport_width >= 0.0 {
        context.viewport_width
    } else {
        0.0
    };
    let viewport_h = if context.viewport_height.is_finite() && context.viewport_height >= 0.0 {
        context.viewport_height
    } else {
        0.0
    };
    // `percentBase = viewport.width || fontSize` (JS truthiness: width 0 falls
    // back to the element font size).
    let percent_base = if viewport_w != 0.0 { viewport_w } else { font_size };
    let length_ctx = LengthCtx::new(font_size, root_font_size, viewport_w, viewport_h)
        .with_percent_base(percent_base);
    let transform_ctx = LengthCtx::new(font_size, root_font_size, viewport_w, viewport_h);
    Ctx { length_ctx, transform_ctx }
}

fn static_sw_value(kind: AnimKind, style: &StyleStatic) -> SwValue {
    match kind {
        AnimKind::Opacity => SwValue::Number(style.opacity),
        AnimKind::Transform => SwValue::Transform(style.transform),
        AnimKind::Color => SwValue::Color(style.color),
        AnimKind::BgColor => SwValue::Color(style.bg_color),
        AnimKind::BorderColor => SwValue::Color(style.border_color),
        AnimKind::BorderWidth => SwValue::Number(style.border_width),
        AnimKind::BorderStyle => SwValue::BorderStyle(style.border_style),
        AnimKind::Radius => SwValue::Number(style.radius[0]),
        AnimKind::Visibility => SwValue::Visibility(style.visibility),
        AnimKind::Shadow => SwValue::Shadow(style.shadow_box.clone()),
        AnimKind::TextShadow => SwValue::TextShadow(style.shadow_text.clone()),
    }
}

fn parsed_to_sw(value: &ParsedValue) -> SwValue {
    match value {
        ParsedValue::Number(v) => SwValue::Number(*v),
        ParsedValue::Transform(m) => SwValue::Transform(*m),
        ParsedValue::Color(c) => SwValue::Color(*c),
        ParsedValue::BorderStyle(c) => SwValue::BorderStyle(*c),
        ParsedValue::Visibility(c) => SwValue::Visibility(*c),
        ParsedValue::Shadow(l) => SwValue::Shadow(l.clone()),
        ParsedValue::TextShadow(l) => SwValue::TextShadow(l.clone()),
    }
}

fn decl<'a>(decls: &'a BTreeMap<String, String>, prop: &str) -> Option<&'a str> {
    decls.get(prop).map(|s| s.as_str())
}

fn expand_four_tokens(raw: &str) -> Option<[String; 4]> {
    let flat = values::split_value_tokens(values::trim_ws(raw));
    if flat.is_empty() || flat.len() > 4 || flat.iter().any(|t| t == "/") {
        return None;
    }
    let (t, r, b, l) = match flat.len() {
        1 => (flat[0].clone(), flat[0].clone(), flat[0].clone(), flat[0].clone()),
        2 => (flat[0].clone(), flat[1].clone(), flat[0].clone(), flat[1].clone()),
        3 => (flat[0].clone(), flat[1].clone(), flat[2].clone(), flat[1].clone()),
        _ => (flat[0].clone(), flat[1].clone(), flat[2].clone(), flat[3].clone()),
    };
    Some([t, r, b, l])
}

fn side_index(side: &str) -> usize {
    match side {
        "top" => 0,
        "right" => 1,
        "bottom" => 2,
        _ => 3,
    }
}

fn shorthand_prop(prop: &str, value: &str, key: &str) -> Option<String> {
    let props = values::expand_shorthand(prop, value, None)?;
    props.into_iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

fn keyframe_border_side_value(decls: &BTreeMap<String, String>, side: &str, kind: &str) -> Option<String> {
    let side_prop = format!("border-{side}-{kind}");
    if let Some(v) = decl(decls, &side_prop) {
        return Some(v.to_string());
    }
    let shorthand_key = if kind == "color" { "border-color" } else { "border-width" };
    if let Some(sh) = decl(decls, shorthand_key) {
        let expanded = expand_four_tokens(sh)?;
        return Some(expanded[side_index(side)].clone());
    }
    let side_shorthand = decl(decls, &format!("border-{side}"));
    let all_shorthand = decl(decls, "border");
    let chosen = side_shorthand.or(all_shorthand)?;
    let prop = if side_shorthand.is_some() { format!("border-{side}") } else { "border".to_string() };
    shorthand_prop(&prop, chosen, &side_prop)
}

fn extract_background_color_decl(decls: &BTreeMap<String, String>) -> Option<String> {
    if let Some(v) = decl(decls, "background-color") {
        return Some(v.to_string());
    }
    let bg = decl(decls, "background")?;
    shorthand_prop("background", bg, "background-color")
}

fn extract_border_color_decl(decls: &BTreeMap<String, String>) -> Option<String> {
    if let Some(v) = decl(decls, "border-color") {
        let expanded = expand_four_tokens(v)?;
        return Some(expanded[0].clone());
    }
    for side in ["top", "right", "bottom", "left"] {
        if let Some(v) = keyframe_border_side_value(decls, side, "color") {
            return Some(v);
        }
    }
    None
}

fn extract_border_width_decl(decls: &BTreeMap<String, String>) -> Option<String> {
    if let Some(v) = decl(decls, "border-width") {
        let expanded = expand_four_tokens(v)?;
        return Some(expanded[0].clone());
    }
    for side in ["top", "right", "bottom", "left"] {
        if let Some(v) = keyframe_border_side_value(decls, side, "width") {
            return Some(v);
        }
    }
    None
}

fn extract_border_radius_decl(decls: &BTreeMap<String, String>) -> Option<String> {
    let direct = decl(decls, "border-radius")?;
    let expanded = expand_four_tokens(direct)?;
    Some(expanded[0].clone())
}

fn keyframe_border_side_style(decls: &BTreeMap<String, String>) -> Option<String> {
    if let Some(v) = decl(decls, "border-top-style") {
        return Some(v.to_string());
    }
    let side_shorthand = decl(decls, "border-top");
    let all_shorthand = decl(decls, "border");
    let chosen = side_shorthand.or(all_shorthand)?;
    let prop = if side_shorthand.is_some() { "border-top" } else { "border" };
    shorthand_prop(prop, chosen, "border-top-style")
}

fn extract_border_style_decl(decls: &BTreeMap<String, String>) -> Option<String> {
    if let Some(v) = decl(decls, "border-style") {
        let expanded = expand_four_tokens(v)?;
        return Some(expanded[0].clone());
    }
    keyframe_border_side_style(decls)
}

fn extract_raw_for_kind(kind: AnimKind, decls: &BTreeMap<String, String>) -> Option<String> {
    match kind {
        AnimKind::Opacity => decl(decls, "opacity").map(str::to_string),
        AnimKind::Transform => decl(decls, "transform").map(str::to_string),
        AnimKind::Color => decl(decls, "color").map(str::to_string),
        AnimKind::BgColor => extract_background_color_decl(decls),
        AnimKind::BorderColor => extract_border_color_decl(decls),
        AnimKind::BorderWidth => extract_border_width_decl(decls),
        AnimKind::BorderStyle => extract_border_style_decl(decls),
        AnimKind::Radius => extract_border_radius_decl(decls),
        AnimKind::Visibility => decl(decls, "visibility").map(str::to_string),
        AnimKind::Shadow => decl(decls, "box-shadow").map(str::to_string),
        AnimKind::TextShadow => decl(decls, "text-shadow").map(str::to_string),
    }
}

/// Collect per-property stops from KEY1 frames: sorted by offset, duplicate
/// offsets keep the last declaration (CSS cascade inside @keyframes), each
/// stop carries its block's `animation-timing-function`.
fn stops_for_kind(kind: AnimKind, frames: &[KeyframeFrame]) -> Option<Vec<Stop>> {
    let mut by_offset: BTreeMap<u64, Stop> = BTreeMap::new();
    for frame in frames {
        let offset = frame.offset;
        if !offset.is_finite() || !(0.0..=1.0).contains(&offset) {
            continue;
        }
        let raw = match extract_raw_for_kind(kind, &frame.declarations) {
            Some(v) => v,
            None => continue,
        };
        let timing = match frame.timing_function.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(tf) => Some(tf.to_string()),
            None => decl(&frame.declarations, "animation-timing-function")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        };
        let offset = if offset == 0.0 { 0.0 } else { offset };
        by_offset.insert(
            offset.to_bits(),
            Stop {
                offset,
                value: SwValue::Str(raw),
                timing_function: timing,
            },
        );
    }
    if by_offset.is_empty() {
        return None;
    }
    Some(by_offset.into_values().collect())
}

fn js_number(raw: &str) -> Option<f64> {
    let t = raw.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    if let Some(hex) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16).ok().map(|v| v as f64);
    }
    let v: f64 = t.parse().ok()?;
    if v.is_finite() {
        Some(if v == 0.0 { 0.0 } else { v })
    } else {
        None
    }
}

fn parse_animated_opacity(raw: &str) -> Option<f64> {
    js_number(raw).map(clamp01)
}

fn parse_animated_length_px(raw: &str, ctx: &LengthCtx) -> Option<f64> {
    let t = raw.trim().to_lowercase();
    match t.as_str() {
        "thin" => return Some(1.0),
        "medium" => return Some(3.0),
        "thick" => return Some(5.0),
        _ => {}
    }
    let len = values::parse_length(&t)?;
    let px = values::resolve_length(&len, ctx)?;
    if px.is_finite() {
        Some(px.max(0.0))
    } else {
        None
    }
}

fn parse_animated_color(raw: &str, current: Option<Color>) -> Option<[f64; 4]> {
    values::parse_color(raw, current).map(from_values_color)
}

fn parse_animated_transform(raw: &str, ctx: &LengthCtx) -> Option<[f64; 6]> {
    let text = raw.trim();
    if text.is_empty() || text.to_lowercase() == "none" {
        return Some(IDENTITY_MATRIX);
    }
    match values::parse_transform(text, ctx) {
        TransformOutcome::Ok(res) => {
            if res.has_percent {
                Some(clean_matrix(res.matrix))
            } else {
                Some(res.matrix)
            }
        }
        TransformOutcome::Invalid => None,
    }
}

fn parse_animated_border_style(raw: &str) -> Option<u32> {
    match raw.trim().to_lowercase().as_str() {
        "none" | "hidden" => Some(0),
        "solid" => Some(1),
        "dashed" => Some(2),
        "dotted" => Some(3),
        _ => None,
    }
}

fn parse_animated_visibility(raw: &str) -> Option<u32> {
    match raw.trim().to_lowercase().as_str() {
        "visible" => Some(0),
        "hidden" => Some(1),
        "collapse" => Some(2),
        _ => None,
    }
}

fn shadow_has_percentage_length(text: &str) -> bool {
    for layer_text in values::split_top_level(text, ',') {
        for tok in values::split_value_tokens(values::trim_ws(&layer_text)) {
            if let Some(len) = values::parse_length(&tok) {
                match len.unit {
                    LenUnit::Percent => return true,
                    LenUnit::Calc => {
                        if len.expression.contains('%') {
                            return true;
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    false
}

fn parse_animated_shadow_layers(
    raw: &str,
    current: Option<Color>,
    ctx: &LengthCtx,
) -> Option<Vec<RuntimeShadowLayer>> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    let parsed = values::parse_shadow_list(text, current, ctx)?;
    if shadow_has_percentage_length(text) {
        return None;
    }
    let mut out = Vec::with_capacity(parsed.len());
    for layer in parsed {
        out.push(RuntimeShadowLayer {
            x: finite_or(layer.offset_x, 0.0),
            y: finite_or(layer.offset_y, 0.0),
            blur: if layer.blur.is_finite() { layer.blur.max(0.0) } else { 0.0 },
            spread: finite_or(layer.spread, 0.0),
            color: [
                clamp01(layer.color.r),
                clamp01(layer.color.g),
                clamp01(layer.color.b),
                clamp01(layer.color.a),
            ],
            inset: layer.inset,
        });
    }
    Some(out)
}

fn parse_animated_text_shadow_layers(
    raw: &str,
    current: Option<Color>,
    ctx: &LengthCtx,
) -> Option<Vec<TextShadowLayer>> {
    let layers = parse_animated_shadow_layers(raw, current, ctx)?;
    let mut out = Vec::with_capacity(layers.len());
    for layer in layers {
        if layer.inset || layer.spread != 0.0 {
            return None;
        }
        out.push(TextShadowLayer { x: layer.x, y: layer.y, blur: layer.blur, color: layer.color });
    }
    Some(out)
}

fn text_to_runtime(layers: &[TextShadowLayer]) -> Vec<RuntimeShadowLayer> {
    layers
        .iter()
        .map(|l| RuntimeShadowLayer {
            x: l.x,
            y: l.y,
            blur: l.blur,
            spread: 0.0,
            color: l.color,
            inset: false,
        })
        .collect()
}

fn parse_value(
    kind: AnimKind,
    raw: &SwValue,
    current: Option<Color>,
    ctx: &Ctx,
) -> Option<ParsedValue> {
    if let SwValue::Str(text) = raw {
        return match kind {
            AnimKind::Opacity => parse_animated_opacity(text).map(ParsedValue::Number),
            AnimKind::Transform => {
                parse_animated_transform(text, &ctx.transform_ctx).map(ParsedValue::Transform)
            }
            AnimKind::Color | AnimKind::BgColor | AnimKind::BorderColor => {
                parse_animated_color(text, current).map(ParsedValue::Color)
            }
            AnimKind::BorderWidth => {
                parse_animated_length_px(text, &ctx.length_ctx).map(ParsedValue::Number)
            }
            AnimKind::Radius => {
                if text.contains('%') {
                    None
                } else {
                    parse_animated_length_px(text, &ctx.length_ctx).map(ParsedValue::Number)
                }
            }
            AnimKind::BorderStyle => parse_animated_border_style(text).map(ParsedValue::BorderStyle),
            AnimKind::Visibility => parse_animated_visibility(text).map(ParsedValue::Visibility),
            AnimKind::Shadow => {
                parse_animated_shadow_layers(text, current, &ctx.length_ctx).map(ParsedValue::Shadow)
            }
            AnimKind::TextShadow => parse_animated_text_shadow_layers(text, current, &ctx.length_ctx)
                .map(ParsedValue::TextShadow),
        };
    }
    match (kind, raw) {
        (AnimKind::Opacity | AnimKind::BorderWidth | AnimKind::Radius, SwValue::Number(v)) => {
            Some(ParsedValue::Number(*v))
        }
        (AnimKind::Transform, SwValue::Transform(m)) => Some(ParsedValue::Transform(*m)),
        (AnimKind::Color | AnimKind::BgColor | AnimKind::BorderColor, SwValue::Color(c)) => {
            Some(ParsedValue::Color(*c))
        }
        (AnimKind::BorderStyle, SwValue::BorderStyle(c)) => Some(ParsedValue::BorderStyle(*c)),
        (AnimKind::Visibility, SwValue::Visibility(c)) => Some(ParsedValue::Visibility(*c)),
        (AnimKind::Shadow, SwValue::Shadow(l)) => Some(ParsedValue::Shadow(l.clone())),
        // Typed text-shadow endpoints (previous-record synthesis / static
        // style) go through normalizeTextShadowLayers, which drops fully
        // transparent layers; string endpoints keep their authored layers.
        (AnimKind::TextShadow, SwValue::TextShadow(l)) => Some(ParsedValue::TextShadow(
            l.iter().filter(|layer| layer.color[3] > 0.0).cloned().collect(),
        )),
        _ => None,
    }
}

fn mix_values(kind: AnimKind, a: &ParsedValue, b: &ParsedValue, f: f64) -> Option<ParsedValue> {
    match (a, b) {
        (ParsedValue::Number(x), ParsedValue::Number(y)) => {
            let _ = kind;
            Some(ParsedValue::Number(x + (y - x) * f))
        }
        (ParsedValue::Color(c0), ParsedValue::Color(c1)) => {
            Some(ParsedValue::Color(mix_animated_colors(*c0, *c1, f)))
        }
        (ParsedValue::Transform(m0), ParsedValue::Transform(m1)) => {
            let mut out = [0.0f64; 6];
            for i in 0..6 {
                out[i] = m0[i] + (m1[i] - m0[i]) * f;
            }
            Some(ParsedValue::Transform(out))
        }
        _ => None,
    }
}

fn mix_shadow_lists(
    a: Option<&[RuntimeShadowLayer]>,
    b: Option<&[RuntimeShadowLayer]>,
    f: f64,
    discrete: bool,
) -> Option<Vec<RuntimeShadowLayer>> {
    let a_slice = a.unwrap_or(&[]);
    let b_slice = b.unwrap_or(&[]);
    if discrete {
        let chosen = if f < 0.5 { a_slice } else { b_slice };
        return Some(chosen.to_vec());
    }
    let n = a_slice.len().max(b_slice.len());
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let sa = a_slice.get(i);
        let sb = b_slice.get(i);
        let pa = match sa {
            Some(l) => l.clone(),
            None => RuntimeShadowLayer {
                x: 0.0,
                y: 0.0,
                blur: 0.0,
                spread: 0.0,
                color: [0.0, 0.0, 0.0, 0.0],
                inset: sb.map(|l| l.inset).unwrap_or(false),
            },
        };
        let pb = match sb {
            Some(l) => l.clone(),
            None => RuntimeShadowLayer {
                x: 0.0,
                y: 0.0,
                blur: 0.0,
                spread: 0.0,
                color: [0.0, 0.0, 0.0, 0.0],
                inset: sa.map(|l| l.inset).unwrap_or(false),
            },
        };
        if pa.inset != pb.inset {
            return None;
        }
        out.push(RuntimeShadowLayer {
            x: pa.x + (pb.x - pa.x) * f,
            y: pa.y + (pb.y - pa.y) * f,
            blur: (pa.blur + (pb.blur - pa.blur) * f).max(0.0),
            spread: pa.spread + (pb.spread - pa.spread) * f,
            color: mix_animated_colors(pa.color, pb.color, f),
            inset: pa.inset,
        });
    }
    Some(out)
}

fn interpolate_animated_stops(
    kind: AnimKind,
    stops: &[Stop],
    sampler: &Sampler,
    current: Option<Color>,
    ctx: &Ctx,
) -> Option<ParsedValue> {
    let parse = |v: &SwValue| parse_value(kind, v, current, ctx);
    let first = &stops[0];
    let last = &stops[stops.len() - 1];
    if sampler.progress >= last.offset {
        return parse(&last.value);
    }
    if sampler.progress <= first.offset {
        if stops.len() < 2 {
            return parse(&first.value);
        }
        let eased = sampler
            .ease_segment(first, 0.0)
            .unwrap_or_else(|| sampler.ease_local(0.0));
        if eased == 0.0 {
            return parse(&first.value);
        }
        let a = parse(&first.value);
        let b = parse(&stops[1].value);
        if a.is_none() || b.is_none() {
            let chosen = if eased < 0.5 { &first.value } else { &stops[1].value };
            return parse(chosen);
        }
        return mix_values(kind, a.as_ref().unwrap(), b.as_ref().unwrap(), eased);
    }
    for i in 1..stops.len() {
        let prev = &stops[i - 1];
        let next = &stops[i];
        if sampler.progress > next.offset {
            continue;
        }
        let span = next.offset - prev.offset;
        let local = if span > 0.0 { (sampler.progress - prev.offset) / span } else { 0.0 };
        let a = parse(&prev.value);
        let b = parse(&next.value);
        let eased = sampler
            .ease_segment(prev, local)
            .unwrap_or_else(|| sampler.ease_local(local));
        if a.is_none() || b.is_none() {
            let chosen = if eased < 0.5 { &prev.value } else { &next.value };
            return parse(chosen);
        }
        return mix_values(kind, a.as_ref().unwrap(), b.as_ref().unwrap(), eased);
    }
    parse(&last.value)
}

fn interpolate_discrete_stops(
    stops: &[Stop],
    sampler: &Sampler,
    current: Option<Color>,
    ctx: &Ctx,
) -> Option<ParsedValue> {
    let parse = |v: &SwValue| parse_value(AnimKind::BorderStyle, v, current, ctx);
    let first = &stops[0];
    let last = &stops[stops.len() - 1];
    if sampler.progress >= last.offset {
        return parse(&last.value);
    }
    if sampler.progress <= first.offset {
        if stops.len() < 2 {
            return parse(&first.value);
        }
        let eased = sampler
            .ease_segment(first, 0.0)
            .unwrap_or_else(|| sampler.ease_local(0.0));
        let chosen = if eased < 0.5 { first } else { &stops[1] };
        return parse(&chosen.value);
    }
    for i in 1..stops.len() {
        let prev = &stops[i - 1];
        let next = &stops[i];
        if sampler.progress > next.offset {
            continue;
        }
        let span = next.offset - prev.offset;
        let local = if span > 0.0 { (sampler.progress - prev.offset) / span } else { 0.0 };
        let eased = sampler
            .ease_segment(prev, local)
            .unwrap_or_else(|| sampler.ease_local(local));
        let chosen = if eased < 0.5 { prev } else { next };
        return parse(&chosen.value);
    }
    parse(&last.value)
}

fn parse_vis(raw: &SwValue, current: Option<Color>, ctx: &Ctx) -> Option<u32> {
    match parse_value(AnimKind::Visibility, raw, current, ctx) {
        Some(ParsedValue::Visibility(c)) => Some(c),
        _ => None,
    }
}

fn interpolate_animated_visibility(
    stops: &[Stop],
    sampler: &Sampler,
    current: Option<Color>,
    ctx: &Ctx,
) -> Option<ParsedValue> {
    let first = &stops[0];
    let last = &stops[stops.len() - 1];
    if sampler.progress >= last.offset {
        return parse_vis(&last.value, current, ctx).map(ParsedValue::Visibility);
    }
    if sampler.progress <= first.offset {
        if stops.len() < 2 {
            return parse_vis(&first.value, current, ctx).map(ParsedValue::Visibility);
        }
        let eased = sampler
            .ease_segment(first, 0.0)
            .unwrap_or_else(|| sampler.ease_local(0.0));
        let a = parse_vis(&first.value, current, ctx);
        let b = parse_vis(&stops[1].value, current, ctx);
        if a.is_none() || b.is_none() {
            let chosen = if eased < 0.5 { a } else { b };
            return chosen.map(ParsedValue::Visibility);
        }
        if eased == 0.0 {
            return a.map(ParsedValue::Visibility);
        }
        let (av, bv) = (a.unwrap(), b.unwrap());
        if av == 0 || bv == 0 {
            return Some(ParsedValue::Visibility(0));
        }
        return Some(ParsedValue::Visibility(if eased < 0.5 { av } else { bv }));
    }
    for i in 1..stops.len() {
        let prev = &stops[i - 1];
        let next = &stops[i];
        if sampler.progress > next.offset {
            continue;
        }
        let span = next.offset - prev.offset;
        let local = if span > 0.0 { (sampler.progress - prev.offset) / span } else { 0.0 };
        let eased = sampler
            .ease_segment(prev, local)
            .unwrap_or_else(|| sampler.ease_local(local));
        let a = parse_vis(&prev.value, current, ctx);
        let b = parse_vis(&next.value, current, ctx);
        if a.is_none() || b.is_none() {
            let chosen = if eased < 0.5 { a } else { b };
            return chosen.map(ParsedValue::Visibility);
        }
        let (av, bv) = (a.unwrap(), b.unwrap());
        if av == 0 || bv == 0 {
            return Some(ParsedValue::Visibility(0));
        }
        return Some(ParsedValue::Visibility(if eased < 0.5 { av } else { bv }));
    }
    parse_vis(&last.value, current, ctx).map(ParsedValue::Visibility)
}

fn parse_shadow_layers_for(
    kind: AnimKind,
    raw: &SwValue,
    current: Option<Color>,
    ctx: &Ctx,
) -> Option<Vec<RuntimeShadowLayer>> {
    match kind {
        AnimKind::Shadow => match parse_value(kind, raw, current, ctx) {
            Some(ParsedValue::Shadow(v)) => Some(v),
            _ => None,
        },
        AnimKind::TextShadow => match parse_value(kind, raw, current, ctx) {
            Some(ParsedValue::TextShadow(v)) => Some(text_to_runtime(&v)),
            _ => None,
        },
        _ => None,
    }
}

fn interpolate_animated_shadows(
    stops: &[Stop],
    sampler: &Sampler,
    kind: AnimKind,
    current: Option<Color>,
    ctx: &Ctx,
) -> Option<ParsedValue> {
    let parse = |raw: &SwValue| parse_shadow_layers_for(kind, raw, current, ctx);
    let mix_pair = |raw_a: &SwValue, raw_b: &SwValue, f: f64, force_discrete: bool| -> Option<Vec<RuntimeShadowLayer>> {
        if f == 0.0 {
            return parse(raw_a);
        }
        if f == 1.0 {
            return parse(raw_b);
        }
        let a = parse(raw_a);
        let b = parse(raw_b);
        if a.is_none() || b.is_none() || force_discrete {
            return mix_shadow_lists(a.as_deref(), b.as_deref(), f, true);
        }
        match mix_shadow_lists(a.as_deref(), b.as_deref(), f, false) {
            Some(mixed) => Some(mixed),
            None => mix_shadow_lists(a.as_deref(), b.as_deref(), f, true),
        }
    };
    let wrap = |layers: Vec<RuntimeShadowLayer>| -> ParsedValue {
        if kind == AnimKind::TextShadow {
            ParsedValue::TextShadow(
                layers
                    .into_iter()
                    .map(|l| TextShadowLayer { x: l.x, y: l.y, blur: l.blur, color: l.color })
                    .collect(),
            )
        } else {
            ParsedValue::Shadow(layers)
        }
    };
    let first = &stops[0];
    let last = &stops[stops.len() - 1];
    if sampler.progress >= last.offset {
        return parse(&last.value).map(wrap);
    }
    if sampler.progress <= first.offset {
        if stops.len() < 2 {
            return parse(&first.value).map(wrap);
        }
        let eased = sampler
            .ease_segment(first, 0.0)
            .unwrap_or_else(|| sampler.ease_local(0.0));
        return mix_pair(&first.value, &stops[1].value, eased, false).map(wrap);
    }
    for i in 1..stops.len() {
        let prev = &stops[i - 1];
        let next = &stops[i];
        if sampler.progress > next.offset {
            continue;
        }
        let span = next.offset - prev.offset;
        let local = if span > 0.0 { (sampler.progress - prev.offset) / span } else { 0.0 };
        let eased = sampler
            .ease_segment(prev, local)
            .unwrap_or_else(|| sampler.ease_local(local));
        return mix_pair(&prev.value, &next.value, eased, false).map(wrap);
    }
    parse(&last.value).map(wrap)
}

fn eval_property(
    kind: AnimKind,
    style: &AnimationStyle,
    keyframes: Option<&KeyframesBlob>,
    elapsed_ms: f64,
    static_style: &StyleStatic,
    ctx: &Ctx,
    current: Option<Color>,
    record_elapsed_ms: &[Option<f64>],
) -> Option<ParsedValue> {
    let synth_static = static_sw_value(kind, static_style);
    let mut under: Option<ParsedValue> = None;
    for (record_index, spec) in style.animations.iter().enumerate() {
        let name = match spec.name.as_deref() {
            Some(n) => {
                let t = n.trim();
                if t.is_empty() {
                    continue;
                }
                t
            }
            None => continue,
        };
        let frames = match keyframes.and_then(|k| k.lookup(name)) {
            Some(f) if !f.is_empty() => f,
            _ => continue,
        };
        let is_paused = spec.play_state == PLAY_STATE_PAUSED;
        // JS `recordElapsedMs[recordIndex]` overrides the elapsed time for
        // that record regardless of play state; paused records otherwise
        // sample at elapsed 0.
        let record_elapsed = match record_elapsed_ms.get(record_index).and_then(|v| *v) {
            Some(v) => v,
            None => {
                if is_paused {
                    0.0
                } else {
                    elapsed_ms
                }
            }
        };
        let progress = match sample_record_at_elapsed(spec, record_elapsed) {
            Some(p) => p,
            None => continue,
        };
        let stops = match stops_for_kind(kind, frames) {
            Some(s) => s,
            None => continue,
        };
        let sampler = Sampler { spec, progress };
        let synth_val = match &under {
            Some(v) => parsed_to_sw(v),
            None => synth_static.clone(),
        };
        let mut full = stops;
        if full[0].offset > 0.0 {
            full.insert(0, Stop { offset: 0.0, value: synth_val.clone(), timing_function: None });
        }
        if full[full.len() - 1].offset < 1.0 {
            full.push(Stop { offset: 1.0, value: synth_val.clone(), timing_function: None });
        }
        let value = match kind {
            AnimKind::BorderStyle => interpolate_discrete_stops(&full, &sampler, current, ctx),
            AnimKind::Visibility => interpolate_animated_visibility(&full, &sampler, current, ctx),
            AnimKind::Shadow | AnimKind::TextShadow => {
                interpolate_animated_shadows(&full, &sampler, kind, current, ctx)
            }
            _ => interpolate_animated_stops(kind, &full, &sampler, current, ctx),
        };
        if let Some(v) = value {
            under = Some(v);
        }
    }
    under
}

fn directed_progress(local_progress: f64, iteration_index: i64, direction: u32) -> f64 {
    match direction {
        2 => 1.0 - local_progress,
        3 => {
            if iteration_index % 2 == 1 {
                1.0 - local_progress
            } else {
                local_progress
            }
        }
        4 => {
            if iteration_index % 2 == 0 {
                1.0 - local_progress
            } else {
                local_progress
            }
        }
        _ => local_progress,
    }
}

fn sample_at_local(
    local_ms: f64,
    duration_ms: f64,
    total_ms: f64,
    iterations: f64,
    direction: u32,
    fill_mode: u32,
    infinite: bool,
) -> Option<f64> {
    if !(duration_ms > 0.0) {
        if fill_mode == FILL_MODE_FORWARDS || fill_mode == FILL_MODE_BOTH {
            let last_iteration = if infinite { 0.0 } else { (iterations.ceil() - 1.0).max(0.0) };
            let li = last_iteration.max(0.0);
            return Some(directed_progress(1.0, li as i64, direction));
        }
        return None;
    }
    let near_total = if total_ms.is_finite() {
        let diff = total_ms - local_ms;
        diff >= 0.0 && diff < 1e-6
    } else {
        false
    };
    if local_ms >= total_ms || near_total {
        if fill_mode == FILL_MODE_FORWARDS || fill_mode == FILL_MODE_BOTH {
            let last_iteration = iterations.ceil() - 1.0;
            let frac = iterations - iterations.floor();
            let end_local = if frac == 0.0 { 1.0 } else { frac };
            return Some(directed_progress(end_local, last_iteration as i64, direction));
        }
        return None;
    }
    let mut iteration = (local_ms / duration_ms).floor();
    let mut local_progress = (local_ms - iteration * duration_ms) / duration_ms;
    if local_progress > 1.0 - 1e-9
        && local_progress <= 1.0
        && total_ms.is_finite()
        && iteration == iterations.ceil() - 1.0
    {
        if fill_mode == FILL_MODE_FORWARDS || fill_mode == FILL_MODE_BOTH {
            let last_iteration = iterations.ceil() - 1.0;
            let frac = iterations - iterations.floor();
            let end_local = if frac == 0.0 { 1.0 } else { frac };
            return Some(directed_progress(end_local, last_iteration as i64, direction));
        }
        return None;
    }
    if local_progress > 1.0 - 1e-9 && local_progress <= 1.0 {
        iteration += 1.0;
        local_progress = 0.0;
    } else if local_progress < 1e-9 && local_progress >= 0.0 {
        local_progress = 0.0;
    }
    Some(directed_progress(local_progress, iteration as i64, direction))
}

/// `sampleAnimationProgress` (values.mjs): returns the direction-adjusted
/// local progress in [0,1] before easing, or `None` when no value applies.
pub fn sample_animation_progress(spec: &AnimationSpec, elapsed_ms: f64) -> Option<f64> {
    if !elapsed_ms.is_finite() {
        return None;
    }
    let duration = spec.duration;
    let delay = spec.delay;
    if !duration.is_finite() || duration < 0.0 {
        return None;
    }
    if !delay.is_finite() {
        return None;
    }
    if !(1..=4).contains(&spec.direction) {
        return None;
    }
    if !(1..=4).contains(&spec.fill_mode) {
        return None;
    }
    let (infinite, iterations) = match &spec.iteration_count {
        IterationCount::Infinite => (true, 1.0),
        IterationCount::Finite(n) => {
            if !n.is_finite() || !(*n > 0.0) {
                return None;
            }
            (false, *n)
        }
    };
    let local_ms = elapsed_ms - delay * 1000.0;
    let duration_ms = duration * 1000.0;
    let total_ms = if infinite { f64::INFINITY } else { duration_ms * iterations };
    if local_ms < 0.0 && local_ms > -1e-6 {
        return sample_at_local(0.0, duration_ms, total_ms, iterations, spec.direction, spec.fill_mode, false);
    }
    if local_ms < 0.0 {
        if spec.fill_mode == FILL_MODE_BACKWARDS || spec.fill_mode == FILL_MODE_BOTH {
            return Some(directed_progress(0.0, 0, spec.direction));
        }
        return None;
    }
    sample_at_local(local_ms, duration_ms, total_ms, iterations, spec.direction, spec.fill_mode, infinite)
}

/// `sampleRecordAtElapsed`: clamped progress or `None`.
fn sample_record_at_elapsed(spec: &AnimationSpec, elapsed_ms: f64) -> Option<f64> {
    let progress = sample_animation_progress(spec, elapsed_ms)?;
    if !progress.is_finite() {
        return None;
    }
    Some(clamp01(progress))
}

/// Sample all animation overrides for one style row at `time_ms` (startMs 0)
/// with the default sampling context. Returns `None` when no animation record
/// applies (JS `sampleAnimatedStyle` returns null).
pub fn sample_animations(
    style: &AnimationStyle,
    keyframes: Option<&KeyframesBlob>,
    time_ms: f64,
    static_style: &StyleStatic,
) -> Option<AnimOverrides> {
    let context = SampleContext::default();
    sample_animations_with_context(style, keyframes, time_ms, static_style, &context, &[])
}

/// Sample all animation overrides with an explicit sampling context
/// (viewport / rootFontSize / startMs) and per-record elapsed overrides
/// indexed by animation record (`record_elapsed_ms`). Empty or missing
/// entries fall back to the paused/elapsed rule.
pub fn sample_animations_with_context(
    style: &AnimationStyle,
    keyframes: Option<&KeyframesBlob>,
    time_ms: f64,
    static_style: &StyleStatic,
    context: &SampleContext,
    record_elapsed_ms: &[Option<f64>],
) -> Option<AnimOverrides> {
    if !time_ms.is_finite() {
        return None;
    }
    if style.animations.is_empty() {
        return None;
    }
    let elapsed_ms = time_ms - context.start_ms;
    let ctx = make_ctx(static_style, context);
    let static_color = Some(to_values_color(static_style.color));
    let mut out = AnimOverrides::default();
    let eval = |kind: AnimKind, current: Option<Color>| {
        eval_property(kind, style, keyframes, elapsed_ms, static_style, &ctx, current, record_elapsed_ms)
    };

    let opacity = eval(AnimKind::Opacity, None);
    if let Some(ParsedValue::Number(v)) = opacity {
        out.opacity = Some(clamp01(v));
    }
    let transform = eval(AnimKind::Transform, None);
    if let Some(ParsedValue::Transform(m)) = transform {
        out.transform = Some(m);
    }
    let color = eval(AnimKind::Color, static_color);
    if let Some(ParsedValue::Color(c)) = &color {
        out.color = Some(*c);
    }
    let current_color = match &color {
        Some(ParsedValue::Color(c)) => Some(to_values_color(*c)),
        _ => static_color,
    };
    let bg = eval(AnimKind::BgColor, current_color);
    if let Some(ParsedValue::Color(c)) = bg {
        out.bg_color = Some(c);
    }
    let border_color = eval(AnimKind::BorderColor, current_color);
    if let Some(ParsedValue::Color(c)) = border_color {
        out.border_color = Some(c);
    }
    let border_width = eval(AnimKind::BorderWidth, None);
    if let Some(ParsedValue::Number(v)) = border_width {
        out.border_width = Some(v.max(0.0));
    }
    let border_style = eval(AnimKind::BorderStyle, None);
    if let Some(ParsedValue::BorderStyle(c)) = border_style {
        out.border_style = Some(c);
    }
    let radius = eval(AnimKind::Radius, None);
    if let Some(ParsedValue::Number(v)) = radius {
        let r = v.max(0.0);
        out.radius = Some([r, r, r, r]);
    }
    let visibility = eval(AnimKind::Visibility, None);
    if let Some(ParsedValue::Visibility(c)) = visibility {
        out.visibility = Some(c);
    }
    let shadow = eval(AnimKind::Shadow, current_color);
    if let Some(ParsedValue::Shadow(layers)) = shadow {
        out.shadow = Some(layers);
    }
    let text_shadow = eval(AnimKind::TextShadow, current_color);
    if let Some(ParsedValue::TextShadow(layers)) = text_shadow {
        out.text_shadow = Some(layers);
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

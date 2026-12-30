//! Apply sampled animation/transition overrides to a 128-word StyleRecord v2
//! row and maintain the output UST1 side tables.
//!
//! Paint words are overwritten in place (opacity kind/value, colors, border
//! width pairs, border style, radius, visibility). Transform overrides append
//! (or reuse an equal) `transforms` row and repoint word 110; box/text shadow
//! overrides build a box/text/combined `shadows` row (box layers taken from
//! the override or the static split, text layers from the override or the
//! static split) and repoint word 109 (0 when both sides are empty).
//!
//! The output UST1 stream (returned by `air_anim_side_tables_ptr` only when at
//! least one transform/shadow/textShadow override was applied) is a complete
//! non-canonical UST1 v1 stream: a copy of the input document with the
//! appended transform/shadow rows, valid for `air_render_set_side_tables`.

use audit_ust1::{ShadowLayer as UstShadowLayer, ShadowsRow, Ust1Document};

use crate::sample::AnimOverrides;
use crate::style_row::{
    transform_pct_flags_of, RuntimeShadowLayer, StyleStatic, TextShadowLayer,
    WORD_BACKGROUND_COLOR_R, WORD_BORDER_COLOR_R, WORD_BORDER_RADIUS_TL, WORD_BORDER_STYLE,
    WORD_BORDER_TOP_WIDTH_UNIT, WORD_COLOR_R, WORD_OPACITY_KIND, WORD_OPACITY_VALUE,
    WORD_SCHEMA_REV, WORD_SHADOW_REF, WORD_TRANSFORM_PCT_FLAGS, WORD_TRANSFORM_REF,
    WORD_VISIBILITY,
};

pub const SHADOW_TARGET_BOX: u32 = 1;
pub const SHADOW_TARGET_TEXT: u32 = 2;
pub const SHADOW_TARGET_COMBINED: u32 = 3;

fn clamp01(v: f64) -> f64 {
    if v.is_nan() || v < 0.0 {
        0.0
    } else if v > 1.0 {
        1.0
    } else {
        v
    }
}

fn f32_word(v: f64) -> Result<u32, &'static str> {
    if !v.is_finite() {
        return Err("NonFiniteValue");
    }
    let f = v as f32;
    if !f.is_finite() {
        return Err("NonFiniteValue");
    }
    if f == 0.0 {
        Ok(0)
    } else {
        Ok(f.to_bits())
    }
}

fn f32_value(v: f64) -> Result<f32, &'static str> {
    if !v.is_finite() {
        return Err("NonFiniteValue");
    }
    let f = v as f32;
    if !f.is_finite() {
        return Err("NonFiniteValue");
    }
    Ok(if f == 0.0 { 0.0 } else { f })
}

fn write_color(out: &mut [u32; 128], start: usize, color: [f64; 4]) -> Result<(), &'static str> {
    for i in 0..4 {
        out[start + i] = f32_word(clamp01(color[i]))?;
    }
    Ok(())
}

/// Append (or reuse an equal) transforms row for a sampled matrix. The
/// static `transform-origin` / `perspective` of the input transform row are
/// preserved (production `sampleAnimatedStyle` only overrides the matrix);
/// percentage translation coefficients stay 0 because the sampled matrix is
/// already percentage-resolved.
fn append_transform_row(
    doc: &mut Ust1Document,
    matrix: [f64; 6],
    static_style: &StyleStatic,
) -> Result<u32, &'static str> {
    let mut m = [0.0f32; 6];
    for i in 0..6 {
        m[i] = f32_value(matrix[i])?;
    }
    let candidate = audit_ust1::TransformRow {
        matrix: m,
        origin_x: static_style.transform_origin[0],
        origin_y: static_style.transform_origin[1],
        origin_z: static_style.transform_origin[2],
        translate_percent_x: 0.0,
        translate_percent_y: 0.0,
        translate_percent_cross_x: 0.0,
        translate_percent_cross_y: 0.0,
        perspective: static_style.transform_perspective,
    };
    if let Some(pos) = doc.tables.transforms.iter().position(|r| *r == candidate) {
        return Ok((pos + 1) as u32);
    }
    doc.tables.transforms.push(candidate);
    Ok(doc.tables.transforms.len() as u32)
}

fn runtime_to_ust_shadow(layer: &RuntimeShadowLayer) -> Result<UstShadowLayer, &'static str> {
    Ok(UstShadowLayer {
        offset_x: f32_value(layer.x)?,
        offset_y: f32_value(layer.y)?,
        blur: f32_value(layer.blur.max(0.0))?,
        spread: f32_value(layer.spread)?,
        color: [
            f32_value(clamp01(layer.color[0]))?,
            f32_value(clamp01(layer.color[1]))?,
            f32_value(clamp01(layer.color[2]))?,
            f32_value(clamp01(layer.color[3]))?,
        ],
        inset: layer.inset,
    })
}

fn text_to_ust_shadow(layer: &TextShadowLayer) -> Result<UstShadowLayer, &'static str> {
    Ok(UstShadowLayer {
        offset_x: f32_value(layer.x)?,
        offset_y: f32_value(layer.y)?,
        blur: f32_value(layer.blur.max(0.0))?,
        spread: 0.0,
        color: [
            f32_value(clamp01(layer.color[0]))?,
            f32_value(clamp01(layer.color[1]))?,
            f32_value(clamp01(layer.color[2]))?,
            f32_value(clamp01(layer.color[3]))?,
        ],
        inset: false,
    })
}

fn append_shadow_row(
    doc: &mut Ust1Document,
    box_layers: &[RuntimeShadowLayer],
    text_layers: &[TextShadowLayer],
) -> Result<Option<u32>, &'static str> {
    if box_layers.is_empty() && text_layers.is_empty() {
        return Ok(None);
    }
    let mut layers: Vec<UstShadowLayer> = Vec::with_capacity(box_layers.len() + text_layers.len());
    for layer in box_layers {
        layers.push(runtime_to_ust_shadow(layer)?);
    }
    for layer in text_layers {
        layers.push(text_to_ust_shadow(layer)?);
    }
    let candidate = if !box_layers.is_empty() && !text_layers.is_empty() {
        ShadowsRow {
            target: SHADOW_TARGET_COMBINED,
            box_layers: box_layers.len() as u32,
            text_layers: text_layers.len() as u32,
            layers,
        }
    } else if !box_layers.is_empty() {
        ShadowsRow {
            target: SHADOW_TARGET_BOX,
            box_layers: 0,
            text_layers: 0,
            layers,
        }
    } else {
        ShadowsRow {
            target: SHADOW_TARGET_TEXT,
            box_layers: 0,
            text_layers: 0,
            layers,
        }
    };
    if let Some(pos) = doc.tables.shadows.iter().position(|r| *r == candidate) {
        return Ok(Some((pos + 1) as u32));
    }
    doc.tables.shadows.push(candidate);
    Ok(Some(doc.tables.shadows.len() as u32))
}

/// Apply one merged override set to a row copy; returns the output row and
/// sets `dirty` when side tables changed (the caller then re-encodes `doc`).
pub fn apply_overrides(
    row: &[u32; 128],
    static_style: &StyleStatic,
    overrides: &AnimOverrides,
    doc: &mut Ust1Document,
    dirty: &mut bool,
) -> Result<[u32; 128], &'static str> {
    let mut out = *row;
    if let Some(v) = overrides.opacity {
        out[WORD_OPACITY_KIND] = 1;
        out[WORD_OPACITY_VALUE] = f32_word(clamp01(v))?;
    }
    if let Some(matrix) = overrides.transform {
        let idx = append_transform_row(doc, matrix, static_style)?;
        out[WORD_TRANSFORM_REF] = idx;
        if out[WORD_SCHEMA_REV] >= 1 {
            // Rev1/rev2 word 125 must match the transform row word 110 now
            // points to; kernel-emitted rows carry pct 0 -> flags 0.
            out[WORD_TRANSFORM_PCT_FLAGS] =
                transform_pct_flags_of(&doc.tables.transforms[(idx - 1) as usize]);
        }
        *dirty = true;
    }
    if let Some(c) = overrides.color {
        write_color(&mut out, WORD_COLOR_R, c)?;
    }
    if let Some(c) = overrides.bg_color {
        write_color(&mut out, WORD_BACKGROUND_COLOR_R, c)?;
    }
    if let Some(c) = overrides.border_color {
        write_color(&mut out, WORD_BORDER_COLOR_R, c)?;
    }
    if let Some(w) = overrides.border_width {
        let w = w.max(0.0);
        let value = f32_word(w)?;
        for i in 0..4 {
            out[WORD_BORDER_TOP_WIDTH_UNIT + i * 2] = 1;
            out[WORD_BORDER_TOP_WIDTH_UNIT + i * 2 + 1] = value;
        }
    }
    if let Some(code) = overrides.border_style {
        if code > 3 {
            return Err("InvalidBorderStyle");
        }
        out[WORD_BORDER_STYLE] = code;
    }
    if let Some(radius) = overrides.radius {
        for i in 0..4 {
            out[WORD_BORDER_RADIUS_TL + i] = f32_word(radius[i].max(0.0))?;
        }
    }
    if let Some(code) = overrides.visibility {
        if code > 2 {
            return Err("InvalidVisibility");
        }
        out[WORD_VISIBILITY] = code;
    }
    if overrides.shadow.is_some() || overrides.text_shadow.is_some() {
        let box_layers: Vec<RuntimeShadowLayer> = match &overrides.shadow {
            Some(layers) => layers.clone(),
            None => static_style.shadow_box.clone(),
        };
        let text_layers: Vec<TextShadowLayer> = match &overrides.text_shadow {
            Some(layers) => layers.clone(),
            None => static_style.shadow_text.clone(),
        };
        match append_shadow_row(doc, &box_layers, &text_layers)? {
            Some(idx) => out[WORD_SHADOW_REF] = idx,
            None => out[WORD_SHADOW_REF] = 0,
        }
        *dirty = true;
    }
    Ok(out)
}

/// Convert an encoded UST1 byte stream to little-endian u32 words.
pub fn bytes_to_words(bytes: &[u8]) -> Vec<u32> {
    bytes
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

/// Convert little-endian u32 words to a byte stream.
pub fn words_to_bytes(words: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(words.len() * 4);
    for w in words {
        out.extend_from_slice(&w.to_le_bytes());
    }
    out
}

//! StyleRecord v2 128-word row decoding for animation/transition sampling.
//!
//! Word layout mirrors `src/air-contracts/style-record-v2.mjs` /
//! `src/air-style/style-record-v2-emit.mjs` (`STYLE_V2_PAINT_WORD`,
//! `SIDE_TABLE_REF_WORD`) and the layout/render kernel decoders:
//!   - word 0 schema rev (0/1/2/3; rev0 requires words 120..127 zero, rev1
//!     requires words 126..127 zero, rev2 keeps the rev1 payload and carries
//!     the extras pack in words 126/127, rev3 reuses the rev2 payload and
//!     adds word 126 bit 20 `background-clip: text`);
//!   - words 35..42 border widths (unit,value pairs; px = unit 1);
//!   - words 75/76 fontSize scalar (kind, value);
//!   - words 83/84 opacity scalar (kind, value);
//!   - word 86 borderStyle (0 none, 1 solid, 2 dashed, 3 dotted);
//!   - word 87 visibility (0 visible, 1 hidden, 2 collapse);
//!   - words 89..92 bgColor, 93..96 color, 97..100 borderColor (f32 RGBA);
//!   - words 101..104 border radius (f32 px);
//!   - side refs: word 109 shadows, word 110 transforms, word 116 animations
//!     (1-based row ids into the UST1 tables; 0 and `u32::MAX` = none);
//!   - rev1/rev2 word 125 `transformPctFlags` must match the transforms side
//!     row word 110 points to (0 when there is no transform ref);
//!   - rev2/rev3 word 126 `extrasFlags` (rev2 known mask `0xFFFFF`, rev3 known
//!     mask `0x1FFFFF` with bit 20 `background-clip: text`; mixBlendMode 0..16,
//!     isolation 0..1, outlineStyle 0..9) and word 127 `extrasRef`
//!     (`textGradientRef`: presence bit 10 must equal `word 127 != 0`).

use audit_ust1::{Length, ShadowLayer as UstShadowLayer, TransformRow, Ust1Document};

pub const STYLE_STRIDE_WORDS: usize = 128;

pub const WORD_SCHEMA_REV: usize = 0;
pub const SCHEMA_REV_0: u32 = 0;
pub const SCHEMA_REV_1: u32 = 1;
pub const SCHEMA_REV_2: u32 = 2;
pub const SCHEMA_REV_3: u32 = 3;
pub const WORD_BORDER_TOP_WIDTH_UNIT: usize = 35;
pub const WORD_FONT_SIZE_KIND: usize = 75;
pub const WORD_FONT_SIZE_VALUE: usize = 76;
pub const WORD_OPACITY_KIND: usize = 83;
pub const WORD_OPACITY_VALUE: usize = 84;
pub const WORD_BORDER_STYLE: usize = 86;
pub const WORD_VISIBILITY: usize = 87;
pub const WORD_BACKGROUND_COLOR_R: usize = 89;
pub const WORD_COLOR_R: usize = 93;
pub const WORD_BORDER_COLOR_R: usize = 97;
pub const WORD_BORDER_RADIUS_TL: usize = 101;
pub const WORD_SHADOW_REF: usize = 109;
pub const WORD_TRANSFORM_REF: usize = 110;
pub const WORD_ANIMATIONS_REF: usize = 116;
pub const WORD_TRANSFORM_PCT_FLAGS: usize = 125;
pub const WORD_EXTRAS_FLAGS: usize = 126;
pub const WORD_EXTRAS_REF: usize = 127;

pub const SIDE_REF_NONE: u32 = u32::MAX;
pub const TRANSFORM_PCT_FLAGS_MASK: u32 = 0xF;
/// Rev2 word 126 packed extras layout (mirrors JS `STYLE_V2_REV2_FLAG` and
/// the render/style kernel validators).
pub const EXTRAS_MIX_BLEND_SHIFT: u32 = 0;
pub const EXTRAS_MIX_BLEND_MASK: u32 = 0x1F;
pub const EXTRAS_ISOLATION_SHIFT: u32 = 5;
pub const EXTRAS_ISOLATION_MASK: u32 = 0x3;
pub const EXTRAS_TEXT_GRADIENT_BIT: u32 = 1 << 10;
pub const EXTRAS_OUTLINE_STYLE_SHIFT: u32 = 15;
pub const EXTRAS_OUTLINE_STYLE_MASK: u32 = 0xF;
pub const EXTRAS_FLAGS_KNOWN_MASK: u32 = 0xFFFFF;
/// Rev3 word 126 known mask: the rev2 mask plus bit 20
/// (`background-clip: text`, M441). Bits 21..31 stay reserved zero.
pub const EXTRAS_FLAGS_KNOWN_MASK_V3: u32 = 0x1FFFFF;
pub const EXTRAS_BLEND_MAX: u32 = 16;
pub const EXTRAS_ISOLATION_MAX: u32 = 1;
pub const EXTRAS_OUTLINE_STYLE_MAX: u32 = 9;
pub const TRANSFORM_PCT_TRANSLATE_X: u32 = 1;
pub const TRANSFORM_PCT_TRANSLATE_Y: u32 = 2;
pub const KIND_SCALAR_UNSET: u32 = 0;
pub const KIND_SCALAR_VALUE: u32 = 1;
pub const UNIT_UNSET: u32 = 0;
pub const UNIT_PX: u32 = 1;

pub const IDENTITY_MATRIX: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
pub const DEFAULT_FONT_SIZE: f64 = 16.0;

#[derive(Debug, Clone, PartialEq)]
pub struct RuntimeShadowLayer {
    pub x: f64,
    pub y: f64,
    pub blur: f64,
    pub spread: f64,
    pub color: [f64; 4],
    pub inset: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TextShadowLayer {
    pub x: f64,
    pub y: f64,
    pub blur: f64,
    pub color: [f64; 4],
}

#[derive(Debug, Clone, PartialEq)]
pub struct StyleStatic {
    pub opacity: f64,
    pub transform: [f64; 6],
    pub transform_ref: Option<u32>,
    pub transform_origin: [Length; 3],
    pub transform_perspective: Length,
    pub color: [f64; 4],
    pub bg_color: [f64; 4],
    pub border_color: [f64; 4],
    pub border_widths: [f64; 4],
    pub border_width: f64,
    pub border_style: u32,
    pub radius: [f64; 4],
    pub visibility: u32,
    pub shadow_box: Vec<RuntimeShadowLayer>,
    pub shadow_text: Vec<TextShadowLayer>,
    pub shadow_ref: Option<u32>,
    pub animation_ref: Option<u32>,
    pub font_size: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StyleError {
    pub code: &'static str,
}

impl StyleError {
    fn new(code: &'static str) -> Self {
        Self { code }
    }
}

impl core::fmt::Display for StyleError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "style row decode error: {}", self.code)
    }
}

impl std::error::Error for StyleError {}

fn clamp01(v: f64) -> f64 {
    if v.is_nan() || v < 0.0 {
        0.0
    } else if v > 1.0 {
        1.0
    } else {
        v
    }
}

fn f32_value(word: u32, what: &'static str) -> Result<f64, StyleError> {
    let v = f32::from_bits(word) as f64;
    if v.is_finite() {
        Ok(if v == 0.0 { 0.0 } else { v })
    } else {
        Err(StyleError::new(what))
    }
}

fn read_color(row: &[u32], start: usize, what: &'static str) -> Result<[f64; 4], StyleError> {
    Ok([
        clamp01(f32_value(row[start], what)?),
        clamp01(f32_value(row[start + 1], what)?),
        clamp01(f32_value(row[start + 2], what)?),
        clamp01(f32_value(row[start + 3], what)?),
    ])
}

fn side_ref(word: u32) -> Option<u32> {
    if word == 0 || word == SIDE_REF_NONE {
        None
    } else {
        Some(word)
    }
}

fn clean_matrix(m: [f64; 6]) -> [f64; 6] {
    let mut out = m;
    for v in out.iter_mut() {
        if v.abs() < 1e-12 {
            *v = 0.0;
        }
    }
    out
}

/// Rev1 word 125 `transformPctFlags` expected for a transforms side row:
/// translate-X bit when `translatePercentX` or `translatePercentCrossX` is
/// nonzero, translate-Y bit when `translatePercentY` or
/// `translatePercentCrossY` is nonzero (mirrors JS
/// `v2Rev1TransformPctFlagsFromRow`).
pub fn transform_pct_flags_of(row: &TransformRow) -> u32 {
    let nonzero = |v: f32| v.is_finite() && v != 0.0;
    let mut flags = 0u32;
    if nonzero(row.translate_percent_x) || nonzero(row.translate_percent_cross_x) {
        flags |= TRANSFORM_PCT_TRANSLATE_X;
    }
    if nonzero(row.translate_percent_y) || nonzero(row.translate_percent_cross_y) {
        flags |= TRANSFORM_PCT_TRANSLATE_Y;
    }
    flags & TRANSFORM_PCT_FLAGS_MASK
}

/// Rev2 word 126/127 extras payload (mirrors `crates/audit-style-kernel/src/rev1.rs`
/// and the JS `decodeStyleRecordV2Strict` rev2 rules): reserved bits 20..31
/// zero, mixBlendMode 0..16, isolation 0..1, outlineStyle 0..9, and the
/// Rev2/rev3 word 126 known mask must be zero outside the mask, enums stay in
/// range, and textGradient presence bit must equal `word 127 != 0`.
fn validate_rev2_extras(row: &[u32], known_mask: u32) -> Result<(), StyleError> {
    let flags = row[WORD_EXTRAS_FLAGS];
    if flags & !known_mask != 0 {
        return Err(StyleError::new("InvalidExtrasFlags"));
    }
    if (flags >> EXTRAS_MIX_BLEND_SHIFT) & EXTRAS_MIX_BLEND_MASK > EXTRAS_BLEND_MAX {
        return Err(StyleError::new("InvalidEnum"));
    }
    if (flags >> EXTRAS_ISOLATION_SHIFT) & EXTRAS_ISOLATION_MASK > EXTRAS_ISOLATION_MAX {
        return Err(StyleError::new("InvalidEnum"));
    }
    if (flags >> EXTRAS_OUTLINE_STYLE_SHIFT) & EXTRAS_OUTLINE_STYLE_MASK > EXTRAS_OUTLINE_STYLE_MAX {
        return Err(StyleError::new("InvalidEnum"));
    }
    let gradient_present = (flags & EXTRAS_TEXT_GRADIENT_BIT) != 0;
    if gradient_present != (row[WORD_EXTRAS_REF] != 0) {
        return Err(StyleError::new("ExtrasRefMismatch"));
    }
    Ok(())
}

/// Decode the paint/ref subset used by animation and transition sampling.
/// Fails closed on malformed schema/kind/enum/non-finite values and
/// out-of-range side refs.
pub fn decode_style_row(row: &[u32], doc: &Ust1Document) -> Result<StyleStatic, StyleError> {
    if row.len() < STYLE_STRIDE_WORDS {
        return Err(StyleError::new("ShortRow"));
    }
    let schema_rev = row[WORD_SCHEMA_REV];
    match schema_rev {
        SCHEMA_REV_0 => {
            for &word in &row[120..128] {
                if word != 0 {
                    return Err(StyleError::new("ReservedWordNonZero"));
                }
            }
        }
        SCHEMA_REV_1 => {
            if row[126] != 0 || row[127] != 0 {
                return Err(StyleError::new("ReservedWordNonZero"));
            }
            if row[WORD_TRANSFORM_PCT_FLAGS] > TRANSFORM_PCT_FLAGS_MASK {
                return Err(StyleError::new("InvalidTransformPctFlags"));
            }
        }
        SCHEMA_REV_2 => {
            validate_rev2_extras(row, EXTRAS_FLAGS_KNOWN_MASK)?;
            if row[WORD_TRANSFORM_PCT_FLAGS] > TRANSFORM_PCT_FLAGS_MASK {
                return Err(StyleError::new("InvalidTransformPctFlags"));
            }
        }
        SCHEMA_REV_3 => {
            validate_rev2_extras(row, EXTRAS_FLAGS_KNOWN_MASK_V3)?;
            if row[WORD_TRANSFORM_PCT_FLAGS] > TRANSFORM_PCT_FLAGS_MASK {
                return Err(StyleError::new("InvalidTransformPctFlags"));
            }
        }
        _ => return Err(StyleError::new("UnsupportedSchemaRev")),
    }

    let opacity = match row[WORD_OPACITY_KIND] {
        KIND_SCALAR_UNSET => 1.0,
        KIND_SCALAR_VALUE => clamp01(f32_value(row[WORD_OPACITY_VALUE], "NonFiniteOpacity")?),
        _ => return Err(StyleError::new("InvalidOpacityKind")),
    };

    let font_size = match row[WORD_FONT_SIZE_KIND] {
        KIND_SCALAR_UNSET => DEFAULT_FONT_SIZE,
        KIND_SCALAR_VALUE => {
            let v = f32_value(row[WORD_FONT_SIZE_VALUE], "NonFiniteFontSize")?;
            if v > 0.0 {
                v
            } else {
                DEFAULT_FONT_SIZE
            }
        }
        _ => return Err(StyleError::new("InvalidFontSizeKind")),
    };

    let mut border_widths = [0.0f64; 4];
    for i in 0..4 {
        let unit_word = WORD_BORDER_TOP_WIDTH_UNIT + i * 2;
        let value_word = unit_word + 1;
        let unit = row[unit_word];
        let value = match unit {
            UNIT_UNSET => 0.0,
            UNIT_PX => {
                let v = f32_value(row[value_word], "NonFiniteBorderWidth")?;
                v.max(0.0)
            }
            // Non-px units fall back to 0 like JS v2PxLength (v2-only record
            // has no legacy record fallback).
            _ => 0.0,
        };
        border_widths[i] = value;
    }
    let border_width = border_widths[0]
        .max(border_widths[1])
        .max(border_widths[2])
        .max(border_widths[3]);

    let border_style = row[WORD_BORDER_STYLE];
    if border_style > 3 {
        return Err(StyleError::new("InvalidBorderStyle"));
    }
    let visibility = row[WORD_VISIBILITY];
    if visibility > 2 {
        return Err(StyleError::new("InvalidVisibility"));
    }

    let bg_color = read_color(row, WORD_BACKGROUND_COLOR_R, "NonFiniteBackgroundColor")?;
    let color = read_color(row, WORD_COLOR_R, "NonFiniteColor")?;
    let border_color = read_color(row, WORD_BORDER_COLOR_R, "NonFiniteBorderColor")?;

    let mut radius = [0.0f64; 4];
    for (i, slot) in radius.iter_mut().enumerate() {
        let v = f32_value(row[WORD_BORDER_RADIUS_TL + i], "NonFiniteRadius")?;
        *slot = v.max(0.0);
    }

    // Transform side row (word 110): 1-based row id into UST1 transforms.
    let transform_ref = side_ref(row[WORD_TRANSFORM_REF]);
    let mut transform_origin = [Length::unset(); 3];
    let mut transform_perspective = Length::unset();
    let transform = match transform_ref {
        None => IDENTITY_MATRIX,
        Some(id) => {
            let table = &doc.tables.transforms;
            if id as usize > table.len() {
                return Err(StyleError::new("TransformRefOutOfRange"));
            }
            let trow = &table[(id - 1) as usize];
            let matrix = [
                trow.matrix[0] as f64,
                trow.matrix[1] as f64,
                trow.matrix[2] as f64,
                trow.matrix[3] as f64,
                trow.matrix[4] as f64,
                trow.matrix[5] as f64,
            ];
            if !matrix.iter().all(|v| v.is_finite()) {
                return Err(StyleError::new("NonFiniteTransform"));
            }
            transform_origin = [trow.origin_x, trow.origin_y, trow.origin_z];
            transform_perspective = trow.perspective;
            // Rev1/rev2 word 125 must agree with the transforms side row
            // (production `v2WordsConsistentWithRecord` derives the expected
            // flags the same way and rejects mismatches).
            if schema_rev >= SCHEMA_REV_1 && row[WORD_TRANSFORM_PCT_FLAGS] != transform_pct_flags_of(trow) {
                return Err(StyleError::new("TransformPctFlagsMismatch"));
            }
            let tx = trow.translate_percent_x as f64;
            let ty = trow.translate_percent_y as f64;
            let cx = trow.translate_percent_cross_x as f64;
            let cy = trow.translate_percent_cross_y as f64;
            // JS normalizeMatrix on a `{matrix, pctW, pctH}` record resolves
            // percentages against an undefined box -> 0 (cleanMatrix only).
            if tx == 0.0 && ty == 0.0 && cx == 0.0 && cy == 0.0 {
                matrix
            } else {
                clean_matrix(matrix)
            }
        }
    };
    if schema_rev >= SCHEMA_REV_1 && transform_ref.is_none() && row[WORD_TRANSFORM_PCT_FLAGS] != 0 {
        return Err(StyleError::new("TransformPctFlagsMismatch"));
    }

    // Shadow side row (word 109): split box/text layers by target.
    let shadow_ref = side_ref(row[WORD_SHADOW_REF]);
    let mut shadow_box: Vec<RuntimeShadowLayer> = Vec::new();
    let mut shadow_text: Vec<TextShadowLayer> = Vec::new();
    if let Some(id) = shadow_ref {
        let table = &doc.tables.shadows;
        if id as usize > table.len() {
            return Err(StyleError::new("ShadowRefOutOfRange"));
        }
        let row = &table[(id - 1) as usize];
        let (box_layers, text_layers): (&[UstShadowLayer], &[UstShadowLayer]) = match row.target {
            1 => (&row.layers[..], &[]),
            2 => (&[], &row.layers[..]),
            3 => {
                let b = row.box_layers as usize;
                let t = row.text_layers as usize;
                if b + t != row.layers.len() {
                    return Err(StyleError::new("InvalidShadowRow"));
                }
                (&row.layers[..b], &row.layers[b..])
            }
            _ => return Err(StyleError::new("InvalidShadowRow")),
        };
        for layer in box_layers {
            shadow_box.push(runtime_box_layer(layer));
        }
        for layer in text_layers {
            if let Some(l) = normalize_text_layer(runtime_box_layer(layer)) {
                shadow_text.push(l);
            }
        }
    }

    let animation_ref = side_ref(row[WORD_ANIMATIONS_REF]);
    if let Some(id) = animation_ref {
        if id as usize > doc.tables.animations.len() {
            return Err(StyleError::new("AnimationRefOutOfRange"));
        }
    }

    Ok(StyleStatic {
        opacity,
        transform,
        transform_ref,
        transform_origin,
        transform_perspective,
        color,
        bg_color,
        border_color,
        border_widths,
        border_width,
        border_style,
        radius,
        visibility,
        shadow_box,
        shadow_text,
        shadow_ref,
        animation_ref,
        font_size,
    })
}

fn runtime_box_layer(layer: &UstShadowLayer) -> RuntimeShadowLayer {
    RuntimeShadowLayer {
        x: if layer.offset_x.is_finite() { layer.offset_x as f64 } else { 0.0 },
        y: if layer.offset_y.is_finite() { layer.offset_y as f64 } else { 0.0 },
        blur: {
            let v = layer.blur as f64;
            if v.is_finite() { v.max(0.0) } else { 0.0 }
        },
        spread: if layer.spread.is_finite() { layer.spread as f64 } else { 0.0 },
        color: [
            clamp01(layer.color[0] as f64),
            clamp01(layer.color[1] as f64),
            clamp01(layer.color[2] as f64),
            clamp01(layer.color[3] as f64),
        ],
        inset: layer.inset,
    }
}

/// `normalizeTextShadowLayers` single-layer mapping: spread/inset dropped,
/// non-finite geometry and alpha <= 0 layers rejected.
fn normalize_text_layer(layer: RuntimeShadowLayer) -> Option<TextShadowLayer> {
    if !layer.x.is_finite() || !layer.y.is_finite() || !layer.blur.is_finite() {
        return None;
    }
    if !(layer.color[3] > 0.0) {
        return None;
    }
    Some(TextShadowLayer {
        x: layer.x,
        y: layer.y,
        blur: layer.blur.max(0.0),
        color: layer.color,
    })
}

/// Build a UST1 transform row from a sampled 6-float matrix (origin/pct unset).
pub fn transform_row_from_matrix(matrix: [f64; 6]) -> Result<TransformRow, &'static str> {
    let mut m = [0.0f32; 6];
    for (i, v) in matrix.iter().enumerate() {
        if !v.is_finite() {
            return Err("NonFiniteTransform");
        }
        let f = *v as f32;
        if !f.is_finite() {
            return Err("NonFiniteTransform");
        }
        m[i] = if f == 0.0 { 0.0 } else { f };
    }
    Ok(TransformRow {
        matrix: m,
        origin_x: Length::unset(),
        origin_y: Length::unset(),
        origin_z: Length::unset(),
        translate_percent_x: 0.0,
        translate_percent_y: 0.0,
        translate_percent_cross_x: 0.0,
        translate_percent_cross_y: 0.0,
        perspective: Length::unset(),
    })
}

pub fn status_of(_error: &StyleError) -> u32 {
    crate::STATUS_INVALID_STYLE_ROWS
}

#[cfg(test)]
mod tests {
    use super::*;
    use audit_ust1::{SideTables, Ust1Document};

    fn base_row() -> [u32; 128] {
        let mut row = [0u32; 128];
        row[WORD_FONT_SIZE_KIND] = 1;
        row[WORD_FONT_SIZE_VALUE] = 16.0f32.to_bits();
        row[WORD_OPACITY_KIND] = 1;
        row[WORD_OPACITY_VALUE] = 1.0f32.to_bits();
        row
    }

    fn doc_with_transform(tx: f32) -> Ust1Document {
        let mut tables = SideTables::default();
        tables.transforms.push(TransformRow {
            matrix: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            origin_x: Length::new(1, 10.0, 0.0),
            origin_y: Length::new(1, 20.0, 0.0),
            origin_z: Length::new(1, 3.0, 0.0),
            translate_percent_x: tx,
            ..Default::default()
        });
        Ust1Document {
            style_count: 0,
            strings: Vec::new(),
            tables,
        }
    }

    #[test]
    fn rev1_transform_pct_flags_validated_against_transform_row() {
        let doc_pct = doc_with_transform(10.0);
        let mut row = base_row();
        row[WORD_SCHEMA_REV] = 1;
        row[WORD_TRANSFORM_REF] = 1;
        row[WORD_TRANSFORM_PCT_FLAGS] = TRANSFORM_PCT_TRANSLATE_X;
        let stat = decode_style_row(&row, &doc_pct).unwrap();
        assert_eq!(stat.transform_origin[0], Length::new(1, 10.0, 0.0));
        assert_eq!(stat.transform_origin[1], Length::new(1, 20.0, 0.0));
        assert_eq!(stat.transform_origin[2], Length::new(1, 3.0, 0.0));
        assert_eq!(stat.transform_perspective, Length::unset());

        // Missing flag when the transforms row carries pct translate.
        row[WORD_TRANSFORM_PCT_FLAGS] = 0;
        assert_eq!(
            decode_style_row(&row, &doc_pct).unwrap_err().code,
            "TransformPctFlagsMismatch"
        );
        // Mask violation.
        row[WORD_TRANSFORM_PCT_FLAGS] = 16;
        assert_eq!(
            decode_style_row(&row, &doc_pct).unwrap_err().code,
            "InvalidTransformPctFlags"
        );
        // Wrong axis bit.
        row[WORD_TRANSFORM_PCT_FLAGS] = TRANSFORM_PCT_TRANSLATE_Y;
        assert_eq!(
            decode_style_row(&row, &doc_pct).unwrap_err().code,
            "TransformPctFlagsMismatch"
        );

        // Nonzero flags without a transform ref.
        let doc_plain = doc_with_transform(0.0);
        let mut no_ref = base_row();
        no_ref[WORD_SCHEMA_REV] = 1;
        no_ref[WORD_TRANSFORM_PCT_FLAGS] = 1;
        assert_eq!(
            decode_style_row(&no_ref, &doc_plain).unwrap_err().code,
            "TransformPctFlagsMismatch"
        );
        // Zero flags with a pct-0 transform row.
        no_ref[WORD_TRANSFORM_REF] = 1;
        no_ref[WORD_TRANSFORM_PCT_FLAGS] = 0;
        assert!(decode_style_row(&no_ref, &doc_plain).is_ok());
        // Scale bits are mask-valid but never derivable from the row.
        no_ref[WORD_TRANSFORM_PCT_FLAGS] = 4;
        assert_eq!(
            decode_style_row(&no_ref, &doc_plain).unwrap_err().code,
            "TransformPctFlagsMismatch"
        );

        // rev0 keeps words 120..127 zero.
        let mut rev0 = base_row();
        rev0[WORD_TRANSFORM_PCT_FLAGS] = 1;
        assert_eq!(
            decode_style_row(&rev0, &doc_plain).unwrap_err().code,
            "ReservedWordNonZero"
        );
    }

    #[test]
    fn rev2_extras_payload_validated_fail_closed() {
        let doc = doc_with_transform(10.0);
        let mut row = base_row();
        row[WORD_SCHEMA_REV] = SCHEMA_REV_2;
        row[WORD_TRANSFORM_REF] = 1;
        row[WORD_TRANSFORM_PCT_FLAGS] = TRANSFORM_PCT_TRANSLATE_X;
        // mixBlendMode multiply (1), isolation isolate (1 << 5), textDecoration
        // underline (1 << 7), textGradient present (1 << 10) + ref 3.
        row[WORD_EXTRAS_FLAGS] = 1 | (1 << 5) | (1 << 7) | (1 << 10);
        row[WORD_EXTRAS_REF] = 3;
        let stat = decode_style_row(&row, &doc).unwrap();
        assert_eq!(stat.transform_ref, Some(1));

        // Reserved bits 20..31 must be zero.
        let mut bad = row;
        bad[WORD_EXTRAS_FLAGS] |= 1 << 20;
        assert_eq!(
            decode_style_row(&bad, &doc).unwrap_err().code,
            "InvalidExtrasFlags"
        );
        // mixBlendMode 0..16, isolation 0..1, outlineStyle 0..9.
        let mut bad = row;
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !EXTRAS_MIX_BLEND_MASK) | 17;
        assert_eq!(decode_style_row(&bad, &doc).unwrap_err().code, "InvalidEnum");
        let mut bad = row;
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !(EXTRAS_ISOLATION_MASK << EXTRAS_ISOLATION_SHIFT))
            | (2 << EXTRAS_ISOLATION_SHIFT);
        assert_eq!(decode_style_row(&bad, &doc).unwrap_err().code, "InvalidEnum");
        let mut bad = row;
        bad[WORD_EXTRAS_FLAGS] = (bad[WORD_EXTRAS_FLAGS] & !(EXTRAS_OUTLINE_STYLE_MASK << EXTRAS_OUTLINE_STYLE_SHIFT))
            | (10 << EXTRAS_OUTLINE_STYLE_SHIFT);
        assert_eq!(decode_style_row(&bad, &doc).unwrap_err().code, "InvalidEnum");
        // textGradient presence bit must match word 127.
        let mut bad = row;
        bad[WORD_EXTRAS_REF] = 0;
        assert_eq!(
            decode_style_row(&bad, &doc).unwrap_err().code,
            "ExtrasRefMismatch"
        );
        let mut bad = row;
        bad[WORD_EXTRAS_FLAGS] &= !EXTRAS_TEXT_GRADIENT_BIT;
        assert_eq!(
            decode_style_row(&bad, &doc).unwrap_err().code,
            "ExtrasRefMismatch"
        );
        // Rev2 keeps the rev1 word 125 rules (mask + transforms-row match).
        let mut bad = row;
        bad[WORD_TRANSFORM_PCT_FLAGS] = 0;
        assert_eq!(
            decode_style_row(&bad, &doc).unwrap_err().code,
            "TransformPctFlagsMismatch"
        );
        let mut bad = row;
        bad[WORD_TRANSFORM_PCT_FLAGS] = 16;
        assert_eq!(
            decode_style_row(&bad, &doc).unwrap_err().code,
            "InvalidTransformPctFlags"
        );
        // All-zero rev2 payload is valid.
        let mut plain = base_row();
        plain[WORD_SCHEMA_REV] = SCHEMA_REV_2;
        assert!(decode_style_row(&plain, &doc).is_ok());

        // Rev3 (M441) reuses the rev2 payload and allows word 126 bit 20
        // (background-clip:text); bits 21..31 stay reserved zero and rev2
        // records keep rejecting bit 20.
        let mut rev3 = row;
        rev3[WORD_SCHEMA_REV] = SCHEMA_REV_3;
        rev3[WORD_EXTRAS_FLAGS] |= 1 << 20;
        assert!(decode_style_row(&rev3, &doc).is_ok());
        let mut bad = rev3;
        bad[WORD_EXTRAS_FLAGS] |= 1 << 21;
        assert_eq!(
            decode_style_row(&bad, &doc).unwrap_err().code,
            "InvalidExtrasFlags"
        );
        let mut bad = rev3;
        bad[WORD_EXTRAS_REF] = 0;
        assert_eq!(
            decode_style_row(&bad, &doc).unwrap_err().code,
            "ExtrasRefMismatch"
        );
        let mut plain3 = base_row();
        plain3[WORD_SCHEMA_REV] = SCHEMA_REV_3;
        assert!(decode_style_row(&plain3, &doc).is_ok());

        // Unsupported revs still fail closed.
        let mut rev4 = base_row();
        rev4[WORD_SCHEMA_REV] = 4;
        assert_eq!(
            decode_style_row(&rev4, &doc).unwrap_err().code,
            "UnsupportedSchemaRev"
        );
    }

    #[test]
    fn transform_pct_flags_derivation() {
        let mut row = TransformRow::default();
        assert_eq!(transform_pct_flags_of(&row), 0);
        row.translate_percent_x = -5.0;
        assert_eq!(transform_pct_flags_of(&row), TRANSFORM_PCT_TRANSLATE_X);
        row.translate_percent_y = 0.5;
        assert_eq!(
            transform_pct_flags_of(&row),
            TRANSFORM_PCT_TRANSLATE_X | TRANSFORM_PCT_TRANSLATE_Y
        );
        let mut row = TransformRow::default();
        row.translate_percent_cross_y = 1.0;
        assert_eq!(transform_pct_flags_of(&row), TRANSFORM_PCT_TRANSLATE_Y);
        // Non-finite coefficients mirror JS finiteOr(..., 0) -> no flag.
        let mut row = TransformRow::default();
        row.translate_percent_x = f32::NAN;
        row.translate_percent_y = f32::INFINITY;
        assert_eq!(transform_pct_flags_of(&row), 0);
    }
}

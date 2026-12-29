//! Phase 4 render side-table consumption (M199 §3) — Cargo feature `abi-v2`.
//!
//! Decodes the non-canonical UST1 v1 stream staged by
//! `air_render_set_side_tables` through the shared `audit-ust1` codec and maps
//! the tables this render-plan slice consumes into its internal records:
//!
//! - transforms (table 2) -> [`crate::transform::TransformRow`] (matrix,
//!   percentage-translate coefficients, origin axes; 3D origin/perspective
//!   fail closed as unsupported),
//! - gradients (table 0) -> [`crate::gradient::NormalizedGradient`] (linear /
//!   repeating-linear, default-geometry radial / repeating-radial; conic and
//!   non-default radial geometry fail closed as unsupported),
//! - clipShapes (table 3) -> concrete resolved clip geometry and the
//!   `ClipShapeTableBuilder` payload (`width * height * 4` f32 texels),
//! - shadows (table 1, word 109) -> box-shadow layer lists mirroring
//!   `v2ShadowLayerSplit` + `normalizeShadowLayers` (outer/inset, x/y/blur/
//!   spread/color); text-shadow layers are glyph metadata outside this item
//!   slice and fail closed as unsupported feature 2,
//! - backgroundLayers (table 6, word 114) -> multi-layer gradient lists
//!   mirroring `legacyBackgroundLayersFromV2Row` + `normalizeLayerGradient`
//!   (non-repeating linear / default radial gradient layers; px-length stop
//!   offsets scale against the element rect by the gradient line length or
//!   radial rx, while em/rem/vw/vh/ch/linear stop units fail closed); image/url
//!   layers, color/text layers, repeating layers and conic gradients fail
//!   closed as unsupported feature 7.
//!
//! Every other side-table family (filters, backdropFilters, gridTracks,
//! animations, textExtras, tableStyles, images) stays fail-closed through the
//! existing `FEATURE_*` codes in `plan.rs`.
//!
//! Canonical UST1 streams (header flag bit0 set) are rejected: canonical
//! ordering renumbers rows and would break the StyleRecord v2 ref-word
//! alignment (`words 108..119` = 1-based row ids in insertion order).

use audit_ust1::{
    Axis, BackgroundLayersRow, ClipShapeRow, GradientRow, Length, ShadowsRow, TransformRow as UstTransformRow,
    Ust1Error,
};

use crate::gradient::{
    radial_geometry_of, resolve_gradient_stop_offsets, GradientKind, NormalizedGradient,
};
use crate::transform::{
    OriginAxis, TransformRow, ORIGIN_UNIT_PERCENT, ORIGIN_UNIT_PX, ORIGIN_UNIT_UNSET,
    ORIGIN_UNIT_UNRESOLVED,
};
use crate::clamp01;

/// Maximum UST1 stream size in u32 words (`audit_ust1::UST1_MAX_WORDS`, 64 MiB).
pub const MAX_SIDE_TABLE_WORDS: usize = audit_ust1::UST1_MAX_WORDS;

/// Decoded non-canonical UST1 v1 side-table document (12 tables + string pool).
#[derive(Debug, Clone, PartialEq)]
pub struct SideTableSet {
    pub document: audit_ust1::Ust1Document,
}

/// Row-level resolution failure: either a valid UST1 row whose feature family
/// is outside this slice (fails closed with the existing `FEATURE_*` code) or a
/// structurally inconsistent row (protocol error).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowResolveError {
    Unsupported,
    Protocol(&'static str),
}

/// Stable protocol error code for an `audit_ust1` decode/validation failure.
pub fn ust1_error_code(err: &Ust1Error) -> &'static str {
    match err {
        Ust1Error::EmptyStream => "ust1-empty-stream",
        Ust1Error::UnalignedLength(_) => "ust1-unaligned-length",
        Ust1Error::TruncatedHeader => "ust1-truncated-header",
        Ust1Error::TruncatedTableDirectory => "ust1-truncated-table-directory",
        Ust1Error::Truncated { .. } => "ust1-truncated",
        Ust1Error::BadMagic(_) => "ust1-bad-magic",
        Ust1Error::UnsupportedVersion(_) => "ust1-unsupported-version",
        Ust1Error::UnsupportedSchemaRev(_) => "ust1-unsupported-schema-rev",
        Ust1Error::UnsupportedStyleSchemaRev(_) => "ust1-unsupported-style-schema-rev",
        Ust1Error::UnknownFlags(_) => "ust1-unknown-flags",
        Ust1Error::StringPoolFlagMismatch => "ust1-string-pool-flag-mismatch",
        Ust1Error::ReservedWordNonZero { .. } => "ust1-reserved-word-nonzero",
        Ust1Error::WordCountOverflow { .. } => "ust1-word-count-overflow",
        Ust1Error::TotalWordsMismatch { .. } => "ust1-total-words-mismatch",
        Ust1Error::BadTableCount(_) => "ust1-bad-table-count",
        Ust1Error::BadTableDirOffset(_) => "ust1-bad-table-dir-offset",
        Ust1Error::BadTableDirWords(_) => "ust1-bad-table-dir-words",
        Ust1Error::BadTableKind { .. } => "ust1-bad-table-kind",
        Ust1Error::UnsupportedTableVersion { .. } => "ust1-unsupported-table-version",
        Ust1Error::UnknownFieldMask { .. } => "ust1-unknown-field-mask",
        Ust1Error::NonCanonicalFieldMask { .. } => "ust1-non-canonical-field-mask",
        Ust1Error::RowCountLimit { .. } => "ust1-row-count-limit",
        Ust1Error::RowCountOverflow { .. } => "ust1-row-count-overflow",
        Ust1Error::RowsOffsetMismatch { .. } => "ust1-rows-offset-mismatch",
        Ust1Error::StringPoolOffsetMismatch { .. } => "ust1-string-pool-offset-mismatch",
        Ust1Error::StringPoolSizeMismatch { .. } => "ust1-string-pool-size-mismatch",
        Ust1Error::StringCountMismatch { .. } => "ust1-string-count-mismatch",
        Ust1Error::StringOffsetsNotMonotonic { .. } => "ust1-string-offsets-not-monotonic",
        Ust1Error::StringOffsetOutOfBounds { .. } => "ust1-string-offset-out-of-bounds",
        Ust1Error::StringPoolPaddingNonZero => "ust1-string-pool-padding-nonzero",
        Ust1Error::InvalidUtf8 { .. } => "ust1-invalid-utf8",
        Ust1Error::DuplicateString { .. } => "ust1-duplicate-string",
        Ust1Error::StringsNotSorted { .. } => "ust1-strings-not-sorted",
        Ust1Error::NonFiniteF32 { .. } => "ust1-non-finite-f32",
        Ust1Error::NonCanonicalNegativeZero { .. } => "ust1-non-canonical-negative-zero",
        Ust1Error::InvalidBool { .. } => "ust1-invalid-bool",
        Ust1Error::InvalidEnum { .. } => "ust1-invalid-enum",
        Ust1Error::InvalidRef { .. } => "ust1-invalid-ref",
        Ust1Error::LimitExceeded { .. } => "ust1-limit-exceeded",
        Ust1Error::InvalidValue { .. } => "ust1-invalid-value",
        Ust1Error::DuplicateRow { .. } => "ust1-duplicate-row",
        Ust1Error::RowsNotSorted { .. } => "ust1-rows-not-sorted",
        Ust1Error::ChecksumMismatch { .. } => "ust1-checksum-mismatch",
        Ust1Error::TrailingWords { .. } => "ust1-trailing-words",
    }
}

/// Decode and validate a complete non-canonical UST1 v1 stream (12 tables +
/// pool + FNV-1a checksum) from u32 words. Canonical streams are rejected
/// fail-closed because their renumbered rows would not align with StyleRecord
/// v2 ref words 108..119.
pub fn decode_side_tables(words: &[u32]) -> Result<SideTableSet, &'static str> {
    if words.is_empty() {
        return Err("ust1-empty-stream");
    }
    let mut bytes = Vec::with_capacity(words.len() * 4);
    for word in words {
        bytes.extend_from_slice(&word.to_le_bytes());
    }
    let decoded = audit_ust1::decode_with_header(&bytes).map_err(|e| ust1_error_code(&e))?;
    if decoded.header.is_canonical() {
        return Err("ust1-canonical-stream");
    }
    Ok(SideTableSet {
        document: decoded.document,
    })
}

/// Map a UST1 transforms row (table 2) to the kernel's internal transform row.
///
/// `translatePercentX` / `translatePercentCrossX` form the width/height
/// coefficients of `tx`, and `translatePercentCrossY` / `translatePercentY`
/// those of `ty`, mirroring `v2TransformRecordFromRow`
/// (`pctW: [tx, cy]`, `pctH: [cx, ty]`).
///
/// `originX`/`originY` Length units map onto the origin-axis grammar:
/// unset(0) -> unset, px(1) -> px, percent(2) -> percent, em/rem/vw/vh/
/// autoKeyword/linear/ch(3..=9) -> unresolved (resolves to 0 px, mirroring JS
/// `resolveOriginAxisPx` returning null for those tokens). A non-zero
/// `originZ` or `perspective` is a 3D transform request and fails closed as
/// unsupported until the 3D slice lands.
pub fn resolve_ust1_transform(row: &UstTransformRow) -> Result<TransformRow, RowResolveError> {
    if row.origin_z.unit != 0 || row.perspective.unit != 0 {
        return Err(RowResolveError::Unsupported);
    }
    let has_x = row.origin_x.unit != 0;
    let has_y = row.origin_y.unit != 0;
    if has_x != has_y {
        return Err(RowResolveError::Protocol("transform-origin-invalid"));
    }
    let origin = if has_x {
        Some([
            origin_axis(&row.origin_x)?,
            origin_axis(&row.origin_y)?,
        ])
    } else {
        None
    };
    let m = &row.matrix;
    Ok(TransformRow {
        matrix: [
            m[0] as f64, m[1] as f64, m[2] as f64, m[3] as f64, m[4] as f64, m[5] as f64,
        ],
        pct_w: [
            row.translate_percent_x as f64,
            row.translate_percent_cross_y as f64,
        ],
        pct_h: [
            row.translate_percent_cross_x as f64,
            row.translate_percent_y as f64,
        ],
        origin,
        baked_shift: None,
    })
}

fn origin_axis(len: &Length) -> Result<OriginAxis, RowResolveError> {
    let unit = match len.unit {
        0 => ORIGIN_UNIT_UNSET,
        1 => ORIGIN_UNIT_PX,
        2 => ORIGIN_UNIT_PERCENT,
        3..=9 => ORIGIN_UNIT_UNRESOLVED,
        _ => return Err(RowResolveError::Protocol("transform-origin-invalid")),
    };
    let value = if unit == ORIGIN_UNIT_UNSET {
        0.0
    } else {
        len.value as f64
    };
    Ok(OriginAxis { unit, value })
}

struct GradientHeader {
    base_kind: u32,
    repeating: bool,
    angle: f64,
}

/// Decode the shared gradient header (kind, repeating flag, angle, default
/// radial geometry check) consumed by both the legacy word 108 resolver and
/// the backgroundLayers word 114 layer resolver.
fn gradient_header(row: &GradientRow) -> Result<GradientHeader, RowResolveError> {
    let (base_kind, repeating) = match row.kind {
        1 => (1u32, false),
        2 => (2u32, false),
        3 | 6 => return Err(RowResolveError::Unsupported),
        4 => (1u32, true),
        5 => (2u32, true),
        _ => return Err(RowResolveError::Protocol("gradient-row-invalid")),
    };
    let angle = if base_kind == 1 {
        match row.angle.unit {
            0 => 180.0,
            1 => row.angle.value as f64,
            _ => return Err(RowResolveError::Unsupported),
        }
    } else {
        180.0
    };
    if base_kind == 2 {
        let center_default = row.center_x.unit == 2
            && (row.center_x.value as f64) == 50.0
            && row.center_y.unit == 2
            && (row.center_y.value as f64) == 50.0;
        let size_default = row.shape == 2
            && row.size_kind == 4
            && row.size_x.unit == 0
            && row.size_y.unit == 0;
        if !center_default || !size_default {
            return Err(RowResolveError::Unsupported);
        }
    }
    Ok(GradientHeader {
        base_kind,
        repeating,
        angle,
    })
}

/// Map a UST1 gradients row (table 0) to the kernel's normalized gradient with
/// legacy word 108 semantics.
///
/// Mirrors JS `legacyGradientFromV2Row` + `normalizeGradient`: kinds
/// linear(1)/radial(2) and their repeating variants(4/5); conic(3/6) and
/// non-default radial geometry (anything other than center 50%/50%, ellipse,
/// farthest-corner, unset sizes) fail closed as unsupported. Angle accepts deg
/// or unset (defaults to 180); other angle units fail closed as unsupported.
/// Stop offsets: percent(2) -> value/100, unset(0) and non-percent length
/// units (1,3..=7,9) -> omitted position (JS `readStopOffset` yields null),
/// linear(8) -> unsupported. The backgroundLayers path instead resolves length
/// stops through [`resolve_ust1_layer_gradient`].
pub fn resolve_ust1_gradient(row: &GradientRow) -> Result<NormalizedGradient, RowResolveError> {
    let header = gradient_header(row)?;
    if row.stops.is_empty() {
        return Err(RowResolveError::Protocol("gradient-row-invalid"));
    }
    let mut entries: Vec<(Option<f64>, [f64; 4])> = Vec::with_capacity(row.stops.len());
    for stop in &row.stops {
        let offset = match stop.offset.unit {
            0 => None,
            2 => Some(stop.offset.value as f64 / 100.0),
            8 => return Err(RowResolveError::Unsupported),
            1 | 3 | 4 | 5 | 6 | 7 | 9 => None,
            _ => return Err(RowResolveError::Protocol("gradient-row-invalid")),
        };
        let c = stop.color;
        entries.push((
            offset,
            [
                clamp01(c[0] as f64),
                clamp01(c[1] as f64),
                clamp01(c[2] as f64),
                clamp01(c[3] as f64),
            ],
        ));
    }
    let stops = resolve_gradient_stop_offsets(&entries);
    Ok(NormalizedGradient {
        kind: if header.base_kind == 2 {
            GradientKind::Radial
        } else {
            GradientKind::Linear
        },
        stops,
        angle: header.angle,
        descriptor: None,
        radius: None,
        rx: None,
        ry: None,
        center_x: None,
        center_y: None,
        repeating: header.repeating,
    })
}

enum LayerStopOffset {
    Offset(Option<f64>),
    LengthPx(f64),
}

fn layer_stop_offset(stop: &audit_ust1::GradientStop) -> Result<LayerStopOffset, RowResolveError> {
    match stop.offset.unit {
        0 => Ok(LayerStopOffset::Offset(None)),
        2 => Ok(LayerStopOffset::Offset(Some(
            stop.offset.value as f64 / 100.0,
        ))),
        1 => Ok(LayerStopOffset::LengthPx(stop.offset.value as f64)),
        // em/rem/vw/vh/ch need font metrics / viewport context this slice does
        // not carry; linear(8) is a decomposed calc length and autoKeyword(7)
        // is not a stop unit in the emitter grammar. All fail closed feature 7.
        3 | 4 | 5 | 6 | 7 | 8 | 9 => Err(RowResolveError::Unsupported),
        _ => Err(RowResolveError::Protocol("gradient-row-invalid")),
    }
}

fn normalize_gradient_angle(angle: f64) -> f64 {
    let mod360 = angle % 360.0;
    if mod360 < 0.0 {
        mod360 + 360.0
    } else {
        mod360
    }
}

fn axis_aligned_sin_cos(angle_deg: f64) -> (f64, f64) {
    let normalized = normalize_gradient_angle(angle_deg);
    if normalized <= 1e-6 {
        return (0.0, 1.0);
    }
    if (normalized - 90.0).abs() <= 1e-6 {
        return (1.0, 0.0);
    }
    if (normalized - 180.0).abs() <= 1e-6 {
        return (0.0, -1.0);
    }
    if (normalized - 270.0).abs() <= 1e-6 {
        return (-1.0, 0.0);
    }
    let rad = (normalized * std::f64::consts::PI) / 180.0;
    (rad.sin(), rad.cos())
}

fn linear_gradient_line_length(angle_deg: f64, w: f64, h: f64) -> f64 {
    let (sin, cos) = axis_aligned_sin_cos(angle_deg);
    (w * sin).abs() + (h * cos).abs()
}

/// Resolve a UST1 gradients row with `normalizeLayerGradient` stop semantics
/// for the backgroundLayers path (word 114).
///
/// `rect` is the element layout rect `[x, y, w, h]`. px(1) length stops scale
/// by `1 / linearGradientLineLength(angle, w, h)` for linear gradients or by
/// `1 / radialGeometryOf(gradient, rect).rx` for radial gradients, matching
/// JS `normalizeLayerGradient`. When the scale is unusable (zero-size rect)
/// px stops become omitted positions like JS `hasUsableScale = false`. Units
/// the kernel cannot resolve (em/rem/vw/vh/ch, linear calc, autoKeyword) fail
/// closed as unsupported feature 7 instead of silently becoming omitted
/// positions.
pub fn resolve_ust1_layer_gradient(
    row: &GradientRow,
    rect: &[f64; 4],
) -> Result<NormalizedGradient, RowResolveError> {
    let header = gradient_header(row)?;
    if row.stops.is_empty() {
        return Err(RowResolveError::Protocol("gradient-row-invalid"));
    }
    let mut raw: Vec<(LayerStopOffset, [f64; 4])> = Vec::with_capacity(row.stops.len());
    for stop in &row.stops {
        let c = stop.color;
        raw.push((
            layer_stop_offset(stop)?,
            [
                clamp01(c[0] as f64),
                clamp01(c[1] as f64),
                clamp01(c[2] as f64),
                clamp01(c[3] as f64),
            ],
        ));
    }
    let mut gradient = NormalizedGradient {
        kind: if header.base_kind == 2 {
            GradientKind::Radial
        } else {
            GradientKind::Linear
        },
        stops: Vec::new(),
        angle: header.angle,
        descriptor: None,
        radius: None,
        rx: None,
        ry: None,
        center_x: None,
        center_y: None,
        repeating: header.repeating,
    };
    let px_scale = if header.base_kind == 2 {
        let geometry = radial_geometry_of(&gradient, rect);
        let rx = geometry[0];
        if rx > 0.0 && rx.is_finite() {
            Some(1.0 / rx)
        } else {
            None
        }
    } else {
        let line_length = linear_gradient_line_length(header.angle, rect[2], rect[3]);
        if line_length > 0.0 && line_length.is_finite() {
            Some(1.0 / line_length)
        } else {
            None
        }
    };
    let mut entries: Vec<(Option<f64>, [f64; 4])> = Vec::with_capacity(raw.len());
    for (offset, color) in raw {
        let resolved = match offset {
            LayerStopOffset::Offset(offset) => offset,
            LayerStopOffset::LengthPx(px) => px_scale.map(|scale| px * scale),
        };
        entries.push((resolved, color));
    }
    gradient.stops = resolve_gradient_stop_offsets(&entries);
    Ok(gradient)
}

/// Concrete resolved box-shadow layer mirroring `normalizeShadowLayer`: blur
/// is clamped `>= 0`, color is clamped 0..1 (non-finite color falls back to
/// `[0, 0, 0, 0.5]`), `inset` selects the INSET_SHADOW flag.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedShadowLayer {
    pub x: f64,
    pub y: f64,
    pub blur: f64,
    pub spread: f64,
    pub color: [f64; 4],
    pub inset: bool,
}

fn shadow_color(raw: [f32; 4]) -> [f64; 4] {
    let values = [
        raw[0] as f64,
        raw[1] as f64,
        raw[2] as f64,
        raw[3] as f64,
    ];
    if values.iter().all(|v| v.is_finite()) {
        [
            clamp01(values[0]),
            clamp01(values[1]),
            clamp01(values[2]),
            clamp01(values[3]),
        ]
    } else {
        [0.0, 0.0, 0.0, 0.5]
    }
}

/// Resolve a UST1 shadows row (table 1) into the box-shadow layer list,
/// mirroring `v2ShadowLayerSplit` + `normalizeShadowLayers`.
///
/// Split rules: target 1 (`box`) uses every layer; target 2 (`text`) carries
/// no box layers; target 3 (`combined`) takes the first `boxLayers` entries as
/// box layers and the next `textLayers` entries as text layers. Text-shadow
/// layers are glyph paint metadata outside this item slice, so any row that
/// carries text layers (target 2, or target 3) fails closed as unsupported
/// feature 2; an unknown target or inconsistent `combined` counts is a
/// protocol error.
pub fn resolve_ust1_shadow(row: &ShadowsRow) -> Result<Vec<ResolvedShadowLayer>, RowResolveError> {
    let (box_count, text_count) = match row.target {
        1 => (row.layers.len(), 0usize),
        2 => (0usize, row.layers.len()),
        3 => {
            let box_count = row.box_layers as usize;
            let text_count = row.text_layers as usize;
            if box_count == 0
                || text_count == 0
                || (box_count as u64) + (text_count as u64) != row.layers.len() as u64
            {
                return Err(RowResolveError::Protocol("shadow-row-invalid"));
            }
            (box_count, text_count)
        }
        _ => return Err(RowResolveError::Protocol("shadow-row-invalid")),
    };
    if text_count > 0 {
        return Err(RowResolveError::Unsupported);
    }
    let mut out = Vec::with_capacity(box_count);
    for layer in &row.layers[..box_count] {
        let blur = (layer.blur as f64).max(0.0);
        out.push(ResolvedShadowLayer {
            x: layer.offset_x as f64,
            y: layer.offset_y as f64,
            blur,
            spread: layer.spread as f64,
            color: shadow_color(layer.color),
            inset: layer.inset,
        });
    }
    Ok(out)
}

/// Resolve a UST1 backgroundLayers row (table 6) into its gradient layer list
/// in CSS layer order (index 0 = topmost, painted last), mirroring
/// `legacyBackgroundLayersFromV2Row` + `normalizeLayerGradient`.
///
/// Only kind 2 (`gradient`) layers whose `gradientRef` resolves to a supported
/// non-repeating linear / default-radial gradient are in slice; stop offsets
/// follow the layer semantics of [`resolve_ust1_layer_gradient`] (px length
/// stops scale against `rect`, the element layout rect). Image/url layers
/// (need the host resource map + texture pages), color/text layer kinds (not
/// decoded by the JS v2 row decoder) and repeating / conic / non-default
/// radial gradients fail closed as unsupported feature 7. A gradient ref that
/// points outside the gradients table is a protocol error; an empty layer list
/// resolves to `None` (no layers path).
pub fn resolve_ust1_background_layers(
    row: &BackgroundLayersRow,
    gradients: &[GradientRow],
    rect: &[f64; 4],
) -> Result<Option<Vec<NormalizedGradient>>, RowResolveError> {
    if row.layers.is_empty() {
        return Ok(None);
    }
    let mut out = Vec::with_capacity(row.layers.len());
    for layer in &row.layers {
        match layer.kind {
            2 => {
                let id = layer.gradient_ref;
                if id == 0 {
                    return Err(RowResolveError::Unsupported);
                }
                let index = (id - 1) as usize;
                let Some(gradient_row) = gradients.get(index) else {
                    return Err(RowResolveError::Protocol("background-layers-ref-out-of-range"));
                };
                match resolve_ust1_layer_gradient(gradient_row, rect) {
                    Ok(gradient) if !gradient.repeating => out.push(gradient),
                    Ok(_) => return Err(RowResolveError::Unsupported),
                    Err(RowResolveError::Unsupported) => return Err(RowResolveError::Unsupported),
                    Err(RowResolveError::Protocol(msg)) => return Err(RowResolveError::Protocol(msg)),
                }
            }
            1 | 3 | 4 => return Err(RowResolveError::Unsupported),
            _ => return Err(RowResolveError::Unsupported),
        }
    }
    Ok(Some(out))
}

/// Concrete resolved clip geometry (absolute layout px), the input contract of
/// `normalizeResolvedClipShape` / `ClipShapeTableBuilder.addShape`.
#[derive(Debug, Clone, PartialEq)]
pub enum ResolvedClipShape {
    Polygon {
        even_odd: bool,
        points: Vec<[f64; 2]>,
    },
    Inset {
        rect: [f64; 4],
        horizontal: [f64; 4],
        vertical: [f64; 4],
    },
    Circle {
        center: [f64; 2],
        radius: f64,
    },
    Ellipse {
        center: [f64; 2],
        radius_x: f64,
        radius_y: f64,
    },
}

/// `emptyClipShape()` from `src/air-render/batch.mjs`: a zero-radius circle at
/// the sentinel far-off center (paints no area).
pub fn empty_clip_shape() -> ResolvedClipShape {
    ResolvedClipShape::Circle {
        center: EMPTY_CLIP_CENTER,
        radius: 0.0,
    }
}

const EMPTY_CLIP_CENTER: [f64; 2] = [-1e9, -1e9];
const CLIP_KIND_POLYGON: u32 = 1;
const CLIP_KIND_INSET: u32 = 2;
const CLIP_KIND_CIRCLE: u32 = 3;
const CLIP_KIND_ELLIPSE: u32 = 4;
const MAX_CLIP_POLYGON_POINTS: usize = 4096;
const DEFAULT_CLIP_POLYGON_CAPACITY: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq)]
enum ClipLen {
    Px(f64),
    Percent(f64),
    Linear { pct: f64, px: f64 },
}

fn clip_len(unit: u32, value: f32, px_term: f32) -> Result<ClipLen, RowResolveError> {
    let value = value as f64;
    let px_term = px_term as f64;
    match unit {
        1 => Ok(ClipLen::Px(value)),
        2 => Ok(ClipLen::Percent(value)),
        8 => Ok(ClipLen::Linear {
            pct: value,
            px: px_term,
        }),
        // unset(0) has no concrete geometry; em/rem/vw/vh/autoKeyword/ch
        // (3..=7, 9) need font metrics/viewport context this slice does not
        // carry, so both fail closed as unsupported feature 4.
        0 | 3 | 4 | 5 | 6 | 7 | 9 => Err(RowResolveError::Unsupported),
        _ => Err(RowResolveError::Protocol("clip-shape-invalid")),
    }
}

fn clip_len_group(len: &Length) -> Result<ClipLen, RowResolveError> {
    clip_len(len.unit, len.value, len.px_term)
}

fn resolve_clip_len_px(len: &ClipLen, axis_base: f64) -> Result<f64, RowResolveError> {
    let v = match *len {
        ClipLen::Px(v) => v,
        ClipLen::Percent(p) => p * axis_base / 100.0,
        ClipLen::Linear { pct, px } => pct * axis_base / 100.0 + px,
    };
    if v.is_finite() {
        Ok(v)
    } else {
        Err(RowResolveError::Protocol("clip-shape-invalid"))
    }
}

/// JS `v2ClipLengthToken` turns a linear length with a non-zero px term into a
/// `calc()` token, and a percent-only linear length into `%`; both take the
/// circle-radius diagonal percentage base.
fn clip_len_uses_diagonal(len: &ClipLen) -> bool {
    match *len {
        ClipLen::Percent(_) => true,
        ClipLen::Linear { pct, px } => px == 0.0 || pct != 0.0,
        ClipLen::Px(_) => false,
    }
}

fn clean_zero(v: f64) -> f64 {
    if v == 0.0 {
        0.0
    } else {
        v
    }
}

fn axis_keyword_position(
    keyword: u32,
    base: f64,
    is_x: bool,
) -> Result<f64, RowResolveError> {
    match keyword {
        1 => {
            if is_x {
                Ok(0.0)
            } else {
                Err(RowResolveError::Unsupported)
            }
        }
        2 => {
            if is_x {
                Ok(base)
            } else {
                Err(RowResolveError::Unsupported)
            }
        }
        3 => {
            if is_x {
                Err(RowResolveError::Unsupported)
            } else {
                Ok(0.0)
            }
        }
        4 => {
            if is_x {
                Err(RowResolveError::Unsupported)
            } else {
                Ok(base)
            }
        }
        5 => Ok(base * 0.5),
        _ => Err(RowResolveError::Protocol("clip-shape-invalid")),
    }
}

fn clip_position_px(axis: &Axis, base: f64, is_x: bool) -> Result<f64, RowResolveError> {
    match axis.kind {
        0 => Err(RowResolveError::Unsupported),
        1 => axis_keyword_position(axis.keyword, base, is_x),
        2 => {
            let len = clip_len(axis.unit, axis.value, axis.px_term)?;
            resolve_clip_len_px(&len, base)
        }
        3 => {
            let len = clip_len(axis.unit, axis.value, axis.px_term)?;
            let off = resolve_clip_len_px(&len, base)?;
            match axis.keyword {
                1 => {
                    if is_x {
                        Ok(off)
                    } else {
                        Err(RowResolveError::Unsupported)
                    }
                }
                2 => {
                    if is_x {
                        Ok(base - off)
                    } else {
                        Err(RowResolveError::Unsupported)
                    }
                }
                3 => {
                    if is_x {
                        Err(RowResolveError::Unsupported)
                    } else {
                        Ok(off)
                    }
                }
                4 => {
                    if is_x {
                        Err(RowResolveError::Unsupported)
                    } else {
                        Ok(base - off)
                    }
                }
                _ => Err(RowResolveError::Protocol("clip-shape-invalid")),
            }
        }
        _ => Err(RowResolveError::Protocol("clip-shape-invalid")),
    }
}

fn corner_distances(cx: f64, cy: f64, w: f64, h: f64) -> [f64; 4] {
    [
        cx.hypot(cy),
        (w - cx).hypot(cy),
        cx.hypot(h - cy),
        (w - cx).hypot(h - cy),
    ]
}

fn min_max4(values: [f64; 4], farthest: bool) -> f64 {
    if farthest {
        values.iter().copied().fold(f64::NEG_INFINITY, f64::max)
    } else {
        values.iter().copied().fold(f64::INFINITY, f64::min)
    }
}

/// `clipSideDistancePx` for a radius keyword (`1` closest-side, `2`
/// farthest-side, `3` closest-corner, `4` farthest-corner). `is_x` is
/// `Some(true/false)` for per-axis ellipse keywords and `None` for circle
/// side keywords (measured against all four edges).
fn clip_side_distance(
    keyword: u32,
    cx: f64,
    cy: f64,
    w: f64,
    h: f64,
    is_x: Option<bool>,
) -> Result<f64, RowResolveError> {
    match keyword {
        1 | 2 => {
            let farthest = keyword == 2;
            let pick = |values: &[f64]| {
                if farthest {
                    values.iter().copied().fold(f64::NEG_INFINITY, f64::max)
                } else {
                    values.iter().copied().fold(f64::INFINITY, f64::min)
                }
            };
            match is_x {
                None => Ok(pick(&[cx, w - cx, cy, h - cy])),
                Some(true) => Ok(pick(&[cx, w - cx])),
                Some(false) => Ok(pick(&[cy, h - cy])),
            }
        }
        3 => Ok(min_max4(corner_distances(cx, cy, w, h), false)),
        4 => Ok(min_max4(corner_distances(cx, cy, w, h), true)),
        _ => Err(RowResolveError::Protocol("clip-shape-invalid")),
    }
}

fn circle_radius_px(
    axis: &Axis,
    cx: f64,
    cy: f64,
    w: f64,
    h: f64,
) -> Result<f64, RowResolveError> {
    match axis.kind {
        1 => {
            let len = clip_len(axis.unit, axis.value, axis.px_term)?;
            let base = if clip_len_uses_diagonal(&len) {
                (w * w + h * h).sqrt() / std::f64::consts::SQRT_2
            } else {
                w
            };
            let px = resolve_clip_len_px(&len, base)?;
            Ok(px.max(0.0))
        }
        2 => {
            let v = clip_side_distance(axis.keyword, cx, cy, w, h, None)?;
            Ok(v.max(0.0))
        }
        _ => Err(RowResolveError::Unsupported),
    }
}

fn ellipse_radius_px(
    axis: &Axis,
    cx: f64,
    cy: f64,
    w: f64,
    h: f64,
    is_x: bool,
) -> Result<f64, RowResolveError> {
    match axis.kind {
        1 => {
            let len = clip_len(axis.unit, axis.value, axis.px_term)?;
            let base = if is_x { w } else { h };
            let px = resolve_clip_len_px(&len, base)?;
            Ok(px.max(0.0))
        }
        2 => {
            let v = clip_side_distance(axis.keyword, cx, cy, w, h, Some(is_x))?;
            if v < 0.0 || !v.is_finite() {
                return Err(RowResolveError::Protocol("clip-shape-invalid"));
            }
            Ok(v)
        }
        _ => Err(RowResolveError::Unsupported),
    }
}

fn round_clip_radii(
    horizontal: &mut [f64; 4],
    vertical: &mut [f64; 4],
    inner_w: f64,
    inner_h: f64,
) {
    let edge_checks = [
        (horizontal[0] + horizontal[1], inner_w),
        (horizontal[3] + horizontal[2], inner_w),
        (vertical[0] + vertical[3], inner_h),
        (vertical[1] + vertical[2], inner_h),
    ];
    let mut scale = 1.0f64;
    for (sum, edge) in edge_checks {
        if sum > edge && sum > 0.0 {
            scale = scale.min(edge / sum);
        }
    }
    if scale < 1.0 {
        for v in horizontal.iter_mut() {
            *v *= scale;
        }
        for v in vertical.iter_mut() {
            *v *= scale;
        }
    }
}

/// Resolve a UST1 clipShapes row (table 3) against its stored reference box
/// into concrete absolute-px clip geometry, mirroring
/// `clipPathFromV2Row` + `resolveClipPath` + `convertResolved*` +
/// `normalizeResolvedClipShape`.
///
/// Supported kinds: polygon(1), inset(2), circle(3), ellipse(4). `rect`(5) /
/// `xywh`(6) are not representable in the JS v2 clip row decoder and fail
/// closed as unsupported feature 4. Length units px(1), percent(2) and
/// linear(8) are resolved against the stored reference box; em/rem/vw/vh/
/// autoKeyword/ch fail closed as unsupported feature 4.
pub fn resolve_ust1_clip_shape(row: &ClipShapeRow) -> Result<ResolvedClipShape, RowResolveError> {
    let x = row.ref_box_x as f64;
    let y = row.ref_box_y as f64;
    let w = row.ref_box_w as f64;
    let h = row.ref_box_h as f64;
    if !(x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite()) || !(w > 0.0) || !(h > 0.0)
    {
        return Err(RowResolveError::Protocol("clip-shape-invalid"));
    }
    match row.kind {
        CLIP_KIND_POLYGON => {
            if row.points.len() < 3 || row.points.len() > MAX_CLIP_POLYGON_POINTS {
                return Err(RowResolveError::Protocol("clip-shape-invalid"));
            }
            let mut points = Vec::with_capacity(row.points.len());
            for point in &row.points {
                let px = resolve_clip_len_px(&clip_len_group(&point.x)?, w)?;
                let py = resolve_clip_len_px(&clip_len_group(&point.y)?, h)?;
                let ax = x + px;
                let ay = y + py;
                if !ax.is_finite() || !ay.is_finite() {
                    return Err(RowResolveError::Protocol("clip-shape-invalid"));
                }
                points.push([clean_zero(ax), clean_zero(ay)]);
            }
            Ok(ResolvedClipShape::Polygon {
                even_odd: row.fill_rule == 2,
                points,
            })
        }
        CLIP_KIND_INSET => {
            let top = resolve_clip_len_px(&clip_len_group(&row.inset_top)?, h)?;
            let right = resolve_clip_len_px(&clip_len_group(&row.inset_right)?, w)?;
            let bottom = resolve_clip_len_px(&clip_len_group(&row.inset_bottom)?, h)?;
            let left = resolve_clip_len_px(&clip_len_group(&row.inset_left)?, w)?;
            let mut horizontal = [0.0f64; 4];
            let mut vertical = [0.0f64; 4];
            if row.round_horizontal.len() == 4 {
                for (i, len) in row.round_horizontal.iter().enumerate() {
                    let px = resolve_clip_len_px(&clip_len_group(len)?, w)?;
                    horizontal[i] = px.max(0.0);
                }
                if row.round_vertical.len() == 4 {
                    for (i, len) in row.round_vertical.iter().enumerate() {
                        let px = resolve_clip_len_px(&clip_len_group(len)?, h)?;
                        vertical[i] = px.max(0.0);
                    }
                } else {
                    for (i, len) in row.round_horizontal.iter().enumerate() {
                        let px = resolve_clip_len_px(&clip_len_group(len)?, h)?;
                        vertical[i] = px.max(0.0);
                    }
                }
                let inner_w = (w - left - right).max(0.0);
                let inner_h = (h - top - bottom).max(0.0);
                round_clip_radii(&mut horizontal, &mut vertical, inner_w, inner_h);
            }
            let rect = [x + left, y + top, w - left - right, h - top - bottom];
            if !rect.iter().all(|v| v.is_finite()) {
                return Err(RowResolveError::Protocol("clip-shape-invalid"));
            }
            if rect[2] < 0.0 || rect[3] < 0.0 {
                return Ok(empty_clip_shape());
            }
            round_clip_radii(&mut horizontal, &mut vertical, rect[2], rect[3]);
            Ok(ResolvedClipShape::Inset {
                rect: [
                    clean_zero(rect[0]),
                    clean_zero(rect[1]),
                    clean_zero(rect[2]),
                    clean_zero(rect[3]),
                ],
                horizontal: horizontal.map(clean_zero),
                vertical: vertical.map(clean_zero),
            })
        }
        CLIP_KIND_CIRCLE => {
            let cx = clip_position_px(&row.position_x, w, true)?;
            let cy = clip_position_px(&row.position_y, h, false)?;
            let radius = circle_radius_px(&row.radius, cx, cy, w, h)?;
            if radius == 0.0 {
                return Ok(empty_clip_shape());
            }
            let center = [clean_zero(x + cx), clean_zero(y + cy)];
            if !center.iter().all(|v| v.is_finite()) {
                return Err(RowResolveError::Protocol("clip-shape-invalid"));
            }
            Ok(ResolvedClipShape::Circle { center, radius })
        }
        CLIP_KIND_ELLIPSE => {
            let cx = clip_position_px(&row.position_x, w, true)?;
            let cy = clip_position_px(&row.position_y, h, false)?;
            let radius_x = ellipse_radius_px(&row.radius_x, cx, cy, w, h, true)?;
            let radius_y = ellipse_radius_px(&row.radius_y, cx, cy, w, h, false)?;
            if radius_x == 0.0 || radius_y == 0.0 {
                return Ok(empty_clip_shape());
            }
            let center = [clean_zero(x + cx), clean_zero(y + cy)];
            if !center.iter().all(|v| v.is_finite()) {
                return Err(RowResolveError::Protocol("clip-shape-invalid"));
            }
            Ok(ResolvedClipShape::Ellipse {
                center,
                radius_x,
                radius_y,
            })
        }
        _ => Err(RowResolveError::Unsupported),
    }
}

/// `clipTableWidthTexelsForMaxPoints` from `src/air-render/shaders.mjs`:
/// `1 + 2 * capacity` with `capacity` the smallest power-of-two bucket
/// >= max(maxPoints, 64).
pub fn clip_table_width_texels(max_points: usize) -> u32 {
    let mut capacity = DEFAULT_CLIP_POLYGON_CAPACITY;
    while capacity < max_points {
        capacity *= 2;
    }
    (1 + 2 * capacity) as u32
}

/// Clip table payload matching `ClipShapeTableBuilder`: `width * height * 4`
/// f32 texels, one row per interned shape slot.
#[derive(Debug, Clone, PartialEq)]
pub struct ClipTable {
    pub data: Vec<f32>,
    pub width: u32,
    pub height: u32,
}

/// Deterministic clip-shape interner mirroring `ClipShapeTableBuilder`:
/// shapes are deduplicated by normalized geometry in first-use order, and the
/// row width is the dynamic polygon-capacity bucket for the largest interned
/// polygon (minimum 64 points -> 129 texels).
#[derive(Debug, Default)]
pub struct ClipTableBuilder {
    shapes: Vec<ResolvedClipShape>,
}

impl ClipTableBuilder {
    pub fn new() -> Self {
        ClipTableBuilder { shapes: Vec::new() }
    }

    pub fn shape_count(&self) -> usize {
        self.shapes.len()
    }

    pub fn add_shape(&mut self, shape: ResolvedClipShape) -> u32 {
        if let Some(pos) = self.shapes.iter().position(|s| *s == shape) {
            return pos as u32;
        }
        let slot = self.shapes.len() as u32;
        self.shapes.push(shape);
        slot
    }

    pub fn build(&self) -> Option<ClipTable> {
        if self.shapes.is_empty() {
            return None;
        }
        let mut max_points = 0usize;
        for shape in &self.shapes {
            if let ResolvedClipShape::Polygon { points, .. } = shape {
                max_points = max_points.max(points.len());
            }
        }
        let width = clip_table_width_texels(max_points) as usize;
        let height = self.shapes.len();
        let row_floats = width * 4;
        let mut data = vec![0.0f32; row_floats * height];
        for (slot, shape) in self.shapes.iter().enumerate() {
            let row = &mut data[slot * row_floats..(slot + 1) * row_floats];
            match shape {
                ResolvedClipShape::Polygon { even_odd, points } => {
                    row[0] = 1.0;
                    row[1] = if *even_odd { 1.0 } else { 0.0 };
                    row[2] = points.len() as f32;
                    row[3] = 0.0;
                    for (i, point) in points.iter().enumerate() {
                        let base = (1 + i * 2) * 4;
                        row[base] = point[0] as f32;
                        row[base + 1] = point[1] as f32;
                    }
                }
                ResolvedClipShape::Inset {
                    rect,
                    horizontal,
                    vertical,
                } => {
                    row[0] = 2.0;
                    for i in 0..4 {
                        row[4 + i] = rect[i] as f32;
                        row[8 + i] = horizontal[i] as f32;
                        row[12 + i] = vertical[i] as f32;
                    }
                }
                ResolvedClipShape::Circle { center, radius } => {
                    row[0] = 3.0;
                    row[4] = center[0] as f32;
                    row[5] = center[1] as f32;
                    row[6] = *radius as f32;
                    row[7] = 0.0;
                }
                ResolvedClipShape::Ellipse {
                    center,
                    radius_x,
                    radius_y,
                } => {
                    row[0] = 4.0;
                    row[4] = center[0] as f32;
                    row[5] = center[1] as f32;
                    row[6] = *radius_x as f32;
                    row[7] = *radius_y as f32;
                }
            }
        }
        Some(ClipTable {
            data,
            width: width as u32,
            height: height as u32,
        })
    }
}

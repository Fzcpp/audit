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
//! - shadow targets (table 1, word 109) -> resolved box-shadow layer lists
//!   plus text-shadow layers mirroring `v2ShadowLayerSplit` +
//!   `normalizeShadowLayers` / `normalizeTextShadowLayers` (target 1 box,
//!   target 2 text, target 3 combined),
//! - backgroundLayers (table 6, word 114) -> multi-layer gradient lists
//!   mirroring `legacyBackgroundLayersFromV2Row` + `normalizeLayerGradient`
//!   + `emitPreparedGradientLayer` (non-repeating and repeating single-item
//!   branches; conic / image / color / text layers and tiled / clipped
//!   repeating layers fail closed with explicit codes 19..23),
//! - filters / backdropFilters (tables 4/5, words 112/113) -> composite item
//!   payloads for blur + exact-identity chains (url 16, drop-shadow 17 and
//!   non-identity color-matrix/opacity steps 18 fail closed),
//! - textExtras (table 9, word 117) -> style-level glyph text stroke / fill
//!   fallback.
//!
//! gridTracks, animations, tableStyles and images stay fail-closed through
//! the existing `FEATURE_*` codes in `plan.rs`.
//!
//! Canonical UST1 streams (header flag bit0 set) are rejected: canonical
//! ordering renumbers rows and would break the StyleRecord v2 ref-word
//! alignment (`words 108..119` = 1-based row ids in insertion order).

use audit_ust1::{
    Axis, BackgroundLayersRow, ClipShapeRow, FilterRow, FilterStep, GradientRow, Length, ShadowsRow,
    TextExtrasRow, TransformRow as UstTransformRow, Ust1Error,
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
    /// Valid row whose specific sub-family is outside the slice; carries the
    /// explicit `FEATURE_*` code to report.
    UnsupportedCode(u32),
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
fn gradient_header(row: &GradientRow, for_layers: bool) -> Result<GradientHeader, RowResolveError> {
    let (base_kind, repeating) = match row.kind {
        1 => (1u32, false),
        2 => (2u32, false),
        3 | 6 => {
            return Err(if for_layers {
                RowResolveError::UnsupportedCode(crate::FEATURE_BG_LAYER_CONIC)
            } else {
                RowResolveError::Unsupported
            })
        }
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
/// linear(1)/radial(2) and their repeating variants(4/5); conic(3/6) fails
/// closed as unsupported. Radial geometry maps center (unset/px/percent),
/// shape (unset/circle/ellipse) and size kind (unset/farthest-corner,
/// closest/farthest side/corner, or explicit px/percent sizes) into the
/// normalized descriptor so `radial_geometry_of` resolves it against the box
/// at emission; other center/size units fail closed as unsupported. Angle
/// accepts deg or unset (defaults to 180); other angle units fail closed as
/// unsupported.
/// Stop offsets: percent(2) -> value/100, unset(0) and non-percent length
/// units (1,3..=7,9) -> omitted position (JS `readStopOffset` yields null),
/// linear(8) -> unsupported. The backgroundLayers path instead resolves length
/// stops through [`resolve_ust1_layer_gradient`].
pub fn resolve_ust1_gradient(row: &GradientRow) -> Result<NormalizedGradient, RowResolveError> {
    let header = gradient_header(row, false)?;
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
        descriptor: if header.base_kind == 2 {
            Some(radial_descriptor_from_row(row)?)
        } else {
            None
        },
        radius: None,
        rx: None,
        ry: None,
        center_x: None,
        center_y: None,
        repeating: header.repeating,
    })
}

/// Rebuild the JS radial descriptor (`v2RadialDescriptorFromRow`) from a
/// gradients row: center, ending shape and size kind map to the CSS
/// `<ending-shape> <size> at <position>` grammar so `radial_geometry_of`
/// resolves percentages and lengths against the reference box at emission.
/// Center accepts unset(0)/px(1)/percent(2); shape accepts unset(0)/circle(1)/
/// ellipse(2); size kind accepts unset(0)/farthest-corner(4) and
/// closest-side(1)/farthest-side(2)/closest-corner(3)/explicit(5);
/// explicit px/percent `size_x`/`size_y` win even when the size kind is unset
/// or farthest-corner. Other units or size kinds fail closed as unsupported.
pub(crate) fn radial_descriptor_from_row(row: &GradientRow) -> Result<String, RowResolveError> {
    let center_axis = |axis: &Length| -> Result<String, RowResolveError> {
        match axis.unit {
            0 => Ok("50%".to_string()),
            1 => Ok(format!("{}px", axis.value as f64)),
            2 => Ok(format!("{}%", axis.value as f64)),
            _ => Err(RowResolveError::Unsupported),
        }
    };
    let cx = center_axis(&row.center_x)?;
    let cy = center_axis(&row.center_y)?;
    let shape = match row.shape {
        0 => None,
        1 => Some("circle"),
        2 => Some("ellipse"),
        _ => return Err(RowResolveError::Unsupported),
    };
    let size_axis = |len: &Length| -> Result<Option<String>, RowResolveError> {
        match len.unit {
            0 => Ok(None),
            1 => Ok(Some(format!("{}px", len.value as f64))),
            2 => Ok(Some(format!("{}%", len.value as f64))),
            _ => Err(RowResolveError::Unsupported),
        }
    };
    let explicit_size = match (size_axis(&row.size_x)?, size_axis(&row.size_y)?) {
        (Some(x), Some(y)) => Some(format!("{} {}", x, y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    };
    let size = match row.size_kind {
        0 | 4 => explicit_size,
        1 => Some("closest-side".to_string()),
        2 => Some("farthest-side".to_string()),
        3 => Some("closest-corner".to_string()),
        5 => match explicit_size {
            Some(s) => Some(s),
            None => return Err(RowResolveError::Unsupported),
        },
        _ => return Err(RowResolveError::Unsupported),
    };
    let mut head = String::new();
    if let Some(shape) = shape {
        head.push_str(shape);
    }
    if let Some(size) = size {
        if !head.is_empty() {
            head.push(' ');
        }
        head.push_str(&size);
    }
    if head.is_empty() {
        Ok(format!("at {} {}", cx, cy))
    } else {
        Ok(format!("{} at {} {}", head, cx, cy))
    }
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

pub(crate) fn normalize_gradient_angle(angle: f64) -> f64 {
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

pub(crate) fn linear_gradient_line_length(angle_deg: f64, w: f64, h: f64) -> f64 {
    let (sin, cos) = axis_aligned_sin_cos(angle_deg);
    (w * sin).abs() + (h * cos).abs()
}

/// Mirrors `fillRepeatingStopPositions` from `src/air-runtime/render-plan.mjs`:
/// fills omitted repeating-gradient positions (first -> 0 / last -> 1 for two
/// or more stops, even interpolation between known neighbours, trailing fill),
/// forward-clamps non-decreasing and never clamps into `[0, 1]` (unlike the
/// non-repeating `resolveGradientStopOffsets`).
pub fn fill_repeating_stop_positions(positions: &[Option<f64>]) -> Vec<f64> {
    let n = positions.len();
    let mut pos: Vec<Option<f64>> = positions
        .iter()
        .map(|p| match p {
            Some(v) if v.is_finite() => Some(*v),
            _ => None,
        })
        .collect();
    if n == 0 {
        return Vec::new();
    }
    if n >= 2 {
        if pos[0].is_none() {
            pos[0] = Some(0.0);
        }
        if pos[n - 1].is_none() {
            pos[n - 1] = Some(1.0);
        }
    } else if pos[0].is_none() {
        pos[0] = Some(0.0);
    }
    let mut last: Option<f64> = None;
    for slot in pos.iter_mut() {
        if let Some(value) = *slot {
            let clamped = match last {
                Some(prev) if value < prev => prev,
                _ => value,
            };
            *slot = Some(clamped);
            last = Some(clamped);
        }
    }
    let mut i = 0usize;
    while i < n {
        if pos[i].is_some() {
            i += 1;
            continue;
        }
        let start = i as isize - 1;
        let mut end = i;
        while end < n && pos[end].is_none() {
            end += 1;
        }
        if end >= n || start < 0 {
            let fallback = if start >= 0 {
                pos[start as usize].unwrap_or(0.0)
            } else if end < n {
                pos[end].unwrap_or(0.0)
            } else {
                0.0
            };
            for slot in pos.iter_mut().skip(i) {
                *slot = Some(fallback);
            }
            break;
        }
        let s = start as usize;
        let p0 = pos[s].unwrap_or(0.0);
        let p1 = pos[end].unwrap_or(0.0);
        let span = (end - s) as f64;
        for k in i..end {
            pos[k] = Some(p0 + ((p1 - p0) * ((k - s) as f64)) / span);
        }
        i = end;
    }
    let mut prev: Option<f64> = None;
    let mut out = Vec::with_capacity(n);
    for slot in pos {
        let mut value = match slot {
            Some(v) if v.is_finite() => v,
            _ => prev.unwrap_or(0.0),
        };
        if let Some(prev_value) = prev {
            if value < prev_value {
                value = prev_value;
            }
        }
        prev = Some(value);
        out.push(value);
    }
    out
}

fn normalize_layer_gradient(
    row: &GradientRow,
    header: &GradientHeader,
    rect: &[f64; 4],
) -> Result<(NormalizedGradient, bool), RowResolveError> {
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
        descriptor: if header.base_kind == 2 {
            Some(radial_descriptor_from_row(row)?)
        } else {
            None
        },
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
    let mut length_unresolved = false;
    for (offset, color) in raw {
        let resolved = match offset {
            LayerStopOffset::Offset(offset) => offset,
            LayerStopOffset::LengthPx(px) => match px_scale {
                Some(scale) => Some(px * scale),
                None => {
                    length_unresolved = true;
                    None
                }
            },
        };
        entries.push((resolved, color));
    }
    if header.repeating {
        let positions: Vec<Option<f64>> = entries.iter().map(|e| e.0).collect();
        let filled = fill_repeating_stop_positions(&positions);
        gradient.stops = filled
            .into_iter()
            .enumerate()
            .map(|(i, offset)| crate::gradient::GradientStop {
                offset,
                color: entries[i].1,
            })
            .collect();
    } else {
        gradient.stops = resolve_gradient_stop_offsets(&entries);
    }
    Ok((gradient, length_unresolved))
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
/// positions. Repeating rows fill positions through
/// [`fill_repeating_stop_positions`].
pub fn resolve_ust1_layer_gradient(
    row: &GradientRow,
    rect: &[f64; 4],
) -> Result<NormalizedGradient, RowResolveError> {
    let header = gradient_header(row, true)?;
    let (gradient, _length_unresolved) = normalize_layer_gradient(row, &header, rect)?;
    Ok(gradient)
}

fn axis_aligned_gradient_axis(angle_deg: f64) -> bool {
    let normalized = normalize_gradient_angle(angle_deg);
    normalized <= 1e-6
        || (normalized - 90.0).abs() <= 1e-6
        || (normalized - 180.0).abs() <= 1e-6
        || (normalized - 270.0).abs() <= 1e-6
}

fn repeating_epsilon() -> f64 {
    1e-9
}

/// One backgroundLayers gradient layer emission plan: the normalized gradient
/// (stops/angle/kind), the item `flags` (`INSTANCE_FLAG_GRADIENT_REPEAT` for
/// repeating layers) and an optional radial geometry override (scaled radial
/// repeating layers scale `rx`/`ry` by the cycle period).
#[derive(Debug, Clone, PartialEq)]
pub struct BackgroundGradientLayer {
    pub gradient: NormalizedGradient,
    pub flags: u32,
    pub geometry: Option<[f64; 4]>,
}

fn background_gradient_layer_from_row(
    row: &GradientRow,
    rect: &[f64; 4],
    rounded_corners: bool,
) -> Result<BackgroundGradientLayer, RowResolveError> {
    let header = gradient_header(row, true)?;
    let (gradient, length_unresolved) = normalize_layer_gradient(row, &header, rect)?;
    if !gradient.repeating {
        return Ok(BackgroundGradientLayer {
            gradient,
            flags: 0,
            geometry: None,
        });
    }
    let eps = repeating_epsilon();
    let repeat_flag = crate::INSTANCE_FLAG_GRADIENT_REPEAT;
    let fallback = |g: NormalizedGradient| BackgroundGradientLayer {
        gradient: g,
        flags: repeat_flag,
        geometry: None,
    };
    if length_unresolved {
        return Ok(fallback(gradient));
    }
    let p_first = gradient.stops.first().map(|s| s.offset).unwrap_or(0.0);
    let p_last = gradient.stops.last().map(|s| s.offset).unwrap_or(0.0);
    let period = p_last - p_first;
    if !(period > 0.0) {
        // JS `fallback('zero-period')`: one repeat-flag item with the stop list.
        return Ok(fallback(gradient));
    }
    if p_first >= -eps && p_last <= 1.0 + eps && period >= 1.0 - eps {
        // `inBoxOrdered`: one repeating item covering the whole line.
        if p_last == 1.0 && p_first == 0.0 {
            return Ok(fallback(gradient));
        }
        let clamped: Vec<crate::gradient::GradientStop> = gradient
            .stops
            .iter()
            .map(|s| crate::gradient::GradientStop {
                offset: s.offset.min(1.0).max(0.0),
                color: s.color,
            })
            .collect();
        let mut g = gradient;
        g.stops = clamped;
        return Ok(fallback(g));
    }
    if period >= 1.0 - eps {
        // `sliceCycleWindow` clipped ramp: outside the slice.
        return Err(RowResolveError::UnsupportedCode(
            crate::FEATURE_BG_LAYER_REPEATING_CLIPPED,
        ));
    }
    if gradient.kind == GradientKind::Radial {
        // Radial repeating: cycle-relative stops + scaled geometry
        // (`emitPreparedGradientLayer` radial branch, phased or not).
        let scaled_stops: Vec<crate::gradient::GradientStop> = gradient
            .stops
            .iter()
            .map(|stop| {
                let mut offset = (stop.offset - p_first) / period;
                if (offset - 1.0).abs() <= 1e-9 {
                    offset = 1.0;
                }
                if offset.abs() <= 1e-9 {
                    offset = 0.0;
                }
                crate::gradient::GradientStop {
                    offset: offset.min(1.0).max(0.0),
                    color: stop.color,
                }
            })
            .collect();
        let geom = radial_geometry_of(&gradient, rect);
        let scaled_geometry = [
            (geom[0] * period).max(0.0001),
            (geom[1] * period).max(0.0001),
            geom[2],
            geom[3],
        ];
        let mut g = gradient;
        g.stops = scaled_stops;
        return Ok(BackgroundGradientLayer {
            gradient: g,
            flags: repeat_flag,
            geometry: Some(scaled_geometry),
        });
    }
    // Linear repeating, period < 1: angled gradients and rounded corners take
    // JS's single-item fallback; axis-aligned unrounded gradients tile
    // (`planRepeatingGradientTiles`), which is outside the slice.
    if !axis_aligned_gradient_axis(gradient.angle) {
        return Ok(fallback(gradient));
    }
    if rounded_corners {
        return Ok(fallback(gradient));
    }
    Err(RowResolveError::UnsupportedCode(
        crate::FEATURE_BG_LAYER_REPEATING_TILED,
    ))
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

/// Concrete resolved text-shadow layer mirroring `normalizeTextShadowLayers`:
/// blur clamped `>= 0`, color clamped 0..1 with invalid color falling back to
/// `[0, 0, 0, 1]`, layers whose alpha is `<= 0` dropped.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedTextShadowLayer {
    pub x: f64,
    pub y: f64,
    pub blur: f64,
    pub color: [f64; 4],
}

/// Split shadow row: box-shadow layers (element paint) and text-shadow layers
/// (glyph metadata). Target 1 -> box only, target 2 -> text only, target 3 ->
/// first `boxLayers` box, next `textLayers` text.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ResolvedShadowRow {
    pub box_layers: Vec<ResolvedShadowLayer>,
    pub text_layers: Vec<ResolvedTextShadowLayer>,
}

fn text_shadow_layer(layer: &audit_ust1::ShadowLayer) -> Option<ResolvedTextShadowLayer> {
    let color = shadow_text_color(layer.color);
    if !(color[3] > 0.0) {
        return None;
    }
    Some(ResolvedTextShadowLayer {
        x: layer.offset_x as f64,
        y: layer.offset_y as f64,
        blur: (layer.blur as f64).max(0.0),
        color,
    })
}

fn shadow_text_color(raw: [f32; 4]) -> [f64; 4] {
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
        [0.0, 0.0, 0.0, 1.0]
    }
}

/// Resolve a UST1 shadows row (table 1) into the box-shadow and text-shadow
/// layer lists, mirroring `v2ShadowLayerSplit` + `normalizeShadowLayers` /
/// `normalizeTextShadowLayers`.
///
/// Split rules: target 1 (`box`) uses every layer as box layers; target 2
/// (`text`) carries text layers only (box layer list empty); target 3
/// (`combined`) takes the first `boxLayers` entries as box layers and the next
/// `textLayers` entries as text layers. An unknown target or inconsistent
/// `combined` counts is a protocol error (`shadow-row-invalid`). Box layers
/// clamp blur `>= 0` and fall back to `[0, 0, 0, 0.5]` on non-finite color;
/// text layers clamp blur `>= 0`, clamp color 0..1 and drop layers with
/// alpha `<= 0` (CSS text-shadow has no spread / inset).
pub fn resolve_ust1_shadow(row: &ShadowsRow) -> Result<ResolvedShadowRow, RowResolveError> {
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
    let mut box_layers = Vec::with_capacity(box_count);
    for layer in &row.layers[..box_count] {
        let blur = (layer.blur as f64).max(0.0);
        box_layers.push(ResolvedShadowLayer {
            x: layer.offset_x as f64,
            y: layer.offset_y as f64,
            blur,
            spread: layer.spread as f64,
            color: shadow_color(layer.color),
            inset: layer.inset,
        });
    }
    let mut text_layers = Vec::with_capacity(text_count);
    for layer in &row.layers[box_count..box_count + text_count] {
        if let Some(text_layer) = text_shadow_layer(layer) {
            text_layers.push(text_layer);
        }
    }
    Ok(ResolvedShadowRow {
        box_layers,
        text_layers,
    })
}

pub const FILTER_KIND_BLUR: u32 = 1;
pub const FILTER_KIND_BRIGHTNESS: u32 = 2;
pub const FILTER_KIND_CONTRAST: u32 = 3;
pub const FILTER_KIND_GRAYSCALE: u32 = 4;
pub const FILTER_KIND_INVERT: u32 = 5;
pub const FILTER_KIND_OPACITY: u32 = 6;
pub const FILTER_KIND_SATURATE: u32 = 7;
pub const FILTER_KIND_SEPIA: u32 = 8;
pub const FILTER_KIND_HUE_ROTATE: u32 = 9;
pub const FILTER_KIND_URL: u32 = 10;
pub const FILTER_KIND_DROP_SHADOW: u32 = 11;

/// Exact identity test for the `hue-rotate` color matrix at `deg` degrees,
/// computed with the same f64 formula as JS `filterMatrixFor('hue-rotate')`
/// (`src/air-composite/filters.mjs`) and compared exactly against the identity
/// matrix + zero offset like `isIdentityFilterStep`.
fn hue_rotate_is_identity(deg: f64) -> bool {
    const LUMA_R: f64 = 0.2126;
    const LUMA_G: f64 = 0.7152;
    const LUMA_B: f64 = 0.0722;
    let rad = (deg * std::f64::consts::PI) / 180.0;
    let cos = rad.cos();
    let sin = rad.sin();
    let matrix = [
        LUMA_R + cos * (1.0 - LUMA_R) - sin * LUMA_R,
        LUMA_G - cos * LUMA_G - sin * LUMA_G,
        LUMA_B - cos * LUMA_B + sin * (1.0 - LUMA_B),
        LUMA_R - cos * LUMA_R + sin * 0.143,
        LUMA_G + cos * (1.0 - LUMA_G) + sin * 0.140,
        LUMA_B - cos * LUMA_B - sin * 0.283,
        LUMA_R - cos * LUMA_R - sin * (1.0 - LUMA_R),
        LUMA_G - cos * LUMA_G + sin * LUMA_G,
        LUMA_B + cos * (1.0 - LUMA_B) + sin * LUMA_B,
    ];
    matrix == [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]
}

/// Classify one filter step against the kernel's item-row representation.
///
/// Representable: `blur` (kind 1) and color-matrix/opacity steps whose
/// `filterMatrixFor` output is the exact identity (`opacity` combiner alpha
/// 1). Everything else fails closed with an explicit feature code:
/// `url()` -> `FEATURE_FILTER_URL`, `drop-shadow()` ->
/// `FEATURE_FILTER_DROP_SHADOW`, any non-identity color-matrix/opacity step ->
/// `FEATURE_FILTER_COMPOSITE` (step matrices / filter-alpha are outside the
/// 72-float item row).
fn check_filter_step_representable(step: &FilterStep) -> Result<(), RowResolveError> {
    let v = step.value as f64;
    let composite = || Err(RowResolveError::UnsupportedCode(crate::FEATURE_FILTER_COMPOSITE));
    match step.kind {
        FILTER_KIND_BLUR => Ok(()),
        FILTER_KIND_BRIGHTNESS => {
            if v.max(0.0) == 1.0 {
                Ok(())
            } else {
                composite()
            }
        }
        FILTER_KIND_CONTRAST => {
            let scaled = v.max(0.0);
            let offset = 0.5 - 0.5 * scaled;
            if scaled == 1.0 && offset == 0.0 {
                Ok(())
            } else {
                composite()
            }
        }
        FILTER_KIND_GRAYSCALE | FILTER_KIND_SEPIA => {
            if clamp01(v) == 0.0 {
                Ok(())
            } else {
                composite()
            }
        }
        FILTER_KIND_INVERT => {
            if clamp01(v) == 0.0 {
                Ok(())
            } else {
                composite()
            }
        }
        FILTER_KIND_OPACITY => {
            if clamp01(v) == 1.0 {
                Ok(())
            } else {
                composite()
            }
        }
        FILTER_KIND_SATURATE => {
            if v.max(0.0) == 1.0 {
                Ok(())
            } else {
                composite()
            }
        }
        FILTER_KIND_HUE_ROTATE => {
            if hue_rotate_is_identity(v) {
                Ok(())
            } else {
                composite()
            }
        }
        FILTER_KIND_URL => Err(RowResolveError::UnsupportedCode(crate::FEATURE_FILTER_URL)),
        FILTER_KIND_DROP_SHADOW => {
            Err(RowResolveError::UnsupportedCode(crate::FEATURE_FILTER_DROP_SHADOW))
        }
        _ => Err(RowResolveError::Protocol("filter-row-invalid")),
    }
}

/// Resolve a UST1 filters row (table 4, word 112) to the element filter
/// composite item payload: `Some(blurPx)` where `blurPx` is the sum of the
/// positive blur radii (JS `buildElementFilterState` `blurPxSum`, mirroring
/// `buildFilterState({ functions, blurPx })`), or `None` when JS emits no
/// filter item (no paint work: e.g. only identity steps, `blur(0)`).
///
/// Non-representable functions return `UnsupportedCode` with the explicit
/// feature codes described on [`check_filter_step_representable`]; the first
/// unsupported step in chain order decides the code.
pub fn resolve_ust1_filter(row: &FilterRow) -> Result<Option<f64>, RowResolveError> {
    let mut blur_sum = 0.0f64;
    for step in &row.steps {
        check_filter_step_representable(step)?;
        if step.kind == FILTER_KIND_BLUR {
            let value = step.value as f64;
            if value.is_finite() && value > 0.0 {
                blur_sum += value;
            }
        }
    }
    Ok(if blur_sum > 0.0 { Some(blur_sum) } else { None })
}

/// Resolve a UST1 backdropFilters row (table 5, word 113) to the backdrop
/// blur radius mirroring JS `backdropBlurFromFilterChain`: root sum of squares
/// of the positive blur radii (`sqrt(sum(v^2))`), `None` when zero / no
/// positive blur (no `BACKDROP_BLUR` item). Step representability uses the
/// same rules as [`resolve_ust1_filter`].
pub fn resolve_ust1_backdrop_filter(row: &FilterRow) -> Result<Option<f64>, RowResolveError> {
    let mut sum_squares = 0.0f64;
    for step in &row.steps {
        check_filter_step_representable(step)?;
        if step.kind == FILTER_KIND_BLUR {
            let value = step.value as f64;
            if value.is_finite() && value > 0.0 {
                sum_squares += value * value;
            }
        }
    }
    Ok(if sum_squares > 0.0 {
        Some(sum_squares.sqrt())
    } else {
        None
    })
}

// ---------------------------------------------------------------------------
// M297 S2e (Cargo feature `abi-v4`): full filter / backdrop state resolution
// ---------------------------------------------------------------------------

/// `FILTER_MAX_OPS` from `src/air-composite/filters.mjs`: the maximum number of
/// colour-matrix steps kept in `filterState.steps` (matrix functions past the
/// cap are dropped and reported through `truncated` / `unsupported`
/// `chain>8`; `opacity()` never consumes a step and folds into `alpha` even
/// past the truncation point).
pub const FILTER_MAX_OPS: usize = 8;

/// One resolved colour-matrix filter step (`steps[]` entry of the JS
/// `filterState` descriptor). Step matrices / offsets are re-derived by the
/// consumer through the shared JS `filterMatrixFor` from `(kind, value)`.
#[cfg(feature = "abi-v4")]
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedFilterStep {
    pub kind: u32,
    pub value: f64,
}

/// One resolved filter chain function in authored chain order (the JS
/// `filterState.functions[]` entry). `value` follows JS
/// `filterChainEntryToCompositeFunction`: blur carries the positive radius or
/// 0; colour-matrix / opacity functions carry the finite-widened row value
/// (`finiteOr(value, 0)`); url / drop-shadow carry 0 (their geometry rides
/// `resource_id` / `offset_x` / `offset_y` / `blur` / `color`).
#[cfg(feature = "abi-v4")]
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedFilterFunction {
    pub kind: u32,
    pub value: f64,
    pub offset_x: f64,
    pub offset_y: f64,
    pub blur: f64,
    pub color: [f64; 4],
    pub resource_id: u32,
}

/// Full resolved element filter state mirroring JS `buildElementFilterState`
/// (`src/air-runtime/render-plan.mjs`) over the `FilterRow` shape produced by
/// `v2FilterChainFromRow` + `filterChainEntryToCompositeFunction` +
/// `buildFilterState`. `emits_item` is the `state !== null` predicate: the
/// element emits one LAYER_QUAD filter item exactly when it is true.
#[cfg(feature = "abi-v4")]
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedFilterState {
    /// Kept colour-matrix steps (`<= FILTER_MAX_OPS`, chain order).
    pub steps: Vec<ResolvedFilterStep>,
    /// All chain functions in order (blur / colour / opacity / url /
    /// drop-shadow, duplicates preserved).
    pub functions: Vec<ResolvedFilterFunction>,
    /// Sum of positive blur radii (`blurPx`).
    pub blur_px: f64,
    /// Product of `clamp01(value)` over every `opacity()` function in chain
    /// order (`filterAlpha` / `alpha`).
    pub alpha: f64,
    /// More than `FILTER_MAX_OPS` colour-matrix functions (`chain>8`).
    pub truncated: bool,
    /// `unsupported` list is empty (no drop-shadow, url or `chain>8`).
    pub supported: bool,
    /// `steps.length > 0` (`hasColorOps`).
    pub has_color_ops: bool,
    /// `blurPx > 0` or any blur / drop-shadow function in the chain.
    pub needs_offscreen_pass: bool,
    pub has_drop_shadow: bool,
    pub has_url: bool,
    /// Steps non-empty and not every step an exact identity matrix.
    pub has_steps_work: bool,
    /// `alpha != 1.0`.
    pub has_alpha_work: bool,
    /// `blur_px > 0`.
    pub has_blur_work: bool,
    /// `state !== null` (paint work exists; element emits a filter item).
    pub emits_item: bool,
}

#[cfg(feature = "abi-v4")]
fn filter_finite_or_zero(value: f32) -> f64 {
    let v = value as f64;
    if v.is_finite() {
        v
    } else {
        0.0
    }
}

#[cfg(feature = "abi-v4")]
fn is_color_matrix_kind(kind: u32) -> bool {
    matches!(
        kind,
        FILTER_KIND_BRIGHTNESS
            | FILTER_KIND_CONTRAST
            | FILTER_KIND_GRAYSCALE
            | FILTER_KIND_INVERT
            | FILTER_KIND_SATURATE
            | FILTER_KIND_SEPIA
            | FILTER_KIND_HUE_ROTATE
    )
}

/// Per-step 3x3 colour matrix + 3-element offset for one colour-matrix filter
/// step, computed with the same f64 formulas as JS `filterMatrixFor`
/// (`src/air-composite/filters.mjs`). `None` for non-colour kinds (blur /
/// opacity / url / drop-shadow / unknown).
#[cfg(feature = "abi-v4")]
pub fn filter_step_matrix(kind: u32, value: f64) -> Option<([f64; 9], [f64; 3])> {
    const LUMA_R: f64 = 0.2126;
    const LUMA_G: f64 = 0.7152;
    const LUMA_B: f64 = 0.0722;
    let matrix: [f64; 9];
    let mut offset = [0.0f64; 3];
    match kind {
        FILTER_KIND_BRIGHTNESS => {
            let v = value.max(0.0);
            matrix = [v, 0.0, 0.0, 0.0, v, 0.0, 0.0, 0.0, v];
        }
        FILTER_KIND_CONTRAST => {
            let v = value.max(0.0);
            let o = 0.5 - 0.5 * v;
            matrix = [v, 0.0, 0.0, 0.0, v, 0.0, 0.0, 0.0, v];
            offset = [o, o, o];
        }
        FILTER_KIND_GRAYSCALE => {
            let p = clamp01(value);
            let inv = 1.0 - p;
            matrix = [
                inv + LUMA_R * p,
                LUMA_G * p,
                LUMA_B * p,
                LUMA_R * p,
                inv + LUMA_G * p,
                LUMA_B * p,
                LUMA_R * p,
                LUMA_G * p,
                inv + LUMA_B * p,
            ];
        }
        FILTER_KIND_SATURATE => {
            let v = value.max(0.0);
            let inv = 1.0 - v;
            matrix = [
                inv * LUMA_R + v,
                inv * LUMA_G,
                inv * LUMA_B,
                inv * LUMA_R,
                inv * LUMA_G + v,
                inv * LUMA_B,
                inv * LUMA_R,
                inv * LUMA_G,
                inv * LUMA_B + v,
            ];
        }
        FILTER_KIND_SEPIA => {
            let p = clamp01(value);
            let inv = 1.0 - p;
            matrix = [
                inv + p * 0.393,
                p * 0.769,
                p * 0.189,
                p * 0.349,
                inv + p * 0.686,
                p * 0.168,
                p * 0.272,
                p * 0.534,
                inv + p * 0.131,
            ];
        }
        FILTER_KIND_INVERT => {
            let p = clamp01(value);
            let a = 1.0 - 2.0 * p;
            matrix = [a, 0.0, 0.0, 0.0, a, 0.0, 0.0, 0.0, a];
            offset = [p, p, p];
        }
        FILTER_KIND_HUE_ROTATE => {
            let rad = (value * std::f64::consts::PI) / 180.0;
            let cos = rad.cos();
            let sin = rad.sin();
            matrix = [
                LUMA_R + cos * (1.0 - LUMA_R) - sin * LUMA_R,
                LUMA_G - cos * LUMA_G - sin * LUMA_G,
                LUMA_B - cos * LUMA_B + sin * (1.0 - LUMA_B),
                LUMA_R - cos * LUMA_R + sin * 0.143,
                LUMA_G + cos * (1.0 - LUMA_G) + sin * 0.140,
                LUMA_B - cos * LUMA_B - sin * 0.283,
                LUMA_R - cos * LUMA_R - sin * (1.0 - LUMA_R),
                LUMA_G - cos * LUMA_G + sin * LUMA_G,
                LUMA_B + cos * (1.0 - LUMA_B) + sin * LUMA_B,
            ];
        }
        _ => return None,
    }
    Some((matrix, offset))
}

/// Exact identity classification of one colour-matrix step, computed with the
/// same f64 formulas as JS `filterMatrixFor` (`src/air-composite/filters.mjs`)
/// and compared exactly against `[1,0,0,0,1,0,0,0,1]` + `[0,0,0]` (JS
/// `isIdentityFilterStep`).
#[cfg(feature = "abi-v4")]
fn filter_step_matrix_is_identity(kind: u32, value: f64) -> bool {
    const IDENTITY: [f64; 9] = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
    match filter_step_matrix(kind, value) {
        Some((matrix, offset)) => matrix == IDENTITY && offset == [0.0, 0.0, 0.0],
        None => false,
    }
}

/// Compose an ordered filter step list into one 3x3 colour matrix + 3-element
/// offset mirroring JS `composeFilterMatrices` (`src/air-composite/filters.mjs`):
/// `nextMatrix = stepMatrix * matrix`, `nextOffset = stepMatrix * offset +
/// stepOffset` (f64 throughout). Steps whose kind carries no colour matrix
/// are skipped (the kernel step list only holds colour-matrix kinds). The
/// empty list yields the identity matrix + zero offset (JS
/// `buildFilterState` `steps.length > 0 ? compose : identity`).
#[cfg(feature = "abi-v9")]
pub fn compose_filter_matrix(steps: &[ResolvedFilterStep]) -> ([f64; 9], [f64; 3]) {
    let mut matrix: [f64; 9] = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
    let mut offset: [f64; 3] = [0.0, 0.0, 0.0];
    for step in steps {
        let Some((step_matrix, step_offset)) = filter_step_matrix(step.kind, step.value) else {
            continue;
        };
        let mut next_matrix = [0.0f64; 9];
        for r in 0..3 {
            for c in 0..3 {
                next_matrix[r * 3 + c] = step_matrix[r * 3] * matrix[c]
                    + step_matrix[r * 3 + 1] * matrix[3 + c]
                    + step_matrix[r * 3 + 2] * matrix[6 + c];
            }
        }
        let mut next_offset = [0.0f64; 3];
        for r in 0..3 {
            next_offset[r] = step_matrix[r * 3] * offset[0]
                + step_matrix[r * 3 + 1] * offset[1]
                + step_matrix[r * 3 + 2] * offset[2]
                + step_offset[r];
        }
        matrix = next_matrix;
        offset = next_offset;
    }
    (matrix, offset)
}

#[cfg(feature = "abi-v4")]
fn filter_drop_shadow_color(raw: [f32; 4]) -> Option<[f64; 4]> {
    let mut out = [0.0f64; 4];
    for (i, slot) in out.iter_mut().enumerate() {
        let v = raw[i] as f64;
        if !v.is_finite() {
            return None;
        }
        *slot = clamp01(v);
    }
    Some(out)
}

/// Resolve a UST1 filters row (table 4, word 112) to the full element filter
/// state mirroring JS `buildElementFilterState` over the v2-row chain:
///
/// - every step kind 1..11 is accepted (blur, the seven colour-matrix
///   functions, opacity, url, drop-shadow); unknown kinds fail closed with
///   `Protocol("filter-row-invalid")`;
/// - values are sanitized like JS: colour/opacity `finiteOr(value, 0)`, blur
///   radius `> 0 ? value : 0`, drop-shadow `offsetX/Y finiteOr(..., 0)` and
///   `blur = max(0, finiteOr(..., 0))`, drop-shadow color clamped `0..1`
///   (non-finite color fails closed `filter-row-invalid`);
/// - the chain must carry paint work (`filterChainHasPaintWork`: positive
///   blur, drop-shadow, non-1 `opacity()`, non-0 `hue-rotate()`, or any
///   colour-matrix function even at its identity parameter), else `Ok(None)`;
/// - `steps` keeps the first `FILTER_MAX_OPS` colour-matrix functions;
///   `truncated` records an over-budget chain; `alpha` multiplies
///   `clamp01(value)` of every `opacity()` function in chain order (past the
///   truncation point too);
/// - url and drop-shadow mark `supported = false` (yet do not by themselves
///   suppress the item: drop-shadow has paint work);
/// - `Ok(None)` when `steps` are all exact identity, `alpha == 1`,
///   `blur_px == 0` and no drop-shadow (`buildElementFilterState` null state).
#[cfg(feature = "abi-v4")]
pub fn resolve_ust1_filter_state(
    row: &FilterRow,
) -> Result<Option<ResolvedFilterState>, RowResolveError> {
    if row.steps.is_empty() {
        return Ok(None);
    }
    let mut functions: Vec<ResolvedFilterFunction> = Vec::with_capacity(row.steps.len());
    for step in &row.steps {
        let kind = step.kind;
        match kind {
            FILTER_KIND_BLUR => {
                let raw = filter_finite_or_zero(step.value);
                let value = if raw > 0.0 { raw } else { 0.0 };
                functions.push(ResolvedFilterFunction {
                    kind,
                    value,
                    offset_x: 0.0,
                    offset_y: 0.0,
                    blur: 0.0,
                    color: [0.0; 4],
                    resource_id: 0,
                });
            }
            FILTER_KIND_BRIGHTNESS
            | FILTER_KIND_CONTRAST
            | FILTER_KIND_GRAYSCALE
            | FILTER_KIND_INVERT
            | FILTER_KIND_OPACITY
            | FILTER_KIND_SATURATE
            | FILTER_KIND_SEPIA
            | FILTER_KIND_HUE_ROTATE => {
                let value = filter_finite_or_zero(step.value);
                functions.push(ResolvedFilterFunction {
                    kind,
                    value,
                    offset_x: 0.0,
                    offset_y: 0.0,
                    blur: 0.0,
                    color: [0.0; 4],
                    resource_id: 0,
                });
            }
            FILTER_KIND_URL => {
                functions.push(ResolvedFilterFunction {
                    kind,
                    value: 0.0,
                    offset_x: 0.0,
                    offset_y: 0.0,
                    blur: 0.0,
                    color: [0.0; 4],
                    resource_id: step.resource_id,
                });
            }
            FILTER_KIND_DROP_SHADOW => {
                let Some(color) = filter_drop_shadow_color(step.color) else {
                    return Err(RowResolveError::Protocol("filter-row-invalid"));
                };
                let offset_x = filter_finite_or_zero(step.offset_x);
                let offset_y = filter_finite_or_zero(step.offset_y);
                let blur_raw = filter_finite_or_zero(step.blur);
                let blur = if blur_raw > 0.0 { blur_raw } else { 0.0 };
                functions.push(ResolvedFilterFunction {
                    kind,
                    value: 0.0,
                    offset_x,
                    offset_y,
                    blur,
                    color,
                    resource_id: 0,
                });
            }
            _ => return Err(RowResolveError::Protocol("filter-row-invalid")),
        }
    }
    // JS `filterChainHasPaintWork`: identity-only and url-only chains emit no
    // filter state (and no filter item).
    let mut has_paint_work = false;
    for function in &functions {
        match function.kind {
            FILTER_KIND_BLUR => {
                if function.value > 0.0 {
                    has_paint_work = true;
                    break;
                }
            }
            FILTER_KIND_DROP_SHADOW => {
                has_paint_work = true;
                break;
            }
            FILTER_KIND_URL => {}
            FILTER_KIND_OPACITY => {
                if function.value != 1.0 {
                    has_paint_work = true;
                    break;
                }
            }
            FILTER_KIND_HUE_ROTATE => {
                if function.value != 0.0 {
                    has_paint_work = true;
                    break;
                }
            }
            _ => {
                // Colour-matrix functions count as paint work even at their
                // identity parameter (the null-state check below drops the
                // chain when every built step is exact identity).
                has_paint_work = true;
                break;
            }
        }
    }
    if !has_paint_work {
        return Ok(None);
    }
    let mut alpha = 1.0f64;
    for function in &functions {
        if function.kind == FILTER_KIND_OPACITY {
            alpha *= clamp01(function.value);
        }
    }
    let mut matrix_count = 0usize;
    let mut steps: Vec<ResolvedFilterStep> = Vec::new();
    for function in &functions {
        if !is_color_matrix_kind(function.kind) {
            continue;
        }
        matrix_count += 1;
        if steps.len() < FILTER_MAX_OPS {
            steps.push(ResolvedFilterStep {
                kind: function.kind,
                value: function.value,
            });
        }
    }
    let truncated = matrix_count > FILTER_MAX_OPS;
    let mut blur_px = 0.0f64;
    let mut has_drop_shadow = false;
    let mut has_url = false;
    for function in &functions {
        match function.kind {
            FILTER_KIND_BLUR => {
                if function.value > 0.0 {
                    blur_px += function.value;
                }
            }
            FILTER_KIND_DROP_SHADOW => has_drop_shadow = true,
            FILTER_KIND_URL => has_url = true,
            _ => {}
        }
    }
    let supported = !(has_drop_shadow || has_url || truncated);
    let has_color_ops = !steps.is_empty();
    let needs_offscreen_pass = blur_px > 0.0
        || functions
            .iter()
            .any(|f| f.kind == FILTER_KIND_BLUR || f.kind == FILTER_KIND_DROP_SHADOW);
    let has_steps_work = !steps.is_empty()
        && !steps
            .iter()
            .all(|step| filter_step_matrix_is_identity(step.kind, step.value));
    let has_alpha_work = alpha != 1.0;
    let has_blur_work = blur_px > 0.0;
    let emits_item = has_steps_work || has_alpha_work || has_blur_work || has_drop_shadow;
    if !emits_item {
        return Ok(None);
    }
    Ok(Some(ResolvedFilterState {
        steps,
        functions,
        blur_px,
        alpha,
        truncated,
        supported,
        has_color_ops,
        needs_offscreen_pass,
        has_drop_shadow,
        has_url,
        has_steps_work,
        has_alpha_work,
        has_blur_work,
        emits_item,
    }))
}

/// Resolve a UST1 backdropFilters row (table 5, word 113) under `abi-v4`:
/// root sum of squares over positive blur radii, every non-blur step kind
/// (colour-matrix, opacity, url, drop-shadow) ignored, mirroring JS
/// `backdropBlurFromFilterChain` (non-blur entries contribute 0 and never
/// report unsupported). Unknown step kinds fail closed with
/// `Protocol("filter-row-invalid")`. `None` when no positive blur is present
/// (no BACKDROP_BLUR item is emitted).
#[cfg(feature = "abi-v4")]
pub fn resolve_ust1_backdrop_filter_v4(
    row: &FilterRow,
) -> Result<Option<f64>, RowResolveError> {
    let mut sum_squares = 0.0f64;
    for step in &row.steps {
        match step.kind {
            FILTER_KIND_BLUR => {
                let raw = filter_finite_or_zero(step.value);
                let radius = if raw > 0.0 { raw } else { 0.0 };
                sum_squares += radius * radius;
            }
            FILTER_KIND_BRIGHTNESS
            | FILTER_KIND_CONTRAST
            | FILTER_KIND_GRAYSCALE
            | FILTER_KIND_INVERT
            | FILTER_KIND_OPACITY
            | FILTER_KIND_SATURATE
            | FILTER_KIND_SEPIA
            | FILTER_KIND_HUE_ROTATE
            | FILTER_KIND_URL
            | FILTER_KIND_DROP_SHADOW => {}
            _ => return Err(RowResolveError::Protocol("filter-row-invalid")),
        }
    }
    Ok(if sum_squares > 0.0 {
        Some(sum_squares.sqrt())
    } else {
        None
    })
}

/// Typography fields a UST1 textExtras row (table 9, word 117) contributes to
/// the glyph slice: the style-level text stroke (`hasTextStroke` width > 0 /
/// alpha > 0, mirroring `v2TextExtrasRowDecoded`) and text fill color
/// (`hasTextFillColor`). Other textExtras fields (font family/style/white-space/
/// word-break/overflow-wrap/flex-basis/font-variant-numeric/fontChainId) are
/// layout or metadata fields with no slot in the 72-float item row.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ResolvedTextExtras {
    pub text_stroke: Option<(f64, [f64; 4])>,
    pub text_fill_color: Option<[f64; 4]>,
}

fn clamp_text_extra_color(raw: [f32; 4]) -> [f64; 4] {
    [
        clamp01(raw[0] as f64),
        clamp01(raw[1] as f64),
        clamp01(raw[2] as f64),
        clamp01(raw[3] as f64),
    ]
}

/// Resolve a UST1 textExtras row into the glyph-relevant fields this slice
/// carries. A `hasTextStroke` row whose width is `<= 0` or whose clamped alpha
/// is `<= 0` yields no style stroke (JS `v2TextExtrasRowDecoded` rejects the
/// row and falls back to legacy extras; the kernel has no extras fallback).
pub fn resolve_ust1_text_extras(row: &TextExtrasRow) -> ResolvedTextExtras {
    let text_stroke = if row.has_text_stroke {
        let width = row.text_stroke_width as f64;
        let color = clamp_text_extra_color(row.text_stroke_color);
        if width.is_finite() && width > 0.0 && color[3] > 0.0 {
            Some((width, color))
        } else {
            None
        }
    } else {
        None
    };
    let text_fill_color = if row.has_text_fill_color {
        Some(clamp_text_extra_color(row.text_fill_color))
    } else {
        None
    };
    ResolvedTextExtras {
        text_stroke,
        text_fill_color,
    }
}

/// Resolve a UST1 backgroundLayers row (table 6) into its gradient layer
/// emission plans in CSS layer order (index 0 = topmost, painted last),
/// mirroring `legacyBackgroundLayersFromV2Row` + `normalizeLayerGradient` +
/// `emitPreparedGradientLayer`.
///
/// Subcase decisions (documented in ABI.md):
/// - gradient(2) layers with non-repeating linear / default radial geometry:
///   implemented (stop offsets follow [`resolve_ust1_layer_gradient`]);
/// - repeating linear / default radial gradient layers: implemented for the
///   single-item branches (`inBoxOrdered`, zero-period fallback, radial scaled
///   stops + geometry, angled / rounded-corner single-item fallback); the
///   multi-item tiled branch fails closed `FEATURE_BG_LAYER_REPEATING_TILED`
///   and the clipped cycle-window branch fails closed
///   `FEATURE_BG_LAYER_REPEATING_CLIPPED`;
/// - conic gradients fail closed `FEATURE_BG_LAYER_CONIC`; image/url layers
///   fail closed `FEATURE_BG_LAYER_IMAGE`; color(1)/text(4) layers fail closed
///   `FEATURE_BG_LAYER_COLOR`; non-default radial geometry and em/rem/vw/vh/
///   ch/linear stop units keep the generic feature 7 failure.
///
/// `rect` is the element layout rect `[x, y, w, h]`; `rounded_corners` is
/// whether the element resolves any positive box corner radius (JS layer
/// emitter's rounded-corner repeating fallback). A gradient ref that points
/// outside the gradients table is a protocol error; an empty layer list
/// resolves to `None` (no layers path).
pub fn resolve_ust1_background_layers(
    row: &BackgroundLayersRow,
    gradients: &[GradientRow],
    rect: &[f64; 4],
    rounded_corners: bool,
) -> Result<Option<Vec<BackgroundGradientLayer>>, RowResolveError> {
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
                out.push(background_gradient_layer_from_row(
                    gradient_row,
                    rect,
                    rounded_corners,
                )?);
            }
            1 | 4 => return Err(RowResolveError::UnsupportedCode(crate::FEATURE_BG_LAYER_COLOR)),
            3 => return Err(RowResolveError::UnsupportedCode(crate::FEATURE_BG_LAYER_IMAGE)),
            _ => return Err(RowResolveError::Unsupported),
        }
    }
    Ok(Some(out))
}

/// One backgroundLayers layer under Cargo feature `abi-v5`: the existing
/// gradient layer plan or an image (url) layer carrying its UST1
/// `images.resource_id` (1-based string id; 0 = no resource). The layer
/// index in the row is the vector position (`resolve_ust1_background_layers_v5`
/// pushes one entry per row layer, so unsupported cases still fail closed and
/// unresolved resources are resolved/skipped by the caller).
#[cfg(feature = "abi-v5")]
#[derive(Debug, Clone, PartialEq)]
pub enum BackgroundLayerPlan {
    Gradient(BackgroundGradientLayer),
    Image { resource_id: u32 },
}

/// `abi-v5` backgroundLayers resolver: gradient layers resolve exactly like
/// [`resolve_ust1_background_layers`]; image (kind 3) layers resolve
/// `image_ref` -> UST1 images row -> `resource_id` (`image_ref == 0` fails
/// closed with `FEATURE_BG_LAYER_IMAGE` / feature 20, an out-of-range ref is
/// the protocol error `background-layers-ref-out-of-range`). Whether a
/// resource row exists for `resource_id` is decided by the caller (unresolved
/// -> layer skipped).
#[cfg(feature = "abi-v5")]
pub fn resolve_ust1_background_layers_v5(
    row: &BackgroundLayersRow,
    gradients: &[GradientRow],
    images: &[audit_ust1::ImagesRow],
    rect: &[f64; 4],
    rounded_corners: bool,
) -> Result<Option<Vec<BackgroundLayerPlan>>, RowResolveError> {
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
                out.push(BackgroundLayerPlan::Gradient(
                    background_gradient_layer_from_row(gradient_row, rect, rounded_corners)?,
                ));
            }
            1 | 4 => return Err(RowResolveError::UnsupportedCode(crate::FEATURE_BG_LAYER_COLOR)),
            3 => {
                let id = layer.image_ref;
                if id == 0 {
                    return Err(RowResolveError::UnsupportedCode(crate::FEATURE_BG_LAYER_IMAGE));
                }
                let index = (id - 1) as usize;
                let Some(image_row) = images.get(index) else {
                    return Err(RowResolveError::Protocol("background-layers-ref-out-of-range"));
                };
                out.push(BackgroundLayerPlan::Image {
                    resource_id: image_row.resource_id,
                });
            }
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
/// UST1 clipShapes kind 5 (`rect()`): inset fields hold the canonical
/// inset-converted offsets; crossed edges clamp to zero extent.
#[cfg(feature = "abi-v8")]
const CLIP_KIND_RECT: u32 = 5;
/// UST1 clipShapes kind 6 (`xywh()`): inset fields hold the canonical
/// inset-converted offsets; a negative resolved extent fails closed.
#[cfg(feature = "abi-v8")]
const CLIP_KIND_XYWH: u32 = 6;
const MAX_CLIP_POLYGON_POINTS: usize = 4096;
const DEFAULT_CLIP_POLYGON_CAPACITY: usize = 64;

/// Per-node clip reference box / insets input row stride in u32 words
/// (feature `abi-v8`, staged through `air_render_set_clip_refbox`):
/// `[kind, borderBox x, y, w, h, border top/right/bottom/left, padding
/// top/right/bottom/left, reserved x3]`. Floats ride as f32 bit patterns;
/// `kind` 0 = none (use the row's stored `refBox`), 1 = border-box,
/// 2 = padding-box, 3 = content-box, 4 = fill-box, 5 = stroke-box.
#[cfg(feature = "abi-v8")]
pub const CLIP_REFBOX_STRIDE_U32: usize = 16;
#[cfg(feature = "abi-v8")]
const CLIP_REFBOX_KIND_NONE: u32 = 0;
#[cfg(feature = "abi-v8")]
const CLIP_REFBOX_KIND_BORDER_BOX: u32 = 1;
#[cfg(feature = "abi-v8")]
const CLIP_REFBOX_KIND_PADDING_BOX: u32 = 2;
#[cfg(feature = "abi-v8")]
const CLIP_REFBOX_KIND_CONTENT_BOX: u32 = 3;
#[cfg(feature = "abi-v8")]
const CLIP_REFBOX_KIND_FILL_BOX: u32 = 4;
#[cfg(feature = "abi-v8")]
const CLIP_REFBOX_KIND_STROKE_BOX: u32 = 5;
#[cfg(feature = "abi-v8")]
const CLIP_REFBOX_KIND_MAX: u32 = 5;

/// Clip length resolution context (feature `abi-v8`): element font size
/// (style words 75/76), session root font size (`air_render_set_context`),
/// session viewport (`air_render_set_viewport`), and the per-node reference
/// box override staged through `air_render_set_clip_refbox`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClipContext {
    pub font_size: f64,
    pub root_font_size: f64,
    pub viewport_w: f64,
    pub viewport_h: f64,
    pub ref_box: Option<[f64; 4]>,
}

impl Default for ClipContext {
    fn default() -> Self {
        ClipContext {
            font_size: 16.0,
            root_font_size: 16.0,
            viewport_w: 0.0,
            viewport_h: 0.0,
            ref_box: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum ClipLen {
    Px(f64),
    Percent(f64),
    Linear { pct: f64, px: f64 },
}

fn clip_len(
    unit: u32,
    value: f32,
    px_term: f32,
    ctx: &ClipContext,
) -> Result<ClipLen, RowResolveError> {
    #[cfg(not(feature = "abi-v8"))]
    let _ = ctx;
    let value = value as f64;
    let px_term = px_term as f64;
    match unit {
        1 => Ok(ClipLen::Px(value)),
        2 => Ok(ClipLen::Percent(value)),
        8 => Ok(ClipLen::Linear {
            pct: value,
            px: px_term,
        }),
        // `em`/`rem`/`vw`/`vh`/`ch` resolve through the abi-v8 clip context:
        // `em` -> value * element font size, `rem` -> value * root font size,
        // `vw`/`vh` -> value / 100 * viewport, `ch` -> value * 0.5 * font size
        // (JS `resolveChBase` fallback when no measured ch advance exists).
        #[cfg(feature = "abi-v8")]
        3 => Ok(ClipLen::Px(value * ctx.font_size)),
        #[cfg(feature = "abi-v8")]
        4 => Ok(ClipLen::Px(value * ctx.root_font_size)),
        #[cfg(feature = "abi-v8")]
        5 => Ok(ClipLen::Px(value * ctx.viewport_w / 100.0)),
        #[cfg(feature = "abi-v8")]
        6 => Ok(ClipLen::Px(value * ctx.viewport_h / 100.0)),
        #[cfg(feature = "abi-v8")]
        9 => Ok(ClipLen::Px(value * 0.5 * ctx.font_size)),
        #[cfg(not(feature = "abi-v8"))]
        // unset(0) has no concrete geometry; em/rem/vw/vh/ch (3..=6, 9) need
        // font metrics/viewport context this slice does not carry, so they
        // fail closed as unsupported feature 4.
        3 | 4 | 5 | 6 | 9 => Err(RowResolveError::Unsupported),
        // unset(0) and autoKeyword(7) have no concrete clip geometry (the
        // canonical parser rejects `auto` in clip lengths; `rect()` auto
        // edges are normalized at parse time), so they fail closed.
        0 | 7 => Err(RowResolveError::Unsupported),
        _ => Err(RowResolveError::Protocol("clip-shape-invalid")),
    }
}

fn clip_len_group(len: &Length, ctx: &ClipContext) -> Result<ClipLen, RowResolveError> {
    clip_len(len.unit, len.value, len.px_term, ctx)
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

fn clip_position_px(
    axis: &Axis,
    base: f64,
    is_x: bool,
    ctx: &ClipContext,
) -> Result<f64, RowResolveError> {
    match axis.kind {
        0 => Err(RowResolveError::Unsupported),
        1 => axis_keyword_position(axis.keyword, base, is_x),
        2 => {
            let len = clip_len(axis.unit, axis.value, axis.px_term, ctx)?;
            resolve_clip_len_px(&len, base)
        }
        3 => {
            let len = clip_len(axis.unit, axis.value, axis.px_term, ctx)?;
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
    ctx: &ClipContext,
) -> Result<f64, RowResolveError> {
    match axis.kind {
        1 => {
            let len = clip_len(axis.unit, axis.value, axis.px_term, ctx)?;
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
    ctx: &ClipContext,
) -> Result<f64, RowResolveError> {
    match axis.kind {
        1 => {
            let len = clip_len(axis.unit, axis.value, axis.px_term, ctx)?;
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
/// Supported kinds: polygon(1), inset(2), circle(3), ellipse(4); with Cargo
/// feature `abi-v8` also rect(5) / xywh(6), resolved to the same `Inset`
/// geometry as `inset()` with the CSS Shapes kind rules (rect clamps crossed
/// edges to zero extent, xywh fails closed on a negative extent). Length
/// units px(1), percent(2) and linear(8) are resolved against the stored
/// reference box; with `abi-v8` em(3) / rem(4) / vw(5) / vh(6) / ch(9) resolve
/// through the default clip context (16 px font and root font size, zero
/// viewport), otherwise em/rem/vw/vh/autoKeyword/ch fail closed as
/// unsupported feature 4.
pub fn resolve_ust1_clip_shape(row: &ClipShapeRow) -> Result<ResolvedClipShape, RowResolveError> {
    resolve_ust1_clip_shape_ctx(row, &ClipContext::default())
}

/// `abi-v8` context-aware clip resolver: resolves the row against
/// `ctx.ref_box` when supplied (per-node border-box / padding-box /
/// content-box reference box staged through `air_render_set_clip_refbox`) and
/// resolves em / rem / vw / vh / ch lengths through the element font size,
/// session root font size and viewport.
#[cfg(feature = "abi-v8")]
pub fn resolve_ust1_clip_shape_with_context(
    row: &ClipShapeRow,
    ctx: &ClipContext,
) -> Result<ResolvedClipShape, RowResolveError> {
    resolve_ust1_clip_shape_ctx(row, ctx)
}

fn resolve_ust1_clip_shape_ctx(
    row: &ClipShapeRow,
    ctx: &ClipContext,
) -> Result<ResolvedClipShape, RowResolveError> {
    let [x, y, w, h] = match ctx.ref_box {
        Some(rect) => rect,
        None => [
            row.ref_box_x as f64,
            row.ref_box_y as f64,
            row.ref_box_w as f64,
            row.ref_box_h as f64,
        ],
    };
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
                let px = resolve_clip_len_px(&clip_len_group(&point.x, ctx)?, w)?;
                let py = resolve_clip_len_px(&clip_len_group(&point.y, ctx)?, h)?;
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
        CLIP_KIND_INSET => resolve_inset_like(row, x, y, w, h, ctx),
        #[cfg(feature = "abi-v8")]
        CLIP_KIND_RECT | CLIP_KIND_XYWH => resolve_inset_like(row, x, y, w, h, ctx),
        CLIP_KIND_CIRCLE => {
            let cx = clip_position_px(&row.position_x, w, true, ctx)?;
            let cy = clip_position_px(&row.position_y, h, false, ctx)?;
            let radius = circle_radius_px(&row.radius, cx, cy, w, h, ctx)?;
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
            let cx = clip_position_px(&row.position_x, w, true, ctx)?;
            let cy = clip_position_px(&row.position_y, h, false, ctx)?;
            let radius_x = ellipse_radius_px(&row.radius_x, cx, cy, w, h, true, ctx)?;
            let radius_y = ellipse_radius_px(&row.radius_y, cx, cy, w, h, false, ctx)?;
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

/// Shared `inset()` / `rect()` / `xywh()` resolution: resolve the four inset
/// offsets and the optional `round` radii against the reference box, then
/// apply the CSS Shapes kind rules (`rect` clamps crossed edges to zero
/// extent, `xywh` fails closed when the resolved extent is negative) and
/// emit the canonical `Inset` geometry.
fn resolve_inset_like(
    row: &ClipShapeRow,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    ctx: &ClipContext,
) -> Result<ResolvedClipShape, RowResolveError> {
    let top = resolve_clip_len_px(&clip_len_group(&row.inset_top, ctx)?, h)?;
    let right = resolve_clip_len_px(&clip_len_group(&row.inset_right, ctx)?, w)?;
    let bottom = resolve_clip_len_px(&clip_len_group(&row.inset_bottom, ctx)?, h)?;
    let left = resolve_clip_len_px(&clip_len_group(&row.inset_left, ctx)?, w)?;
    #[cfg(feature = "abi-v8")]
    let (right, bottom) = match row.kind {
        CLIP_KIND_RECT => {
            // CSS Shapes rect(): right/bottom crossed past the opposite edge
            // clamp to zero extent (JS `convertResolvedInset`).
            let r = if right > w - left { w - left } else { right };
            let b = if bottom > h - top { h - top } else { bottom };
            (r, b)
        }
        CLIP_KIND_XYWH => {
            let expected_w = w - left - right;
            let expected_h = h - top - bottom;
            if !(expected_w >= 0.0) || !(expected_h >= 0.0) {
                return Err(RowResolveError::Protocol("clip-shape-invalid"));
            }
            (right, bottom)
        }
        _ => (right, bottom),
    };
    let mut horizontal = [0.0f64; 4];
    let mut vertical = [0.0f64; 4];
    if row.round_horizontal.len() == 4 {
        for (i, len) in row.round_horizontal.iter().enumerate() {
            let px = resolve_clip_len_px(&clip_len_group(len, ctx)?, w)?;
            horizontal[i] = px.max(0.0);
        }
        if row.round_vertical.len() == 4 {
            for (i, len) in row.round_vertical.iter().enumerate() {
                let px = resolve_clip_len_px(&clip_len_group(len, ctx)?, h)?;
                vertical[i] = px.max(0.0);
            }
        } else {
            for (i, len) in row.round_horizontal.iter().enumerate() {
                let px = resolve_clip_len_px(&clip_len_group(len, ctx)?, h)?;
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

/// Validate staged per-node clip reference box rows (feature `abi-v8`):
/// stride-aligned, row count 0 or `node_count`, kind <= 5, reserved words
/// zero and every float word finite. Returns the protocol error code on
/// failure.
#[cfg(feature = "abi-v8")]
pub fn validate_clip_refbox_rows(rows: &[u32], node_count: usize) -> Result<(), &'static str> {
    if rows.len() % CLIP_REFBOX_STRIDE_U32 != 0 {
        return Err("clip-refbox-row-count-invalid");
    }
    let row_count = rows.len() / CLIP_REFBOX_STRIDE_U32;
    if row_count != 0 && row_count != node_count {
        return Err("clip-refbox-row-count-invalid");
    }
    for row in rows.chunks_exact(CLIP_REFBOX_STRIDE_U32) {
        if row[0] > CLIP_REFBOX_KIND_MAX || row[13] != 0 || row[14] != 0 || row[15] != 0 {
            return Err("clip-refbox-invalid");
        }
        for word in &row[1..13] {
            if !f32::from_bits(*word).is_finite() {
                return Err("clip-refbox-invalid");
            }
        }
    }
    Ok(())
}

/// Resolve one staged per-node clip reference box row (feature `abi-v8`,
/// stride `CLIP_REFBOX_STRIDE_U32`): `kind` 0 = none (returns `Ok(None)`,
/// the caller keeps the row's stored `refBox`); 1 border-box / 2 padding-box
/// / 3 content-box compute the effective reference box from the staged
/// border box and border/padding insets (negative insets clamp to 0, matching
/// JS `insetSide`; a non-positive computed extent fails closed as
/// `clip-shape-invalid`); 4 fill-box / 5 stroke-box fail closed as
/// unsupported feature 4. Malformed rows (unknown kind, non-zero reserved
/// words, non-finite floats) fail closed as `clip-refbox-invalid`.
#[cfg(feature = "abi-v8")]
pub fn resolve_clip_refbox_words(words: &[u32]) -> Result<Option<[f64; 4]>, RowResolveError> {
    if words.len() != CLIP_REFBOX_STRIDE_U32 {
        return Err(RowResolveError::Protocol("clip-refbox-invalid"));
    }
    let kind = words[0];
    if kind > CLIP_REFBOX_KIND_MAX {
        return Err(RowResolveError::Protocol("clip-refbox-invalid"));
    }
    if words[13] != 0 || words[14] != 0 || words[15] != 0 {
        return Err(RowResolveError::Protocol("clip-refbox-invalid"));
    }
    if kind == CLIP_REFBOX_KIND_NONE {
        return Ok(None);
    }
    let mut values = [0.0f64; 12];
    for (i, slot) in values.iter_mut().enumerate() {
        let v = f32::from_bits(words[1 + i]) as f64;
        if !v.is_finite() {
            return Err(RowResolveError::Protocol("clip-refbox-invalid"));
        }
        *slot = v;
    }
    let [x, y, w, h, border_t, border_r, border_b, border_l, pad_t, pad_r, pad_b, pad_l] = values;
    let inset = |v: f64| if v > 0.0 { v } else { 0.0 };
    let (left, top, right, bottom) = match kind {
        CLIP_REFBOX_KIND_BORDER_BOX => (0.0, 0.0, 0.0, 0.0),
        CLIP_REFBOX_KIND_PADDING_BOX => (
            inset(border_l),
            inset(border_t),
            inset(border_r),
            inset(border_b),
        ),
        CLIP_REFBOX_KIND_CONTENT_BOX => (
            inset(border_l) + inset(pad_l),
            inset(border_t) + inset(pad_t),
            inset(border_r) + inset(pad_r),
            inset(border_b) + inset(pad_b),
        ),
        CLIP_REFBOX_KIND_FILL_BOX | CLIP_REFBOX_KIND_STROKE_BOX => {
            return Err(RowResolveError::Unsupported)
        }
        _ => return Err(RowResolveError::Protocol("clip-refbox-invalid")),
    };
    let eff_x = x + left;
    let eff_y = y + top;
    let eff_w = w - left - right;
    let eff_h = h - top - bottom;
    if !(eff_x.is_finite() && eff_y.is_finite() && eff_w.is_finite() && eff_h.is_finite())
        || !(eff_w > 0.0)
        || !(eff_h > 0.0)
    {
        return Err(RowResolveError::Protocol("clip-shape-invalid"));
    }
    Ok(Some([eff_x, eff_y, eff_w, eff_h]))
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

#[cfg(test)]
mod tests {
    use super::*;
    use audit_ust1::{
        Axis, ImagesRow, Length, SideTables as UstSideTables, TableStylesRow, TextExtrasRow,
        Ust1Document,
    };

    fn words_of(bytes: &[u8]) -> Vec<u32> {
        bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect()
    }

    #[test]
    fn m674_text_extras_border_colors_bit1_keeps_following_rows_aligned() {
        let mut tables = UstSideTables::default();
        tables.text_extras.push(TextExtrasRow {
            border_colors: [
                [0.0, 0.0, 0.0, 0.0],
                [0.5, 0.25, 0.75, 1.0],
                [0.0, 0.0, 0.0, 0.0],
                [0.0, 0.0, 0.0, 0.0],
            ],
            ..TextExtrasRow::default()
        });
        tables.table_styles.push(TableStylesRow {
            table_layout: 1,
            border_collapse: 1,
            border_spacing_x: Length::new(1, 2.0, 0.0),
            border_spacing_y: Length::new(1, 3.0, 0.0),
            border_spacing_count: 2,
            caption_side: 1,
            empty_cells: 1,
        });
        tables.images.push(ImagesRow {
            resource_id: 0,
            intrinsic_width: 4.0,
            intrinsic_height: 5.0,
            object_fit: 1,
            object_position_x: Axis::unset(),
            object_position_y: Axis::unset(),
        });
        let doc = Ust1Document {
            style_count: 1,
            strings: Vec::new(),
            tables,
        };
        let bytes = audit_ust1::encode(&doc).expect("encode");
        let words = words_of(&bytes);
        let dir_base = 16 + 9 * 6;
        assert_eq!(words[dir_base + 2], 3, "textExtras mask carries base bit0 + payload bit1");
        let decoded = decode_side_tables(&words).expect("decode");
        let extras = &decoded.document.tables.text_extras[0];
        assert_eq!(extras.border_colors[1], [0.5f32, 0.25, 0.75, 1.0]);
        assert_eq!(extras.border_colors[0], [0.0, 0.0, 0.0, 0.0]);
        let ts = &decoded.document.tables.table_styles[0];
        assert_eq!(ts.table_layout, 1);
        assert_eq!(ts.border_collapse, 1);
        assert_eq!(ts.border_spacing_x.value, 2.0);
        assert_eq!(ts.border_spacing_y.value, 3.0);
        assert_eq!(ts.border_spacing_count, 2);
        assert_eq!(ts.caption_side, 1);
        assert_eq!(ts.empty_cells, 1);
        let img = &decoded.document.tables.images[0];
        assert_eq!(img.intrinsic_width, 4.0);
        assert_eq!(img.intrinsic_height, 5.0);
        assert_eq!(img.object_fit, 1);
    }
}

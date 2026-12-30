//! CSS transform side-table row decoding and resolution.
//!
//! Mirrors the transform subset of `src/air-runtime/render-plan.mjs`:
//! `elementLocalTransform` (:9287) / `normalizeMatrix` (:1349) with
//! `resolveTransformPercentMatrix` (`src/air-style/resolver.mjs` :1862),
//! `resolveTransformOriginPx` / `resolveOriginAxisPx` (:4526) and the
//! instance packing of `renderPlanItemToInstanceFields` (:12029) into
//! `aMatLoc1` / `aMatLoc2`. All arithmetic is f64 over f32-widened inputs;
//! the packing boundary rounds to f32 once.

use crate::{f32_bits_to_f64, finite_or};

/// Matrix `[a, b, c, d, tx, ty]` after percent-translate resolution.
pub type Matrix6 = [f64; 6];

pub const TRANSFORM_OFF_MATRIX: usize = 0;
pub const TRANSFORM_OFF_PCT_W: usize = 6;
pub const TRANSFORM_OFF_PCT_H: usize = 8;
pub const TRANSFORM_OFF_FLAGS: usize = 10;
pub const TRANSFORM_OFF_ORIGIN_X_UNIT: usize = 11;
pub const TRANSFORM_OFF_ORIGIN_X_VALUE: usize = 12;
pub const TRANSFORM_OFF_ORIGIN_Y_UNIT: usize = 13;
pub const TRANSFORM_OFF_ORIGIN_Y_VALUE: usize = 14;
pub const TRANSFORM_OFF_BAKED_X: usize = 15;
pub const TRANSFORM_OFF_BAKED_Y: usize = 16;
pub const TRANSFORM_OFF_RESERVED_FIRST: usize = 17;

/// Bit 0: the row carries a transform-origin token (`origin_*` words are read).
pub const TRANSFORM_FLAG_ORIGIN_PRESENT: u32 = 1;
/// Bit 1: the layout pass already baked a pure-translation transform into the
/// node rect (`resolvedTransform`, M947) — the row matrix is that translation
/// and paint uses `rect - baked_shift`.
pub const TRANSFORM_FLAG_BAKED_SHIFT: u32 = 2;
pub const TRANSFORM_FLAG_KNOWN: u32 = TRANSFORM_FLAG_ORIGIN_PRESENT | TRANSFORM_FLAG_BAKED_SHIFT;

/// Origin axis unit codes mirroring the resolved token grammar of
/// `resolveOriginAxisPx`:
/// 0 unset (defaults to 50% via `normalizeTransformOriginRecord`), 1 px,
/// 2 percent, 3 `center`, 4 `left`/`top` (axis start), 5 `right`/`bottom`
/// (axis end), 6 an unresolved length token (em/rem/vw/vh/... — JS
/// `resolveOriginAxisPx` returns null for those and the axis resolves to 0).
pub const ORIGIN_UNIT_UNSET: u32 = 0;
pub const ORIGIN_UNIT_PX: u32 = 1;
pub const ORIGIN_UNIT_PERCENT: u32 = 2;
pub const ORIGIN_UNIT_CENTER: u32 = 3;
pub const ORIGIN_UNIT_START: u32 = 4;
pub const ORIGIN_UNIT_END: u32 = 5;
pub const ORIGIN_UNIT_UNRESOLVED: u32 = 6;
pub const ORIGIN_UNIT_MAX: u32 = ORIGIN_UNIT_UNRESOLVED;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OriginAxis {
    pub unit: u32,
    pub value: f64,
}

/// Decoded transform side-table row: matrix with unresolved percent-translate
/// coefficients, optional origin axes and optional layout-baked pure shift.
#[derive(Debug, Clone, PartialEq)]
pub struct TransformRow {
    pub matrix: Matrix6,
    pub pct_w: [f64; 2],
    pub pct_h: [f64; 2],
    pub origin: Option<[OriginAxis; 2]>,
    pub baked_shift: Option<[f64; 2]>,
}

fn decode_axis(row: &[u32], unit_word: usize, value_word: usize) -> Result<OriginAxis, &'static str> {
    let unit = row[unit_word];
    if unit > ORIGIN_UNIT_MAX {
        return Err("transform-origin-invalid");
    }
    Ok(OriginAxis {
        unit,
        value: f32_bits_to_f64(row[value_word]),
    })
}

/// Decode and validate one transform row (stride 20 u32 words).
/// `matrix` must be finite (JS `normalizeMatrix` returns null -> identity for
/// non-finite input; the kernel fails closed instead); non-finite percent
/// coefficients decode as absent (`finiteOr(..., 0)`); unknown flag bits,
/// non-zero reserved words, non-zero unused origin/baked words and a
/// baked-shift flag on a non-translation matrix fail closed.
pub fn decode_transform(row: &[u32]) -> Result<TransformRow, &'static str> {
    if row.len() < crate::TRANSFORM_STRIDE_U32 {
        return Err("transform-row-invalid");
    }
    let mut matrix = [0.0f64; 6];
    for (i, slot) in matrix.iter_mut().enumerate() {
        let v = f32_bits_to_f64(row[TRANSFORM_OFF_MATRIX + i]);
        if !v.is_finite() {
            return Err("transform-row-invalid");
        }
        *slot = v;
    }
    let pct = |word: usize| finite_or(f32_bits_to_f64(row[word]), 0.0);
    let pct_w = [pct(TRANSFORM_OFF_PCT_W), pct(TRANSFORM_OFF_PCT_W + 1)];
    let pct_h = [pct(TRANSFORM_OFF_PCT_H), pct(TRANSFORM_OFF_PCT_H + 1)];

    let flags = row[TRANSFORM_OFF_FLAGS];
    if flags & !TRANSFORM_FLAG_KNOWN != 0 {
        return Err("transform-row-invalid");
    }
    for &word in &row[TRANSFORM_OFF_RESERVED_FIRST..crate::TRANSFORM_STRIDE_U32] {
        if word != 0 {
            return Err("transform-row-invalid");
        }
    }

    let origin = if flags & TRANSFORM_FLAG_ORIGIN_PRESENT != 0 {
        Some([
            decode_axis(row, TRANSFORM_OFF_ORIGIN_X_UNIT, TRANSFORM_OFF_ORIGIN_X_VALUE)?,
            decode_axis(row, TRANSFORM_OFF_ORIGIN_Y_UNIT, TRANSFORM_OFF_ORIGIN_Y_VALUE)?,
        ])
    } else {
        // An unset origin flag must leave the origin words zero so a row
        // cannot carry hidden axis data that the flag says is absent.
        for &word in &row[TRANSFORM_OFF_ORIGIN_X_UNIT..=TRANSFORM_OFF_ORIGIN_Y_VALUE] {
            if word != 0 {
                return Err("transform-row-invalid");
            }
        }
        None
    };

    let baked_shift = if flags & TRANSFORM_FLAG_BAKED_SHIFT != 0 {
        let bx = f32_bits_to_f64(row[TRANSFORM_OFF_BAKED_X]);
        let by = f32_bits_to_f64(row[TRANSFORM_OFF_BAKED_Y]);
        if !bx.is_finite() || !by.is_finite() {
            return Err("transform-row-invalid");
        }
        // `elementLocalTransform` only returns a baked shift for a pure
        // translation (`isPureTranslation`); an adapter that flags any other
        // matrix is inconsistent. Percent translate only touches tx/ty, so a
        // base matrix that is pure translation stays pure translation.
        if matrix[0] != 1.0 || matrix[1] != 0.0 || matrix[2] != 0.0 || matrix[3] != 1.0 {
            return Err("transform-baked-shift-not-translation");
        }
        Some([bx, by])
    } else {
        // Likewise, an unset baked-shift flag requires zero shift words.
        if row[TRANSFORM_OFF_BAKED_X] != 0 || row[TRANSFORM_OFF_BAKED_Y] != 0 {
            return Err("transform-row-invalid");
        }
        None
    };

    Ok(TransformRow {
        matrix,
        pct_w,
        pct_h,
        origin,
        baked_shift,
    })
}

fn clean_matrix(mut m: Matrix6) -> Matrix6 {
    for v in m.iter_mut() {
        if v.abs() < 1e-12 {
            *v = 0.0;
        }
    }
    m
}

impl TransformRow {
    /// `resolveTransformPercentMatrix` + `cleanMatrix`: the percentage
    /// translation parts enter the translation column weighted by the box
    /// size (`tx += (pctW[0] * W + pctH[0] * H) / 100`, same for `ty`).
    /// Non-finite box dimensions count as 0.
    pub fn resolve_matrix(&self, box_width: f64, box_height: f64) -> Matrix6 {
        let w = if box_width.is_finite() { box_width } else { 0.0 };
        let h = if box_height.is_finite() { box_height } else { 0.0 };
        let mut out = self.matrix;
        out[4] += (self.pct_w[0] * w + self.pct_h[0] * h) / 100.0;
        out[5] += (self.pct_w[1] * w + self.pct_h[1] * h) / 100.0;
        clean_matrix(out)
    }

    /// `resolveTransformOriginPx`: pixel origin relative to the item rect
    /// top-left; `None` when the row carries no origin token (packing keeps
    /// the legacy `[0, 0]` slots either way).
    pub fn resolve_origin_px(&self, width: f64, height: f64) -> Option<[f64; 2]> {
        let origin = self.origin.as_ref()?;
        let w = finite_or(width, 0.0).max(0.0);
        let h = finite_or(height, 0.0).max(0.0);
        Some([axis_px(&origin[0], w), axis_px(&origin[1], h)])
    }
}

/// Resolve a decoded origin axis pair against a box `(width, height)` into px
/// (mirrors `resolveTransformOriginPx` / `resolveOriginAxisPx`). Used for the
/// pseudo placeholder item whose rect is the content box
/// (`renderPlanItemToInstanceFields` resolves the origin token against the
/// item rect).
pub fn resolve_origin_axes_px(origin: &[OriginAxis; 2], width: f64, height: f64) -> [f64; 2] {
    let w = finite_or(width, 0.0).max(0.0);
    let h = finite_or(height, 0.0).max(0.0);
    [axis_px(&origin[0], w), axis_px(&origin[1], h)]
}

fn axis_px(axis: &OriginAxis, base: f64) -> f64 {
    let v = match axis.unit {
        ORIGIN_UNIT_UNSET | ORIGIN_UNIT_CENTER => base * 0.5,
        ORIGIN_UNIT_PX => {
            if axis.value.is_finite() {
                axis.value
            } else {
                0.0
            }
        }
        ORIGIN_UNIT_PERCENT => {
            if axis.value.is_finite() {
                (axis.value * base) / 100.0
            } else {
                0.0
            }
        }
        ORIGIN_UNIT_START => 0.0,
        ORIGIN_UNIT_END => base,
        _ => 0.0,
    };
    if v == 0.0 {
        0.0
    } else {
        v
    }
}

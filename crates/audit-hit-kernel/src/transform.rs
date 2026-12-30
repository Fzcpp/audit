//! Render-compatible 20-u32 transform row decoding and hit-test matrix
//! resolution.
//!
//! Row layout is identical to `crates/audit-render-plan-kernel/ABI.md`
//! (stride 20): `[matrix a,b,c,d,tx,ty f32, pctW wx,wy f32, pctH hx,hy f32,
//! flags, originX_unit, originX_value f32, originY_unit, originY_value f32,
//! baked_x f32, baked_y f32, 0, 0, 0]`. Flags: bit 0 `ORIGIN_PRESENT`,
//! bit 1 `BAKED_SHIFT`; all other bits and reserved words 17..19 must be 0.
//!
//! Hit-test interpretation (documented in `ABI.md`):
//! - `ORIGIN_PRESENT` set: the row is a per-node transform (the JS style /
//!   box / node / extras transform branch, `composesChildren = false`). The
//!   base matrix (with percent translate resolved against the primary box)
//!   is composed with the resolved transform-origin anchor
//!   `D = T(box.x + origin.x, box.y + origin.y) * M * T(-(...))`, matching
//!   `composeCssTransformMatrix` in `src/air-contracts/transform-parse.mjs`.
//!   Unset origin units resolve like `center` (50% 50%, CSS default);
//!   unresolved tokens (unit 6) fall back to the box center too, matching the
//!   hit oracle's `parseCssTransformOrigin` fallback.
//! - `ORIGIN_PRESENT` clear: the row is a scene-graph `localMatrix` chain
//!   (`composesChildren = true`): the raw matrix (percent translate resolved
//!   against the primary box) applies without origin composition and
//!   composes down descendants as `world = parentLocal * ownLocal`.
//! - `BAKED_SHIFT` set: the layout pass already baked the pure-translation
//!   transform into the node boxes; the effective (pre-bake) box origin is
//!   `box.x - baked_x`, `box.y - baked_y` (same width/height), mirroring
//!   render's M947 paint-rect contract.

use crate::geometry::Rect;
use crate::{canon_zero, f32_word_to_f64, STATUS_HIT1_BAD_ROW, STATUS_HIT1_NON_FINITE_GEOMETRY};

pub const TRANSFORM_STRIDE_U32: usize = 20;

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

pub const TRANSFORM_FLAG_ORIGIN_PRESENT: u32 = 1;
pub const TRANSFORM_FLAG_BAKED_SHIFT: u32 = 2;
pub const TRANSFORM_FLAG_KNOWN: u32 = TRANSFORM_FLAG_ORIGIN_PRESENT | TRANSFORM_FLAG_BAKED_SHIFT;

pub const ORIGIN_UNIT_UNSET: u32 = 0;
pub const ORIGIN_UNIT_PX: u32 = 1;
pub const ORIGIN_UNIT_PERCENT: u32 = 2;
pub const ORIGIN_UNIT_CENTER: u32 = 3;
pub const ORIGIN_UNIT_START: u32 = 4;
pub const ORIGIN_UNIT_END: u32 = 5;
pub const ORIGIN_UNIT_UNRESOLVED: u32 = 6;
pub const ORIGIN_UNIT_MAX: u32 = ORIGIN_UNIT_UNRESOLVED;

/// Determinant epsilon for singular-matrix rejection (JS
/// `CSS_TRANSFORM_DETERMINANT_EPSILON`).
pub const TRANSFORM_DETERMINANT_EPSILON: f64 = 1e-12;

/// Matrix `[a, b, c, d, tx, ty]` (CSS `matrix(a, b, c, d, e, f)`).
pub type Matrix6 = [f64; 6];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OriginAxis {
    pub unit: u32,
    pub value: f64,
}

/// Decoded 20-u32 transform row.
#[derive(Clone, Debug, PartialEq)]
pub struct HitTransformRow {
    pub matrix: Matrix6,
    pub pct_w: [f64; 2],
    pub pct_h: [f64; 2],
    pub origin: Option<[OriginAxis; 2]>,
    pub baked_shift: Option<[f64; 2]>,
}

/// Decoded local/document matrix pair (JS `{ matrix, inverse }`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LocalTransform {
    pub matrix: Option<Matrix6>,
    pub inverse: Option<Matrix6>,
}

/// One node's own transform plus the JS `composesChildren` flag.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OwnTransform {
    pub transform: LocalTransform,
    pub composes_children: bool,
}

fn decode_axis(row: &[u32], unit_word: usize, value_word: usize) -> Result<OriginAxis, u32> {
    let unit = row[unit_word];
    if unit > ORIGIN_UNIT_MAX {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    let value = f32_word_to_f64(row[value_word]);
    if !value.is_finite() {
        return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
    }
    Ok(OriginAxis { unit, value })
}

/// Strictly decode and validate one 20-u32 transform row.
pub fn decode_transform(row: &[u32]) -> Result<HitTransformRow, u32> {
    if row.len() < TRANSFORM_STRIDE_U32 {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    let mut matrix = [0.0f64; 6];
    for (i, slot) in matrix.iter_mut().enumerate() {
        let v = f32_word_to_f64(row[TRANSFORM_OFF_MATRIX + i]);
        if !v.is_finite() {
            return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
        }
        *slot = v;
    }
    let mut pct_w = [0.0f64; 2];
    let mut pct_h = [0.0f64; 2];
    for i in 0..2 {
        let wx = f32_word_to_f64(row[TRANSFORM_OFF_PCT_W + i]);
        if !wx.is_finite() {
            return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
        }
        pct_w[i] = wx;
        let hx = f32_word_to_f64(row[TRANSFORM_OFF_PCT_H + i]);
        if !hx.is_finite() {
            return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
        }
        pct_h[i] = hx;
    }

    let flags = row[TRANSFORM_OFF_FLAGS];
    if flags & !TRANSFORM_FLAG_KNOWN != 0 {
        return Err(STATUS_HIT1_BAD_ROW);
    }
    for &word in &row[TRANSFORM_OFF_RESERVED_FIRST..TRANSFORM_STRIDE_U32] {
        if word != 0 {
            return Err(STATUS_HIT1_BAD_ROW);
        }
    }

    let origin = if flags & TRANSFORM_FLAG_ORIGIN_PRESENT != 0 {
        Some([
            decode_axis(row, TRANSFORM_OFF_ORIGIN_X_UNIT, TRANSFORM_OFF_ORIGIN_X_VALUE)?,
            decode_axis(row, TRANSFORM_OFF_ORIGIN_Y_UNIT, TRANSFORM_OFF_ORIGIN_Y_VALUE)?,
        ])
    } else {
        for &word in &row[TRANSFORM_OFF_ORIGIN_X_UNIT..=TRANSFORM_OFF_ORIGIN_Y_VALUE] {
            if word != 0 {
                return Err(STATUS_HIT1_BAD_ROW);
            }
        }
        None
    };

    let baked_shift = if flags & TRANSFORM_FLAG_BAKED_SHIFT != 0 {
        let bx = f32_word_to_f64(row[TRANSFORM_OFF_BAKED_X]);
        let by = f32_word_to_f64(row[TRANSFORM_OFF_BAKED_Y]);
        if !bx.is_finite() || !by.is_finite() {
            return Err(STATUS_HIT1_NON_FINITE_GEOMETRY);
        }
        if matrix[0] != 1.0 || matrix[1] != 0.0 || matrix[2] != 0.0 || matrix[3] != 1.0 {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        Some([bx, by])
    } else {
        if row[TRANSFORM_OFF_BAKED_X] != 0 || row[TRANSFORM_OFF_BAKED_Y] != 0 {
            return Err(STATUS_HIT1_BAD_ROW);
        }
        None
    };

    Ok(HitTransformRow {
        matrix,
        pct_w,
        pct_h,
        origin,
        baked_shift,
    })
}

/// Canonicalize `-0` to `+0` across a resolved matrix (`matrixFromSix` /
/// `applyCssTransformPercent` contract: no epsilon zeroing).
fn clean_matrix(mut m: Matrix6) -> Matrix6 {
    for v in m.iter_mut() {
        *v = canon_zero(*v);
    }
    m
}

fn is_finite_matrix(m: &Matrix6) -> bool {
    m.iter().all(|v| v.is_finite())
}

/// Resolve percentage translation against the primary box: render's
/// `resolve_matrix` contract (`tx += (wx*W + hx*H)/100`, same for `ty`) with
/// `-0` canonicalized to `+0` and no epsilon zeroing, matching the hit
/// oracle's record path (`applyCssTransformPercent` / `matrixFromSix`).
pub fn resolve_row_matrix(row: &HitTransformRow, box_w: f64, box_h: f64) -> Option<Matrix6> {
    let w = if box_w.is_finite() { box_w } else { 0.0 };
    let h = if box_h.is_finite() { box_h } else { 0.0 };
    let mut out = row.matrix;
    out[4] += (row.pct_w[0] * w + row.pct_h[0] * h) / 100.0;
    out[5] += (row.pct_w[1] * w + row.pct_h[1] * h) / 100.0;
    let out = clean_matrix(out);
    if is_finite_matrix(&out) {
        Some(out)
    } else {
        None
    }
}

/// Resolve one origin axis token to px relative to the box top-left
/// (render row grammar: 0 unset = 50%, 1 px, 2 percent, 3 center,
/// 4 start, 5 end, 6 unresolved length / wrong-axis keyword -> 50% center,
/// matching the hit oracle's `parseCssTransformOrigin` fallback to the box
/// center rather than top-left).
pub fn origin_axis_px(axis: &OriginAxis, base: f64) -> f64 {
    let base = crate::finite_or(base, 0.0).max(0.0);
    let v = match axis.unit {
        ORIGIN_UNIT_UNSET | ORIGIN_UNIT_CENTER | ORIGIN_UNIT_UNRESOLVED => base * 0.5,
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
        _ => base * 0.5,
    };
    canon_zero(v)
}

/// Resolve both origin axes to px relative to the box top-left.
pub fn resolve_origin_px(row: &HitTransformRow, width: f64, height: f64) -> Option<[f64; 2]> {
    let origin = row.origin.as_ref()?;
    Some([
        origin_axis_px(&origin[0], width),
        origin_axis_px(&origin[1], height),
    ])
}

/// `m1 ∘ m2` (apply `m2`, then `m1`), matching JS `multiplyRaw` with `-0`
/// cleanup. Returns `None` when the product is not finite.
pub fn multiply_matrices(m1: &Matrix6, m2: &Matrix6) -> Option<Matrix6> {
    let out = [
        canon_zero(m1[0] * m2[0] + m1[2] * m2[1]),
        canon_zero(m1[1] * m2[0] + m1[3] * m2[1]),
        canon_zero(m1[0] * m2[2] + m1[2] * m2[3]),
        canon_zero(m1[1] * m2[2] + m1[3] * m2[3]),
        canon_zero(m1[0] * m2[4] + m1[2] * m2[5] + m1[4]),
        canon_zero(m1[1] * m2[4] + m1[3] * m2[5] + m1[5]),
    ];
    if is_finite_matrix(&out) {
        Some(out)
    } else {
        None
    }
}

/// Exact identity check `[1, 0, 0, 1, 0, 0]` (JS `isIdentityTransform`).
pub fn is_identity_matrix(m: &Matrix6) -> bool {
    m[0] == 1.0 && m[1] == 0.0 && m[2] == 0.0 && m[3] == 1.0 && m[4] == 0.0 && m[5] == 0.0
}

/// Compose a matrix with its transform-origin anchor in document space (JS
/// `composeCssTransformMatrix`):
/// `D = T(box.x + origin.x, box.y + origin.y) * M * T(-(box.x + origin.x), -(box.y + origin.y))`.
pub fn compose_origin(matrix: &Matrix6, origin_px: [f64; 2], box_rect: &Rect) -> Matrix6 {
    let [a, b, c, d, tx, ty] = *matrix;
    let cx = box_rect.x + origin_px[0];
    let cy = box_rect.y + origin_px[1];
    [
        a,
        b,
        c,
        d,
        canon_zero(tx + cx - a * cx - c * cy),
        canon_zero(ty + cy - b * cx - d * cy),
    ]
}

/// Invert a 2D affine matrix; `None` when singular (`|det| <= 1e-12`) or when
/// any inverse component is non-finite (JS `invertCssTransformMatrix`).
pub fn invert_matrix(m: &Matrix6) -> Option<Matrix6> {
    let [a, b, c, d, tx, ty] = *m;
    let det = a * d - b * c;
    if !det.is_finite() || det.abs() <= TRANSFORM_DETERMINANT_EPSILON {
        return None;
    }
    let out = [
        canon_zero(d / det),
        canon_zero(-b / det),
        canon_zero(-c / det),
        canon_zero(a / det),
        canon_zero((c * ty - d * tx) / det),
        canon_zero((b * tx - a * ty) / det),
    ];
    if is_finite_matrix(&out) {
        Some(out)
    } else {
        None
    }
}

/// The effective (pre-bake) primary box: when the row carries `BAKED_SHIFT`
/// its origin is `box.x - baked_x`, `box.y - baked_y` (dimensions unchanged).
pub fn effective_box(row: &HitTransformRow, box_rect: &Rect) -> Rect {
    match row.baked_shift {
        Some([bx, by]) => Rect {
            x: canon_zero(box_rect.x - bx),
            y: canon_zero(box_rect.y - by),
            w: box_rect.w,
            h: box_rect.h,
        },
        None => *box_rect,
    }
}

/// Compute one node's own transform from its transform row and primary box.
///
/// Returns `None` for an identity (or non-finite) base matrix, matching the
/// JS `isIdentityTransform` early-out. With `ORIGIN_PRESENT` the matrix is
/// composed with the resolved origin (per-node, `composes_children = false`);
/// without it the raw matrix is a localMatrix chain step
/// (`composes_children = true`).
pub fn compute_own_transform(row: &HitTransformRow, box_rect: &Rect) -> Option<OwnTransform> {
    let effective = effective_box(row, box_rect);
    let matrix = resolve_row_matrix(row, box_rect.w, box_rect.h)?;
    if is_identity_matrix(&matrix) {
        return None;
    }
    if let Some(origin_px) = resolve_origin_px(row, box_rect.w, box_rect.h) {
        let composed = compose_origin(&matrix, origin_px, &effective);
        if !is_finite_matrix(&composed) {
            return None;
        }
        let inverse = invert_matrix(&composed);
        Some(OwnTransform {
            transform: LocalTransform {
                matrix: Some(composed),
                inverse,
            },
            composes_children: false,
        })
    } else {
        let inverse = invert_matrix(&matrix);
        Some(OwnTransform {
            transform: LocalTransform {
                matrix: Some(matrix),
                inverse,
            },
            composes_children: true,
        })
    }
}

/// JS `localComposeOf(ctxLocal, ownTransform)`: combine the accumulated
/// localMatrix chain with a node's own transform. A failed multiply yields
/// `{ matrix: null, inverse: null }` (unhittable) exactly like the JS
/// wrapper.
pub fn local_compose_of(
    ctx_local: Option<LocalTransform>,
    own: Option<OwnTransform>,
) -> Option<LocalTransform> {
    match (ctx_local, own) {
        (None, None) => None,
        (None, Some(o)) => Some(o.transform),
        (Some(c), None) => Some(c),
        (Some(c), Some(o)) => {
            let matrix = match (c.matrix, o.transform.matrix) {
                (Some(cm), Some(om)) => multiply_matrices(&cm, &om),
                _ => None,
            };
            match matrix {
                None => Some(LocalTransform {
                    matrix: None,
                    inverse: None,
                }),
                Some(m) => Some(LocalTransform {
                    matrix: Some(m),
                    inverse: invert_matrix(&m),
                }),
            }
        }
    }
}

/// JS `localMatrixForChildren(ctxLocal, ownTransform)`: extend the chain for
/// descendants only when the own transform composes children (localMatrix
/// rows). A failed multiply keeps the parent chain unchanged.
pub fn local_matrix_for_children(
    ctx_local: Option<LocalTransform>,
    own: Option<&OwnTransform>,
) -> Option<LocalTransform> {
    let Some(o) = own else {
        return ctx_local;
    };
    if !o.composes_children {
        return ctx_local;
    }
    match ctx_local {
        None => match o.transform.matrix {
            Some(m) => Some(LocalTransform {
                matrix: Some(m),
                inverse: invert_matrix(&m),
            }),
            None => None,
        },
        Some(c) => {
            let matrix = match (c.matrix, o.transform.matrix) {
                (Some(cm), Some(om)) => multiply_matrices(&cm, &om),
                _ => None,
            };
            match matrix {
                None => ctx_local,
                Some(m) => Some(LocalTransform {
                    matrix: Some(m),
                    inverse: invert_matrix(&m),
                }),
            }
        }
    }
}

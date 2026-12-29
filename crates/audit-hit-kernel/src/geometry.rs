//! Hit-test geometry helpers ported from `src/air-input/geometry.mjs`,
//! `src/air-input/hit-test.mjs` and `src/air-contracts/border-radius-geom.mjs`.
//!
//! All arithmetic is f64 (f32 inputs are widened at the HIT1 decode boundary),
//! matching JS number semantics exactly.

use crate::canon_zero;

/// Normalized half-open rectangle (`x <= px < x + w`, `y <= py < y + h`).
/// Clip rectangles produced by overflow clipping may carry `+/-INFINITY`
/// extents on unbounded axes (see [`axis_clip_intersect`]).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn right(&self) -> f64 {
        self.x + self.w
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.h
    }
}

/// Half-open containment matching JS `clipContainsPoint` (infinite extents on
/// unbounded overflow axes are handled without `-Infinity + Infinity` NaNs).
pub fn clip_contains_point(clip: &Rect, px: f64, py: f64) -> bool {
    let right = if clip.w == f64::INFINITY {
        f64::INFINITY
    } else {
        clip.x + clip.w
    };
    let bottom = if clip.h == f64::INFINITY {
        f64::INFINITY
    } else {
        clip.y + clip.h
    };
    px >= clip.x && px < right && py >= clip.y && py < bottom
}

/// Intersect two finite normalized clip rects (JS `intersectRects`): an empty
/// or non-finite result is `None`.
pub fn intersect_rects(a: &Rect, b: &Rect) -> Option<Rect> {
    let left = a.x.max(b.x);
    let top = a.y.max(b.y);
    let right = (a.x + a.w).min(b.x + b.w);
    let bottom = (a.y + a.h).min(b.y + b.h);
    let width = right - left;
    let height = bottom - top;
    if !(width > 0.0) || !(height > 0.0) || !width.is_finite() || !height.is_finite() {
        return None;
    }
    Some(Rect {
        x: canon_zero(left),
        y: canon_zero(top),
        w: width,
        h: height,
    })
}

/// Per-axis overflow clip intersection matching JS `axisClipIntersect`.
/// Unclipped axes become unbounded (`-INF` origin, `+INF` extent).
pub fn axis_clip_intersect(
    clip: Option<Rect>,
    rect: &Rect,
    clip_x: bool,
    clip_y: bool,
) -> Option<Rect> {
    let bounded = Rect {
        x: if clip_x { rect.x } else { f64::NEG_INFINITY },
        y: if clip_y { rect.y } else { f64::NEG_INFINITY },
        w: if clip_x { rect.w } else { f64::INFINITY },
        h: if clip_y { rect.h } else { f64::INFINITY },
    };
    let Some(clip) = clip else {
        return if clip_x || clip_y { Some(bounded) } else { None };
    };
    let left = clip.x.max(bounded.x);
    let top = clip.y.max(bounded.y);
    let clip_right = if clip.w == f64::INFINITY {
        f64::INFINITY
    } else {
        clip.x + clip.w
    };
    let clip_bottom = if clip.h == f64::INFINITY {
        f64::INFINITY
    } else {
        clip.y + clip.h
    };
    let bounded_right = if bounded.w == f64::INFINITY {
        f64::INFINITY
    } else {
        bounded.x + bounded.w
    };
    let bounded_bottom = if bounded.h == f64::INFINITY {
        f64::INFINITY
    } else {
        bounded.y + bounded.h
    };
    let right = clip_right.min(bounded_right);
    let bottom = clip_bottom.min(bounded_bottom);
    let width = right - left;
    let height = bottom - top;
    if !(width > 0.0) || !(height > 0.0) {
        return None;
    }
    Some(Rect {
        x: left,
        y: top,
        w: width,
        h: height,
    })
}

/// Axis-aligned bounding box of a rect's four corners transformed by a 2D
/// affine matrix (`[a, b, c, d, tx, ty]`), matching JS `transformRectAabb`.
/// A `None` matrix copies the rect (JS `matrix === null` contract); an
/// invalid (non-finite) matrix returns `None`.
pub fn transform_rect_aabb(rect: &Rect, matrix: Option<&[f64; 6]>) -> Option<Rect> {
    let Some(m) = matrix else {
        return Some(*rect);
    };
    let [a, b, c, d, tx, ty] = *m;
    if !a.is_finite()
        || !b.is_finite()
        || !c.is_finite()
        || !d.is_finite()
        || !tx.is_finite()
        || !ty.is_finite()
    {
        return None;
    }
    let x0 = rect.x;
    let y0 = rect.y;
    let x1 = rect.x + rect.w;
    let y1 = rect.y + rect.h;
    let xs = [
        a * x0 + c * y0 + tx,
        a * x1 + c * y0 + tx,
        a * x0 + c * y1 + tx,
        a * x1 + c * y1 + tx,
    ];
    let ys = [
        b * x0 + d * y0 + ty,
        b * x1 + d * y0 + ty,
        b * x0 + d * y1 + ty,
        b * x1 + d * y1 + ty,
    ];
    let mut min_x = xs[0];
    let mut max_x = xs[0];
    let mut min_y = ys[0];
    let mut max_y = ys[0];
    for i in 1..4 {
        if xs[i] < min_x {
            min_x = xs[i];
        }
        if xs[i] > max_x {
            max_x = xs[i];
        }
        if ys[i] < min_y {
            min_y = ys[i];
        }
        if ys[i] > max_y {
            max_y = ys[i];
        }
    }
    if !min_x.is_finite()
        || !max_x.is_finite()
        || !min_y.is_finite()
        || !max_y.is_finite()
        || !(max_x - min_x).is_finite()
        || !(max_y - min_y).is_finite()
    {
        return None;
    }
    Some(Rect {
        x: canon_zero(min_x),
        y: canon_zero(min_y),
        w: canon_zero(max_x - min_x),
        h: canon_zero(max_y - min_y),
    })
}

/// Four corner radii `[[rx, ry]; 4]` in TL, TR, BR, BL order.
pub type Radii = [[f64; 2]; 4];

/// CSS Backgrounds 3 §5.1 global overlap factor for a radii array
/// (JS `overlapScaleFactor`): all eight radii scale by one factor `f`.
pub fn overlap_scale_factor(radii: &Radii, width: f64, height: f64) -> Option<f64> {
    if !width.is_finite() || !height.is_finite() || width < 0.0 || height < 0.0 {
        return None;
    }
    let mut c = [[0.0f64; 2]; 4];
    for (i, pair) in radii.iter().enumerate() {
        if !pair[0].is_finite() || !pair[1].is_finite() {
            return None;
        }
        c[i][0] = if pair[0] > 0.0 { pair[0] } else { 0.0 };
        c[i][1] = if pair[1] > 0.0 { pair[1] } else { 0.0 };
    }
    let mut f = 1.0f64;
    let sums = [
        (width, c[0][0] + c[1][0]),
        (width, c[3][0] + c[2][0]),
        (height, c[0][1] + c[3][1]),
        (height, c[1][1] + c[2][1]),
    ];
    for (edge, sum) in sums {
        if sum > 0.0 {
            let ratio = edge / sum;
            if ratio < f {
                f = ratio;
            }
        }
    }
    Some(f)
}

/// Apply the global overlap scaling uniformly to all four corner pairs.
pub fn scale_corner_radii_for_overlap(radii: &Radii, width: f64, height: f64) -> Option<Radii> {
    let f = overlap_scale_factor(radii, width, height)?;
    let mut out = [[0.0f64; 2]; 4];
    for (i, pair) in radii.iter().enumerate() {
        let rx = if pair[0] > 0.0 { pair[0] } else { 0.0 };
        let ry = if pair[1] > 0.0 { pair[1] } else { 0.0 };
        out[i] = [rx * f, ry * f];
    }
    Some(out)
}

/// Point-in-rounded-rectangle test in the rect's own coordinate space
/// (JS `pointInRoundedRect`, default half-open boundary). Corners are tested
/// TL, TR, BR, BL; degenerate corners are sharp.
pub fn point_in_rounded_rect(px: f64, py: f64, rect: &Rect, radii: &Radii) -> bool {
    if !px.is_finite() || !py.is_finite() {
        return false;
    }
    let w = rect.w;
    let h = rect.h;
    if !(w > 0.0) || !(h > 0.0) {
        return false;
    }
    let x1 = rect.x + w;
    let y1 = rect.y + h;
    if px < rect.x || px >= x1 || py < rect.y || py >= y1 {
        return false;
    }
    // (rx, ry, edge_x, edge_y, right, bottom) in TL, TR, BR, BL order.
    let corners = [
        (radii[0], rect.x, rect.y, false, false),
        (radii[1], x1, rect.y, true, false),
        (radii[2], x1, y1, true, true),
        (radii[3], rect.x, y1, false, true),
    ];
    for (pair, ex, ey, right, bottom) in corners {
        let rx = if pair[0].is_finite() && pair[0] > 0.0 { pair[0] } else { 0.0 };
        let ry = if pair[1].is_finite() && pair[1] > 0.0 { pair[1] } else { 0.0 };
        if !(rx > 0.0) || !(ry > 0.0) {
            continue;
        }
        let in_x = if right { px > ex - rx } else { px < ex + rx };
        let in_y = if bottom { py > ey - ry } else { py < ey + ry };
        if !in_x || !in_y {
            continue;
        }
        let cx = if right { ex - rx } else { ex + rx };
        let cy = if bottom { ey - ry } else { ey + ry };
        let dx = (px - cx) / rx;
        let dy = (py - cy) / ry;
        return dx * dx + dy * dy <= 1.0;
    }
    true
}

/// Lexicographic stacking-key comparison matching JS `compareStackKeys`
/// (larger keys paint/hit on top). Equal prefixes compare by length, shorter
/// key first.
pub fn compare_stack_keys(a: &[i64], b: &[i64]) -> i32 {
    let len = a.len().min(b.len());
    for i in 0..len {
        if a[i] != b[i] {
            return if a[i] < b[i] { -1 } else { 1 };
        }
    }
    if a.len() == b.len() {
        0
    } else if a.len() < b.len() {
        -1
    } else {
        1
    }
}

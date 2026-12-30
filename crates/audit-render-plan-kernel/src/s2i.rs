//! M381 S2i Stage B — kernel-side instance expansion + per-item instance
//! range table (Cargo feature `abi-v7`).
//!
//! Mirrors the renderer's canonical repack (`_repackLegacyPlanItems` →
//! `expandShadowSpecs` → `writeRenderInstance` → `createInstanceFields` in
//! `src/air-render/renderer.mjs` / `src/air-render/batch.mjs`) so a core
//! carrying `abi-v7` can hand the renderer an already-expanded 44-float
//! instance stream plus an explicit per-item instance-range table:
//!
//! - rows of `air_render_item_instance_range_*` are u32 stride 2
//!   `[instanceStart, instanceCount]`, one row per item row (`item_count`),
//!   contiguous with `start[0] = 0`, `sum(count) == instance_count`;
//! - expanded families (live kernel-mode carriers only):
//!   1. glyph text-shadow halo taps (24-tap Gaussian splat, blur clamp 256,
//!      layers reversed, fill last) — f64 layer alpha × fill alpha;
//!   2. glyph stroke split (`[hollow copy, fill]` when the fill is visible
//!      and the stroke paintable; `createInstanceFields` semantics with
//!      `sdfRadius = 1.0`);
//!   3. per-side solid border strips (`[fill, top, bottom, left, right]`,
//!      clamped bands, radii split, `aPosSize = boxPos + M * d`);
//!   4. glyph text-gradient fill (`GLYPH_GRADIENT_FILL` + optional
//!      `GRADIENT_REPEAT`, `aColor = geom.color`, `aRadius = [stopBase,
//!      stopCount, mode, 0]`, stops appended to the gradient table after the
//!      plan stops with an empty dedupe map).
//!   Outline / form-control have no kernel style carrier (dormant, M304 R14)
//!   and conic gradients are 1:1 geometry items packed by `abi-v6` (no
//!   expansion).
//!
//! The gradient table starts from the plan table (seeded prefix, byte-exact)
//! and appends glyph-gradient stops in item order; the append dedupe map is
//! empty at seed time, so a duplicate of a plan stop appends at the tail and
//! multi-stop dedupe only applies among appended lists (M970/M304 R6).
//! Table metadata keeps the kernel contract (power-of-two capacity from 16
//! texels, version 1) — parity compares data bytes, stop count, used texels
//! and stopBase references, not builder width/version.
//!
//! All arithmetic is f64; f32 rounding happens once at the instance write.

use std::collections::HashMap;

use crate::gradient::{GradientStop, GradientTable};
use crate::plan::{Item, Stroke};
use crate::{
    clamp01, finite_or, write_f32, DEFAULT_UV, GRADIENT_TABLE_INITIAL_TEXELS,
    GRADIENT_TABLE_MAX_STOPS, INSTANCE_FLAG_GLYPH_GRADIENT_FILL, INSTANCE_FLAG_GLYPH_STROKE,
    INSTANCE_FLAG_GRADIENT_REPEAT, INSTANCE_FLAG_INSET_SHADOW, INSTANCE_FLAG_OUTER_SHADOW,
    INSTANCE_STRIDE_FLOATS, KIND_BOX, KIND_GLYPH, KIND_LINEAR_GRAD, KIND_RADIAL_GRAD, NO_CLIP,
    TEXT_META_TEXT_GRADIENT,
};

/// Per-item instance-range row stride in u32 words: `[instanceStart,
/// instanceCount]`.
pub const ITEM_INSTANCE_RANGE_STRIDE_U32: usize = 2;

/// JS `MAX_TEXT_SHADOW_BLUR_PX` (`src/air-render/batch.mjs`).
const MAX_TEXT_SHADOW_BLUR_PX: f64 = 256.0;
/// JS `TEXT_SHADOW_SPLAT_MIN_BLUR_PX`.
const TEXT_SHADOW_SPLAT_MIN_BLUR_PX: f64 = 0.5;
/// JS `MAX_TEXT_STROKE_WIDTH_PX`.
const MAX_TEXT_STROKE_WIDTH_PX: f64 = 1024.0;
/// `sdfRadius` default of `createInstanceFields` (M820: 1.0, not the legacy
/// 1.5 of `renderPlanItemToInstanceFields`).
const GLYPH_STROKE_SDF_RADIUS: f64 = 1.0;
/// `INSTANCE_FLAGS_KNOWN_MASK` (`src/air-render/shaders.mjs`).
const INSTANCE_FLAGS_KNOWN_MASK: u32 = 0x7ff;

/// One resolved text-shadow layer (f64 alpha already scaled by the glyph
/// item opacity, mirroring JS `scaledTextShadows`).
#[derive(Debug, Clone, PartialEq)]
pub struct S2iHaloLayer {
    pub x: f64,
    pub y: f64,
    pub blur: f64,
    pub color: [f64; 4],
}

/// Normalized glyph text-gradient data (mirror of the JS plan item
/// `textGradient` clone, minus `textGradientFrame`: the packed geometry frame
/// is the glyph rect `posSize`, the JS plan-item quirk).
#[derive(Debug, Clone, PartialEq)]
pub struct S2iGlyphGradient {
    pub radial: bool,
    pub repeating: bool,
    pub angle: f64,
    pub radius: Option<f64>,
    pub rx: Option<f64>,
    pub ry: Option<f64>,
    pub center_x: Option<f64>,
    pub center_y: Option<f64>,
    pub stops: Vec<GradientStop>,
}

/// Side-channel per-item data captured during the plan walk (feature
/// `abi-v7`): halo layers for glyph items with a text shadow, glyph gradient
/// data for glyph items with `TEXT_META_TEXT_GRADIENT`. Entries are recorded
/// in item order.
#[derive(Debug, Clone, Default)]
pub struct S2iSideData {
    pub halo: Vec<(usize, Vec<S2iHaloLayer>)>,
    pub glyph_gradients: Vec<(usize, S2iGlyphGradient)>,
}

/// Expanded kernel output stream: 44-float instances, per-item ranges,
/// expanded instance count and the combined gradient table.
#[derive(Debug)]
pub struct ExpandedStream {
    pub instances: Vec<f32>,
    pub ranges: Vec<u32>,
    pub instance_count: u32,
    pub grad_table: Option<GradientTable>,
}

fn round_f64(v: f64) -> f64 {
    if !v.is_finite() {
        return v;
    }
    (v + 0.5).floor()
}

fn canonical_bits(v: f64) -> u64 {
    if v == 0.0 {
        0
    } else {
        v.to_bits()
    }
}

/// `parseColor` array form: clamp01 per component, alpha defaults to 1.
fn normalize_color(raw: [f64; 4]) -> [f64; 4] {
    [
        clamp01(finite_or(raw[0], 0.0)),
        clamp01(finite_or(raw[1], 0.0)),
        clamp01(finite_or(raw[2], 0.0)),
        clamp01(finite_or(raw[3], 1.0)),
    ]
}

fn sanitize_flags(raw: f64) -> u32 {
    let n = finite_or(raw, 0.0);
    (n.max(0.0) + 0.5).floor() as u32 & INSTANCE_FLAGS_KNOWN_MASK
}

/// `textShadowGaussianTaps` (M1397): 24-tap normalized Gaussian splat kernel
/// (rings 2.0/12, 1.1/8, 0.5/4), `sigma = blur / 2`, per-tap alpha
/// `1 - (1 - a)^w`. Blur < 0.5 or alpha <= 0 collapses to one sharp tap.
fn text_shadow_splat_kernel() -> [(f64, f64, f64); 24] {
    // Exact f64 bit patterns of the JS `TEXT_SHADOW_SPLAT_KERNEL` (V8
    // Math.cos/sin/exp values normalized by their sum), so the Rust and JS
    // taps agree to the last bit and the f32 instance writes match exactly.
    [
        (f64::from_bits(0x3ffee8dd4748bf15), f64::from_bits(0x3fe0907dc1930690), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0x3ff6a09e667f3bcd), f64::from_bits(0x3ff6a09e667f3bcc), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0x3fe0907dc1930690), f64::from_bits(0x3ffee8dd4748bf15), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0xbfe0907dc1930692), f64::from_bits(0x3ffee8dd4748bf15), f64::from_bits(0x3f8d1b2e5c705cb8)),
        (f64::from_bits(0xbff6a09e667f3bcc), f64::from_bits(0x3ff6a09e667f3bcd), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0xbffee8dd4748bf14), f64::from_bits(0x3fe0907dc1930695), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0xbffee8dd4748bf16), f64::from_bits(0xbfe0907dc1930689), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0xbff6a09e667f3bce), f64::from_bits(0xbff6a09e667f3bcc), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0xbfe0907dc193068e), f64::from_bits(0xbffee8dd4748bf15), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0x3fe0907dc1930697), f64::from_bits(0xbffee8dd4748bf14), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0x3ff6a09e667f3bcb), f64::from_bits(0xbff6a09e667f3bce), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0x3ffee8dd4748bf15), f64::from_bits(0xbfe0907dc193068f), f64::from_bits(0x3f8d1b2e5c705cbd)),
        (f64::from_bits(0x3ff199999999999a), f64::from_bits(0x0000000000000000), f64::from_bits(0x3fad5c54e18d04ac)),
        (f64::from_bits(0x3fe8e3e170bf282f), f64::from_bits(0x3fe8e3e170bf282e), f64::from_bits(0x3fad5c54e18d04ac)),
        (f64::from_bits(0x3c9369f6d1c9986f), f64::from_bits(0x3ff199999999999a), f64::from_bits(0x3fad5c54e18d04ac)),
        (f64::from_bits(0xbfe8e3e170bf282e), f64::from_bits(0x3fe8e3e170bf282f), f64::from_bits(0x3fad5c54e18d04ac)),
        (f64::from_bits(0xbff199999999999a), f64::from_bits(0x3ca369f6d1c9986f), f64::from_bits(0x3fad5c54e18d04ac)),
        (f64::from_bits(0xbfe8e3e170bf2830), f64::from_bits(0xbfe8e3e170bf282e), f64::from_bits(0x3fad5c54e18d04aa)),
        (f64::from_bits(0xbcad1ef23aae64a5), f64::from_bits(0xbff199999999999a), f64::from_bits(0x3fad5c54e18d04ac)),
        (f64::from_bits(0x3fe8e3e170bf282d), f64::from_bits(0xbfe8e3e170bf2830), f64::from_bits(0x3fad5c54e18d04aa)),
        (f64::from_bits(0x3fd6a09e667f3bcd), f64::from_bits(0x3fd6a09e667f3bcc), f64::from_bits(0x3fb7b979bbc8d88e)),
        (f64::from_bits(0xbfd6a09e667f3bcc), f64::from_bits(0x3fd6a09e667f3bcd), f64::from_bits(0x3fb7b979bbc8d88e)),
        (f64::from_bits(0xbfd6a09e667f3bce), f64::from_bits(0xbfd6a09e667f3bcc), f64::from_bits(0x3fb7b979bbc8d88e)),
        (f64::from_bits(0x3fd6a09e667f3bcb), f64::from_bits(0xbfd6a09e667f3bce), f64::from_bits(0x3fb7b979bbc8d88e)),
    ]
}

struct Tap {
    dx: f64,
    dy: f64,
    alpha_factor: f64,
}

fn text_shadow_gaussian_taps(blur: f64, layer_alpha: f64) -> Vec<Tap> {
    let b = if blur.is_finite() && blur > 0.0 {
        blur.min(MAX_TEXT_SHADOW_BLUR_PX)
    } else {
        0.0
    };
    let a = clamp01(if layer_alpha.is_finite() { layer_alpha } else { 1.0 });
    if !(b >= TEXT_SHADOW_SPLAT_MIN_BLUR_PX) || !(a > 0.0) {
        return vec![Tap {
            dx: 0.0,
            dy: 0.0,
            alpha_factor: a,
        }];
    }
    let sigma = b * 0.5;
    let base = 1.0 - a;
    let mut taps = Vec::with_capacity(24);
    for (ux, uy, w) in text_shadow_splat_kernel() {
        let alpha_factor = clamp01(1.0 - base.powf(w));
        taps.push(Tap {
            dx: ux * sigma,
            dy: uy * sigma,
            alpha_factor,
        });
    }
    taps
}

/// `normalizeStops` (`src/air-render/batch.mjs`) applied to the glyph
/// gradient stops passed to `gradientTableBuilder.addStops`: explicit finite
/// offsets, first/last default 0/1, interior even distribution, then
/// clamp01 + non-decreasing (never reordered).
fn normalize_stops_for_table(stops: &[GradientStop]) -> Vec<(f64, [f64; 4])> {
    let n = stops.len();
    if n == 0 {
        return Vec::new();
    }
    let mut pos: Vec<Option<f64>> = stops
        .iter()
        .map(|s| if s.offset.is_finite() { Some(s.offset) } else { None })
        .collect();
    if pos[0].is_none() {
        pos[0] = Some(0.0);
    }
    if n > 1 && pos[n - 1].is_none() {
        pos[n - 1] = Some(1.0);
    }
    let mut i = 0usize;
    while i < n {
        if pos[i].is_some() {
            i += 1;
            continue;
        }
        let prev = i - 1;
        let mut next = i;
        while next < n && pos[next].is_none() {
            next += 1;
        }
        if next >= n {
            break;
        }
        let p0 = pos[prev].unwrap();
        let p1 = pos[next].unwrap();
        let span = (next - prev) as f64;
        for k in i..next {
            pos[k] = Some(p0 + ((p1 - p0) * ((k - prev) as f64)) / span);
        }
        i = next;
    }
    let mut prev_pos = 0.0f64;
    let mut out = Vec::with_capacity(n);
    for k in 0..n {
        let mut p = clamp01(finite_or(pos[k].unwrap_or(0.0), 0.0));
        if p < prev_pos {
            p = prev_pos;
        }
        if p == 0.0 {
            p = 0.0;
        }
        prev_pos = p;
        out.push((p, normalize_color(stops[k].color)));
    }
    out
}

fn stops_key(list: &[(f64, [f64; 4])]) -> Vec<u64> {
    let mut key = Vec::with_capacity(list.len() * 5);
    for (offset, color) in list {
        key.push(canonical_bits(*offset));
        key.push(canonical_bits(color[0]));
        key.push(canonical_bits(color[1]));
        key.push(canonical_bits(color[2]));
        key.push(canonical_bits(color[3]));
    }
    key
}

fn next_power_of_two(n: usize) -> usize {
    let mut p = 1usize;
    while p < n {
        p <<= 1;
    }
    p
}

/// Gradient table append state: seeded with the plan table stops verbatim at
/// indices `[0..N)`, then appends glyph-gradient stops with an EMPTY dedupe
/// map (M970): a duplicate of a seeded stop appends at the tail, multi-stop
/// dedupe only applies among appended lists.
struct GradAppend {
    data: Vec<f32>,
    stop_count: usize,
    map: HashMap<Vec<u64>, usize>,
}

impl GradAppend {
    fn from_plan(plan: Option<&GradientTable>) -> Self {
        match plan {
            Some(table) if table.stop_count > 0 => GradAppend {
                data: table.data.clone(),
                stop_count: table.stop_count as usize,
                map: HashMap::new(),
            },
            _ => GradAppend {
                data: Vec::new(),
                stop_count: 0,
                map: HashMap::new(),
            },
        }
    }

    fn ensure_capacity(&mut self, needed_texels: usize) {
        let current_texels = self.data.len() / 4;
        if self.data.is_empty() {
            let cap = next_power_of_two(GRADIENT_TABLE_INITIAL_TEXELS.max(needed_texels));
            self.data = vec![0.0f32; cap * 4];
            return;
        }
        if needed_texels > current_texels {
            let new_cap = next_power_of_two(needed_texels.max(current_texels * 2));
            let mut grown = vec![0.0f32; new_cap * 4];
            grown[..self.data.len()].copy_from_slice(&self.data);
            self.data = grown;
        }
    }

    fn add_stops(&mut self, stops: &[(f64, [f64; 4])]) -> (u32, u32) {
        let list = &stops[..stops.len().min(GRADIENT_TABLE_MAX_STOPS)];
        if list.is_empty() {
            return (0, 0);
        }
        let key = stops_key(list);
        if let Some(&base) = self.map.get(&key) {
            return (base as u32, list.len() as u32);
        }
        let needed_texels = (self.stop_count + list.len()) * 2;
        self.ensure_capacity(needed_texels);
        let stop_base = self.stop_count;
        for (j, (offset, color)) in list.iter().enumerate() {
            let base = (stop_base + j) * 8;
            let values = [
                color[0], color[1], color[2], color[3], *offset, 0.0, 0.0, 0.0,
            ];
            for k in 0..8 {
                self.data[base + k] = values[k] as f32;
            }
        }
        self.stop_count += list.len();
        self.map.insert(key, stop_base);
        (stop_base as u32, list.len() as u32)
    }

    fn build(self) -> Option<GradientTable> {
        if self.stop_count == 0 {
            return None;
        }
        let width = (self.data.len() / 4) as u32;
        Some(GradientTable {
            data: self.data,
            stop_count: self.stop_count as u32,
            used_texels: (self.stop_count * 2) as u32,
            width,
            version: 1,
        })
    }
}

struct Geom {
    mode: u32,
    color: [f64; 4],
}

/// `glyphGradientFrameGeometry` (`src/air-render/batch.mjs`): CPU mirror of
/// `glyphGradientPremul`. Linear: CSS angle over the frame, center = frame
/// center, `len = |w sin| + |h cos|`. Radial: explicit rx/ry/radius when
/// positive, else farthest-corner.
fn glyph_gradient_frame_geometry(g: &S2iGlyphGradient, frame: [f64; 4]) -> Option<Geom> {
    let fx = finite_or(frame[0], f64::NAN);
    let fy = finite_or(frame[1], f64::NAN);
    let fw = finite_or(frame[2], f64::NAN);
    let fh = finite_or(frame[3], f64::NAN);
    if ![fx, fy, fw, fh].iter().all(|v| v.is_finite()) || !(fw > 0.0) || !(fh > 0.0) {
        return None;
    }
    let cx = fx + fw / 2.0;
    let cy = fy + fh / 2.0;
    if g.radial {
        let off_x = g.center_x.filter(|v| v.is_finite()).unwrap_or(0.0);
        let off_y = g.center_y.filter(|v| v.is_finite()).unwrap_or(0.0);
        let mut rx = g.rx.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(f64::NAN);
        let mut ry = g.ry.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(f64::NAN);
        if !rx.is_finite() && !ry.is_finite() {
            if let Some(r) = g.radius {
                if r.is_finite() && r > 0.0 {
                    rx = r;
                    ry = r;
                }
            }
        }
        if !rx.is_finite() || !ry.is_finite() {
            let dx_l = (fw / 2.0 + off_x).max(0.0);
            let dx_r = (fw / 2.0 - off_x).max(0.0);
            let dy_t = (fh / 2.0 + off_y).max(0.0);
            let dy_b = (fh / 2.0 - off_y).max(0.0);
            let base_rx = if !rx.is_finite() { dx_l.max(dx_r) } else { rx };
            let base_ry = if !ry.is_finite() { dy_t.max(dy_b) } else { ry };
            let s_rx = if base_rx > 0.0 { base_rx } else { 1.0 };
            let s_ry = if base_ry > 0.0 { base_ry } else { 1.0 };
            let k = (dx_l / s_rx)
                .hypot(dy_t / s_ry)
                .max((dx_l / s_rx).hypot(dy_b / s_ry))
                .max((dx_r / s_rx).hypot(dy_t / s_ry))
                .max((dx_r / s_rx).hypot(dy_b / s_ry));
            if !rx.is_finite() {
                rx = base_rx * k;
            }
            if !ry.is_finite() {
                ry = base_ry * k;
            }
        }
        let rx = rx.max(0.0001);
        let ry = ry.max(0.0001);
        Some(Geom {
            mode: 1,
            color: [cx + off_x, cy + off_y, rx, ry],
        })
    } else {
        let angle = finite_or(g.angle, 180.0);
        let rad = (angle * std::f64::consts::PI) / 180.0;
        let len = (fw * rad.sin()).abs() + (fh * rad.cos()).abs();
        if !(len > 0.0) || !len.is_finite() {
            return None;
        }
        Some(Geom {
            mode: 0,
            color: [cx, cy, angle, len],
        })
    }
}

/// One instance to pack: a plan item clone plus the expansion overrides that
/// `createInstanceFields` reads on derived copies (`aPosSize` / `aMatLoc2`
/// verbatim overrides) and the optional glyph gradient payload.
struct Derived<'a> {
    item: Item,
    pos_override: Option<[f64; 4]>,
    mat2_override: Option<[f64; 4]>,
    gradient: Option<&'a S2iGlyphGradient>,
}

impl<'a> Derived<'a> {
    fn identity(item: &Item) -> Derived<'a> {
        Derived {
            item: item.clone(),
            pos_override: None,
            mat2_override: None,
            gradient: None,
        }
    }
}

/// Pack one derived spec into the 44-float contract order, mirroring
/// `createInstanceFields` for plan-shape items (`planShape === true`: the
/// item carries `role`, `extra` and an array `rect`), including the M820
/// glyph gradient fill and its gradient-table append.
fn pack_derived(d: &Derived<'_>, grad: &mut GradAppend) -> [f64; INSTANCE_STRIDE_FLOATS] {
    let item = &d.item;
    let pos_raw = d.pos_override.unwrap_or(item.rect);
    let pos = [
        finite_or(pos_raw[0], 0.0),
        finite_or(pos_raw[1], 0.0),
        finite_or(pos_raw[2], 0.0),
        finite_or(pos_raw[3], 0.0),
    ];
    let kind = round_f64(finite_or(item.kind, KIND_BOX));
    let mat1 = [
        finite_or(item.matrix[0], 1.0),
        finite_or(item.matrix[1], 0.0),
        finite_or(item.matrix[2], 0.0),
        finite_or(item.matrix[3], 1.0),
    ];
    let origin = item.transform_origin.unwrap_or([0.0, 0.0]);
    let mat2 = d.mat2_override.unwrap_or([
        finite_or(item.matrix[4], 0.0),
        finite_or(item.matrix[5], 0.0),
        finite_or(origin[0], 0.0),
        finite_or(origin[1], 0.0),
    ]);
    let mut radius = [
        finite_or(item.radius[0], 0.0).max(0.0),
        finite_or(item.radius[1], 0.0).max(0.0),
        finite_or(item.radius[2], 0.0).max(0.0),
        finite_or(item.radius[3], 0.0).max(0.0),
    ];
    let ry_src = item.radius_y.unwrap_or(item.radius);
    let mut radius_y = [
        finite_or(ry_src[0], 0.0).max(0.0),
        finite_or(ry_src[1], 0.0).max(0.0),
        finite_or(ry_src[2], 0.0).max(0.0),
        finite_or(ry_src[3], 0.0).max(0.0),
    ];
    let mut flags = sanitize_flags(item.flags as f64);
    let mut a_color = normalize_color(item.color);
    let border_width = finite_or(item.border_width, 0.0).max(0.0);
    let mut a_extra: [f64; 4];
    let shadow_flags = flags & (INSTANCE_FLAG_OUTER_SHADOW | INSTANCE_FLAG_INSET_SHADOW) != 0;
    if let Some(explicit) = item.a_extra {
        a_extra = [
            finite_or(explicit[0], 0.0),
            finite_or(explicit[1], 0.0),
            finite_or(explicit[2], 0.0),
            finite_or(explicit[3], 0.0),
        ];
    } else if shadow_flags {
        // createInstanceFields shadow branch: plan shadow items keep their
        // `extra = [blur, spread, offsetX, offsetY]` slots verbatim.
        a_extra = [
            finite_or(item.extra[0], 0.0),
            finite_or(item.extra[1], 0.0),
            finite_or(item.extra[2], 0.0),
            finite_or(item.extra[3], 0.0),
        ];
    } else if kind == KIND_BOX || kind == 0.0 {
        a_extra = [finite_or(item.extra[0], 0.0).max(0.0), 0.0, 0.0, 0.0];
    } else if kind == KIND_LINEAR_GRAD {
        let angle = finite_or(item.extra[0], 180.0);
        let stop_base = round_f64(finite_or(item.extra[1], 0.0)).max(0.0);
        let stop_count = round_f64(finite_or(item.extra[2], 0.0)).clamp(0.0, 64.0);
        let bw = finite_or(item.extra[3], border_width).max(0.0);
        a_extra = [angle, stop_base, stop_count, bw];
    } else if kind == KIND_RADIAL_GRAD {
        let rx = finite_or(item.extra[0], pos[2] * 0.5).max(0.0001);
        let ry = finite_or(item.extra[1], pos[3] * 0.5).max(0.0001);
        let cx = finite_or(item.extra[2], 0.0);
        let cy = finite_or(item.extra[3], 0.0);
        a_extra = [rx, ry, cx, cy];
    } else if kind == crate::s2f::KIND_CONIC_GRAD {
        let from = finite_or(item.extra[0], 0.0);
        let cx = finite_or(item.extra[1], pos[2] * 0.5);
        let cy = finite_or(item.extra[2], pos[3] * 0.5);
        let bw = finite_or(item.extra[3], border_width).max(0.0);
        a_extra = [from, cx, cy, bw];
    } else {
        a_extra = [0.0; 4];
    }
    let mut a_border = normalize_color(item.border_color);
    let a_clip = match item.clip_rect {
        Some(c) => [
            finite_or(c[0], 0.0),
            finite_or(c[1], 0.0),
            finite_or(c[2], -1.0),
            finite_or(c[3], 0.0),
        ],
        None => NO_CLIP,
    };
    let a_uv = if kind == KIND_RADIAL_GRAD || kind == crate::s2f::KIND_CONIC_GRAD {
        let uvr = item.uv_rect.unwrap_or([0.0; 4]);
        let stop_base = round_f64(finite_or(uvr[0], 0.0)).max(0.0);
        let stop_count = round_f64(finite_or(uvr[1], 0.0)).clamp(0.0, 64.0);
        [
            stop_base,
            stop_count,
            finite_or(uvr[2], 0.0),
            finite_or(uvr[3], 0.0),
        ]
    } else {
        let uv_src = item.uv_rect.or(item.glyph_uvs);
        match uv_src {
            Some(uv) => [
                finite_or(uv[0], 0.0),
                finite_or(uv[1], 0.0),
                finite_or(uv[2], 1.0),
                finite_or(uv[3], 1.0),
            ],
            None => DEFAULT_UV,
        }
    };

    if kind == KIND_GLYPH {
        // M613/M629 text stroke (createInstanceFields semantics: sdfRadius
        // default 1.0, width clamp 1024, shadow bits win).
        if let Some(stroke) = item.text_stroke.as_ref() {
            let w_raw = finite_or(stroke.width, f64::NAN);
            let stroke_w = if w_raw.is_finite() && w_raw > 0.0 {
                w_raw
            } else {
                0.0
            };
            let sc = normalize_color(stroke.color);
            let has_shadow_flag = (flags & (INSTANCE_FLAG_OUTER_SHADOW | INSTANCE_FLAG_INSET_SHADOW))
                != 0;
            if stroke_w > 0.0 && sc[3] > 0.0 && !has_shadow_flag {
                flags |= INSTANCE_FLAG_GLYPH_STROKE;
                a_extra = [
                    stroke_w.min(MAX_TEXT_STROKE_WIDTH_PX),
                    GLYPH_STROKE_SDF_RADIUS,
                    0.0,
                    0.0,
                ];
                a_border = sc;
            }
        }
        // M660 pack-time reconciliation.
        if (flags & INSTANCE_FLAG_GLYPH_STROKE) != 0 {
            let has_shadow_bit =
                (flags & (INSTANCE_FLAG_OUTER_SHADOW | INSTANCE_FLAG_INSET_SHADOW)) != 0;
            let packed_width = finite_or(a_extra[0], 0.0);
            let packed_alpha = finite_or(a_border[3], 0.0);
            if has_shadow_bit || !(packed_width > 0.0) || !(packed_alpha > 0.0) {
                flags &= !INSTANCE_FLAG_GLYPH_STROKE;
            }
        }
        // M820 gradient-through-glyph fill (background-clip:text).
        if let Some(g) = d.gradient {
            let geom = glyph_gradient_frame_geometry(g, pos);
            if let Some(geom) = geom {
                let stops = normalize_stops_for_table(&g.stops);
                let stop_count = stops.len().min(GRADIENT_TABLE_MAX_STOPS);
                if stop_count > 0 {
                    let (stop_base, _) = grad.add_stops(&stops);
                    flags |= INSTANCE_FLAG_GLYPH_GRADIENT_FILL;
                    if g.repeating {
                        flags |= INSTANCE_FLAG_GRADIENT_REPEAT;
                    }
                    a_color = geom.color;
                    radius = [stop_base as f64, stop_count as f64, geom.mode as f64, 0.0];
                    radius_y = [0.0; 4];
                }
            }
            if (flags & INSTANCE_FLAG_GLYPH_GRADIENT_FILL) != 0 {
                let has_shadow_bit =
                    (flags & (INSTANCE_FLAG_OUTER_SHADOW | INSTANCE_FLAG_INSET_SHADOW)) != 0;
                let packed_count = radius[1];
                let packed_mode = radius[2];
                let packed_len = a_color[3];
                if has_shadow_bit
                    || !(packed_count > 0.0)
                    || !(packed_mode == 0.0 || packed_mode == 1.0)
                    || !(packed_len > 0.0)
                {
                    flags &= !INSTANCE_FLAG_GLYPH_GRADIENT_FILL;
                    flags &= !INSTANCE_FLAG_GRADIENT_REPEAT;
                }
            }
        }
    }

    let tex_page = round_f64(finite_or(item.tex_or_atlas_page, 0.0)).max(0.0);
    let aux = round_f64(finite_or(item.aux_handle, -1.0));
    let mut out = [0.0f64; INSTANCE_STRIDE_FLOATS];
    out[0..4].copy_from_slice(&pos);
    out[4..8].copy_from_slice(&mat1);
    out[8..12].copy_from_slice(&mat2);
    out[12..16].copy_from_slice(&radius);
    out[16..20].copy_from_slice(&a_color);
    out[20] = kind;
    out[21] = tex_page;
    out[22] = aux;
    out[23] = flags as f64;
    out[24..28].copy_from_slice(&a_extra);
    out[28..32].copy_from_slice(&a_border);
    out[32..36].copy_from_slice(&a_clip);
    out[36..40].copy_from_slice(&a_uv);
    out[40..44].copy_from_slice(&radius_y);
    out
}

/// Per-side solid border strip geometry mirroring `expandPerSideBorderSpecs`
/// (`[fill, top, bottom, left, right]`, clamped bands, radii split).
struct Strip {
    rect: [f64; 4],
    radius: [f64; 4],
    radius_y: [f64; 4],
}

fn per_side_strips(item: &Item) -> Option<([f64; 4], Vec<Strip>)> {
    if item.kind != KIND_BOX && item.kind != 0.0 {
        return None;
    }
    let raw = item.border_widths?;
    let widths = [
        finite_or(raw[0], 0.0).max(0.0),
        finite_or(raw[1], 0.0).max(0.0),
        finite_or(raw[2], 0.0).max(0.0),
        finite_or(raw[3], 0.0).max(0.0),
    ];
    let [top_w, right_w, bottom_w, left_w] = widths;
    if top_w == right_w && right_w == bottom_w && bottom_w == left_w {
        return None;
    }
    if !(top_w > 0.0) && !(right_w > 0.0) && !(bottom_w > 0.0) && !(left_w > 0.0) {
        return None;
    }
    let guard_mask = INSTANCE_FLAG_OUTER_SHADOW | INSTANCE_FLAG_INSET_SHADOW;
    if item.flags & guard_mask != 0 {
        return None;
    }
    let rect = item.rect;
    if !(rect[2] > 0.0) || !(rect[3] > 0.0) {
        return None;
    }
    let radii = [
        finite_or(item.radius[0], 0.0).max(0.0),
        finite_or(item.radius[1], 0.0).max(0.0),
        finite_or(item.radius[2], 0.0).max(0.0),
        finite_or(item.radius[3], 0.0).max(0.0),
    ];
    let ry_src = item.radius_y.unwrap_or(item.radius);
    let radii_y = [
        finite_or(ry_src[0], 0.0).max(0.0),
        finite_or(ry_src[1], 0.0).max(0.0),
        finite_or(ry_src[2], 0.0).max(0.0),
        finite_or(ry_src[3], 0.0).max(0.0),
    ];
    let [bx, by, bw, bh] = rect;
    let top_band = top_w.min(bh);
    let bottom_band = bottom_w.min(bh - top_band).max(0.0);
    let side_h = (bh - top_band - bottom_band).max(0.0);
    let left_band = left_w.min(bw);
    let right_band = right_w.min((bw - left_band).max(0.0));
    let mut strips: Vec<Strip> = Vec::with_capacity(4);
    if top_w > 0.0 && top_band > 0.0 && bw > 0.0 && top_band > 0.0 {
        strips.push(Strip {
            rect: [bx, by, bw, top_band],
            radius: [radii[0], radii[1], 0.0, 0.0],
            radius_y: [radii_y[0], radii_y[1], 0.0, 0.0],
        });
    }
    if bottom_w > 0.0 && bottom_band > 0.0 && bw > 0.0 {
        strips.push(Strip {
            rect: [bx, by + bh - bottom_band, bw, bottom_band],
            radius: [0.0, 0.0, radii[2], radii[3]],
            radius_y: [0.0, 0.0, radii_y[2], radii_y[3]],
        });
    }
    if left_w > 0.0 && left_band > 0.0 && side_h > 0.0 {
        strips.push(Strip {
            rect: [bx, by + top_band, left_band, side_h],
            radius: [0.0; 4],
            radius_y: [0.0; 4],
        });
    }
    if right_w > 0.0 && right_band > 0.0 && side_h > 0.0 {
        strips.push(Strip {
            rect: [bx + bw - right_band, by + top_band, right_band, side_h],
            radius: [0.0; 4],
            radius_y: [0.0; 4],
        });
    }
    if strips.is_empty() {
        return None;
    }
    Some((widths, strips))
}

fn glyph_halo_expansion<'a>(
    item: &Item,
    layers: &'a [S2iHaloLayer],
) -> Vec<Derived<'a>> {
    let fill_alpha = clamp01(finite_or(item.color[3], 0.0));
    let has_paintable_stroke = item
        .text_stroke
        .as_ref()
        .map(|s| {
            let w = finite_or(s.width, f64::NAN);
            w.is_finite() && w > 0.0 && normalize_color(s.color)[3] > 0.0
        })
        .unwrap_or(false);
    if !(fill_alpha > 0.0) && !has_paintable_stroke {
        return vec![Derived::identity(item)];
    }
    let halo_factor = if fill_alpha > 0.0 { fill_alpha } else { 1.0 };
    let [bx, by, bw, bh] = item.rect;
    let mut out: Vec<Derived<'a>> = Vec::new();
    for layer in layers.iter().rev() {
        let layer_alpha = layer.color[3] * halo_factor;
        for tap in text_shadow_gaussian_taps(layer.blur, layer_alpha) {
            let mut copy = item.clone();
            copy.text_stroke = None;
            copy.flags = sanitize_flags(item.flags as f64)
                & !(INSTANCE_FLAG_GLYPH_STROKE
                    | INSTANCE_FLAG_GLYPH_GRADIENT_FILL
                    | INSTANCE_FLAG_GRADIENT_REPEAT);
            copy.a_extra = None;
            copy.radius = [0.0; 4];
            copy.radius_y = None;
            copy.color = [
                layer.color[0],
                layer.color[1],
                layer.color[2],
                clamp01(tap.alpha_factor),
            ];
            copy.rect = [bx + layer.x + tap.dx, by + layer.y + tap.dy, bw, bh];
            out.push(Derived {
                item: copy,
                pos_override: None,
                mat2_override: None,
                gradient: None,
            });
        }
    }
    out.push(Derived {
        item: item.clone(),
        pos_override: None,
        mat2_override: None,
        gradient: None,
    });
    out
}

/// `expandGlyphStrokeSpecs` / `buildHollowStrokeCopy`: a visible-fill glyph
/// with a paintable stroke expands to `[hollow copy, fill]`.
fn glyph_stroke_split<'a>(item: &Item) -> Option<Derived<'a>> {
    let stroke = item.text_stroke.as_ref()?;
    let w_raw = finite_or(stroke.width, f64::NAN);
    if !(w_raw.is_finite() && w_raw > 0.0) {
        return None;
    }
    let color = normalize_color(stroke.color);
    if !(color[3] > 0.0) {
        return None;
    }
    if item.flags & (INSTANCE_FLAG_OUTER_SHADOW | INSTANCE_FLAG_INSET_SHADOW) != 0 {
        return None;
    }
    let fill_alpha = clamp01(finite_or(item.color[3], 0.0));
    if !(fill_alpha > 0.0) {
        return None;
    }
    let mut hollow = item.clone();
    hollow.text_stroke = Some(Stroke {
        width: w_raw.min(MAX_TEXT_STROKE_WIDTH_PX),
        color,
    });
    hollow.flags &= !(INSTANCE_FLAG_GLYPH_GRADIENT_FILL | INSTANCE_FLAG_GRADIENT_REPEAT);
    hollow.color = [0.0, 0.0, 0.0, 0.0];
    hollow.a_extra = None;
    hollow.radius_y = None;
    Some(Derived {
        item: hollow,
        pos_override: None,
        mat2_override: None,
        gradient: None,
    })
}

fn per_side_expansion<'a>(item: &Item) -> Option<Vec<Derived<'a>>> {
    let (_, strips) = per_side_strips(item)?;
    let [bx, by, _bw, _bh] = item.rect;
    let box_mat1 = [
        finite_or(item.matrix[0], 1.0),
        finite_or(item.matrix[1], 0.0),
        finite_or(item.matrix[2], 0.0),
        finite_or(item.matrix[3], 1.0),
    ];
    let origin = item.transform_origin.unwrap_or([0.0, 0.0]);
    let box_mat2 = [
        finite_or(item.matrix[4], 0.0),
        finite_or(item.matrix[5], 0.0),
        finite_or(origin[0], 0.0),
        finite_or(origin[1], 0.0),
    ];
    let box_pos = [
        finite_or(item.rect[0], 0.0),
        finite_or(item.rect[1], 0.0),
        finite_or(item.rect[2], 0.0),
        finite_or(item.rect[3], 0.0),
    ];
    let paint_color = normalize_color(item.border_color);
    let mut fill = item.clone();
    fill.border_widths = None;
    fill.border_width = 0.0;
    fill.extra = [
        0.0,
        finite_or(item.extra[1], 0.0),
        finite_or(item.extra[2], 0.0),
        finite_or(item.extra[3], 0.0),
    ];
    if let Some(a) = item.a_extra {
        fill.a_extra = Some([
            0.0,
            finite_or(a[1], 0.0),
            finite_or(a[2], 0.0),
            finite_or(a[3], 0.0),
        ]);
    }
    let mut out: Vec<Derived<'a>> = Vec::with_capacity(1 + strips.len());
    out.push(Derived {
        item: fill.clone(),
        pos_override: None,
        mat2_override: None,
        gradient: None,
    });
    for strip in strips {
        let dx = strip.rect[0] - bx;
        let dy = strip.rect[1] - by;
        let strip_pos = [
            box_pos[0] + box_mat1[0] * dx + box_mat1[2] * dy,
            box_pos[1] + box_mat1[1] * dx + box_mat1[3] * dy,
            strip.rect[2],
            strip.rect[3],
        ];
        let mut copy = fill.clone();
        copy.kind = KIND_BOX;
        copy.rect = strip.rect;
        copy.radius = strip.radius;
        copy.radius_y = Some(strip.radius_y);
        copy.color = paint_color;
        copy.extra = [0.0; 4];
        copy.a_extra = Some([0.0; 4]);
        copy.border_width = 0.0;
        copy.border_color = [0.0, 0.0, 0.0, 0.0];
        copy.transform_origin = None;
        out.push(Derived {
            item: copy,
            pos_override: Some(strip_pos),
            mat2_override: Some(box_mat2),
            gradient: None,
        });
    }
    Some(out)
}

fn expansion_for<'a>(
    item: &Item,
    halo: Option<&'a [S2iHaloLayer]>,
    gradient: Option<&'a S2iGlyphGradient>,
) -> Vec<Derived<'a>> {
    if item.kind == KIND_GLYPH {
        if let Some(layers) = halo {
            if !layers.is_empty() {
                let mut out = glyph_halo_expansion(item, layers);
                if let Some(last) = out.last_mut() {
                    last.gradient = gradient;
                }
                return out;
            }
        }
        let fill = Derived {
            item: item.clone(),
            pos_override: None,
            mat2_override: None,
            gradient,
        };
        if let Some(hollow) = glyph_stroke_split(item) {
            return vec![hollow, fill];
        }
        return vec![fill];
    }
    if let Some(expanded) = per_side_expansion(item) {
        return expanded;
    }
    vec![Derived::identity(item)]
}

/// Expand the plan items into the kernel-expanded instance stream and build
/// the per-item instance-range table plus the combined gradient table.
pub fn expand_stream(
    items: &[Item],
    plan_grad: Option<&GradientTable>,
    side: &S2iSideData,
) -> ExpandedStream {
    let mut halo_map: HashMap<usize, &[S2iHaloLayer]> = HashMap::new();
    for (index, layers) in side.halo.iter() {
        halo_map.insert(*index, layers.as_slice());
    }
    let mut grad_map: HashMap<usize, &S2iGlyphGradient> = HashMap::new();
    for (index, g) in side.glyph_gradients.iter() {
        grad_map.insert(*index, g);
    }
    let mut grad = GradAppend::from_plan(plan_grad);
    let mut instances: Vec<f32> = Vec::new();
    let mut ranges: Vec<u32> = Vec::with_capacity(items.len() * ITEM_INSTANCE_RANGE_STRIDE_U32);
    for (index, item) in items.iter().enumerate() {
        let start = (instances.len() / INSTANCE_STRIDE_FLOATS) as u32;
        let halo = halo_map.get(&index).copied();
        let gradient = if item.kind == KIND_GLYPH
            && (item.text_meta & TEXT_META_TEXT_GRADIENT) != 0
        {
            grad_map.get(&index).copied()
        } else {
            None
        };
        let specs = expansion_for(item, halo, gradient);
        for spec in specs.iter() {
            let fields = pack_derived(spec, &mut grad);
            let base = instances.len();
            instances.resize(base + INSTANCE_STRIDE_FLOATS, 0.0);
            for (i, value) in fields.iter().enumerate() {
                instances[base + i] = write_f32(*value);
            }
        }
        let count = (instances.len() / INSTANCE_STRIDE_FLOATS) as u32 - start;
        ranges.push(start);
        ranges.push(count);
    }
    let instance_count = (instances.len() / INSTANCE_STRIDE_FLOATS) as u32;
    ExpandedStream {
        instances,
        ranges,
        instance_count,
        grad_table: grad.build(),
    }
}

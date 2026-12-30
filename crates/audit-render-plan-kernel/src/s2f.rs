//! M378 S2f render kernel slice — Cargo feature `abi-v6`.
//!
//! Adds the S2f families on top of the `abi-v5` surface:
//!
//! - **Conic gradients** (UST1 gradient kinds 3 / 6) emit one `KIND_CONIC_GRAD`
//!   (10) item with `extra = [fromAngleDeg, centerX, centerY, 0]` and
//!   `uvRect = [stopBase, stopCount, 0, 0]` (radial slot discipline). The
//!   M974 approximation is pinned: repeating-conic paints one sweep
//!   (`flags = 0`) and the stop list goes through the non-repeating
//!   `resolveGradientStopOffsets` fixup (clamped `[0, 1]`, forward clamp),
//!   matching the JS runtime item (`conicPlanItemFromLinear` reads the
//!   normalized item stops, not `fixupConicStops`). Conic stop length units
//!   stay omitted positions exactly like JS `conicStopOffset` (only `%` /
//!   angle positions fold to fractions).
//! - **Repeating tiled / clipped layers**: the full JS
//!   `emitPreparedGradientLayer` branch order — `sliceCycleWindow` clipped
//!   ramps (period >= 1 with stops outside `[0, 1]`) and
//!   `planRepeatingGradientTiles` axis-aligned linear tiles (period < 1),
//!   including the tile budget (`max_gradient_repeat_tiles`), cycle-aligned
//!   shared stop list and per-tile `sliceCycleWindow` remainder slices.
//!   Feature codes 19 / 22 / 23 are retired under `abi-v6`.
//! - **Unit / context resolution**: layer stop lengths resolve `em` (element
//!   font size from style words 75/76), `rem` (session root font size),
//!   `vw` / `vh` (session viewport) via [`GradientContext`]; `ch` and the
//!   decomposed `linear` calc unit stay unresolved (`length_unresolved`, JS
//!   `resolveGradientLengthPx` returns null). Conic center axes resolve the
//!   same units plus `ch` = `0.5 * fontSize` (JS `resolveChBase` fallback) and
//!   `linear` = `pct * axis / 100 + pxTerm`.
//! - **Background-layer info output table** (`air_render_bg_layer_info_*`,
//!   stride 12 f32): one row per emitted backgroundLayers gradient item in
//!   item order carrying `[itemIndex, nodeId, layerIndex, layerCount,
//!   paintCode, repeatCode, fallbackCode, tileIndex, tileCount, pseudoCode,
//!   layerTypeCode, 0]`, mirroring the JS `plan.backgroundLayers` mirror
//!   fields (`paint`, `gradientRepeat`, `gradientFallback`, `tileCount`).
//!
//! The kernel item row stride stays 72 f32; item words 70/71 stay untouched.
//! `air_render_abi_version()` stays 3 (additive feature-gated exports).

use crate::gradient::{
    gradient_color_at, radial_geometry_of, resolve_gradient_stop_offsets, GradientKind,
    GradientStop, NormalizedGradient,
};
use crate::side_tables::{
    fill_repeating_stop_positions, linear_gradient_line_length, normalize_gradient_angle,
    RowResolveError,
};
use crate::{clamp01, finite_or};

/// `CONTRACT_KIND.CONIC_GRAD` (M900): conic gradient item kind.
pub const KIND_CONIC_GRAD: f64 = 10.0;

/// Default build-wide root font size (JS `DEFAULT_ROOT_FONT_SIZE`).
pub const DEFAULT_ROOT_FONT_SIZE: f64 = 16.0;
/// Default repeating-gradient tile budget (JS `DEFAULT_GRADIENT_REPEAT_MAX_TILES`).
pub const DEFAULT_MAX_GRADIENT_REPEAT_TILES: u32 = 512;
/// Maximum repeating-gradient tile budget (JS `MAX_GRADIENT_REPEAT_MAX_TILES`).
pub const MAX_GRADIENT_REPEAT_TILES: u32 = 4096;
/// `GRADIENT_REPEAT_EPSILON` from `src/air-runtime/render-plan.mjs`.
pub const GRADIENT_REPEAT_EPSILON: f64 = 1e-9;

/// Background-layer info output table row stride in f32 words (48 B).
pub const BG_LAYER_INFO_STRIDE_FLOATS: usize = 12;
pub const BG_LAYER_INFO_OFF_ITEM_INDEX: usize = 0;
pub const BG_LAYER_INFO_OFF_NODE_ID: usize = 1;
pub const BG_LAYER_INFO_OFF_LAYER_INDEX: usize = 2;
pub const BG_LAYER_INFO_OFF_LAYER_COUNT: usize = 3;
pub const BG_LAYER_INFO_OFF_PAINT: usize = 4;
pub const BG_LAYER_INFO_OFF_REPEAT: usize = 5;
pub const BG_LAYER_INFO_OFF_FALLBACK: usize = 6;
pub const BG_LAYER_INFO_OFF_TILE_INDEX: usize = 7;
pub const BG_LAYER_INFO_OFF_TILE_COUNT: usize = 8;
pub const BG_LAYER_INFO_OFF_PSEUDO: usize = 9;
pub const BG_LAYER_INFO_OFF_LAYER_TYPE: usize = 10;
pub const BG_LAYER_INFO_OFF_RESERVED: usize = 11;

/// JS mirror `paint` codes: 1 single, 2 tiles, 3 fallback, 4 scaled.
pub const BG_PAINT_SINGLE: u32 = 1;
pub const BG_PAINT_TILES: u32 = 2;
pub const BG_PAINT_FALLBACK: u32 = 3;
pub const BG_PAINT_SCALED: u32 = 4;

/// JS mirror `gradientRepeat` codes: 0 none (non-repeating), 1 single
/// (`inBoxOrdered` repeating item), 2 clipped, 3 tiles, 4 fallback, 5 scaled.
pub const BG_REPEAT_NONE: u32 = 0;
pub const BG_REPEAT_SINGLE: u32 = 1;
pub const BG_REPEAT_CLIPPED: u32 = 2;
pub const BG_REPEAT_TILES: u32 = 3;
pub const BG_REPEAT_FALLBACK: u32 = 4;
pub const BG_REPEAT_SCALED: u32 = 5;

/// JS mirror `gradientFallback` reason codes: 0 none, 1 length-stop-unresolved,
/// 2 zero-period, 3 cycle-phase, 4 angled-repeating, 5 rounded-corners,
/// 6 tile-budget.
pub const BG_FALLBACK_NONE: u32 = 0;
pub const BG_FALLBACK_LENGTH_STOP_UNRESOLVED: u32 = 1;
pub const BG_FALLBACK_ZERO_PERIOD: u32 = 2;
pub const BG_FALLBACK_CYCLE_PHASE: u32 = 3;
pub const BG_FALLBACK_ANGLED_REPEATING: u32 = 4;
pub const BG_FALLBACK_ROUNDED_CORNERS: u32 = 5;
pub const BG_FALLBACK_TILE_BUDGET: u32 = 6;

/// Background-layer info `layerTypeCode`: 1 gradient (url/image layers keep
/// reporting through the abi-v5 image-item table).
pub const BG_LAYER_TYPE_GRADIENT: u32 = 1;

/// Gradient unit / context inputs (feature `abi-v6`): element font size from
/// style words 75/76, session root font size + tile budget
/// (`air_render_set_context`), and the session viewport (`air_render_set_viewport`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GradientContext {
    pub font_size: f64,
    pub root_font_size: f64,
    pub viewport_w: f64,
    pub viewport_h: f64,
    pub max_gradient_repeat_tiles: u32,
}

impl Default for GradientContext {
    fn default() -> Self {
        GradientContext {
            font_size: 16.0,
            root_font_size: DEFAULT_ROOT_FONT_SIZE,
            viewport_w: 0.0,
            viewport_h: 0.0,
            max_gradient_repeat_tiles: DEFAULT_MAX_GRADIENT_REPEAT_TILES,
        }
    }
}

/// Resolved conic item geometry: authored `from` angle (raw deg, negative
/// preserved; `0` when omitted) and the `at` center in CSS px from the box
/// top-left corner.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ConicEmission {
    pub from_angle_deg: f64,
    pub center_x: f64,
    pub center_y: f64,
}

/// One tiled repeating-linear item: box-local layout rect plus its sliced
/// stop list.
#[derive(Debug, Clone, PartialEq)]
pub struct GradientTile {
    pub rect: [f64; 4],
    pub stops: Vec<GradientStop>,
}

/// Background-layer info mirror fields (one output row per emitted item).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BgLayerInfo {
    pub paint: u32,
    pub repeat: u32,
    pub fallback: u32,
    pub tile_index: u32,
    pub tile_count: u32,
}

impl BgLayerInfo {
    pub fn single(fallback: u32) -> Self {
        BgLayerInfo {
            paint: BG_PAINT_SINGLE,
            repeat: BG_REPEAT_NONE,
            fallback,
            tile_index: 0,
            tile_count: 0,
        }
    }
}

/// Resolved backgroundLayers gradient layer under `abi-v6`: the normalized
/// gradient (linear / radial stops + angle; the conic carrier is a coerced
/// linear record), item flags, optional radial geometry override, conic
/// emission geometry, tiled item list (mutually exclusive with `conic`), and
/// the mirror metadata for the background-layer info table.
#[derive(Debug, Clone, PartialEq)]
pub struct S2fGradientLayer {
    pub gradient: NormalizedGradient,
    pub flags: u32,
    pub geometry: Option<[f64; 4]>,
    pub conic: Option<ConicEmission>,
    pub tiles: Option<Vec<GradientTile>>,
    pub info: BgLayerInfo,
}

/// One backgroundLayers row layer under `abi-v6`.
#[derive(Debug, Clone, PartialEq)]
pub enum S2fLayerPlan {
    Gradient(S2fGradientLayer),
    Image { resource_id: u32 },
}

/// One background-layer info output row, serialized to the
/// `air_render_bg_layer_info_*` table.
#[derive(Debug, Clone, PartialEq)]
pub struct BgLayerInfoRecord {
    pub item_index: u32,
    pub node_id: i32,
    pub layer_index: u32,
    pub layer_count: u32,
    pub paint: u32,
    pub repeat: u32,
    pub fallback: u32,
    pub tile_index: u32,
    pub tile_count: u32,
    pub pseudo: u32,
    pub layer_type: u32,
}

impl BgLayerInfoRecord {
    pub fn write_row(&self, out: &mut Vec<f32>) {
        out.extend_from_slice(&[
            crate::out_f32(self.item_index as f64),
            crate::out_f32(self.node_id as f64),
            crate::out_f32(self.layer_index as f64),
            crate::out_f32(self.layer_count as f64),
            crate::out_f32(self.paint as f64),
            crate::out_f32(self.repeat as f64),
            crate::out_f32(self.fallback as f64),
            crate::out_f32(self.tile_index as f64),
            crate::out_f32(self.tile_count as f64),
            crate::out_f32(self.pseudo as f64),
            crate::out_f32(self.layer_type as f64),
            0.0,
        ]);
    }
}

// ---------------------------------------------------------------------------
// Unit resolution
// ---------------------------------------------------------------------------

enum LayerStopOffset {
    Offset(Option<f64>),
    LengthPx(f64),
    Unresolved,
}

/// Layer stop offset resolution (`normalizeLayerGradient` stop units):
/// percent(2) -> fraction; px(1) / em(3) / rem(4) / vw(5) / vh(6) -> length px
/// through the element font size, session root font size and viewport;
/// unset(0) -> omitted; ch(9) and linear(8) -> unresolved (JS
/// `resolveGradientLengthPx` returns null for both, and the v2 row decoder
/// falls back to the extras path whose resolver also yields null);
/// autoKeyword(7) -> unsupported (feature 7); unknown units -> protocol error.
fn layer_stop_offset(
    stop: &audit_ust1::GradientStop,
    ctx: &GradientContext,
) -> Result<LayerStopOffset, RowResolveError> {
    let value = stop.offset.value as f64;
    match stop.offset.unit {
        0 => Ok(LayerStopOffset::Offset(None)),
        2 => Ok(LayerStopOffset::Offset(Some(value / 100.0))),
        1 => Ok(LayerStopOffset::LengthPx(value)),
        3 => Ok(LayerStopOffset::LengthPx(value * ctx.font_size)),
        4 => Ok(LayerStopOffset::LengthPx(value * ctx.root_font_size)),
        5 => Ok(LayerStopOffset::LengthPx(value * ctx.viewport_w / 100.0)),
        6 => Ok(LayerStopOffset::LengthPx(value * ctx.viewport_h / 100.0)),
        8 | 9 => Ok(LayerStopOffset::Unresolved),
        7 => Err(RowResolveError::Unsupported),
        _ => Err(RowResolveError::Protocol("gradient-row-invalid")),
    }
}

/// Conic `at` center axis length (`conicCenterAxisPx` / `conicCenterLengthPx`
/// with the real context): unset(0) -> 50% of the box axis; percent(2) ->
/// `value/100 * axis`; px(1) -> value; em(3) -> `value * fontSize`;
/// rem(4) -> `value * rootFontSize`; vw(5) / vh(6) -> `value/100 * viewport`;
/// ch(9) -> `value * 0.5 * fontSize` (JS `resolveChBase` fallback);
/// linear(8) -> `value/100 * axis + pxTerm` (decomposed calc); autoKeyword(7)
/// -> unsupported (feature 7); unknown units -> protocol error.
fn conic_center_axis(
    len: &audit_ust1::Length,
    axis: f64,
    ctx: &GradientContext,
) -> Result<f64, RowResolveError> {
    let value = len.value as f64;
    let px = match len.unit {
        0 => axis * 0.5,
        2 => value / 100.0 * axis,
        1 => value,
        3 => value * ctx.font_size,
        4 => value * ctx.root_font_size,
        5 => value * ctx.viewport_w / 100.0,
        6 => value * ctx.viewport_h / 100.0,
        9 => value * 0.5 * ctx.font_size,
        8 => value / 100.0 * axis + len.px_term as f64,
        7 => return Err(RowResolveError::Unsupported),
        _ => return Err(RowResolveError::Protocol("gradient-row-invalid")),
    };
    if !px.is_finite() {
        return Err(RowResolveError::Protocol("gradient-row-invalid"));
    }
    Ok(px)
}

// ---------------------------------------------------------------------------
// Repeating gradient helpers (JS oracle ports, f64)
// ---------------------------------------------------------------------------

/// `gradientOffsetEpsilon`: two normalized offsets agree to a few ulps.
pub fn gradient_offset_epsilon(a: f64, b: f64) -> f64 {
    a.abs().max(b.abs()).max(1.0) * 1e-12
}

/// `float32Spacing`: spacing between adjacent float32 values at `v`.
pub fn float32_spacing(v: f64) -> f64 {
    let a = v.abs();
    if !(a > 0.0) || !a.is_finite() {
        return 0.0;
    }
    2f64.powf(a.log2().floor() - 23.0)
}

/// `cyclePhasePosition`: position of `pos` inside one repetition cycle in
/// `[0, period)`, shifted by `pFirst`.
pub fn cycle_phase_position(pos: f64, p_first: f64, period: f64) -> f64 {
    let mut phase_pos = (pos - p_first) % period;
    if phase_pos < 0.0 {
        phase_pos += period;
    }
    p_first + phase_pos
}

#[derive(Debug, Clone)]
struct CycleStop {
    offset: f64,
    color: [f64; 4],
    cycle: i64,
    stop_index: usize,
}

/// `sliceCycleWindow` (`src/air-runtime/render-plan.mjs:6784`): slices the
/// repeated stops to the span `[lineStart, lineStart + lineFraction]` of the
/// gradient line and remaps it onto `[0, 1]` for the tile / clipped quad.
/// Cycles accumulate in authored order (never float-sorted); endpoint colors
/// resolve on the authored base stops at the CSS cycle phase (right limit at
/// the span start, left limit at the span end); interior cycle joins collapse
/// the trailing cluster just below the join by more than a float32 ulp.
pub fn slice_cycle_window(
    stops: &[GradientStop],
    p_first: f64,
    period: f64,
    line_start: f64,
    line_fraction: f64,
) -> Vec<GradientStop> {
    if stops.is_empty() {
        return Vec::new();
    }
    let p_last = p_first + period;
    let end_line = line_start + line_fraction;
    let k_min = ((line_start - p_last) / period).floor() as i64 - 1;
    let k_max = ((end_line - p_first) / period).ceil() as i64 + 1;
    let mut cycle_stops: Vec<CycleStop> = Vec::new();
    let mut k = k_min;
    while k <= k_max {
        let shift = k as f64 * period;
        for (s, stop) in stops.iter().enumerate() {
            cycle_stops.push(CycleStop {
                offset: stop.offset + shift,
                color: stop.color,
                cycle: k,
                stop_index: s,
            });
        }
        k += 1;
    }
    let start = line_start;
    let fraction = line_fraction;
    let end_offset = end_line;
    let snap_to_stop = |pos: f64| -> f64 {
        for stop in &cycle_stops {
            if (stop.offset - pos).abs() <= gradient_offset_epsilon(stop.offset, pos) {
                return stop.offset;
            }
        }
        pos
    };
    let snapped_start = snap_to_stop(start);
    let snapped_end = snap_to_stop(end_offset);
    let in_window = |stop: &CycleStop| -> bool {
        stop.offset >= snapped_start - gradient_offset_epsilon(stop.offset, snapped_start)
            && stop.offset <= snapped_end + gradient_offset_epsilon(stop.offset, snapped_end)
    };
    let base_color_at_phase = |pos: f64, at_start: bool| -> Vec<GradientStop> {
        let phase_pos = cycle_phase_position(pos, p_first, period);
        let cluster: Vec<&GradientStop> = stops
            .iter()
            .filter(|stop| (stop.offset - phase_pos).abs() <= gradient_offset_epsilon(stop.offset, phase_pos))
            .collect();
        if !cluster.is_empty() {
            let at_join = (phase_pos - p_first).abs() <= gradient_offset_epsilon(phase_pos, p_first)
                || (phase_pos - (p_first + period)).abs()
                    <= gradient_offset_epsilon(phase_pos, p_first + period);
            if at_join {
                let color = if at_start {
                    stops[0].color
                } else {
                    stops[stops.len() - 1].color
                };
                return vec![GradientStop {
                    offset: phase_pos,
                    color,
                }];
            }
            return cluster
                .iter()
                .map(|stop| GradientStop {
                    offset: stop.offset,
                    color: stop.color,
                })
                .collect();
        }
        let clamped = (p_first + period).min(p_first.max(phase_pos));
        vec![GradientStop {
            offset: phase_pos,
            color: gradient_color_at(stops, clamped),
        }]
    };
    let start_cluster = base_color_at_phase(start, true);
    let end_cluster = base_color_at_phase(end_offset, false);
    let mut out: Vec<GradientStop> = vec![GradientStop {
        offset: 0.0,
        color: start_cluster[start_cluster.len() - 1].color,
    }];
    for i in 0..cycle_stops.len() {
        let stop = &cycle_stops[i];
        if !in_window(stop) {
            continue;
        }
        let local = (stop.offset - start) / fraction;
        if local <= gradient_offset_epsilon(local, 0.0)
            || local >= 1.0 - gradient_offset_epsilon(local, 1.0)
        {
            continue;
        }
        out.push(GradientStop {
            offset: local,
            color: stop.color,
        });
        let prev = if i > 0 { Some(&cycle_stops[i - 1]) } else { None };
        let is_join_start = stop.stop_index == 0
            && prev.map_or(false, |p| {
                p.stop_index == stops.len() - 1
                    && p.cycle == stop.cycle - 1
                    && (stop.offset - p.offset).abs()
                        <= gradient_offset_epsilon(stop.offset, p.offset)
            });
        if is_join_start {
            let p = prev.unwrap();
            let step_local = (float32_spacing(stop.offset) * 4.0)
                .max(gradient_offset_epsilon(stop.offset, p.offset) * 2.0)
                / fraction;
            let mut j = out.len() as isize - 2;
            while j >= 1
                && local - out[j as usize].offset <= gradient_offset_epsilon(local, out[j as usize].offset)
            {
                out[j as usize].offset -= step_local;
                j -= 1;
            }
        }
    }
    out.push(GradientStop {
        offset: 1.0,
        color: end_cluster[0].color,
    });
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepeatAxis {
    Y,
    YReverse,
    X,
    XReverse,
}

impl RepeatAxis {
    pub fn is_along_y(self) -> bool {
        matches!(self, RepeatAxis::Y | RepeatAxis::YReverse)
    }
}

/// `gradientAxisAlignedKind`: axis-aligned gradient angle (0 / 90 / 180 / 270
/// within 1e-6) -> tile axis.
pub fn axis_aligned_gradient_kind(angle_deg: f64) -> Option<RepeatAxis> {
    let normalized = normalize_gradient_angle(angle_deg);
    if normalized <= 1e-6 {
        Some(RepeatAxis::YReverse)
    } else if (normalized - 90.0).abs() <= 1e-6 {
        Some(RepeatAxis::X)
    } else if (normalized - 180.0).abs() <= 1e-6 {
        Some(RepeatAxis::Y)
    } else if (normalized - 270.0).abs() <= 1e-6 {
        Some(RepeatAxis::XReverse)
    } else {
        None
    }
}

/// One planned repeating-gradient tile (`planRepeatingGradientTiles` output):
/// box-local layout rect and the JS `fraction` marker (`< 0` head partial
/// tile, `1` full period, `(0, 1)` remainder slice).
#[derive(Debug, Clone, PartialEq)]
pub struct RepeatingTile {
    pub rect: [f64; 4],
    pub fraction: f64,
}

fn make_repeating_tile_rect(
    axis: RepeatAxis,
    rect: &[f64; 4],
    offset: f64,
    extent: f64,
    fraction: f64,
) -> RepeatingTile {
    let (x, y, w, h) = (rect[0], rect[1], rect[2], rect[3]);
    let tile = match axis {
        RepeatAxis::Y => [x, y + offset, w, extent],
        RepeatAxis::YReverse => [x, y + h - offset - extent, w, extent],
        RepeatAxis::X => [x + offset, y, extent, h],
        RepeatAxis::XReverse => [x + w - offset - extent, y, extent, h],
    };
    RepeatingTile {
        rect: tile,
        fraction,
    }
}

/// `tilePlanStartPx`: distance of a tile's gradient-line-start edge from the
/// box's start edge.
pub fn tile_plan_start_px(axis: RepeatAxis, rect: &[f64; 4], tile: &[f64; 4]) -> f64 {
    match axis {
        RepeatAxis::Y => tile[1] - rect[1],
        RepeatAxis::YReverse => rect[1] + rect[3] - tile[1] - tile[3],
        RepeatAxis::X => tile[0] - rect[0],
        RepeatAxis::XReverse => rect[0] + rect[2] - tile[0] - tile[2],
    }
}

/// `planRepeatingGradientTiles` (`src/air-runtime/render-plan.mjs:6888`):
/// splits the box into consecutive period-sized gradient quads along the
/// gradient line start edge, phased by `phasePx` (the first stop position).
/// Returns `None` when the tile count would exceed `maxTiles` or the geometry
/// is degenerate, without allocating the tiles.
pub fn plan_repeating_gradient_tiles(
    axis: RepeatAxis,
    rect: &[f64; 4],
    period_px: f64,
    phase_px: f64,
    max_tiles: u32,
) -> Option<Vec<RepeatingTile>> {
    if !(period_px > 0.0) || !period_px.is_finite() {
        return None;
    }
    let along_y = axis.is_along_y();
    let axis_size = if along_y { rect[3] } else { rect[2] };
    if !(axis_size > 0.0) || !axis_size.is_finite() {
        return None;
    }
    let phase = if phase_px.is_finite() { phase_px } else { 0.0 };
    let tol = axis_size.max(period_px) * 1e-12;
    let mut head = 0.0;
    if phase > tol {
        let phase_in_cycle = phase % period_px;
        if phase_in_cycle > tol && phase_in_cycle < period_px - tol {
            head = phase_in_cycle;
        } else if phase_in_cycle >= period_px - tol {
            head = period_px.min(axis_size);
        }
    }
    let mut tiles: Vec<RepeatingTile> = Vec::new();
    if head > 0.0 {
        if axis_size <= head + tol {
            tiles.push(make_repeating_tile_rect(axis, rect, 0.0, axis_size, -1.0));
            return if tiles.len() as u32 > max_tiles {
                None
            } else {
                Some(tiles)
            };
        }
        tiles.push(make_repeating_tile_rect(axis, rect, 0.0, head, -1.0));
    }
    let remaining = axis_size - head;
    let mut full = (remaining / period_px + 1e-9).floor();
    let mut remainder = remaining - full * period_px;
    if remainder <= tol || remainder <= period_px * 1e-12 {
        remainder = 0.0;
    } else if remainder > period_px {
        remainder = period_px;
    }
    if full < 0.0 {
        full = 0.0;
    }
    let total = tiles.len() as f64 + full + if remainder > 0.0 { 1.0 } else { 0.0 };
    if total < 1.0 || total > max_tiles as f64 {
        return None;
    }
    let full_count = full as usize;
    for i in 0..full_count {
        tiles.push(make_repeating_tile_rect(
            axis,
            rect,
            head + i as f64 * period_px,
            period_px,
            1.0,
        ));
    }
    if remainder > 0.0 {
        tiles.push(make_repeating_tile_rect(
            axis,
            rect,
            head + full * period_px,
            remainder,
            remainder / period_px,
        ));
    }
    Some(tiles)
}

// ---------------------------------------------------------------------------
// Gradient row decoding (abi-v6)
// ---------------------------------------------------------------------------

struct V6GradientHeader {
    /// 1 linear, 2 radial, 3 conic.
    base_kind: u32,
    repeating: bool,
    angle: f64,
}

fn v6_gradient_header(row: &audit_ust1::GradientRow) -> Result<V6GradientHeader, RowResolveError> {
    let (base_kind, repeating) = match row.kind {
        1 => (1u32, false),
        2 => (2u32, false),
        3 => (3u32, false),
        4 => (1u32, true),
        5 => (2u32, true),
        6 => (3u32, true),
        _ => return Err(RowResolveError::Protocol("gradient-row-invalid")),
    };
    let angle = match base_kind {
        1 => match row.angle.unit {
            0 => 180.0,
            1 => row.angle.value as f64,
            _ => return Err(RowResolveError::Unsupported),
        },
        3 => match row.angle.unit {
            0 => 0.0,
            1 => row.angle.value as f64,
            _ => return Err(RowResolveError::Unsupported),
        },
        _ => 180.0,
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
    if base_kind == 3
        && (row.shape != 0
            || row.size_kind != 0
            || row.size_x.unit != 0
            || row.size_y.unit != 0)
    {
        return Err(RowResolveError::Unsupported);
    }
    Ok(V6GradientHeader {
        base_kind,
        repeating,
        angle,
    })
}

fn normalize_v6_layer_gradient(
    row: &audit_ust1::GradientRow,
    header: &V6GradientHeader,
    rect: &[f64; 4],
    ctx: &GradientContext,
) -> Result<(NormalizedGradient, bool), RowResolveError> {
    if row.stops.is_empty() {
        return Err(RowResolveError::Protocol("gradient-row-invalid"));
    }
    let mut raw: Vec<(LayerStopOffset, [f64; 4])> = Vec::with_capacity(row.stops.len());
    for stop in &row.stops {
        let c = stop.color;
        raw.push((
            layer_stop_offset(stop, ctx)?,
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
            LayerStopOffset::Unresolved => {
                length_unresolved = true;
                None
            }
        };
        entries.push((resolved, color));
    }
    if header.repeating {
        let positions: Vec<Option<f64>> = entries.iter().map(|e| e.0).collect();
        let filled = fill_repeating_stop_positions(&positions);
        gradient.stops = filled
            .into_iter()
            .enumerate()
            .map(|(i, offset)| GradientStop {
                offset,
                color: entries[i].1,
            })
            .collect();
    } else {
        gradient.stops = resolve_gradient_stop_offsets(&entries);
    }
    Ok((gradient, length_unresolved))
}

fn conic_gradient_layer_from_row(
    row: &audit_ust1::GradientRow,
    rect: &[f64; 4],
    ctx: &GradientContext,
    header: &V6GradientHeader,
) -> Result<S2fGradientLayer, RowResolveError> {
    if row.stops.is_empty() {
        return Err(RowResolveError::Protocol("gradient-row-invalid"));
    }
    let w = finite_or(rect[2], 0.0).max(0.0);
    let h = finite_or(rect[3], 0.0).max(0.0);
    let center_x = conic_center_axis(&row.center_x, w, ctx)?;
    let center_y = conic_center_axis(&row.center_y, h, ctx)?;
    let mut entries: Vec<(Option<f64>, [f64; 4])> = Vec::with_capacity(row.stops.len());
    for stop in &row.stops {
        let offset = match stop.offset.unit {
            0 => None,
            2 => Some(stop.offset.value as f64 / 100.0),
            // JS `conicStopOffset` folds only `%` / angle positions; every
            // length unit stays unresolved (null) and the CSS fixup spreads it.
            1 | 3 | 4 | 5 | 6 | 8 | 9 => None,
            7 => return Err(RowResolveError::Unsupported),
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
    let gradient = NormalizedGradient {
        // Coerced linear carrier (M974 parity: the JS runtime emits a linear
        // item and the assembly converts it to kind 10 using this angle).
        kind: GradientKind::Linear,
        stops,
        angle: normalize_gradient_angle(header.angle),
        descriptor: None,
        radius: None,
        rx: None,
        ry: None,
        center_x: None,
        center_y: None,
        repeating: header.repeating,
    };
    Ok(S2fGradientLayer {
        gradient,
        flags: 0,
        geometry: None,
        conic: Some(ConicEmission {
            from_angle_deg: header.angle,
            center_x,
            center_y,
        }),
        tiles: None,
        info: BgLayerInfo::single(BG_FALLBACK_NONE),
    })
}

/// Resolve one UST1 gradients row into an `abi-v6` layer plan, mirroring JS
/// `normalizeLayerGradient` + `emitPreparedGradientLayer` branch order:
/// non-repeating single item; repeating `lengthUnresolved` / `zero-period`
/// fallbacks; `inBoxOrdered` single repeat item; clipped cycle window
/// (`sliceCycleWindow`, period >= 1); radial scaled (period < 1) with the
/// phased fallback; linear axis-aligned unrounded tiling
/// (`planRepeatingGradientTiles`) with the angled / rounded-corner /
/// tile-budget fallbacks; conic single sweep (kind 10).
pub fn background_gradient_layer_from_row_v6(
    row: &audit_ust1::GradientRow,
    rect: &[f64; 4],
    rounded_corners: bool,
    ctx: &GradientContext,
) -> Result<S2fGradientLayer, RowResolveError> {
    let header = v6_gradient_header(row)?;
    if header.base_kind == 3 {
        return conic_gradient_layer_from_row(row, rect, ctx, &header);
    }
    let (gradient, length_unresolved) = normalize_v6_layer_gradient(row, &header, rect, ctx)?;
    if !gradient.repeating {
        return Ok(S2fGradientLayer {
            gradient,
            flags: 0,
            geometry: None,
            conic: None,
            tiles: None,
            info: BgLayerInfo::single(if length_unresolved {
                BG_FALLBACK_LENGTH_STOP_UNRESOLVED
            } else {
                BG_FALLBACK_NONE
            }),
        });
    }
    let eps = GRADIENT_REPEAT_EPSILON;
    let repeat_flag = crate::INSTANCE_FLAG_GRADIENT_REPEAT;
    let fallback = |g: NormalizedGradient, reason: u32| S2fGradientLayer {
        gradient: g,
        flags: repeat_flag,
        geometry: None,
        conic: None,
        tiles: None,
        info: BgLayerInfo {
            paint: BG_PAINT_FALLBACK,
            repeat: BG_REPEAT_FALLBACK,
            fallback: reason,
            tile_index: 0,
            tile_count: 0,
        },
    };
    if length_unresolved {
        return Ok(fallback(gradient, BG_FALLBACK_LENGTH_STOP_UNRESOLVED));
    }
    let p_first = gradient.stops.first().map(|s| s.offset).unwrap_or(0.0);
    let p_last = gradient.stops.last().map(|s| s.offset).unwrap_or(0.0);
    let period = p_last - p_first;
    if !(period > 0.0) {
        return Ok(fallback(gradient, BG_FALLBACK_ZERO_PERIOD));
    }
    if p_first >= -eps && p_last <= 1.0 + eps && period >= 1.0 - eps {
        let single_repeat = |g: NormalizedGradient| S2fGradientLayer {
            gradient: g,
            flags: repeat_flag,
            geometry: None,
            conic: None,
            tiles: None,
            info: BgLayerInfo {
                paint: BG_PAINT_SINGLE,
                repeat: BG_REPEAT_SINGLE,
                fallback: BG_FALLBACK_NONE,
                tile_index: 0,
                tile_count: 0,
            },
        };
        if p_last == 1.0 && p_first == 0.0 {
            return Ok(single_repeat(gradient));
        }
        let clamped: Vec<GradientStop> = gradient
            .stops
            .iter()
            .map(|s| GradientStop {
                offset: s.offset.min(1.0).max(0.0),
                color: s.color,
            })
            .collect();
        let mut g = gradient;
        g.stops = clamped;
        return Ok(single_repeat(g));
    }
    if period >= 1.0 - eps {
        let clipped = slice_cycle_window(&gradient.stops, p_first, period, 0.0, 1.0);
        let mut g = gradient;
        g.stops = clipped;
        return Ok(S2fGradientLayer {
            gradient: g,
            flags: 0,
            geometry: None,
            conic: None,
            tiles: None,
            info: BgLayerInfo {
                paint: BG_PAINT_SINGLE,
                repeat: BG_REPEAT_CLIPPED,
                fallback: BG_FALLBACK_NONE,
                tile_index: 0,
                tile_count: 0,
            },
        });
    }
    if gradient.kind == GradientKind::Radial {
        let scaled_stops: Vec<GradientStop> = gradient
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
                GradientStop {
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
        let phased = p_first.abs() > eps;
        let info = if phased {
            BgLayerInfo {
                paint: BG_PAINT_FALLBACK,
                repeat: BG_REPEAT_FALLBACK,
                fallback: BG_FALLBACK_CYCLE_PHASE,
                tile_index: 0,
                tile_count: 0,
            }
        } else {
            BgLayerInfo {
                paint: BG_PAINT_SCALED,
                repeat: BG_REPEAT_SCALED,
                fallback: BG_FALLBACK_NONE,
                tile_index: 0,
                tile_count: 0,
            }
        };
        return Ok(S2fGradientLayer {
            gradient: g,
            flags: repeat_flag,
            geometry: Some(scaled_geometry),
            conic: None,
            tiles: None,
            info,
        });
    }
    let Some(axis) = axis_aligned_gradient_kind(gradient.angle) else {
        return Ok(fallback(gradient, BG_FALLBACK_ANGLED_REPEATING));
    };
    if rounded_corners {
        return Ok(fallback(gradient, BG_FALLBACK_ROUNDED_CORNERS));
    }
    let along_y = axis.is_along_y();
    let axis_length = if along_y { rect[3] } else { rect[2] };
    let period_px = period * axis_length;
    let phase_px = p_first * axis_length;
    let Some(tile_plan) = plan_repeating_gradient_tiles(
        axis,
        rect,
        period_px,
        phase_px,
        ctx.max_gradient_repeat_tiles,
    ) else {
        return Ok(fallback(gradient, BG_FALLBACK_TILE_BUDGET));
    };
    let full_stops: Vec<GradientStop> = gradient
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
            GradientStop {
                offset: offset.min(1.0).max(0.0),
                color: stop.color,
            }
        })
        .collect();
    let cycle_aligned = |line_start: f64| -> bool {
        let phase_pos = cycle_phase_position(line_start, p_first, period);
        let distance = (phase_pos - p_first)
            .abs()
            .min((phase_pos - (p_first + period)).abs());
        distance <= gradient_offset_epsilon(phase_pos, p_first).max(period * 1e-9)
    };
    let tile_count = tile_plan.len() as u32;
    let mut tiles = Vec::with_capacity(tile_plan.len());
    for tile in &tile_plan {
        let tile_start_px = tile_plan_start_px(axis, rect, &tile.rect);
        let tile_line_start = tile_start_px / axis_length;
        let tile_line_fraction = (if along_y { tile.rect[3] } else { tile.rect[2] }) / axis_length;
        let tile_stops = if tile.fraction < 0.0 {
            slice_cycle_window(&gradient.stops, p_first, period, tile_line_start, tile_line_fraction)
        } else if tile.fraction >= 1.0 - gradient_offset_epsilon(tile.fraction, 1.0)
            && cycle_aligned(tile_line_start)
        {
            full_stops.clone()
        } else {
            slice_cycle_window(&gradient.stops, p_first, period, tile_line_start, tile_line_fraction)
        };
        tiles.push(GradientTile {
            rect: tile.rect,
            stops: tile_stops,
        });
    }
    Ok(S2fGradientLayer {
        gradient,
        flags: 0,
        geometry: None,
        conic: None,
        tiles: Some(tiles),
        info: BgLayerInfo {
            paint: BG_PAINT_TILES,
            repeat: BG_REPEAT_TILES,
            fallback: BG_FALLBACK_NONE,
            tile_index: 0,
            tile_count,
        },
    })
}

/// `abi-v6` backgroundLayers resolver: gradient layers resolve through
/// [`background_gradient_layer_from_row_v6`] with the session gradient
/// context; image (kind 3) layers resolve `image_ref` -> UST1 images row ->
/// `resource_id` exactly like the `abi-v5` resolver (`image_ref == 0` fails
/// closed with feature 20, an out-of-range ref is the protocol error
/// `background-layers-ref-out-of-range`); color(1) / text(4) layers keep
/// feature 21; unknown layer kinds keep the generic feature 7 failure.
pub fn resolve_ust1_background_layers_v6(
    row: &audit_ust1::BackgroundLayersRow,
    gradients: &[audit_ust1::GradientRow],
    images: &[audit_ust1::ImagesRow],
    rect: &[f64; 4],
    rounded_corners: bool,
    ctx: &GradientContext,
) -> Result<Option<Vec<S2fLayerPlan>>, RowResolveError> {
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
                out.push(S2fLayerPlan::Gradient(background_gradient_layer_from_row_v6(
                    gradient_row,
                    rect,
                    rounded_corners,
                    ctx,
                )?));
            }
            1 | 4 => {
                return Err(RowResolveError::UnsupportedCode(crate::FEATURE_BG_LAYER_COLOR))
            }
            3 => {
                let id = layer.image_ref;
                if id == 0 {
                    return Err(RowResolveError::UnsupportedCode(crate::FEATURE_BG_LAYER_IMAGE));
                }
                let index = (id - 1) as usize;
                let Some(image_row) = images.get(index) else {
                    return Err(RowResolveError::Protocol("background-layers-ref-out-of-range"));
                };
                out.push(S2fLayerPlan::Image {
                    resource_id: image_row.resource_id,
                });
            }
            _ => return Err(RowResolveError::Unsupported),
        }
    }
    Ok(Some(out))
}

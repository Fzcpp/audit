//! M488 COMP-1b render kernel slice — Cargo feature `abi-v12`.
//!
//! Conic procedural-params output table computed in Rust from the already
//! staged UST1 `backgroundLayers` / `gradients` side tables (mirrors JS
//! `conicProceduralParams` / `fixupConicStops` in
//! `src/air-assembly/background-geometry.mjs`), so the consumer no longer
//! re-derives conic params from the resolver gradient record.
//!
//! # Table layout
//!
//! The table is a flat f32 vector. Each conic layer emits one 16-float header
//! row followed by `stopCount` 8-float stop rows:
//!
//! Header row (stride [`BG_CONIC_STRIDE_FLOATS`] = 16 f32 words, 64 B):
//!
//! | Word | Field | Meaning |
//! | --- | --- | --- |
//! | 0 | `nodeId` | Node id of the painted node row (a pseudo node row carries its own `node_id`) |
//! | 1 | `layerIndex` | 0-based CSS layer index within the `backgroundLayers` row |
//! | 2 | `layerCount` | Number of layers in the `backgroundLayers` row |
//! | 3 | `gradientKind` | UST1 gradients kind: 3 conic, 6 repeating-conic |
//! | 4 | `flags` | `BG_CONIC_FLAG_*` bitfield |
//! | 5 | `fromAngleDeg` | Authored `from` angle in degrees (0 when omitted; see `FROM_ANGLE_NULL`) |
//! | 6 | `angleDeg` | `fromAngleDeg` wrapped into `[0, 360)` (0 when omitted) |
//! | 7..10 | `centerX` | X center token: `[unit, value, pxTerm, 0]` (UST1 `SIDE_V2_UNIT` code; unit 0 = `center` fallback) |
//! | 11..14 | `centerY` | Y center token: `[unit, value, pxTerm, 0]` |
//! | 15 | `stopCount` | Number of trailing 8-float stop rows for this layer |
//!
//! Stop row (stride [`BG_CONIC_STOP_STRIDE_FLOATS`] = 8 f32 words, 32 B):
//! `[offset, r, g, b, a, flags, 0, 0]` — CSS-fixed-up stop offset fraction,
//! clamped raw color channels, and `BG_CONIC_STOP_FLAG_*` bits.
//!
//! # Math and fail-closed behavior
//!
//! - `fromAngleDeg` is the raw UST1 `gradients.angle` value when the unit is
//!   deg (1); unit 0 (unset) sets `BG_CONIC_FLAG_FROM_ANGLE_NULL` and stores
//!   0 (JS `fromAngleDeg: null`, `angleDeg: 0`). Any other angle unit fails
//!   closed with `RowResolveError::Unsupported`.
//! - Center tokens come from the staged `gradients` row `center_x` /
//!   `center_y` lengths (`conic_center_from_length`): unit 0 degrades to the
//!   `center` fallback (unit word 0, `BG_CONIC_FLAG_CENTER_X/Y_FALLBACK`),
//!   concrete units 1..=9 keep their symbolic unit; unknown units degrade to
//!   the fallback (JS `parseConicCenter` fallback).
//! - Stops: percent offsets (unit 2) fold to `value / 100`; auto keyword (7)
//!   fails closed with `Unsupported`; unknown units fail closed as protocol
//!   `gradient-row-invalid`. Length-unit stops (1, 3..=6, 8, 9) stay
//!   unresolved (`offset = 0`, `BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED`) and are
//!   excluded from the CSS fixup, mirroring JS `fixupConicStops`
//!   (`resolvable = offset === null && !length`): first / last resolvable
//!   stops default to 0 / 1, omitted resolvable runs spread evenly between
//!   specified neighbors, and numeric offsets clamp non-decreasing.
//! - Colors clamp to `[0, 1]` (the UST1 validator already enforces finite
//!   `[0, 1]` channels).
//! - A layer whose `gradientRef` is out of range fails closed with protocol
//!   `background-layers-ref-out-of-range`; a non-conic gradient layer emits
//!   no row.
//! - All arithmetic is f64; every stored word is rounded once to f32
//!   (`out_f32`, `-0` canonicalized to `+0`).

use audit_ust1::{BackgroundLayersRow, GradientRow, Length};

use crate::side_tables::RowResolveError;

/// Conic procedural-params header row stride in f32 words (64 B).
pub const BG_CONIC_STRIDE_FLOATS: usize = 16;
pub const BG_CONIC_OFF_NODE_ID: usize = 0;
pub const BG_CONIC_OFF_LAYER_INDEX: usize = 1;
pub const BG_CONIC_OFF_LAYER_COUNT: usize = 2;
pub const BG_CONIC_OFF_KIND: usize = 3;
pub const BG_CONIC_OFF_FLAGS: usize = 4;
pub const BG_CONIC_OFF_FROM_ANGLE_DEG: usize = 5;
pub const BG_CONIC_OFF_ANGLE_DEG: usize = 6;
pub const BG_CONIC_OFF_CENTER_X: usize = 7;
pub const BG_CONIC_OFF_CENTER_Y: usize = 11;
pub const BG_CONIC_OFF_STOP_COUNT: usize = 15;

/// Conic stop row stride in f32 words (32 B).
pub const BG_CONIC_STOP_STRIDE_FLOATS: usize = 8;
pub const BG_CONIC_STOP_OFF_OFFSET: usize = 0;
pub const BG_CONIC_STOP_OFF_COLOR: usize = 1;
pub const BG_CONIC_STOP_OFF_FLAGS: usize = 5;

/// Header flag: the layer's conic gradient is `repeating-conic-gradient`
/// (UST1 kind 6).
pub const BG_CONIC_FLAG_REPEATING: u32 = 1 << 0;
/// Header flag: the authored `from` angle was omitted (`fromAngleDeg` is the
/// JS `null` carrier; `angleDeg` defaults to 0).
pub const BG_CONIC_FLAG_FROM_ANGLE_NULL: u32 = 1 << 1;
/// Header flag: the X center axis token degraded to the `center` fallback.
pub const BG_CONIC_FLAG_CENTER_X_FALLBACK: u32 = 1 << 2;
/// Header flag: the Y center axis token degraded to the `center` fallback.
pub const BG_CONIC_FLAG_CENTER_Y_FALLBACK: u32 = 1 << 3;

/// Stop flag: the stop offset is unresolved (a length-unit stop kept as
/// `offset: null` + `length` by JS `conicStopOffset`; the offset word is 0).
pub const BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED: u32 = 1 << 0;

/// One resolved conic center axis token, mirroring the JS `parseConicCenter`
/// length shape `{ type:'length', length }` (unit 0 = `center` fallback).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ConicCenterToken {
    pub unit: u32,
    pub value: f64,
    pub px_term: f64,
    pub fallback: bool,
}

impl ConicCenterToken {
    /// JS `parseConicCenter` fallback: `{ type:'keyword', keyword:'center' }`.
    pub fn center() -> Self {
        ConicCenterToken {
            unit: 0,
            value: 0.0,
            px_term: 0.0,
            fallback: true,
        }
    }
}

/// One CSS-fixed-up conic stop: `offset` is `None` for unresolved length
/// stops (JS `offset: null` + `length`), `Some(fraction)` otherwise.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BgConicStop {
    pub offset: Option<f64>,
    pub color: [f64; 4],
}

/// Per-layer conic procedural inputs (feature `abi-v12`).
#[derive(Debug, Clone, PartialEq)]
pub struct BgConicLayer {
    /// UST1 gradient kind: 3 conic / 6 repeating-conic.
    pub gradient_kind: u32,
    /// Authored `from` angle in degrees (`None` when omitted, JS
    /// `fromAngleDeg: null`).
    pub from_angle_deg: Option<f64>,
    /// Normalized `from` angle in `[0, 360)` (JS `angleDeg`, 0 when omitted).
    pub angle_deg: f64,
    pub center_x: ConicCenterToken,
    pub center_y: ConicCenterToken,
    pub stops: Vec<BgConicStop>,
}

/// One conic output record: node / layer identity plus the procedural params.
#[derive(Debug, Clone, PartialEq)]
pub struct BgConicRecord {
    pub node_id: i32,
    pub layer_index: u32,
    pub layer_count: u32,
    pub layer: BgConicLayer,
}

fn write_center_region(region: &mut [f32], token: &ConicCenterToken, fallback_flag: u32) -> u32 {
    region[0] = token.unit as f32;
    region[1] = crate::out_f32(token.value);
    region[2] = crate::out_f32(token.px_term);
    region[3] = 0.0;
    if token.fallback {
        fallback_flag
    } else {
        0
    }
}

/// Append one conic header row (stride [`BG_CONIC_STRIDE_FLOATS`] = 16) plus
/// its `stopCount * BG_CONIC_STOP_STRIDE_FLOATS` stop region to `out`.
pub fn push_conic_record(out: &mut Vec<f32>, record: &BgConicRecord) {
    let layer = &record.layer;
    let mut row = [0.0f32; BG_CONIC_STRIDE_FLOATS];
    row[BG_CONIC_OFF_NODE_ID] = record.node_id as f32;
    row[BG_CONIC_OFF_LAYER_INDEX] = record.layer_index as f32;
    row[BG_CONIC_OFF_LAYER_COUNT] = record.layer_count as f32;
    row[BG_CONIC_OFF_KIND] = layer.gradient_kind as f32;
    let mut flags = 0u32;
    if layer.gradient_kind == 6 {
        flags |= BG_CONIC_FLAG_REPEATING;
    }
    match layer.from_angle_deg {
        Some(angle) => row[BG_CONIC_OFF_FROM_ANGLE_DEG] = crate::out_f32(angle),
        None => flags |= BG_CONIC_FLAG_FROM_ANGLE_NULL,
    }
    row[BG_CONIC_OFF_ANGLE_DEG] = crate::out_f32(layer.angle_deg);
    flags |= write_center_region(
        &mut row[BG_CONIC_OFF_CENTER_X..BG_CONIC_OFF_CENTER_X + 4],
        &layer.center_x,
        BG_CONIC_FLAG_CENTER_X_FALLBACK,
    );
    flags |= write_center_region(
        &mut row[BG_CONIC_OFF_CENTER_Y..BG_CONIC_OFF_CENTER_Y + 4],
        &layer.center_y,
        BG_CONIC_FLAG_CENTER_Y_FALLBACK,
    );
    let stop_count = layer.stops.len().min(u16::MAX as usize);
    row[BG_CONIC_OFF_STOP_COUNT] = stop_count as f32;
    row[BG_CONIC_OFF_FLAGS] = flags as f32;
    out.extend_from_slice(&row);
    for stop in layer.stops.iter().take(stop_count) {
        let mut stop_row = [0.0f32; BG_CONIC_STOP_STRIDE_FLOATS];
        let mut stop_flags = 0u32;
        match stop.offset {
            Some(offset) => stop_row[BG_CONIC_STOP_OFF_OFFSET] = crate::out_f32(offset),
            None => stop_flags |= BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED,
        }
        for i in 0..4 {
            stop_row[BG_CONIC_STOP_OFF_COLOR + i] = crate::out_f32(stop.color[i]);
        }
        stop_row[BG_CONIC_STOP_OFF_FLAGS] = stop_flags as f32;
        out.extend_from_slice(&stop_row);
    }
}

/// Build one conic center axis token from the staged `gradients` row's
/// `Length` center field (`center_x` / `center_y`), mirroring JS
/// `parseConicCenter`: unset (unit 0) degrades to the `center` fallback,
/// concrete units (1..=9) keep their symbolic unit, unknown units degrade to
/// the `center` fallback.
pub fn conic_center_from_length(len: &Length) -> ConicCenterToken {
    match len.unit {
        1..=9 => ConicCenterToken {
            unit: len.unit,
            value: len.value as f64,
            px_term: len.px_term as f64,
            fallback: false,
        },
        _ => ConicCenterToken::center(),
    }
}

/// Resolve the staged `backgroundLayers` row's conic layers into
/// `BgConicRecord`s: one record per layer whose kind is gradient (2) and
/// whose referenced `gradients` row has conic kind 3 / 6.
pub fn resolve_conic_records(
    node_id: i32,
    layers: &BackgroundLayersRow,
    gradients: &[GradientRow],
) -> Result<Vec<BgConicRecord>, RowResolveError> {
    let layer_count = layers.layers.len() as u32;
    let mut out = Vec::new();
    for (index, layer) in layers.layers.iter().enumerate() {
        if layer.kind != 2 || layer.gradient_ref == 0 {
            continue;
        }
        let Some(row) = gradients.get((layer.gradient_ref - 1) as usize) else {
            return Err(RowResolveError::Protocol(
                "background-layers-ref-out-of-range",
            ));
        };
        if row.kind != 3 && row.kind != 6 {
            continue;
        }
        if row.stops.is_empty() {
            return Err(RowResolveError::Protocol("gradient-row-invalid"));
        }
        let from_angle_deg = match row.angle.unit {
            0 => None,
            1 => {
                let v = row.angle.value as f64;
                if v.is_finite() {
                    Some(v)
                } else {
                    return Err(RowResolveError::Protocol("gradient-row-invalid"));
                }
            }
            _ => return Err(RowResolveError::Unsupported),
        };
        let angle_deg = match from_angle_deg {
            Some(raw) => {
                let m = raw % 360.0;
                if m < 0.0 {
                    m + 360.0
                } else {
                    m
                }
            }
            None => 0.0,
        };
        let mut raw_stops: Vec<(Option<f64>, bool, [f64; 4])> = Vec::with_capacity(row.stops.len());
        for stop in &row.stops {
            let (offset, is_length) = match stop.offset.unit {
                0 => (None, false),
                2 => (Some(stop.offset.value as f64 / 100.0), false),
                1 | 3 | 4 | 5 | 6 | 8 | 9 => (None, true),
                7 => return Err(RowResolveError::Unsupported),
                _ => return Err(RowResolveError::Protocol("gradient-row-invalid")),
            };
            let c = stop.color;
            let mut color = [0.0f64; 4];
            for i in 0..4 {
                let v = c[i] as f64;
                if !v.is_finite() {
                    return Err(RowResolveError::Protocol("gradient-row-invalid"));
                }
                color[i] = v.clamp(0.0, 1.0);
            }
            raw_stops.push((offset, is_length, color));
        }
        let stops = fixup_conic_stops(&raw_stops);
        out.push(BgConicRecord {
            node_id,
            layer_index: index as u32,
            layer_count,
            layer: BgConicLayer {
                gradient_kind: row.kind,
                from_angle_deg,
                angle_deg,
                center_x: conic_center_from_length(&row.center_x),
                center_y: conic_center_from_length(&row.center_y),
                stops,
            },
        });
    }
    Ok(out)
}

/// CSS Images stop fixup mirroring JS `fixupConicStops`: a stop is
/// resolvable when its *current* offset is `null` and it carries no length
/// (JS `resolvable(out[i])` reads the mutated `out` array, so the 0 / 1
/// defaults written by the first pass are no longer resolvable and act as
/// specified neighbors for the spreading pass). First / last resolvable
/// stops default to 0 / 1, omitted resolvable runs spread evenly between
/// specified neighbors, numeric offsets clamp non-decreasing.
fn fixup_conic_stops(raw: &[(Option<f64>, bool, [f64; 4])]) -> Vec<BgConicStop> {
    let n = raw.len();
    if n == 0 {
        return Vec::new();
    }
    let mut offsets: Vec<Option<f64>> = raw.iter().map(|e| e.0).collect();
    // JS `resolvable(stop) = stop.offset === null && !stop.length` evaluated
    // against the live `out` array at every step (not the immutable input).
    let resolvable = |offsets: &[Option<f64>], i: usize| offsets[i].is_none() && !raw[i].1;
    if n >= 2 {
        if resolvable(&offsets, 0) {
            offsets[0] = Some(0.0);
        }
        if resolvable(&offsets, n - 1) {
            offsets[n - 1] = Some(1.0);
        }
    } else if resolvable(&offsets, 0) {
        offsets[0] = Some(0.0);
    }
    let mut i = 0usize;
    while i < n {
        if !resolvable(&offsets, i) {
            i += 1;
            continue;
        }
        let mut end = i;
        while end < n && resolvable(&offsets, end) {
            end += 1;
        }
        let before = if i > 0 { offsets[i - 1] } else { None };
        let after = if end < n { offsets[end] } else { None };
        for k in i..end {
            let value = match (before, after) {
                (Some(b), Some(a)) => {
                    b + ((a - b) * ((k - i + 1) as f64)) / ((end - i + 1) as f64)
                }
                (Some(b), None) => b,
                (None, Some(a)) => a,
                (None, None) => 0.0,
            };
            offsets[k] = Some(value);
        }
        i = end;
    }
    let mut prev: Option<f64> = None;
    let mut out = Vec::with_capacity(n);
    for (index, entry) in raw.iter().enumerate() {
        // JS clamp pass: every numeric offset clamps non-decreasing against
        // the previous numeric offset; length stops stay `null` and skipped.
        let offset = match offsets[index] {
            Some(mut value) => {
                if let Some(p) = prev {
                    if value < p {
                        value = p;
                    }
                }
                prev = Some(value);
                Some(value)
            }
            None => None,
        };
        out.push(BgConicStop {
            offset,
            color: entry.2,
        });
    }
    out
}

//! Legacy single-gradient (`GRAD_REF`, style word 108) decoding, stop
//! normalization, radial geometry and the shader `uGradTable` builder.
//!
//! Mirrors the legacy `GRAD_REF` path of `src/air-runtime/render-plan.mjs`:
//! `normalizeGradient`, `resolveGradientStopOffsets`, `radialGeometryOf`
//! (with `parseRadialLength` / `parseRadialPosition`) and
//! `createGradientTableBuilder` (`addStops` / `build`). All arithmetic is f64
//! over f32-widened inputs; the gradient table stores f32 exactly like JS
//! `Float32Array` writes.

use std::collections::HashMap;

use crate::{
    clamp01, f32_bits_to_f64, finite_or, GRADIENT_STOP_STRIDE_U32, GRADIENT_STRIDE_U32,
    GRADIENT_TABLE_FLOATS_PER_STOP, GRADIENT_TABLE_INITIAL_TEXELS, GRADIENT_TABLE_MAX_STOPS,
    GRADIENT_TABLE_TEXELS_PER_STOP,
};

/// Maximum UTF-8 descriptor bytes in one gradient row (words 12..28).
pub const DESCRIPTOR_MAX_BYTES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GradientKind {
    Linear,
    Radial,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GradientStop {
    pub offset: f64,
    pub color: [f64; 4],
}

#[derive(Debug, Clone, PartialEq)]
pub struct NormalizedGradient {
    pub kind: GradientKind,
    pub stops: Vec<GradientStop>,
    pub angle: f64,
    pub descriptor: Option<String>,
    pub radius: Option<f64>,
    pub rx: Option<f64>,
    pub ry: Option<f64>,
    pub center_x: Option<f64>,
    pub center_y: Option<f64>,
    pub repeating: bool,
}

/// One `uGradTable` frame: `data` is the capacity-sized Float32Array payload
/// (2 texels / 8 floats per stop, unused slots zero), `width` is its texel
/// count (`data.len() / 4`), `version` mirrors a fresh JS builder's first
/// `build()` (1).
#[derive(Debug, Clone, PartialEq)]
pub struct GradientTable {
    pub data: Vec<f32>,
    pub stop_count: u32,
    pub used_texels: u32,
    pub width: u32,
    pub version: u32,
}

fn optional_finite(v: f64) -> Option<f64> {
    if v.is_finite() {
        Some(v)
    } else {
        None
    }
}

fn clamp_color4(raw: [f64; 4]) -> [f64; 4] {
    if raw.iter().all(|v| v.is_finite()) {
        [
            clamp01(raw[0]),
            clamp01(raw[1]),
            clamp01(raw[2]),
            clamp01(raw[3]),
        ]
    } else {
        [0.0, 0.0, 0.0, 1.0]
    }
}

/// CSS Images 3 §3.4.1 stop offset resolution (mirrors
/// `resolveGradientStopOffsets`): fill omitted positions by even distribution
/// between nearest specified neighbors (first -> 0, last -> 1), clamp
/// non-decreasing, then into `[0, 1]`.
pub fn resolve_gradient_stop_offsets(entries: &[(Option<f64>, [f64; 4])]) -> Vec<GradientStop> {
    let n = entries.len();
    if n == 0 {
        return Vec::new();
    }
    let mut pos: Vec<Option<f64>> = entries.iter().map(|e| e.0).collect();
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
        let Some(value) = *slot else { continue };
        let value = match last {
            Some(l) if value < l => l,
            _ => value,
        };
        *slot = Some(value);
        last = Some(value);
    }
    let mut i = 0usize;
    while i < n {
        if pos[i].is_some() {
            i += 1;
            continue;
        }
        if i == 0 {
            break;
        }
        let start = i - 1;
        let mut end = i;
        while end < n && pos[end].is_none() {
            end += 1;
        }
        if end >= n {
            break;
        }
        let p0 = pos[start].unwrap();
        let p1 = pos[end].unwrap();
        let span = (end - start) as f64;
        for k in i..end {
            pos[k] = Some(p0 + ((p1 - p0) * ((k - start) as f64)) / span);
        }
        i = end;
    }
    let mut prev = 0.0f64;
    let mut out = Vec::with_capacity(n);
    for (index, entry) in entries.iter().enumerate() {
        let mut offset = clamp01(finite_or(pos[index].unwrap_or(0.0), 0.0));
        if offset < prev {
            offset = prev;
        }
        prev = offset;
        out.push(GradientStop {
            offset,
            color: entry.1,
        });
    }
    out
}

/// Decode gradient row `row_index` into the normalized record consumed by
/// the paint path. Returns `Ok(None)` when the row carries zero stops (JS
/// `normalizeGradient` returns null, so the element falls back to the normal
/// box path). Structural errors return a stable protocol error code.
pub fn decode_gradient(
    rows: &[u32],
    stops_table: &[u32],
    row_index: usize,
) -> Result<Option<NormalizedGradient>, &'static str> {
    if row_index >= rows.len() / GRADIENT_STRIDE_U32 {
        return Err("gradient-ref-out-of-range");
    }
    let base = row_index * GRADIENT_STRIDE_U32;
    let row = &rows[base..base + GRADIENT_STRIDE_U32];
    let kind = match row[0] {
        0 => GradientKind::Linear,
        1 => GradientKind::Radial,
        _ => return Err("gradient-row-invalid"),
    };
    let flags = row[1];
    if flags & !1u32 != 0 {
        return Err("gradient-row-invalid");
    }
    let repeating = (flags & 1) != 0;
    let angle_raw = f32_bits_to_f64(row[2]);
    let radius_raw = f32_bits_to_f64(row[3]);
    let rx_raw = f32_bits_to_f64(row[4]);
    let ry_raw = f32_bits_to_f64(row[5]);
    let center_x_raw = f32_bits_to_f64(row[6]);
    let center_y_raw = f32_bits_to_f64(row[7]);
    let stop_start = row[8] as usize;
    let stop_count = row[9] as usize;
    let desc_len = row[10] as usize;
    if row[11] != 0 {
        return Err("gradient-row-invalid");
    }
    for &word in &row[28..32] {
        if word != 0 {
            return Err("gradient-row-invalid");
        }
    }
    if desc_len > DESCRIPTOR_MAX_BYTES {
        return Err("gradient-row-invalid");
    }
    let descriptor = if desc_len == 0 {
        None
    } else {
        let mut bytes = Vec::with_capacity(desc_len);
        for i in 0..desc_len {
            let word = row[12 + i / 4];
            let byte = ((word >> ((i % 4) * 8)) & 0xff) as u8;
            if byte >= 0x80 {
                return Err("gradient-descriptor-invalid");
            }
            bytes.push(byte);
        }
        match String::from_utf8(bytes) {
            Ok(s) => Some(s),
            Err(_) => return Err("gradient-descriptor-invalid"),
        }
    };
    let stop_row_count = stops_table.len() / GRADIENT_STOP_STRIDE_U32;
    let stop_end = stop_start as u64 + stop_count as u64;
    if stop_end > stop_row_count as u64 {
        return Err("gradient-stop-range-out-of-bounds");
    }
    let mut entries: Vec<(Option<f64>, [f64; 4])> = Vec::with_capacity(stop_count);
    for s in 0..stop_count {
        let sb = (stop_start + s) * GRADIENT_STOP_STRIDE_U32;
        let srow = &stops_table[sb..sb + GRADIENT_STOP_STRIDE_U32];
        for &word in &srow[5..8] {
            if word != 0 {
                return Err("gradient-stop-row-invalid");
            }
        }
        let offset = optional_finite(f32_bits_to_f64(srow[0]));
        let raw_color = [
            f32_bits_to_f64(srow[1]),
            f32_bits_to_f64(srow[2]),
            f32_bits_to_f64(srow[3]),
            f32_bits_to_f64(srow[4]),
        ];
        entries.push((offset, clamp_color4(raw_color)));
    }
    if entries.is_empty() {
        return Ok(None);
    }
    let stops = resolve_gradient_stop_offsets(&entries);
    let radius = match optional_finite(radius_raw) {
        Some(v) if v > 0.0 => Some(v),
        _ => None,
    };
    Ok(Some(NormalizedGradient {
        kind,
        stops,
        angle: finite_or(angle_raw, 180.0),
        descriptor,
        radius,
        rx: optional_finite(rx_raw),
        ry: optional_finite(ry_raw),
        center_x: optional_finite(center_x_raw),
        center_y: optional_finite(center_y_raw),
        repeating,
    }))
}

struct RadialLength {
    value: f64,
    percent: bool,
}

fn parse_radial_length(token: &str) -> Option<RadialLength> {
    let lowered = token.trim().to_ascii_lowercase();
    if lowered.is_empty() {
        return None;
    }
    let bytes = lowered.as_bytes();
    let mut i = 0usize;
    if bytes[i] == b'+' || bytes[i] == b'-' {
        i += 1;
    }
    let num_start = i;
    let mut digits_before = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
        digits_before += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if digits_before == 0 && i == frac_start {
            return None;
        }
    } else if digits_before == 0 {
        return None;
    }
    let num_end = i;
    let suffix = &lowered[num_end..];
    let percent = match suffix {
        "" | "px" => false,
        "%" => true,
        _ => return None,
    };
    let value: f64 = lowered[num_start..num_end].parse().ok()?;
    if !value.is_finite() {
        return None;
    }
    Some(RadialLength { value, percent })
}

fn radial_axis_offset(edge: &str, offset_px: f64, size: f64) -> f64 {
    if edge == "right" || edge == "bottom" {
        size / 2.0 - offset_px
    } else {
        offset_px - size / 2.0
    }
}

struct AxisKeyword {
    edge: &'static str,
    value: f64,
    percent: bool,
}

fn parse_radial_position(parts: &[&str], w: f64, h: f64) -> (f64, f64) {
    let mut horizontal: Option<AxisKeyword> = None;
    let mut vertical: Option<AxisKeyword> = None;
    let mut index = 0usize;
    let take_offset = |edge_index: usize| -> (Option<RadialLength>, usize) {
        if edge_index + 1 >= parts.len() {
            return (None, edge_index + 1);
        }
        match parse_radial_length(parts[edge_index + 1]) {
            Some(spec) => (Some(spec), edge_index + 2),
            None => (None, edge_index + 1),
        }
    };
    while index < parts.len() {
        let token = parts[index];
        if token == "center" {
            index += 1;
            continue;
        }
        if token == "left" || token == "right" {
            let (spec, next) = take_offset(index);
            if horizontal.is_none() {
                horizontal = Some(AxisKeyword {
                    edge: if token == "left" { "left" } else { "right" },
                    value: spec.as_ref().map(|s| s.value).unwrap_or(0.0),
                    percent: spec.as_ref().map(|s| s.percent).unwrap_or(false),
                });
            }
            index = next;
            continue;
        }
        if token == "top" || token == "bottom" {
            let (spec, next) = take_offset(index);
            if vertical.is_none() {
                vertical = Some(AxisKeyword {
                    edge: if token == "top" { "top" } else { "bottom" },
                    value: spec.as_ref().map(|s| s.value).unwrap_or(0.0),
                    percent: spec.as_ref().map(|s| s.percent).unwrap_or(false),
                });
            }
            index = next;
            continue;
        }
        if let Some(spec) = parse_radial_length(token) {
            if vertical.is_none() && (horizontal.is_some() || index > 0) {
                vertical = Some(AxisKeyword {
                    edge: "top",
                    value: spec.value,
                    percent: spec.percent,
                });
            } else if horizontal.is_none() {
                horizontal = Some(AxisKeyword {
                    edge: "left",
                    value: spec.value,
                    percent: spec.percent,
                });
            } else if vertical.is_none() {
                vertical = Some(AxisKeyword {
                    edge: "top",
                    value: spec.value,
                    percent: spec.percent,
                });
            }
        }
        index += 1;
    }
    let mut cx = 0.0f64;
    let mut cy = 0.0f64;
    if let Some(horiz) = horizontal {
        let offset_px = if horiz.percent {
            (horiz.value / 100.0) * w
        } else {
            horiz.value
        };
        cx = radial_axis_offset(horiz.edge, offset_px, w);
    }
    if let Some(vert) = vertical {
        let offset_px = if vert.percent {
            (vert.value / 100.0) * h
        } else {
            vert.value
        };
        cy = radial_axis_offset(vert.edge, offset_px, h);
    }
    (cx, cy)
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn find_word_at(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes.len() < 2 {
        return None;
    }
    for i in 0..=bytes.len() - 2 {
        if bytes[i] == b'a' && bytes[i + 1] == b't' {
            let prev_ok = i == 0 || !is_word_byte(bytes[i - 1]);
            let next_ok = i + 2 >= bytes.len() || !is_word_byte(bytes[i + 2]);
            if prev_ok && next_ok {
                return Some(i);
            }
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RadialShape {
    Circle,
    Ellipse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RadialExtent {
    ClosestSide,
    FarthestSide,
    ClosestCorner,
    FarthestCorner,
}

/// CSS Images 3 radial ending-shape geometry (mirrors `radialGeometryOf`):
/// returns `[rx, ry, cx, cy]` with radii clamped to >= 0.0001.
pub fn radial_geometry_of(gradient: &NormalizedGradient, rect: &[f64; 4]) -> [f64; 4] {
    let w = finite_or(rect[2], 0.0).max(0.0);
    let h = finite_or(rect[3], 0.0).max(0.0);
    let mut center_x = gradient.center_x;
    let mut center_y = gradient.center_y;
    let mut shape = RadialShape::Ellipse;
    let mut extent = RadialExtent::FarthestCorner;
    let mut descriptor_rx: Option<f64> = None;
    let mut descriptor_ry: Option<f64> = None;
    let descriptor = gradient
        .descriptor
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !descriptor.is_empty() {
        let at_index = find_word_at(&descriptor);
        let (shape_part, position_part) = match at_index {
            Some(idx) => (descriptor[..idx].trim(), descriptor[idx + 2..].trim()),
            None => (descriptor.as_str(), ""),
        };
        let mut sizes: Vec<RadialLength> = Vec::new();
        for token in shape_part.split_whitespace() {
            match token {
                "circle" => shape = RadialShape::Circle,
                "ellipse" => shape = RadialShape::Ellipse,
                "closest-side" => extent = RadialExtent::ClosestSide,
                "farthest-side" => extent = RadialExtent::FarthestSide,
                "closest-corner" => extent = RadialExtent::ClosestCorner,
                "farthest-corner" => extent = RadialExtent::FarthestCorner,
                other => {
                    if let Some(spec) = parse_radial_length(other) {
                        sizes.push(spec);
                    }
                }
            }
        }
        if sizes.len() == 1 {
            let only = &sizes[0];
            if only.percent {
                descriptor_rx = Some((only.value / 100.0) * w);
                descriptor_ry = Some((only.value / 100.0) * h);
            } else {
                descriptor_rx = Some(only.value);
                descriptor_ry = Some(only.value);
            }
        } else if sizes.len() >= 2 {
            let rx_spec = &sizes[0];
            let ry_spec = &sizes[1];
            descriptor_rx = Some(if rx_spec.percent {
                (rx_spec.value / 100.0) * w
            } else {
                rx_spec.value
            });
            descriptor_ry = Some(if ry_spec.percent {
                (ry_spec.value / 100.0) * h
            } else {
                ry_spec.value
            });
        }
        if !position_part.is_empty() {
            let parts: Vec<&str> = position_part.split_whitespace().collect();
            let (cx, cy) = parse_radial_position(&parts, w, h);
            if center_x.is_none() {
                center_x = Some(cx);
            }
            if center_y.is_none() {
                center_y = Some(cy);
            }
        }
    }
    let cx = center_x.map(|v| finite_or(v, 0.0)).unwrap_or(0.0);
    let cy = center_y.map(|v| finite_or(v, 0.0)).unwrap_or(0.0);
    let dx_left = (w / 2.0 + cx).max(0.0);
    let dx_right = (w / 2.0 - cx).max(0.0);
    let dy_top = (h / 2.0 + cy).max(0.0);
    let dy_bottom = (h / 2.0 - cy).max(0.0);
    let mut rx = gradient.rx;
    let mut ry = gradient.ry;
    if rx.is_none() && ry.is_none() {
        if let Some(radius) = gradient.radius {
            rx = Some(radius);
            ry = Some(radius);
        }
    }
    if rx.is_none() {
        rx = descriptor_rx;
    }
    if ry.is_none() {
        ry = descriptor_ry;
    }
    if rx.is_none() || ry.is_none() {
        let (computed_x, computed_y) = match shape {
            RadialShape::Circle => {
                let r = match extent {
                    RadialExtent::ClosestSide => dx_left.min(dx_right).min(dy_top).min(dy_bottom),
                    RadialExtent::FarthestSide => dx_left.max(dx_right).max(dy_top).max(dy_bottom),
                    _ => {
                        let corners = [
                            dx_left.hypot(dy_top),
                            dx_left.hypot(dy_bottom),
                            dx_right.hypot(dy_top),
                            dx_right.hypot(dy_bottom),
                        ];
                        match extent {
                            RadialExtent::ClosestCorner => {
                                corners.iter().copied().fold(f64::INFINITY, f64::min)
                            }
                            _ => corners.iter().copied().fold(f64::NEG_INFINITY, f64::max),
                        }
                    }
                };
                (r, r)
            }
            RadialShape::Ellipse => match extent {
                RadialExtent::ClosestSide => (dx_left.min(dx_right), dy_top.min(dy_bottom)),
                RadialExtent::FarthestSide => (dx_left.max(dx_right), dy_top.max(dy_bottom)),
                _ => {
                    let closest = extent == RadialExtent::ClosestCorner;
                    let base_rx = if closest {
                        dx_left.min(dx_right)
                    } else {
                        dx_left.max(dx_right)
                    };
                    let base_ry = if closest {
                        dy_top.min(dy_bottom)
                    } else {
                        dy_top.max(dy_bottom)
                    };
                    let s_rx = if base_rx > 0.0 { base_rx } else { 1.0 };
                    let s_ry = if base_ry > 0.0 { base_ry } else { 1.0 };
                    let scales = [
                        (dx_left / s_rx).hypot(dy_top / s_ry),
                        (dx_left / s_rx).hypot(dy_bottom / s_ry),
                        (dx_right / s_rx).hypot(dy_top / s_ry),
                        (dx_right / s_rx).hypot(dy_bottom / s_ry),
                    ];
                    let k = if closest {
                        scales.iter().copied().fold(f64::INFINITY, f64::min)
                    } else {
                        scales.iter().copied().fold(f64::NEG_INFINITY, f64::max)
                    };
                    (base_rx * k, base_ry * k)
                }
            },
        };
        if rx.is_none() {
            rx = Some(computed_x);
        }
        if ry.is_none() {
            ry = Some(computed_y);
        }
    }
    let out_rx = finite_or(rx.unwrap_or(0.0), 0.0).max(0.0001);
    let out_ry = finite_or(ry.unwrap_or(0.0), 0.0).max(0.0001);
    [out_rx, out_ry, cx, cy]
}

fn next_power_of_two(value: usize) -> usize {
    let mut p = 1usize;
    let n = value.max(1);
    while p < n && p < 0x4000_0000 {
        p *= 2;
    }
    p
}

fn canonical_bits(v: f64) -> u64 {
    if v == 0.0 {
        0u64
    } else {
        v.to_bits()
    }
}

fn stops_key(stops: &[(f64, [f64; 4])]) -> Vec<u64> {
    let mut key = Vec::with_capacity(stops.len() * 5);
    for (offset, color) in stops {
        key.push(canonical_bits(*offset));
        key.push(canonical_bits(color[0]));
        key.push(canonical_bits(color[1]));
        key.push(canonical_bits(color[2]));
        key.push(canonical_bits(color[3]));
    }
    key
}

/// `createGradientTableBuilder` with a single fresh `begin()`/`build()` frame:
/// dedupes identical stop lists (index-insertion order), grows the capacity in
/// powers of two starting at 16 texels, and stores 8 floats per stop.
pub struct GradientTableBuilder {
    data: Option<Vec<f32>>,
    stop_count: usize,
    seen: HashMap<Vec<u64>, usize>,
}

impl Default for GradientTableBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl GradientTableBuilder {
    pub fn new() -> Self {
        GradientTableBuilder {
            data: None,
            stop_count: 0,
            seen: HashMap::new(),
        }
    }

    pub fn stop_count(&self) -> usize {
        self.stop_count
    }

    fn ensure_capacity(&mut self, needed_texels: usize) {
        match self.data.as_mut() {
            None => {
                let cap = next_power_of_two(GRADIENT_TABLE_INITIAL_TEXELS.max(needed_texels));
                self.data = Some(vec![0.0f32; cap * 4]);
            }
            Some(data) => {
                let cap = data.len() / 4;
                if needed_texels > cap {
                    let new_cap = next_power_of_two(needed_texels.max(cap * 2));
                    let mut grown = vec![0.0f32; new_cap * 4];
                    grown[..data.len()].copy_from_slice(data);
                    *data = grown;
                }
            }
        }
    }

    /// `addStops`: returns `(stopBase, stopCount)`; lists are truncated to
    /// `GRADIENT_TABLE_MAX_STOPS` exactly like JS `stops.slice(0, 64)`.
    pub fn add_stops(&mut self, stops: &[(f64, [f64; 4])]) -> (u32, u32) {
        let list = &stops[..stops.len().min(GRADIENT_TABLE_MAX_STOPS)];
        if list.is_empty() {
            return (0, 0);
        }
        let key = stops_key(list);
        if let Some(&base) = self.seen.get(&key) {
            return (base as u32, list.len() as u32);
        }
        let needed_texels = (self.stop_count + list.len()) * GRADIENT_TABLE_TEXELS_PER_STOP;
        self.ensure_capacity(needed_texels);
        let stop_base = self.stop_count;
        {
            let data = self.data.as_mut().unwrap();
            for (j, (offset, color)) in list.iter().enumerate() {
                let base = (stop_base + j) * GRADIENT_TABLE_FLOATS_PER_STOP;
                let values = [
                    color[0], color[1], color[2], color[3], *offset, 0.0, 0.0, 0.0,
                ];
                for k in 0..GRADIENT_TABLE_FLOATS_PER_STOP {
                    data[base + k] = values[k] as f32;
                }
            }
        }
        self.stop_count += list.len();
        self.seen.insert(key, stop_base);
        (stop_base as u32, list.len() as u32)
    }

    pub fn build(&self) -> Option<GradientTable> {
        if self.stop_count == 0 {
            return None;
        }
        let data = self.data.clone().unwrap_or_default();
        let used_texels = (self.stop_count * GRADIENT_TABLE_TEXELS_PER_STOP) as u32;
        let width = (data.len() / 4) as u32;
        Some(GradientTable {
            data,
            stop_count: self.stop_count as u32,
            used_texels,
            width,
            version: 1,
        })
    }
}

/// `normalizeGradientAngle`: finite angle mod 360 (negative wrapped), else 180.
pub fn normalize_gradient_angle(angle: f64) -> f64 {
    if !angle.is_finite() {
        return 180.0;
    }
    let m = angle % 360.0;
    if m < 0.0 {
        m + 360.0
    } else {
        m
    }
}

/// `axisAlignedSinCos`: exact [sin, cos] for axis-aligned angles, trig
/// otherwise.
pub fn axis_aligned_sin_cos(angle_deg: f64) -> [f64; 2] {
    let normalized = normalize_gradient_angle(angle_deg);
    if normalized <= 1e-6 {
        return [0.0, 1.0];
    }
    if (normalized - 90.0).abs() <= 1e-6 {
        return [1.0, 0.0];
    }
    if (normalized - 180.0).abs() <= 1e-6 {
        return [0.0, -1.0];
    }
    if (normalized - 270.0).abs() <= 1e-6 {
        return [-1.0, 0.0];
    }
    let rad = normalized * std::f64::consts::PI / 180.0;
    [rad.sin(), rad.cos()]
}

/// `mixGradientStorageColors`: premultiplied interpolation returned as
/// unpremultiplied storage color (mirrors JS).
pub fn mix_gradient_storage_colors(c0: [f64; 4], c1: [f64; 4], f: f64) -> [f64; 4] {
    let a0 = c0[3];
    let a1 = c1[3];
    let a = a0 + (a1 - a0) * f;
    if a <= 0.0 {
        return [0.0, 0.0, 0.0, 0.0];
    }
    let r = (c0[0] * a0 + (c1[0] * a1 - c0[0] * a0) * f) / a;
    let g = (c0[1] * a0 + (c1[1] * a1 - c0[1] * a0) * f) / a;
    let b = (c0[2] * a0 + (c1[2] * a1 - c0[2] * a0) * f) / a;
    [clamp01(r), clamp01(g), clamp01(b), clamp01(a)]
}

/// `gradientColorAt`: stop walk over the storage colors.
pub fn gradient_color_at(stops: &[GradientStop], pos: f64) -> [f64; 4] {
    if stops.is_empty() {
        return [0.0, 0.0, 0.0, 0.0];
    }
    if pos <= stops[0].offset {
        return stops[0].color;
    }
    let last = &stops[stops.len() - 1];
    if pos >= last.offset {
        return last.color;
    }
    for i in 1..stops.len() {
        let prev = &stops[i - 1];
        let next = &stops[i];
        if pos <= next.offset {
            let span = next.offset - prev.offset;
            let f = if span > 0.0 {
                (pos - prev.offset) / span
            } else {
                0.0
            };
            return mix_gradient_storage_colors(prev.color, next.color, f);
        }
    }
    last.color
}

/// `gradientColorAtFramePosition`: gradient fill color for one point of the
/// element-box-relative gradient frame (linear t along the gradient line,
/// radial elliptical t from the centre). `rect` is `[x, y, w, h]`.
pub fn gradient_color_at_frame_position(
    gradient: &NormalizedGradient,
    geometry: Option<[f64; 4]>,
    rect: &[f64; 4],
    px: f64,
    py: f64,
) -> [f64; 4] {
    let stops = &gradient.stops;
    if stops.is_empty() {
        return [0.0, 0.0, 0.0, 0.0];
    }
    let mut t;
    if gradient.kind == GradientKind::Radial {
        let geom = match geometry {
            Some(g) => g,
            None => radial_geometry_of(gradient, rect),
        };
        let rx = geom[0].max(0.0001);
        let ry = geom[1].max(0.0001);
        let cx = rect[0] + rect[2] / 2.0 + geom[2];
        let cy = rect[1] + rect[3] / 2.0 + geom[3];
        t = ((px - cx) / rx).hypot((py - cy) / ry);
    } else {
        let sc = axis_aligned_sin_cos(gradient.angle);
        let sin = sc[0];
        let cos = sc[1];
        let len = (rect[2] * sin).abs() + (rect[3] * cos).abs();
        if !(len > 0.0) {
            return stops[0].color;
        }
        let cx = rect[0] + rect[2] / 2.0;
        let cy = rect[1] + rect[3] / 2.0;
        t = ((px - cx) * sin + (py - cy) * (-cos)) / len + 0.5;
    }
    if gradient.repeating {
        let p_first = stops[0].offset;
        let p_last = stops[stops.len() - 1].offset;
        let period = p_last - p_first;
        if period > 0.0 {
            let mut phase = (t - p_first) % period;
            if phase < 0.0 {
                phase += period;
            }
            t = p_first + phase;
        }
        return gradient_color_at(stops, t);
    }
    gradient_color_at(stops, t.min(1.0).max(0.0))
}

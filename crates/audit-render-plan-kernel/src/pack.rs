//! Instance packing and default-options batch grouping.
//!
//! Mirrors `renderPlanItemToInstanceFields` + `writeInstance` from
//! `src/air-runtime/render-plan.mjs` / `src/air-contracts/instance-layout.mjs`
//! for the BOX, GLYPH and gradient slice (including the `aMatLoc1` /
//! `aMatLoc2` transform matrix + resolved origin slots), and
//! `groupInstances` /
//! `computeBatchesInto` from `src/air-render/batch.mjs` for default options
//! (no meta / programs / textures / gradTables / scissor). All arithmetic is
//! f64; the 44-float instance buffer stores f32 exactly like JS
//! Float32Array writes.

use crate::plan::{Item, Stroke};
use crate::{
    clamp01, finite_or, write_f32, DEFAULT_UV, INSTANCE_FLAG_CLIP_PATH,
    INSTANCE_FLAG_GLYPH_GRADIENT_FILL, INSTANCE_FLAG_GLYPH_STROKE, INSTANCE_STRIDE_BYTES,
    INSTANCE_STRIDE_FLOATS, KIND_BOX, KIND_GLYPH, NO_CLIP,
};

pub const CONIC_GRAD_KIND: i32 = 10;
pub const KIND_LINEAR_GRAD: i32 = 2;
pub const KIND_RADIAL_GRAD: i32 = 3;

const BORDER_STYLE_DASHED: i32 = 2;
const BORDER_STYLE_DOTTED: i32 = 3;

fn normalize_color4(raw: [f64; 4], fallback: [f64; 4]) -> [f64; 4] {
    if raw.iter().all(|v| v.is_finite()) {
        [
            clamp01(raw[0]),
            clamp01(raw[1]),
            clamp01(raw[2]),
            clamp01(raw[3]),
        ]
    } else {
        fallback
    }
}

fn exact_int(v: f64, fallback: f64) -> f64 {
    if v.is_finite() {
        v.trunc()
    } else {
        fallback
    }
}

fn js_round(v: f64) -> f64 {
    if !v.is_finite() {
        return v;
    }
    (v + 0.5).floor()
}

/// `normalizeTextStrokeRecord` validity test for a packed item stroke.
fn normalize_stroke(stroke: &Stroke) -> Option<Stroke> {
    if !(stroke.width.is_finite()) || stroke.width <= 0.0 {
        return None;
    }
    if !stroke.color.iter().all(|v| v.is_finite()) {
        return None;
    }
    let color = [
        clamp01(stroke.color[0]),
        clamp01(stroke.color[1]),
        clamp01(stroke.color[2]),
        clamp01(stroke.color[3]),
    ];
    if color[3] <= 0.0 {
        return None;
    }
    Some(Stroke {
        width: stroke.width,
        color,
    })
}

/// Pack one item into the 44-float contract order:
/// aPosSize(4) aMatLoc1(4) aMatLoc2(4) aRadius(4) aColor(4) aParams(4)
/// aExtra(4) aBorderColor(4) aClipRect(4) aUVRect(4) aRadiusY(4).
pub fn pack_item_fields(item: &Item) -> [f64; INSTANCE_STRIDE_FLOATS] {
    let rect = [
        finite_or(item.rect[0], 0.0),
        finite_or(item.rect[1], 0.0),
        finite_or(item.rect[2], 0.0),
        finite_or(item.rect[3], 0.0),
    ];
    let radius = [
        finite_or(item.radius[0], 0.0).max(0.0),
        finite_or(item.radius[1], 0.0).max(0.0),
        finite_or(item.radius[2], 0.0).max(0.0),
        finite_or(item.radius[3], 0.0).max(0.0),
    ];
    let radius_y_source = item.radius_y.unwrap_or(radius);
    let radius_y = [
        finite_or(radius_y_source[0], 0.0).max(0.0),
        finite_or(radius_y_source[1], 0.0).max(0.0),
        finite_or(radius_y_source[2], 0.0).max(0.0),
        finite_or(radius_y_source[3], 0.0).max(0.0),
    ];
    let color = normalize_color4(item.color, [0.0, 0.0, 0.0, 1.0]);
    let border_color = normalize_color4(item.border_color, [0.0, 0.0, 0.0, 0.0]);
    let extra = [
        finite_or(item.extra[0], 0.0),
        finite_or(item.extra[1], 0.0),
        finite_or(item.extra[2], 0.0),
        finite_or(item.extra[3], 0.0),
    ];
    let clip = match &item.clip_rect {
        Some(c) => [
            finite_or(c[0], 0.0),
            finite_or(c[1], 0.0),
            finite_or(c[2], 0.0),
            finite_or(c[3], 0.0),
        ],
        None => NO_CLIP,
    };
    let uv_source = match (&item.glyph_uvs, &item.uv_rect) {
        (Some(uv), _) => *uv,
        (None, Some(uv)) => *uv,
        (None, None) => DEFAULT_UV,
    };
    let uv = [
        finite_or(uv_source[0], 0.0),
        finite_or(uv_source[1], 0.0),
        finite_or(uv_source[2], 1.0),
        finite_or(uv_source[3], 1.0),
    ];
    let kind = finite_or(item.kind, KIND_BOX);
    let tex_page = exact_int(item.tex_or_atlas_page, 0.0).max(0.0);
    let aux = exact_int(item.aux_handle, -1.0);
    let matrix = [
        finite_or(item.matrix[0], 0.0),
        finite_or(item.matrix[1], 0.0),
        finite_or(item.matrix[2], 0.0),
        finite_or(item.matrix[3], 0.0),
        finite_or(item.matrix[4], 0.0),
        finite_or(item.matrix[5], 0.0),
    ];
    let origin = match item.transform_origin {
        Some(o) => [finite_or(o[0], 0.0), finite_or(o[1], 0.0)],
        None => [0.0, 0.0],
    };
    let mut flags: u32 = item.flags;

    let mut packed_extra = extra;
    let mut packed_border_color = border_color;
    let mut packed_uv = uv;

    let is_box = kind == KIND_BOX || kind == 0.0;
    if is_box {
        if let Some(a_extra) = &item.a_extra {
            packed_extra = [
                finite_or(a_extra[0], 0.0),
                finite_or(a_extra[1], 0.0),
                finite_or(a_extra[2], 0.0),
                finite_or(a_extra[3], 0.0),
            ];
        } else {
            let pattern = item.border_style.map(|c| c as f64).unwrap_or(0.0);
            if pattern == BORDER_STYLE_DASHED as f64 || pattern == BORDER_STYLE_DOTTED as f64 {
                packed_extra = [extra[0], pattern, extra[2], extra[3]];
            }
        }
    }
    if is_box {
        let packed_pattern = js_round(finite_or(packed_extra[1], 0.0));
        if packed_pattern == BORDER_STYLE_DASHED as f64
            || packed_pattern == BORDER_STYLE_DOTTED as f64
        {
            if let Some(widths) = &item.border_widths {
                let w4 = [
                    finite_or(widths[0], 0.0).max(0.0),
                    finite_or(widths[1], 0.0).max(0.0),
                    finite_or(widths[2], 0.0).max(0.0),
                    finite_or(widths[3], 0.0).max(0.0),
                ];
                packed_uv = if w4[0] == w4[1] && w4[1] == w4[2] && w4[2] == w4[3] {
                    [0.0, 0.0, 0.0, 0.0]
                } else {
                    w4
                };
            } else if item.uv_rect.is_none() {
                packed_uv = [0.0, 0.0, 0.0, 0.0];
            }
        }
    }
    if kind == KIND_GLYPH {
        if let Some(stroke) = item.text_stroke.as_ref().and_then(normalize_stroke) {
            flags |= INSTANCE_FLAG_GLYPH_STROKE;
            packed_extra = [stroke.width, 1.5, 0.0, 0.0];
            packed_border_color = stroke.color;
        }
    }

    let mut out = [0.0f64; INSTANCE_STRIDE_FLOATS];
    // aPosSize
    out[0..4].copy_from_slice(&rect);
    // aMatLoc1: [a, b, c, d]
    out[4] = matrix[0];
    out[5] = matrix[1];
    out[6] = matrix[2];
    out[7] = matrix[3];
    // aMatLoc2: [tx, ty, originX, originY]
    out[8] = matrix[4];
    out[9] = matrix[5];
    out[10] = origin[0];
    out[11] = origin[1];
    // aRadius
    out[12..16].copy_from_slice(&radius);
    // aColor
    out[16..20].copy_from_slice(&color);
    // aParams: [kind, texPage, aux, flags]
    out[20] = kind;
    out[21] = tex_page.max(0.0);
    out[22] = aux;
    out[23] = flags as f64;
    // aExtra
    out[24..28].copy_from_slice(&packed_extra);
    // aBorderColor
    out[28..32].copy_from_slice(&packed_border_color);
    // aClipRect
    out[32..36].copy_from_slice(&clip);
    // aUVRect
    out[36..40].copy_from_slice(&packed_uv);
    // aRadiusY
    out[40..44].copy_from_slice(&radius_y);
    out
}

/// Write one packed item into an f32 instance buffer at `index * 44`,
/// mirroring `writeInstance`'s `Number(values[i]) || 0` store.
pub fn write_instance(target: &mut [f32], index: usize, item: &Item) {
    let fields = pack_item_fields(item);
    let base = index * INSTANCE_STRIDE_FLOATS;
    for (i, value) in fields.iter().enumerate() {
        target[base + i] = write_f32(*value);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Batch {
    pub first_instance: u32,
    pub instance_count: u32,
    pub kind: i32,
    pub texture_page: i32,
    pub has_gradient: bool,
    pub has_clip_path: bool,
    pub byte_offset: u32,
    pub byte_length: u32,
}

fn js_round_i32(v: f32) -> i32 {
    let d = v as f64;
    if !d.is_finite() {
        return 0;
    }
    (d + 0.5).floor() as i32
}

/// `computeBatchesInto` with default options: programKey null, textureKey =
/// texOrAtlasPage, gradKey default, scissor null. Consecutive instances merge
/// while `texturePage` matches; `kind` is not a merge key (mixed runs report
/// `kind = -1`, matching JS `_mixKind`).
pub fn compute_batches(instances: &[f32]) -> Vec<Batch> {
    let count = instances.len() / INSTANCE_STRIDE_FLOATS;
    let mut out: Vec<Batch> = Vec::new();
    if count == 0 {
        return out;
    }
    let off_params = 20usize;
    let off_flags = 23usize;
    let mut open_index: Option<usize> = None;
    let mut open_tex_key: f64 = 0.0;
    let mut open_kind_mixed = false;
    for i in 0..count {
        let base = i * INSTANCE_STRIDE_FLOATS;
        let kind = js_round_i32(instances[base + off_params]);
        let tex_page_f = instances[base + off_params + 1] as f64;
        let tex_page = if tex_page_f.is_finite() {
            tex_page_f as i32
        } else {
            0
        };
        let flags = js_round_i32(instances[base + off_flags]);
        let is_gradient = kind == KIND_LINEAR_GRAD
            || kind == KIND_RADIAL_GRAD
            || kind == CONIC_GRAD_KIND
            || (flags & INSTANCE_FLAG_GLYPH_GRADIENT_FILL as i32) != 0;
        let has_clip = (flags & INSTANCE_FLAG_CLIP_PATH as i32) != 0;

        // Default options: programKey null, texture handle null, textureKey =
        // texPage, gradKey default, scissor null. Merge condition reduces to
        // exact texPage equality (same f32 read as JS `Object.is`).
        let merges = open_index.is_some() && open_tex_key == tex_page_f;
        if merges {
            let batch = &mut out[open_index.unwrap()];
            batch.instance_count += 1;
            batch.byte_length = batch.instance_count * INSTANCE_STRIDE_BYTES;
            if batch.kind != kind && !open_kind_mixed {
                open_kind_mixed = true;
                batch.kind = -1;
            }
            batch.has_gradient = batch.has_gradient || is_gradient;
            batch.has_clip_path = batch.has_clip_path || has_clip;
            continue;
        }
        let slot = out.len();
        out.push(Batch {
            first_instance: i as u32,
            instance_count: 1,
            kind,
            texture_page: tex_page,
            has_gradient: is_gradient,
            has_clip_path: has_clip,
            byte_offset: (i as u32) * INSTANCE_STRIDE_BYTES,
            byte_length: INSTANCE_STRIDE_BYTES,
        });
        open_index = Some(slot);
        open_tex_key = tex_page_f;
        open_kind_mixed = false;
    }
    out
}

/// Serialize batches into the 8-u32 output row layout.
pub fn serialize_batches(batches: &[Batch], out: &mut Vec<u32>) {
    out.clear();
    for batch in batches {
        out.push(batch.first_instance);
        out.push(batch.instance_count);
        out.push(batch.kind as u32);
        out.push(batch.texture_page as u32);
        out.push(if batch.has_gradient { 1 } else { 0 });
        out.push(if batch.has_clip_path { 1 } else { 0 });
        out.push(batch.byte_offset);
        out.push(batch.byte_length);
    }
}

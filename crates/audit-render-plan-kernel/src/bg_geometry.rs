//! M424 GEOM-2 G2-b render kernel slice — Cargo feature `abi-v10`.
//!
//! Consumes the UST1 `backgroundLayers` per-layer geometry fields
//! (`size_kind`, `size_x`, `size_y`, `position_x`, `position_y`, `repeat_x`,
//! `repeat_y`, `clip`, `origin`) and emits per-tile geometry rows exposed
//! through `air_render_bg_geometry_count` / `_ptr` / `_stride_floats`
//! (stride 24 f32).
//!
//! The math mirrors the JS oracle `src/air-assembly/background-geometry.mjs`
//! (M854 / M935 / M974):
//!
//! - `resolveLayerTileRects` — positioning area (per `origin` + node border /
//!   padding insets), image size, positioned origin, per-axis repeat intervals
//!   (`repeat` / `no-repeat` / `space` / `round`), clipping to the painting
//!   area (`clip`), the default full-box `null` signal (a single tile covering
//!   the whole clip area = legacy paint) and the `MAX_BACKGROUND_TILES` budget;
//! - `resolveLayerImageGeometry` — the positioning area rect and the
//!   positioned image rect (`area.x + offset.x`, `area.y + offset.y`, image
//!   size) through the exported `resolveBackgroundSizePx` /
//!   `resolveBackgroundPositionPx` helpers;
//! - `resolveBackgroundSizePx` — `cover` / `contain` aspect-preserving scale
//!   (area size when the natural size is unknown), explicit lengths with the
//!   `auto` axis rules (natural aspect ratio when both natural axes are known,
//!   else the area axis);
//! - `resolveBackgroundPositionPx` — CSS percentage formula
//!   `(areaSize - imageSize) * pct` and the edge keyword offsets.
//!
//! Lengths resolve through the shared context (`GradientContext`: element font
//! size, session root font size, session viewport): `px` / `%` / `em` / `rem`
//! / `vw` / `vh` / `ch` (0.5em fallback) / `linear` (calc `pct% + pxTerm`).
//! Unset / `auto` units resolve to no concrete length (JS `resolveLength`
//! returns null -> auto axis / zero offset). Image layers (kind 3) take their
//! natural size from the staged S2d `ResourceTable.natural` (unknown when the
//! resource is absent or has no positive natural size); gradient layers have
//! no intrinsic size (natural = null).
//!
//! A row is emitted per concrete tile when the layer resolves to concrete tile
//! rects; otherwise one summary row is emitted for the layer with `tileCount
//! = 0` and a `BG_GEOMETRY_FLAG_*` bit recording the JS outcome (`KEEP_LEGACY`
//! for the default full-box `null` result, `TILE_BUDGET` additionally when the
//! tile budget was exceeded, `EMPTY` for the empty-tiles `[]` result).
//!
//! Feature code 30 (`FEATURE_BG_GEOMETRY_PADDING_UNIT`) fails closed when a
//! node resolving a `backgroundLayers` row carries a non-px padding unit in
//! style words 27..34 (`padding_non_px`); the px-only insets model cannot
//! resolve the content box the JS oracle resolves against the viewport.

use audit_ust1::{Axis, Length};

/// Background-layer geometry output table row stride in f32 words (96 B).
pub const BG_GEOMETRY_STRIDE_FLOATS: usize = 24;
pub const BG_GEOMETRY_OFF_NODE_ID: usize = 0;
pub const BG_GEOMETRY_OFF_LAYER_INDEX: usize = 1;
pub const BG_GEOMETRY_OFF_LAYER_COUNT: usize = 2;
pub const BG_GEOMETRY_OFF_TILE_INDEX: usize = 3;
pub const BG_GEOMETRY_OFF_TILE_COUNT: usize = 4;
pub const BG_GEOMETRY_OFF_LAYER_KIND: usize = 5;
pub const BG_GEOMETRY_OFF_SIZE_KIND: usize = 6;
pub const BG_GEOMETRY_OFF_REPEAT_X: usize = 7;
pub const BG_GEOMETRY_OFF_REPEAT_Y: usize = 8;
pub const BG_GEOMETRY_OFF_CLIP: usize = 9;
pub const BG_GEOMETRY_OFF_ORIGIN: usize = 10;
pub const BG_GEOMETRY_OFF_FLAGS: usize = 11;
pub const BG_GEOMETRY_OFF_TILE_RECT: usize = 12;
pub const BG_GEOMETRY_OFF_AREA_RECT: usize = 16;
pub const BG_GEOMETRY_OFF_IMAGE_RECT: usize = 20;

/// JS `resolveLayerTileRects` returned `null` (default full-box paint: the
/// single clipped tile covers the whole clip area = the legacy paint, so the
/// consumer keeps the legacy full-box quad).
pub const BG_GEOMETRY_FLAG_KEEP_LEGACY: u32 = 1 << 0;
/// JS `resolveLayerTileRects` returned `[]` (empty positioning area or empty
/// image size: the layer paints nothing).
pub const BG_GEOMETRY_FLAG_EMPTY: u32 = 1 << 1;
/// The tile count would exceed `MAX_BACKGROUND_TILES`; combined with
/// `BG_GEOMETRY_FLAG_KEEP_LEGACY` (JS returns `null` for the budget case).
pub const BG_GEOMETRY_FLAG_TILE_BUDGET: u32 = 1 << 2;
/// The layer `clip` code is `text` (4); the clip area falls back to the
/// positioning area (JS `geom.clip !== 'text'` guard).
pub const BG_GEOMETRY_FLAG_CLIP_TEXT: u32 = 1 << 3;

/// JS `MAX_BACKGROUND_TILES`: tile budget per layer (`resolveLayerTileRects`).
pub const MAX_BACKGROUND_TILES: usize = 1024;

/// UST1 `SIDE_V2_BG_REPEAT` codes.
pub const BG_REPEAT_UNSET: u32 = 0;
pub const BG_REPEAT_REPEAT: u32 = 1;
pub const BG_REPEAT_NO_REPEAT: u32 = 2;
pub const BG_REPEAT_SPACE: u32 = 3;
pub const BG_REPEAT_ROUND: u32 = 4;

/// UST1 `SIDE_V2_BG_SIZE_KIND` codes.
pub const BG_SIZE_UNSET: u32 = 0;
pub const BG_SIZE_AUTO: u32 = 1;
pub const BG_SIZE_COVER: u32 = 2;
pub const BG_SIZE_CONTAIN: u32 = 3;
pub const BG_SIZE_EXPLICIT: u32 = 4;

/// UST1 `SIDE_V2_BG_CLIP` codes.
pub const BG_CLIP_UNSET: u32 = 0;
pub const BG_CLIP_BORDER_BOX: u32 = 1;
pub const BG_CLIP_PADDING_BOX: u32 = 2;
pub const BG_CLIP_CONTENT_BOX: u32 = 3;
pub const BG_CLIP_TEXT: u32 = 4;

/// UST1 `SIDE_V2_BG_ORIGIN` codes.
pub const BG_ORIGIN_UNSET: u32 = 0;
pub const BG_ORIGIN_BORDER_BOX: u32 = 1;
pub const BG_ORIGIN_PADDING_BOX: u32 = 2;
pub const BG_ORIGIN_CONTENT_BOX: u32 = 3;

/// UST1 `SIDE_V2_UNIT` codes.
const UNIT_UNSET: u32 = 0;
const UNIT_PX: u32 = 1;
const UNIT_PERCENT: u32 = 2;
const UNIT_EM: u32 = 3;
const UNIT_REM: u32 = 4;
const UNIT_VW: u32 = 5;
const UNIT_VH: u32 = 6;
const UNIT_AUTO: u32 = 7;
const UNIT_LINEAR: u32 = 8;
const UNIT_CH: u32 = 9;

/// UST1 `SIDE_V2_AXIS_KIND` codes.
const AXIS_UNSET: u32 = 0;
const AXIS_KEYWORD: u32 = 1;
const AXIS_LENGTH: u32 = 2;
const AXIS_EDGE_OFFSET: u32 = 3;

/// UST1 `SIDE_V2_POSITION_KEYWORD` codes.
const KEYWORD_LEFT: u32 = 1;
const KEYWORD_RIGHT: u32 = 2;
const KEYWORD_TOP: u32 = 3;
const KEYWORD_BOTTOM: u32 = 4;

/// Per-layer backgroundLayers geometry inputs (UST1 `BackgroundLayer` fields
/// consumed by this slice plus the layer's natural size when it is an image
/// layer). `natural` is `Some([w, h])` only when the image layer's resource
/// row carries a positive finite natural size.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BgGeometryLayer {
    pub kind: u32,
    pub size_kind: u32,
    pub size_x: Length,
    pub size_y: Length,
    pub position_x: Axis,
    pub position_y: Axis,
    pub repeat_x: u32,
    pub repeat_y: u32,
    pub clip: u32,
    pub origin: u32,
    pub natural: Option<[f64; 2]>,
}

/// Length / position resolution context (reuses the session gradient context:
/// element font size from style words 75/76, session root font size
/// `air_render_set_context`, session viewport `air_render_set_viewport`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BgGeometryContext {
    pub font_size: f64,
    pub root_font_size: f64,
    pub viewport_w: f64,
    pub viewport_h: f64,
}

impl Default for BgGeometryContext {
    fn default() -> Self {
        BgGeometryContext {
            font_size: 16.0,
            root_font_size: 16.0,
            viewport_w: 0.0,
            viewport_h: 0.0,
        }
    }
}

/// Tile resolution outcome for one layer (mirror of the JS
/// `resolveLayerTileRects` return: concrete tiles, `[]`, or `null`).
#[derive(Debug, Clone, PartialEq)]
pub enum TileOutcome {
    /// Concrete clipped tile rects in the input box coordinate space.
    Tiles(Vec<[f64; 4]>),
    /// JS `[]`: empty positioning area / image size / no positive tile.
    Empty,
    /// JS `null`: default full-box paint (keep the legacy quad).
    KeepLegacy,
    /// JS `null`: tile count exceeded `MAX_BACKGROUND_TILES`.
    TileBudgetExceeded,
}

/// Resolved geometry of one layer: positioning area, positioned image rect
/// and tile outcome.
#[derive(Debug, Clone, PartialEq)]
pub struct LayerGeometry {
    pub area_rect: [f64; 4],
    pub image_rect: [f64; 4],
    pub outcome: TileOutcome,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct LenToken {
    unit: u32,
    value: f64,
    px_term: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum SizeEntry {
    Length {
        width: Option<LenToken>,
        height: Option<LenToken>,
    },
    Cover,
    Contain,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum RepeatMode {
    Repeat,
    NoRepeat,
    Space,
    Round,
}

fn finite_number(value: f64) -> Option<f64> {
    if value.is_finite() {
        Some(if value == 0.0 { 0.0 } else { value })
    } else {
        None
    }
}

/// JS `percentBaseToPx`: `(value * base) / 100` with a shared-factor fallback
/// for overflow/underflow and `-0` normalization.
fn percent_base_to_px(value: f64, base: f64) -> Option<f64> {
    if !value.is_finite() || !base.is_finite() {
        return None;
    }
    let product = value * base;
    let scaled = if product.is_finite() && product != 0.0 {
        product / 100.0
    } else {
        (value / 100.0) * base
    };
    finite_number(scaled)
}

/// JS `fontSizeBaseOrDefault`: negative / non-finite font sizes fall back to
/// the 16px default; 0 stays 0.
fn font_base(raw: f64) -> f64 {
    if raw.is_finite() && raw >= 0.0 {
        raw
    } else {
        16.0
    }
}

/// Mirror JS `resolveLength` for a UST1 `Length` (unit / value / px_term) with
/// the caller's `percent_base` (the background area axis for `%` / `linear`).
/// `ch` resolves through the JS `resolveChBase` fallback (0.5em); `unset` /
/// `auto` units and non-finite values resolve to `None` (JS `null`).
fn resolve_length_px(
    unit: u32,
    value: f64,
    px_term: f64,
    ctx: &BgGeometryContext,
    percent_base: f64,
) -> Option<f64> {
    let v = finite_number(value)?;
    let parent_font = font_base(ctx.font_size);
    let root_font = font_base(ctx.root_font_size);
    let px = match unit {
        UNIT_PX => v,
        UNIT_PERCENT => percent_base_to_px(v, percent_base)?,
        UNIT_EM => v * parent_font,
        UNIT_REM => v * root_font,
        UNIT_VW => percent_base_to_px(v, ctx.viewport_w)?,
        UNIT_VH => percent_base_to_px(v, ctx.viewport_h)?,
        UNIT_CH => v * (parent_font * 0.5),
        UNIT_LINEAR => {
            let pct_px = percent_base_to_px(v, percent_base)?;
            if !px_term.is_finite() {
                return None;
            }
            pct_px + px_term
        }
        // `unset` (0) / `auto` (7) have no concrete length (JS `resolveLength`
        // returns null for auto/none); unknown codes degrade the same way.
        _ => return None,
    };
    finite_number(px)
}

fn len_token(len: &Length) -> Option<LenToken> {
    match len.unit {
        UNIT_UNSET | UNIT_AUTO => None,
        unit => Some(LenToken {
            unit,
            value: len.value as f64,
            px_term: len.px_term as f64,
        }),
    }
}

fn size_entry(layer: &BgGeometryLayer) -> SizeEntry {
    match layer.size_kind {
        BG_SIZE_COVER => SizeEntry::Cover,
        BG_SIZE_CONTAIN => SizeEntry::Contain,
        BG_SIZE_EXPLICIT => SizeEntry::Length {
            width: len_token(&layer.size_x),
            height: len_token(&layer.size_y),
        },
        // unset (0) / auto (1): CSS auto/auto (both axes auto).
        _ => SizeEntry::Length {
            width: None,
            height: None,
        },
    }
}

fn natural_axes(natural: Option<[f64; 2]>) -> (Option<f64>, Option<f64>) {
    let one = |v: f64| {
        if v.is_finite() && v > 0.0 {
            Some(v)
        } else {
            None
        }
    };
    match natural {
        Some(n) => (one(n[0]), one(n[1])),
        None => (None, None),
    }
}

/// Mirror JS internal `resolveImageSize` (the helper `resolveLayerTileRects`
/// uses): `auto` follows the CSS rules for images without intrinsic
/// dimensions in this model (auto axis takes the positioning-area axis unless
/// a natural aspect ratio is known and the other axis is fixed); `cover` /
/// `contain` scale the natural size or fall back to the area size for
/// gradient-like layers.
fn resolve_image_size_internal(
    entry: SizeEntry,
    area: [f64; 4],
    natural: Option<[f64; 2]>,
    ctx: &BgGeometryContext,
) -> (f64, f64) {
    let (nat_w, nat_h) = natural_axes(natural);
    match entry {
        SizeEntry::Cover | SizeEntry::Contain => {
            if let (Some(nw), Some(nh)) = (nat_w, nat_h) {
                let scale = if matches!(entry, SizeEntry::Cover) {
                    (area[2] / nw).max(area[3] / nh)
                } else {
                    (area[2] / nw).min(area[3] / nh)
                };
                return (nw * scale, nh * scale);
            }
            (area[2], area[3])
        }
        SizeEntry::Length { width, height } => {
            let mut w = width.and_then(|t| {
                resolve_length_px(t.unit, t.value, t.px_term, ctx, area[2])
            });
            let mut h = height.and_then(|t| {
                resolve_length_px(t.unit, t.value, t.px_term, ctx, area[3])
            });
            if let Some(v) = w {
                if v < 0.0 {
                    w = None;
                }
            }
            if let Some(v) = h {
                if v < 0.0 {
                    h = None;
                }
            }
            if w.is_none() && h.is_none() {
                return (area[2], area[3]);
            }
            let w = match w {
                Some(v) => v,
                None => {
                    if let (Some(nw), Some(nh), Some(hv)) = (nat_w, nat_h, h) {
                        if hv > 0.0 {
                            (hv * nw) / nh
                        } else {
                            area[2]
                        }
                    } else {
                        area[2]
                    }
                }
            };
            let h = match h {
                Some(v) => v,
                None => {
                    if let (Some(nw), Some(nh)) = (nat_w, nat_h) {
                        if w > 0.0 {
                            (w * nh) / nw
                        } else {
                            area[3]
                        }
                    } else {
                        area[3]
                    }
                }
            };
            (w, h)
        }
    }
}

/// JS `sanitizeArea`: finite start (else 0), non-negative finite dimensions
/// (else 0).
fn sanitize_area(area: [f64; 4]) -> [f64; 4] {
    let dim = |v: f64| {
        if v.is_finite() && v >= 0.0 {
            if v == 0.0 {
                0.0
            } else {
                v
            }
        } else {
            0.0
        }
    };
    let start = |v: f64| {
        if v.is_finite() {
            if v == 0.0 {
                0.0
            } else {
                v
            }
        } else {
            0.0
        }
    };
    [start(area[0]), start(area[1]), dim(area[2]), dim(area[3])]
}

/// Mirror JS exported `resolveBackgroundSizePx` (the helper
/// `resolveLayerImageGeometry` uses). Differs from the internal
/// `resolveImageSize` on the single-auto-axis fallback (prefers the known
/// natural axis) and on the final non-negative finite clamp.
fn resolve_background_size_px(
    entry: SizeEntry,
    area: [f64; 4],
    natural: Option<[f64; 2]>,
    ctx: &BgGeometryContext,
) -> (f64, f64) {
    let safe_area = sanitize_area(area);
    let (nat_w, nat_h) = natural_axes(natural);
    let has_ratio = nat_w.is_some() && nat_h.is_some();
    match entry {
        SizeEntry::Cover | SizeEntry::Contain => {
            if !has_ratio || !(safe_area[2] > 0.0) || !(safe_area[3] > 0.0) {
                return (safe_area[2], safe_area[3]);
            }
            let (nw, nh) = (nat_w.unwrap(), nat_h.unwrap());
            let scale = if matches!(entry, SizeEntry::Cover) {
                (safe_area[2] / nw).max(safe_area[3] / nh)
            } else {
                (safe_area[2] / nw).min(safe_area[3] / nh)
            };
            (nw * scale, nh * scale)
        }
        SizeEntry::Length { width, height } => {
            let mut w = width.and_then(|t| {
                resolve_length_px(t.unit, t.value, t.px_term, ctx, safe_area[2])
            });
            let mut h = height.and_then(|t| {
                resolve_length_px(t.unit, t.value, t.px_term, ctx, safe_area[3])
            });
            if let Some(v) = w {
                if v < 0.0 {
                    w = None;
                }
            }
            if let Some(v) = h {
                if v < 0.0 {
                    h = None;
                }
            }
            if w.is_none() && h.is_none() {
                return (
                    nat_w.unwrap_or(safe_area[2]),
                    nat_h.unwrap_or(safe_area[3]),
                );
            }
            let w = match w {
                Some(v) => v,
                None => {
                    if has_ratio && h.map_or(false, |hv| hv > 0.0) {
                        (h.unwrap() * nat_w.unwrap()) / nat_h.unwrap()
                    } else {
                        nat_w.unwrap_or(safe_area[2])
                    }
                }
            };
            let h = match h {
                Some(v) => v,
                None => {
                    if has_ratio && w > 0.0 {
                        (w * nat_h.unwrap()) / nat_w.unwrap()
                    } else {
                        nat_h.unwrap_or(safe_area[3])
                    }
                }
            };
            let clean = |v: f64| {
                if v.is_finite() && v >= 0.0 {
                    if v == 0.0 {
                        0.0
                    } else {
                        v
                    }
                } else {
                    0.0
                }
            };
            (clean(w), clean(h))
        }
    }
}

fn keyword_offset(keyword: u32, area_start: f64, span: f64, off: f64) -> f64 {
    match keyword {
        KEYWORD_LEFT | KEYWORD_TOP => area_start + off,
        KEYWORD_RIGHT | KEYWORD_BOTTOM => area_start + span - off,
        _ => area_start + span / 2.0,
    }
}

/// Mirror JS `resolvePositionAxisPx`: the CSS percentage formula
/// `areaStart + (areaSize - imageSize) * pct` and the edge keyword offsets.
fn resolve_position_axis_px(
    axis: &Axis,
    area_start: f64,
    area_size: f64,
    image_size: f64,
    ctx: &BgGeometryContext,
) -> f64 {
    let span = area_size - image_size;
    match axis.kind {
        AXIS_UNSET => area_start,
        AXIS_KEYWORD => keyword_offset(axis.keyword, area_start, span, 0.0),
        AXIS_LENGTH => match resolve_length_px(
            axis.unit,
            axis.value as f64,
            axis.px_term as f64,
            ctx,
            span,
        ) {
            Some(px) => area_start + px,
            None => area_start,
        },
        AXIS_EDGE_OFFSET => {
            let off = resolve_length_px(
                axis.unit,
                axis.value as f64,
                axis.px_term as f64,
                ctx,
                span,
            )
            .unwrap_or(0.0);
            keyword_offset(axis.keyword, area_start, span, off)
        }
        _ => area_start,
    }
}

fn repeat_mode(code: u32) -> RepeatMode {
    match code {
        BG_REPEAT_NO_REPEAT => RepeatMode::NoRepeat,
        BG_REPEAT_SPACE => RepeatMode::Space,
        BG_REPEAT_ROUND => RepeatMode::Round,
        // unset (0) and repeat (1) both tile from the positioned origin.
        _ => RepeatMode::Repeat,
    }
}

/// Mirror JS `tileAxisIntervals`: intervals `[start, size]` tiling one axis.
fn tile_axis_intervals(
    area_start: f64,
    area_size: f64,
    image_size: f64,
    origin: f64,
    mode: RepeatMode,
) -> Vec<(f64, f64)> {
    if !(image_size > 0.0) || !(area_size > 0.0) {
        return Vec::new();
    }
    match mode {
        RepeatMode::NoRepeat => vec![(origin, image_size)],
        RepeatMode::Space => {
            let count = (area_size / image_size).floor();
            if count < 2.0 {
                return vec![(origin, image_size)];
            }
            let gap = (area_size - count * image_size) / (count - 1.0);
            let mut out = Vec::with_capacity(count as usize);
            for i in 0..(count as usize) {
                out.push((area_start + i as f64 * (image_size + gap), image_size));
            }
            out
        }
        RepeatMode::Round => {
            let count = (area_size / image_size).round().max(1.0);
            let size = area_size / count;
            let mut out = Vec::with_capacity(count as usize);
            for i in 0..(count as usize) {
                out.push((area_start + i as f64 * size, size));
            }
            out
        }
        RepeatMode::Repeat => {
            let first = origin - ((origin - area_start) / image_size).ceil() * image_size;
            let mut out = Vec::new();
            let mut start = first;
            while start < area_start + area_size {
                out.push((start, image_size));
                if out.len() > MAX_BACKGROUND_TILES {
                    return out;
                }
                start += image_size;
            }
            out
        }
    }
}

fn intersects_positive(a: [f64; 4], b: [f64; 4]) -> Option<[f64; 4]> {
    let x = a[0].max(b[0]);
    let y = a[1].max(b[1]);
    let right = (a[0] + a[2]).min(b[0] + b[2]);
    let bottom = (a[1] + a[3]).min(b[1] + b[3]);
    if !(right > x) || !(bottom > y) {
        return None;
    }
    Some([x, y, right - x, bottom - y])
}

fn inset_area(box_rect: [f64; 4], insets: [f64; 4]) -> [f64; 4] {
    let [top, right, bottom, left] = insets;
    let x = box_rect[0] + left;
    let y = box_rect[1] + top;
    let w = (box_rect[2] - left - right).max(0.0);
    let h = (box_rect[3] - top - bottom).max(0.0);
    [x, y, w, h]
}

/// JS `areaForBoxKeyword` over the UST1 box codes (`1` border-box,
/// `2` padding-box, `3` content-box; anything else = the border box).
fn area_for_box_keyword(
    box_rect: [f64; 4],
    keyword: u32,
    border: [f64; 4],
    padding: [f64; 4],
) -> [f64; 4] {
    match keyword {
        BG_ORIGIN_PADDING_BOX => inset_area(box_rect, border),
        BG_ORIGIN_CONTENT_BOX => {
            let mut both = [0.0; 4];
            for i in 0..4 {
                both[i] = border[i] + padding[i];
            }
            inset_area(box_rect, both)
        }
        _ => box_rect,
    }
}

/// JS `resolveOriginArea`: `border-box` / `content-box` keep their keyword;
/// every other code (unset / padding-box) defaults to `padding-box`.
fn resolve_origin_area(
    box_rect: [f64; 4],
    origin: u32,
    border: [f64; 4],
    padding: [f64; 4],
) -> [f64; 4] {
    let keyword = match origin {
        BG_ORIGIN_BORDER_BOX => BG_ORIGIN_BORDER_BOX,
        BG_ORIGIN_CONTENT_BOX => BG_ORIGIN_CONTENT_BOX,
        _ => BG_ORIGIN_PADDING_BOX,
    };
    area_for_box_keyword(box_rect, keyword, border, padding)
}

fn approx_eq_rect(a: [f64; 4], b: [f64; 4]) -> bool {
    (a[0] - b[0]).abs() <= 1e-9
        && (a[1] - b[1]).abs() <= 1e-9
        && (a[2] - b[2]).abs() <= 1e-9
        && (a[3] - b[3]).abs() <= 1e-9
}

/// Mirror JS `resolveLayerTileRects`: tile rects for one layer inside the
/// border box `box_rect` (screen-space px, same coordinate space as the
/// emitted item rects), clipped to the painting area.
fn resolve_layer_tile_rects(
    box_rect: [f64; 4],
    layer: &BgGeometryLayer,
    border: [f64; 4],
    padding: [f64; 4],
    ctx: &BgGeometryContext,
) -> TileOutcome {
    if !(box_rect[2] > 0.0) || !(box_rect[3] > 0.0) {
        return TileOutcome::KeepLegacy;
    }
    let area = resolve_origin_area(box_rect, layer.origin, border, padding);
    if !(area[2] > 0.0) || !(area[3] > 0.0) {
        return TileOutcome::Empty;
    }
    let clip_area = match layer.clip {
        BG_CLIP_BORDER_BOX | BG_CLIP_PADDING_BOX | BG_CLIP_CONTENT_BOX => {
            area_for_box_keyword(box_rect, layer.clip, border, padding)
        }
        // unset (0) / text (4): the clip area falls back to the positioning area.
        _ => area,
    };
    let image = resolve_image_size_internal(size_entry(layer), area, layer.natural, ctx);
    if !(image.0 > 0.0) || !(image.1 > 0.0) {
        return TileOutcome::Empty;
    }
    let origin_x = resolve_position_axis_px(&layer.position_x, area[0], area[2], image.0, ctx);
    let origin_y = resolve_position_axis_px(&layer.position_y, area[1], area[3], image.1, ctx);
    let x_intervals = tile_axis_intervals(
        area[0],
        area[2],
        image.0,
        origin_x,
        repeat_mode(layer.repeat_x),
    );
    let y_intervals = tile_axis_intervals(
        area[1],
        area[3],
        image.1,
        origin_y,
        repeat_mode(layer.repeat_y),
    );
    if x_intervals.is_empty() || y_intervals.is_empty() {
        return TileOutcome::Empty;
    }
    if x_intervals.len() * y_intervals.len() > MAX_BACKGROUND_TILES {
        return TileOutcome::TileBudgetExceeded;
    }
    let mut tiles: Vec<[f64; 4]> = Vec::new();
    for y in &y_intervals {
        for x in &x_intervals {
            if let Some(clipped) = intersects_positive([x.0, y.0, x.1, y.1], clip_area) {
                tiles.push(clipped);
            }
        }
    }
    if tiles.is_empty() {
        return TileOutcome::Empty;
    }
    if tiles.len() > MAX_BACKGROUND_TILES {
        return TileOutcome::TileBudgetExceeded;
    }
    // Default full-box paint: a single tile covering the whole clip area is
    // exactly the legacy paint, so signal "keep legacy".
    if tiles.len() == 1
        && approx_eq_rect(tiles[0], clip_area)
        && approx_eq_rect(clip_area, box_rect)
    {
        return TileOutcome::KeepLegacy;
    }
    TileOutcome::Tiles(tiles)
}

/// Mirror JS `resolveLayerImageGeometry`: the positioning area rect and the
/// positioned image rect (`area.x + offset.x`, `area.y + offset.y`,
/// `imageSize.w`, `imageSize.h`). Returns `None` when the box / area / image
/// size is unusable (JS returns `null`).
fn resolve_layer_image_geometry(
    box_rect: [f64; 4],
    layer: &BgGeometryLayer,
    border: [f64; 4],
    padding: [f64; 4],
    ctx: &BgGeometryContext,
) -> Option<([f64; 4], [f64; 4])> {
    if !(box_rect[2] > 0.0) || !(box_rect[3] > 0.0) {
        return None;
    }
    let safe_box = sanitize_area(box_rect);
    let area = sanitize_area(resolve_origin_area(safe_box, layer.origin, border, padding));
    if !(area[2] > 0.0) || !(area[3] > 0.0) {
        return None;
    }
    let image_size = resolve_background_size_px(size_entry(layer), area, layer.natural, ctx);
    if !(image_size.0 > 0.0) || !(image_size.1 > 0.0) {
        return None;
    }
    // `resolveBackgroundPositionPx` resolves each axis against `areaStart = 0`
    // with `percentBase = areaSize - imageSize`, then the caller adds the
    // area origin.
    let off_x = resolve_position_axis_px(&layer.position_x, 0.0, area[2], image_size.0, ctx);
    let off_y = resolve_position_axis_px(&layer.position_y, 0.0, area[3], image_size.1, ctx);
    let off_x = finite_number(off_x).unwrap_or(0.0);
    let off_y = finite_number(off_y).unwrap_or(0.0);
    let image_rect = [
        area[0] + off_x,
        area[1] + off_y,
        image_size.0,
        image_size.1,
    ];
    Some((area, image_rect))
}

/// Resolve one background layer's geometry inside the border box `box_rect`
/// (screen-space px). `border` / `padding` are `[top, right, bottom, left]`
/// px insets from style words 35..42 / 27..34.
pub fn resolve_layer_geometry(
    box_rect: [f64; 4],
    border: [f64; 4],
    padding: [f64; 4],
    layer: &BgGeometryLayer,
    ctx: &BgGeometryContext,
) -> LayerGeometry {
    let outcome = resolve_layer_tile_rects(box_rect, layer, border, padding, ctx);
    let (area_rect, image_rect) = match resolve_layer_image_geometry(box_rect, layer, border, padding, ctx)
    {
        Some((area, image)) => (area, image),
        None => ([0.0; 4], [0.0; 4]),
    };
    LayerGeometry {
        area_rect,
        image_rect,
        outcome,
    }
}

fn push_row(
    out: &mut Vec<f32>,
    node_id: i32,
    layer_index: u32,
    layer_count: u32,
    tile_index: u32,
    tile_count: u32,
    layer: &BgGeometryLayer,
    flags: u32,
    tile_rect: [f64; 4],
    geometry: &LayerGeometry,
) {
    let mut row = [0.0f32; BG_GEOMETRY_STRIDE_FLOATS];
    row[BG_GEOMETRY_OFF_NODE_ID] = node_id as f32;
    row[BG_GEOMETRY_OFF_LAYER_INDEX] = layer_index as f32;
    row[BG_GEOMETRY_OFF_LAYER_COUNT] = layer_count as f32;
    row[BG_GEOMETRY_OFF_TILE_INDEX] = tile_index as f32;
    row[BG_GEOMETRY_OFF_TILE_COUNT] = tile_count as f32;
    row[BG_GEOMETRY_OFF_LAYER_KIND] = layer.kind as f32;
    row[BG_GEOMETRY_OFF_SIZE_KIND] = layer.size_kind as f32;
    row[BG_GEOMETRY_OFF_REPEAT_X] = layer.repeat_x as f32;
    row[BG_GEOMETRY_OFF_REPEAT_Y] = layer.repeat_y as f32;
    row[BG_GEOMETRY_OFF_CLIP] = layer.clip as f32;
    row[BG_GEOMETRY_OFF_ORIGIN] = layer.origin as f32;
    row[BG_GEOMETRY_OFF_FLAGS] = flags as f32;
    for i in 0..4 {
        row[BG_GEOMETRY_OFF_TILE_RECT + i] = crate::out_f32(tile_rect[i]);
        row[BG_GEOMETRY_OFF_AREA_RECT + i] = crate::out_f32(geometry.area_rect[i]);
        row[BG_GEOMETRY_OFF_IMAGE_RECT + i] = crate::out_f32(geometry.image_rect[i]);
    }
    out.extend_from_slice(&row);
}

/// Append the geometry rows of one layer to `out`: one row per concrete tile
/// when `outcome` is `Tiles`, otherwise one summary row (`tileCount = 0`) with
/// the outcome flag bits.
pub fn push_layer_rows(
    out: &mut Vec<f32>,
    node_id: i32,
    layer_index: u32,
    layer_count: u32,
    layer: &BgGeometryLayer,
    geometry: &LayerGeometry,
) {
    let mut base_flags = 0u32;
    if layer.clip == BG_CLIP_TEXT {
        base_flags |= BG_GEOMETRY_FLAG_CLIP_TEXT;
    }
    match &geometry.outcome {
        TileOutcome::Tiles(tiles) => {
            let tile_count = tiles.len() as u32;
            for (tile_index, tile) in tiles.iter().enumerate() {
                push_row(
                    out,
                    node_id,
                    layer_index,
                    layer_count,
                    tile_index as u32,
                    tile_count,
                    layer,
                    base_flags,
                    *tile,
                    geometry,
                );
            }
        }
        TileOutcome::Empty => push_row(
            out,
            node_id,
            layer_index,
            layer_count,
            0,
            0,
            layer,
            base_flags | BG_GEOMETRY_FLAG_EMPTY,
            [0.0; 4],
            geometry,
        ),
        TileOutcome::KeepLegacy => push_row(
            out,
            node_id,
            layer_index,
            layer_count,
            0,
            0,
            layer,
            base_flags | BG_GEOMETRY_FLAG_KEEP_LEGACY,
            [0.0; 4],
            geometry,
        ),
        TileOutcome::TileBudgetExceeded => push_row(
            out,
            node_id,
            layer_index,
            layer_count,
            0,
            0,
            layer,
            base_flags | BG_GEOMETRY_FLAG_KEEP_LEGACY | BG_GEOMETRY_FLAG_TILE_BUDGET,
            [0.0; 4],
            geometry,
        ),
    }
}

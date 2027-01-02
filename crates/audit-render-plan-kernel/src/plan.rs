//! Box + text-glyph paint slice: traversal, clip, item emission.
//!
//! Mirrors the corresponding subset of `src/air-runtime/render-plan.mjs`:
//! `visit` / `visitTextNode` / `paintBoxSurface` (combined background+border
//! path only) / `emitItem` / `classifyChildren` / `contentClipRect` /
//! `resolveBoxRadii` / `rectIntersectsClip`. All arithmetic is f64 over
//! f32-widened inputs, matching JS number math; item row serialization rounds
//! to f32 once at the output boundary.

use crate::gradient::{
    decode_gradient, gradient_color_at_frame_position, radial_geometry_of, GradientKind,
    GradientStop, GradientTable, GradientTableBuilder, NormalizedGradient,
};
use crate::style::{
    decode_style, decode_z_index, DecodedStyle, StyleError, BORDER_STYLE_DASHED,
    BORDER_STYLE_DOTTED,
};
use crate::transform::{
    decode_transform, resolve_origin_axes_px, Matrix6, OriginAxis,
};
#[cfg(all(feature = "abi-v2", not(feature = "abi-v5")))]
use crate::side_tables::{resolve_ust1_background_layers, BackgroundGradientLayer};
#[cfg(feature = "abi-v2")]
use crate::side_tables::{
    resolve_ust1_gradient, resolve_ust1_shadow, resolve_ust1_text_extras,
    resolve_ust1_transform, ClipTable, ClipTableBuilder, ResolvedClipShape, ResolvedShadowLayer,
    ResolvedShadowRow, ResolvedTextExtras, ResolvedTextShadowLayer, RowResolveError, SideTableSet,
};
#[cfg(all(feature = "abi-v2", not(feature = "abi-v8")))]
use crate::side_tables::resolve_ust1_clip_shape;
#[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
use crate::side_tables::{
    resolve_ust1_background_layers_v5, BackgroundLayerPlan,
};
#[cfg(feature = "abi-v5")]
use crate::s2d::{self, DecodedImagesRow, ImageItemRecord, ResolvedResource};
#[cfg(feature = "abi-v6")]
use crate::s2f;
#[cfg(feature = "abi-v7")]
use crate::s2i::{S2iGlyphGradient, S2iHaloLayer, S2iSideData};
#[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
use crate::side_tables::{resolve_ust1_backdrop_filter, resolve_ust1_filter};
#[cfg(feature = "abi-v4")]
use crate::side_tables::{
    resolve_ust1_backdrop_filter_v4, resolve_ust1_filter_state, ResolvedFilterState,
};
use crate::{
    clamp01, f32_bits_to_f64, finite_or, out_f32, DEFAULT_UV, GLYPH_STRIDE_U32,
    GRADIENT_STOP_STRIDE_U32, GRADIENT_STRIDE_U32, IDENTITY_MATRIX, INSTANCE_FLAG_GRADIENT_REPEAT,
    DECO_LINE_LINE_THROUGH, DECO_LINE_OVERLINE, DECO_LINE_UNDERLINE, DECO_STYLE_DASHED,
    DECO_STYLE_DOTTED, DECO_STYLE_DOUBLE, DECO_STYLE_SOLID, DECO_STYLE_WAVY, ITEM_OFF_TEXT_META,
    ROLE_CODE_SELECTION, ROLE_CODE_TEXT_DECORATION, TEXT_GRADIENT_MAX_STOPS,
    TEXT_GRADIENT_STOP_START, TEXT_GRADIENT_STOP_WORDS, TEXT_META_DECORATION,
    TEXT_META_DECO_LINE_SHIFT, TEXT_META_DECO_STYLE_SHIFT, TEXT_META_ELLIPSIS,
    TEXT_META_KIND_DECORATION, TEXT_META_KIND_ELLIPSIS, TEXT_META_KIND_SELECTION,
    TEXT_META_KIND_TEXT_GRADIENT, TEXT_META_KIND_TEXT_PAINT, TEXT_META_MAGIC, TEXT_META_SELECTED, TEXT_META_SELECTION,
    TEXT_META_TEXT_GRADIENT,
    ITEM_MATRIX_OFF_MATRIX, ITEM_MATRIX_OFF_ORIGIN, ITEM_MATRIX_STRIDE_FLOATS, ITEM_OFF_AUX_HANDLE,
    ITEM_OFF_A_EXTRA, ITEM_OFF_A_EXTRA_PRESENT, ITEM_OFF_BORDER_COLOR, ITEM_OFF_BORDER_STYLE,
    ITEM_OFF_BORDER_STYLE_PRESENT, ITEM_OFF_BORDER_WIDTH, ITEM_OFF_BORDER_WIDTHS,
    ITEM_OFF_BORDER_WIDTHS_PRESENT, ITEM_OFF_CLIP_PRESENT, ITEM_OFF_CLIP_RECT, ITEM_OFF_COLOR,
    ITEM_OFF_EXTRA, ITEM_OFF_FLAGS, ITEM_OFF_GLYPH_UVS, ITEM_OFF_GLYPH_UVS_PRESENT, ITEM_OFF_KIND,
    ITEM_OFF_NODE_ID, ITEM_OFF_OPACITY, ITEM_OFF_PLACEHOLDER, ITEM_OFF_PSEUDO, ITEM_OFF_RADIUS,
    ITEM_OFF_RADIUS_Y, ITEM_OFF_RADIUS_Y_PRESENT, ITEM_OFF_RECT, ITEM_OFF_ROLE,
    ITEM_OFF_TEXTURE_REF, ITEM_OFF_TEXTURE_REF_PRESENT, ITEM_OFF_TEXT_STROKE_COLOR,
    ITEM_OFF_TEXT_STROKE_PRESENT, ITEM_OFF_TEXT_STROKE_WIDTH, ITEM_OFF_TEX_PAGE, ITEM_OFF_UV_RECT,
    ITEM_OFF_UV_RECT_PRESENT, ITEM_STRIDE_FLOATS, KIND_BOX, KIND_GLYPH, KIND_LINEAR_GRAD,
    KIND_RADIAL_GRAD, NODE_KIND_ELEMENT, NODE_KIND_PSEUDO, NODE_KIND_TEXT, NODE_STRIDE_U32,
    PSEUDO_CODE_AFTER, PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CODE_MASK, PSEUDO_FLAG_CODE_SHIFT,
    PSEUDO_FLAG_CONTENT, PSEUDO_FLAG_DECORATION, PSEUDO_FLAG_EXTRA_CLIP, PSEUDO_FLAG_SELECTION,
    PSEUDO_FLAG_TEXT_GRADIENT, PSEUDO_FLAGS_KNOWN, ROLE_CODE_BACKGROUND, ROLE_CODE_BORDER,
    ROLE_CODE_GLYPH, ROLE_CODE_GRADIENT, ROLE_CODE_PSEUDO_CONTENT, RUN_STRIDE_U32,
    STYLE_STRIDE_U32, TRANSFORM_STRIDE_U32,
};

const MAX_DEPTH: usize = 512;
const RUN_ROW_NONE: u32 = u32::MAX;

const RUN_FLAG_HAS_COLOR: u32 = 1;
const RUN_FLAG_HAS_TEXTURE: u32 = 2;
const RUN_FLAG_HAS_RECT: u32 = 4;
const RUN_NEXT_OFFSET: usize = 12;
const GLYPH_FLAG_HAS_COLOR: u32 = 1;
const GLYPH_FLAG_HAS_TEXTURE: u32 = 2;

const NODE_RECT_FLAG_HAS_RECT: u32 = 1;

#[derive(Debug, Clone, Copy)]
pub struct Viewport {
    pub width: f64,
    pub height: f64,
    pub dpr: f64,
    pub scroll_x: f64,
    pub scroll_y: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Stroke {
    pub width: f64,
    pub color: [f64; 4],
}

#[derive(Debug, Clone)]
pub struct Item {
    pub kind: f64,
    pub role: f64,
    pub node_id: i32,
    pub rect: [f64; 4],
    /// Resolved element transform matrix (identity for glyph items), as
    /// `emitItem` stores it on `item.matrix`.
    pub matrix: Matrix6,
    /// Resolved transform-origin px relative to the item rect, `None` when the
    /// item carries no origin token (packing keeps the legacy `[0, 0]` slots).
    pub transform_origin: Option<[f64; 2]>,
    pub radius: [f64; 4],
    pub radius_y: Option<[f64; 4]>,
    pub color: [f64; 4],
    pub border_color: [f64; 4],
    pub border_width: f64,
    pub clip_rect: Option<[f64; 4]>,
    pub texture_ref: Option<f64>,
    pub tex_or_atlas_page: f64,
    pub glyph_uvs: Option<[f64; 4]>,
    pub uv_rect: Option<[f64; 4]>,
    pub aux_handle: f64,
    pub flags: u32,
    pub opacity: f64,
    pub extra: [f64; 4],
    pub border_widths: Option<[f64; 4]>,
    pub a_extra: Option<[f64; 4]>,
    pub border_style: Option<u32>,
    pub text_stroke: Option<Stroke>,
    /// Resolved clip-path geometry attached by the element owning a UST1
    /// clipShapes ref (feature `abi-v2`); consumed during clip-table
    /// interning in `build_plan_with_side` (never serialized in item rows).
    #[cfg(feature = "abi-v2")]
    pub clip_shape: Option<ResolvedClipShape>,
    /// Pseudo code marker (0 = non-pseudo item, 1 = `::before`, 2 = `::after`),
    /// serialized in item row word 68.
    pub pseudo: u32,
    /// True for the pseudo content placeholder BOX item (role 8), serialized
    /// as 1 in item row word 69.
    pub placeholder: bool,
    /// M268 S2c text metadata bitfield serialized in item row word 70 (see
    /// `TEXT_META_*` in lib.rs).
    pub text_meta: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanError {
    Protocol(&'static str),
    Unsupported { feature: u32, node: i32 },
}

impl PlanError {
    fn protocol(msg: &'static str) -> Self {
        PlanError::Protocol(msg)
    }
}

impl From<StyleError> for PlanError {
    fn from(err: StyleError) -> Self {
        match err {
            StyleError::Protocol => PlanError::Protocol("style-record-invalid"),
            StyleError::Unsupported(feature) => PlanError::Unsupported { feature, node: -1 },
        }
    }
}

pub struct PlanInput<'a> {
    pub viewport: Viewport,
    pub nodes: &'a [u32],
    pub children: &'a [u32],
    pub styles: &'a [u32],
    pub runs: &'a [u32],
    pub glyphs: &'a [u32],
    pub gradients: &'a [u32],
    pub gradient_stops: &'a [u32],
    pub transforms: &'a [u32],
}

/// Result of one full build: emitted items plus the `uGradTable` frame built
/// while emitting legacy `GRAD_REF` gradient items (`None` when no gradient
/// stops were interned).
#[derive(Debug)]
pub struct PlanOutput {
    pub items: Vec<Item>,
    pub grad_table: Option<GradientTable>,
    /// Clip table payload matching `ClipShapeTableBuilder` (`width * height *
    /// 4` f32) when the plan interns at least one resolved clip shape
    /// (feature `abi-v2`).
    #[cfg(feature = "abi-v2")]
    pub clip_table: Option<ClipTable>,
    /// Draw index map `draw_i -> source item row index` excluding composite
    /// markers (BACKDROP_BLUR items and LAYER_QUAD filter items), mirroring
    /// `createDrawRenderPlan` (feature `abi-v2`).
    #[cfg(feature = "abi-v2")]
    pub draw_items: Vec<u32>,
    /// Text-shadow output rows matching JS glyph `item.textShadow`
    /// (`scaledTextShadows`), stride 8: `[itemIndex, x, y, blur, r, g, b, a]`
    /// (feature `abi-v2`).
    #[cfg(feature = "abi-v2")]
    pub text_shadows: Vec<f32>,
    /// Group descriptor table rows (stride `GROUP_STRIDE_FLOATS` = 12) in
    /// `plan.groups` open order (feature `abi-v4`).
    #[cfg(feature = "abi-v4")]
    pub groups: Vec<f32>,
    /// Filter-state descriptor table rows (stride
    /// `FILTER_STATE_STRIDE_FLOATS` = 8), item-ordered by filter item index
    /// (feature `abi-v4`).
    #[cfg(feature = "abi-v4")]
    pub filter_states: Vec<f32>,
    /// Filter step rows (stride `FILTER_STEP_STRIDE_FLOATS` = 4)
    /// (feature `abi-v4`).
    #[cfg(feature = "abi-v4")]
    pub filter_steps: Vec<f32>,
    /// Filter function rows (stride `FILTER_FUNCTION_STRIDE_FLOATS` = 12)
    /// (feature `abi-v4`).
    #[cfg(feature = "abi-v4")]
    pub filter_functions: Vec<f32>,
    /// Filter matrix rows (stride `FILTER_MATRIX_STRIDE_FLOATS` = 20): one
    /// composed 3x3 colour matrix + 3 offset row per filter-state descriptor
    /// row (feature `abi-v9`).
    #[cfg(feature = "abi-v9")]
    pub filter_matrices: Vec<f32>,
    /// Per-step filter matrix rows (stride
    /// `FILTER_STEP_MATRIX_STRIDE_FLOATS` = 16): one 3x3 colour matrix + 3
    /// offset row per filter-step descriptor row (feature `abi-v11`).
    #[cfg(feature = "abi-v11")]
    pub filter_step_matrices: Vec<f32>,
    /// Image-item descriptor table rows (stride
    /// `s2d::IMAGE_ITEM_STRIDE_FLOATS` = 12), item-ordered (feature `abi-v5`).
    #[cfg(feature = "abi-v5")]
    pub image_items: Vec<f32>,
    /// Background-layer info rows (stride
    /// `s2f::BG_LAYER_INFO_STRIDE_FLOATS` = 12), item-ordered over the emitted
    /// backgroundLayers gradient items (feature `abi-v6`).
    #[cfg(feature = "abi-v6")]
    pub bg_layer_info: Vec<f32>,
    /// Background-layer geometry rows (stride
    /// `bg_geometry::BG_GEOMETRY_STRIDE_FLOATS` = 24): per layer / per tile
    /// geometry resolved from the UST1 `backgroundLayers` fields (feature
    /// `abi-v10`).
    #[cfg(feature = "abi-v10")]
    pub bg_geometry: Vec<f32>,
    /// Conic procedural-params table (feature `abi-v12`): one 16-float
    /// header row per conic `backgroundLayers` layer plus its
    /// `BG_CONIC_STOP_STRIDE_FLOATS` stop rows (`bg_conic::push_conic_record`).
    #[cfg(feature = "abi-v12")]
    pub bg_conic: Vec<f32>,
    /// S2i Stage B side-channel data (feature `abi-v7`): glyph text-shadow
    /// halo layers (f64 alpha) and glyph text-gradient payloads keyed by item
    /// row index; consumed by `crate::s2i::expand_stream`.
    #[cfg(feature = "abi-v7")]
    pub s2i: S2iSideData,
}

/// `abi-v5` build inputs beyond the shared tables: raw S2d resource rows
/// staged through `air_render_set_resources` (stride
/// `s2d::RESOURCE_STRIDE_U32` = 16 u32 words).
#[cfg(feature = "abi-v5")]
#[derive(Clone, Copy)]
pub struct V5Input<'a> {
    pub resources: &'a [u32],
}

/// `abi-v6` build inputs beyond the shared tables: the build-wide gradient
/// context staged through `air_render_set_context` (root font size and the
/// repeating-gradient tile budget). The element font size comes from the
/// style row and the viewport from `air_render_set_viewport`.
#[cfg(feature = "abi-v6")]
#[derive(Clone, Copy)]
pub struct V6Input {
    pub root_font_size: f64,
    pub max_gradient_repeat_tiles: u32,
}

/// `abi-v4` build inputs beyond the shared tables: per-node-row
/// `[blendCode, isolationCode]` staged through `air_render_set_blend`.
#[cfg(feature = "abi-v4")]
#[derive(Clone, Copy)]
pub struct V4Input<'a> {
    pub blend_rows: &'a [u32],
}

/// `abi-v8` build inputs beyond the shared tables: per-node-row clip
/// reference box / border / padding insets staged through
/// `air_render_set_clip_refbox` (stride `CLIP_REFBOX_STRIDE_U32` = 16 u32
/// words). Empty = every node keeps the clip row's stored `refBox`.
#[cfg(feature = "abi-v8")]
#[derive(Clone, Copy)]
pub struct V8Input<'a> {
    pub clip_refbox_rows: &'a [u32],
}

/// UST1 side-table view handed to `build_plan_with_side` (feature `abi-v2`):
/// decoded non-canonical UST1 tables plus which of the gradient/transform
/// slices still come from UST1 rather than a later legacy `set_gradients` /
/// `set_transforms` override.
#[cfg(feature = "abi-v2")]
#[derive(Clone, Copy)]
pub struct SideTableView<'a> {
    pub ust1: &'a SideTableSet,
    pub use_ust1_gradients: bool,
    pub use_ust1_transforms: bool,
}

struct SideCtx<'a> {
    #[cfg(feature = "abi-v2")]
    view: Option<&'a SideTableView<'a>>,
    #[cfg(feature = "abi-v4")]
    v4: Option<&'a V4Input<'a>>,
    #[cfg(feature = "abi-v5")]
    v5: Option<&'a V5Input<'a>>,
    #[cfg(feature = "abi-v6")]
    v6: Option<&'a V6Input>,
    #[cfg(feature = "abi-v8")]
    v8: Option<&'a V8Input<'a>>,
    #[cfg(not(feature = "abi-v2"))]
    _marker: core::marker::PhantomData<&'a ()>,
}

impl<'a> SideCtx<'a> {
    #[cfg(not(feature = "abi-v2"))]
    fn none() -> Self {
        SideCtx {
            _marker: core::marker::PhantomData,
        }
    }

    #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
    fn new(view: Option<&'a SideTableView<'a>>) -> Self {
        SideCtx { view }
    }

    #[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
    fn with_v4(view: Option<&'a SideTableView<'a>>, v4: Option<&'a V4Input<'a>>) -> Self {
        SideCtx { view, v4 }
    }

    #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
    fn with_v4(view: Option<&'a SideTableView<'a>>, v4: Option<&'a V4Input<'a>>) -> Self {
        SideCtx { view, v4, v5: None }
    }

    #[cfg(feature = "abi-v6")]
    fn with_v4(view: Option<&'a SideTableView<'a>>, v4: Option<&'a V4Input<'a>>) -> Self {
        SideCtx {
            view,
            v4,
            v5: None,
            v6: None,
            #[cfg(feature = "abi-v8")]
            v8: None,
        }
    }

    #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
    fn with_v5(
        view: Option<&'a SideTableView<'a>>,
        v4: Option<&'a V4Input<'a>>,
        v5: Option<&'a V5Input<'a>>,
    ) -> Self {
        SideCtx { view, v4, v5 }
    }

    #[cfg(feature = "abi-v6")]
    fn with_v5(
        view: Option<&'a SideTableView<'a>>,
        v4: Option<&'a V4Input<'a>>,
        v5: Option<&'a V5Input<'a>>,
    ) -> Self {
        SideCtx {
            view,
            v4,
            v5,
            v6: None,
            #[cfg(feature = "abi-v8")]
            v8: None,
        }
    }

    #[cfg(all(feature = "abi-v6", not(feature = "abi-v8")))]
    fn with_v6(
        view: Option<&'a SideTableView<'a>>,
        v4: Option<&'a V4Input<'a>>,
        v5: Option<&'a V5Input<'a>>,
        v6: Option<&'a V6Input>,
    ) -> Self {
        SideCtx { view, v4, v5, v6 }
    }

    #[cfg(feature = "abi-v8")]
    fn with_v8(
        view: Option<&'a SideTableView<'a>>,
        v4: Option<&'a V4Input<'a>>,
        v5: Option<&'a V5Input<'a>>,
        v6: Option<&'a V6Input>,
        v8: Option<&'a V8Input<'a>>,
    ) -> Self {
        SideCtx { view, v4, v5, v6, v8 }
    }
}

#[derive(Debug, Clone)]
struct NodeRow {
    parent: i32,
    child_start: u32,
    child_count: u32,
    node_id: i32,
    style_row: u32,
    run_row: u32,
    kind: u32,
    rect_flags: u32,
    rect: Option<[f64; 4]>,
    extra_clip: Option<[f64; 4]>,
}

#[derive(Debug, Clone)]
struct WalkCtx {
    clip_layout: Option<[f64; 4]>,
    opacity: f64,
    parent_style_row: Option<usize>,
    parent_rect: Option<[f64; 4]>,
    depth: usize,
    #[cfg(feature = "abi-v2")]
    inherited_text_stroke: Option<Stroke>,
    #[cfg(feature = "abi-v2")]
    inherited_text_fill: Option<[f64; 4]>,
    #[cfg(feature = "abi-v2")]
    inherited_text_shadow: Vec<ResolvedTextShadowLayer>,
    /// M1415 tree clip context (feature `abi-v2`): the nearest own-or-
    /// ancestor resolved clip shape, following `clipChainFor` (own shape wins,
    /// else inherited). Stamped onto every item emitted in the clipped subtree
    /// (own shape overrides inherited for the node's own subtree), matching JS
    /// `packRenderPlan` tree ancestry inheritance (`nodeParentIds` /
    /// `nodeClipShapes`) plus JS `emitItem` M1415 composite-item metadata.
    #[cfg(feature = "abi-v2")]
    inherited_clip_shape: Option<ResolvedClipShape>,
}

/// Resolved element transform: the f64 matrix, the optional origin axes / px
/// (against the element box) and the M947 layout-baked pure-translation shift.
#[derive(Debug, Clone, Copy)]
struct ResolvedTransform {
    matrix: Matrix6,
    origin_axes: Option<[OriginAxis; 2]>,
    origin_px: Option<[f64; 2]>,
    baked_shift: Option<[f64; 2]>,
}

fn pseudo_code_of(flags: u32) -> u32 {
    (flags & PSEUDO_FLAG_CODE_MASK) >> PSEUDO_FLAG_CODE_SHIFT
}

// ---------------------------------------------------------------------------
// M268 S2c staged text metadata descriptors
// ---------------------------------------------------------------------------

const DEFAULT_SELECTION_BG: [f64; 4] = [0.2, 0.45, 0.85, 0.45];

#[derive(Debug, Clone)]
struct DecorationRecord {
    /// bits: 1 underline, 2 overline, 4 line-through, 8 blink (paints nothing)
    lines: u32,
    /// 0 solid, 1 double, 2 dotted, 3 dashed, 4 wavy
    style: u32,
    thickness: Option<f64>,
    offset: Option<f64>,
    color: Option<[f64; 4]>,
}

#[derive(Debug, Clone)]
struct SelectionRecord {
    background: Option<[f64; 4]>,
    foreground: Option<[f64; 4]>,
}

#[derive(Debug, Clone)]
struct EllipsisRecord {
    right_edge: f64,
    advance: Option<f64>,
    already_ellipsis_last: bool,
    has_y: bool,
    y_rel: f64,
    w: f64,
    h: f64,
    uvs: [f64; 4],
    texture_ref: f64,
    color: Option<[f64; 4]>,
    stroke: Option<Stroke>,
    fill: Option<[f64; 4]>,
    pinned_prefix: Option<usize>,
}

#[derive(Debug, Clone)]
struct TextGradientRecord {
    radial: bool,
    repeating: bool,
    angle: f64,
    radius: Option<f64>,
    rx: Option<f64>,
    ry: Option<f64>,
    center_x: Option<f64>,
    center_y: Option<f64>,
    frame: [f64; 4],
    stops: Vec<GradientStop>,
}

/// Node-level S2c metadata threaded into `emit_run` (text nodes only; pseudo
/// content passes empty meta and run words 13..15 must be zero).
struct RunNodeMeta<'a> {
    selection: Option<&'a SelectionRecord>,
    text_gradient: Option<&'a TextGradientRecord>,
}

#[derive(Clone)]
struct EllipsisGlyph {
    rect: [f64; 4],
    uvs: [f64; 4],
    texture_ref: f64,
    color: Option<[f64; 4]>,
    fill: Option<[f64; 4]>,
    stroke: Option<Stroke>,
}

#[derive(Clone)]
enum GlyphEntry {
    Row { offset: usize, rect: [f64; 4] },
    Ellipsis(EllipsisGlyph),
}

impl GlyphEntry {
    fn rect(&self) -> [f64; 4] {
        match self {
            GlyphEntry::Row { rect, .. } => *rect,
            GlyphEntry::Ellipsis(g) => g.rect,
        }
    }
}

fn text_meta_row<'a>(
    input: &'a PlanInput<'_>,
    ref_id: u32,
    kind: u32,
) -> Result<&'a [u32], PlanError> {
    let count = input.styles.len() / STYLE_STRIDE_U32;
    if ref_id == 0 || (ref_id as usize) - 1 >= count {
        return Err(PlanError::protocol("text-meta-ref-out-of-range"));
    }
    let index = (ref_id as usize) - 1;
    let base = index * STYLE_STRIDE_U32;
    let row = &input.styles[base..base + STYLE_STRIDE_U32];
    if row[0] != (TEXT_META_MAGIC | kind) {
        return Err(PlanError::protocol("text-meta-record-invalid"));
    }
    Ok(row)
}

fn parse_color_words(words: &[u32]) -> Result<[f64; 4], PlanError> {
    let raw = [
        f32_bits_to_f64(words[0]),
        f32_bits_to_f64(words[1]),
        f32_bits_to_f64(words[2]),
        f32_bits_to_f64(words[3]),
    ];
    if !raw.iter().all(|v| v.is_finite()) {
        return Err(PlanError::protocol("text-meta-record-invalid"));
    }
    Ok([
        clamp01(raw[0]),
        clamp01(raw[1]),
        clamp01(raw[2]),
        clamp01(raw[3]),
    ])
}

fn parse_decoration_record(
    input: &PlanInput<'_>,
    ref_id: u32,
) -> Result<DecorationRecord, PlanError> {
    let row = text_meta_row(input, ref_id, TEXT_META_KIND_DECORATION)?;
    let flags = row[1];
    if flags & !0x3FF != 0 {
        return Err(PlanError::protocol("text-meta-record-invalid"));
    }
    for &word in &row[8..STYLE_STRIDE_U32] {
        if word != 0 {
            return Err(PlanError::protocol("text-meta-record-invalid"));
        }
    }
    let lines = flags & 0xF;
    let style = (flags >> 4) & 0x7;
    if style > 4 {
        return Err(PlanError::protocol("text-meta-record-invalid"));
    }
    let thickness = if flags & (1 << 7) != 0 {
        let v = f32_bits_to_f64(row[2]);
        if !v.is_finite() {
            return Err(PlanError::protocol("text-meta-record-invalid"));
        }
        Some(v)
    } else {
        None
    };
    let offset = if flags & (1 << 8) != 0 {
        let v = f32_bits_to_f64(row[3]);
        if !v.is_finite() {
            return Err(PlanError::protocol("text-meta-record-invalid"));
        }
        Some(v)
    } else {
        None
    };
    let color = if flags & (1 << 9) != 0 {
        Some(parse_color_words(&row[4..8])?)
    } else {
        None
    };
    Ok(DecorationRecord {
        lines,
        style,
        thickness,
        offset,
        color,
    })
}

fn parse_selection_record(
    input: &PlanInput<'_>,
    ref_id: u32,
) -> Result<SelectionRecord, PlanError> {
    let row = text_meta_row(input, ref_id, TEXT_META_KIND_SELECTION)?;
    let flags = row[1];
    if flags & !0x3 != 0 {
        return Err(PlanError::protocol("text-meta-record-invalid"));
    }
    for &word in &row[10..STYLE_STRIDE_U32] {
        if word != 0 {
            return Err(PlanError::protocol("text-meta-record-invalid"));
        }
    }
    let background = if flags & 1 != 0 {
        Some(parse_color_words(&row[2..6])?)
    } else {
        None
    };
    let foreground = if flags & 2 != 0 {
        Some(parse_color_words(&row[6..10])?)
    } else {
        None
    };
    Ok(SelectionRecord {
        background,
        foreground,
    })
}

fn parse_ellipsis_record(input: &PlanInput<'_>, ref_id: u32) -> Result<EllipsisRecord, PlanError> {
    let row = text_meta_row(input, ref_id, TEXT_META_KIND_ELLIPSIS)?;
    let flags = row[1];
    if flags & !0x1F != 0 {
        return Err(PlanError::protocol("ellipsis-record-invalid"));
    }
    for &word in &row[26..STYLE_STRIDE_U32] {
        if word != 0 {
            return Err(PlanError::protocol("ellipsis-record-invalid"));
        }
    }
    let right_edge = f32_bits_to_f64(row[2]);
    if !right_edge.is_finite() {
        return Err(PlanError::protocol("ellipsis-record-invalid"));
    }
    let advance_raw = f32_bits_to_f64(row[3]);
    let advance = if advance_raw.is_finite() && advance_raw > 0.0 {
        Some(advance_raw)
    } else {
        None
    };
    let already_ellipsis_last = (flags & 16) != 0;
    if advance.is_none() && !already_ellipsis_last {
        return Err(PlanError::protocol("ellipsis-record-invalid"));
    }
    let w = f32_bits_to_f64(row[5]);
    let h = f32_bits_to_f64(row[6]);
    let uvs = [
        f32_bits_to_f64(row[7]),
        f32_bits_to_f64(row[8]),
        f32_bits_to_f64(row[9]),
        f32_bits_to_f64(row[10]),
    ];
    let texture_ref = f32_bits_to_f64(row[11]);
    if !(w.is_finite() && w > 0.0 && h.is_finite() && h > 0.0)
        || !uvs.iter().all(|v| v.is_finite())
        || !(texture_ref.is_finite() && texture_ref >= 0.0)
    {
        return Err(PlanError::protocol("ellipsis-record-invalid"));
    }
    let has_y = (flags & 4) != 0;
    let y_rel = if has_y {
        let v = f32_bits_to_f64(row[4]);
        if !v.is_finite() {
            return Err(PlanError::protocol("ellipsis-record-invalid"));
        }
        v
    } else {
        0.0
    };
    let color = if (flags & 1) != 0 {
        Some(parse_color_words(&row[12..16])?)
    } else {
        None
    };
    let stroke = if (flags & 2) != 0 {
        let width = f32_bits_to_f64(row[16]);
        let sc = parse_color_words(&row[17..21])?;
        if !(width.is_finite() && width > 0.0) || !(sc[3] > 0.0) {
            return Err(PlanError::protocol("ellipsis-record-invalid"));
        }
        Some(Stroke { width, color: sc })
    } else {
        None
    };
    let fill = if (flags & 8) != 0 {
        Some(parse_color_words(&row[21..25])?)
    } else {
        None
    };
    let pinned_raw = row[25];
    let pinned_prefix = if pinned_raw == u32::MAX {
        None
    } else {
        Some(pinned_raw as usize)
    };
    Ok(EllipsisRecord {
        right_edge,
        advance,
        already_ellipsis_last,
        has_y,
        y_rel,
        w,
        h,
        uvs,
        texture_ref,
        color,
        stroke,
        fill,
        pinned_prefix,
    })
}

fn parse_text_gradient_record(
    input: &PlanInput<'_>,
    ref_id: u32,
    node_id: i32,
) -> Result<TextGradientRecord, PlanError> {
    let row = text_meta_row(input, ref_id, TEXT_META_KIND_TEXT_GRADIENT)?;
    let flags = row[1];
    if flags & !0x3 != 0 {
        return Err(PlanError::protocol("text-gradient-record-invalid"));
    }
    if row[13] != 0 {
        return Err(PlanError::protocol("text-gradient-record-invalid"));
    }
    let stop_count = row[12] as usize;
    if stop_count > TEXT_GRADIENT_MAX_STOPS {
        return Err(PlanError::Unsupported {
            feature: crate::FEATURE_TEXT_GRADIENT_STOPS,
            node: node_id,
        });
    }
    let tail_start = TEXT_GRADIENT_STOP_START + stop_count * TEXT_GRADIENT_STOP_WORDS;
    for &word in &row[tail_start..STYLE_STRIDE_U32] {
        if word != 0 {
            return Err(PlanError::protocol("text-gradient-record-invalid"));
        }
    }
    let frame = [
        f32_bits_to_f64(row[8]),
        f32_bits_to_f64(row[9]),
        f32_bits_to_f64(row[10]),
        f32_bits_to_f64(row[11]),
    ];
    if !frame.iter().all(|v| v.is_finite()) {
        return Err(PlanError::protocol("text-gradient-record-invalid"));
    }
    let opt = |word: usize| -> Option<f64> {
        let v = f32_bits_to_f64(row[word]);
        if v.is_finite() {
            Some(v)
        } else {
            None
        }
    };
    let angle_raw = f32_bits_to_f64(row[2]);
    let angle = if angle_raw.is_finite() { angle_raw } else { 180.0 };
    let mut stops = Vec::with_capacity(stop_count);
    for i in 0..stop_count {
        let base = TEXT_GRADIENT_STOP_START + i * TEXT_GRADIENT_STOP_WORDS;
        let offset = f32_bits_to_f64(row[base]);
        let color = [
            f32_bits_to_f64(row[base + 1]),
            f32_bits_to_f64(row[base + 2]),
            f32_bits_to_f64(row[base + 3]),
            f32_bits_to_f64(row[base + 4]),
        ];
        if !offset.is_finite() || !color.iter().all(|v| v.is_finite()) {
            return Err(PlanError::protocol("text-gradient-record-invalid"));
        }
        stops.push(GradientStop {
            offset,
            color: [
                clamp01(color[0]),
                clamp01(color[1]),
                clamp01(color[2]),
                clamp01(color[3]),
            ],
        });
    }
    Ok(TextGradientRecord {
        radial: (flags & 2) != 0,
        repeating: (flags & 1) != 0,
        angle,
        radius: opt(3),
        rx: opt(4),
        ry: opt(5),
        center_x: opt(6),
        center_y: opt(7),
        frame,
        stops,
    })
}

fn parse_text_paint_record(
    input: &PlanInput<'_>,
    ref_id: u32,
    node_id: i32,
) -> Result<(Option<SelectionRecord>, Option<TextGradientRecord>), PlanError> {
    let row = text_meta_row(input, ref_id, TEXT_META_KIND_TEXT_PAINT)?;
    let flags = row[1];
    if flags & !0x3 != 0 {
        return Err(PlanError::protocol("text-meta-record-invalid"));
    }
    for &word in &row[4..STYLE_STRIDE_U32] {
        if word != 0 {
            return Err(PlanError::protocol("text-meta-record-invalid"));
        }
    }
    let selection = if flags & 1 != 0 {
        Some(parse_selection_record(input, row[2])?)
    } else {
        None
    };
    let gradient = if flags & 2 != 0 {
        let rec = parse_text_gradient_record(input, row[3], node_id)?;
        if rec.stops.is_empty() {
            None
        } else {
            Some(rec)
        }
    } else {
        None
    };
    Ok((selection, gradient))
}

/// Attach the resolved clip shape to the items emitted by one element / pseudo
/// / text-node visit. An own style clip shape applies to every item (JS
/// `styleExtras` is spread into every `emitItem` call of the visit). The
/// inherited shape is the nearest own-or-ancestor shape (`clipChainFor`);
/// JS `emitItem` stamps it onto composite item metadata, and JS
/// `packRenderPlan` applies the same tree-inherited shape to every descendant
/// draw item through `nodeParentIds` / `nodeClipShapes`. The kernel has no
/// separate pack-time ancestry pass, so the inherited shape is stamped on
/// every item emitted in the clipped subtree (own shape wins over inherited).
#[cfg(feature = "abi-v2")]
fn stamp_clip_shape(
    items: &mut [Item],
    own: Option<&ResolvedClipShape>,
    inherited: Option<&ResolvedClipShape>,
) {
    if let Some(shape) = own.or(inherited) {
        for item in items.iter_mut() {
            item.clip_shape = Some(shape.clone());
        }
    }
}

fn read_node_row(input: &PlanInput, index: usize) -> Result<NodeRow, PlanError> {
    let base = index * NODE_STRIDE_U32;
    let row = &input.nodes[base..base + NODE_STRIDE_U32];
    let rect_flags = row[7];
    let has_rect = (rect_flags & NODE_RECT_FLAG_HAS_RECT) != 0;
    let rect = if has_rect {
        let r = [
            f32_bits_to_f64(row[8]),
            f32_bits_to_f64(row[9]),
            f32_bits_to_f64(row[10]),
            f32_bits_to_f64(row[11]),
        ];
        if !r.iter().all(|v| v.is_finite()) {
            return Err(PlanError::protocol("node-rect-non-finite"));
        }
        Some(r)
    } else {
        None
    };
    let kind = row[6];
    let extra_clip = if kind == NODE_KIND_PSEUDO && (rect_flags & PSEUDO_FLAG_EXTRA_CLIP) != 0 {
        if row[2] != 4 {
            return Err(PlanError::protocol("pseudo-clip-out-of-bounds"));
        }
        let start = row[1] as u64;
        let end = start + 4;
        if end > input.children.len() as u64 {
            return Err(PlanError::protocol("pseudo-clip-out-of-bounds"));
        }
        let s = start as usize;
        let clip = [
            f32_bits_to_f64(input.children[s]),
            f32_bits_to_f64(input.children[s + 1]),
            f32_bits_to_f64(input.children[s + 2]),
            f32_bits_to_f64(input.children[s + 3]),
        ];
        if !clip.iter().all(|v| v.is_finite()) {
            return Err(PlanError::protocol("pseudo-clip-non-finite"));
        }
        Some(clip)
    } else {
        None
    };
    Ok(NodeRow {
        parent: row[0] as i32,
        child_start: row[1],
        child_count: row[2],
        node_id: row[3] as i32,
        style_row: row[4],
        run_row: row[5],
        kind,
        rect_flags,
        rect,
        extra_clip,
    })
}

fn style_row<'a>(input: &'a PlanInput, row_index: usize) -> Result<&'a [u32], PlanError> {
    let style_count = input.styles.len() / STYLE_STRIDE_U32;
    if row_index >= style_count {
        return Err(PlanError::protocol("style-row-out-of-range"));
    }
    let base = row_index * STYLE_STRIDE_U32;
    Ok(&input.styles[base..base + STYLE_STRIDE_U32])
}

fn map_style_error(err: StyleError, node_id: i32) -> PlanError {
    match err {
        StyleError::Protocol => PlanError::protocol("style-record-invalid"),
        StyleError::Unsupported(feature) => PlanError::Unsupported {
            feature,
            node: node_id,
        },
    }
}

fn rect_intersects_clip(screen_rect: &[f64; 4], clip: &Option<[f64; 4]>) -> bool {
    let Some(clip) = clip else {
        return true;
    };
    if screen_rect[2] <= 0.0 || screen_rect[3] <= 0.0 {
        return false;
    }
    if clip[2] <= 0.0 || clip[3] <= 0.0 {
        return false;
    }
    screen_rect[0] < clip[0] + clip[2]
        && screen_rect[0] + screen_rect[2] > clip[0]
        && screen_rect[1] < clip[1] + clip[3]
        && screen_rect[1] + screen_rect[3] > clip[1]
}

fn intersect_rect(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    let x = a[0].max(b[0]);
    let y = a[1].max(b[1]);
    let right = (a[0] + a[2]).min(b[0] + b[2]);
    let bottom = (a[1] + a[3]).min(b[1] + b[3]);
    [x, y, (right - x).max(0.0), (bottom - y).max(0.0)]
}

fn to_screen_rect(rect: &[f64; 4], viewport: &Viewport) -> [f64; 4] {
    [
        rect[0] - viewport.scroll_x,
        rect[1] - viewport.scroll_y,
        rect[2],
        rect[3],
    ]
}

fn clip_screen(clip_layout: &Option<[f64; 4]>, viewport: &Viewport) -> Option<[f64; 4]> {
    clip_layout.map(|c| {
        [
            c[0] - viewport.scroll_x,
            c[1] - viewport.scroll_y,
            c[2],
            c[3],
        ]
    })
}

/// `resolveBoxRadii` numeric path with the CSS global overlap factor
/// (`effectiveRadiiPair`) — circular corners only in this slice.
fn resolve_box_radii(style: &DecodedStyle, rect: &[f64; 4]) -> [f64; 4] {
    let w = finite_or(rect[2], 0.0).max(0.0);
    let h = finite_or(rect[3], 0.0).max(0.0);
    if !(w > 0.0) || !(h > 0.0) {
        return [0.0; 4];
    }
    let base = style.radius;
    let mut f = 1.0f64;
    let sides = [
        (base[0] + base[1], w),
        (base[1] + base[2], h),
        (base[2] + base[3], w),
        (base[3] + base[0], h),
    ];
    for (sum, side) in sides {
        if sum > side {
            f = f.min(side / sum);
        }
    }
    [
        (base[0] * f).max(0.0),
        (base[1] * f).max(0.0),
        (base[2] * f).max(0.0),
        (base[3] * f).max(0.0),
    ]
}

fn content_clip_rect(
    rect: &[f64; 4],
    style: &DecodedStyle,
    parent_clip: Option<[f64; 4]>,
    subtree_extent: Option<[f64; 4]>,
) -> Option<[f64; 4]> {
    let clips = style.overflow_x_clips || style.overflow_y_clips;
    if !clips {
        return parent_clip;
    }
    let [top, right, bottom, left] = style.border_widths;
    let mut own = [
        rect[0] + left,
        rect[1] + top,
        (rect[2] - left - right).max(0.0),
        (rect[3] - top - bottom).max(0.0),
    ];
    if own[2] <= 0.0 || own[3] <= 0.0 {
        if let Some(ext) = subtree_extent {
            if ext[2] > 0.0 && ext[3] > 0.0 {
                let min_x = own[0].min(ext[0]);
                let min_y = own[1].min(ext[1]);
                let max_x = (own[0] + own[2]).max(ext[0] + ext[2]);
                let max_y = (own[1] + own[3]).max(ext[1] + ext[3]);
                own = [min_x, min_y, max_x - min_x, max_y - min_y];
            }
        }
    }
    Some(match parent_clip {
        Some(p) => intersect_rect(own, p),
        None => own,
    })
}

fn non_uniform_border_widths4(raw: [f64; 4]) -> Option<[f64; 4]> {
    let w = [
        raw[0].max(0.0),
        raw[1].max(0.0),
        raw[2].max(0.0),
        raw[3].max(0.0),
    ];
    if w[0] == w[1] && w[1] == w[2] && w[2] == w[3] {
        return None;
    }
    if w[0] > 0.0 || w[1] > 0.0 || w[2] > 0.0 || w[3] > 0.0 {
        Some(w)
    } else {
        None
    }
}

fn exact_int(v: f64, fallback: f64) -> f64 {
    if v.is_finite() {
        v.trunc()
    } else {
        fallback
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
        [0.0; 4]
    }
}

/// Optional Phase 4b paint inputs (feature `abi-v2`): resolved box-shadow
/// layers with the shadow row handle, the resolved backgroundLayers gradient
/// layer plans (index 0 = topmost / painted last), and the element filter
/// composite item payloads (backdrop blur padding / element filter blur px).
#[derive(Default)]
struct PaintExtras<'a> {
    #[cfg(feature = "abi-v2")]
    shadows: Option<(&'a [ResolvedShadowLayer], f64)>,
    #[cfg(all(feature = "abi-v2", not(feature = "abi-v5")))]
    bg_layers: Option<&'a [BackgroundGradientLayer]>,
    #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
    bg_layers: Option<&'a [BackgroundLayerPlan]>,
    #[cfg(feature = "abi-v6")]
    bg_layers: Option<&'a [s2f::S2fLayerPlan]>,
    #[cfg(feature = "abi-v2")]
    backdrop_blur: Option<f64>,
    #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
    filter_blur: Option<f64>,
    #[cfg(feature = "abi-v4")]
    filter_state: Option<&'a ResolvedFilterState>,
    /// StyleRecord v2 word 119 `ImagesRow` decode (feature `abi-v5`).
    #[cfg(feature = "abi-v5")]
    images: Option<&'a DecodedImagesRow>,
    /// Legacy background-image resource (style word 119 `images.resource_id`
    /// resolved against the staged resource rows, or the page-0 placeholder).
    #[cfg(feature = "abi-v5")]
    legacy_bg_image: Option<ResolvedResource>,
    /// Node-bound IMG resource (`quad_kind = 1`) (feature `abi-v5`).
    #[cfg(feature = "abi-v5")]
    img_resource: Option<ResolvedResource>,
    /// Node-bound SVG resource (`quad_kind = 2`) (feature `abi-v5`).
    #[cfg(feature = "abi-v5")]
    svg_resource: Option<ResolvedResource>,
    /// Per-layer backgroundLayers geometry inputs (UST1 row geometry fields +
    /// image natural size) resolved alongside `bg_layers` (feature `abi-v10`).
    #[cfg(feature = "abi-v10")]
    bg_geometry: Option<&'a [crate::bg_geometry::BgGeometryLayer]>,
    /// Resolved conic procedural records for the node's `backgroundLayers`
    /// conic layers (feature `abi-v12`).
    #[cfg(feature = "abi-v12")]
    bg_conic: Option<&'a [crate::bg_conic::BgConicRecord]>,
    #[cfg(not(feature = "abi-v2"))]
    _marker: core::marker::PhantomData<&'a ()>,
}

/// Per-glyph style fallbacks resolved from the effective style row
/// (`textExtras` table 9 + inherited element values). Empty when `abi-v2` is
/// off, keeping the v1 glyph path unchanged.
struct EmitRunExtras<'a> {
    text_stroke: Option<Stroke>,
    text_fill: Option<[f64; 4]>,
    #[cfg(feature = "abi-v2")]
    text_shadow: &'a [ResolvedTextShadowLayer],
    #[cfg(not(feature = "abi-v2"))]
    _marker: core::marker::PhantomData<&'a ()>,
}

struct Walker<'a> {
    input: &'a PlanInput<'a>,
    #[cfg_attr(not(feature = "abi-v2"), allow(dead_code))]
    side: SideCtx<'a>,
    node_count: usize,
    visited: Vec<bool>,
    items: Vec<Item>,
    grad_table: GradientTableBuilder,
    #[cfg(feature = "abi-v2")]
    text_shadows: Vec<f32>,
    #[cfg(feature = "abi-v2")]
    subtree_filter_trigger_memo: Vec<Option<bool>>,
    #[cfg(feature = "abi-v4")]
    blend_rows: &'a [u32],
    #[cfg(feature = "abi-v4")]
    current_node_index: usize,
    #[cfg(feature = "abi-v4")]
    groups: Vec<GroupRecord>,
    #[cfg(feature = "abi-v4")]
    next_group_id: u32,
    #[cfg(feature = "abi-v4")]
    filter_states: Vec<f32>,
    #[cfg(feature = "abi-v4")]
    filter_steps: Vec<f32>,
    #[cfg(feature = "abi-v4")]
    filter_functions: Vec<f32>,
    /// Composed filter-matrix rows (feature `abi-v9`).
    #[cfg(feature = "abi-v9")]
    filter_matrices: Vec<f32>,
    /// Per-step filter-matrix rows (feature `abi-v11`).
    #[cfg(feature = "abi-v11")]
    filter_step_matrices: Vec<f32>,
    /// S2d resource table parsed from the staged `V5Input` rows (feature
    /// `abi-v5`).
    #[cfg(feature = "abi-v5")]
    resources: Option<s2d::ResourceTable>,
    /// Emitted `TEXTURE_QUAD` item descriptor records (feature `abi-v5`).
    #[cfg(feature = "abi-v5")]
    image_items: Vec<ImageItemRecord>,
    /// Emitted background-layer info records (feature `abi-v6`).
    #[cfg(feature = "abi-v6")]
    bg_layer_info: Vec<s2f::BgLayerInfoRecord>,
    /// Background-layer geometry rows (feature `abi-v10`).
    #[cfg(feature = "abi-v10")]
    bg_geometry: Vec<f32>,
    /// Conic procedural-params rows (feature `abi-v12`).
    #[cfg(feature = "abi-v12")]
    bg_conic: Vec<f32>,
    /// S2i Stage B side-channel capture (feature `abi-v7`).
    #[cfg(feature = "abi-v7")]
    s2i: S2iSideData,
}

/// Emitted group boundary record (feature `abi-v4`), serialized to the group
/// output table after the walk. Mirrors the JS `plan.groups` descriptor
/// fields that are not derivable from the marker item row.
#[cfg(feature = "abi-v4")]
#[derive(Debug, Clone)]
struct GroupRecord {
    group_id: u32,
    node_id: i32,
    open_item_index: u32,
    close_item_index: u32,
    item_start: u32,
    item_end: u32,
    opacity: f64,
    blend_code: u32,
    isolation_code: u32,
    pseudo: u32,
}

impl<'a> Walker<'a> {
    fn node_row(&self, index: usize) -> Result<NodeRow, PlanError> {
        read_node_row(self.input, index)
    }

    fn decode_node_style(&self, node: &NodeRow) -> Result<DecodedStyle, PlanError> {
        let row = style_row(self.input, node.style_row as usize)
            .map_err(|_| PlanError::protocol("style-row-out-of-range"))?;
        decode_style(row).map_err(|e| map_style_error(e, node.node_id))
    }

    fn node_children(&self, node: &NodeRow) -> Result<&'a [u32], PlanError> {
        // u64 range math: on wasm32 `usize` is 32-bit and `start + count` would
        // wrap for hostile `child_start` / `child_count` pairs, turning the
        // protocol error into an out-of-range slice panic.
        let start = node.child_start as u64;
        let end = start + node.child_count as u64;
        if end > self.input.children.len() as u64 {
            return Err(PlanError::protocol("children-range-out-of-bounds"));
        }
        Ok(&self.input.children[start as usize..end as usize])
    }

    fn subtree_extent(&self, root_index: usize) -> Result<Option<[f64; 4]>, PlanError> {
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        let mut stack: Vec<usize> = vec![root_index];
        let mut guard = 0usize;
        while let Some(cur) = stack.pop() {
            guard += 1;
            if guard > 200_000 {
                break;
            }
            let node = read_node_row(self.input, cur)?;
            // Pseudo nodes are generated children (`::before` / `::after`), not
            // DOM children: JS `subtreeExtentRect` skips them, so the M710
            // rescue extent does not include pseudo boxes and never walks
            // their (absent / extra-clip) child words.
            if node.kind == NODE_KIND_PSEUDO {
                continue;
            }
            if let Some(r) = node.rect {
                if r[2] > 0.0 && r[3] > 0.0 {
                    if r[0] < min_x {
                        min_x = r[0];
                    }
                    if r[1] < min_y {
                        min_y = r[1];
                    }
                    if r[0] + r[2] > max_x {
                        max_x = r[0] + r[2];
                    }
                    if r[1] + r[3] > max_y {
                        max_y = r[1] + r[3];
                    }
                }
            }
            let children = self.node_children(&node)?;
            for &child in children.iter().rev() {
                stack.push(child as usize);
            }
        }
        if !(max_x > min_x && max_y > min_y) {
            return Ok(None);
        }
        Ok(Some([min_x, min_y, max_x - min_x, max_y - min_y]))
    }

    fn ordered_children(&self, node: &NodeRow) -> Result<Vec<usize>, PlanError> {
        let children = self.node_children(node)?;
        let mut negative: Vec<(i64, usize, usize)> = Vec::new();
        let mut zero: Vec<usize> = Vec::new();
        let mut positive: Vec<(i64, usize, usize)> = Vec::new();
        // Pseudo nodes join the sibling paint order as generated children: all
        // `::before` entries precede real children and all `::after` entries
        // follow them (adapter contract matching JS `orderPaintEntries`, where
        // `::before` gets order `i - beforeCount` and `::after` gets
        // `children.length + i`; with the CSR in that order the stable
        // (z, order) sort below matches JS tie-breaking exactly).
        let mut seen_non_pseudo = false;
        let mut seen_after = false;
        for (order, &child_u32) in children.iter().enumerate() {
            let child_index = child_u32 as usize;
            if child_index >= self.node_count {
                return Err(PlanError::protocol("child-index-out-of-range"));
            }
            let child = read_node_row(self.input, child_index)?;
            if child.kind == NODE_KIND_PSEUDO {
                let code = pseudo_code_of(child.rect_flags);
                if code == PSEUDO_CODE_BEFORE {
                    if seen_non_pseudo || seen_after {
                        return Err(PlanError::protocol("pseudo-child-order-invalid"));
                    }
                } else if code == PSEUDO_CODE_AFTER {
                    seen_after = true;
                } else {
                    return Err(PlanError::protocol("pseudo-code-invalid"));
                }
            } else {
                if seen_after {
                    return Err(PlanError::protocol("pseudo-child-order-invalid"));
                }
                seen_non_pseudo = true;
            }
            let row = style_row(self.input, child.style_row as usize)?;
            let z = decode_z_index(row).map_err(|e| map_style_error(e, child.node_id))? as i64;
            if z < 0 {
                negative.push((z, order, child_index));
            } else if z > 0 {
                positive.push((z, order, child_index));
            } else {
                zero.push(child_index);
            }
        }
        negative.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        positive.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        let mut ordered = Vec::with_capacity(children.len());
        for (_, _, idx) in negative {
            ordered.push(idx);
        }
        ordered.extend(zero);
        for (_, _, idx) in positive {
            ordered.push(idx);
        }
        Ok(ordered)
    }

    fn visit(&mut self, node_index: usize, ctx: &WalkCtx) -> Result<(), PlanError> {
        if ctx.depth > MAX_DEPTH {
            return Ok(());
        }
        if node_index >= self.node_count {
            return Err(PlanError::protocol("node-index-out-of-range"));
        }
        if self.visited[node_index] {
            return Err(PlanError::protocol("tree-cycle-or-duplicate-child"));
        }
        self.visited[node_index] = true;
        // Track the current node row index for the per-node input tables
        // (`abi-v4` blend rows, `abi-v8` clip reference box rows).
        #[cfg(feature = "abi-v4")]
        {
            self.current_node_index = node_index;
        }

        let node = self.node_row(node_index)?;
        match node.kind {
            NODE_KIND_ELEMENT => self.visit_element(node_index, &node, ctx),
            NODE_KIND_TEXT => self.visit_text_node(&node, ctx),
            NODE_KIND_PSEUDO => self.visit_pseudo(&node, ctx),
            _ => Err(PlanError::protocol("unknown-node-kind")),
        }
    }

    fn resolve_gradient(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<(u32, NormalizedGradient)>, PlanError> {
        let Some(gref) = style.gradient_ref else {
            return Ok(None);
        };
        #[cfg(feature = "abi-v2")]
        if let Some(view) = self.side.view {
            if view.use_ust1_gradients {
                let rows = &view.ust1.document.tables.gradients;
                if rows.is_empty() {
                    return Err(PlanError::Unsupported {
                        feature: crate::FEATURE_GRADIENT_TABLE,
                        node: node.node_id,
                    });
                }
                let index = (gref - 1) as usize;
                let Some(row) = rows.get(index) else {
                    return Err(PlanError::protocol("gradient-ref-out-of-range"));
                };
                return match resolve_ust1_gradient(row) {
                    Ok(g) => Ok(Some((gref, g))),
                    Err(RowResolveError::Unsupported)
                    | Err(RowResolveError::UnsupportedCode(_)) => Err(PlanError::Unsupported {
                        feature: crate::FEATURE_GRADIENT_TABLE,
                        node: node.node_id,
                    }),
                    Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
                };
            }
        }
        let rows = self.input.gradients;
        let row_count = rows.len() / GRADIENT_STRIDE_U32;
        if row_count == 0 {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_GRADIENT_TABLE,
                node: node.node_id,
            });
        }
        let index = (gref - 1) as usize;
        if index >= row_count {
            return Err(PlanError::protocol("gradient-ref-out-of-range"));
        }
        let gradient =
            decode_gradient(rows, self.input.gradient_stops, index).map_err(PlanError::Protocol)?;
        Ok(gradient.map(|g| (gref, g)))
    }

    /// Resolve the element's transform side row (word 110). With no rows
    /// staged the ref keeps the pre-slice fail-closed behavior (feature 3);
    /// with rows staged the referenced row is decoded and resolved against the
    /// element box, mirroring `elementLocalTransform` (percent translate) and
    /// `resolveTransformOriginPx` (origin px). Under feature `abi-v2` the
    /// transform slice comes from the UST1 transforms table unless a legacy
    /// `set_transforms` call overrode it after `set_side_tables`.
    fn resolve_transform_box(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
        box_rect: Option<[f64; 4]>,
        ignore_baked: bool,
    ) -> Result<Option<ResolvedTransform>, PlanError> {
        let Some(tref) = style.transform_ref else {
            return Ok(None);
        };
        let (w, h) = match box_rect {
            Some(rect) => (rect[2], rect[3]),
            None => (0.0, 0.0),
        };
        #[cfg(feature = "abi-v2")]
        if let Some(view) = self.side.view {
            if view.use_ust1_transforms {
                let rows = &view.ust1.document.tables.transforms;
                if rows.is_empty() {
                    return Err(PlanError::Unsupported {
                        feature: crate::FEATURE_TRANSFORM_TABLE,
                        node: node.node_id,
                    });
                }
                let index = (tref - 1) as usize;
                let Some(row) = rows.get(index) else {
                    return Err(PlanError::protocol("transform-ref-out-of-range"));
                };
                return match resolve_ust1_transform(row) {
                    Ok(decoded) => Ok(Some(ResolvedTransform {
                        matrix: decoded.resolve_matrix(w, h),
                        origin_axes: decoded.origin,
                        origin_px: decoded.resolve_origin_px(w, h),
                        baked_shift: if ignore_baked { None } else { decoded.baked_shift },
                    })),
                    Err(RowResolveError::Unsupported)
                    | Err(RowResolveError::UnsupportedCode(_)) => Err(PlanError::Unsupported {
                        feature: crate::FEATURE_TRANSFORM_TABLE,
                        node: node.node_id,
                    }),
                    Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
                };
            }
        }
        let rows = self.input.transforms;
        let row_count = rows.len() / TRANSFORM_STRIDE_U32;
        if row_count == 0 {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_TRANSFORM_TABLE,
                node: node.node_id,
            });
        }
        let index = (tref - 1) as usize;
        if index >= row_count {
            return Err(PlanError::protocol("transform-ref-out-of-range"));
        }
        let base = index * TRANSFORM_STRIDE_U32;
        let decoded =
            decode_transform(&rows[base..base + TRANSFORM_STRIDE_U32]).map_err(PlanError::protocol)?;
        Ok(Some(ResolvedTransform {
            matrix: decoded.resolve_matrix(w, h),
            origin_axes: decoded.origin,
            origin_px: decoded.resolve_origin_px(w, h),
            baked_shift: if ignore_baked { None } else { decoded.baked_shift },
        }))
    }

    /// Resolve the element's clipShapes side row (word 111) under feature
    /// `abi-v2` from the staged UST1 clipShapes table. Without UST1 side
    /// tables (or with an empty clipShapes table) the ref keeps the pre-slice
    /// fail-closed behavior (feature 4).
    #[cfg(feature = "abi-v2")]
    fn resolve_clip_shape(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<ResolvedClipShape>, PlanError> {
        let Some(cref) = style.clip_shape_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_CLIP_SHAPE_TABLE,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.clip_shapes;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_CLIP_SHAPE_TABLE,
                node: node.node_id,
            });
        }
        let index = (cref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("clip-shape-ref-out-of-range"));
        };
        #[cfg(feature = "abi-v8")]
        let resolved = {
            let ctx = self
                .clip_context(style)
                .map_err(|err| match err {
                    RowResolveError::Protocol(msg) => PlanError::protocol(msg),
                    RowResolveError::Unsupported
                    | RowResolveError::UnsupportedCode(_) => PlanError::Unsupported {
                        feature: crate::FEATURE_CLIP_SHAPE_TABLE,
                        node: node.node_id,
                    },
                })?;
            crate::side_tables::resolve_ust1_clip_shape_with_context(row, &ctx)
        };
        #[cfg(not(feature = "abi-v8"))]
        let resolved = resolve_ust1_clip_shape(row);
        match resolved {
            Ok(shape) => Ok(Some(shape)),
            Err(RowResolveError::Unsupported)
            | Err(RowResolveError::UnsupportedCode(_)) => Err(PlanError::Unsupported {
                feature: crate::FEATURE_CLIP_SHAPE_TABLE,
                node: node.node_id,
            }),
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// `abi-v8` clip resolution context: element font size from style words
    /// 75/76, session root font size (`air_render_set_context`), session
    /// viewport (`air_render_set_viewport`), and the per-node clip reference
    /// box computed from the staged `air_render_set_clip_refbox` row
    /// (`kind` 0 / absent row keeps the clip row's stored `refBox`).
    #[cfg(feature = "abi-v8")]
    fn clip_context(
        &self,
        style: &DecodedStyle,
    ) -> Result<crate::side_tables::ClipContext, RowResolveError> {
        let root_font_size = self
            .side
            .v6
            .map(|v| v.root_font_size)
            .unwrap_or(crate::s2f::DEFAULT_ROOT_FONT_SIZE);
        let mut ctx = crate::side_tables::ClipContext {
            font_size: style.font_size,
            root_font_size,
            viewport_w: self.input.viewport.width,
            viewport_h: self.input.viewport.height,
            ref_box: None,
        };
        if let Some(v8) = self.side.v8 {
            let base = self.current_node_index * crate::CLIP_REFBOX_STRIDE_U32;
            if base + crate::CLIP_REFBOX_STRIDE_U32 <= v8.clip_refbox_rows.len() {
                let words = &v8.clip_refbox_rows[base..base + crate::CLIP_REFBOX_STRIDE_U32];
                ctx.ref_box = crate::side_tables::resolve_clip_refbox_words(words)?;
            }
        }
        Ok(ctx)
    }

    /// Resolve the element's shadows side row (word 109) under feature
    /// `abi-v2` from the staged UST1 shadows table. Without UST1 side tables
    /// (or with an empty shadows table) the ref keeps the pre-slice fail-closed
    /// behavior (feature 2). Text-shadow targets (2 / 3) are split into the
    /// row's text layers; box layers (target 1 / 3) paint box-shadow items.
    #[cfg(feature = "abi-v2")]
    fn resolve_shadow(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<(u32, ResolvedShadowRow)>, PlanError> {
        let Some(sref) = style.shadow_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_SHADOW_TABLE,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.shadows;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_SHADOW_TABLE,
                node: node.node_id,
            });
        }
        let index = (sref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("shadow-ref-out-of-range"));
        };
        match resolve_ust1_shadow(row) {
            Ok(resolved) => Ok(Some((sref, resolved))),
            Err(RowResolveError::Unsupported) | Err(RowResolveError::UnsupportedCode(_)) => {
                Err(PlanError::Unsupported {
                    feature: crate::FEATURE_SHADOW_TABLE,
                    node: node.node_id,
                })
            }
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// Resolve the element's backgroundLayers side row (word 114) under
    /// feature `abi-v2` from the staged UST1 backgroundLayers table. Without
    /// UST1 side tables (or with an empty backgroundLayers table) the ref
    /// keeps the pre-slice fail-closed behavior (feature 7). Unsupported layer
    /// kinds / gradient families fail closed with their explicit feature code.
    /// Gradient stop offsets resolve with `normalizeLayerGradient` layer
    /// semantics against the node's layout rect (px length stops scale by the
    /// gradient line length / radial rx).
    #[cfg(all(feature = "abi-v2", not(feature = "abi-v5")))]
    fn resolve_background_layers(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<(u32, Vec<BackgroundGradientLayer>)>, PlanError> {
        let Some(bref) = style.background_layers_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.background_layers;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        }
        let index = (bref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("background-layers-ref-out-of-range"));
        };
        let rect = node.rect.unwrap_or([0.0, 0.0, 0.0, 0.0]);
        let rounded_corners = resolve_box_radii(style, &rect)
            .iter()
            .any(|value| *value > 0.0);
        match resolve_ust1_background_layers(
            row,
            &view.ust1.document.tables.gradients,
            &rect,
            rounded_corners,
        ) {
            Ok(Some(layers)) => Ok(Some((bref, layers))),
            Ok(None) => Ok(None),
            Err(RowResolveError::Unsupported) => Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            }),
            Err(RowResolveError::UnsupportedCode(code)) => Err(PlanError::Unsupported {
                feature: code,
                node: node.node_id,
            }),
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// `abi-v5` backgroundLayers resolver: gradient layers resolve exactly
    /// like the `abi-v2` slice; image (url, kind 3) layers resolve
    /// `image_ref` -> UST1 images row -> `resource_id` and are emitted as
    /// `TEXTURE_QUAD` role 13 items (reverse layer order). An unresolved
    /// `resource_id` skips the layer (no item); `image_ref == 0` keeps
    /// feature 20; an out-of-range ref is protocol error
    /// `background-layers-ref-out-of-range`.
    #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
    fn resolve_background_layers(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<(u32, Vec<BackgroundLayerPlan>)>, PlanError> {
        let Some(bref) = style.background_layers_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.background_layers;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        }
        let index = (bref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("background-layers-ref-out-of-range"));
        };
        let rect = node.rect.unwrap_or([0.0, 0.0, 0.0, 0.0]);
        let rounded_corners = resolve_box_radii(style, &rect)
            .iter()
            .any(|value| *value > 0.0);
        match resolve_ust1_background_layers_v5(
            row,
            &view.ust1.document.tables.gradients,
            &view.ust1.document.tables.images,
            &rect,
            rounded_corners,
        ) {
            Ok(Some(layers)) => Ok(Some((bref, layers))),
            Ok(None) => Ok(None),
            Err(RowResolveError::Unsupported) => Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            }),
            Err(RowResolveError::UnsupportedCode(code)) => Err(PlanError::Unsupported {
                feature: code,
                node: node.node_id,
            }),
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// `abi-v6` gradient unit / context view: element font size from style
    /// words 75/76, session root font size + repeating tile budget
    /// (`air_render_set_context`), and the session viewport.
    #[cfg(feature = "abi-v6")]
    fn gradient_context(&self, style: &DecodedStyle) -> s2f::GradientContext {
        let v6 = self.side.v6;
        s2f::GradientContext {
            font_size: style.font_size,
            root_font_size: v6
                .map(|v| v.root_font_size)
                .unwrap_or(s2f::DEFAULT_ROOT_FONT_SIZE),
            viewport_w: self.input.viewport.width,
            viewport_h: self.input.viewport.height,
            max_gradient_repeat_tiles: v6
                .map(|v| v.max_gradient_repeat_tiles)
                .unwrap_or(s2f::DEFAULT_MAX_GRADIENT_REPEAT_TILES),
        }
    }

    /// `abi-v6` backgroundLayers resolver: gradient layers resolve through
    /// `s2f::resolve_ust1_background_layers_v6` (conic kind 10, repeating
    /// tiled / clipped branches, em / rem / vw / vh stop lengths via the
    /// gradient context); image (url, kind 3) layers resolve `image_ref` ->
    /// UST1 images row -> `resource_id` exactly like the `abi-v5` slice.
    #[cfg(feature = "abi-v6")]
    fn resolve_background_layers(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<(u32, Vec<s2f::S2fLayerPlan>)>, PlanError> {
        let Some(bref) = style.background_layers_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.background_layers;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        }
        let index = (bref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("background-layers-ref-out-of-range"));
        };
        let rect = node.rect.unwrap_or([0.0, 0.0, 0.0, 0.0]);
        let rounded_corners = resolve_box_radii(style, &rect)
            .iter()
            .any(|value| *value > 0.0);
        let ctx = self.gradient_context(style);
        match s2f::resolve_ust1_background_layers_v6(
            row,
            &view.ust1.document.tables.gradients,
            &view.ust1.document.tables.images,
            &rect,
            rounded_corners,
            &ctx,
        ) {
            Ok(Some(layers)) => Ok(Some((bref, layers))),
            Ok(None) => Ok(None),
            Err(RowResolveError::Unsupported) => Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            }),
            Err(RowResolveError::UnsupportedCode(code)) => Err(PlanError::Unsupported {
                feature: code,
                node: node.node_id,
            }),
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// `abi-v10` backgroundLayers geometry input resolver: reads the same UST1
    /// `backgroundLayers` row as `resolve_background_layers` and maps each
    /// layer's geometry fields (`size_kind` / `size_x` / `size_y` /
    /// `position_x` / `position_y` / `repeat_x` / `repeat_y` / `clip` /
    /// `origin`) plus the image layer's natural size (`ResourceTable.natural`)
    /// into `BgGeometryLayer` inputs. A node whose style row carries a non-px
    /// padding unit fails closed with `FEATURE_BG_GEOMETRY_PADDING_UNIT` (the
    /// px-only insets model cannot resolve the content box).
    #[cfg(feature = "abi-v10")]
    fn resolve_bg_geometry_layers(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<Vec<crate::bg_geometry::BgGeometryLayer>>, PlanError> {
        let Some(bref) = style.background_layers_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.background_layers;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        }
        let index = (bref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("background-layers-ref-out-of-range"));
        };
        if style.padding_non_px {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BG_GEOMETRY_PADDING_UNIT,
                node: node.node_id,
            });
        }
        let images = &view.ust1.document.tables.images;
        let mut layers = Vec::with_capacity(row.layers.len());
        for layer in &row.layers {
            let natural = if layer.kind == 3 && layer.image_ref != 0 {
                images
                    .get((layer.image_ref - 1) as usize)
                    .and_then(|image_row| self.resource_by_id(image_row.resource_id))
                    .and_then(|res| res.natural)
            } else {
                None
            };
            layers.push(crate::bg_geometry::BgGeometryLayer {
                kind: layer.kind,
                size_kind: layer.size_kind,
                size_x: layer.size_x,
                size_y: layer.size_y,
                position_x: layer.position_x,
                position_y: layer.position_y,
                repeat_x: layer.repeat_x,
                repeat_y: layer.repeat_y,
                clip: layer.clip,
                origin: layer.origin,
                natural,
            });
        }
        Ok(Some(layers))
    }

    /// Resolve the StyleRecord v2 word 119 `images` side-row under feature
    /// `abi-v5`. Without UST1 side tables or with an empty images table the
    /// ref keeps the pre-slice fail-closed behavior (feature 12); an
    /// out-of-range ref is protocol error `images-ref-out-of-range`; a
    /// malformed axial decode is `images-row-invalid`.
    #[cfg(feature = "abi-v5")]
    fn resolve_images_row(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<DecodedImagesRow>, PlanError> {
        let Some(iref) = style.images_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_IMAGES,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.images;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_IMAGES,
                node: node.node_id,
            });
        }
        let index = (iref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("images-ref-out-of-range"));
        };
        match s2d::decode_images_row(row) {
            Ok(decoded) => Ok(Some(decoded)),
            Err(code) => Err(PlanError::protocol(code)),
        }
    }

    /// Resource row lookup by UST1 `resource_id` (feature `abi-v5`).
    #[cfg(feature = "abi-v5")]
    fn resource_by_id(&self, resource_id: u32) -> Option<ResolvedResource> {
        self.resources
            .as_ref()
            .and_then(|table| table.by_resource_id(resource_id))
    }

    /// Node-bound resource row lookup by `(node_id, quad_kind)` (feature
    /// `abi-v5`).
    #[cfg(feature = "abi-v5")]
    fn resource_by_node(&self, node_id: i32, quad_kind: u32) -> Option<ResolvedResource> {
        self.resources
            .as_ref()
            .and_then(|table| table.by_node(node_id, quad_kind))
    }

    /// Resolve the element's filters side row (word 112) under feature
    /// `abi-v2` from the staged UST1 filters table: `Some(blurPx)` when the
    /// element emits a LAYER_QUAD filter item, `None` when the chain carries no
    /// paint work. Without UST1 side tables (or with an empty filters table)
    /// the ref keeps the pre-slice fail-closed behavior (feature 5).
    /// Non-representable functions fail closed with their explicit feature
    /// code (url 16, drop-shadow 17, composite color/opacity step 18).
    #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
    fn resolve_filters(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<f64>, PlanError> {
        let Some(fref) = style.filter_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_FILTER_CHAIN,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.filters;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_FILTER_CHAIN,
                node: node.node_id,
            });
        }
        let index = (fref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("filter-ref-out-of-range"));
        };
        match resolve_ust1_filter(row) {
            Ok(blur) => Ok(blur),
            Err(RowResolveError::Unsupported) => Err(PlanError::Unsupported {
                feature: crate::FEATURE_FILTER_CHAIN,
                node: node.node_id,
            }),
            Err(RowResolveError::UnsupportedCode(code)) => Err(PlanError::Unsupported {
                feature: code,
                node: node.node_id,
            }),
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// Resolve the element's backdropFilters side row (word 113) under feature
    /// `abi-v2` from the staged UST1 backdropFilters table: `Some(blurPx)`
    /// (root sum of squares of the blur radii, mirroring JS
    /// `backdropBlurFromFilterChain`) when the element emits a BACKDROP_BLUR
    /// item. Without UST1 side tables (or with an empty backdropFilters table)
    /// the ref keeps the pre-slice fail-closed behavior (feature 6).
    #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
    fn resolve_backdrop_filters(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<f64>, PlanError> {
        let Some(bref) = style.backdrop_filter_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKDROP_FILTER_CHAIN,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.backdrop_filters;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKDROP_FILTER_CHAIN,
                node: node.node_id,
            });
        }
        let index = (bref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("backdrop-filter-ref-out-of-range"));
        };
        match resolve_ust1_backdrop_filter(row) {
            Ok(blur) => Ok(blur),
            Err(RowResolveError::Unsupported) => Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKDROP_FILTER_CHAIN,
                node: node.node_id,
            }),
            Err(RowResolveError::UnsupportedCode(code)) => Err(PlanError::Unsupported {
                feature: code,
                node: node.node_id,
            }),
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// Resolve the element's filters side row (word 112) under feature
    /// `abi-v4` from the staged UST1 filters table into the full filter state
    /// (`ResolvedFilterState`): drop-shadow / url / non-identity colour steps,
    /// 8-step truncation, opacity alpha fold. `Some(state)` exactly when the
    /// element emits a LAYER_QUAD filter item (JS `elementFilterStateFor !==
    /// null`); `None` for absent refs and no-paint-work / identity-only rows.
    #[cfg(feature = "abi-v4")]
    fn resolve_filters_state(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<ResolvedFilterState>, PlanError> {
        let Some(fref) = style.filter_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_FILTER_CHAIN,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.filters;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_FILTER_CHAIN,
                node: node.node_id,
            });
        }
        let index = (fref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("filter-ref-out-of-range"));
        };
        match resolve_ust1_filter_state(row) {
            Ok(state) => Ok(state),
            Err(RowResolveError::Unsupported) | Err(RowResolveError::UnsupportedCode(_)) => {
                Err(PlanError::Unsupported {
                    feature: crate::FEATURE_FILTER_CHAIN,
                    node: node.node_id,
                })
            }
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// Resolve the element's backdropFilters side row (word 113) under feature
    /// `abi-v4`: root sum of squares over positive blur radii only (non-blur
    /// steps ignored, never unsupported), mirroring JS
    /// `backdropBlurFromFilterChain`. `Some(blurPx)` exactly when the element
    /// emits a BACKDROP_BLUR item.
    #[cfg(feature = "abi-v4")]
    fn resolve_backdrop_filters_v4(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<f64>, PlanError> {
        let Some(bref) = style.backdrop_filter_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKDROP_FILTER_CHAIN,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.backdrop_filters;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKDROP_FILTER_CHAIN,
                node: node.node_id,
            });
        }
        let index = (bref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("backdrop-filter-ref-out-of-range"));
        };
        match resolve_ust1_backdrop_filter_v4(row) {
            Ok(blur) => Ok(blur),
            Err(RowResolveError::Unsupported) | Err(RowResolveError::UnsupportedCode(_)) => {
                Err(PlanError::Unsupported {
                    feature: crate::FEATURE_BACKDROP_FILTER_CHAIN,
                    node: node.node_id,
                })
            }
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// Resolve a style row's textExtras side row (word 117) under feature
    /// `abi-v2` from the staged UST1 textExtras table. Without UST1 side tables
    /// (or with an empty textExtras table) the ref keeps the pre-slice
    /// fail-closed behavior (feature 10).
    #[cfg(feature = "abi-v2")]
    fn resolve_text_extras(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<ResolvedTextExtras>, PlanError> {
        let Some(tref) = style.text_extras_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_TEXT_EXTRAS,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.text_extras;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_TEXT_EXTRAS,
                node: node.node_id,
            });
        }
        let index = (tref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("text-extras-ref-out-of-range"));
        };
        Ok(Some(resolve_ust1_text_extras(row)))
    }

    /// Conservative subtree scan for the CSS group-isolation trigger
    /// (`subtreeHasOpacityIsolationTrigger`): any descendant element whose raw
    /// style row carries a non-zero filters (word 112) or backdropFilters
    /// (word 113) side ref. Only consulted when an element's own opacity is
    /// below 1; memoized per node.
    #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
    fn subtree_has_filter_trigger(&mut self, root_index: usize) -> bool {
        if let Some(cached) = self.subtree_filter_trigger_memo[root_index] {
            return cached;
        }
        let mut triggered = false;
        let mut stack: Vec<usize> = Vec::new();
        if let Ok(root) = read_node_row(self.input, root_index) {
            if let Ok(children) = self.node_children(&root) {
                stack.extend(children.iter().map(|&c| c as usize));
            }
        }
        let mut steps = 0usize;
        while let Some(index) = stack.pop() {
            steps += 1;
            if steps > self.node_count.saturating_mul(2) {
                break;
            }
            let Ok(node) = read_node_row(self.input, index) else {
                continue;
            };
            if node.kind == NODE_KIND_ELEMENT || node.kind == NODE_KIND_PSEUDO {
                if let Ok(row) = style_row(self.input, node.style_row as usize) {
                    for word in [crate::WORD_FILTER_REF, crate::WORD_BACKDROP_FILTER_REF] {
                        let value = row[word];
                        if value != 0 && value != crate::SIDE_REF_NONE {
                            triggered = true;
                            break;
                        }
                    }
                }
            }
            if triggered {
                break;
            }
            // Pseudo nodes have no children (their child words may hold the
            // extra descriptor clip rect); never walk them as child indices.
            if node.kind == NODE_KIND_PSEUDO {
                continue;
            }
            if let Ok(children) = self.node_children(&node) {
                stack.extend(children.iter().map(|&c| c as usize));
            }
        }
        self.subtree_filter_trigger_memo[root_index] = Some(triggered);
        triggered
    }

    /// `[blendCode, isolationCode]` for one tree node row index (feature
    /// `abi-v4`); absent rows decode as `normal` / `auto`.
    #[cfg(feature = "abi-v4")]
    fn blend_for(&self, node_index: usize) -> (u32, u32) {
        let base = node_index * crate::BLEND_STRIDE_U32;
        if base + 1 < self.blend_rows.len() {
            (self.blend_rows[base], self.blend_rows[base + 1])
        } else {
            (crate::BLEND_CODE_NORMAL, crate::ISOLATION_CODE_AUTO)
        }
    }

    /// Resolved `styleHasOpacityIsolationTrigger` for one node under `abi-v4`:
    /// non-normal `mix-blend-mode`, `isolation: isolate`, a backdrop-filter
    /// row whose blur RSS is positive, or an element filter state that emits a
    /// filter item (identity-only / url-only / blur(0)-only rows do NOT
    /// trigger). Resolution failures return false and let the node's own visit
    /// report the error.
    #[cfg(feature = "abi-v4")]
    fn style_has_isolation_trigger(&self, node_index: usize, node: &NodeRow) -> bool {
        let (blend_code, isolation_code) = self.blend_for(node_index);
        if blend_code != crate::BLEND_CODE_NORMAL
            || isolation_code == crate::ISOLATION_CODE_ISOLATE
        {
            return true;
        }
        let Ok(style) = self.decode_node_style(node) else {
            return false;
        };
        if style.backdrop_filter_ref.is_some() {
            if let Ok(Some(rss)) = self.resolve_backdrop_filters_v4(node, &style) {
                if rss > 0.0 {
                    return true;
                }
            }
        }
        if style.filter_ref.is_some() {
            if let Ok(Some(state)) = self.resolve_filters_state(node, &style) {
                if state.emits_item {
                    return true;
                }
            }
        }
        false
    }

    /// Resolved `subtreeHasOpacityIsolationTrigger` (feature `abi-v4`): any
    /// descendant element (text nodes skipped; pseudo nodes counted) whose
    /// resolved style carries an isolation trigger, memoized per node.
    #[cfg(feature = "abi-v4")]
    fn subtree_has_isolation_trigger_v4(&mut self, root_index: usize) -> bool {
        if let Some(cached) = self.subtree_filter_trigger_memo[root_index] {
            return cached;
        }
        let mut triggered = false;
        let mut stack: Vec<usize> = Vec::new();
        if let Ok(root) = read_node_row(self.input, root_index) {
            if let Ok(children) = self.node_children(&root) {
                stack.extend(children.iter().map(|&c| c as usize));
            }
        }
        let mut steps = 0usize;
        while let Some(index) = stack.pop() {
            steps += 1;
            if steps > self.node_count.saturating_mul(2) {
                break;
            }
            if index >= self.node_count {
                continue;
            }
            let Ok(node) = read_node_row(self.input, index) else {
                continue;
            };
            if node.kind == NODE_KIND_TEXT {
                continue;
            }
            if self.style_has_isolation_trigger(index, &node) {
                triggered = true;
                break;
            }
            if node.kind == NODE_KIND_PSEUDO {
                continue;
            }
            if let Ok(children) = self.node_children(&node) {
                stack.extend(children.iter().map(|&c| c as usize));
            }
        }
        self.subtree_filter_trigger_memo[root_index] = Some(triggered);
        triggered
    }

    fn visit_element(
        &mut self,
        node_index: usize,
        node: &NodeRow,
        ctx: &WalkCtx,
    ) -> Result<(), PlanError> {
        let style = self.decode_node_style(node)?;
        if style.display_none {
            return Ok(());
        }
        // M346 KG-vis: visibility is a computed row property (the style
        // resolver inherits it into word 87); a hidden element skips its own
        // paint but still walks children with clip / opacity / inherited text
        // context, mirroring JS `visit`. Paint-only SideRef words (filters,
        // backdropFilters, backgroundLayers, images) stop failing closed for a
        // hidden node; inherited-context words keep failing closed.
        let visible = !style.visibility_hidden;
        // Visible nodes report the first unsupported SideRef word (unchanged
        // attribution). Hidden nodes skip paint-only words 112/113/114/119 but
        // still reject the first non-paint-only unsupported word, so a
        // paint-only word earlier in the row cannot mask a later
        // inherited-context / non-paint word (e.g. 114 + 117 -> feature 10).
        let side_ref_feature = if visible {
            style.side_ref_feature
        } else {
            style.side_ref_non_paint_feature
        };
        if let Some(feature) = side_ref_feature {
            return Err(PlanError::Unsupported {
                feature,
                node: node.node_id,
            });
        }
        let gradient = if visible {
            self.resolve_gradient(node, &style)?
        } else {
            None
        };
        #[cfg(feature = "abi-v5")]
        let images_row = if visible {
            self.resolve_images_row(node, &style)?
        } else {
            None
        };
        #[cfg(feature = "abi-v5")]
        let legacy_bg_image = images_row.as_ref().and_then(|images| {
            if images.resource_id == 0 {
                None
            } else {
                Some(
                    self.resource_by_id(images.resource_id)
                        .unwrap_or_else(|| ResolvedResource::placeholder(images.resource_id)),
                )
            }
        });
        #[cfg(feature = "abi-v5")]
        let img_resource = if visible {
            self.resource_by_node(node.node_id, s2d::QUAD_KIND_IMG)
        } else {
            None
        };
        #[cfg(feature = "abi-v5")]
        let svg_resource = if visible {
            self.resource_by_node(node.node_id, s2d::QUAD_KIND_SVG)
        } else {
            None
        };
        let transform = if visible {
            self.resolve_transform_box(node, &style, node.rect, false)?
        } else {
            None
        };
        #[cfg(feature = "abi-v2")]
        let clip_shape = self.resolve_clip_shape(node, &style)?;
        #[cfg(feature = "abi-v2")]
        let shadow = self.resolve_shadow(node, &style)?;
        #[cfg(feature = "abi-v2")]
        let background_layers = if visible {
            self.resolve_background_layers(node, &style)?
        } else {
            None
        };
        #[cfg(feature = "abi-v10")]
        let bg_geometry_layers = if visible {
            self.resolve_bg_geometry_layers(node, &style)?
        } else {
            None
        };
        #[cfg(feature = "abi-v12")]
        let bg_conic_records = if visible {
            self.resolve_bg_conic_records(node, &style)?
        } else {
            None
        };
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
        let filter_blur = if visible {
            self.resolve_filters(node, &style)?
        } else {
            None
        };
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
        let backdrop_blur = if visible {
            self.resolve_backdrop_filters(node, &style)?
        } else {
            None
        };
        #[cfg(feature = "abi-v4")]
        let filter_state = if visible {
            self.resolve_filters_state(node, &style)?
        } else {
            None
        };
        #[cfg(feature = "abi-v4")]
        let backdrop_blur = if visible {
            self.resolve_backdrop_filters_v4(node, &style)?
        } else {
            None
        };
        #[cfg(feature = "abi-v2")]
        let text_extras = self.resolve_text_extras(node, &style)?;
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
        if visible && style.opacity < 1.0 {
            let emits_group = matches!(node.rect, Some(r) if r[2] > 0.0 && r[3] > 0.0);
            if emits_group {
                let own_trigger = filter_blur.is_some() || backdrop_blur.is_some();
                let trigger = own_trigger || self.subtree_has_filter_trigger(node_index);
                if trigger {
                    return Err(PlanError::Unsupported {
                        feature: crate::FEATURE_GROUP_ISOLATION,
                        node: node.node_id,
                    });
                }
            }
        }
        let (matrix, transform_origin) = match transform.as_ref() {
            Some(t) => (t.matrix, t.origin_px),
            None => (IDENTITY_MATRIX, None),
        };
        let node_id = if node.node_id >= 0 { node.node_id } else { -1 };
        #[cfg(not(feature = "abi-v4"))]
        let opacity = clamp01(ctx.opacity * style.opacity);
        #[cfg(feature = "abi-v4")]
        let (blend_code, isolation_code) = self.blend_for(node_index);
        #[cfg(feature = "abi-v4")]
        let own_blend_group = blend_code != crate::BLEND_CODE_NORMAL
            || isolation_code == crate::ISOLATION_CODE_ISOLATE;
        #[cfg(feature = "abi-v4")]
        let own_isolation_trigger = own_blend_group
            || filter_state.is_some()
            || backdrop_blur.map_or(false, |blur| blur > 0.0);
        #[cfg(feature = "abi-v4")]
        let rect_positive = matches!(node.rect, Some(r) if r[2] > 0.0 && r[3] > 0.0);
        #[cfg(feature = "abi-v4")]
        let opacity_group = style.opacity < 1.0
            && (own_isolation_trigger || self.subtree_has_isolation_trigger_v4(node_index));
        #[cfg(feature = "abi-v4")]
        let forms_group = own_blend_group || opacity_group;
        // JS `groupEmitted = formsGroup && visible && rect && rect.w > 0 &&
        // rect.h > 0`: a hidden element emits no group boundary and keeps the
        // legacy per-item opacity multiply for its descendants.
        #[cfg(feature = "abi-v4")]
        let group_emitted = forms_group && visible && rect_positive;
        #[cfg(feature = "abi-v4")]
        let opacity = if group_emitted {
            1.0
        } else {
            clamp01(ctx.opacity * style.opacity)
        };
        #[cfg(feature = "abi-v4")]
        let group_opacity = if group_emitted {
            clamp01(ctx.opacity * style.opacity)
        } else {
            opacity
        };
        let rect = node.rect;
        let clip_screen_opt = clip_screen(&ctx.clip_layout, &self.input.viewport);
        #[cfg(feature = "abi-v4")]
        let mut group_index: Option<usize> = None;
        #[cfg(feature = "abi-v4")]
        if group_emitted {
            if let Some(rect) = rect {
                let marker_screen = to_screen_rect(&rect, &self.input.viewport);
                let marker_radius = resolve_box_radii(&style, &rect);
                let marker_clip = match &clip_shape {
                    Some(shape) => Some(shape.clone()),
                    None => ctx.inherited_clip_shape.clone(),
                };
                group_index = Some(self.open_group_boundary(
                    node_id,
                    &marker_screen,
                    &marker_radius,
                    &clip_screen_opt,
                    &matrix,
                    group_opacity,
                    blend_code,
                    isolation_code,
                    0,
                    marker_clip,
                ));
            }
        }

        if visible {
            if let Some(rect) = rect {
                if rect[2] > 0.0 && rect[3] > 0.0 {
                    let screen = to_screen_rect(&rect, &self.input.viewport);
                    if rect_intersects_clip(&screen, &clip_screen_opt) {
                        // M947: a layout-baked pure-translation transform pairs its
                        // resolved matrix with the pre-bake rect so the shader
                        // applies the translation exactly once. The child clip below
                        // keeps the post-bake rect, matching JS.
                        let (paint_rect, paint_screen) = match transform.as_ref().and_then(|t| t.baked_shift) {
                            Some(shift) if shift[0] != 0.0 || shift[1] != 0.0 => {
                                let shifted = [rect[0] - shift[0], rect[1] - shift[1], rect[2], rect[3]];
                                (shifted, to_screen_rect(&shifted, &self.input.viewport))
                            }
                            _ => (rect, screen),
                        };
                        #[cfg(feature = "abi-v2")]
                        let paint_item_start = self.items.len();
                        #[cfg(feature = "abi-v4")]
                        let extras = PaintExtras {
                            shadows: shadow.as_ref().map(|(sref, row)| {
                                (row.box_layers.as_slice(), (*sref - 1) as f64)
                            }),
                            bg_layers: background_layers.as_ref().map(|(_, layers)| layers.as_slice()),
                            #[cfg(feature = "abi-v10")]
                            bg_geometry: bg_geometry_layers.as_deref(),
                            #[cfg(feature = "abi-v12")]
                            bg_conic: bg_conic_records.as_deref(),
                            backdrop_blur,
                            filter_state: filter_state.as_ref(),
                            #[cfg(feature = "abi-v5")]
                            images: images_row.as_ref(),
                            #[cfg(feature = "abi-v5")]
                            legacy_bg_image,
                            #[cfg(feature = "abi-v5")]
                            img_resource,
                            #[cfg(feature = "abi-v5")]
                            svg_resource,
                        };
                        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
                        let extras = PaintExtras {
                            shadows: shadow.as_ref().map(|(sref, row)| {
                                (row.box_layers.as_slice(), (*sref - 1) as f64)
                            }),
                            bg_layers: background_layers.as_ref().map(|(_, layers)| layers.as_slice()),
                            backdrop_blur,
                            filter_blur,
                        };
                        #[cfg(not(feature = "abi-v2"))]
                        let extras = PaintExtras {
                            _marker: core::marker::PhantomData,
                        };
                        self.paint_box_surface(
                            node_id,
                            &style,
                            &paint_rect,
                            &paint_screen,
                            &clip_screen_opt,
                            opacity,
                            gradient.as_ref(),
                            &matrix,
                            transform_origin,
                            &extras,
                        );
                        #[cfg(feature = "abi-v2")]
                        stamp_clip_shape(
                            &mut self.items[paint_item_start..],
                            clip_shape.as_ref(),
                            ctx.inherited_clip_shape.as_ref(),
                        );
                    }
                }
            }
        }

        let child_clip = match rect {
            Some(rect) => {
                let subtree_extent = if ctx.depth <= 1 {
                    self.subtree_extent(node_index)?
                } else {
                    None
                };
                content_clip_rect(&rect, &style, ctx.clip_layout, subtree_extent)
            }
            None => ctx.clip_layout,
        };

        #[cfg(feature = "abi-v5")]
        let skip_subtree = visible
            && svg_resource.is_some()
            && matches!(rect, Some(r) if r[2] > 0.0 && r[3] > 0.0);
        #[cfg(not(feature = "abi-v5"))]
        let skip_subtree = false;
        let ordered = if skip_subtree {
            Vec::new()
        } else {
            self.ordered_children(node)?
        };
        #[cfg(feature = "abi-v2")]
        let inherited_text_stroke = text_extras
            .as_ref()
            .and_then(|extras| extras.text_stroke.map(|(width, color)| Stroke { width, color }))
            .or_else(|| ctx.inherited_text_stroke.clone());
        #[cfg(feature = "abi-v2")]
        let inherited_text_fill = text_extras
            .as_ref()
            .and_then(|extras| extras.text_fill_color)
            .or(ctx.inherited_text_fill);
        #[cfg(feature = "abi-v2")]
        let inherited_text_shadow = shadow
            .as_ref()
            .map(|(_, row)| row.text_layers.clone())
            .filter(|layers| !layers.is_empty())
            .unwrap_or_else(|| ctx.inherited_text_shadow.clone());
        #[cfg(feature = "abi-v2")]
        let inherited_clip_shape = clip_shape
            .clone()
            .or_else(|| ctx.inherited_clip_shape.clone());
        let child_ctx = WalkCtx {
            clip_layout: child_clip,
            opacity,
            parent_style_row: Some(node.style_row as usize),
            parent_rect: rect,
            depth: ctx.depth + 1,
            #[cfg(feature = "abi-v2")]
            inherited_text_stroke,
            #[cfg(feature = "abi-v2")]
            inherited_text_fill,
            #[cfg(feature = "abi-v2")]
            inherited_text_shadow,
            #[cfg(feature = "abi-v2")]
            inherited_clip_shape,
        };
        for child_index in ordered {
            self.visit(child_index, &child_ctx)?;
        }
        #[cfg(feature = "abi-v4")]
        if let Some(group_index) = group_index {
            if let Some(rect) = rect {
                let marker_screen = to_screen_rect(&rect, &self.input.viewport);
                let marker_radius = resolve_box_radii(&style, &rect);
                let marker_clip = match &clip_shape {
                    Some(shape) => Some(shape.clone()),
                    None => ctx.inherited_clip_shape.clone(),
                };
                self.close_group_boundary(
                    group_index,
                    node_id,
                    &marker_screen,
                    &marker_radius,
                    &clip_screen_opt,
                    &matrix,
                    group_opacity,
                    0,
                    marker_clip,
                );
            }
        }
        Ok(())
    }

    /// Pseudo-element visit (`::before` / `::after` tree node kind 2),
    /// mirroring JS `visitPseudo` + `emitPseudoContent`: the pseudo style row
    /// drives the element box paint path (background / border / gradient /
    /// shadow / clip shape / backgroundLayers / filters / backdrop), then the
    /// pseudo content run chain emits GLYPH items with the pseudo local matrix
    /// or, when no glyph paints and the content is non-empty, one placeholder
    /// BOX item (role 8). All items emitted for the pseudo carry its pseudo
    /// code in item row word 68; the placeholder also sets word 69.
    fn visit_pseudo(&mut self, node: &NodeRow, ctx: &WalkCtx) -> Result<(), PlanError> {
        let style = self.decode_node_style(node)?;
        if style.display_none {
            return Ok(());
        }
        // M346 KG-vis: mirror JS `visitPseudo`'s early return on a hidden
        // computed visibility (before pseudo subcase flags and side-ref
        // resolution). The pseudo row word 87 is computed visibility
        // (inherits the origin's hidden state unless an explicit visible row).
        if style.visibility_hidden {
            return Ok(());
        }
        let flags = node.rect_flags;
        if flags & PSEUDO_FLAG_DECORATION != 0 {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_PSEUDO_DECORATION,
                node: node.node_id,
            });
        }
        if flags & PSEUDO_FLAG_SELECTION != 0 {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_PSEUDO_SELECTION,
                node: node.node_id,
            });
        }
        if flags & PSEUDO_FLAG_TEXT_GRADIENT != 0 {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_PSEUDO_TEXT_GRADIENT,
                node: node.node_id,
            });
        }
        if let Some(feature) = style.side_ref_feature {
            return Err(PlanError::Unsupported {
                feature,
                node: node.node_id,
            });
        }
        let gradient = self.resolve_gradient(node, &style)?;
        #[cfg(feature = "abi-v5")]
        let images_row = self.resolve_images_row(node, &style)?;
        #[cfg(feature = "abi-v5")]
        let legacy_bg_image = images_row.as_ref().and_then(|images| {
            if images.resource_id == 0 {
                None
            } else {
                Some(
                    self.resource_by_id(images.resource_id)
                        .unwrap_or_else(|| ResolvedResource::placeholder(images.resource_id)),
                )
            }
        });
        let origin_index = node.parent as usize;
        let origin = self.node_row(origin_index)?;
        // JS `entry.layoutBox !== null ? entry.layoutBox : originRect`: a
        // pseudo node without its own rect falls back to the origin layout rect.
        let rect_opt = node.rect.or(origin.rect);
        // JS `elementLocalTransform(originNode, style, rect, true)`: percent
        // translate resolves against the pseudo rect and the layout-baked
        // transform shift is never applied to pseudo-elements.
        let transform = self.resolve_transform_box(node, &style, rect_opt, true)?;
        #[cfg(feature = "abi-v2")]
        let clip_shape = self.resolve_clip_shape(node, &style)?;
        #[cfg(feature = "abi-v2")]
        let shadow = self.resolve_shadow(node, &style)?;
        #[cfg(feature = "abi-v2")]
        let background_layers = self.resolve_background_layers(node, &style)?;
        #[cfg(feature = "abi-v10")]
        let bg_geometry_layers = self.resolve_bg_geometry_layers(node, &style)?;
        #[cfg(feature = "abi-v12")]
        let bg_conic_records = self.resolve_bg_conic_records(node, &style)?;
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
        let filter_blur = self.resolve_filters(node, &style)?;
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
        let backdrop_blur = self.resolve_backdrop_filters(node, &style)?;
        #[cfg(feature = "abi-v4")]
        let filter_state = self.resolve_filters_state(node, &style)?;
        #[cfg(feature = "abi-v4")]
        let backdrop_blur = self.resolve_backdrop_filters_v4(node, &style)?;
        #[cfg(feature = "abi-v2")]
        let text_extras = self.resolve_text_extras(node, &style)?;
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
        if style.opacity < 1.0 && (filter_blur.is_some() || backdrop_blur.is_some()) {
            if matches!(rect_opt, Some(r) if r[2] > 0.0 && r[3] > 0.0) {
                return Err(PlanError::Unsupported {
                    feature: crate::FEATURE_GROUP_ISOLATION,
                    node: node.node_id,
                });
            }
        }
        let Some(rect) = rect_opt else {
            return Ok(());
        };
        if !(rect[2] > 0.0) || !(rect[3] > 0.0) {
            return Ok(());
        }
        let node_id = if node.node_id >= 0 { node.node_id } else { -1 };
        let code = pseudo_code_of(flags);
        #[cfg(not(feature = "abi-v4"))]
        let opacity = clamp01(ctx.opacity * style.opacity);
        #[cfg(feature = "abi-v4")]
        let (blend_code, isolation_code) = self.blend_for(self.current_node_index);
        #[cfg(feature = "abi-v4")]
        let own_blend_group = blend_code != crate::BLEND_CODE_NORMAL
            || isolation_code == crate::ISOLATION_CODE_ISOLATE;
        #[cfg(feature = "abi-v4")]
        let own_isolation_trigger = own_blend_group
            || filter_state.is_some()
            || backdrop_blur.map_or(false, |blur| blur > 0.0);
        #[cfg(feature = "abi-v4")]
        let forms_group = own_blend_group || (style.opacity < 1.0 && own_isolation_trigger);
        #[cfg(feature = "abi-v4")]
        let opacity = if forms_group {
            1.0
        } else {
            clamp01(ctx.opacity * style.opacity)
        };
        #[cfg(feature = "abi-v4")]
        let group_opacity = if forms_group {
            clamp01(ctx.opacity * style.opacity)
        } else {
            opacity
        };
        let (matrix, transform_origin, origin_axes) = match transform.as_ref() {
            Some(t) => (t.matrix, t.origin_px, t.origin_axes),
            None => (IDENTITY_MATRIX, None, None),
        };
        let mut clip_screen_opt = clip_screen(&ctx.clip_layout, &self.input.viewport);
        if let Some(extra) = node.extra_clip {
            let extra_screen = to_screen_rect(&extra, &self.input.viewport);
            clip_screen_opt = Some(match clip_screen_opt {
                Some(c) => intersect_rect(c, extra_screen),
                None => extra_screen,
            });
        }
        let screen = to_screen_rect(&rect, &self.input.viewport);
        let item_start = self.items.len();
        #[cfg(feature = "abi-v4")]
        let mut group_index: Option<usize> = None;
        #[cfg(feature = "abi-v4")]
        if forms_group {
            let marker_radius = resolve_box_radii(&style, &rect);
            let marker_clip = match &clip_shape {
                Some(shape) => Some(shape.clone()),
                None => ctx.inherited_clip_shape.clone(),
            };
            group_index = Some(self.open_group_boundary(
                node_id,
                &screen,
                &marker_radius,
                &clip_screen_opt,
                &matrix,
                group_opacity,
                blend_code,
                isolation_code,
                code,
                marker_clip,
            ));
        }
        if rect_intersects_clip(&screen, &clip_screen_opt) {
            #[cfg(feature = "abi-v4")]
            let extras = PaintExtras {
                shadows: shadow.as_ref().map(|(sref, row)| {
                    (row.box_layers.as_slice(), (*sref - 1) as f64)
                }),
                bg_layers: background_layers.as_ref().map(|(_, layers)| layers.as_slice()),
                #[cfg(feature = "abi-v10")]
                bg_geometry: bg_geometry_layers.as_deref(),
                #[cfg(feature = "abi-v12")]
                bg_conic: bg_conic_records.as_deref(),
                backdrop_blur,
                filter_state: filter_state.as_ref(),
                #[cfg(feature = "abi-v5")]
                images: images_row.as_ref(),
                #[cfg(feature = "abi-v5")]
                legacy_bg_image,
                #[cfg(feature = "abi-v5")]
                img_resource: None,
                #[cfg(feature = "abi-v5")]
                svg_resource: None,
            };
            #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
            let extras = PaintExtras {
                shadows: shadow.as_ref().map(|(sref, row)| {
                    (row.box_layers.as_slice(), (*sref - 1) as f64)
                }),
                bg_layers: background_layers.as_ref().map(|(_, layers)| layers.as_slice()),
                backdrop_blur,
                filter_blur,
            };
            #[cfg(not(feature = "abi-v2"))]
            let extras = PaintExtras {
                _marker: core::marker::PhantomData,
            };
            self.paint_box_surface(
                node_id,
                &style,
                &rect,
                &screen,
                &clip_screen_opt,
                opacity,
                gradient.as_ref(),
                &matrix,
                transform_origin,
                &extras,
            );
        }
        let has_content = (flags & PSEUDO_FLAG_CONTENT) != 0;
        let has_runs = node.run_row != RUN_ROW_NONE;
        if has_content || has_runs {
            #[cfg(feature = "abi-v2")]
            let run_extras = EmitRunExtras {
                text_stroke: text_extras
                    .as_ref()
                    .and_then(|extras| extras.text_stroke.map(|(width, color)| Stroke { width, color })),
                text_fill: text_extras.as_ref().and_then(|extras| extras.text_fill_color),
                text_shadow: shadow
                    .as_ref()
                    .map(|(_, row)| row.text_layers.as_slice())
                    .unwrap_or(&[]),
            };
            #[cfg(not(feature = "abi-v2"))]
            let run_extras = EmitRunExtras {
                text_stroke: None,
                text_fill: None,
                _marker: core::marker::PhantomData,
            };
            self.emit_pseudo_content(
                node,
                &style,
                &rect,
                &clip_screen_opt,
                opacity,
                &matrix,
                origin_axes,
                node_id,
                &run_extras,
                has_content,
            )?;
        }
        // JS `visitPseudo` spreads `styleExtras` (including the resolved clip
        // geometry) into every emitItem call for the pseudo: own box paint,
        // content glyph items and the placeholder all carry the pseudo style's
        // own resolved clip shape; without an own shape the inherited nearest
        // ancestor shape applies (JS pack tree ancestry; JS `emitItem` also
        // copies it onto composite item metadata).
        #[cfg(feature = "abi-v4")]
        if let Some(group_index) = group_index {
            let marker_radius = resolve_box_radii(&style, &rect);
            let marker_clip = match &clip_shape {
                Some(shape) => Some(shape.clone()),
                None => ctx.inherited_clip_shape.clone(),
            };
            self.close_group_boundary(
                group_index,
                node_id,
                &screen,
                &marker_radius,
                &clip_screen_opt,
                &matrix,
                group_opacity,
                code,
                marker_clip,
            );
        }
        #[cfg(feature = "abi-v2")]
        stamp_clip_shape(
            &mut self.items[item_start..],
            clip_shape.as_ref(),
            ctx.inherited_clip_shape.as_ref(),
        );
        for item in &mut self.items[item_start..] {
            item.pseudo = code;
        }
        #[cfg(feature = "abi-v5")]
        {
            let item_end = self.items.len();
            for record in &mut self.image_items {
                let index = record.item_index as usize;
                if index >= item_start && index < item_end {
                    record.pseudo = code;
                }
            }
        }
        #[cfg(feature = "abi-v6")]
        {
            let item_end = self.items.len();
            for record in &mut self.bg_layer_info {
                let index = record.item_index as usize;
                if index >= item_start && index < item_end {
                    record.pseudo = code;
                }
            }
        }
        Ok(())
    }

    /// Pseudo content emission (JS `emitPseudoContent`): the pseudo content
    /// box (`contentBoxRect`: border box inset by border + padding widths)
    /// anchors the content runs. When the run chain carries at least one
    /// paintable glyph the GLYPH items are emitted (run/glyph culling, run and
    /// glyph colors, stroke / text-shadow fallbacks from the pseudo style
    /// row, pseudo local matrix); otherwise a non-empty content emits one
    /// placeholder BOX item (role 8, `placeholder` marker) using the pseudo
    /// border-box radii and the style color (or text-fill override) scaled by
    /// opacity.
    #[allow(clippy::too_many_arguments)]
    fn emit_pseudo_content(
        &mut self,
        node: &NodeRow,
        style: &DecodedStyle,
        rect: &[f64; 4],
        clip_screen_opt: &Option<[f64; 4]>,
        opacity: f64,
        matrix: &Matrix6,
        origin_axes: Option<[OriginAxis; 2]>,
        node_id: i32,
        run_extras: &EmitRunExtras<'_>,
        content_present: bool,
    ) -> Result<(), PlanError> {
        if style.padding_non_px {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_PSEUDO_CONTENT_BOX_UNIT,
                node: node_id,
            });
        }
        let content_rect = content_box_rect(rect, style);
        let input = self.input;
        let runs = input.runs;
        let glyphs = input.glyphs;
        let run_count = runs.len() / RUN_STRIDE_U32;
        let glyph_total = glyphs.len() / GLYPH_STRIDE_U32;
        if node.run_row != RUN_ROW_NONE {
            let mut total_glyphs = 0usize;
            let mut cursor = node.run_row as usize;
            let mut steps = 0usize;
            loop {
                if cursor >= run_count {
                    return Err(PlanError::protocol("run-row-out-of-range"));
                }
                steps += 1;
                if steps > run_count {
                    return Err(PlanError::protocol("run-chain-cycle"));
                }
                let run_base = cursor * RUN_STRIDE_U32;
                let run = &runs[run_base..run_base + RUN_STRIDE_U32];
                let glyph_start = run[4] as usize;
                let glyph_count = run[5] as usize;
                let glyph_end = glyph_start as u64 + glyph_count as u64;
                if glyph_end > glyph_total as u64 {
                    return Err(PlanError::protocol("glyph-range-out-of-bounds"));
                }
                let glyphs_slice = &glyphs
                    [glyph_start * GLYPH_STRIDE_U32..(glyph_end as usize) * GLYPH_STRIDE_U32];
                if resolve_run_rect(run, glyphs_slice, Some(content_rect))?.is_some() {
                    total_glyphs += count_paintable_glyphs(glyphs_slice);
                }
                let next = run[RUN_NEXT_OFFSET];
                if next == RUN_ROW_NONE {
                    break;
                }
                cursor = next as usize;
            }
            if total_glyphs > 0 {
                let base_style_color = style.color;
                let mut cursor = node.run_row as usize;
                let mut steps = 0usize;
                loop {
                    if cursor >= run_count {
                        return Err(PlanError::protocol("run-row-out-of-range"));
                    }
                    steps += 1;
                    if steps > run_count {
                        return Err(PlanError::protocol("run-chain-cycle"));
                    }
                    let run_base = cursor * RUN_STRIDE_U32;
                    let run = &runs[run_base..run_base + RUN_STRIDE_U32];
                    let glyph_start = run[4] as usize;
                    let glyph_count = run[5] as usize;
                    let glyph_end = glyph_start as u64 + glyph_count as u64;
                    if glyph_end > glyph_total as u64 {
                        return Err(PlanError::protocol("glyph-range-out-of-bounds"));
                    }
                    let glyphs_slice = &glyphs
                        [glyph_start * GLYPH_STRIDE_U32..(glyph_end as usize) * GLYPH_STRIDE_U32];
                    emit_run(
                        &mut self.items,
                        input,
                        Some(content_rect),
                        run,
                        glyphs_slice,
                        opacity,
                        base_style_color,
                        style.font_size,
                        node_id,
                        clip_screen_opt,
                        run_extras,
                        matrix,
                        #[cfg(feature = "abi-v2")]
                        &mut self.text_shadows,
                        #[cfg(feature = "abi-v7")]
                        &mut self.s2i,
                        &RunNodeMeta {
                            selection: None,
                            text_gradient: None,
                        },
                        false,
                    )?;
                    let next = run[RUN_NEXT_OFFSET];
                    if next == RUN_ROW_NONE {
                        break;
                    }
                    cursor = next as usize;
                }
                return Ok(());
            }
        }
        if !content_present {
            return Ok(());
        }
        let screen = to_screen_rect(&content_rect, &input.viewport);
        if !rect_intersects_clip(&screen, clip_screen_opt) {
            return Ok(());
        }
        let box_radius = resolve_box_radii(style, rect);
        let mut fill = run_extras.text_fill.unwrap_or(style.color);
        fill[3] = clamp01(fill[3] * opacity);
        let placeholder_origin = origin_axes
            .map(|axes| resolve_origin_axes_px(&axes, content_rect[2], content_rect[3]));
        self.items.push(Item {
            kind: KIND_BOX,
            role: ROLE_CODE_PSEUDO_CONTENT,
            node_id,
            rect: screen,
            matrix: *matrix,
            transform_origin: placeholder_origin,
            radius: box_radius,
            radius_y: None,
            color: fill,
            border_color: crate::TRANSPARENT,
            border_width: 0.0,
            clip_rect: *clip_screen_opt,
            texture_ref: None,
            tex_or_atlas_page: 0.0,
            glyph_uvs: None,
            uv_rect: None,
            aux_handle: -1.0,
            flags: 0,
            opacity,
            extra: [0.0; 4],
            border_widths: None,
            a_extra: None,
            border_style: None,
            text_stroke: None,
            #[cfg(feature = "abi-v2")]
            clip_shape: None,
            pseudo: 0,
            placeholder: true,
            text_meta: 0,
        });
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_gradient_item(
        &mut self,
        node_id: i32,
        aux_handle: f64,
        gradient: &NormalizedGradient,
        box_radius: &[f64; 4],
        rect: &[f64; 4],
        screen: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
        #[cfg_attr(not(feature = "abi-v2"), allow(unused_variables))] flags_override: Option<u32>,
        #[cfg_attr(not(feature = "abi-v2"), allow(unused_variables))] geometry_override: Option<[f64; 4]>,
    ) -> usize {
        // M516: the shader reads gradient colors only from uGradTable, so the
        // element's accumulated opacity scales every stop alpha before
        // interning (`tableStops`).
        let table_stops: Vec<(f64, [f64; 4])> = gradient
            .stops
            .iter()
            .map(|stop| {
                (
                    stop.offset,
                    [
                        stop.color[0],
                        stop.color[1],
                        stop.color[2],
                        clamp01(stop.color[3] * opacity),
                    ],
                )
            })
            .collect();
        let (stop_base, stop_count) = self.grad_table.add_stops(&table_stops);
        let mut first_color = gradient
            .stops
            .first()
            .map(|stop| stop.color)
            .unwrap_or([0.0, 0.0, 0.0, 0.0]);
        first_color[3] = clamp01(first_color[3] * opacity);
        let (kind, extra, uv_rect) = match gradient.kind {
            GradientKind::Radial => {
                let geom = geometry_override.unwrap_or_else(|| radial_geometry_of(gradient, rect));
                (
                    KIND_RADIAL_GRAD,
                    [geom[0], geom[1], geom[2], geom[3]],
                    Some([stop_base as f64, stop_count as f64, 0.0, 0.0]),
                )
            }
            GradientKind::Linear => (
                KIND_LINEAR_GRAD,
                [gradient.angle, stop_base as f64, stop_count as f64, 0.0],
                None,
            ),
        };
        let flags = flags_override.unwrap_or(if gradient.repeating {
            INSTANCE_FLAG_GRADIENT_REPEAT
        } else {
            0
        });
        let index = self.items.len();
        self.items.push(Item {
            kind,
            role: ROLE_CODE_GRADIENT,
            node_id,
            rect: *screen,
            matrix: *matrix,
            transform_origin,
            radius: *box_radius,
            radius_y: None,
            color: first_color,
            border_color: crate::TRANSPARENT,
            border_width: 0.0,
            clip_rect: *clip,
            texture_ref: None,
            tex_or_atlas_page: 0.0,
            glyph_uvs: None,
            uv_rect,
            // The v2 ref word is a 1-based row id; the shader aux handle is the
            // resolver's 0-based row index (`numericHandle(style.gradRef)`).
            aux_handle,
            flags,
            opacity,
            extra,
            border_widths: None,
            a_extra: None,
            border_style: None,
            text_stroke: None,
            #[cfg(feature = "abi-v2")]
            clip_shape: None,
            pseudo: 0,
            placeholder: false,
            text_meta: 0,
        });
        index
    }

    /// `abi-v6` conic gradient item (kind 10 `CONIC_GRAD`): stops interned
    /// into `uGradTable` with alpha scaled by opacity, `extra = [fromAngleDeg,
    /// centerX, centerY, 0]`, `uvRect = [stopBase, stopCount, 0, 0]` (radial
    /// slot discipline), `flags = 0` (M974 approximation: repeating-conic
    /// paints one sweep). Returns the emitted item index.
    #[cfg(feature = "abi-v6")]
    #[allow(clippy::too_many_arguments)]
    fn emit_conic_gradient_item(
        &mut self,
        node_id: i32,
        aux_handle: f64,
        layer: &s2f::S2fGradientLayer,
        conic: &s2f::ConicEmission,
        box_radius: &[f64; 4],
        screen: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
    ) -> usize {
        let table_stops: Vec<(f64, [f64; 4])> = layer
            .gradient
            .stops
            .iter()
            .map(|stop| {
                (
                    stop.offset,
                    [
                        stop.color[0],
                        stop.color[1],
                        stop.color[2],
                        clamp01(stop.color[3] * opacity),
                    ],
                )
            })
            .collect();
        let (stop_base, stop_count) = self.grad_table.add_stops(&table_stops);
        let mut first_color = layer
            .gradient
            .stops
            .first()
            .map(|stop| stop.color)
            .unwrap_or([0.0, 0.0, 0.0, 0.0]);
        first_color[3] = clamp01(first_color[3] * opacity);
        let index = self.items.len();
        self.items.push(Item {
            kind: s2f::KIND_CONIC_GRAD,
            role: ROLE_CODE_GRADIENT,
            node_id,
            rect: *screen,
            matrix: *matrix,
            transform_origin,
            radius: *box_radius,
            radius_y: None,
            color: first_color,
            border_color: crate::TRANSPARENT,
            border_width: 0.0,
            clip_rect: *clip,
            texture_ref: None,
            tex_or_atlas_page: 0.0,
            glyph_uvs: None,
            uv_rect: Some([stop_base as f64, stop_count as f64, 0.0, 0.0]),
            aux_handle,
            flags: 0,
            opacity,
            extra: [conic.from_angle_deg, conic.center_x, conic.center_y, 0.0],
            border_widths: None,
            a_extra: None,
            border_style: None,
            text_stroke: None,
            #[cfg(feature = "abi-v2")]
            clip_shape: None,
            pseudo: 0,
            placeholder: false,
            text_meta: 0,
        });
        index
    }

    /// Mirrors one `emitItem` BOX-family push (combined background+border or
    /// border-only): per-side widths attach only for a visible non-uniform
    /// border, dashed/dotted borders carry `aExtra` and route per-side widths
    /// through `uvRect`.
    #[allow(clippy::too_many_arguments)]
    fn push_box_item(
        &mut self,
        node_id: i32,
        screen: &[f64; 4],
        box_radius: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        fill: [f64; 4],
        border_color: [f64; 4],
        border_width: f64,
        role: f64,
        border_pattern: u32,
        style_border_widths: [f64; 4],
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
    ) {
        let mut border_widths = if border_width > 0.0 && border_color[3] > 0.0 {
            non_uniform_border_widths4(style_border_widths)
        } else {
            None
        };
        let mut a_extra = None;
        let mut border_style_field = None;
        let mut uv_rect = None;
        if border_pattern == BORDER_STYLE_DASHED || border_pattern == BORDER_STYLE_DOTTED {
            border_style_field = Some(border_pattern);
            a_extra = Some([border_width, border_pattern as f64, 0.0, 0.0]);
            if let Some(bw) = border_widths {
                uv_rect = Some(bw);
                border_widths = None;
            } else {
                uv_rect = Some([0.0; 4]);
            }
        }
        self.items.push(Item {
            kind: KIND_BOX,
            role,
            node_id,
            rect: *screen,
            matrix: *matrix,
            transform_origin,
            radius: *box_radius,
            radius_y: None,
            color: fill,
            border_color,
            border_width,
            clip_rect: *clip,
            texture_ref: None,
            tex_or_atlas_page: 0.0,
            glyph_uvs: None,
            uv_rect,
            aux_handle: -1.0,
            flags: 0,
            opacity,
            extra: [border_width, 0.0, 0.0, 0.0],
            border_widths,
            a_extra,
            border_style: border_style_field,
            text_stroke: None,
            #[cfg(feature = "abi-v2")]
            clip_shape: None,
            pseudo: 0,
            placeholder: false,
            text_meta: 0,
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_border_only_box(
        &mut self,
        node_id: i32,
        style: &DecodedStyle,
        screen: &[f64; 4],
        box_radius: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        border_pattern: u32,
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
    ) {
        let mut border_color = style.border_color;
        border_color[3] = clamp01(border_color[3] * opacity);
        self.push_box_item(
            node_id,
            screen,
            box_radius,
            clip,
            opacity,
            crate::TRANSPARENT,
            border_color,
            style.border_width,
            ROLE_CODE_BORDER,
            border_pattern,
            style.border_widths,
            matrix,
            transform_origin,
        );
    }

    #[cfg(feature = "abi-v2")]
    #[allow(clippy::too_many_arguments)]
    fn emit_shadow_item(
        &mut self,
        node_id: i32,
        shadow: &ResolvedShadowLayer,
        shadow_aux: f64,
        rect: &[f64; 4],
        screen: &[f64; 4],
        clip: &Option<[f64; 4]>,
        box_radius: &[f64; 4],
        opacity: f64,
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
    ) {
        // Shader contract: the shadow draws on the unexpanded element rect;
        // flags select outer/inset mode and aExtra carries [blur, spread,
        // offsetX, offsetY]. Cull against the clip using the layer's reach.
        let reach = shadow.blur.max(0.0) + shadow.spread.abs() + shadow.x.hypot(shadow.y) + 1.0;
        let cull = [
            rect[0] + shadow.x - shadow.spread - reach,
            rect[1] + shadow.y - shadow.spread - reach,
            rect[2] + shadow.spread * 2.0 + reach * 2.0,
            rect[3] + shadow.spread * 2.0 + reach * 2.0,
        ];
        let cull_screen = to_screen_rect(&cull, &self.input.viewport);
        if !rect_intersects_clip(&cull_screen, clip) {
            return;
        }
        let mut color = shadow.color;
        color[3] = clamp01(color[3] * opacity);
        self.items.push(Item {
            kind: KIND_BOX,
            role: crate::ROLE_CODE_SHADOW,
            node_id,
            rect: *screen,
            matrix: *matrix,
            transform_origin,
            radius: *box_radius,
            radius_y: None,
            color,
            border_color: crate::TRANSPARENT,
            border_width: 0.0,
            clip_rect: *clip,
            texture_ref: None,
            tex_or_atlas_page: 0.0,
            glyph_uvs: None,
            uv_rect: None,
            aux_handle: shadow_aux,
            flags: if shadow.inset {
                crate::INSTANCE_FLAG_INSET_SHADOW
            } else {
                crate::INSTANCE_FLAG_OUTER_SHADOW
            },
            opacity,
            extra: [shadow.blur, shadow.spread, shadow.x, shadow.y],
            border_widths: None,
            a_extra: None,
            border_style: None,
            text_stroke: None,
            clip_shape: None,
            pseudo: 0,
            placeholder: false,
            text_meta: 0,
        });
    }

    /// Emit one composite-marker item (BACKDROP_BLUR / LAYER_QUAD filter),
    /// mirroring JS `emitItem` for the backdrop-blur / filter composite pushes:
    /// color `[1, 1, 1, opacity]`, transparent border, `uvRect = DEFAULT_UV`,
    /// `auxHandle = -1`, `extra = [blurPx, 0, 0, 0]`, resolved matrix, no
    /// transform-origin token (JS emits these without `transformOrigin`).
    #[cfg(feature = "abi-v2")]
    #[allow(clippy::too_many_arguments)]
    fn emit_composite_item(
        &mut self,
        node_id: i32,
        kind: f64,
        role: f64,
        blur_px: f64,
        screen: &[f64; 4],
        box_radius: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        matrix: &Matrix6,
    ) {
        self.items.push(Item {
            kind,
            role,
            node_id,
            rect: *screen,
            matrix: *matrix,
            transform_origin: None,
            radius: *box_radius,
            radius_y: None,
            color: [1.0, 1.0, 1.0, opacity],
            border_color: crate::TRANSPARENT,
            border_width: 0.0,
            clip_rect: *clip,
            texture_ref: None,
            tex_or_atlas_page: 0.0,
            glyph_uvs: None,
            uv_rect: Some(DEFAULT_UV),
            aux_handle: -1.0,
            flags: 0,
            opacity,
            extra: [blur_px, 0.0, 0.0, 0.0],
            border_widths: None,
            a_extra: None,
            border_style: None,
            text_stroke: None,
            clip_shape: None,
            pseudo: 0,
            placeholder: false,
            text_meta: 0,
        });
    }

    /// Push one group boundary marker item (feature `abi-v4`): kind
    /// `LAYER_QUAD`, roles 11 (group-open) / 12 (group-close), color
    /// `[1, 1, 1, 1]` (JS passes literal white; the opacity rides the item
    /// opacity slot), transparent border, `uvRect = DEFAULT_UV`,
    /// `auxHandle = -1`, `extra = [0, 0, 0, 0]`, resolved matrix, no
    /// transform-origin token. Clip shape is pre-stamped (own shape wins over
    /// inherited) because markers straddle the element's children.
    #[cfg(feature = "abi-v4")]
    #[allow(clippy::too_many_arguments)]
    fn push_group_marker(
        &mut self,
        node_id: i32,
        role: f64,
        screen: &[f64; 4],
        box_radius: &[f64; 4],
        clip: &Option<[f64; 4]>,
        matrix: &Matrix6,
        group_opacity: f64,
        pseudo: u32,
        clip_shape: Option<ResolvedClipShape>,
    ) {
        self.items.push(Item {
            kind: crate::KIND_LAYER_QUAD,
            role,
            node_id,
            rect: *screen,
            matrix: *matrix,
            transform_origin: None,
            radius: *box_radius,
            radius_y: None,
            color: [1.0, 1.0, 1.0, 1.0],
            border_color: crate::TRANSPARENT,
            border_width: 0.0,
            clip_rect: *clip,
            texture_ref: None,
            tex_or_atlas_page: 0.0,
            glyph_uvs: None,
            uv_rect: Some(DEFAULT_UV),
            aux_handle: -1.0,
            flags: 0,
            opacity: group_opacity,
            extra: [0.0, 0.0, 0.0, 0.0],
            border_widths: None,
            a_extra: None,
            border_style: None,
            text_stroke: None,
            clip_shape,
            pseudo,
            placeholder: false,
            text_meta: 0,
        });
    }

    /// Open a group boundary (feature `abi-v4`), mirroring JS
    /// `openGroupBoundary`: assigns the next plan-wide `groupId`, pushes the
    /// open marker item and records the group descriptor; returns the group
    /// record index for [`Self::close_group_boundary`].
    #[cfg(feature = "abi-v4")]
    #[allow(clippy::too_many_arguments)]
    fn open_group_boundary(
        &mut self,
        node_id: i32,
        screen: &[f64; 4],
        box_radius: &[f64; 4],
        clip: &Option<[f64; 4]>,
        matrix: &Matrix6,
        group_opacity: f64,
        blend_code: u32,
        isolation_code: u32,
        pseudo: u32,
        clip_shape: Option<ResolvedClipShape>,
    ) -> usize {
        let group_id = self.next_group_id;
        self.next_group_id = self.next_group_id.wrapping_add(1);
        let open_item_index = self.items.len() as u32;
        self.push_group_marker(
            node_id,
            crate::ROLE_CODE_GROUP_OPEN,
            screen,
            box_radius,
            clip,
            matrix,
            group_opacity,
            pseudo,
            clip_shape,
        );
        self.groups.push(GroupRecord {
            group_id,
            node_id,
            open_item_index,
            close_item_index: 0,
            item_start: open_item_index + 1,
            item_end: 0,
            opacity: group_opacity,
            blend_code,
            isolation_code,
            pseudo,
        });
        self.groups.len() - 1
    }

    /// Close a group boundary (feature `abi-v4`), mirroring JS
    /// `closeGroupBoundary`: pushes the close marker item at the current end of
    /// the item list and patches `closeItemIndex` / `itemEnd`.
    #[cfg(feature = "abi-v4")]
    #[allow(clippy::too_many_arguments)]
    fn close_group_boundary(
        &mut self,
        group_index: usize,
        node_id: i32,
        screen: &[f64; 4],
        box_radius: &[f64; 4],
        clip: &Option<[f64; 4]>,
        matrix: &Matrix6,
        group_opacity: f64,
        pseudo: u32,
        clip_shape: Option<ResolvedClipShape>,
    ) {
        let close_item_index = self.items.len() as u32;
        self.push_group_marker(
            node_id,
            crate::ROLE_CODE_GROUP_CLOSE,
            screen,
            box_radius,
            clip,
            matrix,
            group_opacity,
            pseudo,
            clip_shape,
        );
        if let Some(record) = self.groups.get_mut(group_index) {
            record.close_item_index = close_item_index;
            record.item_end = close_item_index;
        }
    }

    /// Append one filter descriptor triple (state row, step rows, function
    /// rows) keyed by the emitted filter item index (feature `abi-v4`).
    #[cfg(feature = "abi-v4")]
    fn record_filter_state(&mut self, item_index: u32, state: &ResolvedFilterState) {
        let mut flags = 0u32;
        if state.supported {
            flags |= crate::FILTER_STATE_FLAG_SUPPORTED;
        }
        if state.truncated {
            flags |= crate::FILTER_STATE_FLAG_TRUNCATED;
        }
        if state.has_color_ops {
            flags |= crate::FILTER_STATE_FLAG_HAS_COLOR_OPS;
        }
        if state.needs_offscreen_pass {
            flags |= crate::FILTER_STATE_FLAG_NEEDS_OFFSCREEN_PASS;
        }
        if state.has_drop_shadow {
            flags |= crate::FILTER_STATE_FLAG_HAS_DROP_SHADOW;
        }
        if state.has_url {
            flags |= crate::FILTER_STATE_FLAG_HAS_URL;
        }
        if state.has_steps_work {
            flags |= crate::FILTER_STATE_FLAG_HAS_STEPS_WORK;
        }
        if state.has_alpha_work {
            flags |= crate::FILTER_STATE_FLAG_HAS_ALPHA_WORK;
        }
        if state.has_blur_work {
            flags |= crate::FILTER_STATE_FLAG_HAS_BLUR_WORK;
        }
        self.filter_states.extend_from_slice(&[
            out_f32(item_index as f64),
            out_f32(state.steps.len() as f64),
            out_f32(state.functions.len() as f64),
            out_f32(state.blur_px),
            out_f32(state.alpha),
            out_f32(flags as f64),
            0.0,
            0.0,
        ]);
        for (step_index, step) in state.steps.iter().enumerate() {
            self.filter_steps.extend_from_slice(&[
                out_f32(item_index as f64),
                out_f32(step_index as f64),
                out_f32(step.kind as f64),
                out_f32(step.value),
            ]);
            #[cfg(feature = "abi-v11")]
            {
                // Per-step colour matrix + offset: the same f64
                // `filter_step_matrix` math as JS `filterMatrixFor`. A step
                // kind without a colour matrix (never produced by
                // `resolve_ust1_filter_state`) keeps the row count aligned
                // with the filter-step table using the identity transform.
                let (matrix, offset) =
                    crate::side_tables::filter_step_matrix(step.kind, step.value).unwrap_or((
                        [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
                        [0.0, 0.0, 0.0],
                    ));
                let mut row = [0.0f32; crate::FILTER_STEP_MATRIX_STRIDE_FLOATS];
                row[crate::FILTER_STEP_MATRIX_OFF_ITEM_INDEX] = out_f32(item_index as f64);
                row[crate::FILTER_STEP_MATRIX_OFF_STEP_INDEX] = out_f32(step_index as f64);
                for (i, value) in matrix.iter().enumerate() {
                    row[crate::FILTER_STEP_MATRIX_OFF_MATRIX + i] = out_f32(*value);
                }
                for (i, value) in offset.iter().enumerate() {
                    row[crate::FILTER_STEP_MATRIX_OFF_OFFSET + i] = out_f32(*value);
                }
                self.filter_step_matrices.extend_from_slice(&row);
            }
        }
        for (function_index, function) in state.functions.iter().enumerate() {
            self.filter_functions.extend_from_slice(&[
                out_f32(item_index as f64),
                out_f32(function_index as f64),
                out_f32(function.kind as f64),
                out_f32(function.value),
                out_f32(function.offset_x),
                out_f32(function.offset_y),
                out_f32(function.blur),
                out_f32(function.color[0]),
                out_f32(function.color[1]),
                out_f32(function.color[2]),
                out_f32(function.color[3]),
                out_f32(function.resource_id as f64),
            ]);
        }
        #[cfg(feature = "abi-v9")]
        {
            let (matrix, offset) = crate::side_tables::compose_filter_matrix(&state.steps);
            let mut row = [0.0f32; crate::FILTER_MATRIX_STRIDE_FLOATS];
            row[crate::FILTER_MATRIX_OFF_ITEM_INDEX] = out_f32(item_index as f64);
            for (i, value) in matrix.iter().enumerate() {
                row[crate::FILTER_MATRIX_OFF_MATRIX + i] = out_f32(*value);
            }
            for (i, value) in offset.iter().enumerate() {
                row[crate::FILTER_MATRIX_OFF_OFFSET + i] = out_f32(*value);
            }
            row[crate::FILTER_MATRIX_OFF_ALPHA] = out_f32(state.alpha);
            row[crate::FILTER_MATRIX_OFF_BLUR_PX] = out_f32(state.blur_px);
            row[crate::FILTER_MATRIX_OFF_FLAGS] = out_f32(flags as f64);
            self.filter_matrices.extend_from_slice(&row);
        }
    }

    /// Push one S2d `TEXTURE_QUAD` (kind 4) item and its image-item
    /// descriptor record (feature `abi-v5`).
    #[cfg(feature = "abi-v5")]
    #[allow(clippy::too_many_arguments)]
    fn emit_texture_quad_item(
        &mut self,
        node_id: i32,
        role: f64,
        screen: &[f64; 4],
        box_radius: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
        resource: &ResolvedResource,
        uv: [f64; 4],
        meta_flags: u32,
        object_fit: u32,
        layer_index: u32,
        layer_count: u32,
    ) {
        let item_index = self.items.len() as u32;
        self.items.push(Item {
            kind: s2d::KIND_TEXTURE_QUAD,
            role,
            node_id,
            rect: *screen,
            matrix: *matrix,
            transform_origin,
            radius: *box_radius,
            radius_y: None,
            color: [1.0, 1.0, 1.0, opacity],
            border_color: crate::TRANSPARENT,
            border_width: 0.0,
            clip_rect: *clip,
            texture_ref: Some(resource.texture_ref),
            tex_or_atlas_page: resource.page,
            glyph_uvs: None,
            uv_rect: Some(uv),
            aux_handle: -1.0,
            flags: 0,
            opacity,
            extra: [0.0; 4],
            border_widths: None,
            a_extra: None,
            border_style: None,
            text_stroke: None,
            clip_shape: None,
            pseudo: 0,
            placeholder: false,
            text_meta: 0,
        });
        self.image_items.push(ImageItemRecord {
            item_index,
            node_id,
            role: role as u32,
            resource_row: resource.row_id,
            resource_id: resource.resource_id,
            layer_index,
            layer_count,
            object_fit,
            flags: meta_flags,
            pseudo: 0,
        });
    }

    /// Emit the node-bound SVG / IMG `TEXTURE_QUAD` items after the box /
    /// inset-shadow paint (before the filter item), mirroring JS
    /// `paintBoxSurface` order (feature `abi-v5`). SVG wins when both
    /// bindings exist; IMG computes `object-fit` geometry from the decoded
    /// word-119 images row and the resource natural size, falling back to the
    /// legacy full-image quad.
    #[cfg(feature = "abi-v5")]
    #[allow(clippy::too_many_arguments)]
    fn emit_s2d_node_quads(
        &mut self,
        node_id: i32,
        style: &DecodedStyle,
        rect: &[f64; 4],
        screen: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
        box_radius: &[f64; 4],
        images: Option<&DecodedImagesRow>,
        img_resource: Option<ResolvedResource>,
        svg_resource: Option<ResolvedResource>,
    ) {
        if let Some(res) = svg_resource {
            let uv = res.uv_or_default();
            self.emit_texture_quad_item(
                node_id,
                s2d::ROLE_CODE_SVG,
                screen,
                box_radius,
                clip,
                opacity,
                matrix,
                transform_origin,
                &res,
                uv,
                s2d::IMAGE_ITEM_FLAG_SVG,
                0,
                0,
                0,
            );
            return;
        }
        let Some(res) = img_resource else {
            return;
        };
        let mut geometry: Option<s2d::ObjectFitGeometry> = None;
        let mut fit_used = 0u32;
        if let Some(images) = images {
            let fit = images.object_fit;
            let declares = (fit != s2d::OBJECT_FIT_UNSET && fit != s2d::OBJECT_FIT_FILL)
                || images.position_declares;
            if declares && fit != s2d::OBJECT_FIT_UNSET {
                if let Some(natural) = res.natural {
                    let bw = style.border_widths;
                    let content_rect = [
                        rect[0] + bw[3],
                        rect[1] + bw[0],
                        (rect[2] - bw[3] - bw[1]).max(0.0),
                        (rect[3] - bw[0] - bw[2]).max(0.0),
                    ];
                    if let Some(g) = s2d::resolve_object_fit_geometry(
                        fit,
                        images.position_tokens.as_deref(),
                        content_rect,
                        natural,
                        res.uv_or_default(),
                    ) {
                        geometry = Some(g);
                        fit_used = fit;
                    }
                }
            }
        }
        if let Some(g) = geometry {
            let image_rect = to_screen_rect(&g.rect, &self.input.viewport);
            let content_screen = to_screen_rect(&g.content_rect, &self.input.viewport);
            let image_clip = match clip {
                Some(c) => Some(intersect_rect(*c, content_screen)),
                None => Some(content_screen),
            };
            self.emit_texture_quad_item(
                node_id,
                s2d::ROLE_CODE_IMAGE,
                &image_rect,
                box_radius,
                &image_clip,
                opacity,
                matrix,
                transform_origin,
                &res,
                g.uv,
                s2d::IMAGE_ITEM_FLAG_OBJECT_FIT_GEOMETRY,
                fit_used,
                0,
                0,
            );
        } else {
            let uv = res.uv_or_default();
            self.emit_texture_quad_item(
                node_id,
                s2d::ROLE_CODE_IMAGE,
                screen,
                box_radius,
                clip,
                opacity,
                matrix,
                transform_origin,
                &res,
                uv,
                0,
                0,
                0,
                0,
            );
        }
    }

    /// `abi-v5` backgroundLayers path predicate: mirrors JS `layerPrepared`
    /// (`gradientReady || (paintableUrl && (prepared.length > 1 ||
    /// !hasLegacyImageRef))`). Gradient layers are paintable when resolved; a
    /// url layer is paintable when its `resource_id` matches a staged resource
    /// row; `hasLegacyImageRef` is a non-zero images-row `resource_id`.
    #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
    fn s2d_take_layer_path(
        &self,
        layers: &[BackgroundLayerPlan],
        extras: &PaintExtras<'_>,
    ) -> bool {
        let mut gradient_ready = false;
        let mut paintable_url = false;
        for layer in layers {
            match layer {
                BackgroundLayerPlan::Gradient(_) => gradient_ready = true,
                BackgroundLayerPlan::Image { resource_id } => {
                    if self.resource_by_id(*resource_id).is_some() {
                        paintable_url = true;
                    }
                }
            }
        }
        let has_legacy_image_ref = extras
            .images
            .as_ref()
            .map_or(false, |images| images.resource_id != 0);
        gradient_ready || (paintable_url && (layers.len() > 1 || !has_legacy_image_ref))
    }

    /// `abi-v6` backgroundLayers path predicate: mirrors JS `layerPrepared`
    /// (`gradientReady || (paintableUrl && (prepared.length > 1 ||
    /// !hasLegacyImageRef))`). Every resolved gradient layer is paintable; a
    /// url layer is paintable when its `resource_id` matches a staged resource
    /// row; `hasLegacyImageRef` is a non-zero images-row `resource_id`.
    #[cfg(feature = "abi-v6")]
    fn s2f_take_layer_path(
        &self,
        layers: &[s2f::S2fLayerPlan],
        extras: &PaintExtras<'_>,
    ) -> bool {
        let mut gradient_ready = false;
        let mut paintable_url = false;
        for layer in layers {
            match layer {
                s2f::S2fLayerPlan::Gradient(_) => gradient_ready = true,
                s2f::S2fLayerPlan::Image { resource_id } => {
                    if self.resource_by_id(*resource_id).is_some() {
                        paintable_url = true;
                    }
                }
            }
        }
        let has_legacy_image_ref = extras
            .images
            .as_ref()
            .map_or(false, |images| images.resource_id != 0);
        gradient_ready || (paintable_url && (layers.len() > 1 || !has_legacy_image_ref))
    }

    /// `abi-v12` conic procedural-params resolver: reads the node's UST1
    /// `backgroundLayers` row and resolves every conic gradient layer
    /// (UST1 kinds 3 / 6) through `bg_conic::resolve_conic_records` (mirrors
    /// JS `conicProceduralParams`). A non-conic layer emits no record; a
    /// dangling gradient ref / unsupported angle unit / auto stop unit fail
    /// closed exactly like `resolve_background_layers`.
    #[cfg(feature = "abi-v12")]
    fn resolve_bg_conic_records(
        &self,
        node: &NodeRow,
        style: &DecodedStyle,
    ) -> Result<Option<Vec<crate::bg_conic::BgConicRecord>>, PlanError> {
        let Some(bref) = style.background_layers_ref else {
            return Ok(None);
        };
        let Some(view) = self.side.view else {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        };
        let rows = &view.ust1.document.tables.background_layers;
        if rows.is_empty() {
            return Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            });
        }
        let index = (bref - 1) as usize;
        let Some(row) = rows.get(index) else {
            return Err(PlanError::protocol("background-layers-ref-out-of-range"));
        };
        match crate::bg_conic::resolve_conic_records(
            node.node_id,
            row,
            &view.ust1.document.tables.gradients,
        ) {
            Ok(records) => {
                if records.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(records))
                }
            }
            Err(RowResolveError::Unsupported) => Err(PlanError::Unsupported {
                feature: crate::FEATURE_BACKGROUND_LAYERS,
                node: node.node_id,
            }),
            Err(RowResolveError::UnsupportedCode(code)) => Err(PlanError::Unsupported {
                feature: code,
                node: node.node_id,
            }),
            Err(RowResolveError::Protocol(msg)) => Err(PlanError::protocol(msg)),
        }
    }

    /// Emit the `abi-v12` conic procedural-params rows for one painted node.
    #[cfg(feature = "abi-v12")]
    fn emit_bg_conic(
        &mut self,
        node_id: i32,
        extras: &PaintExtras<'_>,
    ) {
        let Some(records) = extras.bg_conic else {
            return;
        };
        for record in records {
            let mut record = record.clone();
            record.node_id = node_id;
            crate::bg_conic::push_conic_record(&mut self.bg_conic, &record);
        }
    }

    /// Emit the `abi-v10` background-layer geometry rows for one painted node
    /// (mirrors JS `resolveLayerTileRects` / `resolveLayerImageGeometry` over
    /// the node's screen-space border box `screen`). One row per concrete tile,
    /// or one summary row with the outcome flag bits when the layer resolves
    /// to the default full-box / budget / empty outcome.
    #[cfg(feature = "abi-v10")]
    fn emit_bg_geometry(
        &mut self,
        node_id: i32,
        style: &DecodedStyle,
        screen: &[f64; 4],
        extras: &PaintExtras<'_>,
    ) {
        let Some(layers) = extras.bg_geometry else {
            return;
        };
        if layers.is_empty() {
            return;
        }
        let padding = if style.padding_non_px {
            [0.0; 4]
        } else {
            style.padding_widths
        };
        let gctx = self.gradient_context(style);
        let ctx = crate::bg_geometry::BgGeometryContext {
            font_size: gctx.font_size,
            root_font_size: gctx.root_font_size,
            viewport_w: gctx.viewport_w,
            viewport_h: gctx.viewport_h,
        };
        let layer_count = layers.len() as u32;
        for (index, layer) in layers.iter().enumerate() {
            let geometry = crate::bg_geometry::resolve_layer_geometry(
                *screen,
                style.border_widths,
                padding,
                layer,
                &ctx,
            );
            crate::bg_geometry::push_layer_rows(
                &mut self.bg_geometry,
                node_id,
                index as u32,
                layer_count,
                layer,
                &geometry,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn paint_box_surface(
        &mut self,
        node_id: i32,
        style: &DecodedStyle,
        rect: &[f64; 4],
        screen: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        gradient: Option<&(u32, NormalizedGradient)>,
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
        extras: &PaintExtras<'_>,
    ) {
        #[cfg_attr(not(feature = "abi-v2"), allow(unused_variables))]
        let box_radius = resolve_box_radii(style, rect);
        #[cfg(feature = "abi-v10")]
        self.emit_bg_geometry(node_id, style, screen, extras);
        #[cfg(feature = "abi-v12")]
        self.emit_bg_conic(node_id, extras);
        // CSS backdrop-filter order: the backdrop snapshot is emitted BEFORE
        // this element's own outer shadows / background / border; the element's
        // filter composite item is emitted AFTER its own paint (before
        // descendants), mirroring paintBoxSurface item order.
        #[cfg(feature = "abi-v2")]
        if let Some(blur_px) = extras.backdrop_blur {
            if blur_px > 0.0 {
                self.emit_composite_item(
                    node_id,
                    crate::KIND_BACKDROP_BLUR,
                    crate::ROLE_CODE_BACKDROP_BLUR,
                    blur_px,
                    screen,
                    &box_radius,
                    clip,
                    opacity,
                    matrix,
                );
            }
        }
        self.paint_box_surface_core(
            node_id,
            style,
            rect,
            screen,
            clip,
            opacity,
            gradient,
            matrix,
            transform_origin,
            extras,
        );
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
        if let Some(blur_px) = extras.filter_blur {
            if blur_px > 0.0 {
                self.emit_composite_item(
                    node_id,
                    crate::KIND_LAYER_QUAD,
                    crate::ROLE_CODE_FILTER,
                    blur_px,
                    screen,
                    &box_radius,
                    clip,
                    opacity,
                    matrix,
                );
            }
        }
        // M297 (abi-v4): the filter item is emitted whenever the resolved
        // filter state is non-null (steps work / alpha work / blur work /
        // drop-shadow), with `extra[0] = blurPx` (0 for non-blur filters);
        // the descriptor tables carry the structural filter state.
        #[cfg(feature = "abi-v4")]
        if let Some(state) = extras.filter_state {
            if state.emits_item {
                let item_index = self.items.len() as u32;
                self.emit_composite_item(
                    node_id,
                    crate::KIND_LAYER_QUAD,
                    crate::ROLE_CODE_FILTER,
                    state.blur_px,
                    screen,
                    &box_radius,
                    clip,
                    opacity,
                    matrix,
                );
                self.record_filter_state(item_index, state);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn paint_box_surface_core(
        &mut self,
        node_id: i32,
        style: &DecodedStyle,
        rect: &[f64; 4],
        screen: &[f64; 4],
        clip: &Option<[f64; 4]>,
        opacity: f64,
        gradient: Option<&(u32, NormalizedGradient)>,
        matrix: &Matrix6,
        transform_origin: Option<[f64; 2]>,
        #[cfg_attr(not(feature = "abi-v2"), allow(unused_variables))]
        extras: &PaintExtras<'_>,
    ) {
        let border_visible =
            style.border_width > 0.0 && style.border_style != 0 && style.border_color[3] > 0.0;
        let border_pattern = if border_visible
            && (style.border_style == BORDER_STYLE_DASHED
                || style.border_style == BORDER_STYLE_DOTTED)
        {
            style.border_style
        } else {
            0
        };
        // JS `paintBoxSurface`: under `background-clip: text` the background
        // color, gradient layers and image layers paint through the glyphs
        // only (the gradient stays metadata on the glyph items), so no
        // full-box background surface is emitted; the border box still paints.
        let clip_text = style.background_clip_text;
        let bg_visible = style.bg_color[3] > 0.0;
        let bg_paint = bg_visible && !clip_text;
        let gradient = if clip_text { None } else { gradient };
        let box_radius = resolve_box_radii(style, rect);

        #[cfg(feature = "abi-v2")]
        let (shadow_layers, shadow_aux): (&[ResolvedShadowLayer], f64) = match extras.shadows {
            Some((layers, aux)) => (layers, aux),
            None => (&[], -1.0),
        };
        // Outer shadows paint beneath the background/border; inset shadows
        // paint above them (legacy gradient path keeps its pre-gradient slot).
        #[cfg(feature = "abi-v2")]
        for shadow in shadow_layers.iter().filter(|s| !s.inset) {
            self.emit_shadow_item(
                node_id,
                shadow,
                shadow_aux,
                rect,
                screen,
                clip,
                &box_radius,
                opacity,
                matrix,
                transform_origin,
            );
        }

        // Multi-layer backgroundLayers path (feature abi-v2): background
        // color box first, then gradient layers bottom-to-top (last listed
        // layer first), then the border-only box, then inset shadows.
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v5")))]
        if let Some(layers) = extras.bg_layers {
            if !layers.is_empty() {
                if bg_paint {
                    let mut fill = style.bg_color;
                    fill[3] = clamp01(fill[3] * opacity);
                    self.push_box_item(
                        node_id,
                        screen,
                        &box_radius,
                        clip,
                        opacity,
                        fill,
                        crate::TRANSPARENT,
                        0.0,
                        ROLE_CODE_BACKGROUND,
                        0,
                        style.border_widths,
                        matrix,
                        transform_origin,
                    );
                }
                let multi_layer = layers.len() > 1;
                let single_aux = if multi_layer {
                    -1.0
                } else {
                    style
                        .gradient_ref
                        .map(|r| (r - 1) as f64)
                        .unwrap_or(-1.0)
                };
                if !clip_text {
                    for layer in layers.iter().rev() {
                        self.emit_gradient_item(
                            node_id,
                            single_aux,
                            &layer.gradient,
                            &box_radius,
                            rect,
                            screen,
                            clip,
                            opacity,
                            matrix,
                            transform_origin,
                            Some(layer.flags),
                            layer.geometry,
                        );
                    }
                }
                if border_visible {
                    self.emit_border_only_box(
                        node_id,
                        style,
                        screen,
                        &box_radius,
                        clip,
                        opacity,
                        border_pattern,
                        matrix,
                        transform_origin,
                    );
                }
                for shadow in shadow_layers.iter().filter(|s| s.inset) {
                    self.emit_shadow_item(
                        node_id,
                        shadow,
                        shadow_aux,
                        rect,
                        screen,
                        clip,
                        &box_radius,
                        opacity,
                        matrix,
                        transform_origin,
                    );
                }
                return;
            }
        }

        // abi-v6 backgroundLayers path: conic gradients emit kind 10
        // CONIC_GRAD items, repeating layers emit tiled / clipped items, and
        // unit-context stops resolve against the element font size / session
        // root font size / viewport; image (url) layers mirror the abi-v5
        // TEXTURE_QUAD emission. The path is taken only under the JS
        // `layerPrepared` predicate; otherwise the legacy gradient /
        // background-image / box path runs.
        #[cfg(feature = "abi-v6")]
        if let Some(layers) = extras.bg_layers {
            if !layers.is_empty() && self.s2f_take_layer_path(layers, extras) {
                if bg_paint {
                    let mut fill = style.bg_color;
                    fill[3] = clamp01(fill[3] * opacity);
                    self.push_box_item(
                        node_id,
                        screen,
                        &box_radius,
                        clip,
                        opacity,
                        fill,
                        crate::TRANSPARENT,
                        0.0,
                        ROLE_CODE_BACKGROUND,
                        0,
                        style.border_widths,
                        matrix,
                        transform_origin,
                    );
                }
                let multi_layer = layers.len() > 1;
                let single_aux = if multi_layer {
                    -1.0
                } else {
                    style
                        .gradient_ref
                        .map(|r| (r - 1) as f64)
                        .unwrap_or(-1.0)
                };
                let layer_count = layers.len() as u32;
                for (index, layer) in layers.iter().enumerate().rev() {
                    if clip_text {
                        break;
                    }
                    match layer {
                        s2f::S2fLayerPlan::Gradient(layer) => {
                            if let Some(tiles) = &layer.tiles {
                                let tile_count = tiles.len() as u32;
                                for (tile_index, tile) in tiles.iter().enumerate() {
                                    let tile_screen =
                                        to_screen_rect(&tile.rect, &self.input.viewport);
                                    let mut tile_gradient = layer.gradient.clone();
                                    tile_gradient.stops = tile.stops.clone();
                                    let item_index = self.emit_gradient_item(
                                        node_id,
                                        -1.0,
                                        &tile_gradient,
                                        &[0.0, 0.0, 0.0, 0.0],
                                        &tile.rect,
                                        &tile_screen,
                                        clip,
                                        opacity,
                                        matrix,
                                        transform_origin,
                                        Some(0),
                                        None,
                                    );
                                    self.bg_layer_info.push(s2f::BgLayerInfoRecord {
                                        item_index: item_index as u32,
                                        node_id,
                                        layer_index: index as u32,
                                        layer_count,
                                        paint: layer.info.paint,
                                        repeat: layer.info.repeat,
                                        fallback: layer.info.fallback,
                                        tile_index: tile_index as u32,
                                        tile_count,
                                        pseudo: 0,
                                        layer_type: s2f::BG_LAYER_TYPE_GRADIENT,
                                    });
                                }
                            } else if let Some(conic) = &layer.conic {
                                let item_index = self.emit_conic_gradient_item(
                                    node_id,
                                    single_aux,
                                    layer,
                                    conic,
                                    &box_radius,
                                    screen,
                                    clip,
                                    opacity,
                                    matrix,
                                    transform_origin,
                                );
                                self.bg_layer_info.push(s2f::BgLayerInfoRecord {
                                    item_index: item_index as u32,
                                    node_id,
                                    layer_index: index as u32,
                                    layer_count,
                                    paint: layer.info.paint,
                                    repeat: layer.info.repeat,
                                    fallback: layer.info.fallback,
                                    tile_index: 0,
                                    tile_count: 0,
                                    pseudo: 0,
                                    layer_type: s2f::BG_LAYER_TYPE_GRADIENT,
                                });
                            } else {
                                let item_index = self.emit_gradient_item(
                                    node_id,
                                    single_aux,
                                    &layer.gradient,
                                    &box_radius,
                                    rect,
                                    screen,
                                    clip,
                                    opacity,
                                    matrix,
                                    transform_origin,
                                    Some(layer.flags),
                                    layer.geometry,
                                );
                                self.bg_layer_info.push(s2f::BgLayerInfoRecord {
                                    item_index: item_index as u32,
                                    node_id,
                                    layer_index: index as u32,
                                    layer_count,
                                    paint: layer.info.paint,
                                    repeat: layer.info.repeat,
                                    fallback: layer.info.fallback,
                                    tile_index: 0,
                                    tile_count: 0,
                                    pseudo: 0,
                                    layer_type: s2f::BG_LAYER_TYPE_GRADIENT,
                                });
                            }
                        }
                        s2f::S2fLayerPlan::Image { resource_id } => {
                            if let Some(res) = self.resource_by_id(*resource_id) {
                                let uv = res.uv_or_default();
                                self.emit_texture_quad_item(
                                    node_id,
                                    s2d::ROLE_CODE_BACKGROUND_IMAGE,
                                    screen,
                                    &box_radius,
                                    clip,
                                    opacity,
                                    matrix,
                                    transform_origin,
                                    &res,
                                    uv,
                                    s2d::IMAGE_ITEM_FLAG_LAYER,
                                    0,
                                    index as u32,
                                    layer_count,
                                );
                            }
                        }
                    }
                }
                if border_visible {
                    self.emit_border_only_box(
                        node_id,
                        style,
                        screen,
                        &box_radius,
                        clip,
                        opacity,
                        border_pattern,
                        matrix,
                        transform_origin,
                    );
                }
                for shadow in shadow_layers.iter().filter(|s| s.inset) {
                    self.emit_shadow_item(
                        node_id,
                        shadow,
                        shadow_aux,
                        rect,
                        screen,
                        clip,
                        &box_radius,
                        opacity,
                        matrix,
                        transform_origin,
                    );
                }
                self.emit_s2d_node_quads(
                    node_id,
                    style,
                    rect,
                    screen,
                    clip,
                    opacity,
                    matrix,
                    transform_origin,
                    &box_radius,
                    extras.images,
                    extras.img_resource,
                    extras.svg_resource,
                );
                return;
            }
        }

        // abi-v5 backgroundLayers path: gradient layers mirror the abi-v2
        // branch; image (url) layers emit TEXTURE_QUAD role 13 items in
        // reverse layer order (unresolved resources skipped). The path is
        // taken only under the JS `layerPrepared` predicate; otherwise the
        // legacy gradient / background-image / box path runs.
        #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
        if let Some(layers) = extras.bg_layers {
            if !layers.is_empty() && self.s2d_take_layer_path(layers, extras) {
                if bg_paint {
                    let mut fill = style.bg_color;
                    fill[3] = clamp01(fill[3] * opacity);
                    self.push_box_item(
                        node_id,
                        screen,
                        &box_radius,
                        clip,
                        opacity,
                        fill,
                        crate::TRANSPARENT,
                        0.0,
                        ROLE_CODE_BACKGROUND,
                        0,
                        style.border_widths,
                        matrix,
                        transform_origin,
                    );
                }
                let multi_layer = layers.len() > 1;
                let single_aux = if multi_layer {
                    -1.0
                } else {
                    style
                        .gradient_ref
                        .map(|r| (r - 1) as f64)
                        .unwrap_or(-1.0)
                };
                let layer_count = layers.len() as u32;
                for (index, layer) in layers.iter().enumerate().rev() {
                    if clip_text {
                        break;
                    }
                    match layer {
                        BackgroundLayerPlan::Gradient(layer) => {
                            self.emit_gradient_item(
                                node_id,
                                single_aux,
                                &layer.gradient,
                                &box_radius,
                                rect,
                                screen,
                                clip,
                                opacity,
                                matrix,
                                transform_origin,
                                Some(layer.flags),
                                layer.geometry,
                            );
                        }
                        BackgroundLayerPlan::Image { resource_id } => {
                            if let Some(res) = self.resource_by_id(*resource_id) {
                                let uv = res.uv_or_default();
                                self.emit_texture_quad_item(
                                    node_id,
                                    s2d::ROLE_CODE_BACKGROUND_IMAGE,
                                    screen,
                                    &box_radius,
                                    clip,
                                    opacity,
                                    matrix,
                                    transform_origin,
                                    &res,
                                    uv,
                                    s2d::IMAGE_ITEM_FLAG_LAYER,
                                    0,
                                    index as u32,
                                    layer_count,
                                );
                            }
                        }
                    }
                }
                if border_visible {
                    self.emit_border_only_box(
                        node_id,
                        style,
                        screen,
                        &box_radius,
                        clip,
                        opacity,
                        border_pattern,
                        matrix,
                        transform_origin,
                    );
                }
                for shadow in shadow_layers.iter().filter(|s| s.inset) {
                    self.emit_shadow_item(
                        node_id,
                        shadow,
                        shadow_aux,
                        rect,
                        screen,
                        clip,
                        &box_radius,
                        opacity,
                        matrix,
                        transform_origin,
                    );
                }
                self.emit_s2d_node_quads(
                    node_id,
                    style,
                    rect,
                    screen,
                    clip,
                    opacity,
                    matrix,
                    transform_origin,
                    &box_radius,
                    extras.images,
                    extras.img_resource,
                    extras.svg_resource,
                );
                return;
            }
        }

        // Legacy single GRAD_REF path: a valid gradient replaces the
        // background box; a visible border still paints as a border-only BOX
        // item AFTER the gradient (emitItem order). Inset shadows keep their
        // historical pre-gradient slot.
        if let Some((gradient_ref, normalized)) = gradient {
            #[cfg(feature = "abi-v2")]
            for shadow in shadow_layers.iter().filter(|s| s.inset) {
                self.emit_shadow_item(
                    node_id,
                    shadow,
                    shadow_aux,
                    rect,
                    screen,
                    clip,
                    &box_radius,
                    opacity,
                    matrix,
                    transform_origin,
                );
            }
            self.emit_gradient_item(
                node_id,
                (*gradient_ref - 1) as f64,
                normalized,
                &box_radius,
                rect,
                screen,
                clip,
                opacity,
                matrix,
                transform_origin,
                None,
                None,
            );
            if border_visible {
                self.emit_border_only_box(
                    node_id,
                    style,
                    screen,
                    &box_radius,
                    clip,
                    opacity,
                    border_pattern,
                    matrix,
                    transform_origin,
                );
            }
            #[cfg(feature = "abi-v5")]
            self.emit_s2d_node_quads(
                node_id,
                style,
                rect,
                screen,
                clip,
                opacity,
                matrix,
                transform_origin,
                &box_radius,
                extras.images,
                extras.img_resource,
                extras.svg_resource,
            );
            return;
        }

        // abi-v5 legacy single background image (StyleRecord v2 word 119
        // images row `resource_id != 0`): gradient wins over image (the
        // gradient branch above returns first); a resolved resource row
        // supplies texture_ref / page / uv, an unresolved resource_id emits
        // the JS page-0 placeholder quad. Item order mirrors JS: image item,
        // border-only box, inset shadows, node SVG/IMG quads.
        #[cfg(feature = "abi-v5")]
        if let Some(res) = extras.legacy_bg_image.filter(|_| !clip_text) {
            let uv = res.uv_or_default();
            let meta_flags = if res.row_id == 0 {
                s2d::IMAGE_ITEM_FLAG_PLACEHOLDER
            } else {
                0
            };
            self.emit_texture_quad_item(
                node_id,
                s2d::ROLE_CODE_BACKGROUND_IMAGE,
                screen,
                &box_radius,
                clip,
                opacity,
                matrix,
                transform_origin,
                &res,
                uv,
                meta_flags,
                0,
                0,
                0,
            );
            if border_visible {
                self.emit_border_only_box(
                    node_id,
                    style,
                    screen,
                    &box_radius,
                    clip,
                    opacity,
                    border_pattern,
                    matrix,
                    transform_origin,
                );
            }
            for shadow in shadow_layers.iter().filter(|s| s.inset) {
                self.emit_shadow_item(
                    node_id,
                    shadow,
                    shadow_aux,
                    rect,
                    screen,
                    clip,
                    &box_radius,
                    opacity,
                    matrix,
                    transform_origin,
                );
            }
            self.emit_s2d_node_quads(
                node_id,
                style,
                rect,
                screen,
                clip,
                opacity,
                matrix,
                transform_origin,
                &box_radius,
                extras.images,
                extras.img_resource,
                extras.svg_resource,
            );
            return;
        }

        if !bg_visible && !border_visible {
            #[cfg(feature = "abi-v2")]
            for shadow in shadow_layers.iter().filter(|s| s.inset) {
                self.emit_shadow_item(
                    node_id,
                    shadow,
                    shadow_aux,
                    rect,
                    screen,
                    clip,
                    &box_radius,
                    opacity,
                    matrix,
                    transform_origin,
                );
            }
            #[cfg(feature = "abi-v5")]
            self.emit_s2d_node_quads(
                node_id,
                style,
                rect,
                screen,
                clip,
                opacity,
                matrix,
                transform_origin,
                &box_radius,
                extras.images,
                extras.img_resource,
                extras.svg_resource,
            );
            return;
        }

        let mut fill = if bg_paint {
            style.bg_color
        } else {
            crate::TRANSPARENT
        };
        fill[3] = clamp01(fill[3] * opacity);
        let mut border_color = if border_visible {
            style.border_color
        } else {
            crate::TRANSPARENT
        };
        border_color[3] = clamp01(border_color[3] * opacity);
        let border_width = if border_visible {
            style.border_width
        } else {
            0.0
        };
        let role = if bg_paint {
            ROLE_CODE_BACKGROUND
        } else {
            ROLE_CODE_BORDER
        };
        self.push_box_item(
            node_id,
            screen,
            &box_radius,
            clip,
            opacity,
            fill,
            border_color,
            border_width,
            role,
            border_pattern,
            style.border_widths,
            matrix,
            transform_origin,
        );
        #[cfg(feature = "abi-v2")]
        for shadow in shadow_layers.iter().filter(|s| s.inset) {
            self.emit_shadow_item(
                node_id,
                shadow,
                shadow_aux,
                rect,
                screen,
                clip,
                &box_radius,
                opacity,
                matrix,
                transform_origin,
            );
        }
        #[cfg(feature = "abi-v5")]
        self.emit_s2d_node_quads(
            node_id,
            style,
            rect,
            screen,
            clip,
            opacity,
            matrix,
            transform_origin,
            &box_radius,
            extras.images,
            extras.img_resource,
            extras.svg_resource,
        );
    }

    fn visit_text_node(&mut self, node: &NodeRow, ctx: &WalkCtx) -> Result<(), PlanError> {
        if node.run_row == RUN_ROW_NONE {
            return Ok(());
        }
        let style = self.decode_node_style(node)?;
        // M346 KG-vis: mirror JS `visitTextNode`'s early return on a hidden
        // computed visibility (before side-ref / shadow / textExtras / clip
        // resolution and run emission). A text node sharing its hidden parent's
        // style row carries the parent's computed hidden word 87; an own
        // visible row (word 87 = 0) paints.
        if style.visibility_hidden {
            return Ok(());
        }
        if let Some(feature) = style.side_ref_feature {
            return Err(PlanError::Unsupported {
                feature,
                node: node.node_id,
            });
        }
        #[cfg(feature = "abi-v5")]
        let _ = self.resolve_images_row(node, &style)?;
        // A gradient ref on a text node's own style row is ignored: JS
        // `visitTextNode` never reads `gradRef`, and a text node sharing its
        // gradient-parent's row must still paint its glyphs. The same holds
        // for backgroundLayers (word 114) and the filter / backdropFilter
        // chains (words 112/113; JS visitTextNode never emits composite items
        // for text nodes). A shadow ref (word 109) resolves the text-shadow
        // half for glyph items; word 117 textExtras resolves the style-level
        // glyph stroke / fill fallback. Word 111 (clipShapes) resolves the
        // effective style's resolved clip geometry: JS `visitTextNode` spreads
        // `extrasItemFields(effectiveStyle)` onto every glyph item, so glyph
        // items carry the style's `resolvedClipPath` (shared-style text nodes
        // stage their parent element's row, own-style rows carry their own).
        let distinct_own = ctx.parent_style_row != Some(node.style_row as usize);
        #[cfg(feature = "abi-v2")]
        let clip_shape = self.resolve_clip_shape(node, &style)?;
        #[cfg(feature = "abi-v2")]
        let own_shadow_text: Vec<ResolvedTextShadowLayer> = if style.shadow_ref.is_some() {
            self.resolve_shadow(node, &style)?
                .map(|(_, row)| row.text_layers)
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        #[cfg(feature = "abi-v2")]
        let effective_text_shadow: Vec<ResolvedTextShadowLayer> = if own_shadow_text.is_empty() {
            ctx.inherited_text_shadow.clone()
        } else {
            own_shadow_text
        };
        #[cfg(feature = "abi-v2")]
        let text_extras = self.resolve_text_extras(node, &style)?;
        #[cfg(feature = "abi-v2")]
        let run_stroke = text_extras
            .as_ref()
            .and_then(|extras| extras.text_stroke.map(|(width, color)| Stroke { width, color }))
            .or_else(|| ctx.inherited_text_stroke.clone());
        #[cfg(feature = "abi-v2")]
        let run_fill = text_extras
            .as_ref()
            .and_then(|extras| extras.text_fill_color)
            .or(ctx.inherited_text_fill);
        #[cfg(feature = "abi-v2")]
        let run_extras = EmitRunExtras {
            text_stroke: run_stroke,
            text_fill: run_fill,
            text_shadow: &effective_text_shadow,
        };
        #[cfg(not(feature = "abi-v2"))]
        let run_extras = EmitRunExtras {
            text_stroke: None,
            text_fill: None,
            _marker: core::marker::PhantomData,
        };
        let opacity = clamp01(ctx.opacity * if distinct_own { style.opacity } else { 1.0 });
        let base_style_color = style.color;
        let input: &'a PlanInput<'a> = self.input;
        let runs = input.runs;
        let glyphs = input.glyphs;
        let run_count = runs.len() / RUN_STRIDE_U32;
        let glyph_total = glyphs.len() / GLYPH_STRIDE_U32;
        let clip_screen_opt = clip_screen(&ctx.clip_layout, &input.viewport);
        let node_id = if node.node_id >= 0 { node.node_id } else { -1 };
        let paint_ref = node.rect_flags >> 8;
        let (selection_rec, text_gradient_rec) = if paint_ref != 0 {
            parse_text_paint_record(input, paint_ref, node.node_id)?
        } else {
            (None, None)
        };
        let node_meta = RunNodeMeta {
            selection: selection_rec.as_ref(),
            text_gradient: text_gradient_rec.as_ref(),
        };
        #[cfg(feature = "abi-v2")]
        let item_start = self.items.len();
        let mut cursor = node.run_row as usize;
        let mut steps = 0usize;
        loop {
            if cursor >= run_count {
                return Err(PlanError::protocol("run-row-out-of-range"));
            }
            steps += 1;
            if steps > run_count {
                return Err(PlanError::protocol("run-chain-cycle"));
            }
            let run_base = cursor * RUN_STRIDE_U32;
            let run = &runs[run_base..run_base + RUN_STRIDE_U32];
            let glyph_start = run[4] as usize;
            let glyph_count = run[5] as usize;
            let glyph_end = glyph_start as u64 + glyph_count as u64;
            if glyph_end > glyph_total as u64 {
                return Err(PlanError::protocol("glyph-range-out-of-bounds"));
            }
            let glyphs_slice =
                &glyphs[glyph_start * GLYPH_STRIDE_U32..(glyph_end as usize) * GLYPH_STRIDE_U32];
            emit_run(
                &mut self.items,
                input,
                node.rect.or(ctx.parent_rect),
                run,
                glyphs_slice,
                opacity,
                base_style_color,
                style.font_size,
                node_id,
                &clip_screen_opt,
                &run_extras,
                &IDENTITY_MATRIX,
                #[cfg(feature = "abi-v2")]
                &mut self.text_shadows,
                #[cfg(feature = "abi-v7")]
                &mut self.s2i,
                &node_meta,
                true,
            )?;
            let next = run[RUN_NEXT_OFFSET];
            if next == RUN_ROW_NONE {
                break;
            }
            cursor = next as usize;
        }
        // JS `extrasItemFields(effectiveStyle)` includes `resolvedClipPath`,
        // which `visitTextNode` spreads onto every glyph item; descendants
        // without an own shape inherit the nearest clipped ancestor's shape at
        // pack time (tree ancestry), so the text visit stamps own-or-inherited.
        #[cfg(feature = "abi-v2")]
        stamp_clip_shape(
            &mut self.items[item_start..],
            clip_shape.as_ref(),
            ctx.inherited_clip_shape.as_ref(),
        );
        Ok(())
    }
}

/// `contentBoxRect` (M625): a border-box rect inset by the element's border
/// and padding widths; falls back to the border box when the insets would
/// invert it (or when there are no insets).
fn content_box_rect(rect: &[f64; 4], style: &DecodedStyle) -> [f64; 4] {
    let [border_top, border_right, border_bottom, border_left] = style.border_widths;
    let [pad_top, pad_right, pad_bottom, pad_left] = style.padding_widths;
    let inset_x = border_left + pad_left;
    let inset_y = border_top + pad_top;
    let w = rect[2] - inset_x - (border_right + pad_right);
    let h = rect[3] - inset_y - (border_bottom + pad_bottom);
    if w <= 0.0 || h <= 0.0 {
        return *rect;
    }
    if inset_x == 0.0 && inset_y == 0.0 {
        return *rect;
    }
    [rect[0] + inset_x, rect[1] + inset_y, w, h]
}

/// Shared run rect resolution for `emit_run` / the pseudo content glyph
/// pre-count: an explicit rect (flag bit 2) is authoritative (non-finite
/// fails closed; non-positive drops the run); glyph bounds and `fallback` are
/// used only without the flag. `None` means the run is dropped (JS
/// `normalizeTextRuns` continues).
fn resolve_run_rect(
    run: &[u32],
    glyphs_slice: &[u32],
    fallback: Option<[f64; 4]>,
) -> Result<Option<[f64; 4]>, PlanError> {
    let run_rect_raw = [
        f32_bits_to_f64(run[0]),
        f32_bits_to_f64(run[1]),
        f32_bits_to_f64(run[2]),
        f32_bits_to_f64(run[3]),
    ];
    let run_flags = run[6];
    let has_rect = (run_flags & RUN_FLAG_HAS_RECT) != 0;
    let run_rect = if has_rect {
        if !run_rect_raw.iter().all(|v| v.is_finite()) {
            return Err(PlanError::protocol("run-rect-non-finite"));
        }
        Some(run_rect_raw)
    } else if let Some(bounds) = bounds_of_glyphs(glyphs_slice) {
        Some(bounds)
    } else {
        fallback
    };
    match run_rect {
        Some(r) if r[2] > 0.0 && r[3] > 0.0 => Ok(Some(r)),
        _ => Ok(None),
    }
}

/// Count glyphs JS `normalizeGlyph` would keep in a run (finite rect with
/// positive size); feeds the pseudo content `totalGlyphs` branch choice.
fn count_paintable_glyphs(glyphs_slice: &[u32]) -> usize {
    let count = glyphs_slice.len() / GLYPH_STRIDE_U32;
    let mut paintable = 0usize;
    for g in 0..count {
        let base = g * GLYPH_STRIDE_U32;
        let rect = [
            f32_bits_to_f64(glyphs_slice[base]),
            f32_bits_to_f64(glyphs_slice[base + 1]),
            f32_bits_to_f64(glyphs_slice[base + 2]),
            f32_bits_to_f64(glyphs_slice[base + 3]),
        ];
        if rect.iter().all(|v| v.is_finite()) && rect[2] > 0.0 && rect[3] > 0.0 {
            paintable += 1;
        }
    }
    paintable
}

/// JS `truncateRunGlyphs` descriptor path (M268 S2c): cut the valid glyph
/// list at `right_edge` (layout space), appending the staged ellipsis glyph
/// descriptor. Mirrors the JS pen-advance fit rule, the already-present
/// U+2026 keep-run branch and the optional layout-pinned prefix override.
fn truncate_run_glyphs(
    entries: Vec<GlyphEntry>,
    run_rect: [f64; 4],
    desc: &EllipsisRecord,
) -> Result<(Vec<GlyphEntry>, bool), PlanError> {
    if entries.is_empty() {
        return Ok((entries, false));
    }
    const EPS: f64 = 0.01;
    let len = entries.len();
    let anchor = entries[0].rect()[0];
    let pen_origin_x = run_rect[0];
    let pen_origin_y = run_rect[1];
    let pen_right = |count: usize| -> f64 {
        if count == 0 {
            return 0.0;
        }
        if count < len {
            return entries[count].rect()[0] - anchor;
        }
        let last = entries[len - 1].rect();
        last[0] + last[2] - anchor
    };
    if desc.already_ellipsis_last {
        match desc.advance {
            None => return Ok((entries, true)),
            Some(adv) => {
                let pen_end = pen_origin_x + pen_right(len - 1) + adv;
                if pen_end <= desc.right_edge + EPS {
                    return Ok((entries, true));
                }
            }
        }
    }
    let mut overflow = false;
    for i in 0..len {
        if pen_origin_x + pen_right(i + 1) > desc.right_edge + EPS {
            overflow = true;
            break;
        }
    }
    if !overflow {
        return Ok((entries, false));
    }
    let Some(advance) = desc.advance else {
        return Err(PlanError::protocol("ellipsis-record-invalid"));
    };
    let fits_with = |count: usize| pen_origin_x + pen_right(count) + advance <= desc.right_edge + EPS;
    if !fits_with(0) {
        return Ok((Vec::new(), true));
    }
    let mut prefix_count = 0usize;
    for k in 1..=len {
        if !fits_with(k) {
            break;
        }
        prefix_count = k;
    }
    if let Some(pin) = desc.pinned_prefix {
        if pin > len {
            return Err(PlanError::protocol("ellipsis-record-invalid"));
        }
        if fits_with(pin) {
            prefix_count = pin;
        }
    }
    let ellipsis_x = anchor + pen_right(prefix_count);
    let y = if desc.has_y {
        pen_origin_y + desc.y_rel
    } else {
        entries[0].rect()[1]
    };
    let appended = EllipsisGlyph {
        rect: [ellipsis_x, y, desc.w, desc.h],
        uvs: desc.uvs,
        texture_ref: desc.texture_ref,
        color: desc.color,
        fill: desc.fill,
        stroke: desc.stroke.clone(),
    };
    let mut out: Vec<GlyphEntry> = entries[..prefix_count].to_vec();
    out.push(GlyphEntry::Ellipsis(appended));
    Ok((out, true))
}

/// JS `textDecorationBars` (M268 S2c): layout-space bars
/// `{ rect: [x, y, w, thickness], line, style }` for one run's painted glyph
/// rects. Blink paints nothing; auto thickness is `max(1, 5% font size)`;
/// the baseline sits at 80% of the glyph line height.
fn decoration_bars(
    record: &DecorationRecord,
    glyphs: &[[f64; 4]],
    font_size: f64,
) -> Vec<([f64; 4], u32, u32)> {
    let mut bars: Vec<([f64; 4], u32, u32)> = Vec::new();
    if record.lines == 0 || glyphs.is_empty() {
        return bars;
    }
    let size_px = if font_size.is_finite() && font_size > 0.0 {
        font_size
    } else {
        16.0
    };
    let thickness = match record.thickness {
        Some(t) if t.is_finite() && t > 0.0 => t,
        _ => (size_px * 0.05).max(1.0),
    };
    if !(thickness > 0.0) || !thickness.is_finite() {
        return bars;
    }
    let style = if record.style <= DECO_STYLE_WAVY {
        record.style
    } else {
        DECO_STYLE_SOLID
    };
    let offset = record.offset.filter(|v| v.is_finite());
    let line_defs: [(u32, u32); 3] = [
        (1, DECO_LINE_UNDERLINE),
        (2, DECO_LINE_OVERLINE),
        (4, DECO_LINE_LINE_THROUGH),
    ];
    for (line_bit, line_code) in line_defs {
        if record.lines & line_bit == 0 {
            continue;
        }
        let mut tops: Vec<f64> = Vec::with_capacity(glyphs.len());
        for g in glyphs {
            let line_height = g[3];
            let ascent = line_height * 0.8;
            let top = match line_code {
                DECO_LINE_UNDERLINE => {
                    g[1] + ascent + offset.unwrap_or(size_px * 0.1)
                }
                DECO_LINE_OVERLINE => {
                    (g[1] + ((line_height - size_px) / 2.0).max(0.0) - offset.unwrap_or(0.0))
                        .max(g[1])
                }
                _ => (g[1] + ascent - size_px * 0.5 + offset.unwrap_or(0.0)).max(g[1]),
            };
            tops.push(top);
        }
        if style == DECO_STYLE_DOTTED {
            for (i, g) in glyphs.iter().enumerate() {
                let mut x = g[0];
                while x < g[0] + g[2] - 1e-9 {
                    let w = thickness.min(g[0] + g[2] - x);
                    bars.push(([x, tops[i], w, thickness], line_code, style));
                    x += thickness * 2.0;
                }
            }
            continue;
        }
        let mut segments: Vec<(f64, f64, f64, f64)> = Vec::new();
        for (i, g) in glyphs.iter().enumerate() {
            let top = tops[i];
            if let Some(seg) = segments.last_mut() {
                if (seg.2 - top).abs() <= 0.01 && (seg.3 - g[3]).abs() <= 0.01 {
                    seg.1 = seg.1.max(g[0] + g[2]);
                    continue;
                }
            }
            segments.push((g[0], g[0] + g[2], top, g[3]));
        }
        for seg in segments {
            let width = seg.1 - seg.0;
            if !(width > 0.0) {
                continue;
            }
            match style {
                DECO_STYLE_DASHED => {
                    let dash = (thickness * 2.0).max(size_px * 0.35);
                    let mut x = seg.0;
                    while x < seg.1 - 1e-9 {
                        bars.push((
                            [x, seg.2, dash.min(seg.1 - x), thickness],
                            line_code,
                            style,
                        ));
                        x += dash * 2.0;
                    }
                }
                DECO_STYLE_DOUBLE => {
                    bars.push(([seg.0, seg.2, width, thickness], line_code, style));
                    bars.push((
                        [seg.0, seg.2 + thickness * 2.0, width, thickness],
                        line_code,
                        style,
                    ));
                }
                DECO_STYLE_WAVY => {
                    let wavelength = size_px.max(thickness);
                    let half = wavelength / 2.0;
                    let mut x = seg.0;
                    let mut seg_index = 0usize;
                    while x < seg.1 - 1e-9 {
                        let row_y = if seg_index % 2 == 0 {
                            seg.2
                        } else {
                            seg.2 + thickness
                        };
                        bars.push(([x, row_y, half.min(seg.1 - x), thickness], line_code, style));
                        x += half;
                        seg_index += 1;
                    }
                }
                _ => {
                    bars.push(([seg.0, seg.2, width, thickness], line_code, style));
                }
            }
        }
    }
    bars
}

/// Emit glyph items for one run row (mirrors one iteration of the JS
/// `visitTextNode` / `emitPseudoContent` runs loop). Run rect resolution
/// follows JS `normalizeTextRuns`: an explicit rect (flag bit 2) is
/// authoritative and a non-positive explicit rect drops the run; glyph bounds
/// and the supplied fallback rect are fallbacks only when no explicit rect was
/// supplied. `matrix` is the item matrix (`IDENTITY_MATRIX` for text nodes,
/// the pseudo local matrix for pseudo content).
///
/// M268 S2c: text nodes resolve their per-run decoration (run word 13) and
/// ellipsis (run word 14) descriptors plus the node-level selection / text
/// gradient descriptors threaded through `node_meta`; selection highlight BOX
/// items (role 10) emit before the run's glyphs and decoration BOX items
/// (role 9) after the painted glyphs. Pseudo content passes `allow_run_meta =
/// false` (run words 13..15 must be zero).
#[allow(clippy::too_many_arguments)]
fn emit_run(
    items: &mut Vec<Item>,
    input: &PlanInput<'_>,
    fallback_rect: Option<[f64; 4]>,
    run: &[u32],
    glyphs_slice: &[u32],
    opacity: f64,
    base_style_color: [f64; 4],
    base_style_font_size: f64,
    node_id: i32,
    clip_screen_opt: &Option<[f64; 4]>,
    extras: &EmitRunExtras<'_>,
    matrix: &Matrix6,
    #[cfg(feature = "abi-v2")] text_shadow_rows: &mut Vec<f32>,
    #[cfg(feature = "abi-v7")] s2i: &mut S2iSideData,
    node_meta: &RunNodeMeta<'_>,
    allow_run_meta: bool,
) -> Result<(), PlanError> {
    let deco_ref = run[13];
    let ellipsis_ref = run[14];
    let reserved15 = run[15];
    if !allow_run_meta {
        if deco_ref != 0 || ellipsis_ref != 0 || reserved15 != 0 {
            return Err(PlanError::protocol("pseudo-run-meta-invalid"));
        }
    } else if reserved15 != 0 {
        return Err(PlanError::protocol("run-meta-reserved-nonzero"));
    }
    let decoration = if allow_run_meta && deco_ref != 0 {
        Some(parse_decoration_record(input, deco_ref)?)
    } else {
        None
    };
    let ellipsis = if allow_run_meta && ellipsis_ref != 0 {
        Some(parse_ellipsis_record(input, ellipsis_ref)?)
    } else {
        None
    };

    let run_flags = run[6];
    let Some(run_rect) = resolve_run_rect(run, glyphs_slice, fallback_rect)? else {
        return Ok(());
    };
    if ellipsis.is_some() && (run_flags & RUN_FLAG_HAS_RECT) == 0 {
        return Err(PlanError::protocol("ellipsis-run-rect-missing"));
    }
    let run_screen = to_screen_rect(&run_rect, &input.viewport);
    if !rect_intersects_clip(&run_screen, clip_screen_opt) {
        return Ok(());
    }

    let run_color = [
        f32_bits_to_f64(run[7]),
        f32_bits_to_f64(run[8]),
        f32_bits_to_f64(run[9]),
        f32_bits_to_f64(run[10]),
    ];
    let base_color =
        if (run_flags & RUN_FLAG_HAS_COLOR) != 0 && run_color.iter().all(|v| v.is_finite()) {
            clamp_color4(run_color)
        } else {
            base_style_color
        };
    let run_texture = if (run_flags & RUN_FLAG_HAS_TEXTURE) != 0 {
        Some(f32_bits_to_f64(run[11]))
    } else {
        None
    };

    let valid_rect = |r: &[f64; 4]| r.iter().all(|v| v.is_finite()) && r[2] > 0.0 && r[3] > 0.0;
    let glyph_count = glyphs_slice.len() / GLYPH_STRIDE_U32;
    let mut entries: Vec<GlyphEntry> = Vec::with_capacity(glyph_count + 1);
    for g in 0..glyph_count {
        let gbase = g * GLYPH_STRIDE_U32;
        let grow = &glyphs_slice[gbase..gbase + GLYPH_STRIDE_U32];
        let glyph_rect = [
            f32_bits_to_f64(grow[0]),
            f32_bits_to_f64(grow[1]),
            f32_bits_to_f64(grow[2]),
            f32_bits_to_f64(grow[3]),
        ];
        if !valid_rect(&glyph_rect) {
            continue;
        }
        entries.push(GlyphEntry::Row {
            offset: gbase,
            rect: glyph_rect,
        });
    }
    let mut truncated = false;
    if let Some(desc) = ellipsis.as_ref() {
        if !entries.is_empty() {
            let (surviving, cut) = truncate_run_glyphs(entries, run_rect, desc)?;
            entries = surviving;
            truncated = cut;
        }
    }
    if entries.is_empty() {
        return Ok(());
    }

    // M871 selection: flags resolve over the surviving (post-truncation) glyph
    // list; consecutive selected glyphs on the same baseline merge into one
    // highlight segment emitted before the run's glyphs.
    let (selection_bg, selection_fg) = match node_meta.selection {
        Some(rec) => {
            if rec.background.is_none() && rec.foreground.is_none() {
                (None, None)
            } else {
                (
                    Some(rec.background.unwrap_or(DEFAULT_SELECTION_BG)),
                    rec.foreground,
                )
            }
        }
        None => (Some(DEFAULT_SELECTION_BG), None),
    };
    let mut sel_segments: Vec<(f64, f64, f64, f64, usize)> = Vec::new();
    let mut any_selected = false;
    for (i, entry) in entries.iter().enumerate() {
        let selected = match entry {
            GlyphEntry::Row { offset, .. } => (glyphs_slice[*offset + 12] & 4) != 0,
            GlyphEntry::Ellipsis(_) => false,
        };
        if !selected {
            continue;
        }
        any_selected = true;
        let r = entry.rect();
        if let Some(last) = sel_segments.last_mut() {
            if last.4 + 1 == i
                && (last.2 - r[1]).abs() <= 0.01
                && (last.3 - r[3]).abs() <= 0.01
            {
                last.0 = last.0.min(r[0]);
                last.1 = last.1.max(r[0] + r[2]);
                last.4 = i;
                continue;
            }
        }
        sel_segments.push((r[0], r[0] + r[2], r[1], r[3], i));
    }
    if any_selected {
        if let Some(bg) = selection_bg {
            let mut bg_color = [
                clamp01(bg[0]),
                clamp01(bg[1]),
                clamp01(bg[2]),
                clamp01(bg[3]),
            ];
            bg_color[3] = clamp01(bg_color[3] * opacity);
            if bg_color[3] > 0.0 {
                for (x0, x1, y, h, _) in &sel_segments {
                    let screen = to_screen_rect(&[*x0, *y, x1 - x0, *h], &input.viewport);
                    if !rect_intersects_clip(&screen, clip_screen_opt) {
                        continue;
                    }
                    items.push(Item {
                        kind: KIND_BOX,
                        role: ROLE_CODE_SELECTION,
                        node_id,
                        rect: screen,
                        matrix: *matrix,
                        transform_origin: None,
                        radius: [0.0; 4],
                        radius_y: None,
                        color: bg_color,
                        border_color: crate::TRANSPARENT,
                        border_width: 0.0,
                        clip_rect: *clip_screen_opt,
                        texture_ref: None,
                        tex_or_atlas_page: 0.0,
                        glyph_uvs: None,
                        uv_rect: None,
                        aux_handle: -1.0,
                        flags: 0,
                        opacity,
                        extra: [0.0; 4],
                        border_widths: None,
                        a_extra: None,
                        border_style: None,
                        text_stroke: None,
                        #[cfg(feature = "abi-v2")]
                        clip_shape: None,
                        pseudo: 0,
                        placeholder: false,
                        text_meta: TEXT_META_SELECTION,
                    });
                }
            }
        }
    }

    let text_gradient_model: Option<NormalizedGradient> = node_meta.text_gradient.map(|tg| {
        NormalizedGradient {
            kind: if tg.radial {
                GradientKind::Radial
            } else {
                GradientKind::Linear
            },
            stops: tg.stops.clone(),
            angle: tg.angle,
            descriptor: None,
            radius: tg.radius,
            rx: tg.rx,
            ry: tg.ry,
            center_x: tg.center_x,
            center_y: tg.center_y,
            repeating: tg.repeating,
        }
    });

    let mut painted_layout: Vec<[f64; 4]> = Vec::new();
    for entry in &entries {
        let layout_rect = entry.rect();
        let glyph_screen = to_screen_rect(&layout_rect, &input.viewport);
        if !rect_intersects_clip(&glyph_screen, clip_screen_opt) {
            continue;
        }
        let (uvs, texture_ref, color_opt, fill_opt, stroke_opt, stroke_no_fallback, selected) =
            match entry {
                GlyphEntry::Row { offset, .. } => {
                    let grow = &glyphs_slice[*offset..*offset + GLYPH_STRIDE_U32];
                    let glyph_flags = grow[12];
                    let glyph_color_raw = [
                        f32_bits_to_f64(grow[8]),
                        f32_bits_to_f64(grow[9]),
                        f32_bits_to_f64(grow[10]),
                        f32_bits_to_f64(grow[11]),
                    ];
                    let color_opt = if (glyph_flags & GLYPH_FLAG_HAS_COLOR) != 0
                        && glyph_color_raw.iter().all(|v| v.is_finite())
                    {
                        Some(clamp_color4(glyph_color_raw))
                    } else {
                        None
                    };
                    let texture_ref = if (glyph_flags & GLYPH_FLAG_HAS_TEXTURE) != 0 {
                        f32_bits_to_f64(grow[13])
                    } else if let Some(t) = run_texture {
                        t
                    } else {
                        0.0
                    };
                    let uvs_raw = [
                        f32_bits_to_f64(grow[4]),
                        f32_bits_to_f64(grow[5]),
                        f32_bits_to_f64(grow[6]),
                        f32_bits_to_f64(grow[7]),
                    ];
                    let uvs = if uvs_raw.iter().all(|v| v.is_finite()) {
                        uvs_raw
                    } else {
                        DEFAULT_UV
                    };
                    let stroke_width = f32_bits_to_f64(grow[14]);
                    let stroke_color_raw = [
                        f32_bits_to_f64(grow[15]),
                        f32_bits_to_f64(grow[16]),
                        f32_bits_to_f64(grow[17]),
                        f32_bits_to_f64(grow[18]),
                    ];
                    let glyph_stroke = if stroke_width.is_finite()
                        && stroke_width > 0.0
                        && stroke_color_raw.iter().all(|v| v.is_finite())
                    {
                        let mut sc = [
                            clamp01(stroke_color_raw[0]),
                            clamp01(stroke_color_raw[1]),
                            clamp01(stroke_color_raw[2]),
                            clamp01(stroke_color_raw[3]),
                        ];
                        sc[3] = clamp01(sc[3] * opacity);
                        if sc[3] > 0.0 {
                            Some(Stroke {
                                width: stroke_width,
                                color: sc,
                            })
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    (
                        uvs,
                        texture_ref,
                        color_opt,
                        None,
                        glyph_stroke,
                        false,
                        (glyph_flags & 4) != 0,
                    )
                }
                GlyphEntry::Ellipsis(g) => {
                    let stroke_scaled = g.stroke.as_ref().map(|s| {
                        let mut sc = [
                            clamp01(s.color[0]),
                            clamp01(s.color[1]),
                            clamp01(s.color[2]),
                            clamp01(s.color[3]),
                        ];
                        sc[3] = clamp01(sc[3] * opacity);
                        Stroke {
                            width: s.width,
                            color: sc,
                        }
                    });
                    let (stroke_opt, no_fallback) = match stroke_scaled {
                        Some(s) if s.color[3] > 0.0 => (Some(s), true),
                        Some(_) => (None, true),
                        None => (None, false),
                    };
                    (
                        g.uvs,
                        g.texture_ref,
                        g.color,
                        g.fill,
                        stroke_opt,
                        no_fallback,
                        false,
                    )
                }
            };

        let fill = fill_opt.or(extras.text_fill);
        let gradient_fill = fill.is_none() && text_gradient_model.is_some();
        let grad_color = if gradient_fill {
            let model = text_gradient_model.as_ref().unwrap();
            let tg = node_meta.text_gradient.unwrap();
            Some(gradient_color_at_frame_position(
                model,
                None,
                &tg.frame,
                layout_rect[0] + layout_rect[2] / 2.0,
                layout_rect[1] + layout_rect[3] / 2.0,
            ))
        } else {
            None
        };
        let base = if let Some(f) = fill {
            [clamp01(f[0]), clamp01(f[1]), clamp01(f[2]), clamp01(f[3])]
        } else if let Some(gc) = grad_color {
            [clamp01(gc[0]), clamp01(gc[1]), clamp01(gc[2]), clamp01(gc[3])]
        } else if let Some(c) = color_opt {
            c
        } else {
            base_color
        };
        let mut color = base;
        if selected {
            if let Some(fg) = selection_fg {
                if fill.is_none() {
                    color = [
                        clamp01(fg[0]),
                        clamp01(fg[1]),
                        clamp01(fg[2]),
                        clamp01(fg[3]),
                    ];
                }
            }
        }
        color[3] = clamp01(color[3] * opacity);

        let tex_page = exact_int(texture_ref, 0.0).max(0.0);
        let text_stroke = match stroke_opt {
            Some(stroke) => Some(stroke),
            None if stroke_no_fallback => None,
            None => match extras.text_stroke.as_ref() {
                Some(stroke)
                    if stroke.width.is_finite()
                        && stroke.width > 0.0
                        && stroke.color.iter().all(|v| v.is_finite()) =>
                {
                    let mut sc = clamp_color4(stroke.color);
                    sc[3] = clamp01(sc[3] * opacity);
                    if sc[3] > 0.0 {
                        Some(Stroke {
                            width: stroke.width,
                            color: sc,
                        })
                    } else {
                        None
                    }
                }
                _ => None,
            },
        };
        let mut text_meta = 0u32;
        if selected {
            text_meta |= TEXT_META_SELECTED;
        }
        if truncated {
            text_meta |= TEXT_META_ELLIPSIS;
        }
        if gradient_fill {
            text_meta |= TEXT_META_TEXT_GRADIENT;
        }

        items.push(Item {
            kind: KIND_GLYPH,
            role: ROLE_CODE_GLYPH,
            node_id,
            rect: glyph_screen,
            // JS `visitTextNode` emits glyph items with IDENTITY_MATRIX and
            // `emitItem` never attaches a transformOrigin token to GLYPH kind;
            // pseudo content passes the pseudo local matrix here instead.
            matrix: *matrix,
            transform_origin: None,
            radius: [0.0; 4],
            radius_y: None,
            color,
            border_color: crate::TRANSPARENT,
            border_width: 0.0,
            clip_rect: *clip_screen_opt,
            texture_ref: Some(texture_ref),
            tex_or_atlas_page: tex_page,
            glyph_uvs: Some(uvs),
            uv_rect: None,
            aux_handle: -1.0,
            flags: 0,
            opacity,
            extra: [0.0; 4],
            border_widths: None,
            a_extra: None,
            border_style: None,
            text_stroke,
            #[cfg(feature = "abi-v2")]
            clip_shape: None,
            pseudo: 0,
            placeholder: false,
            text_meta,
        });
        #[cfg(feature = "abi-v7")]
        {
            let item_index = items.len() - 1;
            if !extras.text_shadow.is_empty() {
                let mut layers: Vec<S2iHaloLayer> = Vec::new();
                for layer in extras.text_shadow {
                    let alpha = clamp01(layer.color[3] * opacity);
                    if alpha > 0.0 {
                        layers.push(S2iHaloLayer {
                            x: layer.x,
                            y: layer.y,
                            blur: layer.blur,
                            color: [layer.color[0], layer.color[1], layer.color[2], alpha],
                        });
                    }
                }
                if !layers.is_empty() {
                    s2i.halo.push((item_index, layers));
                }
            }
            if gradient_fill {
                if let Some(model) = text_gradient_model.as_ref() {
                    s2i.glyph_gradients.push((
                        item_index,
                        S2iGlyphGradient {
                            radial: matches!(model.kind, crate::gradient::GradientKind::Radial),
                            repeating: model.repeating,
                            angle: model.angle,
                            radius: model.radius,
                            rx: model.rx,
                            ry: model.ry,
                            center_x: model.center_x,
                            center_y: model.center_y,
                            stops: model.stops.clone(),
                        },
                    ));
                }
            }
        }
        painted_layout.push(layout_rect);
        #[cfg(feature = "abi-v2")]
        if !extras.text_shadow.is_empty() {
            let item_index = (items.len() - 1) as f64;
            for layer in extras.text_shadow {
                let alpha = clamp01(layer.color[3] * opacity);
                if alpha > 0.0 {
                    for value in [
                        item_index,
                        layer.x,
                        layer.y,
                        layer.blur,
                        layer.color[0],
                        layer.color[1],
                        layer.color[2],
                        alpha,
                    ] {
                        text_shadow_rows.push(out_f32(value));
                    }
                }
            }
        }
    }

    if let Some(deco) = decoration.as_ref() {
        if !painted_layout.is_empty() {
            let base = match deco.color {
                Some(c) => [clamp01(c[0]), clamp01(c[1]), clamp01(c[2]), clamp01(c[3])],
                None => base_style_color,
            };
            let mut base_color = base;
            base_color[3] = clamp01(base_color[3] * opacity);
            if base_color[3] > 0.0 {
                for (bar_rect, line_code, style_code) in
                    decoration_bars(deco, &painted_layout, base_style_font_size)
                {
                    let mut screen = to_screen_rect(&bar_rect, &input.viewport);
                    if !rect_intersects_clip(&screen, clip_screen_opt) {
                        continue;
                    }
                    if let Some(clip) = clip_screen_opt {
                        if clip[2] > 0.0 && clip[3] > 0.0 {
                            let left = screen[0].max(clip[0]);
                            let right = (screen[0] + screen[2]).min(clip[0] + clip[2]);
                            let top = screen[1].max(clip[1]);
                            let bottom = (screen[1] + screen[3]).min(clip[1] + clip[3]);
                            if !(right > left && bottom > top) {
                                continue;
                            }
                            screen = [left, top, right - left, bottom - top];
                        }
                    }
                    items.push(Item {
                        kind: KIND_BOX,
                        role: ROLE_CODE_TEXT_DECORATION,
                        node_id,
                        rect: screen,
                        matrix: *matrix,
                        transform_origin: None,
                        radius: [0.0; 4],
                        radius_y: None,
                        color: base_color,
                        border_color: crate::TRANSPARENT,
                        border_width: 0.0,
                        clip_rect: *clip_screen_opt,
                        texture_ref: None,
                        tex_or_atlas_page: 0.0,
                        glyph_uvs: None,
                        uv_rect: None,
                        aux_handle: -1.0,
                        flags: 0,
                        opacity,
                        extra: [0.0; 4],
                        border_widths: None,
                        a_extra: None,
                        border_style: None,
                        text_stroke: None,
                        #[cfg(feature = "abi-v2")]
                        clip_shape: None,
                        pseudo: 0,
                        placeholder: false,
                        text_meta: TEXT_META_DECORATION
                            | (line_code << TEXT_META_DECO_LINE_SHIFT)
                            | (style_code << TEXT_META_DECO_STYLE_SHIFT),
                    });
                }
            }
        }
    }
    Ok(())
}

fn bounds_of_glyphs(glyphs: &[u32]) -> Option<[f64; 4]> {
    let count = glyphs.len() / GLYPH_STRIDE_U32;
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut any = false;
    for i in 0..count {
        let base = i * GLYPH_STRIDE_U32;
        let x = f32_bits_to_f64(glyphs[base]);
        let y = f32_bits_to_f64(glyphs[base + 1]);
        let w = f32_bits_to_f64(glyphs[base + 2]);
        let h = f32_bits_to_f64(glyphs[base + 3]);
        if !(x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite())
            || w <= 0.0
            || h <= 0.0
        {
            continue;
        }
        any = true;
        if x < min_x {
            min_x = x;
        }
        if y < min_y {
            min_y = y;
        }
        if x + w > max_x {
            max_x = x + w;
        }
        if y + h > max_y {
            max_y = y + h;
        }
    }
    if !any || !(max_x > min_x && max_y > min_y) {
        return None;
    }
    Some([min_x, min_y, max_x - min_x, max_y - min_y])
}

/// Build plan items plus the gradient table for the input slice. Pure
/// function; no hidden state.
#[cfg(not(feature = "abi-v2"))]
pub fn build_plan(input: &PlanInput<'_>) -> Result<PlanOutput, PlanError> {
    build_plan_inner(input, SideCtx::none())
}

/// Build plan items plus the gradient table for the input slice. Pure
/// function; no hidden state. Under feature `abi-v2` the UST1 side-table
/// consumption path is `build_plan_with_side`; this entry point is the
/// side-table-free v1 behavior.
#[cfg(feature = "abi-v2")]
pub fn build_plan(input: &PlanInput<'_>) -> Result<PlanOutput, PlanError> {
    build_plan_with_side(input, None)
}

/// Build plan items with an optional decoded UST1 side-table view (feature
/// `abi-v2`): resolves gradient/transform/clipShapes refs from UST1 where the
/// view selects it, interns item clip shapes into the `ClipShapeTableBuilder`
/// payload and stamps the clip slot / `CLIP_PATH` flag on the owning items.
/// Under feature `abi-v4` the same entry point uses the v4 filter/group
/// semantics with no blend rows staged; use [`build_plan_v4`] to stage
/// per-node blend codes.
#[cfg(feature = "abi-v2")]
pub fn build_plan_with_side<'a>(
    input: &'a PlanInput<'a>,
    side: Option<&'a SideTableView<'a>>,
) -> Result<PlanOutput, PlanError> {
    #[cfg(feature = "abi-v4")]
    {
        build_plan_inner(input, SideCtx::with_v4(side, None))
    }
    #[cfg(not(feature = "abi-v4"))]
    {
        build_plan_inner(input, SideCtx::new(side))
    }
}

/// Build plan items under feature `abi-v4` with optional per-node-row
/// `[blendCode, isolationCode]` blend rows (`V4Input`). A `None` `v4` behaves
/// like [`build_plan_with_side`] (no blend rows: all `normal` / `auto`).
#[cfg(feature = "abi-v4")]
pub fn build_plan_v4<'a>(
    input: &'a PlanInput<'a>,
    side: Option<&'a SideTableView<'a>>,
    v4: Option<&'a V4Input<'a>>,
) -> Result<PlanOutput, PlanError> {
    build_plan_inner(input, SideCtx::with_v4(side, v4))
}

/// Build plan items under feature `abi-v5` with the S2d resource input
/// (`V5Input`). A `None` `v5` behaves like [`build_plan_v4`] (no staged
/// resource rows: node-bound IMG/SVG bindings resolve nothing and style-word
/// 119 legacy background images emit the page-0 placeholder).
#[cfg(feature = "abi-v5")]
pub fn build_plan_v5<'a>(
    input: &'a PlanInput<'a>,
    side: Option<&'a SideTableView<'a>>,
    v4: Option<&'a V4Input<'a>>,
    v5: Option<&'a V5Input<'a>>,
) -> Result<PlanOutput, PlanError> {
    build_plan_inner(input, SideCtx::with_v5(side, v4, v5))
}

/// Build plan items under feature `abi-v6` with the S2f gradient context
/// (`V6Input`: session root font size and repeating-gradient tile budget) on
/// top of the `abi-v5` S2d resource input. A `None` `v6` uses the JS defaults
/// (`rootFontSize = 16`, `maxGradientRepeatTiles = 512`).
#[cfg(all(feature = "abi-v6", not(feature = "abi-v8")))]
pub fn build_plan_v6<'a>(
    input: &'a PlanInput<'a>,
    side: Option<&'a SideTableView<'a>>,
    v4: Option<&'a V4Input<'a>>,
    v5: Option<&'a V5Input<'a>>,
    v6: Option<&'a V6Input>,
) -> Result<PlanOutput, PlanError> {
    build_plan_inner(input, SideCtx::with_v6(side, v4, v5, v6))
}

/// Build plan items under feature `abi-v8` (GEOM-1 clip-path resolution
/// slice) with the per-node clip reference box / insets input (`V8Input`) on
/// top of the `abi-v6` gradient context and `abi-v5` S2d resource input. A
/// `None` `v8` (or an empty row table) keeps every clip row's stored `refBox`.
#[cfg(feature = "abi-v8")]
pub fn build_plan_v8<'a>(
    input: &'a PlanInput<'a>,
    side: Option<&'a SideTableView<'a>>,
    v4: Option<&'a V4Input<'a>>,
    v5: Option<&'a V5Input<'a>>,
    v6: Option<&'a V6Input>,
    v8: Option<&'a V8Input<'a>>,
) -> Result<PlanOutput, PlanError> {
    build_plan_inner(input, SideCtx::with_v8(side, v4, v5, v6, v8))
}

fn build_plan_inner<'a>(
    input: &'a PlanInput<'a>,
    side: SideCtx<'a>,
) -> Result<PlanOutput, PlanError> {
    if input.nodes.len() % NODE_STRIDE_U32 != 0
        || input.runs.len() % RUN_STRIDE_U32 != 0
        || input.glyphs.len() % GLYPH_STRIDE_U32 != 0
        || input.styles.len() % STYLE_STRIDE_U32 != 0
        || input.gradients.len() % GRADIENT_STRIDE_U32 != 0
        || input.gradient_stops.len() % GRADIENT_STOP_STRIDE_U32 != 0
        || input.transforms.len() % TRANSFORM_STRIDE_U32 != 0
    {
        return Err(PlanError::protocol("table-length-not-aligned"));
    }
    let node_count = input.nodes.len() / NODE_STRIDE_U32;
    let style_count = input.styles.len() / STYLE_STRIDE_U32;
    // Every staged glyph row validates its flag bits (bits 0..2 known, bits
    // 3..31 must be zero) even when the row is dropped (invalid rect / clipped
    // / truncated) so hostile table words never pass silently.
    for g in 0..(input.glyphs.len() / GLYPH_STRIDE_U32) {
        if input.glyphs[g * GLYPH_STRIDE_U32 + 12] & !0x7 != 0 {
            return Err(PlanError::protocol("glyph-flags-invalid"));
        }
    }
    #[cfg(feature = "abi-v4")]
    let blend_rows: &'a [u32] = match side.v4 {
        Some(v4) => v4.blend_rows,
        None => &[],
    };
    #[cfg(feature = "abi-v4")]
    if !blend_rows.is_empty() {
        if blend_rows.len() != node_count * crate::BLEND_STRIDE_U32 {
            return Err(PlanError::protocol("blend-row-count-invalid"));
        }
        for pair in blend_rows.chunks_exact(crate::BLEND_STRIDE_U32) {
            if pair[0] > crate::BLEND_CODE_MAX || pair[1] > crate::ISOLATION_CODE_ISOLATE {
                return Err(PlanError::protocol("blend-row-invalid"));
            }
        }
    }
    #[cfg(feature = "abi-v8")]
    if let Some(v8) = side.v8 {
        crate::side_tables::validate_clip_refbox_rows(v8.clip_refbox_rows, node_count)
            .map_err(PlanError::protocol)?;
    }
    #[cfg(feature = "abi-v5")]
    let resource_table: Option<s2d::ResourceTable> = match side.v5 {
        Some(v5) => match s2d::parse_resources(v5.resources) {
            Ok(table) => Some(table),
            Err(code) => return Err(PlanError::protocol(code)),
        },
        None => None,
    };
    #[cfg(feature = "abi-v5")]
    if let Some(table) = &resource_table {
        for row in &table.rows {
            if row.resource_id != 0 {
                let string_count = side
                    .view
                    .map(|view| view.ust1.document.strings.len())
                    .unwrap_or(0);
                if row.resource_id as usize > string_count {
                    return Err(PlanError::protocol(s2d::ERR_RESOURCE_STRING_REF));
                }
            }
        }
    }
    if node_count == 0 {
        return Ok(PlanOutput {
            items: Vec::new(),
            grad_table: None,
            #[cfg(feature = "abi-v2")]
            clip_table: None,
            #[cfg(feature = "abi-v2")]
            draw_items: Vec::new(),
            #[cfg(feature = "abi-v2")]
            text_shadows: Vec::new(),
            #[cfg(feature = "abi-v4")]
            groups: Vec::new(),
            #[cfg(feature = "abi-v4")]
            filter_states: Vec::new(),
            #[cfg(feature = "abi-v4")]
            filter_steps: Vec::new(),
            #[cfg(feature = "abi-v4")]
            filter_functions: Vec::new(),
            #[cfg(feature = "abi-v9")]
            filter_matrices: Vec::new(),
            #[cfg(feature = "abi-v11")]
            filter_step_matrices: Vec::new(),
            #[cfg(feature = "abi-v5")]
            image_items: Vec::new(),
            #[cfg(feature = "abi-v6")]
            bg_layer_info: Vec::new(),
            #[cfg(feature = "abi-v10")]
            bg_geometry: Vec::new(),
            #[cfg(feature = "abi-v12")]
            bg_conic: Vec::new(),
            #[cfg(feature = "abi-v7")]
            s2i: S2iSideData::default(),
        });
    }
    // Pass 1: per-row structural validation (node kind, ranges, pseudo flag
    // encoding). Pseudo nodes carry no children CSR range; with the extra clip
    // flag their child words address 4 f32-bit clip words in the children
    // array instead.
    for i in 0..node_count {
        let row = read_node_row(input, i)?;
        if i == 0 {
            if row.parent != -1 {
                return Err(PlanError::protocol("root-parent-must-be-minus-one"));
            }
        } else if row.parent < -1 || row.parent as usize >= node_count {
            return Err(PlanError::protocol("parent-index-out-of-range"));
        }
        if row.style_row as usize >= style_count {
            return Err(PlanError::protocol("style-row-out-of-range"));
        }
        if row.kind > NODE_KIND_PSEUDO {
            return Err(PlanError::protocol("unknown-node-kind"));
        }
        if row.run_row != RUN_ROW_NONE
            && row.run_row as usize >= (input.runs.len() / RUN_STRIDE_U32)
        {
            return Err(PlanError::protocol("run-row-out-of-range"));
        }
        if row.kind == NODE_KIND_PSEUDO {
            let flags = row.rect_flags;
            if flags & !PSEUDO_FLAGS_KNOWN != 0 {
                return Err(PlanError::protocol("pseudo-flags-invalid"));
            }
            let code = pseudo_code_of(flags);
            if code != PSEUDO_CODE_BEFORE && code != PSEUDO_CODE_AFTER {
                return Err(PlanError::protocol("pseudo-code-invalid"));
            }
            if flags & PSEUDO_FLAG_EXTRA_CLIP != 0 {
                if row.child_count != 4 {
                    return Err(PlanError::protocol("pseudo-clip-out-of-bounds"));
                }
            } else if row.child_start != 0 || row.child_count != 0 {
                return Err(PlanError::protocol("pseudo-node-has-children"));
            }
            continue;
        }
        if row.kind == NODE_KIND_TEXT {
            if row.rect_flags & 0xFE != 0 {
                return Err(PlanError::protocol("text-node-flags-invalid"));
            }
            let paint_ref = row.rect_flags >> 8;
            if paint_ref != 0 && paint_ref as usize > style_count {
                return Err(PlanError::protocol("text-meta-ref-out-of-range"));
            }
        }
        let start = row.child_start as u64;
        let end = start + row.child_count as u64;
        if end > input.children.len() as u64 {
            return Err(PlanError::protocol("children-range-out-of-bounds"));
        }
        let start = start as usize;
        let end = end as usize;
        for &child in &input.children[start..end] {
            if child as usize >= node_count {
                return Err(PlanError::protocol("child-index-out-of-range"));
            }
        }
    }
    // Pass 2: pseudo origin constraints. A pseudo node's parent is its origin
    // element; the origin must be an element with the same node id and list
    // the pseudo in its children CSR (paint order is carried by that list).
    for i in 0..node_count {
        let row = read_node_row(input, i)?;
        if row.kind != NODE_KIND_PSEUDO {
            continue;
        }
        if row.parent < 0 {
            return Err(PlanError::protocol("pseudo-origin-invalid"));
        }
        let parent = read_node_row(input, row.parent as usize)?;
        if parent.kind != NODE_KIND_ELEMENT {
            return Err(PlanError::protocol("pseudo-origin-invalid"));
        }
        if row.node_id != parent.node_id {
            return Err(PlanError::protocol("pseudo-origin-node-id-mismatch"));
        }
        let start = parent.child_start as u64;
        let end = start + parent.child_count as u64;
        let listed = (start..end).any(|k| input.children[k as usize] as usize == i);
        if !listed {
            return Err(PlanError::protocol("pseudo-not-in-origin-children"));
        }
    }

    let viewport = input.viewport;
    if !(viewport.width.is_finite()
        && viewport.height.is_finite()
        && viewport.dpr.is_finite()
        && viewport.scroll_x.is_finite()
        && viewport.scroll_y.is_finite())
    {
        return Err(PlanError::protocol("viewport-non-finite"));
    }

    let mut walker = Walker {
        input,
        side,
        node_count,
        visited: vec![false; node_count],
        items: Vec::new(),
        grad_table: GradientTableBuilder::new(),
        #[cfg(feature = "abi-v2")]
        text_shadows: Vec::new(),
        #[cfg(feature = "abi-v2")]
        subtree_filter_trigger_memo: vec![None; node_count],
        #[cfg(feature = "abi-v4")]
        blend_rows,
        #[cfg(feature = "abi-v4")]
        current_node_index: 0,
        #[cfg(feature = "abi-v4")]
        groups: Vec::new(),
        #[cfg(feature = "abi-v4")]
        next_group_id: 0,
        #[cfg(feature = "abi-v4")]
        filter_states: Vec::new(),
        #[cfg(feature = "abi-v4")]
        filter_steps: Vec::new(),
        #[cfg(feature = "abi-v4")]
        filter_functions: Vec::new(),
        #[cfg(feature = "abi-v9")]
        filter_matrices: Vec::new(),
        #[cfg(feature = "abi-v11")]
        filter_step_matrices: Vec::new(),
        #[cfg(feature = "abi-v5")]
        resources: resource_table,
        #[cfg(feature = "abi-v5")]
        image_items: Vec::new(),
        #[cfg(feature = "abi-v6")]
        bg_layer_info: Vec::new(),
        #[cfg(feature = "abi-v10")]
        bg_geometry: Vec::new(),
        #[cfg(feature = "abi-v12")]
        bg_conic: Vec::new(),
        #[cfg(feature = "abi-v7")]
        s2i: S2iSideData::default(),
    };
    let root_ctx = WalkCtx {
        clip_layout: None,
        opacity: 1.0,
        parent_style_row: None,
        parent_rect: None,
        depth: 0,
        #[cfg(feature = "abi-v2")]
        inherited_text_stroke: None,
        #[cfg(feature = "abi-v2")]
        inherited_text_fill: None,
        #[cfg(feature = "abi-v2")]
        inherited_text_shadow: Vec::new(),
        #[cfg(feature = "abi-v2")]
        inherited_clip_shape: None,
    };
    walker.visit(0, &root_ctx)?;
    let grad_table = walker.grad_table.build();
    #[cfg(feature = "abi-v4")]
    let groups = {
        let mut table = Vec::with_capacity(walker.groups.len() * crate::GROUP_STRIDE_FLOATS);
        for group in &walker.groups {
            table.extend_from_slice(&[
                out_f32(group.group_id as f64),
                out_f32(group.node_id as f64),
                out_f32(group.open_item_index as f64),
                out_f32(group.close_item_index as f64),
                out_f32(group.item_start as f64),
                out_f32(group.item_end as f64),
                out_f32(group.opacity),
                out_f32(group.blend_code as f64),
                out_f32(group.isolation_code as f64),
                1.0,
                out_f32(group.pseudo as f64),
                0.0,
            ]);
        }
        table
    };
    #[cfg(feature = "abi-v4")]
    let filter_states = walker.filter_states;
    #[cfg(feature = "abi-v4")]
    let filter_steps = walker.filter_steps;
    #[cfg(feature = "abi-v4")]
    let filter_functions = walker.filter_functions;
    #[cfg(feature = "abi-v9")]
    let filter_matrices = walker.filter_matrices;
    #[cfg(feature = "abi-v11")]
    let filter_step_matrices = walker.filter_step_matrices;
    #[cfg(feature = "abi-v5")]
    let image_items = {
        let mut table =
            Vec::with_capacity(walker.image_items.len() * s2d::IMAGE_ITEM_STRIDE_FLOATS);
        for record in &walker.image_items {
            record.write_row(&mut table);
        }
        table
    };
    #[cfg(feature = "abi-v6")]
    let bg_layer_info = {
        let mut table =
            Vec::with_capacity(walker.bg_layer_info.len() * s2f::BG_LAYER_INFO_STRIDE_FLOATS);
        for record in &walker.bg_layer_info {
            record.write_row(&mut table);
        }
        table
    };
    #[cfg(feature = "abi-v10")]
    let bg_geometry = walker.bg_geometry;
    #[cfg(feature = "abi-v12")]
    let bg_conic = walker.bg_conic;
    #[cfg(feature = "abi-v2")]
    let mut items = walker.items;
    #[cfg(feature = "abi-v2")]
    let text_shadows = walker.text_shadows;
    #[cfg(feature = "abi-v2")]
    let clip_table = {
        let mut builder = ClipTableBuilder::new();
        let mut any = false;
        for item in items.iter_mut() {
            if let Some(shape) = item.clip_shape.take() {
                any = true;
                let slot = builder.add_shape(shape);
                item.aux_handle = slot as f64;
                item.flags |= crate::INSTANCE_FLAG_CLIP_PATH;
            }
        }
        if any {
            builder.build()
        } else {
            None
        }
    };
    #[cfg(feature = "abi-v2")]
    let draw_items: Vec<u32> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| !is_draw_excluded_item(item))
        .map(|(index, _)| index as u32)
        .collect();
    Ok(PlanOutput {
        #[cfg(feature = "abi-v2")]
        items,
        #[cfg(not(feature = "abi-v2"))]
        items: walker.items,
        grad_table,
        #[cfg(feature = "abi-v2")]
        clip_table,
        #[cfg(feature = "abi-v2")]
        draw_items,
        #[cfg(feature = "abi-v2")]
        text_shadows,
        #[cfg(feature = "abi-v4")]
        groups,
        #[cfg(feature = "abi-v4")]
        filter_states,
        #[cfg(feature = "abi-v4")]
        filter_steps,
        #[cfg(feature = "abi-v4")]
        filter_functions,
        #[cfg(feature = "abi-v9")]
        filter_matrices,
        #[cfg(feature = "abi-v11")]
        filter_step_matrices,
        #[cfg(feature = "abi-v5")]
        image_items,
        #[cfg(feature = "abi-v6")]
        bg_layer_info,
        #[cfg(feature = "abi-v10")]
        bg_geometry,
        #[cfg(feature = "abi-v12")]
        bg_conic,
        #[cfg(feature = "abi-v7")]
        s2i: walker.s2i,
    })
}

/// Composite marker exclusion for the draw index map (mirror of JS
/// `createDrawRenderPlan` `isCompositeMarker`): BACKDROP_BLUR items, LAYER_QUAD
/// filter items and (feature `abi-v4`) LAYER_QUAD group-open / group-close
/// boundary markers. Every other item keeps its source row index.
#[cfg(feature = "abi-v2")]
fn is_draw_excluded_item(item: &Item) -> bool {
    if item.kind == crate::KIND_BACKDROP_BLUR {
        return true;
    }
    if item.kind == crate::KIND_LAYER_QUAD {
        if item.role == crate::ROLE_CODE_FILTER {
            return true;
        }
        #[cfg(feature = "abi-v4")]
        if item.role == crate::ROLE_CODE_GROUP_OPEN || item.role == crate::ROLE_CODE_GROUP_CLOSE
        {
            return true;
        }
    }
    false
}

/// Build plan items for the input slice (item rows only; use [`build_plan`]
/// to also obtain the gradient table).
pub fn build_items(input: &PlanInput<'_>) -> Result<Vec<Item>, PlanError> {
    Ok(build_plan(input)?.items)
}

/// Serialize one item to its flat f32 output row (stride 72).
pub fn write_item_row(item: &Item, out: &mut Vec<f32>) {
    let start = out.len();
    out.resize(start + ITEM_STRIDE_FLOATS, 0.0);
    let row = &mut out[start..start + ITEM_STRIDE_FLOATS];
    let mut set = |offset: usize, value: f64| {
        row[offset] = out_f32(value);
    };
    set(ITEM_OFF_KIND, item.kind);
    set(ITEM_OFF_ROLE, item.role);
    set(ITEM_OFF_NODE_ID, item.node_id as f64);
    for i in 0..4 {
        set(ITEM_OFF_RECT + i, item.rect[i]);
    }
    for i in 0..4 {
        set(ITEM_OFF_RADIUS + i, item.radius[i]);
    }
    for i in 0..4 {
        set(ITEM_OFF_COLOR + i, item.color[i]);
    }
    for i in 0..4 {
        set(ITEM_OFF_BORDER_COLOR + i, item.border_color[i]);
    }
    set(ITEM_OFF_BORDER_WIDTH, item.border_width);
    match &item.clip_rect {
        Some(clip) => {
            set(ITEM_OFF_CLIP_PRESENT, 1.0);
            for i in 0..4 {
                set(ITEM_OFF_CLIP_RECT + i, clip[i]);
            }
        }
        None => set(ITEM_OFF_CLIP_PRESENT, 0.0),
    }
    match &item.texture_ref {
        Some(tex_ref) => {
            set(ITEM_OFF_TEXTURE_REF_PRESENT, 1.0);
            set(ITEM_OFF_TEXTURE_REF, *tex_ref);
        }
        None => set(ITEM_OFF_TEXTURE_REF_PRESENT, 0.0),
    }
    set(ITEM_OFF_TEX_PAGE, item.tex_or_atlas_page);
    match &item.glyph_uvs {
        Some(uv) => {
            set(ITEM_OFF_GLYPH_UVS_PRESENT, 1.0);
            for i in 0..4 {
                set(ITEM_OFF_GLYPH_UVS + i, uv[i]);
            }
        }
        None => set(ITEM_OFF_GLYPH_UVS_PRESENT, 0.0),
    }
    match &item.uv_rect {
        Some(uv) => {
            set(ITEM_OFF_UV_RECT_PRESENT, 1.0);
            for i in 0..4 {
                set(ITEM_OFF_UV_RECT + i, uv[i]);
            }
        }
        None => set(ITEM_OFF_UV_RECT_PRESENT, 0.0),
    }
    set(ITEM_OFF_AUX_HANDLE, item.aux_handle);
    set(ITEM_OFF_FLAGS, item.flags as f64);
    set(ITEM_OFF_OPACITY, item.opacity);
    for i in 0..4 {
        set(ITEM_OFF_EXTRA + i, item.extra[i]);
    }
    match &item.border_widths {
        Some(bw) => {
            set(ITEM_OFF_BORDER_WIDTHS_PRESENT, 1.0);
            for i in 0..4 {
                set(ITEM_OFF_BORDER_WIDTHS + i, bw[i]);
            }
        }
        None => set(ITEM_OFF_BORDER_WIDTHS_PRESENT, 0.0),
    }
    match &item.a_extra {
        Some(ax) => {
            set(ITEM_OFF_A_EXTRA_PRESENT, 1.0);
            for i in 0..4 {
                set(ITEM_OFF_A_EXTRA + i, ax[i]);
            }
        }
        None => set(ITEM_OFF_A_EXTRA_PRESENT, 0.0),
    }
    match item.border_style {
        Some(code) => {
            set(ITEM_OFF_BORDER_STYLE_PRESENT, 1.0);
            set(ITEM_OFF_BORDER_STYLE, code as f64);
        }
        None => set(ITEM_OFF_BORDER_STYLE_PRESENT, 0.0),
    }
    match &item.text_stroke {
        Some(stroke) => {
            set(ITEM_OFF_TEXT_STROKE_PRESENT, 1.0);
            set(ITEM_OFF_TEXT_STROKE_WIDTH, stroke.width);
            for i in 0..4 {
                set(ITEM_OFF_TEXT_STROKE_COLOR + i, stroke.color[i]);
            }
        }
        None => set(ITEM_OFF_TEXT_STROKE_PRESENT, 0.0),
    }
    match &item.radius_y {
        Some(ry) => {
            set(ITEM_OFF_RADIUS_Y_PRESENT, 1.0);
            for i in 0..4 {
                set(ITEM_OFF_RADIUS_Y + i, ry[i]);
            }
        }
        None => set(ITEM_OFF_RADIUS_Y_PRESENT, 0.0),
    }
    set(ITEM_OFF_PSEUDO, item.pseudo as f64);
    set(ITEM_OFF_PLACEHOLDER, if item.placeholder { 1.0 } else { 0.0 });
    set(ITEM_OFF_TEXT_META, item.text_meta as f64);
}

/// Serialize one item's transform row into the per-item matrix output table
/// (stride 8: matrix `[a, b, c, d, tx, ty]`, then resolved origin px
/// `[originX, originY]`; absent origin packs as `[0, 0]`). Mirrors the
/// `aMatLoc1` / `aMatLoc2` slots `renderPlanItemToInstanceFields` produces.
pub fn write_item_matrix_row(item: &Item, out: &mut Vec<f32>) {
    let start = out.len();
    out.resize(start + ITEM_MATRIX_STRIDE_FLOATS, 0.0);
    let row = &mut out[start..start + ITEM_MATRIX_STRIDE_FLOATS];
    for i in 0..6 {
        row[ITEM_MATRIX_OFF_MATRIX + i] = out_f32(item.matrix[i]);
    }
    let origin = item.transform_origin.unwrap_or([0.0, 0.0]);
    for i in 0..2 {
        row[ITEM_MATRIX_OFF_ORIGIN + i] = out_f32(origin[i]);
    }
}

#[cfg(test)]
mod clip_tests {
    use super::{intersect_rect, rect_intersects_clip};

    #[test]
    fn zero_area_intersected_clip_culls() {
        let rect = [13.0, 900.0, 200.0, 20.0];
        assert!(rect_intersects_clip(&rect, &None));
        assert!(!rect_intersects_clip(&rect, &Some([13.0, 151.0, 1210.0, 0.0])));
        assert!(!rect_intersects_clip(&rect, &Some([13.0, 151.0, 0.0, 558.0])));
        assert!(!rect_intersects_clip(&rect, &Some([13.0, 151.0, 0.0, 0.0])));
        let disjoint = intersect_rect([13.0, 1200.0, 1210.0, 28.0], [13.0, 151.0, 1238.0, 558.0]);
        assert_eq!(disjoint[3], 0.0);
        assert!(!rect_intersects_clip(&rect, &Some(disjoint)));
        assert!(rect_intersects_clip(&[20.0, 200.0, 100.0, 20.0], &Some([13.0, 151.0, 1210.0, 558.0])));
        assert!(rect_intersects_clip(&[20.0, 140.0, 100.0, 20.0], &Some([13.0, 151.0, 1210.0, 558.0])));
    }
}

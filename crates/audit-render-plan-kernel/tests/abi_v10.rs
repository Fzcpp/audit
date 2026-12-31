//! M424: render ABI v10 GEOM-2 G2-b — background-layer geometry table.
//! The kernel consumes the UST1 `backgroundLayers` per-layer geometry fields
//! (`size_kind` / `size_x` / `size_y` / `position_x` / `position_y` /
//! `repeat_x` / `repeat_y` / `clip` / `origin`), resolves the positioning
//! area / positioned image rect / per-tile rects with the same math as JS
//! `resolveLayerTileRects` / `resolveLayerImageGeometry`
//! (`src/air-assembly/background-geometry.mjs`) and exposes the per-tile rows
//! through `air_render_bg_geometry_count` / `_ptr` / `_stride_floats`
//! (stride 24 f32). Compiled only with `--features abi-v10`.
#![cfg(feature = "abi-v10")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::bg_geometry::{
    self, BgGeometryContext, BgGeometryLayer, TileOutcome, BG_CLIP_BORDER_BOX, BG_CLIP_CONTENT_BOX,
    BG_CLIP_PADDING_BOX, BG_CLIP_TEXT, BG_ORIGIN_BORDER_BOX, BG_ORIGIN_CONTENT_BOX,
    BG_ORIGIN_PADDING_BOX, BG_REPEAT_NO_REPEAT, BG_REPEAT_REPEAT, BG_REPEAT_ROUND, BG_REPEAT_SPACE,
    BG_REPEAT_UNSET, BG_SIZE_CONTAIN, BG_SIZE_COVER, BG_SIZE_EXPLICIT, BG_SIZE_UNSET,
    MAX_BACKGROUND_TILES,
};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, BG_GEOMETRY_FLAG_CLIP_TEXT, BG_GEOMETRY_FLAG_EMPTY,
    BG_GEOMETRY_FLAG_KEEP_LEGACY, BG_GEOMETRY_FLAG_TILE_BUDGET, BG_GEOMETRY_OFF_AREA_RECT,
    BG_GEOMETRY_OFF_CLIP, BG_GEOMETRY_OFF_FLAGS, BG_GEOMETRY_OFF_IMAGE_RECT,
    BG_GEOMETRY_OFF_LAYER_COUNT, BG_GEOMETRY_OFF_LAYER_INDEX, BG_GEOMETRY_OFF_LAYER_KIND,
    BG_GEOMETRY_OFF_NODE_ID, BG_GEOMETRY_OFF_ORIGIN, BG_GEOMETRY_OFF_REPEAT_X,
    BG_GEOMETRY_OFF_REPEAT_Y, BG_GEOMETRY_OFF_SIZE_KIND, BG_GEOMETRY_OFF_TILE_COUNT,
    BG_GEOMETRY_OFF_TILE_INDEX, BG_GEOMETRY_OFF_TILE_RECT, BG_GEOMETRY_STRIDE_FLOATS,
    FEATURE_BG_GEOMETRY_PADDING_UNIT, NODE_KIND_ELEMENT, NODE_STRIDE_U32, STATUS_OK,
    STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
};
use audit_ust1::{
    encode as ust1_encode, Axis, BackgroundLayer, BackgroundLayersRow, GradientRow, GradientStop,
    ImagesRow, Length, SideTables, Ust1Document,
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

fn f32w(v: f32) -> u32 {
    v.to_bits()
}

fn len(unit: u32, value: f32) -> Length {
    Length {
        unit,
        value,
        px_term: 0.0,
    }
}

fn linear_len(pct: f32, px_term: f32) -> Length {
    Length {
        unit: 8,
        value: pct,
        px_term,
    }
}

fn unset_len() -> Length {
    Length::unset()
}

fn keyword_axis(keyword: u32) -> Axis {
    Axis {
        kind: 1,
        keyword,
        unit: 0,
        value: 0.0,
        px_term: 0.0,
    }
}

fn length_axis(unit: u32, value: f32) -> Axis {
    Axis {
        kind: 2,
        keyword: 0,
        unit,
        value,
        px_term: 0.0,
    }
}

fn edge_axis(keyword: u32, unit: u32, value: f32) -> Axis {
    Axis {
        kind: 3,
        keyword,
        unit,
        value,
        px_term: 0.0,
    }
}

fn unset_axis() -> Axis {
    Axis::unset()
}

fn style_row() -> Vec<u32> {
    vec![0u32; STYLE_STRIDE_U32]
}

fn with_side_word(mut row: Vec<u32>, word: usize, value: u32) -> Vec<u32> {
    row[word] = value;
    row
}

fn with_padding_px(mut row: Vec<u32>, top: f32, right: f32, bottom: f32, left: f32) -> Vec<u32> {
    for (i, v) in [top, right, bottom, left].iter().enumerate() {
        row[27 + i * 2] = 1;
        row[28 + i * 2] = f32w(*v);
    }
    row
}

fn with_border_px(mut row: Vec<u32>, top: f32, right: f32, bottom: f32, left: f32) -> Vec<u32> {
    for (i, v) in [top, right, bottom, left].iter().enumerate() {
        row[35 + i * 2] = 1;
        row[36 + i * 2] = f32w(*v);
    }
    row
}

#[allow(clippy::too_many_arguments)]
fn node(
    parent: i32,
    child_start: u32,
    child_count: u32,
    node_id: i32,
    style_row: u32,
    run_row: u32,
    kind: u32,
    rect: Option<[f32; 4]>,
) -> [u32; NODE_STRIDE_U32] {
    let mut row = [0u32; NODE_STRIDE_U32];
    row[0] = parent as u32;
    row[1] = child_start;
    row[2] = child_count;
    row[3] = node_id as u32;
    row[4] = style_row;
    row[5] = run_row;
    row[6] = kind;
    row[7] = if rect.is_some() { 1 } else { 0 };
    if let Some(r) = rect {
        for i in 0..4 {
            row[8 + i] = f32w(r[i]);
        }
    }
    row
}

fn base_layer() -> BackgroundLayer {    BackgroundLayer {
        kind: 2,
        color: [0.0, 0.0, 0.0, 0.0],
        gradient_ref: 1,
        image_ref: 0,
        size_kind: BG_SIZE_UNSET,
        size_x: unset_len(),
        size_y: unset_len(),
        position_x: unset_axis(),
        position_y: unset_axis(),
        repeat_x: BG_REPEAT_UNSET,
        repeat_y: BG_REPEAT_UNSET,
        clip: 0,
        origin: 0,
        attachment: 0,
    }
}

fn linear_gradient_row() -> GradientRow {
    GradientRow {
        kind: 1,
        angle: len(1, 180.0),
        center_x: unset_len(),
        center_y: unset_len(),
        end_x: unset_len(),
        end_y: unset_len(),
        shape: 0,
        size_kind: 0,
        size_x: unset_len(),
        size_y: unset_len(),
        stops: vec![
            GradientStop {
                offset: len(2, 0.0),
                color: [1.0, 0.0, 0.0, 1.0],
            },
            GradientStop {
                offset: len(2, 100.0),
                color: [0.0, 0.0, 1.0, 1.0],
            },
        ],
    }
}

fn doc_with(tables: SideTables, strings: &[&str]) -> Ust1Document {
    Ust1Document {
        style_count: 0,
        strings: strings.iter().map(|s| (*s).to_string()).collect(),
        tables,
    }
}

fn stream(document: &Ust1Document) -> Vec<u32> {
    let bytes = ust1_encode(document).expect("ust1 encode");
    assert_eq!(bytes.len() % 4, 0);
    bytes
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

fn new_session() -> u32 {
    let handle = wasm_abi::air_render_session_new();
    assert_ne!(handle, 0);
    handle
}

fn set_basic(handle: u32, nodes: &[u32], children: &[u32], styles: &[u32]) {
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, 300.0, 200.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_tree(
                handle,
                nodes.as_ptr(),
                nodes.len() as u32,
                children.as_ptr(),
                children.len() as u32,
            )
        },
        STATUS_OK
    );
    assert_eq!(
        unsafe { wasm_abi::air_render_set_styles(handle, styles.as_ptr(), styles.len() as u32) },
        STATUS_OK
    );
}

fn set_side_doc(handle: u32, document: &Ust1Document) -> u32 {
    let words = stream(document);
    unsafe { wasm_abi::air_render_set_side_tables(handle, words.as_ptr(), words.len() as u32) }
}

fn protocol_error(handle: u32) -> String {
    let len = wasm_abi::air_render_protocol_error_len(handle) as usize;
    if len == 0 {
        return String::new();
    }
    let ptr = wasm_abi::air_render_protocol_error_ptr(handle);
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    String::from_utf8_lossy(bytes).into_owned()
}

fn read_f32s(ptr: *const f32, count: usize) -> Vec<f32> {
    if count == 0 {
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(ptr, count) }.to_vec()
}

fn geometry_rows(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_bg_geometry_count(handle) as usize;
    read_f32s(
        wasm_abi::air_render_bg_geometry_ptr(handle),
        count * BG_GEOMETRY_STRIDE_FLOATS,
    )
}

fn row(rows: &[f32], index: usize) -> &[f32] {
    &rows[index * BG_GEOMETRY_STRIDE_FLOATS..(index + 1) * BG_GEOMETRY_STRIDE_FLOATS]
}

fn rect_at(r: &[f32], offset: usize) -> [f32; 4] {
    [r[offset], r[offset + 1], r[offset + 2], r[offset + 3]]
}

fn assert_rect<T: Copy + Into<f64>>(actual: [T; 4], expected: [f64; 4], label: &str) {
    for i in 0..4 {
        let av: f64 = actual[i].into();
        assert!(
            (av - expected[i]).abs() <= 1e-4,
            "{label}[{i}]: got {av} expected {}",
            expected[i]
        );
    }
}

fn ctx_default() -> BgGeometryContext {
    BgGeometryContext {
        font_size: 16.0,
        root_font_size: 16.0,
        viewport_w: 300.0,
        viewport_h: 200.0,
    }
}

fn layer_with(size_kind: u32, size_x: Length, size_y: Length) -> BgGeometryLayer {
    BgGeometryLayer {
        kind: 2,
        size_kind,
        size_x,
        size_y,
        position_x: unset_axis(),
        position_y: unset_axis(),
        repeat_x: BG_REPEAT_UNSET,
        repeat_y: BG_REPEAT_UNSET,
        clip: 0,
        origin: 0,
        natural: None,
    }
}

/// Build a one-node scene with word 114 pointing at backgroundLayers row 1
/// and the given layer.
fn scene_with_layers(
    rect: [f32; 4],
    style: Vec<u32>,
    layers: Vec<BackgroundLayer>,
    tables_extra: impl FnOnce(&mut SideTables),
) -> (u32, Ust1Document) {
    let mut tables = SideTables::default();
    tables.gradients.push(linear_gradient_row());
    tables.background_layers.push(BackgroundLayersRow { layers });
    tables_extra(&mut tables);
    let nodes = node(-1, 0, 0, 41, 0, u32::MAX, NODE_KIND_ELEMENT, Some(rect));
    let styles = with_side_word(style, 114, 1);
    let doc = doc_with(tables, &["https://example.invalid/a.png"]);
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    (handle, doc)
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_stride_probes() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(BG_GEOMETRY_STRIDE_FLOATS, 24);
    assert_eq!(wasm_abi::air_render_bg_geometry_stride_floats() as usize, 24);
    // Existing table strides stay untouched.
    assert_eq!(wasm_abi::air_render_item_stride_floats() as usize, 72);
    assert_eq!(wasm_abi::air_render_instance_stride_floats() as usize, 44);
    assert_eq!(wasm_abi::air_render_batch_stride_u32() as usize, 8);
    assert_eq!(wasm_abi::air_render_filter_matrix_stride_floats(), 20);
    assert_eq!(wasm_abi::air_render_filter_state_stride_floats(), 8);
    assert_eq!(wasm_abi::air_render_clip_refbox_stride_u32(), 16);
    assert_eq!(wasm_abi::air_render_bg_layer_info_stride_floats(), 12);
    // Row layout offsets.
    assert_eq!(BG_GEOMETRY_OFF_NODE_ID, 0);
    assert_eq!(BG_GEOMETRY_OFF_LAYER_INDEX, 1);
    assert_eq!(BG_GEOMETRY_OFF_LAYER_COUNT, 2);
    assert_eq!(BG_GEOMETRY_OFF_TILE_INDEX, 3);
    assert_eq!(BG_GEOMETRY_OFF_TILE_COUNT, 4);
    assert_eq!(BG_GEOMETRY_OFF_LAYER_KIND, 5);
    assert_eq!(BG_GEOMETRY_OFF_SIZE_KIND, 6);
    assert_eq!(BG_GEOMETRY_OFF_REPEAT_X, 7);
    assert_eq!(BG_GEOMETRY_OFF_REPEAT_Y, 8);
    assert_eq!(BG_GEOMETRY_OFF_CLIP, 9);
    assert_eq!(BG_GEOMETRY_OFF_ORIGIN, 10);
    assert_eq!(BG_GEOMETRY_OFF_FLAGS, 11);
    assert_eq!(BG_GEOMETRY_OFF_TILE_RECT, 12);
    assert_eq!(BG_GEOMETRY_OFF_AREA_RECT, 16);
    assert_eq!(BG_GEOMETRY_OFF_IMAGE_RECT, 20);
    assert_eq!(BG_GEOMETRY_OFF_IMAGE_RECT + 4, BG_GEOMETRY_STRIDE_FLOATS);
    #[cfg(not(feature = "abi-v11"))]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 88);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 91);
    }
    #[cfg(all(feature = "abi-v11", not(feature = "abi-v12")))]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 91);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 94);
    }
    #[cfg(all(feature = "abi-v12", not(feature = "abi-v13")))]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 94);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 97);
    }
    #[cfg(feature = "abi-v13")]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 101);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 104);
    }
    assert_eq!(kernel::core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
    for added in [
        "air_render_bg_geometry_count",
        "air_render_bg_geometry_ptr",
        "air_render_bg_geometry_stride_floats",
    ] {
        assert!(
            kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
            "missing abi-v10 export {added}"
        );
        assert!(
            !kernel::core_embed::V1_EXPORT_FUNCTION_NAMES.contains(&added),
            "{added} must not be part of the v1 export list"
        );
    }
    for name in kernel::core_embed::V1_EXPORT_FUNCTION_NAMES {
        assert!(kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
    }
    let names = kernel::core_embed::EXPORT_FUNCTION_NAMES;
    let mut sorted = names.to_vec();
    sorted.sort_unstable();
    assert_eq!(names.to_vec(), sorted, "export name list stays sorted");
    let symbols = kernel::core_embed::export_symbols();
    assert_eq!(symbols.len(), kernel::core_embed::EXPORT_FUNCTION_COUNT);
    for (symbol, expected) in symbols.iter().zip(kernel::core_embed::EXPORT_FUNCTION_NAMES) {
        assert_eq!(symbol.name, expected);
        assert_ne!(symbol.address, 0);
    }
    // Invalid handle probes fail closed.
    assert_eq!(wasm_abi::air_render_bg_geometry_count(0), 0);
    assert_eq!(wasm_abi::air_render_bg_geometry_count(999), 0);
    assert!(wasm_abi::air_render_bg_geometry_ptr(0).is_null());
    assert!(wasm_abi::air_render_bg_geometry_ptr(999).is_null());
}

// ---------------------------------------------------------------------------
// 2. Geometry math (JS resolveLayerTileRects / resolveLayerImageGeometry)
// ---------------------------------------------------------------------------

#[test]
fn default_geometry_keeps_legacy_full_box_paint() {
    // Default geometry (auto size, 0% 0% position, repeat) on a 100x80 box:
    // the single tile covers the whole clip area = legacy paint -> KeepLegacy.
    let box_rect = [10.0, 20.0, 100.0, 80.0];
    let layer = layer_with(BG_SIZE_UNSET, unset_len(), unset_len());
    let geom = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &layer,
        &ctx_default(),
    );
    assert_eq!(geom.outcome, TileOutcome::KeepLegacy);
    // Positioning area defaults to padding-box (= box, no border).
    assert_rect(geom.area_rect, box_rect, "area");
    // Image size = area size, origin = area origin.
    assert_rect(geom.image_rect, box_rect, "image");
}

#[test]
fn explicit_size_no_repeat_emits_one_positioned_tile() {
    // 40x30 at 20% 10% inside a 100x80 border box, no-repeat.
    let box_rect = [10.0, 20.0, 100.0, 80.0];
    let mut layer = layer_with(BG_SIZE_EXPLICIT, len(1, 40.0), len(1, 30.0));
    layer.repeat_x = BG_REPEAT_NO_REPEAT;
    layer.repeat_y = BG_REPEAT_NO_REPEAT;
    layer.position_x = length_axis(2, 20.0);
    layer.position_y = length_axis(2, 10.0);
    let geom = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &layer,
        &ctx_default(),
    );
    // area = box; offset = (100-40)*0.2 = 12, (80-30)*0.1 = 5.
    assert_rect(geom.area_rect, box_rect, "area");
    assert_rect(geom.image_rect, [22.0, 25.0, 40.0, 30.0], "image");
    match &geom.outcome {
        TileOutcome::Tiles(tiles) => {
            assert_eq!(tiles.len(), 1);
            assert_rect(tiles[0], [22.0, 25.0, 40.0, 30.0], "tile");
        }
        other => panic!("expected Tiles, got {other:?}"),
    }
}

#[test]
fn repeat_tiles_extend_both_ways_and_clip_to_area() {
    // 40x30 image repeated in a 100x80 box from origin 0 (area start): x
    // intervals at 0, 40, 80 (3); y intervals at 0, 30, 60 (3) -> 9 tiles.
    let box_rect = [0.0, 0.0, 100.0, 80.0];
    let mut layer = layer_with(BG_SIZE_EXPLICIT, len(1, 40.0), len(1, 30.0));
    layer.repeat_x = BG_REPEAT_REPEAT;
    layer.repeat_y = BG_REPEAT_REPEAT;
    let geom = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &layer,
        &ctx_default(),
    );
    let tiles = match &geom.outcome {
        TileOutcome::Tiles(tiles) => tiles.clone(),
        other => panic!("expected Tiles, got {other:?}"),
    };
    assert_eq!(tiles.len(), 9);
    assert_rect(tiles[0], [0.0, 0.0, 40.0, 30.0], "first tile");
    // Last tile: x 80..120 clipped to 80..100; y 60..90 clipped to 60..80.
    assert_rect(tiles[8], [80.0, 60.0, 20.0, 20.0], "last tile");
    // A positive positioned origin tiles both ways: origin (20, 15) gives x
    // intervals at -20, 20, 60, 100 (100..140 has zero overlap -> 3 kept) and
    // y intervals at -15, 15, 45, 75 (all 4 intersect the 80-high box) ->
    // 3 * 4 = 12 clipped tiles; the first is -20..20 / -15..15 clipped to
    // [0, 0, 20, 15].
    let mut shifted = layer.clone();
    shifted.position_x = length_axis(1, 20.0);
    shifted.position_y = length_axis(1, 15.0);
    let g2 = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &shifted,
        &ctx_default(),
    );
    let t2 = match &g2.outcome {
        TileOutcome::Tiles(tiles) => tiles.clone(),
        other => panic!("expected Tiles, got {other:?}"),
    };
    assert_eq!(t2.len(), 12);
    assert_rect(t2[0], [0.0, 0.0, 20.0, 15.0], "shifted first tile");
    assert_rect(t2[11], [60.0, 75.0, 40.0, 5.0], "shifted last tile");
}

#[test]
fn space_and_round_repeat_modes() {
    let box_rect = [0.0, 0.0, 100.0, 80.0];
    // space: count = floor(100/30)=3, gap = (100-90)/2 = 5 -> starts 0,35,70.
    let mut space = layer_with(BG_SIZE_EXPLICIT, len(1, 30.0), len(1, 80.0));
    space.repeat_x = BG_REPEAT_SPACE;
    space.repeat_y = BG_REPEAT_NO_REPEAT;
    let geom = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &space,
        &ctx_default(),
    );
    let tiles = match &geom.outcome {
        TileOutcome::Tiles(tiles) => tiles.clone(),
        other => panic!("expected Tiles, got {other:?}"),
    };
    assert_eq!(tiles.len(), 3);
    assert_rect(tiles[0], [0.0, 0.0, 30.0, 80.0], "space 0");
    assert_rect(tiles[1], [35.0, 0.0, 30.0, 80.0], "space 1");
    assert_rect(tiles[2], [70.0, 0.0, 30.0, 80.0], "space 2");

    // round: count = round(100/30) = 3, size = 100/3.
    let mut round = layer_with(BG_SIZE_EXPLICIT, len(1, 30.0), len(1, 80.0));
    round.repeat_x = BG_REPEAT_ROUND;
    round.repeat_y = BG_REPEAT_NO_REPEAT;
    let geom = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &round,
        &ctx_default(),
    );
    let tiles = match &geom.outcome {
        TileOutcome::Tiles(tiles) => tiles.clone(),
        other => panic!("expected Tiles, got {other:?}"),
    };
    assert_eq!(tiles.len(), 3);
    assert_rect(tiles[0], [0.0, 0.0, 100.0 / 3.0, 80.0], "round 0");
    assert_rect(tiles[2], [200.0 / 3.0, 0.0, 100.0 / 3.0, 80.0], "round 2");
}

#[test]
fn cover_contain_use_natural_aspect_ratio() {
    let box_rect = [0.0, 0.0, 100.0, 50.0];
    // Natural 200x100 (2:1); area 100x50 (2:1) -> cover == contain == 100x50.
    let mut cover = layer_with(BG_SIZE_COVER, unset_len(), unset_len());
    cover.natural = Some([200.0, 100.0]);
    cover.repeat_x = BG_REPEAT_NO_REPEAT;
    cover.repeat_y = BG_REPEAT_NO_REPEAT;
    let geom = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &cover,
        &ctx_default(),
    );
    assert_rect(geom.image_rect, [0.0, 0.0, 100.0, 50.0], "cover square area");

    // Natural 200x200 (1:1) in a 100x50 area: cover scale = max(0.5, 0.25) =
    // 0.5 -> 100x100; contain scale = min(0.5, 0.25) = 0.25 -> 50x50.
    let mut cover2 = layer_with(BG_SIZE_COVER, unset_len(), unset_len());
    cover2.natural = Some([200.0, 200.0]);
    cover2.repeat_x = BG_REPEAT_NO_REPEAT;
    cover2.repeat_y = BG_REPEAT_NO_REPEAT;
    let g2 = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &cover2,
        &ctx_default(),
    );
    assert_rect(g2.image_rect, [0.0, 0.0, 100.0, 100.0], "cover 1:1");

    let mut contain = layer_with(BG_SIZE_CONTAIN, unset_len(), unset_len());
    contain.natural = Some([200.0, 200.0]);
    contain.repeat_x = BG_REPEAT_NO_REPEAT;
    contain.repeat_y = BG_REPEAT_NO_REPEAT;
    let g3 = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &contain,
        &ctx_default(),
    );
    assert_rect(g3.image_rect, [0.0, 0.0, 50.0, 50.0], "contain 1:1");

    // cover without a natural size falls back to the area size.
    let cover3 = layer_with(BG_SIZE_COVER, unset_len(), unset_len());
    let g4 = bg_geometry::resolve_layer_geometry(
        box_rect,
        [0.0; 4],
        [0.0; 4],
        &cover3,
        &ctx_default(),
    );
    assert_rect(g4.image_rect, [0.0, 0.0, 100.0, 50.0], "cover no natural");
}

#[test]
fn position_keywords_and_edge_offsets() {
    let box_rect = [10.0, 20.0, 100.0, 80.0];
    let base = || {
        let mut layer = layer_with(BG_SIZE_EXPLICIT, len(1, 40.0), len(1, 30.0));
        layer.repeat_x = BG_REPEAT_NO_REPEAT;
        layer.repeat_y = BG_REPEAT_NO_REPEAT;
        layer
    };
    // right bottom -> image at area end: (10+60, 20+50) = (70, 70).
    let mut rb = base();
    rb.position_x = keyword_axis(2); // right
    rb.position_y = keyword_axis(4); // bottom
    let g = bg_geometry::resolve_layer_geometry(box_rect, [0.0; 4], [0.0; 4], &rb, &ctx_default());
    assert_rect(g.image_rect, [70.0, 70.0, 40.0, 30.0], "right bottom");

    // center center -> areaStart + span/2: x = 10 + 30 = 40, y = 20 + 25 = 45.
    let mut cc = base();
    cc.position_x = keyword_axis(5);
    cc.position_y = keyword_axis(5);
    let g = bg_geometry::resolve_layer_geometry(box_rect, [0.0; 4], [0.0; 4], &cc, &ctx_default());
    assert_rect(g.image_rect, [40.0, 45.0, 40.0, 30.0], "center center");

    // right 10px bottom 5px (edge offset) -> x = 10+60-10 = 60, y = 20+50-5 = 65.
    let mut edge = base();
    edge.position_x = edge_axis(2, 1, 10.0);
    edge.position_y = edge_axis(4, 1, 5.0);
    let g =
        bg_geometry::resolve_layer_geometry(box_rect, [0.0; 4], [0.0; 4], &edge, &ctx_default());
    assert_rect(g.image_rect, [60.0, 65.0, 40.0, 30.0], "edge offsets");

    // left 50% top 25% offset -> x = 10 + 30 = 40 (50% of span 60), y = 20 + 12.5.
    let mut pct = base();
    pct.position_x = edge_axis(1, 2, 50.0);
    pct.position_y = edge_axis(3, 2, 25.0);
    let g = bg_geometry::resolve_layer_geometry(box_rect, [0.0; 4], [0.0; 4], &pct, &ctx_default());
    assert_rect(g.image_rect, [40.0, 32.5, 40.0, 30.0], "edge pct");
}

#[test]
fn origin_and_clip_box_insets() {
    // Border [top 4, right 6, bottom 8, left 10], padding [1,2,3,4].
    let box_rect = [0.0, 0.0, 100.0, 80.0];
    let border = [4.0, 6.0, 8.0, 10.0];
    let padding = [1.0, 2.0, 3.0, 4.0];
    let mut layer = layer_with(BG_SIZE_EXPLICIT, len(1, 40.0), len(1, 30.0));
    layer.repeat_x = BG_REPEAT_NO_REPEAT;
    layer.repeat_y = BG_REPEAT_NO_REPEAT;

    // origin padding-box (default): area = box inset by border.
    let g = bg_geometry::resolve_layer_geometry(box_rect, border, padding, &layer, &ctx_default());
    assert_rect(g.area_rect, [10.0, 4.0, 84.0, 68.0], "origin padding-box");
    // image origin = area origin (position 0% 0%).
    assert_rect(g.image_rect, [10.0, 4.0, 40.0, 30.0], "image padding-box");

    // origin border-box: area = box.
    layer.origin = BG_ORIGIN_BORDER_BOX;
    let g = bg_geometry::resolve_layer_geometry(box_rect, border, padding, &layer, &ctx_default());
    assert_rect(g.area_rect, box_rect, "origin border-box");
    assert_rect(g.image_rect, [0.0, 0.0, 40.0, 30.0], "image border-box");

    // origin content-box: area = box inset by border + padding
    // (top 4+1=5, right 6+2=8, bottom 8+3=11, left 10+4=14).
    layer.origin = BG_ORIGIN_CONTENT_BOX;
    let g = bg_geometry::resolve_layer_geometry(box_rect, border, padding, &layer, &ctx_default());
    assert_rect(g.area_rect, [14.0, 5.0, 78.0, 64.0], "origin content-box");

    // clip padding-box with origin border-box: tile clipped to padding area.
    layer.origin = BG_ORIGIN_PADDING_BOX;
    layer.clip = BG_CLIP_PADDING_BOX;
    layer.repeat_x = BG_REPEAT_REPEAT;
    layer.repeat_y = BG_REPEAT_REPEAT;
    let g = bg_geometry::resolve_layer_geometry(box_rect, border, padding, &layer, &ctx_default());
    let tiles = match &g.outcome {
        TileOutcome::Tiles(tiles) => tiles.clone(),
        other => panic!("expected Tiles, got {other:?}"),
    };
    // Every tile stays inside the padding-box area [10,4,84,68].
    for tile in &tiles {
        assert!(tile[0] >= 10.0 - 1e-9, "tile x >= 10");
        assert!(tile[1] >= 4.0 - 1e-9, "tile y >= 4");
        assert!(tile[0] + tile[2] <= 94.0 + 1e-9, "tile right <= 94");
        assert!(tile[1] + tile[3] <= 72.0 + 1e-9, "tile bottom <= 72");
    }

    // clip content-box clips to the content box [14,5,78,64].
    layer.clip = BG_CLIP_CONTENT_BOX;
    let g = bg_geometry::resolve_layer_geometry(box_rect, border, padding, &layer, &ctx_default());
    let tiles = match &g.outcome {
        TileOutcome::Tiles(tiles) => tiles.clone(),
        other => panic!("expected Tiles, got {other:?}"),
    };
    for tile in &tiles {
        assert!(tile[0] >= 14.0 - 1e-9, "content tile x >= 14");
        assert!(tile[1] >= 5.0 - 1e-9, "content tile y >= 5");
        assert!(tile[0] + tile[2] <= 92.0 + 1e-9, "content tile right <= 92");
        assert!(tile[1] + tile[3] <= 69.0 + 1e-9, "content tile bottom <= 69");
    }

    // clip border-box clips to the border box [0,0,100,80].
    layer.clip = BG_CLIP_BORDER_BOX;
    let g = bg_geometry::resolve_layer_geometry(box_rect, border, padding, &layer, &ctx_default());
    let tiles = match &g.outcome {
        TileOutcome::Tiles(tiles) => tiles.clone(),
        other => panic!("expected Tiles, got {other:?}"),
    };
    assert!(tiles[0][0] >= -1e-9 && tiles[0][1] >= -1e-9, "border clip start");
    assert!(tiles.iter().any(|t| t[0] + t[2] > 94.0), "border clip extends past padding box");
}

#[test]
fn clip_text_falls_back_to_positioning_area() {
    let box_rect = [0.0, 0.0, 100.0, 80.0];
    let border = [4.0, 6.0, 8.0, 10.0];
    let mut layer = layer_with(BG_SIZE_EXPLICIT, len(1, 40.0), len(1, 30.0));
    layer.repeat_x = BG_REPEAT_NO_REPEAT;
    layer.repeat_y = BG_REPEAT_NO_REPEAT;
    layer.clip = BG_CLIP_TEXT;
    let g = bg_geometry::resolve_layer_geometry(box_rect, border, [0.0; 4], &layer, &ctx_default());
    // clip area = positioning area (padding-box = [10,4,84,68]) -> the tile at
    // (10,4,40,30) is clipped against it, unchanged.
    match &g.outcome {
        TileOutcome::Tiles(tiles) => {
            assert_eq!(tiles.len(), 1);
            assert_rect(tiles[0], [10.0, 4.0, 40.0, 30.0], "clip text tile");
        }
        other => panic!("expected Tiles, got {other:?}"),
    }
}

#[test]
fn length_units_resolve_through_context() {
    let box_rect = [0.0, 0.0, 200.0, 200.0];
    let ctx = BgGeometryContext {
        font_size: 20.0,
        root_font_size: 32.0,
        viewport_w: 300.0,
        viewport_h: 200.0,
    };
    // em (2 * 20 = 40), rem (1 * 32 = 32), vw (10% of 300 = 30), vh (10% of
    // 200 = 20), ch (2 * 0.5 * 20 = 20), linear (50% of area 200 + 5 = 105).
    let cases: [(Length, f64); 6] = [
        (len(3, 2.0), 40.0),
        (len(4, 1.0), 32.0),
        (len(5, 10.0), 30.0),
        (len(6, 10.0), 20.0),
        (len(9, 2.0), 20.0),
        (linear_len(50.0, 5.0), 105.0),
    ];
    for (i, (size_x, expected_w)) in cases.iter().enumerate() {
        let mut layer = layer_with(BG_SIZE_EXPLICIT, *size_x, len(1, 30.0));
        layer.repeat_x = BG_REPEAT_NO_REPEAT;
        layer.repeat_y = BG_REPEAT_NO_REPEAT;
        let g = bg_geometry::resolve_layer_geometry(box_rect, [0.0; 4], [0.0; 4], &layer, &ctx);
        assert!(
            (g.image_rect[2] - expected_w).abs() <= 1e-9,
            "case {i}: got {} expected {}",
            g.image_rect[2],
            expected_w
        );
    }
    // Percent size resolves against the area axis (50% of 200 = 100).
    let mut pct = layer_with(BG_SIZE_EXPLICIT, len(2, 50.0), len(2, 25.0));
    pct.repeat_x = BG_REPEAT_NO_REPEAT;
    pct.repeat_y = BG_REPEAT_NO_REPEAT;
    let g = bg_geometry::resolve_layer_geometry(box_rect, [0.0; 4], [0.0; 4], &pct, &ctx);
    assert_rect(g.image_rect, [0.0, 0.0, 100.0, 50.0], "percent size");
}

#[test]
fn empty_and_budget_outcomes() {
    let box_rect = [0.0, 0.0, 100.0, 80.0];
    // Explicit zero size -> image size 0 -> Empty.
    let zero = layer_with(BG_SIZE_EXPLICIT, len(1, 0.0), len(1, 30.0));
    let g = bg_geometry::resolve_layer_geometry(box_rect, [0.0; 4], [0.0; 4], &zero, &ctx_default());
    assert_eq!(g.outcome, TileOutcome::Empty);

    // Huge box with a 1px repeat image -> tile budget exceeded (null in JS).
    let big = [0.0, 0.0, 4000.0, 4000.0];
    let mut tiny = layer_with(BG_SIZE_EXPLICIT, len(1, 1.0), len(1, 1.0));
    tiny.repeat_x = BG_REPEAT_REPEAT;
    tiny.repeat_y = BG_REPEAT_REPEAT;
    let g = bg_geometry::resolve_layer_geometry(big, [0.0; 4], [0.0; 4], &tiny, &ctx_default());
    assert_eq!(g.outcome, TileOutcome::TileBudgetExceeded);
    assert!(MAX_BACKGROUND_TILES == 1024);
}

// ---------------------------------------------------------------------------
// 3. End-to-end kernel build + output table
// ---------------------------------------------------------------------------

#[test]
fn build_emits_geometry_rows_for_one_tiled_layer() {
    let mut layer = base_layer();
    layer.size_kind = BG_SIZE_EXPLICIT;
    layer.size_x = len(1, 40.0);
    layer.size_y = len(1, 30.0);
    layer.repeat_x = BG_REPEAT_NO_REPEAT;
    layer.repeat_y = BG_REPEAT_NO_REPEAT;
    layer.position_x = length_axis(2, 20.0);
    layer.position_y = length_axis(2, 10.0);
    layer.clip = BG_CLIP_BORDER_BOX;
    layer.origin = BG_ORIGIN_PADDING_BOX;

    let (handle, _doc) = scene_with_layers(
        [10.0, 20.0, 100.0, 80.0],
        style_row(),
        vec![layer],
        |_| {},
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = geometry_rows(handle);
    assert_eq!(rows.len(), BG_GEOMETRY_STRIDE_FLOATS);
    let r = row(&rows, 0);
    assert_eq!(r[BG_GEOMETRY_OFF_NODE_ID], 41.0);
    assert_eq!(r[BG_GEOMETRY_OFF_LAYER_INDEX], 0.0);
    assert_eq!(r[BG_GEOMETRY_OFF_LAYER_COUNT], 1.0);
    assert_eq!(r[BG_GEOMETRY_OFF_TILE_INDEX], 0.0);
    assert_eq!(r[BG_GEOMETRY_OFF_TILE_COUNT], 1.0);
    assert_eq!(r[BG_GEOMETRY_OFF_LAYER_KIND], 2.0);
    assert_eq!(r[BG_GEOMETRY_OFF_SIZE_KIND], BG_SIZE_EXPLICIT as f32);
    assert_eq!(r[BG_GEOMETRY_OFF_REPEAT_X], BG_REPEAT_NO_REPEAT as f32);
    assert_eq!(r[BG_GEOMETRY_OFF_REPEAT_Y], BG_REPEAT_NO_REPEAT as f32);
    assert_eq!(r[BG_GEOMETRY_OFF_CLIP], BG_CLIP_BORDER_BOX as f32);
    assert_eq!(r[BG_GEOMETRY_OFF_ORIGIN], BG_ORIGIN_PADDING_BOX as f32);
    assert_eq!(r[BG_GEOMETRY_OFF_FLAGS], 0.0);
    assert_rect(rect_at(r, BG_GEOMETRY_OFF_TILE_RECT), [22.0, 25.0, 40.0, 30.0], "tile");
    assert_rect(rect_at(r, BG_GEOMETRY_OFF_AREA_RECT), [10.0, 20.0, 100.0, 80.0], "area");
    assert_rect(rect_at(r, BG_GEOMETRY_OFF_IMAGE_RECT), [22.0, 25.0, 40.0, 30.0], "image");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn build_emits_keep_legacy_summary_row_for_default_geometry() {
    let layer = base_layer();
    let (handle, _doc) = scene_with_layers(
        [10.0, 20.0, 100.0, 80.0],
        style_row(),
        vec![layer],
        |_| {},
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = geometry_rows(handle);
    assert_eq!(rows.len(), BG_GEOMETRY_STRIDE_FLOATS);
    let r = row(&rows, 0);
    assert_eq!(r[BG_GEOMETRY_OFF_TILE_COUNT], 0.0);
    assert_eq!(r[BG_GEOMETRY_OFF_FLAGS], BG_GEOMETRY_FLAG_KEEP_LEGACY as f32);
    assert_rect(rect_at(r, BG_GEOMETRY_OFF_AREA_RECT), [10.0, 20.0, 100.0, 80.0], "area");
    assert_rect(rect_at(r, BG_GEOMETRY_OFF_IMAGE_RECT), [10.0, 20.0, 100.0, 80.0], "image");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn build_emits_multiple_layers_in_index_order_with_insets() {
    let mut first = base_layer();
    first.size_kind = BG_SIZE_EXPLICIT;
    first.size_x = len(1, 20.0);
    first.size_y = len(1, 20.0);
    first.repeat_x = BG_REPEAT_NO_REPEAT;
    first.repeat_y = BG_REPEAT_NO_REPEAT;
    first.clip = BG_CLIP_TEXT;

    let mut second = base_layer();
    second.size_kind = BG_SIZE_EXPLICIT;
    second.size_x = len(1, 40.0);
    second.size_y = len(1, 40.0);
    second.repeat_x = BG_REPEAT_NO_REPEAT;
    second.repeat_y = BG_REPEAT_NO_REPEAT;
    second.origin = BG_ORIGIN_BORDER_BOX;

    let style = with_border_px(with_padding_px(style_row(), 1.0, 2.0, 3.0, 4.0), 2.0, 4.0, 6.0, 8.0);
    let (handle, _doc) = scene_with_layers(
        [0.0, 0.0, 100.0, 80.0],
        style,
        vec![first, second],
        |_| {},
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = geometry_rows(handle);
    assert_eq!(rows.len(), 2 * BG_GEOMETRY_STRIDE_FLOATS);
    let r0 = row(&rows, 0);
    assert_eq!(r0[BG_GEOMETRY_OFF_LAYER_INDEX], 0.0);
    assert_eq!(r0[BG_GEOMETRY_OFF_LAYER_COUNT], 2.0);
    assert_eq!(r0[BG_GEOMETRY_OFF_CLIP], BG_CLIP_TEXT as f32);
    assert_eq!(r0[BG_GEOMETRY_OFF_FLAGS], BG_GEOMETRY_FLAG_CLIP_TEXT as f32);
    // origin unset -> padding-box: box [0,0,100,80] inset by border [2,4,6,8].
    assert_rect(rect_at(r0, BG_GEOMETRY_OFF_AREA_RECT), [8.0, 2.0, 88.0, 72.0], "r0 area");
    assert_rect(rect_at(r0, BG_GEOMETRY_OFF_TILE_RECT), [8.0, 2.0, 20.0, 20.0], "r0 tile");

    let r1 = row(&rows, 1);
    assert_eq!(r1[BG_GEOMETRY_OFF_LAYER_INDEX], 1.0);
    assert_eq!(r1[BG_GEOMETRY_OFF_LAYER_COUNT], 2.0);
    assert_eq!(r1[BG_GEOMETRY_OFF_ORIGIN], BG_ORIGIN_BORDER_BOX as f32);
    assert_rect(rect_at(r1, BG_GEOMETRY_OFF_AREA_RECT), [0.0, 0.0, 100.0, 80.0], "r1 area");
    assert_rect(rect_at(r1, BG_GEOMETRY_OFF_TILE_RECT), [0.0, 0.0, 40.0, 40.0], "r1 tile");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn image_layer_uses_resource_natural_size() {
    // Image layer (kind 3) with an images row -> resource row natural 200x100.
    let mut layer = base_layer();
    layer.kind = 3;
    layer.gradient_ref = 0;
    layer.image_ref = 1;
    layer.size_kind = BG_SIZE_CONTAIN;
    layer.repeat_x = BG_REPEAT_NO_REPEAT;
    layer.repeat_y = BG_REPEAT_NO_REPEAT;
    layer.origin = BG_ORIGIN_BORDER_BOX;

    let mut tables = SideTables::default();
    tables.images.push(ImagesRow {
        resource_id: 1,
        intrinsic_width: 0.0,
        intrinsic_height: 0.0,
        object_fit: 0,
        object_position_x: unset_axis(),
        object_position_y: unset_axis(),
    });
    tables.background_layers.push(BackgroundLayersRow { layers: vec![layer] });
    let nodes = node(-1, 0, 0, 41, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 50.0]));
    let styles = with_side_word(style_row(), 114, 1);
    let doc = doc_with(tables, &["https://example.invalid/a.png"]);
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    // Resource row: resource_id 1, node_id -1, quad_kind 0, natural 200x100.
    let mut res = [0u32; 16];
    res[0] = 1;
    res[1] = (-1i32) as u32;
    res[9] = f32w(200.0);
    res[10] = f32w(100.0);
    assert_eq!(
        unsafe { wasm_abi::air_render_set_resources(handle, res.as_ptr(), 1) },
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = geometry_rows(handle);
    assert_eq!(rows.len(), BG_GEOMETRY_STRIDE_FLOATS);
    let r = row(&rows, 0);
    assert_eq!(r[BG_GEOMETRY_OFF_LAYER_KIND], 3.0);
    assert_eq!(r[BG_GEOMETRY_OFF_SIZE_KIND], BG_SIZE_CONTAIN as f32);
    // contain 200x100 in a 100x50 area -> scale min(0.5, 0.5) = 0.5 -> 100x50.
    assert_rect(rect_at(r, BG_GEOMETRY_OFF_IMAGE_RECT), [0.0, 0.0, 100.0, 50.0], "image");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn non_px_padding_fails_closed_with_feature_30() {
    let layer = base_layer();
    let mut style = with_side_word(style_row(), 27, 2); // padding-top unit = percent
    style[28] = f32w(5.0);
    let (handle, _doc) = scene_with_layers([0.0, 0.0, 100.0, 80.0], style, vec![layer], |_| {});
    let status = wasm_abi::air_render_build(handle);
    assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), FEATURE_BG_GEOMETRY_PADDING_UNIT);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 41);
    assert_eq!(wasm_abi::air_render_bg_geometry_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn hidden_node_and_plain_node_emit_no_rows() {
    // Hidden element (visibility word 87 = 1) resolves no backgroundLayers.
    let layer = base_layer();
    let mut hidden_style = style_row();
    hidden_style[87] = 1;
    let (handle, _doc) = scene_with_layers(
        [0.0, 0.0, 100.0, 80.0],
        hidden_style,
        vec![layer.clone()],
        |_| {},
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_bg_geometry_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Element without word 114 -> no geometry rows.
    let nodes = node(-1, 0, 0, 41, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 80.0]));
    let handle = new_session();
    set_basic(handle, &nodes, &[], &style_row());
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_bg_geometry_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn failed_build_clears_geometry_table() {
    let layer = base_layer();
    let (handle, _doc) = scene_with_layers(
        [0.0, 0.0, 100.0, 80.0],
        style_row(),
        vec![layer],
        |_| {},
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_bg_geometry_count(handle), 1);
    // NaN viewport -> protocol error -> outputs cleared.
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, f32::NAN, 200.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );
    assert_ne!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_bg_geometry_count(handle), 0);
    let _ = protocol_error(handle);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn tiled_repeat_emits_one_row_per_tile_and_clip_text_flag() {
    let mut layer = base_layer();
    layer.size_kind = BG_SIZE_EXPLICIT;
    layer.size_x = len(1, 40.0);
    layer.size_y = len(1, 40.0);
    layer.repeat_x = BG_REPEAT_REPEAT;
    layer.repeat_y = BG_REPEAT_REPEAT;
    layer.clip = BG_CLIP_TEXT;
    layer.origin = BG_ORIGIN_BORDER_BOX;
    let (handle, _doc) = scene_with_layers(
        [0.0, 0.0, 100.0, 80.0],
        style_row(),
        vec![layer],
        |_| {},
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = geometry_rows(handle);
    // x intervals: -40, 0, 40, 80 -> clipped positives at 0..40, 40..80, 80..100
    // (the -40..0 tile has zero overlap and is dropped); y intervals: -40, 0,
    // 40 -> 0..40, 40..80 -> 3 * 2 = 6 tiles.
    assert_eq!(rows.len(), 6 * BG_GEOMETRY_STRIDE_FLOATS);
    for i in 0..6 {
        let r = row(&rows, i);
        assert_eq!(r[BG_GEOMETRY_OFF_TILE_INDEX], i as f32);
        assert_eq!(r[BG_GEOMETRY_OFF_TILE_COUNT], 6.0);
        assert_eq!(r[BG_GEOMETRY_OFF_FLAGS], BG_GEOMETRY_FLAG_CLIP_TEXT as f32);
    }
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn budget_exceeded_summary_row_sets_keep_legacy_and_budget_flags() {
    let mut layer = base_layer();
    layer.size_kind = BG_SIZE_EXPLICIT;
    layer.size_x = len(1, 1.0);
    layer.size_y = len(1, 1.0);
    layer.repeat_x = BG_REPEAT_REPEAT;
    layer.repeat_y = BG_REPEAT_REPEAT;
    layer.origin = BG_ORIGIN_BORDER_BOX;
    let (handle, _doc) = scene_with_layers(
        [0.0, 0.0, 4000.0, 4000.0],
        style_row(),
        vec![layer],
        |_| {},
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = geometry_rows(handle);
    assert_eq!(rows.len(), BG_GEOMETRY_STRIDE_FLOATS);
    let r = row(&rows, 0);
    assert_eq!(r[BG_GEOMETRY_OFF_TILE_COUNT], 0.0);
    assert_eq!(
        r[BG_GEOMETRY_OFF_FLAGS],
        (BG_GEOMETRY_FLAG_KEEP_LEGACY | BG_GEOMETRY_FLAG_TILE_BUDGET) as f32
    );
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn empty_geometry_summary_row_sets_empty_flag() {
    let mut layer = base_layer();
    layer.size_kind = BG_SIZE_EXPLICIT;
    layer.size_x = len(1, 0.0);
    layer.size_y = len(1, 40.0);
    layer.origin = BG_ORIGIN_BORDER_BOX;
    let (handle, _doc) = scene_with_layers(
        [0.0, 0.0, 100.0, 80.0],
        style_row(),
        vec![layer],
        |_| {},
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = geometry_rows(handle);
    assert_eq!(rows.len(), BG_GEOMETRY_STRIDE_FLOATS);
    let r = row(&rows, 0);
    assert_eq!(r[BG_GEOMETRY_OFF_TILE_COUNT], 0.0);
    assert_eq!(r[BG_GEOMETRY_OFF_FLAGS], BG_GEOMETRY_FLAG_EMPTY as f32);
    assert_rect(rect_at(r, BG_GEOMETRY_OFF_IMAGE_RECT), [0.0, 0.0, 0.0, 0.0], "empty image");
    wasm_abi::air_render_session_free(handle);
}

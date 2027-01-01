//! M206: Phase 4 render ABI v2 (feature `abi-v2`) — UST1 side tables, clip
//! table, draw map. Compiled only with `--features abi-v2`.
#![cfg(feature = "abi-v2")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::side_tables::{
    clip_table_width_texels, decode_side_tables, resolve_ust1_background_layers,
    resolve_ust1_clip_shape, resolve_ust1_gradient, resolve_ust1_transform, ClipTableBuilder,
    ResolvedClipShape, RowResolveError,
};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, BATCH_STRIDE_U32, INSTANCE_FLAG_CLIP_PATH, INSTANCE_FLAG_INSET_SHADOW,
    INSTANCE_FLAG_OUTER_SHADOW, INSTANCE_STRIDE_FLOATS, ITEM_MATRIX_STRIDE_FLOATS,
    ITEM_OFF_AUX_HANDLE, ITEM_OFF_BORDER_COLOR, ITEM_OFF_BORDER_WIDTH, ITEM_OFF_COLOR,
    ITEM_OFF_EXTRA, ITEM_OFF_FLAGS, ITEM_OFF_KIND, ITEM_OFF_NODE_ID, ITEM_OFF_RECT,
    ITEM_OFF_ROLE, ITEM_OFF_TEXT_STROKE_COLOR, ITEM_OFF_TEXT_STROKE_PRESENT,
    ITEM_OFF_TEXT_STROKE_WIDTH, ITEM_OFF_UV_RECT, ITEM_OFF_UV_RECT_PRESENT, ITEM_STRIDE_FLOATS,
    NODE_STRIDE_U32, ROLE_CODE_BACKGROUND, ROLE_CODE_BACKDROP_BLUR, ROLE_CODE_BORDER, ROLE_CODE_GRADIENT,
    ROLE_CODE_SHADOW, STATUS_INVALID_ARGUMENT, STATUS_INVALID_HANDLE, STATUS_OK,
    STATUS_PROTOCOL_ERROR, STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32, TRANSFORM_STRIDE_U32,
};
use audit_ust1::{
    encode as ust1_encode, encode_canonical as ust1_encode_canonical, Axis, BackgroundLayer,
    BackgroundLayersRow, ClipPoint, ClipShapeRow, FilterRow, FilterStep, GradientRow, GradientStop,
    GridTracksRow, ImagesRow, Length, ShadowLayer, ShadowsRow, SideTables, TableStylesRow,
    TextExtrasRow, TrackNode, TransformRow as UstTransformRow, Ust1Document,
};

// ---------------------------------------------------------------------------
// Fixture helpers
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

fn unset_len() -> Length {
    Length::unset()
}

fn unset_axis() -> Axis {
    Axis::unset()
}

fn style_row() -> Vec<u32> {
    vec![0u32; STYLE_STRIDE_U32]
}

fn with_bg(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[89 + i] = f32w(rgba[i]);
    }
    row
}

fn with_grad_ref(mut row: Vec<u32>, id: u32) -> Vec<u32> {
    row[108] = id;
    row
}

fn with_transform_ref(mut row: Vec<u32>, id: u32) -> Vec<u32> {
    row[110] = id;
    row
}

fn with_clip_ref(mut row: Vec<u32>, id: u32) -> Vec<u32> {
    row[111] = id;
    row
}

fn with_side_word(mut row: Vec<u32>, word: usize, value: u32) -> Vec<u32> {
    row[word] = value;
    row
}

fn with_shadow_ref(row: Vec<u32>, id: u32) -> Vec<u32> {
    with_side_word(row, 109, id)
}

fn with_bg_layers_ref(row: Vec<u32>, id: u32) -> Vec<u32> {
    with_side_word(row, 114, id)
}

fn with_border(mut row: Vec<u32>, width: f32, style: u32, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[35 + i * 2] = 1;
        row[36 + i * 2] = f32w(width);
        row[97 + i] = f32w(rgba[i]);
    }
    row[86] = style;
    row
}

fn with_radius(mut row: Vec<u32>, radius: f32) -> Vec<u32> {
    for i in 0..4 {
        row[101 + i] = f32w(radius);
    }
    row
}

fn with_opacity(mut row: Vec<u32>, opacity: f32) -> Vec<u32> {
    row[83] = 1;
    row[84] = f32w(opacity);
    row
}

fn items_f32(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_item_count(handle) as usize;
    read_f32_bits(wasm_abi::air_render_items_ptr(handle), count * ITEM_STRIDE_FLOATS)
        .into_iter()
        .map(f32::from_bits)
        .collect()
}

fn item_row(items: &[f32], index: usize) -> &[f32] {
    &items[index * ITEM_STRIDE_FLOATS..(index + 1) * ITEM_STRIDE_FLOATS]
}

fn shadow_layer(
    offset_x: f32,
    offset_y: f32,
    blur: f32,
    spread: f32,
    color: [f32; 4],
    inset: bool,
) -> ShadowLayer {
    ShadowLayer {
        offset_x,
        offset_y,
        blur,
        spread,
        color,
        inset,
    }
}

fn shadow_row(target: u32, box_layers: u32, text_layers: u32, layers: Vec<ShadowLayer>) -> ShadowsRow {
    ShadowsRow {
        target,
        box_layers,
        text_layers,
        layers,
    }
}

fn bg_layer(kind: u32, gradient_ref: u32, image_ref: u32) -> BackgroundLayer {
    BackgroundLayer {
        kind,
        color: [0.0, 0.0, 0.0, 0.0],
        gradient_ref,
        image_ref,
        size_kind: 0,
        size_x: unset_len(),
        size_y: unset_len(),
        position_x: unset_axis(),
        position_y: unset_axis(),
        repeat_x: 0,
        repeat_y: 0,
        clip: 0,
        origin: 0,
        attachment: 0,
    }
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
    if let Some(r) = rect {
        row[7] = 1;
        for i in 0..4 {
            row[8 + i] = f32w(r[i]);
        }
    }
    row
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

fn set_side_tables(handle: u32, words: &[u32]) -> u32 {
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

fn read_u32s(ptr: *const u32, count: usize) -> Vec<u32> {
    if count == 0 {
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(ptr, count).to_vec() }
}

fn read_f32_bits(ptr: *const f32, count: usize) -> Vec<u32> {
    if count == 0 {
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(ptr, count) }
        .iter()
        .map(|v| v.to_bits())
        .collect()
}

fn items_of(handle: u32) -> Vec<u32> {
    let count = wasm_abi::air_render_item_count(handle) as usize;
    read_f32_bits(wasm_abi::air_render_items_ptr(handle), count * ITEM_STRIDE_FLOATS)
}

fn matrices_of(handle: u32) -> Vec<u32> {
    let count = wasm_abi::air_render_item_count(handle) as usize;
    read_f32_bits(
        wasm_abi::air_render_item_matrices_ptr(handle),
        count * ITEM_MATRIX_STRIDE_FLOATS,
    )
}

fn instances_of(handle: u32) -> Vec<u32> {
    let count = wasm_abi::air_render_instance_count(handle) as usize;
    read_f32_bits(
        wasm_abi::air_render_instances_ptr(handle),
        count * INSTANCE_STRIDE_FLOATS,
    )
}

fn batches_of(handle: u32) -> Vec<u32> {
    let count = wasm_abi::air_render_batch_count(handle) as usize;
    read_u32s(wasm_abi::air_render_batches_ptr(handle), count * BATCH_STRIDE_U32)
}

fn grad_table_of(handle: u32) -> (u32, u32, u32, u32, u32, u32, Vec<u32>) {
    let len = wasm_abi::air_render_grad_table_len(handle);
    (
        wasm_abi::air_render_grad_table_present(handle),
        len,
        wasm_abi::air_render_grad_table_width(handle),
        wasm_abi::air_render_grad_table_stop_count(handle),
        wasm_abi::air_render_grad_table_used_texels(handle),
        wasm_abi::air_render_grad_table_version(handle),
        read_f32_bits(wasm_abi::air_render_grad_table_ptr(handle), len as usize),
    )
}

fn clip_table_of(handle: u32) -> (u32, u32, u32, Vec<u32>) {
    let len = wasm_abi::air_render_clip_table_len(handle);
    (
        len,
        wasm_abi::air_render_clip_table_width(handle),
        wasm_abi::air_render_clip_table_height(handle),
        read_f32_bits(wasm_abi::air_render_clip_table_ptr(handle), len as usize),
    )
}

fn draw_map_of(handle: u32) -> (u32, Vec<u32>) {
    let count = wasm_abi::air_render_draw_item_count(handle);
    (
        count,
        read_u32s(wasm_abi::air_render_draw_items_ptr(handle), count as usize),
    )
}

#[derive(Debug, PartialEq)]
struct Snapshot {
    items: Vec<u32>,
    matrices: Vec<u32>,
    instances: Vec<u32>,
    batches: Vec<u32>,
    grad: (u32, u32, u32, u32, u32, u32, Vec<u32>),
    clip: (u32, u32, u32, Vec<u32>),
    draw: (u32, Vec<u32>),
}

fn snapshot(handle: u32) -> Snapshot {
    Snapshot {
        items: items_of(handle),
        matrices: matrices_of(handle),
        instances: instances_of(handle),
        batches: batches_of(handle),
        grad: grad_table_of(handle),
        clip: clip_table_of(handle),
        draw: draw_map_of(handle),
    }
}

fn doc(tables: SideTables) -> Ust1Document {
    Ust1Document {
        style_count: 0,
        strings: Vec::new(),
        tables,
    }
}

fn empty_tables() -> SideTables {
    SideTables::default()
}

fn words_from_bytes(bytes: &[u8]) -> Vec<u32> {
    assert_eq!(bytes.len() % 4, 0);
    bytes
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

fn bytes_from_words(words: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(words.len() * 4);
    for w in words {
        out.extend_from_slice(&w.to_le_bytes());
    }
    out
}

fn stream(doc: &Ust1Document) -> Vec<u32> {
    words_from_bytes(&ust1_encode(doc).expect("ust1 encode"))
}

fn canonical_stream(doc: &Ust1Document) -> Vec<u32> {
    words_from_bytes(&ust1_encode_canonical(doc).expect("ust1 canonical encode"))
}

/// Recompute the UST1 FNV-1a checksum after a targeted header/row mutation so
/// the decoder reaches the mutation's own validation step.
fn rechecksum(words: &mut [u32]) {
    words[14] = 0;
    let bytes = bytes_from_words(words);
    let checksum = audit_ust1::compute_checksum(&bytes).expect("checksum");
    words[14] = checksum;
}

fn linear_gradient_row(angle_deg: f32, repeating: bool, stops: Vec<GradientStop>) -> GradientRow {
    GradientRow {
        kind: if repeating { 4 } else { 1 },
        angle: len(1, angle_deg),
        center_x: unset_len(),
        center_y: unset_len(),
        end_x: unset_len(),
        end_y: unset_len(),
        shape: 0,
        size_kind: 0,
        size_x: unset_len(),
        size_y: unset_len(),
        stops,
    }
}

fn stop(unit: u32, value: f32, color: [f32; 4]) -> GradientStop {
    GradientStop {
        offset: len(unit, value),
        color,
    }
}

fn radial_default_row(repeating: bool, stops: Vec<GradientStop>) -> GradientRow {
    GradientRow {
        kind: if repeating { 5 } else { 2 },
        angle: unset_len(),
        center_x: len(2, 50.0),
        center_y: len(2, 50.0),
        end_x: unset_len(),
        end_y: unset_len(),
        shape: 2,
        size_kind: 4,
        size_x: unset_len(),
        size_y: unset_len(),
        stops,
    }
}

fn transform_row(
    matrix: [f32; 6],
    origin_x: Length,
    origin_y: Length,
    tx: f32,
    ty: f32,
    cx: f32,
    cy: f32,
) -> UstTransformRow {
    UstTransformRow {
        matrix,
        origin_x,
        origin_y,
        origin_z: unset_len(),
        translate_percent_x: tx,
        translate_percent_y: ty,
        translate_percent_cross_x: cx,
        translate_percent_cross_y: cy,
        perspective: unset_len(),
    }
}

fn polygon_row(fill_rule: u32, points: Vec<(Length, Length)>, ref_box: [f32; 4]) -> ClipShapeRow {
    ClipShapeRow {
        kind: 1,
        fill_rule,
        points: points
            .into_iter()
            .map(|(x, y)| ClipPoint { x, y })
            .collect(),
        inset_top: unset_len(),
        inset_right: unset_len(),
        inset_bottom: unset_len(),
        inset_left: unset_len(),
        round_horizontal: Vec::new(),
        round_vertical: Vec::new(),
        radius: unset_axis(),
        radius_x: unset_axis(),
        radius_y: unset_axis(),
        position_x: unset_axis(),
        position_y: unset_axis(),
        ref_box_x: ref_box[0],
        ref_box_y: ref_box[1],
        ref_box_w: ref_box[2],
        ref_box_h: ref_box[3],
    }
}

/// Legacy 20-word transform row mirroring `SceneBuilder.addTransform`.
#[allow(clippy::too_many_arguments)]
fn legacy_transform_row(
    matrix: [f32; 6],
    pct_w: [f32; 2],
    pct_h: [f32; 2],
    origin: Option<(u32, f32, u32, f32)>,
) -> [u32; TRANSFORM_STRIDE_U32] {
    let mut row = [0u32; TRANSFORM_STRIDE_U32];
    for i in 0..6 {
        row[i] = f32w(matrix[i]);
    }
    row[6] = f32w(pct_w[0]);
    row[7] = f32w(pct_w[1]);
    row[8] = f32w(pct_h[0]);
    row[9] = f32w(pct_h[1]);
    if let Some((xu, xv, yu, yv)) = origin {
        row[10] = 1; // ORIGIN_PRESENT
        row[11] = xu;
        row[12] = f32w(xv);
        row[13] = yu;
        row[14] = f32w(yv);
    }
    row
}

/// Legacy 32-word gradient row + 8-word stop rows mirroring
/// `SceneBuilder.addGradient` for the subset used by these tests.
fn legacy_linear_gradient(
    repeating: bool,
    angle: f32,
    stops: &[(Option<f32>, [f32; 4])],
) -> (Vec<u32>, Vec<u32>) {
    let mut row = vec![0u32; kernel::GRADIENT_STRIDE_U32];
    row[0] = 0; // linear
    row[1] = if repeating { 1 } else { 0 };
    row[2] = f32w(angle);
    row[3] = f32w(f32::NAN);
    row[4] = f32w(f32::NAN);
    row[5] = f32w(f32::NAN);
    row[6] = f32w(f32::NAN);
    row[7] = f32w(f32::NAN);
    row[8] = 0;
    row[9] = stops.len() as u32;
    row[10] = 0;
    let mut stop_rows = Vec::with_capacity(stops.len() * kernel::GRADIENT_STOP_STRIDE_U32);
    for (offset, color) in stops {
        let mut srow = vec![0u32; kernel::GRADIENT_STOP_STRIDE_U32];
        srow[0] = f32w(offset.unwrap_or(f32::NAN));
        for i in 0..4 {
            srow[1 + i] = f32w(color[i]);
        }
        stop_rows.extend_from_slice(&srow);
    }
    (row, stop_rows)
}

fn legacy_radial_gradient(
    repeating: bool,
    stops: &[(Option<f32>, [f32; 4])],
) -> (Vec<u32>, Vec<u32>) {
    let mut row = vec![0u32; kernel::GRADIENT_STRIDE_U32];
    row[0] = 1; // radial
    row[1] = if repeating { 1 } else { 0 };
    for i in 2..8 {
        row[i] = f32w(f32::NAN);
    }
    row[8] = 0;
    row[9] = stops.len() as u32;
    row[10] = 0;
    let mut stop_rows = Vec::with_capacity(stops.len() * kernel::GRADIENT_STOP_STRIDE_U32);
    for (offset, color) in stops {
        let mut srow = vec![0u32; kernel::GRADIENT_STOP_STRIDE_U32];
        srow[0] = f32w(offset.unwrap_or(f32::NAN));
        for i in 0..4 {
            srow[1 + i] = f32w(color[i]);
        }
        stop_rows.extend_from_slice(&srow);
    }
    (row, stop_rows)
}

// ---------------------------------------------------------------------------
// UST1 decode / negative matrix
// ---------------------------------------------------------------------------

#[test]
fn decode_non_canonical_stream_with_all_tables_and_pool() {
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    tables.shadows.push(ShadowsRow {
        target: 1,
        box_layers: 0,
        text_layers: 0,
        layers: vec![ShadowLayer {
            offset_x: 1.0,
            offset_y: 2.0,
            blur: 3.0,
            spread: 0.0,
            color: [0.0, 0.0, 0.0, 0.5],
            inset: false,
        }],
    });
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 10.0, 5.0],
        len(1, 4.0),
        len(2, 25.0),
        10.0,
        0.0,
        0.0,
        5.0,
    ));
    tables.clip_shapes.push(polygon_row(
        2,
        vec![
            (len(1, 10.0), len(1, 0.0)),
            (len(2, 100.0), len(1, 0.0)),
            (len(2, 50.0), len(2, 100.0)),
        ],
        [20.0, 30.0, 100.0, 50.0],
    ));
    tables.filters.push(FilterRow {
        steps: vec![FilterStep {
            kind: 1,
            value: 2.0,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 0.0],
        }],
    });
    tables.backdrop_filters.push(FilterRow {
        steps: vec![FilterStep {
            kind: 1,
            value: 2.0,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 0.0],
        }],
    });
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![BackgroundLayer {
            kind: 1,
            color: [0.0, 0.0, 0.0, 1.0],
            gradient_ref: 0,
            image_ref: 0,
            size_kind: 0,
            size_x: unset_len(),
            size_y: unset_len(),
            position_x: unset_axis(),
            position_y: unset_axis(),
            repeat_x: 0,
            repeat_y: 0,
            clip: 0,
            origin: 0,
            attachment: 0,
        }],
    });
    tables.grid_tracks.push(GridTracksRow {
        axis: 1,
        tracks: vec![TrackNode::simple(1)],
        ..Default::default()
    });
    tables.text_extras.push(TextExtrasRow::default());
    tables.table_styles.push(TableStylesRow::default());
    tables.images.push(ImagesRow {
        resource_id: 1,
        intrinsic_width: 10.0,
        intrinsic_height: 20.0,
        object_fit: 0,
        object_position_x: unset_axis(),
        object_position_y: unset_axis(),
    });
    let document = Ust1Document {
        style_count: 7,
        strings: vec!["https://example.invalid/a.png".to_string()],
        tables,
    };
    let words = stream(&document);
    assert_eq!(words[4] & 1, 0, "encoder emits non-canonical stream");
    assert_eq!(words[4] & 2, 2, "string pool flag set");

    let decoded = decode_side_tables(&words).expect("decodes");
    let counts = decoded.document.tables.row_counts();
    assert_eq!(counts.len(), 12);
    assert_eq!(counts[0], 1); // gradients
    assert_eq!(counts[1], 1); // shadows
    assert_eq!(counts[2], 1); // transforms
    assert_eq!(counts[3], 1); // clipShapes
    assert_eq!(counts[4], 1); // filters
    assert_eq!(counts[5], 1); // backdropFilters
    assert_eq!(counts[6], 1); // backgroundLayers
    assert_eq!(counts[7], 1); // gridTracks
    assert_eq!(counts[8], 0); // animations
    assert_eq!(counts[9], 1); // textExtras
    assert_eq!(counts[10], 1); // tableStyles
    assert_eq!(counts[11], 1); // images
    assert_eq!(decoded.document.style_count, 7);
    assert_eq!(decoded.document.strings, vec!["https://example.invalid/a.png"]);
    assert_eq!(decoded.document.tables.images[0].resource_id, 1);
}

#[test]
fn negative_matrix_rejects_malformed_and_canonical_streams() {
    let mut tables = empty_tables();
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    ));
    tables.gradients.push(linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    let document = doc(tables);
    let valid = stream(&document);
    assert!(decode_side_tables(&valid).is_ok());

    // Empty stream.
    assert_eq!(decode_side_tables(&[]), Err("ust1-empty-stream"));

    // Bad magic.
    let mut bad = valid.clone();
    bad[0] = 0x1234_5678;
    assert_eq!(decode_side_tables(&bad), Err("ust1-bad-magic"));

    // Canonical streams are rejected (row ids would not align).
    let canonical = canonical_stream(&document);
    assert_ne!(canonical[4] & 1, 0);
    assert_eq!(decode_side_tables(&canonical), Err("ust1-canonical-stream"));

    // Unsupported version / schema revs / style schema rev / flags.
    for (word, value, expected) in [
        (1usize, 2u32, "ust1-unsupported-version"),
        (2, 2, "ust1-unsupported-schema-rev"),
        (3, 2, "ust1-unsupported-style-schema-rev"),
        (4, 1 << 7, "ust1-unknown-flags"),
    ] {
        let mut bad = valid.clone();
        bad[word] = value;
        assert_eq!(decode_side_tables(&bad), Err(expected), "word {word}");
    }

    // Reserved words non-zero.
    for word in [13usize, 15] {
        let mut bad = valid.clone();
        bad[word] = 1;
        assert_eq!(decode_side_tables(&bad), Err("ust1-reserved-word-nonzero"));
    }

    // totalWords mismatch.
    let mut bad = valid.clone();
    bad[5] += 1;
    assert_eq!(decode_side_tables(&bad), Err("ust1-total-words-mismatch"));

    // Checksum mismatch (flip checksum word).
    let mut bad = valid.clone();
    bad[14] ^= 0xffff_ffff;
    assert_eq!(decode_side_tables(&bad), Err("ust1-checksum-mismatch"));

    // Truncation: drop trailing words (header totalWords then mismatches).
    let mut bad = valid.clone();
    bad.pop();
    assert_eq!(decode_side_tables(&bad), Err("ust1-total-words-mismatch"));

    // Header/directory mutations with valid checksums.
    let with_checksum = |mutate: &dyn Fn(&mut [u32])| {
        let mut bad = valid.clone();
        mutate(&mut bad);
        rechecksum(&mut bad);
        decode_side_tables(&bad)
    };
    assert_eq!(
        with_checksum(&|w| w[7] = 11),
        Err("ust1-bad-table-count")
    );
    assert_eq!(
        with_checksum(&|w| w[11] = 17),
        Err("ust1-bad-table-dir-offset")
    );
    assert_eq!(
        with_checksum(&|w| w[12] = 71),
        Err("ust1-bad-table-dir-words")
    );
    assert_eq!(
        with_checksum(&|w| w[16] = 1),
        Err("ust1-bad-table-kind")
    );
    assert_eq!(
        with_checksum(&|w| w[16 + 6 + 1] = 2),
        Err("ust1-unsupported-table-version")
    );
    assert_eq!(
        with_checksum(&|w| w[16 + 6 + 2] = 1),
        Err("ust1-unknown-field-mask")
    );
    assert_eq!(
        with_checksum(&|w| w[16 + 5] = 89),
        Err("ust1-rows-offset-mismatch")
    );
    // Row-level invalid enum with valid checksum.
    let offset = valid[16 + 5] as usize; // gradients rows offset
    let bad_enum = with_checksum(&|w| w[offset] = 9);
    assert_eq!(bad_enum, Err("ust1-invalid-enum"));
}

#[test]
fn set_side_tables_is_atomic_and_reports_typed_errors() {
    let handle = new_session();
    let mut tables = empty_tables();
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 10.0, 5.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    ));
    let good = stream(&doc(tables));

    // Null pointer with non-zero count -> invalid argument.
    assert_eq!(
        unsafe { wasm_abi::air_render_set_side_tables(handle, std::ptr::null(), 4) },
        STATUS_INVALID_ARGUMENT
    );
    // Over the 64 MiB cap -> invalid argument.
    let big = vec![0u32; 16];
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_side_tables(
                handle,
                big.as_ptr(),
                (audit_ust1::UST1_MAX_WORDS + 1) as u32,
            )
        },
        STATUS_INVALID_ARGUMENT
    );
    // Invalid handle.
    assert_eq!(set_side_tables(0, &good), STATUS_INVALID_HANDLE);

    assert_eq!(set_side_tables(handle, &good), STATUS_OK);
    assert_eq!(protocol_error(handle), "");

    // Failed replacement keeps the previously staged valid tables.
    let mut bad = good.clone();
    bad[0] = 0;
    assert_eq!(set_side_tables(handle, &bad), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "ust1-bad-magic");
    let canonical = canonical_stream(&doc(empty_tables()));
    assert_eq!(set_side_tables(handle, &canonical), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "ust1-canonical-stream");
    // Empty stream.
    assert_eq!(set_side_tables(handle, &[]), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "ust1-empty-stream");

    // Previously staged tables still decode/use after failures: build a plan
    // referencing transform row 1.
    let nodes = node(-1, 0, 0, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 40.0, 20.0]));
    let styles = with_transform_ref(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]), 1);
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let instances = read_f32_bits(wasm_abi::air_render_instances_ptr(handle), INSTANCE_STRIDE_FLOATS);
    // Matrix tx = 10, ty = 5 (no pct/origin).
    assert_eq!(f32::from_bits(instances[8]), 10.0);
    assert_eq!(f32::from_bits(instances[9]), 5.0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn js_encoded_ust1_fixture_decodes_and_resolves() {
    // Exact word stream produced by the JS codec (`encodeUst1` in
    // `src/air-contracts/ust1-codec.mjs`): one linear gradient, one transform,
    // one polygon clip shape, no strings, 213 words.
    // flags(word 4) = 0 (non-canonical), totalWords(word 5) = 213,
    // gridTracks fieldMask(word 60) = 7 (canonical base mask for 0 rows).
    const JS_FIXTURE: [u32; 213] = [
        827609941, 1, 1, 1, 0, 213, 0, 12, 0, 0, 0, 16, 72, 0, 2170858080, 0,
        0, 1, 0, 0, 1, 88, 1, 1, 0, 0, 0, 127, 2, 1, 0, 0,
        1, 127, 3, 1, 0, 0, 1, 149, 4, 1, 0, 0, 0, 213, 5, 1,
        0, 0, 0, 213, 6, 1, 0, 0, 0, 213, 7, 1, 7, 0, 0, 213,
        8, 1, 0, 0, 0, 213, 9, 1, 1, 0, 0, 213, 10, 1, 0, 0,
        0, 213, 11, 1, 0, 0, 0, 213, 1, 1, 1119092736, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        2, 2, 0, 0, 1065353216, 0, 0, 1065353216, 2, 1120403456, 0, 0, 0, 1065353216, 1065353216, 1065353216,
        0, 0, 1065353216, 1092616192, 1084227584, 1, 1082130432, 0, 2, 1103626240, 0, 0, 0, 0, 1092616192, 0,
        0, 1084227584, 0, 0, 0, 1, 2, 3, 1, 1092616192, 0, 1, 0, 0, 2, 1120403456,
        0, 1, 0, 0, 2, 1112014848, 0, 2, 1120403456, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 1101004800, 1106247680, 1120403456, 1112014848,
    ];
    assert_eq!(JS_FIXTURE.len(), 213);
    let decoded = decode_side_tables(&JS_FIXTURE).expect("JS-encoded stream decodes");
    assert_eq!(decoded.document.tables.gradients.len(), 1);
    assert_eq!(decoded.document.tables.transforms.len(), 1);
    assert_eq!(decoded.document.tables.clip_shapes.len(), 1);

    // Resolve the JS-encoded rows and pin the mapped values.
    let transform = resolve_ust1_transform(&decoded.document.tables.transforms[0]).unwrap();
    assert_eq!(transform.matrix, [1.0, 0.0, 0.0, 1.0, 10.0, 5.0]);
    // pctW = [translatePercentX, translatePercentCrossY] = [10, 5],
    // pctH = [translatePercentCrossX, translatePercentY] = [0, 0].
    assert_eq!(transform.pct_w, [10.0, 5.0]);
    assert_eq!(transform.pct_h, [0.0, 0.0]);
    assert!(transform.baked_shift.is_none());
    let resolved = transform.resolve_matrix(100.0, 40.0);
    // tx += (10*100 + 0*40)/100 = 10 -> 20; ty += (5*100 + 0*40)/100 = 5 -> 10.
    assert_eq!(resolved[4], 20.0);
    assert_eq!(resolved[5], 10.0);
    assert_eq!(transform.resolve_origin_px(100.0, 40.0), Some([4.0, 10.0]));

    let gradient = resolve_ust1_gradient(&decoded.document.tables.gradients[0]).unwrap();
    assert_eq!(gradient.kind, kernel::gradient::GradientKind::Linear);
    assert_eq!(gradient.angle, 90.0);
    assert!(!gradient.repeating);
    assert_eq!(gradient.stops.len(), 2);
    assert_eq!(gradient.stops[0].offset, 0.0);
    assert_eq!(gradient.stops[0].color, [1.0, 0.0, 0.0, 1.0]);
    assert_eq!(gradient.stops[1].offset, 1.0);
    assert_eq!(gradient.stops[1].color, [0.0, 0.0, 1.0, 1.0]);

    let clip = resolve_ust1_clip_shape(&decoded.document.tables.clip_shapes[0]).unwrap();
    assert_eq!(
        clip,
        ResolvedClipShape::Polygon {
            even_odd: true,
            points: vec![[30.0, 30.0], [120.0, 30.0], [70.0, 80.0]],
        }
    );
}

// ---------------------------------------------------------------------------
// Transform parity: UST1 rows vs legacy 20-word rows
// ---------------------------------------------------------------------------

#[test]
fn transform_ust1_rows_match_legacy_transform_rows() {
    let cases: Vec<(UstTransformRow, [u32; TRANSFORM_STRIDE_U32])> = vec![
        // Pure matrix + pct translate across both axes.
        (
            transform_row(
                [1.0, 0.0, 0.0, 1.0, 3.0, 4.0],
                unset_len(),
                unset_len(),
                10.0,
                20.0,
                30.0,
                40.0,
            ),
            legacy_transform_row(
                [1.0, 0.0, 0.0, 1.0, 3.0, 4.0],
                [10.0, 40.0],
                [30.0, 20.0],
                None,
            ),
        ),
        // Rotate/scale matrix + px/percent origin.
        (
            transform_row(
                [0.5, 0.25, -0.25, 0.5, 1.5, -2.5],
                len(1, 4.0),
                len(2, 25.0),
                0.0,
                0.0,
                0.0,
                0.0,
            ),
            legacy_transform_row(
                [0.5, 0.25, -0.25, 0.5, 1.5, -2.5],
                [0.0, 0.0],
                [0.0, 0.0],
                Some((1, 4.0, 2, 25.0)),
            ),
        ),
        // Unset origin axes map like the legacy unresolved token (0 px).
        (
            transform_row(
                [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                len(3, 2.0),
                len(9, 3.0),
                0.0,
                0.0,
                0.0,
                0.0,
            ),
            legacy_transform_row(
                [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0],
                [0.0, 0.0],
                Some((6, 0.0, 6, 0.0)),
            ),
        ),
        // Default transform-origin tokens (50% / 50%) via unset(0).
        (
            transform_row(
                [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                len(2, 50.0),
                len(2, 50.0),
                0.0,
                0.0,
                0.0,
                0.0,
            ),
            legacy_transform_row(
                [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0],
                [0.0, 0.0],
                Some((2, 50.0, 2, 50.0)),
            ),
        ),
    ];

    let nodes = node(-1, 0, 0, 11, 0, u32::MAX, 0, Some([10.0, 20.0, 80.0, 40.0]));
    let styles: Vec<u32> = with_transform_ref(with_bg(style_row(), [0.2, 0.4, 0.6, 1.0]), 1);

    for (index, (ust_row, legacy_row)) in cases.iter().enumerate() {
        let ust_handle = new_session();
        set_basic(ust_handle, &nodes, &[], &styles);
        let mut tables = empty_tables();
        tables.transforms.push(ust_row.clone());
        let words = stream(&doc(tables));
        assert_eq!(set_side_tables(ust_handle, &words), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(ust_handle), STATUS_OK);

        let legacy_handle = new_session();
        set_basic(legacy_handle, &nodes, &[], &styles);
        assert_eq!(
            unsafe {
                wasm_abi::air_render_set_transforms(
                    legacy_handle,
                    legacy_row.as_ptr(),
                    TRANSFORM_STRIDE_U32 as u32,
                )
            },
            STATUS_OK
        );
        assert_eq!(wasm_abi::air_render_build(legacy_handle), STATUS_OK);

        assert_eq!(
            snapshot(ust_handle),
            snapshot(legacy_handle),
            "case {index} UST1 transform must match legacy transform rows"
        );
        assert_eq!(items_of(ust_handle).len(), ITEM_STRIDE_FLOATS);
        wasm_abi::air_render_session_free(ust_handle);
        wasm_abi::air_render_session_free(legacy_handle);
    }
}

#[test]
fn transform_ust1_edge_cases_fail_closed() {
    let nodes = node(-1, 0, 0, 21, 0, u32::MAX, 0, Some([0.0, 0.0, 50.0, 30.0]));
    let styles = with_transform_ref(style_row(), 1);

    // originZ present -> 3D unsupported (feature 3).
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    let mut row = transform_row(
        [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    );
    row.origin_z = len(1, 5.0);
    tables.transforms.push(row);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_TRANSFORM_TABLE);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 21);
    wasm_abi::air_render_session_free(handle);

    // perspective present -> 3D unsupported (feature 3).
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    let mut row = transform_row(
        [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    );
    row.perspective = len(1, 500.0);
    tables.transforms.push(row);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_TRANSFORM_TABLE);
    wasm_abi::air_render_session_free(handle);

    // One-sided origin -> protocol transform-origin-invalid.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        len(1, 4.0),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "transform-origin-invalid");
    wasm_abi::air_render_session_free(handle);

    // Out-of-range transform ref.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_transform_ref(style_row(), 2));
    let mut tables = empty_tables();
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "transform-ref-out-of-range");
    wasm_abi::air_render_session_free(handle);

    // Transform ref with an empty UST1 transforms table keeps feature 3.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side_tables(handle, &stream(&doc(empty_tables()))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_TRANSFORM_TABLE);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 21);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// Gradient parity: UST1 rows vs legacy 32-word rows
// ---------------------------------------------------------------------------

#[test]
fn gradient_ust1_rows_match_legacy_gradient_rows() {
    let nodes = node(-1, 0, 0, 31, 0, u32::MAX, 0, Some([10.0, 20.0, 100.0, 50.0]));
    let styles = with_grad_ref(style_row(), 1);

    // Linear repeating gradient with mixed explicit/omitted stop offsets.
    let ust_stops = vec![
        stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
        stop(0, 0.0, [0.0, 1.0, 0.0, 0.5]),
        stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
    ];
    let legacy_stops = vec![
        (Some(0.0f32), [1.0f32, 0.0, 0.0, 1.0]),
        (None, [0.0f32, 1.0, 0.0, 0.5]),
        (Some(1.0f32), [0.0f32, 0.0, 1.0, 1.0]),
    ];
    for (angle, repeating) in [(90.0f32, false), (45.0, true)] {
        let ust_handle = new_session();
        set_basic(ust_handle, &nodes, &[], &styles);
        let mut tables = empty_tables();
        tables
            .gradients
            .push(linear_gradient_row(angle, repeating, ust_stops.clone()));
        assert_eq!(set_side_tables(ust_handle, &stream(&doc(tables))), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(ust_handle), STATUS_OK);

        let legacy_handle = new_session();
        set_basic(legacy_handle, &nodes, &[], &styles);
        let (row, stop_rows) = legacy_linear_gradient(repeating, angle, &legacy_stops);
        assert_eq!(
            unsafe {
                wasm_abi::air_render_set_gradients(
                    legacy_handle,
                    row.as_ptr(),
                    row.len() as u32,
                    stop_rows.as_ptr(),
                    stop_rows.len() as u32,
                )
            },
            STATUS_OK
        );
        assert_eq!(wasm_abi::air_render_build(legacy_handle), STATUS_OK);
        assert_eq!(
            snapshot(ust_handle),
            snapshot(legacy_handle),
            "linear gradient angle={angle} repeating={repeating}"
        );
        let grad = grad_table_of(ust_handle);
        assert_eq!(grad.0, 1);
        wasm_abi::air_render_session_free(ust_handle);
        wasm_abi::air_render_session_free(legacy_handle);
    }

    // Default-geometry radial gradient.
    let radial_ust_stops = vec![
        stop(2, 0.0, [1.0, 1.0, 1.0, 1.0]),
        stop(2, 100.0, [0.0, 0.0, 0.0, 1.0]),
    ];
    let radial_legacy_stops = vec![
        (Some(0.0f32), [1.0f32, 1.0, 1.0, 1.0]),
        (Some(1.0f32), [0.0f32, 0.0, 0.0, 1.0]),
    ];
    let ust_handle = new_session();
    set_basic(ust_handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables
        .gradients
        .push(radial_default_row(false, radial_ust_stops));
    assert_eq!(set_side_tables(ust_handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(ust_handle), STATUS_OK);

    let legacy_handle = new_session();
    set_basic(legacy_handle, &nodes, &[], &styles);
    let (row, stop_rows) = legacy_radial_gradient(false, &radial_legacy_stops);
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_gradients(
                legacy_handle,
                row.as_ptr(),
                row.len() as u32,
                stop_rows.as_ptr(),
                stop_rows.len() as u32,
            )
        },
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(legacy_handle), STATUS_OK);
    assert_eq!(snapshot(ust_handle), snapshot(legacy_handle));
    wasm_abi::air_render_session_free(ust_handle);
    wasm_abi::air_render_session_free(legacy_handle);
}

#[test]
fn gradient_ust1_unsupported_and_errors_fail_closed() {
    let nodes = node(-1, 0, 0, 41, 0, u32::MAX, 0, Some([0.0, 0.0, 60.0, 40.0]));
    let styles = with_grad_ref(style_row(), 1);

    let run = |row: audit_ust1::GradientRow| -> (u32, u32, String, i32) {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &styles);
        let mut tables = empty_tables();
        tables.gradients.push(row);
        assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
        let status = wasm_abi::air_render_build(handle);
        let feature = wasm_abi::air_render_unsupported_feature(handle);
        let err = protocol_error(handle);
        let node = wasm_abi::air_render_unsupported_node(handle);
        wasm_abi::air_render_session_free(handle);
        (status, feature, err, node)
    };

    // Conic gradient -> unsupported feature 1.
    let mut conic = linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    conic.kind = 3;
    let (status, feature, err, node) = run(conic);
    assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(feature, kernel::FEATURE_GRADIENT_TABLE);
    assert_eq!(node, 41);
    assert_eq!(err, "");

    // Unsupported radial center unit (em) -> unsupported feature 1.
    let mut radial = radial_default_row(
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    radial.center_x = len(3, 1.0);
    let (status, feature, _, node) = run(radial);
    assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(feature, kernel::FEATURE_GRADIENT_TABLE);
    assert_eq!(node, 41);

    // Angle in radians -> unsupported feature 1.
    let mut angle_rad = linear_gradient_row(
        1.5,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    angle_rad.angle = len(2, 1.5);
    let (status, feature, _, _) = run(angle_rad);
    assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(feature, kernel::FEATURE_GRADIENT_TABLE);

    // Linear (unit 8) stop offset -> unsupported feature 1.
    let mut linear_stop = linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    linear_stop.stops[1].offset = Length {
        unit: 8,
        value: 50.0,
        px_term: 10.0,
    };
    let (status, feature, _, _) = run(linear_stop);
    assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(feature, kernel::FEATURE_GRADIENT_TABLE);

    // Out-of-range gradient ref -> protocol error.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_grad_ref(style_row(), 2));
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "gradient-ref-out-of-range");
    wasm_abi::air_render_session_free(handle);

    // Empty UST1 gradients table with a gradient ref -> feature 1.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side_tables(handle, &stream(&doc(empty_tables()))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_GRADIENT_TABLE);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 41);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// Clip table payload + clip shape resolution
// ---------------------------------------------------------------------------

fn expected_polygon_row(points: &[[f32; 2]], even_odd: bool, width: usize) -> Vec<f32> {
    let mut row = vec![0.0f32; width * 4];
    row[0] = 1.0;
    row[1] = if even_odd { 1.0 } else { 0.0 };
    row[2] = points.len() as f32;
    for (i, p) in points.iter().enumerate() {
        let base = (1 + i * 2) * 4;
        row[base] = p[0];
        row[base + 1] = p[1];
    }
    row
}

#[test]
fn clip_table_matches_clip_shape_table_builder() {
    // Two elements: node 1 polygon (evenodd, 3 points), node 2 same shape
    // again (dedupe) and node 3 a circle. Item order:
    // box(node1), box(node2), box(node3).
    let nodes = {
        let mut v = Vec::new();
        v.extend_from_slice(&node(-1, 0, 3, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0])));
        v.extend_from_slice(&node(0, 0, 0, 2, 1, u32::MAX, 0, Some([0.0, 0.0, 30.0, 30.0])));
        v.extend_from_slice(&node(0, 0, 0, 3, 2, u32::MAX, 0, Some([40.0, 0.0, 30.0, 30.0])));
        v.extend_from_slice(&node(0, 0, 0, 4, 3, u32::MAX, 0, Some([70.0, 0.0, 30.0, 30.0])));
        v
    };
    let children = [1u32, 2, 3];
    let styles: Vec<u32> = [
        with_bg(style_row(), [0.5, 0.5, 0.5, 1.0]), // root, no clip
        with_clip_ref(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]), 1),
        with_clip_ref(with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]), 1),
        with_clip_ref(with_bg(style_row(), [0.0, 0.0, 1.0, 1.0]), 2),
    ]
    .concat();
    let mut tables = empty_tables();
    tables.clip_shapes.push(polygon_row(
        2,
        vec![
            (len(1, 10.0), len(1, 0.0)),
            (len(2, 100.0), len(1, 0.0)),
            (len(2, 50.0), len(2, 100.0)),
        ],
        [20.0, 30.0, 100.0, 50.0],
    ));
    let mut circle = ClipShapeRow {
        kind: 3,
        fill_rule: 0,
        points: Vec::new(),
        inset_top: unset_len(),
        inset_right: unset_len(),
        inset_bottom: unset_len(),
        inset_left: unset_len(),
        round_horizontal: Vec::new(),
        round_vertical: Vec::new(),
        radius: Axis {
            kind: 1,
            keyword: 0,
            unit: 1,
            value: 12.0,
            px_term: 0.0,
        },
        radius_x: unset_axis(),
        radius_y: unset_axis(),
        position_x: Axis {
            kind: 1,
            keyword: 5, // center
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        position_y: Axis {
            kind: 1,
            keyword: 5,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        ref_box_x: 0.0,
        ref_box_y: 0.0,
        ref_box_w: 30.0,
        ref_box_h: 20.0,
    };
    tables.clip_shapes.push(std::mem::take(&mut circle));

    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);

    // 4 items: root box + 3 child boxes.
    assert_eq!(wasm_abi::air_render_item_count(handle), 4);
    let items = items_of(handle);
    let flag_of = |item: usize| items[item * ITEM_STRIDE_FLOATS + kernel::ITEM_OFF_FLAGS];
    let aux_of = |item: usize| {
        f32::from_bits(items[item * ITEM_STRIDE_FLOATS + kernel::ITEM_OFF_AUX_HANDLE])
    };
    assert_eq!(f32::from_bits(flag_of(0)), 0.0);
    assert_eq!(aux_of(0), -1.0);
    // Nodes 1 and 2 dedupe onto slot 0; node 3's circle is slot 1.
    assert_eq!(f32::from_bits(flag_of(1)), INSTANCE_FLAG_CLIP_PATH as f32);
    assert_eq!(aux_of(1), 0.0);
    assert_eq!(f32::from_bits(flag_of(2)), INSTANCE_FLAG_CLIP_PATH as f32);
    assert_eq!(aux_of(2), 0.0);
    assert_eq!(f32::from_bits(flag_of(3)), INSTANCE_FLAG_CLIP_PATH as f32);
    assert_eq!(aux_of(3), 1.0);

    // Instances carry the clip slot in aParams.z and CLIP_PATH in aParams.w.
    let instances = instances_of(handle);
    for (item, slot) in [(1usize, 0.0f32), (2, 0.0), (3, 1.0)] {
        let base = item * INSTANCE_STRIDE_FLOATS + 20;
        assert_eq!(f32::from_bits(instances[base + 2]), slot);
        assert_eq!(
            f32::from_bits(instances[base + 3]),
            INSTANCE_FLAG_CLIP_PATH as f32
        );
    }
    // Batch word 5 has_clip_path = 1.
    let batches = batches_of(handle);
    assert_eq!(batches[5], 1);

    // Clip table payload: width = clipTableWidthTexelsForMaxPoints(3) = 129,
    // height = 2 (deduped shapes), len = width * height * 4 floats.
    let len = wasm_abi::air_render_clip_table_len(handle);
    let width = wasm_abi::air_render_clip_table_width(handle);
    let height = wasm_abi::air_render_clip_table_height(handle);
    assert_eq!(width, clip_table_width_texels(3));
    assert_eq!(width, 129);
    assert_eq!(height, 2);
    assert_eq!(len, 129 * 2 * 4);
    let data = read_f32_bits(
        wasm_abi::air_render_clip_table_ptr(handle),
        len as usize,
    );
    let data_f32: Vec<f32> = data.iter().map(|b| f32::from_bits(*b)).collect();
    let row_floats = 129 * 4;
    let expected_poly = expected_polygon_row(
        &[[30.0, 30.0], [120.0, 30.0], [70.0, 80.0]],
        true,
        129,
    );
    assert_eq!(&data_f32[..row_floats], &expected_poly[..]);
    // Circle row: kind 3, texel(1) = [centerX=15, centerY=10, radius=12, 0].
    let circle_row = &data_f32[row_floats..2 * row_floats];
    assert_eq!(circle_row[0], 3.0);
    assert_eq!(circle_row[1], 0.0);
    assert_eq!(circle_row[2], 0.0);
    assert_eq!(circle_row[3], 0.0);
    assert_eq!(&circle_row[4..8], &[15.0, 10.0, 12.0, 0.0]);
    assert!(circle_row[8..].iter().all(|v| *v == 0.0));

    // Draw map mirrors createDrawRenderPlan: identity over all 4 items.
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 4);
    assert_eq!(
        read_u32s(wasm_abi::air_render_draw_items_ptr(handle), 4),
        vec![0, 1, 2, 3]
    );
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn clip_shapes_resolution_matches_js_rules() {
    // Polygon % coordinates resolve against refBox width/height and add the
    // refBox origin; fillRule 2 -> evenodd, 0/1 -> nonzero.
    let poly = polygon_row(
        0,
        vec![
            (len(2, 0.0), len(2, 0.0)),
            (len(2, 100.0), len(2, 0.0)),
            (len(2, 50.0), len(2, 100.0)),
        ],
        [5.0, 6.0, 200.0, 100.0],
    );
    assert_eq!(
        resolve_ust1_clip_shape(&poly).unwrap(),
        ResolvedClipShape::Polygon {
            even_odd: false,
            points: vec![[5.0, 6.0], [205.0, 6.0], [105.0, 106.0]],
        }
    );

    // Inset with round radii: corner-overlap scaling clamp.
    let mut inset = ClipShapeRow {
        kind: 2,
        fill_rule: 0,
        points: Vec::new(),
        inset_top: len(1, 10.0),
        inset_right: len(1, 10.0),
        inset_bottom: len(1, 10.0),
        inset_left: len(1, 10.0),
        round_horizontal: vec![len(1, 40.0); 4],
        round_vertical: vec![len(1, 15.0); 4],
        radius: unset_axis(),
        radius_x: unset_axis(),
        radius_y: unset_axis(),
        position_x: unset_axis(),
        position_y: unset_axis(),
        ref_box_x: 100.0,
        ref_box_y: 50.0,
        ref_box_w: 60.0,
        ref_box_h: 40.0,
    };
    let resolved = resolve_ust1_clip_shape(&inset).unwrap();
    // inner = 40 x 20; horizontal sum 80 > 40 -> scale 0.5; vertical sum 30 > 20
    // -> scale 0.5 (min stays 0.5) -> radii 20 / 7.5.
    match resolved {
        ResolvedClipShape::Inset {
            rect,
            horizontal,
            vertical,
        } => {
            assert_eq!(rect, [110.0, 60.0, 40.0, 20.0]);
            assert_eq!(horizontal, [20.0; 4]);
            assert_eq!(vertical, [7.5; 4]);
        }
        other => panic!("expected inset, got {other:?}"),
    }

    // Inset with zero round lists -> zero radii.
    inset.round_horizontal.clear();
    inset.round_vertical.clear();
    match resolve_ust1_clip_shape(&inset).unwrap() {
        ResolvedClipShape::Inset {
            horizontal, vertical, ..
        } => {
            assert_eq!(horizontal, [0.0; 4]);
            assert_eq!(vertical, [0.0; 4]);
        }
        other => panic!("expected inset, got {other:?}"),
    }

    // Inset offsets exceeding the box normalize to the empty shape.
    inset.inset_left = len(1, 60.0);
    assert_eq!(resolve_ust1_clip_shape(&inset).unwrap(), kernel::side_tables::empty_clip_shape());

    // Circle percentage radius uses the diagonal percentage base
    // sqrt(w^2 + h^2) / sqrt(2); keyword radius uses min edge distance.
    let circle = ClipShapeRow {
        kind: 3,
        fill_rule: 0,
        points: Vec::new(),
        inset_top: unset_len(),
        inset_right: unset_len(),
        inset_bottom: unset_len(),
        inset_left: unset_len(),
        round_horizontal: Vec::new(),
        round_vertical: Vec::new(),
        radius: Axis {
            kind: 1,
            keyword: 0,
            unit: 2,
            value: 50.0,
            px_term: 0.0,
        },
        radius_x: unset_axis(),
        radius_y: unset_axis(),
        position_x: Axis {
            kind: 1,
            keyword: 5,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        position_y: Axis {
            kind: 1,
            keyword: 5,
            unit: 0,
            value: 0.0,
            px_term: 0.0,
        },
        ref_box_x: 10.0,
        ref_box_y: 20.0,
        ref_box_w: 100.0,
        ref_box_h: 100.0,
    };
    let diag = (100.0f64 * 100.0 + 100.0 * 100.0).sqrt() / std::f64::consts::SQRT_2;
    match resolve_ust1_clip_shape(&circle).unwrap() {
        ResolvedClipShape::Circle { center, radius } => {
            assert_eq!(center, [60.0, 70.0]);
            assert!((radius - diag * 0.5).abs() < 1e-12);
        }
        other => panic!("expected circle, got {other:?}"),
    }

    // Circle keyword radius farthest-corner.
    let mut circle_keyword = circle.clone();
    circle_keyword.radius = Axis {
        kind: 2,
        keyword: 4,
        unit: 0,
        value: 0.0,
        px_term: 0.0,
    };
    match resolve_ust1_clip_shape(&circle_keyword).unwrap() {
        ResolvedClipShape::Circle { radius, .. } => {
            // center is (50, 50) relative to refBox (100x100): farthest corner
            // distance is hypot(50, 50).
            assert!((radius - 50.0f64.hypot(50.0)).abs() < 1e-12);
        }
        other => panic!("expected circle, got {other:?}"),
    }

    // Zero radius circle normalizes to the sentinel empty shape.
    let mut zero_circle = circle.clone();
    zero_circle.radius.value = 0.0;
    assert_eq!(
        resolve_ust1_clip_shape(&zero_circle).unwrap(),
        ResolvedClipShape::Circle {
            center: [-1e9, -1e9],
            radius: 0.0,
        }
    );

    // Ellipse with per-axis keyword radii (closest-side).
    let mut ellipse = circle.clone();
    ellipse.kind = 4;
    ellipse.position_x = Axis {
        kind: 2,
        keyword: 0,
        unit: 1,
        value: 25.0,
        px_term: 0.0,
    };
    ellipse.position_y = Axis {
        kind: 2,
        keyword: 0,
        unit: 1,
        value: 10.0,
        px_term: 0.0,
    };
    ellipse.radius_x = Axis {
        kind: 2,
        keyword: 1,
        unit: 0,
        value: 0.0,
        px_term: 0.0,
    };
    ellipse.radius_y = Axis {
        kind: 2,
        keyword: 2,
        unit: 0,
        value: 0.0,
        px_term: 0.0,
    };
    match resolve_ust1_clip_shape(&ellipse).unwrap() {
        ResolvedClipShape::Ellipse {
            center,
            radius_x,
            radius_y,
        } => {
            assert_eq!(center, [35.0, 30.0]);
            // rx closest-side: min(25, 75) = 25; ry farthest-side: max(10, 90) = 90.
            assert_eq!(radius_x, 25.0);
            assert_eq!(radius_y, 90.0);
        }
        other => panic!("expected ellipse, got {other:?}"),
    }

    // Edge-offset position (right 10px) and linear length.
    let mut edge = circle.clone();
    edge.position_x = Axis {
        kind: 3,
        keyword: 2, // right
        unit: 1,
        value: 10.0,
        px_term: 0.0,
    };
    edge.radius = Axis {
        kind: 1,
        keyword: 0,
        unit: 8,
        value: 10.0,
        px_term: 5.0,
    };
    match resolve_ust1_clip_shape(&edge).unwrap() {
        ResolvedClipShape::Circle { center, radius } => {
            assert_eq!(center, [10.0 + 90.0, 20.0 + 50.0]);
            assert!((radius - (diag * 0.10 + 5.0)).abs() < 1e-12);
        }
        other => panic!("expected circle, got {other:?}"),
    }

    // Unsupported kinds / units / position kinds fail closed.
    // A kind-5 row without inset lengths stays fail-closed under `abi-v8`
    // too (the inset offsets are unset(0) -> unsupported); the abi-v8 slice
    // resolves populated rect()/xywh() rows (tests/abi_v8.rs).
    let mut rect_kind = poly.clone();
    rect_kind.kind = 5;
    assert_eq!(resolve_ust1_clip_shape(&rect_kind), Err(RowResolveError::Unsupported));
    #[cfg(not(feature = "abi-v8"))]
    {
        // `em` lengths need the abi-v8 clip context; without it they fail
        // closed as unsupported feature 4.
        let mut em_point = poly.clone();
        em_point.points[0].x = len(3, 2.0);
        assert_eq!(resolve_ust1_clip_shape(&em_point), Err(RowResolveError::Unsupported));
    }
    let mut unset_position = circle.clone();
    unset_position.position_x = unset_axis();
    assert_eq!(resolve_ust1_clip_shape(&unset_position), Err(RowResolveError::Unsupported));
    let mut zero_box = poly.clone();
    zero_box.ref_box_w = 0.0;
    assert_eq!(
        resolve_ust1_clip_shape(&zero_box),
        Err(RowResolveError::Protocol("clip-shape-invalid"))
    );
}

#[test]
fn clip_shapes_negative_and_draw_map_reset() {
    let nodes = node(-1, 0, 0, 51, 0, u32::MAX, 0, Some([0.0, 0.0, 50.0, 50.0]));
    let styles = with_clip_ref(with_bg(style_row(), [0.5, 0.5, 0.5, 1.0]), 1);

    // Clip ref with no side tables -> feature 4 (pre-abi-v2 fail-closed).
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_CLIP_SHAPE_TABLE);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 51);
    assert_eq!(wasm_abi::air_render_clip_table_len(handle), 0);
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Out-of-range clip ref -> protocol.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_clip_ref(style_row(), 2));
    let mut tables = empty_tables();
    tables.clip_shapes.push(polygon_row(
        0,
        vec![
            (len(1, 0.0), len(1, 0.0)),
            (len(1, 10.0), len(1, 0.0)),
            (len(1, 0.0), len(1, 10.0)),
        ],
        [0.0, 0.0, 50.0, 50.0],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "clip-shape-ref-out-of-range");
    assert_eq!(wasm_abi::air_render_clip_table_len(handle), 0);
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Unsupported clip kind (rect = 5) -> feature 4 node id.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    let mut row = polygon_row(
        0,
        vec![
            (len(1, 0.0), len(1, 0.0)),
            (len(1, 10.0), len(1, 0.0)),
            (len(1, 0.0), len(1, 10.0)),
        ],
        [0.0, 0.0, 50.0, 50.0],
    );
    row.kind = 5;
    row.points.clear();
    tables.clip_shapes.push(row);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_CLIP_SHAPE_TABLE);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 51);
    wasm_abi::air_render_session_free(handle);

    // A successful build followed by a failing build clears the clip table and
    // draw map (fail-closed outputs).
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.clip_shapes.push(polygon_row(
        0,
        vec![
            (len(1, 0.0), len(1, 0.0)),
            (len(1, 10.0), len(1, 0.0)),
            (len(1, 0.0), len(1, 10.0)),
        ],
        [0.0, 0.0, 50.0, 50.0],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_clip_table_len(handle), 129 * 4);
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 1);
    // Now break the style so the build fails.
    let mut bad_style = styles.clone();
    bad_style[0] = 9;
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_styles(handle, bad_style.as_ptr(), bad_style.len() as u32)
        },
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(wasm_abi::air_render_clip_table_len(handle), 0);
    assert_eq!(wasm_abi::air_render_clip_table_width(handle), 0);
    assert_eq!(wasm_abi::air_render_clip_table_height(handle), 0);
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// Legacy setter compatibility / precedence + unsupported families
// ---------------------------------------------------------------------------

#[test]
fn legacy_setters_override_ust1_slices_and_side_tables_resets_all() {
    let nodes = node(-1, 0, 0, 61, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 50.0]));
    let styles = with_transform_ref(
        with_bg(style_row(), [0.25, 0.5, 0.75, 1.0]),
        1,
    );
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);

    let mut tables = empty_tables();
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 11.0, 7.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let ust1_snapshot = snapshot(handle);
    let translation_of = |snap: &Snapshot| {
        let base = 8; // instance aMatLoc2 tx slot
        (
            f32::from_bits(snap.instances[base]),
            f32::from_bits(snap.instances[base + 1]),
        )
    };
    assert_eq!(translation_of(&ust1_snapshot), (11.0, 7.0));

    // Legacy set_transforms after set_side_tables replaces the transform slice.
    let legacy = legacy_transform_row(
        [1.0, 0.0, 0.0, 1.0, 21.0, 13.0],
        [0.0, 0.0],
        [0.0, 0.0],
        None,
    );
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_transforms(
                handle,
                legacy.as_ptr(),
                TRANSFORM_STRIDE_U32 as u32,
            )
        },
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let legacy_snapshot = snapshot(handle);
    assert_eq!(translation_of(&legacy_snapshot), (21.0, 13.0));
    assert_ne!(legacy_snapshot, ust1_snapshot);

    // set_side_tables replaces all slices again (clears legacy overrides).
    let mut tables = empty_tables();
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 11.0, 7.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(snapshot(handle), ust1_snapshot);

    // Legacy gradient override with UST1 transforms still active.
    let grad_style = with_grad_ref(
        with_transform_ref(style_row(), 1),
        1,
    );
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_styles(handle, grad_style.as_ptr(), grad_style.len() as u32)
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 11.0, 7.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    ));
    tables.gradients.push(linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    let (row, stop_rows) = legacy_linear_gradient(
        false,
        180.0,
        &[
            (Some(0.0f32), [0.0f32, 1.0, 0.0, 1.0]),
            (Some(1.0f32), [0.0f32, 0.0, 1.0, 1.0]),
        ],
    );
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_gradients(
                handle,
                row.as_ptr(),
                row.len() as u32,
                stop_rows.as_ptr(),
                stop_rows.len() as u32,
            )
        },
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let mixed = snapshot(handle);
    // Transform still comes from UST1 (11, 7); gradient table reflects the
    // legacy green stop list (angle 180).
    assert_eq!(translation_of(&mixed), (11.0, 7.0));
    let grad_len = wasm_abi::air_render_grad_table_len(handle) as usize;
    let grad_data = read_f32_bits(wasm_abi::air_render_grad_table_ptr(handle), grad_len);
    let first_color = [
        f32::from_bits(grad_data[0]),
        f32::from_bits(grad_data[1]),
        f32::from_bits(grad_data[2]),
        f32::from_bits(grad_data[3]),
    ];
    assert_eq!(first_color, [0.0, 1.0, 0.0, 1.0]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn unsupported_side_ref_families_keep_existing_feature_codes() {
    // Word 109 -> feature 2, words 112..119 -> features 5..12. They fail closed
    // with existing codes and the offending node id even while UST1 side
    // tables are staged.
    let base_nodes = node(-1, 0, 0, 71, 0, u32::MAX, 0, Some([0.0, 0.0, 40.0, 40.0]));
    for (word, feature) in [
        (109usize, 2u32),
        (112, 5),
        (113, 6),
        (114, 7),
        (115, 8),
        (116, 9),
        (117, 10),
        (118, 11),
        (119, 12),
    ] {
        let handle = new_session();
        let styles = with_side_word(style_row(), word, 1);
        set_basic(handle, &base_nodes, &[], &styles);
        assert_eq!(set_side_tables(handle, &stream(&doc(empty_tables()))), STATUS_OK);
        assert_eq!(
            wasm_abi::air_render_build(handle),
            STATUS_UNSUPPORTED_FEATURE,
            "word {word}"
        );
        assert_eq!(wasm_abi::air_render_unsupported_feature(handle), feature);
        assert_eq!(wasm_abi::air_render_unsupported_node(handle), 71);
        wasm_abi::air_render_session_free(handle);
    }
}

#[test]
fn sessions_are_isolated_and_abi_version_stays_three() {
    assert_eq!(wasm_abi::air_render_abi_version(), AIR_RENDER_ABI_VERSION);
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);

    let nodes = node(-1, 0, 0, 81, 0, u32::MAX, 0, Some([0.0, 0.0, 40.0, 40.0]));
    let styles = with_transform_ref(with_bg(style_row(), [0.2, 0.4, 0.6, 1.0]), 1);
    let a = new_session();
    let b = new_session();
    set_basic(a, &nodes, &[], &styles);
    set_basic(b, &nodes, &[], &styles);

    let mut tables = empty_tables();
    tables.transforms.push(transform_row(
        [1.0, 0.0, 0.0, 1.0, 9.0, 3.0],
        unset_len(),
        unset_len(),
        0.0,
        0.0,
        0.0,
        0.0,
    ));
    assert_eq!(set_side_tables(a, &stream(&doc(tables))), STATUS_OK);
    // Session B has no side tables: transform ref fails closed (feature 3).
    assert_eq!(wasm_abi::air_render_build(b), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(b), kernel::FEATURE_TRANSFORM_TABLE);
    // Session A builds fine and is unaffected by B's failure.
    assert_eq!(wasm_abi::air_render_build(a), STATUS_OK);
    assert_eq!(wasm_abi::air_render_clip_table_len(a), 0);
    assert_eq!(wasm_abi::air_render_draw_item_count(a), 1);

    // Freeing A does not disturb B.
    assert_eq!(wasm_abi::air_render_session_free(a), 1);
    assert_eq!(wasm_abi::air_render_session_free(a), 0);
    assert_eq!(wasm_abi::air_render_set_viewport(b, 10.0, 10.0, 1.0, 0.0, 0.0), STATUS_OK);
    assert_eq!(wasm_abi::air_render_session_free(b), 1);
}

#[test]
fn clip_table_builder_dynamic_width_and_empty() {
    // Empty builder -> None.
    let builder = ClipTableBuilder::new();
    assert!(builder.build().is_none());

    // 65-point polygon grows the capacity bucket to 128 -> width 257.
    let points: Vec<[f64; 2]> = (0..65).map(|i| [i as f64, i as f64]).collect();
    let mut builder = ClipTableBuilder::new();
    let slot = builder.add_shape(ResolvedClipShape::Polygon {
        even_odd: false,
        points,
    });
    assert_eq!(slot, 0);
    let table = builder.build().unwrap();
    assert_eq!(table.width, 257);
    assert_eq!(clip_table_width_texels(65), 257);
    assert_eq!(table.height, 1);
    assert_eq!(table.data.len(), 257 * 4);
    assert_eq!(table.data[0], 1.0);
    assert_eq!(table.data[2], 65.0);
    let last_vertex_base = (1 + 64 * 2) * 4;
    assert_eq!(table.data[last_vertex_base], 64.0);
    assert_eq!(table.data[last_vertex_base + 1], 64.0);

    // 4096 points -> max bucket width 8193.
    assert_eq!(clip_table_width_texels(4096), 8193);
}

// ---------------------------------------------------------------------------
// M210: Phase 4b — shadows (word 109) and backgroundLayers (word 114)
// ---------------------------------------------------------------------------

#[test]
fn shadow_ust1_rows_expand_outer_and_inset_items() {
    let nodes = node(-1, 0, 0, 81, 0, u32::MAX, 0, Some([20.0, 30.0, 120.0, 80.0]));
    let styles = with_opacity(
        with_radius(
            with_border(
                with_bg(style_row(), [0.25, 0.5, 0.75, 0.8]),
                3.0,
                1,
                [1.0, 0.0, 0.0, 0.9],
            ),
            6.0,
        ),
        0.5,
    );
    let styles = with_shadow_ref(styles, 1);

    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        1,
        0,
        0,
        vec![
            shadow_layer(4.0, 6.0, 8.0, 2.0, [1.0, 0.0, 0.0, 0.5], false),
            shadow_layer(1.0, 1.0, 2.0, 0.0, [0.0, 1.0, 0.0, 1.0], true),
            shadow_layer(-2.0, 3.0, 4.0, 1.0, [0.0, 0.0, 1.0, 0.75], true),
        ],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);

    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 4);
    // 0: outer shadow on the unexpanded element rect.
    let s0 = item_row(&items, 0);
    assert_eq!(s0[ITEM_OFF_KIND], 1.0);
    assert_eq!(s0[ITEM_OFF_ROLE], ROLE_CODE_SHADOW as f32);
    assert_eq!(s0[ITEM_OFF_NODE_ID], 81.0);
    assert_eq!(&s0[ITEM_OFF_RECT..ITEM_OFF_RECT + 4], &[20.0, 30.0, 120.0, 80.0]);
    assert_eq!(s0[ITEM_OFF_FLAGS], INSTANCE_FLAG_OUTER_SHADOW as f32);
    assert_eq!(s0[ITEM_OFF_AUX_HANDLE], 0.0);
    assert_eq!(&s0[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4], &[8.0, 2.0, 4.0, 6.0]);
    assert_eq!(&s0[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], &[1.0, 0.0, 0.0, 0.25]);
    assert_eq!(s0[ITEM_OFF_BORDER_WIDTH], 0.0);
    assert_eq!(&s0[ITEM_OFF_BORDER_COLOR..ITEM_OFF_BORDER_COLOR + 4], &[0.0; 4]);
    // 1: combined background + border box between outer and inset shadows.
    let b1 = item_row(&items, 1);
    assert_eq!(b1[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(b1[ITEM_OFF_BORDER_WIDTH], 3.0);
    assert_eq!(&b1[ITEM_OFF_RECT..ITEM_OFF_RECT + 4], &[20.0, 30.0, 120.0, 80.0]);
    assert_eq!(b1[ITEM_OFF_COLOR + 3], 0.4);
    // 2/3: inset shadows after the background/border box.
    let s2 = item_row(&items, 2);
    assert_eq!(s2[ITEM_OFF_ROLE], ROLE_CODE_SHADOW as f32);
    assert_eq!(s2[ITEM_OFF_FLAGS], INSTANCE_FLAG_INSET_SHADOW as f32);
    assert_eq!(&s2[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4], &[2.0, 0.0, 1.0, 1.0]);
    assert_eq!(s2[ITEM_OFF_COLOR + 3], 0.5);
    let s3 = item_row(&items, 3);
    assert_eq!(s3[ITEM_OFF_FLAGS], INSTANCE_FLAG_INSET_SHADOW as f32);
    assert_eq!(&s3[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4], &[4.0, 1.0, -2.0, 3.0]);
    assert_eq!(s3[ITEM_OFF_COLOR + 3], 0.375);
    // Instances: shadow item packs aExtra = [blur, spread, x, y] and flags.
    let inst = read_f32_bits(wasm_abi::air_render_instances_ptr(handle), 44)
        .into_iter()
        .map(f32::from_bits)
        .collect::<Vec<f32>>();
    assert_eq!(&inst[24..28], &[8.0, 2.0, 4.0, 6.0]);
    assert_eq!(inst[23], INSTANCE_FLAG_OUTER_SHADOW as f32);
    assert_eq!(inst[22], 0.0);
    let (draw_count, draw_map) = draw_map_of(handle);
    assert_eq!(draw_count, 4);
    assert_eq!(draw_map, vec![0, 1, 2, 3]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn legacy_gradient_keeps_inset_shadow_before_gradient_item() {
    let nodes = node(-1, 0, 0, 82, 0, u32::MAX, 0, Some([10.0, 20.0, 100.0, 60.0]));
    let styles = with_shadow_ref(with_grad_ref(with_border(style_row(), 2.0, 1, [0.0, 1.0, 0.0, 1.0]), 1), 1);

    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    tables.shadows.push(shadow_row(
        1,
        0,
        0,
        vec![
            shadow_layer(2.0, 2.0, 4.0, 0.0, [0.0, 0.0, 0.0, 0.5], false),
            shadow_layer(0.0, 1.0, 3.0, 0.0, [1.0, 1.0, 1.0, 0.25], true),
        ],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);

    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 4);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_SHADOW as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_FLAGS], INSTANCE_FLAG_OUTER_SHADOW as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_SHADOW as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_FLAGS], INSTANCE_FLAG_INSET_SHADOW as f32);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_ROLE], ROLE_CODE_GRADIENT as f32);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_ROLE], ROLE_CODE_BORDER as f32);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn shadow_rows_negative_matrix_fail_closed() {
    // Empty shadows table + word 109 -> feature 2.
    let nodes = node(-1, 0, 0, 83, 0, u32::MAX, 0, Some([0.0, 0.0, 40.0, 40.0]));
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_shadow_ref(style_row(), 1));
    assert_eq!(set_side_tables(handle, &stream(&doc(empty_tables()))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 2);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 83);
    wasm_abi::air_render_session_free(handle);

    // Out-of-range ref -> protocol error.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_shadow_ref(style_row(), 2));
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        1,
        0,
        0,
        vec![shadow_layer(1.0, 1.0, 1.0, 0.0, [0.0, 0.0, 0.0, 1.0], false)],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "shadow-ref-out-of-range");
    wasm_abi::air_render_session_free(handle);

    // Text-only and combined rows resolve: target 2 paints no box items,
    // target 3 paints its box half normally.
    {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &with_shadow_ref(style_row(), 1));
        let mut tables = empty_tables();
        tables.shadows.push(shadow_row(
            2,
            0,
            0,
            vec![shadow_layer(0.0, 0.0, 2.0, 0.0, [0.0, 0.0, 0.0, 1.0], false)],
        ));
        assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK, "target 2");
        assert_eq!(wasm_abi::air_render_item_count(handle), 0, "target 2 box half empty");
        wasm_abi::air_render_session_free(handle);
    }
    {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &with_shadow_ref(style_row(), 1));
        let mut tables = empty_tables();
        tables.shadows.push(shadow_row(
            3,
            1,
            1,
            vec![
                shadow_layer(1.0, 1.0, 1.0, 0.0, [0.0, 0.0, 0.0, 1.0], false),
                shadow_layer(0.0, 0.0, 1.0, 0.0, [0.0, 0.0, 0.0, 1.0], false),
            ],
        ));
        assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK, "target 3");
        assert_eq!(wasm_abi::air_render_item_count(handle), 1, "target 3 box half");
        let items = items_f32(handle);
        assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_SHADOW as f32);
        wasm_abi::air_render_session_free(handle);
    }
    // Inconsistent combined counts (unreachable through the validating UST1
    // encoder) stay a protocol error at the resolver boundary.
    {
        let inconsistent = shadow_row(
            3,
            2,
            0,
            vec![shadow_layer(1.0, 1.0, 1.0, 0.0, [0.0, 0.0, 0.0, 1.0], false)],
        );
        assert_eq!(
            kernel::side_tables::resolve_ust1_shadow(&inconsistent),
            Err(kernel::side_tables::RowResolveError::Protocol("shadow-row-invalid"))
        );
    }

    // No side tables staged -> pre-slice feature 2.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_shadow_ref(style_row(), 1));
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 2);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn background_layers_ust1_rows_expand_layers_and_match_order() {
    let nodes = node(-1, 0, 0, 84, 0, u32::MAX, 0, Some([10.0, 15.0, 140.0, 90.0]));
    let styles = with_opacity(
        with_radius(
            with_border(
                with_bg(style_row(), [0.1, 0.2, 0.3, 0.6]),
                2.0,
                1,
                [1.0, 1.0, 0.0, 1.0],
            ),
            8.0,
        ),
        0.75,
    );
    let styles = with_shadow_ref(with_bg_layers_ref(styles, 1), 1);

    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    tables.gradients.push(radial_default_row(
        false,
        vec![
            stop(2, 0.0, [0.0, 1.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 0.0, 1.0]),
        ],
    ));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1, 0), bg_layer(2, 2, 0)],
    });
    tables.shadows.push(shadow_row(
        1,
        0,
        0,
        vec![shadow_layer(2.0, 2.0, 3.0, 0.0, [0.0, 0.0, 0.0, 1.0], true)],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);

    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 5);
    // 0: background color box (extra ZERO4, no border).
    let bg = item_row(&items, 0);
    assert_eq!(bg[ITEM_OFF_KIND], 1.0);
    assert_eq!(bg[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert!((bg[ITEM_OFF_COLOR + 3] - 0.45).abs() < 1e-6);
    assert_eq!(&bg[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4], &[0.0; 4]);
    assert_eq!(bg[ITEM_OFF_BORDER_WIDTH], 0.0);
    // 1: radial layer (last listed paints first), auxHandle -1 for multi-layer.
    let g1 = item_row(&items, 1);
    assert_eq!(g1[ITEM_OFF_KIND], 3.0);
    assert_eq!(g1[ITEM_OFF_ROLE], ROLE_CODE_GRADIENT as f32);
    assert_eq!(g1[ITEM_OFF_AUX_HANDLE], -1.0);
    assert_eq!(g1[ITEM_OFF_FLAGS], 0.0);
    assert_eq!(g1[ITEM_OFF_UV_RECT_PRESENT], 1.0);
    assert_eq!(&g1[ITEM_OFF_UV_RECT..ITEM_OFF_UV_RECT + 4], &[0.0, 2.0, 0.0, 0.0]);
    assert_eq!(g1[ITEM_OFF_EXTRA + 2], 0.0);
    assert_eq!(g1[ITEM_OFF_EXTRA + 3], 0.0);
    // 2: linear layer (topmost), stops interning continues at stopBase 2.
    let g2 = item_row(&items, 2);
    assert_eq!(g2[ITEM_OFF_KIND], 2.0);
    assert_eq!(g2[ITEM_OFF_AUX_HANDLE], -1.0);
    assert_eq!(&g2[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4], &[90.0, 2.0, 2.0, 0.0]);
    // 3: border-only box after the layers.
    let border = item_row(&items, 3);
    assert_eq!(border[ITEM_OFF_ROLE], ROLE_CODE_BORDER as f32);
    assert_eq!(border[ITEM_OFF_BORDER_WIDTH], 2.0);
    assert_eq!(&border[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], &[0.0; 4]);
    // 4: inset shadow after the border.
    assert_eq!(item_row(&items, 4)[ITEM_OFF_ROLE], ROLE_CODE_SHADOW as f32);
    assert_eq!(item_row(&items, 4)[ITEM_OFF_FLAGS], INSTANCE_FLAG_INSET_SHADOW as f32);
    // Gradient table holds both layers' stops (2 + 2).
    let grad = grad_table_of(handle);
    assert_eq!(grad.0, 1);
    assert_eq!(grad.2, 16);
    assert_eq!(grad.3, 4);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn background_layers_single_layer_uses_gradient_ref_aux_handle() {
    let nodes = node(-1, 0, 0, 85, 0, u32::MAX, 0, Some([20.0, 10.0, 100.0, 50.0]));
    let styles = with_bg_layers_ref(with_grad_ref(style_row(), 1), 1);
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        45.0,
        false,
        vec![
            stop(2, 0.0, [0.5, 0.25, 0.1, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 0.0, 1.0]),
        ],
    ));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1, 0)],
    });
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let g = item_row(&items, 0);
    assert_eq!(g[ITEM_OFF_KIND], 2.0);
    assert_eq!(g[ITEM_OFF_AUX_HANDLE], 0.0); // word 108 = 1 -> handle 0
    assert_eq!(g[ITEM_OFF_FLAGS], 0.0);
    wasm_abi::air_render_session_free(handle);
}

#[cfg(not(feature = "abi-v5"))]
#[test]
fn background_layers_negative_matrix_fail_closed() {
    let nodes = node(-1, 0, 0, 86, 0, u32::MAX, 0, Some([0.0, 0.0, 40.0, 40.0]));

    // Empty backgroundLayers table + word 114 -> feature 7.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg_layers_ref(style_row(), 1));
    assert_eq!(set_side_tables(handle, &stream(&doc(empty_tables()))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 7);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 86);
    wasm_abi::air_render_session_free(handle);

    // Out-of-range ref -> protocol error.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg_layers_ref(style_row(), 2));
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1, 0)],
    });
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "background-layers-ref-out-of-range");
    wasm_abi::air_render_session_free(handle);

    // Unsupported layer kinds / gradient kinds -> explicit feature codes;
    // em/linear stop units and non-default radial geometry keep feature 7.
    let linear_stops = || {
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ]
    };
    let cases: Vec<(Box<dyn Fn(&mut SideTables)>, u32)> = vec![
        // image (url) layer -> 20
        (
            Box::new(|t| {
                t.images.push(ImagesRow {
                    resource_id: 0,
                    intrinsic_width: 10.0,
                    intrinsic_height: 10.0,
                    object_fit: 0,
                    object_position_x: unset_axis(),
                    object_position_y: unset_axis(),
                });
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(3, 0, 1)],
                });
            }),
            20,
        ),
        // color layer kind -> 21
        (
            Box::new(|t| {
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(1, 0, 0)],
                });
            }),
            21,
        ),
        // text layer kind -> 21
        (
            Box::new(|t| {
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(4, 0, 0)],
                });
            }),
            21,
        ),
        // conic gradient layer -> 19
        (
            Box::new(|t| {
                let mut row = linear_gradient_row(90.0, false, linear_stops());
                row.kind = 3;
                t.gradients.push(row);
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(2, 1, 0)],
                });
            }),
            19,
        ),
        // em length stop (needs font metrics the layer slice does not carry) -> 7
        (
            Box::new(|t| {
                t.gradients.push(linear_gradient_row(
                    180.0,
                    false,
                    vec![
                        stop(3, 2.0, [1.0, 0.0, 0.0, 1.0]),
                        stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
                    ],
                ));
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(2, 1, 0)],
                });
            }),
            7,
        ),
        // linear calc length stop (unit 8) -> 7
        (
            Box::new(|t| {
                t.gradients.push(linear_gradient_row(
                    180.0,
                    false,
                    vec![
                        stop(8, 50.0, [1.0, 0.0, 0.0, 1.0]),
                        stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
                    ],
                ));
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(2, 1, 0)],
                });
            }),
            7,
        ),
        // unsupported radial center unit (em) -> 7
        (
            Box::new(|t| {
                let mut row = radial_default_row(false, linear_stops());
                row.center_x = len(3, 1.0);
                t.gradients.push(row);
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(2, 1, 0)],
                });
            }),
            7,
        ),
        // repeating linear layer, axis-aligned unrounded, period < 1 ->
        // multi-item tiling outside the slice -> 22
        (
            Box::new(|t| {
                t.gradients.push(linear_gradient_row(
                    90.0,
                    true,
                    vec![
                        stop(2, 25.0, [1.0, 0.0, 0.0, 1.0]),
                        stop(2, 75.0, [0.0, 0.0, 1.0, 1.0]),
                    ],
                ));
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(2, 1, 0)],
                });
            }),
            22,
        ),
        // repeating linear layer, period >= 1 with stops outside [0, 1] ->
        // cycle-window clipping outside the slice -> 23
        (
            Box::new(|t| {
                t.gradients.push(linear_gradient_row(
                    90.0,
                    true,
                    vec![
                        stop(2, -50.0, [1.0, 0.0, 0.0, 1.0]),
                        stop(2, 150.0, [0.0, 0.0, 1.0, 1.0]),
                    ],
                ));
                t.background_layers.push(BackgroundLayersRow {
                    layers: vec![bg_layer(2, 1, 0)],
                });
            }),
            23,
        ),
    ];
    for (index, (mutate, expected)) in cases.iter().enumerate() {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &with_bg_layers_ref(style_row(), 1));
        let mut tables = empty_tables();
        mutate(&mut tables);
        assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
        assert_eq!(
            wasm_abi::air_render_build(handle),
            STATUS_UNSUPPORTED_FEATURE,
            "case {index}"
        );
        assert_eq!(
            wasm_abi::air_render_unsupported_feature(handle),
            *expected,
            "case {index}"
        );
        assert_eq!(wasm_abi::air_render_unsupported_node(handle), 86, "case {index}");
        wasm_abi::air_render_session_free(handle);
    }

    // No side tables staged -> pre-slice feature 7.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg_layers_ref(style_row(), 1));
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 7);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn background_layers_px_length_stops_use_layer_gradient_semantics() {
    // 100x100 box, linear 180deg, stops px 10 / px 50: normalizeLayerGradient
    // scales px offsets by 1/linearGradientLineLength(180, 100, 100) = 1/100,
    // giving [0.1, 0.5]. The legacy word 108 resolver keeps its unset-position
    // mapping for non-percent length units ([0, 1]).
    let row = linear_gradient_row(
        180.0,
        false,
        vec![
            stop(1, 10.0, [1.0, 0.0, 0.0, 1.0]),
            stop(1, 50.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    let rect = [0.0, 0.0, 100.0, 100.0];
    let layer_row = BackgroundLayersRow {
        layers: vec![bg_layer(2, 1, 0)],
    };
    let layers = resolve_ust1_background_layers(&layer_row, std::slice::from_ref(&row), &rect, false)
        .unwrap()
        .unwrap();
    assert_eq!(layers.len(), 1);
    assert!((layers[0].gradient.stops[0].offset - 0.1).abs() < 1e-12);
    assert!((layers[0].gradient.stops[1].offset - 0.5).abs() < 1e-12);
    assert_eq!(layers[0].gradient.stops[0].color, [1.0, 0.0, 0.0, 1.0]);

    let legacy = resolve_ust1_gradient(&row).unwrap();
    assert_eq!(legacy.stops[0].offset, 0.0);
    assert_eq!(legacy.stops[1].offset, 1.0);

    // Radial default geometry scales px offsets by 1/rx where rx = w/2 * sqrt(2)
    // for the default farthest-corner ellipse.
    let radial = radial_default_row(
        false,
        vec![
            stop(1, 10.0, [0.0, 1.0, 0.0, 1.0]),
            stop(1, 70.0, [0.0, 0.0, 0.0, 1.0]),
        ],
    );
    let rx = 50.0 * 2.0f64.sqrt();
    let radial_layers =
        resolve_ust1_background_layers(&layer_row, std::slice::from_ref(&radial), &rect, false)
            .unwrap()
            .unwrap();
    assert!((radial_layers[0].gradient.stops[0].offset - 10.0 * (1.0 / rx)).abs() < 1e-12);
    assert!((radial_layers[0].gradient.stops[1].offset - 70.0 * (1.0 / rx)).abs() < 1e-12);

    // Zero-size rect has no usable scale: px stops fall back to omitted
    // positions ([0, 1]) like JS `hasUsableScale = false`.
    let zero_rect = [0.0, 0.0, 0.0, 0.0];
    let zero_layers =
        resolve_ust1_background_layers(&layer_row, std::slice::from_ref(&row), &zero_rect, false)
            .unwrap()
            .unwrap();
    assert_eq!(zero_layers[0].gradient.stops[0].offset, 0.0);
    assert_eq!(zero_layers[0].gradient.stops[1].offset, 1.0);

    // Full build: the gradient table carries the scaled offsets (0.1, 0.5).
    let nodes = node(-1, 0, 0, 89, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0]));
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg_layers_ref(style_row(), 1));
    let mut tables = empty_tables();
    tables.gradients.push(row);
    tables.background_layers.push(layer_row);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_KIND], 2.0);
    let grad = grad_table_of(handle);
    assert_eq!(grad.0, 1); // present
    assert_eq!(grad.3, 2); // stopCount
    assert_eq!(grad.4, 4); // usedTexels
    let data = &grad.6;
    assert!((f32::from_bits(data[4]) - 0.1).abs() < 1e-6);
    assert!((f32::from_bits(data[12]) - 0.5).abs() < 1e-6);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn text_node_own_style_rows_ignore_bg_layers_and_validate_shadow_rows() {
    // Element parent + text child with its own style row.
    let mut nodes = Vec::new();
    nodes.extend_from_slice(&node(-1, 0, 1, 87, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 60.0])));
    nodes.extend_from_slice(&node(0, 0, 0, 88, 1, 0, 1, Some([5.0, 5.0, 20.0, 20.0])));
    let children = [1u32];
    let two_styles = |second: Vec<u32>| -> Vec<u32> {
        let mut rows = style_row();
        rows.extend_from_slice(&second);
        rows
    };
    let run = {
        let mut row = [0u32; kernel::RUN_STRIDE_U32];
        row[0] = f32w(5.0);
        row[1] = f32w(5.0);
        row[2] = f32w(20.0);
        row[3] = f32w(20.0);
        row[4] = 0;
        row[5] = 1;
        row[6] = 4; // has_rect
        row[12] = u32::MAX;
        row
    };
    let glyph = {
        let mut row = [0u32; kernel::GLYPH_STRIDE_U32];
        row[0] = f32w(5.0);
        row[1] = f32w(5.0);
        row[2] = f32w(10.0);
        row[3] = f32w(20.0);
        row[4] = f32w(0.0);
        row[5] = f32w(0.0);
        row[6] = f32w(1.0);
        row[7] = f32w(1.0);
        row
    };

    // word 114 on the text node own style row is ignored (JS visitTextNode
    // never reads backgroundLayers).
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &children,
        &two_styles(with_bg_layers_ref(style_row(), 1)),
    );
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        false,
        vec![
            stop(2, 0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(2, 100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1, 0)],
    });
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // parent has no bg/border -> no parent item; only the glyph paints.
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    wasm_abi::air_render_session_free(handle);

    // word 109 on the text node own style row resolving a box shadow row is
    // validated and ignored.
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &children,
        &two_styles(with_shadow_ref(style_row(), 1)),
    );
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        1,
        0,
        0,
        vec![shadow_layer(1.0, 1.0, 1.0, 0.0, [0.0, 0.0, 0.0, 1.0], false)],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    wasm_abi::air_render_session_free(handle);

    // word 109 referencing a text shadow row fails closed feature 2.
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &children,
        &two_styles(with_shadow_ref(style_row(), 1)),
    );
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        2,
        0,
        0,
        vec![shadow_layer(0.0, 1.0, 2.0, 0.0, [0.0, 0.0, 0.0, 1.0], false)],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    // Target 2 text-shadow rows resolve for the glyph item; the scaled layer
    // lands in the abi-v2 text-shadow output table (one row).
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    assert_eq!(wasm_abi::air_render_text_shadow_count(handle), 1);
    let shadow_len = wasm_abi::air_render_text_shadow_count(handle) as usize * 8;
    let shadow_data: Vec<f32> = read_f32_bits(wasm_abi::air_render_text_shadow_ptr(handle), shadow_len)
        .into_iter()
        .map(f32::from_bits)
        .collect();
    assert_eq!(
        shadow_data,
        vec![0.0, 0.0, 1.0, 2.0, 0.0, 0.0, 0.0, 1.0],
        "text shadow row [itemIndex, x, y, blur, r, g, b, a]"
    );
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn filters_and_backdrop_filters_blur_rows_emit_composite_items() {
    let nodes = node(-1, 0, 0, 89, 0, u32::MAX, 0, Some([0.0, 0.0, 40.0, 40.0]));
    let blur_step = |value: f32| FilterStep {
        kind: 1,
        value,
        resource_id: 0,
        shadow_ref: 0,
        offset_x: 0.0,
        offset_y: 0.0,
        blur: 0.0,
        color: [0.0, 0.0, 0.0, 0.0],
    };
    // filters word 112: blur(4) + blur(2) -> one LAYER_QUAD filter item with
    // extra[0] = sum of blur radii (JS buildElementFilterState blurPxSum).
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_bg(with_side_word(style_row(), 112, 1), [0.2, 0.3, 0.4, 1.0]),
    );
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![blur_step(4.0), blur_step(2.0)],
    });
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_KIND], 9.0); // LAYER_QUAD
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], 7.0); // filter
    assert_eq!(
        &item_row(&items, 1)[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4],
        &[6.0, 0.0, 0.0, 0.0]
    );
    assert_eq!(item_row(&items, 1)[ITEM_OFF_AUX_HANDLE], -1.0);
    // Draw map excludes the filter composite marker.
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 1);
    wasm_abi::air_render_session_free(handle);

    // backdropFilters word 113: blur(2) + blur(3) -> BACKDROP_BLUR item first
    // with extra[0] = sqrt(2^2 + 3^2) (JS backdropBlurFromFilterChain).
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_bg(with_side_word(style_row(), 113, 1), [0.2, 0.3, 0.4, 1.0]),
    );
    let mut tables = empty_tables();
    tables.backdrop_filters.push(FilterRow {
        steps: vec![blur_step(2.0), blur_step(3.0)],
    });
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_KIND], 8.0); // BACKDROP_BLUR
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKDROP_BLUR as f32);
    let blur = item_row(&items, 0)[ITEM_OFF_EXTRA];
    assert!((blur - 13.0f32.sqrt()).abs() < 1e-6, "rss blur {blur}");
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 1);
    wasm_abi::air_render_session_free(handle);

    // Identity-only chains emit no composite item (JS buildElementFilterState
    // returns null); blur(0) alone likewise.
    for (steps, label) in [
        (vec![FilterStep { kind: 2, value: 1.0, ..blur_step(0.0) }], "brightness(1)"),
        (vec![blur_step(0.0)], "blur(0)"),
        (vec![FilterStep { kind: 6, value: 1.0, ..blur_step(0.0) }], "opacity(1)"),
    ] {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
        let mut tables = empty_tables();
        tables.filters.push(FilterRow { steps });
        assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK, "{label}");
        assert_eq!(wasm_abi::air_render_item_count(handle), 0, "{label}");
        wasm_abi::air_render_session_free(handle);
    }

    // Identity color step + blur still emits the filter item.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![
            FilterStep { kind: 2, value: 1.0, ..blur_step(0.0) },
            blur_step(3.0),
        ],
    });
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_KIND], 9.0);
    assert_eq!(&item_row(&items, 0)[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 2], &[3.0, 0.0]);
    wasm_abi::air_render_session_free(handle);
}

#[cfg(not(feature = "abi-v4"))]
#[test]
fn filters_unsupported_functions_fail_closed_with_distinct_codes() {
    let nodes = node(-1, 0, 0, 90, 0, u32::MAX, 0, Some([0.0, 0.0, 40.0, 40.0]));
    let base_step = |kind: u32, value: f32| FilterStep {
        kind,
        value,
        resource_id: 0,
        shadow_ref: 0,
        offset_x: 2.0,
        offset_y: 3.0,
        blur: 4.0,
        color: [0.0, 0.0, 1.0, 1.0],
    };
    let cases: Vec<(u32, f32, u32, &str)> = vec![
        (10, 0.0, 16, "url"),
        (11, 0.0, 17, "drop-shadow"),
        (2, 2.0, 18, "brightness(2)"),
        (3, 2.0, 18, "contrast(2)"),
        (4, 0.5, 18, "grayscale(0.5)"),
        (5, 0.5, 18, "invert(0.5)"),
        (6, 0.5, 18, "opacity(0.5)"),
        (7, 2.0, 18, "saturate(2)"),
        (8, 0.5, 18, "sepia(0.5)"),
        (9, 45.0, 18, "hue-rotate(45)"),
    ];
    for (kind, value, expected, label) in cases {
        for (word, table_label) in [(112usize, "filters"), (113usize, "backdropFilters")] {
            let handle = new_session();
            set_basic(handle, &nodes, &[], &with_side_word(style_row(), word, 1));
            let mut tables = empty_tables();
            let mut step = base_step(kind, value);
            if kind == 10 {
                step.resource_id = 1;
            }
            let row = FilterRow { steps: vec![step] };
            tables.filters.push(row.clone());
            tables.backdrop_filters.push(row);
            let mut document = doc(tables);
            if kind == 10 {
                document.strings = vec!["https://example.invalid/f.svg".to_string()];
            }
            assert_eq!(
                set_side_tables(handle, &stream(&document)),
                STATUS_OK,
                "{label} {table_label}"
            );
            assert_eq!(
                wasm_abi::air_render_build(handle),
                STATUS_UNSUPPORTED_FEATURE,
                "{label} {table_label}"
            );
            assert_eq!(
                wasm_abi::air_render_unsupported_feature(handle),
                expected,
                "{label} {table_label}"
            );
            assert_eq!(wasm_abi::air_render_unsupported_node(handle), 90);
            wasm_abi::air_render_session_free(handle);
        }
    }
    // Pre-slice fail-closed without staged rows keeps features 5 / 6.
    for (word, feature) in [(112usize, 5u32), (113, 6)] {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &with_side_word(style_row(), word, 1));
        assert_eq!(set_side_tables(handle, &stream(&doc(empty_tables()))), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
        assert_eq!(wasm_abi::air_render_unsupported_feature(handle), feature);
        wasm_abi::air_render_session_free(handle);
    }
    // Out-of-range refs are protocol errors.
    for (word, code, table_kind) in [
        (112usize, "filter-ref-out-of-range", 0u32),
        (113, "backdrop-filter-ref-out-of-range", 1),
    ] {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &with_side_word(style_row(), word, 2));
        let mut tables = empty_tables();
        let row = FilterRow { steps: vec![base_step(1, 1.0)] };
        if table_kind == 0 {
            tables.filters.push(row);
        } else {
            tables.backdrop_filters.push(row);
        }
        assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
        assert_eq!(protocol_error(handle), code);
        wasm_abi::air_render_session_free(handle);
    }
}

#[test]
fn text_shadow_targets_drive_glyph_text_shadow_table() {
    // Root element with a combined target 3 row (box layer + two text layers)
    // and a shared-style text child: glyph item gets the text layers scaled by
    // the text node opacity; the element paints its box half.
    let nodes = {
        let mut n = Vec::new();
        n.extend_from_slice(&node(-1, 0, 1, 100, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 60.0])));
        n.extend_from_slice(&node(0, 0, 0, 101, 0, 0, 1, Some([5.0, 5.0, 20.0, 20.0])));
        n
    };
    let children = [1u32];
    let run = {
        let mut row = [0u32; kernel::RUN_STRIDE_U32];
        row[0] = f32w(5.0);
        row[1] = f32w(5.0);
        row[2] = f32w(20.0);
        row[3] = f32w(20.0);
        row[4] = 0;
        row[5] = 1;
        row[6] = 4;
        row[12] = u32::MAX;
        row
    };
    let glyph = {
        let mut row = [0u32; kernel::GLYPH_STRIDE_U32];
        row[0] = f32w(5.0);
        row[1] = f32w(5.0);
        row[2] = f32w(10.0);
        row[3] = f32w(20.0);
        row[4] = f32w(0.0);
        row[5] = f32w(0.0);
        row[6] = f32w(1.0);
        row[7] = f32w(1.0);
        row
    };
    let handle = new_session();
    set_basic(handle, &nodes, &children, &with_side_word(style_row(), 109, 1));
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        3,
        1,
        2,
        vec![
            shadow_layer(2.0, 3.0, 4.0, 1.0, [0.0, 0.0, 1.0, 0.5], false),
            shadow_layer(0.0, 1.0, 2.0, 0.0, [0.0, 0.0, 0.0, 1.0], false),
            shadow_layer(1.0, 2.0, 3.0, 0.0, [1.0, 0.5, 0.0, 0.75], false),
        ],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_SHADOW as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], 3.0); // glyph
    assert_eq!(wasm_abi::air_render_text_shadow_count(handle), 2);
    let data: Vec<f32> = read_f32_bits(wasm_abi::air_render_text_shadow_ptr(handle), 16)
        .into_iter()
        .map(f32::from_bits)
        .collect();
    assert_eq!(
        data,
        vec![
            1.0, 0.0, 1.0, 2.0, 0.0, 0.0, 0.0, 1.0,
            1.0, 1.0, 2.0, 3.0, 1.0, 0.5, 0.0, 0.75,
        ]
    );
    wasm_abi::air_render_session_free(handle);

    // Text node's own style row references a target 2 text-only row with
    // opacity 0.5: the scaled layer alpha multiplies by opacity.
    let handle = new_session();
    let styles = {
        let mut rows = style_row();
        rows.extend_from_slice(&with_opacity(with_side_word(style_row(), 109, 1), 0.5));
        rows
    };
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    // Shared style row 0 has no shadow ref; text node uses style row 1.
    let nodes_own = {
        let mut n = Vec::new();
        n.extend_from_slice(&node(-1, 0, 1, 100, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 60.0])));
        n.extend_from_slice(&node(0, 0, 0, 101, 1, 0, 1, Some([5.0, 5.0, 20.0, 20.0])));
        n
    };
    set_basic(handle, &nodes_own, &children, &styles);
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        2,
        0,
        0,
        vec![shadow_layer(0.0, 1.0, 2.0, 0.0, [0.0, 0.0, 0.0, 1.0], false)],
    ));
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    assert_eq!(wasm_abi::air_render_text_shadow_count(handle), 1);
    let data: Vec<f32> = read_f32_bits(wasm_abi::air_render_text_shadow_ptr(handle), 8)
        .into_iter()
        .map(f32::from_bits)
        .collect();
    assert_eq!(data, vec![0.0, 0.0, 1.0, 2.0, 0.0, 0.0, 0.0, 0.5]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn text_extras_stroke_and_fill_apply_to_glyph_items() {
    let nodes = {
        let mut n = Vec::new();
        n.extend_from_slice(&node(-1, 0, 1, 110, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 60.0])));
        n.extend_from_slice(&node(0, 0, 0, 111, 0, 0, 1, Some([5.0, 5.0, 20.0, 20.0])));
        n
    };
    let children = [1u32];
    let run = {
        let mut row = [0u32; kernel::RUN_STRIDE_U32];
        row[0] = f32w(5.0);
        row[1] = f32w(5.0);
        row[2] = f32w(20.0);
        row[3] = f32w(20.0);
        row[4] = 0;
        row[5] = 1;
        row[6] = 4;
        row[12] = u32::MAX;
        row
    };
    let glyph_with = |color: Option<[f32; 4]>, stroke: Option<(f32, [f32; 4])>| {
        let mut row = [0u32; kernel::GLYPH_STRIDE_U32];
        row[0] = f32w(5.0);
        row[1] = f32w(5.0);
        row[2] = f32w(10.0);
        row[3] = f32w(20.0);
        row[4] = f32w(0.0);
        row[5] = f32w(0.0);
        row[6] = f32w(1.0);
        row[7] = f32w(1.0);
        if let Some(c) = color {
            row[12] |= 1;
            for i in 0..4 {
                row[8 + i] = f32w(c[i]);
            }
        }
        if let Some((width, c)) = stroke {
            row[14] = f32w(width);
            for i in 0..4 {
                row[15 + i] = f32w(c[i]);
            }
        }
        row
    };
    let extras_row = TextExtrasRow {
        has_text_stroke: true,
        text_stroke_width: 2.0,
        text_stroke_color: [1.0, 0.0, 0.0, 1.0],
        has_text_fill_color: true,
        text_fill_color: [0.0, 0.8, 0.2, 0.9],
        ..Default::default()
    };

    // Style-level textExtras stroke + fill apply to the glyph; the glyph-row
    // color (blue) is overridden by the text fill color (JS glyphFill wins).
    let handle = new_session();
    set_basic(handle, &nodes, &children, &with_side_word(style_row(), 117, 1));
    let glyph = glyph_with(Some([0.0, 0.0, 1.0, 1.0]), None);
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.text_extras.push(extras_row.clone());
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let row = item_row(&items, 0);
    assert_eq!(row[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [0.0, 0.8, 0.2, 0.9]);
    assert_eq!(row[ITEM_OFF_TEXT_STROKE_PRESENT], 1.0);
    assert_eq!(row[ITEM_OFF_TEXT_STROKE_WIDTH], 2.0);
    assert_eq!(
        row[ITEM_OFF_TEXT_STROKE_COLOR..ITEM_OFF_TEXT_STROKE_COLOR + 4],
        [1.0, 0.0, 0.0, 1.0]
    );
    wasm_abi::air_render_session_free(handle);

    // Glyph-row stroke wins over the textExtras style stroke; fill still
    // overrides the glyph-row fill color.
    let handle = new_session();
    set_basic(handle, &nodes, &children, &with_side_word(style_row(), 117, 1));
    let glyph = glyph_with(Some([1.0, 1.0, 0.0, 1.0]), Some((3.0, [0.0, 0.0, 1.0, 1.0])));
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.text_extras.push(extras_row.clone());
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    let row = item_row(&items, 0);
    assert_eq!(row[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [0.0, 0.8, 0.2, 0.9]);
    assert_eq!(row[ITEM_OFF_TEXT_STROKE_WIDTH], 3.0);
    assert_eq!(
        row[ITEM_OFF_TEXT_STROKE_COLOR..ITEM_OFF_TEXT_STROKE_COLOR + 4],
        [0.0, 0.0, 1.0, 1.0]
    );
    wasm_abi::air_render_session_free(handle);

    // Distinct own-style text child without word 117 inherits the parent
    // element's textExtras stroke/fill through the walk context.
    let nodes_own = {
        let mut n = Vec::new();
        n.extend_from_slice(&node(-1, 0, 1, 110, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 60.0])));
        n.extend_from_slice(&node(0, 0, 0, 111, 1, 0, 1, Some([5.0, 5.0, 20.0, 20.0])));
        n
    };
    let two_styles = {
        let mut rows = with_side_word(style_row(), 117, 1);
        rows.extend_from_slice(&style_row());
        rows
    };
    let handle = new_session();
    set_basic(handle, &nodes_own, &children, &two_styles);
    let glyph = glyph_with(None, None);
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                run.as_ptr(),
                run.len() as u32,
                glyph.as_ptr(),
                glyph.len() as u32,
            )
        },
        STATUS_OK
    );
    let mut tables = empty_tables();
    tables.text_extras.push(extras_row);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let row = item_row(&items, 0);
    assert_eq!(row[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [0.0, 0.8, 0.2, 0.9]);
    assert_eq!(row[ITEM_OFF_TEXT_STROKE_WIDTH], 2.0);
    wasm_abi::air_render_session_free(handle);

    // Out-of-range textExtras ref -> protocol error; empty table -> feature 10.
    let elem_only = node(-1, 0, 0, 110, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 60.0]));
    let handle = new_session();
    set_basic(handle, &elem_only, &[], &with_side_word(style_row(), 117, 2));
    let mut tables = empty_tables();
    tables.text_extras.push(TextExtrasRow::default());
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "text-extras-ref-out-of-range");
    wasm_abi::air_render_session_free(handle);
    let handle = new_session();
    set_basic(handle, &elem_only, &[], &with_side_word(style_row(), 117, 1));
    assert_eq!(set_side_tables(handle, &stream(&doc(empty_tables()))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 10);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn background_layers_repeating_single_item_branches() {
    let nodes = node(-1, 0, 0, 120, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 100.0]));
    let red = [1.0, 0.0, 0.0, 1.0];
    let blue = [0.0, 0.0, 1.0, 1.0];
    let layer_row = BackgroundLayersRow {
        layers: vec![bg_layer(2, 1, 0)],
    };

    // inBoxOrdered exact: repeating linear 90deg stops 0..100 -> one item with
    // the repeat flag and stops [0, 1].
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg_layers_ref(style_row(), 1));
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        true,
        vec![stop(2, 0.0, red), stop(2, 100.0, blue)],
    ));
    tables.background_layers.push(layer_row.clone());
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let row = item_row(&items, 0);
    assert_eq!(row[ITEM_OFF_KIND], 2.0);
    assert_eq!(row[ITEM_OFF_FLAGS], kernel::INSTANCE_FLAG_GRADIENT_REPEAT as f32);
    assert_eq!(&row[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4], &[90.0, 0.0, 2.0, 0.0]);
    wasm_abi::air_render_session_free(handle);

    // Radial repeating period 0.5: cycle-relative stops [0, 1] and geometry
    // scaled by the period (rx = 50*sqrt(2)*0.5), repeat flag set.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg_layers_ref(style_row(), 1));
    let mut tables = empty_tables();
    tables.gradients.push(radial_default_row(
        true,
        vec![stop(2, 20.0, red), stop(2, 70.0, blue)],
    ));
    tables.background_layers.push(layer_row.clone());
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    let row = item_row(&items, 0);
    assert_eq!(row[ITEM_OFF_KIND], 3.0);
    assert_eq!(row[ITEM_OFF_FLAGS], kernel::INSTANCE_FLAG_GRADIENT_REPEAT as f32);
    let expected_rx = (50.0f64 * 2.0f64.sqrt() * 0.5) as f32;
    assert!((row[ITEM_OFF_EXTRA] - expected_rx).abs() < 1e-4);
    assert!((row[ITEM_OFF_EXTRA + 1] - expected_rx).abs() < 1e-4);
    wasm_abi::air_render_session_free(handle);

    // Axis-aligned linear period < 1 with rounded corners: JS single-item
    // fallback keeps the original stops with the repeat flag.
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_radius(with_bg_layers_ref(style_row(), 1), 8.0),
    );
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        true,
        vec![stop(2, 10.0, red), stop(2, 60.0, blue)],
    ));
    tables.background_layers.push(layer_row.clone());
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    let row = item_row(&items, 0);
    assert_eq!(row[ITEM_OFF_FLAGS], kernel::INSTANCE_FLAG_GRADIENT_REPEAT as f32);
    let grad = grad_table_of(handle);
    assert_eq!(grad.3, 2); // stopCount
    let offsets = [
        f32::from_bits(grad.6[4]),
        f32::from_bits(grad.6[12]),
    ];
    assert!((offsets[0] - 0.1).abs() < 1e-6);
    assert!((offsets[1] - 0.6).abs() < 1e-6);
    wasm_abi::air_render_session_free(handle);

    // Zero-period repeating layer (single stop at 50%): fallback single item
    // with the repeat flag and one stop.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg_layers_ref(style_row(), 1));
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(
        90.0,
        true,
        vec![stop(2, 50.0, red)],
    ));
    tables.background_layers.push(layer_row);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    let row = item_row(&items, 0);
    assert_eq!(row[ITEM_OFF_FLAGS], kernel::INSTANCE_FLAG_GRADIENT_REPEAT as f32);
    let grad = grad_table_of(handle);
    assert_eq!(grad.3, 1);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn opacity_isolates_filter_composites_and_draw_map_skips_markers() {
    let nodes = node(-1, 0, 0, 130, 0, u32::MAX, 0, Some([10.0, 10.0, 80.0, 40.0]));
    let blur_row = FilterRow {
        steps: vec![FilterStep {
            kind: 1,
            value: 2.0,
            resource_id: 0,
            shadow_ref: 0,
            offset_x: 0.0,
            offset_y: 0.0,
            blur: 0.0,
            color: [0.0, 0.0, 0.0, 0.0],
        }],
    };

    // opacity < 1 with an own paint-bearing filter chain fails closed with the
    // group-isolation code in the abi-v2 / abi-v3 profile (abi-v4 emits group
    // boundaries instead; see tests/abi_v4.rs).
    #[cfg(not(feature = "abi-v4"))]
    {
        let handle = new_session();
        set_basic(
            handle,
            &nodes,
            &[],
            &with_bg(with_opacity(with_side_word(style_row(), 112, 1), 0.5), [0.2, 0.2, 0.2, 1.0]),
        );
        let mut tables = empty_tables();
        tables.filters.push(blur_row.clone());
        let mut document = doc(tables);
        assert_eq!(set_side_tables(handle, &stream(&document)), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
        assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_GROUP_ISOLATION);
        assert_eq!(wasm_abi::air_render_unsupported_node(handle), 130);
        wasm_abi::air_render_session_free(handle);

        // opacity < 1 on an ancestor with a descendant carrying a filter trigger
        // fails closed at the ancestor as well.
        let handle = new_session();
        let mut two_nodes = Vec::new();
        two_nodes.extend_from_slice(&node(-1, 0, 1, 131, 0, u32::MAX, 0, Some([0.0, 0.0, 100.0, 60.0])));
        two_nodes.extend_from_slice(&node(0, 0, 0, 132, 1, u32::MAX, 0, Some([5.0, 5.0, 20.0, 20.0])));
        let children = [1u32];
        let mut styles = with_opacity(style_row(), 0.5);
        styles.extend_from_slice(&with_side_word(style_row(), 112, 1));
        set_basic(handle, &two_nodes, &children, &styles);
        let mut tables = empty_tables();
        tables.filters.push(blur_row.clone());
        document = doc(tables);
        assert_eq!(set_side_tables(handle, &stream(&document)), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
        assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_GROUP_ISOLATION);
        assert_eq!(wasm_abi::air_render_unsupported_node(handle), 131);
        wasm_abi::air_render_session_free(handle);
    }

    // opacity < 1 without any filter trigger builds normally.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg(with_opacity(style_row(), 0.5), [0.2, 0.2, 0.2, 1.0]));
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    wasm_abi::air_render_session_free(handle);

    // Backdrop + background + filter: 3 items, draw map keeps only the
    // background box (composite markers excluded and indices preserved).
    let handle = new_session();
    let mut styles = with_bg(
        with_side_word(with_side_word(style_row(), 112, 1), 113, 1),
        [0.2, 0.2, 0.2, 1.0],
    );
    styles = with_bg(styles, [0.2, 0.2, 0.2, 1.0]);
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.filters.push(blur_row.clone());
    tables.backdrop_filters.push(blur_row);
    let document = doc(tables);
    assert_eq!(set_side_tables(handle, &stream(&document)), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 3);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_KIND], kernel::KIND_BACKDROP_BLUR as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_KIND], kernel::KIND_LAYER_QUAD as f32);
    let (count, map) = draw_map_of(handle);
    assert_eq!(count, 1);
    assert_eq!(map, vec![1]);
    wasm_abi::air_render_session_free(handle);
}

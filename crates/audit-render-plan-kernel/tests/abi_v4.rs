//! M297: render ABI v4 S2e — blend input, full filter/backdrop state
//! resolution, group markers / opacity semantics, group table and filter-state
//! descriptor tables. Compiled only with `--features abi-v4`.
#![cfg(feature = "abi-v4")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::side_tables::{
    resolve_ust1_backdrop_filter_v4, resolve_ust1_filter_state, RowResolveError,
};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, BLEND_CODE_MAX, BLEND_CODE_NORMAL, BLEND_CODE_PLUS_LIGHTER,
    BLEND_STRIDE_U32, FILTER_FUNCTION_OFF_BLUR, FILTER_FUNCTION_OFF_COLOR,
    FILTER_FUNCTION_OFF_FUNCTION_INDEX, FILTER_FUNCTION_OFF_ITEM_INDEX, FILTER_FUNCTION_OFF_KIND,
    FILTER_FUNCTION_OFF_OFFSET_X, FILTER_FUNCTION_OFF_OFFSET_Y, FILTER_FUNCTION_OFF_RESOURCE_ID,
    FILTER_FUNCTION_OFF_VALUE, FILTER_FUNCTION_STRIDE_FLOATS, FILTER_KIND_BLUR,
    FILTER_KIND_BRIGHTNESS, FILTER_KIND_CONTRAST, FILTER_KIND_DROP_SHADOW, FILTER_KIND_GRAYSCALE,
    FILTER_KIND_HUE_ROTATE, FILTER_KIND_INVERT, FILTER_KIND_OPACITY, FILTER_KIND_SATURATE,
    FILTER_KIND_SEPIA, FILTER_KIND_URL, FILTER_STATE_FLAG_HAS_ALPHA_WORK,
    FILTER_STATE_FLAG_HAS_BLUR_WORK, FILTER_STATE_FLAG_HAS_COLOR_OPS,
    FILTER_STATE_FLAG_HAS_DROP_SHADOW, FILTER_STATE_FLAG_HAS_STEPS_WORK,
    FILTER_STATE_FLAG_HAS_URL, FILTER_STATE_FLAG_NEEDS_OFFSCREEN_PASS,
    FILTER_STATE_FLAG_SUPPORTED, FILTER_STATE_FLAG_TRUNCATED, FILTER_STATE_OFF_ALPHA,
    FILTER_STATE_OFF_BLUR_PX, FILTER_STATE_OFF_FLAGS, FILTER_STATE_OFF_FUNCTION_COUNT,
    FILTER_STATE_OFF_ITEM_INDEX, FILTER_STATE_OFF_STEP_COUNT, FILTER_STATE_STRIDE_FLOATS,
    FILTER_STEP_OFF_ITEM_INDEX, FILTER_STEP_OFF_KIND, FILTER_STEP_OFF_STEP_INDEX,
    FILTER_STEP_OFF_VALUE, FILTER_STEP_STRIDE_FLOATS, GROUP_OFF_BLEND_CODE,
    GROUP_OFF_CLOSE_ITEM_INDEX, GROUP_OFF_FLAGS, GROUP_OFF_GROUP_ID, GROUP_OFF_ISOLATED,
    GROUP_OFF_ISOLATION_CODE, GROUP_OFF_ITEM_END, GROUP_OFF_ITEM_START, GROUP_OFF_NODE_ID,
    GROUP_OFF_OPEN_ITEM_INDEX, GROUP_OFF_OPACITY, GROUP_OFF_PSEUDO, GROUP_STRIDE_FLOATS,
    INSTANCE_FLAG_CLIP_PATH, ISOLATION_CODE_AUTO, ISOLATION_CODE_ISOLATE, ITEM_MATRIX_OFF_MATRIX,
    ITEM_MATRIX_OFF_ORIGIN, ITEM_MATRIX_STRIDE_FLOATS, ITEM_OFF_AUX_HANDLE, ITEM_OFF_BORDER_COLOR,
    ITEM_OFF_BORDER_WIDTH, ITEM_OFF_CLIP_PRESENT, ITEM_OFF_CLIP_RECT, ITEM_OFF_COLOR,
    ITEM_OFF_EXTRA, ITEM_OFF_FLAGS, ITEM_OFF_KIND, ITEM_OFF_NODE_ID, ITEM_OFF_OPACITY,
    ITEM_OFF_PLACEHOLDER, ITEM_OFF_PSEUDO, ITEM_OFF_RECT, ITEM_OFF_ROLE,
    ITEM_OFF_TEXT_META, ITEM_OFF_TEXT_META2, ITEM_OFF_UV_RECT, ITEM_OFF_UV_RECT_PRESENT,
    ITEM_STRIDE_FLOATS, KIND_BACKDROP_BLUR, KIND_LAYER_QUAD, NODE_KIND_ELEMENT, NODE_KIND_PSEUDO,
    NODE_KIND_TEXT, NODE_STRIDE_U32, PSEUDO_CODE_AFTER, PSEUDO_CODE_BEFORE,
    PSEUDO_FLAG_CODE_SHIFT, PSEUDO_FLAG_CONTENT, ROLE_CODE_BACKGROUND, ROLE_CODE_BACKDROP_BLUR,
    ROLE_CODE_FILTER, ROLE_CODE_GROUP_CLOSE, ROLE_CODE_GROUP_OPEN, ROLE_CODE_PSEUDO_CONTENT,
    STATUS_INVALID_ARGUMENT, STATUS_INVALID_HANDLE, STATUS_OK, STATUS_PROTOCOL_ERROR,
    STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
};
use audit_ust1::{
    encode as ust1_encode, ClipPoint, ClipShapeRow, FilterRow, FilterStep, Length, SideTables,
    Ust1Document,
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

fn unset_axis() -> audit_ust1::Axis {
    audit_ust1::Axis::unset()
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

fn with_opacity(mut row: Vec<u32>, opacity: f32) -> Vec<u32> {
    row[83] = 1;
    row[84] = f32w(opacity);
    row
}

fn with_side_word(mut row: Vec<u32>, word: usize, value: u32) -> Vec<u32> {
    row[word] = value;
    row
}

fn with_clip_ref(row: Vec<u32>, id: u32) -> Vec<u32> {
    with_side_word(row, 111, id)
}

fn node(
    parent: i32,
    child_start: u32,
    child_count: u32,
    node_id: i32,
    style_row: u32,
    run_row: u32,
    kind: u32,
    rect_flags: u32,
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
    row[7] = rect_flags | if rect.is_some() { 1 } else { 0 };
    if let Some(r) = rect {
        for i in 0..4 {
            row[8 + i] = f32w(r[i]);
        }
    }
    row
}

fn pseudo_flags(code: u32, extra: u32) -> u32 {
    (code << PSEUDO_FLAG_CODE_SHIFT) | extra
}

fn filter_step(kind: u32, value: f32) -> FilterStep {
    FilterStep {
        kind,
        value,
        resource_id: 0,
        shadow_ref: 0,
        offset_x: 0.0,
        offset_y: 0.0,
        blur: 0.0,
        color: [0.0, 0.0, 0.0, 1.0],
    }
}

fn drop_shadow_step(offset_x: f32, offset_y: f32, blur: f32, color: [f32; 4]) -> FilterStep {
    FilterStep {
        kind: FILTER_KIND_DROP_SHADOW,
        value: 0.0,
        resource_id: 0,
        shadow_ref: 0,
        offset_x,
        offset_y,
        blur,
        color,
    }
}

fn url_step(resource_id: u32) -> FilterStep {
    FilterStep {
        kind: FILTER_KIND_URL,
        value: 0.0,
        resource_id,
        shadow_ref: 0,
        offset_x: 0.0,
        offset_y: 0.0,
        blur: 0.0,
        color: [0.0, 0.0, 0.0, 0.0],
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

fn empty_tables() -> SideTables {
    SideTables::default()
}

fn doc_with_strings(tables: SideTables) -> Ust1Document {
    let mut max_resource = 0u32;
    for row in tables.filters.iter().chain(tables.backdrop_filters.iter()) {
        for step in &row.steps {
            if step.resource_id > max_resource {
                max_resource = step.resource_id;
            }
        }
    }
    let strings = (1..=max_resource)
        .map(|i| format!("https://example.invalid/{i}.svg"))
        .collect();
    Ust1Document {
        style_count: 0,
        strings,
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

fn set_side(handle: u32, tables: SideTables) -> u32 {
    let words = stream(&doc_with_strings(tables));
    unsafe { wasm_abi::air_render_set_side_tables(handle, words.as_ptr(), words.len() as u32) }
}

fn set_blend(handle: u32, rows: &[u32]) -> u32 {
    assert_eq!(rows.len() % BLEND_STRIDE_U32, 0);
    unsafe {
        wasm_abi::air_render_set_blend(handle, rows.as_ptr(), (rows.len() / BLEND_STRIDE_U32) as u32)
    }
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

fn item_matrix(handle: u32, index: usize) -> Vec<f32> {
    let count = wasm_abi::air_render_item_count(handle) as usize;
    let raw = read_f32_bits(
        wasm_abi::air_render_item_matrices_ptr(handle),
        count * ITEM_MATRIX_STRIDE_FLOATS,
    )
    .into_iter()
    .map(f32::from_bits)
    .collect::<Vec<f32>>();
    raw[index * ITEM_MATRIX_STRIDE_FLOATS..(index + 1) * ITEM_MATRIX_STRIDE_FLOATS].to_vec()
}

fn groups_of(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_group_count(handle) as usize;
    read_f32_bits(
        wasm_abi::air_render_group_ptr(handle),
        count * GROUP_STRIDE_FLOATS,
    )
    .into_iter()
    .map(f32::from_bits)
    .collect()
}

fn group_row(groups: &[f32], index: usize) -> &[f32] {
    &groups[index * GROUP_STRIDE_FLOATS..(index + 1) * GROUP_STRIDE_FLOATS]
}

fn filter_states_of(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_filter_state_count(handle) as usize;
    read_f32_bits(
        wasm_abi::air_render_filter_state_ptr(handle),
        count * FILTER_STATE_STRIDE_FLOATS,
    )
    .into_iter()
    .map(f32::from_bits)
    .collect()
}

fn filter_steps_of(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_filter_step_count(handle) as usize;
    read_f32_bits(
        wasm_abi::air_render_filter_step_ptr(handle),
        count * FILTER_STEP_STRIDE_FLOATS,
    )
    .into_iter()
    .map(f32::from_bits)
    .collect()
}

fn filter_functions_of(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_filter_function_count(handle) as usize;
    read_f32_bits(
        wasm_abi::air_render_filter_function_ptr(handle),
        count * FILTER_FUNCTION_STRIDE_FLOATS,
    )
    .into_iter()
    .map(f32::from_bits)
    .collect()
}

fn draw_map_of(handle: u32) -> Vec<u32> {
    let count = wasm_abi::air_render_draw_item_count(handle) as usize;
    read_u32s(wasm_abi::air_render_draw_items_ptr(handle), count)
}

fn state_row(states: &[f32], index: usize) -> &[f32] {
    &states[index * FILTER_STATE_STRIDE_FLOATS..(index + 1) * FILTER_STATE_STRIDE_FLOATS]
}

fn step_row(steps: &[f32], index: usize) -> &[f32] {
    &steps[index * FILTER_STEP_STRIDE_FLOATS..(index + 1) * FILTER_STEP_STRIDE_FLOATS]
}

fn function_row(functions: &[f32], index: usize) -> &[f32] {
    &functions[index * FILTER_FUNCTION_STRIDE_FLOATS..(index + 1) * FILTER_FUNCTION_STRIDE_FLOATS]
}

// ---------------------------------------------------------------------------
// 1. Export surface + blend staging validation
// ---------------------------------------------------------------------------

#[test]
fn abi_v4_surface_strides_and_blend_staging_validation() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(wasm_abi::air_render_group_stride_floats(), 12);
    assert_eq!(wasm_abi::air_render_filter_state_stride_floats(), 8);
    assert_eq!(wasm_abi::air_render_filter_step_stride_floats(), 4);
    assert_eq!(wasm_abi::air_render_filter_function_stride_floats(), 12);

    // Two-node tree: root id 40 + child id 41. Blend rows are indexed by tree
    // node row index: root blend multiply (1), child isolation isolate (1).
    let two_nodes = [
        node(-1, 0, 1, 40, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0])),
        node(0, 0, 0, 41, 1, u32::MAX, NODE_KIND_ELEMENT, 0, Some([5.0, 5.0, 20.0, 20.0])),
    ]
    .concat();
    let children = [1u32];
    let mut styles = style_row();
    styles.extend_from_slice(&with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));

    let handle = new_session();
    set_basic(handle, &two_nodes, &children, &styles);
    // row_count mismatch against the staged tree -> protocol error, rows kept.
    assert_eq!(set_blend(handle, &[1, 0]), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "blend-row-count-invalid");
    // Out-of-range codes -> protocol error.
    assert_eq!(set_blend(handle, &[17, 0, 0, 0]), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "blend-row-invalid");
    assert_eq!(set_blend(handle, &[0, 2, 0, 0]), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "blend-row-invalid");
    // Invalid argument: null pointer with non-zero count.
    assert_eq!(
        unsafe { wasm_abi::air_render_set_blend(handle, std::ptr::null(), 2) },
        STATUS_INVALID_ARGUMENT
    );
    // Invalid handle.
    assert_eq!(
        unsafe { wasm_abi::air_render_set_blend(0, [0u32, 0].as_ptr(), 1) },
        STATUS_INVALID_HANDLE
    );
    // Valid rows: root multiply, child isolate.
    assert_eq!(set_blend(handle, &[1, 0, 0, 1]), STATUS_OK);
    assert_eq!(protocol_error(handle), "");
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // Item order: root group-open(0), child group-open(1), child bg(2),
    // child group-close(3), root group-close(4).
    assert_eq!(wasm_abi::air_render_item_count(handle), 5);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_KIND], 9.0);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_NODE_ID], 40.0);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_NODE_ID], 41.0);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_NODE_ID], 41.0);
    assert_eq!(item_row(&items, 4)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    assert_eq!(item_row(&items, 4)[ITEM_OFF_NODE_ID], 40.0);
    for index in 0..5 {
        assert_eq!(item_row(&items, index)[ITEM_OFF_TEXT_META], 0.0);
        assert_eq!(item_row(&items, index)[ITEM_OFF_TEXT_META2], 0.0);
    }
    let groups = groups_of(handle);
    assert_eq!(groups.len(), 2 * GROUP_STRIDE_FLOATS);
    let root_group = group_row(&groups, 0);
    assert_eq!(root_group[GROUP_OFF_GROUP_ID], 0.0);
    assert_eq!(root_group[GROUP_OFF_NODE_ID], 40.0);
    assert_eq!(root_group[GROUP_OFF_OPEN_ITEM_INDEX], 0.0);
    assert_eq!(root_group[GROUP_OFF_CLOSE_ITEM_INDEX], 4.0);
    assert_eq!(root_group[GROUP_OFF_ITEM_START], 1.0);
    assert_eq!(root_group[GROUP_OFF_ITEM_END], 4.0);
    assert_eq!(root_group[GROUP_OFF_OPACITY], 1.0);
    assert_eq!(root_group[GROUP_OFF_BLEND_CODE], 1.0);
    assert_eq!(root_group[GROUP_OFF_ISOLATION_CODE], 0.0);
    assert_eq!(root_group[GROUP_OFF_ISOLATED], 1.0);
    assert_eq!(root_group[GROUP_OFF_PSEUDO], 0.0);
    assert_eq!(root_group[GROUP_OFF_FLAGS], 0.0);
    let child_group = group_row(&groups, 1);
    assert_eq!(child_group[GROUP_OFF_GROUP_ID], 1.0);
    assert_eq!(child_group[GROUP_OFF_NODE_ID], 41.0);
    assert_eq!(child_group[GROUP_OFF_OPEN_ITEM_INDEX], 1.0);
    assert_eq!(child_group[GROUP_OFF_CLOSE_ITEM_INDEX], 3.0);
    assert_eq!(child_group[GROUP_OFF_ITEM_START], 2.0);
    assert_eq!(child_group[GROUP_OFF_ITEM_END], 3.0);
    assert_eq!(child_group[GROUP_OFF_BLEND_CODE], 0.0);
    assert_eq!(child_group[GROUP_OFF_ISOLATION_CODE], 1.0);
    // Draw map excludes both group marker roles and keeps the background box.
    assert_eq!(draw_map_of(handle), vec![2u32]);
    // Group marker row contract: kind LAYER_QUAD, white color, extra zeros,
    // DEFAULT_UV, auxHandle -1, flags 0, transparent border.
    let open = item_row(&items, 0);
    assert_eq!(open[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [1.0, 1.0, 1.0, 1.0]);
    assert_eq!(open[ITEM_OFF_BORDER_COLOR..ITEM_OFF_BORDER_COLOR + 4], [0.0; 4]);
    assert_eq!(open[ITEM_OFF_BORDER_WIDTH], 0.0);
    assert_eq!(open[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4], [0.0; 4]);
    assert_eq!(open[ITEM_OFF_UV_RECT_PRESENT], 1.0);
    assert_eq!(open[ITEM_OFF_UV_RECT..ITEM_OFF_UV_RECT + 4], [0.0, 0.0, 1.0, 1.0]);
    assert_eq!(open[ITEM_OFF_AUX_HANDLE], -1.0);
    assert_eq!(open[ITEM_OFF_FLAGS], 0.0);
    assert_eq!(open[ITEM_OFF_OPACITY], 1.0);
    assert_eq!(open[ITEM_OFF_RECT..ITEM_OFF_RECT + 4], [0.0, 0.0, 100.0, 60.0]);
    assert_eq!(open[ITEM_OFF_PSEUDO], 0.0);
    let matrix = item_matrix(handle, 0);
    assert_eq!(matrix[ITEM_MATRIX_OFF_MATRIX..ITEM_MATRIX_OFF_MATRIX + 6], [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
    assert_eq!(matrix[ITEM_MATRIX_OFF_ORIGIN..ITEM_MATRIX_OFF_ORIGIN + 2], [0.0, 0.0]);
    wasm_abi::air_render_session_free(handle);

    // Max valid codes (plus-lighter 16 / isolate 1) accepted; zero rows clear.
    let handle = new_session();
    set_basic(handle, &two_nodes, &children, &styles);
    assert_eq!(set_blend(handle, &[BLEND_CODE_MAX, 1, 0, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let groups = groups_of(handle);
    assert_eq!(group_row(&groups, 0)[GROUP_OFF_BLEND_CODE], BLEND_CODE_PLUS_LIGHTER as f32);
    assert_eq!(group_row(&groups, 0)[GROUP_OFF_ISOLATION_CODE], 1.0);
    assert_eq!(set_blend(handle, &[]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(groups_of(handle).len(), 0);
    wasm_abi::air_render_session_free(handle);

    // set_blend before a tree is staged: non-zero rows mismatch node_count 0.
    let handle = new_session();
    assert_eq!(set_blend(handle, &[BLEND_CODE_NORMAL, ISOLATION_CODE_AUTO]), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "blend-row-count-invalid");
    // Staging a tree of a different size afterwards fails at build time.
    let one_node = node(-1, 0, 0, 42, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 10.0, 10.0]));
    set_basic(handle, &one_node, &[], &style_row());
    assert_eq!(set_blend(handle, &[1, 0]), STATUS_OK);
    let two_only = [
        node(-1, 0, 0, 43, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 10.0, 10.0])),
        node(-1, 0, 0, 44, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 10.0, 10.0])),
    ]
    .concat();
    assert_eq!(
        unsafe { wasm_abi::air_render_set_tree(handle, two_only.as_ptr(), two_only.len() as u32, [].as_ptr(), 0) },
        STATUS_OK
    );
    // set_tree now has 2 nodes while blend rows hold 1 -> build protocol error.
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "blend-row-count-invalid");
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 2. Full filter state resolution (filters table 4, word 112)
// ---------------------------------------------------------------------------

#[test]
fn filters_full_state_color_steps_alpha_blur_and_tables() {
    let nodes = node(-1, 0, 0, 50, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0]));
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_bg(
            with_side_word(style_row(), 112, 1),
            [0.2, 0.4, 0.6, 1.0],
        ),
    );
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BRIGHTNESS, 0.5),
            filter_step(FILTER_KIND_CONTRAST, 2.0),
            filter_step(FILTER_KIND_GRAYSCALE, 0.5),
            filter_step(FILTER_KIND_INVERT, 0.25),
            filter_step(FILTER_KIND_SATURATE, 2.0),
            filter_step(FILTER_KIND_SEPIA, 0.5),
            filter_step(FILTER_KIND_HUE_ROTATE, 90.0),
            filter_step(FILTER_KIND_OPACITY, 0.5),
            filter_step(FILTER_KIND_BLUR, 2.0),
            filter_step(FILTER_KIND_OPACITY, 0.5),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // Items: background(0), filter LAYER_QUAD(1).
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    let filter = item_row(&items, 1);
    assert_eq!(filter[ITEM_OFF_KIND], KIND_LAYER_QUAD as f32);
    assert_eq!(filter[ITEM_OFF_ROLE], ROLE_CODE_FILTER as f32);
    assert_eq!(filter[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4], [2.0, 0.0, 0.0, 0.0]);
    assert_eq!(filter[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [1.0, 1.0, 1.0, 1.0]);
    assert_eq!(filter[ITEM_OFF_UV_RECT_PRESENT], 1.0);
    assert_eq!(filter[ITEM_OFF_UV_RECT..ITEM_OFF_UV_RECT + 4], [0.0, 0.0, 1.0, 1.0]);
    assert_eq!(filter[ITEM_OFF_AUX_HANDLE], -1.0);
    assert_eq!(draw_map_of(handle), vec![0u32]);

    let states = filter_states_of(handle);
    assert_eq!(states.len(), FILTER_STATE_STRIDE_FLOATS);
    let state = state_row(&states, 0);
    assert_eq!(state[FILTER_STATE_OFF_ITEM_INDEX], 1.0);
    assert_eq!(state[FILTER_STATE_OFF_STEP_COUNT], 7.0);
    assert_eq!(state[FILTER_STATE_OFF_FUNCTION_COUNT], 10.0);
    assert_eq!(state[FILTER_STATE_OFF_BLUR_PX], 2.0);
    assert_eq!(state[FILTER_STATE_OFF_ALPHA], 0.25);
    let expected_flags = FILTER_STATE_FLAG_SUPPORTED
        | FILTER_STATE_FLAG_HAS_COLOR_OPS
        | FILTER_STATE_FLAG_NEEDS_OFFSCREEN_PASS
        | FILTER_STATE_FLAG_HAS_STEPS_WORK
        | FILTER_STATE_FLAG_HAS_ALPHA_WORK
        | FILTER_STATE_FLAG_HAS_BLUR_WORK;
    assert_eq!(state[FILTER_STATE_OFF_FLAGS], expected_flags as f32);
    assert_eq!(state[6], 0.0);
    assert_eq!(state[7], 0.0);

    let steps = filter_steps_of(handle);
    assert_eq!(steps.len(), 7 * FILTER_STEP_STRIDE_FLOATS);
    let expected_steps: [(f32, f32); 7] = [
        (FILTER_KIND_BRIGHTNESS as f32, 0.5),
        (FILTER_KIND_CONTRAST as f32, 2.0),
        (FILTER_KIND_GRAYSCALE as f32, 0.5),
        (FILTER_KIND_INVERT as f32, 0.25),
        (FILTER_KIND_SATURATE as f32, 2.0),
        (FILTER_KIND_SEPIA as f32, 0.5),
        (FILTER_KIND_HUE_ROTATE as f32, 90.0),
    ];
    for (i, (kind, value)) in expected_steps.iter().enumerate() {
        let row = step_row(&steps, i);
        assert_eq!(row[FILTER_STEP_OFF_ITEM_INDEX], 1.0, "step {i}");
        assert_eq!(row[FILTER_STEP_OFF_STEP_INDEX], i as f32, "step {i}");
        assert_eq!(row[FILTER_STEP_OFF_KIND], *kind, "step {i}");
        assert_eq!(row[FILTER_STEP_OFF_VALUE], *value, "step {i}");
    }

    let functions = filter_functions_of(handle);
    assert_eq!(functions.len(), 10 * FILTER_FUNCTION_STRIDE_FLOATS);
    let expected_functions: [(f32, f32); 10] = [
        (FILTER_KIND_BRIGHTNESS as f32, 0.5),
        (FILTER_KIND_CONTRAST as f32, 2.0),
        (FILTER_KIND_GRAYSCALE as f32, 0.5),
        (FILTER_KIND_INVERT as f32, 0.25),
        (FILTER_KIND_SATURATE as f32, 2.0),
        (FILTER_KIND_SEPIA as f32, 0.5),
        (FILTER_KIND_HUE_ROTATE as f32, 90.0),
        (FILTER_KIND_OPACITY as f32, 0.5),
        (FILTER_KIND_BLUR as f32, 2.0),
        (FILTER_KIND_OPACITY as f32, 0.5),
    ];
    for (i, (kind, value)) in expected_functions.iter().enumerate() {
        let row = function_row(&functions, i);
        assert_eq!(row[FILTER_FUNCTION_OFF_ITEM_INDEX], 1.0, "fn {i}");
        assert_eq!(row[FILTER_FUNCTION_OFF_FUNCTION_INDEX], i as f32, "fn {i}");
        assert_eq!(row[FILTER_FUNCTION_OFF_KIND], *kind, "fn {i}");
        assert_eq!(row[FILTER_FUNCTION_OFF_VALUE], *value, "fn {i}");
        assert_eq!(row[FILTER_FUNCTION_OFF_OFFSET_X], 0.0, "fn {i}");
        assert_eq!(row[FILTER_FUNCTION_OFF_OFFSET_Y], 0.0, "fn {i}");
        assert_eq!(row[FILTER_FUNCTION_OFF_BLUR], 0.0, "fn {i}");
        assert_eq!(
            row[FILTER_FUNCTION_OFF_COLOR..FILTER_FUNCTION_OFF_COLOR + 4],
            [0.0; 4],
            "fn {i}"
        );
        assert_eq!(row[FILTER_FUNCTION_OFF_RESOURCE_ID], 0.0, "fn {i}");
    }
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn filters_truncation_alpha_fold_identity_and_paint_work_rules() {
    let nodes = node(-1, 0, 0, 51, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0]));

    // 9 colour-matrix functions + opacity(0.5) after the truncation point:
    // steps keep the first 8, truncated -> unsupported chain>8, opacity folds
    // into alpha even past truncation.
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_side_word(style_row(), 112, 1),
    );
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BRIGHTNESS, 0.5),
            filter_step(FILTER_KIND_CONTRAST, 2.0),
            filter_step(FILTER_KIND_GRAYSCALE, 0.5),
            filter_step(FILTER_KIND_INVERT, 0.25),
            filter_step(FILTER_KIND_SATURATE, 2.0),
            filter_step(FILTER_KIND_SEPIA, 0.5),
            filter_step(FILTER_KIND_HUE_ROTATE, 90.0),
            filter_step(FILTER_KIND_BRIGHTNESS, 0.25),
            filter_step(FILTER_KIND_CONTRAST, 0.5),
            filter_step(FILTER_KIND_OPACITY, 0.5),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_KIND], KIND_LAYER_QUAD as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_FILTER as f32);
    assert_eq!(
        item_row(&items, 0)[ITEM_OFF_EXTRA..ITEM_OFF_EXTRA + 4],
        [0.0, 0.0, 0.0, 0.0]
    );
    let states = filter_states_of(handle);
    let state = state_row(&states, 0);
    assert_eq!(state[FILTER_STATE_OFF_ITEM_INDEX], 0.0);
    assert_eq!(state[FILTER_STATE_OFF_STEP_COUNT], 8.0);
    assert_eq!(state[FILTER_STATE_OFF_FUNCTION_COUNT], 10.0);
    assert_eq!(state[FILTER_STATE_OFF_BLUR_PX], 0.0);
    assert_eq!(state[FILTER_STATE_OFF_ALPHA], 0.5);
    let expected_flags = FILTER_STATE_FLAG_TRUNCATED
        | FILTER_STATE_FLAG_HAS_COLOR_OPS
        | FILTER_STATE_FLAG_HAS_STEPS_WORK
        | FILTER_STATE_FLAG_HAS_ALPHA_WORK;
    assert_eq!(state[FILTER_STATE_OFF_FLAGS], expected_flags as f32);
    let steps = filter_steps_of(handle);
    assert_eq!(steps.len(), 8 * FILTER_STEP_STRIDE_FLOATS);
    // The 9th colour matrix function (contrast 0.5) is dropped from steps.
    let last = step_row(&steps, 7);
    assert_eq!(last[FILTER_STEP_OFF_KIND], FILTER_KIND_BRIGHTNESS as f32);
    assert_eq!(last[FILTER_STEP_OFF_VALUE], 0.25);
    // Function table still carries every function (10 rows incl. both tail fns).
    let functions = filter_functions_of(handle);
    assert_eq!(functions.len(), 10 * FILTER_FUNCTION_STRIDE_FLOATS);
    let last_fn = function_row(&functions, 9);
    assert_eq!(last_fn[FILTER_FUNCTION_OFF_KIND], FILTER_KIND_OPACITY as f32);
    assert_eq!(last_fn[FILTER_FUNCTION_OFF_VALUE], 0.5);
    wasm_abi::air_render_session_free(handle);

    // Identity-only chain (all exact identity steps + opacity(1)) emits no
    // item and no descriptor rows.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BRIGHTNESS, 1.0),
            filter_step(FILTER_KIND_CONTRAST, 1.0),
            filter_step(FILTER_KIND_GRAYSCALE, 0.0),
            filter_step(FILTER_KIND_INVERT, 0.0),
            filter_step(FILTER_KIND_SATURATE, 1.0),
            filter_step(FILTER_KIND_SEPIA, 0.0),
            filter_step(FILTER_KIND_HUE_ROTATE, 0.0),
            filter_step(FILTER_KIND_OPACITY, 1.0),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_state_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_step_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_function_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Single-function paint-work/null-state cases:
    // brightness(1), opacity(1), blur(0), hue-rotate(0) -> no item.
    for (steps, label) in [
        (vec![filter_step(FILTER_KIND_BRIGHTNESS, 1.0)], "brightness(1)"),
        (vec![filter_step(FILTER_KIND_OPACITY, 1.0)], "opacity(1)"),
        (vec![filter_step(FILTER_KIND_BLUR, 0.0)], "blur(0)"),
        (vec![filter_step(FILTER_KIND_HUE_ROTATE, 0.0)], "hue-rotate(0)"),
    ] {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
        let mut tables = empty_tables();
        tables.filters.push(FilterRow { steps });
        assert_eq!(set_side(handle, tables), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK, "{label}");
        assert_eq!(wasm_abi::air_render_item_count(handle), 0, "{label}");
        assert_eq!(wasm_abi::air_render_filter_state_count(handle), 0, "{label}");
        wasm_abi::air_render_session_free(handle);
    }

    // opacity(0.5) alone: emits with extra blur 0, zero steps, alpha work only.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_OPACITY, 0.5)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_EXTRA], 0.0);
    let states = filter_states_of(handle);
    let state = state_row(&states, 0);
    assert_eq!(state[FILTER_STATE_OFF_STEP_COUNT], 0.0);
    assert_eq!(state[FILTER_STATE_OFF_FUNCTION_COUNT], 1.0);
    assert_eq!(state[FILTER_STATE_OFF_ALPHA], 0.5);
    assert_eq!(
        state[FILTER_STATE_OFF_FLAGS],
        (FILTER_STATE_FLAG_SUPPORTED | FILTER_STATE_FLAG_HAS_ALPHA_WORK) as f32
    );
    assert_eq!(wasm_abi::air_render_filter_step_count(handle), 0);
    let functions = filter_functions_of(handle);
    assert_eq!(functions.len(), FILTER_FUNCTION_STRIDE_FLOATS);
    let function = function_row(&functions, 0);
    assert_eq!(function[FILTER_FUNCTION_OFF_KIND], FILTER_KIND_OPACITY as f32);
    assert_eq!(function[FILTER_FUNCTION_OFF_VALUE], 0.5);
    wasm_abi::air_render_session_free(handle);

    // hue-rotate(360) is not exact identity -> emits.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_HUE_ROTATE, 360.0)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let states = filter_states_of(handle);
    let state = state_row(&states, 0);
    assert_eq!(
        state[FILTER_STATE_OFF_FLAGS],
        (FILTER_STATE_FLAG_SUPPORTED
            | FILTER_STATE_FLAG_HAS_COLOR_OPS
            | FILTER_STATE_FLAG_HAS_STEPS_WORK) as f32
    );
    let steps = filter_steps_of(handle);
    let step = step_row(&steps, 0);
    assert_eq!(step[FILTER_STEP_OFF_KIND], FILTER_KIND_HUE_ROTATE as f32);
    assert_eq!(step[FILTER_STEP_OFF_VALUE], 360.0);
    wasm_abi::air_render_session_free(handle);

    // url-only chain: no paint work -> no item (url does not count as work).
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![url_step(7)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_state_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // url + brightness(0.5): emits, supported false (url), has_url, step row.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![url_step(7), filter_step(FILTER_KIND_BRIGHTNESS, 0.5)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let states = filter_states_of(handle);
    let state = state_row(&states, 0);
    assert_eq!(state[FILTER_STATE_OFF_STEP_COUNT], 1.0);
    assert_eq!(state[FILTER_STATE_OFF_FUNCTION_COUNT], 2.0);
    assert_eq!(state[FILTER_STATE_OFF_BLUR_PX], 0.0);
    assert_eq!(state[FILTER_STATE_OFF_ALPHA], 1.0);
    assert_eq!(
        state[FILTER_STATE_OFF_FLAGS],
        (FILTER_STATE_FLAG_HAS_COLOR_OPS
            | FILTER_STATE_FLAG_HAS_URL
            | FILTER_STATE_FLAG_HAS_STEPS_WORK) as f32
    );
    let functions = filter_functions_of(handle);
    let url = function_row(&functions, 0);
    assert_eq!(url[FILTER_FUNCTION_OFF_KIND], FILTER_KIND_URL as f32);
    assert_eq!(url[FILTER_FUNCTION_OFF_VALUE], 0.0);
    assert_eq!(url[FILTER_FUNCTION_OFF_RESOURCE_ID], 7.0);
    wasm_abi::air_render_session_free(handle);

    // drop-shadow: emits with supported false, needsOffscreenPass, geometry in
    // the function table (clamped color, sanitized offsets/blur).
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BLUR, 0.0),
            drop_shadow_step(2.0, -3.0, 4.0, [1.0, 0.0, 0.5, 1.0]),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_EXTRA], 0.0);
    let states = filter_states_of(handle);
    let state = state_row(&states, 0);
    assert_eq!(state[FILTER_STATE_OFF_STEP_COUNT], 0.0);
    assert_eq!(state[FILTER_STATE_OFF_FUNCTION_COUNT], 2.0);
    assert_eq!(state[FILTER_STATE_OFF_BLUR_PX], 0.0);
    assert_eq!(state[FILTER_STATE_OFF_ALPHA], 1.0);
    assert_eq!(
        state[FILTER_STATE_OFF_FLAGS],
        (FILTER_STATE_FLAG_NEEDS_OFFSCREEN_PASS | FILTER_STATE_FLAG_HAS_DROP_SHADOW) as f32
    );
    let functions = filter_functions_of(handle);
    let blur_fn = function_row(&functions, 0);
    assert_eq!(blur_fn[FILTER_FUNCTION_OFF_KIND], FILTER_KIND_BLUR as f32);
    assert_eq!(blur_fn[FILTER_FUNCTION_OFF_VALUE], 0.0);
    let shadow = function_row(&functions, 1);
    assert_eq!(shadow[FILTER_FUNCTION_OFF_KIND], FILTER_KIND_DROP_SHADOW as f32);
    assert_eq!(shadow[FILTER_FUNCTION_OFF_VALUE], 0.0);
    assert_eq!(shadow[FILTER_FUNCTION_OFF_OFFSET_X], 2.0);
    assert_eq!(shadow[FILTER_FUNCTION_OFF_OFFSET_Y], -3.0);
    assert_eq!(shadow[FILTER_FUNCTION_OFF_BLUR], 4.0);
    assert_eq!(
        shadow[FILTER_FUNCTION_OFF_COLOR..FILTER_FUNCTION_OFF_COLOR + 4],
        [1.0, 0.0, 0.5, 1.0]
    );
    assert_eq!(shadow[FILTER_FUNCTION_OFF_RESOURCE_ID], 0.0);
    wasm_abi::air_render_session_free(handle);

    // url + blur(2): emits, blurPx 2, supported false (url), needsOffscreen.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![url_step(9), filter_step(FILTER_KIND_BLUR, 2.0)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_EXTRA], 2.0);
    let states = filter_states_of(handle);
    let state = state_row(&states, 0);
    assert_eq!(state[FILTER_STATE_OFF_BLUR_PX], 2.0);
    assert_eq!(
        state[FILTER_STATE_OFF_FLAGS],
        (FILTER_STATE_FLAG_NEEDS_OFFSCREEN_PASS
            | FILTER_STATE_FLAG_HAS_URL
            | FILTER_STATE_FLAG_HAS_BLUR_WORK) as f32
    );
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 3. Backdrop filter resolution (backdropFilters table 5, word 113)
// ---------------------------------------------------------------------------

#[test]
fn backdrop_filter_v4_ignores_non_blur_and_computes_rss() {
    let nodes = node(-1, 0, 0, 52, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0]));
    let backdrop_style = with_bg(with_side_word(style_row(), 113, 1), [0.2, 0.2, 0.2, 1.0]);

    // Non-blur-only rows never fail closed and emit no BACKDROP_BLUR item.
    for (steps, label) in [
        (vec![filter_step(FILTER_KIND_BRIGHTNESS, 0.5)], "brightness(0.5)"),
        (
            vec![
                drop_shadow_step(1.0, 2.0, 3.0, [0.0, 0.0, 0.0, 1.0]),
                url_step(5),
            ],
            "drop-shadow+url",
        ),
        (vec![filter_step(FILTER_KIND_BLUR, 0.0)], "blur(0)"),
    ] {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &backdrop_style);
        let mut tables = empty_tables();
        tables.backdrop_filters.push(FilterRow { steps });
        assert_eq!(set_side(handle, tables), STATUS_OK, "{label}");
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK, "{label}");
        assert_eq!(wasm_abi::air_render_item_count(handle), 1, "{label}");
        let items = items_f32(handle);
        assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32, "{label}");
        assert_eq!(draw_map_of(handle), vec![0u32], "{label}");
        wasm_abi::air_render_session_free(handle);
    }

    // blur(2) + url + brightness(0.5) + drop-shadow: RSS only over blur steps.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &backdrop_style);
    let mut tables = empty_tables();
    tables.backdrop_filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BLUR, 2.0),
            url_step(5),
            filter_step(FILTER_KIND_BRIGHTNESS, 0.5),
            drop_shadow_step(1.0, 2.0, 3.0, [0.0, 0.0, 0.0, 1.0]),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_KIND], KIND_BACKDROP_BLUR as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKDROP_BLUR as f32);
    assert!((item_row(&items, 0)[ITEM_OFF_EXTRA] - 2.0).abs() < 1e-6);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(draw_map_of(handle), vec![1u32]);
    // Backdrop rows never produce filter-state descriptors.
    assert_eq!(wasm_abi::air_render_filter_state_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // blur(2) + blur(3) -> sqrt(13).
    let handle = new_session();
    set_basic(handle, &nodes, &[], &backdrop_style);
    let mut tables = empty_tables();
    tables.backdrop_filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BLUR, 2.0),
            filter_step(FILTER_KIND_BLUR, 3.0),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert!((item_row(&items, 0)[ITEM_OFF_EXTRA] - 13.0f32.sqrt()).abs() < 1e-6);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 4. Group markers, opacity / groupOpacity semantics, group table
// ---------------------------------------------------------------------------

#[test]
fn blend_and_isolation_emit_group_markers_and_opacity_semantics() {
    // Root opacity 0.5 + bg, own blend multiply: group emitted, group opacity
    // 0.5, own box paints at opacity 1 (alpha not pre-multiplied).
    let nodes = node(-1, 0, 0, 60, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 20.0, 100.0, 60.0]));
    let style = with_bg(with_opacity(style_row(), 0.5), [0.2, 0.4, 0.6, 1.0]);
    let handle = new_session();
    set_basic(handle, &nodes, &[], &style);
    assert_eq!(set_blend(handle, &[1, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 3);
    let items = items_f32(handle);
    // open(0), background(1), close(2)
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_OPACITY], 0.5);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_RECT..ITEM_OFF_RECT + 4], [10.0, 20.0, 100.0, 60.0]);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_OPACITY], 1.0);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [0.2, 0.4, 0.6, 1.0]);
    let close = item_row(&items, 2);
    assert_eq!(close[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    assert_eq!(close[ITEM_OFF_OPACITY], 0.5);
    assert_eq!(close[ITEM_OFF_RECT..ITEM_OFF_RECT + 4], [10.0, 20.0, 100.0, 60.0]);
    let groups = groups_of(handle);
    assert_eq!(groups.len(), GROUP_STRIDE_FLOATS);
    let group = group_row(&groups, 0);
    assert_eq!(group[GROUP_OFF_ITEM_START], 1.0);
    assert_eq!(group[GROUP_OFF_ITEM_END], 2.0);
    assert_eq!(group[GROUP_OFF_OPACITY], 0.5);
    assert_eq!(group[GROUP_OFF_BLEND_CODE], 1.0);
    assert_eq!(group[GROUP_OFF_ISOLATION_CODE], 0.0);
    assert_eq!(draw_map_of(handle), vec![1u32]);
    wasm_abi::air_render_session_free(handle);

    // Isolation isolate alone (blend normal) also forms a group.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg(style_row(), [0.2, 0.4, 0.6, 1.0]));
    assert_eq!(set_blend(handle, &[0, ISOLATION_CODE_ISOLATE]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 3);
    let groups = groups_of(handle);
    let group = group_row(&groups, 0);
    assert_eq!(group[GROUP_OFF_BLEND_CODE], 0.0);
    assert_eq!(group[GROUP_OFF_ISOLATION_CODE], 1.0);
    assert_eq!(group[GROUP_OFF_OPACITY], 1.0);
    wasm_abi::air_render_session_free(handle);

    // opacity 0.5 without any trigger: no group, legacy per-item multiply.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &style);
    assert_eq!(set_blend(handle, &[BLEND_CODE_NORMAL, ISOLATION_CODE_AUTO]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    assert_eq!(wasm_abi::air_render_group_count(handle), 0);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_OPACITY], 0.5);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [0.2, 0.4, 0.6, 0.5]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn opacity_groups_follow_resolved_trigger_rules() {
    // Ancestor opacity 0.5 + child element rows; each case checks whether the
    // ancestor forms a group from the resolved descendant trigger.
    let make_tree = |child_style_row: u32, child_kind: u32, child_flags: u32| {
        let mut n = Vec::new();
        n.extend_from_slice(&node(
            -1,
            0,
            1,
            70,
            0,
            u32::MAX,
            NODE_KIND_ELEMENT,
            0,
            Some([0.0, 0.0, 100.0, 60.0]),
        ));
        n.extend_from_slice(&node(
            0,
            0,
            0,
            71,
            child_style_row,
            u32::MAX,
            child_kind,
            child_flags,
            Some([5.0, 5.0, 20.0, 20.0]),
        ));
        n
    };
    let root_style = with_bg(with_opacity(style_row(), 0.5), [0.2, 0.2, 0.2, 1.0]);

    // (a) descendant non-identity filter triggers the ancestor group.
    let handle = new_session();
    let mut styles = root_style.clone();
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]));
    set_basic(handle, &make_tree(1, NODE_KIND_ELEMENT, 0), &[1u32], &styles);
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_BRIGHTNESS, 0.5)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // open(0), root bg(1), child bg(2), child filter(3), close(4).
    assert_eq!(wasm_abi::air_render_item_count(handle), 5);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 4)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    // Items inside the group paint at opacity 1 (group opacity 0.5 applies once).
    assert_eq!(item_row(&items, 1)[ITEM_OFF_OPACITY], 1.0);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_OPACITY], 1.0);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_OPACITY], 1.0);
    let groups = groups_of(handle);
    assert_eq!(groups.len(), GROUP_STRIDE_FLOATS);
    let group = group_row(&groups, 0);
    assert_eq!(group[GROUP_OFF_NODE_ID], 70.0);
    assert_eq!(group[GROUP_OFF_OPACITY], 0.5);
    assert_eq!(draw_map_of(handle), vec![1u32, 2]);
    wasm_abi::air_render_session_free(handle);

    // (b) descendant identity-only filter does NOT trigger a group.
    let handle = new_session();
    let mut styles = root_style.clone();
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]));
    set_basic(handle, &make_tree(1, NODE_KIND_ELEMENT, 0), &[1u32], &styles);
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BRIGHTNESS, 1.0),
            filter_step(FILTER_KIND_OPACITY, 1.0),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_group_count(handle), 0);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_OPACITY], 0.5);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_OPACITY], 0.5);
    wasm_abi::air_render_session_free(handle);

    // (c) descendant url-only filter does NOT trigger a group.
    let handle = new_session();
    let mut styles = root_style.clone();
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]));
    set_basic(handle, &make_tree(1, NODE_KIND_ELEMENT, 0), &[1u32], &styles);
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![url_step(3)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_group_count(handle), 0);
    // url-only child emits no filter item either.
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    wasm_abi::air_render_session_free(handle);

    // (d) descendant blur(0) filter does NOT trigger a group.
    let handle = new_session();
    let mut styles = root_style.clone();
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]));
    set_basic(handle, &make_tree(1, NODE_KIND_ELEMENT, 0), &[1u32], &styles);
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_BLUR, 0.0)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_group_count(handle), 0);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    wasm_abi::air_render_session_free(handle);

    // (e) descendant drop-shadow filter DOES trigger a group.
    let handle = new_session();
    let mut styles = root_style.clone();
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]));
    set_basic(handle, &make_tree(1, NODE_KIND_ELEMENT, 0), &[1u32], &styles);
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![drop_shadow_step(1.0, 1.0, 2.0, [0.0, 0.0, 0.0, 1.0])],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_group_count(handle), 1);
    wasm_abi::air_render_session_free(handle);

    // (f) descendant non-blur backdrop does NOT trigger; blur backdrop DOES.
    for (backdrop_steps, expect_group) in [
        (vec![filter_step(FILTER_KIND_BRIGHTNESS, 0.5)], false),
        (vec![filter_step(FILTER_KIND_BLUR, 1.0)], true),
    ] {
        let handle = new_session();
        let mut styles = root_style.clone();
        styles.extend_from_slice(&with_bg(with_side_word(style_row(), 113, 1), [1.0, 0.0, 0.0, 1.0]));
        set_basic(handle, &make_tree(1, NODE_KIND_ELEMENT, 0), &[1u32], &styles);
        let mut tables = empty_tables();
        tables.backdrop_filters.push(FilterRow {
            steps: backdrop_steps,
        });
        assert_eq!(set_side(handle, tables), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
        assert_eq!(
            wasm_abi::air_render_group_count(handle),
            if expect_group { 1 } else { 0 }
        );
        wasm_abi::air_render_session_free(handle);
    }

    // (g) descendant pseudo carrying a filter trigger triggers the ancestor
    // group (pseudo buckets count in the subtree scan).
    let handle = new_session();
    let mut styles = root_style.clone();
    // style 1 = pseudo style (filter ref), style 2 = origin element style
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 1), [0.3, 0.3, 0.3, 1.0]));
    styles.extend_from_slice(&with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
    let mut nodes = Vec::new();
    nodes.extend_from_slice(&node(-1, 0, 1, 70, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0])));
    // origin element lists its pseudo child (root children CSR [origin],
    // origin children CSR [pseudo] -> children = [1, 2]).
    nodes.extend_from_slice(&node(0, 1, 1, 72, 2, u32::MAX, NODE_KIND_ELEMENT, 0, Some([5.0, 5.0, 40.0, 20.0])));
    nodes.extend_from_slice(&node(
        1,
        0,
        0,
        72,
        1,
        u32::MAX,
        NODE_KIND_PSEUDO,
        pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT),
        Some([5.0, 5.0, 10.0, 10.0]),
    ));
    set_basic(handle, &nodes, &[1u32, 2], &styles);
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_BRIGHTNESS, 0.5)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_group_count(handle), 1);
    let groups = groups_of(handle);
    assert_eq!(group_row(&groups, 0)[GROUP_OFF_NODE_ID], 70.0);
    wasm_abi::air_render_session_free(handle);

    // (h) descendant blend receives its own group; ancestor opacity 0.5 also
    // groups (subtree trigger) and the nested group folds the incoming opacity
    // once (groupOpacity = clamp01(1 * child opacity)).
    let handle = new_session();
    let mut styles = root_style.clone();
    styles.extend_from_slice(&with_bg(with_opacity(style_row(), 0.5), [1.0, 0.0, 0.0, 1.0]));
    set_basic(handle, &make_tree(1, NODE_KIND_ELEMENT, 0), &[1u32], &styles);
    // node 0 = root, node 1 = child -> blend rows: root normal/auto, child multiply.
    assert_eq!(set_blend(handle, &[0, 0, 1, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let groups = groups_of(handle);
    assert_eq!(groups.len(), 2 * GROUP_STRIDE_FLOATS);
    let outer = group_row(&groups, 0);
    assert_eq!(outer[GROUP_OFF_NODE_ID], 70.0);
    assert_eq!(outer[GROUP_OFF_OPEN_ITEM_INDEX], 0.0);
    // Items: outer open(0), root bg(1), inner open(2), child bg(3), inner
    // close(4), outer close(5).
    assert_eq!(outer[GROUP_OFF_CLOSE_ITEM_INDEX], 5.0);
    assert_eq!(outer[GROUP_OFF_ITEM_START], 1.0);
    assert_eq!(outer[GROUP_OFF_ITEM_END], 5.0);
    assert_eq!(outer[GROUP_OFF_OPACITY], 0.5);
    assert_eq!(outer[GROUP_OFF_BLEND_CODE], 0.0);
    let inner = group_row(&groups, 1);
    assert_eq!(inner[GROUP_OFF_GROUP_ID], 1.0);
    assert_eq!(inner[GROUP_OFF_NODE_ID], 71.0);
    assert_eq!(inner[GROUP_OFF_OPEN_ITEM_INDEX], 2.0);
    assert_eq!(inner[GROUP_OFF_CLOSE_ITEM_INDEX], 4.0);
    assert_eq!(inner[GROUP_OFF_ITEM_START], 3.0);
    assert_eq!(inner[GROUP_OFF_ITEM_END], 4.0);
    assert_eq!(inner[GROUP_OFF_OPACITY], 0.5);
    assert_eq!(inner[GROUP_OFF_BLEND_CODE], 1.0);
    let items = items_f32(handle);
    // root bg at index 1 and child bg at index 3 both paint at opacity 1.
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_OPACITY], 1.0);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_OPACITY], 1.0);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [1.0, 0.0, 0.0, 1.0]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn zero_rect_and_clipped_group_markers() {
    // Zero-size element with blend: no group is emitted, legacy opacity.
    let zero = node(-1, 0, 0, 80, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 0.0, 40.0]));
    let handle = new_session();
    set_basic(handle, &zero, &[], &with_bg(with_opacity(style_row(), 0.5), [1.0, 0.0, 0.0, 1.0]));
    assert_eq!(set_blend(handle, &[1, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_group_count(handle), 0);
    assert_eq!(wasm_abi::air_render_item_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Child clipped away by the parent's overflow clip still emits group-open
    // and group-close markers (JS emits boundaries whenever rect is positive,
    // independent of rectIntersectsClip); its paint is skipped.
    let mut nodes = Vec::new();
    // parent: overflow clip (word 4 code 5 = clip), bg, rect [0,0,50,50]
    nodes.extend_from_slice(&node(-1, 0, 1, 81, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 50.0, 50.0])));
    nodes.extend_from_slice(&node(0, 0, 0, 82, 1, u32::MAX, NODE_KIND_ELEMENT, 0, Some([80.0, 80.0, 40.0, 40.0])));
    let mut styles = with_bg(style_row(), [0.2, 0.2, 0.2, 1.0]);
    styles[4] = 5; // overflow clip
    styles.extend_from_slice(&with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
    let handle = new_session();
    set_basic(handle, &nodes, &[1u32], &styles);
    assert_eq!(set_blend(handle, &[0, 0, 1, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // parent bg(0), child open(1), child close(2)
    assert_eq!(wasm_abi::air_render_item_count(handle), 3);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    // Markers carry the inherited clip rect (parent content box).
    assert_eq!(item_row(&items, 1)[ITEM_OFF_CLIP_PRESENT], 1.0);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_CLIP_RECT..ITEM_OFF_CLIP_RECT + 4], [0.0, 0.0, 50.0, 50.0]);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_CLIP_PRESENT], 1.0);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_CLIP_RECT..ITEM_OFF_CLIP_RECT + 4], [0.0, 0.0, 50.0, 50.0]);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_RECT..ITEM_OFF_RECT + 4], [80.0, 80.0, 40.0, 40.0]);
    let groups = groups_of(handle);
    assert_eq!(groups.len(), GROUP_STRIDE_FLOATS);
    let group = group_row(&groups, 0);
    assert_eq!(group[GROUP_OFF_OPEN_ITEM_INDEX], 1.0);
    assert_eq!(group[GROUP_OFF_CLOSE_ITEM_INDEX], 2.0);
    assert_eq!(group[GROUP_OFF_ITEM_START], 2.0);
    assert_eq!(group[GROUP_OFF_ITEM_END], 2.0);
    assert_eq!(draw_map_of(handle), vec![0u32]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn pseudo_groups_markers_and_own_trigger_rules() {
    let make_pseudo_tree = |pseudo_style_row: u32| {
        let mut nodes = Vec::new();
        nodes.extend_from_slice(&node(-1, 0, 1, 90, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0])));
        nodes.extend_from_slice(&node(
            0,
            0,
            0,
            90,
            pseudo_style_row,
            u32::MAX,
            NODE_KIND_PSEUDO,
            pseudo_flags(PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CONTENT),
            Some([5.0, 5.0, 20.0, 10.0]),
        ));
        nodes
    };
    let children = [1u32];

    // Pseudo blend multiply: open + bg + placeholder + close, pseudo word 68 on
    // every marker, group table pseudo = 1.
    let mut styles = style_row();
    styles.extend_from_slice(&with_bg(style_row(), [0.1, 0.2, 0.3, 1.0]));
    let handle = new_session();
    set_basic(handle, &make_pseudo_tree(1), &children, &styles);
    assert_eq!(set_blend(handle, &[0, 0, 1, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 4);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_PSEUDO], 1.0);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_PSEUDO], 1.0);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_ROLE], ROLE_CODE_PSEUDO_CONTENT as f32);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_PLACEHOLDER], 1.0);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_PSEUDO], 1.0);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_PSEUDO], 1.0);
    let groups = groups_of(handle);
    assert_eq!(groups.len(), GROUP_STRIDE_FLOATS);
    let group = group_row(&groups, 0);
    assert_eq!(group[GROUP_OFF_NODE_ID], 90.0);
    assert_eq!(group[GROUP_OFF_OPEN_ITEM_INDEX], 0.0);
    assert_eq!(group[GROUP_OFF_CLOSE_ITEM_INDEX], 3.0);
    assert_eq!(group[GROUP_OFF_ITEM_START], 1.0);
    assert_eq!(group[GROUP_OFF_ITEM_END], 3.0);
    assert_eq!(group[GROUP_OFF_PSEUDO], 1.0);
    assert_eq!(group[GROUP_OFF_BLEND_CODE], 1.0);
    assert_eq!(group[GROUP_OFF_OPACITY], 1.0);
    assert_eq!(draw_map_of(handle), vec![1u32, 2]);
    wasm_abi::air_render_session_free(handle);

    // Pseudo opacity 0.5 with no own trigger: no group, legacy multiply.
    let mut styles = style_row();
    styles.extend_from_slice(&with_opacity(with_bg(style_row(), [0.1, 0.2, 0.3, 1.0]), 0.5));
    let handle = new_session();
    set_basic(handle, &make_pseudo_tree(1), &children, &styles);
    assert_eq!(set_blend(handle, &[0, 0, 0, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_group_count(handle), 0);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_OPACITY], 0.5);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [0.1, 0.2, 0.3, 0.5]);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_OPACITY], 0.5);
    wasm_abi::air_render_session_free(handle);

    // Pseudo opacity 0.5 + own filter blur: own trigger forms group; group
    // opacity 0.5, items inside at opacity 1.
    let mut styles = style_row();
    styles.extend_from_slice(&with_opacity(
        with_bg(with_side_word(style_row(), 112, 1), [0.1, 0.2, 0.3, 1.0]),
        0.5,
    ));
    let handle = new_session();
    set_basic(handle, &make_pseudo_tree(1), &children, &styles);
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_BLUR, 1.5)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // open(0), bg(1), filter(2), placeholder(3), close(4)
    assert_eq!(wasm_abi::air_render_item_count(handle), 5);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_OPACITY], 0.5);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_OPACITY], 1.0);
    assert_eq!(item_row(&items, 1)[ITEM_OFF_COLOR..ITEM_OFF_COLOR + 4], [0.1, 0.2, 0.3, 1.0]);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_ROLE], ROLE_CODE_FILTER as f32);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_OPACITY], 1.0);
    assert_eq!(item_row(&items, 4)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    assert_eq!(item_row(&items, 4)[ITEM_OFF_OPACITY], 0.5);
    let groups = groups_of(handle);
    let group = group_row(&groups, 0);
    assert_eq!(group[GROUP_OFF_PSEUDO], 1.0);
    assert_eq!(group[GROUP_OFF_OPACITY], 0.5);
    assert_eq!(group[GROUP_OFF_BLEND_CODE], 0.0);
    assert_eq!(group[GROUP_OFF_ISOLATION_CODE], 0.0);
    // Pseudo is an own-trigger-only rule: a descendant trigger never exists,
    // and a sibling's trigger does not leak into the pseudo.
    wasm_abi::air_render_session_free(handle);

    // Pseudo isolation isolate forms a group with blend 0 isolation 1.
    let mut styles = style_row();
    styles.extend_from_slice(&with_bg(style_row(), [0.1, 0.2, 0.3, 1.0]));
    let handle = new_session();
    set_basic(handle, &make_pseudo_tree(1), &children, &styles);
    assert_eq!(set_blend(handle, &[0, 0, 0, ISOLATION_CODE_ISOLATE]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let groups = groups_of(handle);
    assert_eq!(groups.len(), GROUP_STRIDE_FLOATS);
    assert_eq!(group_row(&groups, 0)[GROUP_OFF_ISOLATION_CODE], 1.0);
    // ::after pseudo code 2 propagates into marker word 68 and group table.
    wasm_abi::air_render_session_free(handle);

    let mut nodes = Vec::new();
    nodes.extend_from_slice(&node(-1, 0, 1, 95, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0])));
    nodes.extend_from_slice(&node(
        0,
        0,
        0,
        95,
        1,
        u32::MAX,
        NODE_KIND_PSEUDO,
        pseudo_flags(PSEUDO_CODE_AFTER, PSEUDO_FLAG_CONTENT),
        Some([5.0, 5.0, 20.0, 10.0]),
    ));
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_blend(handle, &[0, 0, 1, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_PSEUDO], 2.0);
    let groups = groups_of(handle);
    assert_eq!(group_row(&groups, 0)[GROUP_OFF_PSEUDO], 2.0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn text_nodes_never_form_groups() {
    // Text child of an opacity 0.5 root: text nodes are skipped by the subtree
    // trigger scan (and never group), so the root stays ungrouped and the
    // glyph item carries the multiplied opacity.
    let nodes = {
        let mut n = Vec::new();
        n.extend_from_slice(&node(-1, 0, 1, 100, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0])));
        n.extend_from_slice(&node(0, 0, 0, 101, 1, 0, NODE_KIND_TEXT, 0, Some([5.0, 5.0, 20.0, 20.0])));
        n
    };
    let mut styles = with_opacity(style_row(), 0.5);
    styles.extend_from_slice(&style_row()); // text shares no style row; own style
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
    set_basic(handle, &nodes, &[1u32], &styles);
    assert_eq!(
        unsafe { wasm_abi::air_render_set_text(handle, run.as_ptr(), run.len() as u32, glyph.as_ptr(), glyph.len() as u32) },
        STATUS_OK
    );
    // Blend rows: root normal, text blend multiply (ignored by text visit and
    // skipped by the subtree scan).
    assert_eq!(set_blend(handle, &[0, 0, 1, 1]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_group_count(handle), 0);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_KIND], 5.0); // GLYPH
    assert_eq!(item_row(&items, 0)[ITEM_OFF_OPACITY], 0.5);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 5. Clip stamping and draw-map exclusions with groups
// ---------------------------------------------------------------------------

#[test]
fn group_markers_carry_own_and_inherited_clip_shapes() {
    // Root with own polygon clip shape + blend multiply + bg + child bg:
    // every item (markers, own paint, child paint) carries the same clip slot.
    let mut nodes = Vec::new();
    nodes.extend_from_slice(&node(-1, 0, 1, 110, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([20.0, 30.0, 100.0, 50.0])));
    nodes.extend_from_slice(&node(0, 0, 0, 111, 1, u32::MAX, NODE_KIND_ELEMENT, 0, Some([30.0, 40.0, 20.0, 20.0])));
    let mut styles = with_clip_ref(with_bg(style_row(), [0.2, 0.3, 0.4, 1.0]), 1);
    styles.extend_from_slice(&with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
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
    let handle = new_session();
    set_basic(handle, &nodes, &[1u32], &styles);
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(set_blend(handle, &[1, 0, 0, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // open(0), root bg(1), child bg(2), close(3)
    assert_eq!(wasm_abi::air_render_item_count(handle), 4);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 3)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    for index in 0..4 {
        assert_eq!(
            item_row(&items, index)[ITEM_OFF_FLAGS] as u32 & INSTANCE_FLAG_CLIP_PATH,
            INSTANCE_FLAG_CLIP_PATH,
            "item {index} clip flag"
        );
        assert_eq!(item_row(&items, index)[ITEM_OFF_AUX_HANDLE], 0.0, "item {index} slot");
    }
    assert_eq!(wasm_abi::air_render_clip_table_height(handle), 1);
    assert_eq!(draw_map_of(handle), vec![1u32, 2]);

    // Inherited clip shape: parent owns the clip, child blend group has no own
    // shape -> child's markers carry the inherited parent shape slot.
    let mut nodes = Vec::new();
    nodes.extend_from_slice(&node(-1, 0, 1, 112, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([20.0, 30.0, 100.0, 50.0])));
    nodes.extend_from_slice(&node(0, 0, 0, 113, 1, u32::MAX, NODE_KIND_ELEMENT, 0, Some([30.0, 40.0, 20.0, 20.0])));
    let mut styles = with_clip_ref(style_row(), 1);
    styles.extend_from_slice(&with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
    let handle = new_session();
    set_basic(handle, &nodes, &[1u32], &styles);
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
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(set_blend(handle, &[0, 0, 1, 0]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // child open(0), child bg(1), child close(2)
    assert_eq!(wasm_abi::air_render_item_count(handle), 3);
    let items = items_f32(handle);
    assert_eq!(item_row(&items, 0)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_OPEN as f32);
    assert_eq!(item_row(&items, 2)[ITEM_OFF_ROLE], ROLE_CODE_GROUP_CLOSE as f32);
    for index in 0..3 {
        assert_eq!(item_row(&items, index)[ITEM_OFF_FLAGS] as u32, INSTANCE_FLAG_CLIP_PATH, "item {index}");
        assert_eq!(item_row(&items, index)[ITEM_OFF_AUX_HANDLE], 0.0, "item {index}");
    }
    assert_eq!(wasm_abi::air_render_clip_table_height(handle), 1);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 6. Protocol / unsupported negatives + resolver-level unit checks
// ---------------------------------------------------------------------------

#[test]
fn abi_v4_protocol_negatives_and_ref_errors() {
    let nodes = node(-1, 0, 0, 120, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 40.0, 40.0]));

    // Filter ref out of range / empty table feature 5.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 2));
    let mut tables = empty_tables();
    tables.filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_BLUR, 1.0)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "filter-ref-out-of-range");
    wasm_abi::air_render_session_free(handle);

    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 112, 1));
    assert_eq!(set_side(handle, empty_tables()), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_FILTER_CHAIN);
    assert_eq!(wasm_abi::air_render_unsupported_node(handle), 120);
    wasm_abi::air_render_session_free(handle);

    // Backdrop ref out of range / empty table feature 6.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 113, 2));
    let mut tables = empty_tables();
    tables.backdrop_filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_BLUR, 1.0)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "backdrop-filter-ref-out-of-range");
    wasm_abi::air_render_session_free(handle);

    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 113, 1));
    assert_eq!(set_side(handle, empty_tables()), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), kernel::FEATURE_BACKDROP_FILTER_CHAIN);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn resolve_filter_state_unit_rules() {
    // Empty row -> None.
    assert_eq!(resolve_ust1_filter_state(&FilterRow { steps: vec![] }), Ok(None));

    // Non-finite values sanitize to 0 like JS finiteOr; brightness(NaN) -> 0
    // is non-identity paint work.
    let state = resolve_ust1_filter_state(&FilterRow {
        steps: vec![filter_step(FILTER_KIND_BRIGHTNESS, f32::NAN)],
    })
    .unwrap()
    .expect("brightness(NaN) sanitizes to brightness(0) and emits");
    assert_eq!(state.steps.len(), 1);
    assert_eq!(state.steps[0].value, 0.0);
    assert!(state.has_steps_work && state.emits_item && state.supported);

    // Non-finite drop-shadow color fails closed.
    let mut bad_shadow = drop_shadow_step(0.0, 0.0, 1.0, [f32::NAN, 0.0, 0.0, 1.0]);
    bad_shadow.color[0] = f32::NAN;
    assert_eq!(
        resolve_ust1_filter_state(&FilterRow { steps: vec![bad_shadow] }),
        Err(RowResolveError::Protocol("filter-row-invalid"))
    );

    // Non-finite drop-shadow offsets/blur sanitize (offset -> 0, blur -> 0)
    // and color clamps into [0, 1].
    let state = resolve_ust1_filter_state(&FilterRow {
        steps: vec![drop_shadow_step(f32::NAN, f32::INFINITY, -2.0, [2.0, -0.5, 0.25, 1.5])],
    })
    .unwrap()
    .expect("drop-shadow emits");
    assert_eq!(state.functions.len(), 1);
    let function = &state.functions[0];
    assert_eq!(function.kind, FILTER_KIND_DROP_SHADOW);
    assert_eq!(function.offset_x, 0.0);
    assert_eq!(function.offset_y, 0.0);
    assert_eq!(function.blur, 0.0);
    assert_eq!(function.color, [1.0, 0.0, 0.25, 1.0]);

    // Unknown kind fails closed.
    assert_eq!(
        resolve_ust1_filter_state(&FilterRow {
            steps: vec![filter_step(12, 0.0)]
        }),
        Err(RowResolveError::Protocol("filter-row-invalid"))
    );

    // url + drop-shadow + blur: unsupported flags include both, alpha folds
    // multiple opacity() in chain order, needsOffscreenPass from blur presence.
    let state = resolve_ust1_filter_state(&FilterRow {
        steps: vec![
            url_step(3),
            filter_step(FILTER_KIND_OPACITY, 0.5),
            drop_shadow_step(1.0, 2.0, 3.0, [0.0, 0.0, 0.0, 1.0]),
            filter_step(FILTER_KIND_OPACITY, 0.5),
        ],
    })
    .unwrap()
    .expect("emits");
    assert_eq!(state.alpha, 0.25);
    assert_eq!(state.blur_px, 0.0);
    assert!(state.has_url && state.has_drop_shadow);
    assert!(!state.supported);
    assert!(state.needs_offscreen_pass);
    assert_eq!(state.functions.len(), 4);
    assert!(state.steps.is_empty());
    assert!(!state.has_color_ops);
    assert!(!state.has_steps_work && state.has_alpha_work && !state.has_blur_work);

    // opacity(0) works; opacity(1) alone is null.
    let state = resolve_ust1_filter_state(&FilterRow {
        steps: vec![filter_step(FILTER_KIND_OPACITY, 0.0)],
    })
    .unwrap()
    .expect("opacity(0) emits");
    assert_eq!(state.alpha, 0.0);
    assert!(state.has_alpha_work && state.emits_item);
    assert_eq!(
        resolve_ust1_filter_state(&FilterRow {
            steps: vec![filter_step(FILTER_KIND_OPACITY, 1.0)]
        }),
        Ok(None)
    );

    // blur(0) + drop-shadow: needsOffscreenPass true from the blur token even
    // though blurPx is 0.
    let state = resolve_ust1_filter_state(&FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BLUR, 0.0),
            drop_shadow_step(0.0, 0.0, 0.0, [0.0, 0.0, 0.0, 1.0]),
        ],
    })
    .unwrap()
    .expect("emits");
    assert_eq!(state.blur_px, 0.0);
    assert!(state.needs_offscreen_pass);
    assert!(!state.has_blur_work);

    // Backdrop v4 resolver: non-blur ignored, RSS over positive blur, unknown
    // kind fails closed, NaN blur sanitizes to 0.
    assert_eq!(
        resolve_ust1_backdrop_filter_v4(&FilterRow {
            steps: vec![filter_step(FILTER_KIND_BRIGHTNESS, 0.5), url_step(1)]
        }),
        Ok(None)
    );
    let rss = resolve_ust1_backdrop_filter_v4(&FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BLUR, 2.0),
            drop_shadow_step(0.0, 0.0, 5.0, [0.0, 0.0, 0.0, 1.0]),
            filter_step(FILTER_KIND_BLUR, 3.0),
            filter_step(FILTER_KIND_BLUR, f32::NAN),
        ],
    })
    .unwrap()
    .expect("blur present");
    assert!((rss - (2.0f64 * 2.0 + 3.0 * 3.0).sqrt()).abs() < 1e-12);
    assert_eq!(
        resolve_ust1_backdrop_filter_v4(&FilterRow {
            steps: vec![filter_step(12, 0.0)]
        }),
        Err(RowResolveError::Protocol("filter-row-invalid"))
    );
}

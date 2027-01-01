//! M378: render ABI v6 S2f — conic gradients (kind 10), repeating tiled /
//! clipped backgroundLayers branches (features 19 / 22 / 23 retired), unit /
//! context resolution (em / rem / vw / vh / ch via element font size, session
//! root font size and viewport) and the background-layer info output table.
//! Compiled only with `--features abi-v6`.
#![cfg(feature = "abi-v6")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::s2f;
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, BATCH_STRIDE_U32, INSTANCE_STRIDE_FLOATS, ITEM_OFF_AUX_HANDLE,
    ITEM_OFF_COLOR, ITEM_OFF_EXTRA, ITEM_OFF_FLAGS, ITEM_OFF_KIND, ITEM_OFF_NODE_ID,
    ITEM_OFF_OPACITY, ITEM_OFF_RECT, ITEM_OFF_ROLE, ITEM_OFF_UV_RECT, ITEM_OFF_UV_RECT_PRESENT,
    ITEM_STRIDE_FLOATS, KIND_BOX, KIND_LINEAR_GRAD, NODE_KIND_ELEMENT, NODE_STRIDE_U32,
    ROLE_CODE_BACKGROUND, ROLE_CODE_GRADIENT, STATUS_INVALID_ARGUMENT, STATUS_INVALID_HANDLE,
    STATUS_OK, STATUS_PROTOCOL_ERROR, STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
};
use audit_ust1::{
    encode as ust1_encode, BackgroundLayer, BackgroundLayersRow, GradientRow, GradientStop, Length,
    SideTables, Ust1Document,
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

fn linear_len(value: f32, px_term: f32) -> Length {
    Length {
        unit: 8,
        value,
        px_term,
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

fn with_side_word(mut row: Vec<u32>, word: usize, value: u32) -> Vec<u32> {
    row[word] = value;
    row
}

fn with_font_size(mut row: Vec<u32>, px: f32) -> Vec<u32> {
    row[75] = 1;
    row[76] = f32w(px);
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

fn bg_layer(kind: u32, gradient_ref: u32) -> BackgroundLayer {
    BackgroundLayer {
        kind,
        color: [0.0, 0.0, 0.0, 0.0],
        gradient_ref,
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
    }
}

fn gradient_row(kind: u32, angle: Length, center: (Length, Length), stops: Vec<GradientStop>) -> GradientRow {
    GradientRow {
        kind,
        angle,
        center_x: center.0,
        center_y: center.1,
        end_x: unset_len(),
        end_y: unset_len(),
        shape: 0,
        size_kind: 0,
        size_x: unset_len(),
        size_y: unset_len(),
        stops,
    }
}

fn stop_pct(pct: f32, color: [f32; 4]) -> GradientStop {
    GradientStop {
        offset: len(2, pct),
        color,
    }
}

fn stop_len(unit: u32, value: f32, color: [f32; 4]) -> GradientStop {
    GradientStop {
        offset: len(unit, value),
        color,
    }
}

fn empty_tables() -> SideTables {
    SideTables::default()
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

fn read_f32(ptr: *const f32, count: usize) -> Vec<f32> {
    if count == 0 {
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(ptr, count) }.to_vec()
}

fn items(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_item_count(handle) as usize;
    read_f32(wasm_abi::air_render_items_ptr(handle), count * ITEM_STRIDE_FLOATS)
}

fn item_row(items: &[f32], index: usize) -> &[f32] {
    &items[index * ITEM_STRIDE_FLOATS..(index + 1) * ITEM_STRIDE_FLOATS]
}

fn bg_layer_info(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_bg_layer_info_count(handle) as usize;
    read_f32(
        wasm_abi::air_render_bg_layer_info_ptr(handle),
        count * s2f::BG_LAYER_INFO_STRIDE_FLOATS,
    )
}

fn info_row(table: &[f32], index: usize) -> &[f32] {
    let stride = s2f::BG_LAYER_INFO_STRIDE_FLOATS;
    &table[index * stride..(index + 1) * stride]
}

fn grad_table(handle: u32) -> Vec<f32> {
    let len = wasm_abi::air_render_grad_table_len(handle) as usize;
    read_f32(wasm_abi::air_render_grad_table_ptr(handle), len)
}

fn approx(a: f32, b: f64) -> bool {
    (a as f64 - b).abs() <= 1e-4
}

fn assert_rect(row: &[f32], off: usize, expected: [f64; 4]) {
    for i in 0..4 {
        assert!(
            approx(row[off + i], expected[i]),
            "rect word {i}: got {} expected {}",
            row[off + i],
            expected[i]
        );
    }
}

fn assert_extra(row: &[f32], expected: [f64; 4]) {
    for i in 0..4 {
        assert!(
            approx(row[ITEM_OFF_EXTRA + i], expected[i]),
            "extra word {i}: got {} expected {}",
            row[ITEM_OFF_EXTRA + i],
            expected[i]
        );
    }
}

fn assert_uv(row: &[f32], expected: [f64; 4]) {
    assert_eq!(row[ITEM_OFF_UV_RECT_PRESENT], 1.0, "uvRect present");
    for i in 0..4 {
        assert!(
            approx(row[ITEM_OFF_UV_RECT + i], expected[i]),
            "uvRect word {i}: got {} expected {}",
            row[ITEM_OFF_UV_RECT + i],
            expected[i]
        );
    }
}

/// One element node (node id 41) with style row 0 at rect [10, 10, 40, 40]
/// (overridable) and word 114 pointing at backgroundLayers row 1.
fn element_scene(
    rect: [f32; 4],
    style: Vec<u32>,
    tables: SideTables,
) -> (Vec<u32>, Vec<u32>, Vec<u32>, Ust1Document) {
    let nodes = node(-1, 0, 0, 41, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some(rect));
    let styles = with_side_word(style, 114, 1);
    let doc = doc_with(tables, &[]);
    (nodes.to_vec(), Vec::new(), styles, doc)
}

fn run_one_layer(grad: GradientRow) -> (u32, u32) {
    let mut tables = empty_tables();
    tables.gradients.push(grad);
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1)],
    });
    let (nodes, children, styles, doc) = element_scene([10.0, 10.0, 40.0, 40.0], style_row(), tables);
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    let status = wasm_abi::air_render_build(handle);
    (handle, status)
}

fn conic_row(angle_deg: f32, center: (Length, Length), stops: Vec<GradientStop>) -> GradientRow {
    gradient_row(3, len(1, angle_deg), center, stops)
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_stride_probes() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(
        wasm_abi::air_render_bg_layer_info_stride_floats() as usize,
        s2f::BG_LAYER_INFO_STRIDE_FLOATS
    );
    assert_eq!(s2f::BG_LAYER_INFO_STRIDE_FLOATS, 12);
    assert_eq!(
        kernel::core_embed::EXPORT_FUNCTION_COUNT,
        kernel::core_embed::EXPORT_FUNCTION_NAMES.len()
    );
    assert_eq!(
        kernel::core_embed::WASM_EXPORT_COUNT,
        kernel::core_embed::EXPORT_FUNCTION_COUNT + 3
    );
    #[cfg(not(feature = "abi-v7"))]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 77);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 80);
    }
    #[cfg(all(feature = "abi-v7", not(feature = "abi-v8")))]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 80);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 83);
    }
    #[cfg(all(feature = "abi-v8", not(feature = "abi-v9")))]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 82);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 85);
    }
    #[cfg(all(feature = "abi-v9", not(feature = "abi-v10")))]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 85);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 88);
    }
    #[cfg(all(feature = "abi-v10", not(feature = "abi-v11")))]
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
    for name in [
        "air_render_set_context",
        "air_render_bg_layer_info_count",
        "air_render_bg_layer_info_ptr",
        "air_render_bg_layer_info_stride_floats",
    ] {
        assert!(kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
    }
    let names = kernel::core_embed::EXPORT_FUNCTION_NAMES;
    let mut sorted = names.to_vec();
    sorted.sort_unstable();
    assert_eq!(names.to_vec(), sorted);
}

// ---------------------------------------------------------------------------
// 2. set_context validation and defaults
// ---------------------------------------------------------------------------

#[test]
fn set_context_validation_and_defaults() {
    assert_eq!(
        wasm_abi::air_render_set_context(0, 16.0, 512),
        STATUS_INVALID_HANDLE
    );
    let handle = new_session();
    // NaN / infinite / negative root font sizes fail closed and leave the
    // previous context untouched.
    assert_eq!(
        wasm_abi::air_render_set_context(handle, f32::NAN, 512),
        STATUS_INVALID_ARGUMENT
    );
    assert_eq!(
        wasm_abi::air_render_set_context(handle, f32::INFINITY, 512),
        STATUS_INVALID_ARGUMENT
    );
    assert_eq!(
        wasm_abi::air_render_set_context(handle, -1.0, 512),
        STATUS_INVALID_ARGUMENT
    );
    assert_eq!(wasm_abi::air_render_set_context(handle, 32.0, 0), STATUS_OK);
    assert_eq!(wasm_abi::air_render_set_context(handle, 0.0, 99_999), STATUS_OK);
    assert_eq!(wasm_abi::air_render_set_context(handle, 16.0, 512), STATUS_OK);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 3. Conic gradient kind 10 emission
// ---------------------------------------------------------------------------

#[test]
fn conic_layer_emits_kind10_item_and_grad_table() {
    let grad = conic_row(
        -90.0,
        (unset_len(), unset_len()),
        vec![
            stop_pct(40.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(0.0, [0.0, 0.0, 0.0, 0.14]),
        ],
    );
    let (handle, status) = run_one_layer(grad);
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    let row = item_row(&rows, 0);
    assert_eq!(row[ITEM_OFF_KIND], s2f::KIND_CONIC_GRAD as f32);
    assert_eq!(row[ITEM_OFF_KIND], 10.0);
    assert_eq!(row[ITEM_OFF_ROLE], ROLE_CODE_GRADIENT as f32);
    assert_eq!(row[ITEM_OFF_NODE_ID], 41.0);
    assert_rect(row, ITEM_OFF_RECT, [10.0, 10.0, 40.0, 40.0]);
    // from -90deg raw; default center 50% of the 40x40 box.
    assert_extra(row, [-90.0, 20.0, 20.0, 0.0]);
    // Stops interned in uGradTable; uvRect carries [stopBase, stopCount, 0, 0].
    assert_uv(row, [0.0, 2.0, 0.0, 0.0]);
    assert_eq!(row[ITEM_OFF_FLAGS], 0.0, "M974: flags 0");
    assert_eq!(row[ITEM_OFF_AUX_HANDLE], -1.0, "single layer without word 108 ref");
    assert_eq!(row[ITEM_OFF_OPACITY], 1.0);
    assert!(approx(row[ITEM_OFF_COLOR], 1.0));
    assert_eq!(wasm_abi::air_render_grad_table_present(handle), 1);
    assert_eq!(wasm_abi::air_render_grad_table_stop_count(handle), 2);
    assert_eq!(wasm_abi::air_render_grad_table_used_texels(handle), 4);
    let data = grad_table(handle);
    // Stop 0: red @ 0.4; stop 1: black 0.14 alpha, forward-clamped to 0.4
    // (JS resolveGradientStopOffsets, matching the M974 runtime item).
    assert!(approx(data[0], 1.0) && approx(data[1], 0.0) && approx(data[2], 0.0) && approx(data[3], 1.0));
    assert!(approx(data[4], 0.4), "stop 0 offset {}", data[4]);
    assert!(approx(data[8], 0.0) && approx(data[11], 0.14));
    assert!(approx(data[12], 0.4), "stop 1 forward-clamped offset {}", data[12]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn conic_repeating_kind6_paints_single_sweep_flags_zero() {
    let mut grad = conic_row(
        45.0,
        (unset_len(), unset_len()),
        vec![
            stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(50.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    grad.kind = 6;
    let (handle, status) = run_one_layer(grad);
    assert_eq!(status, STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    let row = item_row(&rows, 0);
    assert_eq!(row[ITEM_OFF_KIND], 10.0);
    assert_eq!(row[ITEM_OFF_FLAGS], 0.0, "repeating-conic single sweep");
    assert_extra(row, [45.0, 20.0, 20.0, 0.0]);
    let info = bg_layer_info(handle);
    assert_eq!(info.len(), 12);
    let rec = info_row(&info, 0);
    assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_PAINT], s2f::BG_PAINT_SINGLE as f32);
    assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_REPEAT], s2f::BG_REPEAT_NONE as f32);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn conic_center_units_matrix() {
    // (center_x, center_y, expected_cx, expected_cy)
    let cases: Vec<(Length, Length, f64, f64)> = vec![
        (unset_len(), unset_len(), 20.0, 20.0),
        (len(2, 30.0), len(2, 70.0), 12.0, 28.0),
        (len(1, 5.0), len(1, 7.0), 5.0, 7.0),
        (len(3, 2.0), len(3, 1.0), 40.0, 20.0), // em x fontSize 20
        (len(4, 1.0), len(4, 0.5), 32.0, 16.0), // rem x root 32
        (len(5, 10.0), len(6, 10.0), 30.0, 20.0), // vw/vh x 300x200 viewport
        (len(9, 4.0), len(9, 2.0), 40.0, 20.0), // ch x 0.5 * fontSize 20
        (linear_len(10.0, 5.0), linear_len(50.0, 2.0), 9.0, 22.0), // 10%*40+5, 50%*40+2
    ];
    for (cx_len, cy_len, ex, ey) in cases {
        let grad = conic_row(
            0.0,
            (cx_len, cy_len),
            vec![
                stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
                stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
            ],
        );
        let mut tables = empty_tables();
        tables.gradients.push(grad);
        tables.background_layers.push(BackgroundLayersRow {
            layers: vec![bg_layer(2, 1)],
        });
        let (nodes, children, styles, doc) =
            element_scene([10.0, 10.0, 40.0, 40.0], with_font_size(style_row(), 20.0), tables);
        let handle = new_session();
        set_basic(handle, &nodes, &children, &styles);
        assert_eq!(wasm_abi::air_render_set_context(handle, 32.0, 512), STATUS_OK);
        assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
        let rows = items(handle);
        let row = item_row(&rows, 0);
        assert_eq!(row[ITEM_OFF_KIND], 10.0);
        assert!(approx(row[ITEM_OFF_EXTRA + 1], ex), "cx got {} want {ex}", row[ITEM_OFF_EXTRA + 1]);
        assert!(approx(row[ITEM_OFF_EXTRA + 2], ey), "cy got {} want {ey}", row[ITEM_OFF_EXTRA + 2]);
        wasm_abi::air_render_session_free(handle);
    }
}

#[test]
fn conic_negatives_fail_closed() {
    let stops = || {
        vec![
            stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
        ]
    };
    // Angle in radians -> feature 7.
    let (handle, status) = run_one_layer(gradient_row(3, len(2, 1.5), (unset_len(), unset_len()), stops()));
    assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 7);
    wasm_abi::air_render_session_free(handle);

    // Non-zero shape on a conic row -> feature 7.
    let mut bad = conic_row(0.0, (unset_len(), unset_len()), stops());
    bad.shape = 1;
    let (handle, status) = run_one_layer(bad);
    assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 7);
    wasm_abi::air_render_session_free(handle);

    // autoKeyword stop unit (7) -> feature 7.
    let (handle, status) = run_one_layer(conic_row(
        0.0,
        (unset_len(), unset_len()),
        vec![
            stop_len(7, 10.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 7);
    wasm_abi::air_render_session_free(handle);

    // Legacy word 108 conic row stays fail-closed feature 1.
    let mut tables = empty_tables();
    tables.gradients.push(conic_row(0.0, (unset_len(), unset_len()), stops()));
    let nodes = node(-1, 0, 0, 41, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 10.0, 40.0, 40.0]));
    let styles = with_side_word(style_row(), 108, 1);
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side_doc(handle, &doc_with(tables, &[])), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 1);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 4. Repeating tiled / clipped layers
// ---------------------------------------------------------------------------

fn repeat_grad(kind: u32, angle_deg: f32, stops: Vec<GradientStop>) -> GradientRow {
    gradient_row(kind, len(1, angle_deg), (unset_len(), unset_len()), stops)
}

fn run_100x100(grad: GradientRow, root_font: f32, max_tiles: u32) -> (u32, u32) {
    let mut tables = empty_tables();
    tables.gradients.push(grad);
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1)],
    });
    let (nodes, children, styles, doc) = element_scene([0.0, 0.0, 100.0, 100.0], style_row(), tables);
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(wasm_abi::air_render_set_context(handle, root_font, max_tiles), STATUS_OK);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    let status = wasm_abi::air_render_build(handle);
    (handle, status)
}

#[test]
fn repeating_tiled_linear_branch_vectors() {
    // JS `render-plan-repeating-period.test.mjs`: red 20% blue 60% on 100x100
    // -> 20px head + two 40px cycles.
    let (handle, status) = run_100x100(
        repeat_grad(4, 90.0, vec![stop_pct(20.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(60.0, [0.0, 0.0, 1.0, 1.0])]),
        16.0,
        512,
    );
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    assert_eq!(wasm_abi::air_render_item_count(handle), 3);
    let rows = items(handle);
    for (index, rect) in [[0.0, 0.0, 20.0, 100.0], [20.0, 0.0, 40.0, 100.0], [60.0, 0.0, 40.0, 100.0]]
        .iter()
        .enumerate()
    {
        let row = item_row(&rows, index);
        assert_eq!(row[ITEM_OFF_KIND], KIND_LINEAR_GRAD as f32, "tile {index} kind");
        assert_eq!(row[ITEM_OFF_FLAGS], 0.0, "tile {index} flags");
        assert_eq!(row[ITEM_OFF_AUX_HANDLE], -1.0, "tile {index} aux -1");
        assert_rect(row, ITEM_OFF_RECT, *rect);
        for i in 0..4 {
            assert_eq!(row[7 + i], 0.0, "tile radius zero");
        }
        assert!(approx(row[ITEM_OFF_EXTRA], 90.0), "tile extra[0] = gradient angle");
        assert!(approx(row[ITEM_OFF_EXTRA + 2], 2.0), "tile stopCount 2");
    }
    // Tile 0 stops: [0.5,0,0.5,1] @0, [0,0,1,1] @1; tiles 1/2 dedupe to one
    // interned pair [1,0,0,1] @0, [0,0,1,1] @1.
    let data = grad_table(handle);
    assert!(approx(data[0], 0.5) && approx(data[2], 0.5), "head stop 0 color");
    assert!(approx(data[4], 0.0) && approx(data[8], 0.0) && approx(data[12], 1.0));
    assert!(approx(data[8 + 4], 1.0), "full tile stop 0 offset 0");
    assert_eq!(wasm_abi::air_render_grad_table_stop_count(handle), 4);
    // bg-layer-info: three tile rows.
    let info = bg_layer_info(handle);
    assert_eq!(info.len(), 3 * s2f::BG_LAYER_INFO_STRIDE_FLOATS);
    for tile_index in 0..3usize {
        let rec = info_row(&info, tile_index);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_ITEM_INDEX], tile_index as f32);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_NODE_ID], 41.0);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_LAYER_INDEX], 0.0);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_LAYER_COUNT], 1.0);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_PAINT], s2f::BG_PAINT_TILES as f32);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_REPEAT], s2f::BG_REPEAT_TILES as f32);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_FALLBACK], s2f::BG_FALLBACK_NONE as f32);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_TILE_INDEX], tile_index as f32);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_TILE_COUNT], 3.0);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_PSEUDO], 0.0);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_LAYER_TYPE], s2f::BG_LAYER_TYPE_GRADIENT as f32);
        assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_RESERVED], 0.0);
    }
    wasm_abi::air_render_session_free(handle);

    // red 10px blue 50px -> px stops scale by 1/lineLength (0.1, 0.5) ->
    // 10px head, two 40px cycles, 10px tail.
    let (handle, status) = run_100x100(
        repeat_grad(4, 90.0, vec![stop_len(1, 10.0, [1.0, 0.0, 0.0, 1.0]), stop_len(1, 50.0, [0.0, 0.0, 1.0, 1.0])]),
        16.0,
        512,
    );
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    assert_eq!(wasm_abi::air_render_item_count(handle), 4);
    let rows = items(handle);
    let rects = [[0.0, 0.0, 10.0, 100.0], [10.0, 0.0, 40.0, 100.0], [50.0, 0.0, 40.0, 100.0], [90.0, 0.0, 10.0, 100.0]];
    for (index, rect) in rects.iter().enumerate() {
        assert_rect(item_row(&rows, index), ITEM_OFF_RECT, *rect);
    }
    wasm_abi::air_render_session_free(handle);

    // red -20% blue 30% -> two 50px window tiles; interior join nudge.
    let (handle, status) = run_100x100(
        repeat_grad(4, 90.0, vec![stop_pct(-20.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(30.0, [0.0, 0.0, 1.0, 1.0])]),
        16.0,
        512,
    );
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let rows = items(handle);
    assert_rect(item_row(&rows, 0), ITEM_OFF_RECT, [0.0, 0.0, 50.0, 100.0]);
    assert_rect(item_row(&rows, 1), ITEM_OFF_RECT, [50.0, 0.0, 50.0, 100.0]);
    let data = grad_table(handle);
    // Tile 0 stops: [0, 0.5999997615814209, 0.6, 1] with colors
    // [[0.6,0,0.4,1], [0,0,1,1], [1,0,0,1], [0.6,0,0.4,1]].
    assert!(approx(data[4], 0.0));
    assert!(approx(data[12], 0.5999997615814209), "join nudge {}", data[12]);
    assert!(approx(data[20], 0.6), "join {}", data[20]);
    assert!(approx(data[28], 1.0));
    assert!(approx(data[0], 0.6) && approx(data[2], 0.4), "head color");
    wasm_abi::air_render_session_free(handle);

    // red 90% blue 130% -> 10px head + 40 + 40 + 10px remainder.
    let (handle, status) = run_100x100(
        repeat_grad(4, 90.0, vec![stop_pct(90.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(130.0, [0.0, 0.0, 1.0, 1.0])]),
        16.0,
        512,
    );
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    assert_eq!(wasm_abi::air_render_item_count(handle), 4);
    let rows = items(handle);
    for (index, rect) in [[0.0, 0.0, 10.0, 100.0], [10.0, 0.0, 40.0, 100.0], [50.0, 0.0, 40.0, 100.0], [90.0, 0.0, 10.0, 100.0]]
        .iter()
        .enumerate()
    {
        assert_rect(item_row(&rows, index), ITEM_OFF_RECT, *rect);
    }
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn repeating_clipped_and_fallback_branches() {
    // red 50% blue 150% -> period 1 >= 1-eps: clipped cycle window, one item
    // flags 0, stops [0, 0.4999997615814209, 0.5, 1].
    let (handle, status) = run_100x100(
        repeat_grad(4, 90.0, vec![stop_pct(50.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(150.0, [0.0, 0.0, 1.0, 1.0])]),
        16.0,
        512,
    );
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    let row = item_row(&rows, 0);
    assert_eq!(row[ITEM_OFF_FLAGS], 0.0, "clipped ramp: no repeat flag");
    let data = grad_table(handle);
    assert_eq!(wasm_abi::air_render_grad_table_stop_count(handle), 4);
    assert!(approx(data[4], 0.0));
    assert!(approx(data[12], 0.4999997615814209), "clipped join nudge {}", data[12]);
    assert!(approx(data[20], 0.5));
    assert!(approx(data[28], 1.0));
    assert!(approx(data[0], 0.5) && approx(data[2], 0.5), "preceding-cycle start blend");
    let info = bg_layer_info(handle);
    let rec = info_row(&info, 0);
    assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_PAINT], s2f::BG_PAINT_SINGLE as f32);
    assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_REPEAT], s2f::BG_REPEAT_CLIPPED as f32);
    wasm_abi::air_render_session_free(handle);

    // Tile budget fallback: 3 tiles needed, budget 2 -> one fallback item
    // flags 8 with the original stops.
    let (handle, status) = run_100x100(
        repeat_grad(4, 90.0, vec![stop_pct(20.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(60.0, [0.0, 0.0, 1.0, 1.0])]),
        16.0,
        2,
    );
    assert_eq!(status, STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_FLAGS], 8.0);
    let info = bg_layer_info(handle);
    let rec = info_row(&info, 0);
    assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_PAINT], s2f::BG_PAINT_FALLBACK as f32);
    assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_REPEAT], s2f::BG_REPEAT_FALLBACK as f32);
    assert_eq!(rec[s2f::BG_LAYER_INFO_OFF_FALLBACK], s2f::BG_FALLBACK_TILE_BUDGET as f32);
    wasm_abi::air_render_session_free(handle);

    // Angled repeating linear -> fallback angled-repeating.
    let (handle, status) = run_100x100(
        repeat_grad(4, 45.0, vec![stop_pct(20.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(60.0, [0.0, 0.0, 1.0, 1.0])]),
        16.0,
        512,
    );
    assert_eq!(status, STATUS_OK);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_FLAGS], 8.0);
    let info = bg_layer_info(handle);
    assert_eq!(
        info_row(&info, 0)[s2f::BG_LAYER_INFO_OFF_FALLBACK],
        s2f::BG_FALLBACK_ANGLED_REPEATING as f32
    );
    wasm_abi::air_render_session_free(handle);

    // Zero-period repeating (single stop) -> fallback zero-period.
    let (handle, status) = run_100x100(
        repeat_grad(4, 90.0, vec![stop_pct(50.0, [1.0, 0.0, 0.0, 1.0])]),
        16.0,
        512,
    );
    assert_eq!(status, STATUS_OK);
    let info = bg_layer_info(handle);
    assert_eq!(
        info_row(&info, 0)[s2f::BG_LAYER_INFO_OFF_FALLBACK],
        s2f::BG_FALLBACK_ZERO_PERIOD as f32
    );
    wasm_abi::air_render_session_free(handle);

    // Rounded box corners -> fallback rounded-corners.
    let mut tables = empty_tables();
    tables.gradients.push(repeat_grad(
        4,
        90.0,
        vec![stop_pct(20.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(60.0, [0.0, 0.0, 1.0, 1.0])],
    ));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1)],
    });
    let mut style = style_row();
    style[101] = f32w(6.0); // border-top-left-radius
    let (nodes, children, styles, doc) = element_scene([0.0, 0.0, 100.0, 100.0], style, tables);
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let info = bg_layer_info(handle);
    assert_eq!(
        info_row(&info, 0)[s2f::BG_LAYER_INFO_OFF_FALLBACK],
        s2f::BG_FALLBACK_ROUNDED_CORNERS as f32
    );
    wasm_abi::air_render_session_free(handle);

    // Phased repeating radial (period < 1, pFirst != 0) -> cycle-phase
    // fallback with period-scaled radii.
    let mut radial = gradient_row(
        5,
        len(1, 0.0),
        (len(2, 50.0), len(2, 50.0)),
        vec![stop_pct(10.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(30.0, [0.0, 0.0, 1.0, 1.0])],
    );
    radial.shape = 2;
    radial.size_kind = 4;
    let (handle, status) = run_100x100(radial, 16.0, 512);
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    let rows = items(handle);
    let row = item_row(&rows, 0);
    assert_eq!(row[ITEM_OFF_FLAGS], 8.0);
    let base_radius = (50.0f64 * 50.0 + 50.0 * 50.0).sqrt();
    assert!(approx(row[ITEM_OFF_EXTRA], base_radius * 0.2), "rx {}", row[ITEM_OFF_EXTRA]);
    assert!(approx(row[ITEM_OFF_EXTRA + 1], base_radius * 0.2));
    let info = bg_layer_info(handle);
    assert_eq!(
        info_row(&info, 0)[s2f::BG_LAYER_INFO_OFF_FALLBACK],
        s2f::BG_FALLBACK_CYCLE_PHASE as f32
    );
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 5. Unit / context resolution
// ---------------------------------------------------------------------------

#[test]
fn unit_context_matrix_for_layer_stops() {
    let run_stop = |unit: u32, value: f32, root: f32| -> Vec<f32> {
        let mut tables = empty_tables();
        tables.gradients.push(gradient_row(
            1,
            len(1, 180.0),
            (unset_len(), unset_len()),
            vec![stop_len(unit, value, [1.0, 0.0, 0.0, 1.0]), stop_pct(100.0, [0.0, 0.0, 1.0, 1.0])],
        ));
        tables.background_layers.push(BackgroundLayersRow {
            layers: vec![bg_layer(2, 1)],
        });
        let (nodes, children, styles, doc) =
            element_scene([0.0, 0.0, 100.0, 100.0], with_font_size(style_row(), 20.0), tables);
        let handle = new_session();
        set_basic(handle, &nodes, &children, &styles);
        assert_eq!(wasm_abi::air_render_set_context(handle, root, 512), STATUS_OK);
        assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
        let data = grad_table(handle);
        let out = data.clone();
        wasm_abi::air_render_session_free(handle);
        out
    };
    // 180deg linear on 100x100: lineLength = 100, so px offset = px / 100.
    // em 2 x fontSize 20 = 40px -> 0.4.
    let data = run_stop(3, 2.0, 16.0);
    assert!(approx(data[4], 0.4), "em offset {}", data[4]);
    // rem 1 x root 32 = 32px -> 0.32.
    let data = run_stop(4, 1.0, 32.0);
    assert!(approx(data[4], 0.32), "rem offset {}", data[4]);
    // 10vw of 300px viewport = 30px -> 0.3.
    let data = run_stop(5, 10.0, 16.0);
    assert!(approx(data[4], 0.3), "vw offset {}", data[4]);
    // 10vh of 200px viewport = 20px -> 0.2.
    let data = run_stop(6, 10.0, 16.0);
    assert!(approx(data[4], 0.2), "vh offset {}", data[4]);
    // ch (9) and linear (8) stay unresolved -> first omitted (0), last 100% (1).
    for unit in [9u32, 8] {
        let data = run_stop(unit, 2.0, 16.0);
        assert!(approx(data[4], 0.0), "unit {unit} unresolved first stop -> 0, got {}", data[4]);
        assert!(approx(data[12], 1.0), "unit {unit} last stop 100%");
    }
}

#[test]
fn length_unresolved_repeating_layer_falls_back() {
    // Repeating layer with a ch stop length -> length-stop-unresolved
    // fallback: one item flags 8.
    let mut tables = empty_tables();
    tables.gradients.push(repeat_grad(
        4,
        90.0,
        vec![stop_len(9, 2.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(100.0, [0.0, 0.0, 1.0, 1.0])],
    ));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1)],
    });
    let (nodes, children, styles, doc) = element_scene([0.0, 0.0, 100.0, 100.0], style_row(), tables);
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = items(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_FLAGS], 8.0);
    let info = bg_layer_info(handle);
    assert_eq!(
        info_row(&info, 0)[s2f::BG_LAYER_INFO_OFF_FALLBACK],
        s2f::BG_FALLBACK_LENGTH_STOP_UNRESOLVED as f32
    );
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 6. Multi-layer order / aux handle / bg-layer-info pseudo + clear on fail
// ---------------------------------------------------------------------------

#[test]
fn multi_layer_order_aux_and_info_rows() {
    // Two gradient layers: layer 0 (CSS topmost) conic, layer 1 linear.
    let mut tables = empty_tables();
    tables.gradients.push(conic_row(
        0.0,
        (unset_len(), unset_len()),
        vec![stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(100.0, [0.0, 0.0, 1.0, 1.0])],
    ));
    tables.gradients.push(gradient_row(
        1,
        len(1, 90.0),
        (unset_len(), unset_len()),
        vec![stop_pct(0.0, [0.0, 1.0, 0.0, 1.0]), stop_pct(100.0, [0.0, 0.0, 0.0, 1.0])],
    ));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(2, 1), bg_layer(2, 2)],
    });
    let (nodes, children, styles, doc) = element_scene([0.0, 0.0, 40.0, 40.0], style_row(), tables);
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let rows = items(handle);
    // Reverse CSS layer order: layer 1 (linear, index 1) first, conic second.
    let first = item_row(&rows, 0);
    let second = item_row(&rows, 1);
    assert_eq!(first[ITEM_OFF_KIND], KIND_LINEAR_GRAD as f32);
    assert_eq!(second[ITEM_OFF_KIND], 10.0);
    assert_eq!(first[ITEM_OFF_AUX_HANDLE], -1.0, "multi-layer aux -1");
    assert_eq!(second[ITEM_OFF_AUX_HANDLE], -1.0);
    let info = bg_layer_info(handle);
    assert_eq!(info.len(), 2 * s2f::BG_LAYER_INFO_STRIDE_FLOATS);
    let rec0 = info_row(&info, 0);
    let rec1 = info_row(&info, 1);
    assert_eq!(rec0[s2f::BG_LAYER_INFO_OFF_ITEM_INDEX], 0.0);
    assert_eq!(rec0[s2f::BG_LAYER_INFO_OFF_LAYER_INDEX], 1.0, "linear is CSS layer 1");
    assert_eq!(rec0[s2f::BG_LAYER_INFO_OFF_LAYER_COUNT], 2.0);
    assert_eq!(rec0[s2f::BG_LAYER_INFO_OFF_PAINT], s2f::BG_PAINT_SINGLE as f32);
    assert_eq!(rec1[s2f::BG_LAYER_INFO_OFF_ITEM_INDEX], 1.0);
    assert_eq!(rec1[s2f::BG_LAYER_INFO_OFF_LAYER_INDEX], 0.0, "conic is CSS layer 0");
    assert_eq!(rec1[s2f::BG_LAYER_INFO_OFF_LAYER_COUNT], 2.0);
    // Failed build clears the info table.
    let mut bad_style = styles.clone();
    bad_style[114] = 2; // out-of-range backgroundLayers ref
    let h2 = new_session();
    set_basic(h2, &nodes, &children, &bad_style);
    assert_eq!(set_side_doc(h2, &doc), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(h2), STATUS_PROTOCOL_ERROR);
    assert_eq!(wasm_abi::air_render_bg_layer_info_count(h2), 0);
    assert_eq!(protocol_error(h2), "background-layers-ref-out-of-range");
    wasm_abi::air_render_session_free(h2);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn bg_layer_info_empty_without_layer_items_and_instances_pack_conic() {
    // A plain box with no backgroundLayers emits no info rows.
    let nodes = node(-1, 0, 0, 41, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 20.0, 20.0]));
    let mut style = style_row();
    style[89] = f32w(1.0);
    style[92] = f32w(1.0);
    let handle = new_session();
    set_basic(handle, &nodes, &[], &style);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_bg_layer_info_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Conic item packs into the 44-float instance buffer with aParams kind 10
    // and aExtra [from, cx, cy, bw].
    let grad = conic_row(
        -90.0,
        (unset_len(), unset_len()),
        vec![stop_pct(40.0, [1.0, 0.0, 0.0, 1.0]), stop_pct(0.0, [0.0, 0.0, 0.0, 0.14])],
    );
    let (handle, status) = run_one_layer(grad);
    assert_eq!(status, STATUS_OK);
    assert_eq!(wasm_abi::air_render_instance_count(handle), 1);
    let ptr = wasm_abi::air_render_instances_ptr(handle);
    let inst = read_f32(ptr, INSTANCE_STRIDE_FLOATS);
    assert_eq!(inst[20], 10.0, "aParams kind 10");
    assert_eq!(inst[22], -1.0, "aParams aux");
    assert_eq!(inst[23], 0.0, "aParams flags");
    assert!(approx(inst[24], -90.0) && approx(inst[25], 20.0) && approx(inst[26], 20.0));
    assert_eq!(inst[36], 0.0);
    assert_eq!(inst[37], 2.0);
    let batch_count = wasm_abi::air_render_batch_count(handle) as usize;
    assert_eq!(batch_count, 1);
    let bptr = wasm_abi::air_render_batches_ptr(handle);
    let batches: Vec<u32> = if batch_count == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(bptr, batch_count * BATCH_STRIDE_U32) }.to_vec()
    };
    assert_eq!(batches[2], 10, "batch kind 10");
    assert_eq!(batches[4], 1, "batch hasGradient");
    let _ = KIND_BOX;
    let _ = ROLE_CODE_BACKGROUND;
    let _ = (approx as fn(f32, f64) -> bool, assert_extra as fn(&[f32], [f64; 4]));
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 7. Direct s2f helper vectors
// ---------------------------------------------------------------------------

#[test]
fn s2f_repeating_helper_vectors() {
    // plan_repeating_gradient_tiles: 100px axis, 40px period, 20px phase ->
    // 20px head + two 40px cycles.
    let rect = [0.0, 0.0, 100.0, 100.0];
    let tiles = s2f::plan_repeating_gradient_tiles(s2f::RepeatAxis::X, &rect, 40.0, 20.0, 512)
        .expect("tiles");
    assert_eq!(tiles.len(), 3);
    assert_eq!(tiles[0].rect, [0.0, 0.0, 20.0, 100.0]);
    assert_eq!(tiles[0].fraction, -1.0);
    assert_eq!(tiles[1].rect, [20.0, 0.0, 40.0, 100.0]);
    assert_eq!(tiles[1].fraction, 1.0);
    assert_eq!(tiles[2].rect, [60.0, 0.0, 40.0, 100.0]);
    assert_eq!(tiles[2].fraction, 1.0);
    // Budget cap returns None.
    assert!(s2f::plan_repeating_gradient_tiles(s2f::RepeatAxis::X, &rect, 40.0, 20.0, 2).is_none());

    // slice_cycle_window: clipped ramp red 50% blue 150%.
    let stops = vec![
        audit_render_plan_kernel::gradient::GradientStop { offset: 0.5, color: [1.0, 0.0, 0.0, 1.0] },
        audit_render_plan_kernel::gradient::GradientStop { offset: 1.5, color: [0.0, 0.0, 1.0, 1.0] },
    ];
    let out = s2f::slice_cycle_window(&stops[..], 0.5, 1.0, 0.0, 1.0);
    let offsets: Vec<f64> = out.iter().map(|s| s.offset).collect();
    assert_eq!(offsets.len(), 4);
    assert_eq!(offsets[0], 0.0);
    assert!((offsets[1] - 0.4999997615814209).abs() <= 1e-12, "join nudge {}", offsets[1]);
    assert_eq!(offsets[2], 0.5);
    assert_eq!(offsets[3], 1.0);
    assert_eq!(out[0].color, [0.5, 0.0, 0.5, 1.0]);
    assert_eq!(out[1].color, [0.0, 0.0, 1.0, 1.0]);
    assert_eq!(out[2].color, [1.0, 0.0, 0.0, 1.0]);
    assert_eq!(out[3].color, [0.5, 0.0, 0.5, 1.0]);
}

//! M478 COMP-1a: render ABI v11 per-step filter-matrix table. Alongside the
//! 4-float filter-step table (`[itemIndex, stepIndex, kind, value]`) the
//! kernel emits one 16-float row per resolved colour-matrix filter step with
//! that step's own 3x3 colour matrix + 3-element offset (same f64
//! `filter_step_matrix` math as JS `filterMatrixFor`) and exposes it through
//! `air_render_filter_step_matrix_count` / `_ptr` / `_stride_floats` (stride
//! 16 f32: `[itemIndex, stepIndex, matrix 9, offset 3, reserved x2]`).
//! Compiled only with `--features abi-v11`.
#![cfg(feature = "abi-v11")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::side_tables::filter_step_matrix;
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, FILTER_KIND_BLUR, FILTER_KIND_BRIGHTNESS, FILTER_KIND_CONTRAST,
    FILTER_KIND_GRAYSCALE, FILTER_KIND_HUE_ROTATE, FILTER_KIND_INVERT, FILTER_KIND_OPACITY,
    FILTER_KIND_SATURATE, FILTER_KIND_SEPIA, FILTER_MATRIX_STRIDE_FLOATS,
    FILTER_STATE_STRIDE_FLOATS, FILTER_STEP_MATRIX_OFF_ITEM_INDEX, FILTER_STEP_MATRIX_OFF_MATRIX,
    FILTER_STEP_MATRIX_OFF_OFFSET, FILTER_STEP_MATRIX_OFF_RESERVED,
    FILTER_STEP_MATRIX_OFF_STEP_INDEX, FILTER_STEP_MATRIX_RESERVED_FLOATS,
    FILTER_STEP_MATRIX_STRIDE_FLOATS, FILTER_STEP_STRIDE_FLOATS, NODE_KIND_ELEMENT,
    NODE_STRIDE_U32, STATUS_OK, STATUS_PROTOCOL_ERROR, STATUS_UNSUPPORTED_FEATURE,
    STYLE_STRIDE_U32,
};
use audit_ust1::{encode as ust1_encode, FilterRow, FilterStep, SideTables, Ust1Document};

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

fn f32w(v: f32) -> u32 {
    v.to_bits()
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

fn with_side_word(mut row: Vec<u32>, word: usize, value: u32) -> Vec<u32> {
    row[word] = value;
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
    let doc = Ust1Document {
        style_count: 0,
        strings: Vec::new(),
        tables,
    };
    let bytes = ust1_encode(&doc).expect("ust1 encode");
    assert_eq!(bytes.len() % 4, 0);
    let words: Vec<u32> = bytes
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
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

fn filter_steps_of(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_filter_step_count(handle) as usize;
    read_f32s(
        wasm_abi::air_render_filter_step_ptr(handle),
        count * FILTER_STEP_STRIDE_FLOATS,
    )
}

fn step_matrix_rows_of(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_filter_step_matrix_count(handle) as usize;
    read_f32s(
        wasm_abi::air_render_filter_step_matrix_ptr(handle),
        count * FILTER_STEP_MATRIX_STRIDE_FLOATS,
    )
}

fn step_matrix_row(rows: &[f32], index: usize) -> &[f32] {
    &rows[index * FILTER_STEP_MATRIX_STRIDE_FLOATS..(index + 1) * FILTER_STEP_MATRIX_STRIDE_FLOATS]
}

fn step_row(steps: &[f32], index: usize) -> &[f32] {
    &steps[index * FILTER_STEP_STRIDE_FLOATS..(index + 1) * FILTER_STEP_STRIDE_FLOATS]
}

/// f32 storage parity bound versus the f64 oracle (same bound as abi-v9):
/// round-to-nearest f32 keeps the relative error `<= 2^-24` and, for colour
/// matrix / offset entries `<= 4`, the absolute error `<= 2.4e-7`.
fn assert_f32_bound(stored: f32, expected: f64, label: &str) {
    let actual = stored as f64;
    let abs = (actual - expected).abs();
    assert!(
        abs <= 2.4e-7,
        "{label}: |{actual} - {expected}| = {abs} exceeds 2.4e-7"
    );
    if expected != 0.0 {
        let rel = abs / expected.abs();
        assert!(
            rel <= 2.0f64.powi(-24) + 1e-12,
            "{label}: relative error {rel} exceeds 2^-24 (actual {actual}, expected {expected})"
        );
    }
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_stride_probes() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(FILTER_STEP_MATRIX_STRIDE_FLOATS, 16);
    assert_eq!(
        wasm_abi::air_render_filter_step_matrix_stride_floats() as usize,
        16
    );
    // Existing table strides stay untouched.
    assert_eq!(wasm_abi::air_render_filter_state_stride_floats(), 8);
    assert_eq!(wasm_abi::air_render_filter_step_stride_floats(), 4);
    assert_eq!(wasm_abi::air_render_filter_function_stride_floats(), 12);
    assert_eq!(wasm_abi::air_render_filter_matrix_stride_floats(), 20);
    assert_eq!(wasm_abi::air_render_group_stride_floats(), 12);
    assert_eq!(wasm_abi::air_render_clip_refbox_stride_u32(), 16);
    assert_eq!(wasm_abi::air_render_item_stride_floats() as usize, 72);
    assert_eq!(wasm_abi::air_render_instance_stride_floats() as usize, 44);
    assert_eq!(wasm_abi::air_render_batch_stride_u32() as usize, 8);
    assert_eq!(wasm_abi::air_render_bg_layer_info_stride_floats(), 12);
    assert_eq!(wasm_abi::air_render_bg_geometry_stride_floats(), 24);
    assert_eq!(FILTER_STEP_STRIDE_FLOATS, 4);
    assert_eq!(FILTER_STATE_STRIDE_FLOATS, 8);
    assert_eq!(FILTER_MATRIX_STRIDE_FLOATS, 20);
    // Row layout offsets: [itemIndex, stepIndex, matrix 9, offset 3,
    // reserved x2].
    assert_eq!(FILTER_STEP_MATRIX_OFF_ITEM_INDEX, 0);
    assert_eq!(FILTER_STEP_MATRIX_OFF_STEP_INDEX, 1);
    assert_eq!(FILTER_STEP_MATRIX_OFF_MATRIX, 2);
    assert_eq!(FILTER_STEP_MATRIX_OFF_OFFSET, 11);
    assert_eq!(FILTER_STEP_MATRIX_OFF_RESERVED, 14);
    assert_eq!(FILTER_STEP_MATRIX_RESERVED_FLOATS, 2);
    assert_eq!(
        FILTER_STEP_MATRIX_OFF_RESERVED + FILTER_STEP_MATRIX_RESERVED_FLOATS,
        FILTER_STEP_MATRIX_STRIDE_FLOATS
    );
    #[cfg(not(feature = "abi-v12"))]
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
        "air_render_filter_step_matrix_count",
        "air_render_filter_step_matrix_ptr",
        "air_render_filter_step_matrix_stride_floats",
    ] {
        assert!(
            kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
            "missing abi-v11 export {added}"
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
    for (symbol, expected) in symbols
        .iter()
        .zip(kernel::core_embed::EXPORT_FUNCTION_NAMES)
    {
        assert_eq!(symbol.name, expected);
        assert_ne!(symbol.address, 0);
    }
    // Invalid handle probes fail closed.
    assert_eq!(wasm_abi::air_render_filter_step_matrix_count(0), 0);
    assert_eq!(wasm_abi::air_render_filter_step_matrix_count(999), 0);
    assert!(wasm_abi::air_render_filter_step_matrix_ptr(0).is_null());
    assert!(wasm_abi::air_render_filter_step_matrix_ptr(999).is_null());
}

// ---------------------------------------------------------------------------
// 2. Per-kind parity against side_tables::filter_step_matrix (JS
//    filterMatrixFor oracle) and f32 bound
// ---------------------------------------------------------------------------

#[test]
fn build_step_matrix_rows_match_filter_step_matrix_for_every_kind() {
    // One root with 8 filtered children: every colour-matrix kind plus a
    // two-step chain (brightness + contrast).
    let nodes = [
        node(
            -1,
            0,
            8,
            10,
            0,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([0.0, 0.0, 200.0, 160.0]),
        ),
        node(
            0,
            0,
            0,
            11,
            1,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([0.0, 0.0, 40.0, 30.0]),
        ),
        node(
            0,
            0,
            0,
            12,
            2,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([40.0, 0.0, 40.0, 30.0]),
        ),
        node(
            0,
            0,
            0,
            13,
            3,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([80.0, 0.0, 40.0, 30.0]),
        ),
        node(
            0,
            0,
            0,
            14,
            4,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([120.0, 0.0, 40.0, 30.0]),
        ),
        node(
            0,
            0,
            0,
            15,
            5,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([160.0, 0.0, 40.0, 30.0]),
        ),
        node(
            0,
            0,
            0,
            16,
            6,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([0.0, 40.0, 40.0, 30.0]),
        ),
        node(
            0,
            0,
            0,
            17,
            7,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([40.0, 40.0, 40.0, 30.0]),
        ),
        node(
            0,
            0,
            0,
            18,
            8,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([80.0, 40.0, 40.0, 30.0]),
        ),
    ]
    .concat();
    let children = [1u32, 2, 3, 4, 5, 6, 7, 8];
    let mut styles = with_bg(style_row(), [0.4, 0.5, 0.6, 1.0]);
    for filter_ref in 1..=8u32 {
        styles.extend_from_slice(&with_bg(
            with_side_word(style_row(), 112, filter_ref),
            [0.5, 0.5, 0.5, 1.0],
        ));
    }
    // Per-filter chains: one colour step per kind (with clamp / negative
    // values) plus the two-step chain.
    let chains: Vec<Vec<FilterStep>> = vec![
        vec![filter_step(FILTER_KIND_BRIGHTNESS, 0.5)],
        vec![filter_step(FILTER_KIND_BRIGHTNESS, 0.0)],
        vec![filter_step(FILTER_KIND_CONTRAST, 2.0)],
        vec![filter_step(FILTER_KIND_GRAYSCALE, 0.5)],
        vec![filter_step(FILTER_KIND_SATURATE, 2.0)],
        vec![filter_step(FILTER_KIND_SEPIA, 0.5)],
        vec![filter_step(FILTER_KIND_INVERT, 0.25)],
        vec![
            filter_step(FILTER_KIND_HUE_ROTATE, 90.0),
            filter_step(FILTER_KIND_BRIGHTNESS, 0.25),
        ],
    ];
    let mut tables = SideTables::default();
    for steps in chains {
        tables.filters.push(FilterRow { steps });
    }
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);

    let steps = filter_steps_of(handle);
    let rows = step_matrix_rows_of(handle);
    let row_count = wasm_abi::air_render_filter_step_matrix_count(handle) as usize;
    let step_count = wasm_abi::air_render_filter_step_count(handle) as usize;
    assert_eq!(step_count, 9, "8 single-step chains + one 2-step chain");
    assert_eq!(row_count, step_count, "one matrix row per filter step row");
    assert_eq!(rows.len(), row_count * FILTER_STEP_MATRIX_STRIDE_FLOATS);
    assert_eq!(steps.len(), step_count * FILTER_STEP_STRIDE_FLOATS);

    for i in 0..step_count {
        let step = step_row(&steps, i);
        let row = step_matrix_row(&rows, i);
        // itemIndex / stepIndex mirror the filter-step row exactly.
        assert_eq!(
            row[FILTER_STEP_MATRIX_OFF_ITEM_INDEX], step[0],
            "row {i} itemIndex"
        );
        assert_eq!(
            row[FILTER_STEP_MATRIX_OFF_STEP_INDEX], step[1],
            "row {i} stepIndex"
        );
        assert_eq!(
            row[FILTER_STEP_MATRIX_OFF_RESERVED], 0.0,
            "row {i} reserved[0]"
        );
        assert_eq!(
            row[FILTER_STEP_MATRIX_OFF_RESERVED + 1],
            0.0,
            "row {i} reserved[1]"
        );
        let kind = step[2] as u32;
        let value = step[3] as f64;
        let (expected_m, expected_o) =
            filter_step_matrix(kind, value).expect("filter step row is a colour-matrix kind");
        for k in 0..9 {
            assert_f32_bound(
                row[FILTER_STEP_MATRIX_OFF_MATRIX + k],
                expected_m[k],
                &format!("row {i} matrix[{k}]"),
            );
        }
        for k in 0..3 {
            assert_f32_bound(
                row[FILTER_STEP_MATRIX_OFF_OFFSET + k],
                expected_o[k],
                &format!("row {i} offset[{k}]"),
            );
        }
    }

    // Spot-check the hue-rotate(90) matrix entries land at their documented
    // positions (row 7 of the step table: item 8, step 0; row 8: step 1).
    let hue_row = step_matrix_row(&rows, 7);
    let lr = 0.2126f64;
    let lg = 0.7152f64;
    let lb = 0.0722f64;
    let hue_expected = [
        lr - lr,
        lg - lg,
        lb + (1.0 - lb),
        lr + 0.143,
        lg + 0.140,
        lb - 0.283,
        lr - (1.0 - lr),
        lg + lg,
        lb + lb,
    ];
    for k in 0..9 {
        assert_f32_bound(
            hue_row[FILTER_STEP_MATRIX_OFF_MATRIX + k],
            hue_expected[k],
            &format!("hue-rotate matrix[{k}]"),
        );
    }
    let brightness_row = step_matrix_row(&rows, 8);
    assert_f32_bound(
        brightness_row[FILTER_STEP_MATRIX_OFF_MATRIX],
        0.25,
        "brightness(0.25) m00",
    );
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 3. Truncated chain, non-colour steps excluded, step indices contiguous
// ---------------------------------------------------------------------------

#[test]
fn truncated_chain_emits_only_kept_colour_steps_with_contiguous_indices() {
    let nodes = [
        node(
            -1,
            0,
            2,
            20,
            0,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([0.0, 0.0, 200.0, 120.0]),
        ),
        node(
            0,
            0,
            0,
            21,
            1,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([0.0, 0.0, 60.0, 40.0]),
        ),
        node(
            0,
            0,
            0,
            22,
            2,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([60.0, 0.0, 60.0, 40.0]),
        ),
    ]
    .concat();
    let children = [1u32, 2];
    let mut styles = with_bg(style_row(), [0.5, 0.5, 0.5, 1.0]);
    styles.extend_from_slice(&with_bg(
        with_side_word(style_row(), 112, 1),
        [1.0, 0.0, 0.0, 1.0],
    ));
    styles.extend_from_slice(&with_bg(
        with_side_word(style_row(), 112, 2),
        [0.0, 1.0, 0.0, 1.0],
    ));

    let mut tables = SideTables::default();
    // Chain 1: 10 colour steps (8 kept, truncated) + trailing opacity/blur
    // (not colour steps -> never enter the step table).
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
            filter_step(FILTER_KIND_BLUR, 1.5),
        ],
    });
    // Chain 2: opacity + blur only -> no colour steps, no step-matrix rows.
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_OPACITY, 0.5),
            filter_step(FILTER_KIND_BLUR, 1.5),
        ],
    });

    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);

    let steps = filter_steps_of(handle);
    let rows = step_matrix_rows_of(handle);
    let row_count = wasm_abi::air_render_filter_step_matrix_count(handle) as usize;
    assert_eq!(wasm_abi::air_render_filter_state_count(handle), 2);
    assert_eq!(
        steps.len() / FILTER_STEP_STRIDE_FLOATS,
        8,
        "only 8 kept colour steps"
    );
    assert_eq!(row_count, 8, "step-matrix rows match the step table");
    for i in 0..8 {
        let step = step_row(&steps, i);
        let row = step_matrix_row(&rows, i);
        assert_eq!(
            row[FILTER_STEP_MATRIX_OFF_ITEM_INDEX], step[0],
            "row {i} itemIndex"
        );
        assert_eq!(
            row[FILTER_STEP_MATRIX_OFF_STEP_INDEX], step[1],
            "row {i} stepIndex"
        );
        assert_eq!(step[1] as usize, i, "step index contiguous 0..8");
        let (expected_m, expected_o) = filter_step_matrix(step[2] as u32, step[3] as f64).unwrap();
        for k in 0..9 {
            assert_f32_bound(
                row[FILTER_STEP_MATRIX_OFF_MATRIX + k],
                expected_m[k],
                &format!("truncated row {i} matrix[{k}]"),
            );
        }
        for k in 0..3 {
            assert_f32_bound(
                row[FILTER_STEP_MATRIX_OFF_OFFSET + k],
                expected_o[k],
                &format!("truncated row {i} offset[{k}]"),
            );
        }
        assert_eq!(row[FILTER_STEP_MATRIX_OFF_RESERVED], 0.0);
        assert_eq!(row[FILTER_STEP_MATRIX_OFF_RESERVED + 1], 0.0);
    }
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 4. Empty / identity-only tables emit no rows
// ---------------------------------------------------------------------------

#[test]
fn step_matrix_table_empty_without_filter_steps() {
    // No filter at all.
    let nodes = node(
        -1,
        0,
        0,
        30,
        0,
        u32::MAX,
        NODE_KIND_ELEMENT,
        Some([0.0, 0.0, 100.0, 60.0]),
    );
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]),
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_filter_step_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_step_matrix_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Identity-only colour filter chain: no filter state / step rows at all.
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]),
    );
    let mut tables = SideTables::default();
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BRIGHTNESS, 1.0),
            filter_step(FILTER_KIND_CONTRAST, 1.0),
            filter_step(FILTER_KIND_OPACITY, 1.0),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_filter_state_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_step_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_step_matrix_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 5. Failed builds clear the step-matrix table
// ---------------------------------------------------------------------------

#[test]
fn failed_build_clears_filter_step_matrix_table() {
    let nodes = node(
        -1,
        0,
        0,
        40,
        0,
        u32::MAX,
        NODE_KIND_ELEMENT,
        Some([0.0, 0.0, 100.0, 60.0]),
    );
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_bg(with_side_word(style_row(), 112, 1), [0.2, 0.4, 0.6, 1.0]),
    );
    let mut tables = SideTables::default();
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BRIGHTNESS, 0.5),
            filter_step(FILTER_KIND_CONTRAST, 2.0),
        ],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_filter_step_matrix_count(handle), 2);
    assert_eq!(wasm_abi::air_render_filter_step_count(handle), 2);

    // Rebuild with a failing viewport -> outputs clear (fail-closed).
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, f32::NAN, 200.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "viewport-non-finite");
    assert_eq!(wasm_abi::air_render_filter_step_matrix_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_step_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // A protocol error on a later build (dangling filter ref) also clears the
    // step-matrix table.
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_bg(with_side_word(style_row(), 112, 1), [0.2, 0.4, 0.6, 1.0]),
    );
    let mut tables = SideTables::default();
    tables.filters.push(FilterRow {
        steps: vec![filter_step(FILTER_KIND_BRIGHTNESS, 0.5)],
    });
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_filter_step_matrix_count(handle), 1);
    assert_eq!(set_side(handle, SideTables::default()), STATUS_OK);
    assert_eq!(
        wasm_abi::air_render_build(handle),
        STATUS_UNSUPPORTED_FEATURE
    );
    assert_eq!(wasm_abi::air_render_filter_step_matrix_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

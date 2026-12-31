//! M415: render ABI v9 COMP-1 phase 2 — composed filter-matrix table. For
//! every filter-state descriptor row the kernel composes the 3x3 colour matrix
//! + 3-element offset from the resolved filter step tables (same f64 math as
//! JS `filterMatrixFor` / `composeFilterMatrices`) and exposes it through
//! `air_render_filter_matrix_count` / `_ptr` / `_stride_floats` (stride 20
//! f32: `[itemIndex, matrix 9, offset 3, alpha, blurPx, flags, reserved x4]`).
//! Compiled only with `--features abi-v9`.
#![cfg(feature = "abi-v9")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::side_tables::{
    compose_filter_matrix, filter_step_matrix, ResolvedFilterStep,
};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, FILTER_KIND_BLUR, FILTER_KIND_BRIGHTNESS, FILTER_KIND_CONTRAST,
    FILTER_KIND_GRAYSCALE, FILTER_KIND_HUE_ROTATE, FILTER_KIND_INVERT, FILTER_KIND_OPACITY,
    FILTER_KIND_SATURATE, FILTER_KIND_SEPIA, FILTER_MATRIX_OFF_ALPHA, FILTER_MATRIX_OFF_BLUR_PX,
    FILTER_MATRIX_OFF_FLAGS, FILTER_MATRIX_OFF_ITEM_INDEX, FILTER_MATRIX_OFF_MATRIX,
    FILTER_MATRIX_OFF_OFFSET, FILTER_MATRIX_OFF_RESERVED, FILTER_MATRIX_RESERVED_FLOATS,
    FILTER_MATRIX_STRIDE_FLOATS, FILTER_STATE_FLAG_HAS_ALPHA_WORK,
    FILTER_STATE_FLAG_HAS_BLUR_WORK, FILTER_STATE_FLAG_HAS_COLOR_OPS,
    FILTER_STATE_FLAG_HAS_STEPS_WORK, FILTER_STATE_FLAG_NEEDS_OFFSCREEN_PASS,
    FILTER_STATE_FLAG_SUPPORTED, FILTER_STATE_FLAG_TRUNCATED, FILTER_STATE_OFF_FLAGS,
    FILTER_STATE_OFF_ITEM_INDEX, FILTER_STATE_STRIDE_FLOATS, FILTER_STEP_STRIDE_FLOATS,
    NODE_KIND_ELEMENT, NODE_STRIDE_U32, STATUS_OK, STATUS_PROTOCOL_ERROR,
    STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
};
use audit_ust1::{
    encode as ust1_encode, FilterRow, FilterStep, SideTables, Ust1Document,
};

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

fn filter_states_of(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_filter_state_count(handle) as usize;
    read_f32s(
        wasm_abi::air_render_filter_state_ptr(handle),
        count * FILTER_STATE_STRIDE_FLOATS,
    )
}

fn filter_matrices_of(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_filter_matrix_count(handle) as usize;
    read_f32s(
        wasm_abi::air_render_filter_matrix_ptr(handle),
        count * FILTER_MATRIX_STRIDE_FLOATS,
    )
}

fn matrix_row(matrices: &[f32], index: usize) -> &[f32] {
    &matrices[index * FILTER_MATRIX_STRIDE_FLOATS..(index + 1) * FILTER_MATRIX_STRIDE_FLOATS]
}

fn state_row(states: &[f32], index: usize) -> &[f32] {
    &states[index * FILTER_STATE_STRIDE_FLOATS..(index + 1) * FILTER_STATE_STRIDE_FLOATS]
}

/// Independent test-side composition mirroring JS `composeFilterMatrices`
/// (`multiplyColorMatrices(stepMatrix, matrix)` + offset affine composition)
/// over the per-step matrices from the kernel's `filter_step_matrix`.
fn reference_compose(steps: &[ResolvedFilterStep]) -> ([f64; 9], [f64; 3]) {
    let mut matrix: [f64; 9] = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
    let mut offset: [f64; 3] = [0.0, 0.0, 0.0];
    for step in steps {
        let Some((m, o)) = filter_step_matrix(step.kind, step.value) else {
            continue;
        };
        let mut next = [0.0f64; 9];
        for r in 0..3 {
            for c in 0..3 {
                next[r * 3 + c] = m[r * 3] * matrix[c]
                    + m[r * 3 + 1] * matrix[3 + c]
                    + m[r * 3 + 2] * matrix[6 + c];
            }
        }
        let mut next_off = [0.0f64; 3];
        for r in 0..3 {
            next_off[r] = m[r * 3] * offset[0]
                + m[r * 3 + 1] * offset[1]
                + m[r * 3 + 2] * offset[2]
                + o[r];
        }
        matrix = next;
        offset = next_off;
    }
    (matrix, offset)
}

fn assert_close(actual: f64, expected: f64, label: &str) {
    assert!(
        (actual - expected).abs() <= 1e-6,
        "{label}: actual {actual} vs expected {expected}"
    );
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_stride_probes() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(FILTER_MATRIX_STRIDE_FLOATS, 20);
    assert_eq!(wasm_abi::air_render_filter_matrix_stride_floats() as usize, 20);
    // Existing table strides stay untouched.
    assert_eq!(wasm_abi::air_render_filter_state_stride_floats(), 8);
    assert_eq!(wasm_abi::air_render_filter_step_stride_floats(), 4);
    assert_eq!(wasm_abi::air_render_filter_function_stride_floats(), 12);
    assert_eq!(wasm_abi::air_render_group_stride_floats(), 12);
    assert_eq!(wasm_abi::air_render_clip_refbox_stride_u32(), 16);
    assert_eq!(wasm_abi::air_render_item_stride_floats() as usize, 72);
    assert_eq!(FILTER_MATRIX_OFF_ITEM_INDEX, 0);
    assert_eq!(FILTER_MATRIX_OFF_MATRIX, 1);
    assert_eq!(FILTER_MATRIX_OFF_OFFSET, 10);
    assert_eq!(FILTER_MATRIX_OFF_ALPHA, 13);
    assert_eq!(FILTER_MATRIX_OFF_BLUR_PX, 14);
    assert_eq!(FILTER_MATRIX_OFF_FLAGS, 15);
    assert_eq!(FILTER_MATRIX_OFF_RESERVED, 16);
    assert_eq!(
        FILTER_MATRIX_OFF_RESERVED + FILTER_MATRIX_RESERVED_FLOATS,
        FILTER_MATRIX_STRIDE_FLOATS
    );
    #[cfg(not(feature = "abi-v10"))]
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
    assert_eq!(kernel::core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
    for added in [
        "air_render_filter_matrix_count",
        "air_render_filter_matrix_ptr",
        "air_render_filter_matrix_stride_floats",
    ] {
        assert!(
            kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
            "missing abi-v9 export {added}"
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
    assert_eq!(wasm_abi::air_render_filter_matrix_count(0), 0);
    assert_eq!(wasm_abi::air_render_filter_matrix_count(999), 0);
    assert!(wasm_abi::air_render_filter_matrix_ptr(0).is_null());
    assert!(wasm_abi::air_render_filter_matrix_ptr(999).is_null());
}

// ---------------------------------------------------------------------------
// 2. Per-step matrices + composition math (JS filterMatrixFor /
//    composeFilterMatrices oracle)
// ---------------------------------------------------------------------------

#[test]
fn step_matrices_match_js_filter_matrix_for() {
    let (m, o) = filter_step_matrix(FILTER_KIND_BRIGHTNESS, 0.5).unwrap();
    assert_eq!(m, [0.5, 0.0, 0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 0.5]);
    assert_eq!(o, [0.0, 0.0, 0.0]);

    // Negative amounts clamp to 0 (Math.max(0, value)).
    let (m, _) = filter_step_matrix(FILTER_KIND_BRIGHTNESS, -2.0).unwrap();
    assert_eq!(m, [0.0; 9]);

    let (m, o) = filter_step_matrix(FILTER_KIND_CONTRAST, 2.0).unwrap();
    assert_eq!(m, [2.0, 0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 2.0]);
    assert_eq!(o, [-0.5, -0.5, -0.5]);

    let (m, o) = filter_step_matrix(FILTER_KIND_GRAYSCALE, 1.0).unwrap();
    assert_eq!(
        m,
        [
            0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722
        ]
    );
    assert_eq!(o, [0.0, 0.0, 0.0]);
    // grayscale clamps to [0,1].
    let (m, _) = filter_step_matrix(FILTER_KIND_GRAYSCALE, 5.0).unwrap();
    assert_eq!(
        m,
        [
            0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722
        ]
    );

    let (m, o) = filter_step_matrix(FILTER_KIND_SATURATE, 0.0).unwrap();
    assert_eq!(
        m,
        [
            0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722
        ]
    );
    assert_eq!(o, [0.0, 0.0, 0.0]);

    let (m, o) = filter_step_matrix(FILTER_KIND_SEPIA, 1.0).unwrap();
    assert_eq!(
        m,
        [
            0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131
        ]
    );
    assert_eq!(o, [0.0, 0.0, 0.0]);

    let (m, o) = filter_step_matrix(FILTER_KIND_INVERT, 1.0).unwrap();
    assert_eq!(m, [-1.0, 0.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, -1.0]);
    assert_eq!(o, [1.0, 1.0, 1.0]);

    let (m, o) = filter_step_matrix(FILTER_KIND_INVERT, 0.25).unwrap();
    assert_eq!(m, [0.5, 0.0, 0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 0.5]);
    assert_eq!(o, [0.25, 0.25, 0.25]);

    // hue-rotate 90 degrees: cos 0, sin 1.
    let (m, o) = filter_step_matrix(FILTER_KIND_HUE_ROTATE, 90.0).unwrap();
    let lr = 0.2126f64;
    let lg = 0.7152f64;
    let lb = 0.0722f64;
    let expected = [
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
    for i in 0..9 {
        assert_close(m[i], expected[i], &format!("hue-rotate 90 matrix[{i}]"));
    }
    assert_eq!(o, [0.0, 0.0, 0.0]);

    // Non-colour kinds carry no colour matrix.
    for kind in [FILTER_KIND_BLUR, FILTER_KIND_OPACITY, 99] {
        assert!(filter_step_matrix(kind, 1.0).is_none(), "kind {kind}");
    }
}

#[test]
fn compose_filter_matrix_matches_js_compose_filter_matrices() {
    // Empty list -> identity + zero offset (JS buildFilterState fallback).
    let (m, o) = compose_filter_matrix(&[]);
    assert_eq!(m, [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]);
    assert_eq!(o, [0.0, 0.0, 0.0]);

    // brightness(0.5) then contrast(2): matrix = diag(1), offset = -0.5.
    let steps = vec![
        ResolvedFilterStep {
            kind: FILTER_KIND_BRIGHTNESS,
            value: 0.5,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_CONTRAST,
            value: 2.0,
        },
    ];
    let (m, o) = compose_filter_matrix(&steps);
    for i in 0..9 {
        assert_close(m[i], if i % 4 == 0 { 1.0 } else { 0.0 }, "diag");
    }
    for i in 0..3 {
        assert_close(o[i], -0.5, "brightness-then-contrast offset");
    }

    // Reversed order is NOT commutative: contrast(2) then brightness(0.5) ->
    // matrix diag(1), offset -0.25.
    let reversed = vec![
        ResolvedFilterStep {
            kind: FILTER_KIND_CONTRAST,
            value: 2.0,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_BRIGHTNESS,
            value: 0.5,
        },
    ];
    let (_, o) = compose_filter_matrix(&reversed);
    for i in 0..3 {
        assert_close(o[i], -0.25, "contrast-then-brightness offset");
    }

    // Full chain parity against the independent test-side composition.
    let chain = vec![
        ResolvedFilterStep {
            kind: FILTER_KIND_BRIGHTNESS,
            value: 0.5,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_CONTRAST,
            value: 2.0,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_GRAYSCALE,
            value: 0.5,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_INVERT,
            value: 0.25,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_SATURATE,
            value: 2.0,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_SEPIA,
            value: 0.5,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_HUE_ROTATE,
            value: 90.0,
        },
    ];
    let (m, o) = compose_filter_matrix(&chain);
    let (ref_m, ref_o) = reference_compose(&chain);
    for i in 0..9 {
        assert_close(m[i], ref_m[i], &format!("chain matrix[{i}]"));
    }
    for i in 0..3 {
        assert_close(o[i], ref_o[i], &format!("chain offset[{i}]"));
    }
}

// ---------------------------------------------------------------------------
// 3. End-to-end build: matrix rows mirror filter-state rows and the step list
// ---------------------------------------------------------------------------

#[test]
fn build_emits_filter_matrix_rows_matching_state_and_composition() {
    let nodes = node(
        -1,
        0,
        0,
        50,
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
        &with_bg(
            with_side_word(style_row(), 112, 1),
            [0.2, 0.4, 0.6, 1.0],
        ),
    );
    let mut tables = SideTables::default();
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

    let states = filter_states_of(handle);
    let matrices = filter_matrices_of(handle);
    assert_eq!(states.len(), FILTER_STATE_STRIDE_FLOATS);
    assert_eq!(matrices.len(), FILTER_MATRIX_STRIDE_FLOATS);
    assert_eq!(
        wasm_abi::air_render_filter_matrix_count(handle) as usize,
        wasm_abi::air_render_filter_state_count(handle) as usize
    );

    let state = state_row(&states, 0);
    let row = matrix_row(&matrices, 0);
    assert_eq!(row[FILTER_MATRIX_OFF_ITEM_INDEX], state[FILTER_STATE_OFF_ITEM_INDEX]);
    assert_eq!(row[FILTER_MATRIX_OFF_ITEM_INDEX], 1.0);
    assert_eq!(row[FILTER_MATRIX_OFF_ALPHA], 0.25);
    assert_eq!(row[FILTER_MATRIX_OFF_BLUR_PX], 2.0);
    let expected_flags = FILTER_STATE_FLAG_SUPPORTED
        | FILTER_STATE_FLAG_HAS_COLOR_OPS
        | FILTER_STATE_FLAG_NEEDS_OFFSCREEN_PASS
        | FILTER_STATE_FLAG_HAS_STEPS_WORK
        | FILTER_STATE_FLAG_HAS_ALPHA_WORK
        | FILTER_STATE_FLAG_HAS_BLUR_WORK;
    assert_eq!(row[FILTER_MATRIX_OFF_FLAGS], expected_flags as f32);
    assert_eq!(row[FILTER_MATRIX_OFF_FLAGS], state[FILTER_STATE_OFF_FLAGS]);
    for i in 0..FILTER_MATRIX_RESERVED_FLOATS {
        assert_eq!(row[FILTER_MATRIX_OFF_RESERVED + i], 0.0, "reserved {i}");
    }

    // Expected composition over the kept steps (first 7 colour-matrix kinds;
    // opacity/blur never enter the step list).
    let expected_steps = vec![
        ResolvedFilterStep {
            kind: FILTER_KIND_BRIGHTNESS,
            value: 0.5,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_CONTRAST,
            value: 2.0,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_GRAYSCALE,
            value: 0.5,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_INVERT,
            value: 0.25,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_SATURATE,
            value: 2.0,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_SEPIA,
            value: 0.5,
        },
        ResolvedFilterStep {
            kind: FILTER_KIND_HUE_ROTATE,
            value: 90.0,
        },
    ];
    let (exp_m, exp_o) = reference_compose(&expected_steps);
    for i in 0..9 {
        assert_close(
            row[FILTER_MATRIX_OFF_MATRIX + i] as f64,
            exp_m[i],
            &format!("table matrix[{i}]"),
        );
        // f32 storage round-trip stays within the documented 1e-6 bound.
        assert!(
            (row[FILTER_MATRIX_OFF_MATRIX + i] as f64 - exp_m[i]).abs() <= 2.0 * f32::EPSILON as f64 * 8.0,
            "f32 rounding bound matrix[{i}]"
        );
    }
    for i in 0..3 {
        assert_close(
            row[FILTER_MATRIX_OFF_OFFSET + i] as f64,
            exp_o[i],
            &format!("table offset[{i}]"),
        );
    }
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn build_matrix_rows_for_multiple_filters_truncation_and_identity() {
    // Root with two filtered children (chain 1 truncated over 8 colour steps,
    // chain 2 opacity+blur only -> identity matrix) plus one identity-only
    // filter that emits no filter item / state / matrix row.
    let nodes = [
        node(-1, 0, 3, 60, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 200.0, 120.0])),
        node(0, 0, 0, 61, 1, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 60.0, 40.0])),
        node(0, 0, 0, 62, 2, u32::MAX, NODE_KIND_ELEMENT, Some([60.0, 0.0, 60.0, 40.0])),
        node(0, 0, 0, 63, 3, u32::MAX, NODE_KIND_ELEMENT, Some([120.0, 0.0, 60.0, 40.0])),
    ]
    .concat();
    let children = [1u32, 2u32, 3u32];
    let mut styles = with_bg(style_row(), [0.5, 0.5, 0.5, 1.0]);
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 1), [1.0, 0.0, 0.0, 1.0]));
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 2), [0.0, 1.0, 0.0, 1.0]));
    styles.extend_from_slice(&with_bg(with_side_word(style_row(), 112, 3), [0.0, 0.0, 1.0, 1.0]));

    let mut tables = SideTables::default();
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
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_OPACITY, 0.5),
            filter_step(FILTER_KIND_BLUR, 1.5),
        ],
    });
    tables.filters.push(FilterRow {
        steps: vec![
            filter_step(FILTER_KIND_BRIGHTNESS, 1.0),
            filter_step(FILTER_KIND_OPACITY, 1.0),
        ],
    });

    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);

    let states = filter_states_of(handle);
    let matrices = filter_matrices_of(handle);
    assert_eq!(states.len(), 2 * FILTER_STATE_STRIDE_FLOATS);
    assert_eq!(matrices.len(), 2 * FILTER_MATRIX_STRIDE_FLOATS);
    assert_eq!(wasm_abi::air_render_filter_matrix_count(handle), 2);

    // Row 0: truncated 8-step chain.
    let state0 = state_row(&states, 0);
    let row0 = matrix_row(&matrices, 0);
    assert_eq!(row0[FILTER_MATRIX_OFF_ITEM_INDEX], state0[FILTER_STATE_OFF_ITEM_INDEX]);
    assert_eq!(row0[FILTER_MATRIX_OFF_ALPHA], 0.5);
    assert_eq!(row0[FILTER_MATRIX_OFF_BLUR_PX], 0.0);
    assert_eq!(
        row0[FILTER_MATRIX_OFF_FLAGS],
        (FILTER_STATE_FLAG_TRUNCATED
            | FILTER_STATE_FLAG_HAS_COLOR_OPS
            | FILTER_STATE_FLAG_HAS_STEPS_WORK
            | FILTER_STATE_FLAG_HAS_ALPHA_WORK) as f32
    );
    assert_eq!(row0[FILTER_MATRIX_OFF_FLAGS], state0[FILTER_STATE_OFF_FLAGS]);
    let kept_steps = vec![
        ResolvedFilterStep { kind: FILTER_KIND_BRIGHTNESS, value: 0.5 },
        ResolvedFilterStep { kind: FILTER_KIND_CONTRAST, value: 2.0 },
        ResolvedFilterStep { kind: FILTER_KIND_GRAYSCALE, value: 0.5 },
        ResolvedFilterStep { kind: FILTER_KIND_INVERT, value: 0.25 },
        ResolvedFilterStep { kind: FILTER_KIND_SATURATE, value: 2.0 },
        ResolvedFilterStep { kind: FILTER_KIND_SEPIA, value: 0.5 },
        ResolvedFilterStep { kind: FILTER_KIND_HUE_ROTATE, value: 90.0 },
        ResolvedFilterStep { kind: FILTER_KIND_BRIGHTNESS, value: 0.25 },
    ];
    let (exp_m, exp_o) = reference_compose(&kept_steps);
    for i in 0..9 {
        assert_close(
            row0[FILTER_MATRIX_OFF_MATRIX + i] as f64,
            exp_m[i],
            &format!("truncated matrix[{i}]"),
        );
    }
    for i in 0..3 {
        assert_close(
            row0[FILTER_MATRIX_OFF_OFFSET + i] as f64,
            exp_o[i],
            &format!("truncated offset[{i}]"),
        );
    }

    // Row 1: opacity + blur only -> identity matrix, zero offset, alpha 0.5,
    // blurPx 1.5.
    let state1 = state_row(&states, 1);
    let row1 = matrix_row(&matrices, 1);
    assert_eq!(row1[FILTER_MATRIX_OFF_ITEM_INDEX], state1[FILTER_STATE_OFF_ITEM_INDEX]);
    assert_eq!(row1[FILTER_MATRIX_OFF_ALPHA], 0.5);
    assert_eq!(row1[FILTER_MATRIX_OFF_BLUR_PX], 1.5);
    assert_eq!(row1[FILTER_MATRIX_OFF_FLAGS], state1[FILTER_STATE_OFF_FLAGS]);
    for i in 0..9 {
        assert_eq!(
            row1[FILTER_MATRIX_OFF_MATRIX + i],
            if i % 4 == 0 { 1.0 } else { 0.0 },
            "identity matrix[{i}]"
        );
    }
    for i in 0..3 {
        assert_eq!(row1[FILTER_MATRIX_OFF_OFFSET + i], 0.0, "zero offset[{i}]");
    }
    // Filter-state / step / function strides stay at their abi-v4 values.
    assert_eq!(FILTER_STEP_STRIDE_FLOATS, 4);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn matrix_table_empty_without_emitting_filter_state() {
    // No filter at all.
    let nodes = node(-1, 0, 0, 70, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 60.0]));
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_filter_state_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_matrix_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Identity-only filter: JS buildElementFilterState emits no filter state,
    // so no matrix row either.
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
    assert_eq!(wasm_abi::air_render_filter_matrix_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn failed_build_clears_filter_matrix_table() {
    let nodes = node(-1, 0, 0, 80, 0, u32::MAX, NODE_KIND_ELEMENT, Some([0.0, 0.0, 100.0, 60.0]));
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
    assert_eq!(wasm_abi::air_render_filter_matrix_count(handle), 1);

    // Rebuild with a failing viewport -> outputs clear (fail-closed).
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, f32::NAN, 200.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "viewport-non-finite");
    assert_eq!(wasm_abi::air_render_filter_matrix_count(handle), 0);
    assert_eq!(wasm_abi::air_render_filter_state_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // A protocol error on a later build (missing side-table row referenced by
    // the style) also leaves the matrix table cleared.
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
    assert_eq!(wasm_abi::air_render_filter_matrix_count(handle), 1);
    // Restaging an empty filter table makes the style's word 112 ref dangle.
    assert_eq!(set_side(handle, SideTables::default()), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_filter_matrix_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

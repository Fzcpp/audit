//! M488 COMP-1b: render ABI v12 conic procedural-params table. For every
//! conic `backgroundLayers` layer (UST1 gradient kinds 3 / 6) the kernel
//! computes the JS `conicProceduralParams` shape from the staged
//! `backgroundLayers` / `gradients` side tables and exposes it through
//! `air_render_bg_conic_count` / `_ptr` / `_stride_floats` (header stride 16
//! f32: `[nodeId, layerIndex, layerCount, gradientKind, flags, fromAngleDeg,
//! angleDeg, centerX unit/value/pxTerm/0, centerY unit/value/pxTerm/0,
//! stopCount]` plus `stopCount` 8-float stop rows `[offset, r, g, b, a, flags,
//! 0, 0]`). Compiled only with `--features abi-v12`.
#![cfg(feature = "abi-v12")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::bg_conic::{
    self, BG_CONIC_FLAG_CENTER_X_FALLBACK, BG_CONIC_FLAG_CENTER_Y_FALLBACK,
    BG_CONIC_FLAG_FROM_ANGLE_NULL, BG_CONIC_FLAG_REPEATING, BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED,
};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, BG_CONIC_OFF_ANGLE_DEG, BG_CONIC_OFF_CENTER_X, BG_CONIC_OFF_CENTER_Y,
    BG_CONIC_OFF_FLAGS, BG_CONIC_OFF_FROM_ANGLE_DEG, BG_CONIC_OFF_KIND, BG_CONIC_OFF_LAYER_COUNT,
    BG_CONIC_OFF_LAYER_INDEX, BG_CONIC_OFF_NODE_ID, BG_CONIC_OFF_STOP_COUNT,
    BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED as KERNEL_STOP_UNRESOLVED, BG_CONIC_STOP_OFF_COLOR,
    BG_CONIC_STOP_OFF_FLAGS, BG_CONIC_STOP_OFF_OFFSET, BG_CONIC_STOP_STRIDE_FLOATS,
    BG_CONIC_STRIDE_FLOATS, FEATURE_BACKGROUND_LAYERS, NODE_KIND_ELEMENT, NODE_STRIDE_U32,
    STATUS_OK, STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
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

fn bg_layer(gradient_ref: u32) -> BackgroundLayer {
    BackgroundLayer {
        kind: 2,
        color: [0.0, 0.0, 0.0, 0.0],
        gradient_ref,
        image_ref: 0,
        size_kind: 0,
        size_x: unset_len(),
        size_y: unset_len(),
        position_x: audit_ust1::Axis::unset(),
        position_y: audit_ust1::Axis::unset(),
        repeat_x: 0,
        repeat_y: 0,
        clip: 0,
        origin: 0,
        attachment: 0,
    }
}

fn gradient_row(
    kind: u32,
    angle: Length,
    center: (Length, Length),
    stops: Vec<GradientStop>,
) -> GradientRow {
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

fn stop_unit(unit: u32, value: f32, color: [f32; 4]) -> GradientStop {
    GradientStop {
        offset: len(unit, value),
        color,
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

/// Parse the flat table into header rows (`[f32; 16]`) with their stop rows
/// (`Vec<[f32; 8]>`).
fn conic_headers(handle: u32) -> Vec<([f32; 16], Vec<[f32; 8]>)> {
    let count = wasm_abi::air_render_bg_conic_count(handle) as usize;
    let mut out = Vec::new();
    let mut offset = 0usize;
    // The pointer has no byte-length export; walk headers via stopCount to
    // size the read.
    let total = {
        let ptr = wasm_abi::air_render_bg_conic_ptr(handle);
        let mut probe = 0usize;
        let mut headers = 0usize;
        while headers < count {
            let stop_count = unsafe { *ptr.add(probe + BG_CONIC_OFF_STOP_COUNT) };
            let stops = if stop_count.is_finite() && stop_count >= 0.0 {
                stop_count as usize
            } else {
                0
            };
            probe += BG_CONIC_STRIDE_FLOATS + stops * BG_CONIC_STOP_STRIDE_FLOATS;
            headers += 1;
        }
        probe
    };
    let table = read_f32s(wasm_abi::air_render_bg_conic_ptr(handle), total);
    let mut headers = 0usize;
    while headers < count {
        let mut header = [0.0f32; 16];
        header.copy_from_slice(&table[offset..offset + BG_CONIC_STRIDE_FLOATS]);
        offset += BG_CONIC_STRIDE_FLOATS;
        let stop_count = header[BG_CONIC_OFF_STOP_COUNT] as usize;
        let mut stops = Vec::with_capacity(stop_count);
        for _ in 0..stop_count {
            let mut stop = [0.0f32; 8];
            stop.copy_from_slice(&table[offset..offset + BG_CONIC_STOP_STRIDE_FLOATS]);
            offset += BG_CONIC_STOP_STRIDE_FLOATS;
            stops.push(stop);
        }
        out.push((header, stops));
        headers += 1;
    }
    out
}

/// Run one conic layer on a single 100x80 element at (10, 20) with a
/// `backgroundLayers` row referencing `gradient`.
fn run_conic(grad: GradientRow) -> (u32, u32) {
    let nodes = [
        node(
            -1,
            0,
            0,
            41,
            0,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([10.0, 20.0, 100.0, 80.0]),
        ),
    ];
    let styles = with_bg(with_side_word(style_row(), 114, 1), [0.0, 0.0, 0.0, 1.0]);
    let mut tables = SideTables::default();
    tables.gradients.push(grad);
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(1)],
    });
    let handle = new_session();
    set_basic(handle, &nodes.concat(), &[], &styles);
    assert_eq!(set_side(handle, tables), STATUS_OK);
    let status = wasm_abi::air_render_build(handle);
    (handle, status)
}

fn f32_close(actual: f32, expected: f64, eps: f64, label: &str) {
    let diff = (actual as f64 - expected).abs();
    assert!(
        diff <= eps,
        "{label}: got {actual} expected {expected} (|diff| = {diff})"
    );
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_stride_probes() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(BG_CONIC_STRIDE_FLOATS, 16);
    assert_eq!(BG_CONIC_STOP_STRIDE_FLOATS, 8);
    assert_eq!(
        wasm_abi::air_render_bg_conic_stride_floats() as usize,
        16
    );
    // Layout offsets: header is 16 floats, stop row 8.
    assert_eq!(BG_CONIC_OFF_NODE_ID, 0);
    assert_eq!(BG_CONIC_OFF_LAYER_INDEX, 1);
    assert_eq!(BG_CONIC_OFF_LAYER_COUNT, 2);
    assert_eq!(BG_CONIC_OFF_KIND, 3);
    assert_eq!(BG_CONIC_OFF_FLAGS, 4);
    assert_eq!(BG_CONIC_OFF_FROM_ANGLE_DEG, 5);
    assert_eq!(BG_CONIC_OFF_ANGLE_DEG, 6);
    assert_eq!(BG_CONIC_OFF_CENTER_X, 7);
    assert_eq!(BG_CONIC_OFF_CENTER_Y, 11);
    assert_eq!(BG_CONIC_OFF_STOP_COUNT, 15);
    assert_eq!(BG_CONIC_STOP_OFF_OFFSET, 0);
    assert_eq!(BG_CONIC_STOP_OFF_COLOR, 1);
    assert_eq!(BG_CONIC_STOP_OFF_FLAGS, 5);
    assert_eq!(KERNEL_STOP_UNRESOLVED, BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED);
    // Existing table strides stay untouched.
    assert_eq!(wasm_abi::air_render_filter_step_matrix_stride_floats(), 16);
    assert_eq!(wasm_abi::air_render_bg_geometry_stride_floats(), 24);
    assert_eq!(wasm_abi::air_render_bg_layer_info_stride_floats(), 12);
    assert_eq!(wasm_abi::air_render_item_stride_floats() as usize, 72);
    assert_eq!(wasm_abi::air_render_instance_stride_floats() as usize, 44);
    assert_eq!(wasm_abi::air_render_batch_stride_u32() as usize, 8);
    #[cfg(not(feature = "abi-v13"))]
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
        "air_render_bg_conic_count",
        "air_render_bg_conic_ptr",
        "air_render_bg_conic_stride_floats",
    ] {
        assert!(
            kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
            "missing abi-v12 export {added}"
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
    assert_eq!(wasm_abi::air_render_bg_conic_count(0), 0);
    assert_eq!(wasm_abi::air_render_bg_conic_count(999), 0);
    assert!(wasm_abi::air_render_bg_conic_ptr(0).is_null());
    assert!(wasm_abi::air_render_bg_conic_ptr(999).is_null());
}

// ---------------------------------------------------------------------------
// 2. Conic procedural-params parity
// ---------------------------------------------------------------------------

#[test]
fn conic_row_emits_header_and_stop_rows() {
    let grad = gradient_row(
        3,
        len(1, 45.0),
        (len(2, 30.0), len(2, 70.0)),
        vec![
            stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    let (handle, status) = run_conic(grad);
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    let headers = conic_headers(handle);
    assert_eq!(headers.len(), 1, "one conic header row");
    let (h, stops) = &headers[0];
    assert_eq!(h[BG_CONIC_OFF_NODE_ID], 41.0);
    assert_eq!(h[BG_CONIC_OFF_LAYER_INDEX], 0.0);
    assert_eq!(h[BG_CONIC_OFF_LAYER_COUNT], 1.0);
    assert_eq!(h[BG_CONIC_OFF_KIND], 3.0);
    assert_eq!(h[BG_CONIC_OFF_FLAGS], 0.0, "non-repeating, angle present, center concrete");
    f32_close(h[BG_CONIC_OFF_FROM_ANGLE_DEG], 45.0, 1e-6, "fromAngleDeg");
    f32_close(h[BG_CONIC_OFF_ANGLE_DEG], 45.0, 1e-6, "angleDeg");
    // centerX = [unit=2 %, value=30, pxTerm=0, 0]; centerY = [2, 70, 0, 0].
    assert_eq!(h[BG_CONIC_OFF_CENTER_X], 2.0);
    f32_close(h[BG_CONIC_OFF_CENTER_X + 1], 30.0, 1e-6, "centerX value");
    assert_eq!(h[BG_CONIC_OFF_CENTER_X + 2], 0.0);
    assert_eq!(h[BG_CONIC_OFF_CENTER_Y], 2.0);
    f32_close(h[BG_CONIC_OFF_CENTER_Y + 1], 70.0, 1e-6, "centerY value");
    assert_eq!(h[BG_CONIC_OFF_STOP_COUNT], 2.0);
    assert_eq!(stops.len(), 2);
    f32_close(stops[0][BG_CONIC_STOP_OFF_OFFSET], 0.0, 1e-6, "stop0 offset");
    f32_close(stops[1][BG_CONIC_STOP_OFF_OFFSET], 1.0, 1e-6, "stop1 offset");
    for (i, expected) in [[1.0, 0.0, 0.0, 1.0], [0.0, 0.0, 1.0, 1.0]].iter().enumerate() {
        for c in 0..4 {
            f32_close(
                stops[i][BG_CONIC_STOP_OFF_COLOR + c],
                expected[c],
                1e-6,
                &format!("stop{i} color{c}"),
            );
        }
        assert_eq!(stops[i][BG_CONIC_STOP_OFF_FLAGS], 0.0);
    }
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn conic_from_angle_null_and_repeating_kind() {
    // Omitted `from` angle (unit 0) + repeating-conic (kind 6).
    let grad = gradient_row(
        6,
        unset_len(),
        (unset_len(), unset_len()),
        vec![
            stop_pct(10.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(20.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    let (handle, status) = run_conic(grad);
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    let headers = conic_headers(handle);
    assert_eq!(headers.len(), 1);
    let (h, stops) = &headers[0];
    assert_eq!(h[BG_CONIC_OFF_KIND], 6.0);
    let flags = h[BG_CONIC_OFF_FLAGS] as u32;
    assert_ne!(flags & BG_CONIC_FLAG_REPEATING, 0, "repeating flag");
    assert_ne!(flags & BG_CONIC_FLAG_FROM_ANGLE_NULL, 0, "from-angle null flag");
    assert_ne!(flags & BG_CONIC_FLAG_CENTER_X_FALLBACK, 0, "centerX fallback");
    assert_ne!(flags & BG_CONIC_FLAG_CENTER_Y_FALLBACK, 0, "centerY fallback");
    assert_eq!(h[BG_CONIC_OFF_FROM_ANGLE_DEG], 0.0);
    assert_eq!(h[BG_CONIC_OFF_ANGLE_DEG], 0.0);
    assert_eq!(h[BG_CONIC_OFF_CENTER_X], 0.0, "fallback centerX unit 0");
    assert_eq!(h[BG_CONIC_OFF_CENTER_Y], 0.0, "fallback centerY unit 0");
    f32_close(stops[0][BG_CONIC_STOP_OFF_OFFSET], 0.1, 1e-6, "stop0 offset 10%");
    f32_close(stops[1][BG_CONIC_STOP_OFF_OFFSET], 0.2, 1e-6, "stop1 offset 20%");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn conic_negative_angle_wraps_and_center_units_carry_symbolic_units() {
    let grad = gradient_row(
        3,
        len(1, -90.0),
        (len(3, 2.0), len(4, 1.5)),
        vec![
            stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    let (handle, status) = run_conic(grad);
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    let (h, _) = &conic_headers(handle)[0];
    f32_close(h[BG_CONIC_OFF_FROM_ANGLE_DEG], -90.0, 1e-6, "raw from angle");
    f32_close(h[BG_CONIC_OFF_ANGLE_DEG], 270.0, 1e-6, "wrapped angle");
    assert_eq!(h[BG_CONIC_OFF_CENTER_X], 3.0, "centerX em unit");
    f32_close(h[BG_CONIC_OFF_CENTER_X + 1], 2.0, 1e-6, "centerX em value");
    assert_eq!(h[BG_CONIC_OFF_CENTER_Y], 4.0, "centerY rem unit");
    f32_close(h[BG_CONIC_OFF_CENTER_Y + 1], 1.5, 1e-6, "centerY rem value");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn conic_stop_fixup_matches_js_fixup_conic_stops() {
    // Omitted / length stops: percent offsets stay concrete, length stops
    // stay unresolved (offset 0 + flag), omitted percent stops spread evenly
    // and clamp non-decreasing.
    let grad = gradient_row(
        3,
        len(1, 0.0),
        (unset_len(), unset_len()),
        vec![
            stop_pct(40.0, [1.0, 0.0, 0.0, 1.0]), // concrete 0.4
            stop_unit(1, 10.0, [0.0, 1.0, 0.0, 1.0]), // length stop (unresolved)
            stop_unit(0, 0.0, [0.0, 0.0, 1.0, 1.0]), // omitted -> spread/clamp
            stop_pct(20.0, [1.0, 1.0, 0.0, 1.0]), // concrete 0.2 -> clamps to 0.4
        ],
    );
    let (handle, status) = run_conic(grad);
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    let (h, stops) = &conic_headers(handle)[0];
    assert_eq!(h[BG_CONIC_OFF_STOP_COUNT], 4.0);
    f32_close(stops[0][BG_CONIC_STOP_OFF_OFFSET], 0.4, 1e-6, "stop0 concrete 0.4");
    assert_eq!(
        stops[1][BG_CONIC_STOP_OFF_FLAGS] as u32,
        BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED,
        "length stop keeps unresolved offset"
    );
    assert_eq!(stops[1][BG_CONIC_STOP_OFF_OFFSET], 0.0);
    // stop2 (omitted) spreads toward stop3 (0.2) -> 0.2? fixup: before=0.4
    // (stop0, since stop1 is not resolvable and skipped), after=0.2 (stop3):
    // value = 0.4 + ((0.2 - 0.4) * 1) / 1 = 0.2, then clamps non-decreasing
    // against prev=0.4 -> 0.4. stop3 then clamps to 0.4.
    f32_close(stops[2][BG_CONIC_STOP_OFF_OFFSET], 0.4, 1e-6, "stop2 spread + clamp");
    f32_close(stops[3][BG_CONIC_STOP_OFF_OFFSET], 0.4, 1e-6, "stop3 clamp non-decreasing");
    assert_eq!(stops[2][BG_CONIC_STOP_OFF_FLAGS], 0.0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn conic_stop_fixup_omitted_endpoints_match_js_fixup_conic_stops() {
    // Regression for review r1 P1: JS `fixupConicStops` evaluates
    // `resolvable` against the mutated `out` array, so the 0 / 1 defaults
    // written by the first/last pass act as specified neighbors and the
    // spreading loop never overwrites them. Exact JS oracle patterns:
    //   omitted, omitted           -> [0, 1]
    //   omitted, 40%               -> [0, 0.4]
    //   40%, omitted, omitted      -> [0.4, 0.7, 1]
    //   omitted, 40%, omitted      -> [0, 0.4, 1]
    //   length, omitted            -> [null, 1]
    let cases: Vec<(&str, Vec<GradientStop>, Vec<Option<f64>>)> = vec![
        (
            "omitted, omitted",
            vec![
                stop_unit(0, 0.0, [1.0, 0.0, 0.0, 1.0]),
                stop_unit(0, 0.0, [0.0, 0.0, 1.0, 1.0]),
            ],
            vec![Some(0.0), Some(1.0)],
        ),
        (
            "omitted, 40%",
            vec![
                stop_unit(0, 0.0, [1.0, 0.0, 0.0, 1.0]),
                stop_pct(40.0, [0.0, 0.0, 1.0, 1.0]),
            ],
            vec![Some(0.0), Some(0.4)],
        ),
        (
            "40%, omitted, omitted",
            vec![
                stop_pct(40.0, [1.0, 0.0, 0.0, 1.0]),
                stop_unit(0, 0.0, [0.0, 1.0, 0.0, 1.0]),
                stop_unit(0, 0.0, [0.0, 0.0, 1.0, 1.0]),
            ],
            vec![Some(0.4), Some(0.7), Some(1.0)],
        ),
        (
            "omitted, 40%, omitted",
            vec![
                stop_unit(0, 0.0, [1.0, 0.0, 0.0, 1.0]),
                stop_pct(40.0, [0.0, 1.0, 0.0, 1.0]),
                stop_unit(0, 0.0, [0.0, 0.0, 1.0, 1.0]),
            ],
            vec![Some(0.0), Some(0.4), Some(1.0)],
        ),
        (
            "length, omitted",
            vec![
                stop_unit(1, 10.0, [1.0, 0.0, 0.0, 1.0]),
                stop_unit(0, 0.0, [0.0, 0.0, 1.0, 1.0]),
            ],
            vec![None, Some(1.0)],
        ),
    ];
    for (label, stops, expected) in cases {
        let grad = gradient_row(3, len(1, 0.0), (unset_len(), unset_len()), stops);
        let (handle, status) = run_conic(grad);
        assert_eq!(status, STATUS_OK, "{label}: {}", protocol_error(handle));
        let (header, stop_rows) = &conic_headers(handle)[0];
        assert_eq!(
            header[BG_CONIC_OFF_STOP_COUNT] as usize,
            expected.len(),
            "{label}: stop count"
        );
        for (i, want) in expected.iter().enumerate() {
            match want {
                Some(value) => {
                    assert_eq!(
                        stop_rows[i][BG_CONIC_STOP_OFF_FLAGS] as u32, 0,
                        "{label}: stop {i} must be resolved"
                    );
                    f32_close(
                        stop_rows[i][BG_CONIC_STOP_OFF_OFFSET],
                        *value,
                        1e-6,
                        &format!("{label}: stop {i} offset"),
                    );
                }
                None => {
                    assert_eq!(
                        stop_rows[i][BG_CONIC_STOP_OFF_FLAGS] as u32,
                        BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED,
                        "{label}: stop {i} must be unresolved"
                    );
                    assert_eq!(stop_rows[i][BG_CONIC_STOP_OFF_OFFSET], 0.0);
                }
            }
        }
        wasm_abi::air_render_session_free(handle);
    }
}

#[test]
fn conic_non_conic_layers_emit_no_rows_and_multiple_layers_keep_indexes() {
    // Two gradient layers: layer 0 linear, layer 1 conic. Only the conic
    // layer emits a header, with layerIndex 1 / layerCount 2.
    let nodes = [
        node(
            -1,
            0,
            0,
            41,
            0,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([10.0, 20.0, 100.0, 80.0]),
        ),
    ];
    let styles = with_bg(with_side_word(style_row(), 114, 1), [0.0, 0.0, 0.0, 1.0]);
    let mut tables = SideTables::default();
    tables.gradients.push(gradient_row(
        1,
        len(1, 90.0),
        (unset_len(), unset_len()),
        vec![
            stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    tables.gradients.push(gradient_row(
        3,
        len(1, 30.0),
        (len(2, 25.0), len(2, 75.0)),
        vec![
            stop_pct(0.0, [0.0, 1.0, 0.0, 1.0]),
            stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    ));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(1), bg_layer(2)],
    });
    let handle = new_session();
    set_basic(handle, &nodes.concat(), &[], &styles);
    assert_eq!(set_side(handle, tables), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let headers = conic_headers(handle);
    assert_eq!(headers.len(), 1, "only the conic layer emits a row");
    let (h, _) = &headers[0];
    assert_eq!(h[BG_CONIC_OFF_LAYER_INDEX], 1.0);
    assert_eq!(h[BG_CONIC_OFF_LAYER_COUNT], 2.0);
    assert_eq!(h[BG_CONIC_OFF_KIND], 3.0);
    f32_close(h[BG_CONIC_OFF_FROM_ANGLE_DEG], 30.0, 1e-6, "from angle");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn conic_table_empty_without_conic_and_cleared_on_failure() {
    // No backgroundLayers row at all -> empty table.
    {
        let nodes = [node(
            -1,
            0,
            0,
            41,
            0,
            u32::MAX,
            NODE_KIND_ELEMENT,
            Some([10.0, 20.0, 100.0, 80.0]),
        )];
        let styles = with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]);
        let handle = new_session();
        set_basic(handle, &nodes.concat(), &[], &styles);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
        assert_eq!(wasm_abi::air_render_bg_conic_count(handle), 0);
        wasm_abi::air_render_session_free(handle);
    }
    // Build then fail on a NaN viewport: the conic table is cleared.
    {
        let grad = gradient_row(
            3,
            len(1, 45.0),
            (len(2, 50.0), len(2, 50.0)),
            vec![
                stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
                stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
            ],
        );
        let (handle, status) = run_conic(grad);
        assert_eq!(status, STATUS_OK);
        assert_eq!(wasm_abi::air_render_bg_conic_count(handle), 1);
        assert_eq!(
            wasm_abi::air_render_set_viewport(handle, f32::NAN, 200.0, 1.0, 0.0, 0.0),
            STATUS_OK
        );
        assert_ne!(wasm_abi::air_render_build(handle), STATUS_OK);
        assert_eq!(wasm_abi::air_render_bg_conic_count(handle), 0);
        wasm_abi::air_render_session_free(handle);
    }
}

#[test]
fn conic_unsupported_angle_unit_and_auto_stop_fail_closed() {
    // Non-deg angle unit (rad) fails closed as feature 7.
    {
        let grad = gradient_row(
            3,
            len(2, 1.0),
            (unset_len(), unset_len()),
            vec![
                stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
                stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
            ],
        );
        let (handle, status) = run_conic(grad);
        assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
        assert_eq!(
            wasm_abi::air_render_unsupported_feature(handle),
            FEATURE_BACKGROUND_LAYERS
        );
        wasm_abi::air_render_session_free(handle);
    }
    // Auto keyword (7) stop unit fails closed as feature 7.
    {
        let grad = gradient_row(
            3,
            len(1, 0.0),
            (unset_len(), unset_len()),
            vec![
                stop_unit(7, 0.0, [1.0, 0.0, 0.0, 1.0]),
                stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
            ],
        );
        let (handle, status) = run_conic(grad);
        assert_eq!(status, STATUS_UNSUPPORTED_FEATURE);
        assert_eq!(
            wasm_abi::air_render_unsupported_feature(handle),
            FEATURE_BACKGROUND_LAYERS
        );
        wasm_abi::air_render_session_free(handle);
    }
    // A linear (non-conic) gradient layer emits no conic row.
    {
        let grad = gradient_row(
            1,
            len(1, 90.0),
            (unset_len(), unset_len()),
            vec![
                stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
                stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
            ],
        );
        let (handle, status) = run_conic(grad);
        assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
        assert_eq!(wasm_abi::air_render_bg_conic_count(handle), 0);
        wasm_abi::air_render_session_free(handle);
    }
}

#[test]
fn conic_center_linear_unit_carries_px_term() {
    // Linear (calc) center unit 8: value = pct coefficient, pxTerm = px.
    let grad = gradient_row(
        3,
        len(1, 0.0),
        (linear_len(10.0, 2.0), len(2, 30.0)),
        vec![
            stop_pct(0.0, [1.0, 0.0, 0.0, 1.0]),
            stop_pct(100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
    );
    let (handle, status) = run_conic(grad);
    assert_eq!(status, STATUS_OK, "{}", protocol_error(handle));
    let (h, _) = &conic_headers(handle)[0];
    assert_eq!(h[BG_CONIC_OFF_CENTER_X], 8.0, "linear unit code");
    f32_close(h[BG_CONIC_OFF_CENTER_X + 1], 10.0, 1e-6, "pct coefficient");
    f32_close(h[BG_CONIC_OFF_CENTER_X + 2], 2.0, 1e-6, "px term");
    assert_eq!(h[BG_CONIC_OFF_CENTER_Y], 2.0);
    f32_close(h[BG_CONIC_OFF_CENTER_Y + 1], 30.0, 1e-6, "centerY %");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn conic_module_constants_and_fixup_are_consistent() {
    assert_eq!(bg_conic::BG_CONIC_STRIDE_FLOATS, 16);
    assert_eq!(bg_conic::BG_CONIC_STOP_STRIDE_FLOATS, 8);
    assert_eq!(bg_conic::BG_CONIC_OFF_STOP_COUNT + 1, bg_conic::BG_CONIC_STRIDE_FLOATS);
    assert_eq!(bg_conic::BG_CONIC_OFF_CENTER_Y + 4, bg_conic::BG_CONIC_OFF_STOP_COUNT);
}

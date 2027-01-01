//! M381: render ABI v7 S2i Stage B — kernel-side instance expansion + per-item
//! instance-range output table. Compiled only with `--features abi-v7`.
#![cfg(feature = "abi-v7")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::s2i;
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, INSTANCE_FLAG_GLYPH_GRADIENT_FILL, INSTANCE_FLAG_GLYPH_STROKE,
    INSTANCE_FLAG_GRADIENT_REPEAT, INSTANCE_STRIDE_FLOATS, ITEM_OFF_FLAGS, ITEM_OFF_KIND,
    ITEM_OFF_ROLE, ITEM_OFF_TEXT_META, ITEM_OFF_TEXT_META2, ITEM_STRIDE_FLOATS, KIND_BOX, KIND_GLYPH,
    NODE_KIND_ELEMENT, NODE_KIND_TEXT, NODE_STRIDE_U32, ROLE_CODE_BACKGROUND, ROLE_CODE_GLYPH,
    STATUS_INVALID_HANDLE, STATUS_OK, STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
    TEXT_GRADIENT_STOP_START, TEXT_GRADIENT_STOP_WORDS, TEXT_META_KIND_TEXT_GRADIENT,
    TEXT_META_KIND_TEXT_PAINT, TEXT_META_MAGIC, TEXT_META_TEXT_GRADIENT,
};
use audit_ust1::{
    encode as ust1_encode, GradientRow, GradientStop, Length, ShadowLayer, ShadowsRow, SideTables,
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

fn style_row() -> Vec<u32> {
    vec![0u32; STYLE_STRIDE_U32]
}

fn with_bg(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[89 + i] = f32w(rgba[i]);
    }
    row
}

fn with_color(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[93 + i] = f32w(rgba[i]);
    }
    row
}

fn with_opacity(mut row: Vec<u32>, opacity: f32) -> Vec<u32> {
    row[83] = 1;
    row[84] = f32w(opacity);
    row
}

fn with_border_widths(mut row: Vec<u32>, widths: [f32; 4], style: u32, rgba: [f32; 4]) -> Vec<u32> {
    for (i, w) in widths.iter().enumerate() {
        row[35 + i * 2] = 1;
        row[36 + i * 2] = f32w(*w);
    }
    for i in 0..4 {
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

fn run_row(
    rect: [f32; 4],
    glyph_start: u32,
    glyph_count: u32,
    next: u32,
    meta: [u32; 3],
) -> [u32; kernel::RUN_STRIDE_U32] {
    let mut row = [0u32; kernel::RUN_STRIDE_U32];
    for i in 0..4 {
        row[i] = f32w(rect[i]);
    }
    row[4] = glyph_start;
    row[5] = glyph_count;
    row[6] = 4 | 2; // has rect + has texture
    row[11] = f32w(3.0);
    row[12] = next;
    row[13] = meta[0];
    row[14] = meta[1];
    row[15] = meta[2];
    row
}

#[allow(clippy::too_many_arguments)]
fn glyph_row(
    rect: [f32; 4],
    uvs: [f32; 4],
    color: Option<[f32; 4]>,
    texture_ref: f32,
    stroke: Option<(f32, [f32; 4])>,
) -> [u32; kernel::GLYPH_STRIDE_U32] {
    let mut row = [0u32; kernel::GLYPH_STRIDE_U32];
    for i in 0..4 {
        row[i] = f32w(rect[i]);
        row[4 + i] = f32w(uvs[i]);
    }
    if let Some(c) = color {
        for i in 0..4 {
            row[8 + i] = f32w(c[i]);
        }
    }
    row[12] = if color.is_some() { 1 } else { 0 } | if stroke.is_some() { 0 } else { 0 };
    row[13] = f32w(texture_ref);
    if let Some((w, sc)) = stroke {
        row[14] = f32w(w);
        for i in 0..4 {
            row[15 + i] = f32w(sc[i]);
        }
    }
    row
}

fn text_gradient_row(
    radial: bool,
    repeating: bool,
    angle: f32,
    frame: [f32; 4],
    stops: &[(f32, [f32; 4])],
) -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    row[0] = TEXT_META_MAGIC | TEXT_META_KIND_TEXT_GRADIENT;
    row[1] = (if repeating { 1 } else { 0 }) | (if radial { 2 } else { 0 });
    row[2] = f32w(angle);
    row[3] = f32w(f32::NAN);
    row[4] = f32w(f32::NAN);
    row[5] = f32w(f32::NAN);
    row[6] = f32w(f32::NAN);
    row[7] = f32w(f32::NAN);
    for i in 0..4 {
        row[8 + i] = f32w(frame[i]);
    }
    row[12] = stops.len() as u32;
    for (i, (offset, color)) in stops.iter().enumerate() {
        let base = TEXT_GRADIENT_STOP_START + i * TEXT_GRADIENT_STOP_WORDS;
        row[base] = f32w(*offset);
        for k in 0..4 {
            row[base + 1 + k] = f32w(color[k]);
        }
    }
    row
}

fn paint_row(selection_ref: u32, gradient_ref: u32) -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    row[0] = TEXT_META_MAGIC | TEXT_META_KIND_TEXT_PAINT;
    let mut flags = 0u32;
    if selection_ref != 0 {
        flags |= 1;
    }
    if gradient_ref != 0 {
        flags |= 2;
    }
    row[1] = flags;
    row[2] = selection_ref;
    row[3] = gradient_ref;
    row
}

fn shadow_layer(x: f32, y: f32, blur: f32, color: [f32; 4]) -> ShadowLayer {
    ShadowLayer {
        offset_x: x,
        offset_y: y,
        blur,
        spread: 0.0,
        color,
        inset: false,
    }
}

fn shadow_row(target: u32, layers: Vec<ShadowLayer>) -> ShadowsRow {
    ShadowsRow {
        target,
        box_layers: 0,
        text_layers: 0,
        layers,
    }
}

fn empty_tables() -> SideTables {
    SideTables::default()
}

fn doc_with(tables: SideTables) -> Ust1Document {
    Ust1Document {
        style_count: 0,
        strings: Vec::new(),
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

fn set_text(handle: u32, runs: &[u32], glyphs: &[u32]) {
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_text(
                handle,
                runs.as_ptr(),
                runs.len() as u32,
                glyphs.as_ptr(),
                glyphs.len() as u32,
            )
        },
        STATUS_OK
    );
}

fn set_side_doc(handle: u32, document: &Ust1Document) -> u32 {
    let words = stream(document);
    unsafe { wasm_abi::air_render_set_side_tables(handle, words.as_ptr(), words.len() as u32) }
}

fn read_f32(ptr: *const f32, count: usize) -> Vec<f32> {
    if count == 0 {
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(ptr, count) }.to_vec()
}

fn instances(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_instance_count(handle) as usize;
    read_f32(
        wasm_abi::air_render_instances_ptr(handle),
        count * INSTANCE_STRIDE_FLOATS,
    )
}

fn inst(instances: &[f32], index: usize) -> &[f32] {
    &instances[index * INSTANCE_STRIDE_FLOATS..(index + 1) * INSTANCE_STRIDE_FLOATS]
}

fn ranges(handle: u32) -> Vec<u32> {
    let count = wasm_abi::air_render_item_instance_range_count(handle) as usize;
    let ptr = wasm_abi::air_render_item_instance_range_ptr(handle);
    if count == 0 {
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(ptr, count * s2i::ITEM_INSTANCE_RANGE_STRIDE_U32) }
        .to_vec()
}

fn range_rows(handle: u32) -> Vec<(u32, u32)> {
    let flat = ranges(handle);
    flat.chunks_exact(2).map(|c| (c[0], c[1])).collect()
}

fn grad_table(handle: u32) -> Vec<f32> {
    let len = wasm_abi::air_render_grad_table_len(handle) as usize;
    read_f32(wasm_abi::air_render_grad_table_ptr(handle), len)
}

fn assert_range_invariants(handle: u32) {
    let item_count = wasm_abi::air_render_item_count(handle) as usize;
    let rows = range_rows(handle);
    assert_eq!(rows.len(), item_count, "one range row per item row");
    let mut expected_start = 0u32;
    let mut total = 0u32;
    for (i, (start, count)) in rows.iter().enumerate() {
        assert!(*count >= 1, "row {i}: count >= 1");
        assert_eq!(*start, expected_start, "row {i}: contiguous start");
        expected_start += *count;
        total += *count;
    }
    assert_eq!(total, wasm_abi::air_render_instance_count(handle));
}

fn single_element(style: Vec<u32>, rect: [f32; 4]) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    let nodes = node(-1, 0, 0, 41, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some(rect)).to_vec();
    (nodes, Vec::new(), style)
}

fn build(handle: u32) -> u32 {
    wasm_abi::air_render_build(handle)
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_stride_probes() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(wasm_abi::air_render_item_instance_range_stride_u32(), 2);
    assert_eq!(s2i::ITEM_INSTANCE_RANGE_STRIDE_U32, 2);
    assert_eq!(
        kernel::core_embed::EXPORT_FUNCTION_COUNT,
        kernel::core_embed::EXPORT_FUNCTION_NAMES.len()
    );
    assert_eq!(
        kernel::core_embed::WASM_EXPORT_COUNT,
        kernel::core_embed::EXPORT_FUNCTION_COUNT + 3
    );
    #[cfg(not(feature = "abi-v8"))]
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
    assert_eq!(kernel::core_embed::V1_EXPORT_FUNCTION_NAMES.len(), 43);
    for added in [
        "air_render_item_instance_range_count",
        "air_render_item_instance_range_ptr",
        "air_render_item_instance_range_stride_u32",
    ] {
        assert!(
            kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
            "missing abi-v7 export {added}"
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
    assert_eq!(
        wasm_abi::air_render_item_instance_range_count(0),
        0
    );
    assert_eq!(wasm_abi::air_render_item_instance_range_count(999), 0);
    assert!(wasm_abi::air_render_item_instance_range_ptr(0).is_null());
    assert_eq!(
        wasm_abi::air_render_item_instance_range_stride_u32(),
        s2i::ITEM_INSTANCE_RANGE_STRIDE_U32 as u32
    );
    let _ = STATUS_INVALID_HANDLE;
}

// ---------------------------------------------------------------------------
// 2. Identity scene: ranges [i, 1], instance_count == item_count
// ---------------------------------------------------------------------------

#[test]
fn identity_scene_ranges_and_instance_parity() {
    let handle = new_session();
    // Root element with background + border (single BOX item), text child glyph.
    let mut root_style = with_border_widths(
        with_bg(style_row(), [0.1, 0.2, 0.3, 1.0]),
        [2.0, 2.0, 2.0, 2.0],
        1,
        [1.0, 1.0, 1.0, 1.0],
    );
    root_style = with_radius(root_style, 4.0);
    let text_style = with_color(style_row(), [0.5, 0.25, 0.125, 1.0]);
    let styles = [root_style, text_style].concat();
    let nodes = [
        node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 120.0, 80.0])),
        node(0, 0, 0, 2, 1, 0, NODE_KIND_TEXT, 0, Some([10.0, 10.0, 20.0, 20.0])),
    ]
    .concat();
    let children = [1u32];
    set_basic(handle, &nodes, &children, &styles);
    let run = run_row([10.0, 10.0, 20.0, 20.0], 0, 1, u32::MAX, [0, 0, 0]);
    let glyph = glyph_row(
        [10.0, 10.0, 10.0, 20.0],
        [0.0, 0.0, 0.5, 1.0],
        None,
        3.0,
        None,
    );
    set_text(handle, &run, &glyph);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    assert_eq!(wasm_abi::air_render_instance_count(handle), 2);
    assert_eq!(
        wasm_abi::air_render_item_instance_range_count(handle),
        2
    );
    assert_eq!(range_rows(handle), vec![(0, 1), (1, 1)]);
    assert_range_invariants(handle);
    let insts = instances(handle);
    // Item 0: BOX background+border, rect = screen rect.
    let box_i = inst(&insts, 0);
    assert_eq!(&box_i[0..4], &[0.0, 0.0, 120.0, 80.0]);
    assert_eq!(box_i[20], KIND_BOX as f32);
    assert_eq!(box_i[23], 0.0);
    assert_eq!(&box_i[16..20], &[0.1, 0.2, 0.3, 1.0]);
    assert_eq!(box_i[24], 2.0, "aExtra[0] = border width");
    assert_eq!(&box_i[12..16], &[4.0, 4.0, 4.0, 4.0]);
    // Item 1: GLYPH, no stroke flag, color from style, uv passthrough.
    let glyph_i = inst(&insts, 1);
    assert_eq!(&glyph_i[0..4], &[10.0, 10.0, 10.0, 20.0]);
    assert_eq!(glyph_i[20], KIND_GLYPH as f32);
    assert_eq!(glyph_i[23], 0.0, "no stroke/gradient flag");
    assert_eq!(&glyph_i[16..20], &[0.5, 0.25, 0.125, 1.0]);
    assert_eq!(&glyph_i[36..40], &[0.0, 0.0, 0.5, 1.0]);
    // Item rows / draw map are unchanged by the expansion path.
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 2);
    let draw_ptr = wasm_abi::air_render_draw_items_ptr(handle);
    let draw = unsafe { std::slice::from_raw_parts(draw_ptr, 2) }.to_vec();
    assert_eq!(draw, vec![0u32, 1u32]);
    let items = read_f32(
        wasm_abi::air_render_items_ptr(handle),
        wasm_abi::air_render_item_count(handle) as usize * ITEM_STRIDE_FLOATS,
    );
    for i in 0..2 {
        let row = &items[i * ITEM_STRIDE_FLOATS..(i + 1) * ITEM_STRIDE_FLOATS];
        assert_eq!(row[ITEM_OFF_TEXT_META2], 0.0, "item word 71 stays reserved zero");
        assert_eq!(row[ITEM_OFF_TEXT_META] as u32, 0);
    }
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 3. Halo expansion: 24-tap splat, layer reversal, fill last, hollow+stroke
// ---------------------------------------------------------------------------

#[test]
fn halo_expansion_taps_ranges_and_hollow_stroke() {
    // Root element with target-2 text shadow (blur 0 + blur 2 layers) and a
    // shared-style text child glyph. blur 0 -> 1 tap; blur 2 -> 24 taps;
    // layers emitted in reverse authored order; fill last.
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        2,
        vec![
            shadow_layer(1.0, 2.0, 0.0, [0.0, 0.0, 0.0, 1.0]),
            shadow_layer(0.5, -0.5, 2.0, [1.0, 0.5, 0.0, 0.75]),
        ],
    ));
    let doc = doc_with(tables);
    let nodes = [
        node(-1, 0, 1, 10, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 140.0, 80.0])),
        node(0, 0, 0, 11, 0, 0, NODE_KIND_TEXT, 0, Some([5.0, 5.0, 20.0, 20.0])),
    ]
    .concat();
    let children = [1u32];
    let styles = with_side_word(style_row(), 109, 1);
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    let run = run_row([5.0, 5.0, 20.0, 20.0], 0, 1, u32::MAX, [0, 0, 0]);
    let glyph = glyph_row(
        [5.0, 5.0, 10.0, 20.0],
        [0.0, 0.0, 1.0, 1.0],
        Some([0.2, 0.4, 0.6, 1.0]),
        3.0,
        None,
    );
    set_text(handle, &run, &glyph);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1, "root has no box paint");
    assert_eq!(range_rows(handle), vec![(0, 26)], "25 halo taps + fill");
    assert_eq!(wasm_abi::air_render_instance_count(handle), 26);
    assert_range_invariants(handle);
    let insts = instances(handle);
    // First tap: last authored layer (blur 2, offset 0.5/-0.5) reversed first.
    // tap 0 kernel: ring radius 2.0 phase 15deg -> ux=2*cos15, uy=2*sin15,
    // sigma = 2*0.5 = 1 -> dx = ux, dy = uy; rect = [5+0.5+dx, 5-0.5+dy, 10, 20].
    let first = inst(&insts, 0);
    let exp_dx = 5.0 + 0.5 + 2.0 * (15.0f64.to_radians()).cos();
    let exp_dy = 5.0 - 0.5 + 2.0 * (15.0f64.to_radians()).sin();
    assert!((first[0] as f64 - exp_dx).abs() < 1e-4, "tap0 dx {}", first[0]);
    assert!((first[1] as f64 - exp_dy).abs() < 1e-4, "tap0 dy {}", first[1]);
    assert_eq!(&first[2..4], &[10.0, 20.0]);
    assert_eq!(first[20], KIND_GLYPH as f32);
    assert_eq!(first[23], 0.0, "halo copy has no stroke/gradient flags");
    assert_eq!(&first[24..28], &[0.0, 0.0, 0.0, 0.0], "aExtra zeroed");
    assert_eq!(&first[28..32], &[0.0, 0.0, 0.0, 0.0], "aBorderColor zeroed");
    assert_eq!(first[16], 1.0);
    assert_eq!(first[17], 0.5);
    assert_eq!(first[18], 0.0);
    assert!(first[19] > 0.0 && first[19] < 0.75);
    // The 24 blur-2 taps occupy instances 1..=24; then the blur-0 sharp layer
    // at offset (1, 2): one copy at [6, 7, 10, 20] with alpha = 0.75? No:
    // layer alpha 1.0 * fill alpha 1.0 = 1.0.
    let sharp = inst(&insts, 24);
    assert_eq!(&sharp[0..4], &[6.0, 7.0, 10.0, 20.0]);
    assert_eq!(&sharp[16..20], &[0.0, 0.0, 0.0, 1.0]);
    // Fill last: item color, no flags.
    let fill = inst(&insts, 25);
    assert_eq!(&fill[0..4], &[5.0, 5.0, 10.0, 20.0]);
    assert_eq!(&fill[16..20], &[0.2, 0.4, 0.6, 1.0]);
    assert_eq!(fill[23], 0.0);
    wasm_abi::air_render_session_free(handle);

    // Hollow fill (alpha 0) + paintable stroke keeps full layer alpha (M923):
    // haloFactor = 1.0, so the sharp layer alpha stays 1.0 (not 0).
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        2,
        vec![shadow_layer(1.0, 2.0, 0.0, [0.0, 0.0, 0.0, 1.0])],
    ));
    let doc = doc_with(tables);
    let nodes = [
        node(-1, 0, 1, 12, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 140.0, 80.0])),
        node(0, 0, 0, 13, 0, 0, NODE_KIND_TEXT, 0, Some([5.0, 5.0, 20.0, 20.0])),
    ]
    .concat();
    let children = [1u32];
    let handle = new_session();
    set_basic(handle, &nodes, &children, &with_side_word(style_row(), 109, 1));
    let run = run_row([5.0, 5.0, 20.0, 20.0], 0, 1, u32::MAX, [0, 0, 0]);
    let glyph = glyph_row(
        [5.0, 5.0, 10.0, 20.0],
        [0.0, 0.0, 1.0, 1.0],
        Some([1.0, 1.0, 1.0, 0.0]),
        3.0,
        Some((2.0, [1.0, 0.0, 0.0, 1.0])),
    );
    set_text(handle, &run, &glyph);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(range_rows(handle), vec![(0, 2)], "1 halo copy + fill");
    let insts = instances(handle);
    let halo = inst(&insts, 0);
    assert_eq!(&halo[0..4], &[6.0, 7.0, 10.0, 20.0]);
    assert_eq!(halo[19], 1.0, "hollow fill+stroke keeps full layer alpha");
    assert_eq!(halo[23], 0.0, "halo copy carries no stroke flag");
    let fill = inst(&insts, 1);
    assert_eq!(fill[23] as u32 & INSTANCE_FLAG_GLYPH_STROKE, INSTANCE_FLAG_GLYPH_STROKE);
    assert_eq!(&fill[16..20], &[1.0, 1.0, 1.0, 0.0]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn halo_transparent_layers_drop_and_blur_clamps_to_256() {
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        2,
        vec![
            shadow_layer(4.0, 4.0, 4.0, [1.0, 0.0, 0.0, 0.0]), // transparent: dropped
            shadow_layer(1.0, 1.0, 300.0, [0.0, 0.0, 1.0, 1.0]), // blur clamps 256
            shadow_layer(0.0, 0.0, 0.4, [0.0, 1.0, 0.0, 1.0]),   // sub-0.5 -> 1 sharp tap
        ],
    ));
    let doc = doc_with(tables);
    let nodes = [
        node(-1, 0, 1, 20, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 60.0])),
        node(0, 0, 0, 21, 0, 0, NODE_KIND_TEXT, 0, Some([5.0, 5.0, 20.0, 20.0])),
    ]
    .concat();
    let children = [1u32];
    let handle = new_session();
    let style = with_color(with_side_word(style_row(), 109, 1), [0.2, 0.4, 0.6, 1.0]);
    set_basic(handle, &nodes, &children, &style);
    let run = run_row([5.0, 5.0, 20.0, 20.0], 0, 1, u32::MAX, [0, 0, 0]);
    let glyph = glyph_row([5.0, 5.0, 10.0, 20.0], [0.0, 0.0, 1.0, 1.0], None, 3.0, None);
    set_text(handle, &run, &glyph);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(build(handle), STATUS_OK);
    // 2 surviving layers: blur 300 -> 24 taps, blur 0.4 -> 1 sharp tap, + fill.
    assert_eq!(range_rows(handle), vec![(0, 26)]);
    let insts = instances(handle);
    // Layers emit in reverse authored order: the blur-0.4 sharp copy (1 tap)
    // first at offset (0, 0), then the 24 blur-300 taps (sigma = 128).
    let sharp = inst(&insts, 0);
    assert_eq!(&sharp[0..4], &[5.0, 5.0, 10.0, 20.0]);
    assert_eq!(&sharp[16..20], &[0.0, 1.0, 0.0, 1.0]);
    let first = inst(&insts, 1);
    let expected_dx = 2.0 * (15.0f64.to_radians()).cos() * 128.0;
    assert!((first[0] as f64 - (5.0 + 1.0 + expected_dx)).abs() < 1e-3);
    let fill = inst(&insts, 25);
    assert_eq!(&fill[16..20], &[0.2, 0.4, 0.6, 1.0]);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 4. Glyph stroke split
// ---------------------------------------------------------------------------

#[test]
fn stroke_split_ranges_and_hollow_copy() {
    let handle = new_session();
    let nodes = [
        node(-1, 0, 1, 30, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 80.0])),
        node(0, 0, 0, 31, 1, 0, NODE_KIND_TEXT, 0, Some([5.0, 5.0, 100.0, 20.0])),
    ]
    .concat();
    let children = [1u32];
    let styles = [
        with_bg(style_row(), [0.05, 0.05, 0.05, 1.0]),
        with_color(style_row(), [0.2, 0.3, 0.4, 1.0]),
    ]
    .concat();
    set_basic(handle, &nodes, &children, &styles);
    let run = run_row([5.0, 5.0, 100.0, 20.0], 0, 4, u32::MAX, [0, 0, 0]);
    let glyphs = [
        // 0: visible fill + stroke -> [hollow, fill]
        glyph_row([5.0, 5.0, 20.0, 20.0], [0.0, 0.0, 0.25, 1.0], None, 3.0, Some((2.0, [1.0, 0.0, 0.0, 1.0]))),
        // 1: partial fill + stroke -> splits
        glyph_row([25.0, 5.0, 20.0, 20.0], [0.25, 0.0, 0.5, 1.0], Some([0.0, 1.0, 0.0, 0.5]), 3.0, Some((1.5, [0.0, 0.0, 1.0, 1.0]))),
        // 2: hollow fill + stroke -> single stroked instance
        glyph_row([45.0, 5.0, 20.0, 20.0], [0.5, 0.0, 0.75, 1.0], Some([1.0, 1.0, 1.0, 0.0]), 3.0, Some((3.0, [1.0, 0.0, 1.0, 1.0]))),
        // 3: plain glyph -> identity
        glyph_row([65.0, 5.0, 20.0, 20.0], [0.75, 0.0, 1.0, 1.0], None, 3.0, None),
    ]
    .concat();
    set_text(handle, &run, &glyphs);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 5, "box + 4 glyph items");
    let rows = range_rows(handle);
    assert_eq!(rows, vec![(0, 1), (1, 2), (3, 2), (5, 1), (6, 1)]);
    assert_eq!(wasm_abi::air_render_instance_count(handle), 7);
    assert_range_invariants(handle);
    let insts = instances(handle);
    // Glyph 0 hollow copy: color [0,0,0,0], stroke flag, aExtra [2,1,0,0], aBorderColor stroke.
    let hollow = inst(&insts, 1);
    assert_eq!(&hollow[16..20], &[0.0, 0.0, 0.0, 0.0]);
    assert_eq!(hollow[23] as u32 & INSTANCE_FLAG_GLYPH_STROKE, INSTANCE_FLAG_GLYPH_STROKE);
    assert_eq!(&hollow[24..28], &[2.0, 1.0, 0.0, 0.0], "sdfRadius 1.0 (createInstanceFields)");
    assert_eq!(&hollow[28..32], &[1.0, 0.0, 0.0, 1.0]);
    // Glyph 0 fill: visible color, stroke kept on fill.
    let fill = inst(&insts, 2);
    assert_eq!(&fill[16..20], &[0.2, 0.3, 0.4, 1.0]);
    assert_eq!(fill[23] as u32 & INSTANCE_FLAG_GLYPH_STROKE, INSTANCE_FLAG_GLYPH_STROKE);
    assert_eq!(&fill[24..28], &[2.0, 1.0, 0.0, 0.0]);
    // Glyph 1 partial fill splits: hollow + fill (0.5 alpha).
    let partial_fill = inst(&insts, 4);
    assert_eq!(&partial_fill[16..20], &[0.0, 1.0, 0.0, 0.5]);
    // Glyph 2 hollow fill + stroke: single instance with stroke, alpha 0 color.
    let single = inst(&insts, 5);
    assert_eq!(&single[16..20], &[1.0, 1.0, 1.0, 0.0]);
    assert_eq!(single[23] as u32 & INSTANCE_FLAG_GLYPH_STROKE, INSTANCE_FLAG_GLYPH_STROKE);
    // Glyph 3 plain: identity, no flags.
    let plain = inst(&insts, 6);
    assert_eq!(plain[23], 0.0);
    wasm_abi::air_render_session_free(handle);

    // Width clamp: a 2048px stroke clamps aExtra[0] to 1024.
    let handle = new_session();
    let nodes = node(-1, 0, 0, 32, 0, 0, NODE_KIND_TEXT, 0, Some([5.0, 5.0, 20.0, 20.0])).to_vec();
    set_basic(handle, &nodes, &[], &with_color(style_row(), [0.2, 0.3, 0.4, 1.0]));
    let run = run_row([5.0, 5.0, 20.0, 20.0], 0, 1, u32::MAX, [0, 0, 0]);
    let glyph = glyph_row([5.0, 5.0, 20.0, 20.0], [0.0, 0.0, 1.0, 1.0], None, 3.0, Some((2048.0, [1.0, 0.0, 0.0, 1.0])));
    set_text(handle, &run, &glyph);
    assert_eq!(build(handle), STATUS_OK);
    let insts = instances(handle);
    assert_eq!(insts[24], 1024.0, "stroke width clamp 1024");
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 5. Per-side solid border strips
// ---------------------------------------------------------------------------

#[test]
fn per_side_border_strips_expand_fill_plus_edges() {
    let handle = new_session();
    // Box 100x60 at [10, 10], border widths top 2, right 1, bottom 0, left 3.
    let style = with_radius(
        with_border_widths(
            with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]),
            [2.0, 1.0, 0.0, 3.0],
            1,
            [0.9, 0.2, 0.1, 1.0],
        ),
        5.0,
    );
    let (nodes, children, styles) = single_element(style, [10.0, 10.0, 100.0, 60.0]);
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = range_rows(handle);
    assert_eq!(rows, vec![(0, 4)], "fill + top + left + right (bottom zero)");
    assert_eq!(wasm_abi::air_render_instance_count(handle), 4);
    assert_range_invariants(handle);
    let insts = instances(handle);
    // Fill: border cleared, aExtra zero, fill color kept.
    let fill = inst(&insts, 0);
    assert_eq!(&fill[0..4], &[10.0, 10.0, 100.0, 60.0]);
    assert_eq!(&fill[16..20], &[0.1, 0.1, 0.1, 1.0]);
    assert_eq!(&fill[24..28], &[0.0, 0.0, 0.0, 0.0]);
    assert_eq!(&fill[12..16], &[5.0, 5.0, 5.0, 5.0]);
    // Top strip: full width, height 2, radius [5,5,0,0], border color, aExtra 0.
    let top = inst(&insts, 1);
    assert_eq!(&top[0..4], &[10.0, 10.0, 100.0, 2.0]);
    assert_eq!(&top[12..16], &[5.0, 5.0, 0.0, 0.0]);
    assert_eq!(&top[16..20], &[0.9, 0.2, 0.1, 1.0]);
    assert_eq!(&top[24..28], &[0.0, 0.0, 0.0, 0.0]);
    assert_eq!(top[20], KIND_BOX as f32);
    // Left strip: x=10, y=12, w=3, h=58, square radii.
    let left = inst(&insts, 2);
    assert_eq!(&left[0..4], &[10.0, 12.0, 3.0, 58.0]);
    assert_eq!(&left[12..16], &[0.0, 0.0, 0.0, 0.0]);
    // Right strip: x=10+100-1=109, y=12, w=1, h=58.
    let right = inst(&insts, 3);
    assert_eq!(&right[0..4], &[109.0, 12.0, 1.0, 58.0]);
    wasm_abi::air_render_session_free(handle);

    // Oversized widths clamp to disjoint bands: top 80 > h 60 -> top band 60,
    // bottom band 0, sideH 0 -> only fill + top strip.
    let handle = new_session();
    let style = with_border_widths(
        with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]),
        [80.0, 10.0, 5.0, 10.0],
        1,
        [0.9, 0.2, 0.1, 1.0],
    );
    let (nodes, children, styles) = single_element(style, [10.0, 10.0, 100.0, 60.0]);
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(range_rows(handle), vec![(0, 2)], "fill + clamped top band");
    let insts = instances(handle);
    assert_eq!(&insts[INSTANCE_STRIDE_FLOATS..INSTANCE_STRIDE_FLOATS + 4], &[10.0, 10.0, 100.0, 60.0]);
    wasm_abi::air_render_session_free(handle);

    // Uniform widths and dashed borders stay identity (no expansion).
    let handle = new_session();
    let style = with_border_widths(
        with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]),
        [2.0, 2.0, 2.0, 2.0],
        1,
        [0.9, 0.2, 0.1, 1.0],
    );
    let (nodes, children, styles) = single_element(style, [10.0, 10.0, 100.0, 60.0]);
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(range_rows(handle), vec![(0, 1)]);
    wasm_abi::air_render_session_free(handle);

    let handle = new_session();
    let style = with_border_widths(
        with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]),
        [2.0, 1.0, 0.0, 3.0],
        2, // dashed
        [0.9, 0.2, 0.1, 1.0],
    );
    let (nodes, children, styles) = single_element(style, [10.0, 10.0, 100.0, 60.0]);
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(range_rows(handle), vec![(0, 1)], "dashed never expands");
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn per_side_strips_follow_box_transform_and_origin() {
    // Transform rotate(90deg) about center [50, 50] on a 100x60 box at [10, 10].
    // Matrix m = [cos90, sin90, -sin90, cos90, tx, ty] = [0, 1, -1, 0, ...];
    // the layout-baked pure-translation shift moves the box to [50, 20] so the
    // rotated rect stays in place. stripPos = boxPos + M * (dx, dy).
    let mut row = with_border_widths(
        with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]),
        [4.0, 0.0, 0.0, 0.0],
        1,
        [0.9, 0.2, 0.1, 1.0],
    );
    row[110] = 1; // transform ref (UST1 transforms row 1)
    let doc = {
        let mut tables = empty_tables();
        tables.transforms.push(audit_ust1::TransformRow {
            matrix: [0.0, 1.0, -1.0, 0.0, 0.0, 0.0],
            origin_x: len(2, 50.0),
            origin_y: len(2, 50.0),
            ..Default::default()
        });
        doc_with(tables)
    };
    let (nodes, children, styles) = single_element(row.clone(), [10.0, 10.0, 100.0, 60.0]);
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(range_rows(handle), vec![(0, 2)], "fill + top strip");
    let insts = instances(handle);
    let fill = inst(&insts, 0);
    let top = inst(&insts, 1);
    // Strip local band offset d = (0, 0) for the top strip (dx=0, dy=0), so
    // stripPos.xy == boxPos.xy and aMatLoc1 == box matrix [0, 1, -1, 0].
    assert_eq!(fill[4..8], top[4..8], "strip shares box aMatLoc1");
    assert_eq!(fill[8..12], top[8..12], "strip shares box aMatLoc2");
    assert_eq!(&top[2..4], &[100.0, 4.0]);
    let _ = row;
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 6. Glyph text-gradient fill + gradient-table append
// ---------------------------------------------------------------------------

#[test]
fn glyph_text_gradient_fill_packs_slots_and_appends_stops() {
    // Root box with a legacy background gradient (plan grad table 2 stops) +
    // text child with a linear text-gradient (2 stops) -> plan stops seeded
    // [0..2), glyph stops appended at stopBase 2.
    let mut tables = empty_tables();
    tables.gradients.push(GradientRow {
        kind: 1,
        angle: len(1, 180.0),
        center_x: Length::unset(),
        center_y: Length::unset(),
        end_x: Length::unset(),
        end_y: Length::unset(),
        shape: 0,
        size_kind: 0,
        size_x: Length::unset(),
        size_y: Length::unset(),
        stops: vec![
            GradientStop { offset: len(2, 0.0), color: [0.0, 0.0, 1.0, 1.0] },
            GradientStop { offset: len(2, 100.0), color: [0.0, 1.0, 0.0, 1.0] },
        ],
    });
    let doc = doc_with(tables);
    let root_style = with_side_word(with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]), 108, 1);
    let text_style = with_color(style_row(), [0.2, 0.2, 0.2, 1.0]);
    let grad_row = text_gradient_row(
        false,
        false,
        90.0,
        [0.0, 0.0, 100.0, 20.0],
        &[(0.0, [1.0, 0.0, 0.0, 1.0]), (1.0, [0.0, 0.0, 1.0, 1.0])],
    );
    let paint = paint_row(0, 3);
    let styles = [root_style, text_style, grad_row, paint].concat();
    let nodes = [
        node(-1, 0, 1, 40, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])),
        node(0, 0, 0, 41, 1, 0, NODE_KIND_TEXT, 4 << 8, Some([10.0, 0.0, 10.0, 20.0])),
    ]
    .concat();
    let children = [1u32];
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    let run = run_row([10.0, 0.0, 10.0, 20.0], 0, 1, u32::MAX, [0, 0, 0]);
    let glyph = glyph_row([10.0, 0.0, 10.0, 20.0], [0.0, 0.0, 1.0, 1.0], None, 3.0, None);
    set_text(handle, &run, &glyph);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    assert_eq!(range_rows(handle), vec![(0, 1), (1, 1)]);
    let insts = instances(handle);
    let glyph_i = inst(&insts, 1);
    let flags = glyph_i[23] as u32;
    assert_eq!(flags & INSTANCE_FLAG_GLYPH_GRADIENT_FILL, INSTANCE_FLAG_GLYPH_GRADIENT_FILL);
    assert_eq!(flags & INSTANCE_FLAG_GRADIENT_REPEAT, 0);
    // Linear geometry frame = glyph rect [10, 0, 10, 20]:
    // cx = 15, cy = 10, angle = 90, len = |10 sin90| + |20 cos90| = 10.
    assert_eq!(&glyph_i[16..20], &[15.0, 10.0, 90.0, 10.0]);
    // aRadius = [stopBase, stopCount, mode 0, 0]; appended after 2 plan stops.
    assert_eq!(&glyph_i[12..16], &[2.0, 2.0, 0.0, 0.0]);
    assert_eq!(&glyph_i[40..44], &[0.0, 0.0, 0.0, 0.0], "aRadiusY zeroed");
    // Gradient table: 2 plan stops + 2 appended glyph stops = 4 stops.
    assert_eq!(wasm_abi::air_render_grad_table_stop_count(handle), 4);
    assert_eq!(wasm_abi::air_render_grad_table_used_texels(handle), 8);
    let table = grad_table(handle);
    assert_eq!(&table[0..8], &[0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
    assert_eq!(&table[8..16], &[0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0]);
    assert_eq!(&table[16..24], &[1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
    assert_eq!(&table[24..32], &[0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0]);
    wasm_abi::air_render_session_free(handle);

    // Duplicate of a plan stop appends at the tail (no aliasing into prefix).
    let mut tables = empty_tables();
    tables.gradients.push(GradientRow {
        kind: 1,
        angle: len(1, 180.0),
        center_x: Length::unset(),
        center_y: Length::unset(),
        end_x: Length::unset(),
        end_y: Length::unset(),
        shape: 0,
        size_kind: 0,
        size_x: Length::unset(),
        size_y: Length::unset(),
        stops: vec![
            GradientStop { offset: len(2, 0.0), color: [1.0, 0.0, 0.0, 1.0] },
            GradientStop { offset: len(2, 100.0), color: [0.0, 0.0, 1.0, 1.0] },
        ],
    });
    let doc = doc_with(tables);
    let root_style = with_side_word(with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]), 108, 1);
    let text_style = with_color(style_row(), [0.2, 0.2, 0.2, 1.0]);
    let grad_row = text_gradient_row(
        false,
        false,
        90.0,
        [0.0, 0.0, 100.0, 20.0],
        &[(0.0, [1.0, 0.0, 0.0, 1.0]), (1.0, [0.0, 0.0, 1.0, 1.0])],
    );
    let paint = paint_row(0, 3);
    let styles = [root_style, text_style, grad_row, paint].concat();
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    set_text(handle, &run, &glyph);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(build(handle), STATUS_OK);
    let insts = instances(handle);
    assert_eq!(&inst(&insts, 1)[12..16], &[2.0, 2.0, 0.0, 0.0]);
    assert_eq!(wasm_abi::air_render_grad_table_stop_count(handle), 4);
    let table = grad_table(handle);
    assert_eq!(&table[16..24], &[1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
    assert_eq!(&table[24..32], &[0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0]);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn glyph_text_gradient_radial_repeating_and_stroke_compose() {
    for (radial, repeating, expect_mode, expect_flags) in [
        (true, false, 1.0f32, 0u32),
        (false, true, 0.0, INSTANCE_FLAG_GRADIENT_REPEAT),
        (true, true, 1.0, INSTANCE_FLAG_GRADIENT_REPEAT),
    ] {
        let text_style = with_color(style_row(), [0.2, 0.2, 0.2, 1.0]);
        let grad_row = text_gradient_row(
            radial,
            repeating,
            45.0,
            [0.0, 0.0, 100.0, 20.0],
            &[(0.0, [1.0, 0.0, 0.0, 1.0]), (0.5, [0.0, 1.0, 0.0, 1.0])],
        );
        let paint = paint_row(0, 2);
        let styles = [text_style, grad_row, paint].concat();
        let nodes = node(-1, 0, 0, 42, 0, 0, NODE_KIND_TEXT, 3 << 8, Some([10.0, 0.0, 10.0, 20.0])).to_vec();
        let handle = new_session();
        set_basic(handle, &nodes, &[], &styles);
        let run = run_row([10.0, 0.0, 10.0, 20.0], 0, 1, u32::MAX, [0, 0, 0]);
        let glyph = glyph_row(
            [10.0, 0.0, 10.0, 20.0],
            [0.0, 0.0, 1.0, 1.0],
            None,
            3.0,
            Some((1.5, [0.5, 0.5, 0.5, 1.0])),
        );
        set_text(handle, &run, &glyph);
        assert_eq!(build(handle), STATUS_OK);
        assert_eq!(range_rows(handle), vec![(0, 2)], "hollow stroke copy + gradient fill");
        let insts = instances(handle);
        let hollow = inst(&insts, 0);
        assert_eq!(
            hollow[23] as u32 & INSTANCE_FLAG_GLYPH_GRADIENT_FILL,
            0,
            "hollow copy clears gradient bits"
        );
        assert_eq!(
            hollow[23] as u32 & INSTANCE_FLAG_GLYPH_STROKE,
            INSTANCE_FLAG_GLYPH_STROKE
        );
        let fill = inst(&insts, 1);
        let flags = fill[23] as u32;
        assert_eq!(flags & INSTANCE_FLAG_GLYPH_GRADIENT_FILL, INSTANCE_FLAG_GLYPH_GRADIENT_FILL);
        assert_eq!(flags & INSTANCE_FLAG_GRADIENT_REPEAT, expect_flags);
        assert_eq!(flags & INSTANCE_FLAG_GLYPH_STROKE, INSTANCE_FLAG_GLYPH_STROKE);
        assert_eq!(fill[14], expect_mode, "aRadius[2] = geom.mode");
        assert_eq!(&fill[24..28], &[1.5, 1.0, 0.0, 0.0], "stroke aExtra survives gradient");
        assert_eq!(&fill[28..32], &[0.5, 0.5, 0.5, 1.0]);
        wasm_abi::air_render_session_free(handle);
    }
}

// ---------------------------------------------------------------------------
// 7. Range invariants on a mixed scene + fail-closed clearing
// ---------------------------------------------------------------------------

#[test]
fn mixed_scene_range_invariants_and_batches_over_expanded_stream() {
    // Scene: per-side border box (4 instances) + text glyph with halo (26) +
    // stroked glyph (2) + gradient glyph (1).
    let mut tables = empty_tables();
    tables.shadows.push(shadow_row(
        2,
        vec![shadow_layer(1.0, 2.0, 0.0, [0.0, 0.0, 0.0, 1.0])],
    ));
    let doc = doc_with(tables);
    let root_style = with_side_word(
        with_border_widths(
            with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]),
            [2.0, 1.0, 0.0, 3.0],
            1,
            [0.9, 0.2, 0.1, 1.0],
        ),
        109,
        1,
    );
    let text_style = with_color(style_row(), [0.2, 0.3, 0.4, 1.0]);
    let grad_row = text_gradient_row(
        false,
        false,
        90.0,
        [0.0, 0.0, 100.0, 20.0],
        &[(0.0, [1.0, 0.0, 0.0, 1.0]), (1.0, [0.0, 0.0, 1.0, 1.0])],
    );
    let paint = paint_row(0, 3);
    let styles = [root_style, text_style, grad_row, paint].concat();
    let nodes = [
        node(-1, 0, 1, 50, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0])),
        node(0, 0, 0, 51, 1, 0, NODE_KIND_TEXT, 4 << 8, Some([10.0, 10.0, 80.0, 20.0])),
    ]
    .concat();
    let children = [1u32];
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    let run = run_row([10.0, 10.0, 80.0, 20.0], 0, 3, u32::MAX, [0, 0, 0]);
    let glyphs = [
        // halo glyph (shadow inherited from parent style row)
        glyph_row([10.0, 10.0, 20.0, 20.0], [0.0, 0.0, 0.25, 1.0], None, 3.0, None),
        // stroked glyph
        glyph_row([30.0, 10.0, 20.0, 20.0], [0.25, 0.0, 0.5, 1.0], None, 3.0, Some((2.0, [1.0, 0.0, 0.0, 1.0]))),
        // gradient glyph
        glyph_row([50.0, 10.0, 20.0, 20.0], [0.5, 0.0, 0.75, 1.0], None, 3.0, None),
    ]
    .concat();
    set_text(handle, &run, &glyphs);
    assert_eq!(set_side_doc(handle, &doc), STATUS_OK);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 4, "box + 3 glyph items");
    // box: fill + top + left + right = 4; each glyph inherits the text shadow
    // from the parent style row: glyph0 = 1 halo + fill, glyph1 = 1 halo +
    // stroked fill, glyph2 = 1 halo + gradient fill -> 2 instances each.
    assert_eq!(range_rows(handle), vec![(0, 4), (4, 2), (6, 2), (8, 2)]);
    assert_eq!(wasm_abi::air_render_instance_count(handle), 10);
    assert_range_invariants(handle);
    // Batches are computed over the expanded stream.
    let batch_count = wasm_abi::air_render_batch_count(handle) as usize;
    assert!(batch_count >= 1);
    let batch_ptr = wasm_abi::air_render_batches_ptr(handle);
    let batch_words = unsafe { std::slice::from_raw_parts(batch_ptr, batch_count * kernel::BATCH_STRIDE_U32) };
    let mut covered = 0u32;
    for row in batch_words.chunks_exact(kernel::BATCH_STRIDE_U32) {
        assert_eq!(row[0], covered, "batches tile the expanded stream");
        covered += row[1];
    }
    assert_eq!(covered, 10);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn failed_build_clears_instance_ranges_and_instances() {
    let handle = new_session();
    // First a successful build populates ranges.
    let (nodes, children, styles) = single_element(with_bg(style_row(), [0.1, 0.1, 0.1, 1.0]), [0.0, 0.0, 40.0, 40.0]);
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_instance_range_count(handle), 1);
    assert_eq!(wasm_abi::air_render_instance_count(handle), 1);
    // Now stage a shadow ref against an empty shadows table -> feature 2.
    let nodes = node(-1, 0, 0, 60, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 40.0, 40.0])).to_vec();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 109, 1));
    assert_eq!(set_side_doc(handle, &doc_with(empty_tables())), STATUS_OK);
    assert_eq!(build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_item_instance_range_count(handle), 0);
    assert_eq!(wasm_abi::air_render_instance_count(handle), 0);
    assert_eq!(wasm_abi::air_render_item_count(handle), 0);
    assert_eq!(wasm_abi::air_render_batch_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

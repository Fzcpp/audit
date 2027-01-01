//! M335: render ABI v5 S2d — resource input table, StyleRecord v2 word 119
//! images row (object-fit / object-position), TEXTURE_QUAD emission for legacy
//! background images (role 13), IMG nodes (role 14), inline SVG nodes (role
//! 15) and backgroundLayers url layers, plus the image-item descriptor table.
//! Compiled only with `--features abi-v5`.
#![cfg(feature = "abi-v5")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::s2d::{
    self, PosToken, ResourceTable, ERR_IMAGES_ROW_INVALID,
    ERR_RESOURCE_DUPLICATE, ERR_RESOURCE_LIMIT, ERR_RESOURCE_ROW_INVALID,
    ERR_RESOURCE_STRING_REF, IMAGE_ITEM_FLAG_LAYER, IMAGE_ITEM_FLAG_OBJECT_FIT_GEOMETRY,
    IMAGE_ITEM_FLAG_PLACEHOLDER, IMAGE_ITEM_FLAG_SVG, IMAGE_ITEM_OFF_FLAGS,
    IMAGE_ITEM_OFF_ITEM_INDEX, IMAGE_ITEM_OFF_LAYER_COUNT, IMAGE_ITEM_OFF_LAYER_INDEX,
    IMAGE_ITEM_OFF_NODE_ID, IMAGE_ITEM_OFF_OBJECT_FIT, IMAGE_ITEM_OFF_PSEUDO,
    IMAGE_ITEM_OFF_RESOURCE_ID, IMAGE_ITEM_OFF_RESOURCE_ROW, IMAGE_ITEM_OFF_ROLE,
    IMAGE_ITEM_STRIDE_FLOATS, MAX_RESOURCES, QUAD_KIND_IMG, QUAD_KIND_STYLE, QUAD_KIND_SVG,
    RESOURCE_STRIDE_U32, ROLE_CODE_BACKGROUND_IMAGE, ROLE_CODE_IMAGE, ROLE_CODE_SVG,
};
use audit_render_plan_kernel::side_tables::{
    resolve_ust1_background_layers_v5, BackgroundLayerPlan as _BgAlias, RowResolveError,
};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, BATCH_STRIDE_U32, ITEM_OFF_CLIP_PRESENT, ITEM_OFF_CLIP_RECT,
    ITEM_OFF_KIND, ITEM_OFF_NODE_ID, ITEM_OFF_PSEUDO, ITEM_OFF_RECT, ITEM_OFF_ROLE,
    ITEM_OFF_TEX_PAGE, ITEM_OFF_TEXT_META, ITEM_OFF_TEXT_META2, ITEM_OFF_TEXTURE_REF,
    ITEM_OFF_TEXTURE_REF_PRESENT, ITEM_OFF_UV_RECT, ITEM_OFF_UV_RECT_PRESENT, ITEM_STRIDE_FLOATS,
    KIND_BOX, NODE_KIND_ELEMENT, NODE_KIND_PSEUDO, NODE_STRIDE_U32, PSEUDO_CODE_BEFORE,
    PSEUDO_FLAG_CODE_SHIFT, PSEUDO_FLAG_CONTENT, ROLE_CODE_BACKGROUND, ROLE_CODE_BORDER,
    STATUS_INVALID_ARGUMENT, STATUS_INVALID_HANDLE, STATUS_OK, STATUS_PROTOCOL_ERROR,
    STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
};
use audit_ust1::{
    encode as ust1_encode, Axis, BackgroundLayer, BackgroundLayersRow, GradientRow, ImagesRow,
    Length, SideTables, Ust1Document,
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

fn style_row() -> Vec<u32> {
    vec![0u32; STYLE_STRIDE_U32]
}

fn with_bg(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[89 + i] = f32w(rgba[i]);
    }
    row
}

fn with_border(mut row: Vec<u32>, widths: [f32; 4], color: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[35 + i * 2] = 1;
        row[36 + i * 2] = f32w(widths[i]);
    }
    row[86] = 1;
    for i in 0..4 {
        row[97 + i] = f32w(color[i]);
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

fn image_row(
    resource_id: u32,
    object_fit: u32,
    object_position_x: Axis,
    object_position_y: Axis,
) -> ImagesRow {
    ImagesRow {
        resource_id,
        intrinsic_width: 0.0,
        intrinsic_height: 0.0,
        object_fit,
        object_position_x,
        object_position_y,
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

fn linear_gradient_row(angle_deg: f32) -> GradientRow {
    let stop = |offset: f32, color: [f32; 4]| audit_ust1::GradientStop {
        offset: len(2, offset),
        color,
    };
    GradientRow {
        kind: 1,
        angle: len(1, angle_deg),
        center_x: unset_len(),
        center_y: unset_len(),
        end_x: unset_len(),
        end_y: unset_len(),
        shape: 0,
        size_kind: 0,
        size_x: unset_len(),
        size_y: unset_len(),
        stops: vec![
            stop(0.0, [1.0, 0.0, 0.0, 1.0]),
            stop(100.0, [0.0, 0.0, 1.0, 1.0]),
        ],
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

fn set_side(handle: u32, tables: SideTables, strings: &[&str]) -> u32 {
    set_side_doc(handle, &doc_with(tables, strings))
}

fn resource_row(
    resource_id: u32,
    node_id: i32,
    quad_kind: u32,
    texture_ref: u32,
    page: u32,
    uv: Option<[f32; 4]>,
    natural: Option<[f32; 2]>,
) -> [u32; RESOURCE_STRIDE_U32] {
    let mut row = [0u32; RESOURCE_STRIDE_U32];
    row[0] = resource_id;
    row[1] = node_id as u32;
    row[2] = quad_kind;
    row[3] = texture_ref;
    row[4] = page;
    if let Some(uv) = uv {
        row[11] = 1;
        for i in 0..4 {
            row[5 + i] = f32w(uv[i]);
        }
    }
    if let Some(natural) = natural {
        row[9] = f32w(natural[0]);
        row[10] = f32w(natural[1]);
    }
    row
}

fn set_resources(handle: u32, rows: &[u32]) -> u32 {
    assert_eq!(rows.len() % RESOURCE_STRIDE_U32, 0);
    unsafe {
        wasm_abi::air_render_set_resources(
            handle,
            rows.as_ptr(),
            (rows.len() / RESOURCE_STRIDE_U32) as u32,
        )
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

fn image_items(handle: u32) -> Vec<f32> {
    let count = wasm_abi::air_render_image_item_count(handle) as usize;
    read_f32(
        wasm_abi::air_render_image_item_ptr(handle),
        count * IMAGE_ITEM_STRIDE_FLOATS,
    )
}

fn image_row_at(table: &[f32], index: usize) -> &[f32] {
    &table[index * IMAGE_ITEM_STRIDE_FLOATS..(index + 1) * IMAGE_ITEM_STRIDE_FLOATS]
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

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_stride_probes() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(wasm_abi::air_render_resource_stride_u32() as usize, 16);
    assert_eq!(
        wasm_abi::air_render_image_item_stride_floats() as usize,
        IMAGE_ITEM_STRIDE_FLOATS
    );
    assert_eq!(
        kernel::core_embed::EXPORT_FUNCTION_COUNT,
        kernel::core_embed::EXPORT_FUNCTION_NAMES.len()
    );
    assert_eq!(
        kernel::core_embed::WASM_EXPORT_COUNT,
        kernel::core_embed::EXPORT_FUNCTION_COUNT + 3
    );
    #[cfg(not(feature = "abi-v6"))]
    {
        assert_eq!(kernel::core_embed::EXPORT_FUNCTION_COUNT, 73);
        assert_eq!(kernel::core_embed::WASM_EXPORT_COUNT, 76);
    }
    #[cfg(all(feature = "abi-v6", not(feature = "abi-v7")))]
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
        "air_render_set_resources",
        "air_render_resource_stride_u32",
        "air_render_image_item_count",
        "air_render_image_item_ptr",
        "air_render_image_item_stride_floats",
    ] {
        assert!(kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&name));
    }
    // The export name list stays sorted.
    let names = kernel::core_embed::EXPORT_FUNCTION_NAMES;
    let mut sorted = names.to_vec();
    sorted.sort_unstable();
    assert_eq!(names.to_vec(), sorted);
}

// ---------------------------------------------------------------------------
// 2. Resource staging validation
// ---------------------------------------------------------------------------

#[test]
fn set_resources_validation_fail_closed() {
    let handle = new_session();
    let valid = resource_row(1, -1, QUAD_KIND_STYLE, 4, 65536, Some([0.0, 0.0, 1.0, 1.0]), Some([10.0, 20.0]));
    assert_eq!(set_resources(handle, &valid), STATUS_OK);
    assert_eq!(protocol_error(handle), "");

    let expect_invalid = |handle: u32, rows: &[u32], code: &str| {
        assert_eq!(set_resources(handle, rows), STATUS_PROTOCOL_ERROR);
        assert_eq!(protocol_error(handle), code);
    };

    // Unknown flag bit -> resource-row-invalid
    let mut bad = valid;
    bad[11] = 2;
    expect_invalid(handle, &bad, ERR_RESOURCE_ROW_INVALID);
    // Reserved words 12..15 non-zero -> resource-row-invalid
    for word in 12..16 {
        let mut bad = valid;
        bad[word] = 1;
        expect_invalid(handle, &bad, ERR_RESOURCE_ROW_INVALID);
    }
    // quad_kind > 2 -> invalid
    let mut bad = valid;
    bad[2] = 3;
    expect_invalid(handle, &bad, ERR_RESOURCE_ROW_INVALID);
    // quad_kind 1/2 with node_id < 0 -> invalid
    for kind in [QUAD_KIND_IMG, QUAD_KIND_SVG] {
        let mut bad = valid;
        bad[2] = kind;
        bad[1] = (-1i32) as u32;
        expect_invalid(handle, &bad, ERR_RESOURCE_ROW_INVALID);
    }
    // quad_kind 0 with node_id >= 0 -> invalid
    let mut bad = valid;
    bad[1] = 7;
    expect_invalid(handle, &bad, ERR_RESOURCE_ROW_INVALID);
    // Non-finite uv / natural floats -> invalid
    let mut bad = valid;
    bad[5] = f32::NAN.to_bits();
    expect_invalid(handle, &bad, ERR_RESOURCE_ROW_INVALID);
    let mut bad = valid;
    bad[9] = f32::INFINITY.to_bits();
    expect_invalid(handle, &bad, ERR_RESOURCE_ROW_INVALID);
    // Duplicate non-zero resource_id -> resource-duplicate
    let mut second = resource_row(1, -1, QUAD_KIND_STYLE, 5, 0, None, None);
    second[0] = 1;
    let mut pair = valid.to_vec();
    pair.extend_from_slice(&second);
    expect_invalid(handle, &pair, ERR_RESOURCE_DUPLICATE);
    // Duplicate (node_id, quad_kind) binding -> resource-duplicate
    let a = resource_row(1, 9, QUAD_KIND_IMG, 1, 0, None, None);
    let b = resource_row(2, 9, QUAD_KIND_IMG, 2, 0, None, None);
    let mut pair = a.to_vec();
    pair.extend_from_slice(&b);
    expect_invalid(handle, &pair, ERR_RESOURCE_DUPLICATE);
    // Same node id with a different quad_kind is allowed.
    let c = resource_row(2, 9, QUAD_KIND_SVG, 2, 0, None, None);
    let mut pair = a.to_vec();
    pair.extend_from_slice(&c);
    assert_eq!(set_resources(handle, &pair), STATUS_OK);

    // Failed calls leave the previous rows untouched (the a+c pair still builds).
    // Pointer / handle / cap failures.
    assert_eq!(
        unsafe { wasm_abi::air_render_set_resources(handle, std::ptr::null(), 1) },
        STATUS_INVALID_ARGUMENT
    );
    assert_eq!(
        unsafe { wasm_abi::air_render_set_resources(0, valid.as_ptr(), 1) },
        STATUS_INVALID_HANDLE
    );
    assert_eq!(
        unsafe {
            wasm_abi::air_render_set_resources(handle, std::ptr::null(), (MAX_RESOURCES + 1) as u32)
        },
        STATUS_PROTOCOL_ERROR
    );
    assert_eq!(protocol_error(handle), ERR_RESOURCE_LIMIT);
    // Clearing with row_count 0 succeeds.
    assert_eq!(set_resources(handle, &[]), STATUS_OK);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn resource_string_ref_validated_at_build() {
    // resource_id != 0 with no staged UST1 side tables -> out-of-range.
    let handle = new_session();
    let nodes = node(-1, 0, 0, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 40.0, 40.0]));
    set_basic(handle, &nodes, &[], &style_row());
    let rows = resource_row(1, -1, QUAD_KIND_STYLE, 2, 0, None, None);
    assert_eq!(set_resources(handle, &rows), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), ERR_RESOURCE_STRING_REF);

    // resource_id 2 with a one-string pool -> out-of-range.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &style_row());
    assert_eq!(set_side(handle, empty_tables(), &["only-one"]), STATUS_OK);
    let rows = resource_row(2, -1, QUAD_KIND_STYLE, 2, 0, None, None);
    assert_eq!(set_resources(handle, &rows), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), ERR_RESOURCE_STRING_REF);

    // resource_id 1 with a one-string pool builds.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &style_row());
    assert_eq!(set_side(handle, empty_tables(), &["only-one"]), STATUS_OK);
    let rows = resource_row(1, -1, QUAD_KIND_STYLE, 2, 0, None, None);
    assert_eq!(set_resources(handle, &rows), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 3. Word 119 / images row decode
// ---------------------------------------------------------------------------

#[test]
fn word119_images_ref_decode_and_errors() {
    // decode_style consumes word 119 under abi-v5 (no side_ref_feature).
    let mut row = style_row();
    row[119] = 3;
    let decoded = kernel::style::decode_style(&row).expect("decode");
    assert_eq!(decoded.images_ref, Some(3));
    assert_eq!(decoded.side_ref_feature, None);

    let nodes = node(-1, 0, 0, 11, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 50.0, 50.0]));
    let styles = with_side_word(style_row(), 119, 1);

    // No UST1 staged -> feature 12.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 12);

    // Empty images table -> feature 12.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side(handle, empty_tables(), &["https://example.invalid/a.png"]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
    assert_eq!(wasm_abi::air_render_unsupported_feature(handle), 12);

    // Out-of-range ref -> protocol images-ref-out-of-range.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 119, 2));
    let mut tables = empty_tables();
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    assert_eq!(set_side(handle, tables, &["https://example.invalid/a.png"]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "images-ref-out-of-range");

    // One position axis set (invalid pair) -> protocol images-row-invalid.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.images.push(image_row(
        1,
        0,
        length_axis(2, 50.0),
        unset_axis(),
    ));
    assert_eq!(set_side(handle, tables, &["https://example.invalid/a.png"]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), ERR_IMAGES_ROW_INVALID);

    // Linear unit (8) axis -> images-row-invalid (JS undecodable row).
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.images.push(image_row(
        1,
        0,
        Axis {
            kind: 2,
            keyword: 0,
            unit: 8,
            value: 50.0,
            px_term: 0.0,
        },
        length_axis(2, 50.0),
    ));
    assert_eq!(set_side(handle, tables, &["https://example.invalid/a.png"]), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), ERR_IMAGES_ROW_INVALID);

    // object-fit codes 0..5 decode (unset / fill / contain / cover / none /
    // scale-down); word 119 legacy image with resource_id 0 emits nothing.
    for fit in 0..=5u32 {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &styles);
        let mut tables = empty_tables();
        tables.images.push(image_row(0, fit, unset_axis(), unset_axis()));
        assert_eq!(set_side(handle, tables, &["https://example.invalid/a.png"]), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK, "fit {fit}");
        assert_eq!(wasm_abi::air_render_item_count(handle), 0, "fit {fit}");
        wasm_abi::air_render_session_free(handle);
    }
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 4. Legacy background image (role 13)
// ---------------------------------------------------------------------------

#[test]
fn legacy_background_image_placeholder_and_resolved() {
    let nodes = node(-1, 0, 0, 20, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 20.0, 100.0, 50.0]));
    let styles = with_side_word(style_row(), 119, 1);
    let strings = ["https://example.invalid/bg.png"];
    let mut tables = empty_tables();
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));

    // Unresolved resource_id -> JS page-0 placeholder quad.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side(handle, tables.clone(), &strings), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    let row = item_row(&rows, 0);
    assert_eq!(row[ITEM_OFF_KIND], 4.0);
    assert_eq!(row[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND_IMAGE as f32);
    assert_eq!(row[ITEM_OFF_NODE_ID], 20.0);
    assert_rect(row, ITEM_OFF_RECT, [10.0, 20.0, 100.0, 50.0]);
    assert_eq!(row[ITEM_OFF_TEX_PAGE], 0.0);
    assert_eq!(row[ITEM_OFF_TEXTURE_REF_PRESENT], 1.0);
    assert_eq!(row[ITEM_OFF_TEXTURE_REF], 0.0);
    assert_eq!(row[ITEM_OFF_UV_RECT_PRESENT], 1.0);
    assert_rect(row, ITEM_OFF_UV_RECT, [0.0, 0.0, 1.0, 1.0]);
    assert_eq!(row[ITEM_OFF_CLIP_PRESENT], 0.0);
    assert_eq!(row[ITEM_OFF_TEXT_META], 0.0);
    assert_eq!(row[ITEM_OFF_TEXT_META2], 0.0);
    let meta = image_items(handle);
    assert_eq!(meta.len(), IMAGE_ITEM_STRIDE_FLOATS);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_ITEM_INDEX], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_NODE_ID], 20.0);
    assert_eq!(m[IMAGE_ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND_IMAGE as f32);
    assert_eq!(m[IMAGE_ITEM_OFF_RESOURCE_ROW], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_RESOURCE_ID], 1.0);
    assert_eq!(m[IMAGE_ITEM_OFF_LAYER_INDEX], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_LAYER_COUNT], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_OBJECT_FIT], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_FLAGS], IMAGE_ITEM_FLAG_PLACEHOLDER as f32);
    assert_eq!(m[IMAGE_ITEM_OFF_PSEUDO], 0.0);
    wasm_abi::air_render_session_free(handle);

    // Resolved resource row supplies texture_ref / page / uv; no placeholder flag.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    let res = resource_row(
        1,
        -1,
        QUAD_KIND_STYLE,
        7,
        65536,
        Some([0.25, 0.0, 0.75, 1.0]),
        Some([10.0, 10.0]),
    );
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = items(handle);
    let row = item_row(&rows, 0);
    assert_eq!(row[ITEM_OFF_TEX_PAGE], 65536.0);
    assert_eq!(row[ITEM_OFF_TEXTURE_REF], 7.0);
    assert_rect(row, ITEM_OFF_UV_RECT, [0.25, 0.0, 0.75, 1.0]);
    let meta = image_items(handle);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_RESOURCE_ROW], 1.0);
    assert_eq!(m[IMAGE_ITEM_OFF_FLAGS], 0.0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn legacy_background_image_gradient_wins_and_border_order() {
    let nodes = node(-1, 0, 0, 21, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 50.0]));
    let strings = ["https://example.invalid/bg.png"];

    // Gradient (word 108) wins over the word-119 image: only the gradient item.
    let handle = new_session();
    let styles = with_side_word(with_side_word(style_row(), 119, 1), 108, 1);
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(90.0));
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_KIND], 2.0);
    assert_eq!(wasm_abi::air_render_image_item_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Image item precedes the border-only box (JS emit order).
    let handle = new_session();
    let styles = with_border(
        with_side_word(style_row(), 119, 1),
        [2.0, 2.0, 2.0, 2.0],
        [1.0, 1.0, 0.0, 1.0],
    );
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND_IMAGE as f32);
    assert_eq!(item_row(&rows, 1)[ITEM_OFF_ROLE], ROLE_CODE_BORDER as f32);
    assert_eq!(item_row(&rows, 1)[ITEM_OFF_KIND], KIND_BOX as f32);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 5. IMG node binding + object-fit geometry (role 14)
// ---------------------------------------------------------------------------

#[test]
fn img_node_object_fit_geometry_matrix() {
    let strings = ["https://example.invalid/img.png"];
    let res = resource_row(
        1,
        5,
        QUAD_KIND_IMG,
        3,
        65536,
        Some([0.0, 0.0, 1.0, 1.0]),
        Some([40.0, 40.0]),
    );

    // contain: content [10,10,80,60] (border 10), natural 40x40 ->
    // concrete 60x60, centered -> rect [20,10,60,60], uv full, clip = content.
    let handle = new_session();
    let nodes = node(-1, 0, 0, 5, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 80.0]));
    let styles = with_border(
        with_side_word(style_row(), 119, 1),
        [10.0, 10.0, 10.0, 10.0],
        [1.0, 0.0, 0.0, 1.0],
    );
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.images.push(image_row(0, 2, length_axis(2, 50.0), length_axis(2, 50.0)));
    assert_eq!(set_side(handle, tables.clone(), &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // 2 items: border-only box (bg not visible) + IMG quad.
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_ROLE], ROLE_CODE_BORDER as f32);
    let img = item_row(&rows, 1);
    assert_eq!(img[ITEM_OFF_KIND], 4.0);
    assert_eq!(img[ITEM_OFF_ROLE], ROLE_CODE_IMAGE as f32);
    assert_rect(img, ITEM_OFF_RECT, [20.0, 10.0, 60.0, 60.0]);
    assert_rect(img, ITEM_OFF_UV_RECT, [0.0, 0.0, 1.0, 1.0]);
    assert_eq!(img[ITEM_OFF_TEX_PAGE], 65536.0);
    assert_eq!(img[ITEM_OFF_TEXTURE_REF], 3.0);
    assert_eq!(img[ITEM_OFF_CLIP_PRESENT], 1.0);
    assert_rect(img, ITEM_OFF_CLIP_RECT, [10.0, 10.0, 80.0, 60.0]);
    let meta = image_items(handle);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_ITEM_INDEX], 1.0);
    assert_eq!(m[IMAGE_ITEM_OFF_NODE_ID], 5.0);
    assert_eq!(m[IMAGE_ITEM_OFF_ROLE], ROLE_CODE_IMAGE as f32);
    assert_eq!(m[IMAGE_ITEM_OFF_RESOURCE_ROW], 1.0);
    assert_eq!(m[IMAGE_ITEM_OFF_RESOURCE_ID], 1.0);
    assert_eq!(m[IMAGE_ITEM_OFF_OBJECT_FIT], 2.0);
    assert_eq!(
        m[IMAGE_ITEM_OFF_FLAGS],
        IMAGE_ITEM_FLAG_OBJECT_FIT_GEOMETRY as f32
    );
    wasm_abi::air_render_session_free(handle);

    // cover with vertical crop: content [0,0,100,50], natural 100x100 ->
    // concrete 100x100, offsetY (50-100)/2 = -25, uv y 0.25..0.75.
    let handle = new_session();
    let nodes = node(-1, 0, 0, 5, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 50.0]));
    let styles = with_side_word(style_row(), 119, 1);
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.images.push(image_row(0, 3, length_axis(2, 50.0), length_axis(2, 50.0)));
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    let res_cover = resource_row(
        1,
        5,
        QUAD_KIND_IMG,
        3,
        65536,
        Some([0.0, 0.0, 1.0, 1.0]),
        Some([100.0, 100.0]),
    );
    assert_eq!(set_resources(handle, &res_cover), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    let img = item_row(&rows, 0);
    assert_rect(img, ITEM_OFF_RECT, [0.0, 0.0, 100.0, 50.0]);
    assert_rect(img, ITEM_OFF_UV_RECT, [0.0, 0.25, 1.0, 0.75]);
    wasm_abi::air_render_session_free(handle);

    // none + "0px 0px": content [0,0,80,60], natural 40x40 -> concrete 40x40
    // anchored top-left -> rect [0,0,40,40], uv full.
    let handle = new_session();
    let nodes = node(-1, 0, 0, 5, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 80.0, 60.0]));
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 119, 1));
    let mut tables = empty_tables();
    tables.images.push(image_row(0, 4, length_axis(1, 0.0), length_axis(1, 0.0)));
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = items(handle);
    let img = item_row(&rows, 0);
    assert_rect(img, ITEM_OFF_RECT, [0.0, 0.0, 40.0, 40.0]);
    assert_rect(img, ITEM_OFF_UV_RECT, [0.0, 0.0, 1.0, 1.0]);
    wasm_abi::air_render_session_free(handle);

    // scale-down: content 80x60, natural 200x100 -> scale 0.4 -> 80x40
    // centered vertically -> rect [0,10,80,40].
    let handle = new_session();
    let nodes = node(-1, 0, 0, 5, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 80.0, 60.0]));
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 119, 1));
    let mut tables = empty_tables();
    tables.images.push(image_row(0, 5, unset_axis(), unset_axis()));
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    let res_sd = resource_row(
        1,
        5,
        QUAD_KIND_IMG,
        3,
        65536,
        Some([0.0, 0.0, 1.0, 1.0]),
        Some([200.0, 100.0]),
    );
    assert_eq!(set_resources(handle, &res_sd), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = items(handle);
    let img = item_row(&rows, 0);
    assert_rect(img, ITEM_OFF_RECT, [0.0, 10.0, 80.0, 40.0]);
    wasm_abi::air_render_session_free(handle);

    // fill + non-default position: content [10,10,80,60] -> geometry rect is
    // the content box (not the border box); position "right 10px bottom 5px"
    // (4-value edge offsets) leaves free space 0 for fill.
    let handle = new_session();
    let nodes = node(-1, 0, 0, 5, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 80.0]));
    let styles = with_border(
        with_side_word(style_row(), 119, 1),
        [10.0, 10.0, 10.0, 10.0],
        [1.0, 0.0, 0.0, 1.0],
    );
    set_basic(handle, &nodes, &[], &styles);
    let mut tables = empty_tables();
    tables.images.push(image_row(
        0,
        1,
        edge_axis(2, 1, 10.0),
        edge_axis(4, 1, 5.0),
    ));
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = items(handle);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    let img = item_row(&rows, 1);
    assert_eq!(img[ITEM_OFF_ROLE], ROLE_CODE_IMAGE as f32);
    assert_rect(img, ITEM_OFF_RECT, [10.0, 10.0, 70.0, 55.0]);
    let meta = image_items(handle);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_OBJECT_FIT], 1.0);
    assert_eq!(
        m[IMAGE_ITEM_OFF_FLAGS],
        IMAGE_ITEM_FLAG_OBJECT_FIT_GEOMETRY as f32
    );
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn img_node_legacy_quad_and_unresolved_binding() {
    let strings = ["https://example.invalid/img.png"];
    let nodes = node(-1, 0, 0, 5, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 50.0]));
    let res = resource_row(
        1,
        5,
        QUAD_KIND_IMG,
        3,
        65536,
        Some([0.1, 0.2, 0.9, 0.8]),
        Some([40.0, 40.0]),
    );

    // No word 119 row: legacy full-image quad (border box rect + resource uv),
    // clip stays the inherited clip (none), no geometry flag.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &style_row());
    assert_eq!(set_side(handle, empty_tables(), &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    let img = item_row(&rows, 0);
    assert_eq!(img[ITEM_OFF_ROLE], ROLE_CODE_IMAGE as f32);
    assert_rect(img, ITEM_OFF_RECT, [0.0, 0.0, 100.0, 50.0]);
    assert_rect(img, ITEM_OFF_UV_RECT, [0.1, 0.2, 0.9, 0.8]);
    assert_eq!(img[ITEM_OFF_CLIP_PRESENT], 0.0);
    let meta = image_items(handle);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_FLAGS], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_OBJECT_FIT], 0.0);
    wasm_abi::air_render_session_free(handle);

    // fit unset + non-default position does NOT declare geometry (JS
    // `declares && fitNorm !== null`): legacy quad.
    let handle = new_session();
    let mut tables = empty_tables();
    tables.images.push(image_row(
        0,
        0,
        length_axis(2, 0.0),
        length_axis(2, 0.0),
    ));
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 119, 1));
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_ROLE], ROLE_CODE_IMAGE as f32);
    assert_rect(item_row(&rows, 0), ITEM_OFF_RECT, [0.0, 0.0, 100.0, 50.0]);
    assert_eq!(image_row_at(&image_items(handle), 0)[IMAGE_ITEM_OFF_FLAGS], 0.0);
    wasm_abi::air_render_session_free(handle);

    // cover with unknown natural size (row natural 0) -> legacy quad.
    let handle = new_session();
    let mut tables = empty_tables();
    tables.images.push(image_row(0, 3, unset_axis(), unset_axis()));
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 119, 1));
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    let res_no_natural = resource_row(1, 5, QUAD_KIND_IMG, 3, 65536, None, None);
    assert_eq!(set_resources(handle, &res_no_natural), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_ROLE], ROLE_CODE_IMAGE as f32);
    assert_rect(item_row(&rows, 0), ITEM_OFF_RECT, [0.0, 0.0, 100.0, 50.0]);
    assert_eq!(image_row_at(&image_items(handle), 0)[IMAGE_ITEM_OFF_FLAGS], 0.0);
    wasm_abi::air_render_session_free(handle);

    // No binding row for this node -> no IMG item at all.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &style_row());
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 0);
    assert_eq!(wasm_abi::air_render_image_item_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 6. SVG node binding + subtree suppression (role 15)
// ---------------------------------------------------------------------------

#[test]
fn svg_node_binding_suppresses_subtree() {
    let strings = ["svg:n1:default"];
    // root (node 7) -> child element (node 8, red background).
    let mut nodes = Vec::new();
    nodes.extend_from_slice(&node(-1, 0, 1, 7, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 120.0, 60.0])));
    nodes.extend_from_slice(&node(0, 0, 0, 8, 1, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 10.0, 20.0, 20.0])));
    let children = [1u32];
    let mut styles = style_row();
    styles.extend_from_slice(&with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
    let res = resource_row(
        1,
        7,
        QUAD_KIND_SVG,
        9,
        131072,
        None,
        None,
    );

    // With binding: one SVG quad (kind 4 role 15), child box suppressed.
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side(handle, empty_tables(), &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK, "{}", protocol_error(handle));
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    let svg = item_row(&rows, 0);
    assert_eq!(svg[ITEM_OFF_KIND], 4.0);
    assert_eq!(svg[ITEM_OFF_ROLE], ROLE_CODE_SVG as f32);
    assert_eq!(svg[ITEM_OFF_NODE_ID], 7.0);
    assert_rect(svg, ITEM_OFF_RECT, [0.0, 0.0, 120.0, 60.0]);
    assert_eq!(svg[ITEM_OFF_TEX_PAGE], 131072.0);
    assert_eq!(svg[ITEM_OFF_TEXTURE_REF], 9.0);
    assert_rect(svg, ITEM_OFF_UV_RECT, [0.0, 0.0, 1.0, 1.0]);
    let meta = image_items(handle);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_ROLE], ROLE_CODE_SVG as f32);
    assert_eq!(m[IMAGE_ITEM_OFF_FLAGS], IMAGE_ITEM_FLAG_SVG as f32);
    assert_eq!(m[IMAGE_ITEM_OFF_RESOURCE_ROW], 1.0);
    wasm_abi::air_render_session_free(handle);

    // Without binding: normal walk paints the child box (root has no bg).
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_NODE_ID], 8.0);
    assert_eq!(wasm_abi::air_render_image_item_count(handle), 0);
    wasm_abi::air_render_session_free(handle);

    // Zero-rect SVG element: JS does not suppress children (rect.w/h > 0
    // required) and emits no quad.
    let mut zero_nodes = Vec::new();
    zero_nodes.extend_from_slice(&node(-1, 0, 1, 7, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 0.0, 0.0])));
    zero_nodes.extend_from_slice(&node(0, 0, 0, 8, 1, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 10.0, 20.0, 20.0])));
    let handle = new_session();
    set_basic(handle, &zero_nodes, &children, &styles);
    assert_eq!(set_side(handle, empty_tables(), &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_NODE_ID], 8.0);
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 7. backgroundLayers url layers (reverse order, unresolved skip, legacy path)
// ---------------------------------------------------------------------------

#[test]
fn background_url_layers_reverse_order_and_layer_metadata() {
    let strings = ["https://example.invalid/a.png", "https://example.invalid/b.png"];
    let nodes = node(-1, 0, 0, 30, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 200.0, 100.0]));
    let styles = with_bg(with_side_word(style_row(), 114, 1), [0.1, 0.2, 0.3, 0.5]);
    let mut tables = empty_tables();
    tables.gradients.push(linear_gradient_row(90.0));
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    tables.images.push(image_row(2, 0, unset_axis(), unset_axis()));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![
            bg_layer(3, 0, 1), // index 0: url A (resolved)
            bg_layer(2, 1, 0), // index 1: gradient
            bg_layer(3, 0, 2), // index 2: url B (unresolved -> skipped)
        ],
    });
    let res_a = resource_row(
        1,
        -1,
        QUAD_KIND_STYLE,
        4,
        65536,
        Some([0.0, 0.0, 0.5, 0.5]),
        Some([16.0, 16.0]),
    );

    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side(handle, tables.clone(), &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res_a), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // bg box + gradient (index 1) + url A (index 0); url B skipped.
    assert_eq!(wasm_abi::air_render_item_count(handle), 3);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(item_row(&rows, 1)[ITEM_OFF_KIND], 2.0); // LINEAR_GRAD
    assert_eq!(item_row(&rows, 2)[ITEM_OFF_KIND], 4.0);
    assert_eq!(item_row(&rows, 2)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND_IMAGE as f32);
    assert_eq!(item_row(&rows, 2)[ITEM_OFF_TEX_PAGE], 65536.0);
    assert_rect(item_row(&rows, 2), ITEM_OFF_UV_RECT, [0.0, 0.0, 0.5, 0.5]);
    let meta = image_items(handle);
    assert_eq!(meta.len(), IMAGE_ITEM_STRIDE_FLOATS);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_ITEM_INDEX], 2.0);
    assert_eq!(m[IMAGE_ITEM_OFF_RESOURCE_ROW], 1.0);
    assert_eq!(m[IMAGE_ITEM_OFF_RESOURCE_ID], 1.0);
    assert_eq!(m[IMAGE_ITEM_OFF_LAYER_INDEX], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_LAYER_COUNT], 3.0);
    assert_eq!(m[IMAGE_ITEM_OFF_FLAGS], IMAGE_ITEM_FLAG_LAYER as f32);
    wasm_abi::air_render_session_free(handle);

    // Single url layer + word 119 legacy ref (emitter shape): JS takes the
    // legacy path, not the layer path -> placeholder page-0 quad (no LAYER
    // flag, no layer metadata) because no resource row matches resource_id 1.
    let mut tables = empty_tables();
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(3, 0, 1)],
    });
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_side_word(with_side_word(style_row(), 114, 1), 119, 1),
    );
    assert_eq!(set_side(handle, tables.clone(), &strings), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    let img = item_row(&rows, 0);
    assert_eq!(img[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND_IMAGE as f32);
    assert_eq!(img[ITEM_OFF_TEX_PAGE], 0.0);
    assert_eq!(img[ITEM_OFF_TEXTURE_REF], 0.0);
    let meta = image_items(handle);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_LAYER_COUNT], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_FLAGS], IMAGE_ITEM_FLAG_PLACEHOLDER as f32);
    wasm_abi::air_render_session_free(handle);

    // Single url layer without word 119 (hand-built row): layer path taken
    // with one resolved layer.
    let mut tables = empty_tables();
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(3, 0, 1)],
    });
    let handle = new_session();
    set_basic(handle, &nodes, &[], &with_side_word(style_row(), 114, 1));
    assert_eq!(set_side(handle, tables.clone(), &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res_a), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let meta = image_items(handle);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_LAYER_INDEX], 0.0);
    assert_eq!(m[IMAGE_ITEM_OFF_LAYER_COUNT], 1.0);
    assert_eq!(m[IMAGE_ITEM_OFF_FLAGS], IMAGE_ITEM_FLAG_LAYER as f32);
    wasm_abi::air_render_session_free(handle);

    // All-unresolved multi-url without a gradient: JS `layerPrepared` null ->
    // solid background box only, no TEXTURE_QUAD items.
    let mut tables = empty_tables();
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    tables.images.push(image_row(2, 0, unset_axis(), unset_axis()));
    tables.background_layers.push(BackgroundLayersRow {
        layers: vec![bg_layer(3, 0, 1), bg_layer(3, 0, 2)],
    });
    let handle = new_session();
    set_basic(
        handle,
        &nodes,
        &[],
        &with_bg(with_side_word(style_row(), 114, 1), [1.0, 0.0, 0.0, 1.0]),
    );
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1);
    let rows = items(handle);
    assert_eq!(item_row(&rows, 0)[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND as f32);
    assert_eq!(wasm_abi::air_render_image_item_count(handle), 0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn background_layers_v5_resolver_negative_codes() {
    let row = BackgroundLayersRow {
        layers: vec![bg_layer(3, 0, 0)],
    };
    let rect = [0.0, 0.0, 100.0, 100.0];
    // image_ref == 0 -> feature 20 (malformed url layer).
    assert_eq!(
        resolve_ust1_background_layers_v5(&row, &[], &[], &rect, false),
        Err(RowResolveError::UnsupportedCode(20))
    );
    // Out-of-range image_ref -> protocol.
    let row = BackgroundLayersRow {
        layers: vec![bg_layer(3, 0, 2)],
    };
    let images = vec![image_row(1, 0, unset_axis(), unset_axis())];
    assert_eq!(
        resolve_ust1_background_layers_v5(&row, &[], &images, &rect, false),
        Err(RowResolveError::Protocol("background-layers-ref-out-of-range"))
    );
    // Color layer -> feature 21; gradient ref 0 -> Unsupported; valid url layer
    // carries the images-row resource_id.
    let row = BackgroundLayersRow {
        layers: vec![bg_layer(1, 0, 0)],
    };
    assert_eq!(
        resolve_ust1_background_layers_v5(&row, &[], &images, &rect, false),
        Err(RowResolveError::UnsupportedCode(21))
    );
    let row = BackgroundLayersRow {
        layers: vec![bg_layer(2, 0, 0)],
    };
    assert_eq!(
        resolve_ust1_background_layers_v5(&row, &[], &images, &rect, false),
        Err(RowResolveError::Unsupported)
    );
    let row = BackgroundLayersRow {
        layers: vec![bg_layer(3, 0, 1)],
    };
    let out = resolve_ust1_background_layers_v5(&row, &[], &images, &rect, false)
        .expect("resolve")
        .expect("layers");
    assert_eq!(out.len(), 1);
    match &out[0] {
        _BgAlias::Image { resource_id } => assert_eq!(*resource_id, 1),
        _ => panic!("expected image layer"),
    }
}

// ---------------------------------------------------------------------------
// 8. Pseudo background image, draw map / batches, item words untouched
// ---------------------------------------------------------------------------

#[test]
fn pseudo_background_image_and_item_word_contract() {
    let strings = ["https://example.invalid/bg.png"];
    // root element (node 1) with ::before pseudo (node 2, code 1).
    let mut nodes = Vec::new();
    nodes.extend_from_slice(&node(-1, 0, 1, 1, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 100.0])));
    nodes.extend_from_slice(&node(
        0,
        0,
        0,
        1,
        1,
        u32::MAX,
        NODE_KIND_PSEUDO,
        (1 << PSEUDO_FLAG_CODE_SHIFT) | PSEUDO_FLAG_CONTENT,
        Some([10.0, 10.0, 30.0, 30.0]),
    ));
    let children = [1u32];
    let mut styles = style_row();
    styles.extend_from_slice(&with_side_word(style_row(), 119, 1));
    let mut tables = empty_tables();
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    let res = resource_row(
        1,
        -1,
        QUAD_KIND_STYLE,
        5,
        65536,
        Some([0.0, 0.0, 1.0, 1.0]),
        None,
    );
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    // Pseudo bg image (role 13) + placeholder BOX (role 8, pseudo content).
    let rows = items(handle);
    let count = wasm_abi::air_render_item_count(handle) as usize;
    assert!(count >= 1);
    let img = item_row(&rows, 0);
    assert_eq!(img[ITEM_OFF_ROLE], ROLE_CODE_BACKGROUND_IMAGE as f32);
    assert_eq!(img[ITEM_OFF_PSEUDO], PSEUDO_CODE_BEFORE as f32);
    assert_eq!(img[ITEM_OFF_TEXT_META], 0.0);
    assert_eq!(img[ITEM_OFF_TEXT_META2], 0.0);
    let meta = image_items(handle);
    let m = image_row_at(&meta, 0);
    assert_eq!(m[IMAGE_ITEM_OFF_PSEUDO], PSEUDO_CODE_BEFORE as f32);
    assert_eq!(m[IMAGE_ITEM_OFF_ITEM_INDEX], 0.0);
    wasm_abi::air_render_session_free(handle);
}

#[test]
fn texture_quad_draw_map_instances_and_batches() {
    let strings = ["https://example.invalid/bg.png"];
    // root 100x50 with legacy bg image resource page 65536; child 20x20
    // background box (page 0).
    let mut nodes = Vec::new();
    nodes.extend_from_slice(&node(-1, 0, 1, 40, 0, u32::MAX, NODE_KIND_ELEMENT, 0, Some([0.0, 0.0, 100.0, 50.0])));
    nodes.extend_from_slice(&node(0, 0, 0, 41, 1, u32::MAX, NODE_KIND_ELEMENT, 0, Some([10.0, 10.0, 20.0, 20.0])));
    let children = [1u32];
    let mut styles = with_side_word(style_row(), 119, 1);
    styles.extend_from_slice(&with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
    let mut tables = empty_tables();
    tables.images.push(image_row(1, 0, unset_axis(), unset_axis()));
    let res = resource_row(
        1,
        -1,
        QUAD_KIND_STYLE,
        8,
        65536,
        Some([0.0, 0.0, 1.0, 1.0]),
        None,
    );
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(set_side(handle, tables, &strings), STATUS_OK);
    assert_eq!(set_resources(handle, &res), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 2);
    // Draw map includes both (kind 4 is drawable, not a composite marker).
    assert_eq!(wasm_abi::air_render_draw_item_count(handle), 2);
    let draw = unsafe {
        std::slice::from_raw_parts(wasm_abi::air_render_draw_items_ptr(handle), 2)
    };
    assert_eq!(draw, &[0, 1]);
    // Instances: aParams = [kind, texPage, aux, flags] at word 20..23.
    let inst_count = wasm_abi::air_render_instance_count(handle) as usize;
    let inst = read_f32(wasm_abi::air_render_instances_ptr(handle), inst_count * 44);
    assert_eq!(inst[20], 4.0); // kind TEXTURE_QUAD
    assert_eq!(inst[21], 65536.0); // texPage
    assert_eq!(inst[22], -1.0); // aux
    assert_eq!(inst[23], 0.0); // flags
    assert_eq!(inst[44 + 20], 1.0); // child BOX kind
    // Batches: distinct texture pages -> two single-instance batches.
    let batch_count = wasm_abi::air_render_batch_count(handle) as usize;
    assert_eq!(batch_count, 2);
    let batches = unsafe {
        std::slice::from_raw_parts(wasm_abi::air_render_batches_ptr(handle), batch_count * BATCH_STRIDE_U32)
    };
    assert_eq!(batches[2], 4); // kind
    assert_eq!(batches[3], 65536); // texture_page
    assert_eq!(batches[8 + 2], 1); // child BOX kind
    assert_eq!(batches[8 + 3], 0); // page 0
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 9. s2d module unit vectors (object-position grammar + geometry)
// ---------------------------------------------------------------------------

#[test]
fn object_position_grammar_vectors() {
    let tok = |s: &str| match s {
        "left" | "right" | "top" | "bottom" | "center" | "start" | "end" => {
            PosToken::Keyword(match s {
                "left" => "left",
                "right" => "right",
                "top" => "top",
                "bottom" => "bottom",
                "center" => "center",
                "start" => "start",
                _ => "end",
            })
        }
        other => {
            if let Some(v) = other.strip_suffix('%') {
                PosToken::Percent(v.parse::<f64>().unwrap())
            } else if let Some(v) = other.strip_suffix("px") {
                PosToken::Px(v.parse::<f64>().unwrap())
            } else {
                PosToken::Unknown
            }
        }
    };
    let parse = |tokens: &[&str]| -> Vec<PosToken> { tokens.iter().map(|s| tok(s)).collect() };
    let offsets = |tokens: &[&str], cw: f64, ch: f64, w: f64, h: f64| {
        s2d::object_position_offsets(Some(&parse(tokens)), cw, ch, w, h)
    };

    // 1-value: center / top / 25%.
    assert_eq!(offsets(&["center"], 100.0, 50.0, 40.0, 20.0), (30.0, 15.0));
    assert_eq!(offsets(&["top"], 100.0, 50.0, 40.0, 20.0), (30.0, 0.0));
    assert_eq!(offsets(&["25%"], 100.0, 50.0, 40.0, 20.0), (15.0, 15.0));
    // 2-value keyword forms incl. axis swap.
    assert_eq!(offsets(&["right", "bottom"], 100.0, 50.0, 40.0, 20.0), (60.0, 30.0));
    assert_eq!(offsets(&["center", "left"], 100.0, 50.0, 40.0, 20.0), (0.0, 15.0));
    assert_eq!(offsets(&["top", "center"], 100.0, 50.0, 40.0, 20.0), (30.0, 0.0));
    // 2-value positional forms: px/% and keyword+len.
    assert_eq!(offsets(&["40px", "top"], 100.0, 50.0, 40.0, 20.0), (40.0, 0.0));
    assert_eq!(offsets(&["right", "40%"], 100.0, 50.0, 40.0, 20.0), (60.0, 12.0));
    // 4-value edge offsets: right 10px bottom 5px.
    assert_eq!(offsets(&["right", "10px", "bottom", "5px"], 100.0, 50.0, 40.0, 20.0), (50.0, 25.0));
    // right 10% -> 10% of free space inward from the right edge.
    assert_eq!(offsets(&["right", "10%", "bottom", "0px"], 100.0, 50.0, 40.0, 20.0), (54.0, 30.0));
    // 3-value form is not valid <position>: centered fallback.
    assert_eq!(offsets(&["left", "10px", "top"], 100.0, 50.0, 40.0, 20.0), (30.0, 15.0));
    // Invalid ordering: "top 20px" is not a <position> 2-value form.
    assert_eq!(offsets(&["top", "20px"], 100.0, 50.0, 40.0, 20.0), (30.0, 15.0));
    // Unknown unit (em) invalidates the whole value -> centered fallback.
    assert_eq!(offsets(&["2em", "50%"], 100.0, 50.0, 40.0, 20.0), (30.0, 15.0));
    // Duplicate explicit axis invalid -> centered fallback.
    assert_eq!(offsets(&["left", "right"], 100.0, 50.0, 40.0, 20.0), (30.0, 15.0));
    // None tokens -> centered fallback.
    assert_eq!(
        s2d::object_position_offsets(None, 100.0, 50.0, 40.0, 20.0),
        (30.0, 15.0)
    );
}

#[test]
fn resource_table_and_images_decode_units() {
    // parse_resources valid row + lookup maps.
    let row = resource_row(
        2,
        9,
        QUAD_KIND_IMG,
        4,
        65536,
        Some([0.25, 0.5, 0.75, 1.0]),
        Some([20.0, 10.0]),
    );
    let table: ResourceTable = s2d::parse_resources(&row).expect("parse");
    assert_eq!(table.rows.len(), 1);
    let res = table.by_resource_id(2).expect("by resource id");
    assert_eq!(res.row_id, 1);
    assert_eq!(res.texture_ref, 4.0);
    assert_eq!(res.page, 65536.0);
    assert_eq!(res.uv, Some([0.25, 0.5, 0.75, 1.0]));
    assert_eq!(res.natural, Some([20.0, 10.0]));
    assert!(table.by_node(9, QUAD_KIND_IMG).is_some());
    assert!(table.by_node(9, QUAD_KIND_SVG).is_none());
    assert!(table.by_resource_id(0).is_none());

    // decode_images_row: default position (unset axes) and non-default fit.
    let images = image_row(0, 2, unset_axis(), unset_axis());
    let decoded = s2d::decode_images_row(&images).expect("decode");
    assert_eq!(decoded.object_fit, 2);
    assert_eq!(decoded.position_tokens, None);
    assert!(!decoded.position_declares);

    // 50% 50% is the JS default string -> not declared.
    let images = image_row(
        0,
        1,
        length_axis(2, 50.0),
        length_axis(2, 50.0),
    );
    let decoded = s2d::decode_images_row(&images).expect("decode");
    assert!(!decoded.position_declares);
    assert_eq!(
        decoded.position_tokens,
        Some(vec![PosToken::Percent(50.0), PosToken::Percent(50.0)])
    );

    // 0px 0px is not the default string -> declared.
    let images = image_row(0, 1, length_axis(1, 0.0), length_axis(1, 0.0));
    let decoded = s2d::decode_images_row(&images).expect("decode");
    assert!(decoded.position_declares);

    // Edge offset axes produce keyword + offset tokens.
    let images = image_row(
        0,
        1,
        edge_axis(2, 1, 10.0),
        edge_axis(4, 1, 5.0),
    );
    let decoded = s2d::decode_images_row(&images).expect("decode");
    assert_eq!(
        decoded.position_tokens,
        Some(vec![
            PosToken::Keyword("right"),
            PosToken::Px(10.0),
            PosToken::Keyword("bottom"),
            PosToken::Px(5.0),
        ])
    );
    assert!(decoded.position_declares);

    // Keyword center/center is not the JS default string "50% 50%".
    let images = image_row(0, 1, keyword_axis(5), keyword_axis(5));
    let decoded = s2d::decode_images_row(&images).expect("decode");
    assert!(decoded.position_declares);
    assert_eq!(
        decoded.position_tokens,
        Some(vec![PosToken::Keyword("center"), PosToken::Keyword("center")])
    );

    // resolve_object_fit_geometry: contain / cover / none / scale-down / fill
    // directly over f64 inputs.
    let content = [0.0, 0.0, 100.0, 50.0];
    let natural = [100.0, 100.0];
    let uv = [0.0, 0.0, 1.0, 1.0];
    let g = s2d::resolve_object_fit_geometry(2, None, content, natural, uv).unwrap();
    assert_eq!(g.rect, [25.0, 0.0, 50.0, 50.0]);
    assert_eq!(g.uv, [0.0, 0.0, 1.0, 1.0]);
    let g = s2d::resolve_object_fit_geometry(3, None, content, natural, uv).unwrap();
    assert_eq!(g.rect, [0.0, 0.0, 100.0, 50.0]);
    assert_eq!(g.uv, [0.0, 0.25, 1.0, 0.75]);
    let g = s2d::resolve_object_fit_geometry(4, None, content, [40.0, 20.0], uv).unwrap();
    assert_eq!(g.rect, [30.0, 15.0, 40.0, 20.0]);
    let g = s2d::resolve_object_fit_geometry(5, None, content, [200.0, 100.0], uv).unwrap();
    assert_eq!(g.rect, [0.0, 0.0, 100.0, 50.0]);
    let g = s2d::resolve_object_fit_geometry(1, None, content, natural, uv).unwrap();
    assert_eq!(g.rect, [0.0, 0.0, 100.0, 50.0]);
    // Atlas resource UV anchors the mapped UV.
    let g = s2d::resolve_object_fit_geometry(
        2,
        None,
        content,
        natural,
        [0.5, 0.5, 1.0, 1.0],
    )
    .unwrap();
    assert_eq!(g.uv, [0.5, 0.5, 1.0, 1.0]);
    // Invalid fit / zero content / unknown natural -> None.
    assert!(s2d::resolve_object_fit_geometry(0, None, content, natural, uv).is_none());
    assert!(s2d::resolve_object_fit_geometry(6, None, content, natural, uv).is_none());
    assert!(s2d::resolve_object_fit_geometry(2, None, [0.0, 0.0, 0.0, 50.0], natural, uv).is_none());
    assert!(s2d::resolve_object_fit_geometry(2, None, content, [0.0, 10.0], uv).is_none());
}

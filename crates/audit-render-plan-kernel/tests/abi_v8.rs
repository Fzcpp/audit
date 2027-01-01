//! M390: render ABI v8 GEOM-1 clip-path resolution slice — rect()/xywh() clip
//! kinds, em/rem/vw/vh/ch length units through the element font size / root
//! font size / viewport context, and per-node clip reference box / border /
//! padding insets staged through `air_render_set_clip_refbox`. Compiled only
//! with `--features abi-v8`.
#![cfg(feature = "abi-v8")]

use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::side_tables::{
    resolve_clip_refbox_words, resolve_ust1_clip_shape, resolve_ust1_clip_shape_with_context,
    validate_clip_refbox_rows, ClipContext, ClipTableBuilder, ResolvedClipShape, RowResolveError,
    CLIP_REFBOX_STRIDE_U32,
};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, NODE_STRIDE_U32, STATUS_INVALID_HANDLE, STATUS_OK,
    STATUS_PROTOCOL_ERROR, STATUS_UNSUPPORTED_FEATURE, STYLE_STRIDE_U32,
};
use audit_ust1::{
    encode as ust1_encode, Axis, ClipPoint, ClipShapeRow, Length, SideTables, Ust1Document,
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

fn with_clip_ref(mut row: Vec<u32>, id: u32) -> Vec<u32> {
    row[111] = id;
    row
}

fn with_font_size(mut row: Vec<u32>, size: f32) -> Vec<u32> {
    row[75] = 1;
    row[76] = f32w(size);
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

fn set_clip_refbox(handle: u32, rows: &[u32]) -> u32 {
    unsafe {
        wasm_abi::air_render_set_clip_refbox(
            handle,
            rows.as_ptr(),
            (rows.len() / CLIP_REFBOX_STRIDE_U32) as u32,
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

fn clip_table_of(handle: u32) -> (u32, u32, u32, Vec<f32>) {
    let len = wasm_abi::air_render_clip_table_len(handle);
    let width = wasm_abi::air_render_clip_table_width(handle);
    let height = wasm_abi::air_render_clip_table_height(handle);
    let ptr = wasm_abi::air_render_clip_table_ptr(handle);
    let data = if len == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len as usize) }.to_vec()
    };
    (len, width, height, data)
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

fn stream(doc: &Ust1Document) -> Vec<u32> {
    words_from_bytes(&ust1_encode(doc).expect("ust1 encode"))
}

fn clip_row(kind: u32, ref_box: [f32; 4]) -> ClipShapeRow {
    ClipShapeRow {
        kind,
        fill_rule: 0,
        points: Vec::new(),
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

fn inset_row(kind: u32, insets: [(u32, f32); 4], ref_box: [f32; 4]) -> ClipShapeRow {
    let mut row = clip_row(kind, ref_box);
    row.inset_top = len(insets[0].0, insets[0].1);
    row.inset_right = len(insets[1].0, insets[1].1);
    row.inset_bottom = len(insets[2].0, insets[2].1);
    row.inset_left = len(insets[3].0, insets[3].1);
    row
}

/// One staged per-node clip reference box row (16 u32 words).
fn refbox_row(
    kind: u32,
    border_box: [f32; 4],
    border_insets: [f32; 4],
    padding_insets: [f32; 4],
) -> [u32; CLIP_REFBOX_STRIDE_U32] {
    let mut row = [0u32; CLIP_REFBOX_STRIDE_U32];
    row[0] = kind;
    for i in 0..4 {
        row[1 + i] = f32w(border_box[i]);
        row[5 + i] = f32w(border_insets[i]);
        row[9 + i] = f32w(padding_insets[i]);
    }
    row
}

const ZERO4: [f32; 4] = [0.0, 0.0, 0.0, 0.0];

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

#[test]
fn export_surface_and_stride_probes() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
    assert_eq!(wasm_abi::air_render_clip_refbox_stride_u32() as usize, 16);
    assert_eq!(CLIP_REFBOX_STRIDE_U32, 16);
    assert_eq!(
        kernel::core_embed::EXPORT_FUNCTION_COUNT,
        kernel::core_embed::EXPORT_FUNCTION_NAMES.len()
    );
    assert_eq!(
        kernel::core_embed::WASM_EXPORT_COUNT,
        kernel::core_embed::EXPORT_FUNCTION_COUNT + 3
    );
    #[cfg(not(feature = "abi-v9"))]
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
        "air_render_clip_refbox_stride_u32",
        "air_render_set_clip_refbox",
    ] {
        assert!(
            kernel::core_embed::EXPORT_FUNCTION_NAMES.contains(&added),
            "missing abi-v8 export {added}"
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
        unsafe { wasm_abi::air_render_set_clip_refbox(0, std::ptr::null(), 0) },
        STATUS_INVALID_HANDLE
    );
    assert_eq!(
        unsafe { wasm_abi::air_render_set_clip_refbox(999, std::ptr::null(), 0) },
        STATUS_INVALID_HANDLE
    );
}

// ---------------------------------------------------------------------------
// 2. rect() / xywh() clip kinds
// ---------------------------------------------------------------------------

#[test]
fn rect_kind_resolves_to_inset_with_clamp_rules() {
    // rect(top right bottom left) insets against refBox (10,20,100,50):
    // left=20 -> x=30, top=5 -> y=25, right=10, bottom=10 -> w=70, h=35.
    let row = inset_row(5, [(1, 5.0), (1, 10.0), (1, 10.0), (1, 20.0)], [10.0, 20.0, 100.0, 50.0]);
    match resolve_ust1_clip_shape(&row).unwrap() {
        ResolvedClipShape::Inset {
            rect,
            horizontal,
            vertical,
        } => {
            assert_eq!(rect, [30.0, 25.0, 70.0, 35.0]);
            assert_eq!(horizontal, [0.0; 4]);
            assert_eq!(vertical, [0.0; 4]);
        }
        other => panic!("expected inset, got {other:?}"),
    }

    // Crossed right edge clamps to zero extent (CSS rect(): right = max(right,
    // left)); left=20 + right=90 > w=100 -> right clamps to 80 -> w=0.
    let crossed = inset_row(5, [(1, 0.0), (1, 90.0), (1, 0.0), (1, 20.0)], [0.0, 0.0, 100.0, 50.0]);
    match resolve_ust1_clip_shape(&crossed).unwrap() {
        ResolvedClipShape::Inset { rect, .. } => assert_eq!(rect, [20.0, 0.0, 0.0, 50.0]),
        other => panic!("expected inset, got {other:?}"),
    }

    // round radii scale globally against the clamped inset extent: inner is
    // 70 x 35, radii 40 all -> f = min(70/80, 35/80) = 0.4375 -> 17.5.
    let mut rounded = row.clone();
    rounded.round_horizontal = vec![len(1, 40.0); 4];
    match resolve_ust1_clip_shape(&rounded).unwrap() {
        ResolvedClipShape::Inset {
            horizontal, vertical, ..
        } => {
            assert_eq!(horizontal, [17.5; 4]);
            assert_eq!(vertical, [17.5; 4]);
        }
        other => panic!("expected inset, got {other:?}"),
    }

    // xywh(x y w h) synthesized inset offsets: refBox 200x100, left=20,
    // right=130 (100% - x - w), top=10, bottom=60 -> rect (30, 30, 50, 30).
    let xywh = inset_row(6, [(1, 10.0), (1, 130.0), (1, 60.0), (1, 20.0)], [10.0, 20.0, 200.0, 100.0]);
    match resolve_ust1_clip_shape(&xywh).unwrap() {
        ResolvedClipShape::Inset { rect, .. } => assert_eq!(rect, [30.0, 30.0, 50.0, 30.0]),
        other => panic!("expected inset, got {other:?}"),
    }

    // xywh negative resolved extent fails closed (JS convertResolvedInset).
    let negative = inset_row(6, [(1, 0.0), (1, 200.0), (1, 0.0), (1, 20.0)], [0.0, 0.0, 200.0, 100.0]);
    assert_eq!(
        resolve_ust1_clip_shape(&negative),
        Err(RowResolveError::Protocol("clip-shape-invalid"))
    );

    // xywh zero extent stays a valid zero-size inset (not the empty sentinel).
    let zero = inset_row(6, [(1, 0.0), (1, 180.0), (1, 0.0), (1, 20.0)], [0.0, 0.0, 200.0, 100.0]);
    match resolve_ust1_clip_shape(&zero).unwrap() {
        ResolvedClipShape::Inset { rect, .. } => assert_eq!(rect, [20.0, 0.0, 0.0, 100.0]),
        other => panic!("expected inset, got {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// 3. em / rem / vw / vh / ch clip length units through the clip context
// ---------------------------------------------------------------------------

#[test]
fn clip_units_resolve_with_context() {
    let mut poly = clip_row(1, [0.0, 0.0, 200.0, 100.0]);
    poly.fill_rule = 1;
    poly.points = vec![
        ClipPoint {
            x: len(3, 2.0), // em: 2 * 10 = 20
            y: len(4, 1.0), // rem: 1 * 16 = 16
        },
        ClipPoint {
            x: len(5, 10.0), // vw: 10% of 200 = 20
            y: len(6, 10.0), // vh: 10% of 100 = 10
        },
        ClipPoint {
            x: len(9, 2.0), // ch: 2 * 0.5 * 10 = 10
            y: len(1, 5.0), // px
        },
    ];
    let ctx = ClipContext {
        font_size: 10.0,
        root_font_size: 16.0,
        viewport_w: 200.0,
        viewport_h: 100.0,
        ref_box: None,
    };
    match resolve_ust1_clip_shape_with_context(&poly, &ctx).unwrap() {
        ResolvedClipShape::Polygon { even_odd, points } => {
            assert!(!even_odd);
            assert_eq!(points, vec![[20.0, 16.0], [20.0, 10.0], [10.0, 5.0]]);
        }
        other => panic!("expected polygon, got {other:?}"),
    }

    // Circle radius em + position em resolve through the element font size.
    let mut circle = clip_row(3, [10.0, 20.0, 100.0, 50.0]);
    circle.radius = Axis {
        kind: 1,
        keyword: 0,
        unit: 3,
        value: 3.0,
        px_term: 0.0,
    };
    circle.position_x = Axis {
        kind: 2,
        keyword: 0,
        unit: 3,
        value: 1.0,
        px_term: 0.0,
    };
    circle.position_y = Axis {
        kind: 2,
        keyword: 0,
        unit: 2,
        value: 50.0,
        px_term: 0.0,
    };
    match resolve_ust1_clip_shape_with_context(&circle, &ctx).unwrap() {
        ResolvedClipShape::Circle { center, radius } => {
            assert_eq!(center, [20.0, 45.0]);
            assert_eq!(radius, 30.0);
        }
        other => panic!("expected circle, got {other:?}"),
    }

    // inset round radii in em resolve on each axis base.
    let mut inset = inset_row(2, [(1, 0.0), (1, 0.0), (1, 0.0), (1, 0.0)], [0.0, 0.0, 200.0, 100.0]);
    inset.round_horizontal = vec![len(3, 1.0); 4]; // 1em = 10px
    match resolve_ust1_clip_shape_with_context(&inset, &ctx).unwrap() {
        ResolvedClipShape::Inset {
            horizontal, vertical, ..
        } => {
            assert_eq!(horizontal, [10.0; 4]);
            assert_eq!(vertical, [10.0; 4]);
        }
        other => panic!("expected inset, got {other:?}"),
    }

    // The context-free entry point uses the 16 px default font / root font
    // size and a zero viewport.
    let mut em_poly = clip_row(1, [0.0, 0.0, 100.0, 100.0]);
    em_poly.points = vec![
        ClipPoint { x: len(3, 2.0), y: len(4, 1.0) },
        ClipPoint { x: len(5, 10.0), y: len(6, 10.0) },
        ClipPoint { x: len(1, 0.0), y: len(1, 0.0) },
    ];
    match resolve_ust1_clip_shape(&em_poly).unwrap() {
        ResolvedClipShape::Polygon { points, .. } => {
            assert_eq!(points, vec![[32.0, 16.0], [0.0, 0.0], [0.0, 0.0]]);
        }
        other => panic!("expected polygon, got {other:?}"),
    }

    // autoKeyword(7) / unset(0) stay fail-closed; unknown units are protocol.
    let mut auto_point = em_poly.clone();
    auto_point.points[0].x = len(7, 1.0);
    assert_eq!(
        resolve_ust1_clip_shape_with_context(&auto_point, &ctx),
        Err(RowResolveError::Unsupported)
    );
    let mut unset_point = em_poly.clone();
    unset_point.points[0].x = len(0, 0.0);
    assert_eq!(
        resolve_ust1_clip_shape_with_context(&unset_point, &ctx),
        Err(RowResolveError::Unsupported)
    );
    let mut bad_point = em_poly.clone();
    bad_point.points[0].x = len(10, 1.0);
    assert_eq!(
        resolve_ust1_clip_shape_with_context(&bad_point, &ctx),
        Err(RowResolveError::Protocol("clip-shape-invalid"))
    );
}

// ---------------------------------------------------------------------------
// 4. Per-node clip reference box / insets rows
// ---------------------------------------------------------------------------

#[test]
fn clip_refbox_rows_resolve_border_padding_content_boxes() {
    let border = [2.0, 3.0, 4.0, 5.0]; // top, right, bottom, left
    let padding = [6.0, 7.0, 8.0, 9.0];
    let box_rect = [10.0, 20.0, 100.0, 50.0];

    // kind 0 = none (keep the row's stored refBox).
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(0, box_rect, border, padding)).unwrap(),
        None
    );
    // kind 1 border-box.
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(1, box_rect, border, padding)).unwrap(),
        Some([10.0, 20.0, 100.0, 50.0])
    );
    // kind 2 padding-box: inset by border -> x=15, y=22, w=92, h=44.
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(2, box_rect, border, padding)).unwrap(),
        Some([15.0, 22.0, 92.0, 44.0])
    );
    // kind 3 content-box: inset by border+padding -> left=14, top=8, right=10,
    // bottom=12 -> x=24, y=28, w=76, h=30.
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(3, box_rect, border, padding)).unwrap(),
        Some([24.0, 28.0, 76.0, 30.0])
    );
    // Negative insets clamp to 0 (JS insetSide).
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(2, box_rect, [-1.0, -2.0, -3.0, -4.0], ZERO4)).unwrap(),
        Some([10.0, 20.0, 100.0, 50.0])
    );
    // fill-box / stroke-box fail closed as unsupported feature 4.
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(4, box_rect, border, padding)),
        Err(RowResolveError::Unsupported)
    );
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(5, box_rect, border, padding)),
        Err(RowResolveError::Unsupported)
    );
    // Degenerate computed box fails closed as clip-shape-invalid.
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(2, [10.0, 20.0, 8.0, 50.0], border, ZERO4)),
        Err(RowResolveError::Protocol("clip-shape-invalid"))
    );
    assert_eq!(
        resolve_clip_refbox_words(&refbox_row(1, [10.0, 20.0, 0.0, 50.0], border, padding)),
        Err(RowResolveError::Protocol("clip-shape-invalid"))
    );
    // Malformed rows: unknown kind, non-zero reserved words, non-finite floats.
    let mut bad_kind = refbox_row(1, box_rect, border, padding);
    bad_kind[0] = 6;
    assert_eq!(
        resolve_clip_refbox_words(&bad_kind),
        Err(RowResolveError::Protocol("clip-refbox-invalid"))
    );
    let mut bad_reserved = refbox_row(1, box_rect, border, padding);
    bad_reserved[13] = 1;
    assert_eq!(
        resolve_clip_refbox_words(&bad_reserved),
        Err(RowResolveError::Protocol("clip-refbox-invalid"))
    );
    let mut bad_float = refbox_row(1, box_rect, border, padding);
    bad_float[3] = f32w(f32::NAN);
    assert_eq!(
        resolve_clip_refbox_words(&bad_float),
        Err(RowResolveError::Protocol("clip-refbox-invalid"))
    );
    assert_eq!(
        resolve_clip_refbox_words(&bad_kind[..15]),
        Err(RowResolveError::Protocol("clip-refbox-invalid"))
    );

    // Staged row validation: stride/count/kind/reserved/finite.
    let rows = refbox_row(1, box_rect, border, padding);
    assert_eq!(validate_clip_refbox_rows(&rows, 1), Ok(()));
    assert_eq!(validate_clip_refbox_rows(&[], 3), Ok(()));
    assert_eq!(
        validate_clip_refbox_rows(&rows, 2),
        Err("clip-refbox-row-count-invalid")
    );
    assert_eq!(
        validate_clip_refbox_rows(&rows[..15], 1),
        Err("clip-refbox-row-count-invalid")
    );
    assert_eq!(validate_clip_refbox_rows(&bad_kind, 1), Err("clip-refbox-invalid"));
    assert_eq!(
        validate_clip_refbox_rows(&bad_reserved, 1),
        Err("clip-refbox-invalid")
    );
    assert_eq!(validate_clip_refbox_rows(&bad_float, 1), Err("clip-refbox-invalid"));
}

#[test]
fn clip_refbox_staging_validates_and_resolves_through_build() {
    // One clipped element: rect [10, 20, 100, 50], clip row = inset(10% ...)
    // on a refBox that is deliberately the viewport (wrong) so the per-node
    // padding-box row must take over.
    let nodes = node(-1, 0, 0, 51, 0, u32::MAX, 0, Some([10.0, 20.0, 100.0, 50.0]));
    let styles = with_clip_ref(with_bg(style_row(), [0.5, 0.5, 0.5, 1.0]), 1);
    let mut tables = empty_tables();
    tables.clip_shapes.push(inset_row(
        2,
        [(2, 10.0), (2, 10.0), (2, 10.0), (2, 10.0)],
        [0.0, 0.0, 300.0, 200.0],
    ));

    // Invalid rows fail closed at staging and leave the previous rows intact.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables.clone()))), STATUS_OK);

    let good = refbox_row(2, [10.0, 20.0, 100.0, 50.0], [2.0, 3.0, 4.0, 5.0], ZERO4);
    let mut bad_kind = good;
    bad_kind[0] = 9;
    assert_eq!(set_clip_refbox(handle, &bad_kind), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "clip-refbox-invalid");
    let mut bad_reserved = good;
    bad_reserved[15] = 1;
    assert_eq!(set_clip_refbox(handle, &bad_reserved), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "clip-refbox-invalid");
    let mut bad_float = good;
    bad_float[2] = f32w(f32::INFINITY);
    assert_eq!(set_clip_refbox(handle, &bad_float), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "clip-refbox-invalid");
    // Row count must match the node count (1 node here).
    let two_rows = [good, good].concat();
    assert_eq!(set_clip_refbox(handle, &two_rows), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "clip-refbox-row-count-invalid");

    // Staging the valid padding-box row resolves the inset against the
    // padding box: border insets (2,3,4,5) -> box (15, 22, 92, 44); 10% insets
    // -> left 9.2, right 9.2, top 4.4, bottom 4.4 -> rect [24.2, 26.4, 73.6, 35.2].
    assert_eq!(set_clip_refbox(handle, &good), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let (len, width, height, data) = clip_table_of(handle);
    assert_eq!(height, 1);
    assert_eq!(width, 129);
    assert_eq!(len, 129 * 4);
    // Inset row: kind 2, rect at words 4..8, horizontal 8..12, vertical 12..16.
    assert_eq!(data[0], 2.0);
    assert_eq!(&data[4..8], &[24.2, 26.4, 73.6, 35.2]);
    assert_eq!(&data[8..16], &[0.0; 8]);
    wasm_abi::air_render_session_free(handle);

    // kind 0 row keeps the clip row's stored viewport refBox: 10% of 300/200
    // -> rect [30, 20, 240, 160].
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables.clone()))), STATUS_OK);
    let none_row = refbox_row(0, [10.0, 20.0, 100.0, 50.0], ZERO4, ZERO4);
    assert_eq!(set_clip_refbox(handle, &none_row), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let (_, _, _, data) = clip_table_of(handle);
    assert_eq!(&data[4..8], &[30.0, 20.0, 240.0, 160.0]);
    wasm_abi::air_render_session_free(handle);

    // fill-box / stroke-box rows fail closed as feature 4 at build.
    for kind in [4u32, 5u32] {
        let handle = new_session();
        set_basic(handle, &nodes, &[], &styles);
        assert_eq!(set_side_tables(handle, &stream(&doc(tables.clone()))), STATUS_OK);
        let row = refbox_row(kind, [10.0, 20.0, 100.0, 50.0], ZERO4, ZERO4);
        assert_eq!(set_clip_refbox(handle, &row), STATUS_OK);
        assert_eq!(wasm_abi::air_render_build(handle), STATUS_UNSUPPORTED_FEATURE);
        assert_eq!(
            wasm_abi::air_render_unsupported_feature(handle),
            kernel::FEATURE_CLIP_SHAPE_TABLE
        );
        assert_eq!(wasm_abi::air_render_unsupported_node(handle), 51);
        assert_eq!(wasm_abi::air_render_clip_table_len(handle), 0);
        wasm_abi::air_render_session_free(handle);
    }

    // Degenerate computed padding box fails closed as protocol clip-shape-invalid.
    let handle = new_session();
    set_basic(handle, &nodes, &[], &styles);
    assert_eq!(set_side_tables(handle, &stream(&doc(tables.clone()))), STATUS_OK);
    let degenerate = refbox_row(2, [10.0, 20.0, 8.0, 50.0], [2.0, 3.0, 4.0, 5.0], ZERO4);
    assert_eq!(set_clip_refbox(handle, &degenerate), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_PROTOCOL_ERROR);
    assert_eq!(protocol_error(handle), "clip-shape-invalid");
    wasm_abi::air_render_session_free(handle);
}

// ---------------------------------------------------------------------------
// 5. End-to-end clip table parity for rect()/xywh() + units
// ---------------------------------------------------------------------------

#[test]
fn clip_table_matches_builder_for_rect_xywh_and_units() {
    // Two clipped children: node 1 rect() with em insets, node 2 xywh() with
    // percentage offsets. Element font size 10 px, root font size staged to 16
    // via `air_render_set_context`.
    let nodes = [
        node(-1, 0, 2, 1, 0, u32::MAX, 0, Some([0.0, 0.0, 200.0, 100.0])),
        node(0, 0, 0, 2, 1, u32::MAX, 0, Some([10.0, 20.0, 100.0, 50.0])),
        node(0, 0, 0, 3, 2, u32::MAX, 0, Some([0.0, 0.0, 200.0, 100.0])),
    ]
    .concat();
    let children = [1u32, 2u32];
    let styles = [
        with_bg(style_row(), [0.5, 0.5, 0.5, 1.0]),
        with_clip_ref(with_font_size(with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]), 10.0), 1),
        with_clip_ref(with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]), 2),
    ]
    .concat();

    let mut tables = empty_tables();
    // Row 1: rect(top 1em, right 20px, bottom 10px, left 10px) on refBox
    // (10,20,100,50): top = 10, left = 10, right = 20, bottom = 10 ->
    // rect [20, 30, 70, 30].
    tables.clip_shapes.push(inset_row(
        5,
        [(3, 1.0), (1, 20.0), (1, 10.0), (1, 10.0)],
        [10.0, 20.0, 100.0, 50.0],
    ));
    // Row 2: xywh offsets against refBox (0,0,200,100): left 10%, right 40%
    // (100% - x - w), top 20%, bottom 50% -> rect [20, 20, 100, 30].
    tables.clip_shapes.push(inset_row(
        6,
        [(2, 20.0), (2, 40.0), (2, 50.0), (2, 10.0)],
        [0.0, 0.0, 200.0, 100.0],
    ));

    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(
        wasm_abi::air_render_set_context(handle, 16.0, 512),
        STATUS_OK
    );
    assert_eq!(set_side_tables(handle, &stream(&doc(tables.clone()))), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);

    let mut builder = ClipTableBuilder::new();
    builder.add_shape(ResolvedClipShape::Inset {
        rect: [20.0, 30.0, 70.0, 30.0],
        horizontal: [0.0; 4],
        vertical: [0.0; 4],
    });
    builder.add_shape(ResolvedClipShape::Inset {
        rect: [20.0, 20.0, 100.0, 30.0],
        horizontal: [0.0; 4],
        vertical: [0.0; 4],
    });
    let expected = builder.build().expect("expected clip table");
    let (len, width, height, data) = clip_table_of(handle);
    assert_eq!(height, 2);
    assert_eq!(width, expected.width);
    assert_eq!(len, expected.width * expected.height * 4);
    assert_eq!(data, expected.data);
    wasm_abi::air_render_session_free(handle);
}

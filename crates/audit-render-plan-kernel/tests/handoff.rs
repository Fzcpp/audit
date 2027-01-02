//! M243: render ABI v3 handoff segment consumers (Cargo feature `abi-v3`).
//!
//! Covers the three `cfg(feature = "abi-v3")` exports
//! (`air_render_set_styles_from_segment`,
//! `air_render_set_side_tables_from_segment`,
//! `air_render_set_tree_from_segments`) with synthetic `audit-arena` handoff
//! segments published directly on the test thread: parity against the staged
//! `set_styles` / `set_side_tables` / `set_tree` paths, the full negative
//! matrix (stale generation/epoch, invalid id, wrong kind, length/capacity,
//! misalignment, canonical/empty UST1) with atomic state preservation, and
//! the rev1 StyleRecord acceptance rules.
#![cfg(feature = "abi-v3")]

use audit_arena::handoff::{
    invalidate_all, invalidate_owner, publish, release, reset_thread_for_test, SegmentError,
    KIND_LAYOUT_CHILDREN, KIND_LAYOUT_ROWS, KIND_LAYOUT_TREE_LINKS, KIND_STYLE_ROWS,
    KIND_STYLE_UST1, OWNER_NS_LAYOUT, OWNER_NS_STYLE,
};
use audit_arena::ArenaSlot;
use audit_render_plan_kernel as kernel;
use audit_render_plan_kernel::core_embed;
use audit_render_plan_kernel::session::{MAX_CHILDREN, MAX_NODES};
use audit_render_plan_kernel::style::{decode_style, decode_z_index, StyleError};
use audit_render_plan_kernel::wasm_abi;
use audit_render_plan_kernel::{
    AIR_RENDER_ABI_VERSION, BATCH_STRIDE_U32, INSTANCE_STRIDE_FLOATS, ITEM_MATRIX_STRIDE_FLOATS,
    ITEM_STRIDE_FLOATS, NODE_STRIDE_U32, STATUS_INVALID_HANDLE, STATUS_OK, STATUS_PROTOCOL_ERROR,
    STYLE_STRIDE_U32,
};
use audit_ust1::{
    encode as ust1_encode, encode_canonical as ust1_encode_canonical, GradientRow, GradientStop,
    Length, SideTables, Ust1Document,
};

const STYLE_OWNER: u32 = 11;

fn fresh() {
    reset_thread_for_test();
}

fn f32w(v: f32) -> u32 {
    v.to_bits()
}

// ---------------------------------------------------------------------------
// Session / output helpers (mirroring tests/abi_v2.rs)
// ---------------------------------------------------------------------------

fn style_row() -> Vec<u32> {
    vec![0u32; STYLE_STRIDE_U32]
}

fn with_bg(mut row: Vec<u32>, rgba: [f32; 4]) -> Vec<u32> {
    for i in 0..4 {
        row[89 + i] = f32w(rgba[i]);
    }
    row
}

fn with_border(mut row: Vec<u32>, width: f32, style: u32, rgba: [f32; 4]) -> Vec<u32> {
    row[35] = 1;
    row[36] = f32w(width);
    row[86] = style;
    for i in 0..4 {
        row[97 + i] = f32w(rgba[i]);
    }
    row
}

fn with_z_index(mut row: Vec<u32>, value: i32) -> Vec<u32> {
    row[81] = 1;
    row[82] = value as u32;
    row
}

fn node(
    parent: i32,
    child_start: u32,
    child_count: u32,
    node_id: i32,
    style_row: u32,
    rect: Option<[f32; 4]>,
) -> [u32; NODE_STRIDE_U32] {
    let mut row = [0u32; NODE_STRIDE_U32];
    row[0] = parent as u32;
    row[1] = child_start;
    row[2] = child_count;
    row[3] = node_id as u32;
    row[4] = style_row;
    row[5] = u32::MAX;
    row[6] = 0;
    if let Some(r) = rect {
        row[7] = 1;
        for i in 0..4 {
            row[8 + i] = f32w(r[i]);
        }
    }
    row
}

fn flatten_nodes(rows: &[[u32; NODE_STRIDE_U32]]) -> Vec<u32> {
    let mut out = Vec::with_capacity(rows.len() * NODE_STRIDE_U32);
    for row in rows {
        out.extend_from_slice(row);
    }
    out
}

fn new_session() -> u32 {
    let handle = wasm_abi::air_render_session_new();
    assert_ne!(handle, 0);
    handle
}

fn staged_set_tree(handle: u32, nodes: &[u32], children: &[u32]) -> u32 {
    unsafe {
        wasm_abi::air_render_set_tree(
            handle,
            nodes.as_ptr(),
            nodes.len() as u32,
            children.as_ptr(),
            children.len() as u32,
        )
    }
}

fn staged_set_styles(handle: u32, styles: &[u32]) -> u32 {
    unsafe { wasm_abi::air_render_set_styles(handle, styles.as_ptr(), styles.len() as u32) }
}

fn staged_set_side_tables(handle: u32, words: &[u32]) -> u32 {
    unsafe {
        wasm_abi::air_render_set_side_tables(handle, words.as_ptr(), words.len() as u32)
    }
}

fn set_basic(handle: u32, nodes: &[u32], children: &[u32], styles: &[u32]) {
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, 300.0, 200.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );
    assert_eq!(staged_set_tree(handle, nodes, children), STATUS_OK);
    assert_eq!(staged_set_styles(handle, styles), STATUS_OK);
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

#[derive(Debug, PartialEq)]
struct Snapshot {
    item_count: u32,
    instance_count: u32,
    batch_count: u32,
    items: Vec<u32>,
    matrices: Vec<u32>,
    instances: Vec<u32>,
    batches: Vec<u32>,
    grad: (u32, u32, u32, u32, u32, u32, Vec<u32>),
    clip: (u32, u32, u32, Vec<u32>),
    draw: (u32, Vec<u32>),
    text_shadows: (u32, Vec<u32>),
}

fn snapshot(handle: u32) -> Snapshot {
    let item_count = wasm_abi::air_render_item_count(handle);
    let instance_count = wasm_abi::air_render_instance_count(handle);
    let batch_count = wasm_abi::air_render_batch_count(handle);
    let grad_len = wasm_abi::air_render_grad_table_len(handle);
    let clip_len = wasm_abi::air_render_clip_table_len(handle);
    let draw_count = wasm_abi::air_render_draw_item_count(handle);
    let shadow_count = wasm_abi::air_render_text_shadow_count(handle);
    Snapshot {
        item_count,
        instance_count,
        batch_count,
        items: read_f32_bits(
            wasm_abi::air_render_items_ptr(handle),
            item_count as usize * ITEM_STRIDE_FLOATS,
        ),
        matrices: read_f32_bits(
            wasm_abi::air_render_item_matrices_ptr(handle),
            item_count as usize * ITEM_MATRIX_STRIDE_FLOATS,
        ),
        instances: read_f32_bits(
            wasm_abi::air_render_instances_ptr(handle),
            instance_count as usize * INSTANCE_STRIDE_FLOATS,
        ),
        batches: read_u32s(
            wasm_abi::air_render_batches_ptr(handle),
            batch_count as usize * BATCH_STRIDE_U32,
        ),
        grad: (
            wasm_abi::air_render_grad_table_present(handle),
            grad_len,
            wasm_abi::air_render_grad_table_width(handle),
            wasm_abi::air_render_grad_table_stop_count(handle),
            wasm_abi::air_render_grad_table_used_texels(handle),
            wasm_abi::air_render_grad_table_version(handle),
            read_f32_bits(wasm_abi::air_render_grad_table_ptr(handle), grad_len as usize),
        ),
        clip: (
            clip_len,
            wasm_abi::air_render_clip_table_width(handle),
            wasm_abi::air_render_clip_table_height(handle),
            read_f32_bits(wasm_abi::air_render_clip_table_ptr(handle), clip_len as usize),
        ),
        draw: (
            draw_count,
            read_u32s(wasm_abi::air_render_draw_items_ptr(handle), draw_count as usize),
        ),
        text_shadows: (
            shadow_count,
            read_f32_bits(
                wasm_abi::air_render_text_shadow_ptr(handle),
                shadow_count as usize * 8,
            ),
        ),
    }
}

// ---------------------------------------------------------------------------
// Segment publishing helpers
// ---------------------------------------------------------------------------

fn publish_words(
    slot: ArenaSlot,
    owner_ns: u32,
    owner_handle: u32,
    generation: u32,
    kind: u32,
    words: &[u32],
    align: u32,
) -> Result<u32, SegmentError> {
    let ptr = if words.is_empty() {
        std::ptr::null()
    } else {
        words.as_ptr() as *const u8
    };
    publish(
        slot,
        owner_ns,
        owner_handle,
        generation,
        kind,
        ptr,
        (words.len() * 4) as u32,
        align,
    )
}

fn publish_style(
    generation: u32,
    kind: u32,
    words: &[u32],
    align: u32,
) -> Result<u32, SegmentError> {
    publish_words(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        STYLE_OWNER,
        generation,
        kind,
        words,
        align,
    )
}

fn publish_layout_as(
    owner_handle: u32,
    generation: u32,
    kind: u32,
    words: &[u32],
    align: u32,
) -> Result<u32, SegmentError> {
    publish_words(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        owner_handle,
        generation,
        kind,
        words,
        align,
    )
}

/// Publish a segment whose descriptor carries a fake length/pointer pair.
/// On native (non-wasm32) targets `audit-arena` `publish` skips the linear
/// memory range check, so the consumer's length/capacity guard can be
/// exercised without allocating a 64 MiB buffer; the consumer rejects the
/// descriptor before `resolve` ever dereferences the pointer.
fn publish_fake_len(
    slot: ArenaSlot,
    owner_ns: u32,
    owner_handle: u32,
    generation: u32,
    kind: u32,
    len: u32,
) -> u32 {
    let buf: &'static [u32] = Box::leak(vec![0u32; 16].into_boxed_slice());
    publish(
        slot,
        owner_ns,
        owner_handle,
        generation,
        kind,
        buf.as_ptr() as *const u8,
        len,
        4,
    )
    .unwrap()
}

/// Publish a segment whose pointer is only 1-byte aligned (declared align 1),
/// which the consumer requiring align 4 rejects as `handoff-misaligned`
/// before dereferencing.
fn publish_misaligned(
    slot: ArenaSlot,
    owner_ns: u32,
    owner_handle: u32,
    generation: u32,
    kind: u32,
    len: u32,
) -> u32 {
    #[repr(align(64))]
    struct Aligned([u8; 2048]);
    let buf: &'static mut Aligned = Box::leak(Box::new(Aligned([0u8; 2048])));
    let ptr = unsafe { buf.0.as_ptr().add(1) };
    publish(slot, owner_ns, owner_handle, generation, kind, ptr, len, 1).unwrap()
}

fn words_from_bytes(bytes: &[u8]) -> Vec<u32> {
    assert_eq!(bytes.len() % 4, 0);
    bytes
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

fn gradient_doc() -> Ust1Document {
    let stop = |offset: f32, color: [f32; 4]| GradientStop {
        offset: Length::new(2, offset, 0.0),
        color,
    };
    Ust1Document {
        style_count: 0,
        strings: Vec::new(),
        tables: SideTables {
            gradients: vec![GradientRow {
                kind: 1,
                angle: Length::new(1, 90.0, 0.0),
                center_x: Length::unset(),
                center_y: Length::unset(),
                end_x: Length::unset(),
                end_y: Length::unset(),
                shape: 0,
                size_kind: 0,
                size_x: Length::unset(),
                size_y: Length::unset(),
                stops: vec![
                    stop(0.0, [1.0, 0.0, 0.0, 1.0]),
                    stop(100.0, [0.0, 0.0, 1.0, 1.0]),
                ],
            }],
            ..SideTables::default()
        },
    }
}

// ---------------------------------------------------------------------------
// Shared scene fixtures
// ---------------------------------------------------------------------------

fn two_node_scene() -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    let nodes = flatten_nodes(&[
        node(-1, 0, 1, 1, 0, Some([10.0, 20.0, 100.0, 50.0])),
        node(0, 0, 0, 2, 1, Some([20.0, 30.0, 40.0, 20.0])),
    ]);
    let children = vec![1u32];
    let styles = {
        let mut styles = with_bg(style_row(), [0.25, 0.5, 0.75, 1.0]);
        styles.extend_from_slice(&with_border(style_row(), 2.0, 1, [1.0, 0.0, 0.0, 1.0]));
        styles
    };
    (nodes, children, styles)
}

fn gradient_scene() -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    let nodes = flatten_nodes(&[node(-1, 0, 0, 7, 0, Some([10.0, 20.0, 100.0, 50.0]))]);
    let children = Vec::new();
    let mut style = with_bg(style_row(), [0.0, 0.0, 0.0, 0.0]);
    style[108] = 1; // 1-based gradient row id
    (nodes, children, style)
}

fn z_index_scene(rev1_child: bool) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    let nodes = flatten_nodes(&[
        node(-1, 0, 2, 1, 0, Some([0.0, 0.0, 200.0, 100.0])),
        node(0, 0, 0, 2, 1, Some([10.0, 10.0, 20.0, 20.0])),
        node(0, 0, 0, 3, 2, Some([40.0, 10.0, 20.0, 20.0])),
    ]);
    let children = vec![1u32, 2];
    let mut styles = with_bg(style_row(), [0.5, 0.5, 0.5, 1.0]);
    styles.extend_from_slice(&with_bg(style_row(), [1.0, 0.0, 0.0, 1.0]));
    let mut child1 = with_bg(with_z_index(style_row(), -5), [0.0, 1.0, 0.0, 1.0]);
    if rev1_child {
        child1[0] = 1;
        // Rev1 extension payload (displayOverride, textOverflow, fontChainId,
        // transformPctFlags ...): not consumed by the render slice.
        child1[120] = 2;
        child1[121] = 1;
        child1[124] = 3;
        child1[125] = 1;
    }
    styles.extend_from_slice(&child1);
    (nodes, children, styles)
}

// ---------------------------------------------------------------------------
// Styles segment
// ---------------------------------------------------------------------------

#[test]
fn styles_segment_matches_staged_set_styles_and_handles_empty() {
    fresh();
    let (nodes, children, styles) = two_node_scene();

    let staged_handle = new_session();
    set_basic(staged_handle, &nodes, &children, &styles);
    assert_eq!(wasm_abi::air_render_build(staged_handle), STATUS_OK);
    let expected = snapshot(staged_handle);
    assert_eq!(expected.item_count, 2, "root box + child border/bg box");

    let handle = new_session();
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, 300.0, 200.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );
    assert_eq!(staged_set_tree(handle, &nodes, &children), STATUS_OK);
    let style_id = publish_style(1, KIND_STYLE_ROWS, &styles, 4).unwrap();
    assert_eq!(
        wasm_abi::air_render_set_styles_from_segment(handle, style_id),
        STATUS_OK
    );
    assert_eq!(protocol_error(handle), "");
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(snapshot(handle), expected);

    // The segment path replaces prior styles and clears the diagnostic.
    let other_styles = {
        let mut s = with_bg(style_row(), [0.0, 1.0, 0.0, 1.0]);
        s.extend_from_slice(&style_row());
        s
    };
    let other_id = publish_style(2, KIND_STYLE_ROWS, &other_styles, 4).unwrap();
    assert_eq!(
        wasm_abi::air_render_set_styles_from_segment(handle, other_id),
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 1, "second row has no paint");
    assert_eq!(protocol_error(handle), "");

    // Empty segment (len 0, null ptr) clears the style table.
    let empty_handle = new_session();
    let empty_id = publish_style(3, KIND_STYLE_ROWS, &[], 4).unwrap();
    assert_eq!(
        wasm_abi::air_render_set_styles_from_segment(empty_handle, empty_id),
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(empty_handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(empty_handle), 0);

    assert_eq!(wasm_abi::air_render_session_free(staged_handle), 1);
    assert_eq!(wasm_abi::air_render_session_free(handle), 1);
    assert_eq!(wasm_abi::air_render_session_free(empty_handle), 1);
}

#[test]
fn styles_segment_negative_matrix_is_atomic_and_preserves_outputs() {
    fresh();
    let (nodes, children, styles) = two_node_scene();
    let handle = new_session();
    set_basic(handle, &nodes, &children, &styles);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    let before = snapshot(handle);
    assert_eq!(wasm_abi::air_render_last_status(handle), STATUS_OK);

    let expect_fail = |segment_id: u32, code: &str, label: &str| {
        assert_eq!(
            wasm_abi::air_render_set_styles_from_segment(handle, segment_id),
            STATUS_PROTOCOL_ERROR,
            "{label}"
        );
        assert_eq!(protocol_error(handle), code, "{label}");
        // Failure never touches last_status or clears outputs.
        assert_eq!(wasm_abi::air_render_last_status(handle), STATUS_OK, "{label}");
        assert_eq!(snapshot(handle), before, "{label}: outputs changed");
    };

    // Invalid handle never resolves the segment.
    assert_eq!(
        wasm_abi::air_render_set_styles_from_segment(0, 1),
        STATUS_INVALID_HANDLE
    );
    assert_eq!(
        wasm_abi::air_render_set_styles_from_segment(9999, 1),
        STATUS_INVALID_HANDLE
    );

    expect_fail(0, "handoff-invalid-id", "id 0");
    expect_fail(777, "handoff-invalid-id", "unknown id");

    // Wrong kind (STYLE_UST1 stream published as 512 B rows).
    let ust1_words = vec![0u32; 128];
    let wrong_kind = publish_style(1, KIND_STYLE_UST1, &ust1_words, 4).unwrap();
    expect_fail(wrong_kind, "handoff-kind", "wrong kind");

    // Length not a multiple of 512 bytes.
    let short_words = vec![0u32; 32];
    let bad_len = publish_style(1, KIND_STYLE_ROWS, &short_words, 4).unwrap();
    expect_fail(bad_len, "handoff-len", "short row length");

    // Misaligned descriptor (declared align 1, consumer requires 4).
    let misaligned = publish_misaligned(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        STYLE_OWNER,
        1,
        KIND_STYLE_ROWS,
        512,
    );
    expect_fail(misaligned, "handoff-misaligned", "misaligned");

    // Row count above the 131072-row (64 MiB) segment cap.
    let oversized = publish_fake_len(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        STYLE_OWNER,
        1,
        KIND_STYLE_ROWS,
        ((wasm_abi::MAX_STYLE_SEGMENT_ROWS + 1) * 512) as u32,
    );
    expect_fail(oversized, "handoff-capacity", "row cap");

    // Stale generation: newer publish of the same owner/kind marks the old id
    // stale; invalidate_owner / invalidate_all map to handoff-stale.
    let gen1 = publish_style(5, KIND_STYLE_ROWS, &styles, 4).unwrap();
    let gen2 = publish_style(6, KIND_STYLE_ROWS, &styles, 4).unwrap();
    expect_fail(gen1, "handoff-stale", "stale generation");
    assert_eq!(invalidate_owner(ArenaSlot::Style, STYLE_OWNER), 1);
    expect_fail(gen2, "handoff-stale", "invalidated owner");
    let gen3 = publish_style(7, KIND_STYLE_ROWS, &styles, 4).unwrap();
    assert_eq!(invalidate_all(ArenaSlot::Style), 1);
    expect_fail(gen3, "handoff-stale", "invalidated slot");

    // Released id reports invalid-id.
    let released = publish_style(8, KIND_STYLE_ROWS, &styles, 4).unwrap();
    release(released).unwrap();
    expect_fail(released, "handoff-invalid-id", "released id");

    // A valid segment still works after all failures and clears protocol_error.
    let valid = publish_style(9, KIND_STYLE_ROWS, &styles, 4).unwrap();
    assert_eq!(
        wasm_abi::air_render_set_styles_from_segment(handle, valid),
        STATUS_OK
    );
    assert_eq!(protocol_error(handle), "");
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(snapshot(handle), before);

    assert_eq!(wasm_abi::air_render_session_free(handle), 1);
}

// ---------------------------------------------------------------------------
// Side-table segment
// ---------------------------------------------------------------------------

#[test]
fn side_tables_segment_matches_staged_and_rejects_canonical_empty_bad() {
    fresh();
    let (nodes, children, styles) = gradient_scene();
    let doc = gradient_doc();
    let stream = words_from_bytes(&ust1_encode(&doc).unwrap());
    assert!(stream.len() > 12);

    let staged_handle = new_session();
    set_basic(staged_handle, &nodes, &children, &styles);
    assert_eq!(staged_set_side_tables(staged_handle, &stream), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(staged_handle), STATUS_OK);
    let expected = snapshot(staged_handle);
    assert_eq!(expected.item_count, 1, "gradient item");
    assert_eq!(expected.grad.0, 1, "gradient table present");

    let handle = new_session();
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, 300.0, 200.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );
    assert_eq!(staged_set_tree(handle, &nodes, &children), STATUS_OK);
    assert_eq!(staged_set_styles(handle, &styles), STATUS_OK);
    let stream_id = publish_style(1, KIND_STYLE_UST1, &stream, 4).unwrap();
    assert_eq!(
        wasm_abi::air_render_set_side_tables_from_segment(handle, stream_id),
        STATUS_OK
    );
    assert_eq!(protocol_error(handle), "");
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(snapshot(handle), expected);

    let expect_fail = |segment_id: u32, code: &str, label: &str| {
        assert_eq!(
            wasm_abi::air_render_set_side_tables_from_segment(handle, segment_id),
            STATUS_PROTOCOL_ERROR,
            "{label}"
        );
        assert_eq!(protocol_error(handle), code, "{label}");
        assert_eq!(wasm_abi::air_render_last_status(handle), STATUS_OK, "{label}");
        assert_eq!(snapshot(handle), expected, "{label}: outputs changed");
    };

    assert_eq!(
        wasm_abi::air_render_set_side_tables_from_segment(0, 1),
        STATUS_INVALID_HANDLE
    );
    assert_eq!(
        wasm_abi::air_render_set_side_tables_from_segment(9999, 1),
        STATUS_INVALID_HANDLE
    );
    expect_fail(0, "handoff-invalid-id", "id 0");
    expect_fail(999, "handoff-invalid-id", "unknown id");

    // Wrong kind.
    let rows_words = vec![0u32; 128];
    let wrong_kind = publish_style(1, KIND_STYLE_ROWS, &rows_words, 4).unwrap();
    expect_fail(wrong_kind, "handoff-kind", "wrong kind");

    // len % 4 != 0 (6 raw bytes).
    let raw: &'static [u32] = Box::leak(vec![0u32; 4].into_boxed_slice());
    let bad_len = publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        STYLE_OWNER,
        1,
        KIND_STYLE_UST1,
        raw.as_ptr() as *const u8,
        6,
        4,
    )
    .unwrap();
    expect_fail(bad_len, "handoff-len", "unaligned length");

    // Misaligned.
    let misaligned = publish_misaligned(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        STYLE_OWNER,
        1,
        KIND_STYLE_UST1,
        16,
    );
    expect_fail(misaligned, "handoff-misaligned", "misaligned");

    // Word cap: > UST1_MAX_WORDS (16 MiB words = 64 MiB) words.
    let oversized = publish_fake_len(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        STYLE_OWNER,
        1,
        KIND_STYLE_UST1,
        ((audit_render_plan_kernel::side_tables::MAX_SIDE_TABLE_WORDS + 1) * 4) as u32,
    );
    expect_fail(oversized, "handoff-capacity", "word cap");

    // Stale generation / invalidated owner.
    let gen1 = publish_style(2, KIND_STYLE_UST1, &stream, 4).unwrap();
    let gen2 = publish_style(3, KIND_STYLE_UST1, &stream, 4).unwrap();
    expect_fail(gen1, "handoff-stale", "stale generation");
    assert_eq!(invalidate_owner(ArenaSlot::Style, STYLE_OWNER), 1);
    expect_fail(gen2, "handoff-stale", "invalidated owner");

    // Canonical UST1 stream is rejected with the existing ust1 diagnostic and
    // the previously staged stream stays live.
    let canonical = words_from_bytes(&ust1_encode_canonical(&doc).unwrap());
    let canonical_id = publish_style(4, KIND_STYLE_UST1, &canonical, 4).unwrap();
    expect_fail(canonical_id, "ust1-canonical-stream", "canonical stream");
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(snapshot(handle), expected);

    // Empty segment (len 0) -> ust1-empty-stream, state kept.
    let empty_id = publish_style(5, KIND_STYLE_UST1, &[], 4).unwrap();
    expect_fail(empty_id, "ust1-empty-stream", "empty stream");

    // Bad magic -> ust1-bad-magic, state kept.
    let mut bad_magic = stream.clone();
    bad_magic[0] = 0;
    let bad_magic_id = publish_style(6, KIND_STYLE_UST1, &bad_magic, 4).unwrap();
    expect_fail(bad_magic_id, "ust1-bad-magic", "bad magic");

    // Valid stream still applies after failures.
    let valid_id = publish_style(7, KIND_STYLE_UST1, &stream, 4).unwrap();
    assert_eq!(
        wasm_abi::air_render_set_side_tables_from_segment(handle, valid_id),
        STATUS_OK
    );
    assert_eq!(protocol_error(handle), "");
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(snapshot(handle), expected);

    assert_eq!(wasm_abi::air_render_session_free(staged_handle), 1);
    assert_eq!(wasm_abi::air_render_session_free(handle), 1);
}

// ---------------------------------------------------------------------------
// Tree segments
// ---------------------------------------------------------------------------

#[test]
fn tree_segments_match_staged_set_tree_and_fail_closed() {
    fresh();
    let (nodes, children, styles) = two_node_scene();

    let staged_handle = new_session();
    set_basic(staged_handle, &nodes, &children, &styles);
    assert_eq!(wasm_abi::air_render_build(staged_handle), STATUS_OK);
    let expected = snapshot(staged_handle);
    assert_eq!(expected.item_count, 2);

    let handle = new_session();
    assert_eq!(
        wasm_abi::air_render_set_viewport(handle, 300.0, 200.0, 1.0, 0.0, 0.0),
        STATUS_OK
    );
    assert_eq!(staged_set_styles(handle, &styles), STATUS_OK);
    let nodes_id = publish_layout_as(21, 1, KIND_LAYOUT_TREE_LINKS, &nodes, 4).unwrap();
    let children_id = publish_layout_as(21, 1, KIND_LAYOUT_CHILDREN, &children, 4).unwrap();
    assert_eq!(
        wasm_abi::air_render_set_tree_from_segments(handle, nodes_id, children_id),
        STATUS_OK
    );
    assert_eq!(protocol_error(handle), "");
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(snapshot(handle), expected);

    let expect_fail = |nodes_seg: u32, children_seg: u32, code: &str, label: &str| {
        assert_eq!(
            wasm_abi::air_render_set_tree_from_segments(handle, nodes_seg, children_seg),
            STATUS_PROTOCOL_ERROR,
            "{label}"
        );
        assert_eq!(protocol_error(handle), code, "{label}");
        assert_eq!(wasm_abi::air_render_last_status(handle), STATUS_OK, "{label}");
        assert_eq!(snapshot(handle), expected, "{label}: outputs changed");
    };

    assert_eq!(
        wasm_abi::air_render_set_tree_from_segments(0, nodes_id, children_id),
        STATUS_INVALID_HANDLE
    );
    assert_eq!(
        wasm_abi::air_render_set_tree_from_segments(9999, nodes_id, children_id),
        STATUS_INVALID_HANDLE
    );

    // Invalid ids (nodes first, then children).
    expect_fail(0, children_id, "handoff-invalid-id", "nodes id 0");
    expect_fail(nodes_id, 0, "handoff-invalid-id", "children id 0");
    expect_fail(999, children_id, "handoff-invalid-id", "nodes unknown");
    expect_fail(nodes_id, 999, "handoff-invalid-id", "children unknown");

    // Wrong kinds (separate owners so the reference segments stay live).
    let layout_rows = vec![0u32; 12];
    let wrong_nodes_kind = publish_layout_as(22, 1, KIND_LAYOUT_ROWS, &layout_rows, 4).unwrap();
    expect_fail(wrong_nodes_kind, children_id, "handoff-kind", "nodes wrong kind");
    let wrong_children_kind = publish_layout_as(23, 1, KIND_LAYOUT_TREE_LINKS, &nodes, 4).unwrap();
    expect_fail(nodes_id, wrong_children_kind, "handoff-kind", "children wrong kind");

    // Node length not a multiple of 48 bytes (11 words = 44 B).
    let short_nodes = vec![0u32; 11];
    let bad_nodes_len = publish_layout_as(24, 1, KIND_LAYOUT_TREE_LINKS, &short_nodes, 4).unwrap();
    expect_fail(bad_nodes_len, children_id, "handoff-len", "nodes length");

    // Children length not a multiple of 4 bytes (6 raw bytes).
    let raw: &'static [u32] = Box::leak(vec![0u32; 4].into_boxed_slice());
    let bad_children_len = publish(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        25,
        1,
        KIND_LAYOUT_CHILDREN,
        raw.as_ptr() as *const u8,
        6,
        4,
    )
    .unwrap();
    expect_fail(nodes_id, bad_children_len, "handoff-len", "children length");

    // Node row cap (MAX_NODES + 1 rows) and children cap (MAX_CHILDREN + 1).
    let oversized_nodes = publish_fake_len(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        26,
        1,
        KIND_LAYOUT_TREE_LINKS,
        ((MAX_NODES + 1) * 48) as u32,
    );
    expect_fail(oversized_nodes, children_id, "handoff-capacity", "nodes cap");
    let oversized_children = publish_fake_len(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        27,
        1,
        KIND_LAYOUT_CHILDREN,
        ((MAX_CHILDREN + 1) * 4) as u32,
    );
    expect_fail(nodes_id, oversized_children, "handoff-capacity", "children cap");

    // Misaligned nodes / children.
    let misaligned_nodes = publish_misaligned(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        28,
        1,
        KIND_LAYOUT_TREE_LINKS,
        48,
    );
    expect_fail(misaligned_nodes, children_id, "handoff-misaligned", "nodes misaligned");
    let misaligned_children = publish_misaligned(
        ArenaSlot::Layout,
        OWNER_NS_LAYOUT,
        29,
        1,
        KIND_LAYOUT_CHILDREN,
        4,
    );
    expect_fail(nodes_id, misaligned_children, "handoff-misaligned", "children misaligned");

    // Stale generation: a newer generation of the same owner marks every
    // earlier live segment of that owner stale (both kinds).
    let gen1_nodes = publish_layout_as(40, 1, KIND_LAYOUT_TREE_LINKS, &nodes, 4).unwrap();
    let gen1_children = publish_layout_as(40, 1, KIND_LAYOUT_CHILDREN, &children, 4).unwrap();
    let _gen2_nodes = publish_layout_as(40, 2, KIND_LAYOUT_TREE_LINKS, &nodes, 4).unwrap();
    expect_fail(gen1_nodes, gen1_children, "handoff-stale", "stale nodes");

    // invalidate_all marks every live segment of the slot stale (STALE_EPOCH
    // maps to the same handoff-stale diagnostic).
    let gen1_nodes = publish_layout_as(41, 1, KIND_LAYOUT_TREE_LINKS, &nodes, 4).unwrap();
    let gen1_children = publish_layout_as(41, 1, KIND_LAYOUT_CHILDREN, &children, 4).unwrap();
    assert!(invalidate_all(ArenaSlot::Layout) >= 2);
    expect_fail(gen1_nodes, gen1_children, "handoff-stale", "invalidated layout slot");

    // Atomicity: valid new nodes + invalid children leaves the old tree live.
    let (other_nodes, other_children, other_styles) = z_index_scene(false);
    let new_nodes_id = publish_layout_as(50, 1, KIND_LAYOUT_TREE_LINKS, &other_nodes, 4).unwrap();
    expect_fail(new_nodes_id, 999, "handoff-invalid-id", "valid nodes + bad children");
    let new_children_id = publish_layout_as(50, 1, KIND_LAYOUT_CHILDREN, &other_children, 4).unwrap();
    expect_fail(new_nodes_id, 0, "handoff-invalid-id", "valid nodes + id0 children");
    assert_eq!(
        wasm_abi::air_render_set_tree_from_segments(handle, new_nodes_id, new_children_id),
        STATUS_OK
    );
    assert_eq!(protocol_error(handle), "");
    assert_eq!(staged_set_styles(handle, &other_styles), STATUS_OK);
    assert_eq!(wasm_abi::air_render_build(handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(handle), 3, "root + 2 children");

    // Empty tree segments (null ptr / len 0) clear the tree.
    let empty_handle = new_session();
    let empty_nodes = publish_layout_as(60, 1, KIND_LAYOUT_TREE_LINKS, &[], 4).unwrap();
    let empty_children = publish_layout_as(60, 1, KIND_LAYOUT_CHILDREN, &[], 4).unwrap();
    assert_eq!(
        wasm_abi::air_render_set_tree_from_segments(empty_handle, empty_nodes, empty_children),
        STATUS_OK
    );
    assert_eq!(wasm_abi::air_render_build(empty_handle), STATUS_OK);
    assert_eq!(wasm_abi::air_render_item_count(empty_handle), 0);

    assert_eq!(wasm_abi::air_render_session_free(staged_handle), 1);
    assert_eq!(wasm_abi::air_render_session_free(handle), 1);
    assert_eq!(wasm_abi::air_render_session_free(empty_handle), 1);
}

// ---------------------------------------------------------------------------
// Rev1 StyleRecord acceptance under abi-v3
// ---------------------------------------------------------------------------

#[test]
fn rev1_style_records_accepted_under_abi_v3_with_rev2_extras_and_reserved_rejected() {
    let mut rev0 = style_row();
    rev0[1] = 2;
    rev0[4] = 1;
    rev0[86] = 1;
    rev0[89] = f32w(0.5);
    rev0[92] = f32w(1.0);
    let decoded_rev0 = decode_style(&rev0).unwrap();

    // Rev 1 accepts the M112 payload in words 120..125.
    let mut rev1 = rev0.clone();
    rev1[0] = 1;
    for (i, w) in [120usize, 121, 122, 123, 124, 125].iter().enumerate() {
        rev1[*w] = (i as u32 + 1) * 3;
    }
    let decoded_rev1 = decode_style(&rev1).expect("rev1 accepted under abi-v3");
    assert_eq!(decoded_rev1, decoded_rev0, "rev1 payload words are not reinterpreted");

    // Rev 2 (M369 W3.5 S4b) keeps the rev1 payload and decodes the extras
    // pack words 126/127; rev 3 (M441) keeps that payload and adds word 126
    // bit 20 background-clip:text; rev >= 4 fails closed.
    let mut rev2 = rev0.clone();
    rev2[0] = 2;
    let decoded_rev2 = decode_style(&rev2).expect("rev2 accepted under abi-v3");
    assert_eq!(decoded_rev2.display_none, decoded_rev0.display_none);
    assert_eq!(decoded_rev2.bg_color, decoded_rev0.bg_color);
    assert_eq!(decoded_rev2.mix_blend_mode, 0);
    assert!(!decoded_rev2.background_clip_text);
    let mut rev3 = rev0.clone();
    rev3[0] = 3;
    let decoded_rev3 = decode_style(&rev3).expect("rev3 accepted under abi-v3");
    assert_eq!(decoded_rev3.display_none, decoded_rev0.display_none);
    assert_eq!(decoded_rev3.bg_color, decoded_rev0.bg_color);
    assert!(!decoded_rev3.background_clip_text, "zero-extras rev3 has no clip bit");
    let mut rev3_clip = rev3.clone();
    rev3_clip[126] = 1 << 20;
    let decoded_rev3_clip = decode_style(&rev3_clip).expect("rev3 background-clip:text bit accepted");
    assert!(decoded_rev3_clip.background_clip_text);
    assert_eq!(decoded_rev3_clip.mix_blend_mode, 0);
    for rev in [4u32, u32::MAX] {
        let mut row = rev0.clone();
        row[0] = rev;
        assert_eq!(decode_style(&row), Err(StyleError::Protocol), "rev {rev}");
        assert_eq!(decode_z_index(&row), Err(StyleError::Protocol), "rev {rev} z-index");
    }
    // Rev2 extras fail closed on reserved bits / mismatched textGradient ref.
    let mut bad_rev2 = rev2.clone();
    bad_rev2[126] = 1 << 20;
    assert_eq!(decode_style(&bad_rev2), Err(StyleError::Protocol), "rev2 reserved bit");
    let mut bad_rev2 = rev2.clone();
    bad_rev2[126] = 1 << 10;
    assert_eq!(decode_style(&bad_rev2), Err(StyleError::Protocol), "rev2 textGradient mismatch");
    // Rev3 keeps the rev2 reserved-bit rule for bits 21..31.
    let mut bad_rev3 = rev3.clone();
    bad_rev3[126] = 1 << 21;
    assert_eq!(decode_style(&bad_rev3), Err(StyleError::Protocol), "rev3 reserved bit");

    // Rev1 reserved words 126/127 must stay zero.
    for w in [126usize, 127] {
        let mut row = rev1.clone();
        row[w] = 1;
        assert_eq!(decode_style(&row), Err(StyleError::Protocol), "rev1 word {w}");
    }

    // Rev0 keeps rejecting words 120..127 (no silent reinterpretation).
    for w in 120..128 {
        let mut row = rev0.clone();
        row[w] = 1;
        assert_eq!(decode_style(&row), Err(StyleError::Protocol), "rev0 word {w}");
    }

    // decode_z_index mirrors the schema rev gate (rev 2/3 accepted, rev 4 not).
    assert_eq!(decode_z_index(&rev1), Ok(0));
    let mut z1 = with_z_index(rev1.clone(), -7);
    assert_eq!(decode_z_index(&z1), Ok(-7));
    z1[0] = 2;
    assert_eq!(decode_z_index(&z1), Ok(-7));
    z1[0] = 3;
    assert_eq!(decode_z_index(&z1), Ok(-7));
    z1[0] = 4;
    assert_eq!(decode_z_index(&z1), Err(StyleError::Protocol));
}

#[test]
fn rev1_style_rows_build_identically_and_fail_closed_through_session() {
    fresh();
    let (nodes, children, styles_rev0) = z_index_scene(false);
    let (_, _, styles_rev1) = z_index_scene(true);

    let h0 = new_session();
    set_basic(h0, &nodes, &children, &styles_rev0);
    assert_eq!(wasm_abi::air_render_build(h0), STATUS_OK);
    let snap0 = snapshot(h0);
    assert_eq!(snap0.item_count, 3);

    let h1 = new_session();
    set_basic(h1, &nodes, &children, &styles_rev1);
    assert_eq!(wasm_abi::air_render_build(h1), STATUS_OK);
    assert_eq!(protocol_error(h1), "");
    let snap1 = snapshot(h1);
    assert_eq!(snap1, snap0, "rev1 payload words do not change render output");

    // Negative ordering check: child 3 (rev1 row, z-index -5) paints before
    // child 2 (z-index 0); root first.
    let node_ids: Vec<i32> = snap1
        .items
        .chunks_exact(ITEM_STRIDE_FLOATS)
        .map(|row| f32::from_bits(row[kernel::ITEM_OFF_NODE_ID]) as i32)
        .collect();
    assert_eq!(node_ids, vec![1, 3, 2]);

    // Rev2 (valid extras) and rev3 without extras bits build identically to
    // rev0/rev1. Rev3 word 126 bit 20 (M441 background-clip:text) suppresses
    // the marked node's own background surface: its box item switches to
    // ROLE_CODE_BORDER with transparent fill while unmarked children keep
    // byte-identical item rows.
    {
        let mut rev2_styles = styles_rev1.clone();
        rev2_styles[0] = 2;
        let h2 = new_session();
        set_basic(h2, &nodes, &children, &rev2_styles);
        assert_eq!(wasm_abi::air_render_build(h2), STATUS_OK);
        assert_eq!(protocol_error(h2), "");
        assert_eq!(snapshot(h2), snap0, "rev2 row builds identically");
        assert_eq!(wasm_abi::air_render_session_free(h2), 1);
    }
    {
        let mut rev3_plain_styles = styles_rev1.clone();
        rev3_plain_styles[0] = 3;
        let h3_plain = new_session();
        set_basic(h3_plain, &nodes, &children, &rev3_plain_styles);
        assert_eq!(wasm_abi::air_render_build(h3_plain), STATUS_OK);
        assert_eq!(protocol_error(h3_plain), "");
        assert_eq!(
            snapshot(h3_plain),
            snap0,
            "rev3 row without bit 20 builds identically"
        );
        assert_eq!(wasm_abi::air_render_session_free(h3_plain), 1);

        let mut rev3_styles = styles_rev1.clone();
        rev3_styles[0] = 3;
        rev3_styles[126] = 1 << 20;
        let h3 = new_session();
        set_basic(h3, &nodes, &children, &rev3_styles);
        assert_eq!(wasm_abi::air_render_build(h3), STATUS_OK);
        assert_eq!(protocol_error(h3), "");
        let snap3 = snapshot(h3);
        assert_eq!(snap3.item_count, snap0.item_count);
        fn rows_for_node(snap: &Snapshot, node_id: i32) -> Vec<&[u32]> {
            snap.items
                .chunks_exact(ITEM_STRIDE_FLOATS)
                .filter(|row| f32::from_bits(row[kernel::ITEM_OFF_NODE_ID]) as i32 == node_id)
                .collect()
        }
        let root0 = rows_for_node(&snap0, 1);
        let root3 = rows_for_node(&snap3, 1);
        assert_eq!(root0.len(), 1);
        assert_eq!(root3.len(), 1);
        assert_eq!(
            root0[0][kernel::ITEM_OFF_ROLE],
            (kernel::ROLE_CODE_BACKGROUND as f32).to_bits()
        );
        assert_eq!(
            root3[0][kernel::ITEM_OFF_ROLE],
            (kernel::ROLE_CODE_BORDER as f32).to_bits()
        );
        assert_eq!(
            &root3[0][kernel::ITEM_OFF_COLOR..kernel::ITEM_OFF_COLOR + 4],
            &[0u32; 4]
        );
        assert_ne!(root0[0], root3[0]);
        for idx in 0..ITEM_STRIDE_FLOATS {
            if idx != kernel::ITEM_OFF_ROLE
                && !(kernel::ITEM_OFF_COLOR..kernel::ITEM_OFF_COLOR + 4).contains(&idx)
            {
                assert_eq!(root3[0][idx], root0[0][idx], "root item word {idx} unchanged");
            }
        }
        for child_id in [2, 3] {
            let c0 = rows_for_node(&snap0, child_id);
            let c3 = rows_for_node(&snap3, child_id);
            assert!(!c0.is_empty());
            assert_eq!(c3, c0, "child nodeId {child_id} item rows unchanged");
        }
        assert_eq!(snap3.matrices, snap0.matrices);
        assert_eq!(snap3.batches, snap0.batches);
        assert_eq!(snap3.grad, snap0.grad);
        assert_eq!(snap3.clip, snap0.clip);
        assert_eq!(snap3.draw, snap0.draw);
        assert_eq!(snap3.text_shadows, snap0.text_shadows);
        assert_eq!(snap3.instance_count, snap0.instance_count);
        assert_eq!(
            snap3.instances[INSTANCE_STRIDE_FLOATS..],
            snap0.instances[INSTANCE_STRIDE_FLOATS..],
            "child instances unchanged"
        );
        for idx in 0..INSTANCE_STRIDE_FLOATS {
            if !(16..20).contains(&idx) {
                assert_eq!(
                    snap3.instances[idx], snap0.instances[idx],
                    "root instance word {idx} unchanged"
                );
            }
        }
        assert_eq!(&snap3.instances[16..20], &[0u32; 4]);
        assert_eq!(wasm_abi::air_render_session_free(h3), 1);
    }

    // Rev2-invalid / rev3-invalid / rev4 / rev1-reserved / rev0-reserved style
    // rows fail the build closed.
    for (label, mutate) in [
        ("rev2 reserved bit", (|row: &mut [u32]| {
            row[0] = 2;
            row[126] = 1 << 20;
        }) as fn(&mut [u32])),
        ("rev3 reserved bit", |row: &mut [u32]| {
            row[0] = 3;
            row[126] = 1 << 21;
        }),
        ("rev4", |row: &mut [u32]| row[0] = 4),
        ("rev1 word126", |row: &mut [u32]| {
            row[0] = 1;
            row[126] = 1;
        }),
        ("rev1 word127", |row: &mut [u32]| {
            row[0] = 1;
            row[127] = 1;
        }),
        ("rev0 word120", |row: &mut [u32]| {
            row[120] = 1;
        }),
    ] {
        let mut bad_styles = styles_rev1.clone();
        mutate(&mut bad_styles[..STYLE_STRIDE_U32]);
        let h = new_session();
        set_basic(h, &nodes, &children, &bad_styles);
        assert_eq!(
            wasm_abi::air_render_build(h),
            STATUS_PROTOCOL_ERROR,
            "{label}"
        );
        assert_eq!(protocol_error(h), "style-record-invalid", "{label}");
        assert_eq!(wasm_abi::air_render_item_count(h), 0, "{label}: outputs cleared");
        assert_eq!(wasm_abi::air_render_session_free(h), 1);
    }

    assert_eq!(wasm_abi::air_render_session_free(h0), 1);
    assert_eq!(wasm_abi::air_render_session_free(h1), 1);
}

// ---------------------------------------------------------------------------
// Export surface under abi-v3
// ---------------------------------------------------------------------------

#[cfg(not(feature = "abi-v4"))]
#[test]
fn core_embed_surface_is_55_functions_58_exports_under_abi_v3() {
    assert_eq!(AIR_RENDER_ABI_VERSION, 3);
    assert_eq!(core_embed::EXPORT_FUNCTION_COUNT, 55);
    assert_eq!(core_embed::WASM_EXPORT_COUNT, 58);
    assert_eq!(core_embed::EXPORT_FUNCTION_NAMES.len(), 55);
    for added in [
        "air_render_set_side_tables_from_segment",
        "air_render_set_styles_from_segment",
        "air_render_set_tree_from_segments",
    ] {
        assert!(core_embed::EXPORT_FUNCTION_NAMES.contains(&added), "{added}");
    }
    for pair in core_embed::EXPORT_FUNCTION_NAMES.windows(2) {
        assert!(pair[0] < pair[1], "names not strictly sorted: {pair:?}");
    }
    let symbols = core_embed::export_symbols();
    assert_eq!(symbols.len(), 55);
    assert!(symbols.iter().all(|s| s.address != 0));
    let by_name = |name: &str| symbols.iter().find(|s| s.name == name).unwrap().address;
    assert_eq!(
        by_name("air_render_set_styles_from_segment"),
        wasm_abi::air_render_set_styles_from_segment as *const () as usize
    );
    assert_eq!(
        by_name("air_render_set_side_tables_from_segment"),
        wasm_abi::air_render_set_side_tables_from_segment as *const () as usize
    );
    assert_eq!(
        by_name("air_render_set_tree_from_segments"),
        wasm_abi::air_render_set_tree_from_segments as *const () as usize
    );
    assert_eq!(core_embed::init(), STATUS_OK);
    assert_eq!(wasm_abi::air_render_abi_version(), 3);
}

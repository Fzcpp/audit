//! M247: core ABI v3 layout handoff producer slice S5-2b.
//!
//! Exercises the two `#[cfg(feature = "abi-v3")]` producer exports
//! (`air_layout_publish_segments`, `air_layout_segment_id`) against the staged
//! output pointers on a 4-node corpus (2 styles, 1 text run with explicit
//! advances + glyph/text_out emission):
//!
//! - parity hashes vs the staged output path (rows / lines / glyphs / text_out
//!   / sticky / pseudo / clip / tree links / children bytes identical to the
//!   `air_layout_*_ptr` buffers, and identical across two independently built
//!   sessions), descriptor metadata (kind / slot / owner / generation / align /
//!   len / ptr), per-kind `handoff::validate` alignment rules;
//! - `LAYOUT_TREE_LINKS` 12-u32 node row contents (parent, child_start,
//!   child_count, node_id, style_row, run_row, kind, rect_flags, rect bits) and
//!   `LAYOUT_CHILDREN` CSR;
//! - negatives: publish before output (33), bad handle (32), unknown kinds,
//!   empty glyph/text_out (null ptr + len 0), stale after every mutating
//!   export (relayout / relayout_viewport / apply_delta / set_tree /
//!   set_tree_from_segments / set_side_tables / set_side_tables_ust1_from_segment
//!   / set_clip_shapes / set_pseudo_specs / set_text_options /
//!   register_font_asset / stage_text_run / session_free), tree-link node
//!   count mismatch on pseudo expansion (47, atomic), table-full (51, atomic),
//!   wrong kind / len / misalignment through `handoff::validate`;
//! - generation: `owner_generation` bumps per successful relayout output and
//!   same-generation republish atomically replaces the whole owner segment set.
//!
//! Every test runs inside a freshly spawned thread so the thread-local
//! Layout-slot arena and handoff registry start pristine.

#![cfg(feature = "abi-v3")]

use audit_arena::handoff::{
    self, reset_thread_for_test, SegmentError, KIND_LAYOUT_CHILDREN, KIND_LAYOUT_CLIP_WORDS,
    KIND_LAYOUT_GLYPHS, KIND_LAYOUT_LINES, KIND_LAYOUT_PSEUDO, KIND_LAYOUT_ROWS,
    KIND_LAYOUT_STICKY, KIND_LAYOUT_TEXT_OUT, KIND_LAYOUT_TREE_LINKS, KIND_STYLE_ROWS,
    KIND_STYLE_UST1, OWNER_NS_STYLE,
};
use audit_arena::ArenaSlot;
use audit_layout_kernel::core_embed::v2_abi::*;
use std::ptr;

const STYLE_WORDS: usize = 128;
const W_DISPLAY: usize = 1;
const W_WIDTH_UNIT: usize = 7;
const W_WIDTH_VALUE: usize = 8;
const W_HEIGHT_UNIT: usize = 9;
const W_HEIGHT_VALUE: usize = 10;
const DISPLAY_BLOCK: u32 = 2;
const UNIT_PX: u32 = 1;
const NONE_TEXT_RUN: u32 = u32::MAX;
const NODE_HAS_TEXT: u32 = 1;

const ERR_OK: u32 = 0;
const ERR_INVALID_HANDLE: u32 = 32;
const ERR_SESSION_NOT_READY: u32 = 33;
const HANDOFF_BASE: u32 = V2_ABI_ERR_HANDOFF_BASE;

const ALL_KINDS: [u32; 9] = [
    KIND_LAYOUT_ROWS,
    KIND_LAYOUT_LINES,
    KIND_LAYOUT_GLYPHS,
    KIND_LAYOUT_TEXT_OUT,
    KIND_LAYOUT_STICKY,
    KIND_LAYOUT_PSEUDO,
    KIND_LAYOUT_CLIP_WORDS,
    KIND_LAYOUT_TREE_LINKS,
    KIND_LAYOUT_CHILDREN,
];

fn handoff_code(error: SegmentError) -> u32 {
    HANDOFF_BASE + error.code()
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(move || {
        reset_thread_for_test();
        f();
    })
    .join()
    .expect("thread-local handoff/arena test panicked");
}

fn block_style(width: f32, height: f32) -> Vec<u32> {
    let mut words = vec![0u32; STYLE_WORDS];
    words[W_DISPLAY] = DISPLAY_BLOCK;
    words[W_WIDTH_UNIT] = UNIT_PX;
    words[W_WIDTH_VALUE] = width.to_bits();
    words[W_HEIGHT_UNIT] = UNIT_PX;
    words[W_HEIGHT_VALUE] = height.to_bits();
    words
}

fn header(node_count: u32, style_count: u32, text_run_count: u32) -> V2AbiHeader {
    V2AbiHeader {
        abi_version: V2_ABI_VERSION,
        flags: V2_ABI_HEADER_FLAG_FULL,
        viewport_w: 300.0,
        viewport_h: 200.0,
        root_font_size: 16.0,
        node_count,
        style_count,
        text_run_count,
        font_asset_id: V2_ABI_FONT_ASSET_NONE,
        scroll_x: 0.0,
        scroll_y: 0.0,
        dpr: 1.0,
    }
}

#[derive(Clone)]
struct TreeInput {
    header: V2AbiHeader,
    parent: Vec<i32>,
    style_id: Vec<u32>,
    flags: Vec<u32>,
    text_run_id: Vec<u32>,
    intrinsic_w: Vec<f32>,
    intrinsic_h: Vec<f32>,
    col_span: Vec<u16>,
    row_span: Vec<u16>,
    external: Vec<u32>,
    flat: Vec<u32>,
}

fn tree_from(
    viewport: (f32, f32),
    parents: &[i32],
    style_ids: &[u32],
    flags: &[u32],
    text_run_ids: &[u32],
    external: &[u32],
    styles: &[Vec<u32>],
    text_run_count: u32,
) -> TreeInput {
    let node_count = parents.len();
    let mut h = header(node_count as u32, styles.len() as u32, text_run_count);
    h.viewport_w = viewport.0;
    h.viewport_h = viewport.1;
    let flat = styles
        .iter()
        .flat_map(|row| row.iter().copied())
        .collect::<Vec<u32>>();
    TreeInput {
        header: h,
        parent: parents.to_vec(),
        style_id: style_ids.to_vec(),
        flags: flags.to_vec(),
        text_run_id: text_run_ids.to_vec(),
        intrinsic_w: vec![0.0; node_count],
        intrinsic_h: vec![0.0; node_count],
        col_span: vec![1; node_count],
        row_span: vec![1; node_count],
        external: external.to_vec(),
        flat,
    }
}

/// 4-node corpus: root + 2 block children + 1 text child (run 0 = "ab").
fn corpus_tree(emit_text: bool) -> TreeInput {
    if emit_text {
        tree_from(
            (300.0, 200.0),
            &[-1, 0, 0, 0],
            &[0, 1, 1, 1],
            &[0, 0, 0, NODE_HAS_TEXT],
            &[NONE_TEXT_RUN, NONE_TEXT_RUN, NONE_TEXT_RUN, 0],
            &[100, 101, 102, 103],
            &[block_style(300.0, 200.0), block_style(120.0, 30.0)],
            1,
        )
    } else {
        tree_from(
            (300.0, 200.0),
            &[-1, 0, 0],
            &[0, 1, 1],
            &[0, 0, 0],
            &[NONE_TEXT_RUN; 3],
            &[100, 101, 102],
            &[block_style(300.0, 200.0), block_style(120.0, 30.0)],
            0,
        )
    }
}

struct Stage {
    base: *mut u8,
    cursor: usize,
    capacity: usize,
}

impl Stage {
    fn new(requested: usize) -> Self {
        let base = air_layout_input_ensure_capacity(requested as u32);
        assert!(!base.is_null(), "stage_ensure returned null");
        let capacity = air_layout_input_capacity() as usize;
        assert!(capacity >= requested);
        Self {
            base,
            cursor: 0,
            capacity,
        }
    }

    fn alloc_bytes(&mut self, bytes: usize, align: usize) -> *mut u8 {
        let a = align.max(1);
        self.cursor = (self.cursor + a - 1) & !(a - 1);
        assert!(
            self.cursor + bytes <= self.capacity,
            "stage overflow: {} + {} > {}",
            self.cursor,
            bytes,
            self.capacity
        );
        let p = unsafe { self.base.add(self.cursor) };
        self.cursor += bytes.max(1);
        p
    }

    fn put<T: Copy>(&mut self, value: T) -> *mut T {
        let p = self.alloc_bytes(std::mem::size_of::<T>(), std::mem::align_of::<T>()) as *mut T;
        unsafe { p.write(value) };
        p
    }

    fn put_slice<T: Copy>(&mut self, values: &[T]) -> *mut T {
        if values.is_empty() {
            return ptr::null_mut();
        }
        let p = self.alloc_bytes(
            values.len() * std::mem::size_of::<T>(),
            std::mem::align_of::<T>(),
        ) as *mut T;
        unsafe { std::ptr::copy_nonoverlapping(values.as_ptr(), p, values.len()) };
        p
    }
}

#[allow(clippy::too_many_arguments)]
fn call_set_tree_columns(
    handle: u32,
    header_ptr: *const V2AbiHeader,
    t: &TreeInput,
    stage: &mut Stage,
    style_arg: u32,
    from_segments: bool,
) -> u32 {
    let parent_index = stage.put_slice(&t.parent);
    let style_id = stage.put_slice(&t.style_id);
    let flags = stage.put_slice(&t.flags);
    let text_run_id = stage.put_slice(&t.text_run_id);
    let intrinsic_w = stage.put_slice(&t.intrinsic_w);
    let intrinsic_h = stage.put_slice(&t.intrinsic_h);
    let col_span = stage.put_slice(&t.col_span);
    let row_span = stage.put_slice(&t.row_span);
    let external_node_id = stage.put_slice(&t.external);
    if from_segments {
        air_layout_set_tree_from_segments(
            handle,
            header_ptr,
            parent_index,
            style_id,
            flags,
            text_run_id,
            intrinsic_w,
            intrinsic_h,
            col_span,
            row_span,
            external_node_id,
            style_arg,
        )
    } else {
        let flat = stage.put_slice(&t.flat);
        air_layout_set_tree(
            handle,
            header_ptr,
            parent_index,
            style_id,
            flags,
            text_run_id,
            intrinsic_w,
            intrinsic_h,
            col_span,
            row_span,
            external_node_id,
            flat,
        )
    }
}

fn staged_set_tree(handle: u32, t: &TreeInput) -> u32 {
    let mut stage = Stage::new(16 * 1024);
    let header_ptr = stage.put(t.header) as *const V2AbiHeader;
    call_set_tree_columns(handle, header_ptr, t, &mut stage, 0, false)
}

fn staged_set_tree_from_segments(handle: u32, t: &TreeInput) -> u32 {
    let style_segment = handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        777,
        1,
        KIND_STYLE_ROWS,
        t.flat.as_ptr() as *const u8,
        (t.flat.len() * 4) as u32,
        4,
    )
    .expect("publish STYLE_ROWS");
    let mut stage = Stage::new(16 * 1024);
    let header_ptr = stage.put(t.header) as *const V2AbiHeader;
    let status = call_set_tree_columns(handle, header_ptr, t, &mut stage, style_segment, true);
    handoff::release(style_segment).expect("release temp STYLE_ROWS");
    status
}

fn staged_relayout(handle: u32, hdr: &V2AbiHeader) -> u32 {
    let mut stage = Stage::new(1024);
    let header_ptr = stage.put(*hdr) as *const V2AbiHeader;
    air_layout_relayout(handle, header_ptr, ptr::null(), 0)
}

fn relayout_viewport(handle: u32, w: f32, h: f32) -> u32 {
    air_layout_relayout_viewport(handle, ptr::null(), 0, w, h, 0.0, 0.0, 1.0)
}

fn empty_delta_desc() -> V2AbiDeltaDesc {
    V2AbiDeltaDesc {
        replace_parent_index: ptr::null(),
        replace_style_id: ptr::null(),
        replace_flags: ptr::null(),
        replace_text_run_id: ptr::null(),
        replace_intrinsic_w: ptr::null(),
        replace_intrinsic_h: ptr::null(),
        replace_col_span: ptr::null(),
        replace_row_span: ptr::null(),
        replace_external_node_id: ptr::null(),
        patches: ptr::null(),
        appends: ptr::null(),
        removes: ptr::null(),
        style_upsert_ids: ptr::null(),
        style_upsert_words: ptr::null(),
        style_deletes: ptr::null(),
        text_run_updates: ptr::null(),
        text_run_removals: ptr::null(),
        has_replace_tree: 0,
        replace_node_count: 0,
        patch_count: 0,
        append_count: 0,
        remove_count: 0,
        style_upsert_count: 0,
        style_delete_count: 0,
        has_text_run_count: 0,
        text_run_count: 0,
        text_run_update_count: 0,
        text_run_removal_count: 0,
        _reserved: 0,
    }
}

fn apply_empty_delta(handle: u32) -> u32 {
    let mut stage = Stage::new(256);
    let desc = stage.put(empty_delta_desc()) as *const V2AbiDeltaDesc;
    air_layout_apply_delta(handle, desc)
}

fn stage_text_run_ffi(handle: u32, run_id: u32, text: &str, advances: &[f32]) -> u32 {
    let mut stage = Stage::new(2048);
    let bytes_ptr = stage.put_slice(text.as_bytes());
    let advances_ptr = stage.put_slice(advances);
    let desc = V2AbiTextRunDesc {
        run_id,
        encoding: 0,
        bytes_ptr,
        bytes_len: text.len() as u32,
        font_asset_id: V2_ABI_FONT_ASSET_NONE,
        font_size_px: f32::NAN,
        apply_kerning: 1,
        advances_ptr,
        advances_len: advances.len() as u32,
        metrics_present: 1,
        ascent: 12.0,
        descent: 4.0,
        normal_line_height: 20.0,
        line_ascent: 12.0,
        line_box_height: 20.0,
        trim_width: f32::NAN,
        x_height: 6.0,
        _reserved: 0,
    };
    let desc_ptr = stage.put(desc) as *const V2AbiTextRunDesc;
    air_layout_stage_text_run(handle, desc_ptr)
}

fn build_corpus_session() -> u32 {
    let handle = air_layout_session_new();
    assert_ne!(handle, 0);
    assert_eq!(
        air_layout_set_text_options(handle, V2_TEXT_OPT_EMIT_GLYPHS),
        ERR_OK
    );
    let tree = corpus_tree(true);
    assert_eq!(staged_set_tree(handle, &tree), ERR_OK);
    assert_eq!(
        stage_text_run_ffi(handle, 0, "ab", &[5.0, 5.0]),
        ERR_OK,
        "stage text run"
    );
    assert_eq!(staged_relayout(handle, &tree.header), ERR_OK, "relayout");
    handle
}

fn read_bytes(ptr: *const u8, len: usize) -> Vec<u8> {
    if len == 0 {
        return Vec::new();
    }
    assert!(!ptr.is_null());
    unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec()
}

fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn segment_bytes(id: u32, kind: u32, len: u32, align: u32) -> Vec<u8> {
    handoff::resolve(id, kind, len, align)
        .unwrap_or_else(|error| panic!("resolve kind {kind} id {id}: {error}"))
        .to_vec()
}

fn expected_align(kind: u32) -> u32 {
    match kind {
        KIND_LAYOUT_ROWS => V2_ABI_SEGMENT_ALIGN_ROWS,
        KIND_LAYOUT_LINES => V2_ABI_SEGMENT_ALIGN_LINES,
        KIND_LAYOUT_GLYPHS => V2_ABI_SEGMENT_ALIGN_GLYPHS,
        KIND_LAYOUT_TEXT_OUT => V2_ABI_SEGMENT_ALIGN_TEXT_OUT,
        KIND_LAYOUT_STICKY => V2_ABI_SEGMENT_ALIGN_STICKY,
        KIND_LAYOUT_PSEUDO => V2_ABI_SEGMENT_ALIGN_PSEUDO,
        KIND_LAYOUT_CLIP_WORDS => V2_ABI_SEGMENT_ALIGN_CLIP_WORDS,
        KIND_LAYOUT_TREE_LINKS => V2_ABI_SEGMENT_ALIGN_TREE_LINKS,
        KIND_LAYOUT_CHILDREN => V2_ABI_SEGMENT_ALIGN_CHILDREN,
        other => panic!("unexpected kind {other}"),
    }
}

fn publish_ok(handle: u32) -> [u32; 9] {
    assert_eq!(air_layout_publish_segments(handle), ERR_OK, "publish");
    let ids: Vec<u32> = ALL_KINDS
        .iter()
        .map(|&kind| air_layout_segment_id(handle, kind))
        .collect();
    for (kind, id) in ALL_KINDS.iter().zip(ids.iter()) {
        assert_ne!(*id, 0, "kind {kind} segment id must be live");
    }
    for pair in ids.windows(2) {
        assert_eq!(pair[1], pair[0] + 1, "ids are consecutive in publish order");
    }
    let mut out = [0u32; 9];
    out.copy_from_slice(&ids);
    out
}

#[test]
fn m247_publish_segments_parity_descriptors_and_tree_links() {
    run_isolated(|| {
        let handle = build_corpus_session();
        let generation_before = 1u32;
        // Publish before any publish: no live layout segments.
        for &kind in &ALL_KINDS {
            assert_eq!(air_layout_segment_id(handle, kind), 0);
        }
        assert_eq!(handoff::count(), 0);

        let ids = publish_ok(handle);
        assert_eq!(handoff::count(), 9, "exactly 9 layout segments live");

        let row_count = air_layout_output_count(handle) as usize;
        let line_count = air_layout_lines_count(handle) as usize;
        let glyph_count = air_layout_glyphs_count(handle) as usize;
        let sticky_count = air_layout_sticky_count(handle) as usize;
        let pseudo_count = air_layout_pseudo_count(handle) as usize;
        assert_eq!(row_count, 4);
        assert_eq!(pseudo_count, row_count);
        assert!(line_count > 0);
        assert_eq!(glyph_count, 2, "text run emits 2 glyph rows");
        assert_eq!(sticky_count, 0);

        let rows_bytes = read_bytes(
            air_layout_output_ptr(handle),
            row_count * air_layout_output_stride() as usize,
        );
        let lines_bytes = read_bytes(
            air_layout_lines_ptr(handle),
            line_count * air_layout_lines_stride() as usize,
        );
        let glyphs_bytes = read_bytes(
            air_layout_glyphs_ptr(handle),
            glyph_count * air_layout_glyphs_stride() as usize,
        );
        let text_out_bytes = read_bytes(
            air_layout_text_out_ptr(handle),
            air_layout_text_out_len(handle) as usize,
        );
        assert_eq!(text_out_bytes, b"ab");
        let pseudo_bytes = read_bytes(
            air_layout_pseudo_ptr(handle),
            pseudo_count * V2_ABI_PSEUDO_STRIDE_BYTES,
        );

        let expected_len = |kind: u32| -> u32 {
            match kind {
                KIND_LAYOUT_ROWS => (row_count * V2_ABI_OUTPUT_STRIDE_BYTES) as u32,
                KIND_LAYOUT_LINES => (line_count * V2_ABI_LINE_STRIDE_BYTES) as u32,
                KIND_LAYOUT_GLYPHS => (glyph_count * V2_ABI_GLYPH_STRIDE_BYTES) as u32,
                KIND_LAYOUT_TEXT_OUT => text_out_bytes.len() as u32,
                KIND_LAYOUT_STICKY => (sticky_count * V2_ABI_STICKY_STRIDE_BYTES) as u32,
                KIND_LAYOUT_PSEUDO => pseudo_bytes.len() as u32,
                KIND_LAYOUT_CLIP_WORDS => 0,
                KIND_LAYOUT_TREE_LINKS => (row_count * V2_ABI_TREE_LINK_STRIDE_BYTES) as u32,
                KIND_LAYOUT_CHILDREN => (row_count.saturating_sub(1) * 4) as u32,
                other => panic!("unexpected kind {other}"),
            }
        };

        for (index, &kind) in ALL_KINDS.iter().enumerate() {
            let id = ids[index];
            let align = expected_align(kind);
            let len = expected_len(kind);
            let desc = handoff::desc(id).expect("live segment descriptor");
            assert_eq!(desc.kind, kind, "kind {kind}");
            assert_eq!(desc.slot, ArenaSlot::Layout.index() as u32, "slot");
            assert_eq!(desc.owner_handle, handle, "owner handle");
            assert_eq!(desc.owner_generation, generation_before, "generation");
            assert_eq!(desc.align, align, "declared align kind {kind}");
            assert_eq!(desc.len, len, "length kind {kind}");
            if len == 0 {
                assert_eq!(desc.ptr, 0, "empty segment kind {kind} uses null ptr");
                assert!(handoff::ptr(id).expect("live ptr").is_null());
                assert_eq!(
                    segment_bytes(id, kind, 0, align),
                    Vec::<u8>::new(),
                    "empty segment resolves to empty slice"
                );
            } else {
                assert_ne!(desc.ptr, 0, "non-empty segment kind {kind} has ptr");
                assert_eq!(
                    desc.ptr % align,
                    0,
                    "ptr must satisfy declared alignment kind {kind}"
                );
            }
            assert_eq!(
                handoff::validate(id, kind, len, align),
                Ok(()),
                "validate kind {kind}"
            );
            // Consumer-side checks: wrong kind / wrong length / stricter align.
            assert_eq!(
                handoff::validate(id, if kind == KIND_LAYOUT_ROWS { KIND_LAYOUT_LINES } else { KIND_LAYOUT_ROWS }, len, align),
                Err(SegmentError::KindMismatch)
            );
            assert_eq!(
                handoff::validate(id, kind, len.saturating_add(4), align),
                Err(SegmentError::LenMismatch)
            );
            if align < 8 {
                assert_eq!(
                    handoff::validate(id, kind, len, 8),
                    Err(SegmentError::Misaligned),
                    "align 8 requirement fails on align {align} kind {kind}"
                );
            }
        }

        // Byte parity against the staged output pointer path.
        assert_eq!(
            segment_bytes(ids[0], KIND_LAYOUT_ROWS, expected_len(KIND_LAYOUT_ROWS), 8),
            rows_bytes
        );
        assert_eq!(
            segment_bytes(ids[1], KIND_LAYOUT_LINES, expected_len(KIND_LAYOUT_LINES), 4),
            lines_bytes
        );
        assert_eq!(
            segment_bytes(ids[2], KIND_LAYOUT_GLYPHS, expected_len(KIND_LAYOUT_GLYPHS), 8),
            glyphs_bytes
        );
        assert_eq!(
            segment_bytes(ids[3], KIND_LAYOUT_TEXT_OUT, expected_len(KIND_LAYOUT_TEXT_OUT), 1),
            text_out_bytes
        );
        // No sticky nodes / clip shapes in this corpus: empty null/0 segments.
        assert_eq!(sticky_count, 0);
        assert!(air_layout_sticky_ptr(handle).is_null());
        assert_eq!(air_layout_clip_count(handle), 0);
        assert!(air_layout_clip_ptr(handle).is_null());
        assert_eq!(
            segment_bytes(ids[5], KIND_LAYOUT_PSEUDO, expected_len(KIND_LAYOUT_PSEUDO), 4),
            pseudo_bytes
        );

        // LAYOUT_TREE_LINKS: render node row layout [parent, child_start,
        // child_count, node_id, style_row, run_row, kind, rect_flags, rect xywh].
        let links = segment_bytes(
            ids[7],
            KIND_LAYOUT_TREE_LINKS,
            expected_len(KIND_LAYOUT_TREE_LINKS),
            4,
        );
        assert_eq!(links.len(), 4 * 48);
        let link_word = |row: usize, word: usize| read_u32_le(&links, row * 48 + word * 4);
        let expected_nodes: [(u32, u32, u32, u32, u32, u32, u32); 4] = [
            // (parent, child_start, child_count, node_id, style_row, run_row, kind)
            (u32::MAX, 0, 3, 100, 0, NONE_TEXT_RUN, 0),
            (0, 3, 0, 101, 1, NONE_TEXT_RUN, 0),
            (0, 3, 0, 102, 1, NONE_TEXT_RUN, 0),
            (0, 3, 0, 103, 1, 0, 1),
        ];
        for (row, node) in expected_nodes.iter().enumerate() {
            assert_eq!(link_word(row, 0), node.0, "row {row} parent");
            assert_eq!(link_word(row, 1), node.1, "row {row} child_start");
            assert_eq!(link_word(row, 2), node.2, "row {row} child_count");
            assert_eq!(link_word(row, 3), node.3, "row {row} node_id");
            assert_eq!(link_word(row, 4), node.4, "row {row} style_row");
            assert_eq!(link_word(row, 5), node.5, "row {row} run_row");
            assert_eq!(link_word(row, 6), node.6, "row {row} kind");
            assert_eq!(link_word(row, 7), 1, "row {row} rect_flags has_rect");
            for k in 0..4 {
                assert_eq!(
                    link_word(row, 8 + k),
                    read_u32_le(&rows_bytes, row * V2_ABI_OUTPUT_STRIDE_BYTES + 8 + k * 4),
                    "row {row} rect word {k} equals output rect_border bits"
                );
            }
        }
        // LAYOUT_CHILDREN: root children CSR [1, 2, 3].
        let children = segment_bytes(
            ids[8],
            KIND_LAYOUT_CHILDREN,
            expected_len(KIND_LAYOUT_CHILDREN),
            4,
        );
        assert_eq!(children.len(), 12);
        assert_eq!(read_u32_le(&children, 0), 1);
        assert_eq!(read_u32_le(&children, 4), 2);
        assert_eq!(read_u32_le(&children, 8), 3);

        // Parity hashes across two independently built sessions on the same corpus.
        let other = build_corpus_session();
        let other_ids = publish_ok(other);
        for (index, &kind) in ALL_KINDS.iter().enumerate() {
            let len = expected_len(kind);
            let align = expected_align(kind);
            let a = segment_bytes(ids[index], kind, len, align);
            let b = segment_bytes(other_ids[index], kind, len, align);
            assert_eq!(fnv1a64(&a), fnv1a64(&b), "parity hash kind {kind}");
            assert_eq!(a, b, "byte parity kind {kind}");
        }
        assert_eq!(air_layout_segment_id(other, 7), 0, "FONT_ADVANCES not owned");
        air_layout_session_free(other);

        // Same-generation republish atomically replaces the owner's segment set.
        let republished = publish_ok(handle);
        for &old_id in &ids {
            assert_eq!(
                handoff::desc(old_id),
                Err(SegmentError::StaleGeneration),
                "prior segment id becomes stale on replace"
            );
        }
        assert!(republished[0] > ids[8], "new ids are monotonic");
        assert_eq!(handoff::count(), 9, "replace keeps 9 live segments");
        for (index, &kind) in ALL_KINDS.iter().enumerate() {
            let desc = handoff::desc(republished[index]).expect("republished live");
            assert_eq!(desc.owner_generation, generation_before);
            assert_eq!(desc.kind, kind);
        }
        assert_eq!(
            segment_bytes(
                republished[0],
                KIND_LAYOUT_ROWS,
                expected_len(KIND_LAYOUT_ROWS),
                8
            ),
            rows_bytes
        );

        // Relayout bumps output_generation and invalidates prior segments.
        assert_eq!(relayout_viewport(handle, 300.0, 200.0), ERR_OK);
        for &kind in &ALL_KINDS {
            assert_eq!(air_layout_segment_id(handle, kind), 0, "stale cached id");
        }
        for &id in &republished {
            assert_eq!(
                handoff::desc(id),
                Err(SegmentError::StaleGeneration),
                "relayout invalidates prior segments"
            );
        }
        assert_eq!(handoff::count(), 0);
        let gen2 = publish_ok(handle);
        for &id in &gen2 {
            assert_eq!(
                handoff::desc(id).expect("gen2 live").owner_generation,
                2,
                "owner_generation bumps per successful relayout output"
            );
        }

        air_layout_session_free(handle);
        assert_eq!(
            handoff::desc(gen2[0]),
            Err(SegmentError::StaleGeneration),
            "session_free invalidates segments"
        );
        assert_eq!(handoff::count(), 0, "session_free retires all live segments");
    });
}

#[test]
fn m247_publish_before_output_bad_handle_kinds_and_empty_glyph_text_out() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        // Before any output: 33 SESSION_NOT_READY; bad handles: 32.
        assert_eq!(air_layout_publish_segments(handle), ERR_SESSION_NOT_READY);
        assert_eq!(air_layout_publish_segments(0), ERR_INVALID_HANDLE);
        assert_eq!(air_layout_publish_segments(9999), ERR_INVALID_HANDLE);
        for &kind in &ALL_KINDS {
            assert_eq!(air_layout_segment_id(handle, kind), 0);
        }
        assert_eq!(air_layout_segment_id(0, KIND_LAYOUT_ROWS), 0);
        assert_eq!(air_layout_segment_id(9999, KIND_LAYOUT_ROWS), 0);
        for bad_kind in [0u32, 1, 2, 7, 13, u32::MAX] {
            assert_eq!(air_layout_segment_id(handle, bad_kind), 0, "kind {bad_kind}");
        }

        // Tree committed but not laid out yet: still no output.
        let tree = corpus_tree(false);
        assert_eq!(staged_set_tree(handle, &tree), ERR_OK);
        assert_eq!(air_layout_publish_segments(handle), ERR_SESSION_NOT_READY);
        assert_eq!(handoff::count(), 0);
        air_layout_session_free(handle);

        // No text / glyph options: GLYPHS and TEXT_OUT publish null ptr + len 0.
        let handle = air_layout_session_new();
        assert_eq!(staged_set_tree(handle, &tree), ERR_OK);
        assert_eq!(staged_relayout(handle, &tree.header), ERR_OK);
        let ids = publish_ok(handle);
        let glyphs_desc = handoff::desc(ids[2]).expect("glyphs desc");
        assert_eq!(glyphs_desc.kind, KIND_LAYOUT_GLYPHS);
        assert_eq!(glyphs_desc.len, 0);
        assert_eq!(glyphs_desc.ptr, 0);
        assert_eq!(glyphs_desc.align, 8);
        assert_eq!(handoff::validate(ids[2], KIND_LAYOUT_GLYPHS, 0, 8), Ok(()));
        assert_eq!(segment_bytes(ids[2], KIND_LAYOUT_GLYPHS, 0, 8), Vec::<u8>::new());
        assert!(handoff::ptr(ids[2]).expect("glyphs ptr").is_null());

        let text_desc = handoff::desc(ids[3]).expect("text_out desc");
        assert_eq!(text_desc.kind, KIND_LAYOUT_TEXT_OUT);
        assert_eq!(text_desc.len, 0);
        assert_eq!(text_desc.ptr, 0);
        assert_eq!(text_desc.align, 1);
        assert_eq!(handoff::validate(ids[3], KIND_LAYOUT_TEXT_OUT, 0, 1), Ok(()));
        assert_eq!(segment_bytes(ids[3], KIND_LAYOUT_TEXT_OUT, 0, 1), Vec::<u8>::new());

        // Sticky + clip words are empty here too (null ptr + len 0).
        for kind_index in [4usize, 6] {
            let desc = handoff::desc(ids[kind_index]).expect("empty desc");
            assert_eq!(desc.len, 0, "kind {}", desc.kind);
            assert_eq!(desc.ptr, 0, "kind {}", desc.kind);
        }

        // Tree links for the 3-node block corpus.
        let links = segment_bytes(
            ids[7],
            KIND_LAYOUT_TREE_LINKS,
            handoff::desc(ids[7]).expect("links desc").len,
            4,
        );
        assert_eq!(links.len(), 3 * 48);
        let children = segment_bytes(
            ids[8],
            KIND_LAYOUT_CHILDREN,
            handoff::desc(ids[8]).expect("children desc").len,
            4,
        );
        assert_eq!(children.len(), 8);
        assert_eq!(read_u32_le(&children, 0), 1);
        assert_eq!(read_u32_le(&children, 4), 2);

        air_layout_session_free(handle);
        assert_eq!(handoff::count(), 0);
    });
}

#[test]
fn m247_every_mutating_export_invalidates_owner_segments() {
    run_isolated(|| {
        let assert_stale_all = |handle: u32, ids: &[u32; 9], label: &str| {
            for &id in ids {
                assert_eq!(
                    handoff::desc(id),
                    Err(SegmentError::StaleGeneration),
                    "{label}: segment {id} must be stale"
                );
            }
            for &kind in &ALL_KINDS {
                assert_eq!(
                    air_layout_segment_id(handle, kind),
                    0,
                    "{label}: cached segment id kind {kind} must clear"
                );
            }
        };

        // relayout
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        let tree = corpus_tree(true);
        assert_eq!(staged_relayout(handle, &tree.header), ERR_OK);
        assert_stale_all(handle, &ids, "relayout");
        assert_eq!(handoff::count(), 0);
        air_layout_session_free(handle);

        // relayout_viewport
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        assert_eq!(relayout_viewport(handle, 300.0, 200.0), ERR_OK);
        assert_stale_all(handle, &ids, "relayout_viewport");
        air_layout_session_free(handle);

        // apply_delta: invalidates and clears output (publish -> 33)
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        assert_eq!(apply_empty_delta(handle), ERR_OK);
        assert_stale_all(handle, &ids, "apply_delta");
        assert_eq!(air_layout_publish_segments(handle), ERR_SESSION_NOT_READY);
        air_layout_session_free(handle);

        // set_tree
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        let tree = corpus_tree(true);
        assert_eq!(staged_set_tree(handle, &tree), ERR_OK);
        assert_stale_all(handle, &ids, "set_tree");
        assert_eq!(air_layout_publish_segments(handle), ERR_SESSION_NOT_READY);
        air_layout_session_free(handle);

        // set_tree_flat_styles shares the same commit path as set_tree.
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        {
            let mut stage = Stage::new(16 * 1024);
            let header_ptr = stage.put(tree.header) as *const V2AbiHeader;
            let parent = stage.put_slice(&tree.parent);
            let style_id = stage.put_slice(&tree.style_id);
            let flags = stage.put_slice(&tree.flags);
            let text_run_id = stage.put_slice(&tree.text_run_id);
            let intrinsic_w = stage.put_slice(&tree.intrinsic_w);
            let intrinsic_h = stage.put_slice(&tree.intrinsic_h);
            let col_span = stage.put_slice(&tree.col_span);
            let row_span = stage.put_slice(&tree.row_span);
            let external = stage.put_slice(&tree.external);
            let flat = stage.put_slice(&tree.flat);
            assert_eq!(
                air_layout_set_tree_flat_styles(
                    handle,
                    header_ptr,
                    parent,
                    style_id,
                    flags,
                    text_run_id,
                    intrinsic_w,
                    intrinsic_h,
                    col_span,
                    row_span,
                    external,
                    flat,
                ),
                ERR_OK
            );
        }
        assert_stale_all(handle, &ids, "set_tree_flat_styles");
        air_layout_session_free(handle);

        // set_tree_from_segments
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        assert_eq!(staged_set_tree_from_segments(handle, &tree), ERR_OK);
        assert_stale_all(handle, &ids, "set_tree_from_segments");
        air_layout_session_free(handle);

        // set_side_tables (empty clears)
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        assert_eq!(air_layout_set_side_tables(handle, ptr::null(), 0), ERR_OK);
        assert_stale_all(handle, &ids, "set_side_tables");
        air_layout_session_free(handle);

        // set_side_tables_ust1_from_segment (empty segment clears)
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        let empty_ust1 = handoff::publish(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            778,
            1,
            KIND_STYLE_UST1,
            ptr::null(),
            0,
            4,
        )
        .expect("publish empty STYLE_UST1");
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, empty_ust1),
            ERR_OK
        );
        assert_stale_all(handle, &ids, "set_side_tables_ust1_from_segment");
        handoff::release(empty_ust1).expect("release empty ust1");
        air_layout_session_free(handle);

        // set_clip_shapes (empty clears)
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        assert_eq!(air_layout_set_clip_shapes(handle, ptr::null(), 0), ERR_OK);
        assert_stale_all(handle, &ids, "set_clip_shapes");
        air_layout_session_free(handle);

        // set_pseudo_specs (empty clears)
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        assert_eq!(air_layout_set_pseudo_specs(handle, ptr::null(), 0), ERR_OK);
        assert_stale_all(handle, &ids, "set_pseudo_specs");
        air_layout_session_free(handle);

        // set_text_options
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        assert_eq!(air_layout_set_text_options(handle, 0), ERR_OK);
        assert_stale_all(handle, &ids, "set_text_options");
        air_layout_session_free(handle);

        // register_font_asset (valid v1 FAF1 fixture)
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        let fixture: &[u8] = include_bytes!("fixtures/font_asset_v1.faf1");
        let mut stage = Stage::new(4096);
        let font_ptr = stage.put_slice(fixture) as *const u8;
        assert_eq!(
            air_layout_register_font_asset(handle, 5, font_ptr, fixture.len() as u32),
            ERR_OK
        );
        assert_stale_all(handle, &ids, "register_font_asset");
        air_layout_session_free(handle);

        // stage_text_run
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        assert_eq!(stage_text_run_ffi(handle, 0, "cd", &[5.0, 5.0]), ERR_OK);
        assert_stale_all(handle, &ids, "stage_text_run");
        air_layout_session_free(handle);

        // Failed mutation still invalidates (fail-closed): bad relayout header.
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        let mut bad_header = corpus_tree(true).header;
        bad_header.viewport_w = f32::NAN;
        assert_ne!(staged_relayout(handle, &bad_header), ERR_OK);
        assert_stale_all(handle, &ids, "failed relayout");
        air_layout_session_free(handle);

        // session_free
        let handle = build_corpus_session();
        let ids = publish_ok(handle);
        air_layout_session_free(handle);
        assert_stale_all(handle, &ids, "session_free");
        assert_eq!(handoff::count(), 0);
    });
}

#[test]
fn m247_tree_links_fail_closed_on_pseudo_expansion_and_table_full() {
    run_isolated(|| {
        // Pseudo expansion adds output rows: node count mismatch fails closed (47)
        // atomically, no segments published.
        let handle = build_corpus_session();
        let mut stage = Stage::new(1024);
        let desc = V2AbiPseudoSpecDesc {
            origin_row: 0,
            kind: 1, // ::before
            style_id: 1,
            text_run_id: NONE_TEXT_RUN,
            display_none: 0,
            flags_extra: 0,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
        };
        let desc_ptr = stage.put(desc);
        assert_eq!(air_layout_set_pseudo_specs(handle, desc_ptr, 1), ERR_OK);
        let tree = corpus_tree(true);
        assert_eq!(staged_relayout(handle, &tree.header), ERR_OK);
        assert!(
            air_layout_output_count(handle) as usize > 4,
            "pseudo expansion must add output rows"
        );
        assert_eq!(
            air_layout_publish_segments(handle),
            handoff_code(SegmentError::LenMismatch),
            "tree link node count mismatch fails closed with 44 + LenMismatch"
        );
        for &kind in &ALL_KINDS {
            assert_eq!(air_layout_segment_id(handle, kind), 0);
        }
        assert_eq!(handoff::count(), 0, "failed publish is atomic (no segments)");

        // Clearing the pseudo specs restores the node-count match and publish.
        assert_eq!(air_layout_set_pseudo_specs(handle, ptr::null(), 0), ERR_OK);
        assert_eq!(staged_relayout(handle, &tree.header), ERR_OK);
        let ids = publish_ok(handle);
        assert_eq!(handoff::desc(ids[7]).expect("links").len, 4 * 48);
        air_layout_session_free(handle);
        assert_eq!(handoff::count(), 0);

        // Table full: 56 dummy live segments leave 8 slots for a 9-kind batch.
        let dummy_buf = vec![0u32; 2];
        let mut dummies = Vec::new();
        for owner in 0..56u32 {
            let id = handoff::publish(
                ArenaSlot::Style,
                OWNER_NS_STYLE,
                5000 + owner,
                1,
                KIND_STYLE_ROWS,
                dummy_buf.as_ptr() as *const u8,
                8,
                4,
            )
            .expect("publish dummy segment");
            dummies.push(id);
        }
        assert_eq!(handoff::count(), 56);

        let handle = build_corpus_session();
        assert_eq!(
            air_layout_publish_segments(handle),
            handoff_code(SegmentError::TableFullOrOom),
            "9 new segments do not fit in 8 free slots"
        );
        for &kind in &ALL_KINDS {
            assert_eq!(air_layout_segment_id(handle, kind), 0, "no partial publish");
        }
        assert_eq!(handoff::count(), 56, "failed batch leaves count unchanged");
        assert_eq!(
            handoff::desc(dummies[0]).expect("dummy stays live").owner_handle,
            5000
        );

        // Free one dummy: 55 live, 9 free -> publish succeeds and fills the table.
        handoff::release(dummies[0]).expect("release dummy 0");
        assert_eq!(handoff::count(), 55);
        let ids = publish_ok(handle);
        assert_eq!(handoff::count(), 64, "table is exactly full");
        // Republishing at the same generation reclaims the owner's 9 entries
        // and succeeds even with the table full.
        let republished = publish_ok(handle);
        assert_eq!(handoff::count(), 64);
        assert!(republished[0] > ids[8]);
        air_layout_session_free(handle);
        assert_eq!(handoff::count(), 55, "freeing the session retires its 9 segments");
    });
}

#[test]
fn m247_generation_and_delta_cycle() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        let tree = corpus_tree(true);
        assert_eq!(staged_set_tree(handle, &tree), ERR_OK);
        assert_eq!(stage_text_run_ffi(handle, 0, "ab", &[5.0, 5.0]), ERR_OK);
        assert_eq!(staged_relayout(handle, &tree.header), ERR_OK);
        let gen1 = publish_ok(handle);
        for &id in &gen1 {
            assert_eq!(handoff::desc(id).expect("gen1").owner_generation, 1);
        }

        // apply_delta clears output and invalidates segments; publish -> 33.
        assert_eq!(apply_empty_delta(handle), ERR_OK);
        for &kind in &ALL_KINDS {
            assert_eq!(air_layout_segment_id(handle, kind), 0);
        }
        for &id in &gen1 {
            assert_eq!(handoff::desc(id), Err(SegmentError::StaleGeneration));
        }
        assert_eq!(air_layout_publish_segments(handle), ERR_SESSION_NOT_READY);

        // Next successful relayout bumps the generation to 2.
        let live_header = V2AbiHeader {
            node_count: 4,
            style_count: 2,
            text_run_count: 1,
            ..tree.header
        };
        assert_eq!(staged_relayout(handle, &live_header), ERR_OK);
        let gen2 = publish_ok(handle);
        for &id in &gen2 {
            assert_eq!(handoff::desc(id).expect("gen2").owner_generation, 2);
        }

        // relayout_viewport -> generation 3.
        assert_eq!(relayout_viewport(handle, 320.0, 200.0), ERR_OK);
        let gen3 = publish_ok(handle);
        for &id in &gen3 {
            assert_eq!(handoff::desc(id).expect("gen3").owner_generation, 3);
        }
        air_layout_session_free(handle);
        assert_eq!(handoff::count(), 0);
    });
}

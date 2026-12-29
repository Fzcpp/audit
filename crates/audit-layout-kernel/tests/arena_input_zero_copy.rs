//! M209: layout kernel inputs are parsed zero-copy from the shared
//! `audit-arena` Layout slot. FFI input pointers are validated against the
//! slot window fail-closed (null / misaligned / oversized / truncated /
//! out-of-slot / stale relocation) and session state stays atomic on failure.
//!
//! Every test runs inside its own freshly spawned thread so the thread-local
//! arena singleton starts from a pristine state regardless of test ordering.

use audit_arena::{stage_ensure, FONT_SLOT, RENDER_SLOT, SLOT_ALIGN};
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
const HAS_TEXT: u32 = 1 << 0;

const FAF1_V1: &[u8] = include_bytes!("fixtures/font_asset_v1.faf1");

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("thread-local arena test panicked");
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

/// Bump allocator over the Layout slot staged through the public host API
/// (`air_layout_input_ensure_capacity`). All pointers stay inside the slot
/// window and the slot never relocates while a `Stage` is alive.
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

fn block_tree(width: f32, height: f32, external: u32) -> TreeInput {
    let mut h = header(1, 1, 0);
    h.viewport_w = 300.0;
    h.viewport_h = 200.0;
    TreeInput {
        header: h,
        parent: vec![-1],
        style_id: vec![0],
        flags: vec![0],
        text_run_id: vec![NONE_TEXT_RUN],
        intrinsic_w: vec![0.0],
        intrinsic_h: vec![0.0],
        col_span: vec![1],
        row_span: vec![1],
        external: vec![external],
        flat: block_style(width, height),
    }
}

fn text_tree(external: u32) -> TreeInput {
    let mut h = header(1, 1, 1);
    h.viewport_w = 200.0;
    h.viewport_h = 100.0;
    TreeInput {
        header: h,
        parent: vec![-1],
        style_id: vec![0],
        flags: vec![HAS_TEXT],
        text_run_id: vec![0],
        intrinsic_w: vec![0.0],
        intrinsic_h: vec![0.0],
        col_span: vec![1],
        row_span: vec![1],
        external: vec![external],
        flat: block_style(200.0, 100.0),
    }
}

fn stage_tree(handle: u32, t: &TreeInput) -> u32 {
    let mut stage = Stage::new(4096);
    let header_ptr = stage.put(t.header) as *const V2AbiHeader;
    let parent = stage.put_slice(&t.parent);
    let style_id = stage.put_slice(&t.style_id);
    let flags = stage.put_slice(&t.flags);
    let text_run_id = stage.put_slice(&t.text_run_id);
    let intrinsic_w = stage.put_slice(&t.intrinsic_w);
    let intrinsic_h = stage.put_slice(&t.intrinsic_h);
    let col_span = stage.put_slice(&t.col_span);
    let row_span = stage.put_slice(&t.row_span);
    let external = stage.put_slice(&t.external);
    let flat = stage.put_slice(&t.flat);
    air_layout_set_tree(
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
    )
}

fn stage_relayout(handle: u32, hdr: &V2AbiHeader, dirty: &[u32]) -> u32 {
    let mut stage = Stage::new(4096);
    let header_ptr = stage.put(*hdr) as *const V2AbiHeader;
    let dirty_ptr = stage.put_slice(dirty);
    air_layout_relayout(handle, header_ptr, dirty_ptr, dirty.len() as u32)
}

fn text_run_desc(text: &str, advances: &[f32]) -> V2AbiTextRunDesc {
    V2AbiTextRunDesc {
        run_id: 0,
        encoding: V2AbiTextEncoding::Utf8.as_u32(),
        bytes_ptr: text.as_ptr(),
        bytes_len: text.len() as u32,
        font_asset_id: V2_ABI_FONT_ASSET_NONE,
        font_size_px: f32::NAN,
        apply_kerning: 1,
        advances_ptr: advances.as_ptr(),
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
    }
}

fn stage_text_run_call(handle: u32, desc: &V2AbiTextRunDesc) -> u32 {
    let mut stage = Stage::new(2048);
    let mut staged = *desc;
    if !desc.bytes_ptr.is_null() && desc.bytes_len > 0 {
        let bytes = unsafe { std::slice::from_raw_parts(desc.bytes_ptr, desc.bytes_len as usize) };
        staged.bytes_ptr = stage.put_slice(bytes) as *const u8;
    }
    if !desc.advances_ptr.is_null() && desc.advances_len > 0 {
        let advances =
            unsafe { std::slice::from_raw_parts(desc.advances_ptr, desc.advances_len as usize) };
        staged.advances_ptr = stage.put_slice(advances) as *const f32;
    }
    let p = stage.put(staged) as *const V2AbiTextRunDesc;
    air_layout_stage_text_run(handle, p)
}

fn apply_append(handle: u32, row: &V2AbiNewRowDesc) -> u32 {
    let mut stage = Stage::new(1024);
    let row_ptr = stage.put(*row) as *const V2AbiNewRowDesc;
    let mut desc = empty_delta_desc();
    desc.appends = row_ptr;
    desc.append_count = 1;
    let desc_ptr = stage.put(desc) as *const V2AbiDeltaDesc;
    air_layout_apply_delta(handle, desc_ptr)
}

fn apply_text_run_update(
    handle: u32,
    run_id: u32,
    text: &str,
    advances: &[f32],
    text_run_count: u32,
) -> u32 {
    let mut stage = Stage::new(2048);
    let bytes = stage.put_slice(text.as_bytes()) as *const u8;
    let adv = stage.put_slice(advances) as *const f32;
    let td = V2AbiTextRunDesc {
        run_id,
        encoding: V2AbiTextEncoding::Utf8.as_u32(),
        bytes_ptr: bytes,
        bytes_len: text.len() as u32,
        font_asset_id: V2_ABI_FONT_ASSET_NONE,
        font_size_px: f32::NAN,
        apply_kerning: 1,
        advances_ptr: adv,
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
    let td_ptr = stage.put(td) as *const V2AbiTextRunDesc;
    let mut desc = empty_delta_desc();
    desc.has_text_run_count = 1;
    desc.text_run_count = text_run_count;
    desc.text_run_updates = td_ptr;
    desc.text_run_update_count = 1;
    let desc_ptr = stage.put(desc) as *const V2AbiDeltaDesc;
    air_layout_apply_delta(handle, desc_ptr)
}

fn out_bytes(handle: u32) -> Vec<u8> {
    let count = air_layout_output_count(handle) as usize;
    if count == 0 {
        return Vec::new();
    }
    let ptr = air_layout_output_ptr(handle);
    assert!(!ptr.is_null());
    unsafe { std::slice::from_raw_parts(ptr, count * V2_ABI_OUTPUT_STRIDE_BYTES) }.to_vec()
}

fn out_u32(handle: u32, row: usize, offset: usize) -> u32 {
    let ptr = air_layout_output_ptr(handle);
    assert!(!ptr.is_null());
    unsafe { ptr::read(ptr.add(row * V2_ABI_OUTPUT_STRIDE_BYTES + offset) as *const u32) }
}

fn out_f32(handle: u32, row: usize, offset: usize) -> f32 {
    let ptr = air_layout_output_ptr(handle);
    assert!(!ptr.is_null());
    unsafe { ptr::read(ptr.add(row * V2_ABI_OUTPUT_STRIDE_BYTES + offset) as *const f32) }
}

fn line_u32(handle: u32, line: usize, offset: usize) -> u32 {
    let ptr = air_layout_lines_ptr(handle);
    assert!(!ptr.is_null());
    unsafe { ptr::read(ptr.add(line * 40 + offset) as *const u32) }
}

fn line_f32(handle: u32, line: usize, offset: usize) -> f32 {
    let ptr = air_layout_lines_ptr(handle);
    assert!(!ptr.is_null());
    unsafe { ptr::read(ptr.add(line * 40 + offset) as *const f32) }
}

fn assert_close(actual: f32, expected: f32, what: &str) {
    assert!(
        (actual - expected).abs() <= 1.0e-4,
        "{what}: expected {expected}, got {actual}"
    );
}

#[test]
fn arena_staged_set_tree_text_run_and_delta_parse_borrowed_slices() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);

        // Full set_tree + relayout straight from the Layout slot.
        let tree = block_tree(120.0, 40.0, 7);
        assert_eq!(stage_tree(handle, &tree), V2_ABI_ERR_OK);
        assert_eq!(stage_relayout(handle, &tree.header, &[]), V2_ABI_ERR_OK);
        assert_eq!(air_layout_output_count(handle), 1);
        assert_close(out_f32(handle, 0, V2_ABI_OUT_OFF_RECT_BORDER), 0.0, "x");
        assert_close(out_f32(handle, 0, V2_ABI_OUT_OFF_RECT_BORDER + 4), 0.0, "y");
        assert_close(out_f32(handle, 0, V2_ABI_OUT_OFF_RECT_BORDER + 8), 120.0, "w");
        assert_close(out_f32(handle, 0, V2_ABI_OUT_OFF_RECT_BORDER + 12), 40.0, "h");
        assert_eq!(out_u32(handle, 0, V2_ABI_OUT_OFF_EXTERNAL_NODE_ID), 7);

        // Text run descriptor + payload slices stage in the arena and parse zero-copy.
        let text = text_tree(8);
        assert_eq!(stage_tree(handle, &text), V2_ABI_ERR_OK);
        let desc = text_run_desc("ab", &[10.0, 20.0]);
        assert_eq!(stage_text_run_call(handle, &desc), V2_ABI_ERR_OK);
        assert_eq!(stage_relayout(handle, &text.header, &[]), V2_ABI_ERR_OK);
        assert_eq!(air_layout_lines_count(handle), 1);
        assert_eq!(line_u32(handle, 0, V2_ABI_LINE_OFF_START_CHAR), 0);
        assert_eq!(line_u32(handle, 0, V2_ABI_LINE_OFF_END_CHAR), 2);
        assert_close(line_f32(handle, 0, V2_ABI_LINE_OFF_W), 30.0, "line width");
        assert_close(line_f32(handle, 0, V2_ABI_LINE_OFF_H), 20.0, "line height");
        assert_close(
            line_f32(handle, 0, V2_ABI_LINE_OFF_BASELINE_Y),
            12.0,
            "baseline",
        );

        // Delta text update parsed from borrowed arena descriptor/bytes/advances.
        assert_eq!(
            apply_text_run_update(handle, 0, "abc", &[5.0, 5.0, 5.0], 1),
            V2_ABI_ERR_OK
        );
        assert_eq!(
            air_layout_relayout_viewport(handle, ptr::null(), 0, 200.0, 100.0, 0.0, 0.0, 1.0),
            V2_ABI_ERR_OK
        );
        assert_eq!(line_u32(handle, 0, V2_ABI_LINE_OFF_END_CHAR), 3);
        assert_close(line_f32(handle, 0, V2_ABI_LINE_OFF_W), 15.0, "updated width");

        // Delta append row.
        let row = V2AbiNewRowDesc {
            parent_index: 0,
            style_id: 0,
            flags: 0,
            text_run_id: NONE_TEXT_RUN,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
            col_span: 1,
            row_span: 1,
            external_node_id: 99,
        };
        assert_eq!(apply_append(handle, &row), V2_ABI_ERR_OK);
        assert_eq!(
            air_layout_relayout_viewport(handle, ptr::null(), 0, 200.0, 100.0, 0.0, 0.0, 1.0),
            V2_ABI_ERR_OK
        );
        assert_eq!(air_layout_output_count(handle), 2);
        assert_eq!(out_u32(handle, 1, V2_ABI_OUT_OFF_EXTERNAL_NODE_ID), 99);

        // Side tables / clip shapes / pseudo specs also parse borrowed slices.
        let side_words = [0x4149_5253u32, 1, 0];
        let mut stage = Stage::new(1024);
        let side_ptr = stage.put_slice(&side_words);
        assert_eq!(
            air_layout_set_side_tables(handle, side_ptr, side_words.len() as u32),
            V2_ABI_ERR_OK
        );
        // Circle shape word stream: count 1, kind 4 (Circle), radius length(25px),
        // position center/center.
        let clip_words = [
            1u32,
            4,
            0,
            0,
            25.0f32.to_bits(),
            0,
            1,
            0,
            1,
        ];
        let mut stage = Stage::new(1024);
        let clip_ptr = stage.put_slice(&clip_words);
        assert_eq!(
            air_layout_set_clip_shapes(handle, clip_ptr, clip_words.len() as u32),
            V2_ABI_ERR_OK
        );
        let pseudo = V2AbiPseudoSpecDesc {
            origin_row: 0,
            kind: 1,
            style_id: 0,
            text_run_id: NONE_TEXT_RUN,
            display_none: 0,
            flags_extra: 0,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
        };
        let mut stage = Stage::new(1024);
        let pseudo_ptr = stage.put(pseudo);
        assert_eq!(air_layout_set_pseudo_specs(handle, pseudo_ptr, 1), V2_ABI_ERR_OK);

        air_layout_session_free(handle);
    });
}

#[test]
fn arena_pointer_validation_rejects_out_of_slot_misaligned_truncated_and_oversized() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);
        let tree = block_tree(120.0, 40.0, 7);
        assert_eq!(stage_tree(handle, &tree), V2_ABI_ERR_OK);
        assert_eq!(stage_relayout(handle, &tree.header, &[]), V2_ABI_ERR_OK);
        let before = out_bytes(handle);
        assert!(!before.is_empty());

        // Stage a small slot and use its window for boundary probes.
        let base = air_layout_input_ensure_capacity(64);
        assert!(!base.is_null());
        let capacity = air_layout_input_capacity() as usize;
        assert_eq!(capacity % SLOT_ALIGN, 0);

        // Out-of-slot pointer above the window (still inside wasm linear memory).
        let after_window = base.wrapping_add(capacity) as *const V2AbiHeader;
        assert_eq!(
            air_layout_set_tree(
                handle,
                after_window,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
            ),
            V2_ABI_ERR_ARENA_POINTER
        );

        // Pointer from another arena slot (FONT_SLOT sits below LAYOUT_SLOT).
        let font_ptr = stage_ensure(FONT_SLOT, 64).expect("font slot stage");
        // Staging FONT_SLOT may not relocate Layout if it already fits; re-stage
        // Layout afterwards so the prefix property is deterministic.
        let base = air_layout_input_ensure_capacity(64);
        assert!(!base.is_null());
        assert!(air_layout_input_capacity() >= 64);
        let font_header = font_ptr as *const V2AbiHeader;
        assert_eq!(
            air_layout_set_tree(
                handle,
                font_header,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
            ),
            V2_ABI_ERR_ARENA_POINTER
        );

        // RENDER_SLOT sits above LAYOUT_SLOT; staging it grows the arena and
        // relocates Layout, so re-fetch the Layout window before probing.
        let render_ptr = stage_ensure(RENDER_SLOT, 64).expect("render slot stage");
        let base = air_layout_input_ensure_capacity(64);
        assert!(!base.is_null());
        let capacity = air_layout_input_capacity() as usize;
        let render_header = render_ptr as *const V2AbiHeader;
        assert_eq!(
            air_layout_set_tree(
                handle,
                render_header,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
            ),
            V2_ABI_ERR_ARENA_POINTER
        );

        // Truncated header: starts inside the window but the 48-byte record
        // crosses the slot end.
        let truncated_header = (base as usize + capacity - 8) as *const V2AbiHeader;
        assert_eq!(
            air_layout_set_tree(
                handle,
                truncated_header,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
            ),
            V2_ABI_ERR_ARENA_POINTER
        );
        // Truncated u32 slice: 1 element fits in the last 4 bytes, 2 do not.
        let header_ptr = base as *const V2AbiHeader;
        unsafe { (base as *mut V2AbiHeader).write(header(2, 0, 0)) };
        let truncated_dirty = (base as usize + capacity - 4) as *const u32;
        assert_eq!(
            air_layout_relayout(handle, header_ptr, truncated_dirty, 2),
            V2_ABI_ERR_ARENA_POINTER
        );

        // Misaligned pointers.
        let misaligned_header = (base as usize + 1) as *const V2AbiHeader;
        assert_eq!(
            air_layout_set_tree(
                handle,
                misaligned_header,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
            ),
            V2_ABI_ERR_MISALIGNED_POINTER
        );
        let misaligned_column = (base as usize + 2) as *const i32;
        unsafe { (base as *mut V2AbiHeader).write(header(1, 0, 0)) };
        assert_eq!(
            air_layout_set_tree(
                handle,
                header_ptr,
                misaligned_column,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
            ),
            V2_ABI_ERR_MISALIGNED_POINTER
        );

        // Null pointers with non-zero length (header record valid & matching the
        // committed session; pointer checks precede session validation).
        unsafe { (base as *mut V2AbiHeader).write(tree.header) };
        assert_eq!(
            air_layout_relayout(handle, ptr::null(), ptr::null(), 0),
            V2_ABI_ERR_NULL_POINTER
        );
        assert_eq!(
            air_layout_relayout(handle, header_ptr, ptr::null(), 1),
            V2_ABI_ERR_NULL_POINTER
        );
        assert_eq!(
            air_layout_register_font_asset(handle, 1, ptr::null(), 1),
            V2_ABI_ERR_NULL_POINTER
        );
        // Zero-length inputs never touch the pointer (null is accepted).
        assert_eq!(air_layout_set_side_tables(handle, ptr::null(), 0), V2_ABI_ERR_OK);
        assert_eq!(air_layout_set_clip_shapes(handle, ptr::null(), 0), V2_ABI_ERR_OK);
        assert_eq!(air_layout_set_pseudo_specs(handle, ptr::null(), 0), V2_ABI_ERR_OK);
        assert_eq!(air_layout_relayout(handle, header_ptr, ptr::null(), 0), V2_ABI_ERR_OK);

        // Oversized counts / byte lengths fail closed before touching memory.
        let mut impossible = header(V2_ABI_MAX_NODES as u32 + 1, 0, 0);
        impossible.viewport_w = 300.0;
        unsafe { (base as *mut V2AbiHeader).write(impossible) };
        assert_eq!(
            air_layout_set_tree(
                handle,
                header_ptr,
                base as *const i32,
                base as *const u32,
                base as *const u32,
                base as *const u32,
                base as *const f32,
                base as *const f32,
                base as *const u16,
                base as *const u16,
                base as *const u32,
                ptr::null(),
            ),
            V2_ABI_ERR_CAPACITY_EXCEEDED
        );
        unsafe { (base as *mut V2AbiHeader).write(header(1, 0, 0)) };
        assert_eq!(
            air_layout_register_font_asset(handle, 1, base, u32::MAX),
            V2_ABI_ERR_CAPACITY_EXCEEDED
        );
        let huge_dirty = base as *const u32;
        assert_eq!(
            air_layout_relayout(handle, header_ptr, huge_dirty, u32::MAX),
            V2_ABI_ERR_CAPACITY_EXCEEDED
        );

        // The failed probes never mutated the committed session output.
        assert_eq!(air_layout_output_count(handle), 1);
        assert_eq!(out_bytes(handle), before);
        assert_eq!(stage_relayout(handle, &tree.header, &[]), V2_ABI_ERR_OK);
        assert_eq!(out_bytes(handle), before);

        air_layout_session_free(handle);
    });
}

#[test]
fn arena_relocation_between_calls_rejects_stale_pointers_and_preserves_state() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);

        // Stage and submit a tree at a small capacity, keeping the raw pointers.
        let tree = block_tree(120.0, 40.0, 7);
        let mut stage = Stage::new(1024);
        let old_header = stage.put(tree.header) as *const V2AbiHeader;
        let old_parent = stage.put_slice(&tree.parent);
        let old_style_id = stage.put_slice(&tree.style_id);
        let old_flags = stage.put_slice(&tree.flags);
        let old_text_run_id = stage.put_slice(&tree.text_run_id);
        let old_intrinsic_w = stage.put_slice(&tree.intrinsic_w);
        let old_intrinsic_h = stage.put_slice(&tree.intrinsic_h);
        let old_col_span = stage.put_slice(&tree.col_span);
        let old_row_span = stage.put_slice(&tree.row_span);
        let old_external = stage.put_slice(&tree.external);
        let old_flat = stage.put_slice(&tree.flat);
        assert_eq!(
            air_layout_set_tree(
                handle,
                old_header,
                old_parent,
                old_style_id,
                old_flags,
                old_text_run_id,
                old_intrinsic_w,
                old_intrinsic_h,
                old_col_span,
                old_row_span,
                old_external,
                old_flat,
            ),
            V2_ABI_ERR_OK
        );
        let old_dirty = stage.put_slice(&[0u32]);
        assert_eq!(
            air_layout_relayout(handle, old_header, old_dirty, 1),
            V2_ABI_ERR_OK
        );
        let before = out_bytes(handle);
        assert!(!before.is_empty());
        let old_base = air_layout_input_ptr() as usize;

        // Grow the Layout slot: capacity changes and the slot relocates.
        let grown = air_layout_input_ensure_capacity(1 << 16);
        assert!(!grown.is_null());
        let new_base = air_layout_input_ptr() as usize;
        assert_eq!(grown as usize, new_base);
        assert_ne!(old_base, new_base, "growth must relocate the Layout slot");
        assert!(air_layout_input_capacity() >= 1 << 16);

        // Old pointers (header / columns / dirty rows) are stale after relocation.
        assert_eq!(
            air_layout_set_tree(
                handle,
                old_header,
                old_parent,
                old_style_id,
                old_flags,
                old_text_run_id,
                old_intrinsic_w,
                old_intrinsic_h,
                old_col_span,
                old_row_span,
                old_external,
                old_flat,
            ),
            V2_ABI_ERR_ARENA_POINTER
        );
        assert_eq!(
            air_layout_relayout(handle, old_header, old_dirty, 1),
            V2_ABI_ERR_ARENA_POINTER
        );
        // Stale font-asset / text-run / side-table pointers also fail closed.
        assert_eq!(
            air_layout_register_font_asset(handle, 1, old_flat as *const u8, 4),
            V2_ABI_ERR_ARENA_POINTER
        );
        assert_eq!(
            air_layout_set_side_tables(handle, old_flat, 3),
            V2_ABI_ERR_ARENA_POINTER
        );
        assert_eq!(
            air_layout_set_clip_shapes(handle, old_flat, 3),
            V2_ABI_ERR_ARENA_POINTER
        );

        // Session state and outputs survived every rejected stale call.
        assert_eq!(air_layout_output_count(handle), 1);
        assert_eq!(out_bytes(handle), before);

        // Re-staged inputs at the new base work again.
        assert_eq!(stage_relayout(handle, &tree.header, &[]), V2_ABI_ERR_OK);
        assert_eq!(out_bytes(handle), before);
        let tree2 = block_tree(50.0, 20.0, 11);
        assert_eq!(stage_tree(handle, &tree2), V2_ABI_ERR_OK);
        assert_eq!(stage_relayout(handle, &tree2.header, &[]), V2_ABI_ERR_OK);
        assert_close(out_f32(handle, 0, V2_ABI_OUT_OFF_RECT_BORDER + 8), 50.0, "new w");
        assert_close(out_f32(handle, 0, V2_ABI_OUT_OFF_RECT_BORDER + 12), 20.0, "new h");
        assert_eq!(out_u32(handle, 0, V2_ABI_OUT_OFF_EXTERNAL_NODE_ID), 11);

        air_layout_session_free(handle);
    });
}

#[test]
fn arena_multi_session_isolation_and_atomic_failures() {
    run_isolated(|| {
        let h1 = air_layout_session_new();
        let h2 = air_layout_session_new();
        assert_ne!(h1, 0);
        assert_ne!(h2, 0);
        assert_ne!(h1, h2);

        let tree1 = block_tree(120.0, 40.0, 7);
        let tree2 = block_tree(50.0, 20.0, 8);
        assert_eq!(stage_tree(h1, &tree1), V2_ABI_ERR_OK);
        assert_eq!(stage_tree(h2, &tree2), V2_ABI_ERR_OK);
        assert_eq!(stage_relayout(h1, &tree1.header, &[]), V2_ABI_ERR_OK);
        assert_eq!(stage_relayout(h2, &tree2.header, &[]), V2_ABI_ERR_OK);
        let h1_before = out_bytes(h1);
        let h2_before = out_bytes(h2);
        assert_ne!(h1_before, h2_before);
        assert_close(out_f32(h1, 0, V2_ABI_OUT_OFF_RECT_BORDER + 8), 120.0, "h1 w");
        assert_close(out_f32(h2, 0, V2_ABI_OUT_OFF_RECT_BORDER + 8), 50.0, "h2 w");

        // Failed delta on h1 (invalid selector kind) leaves both sessions untouched.
        let bad_patch = V2AbiNodePatchDesc {
            selector_kind: 9,
            selector_value: 1,
            ..V2AbiNodePatchDesc::default()
        };
        let mut stage = Stage::new(1024);
        let patch_ptr = stage.put(bad_patch) as *const V2AbiNodePatchDesc;
        let mut delta = empty_delta_desc();
        delta.patches = patch_ptr;
        delta.patch_count = 1;
        let delta_ptr = stage.put(delta) as *const V2AbiDeltaDesc;
        assert_eq!(
            air_layout_apply_delta(h1, delta_ptr),
            V2_ABI_ERR_INVALID_RECORD
        );
        assert_eq!(out_bytes(h1), h1_before);
        assert_eq!(out_bytes(h2), h2_before);

        // Failed set_tree on h2 (out-of-slot header) leaves h2 untouched and h1 usable.
        let base = air_layout_input_ensure_capacity(64);
        let oob_header = (base as usize + air_layout_input_capacity() as usize)
            as *const V2AbiHeader;
        assert_eq!(
            air_layout_set_tree(
                h2,
                oob_header,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
            ),
            V2_ABI_ERR_ARENA_POINTER
        );
        assert_eq!(out_bytes(h2), h2_before);

        // h1 still applies a valid delta (append) independently of h2.
        let row = V2AbiNewRowDesc {
            parent_index: 0,
            style_id: 0,
            flags: 0,
            text_run_id: NONE_TEXT_RUN,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
            col_span: 1,
            row_span: 1,
            external_node_id: 99,
        };
        assert_eq!(apply_append(h1, &row), V2_ABI_ERR_OK);
        assert_eq!(
            air_layout_relayout_viewport(h1, ptr::null(), 0, 300.0, 200.0, 0.0, 0.0, 1.0),
            V2_ABI_ERR_OK
        );
        assert_eq!(air_layout_output_count(h1), 2);
        assert_eq!(air_layout_output_count(h2), 1);
        assert_eq!(out_bytes(h2), h2_before);

        // Failed text-run staging on h1 keeps the previous staged run intact.
        let h1b = air_layout_session_new();
        assert_ne!(h1b, 0);
        let text = text_tree(8);
        assert_eq!(stage_tree(h1b, &text), V2_ABI_ERR_OK);
        let good = text_run_desc("ab", &[10.0, 20.0]);
        assert_eq!(stage_text_run_call(h1b, &good), V2_ABI_ERR_OK);
        assert_eq!(stage_relayout(h1b, &text.header, &[]), V2_ABI_ERR_OK);
        assert_close(line_f32(h1b, 0, V2_ABI_LINE_OFF_W), 30.0, "staged width");

        // Wrong advance count (1 advance for 2 chars) → atomic failure.
        let bad = text_run_desc("ab", &[10.0]);
        assert_eq!(
            stage_text_run_call(h1b, &bad),
            V2_ABI_ERR_TEXT_ADVANCE_COUNT
        );
        assert_eq!(stage_relayout(h1b, &text.header, &[]), V2_ABI_ERR_OK);
        assert_close(line_f32(h1b, 0, V2_ABI_LINE_OFF_W), 30.0, "prior run intact");

        // Truncated advance pointer (in-slot but crosses the slot end) → arena error.
        let mut stage = Stage::new(64);
        let desc_base = stage.alloc_bytes(std::mem::size_of::<V2AbiTextRunDesc>(), 8);
        let text_bytes = stage.put_slice(b"ab") as *const u8;
        let truncated_adv = (air_layout_input_ptr() as usize
            + air_layout_input_capacity() as usize
            - 4) as *const f32;
        let desc = V2AbiTextRunDesc {
            run_id: 0,
            encoding: V2AbiTextEncoding::Utf8.as_u32(),
            bytes_ptr: text_bytes,
            bytes_len: 2,
            font_asset_id: V2_ABI_FONT_ASSET_NONE,
            font_size_px: f32::NAN,
            apply_kerning: 1,
            advances_ptr: truncated_adv,
            advances_len: 2,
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
        unsafe { (desc_base as *mut V2AbiTextRunDesc).write(desc) };
        assert_eq!(
            air_layout_stage_text_run(h1b, desc_base as *const V2AbiTextRunDesc),
            V2_ABI_ERR_ARENA_POINTER
        );
        assert_eq!(stage_relayout(h1b, &text.header, &[]), V2_ABI_ERR_OK);
        assert_close(line_f32(h1b, 0, V2_ABI_LINE_OFF_W), 30.0, "still prior run");

        // Font asset bytes registered zero-copy from the slot.
        let mut stage = Stage::new(4096);
        let font_ptr = stage.put_slice(FAF1_V1);
        assert_eq!(
            air_layout_register_font_asset(h1b, 1, font_ptr as *const u8, FAF1_V1.len() as u32),
            V2_ABI_ERR_OK
        );
        let bad_font = [0u8; 16];
        let mut stage = Stage::new(256);
        let bad_font_ptr = stage.put_slice(&bad_font);
        assert_eq!(
            air_layout_register_font_asset(h1b, 2, bad_font_ptr as *const u8, 16),
            V2_ABI_ERR_FONT_ASSET_DECODE
        );

        air_layout_session_free(h1);
        air_layout_session_free(h2);
        air_layout_session_free(h1b);
    });
}

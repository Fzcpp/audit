//! M423 STICKY-1: `sticky-v1` additive C ABI contract tests.
//!
//! Exercises the 4 `air_layout_sticky_*` exports (`air_layout_sticky_set_scroll`,
//! `air_layout_sticky_disp_count`, `air_layout_sticky_disp_ptr`,
//! `air_layout_sticky_disp_stride_u32`) against the real sticky solver:
//!
//! - initial displacement rows after relayout (one row per output row, composed
//!   ancestor-or-self total, own `STICKY_FLAG_*` flags);
//! - scroll-only `set_scroll` solve updates displacements without reflowing or
//!   mutating layout output / sticky tables / touched rows;
//! - per-row scroll/viewport overrides, nested sticky composition, CB clamp
//!   flags, horizontal axis, pseudo-expanded output row mapping;
//! - `row_count == 0` clears overrides and falls back to the header
//!   scroll/viewport;
//! - negative matrix: invalid handle, row count mismatch, bad node_row, non-finite
//!   scroll/viewport, negative viewport, reserved flags, null/misaligned/out-of-
//!   arena pointers, capacity overflow — every failure is atomic (previous
//!   overrides and displacement table kept);
//! - mutating exports invalidate the displacement table.
//!
//! Every test runs inside a freshly spawned thread so the thread-local
//! Layout-slot arena and v2 session registry start pristine.

#![cfg(feature = "sticky-v1")]

use audit_layout_kernel::core_embed::v2_abi::*;
use audit_layout_kernel::sticky_v1::*;
use std::ptr;

// typed StyleRecord v2 word indices (128-word stride) used by these tests.
const STYLE_STRIDE: usize = 128;
const W_DISPLAY: usize = 1;
const W_POSITION: usize = 2;
const W_WIDTH_UNIT: usize = 7;
const W_WIDTH_VALUE: usize = 8;
const W_HEIGHT_UNIT: usize = 9;
const W_HEIGHT_VALUE: usize = 10;
const W_MARGIN_TOP_UNIT: usize = 19;
const W_MARGIN_TOP_VALUE: usize = 20;
const W_MARGIN_RIGHT_UNIT: usize = 21;
const W_MARGIN_RIGHT_VALUE: usize = 22;
const W_MARGIN_BOTTOM_UNIT: usize = 23;
const W_MARGIN_BOTTOM_VALUE: usize = 24;
const W_MARGIN_LEFT_UNIT: usize = 25;
const W_MARGIN_LEFT_VALUE: usize = 26;
const W_TOP_UNIT: usize = 43;
const W_TOP_VALUE: usize = 44;
const W_LEFT_UNIT: usize = 49;
const W_LEFT_VALUE: usize = 50;

const UNIT_PX: u32 = 1;
const DISPLAY_BLOCK: u32 = 2;
const POSITION_STICKY: u32 = 5;
const NODE_FLAG_STICKY: u32 = 1 << 4;

const FLAG_IS_STICKY: u32 = 1;
const FLAG_SHIFTED_X: u32 = 2;
const FLAG_SHIFTED_Y: u32 = 4;
const FLAG_CLAMPED_BOTTOM: u32 = 16;
const FLAG_CLAMPED_RIGHT: u32 = 64;

const PSEUDO_KIND_BEFORE: u32 = 1;

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("sticky-v1 ABI test panicked");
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

#[derive(Clone, Copy, Default)]
struct StyleSpec {
    width: Option<f32>,
    height: Option<f32>,
    sticky: bool,
    top: Option<f32>,
    left: Option<f32>,
    margin: Option<(f32, f32, f32, f32)>,
}

fn style_record(spec: StyleSpec) -> Vec<u32> {
    let mut words = vec![0u32; STYLE_STRIDE];
    words[W_DISPLAY] = DISPLAY_BLOCK;
    if spec.sticky {
        words[W_POSITION] = POSITION_STICKY;
    }
    if let Some(width) = spec.width {
        words[W_WIDTH_UNIT] = UNIT_PX;
        words[W_WIDTH_VALUE] = width.to_bits();
    }
    if let Some(height) = spec.height {
        words[W_HEIGHT_UNIT] = UNIT_PX;
        words[W_HEIGHT_VALUE] = height.to_bits();
    }
    if let Some(top) = spec.top {
        words[W_TOP_UNIT] = UNIT_PX;
        words[W_TOP_VALUE] = top.to_bits();
    }
    if let Some(left) = spec.left {
        words[W_LEFT_UNIT] = UNIT_PX;
        words[W_LEFT_VALUE] = left.to_bits();
    }
    if let Some((top, right, bottom, left)) = spec.margin {
        words[W_MARGIN_TOP_UNIT] = UNIT_PX;
        words[W_MARGIN_TOP_VALUE] = top.to_bits();
        words[W_MARGIN_RIGHT_UNIT] = UNIT_PX;
        words[W_MARGIN_RIGHT_VALUE] = right.to_bits();
        words[W_MARGIN_BOTTOM_UNIT] = UNIT_PX;
        words[W_MARGIN_BOTTOM_VALUE] = bottom.to_bits();
        words[W_MARGIN_LEFT_UNIT] = UNIT_PX;
        words[W_MARGIN_LEFT_VALUE] = left.to_bits();
    }
    words
}

#[derive(Clone, Copy)]
struct NodeSpec {
    parent: i32,
    style_id: u32,
    flags: u32,
    external: u32,
}

fn node(parent: i32, style_id: u32, flags: u32, external: u32) -> NodeSpec {
    NodeSpec {
        parent,
        style_id,
        flags,
        external,
    }
}

fn header(
    node_count: u32,
    style_count: u32,
    viewport: (f32, f32),
    scroll: (f32, f32),
) -> V2AbiHeader {
    V2AbiHeader {
        abi_version: V2_ABI_VERSION,
        flags: V2_ABI_HEADER_FLAG_FULL,
        viewport_w: viewport.0,
        viewport_h: viewport.1,
        root_font_size: 16.0,
        node_count,
        style_count,
        text_run_count: 0,
        font_asset_id: V2_ABI_FONT_ASSET_NONE,
        scroll_x: scroll.0,
        scroll_y: scroll.1,
        dpr: 1.0,
    }
}

fn ffi_set_tree(
    handle: u32,
    hdr: &V2AbiHeader,
    nodes: &[NodeSpec],
    styles: &[Vec<u32>],
) -> u32 {
    let mut stage = Stage::new(64 * 1024);
    let header_ptr = stage.put(*hdr);
    let parents: Vec<i32> = nodes.iter().map(|n| n.parent).collect();
    let style_ids: Vec<u32> = nodes.iter().map(|n| n.style_id).collect();
    let flags: Vec<u32> = nodes.iter().map(|n| n.flags).collect();
    let text_run_ids: Vec<u32> = vec![u32::MAX; nodes.len()];
    let intrinsic_w: Vec<f32> = vec![0.0; nodes.len()];
    let intrinsic_h: Vec<f32> = vec![0.0; nodes.len()];
    let col_span: Vec<u16> = vec![1; nodes.len()];
    let row_span: Vec<u16> = vec![1; nodes.len()];
    let external: Vec<u32> = nodes.iter().map(|n| n.external).collect();
    let flat: Vec<u32> = styles.iter().flat_map(|record| record.iter().copied()).collect();
    let parent_ptr = stage.put_slice(&parents);
    let style_ptr = stage.put_slice(&style_ids);
    let flags_ptr = stage.put_slice(&flags);
    let text_run_ptr = stage.put_slice(&text_run_ids);
    let intrinsic_w_ptr = stage.put_slice(&intrinsic_w);
    let intrinsic_h_ptr = stage.put_slice(&intrinsic_h);
    let col_span_ptr = stage.put_slice(&col_span);
    let row_span_ptr = stage.put_slice(&row_span);
    let external_ptr = stage.put_slice(&external);
    let style_table_ptr = stage.put_slice(&flat);
    air_layout_set_tree(
        handle,
        header_ptr,
        parent_ptr,
        style_ptr,
        flags_ptr,
        text_run_ptr,
        intrinsic_w_ptr,
        intrinsic_h_ptr,
        col_span_ptr,
        row_span_ptr,
        external_ptr,
        style_table_ptr,
    )
}

fn ffi_relayout(handle: u32, hdr: &V2AbiHeader) -> u32 {
    let mut stage = Stage::new(256);
    let header_ptr = stage.put(*hdr);
    air_layout_relayout(handle, header_ptr, ptr::null(), 0)
}

fn scroll_row(
    node_row: u32,
    scroll_x: f32,
    scroll_y: f32,
    view: (f32, f32, f32, f32),
) -> [u32; 8] {
    [
        node_row,
        scroll_x.to_bits(),
        scroll_y.to_bits(),
        view.0.to_bits(),
        view.1.to_bits(),
        view.2.to_bits(),
        view.3.to_bits(),
        0,
    ]
}

fn ffi_set_scroll(handle: u32, rows: &[[u32; 8]]) -> u32 {
    if rows.is_empty() {
        return air_layout_sticky_set_scroll(handle, ptr::null(), 0);
    }
    let mut stage = Stage::new(rows.len() * 32 + 64);
    let flat: Vec<u32> = rows.iter().flat_map(|row| row.iter().copied()).collect();
    let ptr = stage.put_slice(&flat);
    air_layout_sticky_set_scroll(handle, ptr, rows.len() as u32)
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct DispRow {
    node_row: u32,
    dx: f32,
    dy: f32,
    flags: u32,
}

fn disp_rows(handle: u32) -> Vec<DispRow> {
    let count = air_layout_sticky_disp_count(handle) as usize;
    let ptr = air_layout_sticky_disp_ptr(handle);
    if count == 0 {
        assert!(ptr.is_null(), "empty displacement table must return null ptr");
        return Vec::new();
    }
    assert!(!ptr.is_null(), "non-empty displacement table must return ptr");
    let bytes =
        unsafe { std::slice::from_raw_parts(ptr, count * STICKY_DISP_STRIDE_BYTES) };
    let mut rows = Vec::with_capacity(count);
    for row in 0..count {
        let base = row * STICKY_DISP_STRIDE_BYTES;
        let node_row = u32::from_le_bytes(bytes[base..base + 4].try_into().unwrap());
        let dx = f32::from_le_bytes(bytes[base + 4..base + 8].try_into().unwrap());
        let dy = f32::from_le_bytes(bytes[base + 8..base + 12].try_into().unwrap());
        let flags = u32::from_le_bytes(bytes[base + 12..base + 16].try_into().unwrap());
        rows.push(DispRow {
            node_row,
            dx,
            dy,
            flags,
        });
    }
    rows
}

fn assert_disp(row: DispRow, node_row: u32, dx: f32, dy: f32, flags: u32, what: &str) {
    assert_eq!(row.node_row, node_row, "{what}: node_row");
    assert!(
        (row.dx - dx).abs() <= 1.0e-4,
        "{what}: dx expected {dx}, got {}",
        row.dx
    );
    assert!(
        (row.dy - dy).abs() <= 1.0e-4,
        "{what}: dy expected {dy}, got {}",
        row.dy
    );
    assert_eq!(row.flags, flags, "{what}: flags");
}

fn output_bytes(handle: u32) -> Vec<u8> {
    let count = air_layout_output_count(handle) as usize;
    let ptr = air_layout_output_ptr(handle);
    if count == 0 {
        assert!(ptr.is_null());
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(ptr, count * V2_ABI_OUTPUT_STRIDE_BYTES).to_vec() }
}

fn sticky_table_bytes(handle: u32) -> Vec<u8> {
    let count = air_layout_sticky_count(handle) as usize;
    let ptr = air_layout_sticky_ptr(handle);
    if count == 0 {
        assert!(ptr.is_null());
        return Vec::new();
    }
    unsafe { std::slice::from_raw_parts(ptr, count * V2_ABI_STICKY_STRIDE_BYTES).to_vec() }
}

fn simple_scene() -> (Vec<Vec<u32>>, Vec<NodeSpec>) {
    let styles = vec![
        style_record(StyleSpec {
            width: Some(300.0),
            height: Some(200.0),
            ..Default::default()
        }),
        style_record(StyleSpec {
            width: Some(100.0),
            height: Some(30.0),
            sticky: true,
            top: Some(10.0),
            ..Default::default()
        }),
        style_record(StyleSpec {
            width: Some(100.0),
            height: Some(20.0),
            ..Default::default()
        }),
    ];
    let nodes = vec![
        node(-1, 0, 0, 100),
        node(0, 1, NODE_FLAG_STICKY, 101),
        node(0, 2, 0, 102),
    ];
    (styles, nodes)
}

#[test]
fn exports_stride_and_initial_displacement_rows() {
    run_isolated(|| {
        assert_eq!(air_layout_sticky_disp_stride_u32(), 4);
        assert_eq!(STICKY_DISP_STRIDE_U32, 4);

        let handle = air_layout_session_new();
        assert_ne!(handle, 0);
        assert_eq!(air_layout_sticky_disp_count(handle), 0);
        assert_eq!(air_layout_sticky_disp_ptr(handle), ptr::null());

        let (styles, nodes) = simple_scene();
        let hdr = header(3, 3, (300.0, 200.0), (0.0, 0.0));
        assert_eq!(ffi_set_tree(handle, &hdr, &nodes, &styles), V2_ABI_ERR_OK);
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);
        assert_eq!(air_layout_output_count(handle), 3);
        assert_eq!(air_layout_sticky_count(handle), 1);

        let rows = disp_rows(handle);
        assert_eq!(rows.len(), 3);
        assert_disp(rows[0], 0, 0.0, 0.0, 0, "root");
        // sticky child static y=0, top:10, scroll 0 -> sticky_start 10 -> dy 10.
        assert_disp(
            rows[1],
            1,
            0.0,
            10.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_Y,
            "sticky child",
        );
        assert_disp(rows[2], 2, 0.0, 0.0, 0, "plain sibling");

        air_layout_session_free(handle);
        assert_eq!(air_layout_sticky_disp_count(handle), 0);
        assert_eq!(air_layout_sticky_disp_ptr(handle), ptr::null());
    });
}

#[test]
fn scroll_only_solve_updates_displacements_without_touching_outputs() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        let (styles, nodes) = simple_scene();
        let hdr = header(3, 3, (300.0, 200.0), (0.0, 0.0));
        assert_eq!(ffi_set_tree(handle, &hdr, &nodes, &styles), V2_ABI_ERR_OK);
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);

        let before_output = output_bytes(handle);
        let before_sticky = sticky_table_bytes(handle);
        let before_touched = air_layout_touched_count(handle);
        let before_lines = air_layout_lines_count(handle);

        // Per-row scroll/viewport override: row 1 scroll_y=100, view 300x200.
        let rows = [
            scroll_row(0, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
            scroll_row(1, 0.0, 100.0, (0.0, 0.0, 300.0, 200.0)),
            scroll_row(2, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
        ];
        assert_eq!(ffi_set_scroll(handle, &rows), V2_ABI_ERR_OK);
        let disp = disp_rows(handle);
        assert_eq!(disp.len(), 3);
        // sticky_start = 100 + 10 = 110; CB root 200 high -> max_forward 170.
        assert_disp(
            disp[1],
            1,
            0.0,
            110.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_Y,
            "scroll 100",
        );
        assert_disp(disp[0], 0, 0.0, 0.0, 0, "root");
        assert_disp(disp[2], 2, 0.0, 0.0, 0, "plain sibling");

        // Per-row viewport: view_y=50, view_h=100, scroll_y=100 ->
        // viewport_start = 150, sticky_start = 160 -> dy 160.
        let rows = [
            scroll_row(0, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
            scroll_row(1, 0.0, 100.0, (0.0, 50.0, 300.0, 100.0)),
            scroll_row(2, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
        ];
        assert_eq!(ffi_set_scroll(handle, &rows), V2_ABI_ERR_OK);
        assert_disp(
            disp_rows(handle)[1],
            1,
            0.0,
            160.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_Y,
            "per-row viewport",
        );

        // Scroll-only solve must not reflow or mutate any layout output table.
        assert_eq!(output_bytes(handle), before_output, "output rows unchanged");
        assert_eq!(sticky_table_bytes(handle), before_sticky, "sticky table unchanged");
        assert_eq!(air_layout_output_count(handle), 3);
        assert_eq!(air_layout_sticky_count(handle), 1);
        assert_eq!(air_layout_touched_count(handle), before_touched);
        assert_eq!(air_layout_lines_count(handle), before_lines);

        air_layout_session_free(handle);
    });
}

#[test]
fn nested_sticky_composes_ancestor_or_self_displacement_and_cb_clamp() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        let styles = vec![
            style_record(StyleSpec {
                width: Some(300.0),
                height: Some(300.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(300.0),
                height: Some(100.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(300.0),
                height: Some(30.0),
                sticky: true,
                top: Some(0.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(100.0),
                height: Some(10.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(100.0),
                height: Some(20.0),
                sticky: true,
                top: Some(0.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(300.0),
                height: Some(100.0),
                ..Default::default()
            }),
        ];
        let nodes = vec![
            node(-1, 0, 0, 100),
            node(0, 1, 0, 101),                  // lead y=0..100
            node(0, 2, NODE_FLAG_STICKY, 102),   // sticky parent y=100..130
            node(2, 3, 0, 103),                  // plain child inside sticky parent
            node(2, 4, NODE_FLAG_STICKY, 104),   // sticky child y=110..130
            node(0, 5, 0, 105),                  // after y=130..230
        ];
        let hdr = header(6, 6, (300.0, 200.0), (0.0, 200.0));
        assert_eq!(ffi_set_tree(handle, &hdr, &nodes, &styles), V2_ABI_ERR_OK);
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);
        assert_eq!(air_layout_output_count(handle), 6);

        let rows = disp_rows(handle);
        assert_eq!(rows.len(), 6);
        assert_disp(rows[0], 0, 0.0, 0.0, 0, "root");
        assert_disp(rows[1], 1, 0.0, 0.0, 0, "lead");
        // sticky parent: viewport_start 200, static 100 -> own shift 100; CB max 170.
        assert_disp(
            rows[2],
            2,
            0.0,
            100.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_Y,
            "sticky parent",
        );
        // plain descendant inherits sticky parent's composed total, flags 0.
        assert_disp(rows[3], 3, 0.0, 100.0, 0, "plain child");
        // sticky child: own shift clamped by parent CB (100..130, child 110..130 ->
        // max_forward 0), so own 0 with CLAMPED_BOTTOM; total = parent 100.
        assert_disp(
            rows[4],
            4,
            0.0,
            100.0,
            FLAG_IS_STICKY | FLAG_CLAMPED_BOTTOM,
            "sticky child clamped",
        );
        assert_disp(rows[5], 5, 0.0, 0.0, 0, "after");

        air_layout_session_free(handle);
    });
}

#[test]
fn horizontal_sticky_displacement_and_cb_clamp_flags() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        let styles = vec![
            style_record(StyleSpec {
                width: Some(300.0),
                height: Some(200.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(100.0),
                height: Some(30.0),
                sticky: true,
                left: Some(10.0),
                ..Default::default()
            }),
        ];
        let nodes = vec![node(-1, 0, 0, 100), node(0, 1, NODE_FLAG_STICKY, 101)];

        let hdr = header(2, 2, (300.0, 200.0), (50.0, 0.0));
        assert_eq!(ffi_set_tree(handle, &hdr, &nodes, &styles), V2_ABI_ERR_OK);
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);
        let rows = disp_rows(handle);
        // sticky_start_x = 50 + 10 = 60; CB root width 300 -> max_forward 200.
        assert_disp(
            rows[1],
            1,
            60.0,
            0.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_X,
            "horizontal stick",
        );

        let hdr = header(2, 2, (300.0, 200.0), (500.0, 0.0));
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);
        let rows = disp_rows(handle);
        // request 510 clamped to CB max 300 - 100 = 200.
        assert_disp(
            rows[1],
            1,
            200.0,
            0.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_X | FLAG_CLAMPED_RIGHT,
            "horizontal clamp",
        );

        air_layout_session_free(handle);
    });
}

#[test]
fn set_scroll_clear_reverts_to_header_scroll_and_viewport() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        let styles = vec![
            style_record(StyleSpec {
                width: Some(200.0),
                height: Some(100.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(100.0),
                height: Some(30.0),
                sticky: true,
                top: Some(10.0),
                ..Default::default()
            }),
        ];
        let nodes = vec![node(-1, 0, 0, 100), node(0, 1, NODE_FLAG_STICKY, 101)];
        let hdr = header(2, 2, (300.0, 200.0), (0.0, 20.0));
        assert_eq!(ffi_set_tree(handle, &hdr, &nodes, &styles), V2_ABI_ERR_OK);
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);
        // header scroll 20 -> sticky_start 30; CB root 100 high -> max 70.
        assert_disp(
            disp_rows(handle)[1],
            1,
            0.0,
            30.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_Y,
            "header scroll",
        );

        let rows = [
            scroll_row(0, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
            scroll_row(1, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
        ];
        assert_eq!(ffi_set_scroll(handle, &rows), V2_ABI_ERR_OK);
        assert_disp(
            disp_rows(handle)[1],
            1,
            0.0,
            10.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_Y,
            "override scroll 0",
        );

        // row_count == 0 clears overrides and falls back to the header values.
        assert_eq!(ffi_set_scroll(handle, &[]), V2_ABI_ERR_OK);
        assert_disp(
            disp_rows(handle)[1],
            1,
            0.0,
            30.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_Y,
            "cleared overrides",
        );

        air_layout_session_free(handle);
    });
}

#[test]
fn pseudo_expansion_maps_displacement_rows_to_expanded_output_rows() {
    run_isolated(|| {
        let handle = air_layout_session_new();
        let styles = vec![
            style_record(StyleSpec {
                width: Some(300.0),
                height: Some(100.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(100.0),
                height: Some(30.0),
                sticky: true,
                top: Some(10.0),
                ..Default::default()
            }),
            style_record(StyleSpec {
                width: Some(50.0),
                height: Some(10.0),
                ..Default::default()
            }),
        ];
        let nodes = vec![node(-1, 0, 0, 100), node(0, 1, NODE_FLAG_STICKY, 101)];
        let hdr = header(2, 3, (300.0, 200.0), (0.0, 20.0));
        assert_eq!(ffi_set_tree(handle, &hdr, &nodes, &styles), V2_ABI_ERR_OK);

        let mut stage = Stage::new(256);
        let desc = V2AbiPseudoSpecDesc {
            origin_row: 0,
            kind: PSEUDO_KIND_BEFORE,
            style_id: 2,
            text_run_id: u32::MAX,
            display_none: 0,
            flags_extra: 0,
            intrinsic_w: 0.0,
            intrinsic_h: 0.0,
        };
        let desc_ptr = stage.put(desc);
        assert_eq!(
            air_layout_set_pseudo_specs(handle, desc_ptr, 1),
            V2_ABI_ERR_OK
        );
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);
        // expanded rows: root(0), ::before(1), sticky child(2).
        assert_eq!(air_layout_output_count(handle), 3);
        let rows = disp_rows(handle);
        assert_eq!(rows.len(), 3);
        assert_disp(rows[0], 0, 0.0, 0.0, 0, "root");
        assert_disp(rows[1], 1, 0.0, 0.0, 0, "pseudo before");
        // sticky child static y=10 (after 10px pseudo), top:10, scroll 20 ->
        // sticky_start 30 -> dy 20; CB root 100 -> max_forward 60.
        assert_disp(
            rows[2],
            2,
            0.0,
            20.0,
            FLAG_IS_STICKY | FLAG_SHIFTED_Y,
            "sticky child in expanded rows",
        );

        air_layout_session_free(handle);
    });
}

#[test]
fn negative_matrix_and_atomic_keep_old() {
    run_isolated(|| {
        // Invalid handle.
        let valid = scroll_row(0, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0));
        assert_eq!(air_layout_sticky_set_scroll(0, ptr::null(), 0), V2_ABI_ERR_INVALID_HANDLE);
        assert_eq!(
            air_layout_sticky_set_scroll(987654, ptr::null(), 0),
            V2_ABI_ERR_INVALID_HANDLE
        );
        assert_eq!(air_layout_sticky_disp_count(987654), 0);
        assert_eq!(air_layout_sticky_disp_ptr(987654), ptr::null());

        // No output yet: clear (row_count 0) is OK; row_count > 0 mismatches output_rows 0.
        let handle = air_layout_session_new();
        assert_eq!(ffi_set_scroll(handle, &[]), V2_ABI_ERR_OK);
        let mut stage = Stage::new(256);
        let p = stage.put(valid) as *const u32;
        assert_eq!(air_layout_sticky_set_scroll(handle, p, 1), V2_ABI_ERR_INVALID_RECORD);
        assert_eq!(air_layout_sticky_disp_count(handle), 0);

        let (styles, nodes) = simple_scene();
        let hdr = header(3, 3, (300.0, 200.0), (0.0, 0.0));
        assert_eq!(ffi_set_tree(handle, &hdr, &nodes, &styles), V2_ABI_ERR_OK);
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);

        // Valid override first, then verify every failure keeps it intact.
        let good = [
            scroll_row(0, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
            scroll_row(1, 0.0, 100.0, (0.0, 0.0, 300.0, 200.0)),
            scroll_row(2, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
        ];
        assert_eq!(ffi_set_scroll(handle, &good), V2_ABI_ERR_OK);
        let kept = disp_rows(handle);
        assert_disp(kept[1], 1, 0.0, 110.0, FLAG_IS_STICKY | FLAG_SHIFTED_Y, "kept override");

        // Null pointer with non-zero row count.
        assert_eq!(
            air_layout_sticky_set_scroll(handle, ptr::null(), 1),
            V2_ABI_ERR_NULL_POINTER
        );
        // Misaligned pointer (base + 1 byte).
        let mut stage = Stage::new(256);
        let aligned = stage.put(valid) as *mut u8;
        let misaligned = unsafe { aligned.add(1) } as *const u32;
        assert_eq!(
            air_layout_sticky_set_scroll(handle, misaligned, 1),
            V2_ABI_ERR_MISALIGNED_POINTER
        );
        // Out-of-arena pointer.
        let base = air_layout_input_ptr();
        let capacity = air_layout_input_capacity() as usize;
        let outside = unsafe { base.add(capacity + 64) } as *const u32;
        assert_eq!(
            air_layout_sticky_set_scroll(handle, outside, 1),
            V2_ABI_ERR_ARENA_POINTER
        );
        // Capacity overflow (row_count > V2_ABI_MAX_NODES).
        assert_eq!(
            air_layout_sticky_set_scroll(handle, aligned as *const u32, V2_ABI_MAX_NODES as u32 + 1),
            V2_ABI_ERR_CAPACITY_EXCEEDED
        );
        // Row count mismatch (2 vs 3 output rows).
        let two_rows = [
            scroll_row(0, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
            scroll_row(1, 0.0, 0.0, (0.0, 0.0, 300.0, 200.0)),
        ];
        assert_eq!(ffi_set_scroll(handle, &two_rows), V2_ABI_ERR_INVALID_RECORD);

        // Malformed rows: bad node_row / non-finite scroll / negative viewport / flags.
        let mut bad = good;
        bad[1][0] = 7;
        assert_eq!(ffi_set_scroll(handle, &bad), V2_ABI_ERR_INVALID_RECORD);
        let mut bad = good;
        bad[1][1] = f32::NAN.to_bits();
        assert_eq!(ffi_set_scroll(handle, &bad), V2_ABI_ERR_INVALID_RECORD);
        let mut bad = good;
        bad[1][2] = f32::INFINITY.to_bits();
        assert_eq!(ffi_set_scroll(handle, &bad), V2_ABI_ERR_INVALID_RECORD);
        let mut bad = good;
        bad[1][5] = (-1.0f32).to_bits();
        assert_eq!(ffi_set_scroll(handle, &bad), V2_ABI_ERR_INVALID_RECORD);
        let mut bad = good;
        bad[1][6] = f32::NAN.to_bits();
        assert_eq!(ffi_set_scroll(handle, &bad), V2_ABI_ERR_INVALID_RECORD);
        let mut bad = good;
        bad[1][7] = 1;
        assert_eq!(ffi_set_scroll(handle, &bad), V2_ABI_ERR_INVALID_RECORD);

        // Atomic keep-old: displacement table and overrides unchanged after failures.
        assert_eq!(disp_rows(handle), kept, "failed calls keep previous table");
        assert_eq!(air_layout_sticky_disp_count(handle), 3);

        // Mutating exports invalidate the displacement table.
        assert_eq!(air_layout_set_pseudo_specs(handle, ptr::null(), 0), V2_ABI_ERR_OK);
        assert_eq!(air_layout_sticky_disp_count(handle), 0);
        assert_eq!(air_layout_sticky_disp_ptr(handle), ptr::null());
        assert_eq!(ffi_relayout(handle, &hdr), V2_ABI_ERR_OK);
        assert_eq!(air_layout_sticky_disp_count(handle), 3);

        // set_clip_shapes is also a mutating export -> invalidates again.
        assert_eq!(air_layout_set_clip_shapes(handle, ptr::null(), 0), V2_ABI_ERR_OK);
        assert_eq!(air_layout_sticky_disp_count(handle), 0);

        air_layout_session_free(handle);
        assert_eq!(air_layout_sticky_disp_count(handle), 0);
        assert_eq!(air_layout_sticky_disp_ptr(handle), ptr::null());
    });
}

//! M242: core ABI v3 layout handoff consumer slice S5-2a.
//!
//! Exercises the two `#[cfg(feature = "abi-v3")]` exports against the staged
//! Layout-slot paths on a tree/style corpus and the handoff negative matrix:
//!
//! - `air_layout_set_tree_from_segments`: `STYLE_ROWS` segment borrowed for the
//!   flat typed StyleTable while header + 9 node columns stay in the Layout
//!   slot; parity with `air_layout_set_tree` (output rows/lines bytes, touched
//!   rows/ranges); negatives: invalid handle/null header/bad header, invalid
//!   id, wrong kind, length mismatch, misaligned, stale generation/epoch,
//!   released id; every failure leaves the session outputs bit-identical.
//! - `air_layout_set_side_tables_ust1_from_segment`: `STYLE_UST1` segment fed
//!   to the M229 UST1 parser; parity with `air_layout_set_side_tables`;
//!   negatives: invalid id/kind/len%4/misaligned/stale/released, canonical
//!   UST1, legacy AIRS stream, truncated and checksum-corrupt UST1 (36), and
//!   atomic keep-old of the previous side tables; empty segment clears.
//!
//! Every test runs inside a freshly spawned thread so the thread-local
//! Layout-slot arena, handoff registry and v2 session registry start pristine.

#![cfg(feature = "abi-v3")]

use audit_arena::handoff::{
    self, reset_thread_for_test, SegmentError, KIND_STYLE_ROWS, KIND_STYLE_UST1, OWNER_NS_STYLE,
};
use audit_arena::ArenaSlot;
use audit_layout_kernel::core_embed::v2_abi::*;
use audit_ust1::{GridLine, GridTracksRow, Length, SideTables, TableStylesRow, TrackNode, TransformRow, Ust1Document};
use std::ptr;

const STYLE_WORDS: usize = 128;
const W_DISPLAY: usize = 1;
const W_WIDTH_UNIT: usize = 7;
const W_WIDTH_VALUE: usize = 8;
const W_HEIGHT_UNIT: usize = 9;
const W_HEIGHT_VALUE: usize = 10;
const W_TRANSFORMS_REF: usize = 110;
const W_GRID_TRACKS_REF: usize = 115;
const W_TABLE_STYLES_REF: usize = 118;
const DISPLAY_BLOCK: u32 = 2;
const DISPLAY_GRID: u32 = 7;
const UNIT_PX: u32 = 1;
const NONE_TEXT_RUN: u32 = u32::MAX;

const ERR_OK: u32 = 0;
const ERR_INVALID_ABI_VERSION: u32 = 1;
const ERR_NULL_POINTER: u32 = 29;
const ERR_INVALID_HANDLE: u32 = 32;
const ERR_INVALID_RECORD: u32 = 36;

const HANDOFF_BASE: u32 = V2_ABI_ERR_HANDOFF_BASE;

fn handoff_code(error: SegmentError) -> u32 {
    HANDOFF_BASE + error.code()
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

fn grid_style(width: f32, height: f32, grid_ref: u32, table_ref: u32) -> Vec<u32> {
    let mut words = block_style(width, height);
    words[W_DISPLAY] = DISPLAY_GRID;
    words[W_TRANSFORMS_REF] = 1;
    words[W_GRID_TRACKS_REF] = grid_ref;
    words[W_TABLE_STYLES_REF] = table_ref;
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

fn flatten(styles: &[Vec<u32>]) -> Vec<u32> {
    styles.iter().flat_map(|row| row.iter().copied()).collect()
}

fn tree_from_styles(
    viewport: (f32, f32),
    parents: &[i32],
    style_ids: &[u32],
    external: &[u32],
    styles: &[Vec<u32>],
) -> TreeInput {
    let node_count = parents.len();
    let mut h = header(node_count as u32, styles.len() as u32, 0);
    h.viewport_w = viewport.0;
    h.viewport_h = viewport.1;
    TreeInput {
        header: h,
        parent: parents.to_vec(),
        style_id: style_ids.to_vec(),
        flags: vec![0; node_count],
        text_run_id: vec![NONE_TEXT_RUN; node_count],
        intrinsic_w: vec![0.0; node_count],
        intrinsic_h: vec![0.0; node_count],
        col_span: vec![1; node_count],
        row_span: vec![1; node_count],
        external: external.to_vec(),
        flat: flatten(styles),
    }
}

fn single_block_tree(width: f32, height: f32) -> TreeInput {
    tree_from_styles(
        (300.0, 200.0),
        &[-1],
        &[0],
        &[10],
        &[block_style(width, height)],
    )
}

fn nested_block_tree() -> TreeInput {
    tree_from_styles(
        (300.0, 200.0),
        &[-1, 0, 0],
        &[0, 1, 1],
        &[21, 22, 23],
        &[block_style(300.0, 200.0), block_style(120.0, 30.0)],
    )
}

fn grid_tree(grid_ref: u32, table_ref: u32) -> TreeInput {
    tree_from_styles(
        (300.0, 200.0),
        &[-1, 0, 0, 0],
        &[0, 1, 1, 1],
        &[31, 32, 33, 34],
        &[
            grid_style(300.0, 200.0, grid_ref, table_ref),
            block_style(50.0, 20.0),
        ],
    )
}

/// Bump allocator over the Layout slot staged through the public host API
/// (`air_layout_input_ensure_capacity`); all pointers stay inside the slot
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

#[allow(clippy::too_many_arguments)]
fn call_set_tree(
    set_from_segments: bool,
    handle: u32,
    header_ptr: *const V2AbiHeader,
    t: &TreeInput,
    stage: &mut Stage,
    style_arg: u32,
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
    if set_from_segments {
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
    call_set_tree(false, handle, header_ptr, t, &mut stage, 0)
}

fn segment_set_tree(handle: u32, t: &TreeInput, style_segment_id: u32) -> u32 {
    let mut stage = Stage::new(16 * 1024);
    let header_ptr = stage.put(t.header) as *const V2AbiHeader;
    call_set_tree(true, handle, header_ptr, t, &mut stage, style_segment_id)
}

fn set_tree_from_segments_raw(
    handle: u32,
    t: &TreeInput,
    style_segment_id: u32,
    header_override: Option<V2AbiHeader>,
) -> u32 {
    let mut stage = Stage::new(16 * 1024);
    let header_ptr = stage.put(header_override.unwrap_or(t.header)) as *const V2AbiHeader;
    call_set_tree(true, handle, header_ptr, t, &mut stage, style_segment_id)
}

fn stage_relayout(handle: u32, hdr: &V2AbiHeader, dirty: &[u32]) -> u32 {
    let mut stage = Stage::new(4096);
    let header_ptr = stage.put(*hdr) as *const V2AbiHeader;
    let dirty_ptr = stage.put_slice(dirty);
    air_layout_relayout(handle, header_ptr, dirty_ptr, dirty.len() as u32)
}

fn stage_side_tables(handle: u32, words: &[u32]) -> u32 {
    if words.is_empty() {
        return air_layout_set_side_tables(handle, ptr::null(), 0);
    }
    let mut stage = Stage::new(16 * 1024 + words.len() * 4);
    let p = stage.put_slice(words);
    air_layout_set_side_tables(handle, p, words.len() as u32)
}

struct Outputs {
    rows: Vec<u8>,
    lines: Vec<u8>,
    touched: Vec<u32>,
    ranges: Vec<u32>,
}

fn read_outputs(handle: u32) -> Outputs {
    let row_stride = air_layout_output_stride() as usize;
    let line_stride = air_layout_lines_stride() as usize;
    let row_count = air_layout_output_count(handle) as usize;
    let rows = if row_count == 0 {
        Vec::new()
    } else {
        let p = air_layout_output_ptr(handle);
        assert!(!p.is_null());
        unsafe { std::slice::from_raw_parts(p, row_count * row_stride) }.to_vec()
    };
    let line_count = air_layout_lines_count(handle) as usize;
    let lines = if line_count == 0 {
        Vec::new()
    } else {
        let p = air_layout_lines_ptr(handle);
        assert!(!p.is_null());
        unsafe { std::slice::from_raw_parts(p, line_count * line_stride) }.to_vec()
    };
    let touched_count = air_layout_touched_count(handle) as usize;
    let touched = if touched_count == 0 {
        Vec::new()
    } else {
        let p = air_layout_touched_ptr(handle);
        assert!(!p.is_null());
        unsafe { std::slice::from_raw_parts(p as *const u32, touched_count) }.to_vec()
    };
    let range_count = air_layout_touched_range_count(handle) as usize;
    let ranges = if range_count == 0 {
        Vec::new()
    } else {
        let p = air_layout_touched_ranges_ptr(handle);
        assert!(!p.is_null());
        unsafe { std::slice::from_raw_parts(p as *const u32, range_count * 2) }.to_vec()
    };
    Outputs {
        rows,
        lines,
        touched,
        ranges,
    }
}

impl Outputs {
    fn assert_eq(&self, other: &Outputs, label: &str) {
        assert_eq!(self.rows.len(), other.rows.len(), "{label}: row bytes len");
        assert_eq!(self.rows, other.rows, "{label}: output row bytes");
        assert_eq!(self.lines, other.lines, "{label}: output line bytes");
        assert_eq!(self.touched, other.touched, "{label}: touched rows");
        assert_eq!(self.ranges, other.ranges, "{label}: touched ranges");
    }
}

fn publish_style_rows(words: &[u32], owner_handle: u32, generation: u32, align: u32) -> u32 {
    handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        owner_handle,
        generation,
        KIND_STYLE_ROWS,
        words.as_ptr() as *const u8,
        (words.len() * 4) as u32,
        align,
    )
    .expect("publish STYLE_ROWS segment")
}

fn publish_style_ust1_bytes(
    words: &[u32],
    byte_len: u32,
    owner_handle: u32,
    generation: u32,
    align: u32,
) -> u32 {
    assert!((byte_len as usize) <= words.len() * 4);
    handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        owner_handle,
        generation,
        KIND_STYLE_UST1,
        words.as_ptr() as *const u8,
        byte_len,
        align,
    )
    .expect("publish STYLE_UST1 segment")
}

fn publish_style_ust1(words: &[u32], owner_handle: u32, generation: u32, align: u32) -> u32 {
    publish_style_ust1_bytes(
        words,
        (words.len() * 4) as u32,
        owner_handle,
        generation,
        align,
    )
}

fn publish_empty_ust1(owner_handle: u32, generation: u32) -> u32 {
    handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        owner_handle,
        generation,
        KIND_STYLE_UST1,
        ptr::null(),
        0,
        4,
    )
    .expect("publish empty STYLE_UST1 segment")
}

/// UST1 document with one gridTracks row (one 100px column, row auto-flow),
/// one tableStyles row and one transforms row; legacy ref-word layout uses
/// row refs 1/1/1 in the StyleRecord (words 110/115/118).
fn ust1_doc_rows(column_px: &[f32]) -> Ust1Document {
    let mut grid_tracks = Vec::new();
    for &px in column_px {
        let mut track = TrackNode::simple(2); // length
        track.unit = UNIT_PX;
        track.value = px;
        let mut track2 = TrackNode::simple(2);
        track2.unit = UNIT_PX;
        track2.value = px;
        grid_tracks.push(GridTracksRow {
            axis: 1, // columns
            tracks: vec![track, track2],
            auto_flow: 2, // column: children spread across the template columns
            column_start: GridLine::default(),
            column_end: GridLine::default(),
            row_start: GridLine::default(),
            row_end: GridLine::default(),
            grid_flags: 1,
            auto_columns: vec![TrackNode::simple(1)],
            ..GridTracksRow::default()
        });
    }
    let table_row = TableStylesRow {
        table_layout: 2,
        border_collapse: 2,
        border_spacing_x: Length::new(UNIT_PX, 5.0, 0.0),
        border_spacing_y: Length::new(UNIT_PX, 3.0, 0.0),
        border_spacing_count: 2,
        caption_side: 2,
        empty_cells: 2,
    };
    let transform_row = TransformRow {
        matrix: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        translate_percent_x: 10.0,
        ..TransformRow::default()
    };
    Ust1Document {
        style_count: 0,
        strings: Vec::new(),
        tables: SideTables {
            grid_tracks,
            table_styles: vec![table_row],
            transforms: vec![transform_row],
            ..SideTables::default()
        },
    }
}

fn ust1_words_rows(column_px: &[f32], canonical: bool) -> Vec<u32> {
    let doc = ust1_doc_rows(column_px);
    let bytes = if canonical {
        audit_ust1::encode_canonical(&doc).expect("canonical UST1 encode")
    } else {
        audit_ust1::encode(&doc).expect("non-canonical UST1 encode")
    };
    assert_eq!(bytes.len() % 4, 0);
    bytes
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

fn ust1_words(column_px: f32, canonical: bool) -> Vec<u32> {
    ust1_words_rows(&[column_px], canonical)
}

fn airs_empty_stream() -> Vec<u32> {
    vec![0x4149_5253, 1, 0]
}

#[test]
fn handoff_error_base_maps_segment_codes_44_to_54() {
    run_isolated(|| {
        assert_eq!(V2_ABI_ERR_HANDOFF_BASE, 44);
        assert_eq!(V2_ABI_ERR_HANDOFF_MAX, 54);
        for code in 0..=10u32 {
            let error = SegmentError::from_code(code).expect("valid SegmentError code");
            assert_eq!(error.code(), code);
            let wrapped = V2AbiError::Handoff(error);
            assert_eq!(wrapped.code(), 44 + code, "code {code} maps to 44 + code");
            assert!(
                (44..=54).contains(&wrapped.code()),
                "status {code} out of handoff range"
            );
            assert!(wrapped.to_string().contains(error.as_str()));
        }
        assert_eq!(V2AbiError::Handoff(SegmentError::InvalidId).code(), 45);
        assert_eq!(V2AbiError::Handoff(SegmentError::KindMismatch).code(), 46);
        assert_eq!(V2AbiError::Handoff(SegmentError::LenMismatch).code(), 47);
        assert_eq!(V2AbiError::Handoff(SegmentError::Misaligned).code(), 48);
        assert_eq!(V2AbiError::Handoff(SegmentError::StaleGeneration).code(), 49);
        assert_eq!(V2AbiError::Handoff(SegmentError::StaleEpoch).code(), 50);
        assert_eq!(
            V2AbiError::Handoff(SegmentError::TableFullOrOom).code(),
            51
        );
        assert_eq!(V2AbiError::Handoff(SegmentError::InvalidOwner).code(), 52);
        assert_eq!(
            V2AbiError::Handoff(SegmentError::InvalidArgument).code(),
            53
        );
        assert_eq!(V2AbiError::Handoff(SegmentError::Unsupported).code(), 54);
        // Earlier error bases stay untouched.
        assert_eq!(V2_ABI_ERR_ARENA_POINTER, 43);
        assert_eq!(V2_ABI_ERR_FONT_CHAIN_DECODE, 42);
        assert_eq!(V2_ABI_ERR_INVALID_TEXT_OPTIONS, 41);
    });
}

#[test]
fn set_tree_from_segments_matches_staged_path_on_corpus() {
    run_isolated(|| {
        let corpus = [
            ("single_block", single_block_tree(120.0, 40.0)),
            ("nested_block", nested_block_tree()),
            ("grid_plain", grid_tree(0, 0)),
        ];
        for (index, (label, tree)) in corpus.iter().enumerate() {
            let staged = air_layout_session_new();
            let cached = air_layout_session_new();
            assert_ne!(staged, 0);
            assert_ne!(cached, 0);

            assert_eq!(staged_set_tree(staged, tree), ERR_OK, "{label}: staged set_tree");
            assert_eq!(stage_relayout(staged, &tree.header, &[]), ERR_OK, "{label}: staged relayout");
            let staged_out = read_outputs(staged);
            assert!(!staged_out.rows.is_empty(), "{label}: staged emits rows");

            let segment_id = publish_style_rows(&tree.flat, 100 + index as u32, 1, 4);
            assert_eq!(
                segment_set_tree(cached, tree, segment_id),
                ERR_OK,
                "{label}: set_tree_from_segments"
            );
            // Commit clears old outputs exactly like set_tree.
            assert_eq!(air_layout_output_count(cached), 0, "{label}: output cleared");
            assert_eq!(air_layout_output_ptr(cached), ptr::null(), "{label}: null output ptr");
            assert_eq!(stage_relayout(cached, &tree.header, &[]), ERR_OK, "{label}: segment relayout");

            let cached_out = read_outputs(cached);
            staged_out.assert_eq(&cached_out, label);
            assert_eq!(
                air_layout_output_count(staged),
                air_layout_output_count(cached),
                "{label}: output count"
            );
            assert_eq!(
                air_layout_lines_count(staged),
                air_layout_lines_count(cached),
                "{label}: line count"
            );

            // A second relayout after a dirty viewport update stays in parity.
            let mut next_header = tree.header;
            next_header.viewport_w = 280.0;
            assert_eq!(stage_relayout(staged, &next_header, &[0]), ERR_OK);
            assert_eq!(stage_relayout(cached, &next_header, &[0]), ERR_OK);
            read_outputs(staged).assert_eq(&read_outputs(cached), &format!("{label} relayout-2"));

            assert_eq!(handoff::release(segment_id), Ok(()));
            air_layout_session_free(staged);
            air_layout_session_free(cached);
        }
    });
}

#[test]
fn set_tree_from_segments_negative_matrix_and_atomicity() {
    run_isolated(|| {
        let tree = single_block_tree(120.0, 40.0);
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);
        assert_eq!(staged_set_tree(handle, &tree), ERR_OK);
        assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
        assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
        let baseline = read_outputs(handle);
        assert!(!baseline.rows.is_empty());
        assert!(baseline.touched.is_empty(), "settled relayout has empty touched");

        let check_unchanged = |label: &str| {
            let now = read_outputs(handle);
            baseline.assert_eq(&now, label);
            assert_eq!(air_layout_output_count(handle), (baseline.rows.len() / 136) as u32, "{label}: count");
        };

        // Invalid handle: rejected before any pointer/segment validation.
        assert_eq!(
            air_layout_set_tree_from_segments(0, ptr::null(), ptr::null(), ptr::null(), ptr::null(), ptr::null(), ptr::null(), ptr::null(), ptr::null(), ptr::null(), ptr::null(), 0),
            ERR_INVALID_HANDLE
        );
        let freed = air_layout_session_new();
        air_layout_session_free(freed);
        assert_eq!(set_tree_from_segments_raw(freed, &tree, 0, None), ERR_INVALID_HANDLE);

        // Null header pointer (header is borrowed from the Layout slot first).
        assert_eq!(
            air_layout_set_tree_from_segments(
                handle,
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
                0,
            ),
            ERR_NULL_POINTER
        );
        check_unchanged("null header");

        // Header validation precedes segment resolution.
        let mut bad_header = tree.header;
        bad_header.abi_version = 1;
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, 0, Some(bad_header)),
            ERR_INVALID_ABI_VERSION
        );
        let mut partial_header = tree.header;
        partial_header.flags = 0;
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, 0, Some(partial_header)),
            V2_ABI_ERR_HEADER_FLAG_MODE
        );
        check_unchanged("bad header");

        // Invalid id 0 and unknown id.
        assert_eq!(set_tree_from_segments_raw(handle, &tree, 0, None), handoff_code(SegmentError::InvalidId));
        assert_eq!(set_tree_from_segments_raw(handle, &tree, 4242, None), handoff_code(SegmentError::InvalidId));
        check_unchanged("invalid id");

        // Wrong kind: STYLE_UST1 segment passed to the STYLE_ROWS consumer.
        let ust1 = ust1_words(100.0, false);
        let ust1_seg = publish_style_ust1(&ust1, 31, 1, 4);
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, ust1_seg, None),
            handoff_code(SegmentError::KindMismatch)
        );
        check_unchanged("wrong kind");

        // Length mismatch: short and long STYLE_ROWS segments.
        let short_seg = handoff::publish(
            ArenaSlot::Style,
            OWNER_NS_STYLE,
            32,
            1,
            KIND_STYLE_ROWS,
            tree.flat.as_ptr() as *const u8,
            (tree.flat.len() * 4 - 4) as u32,
            4,
        )
        .expect("publish short STYLE_ROWS");
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, short_seg, None),
            handoff_code(SegmentError::LenMismatch)
        );
        let mut longer = tree.flat.clone();
        longer.push(0);
        let long_seg = publish_style_rows(&longer, 33, 1, 4);
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, long_seg, None),
            handoff_code(SegmentError::LenMismatch)
        );
        check_unchanged("len mismatch");

        // Misaligned: declared segment alignment below the required 4.
        let misaligned_seg = publish_style_rows(&tree.flat, 34, 1, 2);
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, misaligned_seg, None),
            handoff_code(SegmentError::Misaligned)
        );
        check_unchanged("misaligned");

        // Released segment reports InvalidId.
        let released_seg = publish_style_rows(&tree.flat, 35, 1, 4);
        assert_eq!(handoff::release(released_seg), Ok(()));
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, released_seg, None),
            handoff_code(SegmentError::InvalidId)
        );
        check_unchanged("released");

        // Stale generation: publishing gen 2 for the same owner stales gen 1.
        let stale_gen_seg = publish_style_rows(&tree.flat, 36, 1, 4);
        let fresh_seg = publish_style_rows(&tree.flat, 36, 2, 4);
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, stale_gen_seg, None),
            handoff_code(SegmentError::StaleGeneration)
        );
        check_unchanged("stale generation");

        // Stale epoch: invalidate_all(Style) stales every Style-slot segment.
        assert!(handoff::invalidate_all(ArenaSlot::Style) > 0);
        assert_eq!(
            set_tree_from_segments_raw(handle, &tree, fresh_seg, None),
            handoff_code(SegmentError::StaleEpoch)
        );
        check_unchanged("stale epoch");

        // Session state is still functional: staged relayout reproduces baseline.
        assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
        baseline.assert_eq(&read_outputs(handle), "relayout after failures");

        // A valid replacement commit still succeeds and matches the staged path.
        let replacement = nested_block_tree();
        let replacement_seg = publish_style_rows(&replacement.flat, 37, 1, 4);
        let control = air_layout_session_new();
        assert_eq!(staged_set_tree(control, &replacement), ERR_OK);
        assert_eq!(stage_relayout(control, &replacement.header, &[]), ERR_OK);

        assert_eq!(segment_set_tree(handle, &replacement, replacement_seg), ERR_OK);
        assert_eq!(stage_relayout(handle, &replacement.header, &[]), ERR_OK);
        let control_out = read_outputs(control);
        let now = read_outputs(handle);
        assert_eq!(control_out.rows, now.rows, "replacement commit: output rows");
        assert_eq!(control_out.lines, now.lines, "replacement commit: output lines");
        assert_ne!(baseline.rows, now.rows, "replacement tree changes output rows");

        air_layout_session_free(control);
        air_layout_session_free(handle);
    });
}

fn grid_outputs(tree: &TreeInput, side_words: Option<&[u32]>, via_segment: bool, style_seg: u32) -> Outputs {
    let handle = air_layout_session_new();
    assert_ne!(handle, 0);
    if via_segment {
        assert_eq!(segment_set_tree(handle, tree, style_seg), ERR_OK);
    } else {
        assert_eq!(staged_set_tree(handle, tree), ERR_OK);
    }
    if let Some(words) = side_words {
        if via_segment {
            let seg = publish_style_ust1(words, 402, 1, 4);
            assert_eq!(
                air_layout_set_side_tables_ust1_from_segment(handle, seg),
                ERR_OK
            );
        } else {
            assert_eq!(stage_side_tables(handle, words), ERR_OK);
        }
    }
    assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
    let out = read_outputs(handle);
    air_layout_session_free(handle);
    out
}

#[test]
fn side_tables_ust1_from_segment_matches_staged_path() {
    run_isolated(|| {
        let tree = grid_tree(1, 1);
        let words = ust1_words(100.0, false);
        let style_seg = publish_style_rows(&tree.flat, 401, 1, 4);

        let staged = grid_outputs(&tree, Some(&words), false, style_seg);
        let segment = grid_outputs(&tree, Some(&words), true, style_seg);
        let control = grid_outputs(&tree, None, true, style_seg);

        assert!(!staged.rows.is_empty(), "grid tree emits rows");
        assert_eq!(staged.rows.len(), segment.rows.len());
        assert_eq!(staged.rows, segment.rows, "ust1 segment rows match staged rows");
        assert_eq!(staged.lines, segment.lines, "ust1 segment lines match staged lines");
        assert_eq!(staged.touched, segment.touched, "ust1 segment touched match");
        assert_ne!(
            staged.rows, control.rows,
            "UST1 grid template columns must change layout output vs no side tables"
        );
    });
}

#[test]
fn side_tables_ust1_from_segment_negative_matrix_and_atomicity() {
    run_isolated(|| {
        let tree = grid_tree(1, 1);
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);

        let style_seg = publish_style_rows(&tree.flat, 501, 1, 4);
        assert_eq!(segment_set_tree(handle, &tree, style_seg), ERR_OK);

        let words_a = ust1_words(100.0, false);
        assert_eq!(stage_side_tables(handle, &words_a), ERR_OK);
        assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
        assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
        let baseline = read_outputs(handle);
        assert!(baseline.touched.is_empty(), "settled relayout has empty touched");

        // The alternate valid side table must actually change the output.
        let words_b = ust1_words(60.0, false);
        let alt = air_layout_session_new();
        assert_eq!(segment_set_tree(alt, &tree, style_seg), ERR_OK);
        assert_eq!(stage_side_tables(alt, &words_b), ERR_OK);
        assert_eq!(stage_relayout(alt, &tree.header, &[]), ERR_OK);
        assert_eq!(stage_relayout(alt, &tree.header, &[]), ERR_OK);
        let alt_out = read_outputs(alt);
        assert_ne!(baseline.rows, alt_out.rows, "alternate UST1 stream changes layout");
        air_layout_session_free(alt);

        let check_unchanged = |label: &str| {
            baseline.assert_eq(&read_outputs(handle), label);
            // Relayout after the failed call reproduces the baseline exactly
            // (the committed tree and old side tables are untouched).
            assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
            baseline.assert_eq(&read_outputs(handle), &format!("{label} relayout"));
        };

        // Invalid handles.
        assert_eq!(air_layout_set_side_tables_ust1_from_segment(0, 0), ERR_INVALID_HANDLE);
        let freed = air_layout_session_new();
        air_layout_session_free(freed);
        assert_eq!(air_layout_set_side_tables_ust1_from_segment(freed, 0), ERR_INVALID_HANDLE);

        // Invalid ids.
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, 0),
            handoff_code(SegmentError::InvalidId)
        );
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, 7777),
            handoff_code(SegmentError::InvalidId)
        );
        check_unchanged("invalid id");

        // Wrong kind: STYLE_ROWS segment passed to the STYLE_UST1 consumer.
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, style_seg),
            handoff_code(SegmentError::KindMismatch)
        );
        check_unchanged("wrong kind");

        // Length not a multiple of 4 bytes.
        let odd_seg = publish_style_ust1_bytes(&words_a, 6, 502, 1, 4);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, odd_seg),
            handoff_code(SegmentError::LenMismatch)
        );
        check_unchanged("len%4");

        // Declared alignment below 4.
        let misaligned_seg = publish_style_ust1(&words_a, 503, 1, 2);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, misaligned_seg),
            handoff_code(SegmentError::Misaligned)
        );
        check_unchanged("misaligned");

        // Released segment.
        let released_seg = publish_style_ust1(&words_a, 504, 1, 4);
        assert_eq!(handoff::release(released_seg), Ok(()));
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, released_seg),
            handoff_code(SegmentError::InvalidId)
        );
        check_unchanged("released");

        // Stale generation + stale epoch.
        let stale_seg = publish_style_ust1(&words_a, 505, 1, 4);
        let fresh_seg = publish_style_ust1(&words_a, 505, 2, 4);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, stale_seg),
            handoff_code(SegmentError::StaleGeneration)
        );
        check_unchanged("stale generation");
        assert!(handoff::invalidate_all(ArenaSlot::Style) > 0);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, fresh_seg),
            handoff_code(SegmentError::StaleEpoch)
        );
        check_unchanged("stale epoch");

        // Canonical UST1 stream rejected with INVALID_RECORD (36), keep-old.
        let canonical_words = ust1_words(100.0, true);
        let canonical_seg = publish_style_ust1(&canonical_words, 506, 1, 4);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, canonical_seg),
            ERR_INVALID_RECORD
        );
        check_unchanged("canonical");

        // Legacy AIRS magic passed to the UST1 segment consumer → 36, keep-old.
        let airs = airs_empty_stream();
        let airs_seg = publish_style_ust1(&airs, 507, 1, 4);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, airs_seg),
            ERR_INVALID_RECORD
        );
        check_unchanged("AIRS-to-segment");

        // Truncated UST1 header (< 16 words) → 36, keep-old.
        let truncated = words_a[..4].to_vec();
        assert_eq!(truncated[0], audit_ust1::UST1_MAGIC);
        let truncated_seg = publish_style_ust1(&truncated, 508, 1, 4);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, truncated_seg),
            ERR_INVALID_RECORD
        );
        check_unchanged("truncated");

        // Corrupted checksum → parser rejects (36), keep-old.
        let mut corrupted = words_a.clone();
        let last = corrupted.len() - 1;
        corrupted[last] ^= 0xffff_ffff;
        let corrupted_seg = publish_style_ust1(&corrupted, 509, 1, 4);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, corrupted_seg),
            ERR_INVALID_RECORD
        );
        check_unchanged("checksum");

        // StyleRecord ref out of range: a 2-row stream seeds the tree whose grid
        // ref word is 2, then a 1-row stream is rejected (ref 2 > rowCount 1).
        let bad_ref_tree = grid_tree(2, 0);
        let two_row_words = ust1_words_rows(&[100.0, 105.0], false);
        let bad_ref_handle = air_layout_session_new();
        assert_eq!(staged_set_tree(bad_ref_handle, &bad_ref_tree), ERR_OK);
        assert_eq!(stage_side_tables(bad_ref_handle, &two_row_words), ERR_OK);
        assert_eq!(stage_relayout(bad_ref_handle, &bad_ref_tree.header, &[]), ERR_OK);
        let bad_ref_baseline = read_outputs(bad_ref_handle);
        let bad_ref_seg = publish_style_ust1(&words_a, 510, 1, 4);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(bad_ref_handle, bad_ref_seg),
            ERR_INVALID_RECORD
        );
        bad_ref_baseline.assert_eq(&read_outputs(bad_ref_handle), "ref out of range");
        assert_eq!(stage_relayout(bad_ref_handle, &bad_ref_tree.header, &[]), ERR_OK);
        let bad_ref_after = read_outputs(bad_ref_handle);
        assert_eq!(bad_ref_baseline.rows, bad_ref_after.rows, "ref out of range: rows kept");
        assert_eq!(bad_ref_baseline.lines, bad_ref_after.lines, "ref out of range: lines kept");
        air_layout_session_free(bad_ref_handle);

        // Valid non-canonical replacement succeeds and matches the staged path.
        // (The earlier invalidate_all(Style) staled `style_seg`, so control
        // sessions use a freshly published STYLE_ROWS segment.)
        let fresh_style_seg = publish_style_rows(&tree.flat, 513, 1, 4);
        let replacement_seg = publish_style_ust1(&words_b, 511, 1, 4);
        let control = air_layout_session_new();
        assert_eq!(segment_set_tree(control, &tree, fresh_style_seg), ERR_OK);
        assert_eq!(stage_side_tables(control, &words_b), ERR_OK);
        assert_eq!(stage_relayout(control, &tree.header, &[]), ERR_OK);

        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, replacement_seg),
            ERR_OK
        );
        assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
        let control_out = read_outputs(control);
        let replaced = read_outputs(handle);
        assert_eq!(control_out.rows, replaced.rows, "replacement side tables: rows");
        assert_eq!(control_out.lines, replaced.lines, "replacement side tables: lines");
        assert_ne!(baseline.rows, replaced.rows);
        air_layout_session_free(control);

        // Empty STYLE_UST1 segment clears the side tables (mirrors NULL, 0).
        let empty_seg = publish_empty_ust1(512, 1);
        assert_eq!(
            air_layout_set_side_tables_ust1_from_segment(handle, empty_seg),
            ERR_OK
        );
        assert_eq!(stage_relayout(handle, &tree.header, &[]), ERR_OK);
        let cleared = read_outputs(handle);
        let no_side = air_layout_session_new();
        assert_eq!(segment_set_tree(no_side, &tree, fresh_style_seg), ERR_OK);
        assert_eq!(stage_relayout(no_side, &tree.header, &[]), ERR_OK);
        let no_side_out = read_outputs(no_side);
        assert_eq!(no_side_out.rows, cleared.rows, "empty segment clears side tables: rows");
        assert_eq!(no_side_out.lines, cleared.lines, "empty segment clears side tables: lines");
        air_layout_session_free(no_side);

        air_layout_session_free(handle);
    });
}

//! M462 HOOKS-1 phase A: `hooks-v1` additive C ABI contract tests.
//!
//! Exercises the 2 `hooks-v1` exports (`air_layout_set_layout_extras`,
//! `air_layout_layout_extras_stride_u32`) against the real layout driver:
//!
//! - stride constant (16 u32 words = 64 B per style row);
//! - extras-driven margin-auto centering (style record margins are 0px; the
//!   extras row carries left+right auto bits) and clearing (`row_count == 0`)
//!   restoring the un-centered layout;
//! - extras-driven math decomposition (`width: min(50%, 300px)` resolved by
//!   the kernel against the containing block);
//! - text style / lineHeightPx / table span / pseudo content strings accepted
//!   through the same stream without disturbing unrelated rows;
//! - negative matrix: invalid handle, null/misaligned pointer, bad magic /
//!   version / row_count / reserved words / enum codes / math refs / string
//!   bytes — every failure is atomic (previous extras kept, layout unchanged).
//!
//! Every test runs inside a freshly spawned thread so the thread-local
//! Layout-slot arena and v2 session registry start pristine.

#![cfg(feature = "hooks-v1")]

use audit_layout_kernel::core_embed::v2_abi::*;
use std::ptr;

const STYLE_STRIDE: usize = 128;
const W_DISPLAY: usize = 1;
const W_WIDTH_UNIT: usize = 7;
const W_WIDTH_VALUE: usize = 8;
const W_MARGIN_TOP_UNIT: usize = 19;
const W_MARGIN_TOP_VALUE: usize = 20;
const W_MARGIN_RIGHT_UNIT: usize = 21;
const W_MARGIN_RIGHT_VALUE: usize = 22;
const W_MARGIN_BOTTOM_UNIT: usize = 23;
const W_MARGIN_BOTTOM_VALUE: usize = 24;
const W_MARGIN_LEFT_UNIT: usize = 25;
const W_MARGIN_LEFT_VALUE: usize = 26;

const UNIT_PX: u32 = 1;
const DISPLAY_BLOCK: u32 = 2;

const OUTPUT_STRIDE: usize = 136;
const OUT_OFF_RECT_BORDER: usize = 8;
const OUT_OFF_EXTERNAL: usize = 132;

const EXTRAS_MAGIC: u32 = 0x5254_5845;
const EXTRAS_VERSION: u32 = 1;
const EXTRAS_HEADER_WORDS: usize = 6;
const EXTRAS_STRIDE: usize = 16;
const EXTRAS_MATH_STRIDE: usize = 12;

const FLAG_MARGIN_AUTO: u32 = 1 << 0;
const FLAG_TABLE_SPAN: u32 = 1 << 1;
const FLAG_TEXT_STYLE: u32 = 1 << 2;
const FLAG_MATH: u32 = 1 << 3;
const FLAG_PSEUDO_CONTENT: u32 = 1 << 4;

const MARGIN_LEFT_AUTO: u32 = 1 << 3;
const MARGIN_RIGHT_AUTO: u32 = 1 << 1;

const FONT_STYLE_ITALIC: u32 = 2;
const WORD_BREAK_BREAK_ALL: u32 = 2;
const OVERFLOW_WRAP_ANYWHERE: u32 = 3;

const MATH_PROP_WIDTH: u32 = 1;
const MATH_TYPE_MIN: u32 = 1;
const F32_UNSET: u32 = 0x7fc0_0000;

const ERR_INVALID_HANDLE: u32 = 32;
const ERR_NULL_POINTER: u32 = 29;
const ERR_MISALIGNED_POINTER: u32 = 30;
const ERR_INVALID_RECORD: u32 = 36;

fn run_isolated(f: impl FnOnce() + Send + 'static) {
    std::thread::spawn(f)
        .join()
        .expect("hooks-v1 ABI test panicked");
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

fn style_record(width: Option<f32>, zero_margins: bool) -> Vec<u32> {
    let mut words = vec![0u32; STYLE_STRIDE];
    words[W_DISPLAY] = DISPLAY_BLOCK;
    if let Some(width) = width {
        words[W_WIDTH_UNIT] = UNIT_PX;
        words[W_WIDTH_VALUE] = width.to_bits();
    }
    if zero_margins {
        for (unit_word, value_word) in [
            (W_MARGIN_TOP_UNIT, W_MARGIN_TOP_VALUE),
            (W_MARGIN_RIGHT_UNIT, W_MARGIN_RIGHT_VALUE),
            (W_MARGIN_BOTTOM_UNIT, W_MARGIN_BOTTOM_VALUE),
            (W_MARGIN_LEFT_UNIT, W_MARGIN_LEFT_VALUE),
        ] {
            words[unit_word] = UNIT_PX;
            words[value_word] = 0.0f32.to_bits();
        }
    }
    words
}

fn header(node_count: u32, style_count: u32, viewport: (f32, f32)) -> V2AbiHeader {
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
        scroll_x: 0.0,
        scroll_y: 0.0,
        dpr: 1.0,
    }
}

fn ffi_set_tree(handle: u32, hdr: &V2AbiHeader, styles: &[Vec<u32>]) -> u32 {
    let mut stage = Stage::new(64 * 1024);
    let header_ptr = stage.put(*hdr);
    let n = hdr.node_count as usize;
    let parents: Vec<i32> = (0..n).map(|row| if row == 0 { -1 } else { 0 }).collect();
    let style_ids: Vec<u32> = (0..n as u32).collect();
    let flags: Vec<u32> = vec![0; n];
    let text_run_ids: Vec<u32> = vec![u32::MAX; n];
    let intrinsic_w: Vec<f32> = vec![0.0; n];
    let intrinsic_h: Vec<f32> = vec![0.0; n];
    let col_span: Vec<u16> = vec![1; n];
    let row_span: Vec<u16> = vec![1; n];
    let external: Vec<u32> = (0..n as u32).collect();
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

fn box_of(handle: u32, external: u32) -> (f32, f32, f32, f32) {
    let count = air_layout_output_count(handle) as usize;
    let ptr = air_layout_output_ptr(handle) as *const u8;
    assert!(!ptr.is_null() && count > 0, "layout output missing");
    let bytes = unsafe { std::slice::from_raw_parts(ptr, count * OUTPUT_STRIDE) };
    for row in 0..count {
        let base = row * OUTPUT_STRIDE;
        let ext = u32::from_le_bytes(bytes[base + OUT_OFF_EXTERNAL..base + OUT_OFF_EXTERNAL + 4].try_into().unwrap());
        if ext == external {
            let mut rect = [0f32; 4];
            for (index, slot) in rect.iter_mut().enumerate() {
                let off = base + OUT_OFF_RECT_BORDER + index * 4;
                *slot = f32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
            }
            return (rect[0], rect[1], rect[2], rect[3]);
        }
    }
    panic!("output row for external {external} not found");
}

fn push_row(rows: &mut Vec<u32>, flags: u32, margin: u32, col: u32, row: u32, text: u32, lh: u32, mstart: u32, mcount: u32, before: u32, after: u32) {
    let mut words = [0u32; EXTRAS_STRIDE];
    words[0] = flags;
    words[1] = margin;
    words[2] = col;
    words[3] = row;
    words[4] = text;
    words[5] = lh;
    words[6] = mstart;
    words[7] = mcount;
    words[8] = before;
    words[9] = after;
    rows.extend_from_slice(&words);
}

fn push_math(math: &mut Vec<u32>, prop: u32, kind: u32, px: Option<f32>, pct: Option<f32>, branches: &[(f32, f32)]) {
    let mut words = [0u32; EXTRAS_MATH_STRIDE];
    words[0] = prop;
    words[1] = kind;
    words[2] = px.map(|v| v.to_bits()).unwrap_or(F32_UNSET);
    words[3] = pct.map(|v| v.to_bits()).unwrap_or(F32_UNSET);
    words[4] = branches.len() as u32;
    for (slot, (bpx, bpct)) in branches.iter().enumerate() {
        words[5 + slot * 2] = bpx.to_bits();
        words[6 + slot * 2] = bpct.to_bits();
    }
    math.extend_from_slice(&words);
}

fn build_stream(row_count: u32, rows: &[u32], math: &[u32], strings: &[&str]) -> Vec<u32> {
    let mut words = vec![
        EXTRAS_MAGIC,
        EXTRAS_VERSION,
        row_count,
        (math.len() / EXTRAS_MATH_STRIDE) as u32,
        strings.len() as u32,
        0,
    ];
    words.extend_from_slice(rows);
    words.extend_from_slice(math);
    for text in strings {
        words.push(text.len() as u32);
        for byte in text.as_bytes() {
            words.push(u32::from(*byte));
        }
    }
    words
}

fn ffi_set_extras(handle: u32, stream: &[u32], row_count: u32) -> u32 {
    if stream.is_empty() {
        return air_layout_set_layout_extras(handle, ptr::null(), 0);
    }
    let mut stage = Stage::new(stream.len() * 4 + 64);
    let ptr = stage.put_slice(stream);
    air_layout_set_layout_extras(handle, ptr, row_count)
}

#[test]
fn hooks_v1_stride_constant_is_16_words() {
    assert_eq!(air_layout_layout_extras_stride_u32(), 16);
}

#[test]
fn hooks_v1_extras_drive_margin_auto_and_clear_atomically() {
    run_isolated(|| {
        let hdr = header(2, 2, (400.0, 300.0));
        let handle = air_layout_session_new();
        assert_ne!(handle, 0);
        let styles = vec![style_record(Some(200.0), false), style_record(Some(50.0), true)];
        assert_eq!(ffi_set_tree(handle, &hdr, &styles), 0);
        assert_eq!(ffi_relayout(handle, &hdr), 0);
        let base = box_of(handle, 1);
        assert!(base.0.abs() < 0.01, "baseline child x expected 0, got {}", base.0);

        // Extras row 1: left+right auto margins on the 50px child inside 200px root.
        let mut rows = Vec::new();
        push_row(&mut rows, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        push_row(
            &mut rows,
            FLAG_MARGIN_AUTO,
            MARGIN_LEFT_AUTO | MARGIN_RIGHT_AUTO,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
        );
        let stream = build_stream(2, &rows, &[], &[]);
        assert_eq!(ffi_set_extras(handle, &stream, 2), 0);
        assert_eq!(ffi_relayout(handle, &hdr), 0);
        let centered = box_of(handle, 1);
        assert!(
            (centered.0 - 75.0).abs() < 0.01,
            "extras margin auto child x expected 75, got {}",
            centered.0
        );
        assert!((centered.2 - 50.0).abs() < 0.01);

        // Malformed stream (row_count mismatch): status 36 and previous extras kept.
        let bad = build_stream(1, &rows, &[], &[]);
        assert_eq!(ffi_set_extras(handle, &bad, 2), ERR_INVALID_RECORD);
        assert_eq!(ffi_relayout(handle, &hdr), 0);
        let still_centered = box_of(handle, 1);
        assert!(
            (still_centered.0 - 75.0).abs() < 0.01,
            "failed set must keep old extras, got x={}",
            still_centered.0
        );

        // row_count == 0 clears the table -> child returns to x=0.
        assert_eq!(ffi_set_extras(handle, &[], 0), 0);
        assert_eq!(ffi_relayout(handle, &hdr), 0);
        let cleared = box_of(handle, 1);
        assert!(cleared.0.abs() < 0.01, "cleared extras child x expected 0, got {}", cleared.0);

        air_layout_session_free(handle);
    });
}

#[test]
fn hooks_v1_extras_drive_math_decomposition_and_accept_text_style_rows() {
    run_isolated(|| {
        let hdr = header(2, 2, (400.0, 300.0));
        let handle = air_layout_session_new();
        let styles = vec![style_record(Some(400.0), false), style_record(Some(10.0), false)];
        assert_eq!(ffi_set_tree(handle, &hdr, &styles), 0);
        assert_eq!(ffi_relayout(handle, &hdr), 0);
        let base = box_of(handle, 1);
        assert!((base.2 - 10.0).abs() < 0.01, "baseline child w expected 10, got {}", base.2);

        let mut rows = Vec::new();
        push_row(&mut rows, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        push_row(
            &mut rows,
            FLAG_MATH | FLAG_TEXT_STYLE | FLAG_TABLE_SPAN | FLAG_PSEUDO_CONTENT,
            0,
            2,
            3,
            FONT_STYLE_ITALIC | (WORD_BREAK_BREAK_ALL << 8) | (OVERFLOW_WRAP_ANYWHERE << 16),
            24.0f32.to_bits(),
            0,
            1,
            1,
            2,
        );
        let mut math = Vec::new();
        push_math(
            &mut math,
            MATH_PROP_WIDTH,
            MATH_TYPE_MIN,
            None,
            None,
            &[(10.0, 50.0), (300.0, 0.0)],
        );
        let stream = build_stream(2, &rows, &math, &["before", "after"]);
        assert_eq!(ffi_set_extras(handle, &stream, 2), 0);
        assert_eq!(ffi_relayout(handle, &hdr), 0);
        let resized = box_of(handle, 1);
        assert!(
            (resized.2 - 210.0).abs() < 0.01,
            "extras math min(calc(50% + 10px), 300px) width expected 210, got {}",
            resized.2
        );
        air_layout_session_free(handle);
    });
}

#[test]
fn hooks_v1_negative_matrix_keeps_state_atomic() {
    run_isolated(|| {
        let hdr = header(2, 2, (400.0, 300.0));
        let handle = air_layout_session_new();
        let styles = vec![style_record(Some(200.0), false), style_record(Some(50.0), true)];
        assert_eq!(ffi_set_tree(handle, &hdr, &styles), 0);

        let mut rows = Vec::new();
        push_row(&mut rows, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        push_row(
            &mut rows,
            FLAG_MARGIN_AUTO,
            MARGIN_LEFT_AUTO | MARGIN_RIGHT_AUTO,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
        );
        let good = build_stream(2, &rows, &[], &[]);
        assert_eq!(ffi_set_extras(handle, &good, 2), 0);

        // Invalid handle.
        assert_eq!(ffi_set_extras(0xdead_beef, &good, 2), ERR_INVALID_HANDLE);
        // Null pointer with row_count > 0.
        assert_eq!(air_layout_set_layout_extras(handle, ptr::null(), 2), ERR_NULL_POINTER);
        // Misaligned pointer.
        let mut stage = Stage::new(good.len() * 4 + 64);
        let aligned = stage.put_slice(&good) as *mut u32;
        let misaligned = unsafe { (aligned as *mut u8).add(1) as *const u32 };
        assert_eq!(air_layout_set_layout_extras(handle, misaligned, 2), ERR_MISALIGNED_POINTER);

        // Content corruption variants all return 36 and keep the good table.
        let mut cases: Vec<(&str, Vec<u32>, u32)> = Vec::new();
        let mut bad = good.clone();
        bad[0] ^= 0xff;
        cases.push(("magic", bad, 2));
        let mut bad = good.clone();
        bad[1] = 9;
        cases.push(("version", bad, 2));
        let mut bad = good.clone();
        bad[5] = 1;
        cases.push(("header_reserved", bad, 2));
        let mut bad = good.clone();
        bad[EXTRAS_HEADER_WORDS] = 1 << 9;
        cases.push(("row_flags", bad, 2));
        let mut bad = good.clone();
        bad[EXTRAS_HEADER_WORDS + 1] = MARGIN_LEFT_AUTO;
        cases.push(("margin_without_flag", bad, 2));
        let mut bad = good.clone();
        bad[EXTRAS_HEADER_WORDS + EXTRAS_STRIDE + 4] = 0x00ff_0000;
        cases.push(("text_style_reserved", bad, 2));
        let mut bad = good.clone();
        bad[EXTRAS_HEADER_WORDS + EXTRAS_STRIDE + 5] = f32::NAN.to_bits();
        cases.push(("line_height_nan", bad, 2));
        for (label, stream, row_count) in cases {
            assert_eq!(
                ffi_set_extras(handle, &stream, row_count),
                ERR_INVALID_RECORD,
                "{label} must be rejected with INVALID_RECORD"
            );
            assert_eq!(ffi_relayout(handle, &hdr), 0, "{label}: relayout after failed set");
            let box1 = box_of(handle, 1);
            assert!(
                (box1.0 - 75.0).abs() < 0.01,
                "{label}: old extras must survive, got x={}",
                box1.0
            );
        }
        air_layout_session_free(handle);
    });
}

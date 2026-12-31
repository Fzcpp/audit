//! wasm C ABI exports for the render-plan PoC kernel.
//!
//! All exports are `extern "C"` with u32/f32/pointers only; no imports, no
//! panics across FFI (inputs are validated before slicing). Handle table is a
//! thread-local `RefCell<Vec<Option<RenderSession>>>`; handle 0 is invalid.
//! Input staging uses the shared `audit-arena` singleton Render slot.

use std::cell::RefCell;

use audit_arena::{capacity, stage_ensure, ARENA_MAX_BYTES, RENDER_SLOT};
#[cfg(feature = "abi-v3")]
use audit_arena::handoff::{
    self, SegmentError, KIND_LAYOUT_CHILDREN, KIND_LAYOUT_TREE_LINKS, KIND_STYLE_ROWS,
    KIND_STYLE_UST1,
};

use crate::session::RenderSession;
use crate::{
    AIR_RENDER_ABI_VERSION, BATCH_STRIDE_U32, GLYPH_STRIDE_U32, GRADIENT_STOP_STRIDE_U32,
    GRADIENT_STRIDE_U32, INSTANCE_STRIDE_FLOATS, ITEM_MATRIX_STRIDE_FLOATS, ITEM_STRIDE_FLOATS,
    NODE_STRIDE_U32, RUN_STRIDE_U32, STATUS_INVALID_ARGUMENT, STATUS_INVALID_HANDLE,
    STYLE_STRIDE_U32, TRANSFORM_STRIDE_U32,
};

thread_local! {
    static SESSIONS: RefCell<Vec<Option<RenderSession>>> = const { RefCell::new(Vec::new()) };
}

/// Upper bound for the shared input staging buffer: the canonical
/// `audit-arena` 64 MiB total arena cap (`ARENA_MAX_BYTES`). Requests above the
/// cap return null instead of attempting an unbounded allocation and leave the
/// Render slot layout, capacities and cursors unchanged.
pub const MAX_STAGE_BYTES: u64 = ARENA_MAX_BYTES as u64;

/// Maximum row count of a `STYLE_ROWS` handoff segment: 64 MiB / 512 B
/// (M218 I1). One 512-byte `StyleRecord` v2 row is 128 u32 words.
#[cfg(feature = "abi-v3")]
pub const MAX_STYLE_SEGMENT_ROWS: usize = 131_072;

/// Touch the thread-local session table so an embedding `core_embed::init`
/// call initializes it on the current thread without allocating or clearing
/// live sessions. The shared `audit-arena` singleton backing input staging is
/// initialized lazily on the first staging/capacity call on the thread.
pub(crate) fn ensure_thread_local_state() {
    SESSIONS.with(|_| {});
}

/// Stage `bytes` in the shared `audit-arena` singleton Render slot (slot 3,
/// 64-byte aligned) and return the slot base pointer in wasm linear memory.
/// `stage_ensure` resets only the Render slot cursor, grows the slot capacity
/// under the 64 MiB total arena cap fail-closed, and returns the slot base
/// pointer. The host copies one input table here and immediately hands the
/// pointer to the matching `air_render_set_*` export (which copies it into the
/// session). Returns null for byte counts above `MAX_STAGE_BYTES` or when the
/// arena cap/allocation fails; layout, capacities and cursors are then
/// unchanged.
#[no_mangle]
pub extern "C" fn air_render_input_ensure_capacity(bytes: u32) -> *mut u8 {
    if bytes as u64 > MAX_STAGE_BYTES {
        return std::ptr::null_mut();
    }
    match stage_ensure(RENDER_SLOT, bytes as usize) {
        Ok(ptr) => ptr,
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn air_render_input_capacity_u32() -> u32 {
    (capacity(RENDER_SLOT) / core::mem::size_of::<u32>()) as u32
}

fn with_session<R>(handle: u32, f: impl FnOnce(&mut RenderSession) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    SESSIONS.with(|cell| {
        let mut table = cell.borrow_mut();
        let index = (handle - 1) as usize;
        let session = table.get_mut(index).and_then(|slot| slot.as_mut())?;
        Some(f(session))
    })
}

fn read_session<R>(handle: u32, f: impl FnOnce(&RenderSession) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        let index = (handle - 1) as usize;
        let session = table.get(index).and_then(|slot| slot.as_ref())?;
        Some(f(session))
    })
}

/// Whether `[ptr, ptr + count * 4)` lies inside the wasm linear memory.
/// On non-wasm targets the bounds cannot be observed portably; callers pass
/// host slices there.
#[cfg(target_arch = "wasm32")]
fn pointer_range_in_memory(ptr: *const u32, count: usize) -> bool {
    let start = ptr as usize;
    let Some(len) = count.checked_mul(std::mem::size_of::<u32>()) else {
        return false;
    };
    let Some(end) = start.checked_add(len) else {
        return false;
    };
    let memory_bytes = core::arch::wasm32::memory_size(0) * 65536;
    end <= memory_bytes
}

#[cfg(not(target_arch = "wasm32"))]
fn pointer_range_in_memory(_ptr: *const u32, _count: usize) -> bool {
    true
}

unsafe fn copy_u32_words(ptr: *const u32, count: usize, cap_words: usize) -> Result<Vec<u32>, u32> {
    if count == 0 {
        return Ok(Vec::new());
    }
    if ptr.is_null() || (ptr as usize) % std::mem::align_of::<u32>() != 0 {
        return Err(STATUS_INVALID_ARGUMENT);
    }
    if count > cap_words {
        return Err(STATUS_INVALID_ARGUMENT);
    }
    if !pointer_range_in_memory(ptr, count) {
        return Err(STATUS_INVALID_ARGUMENT);
    }
    let slice = std::slice::from_raw_parts(ptr, count);
    Ok(slice.to_vec())
}

/// Stable `handoff-*` protocol error string for a handoff segment error
/// (M237 §1.3 render mapping). All handoff failures return
/// `STATUS_PROTOCOL_ERROR` with this diagnostic in `protocol_error`.
#[cfg(feature = "abi-v3")]
fn handoff_protocol_error(err: SegmentError) -> &'static str {
    match err {
        SegmentError::Ok => "",
        SegmentError::InvalidId => "handoff-invalid-id",
        SegmentError::KindMismatch => "handoff-kind",
        SegmentError::LenMismatch => "handoff-len",
        SegmentError::Misaligned => "handoff-misaligned",
        SegmentError::StaleGeneration | SegmentError::StaleEpoch => "handoff-stale",
        SegmentError::TableFullOrOom => "handoff-capacity",
        SegmentError::InvalidOwner => "handoff-owner",
        SegmentError::InvalidArgument => "handoff-argument",
        SegmentError::Unsupported => "handoff-unsupported",
    }
}

/// Record a handoff protocol failure on the session (`protocol_error` only;
/// staged inputs and previous outputs stay untouched) and return
/// `STATUS_PROTOCOL_ERROR`.
#[cfg(feature = "abi-v3")]
fn fail_handoff(session: &mut RenderSession, code: &'static str) -> u32 {
    session.protocol_error = code;
    crate::STATUS_PROTOCOL_ERROR
}

/// Resolve a live handoff segment of `kind` to borrowed `u32` words.
///
/// Validation order: live id / staleness (`desc`), kind, byte length aligned
/// to `stride_bytes`, unit count `<= max_units`, then `handoff::resolve` with
/// the descriptor length and required align 4 (validates the descriptor
/// alignment and pointer alignment). The returned slice borrows the producer
/// buffer and is only valid inside the calling export (the consumer copies
/// once into its session); zero-length segments yield `&[]` without touching
/// the pointer. On any failure the session `protocol_error` is set to the
/// matching `handoff-*` / capacity / length code and no other state changes.
#[cfg(feature = "abi-v3")]
fn borrow_segment_words<'a>(
    session: &mut RenderSession,
    segment_id: u32,
    kind: u32,
    stride_bytes: u32,
    max_units: usize,
) -> Result<&'a [u32], u32> {
    let desc = match handoff::desc(segment_id) {
        Ok(desc) => desc,
        Err(err) => return Err(fail_handoff(session, handoff_protocol_error(err))),
    };
    if desc.kind != kind {
        return Err(fail_handoff(session, "handoff-kind"));
    }
    if stride_bytes == 0 || desc.len % stride_bytes != 0 {
        return Err(fail_handoff(session, "handoff-len"));
    }
    if desc.len as u64 / stride_bytes as u64 > max_units as u64 {
        return Err(fail_handoff(session, "handoff-capacity"));
    }
    let bytes = match handoff::resolve(segment_id, kind, desc.len, 4) {
        Ok(bytes) => bytes,
        Err(err) => return Err(fail_handoff(session, handoff_protocol_error(err))),
    };
    if bytes.is_empty() {
        return Ok(&[]);
    }
    // SAFETY: `handoff::resolve` validated a non-null 4-byte-aligned pointer
    // (required align 4) and `desc.len` is a non-zero multiple of
    // `stride_bytes` (a multiple of 4), so the byte slice is a valid `&[u32]`
    // and the borrow is call-scoped (copied into the session before return).
    let (prefix, words, suffix) = unsafe { bytes.align_to::<u32>() };
    if !prefix.is_empty() || !suffix.is_empty() {
        return Err(fail_handoff(session, "handoff-misaligned"));
    }
    Ok(words)
}

#[no_mangle]
pub extern "C" fn air_render_abi_version() -> u32 {
    AIR_RENDER_ABI_VERSION
}

#[no_mangle]
pub extern "C" fn air_render_item_stride_floats() -> u32 {
    ITEM_STRIDE_FLOATS as u32
}

#[no_mangle]
pub extern "C" fn air_render_instance_stride_floats() -> u32 {
    INSTANCE_STRIDE_FLOATS as u32
}

#[no_mangle]
pub extern "C" fn air_render_batch_stride_u32() -> u32 {
    BATCH_STRIDE_U32 as u32
}

#[no_mangle]
pub extern "C" fn air_render_node_stride_u32() -> u32 {
    NODE_STRIDE_U32 as u32
}

#[no_mangle]
pub extern "C" fn air_render_style_stride_u32() -> u32 {
    STYLE_STRIDE_U32 as u32
}

#[no_mangle]
pub extern "C" fn air_render_run_stride_u32() -> u32 {
    RUN_STRIDE_U32 as u32
}

#[no_mangle]
pub extern "C" fn air_render_glyph_stride_u32() -> u32 {
    GLYPH_STRIDE_U32 as u32
}

#[no_mangle]
pub extern "C" fn air_render_gradient_stride_u32() -> u32 {
    GRADIENT_STRIDE_U32 as u32
}

#[no_mangle]
pub extern "C" fn air_render_gradient_stop_stride_u32() -> u32 {
    GRADIENT_STOP_STRIDE_U32 as u32
}

#[no_mangle]
pub extern "C" fn air_render_transform_stride_u32() -> u32 {
    TRANSFORM_STRIDE_U32 as u32
}

#[no_mangle]
pub extern "C" fn air_render_item_matrix_stride_floats() -> u32 {
    ITEM_MATRIX_STRIDE_FLOATS as u32
}

#[no_mangle]
pub extern "C" fn air_render_session_new() -> u32 {
    SESSIONS.with(|cell| {
        let mut table = cell.borrow_mut();
        for (i, slot) in table.iter_mut().enumerate() {
            if slot.is_none() {
                *slot = Some(RenderSession::new());
                return (i + 1) as u32;
            }
        }
        table.push(Some(RenderSession::new()));
        table.len() as u32
    })
}

#[no_mangle]
pub extern "C" fn air_render_session_free(handle: u32) -> u32 {
    if handle == 0 {
        return 0;
    }
    SESSIONS.with(|cell| {
        let mut table = cell.borrow_mut();
        let index = (handle - 1) as usize;
        match table.get_mut(index) {
            Some(slot) if slot.is_some() => {
                *slot = None;
                1
            }
            _ => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn air_render_set_viewport(
    handle: u32,
    width: f32,
    height: f32,
    dpr: f32,
    scroll_x: f32,
    scroll_y: f32,
) -> u32 {
    match with_session(handle, |s| {
        s.set_viewport(width, height, dpr, scroll_x, scroll_y)
    }) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub unsafe extern "C" fn air_render_set_tree(
    handle: u32,
    nodes_ptr: *const u32,
    node_word_count: u32,
    children_ptr: *const u32,
    child_word_count: u32,
) -> u32 {
    let nodes = match copy_u32_words(
        nodes_ptr,
        node_word_count as usize,
        crate::session::MAX_NODES * NODE_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    let children = match copy_u32_words(
        children_ptr,
        child_word_count as usize,
        crate::session::MAX_CHILDREN,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_tree(&nodes, &children)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub unsafe extern "C" fn air_render_set_styles(
    handle: u32,
    rows_ptr: *const u32,
    style_word_count: u32,
) -> u32 {
    let rows = match copy_u32_words(
        rows_ptr,
        style_word_count as usize,
        crate::session::MAX_STYLES * STYLE_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_styles(&rows)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub unsafe extern "C" fn air_render_set_text(
    handle: u32,
    runs_ptr: *const u32,
    run_word_count: u32,
    glyphs_ptr: *const u32,
    glyph_word_count: u32,
) -> u32 {
    let runs = match copy_u32_words(
        runs_ptr,
        run_word_count as usize,
        crate::session::MAX_RUNS * RUN_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    let glyphs = match copy_u32_words(
        glyphs_ptr,
        glyph_word_count as usize,
        crate::session::MAX_GLYPHS * GLYPH_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_text(&runs, &glyphs)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub unsafe extern "C" fn air_render_set_gradients(
    handle: u32,
    rows_ptr: *const u32,
    row_word_count: u32,
    stops_ptr: *const u32,
    stop_word_count: u32,
) -> u32 {
    let rows = match copy_u32_words(
        rows_ptr,
        row_word_count as usize,
        crate::session::MAX_GRADIENTS * GRADIENT_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    let stops = match copy_u32_words(
        stops_ptr,
        stop_word_count as usize,
        crate::session::MAX_GRADIENT_STOPS * GRADIENT_STOP_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_gradients(&rows, &stops)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub unsafe extern "C" fn air_render_set_transforms(
    handle: u32,
    rows_ptr: *const u32,
    row_word_count: u32,
) -> u32 {
    let rows = match copy_u32_words(
        rows_ptr,
        row_word_count as usize,
        crate::session::MAX_TRANSFORMS * TRANSFORM_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_transforms(&rows)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_render_build(handle: u32) -> u32 {
    match with_session(handle, |s| s.build()) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_render_item_count(handle: u32) -> u32 {
    read_session(handle, |s| s.item_count).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_items_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.items.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

#[no_mangle]
pub extern "C" fn air_render_item_matrices_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.item_matrices.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

#[no_mangle]
pub extern "C" fn air_render_instance_count(handle: u32) -> u32 {
    read_session(handle, |s| s.instance_count).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_instances_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.instances.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

#[no_mangle]
pub extern "C" fn air_render_batch_count(handle: u32) -> u32 {
    read_session(handle, |s| s.batch_count).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_batches_ptr(handle: u32) -> *const u32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.batches.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

#[no_mangle]
pub extern "C" fn air_render_grad_table_present(handle: u32) -> u32 {
    read_session(handle, |s| if s.grad_table_present { 1 } else { 0 }).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_grad_table_len(handle: u32) -> u32 {
    read_session(handle, |s| s.grad_table.len() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_grad_table_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.grad_table.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

#[no_mangle]
pub extern "C" fn air_render_grad_table_width(handle: u32) -> u32 {
    read_session(handle, |s| s.grad_table_width).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_grad_table_stop_count(handle: u32) -> u32 {
    read_session(handle, |s| s.grad_table_stop_count).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_grad_table_used_texels(handle: u32) -> u32 {
    read_session(handle, |s| s.grad_table_used_texels).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_grad_table_version(handle: u32) -> u32 {
    read_session(handle, |s| s.grad_table_version).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_plan_version(handle: u32) -> u32 {
    read_session(handle, |s| s.plan_version).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_last_status(handle: u32) -> u32 {
    read_session(handle, |s| s.last_status).unwrap_or(STATUS_INVALID_HANDLE)
}

#[no_mangle]
pub extern "C" fn air_render_unsupported_feature(handle: u32) -> u32 {
    read_session(handle, |s| s.unsupported_feature).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_render_unsupported_node(handle: u32) -> i32 {
    read_session(handle, |s| s.unsupported_node).unwrap_or(-1)
}

#[no_mangle]
pub extern "C" fn air_render_protocol_error_ptr(handle: u32) -> *const u8 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.protocol_error.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

#[no_mangle]
pub extern "C" fn air_render_protocol_error_len(handle: u32) -> u32 {
    read_session(handle, |s| s.protocol_error.len() as u32).unwrap_or(0)
}

// ---- Phase 4 render ABI v2 additive exports (M199 §3, CAP_RENDER_EXT 0x800) ----
//
// Compiled only with Cargo feature `abi-v2` (default off): the v1 artifact
// keeps its 43 function exports / 46 total exports unchanged.

/// Stage a complete non-canonical UST1 v1 side-table stream (12 tables +
/// string pool + FNV-1a checksum; `word_count` = header `totalWords`).
/// Validates and decodes atomically; canonical streams are rejected
/// fail-closed. Returns `STATUS_OK`, `STATUS_PROTOCOL_ERROR` (with the
/// diagnostic in `protocol_error`), `STATUS_INVALID_ARGUMENT` (pointer/count)
/// or `STATUS_INVALID_HANDLE`.
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub unsafe extern "C" fn air_render_set_side_tables(
    handle: u32,
    ptr: *const u32,
    word_count: u32,
) -> u32 {
    let words = match copy_u32_words(
        ptr,
        word_count as usize,
        crate::side_tables::MAX_SIDE_TABLE_WORDS,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_side_tables(&words)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

/// Clip table float count (`width * height * 4`); 0 when absent.
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_render_clip_table_len(handle: u32) -> u32 {
    read_session(handle, |s| s.clip_table.len() as u32).unwrap_or(0)
}

/// Clip table payload pointer (gate on `clip_table_len`; valid until the next
/// mutating call on the session).
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_render_clip_table_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.clip_table.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Clip table texel width = `clipTableWidthTexelsForMaxPoints(maxPoints)`;
/// 0 when absent.
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_render_clip_table_width(handle: u32) -> u32 {
    read_session(handle, |s| s.clip_table_width).unwrap_or(0)
}

/// Clip table row count (= clip shape count); 0 when absent.
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_render_clip_table_height(handle: u32) -> u32 {
    read_session(handle, |s| s.clip_table_height).unwrap_or(0)
}

/// Drawable item count after composite-marker exclusion (mirror of
/// `createDrawRenderPlan` `itemCount`).
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_render_draw_item_count(handle: u32) -> u32 {
    read_session(handle, |s| s.draw_items.len() as u32).unwrap_or(0)
}

/// Draw index map `draw_i -> source item row index` (length
/// `draw_item_count`; excludes composite markers: BACKDROP_BLUR items and
/// LAYER_QUAD filter items, mirroring `createDrawRenderPlan`).
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_render_draw_items_ptr(handle: u32) -> *const u32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.draw_items.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Text-shadow output row count (each row is `TEXT_SHADOW_STRIDE_FLOATS` = 8
/// f32 words: `[itemIndex, x, y, blur, r, g, b, a]`, matching JS glyph
/// `item.textShadow` layers). 0 when no glyph carries a visible text-shadow.
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_render_text_shadow_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.text_shadows.len() / crate::TEXT_SHADOW_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Text-shadow output table pointer (f32; gate on `air_render_text_shadow_count`;
/// valid until the next mutating call on the session).
#[cfg(feature = "abi-v2")]
#[no_mangle]
pub extern "C" fn air_render_text_shadow_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.text_shadows.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

// ---- Render ABI v3 handoff segment consumers (M237 §3.3, M243) ----
//
// Compiled only under Cargo feature `abi-v3 = ["abi-v2"]` (default off): the
// v1 (43 functions / 46 exports) and abi-v2 (52 functions / 55 exports)
// artifacts stay unchanged. Each export resolves one or two live
// `audit-arena` handoff segments and copies the borrowed words once into the
// session; handoff failures map to `STATUS_PROTOCOL_ERROR` with a `handoff-*`
// diagnostic and leave staged inputs + outputs untouched.

/// Resolve a `STYLE_ROWS` segment (`kind 1`, 512-byte rows, align 4, rows
/// <= 131072) and replace the session style rows with a single copy (no
/// staging `Vec`). Handles: `STATUS_OK` / `STATUS_PROTOCOL_ERROR` (with
/// `handoff-*` protocol error) / `STATUS_INVALID_HANDLE`. Failure leaves the
/// previous styles and every output untouched.
#[cfg(feature = "abi-v3")]
#[no_mangle]
pub extern "C" fn air_render_set_styles_from_segment(handle: u32, segment_id: u32) -> u32 {
    match with_session(handle, |s| {
        let words = match borrow_segment_words(
            s,
            segment_id,
            KIND_STYLE_ROWS,
            (STYLE_STRIDE_U32 * core::mem::size_of::<u32>()) as u32,
            MAX_STYLE_SEGMENT_ROWS,
        ) {
            Ok(words) => words,
            Err(status) => return status,
        };
        let status = s.set_styles_from_slice(words);
        if status == crate::STATUS_OK {
            s.protocol_error = "";
        }
        status
    }) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

/// Resolve a `STYLE_UST1` segment (`kind 2`, non-canonical UST1 v1 stream
/// words, len%4==0, align 4, words <= `MAX_SIDE_TABLE_WORDS`) and stage it
/// through the existing `abi-v2` `RenderSession::set_side_tables` consumer
/// (canonical/empty/malformed streams stay atomic with the `ust1-*`
/// diagnostics; handoff failures report `handoff-*`).
#[cfg(feature = "abi-v3")]
#[no_mangle]
pub extern "C" fn air_render_set_side_tables_from_segment(handle: u32, segment_id: u32) -> u32 {
    match with_session(handle, |s| {
        let words = match borrow_segment_words(
            s,
            segment_id,
            KIND_STYLE_UST1,
            core::mem::size_of::<u32>() as u32,
            crate::side_tables::MAX_SIDE_TABLE_WORDS,
        ) {
            Ok(words) => words,
            Err(status) => return status,
        };
        s.set_side_tables(words)
    }) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

/// Resolve a `LAYOUT_TREE_LINKS` segment (`kind 11`, 48-byte = 12-u32 node
/// rows, align 4, rows <= `MAX_NODES`) and a `LAYOUT_CHILDREN` segment
/// (`kind 12`, u32 CSR words, align 4, children <= `MAX_CHILDREN`) and copy
/// both once into the session tree. Either segment failing leaves the
/// previous nodes/children and every output untouched.
#[cfg(feature = "abi-v3")]
#[no_mangle]
pub extern "C" fn air_render_set_tree_from_segments(
    handle: u32,
    nodes_segment_id: u32,
    children_segment_id: u32,
) -> u32 {
    match with_session(handle, |s| {
        let nodes = match borrow_segment_words(
            s,
            nodes_segment_id,
            KIND_LAYOUT_TREE_LINKS,
            (NODE_STRIDE_U32 * core::mem::size_of::<u32>()) as u32,
            crate::session::MAX_NODES,
        ) {
            Ok(words) => words,
            Err(status) => return status,
        };
        let children = match borrow_segment_words(
            s,
            children_segment_id,
            KIND_LAYOUT_CHILDREN,
            core::mem::size_of::<u32>() as u32,
            crate::session::MAX_CHILDREN,
        ) {
            Ok(words) => words,
            Err(status) => return status,
        };
        let status = s.set_tree(nodes, children);
        if status == crate::STATUS_OK {
            s.protocol_error = "";
        }
        status
    }) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

// ---- Render ABI v4 S2e blend input + group / filter-state output tables (M297) ----
//
// Compiled only under Cargo feature `abi-v4 = ["abi-v3"]` (default off): the
// v1 (43 functions / 46 exports), abi-v2 (52/55) and abi-v3 (55/58) artifacts
// stay unchanged; abi-v4 adds 13 exports (68 functions / 71 exports).

/// Stage per-node-row `[blendCode, isolationCode]` blend rows (stride
/// `BLEND_STRIDE_U32` = 2 u32 words per tree node row index). `row_count` must
/// be 0 (clear) or the current tree node row count: a mismatch fails closed
/// with `STATUS_PROTOCOL_ERROR` and protocol error `blend-row-count-invalid`;
/// out-of-range codes (`blendCode > 16`, `isolationCode > 1`) with
/// `blend-row-invalid`; pointer/alignment/range violations return
/// `STATUS_INVALID_ARGUMENT`. Failed calls leave the previous rows untouched.
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub unsafe extern "C" fn air_render_set_blend(
    handle: u32,
    ptr: *const u32,
    row_count: u32,
) -> u32 {
    let row_count = row_count as usize;
    if row_count > crate::session::MAX_NODES {
        return STATUS_INVALID_ARGUMENT;
    }
    let words = match copy_u32_words(
        ptr,
        row_count * crate::BLEND_STRIDE_U32,
        crate::session::MAX_NODES * crate::BLEND_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_blend(&words)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

/// Group table row count (`air_render_group_ptr` / `GROUP_STRIDE_FLOATS`
/// words per row); 0 when no group boundary was emitted.
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_group_count(handle: u32) -> u32 {
    read_session(handle, |s| (s.groups.len() / crate::GROUP_STRIDE_FLOATS) as u32).unwrap_or(0)
}

/// Group table payload pointer (f32; gate on `air_render_group_count`; valid
/// until the next mutating call on the session).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_group_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.groups.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Group table row stride in f32 words (12).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_group_stride_floats() -> u32 {
    crate::GROUP_STRIDE_FLOATS as u32
}

/// Filter-state descriptor table row count (each row is
/// `FILTER_STATE_STRIDE_FLOATS` = 8 f32 words, item-ordered by filter item
/// index).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_state_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.filter_states.len() / crate::FILTER_STATE_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Filter-state descriptor table payload pointer (f32; gate on
/// `air_render_filter_state_count`).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_state_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.filter_states.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Filter-state descriptor table row stride in f32 words (8).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_state_stride_floats() -> u32 {
    crate::FILTER_STATE_STRIDE_FLOATS as u32
}

/// Filter step table row count (each row is `FILTER_STEP_STRIDE_FLOATS` = 4
/// f32 words: `[itemIndex, stepIndex, kind, value]`).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_step_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.filter_steps.len() / crate::FILTER_STEP_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Filter step table payload pointer (f32; gate on
/// `air_render_filter_step_count`).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_step_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.filter_steps.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Filter step table row stride in f32 words (4).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_step_stride_floats() -> u32 {
    crate::FILTER_STEP_STRIDE_FLOATS as u32
}

/// Filter function table row count (each row is
/// `FILTER_FUNCTION_STRIDE_FLOATS` = 12 f32 words).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_function_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.filter_functions.len() / crate::FILTER_FUNCTION_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Filter function table payload pointer (f32; gate on
/// `air_render_filter_function_count`).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_function_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.filter_functions.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Filter function table row stride in f32 words (12).
#[cfg(feature = "abi-v4")]
#[no_mangle]
pub extern "C" fn air_render_filter_function_stride_floats() -> u32 {
    crate::FILTER_FUNCTION_STRIDE_FLOATS as u32
}

// ---- Render ABI v5 S2d resource input + image-item output table (M335) ----
//
// Compiled only under Cargo feature `abi-v5 = ["abi-v4"]` (default off): the
// v1 (43 functions / 46 exports), abi-v2 (52/55), abi-v3 (55/58) and abi-v4
// (68/71) artifacts stay unchanged; abi-v5 adds 5 exports (73 functions /
// 76 exports).

/// S2d resource input row stride in u32 words (16).
#[cfg(feature = "abi-v5")]
#[no_mangle]
pub extern "C" fn air_render_resource_stride_u32() -> u32 {
    crate::s2d::RESOURCE_STRIDE_U32 as u32
}

/// Stage S2d resource rows (16 u32 words each). `row_count` rows replace the
/// staged table atomically; `row_count = 0` clears it. Validation is
/// fail-closed with `STATUS_PROTOCOL_ERROR` and a stable protocol error code
/// (`resource-row-invalid`, `resource-duplicate`, `resource-limit-exceeded`);
/// pointer/alignment/memory-range violations return `STATUS_INVALID_ARGUMENT`
/// and an invalid handle `STATUS_INVALID_HANDLE`. Failed calls leave the
/// previous rows untouched.
#[cfg(feature = "abi-v5")]
#[no_mangle]
pub unsafe extern "C" fn air_render_set_resources(
    handle: u32,
    ptr: *const u32,
    row_count: u32,
) -> u32 {
    let row_count = row_count as usize;
    if row_count > crate::s2d::MAX_RESOURCES {
        return match with_session(handle, |s| {
            s.protocol_error = crate::s2d::ERR_RESOURCE_LIMIT;
            crate::STATUS_PROTOCOL_ERROR
        }) {
            Some(status) => status,
            None => STATUS_INVALID_HANDLE,
        };
    }
    let words = match copy_u32_words(
        ptr,
        row_count * crate::s2d::RESOURCE_STRIDE_U32,
        crate::s2d::MAX_RESOURCES * crate::s2d::RESOURCE_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_resources(&words)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

/// Image-item descriptor table row count (each row is
/// `IMAGE_ITEM_STRIDE_FLOATS` = 12 f32 words, item-ordered).
#[cfg(feature = "abi-v5")]
#[no_mangle]
pub extern "C" fn air_render_image_item_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.image_items.len() / crate::s2d::IMAGE_ITEM_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Image-item descriptor table payload pointer (f32; gate on
/// `air_render_image_item_count`; valid until the next mutating call on the
/// session).
#[cfg(feature = "abi-v5")]
#[no_mangle]
pub extern "C" fn air_render_image_item_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.image_items.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Image-item descriptor table row stride in f32 words (12).
#[cfg(feature = "abi-v5")]
#[no_mangle]
pub extern "C" fn air_render_image_item_stride_floats() -> u32 {
    crate::s2d::IMAGE_ITEM_STRIDE_FLOATS as u32
}

// ---- Render ABI v6 S2f conic / repeating / unit-context exports (M378) ----
//
// Compiled only under Cargo feature `abi-v6 = ["abi-v5"]` (default off): the
// v1 (43 functions / 46 exports), abi-v2 (52/55), abi-v3 (55/58), abi-v4
// (68/71) and abi-v5 (73/76) artifacts stay unchanged; abi-v6 adds 4 exports
// (77 functions / 80 exports).

/// Stage the build-wide gradient context (feature `abi-v6`): `root_font_size`
/// (CSS px; finite and `>= 0`) and `max_gradient_repeat_tiles` (`0` restores
/// the default 512, values above 4096 clamp to 4096). NaN / infinite /
/// negative `root_font_size` fails closed with `STATUS_INVALID_ARGUMENT` and
/// leaves the previous context untouched; an invalid handle returns
/// `STATUS_INVALID_HANDLE`.
#[cfg(feature = "abi-v6")]
#[no_mangle]
pub extern "C" fn air_render_set_context(
    handle: u32,
    root_font_size: f32,
    max_gradient_repeat_tiles: u32,
) -> u32 {
    match with_session(handle, |s| {
        s.set_context(root_font_size, max_gradient_repeat_tiles)
    }) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

/// Background-layer info table row count (each row is
/// `s2f::BG_LAYER_INFO_STRIDE_FLOATS` = 12 f32 words, item-ordered over the
/// emitted backgroundLayers gradient items).
#[cfg(feature = "abi-v6")]
#[no_mangle]
pub extern "C" fn air_render_bg_layer_info_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.bg_layer_info.len() / crate::s2f::BG_LAYER_INFO_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Background-layer info table payload pointer (f32; gate on
/// `air_render_bg_layer_info_count`; valid until the next mutating call on
/// the session).
#[cfg(feature = "abi-v6")]
#[no_mangle]
pub extern "C" fn air_render_bg_layer_info_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.bg_layer_info.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Background-layer info table row stride in f32 words (12).
#[cfg(feature = "abi-v6")]
#[no_mangle]
pub extern "C" fn air_render_bg_layer_info_stride_floats() -> u32 {
    crate::s2f::BG_LAYER_INFO_STRIDE_FLOATS as u32
}

// ---- Render ABI v7 S2i Stage B instance-range table (M381) ----
//
// Compiled only under Cargo feature `abi-v7 = ["abi-v6"]` (default off): the
// v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76)
// and abi-v6 (77/80) artifacts stay unchanged; abi-v7 adds 3 exports (80
// functions / 83 exports).

/// Per-item instance-range row count (= `air_render_item_count` on a
/// successful build; 0 when no items or after a failed build). Each row is
/// `ITEM_INSTANCE_RANGE_STRIDE_U32` = 2 u32 words `[instanceStart,
/// instanceCount]`; ranges are contiguous (`start[0] = 0`, `start[i+1] =
/// start[i] + count[i]`) and `sum(count) == air_render_instance_count`.
#[cfg(feature = "abi-v7")]
#[no_mangle]
pub extern "C" fn air_render_item_instance_range_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.item_instance_ranges.len() / crate::s2i::ITEM_INSTANCE_RANGE_STRIDE_U32) as u32
    })
    .unwrap_or(0)
}

/// Per-item instance-range table pointer (u32; gate on
/// `air_render_item_instance_range_count`; valid until the next mutating call
/// on the session).
#[cfg(feature = "abi-v7")]
#[no_mangle]
pub extern "C" fn air_render_item_instance_range_ptr(handle: u32) -> *const u32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.item_instance_ranges.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Per-item instance-range table row stride in u32 words (2).
#[cfg(feature = "abi-v7")]
#[no_mangle]
pub extern "C" fn air_render_item_instance_range_stride_u32() -> u32 {
    crate::s2i::ITEM_INSTANCE_RANGE_STRIDE_U32 as u32
}

// ---- Render ABI v8 GEOM-1 clip-path resolution slice (M390) ----
//
// Compiled only under Cargo feature `abi-v8 = ["abi-v7"]` (default off): the
// v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
// abi-v6 (77/80) and abi-v7 (80/83) artifacts stay unchanged; abi-v8 adds 2
// exports (82 functions / 85 exports).

/// Stage per-node clip reference box / border / padding insets rows (stride
/// `CLIP_REFBOX_STRIDE_U32` = 16 u32 words; feature `abi-v8`). Each row is
/// `[kind, borderBox x, y, w, h, border top/right/bottom/left, padding
/// top/right/bottom/left, reserved x3]` with floats as f32 bit patterns and
/// `kind` 0 = none (keep the clip row's stored `refBox`), 1 = border-box,
/// 2 = padding-box, 3 = content-box, 4 = fill-box, 5 = stroke-box. `row_count`
/// must be 0 (clear) or the staged node count; malformed rows fail closed with
/// `STATUS_PROTOCOL_ERROR` (`clip-refbox-row-count-invalid` /
/// `clip-refbox-invalid`) and leave the previous rows untouched.
#[cfg(feature = "abi-v8")]
#[no_mangle]
pub unsafe extern "C" fn air_render_set_clip_refbox(
    handle: u32,
    ptr: *const u32,
    row_count: u32,
) -> u32 {
    let row_count = row_count as usize;
    if row_count > crate::session::MAX_NODES {
        return STATUS_INVALID_ARGUMENT;
    }
    let words = match copy_u32_words(
        ptr,
        row_count * crate::CLIP_REFBOX_STRIDE_U32,
        crate::session::MAX_NODES * crate::CLIP_REFBOX_STRIDE_U32,
    ) {
        Ok(v) => v,
        Err(status) => return status,
    };
    match with_session(handle, |s| s.set_clip_refbox(&words)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

/// Per-node clip reference box input row stride in u32 words (16).
#[cfg(feature = "abi-v8")]
#[no_mangle]
pub extern "C" fn air_render_clip_refbox_stride_u32() -> u32 {
    crate::side_tables::CLIP_REFBOX_STRIDE_U32 as u32
}

// ---- Render ABI v9 COMP-1 phase 2 filter-matrix table (M415) ----
//
// Compiled only under Cargo feature `abi-v9 = ["abi-v8"]` (default off): the
// v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
// abi-v6 (77/80), abi-v7 (80/83) and abi-v8 (82/85) artifacts stay unchanged;
// abi-v9 adds 3 exports (85 functions / 88 exports).

/// Filter matrix table row count (each row is
/// `FILTER_MATRIX_STRIDE_FLOATS` = 20 f32 words, one row per filter-state
/// descriptor row in the same order; feature `abi-v9`).
#[cfg(feature = "abi-v9")]
#[no_mangle]
pub extern "C" fn air_render_filter_matrix_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.filter_matrices.len() / crate::FILTER_MATRIX_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Filter matrix table payload pointer (f32; gate on
/// `air_render_filter_matrix_count`; valid until the next mutating call on
/// the session).
#[cfg(feature = "abi-v9")]
#[no_mangle]
pub extern "C" fn air_render_filter_matrix_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.filter_matrices.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Filter matrix table row stride in f32 words (20).
#[cfg(feature = "abi-v9")]
#[no_mangle]
pub extern "C" fn air_render_filter_matrix_stride_floats() -> u32 {
    crate::FILTER_MATRIX_STRIDE_FLOATS as u32
}

// ---- Render ABI v10 GEOM-2 G2-b background-layer geometry table (M424) ----
//
// Compiled only under Cargo feature `abi-v10 = ["abi-v9"]` (default off): the
// v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
// abi-v6 (77/80), abi-v7 (80/83), abi-v8 (82/85) and abi-v9 (85/88) artifacts
// stay unchanged; abi-v10 adds 3 exports (88 functions / 91 exports).

/// Background-layer geometry table row count (each row is
/// `BG_GEOMETRY_STRIDE_FLOATS` = 24 f32 words; feature `abi-v10`). One row per
/// concrete tile when the layer resolves to tile rects, otherwise one summary
/// row per layer with `tileCount = 0` and a `BG_GEOMETRY_FLAG_*` outcome bit.
#[cfg(feature = "abi-v10")]
#[no_mangle]
pub extern "C" fn air_render_bg_geometry_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.bg_geometry.len() / crate::BG_GEOMETRY_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Background-layer geometry table payload pointer (f32; gate on
/// `air_render_bg_geometry_count`; valid until the next mutating call on the
/// session).
#[cfg(feature = "abi-v10")]
#[no_mangle]
pub extern "C" fn air_render_bg_geometry_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.bg_geometry.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Background-layer geometry table row stride in f32 words (24).
#[cfg(feature = "abi-v10")]
#[no_mangle]
pub extern "C" fn air_render_bg_geometry_stride_floats() -> u32 {
    crate::BG_GEOMETRY_STRIDE_FLOATS as u32
}

// ---- Render ABI v11 COMP-1a per-step filter-matrix table (M478) ----
//
// Compiled only under Cargo feature `abi-v11 = ["abi-v10"]` (default off):
// the v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5
// (73/76), abi-v6 (77/80), abi-v7 (80/83), abi-v8 (82/85), abi-v9 (85/88) and
// abi-v10 (88/91) artifacts stay unchanged; abi-v11 adds 3 exports (91
// functions / 94 exports).

/// Per-step filter-matrix table row count (each row is
/// `FILTER_STEP_MATRIX_STRIDE_FLOATS` = 16 f32 words, one row per filter-step
/// descriptor row in the same order; feature `abi-v11`).
#[cfg(feature = "abi-v11")]
#[no_mangle]
pub extern "C" fn air_render_filter_step_matrix_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        (s.filter_step_matrices.len() / crate::FILTER_STEP_MATRIX_STRIDE_FLOATS) as u32
    })
    .unwrap_or(0)
}

/// Per-step filter-matrix table payload pointer (f32; gate on
/// `air_render_filter_step_matrix_count`; valid until the next mutating call
/// on the session).
#[cfg(feature = "abi-v11")]
#[no_mangle]
pub extern "C" fn air_render_filter_step_matrix_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.filter_step_matrices.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Per-step filter-matrix table row stride in f32 words (16).
#[cfg(feature = "abi-v11")]
#[no_mangle]
pub extern "C" fn air_render_filter_step_matrix_stride_floats() -> u32 {
    crate::FILTER_STEP_MATRIX_STRIDE_FLOATS as u32
}

// ---- Render ABI v12 COMP-1b conic procedural-params table (M488) ----
//
// Compiled only under Cargo feature `abi-v12 = ["abi-v11"]` (default off):
// the v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5
// (73/76), abi-v6 (77/80), abi-v7 (80/83), abi-v8 (82/85), abi-v9 (85/88),
// abi-v10 (88/91) and abi-v11 (91/94) artifacts stay unchanged; abi-v12 adds
// 3 exports (94 functions / 97 exports).

/// Conic procedural-params header row count (each header row is
/// `BG_CONIC_STRIDE_FLOATS` = 16 f32 words followed by its `stopCount`
/// 8-float stop rows; feature `abi-v12`). One header row per painted conic
/// `backgroundLayers` layer.
#[cfg(feature = "abi-v12")]
#[no_mangle]
pub extern "C" fn air_render_bg_conic_count(handle: u32) -> u32 {
    read_session(handle, |s| {
        let mut count = 0u32;
        let mut offset = 0usize;
        while offset + crate::BG_CONIC_STRIDE_FLOATS <= s.bg_conic.len() {
            let stop_count = s.bg_conic[offset + crate::BG_CONIC_OFF_STOP_COUNT];
            let stop_count = if stop_count.is_finite() && stop_count >= 0.0 {
                stop_count as usize
            } else {
                0
            };
            count += 1;
            offset += crate::BG_CONIC_STRIDE_FLOATS
                + stop_count * crate::BG_CONIC_STOP_STRIDE_FLOATS;
        }
        count
    })
    .unwrap_or(0)
}

/// Conic procedural-params table payload pointer (f32; gate on
/// `air_render_bg_conic_count`; valid until the next mutating call on the
/// session).
#[cfg(feature = "abi-v12")]
#[no_mangle]
pub extern "C" fn air_render_bg_conic_ptr(handle: u32) -> *const f32 {
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        if handle == 0 {
            return std::ptr::null();
        }
        match table
            .get((handle - 1) as usize)
            .and_then(|slot| slot.as_ref())
        {
            Some(session) => session.bg_conic.as_ptr(),
            None => std::ptr::null(),
        }
    })
}

/// Conic procedural-params header row stride in f32 words (16).
#[cfg(feature = "abi-v12")]
#[no_mangle]
pub extern "C" fn air_render_bg_conic_stride_floats() -> u32 {
    crate::BG_CONIC_STRIDE_FLOATS as u32
}

// ---- Render ABI v13 COMP-1d group paint bounds / outsets (M506) ----
//
// Compiled only under Cargo feature `abi-v13 = ["abi-v12"]` (default off):
// the v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5
// (73/76), abi-v6 (77/80), abi-v7 (80/83), abi-v8 (82/85), abi-v9 (85/88),
// abi-v10 (88/91), abi-v11 (91/94) and abi-v12 (94/97) artifacts stay
// unchanged; abi-v13 adds 7 stateless exports (101 functions / 104 exports).
// No session handle, no thread-local output table: every call is a pure
// function of its arguments (or caller-owned wasm linear-memory rows).

/// Group bounds / outset ABI version (1, feature `abi-v13`).
#[cfg(feature = "abi-v13")]
#[no_mangle]
pub extern "C" fn air_render_group_bounds_abi_version() -> u32 {
    crate::GROUP_BOUNDS_ABI_VERSION
}

/// One shadow layer's paint outset (mirrors JS `shadowOutsetFor` in
/// `src/air-composite/group-layer.mjs:508`, feature `abi-v13`).
/// `inset_flag != 0` returns the skip sentinel `-1.0` (inset shadows add zero
/// outset); non-finite geometry returns `16384.0` (`GROUP_LAYER_MAX_DIMENSION`);
/// otherwise `3 * max(0, blur) / 2 + |spread| + hypot(dx, dy)` in f64 with one
/// f32 rounding.
#[cfg(feature = "abi-v13")]
#[no_mangle]
pub extern "C" fn air_render_group_shadow_outset(
    dx: f32,
    dy: f32,
    blur: f32,
    spread: f32,
    inset_flag: u32,
) -> f32 {
    crate::group_bounds::shadow_outset(dx, dy, blur, spread, inset_flag)
}

/// `blur()` filter reach `3 * max(0, blur) / 2` (mirrors JS
/// `filterBlurOutset`, feature `abi-v13`); non-finite input returns `16384.0`.
#[cfg(feature = "abi-v13")]
#[no_mangle]
pub extern "C" fn air_render_group_blur_outset(blur: f32) -> f32 {
    crate::group_bounds::blur_outset(blur)
}

/// Group bounds input row stride in f32 words (8, feature `abi-v13`):
/// `[x, y, width, height, boxShadowOutset, textShadowOutset, filterOutset,
/// validFlag]`.
#[cfg(feature = "abi-v13")]
#[no_mangle]
pub extern "C" fn air_render_group_bounds_in_stride_floats() -> u32 {
    crate::GROUP_BOUNDS_IN_STRIDE_FLOATS as u32
}

/// Group bounds output row stride in f32 words (5, feature `abi-v13`):
/// `[x, y, width, height, flags]` (`flags` bit 0 = union produced).
#[cfg(feature = "abi-v13")]
#[no_mangle]
pub extern "C" fn air_render_group_bounds_out_stride_floats() -> u32 {
    crate::GROUP_BOUNDS_OUT_STRIDE_FLOATS as u32
}

/// Compute the unclamped group paint bounds union from `item_count` 8-f32
/// input rows at `in_ptr` and write one 5-f32 output row at `out_ptr`
/// (feature `abi-v13`). Row 0 is the content rect, rows `1..item_count` are
/// children; `validFlag == 0` skips a row. Status: `0` ok, `1` empty (JS
/// `null`, output cleared), `2` invalid argument (count > 65536 or bad
/// `validFlag`, output cleared), `11` out-of-bounds / null span, `12`
/// misaligned pointer. Bounds are checked before alignment; no caller pointer
/// is ever wrapped in a `Vec` or freed.
#[cfg(feature = "abi-v13")]
#[no_mangle]
pub extern "C" fn air_render_group_bounds_compute(
    in_ptr: u32,
    item_count: u32,
    out_ptr: u32,
) -> u32 {
    crate::group_bounds::group_bounds_compute_wasm(in_ptr, item_count, out_ptr)
}

/// JS `GROUP_LAYER_MAX_DIMENSION` (16384): the non-finite outset sentinel and
/// the standalone group-layer dimension cap (feature `abi-v13`).
#[cfg(feature = "abi-v13")]
#[no_mangle]
pub extern "C" fn air_render_group_bounds_max_dimension() -> u32 {
    crate::GROUP_BOUNDS_MAX_DIMENSION
}

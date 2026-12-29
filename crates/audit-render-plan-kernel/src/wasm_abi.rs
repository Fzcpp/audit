//! wasm C ABI exports for the render-plan PoC kernel.
//!
//! All exports are `extern "C"` with u32/f32/pointers only; no imports, no
//! panics across FFI (inputs are validated before slicing). Handle table is a
//! thread-local `RefCell<Vec<Option<RenderSession>>>`; handle 0 is invalid.

use std::cell::RefCell;

use crate::session::RenderSession;
use crate::{
    AIR_RENDER_ABI_VERSION, BATCH_STRIDE_U32, GLYPH_STRIDE_U32, GRADIENT_STOP_STRIDE_U32,
    GRADIENT_STRIDE_U32, INSTANCE_STRIDE_FLOATS, ITEM_MATRIX_STRIDE_FLOATS, ITEM_STRIDE_FLOATS,
    NODE_STRIDE_U32, RUN_STRIDE_U32, STATUS_INVALID_ARGUMENT, STATUS_INVALID_HANDLE,
    STYLE_STRIDE_U32, TRANSFORM_STRIDE_U32,
};

thread_local! {
    static SESSIONS: RefCell<Vec<Option<RenderSession>>> = const { RefCell::new(Vec::new()) };
    static INPUT_STAGE: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

/// Upper bound for the shared input staging buffer (1 GiB). Requests above
/// the cap return null instead of attempting an unbounded allocation.
pub const MAX_STAGE_BYTES: u64 = 1 << 30;

/// Touch the thread-local session and staging tables so an embedding
/// `core_embed::init` call initializes them on the current thread without
/// allocating or clearing live sessions.
pub(crate) fn ensure_thread_local_state() {
    SESSIONS.with(|_| {});
    INPUT_STAGE.with(|_| {});
}

/// Grow the shared u32-aligned input staging buffer to at least `bytes`
/// bytes and return its pointer in wasm linear memory. The host copies one
/// input table here and immediately hands the pointer to the matching
/// `air_render_set_*` export (which copies it into the session). Returns null
/// for byte counts above `MAX_STAGE_BYTES` or when the allocation cannot be
/// reserved; u64 arithmetic keeps the word count exact on wasm32.
#[no_mangle]
pub extern "C" fn air_render_input_ensure_capacity(bytes: u32) -> *mut u8 {
    let total_bytes = bytes as u64;
    if total_bytes > MAX_STAGE_BYTES {
        return std::ptr::null_mut();
    }
    let words = ((total_bytes + 3) / 4) as usize;
    INPUT_STAGE.with(|cell| {
        let mut stage = cell.borrow_mut();
        if stage.len() < words {
            let additional = words - stage.len();
            if stage.try_reserve(additional).is_err() {
                return std::ptr::null_mut();
            }
            stage.resize(words, 0);
        }
        stage.as_mut_ptr() as *mut u8
    })
}

#[no_mangle]
pub extern "C" fn air_render_input_capacity_u32() -> u32 {
    INPUT_STAGE.with(|cell| cell.borrow().len() as u32)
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

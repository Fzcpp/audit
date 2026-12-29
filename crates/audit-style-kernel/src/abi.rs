//! Prototype `air_style_*` wasm ABI (0 imports, linear memory only).
//!
//! Exports:
//!   air_style_abi_version() -> u32 (1)
//!   air_style_session_new() -> u32 (1-based handle) / 0 on failure
//!   air_style_session_free(handle)
//!   air_style_input_ensure(len: u32) -> u32 (pointer to shared input scratch;
//!       backed by the `audit-arena` singleton Style slot, 64-byte aligned;
//!       resets only the Style slot cursor. Returns 0 fail-closed when `len`
//!       exceeds the 64 MiB arena cap (`audit_arena::ARENA_MAX_BYTES`) or the
//!       backing allocation fails, leaving the arena layout, capacities and
//!       cursors unchanged)
//!   air_style_input_ptr() -> u32 (current Style slot base pointer without
//!       resizing; re-read `memory.buffer` after any call that may grow memory)
//!   air_style_register_rules(handle, ptr, len) -> u32 (0 ok, 1..9 APR1 error,
//!       10 bad handle, 11 out-of-bounds: for len > 0, ptr+len is
//!       bounds-checked against the wasm linear memory length; bad handle is
//!       reported before the bounds check; len == 0 is treated as an empty
//!       input and skips the bounds check without dereferencing ptr)
//!   air_style_set_tree(handle, ptr, len) -> u32 (0 ok, 100..106 AST1 error,
//!       10 bad handle, 11 out-of-bounds as above)
//!   air_style_resolve(handle) -> u32 (0 ok, 10 bad handle, 20 rules not set,
//!       21 tree not set)
//!   air_style_node_count(handle) -> u32
//!   air_style_styles_ptr(handle) -> u32 (node_count * 128 u32 words)
//!   air_style_errors_ptr(handle) -> u32 (node_count u32 row error codes)
//!   air_style_recomputed_count(handle) -> u32 (elements successfully emitted)
//!   air_style_side_bytes_ptr(handle) -> u32 (non-canonical UST1 v1 binary
//!       side-table stream, including the merged string pool; legacy SST1 v2
//!       dumps remain decodable by the JS bridge for migration)
//!   air_style_side_bytes_len(handle) -> u32
//!   air_style_side_row_count(handle, kind: u32) -> u32 (kind 0..11)
//!
//! Pointer lifetime: all returned pointers are valid until the next mutating
//! call (`register_rules`, `set_tree`, `resolve`, `session_free`), matching
//! the `air_layout_*` discipline. JS must rebuild typed views after any call
//! that may grow memory.
//!
//! State: session handles live in a thread-local `RefCell` holder
//! (`SESSIONS`) and the shared input scratch is staged in the `audit-arena`
//! thread-local singleton's Style slot (`ArenaSlot::Style`, slot 1, 64-byte
//! alignment, 64 MiB fail-closed total cap), not in mutable static globals, so
//! the crate can be linked into `crates/audit-core` as an rlib without
//! aliasing or duplicate-global hazards. `wasm32-unknown-unknown` is
//! single-threaded, so there the thread-local holders have exactly the
//! previous process-wide semantics; native threads get isolated state. The
//! safe embedding surface is in [`crate::core_embed`].

use std::cell::RefCell;

use audit_arena::ArenaSlot;

use crate::side_tables::SIDE_TABLE_COUNT;
use crate::{
    KernelSession, ABI_VERSION, STATUS_BAD_HANDLE, STATUS_OK, STATUS_OUT_OF_BOUNDS,
    TREE_ERROR_BASE,
};

thread_local! {
    static SESSIONS: RefCell<Vec<Option<KernelSession>>> = const { RefCell::new(Vec::new()) };
}

#[cfg(target_arch = "wasm32")]
fn linear_memory_len() -> usize {
    core::arch::wasm32::memory_size(0) * 65536
}

#[cfg(not(target_arch = "wasm32"))]
fn linear_memory_len() -> usize {
    // Native test builds have no wasm linear memory; the ABI bounds check is
    // only meaningful for the wasm32 artifact (checked by the Node tests).
    usize::MAX
}

fn input_slice<'a>(ptr: u32, len: u32) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    let start = ptr as usize;
    let end = start.checked_add(len as usize)?;
    if end > linear_memory_len() {
        return None;
    }
    Some(unsafe { std::slice::from_raw_parts(start as *const u8, len as usize) })
}

fn has_session(handle: u32) -> bool {
    if handle == 0 {
        return false;
    }
    SESSIONS.with(|cell| {
        cell.borrow()
            .get((handle - 1) as usize)
            .map(|slot| slot.is_some())
            .unwrap_or(false)
    })
}

pub(crate) fn with_session<R>(
    handle: u32,
    f: impl FnOnce(&mut KernelSession) -> R,
) -> Option<R> {
    if handle == 0 {
        return None;
    }
    SESSIONS.with(|cell| {
        let mut list = cell.borrow_mut();
        let idx = (handle - 1) as usize;
        list.get_mut(idx).and_then(|slot| slot.as_mut().map(f))
    })
}

pub(crate) fn with_session_ref<R>(
    handle: u32,
    f: impl FnOnce(&KernelSession) -> R,
) -> Option<R> {
    if handle == 0 {
        return None;
    }
    SESSIONS.with(|cell| {
        let list = cell.borrow();
        let idx = (handle - 1) as usize;
        list.get(idx).and_then(|slot| slot.as_ref().map(f))
    })
}

fn free_session(handle: u32) -> bool {
    if handle == 0 {
        return false;
    }
    SESSIONS.with(|cell| {
        let mut list = cell.borrow_mut();
        let idx = (handle - 1) as usize;
        match list.get_mut(idx) {
            Some(slot) if slot.is_some() => {
                *slot = None;
                true
            }
            _ => false,
        }
    })
}

pub(crate) fn register_rules_bytes(handle: u32, bytes: &[u8]) -> u32 {
    match with_session(handle, |session| match session.register_rules(bytes) {
        Ok(()) => STATUS_OK,
        Err(err) => err.code(),
    }) {
        Some(status) => status,
        None => STATUS_BAD_HANDLE,
    }
}

pub(crate) fn set_tree_bytes(handle: u32, bytes: &[u8]) -> u32 {
    match with_session(handle, |session| match session.set_tree(bytes) {
        Ok(()) => STATUS_OK,
        Err(code) => TREE_ERROR_BASE + code,
    }) {
        Some(status) => status,
        None => STATUS_BAD_HANDLE,
    }
}

/// Stage `len` bytes in the shared `audit-arena` singleton's Style slot and
/// return its 64-byte-aligned slot base pointer.
///
/// Returns `0` fail-closed when `len` exceeds the 64 MiB arena cap
/// (`audit_arena::ARENA_MAX_BYTES`) or the backing allocation fails; the
/// arena layout, capacities and cursors are unchanged on failure.
fn input_ensure(len: u32) -> u32 {
    match audit_arena::stage_ensure(ArenaSlot::Style, len as usize) {
        Ok(ptr) => ptr as u32,
        Err(_) => 0,
    }
}

/// Base pointer of the shared `audit-arena` Style slot (the input scratch).
fn input_ptr() -> u32 {
    audit_arena::ptr(ArenaSlot::Style) as u32
}

pub(crate) fn touch_state() {
    SESSIONS.with(|cell| {
        let _ = cell.borrow();
    });
    // Materialize the shared audit-arena singleton for this thread; the Style
    // slot backs the input scratch.
    let _ = audit_arena::slot_layout();
}

#[no_mangle]
pub extern "C" fn air_style_abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn air_style_session_new() -> u32 {
    SESSIONS.with(|cell| {
        let mut list = cell.borrow_mut();
        list.push(Some(KernelSession::default()));
        list.len() as u32
    })
}

#[no_mangle]
pub extern "C" fn air_style_session_free(handle: u32) {
    let _ = free_session(handle);
}

pub(crate) fn session_free(handle: u32) -> bool {
    free_session(handle)
}

#[no_mangle]
pub extern "C" fn air_style_input_ensure(len: u32) -> u32 {
    input_ensure(len)
}

#[no_mangle]
pub extern "C" fn air_style_input_ptr() -> u32 {
    input_ptr()
}

#[no_mangle]
pub extern "C" fn air_style_register_rules(handle: u32, ptr: u32, len: u32) -> u32 {
    if !has_session(handle) {
        return STATUS_BAD_HANDLE;
    }
    let bytes: &[u8] = match input_slice(ptr, len) {
        Some(b) => b,
        None => return STATUS_OUT_OF_BOUNDS,
    };
    register_rules_bytes(handle, bytes)
}

#[no_mangle]
pub extern "C" fn air_style_set_tree(handle: u32, ptr: u32, len: u32) -> u32 {
    if !has_session(handle) {
        return STATUS_BAD_HANDLE;
    }
    let bytes: &[u8] = match input_slice(ptr, len) {
        Some(b) => b,
        None => return STATUS_OUT_OF_BOUNDS,
    };
    set_tree_bytes(handle, bytes)
}

#[no_mangle]
pub extern "C" fn air_style_resolve(handle: u32) -> u32 {
    match with_session(handle, |session| session.resolve()) {
        Some(status) => status,
        None => STATUS_BAD_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_style_node_count(handle: u32) -> u32 {
    with_session_ref(handle, |session| session.records().len() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_styles_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        let rows = session.records();
        if rows.is_empty() {
            0
        } else {
            rows.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_errors_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        let errors = session.errors();
        if errors.is_empty() {
            0
        } else {
            errors.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_recomputed_count(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        session
            .output
            .as_ref()
            .map(|o| o.resolved_nodes)
            .unwrap_or(0)
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_side_bytes_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.side_bytes.is_empty() {
            0
        } else {
            session.side_bytes.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_side_bytes_len(handle: u32) -> u32 {
    with_session_ref(handle, |session| session.side_bytes.len() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_side_row_count(handle: u32, kind: u32) -> u32 {
    with_session_ref(handle, |session| match session.side_tables() {
        Some(tables) if (kind as usize) < SIDE_TABLE_COUNT => tables.row_counts()[kind as usize] as u32,
        _ => 0,
    })
    .unwrap_or(0)
}

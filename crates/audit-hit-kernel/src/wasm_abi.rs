//! Standalone wasm C ABI for the `air_hit_*` namespace (M199 §4, 11 exports).
//!
//! Feature-gated behind `wasm-abi` (default on) so linking the crate into a
//! core cdylib with `default-features = false` leaks zero exports before the
//! core ABI v2 cutover. All exports are `extern "C"` with u32/f32/pointers
//! only; 0 imports, no panics across FFI (inputs are validated first).
//!
//! Handle table: thread-local `RefCell<Vec<Option<HitSession>>>`; handle 0 is
//! invalid, handles are `index + 1` and freed slots are reused. Input staging
//! is a per-namespace thread-local `Vec<u32>` (no `CoreArena` slot change).
//! Result buffers (`hits`, `path`) live in the session and are valid until
//! the next mutating call on that session (`air_hit_test`,
//! `air_hit_set_scene`, `air_hit_session_free`).

use std::cell::RefCell;

use crate::hit1::{decode_scene, HitScene};
use crate::query::hit_test;
use crate::{
    AIR_HIT_ABI_VERSION, HIT1_MAX_STAGE_BYTES, HIT1_MAX_WORDS, STATUS_INVALID_ARGUMENT,
    STATUS_INVALID_HANDLE, STATUS_NO_SCENE, STATUS_NON_FINITE_POINT, STATUS_OK,
    TEST_FLAG_COLLECT_ALL,
};

struct HitSession {
    scene: Option<HitScene>,
    hits: Vec<u32>,
    path: Vec<u32>,
    last_status: u32,
}

impl HitSession {
    fn new() -> HitSession {
        HitSession {
            scene: None,
            hits: Vec::new(),
            path: Vec::new(),
            last_status: STATUS_OK,
        }
    }
}

thread_local! {
    static SESSIONS: RefCell<Vec<Option<HitSession>>> = const { RefCell::new(Vec::new()) };
    static STAGING: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

/// Touch the thread-local session table so an embedding `core_embed::init`
/// initializes it on the current thread without allocating or clearing live
/// sessions.
pub(crate) fn ensure_thread_local_state() {
    SESSIONS.with(|_| {});
}

fn with_session_mut<R>(handle: u32, f: impl FnOnce(&mut HitSession) -> R) -> Option<R> {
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

fn read_session<R>(handle: u32, f: impl FnOnce(&HitSession) -> R) -> Option<R> {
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

/// Whether `[ptr, ptr + count * 4)` lies inside the wasm linear memory. On
/// non-wasm targets the bounds cannot be observed portably; callers pass
/// host slices there.
#[cfg(target_arch = "wasm32")]
fn pointer_range_in_memory(ptr: *const u32, count: usize) -> bool {
    let start = ptr as usize;
    let Some(len) = count.checked_mul(core::mem::size_of::<u32>()) else {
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

/// Namespace ABI version (1).
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_abi_version() -> u32 {
    AIR_HIT_ABI_VERSION
}

/// Allocate or reuse one opaque nonzero session handle; 0 on exhaustion.
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_session_new() -> u32 {
    SESSIONS.with(|cell| {
        let mut table = cell.borrow_mut();
        for (idx, slot) in table.iter_mut().enumerate() {
            if slot.is_none() {
                if idx >= (u32::MAX as usize) - 1 {
                    return 0;
                }
                *slot = Some(HitSession::new());
                return (idx as u32) + 1;
            }
        }
        if table.len() >= (u32::MAX as usize) - 1 {
            return 0;
        }
        table.push(Some(HitSession::new()));
        table.len() as u32
    })
}

/// Free a session handle. Returns 0 on success, `STATUS_INVALID_HANDLE` for
/// 0 / unknown / already-freed handles.
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_session_free(handle: u32) -> u32 {
    if handle == 0 {
        return STATUS_INVALID_HANDLE;
    }
    SESSIONS.with(|cell| {
        let mut table = cell.borrow_mut();
        let index = (handle - 1) as usize;
        match table.get_mut(index) {
            Some(slot) if slot.is_some() => {
                *slot = None;
                STATUS_OK
            }
            _ => STATUS_INVALID_HANDLE,
        }
    })
}

/// Grow the per-namespace thread-local staging buffer to at least `bytes`
/// bytes and return its (4-byte aligned) pointer; null above the 64 MiB cap
/// or on allocation failure. `bytes == 0` returns the current buffer pointer
/// without allocating.
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_input_ensure(bytes: u32) -> *mut u8 {
    if bytes as u64 > HIT1_MAX_STAGE_BYTES {
        return std::ptr::null_mut();
    }
    let want_words = ((bytes as usize) + 3) / 4;
    STAGING.with(|cell| {
        let mut buf = cell.borrow_mut();
        if buf.len() < want_words {
            let additional = want_words - buf.len();
            if buf.try_reserve(additional).is_err() {
                return std::ptr::null_mut();
            }
            buf.resize(want_words, 0);
        }
        buf.as_mut_ptr() as *mut u8
    })
}

/// Atomically decode/validate a HIT1 blob (`word_count` u32 words at `ptr`)
/// and replace the session's scene. On any failure the previous scene and
/// result buffers stay untouched and `last_status` records the typed code.
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_set_scene(handle: u32, ptr: *const u32, word_count: u32) -> u32 {
    if handle == 0 {
        return STATUS_INVALID_HANDLE;
    }
    with_session_mut(handle, |session| {
        if ptr.is_null() {
            session.last_status = STATUS_INVALID_ARGUMENT;
            return STATUS_INVALID_ARGUMENT;
        }
        if word_count == 0 || word_count as usize > HIT1_MAX_WORDS {
            session.last_status = STATUS_INVALID_ARGUMENT;
            return STATUS_INVALID_ARGUMENT;
        }
        if (ptr as usize) % core::mem::align_of::<u32>() != 0 {
            session.last_status = STATUS_INVALID_ARGUMENT;
            return STATUS_INVALID_ARGUMENT;
        }
        if !pointer_range_in_memory(ptr, word_count as usize) {
            session.last_status = STATUS_INVALID_ARGUMENT;
            return STATUS_INVALID_ARGUMENT;
        }
        // Copy out of linear memory before decoding allocates (a wasm
        // memory.grow must not race a live slice over host-provided memory).
        let words: Vec<u32> = unsafe { core::slice::from_raw_parts(ptr, word_count as usize).to_vec() };
        match decode_scene(&words) {
            Ok(scene) => {
                session.scene = Some(scene);
                session.hits.clear();
                session.path.clear();
                session.last_status = STATUS_OK;
                STATUS_OK
            }
            Err(status) => {
                session.last_status = status;
                status
            }
        }
    })
    .unwrap_or(STATUS_INVALID_HANDLE)
}

/// Run the hit test at `(x, y)`. `flags` bit 0 selects `collectAll`
/// (topmost-first hit list); bit 0 clear selects the single topmost hit;
/// bits 1..31 must be 0. Any call clears previous result buffers first.
/// Returns the typed status code (also stored as `last_status`).
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_test(handle: u32, x: f32, y: f32, flags: u32) -> u32 {
    if handle == 0 {
        return STATUS_INVALID_HANDLE;
    }
    with_session_mut(handle, |session| {
        session.hits.clear();
        session.path.clear();
        if flags & !TEST_FLAG_COLLECT_ALL != 0 {
            session.last_status = STATUS_INVALID_ARGUMENT;
            return STATUS_INVALID_ARGUMENT;
        }
        let x64 = x as f64;
        let y64 = y as f64;
        if !x64.is_finite() || !y64.is_finite() {
            session.last_status = STATUS_NON_FINITE_POINT;
            return STATUS_NON_FINITE_POINT;
        }
        let Some(scene) = session.scene.as_ref() else {
            session.last_status = STATUS_NO_SCENE;
            return STATUS_NO_SCENE;
        };
        let result = hit_test(scene, x64, y64, flags & TEST_FLAG_COLLECT_ALL != 0);
        session.hits = result.hits;
        session.path = result.path;
        session.last_status = STATUS_OK;
        STATUS_OK
    })
    .unwrap_or(STATUS_INVALID_HANDLE)
}

/// Number of hit node rows from the last successful `air_hit_test`
/// (0 for an invalid handle or no hit).
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_hit_count(handle: u32) -> u32 {
    read_session(handle, |s| s.hits.len() as u32).unwrap_or(0)
}

/// Pointer to the hit node-row indices (topmost-first), length
/// `air_hit_hit_count`; null when the count is 0 or the handle is invalid.
/// Valid until the next mutating call on the session.
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_hits_ptr(handle: u32) -> *const u32 {
    read_session(handle, |s| {
        if s.hits.is_empty() {
            std::ptr::null()
        } else {
            s.hits.as_ptr()
        }
    })
    .unwrap_or(std::ptr::null())
}

/// Number of node rows in the topmost hit's element ancestor path.
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_path_count(handle: u32) -> u32 {
    read_session(handle, |s| s.path.len() as u32).unwrap_or(0)
}

/// Pointer to the ancestor path node-row indices (root..target, element rows
/// only), length `air_hit_path_count`; null when the count is 0 or the
/// handle is invalid. Valid until the next mutating call on the session.
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_path_ptr(handle: u32) -> *const u32 {
    read_session(handle, |s| {
        if s.path.is_empty() {
            std::ptr::null()
        } else {
            s.path.as_ptr()
        }
    })
    .unwrap_or(std::ptr::null())
}

/// Typed status of the last mutating call on the session (0 = OK);
/// `STATUS_INVALID_HANDLE` for an unknown/freed handle.
#[unsafe(no_mangle)]
pub extern "C" fn air_hit_last_status(handle: u32) -> u32 {
    read_session(handle, |s| s.last_status).unwrap_or(STATUS_INVALID_HANDLE)
}

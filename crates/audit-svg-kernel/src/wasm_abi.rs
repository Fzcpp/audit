//! `air_svg_*` wasm C ABI (M199 §5, core ABI v2 Phase 6 SVG namespace).
//!
//! 9 exports, 0 imports, namespace ABI version 1, capability bit
//! `CAP_SVG 0x200`:
//!
//! - `air_svg_abi_version() -> u32` (= 1)
//! - `air_svg_session_new() -> u32` (1-based handle, 0 on failure)
//! - `air_svg_session_free(handle) -> u32` (0 ok, 1 bad handle)
//! - `air_svg_input_ensure(bytes) -> *mut u8` (per-namespace thread-local
//!   staging buffer, 64 MiB fail-closed cap; null on overflow/allocation
//!   failure)
//! - `air_svg_set_input(handle, ptr, word_count) -> u32` (atomic SVG1
//!   snapshot decode/validate; 0 ok, 100..=123 typed decode errors,
//!   200..=203 option errors; previous snapshot kept on failure)
//! - `air_svg_serialize(handle) -> u32` (run serializer; 0 ok, 4 no input)
//! - `air_svg_output_ptr(handle) -> *const u8` (null when empty/bad handle)
//! - `air_svg_output_len(handle) -> u32` (bytes; gate on len)
//! - `air_svg_last_status(handle) -> u32` (0 OK; typed last status)
//!
//! Pointer lifetime: output pointers are valid until the next mutating call
//! (`set_input`, `serialize`, `session_free`) or `memory.grow`; JS must
//! rebuild typed views after any call that may grow memory.

use std::cell::RefCell;

use crate::{
    create_session, free_session, with_session, Svg1Error, SvgSession, ABI_VERSION,
    SVG1_MAX_INPUT_BYTES, STATUS_BAD_HANDLE, STATUS_BAD_POINTER, STATUS_INVALID_ARGUMENT, STATUS_OK,
};

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Touch the thread-local session/staging holders (embedding init hook).
#[allow(dead_code)] // called by core_embed
pub(crate) fn touch_state() {
    let handle = create_session();
    if handle != 0 {
        free_session(handle);
    }
    INPUT.with(|cell| {
        let _ = cell.borrow().capacity();
    });
}

#[cfg(target_arch = "wasm32")]
fn linear_memory_len() -> usize {
    core::arch::wasm32::memory_size(0) * 65536
}

#[cfg(not(target_arch = "wasm32"))]
fn linear_memory_len() -> usize {
    usize::MAX
}

#[unsafe(no_mangle)]
pub extern "C" fn air_svg_abi_version() -> u32 {
    ABI_VERSION
}

#[unsafe(no_mangle)]
pub extern "C" fn air_svg_session_new() -> u32 {
    create_session()
}

#[unsafe(no_mangle)]
pub extern "C" fn air_svg_session_free(handle: u32) -> u32 {
    if free_session(handle) {
        STATUS_OK
    } else {
        STATUS_BAD_HANDLE
    }
}

/// Grow the per-namespace staging buffer to at least `bytes` bytes and
/// return its pointer in linear memory. Returns null above the 64 MiB cap or
/// when the allocation cannot be reserved.
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_input_ensure(bytes: u32) -> *mut u8 {
    let total = bytes as u64;
    if total > SVG1_MAX_INPUT_BYTES as u64 {
        return std::ptr::null_mut();
    }
    let want = bytes as usize;
    INPUT.with(|cell| {
        let mut staged = cell.borrow_mut();
        if staged.len() < want {
            let additional = want - staged.len();
            if staged.try_reserve(additional).is_err() {
                return std::ptr::null_mut();
            }
            staged.resize(want, 0);
        }
        staged.as_mut_ptr()
    })
}

fn fail_with(handle: u32, code: u32) -> u32 {
    with_session(handle, |s| s.set_last_status(code));
    code
}

/// Atomic SVG1 snapshot decode/validate from `word_count` little-endian u32
/// words at `ptr` in linear memory.
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_set_input(handle: u32, ptr: *const u32, word_count: u32) -> u32 {
    if with_session(handle, |_| ()).is_none() {
        return STATUS_BAD_HANDLE;
    }
    let words: Vec<u32> = if word_count == 0 {
        Vec::new()
    } else {
        if ptr.is_null() {
            return fail_with(handle, STATUS_INVALID_ARGUMENT);
        }
        // Bound the word count before allocating: `decode_svg1` rejects the
        // same limit with typed 123 `INPUT_TOO_LARGE`, and a hostile caller
        // must not be able to force an allocation sized by the raw pointer
        // argument (or make the native test path read out of bounds).
        if word_count > (SVG1_MAX_INPUT_BYTES / 4) as u32 {
            return fail_with(handle, Svg1Error::InputTooLarge(0).code());
        }
        let byte_len = match (word_count as usize).checked_mul(4) {
            Some(n) => n,
            None => return fail_with(handle, STATUS_INVALID_ARGUMENT),
        };
        let start = ptr as usize;
        let end = match start.checked_add(byte_len) {
            Some(e) => e,
            None => return fail_with(handle, STATUS_BAD_POINTER),
        };
        if end > linear_memory_len() {
            return fail_with(handle, STATUS_BAD_POINTER);
        }
        // SAFETY: `ptr` is non-null and `start..start+4*word_count` lies
        // inside the wasm linear memory; the bytes are only read and decoded
        // little-endian without alignment assumptions.
        let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, byte_len) };
        let mut out = Vec::with_capacity(word_count as usize);
        for chunk in bytes.chunks_exact(4) {
            out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        out
    };
    with_session(handle, |session| session.set_input_words(&words)).unwrap_or(STATUS_BAD_HANDLE)
}

/// Run the serializer over the stored snapshot.
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_serialize(handle: u32) -> u32 {
    with_session(handle, |session| session.serialize()).unwrap_or(STATUS_BAD_HANDLE)
}

/// Pointer to the UTF-8 markup output of the last successful serialize call
/// (null when empty or bad handle). Read `air_svg_output_len` first.
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_output_ptr(handle: u32) -> *const u8 {
    with_session(handle, |session| {
        let out = session.output();
        if out.is_empty() {
            std::ptr::null()
        } else {
            out.as_ptr()
        }
    })
    .unwrap_or(std::ptr::null())
}

/// Byte length of the output buffer (0 when empty or bad handle).
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_output_len(handle: u32) -> u32 {
    with_session(handle, |session| session.output().len() as u32).unwrap_or(0)
}

/// Typed status of the last set_input/serialize call (0 OK).
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_last_status(handle: u32) -> u32 {
    with_session(handle, |session| session.last_status()).unwrap_or(STATUS_BAD_HANDLE)
}

// ---------------------------------------------------------------------------
// M393 SVG-1 additive query ABI (Cargo feature `svg-query`, default off):
// stateless `air_svg_query_*` exports over the SVGQ request blob (`query`
// module). Off by default so the standalone `dist/` artifact keeps the frozen
// 9-function / 12-export surface; the `dist-query/` artifact is built with
// `--features svg-query` (15 function exports / 18 exports total).
// ---------------------------------------------------------------------------

#[cfg(feature = "svg-query")]
thread_local! {
    static QUERY_INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static QUERY_OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static QUERY_LAST_STATUS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

#[cfg(feature = "svg-query")]
fn set_query_status(status: u32) -> u32 {
    QUERY_LAST_STATUS.with(|cell| cell.set(status));
    if status != crate::query::QUERY_STATUS_OK {
        QUERY_OUTPUT.with(|cell| cell.borrow_mut().clear());
    }
    status
}

/// Query namespace ABI version (1).
#[cfg(feature = "svg-query")]
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_query_abi_version() -> u32 {
    crate::query::QUERY_ABI_VERSION
}

/// Grow the query request staging buffer to at least `bytes` bytes and return
/// its pointer in linear memory (null above the 64 MiB cap or on allocation
/// failure).
#[cfg(feature = "svg-query")]
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_query_input_ensure(bytes: u32) -> *mut u8 {
    let total = bytes as u64;
    if total > crate::query::QUERY_MAX_INPUT_BYTES as u64 {
        return std::ptr::null_mut();
    }
    let want = bytes as usize;
    QUERY_INPUT.with(|cell| {
        let mut staged = cell.borrow_mut();
        if staged.len() < want {
            let additional = want - staged.len();
            if staged.try_reserve(additional).is_err() {
                return std::ptr::null_mut();
            }
            staged.resize(want, 0);
        }
        staged.as_mut_ptr()
    })
}

/// Run one SVGQ request from `word_count` little-endian u32 words at `ptr`.
/// Returns `0` (OK), `309` `INPUT_TOO_LARGE`, `2`/`3` pointer errors, or a
/// typed query status `300..=310`; the op output is replaced on every call
/// (empty on any non-OK status) and readable via `air_svg_query_output_*`.
#[cfg(feature = "svg-query")]
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_query_run(ptr: *const u32, word_count: u32) -> u32 {
    // Clear any previous result and mark the call in progress BEFORE any work
    // that could trap (panic = abort on wasm), so a caller that catches a trap
    // never observes stale OK output/status from an earlier call.
    QUERY_OUTPUT.with(|cell| cell.borrow_mut().clear());
    set_query_status(crate::query::QUERY_IN_PROGRESS);
    let max_words = (crate::query::QUERY_MAX_INPUT_BYTES / 4) as u32;
    if word_count > max_words {
        return set_query_status(crate::query::QUERY_INPUT_TOO_LARGE);
    }
    let words: Vec<u32> = if word_count == 0 {
        Vec::new()
    } else {
        if ptr.is_null() {
            return set_query_status(STATUS_INVALID_ARGUMENT);
        }
        let byte_len = match (word_count as usize).checked_mul(4) {
            Some(n) => n,
            None => return set_query_status(STATUS_INVALID_ARGUMENT),
        };
        let start = ptr as usize;
        let end = match start.checked_add(byte_len) {
            Some(e) => e,
            None => return set_query_status(STATUS_BAD_POINTER),
        };
        if end > linear_memory_len() {
            return set_query_status(STATUS_BAD_POINTER);
        }
        // SAFETY: `ptr` is non-null and `start..start+4*word_count` lies
        // inside the wasm linear memory; the bytes are read little-endian
        // without alignment assumptions.
        let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, byte_len) };
        let mut out = Vec::with_capacity(word_count as usize);
        for chunk in bytes.chunks_exact(4) {
            out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        out
    };
    let resp = crate::query::run_query(&words);
    QUERY_OUTPUT.with(|cell| {
        *cell.borrow_mut() = resp.output;
    });
    set_query_status(resp.status)
}

/// Pointer to the query output of the last `air_svg_query_run` call (null
/// when empty). Read `air_svg_query_output_len` first; valid until the next
/// `air_svg_query_run` or `memory.grow`.
#[cfg(feature = "svg-query")]
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_query_output_ptr() -> *const u8 {
    QUERY_OUTPUT.with(|cell| {
        let out = cell.borrow();
        if out.is_empty() {
            std::ptr::null()
        } else {
            out.as_ptr()
        }
    })
}

/// Byte length of the query output buffer (0 when empty).
#[cfg(feature = "svg-query")]
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_query_output_len() -> u32 {
    QUERY_OUTPUT.with(|cell| cell.borrow().len() as u32)
}

/// Typed status of the last `air_svg_query_run` call (0 OK).
#[cfg(feature = "svg-query")]
#[unsafe(no_mangle)]
pub extern "C" fn air_svg_query_last_status() -> u32 {
    QUERY_LAST_STATUS.with(|cell| cell.get())
}

// Ensure the session type stays referenced for embedders.
#[allow(dead_code)]
fn _session_type(_: SvgSession) {}

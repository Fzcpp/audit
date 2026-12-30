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

// Ensure the session type stays referenced for embedders.
#[allow(dead_code)]
fn _session_type(_: SvgSession) {}

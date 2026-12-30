//! Core ABI v3 handoff registry exports (`air_arena_*`, 7 exports).
//!
//! Thin C ABI over the `audit-arena` thread-local handoff registry
//! (`audit_arena::handoff`, M230/M241). Linked into the unified core only
//! under Cargo feature `abi-v3` (M251); the standalone `audit-arena` crate is
//! an `rlib` leaf with no wasm exports of its own, so these seven functions
//! are the registry's only wasm surface.
//!
//! All exports operate on the calling thread's registry. On
//! `wasm32-unknown-unknown` the module is single-threaded, so every producer
//! and consumer namespace shares one registry; native Rust tests must publish
//! and resolve on the same thread (fresh threads start empty).
//!
//! `air_arena_segment_desc` writes the 32-byte `SegmentDesc` (`8 x LE u32`:
//! `id, kind, slot, owner_handle, owner_generation, ptr, len, align`) to a
//! caller-supplied 4-byte-aligned linear-memory scratch pointer. There is no
//! dedicated staging export: hosts obtain a 4-byte-aligned scratch pointer
//! from any namespace input staging buffer (for example
//! `air_render_input_ensure_capacity(8)`), noting that such a call resets
//! that slot's cursor.

use audit_arena::handoff::{self, SegmentError, SEGMENT_DESC_BYTES};

/// Handoff registry ABI version returned by [`air_arena_handoff_abi_version`].
pub const HANDOFF_ABI_VERSION: u32 = 1;

/// Namespace prefix shared by every C ABI export owned by this module.
pub const NAMESPACE_PREFIX: &str = "air_arena_";

/// The 7 `air_arena_*` function exports in [`EXPORT_NAMES`] order.
pub const EXPORT_NAMES: [&str; 7] = [
    "air_arena_handoff_abi_version",
    "air_arena_segment_count",
    "air_arena_segment_desc",
    "air_arena_segment_ptr",
    "air_arena_segment_validate",
    "air_arena_segment_release",
    "air_arena_segment_epoch",
];

/// Whether `[start, end)` lies inside the wasm32 linear memory. On non-wasm
/// targets the bounds cannot be observed portably; callers pass host buffers
/// there and only null/alignment checks apply.
#[cfg(target_arch = "wasm32")]
fn range_in_linear_memory(start: usize, end: usize) -> bool {
    let memory_bytes = core::arch::wasm32::memory_size(0) * 65536;
    end <= memory_bytes && start <= end
}

#[cfg(not(target_arch = "wasm32"))]
fn range_in_linear_memory(_start: usize, _end: usize) -> bool {
    true
}

fn validate_desc_out_ptr(out_ptr: *mut u32) -> Result<(), u32> {
    if out_ptr.is_null() {
        return Err(SegmentError::InvalidArgument.code());
    }
    let start = out_ptr as usize;
    let Some(end) = start.checked_add(SEGMENT_DESC_BYTES) else {
        return Err(SegmentError::InvalidArgument.code());
    };
    if !range_in_linear_memory(start, end) {
        return Err(SegmentError::InvalidArgument.code());
    }
    if start % core::mem::align_of::<u32>() != 0 {
        return Err(SegmentError::Misaligned.code());
    }
    Ok(())
}

/// Handoff registry ABI version, always `1`.
#[no_mangle]
pub extern "C" fn air_arena_handoff_abi_version() -> u32 {
    HANDOFF_ABI_VERSION
}

/// Number of live segments in the calling thread's registry.
#[no_mangle]
pub extern "C" fn air_arena_segment_count() -> u32 {
    handoff::count()
}

/// Write the 32-byte descriptor of live segment `id` to `out_ptr`
/// (`8 x LE u32`).
///
/// Returns `0` on success, `9` (`INVALID_ARGUMENT`) for a null or
/// out-of-memory `out_ptr`, `4` (`MISALIGNED`) when `out_ptr` is not
/// 4-byte aligned, or the segment error code (`1` invalid/released id,
/// `5`/`6` stale generation/epoch). On any error `out_ptr` is not written.
#[no_mangle]
pub extern "C" fn air_arena_segment_desc(id: u32, out_ptr: *mut u32) -> u32 {
    if let Err(code) = validate_desc_out_ptr(out_ptr) {
        return code;
    }
    let desc = match handoff::desc(id) {
        Ok(desc) => desc,
        Err(err) => return err.code(),
    };
    let bytes = desc.to_le_bytes();
    // SAFETY: `out_ptr` is non-null, 4-byte aligned, and `[out_ptr,
    // out_ptr + 32)` lies inside the wasm32 linear memory (or is a valid host
    // buffer on native targets); the descriptor is exactly 32 bytes and the
    // destination is disjoint from the registry.
    unsafe {
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr as *mut u8, SEGMENT_DESC_BYTES);
    }
    SegmentError::Ok.code()
}

/// Raw pointer of live segment `id` (`null` for zero-length, invalid, stale
/// or released segments).
#[no_mangle]
pub extern "C" fn air_arena_segment_ptr(id: u32) -> *const u8 {
    match handoff::ptr(id) {
        Ok(ptr) => ptr,
        Err(_) => core::ptr::null(),
    }
}

/// Validate live segment `id` against `(kind, expected_len, align)` without
/// borrowing its bytes; returns `0` or a [`SegmentError`] code.
#[no_mangle]
pub extern "C" fn air_arena_segment_validate(
    id: u32,
    kind: u32,
    expected_len: u32,
    align: u32,
) -> u32 {
    match handoff::validate(id, kind, expected_len, align) {
        Ok(()) => SegmentError::Ok.code(),
        Err(err) => err.code(),
    }
}

/// Release live segment `id` (single-use); returns `0` or a [`SegmentError`]
/// code (`1` invalid/released id, `5`/`6` stale generation/epoch).
#[no_mangle]
pub extern "C" fn air_arena_segment_release(id: u32) -> u32 {
    match handoff::release(id) {
        Ok(()) => SegmentError::Ok.code(),
        Err(err) => err.code(),
    }
}

/// Current registry epoch of the calling thread (`0` on a fresh thread).
#[no_mangle]
pub extern "C" fn air_arena_segment_epoch() -> u32 {
    handoff::epoch()
}

/// Retain all 7 `air_arena_*` C ABI exports through LTO and wasm section GC.
pub fn force_link() -> usize {
    let symbols: [usize; 7] = [
        air_arena_handoff_abi_version as *const () as usize,
        air_arena_segment_count as *const () as usize,
        air_arena_segment_desc as *const () as usize,
        air_arena_segment_ptr as *const () as usize,
        air_arena_segment_validate as *const () as usize,
        air_arena_segment_release as *const () as usize,
        air_arena_segment_epoch as *const () as usize,
    ];
    let _ = core::hint::black_box(symbols);
    symbols.iter().filter(|&&address| address != 0).count()
}

/// Initialize the handoff registry namespace and retain its exports.
pub fn init() {
    force_link();
}

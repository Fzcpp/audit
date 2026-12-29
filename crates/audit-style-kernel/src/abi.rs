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
//!       10 bad handle, 11 out-of-bounds, 12 misaligned; M212 zero-copy input:
//!       the blob is borrowed directly from the shared `audit-arena` Style
//!       slot window and decoded in place, never copied into an owned `Vec`.
//!       For len > 0, `[ptr, ptr + len)` must lie inside the live Style slot
//!       window (fail-closed status 11: null pointer, out-of-slot pointers
//!       such as another namespace slot or unrelated linear-memory addresses,
//!       stale pointers from before an arena relocation, spans crossing the
//!       slot end and oversized lengths); `ptr` inside the window must be
//!       4-byte aligned (`audit_arena::ArenaError::Misaligned` -> status 12).
//!       Bad handle is reported before pointer validation; len == 0 is
//!       accepted at any pointer, never dereferenced, and decoded as an empty
//!       (truncated) APR1 blob)
//!   air_style_set_tree(handle, ptr, len) -> u32 (0 ok, 100 + tree_err with
//!       tree errors 1..8 = 101..108, 10 bad handle, 11/12 as above)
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

use audit_arena::{ArenaError, ArenaSlot};

use crate::side_tables::SIDE_TABLE_COUNT;
use crate::{
    KernelSession, ABI_VERSION, STATUS_BAD_HANDLE, STATUS_INPUT_MISALIGNED, STATUS_OK,
    STATUS_OUT_OF_BOUNDS, TREE_ERROR_BASE,
};

thread_local! {
    static SESSIONS: RefCell<Vec<Option<KernelSession>>> = const { RefCell::new(Vec::new()) };
}

/// Byte alignment required for Style-slot input blobs (`APR1` rules and
/// `AST1` tree snapshots). The shared `audit-arena` Style slot base is
/// 64-byte aligned and the blobs carry little-endian `u32`/`f64` words, so the
/// raw ABI requires 4-byte alignment for `ptr`; an in-window pointer that is
/// not aligned is rejected with [`STATUS_INPUT_MISALIGNED`].
pub const STYLE_INPUT_ALIGN: usize = 4;

/// Typed rejection reason for a Style-slot input blob pointer.
///
/// Mirrors the shared `audit-arena` validation vocabulary
/// ([`audit_arena::ArenaError`], the same errors `CoreArena::validate_pointer`
/// returns for `ArenaSlot::Style`) so callers can distinguish misalignment
/// from window/bounds violations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StyleInputError {
    /// Underlying `audit-arena` validation error:
    /// - [`ArenaError::Bounds`]: null pointer, pointer outside the live Style
    ///   slot window (including pointers into another namespace slot or
    ///   unrelated linear-memory addresses), a stale pointer from before an
    ///   arena relocation, or a span that is truncated/oversized past the slot
    ///   capacity;
    /// - [`ArenaError::Misaligned`]: in-window pointer not aligned to the
    ///   requested alignment ([`STYLE_INPUT_ALIGN`]);
    /// - [`ArenaError::InvalidAlignment`]: illegal alignment argument.
    Arena(ArenaError),
}

impl StyleInputError {
    /// Underlying typed `audit-arena` error.
    pub const fn arena_error(self) -> ArenaError {
        let StyleInputError::Arena(err) = self;
        err
    }

    /// ABI status code carried across the raw exports: `12`
    /// ([`STATUS_INPUT_MISALIGNED`]) for misalignment/illegal alignment,
    /// `11` ([`STATUS_OUT_OF_BOUNDS`]) for window/bounds rejections.
    pub const fn status(self) -> u32 {
        match self.arena_error() {
            ArenaError::Misaligned | ArenaError::InvalidAlignment => STATUS_INPUT_MISALIGNED,
            _ => STATUS_OUT_OF_BOUNDS,
        }
    }
}

impl std::fmt::Display for StyleInputError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "style input rejected by audit-arena: {}",
            self.arena_error().as_str()
        )
    }
}

impl std::error::Error for StyleInputError {}

/// `(base, capacity)` window of the shared `audit-arena` singleton Style slot.
fn style_slot_window() -> (usize, usize) {
    (
        audit_arena::ptr(ArenaSlot::Style) as usize,
        audit_arena::capacity(ArenaSlot::Style),
    )
}

/// Fail-closed validation of a style input span `[ptr, ptr + len)` against the
/// shared `audit-arena` Style slot window (mirrors
/// `audit_arena::CoreArena::validate_pointer` for `ArenaSlot::Style`).
///
/// Order: alignment argument legality, then slot-window membership/bounds,
/// then pointer alignment. Membership is checked before alignment so pointers
/// outside the Style slot (including null, beyond wasm linear memory,
/// truncated spans, pointers into another namespace slot and stale pointers
/// from before an arena relocation) always report [`ArenaError::Bounds`]
/// (status 11, preserving the pre-M212 out-of-bounds contract), while an
/// in-window pointer that is not aligned reports [`ArenaError::Misaligned`]
/// (status 12). Zero-length inputs never reach this check through the raw
/// entry points (`len == 0` is accepted at any pointer without dereferencing).
pub fn validate_style_input_span(
    ptr: *const u8,
    len: usize,
    align: usize,
) -> Result<(), StyleInputError> {
    if align == 0 || !align.is_power_of_two() || align > audit_arena::ARENA_MAX_ALIGN {
        return Err(StyleInputError::Arena(ArenaError::InvalidAlignment));
    }
    if ptr.is_null() {
        return Err(StyleInputError::Arena(ArenaError::Bounds));
    }
    let address = ptr as usize;
    let (base, capacity) = style_slot_window();
    let bounds = || StyleInputError::Arena(ArenaError::Bounds);
    let offset = address.checked_sub(base).ok_or_else(bounds)?;
    let end = offset.checked_add(len).ok_or_else(bounds)?;
    if end > capacity {
        return Err(bounds());
    }
    if align > 1 && address % align != 0 {
        return Err(StyleInputError::Arena(ArenaError::Misaligned));
    }
    Ok(())
}

/// Borrow a `(ptr, len)` byte blob directly from the shared `audit-arena`
/// Style slot slice (zero-copy: no owned `Vec<u8>` is allocated before
/// decoding).
///
/// `len == 0` never touches `ptr` (any pointer value, including null or
/// out-of-window addresses, is accepted) and returns an empty slice, matching
/// the pre-M212 contract where empty APR1/AST1 blobs fail with their typed
/// decode errors (1 / 103).
fn borrow_style_input<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8], StyleInputError> {
    if len == 0 {
        return Ok(&[]);
    }
    validate_style_input_span(ptr, len, STYLE_INPUT_ALIGN)?;
    // SAFETY: validation proved `ptr` is non-null and `[ptr, ptr + len)` lies
    // inside the live Style slot window (aligned to STYLE_INPUT_ALIGN). The
    // returned slice is consumed synchronously by the decoder inside the
    // calling entry point before any other call can mutate or relocate the
    // arena singleton.
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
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

/// Decode and install APR1 rules from a blob borrowed out of the shared
/// `audit-arena` Style slot window (M212 zero-copy raw-pointer entry; the
/// pointer/usize analogue of [`air_style_register_rules`] used by Rust
/// callers and tests).
///
/// The blob is decoded in place from the slot slice without copying it into
/// an owned `Vec<u8>`. Fail-closed validation of `[ptr, ptr + len)` uses the
/// typed [`audit_arena::ArenaError`] vocabulary ([`StyleInputError`]); bad
/// handle is reported before pointer validation and `len == 0` never touches
/// `ptr`. Atomic: on any pointer or decode failure the previous rules, tree
/// and output stay untouched.
pub fn register_rules_arena(handle: u32, ptr: *const u8, len: usize) -> u32 {
    if !has_session(handle) {
        return STATUS_BAD_HANDLE;
    }
    let bytes: &[u8] = match borrow_style_input(ptr, len) {
        Ok(bytes) => bytes,
        Err(err) => return err.status(),
    };
    register_rules_bytes(handle, bytes)
}

/// Decode and install an AST1 tree snapshot from a blob borrowed out of the
/// shared `audit-arena` Style slot window (M212 zero-copy raw-pointer entry;
/// the pointer/usize analogue of [`air_style_set_tree`]).
///
/// Same validation, handle precedence, `len == 0` and atomicity semantics as
/// [`register_rules_arena`].
pub fn set_tree_arena(handle: u32, ptr: *const u8, len: usize) -> u32 {
    if !has_session(handle) {
        return STATUS_BAD_HANDLE;
    }
    let bytes: &[u8] = match borrow_style_input(ptr, len) {
        Ok(bytes) => bytes,
        Err(err) => return err.status(),
    };
    set_tree_bytes(handle, bytes)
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
    register_rules_arena(handle, ptr as usize as *const u8, len as usize)
}

#[no_mangle]
pub extern "C" fn air_style_set_tree(handle: u32, ptr: u32, len: u32) -> u32 {
    set_tree_arena(handle, ptr as usize as *const u8, len as usize)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn in_fresh_thread(f: impl FnOnce() + Send + 'static) {
        std::thread::spawn(f)
            .join()
            .expect("style arena unit test thread panicked");
    }

    fn stage_bytes(bytes: &[u8]) -> (*mut u8, usize) {
        let base =
            audit_arena::stage_ensure(ArenaSlot::Style, bytes.len()).expect("stage Style slot");
        if !bytes.is_empty() {
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), base, bytes.len()) };
        }
        (base, audit_arena::capacity(ArenaSlot::Style))
    }

    #[test]
    fn borrow_aliases_the_style_slot_slice_without_copying() {
        in_fresh_thread(|| {
            let bytes: Vec<u8> = (0u8..64).collect();
            let (base, capacity) = stage_bytes(&bytes);
            assert_eq!(capacity, 64);

            let borrowed = borrow_style_input(base as *const u8, bytes.len()).expect("borrow");
            assert_eq!(
                borrowed.as_ptr() as usize,
                base as usize,
                "borrowed slice must alias the Style slot, not an owned copy"
            );
            assert_eq!(borrowed, bytes.as_slice());

            // Mutating the slot is observed by the next borrow (no copy).
            unsafe { *base.add(7) = 0xEE };
            let borrowed_again =
                borrow_style_input(base as *const u8, bytes.len()).expect("borrow");
            assert_eq!(borrowed_again[7], 0xEE);

            // len == 0 accepts any pointer without touching it.
            let empty = borrow_style_input(std::ptr::null(), 0).expect("zero-length");
            assert!(empty.is_empty());
            let empty = borrow_style_input(0xffff_ffffusize as *const u8, 0).expect("zero-length");
            assert!(empty.is_empty());
            let empty = borrow_style_input(unsafe { base.add(1) }, 0).expect("zero-length");
            assert!(empty.is_empty());
        });
    }

    #[test]
    fn validate_span_returns_typed_audit_arena_errors() {
        in_fresh_thread(|| {
            let bytes = vec![0u8; 64];
            let (base, capacity) = stage_bytes(&bytes);
            assert_eq!(capacity, 64);
            let p = base as *const u8;

            assert_eq!(validate_style_input_span(p, 64, 4), Ok(()));
            assert_eq!(validate_style_input_span(p, 0, 4), Ok(()));

            // Window membership is checked before alignment: out-of-window
            // spans report Bounds even when the pointer is also misaligned.
            assert_eq!(
                validate_style_input_span(std::ptr::null(), 8, 4),
                Err(StyleInputError::Arena(ArenaError::Bounds))
            );
            assert_eq!(
                validate_style_input_span(p, 65, 4),
                Err(StyleInputError::Arena(ArenaError::Bounds))
            );
            assert_eq!(
                validate_style_input_span(unsafe { p.add(1) }, 64, 4),
                Err(StyleInputError::Arena(ArenaError::Bounds))
            );
            assert_eq!(
                validate_style_input_span(p, usize::MAX, 4),
                Err(StyleInputError::Arena(ArenaError::Bounds))
            );
            // In-window misaligned pointers report Misaligned.
            for offset in [1usize, 2, 3] {
                assert_eq!(
                    validate_style_input_span(unsafe { p.add(offset) }, 4, 4),
                    Err(StyleInputError::Arena(ArenaError::Misaligned))
                );
            }
            // 4-byte aligned in-window offsets are accepted.
            assert_eq!(
                validate_style_input_span(unsafe { p.add(4) }, 60, 4),
                Ok(())
            );
            // Illegal alignment arguments fail closed.
            for align in [0usize, 3, 128] {
                assert_eq!(
                    validate_style_input_span(p, 4, align),
                    Err(StyleInputError::Arena(ArenaError::InvalidAlignment))
                );
            }

            // Typed status mapping and Display.
            assert_eq!(
                StyleInputError::Arena(ArenaError::Bounds).status(),
                STATUS_OUT_OF_BOUNDS
            );
            assert_eq!(
                StyleInputError::Arena(ArenaError::Misaligned).status(),
                STATUS_INPUT_MISALIGNED
            );
            assert_eq!(
                StyleInputError::Arena(ArenaError::InvalidAlignment).status(),
                STATUS_INPUT_MISALIGNED
            );
            assert!(StyleInputError::Arena(ArenaError::Bounds)
                .to_string()
                .contains("BOUNDS"));
        });
    }

    #[test]
    fn raw_u32_exports_reject_null_and_low_pointers_without_dereferencing() {
        in_fresh_thread(|| {
            let h = air_style_session_new();
            assert_ne!(h, 0);
            // len == 0 at any pointer still decodes as an empty blob.
            assert_eq!(air_style_register_rules(h, 0, 0), 1);
            assert_eq!(air_style_register_rules(h, u32::MAX, 0), 1);
            assert_eq!(air_style_set_tree(h, 0, 0), 103);
            assert_eq!(air_style_set_tree(h, u32::MAX, 0), 103);
            // Non-empty null/low pointers are outside the Style slot window
            // (native pointers never fit in u32, so nothing is dereferenced).
            assert_eq!(air_style_register_rules(h, 0, 8), STATUS_OUT_OF_BOUNDS);
            assert_eq!(air_style_set_tree(h, 4, 8), STATUS_OUT_OF_BOUNDS);
            // Bad handle is reported before pointer validation.
            assert_eq!(air_style_register_rules(0, 0, 8), STATUS_BAD_HANDLE);
            assert_eq!(air_style_set_tree(0, u32::MAX, 8), STATUS_BAD_HANDLE);
            air_style_session_free(h);
        });
    }
}

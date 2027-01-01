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
//!       tree errors 1..8 = 101..108, 10 bad handle, 11/12 as above; M248
//!       adds the AST1 header flag bit3 media-context + global pseudo-state
//!       block: unknown flag bits / invalid media enum words / unknown
//!       global pseudo-state bits -> 107 (TREE_ERR_BAD_FLAG), non-finite or
//!       negative aspect ratio -> 104 (TREE_ERR_LIMIT), truncated block ->
//!       103 (TREE_ERR_TRUNCATED))
//!   air_style_resolve(handle) -> u32 (0 ok, 10 bad handle, 20 rules not set,
//!       21 tree not set)
//!   air_style_node_count(handle) -> u32
//!   air_style_styles_ptr(handle) -> u32 (node_count * 128 u32 words)
//!   air_style_errors_ptr(handle) -> u32 (node_count u32 row error codes)
//!   air_style_recomputed_count(handle) -> u32 (elements successfully emitted)
//!   air_style_side_bytes_ptr(handle) -> u32 (non-canonical UST1 v1 binary
//!       side-table stream, including the merged string pool; legacy SST1 v2
//!       dumps remain decodable by the JS bridge for migration. Backed by
//!       4-byte-aligned `u32` words; bytes length = words * 4)
//!   air_style_side_bytes_len(handle) -> u32
//!   air_style_side_row_count(handle, kind: u32) -> u32 (kind 0..11)
//!
//! `content-info` feature (default off, M252) adds the content/counter
//! output exports without touching the default 15/18 or abi-v3 17/20
//! surfaces:
//!   air_style_content_count(handle) -> u32 (content row count, aligned with
//!       `air_style_node_count`; 0 before resolve / bad handle)
//!   air_style_content_ptr(handle) -> u32 (pointer to the `SCT1` v1 content
//!       table: header + UTF-8 string pool + 16-byte per-node rows carrying
//!       ContentInfo kind / raw / text / unsupported codes; 0 before resolve
//!       or bad handle; valid until the next mutating call)
//!   air_style_content_len(handle) -> u32 (byte length of the `SCT1` table;
//!       0 before resolve or bad handle)
//!
//! `abi-v3` feature (default off, M245) adds the handoff producer exports:
//!   air_style_publish_segments(handle) -> u32 (0 ok; 10 bad handle; 22 output
//!       not resolved; 31 + SegmentError code (31..=41) fail-closed). Publishes
//!       the session-owned outputs into the `audit-arena` handoff registry as
//!       STYLE_ROWS (kind 1, `records` slice, len node_count * 512, align 4)
//!       and STYLE_UST1 (kind 2, side stream, len % 4 == 0, align 4), owned by
//!       `(slot=Style, owner_ns=OWNER_NS_STYLE, owner_handle=handle,
//!       owner_generation=output_generation)`. Empty buffers are published
//!       with a null pointer and length 0. Publishing again at the same
//!       generation replaces the prior segment of the same kind; a new
//!       `resolve` bumps `output_generation` and stales all prior segments.
//!       Handoff has no atomic multi-kind batch on this base, so if the
//!       second publish fails the owner's live segments (including the
//!       already-published rows segment) are invalidated before returning the
//!       error (fail-closed).
//!   air_style_segment_id(handle, kind) -> u32 (current live segment id for
//!       kind 1 STYLE_ROWS / 2 STYLE_UST1; 0 when none, invalid handle,
//!       unknown kind, or the stored segment is stale/released)
//!
//! `selector-parse` feature (default off, M392) adds the VNODE-1a selector
//! parser exports (stateless, thread-local last-program/last-error slot; the
//! input selector text is borrowed from the shared `audit-arena` Style slot
//! window exactly like `air_style_register_rules`, `len == 0` accepted at any
//! pointer, status 11 out-of-bounds / 12 misaligned on bad spans):
//!   air_style_selector_abi_version() -> u32 (1)
//!   air_style_selector_parse(ptr, len, dialect) -> u32 (0 ok; 1..=9 parse
//!       error categories — see `crate::selector_parse::ERR_*`; 9 also for
//!       invalid UTF-8 / unknown dialect; 11/12 pointer validation). On
//!       success the CSP1 program replaces the thread-local program buffer
//!       and the error slot is cleared; on failure the program buffer is
//!       cleared fail-closed and the error slot stores code / position /
//!       message.
//!   air_style_selector_program_ptr() -> u32 (CSP1 program bytes; 0 when no
//!       successful parse is stored; valid until the next selector parse)
//!   air_style_selector_program_len() -> u32
//!   air_style_selector_error_code() -> u32 (0 after a successful parse)
//!   air_style_selector_error_position() -> u32 (UTF-16 code-unit offset;
//!       0xffffffff when the JS error carries no position)
//!   air_style_selector_error_message_ptr() -> u32 (UTF-16LE message text; 0
//!       when the message is empty)
//!   air_style_selector_error_message_len() -> u32 (byte length; units * 2)
//!
//! Invalidation hooks (`abi-v3`): `register_rules`, `set_tree`, `resolve`
//! and `session_free` invalidate the owner's live style segments at entry
//! (`audit_arena::handoff::invalidate_owner(ArenaSlot::Style, handle)`) and
//! clear the stored ids, including when the mutation later fails, so stale
//! segments can never be consumed.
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

#[cfg(feature = "abi-v3")]
use audit_arena::handoff::{
    self, SegmentError, KIND_STYLE_ROWS, KIND_STYLE_UST1, OWNER_NS_STYLE,
};

use crate::side_tables::SIDE_TABLE_COUNT;
use crate::{
    KernelSession, ABI_VERSION, STATUS_BAD_HANDLE, STATUS_INPUT_MISALIGNED, STATUS_OK,
    STATUS_OUT_OF_BOUNDS, TREE_ERROR_BASE,
};

/// Byte alignment declared for style handoff segments (`STYLE_ROWS` and
/// `STYLE_UST1`); both backing vectors are `Vec<u32>` (4-byte aligned).
#[cfg(feature = "abi-v3")]
pub const STYLE_SEGMENT_ALIGN: u32 = 4;

/// Maximum `STYLE_ROWS` row count (matches the layout kernel's
/// `V2_ABI_MAX_STYLES` consumer cap; 131072 * 512 B = 64 MiB).
#[cfg(feature = "abi-v3")]
pub const STYLE_SEGMENT_MAX_ROWS: usize = 131_072;

/// `KernelSession::segment_ids` slots, indexed by kind minus one.
#[cfg(feature = "abi-v3")]
const SEGMENT_SLOT_ROWS: usize = 0;
#[cfg(feature = "abi-v3")]
const SEGMENT_SLOT_UST1: usize = 1;

/// Map a handoff [`SegmentError`] to the style ABI status `31 + code`
/// (`31..=41`).
#[cfg(feature = "abi-v3")]
pub fn handoff_status(err: SegmentError) -> u32 {
    crate::STATUS_HANDOFF_ERROR_BASE + err.code()
}

/// Byte length of a `STYLE_ROWS` segment (`node_count * 512`), fail-closed
/// with [`SegmentError::InvalidArgument`] above [`STYLE_SEGMENT_MAX_ROWS`]
/// or when the length does not fit `u32`.
#[cfg(feature = "abi-v3")]
pub fn style_rows_len(node_count: usize) -> Result<u32, SegmentError> {
    if node_count > STYLE_SEGMENT_MAX_ROWS {
        return Err(SegmentError::InvalidArgument);
    }
    node_count
        .checked_mul(512)
        .and_then(|len| u32::try_from(len).ok())
        .ok_or(SegmentError::InvalidArgument)
}

/// Byte length of a `STYLE_UST1` segment (`words * 4`), fail-closed with
/// [`SegmentError::InvalidArgument`] when it does not fit `u32`.
#[cfg(feature = "abi-v3")]
pub fn side_words_len(words: usize) -> Result<u32, SegmentError> {
    words
        .checked_mul(4)
        .and_then(|len| u32::try_from(len).ok())
        .ok_or(SegmentError::InvalidArgument)
}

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
pub(crate) fn borrow_style_input<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8], StyleInputError> {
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

/// Invalidate every live handoff segment of the style owner `handle` and
/// drop the session's cached segment ids (fail-closed at entry of every
/// mutating handle entry point; M245 `abi-v3`).
#[cfg(feature = "abi-v3")]
fn invalidate_session_segments(handle: u32, session: &mut KernelSession) {
    let _ = handoff::invalidate_owner(ArenaSlot::Style, handle);
    session.segment_ids = [0, 0];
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
                #[cfg(feature = "abi-v3")]
                if let Some(session) = slot.as_mut() {
                    invalidate_session_segments(handle, session);
                }
                *slot = None;
                true
            }
            _ => false,
        }
    })
}

pub(crate) fn register_rules_bytes(handle: u32, bytes: &[u8]) -> u32 {
    match with_session(handle, |session| {
        #[cfg(feature = "abi-v3")]
        invalidate_session_segments(handle, session);
        match session.register_rules(bytes) {
            Ok(()) => STATUS_OK,
            Err(err) => err.code(),
        }
    }) {
        Some(status) => status,
        None => STATUS_BAD_HANDLE,
    }
}

pub(crate) fn set_tree_bytes(handle: u32, bytes: &[u8]) -> u32 {
    match with_session(handle, |session| {
        #[cfg(feature = "abi-v3")]
        invalidate_session_segments(handle, session);
        session.pending_dirty = None;
        match session.set_tree(bytes) {
            Ok(()) => STATUS_OK,
            Err(code) => TREE_ERROR_BASE + code,
        }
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
    #[cfg(feature = "selector-parse")]
    crate::selector_parse::abi_state::touch_state();
    #[cfg(feature = "selector-query")]
    crate::selector_query::abi_state::touch_state();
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
    set_tree_arena_or_packed(handle, ptr as usize as *const u8, len)
}

/// Shared implementation of [`air_style_set_tree`]: plain `len` uploads the
/// AST1 blob at `ptr`; `len` with bit31 set carries the packed
/// `[u32 ast1Len][AST1][u32 dirtyCount][dirty indices]` dirty hint frame.
pub fn set_tree_arena_or_packed(handle: u32, ptr: *const u8, len: u32) -> u32 {
    if (len & 0x8000_0000) == 0 {
        return set_tree_arena(handle, ptr, len as usize);
    }
    if !has_session(handle) {
        return STATUS_BAD_HANDLE;
    }
    let _ = with_session(handle, |s| {
        s.pending_dirty = None;
    });
    let total = (len & 0x7fff_ffff) as usize;
    let bytes: &[u8] = match borrow_style_input(ptr, total) {
        Ok(bytes) => bytes,
        Err(err) => return err.status(),
    };
    if total < 8 {
        return status_set_tree_packed_clear(handle, STATUS_OUT_OF_BOUNDS);
    }
    let ast1_len = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let count_offset = match ast1_len.checked_add(4) {
        Some(v) => v,
        None => return status_set_tree_packed_clear(handle, STATUS_OUT_OF_BOUNDS),
    };
    let tail_end = match count_offset.checked_add(4) {
        Some(v) if v <= total => v,
        _ => return status_set_tree_packed_clear(handle, STATUS_OUT_OF_BOUNDS),
    };
    let dirty_count = u32::from_le_bytes([
        bytes[count_offset],
        bytes[count_offset + 1],
        bytes[count_offset + 2],
        bytes[count_offset + 3],
    ]) as usize;
    let packed_end = match dirty_count
        .checked_mul(4)
        .and_then(|v| v.checked_add(tail_end))
    {
        Some(v) if v == total => v,
        _ => return status_set_tree_packed_clear(handle, STATUS_OUT_OF_BOUNDS),
    };
    let _ = packed_end;
    let mut dirty: Vec<u32> = Vec::with_capacity(dirty_count);
    for i in 0..dirty_count {
        let off = tail_end + i * 4;
        dirty.push(u32::from_le_bytes([
            bytes[off],
            bytes[off + 1],
            bytes[off + 2],
            bytes[off + 3],
        ]));
    }
    let ast1: &[u8] = &bytes[4..4 + ast1_len];
    let status = set_tree_bytes(handle, ast1);
    if status != STATUS_OK {
        return status;
    }
    let node_count = with_session_ref(handle, |s| {
        s.tree.as_ref().map(|t| t.nodes.len() as u32).unwrap_or(0)
    })
    .unwrap_or(0);
    for &idx in &dirty {
        if idx >= node_count {
            return status_set_tree_packed_clear(handle, STATUS_OK);
        }
    }
    with_session(handle, |s| {
        s.pending_dirty = Some(dirty);
        STATUS_OK
    })
    .unwrap_or(STATUS_BAD_HANDLE)
}

/// Clear any pending dirty hint on a session after a malformed packed
/// `air_style_set_tree` frame and return `status` (fail-closed: the next
/// `air_style_resolve` runs the full path).
fn status_set_tree_packed_clear(handle: u32, status: u32) -> u32 {
    let _ = with_session(handle, |s| {
        s.pending_dirty = None;
    });
    status
}

#[no_mangle]
pub extern "C" fn air_style_resolve(handle: u32) -> u32 {
    match with_session(handle, |session| {
        #[cfg(feature = "abi-v3")]
        invalidate_session_segments(handle, session);
        let hint = session.pending_dirty.take();
        session.resolve_with_hint(hint)
    }) {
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
    with_session_ref(handle, |session| (session.side_bytes.len() * 4) as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_side_row_count(handle: u32, kind: u32) -> u32 {
    with_session_ref(handle, |session| match session.side_tables() {
        Some(tables) if (kind as usize) < SIDE_TABLE_COUNT => tables.row_counts()[kind as usize] as u32,
        _ => 0,
    })
    .unwrap_or(0)
}

/// Number of `SCT1` content rows (`content-info` feature, M252): equals the
/// node count after a successful `resolve`, `0` before resolve or for a bad
/// handle.
#[cfg(feature = "content-info")]
#[no_mangle]
pub extern "C" fn air_style_content_count(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        session
            .output
            .as_ref()
            .map(|o| o.content_rows.len() as u32)
            .unwrap_or(0)
    })
    .unwrap_or(0)
}

/// Pointer to the session-owned `SCT1` v1 content table (`content-info`
/// feature, M252); `0` before resolve or for a bad handle. Valid until the
/// next mutating call (`register_rules`, `set_tree`, `resolve`,
/// `session_free`).
#[cfg(feature = "content-info")]
#[no_mangle]
pub extern "C" fn air_style_content_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.content_bytes.is_empty() {
            0
        } else {
            session.content_bytes.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

/// Byte length of the `SCT1` v1 content table (`content-info` feature,
/// M252); `0` before resolve or for a bad handle.
#[cfg(feature = "content-info")]
#[no_mangle]
pub extern "C" fn air_style_content_len(handle: u32) -> u32 {
    with_session_ref(handle, |session| session.content_bytes.len() as u32).unwrap_or(0)
}

// Memory safety for SCX1 / SCR1 exports (`computed-extras` feature, M591):
// - NEVER call `Vec::from_raw_parts` on caller pointers (these exports take
//   only a `u32` session handle, never an input pointer).
// - Returned pointers point directly into the target session's owned
//   `extras_bytes` / `custom_props_bytes` `Vec<u8>` allocations (aligned to
//   `align_of::<u8>()`, read by JS via `DataView` or copied `Uint8Array`), and
//   stay valid until the next `register_rules` / `set_tree` / `resolve` /
//   `session_free` on that session. Buffers are never shared across sessions.
// - Before `resolve` or for a bad/freed handle: `count = 0`, `ptr = 0`, `len = 0`.
// - After a successful `resolve`: SCX1 `count == air_style_node_count(handle)`
//   and `len == 24 + align4(poolBytes) + count * 192`; SCR1 `len` is the exact
//   `20 + E * 20 + poolByteLen` byte length (`20` with `count == 0` when no
//   custom properties exist, `ptr != 0`).

/// SCX1 row count (`computed-extras` feature): equals `air_style_node_count(handle)`
/// after a successful `resolve`, `0` before `resolve` or for a bad handle.
#[cfg(feature = "computed-extras")]
#[no_mangle]
pub extern "C" fn air_style_extras_count(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        session
            .output
            .as_ref()
            .map(|o| o.records.len() as u32)
            .unwrap_or(0)
    })
    .unwrap_or(0)
}

#[cfg(feature = "computed-extras")]
#[no_mangle]
pub extern "C" fn air_style_extras_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.output.is_none() || session.extras_bytes.is_empty() {
            0
        } else {
            session.extras_bytes.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

#[cfg(feature = "computed-extras")]
#[no_mangle]
pub extern "C" fn air_style_extras_len(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.output.is_none() {
            0
        } else {
            session.extras_bytes.len() as u32
        }
    })
    .unwrap_or(0)
}

#[cfg(feature = "computed-extras")]
#[no_mangle]
pub extern "C" fn air_style_extras_stride_u32() -> u32 {
    crate::computed_extras::SCX1_STRIDE_U32 as u32
}

/// SCR1 entry count `E` across all nodes (`computed-extras` feature). After a
/// successful `resolve` this equals the header `entryCount` at `ptr` (which is
/// `0` with a valid 20-byte header `len = 20` when no custom props exist).
#[cfg(feature = "computed-extras")]
#[no_mangle]
pub extern "C" fn air_style_custom_props_count(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.output.is_some() {
            session.custom_props_count
        } else {
            0
        }
    })
    .unwrap_or(0)
}

#[cfg(feature = "computed-extras")]
#[no_mangle]
pub extern "C" fn air_style_custom_props_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.output.is_none() || session.custom_props_bytes.is_empty() {
            0
        } else {
            session.custom_props_bytes.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

#[cfg(feature = "computed-extras")]
#[no_mangle]
pub extern "C" fn air_style_custom_props_len(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.output.is_none() {
            0
        } else {
            session.custom_props_bytes.len() as u32
        }
    })
    .unwrap_or(0)
}

#[cfg(feature = "computed-extras")]
#[no_mangle]
pub extern "C" fn air_style_custom_props_stride_u32() -> u32 {
    crate::computed_extras::SCR1_STRIDE_U32 as u32
}

/// Publish the session's style outputs as `STYLE_ROWS` (kind 1) and
/// `STYLE_UST1` (kind 2) handoff segments owned by `(Style, handle,
/// output_generation)` (`abi-v3`, M245).
///
/// Status: `0` ok; `10` bad handle; `22` output not resolved; `31 + code`
/// (`31..=41`) for a handoff [`SegmentError`]. Empty buffers publish a null
/// pointer with length 0. If the second publish fails, every live segment of
/// this owner is invalidated and the stored ids are cleared (fail-closed: the
/// partially published rows segment is stale).
#[cfg(feature = "abi-v3")]
fn publish_session_segments(handle: u32, session: &mut KernelSession) -> u32 {
    let out = match session.output.as_ref() {
        Some(out) => out,
        None => return crate::STATUS_OUTPUT_NOT_RESOLVED,
    };
    let rows_count = out.records.len();
    let rows_len = match style_rows_len(rows_count) {
        Ok(len) => len,
        Err(err) => return handoff_status(err),
    };
    let rows_ptr = if rows_count == 0 {
        std::ptr::null()
    } else {
        out.records.as_ptr() as *const u8
    };
    let side_len = match side_words_len(session.side_bytes.len()) {
        Ok(len) => len,
        Err(err) => return handoff_status(err),
    };
    let side_ptr = if session.side_bytes.is_empty() {
        std::ptr::null()
    } else {
        session.side_bytes.as_ptr() as *const u8
    };
    let generation = session.output_generation;
    let rows_id = match handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        handle,
        generation,
        KIND_STYLE_ROWS,
        rows_ptr,
        rows_len,
        STYLE_SEGMENT_ALIGN,
    ) {
        Ok(id) => id,
        Err(err) => return handoff_status(err),
    };
    let ust1_id = match handoff::publish(
        ArenaSlot::Style,
        OWNER_NS_STYLE,
        handle,
        generation,
        KIND_STYLE_UST1,
        side_ptr,
        side_len,
        STYLE_SEGMENT_ALIGN,
    ) {
        Ok(id) => id,
        Err(err) => {
            // `audit_arena::handoff` has no atomic multi-kind publish on this
            // base (M241 adds `publish_batch`; not depended on here). Fail
            // closed: stale every live segment of this owner so the
            // partially published rows segment cannot be consumed, and drop
            // the stored ids.
            let _ = handoff::invalidate_owner(ArenaSlot::Style, handle);
            session.segment_ids = [0, 0];
            return handoff_status(err);
        }
    };
    session.segment_ids = [rows_id, ust1_id];
    STATUS_OK
}

/// Publish the style session outputs as handoff segments (`abi-v3`, M245).
#[cfg(feature = "abi-v3")]
#[no_mangle]
pub extern "C" fn air_style_publish_segments(handle: u32) -> u32 {
    match with_session(handle, |session| publish_session_segments(handle, session)) {
        Some(status) => status,
        None => STATUS_BAD_HANDLE,
    }
}

/// Current live handoff segment id for `handle` and `kind` (`1` STYLE_ROWS,
/// `2` STYLE_UST1); `0` when none was published, the stored segment is stale
/// or released, or the handle/kind is invalid (`abi-v3`, M245).
#[cfg(feature = "abi-v3")]
#[no_mangle]
pub extern "C" fn air_style_segment_id(handle: u32, kind: u32) -> u32 {
    let slot = match kind {
        KIND_STYLE_ROWS => SEGMENT_SLOT_ROWS,
        KIND_STYLE_UST1 => SEGMENT_SLOT_UST1,
        _ => return 0,
    };
    with_session_ref(handle, |session| {
        let id = session.segment_ids[slot];
        if id == 0 {
            return 0;
        }
        match handoff::desc(id) {
            Ok(desc)
                if desc.kind == kind
                    && desc.owner_handle == handle
                    && desc.slot == ArenaSlot::Style.index() as u32 =>
            {
                id
            }
            _ => 0,
        }
    })
    .unwrap_or(0)
}

#[cfg(feature = "selector-parse")]
#[no_mangle]
pub extern "C" fn air_style_selector_abi_version() -> u32 {
    crate::selector_parse::SELECTOR_ABI_VERSION
}

/// Parse selector text borrowed from the shared `audit-arena` Style slot
/// window (`ptr`, `len`) in `dialect` (`0` style, `1` query) and store the
/// deterministic CSP1 program in the thread-local selector slot
/// (`selector-parse` feature, M392).
///
/// Status: `0` ok; `1..=9` parse error categories (see
/// `crate::selector_parse::ERR_*`, `9` also for invalid UTF-8 / unknown
/// dialect); `11` out-of-bounds span; `12` misaligned pointer. On failure the
/// previous program is cleared fail-closed and the error getters describe the
/// failure. The pointer/usize analogue of [`air_style_selector_parse`] used by
/// Rust callers and tests.
#[cfg(feature = "selector-parse")]
pub fn selector_parse_arena(ptr: *const u8, len: usize, dialect: u32) -> u32 {
    use crate::selector_parse::{abi_state, parse_to_program};
    let bytes: &[u8] = match borrow_style_input(ptr, len) {
        Ok(bytes) => bytes,
        Err(err) => {
            let status = err.status();
            abi_state::set_err(status, crate::selector_parse::NO_POSITION, Vec::new());
            return status;
        }
    };
    match parse_to_program(bytes, dialect) {
        Ok(program) => {
            abi_state::set_ok(program);
            crate::selector_parse::ERR_OK
        }
        Err(parse_err) => {
            abi_state::set_err(parse_err.code, parse_err.position, parse_err.message);
            parse_err.code
        }
    }
}

/// Parse selector text staged in the shared Style-slot input window (`ptr`,
/// `len`) in `dialect` (`0` style, `1` query) and store the deterministic
/// CSP1 program in the thread-local selector slot (`selector-parse` feature,
/// M392).
#[cfg(feature = "selector-parse")]
#[no_mangle]
pub extern "C" fn air_style_selector_parse(ptr: u32, len: u32, dialect: u32) -> u32 {
    selector_parse_arena(ptr as usize as *const u8, len as usize, dialect)
}

/// Pointer to the thread-local CSP1 program bytes from the last successful
/// `air_style_selector_parse` (`0` when none; valid until the next selector
/// parse call).
#[cfg(feature = "selector-parse")]
#[no_mangle]
pub extern "C" fn air_style_selector_program_ptr() -> u32 {
    crate::selector_parse::abi_state::program_ptr()
}

/// Byte length of the thread-local CSP1 program (`0` when none).
#[cfg(feature = "selector-parse")]
#[no_mangle]
pub extern "C" fn air_style_selector_program_len() -> u32 {
    crate::selector_parse::abi_state::program_len()
}

/// Status code of the last selector parse (`0` after success).
#[cfg(feature = "selector-parse")]
#[no_mangle]
pub extern "C" fn air_style_selector_error_code() -> u32 {
    crate::selector_parse::abi_state::error_code()
}

/// UTF-16 code-unit offset of the last selector parse error (`0xffffffff`
/// when the JS error carries no position or the last parse succeeded).
#[cfg(feature = "selector-parse")]
#[no_mangle]
pub extern "C" fn air_style_selector_error_position() -> u32 {
    crate::selector_parse::abi_state::error_position()
}

/// Pointer to the UTF-16LE error message of the last selector parse error
/// (`0` when empty).
#[cfg(feature = "selector-parse")]
#[no_mangle]
pub extern "C" fn air_style_selector_error_message_ptr() -> u32 {
    crate::selector_parse::abi_state::error_message_ptr()
}

/// Byte length of the UTF-16LE error message (`units * 2`; `0` when empty).
#[cfg(feature = "selector-parse")]
#[no_mangle]
pub extern "C" fn air_style_selector_error_message_len() -> u32 {
    crate::selector_parse::abi_state::error_message_len()
}

/// VNODE-1b selector query kernel ABI version (`1`).
#[cfg(feature = "selector-query")]
#[no_mangle]
pub extern "C" fn air_style_selector_query_abi_version() -> u32 {
    crate::selector_query::SELECTOR_QUERY_ABI_VERSION
}

/// Stage a `len`-byte CSP1 query program buffer in the thread-local query
/// state and return its 4-byte-aligned base pointer (`0` fail-closed for
/// `len == 0`, oversized requests or allocation failure). Resets the previous
/// program and result buffer; the pointer is valid until the next
/// `program_ensure` / `air_style_selector_query` call.
#[cfg(feature = "selector-query")]
#[no_mangle]
pub extern "C" fn air_style_selector_query_program_ensure(len: u32) -> u32 {
    crate::selector_query::abi_state::program_ensure(len as usize) as u32
}

/// Run a CSP1 query program over a VQ1 snapshot (VNODE-1b, M432).
///
/// `snapshot_ptr`/`snapshot_len` borrow a VQ1 snapshot staged in the shared
/// `audit-arena` Style slot (`air_style_input_ensure`); `program_ptr`/
/// `program_len` borrow a CSP1 query program from either the last
/// `air_style_selector_parse(dialect = 1)` program buffer or a buffer staged
/// by `air_style_selector_query_program_ensure`. `mode`: `0` ALL (walk
/// `walkRoots` pre-order, template-inert), `1` FIRST, `2` MATCHES (evaluate
/// `target_index` with `scope_index`), `3` CLOSEST (walk `target_index`
/// parent chain). `scope_index == 0xffffffff` means a non-element query scope
/// (document/fragment), so `:scope` never matches. On success the matched
/// node indices are stored in the thread-local result buffer (`result_count`
/// / `result_ptr`); any failure clears the result buffer fail-closed.
///
/// Status: `0` ok; `1` invalid snapshot; `2` invalid snapshot graph; `3`
/// invalid program; `4` invalid mode; `5` invalid target index; `6` invalid
/// scope index; `7` result overflow; `8` empty program (`program_len == 0`);
/// `11` out-of-bounds pointer/len; `12` misaligned pointer. The pointer/usize
/// analogue of [`air_style_selector_query`] used by Rust callers and tests.
#[cfg(feature = "selector-query")]
pub fn selector_query_arena(
    snapshot_ptr: *const u8,
    snapshot_len: usize,
    program_ptr: *const u8,
    program_len: usize,
    mode: u32,
    target_index: u32,
    scope_index: u32,
) -> u32 {
    use crate::selector_query::abi_state;
    use crate::selector_query::{
        decode_query_program, decode_snapshot, run_query, STATUS_EMPTY_PROGRAM,
        STATUS_INVALID_MODE, STATUS_INVALID_SNAPSHOT,
    };
    abi_state::clear_results();
    if mode > 3 {
        return STATUS_INVALID_MODE;
    }
    if snapshot_len == 0 {
        return STATUS_INVALID_SNAPSHOT;
    }
    let snapshot_bytes: &[u8] = match borrow_style_input(snapshot_ptr, snapshot_len) {
        Ok(bytes) => bytes,
        Err(err) => return err.status(),
    };
    if program_len == 0 {
        return STATUS_EMPTY_PROGRAM;
    }
    let program_bytes: Vec<u8> =
        match crate::selector_parse::abi_state::program_copy_span(program_ptr as usize, program_len)
        {
            Ok(Some(bytes)) => bytes,
            Err(status) => return status,
            Ok(None) => match abi_state::program_copy_span(program_ptr as usize, program_len) {
                Ok(Some(bytes)) => bytes,
                Err(status) => return status,
                Ok(None) => return crate::STATUS_OUT_OF_BOUNDS,
            },
        };
    let program = match decode_query_program(&program_bytes) {
        Ok(program) => program,
        Err(status) => return status,
    };
    let snapshot = match decode_snapshot(snapshot_bytes) {
        Ok(snapshot) => snapshot,
        Err(status) => return status,
    };
    match run_query(&snapshot, &program, mode, target_index, scope_index) {
        Ok(results) => {
            abi_state::set_results(results);
            crate::STATUS_OK
        }
        Err(status) => status,
    }
}

/// Run a CSP1 query program over a VQ1 snapshot staged in the shared Style
/// slot (wasm `u32` pointer ABI; see [`selector_query_arena`]).
#[cfg(feature = "selector-query")]
#[no_mangle]
pub extern "C" fn air_style_selector_query(
    snapshot_ptr: u32,
    snapshot_len: u32,
    program_ptr: u32,
    program_len: u32,
    mode: u32,
    target_index: u32,
    scope_index: u32,
) -> u32 {
    selector_query_arena(
        snapshot_ptr as usize as *const u8,
        snapshot_len as usize,
        program_ptr as usize as *const u8,
        program_len as usize,
        mode,
        target_index,
        scope_index,
    )
}

/// Number of matched node indices from the last successful
/// `air_style_selector_query` (`0` after a failure or before any query).
#[cfg(feature = "selector-query")]
#[no_mangle]
pub extern "C" fn air_style_selector_query_result_count() -> u32 {
    crate::selector_query::abi_state::result_count()
}

/// Pointer to the `u32` node-index result array (`0` when empty); valid
/// until the next `air_style_selector_query` / `program_ensure` call.
#[cfg(feature = "selector-query")]
#[no_mangle]
pub extern "C" fn air_style_selector_query_result_ptr() -> u32 {
    crate::selector_query::abi_state::result_ptr()
}

#[cfg(feature = "values-parse")]
fn value_input_text<'a>(ptr: *const u8, len: usize) -> Result<&'a str, u32> {
    let bytes: &[u8] = match borrow_style_input(ptr, len) {
        Ok(bytes) => bytes,
        Err(err) => return Err(err.status()),
    };
    std::str::from_utf8(bytes).map_err(|_| crate::values_parse::VALUE_ERR_BAD_INPUT)
}

/// Boundary invariant for the values C ABI: the exported status code is
/// always mirrored into the thread-local error slot. A successful parse keeps
/// its record/text buffers intact (a success path that skipped `set_ok` only
/// clears the stale slot); a failed parse fails closed via `set_err`.
#[cfg(feature = "values-parse")]
fn value_abi_status(status: u32) -> u32 {
    if status == 0 {
        if crate::values_parse::abi_state::error_code() != 0 {
            let records = crate::values_parse::abi_state::records();
            let count = crate::values_parse::abi_state::result_count();
            let stride = crate::values_parse::abi_state::result_stride();
            let text = crate::values_parse::abi_state::text();
            crate::values_parse::abi_state::set_ok(records, count, stride, text);
        }
    } else {
        crate::values_parse::abi_state::set_err(status);
    }
    status
}

/// `air_style_value_abi_version()` (`values-parse` feature, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_abi_version() -> u32 {
    crate::values_parse::VALUE_ABI_VERSION
}

/// Parse CSS length text borrowed from the shared Style-slot input window
/// into the thread-local values record buffer (`values-parse`, M489).
/// Pointer/usize analogue of [`air_style_value_parse_length`].
#[cfg(feature = "values-parse")]
pub fn values_parse_length_arena(ptr: *const u8, len: usize) -> u32 {
    match value_input_text(ptr, len) {
        Ok(text) => crate::values_parse::parse_length_record(text),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse CSS length text staged in the shared Style-slot input window
/// (`air_style_input_ensure`) into one 16-byte record in the thread-local
/// values buffer (`values-parse`, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_length(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        values_parse_length_arena(ptr as usize as *const u8, len as usize)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_color`] (`values-parse`,
/// M489).
#[cfg(feature = "values-parse")]
pub fn values_parse_color_arena(
    ptr: *const u8,
    len: usize,
    current: Option<crate::values::Color>,
) -> u32 {
    match value_input_text(ptr, len) {
        Ok(text) => crate::values_parse::parse_color_record(text, current),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse CSS color text staged in the shared Style-slot input window into
/// one 16-byte RGBA f32 record in the thread-local values buffer
/// (`values-parse`, M489). `has_current != 0` supplies the `currentcolor`
/// resolution color from the `r/g/b/a` f32 arguments.
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_color(
    ptr: u32,
    len: u32,
    has_current: u32,
    r: f32,
    g: f32,
    b: f32,
    a: f32,
) -> u32 {
    value_abi_status((|| {
        let current = if has_current != 0 {
            Some(crate::values::Color {
                r: r as f64,
                g: g as f64,
                b: b as f64,
                a: a as f64,
            })
        } else {
            None
        };
        values_parse_color_arena(ptr as usize as *const u8, len as usize, current)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_filter`] (`values-parse`,
/// M489).
#[cfg(feature = "values-parse")]
pub fn values_parse_filter_arena(
    ptr: *const u8,
    len: usize,
    current: crate::values::Color,
    ctx: &crate::values::LengthCtx,
) -> u32 {
    match value_input_text(ptr, len) {
        Ok(text) => crate::values_parse::parse_filter_list_record(text, current, ctx),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a `filter` / `backdrop-filter` function chain staged in the shared
/// Style-slot input window into 44-byte step records in the thread-local
/// values buffer (`values-parse`, M489). An optional 24-byte magic-tagged
/// trailer after the UTF-8 text carries the four safe-area insets and an
/// optional measured `ch` advance (`split_value_input_tail`).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_filter(
    ptr: u32,
    len: u32,
    cur_r: f32,
    cur_g: f32,
    cur_b: f32,
    cur_a: f32,
    parent_font_size: f32,
    root_font_size: f32,
    viewport_w: f32,
    viewport_h: f32,
) -> u32 {
    value_abi_status((|| {
        let bytes = match borrow_style_input(ptr as usize as *const u8, len as usize) {
            Ok(bytes) => bytes,
            Err(err) => return err.status(),
        };
        let input = match split_value_input_tail(bytes) {
            Ok(input) => input,
            Err(status) => return status,
        };
        let current = crate::values::Color {
            r: cur_r as f64,
            g: cur_g as f64,
            b: cur_b as f64,
            a: cur_a as f64,
        };
        let mut ctx = crate::values::LengthCtx::new(
            parent_font_size as f64,
            root_font_size as f64,
            viewport_w as f64,
            viewport_h as f64,
        );
        if let Some(safe_area) = input.safe_area {
            ctx = ctx.with_safe_area(safe_area);
        }
        crate::values_parse::parse_filter_list_record_ch(input.text, current, &ctx, input.ch)
    })())
}

/// Magic trailer tag for the values ABI input staging buffer: the last 24
/// bytes `[safe_top f32, safe_right f32, safe_bottom f32, safe_left f32,
/// ch_advance f32 (NaN = absent), magic u32]` are split off the borrowed UTF-8
/// text when present. This keeps every exported signature frozen (no extra
/// parameters, no thread-local hidden state) while carrying the filter
/// safe-area insets and the measured `ch` advance.
#[cfg(any(feature = "values-parse", feature = "values-parse-ext"))]
const VALUE_INPUT_TAIL_MAGIC: u32 = 0x4C54_5843; // "CXTL"
#[cfg(any(feature = "values-parse", feature = "values-parse-ext"))]
const VALUE_INPUT_TAIL_BYTES: usize = 24;

#[cfg(any(feature = "values-parse", feature = "values-parse-ext"))]
struct ValueInputTail<'a> {
    text: &'a str,
    safe_area: Option<[f64; 4]>,
    ch: Option<f64>,
}

#[cfg(any(feature = "values-parse", feature = "values-parse-ext"))]
fn split_value_input_tail(bytes: &[u8]) -> Result<ValueInputTail<'_>, u32> {
    let tail_start = if bytes.len() >= VALUE_INPUT_TAIL_BYTES {
        let m = bytes.len() - 4;
        let magic = u32::from_le_bytes([bytes[m], bytes[m + 1], bytes[m + 2], bytes[m + 3]]);
        if magic == VALUE_INPUT_TAIL_MAGIC {
            Some(bytes.len() - VALUE_INPUT_TAIL_BYTES)
        } else {
            None
        }
    } else {
        None
    };
    let (text_bytes, safe_area, ch) = match tail_start {
        Some(start) => {
            let tail = &bytes[start..];
            let f = |i: usize| -> f64 {
                f32::from_le_bytes([tail[i], tail[i + 1], tail[i + 2], tail[i + 3]]) as f64
            };
            let safe = [f(0), f(4), f(8), f(12)];
            let ch_raw = f32::from_le_bytes([tail[16], tail[17], tail[18], tail[19]]) as f64;
            let ch = if ch_raw.is_finite() && ch_raw > 0.0 {
                Some(ch_raw)
            } else {
                None
            };
            (&bytes[..start], Some(safe), ch)
        }
        None => (bytes, None, None),
    };
    let text = std::str::from_utf8(text_bytes)
        .map_err(|_| crate::values_parse::VALUE_ERR_BAD_INPUT)?;
    Ok(ValueInputTail {
        text,
        safe_area,
        ch,
    })
}

/// Magic trailer tag for the clip-path box dimensions: the last 24 bytes
/// `[width f64 LE, height f64 LE, reserved u32, magic u32]` are split off the
/// borrowed CLIP blob when present. `air_style_value_resolve_clip_path` keeps
/// its frozen `width: f32, height: f32` ABI parameters while resolving against
/// the full f64 box extents carried by the tail.
#[cfg(feature = "values-parse-ext")]
const VALUE_BOX_TAIL_MAGIC: u32 = 0x3246_5842; // "BXF2" little-endian
#[cfg(feature = "values-parse-ext")]
const VALUE_BOX_TAIL_BYTES: usize = 24;

#[cfg(feature = "values-parse-ext")]
fn split_value_box_tail<'a>(
    blob: &'a [u8],
    width: f64,
    height: f64,
) -> Result<(&'a [u8], f64, f64), u32> {
    if blob.len() < VALUE_BOX_TAIL_BYTES {
        return Ok((blob, width, height));
    }
    let m = blob.len() - 4;
    let magic = u32::from_le_bytes([blob[m], blob[m + 1], blob[m + 2], blob[m + 3]]);
    if magic != VALUE_BOX_TAIL_MAGIC {
        return Ok((blob, width, height));
    }
    let start = blob.len() - VALUE_BOX_TAIL_BYTES;
    let tail = &blob[start..];
    let mut w_bytes = [0u8; 8];
    let mut h_bytes = [0u8; 8];
    w_bytes.copy_from_slice(&tail[0..8]);
    h_bytes.copy_from_slice(&tail[8..16]);
    let box_width = f64::from_le_bytes(w_bytes);
    let box_height = f64::from_le_bytes(h_bytes);
    if !box_width.is_finite() || !box_height.is_finite() || box_width <= 0.0 || box_height <= 0.0 {
        return Err(crate::values_parse::VALUE_ERR_INVALID);
    }
    Ok((&blob[..start], box_width, box_height))
}

/// Pointer/usize analogue of [`air_style_value_parse_transform`]
/// (`values-parse`, M489).
#[cfg(feature = "values-parse")]
pub fn values_parse_transform_arena(
    ptr: *const u8,
    len: usize,
    ctx: &crate::values::LengthCtx,
) -> u32 {
    match value_input_text(ptr, len) {
        Ok(text) => crate::values_parse::parse_transform_record(text, ctx),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS transform list staged in the shared Style-slot input window
/// into one 48-byte matrix/percent-coefficient record in the thread-local
/// values buffer (`values-parse`, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_transform(
    ptr: u32,
    len: u32,
    parent_font_size: f32,
    root_font_size: f32,
    viewport_w: f32,
    viewport_h: f32,
) -> u32 {
    value_abi_status((|| {
        let ctx = crate::values::LengthCtx::new(
            parent_font_size as f64,
            root_font_size as f64,
            viewport_w as f64,
            viewport_h as f64,
        );
        values_parse_transform_arena(ptr as usize as *const u8, len as usize, &ctx)
    })())
}

/// Pointer to the thread-local values record buffer (`0` when empty; valid
/// until the next `air_style_value_parse_*` call) (`values-parse`, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_result_ptr() -> u32 {
    crate::values_parse::abi_state::result_ptr()
}

/// Record count from the last successful values parse (`0` after a failure or
/// before any parse) (`values-parse`, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_result_count() -> u32 {
    crate::values_parse::abi_state::result_count()
}

/// Byte stride of the records in the values result buffer (`16` length/color,
/// `44` filter step, `48` transform; `0` after a failure or before any parse)
/// (`values-parse`, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_result_stride() -> u32 {
    crate::values_parse::abi_state::result_stride()
}

/// Pointer to the thread-local auxiliary text buffer (calc expressions and
/// filter `url()` strings; `0` when empty; valid until the next
/// `air_style_value_parse_*` call) (`values-parse`, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_text_ptr() -> u32 {
    crate::values_parse::abi_state::text_ptr()
}

/// Byte length of the auxiliary text buffer (`0` when empty)
/// (`values-parse`, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_text_len() -> u32 {
    crate::values_parse::abi_state::text_len()
}

/// Status code of the last values parse (`0` after success)
/// (`values-parse`, M489).
#[cfg(feature = "values-parse")]
#[no_mangle]
pub extern "C" fn air_style_value_error_code() -> u32 {
    crate::values_parse::abi_state::error_code()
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

#[cfg(all(test, feature = "abi-v3"))]
mod abi_v3_tests {
    use super::*;
    use crate::cascade::ResolveOutput;
    use crate::side_tables::SideTables;
    use crate::STATUS_OUTPUT_NOT_RESOLVED;

    fn in_fresh_thread(f: impl FnOnce() + Send + 'static) {
        std::thread::spawn(f)
            .join()
            .expect("style abi-v3 unit test thread panicked");
    }

    #[test]
    fn publish_with_fully_empty_output_uses_null_pointer_zero_length() {
        in_fresh_thread(|| {
            let mut session = KernelSession::default();
            session.output = Some(ResolveOutput {
                records: Vec::new(),
                errors: Vec::new(),
                side_tables: SideTables::default(),
                resolved_nodes: 0,
                #[cfg(feature = "content-info")]
                content_rows: Vec::new(),
                #[cfg(feature = "computed-extras")]
                computed_extra_rows: Vec::new(),
                #[cfg(feature = "computed-extras")]
                custom_prop_rows: Vec::new(),
            });
            session.output_generation = 5;
            session.side_bytes = Vec::new();
            let handle = SESSIONS.with(|cell| {
                let mut list = cell.borrow_mut();
                list.push(Some(session));
                list.len() as u32
            });
            assert_eq!(air_style_publish_segments(handle), STATUS_OK);
            let rows_id = air_style_segment_id(handle, KIND_STYLE_ROWS);
            let ust1_id = air_style_segment_id(handle, KIND_STYLE_UST1);
            assert_ne!(rows_id, 0);
            assert_ne!(ust1_id, 0);
            assert!(ust1_id > rows_id);

            let rows_desc = handoff::desc(rows_id).expect("rows desc");
            assert_eq!(rows_desc.kind, KIND_STYLE_ROWS);
            assert_eq!(rows_desc.len, 0);
            assert_eq!(rows_desc.ptr, 0);
            assert_eq!(rows_desc.align, STYLE_SEGMENT_ALIGN);
            assert_eq!(rows_desc.owner_generation, 5);
            let ust1_desc = handoff::desc(ust1_id).expect("ust1 desc");
            assert_eq!(ust1_desc.kind, KIND_STYLE_UST1);
            assert_eq!(ust1_desc.len, 0);
            assert_eq!(ust1_desc.ptr, 0);
            assert_eq!(ust1_desc.align, STYLE_SEGMENT_ALIGN);
            assert_eq!(ust1_desc.owner_generation, 5);
            assert!(handoff::ptr(rows_id).expect("rows ptr").is_null());
            assert!(handoff::ptr(ust1_id).expect("ust1 ptr").is_null());
            assert_eq!(handoff::resolve(rows_id, KIND_STYLE_ROWS, 0, 4), Ok(&[][..]));
            assert_eq!(handoff::resolve(ust1_id, KIND_STYLE_UST1, 0, 4), Ok(&[][..]));
            assert_eq!(air_style_side_bytes_ptr(handle), 0);
            assert_eq!(air_style_side_bytes_len(handle), 0);

            // A session without output reports not-resolved (22).
            let unresolved = air_style_session_new();
            assert_eq!(air_style_publish_segments(unresolved), STATUS_OUTPUT_NOT_RESOLVED);
            assert_eq!(air_style_segment_id(unresolved, KIND_STYLE_ROWS), 0);
            assert_eq!(air_style_segment_id(unresolved, KIND_STYLE_UST1), 0);
            air_style_session_free(unresolved);

            assert!(free_session(handle));
            assert_eq!(handoff::desc(rows_id), Err(SegmentError::StaleGeneration));
            assert_eq!(handoff::desc(ust1_id), Err(SegmentError::StaleGeneration));
            assert_eq!(handoff::count(), 0);
        });
    }
}

/// Materialize the `values-parse` thread-local state (embedder `init` hook;
/// `values-parse` feature, M489). Appended at end-of-file so the
/// default-profile source line layout stays byte-stable.
#[cfg(feature = "values-parse")]
pub(crate) fn values_touch_state() {
    crate::values_parse::abi_state::touch_state();
}

#[cfg(feature = "inline-parse")]
fn inline_input_text<'a>(ptr: *const u8, len: usize) -> Result<&'a str, u32> {
    let bytes: &[u8] = match borrow_style_input(ptr, len) {
        Ok(bytes) => bytes,
        Err(err) => return Err(err.status()),
    };
    std::str::from_utf8(bytes).map_err(|_| crate::inline::INLINE_ERR_BAD_INPUT)
}

/// `air_style_inline_abi_version()` (`inline-parse` feature, M501).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_abi_version() -> u32 {
    crate::inline::INLINE_ABI_VERSION
}

/// Pointer/usize analogue of [`air_style_inline_parse_css_text`]
/// (`inline-parse`, M501).
#[cfg(feature = "inline-parse")]
pub fn inline_parse_css_text_arena(ptr: *const u8, len: usize) -> u32 {
    match inline_input_text(ptr, len) {
        Ok(text) => crate::inline::parse_css_text_state(text),
        Err(status) => {
            crate::inline::abi_state::fail_closed(status);
            status
        }
    }
}

/// Parse inline CSS text staged in the shared `audit-arena` Style slot
/// (`air_style_input_ensure`) and replace the thread-local entry list with the
/// applied declarations (`inline-parse`, M501: port of JS `parseCssText` +
/// `_applyCssText` merge).
///
/// Status: `0` ok; `1` empty input (whitespace-only or `len == 0`); `3`
/// invalid UTF-8; `4` bounded limit exceeded (input bytes / nesting depth /
/// declaration / entry / pool caps); `11` out-of-bounds span; `12` misaligned
/// pointer. On any failure the entries, entry records and string pool are
/// cleared fail-closed and the error slot stores the status.
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_parse_css_text(ptr: u32, len: u32) -> u32 {
    inline_parse_css_text_arena(ptr as usize as *const u8, len as usize)
}

/// Pointer/usize analogue of [`air_style_inline_set_property`]
/// (`inline-parse`, M501).
#[cfg(feature = "inline-parse")]
pub fn inline_set_property_arena(
    name_ptr: *const u8,
    name_len: usize,
    value_ptr: *const u8,
    value_len: usize,
    prio_ptr: *const u8,
    prio_len: usize,
) -> u32 {
    let name = match inline_input_text(name_ptr, name_len) {
        Ok(t) => t,
        Err(status) => {
            crate::inline::abi_state::fail_closed(status);
            return status;
        }
    };
    let value = match inline_input_text(value_ptr, value_len) {
        Ok(t) => t,
        Err(status) => {
            crate::inline::abi_state::fail_closed(status);
            return status;
        }
    };
    let prio = match inline_input_text(prio_ptr, prio_len) {
        Ok(t) => t,
        Err(status) => {
            crate::inline::abi_state::fail_closed(status);
            return status;
        }
    };
    crate::inline::set_property_state(name, value, prio)
}

/// Mirror JS `style.setProperty(name, value, priority)` on the thread-local
/// inline entry list (`inline-parse`, M501; port of `_setProp` /
/// `_expandForWrite`). Each of `name` / `value` / `priority` is a UTF-8 span
/// borrowed from the shared Style slot window (`len == 0` accepted at any
/// pointer).
///
/// Status: `0` ok (entries replaced); `2` declaration rejected (invalid
/// name/value/shorthand; entries unchanged); `3` invalid UTF-8; `4` bounded
/// limit exceeded (entries fail-closed cleared); `5` no change (same value or
/// clear of an absent property; entries unchanged); `11` out-of-bounds span;
/// `12` misaligned pointer.
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_set_property(
    name_ptr: u32,
    name_len: u32,
    value_ptr: u32,
    value_len: u32,
    prio_ptr: u32,
    prio_len: u32,
) -> u32 {
    inline_set_property_arena(
        name_ptr as usize as *const u8,
        name_len as usize,
        value_ptr as usize as *const u8,
        value_len as usize,
        prio_ptr as usize as *const u8,
        prio_len as usize,
    )
}

/// Pointer/usize analogue of [`air_style_inline_validate_longhand`]
/// (`inline-parse`, M501).
#[cfg(feature = "inline-parse")]
pub fn inline_validate_longhand_arena(
    name_ptr: *const u8,
    name_len: usize,
    value_ptr: *const u8,
    value_len: usize,
) -> u32 {
    let name = match inline_input_text(name_ptr, name_len) {
        Ok(t) => t,
        Err(status) => {
            crate::inline::abi_state::set_error(status);
            return status;
        }
    };
    let value = match inline_input_text(value_ptr, value_len) {
        Ok(t) => t,
        Err(status) => {
            crate::inline::abi_state::set_error(status);
            return status;
        }
    };
    crate::inline::validate_longhand_state(name, value)
}

/// Validate a camelCase longhand declaration against the ported
/// `style-grammar.mjs` registry (`inline-parse`, M501).
///
/// Returns `1` when valid (empty value, CSS-wide keyword, dynamic function
/// pass-through, unregistered property, or grammar-valid value), `0` when the
/// registered grammar rejects the value; input failures return typed status
/// codes instead (`3` invalid UTF-8, `4` input limit, `11` out-of-bounds span,
/// `12` misaligned pointer).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_validate_longhand(
    name_ptr: u32,
    name_len: u32,
    value_ptr: u32,
    value_len: u32,
) -> u32 {
    inline_validate_longhand_arena(
        name_ptr as usize as *const u8,
        name_len as usize,
        value_ptr as usize as *const u8,
        value_len as usize,
    )
}

/// Pointer/usize analogue of [`air_style_inline_is_dynamic`] (`inline-parse`,
/// M501).
#[cfg(feature = "inline-parse")]
pub fn inline_is_dynamic_arena(ptr: *const u8, len: usize) -> u32 {
    match inline_input_text(ptr, len) {
        Ok(text) => crate::inline::is_dynamic_state(text),
        Err(status) => {
            crate::inline::abi_state::set_error(status);
            status
        }
    }
}

/// Whole-declaration dynamic / CSS-wide pass-through predicate
/// (`inline-parse`, M501; port of JS `isDynamicDeclarationValue`). Returns
/// `1` for a CSS-wide keyword or a trimmed value whose leading function call
/// is `var(` / `env(` / `calc(` / `clamp(` / `min(` / `max(` / `attr(` /
/// `fit-content(` (optional leading `-`), `0` otherwise; input failures return
/// typed status codes (`3` / `4` / `11` / `12`).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_is_dynamic(ptr: u32, len: u32) -> u32 {
    inline_is_dynamic_arena(ptr as usize as *const u8, len as usize)
}

/// Number of stored inline entries (`0` before any call or after a
/// fail-closed clear) (`inline-parse`, M501).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_entry_count() -> u32 {
    crate::inline::abi_state::entry_count()
}

/// Entry record stride in `u32` words (`8` after a successful call; `0`
/// before any call or after a fail-closed clear) (`inline-parse`, M501).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_entry_stride_u32() -> u32 {
    crate::inline::abi_state::entry_stride()
}

/// Pointer to the thread-local entry record buffer (`0` when empty; valid
/// until the next inline call) (`inline-parse`, M501).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_entry_ptr() -> u32 {
    crate::inline::abi_state::entry_ptr()
}

/// Pointer to the thread-local UTF-8 string pool (`0` when empty; valid
/// until the next inline call) (`inline-parse`, M501).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_text_pool_ptr() -> u32 {
    crate::inline::abi_state::text_pool_ptr()
}

/// Byte length of the UTF-8 string pool (`0` when empty) (`inline-parse`,
/// M501).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_text_pool_len() -> u32 {
    crate::inline::abi_state::text_pool_len()
}

/// Status code of the last inline call (`0` after success) (`inline-parse`,
/// M501).
#[cfg(feature = "inline-parse")]
#[no_mangle]
pub extern "C" fn air_style_inline_error_code() -> u32 {
    crate::inline::abi_state::error_code()
}

/// Materialize the `inline-parse` thread-local state (embedder `init` hook;
/// `inline-parse` feature, M501). Appended at end-of-file so the
/// default-profile source line layout stays byte-stable.
#[cfg(feature = "inline-parse")]
pub(crate) fn inline_touch_state() {
    crate::inline::abi_state::touch_state();
}

// M514: CSS `clip-path` <geometry-box> reference-box side channel behind the
// default-off `clip-geometry-box` feature (appended at end-of-file so the
// default-profile source line layout stays byte-stable).

/// Parse probe for CSS `clip-path` `<geometry-box>` grammar
/// (`clip-geometry-box` feature, M514): stages a UTF-8 declaration in the
/// shared `audit-arena` Style slot (`air_style_input_ensure`) and returns
/// `1..=5` when an explicit geometry-box keyword was present and the shape
/// parsed (`1` border-box/margin-box/view-box, `2` padding-box,
/// `3` content-box, `4` fill-box, `5` stroke-box), `0` for a valid plain shape
/// without a geometry-box keyword, `-1` for an invalid declaration, or the
/// typed input status (`3` invalid UTF-8, `11` out-of-bounds, `12` misaligned)
/// on a bad staged span.
#[cfg(feature = "clip-geometry-box")]
pub fn clip_parse_box_kind_arena(ptr: *const u8, len: usize) -> i32 {
    let bytes: &[u8] = match borrow_style_input(ptr, len) {
        Ok(bytes) => bytes,
        Err(err) => return err.status() as i32,
    };
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => return 3,
    };
    crate::clip_geometry_box::parse_box_kind(text)
}

/// Parse probe for CSS `clip-path` `<geometry-box>` grammar
/// (`clip-parse-box-probe` feature, M545; implies `clip-geometry-box`):
/// stages a UTF-8 declaration in the shared `audit-arena` Style slot
/// (`air_style_input_ensure`) and returns `1..=5` when an explicit
/// geometry-box keyword was present and the shape parsed (`1`
/// border-box/margin-box/view-box, `2` padding-box, `3` content-box, `4`
/// fill-box, `5` stroke-box), `0` for a valid plain shape without a
/// geometry-box keyword, `-1` for an invalid declaration, or the typed input
/// status (`3` invalid UTF-8, `11` out-of-bounds, `12` misaligned) on a bad
/// staged span. Gated on its own probe-only feature so the unified core
/// (`clip-geometry-box` without the probe feature) never exports the test
/// symbol while the standalone `dist-clip-geometry-box` profile builds with
/// `--features clip-parse-box-probe` and keeps the probe export.
#[cfg(feature = "clip-parse-box-probe")]
#[no_mangle]
pub extern "C" fn air_style_clip_parse_box_kind(ptr: u32, len: u32) -> i32 {
    clip_parse_box_kind_arena(ptr as usize as *const u8, len as usize)
}

/// Pointer to the thread-local packed `[nodeIndex, code, ...]` clip
/// reference-box map rebuilt by the last `resolve_all` build
/// (`clip-geometry-box` feature, M514/M519): `nodeIndex` is the 0-based node
/// row index matching the StyleRecord rows / error rows (`air_style_node_count`
/// rows; node 0 is the document root), `code` is the CSS reference-box code
/// (`1` border-box / `2` padding-box / `3` content-box / `4` fill-box / `5`
/// stroke-box; JS wiring translates `4`->`3`, `5`->`1` before
/// `air_render_set_clip_refbox`). `0` when empty; valid until the next resolve.
#[cfg(feature = "clip-geometry-box")]
#[no_mangle]
pub extern "C" fn air_style_clip_refbox_map_ptr() -> u32 {
    crate::clip_geometry_box::refbox_map_ptr()
}

/// Number of `u32` words in the packed clip reference-box map (`0` when
/// empty; always even when non-zero) (`clip-geometry-box` feature, M514).
#[cfg(feature = "clip-geometry-box")]
#[no_mangle]
pub extern "C" fn air_style_clip_refbox_map_len() -> u32 {
    crate::clip_geometry_box::refbox_map_len()
}

// M537: extended values parse ABI behind the default-off `values-parse-ext`
// feature (appended at end-of-file so every existing profile's source line
// layout stays byte-stable). Reuses the `values-parse` input staging
// (`borrow_style_input` UTF-8 span), result buffers
// (`air_style_value_result_ptr/count/stride`) and text buffer
// (`air_style_value_text_ptr/len`).

#[cfg(feature = "values-parse-ext")]
fn values_ext_input_text<'a>(ptr: *const u8, len: usize) -> Result<&'a str, u32> {
    let bytes: &[u8] = match borrow_style_input(ptr, len) {
        Ok(bytes) => bytes,
        Err(err) => return Err(err.status()),
    };
    std::str::from_utf8(bytes).map_err(|_| crate::values_parse::VALUE_ERR_BAD_INPUT)
}

#[cfg(feature = "values-parse-ext")]
fn values_ext_current(
    has_current: u32,
    r: f32,
    g: f32,
    b: f32,
    a: f32,
) -> Option<crate::values::Color> {
    if has_current != 0 {
        Some(crate::values::Color {
            r: r as f64,
            g: g as f64,
            b: b as f64,
            a: a as f64,
        })
    } else {
        None
    }
}

#[cfg(feature = "values-parse-ext")]
fn values_ext_ctx(
    parent_font_size: f32,
    root_font_size: f32,
    viewport_w: f32,
    viewport_h: f32,
) -> crate::values::LengthCtx {
    crate::values::LengthCtx::new(
        parent_font_size as f64,
        root_font_size as f64,
        viewport_w as f64,
        viewport_h as f64,
    )
}

/// Pointer/usize analogue of [`air_style_value_parse_shadow_list`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_shadow_list_arena(
    ptr: *const u8,
    len: usize,
    current: Option<crate::values::Color>,
    ctx: &crate::values::LengthCtx,
) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_shadow_list_record(text, current, ctx),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS `box-shadow` / `text-shadow` list staged in the shared
/// Style-slot input window into 40-byte shadow records in the thread-local
/// values buffer (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_shadow_list(
    ptr: u32,
    len: u32,
    has_current: u32,
    cur_r: f32,
    cur_g: f32,
    cur_b: f32,
    cur_a: f32,
    parent_font_size: f32,
    root_font_size: f32,
    viewport_w: f32,
    viewport_h: f32,
) -> u32 {
    value_abi_status((|| {
        let current = values_ext_current(has_current, cur_r, cur_g, cur_b, cur_a);
        let ctx = values_ext_ctx(parent_font_size, root_font_size, viewport_w, viewport_h);
        values_ext_shadow_list_arena(ptr as usize as *const u8, len as usize, current, &ctx)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_font_style`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_font_style_arena(ptr: *const u8, len: usize) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_font_style_record(text),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS `font-style` value staged in the shared Style-slot input
/// window into one 16-byte record in the thread-local values buffer
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_font_style(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        values_ext_font_style_arena(ptr as usize as *const u8, len as usize)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_gradient`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_gradient_arena(
    ptr: *const u8,
    len: usize,
    current: Option<crate::values::Color>,
) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_gradient_record(text, current),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS gradient function staged in the shared Style-slot input window
/// into one 1184-byte record (header + 32 inline stop slots) in the
/// thread-local values buffer (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_gradient(
    ptr: u32,
    len: u32,
    has_current: u32,
    cur_r: f32,
    cur_g: f32,
    cur_b: f32,
    cur_a: f32,
) -> u32 {
    value_abi_status((|| {
        let current = values_ext_current(has_current, cur_r, cur_g, cur_b, cur_a);
        values_ext_gradient_arena(ptr as usize as *const u8, len as usize, current)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_object_position`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_object_position_arena(ptr: *const u8, len: usize) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_object_position_record(text),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS `object-position` value staged in the shared Style-slot input
/// window into one 48-byte position record in the thread-local values buffer
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_object_position(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        values_ext_object_position_arena(ptr as usize as *const u8, len as usize)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_background_position`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_background_position_arena(ptr: *const u8, len: usize) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_background_position_record(text),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS `background-position` list staged in the shared Style-slot
/// input window into 48-byte position records (one per comma layer) in the
/// thread-local values buffer (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_background_position(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        values_ext_background_position_arena(ptr as usize as *const u8, len as usize)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_background_size`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_background_size_arena(ptr: *const u8, len: usize) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_background_size_record(text),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS `background-size` list staged in the shared Style-slot input
/// window into 48-byte size records (one per comma layer) in the thread-local
/// values buffer (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_background_size(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        values_ext_background_size_arena(ptr as usize as *const u8, len as usize)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_clip_path`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_clip_path_arena(ptr: *const u8, len: usize) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_clip_path_record(text),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS `clip-path` declaration (basic shape + optional
/// `<geometry-box>` keyword) staged in the shared Style-slot input window
/// into one 2496-byte record in the thread-local values buffer
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_clip_path(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        values_ext_clip_path_arena(ptr as usize as *const u8, len as usize)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_animation_shorthand`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_animation_shorthand_arena(ptr: *const u8, len: usize) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_animation_shorthand_record(text),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS `animation` shorthand list staged in the shared Style-slot
/// input window into 64-byte records in the thread-local values buffer
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_animation_shorthand(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        values_ext_animation_shorthand_arena(ptr as usize as *const u8, len as usize)
    })())
}

/// Pointer/usize analogue of [`air_style_value_parse_transition_shorthand`]
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
pub fn values_ext_transition_shorthand_arena(ptr: *const u8, len: usize) -> u32 {
    match values_ext_input_text(ptr, len) {
        Ok(text) => crate::values_ext::parse_transition_shorthand_record(text),
        Err(status) => {
            crate::values_parse::abi_state::set_err(status);
            status
        }
    }
}

/// Parse a CSS `transition` shorthand list staged in the shared Style-slot
/// input window into 48-byte records in the thread-local values buffer
/// (`values-parse-ext`, M537).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_transition_shorthand(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        values_ext_transition_shorthand_arena(ptr as usize as *const u8, len as usize)
    })())
}

// M537: inline serialization ABI behind the default-off `inline-parse-ext`
// feature (appended at end-of-file so every existing profile's source line
// layout stays byte-stable).

/// `air_style_inline_serialize_entries()` core (`inline-parse-ext`, M537).
#[cfg(feature = "inline-parse-ext")]
pub fn inline_serialize_entries_arena() -> u32 {
    crate::inline_ext::serialize_entries_state()
}

/// Serialize the current thread-local inline entry list into the
/// thread-local UTF-8 result buffer (`inline-parse-ext`, M537). Seed the
/// entries first with `air_style_inline_parse_css_text` or
/// `air_style_inline_set_property`. Status: `0` ok; `2` serializer rejected
/// the entry list; `4` bounded limit exceeded (result buffer cleared
/// fail-closed on either failure).
#[cfg(feature = "inline-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_inline_serialize_entries() -> u32 {
    inline_serialize_entries_arena()
}

/// Pointer to the thread-local inline serialization result bytes (`0` when
/// empty; valid until the next inline call) (`inline-parse-ext`, M537).
#[cfg(feature = "inline-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_inline_serialize_result_ptr() -> u32 {
    crate::inline_ext::result_ptr()
}

/// Byte length of the thread-local inline serialization result (`0` when
/// empty) (`inline-parse-ext`, M537).
#[cfg(feature = "inline-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_inline_serialize_result_len() -> u32 {
    crate::inline_ext::result_len()
}

/// Materialize the `inline-parse-ext` thread-local serialization state
/// (embedder `init` hook; `inline-parse-ext` feature, M537).
#[cfg(feature = "inline-parse-ext")]
pub(crate) fn inline_ext_touch_state() {
    crate::inline_ext::touch_state();
}

// ---------------------------------------------------------------------------
// M142 VALABI: 24 additional `air_style_value_*` exports
// ---------------------------------------------------------------------------

#[cfg(feature = "values-parse-ext")]
fn values_ext_blob<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8], u32> {
    borrow_style_input(ptr, len).map_err(|err| err.status())
}

#[cfg(feature = "values-parse-ext")]
fn values_ext_blob_ctx(
    parent_font_size: f32,
    root_font_size: f32,
    viewport_w: f32,
    viewport_h: f32,
    has_percent_base: u32,
    percent_base: f32,
    safe_top: f32,
    safe_right: f32,
    safe_bottom: f32,
    safe_left: f32,
) -> crate::values::LengthCtx {
    let mut ctx = crate::values::LengthCtx::new(
        parent_font_size as f64,
        root_font_size as f64,
        viewport_w as f64,
        viewport_h as f64,
    )
    .with_safe_area([
        safe_top as f64,
        safe_right as f64,
        safe_bottom as f64,
        safe_left as f64,
    ]);
    if has_percent_base != 0 {
        ctx = ctx.with_percent_base(percent_base as f64);
    }
    ctx
}

/// `air_style_value_evaluate_calc(ptr, len, parentFontSize, rootFontSize,
/// viewportW, viewportH, hasPercentBase, percentBase, safeTop, safeRight,
/// safeBottom, safeLeft)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn air_style_value_evaluate_calc(
    ptr: u32,
    len: u32,
    parent_font_size: f32,
    root_font_size: f32,
    viewport_w: f32,
    viewport_h: f32,
    has_percent_base: u32,
    percent_base: f32,
    safe_top: f32,
    safe_right: f32,
    safe_bottom: f32,
    safe_left: f32,
) -> u32 {
    value_abi_status((|| {
        let ctx = values_ext_blob_ctx(
            parent_font_size,
            root_font_size,
            viewport_w,
            viewport_h,
            has_percent_base,
            percent_base,
            safe_top,
            safe_right,
            safe_bottom,
            safe_left,
        );
        let bytes = match borrow_style_input(ptr as usize as *const u8, len as usize) {
            Ok(bytes) => bytes,
            Err(err) => return err.status(),
        };
        let input = match split_value_input_tail(bytes) {
            Ok(input) => input,
            Err(status) => return status,
        };
        crate::values_ext::evaluate_calc_record_ch(input.text, &ctx, input.ch)
    })())
}

/// `air_style_value_resolve_length(ptr, len, unit, value, ...)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn air_style_value_resolve_length(
    ptr: u32,
    len: u32,
    unit: u32,
    value: f32,
    parent_font_size: f32,
    root_font_size: f32,
    viewport_w: f32,
    viewport_h: f32,
    has_percent_base: u32,
    percent_base: f32,
    safe_top: f32,
    safe_right: f32,
    safe_bottom: f32,
    safe_left: f32,
) -> u32 {
    value_abi_status((|| {
        let ctx = values_ext_blob_ctx(
            parent_font_size,
            root_font_size,
            viewport_w,
            viewport_h,
            has_percent_base,
            percent_base,
            safe_top,
            safe_right,
            safe_bottom,
            safe_left,
        );
        let bytes = match borrow_style_input(ptr as usize as *const u8, len as usize) {
            Ok(bytes) => bytes,
            Err(err) => return err.status(),
        };
        let input = match split_value_input_tail(bytes) {
            Ok(input) => input,
            Err(status) => return status,
        };
        crate::values_ext::resolve_length_record_ch(
            input.text,
            unit,
            value as f64,
            &ctx,
            input.ch,
        )
    })())
}

/// `air_style_value_resolve_vars(ptr, len, maxDepth)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_resolve_vars(ptr: u32, len: u32, max_depth: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => crate::values_ext::resolve_vars_record(blob, max_depth),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_expand_shorthand(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_expand_shorthand(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => crate::values_ext::expand_shorthand_record(blob),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_decompose_affine_percent_calc(ptr, len, parentFontSize,
/// rootFontSize, viewportW, viewportH)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_decompose_affine_percent_calc(
    ptr: u32,
    len: u32,
    parent_font_size: f32,
    root_font_size: f32,
    viewport_w: f32,
    viewport_h: f32,
) -> u32 {
    value_abi_status((|| {
        let ctx = crate::values::LengthCtx::new(
            parent_font_size as f64,
            root_font_size as f64,
            viewport_w as f64,
            viewport_h as f64,
        );
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::decompose_affine_percent_calc_record(text, &ctx),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_background_image_layers(ptr, len, hasCurrent,
/// curR, curG, curB, curA)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_background_image_layers(
    ptr: u32,
    len: u32,
    has_current: u32,
    cur_r: f32,
    cur_g: f32,
    cur_b: f32,
    cur_a: f32,
) -> u32 {
    value_abi_status((|| {
        let current = values_ext_current(has_current, cur_r, cur_g, cur_b, cur_a);
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::parse_background_image_layers_record(text, current),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_keyframes(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_keyframes(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::parse_keyframes_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_resolve_clip_path(ptr, len, width, height, viewportW,
/// viewportH, parentFontSize, rootFontSize)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn air_style_value_resolve_clip_path(
    ptr: u32,
    len: u32,
    width: f32,
    height: f32,
    viewport_w: f32,
    viewport_h: f32,
    parent_font_size: f32,
    root_font_size: f32,
) -> u32 {
    value_abi_status((|| {
        let blob = match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => blob,
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                return status;
            }
        };
        let (blob, box_width, box_height) =
            match split_value_box_tail(blob, width as f64, height as f64) {
                Ok(parts) => parts,
                Err(status) => {
                    crate::values_parse::abi_state::set_err(status);
                    return status;
                }
            };
        let box_ = crate::values::ResolveBox {
            width: box_width,
            height: box_height,
            viewport_w: viewport_w as f64,
            viewport_h: viewport_h as f64,
            parent_font_size: parent_font_size as f64,
            root_font_size: root_font_size as f64,
        };
        crate::values_ext::resolve_clip_path_record(blob, &box_)
    })())
}

/// `air_style_value_serialize_animation_shorthand(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_serialize_animation_shorthand(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => crate::values_ext::serialize_animation_shorthand_record(blob),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_serialize_transition_shorthand(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_serialize_transition_shorthand(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => crate::values_ext::serialize_transition_shorthand_record(blob),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_evaluate_timing_function(ptr, len, progress)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_evaluate_timing_function(
    ptr: u32,
    len: u32,
    progress: f64,
) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::evaluate_timing_function_record(text, progress),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_sample_animation_progress(ptr, len, elapsedMs)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_sample_animation_progress(
    ptr: u32,
    len: u32,
    elapsed_ms: f64,
) -> u32 {
    value_abi_status((|| {
        match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => crate::values_ext::sample_animation_progress_record(blob, elapsed_ms),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_is_valid_mix_blend_mode(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_is_valid_mix_blend_mode(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::is_valid_mix_blend_mode_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_is_valid_isolation(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_is_valid_isolation(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::is_valid_isolation_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_is_valid_text_decoration(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_is_valid_text_decoration(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::is_valid_text_decoration_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_normalize_grid_line(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_normalize_grid_line(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::normalize_grid_line_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_alignment_keyword(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_alignment_keyword(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => crate::values_ext::parse_alignment_keyword_record(blob),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_animation_longhands(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_animation_longhands(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => crate::values_ext::parse_animation_longhands_record(blob),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_transition_longhands(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_transition_longhands(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_blob(ptr as usize as *const u8, len as usize) {
            Ok(blob) => crate::values_ext::parse_transition_longhands_record(blob),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_flex_basis(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_flex_basis(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::parse_flex_basis_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_font_variant_numeric(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_font_variant_numeric(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::parse_font_variant_numeric_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_css_content(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_css_content(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::parse_css_content_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_grid_auto_flow(ptr, len)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_grid_auto_flow(ptr: u32, len: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::parse_grid_auto_flow_record(text),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

/// `air_style_value_parse_grid_track_list(ptr, len, kindAuto)` (`values-parse-ext`, M142).
#[cfg(feature = "values-parse-ext")]
#[no_mangle]
pub extern "C" fn air_style_value_parse_grid_track_list(ptr: u32, len: u32, kind_auto: u32) -> u32 {
    value_abi_status((|| {
        match values_ext_input_text(ptr as usize as *const u8, len as usize) {
            Ok(text) => crate::values_ext::parse_grid_track_list_record(text, kind_auto != 0),
            Err(status) => {
                crate::values_parse::abi_state::set_err(status);
                status
            }
        }
    })())
}

// M486 SGP1 SVG paint per-node word-stream exports (`svg-paint` feature).
// Memory safety: these exports take only a `u32` session handle (never an
// input pointer), never call `Vec::from_raw_parts`, and return a pointer
// directly into the target session's owned `svg_paint_bytes` `Vec<u8>`
// allocation. The pointer stays valid until the next `register_rules` /
// `set_tree` / `resolve` / `session_free` on that session; buffers are never
// shared across sessions. Before `resolve` or for a bad/freed handle:
// `ptr = 0`, `len = 0`.

/// `air_style_svg_paint_abi_version()` (`svg-paint` feature, M486) — SGP1
/// carrier ABI version (`1`). `air_style_abi_version()` stays `1`.
#[cfg(feature = "svg-paint")]
#[no_mangle]
pub extern "C" fn air_style_svg_paint_abi_version() -> u32 {
    crate::svg_paint::SVG_PAINT_ABI_VERSION
}

/// Pointer to the session-owned `SGP1` v1 SVG paint word stream
/// (`svg-paint` feature, M486); `0` before resolve or for a bad handle.
#[cfg(feature = "svg-paint")]
#[no_mangle]
pub extern "C" fn air_style_svg_paint_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.output.is_none() || session.svg_paint_bytes.is_empty() {
            0
        } else {
            session.svg_paint_bytes.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

/// Byte length of the `SGP1` v1 SVG paint word stream (`svg-paint` feature,
/// M486); `0` before resolve or for a bad handle.
#[cfg(feature = "svg-paint")]
#[no_mangle]
pub extern "C" fn air_style_svg_paint_len(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.output.is_none() {
            0
        } else {
            session.svg_paint_bytes.len() as u32
        }
    })
    .unwrap_or(0)
}

//! `audit-arena`: the shared linear-memory byte arena for the audit core
//! (M138 `CoreArena`, extracted into a zero-dependency leaf crate by M170).
//!
//! `CoreArena` implements the core-side half of M112 §3.6 on top of one
//! backing byte buffer (see `docs/13-P6-PERSISTENT-CORE.md` §7):
//!
//! - Four fixed namespace slots in deterministic order: [`FONT_SLOT`],
//!   [`STYLE_SLOT`], [`LAYOUT_SLOT`] and [`RENDER_SLOT`].
//! - Deterministic aligned layout: each slot capacity is rounded up to
//!   [`SLOT_ALIGN`] bytes and slots are packed in that order. Every slot base
//!   offset and slot base pointer is [`SLOT_ALIGN`]-aligned. `SLOT_ALIGN`
//!   (64 B) is the maximum guaranteed alignment: `align > SLOT_ALIGN` is
//!   rejected with [`ArenaError::InvalidAlignment`] by every alignment API
//!   and validator (`reserve_*`, `alloc_*`, `validate_span`,
//!   `validate_pointer`), because backing storage carries only 64-byte
//!   base alignment.
//! - Hard logical capacity cap of [`ARENA_MAX_BYTES`] (64 MiB).
//! - `ensure` grows a slot capacity; any capacity change reallocates the
//!   backing buffer, copies every slot's used bytes to its new location and
//!   bumps [`CoreArena::relocation_epoch`], invalidating every existing
//!   [`Reservation`]. Hosts must re-fetch pointers and rebuild views after any
//!   `ensure` call, matching the unified rule in M112 §3.6.
//! - Bump reservations (`reserve`, `alloc*`) inside one slot with bounds and
//!   alignment validation, typed little-endian reads/writes, and raw pointer /
//!   span validation.
//! - Generation, epoch and checkpoint tracking: `reset` / `rewind` bump the
//!   generation and invalidate reservations; `mark` / `rewind` mirror the M104
//!   SharedArena checkpoint protocol.
//! - Atomic frame staging: `begin_frame` opens a staging frame with a fresh
//!   frame id and `target_epoch = committed_epoch + 1`. Reservations created
//!   inside the frame belong to that staged epoch; committed reservations stay
//!   readable while writes to them are refused. `commit_frame` atomically
//!   swaps the committed epoch; `rollback_frame` restores the pre-frame slot
//!   layout, cursors and backing bytes and invalidates every staged
//!   reservation while committed reservations remain valid.
//!
//! The module is pure safe Rust, performs no wasm export wiring and adds no
//! `static mut` state. All offsets are relative to the logical arena base;
//! host pointers are derived from [`CoreArena::slot_ptr`].
//!
//! # Shared thread-local singleton
//!
//! The four kernel crates and the unified core depend on this leaf crate so
//! that, once linked into the final wasm module, one arena instance can back
//! every namespace. [`stage_ensure`], [`ptr`], [`capacity`], [`total_bytes`]
//! and [`slot_layout`] expose a per-thread [`CoreArena`] singleton; the
//! [`CoreArena`] type itself stays a plain value type with no global state so
//! tests and callers can construct independent arenas.
//!
//! [`stage_ensure`] stages `min_bytes` in one slot: it resets only that slot's
//! cursor (so repeated staging stays at the slot base instead of accumulating),
//! grows the backing storage to the 64-byte-aligned capacity under the 64 MiB
//! total arena cap fail-closed, and returns the slot base pointer. On any
//! failure (`min_bytes > ARENA_MAX_BYTES`, total cap exceeded, allocation
//! failure) layout, capacities and cursors are left unchanged.
//!
//! # Cross-kernel handoff segment registry
//!
//! [`handoff`] adds an independent thread-local registry of read-only typed
//! descriptors for session-owned heap outputs (M218 Stage 5, S5-0). It does
//! not change the four-slot arena protocol or its pinned constants.

pub mod handoff;

use std::cell::RefCell;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};

/// Hard cap for the logical arena capacity: 64 MiB.
pub const ARENA_MAX_BYTES: usize = 64 * 1024 * 1024;

/// Largest alignment accepted by `reserve` / `alloc` / span validation.
///
/// This is fail-closed at [`SLOT_ALIGN`] (64 B): backing storage guarantees
/// `SLOT_ALIGN` base-pointer alignment only, so any `align > SLOT_ALIGN`
/// would be accepted by `reserve_aligned`/`alloc_aligned` (which align the
/// slot-relative cursor) yet rejected by `validate_span`/`validate_pointer`
/// (which check absolute logical offsets / raw addresses), depending on
/// heap address and non-zero slot offsets. Rejecting `align > 64` as
/// [`ArenaError::InvalidAlignment`] keeps the three validators consistent.
/// Unlike the M104 SharedArena's `ARENA_MAX_ALIGN = 65536` (a different
/// layer), this native `CoreArena` caps alignment at `SLOT_ALIGN` until a
/// wiring task over-aligns the backing base.
pub const ARENA_MAX_ALIGN: usize = SLOT_ALIGN;

/// Deterministic slot alignment in bytes. Every slot base offset, slot
/// capacity and slot base pointer is a multiple of this value.
pub const SLOT_ALIGN: usize = 64;

/// Default alignment for untyped [`CoreArena::reserve`] (M104 default).
pub const DEFAULT_RESERVE_ALIGN: usize = 8;

/// Number of fixed namespace slots.
pub const SLOT_COUNT: usize = 4;

static NEXT_ARENA_ID: AtomicU64 = AtomicU64::new(1);

/// Fixed namespace slots in deterministic layout order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum ArenaSlot {
    /// Font namespace input slot.
    Font = 0,
    /// Style namespace input slot.
    Style = 1,
    /// Layout namespace input slot.
    Layout = 2,
    /// Render-plan namespace input slot.
    Render = 3,
}

impl ArenaSlot {
    /// Canonical slot order used for deterministic layout.
    pub const ALL: [ArenaSlot; SLOT_COUNT] = [
        ArenaSlot::Font,
        ArenaSlot::Style,
        ArenaSlot::Layout,
        ArenaSlot::Render,
    ];

    /// Dense index in `0..SLOT_COUNT`.
    pub const fn index(self) -> usize {
        self as usize
    }

    /// Stable slot name.
    pub const fn name(self) -> &'static str {
        match self {
            ArenaSlot::Font => "FONT",
            ArenaSlot::Style => "STYLE",
            ArenaSlot::Layout => "LAYOUT",
            ArenaSlot::Render => "RENDER",
        }
    }

    /// Slot for a dense index, or `None` when out of range.
    pub const fn from_index(index: usize) -> Option<ArenaSlot> {
        match index {
            0 => Some(ArenaSlot::Font),
            1 => Some(ArenaSlot::Style),
            2 => Some(ArenaSlot::Layout),
            3 => Some(ArenaSlot::Render),
            _ => None,
        }
    }
}

/// Named slot constants referenced by the M112 §3.6 design.
pub const FONT_SLOT: ArenaSlot = ArenaSlot::Font;
/// Named slot constants referenced by the M112 §3.6 design.
pub const STYLE_SLOT: ArenaSlot = ArenaSlot::Style;
/// Named slot constants referenced by the M112 §3.6 design.
pub const LAYOUT_SLOT: ArenaSlot = ArenaSlot::Layout;
/// Named slot constants referenced by the M112 §3.6 design.
pub const RENDER_SLOT: ArenaSlot = ArenaSlot::Render;

/// Error codes for [`CoreArena`]. Names mirror the M104 SharedArena error
/// codes where the two layers share a concept.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArenaError {
    /// Alignment is not a power of two in `[1, ARENA_MAX_ALIGN]` (i.e.
    /// `SLOT_ALIGN` = 64 bytes, the maximum guaranteed alignment).
    InvalidAlignment,
    /// An offset, length or pointer does not satisfy the requested alignment.
    Misaligned,
    /// A read, write or span falls outside its reservation, slot or arena.
    Bounds,
    /// The request exceeds slot capacity or the 64 MiB arena cap, or the
    /// backing allocation could not be reserved.
    OutOfMemory,
    /// The reservation was issued by another `CoreArena`.
    ForeignReservation,
    /// The reservation belongs to an older generation (`reset` / `rewind`).
    StaleGeneration,
    /// The reservation belongs to an expired or foreign staged epoch.
    StaleEpoch,
    /// The reservation predates a slot relocation (`ensure` growth).
    StaleRelocation,
    /// A checkpoint was produced by another arena or already consumed.
    StaleCheckpoint,
    /// A checkpoint is malformed, belongs to another arena, or is ahead of
    /// the current slot cursors.
    InvalidCheckpoint,
    /// `commit_frame` / `rollback_frame` called without an active frame.
    NoActiveFrame,
    /// A staging frame is already active or a frame-exclusive operation
    /// (`mark` / `rewind` / `reset`) was attempted while staging.
    FrameActive,
    /// A committed reservation cannot be written while a staging frame is
    /// active; allocate a staged reservation instead.
    CommittedReadOnly,
}

impl ArenaError {
    /// Stable uppercase code string.
    pub const fn as_str(self) -> &'static str {
        match self {
            ArenaError::InvalidAlignment => "INVALID_ALIGNMENT",
            ArenaError::Misaligned => "MISALIGNED",
            ArenaError::Bounds => "BOUNDS",
            ArenaError::OutOfMemory => "OUT_OF_MEMORY",
            ArenaError::ForeignReservation => "FOREIGN_RESERVATION",
            ArenaError::StaleGeneration => "STALE_GENERATION",
            ArenaError::StaleEpoch => "STALE_EPOCH",
            ArenaError::StaleRelocation => "STALE_RELOCATION",
            ArenaError::StaleCheckpoint => "STALE_CHECKPOINT",
            ArenaError::InvalidCheckpoint => "INVALID_CHECKPOINT",
            ArenaError::NoActiveFrame => "NO_ACTIVE_FRAME",
            ArenaError::FrameActive => "FRAME_ACTIVE",
            ArenaError::CommittedReadOnly => "COMMITTED_READ_ONLY",
        }
    }
}

impl fmt::Display for ArenaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for ArenaError {}

/// Element kinds supported by typed allocations and little-endian accessors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ElemKind {
    /// 1-byte unsigned integer.
    U8,
    /// 2-byte little-endian unsigned integer.
    U16,
    /// 4-byte little-endian unsigned integer.
    U32,
    /// 4-byte little-endian IEEE-754 float.
    F32,
    /// 8-byte little-endian IEEE-754 float.
    F64,
}

impl ElemKind {
    /// Width of one element in bytes.
    pub const fn byte_size(self) -> usize {
        match self {
            ElemKind::U8 => 1,
            ElemKind::U16 => 2,
            ElemKind::U32 | ElemKind::F32 => 4,
            ElemKind::F64 => 8,
        }
    }
}

/// A frozen reservation token for a byte range inside one slot.
///
/// Tokens are checked against the issuing arena, generation, relocation epoch
/// and staging epoch on every use. A token that was valid when issued becomes
/// stale after a relocation (`ensure` growth), `reset` / `rewind`,
/// `rollback_frame` (staged tokens) or a later `commit_frame` (previous
/// committed tokens).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reservation {
    arena_id: u64,
    slot: ArenaSlot,
    offset: usize,
    len: usize,
    epoch: u64,
    frame_id: u64,
    generation: u64,
    relocation_epoch: u64,
}

impl Reservation {
    /// Slot this reservation belongs to.
    pub const fn slot(&self) -> ArenaSlot {
        self.slot
    }

    /// Absolute byte offset relative to the logical arena base.
    pub const fn offset(&self) -> usize {
        self.offset
    }

    /// Byte length of the reservation.
    pub const fn len(&self) -> usize {
        self.len
    }

    /// Exclusive end offset (`offset + len`).
    pub const fn end(&self) -> usize {
        self.offset + self.len
    }

    /// Whether the reservation is zero bytes long.
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Arena id of the issuing arena.
    pub const fn arena_id(&self) -> u64 {
        self.arena_id
    }

    /// Generation at issue time.
    pub const fn generation(&self) -> u64 {
        self.generation
    }

    /// Committed or staged epoch this reservation belongs to.
    pub const fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Relocation epoch at issue time.
    pub const fn relocation_epoch(&self) -> u64 {
        self.relocation_epoch
    }
}

/// Snapshot of one slot's layout and usage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SlotInfo {
    /// Slot name.
    pub slot: ArenaSlot,
    /// Absolute byte offset of the slot base in the logical arena.
    pub offset: usize,
    /// Slot capacity in bytes (always a multiple of [`SLOT_ALIGN`]).
    pub capacity: usize,
    /// Bytes used by bump reservations in this slot.
    pub used: usize,
}

/// Result of [`CoreArena::ensure`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EnsureOutcome {
    /// Slot state after the call.
    pub info: SlotInfo,
    /// Whether the backing buffer was reallocated and slots relocated.
    pub relocated: bool,
    /// Relocation epoch after the call.
    pub relocation_epoch: u64,
    /// Total logical arena bytes after the call.
    pub total_bytes: usize,
}

/// Full layout snapshot of all four slots.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ArenaLayout {
    /// Slot base offsets in [`ArenaSlot::ALL`] order.
    pub offsets: [usize; SLOT_COUNT],
    /// Slot capacities in [`ArenaSlot::ALL`] order.
    pub capacities: [usize; SLOT_COUNT],
    /// Slot used bytes in [`ArenaSlot::ALL`] order.
    pub used: [usize; SLOT_COUNT],
    /// Logical arena size (bytes).
    pub total_bytes: usize,
    /// Current relocation epoch.
    pub relocation_epoch: u64,
}

/// Active staging frame descriptor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FrameInfo {
    /// Monotonic frame id used to distinguish staged reservations.
    pub frame_id: u64,
    /// Committed epoch the frame started from.
    pub base_epoch: u64,
    /// Epoch staged reservations are tagged with; becomes committed on commit.
    pub target_epoch: u64,
}

/// Result of [`CoreArena::commit_frame`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CommitInfo {
    /// New committed epoch.
    pub committed_epoch: u64,
    /// Frame that was committed.
    pub frame_id: u64,
    /// Whether any slot grew/relocated while the frame was staged.
    pub relocated: bool,
    /// Relocation epoch after commit.
    pub relocation_epoch: u64,
    /// Total logical arena bytes after commit.
    pub total_bytes: usize,
}

/// Result of [`CoreArena::rollback_frame`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RollbackInfo {
    /// Committed epoch, unchanged by rollback.
    pub committed_epoch: u64,
    /// Frame that was discarded.
    pub discarded_frame_id: u64,
    /// Whether a slot relocation during staging was undone.
    pub restored_layout: bool,
    /// Relocation epoch after rollback.
    pub relocation_epoch: u64,
    /// Total logical arena bytes after rollback.
    pub total_bytes: usize,
}

/// Opaque point-in-time checkpoint of every slot cursor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ArenaCheckpoint {
    arena_id: u64,
    cursors: [usize; SLOT_COUNT],
    generation: u64,
}

impl ArenaCheckpoint {
    /// Generation at which the checkpoint was issued.
    pub const fn generation(&self) -> u64 {
        self.generation
    }

    /// Slot cursors captured by the checkpoint.
    pub const fn cursors(&self) -> [usize; SLOT_COUNT] {
        self.cursors
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct SlotState {
    offset: usize,
    capacity: usize,
    cursor: usize,
}

#[derive(Debug)]
struct SavedStorage {
    storage: Vec<u8>,
    base_shift: usize,
}

#[derive(Debug)]
struct FrameState {
    id: u64,
    base_epoch: u64,
    target_epoch: u64,
    start_slots: [SlotState; SLOT_COUNT],
    start_total_bytes: usize,
    start_relocation_epoch: u64,
    relocated: bool,
    saved: Option<SavedStorage>,
}

/// Single linear-memory byte arena with the four fixed namespace slots.
pub struct CoreArena {
    id: u64,
    storage: Vec<u8>,
    base_shift: usize,
    slots: [SlotState; SLOT_COUNT],
    total_bytes: usize,
    generation: u64,
    committed_epoch: u64,
    relocation_epoch: u64,
    next_frame_id: u64,
    frame: Option<FrameState>,
}

fn validate_align(align: usize) -> Result<(), ArenaError> {
    if align == 0 || !align.is_power_of_two() || align > ARENA_MAX_ALIGN {
        return Err(ArenaError::InvalidAlignment);
    }
    Ok(())
}

fn align_up(value: usize, align: usize) -> Option<usize> {
    let mask = align - 1;
    value.checked_add(mask).map(|v| v & !mask)
}

fn compute_layout(
    capacities: &[usize; SLOT_COUNT],
) -> Result<([usize; SLOT_COUNT], usize), ArenaError> {
    let mut offsets = [0usize; SLOT_COUNT];
    let mut total = 0usize;
    for i in 0..SLOT_COUNT {
        offsets[i] = total;
        total = total
            .checked_add(capacities[i])
            .ok_or(ArenaError::OutOfMemory)?;
        if total > ARENA_MAX_BYTES {
            return Err(ArenaError::OutOfMemory);
        }
    }
    Ok((offsets, total))
}

fn base_shift_for(storage: &[u8]) -> usize {
    let remainder = (storage.as_ptr() as usize) % SLOT_ALIGN;
    if remainder == 0 {
        0
    } else {
        SLOT_ALIGN - remainder
    }
}

fn allocate_storage(total: usize) -> Result<(Vec<u8>, usize), ArenaError> {
    let physical = total
        .checked_add(SLOT_ALIGN)
        .ok_or(ArenaError::OutOfMemory)?;
    let mut storage: Vec<u8> = Vec::new();
    storage
        .try_reserve_exact(physical)
        .map_err(|_| ArenaError::OutOfMemory)?;
    storage.resize(physical, 0);
    let shift = base_shift_for(&storage);
    Ok((storage, shift))
}

impl CoreArena {
    /// Create an empty arena: all four slots at offset 0 with zero capacity.
    ///
    /// `generation` and `committed_epoch` start at `1`; `relocation_epoch`
    /// starts at `0`.
    pub fn new() -> Self {
        let id = NEXT_ARENA_ID.fetch_add(1, Ordering::Relaxed);
        let storage = vec![0u8; SLOT_ALIGN];
        let shift = base_shift_for(&storage);
        Self {
            id,
            storage,
            base_shift: shift,
            slots: [SlotState::default(); SLOT_COUNT],
            total_bytes: 0,
            generation: 1,
            committed_epoch: 1,
            relocation_epoch: 0,
            next_frame_id: 1,
            frame: None,
        }
    }

    /// Arena id (unique per `CoreArena` instance).
    pub fn arena_id(&self) -> u64 {
        self.id
    }

    /// Current generation; bumped by `reset` and `rewind`.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Current committed epoch; bumped by `commit_frame` only.
    pub fn committed_epoch(&self) -> u64 {
        self.committed_epoch
    }

    /// Current relocation epoch; bumped whenever `ensure` changes capacity.
    pub fn relocation_epoch(&self) -> u64 {
        self.relocation_epoch
    }

    /// Logical arena size in bytes (sum of slot capacities, `<= ARENA_MAX_BYTES`).
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    /// Whether a staging frame is active.
    pub fn frame_active(&self) -> bool {
        self.frame.is_some()
    }

    /// Descriptor of the active staging frame, if any.
    pub fn frame_info(&self) -> Option<FrameInfo> {
        self.frame.as_ref().map(|frame| FrameInfo {
            frame_id: frame.id,
            base_epoch: frame.base_epoch,
            target_epoch: frame.target_epoch,
        })
    }

    /// Slot snapshot for `slot`.
    pub fn slot_info(&self, slot: ArenaSlot) -> SlotInfo {
        let state = self.slots[slot.index()];
        SlotInfo {
            slot,
            offset: state.offset,
            capacity: state.capacity,
            used: state.cursor,
        }
    }

    /// Full layout snapshot of all four slots.
    pub fn layout(&self) -> ArenaLayout {
        let mut offsets = [0usize; SLOT_COUNT];
        let mut capacities = [0usize; SLOT_COUNT];
        let mut used = [0usize; SLOT_COUNT];
        for (i, state) in self.slots.iter().enumerate() {
            offsets[i] = state.offset;
            capacities[i] = state.capacity;
            used[i] = state.cursor;
        }
        ArenaLayout {
            offsets,
            capacities,
            used,
            total_bytes: self.total_bytes,
            relocation_epoch: self.relocation_epoch,
        }
    }

    /// Absolute offset of the slot base in the logical arena.
    pub fn slot_offset(&self, slot: ArenaSlot) -> usize {
        self.slots[slot.index()].offset
    }

    /// Slot capacity in bytes.
    pub fn slot_capacity(&self, slot: ArenaSlot) -> usize {
        self.slots[slot.index()].capacity
    }

    /// Bytes used by bump reservations in the slot.
    pub fn slot_used(&self, slot: ArenaSlot) -> usize {
        self.slots[slot.index()].cursor
    }

    /// Pointer to the slot base. Guaranteed [`SLOT_ALIGN`]-aligned and valid
    /// only until the next mutating call (`ensure`, `reserve`, `alloc*`,
    /// `reset`, `rewind`, `commit_frame`, `rollback_frame`).
    pub fn slot_ptr(&self, slot: ArenaSlot) -> *const u8 {
        let start = self.base_shift + self.slots[slot.index()].offset;
        self.storage.as_ptr().wrapping_add(start)
    }

    /// Mutable pointer to the slot base. Same validity rules as
    /// [`CoreArena::slot_ptr`]; writes through a raw pointer bypass the
    /// staging/epoch checks, so callers must keep the layout epoch themselves.
    pub fn slot_ptr_mut(&mut self, slot: ArenaSlot) -> *mut u8 {
        let start = self.base_shift + self.slots[slot.index()].offset;
        self.storage.as_mut_ptr().wrapping_add(start)
    }

    /// Bytes used so far in `slot` (cursor length).
    pub fn slot_used_bytes(&self, slot: ArenaSlot) -> &[u8] {
        let state = self.slots[slot.index()];
        let start = self.base_shift + state.offset;
        &self.storage[start..start + state.cursor]
    }

    /// Whole slot capacity window as bytes.
    pub fn slot_capacity_bytes(&self, slot: ArenaSlot) -> &[u8] {
        let state = self.slots[slot.index()];
        let start = self.base_shift + state.offset;
        &self.storage[start..start + state.capacity]
    }

    /// Grow `slot` so its capacity is at least `min_bytes`.
    ///
    /// Capacity is rounded up to [`SLOT_ALIGN`]. A request that already fits
    /// returns `relocated = false` without touching the layout. Any capacity
    /// change reallocates the backing buffer, copies each slot's used bytes to
    /// its new slot base, bumps [`CoreArena::relocation_epoch`] and invalidates
    /// all existing [`Reservation`] tokens. Requests that would exceed
    /// [`ARENA_MAX_BYTES`] fail with [`ArenaError::OutOfMemory`] and leave the
    /// arena untouched.
    pub fn ensure(
        &mut self,
        slot: ArenaSlot,
        min_bytes: usize,
    ) -> Result<EnsureOutcome, ArenaError> {
        if min_bytes > ARENA_MAX_BYTES {
            return Err(ArenaError::OutOfMemory);
        }
        let aligned_cap = align_up(min_bytes, SLOT_ALIGN).ok_or(ArenaError::OutOfMemory)?;
        let index = slot.index();
        if aligned_cap <= self.slots[index].capacity {
            return Ok(self.ensure_outcome(slot, false));
        }

        let mut new_capacities = [0usize; SLOT_COUNT];
        for (i, state) in self.slots.iter().enumerate() {
            new_capacities[i] = state.capacity;
        }
        new_capacities[index] = aligned_cap;
        let (new_offsets, new_total) = compute_layout(&new_capacities)?;
        let (mut new_storage, new_shift) = allocate_storage(new_total)?;

        let old_shift = self.base_shift;
        for (i, state) in self.slots.iter().enumerate() {
            let used = state.cursor;
            if used == 0 {
                continue;
            }
            let src_start = old_shift + state.offset;
            let dst_start = new_shift + new_offsets[i];
            new_storage[dst_start..dst_start + used]
                .copy_from_slice(&self.storage[src_start..src_start + used]);
        }

        let old_storage = std::mem::replace(&mut self.storage, new_storage);
        self.base_shift = new_shift;
        if let Some(frame) = self.frame.as_mut() {
            frame.relocated = true;
            if frame.saved.is_none() {
                frame.saved = Some(SavedStorage {
                    storage: old_storage,
                    base_shift: old_shift,
                });
            }
        }
        for (i, state) in self.slots.iter_mut().enumerate() {
            state.offset = new_offsets[i];
            state.capacity = new_capacities[i];
        }
        self.total_bytes = new_total;
        self.relocation_epoch = self.relocation_epoch.wrapping_add(1);
        Ok(self.ensure_outcome(slot, true))
    }

    fn ensure_outcome(&self, slot: ArenaSlot, relocated: bool) -> EnsureOutcome {
        EnsureOutcome {
            info: self.slot_info(slot),
            relocated,
            relocation_epoch: self.relocation_epoch,
            total_bytes: self.total_bytes,
        }
    }

    /// Stage `min_bytes` in `slot` at the slot base and return its pointer.
    ///
    /// Resets only `slot`'s cursor: the caller stages a fresh region starting
    /// at the slot base every call, while every other slot keeps its cursor
    /// and staged bytes. Capacity grows via [`CoreArena::ensure`] to the
    /// 64-byte-aligned size (exact align-up growth repacks slots and bumps
    /// [`CoreArena::relocation_epoch`] once). On success the slot cursor
    /// (`used`) is set to `min_bytes` so a later relocation copies the staged
    /// bytes. Requests above [`ARENA_MAX_BYTES`] or the total arena cap fail
    /// closed with [`ArenaError::OutOfMemory`] and leave layout, capacities
    /// and cursors unchanged.
    pub fn stage_ensure(
        &mut self,
        slot: ArenaSlot,
        min_bytes: usize,
    ) -> Result<*mut u8, ArenaError> {
        if min_bytes > ARENA_MAX_BYTES {
            return Err(ArenaError::OutOfMemory);
        }
        self.ensure(slot, min_bytes)?;
        self.slots[slot.index()].cursor = min_bytes;
        Ok(self.slot_ptr_mut(slot))
    }

    /// Reserve `byte_len` bytes in `slot` with [`DEFAULT_RESERVE_ALIGN`].
    pub fn reserve(&mut self, slot: ArenaSlot, byte_len: usize) -> Result<Reservation, ArenaError> {
        self.reserve_aligned(slot, byte_len, DEFAULT_RESERVE_ALIGN)
    }

    /// Reserve `byte_len` bytes in `slot` aligned up to `align`.
    ///
    /// `align` must be a power of two in `[1, ARENA_MAX_ALIGN]`
    /// (`ARENA_MAX_ALIGN == SLOT_ALIGN == 64`; larger alignments are
    /// rejected fail-closed because the backing store guarantees only
    /// 64-byte alignment). The cursor
    /// advances over any alignment padding; on any error the cursor and
    /// layout are unchanged. Zero-length reservations are allowed and only
    /// advance the cursor to the aligned position.
    pub fn reserve_aligned(
        &mut self,
        slot: ArenaSlot,
        byte_len: usize,
        align: usize,
    ) -> Result<Reservation, ArenaError> {
        validate_align(align)?;
        if byte_len > ARENA_MAX_BYTES {
            return Err(ArenaError::OutOfMemory);
        }
        let index = slot.index();
        let state = self.slots[index];
        let aligned_rel = align_up(state.cursor, align).ok_or(ArenaError::OutOfMemory)?;
        let end_rel = aligned_rel
            .checked_add(byte_len)
            .ok_or(ArenaError::OutOfMemory)?;
        if end_rel > state.capacity {
            return Err(ArenaError::OutOfMemory);
        }
        let abs = state
            .offset
            .checked_add(aligned_rel)
            .ok_or(ArenaError::OutOfMemory)?;
        let abs_end = abs.checked_add(byte_len).ok_or(ArenaError::OutOfMemory)?;
        if abs_end > self.total_bytes || abs_end > ARENA_MAX_BYTES {
            return Err(ArenaError::OutOfMemory);
        }
        self.slots[index].cursor = end_rel;
        Ok(self.make_reservation(slot, abs, byte_len))
    }

    /// Allocate `count` elements of `kind` with natural element alignment.
    pub fn alloc(
        &mut self,
        slot: ArenaSlot,
        kind: ElemKind,
        count: usize,
    ) -> Result<Reservation, ArenaError> {
        self.alloc_aligned(slot, kind, count, kind.byte_size())
    }

    /// Allocate `count` elements of `kind` aligned up to `align`
    /// (fail-closed `align <= ARENA_MAX_ALIGN == SLOT_ALIGN == 64`).
    ///
    /// The resulting reservation offset and byte length are both multiples of
    /// the element size; otherwise the call fails with
    /// [`ArenaError::Misaligned`] without moving the cursor.
    pub fn alloc_aligned(
        &mut self,
        slot: ArenaSlot,
        kind: ElemKind,
        count: usize,
        align: usize,
    ) -> Result<Reservation, ArenaError> {
        validate_align(align)?;
        let elem = kind.byte_size();
        let byte_len = count.checked_mul(elem).ok_or(ArenaError::OutOfMemory)?;
        if byte_len > ARENA_MAX_BYTES {
            return Err(ArenaError::OutOfMemory);
        }
        let index = slot.index();
        let state = self.slots[index];
        let aligned_rel = align_up(state.cursor, align).ok_or(ArenaError::OutOfMemory)?;
        let abs = state
            .offset
            .checked_add(aligned_rel)
            .ok_or(ArenaError::OutOfMemory)?;
        if abs % elem != 0 || byte_len % elem != 0 {
            return Err(ArenaError::Misaligned);
        }
        let end_rel = aligned_rel
            .checked_add(byte_len)
            .ok_or(ArenaError::OutOfMemory)?;
        if end_rel > state.capacity {
            return Err(ArenaError::OutOfMemory);
        }
        let abs_end = abs.checked_add(byte_len).ok_or(ArenaError::OutOfMemory)?;
        if abs_end > self.total_bytes || abs_end > ARENA_MAX_BYTES {
            return Err(ArenaError::OutOfMemory);
        }
        self.slots[index].cursor = end_rel;
        Ok(self.make_reservation(slot, abs, byte_len))
    }

    /// Allocate `count` u8 elements.
    pub fn alloc_u8(&mut self, slot: ArenaSlot, count: usize) -> Result<Reservation, ArenaError> {
        self.alloc(slot, ElemKind::U8, count)
    }

    /// Allocate `count` u16 elements.
    pub fn alloc_u16(&mut self, slot: ArenaSlot, count: usize) -> Result<Reservation, ArenaError> {
        self.alloc(slot, ElemKind::U16, count)
    }

    /// Allocate `count` u32 elements.
    pub fn alloc_u32(&mut self, slot: ArenaSlot, count: usize) -> Result<Reservation, ArenaError> {
        self.alloc(slot, ElemKind::U32, count)
    }

    /// Allocate `count` f32 elements.
    pub fn alloc_f32(&mut self, slot: ArenaSlot, count: usize) -> Result<Reservation, ArenaError> {
        self.alloc(slot, ElemKind::F32, count)
    }

    /// Allocate `count` f64 elements.
    pub fn alloc_f64(&mut self, slot: ArenaSlot, count: usize) -> Result<Reservation, ArenaError> {
        self.alloc(slot, ElemKind::F64, count)
    }

    fn make_reservation(&self, slot: ArenaSlot, offset: usize, len: usize) -> Reservation {
        let (epoch, frame_id) = match self.frame.as_ref() {
            Some(frame) => (frame.target_epoch, frame.id),
            None => (self.committed_epoch, 0),
        };
        Reservation {
            arena_id: self.id,
            slot,
            offset,
            len,
            epoch,
            frame_id,
            generation: self.generation,
            relocation_epoch: self.relocation_epoch,
        }
    }

    fn validate_reservation(
        &self,
        reservation: &Reservation,
        writing: bool,
    ) -> Result<(), ArenaError> {
        if reservation.arena_id != self.id {
            return Err(ArenaError::ForeignReservation);
        }
        if reservation.generation != self.generation {
            return Err(ArenaError::StaleGeneration);
        }
        let staged = match self.frame.as_ref() {
            Some(frame) => {
                if reservation.epoch == self.committed_epoch {
                    false
                } else if reservation.epoch == frame.target_epoch
                    && reservation.frame_id == frame.id
                {
                    true
                } else {
                    return Err(ArenaError::StaleEpoch);
                }
            }
            None => {
                if reservation.epoch != self.committed_epoch {
                    return Err(ArenaError::StaleEpoch);
                }
                false
            }
        };
        if reservation.relocation_epoch != self.relocation_epoch {
            return Err(ArenaError::StaleRelocation);
        }
        if writing && self.frame.is_some() && !staged {
            return Err(ArenaError::CommittedReadOnly);
        }
        let state = &self.slots[reservation.slot.index()];
        let end = reservation
            .offset
            .checked_add(reservation.len)
            .ok_or(ArenaError::Bounds)?;
        let slot_end = state
            .offset
            .checked_add(state.capacity)
            .ok_or(ArenaError::Bounds)?;
        if reservation.offset < state.offset || end > slot_end || end > self.total_bytes {
            return Err(ArenaError::Bounds);
        }
        Ok(())
    }

    fn element_position(
        &self,
        reservation: &Reservation,
        index: usize,
        elem_size: usize,
        writing: bool,
    ) -> Result<usize, ArenaError> {
        self.validate_reservation(reservation, writing)?;
        if elem_size > 1
            && (reservation.offset % elem_size != 0 || reservation.len % elem_size != 0)
        {
            return Err(ArenaError::Misaligned);
        }
        let byte_off = index.checked_mul(elem_size).ok_or(ArenaError::Bounds)?;
        let end = byte_off.checked_add(elem_size).ok_or(ArenaError::Bounds)?;
        if end > reservation.len {
            return Err(ArenaError::Bounds);
        }
        let abs = reservation
            .offset
            .checked_add(byte_off)
            .ok_or(ArenaError::Bounds)?;
        let pos = self.base_shift + abs;
        if pos + elem_size > self.storage.len() {
            return Err(ArenaError::Bounds);
        }
        Ok(pos)
    }

    /// Read the full reservation as a byte slice.
    pub fn read_bytes(&self, reservation: &Reservation) -> Result<&[u8], ArenaError> {
        self.validate_reservation(reservation, false)?;
        let start = self.base_shift + reservation.offset;
        Ok(&self.storage[start..start + reservation.len])
    }

    /// Write `data` into the reservation prefix. `data.len()` must not exceed
    /// the reservation length; on failure nothing is written.
    pub fn write_bytes(
        &mut self,
        reservation: &Reservation,
        data: &[u8],
    ) -> Result<(), ArenaError> {
        self.validate_reservation(reservation, true)?;
        if data.len() > reservation.len {
            return Err(ArenaError::Bounds);
        }
        let start = self.base_shift + reservation.offset;
        self.storage[start..start + data.len()].copy_from_slice(data);
        Ok(())
    }

    /// Read one little-endian u8 element.
    pub fn read_u8(&self, reservation: &Reservation, index: usize) -> Result<u8, ArenaError> {
        let pos = self.element_position(reservation, index, 1, false)?;
        Ok(self.storage[pos])
    }

    /// Write one u8 element.
    pub fn write_u8(
        &mut self,
        reservation: &Reservation,
        index: usize,
        value: u8,
    ) -> Result<(), ArenaError> {
        let pos = self.element_position(reservation, index, 1, true)?;
        self.storage[pos] = value;
        Ok(())
    }

    /// Read one little-endian u16 element.
    pub fn read_u16(&self, reservation: &Reservation, index: usize) -> Result<u16, ArenaError> {
        let pos = self.element_position(reservation, index, 2, false)?;
        Ok(u16::from_le_bytes([
            self.storage[pos],
            self.storage[pos + 1],
        ]))
    }

    /// Write one little-endian u16 element.
    pub fn write_u16(
        &mut self,
        reservation: &Reservation,
        index: usize,
        value: u16,
    ) -> Result<(), ArenaError> {
        let pos = self.element_position(reservation, index, 2, true)?;
        self.storage[pos..pos + 2].copy_from_slice(&value.to_le_bytes());
        Ok(())
    }

    /// Read one little-endian u32 element.
    pub fn read_u32(&self, reservation: &Reservation, index: usize) -> Result<u32, ArenaError> {
        let pos = self.element_position(reservation, index, 4, false)?;
        Ok(u32::from_le_bytes([
            self.storage[pos],
            self.storage[pos + 1],
            self.storage[pos + 2],
            self.storage[pos + 3],
        ]))
    }

    /// Write one little-endian u32 element.
    pub fn write_u32(
        &mut self,
        reservation: &Reservation,
        index: usize,
        value: u32,
    ) -> Result<(), ArenaError> {
        let pos = self.element_position(reservation, index, 4, true)?;
        self.storage[pos..pos + 4].copy_from_slice(&value.to_le_bytes());
        Ok(())
    }

    /// Read one little-endian f32 element.
    pub fn read_f32(&self, reservation: &Reservation, index: usize) -> Result<f32, ArenaError> {
        Ok(f32::from_bits(self.read_u32(reservation, index)?))
    }

    /// Write one little-endian f32 element.
    pub fn write_f32(
        &mut self,
        reservation: &Reservation,
        index: usize,
        value: f32,
    ) -> Result<(), ArenaError> {
        self.write_u32(reservation, index, value.to_bits())
    }

    /// Read one little-endian f64 element.
    pub fn read_f64(&self, reservation: &Reservation, index: usize) -> Result<f64, ArenaError> {
        let pos = self.element_position(reservation, index, 8, false)?;
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&self.storage[pos..pos + 8]);
        Ok(f64::from_bits(u64::from_le_bytes(bytes)))
    }

    /// Write one little-endian f64 element.
    pub fn write_f64(
        &mut self,
        reservation: &Reservation,
        index: usize,
        value: f64,
    ) -> Result<(), ArenaError> {
        let pos = self.element_position(reservation, index, 8, true)?;
        self.storage[pos..pos + 8].copy_from_slice(&value.to_bits().to_le_bytes());
        Ok(())
    }

    /// Validate an absolute logical span inside `slot` and its `align`-byte
    /// offset alignment (fail-closed `align <= ARENA_MAX_ALIGN`).
    pub fn validate_span(
        &self,
        slot: ArenaSlot,
        offset: usize,
        len: usize,
        align: usize,
    ) -> Result<(), ArenaError> {
        validate_align(align)?;
        if align > 1 && offset % align != 0 {
            return Err(ArenaError::Misaligned);
        }
        self.validate_span_bounds(slot, offset, len)
    }

    /// Validate that `[ptr, ptr + len)` lies inside `slot` and that `ptr` is
    /// `align`-byte aligned (fail-closed `align <= ARENA_MAX_ALIGN`;
    /// [`CoreArena::slot_ptr`] guarantees only `SLOT_ALIGN` = 64-byte
    /// alignment). Returns the absolute logical offset from the
    /// arena base. Rejects stale pointers from before a relocation because
    /// they no longer fall inside the current slot window.
    pub fn validate_pointer(
        &self,
        slot: ArenaSlot,
        ptr: *const u8,
        len: usize,
        align: usize,
    ) -> Result<usize, ArenaError> {
        validate_align(align)?;
        let addr = ptr as usize;
        if align > 1 && addr % align != 0 {
            return Err(ArenaError::Misaligned);
        }
        let base = self.storage.as_ptr() as usize + self.base_shift;
        let offset = addr.checked_sub(base).ok_or(ArenaError::Bounds)?;
        self.validate_span_bounds(slot, offset, len)?;
        Ok(offset)
    }

    fn validate_span_bounds(
        &self,
        slot: ArenaSlot,
        offset: usize,
        len: usize,
    ) -> Result<(), ArenaError> {
        let state = &self.slots[slot.index()];
        let end = offset.checked_add(len).ok_or(ArenaError::Bounds)?;
        let slot_end = state
            .offset
            .checked_add(state.capacity)
            .ok_or(ArenaError::Bounds)?;
        if offset < state.offset || end > slot_end || end > self.total_bytes {
            return Err(ArenaError::Bounds);
        }
        Ok(())
    }

    /// Open an atomic staging frame. No nested frames are allowed.
    pub fn begin_frame(&mut self) -> Result<FrameInfo, ArenaError> {
        if self.frame.is_some() {
            return Err(ArenaError::FrameActive);
        }
        let frame_id = self.next_frame_id;
        self.next_frame_id = self.next_frame_id.wrapping_add(1);
        let base_epoch = self.committed_epoch;
        let target_epoch = base_epoch.wrapping_add(1);
        self.frame = Some(FrameState {
            id: frame_id,
            base_epoch,
            target_epoch,
            start_slots: self.slots,
            start_total_bytes: self.total_bytes,
            start_relocation_epoch: self.relocation_epoch,
            relocated: false,
            saved: None,
        });
        Ok(FrameInfo {
            frame_id,
            base_epoch,
            target_epoch,
        })
    }

    /// Atomically publish the active staging frame as the new committed epoch.
    ///
    /// Staged reservations become committed and remain valid; reservations
    /// from the previously committed epoch become stale.
    pub fn commit_frame(&mut self) -> Result<CommitInfo, ArenaError> {
        let frame = self.frame.take().ok_or(ArenaError::NoActiveFrame)?;
        self.committed_epoch = frame.target_epoch;
        Ok(CommitInfo {
            committed_epoch: self.committed_epoch,
            frame_id: frame.id,
            relocated: frame.relocated,
            relocation_epoch: self.relocation_epoch,
            total_bytes: self.total_bytes,
        })
    }

    /// Discard the active staging frame and restore the pre-frame state.
    ///
    /// Restores slot capacities, offsets, cursors, total size, relocation
    /// epoch and (when growth relocated slots) the original backing bytes.
    /// All staged reservations become stale; committed reservations from the
    /// current committed epoch remain valid.
    pub fn rollback_frame(&mut self) -> Result<RollbackInfo, ArenaError> {
        let frame = self.frame.take().ok_or(ArenaError::NoActiveFrame)?;
        let restored_layout = frame.relocated;
        self.slots = frame.start_slots;
        self.total_bytes = frame.start_total_bytes;
        self.relocation_epoch = frame.start_relocation_epoch;
        if let Some(saved) = frame.saved {
            self.storage = saved.storage;
            self.base_shift = saved.base_shift;
        }
        Ok(RollbackInfo {
            committed_epoch: self.committed_epoch,
            discarded_frame_id: frame.id,
            restored_layout,
            relocation_epoch: self.relocation_epoch,
            total_bytes: self.total_bytes,
        })
    }

    /// Checkpoint every slot cursor. Forbidden while a staging frame is open.
    pub fn mark(&self) -> Result<ArenaCheckpoint, ArenaError> {
        if self.frame.is_some() {
            return Err(ArenaError::FrameActive);
        }
        let mut cursors = [0usize; SLOT_COUNT];
        for (i, state) in self.slots.iter().enumerate() {
            cursors[i] = state.cursor;
        }
        Ok(ArenaCheckpoint {
            arena_id: self.id,
            cursors,
            generation: self.generation,
        })
    }

    /// Rewind every slot cursor to a checkpoint and start a new generation.
    ///
    /// The checkpoint is single-use: the generation bump makes it stale for
    /// later calls. All existing reservations become
    /// [`ArenaError::StaleGeneration`]. Returns the new generation.
    pub fn rewind(&mut self, checkpoint: ArenaCheckpoint) -> Result<u64, ArenaError> {
        if self.frame.is_some() {
            return Err(ArenaError::FrameActive);
        }
        if checkpoint.arena_id != self.id {
            return Err(ArenaError::InvalidCheckpoint);
        }
        if checkpoint.generation != self.generation {
            return Err(ArenaError::StaleCheckpoint);
        }
        for (i, state) in self.slots.iter().enumerate() {
            if checkpoint.cursors[i] > state.cursor || checkpoint.cursors[i] > state.capacity {
                return Err(ArenaError::InvalidCheckpoint);
            }
        }
        for (i, state) in self.slots.iter_mut().enumerate() {
            state.cursor = checkpoint.cursors[i];
        }
        self.generation = self.generation.wrapping_add(1);
        Ok(self.generation)
    }

    /// Reset every slot cursor to zero and start a new generation. Capacities
    /// and layout are retained; all existing reservations become
    /// [`ArenaError::StaleGeneration`]. Forbidden while a staging frame is
    /// open. Returns the new generation.
    pub fn reset(&mut self) -> Result<u64, ArenaError> {
        if self.frame.is_some() {
            return Err(ArenaError::FrameActive);
        }
        for state in self.slots.iter_mut() {
            state.cursor = 0;
        }
        self.generation = self.generation.wrapping_add(1);
        Ok(self.generation)
    }
}

impl Default for CoreArena {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Debug for CoreArena {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CoreArena")
            .field("id", &self.id)
            .field("total_bytes", &self.total_bytes)
            .field("generation", &self.generation)
            .field("committed_epoch", &self.committed_epoch)
            .field("relocation_epoch", &self.relocation_epoch)
            .field("frame_active", &self.frame.is_some())
            .field("slots", &self.slots)
            .finish()
    }
}

thread_local! {
    static SINGLETON: RefCell<Option<CoreArena>> = const { RefCell::new(None) };
}

fn with_singleton<R>(f: impl FnOnce(&mut CoreArena) -> R) -> R {
    SINGLETON.with(|cell| {
        let mut guard = cell.borrow_mut();
        let arena = guard.get_or_insert_with(CoreArena::new);
        f(arena)
    })
}

/// Ensure the shared thread-local arena can stage `min_bytes` in `slot`,
/// resetting only that slot's cursor, and return the slot base pointer.
///
/// Equivalent to [`CoreArena::stage_ensure`] on the per-thread singleton
/// backing store shared by every namespace linked against `audit-arena`.
/// Fails closed with [`ArenaError::OutOfMemory`] when `min_bytes` or the
/// resulting total layout exceeds [`ARENA_MAX_BYTES`] (64 MiB), leaving the
/// layout, capacities and cursors unchanged.
pub fn stage_ensure(slot: ArenaSlot, min_bytes: usize) -> Result<*mut u8, ArenaError> {
    with_singleton(|arena| arena.stage_ensure(slot, min_bytes))
}

/// Base pointer of `slot` in the shared thread-local arena.
///
/// The pointer is [`SLOT_ALIGN`]-aligned and valid only until the next
/// mutating singleton call (`stage_ensure`). Callers must gate reads/writes
/// on [`capacity`] > 0.
pub fn ptr(slot: ArenaSlot) -> *mut u8 {
    with_singleton(|arena| arena.slot_ptr_mut(slot))
}

/// Byte capacity of `slot` in the shared thread-local arena.
pub fn capacity(slot: ArenaSlot) -> usize {
    with_singleton(|arena| arena.slot_capacity(slot))
}

/// Total logical bytes across all four slots in the shared thread-local arena.
pub fn total_bytes() -> usize {
    with_singleton(|arena| arena.total_bytes())
}

/// Full layout snapshot of the shared thread-local arena.
pub fn slot_layout() -> ArenaLayout {
    with_singleton(|arena| arena.layout())
}

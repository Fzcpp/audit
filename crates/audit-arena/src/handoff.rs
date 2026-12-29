//! Stage 5 cross-kernel handoff segment registry (M218 plan S5-0, M230).
//!
//! A thread-local, fixed-capacity registry of read-only, typed descriptors for
//! session-owned heap outputs (style rows, UST1 side bytes, layout tables,
//! font advances, ...). Producer kernels register an existing heap buffer as a
//! segment under a fresh monotonic id; consumer kernels resolve that id inside
//! one call and borrow the producer slice directly (single copy into their own
//! persistent state, no JS round-trip and no intermediate FFI buffer).
//!
//! Storage is deliberately **not** arena-slot sub-allocation: the four
//! [`crate::ArenaSlot`] slots remain per-frame namespace input staging (4
//! slots, 64 B align, 0 min capacity, 64 MiB cap unchanged), while handoff
//! segments point at stable session-owned `Vec` allocations in the same
//! linear memory.
//!
//! # Protocol
//!
//! - Fixed [`HANDOFF_MAX_SEGMENTS`] (64) live segments; table full fails
//!   closed with [`SegmentError::TableFullOrOom`] and evicts no live entry.
//! - Ids are 1-based, strictly monotonic and never reused. Id `0` is invalid;
//!   wrapping past `u32::MAX` fails closed.
//! - [`SegmentDesc`] is exactly 32 bytes: 8 little-endian `u32` words in the
//!   order `id, kind, slot, owner_handle, owner_generation, ptr, len, align`.
//!   `ptr` is the linear-memory byte offset (`0` when `len == 0`); `align` is
//!   the declared element alignment in `1..=64` ([`HANDOFF_MAX_ALIGN`]),
//!   power of two, and `> 64` fails closed.
//! - Owner identity is `(slot, owner_ns, owner_handle)`. `owner_ns` is the
//!   handle namespace (`OWNER_NS_FONT..=OWNER_NS_RENDER`). `owner_handle == 0`
//!   is accepted only for the font global engine (`Font` slot +
//!   [`OWNER_NS_FONT`]).
//! - Publishing for an owner with a newer `owner_generation` marks all prior
//!   live segments of that owner stale (`STALE_GENERATION`); publishing the
//!   same generation and kind replaces the prior segment of that kind; a
//!   publish with an older generation than a live segment of the same owner
//!   fails closed with [`SegmentError::StaleGeneration`].
//!   [`invalidate_owner`] marks the owner's live segments stale
//!   (`STALE_GENERATION`); [`invalidate_all`] marks every live segment of a
//!   slot stale (`STALE_EPOCH`). Invalidations and releases are done by the
//!   producer before mutating or freeing its backing buffer.
//! - [`publish_batch`] publishes several segments atomically (multi-kind
//!   replace). All specs are validated first with the same static rules and
//!   error order as [`publish`]; all specs of one owner must share one
//!   `owner_generation` (mixed generations fail closed with
//!   [`SegmentError::StaleGeneration`]) and duplicate kinds for one owner in
//!   one batch fail closed with [`SegmentError::InvalidArgument`]. A batch
//!   generation older than a live segment of the same owner fails closed with
//!   [`SegmentError::StaleGeneration`]. Capacity is checked across the whole
//!   batch with every prior live segment of the batch's owners counted as
//!   reclaimed; on success all prior live segments of those owners are retired
//!   (`STALE_GENERATION`, unless their slot is directly recycled) and every
//!   new segment becomes live in spec order with consecutive ids. Any error
//!   leaves entries, ids and epoch untouched; a successful non-empty batch
//!   bumps the epoch once and an empty batch is a no-op.
//! - [`release`] is single-use: it frees a live entry, after which `resolve` /
//!   `desc` / a second `release` report [`SegmentError::InvalidId`].
//!
//! # Borrowing contract
//!
//! [`resolve`] returns a slice borrowed from the producer's buffer, not from
//! registry storage. The slice is only valid while the producer keeps the
//! buffer alive and unmutated; producers must call [`invalidate_owner`] before
//! mutating or freeing an output buffer and consumers must copy the bytes
//! once into their own storage inside the call rather than retaining the
//! slice after returning. Zero-length segments never dereference `ptr`.

use std::cell::RefCell;
use std::fmt;

use crate::ArenaSlot;

/// Maximum number of live handoff segments in one thread-local registry.
pub const HANDOFF_MAX_SEGMENTS: usize = 64;

/// Serialized size of [`SegmentDesc`] in bytes (8 x LE `u32`).
pub const SEGMENT_DESC_BYTES: usize = 32;

/// Largest accepted segment element alignment in bytes.
pub const HANDOFF_MAX_ALIGN: u32 = 64;

/// Segment kind: 128-word style rows (`STYLE_ROWS`, 512 B each, align 4).
pub const KIND_STYLE_ROWS: u32 = 1;
/// Segment kind: style UST1 side-table stream (`STYLE_UST1`, align 4).
pub const KIND_STYLE_UST1: u32 = 2;
/// Segment kind: layout row table (`LAYOUT_ROWS`).
pub const KIND_LAYOUT_ROWS: u32 = 3;
/// Segment kind: layout line table (`LAYOUT_LINES`).
pub const KIND_LAYOUT_LINES: u32 = 4;
/// Segment kind: layout glyph table (`LAYOUT_GLYPHS`).
pub const KIND_LAYOUT_GLYPHS: u32 = 5;
/// Segment kind: layout text output (`LAYOUT_TEXT_OUT`).
pub const KIND_LAYOUT_TEXT_OUT: u32 = 6;
/// Segment kind: font advance table (`FONT_ADVANCES`, f32 align 4).
pub const KIND_FONT_ADVANCES: u32 = 7;
/// Segment kind: layout sticky table (`LAYOUT_STICKY`).
pub const KIND_LAYOUT_STICKY: u32 = 8;
/// Segment kind: layout pseudo table (`LAYOUT_PSEUDO`).
pub const KIND_LAYOUT_PSEUDO: u32 = 9;
/// Segment kind: layout clip words (`LAYOUT_CLIP_WORDS`).
pub const KIND_LAYOUT_CLIP_WORDS: u32 = 10;
/// Segment kind: layout tree links (`LAYOUT_TREE_LINKS`, 12 u32 = 48 B rows).
pub const KIND_LAYOUT_TREE_LINKS: u32 = 11;
/// Segment kind: layout children CSR (`LAYOUT_CHILDREN`, u32 CSR).
pub const KIND_LAYOUT_CHILDREN: u32 = 12;

/// First valid segment kind.
pub const KIND_MIN: u32 = KIND_STYLE_ROWS;
/// Last valid segment kind.
pub const KIND_MAX: u32 = KIND_LAYOUT_CHILDREN;

/// Owner namespace: font shaper (`Font` slot).
pub const OWNER_NS_FONT: u32 = 0;
/// Owner namespace: style kernel (`Style` slot).
pub const OWNER_NS_STYLE: u32 = 1;
/// Owner namespace: layout kernel (`Layout` slot).
pub const OWNER_NS_LAYOUT: u32 = 2;
/// Owner namespace: render-plan kernel (`Render` slot).
pub const OWNER_NS_RENDER: u32 = 3;
/// Number of valid owner namespaces.
pub const OWNER_NS_COUNT: u32 = 4;

/// Stable segment error codes (u32 values fixed by the Stage 5 ABI plan).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u32)]
pub enum SegmentError {
    /// Success (`0`).
    Ok = 0,
    /// Unknown, zero, released or out-of-thread segment id (`1`).
    InvalidId = 1,
    /// Requested kind does not match the segment descriptor (`2`).
    KindMismatch = 2,
    /// Requested expected length does not match the descriptor length (`3`).
    LenMismatch = 3,
    /// Alignment is not a power of two in `1..=64`, the pointer is not
    /// aligned to the declared alignment, or the segment does not satisfy the
    /// requested alignment (`4`).
    Misaligned = 4,
    /// The segment belongs to a superseded or invalidated owner generation
    /// (`5`).
    StaleGeneration = 5,
    /// The segment was invalidated with its slot (`invalidate_all`) (`6`).
    StaleEpoch = 6,
    /// The 64-entry table has no room for a live segment, the id sequence is
    /// exhausted, or allocation failed (`7`).
    TableFullOrOom = 7,
    /// Owner namespace or owner handle is not valid for the slot (`8`).
    InvalidOwner = 8,
    /// Invalid argument (slot kind, length/pointer inconsistency, ...) (`9`).
    InvalidArgument = 9,
    /// Protocol operation is not supported (`10`); reserved by the Stage 5
    /// ABI plan for features that are not enabled yet.
    Unsupported = 10,
}

impl SegmentError {
    /// Stable numeric code (`0..=10`) for ABI mapping.
    pub const fn code(self) -> u32 {
        self as u32
    }

    /// Parse a stable numeric code back into a [`SegmentError`].
    pub const fn from_code(code: u32) -> Option<SegmentError> {
        Some(match code {
            0 => SegmentError::Ok,
            1 => SegmentError::InvalidId,
            2 => SegmentError::KindMismatch,
            3 => SegmentError::LenMismatch,
            4 => SegmentError::Misaligned,
            5 => SegmentError::StaleGeneration,
            6 => SegmentError::StaleEpoch,
            7 => SegmentError::TableFullOrOom,
            8 => SegmentError::InvalidOwner,
            9 => SegmentError::InvalidArgument,
            10 => SegmentError::Unsupported,
            _ => return None,
        })
    }

    /// Stable uppercase code string.
    pub const fn as_str(self) -> &'static str {
        match self {
            SegmentError::Ok => "OK",
            SegmentError::InvalidId => "INVALID_ID",
            SegmentError::KindMismatch => "KIND_MISMATCH",
            SegmentError::LenMismatch => "LEN_MISMATCH",
            SegmentError::Misaligned => "MISALIGNED",
            SegmentError::StaleGeneration => "STALE_GENERATION",
            SegmentError::StaleEpoch => "STALE_EPOCH",
            SegmentError::TableFullOrOom => "TABLE_FULL_OR_OOM",
            SegmentError::InvalidOwner => "INVALID_OWNER",
            SegmentError::InvalidArgument => "INVALID_ARGUMENT",
            SegmentError::Unsupported => "UNSUPPORTED",
        }
    }
}

impl fmt::Display for SegmentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for SegmentError {}

/// 32-byte handoff segment descriptor (`8 x LE u32`, `#[repr(C)]`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(C)]
pub struct SegmentDesc {
    /// 1-based monotonic segment id (never reused; `0` invalid).
    pub id: u32,
    /// Segment kind (`KIND_STYLE_ROWS..=KIND_LAYOUT_CHILDREN`).
    pub kind: u32,
    /// Producer slot index (`0` Font, `1` Style, `2` Layout, `3` Render).
    pub slot: u32,
    /// Producer session handle (`0` for the font global engine).
    pub owner_handle: u32,
    /// Producer output/session generation.
    pub owner_generation: u32,
    /// Linear-memory byte offset of the segment (`0` when `len == 0`).
    pub ptr: u32,
    /// Segment length in bytes (`0` allowed).
    pub len: u32,
    /// Declared element alignment in `1..=64` (power of two).
    pub align: u32,
}

impl SegmentDesc {
    /// Serialize the descriptor as 32 little-endian bytes in field order.
    pub fn to_le_bytes(self) -> [u8; SEGMENT_DESC_BYTES] {
        let mut out = [0u8; SEGMENT_DESC_BYTES];
        let words = [
            self.id,
            self.kind,
            self.slot,
            self.owner_handle,
            self.owner_generation,
            self.ptr,
            self.len,
            self.align,
        ];
        for (i, word) in words.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_le_bytes());
        }
        out
    }

    /// Deserialize a descriptor from 32 little-endian bytes in field order.
    pub fn from_le_bytes(bytes: [u8; SEGMENT_DESC_BYTES]) -> SegmentDesc {
        let mut words = [0u32; 8];
        for (i, word) in words.iter_mut().enumerate() {
            let mut raw = [0u8; 4];
            raw.copy_from_slice(&bytes[i * 4..i * 4 + 4]);
            *word = u32::from_le_bytes(raw);
        }
        SegmentDesc {
            id: words[0],
            kind: words[1],
            slot: words[2],
            owner_handle: words[3],
            owner_generation: words[4],
            ptr: words[5],
            len: words[6],
            align: words[7],
        }
    }

    /// Producer slot as an [`ArenaSlot`], or `None` when out of range.
    pub const fn slot_enum(self) -> Option<ArenaSlot> {
        ArenaSlot::from_index(self.slot as usize)
    }
}

/// Input specification for one segment published via [`publish_batch`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SegmentSpec {
    /// Producer slot (`ArenaSlot::Font..=ArenaSlot::Render`).
    pub slot: ArenaSlot,
    /// Owner handle namespace (`OWNER_NS_FONT..=OWNER_NS_RENDER`).
    pub owner_ns: u32,
    /// Producer session handle (`0` only for the font global engine).
    pub owner_handle: u32,
    /// Producer output/session generation.
    pub owner_generation: u32,
    /// Segment kind (`KIND_STYLE_ROWS..=KIND_LAYOUT_CHILDREN`).
    pub kind: u32,
    /// Pointer to the session-owned buffer (`null` when `len == 0`).
    pub ptr: *const u8,
    /// Segment length in bytes (`0` allowed).
    pub len: u32,
    /// Declared element alignment in `1..=64` (power of two).
    pub align: u32,
}

impl SegmentSpec {
    /// Construct a spec with the same positional argument order as [`publish`].
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        slot: ArenaSlot,
        owner_ns: u32,
        owner_handle: u32,
        owner_generation: u32,
        kind: u32,
        ptr: *const u8,
        len: u32,
        align: u32,
    ) -> SegmentSpec {
        SegmentSpec {
            slot,
            owner_ns,
            owner_handle,
            owner_generation,
            kind,
            ptr,
            len,
            align,
        }
    }
}

/// Stable uppercase name for a segment kind, or `"UNKNOWN"`.
pub const fn kind_name(kind: u32) -> &'static str {
    match kind {
        KIND_STYLE_ROWS => "STYLE_ROWS",
        KIND_STYLE_UST1 => "STYLE_UST1",
        KIND_LAYOUT_ROWS => "LAYOUT_ROWS",
        KIND_LAYOUT_LINES => "LAYOUT_LINES",
        KIND_LAYOUT_GLYPHS => "LAYOUT_GLYPHS",
        KIND_LAYOUT_TEXT_OUT => "LAYOUT_TEXT_OUT",
        KIND_FONT_ADVANCES => "FONT_ADVANCES",
        KIND_LAYOUT_STICKY => "LAYOUT_STICKY",
        KIND_LAYOUT_PSEUDO => "LAYOUT_PSEUDO",
        KIND_LAYOUT_CLIP_WORDS => "LAYOUT_CLIP_WORDS",
        KIND_LAYOUT_TREE_LINKS => "LAYOUT_TREE_LINKS",
        KIND_LAYOUT_CHILDREN => "LAYOUT_CHILDREN",
        _ => "UNKNOWN",
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct OwnerKey {
    slot: u32,
    owner_ns: u32,
    owner_handle: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EntryState {
    Live,
    Stale(SegmentError),
}

#[derive(Clone, Copy)]
struct Entry {
    desc: SegmentDesc,
    owner_ns: u32,
    host_ptr: usize,
    state: EntryState,
}

struct Registry {
    entries: [Option<Entry>; HANDOFF_MAX_SEGMENTS],
    next_id: u32,
    epoch: u32,
}

impl Registry {
    const fn new() -> Self {
        Self {
            entries: [None; HANDOFF_MAX_SEGMENTS],
            next_id: 1,
            epoch: 0,
        }
    }

    fn find_index(&self, id: u32) -> Option<usize> {
        self.entries
            .iter()
            .position(|item| matches!(item, Some(entry) if entry.desc.id == id))
    }

    fn lookup_live(&self, id: u32) -> Result<&Entry, SegmentError> {
        if id == 0 {
            return Err(SegmentError::InvalidId);
        }
        let entry = self
            .entries
            .iter()
            .filter_map(|item| item.as_ref())
            .find(|entry| entry.desc.id == id)
            .ok_or(SegmentError::InvalidId)?;
        match entry.state {
            EntryState::Live => Ok(entry),
            EntryState::Stale(err) => Err(err),
        }
    }

    fn bump_epoch(&mut self) {
        self.epoch = self.epoch.saturating_add(1);
    }

    #[allow(clippy::too_many_arguments)]
    fn publish_locked(
        &mut self,
        slot_index: u32,
        owner_ns: u32,
        owner_handle: u32,
        owner_generation: u32,
        kind: u32,
        host_ptr: usize,
        ptr32: u32,
        len: u32,
        align: u32,
    ) -> Result<u32, SegmentError> {
        if self.next_id == 0 {
            return Err(SegmentError::TableFullOrOom);
        }
        let mut live_count = 0usize;
        let mut max_generation: Option<u32> = None;
        let mut obsolete = [false; HANDOFF_MAX_SEGMENTS];
        for (i, item) in self.entries.iter().enumerate() {
            let entry = match item {
                Some(entry) => entry,
                None => continue,
            };
            if !matches!(entry.state, EntryState::Live) {
                continue;
            }
            live_count += 1;
            let same_owner = entry.desc.slot == slot_index
                && entry.owner_ns == owner_ns
                && entry.desc.owner_handle == owner_handle;
            if !same_owner {
                continue;
            }
            max_generation = Some(match max_generation {
                Some(current) => current.max(entry.desc.owner_generation),
                None => entry.desc.owner_generation,
            });
            if entry.desc.owner_generation < owner_generation
                || (entry.desc.owner_generation == owner_generation && entry.desc.kind == kind)
            {
                obsolete[i] = true;
            }
        }
        if let Some(max_generation) = max_generation {
            if owner_generation < max_generation {
                return Err(SegmentError::StaleGeneration);
            }
        }
        let obsolete_count = obsolete.iter().filter(|&&flag| flag).count();
        let post_live = live_count - obsolete_count;
        if post_live >= HANDOFF_MAX_SEGMENTS {
            return Err(SegmentError::TableFullOrOom);
        }

        for (i, &flag) in obsolete.iter().enumerate() {
            if flag {
                if let Some(entry) = self.entries[i].as_mut() {
                    entry.state = EntryState::Stale(SegmentError::StaleGeneration);
                }
            }
        }
        let target = match self.entries.iter().position(|item| item.is_none()) {
            Some(index) => index,
            None => {
                let mut oldest: Option<(usize, u32)> = None;
                for (index, item) in self.entries.iter().enumerate() {
                    if let Some(entry) = item {
                        if matches!(entry.state, EntryState::Stale(_)) {
                            let replace = match oldest {
                                Some((_, oldest_id)) => entry.desc.id < oldest_id,
                                None => true,
                            };
                            if replace {
                                oldest = Some((index, entry.desc.id));
                            }
                        }
                    }
                }
                match oldest {
                    Some((index, _)) => index,
                    None => return Err(SegmentError::TableFullOrOom),
                }
            }
        };

        let id = self.next_id;
        self.next_id = id.checked_add(1).unwrap_or(0);
        let desc = SegmentDesc {
            id,
            kind,
            slot: slot_index,
            owner_handle,
            owner_generation,
            ptr: ptr32,
            len,
            align,
        };
        self.entries[target] = Some(Entry {
            desc,
            owner_ns,
            host_ptr,
            state: EntryState::Live,
        });
        self.bump_epoch();
        Ok(id)
    }
}

thread_local! {
    static REGISTRY: RefCell<Registry> = const { RefCell::new(Registry::new()) };
}

const fn is_valid_kind(kind: u32) -> bool {
    kind >= KIND_MIN && kind <= KIND_MAX
}

const fn is_valid_align(align: u32) -> bool {
    align >= 1 && align <= HANDOFF_MAX_ALIGN && align.is_power_of_two()
}

const fn is_valid_owner_ns(owner_ns: u32) -> bool {
    owner_ns < OWNER_NS_COUNT
}

fn validate_entry(
    entry: &Entry,
    kind: u32,
    expected_len: u32,
    align: u32,
) -> Result<(), SegmentError> {
    if entry.desc.kind != kind {
        return Err(SegmentError::KindMismatch);
    }
    if entry.desc.len != expected_len {
        return Err(SegmentError::LenMismatch);
    }
    if !is_valid_align(align) {
        return Err(SegmentError::Misaligned);
    }
    if entry.desc.align < align {
        return Err(SegmentError::Misaligned);
    }
    if expected_len > 0 && entry.host_ptr % align as usize != 0 {
        return Err(SegmentError::Misaligned);
    }
    Ok(())
}

#[cfg(target_arch = "wasm32")]
fn linear_memory_len() -> usize {
    core::arch::wasm32::memory_size(0) * 65536
}

/// Static argument validation shared by [`publish`] and [`publish_batch`].
///
/// Check order: kind, owner namespace/handle, alignment, pointer/length
/// consistency and alignment, length overflow / linear-memory bounds. Returns
/// the host address of `ptr` on success.
fn validate_publish_args(
    slot: ArenaSlot,
    owner_ns: u32,
    owner_handle: u32,
    kind: u32,
    ptr: *const u8,
    len: u32,
    align: u32,
) -> Result<usize, SegmentError> {
    if !is_valid_kind(kind) {
        return Err(SegmentError::InvalidArgument);
    }
    if !is_valid_owner_ns(owner_ns) {
        return Err(SegmentError::InvalidOwner);
    }
    if owner_handle == 0 && !(slot == ArenaSlot::Font && owner_ns == OWNER_NS_FONT) {
        return Err(SegmentError::InvalidOwner);
    }
    if !is_valid_align(align) {
        return Err(SegmentError::Misaligned);
    }
    let addr = ptr as usize;
    if len == 0 {
        if addr != 0 {
            return Err(SegmentError::InvalidArgument);
        }
    } else {
        if addr == 0 {
            return Err(SegmentError::InvalidArgument);
        }
        if addr % align as usize != 0 {
            return Err(SegmentError::Misaligned);
        }
        let end = addr
            .checked_add(len as usize)
            .ok_or(SegmentError::InvalidArgument)?;
        #[cfg(target_arch = "wasm32")]
        {
            if end > linear_memory_len() {
                return Err(SegmentError::InvalidArgument);
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = end;
        }
    }
    Ok(addr)
}

/// Register a read-only segment for a producer session output.
///
/// `slot` is the producer namespace slot, `owner_ns` the owner handle
/// namespace (`OWNER_NS_FONT..=OWNER_NS_RENDER`), `owner_handle` the producer
/// session handle (`0` only for the font global engine: `Font` slot +
/// `OWNER_NS_FONT`), and `owner_generation` the producer output generation.
/// `ptr` points at the session-owned buffer (`null` when `len == 0`), `len`
/// is the byte length and `align` the declared element alignment in `1..=64`
/// (power of two).
///
/// Returns the new 1-based monotonic id. Validation order: kind, owner,
/// alignment, pointer/length, generation, id/table capacity. On any failure
/// no entry, generation, id or epoch state changes.
///
/// Publishing for an owner:
/// - with a generation older than a live segment of the same owner fails
///   closed with [`SegmentError::StaleGeneration`];
/// - with a newer generation marks all prior live segments of that owner
///   stale (`STALE_GENERATION`);
/// - with the same generation and the same kind replaces the prior segment
///   of that kind (marked `STALE_GENERATION`), while other kinds of the same
///   generation stay live.
///
/// Up to [`HANDOFF_MAX_SEGMENTS`] live segments are kept; when the table is
/// full of live entries the call fails with [`SegmentError::TableFullOrOom`]
/// and evicts nothing. Stale tombstones are reclaimed oldest-id-first only
/// when needed to make room for a new live segment.
pub fn publish(
    slot: ArenaSlot,
    owner_ns: u32,
    owner_handle: u32,
    owner_generation: u32,
    kind: u32,
    ptr: *const u8,
    len: u32,
    align: u32,
) -> Result<u32, SegmentError> {
    let addr = validate_publish_args(slot, owner_ns, owner_handle, kind, ptr, len, align)?;
    let ptr32 = if len == 0 { 0 } else { addr as u32 };
    let slot_index = slot.index() as u32;
    REGISTRY.with(|cell| {
        let mut registry = cell.borrow_mut();
        registry.publish_locked(
            slot_index,
            owner_ns,
            owner_handle,
            owner_generation,
            kind,
            addr,
            ptr32,
            len,
            align,
        )
    })
}

/// Publish several segments atomically, replacing each owner's prior segment set.
///
/// Every spec is first validated statically in input order with the same
/// rules and error codes as [`publish`] (kind, owner namespace/handle,
/// alignment, pointer/length). Batch-level checks follow: all specs for the
/// same owner `(slot, owner_ns, owner_handle)` must share one
/// `owner_generation` (mixed generations fail with
/// [`SegmentError::StaleGeneration`]) and a duplicate kind for one owner in
/// the same batch fails with [`SegmentError::InvalidArgument`]. A batch
/// generation older than a live segment of the same owner fails with
/// [`SegmentError::StaleGeneration`]. Capacity is then checked for the whole
/// batch: every existing live segment of an owner present in the batch counts
/// as reclaimed, and the resulting live count must stay within
/// [`HANDOFF_MAX_SEGMENTS`] (otherwise [`SegmentError::TableFullOrOom`]).
///
/// Only after all checks pass are entries committed, atomically: all prior
/// live segments of every owner present in the batch are retired
/// (`STALE_GENERATION`, unless their storage slot is directly recycled for a
/// new segment), every new segment becomes live with the next consecutive
/// monotonic ids in spec order, and the registry epoch bumps once. New
/// segments take the lowest empty slot first, then the oldest-id stale or
/// retired tombstone, matching [`publish`]. On any error no entry, id,
/// generation or epoch state changes and `Ok` ids are in spec input order.
/// An empty batch returns `Ok(vec![])` without changing state or epoch.
///
/// Unlike [`publish`], a same-generation batch with a different kind does not
/// keep prior kinds of the owner live: the batch replaces the owner's whole
/// live segment set.
pub fn publish_batch(specs: &[SegmentSpec]) -> Result<Vec<u32>, SegmentError> {
    let count_new = specs.len();
    if count_new == 0 {
        return Ok(Vec::new());
    }
    let mut addrs = Vec::with_capacity(count_new);
    for spec in specs {
        let addr = validate_publish_args(
            spec.slot,
            spec.owner_ns,
            spec.owner_handle,
            spec.kind,
            spec.ptr,
            spec.len,
            spec.align,
        )?;
        addrs.push(addr);
    }

    REGISTRY.with(|cell| {
        let mut registry = cell.borrow_mut();

        // Phase 1: batch consistency per owner (no registry mutation).
        let mut groups: Vec<(OwnerKey, u32, Vec<u32>)> = Vec::new();
        for spec in specs {
            let key = OwnerKey {
                slot: spec.slot.index() as u32,
                owner_ns: spec.owner_ns,
                owner_handle: spec.owner_handle,
            };
            match groups.iter_mut().find(|group| group.0 == key) {
                Some(group) => {
                    if spec.owner_generation != group.1 {
                        return Err(SegmentError::StaleGeneration);
                    }
                    if group.2.contains(&spec.kind) {
                        return Err(SegmentError::InvalidArgument);
                    }
                    group.2.push(spec.kind);
                }
                None => groups.push((key, spec.owner_generation, vec![spec.kind])),
            }
        }

        // Phase 2: generation validation and retirement plan against live
        // entries (no registry mutation).
        let mut retire = [false; HANDOFF_MAX_SEGMENTS];
        let mut group_max_generation: Vec<Option<u32>> = vec![None; groups.len()];
        let mut live_count = 0usize;
        for (i, item) in registry.entries.iter().enumerate() {
            let entry = match item {
                Some(entry) => entry,
                None => continue,
            };
            if !matches!(entry.state, EntryState::Live) {
                continue;
            }
            live_count += 1;
            let key = OwnerKey {
                slot: entry.desc.slot,
                owner_ns: entry.owner_ns,
                owner_handle: entry.desc.owner_handle,
            };
            if let Some(group_index) = groups.iter().position(|group| group.0 == key) {
                retire[i] = true;
                let current = group_max_generation[group_index];
                group_max_generation[group_index] = Some(match current {
                    Some(value) => value.max(entry.desc.owner_generation),
                    None => entry.desc.owner_generation,
                });
            }
        }
        for (group, max_generation) in groups.iter().zip(group_max_generation.iter()) {
            if let Some(max_generation) = *max_generation {
                if group.1 < max_generation {
                    return Err(SegmentError::StaleGeneration);
                }
            }
        }

        // Phase 3: capacity check across the whole batch (replaced owner
        // segments are reclaimed atomically) plus id-sequence exhaustion.
        let retire_count = retire.iter().filter(|&&flag| flag).count();
        let live_after = live_count - retire_count + count_new;
        if live_after > HANDOFF_MAX_SEGMENTS {
            return Err(SegmentError::TableFullOrOom);
        }
        if registry.next_id == 0 {
            return Err(SegmentError::TableFullOrOom);
        }
        let available_ids = (u32::MAX - registry.next_id) as u64 + 1;
        if count_new as u64 > available_ids {
            return Err(SegmentError::TableFullOrOom);
        }

        // Phase 4: plan target slots without mutating the registry (lowest
        // empty slot first, then oldest-id stale/retired tombstone, mirroring
        // publish()).
        let mut used_empty = [false; HANDOFF_MAX_SEGMENTS];
        let mut used_tombstone = [false; HANDOFF_MAX_SEGMENTS];
        let mut targets = Vec::with_capacity(count_new);
        for _ in 0..count_new {
            if let Some(index) = (0..HANDOFF_MAX_SEGMENTS)
                .find(|&i| registry.entries[i].is_none() && !used_empty[i])
            {
                used_empty[index] = true;
                targets.push(index);
                continue;
            }
            let mut oldest: Option<(usize, u32)> = None;
            for (i, item) in registry.entries.iter().enumerate() {
                let entry = match item {
                    Some(entry) => entry,
                    None => continue,
                };
                let reclaimable = if used_tombstone[i] {
                    false
                } else if retire[i] {
                    true
                } else {
                    matches!(entry.state, EntryState::Stale(_))
                };
                if !reclaimable {
                    continue;
                }
                let replace = match oldest {
                    Some((_, oldest_id)) => entry.desc.id < oldest_id,
                    None => true,
                };
                if replace {
                    oldest = Some((i, entry.desc.id));
                }
            }
            match oldest {
                Some((index, _)) => {
                    used_tombstone[index] = true;
                    targets.push(index);
                }
                None => return Err(SegmentError::TableFullOrOom),
            }
        }

        // Phase 5: commit (infallible). Retire prior live segments of every
        // owner in the batch except slots directly reclaimed by a new segment.
        let mut ids = Vec::with_capacity(count_new);
        let mut next_id = registry.next_id;
        for _ in 0..count_new {
            ids.push(next_id);
            next_id = next_id.checked_add(1).unwrap_or(0);
        }
        for (i, &retired) in retire.iter().enumerate() {
            if retired && !used_tombstone[i] {
                if let Some(entry) = registry.entries[i].as_mut() {
                    entry.state = EntryState::Stale(SegmentError::StaleGeneration);
                }
            }
        }
        for (i, spec) in specs.iter().enumerate() {
            let desc = SegmentDesc {
                id: ids[i],
                kind: spec.kind,
                slot: spec.slot.index() as u32,
                owner_handle: spec.owner_handle,
                owner_generation: spec.owner_generation,
                ptr: if spec.len == 0 { 0 } else { addrs[i] as u32 },
                len: spec.len,
                align: spec.align,
            };
            registry.entries[targets[i]] = Some(Entry {
                desc,
                owner_ns: spec.owner_ns,
                host_ptr: addrs[i],
                state: EntryState::Live,
            });
        }
        registry.next_id = next_id;
        registry.bump_epoch();
        Ok(ids)
    })
}

/// Read the descriptor of a live segment.
///
/// Returns [`SegmentError::InvalidId`] for id `0`, unknown ids and released
/// ids; stale entries report their staleness error
/// ([`SegmentError::StaleGeneration`] or [`SegmentError::StaleEpoch`]).
pub fn desc(id: u32) -> Result<SegmentDesc, SegmentError> {
    REGISTRY.with(|cell| {
        let registry = cell.borrow();
        registry.lookup_live(id).map(|entry| entry.desc)
    })
}

/// Validate a live segment without borrowing its bytes.
///
/// Check order: id lookup/staleness ([`SegmentError::InvalidId`] /
/// `STALE_*`), kind ([`SegmentError::KindMismatch`]), expected length
/// ([`SegmentError::LenMismatch`]), alignment ([`SegmentError::Misaligned`]).
/// `align` is the consumer's required alignment: it must be a power of two in
/// `1..=64` and at most the descriptor's declared alignment.
pub fn validate(
    id: u32,
    kind: u32,
    expected_len: u32,
    align: u32,
) -> Result<(), SegmentError> {
    REGISTRY.with(|cell| {
        let registry = cell.borrow();
        let entry = registry.lookup_live(id)?;
        validate_entry(entry, kind, expected_len, align)
    })
}

/// Resolve a live segment id to a borrowed byte slice.
///
/// The returned slice points directly at the producer's heap buffer (zero
/// copy). It is valid only until the producer invalidates, mutates or frees
/// that buffer; consumers must copy the bytes once inside their call and must
/// not retain the borrow afterwards. Zero-length segments return `&[]` and
/// never dereference `ptr`.
///
/// The lifetime is unconstrained because the backing buffer is owned outside
/// the registry; the call-scoped contract above is enforced by producer
/// invalidation ([`invalidate_owner`]) rather than by the borrow checker.
///
/// Validation order matches [`validate`].
pub fn resolve<'a>(
    id: u32,
    kind: u32,
    expected_len: u32,
    align: u32,
) -> Result<&'a [u8], SegmentError> {
    REGISTRY.with(|cell| {
        let registry = cell.borrow();
        let entry = registry.lookup_live(id)?;
        validate_entry(entry, kind, expected_len, align)?;
        if expected_len == 0 {
            return Ok(&[] as &[u8]);
        }
        // SAFETY: the entry was registered by `publish` with a non-null,
        // `desc.align`-aligned pointer and a non-zero length; `expected_len`
        // equals `desc.len`; `align` is a power of two <= `desc.align`, so the
        // pointer is `align`-aligned. The producer keeps the buffer alive
        // until it calls `invalidate_owner` / `release` (borrow contract in
        // the module docs); the registry never writes through the pointer.
        let slice = unsafe {
            std::slice::from_raw_parts(entry.host_ptr as *const u8, expected_len as usize)
        };
        Ok(slice)
    })
}

/// Return the raw pointer of a live segment (`null` for zero-length segments).
///
/// The pointer is the host address of the producer buffer (on `wasm32` this
/// equals the descriptor `ptr` linear-memory byte offset). JS readback uses
/// the descriptor `ptr` field; this helper exists for internal kernel wiring
/// and tests.
pub fn ptr(id: u32) -> Result<*const u8, SegmentError> {
    REGISTRY.with(|cell| {
        let registry = cell.borrow();
        let entry = registry.lookup_live(id)?;
        if entry.desc.len == 0 {
            Ok(std::ptr::null())
        } else {
            Ok(entry.host_ptr as *const u8)
        }
    })
}

/// Release a live segment (single-use).
///
/// Frees the entry and bumps the registry epoch. `resolve`, `desc`, `ptr` and
/// a second `release` on the id then report [`SegmentError::InvalidId`]. Ids
/// are never reused. Releasing a stale entry returns its staleness error.
pub fn release(id: u32) -> Result<(), SegmentError> {
    if id == 0 {
        return Err(SegmentError::InvalidId);
    }
    REGISTRY.with(|cell| {
        let mut registry = cell.borrow_mut();
        let index = registry.find_index(id).ok_or(SegmentError::InvalidId)?;
        match registry.entries[index] {
            Some(entry) => match entry.state {
                EntryState::Live => {
                    registry.entries[index] = None;
                    registry.bump_epoch();
                    Ok(())
                }
                EntryState::Stale(err) => Err(err),
            },
            None => Err(SegmentError::InvalidId),
        }
    })
}

/// Invalidate every live segment of the owner `(slot, owner_handle)`.
///
/// Matches the owner handle across owner namespaces within `slot` (the
/// signature carries no owner namespace) and marks matching live segments
/// `STALE_GENERATION`. Returns the number of segments invalidated and bumps
/// the registry epoch when at least one segment was invalidated. Segments of
/// other owners and other slots are untouched.
pub fn invalidate_owner(slot: ArenaSlot, handle: u32) -> u32 {
    let slot_index = slot.index() as u32;
    REGISTRY.with(|cell| {
        let mut registry = cell.borrow_mut();
        let mut count = 0u32;
        for item in registry.entries.iter_mut() {
            if let Some(entry) = item {
                if matches!(entry.state, EntryState::Live)
                    && entry.desc.slot == slot_index
                    && entry.desc.owner_handle == handle
                {
                    entry.state = EntryState::Stale(SegmentError::StaleGeneration);
                    count += 1;
                }
            }
        }
        if count > 0 {
            registry.bump_epoch();
        }
        count
    })
}

/// Invalidate every live segment of `slot`.
///
/// Marks matching live segments `STALE_EPOCH` (the slot epoch was invalidated).
/// Returns the number of segments invalidated and bumps the registry epoch
/// when at least one segment was invalidated. Other slots are untouched.
pub fn invalidate_all(slot: ArenaSlot) -> u32 {
    let slot_index = slot.index() as u32;
    REGISTRY.with(|cell| {
        let mut registry = cell.borrow_mut();
        let mut count = 0u32;
        for item in registry.entries.iter_mut() {
            if let Some(entry) = item {
                if matches!(entry.state, EntryState::Live) && entry.desc.slot == slot_index {
                    entry.state = EntryState::Stale(SegmentError::StaleEpoch);
                    count += 1;
                }
            }
        }
        if count > 0 {
            registry.bump_epoch();
        }
        count
    })
}

/// Number of live segments in the calling thread's registry.
pub fn count() -> u32 {
    REGISTRY.with(|cell| {
        let registry = cell.borrow();
        registry
            .entries
            .iter()
            .filter(|item| matches!(item, Some(entry) if matches!(entry.state, EntryState::Live)))
            .count() as u32
    })
}

/// Current registry epoch of the calling thread.
///
/// Starts at `0` on a fresh thread / after [`reset_thread_for_test`] and
/// increments by one on every state-changing publish, release, owner
/// invalidation or slot invalidation (failed or no-op calls do not bump it).
/// Saturates at `u32::MAX`.
pub fn epoch() -> u32 {
    REGISTRY.with(|cell| cell.borrow().epoch)
}

/// Reset the calling thread's registry to its initial state (`count() == 0`,
/// `epoch() == 0`, next segment id `1`). Test helper; never exported.
pub fn reset_thread_for_test() {
    REGISTRY.with(|cell| {
        *cell.borrow_mut() = Registry::new();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publish_batch_id_exhaustion_is_atomic() {
        REGISTRY.with(|cell| {
            let mut registry = cell.borrow_mut();
            *registry = Registry::new();
            registry.next_id = u32::MAX;
        });
        let buf = [0u8; 8];
        let spec = |kind: u32| {
            SegmentSpec::new(
                ArenaSlot::Style,
                OWNER_NS_STYLE,
                1,
                1,
                kind,
                buf.as_ptr(),
                8,
                1,
            )
        };
        assert_eq!(
            publish_batch(&[spec(KIND_STYLE_ROWS), spec(KIND_STYLE_UST1)]).unwrap_err(),
            SegmentError::TableFullOrOom
        );
        assert_eq!(count(), 0);
        assert_eq!(epoch(), 0);
        REGISTRY.with(|cell| assert_eq!(cell.borrow().next_id, u32::MAX));

        assert_eq!(
            publish_batch(&[spec(KIND_STYLE_ROWS)]).unwrap(),
            vec![u32::MAX]
        );
        assert_eq!(count(), 1);
        assert_eq!(epoch(), 1);
        REGISTRY.with(|cell| assert_eq!(cell.borrow().next_id, 0));

        assert_eq!(
            publish_batch(&[spec(KIND_STYLE_UST1)]).unwrap_err(),
            SegmentError::TableFullOrOom
        );
        assert_eq!(count(), 1);
        assert_eq!(epoch(), 1);
        assert_eq!(
            publish(
                ArenaSlot::Style,
                OWNER_NS_STYLE,
                1,
                1,
                KIND_STYLE_UST1,
                buf.as_ptr(),
                8,
                1,
            )
            .unwrap_err(),
            SegmentError::TableFullOrOom
        );
    }
}

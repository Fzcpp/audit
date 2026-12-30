//! Pure Rust TrueType / TTC advance and kerning shaper metrics.
//!
//! Kerning resolution order for `(leftCp, rightCp)`:
//! 1. OpenType GPOS `kern` feature PairPos subtables (Format 1 PairSet, Format 2 ClassPair,
//!    reached through ttf-parser's `PositioningSubtable` parser, which also unwraps Extension
//!    Positioning lookup type 9) when a GPOS `kern` rule matches the glyph pair.
//!    Boundaries: only direct two-glyph pair positioning is applied. Contextual / chained
//!    contextual pair adjustments, glyph-class lookups through lookup flags (mark filtering,
//!    ligature/base skipping), language-system-specific feature variations beyond the script's
//!    default and listed language systems, Device-table hinting deltas, and variation-store
//!    (`DeltaFormat` 0x8000) advance deltas are not simulated.
//! 2. Legacy `kern` table horizontal, non-variable, non-cross-stream subtables (OpenType/Apple
//!    formats 0, 2, 3 via `face.tables().kern`); state-machine subtables are skipped.
//! 3. `0.0` when neither source has a matching rule.
//!
//! Combining marks and variation selectors are zero-width by definition: their advance is
//! always `0.0` and kerning pairs involving them are `0.0`.
//!
//! Complex shaping honesty: this crate implements advance + direct pair kerning only, with no
//! GSUB substitution. `fs_check_shaping` (same code-point input buffer as `fs_fill_advances`)
//! reports `41` when a GSUB `liga`/`clig` ligature rule matches a subsequence and `42` when a
//! GSUB contextual / chained contextual / reverse-chaining rule matches; callers must treat
//! such sequences as unsupported instead of presenting summed plain advances as shaped width.
//! `43` is fail-closed: no face is parsed, or the requested code-point count overflows or
//! exceeds the staged input buffer, so the sequence could not be evaluated and must not be
//! treated as plain-meterable.
//! Fonts whose Unicode cmap offers no format 4 / 12 base mapping subtable are rejected at parse
//! time (9); format 14 Unicode Variation Sequence subtables are ignored because
//! `Face::glyph_index` never reads them for base code point mapping.
//!
//! Glyph ink bounding box: `fs_glyph_bbox(code_point)` resolves the glyph through the face's
//! Unicode cmap and writes the tight outline box (font units, y positive up) as four `f32`
//! values `[x_min, y_min, x_max, y_max]` into the shared output buffer readable via
//! `fs_output_ptr()`. Status codes are scoped to this export: `0` ok, `1` no face parsed,
//! `2` no glyph mapped for the code point, `3` outline/bbox unavailable. The output buffer is
//! transient shared state: read it immediately; any later `fs_fill_advances` or `fs_glyph_bbox`
//! call overwrites it. Failed queries leave the buffer untouched.
//!
//! Input staging: `fs_input_ensure_capacity` / `fs_input_ptr` / `fs_input_capacity` are
//! backed by the shared `audit-arena` thread-local singleton's Font slot (slot 0, 64-byte
//! aligned, 64 MiB total arena cap fail-closed). `stage_ensure` resets only the Font slot
//! cursor, so repeated staging stays at the slot base instead of growing without bound;
//! `fs_input_capacity()` reports the high-water slot capacity (64-byte aligned, `>=` the
//! last requested length). Over-cap requests return a null pointer fail-closed and leave the
//! arena layout, capacities and cursors unchanged.
//!
//! Zero-copy input (M213): `FaceMetrics::parse` borrows the staged Font slot slice directly
//! instead of copying the font blob (`FaceMetrics<'a>` borrows the caller slice / arena
//! window for `'a`). `Engine` records a `SourceStamp` (slot base, length, cursor, relocation
//! epoch, font hash) and validates it fail-closed on every face access
//! (`validate_font_slot_span`: null / misaligned / oversized / out-of-slot / truncated /
//! stale relocation / changed cursor). Cross-slot arena growth relocates the storage: the
//! borrowed face is FNV-verified and rebuilt on the new slot base (still borrowed, no copy).
//! Restaging the Font slot (code points or another font) escapes the resident face to an
//! owned backing store once (copy-on-restage) so the documented `fs_*` behavior — resident
//! metrics keep answering after code-point staging — stays byte-identical.
//!
//! Staging write contract (M213 P2-1): the Font slot bytes are kernel-owned staging state.
//! Every write into the staged buffer MUST be preceded by `fs_input_ensure_capacity(bytes)`
//! (or `Engine::ensure_input_capacity`), which resets the cursor and escapes any borrowed
//! resident face before the caller overwrites the bytes. Writing through `fs_input_ptr()`
//! / a previously returned pointer without a fresh `ensure` is outside the ABI contract:
//! query paths validate the slot window (base / length / cursor / relocation epoch) and
//! cannot detect same-window in-place content changes; the FNV hash guard only detects
//! them on `fs_parse_face` and on relocation / stale-window refresh. In-place mutation
//! without re-ensure may therefore corrupt the borrowed face's answers (the pre-M213 owned
//! copy was immune; the JS bridge always stages through `ensure`).
//!
//! Memory-safety invariant (M213 P1-2): the borrowed `FaceMetrics<'static>` and the raw
//! `&'static [u8]` slice behind it stay private to `Engine`. No public API returns a
//! reference or slice into the arena-backed face: public accessors
//! (`metrics_snapshot`, `advance_of`, `kern_of`, `glyph_bbox`, `units_per_em`, ...) refresh
//! the borrowed source first and return owned values, so safe Rust cannot hold a reference
//! across a safe arena relocation (`fs_input_ensure_capacity` / another kernel's
//! `stage_ensure`).

#[cfg(feature = "atlas-plan")]
pub mod atlas_plan;
mod safety;
mod shaper;

pub mod core_embed;
pub mod fixture;

pub use shaper::{
    fnv1a_32, is_combining_mark_or_variation_selector, kern_table_kern_units, GlyphBBoxCode,
    ShaperError, ShapingCode,
};

use shaper::FaceMetrics;
use std::cell::RefCell;
use ttf_parser::GlyphId;

/// Upper bound accepted by [`Engine::ensure_input_capacity`] /
/// [`fs_input_ensure_capacity`]: the canonical `audit-arena` 64 MiB total arena
/// cap ([`audit_arena::ARENA_MAX_BYTES`]). Requests above the cap fail closed
/// with a null pointer (leaving the arena layout, capacities and cursors
/// unchanged) instead of attempting a multi-gigabyte allocation (which aborts
/// the `panic = "abort"` wasm build). Callers observe the refusal through the
/// null pointer and `fs_input_capacity()` staying below the request.
pub const MAX_INPUT_CAPACITY: u32 = audit_arena::ARENA_MAX_BYTES as u32;

/// Snapshot of the shared `audit-arena` Font-slot window (`FONT_SLOT`, slot 0,
/// 64-byte aligned). `used` is the slot cursor, set by the last successful
/// `stage_ensure(FONT_SLOT, len)`; `relocation_epoch` bumps whenever any slot's
/// growth reallocates the arena storage and repacks the slots.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FontSlotWindow {
    base: usize,
    capacity: usize,
    used: usize,
    relocation_epoch: u64,
}

fn font_slot_window() -> FontSlotWindow {
    let layout = audit_arena::slot_layout();
    let index = audit_arena::FONT_SLOT.index();
    FontSlotWindow {
        base: audit_arena::ptr(audit_arena::FONT_SLOT) as usize,
        capacity: layout.capacities[index],
        used: layout.used[index],
        relocation_epoch: layout.relocation_epoch,
    }
}

impl FontSlotWindow {
    /// Borrow the staged Font slot prefix `[base, base + len)` as a slice.
    ///
    /// Fail-closed: returns `None` unless the Font slot base is non-null and
    /// 64-byte aligned and `len` fits in both the slot capacity window and the
    /// staged cursor prefix (`len <= used`), so a truncated, out-of-slot or
    /// stale window never yields a slice.
    fn staged_slice(&self, len: usize) -> Option<&'static [u8]> {
        if len == 0 {
            return Some(&[]);
        }
        if self.base == 0
            || self.base % audit_arena::SLOT_ALIGN != 0
            || len > self.capacity
            || len > self.used
        {
            return None;
        }
        // SAFETY: the window check proved `[base, base + len)` lies inside the
        // thread-local Font slot's staged prefix; the slice is only used while
        // the caller holds no arena-mutating borrow.
        Some(unsafe { std::slice::from_raw_parts(self.base as *const u8, len) })
    }
}

/// Why a borrowed Font-slot input span was rejected (fail-closed).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArenaInputError {
    /// `align` is not a power of two in `1..=SLOT_ALIGN`.
    InvalidAlignment { align: usize },
    /// Non-empty span with a null pointer.
    NullPointer { len: usize },
    /// Pointer address does not satisfy the requested alignment.
    Misaligned { address: usize, align: usize },
    /// Span length exceeds the 64 MiB arena cap.
    Oversized { len: usize, limit: usize },
    /// Span falls outside the Font slot capacity window (outside the slot or
    /// crossing its end).
    OutOfSlot { offset: usize, len: usize, capacity: usize },
    /// Span extends past the staged Font-slot cursor (truncated input).
    Truncated { offset: usize, len: usize, used: usize },
    /// Arena storage was relocated since the source was recorded (stale
    /// pointer into the freed previous storage).
    StaleRelocation { recorded: u64, current: u64 },
    /// Font-slot base moved without a relocation epoch bump (stale pointer).
    StalePointer { expected: usize, found: usize },
    /// Font-slot cursor changed since the source was recorded (the slot was
    /// restaged with a different staged length).
    SlotCursorChanged { recorded: usize, current: usize },
}

/// Validate `[ptr, ptr + len)` against the shared `audit-arena` Font slot
/// window and return its slot-relative offset.
///
/// Fail-closed validation order: alignment argument → 64 MiB length cap →
/// null pointer → pointer alignment → slot membership (inside
/// `[base, base + capacity)`) → staged prefix membership (`end <= used`).
/// A zero-length span is valid without touching `ptr`.
pub fn validate_font_slot_span(
    ptr: *const u8,
    len: usize,
    align: usize,
) -> Result<usize, ArenaInputError> {
    if align == 0 || !align.is_power_of_two() || align > audit_arena::SLOT_ALIGN {
        return Err(ArenaInputError::InvalidAlignment { align });
    }
    if len > MAX_INPUT_CAPACITY as usize {
        return Err(ArenaInputError::Oversized {
            len,
            limit: MAX_INPUT_CAPACITY as usize,
        });
    }
    if len == 0 {
        return Ok(0);
    }
    if ptr.is_null() {
        return Err(ArenaInputError::NullPointer { len });
    }
    let address = ptr as usize;
    if align > 1 && address % align != 0 {
        return Err(ArenaInputError::Misaligned { address, align });
    }
    let window = font_slot_window();
    let out_of_slot = || ArenaInputError::OutOfSlot {
        offset: 0,
        len,
        capacity: window.capacity,
    };
    let offset = address.checked_sub(window.base).ok_or_else(out_of_slot)?;
    let end = offset.checked_add(len).ok_or_else(out_of_slot)?;
    if end > window.capacity {
        return Err(ArenaInputError::OutOfSlot {
            offset,
            len,
            capacity: window.capacity,
        });
    }
    if end > window.used {
        return Err(ArenaInputError::Truncated {
            offset,
            len,
            used: window.used,
        });
    }
    Ok(offset)
}

/// Recorded provenance of an arena-borrowed resident face: the staged window it
/// was parsed from plus the scalar identity needed to revalidate and rebuild
/// it after an arena relocation without ever reading a potentially stale
/// `Face`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SourceStamp {
    len: usize,
    base_addr: usize,
    relocation_epoch: u64,
    used: usize,
    face_index: u32,
    font_size_bits: u32,
    font_hash: u32,
}

impl SourceStamp {
    fn capture(
        len: usize,
        face_index: u32,
        font_size_bits: u32,
        font_hash: u32,
    ) -> Result<Self, ArenaInputError> {
        let window = font_slot_window();
        if len > MAX_INPUT_CAPACITY as usize {
            return Err(ArenaInputError::Oversized {
                len,
                limit: MAX_INPUT_CAPACITY as usize,
            });
        }
        if window.base == 0 || window.base % audit_arena::SLOT_ALIGN != 0 {
            return Err(ArenaInputError::Misaligned {
                address: window.base,
                align: audit_arena::SLOT_ALIGN,
            });
        }
        if len > window.capacity {
            return Err(ArenaInputError::OutOfSlot {
                offset: 0,
                len,
                capacity: window.capacity,
            });
        }
        if len > window.used {
            return Err(ArenaInputError::Truncated {
                offset: 0,
                len,
                used: window.used,
            });
        }
        Ok(Self::from_window(
            &window,
            len,
            face_index,
            font_size_bits,
            font_hash,
        ))
    }

    fn from_window(
        window: &FontSlotWindow,
        len: usize,
        face_index: u32,
        font_size_bits: u32,
        font_hash: u32,
    ) -> Self {
        Self {
            len,
            base_addr: window.base,
            relocation_epoch: window.relocation_epoch,
            used: window.used,
            face_index,
            font_size_bits,
            font_hash,
        }
    }

    fn validate(&self) -> Result<(), ArenaInputError> {
        if self.len > MAX_INPUT_CAPACITY as usize {
            return Err(ArenaInputError::Oversized {
                len: self.len,
                limit: MAX_INPUT_CAPACITY as usize,
            });
        }
        let window = font_slot_window();
        if window.relocation_epoch != self.relocation_epoch {
            return Err(ArenaInputError::StaleRelocation {
                recorded: self.relocation_epoch,
                current: window.relocation_epoch,
            });
        }
        if window.base != self.base_addr {
            return Err(ArenaInputError::StalePointer {
                expected: self.base_addr,
                found: window.base,
            });
        }
        if window.base == 0 || window.base % audit_arena::SLOT_ALIGN != 0 {
            return Err(ArenaInputError::Misaligned {
                address: window.base,
                align: audit_arena::SLOT_ALIGN,
            });
        }
        if self.len > window.capacity {
            return Err(ArenaInputError::OutOfSlot {
                offset: 0,
                len: self.len,
                capacity: window.capacity,
            });
        }
        if self.len > window.used {
            return Err(ArenaInputError::Truncated {
                offset: 0,
                len: self.len,
                used: window.used,
            });
        }
        if window.used != self.used {
            return Err(ArenaInputError::SlotCursorChanged {
                recorded: self.used,
                current: window.used,
            });
        }
        Ok(())
    }
}

/// Owned snapshot of the resident face's scalar metrics. Returned by value so
/// no reference into the shared arena escapes the `Engine`; safe callers may
/// keep the snapshot across `ensure_input_capacity` / cross-slot relocation.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EngineMetricsSnapshot {
    pub units_per_em: u32,
    pub font_hash: u32,
    pub ascender_px: f32,
    pub descender_px: f32,
    pub line_height_px: f32,
    pub face_index: u32,
    pub font_size_px: f32,
}

pub struct Engine {
    input_len: usize,
    metrics: Option<FaceMetrics<'static>>,
    /// `Some` while `metrics` borrows the shared Font slot window; `None` when
    /// there is no face or the metrics owns its backing bytes.
    source: Option<SourceStamp>,
    advance_output: Vec<f32>,
    shaping_glyphs: Vec<GlyphId>,
}

impl Engine {
    pub fn new() -> Self {
        Self {
            input_len: 0,
            metrics: None,
            source: None,
            advance_output: Vec::new(),
            shaping_glyphs: Vec::new(),
        }
    }

    /// Base pointer of the shared `audit-arena` Font slot (64-byte aligned).
    ///
    /// Staging write contract (P2-1): a caller that wants to write bytes into
    /// the Font slot must first call [`Engine::ensure_input_capacity`] with the
    /// exact byte length; only the bytes staged after that call are valid input
    /// and any borrowed resident face has been escaped before the write. Never
    /// write through a pointer obtained from an earlier staging without a fresh
    /// `ensure`.
    pub fn input_ptr(&mut self) -> *mut u8 {
        audit_arena::ptr(audit_arena::FONT_SLOT)
    }

    /// Staged input length in bytes (the Font slot cursor set by the last
    /// successful [`Engine::ensure_input_capacity`] call).
    pub fn input_len(&self) -> u32 {
        self.input_len as u32
    }

    /// High-water byte capacity of the shared Font slot (64-byte aligned,
    /// `>= input_len()` after any successful staging).
    pub fn input_capacity(&self) -> u32 {
        audit_arena::capacity(audit_arena::FONT_SLOT) as u32
    }

    /// Stage `bytes` in the shared `audit-arena` Font slot and return its
    /// 64-byte-aligned base pointer. Only the Font slot cursor is reset;
    /// capacity grows to the 64-byte-aligned size under the 64 MiB arena cap.
    /// Requests above [`MAX_INPUT_CAPACITY`] (or that would exceed the total
    /// arena cap) fail closed with a null pointer and leave the arena layout,
    /// capacities, cursors and the staged length unchanged.
    ///
    /// M213: if the resident face currently borrows the Font slot, its bytes
    /// are copied into an owned backing store once (copy-on-restage escape)
    /// before the slot is reused, preserving the documented behavior that
    /// staging code points over the input buffer does not affect the resident
    /// face (`fs_fill_advances` / `fs_check_shaping` / `fs_advance_of` keep
    /// answering). The over-cap refusal runs before the escape so a refused
    /// request leaves the borrowed state and the arena untouched.
    ///
    /// Staging write contract (P2-1): every write into the Font slot must be
    /// preceded by this call with the exact byte length being written. It is
    /// the single write barrier: it escapes any borrowed resident face and
    /// resets the cursor so the subsequent write cannot alias live face bytes.
    /// In-place writes through a previously returned pointer without this call
    /// are outside the ABI contract (query paths cannot detect same-window
    /// content changes; see the crate-level docs).
    pub fn ensure_input_capacity(&mut self, bytes: u32) -> *mut u8 {
        if bytes > MAX_INPUT_CAPACITY {
            return std::ptr::null_mut();
        }
        self.materialize_borrowed_source();
        match audit_arena::stage_ensure(audit_arena::FONT_SLOT, bytes as usize) {
            Ok(ptr) => {
                self.input_len = bytes as usize;
                ptr
            }
            Err(_) => std::ptr::null_mut(),
        }
    }

    /// Rebuild a borrowed face on the current Font slot window after the
    /// recorded source became stale (arena relocation or same-length restage):
    /// the arena copies the staged cursor bytes on relocation, so verify the
    /// bytes at the new base by FNV hash before accepting them. Any window,
    /// hash or parse failure fails closed (`None`).
    fn rebuild_source_from_current(
        window: &FontSlotWindow,
        stamp: &SourceStamp,
    ) -> Option<(FaceMetrics<'static>, SourceStamp)> {
        let slice = window.staged_slice(stamp.len)?;
        if fnv1a_32(slice) != stamp.font_hash {
            return None;
        }
        let size = f32::from_bits(stamp.font_size_bits);
        let metrics = FaceMetrics::parse(slice, stamp.face_index, size).ok()?;
        let fresh = SourceStamp::from_window(
            window,
            stamp.len,
            stamp.face_index,
            stamp.font_size_bits,
            stamp.font_hash,
        );
        Some((metrics, fresh))
    }

    /// Validate a borrowed resident face against the shared Font slot window.
    /// On relocation the stored `Face` may reference the freed previous
    /// storage, so it is dropped before the hash check and rebuilt on the new
    /// slot base; a truncated/out-of-slot/tampered source drops the face
    /// fail-closed.
    fn refresh_borrowed_source(&mut self) {
        let Some(stamp) = self.source else {
            return;
        };
        match stamp.validate() {
            Ok(()) => {}
            Err(ArenaInputError::StaleRelocation { .. })
            | Err(ArenaInputError::StalePointer { .. })
            | Err(ArenaInputError::SlotCursorChanged { .. }) => {
                let window = font_slot_window();
                self.metrics = None;
                self.source = None;
                if let Some((metrics, fresh)) = Self::rebuild_source_from_current(&window, &stamp) {
                    self.metrics = Some(metrics);
                    self.source = Some(fresh);
                }
            }
            Err(_) => {
                self.metrics = None;
                self.source = None;
            }
        }
    }

    /// Copy-on-restage escape: called before the Font slot cursor is reset. If
    /// the resident face borrows the slot, materialize its source into an owned
    /// backing store (keeping the parses state/caches when the window is still
    /// intact) so the face survives code-point/font restaging. A stale or
    /// tampered window drops the face fail-closed.
    fn materialize_borrowed_source(&mut self) {
        let Some(stamp) = self.source else {
            return;
        };
        match stamp.validate() {
            Ok(()) => {
                let metrics = self.metrics.take();
                self.source = None;
                if let Some(metrics) = metrics {
                    if let Ok(owned) = metrics.into_owned() {
                        self.metrics = Some(owned);
                    }
                }
            }
            Err(ArenaInputError::StaleRelocation { .. })
            | Err(ArenaInputError::StalePointer { .. })
            | Err(ArenaInputError::SlotCursorChanged { .. }) => {
                let window = font_slot_window();
                self.metrics = None;
                self.source = None;
                if let Some(slice) = window.staged_slice(stamp.len) {
                    if fnv1a_32(slice) == stamp.font_hash {
                        let boxed: Box<[u8]> = slice.to_vec().into_boxed_slice();
                        let size = f32::from_bits(stamp.font_size_bits);
                        if let Ok(owned) =
                            FaceMetrics::parse_owned(boxed, stamp.face_index, size)
                        {
                            self.metrics = Some(owned);
                        }
                    }
                }
            }
            Err(_) => {
                self.metrics = None;
                self.source = None;
            }
        }
    }

    pub fn parse_face(&mut self, face_index: u32, font_size_px: f32) -> i32 {
        if !font_size_px.is_finite() || font_size_px < 0.0 {
            self.metrics = None;
            self.source = None;
            return ShaperError::InvalidFontSize.code();
        }
        self.refresh_borrowed_source();
        let Some(input) = font_slot_window().staged_slice(self.input_len) else {
            self.metrics = None;
            self.source = None;
            return ShaperError::MalformedFont.code();
        };
        // A borrowed source aliases the staged slot, so a caller that mutated the
        // staged bytes in place (without restaging) leaves matching pointers but
        // different content; verify the recorded FNV hash before reusing it.
        if let Some(stamp) = self.source {
            if fnv1a_32(input) != stamp.font_hash {
                self.metrics = None;
                self.source = None;
            }
        }
        if let Some(metrics) = self.metrics.as_mut() {
            if metrics.matches_source(input, face_index) {
                if !metrics.font_size_matches(font_size_px) {
                    metrics.reuse_for_size(font_size_px);
                    // P1-1: a borrowed face rebuilt after arena relocation / a stale
                    // restage must come back at the active size, so the recorded
                    // stamp tracks every in-place size switch too.
                    if let Some(stamp) = self.source.as_mut() {
                        stamp.font_size_bits = font_size_px.to_bits();
                    }

                }
                return 0;
            }
        }
        match FaceMetrics::parse(input, face_index, font_size_px) {
            Ok(metrics) => {
                let stamp = SourceStamp::capture(
                    input.len(),
                    face_index,
                    font_size_px.to_bits(),
                    metrics.font_hash(),
                );
                match stamp {
                    Ok(stamp) => {
                        self.metrics = Some(metrics);
                        self.source = Some(stamp);
                        0
                    }
                    Err(_) => {
                        self.metrics = None;
                        self.source = None;
                        ShaperError::MalformedFont.code()
                    }
                }
            }
            Err(err) => {
                self.metrics = None;
                self.source = None;
                err.code()
            }
        }
    }

    pub fn read_code_points(&self, code_point_count: u32) -> Option<Vec<u32>> {
        let count = code_point_count as usize;
        let byte_len = count.checked_mul(4)?;
        if byte_len > self.input_len {
            return None;
        }
        let input = font_slot_window().staged_slice(self.input_len)?;
        let mut cps = Vec::with_capacity(count);
        for i in 0..count {
            let off = i * 4;
            let cp = u32::from_le_bytes([
                input[off],
                input[off + 1],
                input[off + 2],
                input[off + 3],
            ]);
            cps.push(cp);
        }
        Some(cps)
    }

    pub fn fill_advances(&mut self, code_point_count: u32) -> u32 {
        self.refresh_borrowed_source();
        let count = code_point_count as usize;
        let Some(byte_len) = count.checked_mul(4) else {
            return 0;
        };
        if byte_len > self.input_len {
            return 0;
        }
        let Engine {
            input_len,
            metrics,
            advance_output,
            ..
        } = self;
        let Some(metrics) = metrics.as_ref() else {
            return 0;
        };
        let Some(input) = font_slot_window().staged_slice(*input_len) else {
            return 0;
        };
        metrics.fill_advances_le_bytes(&input[..byte_len], advance_output)
    }

    /// Shaping honesty check over the staged code-point input buffer.
    ///
    /// Returns `0` (Ok: plain advances + direct pair kerning are exact), `41` (matching GSUB
    /// ligature), `42` (matching GSUB contextual rule), or `43` (fail-closed: no face parsed,
    /// or `code_point_count * 4` overflows / exceeds the staged input buffer). A face with no
    /// GSUB ligature/contextual rules returns `0` regardless of the buffer because no sequence
    /// can match such rules.
    pub fn check_shaping(&mut self, code_point_count: u32) -> i32 {
        self.refresh_borrowed_source();
        let Engine {
            input_len,
            metrics,
            shaping_glyphs,
            ..
        } = self;
        let Some(metrics) = metrics.as_ref() else {
            return ShapingCode::InvalidInput.code();
        };
        if !metrics.has_gsub_rules() {
            return ShapingCode::Ok.code();
        }
        let count = code_point_count as usize;
        let Some(byte_len) = count.checked_mul(4) else {
            return ShapingCode::InvalidInput.code();
        };
        if byte_len > *input_len {
            return ShapingCode::InvalidInput.code();
        }
        let Some(input) = font_slot_window().staged_slice(*input_len) else {
            return ShapingCode::InvalidInput.code();
        };
        metrics.fill_glyphs_le_bytes(&input[..byte_len], shaping_glyphs);
        metrics.check_supported_shaping_glyphs(shaping_glyphs).code()
    }

    /// Write the glyph ink bounding box for `code_point` into the shared output buffer as four
    /// `f32` font-unit values `[x_min, y_min, x_max, y_max]` (y positive up) and return `0`.
    ///
    /// Non-zero status codes (scoped to this export, distinct from `fs_parse_face` codes):
    /// `1` no face parsed, `2` no glyph mapped for the code point, `3` mapped glyph has no
    /// outline. On failure the output buffer is left untouched. The output buffer is transient:
    /// read the four floats immediately via `fs_output_ptr()`; any later `fs_fill_advances` or
    /// `fs_glyph_bbox` call overwrites it. Calling this does not affect `fs_advance_of`,
    /// `fs_kern_of`, `fs_fill_advances` or other face metrics.
    pub fn glyph_bbox(&mut self, code_point: u32) -> i32 {
        self.refresh_borrowed_source();
        let Some(metrics) = self.metrics.as_ref() else {
            return GlyphBBoxCode::NoFace.code();
        };
        match metrics.glyph_bbox(code_point) {
            Ok(bbox) => {
                self.advance_output.clear();
                self.advance_output.extend_from_slice(&bbox);
                GlyphBBoxCode::Ok.code()
            }
            Err(code) => code.code(),
        }
    }

    /// Owned snapshot of the resident face's scalar metrics (refreshes the
    /// borrowed source first; `None` when no face is parsed).
    ///
    /// M213 P1-2: the engine never hands out a reference into its arena-backed
    /// `FaceMetrics`; every public accessor returns owned values after
    /// revalidating the borrowed Font slot window, so safe callers cannot hold
    /// a reference across a safe arena relocation (`fs_input_ensure_capacity`
    /// or another kernel's `stage_ensure`).
    pub fn metrics_snapshot(&mut self) -> Option<EngineMetricsSnapshot> {
        self.refresh_borrowed_source();
        self.metrics.as_ref().map(|m| EngineMetricsSnapshot {
            units_per_em: m.units_per_em(),
            font_hash: m.font_hash(),
            ascender_px: m.ascender_px(),
            descender_px: m.descender_px(),
            line_height_px: m.line_height_px(),
            face_index: m.face_index(),
            font_size_px: m.font_size_px(),
        })
    }

    /// Whether a resident face is parsed (borrowed or owned backing).
    pub fn has_metrics(&mut self) -> bool {
        self.refresh_borrowed_source();
        self.metrics.is_some()
    }

    /// Address of the resident face's source bytes (null when no face). Value
    /// comparison hook for tests: equals the arena Font slot base while
    /// borrowed, points at the owned backing after the copy-on-restage escape.
    pub fn source_ptr(&mut self) -> *const u8 {
        self.refresh_borrowed_source();
        self.metrics
            .as_ref()
            .map_or(std::ptr::null(), |m| m.source_ptr())
    }

    /// Byte length of the resident face's source (0 when no face).
    pub fn source_len(&mut self) -> usize {
        self.refresh_borrowed_source();
        self.metrics.as_ref().map_or(0, |m| m.source_len())
    }

    /// Whether the resident face's source lives in an owned backing allocation
    /// (true after the copy-on-restage escape, false while arena-borrowed).
    pub fn has_owned_backing(&mut self) -> bool {
        self.refresh_borrowed_source();
        self.metrics
            .as_ref()
            .is_some_and(|m| m.has_owned_backing())
    }

    /// Resident face `unitsPerEm` (0 when no face).
    pub fn units_per_em(&mut self) -> u32 {
        self.metrics_snapshot().map_or(0, |s| s.units_per_em)
    }

    /// Resident face FNV-1a font hash (0 when no face).
    pub fn font_hash(&mut self) -> u32 {
        self.metrics_snapshot().map_or(0, |s| s.font_hash)
    }

    /// Resident face ascender in px (0.0 when no face).
    pub fn ascender_px(&mut self) -> f32 {
        self.metrics_snapshot().map_or(0.0, |s| s.ascender_px)
    }

    /// Resident face descender in px (0.0 when no face).
    pub fn descender_px(&mut self) -> f32 {
        self.metrics_snapshot().map_or(0.0, |s| s.descender_px)
    }

    /// Resident face line height in px (0.0 when no face).
    pub fn line_height_px(&mut self) -> f32 {
        self.metrics_snapshot().map_or(0.0, |s| s.line_height_px)
    }

    /// Advance in px for `code_point` from the resident face (0.0 when no face).
    pub fn advance_of(&mut self, code_point: u32) -> f32 {
        self.refresh_borrowed_source();
        self.metrics
            .as_ref()
            .map_or(0.0, |m| m.advance_of(code_point))
    }

    /// Kerning adjustment in px for `(left_cp, right_cp)` (0.0 when no face).
    pub fn kern_of(&mut self, left_cp: u32, right_cp: u32) -> f32 {
        self.refresh_borrowed_source();
        self.metrics
            .as_ref()
            .map_or(0.0, |m| m.kern_of(left_cp, right_cp))
    }

    /// Sequence-level shaping honesty check against the resident face. Fail-closed:
    /// returns `ShapingCode::InvalidInput` when no face is parsed.
    pub fn check_supported_shaping(&mut self, code_points: &[u32]) -> ShapingCode {
        self.refresh_borrowed_source();
        self.metrics
            .as_ref()
            .map_or(ShapingCode::InvalidInput, |m| {
                m.check_supported_shaping(code_points)
            })
    }

    #[cfg(test)]
    pub(crate) fn glyph_candidate_builds(&mut self) -> usize {
        self.refresh_borrowed_source();
        self.metrics
            .as_ref()
            .map_or(0, |m| m.glyph_candidate_builds())
    }

    pub fn output_ptr(&self) -> *mut f32 {
        self.advance_output.as_ptr() as *mut f32
    }
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::new());
}

/// Base pointer of the shared `audit-arena` Font slot (64-byte aligned).
///
/// Staging write contract (P2-1): every write into the staged Font slot must
/// be preceded by `fs_input_ensure_capacity(bytes)` with the exact byte length
/// being written; that call is the single write barrier (it escapes any
/// borrowed resident face and resets the cursor). Do not write through a
/// pointer obtained before the last `fs_input_ensure_capacity` call.
#[no_mangle]
pub extern "C" fn fs_input_ptr() -> *mut u8 {
    ENGINE.with(|e| e.borrow_mut().input_ptr())
}

#[no_mangle]
pub extern "C" fn fs_input_capacity() -> u32 {
    ENGINE.with(|e| e.borrow().input_capacity())
}

/// Stage `bytes` in the shared `audit-arena` Font slot and return its base
/// pointer (0 fail-closed over the 64 MiB cap). Single write barrier for the
/// Font slot: must precede every write into the staged buffer; escapes any
/// borrowed resident face before the caller overwrites the bytes.
#[no_mangle]
pub extern "C" fn fs_input_ensure_capacity(bytes: u32) -> *mut u8 {
    ENGINE.with(|e| e.borrow_mut().ensure_input_capacity(bytes))
}

#[no_mangle]
pub extern "C" fn fs_parse_face(face_index: u32, font_size_px: f32) -> i32 {
    ENGINE.with(|e| e.borrow_mut().parse_face(face_index, font_size_px))
}

#[no_mangle]
pub extern "C" fn fs_units_per_em() -> u32 {
    ENGINE.with(|e| e.borrow_mut().units_per_em())
}

#[no_mangle]
pub extern "C" fn fs_font_hash() -> u32 {
    ENGINE.with(|e| e.borrow_mut().font_hash())
}

#[no_mangle]
pub extern "C" fn fs_ascender_px() -> f32 {
    ENGINE.with(|e| e.borrow_mut().ascender_px())
}

#[no_mangle]
pub extern "C" fn fs_descender_px() -> f32 {
    ENGINE.with(|e| e.borrow_mut().descender_px())
}

#[no_mangle]
pub extern "C" fn fs_line_height_px() -> f32 {
    ENGINE.with(|e| e.borrow_mut().line_height_px())
}

#[no_mangle]
pub extern "C" fn fs_advance_of(code_point: u32) -> f32 {
    ENGINE.with(|e| e.borrow_mut().advance_of(code_point))
}

#[no_mangle]
pub extern "C" fn fs_kern_of(left_cp: u32, right_cp: u32) -> f32 {
    ENGINE.with(|e| e.borrow_mut().kern_of(left_cp, right_cp))
}

#[no_mangle]
pub extern "C" fn fs_glyph_bbox(code_point: u32) -> i32 {
    ENGINE.with(|e| e.borrow_mut().glyph_bbox(code_point))
}

#[no_mangle]
pub extern "C" fn fs_output_ptr() -> *mut f32 {
    ENGINE.with(|e| e.borrow().output_ptr())
}

#[no_mangle]
pub extern "C" fn fs_fill_advances(code_point_count: u32) -> u32 {
    ENGINE.with(|e| e.borrow_mut().fill_advances(code_point_count))
}

#[no_mangle]
pub extern "C" fn fs_check_shaping(code_point_count: u32) -> i32 {
    ENGINE.with(|e| e.borrow_mut().check_shaping(code_point_count))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ttf_parser::{Face, GlyphId};

    #[test]
    fn fixture_parses_with_ttf_parser_and_has_exact_tables() {
        let ttf = fixture::build_minimal_ttf();
        let face = Face::parse(&ttf, 0).expect("minimal fixture must parse");
        assert_eq!(face.units_per_em(), 1000);
        assert_eq!(face.tables().hhea.ascender, 800);
        assert_eq!(face.tables().hhea.descender, -200);
        assert_eq!(face.tables().hhea.line_gap, 0);
        assert_eq!(face.tables().hhea.number_of_metrics, 4);
        assert_eq!(face.glyph_index('A'), Some(ttf_parser::GlyphId(1)));
        assert_eq!(face.glyph_index('V'), Some(ttf_parser::GlyphId(2)));
        assert_eq!(face.glyph_index('\u{4E00}'), Some(ttf_parser::GlyphId(3)));
        // U+4E01's format-4 segment delta wraps to GlyphId(0); ttf-parser 0.25 returns
        // Some(0) here (the M525 quirk), which glyph_bbox filters to NoGlyph.
        assert_eq!(face.glyph_index('\u{4E01}'), Some(ttf_parser::GlyphId(0)));
        assert_eq!(face.glyph_index('\u{4E02}'), None);
        assert_eq!(
            face.glyph_hor_advance(ttf_parser::GlyphId(1)),
            Some(600)
        );
        assert_eq!(face.tables().kern.is_some(), true);
    }

    #[test]
    fn fixture_font_metrics_advances_and_kern_precision() {
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.units_per_em(), 1000);
        assert!((engine.ascender_px() - 12.8).abs() < 1e-4);
        assert!((engine.descender_px() - -3.2).abs() < 1e-4);
        assert!((engine.line_height_px() - 16.0).abs() < 1e-4);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((engine.advance_of(86) - 9.92).abs() < 1e-4);
        assert!((engine.advance_of(0x4E00) - 16.0).abs() < 1e-4);
        assert!((engine.advance_of(0x1F600) - 8.0).abs() < 1e-4, "emoji unmapped uses glyph0 500 units -> 8px");
        assert!((engine.kern_of(65, 86) - -0.8).abs() < 1e-4);
        assert!((engine.kern_of(86, 65) - -0.48).abs() < 1e-4);
        assert_eq!(engine.kern_of(65, 65), 0.0);
        assert_eq!(engine.kern_of(0xD800, 65), 0.0);
    }

    #[test]
    fn fill_advances_reads_codepoints_from_input_and_writes_output() {
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);

        let cps = [65u32, 0x1F600, 0x4E00];
        let ptr = engine.ensure_input_capacity(12);
        unsafe {
            std::ptr::copy_nonoverlapping(cps.as_ptr() as *const u8, ptr, 12);
        }
        assert_eq!(engine.fill_advances(3), 3);
        let base = engine.output_ptr();
        let out = unsafe { [*base, *base.add(1), *base.add(2)] };
        assert!((out[0] - 9.6).abs() < 1e-4);
        assert!((out[1] - 8.0).abs() < 1e-4);
        assert!((out[2] - 16.0).abs() < 1e-4);
    }

    #[test]
    fn ttc_face_index_selection_and_error_codes() {
        let ttc = fixture::build_minimal_ttc();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttc.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttc.as_ptr(), ptr, ttc.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.units_per_em(), 1000);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);

        assert_eq!(engine.parse_face(1, 16.0), 0);
        assert_eq!(engine.units_per_em(), 2000);
        assert!((engine.advance_of(65) - 4.8).abs() < 1e-4);

        assert_eq!(engine.parse_face(2, 16.0), ShaperError::FaceIndexOutOfBounds.code());
        assert_ne!(engine.parse_face(2, 16.0), 0);
        assert!(!engine.has_metrics());
        assert_eq!(engine.fill_advances(1), 0);

        assert_eq!(engine.parse_face(0, -1.0), ShaperError::InvalidFontSize.code());
        assert_eq!(engine.parse_face(0, f32::NAN), ShaperError::InvalidFontSize.code());
        assert_eq!(engine.parse_face(0, f32::INFINITY), ShaperError::InvalidFontSize.code());
        assert_eq!(engine.parse_face(0, 0.0), 0);

        engine.ensure_input_capacity(4);
        staged_mut(&mut engine).copy_from_slice(b"BAD!");
        assert_eq!(engine.parse_face(0, 16.0), ShaperError::UnknownMagic.code());

        engine.ensure_input_capacity(100);
        staged_mut(&mut engine).fill(0);
        assert_eq!(engine.parse_face(0, 16.0), ShaperError::UnknownMagic.code());
    }

    #[test]
    fn missing_tables_and_truncated_font_return_nonzero() {
        let mut truncated = fixture::build_minimal_ttf();
        truncated.truncate(30);
        let err = FaceMetrics::parse(&truncated, 0, 16.0).unwrap_err();
        assert_ne!(err.code(), 0);

        // Remove hhea from table directory by corrupting its tag
        let mut no_hhea = fixture::build_minimal_ttf();
        let num_tables = u16::from_be_bytes([no_hhea[4], no_hhea[5]]) as usize;
        for i in 0..num_tables {
            let rec = 12 + i * 16;
            if &no_hhea[rec..rec + 4] == b"hhea" {
                no_hhea[rec..rec + 4].copy_from_slice(b"xxxx");
            }
        }
        let err = FaceMetrics::parse(&no_hhea, 0, 16.0).unwrap_err();
        assert_eq!(err, ShaperError::NoHheaTable);
    }

    #[test]
    fn gpos_pair_kern_overrides_and_falls_back_to_kern_table() {
        let ttf_gpos = fixture::build_minimal_ttf_with_options(1000, true, true);
        let m = FaceMetrics::parse(&ttf_gpos, 0, 16.0).unwrap();
        // A-V matched by GPOS (-40 units -> -0.64px) takes precedence over kern (-50)
        assert!((m.kern_of(65, 86) - -0.64).abs() < 1e-4);
        // V-A is not in GPOS, falls back to kern table (-30 units -> -0.48px)
        assert!((m.kern_of(86, 65) - -0.48).abs() < 1e-4);

        let ttf_kern_only = fixture::build_minimal_ttf_with_options(1000, true, false);
        let mk = FaceMetrics::parse(&ttf_kern_only, 0, 16.0).unwrap();
        assert!((mk.kern_of(65, 86) - -0.8).abs() < 1e-4);

        // Direct kern-table helper accuracy
        let face = Face::parse(&ttf_kern_only, 0).unwrap();
        assert_eq!(
            kern_table_kern_units(&face, ttf_parser::GlyphId(1), ttf_parser::GlyphId(2)),
            -50
        );
    }

    #[test]
    fn combining_marks_have_zero_advance_and_no_kerning() {
        let ttf = fixture::build_minimal_ttf();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        assert_eq!(m.advance_of(0x0301), 0.0);
        assert_eq!(m.advance_of(0xFE0F), 0.0);
        assert_eq!(m.advance_of(0xE0100), 0.0);
        assert_eq!(m.kern_of(65, 0x0301), 0.0);
        assert_eq!(m.kern_of(0x0301, 65), 0.0);
        assert!(is_combining_mark_or_variation_selector(0x0301));
        assert!(is_combining_mark_or_variation_selector(0xFE00));
        assert!(!is_combining_mark_or_variation_selector(65));
        assert!(!is_combining_mark_or_variation_selector(0x4E00));
    }

    #[test]
    fn gsub_ligature_and_contextual_sequences_are_reported_not_silently_summed() {
        let ttf = fixture::build_minimal_ttf_with_gsub();
        let m = FaceMetrics::parse(&ttf, 0, 16.0).unwrap();
        // Ligature A+V is checked before the ccmp contextual rule at the same start.
        assert_eq!(
            m.check_supported_shaping(&[65, 86]),
            ShapingCode::UnsupportedLigature
        );
        assert_eq!(m.check_supported_shaping(&[65, 86]).code(), 41);
        // Non-matching sequences stay Ok (checked at every start position).
        assert_eq!(m.check_supported_shaping(&[86, 65]), ShapingCode::Ok);
        assert_eq!(m.check_supported_shaping(&[65]), ShapingCode::Ok);
        assert_eq!(m.check_supported_shaping(&[]), ShapingCode::Ok);
        assert_eq!(m.check_supported_shaping(&[0x4E00, 0x4E00]), ShapingCode::Ok);
        // Plain advances still meter individually; the checker is what forbids summing them.
        assert!((m.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((m.advance_of(86) - 9.92).abs() < 1e-4);
    }

    #[test]
    fn unsupported_cmap_formats_are_rejected_at_parse() {
        for format in [0u16, 6] {
            let ttf = fixture::build_minimal_ttf_with_cmap_format(format);
            let err = FaceMetrics::parse(&ttf, 0, 16.0).unwrap_err();
            assert_eq!(err, ShaperError::UnsupportedCmapFormat, "format {format}");
            assert_eq!(err.code(), 9);
        }
        // Format 4 remains accepted (existing fixture).
        assert!(FaceMetrics::parse(&fixture::build_minimal_ttf(), 0, 16.0).is_ok());
    }

    #[test]
    fn cmap_format14_uvs_is_ignored_and_base_unicode_mapping_is_preserved() {
        let base_font = fixture::build_minimal_ttf();
        let base = FaceMetrics::parse(&base_font, 0, 16.0).unwrap();
        for font in [
            fixture::build_minimal_ttf_with_cmap_format14(),
            fixture::build_minimal_ttf_with_cmap_format12_and_format14(),
        ] {
            let m = FaceMetrics::parse(&font, 0, 16.0).unwrap();
            assert_eq!(m.units_per_em(), base.units_per_em());
            assert_eq!(m.ascender_px().to_bits(), base.ascender_px().to_bits());
            assert_eq!(m.descender_px().to_bits(), base.descender_px().to_bits());
            assert_eq!(m.line_height_px().to_bits(), base.line_height_px().to_bits());
            for cp in [65u32, 86, 0x4E00, 0x4E01, 0x1F600, 0x0301] {
                assert_eq!(
                    m.advance_of(cp).to_bits(),
                    base.advance_of(cp).to_bits(),
                    "advance U+{cp:04X}"
                );
            }
            assert_eq!(m.kern_of(65, 86).to_bits(), base.kern_of(65, 86).to_bits());
            assert_eq!(m.kern_of(86, 65).to_bits(), base.kern_of(86, 65).to_bits());
            assert_eq!(m.kern_of(65, 65).to_bits(), base.kern_of(65, 65).to_bits());
        }
        let uvs_font = fixture::build_minimal_ttf_with_cmap_format14();
        let face = Face::parse(&uvs_font, 0).unwrap();
        assert_eq!(face.glyph_index('A'), Some(GlyphId(1)));
        assert_eq!(face.glyph_index('V'), Some(GlyphId(2)));
        assert_eq!(face.glyph_index('\u{4E00}'), Some(GlyphId(3)));
        // Same wrap-to-GlyphId(0) quirk as the base fixture (see above).
        assert_eq!(face.glyph_index('\u{4E01}'), Some(GlyphId(0)));
        assert_eq!(face.glyph_index('\u{4E02}'), None);
    }

    #[test]
    fn ttc_faces_with_cmap_format14_parse_and_preserve_per_face_metrics() {
        let ttc = fixture::build_minimal_ttc_with_format14();
        let face0 = FaceMetrics::parse(&ttc, 0, 16.0).unwrap();
        let face1 = FaceMetrics::parse(&ttc, 1, 16.0).unwrap();
        assert_eq!(face0.units_per_em(), 1000);
        assert_eq!(face1.units_per_em(), 2000);
        assert!((face0.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((face1.advance_of(65) - 4.8).abs() < 1e-4);
        assert!((face0.kern_of(65, 86) - -0.8).abs() < 1e-4);
        assert!((face1.kern_of(65, 86) - -0.4).abs() < 1e-4);
        assert_eq!(
            FaceMetrics::parse(&ttc, 2, 16.0).unwrap_err(),
            ShaperError::FaceIndexOutOfBounds
        );
    }

    #[test]
    fn cmap_format14_needs_a_supported_base_unicode_mapping() {
        let uvs_only = fixture::build_minimal_ttf_with_cmap_format14_only();
        let err = FaceMetrics::parse(&uvs_only, 0, 16.0).unwrap_err();
        assert_eq!(err, ShaperError::UnsupportedCmapFormat);
        assert_eq!(err.code(), 9);

        let fmt0_uvs = fixture::build_minimal_ttf_with_cmap_format0_and_format14();
        assert_eq!(
            FaceMetrics::parse(&fmt0_uvs, 0, 16.0).unwrap_err(),
            ShaperError::UnsupportedCmapFormat
        );
    }

    #[test]
    fn check_shaping_engine_buffer_path_matches_face_metrics() {
        let ttf = fixture::build_minimal_ttf_with_gsub();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let cps = [65u32, 86];
        let ptr = engine.ensure_input_capacity(cps.len() as u32 * 4);
        unsafe {
            std::ptr::copy_nonoverlapping(cps.as_ptr() as *const u8, ptr, cps.len() * 4);
        }
        assert_eq!(engine.check_shaping(2), ShapingCode::UnsupportedLigature.code());
    }

    #[test]
    fn glyph_bbox_returns_font_unit_rect_for_outlined_fixture() {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        // No face parsed yet: status 1 (no-face), output untouched.
        assert_eq!(engine.glyph_bbox(65), GlyphBBoxCode::NoFace.code());
        assert_eq!(GlyphBBoxCode::NoFace.code(), 1);
        assert!(engine.advance_output.is_empty());

        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.glyph_bbox(65), 0);
        assert_eq!(engine.advance_output.len(), 4);
        assert_eq!(engine.advance_output.as_slice(), &[-20.0f32, -10.0, 580.0, 720.0]);

        assert_eq!(engine.glyph_bbox(86), 0);
        assert_eq!(engine.advance_output.as_slice(), &[10.0f32, 0.0, 600.0, 700.0]);

        assert_eq!(engine.glyph_bbox(0x4E2D), 0);
        assert_eq!(engine.advance_output.as_slice(), &[0.0f32, -120.0, 1000.0, 880.0]);

        // Raw output pointer yields the same four f32 values wasm callers read.
        let base = engine.output_ptr();
        let out = unsafe { [*base, *base.add(1), *base.add(2), *base.add(3)] };
        assert_eq!(out, [0.0f32, -120.0, 1000.0, 880.0]);
    }

    #[test]
    fn glyph_bbox_reports_no_glyph_and_no_outline_statuses() {
        // Only glyph 1 ('A') has an outline; glyphs 2 ('V') and 3 (CJK) are mapped but empty.
        let ttf = fixture::build_minimal_ttf_with_glyph_boxes(&[(1, [-20, -10, 580, 720])]);
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.glyph_bbox(65), 0);
        assert_eq!(engine.glyph_bbox(86), GlyphBBoxCode::NoOutline.code());
        assert_eq!(GlyphBBoxCode::NoOutline.code(), 3);
        assert_eq!(engine.glyph_bbox(0x4E00), GlyphBBoxCode::NoOutline.code());

        // Unmapped / non-scalar code points never fall back to .notdef.
        for cp in [0x4E01u32, 0x0301, 0xD800, 0x11_0000] {
            assert_eq!(engine.glyph_bbox(cp), GlyphBBoxCode::NoGlyph.code(), "U+{cp:04X}");
        }
        assert_eq!(GlyphBBoxCode::NoGlyph.code(), 2);

        // Failed queries leave the last successful bbox untouched in the output buffer.
        assert_eq!(engine.advance_output.as_slice(), &[-20.0f32, -10.0, 580.0, 720.0]);

        // A failed parse drops the face and reports no-face again without touching the buffer.
        engine.ensure_input_capacity(4);
        staged_mut(&mut engine).copy_from_slice(b"BAD!");
        assert_eq!(engine.parse_face(0, 16.0), ShaperError::UnknownMagic.code());
        assert_eq!(engine.glyph_bbox(65), GlyphBBoxCode::NoFace.code());
        assert_eq!(engine.advance_output.as_slice(), &[-20.0f32, -10.0, 580.0, 720.0]);
    }

    #[test]
    fn glyph_bbox_glyph0_cmap_results_report_no_glyph() {
        // Glyph 0 (.notdef) HAS an outline in this fixture, so pre-fix the two
        // GlyphId(0) cmap results below returned status 0 with that box.
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.glyph_bbox(65), 0);
        assert_eq!(engine.advance_output.as_slice(), &[-20.0f32, -10.0, 580.0, 720.0]);

        // U+FFFF hits the mandatory final segment (start=end=0xFFFF, idDelta=1,
        // idRangeOffset=0), which ttf-parser maps to Some(GlyphId(0)).
        assert_eq!(engine.glyph_bbox(0xFFFF), GlyphBBoxCode::NoGlyph.code());
        // U+4E01 is a synthetic format-4 segment whose idDelta (-19969) wraps its
        // code point to GlyphId(0) with idRangeOffset == 0 (non-sentinel path).
        assert_eq!(engine.glyph_bbox(0x4E01), GlyphBBoxCode::NoGlyph.code());
        assert_eq!(GlyphBBoxCode::NoGlyph.code(), 2);

        // Failed queries leave the last successful bbox untouched (never .notdef's box).
        assert_eq!(engine.advance_output.as_slice(), &[-20.0f32, -10.0, 580.0, 720.0]);
        // Genuinely mapped glyphs still resolve after the rejections.
        assert_eq!(engine.glyph_bbox(0x4E00), 0);
        assert_eq!(engine.advance_output.as_slice(), &[0.0f32, -120.0, 1000.0, 880.0]);
    }

    #[test]
    fn glyph_bbox_does_not_corrupt_advances_kerning_or_output_buffer() {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);

        let cps = [65u32, 86, 0x4E00];
        let ptr = engine.ensure_input_capacity(12);
        unsafe {
            std::ptr::copy_nonoverlapping(cps.as_ptr() as *const u8, ptr, 12);
        }
        assert_eq!(engine.fill_advances(3), 3);
        let advances_before = engine.advance_output.clone();
        let kern_before = engine.kern_of(65, 86).to_bits();
        let advance_before = engine.advance_of(65).to_bits();

        assert_eq!(engine.glyph_bbox(65), 0);
        assert_eq!(engine.advance_output.len(), 4);

        // Point metrics are parsed fresh per call and are unaffected by the bbox query.
        assert_eq!(engine.kern_of(65, 86).to_bits(), kern_before);
        assert_eq!(engine.advance_of(65).to_bits(), advance_before);

        // Re-filling advances overwrites the transient bbox buffer with the requested advances.
        let ptr = engine.ensure_input_capacity(12);
        unsafe {
            std::ptr::copy_nonoverlapping(cps.as_ptr() as *const u8, ptr, 12);
        }
        assert_eq!(engine.fill_advances(3), 3);
        assert_eq!(engine.advance_output, advances_before);

        // A large batch forces output-buffer growth; a later bbox query writes exactly four
        // floats again and the fresh output_ptr reads them back.
        let big: Vec<u32> = vec![65; 4096];
        let ptr = engine.ensure_input_capacity((big.len() * 4) as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(big.as_ptr() as *const u8, ptr, big.len() * 4);
        }
        assert_eq!(engine.fill_advances(big.len() as u32), big.len() as u32);
        assert_eq!(engine.advance_output.len(), 4096);
        assert_eq!(engine.glyph_bbox(0x4E2D), 0);
        assert_eq!(engine.advance_output.len(), 4);
        let base = engine.output_ptr();
        let out = unsafe { [*base, *base.add(1), *base.add(2), *base.add(3)] };
        assert_eq!(out, [0.0f32, -120.0, 1000.0, 880.0]);
    }

    #[test]
    fn fnv1a_hash_deterministic_and_sensitive() {
        let a = fixture::build_minimal_ttf();
        let mut b = a.clone();
        b[20] ^= 1;
        assert_eq!(fnv1a_32(&a), fnv1a_32(&a));
        assert_ne!(fnv1a_32(&a), fnv1a_32(&b));
        assert_eq!(fnv1a_32(&[]), 0x811c_9dc5);
        assert_eq!(fnv1a_32(b"a"), 0xe40c_292c);
    }

    /// M944: malformed host-controlled input (counts, byte buffers, code
    /// points) must never panic. The crate builds with `panic = "abort"`,
    /// so a panic in the wasm build traps the whole engine instantiation;
    /// every entry point below is exercised with boundary/hostile values.
    /// `catch_unwind` here is only a guard rail: the assertions on return
    /// values (0 / .notdef advance / Ok) are the actual contract, and they
    /// must hold *after* the call returns normally.
    #[test]
    fn hostile_inputs_never_panic() {
        use std::panic::AssertUnwindSafe;

        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();

        // Engine with no face parsed: every query is a safe no-op (shaping is fail-closed).
        assert_eq!(engine.fill_advances(3), 0);
        assert_eq!(engine.check_shaping(3), ShapingCode::InvalidInput.code());
        assert_eq!(engine.glyph_bbox(0x41), GlyphBBoxCode::NoFace.code());
        assert!(!engine.has_metrics());
        assert_eq!(engine.advance_of(0x41), 0.0);
        let _ = engine.input_ptr();
        let _ = engine.output_ptr();

        // ensure_input_capacity(0) then querying empty buffers.
        engine.ensure_input_capacity(0);
        assert_eq!(engine.input_len(), 0);
        assert!(engine.read_code_points(0).unwrap().is_empty());
        assert_eq!(engine.fill_advances(0), 0);
        assert_ne!(
            engine.parse_face(0, 16.0),
            0,
            "empty buffer must be rejected (UnknownMagic/MalformedFont), never a panic"
        );

        // Boundary counts: Max u32 must not overflow `count * 4`.
        for count in [u32::MAX, u32::MAX / 4, u32::MAX / 4 + 1, 1_000_000] {
            let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
                engine.read_code_points(count)
            }));
            assert!(result.is_ok(), "read_code_points({count}) panicked");
            assert_eq!(
                result.unwrap(),
                None,
                "count {count} exceeds the empty input buffer"
            );
        }

        // Valid face, then hostile code points / corruptions.
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);

        // Unpaired surrogates and out-of-range scalars meter as .notdef
        // (glyph 0 advance 500 units -> 8.0px at 16px / 1000 upem),
        // never panic; kern with them is 0.
        for cp in [0xD800u32, 0xDFFF, 0x10_0000, 0x11_0000, u32::MAX, 0x110000] {
            assert!(
                (engine.advance_of(cp) - 8.0).abs() < 1e-4,
                "U+{cp:04X} must fall back to .notdef advance"
            );
            assert_eq!(engine.kern_of(cp, 65), 0.0, "kern(U+{cp:04X}, A)");
            assert_eq!(engine.kern_of(65, cp), 0.0, "kern(A, U+{cp:04X})");
            assert_eq!(
                engine.glyph_bbox(cp),
                GlyphBBoxCode::NoGlyph.code(),
                "bbox U+{cp:04X}"
            );
        }

        // check_supported_shaping over hostile sequences: raw u32 buffer
        // values (surrogates included) must not panic.
        let seqs: [&[u32]; 4] = [
            &[0xD800u32, 0xDFFF],
            &[u32::MAX, 0x110000],
            &[65, 0xD800, 86],
            &[0x10_0000, 65],
        ];
        for seq in seqs {
            let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
                engine.check_supported_shaping(seq)
            }));
            assert!(result.is_ok(), "check_supported_shaping({seq:?}) panicked");
            assert_eq!(result.unwrap(), ShapingCode::Ok);
        }

        // fill_advances count larger than the input buffer: fail-safe 0. The minimal TTF has no
        // GSUB rules so shaping stays Ok regardless of the oversized count.
        assert_eq!(engine.fill_advances(u32::MAX), 0);
        assert_eq!(engine.check_shaping(u32::MAX), ShapingCode::Ok.code());
    }

    /// M944: every truncation length and single-byte corruption of the
    /// fixture must be handled without panic: `FaceMetrics::parse`
    /// either rejects (non-zero code) or parses; a parsed face answers
    /// advance/kern/bbox queries with finite values for mapped and
    /// unmapped code points.
    #[test]
    fn truncated_and_corrupted_fonts_never_panic() {
        use std::panic::AssertUnwindSafe;

        let ttf = fixture::build_minimal_ttf();

        // Truncation at every byte length (0..=len). parse must never panic.
        for len in 0..=ttf.len() {
            let trunc = &ttf[..len];
            let res = std::panic::catch_unwind(AssertUnwindSafe(|| {
                FaceMetrics::parse(trunc, 0, 16.0)
            }));
            assert!(res.is_ok(), "parse panicked on truncation at {len} bytes");
            if let Ok(m) = res.unwrap() {
                for cp in [65u32, 86, 0x4E00, 0xD800, 0x11_0000] {
                    assert!(
                        m.advance_of(cp).is_finite(),
                        "trunc {len} advance U+{cp:04X} not finite"
                    );
                    assert!(m.kern_of(cp, 65).is_finite());
                }
                assert!(m.line_height_px().is_finite());
                assert!(m.ascender_px().is_finite());
                assert!(m.descender_px().is_finite());
            }
        }

        // Single-byte corruption at every offset: flip every bit pattern
        // sampled (0xFF and 0x01). Parse must never panic; when it
        // succeeds, queries stay finite and within plausible bounds.
        for i in 0..ttf.len() {
            for flip in [0xFFu8, 0x01] {
                let mut bad = ttf.clone();
                bad[i] ^= flip;
                let res = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    FaceMetrics::parse(&bad, 0, 16.0)
                }));
                assert!(
                    res.is_ok(),
                    "parse panicked on corruption at byte {i} flip {flip:#04X}"
                );
                if let Ok(m) = res.unwrap() {
                    // font_size is validated finite at parse, so every
                    // derived metric must be finite.
                    assert!(m.ascender_px().is_finite(), "corrupt {i} ascender");
                    assert!(m.descender_px().is_finite(), "corrupt {i} descender");
                    assert!(m.line_height_px().is_finite(), "corrupt {i} line height");
                    for cp in [65u32, 0x4E00, 0x1F600] {
                        let adv = m.advance_of(cp);
                        assert!(adv.is_finite(), "corrupt {i} x{flip:02X} advance U+{cp:04X}");
                        assert!(adv >= 0.0, "advance must never be negative");
                    }
                    assert!(m.kern_of(65, 86).is_finite(), "corrupt {i} kern");
                }
            }
        }
    }

    /// Replace one or more tables in a fixture SFNT and rebuild the table
    /// directory offsets/lengths so parser bounds checks see self-consistent
    /// table records (isolating table-internal corruption from directory
    /// corruption).
    fn rebuild_sfnt_with_replacements(
        base_ttf: &[u8],
        replacements: &[([u8; 4], Vec<u8>)],
    ) -> Vec<u8> {
        let num_tables = u16::from_be_bytes([base_ttf[4], base_ttf[5]]) as usize;
        let mut tables: Vec<([u8; 4], Vec<u8>)> = Vec::with_capacity(num_tables);
        for i in 0..num_tables {
            let rec = 12 + i * 16;
            let tag = [
                base_ttf[rec],
                base_ttf[rec + 1],
                base_ttf[rec + 2],
                base_ttf[rec + 3],
            ];
            let offset = u32::from_be_bytes([
                base_ttf[rec + 8],
                base_ttf[rec + 9],
                base_ttf[rec + 10],
                base_ttf[rec + 11],
            ]) as usize;
            let length = u32::from_be_bytes([
                base_ttf[rec + 12],
                base_ttf[rec + 13],
                base_ttf[rec + 14],
                base_ttf[rec + 15],
            ]) as usize;
            let data = replacements
                .iter()
                .find(|(t, _)| *t == tag)
                .map(|(_, d)| d.clone())
                .unwrap_or_else(|| base_ttf[offset..offset + length].to_vec());
            tables.push((tag, data));
        }
        tables.sort_by_key(|t| t.0);

        let count = tables.len() as u16;
        let entry_selector = (31u32 - u32::from(count).leading_zeros()) as u16;
        let search_range = (1u16 << entry_selector) * 16;
        let range_shift = count * 16 - search_range;

        let mut out = Vec::new();
        out.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        out.extend_from_slice(&count.to_be_bytes());
        out.extend_from_slice(&search_range.to_be_bytes());
        out.extend_from_slice(&entry_selector.to_be_bytes());
        out.extend_from_slice(&range_shift.to_be_bytes());

        let mut offset = 12 + tables.len() * 16;
        let mut blobs = Vec::new();
        for (tag, data) in &tables {
            out.extend_from_slice(tag);
            out.extend_from_slice(&0u32.to_be_bytes());
            out.extend_from_slice(&(offset as u32).to_be_bytes());
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            let mut padded = data.clone();
            while padded.len() % 4 != 0 {
                padded.push(0);
            }
            offset += padded.len();
            blobs.extend_from_slice(&padded);
        }
        out.extend_from_slice(&blobs);
        out
    }

    /// M944: cmap format 4 `idRangeOffset` arithmetic is u16-wrapping per the
    /// OpenType spec. Deliberately point `idRangeOffset` past the end of the
    /// subtable and past the end of the whole font file: lookup must either
    /// resolve a glyph inside bounds or fall back to `.notdef` (advance of
    /// glyph 0 = 500 units -> 8.0 px at 16px / 1000 upem), never panic or read
    /// out-of-bounds memory. Also verify hmtx clamping for `glyphId >= numberOfHMetrics`
    /// (TrueType spec: glyphs past `numberOfHMetrics` reuse the last advance).
    #[test]
    fn cmap_format4_id_range_offset_bounds_and_hmtx_clamp() {
        use std::panic::AssertUnwindSafe;

        let base = fixture::build_minimal_ttf();

        // Single-segment format 4 + sentinel: segment [0x0041..=0x0043], delta=0,
        // idRangeOffset pointing near/past subtable end.
        let build_cmap_with_range_offset = |range_offset: u16, declared_len: u16| -> Vec<u8> {
            let mut sub = Vec::new();
            sub.extend_from_slice(&4u16.to_be_bytes());
            sub.extend_from_slice(&declared_len.to_be_bytes());
            sub.extend_from_slice(&0u16.to_be_bytes()); // language
            sub.extend_from_slice(&4u16.to_be_bytes()); // segCountX2 = 2 segments
            sub.extend_from_slice(&4u16.to_be_bytes()); // searchRange
            sub.extend_from_slice(&1u16.to_be_bytes()); // entrySelector
            sub.extend_from_slice(&0u16.to_be_bytes()); // rangeShift
            sub.extend_from_slice(&[0x00, 0x43, 0xFF, 0xFF]); // endCode: 0x43, 0xFFFF
            sub.extend_from_slice(&0u16.to_be_bytes()); // reservedPad
            sub.extend_from_slice(&[0x00, 0x41, 0xFF, 0xFF]); // startCode: 0x41, 0xFFFF
            sub.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]); // idDelta: 0, 1
            sub.extend_from_slice(&range_offset.to_be_bytes()); // idRangeOffset[0]
            sub.extend_from_slice(&0u16.to_be_bytes()); // idRangeOffset[1]
            // Pad or append glyphIdArray sentinel depending on declared length.
            while sub.len() < usize::from(declared_len).min(128) {
                sub.push(0xFF);
            }
            let mut cmap = Vec::new();
            cmap.extend_from_slice(&0u16.to_be_bytes()); // version
            cmap.extend_from_slice(&1u16.to_be_bytes()); // numTables
            cmap.extend_from_slice(&3u16.to_be_bytes()); // platform 3 (Windows)
            cmap.extend_from_slice(&1u16.to_be_bytes()); // encoding 1 (Unicode BMP)
            cmap.extend_from_slice(&12u32.to_be_bytes()); // offset
            cmap.extend_from_slice(&sub);
            cmap
        };

        let notdef_advance = {
            let m = FaceMetrics::parse(&base, 0, 16.0).unwrap();
            m.advance_of(0x1F600)
        };
        assert!((notdef_advance - 8.0).abs() < 1e-4);

        // idRangeOffset values chosen to land: inside glyphIdArray, at exact end,
        // past subtable end, and wrapping u16 address arithmetic.
        for range_offset in [8u16, 10, 12, 14, 16, 0x7FF0, 0xFFFE, 0xFFFF] {
            for declared_len in [28u16, 30, 32, 64, 1024, u16::MAX] {
                let cmap = build_cmap_with_range_offset(range_offset, declared_len);
                let ttf = rebuild_sfnt_with_replacements(&base, &[(*b"cmap", cmap)]);
                let res = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    FaceMetrics::parse(&ttf, 0, 16.0)
                }));
                assert!(
                    res.is_ok(),
                    "parse panicked for format 4 range_offset={range_offset} len={declared_len}"
                );
                let Ok(m) = res.unwrap() else { continue };
                for cp in [0x41u32, 0x42, 0x43, 0x44, 0xFFFF, 0xD800, u32::MAX] {
                    let adv_res = std::panic::catch_unwind(AssertUnwindSafe(|| m.advance_of(cp)));
                    assert!(
                        adv_res.is_ok(),
                        "advance_of panicked for range_offset={range_offset} len={declared_len} cp={cp:#X}"
                    );
                    let adv = adv_res.unwrap();
                    assert!(adv.is_finite() && adv >= 0.0, "non-finite/negative advance {adv}");
                    let bbox_res = std::panic::catch_unwind(AssertUnwindSafe(|| m.glyph_bbox(cp)));
                    assert!(bbox_res.is_ok(), "glyph_bbox panicked for cp={cp:#X}");
                }
                assert_eq!(m.kern_of(0xD800, 0x41), 0.0);
            }
        }

        // hmtx clamp: 4 glyphs in maxp, but only numberOfHMetrics=2 advances in
        // hhea/hmtx. Glyph 0 advance=400 (6.4px), glyph 1 advance=700 (11.2px);
        // glyph 2 (U+4E00) and glyph 3 must both reuse the last advance 700 (11.2px),
        // never glyph 0 and never panic. Unmapped/surrogate still use glyph 0 (6.4px).
        // Map U+4E00 to glyph 2 and U+4E01 to glyph 3
        // via a clean single-record format 12 subtable with 2 groups.
        let mut sub12 = Vec::new();
        sub12.extend_from_slice(&12u16.to_be_bytes()); // format
        sub12.extend_from_slice(&0u16.to_be_bytes()); // reserved
        sub12.extend_from_slice(&40u32.to_be_bytes()); // length = 16 + 2*12
        sub12.extend_from_slice(&0u32.to_be_bytes()); // language
        sub12.extend_from_slice(&2u32.to_be_bytes()); // numGroups = 2
        for (start, end, gid) in [(0x4E00u32, 0x4E00u32, 2u32), (0x4E01, 0x4E01, 3)] {
            sub12.extend_from_slice(&start.to_be_bytes());
            sub12.extend_from_slice(&end.to_be_bytes());
            sub12.extend_from_slice(&gid.to_be_bytes());
        }
        let mut cmap12_only = Vec::new();
        cmap12_only.extend_from_slice(&0u16.to_be_bytes());
        cmap12_only.extend_from_slice(&1u16.to_be_bytes());
        cmap12_only.extend_from_slice(&3u16.to_be_bytes());
        cmap12_only.extend_from_slice(&10u16.to_be_bytes()); // Windows UCS-4
        cmap12_only.extend_from_slice(&12u32.to_be_bytes());
        cmap12_only.extend_from_slice(&sub12);

        let mut hmtx = Vec::new();
        for adv in [400u16, 700] {
            hmtx.extend_from_slice(&adv.to_be_bytes());
            hmtx.extend_from_slice(&0i16.to_be_bytes());
        }
        let ttf = rebuild_sfnt_with_replacements(
            &base,
            &[
                (*b"cmap", cmap12_only),
                (*b"hhea", fixture::build_hhea(800, -200, 0, 2)),
                (*b"hmtx", hmtx),
            ],
        );
        let m = FaceMetrics::parse(&ttf, 0, 16.0).expect("valid hmtx clamp fixture must parse");
        assert!((m.advance_of(0x4E00) - 11.2).abs() < 1e-4, "glyph 2 uses last hmtx advance");
        assert!((m.advance_of(0x4E01) - 11.2).abs() < 1e-4, "glyph 3 uses last hmtx advance");
        assert!((m.advance_of(0xD800) - 6.4).abs() < 1e-4, "surrogate uses glyph 0 advance");
        assert!((m.advance_of(0x0041) - 6.4).abs() < 1e-4, "unmapped uses glyph 0 advance");
        assert_eq!(m.glyph_bbox(0x4E00).unwrap_err(), GlyphBBoxCode::NoOutline);

        // Extreme numberOfHMetrics values: 0 and > numGlyphs / hmtx length must
        // never panic at parse or query time.
        for (num_hmetrics, hmtx_len) in [(0u16, 0usize), (0, 8), (u16::MAX, 4), (u16::MAX, 16), (10, 12)] {
            let ttf = rebuild_sfnt_with_replacements(
                &base,
                &[
                    (*b"hhea", fixture::build_hhea(800, -200, 0, num_hmetrics)),
                    (*b"hmtx", vec![0x03; hmtx_len]),
                ],
            );
            let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&ttf, 0, 16.0)));
            assert!(res.is_ok(), "parse panicked for numberOfHMetrics={num_hmetrics}");
            if let Ok(m) = res.unwrap() {
                for cp in [0x41u32, 0x4E00, 0xD800] {
                    let adv = m.advance_of(cp);
                    assert!(adv.is_finite() && adv >= 0.0);
                }
            }
        }
    }

    /// M944: cmap format 12 segmented coverage with `numGroups` or `length`
    /// inconsistent with the buffer size, overlapping/reversed groups, and
    /// code points near `u32::MAX` must never panic: out-of-range lookups
    /// return `.notdef` advance (glyph 0 = 8.0px) and glyph 0 never leaks out
    /// of `glyph_bbox` as `Ok`.
    #[test]
    fn cmap_format12_malformed_groups_and_bounds() {
        use std::panic::AssertUnwindSafe;

        let base = fixture::build_minimal_ttf();

        let make_cmap12 = |num_groups: u32, declared_len: u32, groups: &[(u32, u32, u32)]| -> Vec<u8> {
            let mut sub = Vec::new();
            sub.extend_from_slice(&12u16.to_be_bytes());
            sub.extend_from_slice(&0u16.to_be_bytes());
            sub.extend_from_slice(&declared_len.to_be_bytes());
            sub.extend_from_slice(&0u32.to_be_bytes());
            sub.extend_from_slice(&num_groups.to_be_bytes());
            for &(s, e, g) in groups {
                sub.extend_from_slice(&s.to_be_bytes());
                sub.extend_from_slice(&e.to_be_bytes());
                sub.extend_from_slice(&g.to_be_bytes());
            }
            let mut cmap = Vec::new();
            cmap.extend_from_slice(&0u16.to_be_bytes());
            cmap.extend_from_slice(&1u16.to_be_bytes());
            cmap.extend_from_slice(&0u16.to_be_bytes()); // Unicode platform
            cmap.extend_from_slice(&4u16.to_be_bytes()); // encoding 4 (UCS-4)
            cmap.extend_from_slice(&12u32.to_be_bytes());
            cmap.extend_from_slice(&sub);
            cmap
        };

        type Cmap12Case = (u32, u32, Vec<(u32, u32, u32)>);
        let cases: Vec<Cmap12Case> = vec![
            (0, 16, vec![]),
            (1, 28, vec![(65, 65, 1)]),
            (5, 76, vec![(65, 65, 1)]), // numGroups exceeds actual records
            (u32::MAX, u32::MAX, vec![(65, 65, 1)]), // count overflow bait
            (1, 16, vec![(65, 65, 1)]), // length smaller than groups
            (1, 0, vec![(65, 65, 1)]),  // length = 0
            (1, 28, vec![(100, 50, 2)]), // start > end reversed range
            (2, 40, vec![(65, 70, 1), (60, 90, 2)]), // overlapping unsorted groups
            (1, 28, vec![(0x10_FFFF, 0x10_FFFF, 2)]), // last valid scalar
            (1, 28, vec![(0xD800, 0xDFFF, 2)]), // surrogate range in cmap
            (1, 28, vec![(0xFFFF_FFFF, 0xFFFF_FFFF, 0xFFFF_FFFF)]), // max u32 code point
            (1, 28, vec![(0xFFFF_FFFE, 0xFFFF_FFFF, u32::MAX)]), // glyphId overflow wrap
            (1, 28, vec![(65, 65, 0x1_0000)]), // startGlyphID > u16::MAX
            (1, 28, vec![(65, 65, 4)]), // glyphId >= maxp.numGlyphs (4)
        ];

        for (idx, (num_groups, len, groups)) in cases.iter().enumerate() {
            let cmap = make_cmap12(*num_groups, *len, groups);
            let ttf = rebuild_sfnt_with_replacements(&base, &[(*b"cmap", cmap)]);
            let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&ttf, 0, 16.0)));
            assert!(res.is_ok(), "case {idx}: parse panicked");
            let Ok(m) = res.unwrap() else { continue };
            for cp in [0x40u32, 0x41, 0x46, 0x5A, 0xD800, 0x10_FFFF, 0x11_0000, 0xFFFF_FFFE, 0xFFFF_FFFF] {
                let adv_res = std::panic::catch_unwind(AssertUnwindSafe(|| m.advance_of(cp)));
                assert!(adv_res.is_ok(), "case {idx}: advance_of({cp:#X}) panicked");
                let adv = adv_res.unwrap();
                assert!(adv.is_finite() && adv >= 0.0, "case {idx}: bad advance {adv}");
                // Format 12 lookup returning glyph 0 or out-of-maxp glyph must
                // never panic in glyph_bbox; out-of-scalar/surrogates are NoGlyph.
                let bbox_res = std::panic::catch_unwind(AssertUnwindSafe(|| m.glyph_bbox(cp)));
                assert!(bbox_res.is_ok(), "case {idx}: glyph_bbox({cp:#X}) panicked");
                if !(0xD800..=0xDFFF).contains(&cp) && cp <= 0x10_FFFF {
                    if let Ok(bbox) = bbox_res.unwrap() {
                        assert!(bbox.iter().all(|v| v.is_finite()));
                    }
                } else {
                    assert_eq!(bbox_res.unwrap(), Err(GlyphBBoxCode::NoGlyph));
                }
            }
            // Surrogates and > 0x10FFFF never kern even if cmap contains those codes.
            assert_eq!(m.kern_of(0xD800, 65), 0.0);
            assert_eq!(m.kern_of(0xFFFF_FFFF, 65), 0.0);
            assert!(m.kern_of(65, 65).is_finite());
        }

        // Valid format 12 mapping to glyph 4 when maxp.numGlyphs = 4 (out of range
        // for maxp): ttf-parser returns GlyphId(4); hmtx must clamp to last advance
        // or return None -> 0.0, never panic.
        let cmap = make_cmap12(1, 28, &[(0x20_000, 0x20_000, 4)]);
        let ttf = rebuild_sfnt_with_replacements(&base, &[(*b"cmap", cmap)]);
        if let Ok(m) = FaceMetrics::parse(&ttf, 0, 16.0) {
            let adv = m.advance_of(0x20_000);
            assert!(adv.is_finite() && adv >= 0.0);
            assert!(m.glyph_bbox(0x20_000).is_err());
        }
    }

    /// Wrap `body` as a single format subtable cmap with platform/encoding `(p, e)`.
    fn single_cmap(p: u16, e: u16, sub: &[u8]) -> Vec<u8> {
        let mut cmap = Vec::new();
        cmap.extend_from_slice(&0u16.to_be_bytes());
        cmap.extend_from_slice(&1u16.to_be_bytes());
        cmap.extend_from_slice(&p.to_be_bytes());
        cmap.extend_from_slice(&e.to_be_bytes());
        cmap.extend_from_slice(&12u32.to_be_bytes());
        cmap.extend_from_slice(sub);
        cmap
    }

    /// Minimal OpenType CFF2 font with one non-empty glyph (`glyph 1`) whose
    /// charstring is caller-supplied. No `glyf` table so `glyph_bbox` outlines via CFF2.
    fn build_cff2_ttf_with_charstring(glyph1_cs: &[u8]) -> Vec<u8> {
        // CFF2 header (5 bytes) + Top DICT.
        // Top DICT: charStringsOffset (op 17) and variationStoreOffset (op 12 24).
        // Use 5-byte `29` (i32 BE) operands so operand width never changes with offsets.
        let top_dict_len = 5 + 1 + 5 + 1; // (29 cs_off) (17) (29 vs_off) (24)
        let header_size = 5;
        let global_subrs_offset = header_size + top_dict_len;
        let global_subrs_len = 4; // count=0 INDEX: u32 0
        let vs_offset = global_subrs_offset + global_subrs_len;
        // ItemVariationStore (relative to vs_offset):
        // format=1 (2), regionListOffset (4) -> 2+4+2+4 = 12, ivdCount=1 (2), dataOffset[0]=14 (4) -> 14? Let's compute:
        // header part: format(2) + regionListOffset(4) + dataCount(2) + dataOffsets[0](4) = 12 bytes.
        // dataOffsets[0] is relative to start of ItemVariationStore -> 14? Let's place regionList at 12, length 4 -> data subtable at 16.
        // Wait: Stream::new_at(data, offset) in Table::parse skips length u16 BEFORE ItemVariationStore::parse!
        // Look at cff2.rs: `s.skip::<u16>(); // length` then `ItemVariationStore::parse(s)`.
        // So at vs_offset: length u16 (2 bytes), then ItemVariationStore starts at vs_offset + 2 (that's `s.data` inside parse!).
        // Inside ItemVariationStore::parse, `data = s.tail()?` is from AFTER format field? Let's read parser.rs `tail()`:
        // tail() returns &data[offset..] AFTER format u16? Let's verify tail() below — safer to put IVS data_offset pointing to vs_offset+2 + 12.
        let ivs_len = 2 + 12 + 4 + 6; // length(2) + ivs header(12) + regionList(4) + dataSubtable(6)
        let cs_offset = vs_offset + ivs_len;

        // Top DICT bytes: [29, cs_off(4), 17, 29, vs_off(4), 12, 24]
        let mut top_dict = Vec::new();
        top_dict.push(29);
        top_dict.extend_from_slice(&(cs_offset as i32).to_be_bytes());
        top_dict.push(17);
        top_dict.push(29);
        top_dict.extend_from_slice(&(vs_offset as i32).to_be_bytes());
        top_dict.push(24);
        assert_eq!(top_dict.len(), top_dict_len);

        let mut cff2 = Vec::new();
        cff2.extend_from_slice(&[2, 0, header_size as u8]);
        cff2.extend_from_slice(&(top_dict_len as u16).to_be_bytes());
        cff2.extend_from_slice(&top_dict);
        // Global Subrs INDEX (empty, u32 count = 0)
        cff2.extend_from_slice(&0u32.to_be_bytes());
        assert_eq!(cff2.len(), vs_offset);

        // VariationStore block (prefixed with 2-byte length skipped by cff2.rs).
        // Inside ItemVariationStore::parse, `data = s.tail()?` — let's check what `tail()` returns
        // (offset 0 = start of ItemVariationStore, i.e. right after the skipped length).
        // We'll point dataOffset[0] to 12 + 4 = 16 (after region list of axisCount=0, regionCount=0 -> 4 bytes).
        cff2.extend_from_slice(&20u16.to_be_bytes()); // length (informational here)
        cff2.extend_from_slice(&1u16.to_be_bytes()); // IVS format = 1
        cff2.extend_from_slice(&12u32.to_be_bytes()); // regionListOffset = 12 (from start of IVS body)
        cff2.extend_from_slice(&1u16.to_be_bytes()); // dataCount = 1
        cff2.extend_from_slice(&16u32.to_be_bytes()); // dataOffsets[0] = 16
        // regionList at body+12: axisCount = 0, regionCount = 0
        cff2.extend_from_slice(&0u16.to_be_bytes());
        cff2.extend_from_slice(&0u16.to_be_bytes());
        // data subtable at body+16: itemCount=0, shortDeltaCount=0, regionIndexCount=0
        cff2.extend_from_slice(&0u16.to_be_bytes());
        cff2.extend_from_slice(&0u16.to_be_bytes());
        cff2.extend_from_slice(&0u16.to_be_bytes());
        assert_eq!(cff2.len(), cs_offset);

        // CharStrings INDEX (u32 count = 2, offsetSize = 1):
        // 2 entries + end offset -> 3 offsets: [1, 1, 1 + glyph1_cs.len()] (1-based offsets)
        cff2.extend_from_slice(&2u32.to_be_bytes());
        cff2.push(1); // offsetSize = 1
        cff2.push(1); // obj 0 start = 0
        cff2.push(1); // obj 1 start = obj 0 end = 0 (empty charstring for .notdef)
        cff2.push((1 + glyph1_cs.len()) as u8); // obj 1 end
        cff2.extend_from_slice(glyph1_cs);

        // SFNT tables: head, hhea, hmtx, maxp, cmap (format 4 maps 'A' -> glyph 1), CFF2 (no glyf/loca!).
        let base = fixture::build_minimal_ttf();
        // Remove glyf and loca from table directory so outline_glyph falls through to CFF2.
        let num_tables = u16::from_be_bytes([base[4], base[5]]) as usize;
        let mut tables: Vec<([u8; 4], Vec<u8>)> = Vec::new();
        for i in 0..num_tables {
            let rec = 12 + i * 16;
            let tag = [base[rec], base[rec + 1], base[rec + 2], base[rec + 3]];
            if tag == *b"glyf" || tag == *b"loca" {
                continue;
            }
            let offset = u32::from_be_bytes([
                base[rec + 8], base[rec + 9], base[rec + 10], base[rec + 11],
            ]) as usize;
            let length = u32::from_be_bytes([
                base[rec + 12], base[rec + 13], base[rec + 14], base[rec + 15],
            ]) as usize;
            tables.push((tag, base[offset..offset + length].to_vec()));
        }
        tables.push((*b"CFF2", cff2));
        // Build SFNT manually with `tables` (including CFF2, excluding glyf/loca):
        tables.sort_by_key(|t| t.0);
        let count = tables.len() as u16;
        let entry_selector = (31u32 - u32::from(count).leading_zeros()) as u16;
        let search_range = (1u16 << entry_selector) * 16;
        let range_shift = count * 16 - search_range;
        let mut out = Vec::new();
        out.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        out.extend_from_slice(&count.to_be_bytes());
        out.extend_from_slice(&search_range.to_be_bytes());
        out.extend_from_slice(&entry_selector.to_be_bytes());
        out.extend_from_slice(&range_shift.to_be_bytes());
        let mut offset = 12 + tables.len() * 16;
        let mut blobs = Vec::new();
        for (tag, data) in &tables {
            out.extend_from_slice(tag);
            out.extend_from_slice(&0u32.to_be_bytes());
            out.extend_from_slice(&(offset as u32).to_be_bytes());
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            let mut padded = data.clone();
            while padded.len() % 4 != 0 {
                padded.push(0);
            }
            offset += padded.len();
            blobs.extend_from_slice(&padded);
        }
        out.extend_from_slice(&blobs);
        out
    }

    /// M944: u32 array counts in `ttcf` header and `cmap` format 10/12/13/14
    /// subtables must never reach ttf-parser's `read_array32` `debug_assert!`
    /// (`offset + count*SIZE <= u32::MAX`) or 32-bit `usize` wrap. Reject with a
    /// controlled `ShaperError` (non-zero code) / `.notdef` advance — never panic.
    #[test]
    fn u32_count_overflow_buffers_never_panic() {
        use std::panic::AssertUnwindSafe;

        // 1) TTC (`ttcf`) header with hostile `numFonts` u32 values.
        let ttf = fixture::build_minimal_ttf();
        for num_fonts in [0x3FFF_FFFFu32, 0x4000_0000, 0x4000_0001, 0x8000_0000, u32::MAX - 1, u32::MAX] {
            let mut ttc = Vec::new();
            ttc.extend_from_slice(b"ttcf");
            ttc.extend_from_slice(&0x0001_0000u32.to_be_bytes());
            ttc.extend_from_slice(&num_fonts.to_be_bytes());
            ttc.extend_from_slice(&0u32.to_be_bytes()); // tiny offsets array, way smaller than num_fonts*4
            ttc.extend_from_slice(&ttf);
            let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&ttc, 0, 16.0)));
            assert!(res.is_ok(), "TTC parse panicked for numFonts={num_fonts:#X}: {res:?}");
            let parsed = res.unwrap();
            assert!(parsed.is_err(), "TTC with numFonts={num_fonts:#X} and no offsets array must be rejected");
        }

        // 2) cmap format 12 and 13 `numGroups` u32 overflow bait.
        for format in [12u16, 13] {
            for count in [357_913_940u32, 357_913_941, 0x4000_0000, 0x8000_0000, u32::MAX] {
                let mut sub = Vec::new();
                sub.extend_from_slice(&format.to_be_bytes());
                sub.extend_from_slice(&0u16.to_be_bytes());
                sub.extend_from_slice(&u32::MAX.to_be_bytes()); // declared length
                sub.extend_from_slice(&0u32.to_be_bytes()); // language
                sub.extend_from_slice(&count.to_be_bytes());
                sub.extend_from_slice(&[0u8; 48]); // a few dummy group bytes, nowhere near count*12
                let cmap = single_cmap(3, 10, &sub);
                let font = rebuild_sfnt_with_replacements(&ttf, &[(*b"cmap", cmap)]);
                let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&font, 0, 16.0)));
                assert!(
                    res.is_ok(),
                    "cmap format {format} parse panicked for numGroups={count}: {res:?}"
                );
                if let Ok(Ok(m)) = res {
                    let adv = m.advance_of(65);
                    assert!(adv.is_finite());
                }
            }
        }

        // 3) cmap format 10 `numChars` u32 overflow bait (`GlyphId` SIZE = 2).
        for count in [u32::MAX / 2, 0x8000_0001, 0xFFFF_FFF0] {
            let mut sub = Vec::new();
            sub.extend_from_slice(&10u16.to_be_bytes());
            sub.extend_from_slice(&0u16.to_be_bytes());
            sub.extend_from_slice(&u32::MAX.to_be_bytes());
            sub.extend_from_slice(&0u32.to_be_bytes());
            sub.extend_from_slice(&65u32.to_be_bytes()); // firstCodePoint
            sub.extend_from_slice(&count.to_be_bytes());
            sub.extend_from_slice(&[0u8; 16]);
            // Non-unicode platform 2 (Mac) encoding 0: parsed by `for subtable in cmap.subtables`!
            let cmap = single_cmap(2, 0, &sub);
            let font = rebuild_sfnt_with_replacements(&ttf, &[(*b"cmap", cmap)]);
            let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&font, 0, 16.0)));
            assert!(res.is_ok(), "cmap format 10 parse panicked for count={count}: {res:?}");
        }

        // 4) cmap format 14 `numVarSelectorRecords` u32 overflow bait (SIZE = 11).
        // Format 14 is explicitly iterated by `check_cmap_unicode_formats` AND by
        // `Face::glyph_index` even though it is not a base mapping subtable!
        for count in [390_451_572u32, 390_451_573, 0x4000_0000, u32::MAX] {
            let mut sub = Vec::new();
            sub.extend_from_slice(&14u16.to_be_bytes());
            sub.extend_from_slice(&u32::MAX.to_be_bytes());
            sub.extend_from_slice(&count.to_be_bytes());
            sub.extend_from_slice(&[0u8; 22]);
            // Combine with a valid format 4 base cmap so cmap format check would
            // otherwise pass and `parse_face` returns Ok!
            let mut sub4 = fixture::build_cmap_format4();
            // build_cmap_format4() is a full cmap table (version + 2 records); extract its subtable at offset 20.
            sub4.drain(..20);
            let mut cmap = Vec::new();
            cmap.extend_from_slice(&0u16.to_be_bytes());
            cmap.extend_from_slice(&2u16.to_be_bytes());
            cmap.extend_from_slice(&0u16.to_be_bytes()); // Unicode platform
            cmap.extend_from_slice(&3u16.to_be_bytes());
            cmap.extend_from_slice(&20u32.to_be_bytes());
            cmap.extend_from_slice(&3u16.to_be_bytes()); // Unicode platform
            cmap.extend_from_slice(&5u16.to_be_bytes()); // UVS encoding
            let off14 = 20 + sub4.len();
            cmap.extend_from_slice(&(off14 as u32).to_be_bytes());
            cmap.extend_from_slice(&sub4);
            cmap.extend_from_slice(&sub);
            let font = rebuild_sfnt_with_replacements(&ttf, &[(*b"cmap", cmap)]);
            let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&font, 0, 16.0)));
            assert!(
                res.is_ok(),
                "cmap format 14 parse panicked for count={count}: {res:?}"
            );
            if let Ok(Ok(m)) = res {
                let adv_res = std::panic::catch_unwind(AssertUnwindSafe(|| m.advance_of(65)));
                assert!(adv_res.is_ok(), "cmap format 14 advance_of panicked for count={count}");
                assert!(adv_res.unwrap().is_finite());
            }
        }
    }

    /// M944: CFF2 charstring `blend` operator on an empty argument stack must
    /// not underflow ttf-parser's `ArgumentsStack` (which panics via `debug_assert`
    /// in debug and `self.data[self.len]` OOB index panic in release -> wasm trap).
    /// `glyph_bbox` must return a controlled `GlyphBBoxCode` error (`NoOutline`),
    /// never panic.
    #[test]
    fn cff2_hostile_charstrings_never_panic_in_glyph_bbox() {
        use std::panic::AssertUnwindSafe;

        // `[16]` = blend with empty stack; also test blend after stack already popped dry.
        let charstrings: Vec<Vec<u8>> = vec![
            vec![16],
            vec![28, 0, 0, 10, 16, 16], // push 0, callsubr(empty local subrs -> err), blend, blend
            vec![28, 0, 1, 15, 16],     // push 1, vsindex (no IVS regions -> err or ok), blend
            vec![16, 16, 16, 16],
        ];
        for (idx, cs) in charstrings.iter().enumerate() {
            let font = build_cff2_ttf_with_charstring(cs);
            let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&font, 0, 16.0)));
            assert!(res.is_ok(), "case {idx}: CFF2 parse panicked: {res:?}");
            let Ok(Ok(m)) = res else { continue };
            // 'A' maps to glyph 1 in the base fixture cmap. Query its bbox repeatedly.
            let bbox_res = std::panic::catch_unwind(AssertUnwindSafe(|| m.glyph_bbox(65)));
            assert!(
                bbox_res.is_ok(),
                "case {idx}: glyph_bbox panicked on hostile CFF2 charstring {cs:?}: {bbox_res:?}"
            );
            assert_eq!(
                bbox_res.unwrap(),
                Err(GlyphBBoxCode::NoOutline),
                "case {idx}: malformed charstring must report NoOutline"
            );
        }

        // Also fuzz every single-byte charstring and every pair of op bytes in CFF2
        // to make sure no other operator combination panics `glyph_bbox`.
        for b0 in 0u16..=255 {
            for b1 in [0u8, 1, 16, 28, 29, 255] {
                let font = build_cff2_ttf_with_charstring(&[b0 as u8, b1]);
                if let Ok(m) = FaceMetrics::parse(&font, 0, 16.0) {
                    let res = std::panic::catch_unwind(AssertUnwindSafe(|| m.glyph_bbox(65)));
                    assert!(
                        res.is_ok(),
                        "glyph_bbox panicked on CFF2 charstring [{b0}, {b1}]"
                    );
                }
            }
        }
    }

    fn build_gpos_with_single_lookup(lookup_type: u16, subtable: &[u8]) -> Vec<u8> {
        let mut script_list = Vec::new();
        script_list.extend_from_slice(&1u16.to_be_bytes());
        script_list.extend_from_slice(b"dflt");
        script_list.extend_from_slice(&8u16.to_be_bytes());
        script_list.extend_from_slice(&4u16.to_be_bytes());
        script_list.extend_from_slice(&0u16.to_be_bytes());
        script_list.extend_from_slice(&0u16.to_be_bytes());
        script_list.extend_from_slice(&0xFFFFu16.to_be_bytes());
        script_list.extend_from_slice(&1u16.to_be_bytes());
        script_list.extend_from_slice(&0u16.to_be_bytes());

        let mut feature_list = Vec::new();
        feature_list.extend_from_slice(&1u16.to_be_bytes());
        feature_list.extend_from_slice(b"kern");
        feature_list.extend_from_slice(&8u16.to_be_bytes());
        feature_list.extend_from_slice(&0u16.to_be_bytes());
        feature_list.extend_from_slice(&1u16.to_be_bytes());
        feature_list.extend_from_slice(&0u16.to_be_bytes());

        let mut lookup = Vec::new();
        lookup.extend_from_slice(&lookup_type.to_be_bytes());
        lookup.extend_from_slice(&0u16.to_be_bytes());
        lookup.extend_from_slice(&1u16.to_be_bytes());
        lookup.extend_from_slice(&8u16.to_be_bytes());
        lookup.extend_from_slice(subtable);

        let mut lookup_list = Vec::new();
        lookup_list.extend_from_slice(&1u16.to_be_bytes());
        lookup_list.extend_from_slice(&4u16.to_be_bytes());
        lookup_list.extend_from_slice(&lookup);

        let mut gpos = Vec::new();
        gpos.extend_from_slice(&1u16.to_be_bytes());
        gpos.extend_from_slice(&0u16.to_be_bytes());
        gpos.extend_from_slice(&10u16.to_be_bytes());
        gpos.extend_from_slice(&30u16.to_be_bytes());
        gpos.extend_from_slice(&44u16.to_be_bytes());
        gpos.extend_from_slice(&script_list);
        gpos.extend_from_slice(&feature_list);
        gpos.extend_from_slice(&lookup_list);
        gpos
    }

    /// M944: hostile GPOS structures reachable from `kern_of` must never panic.
    #[test]
    fn hostile_gpos_lookups_never_panic() {
        use std::panic::AssertUnwindSafe;

        let base = fixture::build_minimal_ttf_with_options(1000, true, false);

        // 1) Lookup type 4 (MarkToBase) inside `kern` feature with giant BaseArray AnchorMatrix.
        let mut mark_base = Vec::new();
        mark_base.extend_from_slice(&1u16.to_be_bytes()); // format 1
        mark_base.extend_from_slice(&20u16.to_be_bytes()); // markCoverageOffset
        mark_base.extend_from_slice(&24u16.to_be_bytes()); // baseCoverageOffset
        mark_base.extend_from_slice(&0xFFFFu16.to_be_bytes()); // classCount = 65535
        mark_base.extend_from_slice(&28u16.to_be_bytes()); // markArrayOffset
        mark_base.extend_from_slice(&30u16.to_be_bytes()); // baseArrayOffset
        mark_base.truncate(30);
        mark_base.extend_from_slice(&0xFFFFu16.to_be_bytes()); // baseCount = 65535
        mark_base.extend_from_slice(&0xFFFFu16.to_be_bytes()); // baseRecord[0]
        let gpos = build_gpos_with_single_lookup(4, &mark_base);
        let font = rebuild_sfnt_with_replacements(&base, &[(*b"GPOS", gpos)]);
        let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&font, 0, 16.0)));
        assert!(res.is_ok(), "parse panicked on hostile MarkToBase GPOS: {res:?}");
        if let Ok(Ok(m)) = res {
            let k = std::panic::catch_unwind(AssertUnwindSafe(|| m.kern_of(65, 86)));
            assert!(k.is_ok(), "kern_of panicked on hostile MarkToBase GPOS");
            assert!(k.unwrap().is_finite());
        }

        // 2) PairPos Format 2 with huge class counts (`class1Count * class2Count * record_len` > u32::MAX).
        let mut pair2 = Vec::new();
        pair2.extend_from_slice(&2u16.to_be_bytes());
        pair2.extend_from_slice(&18u16.to_be_bytes());
        pair2.extend_from_slice(&0x0004u16.to_be_bytes());
        pair2.extend_from_slice(&0x0004u16.to_be_bytes());
        pair2.extend_from_slice(&20u16.to_be_bytes());
        pair2.extend_from_slice(&26u16.to_be_bytes());
        pair2.extend_from_slice(&0xFFFFu16.to_be_bytes());
        pair2.extend_from_slice(&0xFFFFu16.to_be_bytes());
        pair2.extend_from_slice(&[0xFF, 0xFF]);
        pair2.extend_from_slice(&[0x01, 0x00, 0x00, 0x01, 0x00]);
        let gpos2 = build_gpos_with_single_lookup(2, &pair2);
        let font2 = rebuild_sfnt_with_replacements(&base, &[(*b"GPOS", gpos2)]);
        let res2 = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&font2, 0, 16.0)));
        assert!(res2.is_ok(), "parse panicked on hostile PairPos2 GPOS: {res2:?}");
        if let Ok(Ok(m)) = res2 {
            let k = std::panic::catch_unwind(AssertUnwindSafe(|| m.kern_of(65, 86)));
            assert!(k.is_ok(), "kern_of panicked on hostile PairPos2 GPOS");
            assert!(k.unwrap().is_finite());
        }

        // 3) GPOS header with FeatureVariations offset and huge `count`.
        let gpos3 = fixture::build_gpos_kern();
        let mut shifted = Vec::new();
        shifted.extend_from_slice(&1u16.to_be_bytes());
        shifted.extend_from_slice(&1u16.to_be_bytes()); // minor = 1
        shifted.extend_from_slice(&14u16.to_be_bytes()); // scriptListOffset
        shifted.extend_from_slice(&34u16.to_be_bytes()); // featureListOffset
        shifted.extend_from_slice(&48u16.to_be_bytes()); // lookupListOffset
        shifted.extend_from_slice(&84u32.to_be_bytes()); // variationsOffset placeholder
        shifted.extend_from_slice(&gpos3[10..]);
        let new_var_off = (shifted.len()) as u32;
        shifted[10..14].copy_from_slice(&new_var_off.to_be_bytes());
        shifted.extend_from_slice(&1u16.to_be_bytes()); // FeatureVariations major = 1
        shifted.extend_from_slice(&0u16.to_be_bytes()); // minor = 0
        shifted.extend_from_slice(&u32::MAX.to_be_bytes()); // featureVariationRecordCount
        shifted.extend_from_slice(&[0u8; 16]);
        let font3 = rebuild_sfnt_with_replacements(&base, &[(*b"GPOS", shifted)]);
        let res3 = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&font3, 0, 16.0)));
        assert!(res3.is_ok(), "parse panicked on hostile FeatureVariations count: {res3:?}");
        if let Ok(Ok(m)) = res3 {
            assert!(m.kern_of(65, 86).is_finite());
        }

        // Normal GPOS still kerns via GPOS PairPos (-40 units -> -0.64px at 16px / 1000 upem).
        let gpos_only = fixture::build_minimal_ttf_with_options(1000, false, true);
        let m2 = FaceMetrics::parse(&gpos_only, 0, 16.0).unwrap();
        assert!((m2.kern_of(65, 86) - (-40.0 * 16.0 / 1000.0)).abs() < 1e-4);
    }

    fn build_minimal_fvar() -> Vec<u8> {
        let mut fvar = Vec::new();
        fvar.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        fvar.extend_from_slice(&10u16.to_be_bytes()); // axesArrayOffset
        fvar.extend_from_slice(&2u16.to_be_bytes()); // reserved
        fvar.extend_from_slice(&1u16.to_be_bytes()); // axisCount = 1
        fvar.extend_from_slice(b"wght");
        fvar.extend_from_slice(&100u32.to_be_bytes());
        fvar.extend_from_slice(&400u32.to_be_bytes());
        fvar.extend_from_slice(&900u32.to_be_bytes());
        fvar.extend_from_slice(&0u16.to_be_bytes());
        fvar.extend_from_slice(&256u16.to_be_bytes());
        assert_eq!(fvar.len(), 30);
        fvar
    }

    fn build_hvar_with_ivs_body(ivs_body: &[u8]) -> Vec<u8> {
        let mut hvar = Vec::new();
        hvar.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        hvar.extend_from_slice(&12u32.to_be_bytes()); // itemVariationStoreOffset = 12
        hvar.extend_from_slice(&0u32.to_be_bytes()); // advanceWidthMappingOffset = 0
        hvar.extend_from_slice(ivs_body);
        hvar
    }

    #[test]
    fn hostile_hvar_variation_store_never_panics() {
        use std::panic::AssertUnwindSafe;

        let base = fixture::build_minimal_ttf_with_options(1000, true, false);
        let mut cases: Vec<Vec<u8>> = Vec::new();
        {
            let mut ivs = Vec::new();
            ivs.extend_from_slice(&1u16.to_be_bytes());
            ivs.extend_from_slice(&u32::MAX.to_be_bytes());
            ivs.extend_from_slice(&0u16.to_be_bytes());
            ivs.extend_from_slice(&[0u8; 64]);
            cases.push(build_hvar_with_ivs_body(&ivs));
        }
        for (wdc, ric) in [(0x4000u16, 0x8000u16), (0x7FFFu16, 0xFFFFu16), (0x7FFFu16, 0x7FFFu16)] {
            let mut ivs = Vec::new();
            ivs.extend_from_slice(&1u16.to_be_bytes());
            ivs.extend_from_slice(&12u32.to_be_bytes());
            ivs.extend_from_slice(&1u16.to_be_bytes());
            ivs.extend_from_slice(&16u32.to_be_bytes());
            ivs.extend_from_slice(&[0u8; 4]);
            ivs.extend_from_slice(&10u16.to_be_bytes());
            ivs.extend_from_slice(&(0x8000u16 | wdc).to_be_bytes());
            ivs.extend_from_slice(&ric.to_be_bytes());
            ivs.extend_from_slice(&vec![0u8; (usize::from(ric) * 2) + 4096]);
            cases.push(build_hvar_with_ivs_body(&ivs));
        }

        for (i, hvar) in cases.iter().enumerate() {
            let font = rebuild_sfnt_with_replacements(
                &base,
                &[(*b"fvar", build_minimal_fvar()), (*b"HVAR", hvar.clone())],
            );
            let res = std::panic::catch_unwind(AssertUnwindSafe(|| FaceMetrics::parse(&font, 0, 16.0)));
            assert!(res.is_ok(), "case {i}: parse panicked: {res:?}");
            let Ok(Ok(m)) = res else { continue };
            for cp in [65u32, 86, 0x4E00, 0xD800] {
                let adv = std::panic::catch_unwind(AssertUnwindSafe(|| m.advance_of(cp)));
                assert!(adv.is_ok(), "case {i}: advance_of({cp}) panicked");
                assert!(adv.unwrap().is_finite(), "case {i}: non-finite advance");
            }
        }
    }

    /// Positive CFF2 control + exact `blend` underflow block through `glyph_bbox`.
    #[test]
    fn cff2_valid_box_still_outlines_and_empty_blend_is_blocked() {
        let mut rect = Vec::new();
        rect.push(239);
        rect.push(239);
        rect.push(21); // moveto(100, 100)
        rect.extend_from_slice(&[28, 0, 200, 28, 0, 0, 5]); // line_to(200, 0)
        rect.extend_from_slice(&[28, 0, 0, 28, 0, 200, 5]); // line_to(0, 200)
        rect.extend_from_slice(&[28, 0xFF, 0x38, 28, 0, 0, 5]); // line_to(-200, 0)

        let font_ok = build_cff2_ttf_with_charstring(&rect);
        let m_ok = FaceMetrics::parse(&font_ok, 0, 16.0).expect("CFF2 rectangle font must parse");
        let bbox_ok = m_ok.glyph_bbox(65).expect("valid CFF2 rectangle must have bbox");
        assert_eq!(bbox_ok, [100.0, 100.0, 300.0, 300.0], "valid CFF2 rectangle bbox");

        let mut vb = vec![139u8, 16]; // push 0; blend (n=0 -> valid non-empty entry, leaves empty stack)
        vb.extend_from_slice(&rect);
        let font_vb = build_cff2_ttf_with_charstring(&vb);
        let m_vb = FaceMetrics::parse(&font_vb, 0, 16.0).expect("valid blend CFF2 font must parse");
        assert_eq!(
            m_vb.glyph_bbox(65).expect("valid blend + rectangle must produce bbox"),
            [100.0, 100.0, 300.0, 300.0],
            "valid `blend` (with 1 item on stack) must still allow CFF2 outlining"
        );

        let mut hostile = vec![16u8]; // blend on empty stack
        hostile.extend_from_slice(&rect);
        let font_h = build_cff2_ttf_with_charstring(&hostile);
        let m_h = FaceMetrics::parse(&font_h, 0, 16.0).expect("font with CFF2 blend charstring must parse metrics");
        assert_eq!(m_h.glyph_bbox(65), Err(GlyphBBoxCode::NoOutline));
        assert!(m_h.advance_of(65).is_finite());
    }

    #[test]
    fn real_system_fonts_match_stock_ttf_parser() {
        let candidates = [
            "C:/Windows/Fonts/arial.ttf",
            "C:/Windows/Fonts/calibri.ttf",
            "C:/Windows/Fonts/consola.ttf",
            "C:/Windows/Fonts/tahoma.ttf",
            "C:/Windows/Fonts/segoeui.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        ];
        for path in candidates {
            let Ok(bytes) = std::fs::read(path) else { continue };
            let Ok(stock) = Face::parse(&bytes, 0) else { continue };
            let m = FaceMetrics::parse(&bytes, 0, 18.0).expect("real font must parse");
            assert_eq!(m.units_per_em(), u32::from(stock.units_per_em()), "{path} upem");
            let upem = f32::from(stock.units_per_em());
            let mut sample: Vec<u32> = (32u32..0x300).collect();
            sample.extend((0x4E00u32..0x4E40).collect::<Vec<_>>());
            sample.extend([0x1F600u32, 0xD800, 0x10FFFF, 0xFFFF, 0x110000]);
            for &cp in &sample {
                let ours = m.advance_of(cp);
                assert!(ours.is_finite(), "{path} non-finite advance U+{cp:X}");
                let expected = match char::from_u32(cp) {
                    Some(ch) => {
                        let g = stock.glyph_index(ch).unwrap_or(ttf_parser::GlyphId(0));
                        f32::from(stock.glyph_hor_advance(g).unwrap_or(0)) * 18.0 / upem
                    }
                    None => {
                        f32::from(stock.glyph_hor_advance(ttf_parser::GlyphId(0)).unwrap_or(0)) * 18.0 / upem
                    }
                };
                if crate::shaper::is_combining_mark_or_variation_selector(cp) {
                    assert_eq!(ours, 0.0, "{path} combining mark U+{cp:X}");
                } else {
                    assert!(
                        (ours - expected).abs() < 1e-3,
                        "{path} advance mismatch U+{cp:X}: ours={ours} stock={expected}"
                    );
                }
                assert!(m.kern_of(cp, 86).is_finite());
            }
        }
    }

    #[test]
    fn engine_caches_reset_across_parse_face_and_check_shaping_scratch_matches() {
        let ttf = fixture::build_minimal_ttf_with_gsub();
        let mut engine = Engine::new();
        let ptr = engine.ensure_input_capacity(ttf.len() as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);
        assert!((engine.advance_of(86) - 9.92).abs() < 1e-4);

        // Re-parsing the same staged bytes at a new size replaces FaceMetrics and its caches.
        assert_eq!(engine.parse_face(0, 32.0), 0);
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);
        assert!((engine.advance_of(86) - 19.84).abs() < 1e-4);

        // Staging code points over the input buffer does not affect the parsed metrics.
        let cps = [65u32, 86, 65, 86];
        let ptr = engine.ensure_input_capacity((cps.len() * 4) as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(cps.as_ptr() as *const u8, ptr, cps.len() * 4);
        }
        assert!((engine.advance_of(65) - 19.2).abs() < 1e-4);

        let via_engine = engine.check_shaping(cps.len() as u32);
        let via_metrics = engine.check_supported_shaping(&cps).code();
        assert_eq!(via_engine, via_metrics);
        assert_eq!(via_engine, ShapingCode::UnsupportedLigature.code());
        assert_eq!(engine.check_shaping(cps.len() as u32), via_engine);

        // fill_advances reads the same LE byte buffer as check_shaping.
        let ptr = engine.ensure_input_capacity((cps.len() * 4) as u32);
        unsafe {
            std::ptr::copy_nonoverlapping(cps.as_ptr() as *const u8, ptr, cps.len() * 4);
        }
        assert_eq!(engine.fill_advances(cps.len() as u32), cps.len() as u32);
        let base = engine.output_ptr();
        let out = unsafe { [*base, *base.add(1), *base.add(2), *base.add(3)] };
        assert!((out[0] - 19.2).abs() < 1e-4);
        assert!((out[1] - 19.84).abs() < 1e-4);
        assert_eq!(out[0].to_bits(), out[2].to_bits());
        assert_eq!(out[1].to_bits(), out[3].to_bits());
    }

    fn stage_bytes(engine: &mut Engine, bytes: &[u8]) {
        let ptr = engine.ensure_input_capacity(bytes.len() as u32);
        assert!(!ptr.is_null());
        if !bytes.is_empty() {
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
            }
        }
    }

    /// Copy the currently staged Font slot bytes (length = `Engine::input_len`).
    fn staged_bytes_copy(engine: &mut Engine) -> Vec<u8> {
        let len = engine.input_len() as usize;
        let ptr = engine.input_ptr();
        if len == 0 {
            return Vec::new();
        }
        unsafe { std::slice::from_raw_parts(ptr, len).to_vec() }
    }

    /// Mutable view of the currently staged Font slot bytes.
    fn staged_mut(engine: &mut Engine) -> &mut [u8] {
        let len = engine.input_len() as usize;
        let ptr = engine.input_ptr();
        unsafe { std::slice::from_raw_parts_mut(ptr, len) }
    }

    #[test]
    fn parse_face_reuses_resident_metrics_across_sizes_bit_exact() {
        let ttf = fixture::build_minimal_ttf_with_gsub();
        let sample: [u32; 10] = [
            65, 86, 32, 0x4E00, 0x4E01, 0x0301, 0xFE0F, 0x1F600, 0xD800, 0xFFFF,
        ];
        let pairs = [
            (65u32, 86u32),
            (86, 65),
            (65, 65),
            (32, 65),
            (0x4E00, 0x0301),
            (0xD800, 65),
        ];
        let assert_matches_fresh = |engine: &mut Engine, size: f32| {
            let fresh = FaceMetrics::parse(&ttf, 0, size).unwrap();
            let snap = engine.metrics_snapshot().expect("metrics must be present");
            assert_eq!(snap.units_per_em, fresh.units_per_em());
            assert_eq!(snap.font_hash, fresh.font_hash());
            assert_eq!(
                snap.ascender_px.to_bits(),
                fresh.ascender_px().to_bits(),
                "ascender size {size}"
            );
            assert_eq!(
                snap.descender_px.to_bits(),
                fresh.descender_px().to_bits(),
                "descender size {size}"
            );
            assert_eq!(
                snap.line_height_px.to_bits(),
                fresh.line_height_px().to_bits(),
                "line height size {size}"
            );
            assert_eq!(snap.font_size_px.to_bits(), size.to_bits());
            for &cp in &sample {
                assert_eq!(
                    engine.advance_of(cp).to_bits(),
                    fresh.advance_of(cp).to_bits(),
                    "advance U+{cp:X} size {size}"
                );
                let code = engine.glyph_bbox(cp);
                match fresh.glyph_bbox(cp) {
                    Ok(rect) => {
                        assert_eq!(code, 0, "bbox U+{cp:X} size {size}");
                        let base = engine.output_ptr();
                        let out = unsafe { [*base, *base.add(1), *base.add(2), *base.add(3)] };
                        assert_eq!(
                            out.map(f32::to_bits),
                            rect.map(f32::to_bits),
                            "bbox rect U+{cp:X} size {size}"
                        );
                    }
                    Err(e) => assert_eq!(code, e.code(), "bbox U+{cp:X} size {size}"),
                }
            }
            for &(left, right) in &pairs {
                assert_eq!(
                    engine.kern_of(left, right).to_bits(),
                    fresh.kern_of(left, right).to_bits(),
                    "kern ({left},{right}) size {size}"
                );
            }
        };

        let mut engine = Engine::new();
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_matches_fresh(&mut engine, 16.0);

        // Stage code points and run shaping so the resident face holds built GSUB candidates.
        let cps = [65u32, 86];
        let mut cp_bytes = Vec::new();
        for cp in cps {
            cp_bytes.extend_from_slice(&cp.to_le_bytes());
        }
        stage_bytes(&mut engine, &cp_bytes);
        assert_eq!(
            engine.check_shaping(2),
            ShapingCode::UnsupportedLigature.code()
        );
        let builds_before = engine.glyph_candidate_builds();
        assert!(builds_before > 0);

        // Restage the exact font bytes: same-size and changed-size parses reuse the resident
        // FaceMetrics (parsed face, decoded GSUB tables and candidate cache stay resident).
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.glyph_candidate_builds(), builds_before);
        assert_matches_fresh(&mut engine, 16.0);

        assert_eq!(engine.parse_face(0, 32.0), 0);
        assert_eq!(engine.glyph_candidate_builds(), builds_before);
        assert_matches_fresh(&mut engine, 32.0);

        // check_shaping at the new size uses the kept glyph/candidate caches (no rebuilds).
        stage_bytes(&mut engine, &cp_bytes);
        assert_eq!(
            engine.check_shaping(2),
            ShapingCode::UnsupportedLigature.code()
        );
        assert_eq!(engine.glyph_candidate_builds(), builds_before);

        // fill_advances at the reused size matches a fresh parse bit-for-bit.
        let fresh_32 = FaceMetrics::parse(&ttf, 0, 32.0).unwrap();
        let mut fresh_out = Vec::new();
        fresh_32.fill_advances(&sample, &mut fresh_out);
        let mut sample_bytes = Vec::new();
        for cp in sample {
            sample_bytes.extend_from_slice(&cp.to_le_bytes());
        }
        stage_bytes(&mut engine, &sample_bytes);
        assert_eq!(engine.fill_advances(sample.len() as u32), sample.len() as u32);
        let base = engine.output_ptr();
        let out = unsafe { std::slice::from_raw_parts(base, sample.len()) };
        for (i, expected) in fresh_out.iter().enumerate() {
            assert_eq!(out[i].to_bits(), expected.to_bits(), "fill advance {i} at 32px");
        }

        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.glyph_candidate_builds(), builds_before);
        assert_matches_fresh(&mut engine, 16.0);

        // -0.0 has different bits than +0.0 and must re-scale exactly like a fresh parse.
        assert_eq!(engine.parse_face(0, -0.0), 0);
        assert_matches_fresh(&mut engine, -0.0);

        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_matches_fresh(&mut engine, 16.0);
    }

    #[test]
    fn parse_face_reparses_on_source_change_and_errors_clear_metrics() {
        let ttc = fixture::build_minimal_ttc();
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &ttc);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);

        // Same bytes, different face index: must reparse, not reuse face 0's metrics.
        assert_eq!(engine.parse_face(1, 16.0), 0);
        assert_eq!(engine.units_per_em(), 2000);
        assert!((engine.advance_of(65) - 4.8).abs() < 1e-4);

        // Invalid sizes drop the parsed face, preserving prior error semantics.
        assert_eq!(
            engine.parse_face(1, -1.0),
            ShaperError::InvalidFontSize.code()
        );
        assert!(!engine.has_metrics());
        assert_eq!(engine.fill_advances(1), 0);
        assert_eq!(engine.glyph_bbox(65), GlyphBBoxCode::NoFace.code());

        stage_bytes(&mut engine, &ttc);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);

        // Same length but mutated source bytes must not reuse the resident metrics.
        staged_mut(&mut engine)[0] ^= 0xFF;
        assert_eq!(
            engine.parse_face(0, 16.0),
            ShaperError::UnknownMagic.code()
        );
        assert!(!engine.has_metrics());

        stage_bytes(&mut engine, &ttc);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);

        // Different valid font bytes (also different length) reparse cleanly.
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.units_per_em(), 1000);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);

        // Trailing bytes beyond the stored font bytes also bypass the reuse fast path.
        let ptr = engine.ensure_input_capacity(ttf.len() as u32 + 4);
        unsafe {
            std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
            std::ptr::write_bytes(ptr.add(ttf.len()), 0, 4);
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.units_per_em(), 1000);

        // Restoring the exact byte slice reuses again without error.
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.units_per_em(), 1000);
    }

    /// M128: `check_shaping` is fail-closed (43) when there is no parsed face or the requested
    /// code-point count exceeds/overflows the staged input buffer; a valid staged sequence
    /// still reports 0/41/42 exactly like `FaceMetrics::check_supported_shaping`.
    #[test]
    fn engine_check_shaping_fail_closed_on_short_or_missing_input() {
        let gsub = fixture::build_minimal_ttf_with_gsub();
        let mut engine = Engine::new();

        // No face parsed: never report Ok.
        assert_eq!(engine.check_shaping(0), ShapingCode::InvalidInput.code());
        assert_eq!(engine.check_shaping(2), ShapingCode::InvalidInput.code());
        assert_eq!(engine.check_shaping(u32::MAX), ShapingCode::InvalidInput.code());

        stage_bytes(&mut engine, &gsub);
        assert_eq!(engine.parse_face(0, 16.0), 0);

        let cps = [65u32, 86, 86, 65];
        let mut cp_bytes = Vec::new();
        for cp in cps {
            cp_bytes.extend_from_slice(&cp.to_le_bytes());
        }
        let fresh = FaceMetrics::parse(&gsub, 0, 16.0).unwrap();

        // Exact-fit buffer: every prefix count matches the slice API.
        stage_bytes(&mut engine, &cp_bytes);
        for count in 0..=cps.len() {
            assert_eq!(
                engine.check_shaping(count as u32),
                fresh.check_supported_shaping(&cps[..count]).code(),
                "count {count}"
            );
        }
        assert_eq!(engine.check_shaping(2), ShapingCode::UnsupportedLigature.code());

        // Under-sized buffers fail closed for any count that needs unread code points.
        for staged in 0..cp_bytes.len() {
            stage_bytes(&mut engine, &cp_bytes[..staged]);
            let available = staged / 4;
            for count in 0..=5u32 {
                let got = engine.check_shaping(count);
                if count as usize > available {
                    assert_eq!(
                        got,
                        ShapingCode::InvalidInput.code(),
                        "staged={staged} count={count} must fail closed"
                    );
                } else {
                    assert_eq!(
                        got,
                        fresh.check_supported_shaping(&cps[..count as usize]).code(),
                        "staged={staged} count={count}"
                    );
                }
            }
        }

        // Overflow / hostile counts fail closed and never panic.
        stage_bytes(&mut engine, &cp_bytes);
        for count in [
            u32::MAX,
            u32::MAX / 4,
            u32::MAX / 4 + 1,
            0x4000_0000,
            1_000_000,
        ] {
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                engine.check_shaping(count)
            }));
            assert!(res.is_ok(), "check_shaping({count}) panicked");
            assert_eq!(
                res.unwrap(),
                ShapingCode::InvalidInput.code(),
                "check_shaping({count}) must fail closed"
            );
        }

        // fill_advances stays fail-safe (0 written) on the same under-sized buffers.
        stage_bytes(&mut engine, &cp_bytes[..4]);
        assert_eq!(engine.fill_advances(2), 0);
        assert_eq!(engine.fill_advances(u32::MAX), 0);
        assert_eq!(engine.fill_advances(1), 1);
    }

    /// M128/M180: oversized `ensure_input_capacity` requests above the 64 MiB
    /// `audit-arena` Font slot cap fail closed with a null pointer without
    /// allocating, relocating or touching the staged bytes; ordinary growth and
    /// shrink stage the requested length while the arena keeps the high-water
    /// 64-byte-aligned capacity.
    #[test]
    fn engine_buffer_capacity_cap_refuses_oversized_requests() {
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let before_len = engine.input_len();
        assert_eq!(before_len as usize, ttf.len());
        let before_capacity = engine.input_capacity();
        assert!(before_capacity >= before_len);
        assert_eq!(before_capacity % audit_arena::SLOT_ALIGN as u32, 0);
        let before_ptr = engine.input_ptr();
        assert_eq!(before_ptr as usize % audit_arena::SLOT_ALIGN, 0);

        for bytes in [
            MAX_INPUT_CAPACITY + 1,
            MAX_INPUT_CAPACITY + 4096,
            u32::MAX - 1,
            u32::MAX,
        ] {
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                engine.ensure_input_capacity(bytes)
            }));
            assert!(res.is_ok(), "capacity request {bytes} panicked");
            let ptr = res.unwrap();
            assert!(
                ptr.is_null(),
                "refused request {bytes} must fail closed with a null pointer"
            );
            assert_eq!(
                engine.input_len(),
                before_len,
                "refused request {bytes} must leave the staged length unchanged"
            );
            assert_eq!(
                engine.input_capacity(),
                before_capacity,
                "refused request {bytes} must leave the Font slot capacity unchanged"
            );
            assert_eq!(
                engine.input_ptr(),
                before_ptr,
                "refused request {bytes} must leave the Font slot base unchanged"
            );
            assert_eq!(
                staged_bytes_copy(&mut engine),
                ttf,
                "refused request {bytes} must preserve staged bytes"
            );
            // The intact staged source still reuses the resident metrics (or reparses).
            assert_eq!(engine.parse_face(0, 16.0), 0, "after refused request {bytes}");
            assert_eq!(engine.units_per_em(), 1000);
        }

        // Ordinary growth and shrink below the cap stage the requested length
        // while the arena keeps the high-water 64-byte-aligned capacity.
        let grown = engine.ensure_input_capacity(64);
        assert!(!grown.is_null());
        assert_eq!(grown, before_ptr, "Font is the only populated slot: base stays put");
        assert_eq!(engine.input_len(), 64);
        assert!(engine.input_capacity() >= 64);
        assert_eq!(engine.input_capacity() % audit_arena::SLOT_ALIGN as u32, 0);
        let high_water = engine.input_capacity();
        let shrunk = engine.ensure_input_capacity(8);
        assert!(!shrunk.is_null());
        assert_eq!(shrunk, grown);
        assert_eq!(engine.input_len(), 8);
        assert_eq!(engine.input_capacity(), high_water);
        let zero = engine.ensure_input_capacity(0);
        assert!(!zero.is_null());
        assert_eq!(zero, grown);
        assert_eq!(engine.input_len(), 0);
        assert_eq!(engine.input_capacity(), high_water);
        assert_eq!(MAX_INPUT_CAPACITY, 64 * 1024 * 1024);
        assert_eq!(MAX_INPUT_CAPACITY, audit_arena::ARENA_MAX_BYTES as u32);
    }

    /// M180: repeated staging resets only the Font slot cursor, and growing
    /// another slot relocates the shared arena while preserving the staged Font
    /// bytes and updating the slot base pointer.
    #[test]
    fn engine_input_staging_uses_font_slot_and_survives_cross_slot_relocation() {
        let ttf = fixture::build_minimal_ttf();
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.input_len() as usize, ttf.len());
        assert_eq!(engine.parse_face(0, 16.0), 0);
        let layout_before = audit_arena::slot_layout();
        let font = audit_arena::FONT_SLOT.index();
        assert_eq!(layout_before.used[font], ttf.len());
        assert_eq!(layout_before.offsets[font], 0);
        assert!(layout_before.capacities[font] >= ttf.len());
        assert_eq!(layout_before.capacities[font] % audit_arena::SLOT_ALIGN, 0);
        let base_before = engine.input_ptr();
        assert_eq!(base_before as usize % audit_arena::SLOT_ALIGN, 0);
        assert_eq!(base_before, audit_arena::ptr(audit_arena::FONT_SLOT));

        // Repeat staging stays at the slot base and does not accumulate cursor
        // or capacity; smaller staging only resets the Font cursor.
        for _ in 0..8 {
            assert_eq!(engine.ensure_input_capacity(ttf.len() as u32), base_before);
        }
        assert_eq!(audit_arena::slot_layout(), layout_before);
        assert_eq!(engine.ensure_input_capacity(16), base_before);
        let shrunk = audit_arena::slot_layout();
        assert_eq!(shrunk.used[font], 16);
        assert_eq!(shrunk.capacities[font], layout_before.capacities[font]);
        assert_eq!(shrunk.relocation_epoch, layout_before.relocation_epoch);
        // Re-stage the font bytes (cursor restored to ttf.len()).
        stage_bytes(&mut engine, &ttf);
        assert_eq!(engine.parse_face(0, 16.0), 0);

        // Growing another namespace slot relocates the shared arena; the Font
        // cursor bytes are copied to the new location and input_ptr follows.
        audit_arena::stage_ensure(audit_arena::STYLE_SLOT, 1024).unwrap();
        let relocated_layout = audit_arena::slot_layout();
        let style = audit_arena::STYLE_SLOT.index();
        assert!(relocated_layout.relocation_epoch > layout_before.relocation_epoch);
        assert_eq!(relocated_layout.offsets[font], 0);
        assert_eq!(
            relocated_layout.offsets[style],
            layout_before.capacities[font],
            "Style is packed right after the Font slot capacity"
        );
        assert_eq!(relocated_layout.capacities[style], 1024);
        assert_eq!(relocated_layout.used[style], 1024);
        assert_eq!(relocated_layout.used[font], ttf.len());
        assert_eq!(relocated_layout.capacities[font], layout_before.capacities[font]);
        let relocated = engine.input_ptr();
        assert_eq!(relocated, audit_arena::ptr(audit_arena::FONT_SLOT));
        assert_ne!(relocated, base_before);
        assert_eq!(relocated as usize % audit_arena::SLOT_ALIGN, 0);
        assert_eq!(engine.input_capacity() as usize, relocated_layout.capacities[font]);
        assert_eq!(staged_bytes_copy(&mut engine), ttf);
        assert_eq!(engine.ensure_input_capacity(ttf.len() as u32), relocated);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.units_per_em(), 1000);
        assert_eq!(engine.font_hash(), fnv1a_32(&ttf));

        // Over-cap staging still fails closed after relocation.
        let before_over = audit_arena::slot_layout();
        assert!(engine
            .ensure_input_capacity(audit_arena::ARENA_MAX_BYTES as u32 + 1)
            .is_null());
        assert_eq!(audit_arena::slot_layout(), before_over);
        assert_eq!(engine.input_ptr(), relocated);
        assert_eq!(engine.input_len() as usize, ttf.len());
        assert_eq!(engine.parse_face(0, 16.0), 0);
    }

    /// M128: randomized-order size transitions through `Engine::parse_face` are bit-exact
    /// against a fresh `FaceMetrics` parse at each size, cache-resident reuse does not leak
    /// stale size-scaled values, and invalid sizes drop the face fail-closed.
    #[test]
    fn engine_size_transition_properties_bit_exact_and_invalid_sizes_fail_closed() {
        let ttf = fixture::build_minimal_ttf_with_outlines();
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &ttf);

        let sample: [u32; 10] = [
            65, 86, 32, 0x4E00, 0x4E01, 0x4E2D, 0x0301, 0x1F600, 0xD800, 0xFFFF,
        ];
        let pairs = [
            (65u32, 86u32),
            (86, 65),
            (65, 65),
            (0x4E00, 0x0301),
            (0xD800, 65),
            (0, 65),
        ];
        // Deterministic pseudo-random order over valid finite non-negative sizes, including
        // 0, -0.0, subnormal-ish, huge and repeated sizes.
        let sizes = [
            16.0f32, 32.0, 0.0, -0.0, 0.5, 100.0, f32::MAX, 16.0, 1e-30, 24.0, 0.0,
            f32::MIN_POSITIVE, 48.0, 32.0, -0.0, 16.0,
        ];
        for (step, &size) in sizes.iter().enumerate() {
            // Prime caches for the previous resident size before switching.
            if engine.has_metrics() {
                for &cp in &sample {
                    let _ = engine.advance_of(cp);
                    let _ = engine.glyph_bbox(cp);
                }
                for &(l, r) in &pairs {
                    let _ = engine.kern_of(l, r);
                }
            }
            assert_eq!(engine.parse_face(0, size), 0, "step {step} size {size:?}");
            let fresh = FaceMetrics::parse(&ttf, 0, size).unwrap();
            let snap = engine.metrics_snapshot().expect("metrics present after valid parse");
            assert_eq!(snap.units_per_em, fresh.units_per_em());
            assert_eq!(snap.font_hash, fresh.font_hash());
            assert_eq!(snap.ascender_px.to_bits(), fresh.ascender_px().to_bits(), "step {step} ascender");
            assert_eq!(snap.descender_px.to_bits(), fresh.descender_px().to_bits(), "step {step} descender");
            assert_eq!(snap.line_height_px.to_bits(), fresh.line_height_px().to_bits(), "step {step} line height");
            for &cp in &sample {
                assert_eq!(
                    engine.advance_of(cp).to_bits(),
                    fresh.advance_of(cp).to_bits(),
                    "step {step} size {size:?} advance U+{cp:X}"
                );
                let code = engine.glyph_bbox(cp);
                match fresh.glyph_bbox(cp) {
                    Ok(rect) => {
                        assert_eq!(code, 0, "step {step} size {size:?} bbox U+{cp:X}");
                        let base = engine.output_ptr();
                        let out = unsafe { [*base, *base.add(1), *base.add(2), *base.add(3)] };
                        assert_eq!(
                            out.map(f32::to_bits),
                            rect.map(f32::to_bits),
                            "step {step} size {size:?} bbox rect U+{cp:X}"
                        );
                    }
                    Err(e) => assert_eq!(
                        code,
                        e.code(),
                        "step {step} size {size:?} bbox U+{cp:X}"
                    ),
                }
            }
            for &(l, r) in &pairs {
                assert_eq!(
                    engine.kern_of(l, r).to_bits(),
                    fresh.kern_of(l, r).to_bits(),
                    "step {step} size {size:?} kern ({l},{r})"
                );
            }

            // Engine buffer path must agree bit-for-bit with the fresh slice path.
            let mut cp_bytes = Vec::new();
            for &cp in &sample {
                cp_bytes.extend_from_slice(&cp.to_le_bytes());
            }
            stage_bytes(&mut engine, &cp_bytes);
            assert_eq!(engine.fill_advances(sample.len() as u32), sample.len() as u32);
            let mut slice_out = Vec::new();
            assert_eq!(fresh.fill_advances(&sample, &mut slice_out), sample.len() as u32);
            let base = engine.output_ptr();
            let out = unsafe { std::slice::from_raw_parts(base, sample.len()) };
            for (i, expected) in slice_out.iter().enumerate() {
                assert_eq!(out[i].to_bits(), expected.to_bits(), "step {step} fill {i}");
            }
            // Restage font bytes for the next parse_face (source must match the resident face).
            stage_bytes(&mut engine, &ttf);
        }

        // Invalid sizes drop the resident face and every query fails closed.
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.5, -1.0, f32::MIN] {
            assert_eq!(
                engine.parse_face(0, bad),
                ShaperError::InvalidFontSize.code(),
                "bad size {bad:?}"
            );
            assert!(!engine.has_metrics(), "bad size {bad:?} must clear metrics");
            assert_eq!(engine.fill_advances(1), 0);
            assert_eq!(engine.glyph_bbox(65), GlyphBBoxCode::NoFace.code());
            assert_eq!(engine.check_shaping(1), ShapingCode::InvalidInput.code());
            // A valid size restores a fresh face.
            stage_bytes(&mut engine, &ttf);
            assert_eq!(engine.parse_face(0, 16.0), 0);
            assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);
        }
    }

    /// M128: face-index edge cases on TTC and non-TTC sources match stock `ttf-parser`
    /// accept/reject outcomes, including hostile index values and malformed TTC offsets.
    #[test]
    fn face_index_edges_match_stock_ttf_parser_and_fail_closed() {
        let ttc = fixture::build_minimal_ttc();

        // Valid TTC faces 0/1; every other index value is FaceIndexOutOfBounds with no metrics.
        let mut engine = Engine::new();
        stage_bytes(&mut engine, &ttc);
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.units_per_em(), 1000);
        assert!((engine.advance_of(65) - 9.6).abs() < 1e-4);
        assert_eq!(engine.parse_face(1, 16.0), 0);
        assert_eq!(engine.units_per_em(), 2000);
        assert!((engine.advance_of(65) - 4.8).abs() < 1e-4);
        for idx in [2u32, 3, 7, 0x8000_0000, u32::MAX - 1, u32::MAX] {
            assert_eq!(
                engine.parse_face(idx, 16.0),
                ShaperError::FaceIndexOutOfBounds.code(),
                "TTC index {idx}"
            );
            assert!(!engine.has_metrics(), "index {idx} must clear metrics");
            assert_eq!(engine.fill_advances(1), 0);
            assert_eq!(engine.glyph_bbox(65), GlyphBBoxCode::NoFace.code());
            assert_eq!(engine.check_shaping(1), ShapingCode::InvalidInput.code());
            assert_eq!(ttf_parser::Face::parse(&ttc, idx).err().map(ShaperError::from), Some(ShaperError::FaceIndexOutOfBounds));
        }
        // Recovering after out-of-bounds errors still works.
        assert_eq!(engine.parse_face(0, 16.0), 0);

        // Non-TTC sources reject any non-zero index exactly like stock ttf-parser.
        let ttf = fixture::build_minimal_ttf();
        stage_bytes(&mut engine, &ttf);
        for idx in [1u32, 2, 0xFFFF, u32::MAX] {
            assert_eq!(FaceMetrics::parse(&ttf, idx, 16.0).unwrap_err(), ShaperError::FaceIndexOutOfBounds);
            assert_eq!(
                ttf_parser::Face::parse(&ttf, idx).err().map(ShaperError::from),
                Some(ShaperError::FaceIndexOutOfBounds)
            );
            assert_eq!(engine.parse_face(idx, 16.0), ShaperError::FaceIndexOutOfBounds.code());
            assert!(!engine.has_metrics());
        }
        assert_eq!(engine.parse_face(0, 16.0), 0);
        assert_eq!(engine.units_per_em(), 1000);

        // TTC header edge cases: compare our parse with stock ttf-parser where stock is safe.
        let check_both = |bytes: &[u8], idx: u32, context: &str| -> Option<ShaperError> {
            let ours = FaceMetrics::parse(bytes, idx, 16.0).err();
            let stock = ttf_parser::Face::parse(bytes, idx).err().map(ShaperError::from);
            assert_eq!(ours, stock, "{context} idx {idx}");
            ours
        };

        // numFonts = 0: index 0 is out of bounds.
        let mut ttc0 = Vec::new();
        ttc0.extend_from_slice(b"ttcf");
        ttc0.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        ttc0.extend_from_slice(&0u32.to_be_bytes());
        assert_eq!(check_both(&ttc0, 0, "ttc numFonts=0"), Some(ShaperError::FaceIndexOutOfBounds));

        // Version field is ignored by both parsers (accepts arbitrary versions).
        for version in [0u32, 0x0002_0000, 0xDEAD_BEEF] {
            let mut v = ttc.clone();
            v[4..8].copy_from_slice(&version.to_be_bytes());
            assert_eq!(check_both(&v, 0, "ttc version"), None);
            assert_eq!(check_both(&v, 1, "ttc version face1"), None);
        }

        // Second face offset pointing at the TTC header / offsets array (< offsets_end):
        let mut self_ref = ttc.clone();
        self_ref[16..20].copy_from_slice(&0u32.to_be_bytes());
        assert_eq!(check_both(&self_ref, 1, "ttc self ref"), Some(ShaperError::MalformedFont));

        let mut into_offsets = ttc.clone();
        into_offsets[16..20].copy_from_slice(&16u32.to_be_bytes());
        assert_eq!(check_both(&into_offsets, 1, "ttc offset into array"), Some(ShaperError::MalformedFont));

        // Face offset past the buffer and exactly at the buffer end.
        let mut past_end = ttc.clone();
        past_end[16..20].copy_from_slice(&((ttc.len() + 1) as u32).to_be_bytes());
        assert_eq!(check_both(&past_end, 1, "ttc offset past end"), Some(ShaperError::MalformedFont));

        let mut at_end = ttc.clone();
        at_end[16..20].copy_from_slice(&(ttc.len() as u32).to_be_bytes());
        assert_eq!(check_both(&at_end, 1, "ttc offset at end"), Some(ShaperError::UnknownMagic));

        // Face offset pointing at a nested TTC header (magic = ttcf) or invalid magic.
        let face1_offset = u32::from_be_bytes([ttc[16], ttc[17], ttc[18], ttc[19]]) as usize;
        let mut nested = ttc.clone();
        nested[face1_offset..face1_offset + 4].copy_from_slice(b"ttcf");
        assert_eq!(check_both(&nested, 1, "ttc nested magic"), Some(ShaperError::UnknownMagic));

        let mut bad_magic = ttc.clone();
        bad_magic[face1_offset..face1_offset + 4].copy_from_slice(b"BAD!");
        assert_eq!(check_both(&bad_magic, 1, "ttc bad face magic"), Some(ShaperError::UnknownMagic));

        // Duplicate offsets are allowed by both parsers (two collection entries -> same face).
        let mut dup = ttc.clone();
        let face0_offset_bytes = ttc[12..16].to_vec();
        dup[16..20].copy_from_slice(&face0_offset_bytes);
        assert_eq!(check_both(&dup, 1, "ttc duplicate face offset"), None);
    }

    /// M213: the private borrowed-source stamp captures the staged Font slot
    /// window and reports every fail-closed rejection variant (truncated,
    /// stale relocation, cursor changed, stale pointer, out-of-slot, oversized).
    #[test]
    fn source_stamp_validates_window_membership_relocation_and_cursor() {
        std::thread::spawn(|| {
            let ttf = fixture::build_minimal_ttf();
            let mut engine = Engine::new();
            let ptr = engine.ensure_input_capacity(ttf.len() as u32);
            assert!(!ptr.is_null());
            unsafe {
                std::ptr::copy_nonoverlapping(ttf.as_ptr(), ptr, ttf.len());
            }
            assert_eq!(engine.parse_face(0, 16.0), 0);
            let stamp = engine.source.expect("parse must record a borrowed source stamp");
            assert_eq!(stamp.len, ttf.len());
            assert_eq!(stamp.base_addr, audit_arena::ptr(audit_arena::FONT_SLOT) as usize);
            assert_eq!(stamp.face_index, 0);
            assert_eq!(stamp.font_size_bits, 16.0f32.to_bits());
            assert_eq!(stamp.font_hash, fnv1a_32(&ttf));
            assert_eq!(stamp.validate(), Ok(()));

            // P1-1: a size-only reuse must update the recorded active size so a
            // later relocation / stale restage rebuilds at the new size.
            assert_eq!(engine.parse_face(0, 32.0), 0);
            let reused_stamp = engine.source.expect("reuse keeps the borrowed stamp");
            assert_eq!(reused_stamp.font_size_bits, 32.0f32.to_bits());
            assert_eq!(reused_stamp.font_hash, stamp.font_hash);
            assert_eq!(reused_stamp.len, stamp.len);
            assert_eq!(engine.metrics_snapshot().expect("snapshot").font_size_px, 32.0);

            // Truncated: external restage shrinks the cursor below the source.
            audit_arena::stage_ensure(audit_arena::FONT_SLOT, ttf.len() - 1).unwrap();
            assert_eq!(
                stamp.validate(),
                Err(ArenaInputError::Truncated {
                    offset: 0,
                    len: ttf.len(),
                    used: ttf.len() - 1
                })
            );

            // Out-of-slot: recorded length larger than the slot capacity window.
            let mut too_wide = stamp;
            let capacity = audit_arena::capacity(audit_arena::FONT_SLOT);
            too_wide.len = capacity + 1;
            assert_eq!(
                too_wide.validate(),
                Err(ArenaInputError::OutOfSlot {
                    offset: 0,
                    len: capacity + 1,
                    capacity
                })
            );

            // Oversized: recorded length above the 64 MiB arena cap.
            let mut oversized = stamp;
            oversized.len = MAX_INPUT_CAPACITY as usize + 1;
            assert_eq!(
                oversized.validate(),
                Err(ArenaInputError::Oversized {
                    len: MAX_INPUT_CAPACITY as usize + 1,
                    limit: MAX_INPUT_CAPACITY as usize
                })
            );

            // Cursor changed: same base/epoch but the staged cursor differs.
            audit_arena::stage_ensure(audit_arena::FONT_SLOT, ttf.len()).unwrap();
            let mut cursor_changed = stamp;
            cursor_changed.used = ttf.len() + 1;
            assert_eq!(
                cursor_changed.validate(),
                Err(ArenaInputError::SlotCursorChanged {
                    recorded: ttf.len() + 1,
                    current: ttf.len()
                })
            );

            // Stale pointer: recorded base differs without an epoch change.
            let mut stale_base = stamp;
            stale_base.base_addr = stamp.base_addr.wrapping_add(64);
            assert_eq!(
                stale_base.validate(),
                Err(ArenaInputError::StalePointer {
                    expected: stamp.base_addr.wrapping_add(64),
                    found: stamp.base_addr
                })
            );

            // Stale relocation: growing another slot bumps the arena epoch.
            audit_arena::stage_ensure(audit_arena::STYLE_SLOT, 256).unwrap();
            match stamp.validate() {
                Err(ArenaInputError::StaleRelocation { recorded, current }) => {
                    assert_eq!(recorded, stamp.relocation_epoch);
                    assert!(current > recorded, "relocation epoch must advance");
                }
                other => panic!("expected StaleRelocation, got {other:?}"),
            }
        })
        .join()
        .expect("fresh-thread source stamp test panicked");
    }
}

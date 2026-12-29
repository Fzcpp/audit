/**
 * CoreArena slot layout: pure-JS protocol layer over M104 `SharedArena`
 * (`shared-arena.mjs`) for the unified core's four namespace slots
 * (`font` / `style` / `layout` / `render`, cf. `capability-router.mjs`).
 *
 * This module is the JS half of the M112 CoreArena design
 * (`docs/13-P6-PERSISTENT-CORE.md` §7,
 * `docs/14-P6-SIDETABLE-METRICS-DESIGN.md` §5): one shared linear
 * memory, one deterministic slot table, every namespace staging its inputs
 * in its own slot. It performs no I/O and imports only `./shared-arena.mjs`
 * (no `node:` built-ins), so it is safe for browser, Node and wx bundles.
 *
 * Ownership boundary (M169): the canonical allocator is the Rust-owned
 * CoreArena inside `audit_core.wasm` (`crates/audit-core/src/arena.rs`).
 * This JS layout layer must never allocate over `core.memory` of the
 * loaded unified core — offset 0 holds wasm static data and
 * `__heap_base` (~1,140,752) starts the Rust heap, so a JS bump cursor
 * starting at 0 would overwrite both. A `CoreArenaLayout` may only wrap a
 * caller-owned `SharedArena` or a caller-owned raw buffer/memory that is
 * not the unified core's memory; `core-bootstrap.mjs` exposes only
 * non-allocating rust-owned metadata and never hands this layout a core
 * memory to allocate from.
 *
 * Slot table (deterministic):
 * - Slots are allocated lazily, in first-`ensure` order, from the arena's
 *   single bump cursor. A slot reservation starts at a cursor aligned up
 *   to the effective alignment (default `slotAlign` = 4096, overridable per
 *   constructor and raised per call via `options.align`; always a power of
 *   two in [1, 65536]).
 * - A fresh slot capacity is
 *   `alignUp(max(bytes, minSlotCapacity if bytes > 0), effectiveAlign)`.
 * - Expanding a slot beyond its capacity relocates it: a new reservation is
 *   bump-allocated at the cursor (old space is abandoned — the underlying
 *   arena has no free list), the old contents are copied byte-for-byte, and
 *   the slot generation increments so every older descriptor/view for that
 *   slot goes stale. Growth at most doubles: the new capacity is at least
 *   `max(bytes, 2 * oldCapacity)`, aligned up. Repeated `ensure` calls with
 *   a sufficient capacity never move the slot or the cursor.
 * - Per-slot requests are capped at `maxBytes` (default 64 MiB, the layout
 *   ABI cap from `abi-codec.mjs`): both the requested `byteLength` and the
 *   aligned capacity actually allocated (fresh slots included —
 *   `alignUp(max(bytes, minSlotCapacity), effectiveAlign)` and the doubling
 *   relocation capacity) must fit under the cap, failing before the arena
 *   is touched. The one exemption is a zero-length fresh slot, which
 *   allocates no bytes.
 *
 * Relocation after memory growth (ABI.md §1.5):
 * - Growing the underlying memory (by this layer's `ensure` or by any other
 *   namespace's `ensure_capacity`) detaches every JS typed view. Offsets
 *   and contents are preserved by wasm growth, so slot pointers stay
 *   numerically valid, but every previously issued view and descriptor is
 *   stale: `assertViewCurrent` / `assertDescriptor` throw `STALE_EPOCH`.
 *   Re-fetch through `ensure` / `view` (always built on the current buffer)
 *   — or read the offset again through `ptr(slot)` — to get live values.
 * - `sync()` reports the relocation (`relocated: true`) exactly once per
 *   detected epoch change, and also detects an external arena
 *   `reset`/`rewind` generation change, which invalidates every slot.
 * - `reset()` probes the arena operationally (`mark()`) before claiming
 *   success: on a detached/shrunk buffer it throws `DETACHED_BUFFER`
 *   without clearing slots or bumping the generation. A detached arena
 *   can never be recovered by reset; the layout stays unusable and every
 *   operation keeps failing closed with `DETACHED_BUFFER`.
 *
 * Fail-closed contract: unknown slots, invalid sizes/alignments, bounds
 * violations, foreign or stale descriptors/views, exhausted capacity and
 * detached/shrunk buffers all throw `CoreArenaLayoutError` with a stable
 * `code`. Failed operations never move the arena cursor, never partially
 * write, and never replace a slot record (allocation happens before any
 * layout state changes). The layout is the sole allocator over its arena
 * between resets; interleaved direct arena reservations by other owners
 * are the caller's responsibility by default (generation/epoch sync still
 * detects resets and growth). With the opt-in `strictCursor: true`
 * constructor option, `sync()` additionally fails closed with
 * `CURSOR_MOVED` when the arena cursor moved without a layout operation
 * (externally reserved bytes ahead of the layout's own high-water mark);
 * only the layout's own allocations, `reset()` and external resets/rewinds
 * may move the cursor under strict mode.
 */

import {
  ARENA_ERROR,
  ARENA_MAX_ALIGN,
  ARENA_VIEW_BYTES,
  SharedArena,
  SharedArenaError,
  createSharedArena,
  readF32LE,
  readF64LE,
  readU16LE,
  readU32LE,
  readU8,
  writeF32LE,
  writeF64LE,
  writeU16LE,
  writeU32LE,
  writeU8,
} from './shared-arena.mjs';

const OWN = Object.prototype.hasOwnProperty;

/** Canonical slot ids, in deterministic allocation/table order. */
export const CORE_ARENA_SLOTS = Object.freeze(['font', 'style', 'layout', 'render']);

/** Uppercase slot names (mission/ABI parlance) mapped to canonical ids. */
export const CORE_ARENA_SLOT = Object.freeze({
  FONT: 'font',
  STYLE: 'style',
  LAYOUT: 'layout',
  RENDER: 'render',
});

const SLOT_ALIASES = new Map([
  ['font', 'font'],
  ['FONT', 'font'],
  ['style', 'style'],
  ['STYLE', 'style'],
  ['layout', 'layout'],
  ['LAYOUT', 'layout'],
  ['render', 'render'],
  ['RENDER', 'render'],
]);

export const CORE_ARENA_DEFAULT_SLOT_ALIGN = 4096;
export const CORE_ARENA_DEFAULT_MIN_SLOT_CAPACITY = 4096;
/** Per-slot request cap (layout ABI staging cap, `abi-codec.mjs` MAX_BYTES). */
export const CORE_ARENA_MAX_BYTES = 64 * 1024 * 1024;

export const CORE_ARENA_LAYOUT_ERROR = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_ARENA: 'INVALID_ARENA',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_ALIGNMENT: 'INVALID_ALIGNMENT',
  MISALIGNED: 'MISALIGNED',
  BOUNDS: 'BOUNDS',
  RANGE: 'RANGE',
  OUT_OF_MEMORY: 'OUT_OF_MEMORY',
  UNKNOWN_SLOT: 'UNKNOWN_SLOT',
  NOT_ALLOCATED: 'NOT_ALLOCATED',
  STALE_GENERATION: 'STALE_GENERATION',
  STALE_SLOT: 'STALE_SLOT',
  STALE_EPOCH: 'STALE_EPOCH',
  FOREIGN_DESCRIPTOR: 'FOREIGN_DESCRIPTOR',
  FOREIGN_VIEW: 'FOREIGN_VIEW',
  DETACHED_BUFFER: 'DETACHED_BUFFER',
  GROW_UNSUPPORTED: 'GROW_UNSUPPORTED',
  GROW_FAILED: 'GROW_FAILED',
  CURSOR_MOVED: 'CURSOR_MOVED',
});

/** Short alias for `CORE_ARENA_LAYOUT_ERROR`. */
export const CORE_ARENA_ERROR = CORE_ARENA_LAYOUT_ERROR;

const E = CORE_ARENA_LAYOUT_ERROR;

export class CoreArenaLayoutError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'CoreArenaLayoutError';
    this.code = code;
    if (details && typeof details === 'object') {
      this.details = Object.freeze({ ...details });
      if (details.cause !== undefined) this.cause = details.cause;
    }
  }
}

function fail(code, message, details) {
  throw new CoreArenaLayoutError(code, message, details);
}

function wrapArenaError(error, label) {
  if (error instanceof CoreArenaLayoutError) return error;
  if (error instanceof SharedArenaError) {
    return new CoreArenaLayoutError(error.code, `${label}: ${error.message}`, { cause: error });
  }
  const code = error && typeof error.code === 'string' ? error.code : E.INVALID_ARGUMENT;
  return new CoreArenaLayoutError(code, `${label}: unexpected arena failure`, { cause: error });
}

function isArrayBufferLike(value) {
  return (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
  );
}

function assertOptionsObject(options, label) {
  if (options === undefined) return {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    fail(E.INVALID_OPTIONS, `${label} options must be an object`);
  }
  return options;
}

function assertSafeInteger(value, label) {
  if (!Number.isSafeInteger(value)) {
    fail(E.INVALID_ARGUMENT, `${label} must be a safe integer, got ${String(value)}`);
  }
}

function assertNonNegativeSafeInteger(value, label) {
  assertSafeInteger(value, label);
  if (value < 0) {
    fail(E.INVALID_ARGUMENT, `${label} must be >= 0, got ${value}`);
  }
}

function assertAlignment(value, label = 'align') {
  assertSafeInteger(value, label);
  if (value < 1 || value > ARENA_MAX_ALIGN || (value & (value - 1)) !== 0) {
    fail(E.INVALID_ALIGNMENT, `${label} must be a power of two in [1, ${ARENA_MAX_ALIGN}], got ${value}`);
  }
}

function alignUp(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0 ? value : value + (alignment - remainder);
}

function normalizeSlot(slotId) {
  if (typeof slotId === 'string') {
    if (SLOT_ALIASES.has(slotId)) return SLOT_ALIASES.get(slotId);
    const lower = slotId.toLowerCase();
    if (SLOT_ALIASES.has(lower)) return SLOT_ALIASES.get(lower);
  }
  fail(
    E.UNKNOWN_SLOT,
    `unknown core-arena slot ${String(slotId)} (expected one of: ${CORE_ARENA_SLOTS.join(', ')})`,
    { slot: slotId },
  );
}

export class CoreArenaLayout {
  #arena = null;
  #slots = new Map();
  #descriptors = new WeakSet();
  #descriptorMeta = new WeakMap();
  #viewMeta = new WeakMap();
  #generation = 0;
  #baselineArenaGeneration = 0;
  #lastEpoch = 0;
  #slotAlign = CORE_ARENA_DEFAULT_SLOT_ALIGN;
  #minSlotCapacity = CORE_ARENA_DEFAULT_MIN_SLOT_CAPACITY;
  #maxBytes = CORE_ARENA_MAX_BYTES;
  #growDefault = true;
  #strictCursor = false;
  #expectedCursor = null;

  /**
   * @param {SharedArena|object|ArrayBuffer} arenaOrSource - a `SharedArena`
   *   (from `./shared-arena.mjs`), a `WebAssembly.Memory`-like object with a
   *   live `.buffer`, or a fixed `ArrayBuffer`. Non-`SharedArena` sources get
   *   a wrapped `SharedArena` (options: `arenaOptions`).
   * @param {object} [options]
   * @param {number} [options.slotAlign=4096] - power of two in [1, 65536].
   * @param {number} [options.minSlotCapacity=4096] - minimum capacity of a
   *   fresh non-empty slot (before alignment).
   * @param {number} [options.maxBytes=67108864] - per-slot request cap
   *   (applies to the requested length and the aligned capacity allocated).
   * @param {boolean} [options.grow=true] - default for `ensure` growth.
   * @param {boolean} [options.strictCursor=false] - when true, `sync()`
   *   fails closed with `CURSOR_MOVED` if the arena cursor moved without a
   *   layout operation (interleaved foreign reservation).
   * @param {object} [options.arenaOptions] - forwarded to `SharedArena` when
   *   wrapping a raw source; rejected when a `SharedArena` is passed in.
   */
  constructor(arenaOrSource, options) {
    let arena;
    try {
      const opts = assertOptionsObject(options, 'CoreArenaLayout');
      const slotAlign = opts.slotAlign === undefined ? CORE_ARENA_DEFAULT_SLOT_ALIGN : opts.slotAlign;
      assertAlignment(slotAlign, 'slotAlign');
      this.#slotAlign = slotAlign;

      const minSlotCapacity =
        opts.minSlotCapacity === undefined ? CORE_ARENA_DEFAULT_MIN_SLOT_CAPACITY : opts.minSlotCapacity;
      assertNonNegativeSafeInteger(minSlotCapacity, 'minSlotCapacity');
      this.#minSlotCapacity = minSlotCapacity;

      const maxBytes = opts.maxBytes === undefined ? CORE_ARENA_MAX_BYTES : opts.maxBytes;
      assertNonNegativeSafeInteger(maxBytes, 'maxBytes');
      if (maxBytes < 1) {
        fail(E.INVALID_ARGUMENT, `maxBytes must be >= 1, got ${maxBytes}`);
      }
      this.#maxBytes = maxBytes;

      if (opts.grow !== undefined) {
        if (typeof opts.grow !== 'boolean') {
          fail(E.INVALID_OPTIONS, `grow option must be a boolean, got ${String(opts.grow)}`);
        }
        this.#growDefault = opts.grow;
      }

      if (opts.strictCursor !== undefined) {
        if (typeof opts.strictCursor !== 'boolean') {
          fail(E.INVALID_OPTIONS, `strictCursor option must be a boolean, got ${String(opts.strictCursor)}`);
        }
        this.#strictCursor = opts.strictCursor;
      }

      if (arenaOrSource instanceof SharedArena) {
        if (opts.arenaOptions !== undefined) {
          fail(E.INVALID_OPTIONS, 'arenaOptions is only valid when wrapping a raw memory source');
        }
        arena = arenaOrSource;
      } else if (
        isArrayBufferLike(arenaOrSource) ||
        (arenaOrSource !== null &&
          typeof arenaOrSource === 'object' &&
          'buffer' in arenaOrSource &&
          isArrayBufferLike(arenaOrSource.buffer))
      ) {
        arena = createSharedArena(arenaOrSource, opts.arenaOptions);
      } else {
        fail(
          E.INVALID_ARENA,
          'core-arena source must be a SharedArena, an ArrayBuffer, or a memory-like object with an ArrayBuffer .buffer',
        );
      }
    } catch (error) {
      if (error instanceof CoreArenaLayoutError) throw error;
      throw wrapArenaError(error, 'core-arena-layout construction');
    }
    this.#arena = arena;
    this.#baselineArenaGeneration = arena.generation;
    if (this.#strictCursor) this.#expectedCursor = arena.offset;
    this.#syncInternal();
  }

  /** The underlying `SharedArena` this layout allocates from. */
  get arena() {
    return this.#arena;
  }

  /** Alias for `arena`. */
  get sharedArena() {
    return this.#arena;
  }

  /** Layout generation (syncs first, like `bufferEpoch`); increments on `reset()` and external arena resets. */
  get generation() {
    this.#syncInternal();
    return this.#generation;
  }

  /** Current arena buffer epoch (syncs first; increments on growth). */
  get bufferEpoch() {
    this.#syncInternal();
    return this.#lastEpoch;
  }

  get slotAlign() {
    return this.#slotAlign;
  }

  get minSlotCapacity() {
    return this.#minSlotCapacity;
  }

  get maxBytes() {
    return this.#maxBytes;
  }

  /** Whether strict cursor checking is enabled. */
  get strictCursor() {
    return this.#strictCursor;
  }

  #syncInternal() {
    let epoch;
    let arenaGeneration;
    try {
      epoch = this.#arena.sync();
      arenaGeneration = this.#arena.generation;
      // Operational probe: throws DETACHED_BUFFER after a shrink/detach.
      this.#arena.mark();
    } catch (error) {
      throw wrapArenaError(error, 'core-arena-layout sync');
    }
    const relocated = epoch !== this.#lastEpoch;
    let resetDetected = false;
    if (arenaGeneration !== this.#baselineArenaGeneration) {
      this.#slots.clear();
      this.#generation += 1;
      this.#baselineArenaGeneration = arenaGeneration;
      resetDetected = true;
      if (this.#strictCursor) this.#expectedCursor = this.#arena.offset;
    } else if (this.#strictCursor && this.#arena.offset !== this.#expectedCursor) {
      fail(
        E.CURSOR_MOVED,
        `arena cursor moved to ${this.#arena.offset} without a layout operation (expected ${this.#expectedCursor}); interleaved foreign reservations are forbidden in strictCursor mode`,
        { expectedCursor: this.#expectedCursor, actualCursor: this.#arena.offset },
      );
    }
    this.#lastEpoch = epoch;
    return { bufferEpoch: epoch, relocated, resetDetected };
  }

  /**
   * Detect underlying buffer changes (growth relocation, external arena
   * reset, detach damage). Returns a frozen
   * `{ generation, bufferEpoch, relocated, resetDetected }` report;
   * `relocated` is true exactly once per epoch change, after which every
   * previously issued view/descriptor must be re-fetched. In strict-cursor
   * mode a cursor moved by a foreign reservation throws `CURSOR_MOVED`
   * instead of returning a report.
   */
  sync() {
    const result = this.#syncInternal();
    return Object.freeze({
      generation: this.#generation,
      bufferEpoch: result.bufferEpoch,
      relocated: result.relocated,
      resetDetected: result.resetDetected,
    });
  }

  #descriptorFor(record, byteLength) {
    const descriptor = Object.freeze({
      slot: record.slot,
      offset: record.offset,
      ptr: record.offset,
      capacity: record.capacity,
      byteLength,
      generation: this.#generation,
      slotGeneration: record.slotGeneration,
      bufferEpoch: this.#lastEpoch,
    });
    this.#descriptors.add(descriptor);
    this.#descriptorMeta.set(descriptor, { slot: record.slot });
    return descriptor;
  }

  /**
   * Ensure slot `slotId` holds at least `byteLength` bytes and return a
   * frozen pointer descriptor `{ slot, offset, ptr, capacity, byteLength,
   * generation, slotGeneration, bufferEpoch }` (offsets are wasm linear
   * memory byte offsets). Options: `align` (raises the slot alignment for
   * this allocation, power of two), `grow` (grow the backing memory instead
   * of failing with `OUT_OF_MEMORY`; default from constructor, true).
   * On failure nothing changes: no cursor movement, no slot replacement.
   */
  ensure(slotId, byteLength, options) {
    const slot = normalizeSlot(slotId);
    const opts = assertOptionsObject(options, 'ensure');
    if (opts.align !== undefined) assertAlignment(opts.align, 'align');
    let grow = this.#growDefault;
    if (opts.grow !== undefined) {
      if (typeof opts.grow !== 'boolean') {
        fail(E.INVALID_OPTIONS, `ensure grow option must be a boolean, got ${String(opts.grow)}`);
      }
      grow = opts.grow;
    }
    assertNonNegativeSafeInteger(byteLength, 'byteLength');
    if (byteLength > this.#maxBytes) {
      fail(E.BOUNDS, `ensure of ${byteLength} bytes exceeds maxBytes cap ${this.#maxBytes}`);
    }
    const effectiveAlign = Math.max(this.#slotAlign, opts.align === undefined ? 1 : opts.align);

    this.#syncInternal();
    const existing = this.#slots.get(slot);
    if (
      existing &&
      existing.capacity >= byteLength &&
      existing.offset % effectiveAlign === 0
    ) {
      existing.requested = byteLength;
      if (effectiveAlign > existing.align) existing.align = effectiveAlign;
      return this.#descriptorFor(existing, byteLength);
    }

    let desired = byteLength;
    if (existing) desired = Math.max(desired, existing.capacity * 2);
    if (byteLength > 0) desired = Math.max(desired, this.#minSlotCapacity);
    if (!Number.isSafeInteger(desired)) {
      fail(E.INVALID_ARGUMENT, 'ensure capacity overflows the safe integer range');
    }
    const newCapacity = alignUp(desired, effectiveAlign);
    if (!Number.isSafeInteger(newCapacity)) {
      fail(E.INVALID_ARGUMENT, 'ensure capacity overflows the safe integer range');
    }
    if (newCapacity > this.#maxBytes && byteLength > 0) {
      // The cap bounds the capacity actually allocated: fresh slots whose
      // minSlotCapacity/alignment rounding exceeds maxBytes, and doubling
      // relocations past the cap, both fail closed. A zero-length fresh
      // slot (newCapacity 0) is exempt: it allocates no bytes.
      fail(
        E.BOUNDS,
        `allocating slot ${slot} with aligned capacity ${newCapacity} bytes exceeds maxBytes cap ${this.#maxBytes}`,
      );
    }

    let reservation;
    try {
      reservation = this.#arena.reserve(newCapacity, { align: effectiveAlign, grow });
    } catch (error) {
      throw wrapArenaError(error, `core-arena ensure(${slot})`);
    }
    // The reservation may have grown memory (new buffer/epoch); re-sync so
    // the copy below and the descriptor use the current buffer. In
    // strict-cursor mode the arena cursor now legitimately moved by our own
    // reservation, so refresh the expected cursor before syncing.
    if (this.#strictCursor) this.#expectedCursor = this.#arena.offset;
    this.#syncInternal();

    if (existing && Math.min(existing.capacity, newCapacity) > 0) {
      try {
        const source = this.#arena.u8View(existing.reservation);
        const target = this.#arena.u8View(reservation);
        target.set(source.subarray(0, Math.min(existing.capacity, newCapacity)));
      } catch (error) {
        throw wrapArenaError(error, `core-arena ensure(${slot}) relocation copy`);
      }
    }

    const record = {
      slot,
      reservation,
      offset: reservation.offset,
      capacity: newCapacity,
      requested: byteLength,
      align: effectiveAlign,
      slotGeneration: existing ? existing.slotGeneration + 1 : 1,
    };
    this.#slots.set(slot, record);
    return this.#descriptorFor(record, byteLength);
  }

  /** Alias for `ensure` (ABI staging vocabulary). */
  alloc(slotId, byteLength, options) {
    return this.ensure(slotId, byteLength, options);
  }

  #record(slotId) {
    const slot = normalizeSlot(slotId);
    this.#syncInternal();
    const record = this.#slots.get(slot);
    if (!record) {
      fail(E.NOT_ALLOCATED, `core-arena slot ${slot} has no allocation; call ensure(${slot}, bytes) first`, {
        slot,
      });
    }
    try {
      this.#arena.assertCurrent(record.reservation);
    } catch (error) {
      throw wrapArenaError(error, `core-arena slot ${slot} validation`);
    }
    return record;
  }

  /** Current byte offset (`ptr`) of an allocated slot. Throws if unallocated. */
  ptr(slotId) {
    return this.#record(slotId).offset;
  }

  /** Alias for `ptr`. */
  offsetOf(slotId) {
    return this.ptr(slotId);
  }

  /** Reserved capacity in bytes of a slot (0 when unallocated). */
  capacity(slotId) {
    const slot = normalizeSlot(slotId);
    this.#syncInternal();
    const record = this.#slots.get(slot);
    return record ? record.capacity : 0;
  }

  /** Frozen state snapshot of one slot (unallocated slots report honestly). */
  slotState(slotId) {
    const slot = normalizeSlot(slotId);
    this.#syncInternal();
    const record = this.#slots.get(slot);
    if (!record) {
      return Object.freeze({
        slot,
        allocated: false,
        offset: null,
        ptr: null,
        capacity: 0,
        requestedBytes: 0,
        generation: this.#generation,
        slotGeneration: 0,
        bufferEpoch: this.#lastEpoch,
      });
    }
    return Object.freeze({
      slot,
      allocated: true,
      offset: record.offset,
      ptr: record.offset,
      capacity: record.capacity,
      requestedBytes: record.requested,
      generation: this.#generation,
      slotGeneration: record.slotGeneration,
      bufferEpoch: this.#lastEpoch,
    });
  }

  /** Deterministic whole-layout snapshot, slots in canonical order. */
  stats() {
    const sync = this.sync();
    let bufferByteLength;
    let arenaUsedBytes;
    let arenaRemainingBytes;
    try {
      bufferByteLength = this.#arena.bufferByteLength;
      arenaUsedBytes = this.#arena.usedBytes;
      arenaRemainingBytes = this.#arena.remainingBytes;
    } catch (error) {
      throw wrapArenaError(error, 'core-arena-layout stats');
    }
    return Object.freeze({
      generation: this.#generation,
      bufferEpoch: sync.bufferEpoch,
      relocated: sync.relocated,
      resetDetected: sync.resetDetected,
      bufferByteLength,
      arenaUsedBytes,
      arenaRemainingBytes,
      slotAlign: this.#slotAlign,
      minSlotCapacity: this.#minSlotCapacity,
      maxBytes: this.#maxBytes,
      slots: Object.freeze(CORE_ARENA_SLOTS.map((slot) => this.slotState(slot))),
    });
  }

  #assertRange(record, byteOffset, byteLength, label) {
    assertNonNegativeSafeInteger(byteOffset, 'byteOffset');
    assertNonNegativeSafeInteger(byteLength, 'byteLength');
    const end = byteOffset + byteLength;
    if (!Number.isSafeInteger(end) || end > record.capacity) {
      fail(
        E.BOUNDS,
        `${label} range [${byteOffset}, +${byteLength}) exceeds slot ${record.slot} capacity ${record.capacity}`,
      );
    }
  }

  #registerView(view, record, kind, absoluteOffset, byteLength) {
    this.#viewMeta.set(view, {
      slot: record.slot,
      kind,
      offset: absoluteOffset,
      byteLength,
      generation: this.#generation,
      slotGeneration: record.slotGeneration,
      bufferEpoch: this.#lastEpoch,
    });
    return view;
  }

  /**
   * Fresh typed view over a subrange of a slot, bound to the current buffer.
   * `kind` is one of `u8|u32|f32|f64`; `byteOffset`/`byteLength` default to
   * the remaining slot capacity. Misaligned offsets/lengths and out-of-slot
   * ranges fail closed before any view is created.
   */
  view(slotId, kind, byteOffset = 0, byteLength = undefined) {
    if (!OWN.call(ARENA_VIEW_BYTES, kind)) {
      fail(E.INVALID_ARGUMENT, `unknown view kind ${String(kind)} (expected u8|u32|f32|f64)`);
    }
    const record = this.#record(slotId);
    const length = byteLength === undefined ? record.capacity - byteOffset : byteLength;
    this.#assertRange(record, byteOffset, length, `view(${record.slot}, ${String(kind)})`);
    const elemBytes = ARENA_VIEW_BYTES[kind];
    const absolute = record.offset + byteOffset;
    if (absolute % elemBytes !== 0 || length % elemBytes !== 0) {
      fail(
        E.MISALIGNED,
        `view(${record.slot}, ${String(kind)}) at absolute offset ${absolute} with length ${length} is not ${elemBytes}-byte aligned`,
      );
    }
    let full;
    try {
      full = this.#arena.view(record.reservation, kind);
    } catch (error) {
      throw wrapArenaError(error, `core-arena view(${record.slot})`);
    }
    const startElem = byteOffset / elemBytes;
    const view = full.subarray(startElem, startElem + length / elemBytes);
    return this.#registerView(view, record, kind, absolute, length);
  }

  u8View(slotId, byteOffset, byteLength) {
    return this.view(slotId, 'u8', byteOffset, byteLength);
  }

  u32View(slotId, byteOffset, byteLength) {
    return this.view(slotId, 'u32', byteOffset, byteLength);
  }

  f32View(slotId, byteOffset, byteLength) {
    return this.view(slotId, 'f32', byteOffset, byteLength);
  }

  f64View(slotId, byteOffset, byteLength) {
    return this.view(slotId, 'f64', byteOffset, byteLength);
  }

  /** Fresh `DataView` over a subrange of a slot, bound to the current buffer. */
  dataView(slotId, byteOffset = 0, byteLength = undefined) {
    const record = this.#record(slotId);
    const length = byteLength === undefined ? record.capacity - byteOffset : byteLength;
    this.#assertRange(record, byteOffset, length, `dataView(${record.slot})`);
    let full;
    try {
      full = this.#arena.u8View(record.reservation);
    } catch (error) {
      throw wrapArenaError(error, `core-arena dataView(${record.slot})`);
    }
    const view = new DataView(full.buffer, full.byteOffset + byteOffset, length);
    return this.#registerView(view, record, 'dataView', record.offset + byteOffset, length);
  }

  #checkDescriptor(descriptor) {
    if (
      descriptor === null ||
      typeof descriptor !== 'object' ||
      !this.#descriptors.has(descriptor)
    ) {
      fail(E.FOREIGN_DESCRIPTOR, 'descriptor was not issued by this core-arena layout');
    }
    return this.#descriptorMeta.get(descriptor);
  }

  /**
   * Validate an `ensure` descriptor: issued by this layout, current layout
   * generation, not relocated (slot generation), not detached by growth
   * (buffer epoch), and in bounds. Returns the descriptor.
   */
  assertDescriptor(descriptor) {
    const meta = this.#checkDescriptor(descriptor);
    this.#syncInternal();
    if (descriptor.generation !== this.#generation) {
      fail(
        E.STALE_GENERATION,
        `descriptor generation ${descriptor.generation} is stale (current ${this.#generation}); re-ensure the slot`,
      );
    }
    const record = this.#slots.get(meta.slot);
    if (!record || record.slotGeneration !== descriptor.slotGeneration) {
      fail(E.STALE_SLOT, `descriptor for slot ${meta.slot} was relocated; re-fetch with ensure/ptr`);
    }
    if (descriptor.bufferEpoch !== this.#lastEpoch) {
      fail(
        E.STALE_EPOCH,
        `descriptor buffer epoch ${descriptor.bufferEpoch} predates growth (current ${this.#lastEpoch}); re-fetch with ensure/ptr`,
      );
    }
    try {
      this.#arena.assertCurrent(record.reservation);
    } catch (error) {
      throw wrapArenaError(error, `core-arena descriptor(${meta.slot}) validation`);
    }
    return descriptor;
  }

  /** Boolean predicate form of `assertDescriptor`; never throws. */
  isCurrent(descriptor) {
    try {
      this.assertDescriptor(descriptor);
      return true;
    } catch {
      return false;
    }
  }

  /** Alias for `isCurrent`. */
  isPtrCurrent(descriptor) {
    return this.isCurrent(descriptor);
  }

  /**
   * Validate a view issued by this layout: same generation checks as
   * `assertDescriptor`, so a view created before any memory growth is
   * reported stale (`STALE_EPOCH`) instead of silently reading a detached
   * buffer. Returns the view.
   */
  assertViewCurrent(view) {
    if (view === null || (typeof view !== 'object' && typeof view !== 'function')) {
      fail(E.FOREIGN_VIEW, 'view was not issued by this core-arena layout');
    }
    const meta = this.#viewMeta.get(view);
    if (!meta) {
      fail(E.FOREIGN_VIEW, 'view was not issued by this core-arena layout');
    }
    this.#syncInternal();
    if (meta.generation !== this.#generation) {
      fail(
        E.STALE_GENERATION,
        `view generation ${meta.generation} is stale (current ${this.#generation}); re-fetch the view`,
      );
    }
    const record = this.#slots.get(meta.slot);
    if (!record || record.slotGeneration !== meta.slotGeneration) {
      fail(E.STALE_SLOT, `view of slot ${meta.slot} was relocated; re-fetch the view`);
    }
    if (meta.bufferEpoch !== this.#lastEpoch) {
      fail(
        E.STALE_EPOCH,
        `view buffer epoch ${meta.bufferEpoch} predates growth (current ${this.#lastEpoch}); re-fetch the view`,
      );
    }
    return view;
  }

  /** Boolean predicate form of `assertViewCurrent`; never throws. */
  isViewCurrent(view) {
    try {
      this.assertViewCurrent(view);
      return true;
    } catch {
      return false;
    }
  }

  #slotDataView(slotId, byteOffset, size, label) {
    const record = this.#record(slotId);
    this.#assertRange(record, byteOffset, size, label);
    let full;
    try {
      full = this.#arena.u8View(record.reservation);
    } catch (error) {
      throw wrapArenaError(error, `core-arena ${label}(${record.slot})`);
    }
    return new DataView(full.buffer, full.byteOffset + byteOffset, size);
  }

  #leWrite(fn, slotId, byteOffset, size, label, value) {
    try {
      fn(this.#slotDataView(slotId, byteOffset, size, label), 0, value);
    } catch (error) {
      throw wrapArenaError(error, `core-arena ${label}`);
    }
  }

  #leRead(fn, slotId, byteOffset, size, label) {
    try {
      return fn(this.#slotDataView(slotId, byteOffset, size, label), 0);
    } catch (error) {
      throw wrapArenaError(error, `core-arena ${label}`);
    }
  }

  readU8(slotId, byteOffset) {
    return this.#leRead(readU8, slotId, byteOffset, 1, 'readU8');
  }

  writeU8(slotId, byteOffset, value) {
    this.#leWrite(writeU8, slotId, byteOffset, 1, 'writeU8', value);
  }

  readU16LE(slotId, byteOffset) {
    return this.#leRead(readU16LE, slotId, byteOffset, 2, 'readU16LE');
  }

  writeU16LE(slotId, byteOffset, value) {
    this.#leWrite(writeU16LE, slotId, byteOffset, 2, 'writeU16LE', value);
  }

  readU32LE(slotId, byteOffset) {
    return this.#leRead(readU32LE, slotId, byteOffset, 4, 'readU32LE');
  }

  writeU32LE(slotId, byteOffset, value) {
    this.#leWrite(writeU32LE, slotId, byteOffset, 4, 'writeU32LE', value);
  }

  readF32LE(slotId, byteOffset) {
    return this.#leRead(readF32LE, slotId, byteOffset, 4, 'readF32LE');
  }

  writeF32LE(slotId, byteOffset, value) {
    this.#leWrite(writeF32LE, slotId, byteOffset, 4, 'writeF32LE', value);
  }

  readF64LE(slotId, byteOffset) {
    return this.#leRead(readF64LE, slotId, byteOffset, 8, 'readF64LE');
  }

  writeF64LE(slotId, byteOffset, value) {
    this.#leWrite(writeF64LE, slotId, byteOffset, 8, 'writeF64LE', value);
  }

  /**
   * Copy `bytes` (a `Uint8Array`) into a slot at `byteOffset`. The full
   * range is bounds-checked before anything is written, so a failing call
   * never partially writes.
   */
  writeBytes(slotId, byteOffset, bytes) {
    if (!(bytes instanceof Uint8Array)) {
      fail(E.INVALID_ARGUMENT, 'writeBytes source must be a Uint8Array');
    }
    const record = this.#record(slotId);
    this.#assertRange(record, byteOffset, bytes.byteLength, 'writeBytes');
    let view;
    try {
      view = this.#arena.u8View(record.reservation);
    } catch (error) {
      throw wrapArenaError(error, `core-arena writeBytes(${record.slot})`);
    }
    view.set(bytes, byteOffset);
  }

  /** Copy out `byteLength` bytes from a slot as a fresh `Uint8Array`. */
  readBytes(slotId, byteOffset, byteLength) {
    const record = this.#record(slotId);
    this.#assertRange(record, byteOffset, byteLength, 'readBytes');
    let view;
    try {
      view = this.#arena.u8View(record.reservation);
    } catch (error) {
      throw wrapArenaError(error, `core-arena readBytes(${record.slot})`);
    }
    return view.slice(byteOffset, byteOffset + byteLength);
  }

  /** Copy slot bytes into a caller-supplied `Uint8Array` target. */
  readInto(slotId, byteOffset, target) {
    if (!(target instanceof Uint8Array)) {
      fail(E.INVALID_ARGUMENT, 'readInto target must be a Uint8Array');
    }
    const record = this.#record(slotId);
    this.#assertRange(record, byteOffset, target.byteLength, 'readInto');
    let view;
    try {
      view = this.#arena.u8View(record.reservation);
    } catch (error) {
      throw wrapArenaError(error, `core-arena readInto(${record.slot})`);
    }
    target.set(view.subarray(byteOffset, byteOffset + target.byteLength));
    return target;
  }

  /** Fill a slot range with a byte value (range is checked before writing). */
  fill(slotId, byteOffset, byteLength, value) {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      fail(E.RANGE, `fill value must be an integer in [0, 255], got ${String(value)}`);
    }
    const record = this.#record(slotId);
    this.#assertRange(record, byteOffset, byteLength, 'fill');
    let view;
    try {
      view = this.#arena.u8View(record.reservation);
    } catch (error) {
      throw wrapArenaError(error, `core-arena fill(${record.slot})`);
    }
    view.fill(value, byteOffset, byteOffset + byteLength);
  }

  /**
   * Reset every slot and start a new layout generation (delegates to the
   * arena reset; contents are not zeroed). All prior descriptors and views
   * go stale. Returns the new generation. The arena is probed operationally
   * (`mark()`) BEFORE anything changes: on a detached/shrunk buffer this
   * throws `DETACHED_BUFFER` without claiming success, clearing slots, or
   * bumping the generation — a detached arena can never be recovered, so
   * the layout stays consistently unusable instead of bricking behind a
   * false success.
   */
  reset() {
    try {
      this.#arena.mark();
    } catch (error) {
      throw wrapArenaError(error, 'core-arena-layout reset');
    }
    try {
      this.#arena.reset();
      this.#lastEpoch = this.#arena.sync();
    } catch (error) {
      throw wrapArenaError(error, 'core-arena-layout reset');
    }
    this.#slots.clear();
    this.#generation += 1;
    this.#baselineArenaGeneration = this.#arena.generation;
    if (this.#strictCursor) this.#expectedCursor = this.#arena.offset;
    return this.#generation;
  }
}

export function createCoreArenaLayout(arenaOrSource, options) {
  return new CoreArenaLayout(arenaOrSource, options);
}

/**
 * Canonical `CoreArena` layout reference for the JS side (M190).
 *
 * This module replaces the retired M146 independent JS arena allocator and
 * its fixed 4 KiB slot protocol. It holds no arena state, no backing buffer,
 * no bump cursor and no free list, and it imports nothing: it is a
 * non-allocating constants + pure layout model that mirrors the canonical
 * Rust `CoreArena` layout equations for inspection and parity checks.
 *
 * Ownership: the single canonical allocator is the Rust-owned `CoreArena` in
 * the zero-dependency `audit-arena` leaf crate
 * (`crates/audit-arena/src/lib.rs`, re-exported by
 * `crates/audit-core/src/arena.rs` and linked as one thread-local singleton
 * shared by the font/style/layout/render namespaces of `audit_core.wasm`).
 * JS must never allocate over `core.memory`: offset 0 holds wasm static data
 * and `__heap_base` starts the Rust heap, so a JS bump cursor over the
 * unified core memory would overwrite both. The `core-loader.mjs` / boot
 * resource loading path therefore exposes only non-allocating rust-owned
 * metadata whose constants come from this module.
 *
 * Canonical constants mirrored from `crates/audit-arena/src/lib.rs`:
 * - `SLOT_ALIGN` = 64 B. `ARENA_MAX_ALIGN` = `SLOT_ALIGN`: alignment larger
 *   than 64 is rejected fail-closed with `INVALID_ALIGNMENT` because backing
 *   storage guarantees only 64-byte base alignment. `DEFAULT_RESERVE_ALIGN`
 *   = 8 B, `SLOT_COUNT` = 4, `ARENA_MAX_BYTES` = 64 MiB total arena cap.
 * - Fixed slot order `FONT` (0), `STYLE` (1), `LAYOUT` (2), `RENDER` (3),
 *   canonical ids `font`, `style`, `layout`, `render`. Slots are packed in
 *   that fixed order regardless of the order operations touch them:
 *   `offset[0] = 0` and `offset[i] = sum(capacities[0..i])`.
 * - Minimum slot capacity is 0: a zero-byte request keeps a zero-capacity
 *   slot; a non-zero request rounds its capacity up to the 64-byte slot
 *   alignment, so every capacity and offset is a multiple of 64.
 * - Growth is exact align-up (`ensure`): the capacity becomes
 *   `alignUp(minBytes, 64)` when that exceeds the current capacity and is
 *   unchanged (relocated = false) otherwise. There is no doubling, no
 *   lazy per-slot reservation and no minimum slot floor.
 * - The total logical arena size is the sum of the four slot capacities and
 *   must stay `<= 64 MiB`; every failing operation is fail-closed with
 *   `OUT_OF_MEMORY` and leaves the input model unchanged.
 * - Capacity changes repack all four slots in fixed order and bump the
 *   relocation epoch once; `reset` keeps capacities/layout and bumps the
 *   generation. Cursors, bump reservations and atomic staging frames live
 *   only in the Rust core and are intentionally not modeled here.
 *
 * Design references: `docs/13-P6-PERSISTENT-CORE.md` §7 and
 * `docs/14-P6-SIDETABLE-METRICS-DESIGN.md` §5 (one canonical segment table
 * owned by the core; JS keeps no parallel arena protocol).
 *
 * Pure JS: no imports, no `node:` built-ins, no DOM/host globals, no dynamic
 * code generation, no typed arrays, buffers or wasm memory, LF endings.
 * Safe for browser, Node and wx bundles.
 */

/** Rust `SLOT_ALIGN`: deterministic slot alignment in bytes (64). */
export const CORE_ARENA_SLOT_ALIGN = 64;
/** Rust `ARENA_MAX_ALIGN` (`== SLOT_ALIGN`): largest accepted alignment (64). */
export const CORE_ARENA_MAX_ALIGN = 64;
/** Rust `DEFAULT_RESERVE_ALIGN`: default untyped reserve alignment (8). */
export const CORE_ARENA_DEFAULT_RESERVE_ALIGN = 8;
/** Rust `SLOT_COUNT`: number of fixed namespace slots (4). */
export const CORE_ARENA_SLOT_COUNT = 4;
/** Minimum fresh slot capacity: none (0), matching Rust `SlotState::default`. */
export const CORE_ARENA_MIN_SLOT_CAPACITY = 0;
/** Rust `ARENA_MAX_BYTES`: hard logical arena capacity cap (64 MiB total). */
export const CORE_ARENA_MAX_BYTES = 64 * 1024 * 1024;

/** Canonical slot ids in deterministic fixed layout order (`ArenaSlot::ALL`). */
export const CORE_ARENA_SLOTS = Object.freeze(['font', 'style', 'layout', 'render']);

/** Uppercase slot names (`ArenaSlot::name()`) mapped to canonical ids. */
export const CORE_ARENA_SLOT = Object.freeze({
  FONT: 'font',
  STYLE: 'style',
  LAYOUT: 'layout',
  RENDER: 'render',
});

/** Canonical id -> `ArenaSlot::name()` stable uppercase name. */
export const CORE_ARENA_SLOT_NAME = Object.freeze({
  font: 'FONT',
  style: 'STYLE',
  layout: 'LAYOUT',
  render: 'RENDER',
});

/** Canonical id -> dense `ArenaSlot::index()` in fixed layout order. */
export const CORE_ARENA_SLOT_INDEX = Object.freeze({
  font: 0,
  style: 1,
  layout: 2,
  render: 3,
});

/** Ownership markers: the canonical arena belongs to Rust, never to JS. */
export const CORE_ARENA_OWNER = 'rust';
export const CORE_ARENA_SOURCE = 'rust-owned';
export const CORE_ARENA_JS_ALLOCATES = false;

/** Frozen aggregate of every canonical constant mirrored from Rust. */
export const CORE_ARENA_CANONICAL_CONSTANTS = Object.freeze({
  slotAlign: CORE_ARENA_SLOT_ALIGN,
  maxAlign: CORE_ARENA_MAX_ALIGN,
  defaultReserveAlign: CORE_ARENA_DEFAULT_RESERVE_ALIGN,
  slotCount: CORE_ARENA_SLOT_COUNT,
  minSlotCapacity: CORE_ARENA_MIN_SLOT_CAPACITY,
  maxBytes: CORE_ARENA_MAX_BYTES,
  slots: CORE_ARENA_SLOTS,
  owner: CORE_ARENA_OWNER,
  source: CORE_ARENA_SOURCE,
  jsAllocates: CORE_ARENA_JS_ALLOCATES,
});

/** Stable error codes (Rust `ArenaError::as_str()` names where shared). */
export const CORE_ARENA_ERROR = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  UNKNOWN_SLOT: 'UNKNOWN_SLOT',
  INVALID_ALIGNMENT: 'INVALID_ALIGNMENT',
  MISALIGNED: 'MISALIGNED',
  OUT_OF_MEMORY: 'OUT_OF_MEMORY',
});

/** Short alias for `CORE_ARENA_ERROR`. */
export const CORE_ARENA_LAYOUT_ERROR = CORE_ARENA_ERROR;

const E = CORE_ARENA_ERROR;
const OWN = Object.prototype.hasOwnProperty;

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

function assertSafeInteger(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    fail(E.INVALID_ARGUMENT, `${label} must be a safe integer, got ${String(value)}`);
  }
}

function assertNonNegativeSafeInteger(value, label) {
  assertSafeInteger(value, label);
  if (value < 0) {
    fail(E.INVALID_ARGUMENT, `${label} must be >= 0, got ${value}`);
  }
}

const SLOT_ALIASES = new Map();
for (const slot of CORE_ARENA_SLOTS) {
  SLOT_ALIASES.set(slot, slot);
  SLOT_ALIASES.set(CORE_ARENA_SLOT_NAME[slot], slot);
}

/** Normalize a slot id / uppercase name to its canonical id, fail-closed. */
export function normalizeCoreArenaSlot(slotId) {
  if (typeof slotId === 'string') {
    if (SLOT_ALIASES.has(slotId)) return SLOT_ALIASES.get(slotId);
    const upper = slotId.toUpperCase();
    if (SLOT_ALIASES.has(upper)) return SLOT_ALIASES.get(upper);
  }
  fail(
    E.UNKNOWN_SLOT,
    `unknown core-arena slot ${String(slotId)} (expected one of: ${CORE_ARENA_SLOTS.join(', ')})`,
    { slot: slotId },
  );
}

/**
 * Rust `align_up(value, align)`: validate `align` is a power of two in
 * `[1, ARENA_MAX_ALIGN]` (fail-closed at 64) and round `value` up.
 */
export function coreArenaAlignUp(value, align = CORE_ARENA_SLOT_ALIGN) {
  assertNonNegativeSafeInteger(value, 'value');
  assertSafeInteger(align, 'align');
  if (align < 1 || align > CORE_ARENA_MAX_ALIGN || (align & (align - 1)) !== 0) {
    fail(
      E.INVALID_ALIGNMENT,
      `align must be a power of two in [1, ${CORE_ARENA_MAX_ALIGN}], got ${align}`,
    );
  }
  const remainder = value % align;
  if (remainder === 0) return value;
  const aligned = value + (align - remainder);
  if (!Number.isSafeInteger(aligned)) {
    fail(E.OUT_OF_MEMORY, `alignUp(${value}, ${align}) overflows the safe integer range`);
  }
  return aligned;
}

/**
 * Rust `CoreArena::ensure` capacity rounding: requests above the 64 MiB cap
 * fail closed with `OUT_OF_MEMORY`; otherwise capacity is rounded up to
 * `SLOT_ALIGN` (64).
 */
export function coreArenaAlignedCapacity(minBytes) {
  assertNonNegativeSafeInteger(minBytes, 'minBytes');
  if (minBytes > CORE_ARENA_MAX_BYTES) {
    fail(
      E.OUT_OF_MEMORY,
      `request of ${minBytes} bytes exceeds ARENA_MAX_BYTES ${CORE_ARENA_MAX_BYTES}`,
    );
  }
  return coreArenaAlignUp(minBytes, CORE_ARENA_SLOT_ALIGN);
}

/**
 * Exact align-up growth (no doubling): the next capacity is
 * `alignUp(minBytes, 64)` when that exceeds `currentCapacity`, otherwise
 * `currentCapacity` is retained.
 */
export function coreArenaGrowthCapacity(currentCapacity, minBytes) {
  assertNonNegativeSafeInteger(currentCapacity, 'currentCapacity');
  if (currentCapacity % CORE_ARENA_SLOT_ALIGN !== 0) {
    fail(
      E.MISALIGNED,
      `currentCapacity ${currentCapacity} is not a multiple of SLOT_ALIGN ${CORE_ARENA_SLOT_ALIGN}`,
    );
  }
  const aligned = coreArenaAlignedCapacity(minBytes);
  return aligned > currentCapacity ? aligned : currentCapacity;
}

/**
 * Rust `compute_layout`: pack the four slot capacities in fixed
 * `font`/`style`/`layout`/`render` order and enforce the 64 MiB total cap.
 * Missing slots default to capacity 0; every non-zero capacity must be a
 * multiple of `SLOT_ALIGN`.
 */
export function computeCoreArenaLayout(capacities) {
  if (capacities === null || typeof capacities !== 'object' || Array.isArray(capacities)) {
    fail(E.INVALID_ARGUMENT, 'capacities must be an object keyed by core-arena slot');
  }
  const bySlot = { font: 0, style: 0, layout: 0, render: 0 };
  const seen = new Set();
  for (const key of Object.keys(capacities)) {
    const slot = normalizeCoreArenaSlot(key);
    if (seen.has(slot)) {
      fail(E.INVALID_ARGUMENT, `duplicate capacity for core-arena slot ${slot}`);
    }
    seen.add(slot);
    const value = capacities[key];
    assertNonNegativeSafeInteger(value, `capacities.${slot}`);
    if (value % CORE_ARENA_SLOT_ALIGN !== 0) {
      fail(
        E.MISALIGNED,
        `capacity ${value} for slot ${slot} is not a multiple of SLOT_ALIGN ${CORE_ARENA_SLOT_ALIGN}`,
      );
    }
    bySlot[slot] = value;
  }
  const offsets = [];
  const caps = [];
  let total = 0;
  for (const slot of CORE_ARENA_SLOTS) {
    offsets.push(total);
    caps.push(bySlot[slot]);
    total += bySlot[slot];
    if (!Number.isSafeInteger(total) || total > CORE_ARENA_MAX_BYTES) {
      fail(
        E.OUT_OF_MEMORY,
        `core-arena layout total ${total} bytes exceeds ARENA_MAX_BYTES ${CORE_ARENA_MAX_BYTES}`,
      );
    }
  }
  return Object.freeze({
    slots: CORE_ARENA_SLOTS,
    offsets: Object.freeze(offsets),
    capacities: Object.freeze(caps),
    totalBytes: total,
  });
}

function assertLayoutSnapshot(layout) {
  if (layout === null || typeof layout !== 'object' || Array.isArray(layout)) {
    fail(E.INVALID_ARGUMENT, 'layout must be a snapshot from computeCoreArenaLayout');
  }
  const { offsets, capacities } = layout;
  if (!Array.isArray(offsets) || !Array.isArray(capacities)
    || offsets.length !== CORE_ARENA_SLOT_COUNT || capacities.length !== CORE_ARENA_SLOT_COUNT) {
    fail(E.INVALID_ARGUMENT, 'layout must carry four slot offsets and capacities');
  }
  for (let i = 0; i < CORE_ARENA_SLOT_COUNT; i += 1) {
    assertNonNegativeSafeInteger(offsets[i], `layout.offsets[${i}]`);
    assertNonNegativeSafeInteger(capacities[i], `layout.capacities[${i}]`);
  }
  assertNonNegativeSafeInteger(layout.totalBytes, 'layout.totalBytes');
  return layout;
}

/** Read one slot's fixed-order offset/capacity view from a layout snapshot. */
export function coreArenaSlotLayout(layout, slotId) {
  assertLayoutSnapshot(layout);
  const slot = normalizeCoreArenaSlot(slotId);
  const index = CORE_ARENA_SLOT_INDEX[slot];
  return Object.freeze({
    slot,
    name: CORE_ARENA_SLOT_NAME[slot],
    index,
    offset: layout.offsets[index],
    capacity: layout.capacities[index],
    totalBytes: layout.totalBytes,
  });
}

/**
 * Fresh canonical layout reference model: all four slots at capacity 0,
 * generation 1 and relocation epoch 0 (Rust `CoreArena::new`). The model
 * carries numbers only; it owns no memory and allocates nothing.
 */
export function createCoreArenaReferenceModel() {
  return Object.freeze({
    capacities: Object.freeze({ font: 0, style: 0, layout: 0, render: 0 }),
    generation: 1,
    relocationEpoch: 0,
  });
}

function normalizeReferenceModel(model) {
  if (model === null || typeof model !== 'object' || Array.isArray(model)) {
    fail(E.INVALID_ARGUMENT, 'core-arena reference model must be an object from createCoreArenaReferenceModel');
  }
  for (const key of Object.keys(model)) {
    if (key !== 'capacities' && key !== 'generation' && key !== 'relocationEpoch') {
      fail(E.INVALID_ARGUMENT, `unknown core-arena reference model field ${JSON.stringify(key)}`);
    }
  }
  const capacities = model.capacities;
  if (capacities === null || typeof capacities !== 'object' || Array.isArray(capacities)) {
    fail(E.INVALID_ARGUMENT, 'core-arena reference model capacities must be an object keyed by slot');
  }
  for (const key of Object.keys(capacities)) {
    if (!OWN.call(CORE_ARENA_SLOT_INDEX, key)) {
      fail(E.UNKNOWN_SLOT, `unknown core-arena slot ${String(key)} in reference model capacities`);
    }
  }
  const nextCapacities = {};
  for (const slot of CORE_ARENA_SLOTS) {
    if (!OWN.call(capacities, slot)) {
      fail(E.INVALID_ARGUMENT, `core-arena reference model capacities.${slot} is required`);
    }
    const value = capacities[slot];
    assertNonNegativeSafeInteger(value, `model.capacities.${slot}`);
    if (value % CORE_ARENA_SLOT_ALIGN !== 0) {
      fail(
        E.MISALIGNED,
        `model capacity ${value} for slot ${slot} is not a multiple of SLOT_ALIGN ${CORE_ARENA_SLOT_ALIGN}`,
      );
    }
    nextCapacities[slot] = value;
  }
  assertSafeInteger(model.generation, 'model.generation');
  if (model.generation < 1) {
    fail(E.INVALID_ARGUMENT, `model.generation must be >= 1, got ${model.generation}`);
  }
  assertNonNegativeSafeInteger(model.relocationEpoch, 'model.relocationEpoch');
  computeCoreArenaLayout(nextCapacities);
  return {
    capacities: nextCapacities,
    generation: model.generation,
    relocationEpoch: model.relocationEpoch,
  };
}

function freezeModel(current) {
  return Object.freeze({
    capacities: Object.freeze({ ...current.capacities }),
    generation: current.generation,
    relocationEpoch: current.relocationEpoch,
  });
}

/**
 * Pure Rust `CoreArena::ensure` transition for the layout reference model:
 * raise one slot capacity to `alignUp(minBytes, 64)` when that exceeds the
 * current capacity, repack the four fixed slots and bump the relocation
 * epoch. A request that already fits returns `relocated: false` without
 * changing capacities or the epoch. Exceeding the 64 MiB total cap fails
 * closed with `OUT_OF_MEMORY` and leaves the input model untouched.
 */
export function coreArenaEnsure(model, slotId, minBytes) {
  const current = normalizeReferenceModel(model);
  const slot = normalizeCoreArenaSlot(slotId);
  assertNonNegativeSafeInteger(minBytes, 'minBytes');
  const aligned = coreArenaAlignedCapacity(minBytes);
  const layout = computeCoreArenaLayout(current.capacities);
  const index = CORE_ARENA_SLOT_INDEX[slot];
  const currentCapacity = current.capacities[slot];
  if (aligned <= currentCapacity) {
    const nextModel = freezeModel(current);
    return Object.freeze({
      model: nextModel,
      layout,
      slot: Object.freeze({
        slot,
        name: CORE_ARENA_SLOT_NAME[slot],
        index,
        offset: layout.offsets[index],
        capacity: currentCapacity,
      }),
      totalBytes: layout.totalBytes,
      relocated: false,
      relocationEpoch: current.relocationEpoch,
    });
  }
  if (current.relocationEpoch >= Number.MAX_SAFE_INTEGER) {
    fail(E.INVALID_ARGUMENT, 'relocationEpoch overflows the safe integer range');
  }
  const nextCapacities = { ...current.capacities, [slot]: aligned };
  const nextLayout = computeCoreArenaLayout(nextCapacities);
  const nextModel = Object.freeze({
    capacities: Object.freeze(nextCapacities),
    generation: current.generation,
    relocationEpoch: current.relocationEpoch + 1,
  });
  return Object.freeze({
    model: nextModel,
    layout: nextLayout,
    slot: Object.freeze({
      slot,
      name: CORE_ARENA_SLOT_NAME[slot],
      index,
      offset: nextLayout.offsets[index],
      capacity: aligned,
    }),
    totalBytes: nextLayout.totalBytes,
    relocated: true,
    relocationEpoch: nextModel.relocationEpoch,
  });
}

/** Fixed-order layout snapshot for a reference model. */
export function coreArenaLayoutOf(model) {
  const current = normalizeReferenceModel(model);
  return computeCoreArenaLayout(current.capacities);
}

/** Slot layout view (offset/capacity) for a reference model. */
export function coreArenaSlotInfo(model, slotId) {
  return coreArenaSlotLayout(coreArenaLayoutOf(model), slotId);
}

/**
 * Rust `CoreArena::reset` at layout level: capacities and offsets are
 * retained and the generation increments. Cursors are Rust-only and are not
 * part of this reference model.
 */
export function coreArenaReset(model) {
  const current = normalizeReferenceModel(model);
  if (current.generation >= Number.MAX_SAFE_INTEGER) {
    fail(E.INVALID_ARGUMENT, 'generation overflows the safe integer range');
  }
  return Object.freeze({
    capacities: Object.freeze({ ...current.capacities }),
    generation: current.generation + 1,
    relocationEpoch: current.relocationEpoch,
  });
}

/**
 * M190 tests: the retired M146 JS CoreArenaLayout allocator is replaced by a
 * non-allocating canonical-constants + pure layout reference model that
 * mirrors the Rust `audit-arena` `CoreArena` (`crates/audit-arena/src/lib.rs`,
 * re-exported by `crates/audit-core/src/arena.rs`): align 64, min slot 0,
 * fixed Font/Style/Layout/Render order, 64 MiB total cap, exact align-up
 * growth (no doubling), no JS allocation over `core.memory`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as coreArenaLayoutModule from '../../src/air-kernel-core/core-arena-layout.mjs';
import {
  CORE_ARENA_CANONICAL_CONSTANTS,
  CORE_ARENA_DEFAULT_RESERVE_ALIGN,
  CORE_ARENA_ERROR,
  CORE_ARENA_JS_ALLOCATES,
  CORE_ARENA_LAYOUT_ERROR,
  CORE_ARENA_MAX_ALIGN,
  CORE_ARENA_MAX_BYTES,
  CORE_ARENA_MIN_SLOT_CAPACITY,
  CORE_ARENA_OWNER,
  CORE_ARENA_SLOTS,
  CORE_ARENA_SLOT,
  CORE_ARENA_SLOT_ALIGN,
  CORE_ARENA_SLOT_COUNT,
  CORE_ARENA_SLOT_INDEX,
  CORE_ARENA_SLOT_NAME,
  CORE_ARENA_SOURCE,
  CoreArenaLayoutError,
  computeCoreArenaLayout,
  coreArenaAlignUp,
  coreArenaAlignedCapacity,
  coreArenaEnsure,
  coreArenaGrowthCapacity,
  coreArenaLayoutOf,
  coreArenaReset,
  coreArenaSlotInfo,
  coreArenaSlotLayout,
  createCoreArenaReferenceModel,
  normalizeCoreArenaSlot,
} from '../../src/air-kernel-core/core-arena-layout.mjs';

const SRC_PATH = fileURLToPath(
  new URL('../../src/air-kernel-core/core-arena-layout.mjs', import.meta.url),
);
const RUST_PATH = fileURLToPath(
  new URL('../../crates/audit-arena/src/lib.rs', import.meta.url),
);

const MIB = 1024 * 1024;

function assertCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreArenaLayoutError, `expected CoreArenaLayoutError, got ${String(err)}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

function ensureOk(model, slot, bytes) {
  return coreArenaEnsure(model, slot, bytes);
}

test('canonical constants mirror the Rust audit-arena crate source literally', () => {
  const rust = readFileSync(RUST_PATH, 'utf8');
  const expectRust = (snippet) => assert.ok(rust.includes(snippet), `Rust source missing: ${snippet}`);

  expectRust('pub const ARENA_MAX_BYTES: usize = 64 * 1024 * 1024;');
  expectRust('pub const SLOT_ALIGN: usize = 64;');
  expectRust('pub const ARENA_MAX_ALIGN: usize = SLOT_ALIGN;');
  expectRust('pub const DEFAULT_RESERVE_ALIGN: usize = 8;');
  expectRust('pub const SLOT_COUNT: usize = 4;');

  assert.equal(CORE_ARENA_SLOT_ALIGN, 64);
  assert.equal(CORE_ARENA_MAX_ALIGN, 64);
  assert.equal(CORE_ARENA_MAX_ALIGN, CORE_ARENA_SLOT_ALIGN);
  assert.equal(CORE_ARENA_DEFAULT_RESERVE_ALIGN, 8);
  assert.equal(CORE_ARENA_SLOT_COUNT, 4);
  assert.equal(CORE_ARENA_MIN_SLOT_CAPACITY, 0);
  assert.equal(CORE_ARENA_MAX_BYTES, 64 * MIB);
  assert.equal(CORE_ARENA_SLOTS.length, CORE_ARENA_SLOT_COUNT);
  assert.deepEqual([...CORE_ARENA_SLOTS], ['font', 'style', 'layout', 'render']);

  const enumBody = rust.match(/pub enum ArenaSlot \{([\s\S]*?)\n\}/);
  assert.ok(enumBody, 'Rust ArenaSlot enum not found');
  for (const [variant, discriminant, name] of [
    ['Font', 0, 'FONT'],
    ['Style', 1, 'STYLE'],
    ['Layout', 2, 'LAYOUT'],
    ['Render', 3, 'RENDER'],
  ]) {
    assert.ok(
      new RegExp(`\\b${variant} = ${discriminant},`).test(enumBody[1]),
      `Rust ArenaSlot::${variant} discriminant ${discriminant} missing`,
    );
    expectRust(`ArenaSlot::${variant} => "${name}",`);
  }
  const allOrder = rust.match(/pub const ALL: \[ArenaSlot; SLOT_COUNT\] = \[([\s\S]*?)\];/);
  assert.ok(allOrder, 'Rust ArenaSlot::ALL not found');
  assert.match(
    allOrder[1].replace(/\s+/g, ' '),
    /ArenaSlot::Font, ArenaSlot::Style, ArenaSlot::Layout, ArenaSlot::Render,/,
  );

  // Fixed-order packing (`compute_layout`) and exact align-up growth
  // (`ensure`) with no doubling.
  const computeLayoutBody = rust.match(/fn compute_layout\(([\s\S]*?)\n\}/);
  assert.ok(computeLayoutBody, 'Rust compute_layout not found');
  assert.ok(computeLayoutBody[1].includes('offsets[i] = total;'));
  assert.ok(computeLayoutBody[1].includes('total > ARENA_MAX_BYTES'));

  const ensureBody = rust.match(/pub fn ensure\(([\s\S]*?)\n    fn ensure_outcome/);
  assert.ok(ensureBody, 'Rust CoreArena::ensure not found');
  assert.ok(ensureBody[1].includes('align_up(min_bytes, SLOT_ALIGN)'));
  assert.ok(ensureBody[1].includes('aligned_cap <= self.slots[index].capacity'));
  assert.doesNotMatch(ensureBody[1], /\*\s*2\b/, 'Rust ensure must not double capacity');
  assert.doesNotMatch(ensureBody[1], /<<\s*1\b/, 'Rust ensure must not bit-shift growth');

  // Fresh Rust slots start at capacity 0 (no minimum slot floor).
  const newBody = rust.match(/pub fn new\(\) -> Self \{([\s\S]*?)\n    \}/);
  assert.ok(newBody, 'Rust CoreArena::new not found');
  assert.ok(newBody[1].includes('slots: [SlotState::default(); SLOT_COUNT]'));
});

test('canonical constants, slot tables and error table are frozen and rust-owned', () => {
  assert.ok(Object.isFrozen(CORE_ARENA_SLOTS));
  assert.ok(Object.isFrozen(CORE_ARENA_SLOT));
  assert.ok(Object.isFrozen(CORE_ARENA_SLOT_NAME));
  assert.ok(Object.isFrozen(CORE_ARENA_SLOT_INDEX));
  assert.ok(Object.isFrozen(CORE_ARENA_CANONICAL_CONSTANTS));
  assert.ok(Object.isFrozen(CORE_ARENA_ERROR));
  assert.equal(CORE_ARENA_LAYOUT_ERROR, CORE_ARENA_ERROR);

  assert.equal(CORE_ARENA_SLOT.FONT, 'font');
  assert.equal(CORE_ARENA_SLOT.STYLE, 'style');
  assert.equal(CORE_ARENA_SLOT.LAYOUT, 'layout');
  assert.equal(CORE_ARENA_SLOT.RENDER, 'render');
  assert.deepEqual(CORE_ARENA_SLOT_INDEX, { font: 0, style: 1, layout: 2, render: 3 });
  assert.deepEqual(CORE_ARENA_SLOT_NAME, {
    font: 'FONT',
    style: 'STYLE',
    layout: 'LAYOUT',
    render: 'RENDER',
  });

  assert.equal(CORE_ARENA_OWNER, 'rust');
  assert.equal(CORE_ARENA_SOURCE, 'rust-owned');
  assert.equal(CORE_ARENA_JS_ALLOCATES, false);

  assert.deepEqual(CORE_ARENA_CANONICAL_CONSTANTS, {
    slotAlign: 64,
    maxAlign: 64,
    defaultReserveAlign: 8,
    slotCount: 4,
    minSlotCapacity: 0,
    maxBytes: 64 * MIB,
    slots: CORE_ARENA_SLOTS,
    owner: 'rust',
    source: 'rust-owned',
    jsAllocates: false,
  });
  assert.equal(CORE_ARENA_CANONICAL_CONSTANTS.slots, CORE_ARENA_SLOTS);

  const err = new CoreArenaLayoutError(CORE_ARENA_ERROR.OUT_OF_MEMORY, 'boom', { slot: 'font' });
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'CoreArenaLayoutError');
  assert.equal(err.code, 'OUT_OF_MEMORY');
  assert.equal(err.details.slot, 'font');
  assert.ok(Object.isFrozen(err.details));
});

test('retired M146 allocator surface is gone from the module exports', () => {
  assert.equal(coreArenaLayoutModule.CoreArenaLayout, undefined);
  assert.equal(coreArenaLayoutModule.createCoreArenaLayout, undefined);
  assert.equal(coreArenaLayoutModule.CORE_ARENA_DEFAULT_SLOT_ALIGN, undefined);
  assert.equal(coreArenaLayoutModule.CORE_ARENA_DEFAULT_MIN_SLOT_CAPACITY, undefined);
});

test('slot normalization: fixed Rust order, uppercase/mixed aliases, unknown slots fail closed', () => {
  assert.deepEqual([...CORE_ARENA_SLOTS], ['font', 'style', 'layout', 'render']);
  assert.equal(normalizeCoreArenaSlot('font'), 'font');
  assert.equal(normalizeCoreArenaSlot('FONT'), 'font');
  assert.equal(normalizeCoreArenaSlot('Font'), 'font');
  assert.equal(normalizeCoreArenaSlot('STYLE'), 'style');
  assert.equal(normalizeCoreArenaSlot('Style'), 'style');
  assert.equal(normalizeCoreArenaSlot('LAYOUT'), 'layout');
  assert.equal(normalizeCoreArenaSlot('Layout'), 'layout');
  assert.equal(normalizeCoreArenaSlot('RENDER'), 'render');
  assert.equal(normalizeCoreArenaSlot('Render'), 'render');

  for (const bad of ['fonts', '', 'heading', 0, null, undefined, {}]) {
    assertCode(() => normalizeCoreArenaSlot(bad), CORE_ARENA_ERROR.UNKNOWN_SLOT);
  }
});

test('align 64: align-up validation fail-closed at ARENA_MAX_ALIGN (64), no 4096 protocol', () => {
  assert.equal(coreArenaAlignUp(0), 0);
  assert.equal(coreArenaAlignUp(1), 64);
  assert.equal(coreArenaAlignUp(63), 64);
  assert.equal(coreArenaAlignUp(64), 64);
  assert.equal(coreArenaAlignUp(65), 128);
  assert.equal(coreArenaAlignUp(1000), 1024);
  assert.equal(coreArenaAlignUp(64 * MIB), 64 * MIB);

  assert.equal(coreArenaAlignUp(7, 1), 7);
  assert.equal(coreArenaAlignUp(9, 8), 16);
  assert.equal(coreArenaAlignUp(17, 16), 32);
  assert.equal(coreArenaAlignUp(33, 32), 64);
  assert.equal(coreArenaAlignUp(65, 64), 128);

  for (const badAlign of [0, 3, 128, 256, 65536, -1, -64]) {
    assertCode(() => coreArenaAlignUp(1, badAlign), CORE_ARENA_ERROR.INVALID_ALIGNMENT);
  }
  for (const badAlign of [1.5, '64', null, NaN]) {
    assertCode(() => coreArenaAlignUp(1, badAlign), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  }
  for (const badValue of [-1, 1.5, '5', NaN, null]) {
    assertCode(() => coreArenaAlignUp(badValue), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  }
  assertCode(
    () => coreArenaAlignUp(Number.MAX_SAFE_INTEGER, 64),
    CORE_ARENA_ERROR.OUT_OF_MEMORY,
  );

  assert.equal(coreArenaAlignedCapacity(0), 0);
  assert.equal(coreArenaAlignedCapacity(1), 64);
  assert.equal(coreArenaAlignedCapacity(64), 64);
  assert.equal(coreArenaAlignedCapacity(65), 128);
  assert.equal(coreArenaAlignedCapacity(64 * MIB), 64 * MIB);
  assertCode(() => coreArenaAlignedCapacity(64 * MIB + 1), CORE_ARENA_ERROR.OUT_OF_MEMORY);
  assertCode(() => coreArenaAlignedCapacity(-1), CORE_ARENA_ERROR.INVALID_ARGUMENT);
});

test('min slot 0: zero-byte slot keeps zero capacity (no 4096 floor)', () => {
  const model = createCoreArenaReferenceModel();
  const res = ensureOk(model, 'font', 0);
  assert.equal(res.slot.slot, 'font');
  assert.equal(res.slot.name, 'FONT');
  assert.equal(res.slot.index, 0);
  assert.equal(res.slot.offset, 0);
  assert.equal(res.slot.capacity, 0);
  assert.equal(res.totalBytes, 0);
  assert.equal(res.relocated, false);
  assert.equal(res.relocationEpoch, 0);
  assert.deepEqual(res.model.capacities, { font: 0, style: 0, layout: 0, render: 0 });
  assert.deepEqual(res.layout.offsets, [0, 0, 0, 0]);
  assert.deepEqual(res.layout.capacities, [0, 0, 0, 0]);
  assert.equal(res.layout.totalBytes, 0);

  const grown = ensureOk(res.model, 'font', 1);
  assert.equal(grown.slot.capacity, 64);
  assert.equal(grown.relocated, true);
  assert.equal(grown.relocationEpoch, 1);
});

test('fixed Font/Style/Layout/Render packing regardless of ensure order', () => {
  let model = createCoreArenaReferenceModel();

  // Render first: with the other three at 0 its offset is 0.
  let res = ensureOk(model, 'render', 10);
  assert.equal(res.slot.capacity, 64);
  assert.deepEqual(res.layout.offsets, [0, 0, 0, 0]);
  assert.deepEqual(res.layout.capacities, [0, 0, 0, 64]);
  assert.equal(res.totalBytes, 64);
  model = res.model;

  // Font second: fixed order repacks render behind font.
  res = ensureOk(model, 'font', 10);
  assert.deepEqual(res.layout.offsets, [0, 64, 64, 64]);
  assert.deepEqual(res.layout.capacities, [64, 0, 0, 64]);
  assert.equal(res.totalBytes, 128);
  assert.equal(coreArenaSlotLayout(res.layout, 'render').offset, 64);
  model = res.model;

  res = ensureOk(model, 'layout', 200);
  assert.equal(res.slot.capacity, 256);
  assert.deepEqual(res.layout.offsets, [0, 64, 64, 320]);
  assert.deepEqual(res.layout.capacities, [64, 0, 256, 64]);
  assert.equal(res.totalBytes, 384);
  model = res.model;

  res = ensureOk(model, 'style', 10);
  assert.deepEqual(res.layout.offsets, [0, 64, 128, 384]);
  assert.deepEqual(res.layout.capacities, [64, 64, 256, 64]);
  assert.equal(res.totalBytes, 448);

  // Every offset and capacity is a multiple of 64.
  for (const value of [...res.layout.offsets, ...res.layout.capacities]) {
    assert.equal(value % CORE_ARENA_SLOT_ALIGN, 0);
  }
  assert.deepEqual(coreArenaSlotInfo(res.model, 'font'), {
    slot: 'font',
    name: 'FONT',
    index: 0,
    offset: 0,
    capacity: 64,
    totalBytes: 448,
  });
  assert.deepEqual(coreArenaSlotInfo(res.model, 'RENDER'), {
    slot: 'render',
    name: 'RENDER',
    index: 3,
    offset: 384,
    capacity: 64,
    totalBytes: 448,
  });
});

test('exact align-up growth: no doubling; fits are no-ops; relocation epoch tracks changes', () => {
  assert.equal(coreArenaGrowthCapacity(0, 0), 0);
  assert.equal(coreArenaGrowthCapacity(0, 1), 64);
  assert.equal(coreArenaGrowthCapacity(64, 64), 64);
  assert.equal(coreArenaGrowthCapacity(64, 65), 128);
  assert.equal(coreArenaGrowthCapacity(128, 129), 192);
  assert.equal(coreArenaGrowthCapacity(192, 193), 256);
  assert.equal(coreArenaGrowthCapacity(128, 100), 128);
  assert.equal(coreArenaGrowthCapacity(128, 0), 128);
  assertCode(() => coreArenaGrowthCapacity(100, 10), CORE_ARENA_ERROR.MISALIGNED);
  assertCode(() => coreArenaGrowthCapacity(-64, 10), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => coreArenaGrowthCapacity(64, 64 * MIB + 1), CORE_ARENA_ERROR.OUT_OF_MEMORY);

  let model = createCoreArenaReferenceModel();
  let res = ensureOk(model, 'font', 1);
  assert.equal(res.slot.capacity, 64);
  assert.equal(res.relocated, true);
  assert.equal(res.relocationEpoch, 1);
  model = res.model;

  res = ensureOk(model, 'font', 64);
  assert.equal(res.slot.capacity, 64);
  assert.equal(res.relocated, false);
  assert.equal(res.relocationEpoch, 1);
  model = res.model;

  res = ensureOk(model, 'font', 65);
  assert.equal(res.slot.capacity, 128);
  assert.equal(res.relocated, true);
  assert.equal(res.relocationEpoch, 2);
  model = res.model;

  // Doubling from 128 would give 256; exact align-up gives 192.
  res = ensureOk(model, 'font', 129);
  assert.equal(res.slot.capacity, 192);
  assert.equal(res.relocated, true);
  assert.equal(res.relocationEpoch, 3);
  model = res.model;

  // Doubling from 192 would give 384; exact align-up gives 256.
  res = ensureOk(model, 'font', 193);
  assert.equal(res.slot.capacity, 256);
  assert.equal(res.relocated, true);
  assert.equal(res.relocationEpoch, 4);
  model = res.model;

  res = ensureOk(model, 'font', 256);
  assert.equal(res.slot.capacity, 256);
  assert.equal(res.relocated, false);
  assert.equal(res.relocationEpoch, 4);
  model = res.model;

  res = ensureOk(model, 'font', 257);
  assert.equal(res.slot.capacity, 320);
  assert.equal(res.relocated, true);
  assert.equal(res.relocationEpoch, 5);
});

test('reference model transitions are pure: inputs untouched, snapshots frozen', () => {
  const model = createCoreArenaReferenceModel();
  assert.ok(Object.isFrozen(model));
  assert.ok(Object.isFrozen(model.capacities));

  const res = ensureOk(model, 'style', 100);
  assert.ok(Object.isFrozen(res));
  assert.ok(Object.isFrozen(res.model));
  assert.ok(Object.isFrozen(res.model.capacities));
  assert.ok(Object.isFrozen(res.slot));
  assert.ok(Object.isFrozen(res.layout));
  assert.ok(Object.isFrozen(res.layout.offsets));
  assert.ok(Object.isFrozen(res.layout.capacities));

  // Original model stays untouched at the initial state.
  assert.deepEqual(model.capacities, { font: 0, style: 0, layout: 0, render: 0 });
  assert.equal(model.generation, 1);
  assert.equal(model.relocationEpoch, 0);
  assert.equal(coreArenaLayoutOf(model).totalBytes, 0);

  const next = ensureOk(res.model, 'layout', 10);
  assert.equal(res.model.capacities.style, 128);
  assert.equal(res.model.capacities.layout, 0);
  assert.equal(next.model.capacities.layout, 64);
  assert.notEqual(next.model, res.model);
  assert.notEqual(next.model.capacities, res.model.capacities);
});

test('64 MiB total arena cap is fail-closed and leaves the model unchanged', () => {
  const full = ensureOk(createCoreArenaReferenceModel(), 'font', 64 * MIB);
  assert.equal(full.slot.capacity, 64 * MIB);
  assert.equal(full.totalBytes, 64 * MIB);
  assert.equal(full.relocated, true);
  assert.equal(full.relocationEpoch, 1);

  assertCode(
    () => coreArenaEnsure(full.model, 'style', 1),
    CORE_ARENA_ERROR.OUT_OF_MEMORY,
  );
  assertCode(
    () => coreArenaEnsure(full.model, 'font', 64 * MIB + 1),
    CORE_ARENA_ERROR.OUT_OF_MEMORY,
  );
  // Failed ops leave the model untouched.
  assert.equal(coreArenaLayoutOf(full.model).totalBytes, 64 * MIB);
  assert.equal(coreArenaSlotInfo(full.model, 'style').capacity, 0);
  assert.equal(full.model.relocationEpoch, 1);

  // Exact 64 MiB split across all four slots is valid.
  const quarters = {
    font: 16 * MIB,
    style: 16 * MIB,
    layout: 16 * MIB,
    render: 16 * MIB,
  };
  const split = computeCoreArenaLayout(quarters);
  assert.equal(split.totalBytes, 64 * MIB);
  assert.deepEqual(split.offsets, [0, 16 * MIB, 32 * MIB, 48 * MIB]);
  assert.deepEqual(split.capacities, [16 * MIB, 16 * MIB, 16 * MIB, 16 * MIB]);

  let model = createCoreArenaReferenceModel();
  model = ensureOk(model, 'font', 32 * MIB).model;
  model = ensureOk(model, 'style', 32 * MIB).model;
  assert.equal(coreArenaLayoutOf(model).totalBytes, 64 * MIB);
  assertCode(() => coreArenaEnsure(model, 'layout', 64), CORE_ARENA_ERROR.OUT_OF_MEMORY);
  assert.equal(coreArenaLayoutOf(model).totalBytes, 64 * MIB);
  assert.equal(model.capacities.layout, 0);
});

test('computeCoreArenaLayout: fixed-order packing, aliases, validation fail-closed', () => {
  const empty = computeCoreArenaLayout({});
  assert.equal(empty.slots, CORE_ARENA_SLOTS);
  assert.deepEqual(empty.offsets, [0, 0, 0, 0]);
  assert.deepEqual(empty.capacities, [0, 0, 0, 0]);
  assert.equal(empty.totalBytes, 0);
  assert.ok(Object.isFrozen(empty));
  assert.ok(Object.isFrozen(empty.offsets));
  assert.ok(Object.isFrozen(empty.capacities));

  const sparse = computeCoreArenaLayout({ render: 64, font: 128 });
  assert.deepEqual(sparse.offsets, [0, 128, 128, 128]);
  assert.deepEqual(sparse.capacities, [128, 0, 0, 64]);
  assert.equal(sparse.totalBytes, 192);

  const aliased = computeCoreArenaLayout({ FONT: 64, Style: 128 });
  assert.deepEqual(aliased.capacities, [64, 128, 0, 0]);
  assert.deepEqual(aliased.offsets, [0, 64, 192, 192]);

  assertCode(() => computeCoreArenaLayout({ font: 64, FONT: 64 }), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => computeCoreArenaLayout({ font: 64, bogus: 64 }), CORE_ARENA_ERROR.UNKNOWN_SLOT);
  assertCode(() => computeCoreArenaLayout({ font: 32 }), CORE_ARENA_ERROR.MISALIGNED);
  assertCode(() => computeCoreArenaLayout({ font: -64 }), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => computeCoreArenaLayout({ font: 64.5 }), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => computeCoreArenaLayout({ font: '64' }), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => computeCoreArenaLayout({ font: 64 * MIB + 64 }), CORE_ARENA_ERROR.OUT_OF_MEMORY);
  assertCode(() => computeCoreArenaLayout({ font: 64 * MIB, render: 64 }), CORE_ARENA_ERROR.OUT_OF_MEMORY);
  for (const bad of [null, undefined, 42, 'x', []]) {
    assertCode(() => computeCoreArenaLayout(bad), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  }

  assertCode(() => coreArenaSlotLayout(null, 'font'), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(
    () => coreArenaSlotLayout({ offsets: [0, 0, 0], capacities: [0, 0, 0], totalBytes: 0 }, 'font'),
    CORE_ARENA_ERROR.INVALID_ARGUMENT,
  );
  assertCode(() => coreArenaSlotLayout(empty, 'nope'), CORE_ARENA_ERROR.UNKNOWN_SLOT);
});

test('coreArenaEnsure / layoutOf / reset validate models and arguments fail-closed', () => {
  const model = createCoreArenaReferenceModel();

  assertCode(() => coreArenaEnsure(null, 'font', 1), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => coreArenaEnsure([], 'font', 1), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => coreArenaEnsure(model, 'nope', 1), CORE_ARENA_ERROR.UNKNOWN_SLOT);
  assertCode(() => coreArenaEnsure(model, 'font', -1), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => coreArenaEnsure(model, 'font', 1.5), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => coreArenaEnsure(model, 'font', '16'), CORE_ARENA_ERROR.INVALID_ARGUMENT);

  assertCode(
    () => coreArenaEnsure({ ...model, extra: true }, 'font', 1),
    CORE_ARENA_ERROR.INVALID_ARGUMENT,
  );
  assertCode(
    () => coreArenaEnsure({ ...model, generation: 0 }, 'font', 1),
    CORE_ARENA_ERROR.INVALID_ARGUMENT,
  );
  assertCode(
    () => coreArenaEnsure({ ...model, relocationEpoch: -1 }, 'font', 1),
    CORE_ARENA_ERROR.INVALID_ARGUMENT,
  );
  assertCode(
    () => coreArenaEnsure({ ...model, capacities: { font: 64, style: 0, layout: 0 } }, 'font', 1),
    CORE_ARENA_ERROR.INVALID_ARGUMENT,
  );
  assertCode(
    () => coreArenaEnsure(
      { ...model, capacities: { font: 64, style: 0, layout: 0, render: 0, bogus: 0 } },
      'font',
      1,
    ),
    CORE_ARENA_ERROR.UNKNOWN_SLOT,
  );
  assertCode(
    () => coreArenaEnsure(
      { ...model, capacities: { font: 32, style: 0, layout: 0, render: 0 } },
      'font',
      1,
    ),
    CORE_ARENA_ERROR.MISALIGNED,
  );
  assertCode(
    () => coreArenaEnsure(
      { ...model, capacities: { font: 64 * MIB, style: 64, layout: 0, render: 0 } },
      'font',
      1,
    ),
    CORE_ARENA_ERROR.OUT_OF_MEMORY,
  );
  assertCode(() => coreArenaLayoutOf(null), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => coreArenaSlotInfo(model, 'bogus'), CORE_ARENA_ERROR.UNKNOWN_SLOT);

  // reset keeps capacities/layout and bumps the generation.
  let grown = ensureOk(model, 'layout', 200).model;
  grown = ensureOk(grown, 'font', 10).model;
  const before = coreArenaLayoutOf(grown);
  const reset = coreArenaReset(grown);
  assert.equal(reset.generation, grown.generation + 1);
  assert.equal(reset.relocationEpoch, grown.relocationEpoch);
  assert.deepEqual(reset.capacities, grown.capacities);
  assert.deepEqual(coreArenaLayoutOf(reset), before);
  assert.ok(Object.isFrozen(reset));
  assert.ok(Object.isFrozen(reset.capacities));
  assert.equal(coreArenaReset(reset).generation, grown.generation + 2);
  assertCode(() => coreArenaReset(null), CORE_ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => coreArenaReset({ ...model, generation: 0 }), CORE_ARENA_ERROR.INVALID_ARGUMENT);
});

test('source hygiene: zero-import non-allocating reference, no shared-arena, no 4 KiB protocol', () => {
  const src = readFileSync(SRC_PATH, 'utf8');
  assert.equal(src.includes('\r'), false, 'source must stay LF-only');
  const executable = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

  // No imports at all: the module must not pull in SharedArena or any host module.
  assert.doesNotMatch(src, /^\s*import\s/m);
  assert.doesNotMatch(executable, /\bfrom\s+['"]/);
  assert.doesNotMatch(executable, /\brequire\s*\(/);
  assert.doesNotMatch(executable, /\beval\s*\(/);
  assert.doesNotMatch(executable, /\bnew\s+Function\s*\(/);
  assert.doesNotMatch(executable, /\bnode:/);

  // Retired M146 allocator/4 KiB protocol must not linger anywhere.
  assert.doesNotMatch(src, /shared-arena/);
  assert.doesNotMatch(executable, /\bSharedArena\b/);
  assert.doesNotMatch(executable, /\bcreateSharedArena\b/);
  assert.doesNotMatch(src, /4096/);
  assert.doesNotMatch(executable, /createCoreArenaLayout/);
  assert.doesNotMatch(executable, /class\s+CoreArenaLayout\b/);
  assert.doesNotMatch(executable, /CORE_ARENA_DEFAULT_SLOT_ALIGN/);
  assert.doesNotMatch(executable, /CORE_ARENA_DEFAULT_MIN_SLOT_CAPACITY/);

  // No memory/typed-array allocation or wasm memory access: JS must never
  // allocate over core.memory.
  assert.doesNotMatch(
    executable,
    /\bnew\s+(?:Uint8Array|Uint16Array|Uint32Array|Int8Array|Int16Array|Int32Array|Float32Array|Float64Array|BigInt64Array|BigUint64Array|ArrayBuffer|SharedArrayBuffer|DataView)\b/,
  );
  assert.doesNotMatch(executable, /\bWebAssembly\b/);
  assert.doesNotMatch(executable, /\.grow\s*\(/);
  assert.doesNotMatch(executable, /\bmemory\s*\.\s*buffer\b/);
  assert.doesNotMatch(executable, /\bBuffer\b/);

  // Ownership and design citations stay explicit.
  assert.ok(src.includes('crates/audit-arena/src/lib.rs'));
  assert.ok(src.includes('crates/audit-core/src/arena.rs'));
  assert.ok(src.includes('docs/13-P6-PERSISTENT-CORE.md'));
  assert.ok(src.includes('docs/14-P6-SIDETABLE-METRICS-DESIGN.md'));
  assert.ok(src.includes('must never allocate over `core.memory`'));
});

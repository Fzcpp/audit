import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ARENA_PAGE_SIZE,
  SharedArena,
} from '../../src/air-kernel-core/shared-arena.mjs';
import {
  CORE_ARENA_DEFAULT_MIN_SLOT_CAPACITY,
  CORE_ARENA_DEFAULT_SLOT_ALIGN,
  CORE_ARENA_ERROR,
  CORE_ARENA_LAYOUT_ERROR,
  CORE_ARENA_MAX_BYTES,
  CORE_ARENA_SLOTS,
  CORE_ARENA_SLOT,
  CoreArenaLayout,
  CoreArenaLayoutError,
  createCoreArenaLayout,
} from '../../src/air-kernel-core/core-arena-layout.mjs';

function makeMock(pages = 1) {
  const state = { buffer: new ArrayBuffer(pages * ARENA_PAGE_SIZE), growCalls: [] };
  return {
    get buffer() {
      return state.buffer;
    },
    grow(delta) {
      state.growCalls.push(delta);
      const next = new ArrayBuffer(state.buffer.byteLength + delta * ARENA_PAGE_SIZE);
      new Uint8Array(next).set(new Uint8Array(state.buffer));
      state.buffer = next;
      return state.buffer.byteLength / ARENA_PAGE_SIZE;
    },
    _state: state,
    _shrinkTo(bytes) {
      const next = new ArrayBuffer(bytes);
      new Uint8Array(next).set(new Uint8Array(state.buffer, 0, Math.min(bytes, state.buffer.byteLength)));
      state.buffer = next;
    },
  };
}

function smallLayout(options = {}) {
  const mem = makeMock(1);
  const layout = new CoreArenaLayout(mem, { slotAlign: 64, minSlotCapacity: 64, ...options });
  return { mem, arena: layout.arena, layout };
}

function assertCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreArenaLayoutError, `expected CoreArenaLayoutError, got ${String(err)}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('exports and constants: canonical slots, aliases, frozen error tables', () => {
  assert.deepEqual([...CORE_ARENA_SLOTS], ['font', 'style', 'layout', 'render']);
  assert.ok(Object.isFrozen(CORE_ARENA_SLOTS));
  assert.equal(CORE_ARENA_SLOT.FONT, 'font');
  assert.equal(CORE_ARENA_SLOT.STYLE, 'style');
  assert.equal(CORE_ARENA_SLOT.LAYOUT, 'layout');
  assert.equal(CORE_ARENA_SLOT.RENDER, 'render');
  assert.equal(CORE_ARENA_ERROR, CORE_ARENA_LAYOUT_ERROR);
  assert.ok(Object.isFrozen(CORE_ARENA_LAYOUT_ERROR));
  assert.equal(CORE_ARENA_DEFAULT_SLOT_ALIGN, 4096);
  assert.equal(CORE_ARENA_DEFAULT_MIN_SLOT_CAPACITY, 4096);
  assert.equal(CORE_ARENA_MAX_BYTES, 64 * 1024 * 1024);

  const err = new CoreArenaLayoutError(CORE_ARENA_LAYOUT_ERROR.BOUNDS, 'boom', { slot: 'font' });
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'CoreArenaLayoutError');
  assert.equal(err.code, 'BOUNDS');
  assert.equal(err.details.slot, 'font');
});

test('constructor fail-closed validation', () => {
  assertCode(() => new CoreArenaLayout(null), CORE_ARENA_LAYOUT_ERROR.INVALID_ARENA);
  assertCode(() => new CoreArenaLayout(42), CORE_ARENA_LAYOUT_ERROR.INVALID_ARENA);
  assertCode(() => new CoreArenaLayout({}), CORE_ARENA_LAYOUT_ERROR.INVALID_ARENA);
  assertCode(() => new CoreArenaLayout({ buffer: 123 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ARENA);
  assertCode(() => new CoreArenaLayout(makeMock(), { slotAlign: 0 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ALIGNMENT);
  assertCode(() => new CoreArenaLayout(makeMock(), { slotAlign: 3 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ALIGNMENT);
  assertCode(() => new CoreArenaLayout(makeMock(), { slotAlign: 131072 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ALIGNMENT);
  assertCode(() => new CoreArenaLayout(makeMock(), { slotAlign: 1.5 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => new CoreArenaLayout(makeMock(), { minSlotCapacity: -1 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => new CoreArenaLayout(makeMock(), { maxBytes: 0 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => new CoreArenaLayout(makeMock(), { maxBytes: 2.5 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => new CoreArenaLayout(makeMock(), { grow: 'yes' }), CORE_ARENA_LAYOUT_ERROR.INVALID_OPTIONS);
  assertCode(() => new CoreArenaLayout(makeMock(), null), CORE_ARENA_LAYOUT_ERROR.INVALID_OPTIONS);
  assertCode(() => new CoreArenaLayout(makeMock(), []), CORE_ARENA_LAYOUT_ERROR.INVALID_OPTIONS);

  const shared = new SharedArena(makeMock());
  assertCode(
    () => new CoreArenaLayout(shared, { arenaOptions: { capacityBytes: 16 } }),
    CORE_ARENA_LAYOUT_ERROR.INVALID_OPTIONS,
  );

  // Valid sources: SharedArena (identity preserved), memory-like, ArrayBuffer.
  assert.equal(new CoreArenaLayout(shared).arena, shared);
  assert.equal(new CoreArenaLayout(shared).sharedArena, shared);
  assert.ok(new CoreArenaLayout(makeMock()).arena instanceof SharedArena);
  assert.equal(createCoreArenaLayout(new ArrayBuffer(64)).capacity('font'), 0);
  const layout = new CoreArenaLayout(makeMock());
  assert.equal(layout.slotAlign, CORE_ARENA_DEFAULT_SLOT_ALIGN);
  assert.equal(layout.minSlotCapacity, CORE_ARENA_DEFAULT_MIN_SLOT_CAPACITY);
  assert.equal(layout.maxBytes, CORE_ARENA_MAX_BYTES);
  assert.equal(layout.generation, 0);
});

test('deterministic fresh slot offsets and capacities', () => {
  const { layout } = smallLayout();
  const font = layout.ensure('font', 10);
  assert.equal(font.offset, 0);
  assert.equal(font.ptr, 0);
  assert.equal(font.capacity, 64);
  assert.equal(font.byteLength, 10);
  assert.ok(Object.isFrozen(font));

  const style = layout.ensure('style', 10);
  assert.equal(style.offset, 64);
  assert.equal(style.capacity, 64);

  const layoutSlot = layout.ensure('layout', 200);
  assert.equal(layoutSlot.offset, 128);
  assert.equal(layoutSlot.capacity, 256);

  const render = layout.ensure('render', 1);
  assert.equal(render.offset, 384);
  assert.equal(render.capacity, 64);

  assert.equal(layout.ptr('font'), 0);
  assert.equal(layout.offsetOf('style'), 64);
  assert.equal(layout.capacity('layout'), 256);
  assert.deepEqual(layout.stats().slots.map((s) => s.slot), ['font', 'style', 'layout', 'render']);
});

test('fresh capacity rounding table (alignUp(max(bytes, min), align))', () => {
  const cases = [
    [0, 0],
    [1, 512],
    [511, 512],
    [512, 512],
    [513, 768],
    [1024, 1024],
  ];
  for (const [bytes, expected] of cases) {
    const layout = new CoreArenaLayout(makeMock(), { slotAlign: 256, minSlotCapacity: 512 });
    const desc = layout.ensure('font', bytes);
    assert.equal(desc.capacity, expected, `bytes=${bytes}`);
    assert.equal(desc.offset % 256, 0);
  }
});

test('slot aliases map to canonical slots; unknown slots fail closed', () => {
  const { layout } = smallLayout();
  layout.ensure('FONT', 16);
  assert.equal(layout.ptr('font'), 0);
  assert.equal(layout.capacity('Font'), 64);
  layout.ensure('Style', 16);
  layout.ensure('LAYOUT', 16);
  layout.ensure('Render', 16);
  assert.equal(layout.ptr('style'), 64);
  assert.equal(layout.ptr('layout'), 128);
  assert.equal(layout.ptr('render'), 192);

  for (const bad of ['fonts', '', 'heading', 0, null, undefined, {}]) {
    assertCode(() => layout.ensure(bad, 8), CORE_ARENA_LAYOUT_ERROR.UNKNOWN_SLOT);
  }
  assertCode(() => layout.ptr('nope'), CORE_ARENA_LAYOUT_ERROR.UNKNOWN_SLOT);
  assertCode(() => layout.capacity('nope'), CORE_ARENA_LAYOUT_ERROR.UNKNOWN_SLOT);
  assertCode(() => layout.slotState('nope'), CORE_ARENA_LAYOUT_ERROR.UNKNOWN_SLOT);
  assertCode(() => layout.u8View('nope'), CORE_ARENA_LAYOUT_ERROR.UNKNOWN_SLOT);
  assertCode(() => layout.readU8('nope', 0), CORE_ARENA_LAYOUT_ERROR.UNKNOWN_SLOT);
});

test('under-capacity ensure is stable: same offset, cursor, slot generation', () => {
  const { layout, arena } = smallLayout();
  const first = layout.ensure('font', 100);
  assert.equal(first.capacity, 128);
  assert.equal(first.slotGeneration, 1);
  const cursorAfterFirst = arena.offset;

  const second = layout.ensure('font', 40);
  assert.equal(second.offset, first.offset);
  assert.equal(second.capacity, first.capacity);
  assert.equal(second.slotGeneration, 1);
  assert.equal(second.byteLength, 40);
  assert.equal(arena.offset, cursorAfterFirst);
  assert.equal(layout.isCurrent(first), true);

  const third = layout.alloc('font', 128);
  assert.equal(third.offset, first.offset);
  assert.equal(third.slotGeneration, 1);
  assert.equal(arena.offset, cursorAfterFirst);
});

test('relocation on growth: doubling capacity, contents preserved, old handles stale', () => {
  const { layout } = smallLayout();
  const first = layout.ensure('font', 100);
  assert.equal(first.capacity, 128);
  layout.writeBytes('font', 0, new Uint8Array([1, 2, 3, 4, 5]));
  layout.writeU8('font', 127, 0xee);
  const oldView = layout.u8View('font');

  const second = layout.ensure('font', 200);
  assert.equal(second.offset, 128);
  assert.equal(second.capacity, 256);
  assert.equal(second.slotGeneration, 2);
  assert.deepEqual([...layout.readBytes('font', 0, 5)], [1, 2, 3, 4, 5]);
  assert.equal(layout.readU8('font', 127), 0xee);
  assert.equal(layout.readU8('font', 5), 0);

  assertCode(() => layout.assertDescriptor(first), CORE_ARENA_LAYOUT_ERROR.STALE_SLOT);
  assert.equal(layout.isCurrent(first), false);
  assertCode(() => layout.assertViewCurrent(oldView), CORE_ARENA_LAYOUT_ERROR.STALE_SLOT);
  assert.equal(layout.isViewCurrent(oldView), false);
  assert.equal(layout.isCurrent(second), true);

  // Next relocations keep doubling from the current capacity.
  assert.equal(layout.ensure('font', 257).capacity, 512);
  assert.equal(layout.ensure('font', 512).capacity, 512);
  const grown = layout.ensure('font', 513);
  assert.equal(grown.capacity, 1024);
  assert.equal(grown.slotGeneration, 4);
  assert.equal(layout.readU8('font', 127), 0xee);
});

test('relocating one slot leaves other slots untouched', () => {
  const { layout } = smallLayout();
  const font = layout.ensure('font', 64);
  const style = layout.ensure('style', 64);
  layout.writeU32LE('font', 0, 0x11111111);
  layout.writeU32LE('style', 0, 0x22222222);

  const relocated = layout.ensure('font', 4096);
  assert.notEqual(relocated.offset, font.offset);
  assert.equal(layout.ptr('style'), style.offset);
  assert.equal(layout.isCurrent(style), true);
  assert.equal(layout.readU32LE('style', 0), 0x22222222);
  assert.equal(layout.readU32LE('font', 0), 0x11111111);
});

test('ensure with a larger alignment relocates to an aligned offset', () => {
  const { layout } = smallLayout();
  layout.ensure('font', 10);
  const style = layout.ensure('style', 10);
  layout.writeU8('style', 0, 0x7e);

  const aligned = layout.ensure('style', 10, { align: 256 });
  assert.equal(aligned.offset, 256);
  assert.equal(aligned.offset % 256, 0);
  assert.equal(aligned.slotGeneration, style.slotGeneration + 1);
  assert.equal(layout.readU8('style', 0), 0x7e);
  assertCode(() => layout.assertDescriptor(style), CORE_ARENA_LAYOUT_ERROR.STALE_SLOT);
});

test('ensure argument validation and atomic failure (no cursor/slot change)', () => {
  const { layout, arena } = smallLayout();
  assertCode(() => layout.ensure('font', -1), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.ensure('font', 1.5), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.ensure('font', NaN), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.ensure('font', '16'), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.ensure('font', 16, { align: 3 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ALIGNMENT);
  assertCode(() => layout.ensure('font', 16, { align: 0 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ALIGNMENT);
  assertCode(() => layout.ensure('font', 16, { align: 131072 }), CORE_ARENA_LAYOUT_ERROR.INVALID_ALIGNMENT);
  assertCode(() => layout.ensure('font', 16, { grow: 1 }), CORE_ARENA_LAYOUT_ERROR.INVALID_OPTIONS);
  assertCode(() => layout.ensure('font', 16, null), CORE_ARENA_LAYOUT_ERROR.INVALID_OPTIONS);
  assert.equal(arena.offset, 0);
  assert.equal(layout.capacity('font'), 0);
  assertCode(() => layout.ptr('font'), CORE_ARENA_LAYOUT_ERROR.NOT_ALLOCATED);
});

test('per-slot maxBytes cap', () => {
  const layout = new CoreArenaLayout(makeMock(), {
    slotAlign: 256,
    minSlotCapacity: 256,
    maxBytes: 1024,
  });
  assertCode(() => layout.ensure('font', 1025), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assert.equal(layout.capacity('font'), 0);
  const desc = layout.ensure('font', 1024);
  assert.equal(desc.capacity, 1024);
  layout.writeU8('font', 0, 0x42);
  assertCode(() => layout.ensure('font', 2048), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assert.equal(layout.readU8('font', 0), 0x42);
  assert.equal(layout.isCurrent(desc), true);
});

test('zero-length ensure allocates a zero-capacity slot', () => {
  const { layout } = smallLayout();
  const desc = layout.ensure('font', 0);
  assert.equal(desc.capacity, 0);
  assert.equal(desc.offset, 0);
  assert.equal(layout.ptr('font'), 0);
  assert.equal(layout.capacity('font'), 0);
  assert.equal(layout.u8View('font').length, 0);
  assertCode(() => layout.readU8('font', 0), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  layout.writeBytes('font', 0, new Uint8Array(0));
  const again = layout.ensure('font', 0);
  assert.equal(again.slotGeneration, 1);
  // Growing from zero works.
  const grown = layout.ensure('font', 10);
  assert.equal(grown.capacity, 64);
  assert.equal(grown.slotGeneration, 2);
});

test('ptr/capacity/slotState for unallocated and allocated slots', () => {
  const { layout } = smallLayout();
  assertCode(() => layout.ptr('render'), CORE_ARENA_LAYOUT_ERROR.NOT_ALLOCATED);
  assert.equal(layout.capacity('render'), 0);
  const empty = layout.slotState('render');
  assert.equal(empty.slot, 'render');
  assert.equal(empty.allocated, false);
  assert.equal(empty.offset, null);
  assert.equal(empty.ptr, null);
  assert.equal(empty.capacity, 0);
  assert.equal(empty.slotGeneration, 0);
  assert.ok(Object.isFrozen(empty));

  layout.ensure('render', 33);
  const state = layout.slotState('render');
  assert.equal(state.allocated, true);
  assert.equal(state.offset, 0);
  assert.equal(state.ptr, 0);
  assert.equal(state.capacity, 64);
  assert.equal(state.requestedBytes, 33);
  assert.equal(state.slotGeneration, 1);
});

test('typed views: kinds, subranges, misalignment and bounds fail closed', () => {
  const { layout } = smallLayout();
  layout.ensure('font', 128);

  const u8 = layout.u8View('font');
  assert.ok(u8 instanceof Uint8Array);
  assert.equal(u8.length, 128);
  u8[0] = 9;
  assert.equal(layout.readU8('font', 0), 9);

  layout.writeU32LE('font', 8, 0xdeadbeef);
  const u32 = layout.u32View('font', 8, 8);
  assert.ok(u32 instanceof Uint32Array);
  assert.equal(u32[0], 0xdeadbeef);

  layout.writeF32LE('font', 16, 1.5);
  assert.equal(layout.f32View('font', 16, 4)[0], 1.5);
  layout.writeF64LE('font', 24, Math.PI);
  assert.equal(layout.f64View('font', 24, 8)[0], Math.PI);

  const dv = layout.dataView('font', 8, 4);
  assert.equal(dv.getUint32(0, true), 0xdeadbeef);
  assert.equal(layout.dataView('font').byteLength, 128);

  assertCode(() => layout.view('font', 'u16'), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.view('font'), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.u32View('font', 2, 8), CORE_ARENA_LAYOUT_ERROR.MISALIGNED);
  assertCode(() => layout.u32View('font', 0, 6), CORE_ARENA_LAYOUT_ERROR.MISALIGNED);
  assertCode(() => layout.f64View('font', 4, 8), CORE_ARENA_LAYOUT_ERROR.MISALIGNED);
  assertCode(() => layout.u8View('font', 120, 16), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assertCode(() => layout.u8View('font', -1, 4), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.dataView('font', 127, 2), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assert.equal(layout.isViewCurrent(u8), true);
});

test('byte-offset LE helpers: round-trip, endianness, range/bounds fail closed', () => {
  const { layout } = smallLayout();
  layout.ensure('style', 64);

  layout.writeU8('style', 0, 0xff);
  assert.equal(layout.readU8('style', 0), 0xff);
  layout.writeU16LE('style', 2, 0x1234);
  assert.equal(layout.readU16LE('style', 2), 0x1234);
  assert.equal(layout.readU8('style', 2), 0x34);
  assert.equal(layout.readU8('style', 3), 0x12);
  layout.writeU32LE('style', 4, 0xdeadbeef);
  assert.equal(layout.readU32LE('style', 4), 0xdeadbeef);
  layout.writeF32LE('style', 8, -0.5);
  assert.equal(layout.readF32LE('style', 8), -0.5);
  layout.writeF64LE('style', 16, 2.5);
  assert.equal(layout.readF64LE('style', 16), 2.5);

  assertCode(() => layout.writeU8('style', 0, 256), CORE_ARENA_LAYOUT_ERROR.RANGE);
  assertCode(() => layout.writeU8('style', 0, -1), CORE_ARENA_LAYOUT_ERROR.RANGE);
  assertCode(() => layout.writeU16LE('style', 0, 65536), CORE_ARENA_LAYOUT_ERROR.RANGE);
  assertCode(() => layout.writeU32LE('style', 0, 0x100000000), CORE_ARENA_LAYOUT_ERROR.RANGE);
  assertCode(() => layout.writeU32LE('style', 0, 1.5), CORE_ARENA_LAYOUT_ERROR.RANGE);
  assertCode(() => layout.writeF32LE('style', 0, 'x'), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.readU8('style', 64), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assertCode(() => layout.readU32LE('style', 62), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assertCode(() => layout.readF64LE('style', 60), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assertCode(() => layout.readU8('style', -1), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.readU8('style', 0.5), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.readU8('layout', 0), CORE_ARENA_LAYOUT_ERROR.NOT_ALLOCATED);
});

test('writeBytes/readBytes/readInto/fill with atomic bounds checks', () => {
  const { layout } = smallLayout();
  layout.ensure('layout', 128);

  layout.writeBytes('layout', 4, new Uint8Array([10, 20, 30]));
  assert.deepEqual([...layout.readBytes('layout', 4, 3)], [10, 20, 30]);

  const copy = layout.readBytes('layout', 4, 3);
  copy[0] = 99;
  assert.equal(layout.readU8('layout', 4), 10, 'readBytes returns an independent copy');

  const target = new Uint8Array(3);
  assert.equal(layout.readInto('layout', 4, target), target);
  assert.deepEqual([...target], [10, 20, 30]);

  layout.fill('layout', 8, 4, 0xab);
  assert.deepEqual([...layout.readBytes('layout', 8, 4)], [0xab, 0xab, 0xab, 0xab]);

  // Out-of-range writes fail before touching memory.
  assertCode(() => layout.writeBytes('layout', 126, new Uint8Array([1, 2, 3])), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assert.equal(layout.readU8('layout', 126), 0);
  assertCode(() => layout.fill('layout', 126, 4, 0xff), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assert.equal(layout.readU8('layout', 126), 0);
  assertCode(() => layout.readBytes('layout', 120, 16), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assertCode(() => layout.readInto('layout', 126, new Uint8Array(4)), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assertCode(() => layout.fill('layout', 0, 1, 256), CORE_ARENA_LAYOUT_ERROR.RANGE);
  assertCode(() => layout.fill('layout', 0, 1, -1), CORE_ARENA_LAYOUT_ERROR.RANGE);
  assertCode(() => layout.writeBytes('layout', 0, [1, 2, 3]), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
  assertCode(() => layout.readInto('layout', 0, [0]), CORE_ARENA_LAYOUT_ERROR.INVALID_ARGUMENT);
});

test('multi-slot operations keep slots independent', () => {
  const { layout } = smallLayout();
  layout.ensure('font', 128);
  layout.ensure('style', 128);
  layout.ensure('layout', 128);
  layout.ensure('render', 128);
  layout.writeU32LE('font', 0, 0xaaaa0001);
  layout.writeU32LE('style', 0, 0xaaaa0002);
  layout.writeU32LE('layout', 0, 0xaaaa0003);
  layout.writeU32LE('render', 0, 0xaaaa0004);
  assert.equal(layout.readU32LE('font', 0), 0xaaaa0001);
  assert.equal(layout.readU32LE('style', 0), 0xaaaa0002);
  assert.equal(layout.readU32LE('layout', 0), 0xaaaa0003);
  assert.equal(layout.readU32LE('render', 0), 0xaaaa0004);

  layout.fill('style', 0, 128, 0);
  assert.equal(layout.readU32LE('style', 0), 0);
  assert.equal(layout.readU32LE('font', 0), 0xaaaa0001);
  assert.equal(layout.readU32LE('render', 0), 0xaaaa0004);
});

test('memory growth via ensure: relocation detected, old views stale, contents preserved', () => {
  const mem = makeMock(1);
  const layout = new CoreArenaLayout(mem);
  const font = layout.ensure('font', 60000);
  assert.equal(font.capacity, 61440);
  layout.writeU32LE('font', 0, 0xdeadbeef);
  layout.writeU8('font', 61439, 0x5a);
  const oldView = layout.u32View('font');
  const epochBefore = layout.bufferEpoch;

  const style = layout.ensure('style', 60000);
  assert.deepEqual(mem._state.growCalls, [1]);
  assert.ok(layout.bufferEpoch > epochBefore);
  assert.equal(style.offset, 61440);

  // Pointers stay numerically valid; every pre-growth handle is stale.
  assert.equal(layout.ptr('font'), font.offset);
  assertCode(() => layout.assertDescriptor(font), CORE_ARENA_LAYOUT_ERROR.STALE_EPOCH);
  assert.equal(layout.isCurrent(font), false);
  assert.equal(layout.isPtrCurrent(font), false);
  assertCode(() => layout.assertViewCurrent(oldView), CORE_ARENA_LAYOUT_ERROR.STALE_EPOCH);
  assert.equal(layout.isViewCurrent(oldView), false);
  assert.equal(layout.isCurrent(style), true);

  // Re-fetched views/descriptors see the preserved contents.
  assert.equal(layout.readU32LE('font', 0), 0xdeadbeef);
  assert.equal(layout.readU8('font', 61439), 0x5a);
  assert.equal(layout.u32View('font')[0], 0xdeadbeef);
  const refetched = layout.ensure('font', 60000);
  assert.equal(layout.isCurrent(refetched), true);
  assert.equal(refetched.bufferEpoch, layout.bufferEpoch);
});

test('external memory growth: sync() reports relocation exactly once', () => {
  const { layout, mem } = smallLayout();
  const font = layout.ensure('font', 64);
  layout.writeU32LE('font', 0, 0x12345678);
  const oldView = layout.u32View('font');

  // Simulate another namespace growing the shared memory.
  layout.arena.growByPages(1);
  assert.equal(mem.buffer.byteLength, 2 * ARENA_PAGE_SIZE);

  const first = layout.sync();
  assert.equal(first.relocated, true);
  assert.equal(first.resetDetected, false);
  assert.equal(first.generation, 0);
  const second = layout.sync();
  assert.equal(second.relocated, false);
  assert.equal(second.bufferEpoch, first.bufferEpoch);

  assertCode(() => layout.assertDescriptor(font), CORE_ARENA_LAYOUT_ERROR.STALE_EPOCH);
  assertCode(() => layout.assertViewCurrent(oldView), CORE_ARENA_LAYOUT_ERROR.STALE_EPOCH);
  assert.equal(layout.ptr('font'), font.offset);
  assert.equal(layout.readU32LE('font', 0), 0x12345678);
  assert.equal(layout.u32View('font')[0], 0x12345678);
});

test('real WebAssembly.Memory growth: detach detected, fresh views bound to new buffer', () => {
  const mem = new WebAssembly.Memory({ initial: 1 });
  const layout = new CoreArenaLayout(mem);
  const font = layout.ensure('font', 60000);
  layout.writeU32LE('font', 0, 42);
  const oldView = layout.u32View('font');
  const oldBuffer = mem.buffer;

  layout.ensure('style', 60000);
  assert.notEqual(mem.buffer, oldBuffer);
  assertCode(() => layout.assertViewCurrent(oldView), CORE_ARENA_LAYOUT_ERROR.STALE_EPOCH);
  assertCode(() => layout.assertDescriptor(font), CORE_ARENA_LAYOUT_ERROR.STALE_EPOCH);
  const fresh = layout.u32View('font');
  assert.equal(fresh[0], 42);
  assert.equal(fresh.buffer, mem.buffer);
});

test('reset invalidates every slot, descriptor and view', () => {
  const { layout } = smallLayout();
  const font = layout.ensure('font', 64);
  layout.ensure('style', 64);
  const view = layout.u8View('font');
  layout.writeU8('font', 0, 0x11);

  assert.equal(layout.reset(), 1);
  assert.equal(layout.generation, 1);
  assertCode(() => layout.ptr('font'), CORE_ARENA_LAYOUT_ERROR.NOT_ALLOCATED);
  assert.equal(layout.capacity('style'), 0);
  assertCode(() => layout.assertDescriptor(font), CORE_ARENA_LAYOUT_ERROR.STALE_GENERATION);
  assert.equal(layout.isCurrent(font), false);
  assertCode(() => layout.assertViewCurrent(view), CORE_ARENA_LAYOUT_ERROR.STALE_GENERATION);
  assert.equal(layout.isViewCurrent(view), false);

  const again = layout.ensure('font', 64);
  assert.equal(again.offset, 0);
  assert.equal(again.generation, 1);
  assert.equal(again.slotGeneration, 1);
  assert.equal(layout.isCurrent(again), true);
});

test('external arena reset is detected by sync()', () => {
  const { layout } = smallLayout();
  const font = layout.ensure('font', 64);
  layout.arena.reset();

  const report = layout.sync();
  assert.equal(report.resetDetected, true);
  assert.equal(report.generation, 1);
  assert.equal(layout.sync().resetDetected, false);
  assertCode(() => layout.ptr('font'), CORE_ARENA_LAYOUT_ERROR.NOT_ALLOCATED);
  assertCode(() => layout.assertDescriptor(font), CORE_ARENA_LAYOUT_ERROR.STALE_GENERATION);
});

test('foreign descriptors and views are rejected', () => {
  const { layout: a } = smallLayout();
  const { layout: b } = smallLayout();
  const descA = a.ensure('font', 64);
  const descB = b.ensure('font', 64);
  const viewB = b.u8View('font');

  assertCode(() => b.assertDescriptor(descA), CORE_ARENA_LAYOUT_ERROR.FOREIGN_DESCRIPTOR);
  assertCode(() => a.assertDescriptor(descB), CORE_ARENA_LAYOUT_ERROR.FOREIGN_DESCRIPTOR);
  assertCode(() => a.assertDescriptor({ ...descA }), CORE_ARENA_LAYOUT_ERROR.FOREIGN_DESCRIPTOR);
  assertCode(() => a.assertDescriptor(null), CORE_ARENA_LAYOUT_ERROR.FOREIGN_DESCRIPTOR);
  assertCode(() => a.assertDescriptor(undefined), CORE_ARENA_LAYOUT_ERROR.FOREIGN_DESCRIPTOR);
  assertCode(() => a.assertDescriptor('font'), CORE_ARENA_LAYOUT_ERROR.FOREIGN_DESCRIPTOR);
  assert.equal(a.isCurrent(descB), false);

  assertCode(() => a.assertViewCurrent(viewB), CORE_ARENA_LAYOUT_ERROR.FOREIGN_VIEW);
  assertCode(() => a.assertViewCurrent(new Uint8Array(8)), CORE_ARENA_LAYOUT_ERROR.FOREIGN_VIEW);
  assertCode(() => a.assertViewCurrent(null), CORE_ARENA_LAYOUT_ERROR.FOREIGN_VIEW);
  assertCode(() => a.assertViewCurrent(42), CORE_ARENA_LAYOUT_ERROR.FOREIGN_VIEW);
  assert.equal(a.isViewCurrent(viewB), false);
  assert.equal(a.isViewCurrent(a.u8View('font')), true);
});

test('fixed buffer: grow unsupported and out-of-memory fail without disturbing slots', () => {
  const layout = new CoreArenaLayout(new ArrayBuffer(128), { slotAlign: 64, minSlotCapacity: 64 });
  const font = layout.ensure('font', 64);
  layout.writeU8('font', 0, 0xab);

  assertCode(() => layout.ensure('style', 128), CORE_ARENA_LAYOUT_ERROR.GROW_UNSUPPORTED);
  assert.equal(layout.ptr('font'), font.offset);
  assert.equal(layout.readU8('font', 0), 0xab);
  assert.equal(layout.isCurrent(font), true);
  assertCode(() => layout.ptr('style'), CORE_ARENA_LAYOUT_ERROR.NOT_ALLOCATED);

  const style = layout.ensure('style', 64);
  assert.equal(style.offset, 64);
  assertCode(() => layout.ensure('layout', 1, { grow: false }), CORE_ARENA_LAYOUT_ERROR.OUT_OF_MEMORY);
  assert.equal(layout.capacity('layout'), 0);
});

test('grow:false and OOM leave an existing slot fully intact', () => {
  const mem = makeMock(1);
  const layout = new CoreArenaLayout(mem);
  const font = layout.ensure('font', 4096);
  layout.writeU32LE('font', 0, 0xcafebabe);

  assertCode(
    () => layout.ensure('font', ARENA_PAGE_SIZE + 4096, { grow: false }),
    CORE_ARENA_LAYOUT_ERROR.OUT_OF_MEMORY,
  );
  assert.equal(layout.ptr('font'), font.offset);
  assert.equal(layout.isCurrent(font), true);
  assert.equal(layout.readU32LE('font', 0), 0xcafebabe);
  assert.equal(layout.slotState('font').slotGeneration, 1);
});

test('memory.grow failure is wrapped fail-closed', () => {
  const throwing = {
    buffer: new ArrayBuffer(ARENA_PAGE_SIZE),
    grow() {
      throw new Error('nope');
    },
  };
  const layout = new CoreArenaLayout(throwing);
  assertCode(() => layout.ensure('font', ARENA_PAGE_SIZE + 8), CORE_ARENA_LAYOUT_ERROR.GROW_FAILED);
  assert.equal(layout.capacity('font'), 0);
  layout.ensure('font', 4096);
  assert.equal(layout.capacity('font'), 4096);
});

test('shrunk/detached buffer fails closed everywhere', () => {
  const { layout, mem } = smallLayout();
  const font = layout.ensure('font', 64);
  mem._shrinkTo(8);
  assertCode(() => layout.sync(), CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assertCode(() => layout.ptr('font'), CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assertCode(() => layout.ensure('style', 64), CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assert.equal(layout.isCurrent(font), false);
});

test('works over a SharedArena window with baseOffset', () => {
  const mem = makeMock(1);
  const arena = new SharedArena(mem, { baseOffset: 128, capacityBytes: 4096 });
  const layout = new CoreArenaLayout(arena, { slotAlign: 64, minSlotCapacity: 64 });
  const font = layout.ensure('font', 10);
  assert.equal(font.offset, 128);
  layout.writeU8('font', 0, 0x77);
  assert.equal(new Uint8Array(mem.buffer)[128], 0x77);
  assert.equal(layout.ensure('style', 10).offset, 192);
});

test('stats() snapshot: fields, canonical order, frozen', () => {
  const { layout } = smallLayout();
  layout.ensure('render', 10);
  layout.ensure('font', 10);
  const stats = layout.stats();
  assert.equal(stats.generation, 0);
  assert.equal(stats.bufferEpoch, 0);
  assert.equal(stats.relocated, false);
  assert.equal(stats.resetDetected, false);
  assert.equal(stats.bufferByteLength, ARENA_PAGE_SIZE);
  assert.equal(stats.arenaUsedBytes, 128);
  assert.equal(stats.slotAlign, 64);
  assert.deepEqual(stats.slots.map((s) => s.slot), ['font', 'style', 'layout', 'render']);
  assert.equal(stats.slots[0].allocated, true);
  assert.equal(stats.slots[3].allocated, true);
  assert.ok(Object.isFrozen(stats));
  assert.ok(Object.isFrozen(stats.slots));
  assert.ok(Object.isFrozen(stats.slots[0]));
});

test('P1-1 regression: reset() on a shrunk/detached arena fails closed without claiming success', () => {
  const { layout, mem } = smallLayout();
  const font = layout.ensure('font', 64);
  const genBefore = layout.generation;

  mem._shrinkTo(8);
  // reset() must probe operationally (mark()) and throw without bumping the
  // generation, clearing slots, or returning a fake-success new generation.
  assert.throws(() => layout.reset(), (err) => {
    assert.ok(err instanceof CoreArenaLayoutError, `expected CoreArenaLayoutError, got ${String(err)}`);
    assert.equal(err.code, CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
    return true;
  });

  // Documented unrecoverable state: every follow-up fails closed consistently
  // (the generation getter syncs, so it throws too rather than reporting the
  // unbumped generation; isCurrent predicates report false).
  assertCode(() => layout.sync(), CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assertCode(() => layout.ensure('style', 64), CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assertCode(() => layout.stats(), CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assertCode(() => layout.capacity('font'), CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assertCode(() => layout.generation, CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assert.equal(layout.isCurrent(font), false);
  // A second reset attempt also fails closed; nothing is ever claimed.
  assertCode(() => layout.reset(), CORE_ARENA_LAYOUT_ERROR.DETACHED_BUFFER);
  assert.ok(genBefore >= 0);
});

test('P2-1 regression: maxBytes also caps fresh-slot aligned capacity', () => {
  // byteLength (100) fits maxBytes (1024), but alignUp(max(100, 4096), 4096)
  // = 4096 > 1024: the fresh allocation must fail closed before touching
  // the arena, instead of silently allocating past the cap.
  const mem = makeMock(1);
  const layout = new CoreArenaLayout(mem, { slotAlign: 4096, minSlotCapacity: 4096, maxBytes: 1024 });
  assertCode(() => layout.ensure('font', 100), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assert.equal(layout.capacity('font'), 0);
  assert.equal(layout.arena.offset, 0, 'failed fresh ensure must not move the arena cursor');
  assertCode(() => layout.ptr('font'), CORE_ARENA_LAYOUT_ERROR.NOT_ALLOCATED);

  // A fresh slot whose aligned capacity fits the cap still allocates.
  const ok = new CoreArenaLayout(makeMock(1), { slotAlign: 256, minSlotCapacity: 256, maxBytes: 1024 });
  assert.equal(ok.ensure('font', 100).capacity, 256);

  // Per-call alignment rounding is capped the same way.
  const { layout: raise } = smallLayout({ maxBytes: 1024 });
  assertCode(() => raise.ensure('font', 100, { align: 4096 }), CORE_ARENA_LAYOUT_ERROR.BOUNDS);
  assert.equal(raise.capacity('font'), 0);

  // The zero-length fresh slot stays exempt: it allocates no bytes at all.
  const zero = new CoreArenaLayout(makeMock(1), { slotAlign: 4096, minSlotCapacity: 4096, maxBytes: 1024 });
  assert.equal(zero.ensure('font', 0).capacity, 0);
});

test('P2-2 regression: generation getter syncs after an external arena reset', () => {
  const { layout } = smallLayout();
  layout.ensure('font', 64);
  assert.equal(layout.generation, 0);

  layout.arena.reset();
  // The getter syncs (like bufferEpoch): the new generation is visible
  // immediately, without an intervening sync()/ptr()/ensure().
  assert.equal(layout.generation, 1);
  assert.equal(layout.sync().generation, 1);
  assert.equal(layout.capacity('font'), 0);
});

test('P2-3 strictCursor: foreign reservation fails closed; default mode unchanged', () => {
  // Default (non-strict): an interleaved foreign reservation is the caller's
  // responsibility and the layout simply allocates after it (documented).
  const { layout: lax, arena: laxArena } = smallLayout();
  lax.ensure('font', 64);
  laxArena.reserve(128);
  const laxStyle = lax.ensure('style', 64);
  assert.equal(laxStyle.offset, 192);

  // Strict mode: the same interleaving throws CURSOR_MOVED and allocates
  // nothing. (capacity() cannot be asserted here: it syncs first, so it
  // throws CURSOR_MOVED too.)
  const { layout, arena } = smallLayout({ strictCursor: true });
  assert.equal(layout.strictCursor, true);
  layout.ensure('font', 64);
  arena.reserve(128);
  assertCode(() => layout.sync(), CORE_ARENA_LAYOUT_ERROR.CURSOR_MOVED);
  assertCode(() => layout.ensure('style', 64), CORE_ARENA_LAYOUT_ERROR.CURSOR_MOVED);
  assertCode(() => layout.capacity('font'), CORE_ARENA_LAYOUT_ERROR.CURSOR_MOVED);

  // Strict validation: non-boolean option fails closed.
  assertCode(
    () => new CoreArenaLayout(makeMock(1), { strictCursor: 'yes' }),
    CORE_ARENA_LAYOUT_ERROR.INVALID_OPTIONS,
  );
});

test('P2-3 strictCursor: own allocations, growth, rewind and reset stay consistent', () => {
  const mem = makeMock(1);
  const layout = new CoreArenaLayout(mem, { slotAlign: 64, minSlotCapacity: 64, strictCursor: true });
  layout.ensure('font', 60000);
  layout.ensure('style', 60000); // grows the backing memory; cursor refresh keeps strict sync happy
  assert.equal(layout.sync().relocated, false);
  const relocated = layout.ensure('font', 70000); // our own relocation
  // Doubling: 2 * alignUp(60000, 64) = 2 * 60032 = 120064.
  assert.equal(relocated.capacity, 120064);
  assert.equal(layout.capacity('font'), 120064);

  // External rewind starts a new arena generation: strict mode re-bases.
  const mark = layout.arena.mark();
  layout.arena.rewind(mark);
  assert.equal(layout.sync().resetDetected, true);
  layout.ensure('render', 64);
  assert.equal(layout.capacity('render'), 64);

  // Our own reset re-bases the expected cursor too.
  assert.equal(layout.reset(), 2);
  layout.ensure('font', 64);
  assert.equal(layout.capacity('font'), 64);
});

test('source hygiene: no node: imports, no eval/Function, LF only', () => {
  const src = readFileSync(
    fileURLToPath(new URL('../../src/air-kernel-core/core-arena-layout.mjs', import.meta.url)),
    'utf8',
  );
  assert.equal(/from\s+['"]node:/.test(src), false);
  assert.equal(/require\(/.test(src), false);
  assert.equal(/\beval\s*\(/.test(src), false);
  assert.equal(/new\s+Function/.test(src), false);
  assert.equal(src.includes('\r\n'), false);
  assert.ok(src.includes("from './shared-arena.mjs'"));
});

// M169: the design citation must name the landed doc, never a wildcard.
test('M169 header cites docs/14-P6-SIDETABLE-METRICS-DESIGN.md and forbids allocating over core.memory', () => {
  const src = readFileSync(
    fileURLToPath(new URL('../../src/air-kernel-core/core-arena-layout.mjs', import.meta.url)),
    'utf8',
  );
  assert.ok(src.includes('docs/14-P6-SIDETABLE-METRICS-DESIGN.md'));
  assert.equal(/docs\/14-\*/.test(src), false, 'wildcard docs/14-* reference must not remain');
  assert.ok(src.includes('must never allocate over `core.memory`'));
  assert.ok(src.includes('crates/audit-core/src/arena.rs'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ARENA_ERROR,
  ARENA_PAGE_SIZE,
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
} from '../../src/air-kernel-core/shared-arena.mjs';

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

function arenaWith(pages = 1, options) {
  const mem = makeMock(pages);
  return { mem, arena: new SharedArena(mem, options) };
}

function assertCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SharedArenaError, `expected SharedArenaError, got ${String(err)}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('constructor fail-closed validation', () => {
  assertCode(() => new SharedArena(null), ARENA_ERROR.INVALID_MEMORY);
  assertCode(() => new SharedArena(42), ARENA_ERROR.INVALID_MEMORY);
  assertCode(() => new SharedArena({}), ARENA_ERROR.INVALID_MEMORY);
  assertCode(() => new SharedArena({ buffer: 123 }), ARENA_ERROR.INVALID_MEMORY);
  assertCode(() => new SharedArena(new ArrayBuffer(16), { baseOffset: -1 }), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => new SharedArena(new ArrayBuffer(16), { baseOffset: 2.5 }), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => new SharedArena(new ArrayBuffer(16), { baseOffset: 17 }), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(
    () => new SharedArena(new ArrayBuffer(16), { baseOffset: 8, capacityBytes: 9 }),
    ARENA_ERROR.INVALID_ARGUMENT,
  );
  assertCode(() => new SharedArena(new ArrayBuffer(16), { capacityBytes: -1 }), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => new SharedArena(new ArrayBuffer(16), null), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => new SharedArena(new ArrayBuffer(16), []), ARENA_ERROR.INVALID_ARGUMENT);

  const fixed = new SharedArena(new ArrayBuffer(64));
  assert.equal(fixed.capacity, 64);
  assert.equal(fixed.offset, 0);
  assert.equal(fixed.generation, 0);
  assert.equal(fixed.bufferEpoch, 0);
  assert.equal(createSharedArena(new ArrayBuffer(8)).capacity, 8);
});

test('reserve bump allocation, alignment, cursor and metadata', () => {
  const { arena } = arenaWith(1);
  const a = arena.reserve(3, { align: 1 });
  assert.equal(a.offset, 0);
  assert.equal(a.byteLength, 3);
  assert.equal(a.generation, 0);
  assert.equal(arena.offset, 3);

  const b = arena.reserve(4, { align: 8 });
  assert.equal(b.offset, 8);
  assert.equal(arena.offset, 12);

  // alignment padding consumes space
  assert.ok(b.offset >= a.offset + a.byteLength);

  const z = arena.reserve(0);
  assert.equal(z.byteLength, 0);
  assert.equal(z.offset, 16);
  assert.equal(arena.isCurrent(z), true);
  assert.equal(arena.u8View(z).length, 0);

  assert.ok(Object.isFrozen(a));

  assertCode(() => arena.reserve(-1), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => arena.reserve(1.5), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => arena.reserve(NaN), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => arena.reserve(1, { align: 3 }), ARENA_ERROR.INVALID_ALIGNMENT);
  assertCode(() => arena.reserve(1, { align: 0 }), ARENA_ERROR.INVALID_ALIGNMENT);
  assertCode(() => arena.reserve(1, { align: -2 }), ARENA_ERROR.INVALID_ALIGNMENT);
  assertCode(() => arena.reserve(1, { align: 131072 }), ARENA_ERROR.INVALID_ALIGNMENT);
  assert.equal(arena.offset, 16, 'failed reserves must not move the cursor');
});

test('out of memory fail-closed with unchanged cursor; capacityBytes window', () => {
  const { arena } = arenaWith(1, { capacityBytes: 32 });
  arena.reserve(32);
  const before = arena.offset;
  assertCode(() => arena.reserve(1, { align: 1 }), ARENA_ERROR.OUT_OF_MEMORY);
  assert.equal(arena.offset, before);
  assert.equal(arena.remainingBytes, 0);
  assert.equal(arena.usedBytes, 32);

  const { arena: small } = arenaWith(1, { capacityBytes: 16 });
  assertCode(() => small.reserve(17), ARENA_ERROR.OUT_OF_MEMORY);
  assert.equal(small.offset, 0);
});

test('baseOffset window isolates a sub-range', () => {
  const buf = new ArrayBuffer(64);
  const arena = new SharedArena(buf, { baseOffset: 16, capacityBytes: 16 });
  assert.equal(arena.offset, 16);
  assert.equal(arena.remainingBytes, 16);
  const r = arena.reserve(8);
  assert.equal(r.offset, 16);
  const view = arena.u8View(r);
  view[0] = 0xab;
  assert.equal(new Uint8Array(buf)[16], 0xab);
  assertCode(() => arena.reserve(9), ARENA_ERROR.BOUNDS.code === ARENA_ERROR.BOUNDS
    ? ARENA_ERROR.OUT_OF_MEMORY
    : ARENA_ERROR.OUT_OF_MEMORY);
});

test('generation tracking: reset and rewind invalidate old reservations', () => {
  const { arena } = arenaWith(1);
  const r1 = arena.reserve(16);
  assert.equal(arena.isCurrent(r1), true);
  const gen = arena.reset();
  assert.equal(gen, 1);
  assert.equal(arena.generation, 1);
  assert.equal(arena.offset, 0);
  assert.equal(arena.isCurrent(r1), false);
  assertCode(() => arena.assertCurrent(r1), ARENA_ERROR.STALE_GENERATION);
  assertCode(() => arena.u8View(r1), ARENA_ERROR.STALE_GENERATION);
  assert.equal(arena.isCurrent(null), false);
  assert.equal(arena.isCurrent({}), false);
  assert.equal(arena.isCurrent('x'), false);

  const r2 = arena.reserve(8);
  const cp = arena.mark();
  const r3 = arena.reserve(8);
  assert.equal(arena.rewind(cp), 2);
  assert.equal(arena.isCurrent(r2), false);
  assert.equal(arena.isCurrent(r3), false);
  assertCode(() => arena.rewind(cp), ARENA_ERROR.STALE_CHECKPOINT);

  const cp2 = arena.mark();
  arena.reserve(4);
  arena.reset();
  assertCode(() => arena.rewind(cp2), ARENA_ERROR.STALE_CHECKPOINT);

  assertCode(() => arena.rewind({ offset: 0, generation: arena.generation }), ARENA_ERROR.INVALID_CHECKPOINT);
  assertCode(() => arena.rewind(null), ARENA_ERROR.INVALID_CHECKPOINT);
});

test('foreign reservations rejected (other arena, forgery, spread copy)', () => {
  const { arena: a } = arenaWith(1);
  const { arena: b } = arenaWith(1);
  const rb = b.reserve(8);
  assertCode(() => a.assertCurrent(rb), ARENA_ERROR.FOREIGN_RESERVATION);
  assert.equal(a.isCurrent(rb), false);
  const ra = a.reserve(8);
  assertCode(() => a.assertCurrent({ ...ra }), ARENA_ERROR.FOREIGN_RESERVATION);
  assertCode(() => a.assertCurrent(Object.freeze({ ...ra })), ARENA_ERROR.FOREIGN_RESERVATION);
});

test('typed views: alloc helpers, alignment fail-closed, live views', () => {
  const { arena, mem } = arenaWith(1);
  const u8 = arena.allocU8(4);
  assert.equal(u8.kind, 'u8');
  assert.equal(u8.count, 4);
  assert.ok(u8.view instanceof Uint8Array);
  u8.view[0] = 7;
  assert.equal(new Uint8Array(mem.buffer)[u8.offset], 7);

  const u32 = arena.allocU32(3);
  assert.ok(u32.view instanceof Uint32Array);
  assert.equal(u32.offset % 4, 0);
  assert.equal(u32.byteLength, 12);
  u32.view[1] = 0xdeadbeef;
  assert.equal(new Uint32Array(mem.buffer)[u32.offset / 4 + 1], 0xdeadbeef);

  const f32 = arena.allocF32(2);
  assert.ok(f32.view instanceof Float32Array);
  f32.view[0] = 1.5;
  assert.equal(new Float32Array(mem.buffer)[f32.offset / 4], 1.5);

  const f64 = arena.allocF64(2);
  assert.ok(f64.view instanceof Float64Array);
  assert.equal(f64.offset % 8, 0);
  f64.view[1] = Math.PI;
  assert.equal(new Float64Array(mem.buffer)[f64.offset / 8 + 1], Math.PI);

  // view() on a reservation whose length is not a multiple of element size
  const odd = arena.reserve(6, { align: 2 });
  assertCode(() => arena.u32View(odd), ARENA_ERROR.MISALIGNED);
  assertCode(() => arena.view(odd, 'u16'), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => arena.view(odd), ARENA_ERROR.INVALID_ARGUMENT);
  assert.equal(arena.u8View(odd).byteLength, 6);

  // misaligned offset: reserve with align 1 then ask for f64 via alloc path options
  const { arena: a2 } = arenaWith(1);
  a2.reserve(1, { align: 1 });
  const beforeOffset = a2.offset;
  assertCode(() => a2.allocF64(1, { align: 1 }), ARENA_ERROR.MISALIGNED);
  assert.equal(a2.offset, beforeOffset, 'misaligned alloc must not move cursor');
  const ok = a2.allocF64(1);
  assert.equal(ok.offset % 8, 0);

  assertCode(() => arena.allocU32(-1), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => arena.allocU32(1.5), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => arena.allocU32(1, { align: 3 }), ARENA_ERROR.INVALID_ALIGNMENT);
  assert.equal(ARENA_VIEW_BYTES.u8, 1);
  assert.equal(ARENA_VIEW_BYTES.f64, 8);
});

test('reservation LE helpers: round-trip, bounds, range fail-closed', () => {
  const { arena, mem } = arenaWith(1);
  const r = arena.reserve(32);
  arena.writeU8(r, 0, 0xff);
  assert.equal(arena.readU8(r, 0), 0xff);
  // Reservation LE helpers are element-indexed: index 1 for u16 = bytes 2..3.
  arena.writeU16LE(r, 1, 0x1234);
  assert.equal(arena.readU16LE(r, 1), 0x1234);
  // little-endian byte order in the underlying buffer
  const raw = new Uint8Array(mem.buffer);
  assert.equal(raw[r.offset + 2], 0x34);
  assert.equal(raw[r.offset + 3], 0x12);

  arena.writeU32LE(r, 1, 0xdeadbeef);
  assert.equal(arena.readU32LE(r, 1), 0xdeadbeef);
  arena.writeF32LE(r, 2, 1.5);
  assert.equal(arena.readF32LE(r, 2), 1.5);
  arena.writeF64LE(r, 2, Math.PI);
  assert.equal(arena.readF64LE(r, 2), Math.PI);

  assertCode(() => arena.writeU8(r, 0, 256), ARENA_ERROR.RANGE);
  assertCode(() => arena.writeU8(r, 0, -1), ARENA_ERROR.RANGE);
  assertCode(() => arena.writeU16LE(r, 0, 65536), ARENA_ERROR.RANGE);
  assertCode(() => arena.writeU32LE(r, 0, 0x100000000), ARENA_ERROR.RANGE);
  assertCode(() => arena.writeU32LE(r, 0, 1.5), ARENA_ERROR.RANGE);
  assertCode(() => arena.writeF32LE(r, 0, 'x'), ARENA_ERROR.INVALID_ARGUMENT);

  assertCode(() => arena.readU8(r, 32), ARENA_ERROR.BOUNDS);
  assertCode(() => arena.readU32LE(r, 30), ARENA_ERROR.BOUNDS);
  assertCode(() => arena.readF64LE(r, 25), ARENA_ERROR.BOUNDS);
  assertCode(() => arena.readU8(r, -1), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => arena.readU8(r, 0.5), ARENA_ERROR.INVALID_ARGUMENT);

  arena.reset();
  assertCode(() => arena.readU8(r, 0), ARENA_ERROR.STALE_GENERATION);
});

test('growth detection: epoch increments, offsets/contents preserved, fresh views bound to new buffer', () => {
  const { arena, mem } = arenaWith(1);
  const a = arena.allocU32(2);
  a.view[0] = 0x11223344;
  const epoch0 = arena.bufferEpoch;
  assert.equal(epoch0, 0);

  arena.growByPages(1);
  assert.deepEqual(mem._state.growCalls, [1]);
  assert.equal(arena.bufferByteLength, 2 * ARENA_PAGE_SIZE);
  assert.ok(arena.bufferEpoch > epoch0);
  assert.equal(arena.isCurrent(a.reservation), true);

  const fresh = arena.u32View(a.reservation);
  assert.equal(fresh[0], 0x11223344);
  assert.equal(fresh.buffer, mem.buffer);

  const b = arena.reserve(ARENA_PAGE_SIZE);
  assert.equal(arena.isCurrent(b), true);
  assertCode(() => arena.reserve(2 * ARENA_PAGE_SIZE, { align: 1 }), ARENA_ERROR.OUT_OF_MEMORY);

  arena.growToCapacity(arena.usedBytes + 16);
  assert.equal(arena.isCurrent(b), true);
});

test('grow failures: fixed buffer unsupported, mock throw wrapped, fixed window not extended', () => {
  const fixed = new SharedArena(new ArrayBuffer(64));
  assertCode(() => fixed.growByPages(1), ARENA_ERROR.GROW_UNSUPPORTED);
  assertCode(() => fixed.reserve(128, { grow: true }), ARENA_ERROR.GROW_UNSUPPORTED);
  assertCode(() => fixed.growByPages(0), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => fixed.growByPages(1.5), ARENA_ERROR.INVALID_ARGUMENT);

  const throwing = {
    buffer: new ArrayBuffer(ARENA_PAGE_SIZE),
    grow() {
      throw new Error('nope');
    },
  };
  const ta = new SharedArena(throwing);
  assertCode(() => ta.growByPages(1), ARENA_ERROR.GROW_FAILED);
  assertCode(() => ta.reserve(ARENA_PAGE_SIZE + 8, { grow: true }), ARENA_ERROR.GROW_FAILED);
  assert.equal(ta.offset, 0);

  const mem = makeMock(1);
  const capped = new SharedArena(mem, { capacityBytes: 16 });
  assertCode(() => capped.reserve(32, { grow: true }), ARENA_ERROR.OUT_OF_MEMORY);
  assert.equal(capped.offset, 0);
  assertCode(() => capped.growToCapacity(32), ARENA_ERROR.INVALID_ARGUMENT);
});

test('real WebAssembly.Memory smoke with growth', () => {
  const mem = new WebAssembly.Memory({ initial: 1 });
  const arena = new SharedArena(mem);
  const a = arena.allocU32(2);
  a.view[0] = 42;
  const oldBuffer = mem.buffer;
  arena.growByPages(1);
  assert.notEqual(mem.buffer, oldBuffer);
  assert.equal(arena.u32View(a.reservation)[0], 42);
});

test('detached/shrunk buffer fail-closed (mock shrink)', () => {
  const { arena, mem } = arenaWith(1);
  const r = arena.reserve(16);
  mem._shrinkTo(8);
  assertCode(() => arena.reserve(1), ARENA_ERROR.DETACHED_BUFFER);
  assertCode(() => arena.u8View(r), ARENA_ERROR.DETACHED_BUFFER);
  assert.equal(arena.isCurrent(r), false);
});

test('standalone LE helpers over windows + fail-closed', () => {
  const buf = new ArrayBuffer(16);
  writeU8(buf, 0, 0x7f);
  assert.equal(readU8(buf, 0), 0x7f);
  writeU16LE(buf, 2, 0xabcd);
  assert.equal(readU16LE(buf, 2), 0xabcd);
  assert.equal(new Uint8Array(buf)[2], 0xcd);
  assert.equal(new Uint8Array(buf)[3], 0xab);
  writeU32LE(buf, 4, 0xffffffff);
  assert.equal(readU32LE(buf, 4), 0xffffffff);
  writeF32LE(buf, 8, -0.5);
  assert.equal(readF32LE(buf, 8), -0.5);
  writeF64LE(buf, 8, 2.5);
  assert.equal(readF64LE(buf, 8), 2.5);

  const dv = new DataView(new ArrayBuffer(8), 2, 4);
  writeU32LE(dv, 0, 0x01020304);
  assert.equal(readU32LE(dv, 0), 0x01020304);
  assert.equal(new Uint8Array(dv.buffer)[2], 0x04);

  const ta = new Uint8Array(8);
  writeU16LE(ta, 4, 0xbeef);
  assert.equal(readU16LE(ta, 4), 0xbeef);

  assertCode(() => readU8(buf, 16), ARENA_ERROR.BOUNDS);
  assertCode(() => readU32LE(buf, 14), ARENA_ERROR.BOUNDS);
  assertCode(() => writeU8(buf, 16, 1), ARENA_ERROR.BOUNDS);
  assertCode(() => writeU8(buf, 0, 300), ARENA_ERROR.RANGE);
  assertCode(() => readU8(null, 0), ARENA_ERROR.INVALID_ARGUMENT);
  assertCode(() => readU8(buf, -1), ARENA_ERROR.INVALID_ARGUMENT);
});

test('source has no node: imports and no eval/Function (static hygiene)', () => {
  const src = readFileSync(fileURLToPath(new URL('../../src/air-kernel-core/shared-arena.mjs', import.meta.url)), 'utf8');
  assert.equal(/from\s+['"]node:/.test(src), false);
  assert.equal(/require\(/.test(src), false);
  assert.equal(/\beval\s*\(/.test(src), false);
  assert.equal(/new\s+Function/.test(src), false);
  assert.equal(src.includes('\r\n'), false);
});

test('mark/rewind cursor semantics preserve earlier reservations before checkpoint', () => {
  const { arena } = arenaWith(1);
  const r1 = arena.reserve(8);
  const cp = arena.mark();
  const r2 = arena.reserve(8);
  arena.rewind(cp);
  assert.equal(arena.offset, cp.offset);
  const r3 = arena.reserve(8);
  assert.equal(r3.offset, r2.offset, 'rewind reuses the freed range');
  assert.equal(arena.isCurrent(r3), true);
  // r1 predates the checkpoint but the rewind bumped the generation,
  // so r1 is stale by design (single-generation arena).
  assert.equal(arena.isCurrent(r1), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteWriter, readVarint5 } from '../../src/ir/bytes.mjs';
import {
  ROOT_SENTINEL,
  isValidLk2Header,
  isValidTypedStyleRecord,
  patchFrameAndViewport,
  patchNodeIds,
  validateLk2Header,
  validateTypedStyleRecord,
} from '../../src/ir/lk2-patch.mjs';
import { buildLk2InsertTemplate } from './helpers.mjs';

function buildHeader({ width = 100, height = 200, dpr = 1 } = {}) {
  const writer = new ByteWriter(64);
  writer.fixedAscii('LK2\0', 4);
  writer.u16(2).u8(0).u8(0).u32(7);
  writer.f32(width).f32(height).f32(dpr);
  writer.utf8('tk');
  return writer.finish().slice();
}

function buildStyle({ fontMetricsId = 5 } = {}) {
  const writer = new ByteWriter(64);
  writer.u8(0xff).u8(2).u32(fontMetricsId);
  writer.varint(1).varint(0).u8(1).utf8('block');
  writer.varint(0);
  return writer.finish().slice();
}

function assertRangeError(fn, pattern, label) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RangeError, `${label}: expected RangeError, got ${error?.constructor?.name}: ${error?.message}`);
    if (pattern) assert.match(error.message, pattern, label);
    return true;
  }, label);
}

test('byteOffset positional form rejects coercible non-number offsets instead of defaulting to 0', () => {
  const header = buildHeader();
  for (const [label, bad] of [
    ['NaN', NaN],
    ['null', null],
    ['empty string', ''],
    ['false', false],
    ['BigInt 0n', 0n],
    ['BigInt 1n', 1n],
    ['Symbol', Symbol('offset')],
    ['unsafe integer 2**53', 2 ** 53],
    ['negative', -1],
    ['fraction', 1.5],
  ]) {
    assertRangeError(() => validateLk2Header(header, bad), /invalid byte offset/i, `offset ${label}`);
    assertRangeError(() => validateTypedStyleRecord(buildStyle(), bad), /invalid byte offset/i, `typed offset ${label}`);
    assert.equal(isValidLk2Header(header, bad), false, `isValidLk2Header offset ${label}`);
    assert.equal(isValidTypedStyleRecord(buildStyle(), bad), false, `isValidTypedStyleRecord offset ${label}`);
  }
  // -0 is the one falsy number that is a valid offset and normalizes to +0.
  assert.equal(validateLk2Header(header, -0).frameId, 7);
  assert.equal(validateLk2Header(header, undefined).frameId, 7);
});

test('options-object form rejects array-like offset objects and honors own fields once', () => {
  const header = buildHeader();
  for (const bad of [[5], [], { 0: 0 }, new Uint8Array([0])]) {
    assertRangeError(() => validateLk2Header(header, bad), /invalid byte offset/i, `array-like ${String(bad)}`);
  }
  assertRangeError(() => validateLk2Header(header, { byteOffset: NaN }), /invalid byte offset/i, 'byteOffset NaN');
  assertRangeError(() => validateLk2Header(header, { byteOffset: null }), /invalid byte offset/i, 'byteOffset null');
  assertRangeError(() => validateLk2Header(header, { byteOffset: 2 ** 53 }), /invalid byte offset/i, 'byteOffset unsafe');

  let reads = 0;
  const mutable = {};
  Object.defineProperty(mutable, 'byteOffset', {
    enumerable: true,
    get() { reads += 1; return reads === 1 ? 0 : NaN; },
  });
  assert.equal(validateLk2Header(header, mutable).frameId, 7, 'first read wins');
  assert.equal(reads, 1, 'byteOffset getter read exactly once');
  assert.ok(!Object.is(validateLk2Header(header, { byteOffset: -0 }).byteOffset, -0) || validateLk2Header(header, { byteOffset: -0 }).bodyOffset === 0);
});

test('throwing getters surface as RangeError naming the field, never as engine coercion errors', () => {
  const header = buildHeader();
  const style = buildStyle();

  const throwingOffset = {};
  Object.defineProperty(throwingOffset, 'byteOffset', { enumerable: true, get() { throw new Error('offset-boom'); } });
  assertRangeError(() => validateLk2Header(header, throwingOffset), /byteOffset.*offset-boom/i, 'byteOffset getter');

  const throwingExpected = {};
  Object.defineProperty(throwingExpected, 'expectedFontMetricsId', { enumerable: true, get() { throw new Error('expected-boom'); } });
  assertRangeError(() => validateTypedStyleRecord(style, 0, throwingExpected), /expectedFontMetricsId.*expected-boom/i, 'expectedFontMetricsId getter');
  assert.equal(isValidTypedStyleRecord(style, 0, throwingExpected), false);

  const throwingFinite = {};
  Object.defineProperty(throwingFinite, 'requireFiniteViewport', { enumerable: true, get() { throw new Error('finite-boom'); } });
  assertRangeError(() => validateLk2Header(header, 0, throwingFinite), /requireFiniteViewport.*finite-boom/i, 'requireFiniteViewport getter');

  // An options object whose valueOf throws is never coerced: it carries no
  // own byteOffset field, so it defaults to offset 0 without invoking it.
  const evilValueOf = { valueOf() { throw new Error('valueOf-boom'); } };
  assert.equal(validateLk2Header(header, evilValueOf).frameId, 7);
});

test('typed option fields require their documented types before any comparison', () => {
  const nanHeader = buildHeader({ width: NaN });
  for (const bad of ['yes', 1, null, 0n, {}]) {
    assertRangeError(
      () => validateLk2Header(nanHeader, 0, { requireFiniteViewport: bad }),
      /invalid option requireFiniteViewport/i,
      `requireFiniteViewport ${String(bad)}`,
    );
  }
  assert.throws(() => validateLk2Header(nanHeader, 0, { requireFiniteViewport: true }), /viewport values must be finite/i);
  assert.equal(validateLk2Header(nanHeader, 0, { requireFiniteViewport: false }).valid, true);
  assert.equal(validateLk2Header(nanHeader, 0, { requireFiniteViewport: undefined }).valid, true);

  const style = buildStyle();
  for (const bad of [NaN, 1.5, -1, 2 ** 32, 5n, '5', null, {}]) {
    assertRangeError(
      () => validateTypedStyleRecord(style, 0, { expectedFontMetricsId: bad }),
      /invalid option expectedFontMetricsId/i,
      `expectedFontMetricsId ${String(bad)}`,
    );
    assert.equal(isValidTypedStyleRecord(style, 0, { expectedFontMetricsId: bad }), false);
  }
  // -0 is a valid u32 expectation and normalizes to 0 for comparison.
  const emptyStyleWriter = new ByteWriter(16);
  emptyStyleWriter.u8(0xff).u8(2).u32(0).varint(0).varint(0);
  assert.equal(validateTypedStyleRecord(emptyStyleWriter.finish().slice(), 0, { expectedFontMetricsId: -0 }).fontMetricsId, 0);
  assert.equal(validateTypedStyleRecord(style, 0, { expectedFontMetricsId: 5 }).fontMetricsId, 5);
  assert.equal(validateTypedStyleRecord(style, 0, { expectedFontMetricsId: undefined }).fontMetricsId, 5);
});

test('byteLength forms are range-checked as safe integers, BigInt lengths throw instead of being ignored', () => {
  const header = buildHeader();
  assertRangeError(() => validateLk2Header(header, 0, { byteLength: null }), /invalid byte length/i, 'byteLength null');
  assertRangeError(() => validateLk2Header(header, 0, { byteLength: '5' }), /invalid byte length/i, 'byteLength string');
  assertRangeError(() => validateLk2Header(header, 0, { byteLength: NaN }), /invalid byte length/i, 'byteLength NaN');
  assertRangeError(() => validateLk2Header(header, 0, 27n), /invalid byte length/i, 'numeric byteLength BigInt');
  assertRangeError(() => validateTypedStyleRecord(buildStyle(), 0, { byteLength: null }), /invalid byte length/i, 'typed byteLength null');
  assert.equal(validateLk2Header(header, 0, 27).frameId, 7, 'numeric length form preserved');
  assert.equal(validateLk2Header(header, { byteOffset: 0 }).frameId, 7, 'options form preserved');
});

test('patchNodeIds base id and frameId/viewport rejects hostile values with RangeError, not coercion crashes', () => {
  const tpl = buildLk2InsertTemplate({ nodeCount: 1 });
  for (const bad of [Symbol('base'), 10n, '10', NaN, { toString() { throw new Error('ts-boom'); } }]) {
    assertRangeError(() => patchNodeIds(tpl.bytes.slice(), bad, []), /nodeBaseId/i, `nodeBaseId ${typeof bad}`);
  }
  const header = buildHeader();
  for (const bad of [Symbol('frame'), '42', 1.5, -1, { toString() { throw new Error('frame-ts'); } }]) {
    assertRangeError(() => patchFrameAndViewport(header.slice(), bad, 1, 1, 1), /frameId must be u32/i, `frameId ${typeof bad}`);
  }
  for (const bad of [Symbol('w'), { toString() { throw new Error('w-ts'); } }, '100']) {
    assertRangeError(() => patchFrameAndViewport(header.slice(), 1, bad, 1, 1), /viewport w must be a finite f32/i, `viewport w ${typeof bad}`);
  }
  // -0 frameId is accepted and stored as 0.
  const patched = header.slice();
  patchFrameAndViewport(patched, -0, 1, 1, 1);
  assert.equal(new DataView(patched.buffer, patched.byteOffset).getUint32(8, true), 0);
});

test('patchNodeIds reads each slot descriptor field exactly once, so getter swaps cannot redirect a write', () => {
  // Getter returns a valid offset first, then an out-of-range value: a
  // single-read implementation patches successfully at the valid offset.
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 1 });
    let reads = 0;
    const entry = { localIndex: 0 };
    Object.defineProperty(entry, 'nodeIdOffset', {
      enumerable: true,
      get() { reads += 1; return reads === 1 ? tpl.nodeIdOffsets[0] : 99999; },
    });
    patchNodeIds(tpl.bytes, 10, [entry]);
    assert.equal(reads, 1, 'nodeIdOffset read once');
    assert.equal(readVarint5(tpl.bytes, tpl.nodeIdOffsets[0]), 10);
  }
  // Reversed swap: first read is out of range and must fail atomically.
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 1 });
    const before = tpl.bytes.slice();
    let reads = 0;
    const entry = { localIndex: 0 };
    Object.defineProperty(entry, 'nodeIdOffset', {
      enumerable: true,
      get() { reads += 1; return reads === 1 ? 99999 : tpl.nodeIdOffsets[0]; },
    });
    assertRangeError(() => patchNodeIds(tpl.bytes, 10, [entry]), /out of bounds/i, 'first-read out of range');
    assert.equal(reads, 1);
    assert.deepEqual(tpl.bytes, before, 'failed patch writes nothing');
  }
  // Parent getter that throws on second read must not be read twice.
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 2 });
    let reads = 0;
    const child = { nodeIdOffset: tpl.nodeIdOffsets[1], parentIdOffset: tpl.parentIdOffsets[1], localIndex: 1 };
    Object.defineProperty(child, 'localParent', {
      enumerable: true,
      get() { reads += 1; if (reads >= 2) throw new Error('parent-second-read'); return 0; },
    });
    patchNodeIds(tpl.bytes, 10, [{ nodeIdOffset: tpl.nodeIdOffsets[0], localIndex: 0 }, child]);
    assert.equal(reads, 1, 'localParent read once');
    assert.equal(readVarint5(tpl.bytes, tpl.parentIdOffsets[1]), 10);
  }
  // Throwing field getters fail with RangeError before any byte is written.
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 1 });
    const before = tpl.bytes.slice();
    const entry = { nodeIdOffset: tpl.nodeIdOffsets[0] };
    Object.defineProperty(entry, 'localIndex', { enumerable: true, get() { throw new Error('localIndex-boom'); } });
    assertRangeError(() => patchNodeIds(tpl.bytes, 10, [entry]), /localIndex.*localIndex-boom/i, 'localIndex getter');
    assert.deepEqual(tpl.bytes, before);
  }
  // isRoot === true short-circuits: a throwing `root` getter is never read.
  {
    const tpl = buildLk2InsertTemplate({ nodeCount: 1 });
    const entry = { nodeIdOffset: tpl.nodeIdOffsets[0], parentIdOffset: tpl.parentIdOffsets[0], localIndex: 0, isRoot: true };
    Object.defineProperty(entry, 'root', { enumerable: true, get() { throw new Error('root-boom'); } });
    patchNodeIds(tpl.bytes, 10, [entry]);
    assert.equal(readVarint5(tpl.bytes, tpl.parentIdOffsets[0]), ROOT_SENTINEL);
  }
});

test('patchNodeIds ignores prototype-inherited descriptor fields and string slots containers', () => {
  const tpl = buildLk2InsertTemplate({ nodeCount: 1 });
  const before = tpl.bytes.slice();
  try {
    Object.prototype.nodeIdOffset = tpl.nodeIdOffsets[0];
    assert.throws(
      () => patchNodeIds(tpl.bytes, 10, [{ localIndex: 0 }]),
      /missing nodeIdOffset/i,
      'inherited nodeIdOffset must not satisfy the slot',
    );
  } finally {
    delete Object.prototype.nodeIdOffset;
  }
  assert.deepEqual(tpl.bytes, before);
  assert.equal({}.nodeIdOffset, undefined, 'prototype restored');

  const customProtoEntry = Object.create({ nodeIdOffset: tpl.nodeIdOffsets[0], localIndex: 0 });
  assert.throws(() => patchNodeIds(tpl.bytes, 10, [customProtoEntry]), /missing nodeIdOffset/i);

  assert.throws(() => patchNodeIds(tpl.bytes, 10, 'ab'), TypeError, 'string slots are not iterated char-by-char');
  assert.throws(() => patchNodeIds(tpl.bytes, 10, ''), TypeError);

  // Null-prototype descriptors with own fields remain valid.
  const nullProto = Object.create(null);
  nullProto.nodeIdOffset = tpl.nodeIdOffsets[0];
  nullProto.localIndex = 0;
  patchNodeIds(tpl.bytes, 10, [nullProto]);
  assert.equal(readVarint5(tpl.bytes, tpl.nodeIdOffsets[0]), 10);
});

test('slots descriptor map with __proto__ own key patches by value without polluting prototypes', () => {
  const tpl = buildLk2InsertTemplate({ nodeCount: 2 });
  const map = {};
  Object.defineProperty(map, '__proto__', {
    value: { nodeIdOffset: tpl.nodeIdOffsets[0], localIndex: 0 },
    enumerable: true,
    configurable: true,
  });
  map.second = { nodeIdOffset: tpl.nodeIdOffsets[1], localIndex: 1 };
  patchNodeIds(tpl.bytes, 10, map);
  assert.equal(readVarint5(tpl.bytes, tpl.nodeIdOffsets[0]), 10);
  assert.equal(readVarint5(tpl.bytes, tpl.nodeIdOffsets[1]), 11);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

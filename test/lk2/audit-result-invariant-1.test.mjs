import test from 'node:test';
import assert from 'node:assert/strict';

import { ByteWriter } from '../../src/ir/bytes.mjs';
import {
  LKO2_MAGIC_BYTES,
  LKO2_VERSION,
  Lko2DecodeError,
  createResultSoA,
  decodeLko2,
  peekLko2Header,
  readResultToSoA,
} from '../../src/lk2/result.mjs';

function buildFull({ boxId = 10, frameId = 7 } = {}) {
  const w = new ByteWriter(256);
  for (const byte of LKO2_MAGIC_BYTES) w.u8(byte);
  w.u16(LKO2_VERSION);
  w.u8(0);
  w.u32(frameId);
  w.u8(1);
  for (const value of [1, 2, 3, 4, 5, 6, 7, 8]) w.varint(value);
  w.varint(1);
  w.varint(boxId);
  w.u8(3);
  for (const value of [1, 2, 3, 4]) w.f32(value);
  for (const value of [5, 6, 7, 8]) w.f32(value);
  w.varint(1);
  w.varint(boxId);
  w.u32(3);
  w.varint(1);
  w.varint(0);
  w.varint(2);
  w.f32(1);
  w.f32(2);
  w.f32(3);
  return w.finish().slice();
}

function buildDelta({ frameId = 7 } = {}) {
  const w = new ByteWriter(256);
  for (const byte of LKO2_MAGIC_BYTES) w.u8(byte);
  w.u16(LKO2_VERSION);
  w.u8(0);
  w.u32(frameId);
  w.u8(0);
  for (const value of [1, 2, 3, 4, 5, 6, 7, 8]) w.varint(value);
  w.varint(1);
  w.varint(10);
  w.varint(1);
  w.varint(10);
  w.u8(1);
  for (const value of [1, 2, 3, 4]) w.f32(value);
  for (const value of [5, 6, 7, 8]) w.f32(value);
  w.varint(1);
  w.varint(10);
  w.u32(3);
  w.varint(1);
  w.varint(0);
  w.varint(2);
  w.f32(1);
  w.f32(2);
  w.f32(3);
  return w.finish().slice();
}

function withOffsetView(bytes, offset = 10) {
  const big = new Uint8Array(bytes.length + offset);
  big.set(bytes, offset);
  return big.subarray(offset, offset + bytes.length);
}

test('subarray sources with non-zero byteOffset decode and write to SoA', () => {
  const full = buildFull();
  const sub = withOffsetView(full, 10);
  assert.equal(sub.byteOffset, 10);
  assert.equal(decodeLko2(sub).boxCount, 1);
  assert.equal(decodeLko2(sub).frameId, 7);
  assert.equal(peekLko2Header(sub).frameId, 7);
  const soa = createResultSoA(2);
  const summary = readResultToSoA(sub, soa);
  assert.equal(summary.boxCount, 1);
  assert.equal(soa.boxIds[0], 10);
  const withExplicit = createResultSoA(2);
  assert.equal(readResultToSoA(sub, sub.byteLength, withExplicit).boxCount, 1);
});

test('peekLko2Header honours a numeric byteLength argument', () => {
  const full = buildFull();
  assert.equal(peekLko2Header(full, full.byteLength).frameId, 7);
  assert.throws(
    () => peekLko2Header(full, 6),
    (error) => error instanceof Lko2DecodeError && error.code === 'TRUNCATED',
  );
  assert.equal(peekLko2Header(full, { expectedFrameId: 7 }).frameId, 7);
});

test('throwing getters on options fall back to defaults instead of leaking', () => {
  const full = buildFull();
  const throwingMax = { get maxCount() { throw new Error('boom-max'); } };
  assert.equal(decodeLko2(full, throwingMax).boxCount, 1);
  const throwingFrame = { get expectedFrameId() { throw new Error('boom-frame'); } };
  assert.equal(decodeLko2(full, throwingFrame).frameId, 7);
  const throwingProxy = new Proxy({}, { get() { throw new Error('boom-proxy'); } });
  assert.equal(decodeLko2(full, throwingProxy).frameId, 7);
  assert.equal(createResultSoA({ get capacity() { throw new Error('boom-cap'); } }).capacity, 256);
  const throwingMemory = { get memory() { throw new Error('boom-mem'); } };
  assert.equal(decodeLko2(full, throwingMemory).frameId, 7);
});

test('non-object createResultSoA arguments are rejected, never silently defaulted', () => {
  assert.throws(() => createResultSoA(Symbol('cap')), TypeError);
  assert.throws(() => createResultSoA('4'), TypeError);
  assert.throws(() => createResultSoA([4]), TypeError);
  assert.throws(() => createResultSoA(5n), TypeError);
  assert.throws(() => createResultSoA(true), TypeError);
  assert.throws(() => createResultSoA(new Number(4)), TypeError);
  assert.equal(createResultSoA(null).capacity, 256);
  assert.equal(createResultSoA(undefined).capacity, 256);
  assert.equal(createResultSoA({}).capacity, 256);
});

test('numeric edge values are normalised: -0 and frameStamp corruption', () => {
  assert.ok(Object.is(createResultSoA(-0).capacity, 0));
  assert.throws(
    () => decodeLko2(buildFull(), { maxCount: -0 }),
    (error) => error.code === 'COUNT_TOO_LARGE' && /limit 0/.test(error.message) && !/-0/.test(error.message),
  );
  const full = buildFull();
  for (const badStamp of [NaN, Infinity, -1, 1.5]) {
    const soa = createResultSoA(2);
    soa.frameStamp = badStamp;
    const summary = readResultToSoA(full, soa);
    assert.equal(summary.frameStamp, 1, `frameStamp ${badStamp} must reset to 1`);
    assert.equal(soa.boxDirtyStamp[0], 1);
  }
  const wrapped = createResultSoA(2);
  wrapped.frameStamp = 0xffffffff;
  assert.equal(readResultToSoA(full, wrapped).frameStamp, 1);
});

test('unsafe integers are rejected for maxCount and capacity before allocation', () => {
  const full = buildFull();
  assert.throws(() => decodeLko2(full, { maxCount: 2 ** 53 }), TypeError);
  assert.throws(() => decodeLko2(full, { maxCount: Number.MAX_SAFE_INTEGER + 1 }), TypeError);
  assert.throws(() => createResultSoA(Number.MAX_SAFE_INTEGER), RangeError);
  assert.throws(() => createResultSoA(2 ** 53), RangeError);
  assert.throws(() => createResultSoA({ capacity: 2 ** 53 }), RangeError);
  assert.throws(() => createResultSoA({ capacity: 2, lineCapacity: 2 ** 53 }), RangeError);
});

test('idToSlot mapping values must be u32 integers', () => {
  const full = buildFull();
  for (const bad of [1.5, '1', null, true, NaN, 1n, Symbol('m'), { valueOf() { throw new Error('vo'); } }]) {
    const map = new Array(11).fill(0);
    map[10] = bad;
    const soa = createResultSoA({ capacity: 2, idToSlot: map });
    assert.throws(
      () => readResultToSoA(full, soa),
      (error) => error instanceof TypeError && /idToSlot\[10\]/.test(error.message),
      `idToSlot value ${typeof bad} must be rejected`,
    );
  }
  const proxyMap = new Proxy(new Uint32Array(11), {
    get(target, key) {
      if (key === '10') throw new Error('boom-idx');
      return target[key];
    },
  });
  proxyMap[10] = 1;
  const proxied = createResultSoA({ capacity: 2, idToSlot: proxyMap });
  assert.throws(() => readResultToSoA(full, proxied), TypeError);
  const good = new Array(11).fill(0);
  good[10] = 1;
  assert.equal(readResultToSoA(full, createResultSoA({ capacity: 2, idToSlot: good })).boxCount, 1);
});

test('SoA shape validation rejects missing stats and throwing accessors', () => {
  const full = buildFull();
  const missingStats = createResultSoA(2);
  delete missingStats.stats;
  assert.throws(
    () => readResultToSoA(full, missingStats),
    (error) => error instanceof TypeError && /soa\.stats/.test(error.message),
  );
  const throwingCapacity = createResultSoA(2);
  Object.defineProperty(throwingCapacity, 'capacity', {
    get() { throw new Error('boom-capacity'); },
    configurable: true,
  });
  assert.throws(() => readResultToSoA(full, throwingCapacity), TypeError);
  const throwingBoxIds = createResultSoA(2);
  Object.defineProperty(throwingBoxIds, 'boxIds', {
    get() { throw new Error('boom-boxIds'); },
    configurable: true,
  });
  assert.throws(() => readResultToSoA(full, throwingBoxIds), TypeError);
  assert.throws(() => readResultToSoA(full, null), TypeError);
  assert.throws(() => readResultToSoA(full, 'soa'), /must be|byteLength/);
});

test('frozen SoA fails before mutating stats (atomicity)', () => {
  const full = buildFull();
  const soa = createResultSoA(2);
  Object.freeze(soa);
  assert.throws(() => readResultToSoA(full, soa), TypeError);
  assert.deepEqual(Array.from(soa.stats), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(soa.frameId, 0);
});

test('non-writable or accessor meta fields fail before any mutation (atomicity)', () => {
  const full = buildFull();
  const assertUntouched = (soa, label) => {
    assert.deepEqual(Array.from(soa.stats), [0, 0, 0, 0, 0, 0, 0, 0], `${label}: stats must be untouched`);
    assert.equal(soa.boxCount, 0, `${label}: boxCount must be untouched`);
    assert.equal(soa.frameStamp, 0, `${label}: frameStamp must be untouched`);
  };
  const getterOnly = createResultSoA(2);
  Object.defineProperty(getterOnly, 'frameId', { get() { return 99; }, configurable: true });
  assert.throws(() => readResultToSoA(full, getterOnly), TypeError);
  assert.equal(getterOnly.frameId, 99);
  assertUntouched(getterOnly, 'getterOnly frameId');

  const throwingSetter = createResultSoA(2);
  Object.defineProperty(throwingSetter, 'frameId', {
    get() { return 0; },
    set() { throw new Error('set-boom'); },
    configurable: true,
  });
  assert.throws(
    () => readResultToSoA(full, throwingSetter),
    (error) => error instanceof TypeError && /soa\.frameId/.test(error.message) && !/set-boom/.test(error.message),
  );
  assertUntouched(throwingSetter, 'throwing setter frameId');

  for (const field of ['status', 'frameStamp', 'boxCount']) {
    const soa = createResultSoA(2);
    Object.defineProperty(soa, field, { writable: false, value: 0, configurable: true });
    assert.throws(() => readResultToSoA(full, soa), TypeError);
    assertUntouched(soa, `read-only ${field}`);
  }

  const roStats = createResultSoA(2);
  const statsArr = new Array(8).fill(0);
  Object.defineProperty(statsArr, '1', { get() { return 0; }, configurable: true });
  roStats.stats = statsArr;
  assert.throws(() => readResultToSoA(full, roStats), TypeError);
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => roStats.stats[i]), [0, 0, 0, 0, 0, 0, 0, 0]);

  const roRemovedSlots = createResultSoA(2);
  const slotArr = new Array(2).fill(0);
  Object.defineProperty(slotArr, '0', { writable: false, value: 0, configurable: true });
  roRemovedSlots.removedSlots = slotArr;
  assert.throws(() => readResultToSoA(buildDelta(), roRemovedSlots), TypeError);
  assert.deepEqual(Array.from(roRemovedSlots.stats), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(roRemovedSlots.boxCount, 0);
  assert.equal(roRemovedSlots.frameStamp, 0);
});

test('peekLko2Header rejects present-but-invalid non-options byteLength arguments', () => {
  const full = buildFull();
  for (const bad of ['5', 1.5, -1, 2 ** 53, 5n, Symbol('bl'), NaN, Infinity, true]) {
    assert.throws(
      () => peekLko2Header(full, bad),
      (error) => error instanceof TypeError && /byteLength/.test(error.message),
      `byteLength ${typeof bad} must be rejected`,
    );
  }
  assert.equal(peekLko2Header(full, full.byteLength).frameId, 7);
  assert.throws(
    () => peekLko2Header(full, 0),
    (error) => error instanceof Lko2DecodeError && error.code === 'TRUNCATED',
  );
  assert.equal(peekLko2Header(full, { expectedFrameId: 7 }).frameId, 7);
  assert.equal(peekLko2Header(full).frameId, 7);
  assert.equal(peekLko2Header(full, null).frameId, 7);
});

test('Lko2DecodeError tolerates hostile info objects', () => {
  assert.equal(new Lko2DecodeError('x', null).code, 'LKO2_DECODE_ERROR');
  assert.equal(new Lko2DecodeError('x', undefined).code, 'LKO2_DECODE_ERROR');
  assert.equal(new Lko2DecodeError('x', 'str').code, 'LKO2_DECODE_ERROR');
  const throwingCode = new Lko2DecodeError('x', { get code() { throw new Error('boom-code'); }, offset: 3 });
  assert.equal(throwingCode.code, 'LKO2_DECODE_ERROR');
  assert.equal(throwingCode.offset, 3);
  assert.equal(new Lko2DecodeError('x', { code: '' }).code, 'LKO2_DECODE_ERROR');
  assert.equal(new Lko2DecodeError('x', { code: 42 }).code, 'LKO2_DECODE_ERROR');
  assert.equal(new Lko2DecodeError('x', { code: 'CUSTOM' }).code, 'CUSTOM');
  const err = new Lko2DecodeError('x');
  assert.equal(err.name, 'Lko2DecodeError');
  assert.throws(() => { err.name = 'hacked'; }, TypeError);
  assert.equal(err.name, 'Lko2DecodeError');
});

test('invalid sources fail with uniform TypeError', () => {
  for (const bad of [null, undefined, '123', Symbol('s'), 10n, {}, [1, 2, 3]]) {
    assert.throws(
      () => decodeLko2(bad),
      (error) => error instanceof TypeError && /Uint8Array/.test(error.message),
      `source ${typeof bad} must be rejected`,
    );
  }
  const throwingPrimitive = { [Symbol.toPrimitive]() { throw new Error('prim'); } };
  assert.throws(() => decodeLko2(throwingPrimitive), TypeError);
  assert.throws(() => decodeLko2({ valueOf() { throw new Error('vo'); } }), TypeError);
});

test('options byteLength is honoured on the SoA-object overload', () => {
  const full = buildFull();
  assert.throws(
    () => readResultToSoA(full, createResultSoA(2), { byteLength: 5 }),
    (error) => error instanceof Lko2DecodeError && error.code === 'TRUNCATED',
  );
  assert.equal(readResultToSoA(full, createResultSoA(2), { byteLength: full.byteLength }).boxCount, 1);
});

test('valid behaviour is preserved: delta decode and pointer peek', () => {
  const delta = buildDelta();
  assert.equal(decodeLko2(delta).boxCount, 1);
  const backing = new ArrayBuffer(256);
  new Uint8Array(backing).set(buildFull(), 32);
  assert.equal(peekLko2Header(32, buildFull().byteLength, { memory: { buffer: backing } }).frameId, 7);
  assert.equal(decodeLko2(buildFull(), { allowNonZeroStatus: true }).status, 0);
  assert.equal(decodeLko2(buildFull(), null).frameId, 7);
});

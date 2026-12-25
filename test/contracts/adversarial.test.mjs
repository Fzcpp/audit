import test from 'node:test';
import assert from 'node:assert/strict';

import {
  levelToMask,
  maskToLevel,
  levelToSchedulerMask,
  schedulerMaskToLevel,
  normalizeDirtyToMask,
  normalizeDirtyToLevel,
} from '../../src/contracts/dirty.mjs';
import {
  normalizeRect,
  validateRect,
  isRect,
  rectToBounds,
  boundsToRect,
  unionRects,
  intersectRects,
  convertRectSpace,
  subtractRect,
  subtractRects,
  mergeByteRanges,
} from '../../src/contracts/geometry.mjs';
import {
  CONTRACT_ERRORS,
  ContractError,
  createSlotChangeEvent,
  mapUpstreamErrorCode,
  normalizeContractError,
} from '../../src/contracts/slot-events.mjs';

test('M135-A: null/undefined options are treated as absent options everywhere', () => {
  const rect = { x: 0, y: 0, width: 1, height: 1 };
  assert.deepEqual(normalizeRect(rect, null), { x: 0, y: 0, width: 1, height: 1 });
  assert.deepEqual(normalizeRect(rect, undefined), { x: 0, y: 0, width: 1, height: 1 });
  assert.equal(validateRect(rect, null), true);
  assert.equal(isRect(rect, null), true);
  assert.equal(isRect({ x: 0, y: 0, width: -1, height: 1 }, null), false);
  // A null options value must never surface as a raw TypeError about property reads.
  assert.throws(
    () => normalizeRect({ x: 0, y: 0, width: -1, height: 1 }, null),
    (err) => err instanceof RangeError && /non-negative/.test(err.message),
  );
});

test('M135-B: dirty conversions canonicalize -0 to +0 and never leak negative zero', () => {
  assert.ok(Object.is(normalizeDirtyToMask(-0, { inputKind: 'mask' }), 0));
  assert.ok(!Object.is(normalizeDirtyToMask(-0, { inputKind: 'mask' }), -0));
  assert.ok(Object.is(normalizeDirtyToLevel(-0, { inputKind: 'level' }), 0));
  assert.ok(Object.is(maskToLevel(-0), 0));
  assert.ok(Object.is(levelToMask(-0), 0));
  assert.ok(Object.is(levelToSchedulerMask(-0), 0));
  for (const level of [0, 1, 2, 3]) {
    assert.ok(!Object.is(levelToMask(level), -0), `levelToMask(${level}) must not be -0`);
    assert.ok(!Object.is(levelToSchedulerMask(level), -0), `levelToSchedulerMask(${level}) must not be -0`);
  }
});

test('M135-C: inputKind is read exactly once (getter flip cannot silently remap the level)', () => {
  let reads = 0;
  const flipping = {
    get inputKind() {
      reads += 1;
      return reads === 1 ? 'mask' : 'level';
    },
  };
  // inputKind='mask' must win: 1 as mask -> DIRTY_MASK.LAYOUT (1), never re-read as 'level' (-> 4).
  assert.equal(normalizeDirtyToMask(1, flipping), 1);
  assert.equal(reads, 1, 'inputKind must be read exactly once per call');

  let reads2 = 0;
  const flipping2 = {
    get inputKind() {
      reads2 += 1;
      return reads2 === 1 ? 'level' : 'mask';
    },
  };
  assert.equal(normalizeDirtyToLevel(1, flipping2), 1, 'level 1 stays FIELD level');
  assert.equal(reads2, 1);
});

test('M135-D: rect/bounds arithmetic overflow to Infinity throws instead of returning Infinity', () => {
  assert.throws(() => rectToBounds({ x: 3e38, y: 3e38, width: 3e38, height: 3e38 }), RangeError);
  assert.throws(() => rectToBounds({ x: 0, y: 0, width: 1e308, height: 1 }), RangeError);
  assert.throws(
    () => unionRects({ x: 0, y: 0, width: 1e308, height: 1 }, { x: 1e308, y: 0, width: 1e308, height: 1 }),
    RangeError,
  );
  assert.throws(
    () => intersectRects({ x: 1e308, y: 0, width: 1e308, height: 10 }, { x: 1.2e308, y: 0, width: 1e308, height: 10 }),
    RangeError,
  );
  // Finite results stay finite and f32-rounded on the derived edges.
  const b = rectToBounds({ x: 1e38, y: 0, width: 1e38, height: 1 });
  assert.ok(Number.isFinite(b.x1));
  assert.equal(b.x1, Math.fround(1e38 + 1e38));
});

test('M135-E: mergeByteRanges rejects conflicting maxGap declarations instead of silently ignoring one', () => {
  assert.throws(() => mergeByteRanges([[0, 4], [6, 10]], 0, { maxGap: 5 }), RangeError);
  assert.throws(() => mergeByteRanges([[0, 4], [6, 10]], 1, { maxGap: 5 }), RangeError);
  // Identical duplicate declarations are unambiguous and accepted.
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], 2, { maxGap: 2 }), [[0, 10]]);
  // options-object form via the second argument still works.
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], { maxGap: 2, format: 'tuple' }), [[0, 10]]);
  // options.maxGap alone (positional omitted) is honored, never silently dropped.
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], { maxGap: 2 }), [[0, 10]]);
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], undefined, { maxGap: 2 }), [[0, 10]]);
  // -0 byte offsets canonicalize to +0.
  const merged = mergeByteRanges([[-0, 4]]);
  assert.ok(!Object.is(merged[0][0], -0));
});

test('M135-F: offset slot values are snapshotted once (getter flip cannot bypass NaN validation)', () => {
  // A getter that turns NaN on re-read: either creation rejects outright, or the
  // stored snapshot is the single validated read. Storing a second-read NaN fails.
  let reads = 0;
  const hostile = {
    get x() {
      reads += 1;
      return reads === 1 ? 1 : NaN;
    },
    y: 2,
  };
  let hostileEvent = null;
  let hostileErr = null;
  try {
    hostileEvent = createSlotChangeEvent({ instanceId: 1, slotName: 'o', kind: 'offset', newValue: hostile, timestamp: 0 });
  } catch (err) {
    hostileErr = err;
  }
  if (hostileErr) {
    assert.equal(hostileErr.code, CONTRACT_ERRORS.ERR_NAN_VALUE);
  } else {
    assert.deepEqual(hostileEvent.newValue, { x: 1, y: 2 }, 'stored offset must be the validated snapshot, never a re-read');
    assert.equal(reads, 1, 'offset x must be read exactly once');
  }

  let reads2 = 0;
  const shifting = {
    get x() {
      reads2 += 1;
      return reads2 === 1 ? 1 : 999;
    },
    y: 2,
  };
  const event = createSlotChangeEvent({ instanceId: 1, slotName: 'o', kind: 'offset', newValue: shifting, timestamp: 0 });
  assert.deepEqual(event.newValue, { x: 1, y: 2 }, 'stored value must be the validated snapshot');
  assert.equal(reads2, 1, 'each offset component must be read exactly once');
});

test('M135-G: canonical CONTRACT_ERRORS codes pass through mapUpstreamErrorCode and normalizeContractError', () => {
  for (const code of Object.values(CONTRACT_ERRORS)) {
    assert.equal(mapUpstreamErrorCode(code), code, `${code} must map to itself`);
  }
  // An explicit upstream code must win over message-pattern heuristics.
  const err = Object.assign(new Error('unknown slot zzz'), { code: 'ERR_POOL_OUT_OF_BOUNDS' });
  assert.equal(normalizeContractError(err).code, CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS);
  const rectErr = Object.assign(new Error('bad rect'), { code: 'ERR_INVALID_RECT' });
  assert.equal(normalizeContractError(rectErr).code, CONTRACT_ERRORS.ERR_INVALID_RECT);
  const byteErr = { reason: 'ERR_INVALID_BYTE_RANGE', message: 'm' };
  assert.equal(normalizeContractError(byteErr).code, CONTRACT_ERRORS.ERR_INVALID_BYTE_RANGE);
});

test('M135-H: rect field getters are read exactly once', () => {
  let reads = 0;
  const rect = {
    get x() {
      reads += 1;
      return 5;
    },
    y: 0,
    width: 1,
    height: 1,
  };
  assert.deepEqual(normalizeRect(rect), { x: 5, y: 0, width: 1, height: 1 });
  assert.equal(reads, 1);
});

test('M183-A: subtractRect forwards allowNegativeSize instead of re-throwing on its own option', () => {
  // The internal intersectRects call previously dropped the caller's allowNegativeSize,
  // so the error message told callers to pass an option they had already passed.
  const neg = { x: 0, y: 0, width: -10, height: 10 };
  assert.doesNotThrow(() => subtractRect(neg, { x: -5, y: 0, width: 2, height: 5 }, { allowNegativeSize: true }));
  assert.doesNotThrow(() => subtractRects(neg, [{ x: -5, y: 0, width: 2, height: 5 }], { allowNegativeSize: true }));
  // Negative sizes stay rejected when the option is absent.
  assert.throws(() => subtractRect(neg, { x: -5, y: 0, width: 2, height: 5 }), RangeError);
  // Normal subtraction still partitions the base rect exactly.
  assert.deepEqual(subtractRect({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 0, width: 5, height: 10 }), [
    { x: 0, y: 0, width: 5, height: 10 },
  ]);
});

test('M183-B: mergeByteRanges never silently drops a third-argument declaration', () => {
  // Object-form 2nd argument + declared 3rd options: formats/maxGap must merge or agree.
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], { maxGap: 0 }, { format: 'tuple' }), [[0, 4], [6, 10]]);
  assert.throws(() => mergeByteRanges([[0, 4], [6, 10]], { maxGap: 0, format: 'tuple' }, { maxGap: 5 }), RangeError);
  assert.throws(() => mergeByteRanges([[0, 4], [6, 10]], { maxGap: 2, format: 'tuple' }, { format: 'object' }), RangeError);
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], { maxGap: 2, format: 'tuple' }, { maxGap: 2, format: 'tuple' }), [[0, 10]]);
});

test('M183-C: dirty range errors stay RangeError with a description for unstringifiable values', () => {
  // Object.create(null) cannot be String()-ified; the rejection must remain a
  // RangeError describing the value type, never a raw conversion TypeError.
  for (const bad of [Object.create(null), Symbol('mask')]) {
    assert.throws(() => maskToLevel(bad), (err) => err instanceof RangeError && /maskToLevel/.test(err.message));
    assert.throws(() => levelToMask(bad), (err) => err instanceof RangeError && /levelToMask/.test(err.message));
    assert.throws(() => schedulerMaskToLevel(bad), (err) => err instanceof RangeError && /schedulerMaskToLevel/.test(err.message));
    assert.throws(() => normalizeDirtyToMask(bad, { inputKind: 'mask' }), (err) => err instanceof RangeError);
    assert.throws(() => normalizeDirtyToLevel(bad, { inputKind: 'level' }), (err) => err instanceof RangeError);
  }
  // Unknown levels reject honestly; the LAYOUT 4-trap is on the mask side only.
  assert.throws(() => normalizeDirtyToMask(4, { inputKind: 'level' }), RangeError);
  assert.throws(() => normalizeDirtyToLevel(4, { inputKind: 'level' }), RangeError);
  assert.equal(normalizeDirtyToLevel(4, { inputKind: 'mask' }), 1);
  assert.equal(normalizeDirtyToMask(4, { inputKind: 'mask' }), 4);
});

test('M183-D: unstringifiable values keep contract-level error types in geometry and slot-events', () => {
  const bare = Object.create(null);
  assert.throws(
    () => convertRectSpace({ x: 0, y: 0, width: 1, height: 1 }, bare, 'screen-absolute', 0, 0),
    RangeError,
  );
  assert.throws(
    () => createSlotChangeEvent({ instanceId: bare, slotName: 'x', kind: 'text', newValue: 'a', timestamp: 0 }),
    (err) => err instanceof ContractError && err.code === CONTRACT_ERRORS.ERR_INVALID_INSTANCE_ID,
  );
  // normalizeContractError must always return a ContractError for any rejection
  // reason, including null-prototype objects, symbols and throwing getters.
  assert.ok(normalizeContractError(bare) instanceof ContractError);
  assert.ok(normalizeContractError(Symbol('x')) instanceof ContractError);
  const throwingMessage = {};
  Object.defineProperty(throwingMessage, 'message', { get() { throw new Error('getter-boom'); } });
  assert.ok(normalizeContractError(throwingMessage) instanceof ContractError);
  const throwingCode = {};
  Object.defineProperty(throwingCode, 'code', { get() { throw new Error('code-boom'); } });
  assert.ok(normalizeContractError(throwingCode) instanceof ContractError);
});

test('M183-E: rect alias getters and byte-range object getters are read exactly once', () => {
  let wReads = 0;
  const rectW = { x: 0, y: 0, get w() { wReads += 1; return 7; }, height: 1 };
  assert.deepEqual(normalizeRect(rectW), { x: 0, y: 0, width: 7, height: 1 });
  assert.equal(wReads, 1, 'width alias w must be read exactly once');

  let startReads = 0;
  const item = { get start() { startReads += 1; return startReads === 1 ? 0 : 999; }, end: 4 };
  assert.deepEqual(mergeByteRanges([item]), [{ start: 0, end: 4 }]);
  assert.equal(startReads, 1, 'byte-range start must be read exactly once');
});

test('M183-F: mask->level->mask round-trips pin the highest channel, scheduler masks round-trip by level', () => {
  // maskToLevel keeps the highest channel only: composite masks intentionally
  // collapse (3->1, 5->1, 7->1); single-channel masks round-trip exactly.
  const expectedMask = { 0: 0, 1: 1, 2: 2, 3: 1, 4: 4, 5: 1, 6: 2, 7: 1 };
  for (let m = 0; m <= 7; m += 1) {
    assert.equal(levelToMask(maskToLevel(m)), expectedMask[m], `mask ${m} collapses to highest channel`);
  }
  for (const level of [0, 1, 2, 3]) {
    assert.equal(maskToLevel(levelToMask(level)), level);
    assert.equal(schedulerMaskToLevel(levelToSchedulerMask(level)), level);
  }
  // Double-conversion through both normalizers composes without drift.
  for (const level of [0, 1, 2, 3]) {
    const asMask = normalizeDirtyToMask(level, { inputKind: 'level' });
    assert.equal(normalizeDirtyToLevel(asMask, { inputKind: 'mask' }), level);
  }
});

test('M183-G: ContractError details survive __proto__ keys without polluting Object.prototype', () => {
  const err = new ContractError('ERR_X', 'm', JSON.parse('{"__proto__":{"polluted183":1}}'));
  assert.equal(Object.prototype.polluted183, undefined);
  assert.ok(Object.prototype.hasOwnProperty.call(err.details, '__proto__'));
  assert.equal(err.details.__proto__.polluted183, 1);
});

test('M183-H: slot envelope canonicalizes -0 instanceId/timestamp to +0', () => {
  const event = createSlotChangeEvent({ instanceId: -0, slotName: 'x', kind: 'text', newValue: 'a', timestamp: -0 });
  assert.ok(Object.is(event.instanceId, 0) && !Object.is(event.instanceId, -0));
  assert.ok(Object.is(event.timestamp, 0) && !Object.is(event.timestamp, -0));
});

// Invariant hardening tests for src/render-plan/soa/draw-plan-from-soa.mjs (M1210).
// Pure Node only. These tests pin the public-contract validation that the
// draw-plan bridge previously delegated (or silently ignored): options shape,
// capacity aliases, byte offsets, overflowPolicy, spec.stride/opacity/subFlags,
// primitiveKind agreement with the field-patch path, id coercion, and the
// commitSceneBuilderFromSoa argument/state validators.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDrawPlanFromSoa,
  buildPackedUploadsFromSoa,
  commitSceneBuilderFromSoa,
  soaColumnSnapshot,
} from '../../src/render-plan/soa/draw-plan-from-soa.mjs';

function makeSoa(keys = ['a', 'b']) {
  return {
    boxCount: keys.length,
    nodeKeys: keys,
    nodeIds: keys.map((_, i) => i + 1),
    x: keys.map((_, i) => i * 20),
    y: keys.map(() => 0),
    w: keys.map(() => 10),
    h: keys.map(() => 10),
    contentX: keys.map((_, i) => i * 20),
    contentY: keys.map(() => 0),
    contentW: keys.map(() => 10),
    contentH: keys.map(() => 10),
    baselineY: keys.map(() => 5),
    lineCount: keys.map(() => 1),
  };
}

function rangeWith(label) {
  return (err) => err instanceof RangeError && err.message.includes(label);
}

function typeWith(label) {
  return (err) => err instanceof TypeError && err.message.includes(label);
}

test('invariant-1: buildDrawPlanFromSoa rejects non-object options (incl. arrays)', () => {
  const soa = makeSoa(['a']);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, []), TypeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, 'opts'), TypeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, 42), TypeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, () => {}), TypeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, Symbol('o')), TypeError);
  // undefined/null keep the documented default-options behavior.
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, undefined).stats.instanceCount, 1);
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, null).stats.instanceCount, 1);
  // Null-prototype options objects stay accepted.
  const nullProto = Object.create(null);
  nullProto.slotSpan = 256;
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, nullProto).slotSpan, 256);
});

test('invariant-1: capacitySlots and poolSlotCapacity must agree when both present', () => {
  const soa = makeSoa(['a']);
  assert.throws(
    () => buildDrawPlanFromSoa(soa, { a: {} }, { capacitySlots: 2, poolSlotCapacity: 3 }),
    rangeWith('disagree'),
  );
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, { capacitySlots: 2, poolSlotCapacity: 2 }).stats.instanceCount, 1);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, { capacitySlots: '2' }), rangeWith('capacitySlots'));
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, { poolSlotCapacity: 0 }), rangeWith('poolSlotCapacity'));
  // null aliases mean "absent" (existing resolveSoaMapping convention preserved).
  assert.equal(
    buildDrawPlanFromSoa(soa, { a: {} }, { capacitySlots: null, poolSlotCapacity: null }).stats.instanceCount,
    1,
  );
});

test('invariant-1: byte-offset options are validated at the bridge boundary', () => {
  const soa = makeSoa(['a']);
  // slotSpan: positive integer (downstream resolveSlotSpan also aligns it).
  for (const value of [-1, 0, 2.5, '256', NaN, 10n, {}, [], Infinity]) {
    assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, { slotSpan: value }), RangeError, `slotSpan ${String(value)}`);
  }
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, { slotSpan: 256 }).slotSpan, 256);
  // poolByteOffset / packedBaseByteOffset: 4-byte aligned non-negative integers.
  for (const key of ['poolByteOffset', 'packedBaseByteOffset', 'gpuByteOffset']) {
    for (const value of [-4, -1, 1, 2, 1.5, NaN, Infinity, '0', '256', 256n, {}, []]) {
      assert.throws(
        () => buildDrawPlanFromSoa(soa, { a: {} }, { [key]: value }),
        rangeWith(key),
        `${key}=${String(value)}`,
      );
    }
    // -0 normalizes to +0 and aligned positives pass.
    const ok = buildDrawPlanFromSoa(soa, { a: {} }, { [key]: -0 });
    assert.equal(ok.stats.instanceCount, 1);
    assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, { [key]: 512 }).stats.instanceCount, 1);
  }
  // gpuByteOffset lands verbatim (integer) on draw submissions, never string-concatenated.
  const gpu = buildDrawPlanFromSoa(soa, { a: {} }, { gpuByteOffset: 512 });
  assert.equal(gpu.drawSubmissions.draws[0].byteOffset, 512);
  assert.equal(typeof gpu.drawSubmissions.draws[0].byteOffset, 'number');
});

test('invariant-1: overflowPolicy accepts only count/grow (null = default count)', () => {
  const soa = makeSoa(['a']);
  for (const value of ['', 'GROW', 'bogus', 0, false, {}, [], 42]) {
    assert.throws(
      () => buildDrawPlanFromSoa(soa, { a: {} }, { overflowPolicy: value }),
      rangeWith('overflowPolicy'),
      `overflowPolicy=${String(value)}`,
    );
  }
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, { overflowPolicy: 'grow' }).stats.instanceCount, 1);
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, { overflowPolicy: 'count' }).stats.instanceCount, 1);
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }, { overflowPolicy: null }).stats.instanceCount, 1);
  assert.equal(buildDrawPlanFromSoa(soa, { a: {} }).stats.instanceCount, 1);
});

test('invariant-1: throwing options getters surface as module RangeError, not the raw error', () => {
  const soa = makeSoa(['a']);
  const throwingSlotSpan = {};
  Object.defineProperty(throwingSlotSpan, 'slotSpan', { get() { throw new Error('boom-slotSpan'); } });
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, throwingSlotSpan), RangeError);

  const throwingCapacity = {};
  Object.defineProperty(throwingCapacity, 'capacitySlots', { get() { throw new Error('boom-capacity'); } });
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, throwingCapacity), RangeError);

  const throwingOverflow = {};
  Object.defineProperty(throwingOverflow, 'overflowPolicy', { get() { throw new Error('boom-overflow'); } });
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, throwingOverflow), RangeError);

  const throwingGpu = {};
  Object.defineProperty(throwingGpu, 'gpuByteOffset', { get() { throw new Error('boom-gpu'); } });
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: {} }, throwingGpu), RangeError);
});

test('invariant-1: spec.stride must be a positive integer when present (pool path)', () => {
  const soa = makeSoa(['a']);
  for (const value of ['208', 0, -208, 1.5, NaN, Infinity, 208n, {}, []]) {
    assert.throws(
      () => buildDrawPlanFromSoa(soa, { a: { stride: value } }),
      rangeWith('spec.stride'),
      `spec.stride=${String(value)}`,
    );
  }
  // A valid explicit stride that fits the slot span is honored in the ib run.
  assert.equal(buildDrawPlanFromSoa(soa, { a: { stride: 208 } }).ib.runs[0].stride, 208);
  // null means "unset" and falls back to the family stride (resolveSpecEntryStride convention).
  assert.equal(buildDrawPlanFromSoa(soa, { a: { stride: null } }).ib.runs[0].stride, 208);
});

test('invariant-1: spec.opacity and spec.subFlags are validated on the draw item', () => {
  const soa = makeSoa(['a']);
  for (const value of [NaN, Infinity, -Infinity, '0.5', true, 1n, {}]) {
    assert.throws(
      () => buildDrawPlanFromSoa(soa, { a: { opacity: value } }),
      rangeWith('opacity'),
      `opacity=${String(value)}`,
    );
  }
  assert.equal(buildDrawPlanFromSoa(soa, { a: { opacity: 0.5 } }).drawItems[0].opacity, 0.5);
  assert.equal(buildDrawPlanFromSoa(soa, { a: { opacity: -0 } }).drawItems[0].opacity, 0);

  for (const value of ['3', NaN, -1, 1.5, 3n, {}, Infinity]) {
    assert.throws(
      () => buildDrawPlanFromSoa(soa, { a: { subFlags: value } }),
      rangeWith('subFlags'),
      `subFlags=${String(value)}`,
    );
  }
  assert.equal(buildDrawPlanFromSoa(soa, { a: { subFlags: 3 } }).drawItems[0].subFlags, 3);
});

test('invariant-1: primitiveKind agrees with resolvePrimMode (null falls through, junk fails)', () => {
  const soa = makeSoa(['a']);
  // null primitiveKind falls through to primKind/primMode resolution instead of
  // leaking `null` onto the draw item while the field patches resolve a mode.
  const viaPrimKind = buildDrawPlanFromSoa(soa, { a: { primitiveKind: null, primKind: 'ring' } });
  assert.equal(viaPrimKind.drawItems[0].primitiveKind, 'ring');
  const viaPrimMode = buildDrawPlanFromSoa(soa, { a: { primitiveKind: null, primMode: 2 } });
  assert.equal(viaPrimMode.drawItems[0].primitiveKind, 'gradient');
  // Unsupported primitiveKind spellings are rejected by the shared resolver.
  for (const value of ['bogus', 42, {}, ['rect'], true]) {
    assert.throws(
      () => buildDrawPlanFromSoa(soa, { a: { primitiveKind: value } }),
      RangeError,
      `primitiveKind=${String(value)}`,
    );
  }
  // Valid explicit primitiveKind still wins verbatim.
  assert.equal(buildDrawPlanFromSoa(soa, { a: { primitiveKind: 'ring' } }).drawItems[0].primitiveKind, 'ring');
});

test('invariant-1: extraItemFields cannot pollute prototypes', () => {
  const soa = makeSoa(['a']);
  const polluted = buildDrawPlanFromSoa(soa, {
    a: { extraItemFields: JSON.parse('{"__proto__":{"polluted1210":1},"customField":7}') },
  });
  assert.equal(Object.prototype.polluted1210, undefined);
  assert.equal(polluted.drawItems[0].polluted1210, undefined);
  assert.equal(polluted.drawItems[0].customField, 7, 'benign extra fields still flow through');

  const ctor = buildDrawPlanFromSoa(soa, {
    a: { extraItemFields: JSON.parse('{"constructor":{"prototype":{"polluted1210b":1}}}') },
  });
  assert.equal(Object.prototype.polluted1210b, undefined);
  assert.equal(ctor.drawItems[0].polluted1210b, undefined);
});

test('invariant-1: spec.id coercion fails closed for symbols, BigInt, and throwing toString', () => {
  const soa = makeSoa(['a']);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: { id: Symbol('s') } }), RangeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: { id: 10n } }), RangeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: { id: null } }), RangeError);
  assert.throws(
    () => buildDrawPlanFromSoa(soa, { a: { id: { toString() { throw new Error('boom-id'); } } } }),
    RangeError,
  );
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: { id: NaN } }), rangeWith('spec.id'));
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: { id: Infinity } }), rangeWith('spec.id'));
  // Documented spellings keep working: strings, finite numbers, safe objects.
  assert.equal(buildDrawPlanFromSoa(soa, { a: { id: 'hero' } }).drawItems[0].id, 'hero');
  assert.equal(buildDrawPlanFromSoa(soa, { a: { id: 7 } }).drawItems[0].id, 7);
  assert.equal(
    buildDrawPlanFromSoa(soa, { a: { id: { toString() { return 'obj-id'; } } } }).drawItems[0].id,
    'obj-id',
  );
  assert.equal(Object.is(buildDrawPlanFromSoa(soa, { a: { id: -0 } }).drawItems[0].id, -0), false, '-0 canonicalizes to 0');
});

test('invariant-1: buildPackedUploadsFromSoa validates result, options, and ib getter', () => {
  const soa = makeSoa(['a']);
  const built = buildDrawPlanFromSoa(soa, { a: {} });
  assert.throws(() => buildPackedUploadsFromSoa(null, new Map()), TypeError);
  assert.throws(() => buildPackedUploadsFromSoa({}, new Map()), TypeError);
  assert.throws(() => buildPackedUploadsFromSoa('result', new Map()), TypeError);
  assert.throws(() => buildPackedUploadsFromSoa(built, new Map(), []), TypeError);
  assert.throws(() => buildPackedUploadsFromSoa(built, new Map(), 'opts'), TypeError);
  assert.throws(() => buildPackedUploadsFromSoa(built, new Map(), 42), TypeError);
  // A throwing result.ib getter fails closed as the bridge TypeError.
  const evilResult = {};
  Object.defineProperty(evilResult, 'ib', { get() { throw new Error('boom-ib'); } });
  assert.throws(() => buildPackedUploadsFromSoa(evilResult, new Map()), typeWith('expected result'));
  // Valid paths: null/undefined options, empty dirty map, undefined dirty ranges.
  assert.deepEqual(buildPackedUploadsFromSoa(built, new Map(), null), []);
  assert.deepEqual(buildPackedUploadsFromSoa(built, undefined), []);
  assert.deepEqual(buildPackedUploadsFromSoa(built, new Map()), []);
});

test('invariant-1: soaColumnSnapshot validates options instead of crashing on null', () => {
  const soa = makeSoa(['a']);
  // null keeps the default-options behavior; junk shapes fail closed.
  assert.equal(soaColumnSnapshot(soa, null).length, 1);
  assert.throws(() => soaColumnSnapshot(soa, []), TypeError);
  assert.throws(() => soaColumnSnapshot(soa, 'opts'), TypeError);
  assert.throws(() => soaColumnSnapshot(soa, 42), TypeError);
  assert.equal(soaColumnSnapshot(soa, undefined).length, 1);
  assert.equal(soaColumnSnapshot(soa).length, 1);
});

test('invariant-1: commitSceneBuilderFromSoa rejects junk builder/options arguments', () => {
  const soa = makeSoa(['a']);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, 42), TypeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, 'builder'), TypeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, []), TypeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, 'opts'), TypeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, 42), TypeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, []), TypeError);
  // null keeps the documented "no builder / default options" behavior.
  assert.equal(commitSceneBuilderFromSoa(soa, { a: {} }, null).stats.instanceCount, 1);
  assert.equal(commitSceneBuilderFromSoa(soa, { a: {} }, {}, null).stats.instanceCount, 1);
  // A throwing commitFrame getter fails closed as TypeError.
  const hostileBuilder = {};
  Object.defineProperty(hostileBuilder, 'commitFrame', { get() { throw new Error('boom-commitFrame'); } });
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, hostileBuilder), TypeError);
});

test('invariant-1: commitSceneBuilderFromSoa validates capacity aliases, overflowPolicy, and merge gap', () => {
  const soa = makeSoa(['a']);
  assert.throws(
    () => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { capacitySlots: 2, poolSlotCapacity: 3 }),
    rangeWith('disagree'),
  );
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { capacitySlots: '2' }), rangeWith('capacitySlots'));
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { overflowPolicy: 'GROW' }), rangeWith('overflowPolicy'));
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { overflowPolicy: '' }), rangeWith('overflowPolicy'));
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { maxMergeGapBytes: -1 }), rangeWith('maxMergeGapBytes'));
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { maxMergeGapBytes: NaN }), rangeWith('maxMergeGapBytes'));
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { maxMergeGapBytes: '4' }), rangeWith('maxMergeGapBytes'));
  assert.equal(commitSceneBuilderFromSoa(soa, { a: {} }, {}, { maxMergeGapBytes: 4 }).stats.instanceCount, 1);
  assert.equal(commitSceneBuilderFromSoa(soa, { a: {} }, {}, { capacitySlots: 4, poolSlotCapacity: 4 }).stats.instanceCount, 1);
});

test('invariant-1: commitSceneBuilderFromSoa rejects malformed sceneState instead of crashing deep inside', () => {
  const soa = makeSoa(['a']);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { sceneState: {} }), TypeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { sceneState: 'state' }), TypeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: {} }, {}, { sceneState: 42 }), TypeError);
  // null keeps the documented "fresh state" behavior.
  assert.equal(commitSceneBuilderFromSoa(soa, { a: {} }, {}, { sceneState: null }).stats.instanceCount, 1);
  // A state produced by a previous commit (the documented reuse shape) keeps working.
  const first = commitSceneBuilderFromSoa(soa, { a: {} });
  assert.equal(first.stats.instanceCount, 1);
  const second = commitSceneBuilderFromSoa(makeSoa(['b']), { b: {} }, first.builder, {});
  assert.equal(second.stats.instanceCount, 1);
});

test('invariant-1: commitSceneBuilderFromSoa validates spec.stride before template registration', () => {
  const soa = makeSoa(['a']);
  for (const value of ['208', 0, -208, NaN, 208n, {}]) {
    assert.throws(
      () => commitSceneBuilderFromSoa(soa, { a: { stride: value } }),
      rangeWith('spec.stride'),
      `spec.stride=${String(value)}`,
    );
  }
  assert.equal(commitSceneBuilderFromSoa(soa, { a: { stride: 208 } }).stats.instanceCount, 1);
});

test('invariant-1: commit path surfaces throwing spec getters as module errors', () => {
  const soa = makeSoa(['a']);
  const withGetter = (key) => {
    const spec = {};
    Object.defineProperty(spec, key, { enumerable: true, get() { throw new Error(`boom-${key}`); } });
    return spec;
  };
  // Raw getter errors must not leak from the commit path; the bridge and the
  // shared resolvers convert them to RangeError/TypeError.
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: withGetter('opacity') }), RangeError);
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: withGetter('stride') }), rangeWith('spec.stride'));
  assert.throws(() => commitSceneBuilderFromSoa(soa, { a: withGetter('id') }), RangeError);
});

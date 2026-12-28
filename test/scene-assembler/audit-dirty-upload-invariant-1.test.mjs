// M1175 invariant hardening tests for dirty-upload public contract.
// Pure Node only (node:test + node:assert/strict). See mission scope:
// audit-dirty-upload-invariant-*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeByteRanges,
  normalizeDirtyRangesBySlot,
  buildUploadBatches,
  createUploadTracker,
  UploadTracker,
} from '../../src/scene-assembler/dirty-upload.mjs';

// --- helpers ---------------------------------------------------------------

function defineGetter(obj, key, fn) {
  Object.defineProperty(obj, key, { enumerable: true, configurable: true, get: fn });
  return obj;
}

function evilPrimitive() {
  const o = {};
  Object.defineProperty(o, Symbol.toPrimitive, {
    value() { throw new Error('evil Symbol.toPrimitive'); },
  });
  return o;
}

function evilToString() {
  return {
    toString() { throw new Error('evil toString'); },
  };
}

// --- safe-integer invariant: unsafe integers must be rejected, not silently
//     truncated/coalesced by float64 arithmetic (e.g. MAX_SAFE+1 === MAX_SAFE+2).

test('invariant: mergeByteRanges rejects unsafe integers instead of truncating them', () => {
  assert.throws(() => mergeByteRanges([[0, 2 ** 60]]), RangeError);
  assert.throws(() => mergeByteRanges([[2 ** 53, 2 ** 53 + 2]]), RangeError);
  assert.throws(
    () => mergeByteRanges([[Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 2]]),
    RangeError,
  );
  // The exact boundary remains valid.
  assert.deepEqual(
    mergeByteRanges([[0, 4], [Number.MAX_SAFE_INTEGER - 4, Number.MAX_SAFE_INTEGER]]),
    [[0, 4], [Number.MAX_SAFE_INTEGER - 4, Number.MAX_SAFE_INTEGER]],
  );
});

test('invariant: byteOffset/byteLength ranges reject unsafe sums', () => {
  assert.throws(
    () => mergeByteRanges([{ byteOffset: Number.MAX_SAFE_INTEGER, byteLength: 4 }]),
    RangeError,
  );
  assert.throws(
    () => mergeByteRanges([{ offset: Number.MAX_SAFE_INTEGER, length: 4 }]),
    RangeError,
  );
});

test('invariant: slot/stride/pool offsets reject unsafe integers', () => {
  const t = createUploadTracker();
  assert.throws(() => t.markInstanceFieldDirty(Number.MAX_SAFE_INTEGER + 2, 0, 4), RangeError);
  assert.throws(() => t.getDirtyRanges(2 ** 60), RangeError);
  assert.throws(() => createUploadTracker(2 ** 60), RangeError);
  assert.throws(
    () => buildUploadBatches(new Map([[2 ** 60, [[0, 4]]]])),
    RangeError,
  );
  assert.throws(
    () => buildUploadBatches(new Map([[0, [[0, 4]]]]), { poolBaseByteOffset: 2 ** 60 }),
    RangeError,
  );
});

// --- error-message invariant: building a RangeError must not itself throw
//     when the offending value has a throwing toString / Symbol.toPrimitive,
//     and the thrown error must keep the documented RangeError/TypeError type.

test('invariant: invalid-value errors keep RangeError type even for evil values', () => {
  assert.throws(() => mergeByteRanges([], evilPrimitive()), RangeError);
  assert.throws(() => createUploadTracker().getDirtyRanges(evilPrimitive()), RangeError);
  assert.throws(() => createUploadTracker().getDirtyRanges(evilToString()), RangeError);
  assert.throws(() => mergeByteRanges([[evilPrimitive(), 4]]), RangeError);
  assert.throws(() => mergeByteRanges([[evilToString(), 4]]), RangeError);
});

// --- -0 invariant: offsets/slots normalize -0 to +0 so Object.is checks and
//     downstream byte math never observe a negative zero.

test('invariant: -0 offsets and slots normalize to +0', () => {
  const merged = mergeByteRanges([[-0, 4]]);
  assert.equal(merged[0][0], 0);
  assert.equal(Object.is(merged[0][0], -0), false);

  const t = createUploadTracker();
  t.markInstanceFieldDirty(-0, -0, 4);
  const ranges = t.getDirtyRanges(-0);
  assert.equal(Object.is(ranges[0][0], -0), false);
  // -0 and +0 address the same slot.
  t.markInstanceFieldDirty(0, 4, 4);
  assert.deepEqual(t.getDirtyRanges(-0), [[0, 8]]);
  t.clearSlotDirty(-0);
  assert.equal(t.hasDirty, false);
});

// --- throwing-getter invariant: a throwing accessor on a range/options
//     object surfaces as a documented TypeError, never leaks the raw error.

test('invariant: throwing getters on range objects become TypeError', () => {
  const badStart = {};
  defineGetter(badStart, 'start', () => { throw new Error('boom'); });
  defineGetter(badStart, 'end', () => 8);
  assert.throws(() => mergeByteRanges([badStart]), TypeError);

  const badByteOffset = {};
  defineGetter(badByteOffset, 'byteOffset', () => { throw new Error('boom2'); });
  defineGetter(badByteOffset, 'byteLength', () => 4);
  assert.throws(() => mergeByteRanges([badByteOffset]), TypeError);
});

test('invariant: throwing getters on options objects become TypeError', () => {
  const badBuild = {};
  defineGetter(badBuild, 'maxMergeGapBytes', () => { throw new Error('boom'); });
  assert.throws(
    () => buildUploadBatches(new Map([[0, [[0, 4]]]]), badBuild),
    TypeError,
  );

  const badCtor = {};
  defineGetter(badCtor, 'poolBaseByteOffset', () => { throw new Error('boom'); });
  assert.throws(() => createUploadTracker(208, badCtor), TypeError);

  const t = createUploadTracker();
  t.markInstanceFieldDirty(0, 0, 4);
  const badPeek = {};
  defineGetter(badPeek, 'maxMergeGapBytes', () => { throw new Error('boom'); });
  assert.throws(() => t.peekUploads(badPeek), TypeError);
  assert.throws(() => t.consumeUploads(badPeek), TypeError);
  // Failed consume must not clear dirty state.
  assert.equal(t.hasDirty, true);
});

// --- snapshot invariant: each options property is read exactly once per
//     call, so a getter that flips values cannot smuggle a second read.

test('invariant: options getters are read exactly once per call', () => {
  let buildReads = 0;
  const buildOpts = {};
  defineGetter(buildOpts, 'maxMergeGapBytes', () => { buildReads += 1; return 0; });
  buildUploadBatches(new Map([[0, [[0, 4]]]]), buildOpts);
  assert.equal(buildReads, 1);

  let ctorReads = 0;
  const ctorOpts = {};
  defineGetter(ctorOpts, 'maxMergeGapBytes', () => { ctorReads += 1; return 10; });
  const t1 = createUploadTracker(208, ctorOpts);
  assert.equal(ctorReads, 1);
  assert.equal(t1.maxMergeGapBytes, 10);

  const t2 = createUploadTracker();
  t2.markInstanceFieldDirty(0, 0, 4);
  let consumeReads = 0;
  const consumeOpts = {};
  defineGetter(consumeOpts, 'maxMergeGapBytes', () => { consumeReads += 1; return 0; });
  t2.consumeUploads(consumeOpts);
  assert.equal(consumeReads, 1);
});

test('invariant: range getters are read once (TOCTOU flip cannot change result)', () => {
  let calls = 0;
  const o = {};
  defineGetter(o, 'start', () => {
    calls += 1;
    return calls === 1 ? 0 : 999;
  });
  defineGetter(o, 'end', () => 8);
  assert.deepEqual(mergeByteRanges([o]), [[0, 8]]);
  assert.equal(calls, 1);
});

test('invariant: normalize entry slot getters are read once', () => {
  let calls = 0;
  const entry = { ranges: [[0, 4]] };
  defineGetter(entry, 'slotId', () => {
    calls += 1;
    return calls === 1 ? 1 : 999;
  });
  const bySlot = normalizeDirtyRangesBySlot([entry]);
  assert.deepEqual([...bySlot.keys()], [1]);
  assert.equal(calls, 1);
});

// --- proto-pollution / key-format invariant: plain-object slot keys must be
//     canonical decimal non-negative integers; __proto__/constructor/hex/
//     exponent/space-padded/empty keys are rejected, never coerced.

test('invariant: plain-object slot keys must be canonical decimal integers', () => {
  const rejected = ['__proto__', 'constructor', '0x10', '1e3', ' 2', '', '00', '+2'];
  for (const key of rejected) {
    const input = {};
    Object.defineProperty(input, key, { value: [[0, 4]], enumerable: true });
    assert.throws(
      () => normalizeDirtyRangesBySlot(input),
      TypeError,
      `key ${JSON.stringify(key)} must be rejected`,
    );
  }
  // Canonical keys still work, including '0'.
  assert.deepEqual([...normalizeDirtyRangesBySlot({ 0: [[0, 4]], 2: [[4, 8]] }).keys()], [0, 2]);
  // No pollution leaked from the rejected keys.
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});

test('invariant: negative plain-object slot key is rejected', () => {
  // '-1' is not a canonical non-negative decimal key.
  assert.throws(() => normalizeDirtyRangesBySlot({ '-1': [[0, 4]] }), TypeError);
  // The Map form still surfaces the slot value error as RangeError.
  assert.throws(() => normalizeDirtyRangesBySlot(new Map([[-1, [[0, 4]]]])), RangeError);
});

// --- poolByteLength invariant: must be a validated non-negative safe
//     integer; strings/fractions/negatives/NaN never reach stats.

test('invariant: poolByteLength option is validated', () => {
  const dirty = new Map([[0, [[0, 4]]]]);
  assert.throws(() => buildUploadBatches(dirty, { poolByteLength: -1 }), RangeError);
  assert.throws(() => buildUploadBatches(dirty, { poolByteLength: NaN }), RangeError);
  assert.throws(() => buildUploadBatches(dirty, { poolByteLength: '100' }), RangeError);
  assert.throws(() => buildUploadBatches(dirty, { poolByteLength: 100.5 }), RangeError);
  assert.throws(() => buildUploadBatches(dirty, { poolByteLength: 2 ** 60 }), RangeError);
  // Valid values still work, including 0 and an explicit pool size.
  assert.equal(buildUploadBatches(dirty, { poolByteLength: 0 }).stats.poolByteLength, 0);
  const sized = buildUploadBatches(dirty, { poolByteLength: 1024 });
  assert.equal(sized.stats.poolByteLength, 1024);
  assert.equal(sized.stats.fullPoolBytes, 1024);
});

// --- options-shape invariant: tracker methods reject null/string/array
//     options with TypeError instead of silently ignoring them; the
//     number shorthand (maxMergeGapBytes) / undefined keep working.

test('invariant: tracker options must be an object or number shorthand', () => {
  const t = createUploadTracker();
  t.markInstanceFieldDirty(0, 0, 4);
  assert.throws(() => t.peekUploads(null), TypeError);
  assert.throws(() => t.consumeUploads('x'), TypeError);
  assert.throws(() => t.consumeUploads([]), TypeError);
  assert.throws(() => t.peekUploads([]), TypeError);
  // Rejected calls leave dirty state intact.
  assert.equal(t.hasDirty, true);
  // undefined and number shorthand remain valid.
  assert.equal(t.peekUploads().length, 1);
  assert.equal(t.peekUploads(0).length, 1);
  assert.equal(t.consumeUploads().length, 1);
});

test('invariant: standalone builders reject null/array options', () => {
  const dirty = new Map([[0, [[0, 4]]]]);
  assert.throws(() => buildUploadBatches(dirty, null), TypeError);
  // Array options were silently treated as {} before hardening.
  let arrayThrew = false;
  try {
    buildUploadBatches(dirty, [64]);
  } catch (err) {
    arrayThrew = err instanceof TypeError;
  }
  assert.equal(arrayThrew, true, 'array options must throw TypeError');
});

// --- constructor invariant: array/null stride-argument forms are rejected
//     deterministically instead of being treated as an options bag.

test('invariant: UploadTracker rejects array options-bag and null options', () => {
  assert.throws(() => new UploadTracker([208], {}), RangeError);
  assert.throws(() => createUploadTracker(208, null), TypeError);
  assert.throws(() => createUploadTracker(null), RangeError);
  // Plain options-bag form keeps working.
  const t = new UploadTracker({ strideBytes: 208, maxMergeGapBytes: 0 });
  assert.equal(t.strideBytes, 208);
});

// --- string-iterable invariant: strings are not range iterables.

test('invariant: mergeByteRanges rejects string ranges with TypeError', () => {
  assert.throws(() => mergeByteRanges('ab'), TypeError);
  assert.throws(() => mergeByteRanges(['ab']), RangeError);
});

// --- markOriginDirty invariant: single + batch reads of the options object
//     are snapshotted once, bad option shapes throw TypeError, and a batch
//     that would exceed stride marks nothing (atomicity, incl. stride overflow).

test('invariant: markOriginDirty snapshots its options object once', () => {
  const t = createUploadTracker();
  let reads = 0;
  const opts = {};
  defineGetter(opts, 'byteOffset', () => { reads += 1; return 32; });
  defineGetter(opts, 'byteLength', () => { reads += 1; return 8; });
  t.markOriginDirty([0, 1], opts);
  assert.equal(reads, 2, 'batch form must read each origin property once, not per slot');
  assert.deepEqual(t.getDirtyRanges(0), [[32, 40]]);
  assert.deepEqual(t.getDirtyRanges(1), [[32, 40]]);
});

test('invariant: markOriginDirty rejects non-object option shapes', () => {
  const t = createUploadTracker();
  assert.throws(() => t.markOriginDirty(0, 'x'), TypeError);
  assert.throws(() => t.markOriginDirty(0, true), TypeError);
  assert.equal(t.hasDirty, false);
  // null/undefined keep the documented defaults.
  t.markOriginDirty(0, undefined);
  assert.deepEqual(t.getDirtyRanges(0), [[32, 40]]);
});

test('invariant: markOriginDirty batch exceeding stride is atomic', () => {
  const t = createUploadTracker();
  assert.throws(() => t.markOriginDirty([0, 1], 200, 20), RangeError);
  assert.deepEqual([...t.getDirtyRangesBySlot().keys()], []);
  assert.equal(t.hasDirty, false);
});

// --- valid-behavior regression: documented forms keep working unchanged.

test('regression: documented valid forms still work after hardening', () => {
  assert.deepEqual(mergeByteRanges([[0, 4], [4, 8], [32, 40]]), [[0, 8], [32, 40]]);
  assert.deepEqual(mergeByteRanges([[0, 16], [48, 64]], 64), [[0, 64]]);
  assert.deepEqual(mergeByteRanges([{ byteOffset: 4, byteLength: 4 }]), [[4, 8]]);
  assert.deepEqual(mergeByteRanges([{ start: 0, end: 4 }]), [[0, 4]]);
  assert.deepEqual(mergeByteRanges(null), []);
  assert.deepEqual(mergeByteRanges(undefined), []);

  // Single [start, end] tuple as one slot's ranges.
  assert.deepEqual(
    [...normalizeDirtyRangesBySlot(new Map([[0, [4, 8]]])).entries()],
    [[0, [[4, 8]]]],
  );
  // Array-of-tuples and single-descriptor forms.
  assert.deepEqual([...normalizeDirtyRangesBySlot([[2, 4, 8]]).entries()], [[2, [[4, 8]]]]);
  assert.deepEqual([...normalizeDirtyRangesBySlot({ 2: [[0, 16]] }).entries()], [[2, [[0, 16]]]]);
  assert.deepEqual(buildUploadBatches(new Map([[0, [[0, 4]]]]), 0).length, 1);

  const t = createUploadTracker(208);
  t.markInstanceFieldDirty(3, 0, 4);
  t.markInstanceFieldDirty(3, 4, 4);
  assert.deepEqual(t.consumeUploads()[0], {
    slotStart: 3, slotCount: 1, byteOffset: 0, byteLength: 8,
  });
  // Frozen inputs still accepted (no mutation of caller data).
  assert.deepEqual(
    mergeByteRanges(Object.freeze([Object.freeze([0, 4]), Object.freeze([4, 8])])),
    [[0, 8]],
  );
});

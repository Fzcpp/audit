import test from 'node:test';
import assert from 'node:assert/strict';

import { applySlotOps } from '../../src/ir/slots.mjs';
import {
  buildIdempotentStatePatches,
  applyStatePatch16B,
  applyStatePatch16BByPool,
  applyStatePatch16BToBlock,
  beginBatch,
  endBatch,
  createHotPathWorkspace,
  createWorkspaceWithScratch,
  createM14StatePatchRunner,
  validateStatePatch16B,
  decodePatchEntriesAt,
  decodeBlockToFieldValues,
  normalizeValueTypeCode,
  writeEntriesIntoBlock,
  validatePatchEntries,
  normalizeInstanceBlock,
  blocksByteIdentical,
} from '../../tools/state-baker/state-patch-core.mjs';
import {
  normalizeTypedValue,
  dirtyMaskFromSpec,
  canonicalizeFieldDict,
} from '../../tools/state-baker/field-plan.mjs';

// M155 adversarial audit regressions (first-red then green).
// Each test names the confirmed defect it pins down.

function mkPair(entries) {
  const entryU32 = new Uint32Array(entries.length * 4);
  const entryF32 = new Float32Array(entryU32.buffer);
  entries.forEach(([off, vt, val], i) => {
    const w = i * 4;
    entryU32[w] = off;
    entryU32[w + 1] = vt;
    if (vt === 1) entryF32[w + 2] = val;
    else entryU32[w + 2] = val >>> 0;
    entryU32[w + 3] = 0;
  });
  const dirU32 = new Uint32Array([0, entries.length, 4, 0]);
  return { entryU32, entryF32, dirU32 };
}

function freshTarget() {
  return {
    f32: new Float32Array(8).fill(9),
    u32: new Uint32Array(8).fill(7),
    u16: new Uint16Array(8).fill(3),
    u8: new Uint8Array(8).fill(1),
  };
}

function snapOf(t) {
  return {
    f32: t.f32.slice(), u32: t.u32.slice(), u16: t.u16.slice(), u8: t.u8.slice(),
  };
}

test('M155 D1: normalizeValueTypeCode rejects non-integer / out-of-1..6 numeric codes honestly', () => {
  for (const bad of [7, 0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => normalizeValueTypeCode(bad), /valueType/, `numeric code ${String(bad)} must throw`);
  }
  assert.equal(normalizeValueTypeCode(1), 1);
  assert.equal(normalizeValueTypeCode(6), 6);
  assert.equal(normalizeValueTypeCode('F32'), 1);
  assert.equal(normalizeValueTypeCode('i16'), 6);
});

test('M155 D1: custom descriptors with illegal valueType / pool / alignment are rejected at build time (no downstream TypeError)', () => {
  const base = { opacity: 1, cust: 5 };
  const states = [{ stateId: 1, fields: { cust: 9 } }];
  const badPlans = [
    ['valueType 7', { key: 'cust', byteOffset: 64, valueType: 7 }, /valueType/],
    ['valueType 0', { key: 'cust', byteOffset: 64, valueType: 0 }, /valueType/],
    ['valueType 1.5', { key: 'cust', byteOffset: 64, valueType: 1.5 }, /valueType/],
    ['pool mismatch', { key: 'cust', byteOffset: 64, valueType: 2, pool: 'f32' }, /pool/],
    ['unknown pool', { key: 'cust', byteOffset: 64, valueType: 1, pool: 'f99' }, /pool/],
    ['unaligned offset 66 vt1', { key: 'cust', byteOffset: 66, valueType: 1 }, /aligned/],
    ['encode returns unknown pool', { key: 'cust', byteOffset: 64, valueType: 1, encode: (v) => [{ pool: 'f99', byteOffset: 64, valueType: 1, value: v }] }, /pool/],
    ['encode returns pool/vt mismatch', { key: 'cust', byteOffset: 64, valueType: 1, encode: () => [{ pool: 'f32', byteOffset: 64, valueType: 2, value: 9 }] }, /pool/],
    ['encode returns unaligned offset', { key: 'cust', byteOffset: 64, valueType: 1, encode: (v) => [{ pool: 'f32', byteOffset: 65, valueType: 1, value: v }] }, /aligned/],
  ];
  for (const [name, desc, pattern] of badPlans) {
    assert.throws(
      () => buildIdempotentStatePatches(base, states, { fieldDescriptors: [desc] }),
      pattern,
      `${name} must be rejected with a plan error`,
    );
    // And it must not be the old opaque crash.
    assert.throws(
      () => buildIdempotentStatePatches(base, states, { fieldDescriptors: [desc] }),
      (err) => !(err instanceof TypeError && /Cannot read properties/.test(err.message)),
      `${name} must not surface as an opaque TypeError`,
    );
  }
});

test('M155 D1: two mutable fields writing the same pool:offset are rejected (silent last-wins collision)', () => {
  assert.throws(
    () => buildIdempotentStatePatches(
      { opacity: 1, c1: 1, c2: 2 },
      [{ stateId: 1, fields: { c1: 10, c2: 20 } }],
      { fieldDescriptors: [{ key: 'c1', byteOffset: 64, valueType: 1 }, { key: 'c2', byteOffset: 64, valueType: 1 }] },
    ),
    /collid|same.*offset|duplicate/i,
  );
});

test('M155 D1: normalizeTypedValue keeps signed i16 values signed (no double masking range)', () => {
  assert.equal(normalizeTypedValue(6, -1), -1);
  assert.equal(normalizeTypedValue(6, -32000), -32000);
  assert.equal(normalizeTypedValue(6, 32000), 32000);
  // Baked vt6 negative now encodes and round-trips through the writer.
  const baked = buildIdempotentStatePatches(
    { opacity: '1', gauge: -5 },
    [{ stateId: 1, fields: { gauge: -32000 } }],
    { fieldDescriptors: [{ key: 'gauge', byteOffset: 64, valueType: 6 }] },
  );
  const entry = baked.patches[0].entries.find((e) => e.fieldKey === 'gauge');
  assert.ok(entry, 'vt6 entry present');
  assert.equal(entry.value, -32000);
  const block = writeEntriesIntoBlock(normalizeInstanceBlock(baked.defaultInstanceBlock), baked.patches[0].entries);
  assert.equal(new Int16Array(block.u16.buffer)[64 / 2], -32000);
});

test('M155 D2: poolFilter accepts only undefined/null/0/1..4/known pool names; everything else throws honestly', () => {
  const { entryU32, entryF32, dirU32 } = mkPair([[0, 1, 1.5], [0, 2, 7]]);
  const badFilters = ['f99', 'F32', 'u32 ', 99, -1, 1.5, NaN, true, [], { poolFilter: 'f99' }, { poolFilter: {} }];
  for (const pf of badFilters) {
    const tgt = freshTarget();
    const before = snapOf(tgt);
    assert.throws(
      () => applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, null, null, pf),
      /poolFilter/,
      `poolFilter ${JSON.stringify(pf)} must throw`,
    );
    assert.ok(blocksByteIdentical(tgt, before), `poolFilter ${JSON.stringify(pf)} must not write anything`);
    assert.throws(
      () => validateStatePatch16B(freshTarget(), entryU32, dirU32, 0, pf && typeof pf === 'object' && !Array.isArray(pf) ? pf.poolFilter : pf),
      /poolFilter/,
      `validate poolFilter ${JSON.stringify(pf)} must throw`,
    );
  }
  // Valid spellings still work and filter as documented.
  for (const [pf, expectF32, expectU32] of [
    [undefined, 1.5, 7], [null, 1.5, 7], [0, 1.5, 7],
    ['f32', 1.5, 7], [1, 1.5, 7],
    ['u32', 9, 7], [2, 9, 7],
    ['u16', 9, 7], [3, 9, 7],
    ['u8', 9, 7], [4, 9, 7],
    [{}, 1.5, 7],
    [{ poolFilter: 'f32' }, 1.5, 7],
    [{ poolFilter: undefined }, 1.5, 7],
  ]) {
    const tgt = freshTarget();
    applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, null, null, pf);
    assert.equal(tgt.f32[0], expectF32, `pf=${JSON.stringify(pf)} f32`);
    assert.equal(tgt.u32[0], expectU32, `pf=${JSON.stringify(pf)} u32`);
  }
});

test('M155 D3: rejected 16B applies preserve a non-empty caller dirtyRanges (except applyStatePatch16BToBlock workspace reset)', () => {
  const bad = mkPair([[0, 1, 1.0], [4000, 1, 2.0]]);

  // Default mode: caller dirty must survive a rejected apply untouched.
  {
    const tgt = freshTarget();
    const before = snapOf(tgt);
    const dirty = [[7, 8]];
    assert.throws(() => applyStatePatch16B(tgt, bad.entryU32, bad.entryF32, bad.dirU32, 0, dirty, createHotPathWorkspace(4)), /out of bounds/);
    assert.deepEqual(dirty, [[7, 8]], 'default-mode reject must not clear caller dirtyRanges');
    assert.ok(blocksByteIdentical(tgt, before));
    // A subsequent good apply still flushes cleanly.
    const good = mkPair([[0, 1, 3.0]]);
    applyStatePatch16B(tgt, good.entryU32, good.entryF32, good.dirU32, 0, dirty, createHotPathWorkspace(4));
    assert.equal(tgt.f32[0], 3.0);
    assert.deepEqual(dirty.map((d) => [d[0], d[1]]), [[0, 4]]);
  }

  // Accumulate mode: same preservation.
  {
    const tgt = freshTarget();
    const dirty = [[7, 8]];
    assert.throws(() => applyStatePatch16B(tgt, bad.entryU32, bad.entryF32, bad.dirU32, 0, dirty, null, { accumulateDirty: true }), /out of bounds/);
    assert.deepEqual(dirty, [[7, 8]]);
    assert.equal(tgt.f32[0], 9);
  }

  // ByPool: same preservation.
  {
    const tgt = freshTarget();
    const dirty = [[7, 8]];
    assert.throws(() => applyStatePatch16BByPool(tgt, bad.entryU32, bad.entryF32, bad.dirU32, 0, dirty, createWorkspaceWithScratch(4)), /out of bounds/);
    assert.deepEqual(dirty, [[7, 8]]);
    assert.equal(tgt.f32[0], 9);
  }

  // beginBatch nesting: a rejected apply inside a batch must not flush the batch
  // nor disturb offsets already committed in this batch.
  {
    const good = mkPair([[0, 1, 1.0]]);
    const tgt = freshTarget();
    const ws = createHotPathWorkspace(4);
    const dirty = [];
    beginBatch(ws, dirty);
    applyStatePatch16B(tgt, good.entryU32, good.entryF32, good.dirU32, 0, dirty, ws);
    assert.throws(() => applyStatePatch16B(tgt, bad.entryU32, bad.entryF32, bad.dirU32, 0, dirty, ws), /out of bounds/);
    assert.equal(ws.batchDepth, 1, 'batch depth must survive a rejected nested apply');
    assert.equal(ws.inBatch, true);
    assert.deepEqual(dirty.map((d) => [d[0], d[1]]), [[0, 4]], 'committed batch ranges must survive');
    endBatch(ws);
    assert.equal(ws.batchDepth, 0);
    assert.equal(ws.inBatch, false);
  }

  // Unbalanced endBatch must throw instead of silently clamping at 0.
  {
    const ws = createHotPathWorkspace(2);
    assert.throws(() => endBatch(ws), /endBatch/);
  }
});

test('M155 D4: kebab/camel aliases of the same field in one dict resolve deterministically regardless of key order', () => {
  const orders = [
    { 'border-top-color': 'rgb(1,1,1)', borderTopColor: 'rgb(2,2,2)' },
    { borderTopColor: 'rgb(2,2,2)', 'border-top-color': 'rgb(1,1,1)' },
  ];
  const results = orders.map((d) => canonicalizeFieldDict(d).borderTopColor);
  assert.equal(results[0], results[1], `alias resolution must not depend on key order (got ${results.join(' vs ')})`);
  // Documented precedence: canonical camelCase key wins over kebab alias.
  assert.equal(results[0], 'rgb(2,2,2)');

  const padOrders = [
    { 'padding-top': '1px', paddingTop: '2px' },
    { paddingTop: '2px', 'padding-top': '1px' },
  ];
  const pads = padOrders.map((d) => canonicalizeFieldDict(d).paddingTop);
  assert.equal(pads[0], pads[1]);
  assert.equal(pads[0], '2px');

  // At build level: defaults identical for both key orders.
  const bakedOrders = orders.map((d) => buildIdempotentStatePatches(
    { ...d, opacity: '1' },
    [{ stateId: 1, fields: { opacity: '0.5' } }],
  ));
  const defaults = bakedOrders.map((b) => decodeBlockToFieldValues(b.defaultInstanceBlock).borderTopColor);
  assert.deepEqual(defaults[0], defaults[1]);
});

test('M155 D5: M14 runner pre-validation covers alignment, finiteness and integer ranges (no partial writes)', () => {
  function runnerWith(entries) {
    const ops = new Uint8Array(entries.length * 16);
    const u32 = new Uint32Array(ops.buffer);
    const f32 = new Float32Array(ops.buffer);
    entries.forEach(([off, vt, val], i) => {
      u32[i * 4] = off >>> 0;
      u32[i * 4 + 1] = vt;
      if (vt === 1) f32[i * 4 + 2] = val;
      else u32[i * 4 + 2] = val >>> 0;
    });
    const dir = new Uint32Array([0, entries.length, 4, 0]);
    return createM14StatePatchRunner(applySlotOps, ops, dir);
  }
  const cases = [
    ['valid-then-unaligned', [[0, 1, 5.5], [2, 1, 6.6]], /aligned/],
    ['valid-then-NaN', [[0, 1, 5.5], [4, 1, NaN]], /finite|NaN|number/],
    ['valid-then-Infinity', [[0, 1, 5.5], [4, 1, Infinity]], /finite|NaN|number/],
  ];
  // Integer-range preflight is exercised through caller-supplied ops (the 16B
  // pool itself can only carry in-range u16/u8 bit patterns).
  {
    const runner = runnerWith([[0, 1, 5.5]]);
    const tgt = freshTarget();
    const before = snapOf(tgt);
    assert.throws(
      () => runner.apply(tgt, 0, [], { ops: [{ op: 4, patches: [[0, 1, 5.5], [0, 4, 70000]] }] }),
      /out of range/,
    );
    assert.ok(blocksByteIdentical(tgt, before), 'caller-ops out-of-range must not partially write');
  }
  for (const [name, entries, pattern] of cases) {
    const runner = runnerWith(entries);
    const tgt = freshTarget();
    const before = snapOf(tgt);
    const dirty = [[7, 8]];
    assert.throws(() => runner.apply(tgt, 0, dirty), pattern, `${name} must throw`);
    assert.ok(blocksByteIdentical(tgt, before), `${name}: target must be byte-identical after reject`);
    assert.deepEqual(dirty, [[7, 8]], `${name}: dirty must be preserved after reject`);
  }
  // Valid patch still applies and appends dirty as before.
  const okRunner = runnerWith([[0, 1, 5.5], [4, 1, 6.6]]);
  const tgt = freshTarget();
  const dirty = [];
  okRunner.apply(tgt, 0, dirty);
  assert.equal(tgt.f32[0], Math.fround(5.5));
  assert.equal(tgt.f32[1], Math.fround(6.6));
  assert.equal(dirty.length, 2);
});

test('M155 D6: transform-origin variation alone (or with transform) re-bakes correctly about each state origin', () => {
  // Origin-only variation with non-identity transform: Cx/Cy must move.
  {
    const base = { transform: 'matrix(2, 0, 0, 2, 10, 20)', 'transform-origin': '0px 0px' };
    const st = { transform: 'matrix(2, 0, 0, 2, 10, 20)', 'transform-origin': '5px 7px' };
    const baked = buildIdempotentStatePatches(base, [{ stateKey: 's1', stateId: 1, fields: st }]);
    assert.ok(baked.mutableFieldNames.includes('transform'), 'transform must be mutable when only origin varies');
    // about (5,7): cx = 10 + 5 - 2*5 = 5 ; cy = 20 + 7 - 2*7 = 13
    assert.equal(baked.patches[0].entries.find((e) => e.fieldKey === 'transform:cx').value, 5);
    assert.equal(baked.patches[0].entries.find((e) => e.fieldKey === 'transform:cy').value, 13);
    const block = writeEntriesIntoBlock(normalizeInstanceBlock(baked.defaultInstanceBlock), baked.patches[0].entries);
    assert.deepEqual(decodeBlockToFieldValues(block).transform.slice(4), [5, 13]);
  }
  // Transform + origin both vary: entries must use the STATE origin, not the base origin.
  {
    const base = { transform: 'matrix(2, 0, 0, 2, 10, 20)', 'transform-origin': '0px 0px' };
    const st = { transform: 'matrix(3, 0, 0, 3, 10, 20)', 'transform-origin': '5px 7px' };
    const baked = buildIdempotentStatePatches(base, [{ stateKey: 's1', stateId: 1, fields: st }]);
    // about state origin (5,7): cx = 10 + 5 - 3*5 = 0 ; cy = 20 + 7 - 3*7 = 6
    assert.equal(baked.patches[0].entries.find((e) => e.fieldKey === 'transform:cx').value, 0);
    assert.equal(baked.patches[0].entries.find((e) => e.fieldKey === 'transform:cy').value, 6);
  }
  // Explicit mutableFieldNames excluding transform: origin variation must NOT reintroduce it.
  {
    const base = { transform: 'matrix(2, 0, 0, 2, 10, 20)', 'transform-origin': '0px 0px', opacity: '1' };
    const st = { transform: 'matrix(2, 0, 0, 2, 10, 20)', 'transform-origin': '5px 7px', opacity: '0.5' };
    const baked = buildIdempotentStatePatches(base, [{ stateId: 1, fields: st }], { mutableFieldNames: ['opacity'] });
    assert.deepEqual(baked.mutableFieldNames, ['opacity']);
  }
});

test('M155 D7: dirtyMaskFromSpec rejects unknown tokens and numbers with bits outside L|G|F', () => {
  assert.equal(dirtyMaskFromSpec('LAYOUT|FIELD'), 5);
  assert.equal(dirtyMaskFromSpec('L|G|F'), 7);
  assert.equal(dirtyMaskFromSpec(5), 5);
  assert.equal(dirtyMaskFromSpec(undefined), 0);
  assert.equal(dirtyMaskFromSpec(null), 0);
  for (const bad of ['BOGUS', 'LAYOT', 'L|BOGUS', 8, 99, -1, 1.5, {}]) {
    assert.throws(() => dirtyMaskFromSpec(bad), /dirty|LAYOUT|GEOM|FIELD/i, `spec ${JSON.stringify(bad)} must throw`);
  }
  // Through the builder: bogus overrides throw instead of silently masking to 0/3.
  assert.throws(
    () => buildIdempotentStatePatches(
      { color: 'rgb(1,2,3)' },
      [{ stateId: 1, fields: { color: 'rgb(9,9,9)' } }],
      { dirtyClassByField: { color: 'BOGUS' } },
    ),
    /dirty/i,
  );
  assert.throws(
    () => buildIdempotentStatePatches(
      { color: 'rgb(1,2,3)' },
      [{ stateId: 1, fields: { color: 'rgb(9,9,9)' } }],
      { dirtyClassByField: { color: 99 } },
    ),
    /dirty/i,
  );
});

test('M155 D8: child color slots must not collide with translateScalar slots (2+ child targets + transformX)', () => {
  const base = { opacity: '1', transformX: 3, __children: { '.a': { color: 'rgb(1,2,3)' }, '.b': { color: 'rgb(4,5,6)' } } };
  const st = { opacity: '0.5', transformX: 9, __children: { '.a': { color: 'rgb(10,20,30)' }, '.b': { color: 'rgb(40,50,60)' } } };
  const baked = buildIdempotentStatePatches(base, [{ stateId: 1, fields: st }], {
    childColorTargets: [{ selector: '.a' }, { selector: '.b' }],
  });
  const seen = new Map();
  for (const e of baked.patches[0].entries) {
    const k = `${e.pool}:${e.byteOffset}`;
    assert.ok(!seen.has(k), `offset ${k} written by both ${seen.get(k)} and ${e.fieldKey}`);
    seen.set(k, e.fieldKey);
  }
  // And the written block decodes both transformX and child colors correctly.
  const block = writeEntriesIntoBlock(normalizeInstanceBlock(baked.defaultInstanceBlock), baked.patches[0].entries);
  assert.equal(decodeBlockToFieldValues(block).transformX, 9);
});

test('M155 D9: applyStatePatch16B rejects a short/garbled entryF32 instead of writing NaN/garbage', () => {
  const { entryU32, entryF32, dirU32 } = mkPair([[36, 1, 2.5]]);
  const tgt = { f32: new Float32Array(16).fill(9) };
  assert.throws(
    () => applyStatePatch16B(tgt, entryU32, new Float32Array(0), dirU32, 0, null, null),
    /entryF32/,
  );
  assert.ok(tgt.f32.every((v) => v === 9), 'no NaN/garbage written');
  // null entryF32 still derives the float view from entryU32 (documented behavior).
  const tgt2 = { f32: new Float32Array(16).fill(9) };
  applyStatePatch16B(tgt2, entryU32, null, dirU32, 0, null, null);
  assert.equal(tgt2.f32[9], 2.5);
  void entryF32;
});

test('M155 D10: decodePatchEntriesAt validates its arguments honestly', () => {
  const bytes = new Uint8Array(32);
  assert.throws(() => decodePatchEntriesAt(bytes, 0, -1), /entryCount/);
  assert.throws(() => decodePatchEntriesAt(bytes, 0, 1.5), /entryCount/);
  assert.throws(() => decodePatchEntriesAt(bytes, -16, 1), /startByteOffset|byte offset|out of bounds/i);
  assert.throws(() => decodePatchEntriesAt(bytes, 16, 2), /out of bounds|exceed/i);
});

test('M155 D11: validatePatchEntries tolerates sparse blocks (missing pools read as 0 bytes, no opaque TypeError)', () => {
  assert.throws(
    () => validatePatchEntries([{ pool: 'u8', byteOffset: 0, valueType: 5, value: 1 }], { f32: new Float32Array(4), u32: new Uint32Array(4), u16: new Uint16Array(4) }),
    (err) => err instanceof RangeError && /out of bounds/.test(err.message),
  );
});

test('M155 D12: applyStatePatch16BToBlock resets a reused workspace dirtyRanges even when the patch is rejected', () => {
  const bad = mkPair([[0, 1, 1.0], [100000, 1, 2.0]]);
  const ws = createHotPathWorkspace(4);
  ws.dirtyRanges.push([7, 8]);
  assert.throws(
    () => applyStatePatch16BToBlock(freshTarget(), bad.entryU32, bad.entryF32, bad.dirU32, 0, ws),
    /out of bounds/,
  );
  assert.deepEqual(ws.dirtyRanges, [], 'workspace dirtyRanges must be reset for the next call');
  assert.equal(ws.inBatch, false);
});

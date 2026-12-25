import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildIdempotentStatePatches,
  applyStatePatch16B,
  applyStatePatch16BByPool,
  applyStatePatch16BToBlock,
  beginBatch,
  endBatch,
  createHotPathWorkspace,
  createWorkspaceWithScratch,
  validateStatePatch16B,
  toCompilerStateSpecList,
  writeEntriesIntoBlock,
  normalizeInstanceBlock,
  blocksByteIdentical,
} from '../../tools/state-baker/state-patch-core.mjs';
import {
  canonicalizeFieldDict,
  expandMutableFieldNames,
  dirtyMaskFromSpec,
} from '../../tools/state-baker/field-plan.mjs';
import { parseArgs, bakeOneFixture } from '../../tools/state-baker/run-bake.mjs';

// M197 second adversarial recheck: idempotent replay boundaries.
// Each test pins one confirmed defect found by probing (first-red then green).

function mkPair(entries) {
  const entryU32 = new Uint32Array(entries.length * 4);
  const entryF32 = new Float32Array(entryU32.buffer);
  entries.forEach(([off, vt, val], i) => {
    const w = i * 4;
    entryU32[w] = off;
    entryU32[w + 1] = vt;
    if (vt === 1) entryF32[w + 2] = val;
    else entryU32[w + 2] = val >>> 0;
  });
  return { entryU32, entryF32, dirU32: new Uint32Array([0, entries.length, 4, 0]) };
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
  return { f32: t.f32.slice(), u32: t.u32.slice(), u16: t.u16.slice(), u8: t.u8.slice() };
}

test('M197-1: shorthand aliases in one dict resolve deterministically regardless of key order; longhand still beats shorthand', () => {
  const orders = [
    { 'border-width': '1px', borderWidth: '9px' },
    { borderWidth: '9px', 'border-width': '1px' },
  ];
  const results = orders.map((d) => canonicalizeFieldDict(d).borderTopWidth);
  assert.equal(results[0], results[1], 'shorthand alias choice must not depend on key order');
  assert.equal(results[0], '1px', 'kebab shorthand wins by fixed rank');

  const padOrders = [
    { padding: '1px', paddingTop: '9px' },
    { paddingTop: '9px', padding: '1px' },
  ];
  const pads = padOrders.map((d) => canonicalizeFieldDict(d).paddingTop);
  assert.equal(pads[0], pads[1], 'longhand must beat shorthand in both orders');
  assert.equal(pads[0], '9px');

  // At build level both key orders bake byte-identical default blocks.
  const baked = orders.map((d) => buildIdempotentStatePatches(
    { ...d, opacity: '1' },
    [{ stateId: 1, fields: { opacity: '0.5' } }],
  ));
  assert.ok(blocksByteIdentical(baked[0].defaultInstanceBlock, baked[1].defaultInstanceBlock));
});

test('M197-2: field-name list options must be arrays; a bare string throws instead of silently producing empty patches', () => {
  const base = { opacity: '1', color: 'rgb(1,2,3)' };
  const states = [{ stateId: 1, fields: { opacity: '0.5' } }];
  assert.throws(
    () => buildIdempotentStatePatches(base, states, { mutableFieldNames: 'opacity' }),
    /mutableFieldNames.*array|must be an array/,
  );
  assert.throws(
    () => buildIdempotentStatePatches(base, states, { skippedProperties: 'opacity' }),
    /skippedProperties.*array|must be an array/,
  );
  assert.throws(
    () => buildIdempotentStatePatches(base, states, { staticFieldNames: 'opacity' }),
    /staticFieldNames.*array|must be an array/,
  );
  assert.throws(
    () => buildIdempotentStatePatches(base, states, { childColorTargets: '.rarity' }),
    /childColorTargets.*array|must be an array/,
  );
  assert.throws(
    () => buildIdempotentStatePatches(base, states, { dirtyClassByField: 'x' }),
    /dirtyClassByField.*object|must be/,
  );
  assert.throws(() => expandMutableFieldNames('opacity'), /array/);
  assert.equal(expandMutableFieldNames(null).size, 0);
  assert.equal(expandMutableFieldNames(undefined).size, 0);
});

test('M197-3: perStateFields must be an array or plain-object map; empty state set is honestly rejected', () => {
  const base = { opacity: '1' };
  assert.throws(() => buildIdempotentStatePatches(base, new Map([['a', { opacity: '0.5' }]])), /perStateFields/);
  assert.throws(() => buildIdempotentStatePatches(base, null), /perStateFields/);
  assert.throws(() => buildIdempotentStatePatches(base, []), /at least one state/);
  assert.throws(() => buildIdempotentStatePatches(base, {}), /at least one state/);
  // Plain-object map form still works.
  const baked = buildIdempotentStatePatches(base, { a: { opacity: '0.5' } });
  assert.equal(baked.patches.length, 1);
  assert.equal(baked.patches[0].stateKey, 'a');
});

test('M197-4: writeEntriesIntoBlock rejects conflicting duplicate writes to one offset; identical duplicates stay allowed', () => {
  const blk = normalizeInstanceBlock({
    f32: new Float32Array(4), u32: new Uint32Array(0), u16: new Uint16Array(0), u8: new Uint8Array(0),
  });
  const before = normalizeInstanceBlock(blk);
  assert.throws(
    () => writeEntriesIntoBlock(blk, [
      { pool: 'f32', byteOffset: 0, valueType: 1, value: 1.0 },
      { pool: 'f32', byteOffset: 0, valueType: 1, value: 2.0 },
    ]),
    /both write f32:0.*different values|conflicting/,
  );
  assert.ok(blocksByteIdentical(blk, before), 'conflicting write must not touch the input block');
  // Same value twice is an idempotent duplicate and still applies.
  const out = writeEntriesIntoBlock(blk, [
    { pool: 'f32', byteOffset: 0, valueType: 1, value: 1.5 },
    { pool: 'f32', byteOffset: 0, valueType: 1, value: 1.5 },
  ]);
  assert.equal(out.f32[0], 1.5);
});

test('M197-5: 16B hot paths reject non-finite f32 values atomically (parity with the M14 runner)', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const { entryU32, entryF32, dirU32 } = mkPair([[0, 1, bad], [4, 2, 7]]);
    const tgt = freshTarget();
    const before = snapOf(tgt);
    const dirty = [[7, 8]];
    assert.throws(
      () => applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, dirty, null),
      /finite/,
      `applyStatePatch16B must reject f32 ${String(bad)}`,
    );
    assert.ok(blocksByteIdentical(tgt, before), 'rejected f32 must not partially write');
    assert.deepEqual(dirty, [[7, 8]], 'rejected f32 must preserve caller dirtyRanges');

    const tgt2 = freshTarget();
    const before2 = snapOf(tgt2);
    assert.throws(
      () => applyStatePatch16BByPool(tgt2, entryU32, entryF32, dirU32, 0, [], createWorkspaceWithScratch(4)),
      /finite/,
      `applyStatePatch16BByPool must reject f32 ${String(bad)}`,
    );
    assert.ok(blocksByteIdentical(tgt2, before2));
  }
  // Null entryF32 still derives the float view (documented behavior).
  const { entryU32, entryF32, dirU32 } = mkPair([[0, 1, 2.5]]);
  const tgt = freshTarget();
  applyStatePatch16B(tgt, entryU32, null, dirU32, 0, null, null);
  assert.equal(tgt.f32[0], 2.5);
  void entryF32;
});

test('M197-6: invalid poolByteOffset is rejected before any write or dirty-range emission', () => {
  const { entryU32, entryF32, dirU32 } = mkPair([[0, 1, 1.5]]);
  for (const badBase of [NaN, -8, 1.5, '4', Infinity]) {
    const tgt = freshTarget();
    tgt.poolByteOffset = badBase;
    const before = snapOf(tgt);
    const dirty = [[7, 8]];
    assert.throws(
      () => applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, dirty, null),
      /poolByteOffset/,
      `poolByteOffset ${JSON.stringify(badBase)} must throw`,
    );
    assert.ok(blocksByteIdentical(tgt, before));
    assert.deepEqual(dirty, [[7, 8]]);
    assert.throws(
      () => validateStatePatch16B(tgt, entryU32, dirU32, 0),
      /poolByteOffset/,
    );
  }
});

test('M197-7: non-array dirtyRanges and poisoned workspaces are rejected with zero writes', () => {
  const { entryU32, entryF32, dirU32 } = mkPair([[0, 1, 1.5], [4, 1, 2.5]]);

  for (const badDirty of [{}, 'x', 42, true]) {
    const tgt = freshTarget();
    const before = snapOf(tgt);
    assert.throws(
      () => applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, badDirty, null),
      /dirtyRanges.*array|must be an array/,
      `dirtyRanges ${JSON.stringify(badDirty)} must throw`,
    );
    assert.ok(blocksByteIdentical(tgt, before), 'non-array dirtyRanges must not partially write');
  }

  // Poisoned tuplePool type.
  const tgt = freshTarget();
  const before = snapOf(tgt);
  const ws = createHotPathWorkspace(4);
  ws.tuplePool = 42;
  assert.throws(
    () => applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, [], ws),
    /tuplePool/,
  );
  assert.ok(blocksByteIdentical(tgt, before));

  // Poisoned tuple element (non-array slot) must be caught before writing.
  const tgt2 = freshTarget();
  const before2 = snapOf(tgt2);
  const ws2 = createHotPathWorkspace(4);
  ws2.tuplePool[0] = 'poison';
  assert.throws(
    () => applyStatePatch16B(tgt2, entryU32, entryF32, dirU32, 0, [], ws2),
    /tuplePool/,
  );
  assert.ok(blocksByteIdentical(tgt2, before2));

  // beginBatch / ToBlock surfaces validate the same way.
  assert.throws(() => beginBatch(createHotPathWorkspace(4), 'nope'), /dirtyRanges/);
  const ws3 = createHotPathWorkspace(4);
  ws3.dirtyRanges = {};
  assert.throws(
    () => applyStatePatch16BToBlock(freshTarget(), entryU32, entryF32, dirU32, 0, ws3),
    /dirtyRanges/,
  );

  // Valid batch still works end to end.
  const ws4 = createHotPathWorkspace(4);
  const dirty = [];
  const tgt4 = freshTarget();
  beginBatch(ws4, dirty);
  applyStatePatch16B(tgt4, entryU32, entryF32, dirU32, 0, dirty, ws4);
  endBatch(ws4);
  assert.equal(tgt4.f32[0], 1.5);
  assert.equal(ws4.batchDepth, 0);
});

test('M197-8: toCompilerStateSpecList rejects missing entries/valueType honestly instead of masking defaults', () => {
  assert.throws(() => toCompilerStateSpecList([{ stateId: 1 }]), /entries array/);
  assert.throws(() => toCompilerStateSpecList(null), /patches array|expected/);
  assert.throws(
    () => toCompilerStateSpecList([{ stateId: 1, entries: [{ byteOffset: 0, value: 5 }] }]),
    /missing valueType/,
  );
  assert.throws(
    () => toCompilerStateSpecList([{ stateId: 1, entries: [null] }]),
    /entry object/,
  );
  const ok = toCompilerStateSpecList([{ stateId: 1, entries: [{ byteOffset: 4, valueType: 2, value: 9 }] }]);
  assert.deepEqual(ok[0].patches, [[4, 2, 9]]);
});

test('M197-9: custom descriptor css aliases must not hijack builtin field keys', () => {
  assert.throws(
    () => buildIdempotentStatePatches({ opacity: '1' }, [{ stateId: 1, fields: { opacity: '0.5' } }], {
      fieldDescriptors: [{ key: 'myX', css: ['opacity'], byteOffset: 64, valueType: 1 }],
    }),
    /css alias 'opacity'.*builtin|already belongs/,
  );
  assert.throws(
    () => buildIdempotentStatePatches({ opacity: '1' }, [{ stateId: 1, fields: { opacity: '0.5' } }], {
      fieldDescriptors: [{ key: 'myX', css: ['background-color'], byteOffset: 64, valueType: 1 }],
    }),
    /css alias/,
  );
  // Overriding a builtin under its own key remains allowed (R2 case 3 contract).
  const baked = buildIdempotentStatePatches(
    { transformX: 1 },
    [{ stateId: 1, fields: { transformX: 7 } }],
    { fieldDescriptors: [{ key: 'transformX', byteOffset: 304, valueType: 1 }] },
  );
  assert.deepEqual(baked.patches[0].entries.map((e) => e.byteOffset), [304]);
  // A fresh alias that collides with nothing still works.
  const fresh = buildIdempotentStatePatches(
    { gauge: 1 },
    [{ stateId: 1, fields: { gauge: 9 } }],
    { fieldDescriptors: [{ key: 'myGauge', css: ['gauge'], byteOffset: 64, valueType: 1 }] },
  );
  assert.equal(fresh.patches[0].entries.find((e) => e.byteOffset === 64).value, 9);
});

test('M197-10: run-bake parseArgs rejects unknown flags, missing values and non-integer counts', () => {
  assert.throws(() => parseArgs(['--otu', '/tmp/x']), /unknown argument/);
  assert.throws(() => parseArgs(['--out']), /requires a value/);
  assert.throws(() => parseArgs(['--mode']), /requires a value/);
  assert.throws(() => parseArgs(['--random-sequences', 'abc']), /--random-sequences/);
  assert.throws(() => parseArgs(['--random-sequences', '-1']), /--random-sequences/);
  assert.throws(() => parseArgs(['--random-sequences', '1.5']), /--random-sequences/);
  const ok = parseArgs(['--mode', 'collected', '--random-sequences', '12', '--out', '/tmp/m197-out']);
  assert.equal(ok.mode, 'collected');
  assert.equal(ok.randomSequences, 12);
  assert.ok(ok.out.endsWith('m197-out'));
  assert.equal(parseArgs([]).mode, 'remote');
});

test('M197-11: bakeOneFixture with an empty collected state set fails with a fixture-scoped message', () => {
  const spec = { id: 'fake-fixture', game: 'x', templateSourceId: 'fake:1:1', description: 'fake', alsoSampleChild: null };
  assert.throws(
    () => bakeOneFixture(spec, { baseComputed: { opacity: '1' }, states: [], baseStateKey: 's0', extraObservedDiffs: {} }, { randomSequences: 1, oracleBlocks: 1 }),
    (err) => /fake-fixture/.test(err.message) && /non-empty/.test(err.message),
  );
  assert.throws(
    () => bakeOneFixture(spec, null, { randomSequences: 1, oracleBlocks: 1 }),
    /fake-fixture/,
  );
});

test('M197-12: previously-valid replays stay idempotent after tightening (same-value dup write, repeated apply, batch nesting)', () => {
  const baked = buildIdempotentStatePatches(
    { opacity: '1', color: 'rgb(1,2,3)', width: '100px' },
    [
      { stateKey: 'a', stateId: 1, fields: { opacity: '0.5' } },
      { stateKey: 'b', stateId: 2, fields: { color: 'rgb(9,9,9)', width: '140px' } },
    ],
  );
  const { entryU32, entryF32, dirU32 } = (() => {
    const entries = baked.patches[1].entries;
    const u32 = new Uint32Array(entries.length * 4);
    const f32 = new Float32Array(u32.buffer);
    entries.forEach((e, i) => {
      u32[i * 4] = e.byteOffset;
      u32[i * 4 + 1] = e.valueType;
      if (e.valueType === 1) f32[i * 4 + 2] = e.value;
      else u32[i * 4 + 2] = e.value >>> 0;
    });
    return { entryU32: u32, entryF32: f32, dirU32: new Uint32Array([0, entries.length, 4, 0]) };
  })();
  const tgt = normalizeInstanceBlock(baked.defaultInstanceBlock);
  const dirty = [];
  applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, dirty, createHotPathWorkspace(8));
  const settled = normalizeInstanceBlock(tgt);
  applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, dirty, createHotPathWorkspace(8));
  assert.ok(blocksByteIdentical(tgt, settled), 'replay must be byte-identical');
  // Empty dirty spec remains 0 (documented: undefined/null -> 0).
  assert.equal(dirtyMaskFromSpec(''), 0);
  assert.equal(dirtyMaskFromSpec(undefined), 0);
});

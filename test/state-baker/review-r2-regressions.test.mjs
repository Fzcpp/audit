import test from 'node:test';
import assert from 'node:assert/strict';

import { applySlotOps, mergeDirtyRanges } from '../../src/ir/slots.mjs';
import { compileAir1Package } from '../../tools/compiler/compile-templates.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import {
  buildIdempotentStatePatches,
  applyStatePatch16B,
  beginBatch,
  endBatch,
  createHotPathWorkspace,
  decodeOpsPoolView,
  readDirRows,
} from '../../tools/state-baker/state-patch-core.mjs';

function freshBytes(ab) {
  const out = new Uint8Array(ab.byteLength);
  out.set(new Uint8Array(ab));
  return out;
}

function toTuples(dirty) {
  return dirty.map((d) => (Array.isArray(d) ? [d[0], d[1]] : [d.start, d.end]));
}

function mergeNorm(dirty) {
  return mergeDirtyRanges(toTuples(dirty)).map((d) => (Array.isArray(d) ? d : [d.start, d.end]));
}

function buildTwoPatchTables() {
  // patch0 writes f32 offsets 100, 200; patch1 writes f32 offsets 0, 300
  const ab = compileAir1Package({
    templates: [{
      templateSourceId: 'r2-dirty:case.mjs:1:1',
      defaultBytes: { f32: new Array(128).fill(0) },
      statePatches: [
        { stateId: 0, dirtyClassMask: 4, patches: [[100, 1, 11.5], [200, 1, 22.5]] },
        { stateId: 1, dirtyClassMask: 4, patches: [[0, 1, 33.25], [300, 1, 44.75]] },
      ],
    }],
  });
  const container = openContainer(freshBytes(ab));
  const { u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
  const { dirU32 } = readDirRows(container);
  const patch0Ops = [{ op: 4, patches: [[100, 1, 11.5], [200, 1, 22.5]] }];
  const patch1Ops = [{ op: 4, patches: [[0, 1, 33.25], [300, 1, 44.75]] }];
  return { entryU32, entryF32, dirU32, patch0Ops, patch1Ops };
}

test('R2 P1-1 default mode: repeated applyStatePatch16B calls on the same dirtyRanges flush cleanly (no residue, no tuplePool growth)', () => {
  const { entryU32, entryF32, dirU32 } = buildTwoPatchTables();
  const ws = createHotPathWorkspace(4);
  const sharedDirty = ws.dirtyRanges;

  // First call: patch 0
  applyStatePatch16B({ f32: new Float32Array(128) }, entryU32, entryF32, dirU32, 0, sharedDirty, ws);
  assert.deepEqual(mergeNorm(sharedDirty), [[100, 104], [200, 204]]);

  // Second call on the same dirtyRanges without manual clearing (each call is an independent flush cycle)
  for (let round = 0; round < 200; round += 1) {
    applyStatePatch16B({ f32: new Float32Array(128) }, entryU32, entryF32, dirU32, 1, sharedDirty, ws);
    assert.deepEqual(mergeNorm(sharedDirty), [[0, 4], [300, 304]], `round ${round}: default flush must not merge stale intervals from previous call`);

    const fresh = [];
    applyStatePatch16B({ f32: new Float32Array(128) }, entryU32, entryF32, dirU32, 1, fresh, createHotPathWorkspace(4));
    assert.deepEqual(toTuples(sharedDirty), toTuples(fresh));

    applyStatePatch16B({ f32: new Float32Array(128) }, entryU32, entryF32, dirU32, 0, sharedDirty, ws);
    assert.deepEqual(mergeNorm(sharedDirty), [[100, 104], [200, 204]]);
  }
  assert.ok(ws.tuplePool.length <= 8, `tuplePool stays bounded (got ${ws.tuplePool.length})`);
});

test('R2 P1-1 accumulateDirty mode: accumulating patch0 then patch1 on same dirtyRanges matches M14 applySlotOps merged intervals', () => {
  const { entryU32, entryF32, dirU32, patch0Ops, patch1Ops } = buildTwoPatchTables();

  // Reference: M14 applySlotOps appending into same dirty array
  const m14F32 = new Float32Array(128);
  const m14Dirty = [];
  applySlotOps({ f32: m14F32 }, patch0Ops, m14Dirty);
  applySlotOps({ f32: m14F32 }, patch1Ops, m14Dirty);

  // Mode A: explicit { accumulateDirty: true } on shared external dirty array
  const wsA = createHotPathWorkspace(2);
  const accDirty = [];
  const f32A = new Float32Array(128);
  applyStatePatch16B({ f32: f32A }, entryU32, entryF32, dirU32, 0, accDirty, wsA, { accumulateDirty: true });
  applyStatePatch16B({ f32: f32A }, entryU32, entryF32, dirU32, 1, accDirty, wsA, { accumulateDirty: true });

  assert.deepEqual(Array.from(f32A), Array.from(m14F32));
  assert.deepEqual(mergeNorm(accDirty), mergeNorm(m14Dirty));
  assert.deepEqual(mergeNorm(accDirty), [[0, 4], [100, 104], [200, 204], [300, 304]], 'all four segments present, none dropped');
  assert.equal(wsA.tuplePool.length, 4, 'only 4 tuples allocated once, zero extra tuple allocations for accum');

  // Repeating accumulation across many cycles with non-adjacent/adjacent merges must match M14 and reuse pool
  for (let cycle = 0; cycle < 50; cycle += 1) {
    const ws = createHotPathWorkspace(2);
    const dHot = [];
    const aHot = new Float32Array(128);
    beginBatch(ws, dHot);
    try {
      for (let k = 0; k < 10; k += 1) {
        applyStatePatch16B({ f32: aHot }, entryU32, entryF32, dirU32, k % 2, dHot, ws);
      }
    } finally {
      endBatch(ws);
    }
    const dRef = [];
    const aRef = new Float32Array(128);
    for (let k = 0; k < 10; k += 1) applySlotOps({ f32: aRef }, k % 2 === 0 ? patch0Ops : patch1Ops, dRef);
    assert.deepEqual(Array.from(aHot), Array.from(aRef));
    assert.deepEqual(mergeNorm(dHot), mergeNorm(dRef));
  }

  // Mode C: workspace.inBatch = true manual flag
  const wsC = createHotPathWorkspace(2);
  const dirtyC = wsC.dirtyRanges;
  wsC.inBatch = true;
  wsC.poolCursor = 0;
  applyStatePatch16B({ f32: new Float32Array(128) }, entryU32, entryF32, dirU32, 0, dirtyC, wsC);
  applyStatePatch16B({ f32: new Float32Array(128) }, entryU32, entryF32, dirU32, 1, dirtyC, wsC);
  wsC.inBatch = false;
  assert.deepEqual(mergeNorm(dirtyC), mergeNorm(m14Dirty));

  // And after accumulation, a normal non-accumulate call resets cleanly back to default semantics
  const single = applyStatePatch16B({ f32: new Float32Array(128) }, entryU32, entryF32, dirU32, 0, dirtyC, wsC);
  assert.deepEqual(mergeNorm(single), [[100, 104], [200, 204]]);
});

test('R2 P1-2 case 1: custom descriptor with css alias works for both alias input and canonical key input', () => {
  const desc = [{ key: 'myGauge', css: ['gauge'], byteOffset: 64, valueType: 1 }];
  for (const [bDict, sDict] of [
    [{ gauge: 1 }, { gauge: 9 }],
    [{ myGauge: 1 }, { myGauge: 9 }],
    [{ gauge: 1 }, { myGauge: 9 }],
    [{ myGauge: 1 }, { gauge: 9 }],
  ]) {
    const baked = buildIdempotentStatePatches(bDict, [{ stateId: 1, fields: sDict }], { fieldDescriptors: desc });
    assert.deepEqual(baked.mutableFieldNames, ['myGauge']);
    assert.equal(baked.patches.length, 1);
    const entry = baked.patches[0].entries.find((e) => e.byteOffset === 64);
    assert.ok(entry, 'entry written at byteOffset 64');
    assert.equal(entry.value, 9);

    const targetF32 = new Float32Array(32);
    applySlotOps({ f32: targetF32 }, [{ op: 4, patches: baked.patches[0].entries.map((e) => [e.byteOffset, e.valueType, e.value]) }], []);
    assert.equal(targetF32[64 / 4], 9, 'f32 view written at 64/4 = 16');
  }
});

test('R2 P1-2 case 2: custom field absent in baseFields falls back to desc.defaultValue without NaN', () => {
  const baked = buildIdempotentStatePatches(
    { opacity: 1 },
    [{ stateId: 1, fields: { opacity: 0.5 } }],
    {
      mutableFieldNames: ['customX'],
      fieldDescriptors: [{ key: 'customX', byteOffset: 64, valueType: 1, defaultValue: 5 }],
    },
  );
  assert.ok(baked.mutableFieldNames.includes('customX'));
  assert.ok(!baked.mutableFieldNames.includes('opacity'), 'explicit mutableFieldNames restricts mutable set to listed keys');
  for (const p of baked.patches) {
    const e = p.entries.find((en) => en.byteOffset === 64);
    assert.ok(e, 'customX written into every patch covering the mutable set');
    assert.equal(e.value, 5, 'missing customX in base/state backfilled with descriptor defaultValue 5');
    for (const en of p.entries) assert.ok(Number.isFinite(en.value), 'no NaN entry values');
  }

  const f32 = new Float32Array(32).fill(99);
  applySlotOps({ f32 }, [{ op: 4, patches: baked.patches[0].entries.map((e) => [e.byteOffset, e.valueType, e.value]) }], []);
  assert.equal(f32[16], 5);
});

test('R2 P1-2 case 3: custom fieldDescriptor overriding a built-in key replaces offset (no double write to old offset 448)', () => {
  const baked = buildIdempotentStatePatches(
    { transformX: 1 },
    [{ stateId: 1, fields: { transformX: 7 } }],
    { fieldDescriptors: [{ key: 'transformX', byteOffset: 304, valueType: 1 }] },
  );
  assert.deepEqual(baked.mutableFieldNames, ['transformX']);
  const offsets = baked.patches[0].entries.map((e) => e.byteOffset);
  assert.deepEqual(offsets, [304], `only offset 304 written (got ${JSON.stringify(offsets)})`);

  // Target block has only 320 bytes f32 (80 floats) -> 448 would be out of bounds
  const smallF32 = new Float32Array(80).fill(-1);
  applySlotOps({ f32: smallF32 }, [{ op: 4, patches: baked.patches[0].entries.map((e) => [e.byteOffset, e.valueType, e.value]) }], []);
  assert.equal(smallF32[304 / 4], 7);
  assert.equal(smallF32[0], -1, 'no other bytes touched');
});

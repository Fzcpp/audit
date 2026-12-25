import test from 'node:test';
import assert from 'node:assert/strict';

import { TEX_OFFSETS } from '../../src/scene-assembler/scene-builder.mjs';
import { VEC_OFFSETS } from '../../src/scene-assembler/scene-builder.mjs';
import {
  createKernelSoaRenderBridge,
  computeSoaFieldPatches,
  readKernelSoa,
} from '../../src/render-plan/soa/index.mjs';
import {
  createRecordingMockGL,
  simulateDrawArraysInstanced,
  makeSyntheticSoa,
} from './test-utils.mjs';

const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const BLUE = [0, 0, 1, 1];

function slotDirtyRanges(bridge, key, options = {}) {
  const slot = bridge.getPoolSlotForKey(key);
  if (slot === null || slot === undefined) return [];
  const dirty = bridge.getDirtyByteRanges({ mergeGapBytes: 0, ...options });
  return (dirty.dirtyRangesBySlot.get(slot) || []).map(([s, e]) => [s, e]);
}

function allDirtyRanges(bridge, options = {}) {
  const dirty = bridge.getDirtyByteRanges({ mergeGapBytes: 0, ...options });
  const out = [];
  for (const ranges of dirty.dirtyRangesBySlot.values()) {
    for (const [s, e] of ranges) out.push([s, e]);
  }
  return out;
}

function simulateDirtyRangeUpload(bridge, gpuBytes, options = {}) {
  const pool = bridge.getPoolBytes();
  const span = bridge.slotSpan;
  const dirty = bridge.getDirtyByteRanges({ mergeGapBytes: 0, ...options });
  for (const [slot, ranges] of dirty.dirtyRangesBySlot) {
    const poolSlotBase = slot * span;
    const gpuSlotBase = bridge.gpuByteOffset + slot * span;
    for (const [s, e] of ranges) {
      assert.ok(poolSlotBase + e <= pool.byteLength, `dirty range [${s},${e}) within pool slot ${slot}`);
      assert.ok(gpuSlotBase + e <= gpuBytes.byteLength, `dirty range [${s},${e}) within gpu slot ${slot}`);
      gpuBytes.set(pool.subarray(poolSlotBase + s, poolSlotBase + e), gpuSlotBase + s);
    }
  }
  bridge.consumeUploads({ mergeGapBytes: 0 });
}

function gpuSlotBytes(bridge, gpuBytes, slot) {
  const span = bridge.slotSpan;
  const gpuBase = bridge.gpuByteOffset + slot * span;
  return gpuBytes.subarray(gpuBase, gpuBase + span);
}

function poolSlotBytes(bridge, slot) {
  const span = bridge.slotSpan;
  const pool = bridge.getPoolBytes();
  return pool.subarray(slot * span, Math.min(pool.byteLength, (slot + 1) * span));
}

function assertBytesEqual(actual, expected, label) {
  const len = Math.min(actual.length, expected.length);
  for (let i = 0; i < len; i += 1) {
    assert.equal(actual[i], expected[i], `${label}: byte ${i} mismatch (${actual[i]} vs ${expected[i]})`);
  }
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
}

test('R6-1: scene-builder preserves pending dirty when a slot with unconsumed dirty is recycled (pool parity, 2 updates + 1 consume)', () => {
  const soaA = makeSyntheticSoa([{ nodeKey: 'A', x: 10, y: 20, w: 40, h: 30 }]);
  const soaB = makeSyntheticSoa([{ nodeKey: 'B', x: 10, y: 20, w: 40, h: 30 }]);
  const dirtyRangesByMode = {};
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 2, maxMergeGapBytes: 0 });
    const gpu = new Uint8Array(bridge.capacitySlots * bridge.slotSpan);

    bridge.update(soaA, { A: { colorRgba: GREEN } });
    simulateDirtyRangeUpload(bridge, gpu);
    const slotA = bridge.getPoolSlotForKey('A');
    assertBytesEqual(gpuSlotBytes(bridge, gpu, slotA), poolSlotBytes(bridge, slotA), `${mode} frame0 GPU vs pool`);

    // frame1: A turns RED and the dirty ranges are left unconsumed.
    bridge.update(soaA, { A: { colorRgba: RED } });

    // frame2: A is removed and B recycles the same slot with the same RED value.
    bridge.update(soaB, { B: { colorRgba: RED } });
    const slotB = bridge.getPoolSlotForKey('B');
    assert.equal(slotB, slotA, `${mode}: B recycles A's slot`);
    const rangesB = slotDirtyRanges(bridge, 'B');
    dirtyRangesByMode[mode] = rangesB;
    assert.ok(
      rangesB.some(([s, e]) => s < VEC_OFFSETS.COLOR + 8 && e > VEC_OFFSETS.COLOR),
      `${mode}: pending color dirty survives removal/reuse (got ${JSON.stringify(rangesB)})`,
    );

    // Uploading only the reported dirty ranges must leave GPU == CPU pool (no stale GREEN color).
    simulateDirtyRangeUpload(bridge, gpu);
    assertBytesEqual(gpuSlotBytes(bridge, gpu, slotB), poolSlotBytes(bridge, slotB), `${mode} recycled-slot GPU vs pool`);
    const gpuF32 = new Float32Array(gpu.buffer, gpu.byteOffset + slotB * bridge.slotSpan, Math.floor(bridge.slotSpan / 4));
    assert.deepEqual(
      Array.from(gpuF32.slice(VEC_OFFSETS.COLOR / 4, VEC_OFFSETS.COLOR / 4 + 4)),
      RED,
      `${mode}: GPU color after incremental upload is RED, not stale GREEN`,
    );

    // After consumption the recycled slot is clean and an idle repeat stays clean.
    bridge.update(soaB, { B: { colorRgba: RED } });
    assert.deepEqual(allDirtyRanges(bridge), [], `${mode}: idle repeat after consume has 0 dirty bytes`);
  }
  assert.deepEqual(dirtyRangesByMode['scene-builder'], dirtyRangesByMode.pool, 'scene-builder recycled dirty ranges match pool mode');
});

test('R6-2: custom instance stride beyond the upload tracker width is rejected loudly in scene-builder mode (no silent dirty truncation)', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'n', x: 10, y: 20, w: 40, h: 30 }]);
  const wide = { n: { stride: 256, fields: [{ source: 'x', byteOffset: 240 }] } };
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 2 });
    assert.throws(
      () => bridge.update(soa, wide),
      (err) => err instanceof RangeError,
      `${mode}: stride 256 field @240 must throw RangeError instead of silently dropping dirty bytes`,
    );
  }

  // Control: a trackable stride/field still updates and reports dirty in both modes.
  const narrow = { n: { stride: 208, fields: [{ source: 'x', byteOffset: 200 }] } };
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 2, maxMergeGapBytes: 0 });
    bridge.update(soa, narrow);
    const ranges = slotDirtyRanges(bridge, 'n');
    assert.ok(ranges.some(([s, e]) => s <= 200 && e >= 204), `${mode}: trackable field @200 marked dirty (got ${JSON.stringify(ranges)})`);
  }
});

test('R6-3: explicit tex field partially overlapping AUX_UV clears the uncovered auxUv words (no stale auxUv floats on GPU)', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 't0', x: 7, y: 3, w: 20, h: 10 }]);
  const withAux = { t0: { programFamily: 'tex-b', uvRect: [0, 0, 1, 1], auxUv: [0.1, 0.2, 0.4, 0.5] } };
  const partial = { t0: { programFamily: 'tex-b', uvRect: [0, 0, 1, 1], fields: [{ source: 'x', byteOffset: TEX_OFFSETS.AUX_UV }] } };

  const patches = computeSoaFieldPatches(readKernelSoa(soa), 0, partial.t0);
  const auxPatches = patches.filter((p) => p.byteOffset >= TEX_OFFSETS.AUX_UV && p.byteOffset < TEX_OFFSETS.AUX_UV + 16);
  assert.deepEqual(auxPatches, [
    { byteOffset: TEX_OFFSETS.AUX_UV, values: [7] },
    { byteOffset: TEX_OFFSETS.AUX_UV + 4, values: [0, 0, 0] },
  ], 'explicit field covers word 0; uncovered words 1..3 are zeroed without double-dirtying covered bytes');

  const middle = {
    programFamily: 'tex-b',
    fields: [
      { source: 'x', byteOffset: TEX_OFFSETS.AUX_UV + 4 },
      { source: 'y', byteOffset: TEX_OFFSETS.AUX_UV + 8 },
    ],
  };
  const middleAux = computeSoaFieldPatches(readKernelSoa(soa), 0, middle)
    .filter((p) => p.byteOffset >= TEX_OFFSETS.AUX_UV && p.byteOffset < TEX_OFFSETS.AUX_UV + 16);
  assert.deepEqual(middleAux, [
    { byteOffset: TEX_OFFSETS.AUX_UV + 4, values: [7] },
    { byteOffset: TEX_OFFSETS.AUX_UV + 8, values: [3] },
    { byteOffset: TEX_OFFSETS.AUX_UV, values: [0] },
    { byteOffset: TEX_OFFSETS.AUX_UV + 12, values: [0] },
  ], 'middle-word overlap zeroes only the uncovered edge words');

  const full = {
    programFamily: 'tex-b',
    fields: [
      { source: 'x', byteOffset: TEX_OFFSETS.AUX_UV },
      { source: 'y', byteOffset: TEX_OFFSETS.AUX_UV + 4 },
      { source: 'w', byteOffset: TEX_OFFSETS.AUX_UV + 8 },
      { source: 'h', byteOffset: TEX_OFFSETS.AUX_UV + 12 },
    ],
  };
  const fullAux = computeSoaFieldPatches(readKernelSoa(soa), 0, full)
    .filter((p) => p.byteOffset >= TEX_OFFSETS.AUX_UV && p.byteOffset < TEX_OFFSETS.AUX_UV + 16);
  assert.equal(fullAux.length, 4, 'fully covered AUX_UV block emits no extra zero patch');

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 2, maxMergeGapBytes: 0, uploaderMergeGapBytes: 0 });
    const readAuxUv = (sync) => {
      const gpu = bridge.uploader.buffer.gpuBytes;
      const off = sync.drawSubmissions[0].byteOffset + TEX_OFFSETS.AUX_UV;
      return Array.from(new Float32Array(gpu.buffer, gpu.byteOffset + off, 4));
    };
    bridge.update(soa, withAux);
    const s1 = bridge.syncGpu();
    assert.deepEqual(readAuxUv(s1), [Math.fround(0.1), Math.fround(0.2), Math.fround(0.4), 0.5], `${mode}: prior auxUv on GPU`);

    bridge.update(soa, partial);
    const dirty = slotDirtyRanges(bridge, 't0');
    assert.ok(
      dirty.some(([s, e]) => s <= TEX_OFFSETS.AUX_UV && e >= TEX_OFFSETS.AUX_UV + 16),
      `${mode}: full auxUv block marked dirty on partial overlap (got ${JSON.stringify(dirty)})`,
    );
    const s2 = bridge.syncGpu();
    assert.ok(s2.uploadBytes > 0, `${mode}: partial overlap uploads bytes`);
    assert.deepEqual(readAuxUv(s2), [7, 0, 0, 0], `${mode}: covered word gets x, uncovered auxUv words cleared to 0`);

    bridge.update(soa, partial);
    assert.deepEqual(allDirtyRanges(bridge), [], `${mode}: idle partial-overlap repeat has 0 dirty bytes`);
    const s3 = bridge.syncGpu();
    assert.equal(s3.uploadBytes, 0, `${mode}: idle partial-overlap sync uploads 0B`);
  }
});

test('R6-4: duplicate-key state identity cannot alias a real nodeKey that looks like the derived duplicate key', () => {
  const weirdKey = '\u0000soa-dup:string:a#0';
  const boxes = {
    boxCount: 3,
    nodeKeys: ['a', 'a', weirdKey],
    nodeIds: [1, 2, 3],
    x: [0, 100, 200],
    y: [0, 0, 0],
    w: [10, 10, 10],
    h: [10, 10, 10],
    contentX: [0, 100, 200],
    contentY: [0, 0, 0],
    contentW: [10, 10, 10],
    contentH: [10, 10, 10],
  };
  const mapping = { a: { colorRgba: RED }, [weirdKey]: { colorRgba: BLUE } };
  const results = {};
  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 4 });
    bridge.update(boxes, mapping);
    const frame = bridge.commitFrame();
    assert.equal(frame.stats.instanceCount, 3, `${mode}: all three rows drawn`);
    assert.equal(new Set(frame.drawItems.map((it) => it.slotId)).size, 3, `${mode}: rows get distinct slotIds`);
    const sync = bridge.syncGpu({ planResult: frame });
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.deepEqual(sim.rects, [[0, 0, 10, 10], [100, 0, 10, 10], [200, 0, 10, 10]], `${mode}: all three row rects drawn`);
    assert.deepEqual(sim.colors, [RED, RED, BLUE], `${mode}: per-row colors preserved`);
    results[mode] = sim.rects;

    // Identical repeat keeps slot assignment and draw order stable.
    bridge.update(boxes, mapping);
    const frame2 = bridge.commitFrame();
    assert.deepEqual(
      frame2.drawItems.map((it) => it.slotId),
      frame.drawItems.map((it) => it.slotId),
      `${mode}: slot identities stable across identical frames`,
    );
  }
  assert.deepEqual(results['scene-builder'], results.pool, 'duplicate-key alias scenario renders identically across modes');
});

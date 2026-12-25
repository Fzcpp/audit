import test from 'node:test';
import assert from 'node:assert/strict';

import { VEC_STRIDE, TEX_STRIDE } from '../../src/render-plan/order-ib.mjs';
import { VEC_OFFSETS, TEX_OFFSETS } from '../../src/scene-assembler/scene-builder.mjs';
import {
  createKernelSoaRenderBridge,
  writeSoaBoxesToInstancePool,
  computeSoaFieldPatches,
  readKernelSoa,
} from '../../src/render-plan/soa/index.mjs';
import {
  normalizeBatchKey,
  normalizeProgramKind,
  packBatchKey,
  programFamilyName,
  unpackBatchKey,
} from '../../src/render-plan/batch-key.mjs';
import {
  createRecordingMockGL,
  simulateDrawArraysInstanced,
  makeSyntheticSoa,
} from './test-utils.mjs';

const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const BLUE = [0, 0, 1, 1];
const YELLOW = [1, 1, 0, 1];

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

test('R5-1a: scene-builder first-frame dirty ranges match pool mode byte-for-byte and are sufficient for incremental GPU upload', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'A', x: 10, y: 20, w: 40, h: 30 }]);
  const mapping = { A: { colorRgba: BLUE, opacity: 0.5 } };
  const perMode = {};
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 2, maxMergeGapBytes: 0 });
    bridge.update(soa, mapping);
    const ranges = slotDirtyRanges(bridge, 'A');
    perMode[mode] = ranges;
    // A consumer that starts from a zeroed GPU buffer and uploads ONLY dirty ranges must
    // reproduce the full CPU pool slot bytes (template defaults like identity mat_linear and
    // alpha=1 must not be skipped).
    const gpu = new Uint8Array(bridge.capacitySlots * bridge.slotSpan);
    simulateDirtyRangeUpload(bridge, gpu);
    const slot = bridge.getPoolSlotForKey('A');
    assertBytesEqual(gpuSlotBytes(bridge, gpu, slot), poolSlotBytes(bridge, slot), `${mode} first-frame dirty-upload GPU vs pool`);
  }
  assert.deepEqual(perMode['scene-builder'], perMode.pool, 'scene-builder dirty ranges equal pool ranges on first frame');
  assert.ok(perMode.pool.some(([s, e]) => s <= VEC_OFFSETS.MAT_LINEAR && e > VEC_OFFSETS.MAT_LINEAR), 'identity matrix bytes marked dirty on zero pool');
  assert.ok(perMode.pool.some(([s, e]) => s < VEC_OFFSETS.COLOR + 16 && e > VEC_OFFSETS.COLOR), 'color bytes marked dirty');
});

test('R5-1b: scene-builder same-frame slot reuse dirty ranges cover every changed byte vs previous occupant (no stale GPU fields)', () => {
  const soaA = makeSyntheticSoa([{ nodeKey: 'A', x: 10, y: 20, w: 40, h: 30 }]);
  const soaB = makeSyntheticSoa([{ nodeKey: 'B', x: 100, y: 200, w: 20, h: 10 }]);
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 1, maxMergeGapBytes: 0 });
    const gpu = new Uint8Array(bridge.capacitySlots * bridge.slotSpan);
    bridge.update(soaA, { A: { colorRgba: BLUE, opacity: 0.5 } });
    simulateDirtyRangeUpload(bridge, gpu);
    let slot = bridge.getPoolSlotForKey('A');
    assertBytesEqual(gpuSlotBytes(bridge, gpu, slot), poolSlotBytes(bridge, slot), `${mode} frame1 GPU vs pool`);

    bridge.update(soaB, { B: { colorRgba: [1, 1, 1, 1], opacity: 1 } });
    simulateDirtyRangeUpload(bridge, gpu);
    slot = bridge.getPoolSlotForKey('B');
    assertBytesEqual(gpuSlotBytes(bridge, gpu, slot), poolSlotBytes(bridge, slot), `${mode} reuse frame GPU vs pool (no stale bytes)`);
    const f32 = new Float32Array(poolSlotBytes(bridge, slot).buffer, poolSlotBytes(bridge, slot).byteOffset, Math.floor(bridge.slotSpan / 4));
    assert.equal(f32[VEC_OFFSETS.MAT_LINEAR / 4], 1, `${mode}: new occupant identity matrix written`);
    assert.deepEqual(Array.from(f32.slice(VEC_OFFSETS.COLOR / 4, VEC_OFFSETS.COLOR / 4 + 4)), [1, 1, 1, 1]);

    // Idle repeat of the same occupant leaves zero dirty bytes.
    bridge.update(soaB, { B: { colorRgba: [1, 1, 1, 1], opacity: 1 } });
    assert.deepEqual(allDirtyRanges(bridge), [], `${mode}: idle repeat after reuse has 0 dirty bytes`);
  }
});

test('R5-1c: scene-builder local-origin idle frames report 0 dirty bytes; local->default transition marks translation dirty and uploads it', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'A', x: 10, y: 20, w: 40, h: 30 }]);
  const local = { A: { localRect: true, originX: 10, originY: 20, colorRgba: RED } };
  const plain = { A: { colorRgba: GREEN } };
  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 2, maxMergeGapBytes: 0, uploaderMergeGapBytes: 0 });
    const gpu = new Uint8Array(bridge.capacitySlots * bridge.slotSpan);
    bridge.update(soa, local);
    simulateDirtyRangeUpload(bridge, gpu);
    const slot = bridge.getPoolSlotForKey('A');
    assertBytesEqual(gpuSlotBytes(bridge, gpu, slot), poolSlotBytes(bridge, slot), `${mode} frame1 local origin GPU vs pool`);
    bridge.syncGpu(); // prime the bridge's own packed/fixed GPU mirror

    // Idle repeat of the local-origin frame must not re-mark translation bytes dirty.
    bridge.update(soa, local);
    assert.deepEqual(allDirtyRanges(bridge), [], `${mode}: idle local-origin frame has 0 dirty bytes`);
    const sIdle = bridge.syncGpu();
    assert.equal(sIdle.uploadBytes, 0, `${mode}: idle local-origin sync uploads 0B`);

    // Switch to the default (tx=ty=0) spec: translation [32,40) MUST be marked dirty.
    bridge.update(soa, plain);
    const ranges = slotDirtyRanges(bridge, 'A');
    assert.ok(ranges.some(([s, e]) => s <= VEC_OFFSETS.MAT_T && e >= VEC_OFFSETS.MAT_T + 8),
      `${mode}: translation bytes marked dirty (got ${JSON.stringify(ranges)})`);
    simulateDirtyRangeUpload(bridge, gpu);
    assertBytesEqual(gpuSlotBytes(bridge, gpu, slot), poolSlotBytes(bridge, slot), `${mode} local->default dirty-upload GPU vs pool`);
    const translate = Array.from(new Float32Array(gpu.buffer, gpu.byteOffset + VEC_OFFSETS.MAT_T, 2));
    assert.deepEqual(translate, [0, 0], `${mode}: translation reset to [0,0] after incremental upload`);
    const sTrans = bridge.syncGpu();
    assert.ok(sTrans.uploadBytes > 0, `${mode}: local->default sync uploads translation bytes`);
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sTrans.drawSubmissions);
    assert.deepEqual(sim.instances[0].translate, [0, 0], `${mode}: GPU translation reset to [0,0]`);
  }
});

test('R5-2a: tex auxUv defaults to zero and stale auxUv is cleared with dirty mark (pool & scene-builder)', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 't0', x: 10, y: 20, w: 40, h: 30 }]);
  const withAux = { t0: { programFamily: 'tex-b', uvRect: [0, 0, 1, 1], auxUv: [0.1, 0.2, 0.4, 0.5] } };
  const withoutAux = { t0: { programFamily: 'tex-b', uvRect: [0, 0, 1, 1] } };

  const withPatches = computeSoaFieldPatches(readKernelSoa(soa), 0, withAux.t0);
  const withoutPatches = computeSoaFieldPatches(readKernelSoa(soa), 0, withoutAux.t0);
  assert.ok(withPatches.some((p) => p.byteOffset === TEX_OFFSETS.AUX_UV && p.values.length === 4));
  assert.deepEqual(
    withoutPatches.filter((p) => p.byteOffset === TEX_OFFSETS.AUX_UV).map((p) => p.values),
    [[0, 0, 0, 0]],
    'default auxUv patch [0,0,0,0] is emitted when spec.auxUv is absent',
  );
  const optOut = computeSoaFieldPatches(readKernelSoa(soa), 0, { ...withoutAux.t0, writeAuxUv: false });
  assert.equal(optOut.some((p) => p.byteOffset === TEX_OFFSETS.AUX_UV), false, 'writeAuxUv:false opts out');

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 2, maxMergeGapBytes: 0, uploaderMergeGapBytes: 0 });
    bridge.update(soa, withAux);
    const s1 = bridge.syncGpu();
    const readAuxUv = (sync) => {
      const gpu = bridge.uploader.buffer.gpuBytes;
      const off = sync.drawSubmissions[0].byteOffset + TEX_OFFSETS.AUX_UV;
      return Array.from(new Float32Array(gpu.buffer, gpu.byteOffset + off, 4));
    };
    assert.deepEqual(readAuxUv(s1), [Math.fround(0.1), Math.fround(0.2), Math.fround(0.4), 0.5], `${mode}: explicit auxUv on GPU`);

    bridge.update(soa, withoutAux);
    const dirty = slotDirtyRanges(bridge, 't0');
    assert.ok(dirty.some(([s, e]) => s <= TEX_OFFSETS.AUX_UV && e >= TEX_OFFSETS.AUX_UV + 16), `${mode}: auxUv dirty marked when dropped`);
    const s2 = bridge.syncGpu();
    assert.ok(s2.uploadBytes > 0, `${mode}: dropping auxUv uploads bytes`);
    assert.deepEqual(readAuxUv(s2), [0, 0, 0, 0], `${mode}: stale auxUv cleared to 0 on GPU`);

    // Idle repeat with the dropped-auxUv spec stays 0B incremental.
    bridge.update(soa, withoutAux);
    assert.deepEqual(allDirtyRanges(bridge), [], `${mode}: idle tex frame after auxUv cleanup has 0 dirty bytes`);
    const s3 = bridge.syncGpu();
    assert.equal(s3.uploadBytes, 0, `${mode}: idle tex sync uploads 0B`);
  }
});

test('R5-2b: tex auxUv is cleared when the same slot switches from a vec instance (vec HR01 occupied bytes 112..128) to tex-b', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'n', x: 10, y: 20, w: 40, h: 30 }]);
  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 2, maxMergeGapBytes: 0, uploaderMergeGapBytes: 0 });
    bridge.update(soa, { n: { primKind: 'ring', radii: 12, insets: 4, colorRgba: RED } });
    bridge.syncGpu();

    bridge.update(soa, { n: { programFamily: 'tex-b', uvRect: [0, 0, 1, 1], colorRgba: [1, 1, 1, 1] } });
    const dirty = slotDirtyRanges(bridge, 'n');
    assert.ok(dirty.some(([s, e]) => s <= TEX_OFFSETS.AUX_UV && e >= TEX_OFFSETS.AUX_UV + 16), `${mode}: tex auxUv bytes marked dirty after vec->tex switch`);
    const sync = bridge.syncGpu();
    assert.ok(sync.uploadBytes > 0, `${mode}: vec->tex switch uploads bytes`);
    const gpu = bridge.uploader.buffer.gpuBytes;
    const off = sync.drawSubmissions[0].byteOffset + TEX_OFFSETS.AUX_UV;
    assert.deepEqual(Array.from(new Float32Array(gpu.buffer, gpu.byteOffset + off, 4)), [0, 0, 0, 0], `${mode}: vec HR bytes never leak into tex a_aux_uv`);
  }
});

test('R5-2c: explicit fields targeting tex AUX_UV are not clobbered by the default auxUv patch and cause no false dirty', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 't0', x: 7, y: 3, w: 20, h: 10 }]);
  const spec = { programFamily: 'tex-b', fields: [{ source: 'x', byteOffset: TEX_OFFSETS.AUX_UV }] };
  const patches = computeSoaFieldPatches(readKernelSoa(soa), 0, spec);
  const auxPatches = patches.filter((p) => p.byteOffset >= TEX_OFFSETS.AUX_UV && p.byteOffset < TEX_OFFSETS.AUX_UV + 16);
  assert.deepEqual(auxPatches, [
    { byteOffset: TEX_OFFSETS.AUX_UV, values: [7] },
    { byteOffset: TEX_OFFSETS.AUX_UV + 4, values: [0, 0, 0] },
  ], 'explicit field patch targets AUX_UV word 0; uncovered words 1..3 are zeroed without touching word 0');

  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 2, maxMergeGapBytes: 0 });
    bridge.update(soa, { t0: spec });
    const res = writeSoaBoxesToInstancePool(soa, { t0: spec }, { capacitySlots: 2 });
    assert.equal(res.poolF32[TEX_OFFSETS.AUX_UV / 4], 7, 'explicit auxiliary field written');
    bridge.syncGpu();
    bridge.update(soa, { t0: spec });
    assert.deepEqual(allDirtyRanges(bridge), [], `${mode}: explicit AUX_UV field unchanged -> no false dirty`);
  }
});

test('R5-3: duplicate nodeKey rows in scene-builder mode get distinct slots/ids and draw both rows like pool mode', () => {
  const boxes = {
    boxCount: 2,
    nodeKeys: ['a', 'a'],
    nodeIds: [1, 2],
    x: [0, 100],
    y: [0, 0],
    w: [10, 10],
    h: [10, 10],
    contentX: [0, 100],
    contentY: [0, 0],
    contentW: [10, 10],
    contentH: [10, 10],
  };
  const mapping = { a: { instanceSlot: 3, colorRgba: RED } };
  const results = {};
  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 4 });
    bridge.update(boxes, mapping);
    const frame = bridge.commitFrame();
    assert.equal(frame.stats.instanceCount, 2, `${mode}: both duplicate-key rows drawn`);
    assert.equal(new Set(frame.drawItems.map((it) => it.slotId)).size, 2, `${mode}: duplicate rows get distinct slotIds`);
    const sync = bridge.syncGpu({ planResult: frame });
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.deepEqual(sim.rects, [[0, 0, 10, 10], [100, 0, 10, 10]], `${mode}: both row rects drawn`);

    // Identical repeat keeps the same slot assignment and draw order.
    bridge.update(boxes, mapping);
    const frame2 = bridge.commitFrame();
    assert.deepEqual(
      frame2.drawItems.map((it) => it.slotId),
      frame.drawItems.map((it) => it.slotId),
      `${mode}: duplicate-key slots stable across identical frames`,
    );
    const pools = bridge.slotMap.get('a');
    assert.equal(typeof pools, 'number', `${mode}: slotMap keeps one entry per nodeKey`);
    results[mode] = { count: frame.stats.instanceCount, rects: sim.rects };

    // Shrinking to a single 'a' row still renders cleanly.
    const single = { ...boxes, boxCount: 1, nodeKeys: ['a'], nodeIds: [1], x: [10], y: [5], w: [20], h: [15], contentX: [10], contentY: [5], contentW: [20], contentH: [15] };
    bridge.update(single, mapping);
    const f3 = bridge.commitFrame();
    assert.equal(f3.stats.instanceCount, 1, `${mode}: single row after duplicate collapse drawn`);
    assert.equal(f3.overflowCount, 0, `${mode}: no phantom overflow after duplicate collapse`);
  }
  assert.deepEqual(results['scene-builder'], results.pool, 'duplicate nodeKey draw results match across modes');
});

test('R5-4: packedBaseByteOffset != 0 reports relative packedByteLength and uploads exactly the packed stream bytes', () => {
  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8, packedBaseByteOffset: 64, gpuByteOffset: 0 });
    const soa1 = makeSyntheticSoa([{ nodeKey: 'a', x: 1, y: 2, w: 10, h: 20 }]);
    bridge.update(soa1, { a: { colorRgba: RED } });
    const s1 = bridge.syncGpu();
    assert.equal(s1.packedByteLength, VEC_STRIDE, `${mode}: packedByteLength is relative to gpuByteOffset`);
    assert.equal(s1.uploadBytes, VEC_STRIDE, `${mode}: first frame uploads exactly one 208B instance`);
    assert.deepEqual(s1.ranges, [[0, VEC_STRIDE]], `${mode}: ranges start at gpuByteOffset`);
    assert.equal(s1.drawSubmissions[0].byteOffset, 0);
    const sim1 = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, s1.drawSubmissions);
    assert.deepEqual(sim1.rects, [[1, 2, 10, 20]]);

    const soa2 = makeSyntheticSoa([
      { nodeKey: 'a', x: 1, y: 2, w: 10, h: 20 },
      { nodeKey: 'b', x: 100, y: 2, w: 10, h: 20 },
    ]);
    bridge.update(soa2, { a: { colorRgba: RED }, b: { colorRgba: GREEN } });
    const s2 = bridge.syncGpu();
    assert.equal(s2.packedByteLength, 2 * VEC_STRIDE, `${mode}: relative packedByteLength for 2 instances`);
    const sim2 = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, s2.drawSubmissions);
    assert.deepEqual(sim2.rects, [[1, 2, 10, 20], [100, 2, 10, 20]], `${mode}: second frame draws both instances`);
    assert.deepEqual(sim2.colors, [RED, GREEN]);
  }

  // Mixed vec+tex packed stream with non-zero packedBaseByteOffset.
  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8, packedBaseByteOffset: 32, gpuByteOffset: 0 });
    const soa = makeSyntheticSoa([
      { nodeKey: 'v', x: 0, y: 0, w: 10, h: 10 },
      { nodeKey: 't', x: 50, y: 0, w: 20, h: 15 },
    ]);
    bridge.update(soa, {
      v: { programFamily: 'vec-a', colorRgba: RED },
      t: { programFamily: 'tex-b', uvRect: [0.25, 0.5, 0.25, 0.25], colorRgba: GREEN },
    });
    const sync = bridge.syncGpu();
    const total = VEC_STRIDE + TEX_STRIDE;
    assert.equal(sync.packedByteLength, total, `${mode}: mixed-stride relative packedByteLength ${total}`);
    assert.equal(sync.uploadBytes, total, `${mode}: mixed-stride first upload is exactly ${total}B`);
    assert.deepEqual(sync.ranges, [[0, total]]);
    assert.equal(sync.drawSubmissions[0].byteOffset, 0);
    assert.equal(sync.drawSubmissions[1].byteOffset, VEC_STRIDE);
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.deepEqual(sim.rects, [[0, 0, 10, 10], [50, 0, 20, 15]]);
    assert.deepEqual(sim.instances[1].uvRect, [0.25, 0.5, 0.25, 0.25]);
  }
});

test('R5-5: syncGpu/update cullMargin forwarding matches commitFrame culling in both modes', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'x', x: -20, y: 0, w: 10, h: 10 }]);
  const viewport = { x: 0, y: 0, width: 100, height: 100 };
  for (const mode of ['pool', 'scene-builder']) {
    const countOf = (sync) => sync.drawSubmissions.reduce((acc, d) => acc + d.count, 0);

    // commitFrame reference.
    const bRef = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 4 });
    bRef.update(soa, { x: {} });
    const refInside = bRef.commitFrame({ viewport, cull: true, cullMargin: 25 });
    const bRef2 = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 4 });
    bRef2.update(soa, { x: {} });
    const refOutside = bRef2.commitFrame({ viewport, cull: true, cullMargin: 5 });
    assert.equal(refInside.stats.instanceCount, 1, `${mode}: [0,0,160,60] inside 25px margin`);
    assert.equal(refOutside.stats.instanceCount, 0, `${mode}: outside 5px margin`);

    // syncGpu forwards cullMargin into the rebuilt plan.
    const bSync = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 4 });
    bSync.update(soa, { x: {} });
    const sInside = bSync.syncGpu({ viewport, cull: true, cullMargin: 25 });
    assert.equal(countOf(sInside), 1, `${mode}: syncGpu cullMargin 25 draws the item`);
    const sOutside = bSync.syncGpu({ viewport, cull: true, cullMargin: 5 });
    assert.equal(countOf(sOutside), 0, `${mode}: syncGpu cullMargin 5 culls the item`);

    // scene-builder update() forwards cullMargin into its committed plan.
    const bUpd = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 4 });
    bUpd.update(soa, { x: {} }, { viewport, cull: true, cullMargin: 25 });
    const sUpd = bUpd.syncGpu();
    assert.equal(countOf(sUpd), 1, `${mode}: update cullMargin 25 honored by following syncGpu`);
  }
});

test('R5-6: stale planResult mapping uses the plan result slot map consistently in fixed-slot and packed models', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 10, h: 10 },
    { nodeKey: 'b', x: 20, y: 0, w: 10, h: 10 },
  ]);
  const mapA = { a: { instanceSlot: 0, slotId: 5, colorRgba: RED }, b: { instanceSlot: 1, slotId: 6, colorRgba: GREEN } };
  const mapB = { a: { instanceSlot: 3, slotId: 5, colorRgba: BLUE }, b: { instanceSlot: 4, slotId: 6, colorRgba: YELLOW } };

  for (const model of ['fixed-slot', 'packed']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode: 'pool', capacitySlots: 8, model });
    bridge.update(soa, mapA);
    const frameA = bridge.commitFrame();
    bridge.update(soa, mapB);
    const sync = bridge.syncGpu({ planResult: frameA });
    if (model === 'fixed-slot') {
      assert.deepEqual(
        sync.drawSubmissions.map((d) => d.byteOffset),
        [0],
        'fixed-slot draw offset follows planResult slotRange (slots 5,6 map to pool slots 0,1 in frameA)',
      );
    }
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.deepEqual(sim.colors, [RED, GREEN], `${model}: stale planResult renders frameA data, not mapB slots`);
    assert.deepEqual(sim.rects, [[0, 0, 10, 10], [20, 0, 10, 10]]);
  }
});

test('R5-7: writeSoaBoxesToInstancePool handles patch value arrays larger than the 16-float scratch buffer', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 't0', x: 10, y: 20, w: 40, h: 30 }]);
  const auxUv = Array.from({ length: 20 }, (_, i) => (i + 1) / 20);
  const res = writeSoaBoxesToInstancePool(soa, {
    t0: { programFamily: 'tex-b', stride: 256, auxUv },
  }, { slotSpan: 256, capacitySlots: 2 });
  const startFloat = TEX_OFFSETS.AUX_UV / 4;
  for (let i = 0; i < auxUv.length; i += 1) {
    assert.equal(res.poolF32[startFloat + i], Math.fround(auxUv[i]), `auxUv[${i}] written without scratch overflow`);
  }

  // Vec spec with an oversized matrixLinear array (20 floats @ MAT_LINEAR) no longer throws in pool mode.
  const vecSoa = makeSyntheticSoa([{ nodeKey: 'v0', x: 0, y: 0, w: 10, h: 10 }]);
  const matrixLinear = Array.from({ length: 20 }, (_, i) => i + 1);
  const vecRes = writeSoaBoxesToInstancePool(vecSoa, { v0: { matrixLinear } }, { capacitySlots: 2 });
  const matStart = VEC_OFFSETS.MAT_LINEAR / 4;
  for (let i = 0; i < 4; i += 1) {
    assert.equal(vecRes.poolF32[matStart + i], Math.fround(matrixLinear[i]), `matrixLinear[${i}] written`);
  }
});

test('R5-8: reserved programKind 4..7 round-trip through programFamilyName, unpackBatchKey and normalizeBatchKey', () => {
  for (let kind = 4; kind <= 7; kind += 1) {
    const name = programFamilyName(kind);
    assert.equal(name, `kind-${kind}`);
    assert.equal(normalizeProgramKind(name), kind, `normalizeProgramKind('${name}')`);
    const packed = packBatchKey({ programKind: kind });
    const unpacked = unpackBatchKey(packed);
    assert.equal(unpacked.programFamily, name);
    const normalized = normalizeBatchKey(unpacked);
    assert.equal(normalized.programKind, kind);
    assert.equal(normalizeBatchKey({ programFamily: name }).programKind, kind);
    assert.deepEqual(packBatchKey(normalized), packed, `kind ${kind} pack/unpack/normalize round-trip`);
  }
  assert.throws(() => normalizeBatchKey({ programFamily: 'kind-4', programKind: 5 }), RangeError);
  assert.throws(() => normalizeProgramKind('kind-8'), RangeError);
  assert.throws(() => normalizeProgramKind('kind-3'), RangeError);
  assert.equal(TEX_STRIDE, 128);
});

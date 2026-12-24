import test from 'node:test';
import assert from 'node:assert/strict';
import { TEX_STRIDE, VEC_STRIDE } from '../../src/render-plan/order-ib.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createKernelSoaRenderBridge } from '../../src/render-plan/soa/index.mjs';
import {
  wasmBytes,
  createRecordingMockGL,
  simulateDrawArraysInstanced,
  makeSyntheticSoa,
  makeHudCardsDescriptor,
  cardStyle,
} from './test-utils.mjs';

const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const BLUE = [0, 0, 1, 1];

function assertSeqEq(actual, expected, label) {
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)), label);
}

function readTexUvViaAttribPointer(gpuBytes, drawSubmissions) {
  const out = [];
  for (const d of drawSubmissions) {
    assert.equal(d.programFamily, 'tex-b', `expected tex-b drawSubmission family, got ${d.programFamily}`);
    assert.equal(d.stride, TEX_STRIDE, `expected stride 128, got ${d.stride}`);
    for (let i = 0; i < d.count; i += 1) {
      const off = d.byteOffset + i * d.stride;
      const dv = new DataView(gpuBytes.buffer, gpuBytes.byteOffset + off, TEX_STRIDE);
      const f = (o) => dv.getFloat32(o, true);
      out.push({
        rectEdges: [f(0), f(4), f(8), f(12)],
        uvRect: [f(16), f(20), f(24), f(28)],
      });
    }
  }
  return out;
}

test('R4 P1-1: cycling model packed -> fixed-slot -> packed with zero scene change uploads on every switch (>0B) and draws exact rects/colors; same-model repeat uploads 0B', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 40, h: 40 },
    { nodeKey: 'b', x: 100, y: 0, w: 40, h: 40 },
  ]);
  const mapping = {
    a: { instanceSlot: 3, colorRgba: RED },
    b: { instanceSlot: 1, colorRgba: GREEN },
  };

  for (const mode of ['pool', 'scene-builder']) {
    // Default packed bridge cycling 3 rounds.
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 8 });
    bridge.update(soa, mapping);

    let prevModel = null;
    const sequence = ['packed', 'fixed-slot', 'packed', 'fixed-slot', 'packed', 'fixed-slot', 'packed'];
    let switchUploadCount = 0;
    for (let i = 0; i < sequence.length; i += 1) {
      const model = sequence[i];
      const sync = model === 'packed' ? bridge.syncGpu() : bridge.syncGpu({ model: 'fixed-slot' });
      if (prevModel !== null && prevModel !== model) {
        assert.ok(sync.uploadBytes > 0, `${mode} step ${i} switch to ${model}: uploadBytes must be > 0 after model switch (got ${sync.uploadBytes})`);
        switchUploadCount += 1;
      }
      const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
      assert.equal(sim.instances.length, 2, `${mode} step ${i} ${model}: 2 instances drawn`);
      assertSeqEq(sim.rects, [[0, 0, 40, 40], [100, 0, 40, 40]], `${mode} step ${i} ${model}: rects correct`);
      assertSeqEq(sim.colors, [RED, GREEN], `${mode} step ${i} ${model}: colors RED then GREEN`);
      prevModel = model;
    }
    assert.ok(switchUploadCount >= 6, `${mode}: at least 6 model switches re-uploaded bytes`);

    // Same-model consecutive repeat (unchanged scene) keeps incremental 0B upload optimization.
    bridge.syncGpu(); // ensure packed active
    const repeatPacked1 = bridge.syncGpu();
    assert.equal(repeatPacked1.uploadBytes, 0, `${mode}: unchanged packed repeat uploads 0B`);
    assert.equal(repeatPacked1.bufferSubDataCalls, 0);
    const fixed1 = bridge.syncGpu({ model: 'fixed-slot' });
    assert.ok(fixed1.uploadBytes > 0);
    const repeatFixed1 = bridge.syncGpu({ model: 'fixed-slot' });
    assert.equal(repeatFixed1.uploadBytes, 0, `${mode}: unchanged fixed-slot repeat uploads 0B`);
    assert.equal(repeatFixed1.bufferSubDataCalls, 0);

    // Reverse direction: constructor model 'fixed-slot' -> packed -> fixed-slot (slots 0 and 3 with RED/BLUE).
    const reverseBridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, model: 'fixed-slot', capacitySlots: 8 });
    const mapRev = {
      a: { instanceSlot: 0, colorRgba: RED },
      b: { instanceSlot: 3, colorRgba: BLUE },
    };
    reverseBridge.update(soa, mapRev);
    const models = [undefined, 'packed', undefined, 'packed', undefined];
    const expectedModels = ['fixed-slot', 'packed', 'fixed-slot', 'packed', 'fixed-slot'];
    for (let i = 0; i < models.length; i += 1) {
      const s = reverseBridge.syncGpu(models[i] ? { model: models[i] } : {});
      const sim = simulateDrawArraysInstanced(reverseBridge.uploader.buffer.gpuBytes, s.drawSubmissions);
      assertSeqEq(sim.rects, [[0, 0, 40, 40], [100, 0, 40, 40]], `${mode} reverse step ${i} (${expectedModels[i]}): rects exact`);
      assertSeqEq(sim.colors, [RED, BLUE], `${mode} reverse step ${i} (${expectedModels[i]}): colors RED then BLUE, no slot-swap artifacts`);
      if (i > 0) assert.ok(s.uploadBytes > 0, `${mode} reverse step ${i}: switching model uploads > 0 bytes`);
    }
  }
});

test('R4 P1-2: primKind glyph / text / image auto-select tex-b without programFamily and work with explicit tex-b (GPU uvRect exact, never throws)', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'g0', x: 10, y: 20, w: 30, h: 20 },
    { nodeKey: 'g1', x: 60, y: 20, w: 30, h: 20 },
  ]);

  for (const primKind of ['glyph', 'text', 'image']) {
    for (const explicitFamily of [undefined, 'tex-b']) {
      for (const mode of ['pool', 'scene-builder']) {
        const gl = createRecordingMockGL();
        const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
        const mapping = {
          g0: { primKind, uvRect: [0.1, 0.2, 0.3, 0.4], texWidth: 100, texHeight: 200, textureSet: 3 },
          g1: { primKind, uvRect: [0.5, 0.25, 0.125, 0.125], textureSet: 3 },
          ...(explicitFamily ? {} : {}),
        };
        if (explicitFamily) {
          mapping.g0.programFamily = explicitFamily;
          mapping.g1.programFamily = explicitFamily;
        }

        // Full sequence update -> commitFrame -> syncGpu must never throw.
        bridge.update(soa, mapping);
        const frame = bridge.commitFrame();
        assert.equal(frame.drawCalls, 1, `${primKind}/${explicitFamily}/${mode}: 1 tex-b batch`);
        assert.equal(frame.plan.commands[0].programFamily, 'tex-b', `${primKind}/${explicitFamily}/${mode}: family resolved to tex-b`);
        assert.equal(frame.plan.commands[0].items[0].primitiveKind === 'glyph' || frame.plan.commands[0].items[0].primitiveKind === 'image', true);
        assert.equal(frame.ib.runs[0].stride, TEX_STRIDE, `${primKind}/${explicitFamily}/${mode}: ib run stride 128`);

        const sync = bridge.syncGpu({ planResult: frame });
        assert.equal(sync.drawSubmissions[0].stride, TEX_STRIDE);
        assert.equal(sync.drawSubmissions[0].byteLength, 2 * TEX_STRIDE);

        const read = readTexUvViaAttribPointer(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
        assert.equal(read.length, 2);
        const f32 = (arr) => arr.map((v) => Math.fround(v));
        assert.deepEqual(read[0].uvRect, f32([0.1, 0.2, 0.3, 0.4]), `${primKind}/${explicitFamily}/${mode}: g0 uvRect exact on GPU`);
        assert.deepEqual(read[1].uvRect, f32([0.5, 0.25, 0.125, 0.125]), `${primKind}/${explicitFamily}/${mode}: g1 uvRect exact on GPU`);
        assert.deepEqual(read[0].rectEdges, [10, 20, 40, 40]);
        assert.deepEqual(read[1].rectEdges, [60, 20, 90, 40]);
      }
    }
  }

  // Negative controls: genuinely unknown primKind still throws RangeError when resolved to vec-a (both via bridge and pool writer).
  const badSoa = makeSyntheticSoa([{ nodeKey: 'bad', x: 0, y: 0, w: 10, h: 10 }]);
  for (const badKind of ['banana', 'totally-unknown-kind']) {
    for (const mode of ['pool', 'scene-builder']) {
      const bridge = createKernelSoaRenderBridge({ mode, capacitySlots: 8 });
      assert.throws(() => bridge.update(badSoa, { bad: { primKind: badKind } }), RangeError, `unknown primKind '${badKind}' on vec-a throws RangeError (${mode})`);
      const bridgeCommit = createKernelSoaRenderBridge({ mode, capacitySlots: 8 });
      assert.throws(() => bridgeCommit.commitFrame({ boxesSoA: badSoa, mapping: { bad: { primKind: badKind } } }), RangeError, `unknown primKind '${badKind}' on commitFrame throws RangeError (${mode})`);
    }
  }
});

test('R4 small items (1) overflowKeys exposed on scene-builder & pool frames/sync with matching lengths', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 10, h: 10 },
    { nodeKey: 'b', x: 20, y: 0, w: 10, h: 10 },
    { nodeKey: 'c', x: 40, y: 0, w: 10, h: 10 },
    { nodeKey: 'd', x: 60, y: 0, w: 10, h: 10 },
  ]);
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ mode, capacitySlots: 2, gl: createRecordingMockGL() });
    bridge.update(soa, { a: { instanceSlot: 0 }, b: { instanceSlot: 1 }, c: { instanceSlot: 2 }, d: { instanceSlot: 3 } });
    const frame = bridge.commitFrame();
    assert.ok(Array.isArray(frame.overflowKeys), `${mode}: frame.overflowKeys is an array`);
    assert.equal(frame.overflowKeys.length, frame.overflowCount, `${mode}: overflowKeys.length === overflowCount`);
    assert.equal(frame.overflowKeys.length, 2);

    const sync = bridge.syncGpu({ planResult: frame });
    assert.ok(Array.isArray(sync.overflowKeys));
    assert.equal(sync.overflowKeys.length, sync.overflowCount);

    // Grow or no overflow -> overflowKeys is [].
    bridge.overflowPolicy = 'grow';
    bridge.update(soa, { a: { instanceSlot: 0 }, b: { instanceSlot: 1 }, c: { instanceSlot: 2 }, d: { instanceSlot: 3 } });
    const fGrow = bridge.commitFrame();
    assert.deepEqual(fGrow.overflowKeys, []);
    assert.equal(fGrow.overflowCount, 0);
  }
});

test('R4 small items (2) update({ programFamily, columns }) followed by parameterless commitFrame()/syncGpu() keeps tex-b layout consistent', () => {
  const columns = { nodeId: 0, x: 1, y: 2, w: 3, h: 4, baselineY: 5, contentX: 1, contentY: 2, contentW: 3, contentH: 4 };
  // stride = 6 custom interleaved SoA
  const raw = new Float32Array([
    1, 10, 20, 30, 40, 0,
    2, 100, 20, 30, 40, 0,
  ]);
  const soaInput = { boxCount: 2, stride: 6, nodeIds: new Uint32Array([1, 2]), nodeKeys: ['t0', 't1'], raw };
  const mapping = {
    t0: { uvRect: [0.125, 0.25, 0.5, 0.25] },
    t1: { uvRect: [0.625, 0.5, 0.25, 0.25] },
  };

  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 8 });
    bridge.update(soaInput, mapping, { programFamily: 'tex-b', columns });
    // Parameterless commitFrame() after parameterful update must use tex-b plan and same columns.
    const frame = bridge.commitFrame();
    assert.equal(frame.plan.commands[0].programFamily, 'tex-b', `${mode}: parameterless commitFrame inherits tex-b from update`);
    assert.equal(frame.ib.runs[0].stride, TEX_STRIDE);
    assert.deepEqual(frame.drawItems[0].rect, [10, 20, 30, 40], `${mode}: parameterless commitFrame inherits custom columns from update`);

    // Fresh bridge: update({ programFamily }) directly followed by parameterless syncGpu() (no commitFrame in between).
    const bridge2 = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 8 });
    bridge2.update(soaInput, mapping, { programFamily: 'tex-b', columns });
    const sync = bridge2.syncGpu();
    const read = readTexUvViaAttribPointer(bridge2.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(read.length, 2);
    assert.deepEqual(read[0].uvRect, [Math.fround(0.125), 0.25, 0.5, 0.25], `${mode}: parameterless syncGpu draws tex-b uvRect[0]`);
    assert.deepEqual(read[1].uvRect, [Math.fround(0.625), 0.5, 0.25, Math.fround(0.25)], `${mode}: parameterless syncGpu draws tex-b uvRect[1]`);
    assert.deepEqual(read[0].rectEdges, [10, 20, 40, 60], `${mode}: rect edges from custom columns on GPU`);

    // Explicit programFamily on commitFrame still has highest priority (switch back to vec-a cleanly).
    const fVec = bridge2.commitFrame({ programFamily: 'vec-a' });
    assert.equal(fVec.plan.commands[0].programFamily, 'vec-a');
  }
});

test('Keep bright evidence: real M71 kernel L1 incremental — unchanged frame 0B upload, single-card width delta uploads only that card with rect match <1e-4', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('l1-keep', makeHudCardsDescriptor());
  const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), capacitySlots: 32, maxMergeGapBytes: 0 });
  const mapping = {
    hud: { instanceSlot: 0 },
    card0: { instanceSlot: 1, colorRgba: RED },
    card1: { instanceSlot: 2, colorRgba: GREEN },
    card2: { instanceSlot: 3, colorRgba: BLUE },
    card3: { instanceSlot: 4, colorRgba: [1, 1, 0, 1] },
    card4: { instanceSlot: 5, colorRgba: [1, 0, 1, 1] },
  };
  bridge.update(mount.boxesSoA, mapping);
  bridge.markAllDirty();
  bridge.syncGpu();
  // Unchanged frame: parameterless syncGpu uploads 0B.
  const idleSync = bridge.syncGpu();
  assert.equal(idleSync.uploadBytes, 0, 'unchanged frame uploads 0B');
  assert.equal(idleSync.bufferSubDataCalls, 0);

  const delta = session.updateDelta('l1-keep', { nodes: [{ key: 'card2', style: cardStyle(137) }] });
  bridge.update(delta.boxesSoA, mapping);
  const sync = bridge.syncGpu();
  assert.ok(sync.uploadBytes > 0 && sync.uploadBytes <= 16, `single-card change uploads tiny byte count (${sync.uploadBytes}B)`);
  const s = delta.boxesSoA;
  const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
  assert.equal(sim.instances.length, 6);
  for (const [idx, key] of ['hud', 'card0', 'card1', 'card2', 'card3', 'card4'].entries()) {
    const i = s.nodeKeys.indexOf(key);
    const r = sim.rects[idx];
    assert.ok(Math.abs(r[0] - s.x[i]) < 1e-4 && Math.abs(r[1] - s.y[i]) < 1e-4
      && Math.abs(r[2] - s.w[i]) < 1e-4 && Math.abs(r[3] - s.h[i]) < 1e-4, `drawn rect ${idx} (${key}) matches kernel SoA <1e-4`);
  }
  assert.ok(VEC_STRIDE === 208);
  session.disposeAll();
});

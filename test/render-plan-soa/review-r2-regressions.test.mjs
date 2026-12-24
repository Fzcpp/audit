import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { VEC_STRIDE, TEX_STRIDE } from '../../src/render-plan/order-ib.mjs';
import { createNumericClipInterner } from '../../src/scene-assembler/scene-builder.mjs';
import {
  createKernelSoaRenderBridge,
  buildDrawPlanFromSoa,
  writeSoaBoxesToInstancePool,
  computeSoaFieldPatches,
  readKernelSoa,
} from '../../src/render-plan/soa/index.mjs';
import {
  createRecordingMockGL,
  simulateDrawArraysInstanced,
  makeSyntheticSoa,
  createLcg,
} from './test-utils.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const BLUE = [0, 0, 1, 1];
const YELLOW = [1, 1, 0, 1];

// vertexAttribPointer-style GPU attribute simulator (exact WebGL2 semantics):
// per run draw, bind ARRAY_BUFFER, call vertexAttribPointer(loc, 4, FLOAT, false, run.stride, byteOffset + attrOffset),
// and read attribute i of instance j at byteOffset + attrOffset + j*stride from GPU backing store.
function readWithVertexAttribPointer(gpuBytes, drawSubmissions) {
  const out = [];
  const perRun = [];
  for (let r = 0; r < drawSubmissions.length; r += 1) {
    const d = drawSubmissions[r];
    const isTex = d.programFamily === 'tex-b' || d.programFamily === 'clip-text-b';
    const stride = d.stride; // exact run stride passed to vertexAttribPointer
    const base = d.byteOffset; // per-run pointer base offset
    const runInsts = [];
    for (let j = 0; j < d.count; j += 1) {
      const instByte = base + j * stride;
      const dv = new DataView(gpuBytes.buffer, gpuBytes.byteOffset + instByte, stride);
      const f = (off) => dv.getFloat32(off, true);
      const x0 = f(0);
      const y0 = f(4);
      const x1 = f(8);
      const y1 = f(12);
      const rec = {
        runIndex: r,
        indexInRun: j,
        byteOffset: instByte,
        strideUsed: stride,
        rectEdges: [x0, y0, x1, y1],
        rectWH: [x0, y0, x1 - x0, y1 - y0],
        programFamily: d.programFamily,
        textureSet: d.textureSet,
      };
      if (isTex) {
        // TexInstance attributes per prototypes/text-batch/renderer.mjs:
        // loc1 a_rect@0, loc2 a_uv_rect@16, loc3 a_clamp@32, loc4 a_tint@48, loc5 a_mat_linear@64, loc6 a_mat_t_opacity_texmode@80, loc7 a_param@96, loc8 a_aux_uv@112
        assert.equal(stride, TEX_STRIDE, `tex run stride must be TEX_STRIDE (128), got ${stride}`);
        rec.uvRect = [f(16), f(20), f(24), f(28)];
        rec.clamp = [f(32), f(36), f(40), f(44)];
        rec.tint = [f(48), f(52), f(56), f(60)];
        rec.matLinear = [f(64), f(68), f(72), f(76)];
        rec.cx = f(80);
        rec.cy = f(84);
        rec.opacity = f(88);
        rec.texModeParam = f(92);
        rec.texLayer = f(96);
        rec.filterParamRow = f(100);
      } else {
        // VecInstance attributes per prototypes/batch/shader-source.mjs:
        // loc1 a_rect@0, loc2 a_mat_linear@16, loc3 a_mat_t_opacity_prim@32, loc4 a_color@48
        assert.equal(stride, VEC_STRIDE, `vec run stride must be VEC_STRIDE (208), got ${stride}`);
        rec.matLinear = [f(16), f(20), f(24), f(28)];
        rec.cx = f(32);
        rec.cy = f(36);
        rec.opacity = f(40);
        rec.primParam = f(44);
        rec.primMode = f(44) % 256;
        rec.color = [f(48), f(52), f(56), f(60)];
      }
      // Screen corners under shader q = A*p + C:
      const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([px, py]) => [
        rec.matLinear[0] * px + rec.matLinear[2] * py + rec.cx,
        rec.matLinear[1] * px + rec.matLinear[3] * py + rec.cy,
      ]);
      const minX = Math.min(...corners.map((c) => c[0]));
      const maxX = Math.max(...corners.map((c) => c[0]));
      const minY = Math.min(...corners.map((c) => c[1]));
      const maxY = Math.max(...corners.map((c) => c[1]));
      rec.screenRect = [minX, minY, maxX - minX, maxY - minY];
      runInsts.push(rec);
      out.push(rec);
    }
    perRun.push(runInsts);
  }
  return { instances: out, perRun };
}

test('R2 P1-1 (a): scene-builder mode item zIndex/zClass/primitiveKind/primMode are never baked from first template; match pool mode', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'r', x: 0, y: 0, w: 50, h: 50 },
    { nodeKey: 'ring', x: 60, y: 0, w: 50, h: 50 },
    { nodeKey: 'g', x: 120, y: 0, w: 50, h: 50 },
  ]);
  const mapping = {
    r: { primKind: 'fill', zIndex: 10, colorRgba: RED, positioned: true },
    ring: { primKind: 'ring', zIndex: 5, colorRgba: GREEN, positioned: true },
    g: { primKind: 'gradient', zIndex: -3, colorRgba: BLUE, positioned: true },
  };

  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 8 });
    bridge.update(soa, mapping);
    const frame = bridge.commitFrame();
    const cmds = frame.plan.commands.filter((c) => c.kind !== 'barrier');
    const drawnMeta = cmds.flatMap((c) => c.items.map((it) => ({
      nodeKey: it.nodeKey,
      prim: it.primitiveKind,
      primMode: it.primMode,
      zIndex: it.zIndex,
    })));
    assert.deepEqual(drawnMeta, [
      { nodeKey: 'g', prim: 'gradient', primMode: 2, zIndex: -3 },
      { nodeKey: 'ring', prim: 'ring', primMode: 1, zIndex: 5 },
      { nodeKey: 'r', prim: 'fill', primMode: 0, zIndex: 10 },
    ], `${mode}: draw plan items carry per-instance primitiveKind/primMode/zIndex`);

    const sync = bridge.syncGpu({ planResult: frame });
    const gpu = readWithVertexAttribPointer(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.deepEqual(gpu.instances.map((i) => i.primMode), [2, 1, 0], `${mode}: GPU primMode matches primKind`);
  }

  // zIndex change on clipSetId-separated nodes updates draw item z values and order identically to pool.
  const soa2 = makeSyntheticSoa([
    { nodeKey: 'A', x: 0, y: 0, w: 40, h: 40 },
    { nodeKey: 'B', x: 50, y: 0, w: 40, h: 40 },
  ]);
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ mode, capacitySlots: 8 });
    bridge.update(soa2, { A: { clipSetId: 1, zIndex: 5 }, B: { clipSetId: 2, zIndex: 9 } });
    bridge.commitFrame();
    bridge.update(soa2, { A: { clipSetId: 1, zIndex: 10 }, B: { clipSetId: 2, zIndex: 6 } });
    const f = bridge.commitFrame();
    const zs = f.plan.commands.filter((c) => c.kind !== 'barrier').flatMap((c) => c.items.map((it) => it.zIndex));
    const keys = f.plan.commands.filter((c) => c.kind !== 'barrier').flatMap((c) => c.items.map((it) => it.nodeKey));
    assert.deepEqual(zs, [6, 10], `${mode}: updated zIndex values [6,10] not stale [9,5]`);
    assert.deepEqual(keys, ['B', 'A'], `${mode}: zIndex update changes draw order to [B, A]`);
  }
});

test('R2 P1-1 (b): historical insertion order does not affect SoA tree-order tie-break (B frame 1 then [A,B] frame 2 -> [RED, GREEN])', () => {
  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    const soaBOnly = makeSyntheticSoa([{ nodeKey: 'B', x: 100, y: 0, w: 40, h: 40 }]);
    bridge.update(soaBOnly, { B: { zIndex: 0, colorRgba: GREEN } });
    bridge.syncGpu();

    const soaAB = makeSyntheticSoa([
      { nodeKey: 'A', x: 0, y: 0, w: 40, h: 40 },
      { nodeKey: 'B', x: 100, y: 0, w: 40, h: 40 },
    ]);
    bridge.update(soaAB, { A: { zIndex: 0, colorRgba: RED }, B: { zIndex: 0, colorRgba: GREEN } });
    const sync = bridge.syncGpu();
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.colors.length, 2, `${mode}: 2 visible instances drawn`);
    assert.deepEqual(sim.colors[0], RED, `${mode}: A red drawn first (SoA order, not insertion history)`);
    assert.deepEqual(sim.colors[1], GREEN, `${mode}: B green drawn second`);

    // Flow vs positioned z phase test from review: n1(z=-1, flow), n2(z=1, flow), z0(z=0, positioned).
  }
  const soaPhase = makeSyntheticSoa([
    { nodeKey: 'n1', x: 0, y: 0, w: 30, h: 30 },
    { nodeKey: 'n2', x: 40, y: 0, w: 30, h: 30 },
    { nodeKey: 'z0', x: 80, y: 0, w: 30, h: 30 },
  ]);
  const mapPhase = {
    n1: { zIndex: -1, positioned: false, colorRgba: RED },
    n2: { zIndex: 1, positioned: false, colorRgba: GREEN },
    z0: { zIndex: 0, positioned: true, colorRgba: BLUE },
  };
  const drawnKeys = [];
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ mode, capacitySlots: 8 });
    bridge.update(soaPhase, mapPhase);
    const f = bridge.commitFrame();
    const keys = f.plan.commands.filter((c) => c.kind !== 'barrier').flatMap((c) => c.items.map((it) => it.nodeKey));
    const zs = f.plan.commands.filter((c) => c.kind !== 'barrier').flatMap((c) => c.items.map((it) => it.zIndex));
    drawnKeys.push(keys);
    assert.deepEqual(zs, [-1, 1, 0], `${mode}: item z values [-1, 1, 0] not baked`);
  }
  assert.deepEqual(drawnKeys[0], drawnKeys[1], 'flow vs positioned phase order identical across modes');
});

test('R2 P1-1 (b-hard): 300 randomized multi-frame zIndex/positioned permutations with random historical insertion order — 300/300 pool vs scene-builder GPU draw sequences identical', () => {
  const rand = createLcg(0x9e3779b9);
  let mismatches = 0;

  for (let trial = 0; trial < 300; trial += 1) {
    // Random pool of 4 node names and random permutation of initial historical insertion order.
    const names = ['n0', 'n1', 'n2', 'n3'];
    for (let i = names.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [names[i], names[j]] = [names[j], names[i]];
    }

    const bp = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode: 'pool', capacitySlots: 8 });
    const bs = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode: 'scene-builder', capacitySlots: 8 });

    // Warm up historical insertion history on scene-builder with a subset in shuffled order.
    const warmCount = 1 + Math.floor(rand() * 3);
    const warmSoa = makeSyntheticSoa(names.slice(0, warmCount).map((k, idx) => ({ nodeKey: k, x: idx * 60, y: 10, w: 40, h: 30 })));
    const warmMap = {};
    for (const k of names.slice(0, warmCount)) warmMap[k] = { zIndex: Math.floor(rand() * 7) - 3, positioned: rand() > 0.5 };
    bs.update(warmSoa, warmMap);
    bs.commitFrame();

    // Current frame SoA in random order [permutation of 4 keys], plus fresh random zIndex/positioned per node.
    const frameNames = names.slice();
    for (let i = frameNames.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [frameNames[i], frameNames[j]] = [frameNames[j], frameNames[i]];
    }
    const soa = makeSyntheticSoa(frameNames.map((k, idx) => ({
      nodeKey: k,
      x: idx * 55 + 3,
      y: 20 + idx * 7,
      w: 30 + idx * 3,
      h: 25,
    })));
    const colors = { n0: RED, n1: GREEN, n2: BLUE, n3: YELLOW };
    const map = {};
    for (const k of frameNames) {
      // Mix zIndex across negative / zero / positive buckets to exercise tie-breaks on flow and positioned.
      const zChoices = [-2, -1, 0, 0, 1, 3];
      map[k] = {
        zIndex: zChoices[Math.floor(rand() * zChoices.length)],
        positioned: rand() > 0.5,
        colorRgba: colors[k],
      };
    }

    bp.update(soa, map);
    const sp = bp.syncGpu();
    const simP = simulateDrawArraysInstanced(bp.uploader.buffer.gpuBytes, sp.drawSubmissions);

    bs.update(soa, map);
    const ss = bs.syncGpu();
    const simS = simulateDrawArraysInstanced(bs.uploader.buffer.gpuBytes, ss.drawSubmissions);

    // Compare color sequence AND rect sequence AND per-run grouping between both modes' GPU execution.
    const keyOf = (inst) => {
      // Recover nodeKey from matching SoA rect (exact geometry).
      const r = inst.screenRect;
      const i = soa.x.length ? [0, 1, 2, 3].find((k) => Math.abs(soa.x[k] - r[0]) < 1e-4 && Math.abs(soa.y[k] - r[1]) < 1e-4) : -1;
      return frameNames[i];
    };
    const keysP = simP.instances.map(keyOf);
    const keysS = simS.instances.map(keyOf);
    const runsP = sp.drawSubmissions.map((d, i) => ({ key: d.batchKeyWords.join(','), keys: simP.byDraw[i].instances.map(keyOf) }));
    const runsS = ss.drawSubmissions.map((d, i) => ({ key: d.batchKeyWords.join(','), keys: simS.byDraw[i].instances.map(keyOf) }));

    const same = JSON.stringify(keysP) === JSON.stringify(keysS)
      && JSON.stringify(simP.colors) === JSON.stringify(simS.colors)
      && JSON.stringify(runsP) === JSON.stringify(runsS);
    if (!same) {
      mismatches += 1;
      if (mismatches <= 3) {
        console.error(`Mismatch trial ${trial}: keysP=${JSON.stringify(keysP)} keysS=${JSON.stringify(keysS)} runsP=${JSON.stringify(runsP)} runsS=${JSON.stringify(runsS)}`);
      }
    }

    // Also run a second in-place zIndex mutation on the SAME frame to exercise tie-break under zIndex update.
    for (const k of frameNames) {
      map[k] = { ...map[k], zIndex: Math.floor(rand() * 9) - 4 };
    }
    bp.update(soa, map);
    const sp2 = bp.syncGpu();
    const simP2 = simulateDrawArraysInstanced(bp.uploader.buffer.gpuBytes, sp2.drawSubmissions);
    bs.update(soa, map);
    const ss2 = bs.syncGpu();
    const simS2 = simulateDrawArraysInstanced(bs.uploader.buffer.gpuBytes, ss2.drawSubmissions);
    const keysP2 = simP2.instances.map(keyOf);
    const keysS2 = simS2.instances.map(keyOf);
    if (JSON.stringify(keysP2) !== JSON.stringify(keysS2) || JSON.stringify(simP2.colors) !== JSON.stringify(simS2.colors)) {
      mismatches += 1;
    }
  }

  assert.equal(mismatches, 0, `300 random cases (600 frames checked) must have 0 draw-sequence mismatches, got ${mismatches}`);
});

test('R2 P1-1 (c): viewport culling uses real SoA rects identically in pool and scene-builder modes', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'inside', x: 20, y: 20, w: 30, h: 30 },   // fully inside viewport [10..60, 10..60]
    { nodeKey: 'outside', x: -100, y: -100, w: 10, h: 10 }, // far outside
    { nodeKey: 'edge', x: 55, y: 55, w: 30, h: 30 },      // overlaps [10..60]
  ]);
  const mapping = {
    inside: { colorRgba: RED },
    outside: { colorRgba: GREEN },
    edge: { colorRgba: BLUE },
  };
  const viewport = { x: 10, y: 10, width: 50, height: 50 };

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    bridge.update(soa, mapping);
    const frame = bridge.commitFrame({ viewport, cull: true });
    assert.equal(frame.stats.instanceCount, 2, `${mode}: inside + edge (2) drawn`);
    assert.equal(frame.stats.culledOutsideViewportCount, 1, `${mode}: outside box culled by viewport`);
    assert.equal(frame.stats.culledCount, 1);

    const sync = bridge.syncGpu({ planResult: frame });
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.instances.length, 2, `${mode}: GPU draws 2 non-culled instances`);
    assertColorMatch(sim.instances[0].color, RED, `${mode} inside drawn`);
    assertColorMatch(sim.instances[1].color, BLUE, `${mode} edge drawn`);
  }

  // Single inside box case from review report: instanceCount === 1 in both modes.
  const oneSoa = makeSyntheticSoa([{ nodeKey: 'solo', x: 20, y: 20, w: 30, h: 30 }]);
  const counts = [];
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ mode, capacitySlots: 8 });
    bridge.update(oneSoa, { solo: { colorRgba: RED } });
    const f = bridge.commitFrame({ viewport, cull: true });
    assert.equal(f.stats.instanceCount, 1, `${mode}: solo inside box must NOT be culled`);
    assert.equal(f.stats.culledCount, 0);
    // Outside-only box:
    bridge.update(makeSyntheticSoa([{ nodeKey: 'out', x: -100, y: -100, w: 10, h: 10 }]), { out: {} });
    const fOut = bridge.commitFrame({ viewport, cull: true });
    assert.equal(fOut.stats.instanceCount, 0);
    assert.equal(fOut.stats.culledOutsideViewportCount, 1);
    // Also array viewport form [10,10,50,50] + default cull without viewport keeps all.
    const fNoCull = bridge.commitFrame();
    assert.equal(fNoCull.stats.instanceCount, 1, `${mode}: without viewport no culling by default`);
    counts.push(f.stats.instanceCount);
  }
  assert.deepEqual(counts, [1, 1]);
});

function assertColorMatch(actual, expected, label) {
  for (let i = 0; i < 4; i += 1) assert.ok(Math.abs(actual[i] - expected[i]) < 1e-5, `${label}: [${actual}] vs [${expected}]`);
}

test('R2 P1-2: persistent clipInterner keeps cross-frame clipSetId stable, exposes getChain(), matches between modes', () => {
  const clipA = [{ rect: [10, 20, 100, 100], flags: 1, radii: 4 }];
  const clipB = [{ rect: [0, 0, 200, 200], flags: 1, radii: 6 }];
  const clipC = [{ rect: [50, 50, 300, 300], flags: 1, radii: 8 }];
  const soa = makeSyntheticSoa([
    { nodeKey: 'c0', x: 0, y: 0, w: 50, h: 50 },
    { nodeKey: 'c1', x: 60, y: 0, w: 50, h: 50 },
  ]);

  const idsPerMode = {};
  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ mode, capacitySlots: 8 });
    assert.ok(bridge.clipInterner, `${mode}: bridge exposes clipInterner`);
    if (mode === 'scene-builder') assert.equal(bridge.clipInterner, bridge.sceneBuilder.clipInterner);

    bridge.update(soa, { c0: { clipChain: clipA }, c1: { clipChain: clipB } });
    const f1 = bridge.commitFrame();
    assert.equal(f1.clipInterner, bridge.clipInterner);
    const map1 = new Map();
    for (const it of f1.plan.commands.filter((c) => c.kind !== 'barrier').flatMap((c) => c.items)) {
      map1.set(it.nodeKey, it.clipSetId);
    }
    const aIdFrame1 = map1.get('c0');
    const bIdFrame1 = map1.get('c1');
    assert.ok(aIdFrame1 > 0 && bIdFrame1 > 0 && aIdFrame1 !== bIdFrame1);

    // Frame 2: c0 uses clipC (new), c1 uses clipA (previously c0's chain).
    bridge.update(soa, { c0: { clipChain: clipC }, c1: { clipChain: clipA } });
    const f2 = bridge.commitFrame();
    const map2 = new Map();
    for (const it of f2.plan.commands.filter((c) => c.kind !== 'barrier').flatMap((c) => c.items)) {
      map2.set(it.nodeKey, it.clipSetId);
    }
    assert.equal(map2.get('c1'), aIdFrame1, `${mode}: clipA keeps identical clipSetId across frames`);
    const cIdFrame2 = map2.get('c0');
    assert.ok(cIdFrame2 !== aIdFrame1 && cIdFrame2 !== bIdFrame1 && cIdFrame2 > 0, `${mode}: new clipC gets fresh clipSetId, not reusing 1`);

    // Verify getChain(clipSetId) retrieves exact stencil geometry for every id.
    const chainA = bridge.clipInterner.getChain(map2.get('c1'));
    const chainC = bridge.clipInterner.getChain(cIdFrame2);
    assert.deepEqual(Array.from(chainA[0].rect), [10, 20, 100, 100], `${mode}: getChain(clipA id) returns 100x100 rect`);
    assert.deepEqual(Array.from(chainC[0].rect), [50, 50, 300, 300], `${mode}: getChain(clipC id) returns 300x300 rect`);

    idsPerMode[mode] = [map1.get('c0'), map1.get('c1'), map2.get('c0'), map2.get('c1')];
  }
  assert.deepEqual(idsPerMode.pool, idsPerMode['scene-builder'], 'pool and scene-builder assign identical clipSetIds across frames');

  // Standalone buildDrawPlanFromSoa returns its clipInterner; shared clipInterner option honored.
  const shared = createNumericClipInterner();
  const r = buildDrawPlanFromSoa(soa, { c0: { clipChain: clipA } }, { clipInterner: shared });
  assert.equal(r.clipInterner, shared);
});

test('R2 P1-3 (1): programFamily priority — per-call options.programFamily overrides constructor defaultProgramFamily and spec overrides options', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 't0', x: 20, y: 30, w: 50, h: 40 },
    { nodeKey: 't1', x: 100, y: 30, w: 60, h: 40 },
  ]);
  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({ gl, programFamily: 'vec-a', capacitySlots: 8 });
  bridge.update(soa, {
    t0: { uvRect: [0.1, 0.2, 0.3, 0.4], texWidth: 200, texHeight: 100 },
    t1: { uvRect: [0.5, 0.5, 0.25, 0.25], clamp: [100.5, 50.5, 149.5, 99.5] },
  }, { programFamily: 'tex-b' });

  // Pool record written as 128B TexInstance: @16 must be uvRect [0.1,0.2,0.3,0.4], NOT matLinear [1,0,0,1]!
  const slot0 = bridge.getPoolSlotForKey('t0');
  const f32 = bridge.poolF32;
  const baseF = (slot0 * bridge.slotSpan) / 4;
  assert.deepEqual(Array.from(f32.slice(baseF + 4, baseF + 8)), [Math.fround(0.1), Math.fround(0.2), Math.fround(0.3), Math.fround(0.4)], 'pool slot uvRect written at @16 for tex-b override');

  const frame = bridge.commitFrame({ programFamily: 'tex-b' });
  assert.equal(frame.plan.commands[0].programFamily, 'tex-b');
  assert.equal(frame.ib.runs[0].stride, TEX_STRIDE);
  const sync = bridge.syncGpu({ planResult: frame });
  assert.equal(sync.drawSubmissions[0].stride, TEX_STRIDE);
  assert.equal(sync.drawSubmissions[0].blendMode, 'premult-over');

  const gpu = readWithVertexAttribPointer(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
  assert.equal(gpu.instances.length, 2);
  for (let k = 0; k < 4; k += 1) assert.ok(Math.abs(gpu.instances[0].uvRect[k] - [0.1, 0.2, 0.3, 0.4][k]) < 1e-6);
  assert.deepEqual(gpu.instances[0].rectEdges, [20, 30, 70, 70]);
  assert.deepEqual(gpu.instances[1].uvRect, [0.5, 0.5, 0.25, 0.25]);
  assert.deepEqual(gpu.instances[1].clamp, [100.5, 50.5, 149.5, 99.5]);

  // Standalone functions: options.programFamily wins over options.defaultProgramFamily; spec.programFamily wins over options.programFamily.
  const patches = computeSoaFieldPatches(readKernelSoa(soa), 0, {}, { programFamily: 'tex-b', defaultProgramFamily: 'vec-a' });
  assert.ok(patches.some((p) => p.byteOffset === 32 && p.values[0] === 0.1) === false); // clamp from default uv [0,0,1,1] -> 0.5
  assert.ok(patches.some((p) => p.byteOffset === 96), 'T_PARAM patch present under tex-b option');

  const w = writeSoaBoxesToInstancePool(soa, {
    t0: {},
    t1: { programFamily: 'vec-a', colorRgba: RED }, // spec overrides options.programFamily tex-b -> 208B vec record
  }, { programFamily: 'tex-b', defaultProgramFamily: 'vec-a', capacitySlots: 4 });
  assert.deepEqual(Array.from(w.poolF32.slice(12, 16)), [1, 1, 1, 1], 't0 tex tint white at @48');
  const t1Base = (w.slotMap.get('t1') * 256) / 4;
  assert.equal(w.poolF32[t1Base + 11], 0, 't1 spec vec-a primParam at @44 (= 0 for fill)');
  assert.deepEqual(Array.from(w.poolF32.slice(t1Base + 12, t1Base + 16)), [1, 0, 0, 1], 't1 vec COLOR red at @48');

  // Both modes per-call commitFrame({ programFamily: 'tex-b' }) with matching update opts:
  for (const mode of ['pool', 'scene-builder']) {
    const b = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 8 });
    b.update(soa, { t0: { uvRect: [0.2, 0.3, 0.4, 0.5] }, t1: { uvRect: [0.6, 0.1, 0.2, 0.2] } }, { programFamily: 'tex-b' });
    const fr = b.commitFrame({ programFamily: 'tex-b' });
    const sy = b.syncGpu({ planResult: fr });
    assert.ok(sy.runs.every((r) => r.stride === TEX_STRIDE));
    assert.ok(sy.drawSubmissions.every((d) => d.stride === TEX_STRIDE));
  }
});

test('R2 P1-3 (2): mixed vec-a + tex-b multi-run (vec run stride 208, tex run stride 128, packed offsets 0 -> 208 -> 464 -> 672) reads exact attributes per run', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'r0', x: 10, y: 10, w: 40, h: 40 },
    { nodeKey: 'g0', x: 70, y: 10, w: 30, h: 20 },
    { nodeKey: 'g1', x: 110, y: 10, w: 35, h: 25 },
    { nodeKey: 'r1', x: 170, y: 10, w: 50, h: 30 },
  ]);
  // Flow items in SoA order r0(vec), g0(tex), g1(tex), r1(vec) -> runs: vec-a(1), tex-b(2), vec-a(1).
  const mapping = {
    r0: { programFamily: 'vec-a', colorRgba: RED },
    g0: { programFamily: 'tex-b', textureSet: 5, uvRect: [0.1, 0.2, 0.3, 0.4], texWidth: 200, texHeight: 100, texLayer: 2 },
    g1: { programFamily: 'tex-b', textureSet: 5, uvRect: [0.5, 0.6, 0.25, 0.2], texWidth: 400, texHeight: 200, texLayer: 3, opacity: 0.8 },
    r1: { programFamily: 'vec-a', colorRgba: BLUE },
  };

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    bridge.update(soa, mapping);
    const sync = bridge.syncGpu();

    assert.equal(sync.drawSubmissions.length, 3, `${mode}: 3 runs (vec-a, tex-b, vec-a)`);
    assert.equal(sync.drawSubmissions[0].programFamily, 'vec-a');
    assert.equal(sync.drawSubmissions[0].stride, VEC_STRIDE);
    assert.equal(sync.drawSubmissions[0].byteOffset, 0);

    assert.equal(sync.drawSubmissions[1].programFamily, 'tex-b');
    assert.equal(sync.drawSubmissions[1].stride, TEX_STRIDE, `${mode}: tex-b run stride is 128, not forced to 208`);
    assert.equal(sync.drawSubmissions[1].count, 2);
    assert.equal(sync.drawSubmissions[1].byteOffset, 208, `${mode}: tex-b run starts right after 1 vec-a instance`);

    assert.equal(sync.drawSubmissions[2].programFamily, 'vec-a');
    assert.equal(sync.drawSubmissions[2].stride, VEC_STRIDE);
    assert.equal(sync.drawSubmissions[2].byteOffset, 208 + 2 * 128, `${mode}: trailing vec-a run starts at 464 after 2 tex instances`);

    // Simulate vertexAttribPointer stride/offset per run against real GPU backing store.
    const gpu = readWithVertexAttribPointer(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(gpu.perRun[0].length, 1);
    assert.deepEqual(gpu.perRun[0][0].rectEdges, [10, 10, 50, 50]);
    assert.deepEqual(gpu.perRun[0][0].color, [1, 0, 0, 1]);

    assert.equal(gpu.perRun[1].length, 2);
    for (let k = 0; k < 4; k += 1) {
      assert.ok(Math.abs(gpu.perRun[1][0].uvRect[k] - [0.1, 0.2, 0.3, 0.4][k]) < 1e-6, `${mode} g0 uvRect[${k}] exact`);
      assert.ok(Math.abs(gpu.perRun[1][1].uvRect[k] - [0.5, 0.6, 0.25, 0.2][k]) < 1e-6, `${mode} g1 uvRect[${k}] exact`);
    }
    assert.deepEqual(gpu.perRun[1][0].rectEdges, [70, 10, 100, 30]);
    assert.deepEqual(gpu.perRun[1][1].rectEdges, [110, 10, 145, 35]);
    assert.equal(gpu.perRun[1][0].texLayer, 2);
    assert.equal(gpu.perRun[1][1].texLayer, 3);
    assert.deepEqual(gpu.perRun[1][0].matLinear, [1, 0, 0, 1]);
    assert.ok(gpu.perRun[1][0].clamp[2] > 0 && gpu.perRun[1][0].clamp[2] < 200, 'tex clamp computed from texWidth, never all 0');

    assert.equal(gpu.perRun[2].length, 1);
    assert.deepEqual(gpu.perRun[2][0].rectEdges, [170, 10, 220, 40]);
    assert.deepEqual(gpu.perRun[2][0].color, [0, 0, 1, 1]);

    // Change one tex instance uvRect and verify incremental update reflects on GPU in 128B layout.
    const m2 = {
      ...mapping,
      g1: { ...mapping.g1, uvRect: [0.75, 0.8, 0.1, 0.1] },
    };
    bridge.update(soa, m2);
    const sync2 = bridge.syncGpu();
    const gpu2 = readWithVertexAttribPointer(bridge.uploader.buffer.gpuBytes, sync2.drawSubmissions);
    for (let k = 0; k < 4; k += 1) assert.ok(Math.abs(gpu2.perRun[1][1].uvRect[k] - [0.75, 0.8, 0.1, 0.1][k]) < 1e-6);
    assert.ok(gpu2.perRun[1][0].texLayer === 2 && gpu2.perRun[2][0].color[2] === 1, 'other instances remain intact');
  }
});

test('R2 P2-a: instance-mapping source contains no undeclared explicitOwnerBySlot identifier; stress slot allocation never throws ReferenceError', () => {
  const src = readFileSync(path.join(TEST_DIR, '..', '..', 'src', 'render-plan', 'soa', 'instance-mapping.mjs'), 'utf8');
  assert.equal(src.includes('explicitOwnerBySlot'), false, 'undeclared explicitOwnerBySlot reference removed');

  const rand = createLcg(1234567);
  const cache = new Map();
  for (let iter = 0; iter < 500; iter += 1) {
    const keys = ['a', 'b', 'c', 'd', 'e'].filter(() => rand() > 0.3);
    const soa = makeSyntheticSoa(keys.map((k, i) => ({ nodeKey: k, x: i * 10, y: 0, w: 5, h: 5 })));
    const mapping = {};
    for (const k of keys) {
      const r = rand();
      if (r < 0.3) mapping[k] = {};
      else if (r < 0.6) mapping[k] = { instanceSlot: Math.floor(rand() * 4) };
      else mapping[k] = Math.floor(rand() * 5); // numeric shorthand
    }
    const res = writeSoaBoxesToInstancePool(soa, mapping, { capacitySlots: 6, slotCache: cache });
    const nonOverflowSlots = [];
    for (const k of keys) {
      if (res.slotMap.has(k)) nonOverflowSlots.push(res.slotMap.get(k));
    }
    assert.equal(new Set(nonOverflowSlots).size, nonOverflowSlots.length, `iter ${iter}: all assigned slots unique`);
  }
});

test('R2 P2-b: scene-builder free-list recycles slots so churned slots stay in [0, capacitySlots) with bounded high water', () => {
  const bridge = createKernelSoaRenderBridge({ mode: 'scene-builder', capacitySlots: 2, gl: createRecordingMockGL() });

  // Exact reviewer sequence: [A,B] -> [C,D] -> [E,F] with capacitySlots 2.
  const mk = (k0, k1) => {
    const soa = makeSyntheticSoa([
      { nodeKey: k0, x: 10, y: 10, w: 40, h: 30 },
      { nodeKey: k1, x: 80, y: 10, w: 40, h: 30 },
    ]);
    return [soa, { [k0]: { colorRgba: RED }, [k1]: { colorRgba: BLUE } }];
  };

  for (const pair of [['A', 'B'], ['C', 'D'], ['E', 'F'], ['G', 'H']]) {
    const [soa, map] = mk(pair[0], pair[1]);
    const w = bridge.update(soa, map);
    const slots = [bridge.getPoolSlotForKey(pair[0]), bridge.getPoolSlotForKey(pair[1])];
    assert.ok(slots.every((s) => s >= 0 && s < 2), `${pair} slots in [0,2): ${JSON.stringify(slots)}`);
    assert.equal(new Set(slots).size, 2, `${pair} gets two distinct recycled slots`);
    assert.equal(w.overflowCount, 0, `${pair}: live count fits capacity so overflowCount is 0`);
    assert.ok(w.allocatedSlotHighWater <= 2, `allocatedSlotHighWater ${w.allocatedSlotHighWater} <= capacitySlots 2`);
    assert.ok(w.poolSlotSpanCount <= 2, `poolSlotSpanCount ${w.poolSlotSpanCount} <= 2`);
    bridge.commitFrame();
  }

  // Partial overlap keeps surviving node's slot unchanged while recycled slots serve newcomers.
  bridge.update(makeSyntheticSoa([{ nodeKey: 'X', x: 1, y: 1, w: 10, h: 10 }]), { X: { colorRgba: RED } });
  bridge.update(makeSyntheticSoa([{ nodeKey: 'Y', x: 2, y: 2, w: 10, h: 10 }]), { Y: { colorRgba: GREEN } });
  bridge.update(makeSyntheticSoa([
    { nodeKey: 'X', x: 1, y: 1, w: 10, h: 10 },
    { nodeKey: 'Y', x: 2, y: 2, w: 10, h: 10 },
    { nodeKey: 'Z', x: 3, y: 3, w: 10, h: 10 },
  ]), { X: { colorRgba: RED }, Y: { colorRgba: GREEN }, Z: { colorRgba: BLUE } });
  const wOver = bridge.commitFrame();
  assert.equal(wOver.overflowCount, 1, '3rd simultaneous instance exceeds capacitySlots=2 -> overflowCount=1');
});

test('R2 P2-c: commitFrame({ boxesSoA, mapping }) without prior update followed by syncGpu({ planResult }) draws real rects/colors on GPU (not all zeros)', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 15, y: 25, w: 50, h: 40 },
    { nodeKey: 'b', x: 120, y: 25, w: 60, h: 40 },
  ]);
  const mapping = {
    a: { colorRgba: RED, instanceSlot: 0 },
    b: { colorRgba: BLUE, instanceSlot: 1 },
  };

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    // Directly call commitFrame without calling update first.
    const planResult = bridge.commitFrame({ boxesSoA: soa, mapping });
    assert.equal(planResult.drawCalls, 1);
    const sync = bridge.syncGpu({ planResult });
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.instances.length, 2, `${mode}: 2 instances drawn`);
    assert.deepEqual(sim.rects[0], [15, 25, 50, 40], `${mode}: first drawn rect is [15,25,50,40], not [0,0,0,0]`);
    assert.deepEqual(sim.rects[1], [120, 25, 60, 40], `${mode}: second drawn rect matches SoA`);
    assert.deepEqual(sim.colors[0], RED);
    assert.deepEqual(sim.colors[1], BLUE);
  }
});

test('R2 P2-d: custom options.columns forwarded in both pool and scene-builder modes (constructor and per-call)', () => {
  // Custom interleaved layout: stride 6, columns [nodeId@0, x@1, y@2, w@3, h@4, boxFlags@5].
  const columns = { nodeId: 0, x: 1, y: 2, w: 3, h: 4, boxFlags: 5, contentX: 1, contentY: 2, contentW: 3, contentH: 4 };
  const raw = new Float32Array([
    101, 33, 44, 55, 66, 9,
    102, 200, 44, 55, 66, 3,
  ]);
  const soaInput = { boxCount: 2, stride: 6, nodeKeys: ['k0', 'k1'], nodeIds: new Uint32Array([101, 102]), raw };

  for (const mode of ['pool', 'scene-builder']) {
    // Via bridge constructor options.columns.
    const bridge = createKernelSoaRenderBridge({ mode, columns, capacitySlots: 8 });
    bridge.update(soaInput, { k0: { instanceSlot: 0, colorRgba: RED }, k1: { instanceSlot: 1, colorRgba: BLUE } });
    const f = bridge.commitFrame();
    const rects = f.drawItems.map((d) => d.rect);
    assert.deepEqual(rects, [[33, 44, 55, 66], [200, 44, 55, 66]], `${mode}: constructor columns applied to rect`);
    assert.equal(f.drawItems[0].lineCount, 0, 'columns without lineCount defaults to 0 rather than reading out-of-row bytes');

    // Via per-call update options.columns.
    const b2 = createKernelSoaRenderBridge({ mode, capacitySlots: 8 });
    b2.update(soaInput, { k0: { instanceSlot: 0 }, k1: { instanceSlot: 1 } }, { columns });
    const f2 = b2.commitFrame({ columns });
    assert.deepEqual(f2.drawItems.map((d) => d.rect), [[33, 44, 55, 66], [200, 44, 55, 66]], `${mode}: per-call update/commitFrame columns applied`);

    // Also verify via custom column named 'flags' alias (boxFlags also present or mapped).
    const colsAlias = { ...columns, flags: 5 };
    b2.update(soaInput, { k0: { instanceSlot: 0 }, k1: { instanceSlot: 1 } }, { columns: colsAlias });
    const readBack = readKernelSoa(soaInput, { columns: colsAlias });
    assert.equal(readBack.flags(0), 9, 'custom flags column index 5 read correctly');
  }
});

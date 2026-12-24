import test from 'node:test';
import assert from 'node:assert/strict';
import { VEC_STRIDE, TEX_STRIDE } from '../../src/render-plan/order-ib.mjs';
import { VEC_OFFSETS } from '../../src/scene-assembler/scene-builder.mjs';
import {
  packFillInstance,
  packRingInstance,
  V_OFFSETS as REF_V_OFFSETS,
} from '../../prototypes/mountir/batch/instance-layout.mjs';
import { PROGRAM_FAMILY_NAMES } from '../../src/render-plan/batch-key.mjs';
import {
  createKernelSoaRenderBridge,
  writeSoaBoxesToInstancePool,
  buildDrawPlanFromSoa,
} from '../../src/render-plan/soa/index.mjs';
import {
  createRecordingMockGL,
  simulateDrawArraysInstanced,
  makeSyntheticSoa,
} from './test-utils.mjs';

const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const BLUE = [0, 0, 1, 1];

function assertColorEq(actual, expected, label) {
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-5, `${label}: color ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
  }
}

function readWithVertexAttribPointer(gpuBytes, drawSubmissions) {
  const instances = [];
  for (let r = 0; r < drawSubmissions.length; r += 1) {
    const d = drawSubmissions[r];
    const isTex = d.programFamily === 'tex-b' || d.programFamily === 'clip-text-b';
    const stride = d.stride;
    for (let j = 0; j < d.count; j += 1) {
      const byteOffset = d.byteOffset + j * stride;
      const dv = new DataView(gpuBytes.buffer, gpuBytes.byteOffset + byteOffset, stride);
      const f = (off) => dv.getFloat32(off, true);
      const rec = {
        byteOffset,
        stride,
        rectEdges: [f(0), f(4), f(8), f(12)],
      };
      if (isTex) {
        rec.uvRect = [f(16), f(20), f(24), f(28)];
        rec.clamp = [f(32), f(36), f(40), f(44)];
        rec.color = [f(48), f(52), f(56), f(60)];
        rec.opacity = f(88);
      } else {
        rec.matLinear = [f(16), f(20), f(24), f(28)];
        rec.color = [f(48), f(52), f(56), f(60)];
        rec.opacity = f(40);
        rec.primMode = f(44) % 256;
        rec.r01 = [f(64), f(68), f(72), f(76)];
        rec.r23 = [f(80), f(84), f(88), f(92)];
        rec.insets = [f(96), f(100), f(104), f(108)];
        rec.hr01 = [f(112), f(116), f(120), f(124)];
        rec.hr23 = [f(128), f(132), f(136), f(140)];
        rec.holeCovParam = [f(144), f(148), f(152), f(156)];
      }
      instances.push(rec);
    }
  }
  return instances;
}

// Exact CPU port of prototypes/mountir/batch/shader-source.mjs vertex + fragment (primMode 0/1)
// operating directly on a 208B instance record (bridge pool/GPU bytes or reference packer bytes).
function makeVecSamplerFromInstanceBytes(bytes, byteOffset = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + byteOffset, VEC_STRIDE);
  const v4 = (off) => [view.getFloat32(off, true), view.getFloat32(off + 4, true), view.getFloat32(off + 8, true), view.getFloat32(off + 12, true)];
  const aRect = v4(VEC_OFFSETS.RECT);
  const aMatLinear = v4(VEC_OFFSETS.MAT_LINEAR);
  const aMatT = v4(VEC_OFFSETS.MAT_T); // [Cx, Cy, opacity, primParam]
  const aColor = v4(VEC_OFFSETS.COLOR);
  const aR01 = v4(VEC_OFFSETS.R01);
  const aR23 = v4(VEC_OFFSETS.R23);
  const aInsets = v4(VEC_OFFSETS.INSETS);
  const aHr01 = v4(VEC_OFFSETS.HR01);
  const aHr23 = v4(VEC_OFFSETS.HR23);
  const aHoleCov = v4(VEC_OFFSETS.HOLE_COV_PARAM); // [holeX, holeY, covPow, paramRow]

  const width = aRect[2] - aRect[0];
  const height = aRect[3] - aRect[1];

  function cornerRadius(px, py, r01, r23) {
    if (px >= 0) return py >= 0 ? [r23[0], r23[1]] : [r01[2], r01[3]];
    return py >= 0 ? [r23[2], r23[3]] : [r01[0], r01[1]];
  }

  function roundedDistanceField(px, py, sx, sy, r01, r23) {
    const bx = sx * 0.5;
    const by = sy * 0.5;
    const rc = cornerRadius(px, py, r01, r23);
    const rx = Math.min(rc[0], bx);
    const ry = Math.min(rc[1], by);
    const ex = Math.abs(px) - bx;
    const ey = Math.abs(py) - by;
    if (ex <= -rx || ey <= -ry) {
      const m = Math.max(ex, ey);
      return Math.max(0, Math.min(1, 0.5 - m));
    }
    const qx = ex + rx;
    const qy = ey + ry;
    let d;
    if (Math.abs(rx - ry) < 0.001) {
      d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rx;
    } else {
      const tx = qx / Math.max(rx, 0.0001);
      const ty = qy / Math.max(ry, 0.0001);
      d = (Math.hypot(tx, ty) - 1) * Math.min(rx, ry);
    }
    return Math.max(0, Math.min(1, 0.5 - d));
  }

  function hasAnyRadius() {
    return Math.max(...aR01, ...aR23) > 0 ? 1 : 0;
  }

  // Sample by CSS pixel coordinate (px, py): screen point q corresponds to local point
  // p = inverse(A) * (q - C). Under identity A and translation C=0, p = q - rectOrigin where
  // a_pos maps linearly across [a_rect.xy, a_rect.zw] (vertex: v_pos = (a_pos - 0.5)*size).
  // Using barycentric a_pos on the quad: a_posX = (px - rectX0)/width => v_posX = (a_posX - 0.5)*width = px - (x0+x1)/2.
  function sampleAlphaAtPixel(px, py, uScale = 1) {
    const x0 = aRect[0];
    const y0 = aRect[1];
    const x1 = aRect[2];
    const y1 = aRect[3];
    const aPosX = (px - x0) / (x1 - x0 || 1);
    const aPosY = (py - y0) / (y1 - y0 || 1);
    const vx = (aPosX - 0.5) * (x1 - x0);
    const vy = (aPosY - 0.5) * (y1 - y0);
    return sampleAlphaAtVPos(vx, vy, uScale);
  }

  function sampleAlphaAtVPos(vxIn, vyIn, uScale = 1) {
    const vx = vxIn * uScale;
    const vy = vyIn * uScale;
    const size = [width * uScale, height * uScale];
    const r01 = aR01.map((v) => v * uScale);
    const r23 = aR23.map((v) => v * uScale);
    const primMode = Math.floor((aMatT[3] % 256) + 0.5);
    const opacity = aMatT[2];
    const covPow = aHoleCov[2];

    if (primMode === 0) {
      let a = 1;
      if (hasAnyRadius() > 0.5) a = roundedDistanceField(vx, vy, size[0], size[1], r01, r23);
      if (a <= 0) return 0;
      if (covPow !== 1) a = Math.pow(a, covPow);
      return aColor[3] * a * opacity;
    }
    if (primMode === 1) {
      const insets = aInsets.map((v) => v * uScale);
      const holeW = Math.max(0, size[0] - (insets[0] + insets[2]));
      const holeH = Math.max(0, size[1] - (insets[1] + insets[3]));
      const outer = roundedDistanceField(vx, vy, size[0], size[1], r01, r23);
      const holeX = aHoleCov[0] * uScale;
      const holeY = aHoleCov[1] * uScale;
      const hr01 = aHr01.map((v) => v * uScale);
      const hr23 = aHr23.map((v) => v * uScale);
      const hole = roundedDistanceField(vx - holeX, vy - holeY, holeW, holeH, hr01, hr23);
      const a = outer * (1 - hole);
      if (a <= 0) return 0;
      return aColor[3] * a * opacity;
    }
    return 0;
  }

  return { sampleAlphaAtPixel, sampleAlphaAtVPos, raw: { aRect, aMatLinear, aColor, aR01, aR23, aInsets, aHr01, aHr23, aHoleCov } };
}

function samplerFromRefInstance(inst) {
  const bytes = new Uint8Array(inst.buffer, inst.byteOffset, inst.byteLength);
  return makeVecSamplerFromInstanceBytes(bytes, 0);
}

test('R3 P1-1: spec.batchKeyFields.programFamily / programKind unify pool layout with draw plan family and run stride', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 10, y: 20, w: 50, h: 40 },
    { nodeKey: 'b', x: 80, y: 20, w: 50, h: 40 },
  ]);
  const texKindValue = PROGRAM_FAMILY_NAMES.indexOf('tex-b'); // M25 PROGRAM_FAMILY_NAMES[1] = 'tex-b'
  assert.equal(texKindValue, 1);

  for (const mode of ['pool', 'scene-builder']) {
    // ① batchKeyFields.programFamily: 'tex-b' only (no top-level programFamily)
    {
      const gl = createRecordingMockGL();
      const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
      const mapping = {
        a: { batchKeyFields: { programFamily: 'tex-b' }, uvRect: [0.25, 0.5, 0.125, 0.25], texWidth: 256, texHeight: 256 },
        b: { batchKeyFields: { programFamily: 'tex-b' }, uvRect: [0.25, 0.5, 0.125, 0.25], texWidth: 256, texHeight: 256 },
      };
      bridge.update(soa, mapping);
      const frame = bridge.commitFrame();
      const sync = bridge.syncGpu({ planResult: frame });

      assert.equal(frame.plan.commands[0].programFamily, 'tex-b', `${mode} ① plan family tex-b`);
      assert.equal(sync.runs[0].stride, TEX_STRIDE, `${mode} ① run stride 128`);
      assert.equal(sync.drawSubmissions[0].stride, TEX_STRIDE, `${mode} ① drawSubmission stride 128`);
      assert.equal(sync.drawSubmissions[0].byteLength, 2 * TEX_STRIDE);

      const read = readWithVertexAttribPointer(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
      assert.equal(read.length, 2);
      for (let i = 0; i < 2; i += 1) {
        assert.equal(read[i].stride, 128);
        assert.deepEqual(read[i].uvRect, [0.25, 0.5, 0.125, 0.25], `${mode} ① GPU uvRect @16 exact (never matLinear [1,0])`);
      }
    }

    // ② batchKeyFields.programKind: 1 (numeric M25 programKind for tex-b)
    {
      const gl = createRecordingMockGL();
      const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
      const mapping = {
        a: { batchKeyFields: { programKind: texKindValue }, uvRect: [0.5, 0.25, 0.25, 0.5] },
        b: { batchKeyFields: { programKind: texKindValue }, uvRect: [0.5, 0.25, 0.25, 0.5] },
      };
      bridge.update(soa, mapping);
      const sync = bridge.syncGpu();
      assert.equal(sync.runs[0].stride, TEX_STRIDE, `${mode} ② run stride 128 via batchKeyFields.programKind`);
      const read = readWithVertexAttribPointer(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
      assert.deepEqual(read[0].uvRect, [0.5, 0.25, 0.25, 0.5], `${mode} ② GPU uvRect via programKind:1 exact`);
      assert.deepEqual(read[1].uvRect, [0.5, 0.25, 0.25, 0.5]);
    }

    // ③ Conflict: top-level programFamily 'vec-a' vs batchKeyFields 'tex-b' -> single priority top-level wins, both sides 'vec-a'
    {
      const gl = createRecordingMockGL();
      const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
      const mapping = {
        a: { programFamily: 'vec-a', batchKeyFields: { programFamily: 'tex-b' }, colorRgba: RED, primKind: 'fill' },
        b: { programFamily: 'vec-a', batchKeyFields: { programFamily: 'tex-b' }, colorRgba: BLUE, primKind: 'fill' },
      };
      bridge.update(soa, mapping);
      const sync = bridge.syncGpu();
      assert.equal(sync.plan.commands[0].programFamily, 'vec-a', `${mode} ③ conflict resolves to top-level vec-a`);
      assert.equal(sync.runs[0].stride, VEC_STRIDE, `${mode} ③ run stride 208 matches vec pool`);
      assert.equal(sync.drawSubmissions[0].stride, VEC_STRIDE);
      const read = readWithVertexAttribPointer(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
      assert.deepEqual(read[0].matLinear, [1, 0, 0, 1], `${mode} ③ vec MAT_LINEAR at @16`);
      assert.deepEqual(read[0].color, RED);
      assert.deepEqual(read[1].color, BLUE);

      // Standalone writeSoaBoxesToInstancePool + buildDrawPlanFromSoa also agree on 208B.
      const w = writeSoaBoxesToInstancePool(soa, { a: mapping.a }, { capacitySlots: 4 });
      const p = buildDrawPlanFromSoa(soa, { a: mapping.a }, { capacitySlots: 4 });
      assert.equal(w.stride, p.ib.runs[0].stride, 'standalone write stride === plan run stride under conflict');
    }

    // Also test blendMode unification in batchKeyFields vs top-level (top-level blendMode wins consistently).
    {
      const bridge = createKernelSoaRenderBridge({ mode, capacitySlots: 8 });
      bridge.update(soa, {
        a: { blendMode: 'straight-alpha', batchKeyFields: { blendMode: 'premult-over' } },
        b: { blendMode: 'straight-alpha' },
      });
      const f = bridge.commitFrame();
      assert.equal(f.drawCalls, 1, `${mode}: unified blendMode merges into 1 draw call`);
      assert.equal(f.plan.commands[0].blendMode, 'straight-alpha');
    }
  }
});

test('R3 P1-2 ①: rounded fill covPow default 1.0 — GPU a_hole_cov_param = [0,0,1,0], 201x201 SDF AA fraction count matches packFillInstance', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'box', x: 10, y: 10, w: 40, h: 40 }]);
  const refFill = packFillInstance({ rect: [10, 10, 40, 40], radii: 12, color: [1, 1, 1, 1] });

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    bridge.update(soa, { box: { primKind: 'fill', radii: 12, colorRgba: [1, 1, 1, 1] } });
    bridge.syncGpu();
    const gpuBytes = bridge.uploader.buffer.gpuBytes;
    const gpuHoleCov = Array.from(new Float32Array(gpuBytes.buffer, gpuBytes.byteOffset + VEC_OFFSETS.HOLE_COV_PARAM, 4));
    assert.deepEqual(gpuHoleCov, [0, 0, 1, 0], `${mode}: GPU a_hole_cov_param @144 = [0,0,1,0]`);

    // Read directly from GPU ARRAY_BUFFER backing store for SDF simulation.
    const bridgeSampler = makeVecSamplerFromInstanceBytes(gpuBytes, 0);
    const refSampler = samplerFromRefInstance(refFill);

    let bridgeFrac = 0;
    let refFrac = 0;
    const x0 = Math.min(bridgeSampler.raw.aRect[0], 10);
    const y0 = Math.min(bridgeSampler.raw.aRect[1], 10);
    for (let i = 0; i < 201; i += 1) {
      for (let j = 0; j < 201; j += 1) {
        const px = x0 + (i / 200) * 40;
        const py = y0 + (j / 200) * 40;
        const aBridge = bridgeSampler.sampleAlphaAtPixel(px, py);
        const aRef = refSampler.sampleAlphaAtPixel(px, py);
        if (aBridge > 0 && aBridge < 1) bridgeFrac += 1;
        if (aRef > 0 && aRef < 1) refFrac += 1;
        assert.ok(Math.abs(aBridge - aRef) < 1e-4, `${mode}: SDF alpha identical at (${px.toFixed(2)}, ${py.toFixed(2)}): ${aBridge} vs ${aRef}`);
      }
    }
    assert.ok(refFrac > 0, `reference packer has non-zero AA sample count (${refFrac})`);
    assert.equal(bridgeFrac, refFrac, `${mode}: bridge fraction sample count (${bridgeFrac}) equals packFillInstance (${refFrac})`);
  }
});

test('R3 P1-2 ②: asymmetric ring insets [left,top,right,bottom]=[10,2,2,2] gives holeOffset=[4,0] and left=10px / right=2px borders', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'ring', x: 0, y: 0, w: 40, h: 40 }]);
  const refRing = packRingInstance({ rect: [0, 0, 40, 40], insets: [10, 2, 2, 2], color: [1, 1, 1, 1] });

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    bridge.update(soa, { ring: { primKind: 'ring', insets: [10, 2, 2, 2] } });
    bridge.syncGpu();
    const gpuBytes = bridge.uploader.buffer.gpuBytes;
    const bridgeSampler = makeVecSamplerFromInstanceBytes(gpuBytes, 0);
    assert.deepEqual(bridgeSampler.raw.aHoleCov.slice(0, 2), [4, 0], `${mode}: holeOffset @144/@148 = [4, 0]`);
    assert.deepEqual(bridgeSampler.raw.aInsets, [10, 2, 2, 2], `${mode}: insets order [left,top,right,bottom]`);

    const refSampler = samplerFromRefInstance(refRing);
    // Integrate alpha along horizontal midline y=20 (0.05px steps): exact geometric border widths
    // including subpixel AA coverage (thresholding alpha>0.95 would miss the AA band at x=10).
    // Sum coverage at integer pixel centers (x = k + 0.5, the same pixel coverage convention as rasterization).
    const pixelCoverage = (sampler) => {
      let left = 0;
      let right = 0;
      for (let k = 0; k < 40; k += 1) {
        const x = k + 0.5;
        const a = sampler.sampleAlphaAtPixel(x, 20);
        if (k < 20) left += a;
        else right += a;
      }
      return { leftPx: left, rightPx: right };
    };
    const bRuns = pixelCoverage(bridgeSampler);
    const rRuns = pixelCoverage(refSampler);
    assert.deepEqual(bRuns, rRuns, `${mode}: pixel coverage totals match reference packer exactly`);
    assert.equal(bRuns.leftPx, 10, `${mode}: left border = 10px coverage (got ${bRuns.leftPx})`);
    assert.equal(bRuns.rightPx, 2, `${mode}: right border = 2px coverage (got ${bRuns.rightPx})`);
  }
});

test('R3 P1-2 ③: rounded ring radii=12 insets=4 writes HR01/HR23 = [8,8,8,8] and exact sample alphas at (15,15),(15.5,15.5),(16,14)', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'ring', x: 0, y: 0, w: 40, h: 40 }]);
  const refRing = packRingInstance({ rect: [0, 0, 40, 40], radii: 12, insets: 4, color: [1, 1, 1, 1] });

  for (const mode of ['pool', 'scene-builder']) {
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 8 });
    bridge.update(soa, { ring: { primKind: 'ring', radii: 12, insets: 4 } });
    bridge.syncGpu();
    const gpuBytes = bridge.uploader.buffer.gpuBytes;

    const hr01 = new Float32Array(gpuBytes.buffer, gpuBytes.byteOffset + REF_V_OFFSETS.HR01, 4);
    const hr23 = new Float32Array(gpuBytes.buffer, gpuBytes.byteOffset + REF_V_OFFSETS.HR23, 4);
    assert.deepEqual(Array.from(hr01), [8, 8, 8, 8], `${mode}: GPU HR01 = [8,8,8,8]`);
    assert.deepEqual(Array.from(hr23), [8, 8, 8, 8], `${mode}: GPU HR23 = [8,8,8,8]`);

    const bridgeSampler = makeVecSamplerFromInstanceBytes(gpuBytes, 0);
    const refSampler = samplerFromRefInstance(refRing);
    // Reviewer SDF probe coordinates are fragment v_pos (centered box-local coords from shader-source.mjs).
    for (const [vx, vy] of [[15, 15], [15.5, 15.5], [16, 14]]) {
      const aBridge = bridgeSampler.sampleAlphaAtVPos(vx, vy);
      const aRef = refSampler.sampleAlphaAtVPos(vx, vy);
      assert.ok(Math.abs(aBridge - aRef) < 1e-6, `${mode}: alpha at v_pos (${vx},${vy}) matches packRingInstance (${aBridge} vs ${aRef})`);
      assert.ok(Math.abs(aBridge - 1) < 1e-6, `${mode}: v_pos (${vx},${vy}) alpha = 1.000 (got ${aBridge.toFixed(3)})`);
    }
  }
});

test('R3 P1-2 ④: stale field cleanup — frame 1 ring radii:12,insets:4 then frame 2 fill (no radii/insets) zeroes old fields, marks dirty, matches packFillInstance on GPU', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'item', x: 0, y: 0, w: 40, h: 40 }]);

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8, maxMergeGapBytes: 0 });
    bridge.update(soa, { item: { primKind: 'ring', radii: 12, insets: 4 } });
    bridge.syncGpu();

    bridge.update(soa, { item: { primKind: 'fill' } });
    // Assert CPU dirty ranges non-empty before sync and include r01/insets/hr/cov ranges.
    const dirty = bridge.getDirtyByteRanges({ mergeGapBytes: 0 });
    const relevantRanges = [];
    for (const ranges of dirty.dirtyRangesBySlot.values()) {
      for (const [s, e] of ranges) relevantRanges.push([s, e]);
    }
    assert.ok(relevantRanges.some(([s, e]) => s < VEC_OFFSETS.R01 + 16 && e > VEC_OFFSETS.R01), `${mode}: r01 dirty marked`);
    assert.ok(relevantRanges.some(([s, e]) => s < VEC_OFFSETS.INSETS + 16 && e > VEC_OFFSETS.INSETS), `${mode}: insets dirty marked`);

    const sync = bridge.syncGpu();
    assert.ok(sync.uploadBytes > 0, `${mode}: stale-cleanup frame uploads dirty bytes (${sync.uploadBytes}B)`);

    const refFill = packFillInstance({ rect: [0, 0, 40, 40], radii: 0, color: [1, 1, 1, 1] });
    const gpuF32 = new Float32Array(bridge.uploader.buffer.gpuBytes.buffer, bridge.uploader.buffer.gpuBytes.byteOffset, bridge.uploader.buffer.gpuBytes.byteLength / 4);
    const drawByteOffset = sync.drawSubmissions[0].byteOffset;
    const baseF = drawByteOffset / 4;
    assert.equal(gpuF32[baseF + 11], 0, `${mode}: fill primMode = 0 at @44`);
    assert.deepEqual(Array.from(gpuF32.slice(baseF + 16, baseF + 24)), Array.from(refFill.slice(REF_V_OFFSETS.R01 / 4, REF_V_OFFSETS.R01 / 4 + 8)), `${mode}: r01/r23 zeroed on GPU`);
    assert.deepEqual(Array.from(gpuF32.slice(baseF + 24, baseF + 28)), [0, 0, 0, 0], `${mode}: insets zeroed on GPU`);
    assert.deepEqual(Array.from(gpuF32.slice(baseF + 28, baseF + 36)), [0, 0, 0, 0, 0, 0, 0, 0], `${mode}: hr01/hr23 zeroed on GPU`);
    assert.deepEqual(Array.from(gpuF32.slice(baseF + 36, baseF + 40)), [0, 0, 1, 0], `${mode}: a_hole_cov_param [0,0,1,0] on GPU`);
  }
});

test('R3 P1-3: pool and scene-builder commitFrame({ mapping }) / syncGpu({ mapping }) rewrite pool bytes (slot swap + color -> [BLUE, BLUE] with correct rect order)', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 40, h: 40 },
    { nodeKey: 'b', x: 100, y: 0, w: 40, h: 40 },
  ]);

  for (const mode of ['pool', 'scene-builder']) {
    const gl = createRecordingMockGL();
    const bridge = createKernelSoaRenderBridge({ gl, mode, capacitySlots: 8 });
    bridge.update(soa, {
      a: { colorRgba: RED, instanceSlot: 0 },
      b: { colorRgba: RED, instanceSlot: 1 },
    });
    bridge.syncGpu();

    const f = bridge.commitFrame({
      mapping: {
        a: { colorRgba: BLUE, instanceSlot: 1 },
        b: { colorRgba: BLUE, instanceSlot: 0 },
      },
    });
    const sync = bridge.syncGpu({ planResult: f });
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.instances.length, 2, `${mode}: 2 instances drawn`);
    assertColorEq(sim.colors[0], BLUE, `${mode} drawn 0 color BLUE (not stale RED)`);
    assertColorEq(sim.colors[1], BLUE, `${mode} drawn 1 color BLUE`);
    assert.deepEqual(sim.rects, [[0, 0, 40, 40], [100, 0, 40, 40]], `${mode}: rect order matches draw plan a then b`);

    // Direct syncGpu({ mapping }) without calling commitFrame first (color-only change, no instanceSlot change):
    const s1 = bridge.syncGpu({ mapping: { a: { colorRgba: GREEN }, b: { colorRgba: RED } } });
    const sim1 = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, s1.drawSubmissions);
    assertColorEq(sim1.colors[0], GREEN, `${mode}: syncGpu({mapping}) updates a color to GREEN`);
    assertColorEq(sim1.colors[1], RED, `${mode}: syncGpu({mapping}) updates b color to RED`);

    // Visible-only mapping change via commitFrame({ mapping }).
    bridge.commitFrame({ mapping: { a: { colorRgba: GREEN, visible: false }, b: { colorRgba: RED } } });
    const s2 = bridge.syncGpu();
    const sim2 = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, s2.drawSubmissions);
    assert.equal(sim2.instances.length, 1, `${mode}: a hidden via commitFrame({mapping})`);
    assertColorEq(sim2.colors[0], RED, `${mode}: only b RED drawn`);
    assert.deepEqual(sim2.rects[0], [100, 0, 40, 40], `${mode}: b rect drawn, not stale a rect`);
  }
});

test('R3 P1-4 (a): scene-builder + poolByteOffset !== 0 works in both packed and fixed-slot without RangeError and matches pool mode dirty/pool offsets', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 10, y: 20, w: 30, h: 40 },
    { nodeKey: 'b', x: 100, y: 20, w: 30, h: 40 },
  ]);
  const mapping = { a: { colorRgba: RED, instanceSlot: 0 }, b: { colorRgba: BLUE, instanceSlot: 1 } };

  for (const model of ['packed', 'fixed-slot']) {
    for (const offsetPair of [[64, 64], [64, 128], [32, 0]]) {
      const [poolByteOffset, gpuByteOffset] = offsetPair;
      const res = {};
      for (const mode of ['pool', 'scene-builder']) {
        const bridge = createKernelSoaRenderBridge({
          gl: createRecordingMockGL(),
          mode,
          capacitySlots: 8,
          poolByteOffset,
          gpuByteOffset,
        });
        bridge.update(soa, mapping);
        const dirty = bridge.getDirtyByteRanges();
        for (const [s, e] of dirty.poolByteRanges) {
          assert.ok(s >= poolByteOffset && e > s, `${mode} dirty pool range [${s},${e}) uses poolByteOffset base ${poolByteOffset}`);
          assert.ok(s - poolByteOffset < 8 * 256, `${mode} relative pool offset within pool capacity`);
        }
        const frame = bridge.commitFrame();
        assert.equal(frame.ib.poolBaseByteOffset, poolByteOffset, `${mode} ib.poolBaseByteOffset matches poolByteOffset`);
        assert.equal(frame.poolByteOffset, poolByteOffset, `${mode} frame.poolByteOffset matches poolByteOffset`);
        const sync = bridge.syncGpu({ model, planResult: frame });
        assert.equal(sync.drawSubmissions[0].byteOffset, gpuByteOffset, `${mode} drawSubmission byteOffset matches gpuByteOffset ${gpuByteOffset}`);
        const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
        assert.equal(sim.instances.length, 2, `${mode}/${model} off=${poolByteOffset}->${gpuByteOffset}: 2 drawn`);
        assert.deepEqual(sim.rects, [[10, 20, 30, 40], [100, 20, 30, 40]]);
        assert.deepEqual(sim.colors, res.expectedColors || [RED, BLUE]);
        res[mode] = { poolBase: frame.ib.poolBaseByteOffset, firstDrawOffset: sync.drawSubmissions[0].byteOffset, rects: sim.rects, colors: sim.colors };
      }
      assert.deepEqual(res.pool, res['scene-builder'], `poolByteOffset/pool base/draw results identical between modes for ${offsetPair} in ${model}`);
    }
  }
});

test('R3 P1-4 (b): overflowPolicy grow applies to commitFrame and syncGpu in scene-builder and pool modes (5 nodes drawn, 0 overflow)', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'n0', x: 0, y: 0, w: 20, h: 20 },
    { nodeKey: 'n1', x: 30, y: 0, w: 20, h: 20 },
    { nodeKey: 'n2', x: 60, y: 0, w: 20, h: 20 },
    { nodeKey: 'n3', x: 90, y: 0, w: 20, h: 20 },
    { nodeKey: 'n4', x: 120, y: 0, w: 20, h: 20 },
  ]);
  const mapping = {
    n0: { colorRgba: RED },
    n1: { colorRgba: GREEN },
    n2: { colorRgba: BLUE },
    n3: { colorRgba: [1, 1, 0, 1] },
    n4: { colorRgba: [1, 0, 1, 1] },
  };

  for (const mode of ['pool', 'scene-builder']) {
    // Path 1: update then commitFrame then syncGpu
    const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 2, overflowPolicy: 'grow' });
    bridge.update(soa, mapping);
    const frame = bridge.commitFrame();
    assert.equal(frame.stats.instanceCount, 5, `${mode} path1: commitFrame keeps 5 instances under grow`);
    assert.equal(frame.overflowCount, 0, `${mode} path1: overflowCount 0 under grow`);
    const sync = bridge.syncGpu({ planResult: frame });
    const sim = simulateDrawArraysInstanced(bridge.uploader.buffer.gpuBytes, sync.drawSubmissions);
    assert.equal(sim.instances.length, 5, `${mode} path1: GPU draws all 5 instances`);

    // Path 2: direct commitFrame({ boxesSoA, mapping }) then syncGpu({ planResult })
    const bridge2 = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 2, overflowPolicy: 'grow' });
    const f2 = bridge2.commitFrame({ boxesSoA: soa, mapping });
    assert.equal(f2.stats.instanceCount, 5, `${mode} path2: commitFrame({boxesSoA}) keeps 5 instances`);
    assert.equal(f2.overflowCount, 0);
    const s2 = bridge2.syncGpu({ planResult: f2 });
    const sim2 = simulateDrawArraysInstanced(bridge2.uploader.buffer.gpuBytes, s2.drawSubmissions);
    assert.equal(sim2.instances.length, 5, `${mode} path2: GPU draws all 5 instances`);

    // Control: default (non-grow) capacity policy respects capacitySlots=2 (2 drawn, 3 overflow).
    const bridgeCapped = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), mode, capacitySlots: 2 });
    bridgeCapped.update(soa, mapping);
    const fc = bridgeCapped.commitFrame();
    assert.equal(fc.stats.instanceCount, 2, `${mode} control: fixed capacity draws 2`);
    assert.equal(fc.overflowCount, 3, `${mode} control: overflowCount 3`);
  }
});

test('R3 P1-4 (c): model fixed-slot returns fixed-slot drawSubmissions (stride=slotSpan) drawing exact visible sequence, matching packed model', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'card0', x: 10, y: 20, w: 80, h: 40 },
    { nodeKey: 'card1', x: 120, y: 20, w: 80, h: 40 },
    { nodeKey: 'card2', x: 230, y: 20, w: 80, h: 40 },
    { nodeKey: 'card3', x: 330, y: 20, w: 80, h: 40 },
  ]);

  for (const mode of ['pool', 'scene-builder']) {
    const glPacked = createRecordingMockGL();
    const bPacked = createKernelSoaRenderBridge({ gl: glPacked, mode, capacitySlots: 16, model: 'packed' });
    const glFixed = createRecordingMockGL();
    const bFixed = createKernelSoaRenderBridge({ gl: glFixed, mode, capacitySlots: 16, model: 'fixed-slot' });

    // Case 1: non-contiguous explicit slots (0,1,3,5) with middle visible:false.
    const map1 = {
      card0: { instanceSlot: 0, colorRgba: RED },
      card1: { instanceSlot: 1, colorRgba: GREEN, visible: false },
      card2: { instanceSlot: 3, colorRgba: BLUE },
      card3: { instanceSlot: 5, colorRgba: [1, 1, 0, 1] },
    };
    bPacked.update(soa, map1);
    bFixed.update(soa, map1);
    const sp1 = bPacked.syncGpu();
    const sf1 = bFixed.syncGpu();

    const simPacked1 = simulateDrawArraysInstanced(bPacked.uploader.buffer.gpuBytes, sp1.drawSubmissions);
    const simFixed1 = simulateDrawArraysInstanced(bFixed.uploader.buffer.gpuBytes, sf1.drawSubmissions);
    assert.equal(simPacked1.instances.length, 3, `${mode} case1 packed draws 3`);
    assert.equal(simFixed1.instances.length, 3, `${mode} case1 fixed-slot draws 3 (hidden card1 excluded)`);
    assert.deepEqual(simFixed1.colors, simPacked1.colors, `${mode} case1 fixed-slot color sequence equals packed`);
    assert.deepEqual(simFixed1.rects, simPacked1.rects, `${mode} case1 fixed-slot rect sequence equals packed`);
    assert.ok(!simFixed1.colors.some((c) => c[1] === 1 && c[0] === 0), `${mode} case1 hidden green never drawn in fixed-slot`);
    assert.ok(sf1.drawSubmissions.every((d) => d.stride === bFixed.slotSpan), `${mode} case1 fixed-slot stride equals slotSpan (256)`);

    // Case 2: contiguous visible runs {0,1} + hidden {2} + visible {3} -> contiguous runs merge into 1 draw call while preserving order.
    const mapContig = {
      card0: { instanceSlot: 0, colorRgba: RED },
      card1: { instanceSlot: 1, colorRgba: [1, 0, 1, 1] },
      card2: { instanceSlot: 2, colorRgba: GREEN, visible: false },
      card3: { instanceSlot: 3, colorRgba: BLUE },
    };
    bFixed.update(soa, mapContig);
    const sfC = bFixed.syncGpu({ model: 'fixed-slot' });
    const simFixedC = simulateDrawArraysInstanced(bFixed.uploader.buffer.gpuBytes, sfC.drawSubmissions);
    bPacked.update(soa, mapContig);
    const spC = bPacked.syncGpu({ model: 'packed' });
    const simPackedC = simulateDrawArraysInstanced(bPacked.uploader.buffer.gpuBytes, spC.drawSubmissions);
    assert.deepEqual(simFixedC.colors, simPackedC.colors, `${mode} case2 fixed-slot matches packed colors`);
    assert.deepEqual(simFixedC.rects, simPackedC.rects);

    // Case 3: cross-frame swap slot mapping (card0 and card3 exchange pool slots, zIndex reorders draw).
    const mapSwap = {
      card0: { instanceSlot: 5, colorRgba: RED, zIndex: 3, positioned: true },
      card1: { instanceSlot: 4, colorRgba: GREEN, zIndex: 1, positioned: true },
      card2: { instanceSlot: 3, colorRgba: BLUE, zIndex: 2, positioned: true },
      card3: { instanceSlot: 0, colorRgba: [1, 1, 0, 1], zIndex: 0, positioned: true },
    };
    bFixed.update(soa, mapSwap);
    const sfSwap = bFixed.syncGpu({ model: 'fixed-slot' });
    const simFixedSwap = simulateDrawArraysInstanced(bFixed.uploader.buffer.gpuBytes, sfSwap.drawSubmissions);
    bPacked.update(soa, mapSwap);
    const spSwap = bPacked.syncGpu({ model: 'packed' });
    const simPackedSwap = simulateDrawArraysInstanced(bPacked.uploader.buffer.gpuBytes, spSwap.drawSubmissions);
    assert.equal(simFixedSwap.instances.length, 4);
    assert.deepEqual(simFixedSwap.colors, simPackedSwap.colors, `${mode} case3 fixed-slot matches packed after slot swap + z reorder`);
    assert.deepEqual(simFixedSwap.rects, simPackedSwap.rects, `${mode} case3 fixed-slot rects match packed after slot swap`);
  }
});

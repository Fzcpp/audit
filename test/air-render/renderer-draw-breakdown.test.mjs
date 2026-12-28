// M1478: renderer draw-call reason breakdown telemetry.
//
// Pure Node, strict mock WebGL2 only (no browser). Verifies that every
// emitted gl.drawArraysInstanced call is attributed to exactly one primary
// reason (program / texture / grad / clip / scissor / pass / blend / other)
// on stats.drawCallsByReason, that priority between simultaneous state
// changes is pass > program > scissor > texture > grad > clip > other, that
// the reason counters always sum to total === stats.drawCalls === mock GL
// drawArraysInstanced count (including M1447 partial uploads, buffer growth
// and foreign ARRAY_BUFFER binds), that the breakdown resets with frame stats
// (reusing one internal counter object), and that lastFrame snapshots carry a
// fresh copy a caller cannot corrupt.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  RenderBatcher,
  GradientTableBuilder,
  ClipShapeTableBuilder,
  groupInstances,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const REASON_KEYS = ['program', 'texture', 'grad', 'clip', 'scissor', 'pass', 'blend', 'other'];
const ALL_BREAKDOWN_KEYS = [...REASON_KEYS, 'total', 'batchCount'];

function zeroBreakdown(overrides = {}) {
  return {
    program: 0,
    texture: 0,
    grad: 0,
    clip: 0,
    scissor: 0,
    pass: 0,
    blend: 0,
    other: 0,
    total: 0,
    batchCount: 0,
    ...overrides,
  };
}

function breakdownOf(stats) {
  const b = stats.drawCallsByReason;
  assert.ok(b && typeof b === 'object', 'stats.drawCallsByReason must be an object');
  assert.deepEqual(Object.keys(b).sort(), [...ALL_BREAKDOWN_KEYS].sort(), 'breakdown key set is exact');
  return b;
}

function assertInvariant(stats, glDrawCount, label) {
  const b = breakdownOf(stats);
  let sum = 0;
  for (const key of REASON_KEYS) {
    assert.ok(Number.isInteger(b[key]) && b[key] >= 0, `${label}: ${key} must be a non-negative integer`);
    sum += b[key];
  }
  assert.ok(Number.isInteger(b.total) && b.total >= 0, `${label}: total must be a non-negative integer`);
  assert.ok(Number.isInteger(b.batchCount) && b.batchCount >= 0, `${label}: batchCount must be a non-negative integer`);
  assert.equal(sum, b.total, `${label}: reason counters sum to total`);
  assert.equal(b.total, stats.drawCalls, `${label}: total === stats.drawCalls`);
  assert.equal(stats.drawCalls, glDrawCount, `${label}: stats.drawCalls === mock GL drawArraysInstanced calls`);
  assert.ok(b.batchCount <= b.total, `${label}: batchCount <= total draws`);
  return b;
}

function assertZeroedBreakdown(stats, label) {
  assert.equal(stats.drawCalls, 0, `${label}: drawCalls reset`);
  assert.deepEqual(breakdownOf(stats), zeroBreakdown(), `${label}: breakdown reset`);
}

function makeRenderer(options = {}) {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1, ...options });
  return { gl, r };
}

function polygon(x, y, w, h) {
  return { type: 'polygon', fillRule: 'nonzero', points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] };
}

function boxSpec(i) {
  return { kind: RENDER_KIND.BOX, x: i * 12, y: 4, w: 20, h: 16, color: [0.25 * ((i % 4) + 1), 0.5, 0.75, 1] };
}

function texturedSpec(i, page) {
  return { kind: RENDER_KIND.TEXTURE_QUAD, x: i * 12, y: 4, w: 20, h: 16, texturePage: page };
}

function gradientSpec(i, stopCount = 2) {
  return {
    kind: RENDER_KIND.LINEAR_GRAD,
    x: i * 12,
    y: 4,
    w: 40,
    h: 20,
    color: [1, 1, 1, 1],
    angle: 90,
    stopBase: 0,
    stopCount,
  };
}

function makeGradientTable(colors) {
  const builder = new GradientTableBuilder();
  builder.addStops(colors.map((color, index) => ({ offset: index / (colors.length - 1), color })));
  return builder.build();
}

function makeClipTable(offset) {
  const builder = new ClipShapeTableBuilder();
  const sample = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(sample, 0, {
    kind: RENDER_KIND.BOX,
    x: 0,
    y: 0,
    w: 20,
    h: 20,
    color: [0, 1, 0, 1],
    resolvedClipPath: polygon(offset, offset, 30, 30),
  }, undefined, builder);
  return builder.build();
}

// Mirrors audit/src/air-web-boot/boot.mjs resetRendererFrameCaches (the
// mid-frame split-drain / present-isolation cache reset).
function simulateBootResetRendererFrameCaches(renderer) {
  if ('_vaoBoundThisFrame' in renderer) renderer._vaoBoundThisFrame = false;
  if ('_stateReadyThisFrame' in renderer) renderer._stateReadyThisFrame = false;
  if ('_frameProgram' in renderer) renderer._frameProgram = null;
  if ('_frameTexture' in renderer) renderer._frameTexture = null;
  if ('_frameGradTexture' in renderer) renderer._frameGradTexture = null;
  if ('_frameClipTexture' in renderer) renderer._frameClipTexture = null;
  if ('_samplersProgram' in renderer) renderer._samplersProgram = null;
  if ('_uniformsDirty' in renderer) renderer._uniformsDirty = true;
  if ('_foreignDirty' in renderer) renderer._foreignDirty = true;
  if ('_scissorOn' in renderer) renderer._scissorOn = false;
  if ('_hasLastClip' in renderer) renderer._hasLastClip = false;
  if ('_lastClip' in renderer && Array.isArray(renderer._lastClip)) {
    renderer._lastClip[0] = 0;
    renderer._lastClip[1] = 0;
    renderer._lastClip[2] = -1;
    renderer._lastClip[3] = 0;
  }
}

test('M1478 (a) same program, texture and scissor merge into one batch -> one draw, only first-draw baseline', () => {
  const { gl, r } = makeRenderer();
  try {
    const texA = gl.createTexture();
    const b = new RenderBatcher();
    const out = b.batch([
      { ...texturedSpec(0, 0), texture: texA, scissor: [0, 0, 100, 100] },
      { ...texturedSpec(1, 0), texture: texA, scissor: [0, 0, 100, 100] },
      { ...texturedSpec(2, 0), texture: texA, scissor: [0, 0, 100, 100] },
    ]);
    assert.equal(out.drawCalls, 1, 'batcher merges same program/texture/scissor items');

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: out.instances, count: out.instanceCount, batchesInfo: out.batches });
    const stats = r.endFrame();

    assert.equal(gl.callsOf('drawArraysInstanced').length, 1);
    assert.equal(stats.instanceCount, 3);
    assertInvariant(stats, 1, '(a)');
    assert.deepEqual(stats.drawCallsByReason, zeroBreakdown({ other: 1, total: 1, batchCount: 1 }));
  } finally {
    r.dispose();
  }
});

test('M1478 (b) alternating two programs -> per-rule program accounting on every switch', () => {
  const { gl, r } = makeRenderer();
  try {
    const pAlt = gl.createProgram();
    const data = new Float32Array(4 * INSTANCE_STRIDE_FLOATS);
    for (let i = 0; i < 4; i += 1) writeRenderInstance(data, i, boxSpec(i));

    // First switch away from the default program: one baseline draw + one program break.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: data,
      count: 2,
      batchesInfo: [
        { firstInstance: 0, count: 1, program: r.program },
        { firstInstance: 1, count: 1, program: pAlt },
      ],
    });
    const s1 = r.endFrame();
    assert.equal(gl.callsOf('drawArraysInstanced').length, 2);
    assertInvariant(s1, 2, '(b) two programs');
    assert.deepEqual(s1.drawCallsByReason, zeroBreakdown({ other: 1, program: 1, total: 2, batchCount: 2 }));

    // Alternating main/alt/main/alt: first draw is the frame baseline, every
    // later draw breaks on the program change.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: data,
      count: 4,
      batchesInfo: [
        { firstInstance: 0, count: 1, program: r.program },
        { firstInstance: 1, count: 1, program: pAlt },
        { firstInstance: 2, count: 1, program: r.program },
        { firstInstance: 3, count: 1, program: pAlt },
      ],
    });
    const s2 = r.endFrame();
    assert.equal(gl.callsOf('drawArraysInstanced').length, 4);
    assertInvariant(s2, 4, '(b) alternating');
    assert.deepEqual(s2.drawCallsByReason, zeroBreakdown({ other: 1, program: 3, total: 4, batchCount: 4 }));
    assert.equal(s2.programSwitches, 4);
  } finally {
    r.dispose();
  }
});

test('M1478 (c) two different textures -> texture reason increments; same texture merges', () => {
  const { gl, r } = makeRenderer();
  try {
    const texA = gl.createTexture();
    const texB = gl.createTexture();
    const b = new RenderBatcher();
    const splitOut = b.batch([
      texturedSpec(0, 0),
      texturedSpec(1, 0),
      texturedSpec(2, 1),
    ], { textures: [texA, texB] });
    assert.equal(splitOut.drawCalls, 2, 'page 0 then page 1 flushes the batch');

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: splitOut.instances,
      count: splitOut.instanceCount,
      batchesInfo: splitOut.batches,
      textures: [texA, texB],
    });
    const s1 = r.endFrame();
    assert.equal(gl.callsOf('drawArraysInstanced').length, 2);
    assertInvariant(s1, 2, '(c) two textures');
    assert.deepEqual(s1.drawCallsByReason, zeroBreakdown({ other: 1, texture: 1, total: 2, batchCount: 2 }));

    // Same page everywhere: one merged batch, no texture break.
    const mergedOut = b.batch([
      texturedSpec(0, 1),
      texturedSpec(1, 1),
      texturedSpec(2, 1),
    ], { textures: [texA, texB] });
    assert.equal(mergedOut.drawCalls, 1);

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: mergedOut.instances,
      count: mergedOut.instanceCount,
      batchesInfo: mergedOut.batches,
      textures: [texA, texB],
    });
    const s2 = r.endFrame();
    assertInvariant(s2, 1, '(c) same texture');
    assert.deepEqual(s2.drawCallsByReason, zeroBreakdown({ other: 1, total: 1, batchCount: 1 }));
  } finally {
    r.dispose();
  }
});

test('M1478 (d) scissor rect change increments scissor; unchanged scissor merges with no extra draw', () => {
  const { gl, r } = makeRenderer();
  try {
    const items = [boxSpec(0), boxSpec(1), boxSpec(2)];

    // Two rects: items 0/1 share one rect (merge), item 2 breaks on the rect change.
    const changedGroup = groupInstances(items, items.length, {
      meta: [
        { scissor: [0, 0, 50, 50] },
        { scissor: [0, 0, 50, 50] },
        { scissor: [10, 10, 30, 30] },
      ],
    });
    assert.equal(changedGroup.batches.length, 2, 'scissor rect change splits batches');

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: changedGroup.instances,
      count: changedGroup.count,
      batchesInfo: changedGroup.batches,
    });
    const s1 = r.endFrame();
    assert.equal(gl.callsOf('drawArraysInstanced').length, 2);
    assertInvariant(s1, 2, '(d) scissor change');
    assert.deepEqual(s1.drawCallsByReason, zeroBreakdown({ other: 1, scissor: 1, total: 2, batchCount: 2 }));

    // Identical scissor rect: all three items merge into ONE batch / ONE draw.
    const mergedGroup = groupInstances(items, items.length, {
      meta: [
        { scissor: [0, 0, 50, 50] },
        { scissor: [0, 0, 50, 50] },
        { scissor: [0, 0, 50, 50] },
      ],
    });
    assert.equal(mergedGroup.batches.length, 1, 'unchanged scissor stays merged');

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: mergedGroup.instances,
      count: mergedGroup.count,
      batchesInfo: mergedGroup.batches,
    });
    const s2 = r.endFrame();
    assert.equal(gl.callsOf('drawArraysInstanced').length, 1, 'scissor unchanged merged -> no extra draw');
    assertInvariant(s2, 1, '(d) scissor unchanged');
    assert.deepEqual(s2.drawCallsByReason, zeroBreakdown({ other: 1, total: 1, batchCount: 1 }));

    // Disabling then re-enabling scissor between manually split batches also
    // counts as a scissor state change each time.
    const data = new Float32Array(3 * INSTANCE_STRIDE_FLOATS);
    for (let i = 0; i < 3; i += 1) writeRenderInstance(data, i, boxSpec(i));
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: data,
      count: 3,
      batchesInfo: [
        { firstInstance: 0, count: 1, scissor: [0, 0, 50, 50] },
        { firstInstance: 1, count: 1 },
        { firstInstance: 2, count: 1, scissor: [0, 0, 50, 50] },
      ],
    });
    const s3 = r.endFrame();
    assertInvariant(s3, 3, '(d) scissor on/off/on');
    assert.deepEqual(s3.drawCallsByReason, zeroBreakdown({ other: 1, scissor: 2, total: 3, batchCount: 3 }));
    // Scissor GL rect restored to off after the drawPlan (existing behavior).
    assert.equal(gl.state.enabledCaps.has(gl.SCISSOR_TEST), false);
  } finally {
    r.dispose();
  }
});

test('M1478 (e) pass boundary: boot-style cache reset, stand-alone drawPlan split and restoreRendererContextState all attribute pass', () => {
  const { gl, r } = makeRenderer();
  try {
    const texA = gl.createTexture();
    const data = new Float32Array(2 * INSTANCE_STRIDE_FLOATS);
    writeRenderInstance(data, 0, texturedSpec(0, 0));
    writeRenderInstance(data, 1, texturedSpec(1, 0));
    const plan = {
      instances: data,
      count: 2,
      textures: [texA],
      batchesInfo: [{ firstInstance: 0, count: 2 }],
    };

    // 1) Explicit beginFrame frame with a boot-style mid-frame cache reset
    //    (resetRendererFrameCaches -> _applyRenderState re-applied at the
    //    suffix drawPlan). Same program/texture/scissor, yet the state
    //    boundary makes the suffix draw a new pass.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    simulateBootResetRendererFrameCaches(r);
    gl.clearCallLog();
    r.drawPlan(plan);
    assert.equal(gl.callsOf('getParameter').length, 0, 'drawPlan hot loop performs no getParameter queries');
    assert.equal(gl.callsOf('drawArraysInstanced').length, 1);
    const s1 = r.endFrame();
    assertInvariant(s1, 2, '(e) boot reset pass');
    assert.deepEqual(s1.drawCallsByReason, zeroBreakdown({ other: 1, pass: 1, total: 2, batchCount: 2 }));

    // 2) Stand-alone drawPlan calls share one implicit frame (stats accumulate
    //    until endFrame); each call restores and re-applies render state, so
    //    every call after the first starts a new pass.
    gl.clearCallLog();
    r.drawPlan(plan);
    r.drawPlan(plan);
    const s2 = r.endFrame();
    assert.equal(gl.callsOf('drawArraysInstanced').length, 2);
    assertInvariant(s2, 2, '(e) stand-alone split pass');
    assert.deepEqual(s2.drawCallsByReason, zeroBreakdown({ other: 1, pass: 1, total: 2, batchCount: 2 }));

    // 3) Mid-frame restoreRendererContextState handoff (pre-drain rewind)
    //    marks the next AIR draw as a new pass even though the renderer's
    //    binding caches still match.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    assert.equal(r.restoreRendererContextState(), true, 'pre-drain restore succeeds');
    r.drawPlan(plan);
    const s3 = r.endFrame();
    assert.equal(gl.callsOf('drawArraysInstanced').length, 2);
    assertInvariant(s3, 2, '(e) context restore pass');
    assert.deepEqual(s3.drawCallsByReason, zeroBreakdown({ other: 1, pass: 1, total: 2, batchCount: 2 }));
  } finally {
    r.dispose();
  }
});

test('M1478 priority: pass > program > scissor > texture > grad > clip > other when states change together', () => {
  const { gl, r } = makeRenderer();
  try {
    const texA = gl.createTexture();
    const texB = gl.createTexture();
    const pAlt = gl.createProgram();
    const gradA = makeGradientTable([[1, 0, 0, 1], [0, 0, 1, 1]]);
    const gradB = makeGradientTable([[0, 1, 0, 1], [1, 1, 0, 1]]);
    const clipA = makeClipTable(10);
    const clipB = makeClipTable(30);

    const data = new Float32Array(14 * INSTANCE_STRIDE_FLOATS);
    writeRenderInstance(data, 0, boxSpec(0));
    writeRenderInstance(data, 1, texturedSpec(1, 1));
    writeRenderInstance(data, 2, gradientSpec(2));
    writeRenderInstance(data, 3, texturedSpec(3, 0));
    writeRenderInstance(data, 4, gradientSpec(4));
    writeRenderInstance(data, 5, texturedSpec(5, 1));
    writeRenderInstance(data, 6, gradientSpec(6));
    writeRenderInstance(data, 7, texturedSpec(7, 1));
    writeRenderInstance(data, 8, gradientSpec(8));
    writeRenderInstance(data, 9, texturedSpec(9, 1));
    writeRenderInstance(data, 10, gradientSpec(10));
    writeRenderInstance(data, 11, texturedSpec(11, 1));
    writeRenderInstance(data, 12, gradientSpec(12));
    writeRenderInstance(data, 13, boxSpec(1));

    const scissorA = [0, 0, 60, 60];
    const scissorB = [10, 10, 50, 50];
    const plan1 = {
      instances: data,
      count: 13,
      textures: [texA, texB],
      batchesInfo: [
        // draw 0: fresh frame baseline (only default program, no texture/grad/clip/scissor)
        { firstInstance: 0, count: 1 },
        // draw 1: program + scissor + texture + grad + clip all change -> program wins
        { firstInstance: 1, count: 2, program: pAlt, scissor: scissorA, gradTable: gradA, hasClipPath: true, clipTable: clipA },
        // draw 2: scissor + texture + grad + clip change -> scissor wins
        { firstInstance: 3, count: 2, program: pAlt, scissor: scissorB, gradTable: gradB, hasClipPath: true, clipTable: clipB },
        // draw 3: texture + grad + clip change -> texture wins
        { firstInstance: 5, count: 2, program: pAlt, scissor: scissorB, gradTable: gradA, hasClipPath: true, clipTable: clipA },
        // draw 4: grad changes -> grad wins
        { firstInstance: 7, count: 2, program: pAlt, scissor: scissorB, gradTable: gradB, hasClipPath: true, clipTable: clipA },
        // draw 5: clip changes -> clip wins
        { firstInstance: 9, count: 2, program: pAlt, scissor: scissorB, gradTable: gradB, hasClipPath: true, clipTable: clipB },
        // draw 6: identical effective state in a separate batch -> other
        { firstInstance: 11, count: 2, program: pAlt, scissor: scissorB, gradTable: gradB, hasClipPath: true, clipTable: clipB },
      ],
    };

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan1);
    // draw 7: boot-style reset boundary -> pass wins over the program change back to main
    simulateBootResetRendererFrameCaches(r);
    r.drawPlan({
      instances: data,
      count: 14,
      textures: [texA, texB],
      batchesInfo: [{ firstInstance: 13, count: 1 }],
    });
    const stats = r.endFrame();

    assert.equal(gl.callsOf('drawArraysInstanced').length, 8);
    assertInvariant(stats, 8, 'priority chain');
    assert.deepEqual(stats.drawCallsByReason, zeroBreakdown({
      other: 2,
      program: 1,
      scissor: 1,
      texture: 1,
      grad: 1,
      clip: 1,
      pass: 1,
      total: 8,
      batchCount: 8,
    }));
  } finally {
    r.dispose();
  }
});

test('M1478 grad and clip table reasons: table texture changes increment grad/clip, repeated tables do not', () => {
  const { gl, r } = makeRenderer();
  try {
    const gradA = makeGradientTable([[1, 0, 0, 1], [0, 0, 1, 1]]);
    const gradB = makeGradientTable([[0, 1, 0, 1], [1, 1, 0, 1]]);
    const clipA = makeClipTable(10);
    const clipB = makeClipTable(30);
    const data = new Float32Array(4 * INSTANCE_STRIDE_FLOATS);
    writeRenderInstance(data, 0, gradientSpec(0));
    writeRenderInstance(data, 1, gradientSpec(1));
    writeRenderInstance(data, 2, boxSpec(2));
    writeRenderInstance(data, 3, boxSpec(3));

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: data,
      count: 4,
      batchesInfo: [
        { firstInstance: 0, count: 1, gradTable: gradA },
        { firstInstance: 1, count: 1, gradTable: gradB },
        { firstInstance: 2, count: 1, hasClipPath: true, clipTable: clipA },
        { firstInstance: 3, count: 1, hasClipPath: true, clipTable: clipB },
      ],
    });
    const s1 = r.endFrame();
    assertInvariant(s1, 4, 'grad/clip reasons');
    assert.deepEqual(s1.drawCallsByReason, zeroBreakdown({ other: 1, grad: 1, clip: 2, total: 4, batchCount: 4 }));

    // Same grad table across two gradient batches: no grad break.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: data,
      count: 2,
      batchesInfo: [
        { firstInstance: 0, count: 1, gradTable: gradA },
        { firstInstance: 1, count: 1, gradTable: gradA },
      ],
    });
    const s2 = r.endFrame();
    assertInvariant(s2, 2, 'same grad table');
    assert.deepEqual(s2.drawCallsByReason, zeroBreakdown({ other: 2, total: 2, batchCount: 2 }));

    // Same clip table across two clipped batches: no clip break.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: data,
      count: 4,
      batchesInfo: [
        { firstInstance: 2, count: 1, hasClipPath: true, clipTable: clipA },
        { firstInstance: 3, count: 1, hasClipPath: true, clipTable: clipA },
      ],
    });
    const s3 = r.endFrame();
    assertInvariant(s3, 2, 'same clip table');
    assert.deepEqual(s3.drawCallsByReason, zeroBreakdown({ other: 2, total: 2, batchCount: 2 }));
  } finally {
    r.dispose();
  }
});

test('M1478 (f) invariant across M1447 partial uploads, growth, foreign ARRAY_BUFFER binds, page-split runs and frame reset', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 4 });
  try {
    const internalRef = r._stats.drawCallsByReason;
    assert.deepEqual(r.lastFrame.drawCallsByReason, zeroBreakdown(), 'initial lastFrame breakdown is zeroed');

    const source = new Float32Array(4 * INSTANCE_STRIDE_FLOATS);
    for (let i = 0; i < 4; i += 1) writeRenderInstance(source, i, boxSpec(i));
    const plan = { instances: source, count: 4, batchesInfo: [{ firstInstance: 0, count: 4 }] };

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    assertZeroedBreakdown(r._stats, 'fresh frame internal stats');
    assertZeroedBreakdown(r.lastFrame, 'fresh frame lastFrame');
    assert.equal(r._stats.drawCallsByReason, internalRef, 'internal counter object is reused across frames');

    // 1) First drawPlan: full upload, one draw.
    r.drawPlan(plan);
    let glDraws = gl.callsOf('drawArraysInstanced').length;
    assert.equal(glDraws, 1);
    assertInvariant(r.lastFrame, glDraws, 'partial upload base');
    assert.deepEqual(r.lastFrame.drawCallsByReason, zeroBreakdown({ other: 1, total: 1, batchCount: 1 }));

    // 2) Foreign raw ARRAY_BUFFER bind + partial dirty upload (one edited instance).
    const foreign = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, foreign);
    gl.bufferData(gl.ARRAY_BUFFER, 8192, gl.DYNAMIC_DRAW);
    source[1 * INSTANCE_STRIDE_FLOATS + 16] = 0.9;
    r.drawPlan(plan);
    glDraws = gl.callsOf('drawArraysInstanced').length;
    assert.equal(glDraws, 2);
    assertInvariant(r.lastFrame, glDraws, 'foreign bind + partial upload');
    assert.deepEqual(r.lastFrame.drawCallsByReason, zeroBreakdown({ other: 2, total: 2, batchCount: 2 }));
    assert.equal(foreign.byteLength, 8192, 'foreign buffer store untouched');

    // 3) Buffer growth: 8 instances exceeds initialCapacity 4 -> bufferData grow.
    const grown = new Float32Array(8 * INSTANCE_STRIDE_FLOATS);
    for (let i = 0; i < 8; i += 1) writeRenderInstance(grown, i, boxSpec(i));
    gl.bindBuffer(gl.ARRAY_BUFFER, foreign);
    r.drawPlan({ instances: grown, count: 8, batchesInfo: [{ firstInstance: 0, count: 8 }] });
    glDraws = gl.callsOf('drawArraysInstanced').length;
    assert.equal(glDraws, 3);
    assert.ok(r.instanceBufferBytes >= 8 * 160, 'instance buffer grew for 8 instances');
    assert.ok(gl.callsOf('bufferData').length >= 2, 'growth issued bufferData');
    assertInvariant(r.lastFrame, glDraws, 'growth after foreign bind');
    assert.deepEqual(r.lastFrame.drawCallsByReason, zeroBreakdown({ other: 3, total: 3, batchCount: 3 }));

    // 4) Single manual batch over mixed texture pages -> splitMixedPages runs:
    //    batchCount counts the batch once while three draws are attributed
    //    (first main texture bind + two page switches).
    const texA = gl.createTexture();
    const texB = gl.createTexture();
    const mixed = new Float32Array(3 * INSTANCE_STRIDE_FLOATS);
    writeRenderInstance(mixed, 0, texturedSpec(0, 0));
    writeRenderInstance(mixed, 1, texturedSpec(1, 1));
    writeRenderInstance(mixed, 2, texturedSpec(2, 0));
    gl.bindBuffer(gl.ARRAY_BUFFER, foreign);
    r.drawPlan({
      instances: mixed,
      count: 3,
      textures: [texA, texB],
      batchesInfo: [{ firstInstance: 0, count: 3 }],
    });
    glDraws = gl.callsOf('drawArraysInstanced').length;
    assert.equal(glDraws, 6, 'mixed-page batch drew three runs');
    assertInvariant(r.lastFrame, glDraws, 'splitMixedPages');
    assert.deepEqual(r.lastFrame.drawCallsByReason, zeroBreakdown({ other: 3, texture: 3, total: 6, batchCount: 4 }));

    const stats = r.endFrame();
    assertInvariant(stats, glDraws, 'endFrame');
    assert.deepEqual(stats.drawCallsByReason, zeroBreakdown({ other: 3, texture: 3, total: 6, batchCount: 4 }));

    // 5) Next frame resets drawCalls and the breakdown in lockstep (same
    //    reused internal counter object) and only counts the new frame.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    assertZeroedBreakdown(r._stats, 'second frame internal stats');
    assertZeroedBreakdown(r.lastFrame, 'second frame lastFrame');
    assert.equal(r._stats.drawCallsByReason, internalRef, 'reset mutated the reused internal object');
    r.drawPlan(plan);
    const s2 = r.endFrame();
    assertInvariant(s2, 1, 'second frame');
    assert.deepEqual(s2.drawCallsByReason, zeroBreakdown({ other: 1, total: 1, batchCount: 1 }));

    // 6) Empty frame: no draws -> zeroed breakdown, invariant still holds.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    const empty = r.endFrame();
    assertInvariant(empty, 0, 'empty frame');
    assert.deepEqual(empty.drawCallsByReason, zeroBreakdown());
  } finally {
    r.dispose();
  }
});

test('M1478 (g) lastFrame breakdown is a fresh copy: caller mutation never corrupts internal counters or next snapshot', () => {
  const { gl, r } = makeRenderer();
  try {
    const texA = gl.createTexture();
    const texB = gl.createTexture();
    const internalRef = r._stats.drawCallsByReason;
    assert.deepEqual(r.lastFrame.drawCallsByReason, zeroBreakdown(), 'pre-frame snapshot breakdown is zeroed');

    const bTwo = new RenderBatcher();
    const twoPage = bTwo.batch([
      texturedSpec(0, 0),
      texturedSpec(1, 1),
    ], { textures: [texA, texB] });
    assert.equal(twoPage.drawCalls, 2, 'two texture pages split into two batches');
    const bSingle = new RenderBatcher();
    const single = bSingle.batch([boxSpec(0)]);

    const expectedTwo = zeroBreakdown({ other: 1, texture: 1, total: 2, batchCount: 2 });
    const expectedOne = zeroBreakdown({ other: 1, total: 1, batchCount: 1 });

    // Frame 0: drawPlan syncs the view, endFrame re-syncs it.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: twoPage.instances,
      count: twoPage.instanceCount,
      batchesInfo: twoPage.batches,
      textures: [texA, texB],
    });
    const during = r.lastFrame;
    const duringBreakdown = during.drawCallsByReason;
    assert.notEqual(duringBreakdown, internalRef, 'snapshot nested object is a copy, not the internal counter');
    assert.deepEqual(duringBreakdown, expectedTwo);

    // Mutating the returned breakdown must not touch internal stats.
    duringBreakdown.program = 999;
    duringBreakdown.total = -1;
    duringBreakdown.injected = 'caller-junk';
    assert.equal(internalRef.program, 0);
    assert.equal(internalRef.total, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(internalRef, 'injected'), false);

    // endFrame re-syncs with a fresh copy from the internal counters.
    const f0 = r.endFrame();
    assert.equal(r.getStats(), r.lastFrame, 'getStats returns lastFrame');
    assert.equal(f0, during, 'same double-buffered view object within a frame');
    assert.notEqual(f0.drawCallsByReason, duringBreakdown, 're-sync replaces the view breakdown with a fresh copy');
    assert.deepEqual(f0.drawCallsByReason, expectedTwo);
    assert.equal(Object.prototype.hasOwnProperty.call(f0.drawCallsByReason, 'injected'), false);

    // Corrupt frame 0's returned breakdown; frame 1 uses the other view.
    const f0Breakdown = f0.drawCallsByReason;
    f0Breakdown.texture = 42;
    f0Breakdown.injected = true;
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: single.instances, count: single.instanceCount, batchesInfo: single.batches });
    const f1 = r.endFrame();
    assert.notEqual(f1, f0, 'double-buffered lastFrame view alternates per frame');
    assert.notEqual(f1.drawCallsByReason, f0Breakdown);
    assert.deepEqual(f1.drawCallsByReason, expectedOne);
    assert.equal(Object.prototype.hasOwnProperty.call(f1.drawCallsByReason, 'injected'), false);
    assert.equal(internalRef.texture, 0);
    assert.equal(internalRef.other, 1);

    // Frame 2 reuses frame 0's view object; the nested breakdown is freshly
    // replaced so stale caller mutations cannot leak back into the snapshot.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: twoPage.instances,
      count: twoPage.instanceCount,
      batchesInfo: twoPage.batches,
      textures: [texA, texB],
    });
    const f2 = r.endFrame();
    assert.equal(f2, f0, 'third frame reuses the first view object');
    assert.notEqual(f2.drawCallsByReason, f0Breakdown);
    assert.deepEqual(f2.drawCallsByReason, expectedTwo);
    assert.equal(Object.prototype.hasOwnProperty.call(f2.drawCallsByReason, 'injected'), false);
    assert.equal(f0Breakdown.texture, 42, 'detached mutated copy is independent of internal counters');
  } finally {
    r.dispose();
  }
});

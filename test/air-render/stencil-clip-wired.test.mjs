// Phase D: the bit-plane stencil clip stack (air-render/stencil-clip.mjs) is
// wired into the real renderer draw path. Clipped instance runs draw their
// mask geometry into stencil (clear bit -> INVERT coverage) before the content
// draw (STENCIL_TEST + EQUAL(activeMask) + stencilMask(0)), pop clears the bit
// afterwards, and a clip-slot change splits the batch into separate runs.
// The polygon table stays dynamic: 65+ points draw, >4096 throws fail-fast.
// Nonzero polygons go through the ear-clipping path (self-intersecting nonzero
// fails closed); evenodd polygons use exact fan parity. Empty clip regions
// (zero-radius circle/ellipse, zero-area inset, degenerate polygon) skip mask
// geometry and draw content with stencil func NEVER so nothing paints while
// instance stats still account for the run.
// M500: the builtin AIR shader resolves clip coverage per pixel, so builtin
// instances skip the stencil pass. These tests pin the stencil fallback that
// custom program overrides still use, so they construct the renderer with a
// custom program.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { ClipShapeTableBuilder, writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import { MAX_CLIP_POLYGON_POINTS } from '../../src/air-render/shaders.mjs';
import { createMockGL2 } from './mock-gl.mjs';

function createStencilPathRenderer(gl) {
  return createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, program: gl.createProgram() });
}

const TRI_A = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 60, y: 110 }],
};

const TRI_B = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [{ x: 200, y: 20 }, { x: 300, y: 20 }, { x: 250, y: 120 }],
};

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 100],
    color: [1, 0, 0, 1],
    ...extra,
  };
}

function buildSingleBatchPlan(specs) {
  const clipBuilder = new ClipShapeTableBuilder();
  const data = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
  specs.forEach((spec, i) => writeRenderInstance(data, i, spec, undefined, clipBuilder));
  return {
    instances: data,
    count: specs.length,
    clipTable: clipBuilder.build(),
    batchesInfo: [{ firstInstance: 0, count: specs.length }],
  };
}

function instrumentStencilDraws(gl) {
  const events = [];
  const origArrays = gl.drawArrays;
  const origInstanced = gl.drawArraysInstanced;
  gl.drawArrays = (...args) => {
    events.push({
      kind: 'mask',
      mode: args[0],
      count: args[2],
      stencilOp: { ...gl.state.stencilOp },
      stencilFunc: { ...gl.state.stencilFunc },
      stencilMask: gl.state.stencilMask,
      colorMask: gl.state.colorMask.slice(),
      stencilTest: gl.state.enabledCaps.has(gl.STENCIL_TEST),
    });
    return origArrays(...args);
  };
  gl.drawArraysInstanced = (...args) => {
    events.push({
      kind: 'content',
      mode: args[0],
      instanceCount: args[3],
      stencilFunc: { ...gl.state.stencilFunc },
      stencilMask: gl.state.stencilMask,
      colorMask: gl.state.colorMask.slice(),
      stencilTest: gl.state.enabledCaps.has(gl.STENCIL_TEST),
    });
    return origInstanced(...args);
  };
  return events;
}

test('Phase D stencil clip: mask draws precede content and slot changes split the batch into runs', () => {
  const gl = createMockGL2();
  const renderer = createStencilPathRenderer(gl);
  try {
    const plan = buildSingleBatchPlan([
      boxSpec({ resolvedClipPath: TRI_A }),
      boxSpec({ resolvedClipPath: TRI_A }),
      boxSpec({ rect: [400, 10, 20, 20], color: [0, 1, 0, 1] }),
      boxSpec({ rect: [200, 20, 100, 100], resolvedClipPath: TRI_B }),
      boxSpec({ rect: [200, 20, 100, 100], resolvedClipPath: TRI_B }),
    ]);
    const events = instrumentStencilDraws(gl);
    renderer.beginFrame({ clear: false });
    const stats = renderer.drawPlan(plan);
    renderer.endFrame();

    const content = events.filter((e) => e.kind === 'content');
    const masks = events.filter((e) => e.kind === 'mask');
    assert.deepEqual(content.map((e) => e.instanceCount), [2, 1, 2],
      'clip-slot change splits one batch into clipped A / unclipped / clipped B runs');
    assert.equal(stats.clippedInstances, 4, 'clipped instance counter covers both clipped runs');
    assert.equal(masks.length, 6, 'two clipped runs × (clear + INVERT shape + pop clear)');

    // Push order: clear the level bit (ZERO) then draw the shape (INVERT).
    const clear0 = masks[0];
    const invert0 = masks[1];
    assert.equal(clear0.colorMask.every((v) => v === false), true, 'mask writes disable color');
    assert.equal(clear0.stencilOp.dppass, gl.ZERO, 'push clears the level bit first');
    assert.equal(clear0.stencilMask, 1, 'level 0 owns stencil bit 0');
    assert.equal(invert0.stencilOp.dppass, gl.INVERT, 'shape coverage written with INVERT parity');
    assert.equal(invert0.stencilMask, 1);
    assert.ok(invert0.count > 0, 'mask geometry triangles issued');

    // Content draw under the active bit: STENCIL_TEST + EQUAL(mask), stencilMask 0.
    const clippedA = content[0];
    assert.equal(clippedA.mode, gl.TRIANGLE_STRIP);
    assert.equal(clippedA.stencilTest, true, 'content enables STENCIL_TEST');
    assert.equal(clippedA.stencilFunc.func, gl.EQUAL, 'content tests EQUAL against the active mask');
    assert.equal(clippedA.stencilFunc.ref, 1);
    assert.equal(clippedA.stencilFunc.mask, 1);
    assert.equal(clippedA.stencilMask, 0, 'content draws never mutate stencil');
    assert.equal(clippedA.colorMask.every(Boolean), true, 'content restores color writes');

    // Unclipped run restores ambient stencil state.
    const unclipped = content[1];
    assert.equal(unclipped.stencilTest, false, 'unclipped run does not inherit STENCIL_TEST');
    assert.equal(unclipped.stencilFunc.func, gl.ALWAYS);
    assert.equal(unclipped.stencilMask, 0xff);

    // Second clipped run (slot B) re-applies the same bit-plane contract.
    const clippedB = content[2];
    assert.equal(clippedB.stencilTest, true);
    assert.equal(clippedB.stencilFunc.func, gl.EQUAL);
    assert.equal(clippedB.stencilFunc.mask, 1);
    assert.equal(clippedB.stencilMask, 0);

    // Pop clears after each clipped run, in exact sequence.
    assert.equal(masks[2].stencilOp.dppass, gl.ZERO, 'pop clears bit 0 after the first clipped run');
    assert.equal(masks[3].stencilOp.dppass, gl.ZERO, 'second run push clears bit 0');
    assert.equal(masks[4].stencilOp.dppass, gl.INVERT, 'second run shape INVERT');
    assert.equal(masks[5].stencilOp.dppass, gl.ZERO, 'pop clears bit 0 after the second clipped run');

    const i = (ev) => events.indexOf(ev);
    assert.ok(i(masks[0]) < i(masks[1]) && i(masks[1]) < i(clippedA), 'mask clear -> shape -> content');
    assert.ok(i(clippedA) < i(masks[2]) && i(masks[2]) < i(unclipped), 'pop after content before next run');
    assert.ok(i(unclipped) < i(masks[3]) && i(masks[3]) < i(masks[4]) && i(masks[4]) < i(clippedB));
    assert.ok(i(clippedB) < i(masks[5]), 'final pop after the last clipped content');

    // Ambient GL state is restored once the stack is empty.
    assert.equal(gl.state.stencilMask, 0xff);
    assert.equal(gl.state.stencilFunc.func, gl.ALWAYS);
    assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), false);
    assert.equal(gl.state.colorMask.every(Boolean), true);
  } finally {
    renderer.dispose();
  }
});

test('Phase D stencil clip: 65-point polygon clips through the stencil path and >4096 points throws', () => {
  const gl = createMockGL2();
  const renderer = createStencilPathRenderer(gl);
  try {
    const points = Array.from({ length: 65 }, (_, i) => {
      const angle = (i / 65) * Math.PI * 2;
      return { x: 100 + Math.cos(angle) * 40, y: 100 + Math.sin(angle) * 40 };
    });
    const plan = buildSingleBatchPlan([
      boxSpec({ resolvedClipPath: { type: 'polygon', fillRule: 'nonzero', points } }),
    ]);
    const events = instrumentStencilDraws(gl);
    renderer.beginFrame({ clear: false });
    let stats;
    assert.doesNotThrow(() => { stats = renderer.drawPlan(plan); }, 'no 64-point polygon cap');
    renderer.endFrame();
    assert.equal(stats.clippedInstances, 1, '65-point polygon is clipped through the stencil path');
    const shapeMask = events.find((e) => e.kind === 'mask' && e.stencilOp.dppass === gl.INVERT);
    assert.ok(shapeMask && shapeMask.count > 0, '65-point mask geometry issued');
    assert.ok(events.some((e) => e.kind === 'content' && e.instanceCount === 1), 'clipped content drawn');

    const oversize = Array.from({ length: MAX_CLIP_POLYGON_POINTS + 1 }, (_, i) => ({ x: i % 4096, y: i % 7 }));
    assert.throws(
      () => buildSingleBatchPlan([boxSpec({ resolvedClipPath: { type: 'polygon', points: oversize } })]),
      (err) => err && err.code === 'CLIP_POLYGON_POINTS_EXCEEDED',
      'over 4096 polygon points fails fast',
    );
  } finally {
    renderer.dispose();
  }
});

test('Phase D stencil clip: empty clip regions draw content with NEVER and keep stats', () => {
  const gl = createMockGL2();
  const renderer = createStencilPathRenderer(gl);
  try {
    const plan = buildSingleBatchPlan([
      boxSpec({ resolvedClipPath: { type: 'circle', center: { x: 100, y: 100 }, radius: 0 } }),
      boxSpec({ resolvedClipPath: { type: 'inset', rect: { x: 20, y: 20, width: 0, height: 60 }, round: null } }),
      boxSpec({
        resolvedClipPath: {
          type: 'polygon',
          fillRule: 'nonzero',
          points: [{ x: 10, y: 10 }, { x: 60, y: 60 }, { x: 110, y: 110 }],
        },
      }),
    ]);
    const events = instrumentStencilDraws(gl);
    renderer.beginFrame({ clear: false });
    const stats = renderer.drawPlan(plan);
    renderer.endFrame();

    const content = events.filter((e) => e.kind === 'content');
    const masks = events.filter((e) => e.kind === 'mask');
    assert.equal(masks.length, 0, 'empty regions never draw stencil mask geometry');
    assert.equal(content.length, 3, 'each empty clip slot splits into its own content run');
    for (const [idx, ev] of content.entries()) {
      assert.equal(ev.instanceCount, 1, `run ${idx} accounts for its packed instance`);
      assert.equal(ev.stencilTest, true, 'empty clip content enables STENCIL_TEST for the NEVER test');
      assert.equal(ev.stencilFunc.func, 0x0200, 'empty clip content uses stencil func NEVER');
      assert.equal(ev.stencilMask, 0, 'empty clip content never mutates stencil');
      assert.equal(ev.colorMask.every(Boolean), true, 'empty clip content keeps color writes');
    }
    assert.equal(stats.clippedInstances, 3, 'clipped instance counter includes empty-clip runs');
    assert.equal(stats.instanceCount, 3, 'packed empty-clip instances are still accounted for');

    assert.equal(gl.state.stencilMask, 0xff);
    assert.equal(gl.state.stencilFunc.func, gl.ALWAYS);
    assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), false);
    assert.equal(gl.state.colorMask.every(Boolean), true);
  } finally {
    renderer.dispose();
  }
});

test('Phase D stencil clip: concave nonzero polygon ear-clips through the stack', () => {
  const gl = createMockGL2();
  const renderer = createStencilPathRenderer(gl);
  try {
    const lShape = [
      { x: 50, y: 50 }, { x: 150, y: 50 }, { x: 150, y: 100 },
      { x: 100, y: 100 }, { x: 100, y: 150 }, { x: 50, y: 150 },
    ];
    const plan = buildSingleBatchPlan([
      boxSpec({ resolvedClipPath: { type: 'polygon', fillRule: 'nonzero', points: lShape } }),
    ]);
    const events = instrumentStencilDraws(gl);
    renderer.beginFrame({ clear: false });
    let stats;
    assert.doesNotThrow(() => { stats = renderer.drawPlan(plan); }, 'concave nonzero polygon is accepted');
    renderer.endFrame();

    assert.equal(stats.clippedInstances, 1);
    const shapeMask = events.find((e) => e.kind === 'mask' && e.stencilOp.dppass === gl.INVERT);
    assert.ok(shapeMask, 'coverage mask issued');
    assert.equal(shapeMask.mode, gl.TRIANGLES, 'mask geometry drawn as TRIANGLES');
    assert.equal(shapeMask.count, 12, 'ear clipping emits n-2 = 4 triangles (12 vertices) for the 6-point L');
    const content = events.find((e) => e.kind === 'content');
    assert.equal(content.stencilFunc.func, gl.EQUAL);
    assert.equal(content.stencilFunc.ref, 1);
    assert.equal(content.stencilFunc.mask, 1);
  } finally {
    renderer.dispose();
  }
});

const BOWTIE_POINTS = [
  { x: 100, y: 120 }, { x: 200, y: 180 }, { x: 200, y: 120 }, { x: 100, y: 180 },
];

test('Phase D stencil clip: evenodd self-intersecting polygon draws through parity fan', () => {
  const gl = createMockGL2();
  const renderer = createStencilPathRenderer(gl);
  try {
    const plan = buildSingleBatchPlan([
      boxSpec({ resolvedClipPath: { type: 'polygon', fillRule: 'evenodd', points: BOWTIE_POINTS } }),
    ]);
    const events = instrumentStencilDraws(gl);
    renderer.beginFrame({ clear: false });
    let stats;
    assert.doesNotThrow(() => { stats = renderer.drawPlan(plan); }, 'evenodd bowtie accepted');
    renderer.endFrame();

    assert.equal(stats.clippedInstances, 1);
    const shapeMask = events.find((e) => e.kind === 'mask' && e.stencilOp.dppass === gl.INVERT);
    assert.ok(shapeMask && shapeMask.count > 0, 'evenodd parity fan geometry issued');
    const content = events.find((e) => e.kind === 'content');
    assert.equal(content.stencilFunc.func, gl.EQUAL);
    assert.equal(content.stencilFunc.ref, 1);
    assert.equal(content.stencilFunc.mask, 1);
  } finally {
    renderer.dispose();
  }
});

test('Phase D stencil clip: self-intersecting nonzero polygon fails closed before any draw', () => {
  const gl = createMockGL2();
  const renderer = createStencilPathRenderer(gl);
  try {
    const plan = buildSingleBatchPlan([
      boxSpec({ resolvedClipPath: { type: 'polygon', fillRule: 'nonzero', points: BOWTIE_POINTS } }),
    ]);
    const events = instrumentStencilDraws(gl);
    renderer.beginFrame({ clear: false });
    assert.throws(
      () => renderer.drawPlan(plan),
      (err) => err && err.code === 'ERR_STENCIL_CLIP_SELF_INTERSECTING_NONZERO',
      'self-intersecting nonzero clip fails closed',
    );
    assert.equal(events.length, 0, 'no mask or content draw is issued for the rejected polygon');
    try { renderer.endFrame(); } catch { /* frame aborted */ }
  } finally {
    renderer.dispose();
  }
});

test('Phase D stencil clip: CLIP_PATH instance without a resolvable clip shape fails closed', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    // Prepacked instance carrying CLIP_PATH + slot with no clip table at all.
    const data = new Float32Array(INSTANCE_STRIDE_FLOATS);
    writeRenderInstance(data, 0, boxSpec({ resolvedClipPath: TRI_A }));
    // Force the clip flag/slot: writeRenderInstance without a clip table still
    // records resolved geometry; ensure the CLIP_PATH bit + slot 0 are present.
    const paramsIndex = 19;
    data[paramsIndex] = Math.round(data[paramsIndex]) | 0x80;
    const plan = {
      instances: data,
      count: 1,
      batchesInfo: [{ firstInstance: 0, count: 1 }],
    };
    renderer.beginFrame({ clear: false });
    assert.throws(
      () => renderer.drawPlan(plan),
      (err) => err instanceof RenderContractError,
      'missing clip shape throws RenderContractError',
    );
    try { renderer.endFrame(); } catch { /* frame aborted */ }
  } finally {
    renderer.dispose();
  }
});

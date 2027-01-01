// M3 / Phase D residual: stencil clip depth >7 overflow contract and single stencil
// implementation. stencil-clip.mjs is the only bit-plane writer; the renderer routes
// both non-empty clip shapes and empty clip regions through its stack, and a depth >7
// overflow fails closed with a typed RenderContractError (blueprint §4.4/§4.5 until the
// FBO mask overflow layer is wired into the pass graph).
// M500: the builtin AIR shader resolves clip coverage per pixel and skips the stencil
// pass. The renderer-level overflow/pushEmpty tests pin the stencil fallback that
// custom program overrides still use.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { ClipShapeTableBuilder, writeRenderInstance } from '../../src/air-render/batch.mjs';
import {
  MAX_NESTED_STENCIL_DEPTH,
  STENCIL_CLIP_ERROR_CODES,
  createStencilClipStack,
} from '../../src/air-render/stencil-clip.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const GL_NEVER = 0x0200;
const GL_ALWAYS = 0x0207;
const GL_EQUAL = 0x0202;
const GL_KEEP = 0x1e00;

const TRI_A = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 60, y: 110 }],
};

const SEVEN_SHAPES = Array.from({ length: MAX_NESTED_STENCIL_DEPTH }, (_, i) => ({
  kind: 'rect',
  rect: [8 + i, 8 + i, 48 - 2 * i, 48 - 2 * i],
}));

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

function snapshotMockState(gl) {
  return {
    colorMask: gl.state.colorMask.slice(),
    stencilMask: gl.state.stencilMask,
    stencilFunc: { ...gl.state.stencilFunc },
    stencilOp: { ...gl.state.stencilOp },
    stencilTest: gl.state.enabledCaps.has(gl.STENCIL_TEST),
    depthTest: gl.state.enabledCaps.has(gl.DEPTH_TEST),
    blend: gl.state.enabledCaps.has(gl.BLEND),
    cullFace: gl.state.enabledCaps.has(gl.CULL_FACE),
    scissorTest: gl.state.enabledCaps.has(gl.SCISSOR_TEST),
    scissor: gl.state.scissor ? gl.state.scissor.slice() : [0, 0, 300, 150],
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

test('overflowMode throw: depth >7 push fails closed with typed ERR_STENCIL_CLIP_DEPTH_EXCEEDED, stack/GL untouched', () => {
  const gl = createMockGL2();
  const draws = [];
  const drawGeometry = (vertices, mode) => {
    draws.push({ vertexCount: vertices.length / 2, mode });
  };
  const stack = createStencilClipStack(gl, { drawGeometry, overflowMode: 'throw' });
  const ambient = snapshotMockState(gl);
  for (let k = 0; k < MAX_NESTED_STENCIL_DEPTH; k += 1) {
    assert.equal(stack.push(SEVEN_SHAPES[k]).mode, 'stencil');
  }
  const depthBefore = stack.getState().depth;
  const drawsBefore = draws.length;
  const stateCallsBefore = [
    gl.callsOf('stencilMask').length,
    gl.callsOf('stencilFunc').length,
    gl.callsOf('stencilOp').length,
    gl.callsOf('colorMask').length,
  ];

  assert.throws(
    () => stack.push({ kind: 'rect', rect: [20, 20, 24, 24] }),
    (err) => err instanceof RangeError
      && err.code === STENCIL_CLIP_ERROR_CODES.DEPTH_EXCEEDED
      && err.code === 'ERR_STENCIL_CLIP_DEPTH_EXCEEDED'
      && err.depth === 8
      && err.maxDepth === MAX_NESTED_STENCIL_DEPTH
      && err.activeMask === 0x7f
      && />7|depth/i.test(err.message),
    'eighth nested push throws typed DEPTH_EXCEEDED RangeError',
  );
  assert.equal(stack.getState().depth, depthBefore, 'failed push leaves stack unchanged');
  assert.equal(stack.getState().overflowDepth, 0);
  assert.equal(stack.getState().overflow, false);
  assert.equal(stack.getActiveMask(), 0x7f);
  assert.equal(draws.length, drawsBefore, 'failed overflow push issues no mask geometry');
  assert.deepEqual(
    [
      gl.callsOf('stencilMask').length,
      gl.callsOf('stencilFunc').length,
      gl.callsOf('stencilOp').length,
      gl.callsOf('colorMask').length,
    ],
    stateCallsBefore,
    'failed overflow push performs no stencil writer calls',
  );

  // withClip with 8 shapes throws the same typed error and unwinds the 7 pushed levels.
  const gl2 = createMockGL2();
  const stack2 = createStencilClipStack(gl2, { drawGeometry: () => {}, overflowMode: 'throw' });
  const ambient2 = snapshotMockState(gl2);
  assert.throws(
    () => stack2.withClip([...SEVEN_SHAPES, { kind: 'circle', cx: 20, cy: 20, rx: 6 }], () => {}),
    (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.DEPTH_EXCEEDED && err.depth === 8,
  );
  assert.equal(stack2.getState().depth, 0, 'withClip unwinds pushed stencil levels after overflow');
  assert.equal(stack2.getActiveMask(), 0);
  assert.deepEqual(snapshotMockState(gl2), ambient2, 'withClip restores ambient GL state after overflow unwind');

  // Custom maxDepth lowers the budget; overflow fires on the next stencil level.
  const gl3 = createMockGL2();
  const stack3 = createStencilClipStack(gl3, { drawGeometry: () => {}, overflowMode: 'throw', maxDepth: 1 });
  assert.equal(stack3.push(SEVEN_SHAPES[0]).bit, 0x01);
  assert.throws(
    () => stack3.push(SEVEN_SHAPES[1]),
    (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.DEPTH_EXCEEDED
      && err.depth === 2 && err.maxDepth === 1 && err.activeMask === 0x01,
  );
  assert.equal(stack3.getState().depth, 1);

  // Invalid overflowMode fails closed at construction.
  assert.throws(
    () => createStencilClipStack(gl, { drawGeometry, overflowMode: 'skip' }),
    (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_OPTIONS,
  );
  assert.deepEqual(stack.getState().frames[0].bounds, [8, 8, 48, 48]);
  assert.deepEqual(ambient, snapshotMockState(gl));
});

test('default overflowMode keeps the fbo-overflow descriptor contract with zero GL work', () => {
  const gl = createMockGL2();
  const draws = [];
  const stack = createStencilClipStack(gl, {
    drawGeometry: () => { draws.push(1); },
  });
  for (let k = 0; k < MAX_NESTED_STENCIL_DEPTH; k += 1) stack.push(SEVEN_SHAPES[k]);
  const drawsBefore = draws.length;
  const callsBefore = gl.callsOf('colorMask').length;
  const overflow = stack.push({ kind: 'rect', rect: [20, 20, 24, 24] });
  assert.equal(overflow.mode, 'fbo-overflow');
  assert.equal(overflow.reason, 'clip-depth-exceeded');
  assert.equal(overflow.depth, 8);
  assert.equal(overflow.level, null);
  assert.equal(overflow.bit, 0);
  assert.equal(overflow.activeMask, 0x7f);
  assert.equal(overflow.maxDepth, MAX_NESTED_STENCIL_DEPTH);
  assert.equal(draws.length, drawsBefore, 'descriptor overflow push issues no mask geometry');
  assert.equal(gl.callsOf('colorMask').length, callsBefore, 'descriptor overflow push performs no state calls');
  assert.equal(stack.getState().overflowDepth, 1);
  assert.equal(stack.pop().mode, 'fbo-overflow');
  assert.equal(stack.getState().overflowDepth, 0);
});

test('pushEmpty: no mask geometry, NEVER content overlay, bounds validation, ambient restore', () => {
  const gl = createMockGL2();
  const draws = [];
  const stack = createStencilClipStack(gl, {
    drawGeometry: (vertices, mode) => { draws.push({ count: vertices.length / 2, mode }); },
  });
  const ambient = snapshotMockState(gl);

  for (const bad of [[0, 0, -1, 0], [0, 0, 1, -2], [0, 0, 1], 'x', [0, 0, NaN, 1], [0, 0, Infinity, 1]]) {
    assert.throws(
      () => stack.pushEmpty(bad),
      (err) => err instanceof RangeError && err.code === STENCIL_CLIP_ERROR_CODES.INVALID_BOUNDS,
      `pushEmpty(${String(bad)}) rejected`,
    );
  }
  assert.equal(stack.getState().depth, 0);

  const empty = stack.pushEmpty([10, 10, 50, 50]);
  assert.equal(empty.mode, 'empty');
  assert.equal(empty.reason, 'empty-clip');
  assert.equal(empty.depth, 1);
  assert.equal(empty.level, null);
  assert.equal(empty.bit, 0);
  assert.equal(empty.activeMask, 0);
  assert.deepEqual(empty.bounds, [10, 10, 50, 50]);
  assert.equal(draws.length, 0, 'empty clip issues no mask geometry');
  assert.deepEqual(snapshotMockState(gl), ambient, 'pushEmpty alone leaves ambient GL state unchanged');
  assert.equal(stack.getState().emptyDepth, 1);
  assert.equal(stack.getState().empty, true);
  assert.equal(stack.getActiveMask(), 0);

  const desc = stack.prepareForContentDraw();
  assert.equal(desc.mode, 'empty');
  assert.equal(desc.empty, true);
  assert.equal(desc.stencilTest, true);
  assert.equal(desc.stencilFunc, GL_NEVER);
  assert.equal(desc.ref, 0);
  assert.equal(desc.mask, 0xff);
  assert.equal(desc.stencilMask, 0);
  assert.deepEqual(desc.stencilOp, [GL_KEEP, GL_KEEP, GL_KEEP]);
  assert.equal(desc.activeMask, 0);
  assert.equal(desc.depth, 1);
  assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), true);
  assert.equal(gl.state.stencilFunc.func, GL_NEVER);
  assert.equal(gl.state.stencilFunc.ref, 0);
  assert.equal(gl.state.stencilFunc.mask, 0xff);
  assert.equal(gl.state.stencilMask, 0);
  assert.deepEqual(gl.state.stencilOp, { sfail: GL_KEEP, dpfail: GL_KEEP, dppass: GL_KEEP });
  assert.deepEqual(gl.state.colorMask, [true, true, true, true]);
  desc.restore();
  assert.deepEqual(snapshotMockState(gl), ambient, 'descriptor.restore() restores ambient state');

  const popped = stack.pop();
  assert.equal(popped.mode, 'empty');
  assert.equal(popped.depth, 1);
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getState().emptyDepth, 0);
  assert.equal(stack.getState().empty, false);
  assert.deepEqual(snapshotMockState(gl), ambient, 'pop restores ambient state when the stack empties');

  // pop without descriptor.restore() still cleans up the applied NEVER overlay.
  const stack2 = createStencilClipStack(gl, { drawGeometry: () => {} });
  const ambient2 = snapshotMockState(gl);
  stack2.pushEmpty();
  stack2.prepareForContentDraw();
  assert.equal(gl.state.stencilFunc.func, GL_NEVER);
  stack2.pop();
  assert.deepEqual(snapshotMockState(gl), ambient2, 'pop after unprepare restores ambient state');
  // null/undefined bounds default to a zero rect.
  assert.deepEqual(stack2.pushEmpty(null).bounds, [0, 0, 0, 0]);
  stack2.pop();
});

test('pushEmpty nested with stencil levels: empty dominates NEVER, levels keep contiguous bits, pop restores parent state', () => {
  const gl = createMockGL2();
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  const A = { kind: 'rect', rect: [8, 8, 48, 48] };
  const B = { kind: 'circle', cx: 32, cy: 32, rx: 18 };
  const rA = stack.push(A);
  assert.equal(rA.bit, 0x01);
  const empty = stack.pushEmpty();
  assert.equal(empty.depth, 2);
  assert.equal(empty.activeMask, 0x01);

  const d1 = stack.prepareForContentDraw();
  assert.equal(d1.mode, 'empty');
  assert.equal(d1.empty, true);
  assert.equal(d1.stencilFunc, GL_NEVER);
  assert.equal(d1.activeMask, 0x01);
  assert.equal(d1.activeStencilDepth, 1);
  assert.equal(d1.emptyDepth, 1);
  assert.deepEqual([...d1.bits], [1]);
  d1.restore();

  const rB = stack.push(B);
  assert.equal(rB.mode, 'stencil');
  assert.equal(rB.level, 1, 'empty frames do not consume a stencil bit plane');
  assert.equal(rB.bit, 0x02);
  assert.equal(rB.depth, 3);
  const d2 = stack.prepareForContentDraw();
  assert.equal(d2.mode, 'empty');
  assert.equal(d2.empty, true);
  assert.equal(d2.stencilFunc, GL_NEVER);
  assert.equal(d2.activeMask, 0x03);
  assert.deepEqual([...d2.bits], [1, 2]);
  d2.restore();

  // Popping the stencil child leaves the empty frame active -> NEVER overlay.
  const popB = stack.pop();
  assert.equal(popB.mode, 'stencil');
  assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), true);
  assert.equal(gl.state.stencilFunc.func, GL_NEVER);
  assert.equal(gl.state.stencilMask, 0);

  // Popping the empty frame restores the parent's EQUAL activeMask overlay.
  const popEmpty = stack.pop();
  assert.equal(popEmpty.mode, 'empty');
  assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), true);
  assert.equal(gl.state.stencilFunc.func, GL_EQUAL);
  assert.equal(gl.state.stencilFunc.ref, 0x01);
  assert.equal(gl.state.stencilFunc.mask, 0x01);
  assert.equal(gl.state.stencilMask, 0);

  // Final pop restores the entry ambient state.
  const popA = stack.pop();
  assert.equal(popA.mode, 'stencil');
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getState().emptyDepth, 0);
  assert.equal(gl.state.stencilMask, 0xff);
  assert.equal(gl.state.stencilFunc.func, GL_ALWAYS);
  assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), false);
  assert.deepEqual(gl.state.colorMask, [true, true, true, true]);
});

test('renderer: depth >7 overflow fails closed with typed RenderContractError and a balanced stack', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, program: gl.createProgram() });
  try {
    const stack = renderer._ensureStencilClipStack();
    for (const shape of SEVEN_SHAPES) assert.equal(stack.push(shape).mode, 'stencil');
    assert.equal(stack.getState().depth, 7);

    const plan = buildSingleBatchPlan([boxSpec({ resolvedClipPath: TRI_A })]);
    renderer.beginFrame({ clear: false });
    const drawsBefore = gl.state.draws.length;

    let thrown = null;
    try {
      renderer.drawPlan(plan);
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof RenderContractError, 'overflow throws RenderContractError');
    assert.equal(thrown.code, 'RENDER_CONTRACT_INVALID');
    assert.equal(thrown.errors.length, 1);
    assert.equal(thrown.errors[0].field, 'clip-path');
    assert.equal(thrown.errors[0].code, 'ERR_STENCIL_CLIP_DEPTH_EXCEEDED');
    assert.equal(thrown.errors[0].code, STENCIL_CLIP_ERROR_CODES.DEPTH_EXCEEDED);
    assert.equal(thrown.errors[0].valueSummary, 'depth=8');
    assert.match(thrown.errors[0].reason, />7 levels/);
    assert.match(thrown.errors[0].reason, /FBO mask overflow layer/);
    assert.equal(stack.getState().depth, 7, 'overflow frame was popped (no stack leak)');
    assert.equal(stack.getState().overflowDepth, 0);
    assert.equal(gl.state.draws.length, drawsBefore, 'no mask or content draw issued for rejected overflow');

    try { renderer.endFrame(); } catch { /* frame aborted after contract error */ }
    for (let i = 0; i < 7; i += 1) stack.pop();
    assert.equal(stack.getState().depth, 0);
    assert.equal(gl.state.stencilMask, 0xff);
    assert.equal(gl.state.stencilFunc.func, GL_ALWAYS);
    assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), false);
  } finally {
    renderer.dispose();
  }
});

test('renderer: empty clip slots route through stencil-clip pushEmpty with NEVER content and zero mask draws', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, program: gl.createProgram() });
  try {
    const stack = renderer._ensureStencilClipStack();
    let pushEmptyCalls = 0;
    const origPushEmpty = stack.pushEmpty.bind(stack);
    stack.pushEmpty = (...args) => {
      pushEmptyCalls += 1;
      return origPushEmpty(...args);
    };
    const plan = buildSingleBatchPlan([
      boxSpec({ resolvedClipPath: { type: 'circle', center: { x: 100, y: 100 }, radius: 0 } }),
      boxSpec({
        rect: [200, 10, 40, 40],
        color: [0, 1, 0, 1],
        resolvedClipPath: { type: 'inset', rect: { x: 20, y: 20, width: 0, height: 60 }, round: null },
      }),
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

    assert.equal(pushEmptyCalls, 3, 'every empty clip slot goes through stencil-clip pushEmpty');
    const masks = events.filter((e) => e.kind === 'mask');
    const content = events.filter((e) => e.kind === 'content');
    assert.equal(masks.length, 0, 'empty clip regions issue no stencil mask geometry');
    assert.equal(content.length, 3, 'each empty slot splits into its own content run');
    for (const [idx, ev] of content.entries()) {
      assert.equal(ev.instanceCount, 1, `run ${idx} accounts for its packed instance`);
      assert.equal(ev.stencilTest, true);
      assert.equal(ev.stencilFunc.func, GL_NEVER, 'empty clip content tests NEVER');
      assert.equal(ev.stencilFunc.ref, 0);
      assert.equal(ev.stencilFunc.mask, 0xff);
      assert.equal(ev.stencilMask, 0, 'empty clip content never mutates stencil');
      assert.equal(ev.colorMask.every(Boolean), true);
    }
    assert.equal(stats.clippedInstances, 3);
    assert.equal(stats.instanceCount, 3);
    assert.equal(stack.getState().depth, 0);
    assert.equal(gl.state.stencilMask, 0xff);
    assert.equal(gl.state.stencilFunc.func, GL_ALWAYS);
    assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), false);
    assert.equal(gl.state.colorMask.every(Boolean), true);
  } finally {
    renderer.dispose();
  }
});

test('single stencil implementation: renderer/batch own no inline stencil writer or bit-plane code', () => {
  const rendererSource = readFileSync(new URL('../../src/air-render/renderer.mjs', import.meta.url), 'utf8');
  const batchSource = readFileSync(new URL('../../src/air-render/batch.mjs', import.meta.url), 'utf8');
  assert.ok(rendererSource.includes("import { createStencilClipStack, STENCIL_CLIP_ERROR_CODES } from './stencil-clip.mjs';"));
  assert.ok(rendererSource.includes('createStencilClipStack(gl, { drawGeometry })'));
  assert.ok(rendererSource.includes('stack.pushEmpty()'), 'empty clip regions use stencil-clip pushEmpty');

  // Mask-bit writes / content overlays / empty NEVER state live only in stencil-clip.mjs.
  for (const call of ['.stencilOp(', '.stencilFunc(', '.stencilMask(']) {
    assert.equal(rendererSource.includes(call), false, `renderer must not call raw ${call.slice(1)}`);
    assert.equal(batchSource.includes(call), false, `batch must not call raw ${call.slice(1)}`);
  }
  assert.equal(/0x150a|0x0404\b|INVERT/.test(rendererSource), false, 'renderer carries no inline INVERT bit-plane mask writer');
  assert.equal(/0x150a|INVERT/.test(batchSource), false, 'batch carries no inline bit-plane mask writer');
});

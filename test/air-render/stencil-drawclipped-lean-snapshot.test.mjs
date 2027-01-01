// M478 STENCILPERF: drawClipped must not poll the full ~27-param ambient GL
// snapshot per clipped item. The hot path now reads only the fields mask-build,
// stencil writes and scissor hooks can mutate (colorMask, the five capability
// bits, STENCIL_WRITEMASK, front stencil func/op; SCISSOR_BOX only when a hook
// is installed), and the exported captureGlState/restoreGlState pair keeps its
// standalone contract.
//
// Invariants under test:
//   1. a full drawClipped push -> content -> pop run issues a small, constant
//      number of getParameter/isEnabled queries per clipped box (no per-box
//      full snapshot, no wrapper chain growth across 10 boxes);
//   2. every ambient field pinned by M475 (colorMask, STENCIL_TEST, DEPTH_TEST,
//      BLEND, CULL_FACE, SCISSOR_TEST, scissorBox, stencilMask, stencilFunc,
//      stencilOp) is byte-identical to the entry baseline after each box,
//      including the hostile setClipScissor hook scenario;
//   3. throwing content and throwing geometry still restore the same baseline.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createStencilClipStack } from '../../src/air-render/stencil-clip.mjs';
import { createMockGL2 } from './mock-gl.mjs';

function readGlState(gl) {
  return {
    stencilTest: gl.isEnabled(gl.STENCIL_TEST),
    depthTest: gl.isEnabled(gl.DEPTH_TEST),
    blend: gl.isEnabled(gl.BLEND),
    cullFace: gl.isEnabled(gl.CULL_FACE),
    scissorTest: gl.isEnabled(gl.SCISSOR_TEST),
    colorMask: gl.getParameter(gl.COLOR_WRITEMASK).slice(),
    scissorBox: gl.getParameter(gl.SCISSOR_BOX).slice(),
    stencilMask: gl.getParameter(gl.STENCIL_WRITEMASK),
    stencilFunc: {
      func: gl.getParameter(gl.STENCIL_FUNC),
      ref: gl.getParameter(gl.STENCIL_REF),
      mask: gl.getParameter(gl.STENCIL_VALUE_MASK),
    },
    stencilOp: {
      sfail: gl.getParameter(gl.STENCIL_FAIL),
      dpfail: gl.getParameter(gl.STENCIL_PASS_DEPTH_FAIL),
      dppass: gl.getParameter(gl.STENCIL_PASS_DEPTH_PASS),
    },
  };
}

function instrumentQueries(gl) {
  const counts = { getParameter: 0, isEnabled: 0 };
  const gp = gl.getParameter;
  gl.getParameter = (...args) => {
    counts.getParameter += 1;
    return gp(...args);
  };
  const ie = gl.isEnabled;
  gl.isEnabled = (...args) => {
    counts.isEnabled += 1;
    return ie(...args);
  };
  return counts;
}

function setAmbient(gl) {
  gl.colorMask(true, false, true, false);
  gl.enable(gl.STENCIL_TEST);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.enable(gl.CULL_FACE);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(3, 4, 50, 60);
  gl.stencilMask(0x55);
  gl.stencilFunc(gl.EQUAL, 7, 0x55);
  gl.stencilOp(gl.REPLACE, gl.KEEP, gl.INVERT);
}

function boxShape(x) {
  return { kind: 'rect', rect: [x, 10, 100, 40] };
}

test('M478 drawClipped lean snapshot: per-box GL queries stay a small constant across 10 boxes', () => {
  const gl = createMockGL2();
  setAmbient(gl);
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  const baseline = readGlState(gl);
  const counts = instrumentQueries(gl);

  let firstBox = null;
  let drawQueries = 0;
  for (let i = 0; i < 10; i += 1) {
    const gpBefore = counts.getParameter;
    const ieBefore = counts.isEnabled;
    stack.drawClipped(boxShape(10 + i * 120), () => {});
    const perBox = (counts.getParameter - gpBefore) + (counts.isEnabled - ieBefore);
    if (i === 0) firstBox = perBox;
    drawQueries += perBox;
    assert.ok(perBox <= 18, `box ${i}: lean snapshot must query at most 18 params, got ${perBox}`);
    assert.equal(perBox, firstBox, `box ${i}: query count is constant (no per-box growth)`);
    assert.deepEqual(readGlState(gl), baseline, `box ${i}: ambient state restored byte-identically`);
    assert.equal(stack.getState().depth, 0);
  }
  // Old full captureGlState polled ~27 params per box (9 numeric + 1 colorMask
  // + 1 scissorBox + 5 isEnabled + 7 back-face reads when readable).
  assert.ok(drawQueries <= 10 * 18, `10 boxes must stay well under the legacy 10x27 snapshot budget, got ${drawQueries}`);
});

test('M478 drawClipped lean snapshot: hostile setClipScissor hook cannot leak scissor or color state', () => {
  const gl = createMockGL2();
  setAmbient(gl);
  const stack = createStencilClipStack(gl, {
    drawGeometry: () => {},
    setClipScissor: (bounds) => {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(bounds[0], bounds[1], bounds[2], bounds[3]);
      gl.colorMask(false, false, false, false);
    },
  });
  const baseline = readGlState(gl);
  for (let i = 0; i < 3; i += 1) {
    stack.drawClipped(boxShape(10 + i * 120), () => {});
    assert.deepEqual(readGlState(gl), baseline, `hook box ${i}: hook side effects restored`);
  }
});

test('M478 drawClipped lean snapshot: throwing content and throwing geometry restore ambient state', () => {
  const gl = createMockGL2();
  setAmbient(gl);
  const baseline = readGlState(gl);
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  assert.throws(() => stack.drawClipped(boxShape(10), () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(readGlState(gl), baseline, 'throwing content restores baseline');
  assert.equal(stack.getState().depth, 0);

  const throwGl = createMockGL2();
  setAmbient(throwGl);
  const throwBaseline = readGlState(throwGl);
  const throwStack = createStencilClipStack(throwGl, {
    drawGeometry: () => { throw new Error('geom'); },
  });
  assert.throws(() => throwStack.drawClipped(boxShape(10), () => {}), /geom/);
  assert.deepEqual(readGlState(throwGl), throwBaseline, 'throwing geometry restores baseline');
  assert.equal(throwStack.getState().depth, 0);
});

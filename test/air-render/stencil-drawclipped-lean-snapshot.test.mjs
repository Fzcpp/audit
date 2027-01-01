// M478 STENCILPERF: drawClipped must not poll the full ambient GL snapshot per
// clipped item. The hot path reads only the fields mask-build, stencil writes
// and scissor hooks can mutate (colorMask, the five capability bits,
// STENCIL_WRITEMASK, front stencil func/op, back-face stencil state when
// readable; SCISSOR_BOX only when a hook is installed), and the exported
// captureGlState/restoreGlState pair keeps its standalone contract. It reduces
// per-drawClipped getParameter reads from 16 to 15 on back-readable GL and
// eliminates stencil*Separate replays when back matches front while restoring
// back-face state losslessly.
//
// Invariants under test (R1: the fake GL models FRONT and BACK stencil faces
// separately so a missing back-face restore is observable):
//   1. back != front ambient stencil state survives a full drawClipped cycle
//      byte-identically on BOTH faces;
//   2. back == front ambient state issues ZERO stencil*Separate calls and a
//      bounded, constant number of getParameter queries per box across 10 boxes;
//   3. every ambient field pinned by M475 (colorMask, STENCIL_TEST, DEPTH_TEST,
//      BLEND, CULL_FACE, SCISSOR_TEST, scissorBox, stencilMask, stencilFunc,
//      stencilOp) is restored after each box, including the hostile
//      setClipScissor hook scenario;
//   4. throwing content and throwing geometry still restore the same baseline.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createStencilClipStack } from '../../src/air-render/stencil-clip.mjs';

const GL = Object.freeze({
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  BLEND: 0x0be2,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  COLOR_WRITEMASK: 0x0c23,
  SCISSOR_BOX: 0x0c10,
  STENCIL_WRITEMASK: 0x0b98,
  STENCIL_FUNC: 0x0b92,
  STENCIL_REF: 0x0b97,
  STENCIL_VALUE_MASK: 0x0b93,
  STENCIL_FAIL: 0x0b94,
  STENCIL_PASS_DEPTH_FAIL: 0x0b95,
  STENCIL_PASS_DEPTH_PASS: 0x0b96,
  STENCIL_BACK_FUNC: 0x8800,
  STENCIL_BACK_REF: 0x8ca3,
  STENCIL_BACK_VALUE_MASK: 0x8ca4,
  STENCIL_BACK_WRITEMASK: 0x8ca5,
  STENCIL_BACK_FAIL: 0x8801,
  STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802,
  STENCIL_BACK_PASS_DEPTH_PASS: 0x8803,
  FRONT: 0x0404,
  BACK: 0x0405,
  ALWAYS: 0x0207,
  EQUAL: 0x0202,
  NOTEQUAL: 0x0205,
  LEQUAL: 0x0203,
  KEEP: 0x1e00,
  ZERO: 0,
  REPLACE: 0x1e01,
  INVERT: 0x150a,
  TRIANGLES: 0x0004,
});

// Self-contained WebGL2 mock with independent FRONT/BACK stencil faces and
// query counters. `backReadable: false` makes STENCIL_BACK_* getParameter
// return undefined (minimal-context behaviour).
function createFakeGL({ backReadable = true } = {}) {
  const caps = new Set();
  let colorMask = [true, true, true, true];
  let scissorBox = [0, 0, 300, 150];
  const front = { writeMask: 0xff, func: GL.ALWAYS, ref: 0, mask: 0xff, sfail: GL.KEEP, dpfail: GL.KEEP, dppass: GL.KEEP };
  const back = { ...front };
  const counts = { getParameter: 0, isEnabled: 0, separate: 0 };
  const faceOf = (face) => (face === GL.BACK ? back : front);

  const gl = {
    ...GL,
    counts,
    resetCounts() {
      counts.getParameter = 0;
      counts.isEnabled = 0;
      counts.separate = 0;
    },
    snapshot() {
      return {
        caps: [...caps].sort((a, b) => a - b),
        colorMask: colorMask.slice(),
        scissorBox: scissorBox.slice(),
        front: { ...front },
        back: { ...back },
      };
    },
    enable(cap) { caps.add(cap); },
    disable(cap) { caps.delete(cap); },
    isEnabled(cap) {
      counts.isEnabled += 1;
      return caps.has(cap);
    },
    colorMask(r, g, b, a) {
      colorMask = [!!r, !!g, !!b, !!a];
    },
    scissor(x, y, w, h) {
      scissorBox = [x, y, w, h];
    },
    stencilMask(mask) {
      const v = Number(mask) & 0xff;
      front.writeMask = v;
      back.writeMask = v;
    },
    stencilFunc(func, ref, mask) {
      const r = Number(ref) & 0xff;
      const m = Number(mask) & 0xff;
      front.func = func;
      front.ref = r;
      front.mask = m;
      back.func = func;
      back.ref = r;
      back.mask = m;
    },
    stencilOp(sfail, dpfail, dppass) {
      front.sfail = sfail;
      front.dpfail = dpfail;
      front.dppass = dppass;
      back.sfail = sfail;
      back.dpfail = dpfail;
      back.dppass = dppass;
    },
    stencilMaskSeparate(face, mask) {
      counts.separate += 1;
      faceOf(face).writeMask = Number(mask) & 0xff;
    },
    stencilFuncSeparate(face, func, ref, mask) {
      counts.separate += 1;
      const f = faceOf(face);
      f.func = func;
      f.ref = Number(ref) & 0xff;
      f.mask = Number(mask) & 0xff;
    },
    stencilOpSeparate(face, sfail, dpfail, dppass) {
      counts.separate += 1;
      const f = faceOf(face);
      f.sfail = sfail;
      f.dpfail = dpfail;
      f.dppass = dppass;
    },
    getParameter(pname) {
      counts.getParameter += 1;
      switch (pname) {
        case GL.COLOR_WRITEMASK: return colorMask.slice();
        case GL.SCISSOR_BOX: return scissorBox.slice();
        case GL.STENCIL_WRITEMASK: return front.writeMask;
        case GL.STENCIL_FUNC: return front.func;
        case GL.STENCIL_REF: return front.ref;
        case GL.STENCIL_VALUE_MASK: return front.mask;
        case GL.STENCIL_FAIL: return front.sfail;
        case GL.STENCIL_PASS_DEPTH_FAIL: return front.dpfail;
        case GL.STENCIL_PASS_DEPTH_PASS: return front.dppass;
        case GL.STENCIL_BACK_FUNC: return backReadable ? back.func : undefined;
        case GL.STENCIL_BACK_REF: return backReadable ? back.ref : undefined;
        case GL.STENCIL_BACK_VALUE_MASK: return backReadable ? back.mask : undefined;
        case GL.STENCIL_BACK_WRITEMASK: return backReadable ? back.writeMask : undefined;
        case GL.STENCIL_BACK_FAIL: return backReadable ? back.sfail : undefined;
        case GL.STENCIL_BACK_PASS_DEPTH_FAIL: return backReadable ? back.dpfail : undefined;
        case GL.STENCIL_BACK_PASS_DEPTH_PASS: return backReadable ? back.dppass : undefined;
        default: return undefined;
      }
    },
  };
  return gl;
}

function setAmbientFrontBack(gl) {
  gl.colorMask(true, false, true, false);
  gl.enable(gl.STENCIL_TEST);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.enable(gl.CULL_FACE);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(3, 4, 50, 60);
  gl.stencilMask(0xff);
  gl.stencilFunc(gl.ALWAYS, 0, 0xff);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
  gl.stencilMaskSeparate(gl.BACK, 0x0f);
  gl.stencilFuncSeparate(gl.BACK, gl.NOTEQUAL, 3, 0x3c);
  gl.stencilOpSeparate(gl.BACK, gl.INVERT, gl.KEEP, gl.ZERO);
  gl.resetCounts();
}

function boxShape(x) {
  return { kind: 'rect', rect: [x, 10, 100, 40] };
}

test('M478 drawClipped lean snapshot: back-face stencil state distinct from front is restored byte-identically', () => {
  const gl = createFakeGL({ backReadable: true });
  setAmbientFrontBack(gl);
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  const baseline = gl.snapshot();
  assert.notDeepEqual(baseline.back, baseline.front, 'fixture: back and front start distinct');
  for (let i = 0; i < 3; i += 1) {
    stack.drawClipped(boxShape(10 + i * 120), () => {});
    assert.deepEqual(gl.snapshot().front, baseline.front, `box ${i}: front stencil state restored`);
    assert.deepEqual(gl.snapshot().back, baseline.back, `box ${i}: back stencil state restored`);
    assert.deepEqual(gl.snapshot(), baseline, `box ${i}: full ambient state restored`);
    assert.equal(stack.getState().depth, 0);
  }
});

test('M478 drawClipped lean snapshot: back == front runs zero stencil*Separate calls and bounded queries', () => {
  const gl = createFakeGL({ backReadable: true });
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
  gl.resetCounts();
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  const baseline = gl.snapshot();
  assert.deepEqual(baseline.back, baseline.front, 'fixture: back equals front');

  let firstBoxGetParameter = null;
  let totalGetParameter = 0;
  for (let i = 0; i < 10; i += 1) {
    const before = gl.counts.getParameter;
    stack.drawClipped(boxShape(10 + i * 120), () => {});
    const perBox = gl.counts.getParameter - before;
    if (i === 0) firstBoxGetParameter = perBox;
    totalGetParameter += perBox;
    assert.ok(perBox <= 15, `box ${i}: back-readable lean snapshot must query at most 15 getParameter (legacy baseline is 16), got ${perBox}`);
    assert.equal(perBox, firstBoxGetParameter, `box ${i}: query count is constant (no per-box growth)`);
    assert.deepEqual(gl.snapshot(), baseline, `box ${i}: ambient state restored byte-identically`);
    assert.equal(stack.getState().depth, 0);
  }
  assert.equal(gl.counts.separate, 0, 'back == front must issue zero stencil*Separate calls');
  assert.ok(totalGetParameter <= 10 * 15, `10 boxes stay bounded (got ${totalGetParameter})`);
  // Legacy full captureGlState read 16 params per box on this context (9 front
  // numeric + colorMask + 5 caps + 7 back, minus isEnabled caps), so the lean
  // path must stay strictly below that.
  assert.ok(firstBoxGetParameter < 16, `lean path (${firstBoxGetParameter}) must beat the legacy 16-param snapshot`);
});

test('M478 drawClipped lean snapshot: back-unreadable context stays at <= 10 getParameter per box', () => {
  const gl = createFakeGL({ backReadable: false });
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
  gl.resetCounts();
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  const baseline = gl.snapshot();
  const before = gl.counts.getParameter;
  stack.drawClipped(boxShape(10), () => {});
  const perBox = gl.counts.getParameter - before;
  assert.ok(perBox <= 10, `back-unreadable lean snapshot must query at most 10 getParameter, got ${perBox}`);
  assert.equal(gl.counts.separate, 0, 'no Separate calls when back state is not captured');
  assert.deepEqual(gl.snapshot(), baseline, 'ambient state restored byte-identically');
});

test('M478 drawClipped lean snapshot: hostile setClipScissor hook cannot leak scissor or color state', () => {
  const gl = createFakeGL({ backReadable: true });
  setAmbientFrontBack(gl);
  const stack = createStencilClipStack(gl, {
    drawGeometry: () => {},
    setClipScissor: (bounds) => {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(bounds[0], bounds[1], bounds[2], bounds[3]);
      gl.colorMask(false, false, false, false);
    },
  });
  const baseline = gl.snapshot();
  for (let i = 0; i < 3; i += 1) {
    stack.drawClipped(boxShape(10 + i * 120), () => {});
    assert.deepEqual(gl.snapshot(), baseline, `hook box ${i}: hook side effects restored`);
  }
});

test('M478 drawClipped lean snapshot: throwing content and throwing geometry restore ambient state', () => {
  const gl = createFakeGL({ backReadable: true });
  setAmbientFrontBack(gl);
  const baseline = gl.snapshot();
  const stack = createStencilClipStack(gl, { drawGeometry: () => {} });
  assert.throws(() => stack.drawClipped(boxShape(10), () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(gl.snapshot(), baseline, 'throwing content restores baseline');
  assert.equal(stack.getState().depth, 0);

  const throwGl = createFakeGL({ backReadable: true });
  setAmbientFrontBack(throwGl);
  const throwBaseline = throwGl.snapshot();
  const throwStack = createStencilClipStack(throwGl, {
    drawGeometry: () => { throw new Error('geom'); },
  });
  assert.throws(() => throwStack.drawClipped(boxShape(10), () => {}), /geom/);
  assert.deepEqual(throwGl.snapshot(), throwBaseline, 'throwing geometry restores baseline');
  assert.equal(throwStack.getState().depth, 0);
});

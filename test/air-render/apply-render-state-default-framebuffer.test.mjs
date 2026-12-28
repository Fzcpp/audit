// M1390: _applyRenderState must explicitly bind the default framebuffer.
//
// Regression shape (M1314 finding #3): AIR never binds FRAMEBUFFER — it
// assumed the default framebuffer (null) was still bound. If foreign game
// code (e.g. a Three.js EffectComposer mid-pass) left its render target /
// FBO bound when an AIR frame or drawPlan ran, AIR's UI quads painted
// into the game's offscreen target instead of the canvas. The snapshot
// paths already record and restore the foreign FRAMEBUFFER binding, but
// nothing forced the default framebuffer *during* AIR draws on every
// entry path (explicit beginFrame, stand-alone drawPlan, and the
// post-split-drain suffix drawPlan that re-applies render state).
//
// These tests pin, with a mock GL tracking the current bindings:
// - during every AIR draw the draw/read/overall framebuffer is null
//   (WebGL default framebuffer);
// - after the AIR frame finishes the exact foreign binding is restored
//   (the game's render target is not stolen / left null);
// - the stand-alone drawPlan entry snapshot likewise restores it;
// - the explicit-frame boot split-drain bracket (restoreRendererContextState
//   before the game pass, cache reset, suffix drawPlan) also draws to null
//   and leaves the foreign binding intact;
// - a GL without bindFramebuffer never crashes _applyRenderState.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const FRAMEBUFFER = 0x8d40;
const READ_FRAMEBUFFER = 0x8ca8;
const DRAW_FRAMEBUFFER = 0x8ca9;
const FRAMEBUFFER_BINDING = 0x8ca6;
const READ_FRAMEBUFFER_BINDING = 0x8caa;
const DRAW_FRAMEBUFFER_BINDING = 0x8ca9;

// Extend the shared mock with WebGL2 framebuffer bindings. The mock file
// itself is shared by many suites and stays untouched here (mirrors the
// extension shape in shared-gl-state-m989.test.mjs, plus per-draw capture).
function extendMockGL(gl) {
  Object.assign(gl, {
    FRAMEBUFFER,
    READ_FRAMEBUFFER,
    DRAW_FRAMEBUFFER,
    FRAMEBUFFER_BINDING,
    READ_FRAMEBUFFER_BINDING,
    DRAW_FRAMEBUFFER_BINDING,
  });
  const s = gl.state;
  s.framebuffer = null;
  s.readFramebuffer = null;
  s.drawFramebuffer = null;
  s.bindFramebufferCalls = [];
  s.framebufferAtDraw = [];
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === FRAMEBUFFER_BINDING) return s.framebuffer;
    if (pname === READ_FRAMEBUFFER_BINDING) return s.readFramebuffer;
    if (pname === DRAW_FRAMEBUFFER_BINDING) return s.drawFramebuffer;
    return baseGetParameter(pname);
  };
  gl.bindFramebuffer = (target, fbo) => {
    s.bindFramebufferCalls.push([target, fbo]);
    const value = fbo || null;
    if (target === FRAMEBUFFER) {
      s.framebuffer = value;
      s.readFramebuffer = value;
      s.drawFramebuffer = value;
    } else if (target === READ_FRAMEBUFFER) {
      s.readFramebuffer = value;
    } else if (target === DRAW_FRAMEBUFFER) {
      s.drawFramebuffer = value;
    }
  };
  // Record the bindings at every real draw so tests can prove AIR never
  // drew into the foreign target (drawArraysInstanced is the AIR draw call).
  const baseDraw = gl.drawArraysInstanced;
  gl.drawArraysInstanced = (...args) => {
    s.framebufferAtDraw.push({
      framebuffer: s.framebuffer,
      readFramebuffer: s.readFramebuffer,
      drawFramebuffer: s.drawFramebuffer,
    });
    return baseDraw(...args);
  };
  return gl;
}

function readFboState(gl) {
  const s = gl.state;
  return {
    framebuffer: s.framebuffer,
    readFramebuffer: s.readFramebuffer,
    drawFramebuffer: s.drawFramebuffer,
  };
}

function assertDrawsOnDefault(gl, expectedDraws, label) {
  const atDraw = gl.state.framebufferAtDraw;
  assert.equal(atDraw.length, expectedDraws, `${label}: expected ${expectedDraws} AIR draws`);
  for (let i = 0; i < atDraw.length; i += 1) {
    assert.equal(atDraw[i].framebuffer, null, `${label}: draw ${i} overall FRAMEBUFFER must be the default framebuffer (null)`);
    assert.equal(atDraw[i].readFramebuffer, null, `${label}: draw ${i} READ_FRAMEBUFFER must be null`);
    assert.equal(atDraw[i].drawFramebuffer, null, `${label}: draw ${i} DRAW_FRAMEBUFFER must be null`);
  }
}

function airDraw(r) {
  return r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1 }],
  });
}

// Mirror of boot.mjs resetRendererFrameCaches (the renderer fields relevant
// here): boot runs it after every split drain so the suffix drawPlan
// re-applies AIR render state. Replicated per blend-handoff-roundtrip test.
function resetFrameCachesLikeBoot(r) {
  r._vaoBoundThisFrame = false;
  r._stateReadyThisFrame = false;
  r._frameProgram = null;
  r._frameTexture = null;
  r._frameGradTexture = null;
  r._frameClipTexture = null;
  r._samplersProgram = null;
  r._uniformsDirty = true;
  r._foreignDirty = true;
  r._scissorOn = false;
}

test('m1390 explicit beginFrame frame draws to default framebuffer and restores game FBO at endFrame', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const gameFbo = { __mockFbo: true, id: 1390 };
  gl.bindFramebuffer(gl.FRAMEBUFFER, gameFbo);
  gl.state.bindFramebufferCalls.length = 0;
  gl.state.framebufferAtDraw.length = 0;

  r.beginFrame({ clear: false });
  const stats = airDraw(r);
  assert.equal(stats.drawCalls, 1, 'draw actually happened');
  assertDrawsOnDefault(gl, 1, 'explicit frame');
  assert.equal(gl.state.framebuffer, null, 'default framebuffer stays bound during the open AIR frame');

  r.endFrame();
  assert.deepEqual(readFboState(gl), {
    framebuffer: gameFbo,
    readFramebuffer: gameFbo,
    drawFramebuffer: gameFbo,
  }, 'endFrame restores the exact foreign game FBO (not left null)');
});

test('m1390 stand-alone drawPlan draws to default framebuffer and restores game FBO after the call', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const gameFbo = { __mockFbo: true, id: 1391 };
  gl.bindFramebuffer(gl.FRAMEBUFFER, gameFbo);
  gl.state.framebufferAtDraw.length = 0;

  const stats = airDraw(r);
  assert.equal(stats.drawCalls, 1, 'draw actually happened');
  assertDrawsOnDefault(gl, 1, 'stand-alone drawPlan');
  assert.deepEqual(readFboState(gl), {
    framebuffer: gameFbo,
    readFramebuffer: gameFbo,
    drawFramebuffer: gameFbo,
  }, 'per-drawPlan restore puts the game FBO back for the next game frame');

  r.endFrame();
  assert.deepEqual(readFboState(gl), {
    framebuffer: gameFbo,
    readFramebuffer: gameFbo,
    drawFramebuffer: gameFbo,
  }, 'implicit-frame endFrame restore also keeps the game FBO');
});

test('m1390 split-drain bracket: suffix drawPlan after restore + cache reset still draws to default and preserves game FBO', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const gameFbo = { __mockFbo: true, id: 1392 };
  gl.bindFramebuffer(gl.FRAMEBUFFER, gameFbo);
  gl.state.framebufferAtDraw.length = 0;

  r.beginFrame({ clear: false });
  airDraw(r); // AIR prefix inside the explicit frame

  // Boot split drain: rewind to the pre-AIR snapshot, run the game pass
  // (which (re)binds its own render target), then reset the frame caches
  // so the suffix drawPlan re-applies render state.
  assert.equal(r.restoreRendererContextState(), true, 'pre-drain restore reports success');
  assert.equal(gl.state.framebuffer, gameFbo, 'pre-drain restore returns the game FBO to the game pass');
  gl.bindFramebuffer(gl.FRAMEBUFFER, gameFbo); // the game pass leaves its RT bound
  resetFrameCachesLikeBoot(r);
  gl.state.framebufferAtDraw.length = 0;

  const suffix = airDraw(r);
  assert.equal(suffix.drawCalls, 2, 'suffix drawPlan still draws (stats accumulate across the frame)');
  assertDrawsOnDefault(gl, 1, 'split-drain suffix');

  r.endFrame();
  assert.deepEqual(readFboState(gl), {
    framebuffer: gameFbo,
    readFramebuffer: gameFbo,
    drawFramebuffer: gameFbo,
  }, 'endFrame restores the game FBO after the split-drain suffix');
});

test('m1390 read/draw split bindings (no overall FRAMEBUFFER_BINDING) bind default and restore the pair', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const readFbo = { __mockFbo: true, id: 1393 };
  const drawFbo = { __mockFbo: true, id: 1394 };
  // Simulate a mock GL that does not advertise FRAMEBUFFER_BINDING: the
  // snapshot reads READ/DRAW only and restore must use the double-target
  // fallback. The overall binding keeps tracking in this mock, so track
  // the pair explicitly here.
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === FRAMEBUFFER_BINDING) return undefined;
    return baseGetParameter(pname);
  };
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFbo);
  gl.state.framebufferAtDraw.length = 0;

  r.beginFrame({ clear: false });
  const stats = airDraw(r);
  assert.equal(stats.drawCalls, 1, 'draw actually happened');
  const atDraw = gl.state.framebufferAtDraw;
  assert.equal(atDraw.length, 1);
  assert.equal(atDraw[0].readFramebuffer, null, 'READ_FRAMEBUFFER bound to default during AIR draw');
  assert.equal(atDraw[0].drawFramebuffer, null, 'DRAW_FRAMEBUFFER bound to default during AIR draw');

  r.endFrame();
  assert.equal(gl.state.readFramebuffer, readFbo, 'READ_FRAMEBUFFER restored to the game target');
  assert.equal(gl.state.drawFramebuffer, drawFbo, 'DRAW_FRAMEBUFFER restored to the game target');
});

test('m1390 GL without bindFramebuffer never crashes _applyRenderState or drawPlan', () => {
  const gl = createMockGL2();
  assert.equal(gl.bindFramebuffer, undefined, 'precondition: minimal mock has no bindFramebuffer');
  const r = createWebGL2Renderer({ gl, width: 200, height: 100, dpr: 1 });
  r.beginFrame({ clear: false });
  const stats = airDraw(r);
  assert.equal(stats.drawCalls, 1, 'explicit-frame drawPlan still draws without bindFramebuffer');
  r.endFrame();
  const solo = airDraw(r);
  assert.equal(solo.drawCalls, 1, 'stand-alone drawPlan still draws without bindFramebuffer');
  r.endFrame();
});

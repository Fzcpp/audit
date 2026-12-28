// M1474: group-FBO offscreen target for renderer.drawPlan.
//
// `drawPlan(plan, packed, { target: { framebuffer, viewport } })` draws a
// group's content slice into the given offscreen FBO with the given
// page-space device viewport, then restores the caller's framebuffer and
// viewport exactly. It never opens/closes or corrupts the ambient frame flags
// (`_inFrame` / `_drawPlanOpenedFrame`), so normal frames and offscreen group
// passes can interleave safely on the one shared WebGL2 context.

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
  s.viewportAtDraw = [];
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
  const baseDraw = gl.drawArraysInstanced;
  gl.drawArraysInstanced = (...args) => {
    s.framebufferAtDraw.push({
      framebuffer: s.framebuffer,
      drawFramebuffer: s.drawFramebuffer,
    });
    s.viewportAtDraw.push(s.viewport ? s.viewport.slice() : null);
    return baseDraw(...args);
  };
  return gl;
}

function airDraw(r, ctxArg) {
  return r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1 }],
  }, undefined, ctxArg);
}

test('offscreen target: drawPlan draws into ctx.target framebuffer + viewport and restores entry state', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const hostFbo = { __mockFbo: true, id: 'host' };
  const groupFbo = { __mockFbo: true, id: 'group' };
  gl.bindFramebuffer(gl.FRAMEBUFFER, hostFbo);
  gl.viewport(7, 8, 700, 500);

  // A normal frame first (pre-frame state = hostFbo + [7,8,700,500]).
  r.beginFrame({ clear: false });
  airDraw(r);
  r.endFrame();
  assert.equal(gl.state.framebuffer, hostFbo);
  assert.deepEqual(gl.state.viewport, [7, 8, 700, 500]);

  // Offscreen group-FBO draw.
  gl.state.framebufferAtDraw.length = 0;
  gl.state.viewportAtDraw.length = 0;
  const stats = airDraw(r, { target: { framebuffer: groupFbo, viewport: [10, -20, 400, 300] }, timestamp: 1 });
  assert.ok(stats.drawCalls >= 1, 'offscreen draw executed');
  assert.equal(gl.state.framebufferAtDraw.length, 1);
  assert.equal(gl.state.framebufferAtDraw[0].framebuffer, groupFbo, 'AIR draw landed in the group FBO');
  assert.deepEqual(gl.state.viewportAtDraw[0], [10, -20, 400, 300], 'page-space device viewport active during the draw');

  assert.equal(r._frameTarget, null, 'target override cleared');
  assert.equal(r._inFrame, false, 'offscreen draw never opens an ambient frame');
  assert.equal(r._drawPlanOpenedFrame, false);
  assert.equal(gl.state.framebuffer, hostFbo, 'entry framebuffer restored');
  assert.deepEqual(gl.state.viewport, [7, 8, 700, 500], 'entry viewport restored');

  // Next normal frame still targets the default framebuffer (M1390).
  gl.state.framebufferAtDraw.length = 0;
  r.beginFrame({ clear: false });
  airDraw(r);
  assert.equal(gl.state.framebufferAtDraw[gl.state.framebufferAtDraw.length - 1].framebuffer, null);
  r.endFrame();
  assert.equal(gl.state.framebuffer, hostFbo, 'normal frame restore unchanged');
  assert.deepEqual(gl.state.viewport, [7, 8, 700, 500]);
});

test('offscreen target: malformed ctx.target fails closed without drawing', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const hostFbo = { __mockFbo: true, id: 'host2' };
  gl.bindFramebuffer(gl.FRAMEBUFFER, hostFbo);
  gl.state.framebufferAtDraw.length = 0;
  assert.throws(
    () => airDraw(r, { target: { framebuffer: { id: 'group' }, viewport: [0, 0, 0, 10] } }),
    RangeError,
    'zero-size viewport rejected',
  );
  assert.throws(
    () => airDraw(r, { target: { framebuffer: { id: 'group' } } }),
    RangeError,
    'missing viewport rejected',
  );
  assert.throws(
    () => airDraw(r, { target: 'nope' }),
    RangeError,
    'non-object target rejected',
  );
  assert.equal(gl.state.framebufferAtDraw.length, 0, 'no draw emitted for malformed targets');
  assert.equal(gl.state.framebuffer, hostFbo, 'entry framebuffer untouched');
  assert.equal(r._inFrame, false);
});

test('offscreen target: scissor rect maps through the page-space target viewport', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  r._frameTarget = { framebuffer: { id: 'group' }, viewport: [10, 20, 800, 600] };
  r._applyBatchScissor([10, 20, 30, 40]);
  assert.deepEqual(gl.state.scissor, [20, 560, 30, 40], 'target viewport origin applied to page-space scissor');
  r._frameTarget = null;
  r._applyBatchScissor([10, 20, 30, 40]);
  assert.deepEqual(gl.state.scissor, [10, 540, 30, 40], 'default framebuffer scissor mapping unchanged');
  r._applyBatchScissor(null);
  assert.equal(r._scissorOn, false);
});

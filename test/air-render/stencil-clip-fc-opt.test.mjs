import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import * as currentMod from '../../src/air-render/stencil-clip.mjs';

const BASE_SHA='ab8841a04ba8dea0a0abfa7f72010018c4ba61b2';
const SRC_URL = new URL('../../src/air-render/stencil-clip.mjs', import.meta.url);
const GL_OPERATION_FAILED = currentMod.STENCIL_CLIP_ERROR_CODES.GL_OPERATION_FAILED;

const GL = Object.freeze({
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  BLEND: 0x0be2,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  COLOR_WRITEMASK: 0x0c23,
  STENCIL_WRITEMASK: 0x0b98,
  STENCIL_BACK_WRITEMASK: 0x8ca5,
  STENCIL_FUNC: 0x0b92,
  STENCIL_REF: 0x0b97,
  STENCIL_VALUE_MASK: 0x0b93,
  STENCIL_FAIL: 0x0b94,
  STENCIL_PASS_DEPTH_FAIL: 0x0b95,
  STENCIL_PASS_DEPTH_PASS: 0x0b96,
  STENCIL_BACK_FUNC: 0x8800,
  STENCIL_BACK_REF: 0x8ca3,
  STENCIL_BACK_VALUE_MASK: 0x8ca4,
  STENCIL_BACK_FAIL: 0x8801,
  STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802,
  STENCIL_BACK_PASS_DEPTH_PASS: 0x8803,
  SCISSOR_BOX: 0x0c10,
  FRONT: 0x0404,
  BACK: 0x0405,
  KEEP: 0x1e00,
  ZERO: 0,
  REPLACE: 0x1e01,
  INVERT: 0x150a,
  NEVER: 0x0200,
  LEQUAL: 0x0203,
  EQUAL: 0x0202,
  ALWAYS: 0x0207,
  TRIANGLES: 0x0004,
});

function createMockGl(overrides = {}) {
  const enabled = new Set([GL.DEPTH_TEST, GL.BLEND]);
  const state = {
    colorMask: [true, false, true, false],
    stencilWriteMask: 0x5a,
    stencilFunc: { func: GL.LEQUAL, ref: 7, mask: 0x3f },
    stencilOp: { sfail: GL.KEEP, dpfail: GL.KEEP, dppass: GL.REPLACE },
    scissor: [2, 3, 40, 50],
  };
  const calls = [];
  const draws = [];
  const gl = {
    ...GL,
    calls,
    draws,
    state,
    enable(cap) { calls.push(['enable', cap]); enabled.add(cap); },
    disable(cap) { calls.push(['disable', cap]); enabled.delete(cap); },
    isEnabled(cap) { calls.push(['isEnabled', cap]); return enabled.has(cap); },
    colorMask(r, g, b, a) { calls.push(['colorMask', r, g, b, a]); state.colorMask = [!!r, !!g, !!b, !!a]; },
    stencilMask(m) { calls.push(['stencilMask', m]); state.stencilWriteMask = m & 0xff; },
    stencilFunc(func, ref, mask) { calls.push(['stencilFunc', func, ref, mask]); state.stencilFunc = { func, ref, mask }; },
    stencilOp(sfail, dpfail, dppass) { calls.push(['stencilOp', sfail, dpfail, dppass]); state.stencilOp = { sfail, dpfail, dppass }; },
    stencilFuncSeparate() { calls.push(['stencilFuncSeparate']); },
    stencilMaskSeparate() { calls.push(['stencilMaskSeparate']); },
    stencilOpSeparate() { calls.push(['stencilOpSeparate']); },
    scissor(x, y, w, h) { calls.push(['scissor', x, y, w, h]); state.scissor = [x, y, w, h]; },
    getParameter(pname) {
      calls.push(['getParameter', pname]);
      switch (pname) {
        case GL.COLOR_WRITEMASK: return state.colorMask.slice();
        case GL.STENCIL_WRITEMASK: return state.stencilWriteMask;
        case GL.STENCIL_FUNC: return state.stencilFunc.func;
        case GL.STENCIL_REF: return state.stencilFunc.ref;
        case GL.STENCIL_VALUE_MASK: return state.stencilFunc.mask;
        case GL.STENCIL_FAIL: return state.stencilOp.sfail;
        case GL.STENCIL_PASS_DEPTH_FAIL: return state.stencilOp.dpfail;
        case GL.STENCIL_PASS_DEPTH_PASS: return state.stencilOp.dppass;
        case GL.STENCIL_BACK_FUNC: return undefined;
        case GL.SCISSOR_BOX: return Int32Array.from(state.scissor);
        default: return enabled.has(pname);
      }
    },
    snapshot() {
      return {
        enabled: Array.from(enabled).sort((a, b) => a - b),
        colorMask: state.colorMask.slice(),
        stencilWriteMask: state.stencilWriteMask,
        stencilFunc: { ...state.stencilFunc },
        stencilOp: { ...state.stencilOp },
        scissor: state.scissor.slice(),
      };
    },
  };
  const drawGeometry = (vertices, mode) => {
    draws.push({ len: vertices.length, mode });
  };
  Object.assign(gl, overrides);
  return { gl, drawGeometry, calls, draws };
}

function captureThrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected operation to fail closed by throwing, but it returned normally');
}

test('BASE_SHA public API surface and arity unchanged; src has LF, zero node:/globalThis, zero swallow catches', async () => {
  const raw = readFileSync(SRC_URL, 'utf8');
  assert.ok(raw.length > 10000);
  assert.equal(raw.includes('\r'), false, 'source must use pure LF');
  assert.equal(/\bglobalThis\b/.test(raw), false, 'no bare globalThis identifier');
  assert.equal(/from\s+['"]node:|import\s*\(\s*['"]node:/.test(raw), false, 'zero node: imports');
  assert.equal(/catch\s*\{/.test(raw), false, 'no bare/optional catch binding');
  const catchBlocks = raw.match(/catch\s*\([^)]*\)\s*\{[\s\S]*?\n\s*\}/g) || [];
  for (const block of catchBlocks) {
    assert.ok(/\bthrow\s+/.test(block), `every catch must rethrow fail-closed: ${block}`);
    assert.equal(/\breturn\b/.test(block), false, `catch must never return a fallback: ${block}`);
  }

  const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:src/air-render/stencil-clip.mjs`], { encoding: 'utf8' });
  const baseMod = await import(`data:text/javascript;base64,${Buffer.from(baseSrc, 'utf8').toString('base64')}#base`);
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(baseMod).sort());
  for (const key of Object.keys(baseMod)) {
    if (typeof baseMod[key] === 'function') assert.equal(currentMod[key].length, baseMod[key].length, `${key}.length`);
  }
  assert.equal(currentMod.STENCIL_CLIP_ERROR_CODES.GL_OPERATION_FAILED, 'ERR_STENCIL_CLIP_GL_OPERATION_FAILED');
});

test('mutation negative: throwing gl.getParameter throws typed error with cause and never runs mask draw or default-state fallback', () => {
  const { gl, drawGeometry, draws } = createMockGl();
  const ambient = gl.snapshot();
  const boom = new Error('host getParameter context lost');
  const queried = [];
  gl.getParameter = (pname) => {
    queried.push(pname);
    if (pname === GL.COLOR_WRITEMASK) throw boom;
    return ambient.stencilWriteMask;
  };
  const stack = currentMod.createStencilClipStack(gl, { drawGeometry });
  const err = captureThrown(() => stack.push({ kind: 'rect', rect: [4, 4, 20, 20] }));
  assert.ok(err instanceof Error);
  assert.equal(err.code, GL_OPERATION_FAILED);
  assert.equal(err.cause, boom, 'original host exception must be attached as cause');
  assert.match(err.message, /ERR_STENCIL_CLIP_GL_OPERATION_FAILED/);
  assert.equal(queried[queried.length - 1], GL.COLOR_WRITEMASK);
  assert.equal(queried.includes(GL.SCISSOR_BOX), false, 'must stop at the failing query rather than continue with defaults');
  assert.equal(draws.length, 0, 'mask clear and coverage drawGeometry fallback must NEVER run after capture failure');
  assert.deepEqual(gl.snapshot(), ambient, 'ambient GL color/stencil state untouched');
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);

  gl.getParameter = (pname) => (pname === GL.STENCIL_BACK_FUNC ? undefined : ambient.colorMask);
  const ok = stack.push({ kind: 'rect', rect: [4, 4, 20, 20] });
  assert.equal(ok.mode, 'stencil');
  assert.equal(stack.pop().mode, 'stencil');
  assert.equal(stack.getState().depth, 0);
});

test('mutation negative: throwing gl.isEnabled never falls through to getParameter or false default', () => {
  const { gl, drawGeometry, draws } = createMockGl();
  const ambient = gl.snapshot();
  const boom = new Error('isEnabled driver fault');
  gl.isEnabled = (cap) => {
    if (cap === GL.DEPTH_TEST) throw boom;
    return cap !== GL.STENCIL_TEST && cap !== GL.SCISSOR_TEST ? enabledFallback(cap) : false;
  };
  function enabledFallback(cap) {
    return ambient.enabled.includes(cap);
  }
  const getParamCalls = [];
  const origGetParameter = gl.getParameter.bind(gl);
  gl.getParameter = (pname) => {
    getParamCalls.push(pname);
    return origGetParameter(pname);
  };
  const stack = currentMod.createStencilClipStack(gl, { drawGeometry });
  const err = captureThrown(() => stack.withClip({ kind: 'circle', cx: 10, cy: 10, rx: 5 }, () => 'unreachable'));
  assert.equal(err.code, GL_OPERATION_FAILED);
  assert.equal(err.cause, boom);
  assert.equal(getParamCalls.includes(GL.DEPTH_TEST), false, 'must NOT fall through to getParameter fallback after isEnabled throws');
  assert.equal(draws.length, 0, 'unclipped/clipped draw must NEVER run');
  assert.deepEqual(gl.snapshot(), ambient);
  assert.equal(stack.getState().depth, 0);
});

test('mutation negative: coverage drawGeometry / clearStencilBit / callback failures restore ambient state and never draw unclipped fallback', () => {
  for (const method of ['push', 'withClip', 'drawClipped']) {
    const { gl, drawGeometry, draws } = createMockGl();
    const ambient = gl.snapshot();
    const boom = new Error(`${method} coverage shader draw failed`);
    let failCoverage = true;
    let contentCalls = 0;
    const failingDraw = (vertices, mode) => {
      if (vertices.length !== 12 && failCoverage) throw boom;
      drawGeometry(vertices, mode);
    };
    const stack = currentMod.createStencilClipStack(gl, { drawGeometry: failingDraw });
    const run = () => {
      if (method === 'push') return stack.push({ kind: 'rect', rect: [8, 8, 24, 24] });
      if (method === 'withClip') return stack.withClip({ kind: 'rect', rect: [8, 8, 24, 24] }, () => { contentCalls += 1; });
      return stack.drawClipped({ kind: 'rect', rect: [8, 8, 24, 24] }, () => { contentCalls += 1; });
    };
    const err = captureThrown(run);
    assert.equal(err, boom, `${method} must propagate original coverage failure after cleanup`);
    assert.equal(contentCalls, 0, 'unclipped content callback must NEVER run when mask draw failed');
    assert.equal(stack.getState().depth, 0, `${method} left no partial frame on the stack`);
    assert.equal(stack.getActiveMask(), 0);
    assert.deepEqual(gl.snapshot(), ambient, `${method} restored ambient GL state byte-identically`);
    failCoverage = false;
    run();
    while (stack.getState().depth > 0) stack.pop();
    assert.equal(stack.getActiveMask(), 0);
    assert.ok(draws.length > 0);
  }

  const { gl, drawGeometry } = createMockGl();
  const ambient = gl.snapshot();
  const hookBoom = new Error('clearStencilBit hook crashed');
  const stack = currentMod.createStencilClipStack(gl, {
    drawGeometry,
    clearStencilBit: () => { throw hookBoom; },
  });
  const err = captureThrown(() => stack.drawClipped({ kind: 'rect', rect: [8, 8, 24, 24] }, () => assert.fail('content must not run')));
  assert.equal(err, hookBoom);
  assert.deepEqual(gl.snapshot(), ambient);
  assert.equal(stack.getState().depth, 0);
  assert.equal(stack.getActiveMask(), 0);
});

test('mutation negative: Proxy descriptor trap and STENCIL_CLIP_PRE_NORMALIZED getter failures never use enum or normalize fallback', () => {
  const { gl, drawGeometry, calls, draws } = createMockGl();
  const boom = new Error('proxy getOwnPropertyDescriptor trap exploded');
  const proxy = new Proxy(gl, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'ALWAYS') throw boom;
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  const stack = currentMod.createStencilClipStack(proxy, { drawGeometry });
  const err = captureThrown(() => stack.push({ kind: 'rect', rect: [4, 4, 16, 16] }));
  assert.equal(err.code, GL_OPERATION_FAILED);
  assert.equal(err.cause, boom);
  assert.equal(calls.some((c) => c[0] === 'stencilFunc' && c[3] === 0), false, 'mask coverage stencilFunc must never be configured after enum read failure');
  assert.equal(draws.length, 0, 'coverage drawGeometry never runs after enum failure');

  const { gl: gl2, drawGeometry: draw2, draws: draws2 } = createMockGl();
  const symBoom = new Error('pre-normalized getter fault');
  const shape = { kind: 'rect', rect: [10, 10, 20, 20] };
  Object.defineProperty(shape, currentMod.STENCIL_CLIP_PRE_NORMALIZED, {
    get() { throw symBoom; },
  });
  const stack2 = currentMod.createStencilClipStack(gl2, { drawGeometry: draw2 });
  const err2 = captureThrown(() => stack2.push(shape));
  assert.equal(err2.code, GL_OPERATION_FAILED);
  assert.equal(err2.cause, symBoom);
  assert.equal(draws2.length, 0, 're-normalize-and-draw fallback must NEVER run when pre-normalized getter throws');
  assert.equal(stack2.getState().depth, 0);
});

test('L0 / spec contract cases still return spec results without throwing (defaults, empty clip, no-clip, descriptor overflow)', () => {
  const { gl, drawGeometry } = createMockGl();
  const stack = currentMod.createStencilClipStack(gl, { drawGeometry });

  const emptyStackDesc = stack.prepareForContentDraw();
  assert.equal(emptyStackDesc.mode, 'none');
  assert.equal(emptyStackDesc.stencilTest, false);
  assert.equal(emptyStackDesc.depth, 0);
  emptyStackDesc.restore();

  const circleDefault = currentMod.normalizeClipShape({ kind: 'circle', cx: 20, cy: 20, rx: 9 });
  assert.equal(circleDefault.rx, 9);
  assert.equal(circleDefault.ry, 9, 'circle ry defaults to rx per spec');

  const polyDefault = currentMod.normalizeClipShape({ kind: 'polygon', points: [[0, 0], [12, 0], [12, 12], [0, 12]] });
  assert.equal(polyDefault.fillRule, 'nonzero', 'CSS clip-path default fillRule is nonzero');
  assert.equal(polyDefault.triangles.length, 2);

  const clamped = currentMod.normalizeClipShape({ kind: 'rect', rect: [0, 0, 40, 40], radii: [[30, 30], [30, 30], [30, 30], [30, 30]] });
  assert.ok(clamped.radii.every(([rx]) => Math.abs(rx - 20) < 1e-9), 'CSS radius overlap reduction scales radii per spec');

  const empty = stack.pushEmpty();
  assert.equal(empty.mode, 'empty');
  assert.equal(empty.reason, 'empty-clip');
  assert.deepEqual(empty.bounds, [0, 0, 0, 0]);
  const neverDesc = stack.prepareForContentDraw();
  assert.equal(neverDesc.mode, 'empty');
  assert.equal(neverDesc.stencilFunc, GL.NEVER);
  neverDesc.restore();
  assert.equal(stack.pop().mode, 'empty');
  assert.equal(stack.getState().depth, 0);

  for (let i = 0; i < 7; i += 1) stack.push({ kind: 'rect', rect: [i, i, 8, 8] });
  const overflow = stack.push({ kind: 'rect', rect: [20, 20, 8, 8] });
  assert.equal(overflow.mode, 'fbo-overflow', 'explicit blueprint §4.4 FBO mask routing descriptor contract is preserved');
  assert.equal(overflow.reason, 'clip-depth-exceeded');
  assert.equal(stack.pop().mode, 'fbo-overflow');
  for (let i = 0; i < 7; i += 1) stack.pop();
  assert.equal(stack.getState().depth, 0);
});

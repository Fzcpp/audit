import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isFullyTrackedContext,
  readCachedTrackedParameter,
  snapshotPipelineGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';

const E = Object.freeze({
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  VIEWPORT: 0x0ba2,
  SCISSOR_BOX: 0x0c10,
  COLOR_CLEAR_VALUE: 0x0c22,
  COLOR_WRITEMASK: 0x0c23,
  BLEND_COLOR: 0x8005,
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  RENDERBUFFER_BINDING: 0x8ca7,
  BLEND: 0x0be2,
  SCISSOR_TEST: 0x0c11,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  ARRAY_BUFFER_BINDING: 0x8894,
  ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_IMAGE_HEIGHT: 0x806e,
});

const UNPACK_PINS = [
  [E.UNPACK_FLIP_Y_WEBGL, false],
  [E.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  [E.UNPACK_ROW_LENGTH, 0],
  [E.UNPACK_SKIP_ROWS, 0],
  [E.UNPACK_SKIP_PIXELS, 0],
  [E.UNPACK_ALIGNMENT, 4],
];

function cloneValue(value) {
  if (Array.isArray(value)) return value.slice();
  if (ArrayBuffer.isView(value)) return new value.constructor(value);
  return value;
}

function createManagedGL(options = {}) {
  const omitted = new Set(options.omitMethods || []);
  const counts = { getParameter: 0, isEnabled: 0 };
  const paramLog = [];
  const caps = new Set([E.BLEND]);
  const params = new Map([
    [E.VIEWPORT, [0, 0, 640, 480]],
    [E.SCISSOR_BOX, [0, 0, 640, 480]],
    [E.COLOR_CLEAR_VALUE, [0.1, 0.2, 0.3, 1]],
    [E.COLOR_WRITEMASK, [true, true, true, true]],
    [E.BLEND_COLOR, [0, 0, 0, 0]],
    [E.DEPTH_WRITEMASK, true],
    [E.DEPTH_FUNC, 0x0201],
    [E.CULL_FACE_MODE, 0x0405],
    [E.FRONT_FACE, 0x0901],
    [E.ACTIVE_TEXTURE, E.TEXTURE0],
    [E.CURRENT_PROGRAM, null],
    [E.VERTEX_ARRAY_BINDING, null],
    [E.RENDERBUFFER_BINDING, null],
    [E.BLEND_SRC_RGB, 1],
    [E.BLEND_DST_RGB, 0],
    [E.BLEND_SRC_ALPHA, 1],
    [E.BLEND_DST_ALPHA, 0],
    [E.BLEND_EQUATION_RGB, 0x8006],
    [E.BLEND_EQUATION_ALPHA, 0x8006],
    [E.ARRAY_BUFFER_BINDING, null],
    [E.UNPACK_FLIP_Y_WEBGL, true],
    [E.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [E.UNPACK_ROW_LENGTH, 32],
    [E.UNPACK_SKIP_ROWS, 0],
    [E.UNPACK_SKIP_PIXELS, 2],
    [E.UNPACK_ALIGNMENT, 8],
  ]);
  const texturesByUnit = new Map([[E.TEXTURE0, { id: 'unit0-tex' }]]);
  const framebuffers = { draw: { id: 'draw-fb' }, read: null };

  const gl = {
    ...E,
    getParameter(pname) {
      counts.getParameter += 1;
      paramLog.push(pname);
      if (pname === E.TEXTURE_BINDING_2D) {
        const unit = params.get(E.ACTIVE_TEXTURE);
        return texturesByUnit.has(unit) ? texturesByUnit.get(unit) : null;
      }
      if (pname === E.DRAW_FRAMEBUFFER_BINDING || pname === E.FRAMEBUFFER_BINDING) {
        return framebuffers.draw;
      }
      if (pname === E.READ_FRAMEBUFFER_BINDING || pname === 0x8ca8) {
        return framebuffers.read;
      }
      return cloneValue(params.has(pname) ? params.get(pname) : null);
    },
    isEnabled(cap) {
      counts.isEnabled += 1;
      return caps.has(cap);
    },
    enable(cap) { caps.add(cap); },
    disable(cap) { caps.delete(cap); },
    pixelStorei(pname, value) {
      if (pname === E.UNPACK_FLIP_Y_WEBGL || pname === E.UNPACK_PREMULTIPLY_ALPHA_WEBGL) {
        params.set(pname, Boolean(value));
      } else {
        params.set(pname, Number(value));
      }
    },
    depthMask(v) { params.set(E.DEPTH_WRITEMASK, Boolean(v)); },
    depthFunc(fn) { params.set(E.DEPTH_FUNC, fn); },
    cullFace(mode) { params.set(E.CULL_FACE_MODE, mode); },
    frontFace(mode) { params.set(E.FRONT_FACE, mode); },
    colorMask(r, g, b, a) { params.set(E.COLOR_WRITEMASK, [Boolean(r), Boolean(g), Boolean(b), Boolean(a)]); },
    blendColor(r, g, b, a) { params.set(E.BLEND_COLOR, [r, g, b, a]); },
    clearColor(r, g, b, a) { params.set(E.COLOR_CLEAR_VALUE, [Number(r), Number(g), Number(b), Number(a)]); },
    blendFunc(s, d) {
      params.set(E.BLEND_SRC_RGB, s);
      params.set(E.BLEND_DST_RGB, d);
      params.set(E.BLEND_SRC_ALPHA, s);
      params.set(E.BLEND_DST_ALPHA, d);
    },
    blendFuncSeparate(sr, dr, sa, da) {
      params.set(E.BLEND_SRC_RGB, sr);
      params.set(E.BLEND_DST_RGB, dr);
      params.set(E.BLEND_SRC_ALPHA, sa);
      params.set(E.BLEND_DST_ALPHA, da);
    },
    blendEquation(mode) {
      params.set(E.BLEND_EQUATION_RGB, mode);
      params.set(E.BLEND_EQUATION_ALPHA, mode);
    },
    blendEquationSeparate(rgb, alpha) {
      params.set(E.BLEND_EQUATION_RGB, rgb);
      params.set(E.BLEND_EQUATION_ALPHA, alpha);
    },
    bindFramebuffer(target, fb) {
      if (target === E.FRAMEBUFFER) {
        framebuffers.draw = fb || null;
        framebuffers.read = fb || null;
      } else if (target === E.DRAW_FRAMEBUFFER) {
        framebuffers.draw = fb || null;
      } else if (target === E.READ_FRAMEBUFFER) {
        framebuffers.read = fb || null;
      }
    },
    deleteFramebuffer(fb) {
      if (!fb) return;
      if (framebuffers.draw === fb) framebuffers.draw = null;
      if (framebuffers.read === fb) framebuffers.read = null;
    },
    activeTexture(unit) { params.set(E.ACTIVE_TEXTURE, unit); },
    bindTexture(target, tex) {
      if (target !== E.TEXTURE_2D) return;
      texturesByUnit.set(params.get(E.ACTIVE_TEXTURE), tex || null);
    },
    deleteTexture(tex) {
      if (!tex) return;
      for (const [unit, bound] of texturesByUnit) {
        if (bound === tex) texturesByUnit.set(unit, null);
      }
    },
    useProgram(prog) { params.set(E.CURRENT_PROGRAM, prog || null); },
    bindVertexArray(vao) { params.set(E.VERTEX_ARRAY_BINDING, vao || null); },
    deleteVertexArray(vao) {
      if (params.get(E.VERTEX_ARRAY_BINDING) === vao) params.set(E.VERTEX_ARRAY_BINDING, null);
    },
    bindRenderbuffer(target, rb) {
      if (target === E.RENDERBUFFER_BINDING || target === 0x8d41) params.set(E.RENDERBUFFER_BINDING, rb || null);
    },
    deleteRenderbuffer(rb) {
      if (params.get(E.RENDERBUFFER_BINDING) === rb) params.set(E.RENDERBUFFER_BINDING, null);
    },
    viewport(x, y, w, h) { params.set(E.VIEWPORT, [x, y, w, h]); },
    scissor(x, y, w, h) { params.set(E.SCISSOR_BOX, [x, y, w, h]); },
  };
  for (const name of omitted) delete gl[name];
  return { gl, params, caps, framebuffers, texturesByUnit, counts, paramLog };
}

function assertCachedMatchesLive(env, pname, label) {
  const before = env.counts.getParameter;
  const result = readCachedTrackedParameter(env.gl, pname);
  const after = env.counts.getParameter;
  assert.equal(after, before, `${label || pname}: cache hit issues zero getParameter`);
  assert.equal(result.hit, true, `${label || pname}: cache hit`);
  assert.deepEqual(result.value, env.gl.getParameter(pname), `${label || pname}: cached value equals live GL state`);
  assert.equal(env.counts.getParameter, before + 1, 'only the explicit verification getParameter ran');
}

test('isFullyTrackedContext returns strict booleans and never seeds bare or partial contexts', () => {
  const partial = createManagedGL({ omitMethods: ['deleteFramebuffer'] });
  const r1 = isFullyTrackedContext(partial.gl);
  assert.equal(r1, false);
  assert.equal(typeof r1, 'boolean');
  assert.equal(partial.counts.getParameter, 0, 'partial context precheck performs zero getParameter');

  const missingFrontFace = createManagedGL({ omitMethods: ['frontFace'] });
  assert.equal(isFullyTrackedContext(missingFrontFace.gl), false);
  assert.equal(missingFrontFace.counts.getParameter, 0);

  assert.equal(isFullyTrackedContext(null), false);
  assert.equal(isFullyTrackedContext(undefined), false);
  assert.equal(isFullyTrackedContext({}), false);
  assert.equal(readCachedTrackedParameter(partial.gl, E.UNPACK_FLIP_Y_WEBGL).hit, false);
  assert.equal(partial.counts.getParameter, 0, 'readCachedTrackedParameter never seeds an unseeded context');
});

test('full managed context: seed once, then cached reads match live GL for every new and reused field with zero new queries', () => {
  const env = createManagedGL();
  assert.equal(isFullyTrackedContext(env.gl), true);
  const seedQueries = env.counts.getParameter;
  assert.ok(seedQueries > 0, 'seed reads live GL once');

  assertCachedMatchesLive(env, E.UNPACK_FLIP_Y_WEBGL);
  for (const [pname, initial] of UNPACK_PINS) {
    env.gl.pixelStorei(pname, pname === E.UNPACK_FLIP_Y_WEBGL || pname === E.UNPACK_PREMULTIPLY_ALPHA_WEBGL ? !initial : initial + 7);
    assertCachedMatchesLive(env, pname);
  }
  env.gl.pixelStorei(E.UNPACK_IMAGE_HEIGHT, 19);
  assertCachedMatchesLive(env, E.UNPACK_IMAGE_HEIGHT, 'any pixelStorei pname written through wrapper');

  env.gl.depthMask(false);
  assertCachedMatchesLive(env, E.DEPTH_WRITEMASK);
  env.gl.depthMask(true);
  assertCachedMatchesLive(env, E.DEPTH_WRITEMASK);
  env.gl.depthFunc(0x0204);
  assertCachedMatchesLive(env, E.DEPTH_FUNC);
  env.gl.cullFace(0x0404);
  assertCachedMatchesLive(env, E.CULL_FACE_MODE);
  env.gl.frontFace(0x0900);
  assertCachedMatchesLive(env, E.FRONT_FACE);
  env.gl.clearColor(0.25, 0.5, 0.75, 0.5);
  assertCachedMatchesLive(env, E.COLOR_CLEAR_VALUE);
  env.gl.colorMask(false, true, false, true);
  assertCachedMatchesLive(env, E.COLOR_WRITEMASK);
  env.gl.blendColor(0.1, 0.2, 0.3, 0.4);
  assertCachedMatchesLive(env, E.BLEND_COLOR);

  const fbDraw = { id: 'fb-draw-2' };
  const fbRead = { id: 'fb-read-2' };
  env.gl.bindFramebuffer(E.DRAW_FRAMEBUFFER, fbDraw);
  env.gl.bindFramebuffer(E.READ_FRAMEBUFFER, fbRead);
  assert.equal(readCachedTrackedParameter(env.gl, E.DRAW_FRAMEBUFFER_BINDING).value, fbDraw);
  assert.equal(readCachedTrackedParameter(env.gl, E.READ_FRAMEBUFFER_BINDING).value, fbRead);
  env.gl.bindFramebuffer(E.FRAMEBUFFER, null);
  assert.equal(readCachedTrackedParameter(env.gl, E.FRAMEBUFFER_BINDING).value, null);

  env.gl.blendFuncSeparate(0x0302, 0x0303, 1, 0);
  assertCachedMatchesLive(env, E.BLEND_SRC_RGB);
  assertCachedMatchesLive(env, E.BLEND_DST_RGB);
  assertCachedMatchesLive(env, E.BLEND_SRC_ALPHA);
  assertCachedMatchesLive(env, E.BLEND_DST_ALPHA);
  env.gl.blendEquationSeparate(0x800a, 0x8006);
  assertCachedMatchesLive(env, E.BLEND_EQUATION_RGB);
  assertCachedMatchesLive(env, E.BLEND_EQUATION_ALPHA);

  const beforeReads = env.counts.getParameter;
  for (let i = 0; i < 50; i += 1) {
    for (const pname of [
      E.UNPACK_FLIP_Y_WEBGL, E.UNPACK_ROW_LENGTH, E.DEPTH_WRITEMASK, E.DEPTH_FUNC,
      E.CULL_FACE_MODE, E.FRONT_FACE, E.COLOR_CLEAR_VALUE, E.COLOR_WRITEMASK, E.BLEND_COLOR,
      E.BLEND_SRC_RGB, E.BLEND_DST_RGB, E.BLEND_EQUATION_RGB,
    ]) {
      assert.equal(readCachedTrackedParameter(env.gl, pname).hit, true);
    }
  }
  assert.equal(env.counts.getParameter, beforeReads, '600 cached reads issue zero getParameter');

  const missBefore = env.counts.getParameter;
  assert.deepEqual(readCachedTrackedParameter(env.gl, E.ARRAY_BUFFER_BINDING), { hit: false });
  assert.deepEqual(readCachedTrackedParameter(env.gl, 0xdead), { hit: false });
  assert.deepEqual(readCachedTrackedParameter(env.gl, undefined), { hit: false });
  assert.equal(env.counts.getParameter, missBefore, 'cache misses never call getParameter');
});

test('cached quad/color values are defensive copies that callers cannot mutate back into cache', () => {
  const env = createManagedGL();
  assert.equal(isFullyTrackedContext(env.gl), true);
  env.gl.colorMask(false, true, true, false);
  env.gl.clearColor(0.2, 0.4, 0.6, 0.8);
  env.gl.blendColor(0.3, 0.3, 0.7, 0.9);

  for (const [pname, expected] of [
    [E.COLOR_WRITEMASK, [false, true, true, false]],
    [E.COLOR_CLEAR_VALUE, [0.2, 0.4, 0.6, 0.8]],
    [E.BLEND_COLOR, [0.3, 0.3, 0.7, 0.9]],
  ]) {
    const first = readCachedTrackedParameter(env.gl, pname);
    assert.equal(first.hit, true);
    first.value[0] = 'corrupted';
    const second = readCachedTrackedParameter(env.gl, pname);
    assert.notEqual(first.value, second.value);
    assert.deepEqual(second.value, expected);
  }
});

test('identity guard flips to false on external replacement of pixelStorei, other tracked setters, or getParameter', () => {
  const setterNames = [
    'pixelStorei', 'depthMask', 'depthFunc', 'cullFace', 'frontFace', 'colorMask',
    'blendColor', 'clearColor', 'bindFramebuffer', 'deleteFramebuffer', 'activeTexture',
    'bindTexture', 'deleteTexture', 'blendFunc', 'blendFuncSeparate', 'blendEquation',
    'blendEquationSeparate', 'useProgram', 'bindVertexArray', 'bindRenderbuffer',
  ];
  for (const name of setterNames) {
    const env = createManagedGL();
    assert.equal(isFullyTrackedContext(env.gl), true, `${name}: initially fully tracked`);
    const installed = env.gl[name];
    const external = (...args) => installed.apply(env.gl, args);
    env.gl[name] = external;
    assert.equal(isFullyTrackedContext(env.gl), false, `${name}: external replacement rejected`);
    assert.equal(typeof isFullyTrackedContext(env.gl), 'boolean');
    env.gl[name] = installed;
    assert.equal(isFullyTrackedContext(env.gl), true, `${name}: restoring exact wrapper reference recovers`);
  }

  const env = createManagedGL();
  assert.equal(isFullyTrackedContext(env.gl), true);
  const rawGetParameter = env.gl.getParameter;
  env.gl.getParameter = (p) => rawGetParameter.call(env.gl, p);
  assert.equal(isFullyTrackedContext(env.gl), false, 'host getParameter wrapper rejected');
  env.gl.getParameter = rawGetParameter;
  assert.equal(isFullyTrackedContext(env.gl), true, 'restored original getParameter accepted');
});

test('snapshotPipelineGLState existing snapshot contract is unaffected by the new exports', () => {
  const env = createManagedGL();
  const snap = snapshotPipelineGLState(env.gl);
  assert.equal(snap.hasStateQuery, true);
  assert.deepEqual(snap.clearColor, [0.1, 0.2, 0.3, 1]);
  assert.equal(env.gl.getParameter(E.UNPACK_FLIP_Y_WEBGL), true);
});

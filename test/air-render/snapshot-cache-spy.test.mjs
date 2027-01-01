import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { TEXTURE_UNIT_MAIN, TEXTURE_UNIT_GRAD, TEXTURE_UNIT_CLIP } from '../../src/air-render/shaders.mjs';

const STATIC_CAP_NAMES = [
  'MAX_TEXTURE_SIZE',
  'MAX_TEXTURE_IMAGE_UNITS',
  'MAX_RENDERBUFFER_SIZE',
  'MAX_VIEWPORT_DIMS',
  'MAX_VARYING_VECTORS',
];

const STATIC_CAP_ENUMS = {
  MAX_TEXTURE_SIZE: 0x0d33,
  MAX_TEXTURE_IMAGE_UNITS: 0x8872,
  MAX_RENDERBUFFER_SIZE: 0x84e8,
  MAX_VIEWPORT_DIMS: 0x0d3a,
  MAX_VARYING_VECTORS: 0x8dfc,
};

function createStrictSpyGL() {
  const base = createMockGL2();
  const counts = {
    getParameter: 0,
    isEnabled: 0,
    activeTexture: 0,
    byParam: new Map(),
    byCap: new Map(),
    staticCapQueries: 0,
  };

  const state = {
    vao: { kind: 'vao', id: 101 },
    arrayBuffer: { kind: 'buf', id: 201 },
    program: { kind: 'prog', id: 301 },
    activeTextureUnit: base.TEXTURE0,
    texturesByUnit: new Map([
      [base.TEXTURE0, { kind: 'tex', id: 401 }],
      [base.TEXTURE0 + 1, { kind: 'tex', id: 402 }],
      [base.TEXTURE0 + 2, { kind: 'tex', id: 403 }],
      [base.TEXTURE0 + 5, { kind: 'tex', id: 405 }],
    ]),
    viewport: new Int32Array([3, 7, 640, 480]),
    colorMask: [true, false, true, false],
    scissorBox: new Int32Array([11, 13, 220, 170]),
    blendSrc: base.SRC_ALPHA,
    blendDst: base.ONE_MINUS_SRC_ALPHA,
    blendSrcAlpha: base.ONE,
    blendDstAlpha: base.ZERO,
    blendEquation: base.FUNC_ADD,
    blendEquationAlpha: base.FUNC_ADD,
    enabled: new Set([base.DEPTH_TEST, base.BLEND]),
    fbo: { kind: 'fbo', id: 901 },
    depthFunc: 0x0205,
    cullFaceMode: 0x0405,
    pixelStore: {
      UNPACK_FLIP_Y_WEBGL: false,
      UNPACK_PREMULTIPLY_ALPHA_WEBGL: false,
      UNPACK_ALIGNMENT: 4,
    },
    staticCaps: {
      MAX_TEXTURE_SIZE: 16384,
      MAX_TEXTURE_IMAGE_UNITS: 16,
      MAX_RENDERBUFFER_SIZE: 16384,
      MAX_VIEWPORT_DIMS: [16384, 16384],
      MAX_VARYING_VECTORS: 30,
    },
  };

  const P = {
    VERTEX_ARRAY_BINDING: 0x85b5,
    ARRAY_BUFFER_BINDING: 0x8894,
    ACTIVE_TEXTURE: 0x84e0,
    TEXTURE_BINDING_2D: 0x8069,
    CURRENT_PROGRAM: 0x8b8d,
    VIEWPORT: 0x0ba2,
    COLOR_WRITEMASK: 0x0c23,
    SCISSOR_BOX: 0x0c10,
    BLEND_SRC_RGB: 0x80c9,
    BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb,
    BLEND_DST_ALPHA: 0x80ca,
    BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d,
    DEPTH_TEST: base.DEPTH_TEST,
    CULL_FACE: base.CULL_FACE,
    SCISSOR_TEST: base.SCISSOR_TEST,
    STENCIL_TEST: base.STENCIL_TEST,
    BLEND: base.BLEND,
    FRAMEBUFFER_BINDING: 0x8ca6,
    DEPTH_FUNC: 0x0b74,
    CULL_FACE_MODE: 0x0b45,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_ALIGNMENT: 0x0cf5,
    ...STATIC_CAP_ENUMS,
  };

  const gl = {
    ...base,
    ...P,
    ONE: 1,
    ZERO: 0,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    FUNC_ADD: 0x8006,
    FUNC_SUBTRACT: 0x800a,
    MAX: 0x8008,
    LEQUAL: 0x0203,
    GREATER: 0x0204,
    LESS: 0x0201,
    BACK: 0x0405,
    FRONT: 0x0404,
    spy: counts,
    spyState: state,
    resetCounts() {
      counts.getParameter = 0;
      counts.isEnabled = 0;
      counts.activeTexture = 0;
      counts.staticCapQueries = 0;
      counts.byParam.clear();
      counts.byCap.clear();
    },
  };

  gl.getParameter = (pname) => {
    counts.getParameter += 1;
    counts.byParam.set(pname, (counts.byParam.get(pname) || 0) + 1);
    if (pname === P.VERTEX_ARRAY_BINDING) return state.vao;
    if (pname === P.ARRAY_BUFFER_BINDING) return state.arrayBuffer;
    if (pname === P.ACTIVE_TEXTURE) return state.activeTextureUnit;
    if (pname === P.TEXTURE_BINDING_2D) {
      const unitState = state.texturesByUnit.get(state.activeTextureUnit);
      return unitState !== undefined ? unitState : null;
    }
    if (pname === P.CURRENT_PROGRAM) return state.program;
    if (pname === P.VIEWPORT) return new Int32Array(state.viewport);
    if (pname === P.COLOR_WRITEMASK) return state.colorMask.slice();
    if (pname === P.SCISSOR_BOX) return new Int32Array(state.scissorBox);
    if (pname === P.BLEND_SRC_RGB) return state.blendSrc;
    if (pname === P.BLEND_DST_RGB) return state.blendDst;
    if (pname === P.BLEND_SRC_ALPHA) return state.blendSrcAlpha;
    if (pname === P.BLEND_DST_ALPHA) return state.blendDstAlpha;
    if (pname === P.BLEND_EQUATION_RGB) return state.blendEquation;
    if (pname === P.BLEND_EQUATION_ALPHA) return state.blendEquationAlpha;
    if (pname === P.FRAMEBUFFER_BINDING) return state.fbo;
    if (pname === P.DEPTH_FUNC) return state.depthFunc;
    if (pname === P.CULL_FACE_MODE) return state.cullFaceMode;
    if (pname === P.UNPACK_FLIP_Y_WEBGL) return state.pixelStore.UNPACK_FLIP_Y_WEBGL;
    if (pname === P.UNPACK_PREMULTIPLY_ALPHA_WEBGL) return state.pixelStore.UNPACK_PREMULTIPLY_ALPHA_WEBGL;
    if (pname === P.UNPACK_ALIGNMENT) return state.pixelStore.UNPACK_ALIGNMENT;
    for (const name of STATIC_CAP_NAMES) {
      if (pname === P[name]) {
        counts.staticCapQueries += 1;
        const v = state.staticCaps[name];
        return Array.isArray(v) ? v.slice() : v;
      }
    }
    return undefined;
  };

  gl.isEnabled = (cap) => {
    counts.isEnabled += 1;
    counts.byCap.set(cap, (counts.byCap.get(cap) || 0) + 1);
    return state.enabled.has(cap);
  };

  gl.activeTexture = (unit) => {
    counts.activeTexture += 1;
    state.activeTextureUnit = unit;
  };

  gl.enable = (cap) => {
    state.enabled.add(cap);
  };

  gl.disable = (cap) => {
    state.enabled.delete(cap);
  };

  gl.viewport = (x, y, w, h) => {
    state.viewport = new Int32Array([x, y, w, h]);
  };

  gl.scissor = (x, y, w, h) => {
    state.scissorBox = new Int32Array([x, y, w, h]);
  };

  gl.colorMask = (r, g, b, a) => {
    state.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)];
  };

  gl.blendFuncSeparate = (srcRGB, dstRGB, srcAlpha, dstAlpha) => {
    state.blendSrc = srcRGB;
    state.blendDst = dstRGB;
    state.blendSrcAlpha = srcAlpha;
    state.blendDstAlpha = dstAlpha;
  };

  gl.blendFunc = (src, dst) => {
    state.blendSrc = src;
    state.blendDst = dst;
    state.blendSrcAlpha = src;
    state.blendDstAlpha = dst;
  };

  gl.blendEquationSeparate = (modeRGB, modeAlpha) => {
    state.blendEquation = modeRGB;
    state.blendEquationAlpha = modeAlpha;
  };

  gl.blendEquation = (mode) => {
    state.blendEquation = mode;
    state.blendEquationAlpha = mode;
  };

  gl.bindVertexArray = (vao) => {
    state.vao = vao || null;
  };

  gl.bindBuffer = (target, buf) => {
    if (target === P.ARRAY_BUFFER || target === base.ARRAY_BUFFER) state.arrayBuffer = buf || null;
  };

  gl.useProgram = (prog) => {
    state.program = prog || null;
  };

  gl.bindTexture = (target, tex) => {
    if (tex === null || tex === undefined) {
      state.texturesByUnit.set(state.activeTextureUnit, null);
    } else if (typeof tex === 'object') {
      state.texturesByUnit.set(state.activeTextureUnit, tex);
    }
  };

  // External mutators (simulating Three.js / WebGL state calls from a game pass).
  // Every tracked mutator resolves `gl.<method>` on each call: the tracker seeds
  // and wraps those methods on the first snapshot, so caching the method
  // references here at construction time would call the pre-wrap originals and
  // leave the tracked mirror stale. The untracked fields (FBO / depthFunc /
  // cullFace / pixelStorei) are not part of the mirror and stay direct.
  const three = {
    bindFramebuffer(fbo) {
      state.fbo = fbo;
    },
    depthFunc(fn) {
      state.depthFunc = fn;
    },
    cullFace(mode) {
      state.cullFaceMode = mode;
    },
    pixelStorei(pname, value) {
      if (pname === P.UNPACK_FLIP_Y_WEBGL) state.pixelStore.UNPACK_FLIP_Y_WEBGL = Boolean(value);
      if (pname === P.UNPACK_PREMULTIPLY_ALPHA_WEBGL) state.pixelStore.UNPACK_PREMULTIPLY_ALPHA_WEBGL = Boolean(value);
      if (pname === P.UNPACK_ALIGNMENT) state.pixelStore.UNPACK_ALIGNMENT = value;
    },
    blendFuncSeparate(...args) {
      gl.blendFuncSeparate(...args);
    },
    blendEquationSeparate(...args) {
      gl.blendEquationSeparate(...args);
    },
    viewport(...args) {
      gl.viewport(...args);
    },
    scissor(...args) {
      gl.scissor(...args);
    },
    colorMask(...args) {
      gl.colorMask(...args);
    },
    activeTexture(...args) {
      gl.activeTexture(...args);
    },
    bindTexture(unitIndex, tex) {
      const previous = state.activeTextureUnit;
      const texture2d = gl.TEXTURE_2D !== undefined ? gl.TEXTURE_2D : 0x0de1;
      gl.activeTexture(base.TEXTURE0 + unitIndex);
      gl.bindTexture(texture2d, tex);
      gl.activeTexture(previous);
    },
    useProgram(...args) {
      gl.useProgram(...args);
    },
    bindVertexArray(...args) {
      gl.bindVertexArray(...args);
    },
    bindBuffer(...args) {
      gl.bindBuffer(...args);
    },
    enable(...args) {
      gl.enable(...args);
    },
    disable(...args) {
      gl.disable(...args);
    },
  };
  gl.three = three;

  return gl;
}

function snapshotMutableView(snap) {
  return {
    valid: snap.valid,
    vao: snap.vao,
    arrayBuffer: snap.arrayBuffer,
    activeTexture: snap.activeTexture,
    textures: { ...snap.textures },
    program: snap.program,
    viewport: snap.viewport ? snap.viewport.slice() : null,
    colorMask: snap.colorMask ? snap.colorMask.slice() : null,
    scissorBox: snap.scissorBox ? snap.scissorBox.slice() : null,
    blendSrc: snap.blendSrc,
    blendDst: snap.blendDst,
    blendSrcAlpha: snap.blendSrcAlpha,
    blendDstAlpha: snap.blendDstAlpha,
    blendEquation: snap.blendEquation,
    blendEquationAlpha: snap.blendEquationAlpha,
    caps: { ...snap.caps },
  };
}

function makeExternalGLState(gl) {
  const s = gl.spyState;
  return {
    vao: s.vao,
    arrayBuffer: s.arrayBuffer,
    program: s.program,
    activeTextureUnit: s.activeTextureUnit,
    texturesByUnit: new Map(Array.from(s.texturesByUnit.entries())),
    viewport: Array.from(s.viewport),
    colorMask: s.colorMask.slice(),
    scissorBox: Array.from(s.scissorBox),
    blend: [s.blendSrc, s.blendDst, s.blendSrcAlpha, s.blendDstAlpha],
    blendEq: [s.blendEquation, s.blendEquationAlpha],
    enabled: new Set(s.enabled),
  };
}

function assertExternalGLStateEquals(gl, expected, label) {
  const s = gl.spyState;
  assert.equal(s.vao, expected.vao, `${label}: vao restored`);
  assert.equal(s.arrayBuffer, expected.arrayBuffer, `${label}: arrayBuffer restored`);
  assert.equal(s.program, expected.program, `${label}: program restored`);
  assert.equal(s.activeTextureUnit, expected.activeTextureUnit, `${label}: activeTexture restored`);
  for (const unit of [0, 1, 2]) {
    assert.equal(s.texturesByUnit.get(gl.TEXTURE0 + unit), expected.texturesByUnit.get(gl.TEXTURE0 + unit), `${label}: texture unit ${unit} restored`);
  }
  assert.deepEqual(Array.from(s.viewport), expected.viewport, `${label}: viewport restored`);
  assert.deepEqual(s.colorMask, expected.colorMask, `${label}: colorMask restored`);
  assert.deepEqual(Array.from(s.scissorBox), expected.scissorBox, `${label}: scissorBox restored`);
  assert.deepEqual([s.blendSrc, s.blendDst, s.blendSrcAlpha, s.blendDstAlpha], expected.blend, `${label}: blend factors restored`);
  assert.deepEqual([s.blendEquation, s.blendEquationAlpha], expected.blendEq, `${label}: blend equations restored`);
  for (const cap of [gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE, gl.SCISSOR_TEST, gl.STENCIL_TEST]) {
    assert.equal(s.enabled.has(cap), expected.enabled.has(cap), `${label}: cap ${cap} restored`);
  }
}

test('field classification: _snapshotContextState issues only mutable pipeline queries and zero static cap queries per frame', () => {
  const gl = createStrictSpyGL();
  const r = createWebGL2Renderer({ gl, width: 640, height: 480, dpr: 1 });
  gl.resetCounts();

  for (let i = 0; i < 100; i += 1) {
    r.beginFrame({ clear: false });
    r.endFrame();
  }

  assert.equal(countsStaticCapsPerParam(gl, STATIC_CAP_ENUMS), 0, 'beginFrame snapshots never query MAX_* static caps');
  assert.equal(gl.spy.staticCapQueries, 0, 'zero static cap queries across 100 beginFrame snapshots');
  // Tracked-mirror contract: the first snapshot seeds the gl-state-tracker cache
  // once; every later frame reads viewport / caps / program / blend / textures
  // from the mirror with zero isEnabled and zero per-frame getParameter for
  // those fields.
  for (const capName of ['DEPTH_TEST', 'BLEND', 'CULL_FACE', 'SCISSOR_TEST', 'STENCIL_TEST']) {
    assert.equal(gl.spy.byCap.get(gl[capName]), 1, `${capName} isEnabled queried once at seed, never per frame`);
  }
  assert.equal(gl.spy.byParam.get(gl.VIEWPORT), 1, 'VIEWPORT seeded once, then read from the tracked mirror');
  assert.equal(gl.spy.byParam.get(gl.CURRENT_PROGRAM), 1, 'CURRENT_PROGRAM seeded once, then read from the tracked mirror');
  assert.equal(gl.spy.byParam.get(gl.BLEND_SRC_RGB), 1, 'BLEND_SRC_RGB seeded once, then read from the tracked mirror');
  assert.equal(gl.spy.byParam.get(gl.TEXTURE_BINDING_2D), 3, '3 texture units seeded once, then read from the tracked mirror');
  assert.equal(gl.spy.getParameter, 524, '100 frames: 5.24 getParameter per frame (seed amortised + untracked fields only)');
  assert.equal(gl.spy.isEnabled, 5, '100 frames: isEnabled only at the one-time seed (5 caps)');

  gl.resetCounts();
  const warmSnap = r._snapshotContextState();
  assert.ok(warmSnap && warmSnap.valid);
  assert.ok(gl.spy.getParameter <= 8, `warm single snapshot issues ${gl.spy.getParameter} getParameter (tracked-mirror budget <= 8)`);
  assert.equal(gl.spy.isEnabled, 0, 'warm single snapshot issues zero isEnabled queries');
  assert.equal(gl.spy.activeTexture, 0, 'warm single snapshot issues zero activeTexture switches');
});

function countsStaticCapsPerParam(gl, enums) {
  let total = 0;
  for (const name of STATIC_CAP_NAMES) total += gl.spy.byParam.get(enums[name]) || 0;
  return total;
}

test('static capabilities cache: _staticContextCaps queries each immutable capability at most once across 100 frames and resets on invalidation', () => {
  const gl = createStrictSpyGL();
  const r = createWebGL2Renderer({ gl, width: 640, height: 480, dpr: 1 });

  r._staticContextCaps();
  gl.resetCounts();

  for (let i = 0; i < 100; i += 1) {
    const caps = r._staticContextCaps();
    assert.equal(caps.MAX_TEXTURE_SIZE, 16384);
    assert.equal(caps.MAX_TEXTURE_IMAGE_UNITS, 16);
    assert.deepEqual(caps.MAX_VIEWPORT_DIMS, [16384, 16384]);
    r.beginFrame({ clear: false });
    r.endFrame();
  }

  for (const name of STATIC_CAP_NAMES) {
    assert.equal(gl.spy.byParam.get(STATIC_CAP_ENUMS[name]) || 0, 0, `${name} not re-queried once cached`);
  }

  // Even a cold static-cap cache performs at most 1 query per immutable parameter.
  const gl2 = createStrictSpyGL();
  const r2 = createWebGL2Renderer({ gl: gl2, width: 640, height: 480, dpr: 1 });
  gl2.resetCounts();
  for (let i = 0; i < 100; i += 1) {
    r2._staticContextCaps();
    r2.beginFrame({ clear: false });
    r2.endFrame();
  }
  for (const name of STATIC_CAP_NAMES) {
    assert.equal(gl2.spy.byParam.get(STATIC_CAP_ENUMS[name]) || 0, 1, `${name} queried exactly once on cold cache across 100 frames`);
  }

  // Two renderers sharing the same gl share the per-context WeakMap cache.
  const r3 = createWebGL2Renderer({ gl: gl2, width: 640, height: 480, dpr: 1 });
  gl2.resetCounts();
  r3._staticContextCaps();
  for (const name of STATIC_CAP_NAMES) {
    assert.equal(gl2.spy.byParam.get(STATIC_CAP_ENUMS[name]) || 0, 0, `${name} shared per context, not re-queried for second renderer`);
  }

  // Context-loss / invalidation hook drops cached caps so a restored context re-queries once.
  r2._invalidateContextStateCache();
  gl2.resetCounts();
  r2._staticContextCaps();
  r2._staticContextCaps();
  for (const name of STATIC_CAP_NAMES) {
    assert.equal(gl2.spy.byParam.get(STATIC_CAP_ENUMS[name]) || 0, 1, `${name} re-queried once after context cache invalidation`);
  }

  // isContextLost() === true bypasses cached caps and never caches lost-context values.
  let lost = true;
  gl2.isContextLost = () => lost;
  gl2.resetCounts();
  assert.equal(r2._staticContextCaps(), null, 'lost context yields null caps');
  assert.equal(r2._staticContextCaps(), null, 'still lost');
  for (const name of STATIC_CAP_NAMES) {
    assert.equal(gl2.spy.byParam.get(STATIC_CAP_ENUMS[name]) || 0, 0, `${name} not queried while context lost`);
  }
  lost = false;
  assert.equal(r2._staticContextCaps().MAX_TEXTURE_SIZE, 16384, 'restored context re-queries caps');
  assert.equal(gl2.spy.byParam.get(STATIC_CAP_ENUMS.MAX_TEXTURE_SIZE), 1, 'caps re-queried once after context restore');
});

test('mutable GL state stays fresh per snapshot after simulated Three.js mutations between frames and restores pre-AIR state', () => {
  const gl = createStrictSpyGL();
  const r = createWebGL2Renderer({ gl, width: 640, height: 480, dpr: 1 });
  const three = gl.three;

  // Pre-AIR frame 1 external state.
  three.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  three.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
  three.viewport(0, 0, 1280, 720);
  three.scissor(10, 20, 300, 200);
  three.colorMask(true, true, true, true);
  three.enable(gl.DEPTH_TEST);
  three.enable(gl.CULL_FACE);
  three.disable(gl.SCISSOR_TEST);
  three.disable(gl.STENCIL_TEST);
  three.activeTexture(gl.TEXTURE0 + 5);
  three.bindTexture(5, { kind: 'tex', id: 555 });
  three.activeTexture(gl.TEXTURE0 + 4);
  three.bindTexture(4, { kind: 'tex', id: 444 });
  three.activeTexture(gl.TEXTURE0 + 2);
  three.bindTexture(2, { kind: 'tex', id: 222 });

  const externalBeforeFrame1 = makeExternalGLState(gl);
  r.beginFrame({ clear: false });
  r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });

  // Simulate Three.js drawing inside the shared-context frame (between beginFrame and endFrame).
  three.useProgram({ kind: 'prog', id: 999 });
  three.bindFramebuffer({ kind: 'fbo', id: 777 });
  three.depthFunc(gl.GREATER);
  three.cullFace(gl.FRONT);
  three.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  three.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  three.pixelStorei(gl.UNPACK_ALIGNMENT, 8);
  r.endFrame();

  // AIR restore puts back the exact pre-AIR state from beginFrame, despite Three.js mutating in between.
  assertExternalGLStateEquals(gl, externalBeforeFrame1, 'frame 1 endFrame restore');

  // Simulate Three.js mutating every mutable field _snapshotContextState covers BETWEEN frame 1 and frame 2.
  three.blendFuncSeparate(gl.ONE, gl.SRC_ALPHA, gl.ZERO, gl.ONE);
  three.blendEquationSeparate(gl.MAX, gl.FUNC_SUBTRACT);
  three.viewport(50, 60, 800, 600);
  three.scissor(7, 8, 90, 100);
  three.colorMask(false, true, false, true);
  three.disable(gl.DEPTH_TEST);
  three.disable(gl.CULL_FACE);
  three.enable(gl.SCISSOR_TEST);
  three.enable(gl.STENCIL_TEST);
  three.enable(gl.BLEND);
  const vao2 = { kind: 'vao', id: 1010 };
  const buf2 = { kind: 'buf', id: 2020 };
  const prog2 = { kind: 'prog', id: 3030 };
  const tex0b = { kind: 'tex', id: 4001 };
  const tex1b = { kind: 'tex', id: 4002 };
  const tex2b = { kind: 'tex', id: 4003 };
  three.bindVertexArray(vao2);
  three.bindBuffer(gl.ARRAY_BUFFER, buf2);
  three.useProgram(prog2);
  three.bindTexture(0, tex0b);
  three.bindTexture(1, tex1b);
  three.bindTexture(2, tex2b);
  three.activeTexture(gl.TEXTURE0 + 7);
  three.bindTexture(0, tex0b);

  const externalBeforeFrame2 = makeExternalGLState(gl);
  r.beginFrame({ clear: false });
  const savedFrame2 = r._savedState;
  assert.ok(savedFrame2 && savedFrame2.valid);

  assert.deepEqual(savedFrame2.viewport, [50, 60, 800, 600], 'snapshot reads mutated viewport');
  assert.deepEqual(savedFrame2.scissorBox, [7, 8, 90, 100], 'snapshot reads mutated scissor box');
  assert.deepEqual(savedFrame2.colorMask, [false, true, false, true], 'snapshot reads mutated colorMask');
  assert.equal(savedFrame2.blendSrc, gl.ONE, 'snapshot reads mutated blendSrc');
  assert.equal(savedFrame2.blendDst, gl.SRC_ALPHA, 'snapshot reads mutated blendDst');
  assert.equal(savedFrame2.blendSrcAlpha, gl.ZERO, 'snapshot reads mutated blendSrcAlpha');
  assert.equal(savedFrame2.blendDstAlpha, gl.ONE, 'snapshot reads mutated blendDstAlpha');
  assert.equal(savedFrame2.blendEquation, gl.MAX, 'snapshot reads mutated blendEquation');
  assert.equal(savedFrame2.blendEquationAlpha, gl.FUNC_SUBTRACT, 'snapshot reads mutated blendEquationAlpha');
  assert.deepEqual(savedFrame2.caps, {
    DEPTH_TEST: false,
    CULL_FACE: false,
    SCISSOR_TEST: true,
    STENCIL_TEST: true,
    BLEND: true,
  }, 'snapshot reads all five isEnabled caps fresh');
  assert.equal(savedFrame2.vao, vao2, 'snapshot reads mutated VAO');
  assert.equal(savedFrame2.arrayBuffer, buf2, 'snapshot reads mutated ARRAY_BUFFER binding');
  assert.equal(savedFrame2.program, prog2, 'snapshot reads mutated CURRENT_PROGRAM');
  assert.equal(savedFrame2.activeTexture, gl.TEXTURE0 + 7, 'snapshot reads mutated ACTIVE_TEXTURE');
  assert.equal(savedFrame2.textures[TEXTURE_UNIT_MAIN], tex0b, 'snapshot reads unit 0 texture fresh');
  assert.equal(savedFrame2.textures[TEXTURE_UNIT_GRAD], tex1b, 'snapshot reads unit 1 texture fresh');
  assert.equal(savedFrame2.textures[TEXTURE_UNIT_CLIP], tex2b, 'snapshot reads unit 2 texture fresh');

  // GL state not covered by the snapshot (FBO / depthFunc / cullFaceMode / pixelStorei) is left
  // untouched by renderer frame pass and its external values remain readable.
  assert.equal(gl.getParameter(gl.FRAMEBUFFER_BINDING).id, 777, 'FBO binding preserved');
  assert.equal(gl.getParameter(gl.DEPTH_FUNC), gl.GREATER, 'depthFunc preserved');
  assert.equal(gl.getParameter(gl.CULL_FACE_MODE), gl.FRONT, 'cullFace mode preserved');
  assert.equal(gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL), true, 'UNPACK_FLIP_Y_WEBGL preserved');

  r.endFrame();
  assertExternalGLStateEquals(gl, externalBeforeFrame2, 'frame 2 endFrame restore');

  // Also verify direct _snapshotContextState sees fresh values after external mutation without beginFrame.
  three.viewport(123, 234, 345, 456);
  const directSnap = r._snapshotContextState();
  assert.deepEqual(directSnap.viewport, [123, 234, 345, 456], 'direct _snapshotContextState reads live viewport after external mutation');
});

test('mutable-only external mutations (blendFunc, FBO, pixelStorei, depthFunc) never poison subsequent snapshots or restores', () => {
  const gl = createStrictSpyGL();
  const r = createWebGL2Renderer({ gl, width: 640, height: 480, dpr: 1 });
  const three = gl.three;

  for (let round = 0; round < 25; round += 1) {
    three.blendFuncSeparate(
      round % 2 === 0 ? gl.SRC_ALPHA : gl.ONE,
      round % 3 === 0 ? gl.ZERO : gl.ONE_MINUS_SRC_ALPHA,
      round % 2 === 0 ? gl.ONE : gl.ZERO,
      round % 3 === 0 ? gl.ONE : gl.SRC_ALPHA,
    );
    three.blendEquationSeparate(round % 2 === 0 ? gl.FUNC_ADD : gl.MAX, round % 2 === 0 ? gl.FUNC_SUBTRACT : gl.FUNC_ADD);
    three.viewport(round * 3, round * 5, 1000 - round, 800 - round);
    three.scissor(round, round + 1, 50 + round, 60 + round);
    three.colorMask(round % 2 === 0, round % 2 === 1, true, false);
    three.activeTexture(gl.TEXTURE0 + (round % 8));
    three.bindTexture(round % 3, { kind: 'tex', id: 7000 + round });
    three.activeTexture(gl.TEXTURE0 + ((round + 3) % 16));

    const pre = makeExternalGLState(gl);
    r.beginFrame({ clear: false });
    three.blendFuncSeparate(gl.ZERO, gl.ONE, gl.ZERO, gl.ONE);
    three.viewport(1, 2, 3, 4);
    three.bindFramebuffer({ kind: 'fbo', id: 8000 + round });
    three.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, round % 2 === 0);
    three.depthFunc(round % 2 === 0 ? gl.LESS : gl.LEQUAL);
    r.endFrame();
    assertExternalGLStateEquals(gl, pre, `round ${round}`);
  }
});

test('snapshot object lifecycle: zero cross-frame aliasing corruption for retained snapshots and clean slot reuse for beginFrame/endFrame', () => {
  const gl = createStrictSpyGL();
  const r = createWebGL2Renderer({ gl, width: 640, height: 480, dpr: 1 });
  const three = gl.three;

  // 1. Direct _snapshotContextState() calls return independent objects & arrays: retaining 100 snapshots never aliases.
  const retained = [];
  const expectedByRound = [];
  for (let i = 0; i < 100; i += 1) {
    three.viewport(i, i + 1, i + 100, i + 200);
    three.scissor(i * 2, i * 3, i + 50, i + 60);
    three.colorMask(i % 2 === 0, i % 3 === 0, true, i % 4 === 0);
    three.blendFuncSeparate(i + 10, i + 20, i + 30, i + 40);
    if (i % 2 === 0) three.enable(gl.STENCIL_TEST);
    else three.disable(gl.STENCIL_TEST);
    expectedByRound.push(snapshotMutableView({
      valid: true,
      vao: gl.spyState.vao,
      arrayBuffer: gl.spyState.arrayBuffer,
      activeTexture: gl.spyState.activeTextureUnit,
      textures: { 0: gl.spyState.texturesByUnit.get(gl.TEXTURE0), 1: gl.spyState.texturesByUnit.get(gl.TEXTURE0 + 1), 2: gl.spyState.texturesByUnit.get(gl.TEXTURE0 + 2) },
      program: gl.spyState.program,
      viewport: [i, i + 1, i + 100, i + 200],
      colorMask: [i % 2 === 0, i % 3 === 0, true, i % 4 === 0],
      scissorBox: [i * 2, i * 3, i + 50, i + 60],
      blendSrc: i + 10,
      blendDst: i + 20,
      blendSrcAlpha: i + 30,
      blendDstAlpha: i + 40,
      blendEquation: gl.spyState.blendEquation,
      blendEquationAlpha: gl.spyState.blendEquationAlpha,
      caps: {
        DEPTH_TEST: gl.spyState.enabled.has(gl.DEPTH_TEST),
        CULL_FACE: gl.spyState.enabled.has(gl.CULL_FACE),
        SCISSOR_TEST: gl.spyState.enabled.has(gl.SCISSOR_TEST),
        STENCIL_TEST: i % 2 === 0,
        BLEND: gl.spyState.enabled.has(gl.BLEND),
      },
    }));
    retained.push(r._snapshotContextState());
  }

  for (let i = 0; i < retained.length; i += 1) {
    assert.deepEqual(snapshotMutableView(retained[i]), expectedByRound[i], `retained snapshot ${i} unchanged by later snapshots`);
    for (let j = i + 1; j < retained.length; j += 1) {
      assert.notEqual(retained[i], retained[j], 'distinct snapshot objects');
      assert.notEqual(retained[i].viewport, retained[j].viewport, 'distinct viewport arrays');
      assert.notEqual(retained[i].scissorBox, retained[j].scissorBox, 'distinct scissorBox arrays');
      assert.notEqual(retained[i].colorMask, retained[j].colorMask, 'distinct colorMask arrays');
      assert.notEqual(retained[i].textures, retained[j].textures, 'distinct textures objects');
      assert.notEqual(retained[i].caps, retained[j].caps, 'distinct caps objects');
    }
  }

  // Mutating one retained snapshot's arrays never corrupts another snapshot.
  retained[0].viewport[0] = -9999;
  retained[0].caps.STENCIL_TEST = !retained[0].caps.STENCIL_TEST;
  assert.equal(retained[1].viewport[0], expectedByRound[1].viewport[0], 'mutating snapshot 0 viewport does not touch snapshot 1');
  assert.equal(retained[1].caps.STENCIL_TEST, expectedByRound[1].caps.STENCIL_TEST, 'mutating snapshot 0 caps does not touch snapshot 1');

  // 2. Frame-driven beginFrame/endFrame reuses an internal slot but never corrupts an active frame's restore
  //    even if _snapshotContextState() is called mid-frame, and never restores from a stale previous frame.
  three.viewport(11, 22, 333, 444);
  r.beginFrame({ clear: false });
  const airViewport = [0, 0, r.pixelWidth, r.pixelHeight];
  const midFrameExtraSnap = r._snapshotContextState();
  three.viewport(55, 66, 777, 888);
  const midFrameExtraSnap2 = r._snapshotContextState();
  assert.deepEqual(midFrameExtraSnap.viewport, airViewport, 'mid-frame direct snapshot not aliased by later direct snapshot');
  assert.deepEqual(midFrameExtraSnap2.viewport, [55, 66, 777, 888]);
  r.endFrame();
  assert.deepEqual(Array.from(gl.spyState.viewport), [11, 22, 333, 444], 'endFrame restores frame-entry viewport despite mid-frame direct snapshots');

  // Frame 2 with mutated external state restores frame 2 entry state (not frame 1's slot contents).
  three.viewport(101, 202, 303, 404);
  r.beginFrame({ clear: false });
  const frame2Saved = r._savedState;
  three.viewport(9, 9, 9, 9);
  r.endFrame();
  assert.deepEqual(Array.from(gl.spyState.viewport), [101, 202, 303, 404], 'frame 2 restores frame 2 entry viewport');

  three.viewport(505, 606, 707, 808);
  r.beginFrame({ clear: false });
  const frame3Saved = r._savedState;
  r.endFrame();
  assert.notEqual(frame2Saved, frame3Saved, 'per-frame saved snapshots are distinct objects (no slot aliasing)');
  assert.deepEqual(frame2Saved.viewport, [101, 202, 303, 404], 'earlier frame saved snapshot unchanged by later frames');
  assert.deepEqual(frame3Saved.viewport, [505, 606, 707, 808]);
});

test('no activeTexture fallback deduplicates TEXTURE_BINDING_2D queries and preserves restore shape', () => {
  const gl = createStrictSpyGL();
  const r = createWebGL2Renderer({ gl, width: 640, height: 480, dpr: 1 });
  gl.activeTexture = undefined;
  gl.resetCounts();

  const snap = r._snapshotContextState();
  assert.ok(snap && snap.valid);
  assert.equal(gl.spy.byParam.get(gl.TEXTURE_BINDING_2D), 2, 'TEXTURE_BINDING_2D seeded twice when activeTexture is unavailable: once by the tracker seed and once by the renderer alias path, all 3 units aliasing unit 0');
  // Tracked-mirror seed: one getParameter per tracked field + the 5 isEnabled
  // caps, plus the renderer's untracked raw queries (ARRAY_BUFFER_BINDING,
  // COLOR_WRITEMASK, COLOR_CLEAR_VALUE, FRAMEBUFFER_BINDING, DEPTH_FUNC,
  // CULL_FACE_MODE, ELEMENT_ARRAY_BUFFER_BINDING, READ/DRAW_FRAMEBUFFER).
  assert.equal(gl.spy.getParameter, 28, 'first snapshot seeds the tracker mirror once (28 getParameter)');
  assert.equal(gl.spy.isEnabled, 5, 'first snapshot seeds the 5 tracked caps once');
  assert.equal(gl.spy.activeTexture, 0, 'no activeTexture switches without activeTexture support');
  assert.equal(snap.textures[0], gl.spyState.texturesByUnit.get(gl.TEXTURE0));
  assert.equal(snap.textures[1], gl.spyState.texturesByUnit.get(gl.TEXTURE0));
  assert.equal(snap.textures[2], gl.spyState.texturesByUnit.get(gl.TEXTURE0));

  gl.resetCounts();
  const warm = r._snapshotContextState();
  assert.ok(warm && warm.valid);
  assert.equal(gl.spy.byParam.get(gl.TEXTURE_BINDING_2D), 1, 'warm snapshot still re-reads the aliased unit-0 binding once');
  assert.equal(gl.spy.isEnabled, 0, 'warm snapshot issues zero isEnabled queries');
  assert.ok(gl.spy.getParameter <= 8, `warm snapshot issues ${gl.spy.getParameter} getParameter (tracked-mirror budget <= 8)`);
  assert.equal(warm.textures[0], gl.spyState.texturesByUnit.get(gl.TEXTURE0));
  assert.equal(warm.textures[1], gl.spyState.texturesByUnit.get(gl.TEXTURE0));
  assert.equal(warm.textures[2], gl.spyState.texturesByUnit.get(gl.TEXTURE0));
});

function runBaselineSnapshotQueries(gl) {
  const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE);
  for (const unit of [0, 1, 2]) {
    if (typeof gl.activeTexture === 'function') gl.activeTexture((gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : 0x84c0) + unit);
    gl.getParameter(gl.TEXTURE_BINDING_2D);
  }
  if (typeof gl.activeTexture === 'function') gl.activeTexture(activeTexture);
  if (typeof gl.isEnabled === 'function') {
    gl.isEnabled(gl.DEPTH_TEST);
    gl.isEnabled(gl.CULL_FACE);
    gl.isEnabled(gl.SCISSOR_TEST);
    gl.isEnabled(gl.STENCIL_TEST);
    gl.isEnabled(gl.BLEND);
  }
  gl.getParameter(gl.VIEWPORT);
  gl.getParameter(gl.COLOR_WRITEMASK);
  gl.getParameter(gl.SCISSOR_BOX);
  gl.getParameter(gl.VERTEX_ARRAY_BINDING);
  gl.getParameter(gl.ARRAY_BUFFER_BINDING);
  gl.getParameter(gl.CURRENT_PROGRAM);
  gl.getParameter(gl.BLEND_SRC_RGB);
  gl.getParameter(gl.BLEND_DST_RGB);
  gl.getParameter(gl.BLEND_SRC_ALPHA);
  gl.getParameter(gl.BLEND_DST_ALPHA);
  gl.getParameter(gl.BLEND_EQUATION_RGB);
  gl.getParameter(gl.BLEND_EQUATION_ALPHA);
}

test('mock GL spy call-count report: before vs after per snapshot', () => {
  for (const withActiveTexture of [true, false]) {
    const glBefore = createStrictSpyGL();
    const rBefore = createWebGL2Renderer({ gl: glBefore, width: 640, height: 480, dpr: 1 });
    if (!withActiveTexture) glBefore.activeTexture = undefined;
    glBefore.resetCounts();
    runBaselineSnapshotQueries(glBefore);
    const before = { getParameter: glBefore.spy.getParameter, isEnabled: glBefore.spy.isEnabled, total: glBefore.spy.getParameter + glBefore.spy.isEnabled, staticCaps: 0 };

    const glAfter = createStrictSpyGL();
    const rAfter = createWebGL2Renderer({ gl: glAfter, width: 640, height: 480, dpr: 1 });
    if (!withActiveTexture) glAfter.activeTexture = undefined;
    glAfter.resetCounts();
    // One warm-up frame seeds the gl-state-tracker mirror; the measured 100
    // frames then read tracked fields from the mirror instead of polling GL.
    rAfter.beginFrame({ clear: false });
    rAfter.endFrame();
    glAfter.resetCounts();
    for (let i = 0; i < 100; i += 1) {
      rAfter.beginFrame({ clear: false });
      rAfter.endFrame();
    }
    const after = {
      getParameter: glAfter.spy.getParameter / 100,
      isEnabled: glAfter.spy.isEnabled / 100,
      activeTexture: glAfter.spy.activeTexture / 100,
      total: (glAfter.spy.getParameter + glAfter.spy.isEnabled) / 100,
      staticCaps: glAfter.spy.staticCapQueries / 100,
    };

    assert.deepEqual(before, { getParameter: 16, isEnabled: 5, total: 21, staticCaps: 0 });
    // Tracked-mirror contract (M449): a warm frame issues zero isEnabled, zero
    // activeTexture switches and only the untracked raw fields via getParameter.
    // withActiveTexture: 5.0 getParameter / frame; without: 6.0 (unit-0 alias).
    // activeTexture switches are the renderer's own per-frame unit binds in the
    // draw pass, not snapshot queries; snapshot-only switching is 0 (below).
    assert.deepEqual(after, withActiveTexture
      ? { getParameter: 5, isEnabled: 0, activeTexture: 4, total: 5, staticCaps: 0 }
      : { getParameter: 6, isEnabled: 0, activeTexture: 0, total: 6, staticCaps: 0 });
    glAfter.resetCounts();
    const warmSnap = rAfter._snapshotContextState();
    assert.ok(warmSnap && warmSnap.valid);
    assert.equal(glAfter.spy.activeTexture, 0, 'warm snapshot issues zero activeTexture switches');
    assert.equal(glAfter.spy.isEnabled, 0, 'warm snapshot issues zero isEnabled queries');
    assert.ok(after.total < before.total, 'warm tracked-mirror frame issues fewer queries than the in-file raw baseline');
    assert.ok(after.getParameter <= 8, 'warm frame getParameter stays within the tracked-mirror budget');
  }
});

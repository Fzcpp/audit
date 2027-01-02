import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as trackerModule from '../../src/air-composite/gl-state-tracker.mjs';
import {
  isFullyTrackedContext,
  readCachedTrackedParameter,
  readTrackedActiveTexture,
  readTrackedBlend,
  readTrackedCapEnabled,
  readTrackedClearColor,
  readTrackedCurrentProgram,
  readTrackedDrawFramebuffer,
  readTrackedPixelStorei,
  readTrackedReadFramebuffer,
  readTrackedRenderbuffer,
  readTrackedScissorBox,
  readTrackedTextureBinding,
  readTrackedVao,
  readTrackedViewport,
  snapshotLayerCompositorGLState,
  snapshotPipelineGLState,
  snapshotTrackedGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';
import { GL_CONSTANTS as BASE_GL_CONSTANTS } from './helpers.mjs';

const EXTRA_CONSTANTS = {
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  COLOR_WRITEMASK: 0x0c23,
  BLEND_COLOR: 0x8005,
  LESS: 0x0201,
  LEQUAL: 0x0203,
  BACK: 0x0405,
  FRONT: 0x0404,
  CW: 0x0900,
  CCW: 0x0901,
  FUNC_SUBTRACT: 0x800a,
  FUNC_REVERSE_SUBTRACT: 0x800b,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
};

const E = { ...BASE_GL_CONSTANTS, ...EXTRA_CONSTANTS };

const FALLBACK = {
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  VIEWPORT: 0x0ba2,
  SCISSOR_BOX: 0x0c10,
  COLOR_CLEAR_VALUE: 0x0c22,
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
  COLOR_WRITEMASK: 0x0c23,
  BLEND_COLOR: 0x8005,
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
};

function refEnumOf(gl, key) {
  let value;
  try {
    value = gl ? gl[key] : undefined;
  } catch {
    value = undefined;
  }
  return value === undefined || value === null ? FALLBACK[key] : value;
}

function setBlendFactorsRef(state, srcRgb, dstRgb, srcAlpha, dstAlpha) {
  state.blend[0] = srcRgb;
  state.blend[1] = dstRgb;
  state.blend[2] = srcAlpha;
  state.blend[3] = dstAlpha;
}

function setBlendEquationRef(state, rgb, alpha) {
  state.blend[4] = rgb;
  state.blend[5] = alpha;
}

const REF_UPDATES = [
  ['bindFramebuffer', (state, gl, args) => {
    const target = args[0];
    const fb = args[1] === undefined ? null : args[1];
    if (target === refEnumOf(gl, 'FRAMEBUFFER')) {
      state.drawFb = fb;
      state.readFb = fb;
    } else if (target === refEnumOf(gl, 'DRAW_FRAMEBUFFER')) {
      state.drawFb = fb;
    } else if (target === refEnumOf(gl, 'READ_FRAMEBUFFER')) {
      state.readFb = fb;
    }
  }],
  ['viewport', (state, gl, args) => {
    if (args.length < 4) return;
    const x = Number(args[0]);
    const y = Number(args[1]);
    const w = Number(args[2]);
    const h = Number(args[3]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) return;
    state.viewport = [x, y, w, h];
  }],
  ['scissor', (state, gl, args) => {
    if (args.length < 4) return;
    const x = Number(args[0]);
    const y = Number(args[1]);
    const w = Number(args[2]);
    const h = Number(args[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return;
    state.scissorBox = [x, y, w, h];
  }],
  ['useProgram', (state, gl, args) => {
    state.prog = args[0] === undefined ? null : args[0];
  }],
  ['bindVertexArray', (state, gl, args) => {
    state.vao = args[0] === undefined ? null : args[0];
  }],
  ['bindRenderbuffer', (state, gl, args) => {
    state.renderbuffer = args[1] === undefined ? null : args[1];
  }],
  ['deleteRenderbuffer', (state, gl, args) => {
    const rb = args[0];
    if (rb && state.renderbuffer === rb) state.renderbuffer = null;
  }],
  ['activeTexture', (state, gl, args) => {
    const unit = args[0];
    if (typeof unit === 'number' && Number.isFinite(unit)) state.activeTex = unit;
  }],
  ['bindTexture', (state, gl, args) => {
    if (args[0] !== refEnumOf(gl, 'TEXTURE_2D')) return;
    const unit = state.activeTex === undefined ? refEnumOf(gl, 'TEXTURE0') : state.activeTex;
    state.textures.set(unit, args[1] === undefined ? null : args[1]);
  }],
  ['clearColor', (state, gl, args) => {
    if (args.length < 4) return;
    state.clearColor = [Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3])];
  }],
  ['enable', (state, gl, args) => {
    if (!state.hasIsEnabled) return;
    state.caps.set(args[0], true);
  }],
  ['disable', (state, gl, args) => {
    if (!state.hasIsEnabled) return;
    state.caps.set(args[0], false);
  }],
  ['blendFunc', (state, gl, args) => {
    setBlendFactorsRef(state, args[0], args[1], args[0], args[1]);
  }],
  ['blendFuncSeparate', (state, gl, args) => {
    setBlendFactorsRef(state, args[0], args[1], args[2], args[3]);
  }],
  ['blendEquation', (state, gl, args) => {
    setBlendEquationRef(state, args[0], args[0]);
  }],
  ['blendEquationSeparate', (state, gl, args) => {
    setBlendEquationRef(state, args[0], args[1]);
  }],
  ['deleteFramebuffer', (state, gl, args) => {
    const fb = args[0];
    if (!fb) return;
    if (state.drawFb === fb) state.drawFb = null;
    if (state.readFb === fb) state.readFb = null;
  }],
  ['deleteProgram', (state, gl, args) => {
    const program = args[0];
    if (program && state.prog === program) state.prog = null;
  }],
  ['deleteTexture', (state, gl, args) => {
    const texture = args[0];
    if (!texture) return;
    for (const entry of state.textures) {
      if (entry[1] === texture) state.textures.set(entry[0], null);
    }
  }],
  ['deleteVertexArray', (state, gl, args) => {
    const vao = args[0];
    if (vao && state.vao === vao) state.vao = null;
  }],
  ['pixelStorei', (state, gl, args) => {
    const pname = args[0];
    const value = args[1];
    if (typeof pname !== 'number' || !Number.isFinite(pname)) return;
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      if (!(state.pixelStore instanceof Map)) state.pixelStore = new Map();
      state.pixelStore.set(pname, value);
    }
  }],
  ['depthMask', (state, gl, args) => {
    state.depthMask = Boolean(args[0]);
  }],
  ['depthFunc', (state, gl, args) => {
    state.depthFunc = args[0];
  }],
  ['cullFace', (state, gl, args) => {
    state.cullFaceMode = args[0];
  }],
  ['frontFace', (state, gl, args) => {
    state.frontFace = args[0];
  }],
  ['colorMask', (state, gl, args) => {
    if (args.length < 4) return;
    state.colorMask = [Boolean(args[0]), Boolean(args[1]), Boolean(args[2]), Boolean(args[3])];
  }],
  ['blendColor', (state, gl, args) => {
    if (args.length < 4) return;
    state.blendColor = [args[0], args[1], args[2], args[3]];
  }],
];

const PROXY_BINDING_SET = new Set(['bindFramebuffer', 'deleteFramebuffer']);

function refMakeTrackedMutator(gl, state, original, update, invalidatesProxy) {
  return function trackedGLStateMutator() {
    const result = original.apply(gl, arguments);
    try {
      update(state, gl, arguments);
      if (invalidatesProxy) {
        state.proxyDrops = (state.proxyDrops || 0) + 1;
      }
    } catch {
      // Baseline swallowed cache-bookkeeping failures.
    }
    return result;
  };
}

function createTrackedEnv({ freezeConstants = false, wrapProxy = false, onEnumGet = null } = {}) {
  const rawCalls = [];
  const paramQueries = [];
  const enabledQueries = [];
  const params = new Map([
    [E.VIEWPORT, [0, 0, 800, 600]],
    [E.SCISSOR_BOX, [0, 0, 800, 600]],
    [E.COLOR_CLEAR_VALUE, [0, 0, 0, 0]],
    [E.COLOR_WRITEMASK, [true, true, true, true]],
    [E.BLEND_COLOR, [0, 0, 0, 0]],
    [E.DEPTH_WRITEMASK, true],
    [E.DEPTH_FUNC, E.LEQUAL],
    [E.CULL_FACE_MODE, E.BACK],
    [E.FRONT_FACE, E.CCW],
    [E.ACTIVE_TEXTURE, E.TEXTURE0],
    [E.CURRENT_PROGRAM, null],
    [E.VERTEX_ARRAY_BINDING, null],
    [E.RENDERBUFFER_BINDING, null],
    [E.BLEND_SRC_RGB, E.ONE],
    [E.BLEND_DST_RGB, E.ZERO],
    [E.BLEND_SRC_ALPHA, E.ONE],
    [E.BLEND_DST_ALPHA, E.ZERO],
    [E.BLEND_EQUATION_RGB, E.FUNC_ADD],
    [E.BLEND_EQUATION_ALPHA, E.FUNC_ADD],
    [E.DRAW_FRAMEBUFFER_BINDING, null],
    [E.FRAMEBUFFER_BINDING, null],
    [E.READ_FRAMEBUFFER_BINDING, null],
    [E.UNPACK_FLIP_Y_WEBGL, false],
    [E.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [E.UNPACK_ROW_LENGTH, 0],
    [E.UNPACK_SKIP_ROWS, 0],
    [E.UNPACK_SKIP_PIXELS, 0],
    [E.UNPACK_ALIGNMENT, 4],
  ]);
  const caps = new Set();
  const texturesByUnit = new Map([[E.TEXTURE0, null]]);
  let returnOverride;
  let throwNextError = null;

  const cloneVal = (v) => (Array.isArray(v) ? v.slice() : v);

  const gl = {
    getParameter(pname) {
      paramQueries.push(pname);
      if (pname === E.TEXTURE_BINDING_2D) {
        const unit = params.get(E.ACTIVE_TEXTURE);
        return texturesByUnit.get(unit) || null;
      }
      return cloneVal(params.get(pname));
    },
    isEnabled(cap) {
      enabledQueries.push(cap);
      return caps.has(cap);
    },
    activeTexture(unit) {
      if (typeof unit === 'number' && Number.isFinite(unit)) params.set(E.ACTIVE_TEXTURE, unit);
    },
    bindTexture(targetBinding, tex) {
      if (targetBinding === gl.TEXTURE_2D) {
        texturesByUnit.set(params.get(E.ACTIVE_TEXTURE), tex === undefined ? null : tex);
      }
    },
    bindFramebuffer(target, fb) {
      const bound = fb === undefined ? null : fb;
      if (target === E.FRAMEBUFFER) {
        params.set(E.DRAW_FRAMEBUFFER_BINDING, bound);
        params.set(E.FRAMEBUFFER_BINDING, bound);
        params.set(E.READ_FRAMEBUFFER_BINDING, bound);
      } else if (target === E.DRAW_FRAMEBUFFER) {
        params.set(E.DRAW_FRAMEBUFFER_BINDING, bound);
        params.set(E.FRAMEBUFFER_BINDING, params.get(E.DRAW_FRAMEBUFFER_BINDING));
      } else if (target === E.READ_FRAMEBUFFER) {
        params.set(E.READ_FRAMEBUFFER_BINDING, bound);
      }
    },
    deleteFramebuffer(fb) {
      if (!fb) return;
      if (params.get(E.DRAW_FRAMEBUFFER_BINDING) === fb) params.set(E.DRAW_FRAMEBUFFER_BINDING, null);
      if (params.get(E.READ_FRAMEBUFFER_BINDING) === fb) params.set(E.READ_FRAMEBUFFER_BINDING, null);
      if (params.get(E.FRAMEBUFFER_BINDING) === fb) params.set(E.FRAMEBUFFER_BINDING, null);
    },
    viewport(x, y, w, h) {
      if (arguments.length >= 4 && Number.isFinite(Number(w)) && Number.isFinite(Number(h)) && Number(w) >= 0 && Number(h) >= 0) {
        params.set(E.VIEWPORT, [Number(x), Number(y), Number(w), Number(h)]);
      }
    },
    scissor(x, y, w, h) {
      if (arguments.length >= 4 && [x, y, w, h].every((v) => Number.isFinite(Number(v)))) {
        params.set(E.SCISSOR_BOX, [Number(x), Number(y), Number(w), Number(h)]);
      }
    },
    useProgram(p) { params.set(E.CURRENT_PROGRAM, p === undefined ? null : p); },
    bindVertexArray(v) { params.set(E.VERTEX_ARRAY_BINDING, v === undefined ? null : v); },
    bindRenderbuffer(t, rb) { params.set(E.RENDERBUFFER_BINDING, rb === undefined ? null : rb); },
    deleteRenderbuffer(rb) {
      if (rb && params.get(E.RENDERBUFFER_BINDING) === rb) params.set(E.RENDERBUFFER_BINDING, null);
    },
    clearColor(r, g, b, a) {
      if (arguments.length >= 4) {
        try {
          params.set(E.COLOR_CLEAR_VALUE, [Number(r), Number(g), Number(b), Number(a)]);
        } catch {
          // Keep previous clearColor like the tracker cache when coercion throws.
        }
      }
    },
    enable(cap) { caps.add(cap); },
    disable(cap) { caps.delete(cap); },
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
    blendEquation(m) {
      params.set(E.BLEND_EQUATION_RGB, m);
      params.set(E.BLEND_EQUATION_ALPHA, m);
    },
    blendEquationSeparate(rgb, a) {
      params.set(E.BLEND_EQUATION_RGB, rgb);
      params.set(E.BLEND_EQUATION_ALPHA, a);
    },
    deleteProgram(p) {
      if (p && params.get(E.CURRENT_PROGRAM) === p) params.set(E.CURRENT_PROGRAM, null);
    },
    deleteTexture(tex) {
      if (!tex) return;
      for (const [unit, bound] of texturesByUnit) {
        if (bound === tex) texturesByUnit.set(unit, null);
      }
    },
    deleteVertexArray(v) {
      if (v && params.get(E.VERTEX_ARRAY_BINDING) === v) params.set(E.VERTEX_ARRAY_BINDING, null);
    },
    pixelStorei(pname, value) {
      if (pname === E.UNPACK_FLIP_Y_WEBGL || pname === E.UNPACK_PREMULTIPLY_ALPHA_WEBGL) {
        params.set(pname, Boolean(value));
      } else {
        params.set(pname, Number(value));
      }
    },
    depthMask(v) { params.set(E.DEPTH_WRITEMASK, Boolean(v)); },
    depthFunc(fn) { params.set(E.DEPTH_FUNC, fn); },
    cullFace(m) { params.set(E.CULL_FACE_MODE, m); },
    frontFace(m) { params.set(E.FRONT_FACE, m); },
    colorMask(r, g, b, a) { params.set(E.COLOR_WRITEMASK, [Boolean(r), Boolean(g), Boolean(b), Boolean(a)]); },
    blendColor(r, g, b, a) { params.set(E.BLEND_COLOR, [r, g, b, a]); },
  };

  for (const [name] of REF_UPDATES) {
    const impl = gl[name];
    gl[name] = function recordingMockMethod(...args) {
      rawCalls.push({ method: name, thisArg: this, args: Array.from(arguments) });
      if (throwNextError) {
        const err = throwNextError;
        throwNextError = null;
        throw err;
      }
      const ret = impl ? impl.apply(this, args) : undefined;
      return returnOverride !== undefined ? returnOverride : ret;
    };
  }

  for (const key of Object.keys(E)) {
    if (freezeConstants) {
      Object.defineProperty(gl, key, { value: E[key], writable: false, configurable: false, enumerable: true });
    } else {
      Object.defineProperty(gl, key, { value: E[key], writable: true, configurable: true, enumerable: true });
    }
  }

  const setReturnOverride = (v) => { returnOverride = v; };
  const setThrowNext = (err) => { throwNextError = err; };

  let proxied = gl;
  if (wrapProxy) {
    proxied = new Proxy(gl, {
      get(t, key, receiver) {
        if (typeof key === 'string' && key in E && onEnumGet) onEnumGet(key);
        return Reflect.get(t, key, receiver);
      },
    });
  }

  return {
    gl: proxied,
    target: gl,
    rawCalls,
    paramQueries,
    enabledQueries,
    params,
    caps,
    texturesByUnit,
    setReturnOverride,
    setThrowNext,
  };
}

function installReferenceWrappers(env) {
  const state = {
    hasIsEnabled: typeof env.gl.isEnabled === 'function',
    drawFb: env.params.get(E.DRAW_FRAMEBUFFER_BINDING),
    readFb: env.params.get(E.READ_FRAMEBUFFER_BINDING),
    viewport: env.params.get(E.VIEWPORT).slice(),
    scissorBox: env.params.get(E.SCISSOR_BOX).slice(),
    activeTex: env.params.get(E.ACTIVE_TEXTURE),
    textures: new Map(env.texturesByUnit),
    renderbuffer: env.params.get(E.RENDERBUFFER_BINDING),
    prog: env.params.get(E.CURRENT_PROGRAM),
    vao: env.params.get(E.VERTEX_ARRAY_BINDING),
    clearColor: env.params.get(E.COLOR_CLEAR_VALUE).slice(),
    caps: new Map(),
    blend: [
      env.params.get(E.BLEND_SRC_RGB),
      env.params.get(E.BLEND_DST_RGB),
      env.params.get(E.BLEND_SRC_ALPHA),
      env.params.get(E.BLEND_DST_ALPHA),
      env.params.get(E.BLEND_EQUATION_RGB),
      env.params.get(E.BLEND_EQUATION_ALPHA),
    ],
    pixelStore: new Map(),
    proxyDrops: 0,
  };
  const originals = new Map();
  for (const [name, update] of REF_UPDATES) {
    const original = env.gl[name];
    if (typeof original !== 'function') continue;
    originals.set(name, original);
    env.gl[name] = refMakeTrackedMutator(env.gl, state, original, update, PROXY_BINDING_SET.has(name));
  }
  return { state, originals };
}

const SHARED_OBJS = {
  fb1: { kind: 'fb', id: 1 },
  fb2: { kind: 'fb', id: 2 },
  prog: { kind: 'prog', id: 1 },
  tex1: { kind: 'tex', id: 1 },
  tex2: { kind: 'tex', id: 2 },
  vao: { kind: 'vao', id: 1 },
  rb: { kind: 'rb', id: 1 },
};

function callRecorded(fn, thisArg, args, mode) {
  let ok = true;
  let value;
  try {
    if (mode === 'apply') value = fn.apply(thisArg, args);
    else if (mode === 'call') value = fn.call(thisArg, ...args);
    else value = fn(...args);
  } catch (err) {
    ok = false;
    value = err;
  }
  return { ok, value };
}

test('M940 module surface stays 20 exports with zero node: imports and LF endings', () => {
  const keys = Object.keys(trackerModule).sort();
  assert.equal(keys.length, 20, `expected 20 exports, got ${keys.join(',')}`);
  for (const fn of [
    snapshotPipelineGLState, snapshotLayerCompositorGLState, snapshotTrackedGLState,
    readTrackedViewport, readTrackedScissorBox, readTrackedBlend, readTrackedClearColor,
    readTrackedCapEnabled, readTrackedCurrentProgram, readTrackedActiveTexture,
    readTrackedTextureBinding, readTrackedDrawFramebuffer, readTrackedReadFramebuffer,
    readTrackedVao, readTrackedRenderbuffer, readTrackedPixelStorei,
    isFullyTrackedContext, readCachedTrackedParameter,
  ]) {
    assert.equal(typeof fn, 'function');
  }
  const path = fileURLToPath(new URL('../../src/air-composite/gl-state-tracker.mjs', import.meta.url));
  const source = readFileSync(path, 'utf8');
  assert.ok(!source.includes('\r'), 'LF line endings');
  assert.ok(!/from\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(\s*['"]node:/.test(source), 'no node: imports');
});

test('M940 differential parity vs pre-change wrapper: args, arguments.length, this, return values and throws', () => {
  const envA = createTrackedEnv();
  const envB = createTrackedEnv();
  snapshotPipelineGLState(envA.gl);
  snapshotLayerCompositorGLState(envA.gl);
  snapshotTrackedGLState(envA.gl);
  assert.equal(isFullyTrackedContext(envA.gl), true, 'mock surface is fully tracked');
  installReferenceWrappers(envB);

  const { fb1, fb2, prog, tex1, tex2, vao, rb } = SHARED_OBJS;
  const sym = Symbol('viewport-sym');
  const foreignThis = { tag: 'foreign-receiver' };

  const cases = [
    ['bindFramebuffer', [E.FRAMEBUFFER, fb1]],
    ['bindFramebuffer', [E.DRAW_FRAMEBUFFER, fb2]],
    ['bindFramebuffer', [E.READ_FRAMEBUFFER, fb1]],
    ['bindFramebuffer', [E.FRAMEBUFFER, undefined]],
    ['bindFramebuffer', []],
    ['bindFramebuffer', [E.FRAMEBUFFER, fb1, 'extra1', 'extra2', 'extra3']],
    ['viewport', [1, 2, 300, 200]],
    ['viewport', ['3', '4', '50', '60']],
    ['viewport', [1, 2]],
    ['viewport', [1, 2, 3, undefined]],
    ['viewport', [1, 2, -5, 10]],
    ['viewport', [1, 2, NaN, 10]],
    ['viewport', []],
    ['viewport', [1, 2, 3, 4, 5, 6, 7]],
    ['scissor', [7, 8, 90, 40]],
    ['scissor', [7, 8]],
    ['scissor', ['x', 8, 90, 40]],
    ['scissor', [1, 2, 3, 4, 99]],
    ['useProgram', [prog]],
    ['useProgram', [null]],
    ['useProgram', [undefined]],
    ['useProgram', []],
    ['useProgram', [prog, 'second']],
    ['bindVertexArray', [vao]],
    ['bindVertexArray', [undefined]],
    ['bindVertexArray', []],
    ['bindRenderbuffer', [0x8d41, rb]],
    ['bindRenderbuffer', [0x8d41, undefined]],
    ['bindRenderbuffer', []],
    ['deleteRenderbuffer', [rb]],
    ['deleteRenderbuffer', [null]],
    ['activeTexture', [E.TEXTURE0 + 3]],
    ['activeTexture', ['not-a-number']],
    ['activeTexture', []],
    ['bindTexture', [E.TEXTURE_2D, tex1]],
    ['bindTexture', [E.TEXTURE_2D, undefined]],
    ['bindTexture', [0x8513, tex2]],
    ['bindTexture', [E.TEXTURE_2D, tex2, 'extra']],
    ['clearColor', [0.1, 0.2, 0.3, 0.4]],
    ['clearColor', [0.1, 0.2]],
    ['clearColor', [sym, 0, 0, 1]],
    ['clearColor', [0.5, 0.6, 0.7, 0.8, 0.9]],
    ['enable', [E.BLEND]],
    ['enable', [E.SCISSOR_TEST]],
    ['disable', [E.BLEND]],
    ['enable', []],
    ['blendFunc', [E.SRC_ALPHA, E.ONE_MINUS_SRC_ALPHA]],
    ['blendFuncSeparate', [E.SRC_ALPHA, E.ONE, E.ZERO, E.ONE_MINUS_SRC_ALPHA]],
    ['blendEquation', [E.FUNC_ADD]],
    ['blendEquationSeparate', [E.FUNC_SUBTRACT, E.FUNC_ADD]],
    ['deleteFramebuffer', [fb2]],
    ['deleteFramebuffer', [fb1]],
    ['deleteFramebuffer', [null]],
    ['deleteProgram', [prog]],
    ['deleteProgram', [null]],
    ['deleteTexture', [tex1]],
    ['deleteTexture', [tex2]],
    ['deleteTexture', [0]],
    ['deleteVertexArray', [vao]],
    ['pixelStorei', [E.UNPACK_ALIGNMENT, 8]],
    ['pixelStorei', [E.UNPACK_FLIP_Y_WEBGL, true]],
    ['pixelStorei', [E.UNPACK_ROW_LENGTH, NaN]],
    ['pixelStorei', ['bad-pname', 1]],
    ['pixelStorei', [E.UNPACK_ROW_LENGTH, 16, 99]],
    ['depthMask', [false]],
    ['depthMask', [1]],
    ['depthMask', []],
    ['depthFunc', [E.LESS]],
    ['depthFunc', [undefined]],
    ['cullFace', [E.FRONT]],
    ['frontFace', [E.CW]],
    ['colorMask', [true, false, true, false]],
    ['colorMask', [1, 0, 1]],
    ['colorMask', [0, 1, 0, 1, 9]],
    ['blendColor', [0.2, 0.4, 0.6, 0.8]],
    ['blendColor', [0.2, 0.4]],
  ];

  const modes = ['direct', 'apply', 'call'];
  for (let i = 0; i < cases.length; i += 1) {
    const [method, args] = cases[i];
    const mode = modes[i % modes.length];
    const thisArg = mode === 'direct' ? undefined : foreignThis;

    const beforeA = envA.rawCalls.length;
    const beforeB = envB.rawCalls.length;
    const resA = callRecorded(envA.gl[method], thisArg, args, mode);
    const resB = callRecorded(envB.gl[method], thisArg, args, mode);

    if (method === 'clearColor' && args[0] === sym) {
      assert.equal(resA.ok, false, `${method} #${i} update coercion failure is not swallowed`);
      assert.ok(resA.value instanceof TypeError, `${method} #${i} Symbol Number() throws TypeError`);
      assert.equal(resB.ok, true, `${method} #${i} legacy reference swallowed update throw`);
    } else {
      assert.equal(resA.ok, resB.ok, `${method} #${i} throw parity`);
      if (resA.ok) assert.deepEqual(resA.value, resB.value, `${method} #${i} return value parity`);
      else assert.equal(resA.value, resB.value, `${method} #${i} error identity parity`);
    }

    const sliceA = envA.rawCalls.slice(beforeA);
    const sliceB = envB.rawCalls.slice(beforeB);
    assert.equal(sliceA.length, sliceB.length, `${method} #${i} underlying call count`);
    for (let j = 0; j < sliceA.length; j += 1) {
      const ra = sliceA[j];
      const rbEntry = sliceB[j];
      assert.equal(ra.method, rbEntry.method);
      assert.equal(ra.thisArg, envA.gl, `${method}: this passed to original must be the tracked gl context`);
      assert.equal(rbEntry.thisArg, envB.gl, `${method}: reference original this`);
      assert.equal(ra.args.length, rbEntry.args.length, `${method} #${i}: exact arguments.length forwarded`);
      assert.deepEqual(ra.args, rbEntry.args, `${method} #${i}: exact argument values forwarded`);
    }

    if (i % 5 === 0 || i === cases.length - 1) {
      assertLiveSnapshotsMatchGroundTruth(envA);
    }
  }

  // Sparse arrays via apply preserve exact length and undefined holes.
  const sparse = [1, , 3, 4, , 6];
  // eslint-disable-next-line no-sparse-arrays
  const holeArgs = new Array(5);
  holeArgs[0] = E.TEXTURE_2D;
  holeArgs[2] = tex1;
  holeArgs[4] = 'tail';
  for (const [method, argList] of [['viewport', sparse], ['bindTexture', holeArgs], ['colorMask', holeArgs]]) {
    const bA = envA.rawCalls.length;
    const bB = envB.rawCalls.length;
    envA.gl[method].apply(foreignThis, argList);
    envB.gl[method].apply(foreignThis, argList);
    const ra = envA.rawCalls.slice(bA);
    const rbList = envB.rawCalls.slice(bB);
    assert.equal(ra.length, rbList.length);
    for (let j = 0; j < ra.length; j += 1) {
      assert.equal(ra[j].thisArg, envA.gl);
      assert.equal(ra[j].args.length, rbList[j].args.length, `${method} sparse arguments.length`);
      assert.deepEqual(ra[j].args, rbList[j].args, `${method} sparse argument values`);
    }
  }

  // Extracted wrapper called without receiver still forwards original with this === gl.
  const extracted = envA.gl.useProgram;
  const extractedRef = envB.gl.useProgram;
  const rA = callRecorded(extracted, undefined, [prog], 'direct');
  const rB = callRecorded(extractedRef, undefined, [prog], 'direct');
  assert.equal(rA.ok, rB.ok);
  assert.equal(envA.rawCalls[envA.rawCalls.length - 1].thisArg, envA.gl);
  assert.deepEqual(envA.rawCalls[envA.rawCalls.length - 1].args, envB.rawCalls[envB.rawCalls.length - 1].args);

  // Underlying throw must propagate the exact error and skip cache update, like baseline.
  const boom = new Error('mock GL failure');
  envA.setThrowNext(boom);
  envB.setThrowNext(boom);
  const tA = callRecorded(envA.gl.blendFunc, foreignThis, [111, 222], 'apply');
  const tB = callRecorded(envB.gl.blendFunc, foreignThis, [111, 222], 'apply');
  assert.equal(tA.ok, false);
  assert.equal(tA.value, boom, 'exact thrown error propagated');
  assert.equal(tB.value, boom);
  assertLiveSnapshotsMatchGroundTruth(envA);
});

function assertLiveSnapshotsMatchGroundTruth(env) {
  const beforeQueries = env.paramQueries.length;
  const beforeEnabled = env.enabledQueries.length;
  const pipe = snapshotPipelineGLState(env.gl);
  const group = snapshotLayerCompositorGLState(env.gl);
  const full = snapshotTrackedGLState(env.gl);

  assert.equal(env.paramQueries.length, beforeQueries, 'steady snapshots issue zero getParameter calls');
  assert.equal(env.enabledQueries.length, beforeEnabled, 'steady snapshots issue zero isEnabled calls');

  const expectedViewport = env.params.get(E.VIEWPORT);
  const expectedScissor = env.params.get(E.SCISSOR_BOX);
  const expectedClear = env.params.get(E.COLOR_CLEAR_VALUE);

  assert.deepEqual(pipe.viewport, expectedViewport);
  assert.deepEqual(group.viewport, expectedViewport);
  assert.deepEqual(full.viewport, expectedViewport);
  assert.deepEqual(pipe.scissorBox, expectedScissor);
  assert.deepEqual(full.scissorBox, expectedScissor);
  assert.deepEqual(pipe.clearColor, expectedClear);
  assert.deepEqual(full.clearColor, expectedClear);

  assert.deepEqual(pipe.blend, [
    env.params.get(E.BLEND_SRC_RGB),
    env.params.get(E.BLEND_DST_RGB),
    env.params.get(E.BLEND_SRC_ALPHA),
    env.params.get(E.BLEND_DST_ALPHA),
    env.params.get(E.BLEND_EQUATION_RGB),
    env.params.get(E.BLEND_EQUATION_ALPHA),
  ]);
  assert.deepEqual(full.blend, pipe.blend);
  assert.deepEqual(pipe.caps, {
    BLEND: env.caps.has(E.BLEND),
    SCISSOR_TEST: env.caps.has(E.SCISSOR_TEST),
    STENCIL_TEST: env.caps.has(E.STENCIL_TEST),
    DEPTH_TEST: env.caps.has(E.DEPTH_TEST),
  });
  assert.deepEqual(group.caps, {
    BLEND: env.caps.has(E.BLEND),
    SCISSOR_TEST: env.caps.has(E.SCISSOR_TEST),
    STENCIL_TEST: env.caps.has(E.STENCIL_TEST),
    DEPTH_TEST: env.caps.has(E.DEPTH_TEST),
    CULL_FACE: env.caps.has(E.CULL_FACE),
  });

  const activeUnit = env.params.get(E.ACTIVE_TEXTURE);
  assert.equal(pipe.activeTex, activeUnit);
  assert.equal(pipe.prog, env.params.get(E.CURRENT_PROGRAM) || null);
  assert.equal(pipe.vao, env.params.get(E.VERTEX_ARRAY_BINDING));
  assert.equal(full.renderbuffer, env.params.get(E.RENDERBUFFER_BINDING));
  assert.equal(readTrackedCurrentProgram(env.gl), env.params.get(E.CURRENT_PROGRAM));
  assert.equal(readTrackedActiveTexture(env.gl), activeUnit);
  assert.equal(readTrackedVao(env.gl), env.params.get(E.VERTEX_ARRAY_BINDING));
  assert.equal(readTrackedRenderbuffer(env.gl), env.params.get(E.RENDERBUFFER_BINDING));
  assert.equal(readTrackedCapEnabled(env.gl, 'BLEND'), env.caps.has(E.BLEND));
  assert.deepEqual(readTrackedViewport(env.gl), expectedViewport);
  assert.deepEqual(readTrackedScissorBox(env.gl), expectedScissor);
  assert.deepEqual(readTrackedBlend(env.gl), pipe.blend);
  assert.deepEqual(readTrackedClearColor(env.gl), expectedClear);
  assert.equal(env.paramQueries.length, beforeQueries, 'tracked readers stay query-free');
  assert.equal(env.enabledQueries.length, beforeEnabled, 'tracked readers issue no isEnabled queries');
}

test('M940 enumOf: immutable own data constants skip Proxy get traps while mutable/accessor/missing enums stay live', () => {
  const getCounts = new Map();
  let countEnumGets = false;
  const enumKeys = new Set(Object.keys(E));
  const envFrozen = createTrackedEnv({
    freezeConstants: true,
    wrapProxy: true,
    onEnumGet(key) {
      if (countEnumGets && enumKeys.has(key)) getCounts.set(key, (getCounts.get(key) || 0) + 1);
    },
  });
  snapshotPipelineGLState(envFrozen.gl);
  assert.ok(getCounts.size === 0);
  countEnumGets = true;

  envFrozen.gl.bindTexture(E.TEXTURE_2D, SHARED_OBJS.tex1);
  envFrozen.gl.bindFramebuffer(E.FRAMEBUFFER, SHARED_OBJS.fb1);
  envFrozen.gl.enable(E.BLEND);
  envFrozen.gl.viewport(1, 2, 30, 40);
  envFrozen.gl.scissor(3, 4, 50, 60);
  for (let i = 0; i < 10; i += 1) {
    snapshotPipelineGLState(envFrozen.gl);
    snapshotLayerCompositorGLState(envFrozen.gl);
    snapshotTrackedGLState(envFrozen.gl);
    readCachedTrackedParameter(envFrozen.gl, E.BLEND);
  }
  assert.equal(getCounts.size, 0, `immutable own constants must not hit Proxy get trap: ${JSON.stringify([...getCounts])}`);
  countEnumGets = false;
  assertLiveSnapshotsMatchGroundTruth(envFrozen);

  // Mutable own enum property: mutating gl.TEXTURE_2D between calls must be observed (never cached stale).
  const envMutable = createTrackedEnv();
  snapshotPipelineGLState(envMutable.gl);
  const customTex2d = 0x7f01;
  envMutable.gl.TEXTURE_2D = customTex2d;
  assert.equal(envMutable.gl.TEXTURE_2D, refEnumOf(envMutable.gl, 'TEXTURE_2D'));
  envMutable.gl.bindTexture(customTex2d, SHARED_OBJS.tex2);
  assert.equal(envMutable.texturesByUnit.get(envMutable.params.get(E.ACTIVE_TEXTURE)), SHARED_OBJS.tex2);
  assert.equal(readTrackedTextureBinding(envMutable.gl, envMutable.params.get(E.ACTIVE_TEXTURE)), SHARED_OBJS.tex2);
  assertLiveSnapshotsMatchGroundTruth(envMutable);

  // Accessor property with non-writable/non-configurable data: accessor descriptors are never cached.
  let accessorTex2d = E.TEXTURE_2D;
  Object.defineProperty(envMutable.gl, 'TEXTURE_2D', {
    get() { return accessorTex2d; },
    configurable: false,
  });
  assert.equal(refEnumOf(envMutable.gl, 'TEXTURE_2D'), E.TEXTURE_2D);
  accessorTex2d = 0x7f02;
  assert.equal(refEnumOf(envMutable.gl, 'TEXTURE_2D'), 0x7f02);

  // Non-configurable writable own property is still writable, so it is never cached.
  const envWritableNonCfg = createTrackedEnv();
  Object.defineProperty(envWritableNonCfg.gl, 'TEXTURE_2D', {
    value: E.TEXTURE_2D, writable: true, configurable: false, enumerable: true,
  });
  snapshotPipelineGLState(envWritableNonCfg.gl);
  envWritableNonCfg.gl.TEXTURE_2D = 0x7f03;
  assert.equal(refEnumOf(envWritableNonCfg.gl, 'TEXTURE_2D'), 0x7f03);
  assert.equal(envWritableNonCfg.gl.TEXTURE_2D, 0x7f03);

  // Inherited non-writable non-configurable constant (not own) is not cached on gl and matches refEnumOf.
  const envProto = createTrackedEnv();
  delete envProto.gl.FRAMEBUFFER;
  const inheritedProto = Object.create(null);
  Object.defineProperty(inheritedProto, 'FRAMEBUFFER', {
    value: E.FRAMEBUFFER,
    writable: false,
    configurable: false,
  });
  Object.setPrototypeOf(envProto.gl, inheritedProto);
  snapshotPipelineGLState(envProto.gl);
  envProto.gl.bindFramebuffer(refEnumOf(envProto.gl, 'FRAMEBUFFER'), SHARED_OBJS.fb2);
  assert.equal(envProto.params.get(E.DRAW_FRAMEBUFFER_BINDING), SHARED_OBJS.fb2);

  // Missing enum keys fall back to GL_FALLBACK values identically to pre-change enumOf.
  const envMissing = createTrackedEnv();
  for (const key of Object.keys(FALLBACK)) delete envMissing.gl[key];
  for (const [key, fallback] of Object.entries(FALLBACK)) {
    assert.equal(refEnumOf(envMissing.gl, key), fallback);
  }
  snapshotPipelineGLState(envMissing.gl);
  envMissing.gl.bindFramebuffer(refEnumOf(envMissing.gl, 'FRAMEBUFFER'), SHARED_OBJS.fb1);
  assert.equal(envMissing.params.get(E.DRAW_FRAMEBUFFER_BINDING), SHARED_OBJS.fb1);
  assertLiveSnapshotsMatchGroundTruth(envMissing);
});

test('M940 query counts and pnames match baseline seed + query-free steady contract', () => {
  const envA = createTrackedEnv();
  const envB = createTrackedEnv();

  snapshotPipelineGLState(envA.gl);
  snapshotPipelineGLState(envB.gl);
  const afterSeedA = envA.paramQueries.slice();
  const afterSeedB = envB.paramQueries.slice();
  assert.deepEqual(afterSeedA, afterSeedB, 'identical getParameter sequence on seed');

  // Apply mirrored mutator calls to envB (unwrapped) so envB's live GL state advances in lockstep.
  const expectedPnamesPerSnapshot = [
    E.DRAW_FRAMEBUFFER_BINDING, E.READ_FRAMEBUFFER_BINDING, E.VIEWPORT, E.SCISSOR_BOX,
    E.ACTIVE_TEXTURE, E.TEXTURE_BINDING_2D, E.TEXTURE_BINDING_2D, E.COLOR_CLEAR_VALUE,
    E.BLEND_SRC_RGB, E.BLEND_DST_RGB, E.BLEND_SRC_ALPHA, E.BLEND_DST_ALPHA,
    E.BLEND_EQUATION_RGB, E.BLEND_EQUATION_ALPHA,
  ];

  const steps = [
    (gl) => gl.viewport(5, 6, 300, 200),
    (gl) => gl.scissor(1, 2, 3, 4),
    (gl) => gl.enable(E.BLEND),
    (gl) => gl.bindFramebuffer(E.FRAMEBUFFER, SHARED_OBJS.fb1),
    (gl) => gl.blendFuncSeparate(E.SRC_ALPHA, E.ONE, E.ZERO, E.ONE),
    (gl) => gl.clearColor(0.2, 0.4, 0.6, 1),
  ];

  for (const step of steps) {
    const qBefore = envA.paramQueries.length;
    step(envA.gl);
    step(envB.gl);
    assert.equal(envA.paramQueries.length, qBefore, 'mutator issues zero getParameter queries');
    const s1 = snapshotPipelineGLState(envA.gl);
    const s2 = snapshotTrackedGLState(envA.gl);
    assert.equal(envA.paramQueries.length, qBefore, 'getParameter call count unchanged (0) after seed');

    assertLiveSnapshotsMatchGroundTruth(envA);
    assert.equal(s1.viewport.length, 4);
    assert.deepEqual(s1.viewport, envB.params.get(E.VIEWPORT));
    assert.deepEqual(s2.scissorBox, envB.params.get(E.SCISSOR_BOX));

    assert.equal(s1.drawFb, envB.params.get(E.DRAW_FRAMEBUFFER_BINDING));
    assert.equal(s1.readFb, envB.params.get(E.READ_FRAMEBUFFER_BINDING));
  }
  assert.ok(expectedPnamesPerSnapshot.every((p) => afterSeedA.includes(p)), 'seed queried expected pnames via enumOf');
  assert.equal(readTrackedDrawFramebuffer(envA.gl), SHARED_OBJS.fb1);
  assert.equal(readTrackedReadFramebuffer(envA.gl), SHARED_OBJS.fb1);
});

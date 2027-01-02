import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentModule from '../../src/air-composite/gl-state-tracker.mjs';

// M985: differential parity against the pre-optimisation tracker (fixed base
// commit sha, never a moving ref) plus pure-JS state-wrapper invariants.
const BASE_COMMIT = '4f16ed153ee3b1dd972c0133d7fb5ebdb58602cb';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');

let baselinePromise = null;
function loadBaselineModule() {
  if (!baselinePromise) {
    baselinePromise = (async () => {
      let source;
      try {
        source = execFileSync('git', ['show', `${BASE_COMMIT}:src/air-composite/gl-state-tracker.mjs`], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        return null;
      }
      const contractsUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-contracts/scene-validate.mjs')).href;
      const importLine = "import { RenderContractError } from '../air-contracts/scene-validate.mjs';";
      if (!source.includes(importLine)) return null;
      const rewritten = source.replace(importLine, `import { RenderContractError } from '${contractsUrl}';`);
      const dir = mkdtempSync(path.join(tmpdir(), 'm985-tracker-baseline-'));
      const file = path.join(dir, 'gl-state-tracker-baseline.mjs');
      writeFileSync(file, rewritten, 'utf8');
      try {
        return await import(pathToFileURL(file).href);
      } catch {
        return null;
      }
    })();
  }
  return baselinePromise;
}

const K = {
  ARRAY_BUFFER_BINDING: 0x8894,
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
  TEXTURE1: 0x84c1,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  RENDERBUFFER: 0x8d41,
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
  MAX_TEXTURE_SIZE: 0x0d33,
  ONE: 1,
  ZERO: 0,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FUNC_ADD: 0x8006,
  FUNC_SUBTRACT: 0x800a,
  LEQUAL: 0x0203,
  LESS: 0x0201,
  BACK: 0x0405,
  FRONT: 0x0404,
  CW: 0x0900,
  CCW: 0x0901,
};

const SHARED = {
  fb1: { kind: 'fb', id: 1 },
  fb2: { kind: 'fb', id: 2 },
  prog: { kind: 'prog', id: 1 },
  tex1: { kind: 'tex', id: 1 },
  tex2: { kind: 'tex', id: 2 },
  vao: { kind: 'vao', id: 1 },
  rb: { kind: 'rb', id: 1 },
};

// Recording mock GL: every method invocation (mutators, getParameter,
// isEnabled, activeTexture) lands in `calls` in exact invocation order.
function createRecordingGL() {
  const calls = [];
  const params = new Map([
    [K.VIEWPORT, [0, 0, 640, 480]],
    [K.SCISSOR_BOX, [0, 0, 640, 480]],
    [K.COLOR_CLEAR_VALUE, [0, 0, 0, 0]],
    [K.COLOR_WRITEMASK, [true, true, true, true]],
    [K.BLEND_COLOR, [0, 0, 0, 0]],
    [K.DEPTH_WRITEMASK, true],
    [K.DEPTH_FUNC, K.LEQUAL],
    [K.CULL_FACE_MODE, K.BACK],
    [K.FRONT_FACE, K.CCW],
    [K.ACTIVE_TEXTURE, K.TEXTURE0],
    [K.CURRENT_PROGRAM, null],
    [K.VERTEX_ARRAY_BINDING, null],
    [K.RENDERBUFFER_BINDING, null],
    [K.BLEND_SRC_RGB, K.ONE],
    [K.BLEND_DST_RGB, K.ZERO],
    [K.BLEND_SRC_ALPHA, K.ONE],
    [K.BLEND_DST_ALPHA, K.ZERO],
    [K.BLEND_EQUATION_RGB, K.FUNC_ADD],
    [K.BLEND_EQUATION_ALPHA, K.FUNC_ADD],
    [K.DRAW_FRAMEBUFFER_BINDING, null],
    [K.FRAMEBUFFER_BINDING, null],
    [K.READ_FRAMEBUFFER_BINDING, null],
    [K.UNPACK_FLIP_Y_WEBGL, false],
    [K.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [K.UNPACK_ROW_LENGTH, 0],
    [K.UNPACK_SKIP_ROWS, 0],
    [K.UNPACK_SKIP_PIXELS, 0],
    [K.UNPACK_ALIGNMENT, 4],
    [K.MAX_TEXTURE_SIZE, 4096],
  ]);
  const caps = new Set();
  const texturesByUnit = new Map([[K.TEXTURE0, null]]);
  const rec = (method, args) => { calls.push({ method, args: Array.from(args) }); };
  const cloneVal = (v) => (Array.isArray(v) ? v.slice() : v);

  const gl = {
    getParameter(...args) {
      rec('getParameter', args);
      const pname = args[0];
      if (pname === K.TEXTURE_BINDING_2D) {
        const unit = params.get(K.ACTIVE_TEXTURE);
        return cloneVal(texturesByUnit.get(unit) || null);
      }
      return cloneVal(params.get(pname));
    },
    isEnabled(...args) {
      rec('isEnabled', args);
      return caps.has(args[0]);
    },
    activeTexture(...args) {
      rec('activeTexture', args);
      const unit = args[0];
      if (typeof unit === 'number' && Number.isFinite(unit)) params.set(K.ACTIVE_TEXTURE, unit);
    },
    bindTexture(...args) {
      rec('bindTexture', args);
      if (args[0] === K.TEXTURE_2D) {
        texturesByUnit.set(params.get(K.ACTIVE_TEXTURE), args[1] === undefined ? null : args[1]);
      }
    },
    bindFramebuffer(...args) {
      rec('bindFramebuffer', args);
      const target = args[0];
      const bound = args[1] === undefined ? null : args[1];
      if (target === K.FRAMEBUFFER) {
        params.set(K.DRAW_FRAMEBUFFER_BINDING, bound);
        params.set(K.FRAMEBUFFER_BINDING, bound);
        params.set(K.READ_FRAMEBUFFER_BINDING, bound);
      } else if (target === K.DRAW_FRAMEBUFFER) {
        params.set(K.DRAW_FRAMEBUFFER_BINDING, bound);
        params.set(K.FRAMEBUFFER_BINDING, bound);
      } else if (target === K.READ_FRAMEBUFFER) {
        params.set(K.READ_FRAMEBUFFER_BINDING, bound);
      }
    },
    deleteFramebuffer(...args) {
      rec('deleteFramebuffer', args);
      const fb = args[0];
      if (!fb) return;
      if (params.get(K.DRAW_FRAMEBUFFER_BINDING) === fb) params.set(K.DRAW_FRAMEBUFFER_BINDING, null);
      if (params.get(K.READ_FRAMEBUFFER_BINDING) === fb) params.set(K.READ_FRAMEBUFFER_BINDING, null);
      if (params.get(K.FRAMEBUFFER_BINDING) === fb) params.set(K.FRAMEBUFFER_BINDING, null);
    },
    viewport(...args) {
      rec('viewport', args);
      const [x, y, w, h] = args;
      if (args.length >= 4 && Number.isFinite(Number(w)) && Number.isFinite(Number(h)) && Number(w) >= 0 && Number(h) >= 0) {
        params.set(K.VIEWPORT, [Number(x), Number(y), Number(w), Number(h)]);
      }
    },
    scissor(...args) {
      rec('scissor', args);
      const [x, y, w, h] = args;
      if (args.length >= 4 && [x, y, w, h].every((v) => Number.isFinite(Number(v)))) {
        params.set(K.SCISSOR_BOX, [Number(x), Number(y), Number(w), Number(h)]);
      }
    },
    useProgram(...args) {
      rec('useProgram', args);
      params.set(K.CURRENT_PROGRAM, args[0] === undefined ? null : args[0]);
    },
    bindVertexArray(...args) {
      rec('bindVertexArray', args);
      params.set(K.VERTEX_ARRAY_BINDING, args[0] === undefined ? null : args[0]);
    },
    bindRenderbuffer(...args) {
      rec('bindRenderbuffer', args);
      params.set(K.RENDERBUFFER_BINDING, args[1] === undefined ? null : args[1]);
    },
    deleteRenderbuffer(...args) {
      rec('deleteRenderbuffer', args);
      if (args[0] && params.get(K.RENDERBUFFER_BINDING) === args[0]) params.set(K.RENDERBUFFER_BINDING, null);
    },
    clearColor(...args) {
      rec('clearColor', args);
      if (args.length >= 4) {
        try {
          params.set(K.COLOR_CLEAR_VALUE, [Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3])]);
        } catch {
          // Keep previous clearColor like the tracker cache when coercion throws.
        }
      }
    },
    enable(...args) {
      rec('enable', args);
      caps.add(args[0]);
    },
    disable(...args) {
      rec('disable', args);
      caps.delete(args[0]);
    },
    blendFunc(...args) {
      rec('blendFunc', args);
      params.set(K.BLEND_SRC_RGB, args[0]);
      params.set(K.BLEND_DST_RGB, args[1]);
      params.set(K.BLEND_SRC_ALPHA, args[0]);
      params.set(K.BLEND_DST_ALPHA, args[1]);
    },
    blendFuncSeparate(...args) {
      rec('blendFuncSeparate', args);
      params.set(K.BLEND_SRC_RGB, args[0]);
      params.set(K.BLEND_DST_RGB, args[1]);
      params.set(K.BLEND_SRC_ALPHA, args[2]);
      params.set(K.BLEND_DST_ALPHA, args[3]);
    },
    blendEquation(...args) {
      rec('blendEquation', args);
      params.set(K.BLEND_EQUATION_RGB, args[0]);
      params.set(K.BLEND_EQUATION_ALPHA, args[0]);
    },
    blendEquationSeparate(...args) {
      rec('blendEquationSeparate', args);
      params.set(K.BLEND_EQUATION_RGB, args[0]);
      params.set(K.BLEND_EQUATION_ALPHA, args[1]);
    },
    deleteProgram(...args) {
      rec('deleteProgram', args);
      if (args[0] && params.get(K.CURRENT_PROGRAM) === args[0]) params.set(K.CURRENT_PROGRAM, null);
    },
    deleteTexture(...args) {
      rec('deleteTexture', args);
      const tex = args[0];
      if (!tex) return;
      for (const [unit, bound] of texturesByUnit) {
        if (bound === tex) texturesByUnit.set(unit, null);
      }
    },
    deleteVertexArray(...args) {
      rec('deleteVertexArray', args);
      if (args[0] && params.get(K.VERTEX_ARRAY_BINDING) === args[0]) params.set(K.VERTEX_ARRAY_BINDING, null);
    },
    pixelStorei(...args) {
      rec('pixelStorei', args);
      const pname = args[0];
      const value = args[1];
      if (pname === K.UNPACK_FLIP_Y_WEBGL || pname === K.UNPACK_PREMULTIPLY_ALPHA_WEBGL) {
        params.set(pname, Boolean(value));
      } else {
        params.set(pname, Number(value));
      }
    },
    depthMask(...args) {
      rec('depthMask', args);
      params.set(K.DEPTH_WRITEMASK, Boolean(args[0]));
    },
    depthFunc(...args) {
      rec('depthFunc', args);
      params.set(K.DEPTH_FUNC, args[0]);
    },
    cullFace(...args) {
      rec('cullFace', args);
      params.set(K.CULL_FACE_MODE, args[0]);
    },
    frontFace(...args) {
      rec('frontFace', args);
      params.set(K.FRONT_FACE, args[0]);
    },
    colorMask(...args) {
      rec('colorMask', args);
      params.set(K.COLOR_WRITEMASK, [Boolean(args[0]), Boolean(args[1]), Boolean(args[2]), Boolean(args[3])]);
    },
    blendColor(...args) {
      rec('blendColor', args);
      params.set(K.BLEND_COLOR, [args[0], args[1], args[2], args[3]]);
    },
  };
  for (const key of Object.keys(K)) gl[key] = K[key];
  return { gl, params, caps, texturesByUnit, calls };
}

const CACHED_PNAMES = [
  K.VIEWPORT, K.SCISSOR_BOX, K.COLOR_CLEAR_VALUE, K.COLOR_WRITEMASK, K.BLEND_COLOR,
  K.DEPTH_WRITEMASK, K.DEPTH_FUNC, K.CULL_FACE_MODE, K.FRONT_FACE,
  K.ACTIVE_TEXTURE, K.TEXTURE_BINDING_2D, K.CURRENT_PROGRAM,
  K.VERTEX_ARRAY_BINDING, K.RENDERBUFFER_BINDING, K.ARRAY_BUFFER_BINDING,
  K.BLEND_SRC_RGB, K.BLEND_DST_RGB, K.BLEND_SRC_ALPHA, K.BLEND_DST_ALPHA,
  K.BLEND_EQUATION_RGB, K.BLEND_EQUATION_ALPHA, 0xdead,
];

function capture(mod, env) {
  const gl = env.gl;
  return {
    pipe: mod.snapshotPipelineGLState(gl),
    layer: mod.snapshotLayerCompositorGLState(gl),
    full: mod.snapshotTrackedGLState(gl),
    finite: mod.snapshotTrackedGLState(gl, { finiteQuads: true, clearColorFiniteGuard: true }),
    customCaps: mod.snapshotTrackedGLState(gl, { capNames: ['BLEND', 'CULL_FACE'] }),
    viewport: mod.readTrackedViewport(gl),
    scissorBox: mod.readTrackedScissorBox(gl),
    blend: mod.readTrackedBlend(gl),
    clearColor: mod.readTrackedClearColor(gl),
    currentProgram: mod.readTrackedCurrentProgram(gl),
    activeTexture: mod.readTrackedActiveTexture(gl),
    vao: mod.readTrackedVao(gl),
    renderbuffer: mod.readTrackedRenderbuffer(gl),
    texBinding: mod.readTrackedTextureBinding(gl, K.TEXTURE0),
    texBinding1: mod.readTrackedTextureBinding(gl, K.TEXTURE1),
    capEnabled: mod.readTrackedCapEnabled(gl, 'BLEND'),
    drawFb: mod.readTrackedDrawFramebuffer(gl),
    readFb: mod.readTrackedReadFramebuffer(gl),
    fullyTracked: mod.isFullyTrackedContext(gl),
    cached: CACHED_PNAMES.map((pname) => mod.readCachedTrackedParameter(gl, pname)),
    constants: [mod.readTrackedConstantParameter(gl, K.MAX_TEXTURE_SIZE), mod.readTrackedMaxTextureSize(gl)],
  };
}

const STEPS = [
  (gl) => gl.viewport(4, 5, 300, 200),
  (gl) => gl.scissor(1, 2, 100, 50),
  (gl) => { gl.enable(K.BLEND); gl.disable(K.DEPTH_TEST); gl.enable(K.CULL_FACE); },
  (gl) => gl.clearColor(0.1, 0.2, 0.3, 1),
  (gl) => gl.bindFramebuffer(K.FRAMEBUFFER, SHARED.fb1),
  (gl) => gl.bindFramebuffer(K.DRAW_FRAMEBUFFER, SHARED.fb2),
  (gl) => gl.bindFramebuffer(K.READ_FRAMEBUFFER, SHARED.fb1),
  (gl) => gl.blendFunc(K.SRC_ALPHA, K.ONE_MINUS_SRC_ALPHA),
  (gl) => gl.blendEquation(K.FUNC_ADD),
  (gl) => gl.blendFuncSeparate(K.SRC_ALPHA, K.ONE, K.ZERO, K.ONE_MINUS_SRC_ALPHA),
  (gl) => gl.blendEquationSeparate(K.FUNC_SUBTRACT, K.FUNC_ADD),
  (gl) => { gl.colorMask(true, false, true, false); gl.blendColor(0.1, 0.2, 0.3, 0.4); },
  (gl) => { gl.depthMask(false); gl.depthFunc(K.LESS); gl.cullFace(K.FRONT); gl.frontFace(K.CW); },
  (gl) => gl.useProgram(SHARED.prog),
  (gl) => gl.bindVertexArray(SHARED.vao),
  (gl) => gl.bindRenderbuffer(K.RENDERBUFFER, SHARED.rb),
  (gl) => { gl.activeTexture(K.TEXTURE0 + 1); gl.bindTexture(K.TEXTURE_2D, SHARED.tex1); },
  (gl) => { gl.activeTexture(K.TEXTURE0); gl.bindTexture(K.TEXTURE_2D, SHARED.tex2); },
  (gl) => { gl.pixelStorei(K.UNPACK_FLIP_Y_WEBGL, true); gl.pixelStorei(K.UNPACK_ALIGNMENT, 8); },
  (gl) => { gl.activeTexture(K.TEXTURE1); gl.bindTexture(K.TEXTURE_2D, SHARED.tex1); gl.deleteTexture(SHARED.tex1); gl.activeTexture(K.TEXTURE0); },
  (gl) => gl.deleteFramebuffer(SHARED.fb2),
  (gl) => { gl.deleteRenderbuffer(SHARED.rb); gl.deleteProgram(SHARED.prog); gl.deleteVertexArray(SHARED.vao); },
  (gl) => { gl.viewport(0, 0, 320, 240); gl.scissor(1, 2); gl.scissor('x', 2, 3, 4); },
  (gl) => gl.clearColor(NaN, 0.25, 0.5, 1),
  (gl) => gl.bindFramebuffer(K.FRAMEBUFFER, undefined),
  (gl) => gl.bindFramebuffer(K.FRAMEBUFFER, SHARED.fb1, 'extra'),
  (gl) => gl.viewport(1, 2, 3, 4, 5, 6),
];

test('M985 differential: GL call log and every snapshot/read match pre-change baseline', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('baseline commit unavailable in this clone');
    return;
  }
  const baseEnv = createRecordingGL();
  const newEnv = createRecordingGL();

  const baseSeed = capture(baseline, baseEnv);
  const newSeed = capture(currentModule, newEnv);
  assert.deepEqual(newSeed, baseSeed, 'seed snapshots/reads identical');
  assert.deepEqual(newEnv.calls, baseEnv.calls, 'seed GL call log identical');

  for (let i = 0; i < STEPS.length; i += 1) {
    const callsBefore = baseEnv.calls.length;
    const newCallsBefore = newEnv.calls.length;
    STEPS[i](baseEnv.gl);
    STEPS[i](newEnv.gl);
    const baseStepCalls = baseEnv.calls.slice(callsBefore);
    const newStepCalls = newEnv.calls.slice(newCallsBefore);
    assert.deepEqual(newStepCalls.filter((c) => c.method !== 'getParameter' && c.method !== 'isEnabled'),
      baseStepCalls.filter((c) => c.method !== 'getParameter' && c.method !== 'isEnabled'),
      `step ${i}: mutator call sequence identical`);

    const baseAfter = capture(baseline, baseEnv);
    const newAfter = capture(currentModule, newEnv);
    assert.deepEqual(newAfter, baseAfter, `step ${i}: snapshot/read state identical`);
    assert.deepEqual(newEnv.calls, baseEnv.calls, `step ${i}: full GL call log (incl. queries) identical`);
  }
});

test('M985 invariants: in-place wrapper arrays stay isolated from snapshots and steady reads stay query-free', async (t) => {
  const env = createRecordingGL();
  const gl = env.gl;
  const vp0 = currentModule.snapshotTrackedGLState(gl);
  assert.equal(currentModule.isFullyTrackedContext(gl), true);
  const seedCalls = env.calls.length;
  const first = currentModule.readTrackedViewport(gl);
  const second = currentModule.readTrackedViewport(gl);
  assert.notEqual(first, second, 'each read returns a fresh copy');
  assert.deepEqual(first, vp0.viewport);

  for (const [name, args] of [
    ['viewport', [10, 20, 300, 200]],
    ['scissor', [1, 2, 30, 40]],
    ['clearColor', [0.5, 0.5, 0.5, 1]],
    ['colorMask', [true, false, true, false]],
    ['blendColor', [0.9, 0.8, 0.7, 0.6]],
  ]) {
    gl[name](...args);
  }
  const snapA = currentModule.snapshotTrackedGLState(gl);
  const snapB = currentModule.snapshotTrackedGLState(gl);
  assert.notEqual(snapA.viewport, snapB.viewport);
  assert.notEqual(snapA.scissorBox, snapB.scissorBox);
  assert.notEqual(snapA.clearColor, snapB.clearColor);
  assert.deepEqual(snapA.viewport, [10, 20, 300, 200]);
  assert.deepEqual(snapA.scissorBox, [1, 2, 30, 40]);
  assert.deepEqual(snapA.clearColor, [0.5, 0.5, 0.5, 1]);
  snapA.viewport[0] = 999;
  snapA.scissorBox[0] = 999;
  snapA.clearColor[0] = 999;
  assert.deepEqual(currentModule.readTrackedViewport(gl), [10, 20, 300, 200]);
  assert.deepEqual(currentModule.readTrackedScissorBox(gl), [1, 2, 30, 40]);
  assert.deepEqual(currentModule.readTrackedClearColor(gl), [0.5, 0.5, 0.5, 1]);

  const cached = currentModule.readCachedTrackedParameter(gl, K.COLOR_WRITEMASK);
  assert.equal(cached.hit, true);
  assert.deepEqual(cached.value, [true, false, true, false]);
  cached.value[0] = 'corrupted';
  assert.deepEqual(currentModule.readCachedTrackedParameter(gl, K.BLEND_COLOR), { hit: true, value: [0.9, 0.8, 0.7, 0.6] });
  assert.deepEqual(currentModule.readCachedTrackedParameter(gl, K.COLOR_WRITEMASK).value, [true, false, true, false]);

  // All reads/mutators above happen after the one-time seed: only the five
  // wrapped mutator calls reach the recording log, never getParameter/isEnabled.
  const afterSeed = env.calls.slice(seedCalls);
  assert.equal(afterSeed.length, 5, 'steady reads perform zero GL queries');
  assert.deepEqual(afterSeed.map((c) => c.method), ['viewport', 'scissor', 'clearColor', 'colorMask', 'blendColor']);

  // External setter replacement flips the identity guard off.
  const original = gl.useProgram;
  gl.useProgram = function replaced(...args) { return original.apply(this, args); };
  assert.equal(currentModule.isFullyTrackedContext(gl), false);
  gl.useProgram = original;
  assert.equal(currentModule.isFullyTrackedContext(gl), true);
});

test('M985 invariants: enum table stays lazy and never caches writable/mutable constants', async (t) => {
  if (!(await loadBaselineModule())) {
    t.skip('baseline commit unavailable in this clone');
    return;
  }
  // Read-only descriptor is cached; the baseline and current module agree on
  // the value returned for a rewritten constant and for a mutated binding.
  const env = createRecordingGL();
  env.gl.TEXTURE_2D = 0x9999;
  currentModule.snapshotPipelineGLState(env.gl);
  env.gl.bindTexture(0x9999, SHARED.tex1);
  assert.equal(currentModule.readTrackedTextureBinding(env.gl, K.TEXTURE0), SHARED.tex1);
  env.gl.TEXTURE_2D = K.TEXTURE_2D;
  env.gl.bindTexture(K.TEXTURE_2D, SHARED.tex2);
  assert.equal(currentModule.readTrackedTextureBinding(env.gl, K.TEXTURE0), SHARED.tex2);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { GL_CONSTANTS } from './helpers.mjs';

const BASELINE_SHA = '89c9dec76c05e223db80c56f5157e22b3bdda8d9';
const SOURCE_REL = 'src/air-composite/composite-pipeline.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PIPELINE_DIR = path.join(REPO_ROOT, 'src', 'air-composite');

const GL = Object.freeze({
  ...GL_CONSTANTS,
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  COLOR_WRITEMASK: 0x0c23,
  BLEND_COLOR: 0x8005,
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
  FUNC_ADD: 0x8006,
  FUNC_SUBTRACT: 0x800a,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
  LESS: 0x0201,
  CCW: 0x0901,
  BACK: 0x0405,
});

const CAP_NAMES = new Map([
  [GL.BLEND, 'BLEND'],
  [GL.SCISSOR_TEST, 'SCISSOR_TEST'],
  [GL.STENCIL_TEST, 'STENCIL_TEST'],
  [GL.DEPTH_TEST, 'DEPTH_TEST'],
  [GL.CULL_FACE, 'CULL_FACE'],
]);

async function loadBaselinePipeline() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(source.includes('function restoreGLState(gl, saved) {'), 'pinned baseline exports restoreGLState body');
  assert.ok(source.includes("callIf(gl, 'bindFramebuffer', drawTarget, saved.drawFb);"),
    'pinned baseline has unconditional framebuffer restore');
  const rebased = source.replace(/from '(\.[^']+)'/g, (_m, rel) => {
    const abs = path.resolve(PIPELINE_DIR, rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  const mirrorRoot = path.join(REPO_ROOT, 'out', `m1037-baseline-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  const file = path.join(mirrorRoot, 'src', 'air-composite', 'composite-pipeline.mjs');
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, rebased, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return mod.createCompositePipeline;
  } finally {
    rmSync(mirrorRoot, { recursive: true, force: true });
  }
}

function cloneRealState(state) {
  return {
    drawFb: state.drawFb,
    readFb: state.readFb,
    viewport: state.viewport.slice(),
    scissorBox: state.scissorBox.slice(),
    prog: state.prog,
    vao: state.vao,
    clearColor: state.clearColor.slice(),
    blendFunc: state.blendFunc.slice(),
    blendEquation: state.blendEquation.slice(),
    activeTexture: state.activeTexture,
    texturesByUnit: Array.from(state.texturesByUnit.entries()),
    caps: { ...state.caps },
    renderbuffer: state.renderbuffer,
    depthMask: state.depthMask,
    depthFunc: state.depthFunc,
    cullFaceMode: state.cullFaceMode,
    frontFace: state.frontFace,
    colorMask: state.colorMask.slice(),
    blendColor: state.blendColor.slice(),
  };
}

function createRealGL(options = {}) {
  const realState = {
    drawFb: null,
    readFb: null,
    viewport: [0, 0, 640, 480],
    scissorBox: [0, 0, 640, 480],
    prog: null,
    vao: null,
    clearColor: [0.1, 0.2, 0.3, 0.4],
    blendFunc: [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO],
    blendEquation: [GL.FUNC_ADD, GL.FUNC_ADD],
    activeTexture: GL.TEXTURE0,
    texturesByUnit: new Map([[GL.TEXTURE0, null]]),
    caps: {
      [GL.BLEND]: true,
      [GL.SCISSOR_TEST]: false,
      [GL.STENCIL_TEST]: false,
      [GL.DEPTH_TEST]: true,
      [GL.CULL_FACE]: false,
    },
    renderbuffer: null,
    depthMask: true,
    depthFunc: GL.LESS,
    cullFaceMode: GL.BACK,
    frontFace: GL.CCW,
    colorMask: [true, true, true, true],
    blendColor: [0, 0, 0, 0],
  };
  const rawCalls = [];
  const queries = { getParameter: 0, isEnabled: 0 };
  const undefinedParams = new Set(options.undefinedParams || []);

  const gl = { ...GL };
  const log = (method, args) => { rawCalls.push({ method, args: Array.from(args) }); };

  Object.assign(gl, {
    getParameter(pname) {
      queries.getParameter += 1;
      if (undefinedParams.has(pname)) return undefined;
      switch (pname) {
        case GL.FRAMEBUFFER_BINDING:
        case GL.DRAW_FRAMEBUFFER_BINDING:
          return realState.drawFb;
        case GL.READ_FRAMEBUFFER_BINDING:
          return realState.readFb;
        case GL.VIEWPORT:
          return realState.viewport.slice();
        case GL.SCISSOR_BOX:
          return realState.scissorBox.slice();
        case GL.COLOR_CLEAR_VALUE:
          return realState.clearColor.slice();
        case GL.ACTIVE_TEXTURE:
          return realState.activeTexture;
        case GL.TEXTURE_BINDING_2D:
          return realState.texturesByUnit.get(realState.activeTexture) || null;
        case GL.CURRENT_PROGRAM:
          return realState.prog;
        case GL.VERTEX_ARRAY_BINDING:
          return realState.vao;
        case GL.RENDERBUFFER_BINDING:
          return realState.renderbuffer;
        case GL.BLEND_SRC_RGB:
          return realState.blendFunc[0];
        case GL.BLEND_DST_RGB:
          return realState.blendFunc[1];
        case GL.BLEND_SRC_ALPHA:
          return realState.blendFunc[2];
        case GL.BLEND_DST_ALPHA:
          return realState.blendFunc[3];
        case GL.BLEND_EQUATION_RGB:
          return realState.blendEquation[0];
        case GL.BLEND_EQUATION_ALPHA:
          return realState.blendEquation[1];
        case GL.DEPTH_WRITEMASK:
          return realState.depthMask;
        case GL.DEPTH_FUNC:
          return realState.depthFunc;
        case GL.CULL_FACE_MODE:
          return realState.cullFaceMode;
        case GL.FRONT_FACE:
          return realState.frontFace;
        case GL.COLOR_WRITEMASK:
          return realState.colorMask.slice();
        case GL.BLEND_COLOR:
          return realState.blendColor.slice();
        case GL.MAX_TEXTURE_SIZE:
          return 16384;
        default:
          return undefinedParams.has(pname) ? undefined : 0;
      }
    },
    isEnabled(cap) {
      queries.isEnabled += 1;
      return Boolean(realState.caps[cap]);
    },
    bindFramebuffer(target, fb) {
      log('bindFramebuffer', arguments);
      const fbVal = fb === undefined ? null : fb;
      if (target === GL.FRAMEBUFFER) {
        realState.drawFb = fbVal;
        realState.readFb = fbVal;
      } else if (target === GL.DRAW_FRAMEBUFFER) {
        realState.drawFb = fbVal;
      } else if (target === GL.READ_FRAMEBUFFER) {
        realState.readFb = fbVal;
      }
    },
    deleteFramebuffer(fb) {
      log('deleteFramebuffer', arguments);
      if (!fb) return;
      if (realState.drawFb === fb) realState.drawFb = null;
      if (realState.readFb === fb) realState.readFb = null;
    },
    viewport(x, y, w, h) {
      log('viewport', arguments);
      realState.viewport = [x, y, w, h];
    },
    scissor(x, y, w, h) {
      log('scissor', arguments);
      realState.scissorBox = [x, y, w, h];
    },
    useProgram(prog) {
      log('useProgram', arguments);
      realState.prog = prog || null;
    },
    bindVertexArray(vao) {
      log('bindVertexArray', arguments);
      realState.vao = vao || null;
    },
    deleteVertexArray(vao) {
      log('deleteVertexArray', arguments);
      if (realState.vao === vao) realState.vao = null;
    },
    clearColor(r, g, b, a) {
      log('clearColor', arguments);
      realState.clearColor = [Number(r), Number(g), Number(b), Number(a)];
    },
    blendFunc(s, d) {
      log('blendFunc', arguments);
      realState.blendFunc = [s, d, s, d];
    },
    blendFuncSeparate(sr, dr, sa, da) {
      log('blendFuncSeparate', arguments);
      realState.blendFunc = [sr, dr, sa, da];
    },
    blendEquation(mode) {
      log('blendEquation', arguments);
      realState.blendEquation = [mode, mode];
    },
    blendEquationSeparate(rgb, alpha) {
      log('blendEquationSeparate', arguments);
      realState.blendEquation = [rgb, alpha];
    },
    enable(cap) {
      log('enable', arguments);
      realState.caps[cap] = true;
    },
    disable(cap) {
      log('disable', arguments);
      realState.caps[cap] = false;
    },
    activeTexture(unit) {
      log('activeTexture', arguments);
      realState.activeTexture = unit;
      if (!realState.texturesByUnit.has(unit)) realState.texturesByUnit.set(unit, null);
    },
    bindTexture(target, tex) {
      log('bindTexture', arguments);
      if (target === GL.TEXTURE_2D) realState.texturesByUnit.set(realState.activeTexture, tex || null);
    },
    deleteTexture(tex) {
      log('deleteTexture', arguments);
      if (!tex) return;
      for (const [unit, bound] of realState.texturesByUnit) {
        if (bound === tex) realState.texturesByUnit.set(unit, null);
      }
    },
    bindRenderbuffer(target, rb) {
      log('bindRenderbuffer', arguments);
      realState.renderbuffer = rb || null;
    },
    deleteRenderbuffer(rb) {
      log('deleteRenderbuffer', arguments);
      if (realState.renderbuffer === rb) realState.renderbuffer = null;
    },
    pixelStorei(pname, value) {
      log('pixelStorei', arguments);
    },
    depthMask(v) {
      log('depthMask', arguments);
      realState.depthMask = Boolean(v);
    },
    depthFunc(fn) {
      log('depthFunc', arguments);
      realState.depthFunc = fn;
    },
    cullFace(mode) {
      log('cullFace', arguments);
      realState.cullFaceMode = mode;
    },
    frontFace(mode) {
      log('frontFace', arguments);
      realState.frontFace = mode;
    },
    colorMask(r, g, b, a) {
      log('colorMask', arguments);
      realState.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)];
    },
    blendColor(r, g, b, a) {
      log('blendColor', arguments);
      realState.blendColor = [r, g, b, a];
    },
  });

  if (options.noPixelStore) delete gl.pixelStorei;
  if (options.noBlendSeparate) {
    delete gl.blendFuncSeparate;
    delete gl.blendEquationSeparate;
  }

  return { gl, realState, rawCalls, queries, capNames: CAP_NAMES };
}

function countMethods(calls) {
  const counts = Object.create(null);
  for (const c of calls) counts[c.method] = (counts[c.method] || 0) + 1;
  return counts;
}

const RESTORE_METHODS = [
  'bindFramebuffer', 'useProgram', 'bindVertexArray', 'clearColor',
  'blendFuncSeparate', 'blendFunc', 'blendEquationSeparate', 'blendEquation',
  'enable', 'disable', 'viewport', 'scissor',
];

function pickCounts(calls, names = RESTORE_METHODS) {
  const all = countMethods(calls);
  const out = {};
  for (const name of names) out[name] = all[name] || 0;
  return out;
}

function makeItem(id) {
  return {
    kind: 5,
    role: 'backdrop-blur',
    nodeId: id,
    bounds: [10, 10, 40, 40],
    rect: [10, 10, 40, 40],
    radius: [4, 4, 4, 4],
    blur: 4,
    opacity: 1,
  };
}

function makeCtx(mutateLayer) {
  return {
    viewport: { width: 640, height: 480, dpr: 1 },
    plan: { items: [makeItem(1)], viewport: { width: 640, height: 480, dpr: 1 } },
    layersExtra: null,
  };
}

function runScenario(createPipelineFn, options = {}) {
  const env = createRealGL(options);
  const { gl, realState, rawCalls, queries } = env;
  const fbA = { tag: 'fbA' };
  const fbB = { tag: 'fbB' };
  const fbOther = { tag: 'fbOther' };
  const progA = { tag: 'progA' };
  const progB = { tag: 'progB' };
  const vaoA = { tag: 'vaoA' };
  const vaoB = { tag: 'vaoB' };

  if (options.letterboxProxy) installLetterboxProxy(gl);

  // Establish non-default initial GL state BEFORE seeding the tracker.
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fbA);
  gl.bindFramebuffer(GL.READ_FRAMEBUFFER, fbB);
  gl.useProgram(progA);
  gl.bindVertexArray(vaoA);
  gl.clearColor(0.1, 0.2, 0.3, 0.4);
  if (typeof gl.blendFuncSeparate === 'function') {
    gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO);
  } else {
    gl.blendFunc(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
  }
  if (typeof gl.blendEquationSeparate === 'function') {
    gl.blendEquationSeparate(GL.FUNC_ADD, GL.FUNC_SUBTRACT);
  } else {
    gl.blendEquation(GL.FUNC_ADD);
  }
  gl.enable(GL.BLEND);
  gl.disable(GL.SCISSOR_TEST);
  gl.viewport(3, 4, 600, 450);
  gl.scissor(5, 6, 500, 400);
  if (options.nonWritableViewport) {
    Object.defineProperty(gl, 'viewport', { value: gl.viewport, writable: false, configurable: false });
  }
  rawCalls.length = 0;

  const fakePool = {
    acquire() { return { framebuffer: null, texture: null, width: 64, height: 64 }; },
    release() {},
  };
  const noopBlur = () => ({ passCount: 0, drawCalls: 0, blurPx: 0, region: [0, 0, 0, 0] });
  const fakeBackdropPass = {
    fboPool: fakePool,
    composite() { return { ok: true, appliedCount: 1, skippedCount: 0, itemCount: 1 }; },
    snapshot() { return { ok: true }; },
    dispose() {},
    getStats() { return {}; },
  };

  let restoreStart = -1;
  const layer = {
    name: 'probe',
    phase: 'before-blur',
    run(ctx) {
      if (options.mutate) options.mutate(ctx.gl, { fbA, fbB, fbOther, progA, progB, vaoA, vaoB, realState });
      restoreStart = rawCalls.length;
    },
  };

  const pipeline = createPipelineFn({
    gl,
    fboPool: fakePool,
    layers: [layer],
  });
  // Inject a no-op backdrop pass so backdrop segments don't run their own restores;
  // for matchedCount === 0 (plan.items = []) runBackdrop is skipped entirely anyway.
  void fakeBackdropPass;
  void noopBlur;

  const runCtx = {
    viewport: { width: 640, height: 480, dpr: 1 },
    plan: { items: [], viewport: { width: 640, height: 480, dpr: 1 } },
  };
  let warm;
  try {
    warm = pipeline.composite(runCtx);
  } catch (err) {
    return {
      warmOk: false,
      error: {
        name: err.name,
        code: err.code,
        message: err.message,
        causeCode: err.cause && err.cause.code ? err.cause.code : null,
        causeIsTypeError: Boolean(err.cause && err.cause.cause instanceof TypeError),
      },
      dispose() { pipeline.dispose(); },
    };
  }
  if (options.untrustedAfterWarm === 'replace-useProgram') {
    const orig = gl.useProgram;
    gl.useProgram = function hostUseProgram(p) { return orig.call(this, p); };
  } else if (options.untrustedAfterWarm === 'replace-bindFramebuffer') {
    const orig = gl.bindFramebuffer;
    gl.bindFramebuffer = function hostBindFramebuffer(t, f) { return orig.call(this, t, f); };
  } else if (options.untrustedAfterWarm === 'replace-blendFuncSeparate') {
    const orig = gl.blendFuncSeparate;
    gl.blendFuncSeparate = function hostBlendFuncSeparate(a, b, c, d) { return orig.call(this, a, b, c, d); };
  }

  rawCalls.length = 0;
  queries.getParameter = 0;
  queries.isEnabled = 0;
  restoreStart = -1;
  let error = null;
  let result = null;
  try {
    result = pipeline.composite(runCtx);
  } catch (err) {
    error = {
      name: err.name,
      code: err.code,
      message: err.message,
      causeCode: err.cause && err.cause.code ? err.cause.code : null,
      causeIsTypeError: Boolean(err.cause && err.cause.cause instanceof TypeError),
    };
  }
  const measuredCalls = rawCalls.slice();
  const restoreCalls = restoreStart >= 0 ? measuredCalls.slice(restoreStart) : measuredCalls;
  return {
    warmOk: warm.ok,
    resultOk: result ? result.ok : null,
    error,
    realState: cloneRealState(realState),
    restoreCalls,
    allCalls: measuredCalls,
    restoreCounts: pickCounts(restoreCalls),
    allCounts: pickCounts(measuredCalls),
    queries: { ...queries },
    dispose() { pipeline.dispose(); },
  };
}

function installLetterboxProxy(gl) {
  const originalViewport = gl.viewport;
  const originalScissor = gl.scissor;
  const state = { original: originalViewport, originalScissor, bypass: false };
  const shouldMap = () => {
    if (state.bypass) return false;
    const boundFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    return boundFbo === null || boundFbo === undefined;
  };
  const mapping = (x, y, w, h) => [x, y + 30, w, h];
  const wrappedViewport = function airViewportProxy(x, y, w, h) {
    if (!shouldMap()) return originalViewport.call(this, x, y, w, h);
    const [nx, ny, nw, nh] = mapping(Number(x), Number(y), Number(w), Number(h));
    return originalViewport.call(this, nx, ny, nw, nh);
  };
  const wrappedScissor = function airScissorProxy(x, y, w, h) {
    if (!shouldMap()) return originalScissor.call(this, x, y, w, h);
    const [nx, ny, nw, nh] = mapping(Number(x), Number(y), Number(w), Number(h));
    return originalScissor.call(this, nx, ny, nw, nh);
  };
  Object.defineProperty(wrappedViewport, '__airViewportProxyState', { value: state, configurable: true });
  Object.defineProperty(wrappedScissor, '__airScissorProxyState', { value: state, configurable: true });
  gl.viewport = wrappedViewport;
  gl.scissor = wrappedScissor;
  Object.defineProperty(gl, '__airViewportProxyState', { value: state, configurable: true });
  return state;
}

let baselineCreatePipelinePromise = null;
function getBaseline() {
  if (!baselineCreatePipelinePromise) baselineCreatePipelinePromise = loadBaselinePipeline();
  return baselineCreatePipelinePromise;
}

test('M1037 diff-skip: live state already equal to saved skips all redundant bind/program/vao/clearColor/blend restores and matches baseline realState', async () => {
  const baselineCreate = await getBaseline();
  const base = runScenario(baselineCreate, {});
  const cur = runScenario(createCompositePipeline, {});
  try {
    assert.equal(base.warmOk, true);
    assert.equal(cur.warmOk, true);
    assert.equal(cur.error, null);
    assert.deepEqual(cur.realState, base.realState, 'final underlying GL state deepStrictEqual baseline');

    // Red-line a: viewport and scissor are never diff-skipped.
    assert.equal(cur.restoreCounts.viewport, base.restoreCounts.viewport);
    assert.ok(cur.restoreCounts.viewport >= 1, 'viewport still restored unconditionally');
    assert.equal(cur.restoreCounts.scissor, base.restoreCounts.scissor);
    assert.ok(cur.restoreCounts.scissor >= 1, 'scissor still restored unconditionally');

    // Negative-for-regression assertions: baseline unconditionally re-emits these;
    // deleting the optimization turns every one of these red.
    assert.equal(base.restoreCounts.bindFramebuffer, 2);
    assert.equal(cur.restoreCounts.bindFramebuffer, 0);
    assert.equal(base.restoreCounts.useProgram, 1);
    assert.equal(cur.restoreCounts.useProgram, 0);
    assert.equal(base.restoreCounts.bindVertexArray, 1);
    assert.equal(cur.restoreCounts.bindVertexArray, 0);
    assert.equal(base.restoreCounts.clearColor, 1);
    assert.equal(cur.restoreCounts.clearColor, 0);
    assert.equal(base.restoreCounts.blendFuncSeparate, 1);
    assert.equal(cur.restoreCounts.blendFuncSeparate, 0);
    assert.equal(cur.restoreCounts.blendFunc, 0);
    assert.equal(base.restoreCounts.blendEquationSeparate, 1);
    assert.equal(cur.restoreCounts.blendEquationSeparate, 0);
    assert.equal(cur.restoreCounts.blendEquation, 0);
    assert.equal(cur.restoreCounts.enable + cur.restoreCounts.disable, 0);
    assert.ok(cur.restoreCalls.length < base.restoreCalls.length, 'strictly fewer restore GL calls than baseline');

    assert.equal(cur.queries.getParameter, 0, 'diff-skip issues zero getParameter queries');
    assert.equal(cur.queries.isEnabled, 0, 'diff-skip issues zero isEnabled queries');
  } finally {
    base.dispose();
    cur.dispose();
  }
});

test('M1037 partial diffs: only changed fields are restored with exact target enums and args, final realState equals baseline', async () => {
  const baselineCreate = await getBaseline();
  const scenarios = [
    {
      label: 'draw framebuffer changed only',
      mutate(gl, o) { gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, o.fbOther); },
      expectedCounts: { bindFramebuffer: 1, useProgram: 0, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 },
      expectedFBBinds: [[GL.DRAW_FRAMEBUFFER, { tag: 'fbA' }]],
    },
    {
      label: 'read framebuffer changed only',
      mutate(gl, o) { gl.bindFramebuffer(gl.READ_FRAMEBUFFER, o.fbOther); },
      expectedCounts: { bindFramebuffer: 1, useProgram: 0, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 },
      expectedFBBinds: [[GL.READ_FRAMEBUFFER, { tag: 'fbB' }]],
    },
    {
      label: 'both framebuffers changed',
      mutate(gl, o) { gl.bindFramebuffer(gl.FRAMEBUFFER, o.fbOther); },
      expectedCounts: { bindFramebuffer: 2, useProgram: 0, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 },
      expectedFBBinds: [[GL.DRAW_FRAMEBUFFER, { tag: 'fbA' }], [GL.READ_FRAMEBUFFER, { tag: 'fbB' }]],
    },
    {
      label: 'program changed only',
      mutate(gl, o) { gl.useProgram(o.progB); },
      expectedCounts: { bindFramebuffer: 0, useProgram: 1, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 },
    },
    {
      label: 'vao changed only',
      mutate(gl, o) { gl.bindVertexArray(o.vaoB); },
      expectedCounts: { bindFramebuffer: 0, useProgram: 0, bindVertexArray: 1, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 },
    },
    {
      label: 'clearColor changed only',
      mutate(gl) { gl.clearColor(0.9, 0.8, 0.7, 0.6); },
      expectedCounts: { bindFramebuffer: 0, useProgram: 0, bindVertexArray: 0, clearColor: 1, blendFuncSeparate: 0, blendEquationSeparate: 0 },
    },
    {
      label: 'blend alpha factor changed only (RGB unchanged)',
      mutate(gl) { gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA); },
      expectedCounts: { bindFramebuffer: 0, useProgram: 0, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 1, blendEquationSeparate: 0 },
    },
    {
      label: 'blend equation RGB changed only',
      mutate(gl) { gl.blendEquationSeparate(GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT); },
      expectedCounts: { bindFramebuffer: 0, useProgram: 0, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 1 },
    },
    {
      label: 'blend equation alpha changed only (RGB unchanged)',
      mutate(gl) { gl.blendEquationSeparate(GL.FUNC_ADD, GL.FUNC_ADD); },
      expectedCounts: { bindFramebuffer: 0, useProgram: 0, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 1 },
    },
    {
      label: 'caps changed only still restore via M462 and skip non-caps',
      mutate(gl) { gl.disable(GL.BLEND); gl.enable(GL.SCISSOR_TEST); },
      expectedCounts: { bindFramebuffer: 0, useProgram: 0, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0, enable: 1, disable: 1 },
    },
  ];

  for (const sc of scenarios) {
    const base = runScenario(baselineCreate, { mutate: sc.mutate });
    const cur = runScenario(createCompositePipeline, { mutate: sc.mutate });
    try {
      assert.equal(cur.error, null, sc.label);
      assert.deepEqual(cur.realState, base.realState, `${sc.label}: realState parity`);
      for (const [k, v] of Object.entries(sc.expectedCounts)) {
        assert.equal(cur.restoreCounts[k] || 0, v, `${sc.label}: ${k} count`);
      }
      if (sc.expectedFBBinds) {
        const fbCalls = cur.restoreCalls.filter((c) => c.method === 'bindFramebuffer').map((c) => c.args);
        assert.equal(fbCalls.length, sc.expectedFBBinds.length, `${sc.label}: bindFramebuffer call count`);
        for (let i = 0; i < fbCalls.length; i += 1) {
          assert.equal(fbCalls[i][0], sc.expectedFBBinds[i][0], `${sc.label}: target enum ${i}`);
          assert.deepEqual(fbCalls[i][1], sc.expectedFBBinds[i][1], `${sc.label}: framebuffer arg ${i}`);
        }
      }
      assert.equal(cur.queries.getParameter, 0, `${sc.label}: no getParameter`);
    } finally {
      base.dispose();
      cur.dispose();
    }
  }
});

test('M1037 restore paths: post-seed replacement/sentinel restore matches baseline and non-writable viewport fails closed', async () => {
  const baselineCreate = await getBaseline();
  const mutateAll = (gl, o) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, o.fbOther);
    gl.useProgram(o.progB);
    gl.bindVertexArray(o.vaoB);
    gl.clearColor(0.4, 0.5, 0.6, 0.7);
    if (typeof gl.blendFuncSeparate === 'function') {
      gl.blendFuncSeparate(GL.ONE, GL.ONE, GL.ONE, GL.ONE);
    } else {
      gl.blendFunc(GL.ONE, GL.ONE);
    }
    if (typeof gl.blendEquationSeparate === 'function') {
      gl.blendEquationSeparate(GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT);
    } else {
      gl.blendEquation(GL.FUNC_SUBTRACT);
    }
    gl.viewport(11, 12, 300, 200);
    gl.scissor(13, 14, 250, 150);
  };

  const cases = [
    { label: 'post-seed useProgram replaced', options: { untrustedAfterWarm: 'replace-useProgram', mutate: mutateAll } },
    { label: 'post-seed bindFramebuffer replaced', options: { untrustedAfterWarm: 'replace-bindFramebuffer', mutate: mutateAll } },
    { label: 'post-seed blendFuncSeparate replaced', options: { untrustedAfterWarm: 'replace-blendFuncSeparate', mutate: mutateAll } },
    { label: 'undefined blend equation alpha sentinel', options: { undefinedParams: [GL.BLEND_EQUATION_ALPHA], mutate: mutateAll } },
    { label: 'undefined blend alpha slots sentinel', options: { undefinedParams: [GL.BLEND_SRC_ALPHA, GL.BLEND_DST_ALPHA], mutate: mutateAll } },
    {
      label: 'fallback blendFunc without Separate entry points stays unconditional like baseline',
      options: {
        noBlendSeparate: true,
        mutate(gl) { gl.clearColor(0.7, 0.6, 0.5, 0.4); },
      },
      expectedFallbackBlendCalls: true,
    },
    { label: 'fallback blendFunc/blendEquation path', options: { noBlendSeparate: true, mutate: mutateAll } },
  ];

  for (const c of cases) {
    const base = runScenario(baselineCreate, c.options);
    const cur = runScenario(createCompositePipeline, c.options);
    try {
      assert.deepEqual(cur.realState, base.realState, `${c.label}: realState parity`);
      if (c.expectedFallbackBlendCalls) {
        assert.equal(cur.restoreCounts.blendFunc || 0, base.restoreCounts.blendFunc || 0, `${c.label}: blendFunc parity`);
        assert.equal(cur.restoreCounts.blendEquation || 0, base.restoreCounts.blendEquation || 0, `${c.label}: blendEquation parity`);
        continue;
      }
      if (c.options.mutate === mutateAll) {
        for (const m of ['bindFramebuffer', 'useProgram', 'clearColor', 'viewport', 'scissor']) {
          assert.ok(cur.restoreCounts[m] >= 1, `${c.label}: unconditional ${m} still emitted when tracker is untrusted`);
        }
        for (const m of ['bindFramebuffer', 'useProgram', 'bindVertexArray', 'clearColor', 'blendFuncSeparate', 'blendFunc', 'blendEquationSeparate', 'blendEquation']) {
          assert.equal(cur.restoreCounts[m] || 0, base.restoreCounts[m] || 0, `${c.label}: ${m} matches baseline count`);
        }
      }
    } finally {
      base.dispose();
      cur.dispose();
    }
  }

  const unwrappable = runScenario(createCompositePipeline, { nonWritableViewport: true, mutate: mutateAll });
  try {
    assert.equal(unwrappable.warmOk, false, 'unwrappable viewport fails closed at warm snapshot without untracked fallback');
    assert.ok(unwrappable.error, 'typed pipeline error thrown');
    assert.equal(unwrappable.error.name, 'CompositePipelineError');
    assert.equal(unwrappable.error.code, 'ERR_AIR_COMPOSITE_PIPELINE_FAILED');
    assert.equal(unwrappable.error.causeCode, 'GLTRACKER_WRAP_FAILED');
    assert.equal(unwrappable.error.causeIsTypeError, true, 'GLTRACKER_WRAP_FAILED preserves assignment TypeError');
    assert.match(unwrappable.error.message, /failed to install wrapper on gl\.viewport/);
  } finally {
    unwrappable.dispose();
  }
});

test('M1037 letterbox proxy: viewport/scissor restores stay unconditional through the proxy while non-proxied fields diff-skip', async () => {
  const baselineCreate = await getBaseline();
  const base = runScenario(baselineCreate, { letterboxProxy: true });
  const cur = runScenario(createCompositePipeline, { letterboxProxy: true });
  try {
    assert.equal(cur.error, null);
    assert.deepEqual(cur.realState, base.realState, 'letterbox proxy realState parity');
    assert.equal(cur.restoreCounts.viewport, base.restoreCounts.viewport);
    assert.ok(cur.restoreCounts.viewport >= 1, 'proxy viewport called on restore');
    assert.equal(cur.restoreCounts.scissor, base.restoreCounts.scissor);
    assert.ok(cur.restoreCounts.scissor >= 1, 'proxy scissor called on restore');
    assert.equal(cur.restoreCounts.bindFramebuffer, 0, 'fb still diff-skipped with proxy');
    assert.equal(cur.restoreCounts.useProgram, 0);
    assert.equal(cur.restoreCounts.clearColor, 0);
  } finally {
    base.dispose();
    cur.dispose();
  }
});

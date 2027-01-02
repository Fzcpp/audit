// M1104 BLURRESTDIFF: restoreGLState in blur.mjs skips redundant GL setters via
// the shared gl-state-tracker cache mirror (zero getParameter / isEnabled in
// restore), keeps viewport/scissor unconditional, and falls back per field to
// unconditional baseline replay when any mirror value is untrusted or missing.
// Oracle: verbatim blur.mjs from pinned BASE_SHA run in the same harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as curBlur from '../../src/air-composite/blur.mjs';
import * as trackerMod from '../../src/air-composite/gl-state-tracker.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createMockGL, GL_CONSTANTS } from './helpers.mjs';

const BASE_SHA = '0d33e57158c9830126254f8eeb98b05765074e11';
const SOURCE_REL = 'src/air-composite/blur.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WORK_REL = `out/m1104-blur-restore-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

function copyDepsInto(mirrorRoot) {
  for (const sub of ['air-composite', 'air-style', 'air-contracts']) {
    mkdirSync(path.join(mirrorRoot, 'src', sub), { recursive: true });
  }
  for (const rel of [
    'src/air-composite/fbo-pool.mjs',
    'src/air-composite/gl-state-tracker.mjs',
    'src/air-contracts/scene-validate.mjs',
    'src/air-contracts/instance-layout.mjs',
    'src/air-style/value-core-adapter.mjs',
  ]) {
    writeFileSync(path.join(mirrorRoot, rel), readFileSync(path.join(REPO_ROOT, rel)));
  }
}

async function loadVariantBlur(label, source) {
  const dir = path.join(REPO_ROOT, WORK_REL, label);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'blur.mjs');
  const rebased = source.replace(/from '\.\/(fbo-pool|gl-state-tracker)\.mjs'/g, (_m, name) => {
    const abs = path.join(REPO_ROOT, 'src', 'air-composite', `${name}.mjs`);
    return `from '${pathToFileURL(abs).href}'`;
  }).replace(/from '\.\.\/air-style\/value-core-adapter\.mjs'/g, () => {
    const abs = path.join(REPO_ROOT, 'src', 'air-style', 'value-core-adapter.mjs');
    return `from '${pathToFileURL(abs).href}'`;
  });
  writeFileSync(file, `${rebased}\nexport { restoreGLState as __restoreGLState };\n`, 'utf8');
  return import(pathToFileURL(file).href);
}

let baselinePromise = null;
function loadBaselineBlur() {
  if (!baselinePromise) {
    baselinePromise = (async () => {
      const source = execFileSync('git', ['show', `${BASE_SHA}:${SOURCE_REL}`], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      assert.ok(source.includes('function restoreGLState(gl, saved) {'),
        'BASE_SHA blur.mjs contains baseline restoreGLState');
      assert.ok(source.includes("callIf(gl, 'activeTexture', texture0);\n  callIf(gl, 'bindTexture', textureTarget, saved.unit0Binding);"),
        'BASE_SHA blur.mjs has unconditional baseline texture restore');
      return loadVariantBlur('baseline', source);
    })();
  }
  return baselinePromise;
}

let currentInternalPromise = null;
function loadCurrentInternalBlur() {
  if (!currentInternalPromise) {
    const source = readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8');
    currentInternalPromise = loadVariantBlur('current', source);
  }
  return currentInternalPromise;
}

test.after(() => {
  rmSync(path.join(REPO_ROOT, WORK_REL), { recursive: true, force: true });
});

const EXTRA_ENUMS = Object.freeze({
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  COLOR_WRITEMASK: 0x0c23,
  BLEND_COLOR: 0x8005,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
  FUNC_SUBTRACT: 0x800a,
  FUNC_ADD: 0x8006,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
});

const CAP_ENUMS = [GL_CONSTANTS.BLEND, GL_CONSTANTS.SCISSOR_TEST, GL_CONSTANTS.STENCIL_TEST, GL_CONSTANTS.DEPTH_TEST];

function makeTarget(env, width, height) {
  const fb = env.createFramebuffer();
  const tex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, width, height);
  env.gl.bindFramebuffer(env.gl.FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(env.gl.FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(env.gl.FRAMEBUFFER, null);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  return { fb, tex };
}

function makeLinkedProgram(env) {
  const p = env.gl.createProgram();
  p.linked = true;
  return p;
}

function createEnv(options = {}) {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const { gl } = env;
  for (const [k, v] of Object.entries(EXTRA_ENUMS)) gl[k] = v;

  const extraParams = new Map([
    [EXTRA_ENUMS.DEPTH_WRITEMASK, true],
    [EXTRA_ENUMS.DEPTH_FUNC, 0x0201],
    [EXTRA_ENUMS.CULL_FACE_MODE, 0x0405],
    [EXTRA_ENUMS.FRONT_FACE, 0x0901],
    [EXTRA_ENUMS.COLOR_WRITEMASK, [true, true, true, true]],
    [EXTRA_ENUMS.BLEND_COLOR, [0, 0, 0, 0]],
    [EXTRA_ENUMS.UNPACK_FLIP_Y_WEBGL, false],
    [EXTRA_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [EXTRA_ENUMS.UNPACK_ROW_LENGTH, 0],
    [EXTRA_ENUMS.UNPACK_SKIP_ROWS, 0],
    [EXTRA_ENUMS.UNPACK_SKIP_PIXELS, 0],
    [EXTRA_ENUMS.UNPACK_ALIGNMENT, 4],
  ]);

  gl.pixelStorei = function pixelStorei(pname, value) { extraParams.set(pname, value); };
  gl.depthMask = function depthMask(v) { extraParams.set(EXTRA_ENUMS.DEPTH_WRITEMASK, Boolean(v)); };
  gl.depthFunc = function depthFunc(v) { extraParams.set(EXTRA_ENUMS.DEPTH_FUNC, v); };
  gl.cullFace = function cullFace(v) { extraParams.set(EXTRA_ENUMS.CULL_FACE_MODE, v); };
  gl.frontFace = function frontFace(v) { extraParams.set(EXTRA_ENUMS.FRONT_FACE, v); };
  gl.colorMask = function colorMask(r, g, b, a) { extraParams.set(EXTRA_ENUMS.COLOR_WRITEMASK, [Boolean(r), Boolean(g), Boolean(b), Boolean(a)]); };
  gl.blendColor = function blendColor(r, g, b, a) { extraParams.set(EXTRA_ENUMS.BLEND_COLOR, [r, g, b, a]); };

  const undefinedParams = new Set(options.undefinedParams || []);
  const origGetParameter = gl.getParameter.bind(gl);
  gl.getParameter = function wrappedGetParameter(pname) {
    if (undefinedParams.has(pname)) return undefined;
    if (extraParams.has(pname)) return extraParams.get(pname);
    return origGetParameter(pname);
  };

  if (options.omitMethods) {
    for (const m of options.omitMethods) delete gl[m];
  }

  if (options.proxyViewport || options.proxyScissor) {
    const proxyState = { bypass: false };
    const wrap = (orig, markerKey, offsetY) => {
      const fn = function airTransformProxy(x, y, w, h) {
        if (proxyState.bypass) return orig.call(this, x, y, w, h);
        return orig.call(this, Number(x), Number(y) + offsetY, Number(w), Number(h));
      };
      Object.defineProperty(fn, markerKey, { value: proxyState, configurable: true });
      return fn;
    };
    if (options.proxyViewport) {
      gl.viewport = wrap(gl.viewport, '__airViewportProxyState', 30);
      gl.__airViewportProxyState = proxyState;
    }
    if (options.proxyScissor) {
      gl.scissor = wrap(gl.scissor, '__airScissorProxyState', 30);
      gl.__airScissorProxyState = proxyState;
    }
  }

  return { env, gl, extraParams, objects: null };
}

function cloneRealState(ctx) {
  const { env, extraParams } = ctx;
  const s = env.state;
  return {
    drawFb: s.framebuffers.draw ? s.framebuffers.draw.id : null,
    readFb: s.framebuffers.read ? s.framebuffers.read.id : null,
    viewport: Array.from(s.viewport),
    scissorBox: Array.from(s.scissorBox),
    activeTexture: s.activeTexture,
    texturesByUnit: Array.from(s.texturesByUnit.entries())
      .filter(([, t]) => Boolean(t))
      .map(([u, t]) => [u, t.id])
      .sort((a, b) => a[0] - b[0]),
    currentProgram: s.currentProgram ? s.currentProgram.id : null,
    boundVao: s.boundVao ? s.boundVao.id : null,
    clearColor: s.clearColor.map((v) => (typeof v === 'number' && Number.isNaN(v) ? '__NaN__' : v)),
    blendFunc: s.blendFunc.slice(),
    blendEquation: s.blendEquation.slice(),
    enabled: Array.from(s.enabled).sort((a, b) => a - b),
    extraParams: Array.from(extraParams.entries())
      .map(([k, v]) => [k, Array.isArray(v) ? v.slice() : v])
      .sort((a, b) => a[0] - b[0]),
  };
}

function countMethods(calls) {
  const out = {};
  for (const c of calls) out[c.method] = (out[c.method] || 0) + 1;
  return out;
}

function seedHostState(ctx, options = {}) {
  const { gl, env } = ctx;
  const fbDraw = makeTarget(env, 640, 480).fb;
  const fbRead = makeTarget(env, 640, 480).fb;
  const tex0 = env.createTexture();
  const texActive = env.createTexture();
  const texOther = env.createTexture();
  const progA = makeLinkedProgram(env);
  const progB = makeLinkedProgram(env);
  const vaoA = gl.createVertexArray();
  const vaoB = gl.createVertexArray();
  ctx.objects = { fbDraw, fbRead, tex0, texActive, texOther, progA, progB, vaoA, vaoB };

  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbDraw);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbRead);
  gl.viewport(3, 5, 600, 450);
  gl.scissor(7, 11, 500, 400);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex0);
  const activeUnit = options.activeUnit !== undefined ? options.activeUnit : gl.TEXTURE5;
  gl.activeTexture(activeUnit);
  if (activeUnit !== gl.TEXTURE0) gl.bindTexture(gl.TEXTURE_2D, texActive);
  gl.useProgram(progA);
  gl.bindVertexArray(vaoA);
  gl.clearColor(0.2, 0.4, 0.6, 0.8);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
  gl.blendEquationSeparate(gl.FUNC_SUBTRACT, gl.FUNC_ADD);
  gl.enable(gl.BLEND);
  gl.disable(gl.SCISSOR_TEST);
  gl.enable(gl.STENCIL_TEST);
  gl.enable(gl.DEPTH_TEST);
  env.clearCalls();
}

function runRestoreScenario(restoreFn, options = {}) {
  const ctx = createEnv(options.envOptions || {});
  seedHostState(ctx, { activeUnit: options.activeUnit });
  // Take the exact tracked snapshot shape runBackdropPass passes to restoreGLState.
  const saved = trackerMod.snapshotTrackedGLState(ctx.gl);
  if (options.adjustSaved) options.adjustSaved(saved, ctx.gl);
  const savedClone = {
    ...saved,
    viewport: saved.viewport && saved.viewport.slice(),
    scissorBox: saved.scissorBox && saved.scissorBox.slice(),
    clearColor: saved.clearColor && saved.clearColor.slice(),
    blend: saved.blend && saved.blend.slice(),
    caps: { ...saved.caps },
  };
  // Perturb physical GL after the snapshot (and after seeding the tracker).
  if (options.mutate) options.mutate(ctx.gl, ctx.objects, ctx);
  ctx.env.clearCalls();
  const start = ctx.env.calls.length;
  let error = null;
  try {
    restoreFn(ctx.gl, saved);
  } catch (err) {
    error = { name: err && err.name, message: err && err.message };
  }
  const restoreSlice = ctx.env.calls.slice(start);
  assert.deepEqual(saved, savedClone, 'restoreGLState never mutates saved snapshot fields');
  return {
    ctx,
    real: cloneRealState(ctx),
    restoreSlice,
    counts: countMethods(restoreSlice),
    error,
  };
}

function runPass(blurFn, ctx, pool, options = {}) {
  return blurFn({
    gl: ctx.gl,
    fboPool: pool,
    region: options.region || [40, 50, 200, 120],
    blurPx: options.blurPx !== undefined ? options.blurPx : 8,
    ...(options.sourceless ? {} : { sourceTexture: ctx.objects.texOther }),
    ...(options.passOptions || {}),
  });
}

function makePool(ctx) {
  return createFboPool({ gl: ctx.gl, maxWidth: 2048, maxHeight: 2048 });
}

test('M1104 exports, source hygiene, and BASE_SHA pin: public exports and fn.length unchanged, pure LF ESM with zero node: imports', async () => {
  const base = await loadBaselineBlur();
  const curNames = Object.keys(curBlur).sort();
  assert.deepEqual(curNames, Object.keys(base).filter((k) => k !== '__restoreGLState').sort(),
    'public exported symbol names match BASE_SHA exactly');
  for (const name of curNames) {
    assert.equal(typeof curBlur[name], typeof base[name], `export ${name} type matches BASE_SHA`);
    if (typeof curBlur[name] === 'function') {
      assert.equal(curBlur[name].length, base[name].length, `export ${name}.length unchanged`);
    }
  }

  const source = readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8');
  assert.equal(source.includes('\r'), false, 'blur.mjs is pure LF');
  assert.equal(/from\s+['"]node:/.test(source), false, 'blur.mjs has zero node: imports');
  const restoreBody = source.slice(
    source.indexOf('function restoreGLState(gl, saved) {'),
    source.indexOf('function blurBucketKey('),
  );
  assert.ok(restoreBody.length > 200, 'restoreGLState body located');
  assert.equal(restoreBody.includes('getParameter'), false, 'restoreGLState body never references getParameter');
  assert.equal(restoreBody.includes('isEnabled('), false, 'restoreGLState body never calls isEnabled');
  const mirrorReaderBody = source.slice(
    source.indexOf('function readCachedRestoreValue('),
    source.indexOf('function restoreGLState('),
  );
  assert.equal(mirrorReaderBody.includes('getParameter'), false, 'mirror reader never calls getParameter');
  assert.ok(mirrorReaderBody.includes('isFullyTrackedContext'), 'mirror reader gates on isFullyTrackedContext');
  assert.ok(mirrorReaderBody.includes('readCachedTrackedParameter'), 'mirror reader uses readCachedTrackedParameter');
});

test('M1104 direct restoreGLState: clean live state skips all non-proxied setters with zero getParameter/isEnabled while BASE_SHA replays unconditionally', async () => {
  const base = await loadBaselineBlur();
  const cur = await loadCurrentInternalBlur();
  const b = runRestoreScenario(base.__restoreGLState, {});
  const c = runRestoreScenario(cur.__restoreGLState, {});
  assert.equal(b.error, null);
  assert.equal(c.error, null);
  assert.deepEqual(c.real, b.real, 'final physical realState deepStrictEqual BASE_SHA');

  // Exact baseline unconditional replay counts.
  assert.equal(b.counts.bindFramebuffer, 2);
  assert.equal(b.counts.useProgram, 1);
  assert.equal(b.counts.bindVertexArray, 1);
  assert.equal(b.counts.clearColor, 1);
  assert.equal(b.counts.blendFuncSeparate, 1);
  assert.equal(b.counts.blendEquationSeparate, 1);
  assert.equal((b.counts.enable || 0) + (b.counts.disable || 0), 4);
  assert.equal(b.counts.activeTexture, 3);
  assert.equal(b.counts.bindTexture, 2);

  // Diff-skip: only viewport and scissor remain, zero redundant setters, zero queries.
  assert.deepEqual(c.counts, { viewport: 1, scissor: 1 });
  assert.ok(c.restoreSlice.length < b.restoreSlice.length, 'strictly fewer restore calls than baseline');
});

test('M1104 direct restoreGLState partial diffs: each changed field alone emits only its exact diff setters and matches BASE_SHA realState', async () => {
  const base = await loadBaselineBlur();
  const cur = await loadCurrentInternalBlur();
  const scenarios = [
    {
      label: 'draw framebuffer only',
      mutate(gl, o) { gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, o.fbRead); },
      expected: { bindFramebuffer: 1, useProgram: 0, clearColor: 0 },
    },
    {
      label: 'read framebuffer only',
      mutate(gl, o) { gl.bindFramebuffer(gl.READ_FRAMEBUFFER, o.fbDraw); },
      expected: { bindFramebuffer: 1, useProgram: 0, clearColor: 0 },
    },
    {
      label: 'FRAMEBUFFER target where read already equals saved (draw only re-bound)',
      mutate(gl, o) { gl.bindFramebuffer(gl.FRAMEBUFFER, o.fbRead); },
      expected: { bindFramebuffer: 1, useProgram: 0 },
    },
    {
      label: 'both framebuffers drifted via FRAMEBUFFER to a third FBO',
      mutate(gl, o, ctx) {
        const third = makeTarget(ctx.env, 64, 64).fb;
        gl.bindFramebuffer(gl.FRAMEBUFFER, third);
      },
      expected: { bindFramebuffer: 2, useProgram: 0 },
    },
    {
      label: 'program only',
      mutate(gl, o) { gl.useProgram(o.progB); },
      expected: { bindFramebuffer: 0, useProgram: 1, bindVertexArray: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0, enable: 0, disable: 0, activeTexture: 0, bindTexture: 0 },
    },
    {
      label: 'vao only',
      mutate(gl, o) { gl.bindVertexArray(o.vaoB); },
      expected: { bindFramebuffer: 0, useProgram: 0, bindVertexArray: 1, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 },
    },
    {
      label: 'clearColor alpha component only',
      mutate(gl) { gl.clearColor(0.2, 0.4, 0.6, 0.123); },
      expected: { clearColor: 1, blendFuncSeparate: 0, blendEquationSeparate: 0, bindFramebuffer: 0, useProgram: 0 },
    },
    {
      label: 'blend alpha factor only (RGB unchanged)',
      mutate(gl) { gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); },
      expected: { blendFuncSeparate: 1, blendEquationSeparate: 0, enable: 0, disable: 0, clearColor: 0 },
    },
    {
      label: 'blend equation alpha only (RGB unchanged)',
      mutate(gl) { gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD); },
      expected: { blendFuncSeparate: 0, blendEquationSeparate: 1 },
    },
    {
      label: 'caps only',
      mutate(gl) { gl.disable(gl.BLEND); gl.enable(gl.SCISSOR_TEST); },
      expected: { enable: 1, disable: 1, bindFramebuffer: 0, useProgram: 0, clearColor: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 },
    },
    {
      label: 'unit0 binding drifted while active unit is TEXTURE5',
      mutate(gl, o) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, o.texActive); gl.activeTexture(gl.TEXTURE5); },
      expected: { activeTexture: 2, bindTexture: 1, bindFramebuffer: 0, useProgram: 0 },
    },
    {
      label: 'active-unit binding drifted while unit0 already equal',
      mutate(gl, o) { gl.bindTexture(gl.TEXTURE_2D, o.tex0); },
      expected: { activeTexture: 0, bindTexture: 1, bindFramebuffer: 0, useProgram: 0 },
    },
    {
      label: 'active texture unit drifted while both bindings equal',
      mutate(gl) { gl.activeTexture(gl.TEXTURE0 + 2); },
      expected: { activeTexture: 1, bindTexture: 0, bindFramebuffer: 0, useProgram: 0 },
    },
    {
      label: 'saved.activeTex === texture0 clean: zero activeTexture and zero bindTexture',
      activeUnit: GL_CONSTANTS.TEXTURE0,
      mutate: null,
      expected: { activeTexture: 0, bindTexture: 0, useProgram: 0, clearColor: 0 },
    },
    {
      label: 'many fields drifted at once: zero getParameter and exact BASE_SHA realState',
      mutate(gl, o) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, o.fbRead);
        gl.useProgram(o.progB);
        gl.bindVertexArray(o.vaoB);
        gl.clearColor(0.01, 0.02, 0.03, 0.04);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.blendEquation(gl.FUNC_ADD);
        gl.disable(gl.BLEND);
        gl.enable(gl.SCISSOR_TEST);
        gl.activeTexture(gl.TEXTURE0 + 3);
        gl.bindTexture(gl.TEXTURE_2D, o.texOther);
      },
      expected: null,
    },
    {
      label: 'fallback blendFunc/blendEquation path (no Separate entry points)',
      adjustGlBeforeSnapshot(gl) { delete gl.blendFuncSeparate; delete gl.blendEquationSeparate; },
      expectedFallback: true,
    },
  ];

  for (const sc of scenarios) {
    const run = (fn) => {
      if (sc.adjustGlBeforeSnapshot) {
        const ctx = createEnv();
        seedHostState(ctx);
        sc.adjustGlBeforeSnapshot(ctx.gl);
        const saved = trackerMod.snapshotTrackedGLState(ctx.gl);
        ctx.env.clearCalls();
        fn(ctx.gl, saved);
        return { ctx, real: cloneRealState(ctx), counts: countMethods(ctx.env.calls), error: null };
      }
      return runRestoreScenario(fn, sc);
    };
    const b = run(base.__restoreGLState);
    const c = run(cur.__restoreGLState);
    assert.equal(c.error || null, b.error || null, sc.label);
    assert.deepEqual(c.real, b.real, `${sc.label}: realState deepStrictEqual BASE_SHA`);
    assert.deepEqual(c.ctx.env.errors, b.ctx.env.errors, `${sc.label}: GL error log equals BASE_SHA`);
    assert.equal(c.counts.getParameter || 0, 0, `${sc.label}: zero getParameter in restore`);
    assert.equal(c.counts.isEnabled || 0, 0, `${sc.label}: zero isEnabled in restore`);
    if (sc.expected) {
      for (const [m, expected] of Object.entries(sc.expected)) {
        assert.equal(c.counts[m] || 0, expected, `${sc.label}: restore ${m} count = ${expected}`);
      }
      assert.ok(c.restoreSlice.length < b.restoreSlice.length,
        `${sc.label}: optimized restore emits strictly fewer calls than BASE_SHA`);
    } else {
      assert.equal(c.counts.blendFunc || 0, b.counts.blendFunc || 0, 'blendFunc fallback replay parity');
      assert.equal(c.counts.blendEquation || 0, b.counts.blendEquation || 0, 'blendEquation fallback replay parity');
    }
  }
});

test('M1104 activeTexture / unit0Binding / activeBinding matrix: all 27 combinations produce exact BASE_SHA texture state', async () => {
  const base = await loadBaselineBlur();
  const cur = await loadCurrentInternalBlur();
  for (const activeUnit of [GL_CONSTANTS.TEXTURE0, GL_CONSTANTS.TEXTURE5, GL_CONSTANTS.TEXTURE0 + 2]) {
    for (const driftMode of ['none', 'unit0', 'active', 'both', 'unit']) {
      for (const savedActiveUndefined of [false, true]) {
        const mutate = (gl, o) => {
          if (driftMode === 'unit0' || driftMode === 'both') {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, o.texActive);
          }
          if (driftMode === 'active' || driftMode === 'both') {
            gl.activeTexture(activeUnit);
            gl.bindTexture(gl.TEXTURE_2D, o.texOther);
          }
          if (driftMode === 'unit') {
            gl.activeTexture(gl.TEXTURE0 + 4);
          }
        };
        const run = (fn) => runRestoreScenario(fn, {
          activeUnit,
          mutate,
          adjustSaved(saved) {
            if (savedActiveUndefined) {
              delete saved.activeTex;
              delete saved.activeBinding;
            }
          },
        });
        const b = run(base.__restoreGLState);
        const c = run(cur.__restoreGLState);
        const label = `active=${activeUnit} drift=${driftMode} savedActiveUndef=${savedActiveUndefined}`;
        assert.equal(c.error, null, label);
        assert.deepEqual(c.real, b.real, `${label}: realState deepStrictEqual BASE_SHA`);
        assert.deepEqual(c.ctx.env.errors, b.ctx.env.errors, `${label}: GL error log parity`);
        assert.equal(c.counts.getParameter || 0, 0, `${label}: zero getParameter`);
        const expectedFinalActive = savedActiveUndefined ? GL_CONSTANTS.TEXTURE0 : activeUnit;
        assert.equal(c.real.activeTexture, expectedFinalActive, `${label}: final physical active texture unit`);
      }
    }
  }
});

test('M1104 viewport and scissor always replay unconditionally, including through letterbox proxies', async () => {
  const base = await loadBaselineBlur();
  const cur = await loadCurrentInternalBlur();
  for (const proxyMode of [{}, { proxyViewport: true }, { proxyScissor: true }, { proxyViewport: true, proxyScissor: true }]) {
    const b = runRestoreScenario(base.__restoreGLState, { envOptions: proxyMode });
    const c = runRestoreScenario(cur.__restoreGLState, { envOptions: proxyMode });
    assert.equal(c.error, null);
    assert.deepEqual(c.real, b.real, `${JSON.stringify(proxyMode)}: realState matches baseline through proxies`);
    assert.equal(c.counts.viewport || 0, 1, 'viewport called exactly once');
    assert.equal(c.counts.scissor || 0, 1, 'scissor called exactly once');
    assert.equal(c.counts.viewport, b.counts.viewport);
    assert.equal(c.counts.scissor, b.counts.scissor);
    assert.deepEqual(c.real.viewport, b.real.viewport);
    assert.deepEqual(c.real.scissorBox, b.real.scissorBox);
  }
});

test('M1104 fallbacks: partial/untrusted trackers, post-seed method replacements, and undefined mirror sentinels fall back per-field to BASE_SHA', async () => {
  const base = await loadBaselineBlur();
  const cur = await loadCurrentInternalBlur();
  const fallbackCases = [
    { label: 'partial tracker (no pixelStorei)', envOptions: { omitMethods: ['pixelStorei'] }, expectFallbackReplay: true },
    { label: 'partial tracker (no blendColor)', envOptions: { omitMethods: ['blendColor'] }, expectFallbackReplay: true },
    { label: 'undefined blend alpha cache sentinels', envOptions: { undefinedParams: [GL_CONSTANTS.BLEND_SRC_ALPHA, GL_CONSTANTS.BLEND_DST_ALPHA] } },
    { label: 'undefined blend equation alpha sentinel', envOptions: { undefinedParams: [GL_CONSTANTS.BLEND_EQUATION_ALPHA] } },
    { label: 'undefined COLOR_CLEAR_VALUE cache sentinel', envOptions: { undefinedParams: [GL_CONSTANTS.COLOR_CLEAR_VALUE] } },
  ];

  for (const fc of fallbackCases) {
    const b = runRestoreScenario(base.__restoreGLState, { envOptions: fc.envOptions });
    const c = runRestoreScenario(cur.__restoreGLState, { envOptions: fc.envOptions });
    assert.equal(c.error, null, fc.label);
    assert.deepEqual(c.real, b.real, `${fc.label}: fallback realState deepStrictEqual BASE_SHA`);
    assert.deepEqual(c.ctx.env.errors, b.ctx.env.errors, `${fc.label}: GL error log matches baseline`);
    assert.equal(c.counts.getParameter || 0, 0, `${fc.label}: zero getParameter even on fallback`);
    assert.equal(c.counts.isEnabled || 0, 0, `${fc.label}: zero isEnabled even on fallback`);
    if (fc.expectFallbackReplay) {
      assert.deepEqual(c.counts, b.counts, `${fc.label}: untrusted tracker falls back to exact baseline call counts`);
    }
    if (fc.label.includes('blend alpha')) assert.equal(c.counts.blendFuncSeparate, b.counts.blendFuncSeparate);
    if (fc.label.includes('blend equation alpha')) assert.equal(c.counts.blendEquationSeparate, b.counts.blendEquationSeparate);
    if (fc.label.includes('COLOR_CLEAR_VALUE')) assert.equal(c.counts.clearColor, b.counts.clearColor);
  }

  for (const methodName of ['useProgram', 'blendFuncSeparate', 'blendEquationSeparate', 'enable', 'disable', 'bindFramebuffer', 'bindVertexArray', 'clearColor', 'getParameter']) {
    const run = (fn) => {
      const ctx = createEnv();
      seedHostState(ctx);
      const saved = trackerMod.snapshotTrackedGLState(ctx.gl);
      const orig = ctx.gl[methodName];
      ctx.gl[methodName] = function replacedHostMethod(...args) {
        return orig.apply(this, args);
      };
      ctx.env.clearCalls();
      fn(ctx.gl, saved);
      return { real: cloneRealState(ctx), counts: countMethods(ctx.env.calls), errors: ctx.env.errors };
    };
    const b = run(base.__restoreGLState);
    const c = run(cur.__restoreGLState);
    assert.deepEqual(c.real, b.real, `post-seed replacement of ${methodName}: realState matches BASE_SHA`);
    assert.equal(c.counts.getParameter || 0, 0, `post-seed replacement of ${methodName}: zero getParameter`);
    assert.deepEqual(c.errors, b.errors);
  }

  // ADR-037: seeding a fresh context without getParameter fails closed with a typed error.
  assert.throws(() => {
    const bare = createEnv();
    delete bare.gl.getParameter;
    trackerMod.snapshotTrackedGLState(bare.gl);
  }, (err) => err.code === 'GLTRACKER_GET_PARAMETER_MISSING');

  // Once seeded, losing getParameter makes the tracker untrusted: restoreGLState replays and matches BASE_SHA.
  const runNoQuery = (fn) => {
    const ctx = createEnv();
    seedHostState(ctx);
    const saved = trackerMod.snapshotTrackedGLState(ctx.gl);
    delete ctx.gl.getParameter;
    ctx.env.clearCalls();
    fn(ctx.gl, saved);
    return { real: cloneRealState(ctx), counts: countMethods(ctx.env.calls) };
  };
  const curNoQuery = runNoQuery(cur.__restoreGLState);
  const baseNoQuery = runNoQuery(base.__restoreGLState);
  assert.deepEqual(curNoQuery.real, baseNoQuery.real, 'no-getParameter context state parity');
  assert.equal(curNoQuery.counts.getParameter || 0, 0, 'no-getParameter restore issues zero getParameter');
  assert.deepEqual(curNoQuery.counts, baseNoQuery.counts, 'no-getParameter restore replays like BASE_SHA');
});

test('M1104 restore exceptions: throwing bindFramebuffer/useProgram does not corrupt tracker state across subsequent calls', async () => {
  const base = await loadBaselineBlur();
  const cur = await loadCurrentInternalBlur();
  const run = (restoreFn) => {
    const ctx = createEnv();
    seedHostState(ctx);
    const saved = trackerMod.snapshotTrackedGLState(ctx.gl);
    // Perturb and make useProgram throw once (after tracker wrapper? tracker update runs after original throws? original throws -> wrapper skips update).
    ctx.gl.bindFramebuffer(ctx.gl.DRAW_FRAMEBUFFER, ctx.objects.fbRead);
    ctx.gl.useProgram(ctx.objects.progB);
    let threw = false;
    const origUse = ctx.gl.useProgram;
    ctx.gl.useProgram = function throwOnce(p) {
      if (!threw) {
        threw = true;
        throw new Error('injected useProgram failure');
      }
      return origUse.call(this, p);
    };
    ctx.env.clearCalls();
    let err1 = null;
    try { restoreFn(ctx.gl, saved); } catch (e) { err1 = e.message; }
    // Note: useProgram replacement after seed makes tracker untrusted -> fallback unconditional replay matches baseline.
    const afterErrReal = cloneRealState(ctx);
    // Second call succeeds on same context and converges to identical state.
    ctx.env.clearCalls();
    restoreFn(ctx.gl, saved);
    return { err1, afterErrReal, finalReal: cloneRealState(ctx), secondCounts: countMethods(ctx.env.calls) };
  };
  const b = run(base.__restoreGLState);
  const c = run(cur.__restoreGLState);
  assert.equal(c.err1, b.err1);
  assert.deepEqual(c.afterErrReal, b.afterErrReal, 'after first throwing restore, realState matches BASE_SHA');
  assert.deepEqual(c.finalReal, b.finalReal, 'second restore converges identically to BASE_SHA');
});

test('M1104 end-to-end runBackdropPass parity on tracked GL: success and failure realState deepStrictEqual BASE_SHA with fewer GL calls', async () => {
  const base = await loadBaselineBlur();
  const cases = [
    { label: 'kawase sourceTexture active TEXTURE5', options: {} },
    { label: 'gaussian sourceTexture active TEXTURE0', options: { activeUnit: GL_CONSTANTS.TEXTURE0, passOptions: { algorithm: 'gaussian' } } },
    { label: 'earlyRelease sourceTexture active TEXTURE5', options: { passOptions: { earlyRelease: true } } },
  ];

  for (const tc of cases) {
    const runOne = (blurFn) => {
      const ctx = createEnv();
      seedHostState(ctx, { activeUnit: tc.options.activeUnit });
      const pool = makePool(ctx);
      // Pre-seed tracker + programs on a warm pass so measured pass only exercises steady-state.
      runPass(blurFn, ctx, pool, tc.options);
      ctx.env.clearCalls();
      const before = cloneRealState(ctx);
      const start = ctx.env.calls.length;
      const res = runPass(blurFn, ctx, pool, tc.options);
      const slice = ctx.env.calls.slice(start);
      const after = cloneRealState(ctx);
      const inUse = pool.getStats().inUse;
      const errors = ctx.env.errors.slice();
      pool.dispose();
      return { res, before, after, counts: countMethods(slice), total: slice.length, inUse, errors };
    };
    const b = runOne(base.runBackdropPass);
    const c = runOne(curBlur.runBackdropPass);
    assert.equal(c.res.skipped, false, `${tc.label}: pass not skipped`);
    assert.deepEqual(c.after, b.after, `${tc.label}: warm post-run realState deepStrictEqual BASE_SHA`);
    assert.deepEqual(c.after, c.before, `${tc.label}: warm post-run realState equals entry realState`);
    assert.equal(c.inUse, 0, `${tc.label}: pool handles all released`);
    assert.deepEqual(c.errors, b.errors, `${tc.label}: identical GL error log`);
    assert.ok(c.total < b.total, `${tc.label}: strictly fewer total GL calls than unconditional baseline (${c.total} < ${b.total})`);
    assert.ok((c.counts.getParameter || 0) <= (b.counts.getParameter || 0), `${tc.label}: getParameter never exceeds baseline`);
  }

  // Exception paths on end-to-end runBackdropPass.
  const errScenarios = [
    { label: 'drawArrays throws mid-chain', passOptions: {}, throwDraw: true },
    { label: 'sourceBounds non-finite throws after snapshot clearColor(0,0,0,0)', sourceless: true, passOptions: { sourceBounds: [0, 0, Number.NaN, 100] } },
  ];
  for (const es of errScenarios) {
    const run = (blurFn) => {
      const ctx = createEnv();
      seedHostState(ctx, { activeUnit: GL_CONSTANTS.TEXTURE5 });
      const o = ctx.objects;
      const pool = makePool(ctx);
      if (es.throwDraw) {
        const origDraw = ctx.gl.drawArrays;
        let count = 0;
        ctx.gl.drawArrays = function throwingDraw(...args) {
          count += 1;
          if (count === 2) throw new Error('injected drawArrays failure');
          return origDraw.apply(this, args);
        };
      }
      const entryReal = cloneRealState(ctx);
      let error = null;
      try {
        runPass(blurFn, ctx, pool, { sourceless: es.sourceless, passOptions: es.passOptions });
      } catch (err) {
        error = { name: err && err.name, message: err && err.message };
      }
      const postReal = cloneRealState(ctx);
      const inUse = pool.getStats().inUse;
      pool.dispose();
      return { entryReal, postReal, error, inUse, errors: ctx.env.errors };
    };
    const b = run(base.runBackdropPass);
    const c = run(curBlur.runBackdropPass);
    assert.deepEqual(c.error, b.error, `${es.label}: thrown error matches BASE_SHA`);
    assert.deepEqual(c.postReal, b.postReal, `${es.label}: post-failure realState deepStrictEqual BASE_SHA`);
    assert.deepEqual(c.postReal, c.entryReal, `${es.label}: caller realState restored after failure`);
    assert.equal(c.inUse, b.inUse);
    assert.deepEqual(c.errors, b.errors);
  }
});

test('M1104 cross-call non-interference: repeated passes and interleaved contexts never leak cached mirrors across calls', async () => {
  const base = await loadBaselineBlur();
  const runSequence = (blurFn) => {
    const ctxA = createEnv();
    const ctxB = createEnv();
    seedHostState(ctxA, { activeUnit: GL_CONSTANTS.TEXTURE5 });
    seedHostState(ctxB, { activeUnit: GL_CONSTANTS.TEXTURE0 });
    const poolA = makePool(ctxA);
    const poolB = makePool(ctxB);
    const trace = [];
    for (let i = 0; i < 8; i += 1) {
      const useA = i % 2 === 0;
      const ctx = useA ? ctxA : ctxB;
      const pool = useA ? poolA : poolB;
      const gl = ctx.gl;
      const modUnit = i % 3 === 0 ? gl.TEXTURE0 : (i % 3 === 1 ? gl.TEXTURE5 : gl.TEXTURE0 + 2);
      gl.activeTexture(modUnit);
      gl.bindTexture(gl.TEXTURE_2D, i % 2 === 0 ? ctx.objects.texActive : null);
      gl.activeTexture(useA ? gl.TEXTURE5 : gl.TEXTURE0);
      const res = runPass(blurFn, ctx, pool, {
        region: [20 + i, 30 + i, 120, 80],
        blurPx: i % 2 === 0 ? 6 : 0,
      });
      trace.push({
        ok: !res.skipped,
        drawCalls: res.drawCalls,
        activeTexture: ctx.env.state.activeTexture,
        unit0Tex: ctx.env.state.texturesByUnit.get(gl.TEXTURE0) ? ctx.env.state.texturesByUnit.get(gl.TEXTURE0).id : null,
        blendFunc: ctx.env.state.blendFunc.slice(),
        enabled: Array.from(ctx.env.state.enabled).sort((a, b) => a - b),
        poolInUse: pool.getStats().inUse,
      });
    }
    const realA = cloneRealState(ctxA);
    const realB = cloneRealState(ctxB);
    poolA.dispose();
    poolB.dispose();
    return { trace, realA, realB };
  };
  const b = runSequence(base.runBackdropPass);
  const c = runSequence(curBlur.runBackdropPass);
  assert.deepEqual(c.trace, b.trace, '8 interleaved passes across two contexts match BASE_SHA step by step');
  assert.deepEqual(c.realA, b.realA);
  assert.deepEqual(c.realB, b.realB);
});

test('M1104 non-regression mutation controls: unconditional replay and broken unit0/cap/viewport skip logic each fail the same assertions', async () => {
  const base = await loadBaselineBlur();
  const cur = await loadCurrentInternalBlur();
  const currentSource = readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8');
  const loadMutant = async (label, transform) => {
    const code = transform(currentSource);
    assert.notEqual(code, currentSource, `mutant ${label} modified source`);
    return loadVariantBlur(`mut-${label}-${Math.floor(Math.random() * 1e9)}`, code);
  };

  const cleanCur = runRestoreScenario(cur.__restoreGLState, {});

  // Mutant 1: unconditional replay (live = null). Caught by strict count equality with diff-skipped clean restore.
  const mReplay = await loadMutant('uncond', (src) => src.replace(
    'const live = readRestoreLiveMirror(gl, texture0, saved.activeTex);',
    'const live = null;',
  ));
  const rReplay = runRestoreScenario(mReplay.__restoreGLState, {});
  assert.deepEqual(rReplay.real, cleanCur.real, 'full replay reaches same final state (count assertions are what catch it)');
  assert.ok(rReplay.counts.useProgram > (cleanCur.counts.useProgram || 0), 'mutation caught: unconditional-replay emits extra useProgram');

  // Mutant 2: never bind unit0 texture. Caught by realState deepStrictEqual vs BASE_SHA.
  const mUnit0 = await loadMutant('unit0', (src) => src.replace('if (live.unit0Binding !== saved.unit0Binding) {', 'if (false) {'));
  const unit0Drift = {
    activeUnit: GL_CONSTANTS.TEXTURE5,
    mutate(gl, o) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, o.texActive); },
  };
  const bUnit0 = runRestoreScenario(base.__restoreGLState, unit0Drift);
  const curUnit0 = runRestoreScenario(cur.__restoreGLState, unit0Drift);
  const mUnit0Res = runRestoreScenario(mUnit0.__restoreGLState, unit0Drift);
  assert.deepEqual(curUnit0.real, bUnit0.real, 'baseline sanity for unit0 mutant');
  assert.notDeepEqual(mUnit0Res.real.texturesByUnit, bUnit0.real.texturesByUnit, 'mutation caught: unit0 binding left wrong on mutant');

  // Mutant 3: skip caps always. Caught by realState parity.
  const mCaps = await loadMutant('caps', (src) => src.replace('if (liveCaps && liveCaps[key] === saved.caps[key]) continue;', 'if (true) continue;'));
  const capDrift = { mutate(gl) { gl.disable(gl.BLEND); gl.enable(gl.SCISSOR_TEST); } };
  const bCaps = runRestoreScenario(base.__restoreGLState, capDrift);
  const mCapsRes = runRestoreScenario(mCaps.__restoreGLState, capDrift);
  assert.notDeepEqual(mCapsRes.real.enabled, bCaps.real.enabled, 'mutation caught: caps left wrong on mutant');

  // Mutant 4: skip viewport replay. Caught by viewport count === 1 assertion.
  const mVp = await loadMutant('vp', (src) => src.replace("if (saved.viewport) {\n    callIf(gl, 'viewport'", "if (false && saved.viewport) {\n    callIf(gl, 'viewport'"));
  const mVpRes = runRestoreScenario(mVp.__restoreGLState, {});
  assert.equal(mVpRes.counts.viewport || 0, 0, 'mutation caught: viewport call skipped by mutant whereas guard asserts === 1');
});

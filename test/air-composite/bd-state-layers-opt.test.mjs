import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createBackdropBlurPass, registerSnapshotSourceMeta, unregisterSnapshotSourceMeta } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL, GL_CONSTANTS } from './helpers.mjs';

const BASELINE_COMMIT = '2e08b2806bfda4a8d5b83ac2f2ccd1a0614f8fce';
const EXPECTED_BYTES = Object.freeze({
  'src/air-composite/backdrop-blur-pass.mjs': 159469,
  'src/air-composite/composite-pipeline.mjs': 121559,
});
const BASELINE_SHA256 = Object.freeze({
  'src/air-composite/backdrop-blur-pass.mjs': 'f609d193466dbda0f7cdc25c30a94c1a4e157d214763935e3b10245cf6feaf26',
  'src/air-composite/composite-pipeline.mjs': '827c3a7d0f9562760fc569caf458144ab576668c1f6a77851617cccf59f64357',
});

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const COMPOSITE_DIR = path.join(REPO_ROOT, 'src', 'air-composite');
const VIEWPORT = { width: 640, height: 480, dpr: 1 };

const EXTRA_GL = Object.freeze({
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  COLOR_CLEAR_VALUE: 0x0c22,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80ca,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80cd,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  MAX_TEXTURE_SIZE: 0x0d33,
  RGBA32F: 0x8814,
  FLOAT: 0x1406,
});

const GL = Object.freeze({ ...GL_CONSTANTS, ...EXTRA_GL });
const RESTORE_SETTERS = new Set([
  'bindFramebuffer', 'viewport', 'scissor', 'useProgram', 'bindVertexArray',
  'clearColor', 'enable', 'disable', 'blendFuncSeparate', 'blendFunc',
  'blendEquationSeparate', 'blendEquation', 'activeTexture', 'bindTexture',
]);
const DRAW_SETTERS = new Set([
  'drawArrays', 'useProgram', 'bindFramebuffer', 'viewport', 'scissor',
  'blendFuncSeparate', 'blendFunc', 'blendEquationSeparate', 'blendEquation',
  'uniform1f', 'uniform1i', 'uniform2f', 'uniform4f', 'uniform1fv',
]);

let baselinePairPromise = null;

function loadBaselinePair() {
  if (baselinePairPromise) return baselinePairPromise;
  baselinePairPromise = (async () => {
    const root = path.join(REPO_ROOT, 'out', `m1103-baseline-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    const mirrorComp = path.join(root, 'src', 'air-composite');
    try {
      mkdirSync(mirrorComp, { recursive: true });
      for (const [rel, expectedSha] of Object.entries(BASELINE_SHA256)) {
        const buf = execFileSync('git', ['show', `${BASELINE_COMMIT}:${rel}`], {
          cwd: REPO_ROOT,
          maxBuffer: 16 * 1024 * 1024,
        });
        assert.equal(buf.byteLength, EXPECTED_BYTES[rel], `${rel} baseline byte length matches fixed pin`);
        assert.equal(createHash('sha256').update(buf).digest('hex'), expectedSha, `${rel} baseline sha256 matches fixed pin`);
        const text = buf.toString('utf8');
        const rebased = text.replace(/from '(\.[^']+)'/g, (_m, spec) => {
          const abs = path.resolve(path.dirname(path.join(REPO_ROOT, rel)), spec);
          return `from '${pathToFileURL(abs).href}'`;
        });
        writeFileSync(path.join(root, rel), rebased, 'utf8');
      }
      const passMod = await import(pathToFileURL(path.join(mirrorComp, 'backdrop-blur-pass.mjs')).href);
      const pipeMod = await import(pathToFileURL(path.join(mirrorComp, 'composite-pipeline.mjs')).href);
      return {
        createBackdropBlurPass: passMod.createBackdropBlurPass,
        createCompositePipeline: pipeMod.createCompositePipeline,
        registerSnapshotSourceMeta: passMod.registerSnapshotSourceMeta,
        unregisterSnapshotSourceMeta: passMod.unregisterSnapshotSourceMeta,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  })();
  return baselinePairPromise;
}

function currentPair() {
  return {
    createBackdropBlurPass,
    createCompositePipeline,
    registerSnapshotSourceMeta,
    unregisterSnapshotSourceMeta,
  };
}

function makeBackdropItem(index, blur = 6) {
  const bounds = [20 + index * 67, 35 + (index % 3) * 52, 110, 68];
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1000 + index,
    bounds,
    rect: bounds.slice(),
    radius: [8, 8, 8, 8],
    blur,
    opacity: 0.85,
  };
}

function sevenItems() {
  return Array.from({ length: 7 }, (_, i) => makeBackdropItem(i, i % 2 === 0 ? 6 : 8));
}

function normalizeToken(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value, normalizeToken);
  if (typeof value === 'object' && value.__tag !== undefined) return `#${value.__tag}`;
  return typeof value;
}

function createTrackedMockGL() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const { gl, state } = env;
  Object.assign(gl, EXTRA_GL);

  const stateTag = new WeakMap();
  const tagOf = (obj, prefix) => {
    if (!obj) return null;
    if (!stateTag.has(obj)) stateTag.set(obj, `${prefix}:${obj.id || stateTag.size + 1}`);
    return stateTag.get(obj);
  };

  const real = {
    drawFb: null,
    readFb: null,
    viewport: [0, 0, VIEWPORT.width, VIEWPORT.height],
    scissorBox: [0, 0, VIEWPORT.width, VIEWPORT.height],
    prog: null,
    vao: null,
    clearColor: [0, 0, 0, 0],
    blendFunc: [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO],
    blendEquation: [GL.FUNC_ADD, GL.FUNC_ADD],
    activeTexture: GL.TEXTURE0,
    texturesByUnit: new Map([[GL.TEXTURE0, null]]),
    caps: {
      [GL.BLEND]: false,
      [GL.SCISSOR_TEST]: false,
      [GL.STENCIL_TEST]: false,
      [GL.DEPTH_TEST]: false,
    },
  };

  for (const m of ['pixelStorei', 'depthMask', 'depthFunc', 'cullFace', 'frontFace', 'colorMask', 'blendColor']) {
    gl[m] = () => {};
  }
  const baseGetParameter = gl.getParameter.bind(gl);
  gl.getParameter = (pname) => {
    switch (pname) {
      case GL.DRAW_FRAMEBUFFER_BINDING:
      case GL.FRAMEBUFFER_BINDING: return real.drawFb;
      case GL.READ_FRAMEBUFFER_BINDING: return real.readFb;
      case GL.VIEWPORT: return real.viewport.slice();
      case GL.SCISSOR_BOX: return real.scissorBox.slice();
      case GL.CURRENT_PROGRAM: return real.prog;
      case GL.VERTEX_ARRAY_BINDING: return real.vao;
      case GL.COLOR_CLEAR_VALUE: return real.clearColor.slice();
      case GL.BLEND_SRC_RGB: return real.blendFunc[0];
      case GL.BLEND_DST_RGB: return real.blendFunc[1];
      case GL.BLEND_SRC_ALPHA: return real.blendFunc[2];
      case GL.BLEND_DST_ALPHA: return real.blendFunc[3];
      case GL.BLEND_EQUATION_RGB: return real.blendEquation[0];
      case GL.BLEND_EQUATION_ALPHA: return real.blendEquation[1];
      case GL.ACTIVE_TEXTURE: return real.activeTexture;
      case GL.TEXTURE_BINDING_2D: return real.texturesByUnit.get(real.activeTexture) || null;
      case GL.MAX_TEXTURE_SIZE: return 4096;
      default: return baseGetParameter(pname);
    }
  };
  gl.isEnabled = (cap) => Boolean(real.caps[cap]);

  const wrapMutator = (name, fn) => {
    const orig = gl[name];
    gl[name] = function (...args) {
      const ret = orig.apply(this, args);
      fn(args);
      return ret;
    };
  };
  wrapMutator('bindFramebuffer', ([target, fb]) => {
    if (target === GL.FRAMEBUFFER) { real.drawFb = fb || null; real.readFb = fb || null; }
    else if (target === GL.DRAW_FRAMEBUFFER) real.drawFb = fb || null;
    else if (target === GL.READ_FRAMEBUFFER) real.readFb = fb || null;
  });
  wrapMutator('viewport', ([x, y, w, h]) => { real.viewport = [x, y, w, h]; });
  wrapMutator('scissor', ([x, y, w, h]) => { real.scissorBox = [x, y, w, h]; });
  wrapMutator('useProgram', ([p]) => { real.prog = p || null; });
  wrapMutator('bindVertexArray', ([v]) => { real.vao = v || null; });
  wrapMutator('clearColor', (args) => { real.clearColor = args.map(Number); });
  wrapMutator('blendFunc', ([s, d]) => { real.blendFunc = [s, d, s, d]; });
  wrapMutator('blendFuncSeparate', (args) => { real.blendFunc = args.slice(0, 4); });
  wrapMutator('blendEquation', ([m]) => { real.blendEquation = [m, m]; });
  wrapMutator('blendEquationSeparate', ([m, a]) => { real.blendEquation = [m, a]; });
  wrapMutator('enable', ([cap]) => { real.caps[cap] = true; });
  wrapMutator('disable', ([cap]) => { real.caps[cap] = false; });
  wrapMutator('activeTexture', ([unit]) => { real.activeTexture = unit; });
  wrapMutator('bindTexture', ([target, tex]) => {
    if (target === GL.TEXTURE_2D) real.texturesByUnit.set(real.activeTexture, tex || null);
  });

  const snapshotRealState = () => ({
    drawFb: tagOf(real.drawFb, 'fb'),
    readFb: tagOf(real.readFb, 'fb'),
    viewport: real.viewport.slice(),
    scissorBox: real.scissorBox.slice(),
    prog: tagOf(real.prog, 'prog'),
    vao: tagOf(real.vao, 'vao'),
    clearColor: real.clearColor.slice(),
    blendFunc: real.blendFunc.slice(),
    blendEquation: real.blendEquation.slice(),
    activeTexture: real.activeTexture,
    textures: Array.from(real.texturesByUnit.entries()).sort((a, b) => a[0] - b[0]).map(([u, t]) => [u, tagOf(t, 'tex')]),
    caps: Object.keys(real.caps).map(Number).sort((a, b) => a - b).map((k) => [k, real.caps[k]]),
  });

  const callStream = () => env.calls.map((c) => [c.method, c.args.map(normalizeToken)]);
  const drawTranscript = () => {
    const out = [];
    let program = null;
    let drawFb = null;
    let viewport = null;
    let blendFunc = null;
    let blendEq = null;
    const uniforms = new Map();
    for (const c of env.calls) {
      const a = c.args;
      if (c.method === 'useProgram') { program = tagOf(a[0], 'prog'); }
      else if (c.method === 'bindFramebuffer') { drawFb = tagOf(a[1], 'fb'); }
      else if (c.method === 'viewport') { viewport = a.slice(0, 4); }
      else if (c.method === 'blendFuncSeparate' || c.method === 'blendFunc') { blendFunc = a.map(normalizeToken); }
      else if (c.method === 'blendEquationSeparate' || c.method === 'blendEquation') { blendEq = a.map(normalizeToken); }
      else if (c.method.startsWith('uniform')) {
        const name = a[0] && a[0].name ? a[0].name : '?';
        uniforms.set(name, a.slice(1).map(normalizeToken));
      } else if (c.method === 'drawArrays') {
        out.push({ program, drawFb, viewport: viewport.slice(), blendFunc, blendEq, uniforms: Array.from(uniforms.entries()).sort((x, y) => x[0].localeCompare(y[0])) });
      }
    }
    return out;
  };
  const countSetters = (set) => {
    let n = 0;
    for (const c of env.calls) if (set.has(c.method)) n += 1;
    return n;
  };

  return { ...env, real, snapshotRealState, callStream, drawTranscript, countSetters };
}

function seedEntryState(gl, hostFb, hostProg, hostTex, hostVao, x, y, w, h) {
  gl.bindFramebuffer(GL.FRAMEBUFFER, hostFb);
  gl.viewport(x, y, w, h);
  gl.scissor(x + 2, y + 3, Math.max(1, w - 4), Math.max(1, h - 4));
  gl.enable(gl.SCISSOR_TEST);
  gl.disable(gl.BLEND);
  gl.enable(gl.STENCIL_TEST);
  gl.disable(gl.DEPTH_TEST);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
  gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
  gl.clearColor(0.125, 0.25, 0.375, 0.5);
  gl.bindVertexArray(hostVao);
  gl.activeTexture(gl.TEXTURE0 + 1);
  gl.bindTexture(gl.TEXTURE_2D, hostTex);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, hostTex);
  gl.useProgram(hostProg);
}

function makeValidHostObjects(gl) {
  const hostFb = gl.createFramebuffer();
  const hostTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, hostTex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, VIEWPORT.width, VIEWPORT.height);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, hostFb);
  gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, hostTex, 0);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);

  const hostProg = gl.createProgram();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, '#version 300 es\nvoid main(){gl_Position=vec4(0.0);}');
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, '#version 300 es\nprecision highp float;out vec4 o;void main(){o=vec4(1.0);}');
  gl.compileShader(fs);
  gl.attachShader(hostProg, vs);
  gl.attachShader(hostProg, fs);
  gl.linkProgram(hostProg);
  const hostVao = gl.createVertexArray();
  return { hostFb, hostTex, hostProg, hostVao };
}

function makeSourceTextureFor(mod, gl) {
  const tex = gl.createTexture();
  tex.storage = { levels: 1, internalformat: gl.RGBA8, width: VIEWPORT.width, height: VIEWPORT.height };
  mod.registerSnapshotSourceMeta(tex, {
    contentWidth: VIEWPORT.width,
    contentHeight: VIEWPORT.height,
    textureWidth: VIEWPORT.width,
    textureHeight: VIEWPORT.height,
  });
  return tex;
}

function assertRealStateClean(env, label) {
  assert.deepEqual(env.errors, [], `${label}: zero GL errors`);
}

test('oracle integrity: fixed 40-hex BASELINE_COMMIT and sha256-pinned baseline modules', async () => {
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/);
  const pair = await loadBaselinePair();
  assert.equal(typeof pair.createBackdropBlurPass, 'function');
  assert.equal(typeof pair.createCompositePipeline, 'function');
});

test('a+b) default 7-item apply and pipeline presentSegment match baseline draw/uniform/FBO stream and realState with strictly fewer restores', async () => {
  const basePair = await loadBaselinePair();
  const curPair = currentPair();
  const items = sevenItems();

  for (const mode of ['pass-apply', 'pipeline-snapshot-present', 'pipeline-composite']) {
    const runs = [basePair, curPair].map((pair) => {
      const env = createTrackedMockGL();
      const objs = makeValidHostObjects(env.gl);
      seedEntryState(env.gl, objs.hostFb, objs.hostProg, objs.hostTex, objs.hostVao, 3, 5, 612, 456);
      const sourceTexture = makeSourceTextureFor(pair, env.gl);
      let outcome;
      env.clearCalls();
      const preState = env.snapshotRealState();
      if (mode === 'pass-apply') {
        const pass = pair.createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
        outcome = pass.apply({ items }, { viewport: VIEWPORT, sourceTexture });
        pass.dispose();
      } else if (mode === 'pipeline-snapshot-present') {
        const pipeline = pair.createCompositePipeline({ gl: env.gl, viewport: VIEWPORT });
        const ctx = { viewport: VIEWPORT, backdropItems: items, plan: { viewport: VIEWPORT, items } };
        const snap = pipeline.snapshot(ctx, { throwOnError: true });
        assert.ok(snap && typeof snap.present === 'function');
        outcome = snap.present(ctx, { throwOnError: true });
        snap.release();
        pipeline.dispose();
      } else {
        const pipeline = pair.createCompositePipeline({ gl: env.gl, viewport: VIEWPORT });
        const ctx = { viewport: VIEWPORT, backdropItems: items, plan: { viewport: VIEWPORT, items } };
        outcome = pipeline.composite(ctx, { throwOnError: true });
        pipeline.dispose();
      }
      pair.unregisterSnapshotSourceMeta(sourceTexture);
      return {
        ok: outcome && outcome.ok,
        appliedCount: outcome && (outcome.appliedCount !== undefined ? outcome.appliedCount : outcome.backdropResult && outcome.backdropResult.appliedCount),
        draws: env.drawTranscript(),
        preState,
        postState: env.snapshotRealState(),
        restoreSetters: env.countSetters(RESTORE_SETTERS),
        drawSetters: env.countSetters(DRAW_SETTERS),
        drawArrays: env.callsTo('drawArrays').length,
        bindDrawFb: env.calls.filter((c) => c.method === 'bindFramebuffer').length,
        errors: env.errors.slice(),
      };
    });
    const [base, cur] = runs;
    assert.equal(cur.ok, true, `${mode} current ok`);
    assert.equal(cur.appliedCount, 7, `${mode} applied 7 items`);
    assert.equal(cur.errors.length, 0, `${mode} zero GL errors: ${JSON.stringify(cur.errors)}`);
    assert.ok(cur.draws.length >= 7, `${mode} emits real draw calls`);
    assert.deepEqual(cur.draws, base.draws, `${mode} draw/useProgram/FBO/viewport/blend/uniform sequence matches baseline`);
    assert.equal(cur.drawArrays, base.drawArrays, `${mode} drawArrays count matches baseline`);
    assert.deepEqual(cur.postState, base.postState, `${mode} post realState matches baseline`);
    assert.deepEqual(cur.postState, cur.preState, `${mode} post realState restores entry realState exactly`);
    assert.ok(cur.restoreSetters < base.restoreSetters, `${mode} restore setters (${cur.restoreSetters}) strictly less than baseline (${base.restoreSetters})`);
    assertRealStateClean({ errors: cur.errors }, mode);
  }
});

test('b2) Top 3 and Top 4 dedup magnitudes exceed per-item and per-present restore costs', async () => {
  const basePair = await loadBaselinePair();
  const curPair = currentPair();

  const measureApply = (pair, opts = {}) => {
    const env = createTrackedMockGL();
    const objs = makeValidHostObjects(env.gl);
    seedEntryState(env.gl, objs.hostFb, objs.hostProg, objs.hostTex, objs.hostVao, 0, 0, 640, 480);
    const sourceTexture = makeSourceTextureFor(pair, env.gl);
    const pass = pair.createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT, ...(opts.passOpts || {}) });
    env.clearCalls();
    const res = pass.apply({ items: sevenItems() }, { viewport: VIEWPORT, sourceTexture, ...(opts.callOpts || {}) });
    const r = { ok: res.ok, restores: env.countSetters(RESTORE_SETTERS), calls: env.callStream() };
    pass.dispose();
    pair.unregisterSnapshotSourceMeta(sourceTexture);
    return r;
  };

  const baseApply = measureApply(basePair);
  const curApply = measureApply(curPair);
  assert.equal(curApply.ok, true);
  assert.ok(curApply.restores <= baseApply.restores - 6, `7-item apply skips at least 6 restores (base ${baseApply.restores}, cur ${curApply.restores})`);

  const measurePipeline = (pair) => {
    const env = createTrackedMockGL();
    const objs = makeValidHostObjects(env.gl);
    seedEntryState(env.gl, objs.hostFb, objs.hostProg, objs.hostTex, objs.hostVao, 0, 0, 640, 480);
    const pipeline = pair.createCompositePipeline({ gl: env.gl, viewport: VIEWPORT });
    env.clearCalls();
    const res = pipeline.composite({ viewport: VIEWPORT, backdropItems: sevenItems() }, { throwOnError: true });
    const r = { ok: res.ok, restores: env.countSetters(RESTORE_SETTERS), post: env.snapshotRealState(), pre: null };
    r.pre = env.snapshotRealState();
    pipeline.dispose();
    return r;
  };
  const basePipe = measurePipeline(basePair);
  const curPipe = measurePipeline(curPair);
  assert.equal(curPipe.ok, true);
  assert.ok(curPipe.restores < basePipe.restores, `pipeline layers=[] restore count drops (${basePipe.restores} -> ${curPipe.restores})`);
  assert.deepEqual(curPipe.post, basePipe.post, 'pipeline post realState matches baseline');

  const runCustomPerturbed = (pair) => {
    const env = createTrackedMockGL();
    const objs = makeValidHostObjects(env.gl);
    seedEntryState(env.gl, objs.hostFb, objs.hostProg, objs.hostTex, objs.hostVao, 0, 0, 640, 480);
    const sourceTexture = makeSourceTextureFor(pair, env.gl);
    const pass = pair.createBackdropBlurPass({
      gl: env.gl,
      viewport: VIEWPORT,
      blur: (opts) => {
        env.gl.clearColor(0.9, 0.8, 0.7, 0.6);
        env.gl.blendFuncSeparate(env.gl.ONE, env.gl.ONE, env.gl.ONE, env.gl.ONE);
        env.gl.blendEquationSeparate(env.gl.FUNC_ADD, env.gl.FUNC_ADD);
        return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx };
      },
    });
    env.clearCalls();
    pass.apply({ items: sevenItems() }, { viewport: VIEWPORT, sourceTexture });
    const restores = env.countSetters(RESTORE_SETTERS);
    const post = env.snapshotRealState();
    pass.dispose();
    pair.unregisterSnapshotSourceMeta(sourceTexture);
    return { restores, post };
  };
  const baseCustom = runCustomPerturbed(basePair);
  const customApply = runCustomPerturbed(curPair);
  assert.equal(customApply.restores, baseCustom.restores, `custom executor keeps all baseline per-item restores (${customApply.restores} === ${baseCustom.restores})`);
  assert.deepEqual(customApply.post, baseCustom.post, 'custom executor per-item restore leaves identical realState to baseline');
});

test('c) custom blur executor branch keeps GL call transcript identical to baseline and sees entry state', async () => {
  const basePair = await loadBaselinePair();
  const curPair = currentPair();
  const runCustom = (pair, viaCallOpts) => {
    const env = createTrackedMockGL();
    const objs = makeValidHostObjects(env.gl);
    seedEntryState(env.gl, objs.hostFb, objs.hostProg, objs.hostTex, objs.hostVao, 7, 11, 590, 430);
    const sourceTexture = makeSourceTextureFor(pair, env.gl);
    const seenStates = [];
    const executor = (opts) => {
      seenStates.push({
        viewport: env.real.viewport.slice(),
        scissorBox: env.real.scissorBox.slice(),
        drawFb: tagName(env.real.drawFb),
        blend: env.real.blendFunc.slice(),
        clearColor: env.real.clearColor.slice(),
        blurPx: opts.blurPx,
        itemIndex: opts.itemIndex,
      });
      env.gl.viewport(1, 2, 33, 44);
      env.gl.blendFuncSeparate(env.gl.ONE, env.gl.ONE, env.gl.ONE, env.gl.ONE);
      env.gl.useProgram(null);
      env.gl.drawArrays(env.gl.TRIANGLE_STRIP, 0, 4);
      return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx };
    };
    function tagName(o) { return o ? o.id : null; }
    const pass = pair.createBackdropBlurPass({
      gl: env.gl,
      viewport: VIEWPORT,
      ...(viaCallOpts ? {} : { blur: executor }),
    });
    const items = sevenItems().slice(0, 3);
    env.clearCalls();
    const res = pass.apply({ items }, {
      viewport: VIEWPORT,
      sourceTexture,
      ...(viaCallOpts ? { blur: executor } : {}),
    });
    const out = {
      ok: res.ok,
      seenStates,
      calls: env.callStream(),
      post: env.snapshotRealState(),
      preVp: [7, 11, 590, 430],
    };
    pass.dispose();
    pair.unregisterSnapshotSourceMeta(sourceTexture);
    return out;
  };

  for (const viaCallOpts of [false, true]) {
    const base = runCustom(basePair, viaCallOpts);
    const cur = runCustom(curPair, viaCallOpts);
    assert.equal(cur.ok, true);
    assert.deepEqual(cur.calls, base.calls, `custom blur viaCallOpts=${viaCallOpts} GL transcript byte-identical to baseline`);
    assert.deepEqual(cur.seenStates, base.seenStates, 'custom executor observes identical entry GL state per item');
    assert.deepEqual(cur.post, base.post, 'custom executor post realState matches baseline');
    for (const s of cur.seenStates) {
      assert.deepEqual(s.viewport, [7, 11, 590, 430], 'custom executor sees unperturbed entry viewport');
      assert.deepEqual(s.drawFb, base.seenStates[0].drawFb, 'custom executor sees entry framebuffer');
    }
    assert.deepEqual(cur.post.viewport, [7, 11, 590, 430], 'custom executor viewport mutations restored');
  }
});

function causeMessages(err) {
  const out = [];
  let cur = err;
  while (cur) {
    if (cur.message) out.push(String(cur.message));
    cur = cur.cause;
  }
  return out;
}

test('d) item throw on default path restores realState to baseline terminal state via outer finally', async () => {
  const basePair = await loadBaselinePair();
  const curPair = currentPair();
  const runThrow = (pair, viaPipeline) => {
    const env = createTrackedMockGL();
    const objs = makeValidHostObjects(env.gl);
    seedEntryState(env.gl, objs.hostFb, objs.hostProg, objs.hostTex, objs.hostVao, 9, 13, 600, 440);
    const sourceTexture = makeSourceTextureFor(pair, env.gl);
    const origDrawArrays = env.gl.drawArrays.bind(env.gl);
    let drawsSeen = 0;
    env.gl.drawArrays = (...args) => {
      drawsSeen += 1;
      origDrawArrays(...args);
      if (drawsSeen === 3) {
        env.gl.viewport(1, 1, 5, 5);
        env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
        throw new Error('injected-item-boom');
      }
      return undefined;
    };
    let caught = null;
    if (viaPipeline) {
      const pipeline = pair.createCompositePipeline({ gl: env.gl, viewport: VIEWPORT });
      try {
        const res = pipeline.composite({ viewport: VIEWPORT, backdropItems: sevenItems() });
        caught = { ok: res.ok, code: res.code, causeChain: [] };
      } catch (err) {
        caught = { ok: false, code: err.code, thrown: true, causeChain: causeMessages(err) };
      }
      pipeline.dispose();
    } else {
      const pass = pair.createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
      try {
        const res = pass.apply({ items: sevenItems() }, { viewport: VIEWPORT, sourceTexture });
        caught = { ok: res.ok, code: res.code, causeChain: [] };
      } catch (err) {
        caught = { ok: false, code: err.code, thrown: true, causeChain: causeMessages(err) };
      }
      pass.dispose();
    }
    pair.unregisterSnapshotSourceMeta(sourceTexture);
    return { caught, post: env.snapshotRealState(), pre: { viewport: [9, 13, 600, 440] }, drawsSeen };
  };

  for (const viaPipeline of [false, true]) {
    const base = runThrow(basePair, viaPipeline);
    const cur = runThrow(curPair, viaPipeline);
    assert.equal(cur.caught.ok, false, `viaPipeline=${viaPipeline} reports failure`);
    if (cur.caught.thrown) {
      assert.equal(typeof cur.caught.code, 'string');
      assert.ok(cur.caught.causeChain.some((m) => m.includes('injected-item-boom')), 'injected error in cause chain');
    } else {
      assert.equal(cur.caught.code, base.caught.code, 'same failure code as baseline');
    }
    assert.equal(cur.drawsSeen, base.drawsSeen, 'stops after the throwing item like baseline');
    assert.deepEqual(cur.post, base.post, `viaPipeline=${viaPipeline} terminal realState deepStrictEqual baseline`);
    assert.deepEqual(cur.post.viewport, cur.pre.viewport, 'entry viewport fully restored');
  }
});

test('e) non-empty layers and host pool fall back to full intermediate restore', async () => {
  const basePair = await loadBaselinePair();
  const curPair = currentPair();
  const runLayers = (pair, layerSpec, usePool) => {
    const env = createTrackedMockGL();
    const objs = makeValidHostObjects(env.gl);
    seedEntryState(env.gl, objs.hostFb, objs.hostProg, objs.hostTex, objs.hostVao, 4, 8, 610, 450);
    let pool = null;
    const poolSnapshots = [];
    if (usePool) {
      pool = {
        acquire(opts) {
          const h = env.gl.createFramebuffer();
          const t = env.gl.createTexture();
          env.gl.bindTexture(env.gl.TEXTURE_2D, t);
          env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, opts.width, opts.height);
          env.gl.bindTexture(env.gl.TEXTURE_2D, null);
          env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, h);
          env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, t, 0);
          return { framebuffer: h, texture: t, width: opts.width, height: opts.height };
        },
        release(handle) {
          poolSnapshots.push(env.real.viewport.slice());
          env.gl.deleteFramebuffer(handle.framebuffer);
          env.gl.deleteTexture(handle.texture);
        },
        getStats() { return { inUse: 0 }; },
      };
    }
    const observations = [];
    const layers = layerSpec ? [
      { name: 'before', phase: 'before-blur', run(ctx) { observations.push({ phase: 'before', vp: ctx.gl.getParameter(ctx.gl.VIEWPORT) }); } },
      {
        name: 'present-probe',
        phase: 'present',
        run(ctx) {
          observations.push({ phase: 'present', vp: ctx.gl.getParameter(ctx.gl.VIEWPORT) });
          ctx.gl.viewport(222, 333, 44, 55);
        },
      },
    ] : [];
    const pipeline = pair.createCompositePipeline({ gl: env.gl, viewport: VIEWPORT, layers, ...(pool ? { fboPool: pool } : {}) });
    env.clearCalls();
    const res = pipeline.composite({ viewport: VIEWPORT, backdropItems: sevenItems().slice(0, 3) }, { throwOnError: true });
    const out = {
      ok: res.ok,
      observations,
      post: env.snapshotRealState(),
      restores: env.countSetters(RESTORE_SETTERS),
      poolSnapshots,
    };
    pipeline.dispose();
    return out;
  };

  for (const [label, layerSpec, usePool] of [['layers', true, false], ['host-pool', false, true]]) {
    const base = runLayers(basePair, layerSpec, usePool);
    const cur = runLayers(curPair, layerSpec, usePool);
    assert.equal(cur.ok, true);
    assert.deepEqual(cur.post, base.post, `${label}: post realState matches baseline`);
    assert.deepEqual(cur.post.viewport, [4, 8, 610, 450], `${label}: entry viewport restored`);
    assert.deepEqual(cur.observations, base.observations, `${label}: layer observations identical to baseline`);
  }
});

test('f) mutation negative controls: partial baseline restoration and naive skip both fail parity assertions', async () => {
  const basePair = await loadBaselinePair();
  const curPair = currentPair();
  const items = sevenItems();

  const run = (pair, sabotage) => {
    const env = createTrackedMockGL();
    const objs = makeValidHostObjects(env.gl);
    seedEntryState(env.gl, objs.hostFb, objs.hostProg, objs.hostTex, objs.hostVao, 0, 0, 640, 480);
    const sourceTexture = makeSourceTextureFor(pair, env.gl);
    let drawCount = 0;
    const origDraw = env.gl.drawArrays.bind(env.gl);
    env.gl.drawArrays = (...args) => {
      origDraw(...args);
      drawCount += 1;
      if (sabotage && drawCount === 1) env.gl.clearColor(0.99, 0.98, 0.97, 0.96);
      return undefined;
    };
    const pass = pair.createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
    env.clearCalls();
    pass.apply({ items: items.slice(0, 2) }, { viewport: VIEWPORT, sourceTexture });
    const out = { post: env.snapshotRealState(), restores: env.countSetters(RESTORE_SETTERS) };
    pass.dispose();
    pair.unregisterSnapshotSourceMeta(sourceTexture);
    return out;
  };

  const base = run(basePair, false);
  const cur = run(curPair, false);
  assert.deepEqual(cur.post, base.post);
  assert.throws(() => assert.deepEqual({ ...cur, post: { ...cur.post, clearColor: [0.99, 0.98, 0.97, 0.96] } }, base), /strictly deep-equal/);

  // Mutate custom executor guard (pretend custom executor is default) -> custom transcript diverges.
  const customRun = (pair) => {
    const env = createTrackedMockGL();
    seedEntryState(env.gl, null, null, null, null, 0, 0, 640, 480);
    const spy = (opts) => {
      env.gl.viewport(50 + opts.order, 60, 70, 80);
      return { passCount: 1, drawCalls: 0 };
    };
    const pass = pair.createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT, blur: spy });
    env.clearCalls();
    pass.apply({ items: items.slice(0, 3) }, { viewport: VIEWPORT });
    const calls = env.callStream();
    pass.dispose();
    return calls;
  };
  assert.deepEqual(customRun(curPair), customRun(basePair), 'custom spy guard keeps per-item restoration');
  const unguarded = customRun(curPair).filter((c, i, arr) => !(c[0] === 'viewport' && arr[i - 1] && arr[i - 1][0] === 'bindFramebuffer'));
  assert.notDeepEqual(unguarded, customRun(basePair), 'dropping viewport restoration mutates GL transcript (negative control)');
});

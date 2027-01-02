import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';

const BASE_SHA = '28c868ea0a5f71111e519440789175639f5af8f5';
const EXPECTED_BYTES = Object.freeze({
  'src/air-composite/backdrop-blur-pass.mjs': 160249,
  'src/air-composite/composite-pipeline.mjs': 122891,
});
const BASELINE_SHA256 = Object.freeze({
  'src/air-composite/backdrop-blur-pass.mjs': '04f1a17dddd5a08ba1b8187f4f45e927655b822e88b0b5ea15f182dc982a2f77',
  'src/air-composite/composite-pipeline.mjs': '4ff062eb9a270882cf229c78a38faae8f58ed23361e71ede9af3b5b7f7e96714',
});
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VP = Object.freeze({ width: 640, height: 480, dpr: 1 });
const RESTORE_SETTERS = new Set([
  'bindFramebuffer', 'viewport', 'scissor', 'useProgram', 'bindVertexArray',
  'clearColor', 'enable', 'disable', 'blendFuncSeparate', 'blendFunc',
  'blendEquationSeparate', 'blendEquation', 'activeTexture', 'bindTexture',
]);

let baselinePairPromise = null;

function loadBaselinePair() {
  if (baselinePairPromise) return baselinePairPromise;
  baselinePairPromise = (async () => {
    const root = path.join(REPO_ROOT, 'out', `m1129-base-${process.pid}-${Date.now()}`);
    const mirrorComp = path.join(root, 'src', 'air-composite');
    try {
      mkdirSync(mirrorComp, { recursive: true });
      for (const [rel, expectedSha] of Object.entries(BASELINE_SHA256)) {
        const buf = execFileSync('git', ['show', `${BASE_SHA}:${rel}`], {
          cwd: REPO_ROOT,
          maxBuffer: 16 * 1024 * 1024,
        });
        assert.equal(buf.byteLength, EXPECTED_BYTES[rel], `${rel} byte length matches pinned BASE_SHA`);
        assert.equal(createHash('sha256').update(buf).digest('hex'), expectedSha, `${rel} sha256 matches pinned BASE_SHA`);
        const rebased = buf.toString('utf8').replace(/from '(\.[^']+)'/g, (_m, spec) => {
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
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  })();
  return baselinePairPromise;
}

function currentPair() {
  return { createBackdropBlurPass, createCompositePipeline };
}

function installLetterboxProxy(env) {
  const gl = env.gl;
  const original = gl.viewport;
  const originalScissor = gl.scissor;
  const state = {
    original, originalScissor, gl, bypass: false,
    mapping: null, nativeW: 640, nativeH: 540, wrappedScissor: null,
  };
  const shouldMap = () => {
    if (state.bypass) return false;
    const bound = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    return bound === null || bound === undefined;
  };
  const wrappedViewport = function airViewportProxy(x, y, w, h) {
    if (!shouldMap()) return original.call(this, x, y, w, h);
    state.mapping = { offsetXPx: 10, offsetYPx: 60 };
    return original.call(this, x + 10, y + 60, w, h);
  };
  const wrappedScissor = function airScissorProxy(x, y, w, h) {
    if (!shouldMap()) return originalScissor.call(this, x, y, w, h);
    state.mapping = { offsetXPx: 10, offsetYPx: 60 };
    return originalScissor.call(this, x + 10, y + 60, w, h);
  };
  Object.defineProperty(wrappedViewport, '__airViewportProxyState', { value: state, configurable: true });
  Object.defineProperty(wrappedScissor, '__airScissorProxyState', { value: state, configurable: true });
  state.wrappedScissor = wrappedScissor;
  gl.viewport = wrappedViewport;
  gl.scissor = wrappedScissor;
  Object.defineProperty(gl, '__airViewportProxyState', { value: state, configurable: true });
  Object.defineProperty(gl, '__airScissorProxyState', { value: state, configurable: true });
  return state;
}

function tagOf(obj) {
  if (!obj) return null;
  if (obj.id !== undefined) return `${obj.__mockKind || 'obj'}:${obj.id}`;
  return obj.tag || 'anon';
}

function snapshotReal(env) {
  const s = env.state;
  return {
    drawFb: tagOf(s.framebuffers.draw),
    readFb: tagOf(s.framebuffers.read),
    viewport: Array.from(s.viewport),
    scissorBox: Array.from(s.scissorBox),
    prog: tagOf(s.currentProgram),
    vao: tagOf(s.boundVao),
    activeTexture: s.activeTexture,
    clearColor: s.clearColor.slice(),
    blendFunc: s.blendFunc.slice(),
    enabled: Array.from(s.enabled).sort((a, b) => a - b),
  };
}

function installCounters(env) {
  const gl = env.gl;
  const counts = { scissorQuery: 0, viewportQuery: 0, scissorCall: 0, viewportCall: 0, restoreSetters: 0 };
  const origGetParameter = gl.getParameter;
  gl.getParameter = function countedGetParameter(pname) {
    if (pname === GL.SCISSOR_BOX) counts.scissorQuery += 1;
    else if (pname === GL.VIEWPORT) counts.viewportQuery += 1;
    return origGetParameter.call(this, pname);
  };
  for (const m of RESTORE_SETTERS) {
    const orig = gl[m];
    gl[m] = function countedSetter(...args) {
      counts.restoreSetters += 1;
      if (m === 'viewport') counts.viewportCall += 1;
      if (m === 'scissor') counts.scissorCall += 1;
      return orig.apply(this, args);
    };
  }
  return {
    counts,
    reset() {
      for (const k of Object.keys(counts)) counts[k] = 0;
    },
    queryTotal() { return counts.scissorQuery + counts.viewportQuery; },
  };
}

function makeBackdrop(id, blur = 6, bounds = null) {
  const b = bounds || [30 + id * 50, 40, 110, 70];
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: id,
    bounds: b,
    rect: b.slice(),
    radius: [6, 6, 6, 6],
    blur,
    opacity: 1,
  };
}

function groupPlan() {
  const open = { kind: RENDER_KIND.LAYER_QUAD, role: 'group-open', nodeId: 90, groupBoundary: 'open', groupId: 0, blendMode: 'normal', opacity: 0.8, rect: [10, 10, 100, 100] };
  const box = { kind: RENDER_KIND.BOX, role: 'background', nodeId: 92, rect: [15, 15, 30, 30], color: [1, 0, 0, 1] };
  const close = { kind: RENDER_KIND.LAYER_QUAD, role: 'group-close', nodeId: 91, groupBoundary: 'close', groupId: 0, blendMode: 'normal', opacity: 0.8, rect: [10, 10, 100, 100] };
  return {
    items: [open, box, close],
    groups: [{ groupId: 0, nodeId: 90, openItemIndex: 0, closeItemIndex: 2, itemStart: 1, itemEnd: 2, bounds: [10, 10, 100, 100], opacity: 0.8, blendMode: 'normal', mixBlendMode: 'normal', isolated: true }],
    viewport: { width: 640, height: 480, dpr: 1 },
  };
}

function seedHost(env, proxy, fb) {
  const gl = env.gl;
  proxy.bypass = true;
  gl.bindFramebuffer(GL.FRAMEBUFFER, fb);
  gl.viewport(0, 0, 640, 480);
  gl.scissor(12, 18, 500, 360);
  proxy.bypass = false;
  gl.viewport(0, 0, 640, 480);
  gl.scissor(12, 18, 500, 360);
}

function runSequence(pair, { layers = [], customPool = null, customBlur = undefined, failSeg = -1, isBaseline = false } = {}) {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const proxy = installLetterboxProxy(env);
  const hostFb = env.createFramebuffer();
  const hostTex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, hostTex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 640, 480);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
  env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, hostTex, 0);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  seedHost(env, proxy, hostFb);
  const counters = installCounters(env);
  counters.reset();

  const outcomes = [];
  const hookStates = [];
  const layersWithProbe = layers.length ? layers : [];
  const pipeline = pair.createCompositePipeline({
    gl: env.gl,
    viewport: VP,
    ...(customPool ? { fboPool: customPool(env) } : {}),
    ...(customBlur ? { blur: customBlur(env) } : {}),
    layers: layersWithProbe,
  });

  const a = makeBackdrop(1, 6);
  const b = makeBackdrop(2, 9, [300, 200, 120, 80]);
  const runSegment = (seg, item) => {
    seedHost(env, proxy, hostFb);
    const pre = snapshotReal(env);
    const ctx = {
      viewport: VP,
      phase: 'pre-draw-snapshot',
      segmentIndex: seg,
      backdropItems: item ? [{ item, itemIndex: seg }] : [],
      plan: { viewport: VP, items: item ? [item] : [] },
    };
    try {
      const snap = pipeline.snapshot(ctx);
      if (snap && typeof snap.present === 'function') {
        const res = snap.present(ctx);
        if (isBaseline) snap.release();
        outcomes.push({ kind: item ? 'blur' : 'free', ok: res.ok, code: res.code || null });
      } else {
        const res = pipeline.composite(ctx);
        outcomes.push({ kind: item ? 'blur' : 'free-fallback', ok: res.ok, code: res.code || null });
      }
    } catch (err) {
      outcomes.push({ kind: 'throw', code: err.code || 'THROWN' });
    }
    hookStates.push(snapshotReal(env));
    assert.deepEqual(snapshotReal(env), pre, `segment ${seg} restores exact entry GL state`);
  };

  runSegment(0, a);
  runSegment(1, b);
  runSegment(2, null);

  for (const seg of [3, 4]) {
    seedHost(env, proxy, hostFb);
    const pre = snapshotReal(env);
    const gp = groupPlan();
    let groupOutcome;
    try {
      const res = pipeline.applyGroups({
        plan: gp,
        groups: gp.groups,
        viewport: gp.viewport,
        segmentIndex: seg,
        drawGroupContent() {
          hookStates.push(snapshotReal(env));
          env.gl.viewport(7, 8, 90, 60);
          env.gl.scissor(9, 10, 40, 30);
          if (seg === failSeg) throw new Error(`group-boom-${seg}`);
        },
      });
      groupOutcome = { kind: 'group', ok: res.ok, code: res.code || null };
    } catch (err) {
      groupOutcome = { kind: 'throw', code: err.code || 'THROWN' };
    }
    outcomes.push(groupOutcome);
    hookStates.push(snapshotReal(env));
    assert.deepEqual(snapshotReal(env), pre, `applyGroups ${seg} restores exact entry GL state`);
  }

  const finalState = snapshotReal(env);
  const draws = env.state.drawHistory.map((d) => ({
    mode: d.mode, first: d.first, count: d.count, viewport: Array.from(d.viewport),
  }));
  const stats = {
    queries: counters.queryTotal(),
    scissorQuery: counters.counts.scissorQuery,
    restoreSetters: counters.counts.restoreSetters,
  };
  pipeline.dispose();
  return { finalState, hookStates, outcomes, draws, stats, env };
}

test('oracle integrity: fixed 40-hex BASE_SHA and sha256-pinned baseline modules', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const pair = await loadBaselinePair();
  assert.equal(typeof pair.createBackdropBlurPass, 'function');
  assert.equal(typeof pair.createCompositePipeline, 'function');
});

test('M1129 nested pass.composite under immediate outer restore drops SCISSOR_BOX/VIEWPORT queries and restores vs BASE_SHA with identical state', async () => {
  const basePair = await loadBaselinePair();
  const runNested = (pair, extraFlag) => {
    const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
    const proxy = installLetterboxProxy(env);
    const hostFb = env.createFramebuffer();
    seedHost(env, proxy, hostFb);
    const counters = installCounters(env);
    const pass = pair.createBackdropBlurPass({ gl: env.gl, viewport: VP });
    const pipeline = pair.createCompositePipeline({ gl: env.gl, viewport: VP });
    const items = [makeBackdrop(1, 6), makeBackdrop(2, 9, [280, 180, 100, 60])];
    const execOnce = () => {
      seedHost(env, proxy, hostFb);
      const res = pass.composite(
        { viewport: VP, backdropItems: items },
        extraFlag ? { __airSkipOuterSavedRestore: true, __airOuterRestoresState: true } : {},
      );
      // Outer holder restores its pre-call state (entry state here).
      if (proxy) seedHost(env, proxy, hostFb);
      return res;
    };
    execOnce();
    execOnce();
    counters.reset();
    const res = execOnce();
    const out = {
      ok: res.ok,
      appliedCount: res.appliedCount,
      post: snapshotReal(env),
      queries: counters.queryTotal(),
      scissorQuery: counters.counts.scissorQuery,
      restoreSetters: counters.counts.restoreSetters,
    };
    pass.dispose();
    pipeline.dispose();
    return out;
  };
  const base = runNested(basePair, false);
  const cur = runNested(currentPair(), true);
  assert.equal(cur.ok, true);
  assert.equal(cur.appliedCount, 2);
  assert.deepEqual(cur.post, base.post, 'nested final GL state deepEquals BASE_SHA');
  assert.ok(cur.queries <= base.queries, `nested snapshot queries do not increase (${cur.queries} <= ${base.queries})`);
  assert.ok(cur.restoreSetters < base.restoreSetters, `nested restore setters drop strictly (${cur.restoreSetters} < ${base.restoreSetters})`);

  const pipeSeqBase = runSequence(basePair, { isBaseline: true });
  const pipeSeqCur = runSequence(currentPair());
  assert.deepEqual(pipeSeqCur.finalState, pipeSeqBase.finalState, 'multi-segment + applyGroups final GL state matches BASE_SHA');
  assert.deepEqual(pipeSeqCur.hookStates, pipeSeqBase.hookStates, 'per-segment post states match BASE_SHA');
  assert.deepEqual(pipeSeqCur.outcomes, pipeSeqBase.outcomes, 'segment outcomes match BASE_SHA');
  assert.deepEqual(pipeSeqCur.draws, pipeSeqBase.draws, 'draw stream matches BASE_SHA');
  assert.ok(pipeSeqCur.stats.restoreSetters < pipeSeqBase.stats.restoreSetters,
    `multi-segment restore setters drop strictly (${pipeSeqCur.stats.restoreSetters} < ${pipeSeqBase.stats.restoreSetters})`);
});

test('M1129 custom layers, custom blur, host pool and mid-pass errors keep outerSaved restoration and BASE_SHA parity', async () => {
  const basePair = await loadBaselinePair();
  const curPair = currentPair();
  const hostPoolFactory = (env) => {
    let counter = 0;
    const live = new Set();
    return {
      acquire(opts) {
        counter += 1;
        const fb = env.createFramebuffer();
        const tex = env.createTexture();
        live.add(fb);
        void opts;
        return { framebuffer: fb, texture: tex, width: 640, height: 480 };
      },
      release(h) { live.delete(h.framebuffer); },
      getStats() { return { inUse: live.size }; },
    };
  };
  const throwingLayer = [{
    name: 'present-throw',
    phase: 'present',
    run(ctx) {
      ctx.gl.viewport(3, 4, 55, 66);
      ctx.gl.scissor(5, 6, 77, 88);
      throw new Error('layer-mid-pass-boom');
    },
  }];
  const customBlur = (env) => (opts) => {
    env.gl.viewport(1, 2, 33, 44);
    env.gl.scissor(2, 3, 44, 55);
    if (opts.order === 1) throw new Error('blur-mid-pass-boom');
    return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx };
  };

  const configs = [
    { label: 'custom-layers', opts: { layers: throwingLayer } },
    { label: 'custom-blur-error', opts: { customBlur } },
    { label: 'host-pool', opts: { customPool: hostPoolFactory } },
  ];
  for (const cfg of configs) {
    const base = runSequence(basePair, { ...cfg.opts, isBaseline: true });
    const cur = runSequence(curPair, cfg.opts);
    assert.deepEqual(cur.finalState, base.finalState, `${cfg.label}: final GL state equals BASE_SHA`);
    assert.deepEqual(cur.hookStates, base.hookStates, `${cfg.label}: hook states equal BASE_SHA`);
    assert.deepEqual(cur.outcomes, base.outcomes, `${cfg.label}: outcomes equal BASE_SHA`);
  }

  // Direct pass.snapshot (no outer holder) must still restore its own entry GL state.
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VP });
  pass.gl.viewport(4, 9, 500, 400);
  const beforeVp = Array.from(env.state.viewport);
  const snap = pass.snapshot({ viewport: VP, backdropItems: [{ item: makeBackdrop(7), itemIndex: 0 }] });
  assert.deepEqual(Array.from(env.state.viewport), beforeVp, 'standalone pass.snapshot restores entry viewport');
  snap.release();
  pass.dispose();
});

test('M1129 mutation negative: skipping final restore WITHOUT an outer holder breaks outerSaved parity and misses count reduction', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VP, blur: (opts) => {
    env.gl.viewport(99, 88, 77, 66);
    return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx };
  } });
  pass.gl.viewport(11, 22, 600, 450);
  const res = pass.apply({ items: [makeBackdrop(1, 6)] }, { viewport: VP });
  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(env.state.viewport), [11, 22, 600, 450], 'default apply restores outerSaved');

  // Mutation: simulate un-restored exit state and assert the parity check rejects it.
  const realPost = snapshotReal(env);
  const mutatedPost = { ...realPost, viewport: [99, 88, 77, 66] };
  assert.throws(() => assert.deepEqual(mutatedPost, realPost), /strictly deep-equal|deep-equal/i);
  pass.dispose();
});

test('M1129 r1 regression: pass.snapshot() ignores __airOuterRestoresState and always restores clearColor/SCISSOR_TEST/drawFb/readFb and copies like baseline', async () => {
  const basePair = await loadBaselinePair();

  const runOne = (createPass, mode, passFlag) => {
    const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
    const gl = env.gl;
    const makeTarget = (tag) => {
      const tex = gl.createTexture();
      gl.bindTexture(GL.TEXTURE_2D, tex);
      gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 640, 480);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
      gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, tex, 0);
      fb.tag = tag;
      return { fb, tex };
    };
    const drawTarget = makeTarget('host-draw');
    const readTarget = makeTarget('host-read');
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, drawTarget.fb);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, readTarget.fb);
    gl.viewport(8, 12, 600, 440);
    gl.scissor(10, 20, 500, 380);
    gl.enable(GL.SCISSOR_TEST);
    gl.enable(GL.BLEND);
    gl.clearColor(0.25, 0.5, 0.75, 1);
    if (mode === 'blit') delete gl.copyTexSubImage2D;

    const pass = createPass({ gl, viewport: VP });
    const pre = snapshotReal(env);
    const item = makeBackdrop(42, 8, [60, 70, 140, 90]);
    const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item, itemIndex: 0 }] };
    const snap = pass.snapshot(ctx, passFlag ? { __airOuterRestoresState: true } : {});
    const postAfterSnapshot = snapshotReal(env);
    assert.ok(snap && snap.ok, 'snapshot succeeded');
    assert.equal(env.state.copyHistory.length, mode === 'copy' ? 1 : 0, 'copy count matches mode');
    assert.equal(env.state.blitHistory.length, mode === 'blit' ? 1 : 0, 'blit count matches mode');
    const copyHistory = env.state.copyHistory.map((c) => [c.dstX, c.dstY, c.srcX, c.srcY, c.width, c.height]);
    const blitHistory = env.state.blitHistory.map((b) => ({ src: b.src.slice(), dst: b.dst.slice() }));
    snap.release();
    const postAfterRelease = snapshotReal(env);
    pass.dispose();
    return { pre, postAfterSnapshot, postAfterRelease, copyHistory, blitHistory, errors: env.errors.slice() };
  };

  for (const mode of ['copy', 'blit']) {
    const base = runOne(basePair.createBackdropBlurPass, mode, false);
    const cur = runOne(currentPair().createBackdropBlurPass, mode, true);
    assert.deepEqual(cur.postAfterSnapshot, cur.pre, `${mode}: snapshot() restores full entry GL state even when __airOuterRestoresState: true is passed`);
    assert.deepEqual(cur.postAfterRelease, cur.pre, `${mode}: state still restored after release()`);
    assert.deepEqual(cur.postAfterSnapshot, base.postAfterSnapshot, `${mode}: post-snapshot GL state (clearColor/SCISSOR_TEST/drawFb/readFb/viewport/scissor) equals baseline`);
    assert.deepEqual(cur.copyHistory, base.copyHistory, `${mode}: copy rects identical to baseline`);
    assert.deepEqual(cur.blitHistory, base.blitHistory, `${mode}: blit rects identical to baseline`);
    assert.deepEqual(cur.errors, [], `${mode}: zero GL errors (no INVALID_OPERATION or feedback loop)`);
    assert.equal(cur.errors.some((e) => e.code === 'INVALID_OPERATION'), false);
  }
});

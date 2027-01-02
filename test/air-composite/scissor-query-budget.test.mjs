import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import * as tracker from '../../src/air-composite/gl-state-tracker.mjs';

// M901 scissor query-budget coverage. M901 keeps the baseline mode-cache
// semantics (entry.mapping === mapping identity, writeSeq and same-tick freshness
// guards untouched) and only deduplicates the duplicate proxy signature read in
// refreshProxied*ForRead (the already-computed `observable` is passed into
// refreshProxied*FromModeCache via observableHint instead of re-reading it).
// These tests verify applied-quad correctness, the reviewer r2 raw-bypass repro
// and step-by-step differential equivalence (values AND native getParameter
// counts) against the baseline gl-state-tracker module.

function installBootProxy(env) {
  const gl = env.gl;
  const original = gl.viewport;
  const originalScissor = gl.scissor;
  const state = {
    original,
    originalScissor,
    gl,
    bypass: false,
    // Boot letterbox shape: mapping fields depend on layout/native size, never on viewport args.
    mapping: null,
    nativeW: 320,
    nativeH: 240,
    wrappedViewport: null,
    wrappedScissor: null,
  };
  const refreshMapping = () => {
    // Fresh object with equal field values on every mapped call (boot's refreshLetterboxMapping).
    state.mapping = { offsetXPx: 10, offsetYPx: 60, ratioX: 1, ratioY: 1, nativeW: 320, nativeH: 240 };
    return state.mapping;
  };
  const shouldMap = () => {
    if (state.bypass) return false;
    let boundFbo;
    try {
      boundFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    } catch {
      boundFbo = null;
    }
    return boundFbo === null || boundFbo === undefined;
  };
  const mapQuad = (x, y, w, h) => [
    Math.round(10 + Number(x)),
    Math.round(240 - 60 + Number(y)),
    Math.round(Number(w)),
    Math.round(Number(h)),
  ];
  const apply = (fn) => function proxied(x, y, w, h) {
    if (!shouldMap()) return fn.call(this, x, y, w, h);
    const m = refreshMapping();
    if (!m) return fn.call(this, x, y, w, h);
    const [nx, ny, nw, nh] = mapQuad(x, y, w, h);
    return fn.call(this, nx, ny, nw, nh);
  };
  const wrappedViewport = apply(original);
  const wrappedScissor = apply(originalScissor);
  Object.defineProperty(wrappedViewport, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
  Object.defineProperty(wrappedScissor, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
  state.wrappedViewport = wrappedViewport;
  state.wrappedScissor = wrappedScissor;
  gl.viewport = wrappedViewport;
  gl.scissor = wrappedScissor;
  Object.defineProperty(gl, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
  Object.defineProperty(gl, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
  return {
    state,
    rawScissor: originalScissor,
    rawViewport: original,
    withBypass(fn) {
      const prev = state.bypass;
      state.bypass = true;
      try {
        return fn();
      } finally {
        state.bypass = prev;
      }
    },
  };
}

function instrument(env) {
  const gl = env.gl;
  const originalGetParameter = gl.getParameter;
  const counts = new Map();
  gl.getParameter = function countedGetParameter(pname) {
    counts.set(pname, (counts.get(pname) || 0) + 1);
    return originalGetParameter.apply(this, arguments);
  };
  return {
    scissor: () => counts.get(GL.SCISSOR_BOX) || 0,
    viewport: () => counts.get(GL.VIEWPORT) || 0,
  };
}

function warm(env, proxy, mod) {
  proxy.withBypass(() => {
    mod.readTrackedScissorBox(env.gl);
    mod.readTrackedViewport(env.gl);
    mod.snapshotTrackedGLState(env.gl);
  });
  mod.readTrackedScissorBox(env.gl);
  mod.readTrackedViewport(env.gl);
}

test('M901: normal proxied scissor/viewport writes and reads return exact applied native quads', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env);
  env.gl.scissor(0, 0, 200, 100);
  warm(env, proxy, tracker);

  assert.deepEqual(tracker.readTrackedScissorBox(env.gl), [10, 180, 200, 100]);
  assert.deepEqual(tracker.readTrackedScissorBox(env.gl), Array.from(env.state.scissorBox));
  env.gl.scissor(5, 6, 70, 40);
  assert.deepEqual(tracker.readTrackedScissorBox(env.gl), [15, 186, 70, 40]);
  assert.deepEqual(tracker.snapshotPipelineGLState(env.gl).scissorBox, Array.from(env.state.scissorBox));
  proxy.withBypass(() => {
    env.gl.scissor(7, 8, 90, 40);
    assert.deepEqual(tracker.readTrackedScissorBox(env.gl), [7, 8, 90, 40], 'bypassed scissor write lands verbatim');
    assert.deepEqual(tracker.snapshotPipelineGLState(env.gl).scissorBox, [7, 8, 90, 40]);
  });
  assert.deepEqual(env.errors, []);
});

test('M901: reviewer r2 repro (rawScissor bypass then mapping refresh) returns exact native baseline', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env);
  env.gl.scissor(10, 20, 200, 100);
  warm(env, proxy, tracker);

  proxy.rawScissor.call(env.gl, 7, 8, 90, 40);
  env.gl.viewport(0, 0, 160, 120);
  assert.deepEqual(tracker.readTrackedScissorBox(env.gl), [7, 8, 90, 40], 'readTrackedScissorBox matches raw write');
  assert.deepEqual(tracker.snapshotPipelineGLState(env.gl).scissorBox, [7, 8, 90, 40], 'snapshot matches raw write');

  proxy.rawViewport.call(env.gl, 3, 4, 111, 77);
  env.gl.scissor(1, 2, 30, 20);
  assert.deepEqual(tracker.readTrackedViewport(env.gl), [3, 4, 111, 77], 'symmetric raw viewport write observed');
  assert.deepEqual(tracker.snapshotPipelineGLState(env.gl).viewport, [3, 4, 111, 77]);
  assert.deepEqual(env.errors, []);
});

async function loadBaselineTracker() {
  const root = process.cwd();
  const source = execFileSync('git', ['show', 'audit-tower-base:src/air-composite/gl-state-tracker.mjs'], {
    cwd: root,
    encoding: 'utf8',
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm901-base-tracker-'));
  const depUrl = pathToFileURL(path.join(root, 'src/air-contracts/scene-validate.mjs')).href;
  const code = source.replace("from '../air-contracts/scene-validate.mjs'", `from ${JSON.stringify(depUrl)}`);
  const file = path.join(dir, 'baseline-gl-state-tracker.mjs');
  fs.writeFileSync(file, code, 'utf8');
  return import(pathToFileURL(file).href);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('M901: 20000-step differential fuzz vs audit-tower-base baseline is identical in values and query counts', async (t) => {
  let base;
  try {
    base = await loadBaselineTracker();
  } catch (err) {
    t.skip(`git baseline module unavailable: ${err && err.message ? err.message : err}`);
    return;
  }

  const envB = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const proxyB = installBootProxy(envB);
  envB.gl.viewport(0, 0, 320, 240);
  const envN = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const proxyN = installBootProxy(envN);
  envN.gl.viewport(0, 0, 320, 240);

  const qB = instrument(envB);
  const qN = instrument(envN);
  warm(envB, proxyB, base);
  warm(envN, proxyN, tracker);

  const rand = mulberry32(0x9012027);
  const fbs = [null, envB.createFramebuffer(), envB.createFramebuffer()];
  const fbsN = [null, envN.createFramebuffer(), envN.createFramebuffer()];
  const STEPS = 20000;
  const samplesPerChunk = 500;

  for (let start = 0; start < STEPS; start += samplesPerChunk) {
    for (let i = 0; i < samplesPerChunk; i += 1) {
      const r = rand();
      const x = Math.floor(rand() * 60);
      const y = Math.floor(rand() * 60);
      const w = 10 + Math.floor(rand() * 200);
      const h = 10 + Math.floor(rand() * 150);
      if (r < 0.12) {
        proxyB.withBypass(() => envB.gl.scissor(x, y, w, h));
        proxyN.withBypass(() => envN.gl.scissor(x, y, w, h));
      } else if (r < 0.24) {
        envB.gl.scissor(x, y, w, h);
        envN.gl.scissor(x, y, w, h);
      } else if (r < 0.34) {
        proxyB.withBypass(() => envB.gl.viewport(x, y, w, h));
        proxyN.withBypass(() => envN.gl.viewport(x, y, w, h));
      } else if (r < 0.44) {
        envB.gl.viewport(x, y, w, h);
        envN.gl.viewport(x, y, w, h);
      } else if (r < 0.52) {
        proxyB.rawScissor.call(envB.gl, x, y, w, h);
        proxyN.rawScissor.call(envN.gl, x, y, w, h);
      } else if (r < 0.58) {
        proxyB.rawViewport.call(envB.gl, x, y, w, h);
        proxyN.rawViewport.call(envN.gl, x, y, w, h);
      } else if (r < 0.68) {
        const idx = Math.floor(rand() * fbs.length);
        envB.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fbs[idx]);
        envN.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fbsN[idx]);
      } else if (r < 0.73) {
        proxyB.state.bypass = !proxyB.state.bypass;
        proxyN.state.bypass = !proxyN.state.bypass;
      } else if (r < 0.90) {
        assert.deepEqual(tracker.readTrackedScissorBox(envN.gl), base.readTrackedScissorBox(envB.gl), `step ${start + i} scissor read`);
      } else if (r < 0.95) {
        assert.deepEqual(tracker.readTrackedViewport(envN.gl), base.readTrackedViewport(envB.gl), `step ${start + i} viewport read`);
      } else {
        assert.deepEqual(tracker.snapshotPipelineGLState(envN.gl).scissorBox, base.snapshotPipelineGLState(envB.gl).scissorBox, `step ${start + i} snapshot scissor`);
      }

    }
    proxyB.state.bypass = false;
    proxyN.state.bypass = false;
    await Promise.resolve();
    const baseSc = base.readTrackedScissorBox(envB.gl);
    const nextSc = tracker.readTrackedScissorBox(envN.gl);
    assert.deepEqual(nextSc, baseSc, `chunk ${start} cross-tick scissor read matches baseline`);
    assert.deepEqual(nextSc, Array.from(envN.state.scissorBox), `chunk ${start} scissor read matches native GL`);
    const baseVp = base.readTrackedViewport(envB.gl);
    const nextVp = tracker.readTrackedViewport(envN.gl);
    assert.deepEqual(nextVp, baseVp, `chunk ${start} cross-tick viewport read matches baseline`);
    assert.equal(qN.scissor(), qB.scissor(), `chunk ${start} SCISSOR_BOX query count equals baseline (${qN.scissor()} vs ${qB.scissor()})`);
    assert.equal(qN.viewport(), qB.viewport(), `chunk ${start} VIEWPORT query count equals baseline (${qN.viewport()} vs ${qB.viewport()})`);
  }

  assert.deepEqual(envB.errors, []);
  assert.deepEqual(envN.errors, []);
});

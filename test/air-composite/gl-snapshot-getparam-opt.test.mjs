import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import * as tracker from '../../src/air-composite/gl-state-tracker.mjs';

const BASELINE_SHA = '75492271800b2739a7bc4cd027103ede5ecfb1ba';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');

function installBootProxy(env, { mode = 'letterbox', observable = true } = {}) {
  const gl = env.gl;
  const original = gl.viewport;
  const originalScissor = gl.scissor;
  const state = {
    original,
    originalScissor,
    gl,
    bypass: false,
    wrappedViewport: null,
    wrappedScissor: null,
  };
  if (observable) {
    state.mapping = null;
    state.nativeW = 320;
    state.nativeH = 240;
  }
  const shouldMap = () => {
    if (state.bypass) return false;
    return env.state.framebuffers.draw === null || env.state.framebuffers.draw === undefined;
  };
  const apply = (fn) => function proxied(x, y, w, h) {
    if (!shouldMap()) return fn.call(this, x, y, w, h);
    if (observable && mode === 'letterbox') state.mapping = { rect: [x, y, w, h] };
    return fn.call(this, x, y + 60, w, h);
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
    withBypass(fn) {
      const prev = state.bypass;
      state.bypass = true;
      try {
        return fn();
      } finally {
        state.bypass = prev;
      }
    },
    restore() {
      gl.viewport = original;
      gl.scissor = originalScissor;
      delete gl.__airViewportProxyState;
      delete gl.__airScissorProxyState;
    },
  };
}

function instrumentQueries(env) {
  const gl = env.gl;
  const originalGetParameter = gl.getParameter;
  const counts = new Map();
  gl.getParameter = function countedGetParameter(pname) {
    counts.set(pname, (counts.get(pname) || 0) + 1);
    return originalGetParameter.apply(this, arguments);
  };
  return {
    countOf: (pname) => counts.get(pname) || 0,
    viewport: () => counts.get(GL.VIEWPORT) || 0,
    scissor: () => counts.get(GL.SCISSOR_BOX) || 0,
    textureBinding: () => counts.get(GL.TEXTURE_BINDING_2D) || 0,
    activeTexture: () => counts.get(GL.ACTIVE_TEXTURE) || 0,
    total: () => {
      let sum = 0;
      for (const value of counts.values()) sum += value;
      return sum;
    },
  };
}

function snapshotAll(mod, gl) {
  return {
    pipe: mod.snapshotPipelineGLState(gl),
    layer: mod.snapshotLayerCompositorGLState(gl),
    full: mod.snapshotTrackedGLState(gl),
    finite: mod.snapshotTrackedGLState(gl, { finiteQuads: true, clearColorFiniteGuard: true }),
    trackedVp: mod.readTrackedViewport(gl),
    trackedSc: mod.readTrackedScissorBox(gl),
  };
}

async function loadBaselineTracker() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-composite/gl-state-tracker.mjs`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1023-base-tracker-'));
  const depUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-contracts/scene-validate.mjs')).href;
  const code = source.replace("from '../air-contracts/scene-validate.mjs'", `from ${JSON.stringify(depUrl)}`);
  const file = path.join(dir, 'baseline-gl-state-tracker.mjs');
  fs.writeFileSync(file, code, 'utf8');
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('M1023: proxied snapshots re-query VIEWPORT/SCISSOR_BOX until bypass toggles, then cache observable mode', () => {
  for (const opts of [
    { name: 'observable letterbox (bypass untoggled)', mode: 'letterbox', observable: true, toggleBypass: false, expectedQueries: 30 },
    { name: 'identity mapping (bypass untoggled)', mode: 'identity', observable: true, toggleBypass: false, expectedQueries: 30 },
    { name: 'non-observable plain proxy', mode: 'letterbox', observable: false, toggleBypass: false, expectedQueries: 30 },
    { name: 'bypass toggled observable proxy', mode: 'letterbox', observable: true, toggleBypass: true, expectedQueries: 0 },
  ]) {
    const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
    env.gl.viewport(0, 60, 320, 240);
    env.gl.scissor(0, 60, 100, 50);
    const proxy = installBootProxy(env, opts);
    const queries = instrumentQueries(env);

    if (opts.toggleBypass) {
      proxy.withBypass(() => tracker.snapshotPipelineGLState(env.gl));
      tracker.snapshotPipelineGLState(env.gl);
    }

    const first = tracker.snapshotPipelineGLState(env.gl);
    assert.deepEqual(first.viewport, [0, 60, 320, 240], `${opts.name}: first snapshot viewport`);
    assert.deepEqual(first.scissorBox, [0, 60, 100, 50], `${opts.name}: first snapshot scissorBox`);

    const beforeVp = queries.viewport();
    const beforeSc = queries.scissor();
    for (let i = 0; i < 10; i += 1) {
      const run = () => {
        const p = tracker.snapshotPipelineGLState(env.gl);
        const l = tracker.snapshotLayerCompositorGLState(env.gl);
        const f = tracker.snapshotTrackedGLState(env.gl);
        assert.deepEqual(p.viewport, [0, 60, 320, 240]);
        assert.deepEqual(p.scissorBox, [0, 60, 100, 50]);
        assert.deepEqual(l.viewport, p.viewport);
        assert.deepEqual(l.scissorBox, p.scissorBox);
        assert.deepEqual(f.viewport, p.viewport);
        assert.deepEqual(f.scissorBox, p.scissorBox);
      };
      if (opts.toggleBypass) proxy.withBypass(run);
      else run();
    }
    assert.equal(queries.viewport() - beforeVp, opts.expectedQueries, `${opts.name}: 30 snapshots VIEWPORT query count`);
    assert.equal(queries.scissor() - beforeSc, opts.expectedQueries, `${opts.name}: 30 snapshots SCISSOR_BOX query count`);
    assert.deepEqual(env.errors, []);
  }
});

test('M1023: tracked mutators, proxy writes, FBO switches and active texture changes are exact on the very next snapshot', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  env.gl.scissor(0, 60, 100, 50);
  const proxy = installBootProxy(env, { mode: 'letterbox' });
  const queries = instrumentQueries(env);

  tracker.snapshotPipelineGLState(env.gl);
  env.gl.viewport(0, 0, 160, 120);
  assert.deepEqual(tracker.snapshotPipelineGLState(env.gl).viewport, [0, 60, 160, 120], 'mapped viewport write visible immediately');
  assert.deepEqual(tracker.snapshotLayerCompositorGLState(env.gl).viewport, [0, 60, 160, 120]);

  env.gl.scissor(0, 0, 80, 40);
  assert.deepEqual(tracker.snapshotTrackedGLState(env.gl).scissorBox, [0, 60, 80, 40], 'mapped scissor write visible immediately');

  proxy.withBypass(() => {
    env.gl.viewport(5, 6, 70, 50);
    assert.deepEqual(tracker.snapshotPipelineGLState(env.gl).viewport, [5, 6, 70, 50], 'bypassed viewport write visible immediately');
    env.gl.scissor(7, 8, 30, 20);
    assert.deepEqual(tracker.snapshotLayerCompositorGLState(env.gl).scissorBox, [7, 8, 30, 20], 'bypassed scissor write visible immediately');
  });

  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  env.gl.viewport(1, 2, 30, 40);
  env.gl.scissor(3, 4, 20, 10);
  const onFbo = tracker.snapshotTrackedGLState(env.gl);
  assert.deepEqual(onFbo.viewport, [1, 2, 30, 40], 'FBO switch + passthrough viewport exact');
  assert.deepEqual(onFbo.scissorBox, [3, 4, 20, 10], 'FBO switch + passthrough scissor exact');
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);

  const texUnit3 = env.createTexture();
  const texUnit0 = env.createTexture();
  env.gl.activeTexture(GL.TEXTURE0);
  env.gl.bindTexture(GL.TEXTURE_2D, texUnit0);
  env.gl.activeTexture(GL.TEXTURE0 + 3);
  env.gl.bindTexture(GL.TEXTURE_2D, texUnit3);
  env.gl.clearColor(0.25, 0.5, 0.75, 1);
  env.gl.blendFunc(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
  env.gl.enable(GL.BLEND);

  const beforeTexQ = queries.textureBinding();
  const beforeActiveQ = queries.activeTexture();
  for (let i = 0; i < 5; i += 1) {
    const s = tracker.snapshotPipelineGLState(env.gl);
    assert.equal(s.activeTex, GL.TEXTURE0 + 3);
    assert.equal(s.unit0Binding, texUnit0);
    assert.equal(s.activeBinding, texUnit3);
    assert.deepEqual(s.clearColor, [0.25, 0.5, 0.75, 1]);
    assert.equal(s.caps.BLEND, true);
  }
  assert.equal(queries.textureBinding() - beforeTexQ, 0, 'active unit binding cached after first lookup, no per-snapshot texture queries');
  assert.equal(queries.activeTexture() - beforeActiveQ, 0, 'ACTIVE_TEXTURE never polled per snapshot');

  env.gl.activeTexture(GL.TEXTURE0 + 5);
  const unit5Tex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, unit5Tex);
  const afterSwitch = tracker.snapshotLayerCompositorGLState(env.gl);
  assert.equal(afterSwitch.activeTex, GL.TEXTURE0 + 5);
  assert.equal(afterSwitch.activeBinding, unit5Tex);
  assert.equal(afterSwitch.unit0Binding, texUnit0);
  assert.deepEqual(env.errors, []);
});

test('M1023: cross-microtask raw writes match the pinned baseline snapshot-for-snapshot and never stay stale after the tick', async () => {
  const baseline = await loadBaselineTracker();

  for (const observable of [true, false]) {
    const envB = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
    envB.gl.viewport(0, 60, 320, 240);
    envB.gl.scissor(0, 60, 100, 50);
    const proxyB = installBootProxy(envB, { observable });

    const envN = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
    envN.gl.viewport(0, 60, 320, 240);
    envN.gl.scissor(0, 60, 100, 50);
    const proxyN = installBootProxy(envN, { observable });

    for (let tick = 0; tick < 6; tick += 1) {
      const vx = 10 + tick * 13;
      const sx = 20 + tick * 7;
      proxyB.state.original.call(envB.gl, vx, vx + 1, 200 + tick, 150 + tick);
      proxyB.state.originalScissor.call(envB.gl, sx, sx + 2, 90 + tick, 60 + tick);
      proxyN.state.original.call(envN.gl, vx, vx + 1, 200 + tick, 150 + tick);
      proxyN.state.originalScissor.call(envN.gl, sx, sx + 2, 90 + tick, 60 + tick);

      if (tick % 2 === 1) {
        proxyB.state.bypass = !proxyB.state.bypass;
        proxyN.state.bypass = !proxyN.state.bypass;
      }

      await Promise.resolve();

      for (let round = 0; round < 4; round += 1) {
        assert.deepEqual(snapshotAll(tracker, envN.gl), snapshotAll(baseline, envB.gl), `observable=${observable} tick=${tick} round=${round}`);
      }
      assert.deepEqual(tracker.snapshotPipelineGLState(envN.gl).viewport, Array.from(envN.state.viewport));
      assert.deepEqual(tracker.snapshotPipelineGLState(envN.gl).scissorBox, Array.from(envN.state.scissorBox));

      envB.state.viewport = [vx + 3, 1, 77, 88];
      envB.state.scissorBox = [sx + 4, 2, 33, 44];
      envN.state.viewport = [vx + 3, 1, 77, 88];
      envN.state.scissorBox = [sx + 4, 2, 33, 44];
      await Promise.resolve();
      assert.deepEqual(snapshotAll(tracker, envN.gl), snapshotAll(baseline, envB.gl), `observable=${observable} external underlying mutation tick=${tick}`);

      if (observable) {
        let inBypassB;
        let inBypassN;
        proxyB.withBypass(() => {
          inBypassB = snapshotAll(baseline, envB.gl);
        });
        proxyN.withBypass(() => {
          inBypassN = snapshotAll(tracker, envN.gl);
        });
        assert.deepEqual(inBypassN, inBypassB, `observable=${observable} in-bypass snapshot parity tick=${tick}`);
        assert.deepEqual(snapshotAll(tracker, envN.gl), snapshotAll(baseline, envB.gl), `observable=${observable} post-bypass snapshot parity tick=${tick}`);
      }
    }

    proxyB.restore();
    proxyN.restore();
    envB.gl.viewport(11, 22, 300, 200);
    envN.gl.viewport(11, 22, 300, 200);
    assert.deepEqual(snapshotAll(tracker, envN.gl), snapshotAll(baseline, envB.gl), `observable=${observable} post-restore parity`);
    assert.deepEqual(envB.errors, []);
    assert.deepEqual(envN.errors, []);
  }
});

test('M1023: snapshot return values are independent copies that never poison the tracker state', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  env.gl.scissor(0, 60, 100, 50);
  env.gl.clearColor(0.1, 0.2, 0.3, 1);
  installBootProxy(env, { mode: 'letterbox' });

  tracker.snapshotPipelineGLState(env.gl);
  const s1 = tracker.snapshotPipelineGLState(env.gl);
  const s2 = tracker.snapshotLayerCompositorGLState(env.gl);
  const s3 = tracker.snapshotTrackedGLState(env.gl);
  assert.notEqual(s1.viewport, s2.viewport);
  assert.notEqual(s2.viewport, s3.viewport);
  assert.notEqual(s1.scissorBox, s3.scissorBox);

  s1.viewport[0] = 9999;
  s2.viewport[2] = -1234;
  s3.viewport.fill(-1);
  s1.scissorBox[0] = 8888;
  s2.scissorBox[3] = 7777;
  s3.scissorBox.fill(0);
  s1.clearColor[0] = 99;
  s1.blend[0] = -5;
  s1.caps.BLEND = !s1.caps.BLEND;

  for (let i = 0; i < 5; i += 1) {
    for (const snap of [
      tracker.snapshotPipelineGLState(env.gl),
      tracker.snapshotLayerCompositorGLState(env.gl),
      tracker.snapshotTrackedGLState(env.gl),
    ]) {
      assert.deepEqual(snap.viewport, [0, 60, 320, 240]);
      assert.deepEqual(snap.scissorBox, [0, 60, 100, 50]);
      assert.deepEqual(snap.clearColor, [0.1, 0.2, 0.3, 1]);
      assert.equal(snap.caps.BLEND, false);
    }
  }
  assert.deepEqual(env.errors, []);
});

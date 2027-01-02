import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as parallelLink from '../../src/air-render/parallel-link.mjs';
import { createCompositePrograms, shaderSources } from '../../src/air-composite/blur.mjs';
import { MAIN_FRAGMENT_SHADER, MAIN_VERTEX_SHADER } from '../../src/air-render/shaders.mjs';

const BASE_SHA = 'debe3d4c61fb2c3bd2d78742456dcaf1dad171c7';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PLINK_REL = 'src/air-render/parallel-link.mjs';
const ADAPTER_REL = 'tools/browser-adapter/runtime/air-adapter.mjs';
const LEGACY_KEY = Symbol.for('air.adapter.parallel-warmup');
const RETAINED_KEY = Symbol.for('air.adapter.retained-composite-prewarm');
const PREWARM_SYMBOL = Symbol.for('air.composite.startPrewarm');
const COMPLETION_STATUS_KHR = 0x91b1;

function createStrictMockGL({ hasExt = true, throwOnLinkCall = 0 } = {}) {
  const liveShaders = new Set();
  const livePrograms = new Set();
  const pendingTimers = new Set();
  const linkSources = [];
  const shaderSourcesById = new Map();
  let nextId = 1;
  let linksAttempted = 0;

  const prevSet = globalThis.setTimeout;
  const prevClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn) => {
    const timer = { fn };
    pendingTimers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (id) => { pendingTimers.delete(id); };

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    LINK_STATUS: 0x8b82,
    createShader(type) {
      const s = { id: nextId++, type, source: '' };
      liveShaders.add(s);
      return s;
    },
    shaderSource(s, src) { s.source = src; shaderSourcesById.set(s.id, src); },
    compileShader() {},
    createProgram() { const p = { id: nextId++, shaders: [] }; livePrograms.add(p); return p; },
    attachShader(p, s) { p.shaders.push(s); },
    linkProgram(p) {
      linksAttempted += 1;
      if (throwOnLinkCall === linksAttempted) throw new Error(`simulated linkProgram failure #${linksAttempted}`);
      linkSources.push(p.shaders.map((s) => shaderSourcesById.get(s.id)));
    },
    getExtension(name) { return hasExt && name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null; },
    getProgramParameter(p, pname) { return pname === COMPLETION_STATUS_KHR || pname === gl.LINK_STATUS ? true : true; },
    getUniformLocation() { return {}; },
    useProgram() {},
    uniform1i() {},
    deleteShader(s) { liveShaders.delete(s); },
    deleteProgram(p) { livePrograms.delete(p); },
  };

  return {
    gl,
    liveShaders,
    livePrograms,
    pendingTimers,
    linkSources,
    get linksAttempted() { return linksAttempted; },
    drainReady() {
      for (const timer of Array.from(pendingTimers)) {
        pendingTimers.delete(timer);
        timer.fn();
      }
    },
    restoreTimers() {
      globalThis.setTimeout = prevSet;
      globalThis.clearTimeout = prevClear;
    },
  };
}

function sliceBetween(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.notEqual(start, -1, `start marker found: ${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `end marker found after start: ${endMarker}`);
  return text.slice(start, end);
}

test('ADR-037 parallel-link: legacy parallel-warmup global and exports are absent; BASE_SHA oracle proves physical removal delta', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const plinkSrc = readFileSync(path.join(REPO_ROOT, PLINK_REL), 'utf8');
  assert.equal(globalThis[LEGACY_KEY], undefined, 'globalThis air.adapter.parallel-warmup bridge is undefined');
  assert.equal('startAdapterParallelProgramWarmup' in parallelLink, false, 'startAdapterParallelProgramWarmup not exported');
  assert.equal('collectAdapterWarmupProgramPairs' in parallelLink, false, 'collectAdapterWarmupProgramPairs not exported');
  assert.deepEqual(Object.keys(parallelLink).sort(), [
    'PARALLEL_LINK_DEFAULT_POLL_INTERVAL_MS',
    'PARALLEL_LINK_DEFAULT_TIMEOUT_MS',
    'startParallelProgramCompileLink',
    'startParallelProgramLinkWarmup',
  ], 'only the pre-existing link warmup exports remain');
  assert.equal(plinkSrc.includes('air.adapter.parallel-warmup'), false);
  assert.equal(plinkSrc.includes('startAdapterParallelProgramWarmup'), false);
  assert.equal(plinkSrc.includes('collectAdapterWarmupProgramPairs'), false);
  assert.equal(plinkSrc.includes('ADAPTER_WARMUP_BRIDGE_KEY'), false);

  const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:${PLINK_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(baseSrc.includes('startAdapterParallelProgramWarmup'), 'BASE_SHA parallel-link contained legacy adapter warmup');
  assert.ok(baseSrc.includes('air.adapter.parallel-warmup'), 'BASE_SHA parallel-link contained legacy bridge key');
  assert.throws(() => {
    assert.equal(baseSrc.includes('air.adapter.parallel-warmup'), false, 'negative oracle: BASE_SHA must fail legacy-removal assertion');
  }, assert.AssertionError);
});

test('ADR-037 retained bridge: bad gl / missing prewarm contract / failed prewarm throw typed errors with zero leaked programs, shaders, or timers', () => {
  const bridge = globalThis[RETAINED_KEY];
  assert.ok(bridge && typeof bridge.startRetainedCompositePrewarm === 'function');
  assert.equal(Object.isFrozen(bridge), true);
  const desc = Object.getOwnPropertyDescriptor(globalThis, RETAINED_KEY);
  assert.equal(desc.enumerable, false);

  for (const bad of [null, undefined, 123, 'gl', true]) {
    assert.throws(
      () => bridge.startRetainedCompositePrewarm(bad),
      (err) => err && err.name === 'RetainedPrewarmError' && err.code === 'RETAINED_PREWARM_UNAVAILABLE',
    );
  }

  {
    const m = createStrictMockGL();
    try {
      m.gl.linkProgram = undefined;
      assert.throws(
        () => bridge.startRetainedCompositePrewarm(m.gl),
        (err) => err && err.name === 'RetainedPrewarmError' && err.code === 'RETAINED_PREWARM_UNAVAILABLE',
      );
      assert.equal(m.linksAttempted, 0, 'no link posted when GL method contract incomplete');
      assert.equal(m.livePrograms.size, 0);
      assert.equal(m.liveShaders.size, 0);
      assert.equal(m.pendingTimers.size, 0);
    } finally {
      m.restoreTimers();
    }
  }

  {
    const m = createStrictMockGL({ hasExt: false });
    try {
      assert.throws(
        () => bridge.startRetainedCompositePrewarm(m.gl),
        (err) => err && err.name === 'RetainedPrewarmError' && err.code === 'RETAINED_PREWARM_FAILED',
      );
      assert.equal(m.linksAttempted, 0, 'missing KHR never falls back to sync or legacy links');
      assert.equal(m.livePrograms.size, 0);
      assert.equal(m.liveShaders.size, 0);
      assert.equal(m.pendingTimers.size, 0);
    } finally {
      m.restoreTimers();
    }
  }

  {
    const m = createStrictMockGL({ hasExt: true, throwOnLinkCall: 3 });
    try {
      assert.throws(
        () => bridge.startRetainedCompositePrewarm(m.gl),
        (err) => err && err.name === 'RetainedPrewarmError' && err.code === 'RETAINED_PREWARM_FAILED',
      );
      assert.equal(m.linksAttempted, 3, 'stopped at failing link and never ran a fallback batch');
      assert.equal(m.livePrograms.size, 0, 'zero leaked WebGLProgram handles after prewarm failure');
      assert.equal(m.liveShaders.size, 0, 'zero leaked WebGLShader handles after prewarm failure');
      assert.equal(m.pendingTimers.size, 0, 'zero pending poll timers after prewarm failure');
    } finally {
      m.restoreTimers();
    }
  }
});

test('ADR-037 retained bridge: throwing startPrewarm propagates unchanged (no catch-return-false), success posts 8 composite links once without MAIN', () => {
  const bridge = globalThis[RETAINED_KEY];
  const desc = Object.getOwnPropertyDescriptor(createCompositePrograms, PREWARM_SYMBOL);
  const originalFn = createCompositePrograms[PREWARM_SYMBOL];
  const sentinel = new Error('injected startPrewarm throw');
  const mStub = createStrictMockGL();
  try {
    Object.defineProperty(createCompositePrograms, PREWARM_SYMBOL, { ...desc, value: () => { throw sentinel; } });
    assert.throws(() => bridge.startRetainedCompositePrewarm(mStub.gl), (err) => err === sentinel);

    Object.defineProperty(createCompositePrograms, PREWARM_SYMBOL, { ...desc, value: () => false });
    assert.throws(() => bridge.startRetainedCompositePrewarm(mStub.gl), (err) => err && err.code === 'RETAINED_PREWARM_FAILED');
  } finally {
    Object.defineProperty(createCompositePrograms, PREWARM_SYMBOL, desc);
    mStub.restoreTimers();
  }
  assert.equal(createCompositePrograms[PREWARM_SYMBOL], originalFn);

  const m = createStrictMockGL();
  try {
    assert.equal(bridge.startRetainedCompositePrewarm(m.gl), true);
    assert.equal(bridge.startRetainedCompositePrewarm(m.gl), true, 'repeated start while pending reuses prewarm without new links');
    assert.equal(m.linksAttempted, 8, 'exactly 8 linkProgram total, never 16');
    assert.equal(m.linkSources.length, 8);
    const fsV = shaderSources.fullscreenVertex;
    assert.deepEqual(m.linkSources, [
      [fsV, shaderSources.copyFragment],
      [fsV, shaderSources.gaussianHorizontalFragment],
      [fsV, shaderSources.gaussianVerticalFragment],
      [fsV, shaderSources.dualKawaseDownFragment],
      [fsV, shaderSources.dualKawaseUpFragment],
      [fsV, shaderSources.backdropCompositeFragment],
      [shaderSources.groupLayerVertex, shaderSources.groupLayerFragment],
      [fsV, shaderSources.shadowFragment],
    ]);
    for (const [vs, fs] of m.linkSources) {
      assert.notEqual(vs, MAIN_VERTEX_SHADER);
      assert.notEqual(fs, MAIN_FRAGMENT_SHADER);
    }
    m.drainReady();
    assert.equal(m.pendingTimers.size, 0, 'poll timer cleared on ready');
    assert.equal(m.liveShaders.size, 0, 'all 16 temporary shaders deleted on ready');
    assert.equal(m.livePrograms.size, 8, '8 retained programs alive until adoption');

    assert.throws(() => {
      assert.equal(m.linksAttempted, 16, 'mutation negative: double-posting legacy 8 links would fail ===8 invariant');
    }, assert.AssertionError);

    createCompositePrograms[PREWARM_SYMBOL].release(m.gl);
  } finally {
    m.restoreTimers();
  }
});

test('ADR-037 air-adapter source slice: early warmup has zero legacy bridge refs and zero swallowing catch, and preserves 5 relative imports', () => {
  const adapterSrc = readFileSync(path.join(REPO_ROOT, ADAPTER_REL), 'utf8');
  const earlyWarm = sliceBetween(
    adapterSrc,
    'const warmGl = host.getWebGL2Context();',
    'const decompressOptions = {',
  );
  assert.equal(earlyWarm.includes('air.adapter.parallel-warmup'), false);
  assert.equal(earlyWarm.includes('startAdapterParallelProgramWarmup'), false);
  assert.equal(/\bcatch\s*(\([^)]*\))?\s*\{\s*(\/\*[\s\S]*?\*\/|\/\/[^\n]*)?\s*\}/.test(earlyWarm), false, 'no empty/comment-only catch in early warm block');
  assert.equal(earlyWarm.includes('catch'), false, 'no catch block at all around early retained prewarm');
  assert.equal(earlyWarm.includes("Symbol.for('air.adapter.retained-composite-prewarm')"), true);
  assert.equal(adapterSrc.includes('air.adapter.parallel-warmup'), false, 'entire adapter has zero air.adapter.parallel-warmup references');
  assert.equal((adapterSrc.match(/^import .* from /gm) || []).length, 5, 'exact 5 static imports preserved');
  assert.equal(adapterSrc.includes('\r'), false);
  assert.equal(readFileSync(path.join(REPO_ROOT, PLINK_REL), 'utf8').includes('\r'), false);
});

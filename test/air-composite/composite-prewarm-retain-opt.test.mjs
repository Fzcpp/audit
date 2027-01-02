import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createCompositePrograms } from '../../src/air-composite/blur.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { createMockGL } from './helpers.mjs';

const BASE_SHA = 'b8af62fcb6b995d23a212b01e842149440ac3d51';
const M1117_BASE_SHA = 'debe3d4c61fb2c3bd2d78742456dcaf1dad171c7';
const COMPLETION_STATUS_KHR = 0x91b1;
const PREWARM_SYMBOL = Symbol.for('air.composite.startPrewarm');
const PROGRAM_KEYS = Object.freeze(['copy', 'gaussianH', 'gaussianV', 'down', 'up', 'composite', 'groupLayer', 'shadow']);
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const workDir = mkdtempSync(path.join(os.tmpdir(), 'm1137-prewarm-retain-'));
test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function rewriteImports(source, fromDir) {
  return source.replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => (
    `${pre}${pathToFileURL(path.resolve(fromDir, rel)).href}${post}`
  ));
}

async function loadGitModule(rel, fileName, sha = BASE_SHA) {
  assert.match(sha, /^[0-9a-f]{40}$/);
  const raw = execFileSync('git', ['show', `${sha}:${rel}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const dir = path.join(workDir, 'baseline');
  const file = path.join(dir, fileName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, rewriteImports(raw, path.dirname(path.join(REPO_ROOT, rel))), 'utf8');
  return { mod: await import(pathToFileURL(file).href), raw };
}

const baselineBlurLoaded = await loadGitModule('src/air-composite/blur.mjs', 'blur-baseline.mjs');
const m1117BlurRaw = (await loadGitModule('src/air-composite/blur.mjs', 'blur-m1117.mjs', M1117_BASE_SHA)).raw;
const baselinePipeLoaded = await loadGitModule('src/air-composite/composite-pipeline.mjs', 'pipeline-baseline.mjs');
const baselineBlur = baselineBlurLoaded.mod;
const baselinePipe = baselinePipeLoaded.mod;
const currentBlur = await import('../../src/air-composite/blur.mjs');
const currentPipe = await import('../../src/air-composite/composite-pipeline.mjs');

async function loadMutantBlur(label, mutate) {
  const srcPath = path.join(REPO_ROOT, 'src/air-composite/blur.mjs');
  const original = readFileSync(srcPath, 'utf8');
  const mutated = mutate(original);
  assert.notEqual(mutated, original, `${label}: mutation changed blur.mjs source`);
  const dir = path.join(workDir, `mutant-${label}`);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'blur.mjs');
  writeFileSync(file, rewriteImports(mutated, path.dirname(srcPath)), 'utf8');
  return import(pathToFileURL(file).href);
}

function createFakeTimers() {
  const queue = [];
  return {
    queue,
    setTimeoutFn(fn, ms) {
      const item = { fn, ms, cancelled: false };
      queue.push(item);
      return item;
    },
    clearTimeoutFn(id) {
      if (id) id.cancelled = true;
    },
    pendingCount() {
      return queue.filter((item) => !item.cancelled).length;
    },
    step() {
      const item = queue.find((entry) => !entry.cancelled);
      assert.ok(item, 'expected a scheduled prewarm timer');
      item.cancelled = true;
      item.fn();
    },
  };
}

function makeInstrumentedGL(opts = {}) {
  const hasExtension = opts.hasExtension !== false;
  const env = createMockGL();
  const { gl } = env;
  const timers = opts.timers || createFakeTimers();
  const clock = { now: 10000 };
  const completionFlags = new Map();
  const completionQueries = [];
  const createdPrograms = [];
  const deletedPrograms = [];
  const extCalls = [];

  gl.getExtension = (name) => {
    extCalls.push(name);
    if (opts.throwOnGetExtension) throw new Error('injected getExtension failure');
    return hasExtension && name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null;
  };

  const origCreateProgram = gl.createProgram;
  gl.createProgram = function trackedCreateProgram(...args) {
    const program = origCreateProgram.apply(this, args);
    createdPrograms.push(program);
    return program;
  };

  let compileCount = 0;
  const origCompileShader = gl.compileShader;
  gl.compileShader = function trackedCompileShader(shader, ...rest) {
    compileCount += 1;
    const r = origCompileShader.call(this, shader, ...rest);
    if (opts.failCompileAt === compileCount) {
      shader.compiled = false;
      shader.infoLog = 'injected prewarm compile failure';
    }
    return r;
  };

  let linkCount = 0;
  const origLinkProgram = gl.linkProgram;
  gl.linkProgram = function trackedLinkProgram(program, ...rest) {
    linkCount += 1;
    if (opts.throwOnLinkAt === linkCount) throw new Error('injected prewarm linkProgram throw');
    const r = origLinkProgram.call(this, program, ...rest);
    if (opts.failLinkAt === linkCount) {
      program.linked = false;
      program.infoLog = 'injected prewarm link failure';
    }
    return r;
  };

  const origGetProgramParameter = gl.getProgramParameter;
  gl.getProgramParameter = function trackedGetProgramParameter(program, pname, ...rest) {
    if (pname === COMPLETION_STATUS_KHR) {
      env.calls.push({ method: 'getProgramParameter', args: [program, pname] });
      completionQueries.push({ program, pname });
      return completionFlags.get(program) === true;
    }
    return origGetProgramParameter.call(this, program, pname, ...rest);
  };

  const origDeleteProgram = gl.deleteProgram;
  gl.deleteProgram = function trackedDeleteProgram(program, ...rest) {
    deletedPrograms.push(program);
    return origDeleteProgram.call(this, program, ...rest);
  };

  return {
    env,
    gl,
    timers,
    clock,
    createdPrograms,
    deletedPrograms,
    completionQueries,
    extCalls,
    markAllComplete(value = true) {
      for (const p of createdPrograms) completionFlags.set(p, value);
    },
    setComplete(index, value = true) {
      completionFlags.set(createdPrograms[index], value);
    },
    timerOpts(extra = {}) {
      return {
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        now: () => clock.now,
        ...extra,
      };
    },
  };
}

function installFakeGlobalTimers(m) {
  const prevSet = globalThis.setTimeout;
  const prevClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => m.timers.setTimeoutFn(fn, ms);
  globalThis.clearTimeout = (id) => m.timers.clearTimeoutFn(id);
  return () => {
    globalThis.setTimeout = prevSet;
    globalThis.clearTimeout = prevClear;
  };
}

function startPrewarm(gl, options) {
  const fn = createCompositePrograms[PREWARM_SYMBOL];
  assert.equal(typeof fn, 'function', 'non-enumerable Symbol prewarm bridge installed');
  return fn(gl, options);
}

function bridgeOf(mod) {
  return mod.createCompositePrograms[PREWARM_SYMBOL];
}

function assertTypedPrewarmError(err, code) {
  assert.equal(err && err.name, 'CompositePrewarmError', `error name CompositePrewarmError (got ${err && err.name}: ${err && err.message})`);
  assert.equal(err.code, code, `error code ${code} (got ${err.code}: ${err.message})`);
  return true;
}

function normalizePrograms(programs) {
  return {
    keys: Object.keys(programs),
    kinds: PROGRAM_KEYS.map((k) => (programs[k] ? programs[k].__mockKind : null)),
    linked: PROGRAM_KEYS.map((k) => Boolean(programs[k] && programs[k].linked)),
    locations: Array.from(programs.locations.entries()).map(([key, map]) => [
      key,
      Array.from(map.entries()).map(([name, loc]) => [name, loc ? { name: loc.name, programKey: PROGRAM_KEYS.find((k) => programs[k] === loc.program) || null } : loc]),
    ]),
    uniformValues: Object.fromEntries(PROGRAM_KEYS.map((k) => [
      k,
      Array.from(programs[k].uniformValues.entries()).sort((a, b) => a[0].localeCompare(b[0])),
    ])),
    samplerUnits: Object.fromEntries(PROGRAM_KEYS.map((k) => [
      k,
      Array.from(programs[k].samplerUnits.entries()).sort((a, b) => a[0].localeCompare(b[0])),
    ])),
  };
}

function makeBaselinePrograms() {
  const env = createMockGL();
  const programs = baselineBlur.createCompositePrograms(env.gl);
  assert.ok(programs, 'baseline createCompositePrograms produced programs');
  assert.deepEqual(env.errors, []);
  return { env, programs, normalized: normalizePrograms(programs) };
}

function assertAllLinksPostedBeforeStatusQueries(env, programs, expectedLinkTotal) {
  const calls = env.calls;
  const lastLinkIdx = (() => {
    for (let i = calls.length - 1; i >= 0; i -= 1) {
      if (calls[i].method === 'linkProgram') return i;
    }
    return -1;
  })();
  assert.ok(lastLinkIdx >= 0, 'linkProgram issued');
  assert.equal(calls.filter((c) => c.method === 'linkProgram').length, expectedLinkTotal);
  for (let i = 0; i <= lastLinkIdx; i += 1) {
    const c = calls[i];
    const isLinkStatus = c.method === 'getProgramParameter' && c.args[1] === env.gl.LINK_STATUS;
    const isCompileStatus = c.method === 'getShaderParameter' && c.args[1] === env.gl.COMPILE_STATUS;
    assert.equal(isLinkStatus || isCompileStatus, false, 'no LINK_STATUS/COMPILE_STATUS query before all links are posted');
  }
  if (programs) {
    const linkStatusPrograms = calls
      .filter((c) => c.method === 'getProgramParameter' && c.args[1] === env.gl.LINK_STATUS)
      .map((c) => c.args[0]);
    assert.deepEqual(linkStatusPrograms, programs, 'LINK_STATUS checked in posting order for exactly the expected programs');
  }
}

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `found ${signature}`);
  const end = source.indexOf('\n}\n', start);
  assert.ok(end > start, `found end of ${signature}`);
  return source.slice(start, end + 3);
}

function runReadyScenario(createProgramsFn, startPrewarmFn, label) {
  const base = makeBaselinePrograms();
  const m = makeInstrumentedGL();
  const { env, gl } = m;
  assert.equal(typeof startPrewarmFn, 'function', `${label}: bridge is a function`);
  const started = startPrewarmFn(gl, m.timerOpts());
  assert.equal(started, true, `${label}: prewarm started`);
  assert.deepEqual(m.extCalls, ['KHR_parallel_shader_compile'], 'prewarm enabled KHR_parallel_shader_compile once');
  assert.equal(m.createdPrograms.length, 8, 'pipeline construction posted 8 programs');
  assert.equal(env.callsTo('compileShader').length, 16, 'pipeline construction posted 16 shader compiles');
  assert.equal(env.callsTo('linkProgram').length, 8, 'pipeline construction posted 8 links');
  assert.equal(env.callsTo('getProgramParameter').filter((c) => c.args[1] === gl.LINK_STATUS).length, 0, 'zero LINK_STATUS blocking queries during posting');
  assert.equal(env.callsTo('getShaderParameter').length, 0, 'zero COMPILE_STATUS queries during prewarm posting');
  assertAllLinksPostedBeforeStatusQueries(env, null, 8);

  m.markAllComplete(true);
  m.timers.step();
  assert.equal(m.timers.pendingCount(), 0, 'no timer left pending once prewarm is ready');
  assert.equal(env.callsTo('deleteShader').length, 16, 'all 16 prewarm shaders deleted after completion');
  assert.equal(env.state.shaders.size, 0, 'no shader handles leaked');
  assert.equal(env.callsTo('deleteProgram').length, 0, 'linked programs retained in background');
  assert.equal(env.state.programs.size, 8, 'all 8 linked WebGLProgram handles stay alive');
  assert.equal(env.callsTo('getUniformLocation').length, 0, 'uniform seed deferred to handoff');
  assert.equal(env.callsTo('uniform1i').length, 0, 'no premature uniform uploads');

  const prewarmHandles = m.createdPrograms.slice();
  env.clearCalls();
  const programs = createProgramsFn(gl);
  assert.ok(programs, `${label}: createCompositePrograms returned programs`);
  for (const method of ['createProgram', 'createShader', 'compileShader', 'attachShader', 'linkProgram', 'deleteProgram', 'deleteShader', 'getProgramParameter', 'getShaderParameter']) {
    assert.equal(env.callsTo(method).length, 0, `${label}: handoff issues 0 ${method} calls`);
  }
  assert.deepEqual(Object.keys(programs), [...PROGRAM_KEYS, 'locations'], 'programs key set and order identical to baseline');
  PROGRAM_KEYS.forEach((key, i) => {
    assert.equal(programs[key], prewarmHandles[i], `${label}: ${key} is the exact prewarmed WebGLProgram handle`);
  });
  assert.ok(programs.locations instanceof Map, 'locations is a Map');
  assert.deepEqual(normalizePrograms(programs), base.normalized, `${label}: locations, seed values and shape deepStrictEqual BASE_SHA`);
  assert.equal(env.state.currentProgram, null, 'caller program binding restored after seed');
  assert.deepEqual(env.errors, [], 'zero GL errors during seed and handoff');
  assert.deepEqual(
    env.callsTo('getUniformLocation').map((c) => c.args[1]),
    ['u_premultiply', 'u_premultiplyBg', 'u_maskPointsTex'],
    'same seed uniforms queried as baseline',
  );

  env.clearCalls();
  const again = createProgramsFn(gl);
  assert.equal(again, programs, 'second call returns cached singleton');
  assert.equal(env.calls.length, 0, 'second call issues 0 GL calls');

  env.clearCalls();
  const sourceTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 256);
  const drawRes = currentBlur.runBackdropPass({
    gl,
    programs,
    sourceTexture,
    region: [20, 20, 120, 90],
    radius: 10,
    blurPx: 6,
    levels: 2,
  });
  assert.equal(drawRes.passCount, 6, 'prewarmed programs execute full backdrop chain');
  assert.deepEqual(env.errors, [], 'drawing with prewarmed programs produces zero GL errors');
  assert.equal(env.callsTo('linkProgram').length, 0, 'drawing issues zero linkProgram');
  assert.equal(m.deletedPrograms.length, 0, 'no timer or later step deletes adopted programs');
  assert.equal(env.state.programs.size, 8, 'all adopted programs stay alive');
  return { programs, prewarmHandles, m };
}

// Single-path pending handoff: the 8 prewarm handles are completed and returned
// directly; compileShader stays 16, linkProgram stays 8, createProgram stays 8.
function runPendingSameHandlesScenario(createProgramsFn, startPrewarmFn, label) {
  const base = makeBaselinePrograms();
  const m = makeInstrumentedGL();
  const { env, gl } = m;

  assert.equal(startPrewarmFn(gl, m.timerOpts()), true, 'prewarm started');
  assert.equal(m.createdPrograms.length, 8);
  m.setComplete(0, true);
  m.setComplete(1, true);
  m.setComplete(2, false);
  const prewarmHandles = m.createdPrograms.slice();
  const preHandoffCalls = env.calls.slice();
  env.clearCalls();

  const programs = createProgramsFn(gl);
  assert.ok(programs, `${label}: single-path handoff returned programs`);
  assert.equal(m.timers.pendingCount(), 0, 'pending timer cleared on handoff');
  assert.deepEqual(Object.keys(programs), [...PROGRAM_KEYS, 'locations']);
  assert.deepEqual(normalizePrograms(programs), base.normalized, `${label}: pending same-handle handoff deepStrictEqual BASE_SHA`);
  assert.equal(env.callsTo('createProgram').length, 0, `${label}: pending handoff creates zero additional programs`);
  assert.equal(env.callsTo('compileShader').length, 0, `${label}: pending handoff compiles zero shaders`);
  assert.equal(env.callsTo('linkProgram').length, 0, `${label}: pending handoff links zero programs`);
  assert.equal(env.callsTo('deleteProgram').length, 0, `${label}: pending handoff never deletes prewarm handles`);

  assert.equal(m.createdPrograms.length, 8, `${label}: total createProgram across prewarm + handoff is EXACTLY 8 (never 16)`);
  assert.equal(env.callsTo('linkProgram').length, 0);
  assert.equal(m.createdPrograms.length, prewarmHandles.length);
  PROGRAM_KEYS.forEach((key, i) => {
    assert.equal(programs[key], prewarmHandles[i], `${label}: ${key} adopts exact prewarmed handle ${i} (never a fresh sync program)`);
  });
  assert.equal(env.state.programs.size, 8, 'all 8 prewarm programs remain alive');
  assert.equal(env.state.shaders.size, 0, 'all shaders released (zero leaked shaders)');
  assert.equal(env.callsTo('deleteShader').length, 16, 'all 16 prewarm shaders deleted exactly once');

  const allLinkStatusPrograms = env.callsTo('getProgramParameter').filter((c) => c.args[1] === gl.LINK_STATUS).map((c) => c.args[0]);
  assert.equal(allLinkStatusPrograms.length, 8, 'exactly 8 LINK_STATUS queries');
  for (const p of allLinkStatusPrograms) {
    assert.ok(prewarmHandles.includes(p), 'LINK_STATUS only queried on the original 8 prewarm handles');
  }
  assert.deepEqual(allLinkStatusPrograms, prewarmHandles, 'LINK_STATUS confirmed on prewarm handles in posting order');
  // M885 ordering across prewarm posting + handoff: all 8 linkProgram calls
  // happened before any LINK_STATUS or COMPILE_STATUS query on these handles.
  const fullOrder = [...preHandoffCalls, ...env.calls];
  const lastLinkIdx = fullOrder.reduce((acc, c, i) => (c.method === 'linkProgram' ? i : acc), -1);
  assert.equal(fullOrder.filter((c) => c.method === 'linkProgram').length, 8);
  assert.ok(lastLinkIdx >= 7);
  for (let i = 0; i <= lastLinkIdx; i += 1) {
    const c = fullOrder[i];
    const isStatusQuery = (c.method === 'getProgramParameter' && c.args[1] === gl.LINK_STATUS)
      || (c.method === 'getShaderParameter' && c.args[1] === gl.COMPILE_STATUS);
    assert.equal(isStatusQuery, false, 'no LINK_STATUS/COMPILE_STATUS query before all 8 prewarm links were posted');
  }
  assert.deepEqual(
    env.callsTo('getUniformLocation').map((c) => c.args[1]),
    ['u_premultiply', 'u_premultiplyBg', 'u_maskPointsTex'],
    'seed uniforms match baseline',
  );
  assert.equal(env.state.currentProgram, null);
  assert.deepEqual(env.errors, []);

  env.clearCalls();
  assert.equal(createProgramsFn(gl), programs, 'subsequent call returns cached prewarmed programs');
  assert.equal(env.calls.length, 0, 'cached reuse issues 0 GL calls');
  return { programs, prewarmHandles, m };
}

function runTimeoutFailClosedScenario(mod) {
  const m = makeInstrumentedGL();
  const startFn = bridgeOf(mod);
  assert.equal(startFn(m.gl, m.timerOpts({ timeoutMs: 50, pollIntervalMs: 10 })), true);
  m.clock.now += 60;
  assert.doesNotThrow(() => m.timers.step(), 'async poll timeout never throws into host timer loop');
  assert.equal(m.timers.pendingCount(), 0, 'timeout timer stopped');
  assert.equal(m.deletedPrograms.length, 8, 'timeout deleted all 8 temporary programs');
  assert.equal(m.env.state.programs.size, 0, 'zero leaked programs after timeout');
  assert.equal(m.env.state.shaders.size, 0, 'zero leaked shaders after timeout');
  assert.equal(m.env.callsTo('deleteShader').length, 16, 'all 16 shaders deleted on timeout');

  m.env.clearCalls();
  assert.throws(() => mod.createCompositePrograms(m.gl), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_TIMEOUT'), 'timeout surfaces typed error at handoff');
  assert.equal(m.env.callsTo('createProgram').length, 0, 'timeout handoff never falls back to sync createProgram');
  assert.equal(m.env.callsTo('compileShader').length, 0, 'timeout handoff never falls back to sync compileShader');
  assert.equal(m.env.callsTo('linkProgram').length, 0, 'timeout handoff never falls back to sync linkProgram');

  assert.throws(() => startFn(m.gl, m.timerOpts()), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_TIMEOUT'), 'sticky timeout failure rejects restart on same gl');
  assert.doesNotThrow(() => startFn.release(m.gl), 'releasing a failed prewarm is a safe no-op cleanup');
  assert.throws(() => mod.createCompositePrograms(m.gl), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_TIMEOUT'), 'release never clears sticky failure into fallback');
  assert.equal(m.deletedPrograms.length, 8, 'failed prewarm programs deleted exactly once');
  assert.equal(m.env.state.programs.size, 0);
  assert.equal(m.env.state.shaders.size, 0);
}

test('a) ready prewarm handoff: 0 compile/link/status queries, exact retained handles, BASE_SHA locations/seeds, cached reuse, real draw', () => {
  runReadyScenario(createCompositePrograms, startPrewarm, 'timer-ready');
});

test('a-pipeline) createCompositePipeline starts prewarm, dispose cancels unadopted prewarm cleanly, and clean dispose allows fresh prewarm restart on same gl', () => {
  const m = makeInstrumentedGL();
  const restoreTimers = installFakeGlobalTimers(m);
  let pipeline = null;
  try {
    pipeline = createCompositePipeline({ gl: m.gl });
  } finally {
    restoreTimers();
  }
  assert.equal(m.extCalls.length, 1, 'createCompositePipeline invoked prewarm bridge');
  assert.equal(m.extCalls[0], 'KHR_parallel_shader_compile');
  assert.equal(m.createdPrograms.length, 8, '8 composite programs posted during createCompositePipeline');
  assert.equal(m.env.callsTo('linkProgram').length, 8);
  assert.equal(m.env.callsTo('getProgramParameter').filter((c) => c.args[1] === m.gl.LINK_STATUS).length, 0, 'construction blocks on zero LINK_STATUS queries');
  assert.equal(m.timers.pendingCount(), 1, 'background poll scheduled');

  m.env.clearCalls();
  pipeline.dispose();
  assert.equal(m.timers.pendingCount(), 0, 'unadopted prewarm cancelled on pipeline.dispose');
  assert.equal(m.deletedPrograms.length, 8, 'all unadopted temporary programs cleaned up on dispose');
  assert.equal(m.env.state.programs.size, 0, 'zero leaked programs after disposing unused pipeline');
  assert.equal(m.env.state.shaders.size, 0, 'zero leaked shaders after disposing unused pipeline');

  // Clean cancel removed ATTEMPTED marker, so a fresh pipeline on the SAME gl
  // performs a fresh prewarm (no sync fallback needed or used).
  const mRestart = makeInstrumentedGL();
  const restoreRestart = installFakeGlobalTimers(mRestart);
  let pA = null;
  let pB = null;
  try {
    pA = createCompositePipeline({ gl: mRestart.gl });
    assert.equal(mRestart.createdPrograms.length, 8);
    pA.dispose();
    assert.equal(mRestart.timers.pendingCount(), 0);
    assert.equal(mRestart.env.state.programs.size, 0, 'first pipeline clean-cancelled with zero leaked programs');
    pB = createCompositePipeline({ gl: mRestart.gl });
    assert.equal(mRestart.createdPrograms.length, 16, 'second pipeline started a fresh prewarm batch (8 new programs, not silent non-prewarm)');
    mRestart.markAllComplete(true);
    mRestart.timers.step();
    mRestart.env.clearCalls();
    const adopted = createCompositePrograms(mRestart.gl);
    assert.ok(adopted);
    assert.equal(mRestart.env.callsTo('linkProgram').length, 0, 'restarted prewarm handed off with 0 relink');
    PROGRAM_KEYS.forEach((key, i) => assert.equal(adopted[key], mRestart.createdPrograms[i + 8], `${key} adopts second prewarm handle`));
    pB.dispose();
    assert.equal(mRestart.env.callsTo('deleteProgram').length, 0, 'disposing pipeline after handoff never deletes adopted programs');
  } finally {
    restoreRestart();
  }

  const m2 = makeInstrumentedGL();
  const restore2 = installFakeGlobalTimers(m2);
  let p2 = null;
  try {
    p2 = createCompositePipeline({ gl: m2.gl });
  } finally {
    restore2();
  }
  assert.equal(m2.createdPrograms.length, 8);
  m2.markAllComplete(true);
  m2.timers.step();
  m2.env.clearCalls();
  const programs = createCompositePrograms(m2.gl);
  assert.ok(programs);
  assert.equal(m2.env.callsTo('linkProgram').length, 0, 'pipeline-started prewarm handed off with zero relink');
  PROGRAM_KEYS.forEach((key, i) => assert.equal(programs[key], m2.createdPrograms[i]));
  m2.env.clearCalls();
  p2.dispose();
  assert.equal(m2.env.callsTo('deleteProgram').length, 0, 'disposing pipeline after handoff never deletes adopted programs');
});

test('a2) pending at first call but all complete by then: one non-blocking COMPLETION_STATUS_KHR check adopts handles with zero relink', () => {
  const base = makeBaselinePrograms();
  const m = makeInstrumentedGL();
  assert.equal(startPrewarm(m.gl, m.timerOpts()), true);
  m.markAllComplete(true);
  assert.equal(m.timers.pendingCount(), 1, 'timer has not fired yet');
  m.env.clearCalls();

  const programs = createCompositePrograms(m.gl);
  assert.ok(programs);
  assert.equal(m.timers.pendingCount(), 0, 'timer cleared on handoff');
  assert.equal(m.env.callsTo('linkProgram').length, 0, 'zero linkProgram during handoff');
  assert.equal(m.env.callsTo('compileShader').length, 0, 'zero compileShader during handoff');
  assert.equal(m.env.callsTo('createProgram').length, 0, 'zero createProgram during handoff');
  assert.equal(m.env.callsTo('getProgramParameter').filter((c) => c.args[1] === m.gl.LINK_STATUS).length, 8, '8 non-blocking LINK_STATUS confirmations after COMPLETION_STATUS_KHR true');
  PROGRAM_KEYS.forEach((key, i) => assert.equal(programs[key], m.createdPrograms[i], `${key} reuses prewarmed handle`));
  assert.deepEqual(normalizePrograms(programs), base.normalized);
  assert.deepEqual(m.env.errors, []);
});

test('b) pending prewarm at first createCompositePrograms: completes THE SAME 8 handles (compileShader 16, linkProgram 8, 0 deleteProgram)', () => {
  runPendingSameHandlesScenario(createCompositePrograms, startPrewarm, 'pending-same-handles');
});

test('b2) prewarm timeout cleans temporaries in background, throws typed COMPOSITE_PREWARM_TIMEOUT at handoff, and never falls back or restarts', () => {
  runTimeoutFailClosedScenario(awaitCurrentBlur());
});

function awaitCurrentBlur() {
  return currentBlur;
}

test('c) fail-closed prewarm start: missing KHR, throwing getExtension, missing GL methods, missing timers, bad options throw typed errors before any GL objects', () => {
  const noExt = makeInstrumentedGL({ hasExtension: false });
  assert.throws(() => startPrewarm(noExt.gl, noExt.timerOpts()), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_KHR_UNAVAILABLE'));
  assert.equal(noExt.createdPrograms.length, 0, 'no GL objects created when extension missing');
  assert.equal(noExt.timers.pendingCount(), 0, 'no timer scheduled when extension missing');
  // Preflight rejection never started prewarm on this context, so a caller that
  // never starts prewarm still uses the normal direct primary path.
  const pDirectAfterPreflight = createCompositePrograms(noExt.gl);
  assert.ok(pDirectAfterPreflight);
  assert.equal(noExt.env.callsTo('linkProgram').length, 8);
  assert.equal(noExt.env.callsTo('compileShader').length, 16);
  assertAllLinksPostedBeforeStatusQueries(noExt.env, noExt.createdPrograms, 8);

  const throwExt = makeInstrumentedGL({ throwOnGetExtension: true });
  assert.throws(() => startPrewarm(throwExt.gl, throwExt.timerOpts()), (err) => {
    assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_KHR_UNAVAILABLE');
    assert.ok(err.cause instanceof Error, 'getExtension cause preserved');
    return true;
  });
  assert.equal(throwExt.createdPrograms.length, 0);

  const noGetProg = makeInstrumentedGL();
  noGetProg.gl.getProgramParameter = undefined;
  assert.throws(() => startPrewarm(noGetProg.gl, noGetProg.timerOpts()), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_GL_METHOD_MISSING'));
  assert.equal(noGetProg.createdPrograms.length, 0);

  const noDeleteProg = makeInstrumentedGL();
  noDeleteProg.gl.deleteProgram = undefined;
  assert.throws(() => startPrewarm(noDeleteProg.gl, noDeleteProg.timerOpts()), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_GL_METHOD_MISSING'));
  assert.equal(noDeleteProg.createdPrograms.length, 0);

  const missingTimers = makeInstrumentedGL();
  const prevSet = globalThis.setTimeout;
  try {
    globalThis.setTimeout = undefined;
    assert.throws(() => startPrewarm(missingTimers.gl, { clearTimeoutFn: missingTimers.timers.clearTimeoutFn }), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_TIMERS_UNAVAILABLE'));
  } finally {
    globalThis.setTimeout = prevSet;
  }
  assert.equal(missingTimers.createdPrograms.length, 0);
  assert.equal(missingTimers.timers.pendingCount(), 0);

  for (const badOpts of [{ timeoutMs: 0 }, { timeoutMs: -5 }, { timeoutMs: NaN }, { pollIntervalMs: 0 }, { setTimeoutFn: 1 }]) {
    const mBad = makeInstrumentedGL();
    assert.throws(() => startPrewarm(mBad.gl, mBad.timerOpts(badOpts)), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_INVALID_OPTIONS'));
    assert.equal(mBad.createdPrograms.length, 0);
    assert.equal(mBad.timers.pendingCount(), 0);
  }
  for (const nonObjectOpts of [[], 'bad', 123, null]) {
    const mBad = makeInstrumentedGL();
    assert.throws(() => startPrewarm(mBad.gl, nonObjectOpts), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_INVALID_OPTIONS'));
    assert.equal(mBad.createdPrograms.length, 0);
    assert.equal(mBad.timers.pendingCount(), 0);
  }
  for (const badGl of [null, undefined, 42]) {
    assert.throws(() => startPrewarm(badGl, {}), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_INVALID_GL'));
  }
});

test('c2) post-start failures fail closed with cleanup and sticky typed errors: link failure (poll & handoff), linkProgram throw, shader compile failure, no sync fallback', () => {
  // (i) link failure detected by background poll via COMPLETION_STATUS_KHR.
  const badLink = makeInstrumentedGL({ failLinkAt: 3 });
  assert.equal(startPrewarm(badLink.gl, badLink.timerOpts()), true);
  badLink.markAllComplete(true);
  assert.doesNotThrow(() => badLink.timers.step(), 'async poll link failure never throws into timer loop');
  assert.equal(badLink.timers.pendingCount(), 0);
  assert.equal(badLink.deletedPrograms.length, 8);
  assert.equal(badLink.env.state.programs.size, 0);
  assert.equal(badLink.env.state.shaders.size, 0);
  assert.equal(badLink.env.callsTo('deleteShader').length, 16);
  badLink.env.clearCalls();
  let capturedLinkErr = null;
  assert.throws(() => createCompositePrograms(badLink.gl), (err) => {
    capturedLinkErr = err;
    return assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_LINK_FAILED');
  });
  assert.equal(badLink.env.callsTo('createProgram').length, 0, 'zero fallback programs created after link failure');
  assert.equal(badLink.env.callsTo('compileShader').length, 0);
  assert.throws(() => startPrewarm(badLink.gl, badLink.timerOpts()), (err) => err === capturedLinkErr, 'startCompositePrewarm rethrows identical sticky error object');

  // (ii) link failure of incomplete program encountered during pending handoff LINK_STATUS completion.
  const pendingBadLink = makeInstrumentedGL({ failLinkAt: 5 });
  assert.equal(startPrewarm(pendingBadLink.gl, pendingBadLink.timerOpts()), true);
  pendingBadLink.setComplete(0, true);
  pendingBadLink.setComplete(1, true);
  pendingBadLink.env.clearCalls();
  assert.throws(() => createCompositePrograms(pendingBadLink.gl), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_LINK_FAILED'));
  assert.equal(pendingBadLink.timers.pendingCount(), 0, 'pending timer cleared on failure');
  assert.equal(pendingBadLink.deletedPrograms.length, 8, 'all 8 prewarm handles deleted on pending handoff link failure');
  assert.equal(pendingBadLink.env.state.programs.size, 0, 'zero leaked programs after pending link failure');
  assert.equal(pendingBadLink.env.state.shaders.size, 0, 'zero leaked shaders after pending link failure');
  assert.equal(pendingBadLink.env.callsTo('deleteShader').length, 16, 'all 16 shaders deleted once');
  assert.equal(pendingBadLink.env.callsTo('createProgram').length, 0, 'pending link failure NEVER triggers fallback compile');
  assert.equal(pendingBadLink.env.callsTo('linkProgram').length, 0, 'pending link failure issues ZERO new linkProgram');
  assert.throws(() => createCompositePrograms(pendingBadLink.gl), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_LINK_FAILED'), 'repeated handoff stays fail-closed');

  // (iii) synchronous linkProgram throw during posting cleans partial handles and throws typed error with cause.
  const throwLink = makeInstrumentedGL({ throwOnLinkAt: 4 });
  assert.throws(() => startPrewarm(throwLink.gl, throwLink.timerOpts()), (err) => {
    assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_START_FAILED');
    assert.ok(err.cause && err.cause.message === 'injected prewarm linkProgram throw');
    return true;
  });
  assert.equal(throwLink.deletedPrograms.length, 4, 'all 4 posted programs deleted immediately');
  assert.equal(throwLink.env.state.programs.size, 0, 'partially posted prewarm programs cleaned up');
  assert.equal(throwLink.env.state.shaders.size, 0, 'partially posted prewarm shaders cleaned up');
  assert.equal(throwLink.timers.pendingCount(), 0, 'no timer scheduled after failed posting');
  throwLink.env.clearCalls();
  assert.throws(() => createCompositePrograms(throwLink.gl), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_START_FAILED'));
  assert.equal(throwLink.env.callsTo('createProgram').length, 0, 'start posting failure NEVER falls back to sync compile');
  assert.equal(throwLink.env.state.programs.size, 0);

  // (iv) shader compile failure caught at handoff fails closed and cleans all programs/shaders.
  const badCompile = makeInstrumentedGL({ failCompileAt: 7 });
  assert.equal(startPrewarm(badCompile.gl, badCompile.timerOpts()), true);
  badCompile.setComplete(0, true);
  badCompile.env.clearCalls();
  assert.throws(() => createCompositePrograms(badCompile.gl), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_COMPILE_FAILED'));
  assert.equal(badCompile.timers.pendingCount(), 0);
  assert.equal(badCompile.deletedPrograms.length, 8);
  assert.equal(badCompile.env.state.programs.size, 0);
  assert.equal(badCompile.env.state.shaders.size, 0);
  assert.equal(badCompile.env.callsTo('createProgram').length, 0, 'compile failure NEVER triggers fallback compile');
});

test('d) ownership: adopted programs are never deleted by stale timers, repeated prewarm calls, or extra pipeline disposals', () => {
  const m = makeInstrumentedGL();
  const restoreTimers = installFakeGlobalTimers(m);
  let p1 = null;
  let p2 = null;
  try {
    p1 = createCompositePipeline({ gl: m.gl });
    p2 = createCompositePipeline({ gl: m.gl });
  } finally {
    restoreTimers();
  }
  assert.equal(m.createdPrograms.length, 8, 'two pipelines on same gl share one idempotent prewarm batch');
  p1.dispose();
  assert.equal(m.deletedPrograms.length, 0, 'disposing first pipeline while second still holds prewarm does not cancel shared prewarm');
  m.markAllComplete(true);
  m.timers.step();

  const capturedTimerFns = m.timers.queue.map((item) => item.fn);
  const programs = createCompositePrograms(m.gl);
  assert.ok(programs);
  const adopted = PROGRAM_KEYS.map((k) => programs[k]);
  m.deletedPrograms.length = 0;
  m.env.clearCalls();

  for (const fn of capturedTimerFns) fn();
  for (let i = 0; i < 5; i += 1) assert.equal(startPrewarm(m.gl, m.timerOpts()), false, 'already cached/adopted -> prewarm returns false');
  p2.dispose();
  p1.dispose();
  if (typeof createCompositePrograms[PREWARM_SYMBOL].release === 'function') {
    createCompositePrograms[PREWARM_SYMBOL].release(m.gl);
  }
  assert.equal(m.deletedPrograms.length, 0, 'no path ever deletes transferred program handles');
  assert.equal(m.env.state.programs.size, 8, 'all 8 adopted programs remain alive');
  PROGRAM_KEYS.forEach((key, i) => assert.equal(programs[key], adopted[i]));
  assert.equal(createCompositePrograms(m.gl), programs, 'cache still returns same object');
});

test('e) export surface and fn.length unchanged vs BASE_SHA, compileAndLink & createCompositePrograms byte-identical, bridge non-enumerable, LF ESM hygiene', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const baseBlurKeys = Object.keys(baselineBlur).sort();
  const curBlurKeys = Object.keys(currentBlur).sort();
  assert.deepEqual(curBlurKeys, baseBlurKeys, 'blur.mjs named export set unchanged from BASE_SHA');
  for (const key of curBlurKeys) {
    assert.equal(typeof currentBlur[key], typeof baselineBlur[key], `blur.mjs export ${key} type unchanged`);
    if (typeof currentBlur[key] === 'function') {
      assert.equal(currentBlur[key].length, baselineBlur[key].length, `blur.mjs export ${key}.length unchanged`);
    }
  }
  assert.deepEqual(Object.keys(currentPipe).sort(), Object.keys(baselinePipe).sort(), 'composite-pipeline.mjs named export set unchanged');
  assert.equal(currentPipe.createCompositePipeline.length, baselinePipe.createCompositePipeline.length);

  const curSrc = readFileSync(path.join(REPO_ROOT, 'src/air-composite/blur.mjs'), 'utf8');
  assert.match(M1117_BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(
    extractFunctionSource(curSrc, 'function compileAndLinkCompositePrograms(gl) {'),
    extractFunctionSource(m1117BlurRaw, 'function compileAndLinkCompositePrograms(gl) {'),
    'compileAndLinkCompositePrograms function body byte-identical to base',
  );
  assert.equal(
    extractFunctionSource(curSrc, 'export function createCompositePrograms(gl) {'),
    extractFunctionSource(m1117BlurRaw, 'export function createCompositePrograms(gl) {'),
    'createCompositePrograms function body byte-identical to base',
  );

  assert.deepEqual(Object.keys(createCompositePrograms), [], 'createCompositePrograms has no enumerable own string properties');
  const desc = Object.getOwnPropertyDescriptor(createCompositePrograms, PREWARM_SYMBOL);
  assert.ok(desc, 'prewarm bridge attached on Symbol.for key');
  assert.equal(desc.enumerable, false, 'bridge property is non-enumerable');

  assert.equal(curSrc.includes('\r'), false, 'blur.mjs pure LF');
  assert.equal(/from\s+['"]node:/.test(curSrc), false, 'blur.mjs zero node: imports');
  assert.equal(/\beval\s*\(/.test(curSrc), false, 'blur.mjs no eval(');
  assert.equal(/new\s+Function\s*\(/.test(curSrc), false, 'blur.mjs no new Function(');
  assert.equal(/TextEncoder|TextDecoder/.test(curSrc), false, 'blur.mjs no TextEncoder/TextDecoder');

  // Verify prewarm region itself contains zero swallowing catches.
  const prewarmStart = curSrc.indexOf('const COMPOSITE_PREWARM_STATES = new WeakMap();');
  const prewarmEnd = curSrc.indexOf('function uniformLoc(', prewarmStart);
  const prewarmCode = curSrc.slice(prewarmStart, prewarmEnd);
  assert.equal(/catch\s*\{/.test(prewarmCode), false, 'prewarm block has zero catch-without-binding handlers');
  const catches = prewarmCode.match(/catch\s*\(err\)/g) || [];
  assert.ok(catches.length >= 8, 'expected explicit catch (err) cleanup/rethrow blocks');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\s*\}/.test(prewarmCode), false, 'no empty or comment-only catch bodies');

  const pipeText = readFileSync(path.join(REPO_ROOT, 'src/air-composite/composite-pipeline.mjs'), 'utf8');
  assert.equal(/\.filter\(/.test(pipeText), false, 'M942 pipeline .filter() hygiene pin holds');
});

test('f) negative mutation controls: relink-on-handoff, pending-fallback-recompile, never-adopt, leaked-program cleanup, and fail-open KHR mutants are all caught', async () => {
  const relinkMutant = await loadMutantBlur('relink-on-handoff', (src) => src.replace(
    'const entries = prewarmed || compileAndLinkCompositePrograms(gl);',
    'const entries = compileAndLinkCompositePrograms(gl);',
  ));
  assert.throws(
    () => runReadyScenario(relinkMutant.createCompositePrograms, bridgeOf(relinkMutant), 'mutant-relink'),
    /handoff issues 0 createProgram calls|handoff issues 0 linkProgram calls|exact prewarmed WebGLProgram handle/,
    'mutant that recompiles/relinks on ready handoff fails the ready scenario',
  );

  const pendingFallbackMutant = await loadMutantBlur('pending-fallback-recompile', (src) => src.replace(
    '      completePendingCompositePrewarmHandles(gl, state);',
    [
      '      COMPOSITE_PREWARM_STATES.delete(gl);',
      '      COMPOSITE_PREWARM_ATTEMPTED.delete(gl);',
      '      cleanupCompositePrewarmHandles(state);',
      '      return null;',
    ].join('\n      '),
  ));
  assert.throws(
    () => runPendingSameHandlesScenario(pendingFallbackMutant.createCompositePrograms, bridgeOf(pendingFallbackMutant), 'mutant-pending-fallback'),
    /pending handoff creates zero additional programs|pending handoff never deletes prewarm handles|adopts exact prewarmed handle/,
    'mutant falling back to sync recompile on pending handoff fails same-handle assertions',
  );

  const neverAdoptMutant = await loadMutantBlur('never-adopt', (src) => src.replace(
    '      completePendingCompositePrewarmHandles(gl, state);',
    "      throw compositePrewarmError('COMPOSITE_PREWARM_NOT_READY', 'mutant never adopt');",
  ));
  assert.throws(
    () => runPendingSameHandlesScenario(neverAdoptMutant.createCompositePrograms, bridgeOf(neverAdoptMutant), 'mutant-never-adopt'),
    (err) => {
      assert.equal(err && err.code, 'COMPOSITE_PREWARM_NOT_READY');
      return true;
    },
    'mutant throwing NOT_READY instead of completing same handles is caught',
  );

  const leakCleanupMutant = await loadMutantBlur('leak-cleanup-programs', (src) => src.replace(
    '        gl.deleteProgram(program);',
    '        void program;',
  ));
  assert.throws(
    () => runTimeoutFailClosedScenario(leakCleanupMutant),
    /timeout deleted all 8 temporary programs|zero leaked programs after timeout/,
    'mutant leaking failed prewarm programs fails timeout cleanup scenario',
  );

  const failOpenKhrMutant = await loadMutantBlur('fail-open-khr', (src) => src.replace(
    [
      '    throw compositePrewarmError(',
      "      'COMPOSITE_PREWARM_KHR_UNAVAILABLE',",
      "      'composite prewarm requires KHR_parallel_shader_compile with COMPLETION_STATUS_KHR',",
      '    );',
    ].join('\n'),
    '    return false;',
  ));
  assert.throws(
    () => {
      const m = makeInstrumentedGL({ hasExtension: false });
      assert.throws(() => bridgeOf(failOpenKhrMutant)(m.gl, m.timerOpts()), (err) => assertTypedPrewarmError(err, 'COMPOSITE_PREWARM_KHR_UNAVAILABLE'));
    },
    assert.AssertionError,
    'mutant returning false on missing KHR fails fail-closed assertion',
  );
});

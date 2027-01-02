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
const COMPLETION_STATUS_KHR = 0x91b1;
const PREWARM_SYMBOL = Symbol.for('air.composite.startPrewarm');
const PROGRAM_KEYS = Object.freeze(['copy', 'gaussianH', 'gaussianV', 'down', 'up', 'composite', 'groupLayer', 'shadow']);
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const workDir = mkdtempSync(path.join(os.tmpdir(), 'm1117-prewarm-retain-'));
test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function rewriteImports(source, fromDir) {
  return source.replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => (
    `${pre}${pathToFileURL(path.resolve(fromDir, rel)).href}${post}`
  ));
}

async function loadGitModule(rel, fileName) {
  const raw = execFileSync('git', ['show', `${BASE_SHA}:${rel}`], {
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

  const seedLocs = env.callsTo('getUniformLocation').map((c) => c.args[1]);
  assert.deepEqual(seedLocs, ['u_premultiply', 'u_premultiplyBg', 'u_maskPointsTex'], 'same seed uniforms queried as baseline');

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

  env.clearCalls();
  assert.equal(m.deletedPrograms.length, 0, 'no timer or later step deletes adopted programs');
  assert.equal(env.state.programs.size, 8, 'all adopted programs stay alive');
  return { programs, prewarmHandles, m };
}

function runPendingScenario(createProgramsFn, startPrewarmFn, label) {
  const base = makeBaselinePrograms();
  const m = makeInstrumentedGL();
  const { env, gl } = m;

  assert.equal(startPrewarmFn(gl, m.timerOpts()), true, 'prewarm started');
  assert.equal(m.createdPrograms.length, 8);
  m.setComplete(0, true);
  m.setComplete(1, true);
  m.setComplete(2, false);
  const prewarmHandles = m.createdPrograms.slice();
  env.clearCalls();

  const programs = createProgramsFn(gl);
  assert.ok(programs, `${label}: fallback returned programs`);
  assert.equal(m.timers.pendingCount(), 0, 'pending timer cancelled immediately without waiting');
  assert.deepEqual(Object.keys(programs), [...PROGRAM_KEYS, 'locations']);
  assert.deepEqual(normalizePrograms(programs), base.normalized, `${label}: pending fallback deepStrictEqual BASE_SHA`);

  for (let i = 0; i < 8; i += 1) {
    assert.ok(m.deletedPrograms.includes(prewarmHandles[i]), `cancelled prewarm program ${i} deleted`);
    assert.notEqual(programs[PROGRAM_KEYS[i]], prewarmHandles[i], 'returned handle is fresh sync program, not cancelled prewarm handle');
  }
  assert.equal(m.createdPrograms.length, 16, '8 prewarm + 8 fresh sync programs created');
  const freshHandles = m.createdPrograms.slice(8);
  assert.equal(env.state.programs.size, 8, 'only the 8 fallback programs remain alive');
  assert.equal(env.state.shaders.size, 0, 'all shaders released (no leaked prewarm shaders)');
  assert.equal(env.callsTo('deleteProgram').length, 8, 'only the 8 cancelled prewarm programs deleted');
  assert.equal(env.callsTo('deleteShader').length, 32, '16 prewarm + 16 fallback shaders deleted once each');

  assert.equal(env.callsTo('linkProgram').length, 8, 'fallback linked 8 fresh programs');
  const allCalls = env.calls;
  const firstFreshCreateIdx = allCalls.findIndex((c) => c.method === 'createProgram');
  assert.ok(firstFreshCreateIdx >= 0, 'fresh fallback createProgram found');
  const prewarmCalls = allCalls.slice(0, firstFreshCreateIdx);
  const prewarmLinkStatusPrograms = prewarmCalls
    .filter((c) => c.method === 'getProgramParameter' && c.args[1] === gl.LINK_STATUS)
    .map((c) => c.args[0]);
  assert.deepEqual(prewarmLinkStatusPrograms, prewarmHandles.slice(0, 2), 'only non-blockingly completed prewarm handles queried before cancel');
  const freshWindowEnv = { gl, calls: allCalls.slice(firstFreshCreateIdx) };
  assertAllLinksPostedBeforeStatusQueries(freshWindowEnv, freshHandles, 8);
  assert.deepEqual(
    env.callsTo('getUniformLocation').map((c) => c.args[1]),
    ['u_premultiply', 'u_premultiplyBg', 'u_maskPointsTex'],
    'fallback seed uniforms match baseline',
  );
  assert.equal(env.state.currentProgram, null);
  assert.deepEqual(env.errors, []);
  return { programs, m };
}

test('a) ready prewarm handoff: 0 compile/link/status queries, exact retained handles, BASE_SHA locations/seeds, cached reuse, real draw', () => {
  runReadyScenario(createCompositePrograms, startPrewarm, 'timer-ready');
});

test('a-pipeline) createCompositePipeline construction itself starts prewarm on its gl and dispose cancels unadopted prewarm cleanly', () => {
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

test('b) pending prewarm at first createCompositePrograms: cancels/cleans temporaries and runs original M885 path unchanged', () => {
  runPendingScenario(createCompositePrograms, startPrewarm, 'pending-cancel');
});

test('b2) prewarm timeout cleans temporaries in background and createCompositePrograms uses pure original path once', () => {
  const base = makeBaselinePrograms();
  const m = makeInstrumentedGL();
  assert.equal(startPrewarm(m.gl, m.timerOpts({ timeoutMs: 50, pollIntervalMs: 10 })), true);
  m.clock.now += 60;
  m.timers.step();
  assert.equal(m.timers.pendingCount(), 0, 'timeout timer stopped');
  assert.equal(m.deletedPrograms.length, 8, 'timeout deleted all 8 temporary programs');
  assert.equal(m.env.state.programs.size, 0, 'zero leaked programs after timeout');
  assert.equal(m.env.state.shaders.size, 0, 'zero leaked shaders after timeout');

  assert.equal(startPrewarm(m.gl, m.timerOpts()), false, 'failed prewarm never retries background prewarm on same gl');
  m.env.clearCalls();
  const programs = createCompositePrograms(m.gl);
  assert.ok(programs);
  assert.equal(m.env.callsTo('createProgram').length, 8, 'only sync fallback creates programs after timeout');
  assert.equal(m.env.callsTo('linkProgram').length, 8);
  assertAllLinksPostedBeforeStatusQueries(m.env, m.createdPrograms.slice(8), 8);
  assert.deepEqual(normalizePrograms(programs), base.normalized);
  assert.deepEqual(m.env.errors, []);
});

test('c) fallback: missing KHR_parallel_shader_compile, throwing getExtension, prewarm link failure, posting throw all fail open', () => {
  const base = makeBaselinePrograms();

  const noExt = makeInstrumentedGL({ hasExtension: false });
  assert.equal(startPrewarm(noExt.gl, noExt.timerOpts()), false, 'no extension -> no prewarm');
  assert.equal(noExt.createdPrograms.length, 0, 'no GL objects created when extension missing');
  const pNoExt = createCompositePrograms(noExt.gl);
  assert.equal(noExt.env.callsTo('linkProgram').length, 8);
  assert.equal(noExt.env.callsTo('compileShader').length, 16);
  assertAllLinksPostedBeforeStatusQueries(noExt.env, noExt.createdPrograms, 8);
  assert.deepEqual(normalizePrograms(pNoExt), base.normalized);
  assert.deepEqual(noExt.env.errors, []);

  const throwExt = makeInstrumentedGL({ throwOnGetExtension: true });
  assert.equal(startPrewarm(throwExt.gl, throwExt.timerOpts()), false, 'getExtension throw fails open');
  const pThrowExt = createCompositePrograms(throwExt.gl);
  assert.deepEqual(normalizePrograms(pThrowExt), base.normalized);

  const badLink = makeInstrumentedGL({ failLinkAt: 3 });
  assert.equal(startPrewarm(badLink.gl, badLink.timerOpts()), true);
  badLink.markAllComplete(true);
  badLink.timers.step();
  assert.equal(badLink.deletedPrograms.length, 8, 'link failure detected non-blockingly after COMPLETION_STATUS_KHR cleans all 8');
  assert.equal(badLink.env.state.programs.size, 0);
  assert.equal(badLink.env.state.shaders.size, 0);
  badLink.env.clearCalls();
  const pBadLink = createCompositePrograms(badLink.gl);
  assert.ok(pBadLink, 'after prewarm link failure, sync fallback succeeds on healthy gl');
  assert.equal(badLink.env.callsTo('linkProgram').length, 8);
  assert.equal(badLink.deletedPrograms.length, 8, 'no extra program deletions during healthy sync fallback');
  assert.deepEqual(normalizePrograms(pBadLink), base.normalized);

  const throwLink = makeInstrumentedGL({ throwOnLinkAt: 4 });
  assert.equal(startPrewarm(throwLink.gl, throwLink.timerOpts()), false, 'throwing linkProgram during prewarm returns false, never throws');
  assert.equal(throwLink.env.state.programs.size, 0, 'partially posted prewarm programs cleaned up');
  assert.equal(throwLink.env.state.shaders.size, 0, 'partially posted prewarm shaders cleaned up');
  assert.equal(throwLink.timers.pendingCount(), 0, 'no timer scheduled after failed posting');
  const pAfterThrow = createCompositePrograms(throwLink.gl);
  assert.ok(pAfterThrow);
  assert.equal(throwLink.env.state.programs.size, 8);
  assert.deepEqual(normalizePrograms(pAfterThrow), base.normalized);

  const failSync3rd = makeInstrumentedGL();
  assert.equal(startPrewarm(failSync3rd.gl, failSync3rd.timerOpts()), true);
  failSync3rd.setComplete(0, true);
  failSync3rd.setComplete(1, true);
  failSync3rd.setComplete(2, true);
  const prewarmSet = new Set(failSync3rd.createdPrograms);
  const origGPP = failSync3rd.gl.getProgramParameter;
  let syncLinkStatusCalls = 0;
  failSync3rd.gl.getProgramParameter = function failThirdFreshLink(program, pname, ...rest) {
    if (pname === failSync3rd.gl.LINK_STATUS && !prewarmSet.has(program)) {
      syncLinkStatusCalls += 1;
      if (syncLinkStatusCalls === 3) {
        program.infoLog = 'third link failed';
        return false;
      }
    }
    return origGPP.call(this, program, pname, ...rest);
  };
  assert.throws(() => createCompositePrograms(failSync3rd.gl), (err) => {
    assert.equal(err.message, 'blur: program link failed: third link failed', 'sync fallback preserves exact baseline error message');
    return true;
  });
  assert.equal(failSync3rd.env.state.programs.size, 0, 'failed sync fallback cleans up every program, prewarm already cleaned');
  assert.equal(failSync3rd.env.state.shaders.size, 0);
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

test('e) module export surface and fn.length unchanged vs BASE_SHA, bridge non-enumerable, pure LF ESM hygiene', () => {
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

  assert.deepEqual(Object.keys(createCompositePrograms), [], 'createCompositePrograms has no enumerable own string properties');
  const desc = Object.getOwnPropertyDescriptor(createCompositePrograms, PREWARM_SYMBOL);
  assert.ok(desc, 'prewarm bridge attached on Symbol.for key');
  assert.equal(desc.enumerable, false, 'bridge property is non-enumerable');

  for (const rel of ['src/air-composite/blur.mjs', 'src/air-composite/composite-pipeline.mjs']) {
    const text = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} pure LF`);
    assert.equal(/from\s+['"]node:/.test(text), false, `${rel} zero node: imports`);
  }
  const pipeText = readFileSync(path.join(REPO_ROOT, 'src/air-composite/composite-pipeline.mjs'), 'utf8');
  assert.equal(/\.filter\(/.test(pipeText), false, 'M942 pipeline .filter() hygiene pin holds');
});

test('f) negative mutation controls: relink-on-handoff, never-adopt, and leaked-cancel mutants are all caught', async () => {
  const relinkMutant = await loadMutantBlur('relink-on-handoff', (src) => src.replace(
    'const entries = prewarmed || compileAndLinkCompositePrograms(gl);',
    'const entries = compileAndLinkCompositePrograms(gl);',
  ));
  assert.throws(
    () => runReadyScenario(relinkMutant.createCompositePrograms, relinkMutant.createCompositePrograms[PREWARM_SYMBOL], 'mutant-relink'),
    /handoff issues 0 createProgram calls|handoff issues 0 linkProgram calls|exact prewarmed WebGLProgram handle/,
    'mutant that recompiles/relinks on ready handoff fails the ready scenario',
  );

  const neverAdoptMutant = await loadMutantBlur('never-adopt', (src) => src.replace(
    "  if (state.status !== 'ready') {\n    if (state.status === 'pending') cancelCompositePrewarm(gl, state, 'failed');",
    "  if (true) {\n    if (state.status === 'pending') cancelCompositePrewarm(gl, state, 'failed');",
  ));
  assert.throws(
    () => runReadyScenario(neverAdoptMutant.createCompositePrograms, neverAdoptMutant.createCompositePrograms[PREWARM_SYMBOL], 'mutant-never-adopt'),
    /handoff issues 0 createProgram calls|exact prewarmed WebGLProgram handle/,
    'mutant that ignores ready prewarm handles fails the ready scenario',
  );

  const leakCancelMutant = await loadMutantBlur('leak-cancel', (src) => src.replace(
    "      try { callIf(gl, 'deleteProgram', program); } catch { /* best-effort cleanup */ }",
    "      try { if (state.consumed) callIf(gl, 'deleteProgram', program); } catch { /* best-effort cleanup */ }",
  ));
  assert.throws(
    () => runPendingScenario(leakCancelMutant.createCompositePrograms, leakCancelMutant.createCompositePrograms[PREWARM_SYMBOL], 'mutant-leak-cancel'),
    /cancelled prewarm program 0 deleted|only the 8 cancelled prewarm programs deleted/,
    'mutant that leaks cancelled prewarm programs fails the pending fallback scenario',
  );
});

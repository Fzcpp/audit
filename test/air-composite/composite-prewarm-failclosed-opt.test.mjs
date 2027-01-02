import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createCompositePrograms } from '../../src/air-composite/blur.mjs';
import { createMockGL } from './helpers.mjs';

const COMPLETION_STATUS_KHR = 0x91b1;
const PREWARM_SYMBOL = Symbol.for('air.composite.startPrewarm');
const PROGRAM_KEYS = Object.freeze(['copy', 'gaussianH', 'gaussianV', 'down', 'up', 'composite', 'groupLayer', 'shadow']);
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const workDir = mkdtempSync(path.join(os.tmpdir(), 'm1137-prewarm-failclosed-'));
test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function rewriteImports(source, fromDir) {
  return source.replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => (
    `${pre}${pathToFileURL(path.resolve(fromDir, rel)).href}${post}`
  ));
}

let mutantSeq = 0;
async function loadMutantBlur(label, mutate) {
  const srcPath = path.join(REPO_ROOT, 'src/air-composite/blur.mjs');
  const original = readFileSync(srcPath, 'utf8');
  const mutated = mutate(original);
  assert.notEqual(mutated, original, `${label}: mutation changed blur.mjs source`);
  mutantSeq += 1;
  const dir = path.join(workDir, `${label}-${mutantSeq}`);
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

function makePrewarmGL(opts = {}) {
  const env = createMockGL();
  const { gl } = env;
  const timers = createFakeTimers();
  const clock = { now: 1000 };
  const createdPrograms = [];
  const deletedPrograms = [];
  const completionFlags = new Map();

  gl.getExtension = (name) => {
    if (opts.throwOnGetExtension) throw new Error('hostile getExtension boom');
    if (name === 'KHR_parallel_shader_compile') {
      if (opts.extWithoutPname) return {};
      return opts.hasExtension === false ? null : { COMPLETION_STATUS_KHR };
    }
    return null;
  };

  const origCreateProgram = gl.createProgram;
  let createCallCount = 0;
  gl.createProgram = function trackedCreateProgram(...args) {
    createCallCount += 1;
    if (opts.nullCreateProgramAt === createCallCount) return null;
    const p = origCreateProgram.apply(this, args);
    if (p) createdPrograms.push(p);
    return p;
  };

  const origDeleteProgram = gl.deleteProgram;
  gl.deleteProgram = function trackedDeleteProgram(program, ...rest) {
    if (program) deletedPrograms.push(program);
    return origDeleteProgram.call(this, program, ...rest);
  };

  let compileCalls = 0;
  const origCompileShader = gl.compileShader;
  gl.compileShader = function trackedCompileShader(shader, ...rest) {
    compileCalls += 1;
    const r = origCompileShader.call(this, shader, ...rest);
    if (opts.failCompileAt === compileCalls) {
      shader.compiled = false;
      shader.infoLog = `compile fail #${compileCalls}`;
    }
    return r;
  };

  let linkCalls = 0;
  const origLinkProgram = gl.linkProgram;
  gl.linkProgram = function trackedLinkProgram(program, ...rest) {
    linkCalls += 1;
    if (opts.throwOnLinkAt === linkCalls) throw new Error('driver linkProgram threw');
    const r = origLinkProgram.call(this, program, ...rest);
    if (opts.failLinkAt === linkCalls) {
      program.linked = false;
      program.infoLog = `link fail #${linkCalls}`;
    }
    return r;
  };

  const origGPP = gl.getProgramParameter;
  gl.getProgramParameter = function trackedGPP(program, pname, ...rest) {
    if (pname === COMPLETION_STATUS_KHR) {
      if (opts.throwOnCompletionQuery) throw new Error('driver COMPLETION_STATUS_KHR query threw');
      return completionFlags.get(program) === true;
    }
    return origGPP.call(this, program, pname, ...rest);
  };

  return {
    env,
    gl,
    timers,
    clock,
    createdPrograms,
    deletedPrograms,
    markAllComplete(value = true) {
      for (const p of createdPrograms) completionFlags.set(p, value);
    },
    setComplete(index, value = true) {
      completionFlags.set(createdPrograms[index], value);
    },
    opts(extra = {}) {
      return {
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        now: () => clock.now,
        ...extra,
      };
    },
  };
}

function bridge(mod = { createCompositePrograms }) {
  const fn = mod.createCompositePrograms[PREWARM_SYMBOL];
  assert.equal(typeof fn, 'function', 'Symbol prewarm bridge installed');
  return fn;
}

function assertPrewarmCode(code, extraCheck) {
  return (err) => {
    assert.equal(err && err.name, 'CompositePrewarmError', `expected CompositePrewarmError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code} (${err.message})`);
    if (extraCheck) extraCheck(err);
    return true;
  };
}

function assertZeroLeaksAndTimers(m, label, expectedProgramDeletes = 8, expectedShaderDeletes = null) {
  assert.equal(m.timers.pendingCount(), 0, `${label}: zero pending timers`);
  for (const item of m.timers.queue) assert.equal(item.cancelled, true, `${label}: every scheduled timer cancelled`);
  assert.equal(m.env.state.programs.size, 0, `${label}: zero leaked WebGLProgram handles`);
  assert.equal(m.env.state.shaders.size, 0, `${label}: zero leaked WebGLShader handles`);
  assert.equal(m.env.callsTo('deleteProgram').length, expectedProgramDeletes, `${label}: expected ${expectedProgramDeletes} deleteProgram calls`);
  if (expectedShaderDeletes !== null) {
    assert.equal(m.env.callsTo('deleteShader').length, expectedShaderDeletes, `${label}: expected ${expectedShaderDeletes} deleteShader calls`);
  }
  assert.equal(m.env.errors.length, 0, `${label}: zero GL errors recorded`);
}

function assertNoFallbackCompileAfterHandoffFailure(m, label) {
  assert.equal(m.env.callsTo('createProgram').length, 0, `${label}: handoff issued zero fallback createProgram`);
  assert.equal(m.env.callsTo('compileShader').length, 0, `${label}: handoff issued zero fallback compileShader`);
  assert.equal(m.env.callsTo('linkProgram').length, 0, `${label}: handoff issued zero fallback linkProgram`);
  assert.equal(m.createdPrograms.length <= 8, true, `${label}: never more than the 8 prewarm programs created`);
}

test('1) non-prewarmed direct createCompositePrograms stays the primary M885 path (no prewarm state in WeakMap)', () => {
  const m = makePrewarmGL({ hasExtension: false });
  const { gl, env } = m;
  const programs = createCompositePrograms(gl);
  assert.ok(programs, 'direct path returns programs even when KHR_parallel_shader_compile is absent');
  assert.deepEqual(Object.keys(programs), [...PROGRAM_KEYS, 'locations']);
  assert.equal(m.createdPrograms.length, 8);
  assert.equal(env.callsTo('compileShader').length, 16);
  assert.equal(env.callsTo('linkProgram').length, 8);
  assert.equal(env.callsTo('getExtension').length, 0, 'direct non-prewarm path does not even query KHR_parallel_shader_compile');
  assert.equal(m.timers.pendingCount(), 0, 'direct path schedules zero timers');
  assert.equal(env.state.shaders.size, 0);
  assert.equal(env.state.programs.size, 8);
  assert.equal(bridge()(gl, m.opts()), false, 'after programs cached, explicit start returns false without throwing');
  assert.equal(createCompositePrograms(gl), programs, 'cached singleton returned');
});

test('2) async poll COMPLETION_STATUS_KHR throw is caught inside timer callback, cleans deterministically, and throws POLL_FAILED at handoff without leaking', () => {
  const m = makePrewarmGL({ throwOnCompletionQuery: true });
  const startFn = bridge();
  assert.equal(startFn(m.gl, m.opts()), true);
  assert.equal(m.timers.pendingCount(), 1);
  assert.doesNotThrow(() => m.timers.step(), 'timer callback must NEVER throw unhandled into host event loop');
  assertZeroLeaksAndTimers(m, 'poll throw cleanup', 8);
  assert.equal(m.env.callsTo('deleteShader').length, 16, 'all 16 prewarm shaders deleted once');

  m.env.clearCalls();
  assert.throws(() => createCompositePrograms(m.gl), assertPrewarmCode('COMPOSITE_PREWARM_POLL_FAILED', (err) => {
    assert.ok(err.cause instanceof Error, 'underlying poll error attached as cause');
    assert.equal(err.cause.message, 'driver COMPLETION_STATUS_KHR query threw');
  }));
  assertNoFallbackCompileAfterHandoffFailure(m, 'poll throw handoff');
  assertZeroLeaksAndTimers(m, 'poll throw after failed handoff', 0);
  assert.throws(() => startFn(m.gl, m.opts()), assertPrewarmCode('COMPOSITE_PREWARM_POLL_FAILED'));
});

test('3) timeout during background poll stores COMPOSITE_PREWARM_TIMEOUT with zero leaks and zero fallback recompile on repeated handoff', () => {
  const m = makePrewarmGL();
  assert.equal(bridge()(m.gl, m.opts({ timeoutMs: 40, pollIntervalMs: 10 })), true);
  m.clock.now += 41;
  assert.doesNotThrow(() => m.timers.step());
  assertZeroLeaksAndTimers(m, 'timeout cleanup', 8);

  m.env.clearCalls();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.throws(() => createCompositePrograms(m.gl), assertPrewarmCode('COMPOSITE_PREWARM_TIMEOUT'));
  }
  assertNoFallbackCompileAfterHandoffFailure(m, 'repeated timeout handoffs');
  assertZeroLeaksAndTimers(m, 'after repeated timeout handoffs', 0);
});

test('4) link failure and shader compile failure in background poll throw specific typed errors with zero leaks and zero recompile', () => {
  const mLink = makePrewarmGL({ failLinkAt: 2 });
  assert.equal(bridge()(mLink.gl, mLink.opts()), true);
  mLink.markAllComplete(true);
  mLink.timers.step();
  assertZeroLeaksAndTimers(mLink, 'poll LINK_STATUS false cleanup', 8);
  mLink.env.clearCalls();
  assert.throws(() => createCompositePrograms(mLink.gl), assertPrewarmCode('COMPOSITE_PREWARM_LINK_FAILED', (err) => {
    assert.match(err.message, /link fail #2/);
  }));
  assertNoFallbackCompileAfterHandoffFailure(mLink, 'link failure handoff');

  const mProgParamFalse = makePrewarmGL();
  assert.equal(bridge()(mProgParamFalse.gl, mProgParamFalse.opts()), true);
  // Driver reports COMPLETION_STATUS_KHR=true but LINK_STATUS=false on program 0.
  const origGPP = mProgParamFalse.gl.getProgramParameter;
  mProgParamFalse.gl.getProgramParameter = function (program, pname, ...rest) {
    if (pname === mProgParamFalse.gl.LINK_STATUS && program === mProgParamFalse.createdPrograms[0]) return false;
    return origGPP.call(this, program, pname, ...rest);
  };
  mProgParamFalse.markAllComplete(true);
  mProgParamFalse.timers.step();
  assertZeroLeaksAndTimers(mProgParamFalse, 'explicit LINK_STATUS false cleanup', 8);
  mProgParamFalse.env.clearCalls();
  assert.throws(() => createCompositePrograms(mProgParamFalse.gl), assertPrewarmCode('COMPOSITE_PREWARM_LINK_FAILED'));
  assertNoFallbackCompileAfterHandoffFailure(mProgParamFalse, 'explicit LINK_STATUS false handoff');
});

test('5) synchronous posting failures (null createProgram, null createShader, linkProgram throw) clean partial GL objects and throw typed errors with cause', () => {
  const cases = [
    { label: 'null createProgram at 3', opts: { nullCreateProgramAt: 3 }, code: 'COMPOSITE_PREWARM_CREATE_PROGRAM_FAILED', deletedPrograms: 2 },
    { label: 'linkProgram throw at 5', opts: { throwOnLinkAt: 5 }, code: 'COMPOSITE_PREWARM_START_FAILED', deletedPrograms: 5 },
  ];
  for (const c of cases) {
    const m = makePrewarmGL(c.opts);
    assert.throws(() => bridge()(m.gl, m.opts()), assertPrewarmCode(c.code, (err) => {
      if (c.code === 'COMPOSITE_PREWARM_START_FAILED') {
        assert.ok(err.cause instanceof Error, `${c.label}: cause attached`);
      }
    }), c.label);
    assertZeroLeaksAndTimers(m, c.label, c.deletedPrograms);
    m.env.clearCalls();
    assert.throws(() => createCompositePrograms(m.gl), assertPrewarmCode(c.code), `${c.label}: handoff throws stored typed error`);
    assertNoFallbackCompileAfterHandoffFailure(m, c.label);
  }

  // createShader returns null -> tracked by createProgram handles.
  const mShaderNull = makePrewarmGL();
  let shaderSeq = 0;
  const origCreateShader = mShaderNull.gl.createShader;
  mShaderNull.gl.createShader = function (type) {
    shaderSeq += 1;
    if (shaderSeq === 6) return null;
    return origCreateShader.call(this, type);
  };
  assert.throws(() => bridge()(mShaderNull.gl, mShaderNull.opts()), assertPrewarmCode('COMPOSITE_PREWARM_CREATE_SHADER_FAILED'));
  assertZeroLeaksAndTimers(mShaderNull, 'createShader null cleanup', 3, 5);
  mShaderNull.env.clearCalls();
  assert.throws(() => createCompositePrograms(mShaderNull.gl), assertPrewarmCode('COMPOSITE_PREWARM_CREATE_SHADER_FAILED'));
  assertNoFallbackCompileAfterHandoffFailure(mShaderNull, 'createShader null handoff');
});

test('6) preflight validation (missing KHR, ext without COMPLETION_STATUS_KHR, missing GL methods, missing timers) throws typed errors and never poisons gl for normal direct non-prewarm callers', () => {
  for (const [opts, code] of [
    [{ hasExtension: false }, 'COMPOSITE_PREWARM_KHR_UNAVAILABLE'],
    [{ extWithoutPname: true }, 'COMPOSITE_PREWARM_KHR_UNAVAILABLE'],
    [{ throwOnGetExtension: true }, 'COMPOSITE_PREWARM_KHR_UNAVAILABLE'],
  ]) {
    const m = makePrewarmGL(opts);
    assert.throws(() => bridge()(m.gl, m.opts()), assertPrewarmCode(code));
    assert.equal(m.createdPrograms.length, 0);
    assert.equal(m.timers.pendingCount(), 0);

    // Preflight failed BEFORE prewarm started: no COMPOSITE_PREWARM_STATES entry,
    // no ATTEMPTED marker, so a direct non-prewarm caller uses primary compile.
    const p = createCompositePrograms(m.gl);
    assert.ok(p, 'gl is still clean for normal direct non-prewarm compilation');
    assert.equal(m.env.callsTo('compileShader').length, 16);
  }

  const mMethod = makePrewarmGL();
  mMethod.gl.attachShader = undefined;
  assert.throws(() => bridge()(mMethod.gl, mMethod.opts()), assertPrewarmCode('COMPOSITE_PREWARM_GL_METHOD_MISSING'));
  assert.equal(mMethod.createdPrograms.length, 0);
});

test('7) clean release-before-adoption rule: clean cancel allows fresh prewarm restart, whereas failure or sticky failed state forbids restart and fallback', () => {
  const m = makePrewarmGL();
  const startFn = bridge();
  assert.equal(startFn(m.gl, m.opts()), true);
  assert.equal(startFn(m.gl, m.opts()), true, 'second start joins existing prewarm and increments refs');
  assert.equal(m.createdPrograms.length, 8, 'joining prewarm posts no duplicate programs');
  startFn.release(m.gl);
  assert.equal(m.timers.pendingCount(), 1, 'one ref still holds prewarm');
  assert.equal(m.env.state.programs.size, 8);
  startFn.release(m.gl);
  assertZeroLeaksAndTimers(m, 'clean cancel after refs drop to zero', 8);

  // Clean cancel clears ATTEMPTED -> fresh prewarm restart allowed and adopts fresh handles.
  assert.equal(startFn(m.gl, m.opts()), true, 'fresh prewarm restart after clean cancel succeeds');
  assert.equal(m.createdPrograms.length, 16, 'fresh restart posted a brand-new batch of 8 prewarm handles');
  m.markAllComplete(true);
  m.timers.step();
  const freshHandles = m.createdPrograms.slice(8);
  m.env.clearCalls();
  const adopted = createCompositePrograms(m.gl);
  assert.ok(adopted);
  assert.equal(m.env.callsTo('createProgram').length, 0);
  assert.equal(m.env.callsTo('linkProgram').length, 0);
  PROGRAM_KEYS.forEach((key, i) => assert.equal(adopted[key], freshHandles[i]));

  // Failure case: failed prewarm stays sticky even across release and never
  // falls back to direct sync compilation.
  const mFailed = makePrewarmGL({ failLinkAt: 1 });
  assert.equal(startFn(mFailed.gl, mFailed.opts()), true);
  mFailed.markAllComplete(true);
  mFailed.timers.step();
  assertZeroLeaksAndTimers(mFailed, 'failed prewarm cleanup', 8);
  startFn.release(mFailed.gl);
  startFn.release(mFailed.gl);
  assert.throws(() => startFn(mFailed.gl, mFailed.opts()), assertPrewarmCode('COMPOSITE_PREWARM_LINK_FAILED'));
  mFailed.env.clearCalls();
  assert.throws(() => createCompositePrograms(mFailed.gl), assertPrewarmCode('COMPOSITE_PREWARM_LINK_FAILED'));
  assertNoFallbackCompileAfterHandoffFailure(mFailed, 'failed sticky handoff');
});

test('8) pending handoff partial-link failure cleans all 8 prewarm handles + 16 shaders, clears timer, and never compiles a second batch', () => {
  const m = makePrewarmGL({ failLinkAt: 4 });
  assert.equal(bridge()(m.gl, m.opts()), true);
  m.setComplete(0, true);
  m.setComplete(1, true);
  const prewarmHandles = m.createdPrograms.slice();
  m.env.clearCalls();

  assert.throws(() => createCompositePrograms(m.gl), assertPrewarmCode('COMPOSITE_PREWARM_LINK_FAILED', (err) => {
    assert.match(err.message, /link fail #4/);
  }));
  assertZeroLeaksAndTimers(m, 'pending partial failure cleanup', 8);
  assert.equal(m.deletedPrograms.length, 8, 'all 8 deleteProgram calls were real handles');
  assert.equal(m.env.callsTo('deleteShader').length, 16, 'all 16 shaders deleted once (0 double deletes)');
  assert.equal(new Set(m.deletedPrograms).size, 8, 'all 8 distinct prewarm handles deleted');
  for (const p of prewarmHandles) assert.ok(m.deletedPrograms.includes(p));
  assert.equal(m.env.callsTo('createProgram').length, 0);
  assert.equal(m.env.callsTo('compileShader').length, 0);
  assert.equal(m.env.callsTo('linkProgram').length, 0);

  m.env.clearCalls();
  assert.throws(() => createCompositePrograms(m.gl), assertPrewarmCode('COMPOSITE_PREWARM_LINK_FAILED'));
  assert.equal(m.env.calls.length, 0, 'second failed handoff throws immediately with zero GL calls (no fallback, no repeat deletes)');
});

test('9) ADR-037 source contract: prewarm region has zero fail-open catches and compileAndLink/createCompositePrograms remain single direct path', () => {
  const src = readFileSync(path.join(REPO_ROOT, 'src/air-composite/blur.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:/.test(src), false, 'no node: imports');
  const start = src.indexOf('const COMPOSITE_PREWARM_STATES = new WeakMap();');
  const end = src.indexOf('function uniformLoc(', start);
  const block = src.slice(start, end);
  assert.equal(/\bcatch\s*\{/.test(block), false, 'zero catch { ... } blocks in prewarm region');
  const catchBodies = [...block.matchAll(/catch\s*\(err\)\s*\{([\s\S]*?)\n\s*\}/g)].map((m) => m[1]);
  for (const body of catchBodies) {
    assert.match(body, /throw|firstError|typed/, 'every catch (err) either rethrows or records firstError for rethrow');
    assert.equal(/return\s+(false|null)\b/.test(body), false, 'no catch returns fallback false/null');
  }
  assert.equal(/catch\s*\([^)]*\)\s*\{[^}]*return\s+(false|null)/.test(block), false, 'no catch returns false/null anywhere in prewarm');
});

test('10) mutation teeth: fallback-sync-recompile mutant, fail-open missing-KHR mutant, and leak-on-failure mutant are each caught by real assertions', async () => {
  // Mutant A: replace pending handoff with cancel-and-sync-fallback return null.
  const fallbackMutant = await loadMutantBlur('fallback-recompile-mutant', (src) => src.replace(
    '      completePendingCompositePrewarmHandles(gl, state);',
    [
      '      COMPOSITE_PREWARM_STATES.delete(gl);',
      '      COMPOSITE_PREWARM_ATTEMPTED.delete(gl);',
      '      cleanupCompositePrewarmHandles(state);',
      '      return null;',
    ].join('\n      '),
  ));
  const mA = makePrewarmGL();
  assert.equal(bridge(fallbackMutant)(mA.gl, mA.opts()), true);
  mA.setComplete(0, true);
  assert.throws(
    () => {
      const programs = fallbackMutant.createCompositePrograms(mA.gl);
      assert.ok(programs, 'fallback mutant returns programs');
      assert.equal(mA.createdPrograms.length, 8, 'compileShader/program count guard: expected ONLY 8 programs total (mutant creates 16!)');
      assert.equal(mA.env.callsTo('compileShader').length, 16, 'expected EXACTLY 16 compileShader total (mutant compiles 32!)');
    },
    (err) => {
      assert.ok(err instanceof assert.AssertionError, `caught mutant via AssertionError: ${err && err.message}`);
      assert.match(err.message, /expected ONLY 8 programs total|EXACTLY 16 compileShader/);
      return true;
    },
    'fallback-recompile mutant detected by exact 8-program / 16-compile count guard',
  );
  assert.equal(mA.createdPrograms.length, 16, 'verified the mutant actually executed the 32-compile / 16-link fallback path');

  // Mutant B: missing KHR fails open by returning false instead of throwing.
  const failOpenMutant = await loadMutantBlur('fail-open-khr-mutant', (src) => src.replace(
    [
      '    throw compositePrewarmError(',
      "      'COMPOSITE_PREWARM_KHR_UNAVAILABLE',",
      "      'composite prewarm requires KHR_parallel_shader_compile with COMPLETION_STATUS_KHR',",
      '    );',
    ].join('\n'),
    '    return false;',
  ));
  const mB = makePrewarmGL({ hasExtension: false });
  assert.throws(
    () => {
      assert.throws(() => bridge(failOpenMutant)(mB.gl, mB.opts()), assertPrewarmCode('COMPOSITE_PREWARM_KHR_UNAVAILABLE'));
    },
    assert.AssertionError,
    'missing-KHR fail-open mutant fails assert.throws with specific code',
  );

  // Mutant C: failure cleanup skips deleting programs (leaks programs on failure).
  const leakMutant = await loadMutantBlur('leak-programs-on-failure-mutant', (src) => src.replace(
    '        gl.deleteProgram(program);',
    '        void program;',
  ));
  const mC = makePrewarmGL({ failLinkAt: 2 });
  assert.equal(bridge(leakMutant)(mC.gl, mC.opts()), true);
  mC.markAllComplete(true);
  mC.timers.step();
  assert.throws(
    () => assertZeroLeaksAndTimers(mC, 'mutant leak check', 8),
    assert.AssertionError,
    'leak-on-failure mutant caught by zero-leaked-programs assertion',
  );
  assert.equal(mC.env.state.programs.size, 8, 'mutant demonstrably leaked all 8 failed programs');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import * as parallelLinkModule from '../../src/air-render/parallel-link.mjs';
import { startParallelProgramLinkWarmup } from '../../src/air-render/parallel-link.mjs';

test('parallel-link module surface: legacy adapter warmup API removed and retained bridge present', () => {
  assert.equal('startAdapterParallelProgramWarmup' in parallelLinkModule, false);
  assert.equal(globalThis[Symbol.for('air.adapter.parallel-warmup')], undefined);
  assert.equal(typeof globalThis[Symbol.for('air.adapter.retained-composite-prewarm')]?.startRetainedCompositePrewarm, 'function');
});

function createMockGl({ hasExt = true, linkOk = true } = {}) {
  const COMPLETION_STATUS_KHR = 0x91b1;
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    COMPLETION_STATUS_KHR,
    calls: [],
    scheduledStatusCalls: 0,
    linkStatusCalls: 0,
    shaderStatusCalls: 0,
    paramQueries: 0,
    deleteProgramCount: 0,
    deleteShaderCount: 0,
    ext: hasExt ? { COMPLETION_STATUS_KHR } : null,
  };
  gl.record = (name, args) => { gl.calls.push({ name, args }); };
  gl.completionResults = [];
  gl.defaultCompletion = true;

  gl.createShader = (type) => {
    const shader = { kind: 'shader', type, source: '', deleted: 0 };
    gl.record('createShader', [type, shader]);
    return shader;
  };
  gl.shaderSource = (shader, src) => { shader.source = src; gl.record('shaderSource', [shader, src]); };
  gl.compileShader = (shader) => { gl.record('compileShader', [shader]); };
  gl.createProgram = () => {
    const program = { kind: 'program', shaders: [], deleted: 0 };
    gl.record('createProgram', [program]);
    return program;
  };
  gl.attachShader = (program, shader) => { program.shaders.push(shader); gl.record('attachShader', [program, shader]); };
  gl.linkProgram = (program) => { gl.record('linkProgram', [program]); };
  gl.getExtension = (name) => { gl.record('getExtension', [name]); return name === 'KHR_parallel_shader_compile' ? gl.ext : null; };
  gl.getProgramParameter = (program, pname) => {
    gl.paramQueries += 1;
    gl.record('getProgramParameter', [program, pname]);
    if (pname === gl.LINK_STATUS) {
      gl.linkStatusCalls += 1;
      return linkOk;
    }
    if (gl.ext && pname === gl.ext.COMPLETION_STATUS_KHR) {
      gl.scheduledStatusCalls += 1;
      if (gl.completionResults.length > 0) return gl.completionResults.shift();
      return gl.defaultCompletion;
    }
    return false;
  };
  gl.getShaderParameter = (shader, pname) => {
    gl.paramQueries += 1;
    gl.shaderStatusCalls += 1;
    gl.record('getShaderParameter', [shader, pname]);
    return true;
  };
  gl.getParameter = (pname) => { gl.paramQueries += 1; gl.record('getParameter', [pname]); return null; };
  gl.deleteProgram = (p) => { p.deleted += 1; gl.deleteProgramCount += 1; gl.record('deleteProgram', [p]); };
  gl.deleteShader = (s) => { s.deleted += 1; gl.deleteShaderCount += 1; gl.record('deleteShader', [s]); };
  return gl;
}

function createManualScheduler() {
  const queue = [];
  const everyCallback = [];
  let nextId = 1;
  let fakeNow = 0;
  return {
    queue,
    everyCallback,
    get fakeNow() { return fakeNow; },
    advance(ms) { fakeNow += ms; },
    setTimeoutFn(fn, ms) {
      const entry = { id: nextId++, fn, ms, cancelled: false };
      queue.push(entry);
      everyCallback.push(entry);
      return entry.id;
    },
    clearTimeoutFn(id) {
      for (const entry of queue) {
        if (entry.id === id) entry.cancelled = true;
      }
    },
    pending() { return queue.filter((e) => !e.cancelled && !e.fired); },
    flushOne() {
      const next = queue.find((e) => !e.cancelled && !e.fired);
      if (!next) return false;
      next.fired = true;
      fakeNow += next.ms;
      next.fn();
      return true;
    },
  };
}

function isSettledFlag(promise) {
  const box = { settled: false, value: undefined, rejected: false };
  promise.then(
    (v) => { box.settled = true; box.value = v; },
    (err) => { box.settled = true; box.rejected = true; box.value = err; },
  );
  return box;
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test('parallel-link: posting phase performs zero status queries and schedules exactly one timer', async () => {
  const gl = createMockGl();
  const sched = createManualScheduler();
  const handle = startParallelProgramLinkWarmup(gl, 'void main(){} //vs', 'void main(){} //fs', {
    setTimeoutFn: sched.setTimeoutFn,
    clearTimeoutFn: sched.clearTimeoutFn,
  });
  assert.ok(handle && typeof handle.done === 'object' && typeof handle.cancel === 'function');
  assert.ok(Object.isFrozen(handle), 'handle is frozen');
  assert.equal(gl.paramQueries, 0, 'zero getParameter/getProgramParameter/getShaderParameter before any tick');
  assert.equal(gl.getProgramParameter && gl.linkStatusCalls, 0);
  assert.equal(gl.shaderStatusCalls, 0);
  assert.equal(sched.pending().length, 1, 'exactly one timer pending before cancel');
  const names = gl.calls.map((c) => c.name);
  assert.deepEqual(names.filter((n) => n === 'compileShader').length, 2);
  assert.equal(names.filter((n) => n === 'linkProgram').length, 1);
  handle.cancel();
  assert.equal(await handle.done, false);
  assert.equal(gl.paramQueries, 0, 'cancel performs zero blocking GL queries');
});

test('parallel-link: polls COMPLETION_STATUS_KHR non-blocking until true, then checks LINK_STATUS once and cleans up once', async () => {
  const gl = createMockGl();
  gl.completionResults = [false, false, true];
  const sched = createManualScheduler();
  const handle = startParallelProgramLinkWarmup(gl, 'vs-src', 'fs-src', {
    setTimeoutFn: sched.setTimeoutFn,
    clearTimeoutFn: sched.clearTimeoutFn,
    pollIntervalMs: 25,
  });
  const state = isSettledFlag(handle.done);
  await flushMicrotasks();
  assert.equal(state.settled, false, 'not resolved before completion');

  assert.equal(sched.flushOne(), true);
  await flushMicrotasks();
  assert.equal(gl.scheduledStatusCalls, 1);
  assert.equal(gl.linkStatusCalls, 0, 'LINK_STATUS never queried while COMPLETION_STATUS_KHR is false');
  assert.equal(state.settled, false);

  assert.equal(sched.flushOne(), true);
  await flushMicrotasks();
  assert.equal(gl.scheduledStatusCalls, 2);
  assert.equal(gl.linkStatusCalls, 0);
  assert.equal(state.settled, false);
  assert.equal(sched.pending().length, 1, 'still one polling timer pending');

  assert.equal(sched.flushOne(), true);
  await flushMicrotasks();
  assert.equal(state.settled, true);
  assert.equal(state.rejected, false);
  assert.equal(state.value, true);
  assert.equal(gl.linkStatusCalls, 1, 'LINK_STATUS queried exactly once after completion');

  const tempProgram = gl.calls.find((c) => c.name === 'createProgram').args[0];
  const tempShaders = gl.calls.filter((c) => c.name === 'createShader').map((c) => c.args[1]);
  assert.equal(tempProgram.deleted, 1, 'temporary program deleted exactly once');
  assert.ok(tempShaders.every((s) => s.deleted === 1), 'both temporary shaders deleted exactly once');
  assert.equal(gl.deleteProgramCount, 1);
  assert.equal(gl.deleteShaderCount, 2);
  assert.equal(sched.pending().length, 0, 'no timer scheduled after completion');

  // Calling cancel after completion is a no-op and deletes nothing again.
  handle.cancel();
  handle.cancel();
  await flushMicrotasks();
  assert.equal(gl.deleteProgramCount, 1);
  assert.equal(gl.deleteShaderCount, 2);
  assert.equal(await handle.done, true);
});

test('parallel-link: link failure resolves false (never rejects) and still cleans all temporary objects', async () => {
  const gl = createMockGl({ linkOk: false });
  gl.completionResults = [false, true];
  const sched = createManualScheduler();
  const handle = startParallelProgramLinkWarmup(gl, 'vs', 'fs', {
    setTimeoutFn: sched.setTimeoutFn,
    clearTimeoutFn: sched.clearTimeoutFn,
  });
  sched.flushOne();
  sched.flushOne();
  assert.equal(await handle.done, false);
  assert.equal(gl.linkStatusCalls, 1);
  assert.equal(gl.deleteProgramCount, 1);
  assert.equal(gl.deleteShaderCount, 2);
  assert.equal(sched.pending().length, 0);
});

test('parallel-link: cancel is idempotent, resolves false once and makes late callbacks perform zero GL calls', async () => {
  const gl = createMockGl();
  gl.defaultCompletion = false;
  const sched = createManualScheduler();
  const handle = startParallelProgramLinkWarmup(gl, 'vs', 'fs', {
    setTimeoutFn: sched.setTimeoutFn,
    clearTimeoutFn: sched.clearTimeoutFn,
  });
  assert.equal(sched.flushOne(), true); // one pending tick, still incomplete
  const savedCallbacks = sched.everyCallback.map((e) => e.fn);
  const callsBeforeCancel = gl.calls.length;
  handle.cancel();
  handle.cancel();
  handle.cancel();
  assert.equal(await handle.done, false);
  assert.equal(gl.deleteProgramCount, 1, 'cancel deletes temporary program once');
  assert.equal(gl.deleteShaderCount, 2, 'cancel deletes temporary shaders once');
  const callsAfterCancel = gl.calls.length;
  assert.ok(callsAfterCancel > callsBeforeCancel);
  for (const cb of savedCallbacks) cb();
  assert.equal(gl.calls.length, callsAfterCancel, 'late timer callbacks after cancel touch no GL methods at all');
  assert.equal(sched.pending().length, 0);
  assert.equal(await handle.done, false);
});

test('parallel-link: no extension fallback checks LINK_STATUS on first async tick', async () => {
  const gl = createMockGl({ hasExt: false });
  const sched = createManualScheduler();
  const handle = startParallelProgramLinkWarmup(gl, 'vs', 'fs', {
    setTimeoutFn: sched.setTimeoutFn,
    clearTimeoutFn: sched.clearTimeoutFn,
  });
  assert.equal(gl.linkStatusCalls, 0, 'no synchronous LINK_STATUS even without extension');
  sched.flushOne();
  assert.equal(await handle.done, true);
  assert.equal(gl.linkStatusCalls, 1);
  assert.equal(gl.scheduledStatusCalls, 0);
  assert.equal(gl.deleteProgramCount, 1);
  assert.equal(gl.deleteShaderCount, 2);
  assert.equal(sched.pending().length, 0);
});

test('parallel-link: timeout resolves false once and stops scheduling further ticks', async () => {
  const gl = createMockGl();
  gl.defaultCompletion = false;
  const sched = createManualScheduler();
  const handle = startParallelProgramLinkWarmup(gl, 'vs', 'fs', {
    setTimeoutFn: sched.setTimeoutFn,
    clearTimeoutFn: sched.clearTimeoutFn,
    pollIntervalMs: 10,
    timeoutMs: 35,
    now: () => sched.fakeNow,
  });
  assert.equal(sched.flushOne(), true); // fakeNow = 10
  assert.equal(sched.flushOne(), true); // fakeNow = 20
  assert.equal(sched.flushOne(), true); // fakeNow = 30 (< 35)
  assert.equal(sched.pending().length, 1);
  assert.equal(sched.flushOne(), true); // fakeNow = 40 (>= 35) -> timeout
  assert.equal(await handle.done, false);
  assert.equal(sched.pending().length, 0, 'timeout stops scheduling');
  assert.equal(gl.linkStatusCalls, 0, 'timeout never queries LINK_STATUS');
  assert.equal(gl.deleteProgramCount, 1);
  assert.equal(gl.deleteShaderCount, 2);
  const callsAtTimeout = gl.calls.length;
  handle.cancel();
  for (const entry of sched.everyCallback) entry.fn();
  assert.equal(gl.calls.length, callsAtTimeout);
});

test('parallel-link: throwing status queries during polling never trigger LINK_STATUS and never reject', async () => {
  const gl = createMockGl();
  const origGet = gl.getProgramParameter;
  let throwTimes = 2;
  gl.getProgramParameter = (program, pname) => {
    if (pname === gl.ext.COMPLETION_STATUS_KHR && throwTimes > 0) {
      throwTimes -= 1;
      gl.record('getProgramParameter', [program, pname]);
      throw new Error('transient ANGLE failure');
    }
    return origGet(program, pname);
  };
  const sched = createManualScheduler();
  const handle = startParallelProgramLinkWarmup(gl, 'vs', 'fs', {
    setTimeoutFn: sched.setTimeoutFn,
    clearTimeoutFn: sched.clearTimeoutFn,
  });
  sched.flushOne();
  sched.flushOne();
  assert.equal(gl.linkStatusCalls, 0, 'thrown COMPLETION_STATUS_KHR is treated as not-yet-complete, not as linked');
  assert.equal(sched.pending().length, 1);
  sched.flushOne();
  assert.equal(await handle.done, true);
  assert.equal(gl.linkStatusCalls, 1);
});

test('parallel-link: submission errors, null program and missing methods all fail open without throwing', async () => {
  // createProgram returns null
  const glNull = createMockGl();
  glNull.createProgram = () => null;
  const h1 = startParallelProgramLinkWarmup(glNull, 'vs', 'fs');
  assert.equal(await h1.done, false);
  assert.equal(glNull.deleteShaderCount, 2, 'both already-created shaders cleaned when createProgram returns null');
  assert.equal(glNull.deleteProgramCount, 0);
  assert.equal(glNull.paramQueries, 0);

  // linkProgram throws
  const glThrow = createMockGl();
  glThrow.linkProgram = () => { throw new Error('linkProgram boom'); };
  const h2 = startParallelProgramLinkWarmup(glThrow, 'vs', 'fs');
  assert.equal(await h2.done, false);
  assert.equal(glThrow.deleteProgramCount, 1);
  assert.equal(glThrow.deleteShaderCount, 2);
  assert.equal(glThrow.paramQueries, 0);

  // createShader throws mid-way
  const glVsThrow = createMockGl();
  const origCreateShader = glVsThrow.createShader;
  let count = 0;
  glVsThrow.createShader = (type) => {
    count += 1;
    if (count === 2) throw new Error('second createShader failed');
    return origCreateShader(type);
  };
  assert.equal(await startParallelProgramLinkWarmup(glVsThrow, 'vs', 'fs').done, false);
  assert.equal(glVsThrow.deleteShaderCount, 1);
  assert.equal(glVsThrow.paramQueries, 0);

  // missing required GL method
  const glMissing = createMockGl();
  glMissing.linkProgram = undefined;
  assert.equal(await startParallelProgramLinkWarmup(glMissing, 'vs', 'fs').done, false);
  assert.equal(glMissing.calls.length, 0, 'no GL calls issued when required API is missing');

  // null gl
  assert.equal(await startParallelProgramLinkWarmup(null, 'vs', 'fs').done, false);

  // setTimeoutFn throwing during schedule
  const glTimerThrow = createMockGl();
  assert.equal(await startParallelProgramLinkWarmup(glTimerThrow, 'vs', 'fs', {
    setTimeoutFn: () => { throw new Error('no timers'); },
  }).done, false);
  assert.equal(glTimerThrow.deleteProgramCount, 1);
  assert.equal(glTimerThrow.deleteShaderCount, 2);

  // Hostile deleteProgram / deleteShader throwing must not reject or escape.
  const glDelThrow = createMockGl({ hasExt: false });
  glDelThrow.deleteProgram = () => { throw new Error('deleteProgram failed'); };
  glDelThrow.deleteShader = () => { throw new Error('deleteShader failed'); };
  assert.equal(await startParallelProgramLinkWarmup(glDelThrow, 'vs', 'fs', {
    setTimeoutFn: (fn) => { fn(); return 1; },
    clearTimeoutFn: () => {},
  }).done, true);
});

import { createFakeEnv, createMockGL2, createStubAssemblyFactory } from '../air-web-boot/helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';

const HTML = '<html><body><div>hi</div></body></html>';
const BAKED = bakeCssTextsToPrecompiledTable([]);
const RULE_OPTS = { precompiledRules: BAKED.bytes, keyframes: BAKED.keyframes };

test('boot wiring: custom deps.createAssembly never triggers early warmup GL acquisition', async () => {
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let assemblyStarted = false;
  let preAssemblyGlCalls = 0;
  let totalGlCalls = 0;
  const baseStub = createStubAssemblyFactory({});
  const wrappedAssembly = async (opts) => {
    assemblyStarted = true;
    return baseStub(opts);
  };
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: HTML,
      ...RULE_OPTS,
      deps: {
        createAssembly: wrappedAssembly,
        getSharedWebGL2: () => {
          totalGlCalls += 1;
          if (!assemblyStarted) preAssemblyGlCalls += 1;
          return envBundle.gl;
        },
      },
    },
  });
  try {
    await boot.init();
    assert.equal(preAssemblyGlCalls, 0, 'mock createAssembly boot never calls getSharedGL before assembly creation');
    assert.ok(totalGlCalls >= 1, 'normal post-assembly getSharedGL still runs unchanged');
  } finally {
    boot.dispose();
  }
});

test('boot wiring: disableShaderWarmup skips pre-assembly warmup GL acquisition even on real-assembly branch', async () => {
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let preLoadGlCalls = 0;
  let loadCoreCalled = false;
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: HTML,
      ...RULE_OPTS,
      disableShaderWarmup: true,
      // loadCoreWasm runs early in runInit (after early warmup position).
      // When disableShaderWarmup is true, zero getSharedWebGL2 calls should have happened before it.
      fetchBytes: async (url) => {
        if (String(url).includes('.wasm')) {
          loadCoreCalled = true;
          throw new Error('stop after early warmup position');
        }
        return new Uint8Array(8);
      },
      deps: {
        getSharedWebGL2: () => {
          if (!loadCoreCalled) preLoadGlCalls += 1;
          return envBundle.gl;
        },
      },
    },
  });
  try {
    await assert.rejects(boot.init());
    assert.equal(loadCoreCalled, true, 'reached early unified-core load stage after warmup position');
    assert.equal(preLoadGlCalls, 0, 'disableShaderWarmup prevents early warmup getSharedGL acquisition');
  } finally {
    boot.dispose();
  }
});

test('boot wiring: default real-assembly branch acquires shared GL early (or fails open) and cancels on init failure', async () => {
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let preLoadGlCalls = 0;
  let loadCoreCalled = false;
  const before = envBundle.gl.callsOf('compileShader').length;
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: HTML,
      ...RULE_OPTS,
      // Leave disableShaderWarmup unset (default enabled) on the real-assembly branch
      // (deps.createAssembly undefined -> createAir1RuntimeAssembly).
      fetchBytes: async (url) => {
        if (String(url).includes('.wasm')) {
          loadCoreCalled = true;
          throw new Error('stop after early warmup position');
        }
        return new Uint8Array(8);
      },
      deps: {
        getSharedWebGL2: () => {
          if (!loadCoreCalled) preLoadGlCalls += 1;
          return envBundle.gl;
        },
      },
    },
  });
  try {
    await assert.rejects(boot.init());
    assert.equal(loadCoreCalled, true, 'reached early unified-core load stage after warmup position');
    assert.equal(preLoadGlCalls, 1, 'default real assembly path acquired shared GL early for warmup');
    const after = envBundle.gl.callsOf('compileShader').length;
    assert.ok(after >= before + 2, 'warmup compiled vs+fs on the shared GL');
    // cleanupResources cancelled the pending handle -> temporary program/shaders deleted once.
    assert.ok(envBundle.gl.callsOf('deleteProgram').length >= 1, 'pending warmup program cleaned up on teardown');
  } finally {
    boot.dispose();
  }
});

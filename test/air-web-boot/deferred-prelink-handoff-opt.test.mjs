import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startParallelProgramCompileLink } from '../../src/air-render/parallel-link.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER } from '../../src/air-render/shaders.mjs';
import { createCompositePrograms, shaderSources } from '../../src/air-composite/blur.mjs';
import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createFakeEnv, createMockGL2, createFetchTable } from './helpers.mjs';

const BASE_SHA = 'fcc9208285b504b7c36f6a04b1ce5bb8b25b2989';
const BASE = 'https://games.test/deferred-prelink/index.html';
const HTML = '<html><body><div style="width:40px;height:20px;background:#336699">hello</div></body></html>';
const COMPLETION_STATUS_KHR = 0x91b1;
const PARALLEL_LINK_INTERNAL = Symbol.for('air.parallelLink.internal');
const DEFERRED_HANDLE_KEY = Symbol.for('air.renderer.deferredProgramHandle');
const ADAPTER_BRIDGE_KEY = Symbol.for('air.adapter.parallel-warmup');
const EXPECTED_UNIFORM_KEYS = ['clipScroll', 'clipTable', 'dpr', 'gradTable', 'texture', 'viewport'];

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const BOOT_DIR = path.join(REPO_ROOT, 'src', 'air-web-boot');
const BOOT_REL = 'src/air-web-boot/boot.mjs';

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

function rewriteBootSource(source) {
  return source
    .replace(/(from\s+)(['"])(\.\.?\/[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(path.join(BOOT_DIR, spec)).href}'`)
    .replace(/(import\s*\(\s*)(['"])(\.\.?\/[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(path.join(BOOT_DIR, spec)).href}'`);
}

function loadBootModuleFromSource(source, tag) {
  const dir = mkdtempSync(path.join(tmpdir(), `m1114-deferred-${tag}-`));
  tempDirs.push(dir);
  const file = path.join(dir, `boot-${tag}.mjs`);
  writeFileSync(file, rewriteBootSource(source), 'utf8');
  return import(pathToFileURL(file).href);
}

function replaceOnce(source, needle, replacement, label) {
  const idx = source.indexOf(needle);
  assert.notEqual(idx, -1, `mutation anchor must exist: ${label}`);
  assert.equal(source.indexOf(needle, idx + needle.length), -1, `mutation anchor must be unique: ${label}`);
  return source.slice(0, idx) + replacement + source.slice(idx + needle.length);
}

function instrumentSlowGateGl({ completionDefault = false, failFirstLink = false } = {}) {
  const gl = createMockGL2({});
  const programs = [];
  const deletedPrograms = [];
  const uniformQueries = [];
  let linkCount = 0;
  let compileShaderCount = 0;
  let completionGate = completionDefault;
  let linkStatusQueries = 0;
  let linkSettled = false;

  gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null);
  const origCreateProgram = gl.createProgram.bind(gl);
  gl.createProgram = () => {
    const p = origCreateProgram();
    p.__index = programs.length;
    p.__deleteCalls = 0;
    programs.push(p);
    return p;
  };
  const origCompileShader = gl.compileShader.bind(gl);
  gl.compileShader = (s) => {
    compileShaderCount += 1;
    return origCompileShader(s);
  };
  const origLinkProgram = gl.linkProgram.bind(gl);
  gl.linkProgram = (p) => {
    linkCount += 1;
    p.__linkIndex = linkCount;
    if (failFirstLink && linkCount === 1) {
      p.linked = false;
      return;
    }
    return origLinkProgram(p);
  };
  gl.getProgramParameter = (p, pname) => {
    if (pname === COMPLETION_STATUS_KHR) return completionGate;
    if (pname === gl.LINK_STATUS) {
      linkStatusQueries += 1;
      if (p.__linkIndex === 1) linkSettled = true;
      return p.linked !== false;
    }
    return true;
  };
  const origDeleteProgram = gl.deleteProgram.bind(gl);
  gl.deleteProgram = (p) => {
    if (p) {
      p.__deleteCalls = (p.__deleteCalls || 0) + 1;
      deletedPrograms.push(p);
    }
    return origDeleteProgram(p);
  };
  const origGetUniformLocation = gl.getUniformLocation.bind(gl);
  gl.getUniformLocation = (p, name) => {
    if (completionGate === false && p === programs[0]) {
      throw new Error('SYNC_BLOCK_ON_LINKING_PROGRAM');
    }
    uniformQueries.push({ program: p, name });
    return origGetUniformLocation(p, name);
  };
  const origUseProgram = gl.useProgram.bind(gl);
  gl.useProgram = (p) => {
    if (completionGate === false && p && p === programs[0]) {
      throw new Error('SYNC_BLOCK_ON_LINKING_PROGRAM');
    }
    return origUseProgram(p);
  };
  const origDrawArraysInstanced = gl.drawArraysInstanced.bind(gl);
  gl.drawArraysInstanced = (mode, first, count, instanceCount) => {
    if (completionGate === false && gl.state.currentProgram && gl.state.currentProgram === programs[0]) {
      throw new Error('SYNC_BLOCK_ON_LINKING_PROGRAM');
    }
    return origDrawArraysInstanced(mode, first, count, instanceCount);
  };

  return {
    gl,
    programs,
    deletedPrograms,
    uniformQueries,
    get linkCount() { return linkCount; },
    get compileShaderCount() { return compileShaderCount; },
    get linkStatusQueries() { return linkStatusQueries; },
    get linkSettled() { return linkSettled; },
    openCompletion() { completionGate = true; },
    programsUsedBeforeReady() {
      return gl.state.programsUsed.find((p) => p === programs[0]);
    },
  };
}

const BAKED = bakeCssTextsToPrecompiledTable([]);
const TEST_CORE_WASM = readFileSync(path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
const TEST_FONT_ASSET = encodeFontAsset({
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 1000,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  faceIndex: 0,
  fontHash: 0x05ec1735,
  codePoints: Array.from({ length: 95 }, (_v, i) => 0x20 + i),
  advancesUnits: Array.from({ length: 95 }, () => 500),
});

function bootReal(createBoot, gl, extraOptions = {}) {
  const envBundle = createFakeEnv({ gl });
  const fetchTable = createFetchTable({ [BASE]: HTML });
  return {
    envBundle,
    boot: createBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchText: fetchTable.fetchText,
      fetchBytes: fetchTable.fetchBytes,
      options: {
        precompiledRules: BAKED.bytes,
        keyframes: BAKED.keyframes,
        coreWasm: TEST_CORE_WASM,
        fontAsset: TEST_FONT_ASSET,
        deps: { getSharedWebGL2: () => gl },
        ...extraOptions,
      },
    }),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, maxMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > maxMs) throw new Error('waitUntil timed out');
    await sleep(5);
  }
}

test('(a) slow GPU link (strict non-blocking mock): overlay skips draw while pending with zero program touches, game rAF drains run, then materializes same program once ready', async () => {
  const rec = instrumentSlowGateGl({ completionDefault: false });
  const { boot } = bootReal(createAirGameBoot, rec.gl);
  const order = [];
  const origLinkProgram = rec.gl.linkProgram;
  rec.gl.linkProgram = (p) => {
    if (order.length === 0) order.push('link-posted');
    return origLinkProgram(p);
  };
  const origGetProgramParameter = rec.gl.getProgramParameter;
  rec.gl.getProgramParameter = (p, pname) => {
    const val = origGetProgramParameter(p, pname);
    if (pname === rec.gl.LINK_STATUS && p.__linkIndex === 1 && !order.includes('link-done')) {
      order.push('link-done');
    }
    return val;
  };

  try {
    await boot.init();
    order.push('init-done');
    assert.equal(rec.linkSettled, false, 'link was NOT complete when boot.init() resolved');
    assert.equal(boot.state, 'ready', 'boot reached ready state while link still pending');

    const renderer = boot.runtimeHandle.renderer;
    assert.ok(renderer, 'real assembly renderer created before link completed');
    assert.equal(renderer.program, null, 'renderer constructor did not block on or materialize pending link');
    assert.equal(renderer._uniforms, null, 'uniform locations not queried while link pending');
    assert.equal(rec.uniformQueries.length, 0, 'zero getUniformLocation calls during non-blocking init');
    assert.equal(renderer._builtinShaderClipActive, true, 'deferred builtin program keeps builtin shader clip active');
    assert.equal(renderer._ownsProgram, true);
    assert.equal(rec.linkStatusQueries, 0, 'zero LINK_STATUS queries while pending');

    await boot.start();
    order.push('start-done');
    assert.equal(rec.linkSettled, false, 'boot.start() resolved while link still pending');
    assert.equal(boot.started, true, 'boot.start() started frame loop before link finished');

    // Pending phase: real-GPU-strict mock throws on ANY getUniformLocation/useProgram/draw
    // touching the linking program. Multiple renders must neither throw nor touch it.
    let gameCbCount = 0;
    for (let f = 1; f <= 4; f += 1) {
      boot.frameQueue.add(() => {
        gameCbCount += 1;
        order.push(`game-cb-${f}`);
      });
      const res = boot.render(f * 16);
      order.push(`after-render-${f}`);
      assert.equal(res.rendered, false, `pending render #${f} reports rendered:false (overlay not drawn yet)`);
      assert.equal(boot.lastFrame.rendered, false, `boot.lastFrame.rendered stays false during pending render #${f}`);
      assert.equal(boot.lastFrame.reason, 'program-link-pending');
      assert.ok(!boot.lastFrame.error, 'pending overlay skip is not an error frame');
      assert.equal(renderer.program, null, 'renderer.program remains null while link pending');
      assert.equal(rec.uniformQueries.length, 0, `zero getUniformLocation on linking program during pending render #${f}`);
    }

    assert.ok(gameCbCount >= 1, `game rAF callbacks drained >=1 times before link done (got ${gameCbCount})`);
    assert.equal(gameCbCount, 4, 'game rAF queue drained every pending tick');
    assert.equal(rec.linkSettled, false, 'all pending renders + game drains completed before link done');
    assert.equal(rec.programs.length, 1, 'exactly one WebGLProgram created; renderer never compiled a second program');
    assert.equal(rec.linkCount, 1, 'linkProgram called exactly once across init/start/pending renders');
    assert.equal(rec.linkStatusQueries, 0, 'still zero LINK_STATUS queries during pending');
    assert.equal(rec.programsUsedBeforeReady(), undefined, 'never used the pending early program before completion');

    rec.openCompletion();
    await waitUntil(() => order.includes('link-done'));
    await sleep(10);
    assert.equal(rec.linkStatusQueries, 1, 'LINK_STATUS queried once by handle tick after COMPLETION_STATUS_KHR true');

    const drawsBeforeReadyRender = rec.gl.state.draws.length;
    const readyRes = boot.render(100);
    order.push('after-ready-render');
    assert.equal(readyRes.rendered, true, 'render after link ready reports rendered:true');
    assert.equal(boot.lastFrame.rendered, true, 'boot.lastFrame.rendered true once overlay really rendered');
    assert.equal(renderer.program, rec.programs[0], 'materialized renderer.program is the exact early-linked WebGLProgram');
    assert.deepEqual(Object.keys(renderer._uniforms).sort(), EXPECTED_UNIFORM_KEYS, 'materialized _uniforms keys match prelinked path');
    assert.ok(rec.uniformQueries.length >= EXPECTED_UNIFORM_KEYS.length, 'uniform locations queried once at materialization');
    assert.ok(rec.uniformQueries.every((q) => q.program === rec.programs[0]), 'uniform queries all target the early program');
    assert.ok(rec.gl.state.draws.length > drawsBeforeReadyRender, 'overlay really issued draw calls once program ready');
    assert.equal(rec.linkCount, 1, 'still exactly one linkProgram for the whole boot');
    assert.equal(rec.programs.length, 1, 'still only one WebGLProgram created');
    assert.equal(rec.programs[0].__deleteCalls, 0, 'transferred program never deleted before dispose');

    assert.deepEqual(order.slice(0, 3), ['link-posted', 'init-done', 'start-done']);
    const linkDoneIdx = order.indexOf('link-done');
    assert.ok(linkDoneIdx > order.indexOf('after-render-4'), 'all 4 pending renders happened strictly before link-done');
    assert.ok(linkDoneIdx < order.indexOf('after-ready-render'), 'materialization render happened after link-done');
  } finally {
    rec.openCompletion();
    boot.dispose();
  }
  assert.equal(rec.programs[0].__deleteCalls, 1, 'dispose deletes materialized program exactly once');
});

test('(b) fast GPU link (first poll tick within budget): takes original takeProgram path and matches baseline prelinked renderer state', async () => {
  const rec = instrumentSlowGateGl({ completionDefault: true });
  const { boot } = bootReal(createAirGameBoot, rec.gl);
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(rec.programs.length, 1, 'only one program created for fast link');
    assert.equal(rec.linkCount, 1, 'linkProgram called once');
    assert.equal(renderer.program, rec.programs[0], 'fast link path assigns prelinked program synchronously during init');
    assert.deepEqual(Object.keys(renderer._uniforms).sort(), EXPECTED_UNIFORM_KEYS, 'fast path _uniforms keys match deferred materialized keys');
    assert.equal(renderer._builtinShaderClipActive, true);
    assert.equal(renderer._ownsProgram, true);
    assert.equal(renderer._deferredProgramHandle, null, 'fast path leaves no pending deferred handle');
    assert.equal(rec.programs[0].__deleteCalls, 0, 'transferred fast program not deleted before dispose');
  } finally {
    boot.dispose();
  }
  assert.equal(rec.programs[0].__deleteCalls, 1, 'dispose deletes fast prelinked program once');
});

test('(c) slow link that later fails LINK_STATUS: deferred materialization fails closed with typed error, single cleanup, zero fallback compile', async () => {
  // c1: direct renderer path — failed handle cancelled/cleaned at most once, zero compileShader failed-linkState probe.
  {
    const gl = createMockGL2({});
    const handle = {
      cancelCalls: 0,
      cancel() { this.cancelCalls += 1; },
      takeProgram() { return null; },
    };
    handle[PARALLEL_LINK_INTERNAL] = Object.freeze({
      linkState: () => 'failed',
      isProgramTransferred: () => false,
    });
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: handle });
    assert.throws(() => renderer.beginFrame(), (err) => {
      assert.equal(err.name, 'DeferredProgramError');
      assert.equal(err.code, 'PROGRAM_LINK_FAILED');
      return true;
    });
    assert.equal(handle.cancelCalls, 1, 'failed deferred handle cancelled exactly once');
    assert.equal(renderer._deferredProgramHandle, null);
    assert.equal(renderer.program, null, 'no fallback program materialized');
    assert.throws(() => renderer.drawPlan({ count: 2 }, { instanceCount: 2 }), (err) => err && err.code === 'PROGRAM_LINK_FAILED');
    assert.equal(handle.cancelCalls, 1, 'repeated failure rethrow never cancels a second time');
    renderer.dispose();
    renderer.dispose();
    assert.equal(handle.cancelCalls, 1, 'dispose after failure never double-cancels');
    assert.equal(gl.callsOf('compileShader').length, 0, 'zero compileShader calls across failure and dispose');
    assert.equal(gl.callsOf('linkProgram').length, 0, 'zero linkProgram calls across failure and dispose');
  }

  // c2: real boot deferred path — late LINK_STATUS failure surfaces fail-closed through boot.render and adapter-visible lastFrame.code,
  // handle cleaned once (no extra cancel, no double delete), and ZERO compileShader/linkProgram after initial prelink.
  const rec = instrumentSlowGateGl({ completionDefault: false, failFirstLink: true });
  const { boot } = bootReal(createAirGameBoot, rec.gl, { throwOnFrameError: true });
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(renderer.program, null, 'link still pending past budget, renderer deferred');
    assert.equal(rec.programs.length, 1);
    assert.equal(rec.compileShaderCount, 2, 'only the initial prelink vs+fs compiled');
    assert.equal(rec.linkCount, 1);

    rec.openCompletion();
    await waitUntil(() => rec.linkSettled || rec.deletedPrograms.length > 0);
    await sleep(30);
    assert.equal(rec.programs[0].__deleteCalls, 1, 'failed early link deleted its temporary program once by finish');
    assert.equal(renderer.program, null, 'renderer did not auto-poll; still unmaterialized until first use');

    let caught = null;
    try {
      boot.render(64);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'boot.render threw fail-closed typed error when deferred link failed');
    assert.equal(caught.name, 'AirWebBootError');
    assert.equal(caught.code, 'PROGRAM_LINK_FAILED');
    assert.equal(caught.details.deferredProgramCode, 'PROGRAM_LINK_FAILED');
    assert.ok(caught.cause && caught.cause.code === 'PROGRAM_LINK_FAILED', 'typed AirWebBootError preserves cause to failing assembly frame result');
    assert.equal(boot.lastFrame.rendered, false, 'failed deferred frame never marked rendered:true');
    assert.equal(boot.lastFrame.code, 'PROGRAM_LINK_FAILED', 'boot.lastFrame.code carries typed fail-closed code for adapter failAdapter');
    assert.ok(boot.errors.some((entry) => entry.phase === 'frame' && entry.code === 'PROGRAM_LINK_FAILED'), 'boot.errors records frame failure with typed code');
    assert.equal(renderer.program, null, 'renderer.program remains null — no fail-open fallback program');
    assert.equal(renderer._uniforms, null, 'uniform locations never queried for fallback program');
    assert.equal(rec.programs.length, 1, 'no second WebGLProgram created after deferred link failure');
    assert.equal(rec.compileShaderCount, 2, 'zero new compileShader after initial prelink compile');
    assert.equal(rec.linkCount, 1, 'zero new linkProgram after initial prelink link');

    assert.throws(() => renderer.beginFrame(), (err) => err && err.code === 'PROGRAM_LINK_FAILED', 'renderer handle failure stays sticky');
    assert.equal(rec.programs.length, 1);
    assert.equal(rec.compileShaderCount, 2);
  } finally {
    boot.dispose();
    boot.dispose();
  }
  assert.equal(rec.programs.length, 1, 'dispose never creates a fallback program');
  assert.equal(rec.programs[0].__deleteCalls, 1, 'failed early program never deleted a second time');
  assert.equal(rec.deletedPrograms.length, 1, 'total deleted programs stays exactly 1');
  assert.equal(rec.compileShaderCount, 2, 'dispose never compiles fallback shaders');
  assert.equal(rec.linkCount, 1, 'dispose never links fallback program');
});

test('(d) ownership & teardown: dispose before materialization cancels pending handle without leaks; after materialization deletes exactly once even if cancel follows', async () => {
  // d1: real boot deferred, disposed before link completes and before materialization.
  {
    const rec = instrumentSlowGateGl({ completionDefault: false });
    const { boot } = bootReal(createAirGameBoot, rec.gl);
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(renderer.program, null);
    assert.equal(rec.programs.length, 1);
    boot.dispose();
    assert.equal(rec.programs[0].__deleteCalls, 1, 'pending deferred program deleted exactly once across renderer + boot cleanup');
    const paramCallsAfterDispose = rec.linkStatusQueries;
    await sleep(60);
    assert.equal(rec.linkStatusQueries, paramCallsAfterDispose, 'polling stopped after dispose (no background timer touching GL)');
    assert.equal(rec.programs[0].__deleteCalls, 1, 'late time passage after dispose never deletes again');
  }

  // d2: direct renderer with pending handle, dispose -> handle.cancel, never materialized.
  {
    const gl = createMockGL2({});
    gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null);
    let completion = false;
    gl.getProgramParameter = (p, pname) => (pname === gl.LINK_STATUS ? true : (pname === COMPLETION_STATUS_KHR ? completion : true));
    const handle = startParallelProgramCompileLink(gl, MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER, { pollIntervalMs: 5 });
    const internal = handle[PARALLEL_LINK_INTERNAL];
    assert.ok(internal && typeof internal.takePendingProgram === 'function', 'Symbol internal bridge exposes takePendingProgram');
    assert.equal(Object.keys(handle).includes('takePendingProgram'), false, 'Symbol bridge stays out of Object.keys');
    assert.deepEqual(Object.getOwnPropertyNames(handle).sort(), ['cancel', 'done', 'getProgram', 'takeProgram'], 'Object.getOwnPropertyNames unchanged');
    assert.equal(Object.isFrozen(handle), true);

    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: handle });
    assert.equal(renderer.program, null);
    assert.equal(internal.isProgramTransferred(), false);
    renderer.dispose();
    renderer.dispose();
    assert.equal(gl.callsOf('deleteProgram').length, 1, 'dispose cancels pending handle and deletes temporary program exactly once');
    assert.equal(await handle.done, false);
    handle.cancel();
    assert.equal(gl.callsOf('deleteProgram').length, 1, 'subsequent handle.cancel after dispose never double-deletes');
  }

  // d3: direct renderer skips while pending, then materializes once ready -> later cancel never deletes transferred program.
  {
    const gl = createMockGL2({});
    gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null);
    let completion = false;
    gl.getProgramParameter = (p, pname) => (pname === gl.LINK_STATUS ? true : (pname === COMPLETION_STATUS_KHR ? completion : true));
    const handle = startParallelProgramCompileLink(gl, MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER, { pollIntervalMs: 5 });
    const internal = handle[PARALLEL_LINK_INTERNAL];
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: handle });
    renderer.beginFrame();
    renderer.endFrame();
    assert.equal(renderer.program, null, 'renderer skips materialization while link pending');
    assert.equal(internal.linkState(), 'pending');

    completion = true;
    assert.equal(await handle.done, true, 'background link completes before materialization');
    assert.equal(internal.linkState(), 'ready');
    renderer.beginFrame();
    renderer.endFrame();
    assert.ok(renderer.program, 'renderer materialized program once link state is ready');
    assert.equal(internal.isProgramTransferred(), true);

    handle.cancel();
    handle.cancel();
    assert.equal(gl.callsOf('deleteProgram').length, 0, 'handle.cancel never deletes program transferred to renderer');
    renderer.dispose();
    assert.equal(gl.callsOf('deleteProgram').length, 1, 'renderer.dispose deletes transferred program exactly once');
    handle.cancel();
    assert.equal(gl.callsOf('deleteProgram').length, 1, 'post-dispose cancel still never deletes transferred program');
  }

  // d4: extreme stuck-driver guard: pending longer than 15000ms wall budget fails closed with PROGRAM_LINK_TIMEOUT (never recompiles).
  {
    const gl = createMockGL2({});
    gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null);
    gl.getProgramParameter = (p, pname) => (pname === COMPLETION_STATUS_KHR ? false : true);
    const handle = startParallelProgramCompileLink(gl, MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER, { pollIntervalMs: 5, timeoutMs: 60000 });
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: handle });
    assert.equal(renderer._deferredProgramStartedAtMs !== null, true);
    renderer._deferredProgramStartedAtMs = Date.now() - 16000;
    assert.throws(() => renderer.beginFrame(), (err) => err && err.name === 'DeferredProgramError' && err.code === 'PROGRAM_LINK_TIMEOUT');
    assert.equal(renderer.program, null, 'timeout guard never materializes a fallback program');
    assert.equal(renderer._deferredProgramHandle, null, 'timeout releases deferred handle once');
    renderer.dispose();
    handle.cancel();
    assert.equal(gl.callsOf('deleteProgram').length, 1, 'timed-out temporary program deleted exactly once');
    assert.equal(gl.callsOf('compileShader').length, 2, 'only initial prelink shaders compiled — zero timeout fallback compile');
    assert.equal(gl.callsOf('linkProgram').length, 1, 'only initial prelink link posted — zero timeout fallback link');
  }
});

test('(e) legacy adapter parallel-warmup bridge is removed and retained bridge posts only the 8 composite pairs without MAIN', async () => {
  assert.equal(globalThis[ADAPTER_BRIDGE_KEY], undefined, 'legacy air.adapter.parallel-warmup global bridge is physically removed');
  const retainedBridge = globalThis[Symbol.for('air.adapter.retained-composite-prewarm')];
  assert.ok(retainedBridge && typeof retainedBridge.startRetainedCompositePrewarm === 'function', 'retained prewarm bridge installed');
  assert.equal(Object.isFrozen(retainedBridge), true);

  const COMPLETION = 0x91b1;
  const shaderSrc = new Map();
  let nextShaderId = 1;
  let nextProgramId = 1;
  const linkSources = [];
  const deletedPrograms = [];
  const deletedShaders = [];
  let scheduled = [];
  let complete = true;

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    createShader(type) { return { id: nextShaderId++, type }; },
    shaderSource(s, src) { shaderSrc.set(s.id, src); },
    compileShader() {},
    getShaderParameter() { return true; },
    getShaderInfoLog() { return ''; },
    getProgramInfoLog() { return ''; },
    createProgram() { return { id: nextProgramId++, shaders: [] }; },
    attachShader(p, s) { p.shaders.push(s); },
    linkProgram(p) {
      linkSources.push(p.shaders.map((s) => shaderSrc.get(s.id)));
    },
    getExtension(name) { return name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR: COMPLETION } : null; },
    getProgramParameter(p, pname) { return pname === COMPLETION ? complete : true; },
    deleteShader(s) { deletedShaders.push(s.id); },
    deleteProgram(p) { deletedPrograms.push(p.id); },
  };

  const prevSet = globalThis.setTimeout;
  const prevClear = globalThis.clearTimeout;
  const timerIds = new Set();
  let nextTimerId = 1;
  globalThis.setTimeout = (fn) => {
    const id = nextTimerId++;
    timerIds.add(id);
    scheduled.push({ id, fn });
    return id;
  };
  globalThis.clearTimeout = (id) => { timerIds.delete(id); };
  try {
    assert.equal(retainedBridge.startRetainedCompositePrewarm(gl), true, 'retained bridge starts composite prewarm');
    assert.equal(linkSources.length, 8, 'retained bridge posts linkProgram exactly 8 times');
    assert.equal(scheduled.length, 1, 'single shared prewarm poll timer scheduled');

    const fsV = shaderSources.fullscreenVertex;
    const expectedPairs = [
      [fsV, shaderSources.copyFragment],
      [fsV, shaderSources.gaussianHorizontalFragment],
      [fsV, shaderSources.gaussianVerticalFragment],
      [fsV, shaderSources.dualKawaseDownFragment],
      [fsV, shaderSources.dualKawaseUpFragment],
      [fsV, shaderSources.backdropCompositeFragment],
      [shaderSources.groupLayerVertex, shaderSources.groupLayerFragment],
      [fsV, shaderSources.shadowFragment],
    ];
    assert.deepEqual(linkSources, expectedPairs, 'retained prewarm pairs equal the 8 composite pairs in order');
    for (const [vs, fs] of linkSources) {
      assert.notEqual(vs, MAIN_VERTEX_SHADER, 'no prewarm pair uses MAIN_VERTEX_SHADER');
      assert.notEqual(fs, MAIN_FRAGMENT_SHADER, 'no prewarm pair uses MAIN_FRAGMENT_SHADER');
    }

    complete = true;
    const batch = scheduled.splice(0);
    for (const item of batch) {
      timerIds.delete(item.id);
      item.fn();
    }
    assert.equal(timerIds.size, 0, 'poll timer cleared once prewarm is ready');
    assert.equal(deletedShaders.length, 16, '16 temporary shaders released on ready');
    assert.equal(deletedPrograms.length, 0, 'ready retained programs are not deleted before handoff or release');

    createCompositePrograms[Symbol.for('air.composite.startPrewarm')].release(gl);
    assert.equal(deletedPrograms.length, 8, 'releasing unconsumed prewarm refs cleans up all 8 retained programs');
    assert.equal(timerIds.size, 0);

    assert.throws(() => {
      assert.deepEqual([[MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER], ...expectedPairs], expectedPairs, 'duplicate MAIN mutation must fail exact pair list check');
    }, assert.AssertionError);
  } finally {
    for (const id of timerIds) prevClear(id);
    globalThis.setTimeout = prevSet;
    globalThis.clearTimeout = prevClear;
    scheduled = [];
  }
});

test('(f) BASE_SHA oracle contrast + negative source mutations: blocking baseline and blocking mutant fail non-blocking invariant', async (t) => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const currentSource = readFileSync(path.join(REPO_ROOT, BOOT_REL), 'utf8');
  const baselineSource = execFileSync('git', ['show', `${BASE_SHA}:${BOOT_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.ok(baselineSource.includes('await refresh.done'), 'BASE_SHA baseline really contains blocking await refresh.done');

  async function observeInitSettlesWhileLinkPending(createBoot) {
    const rec = instrumentSlowGateGl({ completionDefault: false });
    const { boot } = bootReal(createBoot, rec.gl);
    let settled = false;
    const initP = boot.init().then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await sleep(90);
    const settledBeforeLink = settled;
    rec.openCompletion();
    await initP;
    try { boot.dispose(); } catch { /* best-effort */ }
    return { settledBeforeLink };
  }

  const currentObs = await observeInitSettlesWhileLinkPending(createAirGameBoot);
  assert.equal(currentObs.settledBeforeLink, true, 'current boot.init resolves while slow link is still pending');

  const baselineModule = await loadBootModuleFromSource(baselineSource, 'base');
  const baselineObs = await observeInitSettlesWhileLinkPending(baselineModule.createAirGameBoot);
  assert.equal(baselineObs.settledBeforeLink, false, 'BASE_SHA baseline blocks boot.init until link completes');
  assert.throws(() => {
    assert.ok(baselineObs.settledBeforeLink, 'negative control: BASE_SHA must fail the non-blocking invariant');
  }, assert.AssertionError);

  const mutatedSource = replaceOnce(
    currentSource,
    'racePrelinkFastBudget(refresh.done, FAST_PRELINK_RACE_BUDGET_MS)',
    'refresh.done.then(() => \'linked\', () => \'failed\')',
    'restore blocking await of refresh.done',
  );
  const mutantModule = await loadBootModuleFromSource(mutatedSource, 'mutant');
  const mutantObs = await observeInitSettlesWhileLinkPending(mutantModule.createAirGameBoot);
  assert.equal(mutantObs.settledBeforeLink, false, 'mutant that awaits refresh.done blocks init on slow link and is caught');
  assert.throws(() => {
    assert.ok(mutantObs.settledBeforeLink, 'mutant must fail the non-blocking invariant');
  }, assert.AssertionError);

  // Source-level mutation negative on parallel-link ownership: dropping the
  // programTransferred=true assignment in takePendingProgram() lets finish()
  // retain the already-handed-out program and cancel() delete it underneath the renderer.
  const plinkSource = readFileSync(path.join(REPO_ROOT, 'src', 'air-render', 'parallel-link.mjs'), 'utf8');
  assert.equal(plinkSource.includes('\r'), false, 'parallel-link.mjs uses LF');
  assert.deepEqual(
    Object.keys(await import('../../src/air-render/parallel-link.mjs')).sort(),
    ['PARALLEL_LINK_DEFAULT_POLL_INTERVAL_MS', 'PARALLEL_LINK_DEFAULT_TIMEOUT_MS', 'startParallelProgramCompileLink', 'startParallelProgramLinkWarmup'],
    'parallel-link module exports unchanged',
  );

  const mutPL = replaceOnce(
    plinkSource,
    `    if (!settled && program) {
      programTransferred = true;
      return program;
    }`,
    `    if (!settled && program) {
      programTransferred = false;
      return program;
    }`,
    'drop programTransferred flag in takePendingProgram',
  );
  const dir = mkdtempSync(path.join(tmpdir(), 'm1114-plink-mut-'));
  tempDirs.push(dir);
  const mutPLRewritten = mutPL.replace(
    "from '../air-composite/blur.mjs'",
    `from '${pathToFileURL(path.join(REPO_ROOT, 'src', 'air-composite', 'blur.mjs')).href}'`,
  );
  const plFile = path.join(dir, 'parallel-link-mut.mjs');
  writeFileSync(plFile, mutPLRewritten, 'utf8');
  const mutPlinkMod = await import(pathToFileURL(plFile).href);

  function makeMinimalPlinkGl() {
    let complete = false;
    const deleted = [];
    return {
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, LINK_STATUS: 3,
      createShader: (type) => ({ type }), shaderSource() {}, compileShader() {},
      createProgram: () => ({ id: 1 }), attachShader() {}, linkProgram() {},
      getExtension: (n) => (n === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null),
      getProgramParameter: (p, pname) => (pname === 3 ? true : complete),
      deleteShader() {}, deleteProgram: (p) => { deleted.push(p); },
      setComplete() { complete = true; },
      deleted,
    };
  }

  const glReal = makeMinimalPlinkGl();
  const hReal = startParallelProgramCompileLink(glReal, 'vs', 'fs', { pollIntervalMs: 5 });
  const takenReal = hReal[PARALLEL_LINK_INTERNAL].takePendingProgram();
  assert.ok(takenReal, 'real takePendingProgram returns pending program object');
  glReal.setComplete();
  assert.equal(await hReal.done, true);
  hReal.cancel();
  assert.equal(glReal.deleted.length, 0, 'real cancel() after takePendingProgram never deletes transferred program');

  const glMut = makeMinimalPlinkGl();
  const hMut = mutPlinkMod.startParallelProgramCompileLink(glMut, 'vs', 'fs', { pollIntervalMs: 5 });
  const takenMut = hMut[PARALLEL_LINK_INTERNAL].takePendingProgram();
  assert.ok(takenMut);
  glMut.setComplete();
  await hMut.done;
  hMut.cancel();
  assert.equal(glMut.deleted.length, 1, 'mutant cancel() deletes the already-transferred program (ownership bug)');
  assert.throws(() => {
    assert.equal(glMut.deleted.length, 0, 'mutant must fail no-delete-after-transfer invariant');
  }, assert.AssertionError);

  // Source-level mutation negative on ADR-037 fail-closed deferred materialization:
  // re-inserting a compileShaderProgram fallback when handle produced no program
  // must be caught because zero fallback compile/link is allowed on failure.
  const RENDERER_REL = 'src/air-render/renderer.mjs';
  const rendererSource = readFileSync(path.join(REPO_ROOT, RENDERER_REL), 'utf8');
  assert.equal(rendererSource.includes('\r'), false, 'renderer.mjs uses LF');
  const mutRendererSource = replaceOnce(
    rendererSource,
    `    if (!prog) {
      throw deferredProgramError('PROGRAM_LINK_FAILED', 'air-render: deferred builtin program handle produced no linked program (no fallback compile)');
    }`,
    `    if (!prog) {
      prog = compileShaderProgram(self.gl, MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER);
    }`,
    'reinsert compileShaderProgram fallback on missing deferred program',
  );
  const rDir = mkdtempSync(path.join(tmpdir(), 'm1151-renderer-mut-'));
  tempDirs.push(rDir);
  const mutRendererFile = path.join(rDir, 'renderer-mut.mjs');
  writeFileSync(mutRendererFile, mutRendererSource.replace(
    /(from\s+)(['"])(\.\.?\/[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(path.join(path.dirname(path.join(REPO_ROOT, RENDERER_REL)), spec)).href}'`,
  ), 'utf8');
  const mutRendererMod = await import(pathToFileURL(mutRendererFile).href);
  const makeMockHandle = () => {
    const h = {
      cancelCalls: 0,
      cancel() { h.cancelCalls += 1; },
      takeProgram() { return null; },
    };
    h[PARALLEL_LINK_INTERNAL] = Object.freeze({ linkState: () => 'ready', isProgramTransferred: () => false });
    return h;
  };
  const realGl = createMockGL2({});
  const realRenderer = createWebGL2Renderer({ gl: realGl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: makeMockHandle() });
  assert.throws(() => realRenderer.drawPlan({ count: 1 }, { instanceCount: 1 }), (err) => err && err.code === 'PROGRAM_LINK_FAILED');
  assert.equal(realGl.callsOf('compileShader').length, 0, 'real renderer never compiles fallback shader when handle yields no program');
  realRenderer.dispose();

  const mutGl = createMockGL2({});
  const mutHandle = makeMockHandle();
  const mutRenderer = mutRendererMod.createWebGL2Renderer({ gl: mutGl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: mutHandle });
  const mutOut = mutRenderer.drawPlan({ count: 1, instances: new Float32Array(44) }, { instanceCount: 1, buffer: new Float32Array(44) });
  assert.ok(mutRenderer.program, 'fallback-compile mutant creates a second program');
  assert.ok(mutGl.callsOf('compileShader').length > 0, 'fallback-compile mutant runs compileShader');
  assert.throws(() => {
    assert.equal(mutGl.callsOf('compileShader').length, 0, 'mutant must fail zero-fallback-compile invariant');
  }, assert.AssertionError);
  void mutOut;
  mutRenderer.dispose();

  void t;
});

test('(g) scene-pass wrapper: runGamePass and gameDone still run inside drawPlanWithBootSceneInner while AIR pre/post drawPlan calls skip', async () => {
  const rec = instrumentSlowGateGl({ completionDefault: false });
  const envBundle = createFakeEnv({ gl: rec.gl });
  const canvas = envBundle.screenCanvas;
  const mainContext = rec.gl;
  canvas.getContext = (kind) => (kind === 'webgl2' ? mainContext : null);
  const fetchTable = createFetchTable({ [BASE]: '<html><body><canvas id="screen"></canvas><div style="width:40px;height:20px;background:#112233">overlay</div></body></html>' });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: {
      precompiledRules: BAKED.bytes,
      keyframes: BAKED.keyframes,
      coreWasm: TEST_CORE_WASM,
      fontAsset: TEST_FONT_ASSET,
      deps: { getSharedWebGL2: () => rec.gl },
    },
  });

  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(renderer.program, null, 'renderer deferred while link pending');

    let gameTicks = 0;
    for (let i = 0; i < 3; i += 1) {
      boot.frameQueue.add(() => {
        gameTicks += 1;
        if (mainContext.clearColor) mainContext.clearColor(0.1, 0.2, 0.3, 1);
      });
      const res = boot.render(20 * (i + 1));
      assert.equal(res.rendered, false, `scene-pass pending render #${i} reports rendered:false`);
      assert.equal(boot.lastFrame.rendered, false);
      assert.equal(renderer.program, null, `scene-pass render #${i} did not materialize pending program`);
    }
    assert.equal(gameTicks, 3, 'runGamePass drained game callbacks on every pending scene-pass tick');
    assert.equal(rec.uniformQueries.length, 0, 'zero getUniformLocation on pending program across scene-pass renders');
    assert.equal(rec.linkCount, 1, 'still single linkProgram');

    rec.openCompletion();
    await waitUntil(() => rec.linkSettled);
    await sleep(10);
    const drawsBefore = rec.gl.state.draws.length;
    boot.frameQueue.add(() => { gameTicks += 1; });
    const ready = boot.render(100);
    assert.equal(ready.rendered, true, 'scene-pass render after link completion reports rendered:true');
    assert.equal(gameTicks, 4, 'game pass continues after overlay resumes');
    assert.equal(renderer.program, rec.programs[0], 'materialized exact prelinked program');
    assert.ok(rec.gl.state.draws.length > drawsBefore, 'AIR overlay draws issued after link ready');
    assert.equal(rec.linkCount, 1);
  } finally {
    rec.openCompletion();
    boot.dispose();
  }
});

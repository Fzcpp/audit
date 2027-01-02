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
import { shaderSources } from '../../src/air-composite/blur.mjs';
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
    uniformQueries.push({ program: p, name });
    return origGetUniformLocation(p, name);
  };

  return {
    gl,
    programs,
    deletedPrograms,
    uniformQueries,
    get linkCount() { return linkCount; },
    get linkStatusQueries() { return linkStatusQueries; },
    get linkSettled() { return linkSettled; },
    openCompletion() { completionGate = true; },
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

test('(a) slow GPU link: runInit, boot.start, and game frame drain complete before link done; single link and deferred materialization reuse exact program', async () => {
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
    assert.equal(rec.uniformQueries.length, 0);

    await boot.start();
    order.push('start-done');
    assert.equal(rec.linkSettled, false, 'boot.start() resolved while link still pending');
    assert.equal(boot.started, true, 'boot.start() started frame loop before link finished');

    let gameCbCount = 0;
    boot.frameQueue.add(() => {
      gameCbCount += 1;
      order.push('game-cb');
    });
    boot.render(16);
    order.push('after-first-render');
    assert.equal(gameCbCount, 1, 'queued game rAF callback drained by render while link still pending');
    assert.equal(rec.linkSettled, false, 'first render + game drain still ahead of simulated slow link completion');
    assert.equal(rec.programs.length, 1, 'exactly one WebGLProgram created; renderer never compiled a second program');
    assert.equal(rec.linkCount, 1, 'linkProgram called exactly once across init/start/render');
    assert.equal(renderer.program, rec.programs[0], 'materialized renderer.program is the exact early-linked WebGLProgram');
    assert.deepEqual(Object.keys(renderer._uniforms).sort(), EXPECTED_UNIFORM_KEYS, 'materialized _uniforms keys match prelinked path');
    assert.ok(rec.uniformQueries.length >= EXPECTED_UNIFORM_KEYS.length, 'uniform locations queried once at materialization');
    assert.ok(rec.uniformQueries.every((q) => q.program === rec.programs[0]), 'uniform queries all target the early program');

    rec.openCompletion();
    await waitUntil(() => order.includes('link-done'));
    await sleep(10);

    assert.deepEqual(order, ['link-posted', 'init-done', 'start-done', 'game-cb', 'after-first-render', 'link-done']);
    assert.equal(renderer.program, rec.programs[0], 'renderer.program stays same object after background finish settles');
    assert.equal(rec.linkCount, 1, 'still exactly one link after background finish');
    assert.equal(rec.programs[0].__deleteCalls, 0, 'late finish() never deletes a program already transferred via takePendingProgram');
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

test('(c) slow link that later fails LINK_STATUS: deferred materialization falls back fail-open without crashing', async () => {
  const rec = instrumentSlowGateGl({ completionDefault: false, failFirstLink: true });
  const { boot } = bootReal(createAirGameBoot, rec.gl);
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(renderer.program, null, 'link still pending past budget, renderer deferred');
    assert.equal(rec.programs.length, 1);

    rec.openCompletion();
    await waitUntil(() => rec.linkSettled || rec.deletedPrograms.length > 0);
    await sleep(30);
    assert.equal(rec.programs[0].__deleteCalls, 1, 'failed early link deleted its temporary program once by finish');
    assert.equal(renderer.program, null, 'renderer did not auto-poll; still unmaterialized until first use');

    renderer.beginFrame();
    renderer.endFrame();

    assert.equal(rec.programs.length, 2, 'fail-open materialization compiled one fallback program after link failure');
    assert.equal(rec.linkCount, 2, 'linkProgram ran once for failed early link and once for fallback compile');
    assert.notEqual(renderer.program, rec.programs[0], 'renderer does not use failed program');
    assert.equal(renderer.program, rec.programs[1], 'renderer uses fallback compiled program');
    assert.deepEqual(Object.keys(renderer._uniforms).sort(), EXPECTED_UNIFORM_KEYS, 'fallback materialization populates _uniforms');
    assert.equal(renderer._builtinShaderClipActive, true);
    assert.equal(renderer._ownsProgram, true);
  } finally {
    boot.dispose();
  }
  assert.equal(rec.programs[0].__deleteCalls, 1, 'failed early program never deleted a second time');
  assert.equal(rec.programs[1].__deleteCalls, 1, 'fallback program deleted once on dispose');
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

  // d3: direct renderer materialized while link still pending -> later finish + cancel never delete transferred program.
  {
    const gl = createMockGL2({});
    gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null);
    let completion = false;
    gl.getProgramParameter = (p, pname) => (pname === gl.LINK_STATUS ? true : (pname === COMPLETION_STATUS_KHR ? completion : true));
    const handle = startParallelProgramCompileLink(gl, MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER, { pollIntervalMs: 5 });
    const renderer = createWebGL2Renderer({ gl, width: 64, height: 64, [DEFERRED_HANDLE_KEY]: handle });
    renderer.beginFrame();
    renderer.endFrame();
    assert.ok(renderer.program, 'renderer materialized pending program handle');
    completion = true;
    assert.equal(await handle.done, true, 'background link completes after materialization');
    handle.cancel();
    handle.cancel();
    assert.equal(gl.callsOf('deleteProgram').length, 0, 'handle.finish and handle.cancel never delete program transferred to renderer');
    renderer.dispose();
    assert.equal(gl.callsOf('deleteProgram').length, 1, 'renderer.dispose deletes transferred program exactly once');
    handle.cancel();
    assert.equal(gl.callsOf('deleteProgram').length, 1, 'post-dispose cancel still never deletes transferred program');
  }
});

test('(e) adapter parallel warmup posts only the 8 composite pairs and never duplicates MAIN (owned by boot M888)', async () => {
  const bridge = globalThis[ADAPTER_BRIDGE_KEY];
  assert.ok(bridge && typeof bridge.startAdapterParallelProgramWarmup === 'function', 'parallel-link installs adapter warmup bridge');

  const COMPLETION = 0x91b1;
  const shaderSrc = new Map();
  const programSources = new Map();
  let nextShaderId = 1;
  let nextProgramId = 1;
  const linkSources = [];
  const deletedPrograms = [];
  const scheduled = [];

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    LINK_STATUS: 0x8b82,
    createShader(type) { return { id: nextShaderId++, type }; },
    shaderSource(s, src) { shaderSrc.set(s.id, src); },
    compileShader() {},
    createProgram() { return { id: nextProgramId++, shaders: [] }; },
    attachShader(p, s) { p.shaders.push(s); },
    linkProgram(p) {
      const sources = p.shaders.map((s) => shaderSrc.get(s.id));
      programSources.set(p.id, sources);
      linkSources.push(sources);
    },
    getExtension(name) { return name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR: COMPLETION } : null; },
    getProgramParameter(p, pname) { return pname === COMPLETION ? true : true; },
    deleteShader() {},
    deleteProgram(p) { deletedPrograms.push(p.id); },
  };

  const handles = bridge.startAdapterParallelProgramWarmup(gl, {
    setTimeoutFn: (fn) => { scheduled.push(fn); return scheduled.length; },
    clearTimeoutFn: () => {},
  });
  assert.equal(handles.length, 8, 'adapter warmup returns exactly 8 handles');
  assert.equal(linkSources.length, 8, 'adapter warmup posts linkProgram exactly 8 times');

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
  assert.deepEqual(linkSources, expectedPairs, 'adapter warmup pairs equal the 8 composite pairs in order');
  for (const [vs, fs] of linkSources) {
    assert.notEqual(vs, MAIN_VERTEX_SHADER, 'no adapter warmup pair uses MAIN_VERTEX_SHADER');
    assert.notEqual(fs, MAIN_FRAGMENT_SHADER, 'no adapter warmup pair uses MAIN_FRAGMENT_SHADER');
  }

  while (scheduled.length > 0) scheduled.shift()();
  const results = await Promise.all(handles.map((h) => h.done));
  assert.deepEqual(results, new Array(8).fill(true), 'all 8 warmup handles finish cleanly');
  assert.equal(deletedPrograms.length, 8, 'all 8 temporary warmup programs cleaned up once');

  // Negative mutation of the pair filter itself: injecting MAIN back would fail the assertion above.
  const withDuplicateMain = [[MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER], ...expectedPairs];
  assert.throws(() => {
    assert.deepEqual(withDuplicateMain, expectedPairs, 'duplicate MAIN mutation must fail exact pair list check');
  }, assert.AssertionError);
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

  void t;
});

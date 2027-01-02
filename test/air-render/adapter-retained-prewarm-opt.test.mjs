import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createCompositePrograms, shaderSources } from '../../src/air-composite/blur.mjs';
import { startParallelProgramLinkWarmup } from '../../src/air-render/parallel-link.mjs';
import { MAIN_FRAGMENT_SHADER, MAIN_VERTEX_SHADER } from '../../src/air-render/shaders.mjs';
import { createMockGL } from '../air-composite/helpers.mjs';

const BASE_SHA = '28c868ea0a5f71111e519440789175639f5af8f5';
const COMPLETION_STATUS_KHR = 0x91b1;
const PREWARM_SYMBOL = Symbol.for('air.composite.startPrewarm');
const RETAINED_BRIDGE_KEY = Symbol.for('air.adapter.retained-composite-prewarm');
const LEGACY_BRIDGE_KEY = Symbol.for('air.adapter.parallel-warmup');
const PROGRAM_KEYS = Object.freeze(['copy', 'gaussianH', 'gaussianV', 'down', 'up', 'composite', 'groupLayer', 'shadow']);

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ADAPTER_REL = 'tools/browser-adapter/runtime/air-adapter.mjs';
const PLINK_REL = 'src/air-render/parallel-link.mjs';
const SOURCE_PATH = path.join(REPO_ROOT, ...ADAPTER_REL.split('/'));
const PLINK_PATH = path.join(REPO_ROOT, ...PLINK_REL.split('/'));
const ORIGIN = 'https://example.github.io/lowpoly-game/audit';

const workDir = mkdtempSync(path.join(os.tmpdir(), 'm1128-adapter-retained-'));
test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

await import('../../src/air-render/parallel-link.mjs');

function fileUrl(rel) {
  return pathToFileURL(path.join(REPO_ROOT, ...rel.split('/'))).href;
}

function rewriteRelativeImports(source, fromDir) {
  return source.replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => (
    `${pre}${pathToFileURL(path.resolve(fromDir, rel)).href}${post}`
  ));
}

let seq = 0;
function nextDir(label) {
  seq += 1;
  const dir = path.join(workDir, `${label}-${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function loadModuleFromSource(source, relForImports, dir, fileName) {
  const rewritten = rewriteRelativeImports(source, path.dirname(path.join(REPO_ROOT, relForImports)));
  const file = path.join(dir, fileName);
  writeFileSync(file, rewritten, 'utf8');
  return import(pathToFileURL(file).href);
}

async function loadGitModule(rel, label) {
  const raw = execFileSync('git', ['show', `${BASE_SHA}:${rel}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const dir = nextDir(label);
  return { raw, mod: await loadModuleFromSource(raw, rel, dir, path.basename(rel)) };
}

function makeAdapterCopy(t, sourceText, stubInitSource) {
  const dir = nextDir('adapter-copy');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stubPath = path.join(dir, 'boot-stub.mjs');
  writeFileSync(stubPath, [
    `export { decompressWasmBr, wasmBrUrl } from '${fileUrl('src/air-web-boot/resources.mjs')}';`,
    'export const __bootCalls = [];',
    'export const __initEvents = [];',
    'export function createAirGameBoot(input) {',
    '  __bootCalls.push(input);',
    '  return {',
    stubInitSource || '    init: async () => { __initEvents.push("init"); },',
    '    start: async () => {},',
    '    lastFrame: { rendered: true },',
    '    errors: [],',
    '    runtimeHandle: { diagnostics: () => ({ renderedRuns: [] }) },',
    '  };',
    '}',
    '',
  ].join('\n'), 'utf8');
  let src = sourceText;
  const rewrites = [
    ["from '../../../src/air-web-boot/boot.mjs'", `from '${pathToFileURL(stubPath).href}'`],
    ["from '../../../src/air-web-boot/resources.mjs'", `from '${fileUrl('src/air-web-boot/resources.mjs')}'`],
    ["from '../../../src/air-kernel-core/core-loader.mjs'", `from '${fileUrl('src/air-kernel-core/core-loader.mjs')}'`],
    ["from '../../../src/air-platform/browser-host.mjs'", `from '${fileUrl('src/air-platform/browser-host.mjs')}'`],
    ["from '../../air-sample-runner/browser-boot.mjs'", `from '${fileUrl('tools/air-sample-runner/browser-boot.mjs')}'`],
  ];
  for (const [from, to] of rewrites) {
    assert.equal(src.includes(from), true, `missing import marker ${from}`);
    src = src.split(from).join(to);
  }
  const copyPath = path.join(dir, 'air-adapter-copy.mjs');
  writeFileSync(copyPath, src, 'utf8');
  return { copyPath: pathToFileURL(copyPath).href, stubUrl: pathToFileURL(stubPath).href };
}

function makeCoreWasmResponse() {
  const buf = readFileSync(path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

function makeNetwork(options = {}) {
  const fetchImpl = async (input) => {
    const href = typeof input === 'string' ? input : String(input && input.url);
    if (href.endsWith('/audit_core.wasm')) {
      if (options.plainWasmFails) return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
      return makeCoreWasmResponse();
    }
    let body = '<!doctype html><html><body><script type="module" src="./game.js?v=32"></script></body></html>';
    if (href.endsWith('/font.faf1')) body = 'FONT';
    else if (href.endsWith('/rules.apr1')) body = 'RULES_1';
    else if (href.endsWith('/keyframes.json')) body = JSON.stringify({ version: 1, keyframes: [] });
    else if (href.includes('/prescripts/')) body = JSON.stringify({ version: 1, entries: [] });
    else if (href.includes('game.js')) body = 'window.__called = 1;';
    const status = options.rulesStatus && href.endsWith('/rules.apr1') ? options.rulesStatus : 200;
    return {
      ok: status < 400,
      status,
      headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/plain; charset=utf-8' : null) },
      arrayBuffer: async () => {
        const bytes = new TextEncoder().encode(body);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  };
  return { fetchImpl };
}

function makeAdapterHostEnv({ net, gl }) {
  let webgl2ContextCalls = 0;
  const doc = {
    documentElement: { dataset: {} },
    body: { children: [], appendChild(node) { this.children.push(node); return node; } },
    createElement(tag) {
      if (tag === 'canvas') {
        return {
          id: '', width: 300, height: 150, style: {},
          getContext(kind) {
            if (kind !== 'webgl2') return null;
            webgl2ContextCalls += 1;
            return gl || null;
          },
          addEventListener() {}, removeEventListener() {},
          getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 150 }; },
        };
      }
      if (tag === 'div') return { id: '', textContent: '', style: {}, setAttribute(k, v) { this[k] = v; } };
      return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {} };
    },
    getElementById() { return null; },
  };
  const win = {
    location: { href: `${ORIGIN}/clash-royale/index.html` },
    document: doc,
    fetch: (u, init) => net.fetchImpl(u, init),
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener() {}, removeEventListener() {},
    innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1,
  };
  win.window = win;
  const config = {
    gameId: 'clash-royale', entry: 'index.html', engineBase: '../__engine/', gameBase: './game/',
    prebake: { rules: 'rules.apr1', keyframes: 'keyframes.json', fontAsset: { file: 'font.faf1', family: 'Sans' } },
  };
  return { doc, win, config, getWebgl2ContextCalls: () => webgl2ContextCalls };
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
    pump(maxSteps = 32) {
      let steps = 0;
      while (steps < maxSteps) {
        const item = queue.find((entry) => !entry.cancelled);
        if (!item) return steps;
        item.cancelled = true;
        item.fn();
        steps += 1;
      }
      assert.equal(this.pendingCount(), 0, `timer queue did not drain within ${maxSteps} steps`);
      return steps;
    },
  };
}

function installFakeGlobalTimers(timers) {
  const prevSet = globalThis.setTimeout;
  const prevClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => timers.setTimeoutFn(fn, ms);
  globalThis.clearTimeout = (id) => timers.clearTimeoutFn(id);
  return () => {
    globalThis.setTimeout = prevSet;
    globalThis.clearTimeout = prevClear;
  };
}

function makeCompositeMockGL(opts = {}) {
  const hasExtension = opts.hasExtension !== false;
  const env = createMockGL();
  const { gl } = env;
  const timers = createFakeTimers();
  const clock = { now: 10000 };
  const createdPrograms = [];
  const linkOrder = [];
  const linkCounter = { total: 0 };
  const completionFlags = new Map();

  gl.getExtension = (name) => (
    hasExtension && name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null
  );

  const origCreateProgram = gl.createProgram;
  gl.createProgram = function trackedCreateProgram(...args) {
    const program = origCreateProgram.apply(this, args);
    createdPrograms.push(program);
    return program;
  };

  const origLinkProgram = gl.linkProgram;
  gl.linkProgram = function trackedLinkProgram(program, ...rest) {
    linkOrder.push(program);
    linkCounter.total += 1;
    return origLinkProgram.call(this, program, ...rest);
  };

  const origGetProgramParameter = gl.getProgramParameter;
  gl.getProgramParameter = function trackedGetProgramParameter(program, pname, ...rest) {
    if (pname === COMPLETION_STATUS_KHR) return completionFlags.get(program) === true;
    return origGetProgramParameter.call(this, program, pname, ...rest);
  };

  return {
    env,
    gl,
    timers,
    clock,
    createdPrograms,
    linkOrder,
    linkCounter,
    markAllComplete(value = true) {
      for (const p of createdPrograms) completionFlags.set(p, value);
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

function startBlurPrewarm(gl, options) {
  const fn = createCompositePrograms[PREWARM_SYMBOL];
  assert.equal(typeof fn, 'function', 'M1117 startCompositePrewarm attached on createCompositePrograms symbol');
  return fn(gl, options);
}

function releaseBlurPrewarm(gl) {
  const fn = createCompositePrograms[PREWARM_SYMBOL];
  if (fn && typeof fn.release === 'function') fn.release(gl);
}

function normalizeLocations(programs) {
  return PROGRAM_KEYS.map((key) => {
    const map = programs.locations.get(key) || new Map();
    return [key, Array.from(map.entries()).map(([name, loc]) => [
      name,
      loc ? { name: loc.name, programKey: PROGRAM_KEYS.find((k) => programs[k] === loc.program) || null } : loc,
    ])];
  });
}

function freshBaselineNormalized(glOptions) {
  const m = makeCompositeMockGL(glOptions);
  const programs = createCompositePrograms(m.gl);
  assert.ok(programs, 'baseline createCompositePrograms returned programs');
  assert.deepEqual(m.env.errors, []);
  return {
    keys: Object.keys(programs),
    locations: normalizeLocations(programs),
    premultiply: [
      programs.copy.uniformValues.get('u_premultiply'),
      programs.composite.uniformValues.get('u_premultiplyBg'),
      programs.composite.uniformValues.get('u_maskPointsTex'),
    ],
  };
}

function assertCompositePairsOnGl(m) {
  const linkSources = m.linkOrder.map((program) => {
    const vs = program.shaders.find((s) => s.type === m.gl.VERTEX_SHADER);
    const fs = program.shaders.find((s) => s.type === m.gl.FRAGMENT_SHADER);
    return [vs && vs.source, fs && fs.source];
  });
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
  assert.deepEqual(linkSources, expectedPairs, 'posted links are the 8 composite pairs in COMPOSITE_PROGRAM_SPECS order');
  for (const [vs, fs] of linkSources) {
    assert.notEqual(vs, MAIN_VERTEX_SHADER);
    assert.notEqual(fs, MAIN_FRAGMENT_SHADER);
  }
}

async function runBootScenario(t, adapterSourceText, opts = {}) {
  const m = makeCompositeMockGL({ hasExtension: opts.hasExtension !== false });
  const net = makeNetwork({ plainWasmFails: Boolean(opts.plainWasmFails) });
  const env = makeAdapterHostEnv({ net, gl: m.gl });
  const copy = makeAdapterCopy(t, adapterSourceText, opts.stubInitSource);

  const prevLegacyDesc = Object.getOwnPropertyDescriptor(globalThis, LEGACY_BRIDGE_KEY);
  if (!prevLegacyDesc) {
    assert.equal(globalThis[LEGACY_BRIDGE_KEY], undefined, 'legacy parallel-warmup global bridge is absent by default');
  }
  const retainedBridge = globalThis[RETAINED_BRIDGE_KEY];
  assert.ok(retainedBridge && typeof retainedBridge.startRetainedCompositePrewarm === 'function', 'retained bridge installed');

  let legacyCalls = 0;
  let retainedCalls = 0;
  const legacyArgs = [];
  const retainedArgs = [];

  const prevRetainedDesc = Object.getOwnPropertyDescriptor(globalThis, RETAINED_BRIDGE_KEY);
  const restoreTimers = installFakeGlobalTimers(m.timers);

  const postSimulatedLegacyPairs = (gl) => {
    const fsV = shaderSources.fullscreenVertex;
    const pairs = [
      [fsV, shaderSources.copyFragment],
      [fsV, shaderSources.gaussianHorizontalFragment],
      [fsV, shaderSources.gaussianVerticalFragment],
      [fsV, shaderSources.dualKawaseDownFragment],
      [fsV, shaderSources.dualKawaseUpFragment],
      [fsV, shaderSources.backdropCompositeFragment],
      [shaderSources.groupLayerVertex, shaderSources.groupLayerFragment],
      [fsV, shaderSources.shadowFragment],
    ];
    return pairs.map(([vs, fs]) => startParallelProgramLinkWarmup(gl, vs, fs));
  };

  try {
    Object.defineProperty(globalThis, LEGACY_BRIDGE_KEY, {
      value: Object.freeze({
        startAdapterParallelProgramWarmup: (gl) => {
          legacyCalls += 1;
          legacyArgs.push(gl);
          return postSimulatedLegacyPairs(gl);
        },
      }),
      enumerable: false,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, RETAINED_BRIDGE_KEY, {
      value: Object.freeze({
        startRetainedCompositePrewarm: (gl) => {
          retainedCalls += 1;
          retainedArgs.push(gl);
          return retainedBridge.startRetainedCompositePrewarm(gl);
        },
      }),
      enumerable: prevRetainedDesc ? prevRetainedDesc.enumerable : false,
      configurable: true,
      writable: true,
    });

    const adapterMod = await import(copy.copyPath);
    const adapter = await adapterMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
    assert.equal(adapter.error, null, JSON.stringify(adapter.error));
    assert.equal(adapter.ready, true);
    assert.equal(env.getWebgl2ContextCalls(), 1, 'early warmup reuses one shared WebGL2 context');
  } finally {
    restoreTimers();
    if (prevLegacyDesc) Object.defineProperty(globalThis, LEGACY_BRIDGE_KEY, prevLegacyDesc);
    else delete globalThis[LEGACY_BRIDGE_KEY];
    if (prevRetainedDesc) Object.defineProperty(globalThis, RETAINED_BRIDGE_KEY, prevRetainedDesc);
    else delete globalThis[RETAINED_BRIDGE_KEY];
  }

  return { m, legacyCalls, retainedCalls, legacyArgs, retainedArgs };
}

function assertSingleEightLinkScenario(obs) {
  const { m, legacyCalls, retainedCalls, retainedArgs } = obs;
  assert.equal(retainedCalls, 1, 'bootAirAdapter calls retained prewarm exactly once');
  assert.equal(legacyCalls, 0, 'bootAirAdapter NEVER calls legacy startAdapterParallelProgramWarmup when retained bridge exists');
  assert.equal(retainedArgs.length, 1);
  assert.equal(m.createdPrograms.length, 8, '8 prewarm programs created during early warmup');
  assert.equal(m.env.callsTo('compileShader').length, 16, '16 shader compiles posted during early warmup');
  assert.equal(m.env.callsTo('linkProgram').length, 8, 'early warmup posts 8 linkProgram');
  assert.equal(m.timers.pendingCount(), 1, 'exactly one background poll timer pending after boot');
  assertCompositePairsOnGl(m);

  m.markAllComplete(true);
  m.timers.pump();
  assert.equal(m.timers.pendingCount(), 0, 'no timer pending after prewarm completes');
  assert.equal(m.env.callsTo('deleteShader').length, 16, '16 temporary shaders released once ready');
  assert.equal(m.env.callsTo('deleteProgram').length, 0, '0 programs deleted (retained handles stay alive)');

  m.env.clearCalls();
  assert.equal(startBlurPrewarm(m.gl, m.timerOpts()), true, 'simulated later createCompositePipeline startCompositePrewarm reuses existing state');
  assert.equal(m.env.callsTo('linkProgram').length, 0, 'later startCompositePrewarm posts ZERO additional linkProgram');
  assert.equal(m.env.callsTo('compileShader').length, 0, 'later startCompositePrewarm posts ZERO additional compileShader');
  assert.equal(m.linkCounter.total, 8, 'cumulative linkProgram across early warmup + later startCompositePrewarm is STILL 8 (not 16)');
  assert.equal(m.createdPrograms.length, 8);

  const programs = createCompositePrograms(m.gl);
  assert.ok(programs, 'createCompositePrograms adopts prewarmed programs after early warmup');
  assert.equal(m.env.callsTo('linkProgram').length, 0, 'handoff issues 0 linkProgram');
  assert.equal(m.env.callsTo('compileShader').length, 0, 'handoff issues 0 compileShader');
  PROGRAM_KEYS.forEach((key, i) => {
    assert.equal(programs[key], m.createdPrograms[i], `${key} uses exact retained handle ${i}`);
  });
  assert.equal(m.linkCounter.total, 8, 'cumulative linkProgram after handoff is still exactly 8');

  releaseBlurPrewarm(m.gl);
  releaseBlurPrewarm(m.gl);
  assert.equal(m.env.callsTo('deleteProgram').length, 0, 'releasing prewarm refs after adoption never deletes adopted programs');
  assert.equal(m.env.state.programs.size, 8, 'all 8 adopted WebGLProgram handles remain alive');
  assert.equal(m.timers.pendingCount(), 0, 'no leftover timer after adoption and release');
}

test('a) real parallel-link retained bridge posts 8 links once, retains programs, and createCompositePrograms adopts exact handles with 0 relink', () => {
  const timers = createFakeTimers();
  const restoreTimers = installFakeGlobalTimers(timers);
  try {
    runBridgeAdoptionScenario(timers);
  } finally {
    restoreTimers();
  }
});

function runBridgeAdoptionScenario(timers) {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const bridge = globalThis[RETAINED_BRIDGE_KEY];
  assert.ok(bridge && typeof bridge.startRetainedCompositePrewarm === 'function');
  assert.equal(Object.isFrozen(bridge), true, 'bridge object is frozen');
  const desc = Object.getOwnPropertyDescriptor(globalThis, RETAINED_BRIDGE_KEY);
  assert.equal(desc.enumerable, false);
  assert.equal(desc.configurable, true);
  assert.equal(desc.writable, true);

  assert.throws(() => bridge.startRetainedCompositePrewarm(null), (err) => err && err.name === 'RetainedPrewarmError' && err.code === 'RETAINED_PREWARM_UNAVAILABLE');
  assert.throws(() => bridge.startRetainedCompositePrewarm(123), (err) => err && err.name === 'RetainedPrewarmError' && err.code === 'RETAINED_PREWARM_UNAVAILABLE');

  const m = makeCompositeMockGL();
  m.timers = timers;
  assert.equal(bridge.startRetainedCompositePrewarm(m.gl), true, 'bridge starts retained composite prewarm');
  assert.equal(m.env.callsTo('linkProgram').length, 8, 'exactly 8 linkProgram posted');
  assert.equal(m.env.callsTo('compileShader').length, 16, 'exactly 16 compileShader posted');
  assert.equal(m.env.callsTo('createProgram').length, 8, '8 createProgram posted');
  assertCompositePairsOnGl(m);

  assert.equal(bridge.startRetainedCompositePrewarm(m.gl), true, 'second call while pending returns true without new links');
  assert.equal(m.env.callsTo('linkProgram').length, 8, 'second call posts 0 additional linkProgram');
  assert.equal(m.env.callsTo('compileShader').length, 16, 'second call posts 0 additional compileShader');

  m.markAllComplete(true);
  m.timers.pump();
  assert.equal(m.timers.pendingCount(), 0, 'poll timer cleared when ready');
  assert.equal(m.env.callsTo('deleteShader').length, 16, '16 temporary shaders deleted once ready');
  assert.equal(m.env.callsTo('deleteProgram').length, 0, '0 deleteProgram: programs retained');
  assert.equal(m.env.state.shaders.size, 0, 'zero shader handles leaked');
  assert.equal(m.env.state.programs.size, 8, 'all 8 linked programs still alive');

  const prewarmHandles = m.createdPrograms.slice();
  const expectedBase = freshBaselineNormalized();
  m.env.clearCalls();
  const programs = createCompositePrograms(m.gl);
  assert.ok(programs);
  for (const method of ['createProgram', 'createShader', 'compileShader', 'attachShader', 'linkProgram', 'deleteProgram', 'deleteShader', 'getProgramParameter', 'getShaderParameter']) {
    assert.equal(m.env.callsTo(method).length, 0, `handoff issues 0 ${method} calls`);
  }
  assert.deepEqual(Object.keys(programs), [...PROGRAM_KEYS, 'locations'], 'exact 8 keys + locations in canonical order');
  PROGRAM_KEYS.forEach((key, i) => {
    assert.equal(programs[key], prewarmHandles[i], `${key} is the exact retained WebGLProgram handle`);
    assert.equal(programs[key].linked, true, `${key} is linked`);
  });
  assert.ok(programs.locations instanceof Map, 'locations is a Map');
  assert.deepEqual(normalizeLocations(programs), expectedBase.locations, 'seeded uniform locations match baseline locations map');
  assert.deepEqual([
    programs.copy.uniformValues.get('u_premultiply'),
    programs.composite.uniformValues.get('u_premultiplyBg'),
    programs.composite.uniformValues.get('u_maskPointsTex'),
  ], expectedBase.premultiply, 'premultiply/mask sampler defaults seeded');
  assert.ok(programs.locations.get('copy').get('u_premultiply'), 'copy u_premultiply location populated');
  assert.ok(programs.locations.get('composite').get('u_premultiplyBg'), 'composite u_premultiplyBg location populated');
  assert.deepEqual(m.env.errors, [], 'zero GL errors during handoff');

  m.env.clearCalls();
  releaseBlurPrewarm(m.gl);
  releaseBlurPrewarm(m.gl);
  assert.throws(() => bridge.startRetainedCompositePrewarm(m.gl), (err) => err && err.code === 'RETAINED_PREWARM_FAILED', 'already-cached gl refuses further prewarm and bridge fails closed');
  assert.equal(m.env.callsTo('deleteProgram').length, 0, 'release and repeated prewarm never delete adopted programs');
  assert.equal(m.env.state.programs.size, 8, 'all 8 adopted programs remain alive');
}

test('b) bootAirAdapter early warmup calls retained prewarm once, never legacy warmup, and total links stay 8 across later startCompositePrewarm + handoff', async (t) => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  const obs = await runBootScenario(t, src);
  assertSingleEightLinkScenario(obs);
  assert.equal(obs.m.env.errors.length, 0);
});

test('c) ADR-037 fail-closed: retained bridge absent or failing (missing KHR) never falls back to legacy warmup and never leaks GL/timers', async (t) => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  assert.equal(src.includes('air.adapter.parallel-warmup'), false, 'adapter source never references legacy parallel-warmup key');
  assert.equal(globalThis[LEGACY_BRIDGE_KEY], undefined, 'legacy global bridge is physically absent after parallel-link load');

  {
    const prevRetainedDesc = Object.getOwnPropertyDescriptor(globalThis, RETAINED_BRIDGE_KEY);
    const m = makeCompositeMockGL();
    const net = makeNetwork();
    const env = makeAdapterHostEnv({ net, gl: m.gl });
    const copy = makeAdapterCopy(t, src);
    const restoreTimers = installFakeGlobalTimers(m.timers);
    let adapter;
    try {
      delete globalThis[RETAINED_BRIDGE_KEY];
      assert.equal(globalThis[RETAINED_BRIDGE_KEY], undefined);
      const adapterMod = await import(copy.copyPath);
      adapter = await adapterMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
    } finally {
      restoreTimers();
      if (prevRetainedDesc) Object.defineProperty(globalThis, RETAINED_BRIDGE_KEY, prevRetainedDesc);
    }
    assert.equal(adapter.ready, false);
    assert.equal(adapter.error && adapter.error.name, 'AirAdapterError');
    assert.equal(adapter.error.code, 'RETAINED_PREWARM_UNAVAILABLE');
    assert.equal(m.env.callsTo('linkProgram').length, 0, 'no legacy fallback linkProgram posted when retained bridge absent');
    assert.equal(m.env.callsTo('compileShader').length, 0, 'no legacy fallback compileShader posted');
    assert.equal(m.createdPrograms.length, 0, 'zero programs leaked');
    assert.equal(m.timers.pendingCount(), 0, 'zero timers leaked');
  }

  {
    const bridge = globalThis[RETAINED_BRIDGE_KEY];
    const noExt = makeCompositeMockGL({ hasExtension: false });
    assert.throws(
      () => bridge.startRetainedCompositePrewarm(noExt.gl),
      (err) => err && err.name === 'CompositePrewarmError' && err.code === 'COMPOSITE_PREWARM_KHR_UNAVAILABLE',
    );
    assert.equal(noExt.createdPrograms.length, 0, 'no GL programs created without KHR extension');
    assert.equal(noExt.env.state.programs.size, 0, 'zero leaked programs');
    assert.equal(noExt.env.state.shaders.size, 0, 'zero leaked shaders');
    assert.equal(noExt.timers.pendingCount(), 0, 'no timer scheduled when extension missing');

    const noExtBootM = makeCompositeMockGL({ hasExtension: false });
    const net2 = makeNetwork();
    const env2 = makeAdapterHostEnv({ net: net2, gl: noExtBootM.gl });
    const copy2 = makeAdapterCopy(t, src);
    const restore2 = installFakeGlobalTimers(noExtBootM.timers);
    let adapter2;
    try {
      const mod2 = await import(copy2.copyPath);
      adapter2 = await mod2.bootAirAdapter(env2.config, { window: env2.win, document: env2.doc });
    } finally {
      restore2();
    }
    assert.equal(adapter2.ready, false, 'boot fails closed when KHR extension missing');
    assert.equal(adapter2.error && adapter2.error.name, 'CompositePrewarmError');
    assert.equal(adapter2.error && adapter2.error.code, 'COMPOSITE_PREWARM_KHR_UNAVAILABLE');
    assert.equal(noExtBootM.env.callsTo('linkProgram').length, 0, 'missing KHR never falls back into legacy duplicate posts');
    assert.equal(noExtBootM.createdPrograms.length, 0);
    assert.equal(noExtBootM.timers.pendingCount(), 0);
  }
});

test('d) negative mutation controls: BASE_SHA legacy source links, forced double-bridge and legacy-only mutants fail the single-bridge invariant', async (t) => {
  const baselineAdapter = await loadGitModule(ADAPTER_REL, 'base-adapter');
  assert.ok(baselineAdapter.raw.includes("Symbol.for('air.adapter.parallel-warmup')"), 'BASE_SHA adapter source contained legacy bridge reference');
  assert.throws(() => {
    assert.equal(baselineAdapter.raw.includes('air.adapter.parallel-warmup'), false, 'negative oracle: BASE_SHA must fail zero-legacy-reference invariant');
  }, assert.AssertionError);

  {
    const prevLegacyDesc = Object.getOwnPropertyDescriptor(globalThis, LEGACY_BRIDGE_KEY);
    const mBase = makeCompositeMockGL();
    const net = makeNetwork({ rulesStatus: 404 });
    const env = makeAdapterHostEnv({ net, gl: mBase.gl });
    const copyBase = makeAdapterCopy(t, baselineAdapter.raw);
    const restoreBase = installFakeGlobalTimers(mBase.timers);
    try {
      Object.defineProperty(globalThis, LEGACY_BRIDGE_KEY, {
        value: Object.freeze({
          startAdapterParallelProgramWarmup: (gl) => {
            const fsV = shaderSources.fullscreenVertex;
            return [
              [fsV, shaderSources.copyFragment],
              [fsV, shaderSources.gaussianHorizontalFragment],
              [fsV, shaderSources.gaussianVerticalFragment],
              [fsV, shaderSources.dualKawaseDownFragment],
              [fsV, shaderSources.dualKawaseUpFragment],
              [fsV, shaderSources.backdropCompositeFragment],
              [shaderSources.groupLayerVertex, shaderSources.groupLayerFragment],
              [fsV, shaderSources.shadowFragment],
            ].map(([vs, fs]) => startParallelProgramLinkWarmup(gl, vs, fs));
          },
        }),
        configurable: true,
        enumerable: false,
        writable: true,
      });
      const baseMod = await import(copyBase.copyPath);
      await baseMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
    } finally {
      restoreBase();
      if (prevLegacyDesc) Object.defineProperty(globalThis, LEGACY_BRIDGE_KEY, prevLegacyDesc);
      else delete globalThis[LEGACY_BRIDGE_KEY];
    }
    mBase.markAllComplete(true);
    mBase.timers.pump();
    assert.equal(mBase.env.callsTo('linkProgram').length, 8, 'BASE_SHA adapter with simulated legacy bridge posts 8 delete-on-finish links');
    assert.equal(mBase.env.callsTo('deleteProgram').length, 8, 'BASE_SHA adapter deletes those 8 programs (not retained)');
    assert.equal(startBlurPrewarm(mBase.gl, mBase.timerOpts()), true, 'BASE_SHA leaves gl uncached so M1117 prewarm posts AGAIN later');
    mBase.markAllComplete(true);
    mBase.timers.pump();
    assert.equal(mBase.env.callsTo('linkProgram').length, 16, 'BASE_SHA + later startCompositePrewarm produces 16 composite links (the bug M1128 fixes)');
    assert.throws(() => {
      assert.equal(mBase.env.callsTo('linkProgram').length, 8, 'negative oracle: BASE_SHA two-batch total must fail ===8 invariant');
    }, assert.AssertionError);
  }

  const currentAdapterSrc = readFileSync(SOURCE_PATH, 'utf8');
  const needle = '    retainedBridge.startRetainedCompositePrewarm(warmGl);';
  assert.ok(currentAdapterSrc.includes(needle), 'adapter retained prewarm call matched for mutation');
  const mutantBothSrc = currentAdapterSrc.replace(needle, [
    needle,
    "    globalThis[Symbol.for('air.adapter.parallel-warmup')].startAdapterParallelProgramWarmup(warmGl);",
  ].join('\n'));

  const mutantObs = await runBootScenario(t, mutantBothSrc);
  assert.equal(mutantObs.legacyCalls, 1, 'double-bridge mutant invokes legacy bridge alongside retained bridge');
  assert.equal(mutantObs.m.env.callsTo('linkProgram').length, 16, 'double-bridge mutant posts 16 linkProgram (8 retained + 8 legacy)');
  assert.throws(() => {
    assertSingleEightLinkScenario(mutantObs);
  }, /bootAirAdapter NEVER calls legacy|16|linkProgram/, 'assertSingleEightLinkScenario catches the both-bridges mutant');

  const disablePrioritySrc = currentAdapterSrc.replace(
    needle,
    "    globalThis[Symbol.for('air.adapter.parallel-warmup')].startAdapterParallelProgramWarmup(warmGl);",
  );
  const legacyOnlyObs = await runBootScenario(t, disablePrioritySrc);
  assert.equal(legacyOnlyObs.retainedCalls, 0, 'priority-disabled mutant skips retained prewarm');
  assert.throws(() => {
    assertSingleEightLinkScenario(legacyOnlyObs);
  }, /retained prewarm exactly once|createdPrograms|8/, 'priority-disabled mutant fails retained-prewarm scenario');

  const prevLegacyDesc = Object.getOwnPropertyDescriptor(globalThis, LEGACY_BRIDGE_KEY);
  try {
    const basePlink = await loadGitModule(PLINK_REL, 'base-plink');
    const bridgeBefore = globalThis[RETAINED_BRIDGE_KEY];
    const basePlinkDir = nextDir('base-plink-run');
    const basePlinkMod = await loadModuleFromSource(basePlink.raw, PLINK_REL, basePlinkDir, 'parallel-link-base.mjs');
    assert.ok(basePlinkMod.startParallelProgramLinkWarmup, 'BASE_SHA parallel-link loaded');
    assert.equal(globalThis[RETAINED_BRIDGE_KEY], bridgeBefore, 'BASE_SHA parallel-link does not install retained bridge');
    assert.equal(typeof globalThis[LEGACY_BRIDGE_KEY]?.startAdapterParallelProgramWarmup, 'function', 'BASE_SHA parallel-link did install legacy bridge (proving removal is a real delta)');
  } finally {
    if (prevLegacyDesc) Object.defineProperty(globalThis, LEGACY_BRIDGE_KEY, prevLegacyDesc);
    else delete globalThis[LEGACY_BRIDGE_KEY];
  }
});

test('e) parallel-link export surface and function lengths preserved vs BASE_SHA, pure LF ESM hygiene on src/ and adapter runtime', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const basePlink = await loadGitModule(PLINK_REL, 'base-plink-hygiene');
  const curPlink = await import('../../src/air-render/parallel-link.mjs');
  assert.deepEqual(Object.keys(curPlink).sort(), Object.keys(basePlink.mod).sort(), 'parallel-link named exports unchanged vs BASE_SHA');
  for (const key of Object.keys(curPlink)) {
    if (typeof curPlink[key] === 'function') {
      assert.equal(curPlink[key].length, basePlink.mod[key].length, `parallel-link ${key}.length unchanged`);
    }
  }

  const baseAdapter = await loadGitModule(ADAPTER_REL, 'base-adapter-hygiene');
  const adapterText = readFileSync(SOURCE_PATH, 'utf8');
  const exportNames = (text) => [...text.matchAll(/^export (?:async )?(?:function|const|let|class)\s+([A-Za-z0-9_$]+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(exportNames(adapterText), exportNames(baseAdapter.raw), 'air-adapter export names unchanged');
  assert.equal(/from\s+['"][^'"]*parallel-link/.test(adapterText), false, 'adapter adds no static import of parallel-link');

  for (const rel of [PLINK_REL, ADAPTER_REL]) {
    const text = readFileSync(path.join(REPO_ROOT, ...rel.split('/')), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} pure LF`);
    assert.equal(/from\s+['"]node:/.test(text), false, `${rel} zero node: imports`);
    assert.equal(/\beval\s*\(/.test(text), false, `${rel} no eval(`);
    assert.equal(/new\s+Function\s*\(/.test(text), false, `${rel} no new Function(`);
  }
});

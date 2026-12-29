import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  renderRunnerPage,
  resolveRunnerConfig,
  DEFAULT_RUNNER_GAME_ID,
  DEFAULT_RUNNER_VIEWPORT,
  RUNNER_BOOT_MODULE_PATH,
} from '../../tools/air-sample-runner/runner-page.mjs';
import {
  bootSampleInPage,
  collectPageDomEvidence,
  createBaseResolvingFetch,
  createBrowserEnvFromPage,
  evaluateGameScript,
  resolveCoreWasmUrl,
  sampleFailureFromDiagnostics,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import { buildSampleReport, runSample } from '../../tools/air-sample-runner/run-sample.mjs';
import { createAirWebHost } from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
import {
  createFakeBootFactory,
  createFakePageGlobals,
  createFakeSampleServer,
  createFakeSlot,
  createFakeWebhostScheduler,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

/**
 * Minimal boot wiring a real air-webhost (real VirtualDocument + real virtual timer/event
 * system) around the runner's injected evaluator, with only the AIR assembly mocked away.
 * `getDiagnostics` reports rendered frames lazily so the runner's frame wait can be pumped.
 */
function createRealWebhostBootFactory(html, scheduler) {
  return function createBoot(input) {
    const doc = buildDocumentFromHtml(html);
    const host = createAirWebHost({
      doc,
      env: input.env,
      viewport: input.viewport,
      baseUrl: input.baseUrl,
      scheduler,
    });
    let polls = 0;
    return {
      webhost: host,
      window: host.window,
      async init() {
        await host.runScripts({ stopOnError: false, evaluator: input.options.evaluator });
      },
      async start() {
        this.started = true;
      },
      getDiagnostics() {
        const rendered = Math.min(polls, 10);
        polls += 1;
        return {
          version: 'air-web-boot/1',
          state: 'ready',
          mode: 'canvas2d',
          baseUrl: input.baseUrl,
          viewport: { ...input.viewport },
          frames: { renderedFrames: rendered, renderCalls: rendered, uploadedFrames: rendered, presentedFrames: rendered },
          scripts: { executed: 1, failed: 0, skipped: 0, stopped: false, entries: [] },
          errors: [],
        };
      },
      dispose() {
        host.dispose();
        return { disposed: true };
      },
    };
  };
}

async function driveBootToSettlement(promise, { drainRaf, onIteration }) {
  let settled = false;
  let value = null;
  let failure = null;
  promise.then((v) => { settled = true; value = v; }, (e) => { settled = true; failure = e; });
  for (let i = 0; i < 80 && !settled; i += 1) {
    if (onIteration) onIteration(i);
    await new Promise((r) => setTimeout(r, 0));
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  if (failure) throw failure;
  if (!settled) throw new Error('boot did not settle within pump budget');
  return value;
}

async function runSampleWithCapturedSample(sample) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-runtime-'));
  try {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    return await runSample({
      gameId: 'brick-breaker',
      reportPath,
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      startServerFn: async () => createFakeSampleServer({}),
      acquireBrowserSlot: async () => createFakeSlot(),
      captureFn: async () => ({
        chromePath: 'C:/fake/chrome.exe',
        chromeVersion: 'Chrome/159.0',
        sample,
        probe: makePassingProbe(),
        screenshotBytes: makePassingScreenshotBytes(),
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
      }),
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function reportForSample(sample) {
  return buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: sample.baseUrl,
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
}

test('runner-page: renderRunnerPage emits boot module import, game base URL, and config JSON', () => {
  const html = renderRunnerPage({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:4321',
    query: {},
  });
  assert.match(html, /<!doctype html>/i);
  assert.ok(html.includes(RUNNER_BOOT_MODULE_PATH));
  assert.ok(html.includes('http://127.0.0.1:4321/game/brick-breaker/'));
  assert.ok(html.includes('bootSampleInPage'));
  assert.ok(html.includes('__airSampleConfig'));
  // The boot module itself imports the boot entry transitively; the page imports the boot module.
  assert.match(html, /import\s+\{ bootSampleInPage \}/);
  assert.doesNotMatch(html, /<canvas/i);
  assert.doesNotMatch(html, /<div/i);
});

test('runner-page: query overrides game, viewport, min-frames, script-errors; invalid values fall back', () => {
  const cfg = resolveRunnerConfig({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:1',
    query: { game: 'fruit-ninja', width: '1200', height: '800', dpr: '2', 'min-frames': '7', 'timeout-ms': '9000', 'script-errors': 'record' },
  });
  assert.equal(cfg.gameId, 'fruit-ninja');
  assert.equal(cfg.gameBaseUrl, 'http://127.0.0.1:1/game/fruit-ninja/');
  assert.deepEqual(cfg.viewport, { width: 1200, height: 800, dpr: 2 });
  assert.equal(cfg.minFrames, 7);
  assert.equal(cfg.timeoutMs, 9000);
  assert.equal(cfg.scriptErrors, 'record');

  const fallback = resolveRunnerConfig({
    gameId: 'brick-breaker',
    baseUrl: '',
    query: { width: 'nope', height: '-5', dpr: '0', 'min-frames': 'x', 'script-errors': 'bogus' },
  });
  assert.equal(fallback.gameId, 'brick-breaker');
  assert.deepEqual(fallback.viewport, { ...DEFAULT_RUNNER_VIEWPORT });
  assert.equal(fallback.minFrames, 3);
  assert.equal(fallback.scriptErrors, 'throw');
  assert.equal(fallback.gameId, DEFAULT_RUNNER_GAME_ID);

  const html = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: { 'script-errors': 'record' } });
  assert.ok(html.includes('"scriptErrors":"record"'));
  const defaultHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: {} });
  assert.ok(defaultHtml.includes('"scriptErrors":"throw"'));
});

test('runner-page: invalid game id is refused', () => {
  assert.throws(
    () => resolveRunnerConfig({ gameId: '../evil', baseUrl: 'http://x', query: {} }),
    /game id/,
  );
  assert.throws(
    () => renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://x', query: { game: 'a/b' } }),
    /game id/,
  );
});

test('runner-page: legacy ?shaper= / ?legacy-wasm opt-ins fail closed', () => {
  for (const query of [
    { 'legacy-wasm': '1' },
    { 'legacy-wasm': 'true' },
    { 'legacy-wasm': 'on' },
    { shaper: 'http://127.0.0.1:1/crates/audit-font-shaper/dist/audit_font_shaper.wasm' },
    { core: 'http://127.0.0.1:1/custom-core.wasm', shaper: '/x.wasm' },
  ]) {
    assert.throws(
      () => resolveRunnerConfig({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query }),
      /已退役/,
      JSON.stringify(query),
    );
  }
  assert.throws(
    () => resolveRunnerConfig({ gameId: 'brick-breaker', baseUrl: 'http://x', query: {}, legacyWasm: true }),
    /已退役/,
  );
  // 显式关断值不算 legacy 请求；页面配置不再携带 legacyWasm/shaperUrl 字段。
  const off = resolveRunnerConfig({ gameId: 'brick-breaker', baseUrl: 'http://x', query: { 'legacy-wasm': '0', shaper: '' }, legacyWasm: false });
  assert.equal('legacyWasm' in off, false);
  assert.equal('shaperUrl' in off, false);
  const html = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://x', query: { core: 'http://x/core.wasm' } });
  assert.ok(html.includes('"coreWasmUrl":"http://x/core.wasm"'));
  assert.equal(html.includes('legacyWasm'), false);
  assert.equal(html.includes('shaperUrl'), false);
});

test('browser-boot: resolveCoreWasmUrl derives the origin from absolute base URLs', () => {
  assert.equal(
    resolveCoreWasmUrl('http://127.0.0.1:8080/game/brick-breaker/'),
    'http://127.0.0.1:8080/crates/audit-core/dist-v2/audit_core.wasm',
  );
  assert.equal(resolveCoreWasmUrl('/game/brick-breaker/'), '/crates/audit-core/dist-v2/audit_core.wasm');
  assert.equal(resolveCoreWasmUrl(null), '/crates/audit-core/dist-v2/audit_core.wasm');
});

test('browser-boot: base-resolving fetch anchors relative URLs at the game base', async () => {
  const seen = [];
  const fetchFn = (url) => {
    seen.push(url);
    return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
  };
  const wrapped = createBaseResolvingFetch(fetchFn, 'http://127.0.0.1:9/game/brick-breaker/');
  await wrapped('styles.css?v=30');
  await wrapped('http://127.0.0.1:9/src/air-web-boot/index.mjs');
  await wrapped('/crates/audit-core/dist-v2/audit_core.wasm');
  assert.equal(seen[0], 'http://127.0.0.1:9/game/brick-breaker/styles.css?v=30');
  assert.equal(seen[1], 'http://127.0.0.1:9/src/air-web-boot/index.mjs');
  assert.equal(seen[2], 'http://127.0.0.1:9/crates/audit-core/dist-v2/audit_core.wasm');
});

test('browser-boot: createBrowserEnvFromPage wires document/window/performance/rAF/FontFace/fetch/createImageBitmap', () => {
  const { globals } = createFakePageGlobals();
  const env = createBrowserEnvFromPage(globals, 'http://127.0.0.1:9/game/brick-breaker/');
  assert.equal(env.document, globals.document);
  assert.equal(env.realDocument, globals.document);
  assert.equal(env.window, globals.window);
  assert.equal(env.globalThis, globals);
  assert.equal(env.performance, globals.performance);
  assert.equal(typeof env.requestAnimationFrame, 'function');
  assert.equal(typeof env.cancelAnimationFrame, 'function');
  assert.equal(env.FontFace, globals.FontFace);
  assert.equal(typeof env.fetch, 'function');
  assert.equal(typeof env.createImageBitmap, 'function');
  assert.throws(() => createBrowserEnvFromPage({}, 'http://x/'), /document/);
});

test('browser-boot: evaluateGameScript shadows browser globals onto the virtual window', () => {
  const virtualWindow = {
    __marker: 'virtual',
    document: { __virtualDoc: true },
    location: { href: 'http://x/game/index.html' },
    fetch: () => 'virtual-fetch',
    requestAnimationFrame: () => 1,
  };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;
  const result = evaluateGameScript(
    'this.__ranWith = [window.__marker, document.__virtualDoc, typeof fetch, location.href];',
    virtualWindow,
    {},
  );
  assert.equal(result, undefined);
  assert.deepEqual(virtualWindow.__ranWith, ['virtual', true, 'function', 'http://x/game/index.html']);
  assert.throws(() => evaluateGameScript('1', null, {}), /virtual window/);
});

test('browser-boot: collectPageDomEvidence counts the single visible screen canvas', () => {
  const { globals, screenCanvas, body } = createFakePageGlobals();
  body.appendChild(screenCanvas);
  const probe = collectPageDomEvidence(globals.document);
  assert.equal(probe.canvasCount, 1);
  assert.equal(probe.visibleCanvasCount, 1);
  assert.equal(probe.canvasId, 'air-canvas');
  assert.equal(probe.canvasVisible, true);
  assert.equal(probe.visibleNonCanvasCount, 0);
  assert.deepEqual(probe.visibleNonCanvas, []);

  const div = { tagName: 'DIV', clientWidth: 100, clientHeight: 50, style: {}, getBoundingClientRect: () => ({ width: 100, height: 50 }) };
  body.appendChild(div);
  const dirty = collectPageDomEvidence(globals.document);
  assert.equal(dirty.visibleNonCanvasCount, 1);
  assert.deepEqual(dirty.visibleNonCanvas, ['DIV']);

  const hidden = collectPageDomEvidence({ getElementsByTagName: () => [], body: { children: [] } });
  assert.equal(hidden.canvasCount, 0);
  assert.equal(hidden.canvasVisible, false);
});

test('browser-boot: bootSampleInPage boots via injected factory and publishes window.__airSample', async () => {
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = createFakeBootFactory({ frames: 5, mode: 'canvas2d' });
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot,
    minFrames: 3,
    timeoutMs: 5000,
  });
  // Pump rAF until the boot settles (the fake boot reports 5 rendered frames immediately,
  // but the rAF wait in the frame loop still needs draining).
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  const { sample, boot } = await promise;
  assert.equal(createBoot.calls.length, 1);
  assert.equal(createBoot.calls[0].baseUrl, 'http://127.0.0.1:9/game/brick-breaker/');
  assert.equal(createBoot.calls[0].coreWasmUrl, 'http://127.0.0.1:9/crates/audit-core/dist-v2/audit_core.wasm');
  assert.equal('shaperWasmBytes' in createBoot.calls[0], false, '独立 shaper wasm 不再注入');
  assert.equal('layoutWasmUrl' in createBoot.calls[0], false, '独立 layout wasm 不再注入');
  assert.equal(typeof createBoot.calls[0].options.evaluator, 'function');
  assert.equal(sample.ready, true);
  assert.equal(sample.frameCount, 5);
  assert.equal(sample.mode, 'canvas2d');
  assert.equal(boot.started, true);
  assert.equal(globals.window.__airSample, sample);
  assert.equal(typeof globals.window.__airSampleProbe, 'function');
  const probe = globals.window.__airSampleProbe();
  assert.equal(probe.canvasCount, 1);
  assert.ok(sample.diagnostics && sample.diagnostics.frames && sample.diagnostics.frames.renderedFrames === 5);
});

test('browser-boot: bootSampleInPage refuses missing baseUrl and records failures fail-closed', async () => {
  const { globals } = createFakePageGlobals();
  await assert.rejects(() => bootSampleInPage({ globals }), /baseUrl/);

  const failingBoot = createFakeBootFactory({ initError: new Error('synthetic init failure') });
  await assert.rejects(
    () => bootSampleInPage({
      globals,
      baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
      createBoot: failingBoot,
    }),
    /synthetic init failure/,
  );
  const sample = globals.window.__airSample;
  assert.equal(sample.ready, false);
  assert.equal(sample.error.message, 'synthetic init failure');
});

test('browser-boot: default boot wires the unified core URL and never fetches standalone kernel dists', async () => {
  const fetched = [];
  const { globals, drainRaf } = createFakePageGlobals({
    fetch: (url) => {
      fetched.push(String(url));
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new Uint8Array([9, 9, 9]).buffer),
        text: () => Promise.resolve(''),
      });
    },
  });
  const createBoot = createFakeBootFactory({ frames: 3 });
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:77/game/brick-breaker/',
    createBoot,
    minFrames: 3,
    timeoutMs: 5000,
  });
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  await promise;
  assert.equal(createBoot.calls[0].coreWasmUrl, 'http://127.0.0.1:77/crates/audit-core/dist-v2/audit_core.wasm');
  assert.equal('shaperWasmBytes' in createBoot.calls[0], false);
  assert.equal(fetched.some((u) => u.includes('audit_font_shaper') || u.includes('audit_layout_kernel')), false, `不得抓取独立内核 dist：${fetched.join(' , ')}`);
  // 显式 core 源形式优先于默认 coreWasmUrl。
  const explicit = createFakeBootFactory({ frames: 3 });
  const p2 = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:77/game/brick-breaker/',
    createBoot: explicit,
    coreWasmUrl: 'http://127.0.0.1:77/custom-core.wasm',
    minFrames: 3,
    timeoutMs: 5000,
  });
  let settled2 = false;
  p2.then(() => { settled2 = true; }, () => { settled2 = true; });
  for (let i = 0; i < 50 && !settled2; i += 1) {
    drainRaf(2000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  await p2;
  assert.equal(explicit.calls[0].coreWasmUrl, 'http://127.0.0.1:77/custom-core.wasm');
});

test('browser-boot: retired standalone-kernel options fail closed (no silent fallback to per-kernel dists)', async () => {
  for (const legacyOptions of [
    { legacyWasm: true },
    { legacyWasm: 'yes' },
    { shaperWasmBytes: new Uint8Array([9, 9, 9]) },
    { shaperUrl: 'http://127.0.0.1:77/crates/audit-font-shaper/dist/audit_font_shaper.wasm' },
    { bootOptions: { legacyWasm: true } },
    { bootOptions: { shaper: { advance: () => 0 } } },
    { bootOptions: { shaperWasmBytes: new Uint8Array([1]) } },
    { bootOptions: { layoutWasmUrl: 'http://127.0.0.1:77/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm' } },
  ]) {
    const { globals } = createFakePageGlobals();
    const createBoot = createFakeBootFactory({ frames: 3 });
    await assert.rejects(
      () => bootSampleInPage({
        globals,
        baseUrl: 'http://127.0.0.1:77/game/brick-breaker/',
        createBoot,
        ...legacyOptions,
        minFrames: 3,
        timeoutMs: 5000,
      }),
      (err) => err && err.code === 'SAMPLE_LEGACY_WASM_RETIRED',
      JSON.stringify(legacyOptions),
    );
    assert.equal(createBoot.calls.length, 0, 'legacy 请求不得创建 boot');
  }
  // 显式 false / null 不算 legacy 请求，默认统一核心 boot 正常创建。
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = createFakeBootFactory({ frames: 3 });
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:77/game/brick-breaker/',
    createBoot,
    legacyWasm: false,
    bootOptions: { legacyWasm: false, shaper: null, layoutWasmUrl: null },
    minFrames: 3,
    timeoutMs: 5000,
  });
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(3000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  await promise;
  assert.equal(createBoot.calls.length, 1);
  assert.equal(createBoot.calls[0].coreWasmUrl, 'http://127.0.0.1:77/crates/audit-core/dist-v2/audit_core.wasm');
});

test('browser-boot: evaluateGameScript falls back to ambient Web APIs but keeps DOM/timers virtual', async () => {
  const virtualWindow = {
    __marker: 'virtual',
    document: { __virtualDoc: true },
    location: { href: 'http://x/game/index.html' },
    console: { __virtualConsole: true },
  };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;
  const ambientCalls = [];
  const ambient = {
    __ambientStyleTag: 'ambient-style',
    fetch: (url, init) => { ambientCalls.push({ url, init }); return `fetched:${url}`; },
    URL: class AmbientURL {},
    URLSearchParams: class AmbientParams {},
    Blob: class AmbientBlob {},
    Image: class AmbientImage {},
    getComputedStyle: function ambientGetComputedStyle() { return { marker: this && this.__ambientStyleTag }; },
    queueMicrotask: function ambientQueueMicrotask(fn) { return fn(); },
    atob: (s) => `atob:${s}`,
    btoa: (s) => `btoa:${s}`,
    setTimeout: () => 1,
    requestAnimationFrame: () => 1,
    Event: class AmbientEvent {},
  };
  const result = evaluateGameScript(
    [
      'globalThis.__probe = {',
      '  urlType: typeof URL,',
      '  paramsType: typeof URLSearchParams,',
      '  blobType: typeof Blob,',
      '  imageType: typeof Image,',
      '  eventType: typeof Event,',
      '  style: getComputedStyle().marker,',
      '  qm: (queueMicrotask(() => {}), typeof queueMicrotask),',
      '  atob: atob("x"),',
      '  btoa: btoa("y"),',
      '  fetchResult: fetch("data.json?v=1"),',
      '  timerType: typeof setTimeout,',
      '  rafType: typeof requestAnimationFrame,',
      '  consoleIsVirtual: console.__virtualConsole === true,',
      '  windowIsVirtual: window === self && window === globalThis,',
      '};',
    ].join('\n'),
    virtualWindow,
    {},
    { ambient, baseUrl: 'http://127.0.0.1:9/game/fruit-ninja/' },
  );
  void result;
  const probe = virtualWindow.__probe;
  assert.equal(probe.urlType, 'function');
  assert.equal(probe.paramsType, 'function');
  assert.equal(probe.blobType, 'function');
  assert.equal(probe.imageType, 'function');
  assert.equal(probe.eventType, 'function');
  assert.equal(probe.style, 'ambient-style');
  assert.equal(probe.qm, 'function');
  assert.equal(probe.atob, 'atob:x');
  assert.equal(probe.btoa, 'btoa:y');
  assert.equal(probe.fetchResult, 'fetched:http://127.0.0.1:9/game/fruit-ninja/data.json?v=1');
  assert.deepEqual(ambientCalls, [{ url: 'http://127.0.0.1:9/game/fruit-ninja/data.json?v=1', init: undefined }]);
  // Virtual-only globals must never leak from the real page.
  assert.equal(probe.timerType, 'undefined');
  assert.equal(probe.rafType, 'undefined');
  assert.equal(probe.consoleIsVirtual, true);
  assert.equal(probe.windowIsVirtual, true);
});

test('browser-boot: evaluateGameScript prefers virtual window values over ambient (fetch override wins)', () => {
  const virtualWindow = {
    fetch: (url) => `virtual:${url}`,
    URL: class VirtualURL {},
  };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;
  evaluateGameScript(
    'globalThis.__probe = { fetch: fetch("x.js"), urlIsVirtual: URL.name === "VirtualURL" };',
    virtualWindow,
    {},
    { ambient: { fetch: () => 'ambient', URL: class AmbientURL {} }, baseUrl: 'http://h/game/g/' },
  );
  assert.deepEqual(virtualWindow.__probe, { fetch: 'virtual:x.js', urlIsVirtual: true });
});

test('browser-boot: createBrowserEnvFromPage forwards the real page console and env.console reaches the host console', () => {
  const { globals } = createFakePageGlobals();
  const forwarded = [];
  globals.console = {
    log: (...args) => forwarded.push(['log', ...args]),
    error: (...args) => forwarded.push(['error', ...args]),
  };
  const env = createBrowserEnvFromPage(globals, 'http://127.0.0.1:9/game/brick-breaker/');
  assert.equal(env.console, globals.console);

  // The virtual console forwarded by air-webhost reaches env.console.
  const withoutConsole = createFakePageGlobals();
  delete withoutConsole.globals.console;
  const envNoConsole = createBrowserEnvFromPage(withoutConsole.globals, 'http://127.0.0.1:9/game/brick-breaker/');
  assert.equal(envNoConsole.console, undefined);
});

test('browser-boot: bootSampleInPage defaults scriptErrors to throw and fails closed on failed-script diagnostics', async () => {
  const { globals, drainRaf } = createFakePageGlobals();
  const passingBoot = createFakeBootFactory({ frames: 5 });
  const okPromise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot: passingBoot,
    minFrames: 3,
    timeoutMs: 5000,
  });
  let settled = false;
  okPromise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  await okPromise;
  assert.equal(passingBoot.calls[0].options.scriptErrors, 'throw');
  assert.equal(globals.window.__airSample.ready, true);

  for (const scriptErrors of ['throw', 'record']) {
    const { globals: g2, drainRaf: drain2 } = createFakePageGlobals();
    const failingBoot = createFakeBootFactory({
      frames: 5,
      scripts: {
        executed: 1,
        failed: 1,
        skipped: 0,
        stopped: false,
        entries: [{ index: 0, kind: 'external', type: 'classic', status: 'failed', src: '/game/x/game.js' }],
      },
      errors: [{ phase: 'script', message: 'ReferenceError: fetch is not defined', code: null }],
    });
    const promise = bootSampleInPage({
      globals: g2,
      baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
      createBoot: failingBoot,
      minFrames: 3,
      timeoutMs: 5000,
      scriptErrors,
    });
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 50 && !done; i += 1) {
      drain2(1000 + i);
      await new Promise((r) => setTimeout(r, 0));
    }
    let caught = null;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `expected rejection for scriptErrors=${scriptErrors}`);
    assert.equal(caught.code, 'SAMPLE_SCRIPT_FAILED');
    assert.match(caught.message, /game script|boot error/);
    const sample = g2.window.__airSample;
    assert.equal(sample.ready, false);
    assert.ok(sample.error && sample.error.code === 'SAMPLE_SCRIPT_FAILED');
    assert.equal(failingBoot.calls[0].options.scriptErrors, scriptErrors);
  }
});

test('browser-boot: sampleFailureFromDiagnostics reports script failures and boot errors', () => {
  assert.equal(sampleFailureFromDiagnostics(null), null);
  assert.equal(sampleFailureFromDiagnostics({ scripts: { failed: 0 }, errors: [] }), null);
  assert.match(sampleFailureFromDiagnostics({ scripts: { failed: 1, executed: 1, entries: [{ status: 'failed', src: 'game.js' }] }, errors: [] }), /1 game script\(s\) failed/);
  assert.match(sampleFailureFromDiagnostics({ scripts: { failed: 0, executed: 1 }, errors: [{ message: 'boom' }] }), /1 boot error\(s\): boom/);
});

test('browser-boot: bootSampleInPage passes ambient page globals and baseUrl to the default evaluator', async () => {
  let capturedEvaluator = null;
  const { globals, drainRaf } = createFakePageGlobals();
  globals.fetch = (url) => `ambient-fetch:${url}`;
  const createBoot = (input) => {
    capturedEvaluator = input.options.evaluator;
    return createFakeBootFactory({ frames: 5 })(input);
  };
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/crossy-road/',
    createBoot,
    minFrames: 3,
    timeoutMs: 5000,
  });
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  await promise;
  assert.equal(typeof capturedEvaluator, 'function');
  const virtualWindow = { window: null, self: null, globalThis: null };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;
  const out = capturedEvaluator('return fetch("assets/level.json?v=2");', virtualWindow, { src: 'game.js' });
  assert.equal(out, 'ambient-fetch:http://127.0.0.1:9/game/crossy-road/assets/level.json?v=2');
});

test('browser-boot: module source is browser-safe (no node: imports, no package imports)', async () => {
  const fs = await import('node:fs');
  const url = await import('node:url');
  const source = fs.readFileSync(url.fileURLToPath(new URL('../../tools/air-sample-runner/browser-boot.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /from\s+['"]node:/);
  assert.doesNotMatch(source, /require\s*\(/);
  // Only relative imports of the audit src tree are allowed.
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const spec of imports) {
    assert.ok(spec.startsWith('.'), `expected relative import, got ${spec}`);
  }
  assert.ok(imports.some((s) => s.includes('src/air-web-boot/index.mjs')));
  // Fixture probe sanity: the shared passing probe matches the zero-DOM evaluator expectations.
  assert.equal(makePassingProbe().visibleNonCanvasCount, 0);
});

test('browser-boot: throwing requestAnimationFrame callback fails closed before ready', async () => {
  const scheduler = createFakeWebhostScheduler();
  const { globals, drainRaf } = createFakePageGlobals();
  const html = '<!doctype html><html><body><canvas id="c"></canvas><script>'
    + 'requestAnimationFrame(function () { throw new Error("RAF_BOOM"); });'
    + '</script></body></html>';
  let caught = null;
  try {
    await driveBootToSettlement(bootSampleInPage({
      globals,
      baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
      createBoot: createRealWebhostBootFactory(html, scheduler),
      minFrames: 3,
      timeoutMs: 5000,
    }), { drainRaf, onIteration: () => scheduler.runFrames() });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected boot to reject on a throwing rAF callback');
  assert.equal(caught.code, 'SAMPLE_SCRIPT_FAILED');
  assert.match(caught.message, /RAF_BOOM/);

  const sample = globals.window.__airSample;
  assert.equal(sample.ready, false);
  assert.equal(sample.error.code, 'SAMPLE_SCRIPT_FAILED');
  assert.ok(sample.runtimeErrorCount >= 1);
  assert.ok(sample.webhostErrorCount >= 1);
  const rAFError = sample.runtimeErrors.find((e) => /RAF_BOOM/.test(e.message || ''));
  assert.ok(rAFError, JSON.stringify(sample.runtimeErrors));
  assert.equal(rAFError.source, 'webhost');
  assert.equal(rAFError.phase, 'animation-frame');

  const report = reportForSample(sample);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('runtime-errors'));
  assert.match(report.reasons.join('\n'), /post-boot runtime errors/);
  assert.equal(report.runtimeErrors.count >= 1, true);

  const result = await runSampleWithCapturedSample(sample);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.pass, false);
  assert.ok(result.report.failedChecks.includes('runtime-errors'));
});

test('browser-boot: throwing setTimeout callback fails closed before ready', async () => {
  const scheduler = createFakeWebhostScheduler();
  const { globals, drainRaf } = createFakePageGlobals();
  const html = '<!doctype html><html><body><canvas id="c"></canvas><script>'
    + 'setTimeout(function () { throw new Error("TIMER_BOOM"); }, 20);'
    + '</script></body></html>';
  let caught = null;
  try {
    await driveBootToSettlement(bootSampleInPage({
      globals,
      baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
      createBoot: createRealWebhostBootFactory(html, scheduler),
      minFrames: 3,
      timeoutMs: 5000,
    }), {
      drainRaf,
      onIteration: (i) => {
        scheduler.runFrames();
        if (i >= 1) scheduler.advance(25);
      },
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected boot to reject on a throwing timer callback');
  assert.equal(caught.code, 'SAMPLE_SCRIPT_FAILED');
  assert.match(caught.message, /TIMER_BOOM/);

  const sample = globals.window.__airSample;
  assert.equal(sample.ready, false);
  const timerError = sample.runtimeErrors.find((e) => /TIMER_BOOM/.test(e.message || ''));
  assert.ok(timerError, JSON.stringify(sample.runtimeErrors));
  assert.equal(timerError.source, 'webhost');
  assert.equal(timerError.phase, 'timeout');

  const report = reportForSample(sample);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('runtime-errors'));
  const result = await runSampleWithCapturedSample(sample);
  assert.equal(result.exitCode, 1);
});

test('browser-boot: throwing DOMContentLoaded listener is captured and fails closed', async () => {
  const scheduler = createFakeWebhostScheduler();
  const { globals, drainRaf } = createFakePageGlobals();
  const html = '<!doctype html><html><body><canvas id="c"></canvas><script>'
    + 'document.addEventListener("DOMContentLoaded", function () { throw new Error("DCL_BOOM"); });'
    + '</script></body></html>';
  let caught = null;
  try {
    await driveBootToSettlement(bootSampleInPage({
      globals,
      baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
      createBoot: createRealWebhostBootFactory(html, scheduler),
      minFrames: 3,
      timeoutMs: 5000,
    }), { drainRaf, onIteration: () => scheduler.runFrames() });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected boot to reject on a throwing DOMContentLoaded listener');
  assert.equal(caught.code, 'SAMPLE_SCRIPT_FAILED');
  assert.match(caught.message, /DCL_BOOM/);

  const sample = globals.window.__airSample;
  assert.equal(sample.ready, false);
  assert.equal(sample.webhostErrorCount, 0);
  const listenerError = sample.runtimeErrors.find((e) => /DCL_BOOM/.test(e.message || ''));
  assert.ok(listenerError, JSON.stringify(sample.runtimeErrors));
  assert.equal(listenerError.source, 'virtual-document');
  assert.equal(listenerError.phase, 'DOMContentLoaded');

  const report = reportForSample(sample);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('runtime-errors'));
  const result = await runSampleWithCapturedSample(sample);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.pass, false);
});

test('browser-boot: virtual console.error and window error listeners fail closed', async () => {
  const scheduler = createFakeWebhostScheduler();
  for (const [name, script, expectedSource] of [
    ['console.error', 'console.error("CONSOLE_BOOM");', 'virtual-console'],
    ['window error listener', 'window.addEventListener("load", function () { throw new Error("WINDOW_LISTENER_BOOM"); });', 'virtual-window'],
  ]) {
    const { globals, drainRaf } = createFakePageGlobals();
    const html = `<!doctype html><html><body><canvas id="c"></canvas><script>${script}</script></body></html>`;
    let caught = null;
    try {
      await driveBootToSettlement(bootSampleInPage({
        globals,
        baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
        createBoot: createRealWebhostBootFactory(html, scheduler),
        minFrames: 3,
        timeoutMs: 5000,
      }), { drainRaf, onIteration: () => scheduler.runFrames() });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `expected failure for ${name}`);
    const sample = globals.window.__airSample;
    assert.equal(sample.ready, false);
    assert.ok(sample.runtimeErrors.some((e) => e.source === expectedSource), `${name}: ${JSON.stringify(sample.runtimeErrors)}`);
    assert.equal(reportForSample(sample).pass, false);
  }
});

test('browser-boot: real page window error and unhandledrejection fail closed and listeners clean up on dispose', async () => {
  for (const [eventType, event, expectedSource, pattern] of [
    ['error', { message: 'PAGE_BOOM' }, 'window', /PAGE_BOOM/],
    ['unhandledrejection', { reason: new Error('REJECTION_BOOM') }, 'unhandledrejection', /REJECTION_BOOM/],
  ]) {
    const { globals, windowObj, drainRaf, emitWindowEvent } = createFakePageGlobals();
    const baseCreate = createFakeBootFactory({ frames: 5 });
    const createBoot = (input) => {
      const boot = baseCreate(input);
      const init = boot.init.bind(boot);
      boot.init = async () => {
        await init();
        emitWindowEvent(eventType, event);
      };
      return boot;
    };
    let caught = null;
    try {
      await driveBootToSettlement(bootSampleInPage({
        globals,
        baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
        createBoot,
        minFrames: 3,
        timeoutMs: 5000,
      }), { drainRaf });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `expected failure for page ${eventType}`);
    assert.equal(caught.code, 'SAMPLE_SCRIPT_FAILED');
    const sample = windowObj.__airSample;
    assert.equal(sample.ready, false);
    const recorded = sample.runtimeErrors.find((e) => e.source === expectedSource);
    assert.ok(recorded, JSON.stringify(sample.runtimeErrors));
    assert.match(recorded.message, pattern);
    const report = reportForSample(sample);
    assert.equal(report.pass, false);
    assert.ok(report.failedChecks.includes('runtime-errors'));
    const result = await runSampleWithCapturedSample(sample);
    assert.equal(result.exitCode, 1);
  }

  // Listeners are removed on dispose so later page events do not mutate the sample.
  const { globals, windowObj, drainRaf, emitWindowEvent } = createFakePageGlobals();
  const okPromise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot: createFakeBootFactory({ frames: 5 }),
    minFrames: 3,
    timeoutMs: 5000,
  });
  const { sample } = await driveBootToSettlement(okPromise, { drainRaf });
  assert.equal(sample.ready, true);
  assert.equal(sample.runtimeErrorCount, 0);
  sample.dispose();
  emitWindowEvent('error', { message: 'AFTER_DISPOSE' });
  emitWindowEvent('unhandledrejection', { reason: 'AFTER_DISPOSE_REJ' });
  assert.equal(sample.runtimeErrorCount, 0);
  assert.equal(windowObj.__airSample.runtimeErrors.length, 0);
});

test('browser-boot: throwing handleEvent object listener on DOMContentLoaded fails closed', async () => {
  const scheduler = createFakeWebhostScheduler();
  const { globals, drainRaf } = createFakePageGlobals();
  const html = '<!doctype html><html><body><canvas id="c"></canvas><script>'
    + 'document.addEventListener("DOMContentLoaded", { handleEvent: function () { window.__ran = true; throw new Error("DOC_HANDLE_DCL_BOOM"); } });'
    + '</script></body></html>';
  let caught = null;
  try {
    await driveBootToSettlement(bootSampleInPage({
      globals,
      baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
      createBoot: createRealWebhostBootFactory(html, scheduler),
      minFrames: 3,
      timeoutMs: 5000,
    }), { drainRaf, onIteration: () => scheduler.runFrames() });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected boot to reject on a throwing handleEvent DOMContentLoaded listener');
  assert.equal(caught.code, 'SAMPLE_SCRIPT_FAILED');
  assert.match(caught.message, /DOC_HANDLE_DCL_BOOM/);

  const sample = globals.window.__airSample;
  assert.equal(sample.ready, false);
  assert.equal(sample.webhostErrorCount, 0);
  const dclError = sample.runtimeErrors.find((e) => /DOC_HANDLE_DCL_BOOM/.test(e.message || ''));
  assert.ok(dclError, JSON.stringify(sample.runtimeErrors));
  assert.equal(dclError.source, 'virtual-document');
  assert.equal(dclError.phase, 'DOMContentLoaded');

  const report = reportForSample(sample);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('runtime-errors'));
  const result = await runSampleWithCapturedSample(sample);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.pass, false);
});

test('browser-boot: throwing handleEvent object listener on post-boot custom document event fails closed', async () => {
  const scheduler = createFakeWebhostScheduler();
  const { globals, drainRaf } = createFakePageGlobals();
  const html = '<!doctype html><html><body><canvas id="c"></canvas><script>'
    + 'document.addEventListener("gameinit", { handleEvent: function () { window.__ran = true; throw new Error("GAMEINIT_HANDLE_BOOM"); } });'
    + 'requestAnimationFrame(function () { document.dispatchEvent(new Event("gameinit")); });'
    + '</script></body></html>';
  let caught = null;
  try {
    await driveBootToSettlement(bootSampleInPage({
      globals,
      baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
      createBoot: createRealWebhostBootFactory(html, scheduler),
      minFrames: 3,
      timeoutMs: 5000,
    }), { drainRaf, onIteration: () => scheduler.runFrames() });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected boot to reject on a throwing handleEvent custom document listener');
  assert.equal(caught.code, 'SAMPLE_SCRIPT_FAILED');
  assert.match(caught.message, /GAMEINIT_HANDLE_BOOM/);

  const sample = globals.window.__airSample;
  assert.equal(sample.ready, false);
  const initError = sample.runtimeErrors.find((e) => /GAMEINIT_HANDLE_BOOM/.test(e.message || ''));
  assert.ok(initError, JSON.stringify(sample.runtimeErrors));
  assert.equal(initError.source, 'virtual-document');
  assert.equal(initError.phase, 'gameinit');

  const report = reportForSample(sample);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('runtime-errors'));
  const result = await runSampleWithCapturedSample(sample);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.pass, false);
});

test('browser-boot: non-throwing handleEvent object listener still runs and passes', async () => {
  const scheduler = createFakeWebhostScheduler();
  const { globals, drainRaf } = createFakePageGlobals();
  const html = '<!doctype html><html><body><canvas id="c"></canvas><script>'
    + 'var handler = { handleEvent: function () {'
    + ' window.__ran = true;'
    + ' window.__thisIsListener = (this === handler);'
    + ' window.__eventType = window.__seenType;'
    + ' } };'
    + 'document.addEventListener("DOMContentLoaded", handler);'
    + '</script></body></html>';
  const { sample, boot } = await driveBootToSettlement(bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot: createRealWebhostBootFactory(html, scheduler),
    minFrames: 3,
    timeoutMs: 5000,
  }), { drainRaf, onIteration: () => scheduler.runFrames() });
  assert.equal(sample.ready, true);
  assert.equal(sample.runtimeErrorCount, 0);
  assert.equal(boot.window.__ran, true);
  assert.equal(boot.window.__thisIsListener, true);
  assert.equal(reportForSample(sample).pass, true);
});

test('browser-boot: sampleFailureFromDiagnostics rejects runtime error records and sample objects', () => {
  assert.equal(sampleFailureFromDiagnostics({ scripts: { failed: 0 }, errors: [] }, []), null);
  const withRuntime = sampleFailureFromDiagnostics(
    { scripts: { failed: 0 }, errors: [] },
    [{ source: 'webhost', phase: 'animation-frame', message: 'RAF_BOOM' }],
  );
  assert.match(withRuntime, /1 runtime error\(s\): animation-frame: RAF_BOOM/);
  const fromSample = sampleFailureFromDiagnostics(
    { scripts: { failed: 0 }, errors: [] },
    { runtimeErrors: [{ phase: 'timeout', message: 'TIMER_BOOM' }] },
  );
  assert.match(fromSample, /TIMER_BOOM/);

  const passSample = makePassingSample();
  assert.equal(reportForSample(passSample).pass, true);
});

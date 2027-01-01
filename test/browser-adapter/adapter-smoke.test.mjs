// adapter-smoke tests (M240): pure Node, dependency-injected mocks only —
// never launches Chrome. Covers the positive pass path, all fail-closed
// branches (AIR not ready, zero-DOM violation, non-favicon console error,
// favicon 404 exemption, page errors, slot refusal, browser lock refusal),
// the --out-dir guard, CLI exit-2 usage errors, deterministic JSON output,
// non-performance evidence flags, and the optional pixel gate.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import {
  runAdapterSmoke,
  parseAdapterSmokeArgs,
  formatUsage,
  assertOutDirAllowed,
  assertGameId,
  normalizeGames,
  normalizeEntryOverrides,
  resolveOriginalEntry,
  classifyConsoleErrors,
  isFaviconHttpError,
  evaluateZeroDom,
  evaluateGameVerdict,
  resolveStaticRequestPath,
  startAdapterStaticServer,
  renderMarkdownReport,
  stableStringify,
  UsageConfigError,
  SCHEMA,
  EVIDENCE_LAYERS,
  DEFAULT_VIEWPORT,
  TOL24_THRESHOLD,
} from '../../tools/browser-adapter/adapter-smoke.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const TOOL_PATH = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'adapter-smoke.mjs');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

function solidPng(r, g, b, size = 8) {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return encodePng({ width: size, height: size, data });
}

const WHITE_PNG = solidPng(255, 255, 255);
const WHITE_PNG_B64 = Buffer.from(WHITE_PNG).toString('base64');
const BLACK_PNG = solidPng(0, 0, 0);
const BLACK_PNG_B64 = Buffer.from(BLACK_PNG).toString('base64');

function makeFakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {
    if (child.exitCode === null) {
      child.exitCode = 0;
      child.emit('exit', 0);
      child.emit('close', 0);
    }
  };
  return child;
}

function makeFakeSpawn(log) {
  return (command, args, opts) => {
    log.spawnCalls.push({ command, args, opts });
    const child = makeFakeChild();
    const originalOn = child.stderr.on.bind(child.stderr);
    child.stderr.on = (event, handler) => {
      originalOn(event, handler);
      if (event === 'data') handler('DevTools listening on ws://127.0.0.1:1/devtools/browser/fake\n');
      return child.stderr;
    };
    return child;
  };
}

function passingAirBoot(extra = {}) {
  return { ready: true, error: null, state: 'ready', ...extra };
}

function passingAirProbe(extra = {}) {
  return {
    adapterReady: true,
    adapterError: null,
    dataset: { auditAdapterState: 'ready' },
    datasetState: 'ready',
    diagnostics: {
      frameCount: 12,
      drawCalls: 3,
      drawnBoxes: 4,
      drawnGlyphs: 20,
      textRunCount: 2,
      boxRunCount: 4,
      mode: 'webgl2-3d',
      error: null,
    },
    renderedText: [
      { text: '开始游戏', rect: [10, 20, 80, 24] },
      { text: '分数 0', rect: [10, 50, 60, 20] },
    ],
    renderedTextTotal: 2,
    zeroDom: { canvasCount: 1, visibleNonCanvasCount: 0, visibleNonCanvas: [] },
    ...extra,
  };
}

function passingOriginalProbe(extra = {}) {
  return {
    title: 'Brick Breaker',
    readyState: 'complete',
    visibleElementCount: 2,
    visibleElements: [
      { tagName: 'CANVAS', id: 'game', className: '', text: '', rect: [0, 0, 1000, 900] },
      { tagName: 'DIV', id: 'hud', className: 'overlay', text: '分数 0', rect: [10, 10, 100, 30] },
    ],
    canvasCount: 1,
    bodyTextSample: '分数 0',
    ...extra,
  };
}

function makeHarness(scenario = {}) {
  const log = {
    spawnCalls: [],
    cdpCalls: [],
    acquireCalls: [],
    releaseCalls: 0,
    serverStartCalls: [],
    serverCloseCalls: 0,
    consoleHandlers: [],
    exceptionHandlers: [],
    logHandlers: [],
  };

  const cdpFactory = () => {
    let stage = 'air';
    const client = {
      async connect() { return client; },
      async send(method, params = {}, sessionId) {
        log.cdpCalls.push({ method, params, sessionId });
        if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'T1' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'S1' };
        if (method === 'Page.navigate') {
          stage = String(params.url || '').includes('/game/') ? 'original' : 'air';
          const events = stage === 'air'
            ? (scenario.airEvents || { console: [], exceptions: [] })
            : (scenario.originalEvents || { console: [], exceptions: [] });
          for (const entry of events.console || []) {
            for (const h of log.consoleHandlers) h(entry);
          }
          for (const entry of events.exceptions || []) {
            for (const h of log.exceptionHandlers) h({ exceptionDetails: { text: entry } });
          }
          for (const entry of events.logs || []) {
            for (const h of log.logHandlers) h({ entry });
          }
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          if (expr.includes('window.__auditAdapter && window.__auditAdapter.ready')) {
            return { result: { value: scenario.airBoot || passingAirBoot() } };
          }
          if (expr.includes('renderedTextTotal')) {
            return { result: { value: scenario.airProbe || passingAirProbe() } };
          }
          if (expr.includes('visibleElements')) {
            return { result: { value: scenario.originalProbe || passingOriginalProbe() } };
          }
          return { result: { value: null } };
        }
        if (method === 'Page.captureScreenshot') {
          const png = stage === 'air'
            ? (scenario.airPng || WHITE_PNG)
            : (scenario.originalPng || WHITE_PNG);
          return { data: Buffer.from(png).toString('base64') };
        }
        return {};
      },
      on(event, handler) {
        if (event === 'Runtime.consoleAPICalled') log.consoleHandlers.push(handler);
        if (event === 'Runtime.exceptionThrown') log.exceptionHandlers.push(handler);
        if (event === 'Log.entryAdded') log.logHandlers.push(handler);
        return () => {};
      },
      close() {},
    };
    return client;
  };

  const deps = {
    spawn: makeFakeSpawn(log),
    cdpFactory,
    sleep: async () => {},
    acquireBrowserSlot: async (opts) => {
      log.acquireCalls.push(opts);
      return {
        ok: true,
        slotPath: 'fake-slot',
        release: async () => { log.releaseCalls += 1; return { released: true }; },
      };
    },
    startStaticServer: async (opts) => {
      log.serverStartCalls.push(opts);
      return {
        origin: 'http://127.0.0.1:1',
        port: 1,
        close: async () => { log.serverCloseCalls += 1; },
      };
    },
  };
  return { log, deps };
}

async function runScenario(scenario, optionOverrides = {}, depsOverrides = {}) {
  const { log, deps } = makeHarness(scenario);
  const outDir = scenario.outDir || fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-smoke-out-'));
  const adapterRoot = scenario.adapterRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-smoke-root-'));
  const mainRoot = scenario.mainRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-smoke-main-'));
  const options = {
    adapterRoot,
    games: ['brick-breaker'],
    outDir,
    mainRoot,
    bootTimeoutMs: 0,
    airSettleMs: 0,
    origSettleMs: 0,
    ...optionOverrides,
  };
  const result = await runAdapterSmoke(options, { ...deps, ...depsOverrides });
  return { result, log, outDir, adapterRoot, mainRoot };
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Positive pass
// ---------------------------------------------------------------------------

test('adapter-smoke 正向：AIR ready + zeroDom 通过 + 无错 + 同字节 PNG -> exit 0，报告带非性能标记', async () => {
  await withTempDir('adapter-smoke-pos-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const adapterRoot = path.join(tmp, 'adapter');
    const mainRoot = path.join(tmp, 'main');
    fs.mkdirSync(adapterRoot, { recursive: true });
    fs.mkdirSync(mainRoot, { recursive: true });
    const { log, deps } = makeHarness({});
    const result = await runAdapterSmoke({
      adapterRoot,
      games: 'brick-breaker,fruit-ninja',
      outDir,
      mainRoot,
      bootTimeoutMs: 0,
      airSettleMs: 0,
      origSettleMs: 0,
    }, deps);
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(result.report.schema, SCHEMA);
    assert.equal(result.report.windowValid, false);
    assert.equal(result.report.perfClaim, false);
    assert.deepEqual(result.report.evidenceLayers, [...EVIDENCE_LAYERS]);
    assert.equal(result.report.pixelGate.enforced, false);
    assert.equal(result.report.pixelGateEnforced, false);
    assert.equal(result.report.games.length, 2);
    for (const g of result.report.games) {
      assert.equal(g.pass, true);
      assert.deepEqual(g.reasons, []);
      assert.equal(g.air.adapterReady, true);
      assert.equal(g.air.zeroDom.pass, true);
      assert.equal(g.air.nonFaviconConsoleErrorCount, 0);
      assert.deepEqual(g.air.pageErrors, []);
      assert.deepEqual(g.original.pageErrors, []);
      assert.equal(g.pixel.meanAbs, 0);
      assert.equal(g.pixel.tol24, 0);
      assert.equal(g.pixel.maxDelta, 0);
      assert.equal(g.original.visibleElementCount, 2);
      assert.equal(g.original.visibleElements.length, 2);
    }
    // screenshots + reports on disk
    for (const id of ['brick-breaker', 'fruit-ninja']) {
      assert.equal(fs.existsSync(path.join(outDir, id, 'air.png')), true);
      assert.equal(fs.existsSync(path.join(outDir, id, 'original.png')), true);
    }
    assert.equal(fs.existsSync(path.join(outDir, 'adapter-smoke-report.json')), true);
    assert.equal(fs.existsSync(path.join(outDir, 'adapter-smoke-report.md')), true);
    const md = fs.readFileSync(path.join(outDir, 'adapter-smoke-report.md'), 'utf8');
    assert.ok(/[一-鿿]/.test(md), 'Markdown 报告为中文');
    assert.ok(md.includes('总体结论：通过'));
    assert.ok(md.includes('windowValid=false'));
    assert.ok(md.includes('perfClaim=false'));
    // slot discipline: acquired once and released, server closed
    assert.equal(log.acquireCalls.length, 1);
    assert.equal(log.releaseCalls, 1);
    assert.equal(log.serverStartCalls.length, 1);
    assert.equal(log.serverCloseCalls, 1);
    // strictly serial: only one Chrome spawned per game, sequentially
    assert.equal(log.spawnCalls.length, 2);
    assert.equal(log.spawnCalls[0].args.includes('about:blank'), true);
  });
});

// ---------------------------------------------------------------------------
// Fail-closed negative branches
// ---------------------------------------------------------------------------

test('adapter-smoke 负向：AIR 未 ready -> fail-closed exit 1', async () => {
  const { result } = await runScenario({
    airBoot: { ready: false, error: null, state: 'booting' },
    airProbe: passingAirProbe({ adapterReady: false, datasetState: 'booting' }),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.pass, false);
  assert.equal(result.report.games[0].pass, false);
  assert.ok(result.report.games[0].reasons.some((r) => r.includes('AIR 适配页未就绪')));
  cleanupDir(result.outDir);
});

test('adapter-smoke 负向：zeroDom 可见非 canvas 元素超限 -> exit 1', async () => {
  const { result } = await runScenario({
    airProbe: passingAirProbe({
      zeroDom: { canvasCount: 1, visibleNonCanvasCount: 2, visibleNonCanvas: ['DIV#hud.overlay', 'BUTTON#start.'] },
    }),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.games[0].pass, false);
  assert.equal(result.report.games[0].air.zeroDom.pass, false);
  assert.ok(result.report.games[0].reasons.some((r) => r.includes('zeroDom 未通过')));
  cleanupDir(result.outDir);
});

test('adapter-smoke 负向：非 favicon 控制台错误 -> exit 1', async () => {
  const { result } = await runScenario({
    airEvents: {
      console: [{ type: 'error', args: [{ value: 'TypeError: boom in adapter' }] }],
      exceptions: [],
    },
  });
  assert.equal(result.exitCode, 1);
  const g = result.report.games[0];
  assert.equal(g.pass, false);
  assert.equal(g.air.nonFaviconConsoleErrorCount, 1);
  assert.equal(g.air.faviconHttpErrors.length, 0);
  assert.equal(g.air.consoleErrors.length, 1);
  assert.ok(g.reasons.some((r) => r.includes('非 favicon 控制台错误')));
  cleanupDir(result.outDir);
});

test('adapter-smoke 负向：favicon.ico 404 被正确豁免，不误判，且全量数组保留', async () => {
  const { result } = await runScenario({
    airEvents: {
      console: [],
      exceptions: [],
      logs: [{
        level: 'error',
        source: 'network',
        text: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
        url: 'http://127.0.0.1:1/favicon.ico',
      }],
    },
  });
  assert.equal(result.exitCode, 0);
  const g = result.report.games[0];
  assert.equal(g.pass, true);
  assert.equal(g.air.faviconHttpErrors.length, 1);
  assert.equal(g.air.nonFaviconConsoleErrorCount, 0);
  assert.equal(g.air.consoleErrors.length, 1, '全量 consoleErrors 仍写入 JSON');
  assert.equal(g.air.consoleErrors[0].url, 'http://127.0.0.1:1/favicon.ico');
  cleanupDir(result.outDir);
});

test('adapter-smoke 负向：favicon.ico 非 404 错误或非 favicon 404 不被豁免', async () => {
  const favicon500 = classifyConsoleErrors([
    { source: 'network', text: 'Failed to load resource: 500', url: 'http://127.0.0.1:1/favicon.ico' },
  ]);
  assert.equal(favicon500.nonFaviconConsoleErrorCount, 1);
  assert.equal(favicon500.faviconHttpErrors.length, 0);
  const other404 = classifyConsoleErrors([
    { source: 'network', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://127.0.0.1:1/missing.png' },
  ]);
  assert.equal(other404.nonFaviconConsoleErrorCount, 1);
  assert.equal(isFaviconHttpError({ source: 'network', text: '404', url: '/assets/favicon.ico' }), true);
  assert.equal(isFaviconHttpError({ source: 'console-api', text: 'favicon error' }), false);
});

test('adapter-smoke 负向：AIR pageErrors 非空 -> exit 1', async () => {
  const { result } = await runScenario({
    airEvents: { console: [], exceptions: ['ReferenceError: x is not defined'] },
  });
  assert.equal(result.exitCode, 1);
  const g = result.report.games[0];
  assert.equal(g.pass, false);
  assert.equal(g.air.pageErrors.length, 1);
  assert.ok(g.air.pageErrors[0].includes('ReferenceError'));
  assert.ok(g.reasons.some((r) => r.includes('AIR 页面错误')));
  cleanupDir(result.outDir);
});

test('adapter-smoke 负向：原版 pageErrors 非空 -> exit 1', async () => {
  const { result } = await runScenario({
    originalEvents: { console: [], exceptions: ['Uncaught TypeError: game crashed'] },
  });
  assert.equal(result.exitCode, 1);
  const g = result.report.games[0];
  assert.equal(g.pass, false);
  assert.equal(g.air.pageErrors.length, 0);
  assert.equal(g.original.pageErrors.length, 1);
  assert.ok(g.reasons.some((r) => r.includes('原版页面错误')));
  cleanupDir(result.outDir);
});

test('adapter-smoke 负向：slot 拒绝 -> fail-closed exit 1，不启动服务/Chrome，仍写报告', async () => {
  const { log, deps } = makeHarness({});
  deps.acquireBrowserSlot = async () => ({ ok: false, reason: 'active browser slots full (max 2)', release: async () => ({}) });
  await withTempDir('adapter-smoke-slot-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const adapterRoot = path.join(tmp, 'adapter');
    const mainRoot = path.join(tmp, 'main');
    fs.mkdirSync(adapterRoot, { recursive: true });
    fs.mkdirSync(mainRoot, { recursive: true });
    const result = await runAdapterSmoke({
      adapterRoot, games: 'brick-breaker', outDir, mainRoot, bootTimeoutMs: 0,
    }, deps);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.equal(result.report.slot.ok, false);
    assert.ok(result.report.slot.reason.includes('slots full'));
    assert.ok(result.report.reasons.some((r) => r.includes('浏览器槽位被拒绝')));
    assert.equal(result.report.games[0].pass, false);
    assert.equal(log.spawnCalls.length, 0, '槽位被拒后不得启动 Chrome');
    assert.equal(log.serverStartCalls.length, 0, '槽位被拒后不得启动静态服务');
    assert.equal(log.releaseCalls, 0);
    assert.equal(fs.existsSync(path.join(outDir, 'adapter-smoke-report.json')), true);
    assert.equal(fs.existsSync(path.join(outDir, 'adapter-smoke-report.md')), true);
  });
});

test('adapter-smoke 负向：.team/chrome.lock 存在 -> 拒绝启动 fail-closed', async () => {
  await withTempDir('adapter-smoke-lock-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const adapterRoot = path.join(tmp, 'adapter');
    const mainRoot = path.join(tmp, 'main');
    fs.mkdirSync(adapterRoot, { recursive: true });
    fs.mkdirSync(path.join(mainRoot, '.team'), { recursive: true });
    fs.writeFileSync(path.join(mainRoot, '.team', 'chrome.lock'), 'locked', 'utf8');
    const { log, deps } = makeHarness({});
    const result = await runAdapterSmoke({
      adapterRoot, games: 'brick-breaker', outDir, mainRoot, bootTimeoutMs: 0,
    }, deps);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.browserLock.refused, true);
    assert.ok(result.report.reasons.some((r) => r.includes('chrome.lock')));
    assert.equal(log.spawnCalls.length, 0);
    assert.equal(log.acquireCalls.length, 0);
    assert.equal(fs.existsSync(path.join(outDir, 'adapter-smoke-report.json')), true);
  });
});

test('adapter-smoke 负向：.team/air-perf-active 存在 -> 拒绝启动 fail-closed', async () => {
  await withTempDir('adapter-smoke-perf-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const adapterRoot = path.join(tmp, 'adapter');
    const mainRoot = path.join(tmp, 'main');
    fs.mkdirSync(adapterRoot, { recursive: true });
    fs.mkdirSync(path.join(mainRoot, '.team'), { recursive: true });
    fs.writeFileSync(path.join(mainRoot, '.team', 'air-perf-active'), 'perf', 'utf8');
    const { deps } = makeHarness({});
    const result = await runAdapterSmoke({
      adapterRoot, games: 'brick-breaker', outDir, mainRoot, bootTimeoutMs: 0,
    }, deps);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.browserLock.refused, true);
    assert.ok(result.report.reasons.some((r) => r.includes('air-perf-active')));
  });
});

test('adapter-smoke 负向：Chrome 可执行文件缺失 -> fail-closed exit 1', async () => {
  await withTempDir('adapter-smoke-chrome-', async (tmp) => {
    const outDir = path.join(tmp, 'out');
    const adapterRoot = path.join(tmp, 'adapter');
    const mainRoot = path.join(tmp, 'main');
    fs.mkdirSync(adapterRoot, { recursive: true });
    fs.mkdirSync(mainRoot, { recursive: true });
    const { log, deps } = makeHarness({});
    const result = await runAdapterSmoke({
      adapterRoot, games: 'brick-breaker', outDir, mainRoot, bootTimeoutMs: 0,
      chromePath: path.join(tmp, 'no-such-chrome.exe'),
    }, deps);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.chrome.ok, false);
    assert.ok(result.report.reasons.some((r) => r.includes('Chrome 不可用')));
    assert.equal(log.spawnCalls.length, 0);
    assert.equal(fs.existsSync(path.join(outDir, 'adapter-smoke-report.json')), true);
  });
});

// ---------------------------------------------------------------------------
// Pixel gate semantics
// ---------------------------------------------------------------------------

test('adapter-smoke 像素门：未传阈值时 pixelGateEnforced=false，tol24 很大仍 pass', async () => {
  const { result } = await runScenario({
    airPng: BLACK_PNG,
    originalPng: WHITE_PNG,
  });
  assert.equal(result.exitCode, 0);
  const g = result.report.games[0];
  assert.equal(result.report.pixelGate.enforced, false);
  assert.equal(result.report.pixelGateEnforced, false);
  assert.equal(result.report.pixelGate.maxTol24, null);
  assert.equal(result.report.pixelGate.maxMeanAbs, null);
  assert.equal(g.pixel.tol24, 1);
  assert.equal(g.pixel.meanAbs, 191.25);
  assert.equal(g.pixel.maxDelta, 255);
  assert.equal(g.pass, true);
  cleanupDir(result.outDir);
});

test('adapter-smoke 像素门：传 --max-tol24 后超阈 fail，并在报告 pixelGateEnforced=true', async () => {
  const { result } = await runScenario({
    airPng: BLACK_PNG,
    originalPng: WHITE_PNG,
  }, { maxTol24: 0.01 });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.pixelGate.enforced, true);
  assert.equal(result.report.pixelGateEnforced, true);
  assert.equal(result.report.pixelGate.maxTol24, 0.01);
  const g = result.report.games[0];
  assert.equal(g.pass, false);
  assert.ok(g.reasons.some((r) => r.includes('tol24')));
  cleanupDir(result.outDir);
});

test('adapter-smoke 像素门：传 --max-mean-abs 后超阈 fail；同字节图像在阈值内 pass', async () => {
  const fail = await runScenario({
    airPng: BLACK_PNG,
    originalPng: WHITE_PNG,
  }, { maxMeanAbs: 10 });
  assert.equal(fail.result.exitCode, 1);
  assert.equal(fail.result.report.pixelGate.enforced, true);
  assert.ok(fail.result.report.games[0].reasons.some((r) => r.includes('meanAbs')));
  cleanupDir(fail.result.outDir);

  const pass = await runScenario({
    airPng: WHITE_PNG,
    originalPng: WHITE_PNG,
  }, { maxTol24: 0, maxMeanAbs: 0 });
  assert.equal(pass.result.exitCode, 0);
  assert.equal(pass.result.report.pixelGate.enforced, true);
  assert.equal(pass.result.report.games[0].pixel.tol24, 0);
  assert.equal(pass.result.report.games[0].pixel.meanAbs, 0);
  cleanupDir(pass.result.outDir);
});

test('adapter-smoke 像素统计：尺寸不匹配 -> 像素对拍失败 fail-closed', async () => {
  const { result } = await runScenario({
    airPng: WHITE_PNG,
    originalPng: solidPng(255, 255, 255, 4),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.games[0].pixel.error !== null, true);
  assert.ok(result.report.games[0].reasons.some((r) => r.includes('像素对拍失败')));
  cleanupDir(result.outDir);
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

test('adapter-smoke 确定性：两次相同输入 JSON 报告逐字节一致（无时间戳）', async () => {
  await withTempDir('adapter-smoke-det-', async (tmp) => {
    const adapterRoot = path.join(tmp, 'adapter');
    const mainRoot = path.join(tmp, 'main');
    fs.mkdirSync(adapterRoot, { recursive: true });
    fs.mkdirSync(mainRoot, { recursive: true });
    const runOnce = async (outDir) => {
      const { deps } = makeHarness({});
      const res = await runAdapterSmoke({
        adapterRoot,
        games: 'brick-breaker',
        outDir,
        mainRoot,
        bootTimeoutMs: 0,
        airSettleMs: 0,
        origSettleMs: 0,
      }, deps);
      return fs.readFileSync(path.join(outDir, 'adapter-smoke-report.json'));
    };
    const bytesA = await runOnce(path.join(tmp, 'out-a'));
    const bytesB = await runOnce(path.join(tmp, 'out-b'));
    assert.equal(Buffer.compare(bytesA, bytesB), 0, '两次运行的 JSON 报告逐字节一致');
    const text = bytesA.toString('utf8');
    assert.equal(/20\d\d-\d\d-\d\dT/.test(text), false, '报告不得含时间戳');
    assert.equal(/generatedAt|timestamp/i.test(text), false, '报告不得含生成时间字段');
    assert.equal(/\r/.test(text), false, '报告为 LF 换行');
    const parsed = JSON.parse(text);
    assert.equal(parsed.windowValid, false);
    assert.equal(parsed.perfClaim, false);
    // keys are stable-sorted
    assert.deepEqual(Object.keys(parsed), [...Object.keys(parsed)].sort());
  });
});

// ---------------------------------------------------------------------------
// Out-dir guard
// ---------------------------------------------------------------------------

test('out-dir 守卫：reports/（任意大小写）拒绝，仓库其它路径拒绝，out/ 与 tmpdir 允许', async () => {
  await withTempDir('adapter-smoke-guard-', async (tmp) => {
    const repo = path.join(tmp, 'repo');
    const fakeTmp = path.join(tmp, 'tmp');
    fs.mkdirSync(path.join(repo, 'out'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'reports'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(fakeTmp, { recursive: true });
    const guardOpts = { repoRoot: repo, tmpDir: fakeTmp };

    // reports/ refused (lowercase, uppercase, mixed case, nested)
    for (const bad of [
      path.join(repo, 'reports', 'x'),
      path.join(repo, 'REPORTS', 'x'),
      path.join(repo, 'RePoRtS', 'x'),
      path.join(repo, 'out', 'reports', 'x'),
      path.join(repo, 'out', 'REPORTS', 'x'),
    ]) {
      assert.throws(() => assertOutDirAllowed(bad, guardOpts), UsageConfigError, `应拒绝 ${bad}`);
    }
    // .. traversal refused (raw and encoded)
    for (const bad of [
      `${path.join(repo, 'out')}/../reports/x`,
      `${path.join(repo, 'out')}/..\\..\\evil`,
      '../reports/x',
      'out/../reports',
    ]) {
      assert.throws(() => assertOutDirAllowed(bad, guardOpts), UsageConfigError, `应拒绝 ${bad}`);
    }
    // repo paths outside out/ refused
    assert.throws(() => assertOutDirAllowed(path.join(repo, 'src', 'x'), guardOpts), UsageConfigError);
    assert.throws(() => assertOutDirAllowed(repo, guardOpts), UsageConfigError);
    assert.throws(() => assertOutDirAllowed(path.join(tmp, 'other', 'x'), guardOpts), UsageConfigError);

    // allowed: repo out/ and the tmpdir
    const okOut = assertOutDirAllowed(path.join(repo, 'out', 'adapter-smoke'), guardOpts);
    assert.equal(okOut.allowedRoot, 'repo-out');
    const okTmp = assertOutDirAllowed(path.join(fakeTmp, 'adapter-smoke-x'), guardOpts);
    assert.equal(okTmp.allowedRoot, 'tmpdir');

    // empty / NUL refused
    assert.throws(() => assertOutDirAllowed('', guardOpts), UsageConfigError);
    assert.throws(() => assertOutDirAllowed('bad\0dir', guardOpts), UsageConfigError);
  });
});

test('out-dir 守卫：runAdapterSmoke 在 out-dir 非法时抛 UsageConfigError 且不写任何文件', async () => {
  await withTempDir('adapter-smoke-guard-run-', async (tmp) => {
    const repo = path.join(tmp, 'repo');
    const adapterRoot = path.join(repo, 'adapter');
    fs.mkdirSync(adapterRoot, { recursive: true });
    const { log, deps } = makeHarness({});
    await assert.rejects(
      () => runAdapterSmoke({
        adapterRoot,
        games: 'brick-breaker',
        outDir: path.join(repo, 'reports', 'smoke'),
        repoRoot: repo,
        mainRoot: path.join(tmp, 'main'),
      }, deps),
      (err) => err instanceof UsageConfigError && err.exitCode === 2,
    );
    assert.equal(fs.existsSync(path.join(repo, 'reports')), false);
    assert.equal(log.spawnCalls.length, 0);
    assert.equal(log.acquireCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Argument parsing / CLI exit 2
// ---------------------------------------------------------------------------

test('parseAdapterSmokeArgs：合法参数解析与默认值', () => {
  const opts = parseAdapterSmokeArgs([
    '--adapter-root', 'D:/x/adapter',
    '--games', 'brick-breaker, fruit-ninja',
    '--out-dir', 'D:/x/out/smoke',
    '--entry', 'brick-breaker:game/index.html',
    '--entry', 'fruit-ninja:game.html',
    '--width', '1200',
    '--height', '800',
    '--dpr', '2',
    '--boot-timeout-ms', '1000',
    '--orig-settle-ms', '10',
    '--air-settle-ms', '20',
    '--chrome', 'C:/chrome.exe',
    '--max-tol24', '0.5',
    '--max-mean-abs', '12',
  ]);
  assert.equal(opts.adapterRoot, 'D:/x/adapter');
  assert.deepEqual(opts.games, ['brick-breaker', 'fruit-ninja']);
  assert.equal(opts.outDir, 'D:/x/out/smoke');
  assert.deepEqual(opts.entryOverrides, { 'brick-breaker': 'game/index.html', 'fruit-ninja': 'game.html' });
  assert.equal(opts.width, 1200);
  assert.equal(opts.height, 800);
  assert.equal(opts.dpr, 2);
  assert.equal(opts.bootTimeoutMs, 1000);
  assert.equal(opts.origSettleMs, 10);
  assert.equal(opts.airSettleMs, 20);
  assert.equal(opts.chromePath, 'C:/chrome.exe');
  assert.equal(opts.maxTol24, 0.5);
  assert.equal(opts.maxMeanAbs, 12);
  assert.deepEqual(parseAdapterSmokeArgs(['--help']), { help: true });
});

test('parseAdapterSmokeArgs：未知参数 / 缺必填 / 越界数值均抛 UsageConfigError(exitCode=2)', () => {
  const base = ['--adapter-root', 'D:/a', '--games', 'g1', '--out-dir', 'D:/out/x'];
  const badCases = [
    [...base, '--bogus'],
    [...base, 'positional'],
    ['--games', 'g1', '--out-dir', 'D:/out/x'],
    ['--adapter-root', 'D:/a', '--out-dir', 'D:/out/x'],
    ['--adapter-root', 'D:/a', '--games', 'g1'],
    [...base, '--max-tol24', '1.5'],
    [...base, '--max-tol24', '-0.1'],
    [...base, '--max-mean-abs', '256'],
    [...base, '--max-mean-abs', 'abc'],
    [...base, '--width', '0'],
    [...base, '--height', '1.5'],
    [...base, '--dpr', '0'],
    [...base, '--boot-timeout-ms', '-1'],
    [...base, '--entry', 'brick-breaker'],
    [...base, '--entry', 'brick-breaker:../escape.html'],
    [...base, '--entry', 'brick-breaker:C:/abs.html'],
    [...base, '--games', 'a,'],
    [...base, '--games', 'a,a'],
    [...base, '--adapter-root'],
  ];
  for (const argv of badCases) {
    assert.throws(() => parseAdapterSmokeArgs(argv), (err) => err instanceof UsageConfigError && err.exitCode === 2, `argv=${argv.join(' ')}`);
  }
});

test('normalizeGames / assertGameId / normalizeEntryOverrides 负向校验', () => {
  assert.deepEqual(normalizeGames('a,b'), ['a', 'b']);
  assert.throws(() => normalizeGames(''), UsageConfigError);
  assert.throws(() => normalizeGames('a,,b'), UsageConfigError);
  assert.throws(() => assertGameId('../x'), UsageConfigError);
  assert.throws(() => assertGameId('a/b'), UsageConfigError);
  assert.throws(() => assertGameId(''), UsageConfigError);
  assert.deepEqual(normalizeEntryOverrides(['g:index.html']), { g: 'index.html' });
  assert.throws(() => normalizeEntryOverrides([':index.html']), UsageConfigError);
  assert.throws(() => normalizeEntryOverrides('g:index.html'), UsageConfigError);
});

test('CLI 用法错误 exit code 2 并输出中文用法说明', () => {
  const usage = formatUsage();
  assert.ok(/用法:/.test(usage));
  assert.ok(/--adapter-root/.test(usage));
  assert.ok(/--out-dir/.test(usage));
  assert.ok(/退出码/.test(usage));

  for (const args of [
    ['--unknown-flag'],
    ['--adapter-root', os.tmpdir(), '--games', 'g1'],
    ['--adapter-root', os.tmpdir(), '--games', 'g1', '--out-dir', 'reports/x'],
    ['--adapter-root', os.tmpdir(), '--games', 'g1', '--out-dir', path.join(os.tmpdir(), 'out'), '--max-tol24', '9'],
  ]) {
    const res = spawnSync(process.execPath, [TOOL_PATH, ...args], { encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 2, `args=${args.join(' ')} stderr=${res.stderr}`);
    assert.ok(/用法:/.test(res.stderr), 'stderr 含中文用法说明');
  }
});

// ---------------------------------------------------------------------------
// Static server (real, pure Node, no Chrome)
// ---------------------------------------------------------------------------

function rawHttpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('静态服务：MIME 正确、cache-control: no-store、拒绝路径穿越', async () => {
  await withTempDir('adapter-smoke-server-', async (tmp) => {
    const root = path.join(tmp, 'adapter');
    fs.mkdirSync(path.join(root, 'g1', 'game'), { recursive: true });
    fs.writeFileSync(path.join(root, 'g1', 'index.html'), '<!doctype html><canvas id="c"></canvas>', 'utf8');
    fs.writeFileSync(path.join(root, 'g1', 'app.mjs'), 'export const x = 1;', 'utf8');
    fs.writeFileSync(path.join(root, 'g1', 'app.js'), 'var x = 1;', 'utf8');
    fs.writeFileSync(path.join(root, 'g1', 'style.css'), 'body{}', 'utf8');
    fs.writeFileSync(path.join(root, 'g1', 'data.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(root, 'g1', 'core.wasm'), Buffer.from([0, 97, 115, 109]));
    fs.writeFileSync(path.join(root, 'g1', 'shot.png'), WHITE_PNG);
    fs.writeFileSync(path.join(root, 'g1', 'favicon.ico'), Buffer.from([0, 0, 1, 0]));
    fs.writeFileSync(path.join(root, 'g1', 'font.ttf'), Buffer.from([0, 1, 0, 0]));
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'SECRET', 'utf8');

    const server = await startAdapterStaticServer({ rootDir: root });
    try {
      const cases = [
        ['/g1/index.html', 'text/html'],
        ['/g1/app.mjs', 'text/javascript'],
        ['/g1/app.js', 'text/javascript'],
        ['/g1/style.css', 'text/css'],
        ['/g1/data.json', 'application/json'],
        ['/g1/core.wasm', 'application/wasm'],
        ['/g1/shot.png', 'image/png'],
        ['/g1/favicon.ico', 'image/x-icon'],
        ['/g1/font.ttf', 'font/ttf'],
      ];
      for (const [p, expectedType] of cases) {
        const res = await rawHttpGet(server.port, p);
        assert.equal(res.status, 200, p);
        assert.ok(String(res.headers['content-type']).startsWith(expectedType), `${p} content-type=${res.headers['content-type']}`);
        assert.equal(res.headers['cache-control'], 'no-store', `${p} cache-control`);
      }
      // traversal attempts
      for (const bad of ['/../secret.txt', '/%2e%2e/secret.txt', '/g1/../../secret.txt', '/g1/%2e%2e/%2e%2e/secret.txt', '/g1\\..\\..\\secret.txt']) {
        const res = await rawHttpGet(server.port, bad);
        assert.ok(res.status === 403 || res.status === 400, `${bad} status=${res.status}`);
        assert.equal(res.body.includes('SECRET'), false, `${bad} 不得泄露文件内容`);
      }
      const nul = await rawHttpGet(server.port, '/g1/a%00b');
      assert.equal(nul.status, 400);
      const missing = await rawHttpGet(server.port, '/g1/nope.js');
      assert.equal(missing.status, 404);
      // POST refused
      const postStatus = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.port, path: '/g1/index.html', method: 'POST' }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(postStatus, 405);
    } finally {
      await server.close();
    }
  });
});

test('resolveStaticRequestPath：纯函数拒绝 NUL/反斜杠/.. 与越界', () => {
  const root = path.resolve(os.tmpdir());
  assert.equal(resolveStaticRequestPath(root, '/a/../b').ok, false);
  assert.equal(resolveStaticRequestPath(root, '/a%5Cb').ok, false);
  assert.equal(resolveStaticRequestPath(root, '/a%00b').ok, false);
  assert.equal(resolveStaticRequestPath(root, '/%E0%A4%A').ok, false);
  const winAbs = resolveStaticRequestPath(root, '/C:/Windows/win.ini');
  assert.equal(winAbs.ok, false);
  assert.ok(winAbs.status === 403 || winAbs.status === 404);
});

// ---------------------------------------------------------------------------
// Entry resolution
// ---------------------------------------------------------------------------

test('resolveOriginalEntry：--entry 覆盖 > scene.json entry > game/index.html > game.html', async () => {
  await withTempDir('adapter-smoke-entry-', async (tmp) => {
    const adapterRoot = path.join(tmp, 'adapter');
    const g1 = path.join(adapterRoot, 'g1');
    fs.mkdirSync(path.join(g1, 'game'), { recursive: true });
    fs.writeFileSync(path.join(g1, 'game', 'index.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(g1, 'scene.json'), JSON.stringify({ entry: 'game.html' }), 'utf8');
    assert.equal(resolveOriginalEntry({ adapterRoot, gameId: 'g1' }), 'game.html');
    assert.equal(resolveOriginalEntry({ adapterRoot, gameId: 'g1', entryOverrides: { g1: 'other.html' } }), 'other.html');

    fs.writeFileSync(path.join(g1, 'scene.json'), JSON.stringify({}), 'utf8');
    assert.equal(resolveOriginalEntry({ adapterRoot, gameId: 'g1' }), 'index.html');

    fs.rmSync(path.join(g1, 'game', 'index.html'));
    fs.writeFileSync(path.join(g1, 'game', 'game.html'), '<html></html>', 'utf8');
    assert.equal(resolveOriginalEntry({ adapterRoot, gameId: 'g1' }), 'game.html');

    // invalid scene entry fails closed
    fs.writeFileSync(path.join(g1, 'scene.json'), JSON.stringify({ entry: '../evil.html' }), 'utf8');
    assert.throws(() => resolveOriginalEntry({ adapterRoot, gameId: 'g1' }), /scene\.json entry 非法/);
  });
});

// ---------------------------------------------------------------------------
// Pure verdict helpers
// ---------------------------------------------------------------------------

test('evaluateZeroDom / evaluateGameVerdict：零 DOM 与默认通过条件精确', () => {
  assert.equal(evaluateZeroDom({ canvasCount: 1, visibleNonCanvasCount: 0, visibleNonCanvas: [] }).pass, true);
  assert.equal(evaluateZeroDom({ canvasCount: 2, visibleNonCanvasCount: 0, visibleNonCanvas: [] }).pass, false);
  assert.equal(evaluateZeroDom({ canvasCount: 1, visibleNonCanvasCount: 1, visibleNonCanvas: ['DIV'] }).pass, false);
  assert.equal(evaluateZeroDom(null).pass, false);

  const air = {
    adapterReady: true,
    zeroDom: { pass: true, failures: [] },
    nonFaviconConsoleErrorCount: 0,
    pageErrors: [],
  };
  const original = { pageErrors: [] };
  const pixel = { tol24: 0, meanAbs: 0, error: null };
  assert.deepEqual(evaluateGameVerdict({ air, original, pixel }), { pass: true, reasons: [] });
  assert.equal(evaluateGameVerdict({ air: { ...air, adapterReady: false }, original, pixel }).pass, false);
  assert.equal(evaluateGameVerdict({ air: { ...air, zeroDom: { pass: false, failures: ['x'] } }, original, pixel }).pass, false);
  assert.equal(evaluateGameVerdict({ air: { ...air, nonFaviconConsoleErrorCount: 1 }, original, pixel }).pass, false);
  assert.equal(evaluateGameVerdict({ air: { ...air, pageErrors: ['e'] }, original, pixel }).pass, false);
  assert.equal(evaluateGameVerdict({ air, original: { pageErrors: ['e'] }, pixel }).pass, false);
  assert.equal(evaluateGameVerdict({ air, original, pixel, maxTol24: 0.01 }).pass, true);
  assert.equal(evaluateGameVerdict({ air, original, pixel: { tol24: 0.5, meanAbs: 1, error: null }, maxTol24: 0.01 }).pass, false);
  assert.equal(evaluateGameVerdict({ air, original, pixel: { tol24: 0, meanAbs: 20, error: null }, maxMeanAbs: 10 }).pass, false);
  assert.equal(evaluateGameVerdict({ air, original, pixel: null, maxMeanAbs: 10 }).pass, false);
});

test('renderMarkdownReport：中文摘要表包含每款游戏所有关键列', () => {
  const report = {
    pass: false,
    windowValid: false,
    perfClaim: false,
    evidenceLayers: [...EVIDENCE_LAYERS],
    viewport: { width: 1000, height: 900, dpr: 1 },
    pixelGate: { enforced: false, maxTol24: null, maxMeanAbs: null, tolerance: TOL24_THRESHOLD },
    chrome: { ok: true, source: 'option', error: null },
    browserLock: { refused: false, reason: null },
    slot: { ok: true, reason: null },
    reasons: [],
    games: [
      {
        id: 'g1',
        pass: true,
        reasons: [],
        air: {
          adapterReady: true,
          nonFaviconConsoleErrorCount: 0,
          pageErrors: [],
          diagnostics: { frameCount: 7, drawCalls: 2 },
          renderedTextTotal: 3,
          zeroDom: { pass: true },
        },
        original: { visibleElementCount: 5, pageErrors: [] },
        pixel: { tol24: 0.123456, meanAbs: 1.2345 },
      },
    ],
  };
  const md = renderMarkdownReport(report);
  assert.ok(/[一-鿿]/.test(md));
  for (const header of ['游戏', 'AIR 就绪', '帧数', 'drawCalls', '文本数', 'zeroDom', '非favicon控制台错误', 'AIR 页面错误', '原版页面错误', '原版可见元素', 'tol24', 'meanAbs', '通过', '原因']) {
    assert.ok(md.includes(header), `表头含 ${header}`);
  }
  assert.ok(md.includes('| g1 | 是 | 7 | 2 | 3 | 通过 | 0 | 0 | 0 | 5 | 0.123456 | 1.2345 | 通过 | 无 |'));
  assert.ok(md.includes('总体结论：未通过'));
});

test('stableStringify：键排序稳定、undefined/NaN 归一化、无时间戳', () => {
  const a = stableStringify({ b: 1, a: { z: 2, y: undefined }, c: NaN });
  const b = stableStringify({ a: { z: 2, y: undefined }, b: 1, c: NaN });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"y":null,"z":2},"b":1,"c":null}');
  assert.equal(stableStringify({ x: 1 }, 2), '{\n  "x": 1\n}');
});

test('DEFAULT_VIEWPORT 默认值与规格一致', () => {
  assert.deepEqual({ ...DEFAULT_VIEWPORT }, { width: 1000, height: 900, dpr: 1 });
  assert.equal(TOL24_THRESHOLD, 24);
});

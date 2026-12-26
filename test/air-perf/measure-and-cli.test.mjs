import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { measureScenario, runPageCalibrationMs } from '../../tools/air-perf/measure.mjs';
import { computeWindowSummary } from '../../tools/air-perf/harness.mjs';
import {
  parseArgs,
  main,
  isReportsPath,
  resolveReportFilePath,
  CliArgumentError,
} from '../../tools/air-perf/run-air-perf.mjs';

/**
 * Pure in-process mock page/context/browser. Never launches Chrome or touches real .team.
 * mode: 'full' simulates __audit timing/counters + probe data; 'bare' omits __audit and CDP.
 */
function makeMockEnv(mode = 'full') {
  const listeners = {};
  let usedHeap = 100_000;
  let closedPage = false;
  let closedContext = false;

  const page = {
    mouse: {
      calls: [],
      async click(x, y) { this.calls.push([x, y]); },
    },
    on(ev, cb) {
      if (!listeners[ev]) listeners[ev] = [];
      listeners[ev].push(cb);
    },
    emit(ev, payload) {
      for (const cb of listeners[ev] || []) cb(payload);
    },
    async goto(url) { this.url = url; return null; },
    async waitForFunction() { return true; },
    async waitForSelector() { return null; },
    async waitForTimeout() { return undefined; },
    async evaluate(fn, arg) {
      const name = fn && fn.name ? fn.name : '';
      if (name === 'installPerfProbeInit') return undefined;
      if (name === 'beginPerfSamplesInPage') return true;
      if (name === 'endPerfSamplesInPage') return true;
      if (name === 'readTimingMarksInPage') {
        if (mode !== 'full') {
          return {
            timing: { bootPrewarmMs: null, mountMs: null, firstFrameMs: null, mountWallMs: null },
            hasAuditTiming: false,
            auditReady: false,
          };
        }
        return {
          timing: { bootPrewarmMs: 12.5, mountMs: 8.25, firstFrameMs: 3.5, mountWallMs: 44.1 },
          hasAuditTiming: true,
          auditReady: true,
        };
      }
      if (name === 'prepareClickTargetInPage') {
        if (arg === '.missing-btn') return { found: false, selector: arg };
        return { found: true, x: 100, y: 50, prevSeq: this.mouse.calls.length, selector: arg };
      }
      if (name === 'readClickToPaintSampleInPage') {
        return { measured: true, sampleMs: 10 + (arg % 5), inputAt: 1000, paintAt: 1012 };
      }
      if (name === 'readPerfProbeSnapshotInPage') {
        if (mode !== 'full') return { frames: [], eventDurations: [], longTasks: [], observerReady: false, rafTicks: 0 };
        return {
          frames: [16.6, 16.7, 16.5, 16.8, 33.2],
          eventDurations: [20, 28, 45],
          longTasks: [],
          observerReady: true,
          rafTicks: 10,
        };
      }
      if (name === 'readIdleWindowInPage') {
        if (mode !== 'full') {
          return {
            windowMs: 10, rafCallbacksIn1s: 0, rafTicksInWindow: 0,
            layoutCountDelta: null, drawCallsDelta: null, frameCountDelta: null,
            cpuBusyMsIn2s: 0, cpuBusyBasis: 'longtask-duration-sum', missingCounters: ['window.__audit.layoutCount'],
          };
        }
        return {
          windowMs: 10, rafCallbacksIn1s: 60, rafTicksInWindow: 60,
          layoutCountDelta: 0, drawCallsDelta: 1, frameCountDelta: 2,
          cpuBusyMsIn2s: 0, cpuBusyBasis: 'longtask-duration-sum', missingCounters: [],
        };
      }
      if (name === 'readWebglRendererInPage') {
        return { renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)', vendor: 'Google Inc. (AMD)', version: 'WebGL 2.0', isHardwareGpu: true };
      }
      if (name === 'runPageCalibration') return 5.5;
      if (name === 'warmupCalibrationInPage' || fn.length === 0) return null;
      return null;
    },
    async close() { closedPage = true; },
  };

  const cdp = mode === 'full'
    ? {
      async send(method) {
        if (method === 'HeapProfiler.collectGarbage') return {};
        if (method === 'Runtime.getHeapUsage') {
          usedHeap += 5120;
          return { usedSize: usedHeap, totalSize: usedHeap * 2 };
        }
        return {};
      },
    }
    : null;

  const context = {
    async addInitScript() {},
    async newCDPSession() {
      if (!cdp) throw new Error('CDP not supported in mock');
      return cdp;
    },
    async newPage() { return page; },
    async close() { closedContext = true; },
  };

  const browser = {
    async newContext() { return context; },
  };

  return {
    browser,
    context,
    page,
    get closedPage() { return closedPage; },
    get closedContext() { return closedContext; },
  };
}

test('measureScenario full mock: timing/frame/idle/interaction/memory populated and page/context closed', async () => {
  const env = makeMockEnv('full');
  const res = await measureScenario({
    browser: env.browser,
    url: 'http://127.0.0.1:12345/',
    scenario: {
      name: 'unit-full',
      viewport: { width: 800, height: 600 },
      interactions: [{ selector: '#btn', action: 'click', rounds: 4 }],
      soakCycles: 4,
    },
    options: { interactionGapMs: 0, soakCyclePauseMs: 0 },
  });
  assert.equal(res.measurementCompleted, true);
  assert.equal(res.timing.bootPrewarmMs, 12.5);
  assert.equal(res.timing.mountMs, 8.25);
  assert.equal(res.timing.firstFrameMs, 3.5);
  assert.equal(res.frameStats.n, 5);
  assert.equal(res.frameStats.min, 16.5);
  assert.equal(res.interaction.clickToNextPaintMs.n, 4);
  assert.equal(res.idle.layoutCountDelta, 0);
  assert.equal(res.idle.drawCallsDelta, 1);
  assert.equal(res.memory.beforeHeapBytes !== null, true);
  assert.equal(res.memory.afterHeapBytes > res.memory.beforeHeapBytes, true);
  assert.equal(res.memory.slopeBasis, 'post-gc-retained-heap');
  assert.equal(env.closedPage, true);
  assert.equal(env.closedContext, true);
});

test('measureScenario bare mock: missing timing marks/counters/CDP return null and unverified reasons, never fake 0', async () => {
  const env = makeMockEnv('bare');
  const res = await measureScenario({
    browser: env.browser,
    url: 'http://127.0.0.1:12345/',
    scenario: {
      name: 'unit-bare',
      viewport: { width: 800, height: 600 },
      interactions: [{ selector: '.missing-btn', action: 'click', rounds: 2 }],
    },
    options: { interactionGapMs: 0, soakCyclePauseMs: 0 },
  });
  assert.equal(res.timing.bootPrewarmMs, null);
  assert.equal(res.timing.mountMs, null);
  assert.equal(res.timing.firstFrameMs, null);
  assert.equal(res.idle.layoutCountDelta, null);
  assert.equal(res.idle.drawCallsDelta, null);
  assert.equal(res.idle.frameCountDelta, null);
  assert.equal(res.memory.beforeHeapBytes, null);
  assert.equal(res.memory.afterHeapBytes, null);
  assert.equal(res.memory.slopeBytesPerCycle, null);
  assert.equal(res.interaction.clickToNextPaintMs.n, 0);
  assert.equal(res.interaction.clickToNextPaintMs.p50, null);
  assert.ok(res.unverified.length >= 4);
  assert.equal(env.closedContext, true);
});

test('measureScenario collects pageerror and console errors and still cleans up on thrown navigation', async () => {
  const env = makeMockEnv('full');
  env.page.goto = async () => {
    env.page.emit('pageerror', new Error('boom in page'));
    throw new Error('navigation failed');
  };
  await assert.rejects(
    measureScenario({
      browser: env.browser,
      url: 'http://127.0.0.1:12345/',
      scenario: { name: 'nav-fail', interactions: [] },
      options: { interactionGapMs: 0 },
    }),
    /navigation failed/,
  );
  assert.equal(env.closedPage, true);
  assert.equal(env.closedContext, true);
});

test('runPageCalibrationMs returns null for non-finite page evaluate result', async () => {
  const badPage = { async evaluate() { return 'not-a-number'; } };
  assert.equal(await runPageCalibrationMs(badPage, 1000), null);
  assert.equal(await runPageCalibrationMs(null, 1000), null);
});

test('computeWindowSummary: median across 5 rounds, p95 null when fewer than 5 valid rounds', () => {
  const rounds = [10, 20, 30, 40, 50].map((v, i) => ({
    timing: { bootPrewarmMs: v, mountMs: v * 2, firstFrameMs: v / 2, mountWallMs: v },
    frameStats: { p50: 16 },
    interaction: { eventCount: 2, clickToNextPaintMs: { n: 2 } },
    idle: { rafCallbacksIn1s: 60 },
    memory: { retainedSlopeBytesPerCycle: i * 100 },
    cpu: { prePageCpuMs: 5, postPageCpuMs: 5.1 },
  }));
  const summary = computeWindowSummary(rounds);
  assert.equal(summary.timing.bootPrewarmMs.p50, 30);
  assert.equal(summary.timing.bootPrewarmMs.p95 !== null, true);
  assert.equal(summary.timing.bootPrewarmMs.n, 5);

  const few = computeWindowSummary(rounds.slice(0, 3));
  assert.equal(few.timing.bootPrewarmMs.p50, 20);
  assert.equal(few.timing.bootPrewarmMs.p95, null);
  assert.ok(few.timingNotes.some((n) => n.includes('p95=null')));
});

test('isReportsPath: case-insensitive segment match across separators', () => {
  assert.equal(isReportsPath('/tmp/a/reports/x.json'), true);
  assert.equal(isReportsPath('/tmp/a/Reports/x.json'), true);
  assert.equal(isReportsPath('C:\\work\\REPORTS\\sub\\out'), true);
  assert.equal(isReportsPath('C:/work/a/Reports/b/report.json'), true);
  assert.equal(isReportsPath('/tmp/a/my-reports-dir/x.json'), false);
  assert.equal(isReportsPath('/tmp/a/report.json'), false);
  assert.equal(isReportsPath(''), false);
  assert.equal(isReportsPath(null), false);
});

test('resolveReportFilePath: rejects reports/ variants and normalizes directory vs .json input', () => {
  const tmp = os.tmpdir();
  for (const bad of ['reports', 'Reports/sub', 'a/REPORTS/b', path.join(tmp, 'Reports', 'out')]) {
    assert.throws(() => resolveReportFilePath(bad), CliArgumentError);
  }
  const p1 = resolveReportFilePath(path.join(tmp, 'air-perf-clean-dir'));
  assert.equal(p1, path.join(tmp, 'air-perf-clean-dir', 'report.json'));
  const p2 = resolveReportFilePath(path.join(tmp, 'air-perf-clean', 'custom.json'));
  assert.equal(p2, path.join(tmp, 'air-perf-clean', 'custom.json'));
  assert.ok(resolveReportFilePath(null, 1700000000000).endsWith('report.json'));
});

test('parseArgs: rejects unknown flags, missing values, bad numbers and conflicting inputs', () => {
  const badArgvs = [
    ['--unknown'],
    ['--self-test', '--out'],
    ['--self-test', '--rounds', '0'],
    ['--self-test', '--rounds', '-3'],
    ['--self-test', '--rounds', 'abc'],
    ['--self-test', '--url', 'http://x/'],
    ['--self-test', '--serve-dir', '/tmp'],
    ['--url', 'http://x/', '--serve-dir', '/tmp'],
    [],
    ['--self-test', '--out', 'C:/work/Reports/out'],
  ];
  for (const argv of badArgvs) {
    assert.throws(() => parseArgs(argv), CliArgumentError, JSON.stringify(argv));
  }
  assert.equal(parseArgs(['--self-test']).rounds, null);
  assert.equal(parseArgs(['--url', 'http://127.0.0.1:9/']).url, 'http://127.0.0.1:9/');
  assert.equal(parseArgs(['--help']).help, true);
});

test('main: returns exit 2 on invalid args / Reports variants without invoking runPerfHarness', async () => {
  let called = 0;
  const fakeRun = async () => {
    called += 1;
    return { report: { windowValid: true } };
  };
  const stderr = [];
  const cases = [
    ['--bogus'],
    ['--self-test', '--out', 'reports/foo'],
    ['--self-test', '--out', 'C:/x/Reports/out'],
    ['--self-test', '--out', 'rEpOrTs/nested/report.json'],
    ['--self-test', '--rounds', 'nope'],
    ['--url'],
  ];
  for (const argv of cases) {
    const code = await main(argv, { runPerfHarness: fakeRun, stderr: (s) => stderr.push(s), stdout: () => {} });
    assert.equal(code, 2, JSON.stringify(argv));
  }
  assert.equal(called, 0, 'runPerfHarness must never run for invalid CLI arguments');
  assert.ok(stderr.length === cases.length);
});

test('main: --self-test writes report.json via injected harness, exit 0 even when windowValid false unless --require-valid-window', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-perf-cli-test-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const fakeReport = {
    schema: 'air-perf-window/1',
    windowValid: false,
    formalGate: false,
    windowValidReasons: ['CPU calibration drift 0.3 exceeds cpuDriftTolerance 0.15'],
    gpu: { renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11)', isHardwareGpu: true },
    chrome: { usedHeadless: true },
    summary: {
      timing: { bootPrewarmMs: { p50: 10 }, mountMs: { p50: 20 }, firstFrameMs: { p50: 5 } },
      frameStats: { n: 10, p50: 16.7, p95: 17.2 },
      interaction: { clickToNextPaintMs: { p50: 12, p95: 14 } },
    },
  };

  const fakeRun = async (opts) => {
    assert.equal(opts.scenario.name, 'air-perf-self-test-webgl2');
    assert.ok(opts.serveDir && fs.existsSync(path.join(opts.serveDir, 'index.html')), 'self-test fixture HTML must exist while harness runs');
    assert.equal(opts.selector, '#change-color');
    assert.equal(opts.rounds, 3);
    return { report: fakeReport, windowValid: false };
  };

  const code1 = await main(['--self-test', '--out', outDir], { runPerfHarness: fakeRun, stdout: () => {}, stderr: () => {} });
  assert.equal(code1, 0);
  const written = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
  assert.equal(written.windowValid, false);
  assert.equal(written.gpu.isHardwareGpu, true);

  const code2 = await main(['--self-test', '--out', outDir, '--require-valid-window'], { runPerfHarness: fakeRun, stdout: () => {}, stderr: () => {} });
  assert.equal(code2, 1);

  const code3 = await main(['--self-test', '--out', path.join(outDir, 'Reports')], { runPerfHarness: fakeRun, stdout: () => {}, stderr: () => {} });
  assert.equal(code3, 2);
  assert.equal(fs.existsSync(path.join(outDir, 'Reports')), false);
});

test('main: returns exit 2 on --help only stdout and 1 when harness throws or returns no report', async () => {
  const outLines = [];
  const helpCode = await main(['--help'], { stdout: (s) => outLines.push(s), stderr: () => {} });
  assert.equal(helpCode, 0);
  assert.ok(outLines.join('\n').includes('--self-test'));

  const errLines = [];
  const failCode = await main(['--self-test', '--out', path.join(os.tmpdir(), 'air-perf-fail-' + Date.now())], {
    runPerfHarness: async () => { throw new Error('injected failure'); },
    stdout: () => {},
    stderr: (s) => errLines.push(s),
  });
  assert.equal(failCode, 1);
  assert.ok(errLines.some((l) => l.includes('injected failure')));
});

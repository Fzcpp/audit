// M997: --steps-file/--steps-json on the original Chrome capture (mock CDP,
// no real Chrome) + the --no-air original-only contract.
// Pure-Node fake-CDP tests following capture.test.mjs / fixtures.mjs patterns.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  capturePageInChrome,
  captureOriginalScreenshot,
  parseCaptureArgs,
  formatCaptureHelp,
  sanitizeOriginalSteps,
  loadOriginalStepsSource,
  originalStepScreenshotFileName,
  executeOriginalSteps,
  STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL,
  DEFAULT_STEP_SCREENSHOT_SETTLE_MS_ORIGINAL,
} from '../../tools/air-visual-diff/capture.mjs';
import {
  parseCompareArgs,
  runVisualDiffCompare,
} from '../../tools/air-visual-diff/compare.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  createFakeSlot,
  makeSpecLoadEvents,
  makeFakeCaptureResult,
  makeAirTiny,
} from './fixtures.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

function stepsCdpFactory(overrides = {}) {
  return createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    navigateEvents: makeSpecLoadEvents('frame-main', 'L1'),
    ...overrides,
  });
}

function fakeDeps(cdpFactory, overrides = {}) {
  return {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
    ...overrides,
  };
}

// ---------------------------------------------------------------- CLI parse

test('m997 capture: parseCaptureArgs covers --steps-file/--steps-json/--steps-timeout-ms/--step-screenshot-settle-ms/--out-dir', () => {
  const opts = parseCaptureArgs([
    '--steps-file', 'steps.json',
    '--steps-timeout-ms', '5000',
    '--step-screenshot-settle-ms', '25',
    '--out-dir', 'out/steps',
  ]);
  assert.equal(opts.stepsFile, 'steps.json');
  assert.equal(opts.stepsTimeoutMs, 5000);
  assert.equal(opts.stepScreenshotSettleMs, 25);
  assert.equal(opts.stepsOutDir, 'out/steps');
  assert.equal(parseCaptureArgs(['--steps-json', '[]']).stepsJson, '[]');
  assert.equal(parseCaptureArgs(['--steps-file=steps.json']).stepsFile, 'steps.json');
  assert.throws(() => parseCaptureArgs(['--steps-file']), /missing value/);
  assert.throws(() => parseCaptureArgs(['--step-screenshot-settle-ms', '201']), /step-screenshot-settle-ms/);
  assert.throws(() => parseCaptureArgs(['--steps-timeout-ms', '0']), /stepsTimeoutMs/);
  assert.throws(() => parseCaptureArgs(['--bogus-steps']), /unknown argument/);
  assert.ok(formatCaptureHelp().includes('--steps-file'));
  assert.ok(formatCaptureHelp().includes('--steps-json'));
});

test('m997 compare: parseCompareArgs covers steps flags', () => {
  const opts = parseCompareArgs([
    '--steps-file', 'steps.json',
    '--steps-timeout-ms', '7000',
    '--step-screenshot-settle-ms', '10',
  ]);
  assert.equal(opts.stepsFile, 'steps.json');
  assert.equal(opts.stepsTimeoutMs, 7000);
  assert.equal(opts.stepScreenshotSettleMs, 10);
  assert.equal(parseCompareArgs(['--steps-json', '[{"type":"wait","ms":1}]']).stepsJson, '[{"type":"wait","ms":1}]');
  assert.throws(() => parseCompareArgs(['--steps-timeout-ms', '-1']), /stepsTimeoutMs/);
});

// ------------------------------------------------------------- sanitise/load

test('m997 steps: loadOriginalStepsSource file wins, inline parses, malformed refuses', async () => {
  await withTempDir('air-visual-diff-m997-load-', async (tmpDir) => {
    const stepsPath = path.join(tmpDir, 'steps.json');
    fs.writeFileSync(stepsPath, JSON.stringify([{ type: 'wait', ms: 5 }]));
    const fromFile = loadOriginalStepsSource({ stepsFile: stepsPath, stepsJson: '[{"type":"wait","ms":9}]' });
    assert.equal(fromFile.source, 'file');
    assert.deepEqual(fromFile.steps, [{ type: 'wait', ms: 5 }]);
    const fromInline = loadOriginalStepsSource({ stepsJson: '[{"type":"eval","expr":"1+1"}]' });
    assert.equal(fromInline.source, 'inline');
    assert.equal(fromInline.steps[0].expr, '1+1');
    assert.equal(loadOriginalStepsSource({}), null);
    assert.throws(() => loadOriginalStepsSource({ stepsJson: '{bad' }), /invalid steps JSON/);
    assert.throws(() => loadOriginalStepsSource({ stepsJson: '{}' }), /must be a JSON array/);
    assert.throws(() => loadOriginalStepsSource({ stepsFile: path.join(tmpDir, 'missing.json') }), /cannot read steps file/);
  });
});

test('m997 steps: sanitizeOriginalSteps mirrors AIR vocabulary + survey aliases', () => {
  const out = sanitizeOriginalSteps([
    { type: 'sleep', ms: 12 },
    { type: 'press', key: 'Enter' },
    { type: 'eval', expression: 'document.title' },
    { type: 'click', selector: '#go' },
    { type: 'key', action: 'down', key: 'a' },
    { type: 'screenshot', name: 'menu' },
    { type: 'bogus-type' },
  ]);
  assert.equal(out[0].step.type, 'wait');
  assert.equal(out[0].step.ms, 12);
  assert.equal(out[1].step.type, 'key');
  assert.equal(out[1].step.action, 'press');
  assert.equal(out[1].step.code, 'Enter');
  assert.equal(out[2].step.type, 'eval');
  assert.equal(out[2].step.expr, 'document.title');
  assert.equal(out[3].step.type, 'click');
  assert.equal(out[4].step.type, 'key');
  assert.equal(out[4].step.action, 'down');
  assert.equal(out[4].step.code, 'KeyA');
  assert.equal(out[5].step.type, 'screenshot');
  assert.equal(out[5].step.name, 'menu');
  assert.equal(out[6].ok, false);
  assert.match(out[6].error, /unsupported type/);
});

test('m997 steps: step screenshot file names are step-NN-label.png and traversal-safe', () => {
  assert.equal(originalStepScreenshotFileName(0, 'menu', 'screenshot'), 'step-00-menu.png');
  assert.equal(originalStepScreenshotFileName(3, 'my shot!', 'screenshot'), 'step-03-my-shot.png');
  assert.equal(originalStepScreenshotFileName(12, '../evil', 'screenshot'), 'step-12-evil.png');
  assert.equal(originalStepScreenshotFileName(1, null, 'screenshot'), 'step-01-screenshot.png');
  assert.equal(STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL, 200);
  assert.equal(DEFAULT_STEP_SCREENSHOT_SETTLE_MS_ORIGINAL, 50);
});

// --------------------------------------------------------- executeOriginalSteps

test('m997 steps: click probes the real document and dispatches CDP mouse at the element centre', async () => {
  await withTempDir('air-visual-diff-m997-click-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'steps');
    const cdpFactory = stepsCdpFactory({
      evaluateResult: (expr) => {
        if (expr.includes('__origStepsSelector')) return { result: { value: JSON.stringify({ ok: true, x: 42.4, y: 17.6, width: 20, height: 10 }) } };
        return { result: { value: null } };
      },
    });
    const client = cdpFactory('ws://fake', {});
    await client.connect();
    const sanitized = sanitizeOriginalSteps([{ type: 'click', selector: '#play' }]);
    const result = await executeOriginalSteps({
      cdp: client, sessionId: 'fake-session-1', width: 800, height: 600, outDir,
    }, sanitized, Date.now());
    assert.equal(result.stepsPass, true);
    assert.equal(result.steps[0].type, 'click');
    assert.equal(result.steps[0].ok, true);
    assert.match(result.steps[0].detail, /42, 18/);
    const mouse = client.calls.filter((c) => c.method === 'Input.dispatchMouseEvent');
    assert.equal(mouse.length, 2);
    assert.deepEqual(mouse.map((c) => c.params.type), ['mousePressed', 'mouseReleased']);
    assert.equal(mouse[0].params.x, 42.4);
    assert.equal(mouse[0].params.y, 17.6);
    assert.equal(mouse[0].params.button, 'left');
  });
});

test('m997 steps: click falls back to el.click() when mouse dispatch fails', async () => {
  await withTempDir('air-visual-diff-m997-fallback-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'steps');
    let mouseAttempts = 0;
    const base = stepsCdpFactory({
      evaluateResult: (expr) => {
        if (expr.includes('__origStepsSelector') && expr.includes('getBoundingClientRect')) {
          return { result: { value: JSON.stringify({ ok: true, x: 10, y: 10 }) } };
        }
        if (expr.includes('.click()')) return { result: { value: JSON.stringify({ ok: true }) } };
        return { result: { value: null } };
      },
    });
    const cdpFactory = (wsUrl, opts) => {
      const client = base(wsUrl, opts);
      const origSend = client.send.bind(client);
      client.send = async (method, params, sessionId) => {
        if (method === 'Input.dispatchMouseEvent') {
          mouseAttempts += 1;
          client.calls.push({ method, params, sessionId });
          throw new Error('mouse dispatch boom');
        }
        return origSend(method, params, sessionId);
      };
      return client;
    };
    const client = cdpFactory('ws://fake', {});
    await client.connect();
    const result = await executeOriginalSteps({
      cdp: client, sessionId: 'fake-session-1', width: 800, height: 600, outDir,
    }, sanitizeOriginalSteps([{ type: 'click', selector: '#play' }]), Date.now());
    assert.equal(result.steps[0].ok, true);
    assert.equal(result.steps[0].via, 'el-click-fallback');
    assert.ok(mouseAttempts >= 1);
  });
});

test('m997 steps: key press dispatches keyDown+char+keyUp via Input.dispatchKeyEvent; eval errors record ok:false without aborting', async () => {
  await withTempDir('air-visual-diff-m997-keyeval-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'steps');
    const cdpFactory = stepsCdpFactory({
      evaluateResult: (expr) => {
        if (expr === 'throw new Error("eval boom")') {
          return { exceptionDetails: { text: 'Uncaught (in promise)', exception: { description: 'Error: eval boom' } } };
        }
        if (expr === '1+1') return { result: { value: 2 } };
        return { result: { value: null } };
      },
    });
    const client = cdpFactory('ws://fake', {});
    await client.connect();
    const result = await executeOriginalSteps({
      cdp: client, sessionId: 'fake-session-1', width: 800, height: 600, outDir,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    }, sanitizeOriginalSteps([
      { type: 'key', key: 'a' },
      { type: 'eval', expr: 'throw new Error("eval boom")' },
      { type: 'eval', expr: '1+1' },
      { type: 'wait', ms: 3 },
    ]), Date.now());
    assert.equal(result.steps.length, 4);
    assert.equal(result.steps[0].ok, true);
    assert.match(result.steps[0].detail, /press a \(KeyA\)/);
    const keys = client.calls.filter((c) => c.method === 'Input.dispatchKeyEvent');
    assert.deepEqual(keys.map((c) => c.params.type), ['keyDown', 'char', 'keyUp']);
    assert.equal(keys[0].params.key, 'a');
    assert.equal(keys[0].params.code, 'KeyA');
    // eval throw recorded, NOT thrown, and the following steps still ran.
    assert.equal(result.steps[1].ok, false);
    assert.match(result.steps[1].error, /eval boom/);
    assert.equal(result.steps[2].ok, true);
    assert.equal(result.steps[2].result, '2');
    assert.equal(result.steps[3].ok, true);
    assert.equal(result.stepsPass, false);
  });
});

test('m997 steps: screenshot step writes step-00-label.png with fast bounded settle (no rAF streak)', async () => {
  await withTempDir('air-visual-diff-m997-shot-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'steps');
    const slept = [];
    const cdpFactory = stepsCdpFactory();
    const client = cdpFactory('ws://fake', {});
    await client.connect();
    const result = await executeOriginalSteps({
      cdp: client, sessionId: 'fake-session-1', width: 800, height: 600, outDir,
      sleep: (ms) => { slept.push(ms); return Promise.resolve(); },
    }, sanitizeOriginalSteps([{ type: 'screenshot', name: 'menu' }]), Date.now());
    assert.equal(result.steps[0].ok, true);
    assert.equal(result.steps[0].stepSettleMs, 50);
    assert.deepEqual(slept, [50]);
    const target = path.join(outDir, 'step-00-menu.png');
    assert.equal(fs.existsSync(target), true);
    assert.ok(fs.readFileSync(target).byteLength > 0);
    assert.equal(result.stepScreenshots.length, 1);
    assert.equal(result.stepScreenshots[0].fileName, 'step-00-menu.png');
    // No streak-poll expression was sent for the step screenshot.
    const evalExprs = client.calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params.expression || ''));
    assert.ok(!evalExprs.some((e) => e.includes('stableReads') || e.includes('polls')));
  });
});

test('m997 steps: screenshot step without outDir records ok:false instead of fabricating a path', async () => {
  await withTempDir('air-visual-diff-m997-noout-', async (tmpDir) => {
    const cdpFactory = stepsCdpFactory();
    const client = cdpFactory('ws://fake', {});
    await client.connect();
    const result = await executeOriginalSteps({
      cdp: client, sessionId: 'fake-session-1', width: 800, height: 600, outDir: null,
    }, sanitizeOriginalSteps([{ type: 'screenshot', name: 'menu' }]), Date.now());
    assert.equal(result.steps[0].ok, false);
    assert.match(result.steps[0].error, /requires an out dir/);
  });
});

// ------------------------------------------------------- capturePageInChrome e2e (fake CDP)

test('m997 capture: capturePageInChrome runs steps after load and returns stepsPass/stepsResults + step screenshots', async () => {
  await withTempDir('air-visual-diff-m997-e2e-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'capture');
    const cdpFactory = stepsCdpFactory({
      evaluateResult: (expr) => {
        if (expr === 'window.__m997 = 40 + 2') return { result: { value: 42 } };
        return { result: { value: null } };
      },
    });
    const result = await capturePageInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/',
      timeoutMs: 5000,
      settleMs: 0,
      width: 800,
      height: 600,
      dpr: 1,
      stepsJson: JSON.stringify([
        { type: 'eval', expr: 'window.__m997 = 40 + 2' },
        { type: 'screenshot', name: 'after-eval' },
      ]),
      stepsOutDir: outDir,
    }, fakeDeps(cdpFactory));
    assert.equal(result.ok, true);
    assert.equal(result.stepsPass, true);
    assert.equal(result.stepsResults.length, 2);
    assert.equal(result.stepsResults[1].type, 'screenshot');
    assert.equal(fs.existsSync(path.join(outDir, 'step-01-after-eval.png')), true);
    assert.equal(result.stepScreenshots.length, 1);
  });
});

test('m997 capture: malformed --steps-json refuses before launching Chrome (usage class)', async () => {
  await assert.rejects(
    () => capturePageInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/',
      timeoutMs: 5000,
      settleMs: 0,
      stepsJson: '{not json',
    }, fakeDeps(stepsCdpFactory())),
    /invalid steps JSON/,
  );
});

test('m997 capture: captureOriginalScreenshot threads steps evidence through injected captureFn', async () => {
  await withTempDir('air-visual-diff-m997-thread-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'steps');
    const gameDir = path.join(tmpDir, 'out', 'site');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'index.html'), '<!doctype html><title>x</title>');
    let seenStepsOutDir = null;
    const result = await captureOriginalScreenshot({
      gameId: 'brick-breaker',
      gameDir,
      stepsJson: '[{"type":"wait","ms":1}]',
      stepsOutDir: outDir,
      ignoreBrowserLocks: true,
    }, {
      acquireBrowserSlot: async () => createFakeSlot(),
      startOriginalSiteServer: async () => ({
        url: 'http://127.0.0.1:0',
        close: async () => {},
      }),
      captureFn: async (opts) => {
        seenStepsOutDir = opts.stepsOutDir;
        return {
          ...makeFakeCaptureResult(),
          steps: [{ index: 0, type: 'wait', ok: true, detail: 'waited 1ms', error: null, elapsedMs: 1 }],
          stepsResults: [{ index: 0, type: 'wait', ok: true, detail: 'waited 1ms', error: null, elapsedMs: 1 }],
          stepsPass: true,
          stepsTimedOut: false,
          stepScreenshots: [],
          stepsSource: { source: 'inline', path: null },
        };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(seenStepsOutDir, outDir);
    assert.equal(result.stepsPass, true);
    assert.equal(result.stepsResults[0].detail, 'waited 1ms');
  });
});

// ------------------------------------------------------------- compare --no-air

test('m997 compare: --no-air never writes air.png/diff.png/triptych.png copy of the original', async () => {
  await withTempDir('air-visual-diff-m997-noair-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    // Pre-seed fake artifacts from a hypothetical earlier buggy run.
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'air.png'), encodePng(makeAirTiny()));
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      noAir: true,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.mode, 'original-only');
    assert.equal(result.report.summary, null);
    assert.equal(result.report.identical, null);
    assert.equal(result.report.diffPixels, null);
    assert.equal(result.report.diffRatio, null);
    assert.equal(result.report.airParity, null);
    assert.equal(result.report.pass, true);
    assert.equal(result.report.capture.original.ok, true);
    assert.equal(fs.existsSync(result.outPaths.originalOutPath), true);
    assert.equal(fs.existsSync(result.outPaths.airOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.diffOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.triptychOutPath), false);
    assert.equal(fs.existsSync(path.join(outDir, 'original-only.png')), false);
  });
});

test('m997 compare: --no-air capture failure still fails closed with original-only report', async () => {
  await withTempDir('air-visual-diff-m997-noair-fail-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      noAir: true,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => ({ ...makeFakeCaptureResult(), ok: false, screenshotBytes: null, error: 'CDP crashed' }),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.equal(result.report.mode, 'original-only');
    assert.equal(result.report.summary, null);
    assert.equal(result.report.identical, null);
    assert.ok(result.report.reasons.some((r) => r.includes('original capture failed')));
    assert.equal(fs.existsSync(result.outPaths.originalOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.airOutPath), false);
  });
});

test('m997 compare: --no-air + steps forwards steps to the original capture and records stepsPass in report.capture.original', async () => {
  await withTempDir('air-visual-diff-m997-noair-steps-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    let seenOpts = null;
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      noAir: true,
      stepsJson: '[{"type":"wait","ms":1}]',
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async (opts) => {
        seenOpts = opts;
        return {
          ...makeFakeCaptureResult(),
          steps: [{ index: 0, type: 'wait', ok: true, detail: 'waited 1ms', error: null, elapsedMs: 1 }],
          stepsResults: [{ index: 0, type: 'wait', ok: true, detail: 'waited 1ms', error: null, elapsedMs: 1 }],
          stepsPass: true,
          stepsTimedOut: false,
          stepScreenshots: [],
          stepsSource: { source: 'inline', path: null },
        };
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(seenOpts.stepsJson, '[{"type":"wait","ms":1}]');
    assert.equal(seenOpts.stepsOutDir, outDir);
    assert.equal(result.report.capture.original.stepsPass, true);
    assert.equal(result.report.capture.original.stepsResults[0].detail, 'waited 1ms');
    assert.equal(result.stepsPass, true);
    assert.equal(result.report.mode, 'original-only');
  });
});

test('m997 compare: malformed steps JSON is a usage refusal before any capture', async () => {
  await withTempDir('air-visual-diff-m997-badsteps-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    let captureCalled = false;
    await assert.rejects(
      () => runVisualDiffCompare({
        gameId: 'brick-breaker',
        outDir,
        noAir: true,
        stepsJson: '{bad',
        ignoreBrowserLocks: true,
      }, {
        captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
      }),
      /invalid steps JSON/,
    );
    assert.equal(captureCalled, false);
  });
});

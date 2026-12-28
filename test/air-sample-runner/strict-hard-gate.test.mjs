// M1412 strict hard-gate tests: run-sample report pass semantics (unified
// everywhere: buildSampleReport / runSample / executeRunnerSteps) and
// sample-gate verdict enforcement (stepsPass, screenshot.errors,
// settleStable, pixel gate, golden path options).
//
// Pure Node only — no Chrome, no puppeteer/playwright, no network. PNG
// fixtures are generated in memory with the audit png-diff encoder and
// written only under OS temp directories (cleaned up after each test).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_PIXEL_TOLERANCE,
  STEP_EVAL_WRAPPER_EXPRESSION,
  STEP_METRICS_EXPRESSION,
  buildSampleReport,
  evaluateSamplePixelGate,
  executeRunnerSteps,
  formatSampleHelp,
  parseSampleArgs,
  runSample,
  sanitizeSteps,
  shapeCheckpoint,
  shapeStepResult,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  evaluateSampleGate,
  exitCodeForSampleGateReport,
  parseSampleGateArgs,
  runSampleGate,
} from '../../tools/air-gate/sample-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { shapeZeroDomEvidence } from '../../tools/air-sample-runner/run-sample.mjs';
import {
  createFakeSampleServer,
  createFakeSlot,
  makePassingProbe,
  makePassingSample,
} from './fixtures.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

// ---- PNG helpers (all fixtures live in os.tmpdir, never in the repo) ----

function makeImage(width, height, pixelAt) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelAt(x, y);
      const at = (y * width + x) * 4;
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = a === undefined ? 255 : a;
    }
  }
  return { width, height, data };
}

function pngSolid(level = 0) {
  return encodePng(makeImage(8, 8, () => [level, level, level, 255]));
}

// 32 of 64 pixels white (diffRatio 0.5 at tolerance 0).
function pngHalfDiff() {
  return encodePng(makeImage(8, 8, (x) => (x < 4 ? [255, 255, 255, 255] : [0, 0, 0, 255])));
}

// 4 of 64 pixels white (diffRatio 0.0625 at tolerance 0).
function pngSmallDiff() {
  return encodePng(makeImage(8, 8, (x, y) => (y === 0 && x < 4 ? [255, 255, 255, 255] : [0, 0, 0, 255])));
}

// One pixel with delta 10 (within tolerance 24) + one pixel with delta 100
// (above tolerance 24): diffRatio 2/64, tol24Ratio 1/64.
function pngMixedDelta() {
  return encodePng(makeImage(8, 8, (x, y) => {
    if (x === 0 && y === 0) return [10, 10, 10, 255];
    if (x === 1 && y === 0) return [100, 100, 100, 255];
    return [0, 0, 0, 255];
  }));
}

function writeTempFile(dir, relPath, bytes) {
  const target = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
}

function baseCaptured(overrides = {}) {
  return {
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample: makePassingSample(),
    probe: makePassingProbe(),
    screenshotBytes: pngSolid(0),
    consoleMessages: [],
    pageErrors: [],
    ...overrides,
  };
}

// ---- run-sample strict hard gate ----

test('m1412 run-sample: settle CDP timeout in screenshot.errors fails the report with explicit reason codes', () => {
  const report = buildSampleReport(baseCaptured({
    screenshot: {
      via: 'cdp',
      attempts: 1,
      errors: ['stage settle failed: CDP Runtime.evaluate timed out after 40000ms'],
      stageBacking: { width: 800, height: 600, canvasId: 'stage' },
      settle: { stable: null, polls: null },
    },
  }));
  assert.equal(report.pass, false);
  assert.equal(report.ok, false);
  assert.equal(report.screenshot.present, true);
  assert.ok(report.failedChecks.includes('screenshot-errors'));
  assert.ok(report.reasons.some((r) => /screenshot capture recorded errors: 1/.test(r)));
  assert.ok(report.reasons.some((r) => /CDP Runtime\.evaluate timed out/.test(r)));
});

test('m1412 run-sample: canvas fallback rescue with recorded errors never rescues pass to true', () => {
  const report = buildSampleReport(baseCaptured({
    screenshot: {
      via: 'canvas-toDataURL',
      attempts: 2,
      errors: ['cdp capture returned no data', 'cdp capture returned no data'],
      stageBacking: { width: 800, height: 600, canvasId: 'air-canvas' },
      settle: { stable: true, polls: 5 },
    },
  }));
  assert.equal(report.screenshot.present, true);
  assert.equal(report.screenshot.via, 'canvas-toDataURL');
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('screenshot-errors'));
});

test('m1412 run-sample: settleStable===false fails even without an errors entry; settleStable===null without errors passes (non-stage canvas page)', () => {
  const unstable = buildSampleReport(baseCaptured({
    screenshot: {
      via: 'cdp',
      attempts: 1,
      errors: [],
      stageBacking: { width: 800, height: 600, canvasId: 'stage' },
      settle: { stable: false, polls: 60 },
    },
  }));
  assert.equal(unstable.pass, false);
  assert.equal(unstable.screenshot.settleStable, false);
  assert.ok(unstable.failedChecks.includes('screenshot-settle'));
  assert.ok(unstable.reasons.some((r) => /settleStable=false/.test(r)));

  // Legitimate non-stage canvas page: settle never ran / not applicable
  // (settleStable null) and no capture error was recorded -> still passing.
  const noStage = buildSampleReport(baseCaptured({
    screenshot: {
      via: 'cdp',
      attempts: 1,
      errors: [],
      stageBacking: { width: 800, height: 600, canvasId: 'air-canvas' },
      settle: { stable: null, polls: null },
    },
  }));
  assert.equal(noStage.screenshot.settleStable, null);
  assert.equal(noStage.pass, true, noStage.reasons.join('; '));
  assert.equal(noStage.failedChecks.length, 0);

  // Also green when screenshot provenance is entirely absent (bytes only):
  // settleStable defaults to null and no errors exist.
  const bare = buildSampleReport(baseCaptured());
  assert.equal(bare.screenshot.settleStable, null);
  assert.deepEqual(bare.screenshot.errors, []);
  assert.equal(bare.pass, true, bare.reasons.join('; '));
});

test('m1412 run-sample: stepsPass=false with all runtime checks green makes report.pass=false', () => {
  const report = buildSampleReport(baseCaptured({
    steps: [
      shapeStepResult({ index: 0, type: 'wait', ok: true, detail: 'waited 5ms', elapsedMs: 5 }),
      shapeStepResult({ index: 1, type: 'click', ok: false, error: 'element not found for selector #play', elapsedMs: 3 }),
    ],
    checkpoints: [],
    stepsTimedOut: false,
  }), { stepsCount: 2 });
  // All pre-existing capture-health checks stay green.
  assert.equal(report.diagnostics.present, true);
  assert.equal(report.zeroDom.pass, true);
  assert.equal(report.screenshot.present, true);
  assert.equal(report.stepsPass, false);
  assert.equal(report.steps.pass, false);
  assert.equal(report.pass, false);
  assert.equal(report.ok, false);
  assert.ok(report.failedChecks.includes('steps-failed'));
  assert.ok(report.reasons.some((r) => /scripted steps failed/.test(r)));
  assert.ok(report.reasons.some((r) => /element not found/.test(r)));
});

test('m1412 run-sample: steps.timedOut=true makes report.pass=false with steps-timeout reason', () => {
  const report = buildSampleReport(baseCaptured({
    steps: [
      shapeStepResult({ index: 0, type: 'wait', ok: true, elapsedMs: 10 }),
      shapeStepResult({ index: 1, type: 'wait', ok: false, error: 'steps budget exhausted', elapsedMs: 10 }),
    ],
    checkpoints: [],
    stepsTimedOut: true,
  }), { stepsCount: 2 });
  assert.equal(report.steps.pass, false);
  assert.equal(report.steps.timedOut, true);
  assert.equal(report.stepsPass, false);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('steps-timeout'));
  assert.ok(report.failedChecks.includes('steps-failed'));
  assert.ok(report.reasons.some((r) => /scripted steps timed out/.test(r)));
});

test('m1412 run-sample: steps.pass false even when every step is ok:true but timedOut is set', () => {
  const report = buildSampleReport(baseCaptured({
    steps: [shapeStepResult({ index: 0, type: 'wait', ok: true, elapsedMs: 1 })],
    stepsTimedOut: true,
  }), { stepsCount: 1 });
  assert.equal(report.steps.pass, false);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('steps-timeout'));
});

test('m1412 run-sample: no steps requested -> stepsPass null and pass stays green', () => {
  const report = buildSampleReport(baseCaptured(), { minFrames: 3 });
  assert.equal(report.steps, null);
  assert.equal(report.stepsPass, null);
  assert.equal(report.pass, true, report.reasons.join('; '));
});

// ---- checkpoint / eval step strictness ----

function createStepCdp(options = {}) {
  const calls = [];
  const screenshotBytes = options.screenshotBytes || pngSolid(0);
  const client = {
    calls,
    async send(method, params = {}) {
      calls.push({ method, params });
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate') {
        if (expr.includes('stageBacking')) {
          return {
            result: {
              value: JSON.stringify({
                ok: true, stable: true, polls: 1,
                stageBacking: { width: 800, height: 600, canvasId: 'stage' },
              }),
            },
          };
        }
        if (expr === STEP_METRICS_EXPRESSION) {
          if (options.metricsThrow) throw new Error('metrics probe failed');
          const metrics = options.metrics !== undefined ? options.metrics : { present: true, frameCount: 9 };
          return { result: { value: metrics === null ? null : JSON.stringify(metrics) } };
        }
        if (expr === STEP_EVAL_WRAPPER_EXPRESSION) {
          if (options.evalThrow) return { result: { description: 'Error: BOOM' }, exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: BOOM' } } };
          return { result: { value: options.evalValue === undefined ? null : options.evalValue } };
        }
        return { result: { value: options.evaluateValue === undefined ? true : options.evaluateValue } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from(screenshotBytes).toString('base64') };
      }
      return {};
    },
  };
  return client;
}

test('m1412 steps: screenshot checkpoint with metrics.present=false is a failed step and fabricates no checkpoint', async () => {
  await withTempDir('air-m1412-metrics-', async (tmpDir) => {
    const cdp = createStepCdp({ metrics: { present: false } });
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([
      { type: 'screenshot', name: 'hud' },
      { type: 'wait', ms: 1 },
    ]));
    assert.equal(out.steps[0].ok, false, JSON.stringify(out.steps[0]));
    assert.match(out.steps[0].error, /metrics\.present !== true/);
    assert.equal(out.stepsPass, false);
    assert.deepEqual(out.checkpoints, []);
    assert.equal(fs.existsSync(path.join(tmpDir, 'checkpoints', 'hud.png')), false);
    assert.equal(out.steps[1].ok, true);
  });
});

test('m1412 steps: screenshot checkpoint with unparseable/absent metrics probe is a failed step', async () => {
  await withTempDir('air-m1412-metrics-', async (tmpDir) => {
    for (const cdpOptions of [{ metrics: null }, { metricsThrow: true }]) {
      const cdp = createStepCdp(cdpOptions);
      const out = await executeRunnerSteps({
        cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
        sleep: () => Promise.resolve(),
      }, sanitizeSteps([{ type: 'screenshot', name: 'hud' }]));
      assert.equal(out.steps[0].ok, false, JSON.stringify(out.steps[0]));
      assert.match(out.steps[0].error, /metrics\.present !== true|metrics/);
      assert.equal(out.stepsPass, false);
      assert.deepEqual(out.checkpoints, []);
    }
  });
});

test('m1412 steps: screenshot checkpoint whose capture recorded errors fails the step even with bytes', async () => {
  await withTempDir('air-m1412-settlectx-', async (tmpDir) => {
    const cdp = createStepCdp({ metrics: { present: true, frameCount: 4 } });
    const baseSend = cdp.send.bind(cdp);
    cdp.send = async (method, params = {}) => {
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('stageBacking')) {
        // Stage settle timed out: best-effort capture still returns bytes, but
        // the recorded error fails the step under strict hard-gate semantics.
        return { result: { value: JSON.stringify({ ok: true, stable: false, polls: 2, stageBacking: { width: 800, height: 600, canvasId: 'stage' } }) } };
      }
      return baseSend(method, params);
    };
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([{ type: 'screenshot', name: 'hud' }]));
    assert.equal(out.steps[0].ok, false, JSON.stringify(out.steps[0]));
    assert.match(out.steps[0].error, /checkpoint capture recorded errors/);
    assert.equal(out.stepsPass, false);
    assert.deepEqual(out.checkpoints, []);
    assert.equal(fs.existsSync(path.join(tmpDir, 'checkpoints', 'hud.png')), false);
  });
});

test('m1412 steps: eval step returning {ok:false} assertion object records ok:false (never ok:true)', async () => {
  await withTempDir('air-m1412-eval-', async (tmpDir) => {
    const cdp = createStepCdp({ evalValue: { ok: false, width: 0, height: 0, error: 'button zero-size' } });
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([
      { type: 'eval', expr: '({ ok: false, width: 0, height: 0 })' },
      { type: 'wait', ms: 1 },
    ]));
    assert.equal(out.steps[0].ok, false, JSON.stringify(out.steps[0]));
    assert.match(out.steps[0].error, /eval assertion failed/);
    assert.match(out.steps[0].error, /button zero-size/);
    assert.equal(out.stepsPass, false);
    assert.equal(out.steps[1].ok, true);

    const okCdp = createStepCdp({ evalValue: { ok: true, width: 120, height: 40 } });
    const okOut = await executeRunnerSteps({
      cdp: okCdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([{ type: 'eval', expr: '({ ok: true })' }]));
    assert.equal(okOut.steps[0].ok, true);
    assert.equal(okOut.stepsPass, true);
  });
});

test('m1412 report gate: forged ok:true eval result with ok:false assertion / checkpoint metrics.present=false still fail pass', () => {
  const evalForged = buildSampleReport(baseCaptured({
    steps: [
      shapeStepResult({ index: 0, type: 'eval', ok: true, result: '{"ok":false,"width":0,"height":0}' }),
    ],
  }), { stepsCount: 1 });
  assert.equal(evalForged.pass, false);
  assert.equal(evalForged.stepsPass, false);
  assert.equal(evalForged.steps.pass, false);
  assert.ok(evalForged.failedChecks.includes('steps-failed'));
  assert.ok(evalForged.reasons.some((r) => /eval assertion failed/.test(r)));

  const assertionForged = buildSampleReport(baseCaptured({
    steps: [
      shapeStepResult({ index: 0, type: 'eval', ok: true, result: '{"ok":true}', assertFailed: true }),
    ],
  }), { stepsCount: 1 });
  assert.equal(assertionForged.pass, false);
  assert.ok(assertionForged.reasons.some((r) => /assertion failed/.test(r)));

  const badMetrics = buildSampleReport(baseCaptured({
    checkpoints: [shapeCheckpoint({
      name: 'hud',
      path: '/tmp/out/checkpoints/hud.png',
      byteLength: 10,
      via: 'cdp',
      metrics: { present: false },
    })],
  }));
  assert.equal(badMetrics.pass, false);
  assert.ok(badMetrics.failedChecks.includes('checkpoint-metrics'));
  assert.ok(badMetrics.reasons.some((r) => /checkpoint metrics missing/.test(r)));
});

// ---- golden pixel gate: CLI parsing + pure evaluation ----

test('m1412 pixel: parseSampleArgs supports repeatable --checkpoint-golden, --golden and --pixel-tol', () => {
  const opts = parseSampleArgs([
    '--game', 'brick-breaker',
    '--checkpoint-golden', 'hud=/abs/out/hud.png',
    '--checkpoint-golden', 'menu=rel/menu.png',
    '--golden', 'rel/final.png',
    '--pixel-tol', '5.5',
  ]);
  assert.deepEqual(opts.checkpointGoldens, [
    { name: 'hud', golden: '/abs/out/hud.png' },
    { name: 'menu', golden: 'rel/menu.png' },
  ]);
  assert.equal(opts.goldenPath, 'rel/final.png');
  assert.equal(opts.pixelTol, 5.5);
  assert.equal(parseSampleArgs(['--game', 'brick-breaker']).checkpointGoldens, undefined);
  assert.equal(parseSampleArgs(['--game', 'brick-breaker']).pixelTol, undefined);
  assert.equal(DEFAULT_PIXEL_TOLERANCE, 24);

  assert.throws(() => parseSampleArgs(['--checkpoint-golden']), /missing value/);
  assert.throws(() => parseSampleArgs(['--checkpoint-golden', 'hud']), /<checkpointName>=<pngPath>/);
  assert.throws(() => parseSampleArgs(['--checkpoint-golden', '../evil=/x.png']), /checkpoint name/);
  assert.throws(() => parseSampleArgs(['--checkpoint-golden', 'hud=']), /golden PNG path missing/);
  assert.throws(() => parseSampleArgs(['--checkpoint-golden', 'hud=/a.png', '--checkpoint-golden', 'hud=/b.png']), /duplicate/);
  assert.throws(() => parseSampleArgs(['--pixel-tol', '-1']), /--pixel-tol/);
  assert.throws(() => parseSampleArgs(['--pixel-tol', 'abc']), /--pixel-tol/);
  assert.throws(() => parseSampleArgs(['--golden', '   ']), /--golden/);
  const help = formatSampleHelp();
  assert.ok(help.includes('--checkpoint-golden'));
  assert.ok(help.includes('--golden'));
  assert.ok(help.includes('--pixel-tol'));
});

test('m1412 pixel: matching checkpoint golden passes and populates report.pixel with diffRatio/tol24Ratio/meanAbsDiff', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const goldenPath = writeTempFile(tmpDir, 'golden/hud.png', pngSolid(0));
    const checkpointPath = writeTempFile(tmpDir, 'out/run/checkpoints/hud.png', pngSolid(0));
    const report = buildSampleReport(baseCaptured({
      checkpoints: [{
        name: 'hud',
        path: checkpointPath,
        byteLength: pngSolid(0).byteLength,
        via: 'cdp',
        metrics: { present: true, frameCount: 5 },
      }],
    }), {
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      outDir: path.join(tmpDir, 'out', 'run'),
    });
    assert.equal(report.pass, true, report.reasons.join('; '));
    assert.equal(report.ok, true);
    assert.ok(report.pixel);
    assert.equal(report.pixel.tolerance, 24);
    assert.equal(report.pixel.pass, true);
    assert.equal(report.pixel.checkpoints.length, 1);
    const cp = report.pixel.checkpoints[0];
    assert.equal(cp.name, 'hud');
    assert.equal(cp.path, checkpointPath);
    assert.equal(cp.golden, path.resolve(goldenPath));
    assert.equal(cp.diffRatio, 0);
    assert.equal(cp.tol24Ratio, 0);
    assert.equal(cp.diffRatioPct, 0);
    assert.equal(cp.meanAbsDiff, 0);
    assert.equal(cp.pass, true);
    assert.equal(cp.missing, undefined);
  });
});

test('m1412 pixel: no golden args omits report.pixel and never blocks a non-golden diagnostic run', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const checkpointPath = writeTempFile(tmpDir, 'out/run/checkpoints/hud.png', pngSolid(0));
    const report = buildSampleReport(baseCaptured({
      checkpoints: [{ name: 'hud', path: checkpointPath, byteLength: 10, via: 'cdp', metrics: { present: true } }],
    }), { outDir: path.join(tmpDir, 'out', 'run') });
    assert.equal(report.pass, true, report.reasons.join('; '));
    assert.equal(Object.prototype.hasOwnProperty.call(report, 'pixel'), false);
    assert.equal(report.pixel, undefined);
  });
});

test('m1412 pixel: mismatch above tolerance fails report.pass with report.pixel diffRatio populated', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const goldenPath = writeTempFile(tmpDir, 'golden/hud.png', pngSolid(0));
    const checkpointPath = writeTempFile(tmpDir, 'out/run/checkpoints/hud.png', pngHalfDiff());
    const report = buildSampleReport(baseCaptured({
      checkpoints: [{ name: 'hud', path: checkpointPath, byteLength: pngHalfDiff().byteLength, via: 'cdp', metrics: { present: true } }],
    }), {
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      outDir: path.join(tmpDir, 'out', 'run'),
    });
    assert.equal(report.pixel.pass, false);
    assert.equal(report.pixel.checkpoints[0].diffRatio, 0.5);
    assert.equal(report.pixel.checkpoints[0].diffRatioPct, 50);
    assert.equal(report.pixel.checkpoints[0].pass, false);
    assert.ok(report.pixel.checkpoints[0].meanAbsDiff > 0);
    assert.equal(report.pass, false);
    assert.ok(report.failedChecks.includes('pixel'));
    assert.ok(report.reasons.some((r) => /pixel gate failed/.test(r)));
  });
});

test('m1412 pixel: --pixel-tol custom threshold is honored (6.25% diff passes at 24/6.25, fails at 5)', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const goldenPath = writeTempFile(tmpDir, 'golden/hud.png', pngSolid(0));
    const checkpointPath = writeTempFile(tmpDir, 'out/run/checkpoints/hud.png', pngSmallDiff());
    const base = {
      checkpoints: [{ name: 'hud', path: checkpointPath, byteLength: pngSmallDiff().byteLength, via: 'cdp', metrics: { present: true } }],
    };

    const defaultTol = buildSampleReport(baseCaptured(base), {
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
    });
    assert.equal(defaultTol.pixel.tolerance, 24);
    assert.equal(defaultTol.pixel.checkpoints[0].diffRatio, 0.0625);
    assert.equal(defaultTol.pixel.checkpoints[0].diffRatioPct, 6.25);
    assert.equal(defaultTol.pixel.pass, true);
    assert.equal(defaultTol.pass, true, defaultTol.reasons.join('; '));

    const strictTol = buildSampleReport(baseCaptured(base), {
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      pixelTol: 5,
    });
    assert.equal(strictTol.pixel.tolerance, 5);
    assert.equal(strictTol.pixel.pass, false);
    assert.equal(strictTol.pixel.checkpoints[0].pass, false);
    assert.equal(strictTol.pass, false);
    assert.ok(strictTol.failedChecks.includes('pixel'));

    const boundaryTol = buildSampleReport(baseCaptured(base), {
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      pixelTol: 6.25,
    });
    assert.equal(boundaryTol.pixel.pass, true);
    assert.equal(boundaryTol.pass, true, boundaryTol.reasons.join('; '));
  });
});

test('m1412 pixel: tol24Ratio is computed at fixed tolerance 24 and meanAbsDiff is bounded', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const goldenPath = writeTempFile(tmpDir, 'golden/hud.png', pngSolid(0));
    const checkpointPath = writeTempFile(tmpDir, 'out/run/checkpoints/hud.png', pngMixedDelta());
    const report = buildSampleReport(baseCaptured({
      checkpoints: [{ name: 'hud', path: checkpointPath, byteLength: pngMixedDelta().byteLength, via: 'cdp', metrics: { present: true } }],
    }), {
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
    });
    const cp = report.pixel.checkpoints[0];
    assert.equal(cp.diffRatio, 2 / 64);
    assert.equal(cp.tol24Ratio, 1 / 64);
    assert.ok(Math.abs(cp.meanAbsDiff - 330 / 256) < 1e-9);
    assert.equal(cp.diffRatioPct, 3.13);
    assert.equal(cp.pass, true);
  });
});

test('m1412 pixel: requested checkpoint missing from run results sets missing:true, pixel.pass=false, pass=false', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const goldenPath = writeTempFile(tmpDir, 'golden/ghost.png', pngSolid(0));
    // checkpoints list contains a different name; ghost.png must not be silently picked up.
    writeTempFile(tmpDir, 'out/run/checkpoints/ghost.png', pngSolid(0));
    const report = buildSampleReport(baseCaptured({
      checkpoints: [{ name: 'hud', path: path.join(tmpDir, 'out', 'run', 'checkpoints', 'hud.png'), byteLength: 10, via: 'cdp', metrics: { present: true } }],
    }), {
      checkpointGoldens: [{ name: 'ghost', golden: goldenPath }],
      outDir: path.join(tmpDir, 'out', 'run'),
    });
    assert.equal(report.pixel.pass, false);
    const ghost = report.pixel.checkpoints.find((c) => c.name === 'ghost');
    assert.ok(ghost);
    assert.equal(ghost.missing, true);
    assert.equal(ghost.pass, false);
    assert.equal(ghost.diffRatio, null);
    assert.equal(report.pass, false);
    assert.ok(report.failedChecks.includes('pixel'));
    assert.ok(report.reasons.some((r) => /ghost: missing/.test(r)));
  });
});

test('m1412 pixel: checkpoint recorded but PNG file absent sets missing:true; unreadable golden sets goldenMissing:true', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const goldenPath = writeTempFile(tmpDir, 'golden/hud.png', pngSolid(0));
    const missingFile = buildSampleReport(baseCaptured({
      checkpoints: [{ name: 'hud', path: path.join(tmpDir, 'never-written.png'), byteLength: 10, via: 'cdp', metrics: { present: true } }],
    }), { checkpointGoldens: [{ name: 'hud', golden: goldenPath }] });
    assert.equal(missingFile.pixel.checkpoints[0].missing, true);
    assert.equal(missingFile.pixel.pass, false);
    assert.equal(missingFile.pass, false);

    const checkpointPath = writeTempFile(tmpDir, 'out/checkpoints/hud.png', pngSolid(0));
    const missingGolden = buildSampleReport(baseCaptured({
      checkpoints: [{ name: 'hud', path: checkpointPath, byteLength: 10, via: 'cdp', metrics: { present: true } }],
    }), {
      checkpointGoldens: [{ name: 'hud', golden: path.join(tmpDir, 'golden', 'nope.png') }],
      outDir: path.join(tmpDir, 'out'),
    });
    assert.equal(missingGolden.pixel.checkpoints[0].goldenMissing, true);
    assert.equal(missingGolden.pixel.checkpoints[0].pass, false);
    assert.equal(missingGolden.pixel.pass, false);
    assert.equal(missingGolden.pass, false);
    assert.ok(missingGolden.reasons.some((r) => /golden PNG missing or unreadable/.test(r)));
  });
});

test('m1412 pixel: checkpoint fallback path <outDir>/checkpoints/<name>.png resolves when entry.path is null', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'run');
    const goldenPath = writeTempFile(tmpDir, 'golden/hud.png', pngSolid(0));
    writeTempFile(outDir, 'checkpoints/hud.png', pngSolid(0));
    const report = buildSampleReport(baseCaptured({
      checkpoints: [{ name: 'hud', path: null, byteLength: 10, via: 'cdp', metrics: { present: true } }],
    }), {
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      outDir,
    });
    assert.equal(report.pixel.checkpoints[0].path, path.resolve(outDir, 'checkpoints', 'hud.png'));
    assert.equal(report.pixel.pass, true);
    assert.equal(report.pass, true, report.reasons.join('; '));
  });
});

test('m1412 pixel: optional --golden compares the final screenshot via report.pixel.final', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const goldenPath = writeTempFile(tmpDir, 'golden/final.png', pngSolid(0));
    const match = buildSampleReport(baseCaptured({ screenshotBytes: pngSolid(0) }), {
      goldenPath,
      screenshotPath: path.join(tmpDir, 'out', 'screenshot.png'),
    });
    assert.equal(match.pixel.pass, true);
    assert.equal(match.pixel.final.name, 'final');
    assert.equal(match.pixel.final.golden, path.resolve(goldenPath));
    assert.equal(match.pixel.final.diffRatio, 0);
    assert.equal(match.pixel.final.pass, true);
    assert.equal(match.pixel.checkpoints.length, 0);
    assert.equal(match.pass, true, match.reasons.join('; '));

    const mismatch = buildSampleReport(baseCaptured({ screenshotBytes: pngHalfDiff() }), {
      goldenPath,
      pixelTol: 10,
    });
    assert.equal(mismatch.pixel.final.diffRatio, 0.5);
    assert.equal(mismatch.pixel.final.pass, false);
    assert.equal(mismatch.pixel.pass, false);
    assert.equal(mismatch.pass, false);
    assert.ok(mismatch.failedChecks.includes('pixel'));
  });
});

test('m1412 pixel: invalid golden entry fails closed; evaluateSamplePixelGate returns null when unconfigured', async () => {
  await withTempDir('air-m1412-pixel-', async (tmpDir) => {
    const goldenPath = writeTempFile(tmpDir, 'golden/hud.png', pngSolid(0));
    const report = buildSampleReport(baseCaptured(), {
      checkpointGoldens: ['../bad=' + goldenPath],
    });
    assert.equal(report.pixel.pass, false);
    assert.equal(report.pass, false);
    assert.ok(report.reasons.some((r) => /invalid checkpoint golden name/.test(r)));
    assert.equal(evaluateSamplePixelGate({}), null);
    assert.equal(evaluateSamplePixelGate({ checkpointGoldens: [] }), null);
    assert.equal(evaluateSamplePixelGate({ tolerance: 5 }), null);
  });
});

// ---- runSample end-to-end pixel gate with fake capture (no Chrome) ----

function fakeRunDeps(captureFn) {
  return {
    startServerFn: async () => createFakeSampleServer({}),
    acquireBrowserSlot: async () => createFakeSlot(),
    captureFn,
  };
}

test('m1412 runSample: fake capture with --checkpoint-golden passes and writes report.pixel', async () => {
  await withTempDir('air-m1412-run-', async (tmpDir) => {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const goldenPath = writeTempFile(tmpDir, 'goldens/hud.png', pngSolid(0));
    let seenOpts = null;
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, fakeRunDeps(async (opts) => {
      seenOpts = opts;
      const cpPath = path.join(opts.outDir, 'checkpoints', 'hud.png');
      fs.mkdirSync(path.dirname(cpPath), { recursive: true });
      fs.writeFileSync(cpPath, pngSolid(0));
      return {
        chromePath: 'C:/fake/chrome.exe',
        chromeVersion: 'Chrome/159.0',
        sample: makePassingSample(),
        probe: makePassingProbe(),
        screenshotBytes: pngSolid(0),
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
        steps: [shapeStepResult({ index: 0, type: 'screenshot', ok: true, checkpointName: 'hud', checkpointPath: cpPath, byteLength: 10 })],
        checkpoints: [shapeCheckpoint({ name: 'hud', path: cpPath, byteLength: 10, via: 'cdp', metrics: { present: true, frameCount: 5 } })],
        stepsTimedOut: false,
      };
    }));
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(result.report.pixel.pass, true);
    assert.equal(result.report.stepsPass, true);
    assert.equal(seenOpts.checkpointGoldens[0].name, 'hud');
    const written = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(written.pixel.pass, true);
    assert.equal(written.pixel.checkpoints[0].name, 'hud');
  });
});

test('m1412 runSample: mismatch against --checkpoint-golden exits 1 and marks report.pixel false', async () => {
  await withTempDir('air-m1412-run-', async (tmpDir) => {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const goldenPath = writeTempFile(tmpDir, 'goldens/hud.png', pngSolid(0));
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, fakeRunDeps(async (opts) => {
      const cpPath = path.join(opts.outDir, 'checkpoints', 'hud.png');
      fs.mkdirSync(path.dirname(cpPath), { recursive: true });
      fs.writeFileSync(cpPath, pngHalfDiff());
      return {
        sample: makePassingSample(),
        probe: makePassingProbe(),
        screenshotBytes: pngSolid(0),
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
        checkpoints: [shapeCheckpoint({ name: 'hud', path: cpPath, byteLength: 10, via: 'cdp', metrics: { present: true } })],
      };
    }));
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.equal(result.report.pixel.pass, false);
    assert.equal(result.report.pixel.checkpoints[0].diffRatio, 0.5);
    assert.ok(result.report.failedChecks.includes('pixel'));
  });
});

// ---- sample-gate strict verdict ----

const LOOSE = { maxDiffPixels: 10, maxDiffRatio: 0.5, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 99 };

function makeGateReport(overrides = {}) {
  const airBytes = pngSolid(0);
  return {
    schema: 'air-sample-runner/1',
    pass: true,
    ok: true,
    gameId: 'brick-breaker',
    diagnostics: {
      present: true, mode: 'canvas2d', frameCount: 5,
      runtimeErrorCount: 0, webhostErrorCount: 0,
      scripts: { executed: 1, failed: 0, skipped: 0 }, errorCount: 0, errors: [],
    },
    runtimeErrors: { count: 0, webhostErrorCount: 0, errors: [] },
    zeroDom: { pass: true, probe: null, reasons: [] },
    console: { consoleErrorCount: 0, pageErrorCount: 0, pass: true },
    screenshot: { present: true, byteLength: airBytes.byteLength, errors: [] },
    failedChecks: [],
    reasons: [],
    ...overrides,
  };
}

function gateInput(overrides = {}) {
  const bytes = pngSolid(0);
  return {
    gameId: 'brick-breaker',
    sampleReport: makeGateReport({ screenshot: { present: true, byteLength: bytes.byteLength, errors: [] } }),
    sampleExitCode: 0,
    originalBytes: bytes,
    airBytes: bytes,
    ...overrides,
  };
}

test('m1412 sample-gate: clean strict report passes; pixel block passing accepted', () => {
  const clean = evaluateSampleGate(gateInput(), { thresholds: LOOSE });
  assert.equal(clean.pass, true, clean.reasons.join('; '));
  assert.equal(clean.checks.sample.pass, true);
  assert.equal(clean.checks.screenshot.pass, true);

  const withPixel = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({
      screenshot: { present: true, byteLength: pngSolid(0).byteLength, errors: [] },
      stepsPass: null,
      steps: null,
      pixel: {
        tolerance: 24,
        pass: true,
        checkpoints: [{ name: 'hud', pass: true, diffRatio: 0, tol24Ratio: 0, diffRatioPct: 0, meanAbsDiff: 0 }],
      },
    }),
  }), { thresholds: LOOSE });
  assert.equal(withPixel.pass, true, withPixel.reasons.join('; '));
});

test('m1412 sample-gate: stepsPass=false / steps.timedOut=true / failed step list are rejected', () => {
  const stepsFalse = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({ stepsPass: false }),
  }), { thresholds: LOOSE });
  assert.equal(stepsFalse.pass, false);
  assert.equal(stepsFalse.checks.sample.pass, false);
  assert.ok(stepsFalse.checks.sample.reasons.some((r) => r.includes('stepsPass === false')));
  assert.equal(exitCodeForSampleGateReport(stepsFalse), 1);

  const timedOut = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({ stepsPass: true, steps: { list: [{ index: 0, type: 'wait', ok: true }], count: 1, pass: true, timedOut: true } }),
  }), { thresholds: LOOSE });
  assert.equal(timedOut.pass, false);
  assert.ok(timedOut.checks.sample.reasons.some((r) => r.includes('steps.timedOut === true')));

  const failedList = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({ stepsPass: true, steps: { list: [{ index: 0, type: 'click', ok: false }], count: 1, pass: true, timedOut: false } }),
  }), { thresholds: LOOSE });
  assert.equal(failedList.pass, false);
  assert.ok(failedList.checks.sample.reasons.some((r) => r.includes('failed step')));

  const missingStepsPass = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({ steps: { list: [{ index: 0, type: 'wait', ok: true }], count: 1, pass: true, timedOut: false } }),
  }), { thresholds: LOOSE });
  assert.equal(missingStepsPass.pass, false);
  assert.ok(missingStepsPass.checks.sample.reasons.some((r) => r.includes('stepsPass is not true')));
});

test('m1412 sample-gate: screenshot.errors non-empty or settleStable===false are rejected', () => {
  const errored = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({
      screenshot: {
        present: true,
        byteLength: pngSolid(0).byteLength,
        errors: ['stage settle failed: CDP Runtime.evaluate timed out after 40000ms'],
      },
    }),
  }), { thresholds: LOOSE });
  assert.equal(errored.pass, false);
  assert.equal(errored.checks.screenshot.pass, false);
  assert.ok(errored.checks.screenshot.reasons.some((r) => r.includes('screenshot.errors non-empty')));
  assert.equal(exitCodeForSampleGateReport(errored), 1);

  const malformedErrors = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({ screenshot: { present: true, byteLength: pngSolid(0).byteLength, errors: 'boom' } }),
  }), { thresholds: LOOSE });
  assert.equal(malformedErrors.pass, false);
  assert.ok(malformedErrors.checks.screenshot.reasons.some((r) => r.includes('screenshot.errors must be an array')));

  const unstable = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({
      screenshot: { present: true, byteLength: pngSolid(0).byteLength, errors: [], settleStable: false },
    }),
  }), { thresholds: LOOSE });
  assert.equal(unstable.pass, false);
  assert.equal(unstable.checks.screenshot.pass, false);
  assert.ok(unstable.checks.screenshot.reasons.some((r) => r.includes('settleStable === false')));
});

test('m1412 sample-gate: report.pixel.pass=false or malformed pixel block is rejected even if report.pass=true', () => {
  const pixelFalse = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({
      pixel: { tolerance: 24, pass: false, checkpoints: [{ name: 'hud', pass: false, diffRatio: 0.5 }] },
    }),
  }), { thresholds: LOOSE });
  assert.equal(pixelFalse.pass, false);
  assert.equal(pixelFalse.checks.sample.pass, false);
  assert.ok(pixelFalse.checks.sample.reasons.some((r) => r.includes('pixel.pass must be true')));

  const pixelMissingEntry = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({
      pixel: { tolerance: 24, pass: true, checkpoints: [{ name: 'hud', pass: true, diffRatio: 0, missing: true }] },
    }),
  }), { thresholds: LOOSE });
  assert.equal(pixelMissingEntry.pass, false);
  assert.ok(pixelMissingEntry.checks.sample.reasons.some((r) => r.includes('marked missing')));

  const malformed = evaluateSampleGate(gateInput({
    sampleReport: makeGateReport({ pixel: 'nope' }),
  }), { thresholds: LOOSE });
  assert.equal(malformed.pass, false);
  assert.ok(malformed.checks.sample.reasons.some((r) => r.includes('pixel must be a plain object')));
});

test('m1412 sample-gate: golden path options require report.pixel pass, requested checkpoints, final and matching tolerance', () => {
  const checkpointGoldens = [{ name: 'hud', golden: '/golden/hud.png' }];
  // Missing pixel block with golden paths -> fail closed.
  const noPixel = evaluateSampleGate(gateInput({ checkpointGoldens }), { thresholds: LOOSE });
  assert.equal(noPixel.pass, false);
  assert.ok(noPixel.checks.sample.reasons.some((r) => r.includes('pixel block missing')));

  const passingPixel = {
    tolerance: 24,
    pass: true,
    checkpoints: [{ name: 'hud', pass: true, diffRatio: 0, tol24Ratio: 0, diffRatioPct: 0, meanAbsDiff: 0 }],
    final: { name: 'final', pass: true, diffRatio: 0, tol24Ratio: 0, diffRatioPct: 0, meanAbsDiff: 0 },
  };
  const accepted = evaluateSampleGate(gateInput({
    checkpointGoldens,
    goldenPath: '/golden/final.png',
    pixelTol: 24,
    sampleReport: makeGateReport({ pixel: passingPixel }),
  }), { thresholds: LOOSE });
  assert.equal(accepted.pass, true, accepted.reasons.join('; '));

  // Requested checkpoint name absent from pixel.checkpoints.
  const missingName = evaluateSampleGate(gateInput({
    checkpointGoldens: [{ name: 'menu', golden: '/golden/menu.png' }],
    sampleReport: makeGateReport({ pixel: passingPixel }),
  }), { thresholds: LOOSE });
  assert.equal(missingName.pass, false);
  assert.ok(missingName.checks.sample.reasons.some((r) => r.includes('requested checkpoint golden "menu" missing')));

  // Final golden requested but pixel.final absent.
  const missingFinal = evaluateSampleGate(gateInput({
    checkpointGoldens,
    goldenPath: '/golden/final.png',
    sampleReport: makeGateReport({
      pixel: { tolerance: 24, pass: true, checkpoints: [{ name: 'hud', pass: true, diffRatio: 0 }] },
    }),
  }), { thresholds: LOOSE });
  assert.equal(missingFinal.pass, false);
  assert.ok(missingFinal.checks.sample.reasons.some((r) => r.includes('pixel.final missing')));

  // Tolerance mismatch fails closed.
  const tolMismatch = evaluateSampleGate(gateInput({
    checkpointGoldens,
    pixelTol: 5,
    sampleReport: makeGateReport({ pixel: passingPixel }),
  }), { thresholds: LOOSE });
  assert.equal(tolMismatch.pass, false);
  assert.ok(tolMismatch.checks.sample.reasons.some((r) => r.includes('tolerance mismatch')));
});

test('m1412 sample-gate: parseSampleGateArgs supports golden flags and refuses malformed values', () => {
  const opts = parseSampleGateArgs([
    '--original', 'o.png', '--air', 'a.png', '--sample-report', 'r.json',
    '--checkpoint-golden', 'hud=golden/hud.png',
    '--checkpoint-golden=menu=golden/menu.png',
    '--golden', 'golden/final.png',
    '--pixel-tol', '5',
  ]);
  assert.deepEqual(opts.checkpointGoldens, [
    { name: 'hud', golden: 'golden/hud.png' },
    { name: 'menu', golden: 'golden/menu.png' },
  ]);
  assert.equal(opts.goldenPath, 'golden/final.png');
  assert.equal(opts.pixelTol, 5);
  assert.throws(() => parseSampleGateArgs(['--checkpoint-golden', 'hud=/a.png', '--checkpoint-golden', 'hud=/b.png']), /duplicate/);
  assert.throws(() => parseSampleGateArgs(['--checkpoint-golden', 'bad']), /<checkpointName>=<pngPath>/);
  assert.throws(() => parseSampleGateArgs(['--pixel-tol', 'x']), /--pixel-tol/);
  assert.throws(() => parseSampleGateArgs(['--pixel-tol', '-2']), /--pixel-tol/);
  assert.throws(() => parseSampleGateArgs(['--golden', '  ']), /--golden/);
});

test('m1412 sample-gate offline: golden paths independently recompute pixel and reject mismatches', async () => {
  await withTempDir('air-m1412-gate-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = writeTempFile(fixturesDir, 'original.png', pngSolid(0));
    const airPath = writeTempFile(fixturesDir, 'air.png', pngSolid(0));
    const goldenPath = writeTempFile(fixturesDir, 'golden/hud.png', pngSolid(0));
    const checkpointPath = writeTempFile(fixturesDir, 'run/checkpoints/hud.png', pngSolid(0));
    const reportWithPixel = makeGateReport({
      screenshot: { present: true, byteLength: pngSolid(0).byteLength, errors: [] },
      checkpoints: [{ name: 'hud', path: checkpointPath, byteLength: 10, via: 'cdp', metrics: { present: true } }],
      pixel: {
        tolerance: 24,
        pass: true,
        checkpoints: [{
          name: 'hud', path: checkpointPath, golden: goldenPath,
          diffRatio: 0, tol24Ratio: 0, diffRatioPct: 0, meanAbsDiff: 0, pass: true,
        }],
      },
    });
    const sampleReportPath = writeTempFile(fixturesDir, 'run/report.json', JSON.stringify(reportWithPixel, null, 2));

    const okResult = await runSampleGate({
      originalPath,
      airPath,
      sampleReportPath,
      outDir: path.join(tmpDir, 'out', 'gate-ok'),
      thresholds: LOOSE,
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
    });
    assert.equal(okResult.exitCode, 0, okResult.report.reasons.join('; '));
    assert.equal(okResult.report.pass, true);

    // Tamper the checkpoint PNG (50% diff) while the report still claims
    // pixel.pass=true: the independent recomputation must reject it.
    fs.writeFileSync(checkpointPath, pngHalfDiff());
    const tampered = await runSampleGate({
      originalPath,
      airPath,
      sampleReportPath,
      outDir: path.join(tmpDir, 'out', 'gate-bad'),
      thresholds: LOOSE,
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
    });
    assert.equal(tampered.exitCode, 1);
    assert.equal(tampered.report.pass, false);
    assert.ok(tampered.report.reasons.some((r) => /pixel gate recomputation failed/.test(r)));

    // Report without pixel block + golden paths -> fail closed.
    const noPixelReportPath = writeTempFile(fixturesDir, 'run/report-nopixel.json', JSON.stringify(makeGateReport({
      screenshot: { present: true, byteLength: pngSolid(0).byteLength, errors: [] },
    }), null, 2));
    const noPixel = await runSampleGate({
      originalPath,
      airPath,
      sampleReportPath: noPixelReportPath,
      outDir: path.join(tmpDir, 'out', 'gate-nopixel'),
      thresholds: LOOSE,
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
    });
    assert.equal(noPixel.exitCode, 1);
    assert.equal(noPixel.report.pass, false);
    assert.ok(noPixel.report.reasons.some((r) => /pixel block missing/.test(r)));
  });
});

test('m1412 sample-gate capture: golden options are forwarded to the AIR capture driver and enforced', async () => {
  await withTempDir('air-m1412-gate-cap-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    const goldenPath = writeTempFile(tmpDir, 'goldens/hud.png', pngSolid(0));
    const finalGoldenPath = writeTempFile(tmpDir, 'goldens/final.png', pngSolid(0));
    const checkpointPath = writeTempFile(tmpDir, 'run/checkpoints/hud.png', pngSolid(0));
    const bytes = pngSolid(0);
    let capturedAirOpts = null;
    const deps = {
      captureOriginalFn: async () => ({
        ok: true,
        screenshotBytes: bytes,
        url: 'http://127.0.0.1:0/',
        entryFile: '/fake/site/index.html',
        chromeVersion: 'Chrome/159.0',
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
        error: null,
      }),
      captureAirFn: async (opts) => {
        capturedAirOpts = opts;
        return {
          ok: true,
          exitCode: 0,
          screenshotBytes: bytes,
          screenshotPath: '/fake/out/air.png',
          reportPath: '/fake/out/air-sample-runner/brick-breaker/report.json',
          report: makeGateReport({
            screenshot: { present: true, byteLength: bytes.byteLength, errors: [] },
            checkpoints: [{ name: 'hud', path: checkpointPath, byteLength: 10, via: 'cdp', metrics: { present: true } }],
            pixel: {
              tolerance: 5,
              pass: true,
              checkpoints: [{ name: 'hud', path: checkpointPath, golden: goldenPath, diffRatio: 0, tol24Ratio: 0, diffRatioPct: 0, meanAbsDiff: 0, pass: true }],
              final: { name: 'final', golden: finalGoldenPath, diffRatio: 0, tol24Ratio: 0, diffRatioPct: 0, meanAbsDiff: 0, pass: true },
            },
          }),
          error: null,
        };
      },
    };
    const result = await runSampleGate({
      gameId: 'brick-breaker',
      outDir,
      thresholds: LOOSE,
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      goldenPath: finalGoldenPath,
      pixelTol: 5,
    }, deps);
    assert.equal(result.exitCode, 0, result.report.reasons.join('; '));
    assert.equal(result.report.pass, true);
    assert.deepEqual(capturedAirOpts.checkpointGoldens, [{ name: 'hud', golden: goldenPath }]);
    assert.equal(capturedAirOpts.goldenPath, finalGoldenPath);
    assert.equal(capturedAirOpts.pixelTol, 5);

    // Missing pixel block in the captured report fails closed with golden paths.
    const badResult = await runSampleGate({
      gameId: 'brick-breaker',
      outDir: path.join(tmpDir, 'out', 'gate-bad'),
      thresholds: LOOSE,
      checkpointGoldens: [{ name: 'hud', golden: goldenPath }],
      pixelTol: 5,
    }, {
      ...deps,
      captureAirFn: async () => ({
        ok: true,
        exitCode: 0,
        screenshotBytes: bytes,
        reportPath: '/fake/out/air-sample-runner/brick-breaker/report.json',
        report: makeGateReport({ screenshot: { present: true, byteLength: bytes.byteLength, errors: [] } }),
        error: null,
      }),
    });
    assert.equal(badResult.exitCode, 1);
    assert.equal(badResult.report.pass, false);
    assert.ok(badResult.report.reasons.some((r) => /pixel block missing/.test(r)));
  });
});

// keep direct imports used across environments (shapeZeroDomEvidence sanity)
test('m1412 helper sanity: shapeZeroDomEvidence still exposes pass/reasons', () => {
  const zd = shapeZeroDomEvidence(makePassingProbe(), makePassingSample().zeroDom);
  assert.equal(zd.pass, true);
  assert.deepEqual(zd.reasons, []);
});

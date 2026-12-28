// M921: scripted steps (--steps-file / --steps-json) — sequential
// wait/click/pointer/key/wheel/screenshot/eval/preset steps executed after
// `window.__airSample.ready` through the boot input bridge, with PNG
// checkpoints + metrics snapshots under the run's out dir.
//
// Pure Node, fake CDP only: no real Chrome is launched. The fake CDP client
// below answers the step expressions (selector probe / bridge dispatch /
// metrics) by recognising the in-page probes the engine emits, and records
// every send() so tests pin the exact ordered CDP sequence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHECKPOINT_NAME_PATTERN,
  buildRunnerUrl,
  buildSampleReport,
  captureSampleInChrome,
  checkpointPathForName,
  defaultKeyCode,
  executeRunnerSteps,
  extractStoragePreset,
  formatSampleHelp,
  loadStepsSource,
  parseSampleArgs,
  runSample,
  sanitizeCheckpointName,
  sanitizeStep,
  sanitizeSteps,
  shapeCheckpoint,
  shapeStepResult,
  STEP_DISPATCH_EXPRESSION,
  STEP_METRICS_EXPRESSION,
  STEP_SELECTOR_EXPRESSION,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  sanitizeStoragePreset,
  applyStoragePresetToVirtualWindow,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import { resolveRunnerConfig, renderRunnerPage } from '../../tools/air-sample-runner/runner-page.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  createFakeSampleServer,
  createFakeSlot,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

/**
 * Fake CDP client specialised for the M921 steps engine. Behaviour knobs:
 *  - selector: map selector -> {x,y,width,height} centre probe result, or
 *    `{ ok:false, error }` / null (not found).
 *  - bridgeMissing: dispatch probe answers the bridge-unavailable error.
 *  - metrics: object returned by the metrics probe.
 *  - evalResponder(expr): Runtime.evaluate reply for eval steps (or throw).
 *  - screenshotData: base64 payload for Page.captureScreenshot.
 * Records every call in `calls` ({method, params, sessionId}).
 */
function createStepsFakeCdp(options = {}) {
  const calls = [];
  const selectors = options.selectors || null;
  const client = {
    calls,
    closed: false,
    async connect() { return client; },
    on() { return () => {}; },
    emit() {},
    close() { client.closed = true; },
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      const expr = String(params.expression || '');
      switch (method) {
        case 'Runtime.evaluate': {
          if (expr.startsWith('window.__airSampleStepEvent = ')) {
            return { result: { value: undefined } };
          }
          if (expr.startsWith('window.__airSampleStepSelector = ')) {
            return { result: { value: undefined } };
          }
          if (expr === STEP_DISPATCH_EXPRESSION) {
            if (options.bridgeMissing) {
              return { result: { value: JSON.stringify({ ok: false, error: 'input bridge unavailable (boot.inputBridge.handleInput missing)' }) } };
            }
            return { result: { value: JSON.stringify({ ok: true, handled: true }) } };
          }
          if (expr === STEP_SELECTOR_EXPRESSION) {
            let selector = null;
            for (const c of calls) {
              const p = String((c.params && c.params.expression) || '');
              if (p.startsWith('window.__airSampleStepSelector = ')) {
                try { selector = JSON.parse(p.slice('window.__airSampleStepSelector = '.length).replace(/;$/, '')); } catch { selector = null; }
              }
            }
            const hit = selectors && selector ? selectors[selector] : undefined;
            if (hit === undefined) {
              return { result: { value: JSON.stringify({ ok: false, error: `element not found for selector ${selector}` }) } };
            }
            if (hit === null) {
              return { result: { value: JSON.stringify({ ok: false, error: 'element has zero-size box' }) } };
            }
            return { result: { value: JSON.stringify({ ok: true, x: hit.x, y: hit.y, width: hit.width, height: hit.height }) } };
          }
          if (expr === STEP_METRICS_EXPRESSION) {
            const metrics = options.metrics || {
              present: true, frameCount: 12, mode: 'canvas2d', instanceCount: 41,
              drawnGlyphs: 900, drawnBoxes: 30, drawnTextRuns: 7, drawCalls: 3,
              textureUploads: 2, runtimeErrorCount: 0,
            };
            return { result: { value: JSON.stringify(metrics) } };
          }
          // M1412: step screenshot captures use the fast stage-settle probe;
          // answer like real Chrome with a parseable stable result.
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
          // M978: eval steps stage the user expression then run the wrapper;
          // the fake resolves the wrapper by replaying the staged expr
          // through the responder (responder may also be keyed on the
          // wrapper / staging expressions directly).
          if (expr.startsWith('window.__airSampleStepEvalExpr = ')) {
            return { result: { value: undefined } };
          }
          if (expr.includes('__airSampleStepEvalExpr')) {
            // Replay: recover the staged user expr from the latest staging
            // call and answer as if the wrapper returned its raw value.
            // (Consulting the responder with the wrapper text first would
            // swallow the replay: responders default to a null reply for
            // unknown expressions instead of returning undefined.)
            let staged = null;
            for (const c of calls) {
              const p = String((c.params && c.params.expression) || '');
              if (p.startsWith('window.__airSampleStepEvalExpr = ')) {
                try { staged = JSON.parse(p.slice('window.__airSampleStepEvalExpr = '.length).replace(/;$/, '')); } catch { staged = null; }
              }
            }
            if (typeof options.evalResponder === 'function' && staged !== null) {
              const replayReply = options.evalResponder(staged);
              if (replayReply !== undefined) return replayReply;
            }
            return { result: { value: null } };
          }
          if (options.evalResponder) return options.evalResponder(expr);
          // Stage-settle / frame-wait probes from captureSampleScreenshot.
          if (expr.includes('requestAnimationFrame')) return { result: { value: true } };
          return { result: { value: null } };
        }
        case 'Page.captureScreenshot':
          return { data: options.screenshotData !== undefined ? options.screenshotData : Buffer.from(makePassingScreenshotBytes()).toString('base64') };
        default:
          return {};
      }
    },
  };
  return client;
}

function eventAssignments(cdp) {
  const out = [];
  for (const c of cdp.calls) {
    const expr = String((c.params && c.params.expression) || '');
    if (c.method === 'Runtime.evaluate' && expr.startsWith('window.__airSampleStepEvent = ')) {
      out.push(JSON.parse(expr.slice('window.__airSampleStepEvent = '.length).replace(/;$/, '')));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI parsing / steps source loading (usage errors, exit-2 class)
// ---------------------------------------------------------------------------

test('m921: parseSampleArgs accepts --steps-file/--steps-json/--steps-timeout-ms and refuses junk', () => {
  const opts = parseSampleArgs([
    '--steps-file', 'steps.json',
    '--steps-timeout-ms', '30000',
  ]);
  assert.equal(opts.stepsFile, 'steps.json');
  assert.equal(opts.stepsTimeoutMs, 30000);
  const inline = parseSampleArgs(['--steps-json', '[{"type":"wait","ms":5}]']);
  assert.equal(inline.stepsJson, '[{"type":"wait","ms":5}]');
  assert.throws(() => parseSampleArgs(['--steps-file']), /missing value for --steps-file/);
  assert.throws(() => parseSampleArgs(['--steps-json']), /missing value for --steps-json/);
  assert.throws(() => parseSampleArgs(['--steps-timeout-ms', '0']), /--steps-timeout-ms must be a positive integer/);
  assert.throws(() => parseSampleArgs(['--steps-timeout-ms', 'abc']), /--steps-timeout-ms must be a positive integer/);
  assert.ok(formatSampleHelp().includes('--steps-file'));
  assert.ok(formatSampleHelp().includes('--steps-json'));
  assert.ok(formatSampleHelp().includes('--steps-timeout-ms'));
  assert.ok(formatSampleHelp().includes('stepsPass'));
});

test('m921: loadStepsSource parses file/inline JSON and refuses invalid shapes', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const goodPath = path.join(tmpDir, 'steps.json');
    fs.writeFileSync(goodPath, JSON.stringify([{ type: 'wait', ms: 10 }, { type: 'key', key: 'Enter' }]), 'utf8');
    const fromFile = loadStepsSource({ stepsFile: goodPath });
    assert.equal(fromFile.source, 'file');
    assert.deepEqual(fromFile.steps.map((s) => s.type), ['wait', 'key']);

    const fromInline = loadStepsSource({ stepsJson: '[{"type":"wait","ms":1}]' });
    assert.equal(fromInline.source, 'inline');
    assert.equal(fromInline.steps.length, 1);

    // File wins over inline when both are given.
    const both = loadStepsSource({ stepsFile: goodPath, stepsJson: '[{"type":"wait","ms":2}]' });
    assert.equal(both.source, 'file');
    assert.equal(both.steps.length, 2);

    // Missing file refuses, naming the path.
    assert.throws(
      () => loadStepsSource({ stepsFile: path.join(tmpDir, 'missing.json') }),
      /cannot read steps file/,
    );
    // Invalid JSON refuses.
    const badPath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badPath, '{oops', 'utf8');
    assert.throws(() => loadStepsSource({ stepsFile: badPath }), /invalid steps JSON/);
    assert.throws(() => loadStepsSource({ stepsJson: '{oops' }), /invalid steps JSON/);
    // Non-array refuses.
    assert.throws(() => loadStepsSource({ stepsJson: '{"type":"wait"}' }), /must be a JSON array/);
    assert.throws(() => loadStepsSource({ stepsJson: '42' }), /must be a JSON array/);
    // No steps requested -> null.
    assert.equal(loadStepsSource({}), null);
    assert.equal(loadStepsSource({ stepsFile: '' }), null);
  });
});

test('m921: runSample refuses bad steps input before starting the server (usage error)', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    let serverStarted = false;
    await assert.rejects(
      () => runSample({
        gameId: 'brick-breaker',
        reportPath: path.join(tmpDir, 'out', 'report.json'),
        stepsJson: '{not json',
        env: {},
        existsSync: () => true,
        statSync: () => ({ isFile: () => true }),
      }, {
        startServerFn: async () => { serverStarted = true; return createFakeSampleServer({}); },
      }),
      (err) => {
        assert.match(err.message, /invalid steps JSON/);
        assert.equal(err.code, 'AIR_SAMPLE_STEPS_INVALID');
        return true;
      },
    );
    assert.equal(serverStarted, false);

    await assert.rejects(
      () => runSample({
        gameId: 'brick-breaker',
        reportPath: path.join(tmpDir, 'out', 'report.json'),
        stepsFile: path.join(tmpDir, 'nope.json'),
        env: {},
        existsSync: () => true,
        statSync: () => ({ isFile: () => true }),
      }, {
        startServerFn: async () => { serverStarted = true; return createFakeSampleServer({}); },
      }),
      /cannot read steps file/,
    );
    assert.equal(serverStarted, false);
  });
});

// ---------------------------------------------------------------------------
// Step validation / clamping / name sanitising (pure)
// ---------------------------------------------------------------------------

test('m921: sanitizeStep clamps wait/settle ms and defaults pointer/key fields', () => {
  const wait = sanitizeStep({ type: 'wait', ms: 999999 }, 0);
  assert.equal(wait.ok, true);
  assert.equal(wait.step.ms, 120000);
  assert.equal(sanitizeStep({ type: 'wait', ms: -50 }, 0).step.ms, 0);
  assert.equal(sanitizeStep({ type: 'wait', ms: NaN }, 0).step.ms, 0);
  assert.equal(sanitizeStep({ type: 'wait', ms: Infinity }, 0).step.ms, 0);
  assert.equal(sanitizeStep({ type: 'wait' }, 0).step.ms, 0);

  const click = sanitizeStep({ type: 'click', selector: '#play', settleMs: 999999 }, 1);
  assert.equal(click.step.settleMs, 30000);
  assert.equal(sanitizeStep({ type: 'click', selector: '#play' }, 1).step.settleMs, 0);

  const pointer = sanitizeStep({ type: 'pointer', action: 'move', xf: 0.5, pointerType: 'TOUCH' }, 2);
  assert.equal(pointer.step.action, 'move');
  assert.equal(pointer.step.pointerType, 'touch');
  assert.equal(pointer.step.pointerId, 1);
  assert.equal(sanitizeStep({ type: 'pointer', action: 'bogus' }, 2).step.action, 'down');
  assert.equal(sanitizeStep({ type: 'pointer', pointerType: 'banana' }, 2).step.pointerType, 'mouse');

  const key = sanitizeStep({ type: 'key', key: 'ArrowUp' }, 3);
  assert.equal(key.step.code, 'ArrowUp');
  assert.equal(key.step.action, 'press');
});

test('m921: sanitizeStep never throws on hostile inputs', () => {
  const hostile = [
    null, undefined, 42, 'wait', [], {},
    { type: 42 },
    { get type() { throw new Error('boom'); } },
    { type: 'wait', get ms() { throw new Error('boom'); } },
    { type: 'click', get selector() { throw new Error('boom'); } },
    { type: 'eval', expr: { toString() { throw new Error('boom'); } } },
    { type: 'pointer', x: { valueOf() { throw new Error('boom'); } } },
    { type: 'screenshot', name: { toString() { throw new Error('boom'); } } },
  ];
  for (const raw of hostile) {
    const out = sanitizeStep(raw, 0);
    assert.equal(typeof out.ok, 'boolean');
  }
  const symbolKey = sanitizeStep({ type: 'preset', localStorage: { [Symbol('x')]: 'v', ok: '1' } }, 0);
  assert.equal(symbolKey.ok, true);
  assert.deepEqual(symbolKey.step.localStorage, { ok: '1' });

  // sanitizeSteps on non-array input never throws and yields [].
  assert.deepEqual(sanitizeSteps(null), []);
  assert.deepEqual(sanitizeSteps('nope'), []);
  assert.deepEqual(sanitizeSteps(undefined), []);
  // Invalid entries become recorded failures carrying their raw type.
  const mixed = sanitizeSteps([{ type: 'wait', ms: 5 }, { type: 'teleport' }, null]);
  assert.equal(mixed.length, 3);
  assert.equal(mixed[0].ok, true);
  assert.equal(mixed[1].ok, false);
  assert.equal(mixed[1].rawType, 'teleport');
  assert.equal(mixed[2].ok, false);
});

test('m921: sanitizeCheckpointName refuses traversal and junk; checkpoint paths stay under the out dir', () => {
  assert.equal(sanitizeCheckpointName('hud-1_A'), 'hud-1_A');
  assert.equal(sanitizeCheckpointName('menu'), 'menu');
  for (const bad of ['../evil', '..\\evil', 'a/b', 'a\\b', 'a..b', 'a b', 'a.png', '', '.hidden', 'a/b/c', '/abs', 'C:\\x']) {
    assert.equal(sanitizeCheckpointName(bad), null, bad);
  }
  assert.equal(sanitizeCheckpointName(null), null);
  assert.equal(sanitizeCheckpointName(42), null);
  assert.match(CHECKPOINT_NAME_PATTERN.source, /A-Za-z0-9/);

  const outDir = path.join(os.tmpdir(), 'air-sample-out', 'run');
  const ok = checkpointPathForName(outDir, 'hud-1');
  assert.ok(ok);
  assert.equal(path.dirname(ok), path.resolve(outDir, 'checkpoints'));
  assert.equal(path.basename(ok), 'hud-1.png');
  assert.equal(checkpointPathForName(outDir, '../evil'), null);
  assert.equal(checkpointPathForName(outDir, 'a/b'), null);
  assert.equal(checkpointPathForName(null, 'hud'), null);
});

test('m921: defaultKeyCode maps common keys and honours explicit codes', () => {
  assert.equal(defaultKeyCode('ArrowUp'), 'ArrowUp');
  assert.equal(defaultKeyCode('ArrowDown'), 'ArrowDown');
  assert.equal(defaultKeyCode('w'), 'KeyW');
  assert.equal(defaultKeyCode('W'), 'KeyW');
  assert.equal(defaultKeyCode('a'), 'KeyA');
  assert.equal(defaultKeyCode(' '), 'Space');
  assert.equal(defaultKeyCode('Enter'), 'Enter');
  assert.equal(defaultKeyCode('Escape'), 'Escape');
  assert.equal(defaultKeyCode('1'), 'Digit1');
  assert.equal(defaultKeyCode('x'), 'KeyX');
  assert.equal(defaultKeyCode('F5'), '');
  assert.equal(defaultKeyCode('Enter', 'NumpadEnter'), 'NumpadEnter');
  assert.equal(defaultKeyCode(''), '');
  assert.equal(defaultKeyCode(null), '');
});

test('m921: extractStoragePreset takes the first valid preset step, sanitised', () => {
  const steps = sanitizeSteps([
    { type: 'wait', ms: 1 },
    {
      type: 'preset',
      localStorage: { bh_settings_v1: '{"renderScale":1}', count: 3, flag: true, obj: { nested: 1 }, nil: null },
      sessionStorage: { token: 'abc' },
    },
    { type: 'preset', localStorage: { second: 'ignored' } },
  ]);
  const preset = extractStoragePreset(steps);
  assert.deepEqual(preset.localStorage, { bh_settings_v1: '{"renderScale":1}', count: '3', flag: 'true' });
  assert.deepEqual(preset.sessionStorage, { token: 'abc' });
  assert.deepEqual(extractStoragePreset(sanitizeSteps([{ type: 'wait', ms: 1 }])), { localStorage: {}, sessionStorage: {} });
  assert.deepEqual(extractStoragePreset(null), { localStorage: {}, sessionStorage: {} });
});

// ---------------------------------------------------------------------------
// Steps engine: exact ordered CDP sequences (fake CDP)
// ---------------------------------------------------------------------------

test('m921: executeRunnerSteps dispatches wait→pointer→key→wheel in exact order', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const cdp = createStepsFakeCdp();
    const sleeps = [];
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    }, sanitizeSteps([
      { type: 'wait', ms: 250 },
      { type: 'pointer', action: 'down', xf: 0.5, yf: 0.25 },
      { type: 'pointer', action: 'move', x: 600, y: 300 },
      { type: 'pointer', action: 'up', x: 600, y: 300 },
      { type: 'key', action: 'press', key: 'ArrowUp' },
      { type: 'wheel', xf: 0.5, yf: 0.5, deltaY: -120 },
      { type: 'preset', localStorage: { k: 'v' } },
    ]));
    assert.equal(out.stepsPass, true);
    assert.equal(out.timedOut, false);
    assert.deepEqual(sleeps, [250]);
    assert.deepEqual(out.steps.map((s) => [s.index, s.type, s.ok]), [
      [0, 'wait', true], [1, 'pointer', true], [2, 'pointer', true],
      [3, 'pointer', true], [4, 'key', true], [5, 'wheel', true], [6, 'preset', true],
    ]);
    assert.equal(out.steps[6].detail, 'seeded-before-navigation');

    const events = eventAssignments(cdp);
    assert.deepEqual(events.map((e) => e.type), [
      'pointerdown', 'pointermove', 'pointerup', 'keydown', 'keyup', 'wheel',
    ]);
    // xf/yf fractions converted to virtual CSS px (no DPR scaling).
    assert.deepEqual([events[0].x, events[0].y], [500, 225]);
    assert.equal(events[0].buttons, 1);
    assert.deepEqual([events[1].x, events[1].y], [600, 300]);
    assert.equal(events[2].buttons, 0);
    assert.equal(events[3].key, 'ArrowUp');
    assert.equal(events[3].code, 'ArrowUp');
    assert.equal(events[4].type, 'keyup');
    assert.deepEqual([events[5].x, events[5].y, events[5].deltaY], [500, 450, -120]);

    // Every dispatch is assign-then-probe, in order.
    const evalExprs = cdp.calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params.expression || ''));
    assert.equal(evalExprs.filter((e) => e === STEP_DISPATCH_EXPRESSION).length, 6);
    for (let i = 0; i < evalExprs.length; i += 1) {
      if (evalExprs[i] === STEP_DISPATCH_EXPRESSION) {
        assert.ok(String(evalExprs[i - 1]).startsWith('window.__airSampleStepEvent = '));
      }
    }
  });
});

test('m921: executeRunnerSteps click resolves selector centre then pointerdown+pointerup', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const cdp = createStepsFakeCdp({
      selectors: { '#play': { x: 320, y: 180, width: 120, height: 48 } },
    });
    const sleeps = [];
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    }, sanitizeSteps([{ type: 'click', selector: '#play', settleMs: 40 }]));
    assert.equal(out.stepsPass, true);
    assert.deepEqual(sleeps, [40]);
    const events = eventAssignments(cdp);
    assert.deepEqual(events.map((e) => e.type), ['pointerdown', 'pointerup']);
    assert.deepEqual([events[0].x, events[0].y], [320, 180]);
    assert.deepEqual([events[1].x, events[1].y], [320, 180]);
    assert.match(out.steps[0].detail, /#play/);
    // Ordered CDP: selector assign, selector probe, then the two dispatches.
    const exprs = cdp.calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params.expression || ''));
    assert.ok(exprs[0].startsWith('window.__airSampleStepSelector = '));
    assert.equal(exprs[1], STEP_SELECTOR_EXPRESSION);
    assert.ok(exprs[2].startsWith('window.__airSampleStepEvent = '));
    assert.equal(exprs[3], STEP_DISPATCH_EXPRESSION);
  });
});

test('m921: selector-missing click records ok:false without throwing and the run continues', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const cdp = createStepsFakeCdp({ selectors: {} });
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([
      { type: 'click', selector: '#missing' },
      { type: 'wait', ms: 5 },
      { type: 'key', key: 'Enter' },
    ]));
    assert.equal(out.stepsPass, false);
    assert.equal(out.steps[0].ok, false);
    assert.match(out.steps[0].error, /not found/);
    assert.equal(out.steps[1].ok, true);
    assert.equal(out.steps[2].ok, true);
    // No pointer events were dispatched for the missing element.
    assert.deepEqual(eventAssignments(cdp).map((e) => e.type), ['keydown', 'keyup']);
  });
});

test('m921: zero-size selector box fails the click cleanly', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const cdp = createStepsFakeCdp({ selectors: { '#ghost': null } });
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([{ type: 'click', selector: '#ghost' }]));
    assert.equal(out.steps[0].ok, false);
    assert.match(out.steps[0].error, /zero-size/);
    assert.deepEqual(eventAssignments(cdp), []);
  });
});

test('m921: missing input bridge fails pointer/key steps as ok:false, never throws', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const cdp = createStepsFakeCdp({ bridgeMissing: true });
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([
      { type: 'pointer', action: 'down', x: 10, y: 10 },
      { type: 'key', key: 'w' },
      { type: 'wheel', deltaY: 100 },
    ]));
    assert.deepEqual(out.steps.map((s) => s.ok), [false, false, false]);
    for (const s of out.steps) assert.match(s.error, /input bridge unavailable/);
    assert.equal(out.stepsPass, false);
  });
});

test('m921: screenshot step writes PNG under out/checkpoints and records metrics', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'run');
    const cdp = createStepsFakeCdp();
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([
      { type: 'screenshot', name: 'hud-1' },
      { type: 'screenshot', name: '../evil' },
      { type: 'wait', ms: 1 },
    ]));
    const saved = path.join(outDir, 'checkpoints', 'hud-1.png');
    assert.ok(fs.existsSync(saved), 'checkpoint PNG written');
    assert.deepEqual([...fs.readFileSync(saved)], [...makePassingScreenshotBytes()]);
    assert.equal(out.checkpoints.length, 1);
    const cp = out.checkpoints[0];
    assert.equal(cp.name, 'hud-1');
    assert.equal(cp.path, path.resolve(outDir, 'checkpoints', 'hud-1.png'));
    assert.equal(cp.byteLength, makePassingScreenshotBytes().byteLength);
    assert.equal(cp.metrics.frameCount, 12);
    assert.equal(cp.metrics.instanceCount, 41);
    assert.equal(cp.metrics.drawnGlyphs, 900);
    assert.equal(cp.metrics.present, true);

    assert.equal(out.steps[0].ok, true);
    assert.equal(out.steps[0].checkpointName, 'hud-1');
    assert.equal(out.steps[1].ok, false);
    assert.match(out.steps[1].error, /invalid checkpoint name/);
    // Traversal never wrote outside the checkpoints dir.
    assert.equal(fs.existsSync(path.join(tmpDir, 'evil.png')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'evil.png')), false);
    assert.equal(out.steps[2].ok, true);
    assert.equal(out.stepsPass, false);
  });
});

test('m921: screenshot capture failure records ok:false instead of fabricating a checkpoint', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    // Empty CDP data + a canvas fallback that also yields nothing: the
    // helper's canvas-toDataURL probe gets no parseable PNG back.
    const cdp = createStepsFakeCdp({ screenshotData: '' });
    const originalSend = cdp.send.bind(cdp);
    cdp.send = async (method, params = {}, sessionId) => {
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate' && expr.includes('toDataURL')) {
        return { result: { value: JSON.stringify({ ok: false, error: 'no-canvas' }) } };
      }
      return originalSend(method, params, sessionId);
    };
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([{ type: 'screenshot', name: 'blank' }]));
    assert.equal(out.steps[0].ok, false, JSON.stringify(out.steps[0]));
    assert.match(out.steps[0].error, /checkpoint capture failed/);
    assert.deepEqual(out.checkpoints, []);
    assert.equal(fs.existsSync(path.join(tmpDir, 'checkpoints', 'blank.png')), false);
  });
});

test('m921: eval step returns bounded result; page exception records ok:false', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const cdp = createStepsFakeCdp({
      evalResponder: (expr) => {
        if (expr === 'window.__boom') {
          return {
            result: { description: 'Error: BOOM' },
            exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: BOOM' } },
          };
        }
        if (expr === '1+1') return { result: { value: 2 } };
        if (expr === 'long') return { result: { value: 'x'.repeat(5000) } };
        if (expr === 'obj') return { result: { value: { a: 1 } } };
        return { result: { value: null } };
      },
    });
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([
      { type: 'eval', expr: '1+1' },
      { type: 'eval', expr: 'window.__boom' },
      { type: 'eval', expr: 'long' },
      { type: 'eval', expr: 'obj' },
      { type: 'eval', expr: '' },
    ]));
    assert.equal(out.steps[0].ok, true);
    assert.equal(out.steps[0].result, '2');
    assert.equal(out.steps[1].ok, false);
    assert.match(out.steps[1].error, /BOOM/);
    assert.equal(out.steps[2].ok, true);
    assert.equal(out.steps[2].result.length, 2000);
    assert.equal(out.steps[3].result, '{"a":1}');
    assert.equal(out.steps[4].ok, false);
    assert.match(out.steps[4].error, /non-empty expr/);
    assert.equal(out.stepsPass, false);
  });
});

test('m921: steps budget exhaustion records remaining steps ok:false with timedOut', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const cdp = createStepsFakeCdp();
    let clock = 1000;
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      stepsTimeoutMs: 100,
      now: () => clock,
      sleep: (ms) => { clock += ms; return Promise.resolve(); },
    }, sanitizeSteps([
      { type: 'wait', ms: 500 },
      { type: 'wait', ms: 1 },
      { type: 'key', key: 'Enter' },
    ]), 1000);
    assert.equal(out.timedOut, true);
    assert.equal(out.stepsPass, false);
    assert.equal(out.steps[0].ok, true);
    assert.equal(out.steps[1].ok, false);
    assert.match(out.steps[1].error, /budget exhausted/);
    assert.equal(out.steps[2].ok, false);
    assert.match(out.steps[2].error, /budget exhausted/);
  });
});

test('m921: invalid step entries record ok:false in place; later steps still run', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const cdp = createStepsFakeCdp();
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([
      { type: 'teleport' },
      { type: 'key', key: 'Enter' },
    ]));
    assert.equal(out.steps[0].ok, false);
    assert.equal(out.steps[0].type, 'teleport');
    assert.equal(out.steps[1].ok, true);
    assert.equal(out.stepsPass, false);
  });
});

// ---------------------------------------------------------------------------
// Report shaping: additive stepsPass / steps / checkpoints
// ---------------------------------------------------------------------------

test('m921: buildSampleReport carries steps/stepsPass/checkpoints; M1412 steps hard-gate report.pass', () => {
  const base = {
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample: makePassingSample(),
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  };
  // No steps requested: additive fields stay null (old consumers unaffected).
  const noSteps = buildSampleReport(base, { minFrames: 3 });
  assert.equal(noSteps.pass, true);
  assert.equal(noSteps.steps, null);
  assert.equal(noSteps.stepsPass, null);
  assert.equal(noSteps.checkpoints, null);

  // All steps ok: stepsPass true, pass unchanged.
  const okSteps = [
    shapeStepResult({ index: 0, type: 'wait', ok: true, elapsedMs: 3 }),
    shapeStepResult({ index: 1, type: 'preset', ok: true, detail: 'seeded-before-navigation', elapsedMs: 0 }),
  ];
  const withSteps = buildSampleReport({ ...base, steps: okSteps, checkpoints: [] }, { minFrames: 3, stepsCount: 2 });
  assert.equal(withSteps.pass, true);
  assert.equal(withSteps.stepsPass, true);
  assert.equal(withSteps.steps.count, 2);
  assert.equal(withSteps.steps.pass, true);
  assert.deepEqual(withSteps.checkpoints, []);

  // M1412 strict hard gate: a failed step flips stepsPass AND report.pass
  // (previously only stepsPass flipped while pass stayed lenient-green).
  const failedSteps = [
    shapeStepResult({ index: 0, type: 'click', ok: false, error: 'element not found', elapsedMs: 1 }),
  ];
  const withFail = buildSampleReport({ ...base, steps: failedSteps }, { minFrames: 3, stepsCount: 1 });
  assert.equal(withFail.pass, false);
  assert.equal(withFail.ok, false);
  assert.equal(withFail.stepsPass, false);
  assert.equal(withFail.steps.pass, false);
  assert.equal(withFail.steps.list[0].error, 'element not found');
  assert.ok(withFail.failedChecks.includes('steps-failed'));
  assert.ok(withFail.reasons.some((r) => /scripted steps failed/.test(r)));

  // Count mismatch (steps requested but none recorded) -> stepsPass false and
  // report.pass false with explicit reason code.
  const missing = buildSampleReport({ ...base, steps: null }, { minFrames: 3, stepsCount: 2 });
  assert.equal(missing.stepsPass, false);
  assert.equal(missing.steps.count, 2);
  assert.equal(missing.pass, false);
  assert.ok(missing.failedChecks.includes('steps-failed'));
  assert.ok(missing.reasons.some((r) => /recorded 0 of 2 requested step/.test(r)));

  // Checkpoints shape: metrics bounded, absent values null.
  const shaped = shapeCheckpoint({
    name: 'hud', path: '/x/out/checkpoints/hud.png', byteLength: 99, via: 'cdp',
    metrics: { frameCount: 7, instanceCount: NaN, drawnGlyphs: 12 },
  });
  assert.deepEqual(shaped.metrics, {
    frameCount: 7, mode: null, instanceCount: null, drawnGlyphs: 12,
    drawnBoxes: null, drawnTextRuns: null, drawCalls: null, textureUploads: null,
    runtimeErrorCount: null, present: false,
  });
});

// ---------------------------------------------------------------------------
// Preset wiring: runner URL -> runner page config -> browser-boot seeding
// ---------------------------------------------------------------------------

test('m921: buildRunnerUrl carries the preset only when non-empty', () => {
  const bare = new URL(buildRunnerUrl('http://127.0.0.1:0', { gameId: 'brick-breaker' }));
  assert.equal(bare.searchParams.get('preset'), null);
  const withPreset = new URL(buildRunnerUrl('http://127.0.0.1:0', {
    gameId: 'brick-breaker',
    storagePreset: { localStorage: { k: 'v' }, sessionStorage: {} },
  }));
  assert.deepEqual(JSON.parse(withPreset.searchParams.get('preset')), {
    localStorage: { k: 'v' }, sessionStorage: {},
  });
  const empty = new URL(buildRunnerUrl('http://127.0.0.1:0', {
    gameId: 'brick-breaker',
    storagePreset: { localStorage: {}, sessionStorage: {} },
  }));
  assert.equal(empty.searchParams.get('preset'), null);
});

test('m921: runner page parses ?preset= into storagePreset and embeds it only when non-empty', () => {
  const cfg = resolveRunnerConfig({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:1',
    query: { preset: JSON.stringify({ localStorage: { a: '1', n: 2 }, sessionStorage: { t: 'x' } }) },
  });
  assert.deepEqual(cfg.storagePreset, { localStorage: { a: '1', n: '2' }, sessionStorage: { t: 'x' } });

  const junk = resolveRunnerConfig({
    gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: { preset: '{oops' },
  });
  assert.deepEqual(junk.storagePreset, { localStorage: {}, sessionStorage: {} });

  const html = renderRunnerPage({
    gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1',
    query: { preset: JSON.stringify({ localStorage: { a: '1' } }) },
  });
  assert.ok(html.includes('"storagePreset":{"localStorage":{"a":"1"}'));
  const bareHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: {} });
  assert.ok(!bareHtml.includes('storagePreset'));
});

test('m921: browser-boot sanitises presets (caps, type coercion) and seeds per-entry best-effort', () => {
  const clean = sanitizeStoragePreset({
    localStorage: { s: 'v', n: 42, b: false, obj: {}, nil: null },
    sessionStorage: 'junk',
  });
  assert.deepEqual(clean, { localStorage: { s: 'v', n: '42', b: 'false' }, sessionStorage: {} });
  assert.deepEqual(sanitizeStoragePreset(null), { localStorage: {}, sessionStorage: {} });
  assert.deepEqual(sanitizeStoragePreset([1, 2]), { localStorage: {}, sessionStorage: {} });

  const many = {};
  for (let i = 0; i < 100; i += 1) many[`k${i}`] = 'v';
  assert.equal(Object.keys(sanitizeStoragePreset({ localStorage: many }).localStorage).length, 64);

  const store = new Map();
  const win = {
    localStorage: {
      setItem(k, v) { if (k === 'bad') throw new Error('quota'); store.set(k, v); },
    },
    sessionStorage: { setItem(k, v) { store.set(`s:${k}`, v); } },
  };
  const applied = applyStoragePresetToVirtualWindow(win, {
    localStorage: { good: '1', bad: '2', also: '3' },
    sessionStorage: { t: 'x' },
  });
  assert.deepEqual(applied, { localStorage: 2, sessionStorage: 1 });
  assert.equal(store.get('good'), '1');
  assert.equal(store.get('also'), '3');
  assert.equal(store.get('s:t'), 'x');
  // Missing stores skip silently.
  assert.deepEqual(applyStoragePresetToVirtualWindow({}, { localStorage: { a: '1' } }), { localStorage: 0, sessionStorage: 0 });
});

// ---------------------------------------------------------------------------
// End-to-end (fake CDP capture): steps run inside captureSampleInChrome
// ---------------------------------------------------------------------------

test('m921: captureSampleInChrome executes steps after ready and before the final screenshot', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const child = createFakeChromeChild();
    const baseFactory = createFakeCdpFactory({});
    // Wrap the shared fake so step expressions get steps-aware replies.
    const stepsCdp = createStepsFakeCdp({
      selectors: { '#play': { x: 100, y: 50, width: 80, height: 40 } },
    });
    const created = [];
    const cdpFactory = (wsUrl, factoryOptions) => {
      const inner = baseFactory(wsUrl, factoryOptions);
      const baseSend = inner.send.bind(inner);
      const send = stepsCdp.send.bind(stepsCdp);
      inner.send = async (method, params = {}, sessionId) => {
        const expr = String(params.expression || '');
        if (method === 'Runtime.evaluate'
          && (expr.startsWith('window.__airSampleStep')
            || expr === STEP_DISPATCH_EXPRESSION
            || expr === STEP_SELECTOR_EXPRESSION
            || expr === STEP_METRICS_EXPRESSION)) {
          return send(method, params, sessionId);
        }
        if (method === 'Runtime.evaluate' && expr.includes('stageBacking')) {
          return {
            result: {
              value: JSON.stringify({
                ok: true, stable: true, polls: 1,
                stageBacking: { width: 800, height: 600, canvasId: 'stage' },
              }),
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          return send(method, params, sessionId);
        }
        return baseSend(method, params, sessionId);
      };
      inner.calls = stepsCdp.calls;
      created.push(inner);
      return inner;
    };
    const outDir = path.join(tmpDir, 'out', 'run');
    const result = await captureSampleInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/runner?game=brick-breaker',
      timeoutMs: 5000,
      outDir,
      steps: [
        { type: 'preset', localStorage: { seeded: 'yes' } },
        { type: 'click', selector: '#play' },
        { type: 'key', action: 'press', key: 'ArrowUp' },
        { type: 'screenshot', name: 'after-click' },
      ],
    }, {
      spawn: () => child,
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    });

    assert.equal(result.stepsPass, true);
    assert.deepEqual(result.steps.map((s) => [s.type, s.ok]), [
      ['preset', true], ['click', true], ['key', true], ['screenshot', true],
    ]);
    assert.equal(result.checkpoints.length, 1);
    assert.ok(fs.existsSync(path.join(outDir, 'checkpoints', 'after-click.png')));
    // Final screenshot still captured after the steps.
    assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
    assert.ok(created.length === 1);
    void created;
  });
});

test('m921: runSample threads steps through effectiveOptions into the report (fake capture)', async () => {
  await withTempDir('air-sample-steps-', async (tmpDir) => {
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const server = createFakeSampleServer({});
    const slot = createFakeSlot();
    let seenUrl = null;
    let seenSteps = null;
    const result = await runSample({
      gameId: 'brick-breaker',
      reportPath,
      stepsJson: JSON.stringify([
        { type: 'preset', localStorage: { seeded: 'yes' } },
        { type: 'wait', ms: 10 },
        { type: 'screenshot', name: 'hud' },
      ]),
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      startServerFn: async () => server,
      acquireBrowserSlot: async () => slot,
      captureFn: async (opts) => {
        seenUrl = new URL(opts.url);
        seenSteps = opts.__sanitizedSteps;
        return {
          chromePath: 'C:/fake/chrome.exe',
          chromeVersion: 'Chrome/159.0',
          sample: makePassingSample(),
          probe: makePassingProbe(),
          screenshotBytes: makePassingScreenshotBytes(),
          consoleMessages: [],
          pageErrors: [],
          timedOut: false,
          steps: [
            shapeStepResult({ index: 0, type: 'preset', ok: true, detail: 'seeded-before-navigation' }),
            shapeStepResult({ index: 1, type: 'wait', ok: true }),
            shapeStepResult({ index: 2, type: 'screenshot', ok: true, checkpointName: 'hud', byteLength: 12 }),
          ],
          checkpoints: [shapeCheckpoint({
            name: 'hud',
            path: path.join(path.dirname(reportPath), 'checkpoints', 'hud.png'),
            byteLength: 12,
            via: 'cdp',
            metrics: { present: true, frameCount: 5 },
          })],
          stepsTimedOut: false,
        };
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(result.report.stepsPass, true);
    assert.equal(result.report.steps.count, 3);
    assert.equal(result.report.checkpoints.length, 1);
    assert.equal(result.report.checkpoints[0].name, 'hud');
    // Preset travelled into the runner URL before navigation.
    assert.deepEqual(JSON.parse(seenUrl.searchParams.get('preset')), {
      localStorage: { seeded: 'yes' }, sessionStorage: {},
    });
    assert.equal(seenSteps.length, 3);
    assert.equal(seenSteps[0].step.type, 'preset');
    const written = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(written.stepsPass, true);
    assert.equal(written.checkpoints[0].metrics.frameCount, 5);
  });
});

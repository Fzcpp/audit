// M978: --steps-file defects found by the M972 real-Chrome survey.
//  (1) A `{type:'screenshot'}` step took 63.4s on a live-animated 3D canvas
//      because the checkpoint reused the stage-stability streak settle; step
//      captures now take a bounded FAST settle (≤2-poll valid-backing probe,
//      optional wall settle) while the main captures keep the legacy settle.
//  (2) `eval` steps ran against the zero-DOM host document
//      (`document.getElementById('tutorial')` returned null/`'{}'`); they now
//      run with `document` bound to the game's virtual document, element
//      results serialise to a summary, and page throws record ok:false.
//
// Pure Node, fake CDP + vm only: no real Chrome is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  captureSampleScreenshot,
  buildFastStageSettleExpression,
  DEFAULT_FAST_STAGE_SETTLE_EXPRESSION,
  DEFAULT_STAGE_SETTLE_EXPRESSION,
} from '../../tools/air-sample-runner/screenshot.mjs';
import {
  boundStepEvalResult,
  executeRunnerSteps,
  formatSampleHelp,
  parseSampleArgs,
  parseStepScreenshotSettleMsArg,
  sanitizeStep,
  sanitizeSteps,
  shapeStepResult,
  STEP_EVAL_WRAPPER_EXPRESSION,
  DEFAULT_STEP_SCREENSHOT_SETTLE_MS,
} from '../../tools/air-sample-runner/run-sample.mjs';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

// ---------------------------------------------------------------------
// (a) Fast step screenshot settle
// ---------------------------------------------------------------------

test('m978: fast probe resolves after ≤2 polls on a constantly-changing (animated) canvas', async () => {
  // A canvas whose backing size flips every read stands in for a live 3D
  // canvas: the legacy streak settle would burn its whole 60-poll budget.
  let flip = false;
  const canvas = {
    id: 'stage',
    get width() { flip = !flip; return flip ? 800 : 801; },
    get height() { flip = !flip; return flip ? 600 : 601; },
    getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }),
  };
  const document = {
    getElementById: (id) => (id === 'stage' ? canvas : null),
    querySelectorAll: (sel) => (sel === 'canvas' ? [canvas] : []),
    querySelector: (sel) => (sel === 'canvas' ? canvas : null),
  };
  const queue = [];
  const requestAnimationFrame = (cb) => { queue.push(cb); return queue.length; };
  let settledValue = null;
  let settled = false;
  const promise = new Function(
    'document', 'requestAnimationFrame',
    `return (${DEFAULT_FAST_STAGE_SETTLE_EXPRESSION});`,
  )(document, requestAnimationFrame);
  promise.then((v) => { settledValue = v; settled = true; });
  let pollsRun = 0;
  for (let i = 0; i < 10 && !settled; i += 1) {
    const cb = queue.shift();
    if (!cb) break;
    pollsRun += 1;
    cb(16 * (i + 1));
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(settled, true, 'fast probe settled without a stability streak');
  assert.ok(pollsRun <= 2, `fast probe ran ${pollsRun} polls (>2)`);
  const parsed = JSON.parse(settledValue);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.stable, true);
  assert.equal(parsed.polls, 1);
  assert.equal(parsed.stageBacking.canvasId, 'stage');
  assert.ok(parsed.stageBacking.width > 0 && parsed.stageBacking.height > 0);
  // The expression source itself is capped at 2 polls by construction.
  assert.ok(DEFAULT_FAST_STAGE_SETTLE_EXPRESSION.includes('polls >= 2'));
  assert.ok(!DEFAULT_FAST_STAGE_SETTLE_EXPRESSION.includes('streak'));
});

test('m978: fast probe with no canvas resolves within 2 polls (capture still proceeds)', async () => {
  const document = {
    getElementById: () => null,
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const queue = [];
  const requestAnimationFrame = (cb) => { queue.push(cb); return queue.length; };
  let settledValue = null;
  let settled = false;
  const promise = new Function(
    'document', 'requestAnimationFrame',
    `return (${DEFAULT_FAST_STAGE_SETTLE_EXPRESSION});`,
  )(document, requestAnimationFrame);
  promise.then((v) => { settledValue = v; settled = true; });
  for (let i = 0; i < 10 && !settled; i += 1) {
    const cb = queue.shift();
    if (!cb) break;
    cb(16 * (i + 1));
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(settled, true);
  const parsed = JSON.parse(settledValue);
  assert.deepEqual(parsed.stageBacking, { width: null, height: null, canvasId: null });
  assert.equal(parsed.stable, false);
  assert.equal(parsed.polls, 2);
});

test('m978: captureSampleScreenshot stepFastSettle skips the streak poll and bounds CDP calls; default keeps legacy settle', async () => {
  function makeCdp() {
    const calls = [];
    return {
      calls,
      async send(method, params = {}, sessionId) {
        calls.push({ method, params, sessionId });
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          if (expr === DEFAULT_STAGE_SETTLE_EXPRESSION) {
            return { result: { value: JSON.stringify({ ok: true, stable: true, polls: 5, stageBacking: { width: 700, height: 525, canvasId: 'stage' } }) } };
          }
          if (expr === DEFAULT_FAST_STAGE_SETTLE_EXPRESSION) {
            return { result: { value: JSON.stringify({ ok: true, stable: true, polls: 1, stageBacking: { width: 800, height: 600, canvasId: 'stage' } }) } };
          }
          return { result: { value: true } };
        }
        if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
        return {};
      },
    };
  }

  const fastCdp = makeCdp();
  const sleeps = [];
  const fast = await captureSampleScreenshot(fastCdp, 's', {
    stepFastSettle: true,
    stepSettleMs: 120,
    sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
  });
  assert.ok(fast.bytes instanceof Uint8Array);
  assert.equal(fast.via, 'cdp');
  assert.equal(fast.stepSettleMs, 120);
  assert.deepEqual(sleeps, [120], 'only the bounded step wall settle slept');
  assert.equal(fast.settleMs, 0);
  const fastExprs = fastCdp.calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params.expression || ''));
  assert.ok(fastExprs.includes(DEFAULT_FAST_STAGE_SETTLE_EXPRESSION), 'fast probe ran');
  assert.ok(!fastExprs.includes(DEFAULT_STAGE_SETTLE_EXPRESSION), 'streak settle probe did NOT run');
  assert.ok(fastCdp.calls.filter((c) => c.method === 'Page.captureScreenshot').length <= 2);
  assert.ok(fastCdp.calls.length <= 4, `bounded calls, got ${fastCdp.calls.length}`);
  assert.deepEqual(fast.stageBacking, { width: 800, height: 600, canvasId: 'stage' });

  // Default (non-step) path unchanged: streak probe runs, stepSettleMs 0.
  const legacyCdp = makeCdp();
  const legacy = await captureSampleScreenshot(legacyCdp, 's');
  assert.ok(legacy.bytes instanceof Uint8Array);
  assert.equal(legacy.stepSettleMs, 0);
  const legacyExprs = legacyCdp.calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params.expression || ''));
  assert.ok(legacyExprs.includes(DEFAULT_STAGE_SETTLE_EXPRESSION), 'legacy streak settle still runs by default');
  assert.ok(!legacyExprs.includes(DEFAULT_FAST_STAGE_SETTLE_EXPRESSION));

  // Junk step wall settle sanitises to 0; out-of-range (>10000) also 0.
  const junkCdp = makeCdp();
  const junkSleeps = [];
  const junk = await captureSampleScreenshot(junkCdp, 's', {
    stepFastSettle: true,
    stepSettleMs: 999999,
    sleep: (ms) => { junkSleeps.push(ms); return Promise.resolve(); },
  });
  assert.equal(junk.stepSettleMs, 0);
  assert.deepEqual(junkSleeps, []);
});

test('m978: screenshot step through executeRunnerSteps uses fast settle, records stepSettleMs, finishes promptly', async () => {
  await withTempDir('air-sample-m978-', async (tmpDir) => {
    const calls = [];
    const cdp = {
      calls,
      async send(method, params = {}, sessionId) {
        calls.push({ method, params, sessionId });
        const expr = String(params.expression || '');
        if (method === 'Runtime.evaluate') {
          if (expr === DEFAULT_STAGE_SETTLE_EXPRESSION) {
            return { result: { value: JSON.stringify({ ok: true, stable: false, polls: 60, stageBacking: { width: 800, height: 600, canvasId: 'stage' } }) } };
          }
          if (expr === DEFAULT_FAST_STAGE_SETTLE_EXPRESSION) {
            return { result: { value: JSON.stringify({ ok: true, stable: true, polls: 1, stageBacking: { width: 800, height: 600, canvasId: 'stage' } }) } };
          }
          if (expr.includes('__airSample')) {
            return { result: { value: JSON.stringify({ present: true, frameCount: 9, mode: 'webgl2-3d' }) } };
          }
          return { result: { value: true } };
        }
        if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
        return {};
      },
    };
    const started = Date.now();
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900,
      outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, [{
      ok: true,
      step: { type: 'screenshot', name: 'animated', rawName: 'animated', settleMs: null },
    }]);
    const elapsed = Date.now() - started;
    assert.equal(out.steps[0].ok, true, JSON.stringify(out.steps[0]));
    assert.equal(out.steps[0].stepSettleMs, DEFAULT_STEP_SCREENSHOT_SETTLE_MS);
    assert.ok(calls.some((c) => String(c.params.expression || '') === DEFAULT_FAST_STAGE_SETTLE_EXPRESSION), 'fast probe ran');
    assert.ok(!calls.some((c) => String(c.params.expression || '') === DEFAULT_STAGE_SETTLE_EXPRESSION), 'streak probe never ran for the step');
    assert.ok(elapsed < 5000, `step finished promptly (${elapsed}ms), no 60s settle poll`);
    assert.ok(fs.existsSync(path.join(tmpDir, 'checkpoints', 'animated.png')));

    // Per-step settleMs overrides the runner-wide default.
    const calls2 = [];
    const cdp2 = {
      calls: calls2,
      async send(method, params = {}, sessionId) {
        calls2.push({ method, params, sessionId });
        const expr = String(params.expression || '');
        if (method === 'Runtime.evaluate') {
          if (expr === DEFAULT_FAST_STAGE_SETTLE_EXPRESSION) {
            return { result: { value: JSON.stringify({ ok: true, stable: true, polls: 1, stageBacking: { width: 800, height: 600, canvasId: 'stage' } }) } };
          }
          if (expr.includes('__airSample')) {
            return { result: { value: JSON.stringify({ present: true, frameCount: 1 }) } };
          }
          return { result: { value: true } };
        }
        if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
        return {};
      },
    };
    const sleeps2 = [];
    const out2 = await executeRunnerSteps({
      cdp: cdp2, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      stepScreenshotSettleMs: 999,
      sleep: (ms) => { sleeps2.push(ms); return Promise.resolve(); },
    }, [{
      ok: true,
      step: { type: 'screenshot', name: 'override', rawName: 'override', settleMs: 7 },
    }]);
    assert.equal(out2.steps[0].ok, true);
    assert.equal(out2.steps[0].stepSettleMs, 7);
    assert.deepEqual(sleeps2, [7], 'per-step settleMs slept exactly once (fast probe + frames need no sleep)');

    // Runner-wide flag when set.
    const cdp3 = {
      async send(method, params = {}) {
        const expr = String(params.expression || '');
        if (method === 'Runtime.evaluate') {
          if (expr === DEFAULT_FAST_STAGE_SETTLE_EXPRESSION) {
            return { result: { value: JSON.stringify({ ok: true, stable: true, polls: 1, stageBacking: { width: 800, height: 600, canvasId: 'stage' } }) } };
          }
          if (expr.includes('__airSample')) {
            return { result: { value: JSON.stringify({ present: true, frameCount: 1 }) } };
          }
          return { result: { value: true } };
        }
        if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
        return {};
      },
    };
    const sleeps3 = [];
    const out3 = await executeRunnerSteps({
      cdp: cdp3, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      stepScreenshotSettleMs: 250,
      sleep: (ms) => { sleeps3.push(ms); return Promise.resolve(); },
    }, [{
      ok: true,
      step: { type: 'screenshot', name: 'flagged', rawName: 'flagged', settleMs: null },
    }]);
    assert.equal(out3.steps[0].stepSettleMs, 250);
    assert.deepEqual(sleeps3, [250]);
  });
});

test('m978: sanitizeStep screenshot settleMs clamps to [0,10000] and defaults null', () => {
  assert.equal(sanitizeStep({ type: 'screenshot', name: 'a' }, 0).step.settleMs, null);
  assert.equal(sanitizeStep({ type: 'screenshot', name: 'a', settleMs: 250 }, 0).step.settleMs, 250);
  assert.equal(sanitizeStep({ type: 'screenshot', name: 'a', settleMs: 999999 }, 0).step.settleMs, 10000);
  assert.equal(sanitizeStep({ type: 'screenshot', name: 'a', settleMs: -5 }, 0).step.settleMs, 0);
  assert.equal(sanitizeStep({ type: 'screenshot', name: 'a', settleMs: NaN }, 0).step.settleMs, null);
});

test('m978: --step-screenshot-settle-ms CLI parses [0,10000], refuses junk, help documents it; shapeStepResult carries stepSettleMs additively', () => {
  assert.equal(parseSampleArgs(['--step-screenshot-settle-ms', '0']).stepScreenshotSettleMs, 0);
  assert.equal(parseSampleArgs(['--step-screenshot-settle-ms', '50']).stepScreenshotSettleMs, 50);
  assert.equal(parseSampleArgs(['--step-screenshot-settle-ms', '10000']).stepScreenshotSettleMs, 10000);
  assert.throws(() => parseSampleArgs(['--step-screenshot-settle-ms']), /missing value/);
  assert.throws(() => parseSampleArgs(['--step-screenshot-settle-ms', 'abc']), /--step-screenshot-settle-ms/);
  assert.throws(() => parseSampleArgs(['--step-screenshot-settle-ms', '-1']), /--step-screenshot-settle-ms/);
  assert.throws(() => parseSampleArgs(['--step-screenshot-settle-ms', '10001']), /--step-screenshot-settle-ms/);
  assert.equal(parseStepScreenshotSettleMsArg('25'), 25);
  assert.ok(formatSampleHelp().includes('--step-screenshot-settle-ms'));
  assert.ok(formatSampleHelp().includes('50'));
  // Additive shaping: absent for other steps, present+rounded for screenshot.
  const waitShape = shapeStepResult({ index: 0, type: 'wait', ok: true });
  assert.equal('stepSettleMs' in waitShape, false);
  const shotShape = shapeStepResult({ index: 1, type: 'screenshot', ok: true, stepSettleMs: 49.6 });
  assert.equal(shotShape.stepSettleMs, 50);
});

// ---------------------------------------------------------------------
// (b) eval game-document binding
// ---------------------------------------------------------------------

function makeVmWorld() {
  const tutorialEl = {
    tagName: 'DIV',
    id: 'tutorial',
    nodeType: 1,
    textContent: 'Tap to start!',
    className: 'tutorial-box',
  };
  const gameDocument = {
    getElementById: (id) => (id === 'tutorial' ? tutorialEl : null),
    querySelector: (sel) => (sel === '#tutorial' ? tutorialEl : null),
  };
  const gameWindow = { document: gameDocument };
  const hostDocument = {
    getElementById: () => null,
    querySelector: () => null,
  };
  const sandbox = {
    console,
    JSON,
    Promise,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = {
    document: hostDocument,
    __airSampleBoot: { window: gameWindow },
    __airSample: { mode: 'host-marker' },
  };
  sandbox.globalThis = sandbox.window;
  vm.createContext(sandbox);
  return { sandbox, gameDocument, hostDocument, gameWindow, tutorialEl, tutorialText: 'Tap to start!' };
}

// Run the wrapper in the vm and return the resolved value. The wrapper's
// IIFE is async, so `vm.runInContext` hands back a promise value; awaiting
// it yields the plain result the CDP awaitPromise layer would deliver.
// Code evaluated inside a vm context compiles with the context's own
// intrinsics, so the wrapper's inner `new Function` runs in the vm realm
// exactly like Chrome's page realm — faithful end-to-end.
async function runEvalWrapper(world, expr) {
  world.sandbox.window.__airSampleStepEvalExpr = expr;
  const value = await vm.runInContext(STEP_EVAL_WRAPPER_EXPRESSION, world.sandbox, { timeout: 2000 });
  // CDP returnByValue JSON-round-trips the resolved value across the wire;
  // mirror that here so vm-realm objects compare deep-equal in this realm.
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

test("m978: eval wrapper binds document to the game virtual document (getElementById('tutorial') hits boot doc)", async () => {
  const world = makeVmWorld();
  // Host document would return null for #tutorial; the game document knows it.
  assert.equal(world.hostDocument.getElementById('tutorial'), null);
  const el = await runEvalWrapper(world, "document.getElementById('tutorial')");
  assert.deepEqual(el, {
    __airElementSummary: true,
    tagName: 'DIV',
    id: 'tutorial',
    textContent: 'Tap to start!',
    className: 'tutorial-box',
  });
  const text = await runEvalWrapper(world, "document.getElementById('tutorial')?.textContent");
  assert.equal(text, 'Tap to start!');
  const viaQuery = await runEvalWrapper(world, "document.querySelector('#tutorial')?.id");
  assert.equal(viaQuery, 'tutorial');
});

test('m978: eval wrapper keeps host window reachable and exposes boot/gameWindow/win aliases', async () => {
  const world = makeVmWorld();
  // Host `window` unchanged: host __airSample still reads correctly.
  const mode = await runEvalWrapper(world, "window.__airSample.mode");
  assert.equal(mode, 'host-marker');
  // boot / gameWindow / win aliases resolve to the boot virtual window.
  const sameWin = await runEvalWrapper(world, "win === gameWindow && boot.window === gameWindow");
  assert.equal(sameWin, true);
  const docViaWin = await runEvalWrapper(world, "gameWindow.document.getElementById('tutorial')?.textContent");
  assert.equal(docViaWin, 'Tap to start!');
  const docViaBoot = await runEvalWrapper(world, "boot.window.document.querySelector('#tutorial')?.tagName");
  assert.equal(docViaBoot, 'DIV');
});

test('m978: eval wrapper summarises element results in-page (never "{}") and passes primitives/objects through', async () => {
  const world = makeVmWorld();
  const el = await runEvalWrapper(world, "document.getElementById('tutorial')");
  assert.notEqual(JSON.stringify(el), '{}');
  assert.equal(el.__airElementSummary, true);
  const num = await runEvalWrapper(world, '1 + 1');
  assert.equal(num, 2);
  const obj = await runEvalWrapper(world, '({ a: 1 })');
  assert.deepEqual(obj, { a: 1 });
  const undef = await runEvalWrapper(world, 'undefined');
  assert.equal(undef, null);
  const list = await runEvalWrapper(world, "[document.getElementById('tutorial')]");
  assert.equal(list.__airElementArray, true);
  assert.equal(list.elements[0].id, 'tutorial');
});

test('m978: eval wrapper records page throws as __airEvalError (never crashes the wrapper)', async () => {
  const world = makeVmWorld();
  const boom = await runEvalWrapper(world, "(() => { throw new Error('BOOM'); })()");
  assert.equal(boom.__airEvalError, true);
  assert.match(boom.error, /BOOM/);
  // Syntax error in the user expression is also a clean record.
  const syntax = await runEvalWrapper(world, '1 +');
  assert.equal(syntax.__airEvalError, true);
  assert.equal(typeof syntax.error, 'string');
});

// vm-based fake CDP: actually runs the wrapper expression in a vm world so
// the steps engine's eval path is exercised end-to-end (staging + wrapper +
// awaitPromise semantics simulated by awaiting the vm promise).
function makeVmCdp(world) {
  const calls = [];
  return {
    calls,
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate') {
        if (expr.startsWith('window.__airSampleStepEvalExpr = ')) {
          const literal = expr.slice('window.__airSampleStepEvalExpr = '.length).replace(/;$/, '');
          world.sandbox.window.__airSampleStepEvalExpr = JSON.parse(literal);
          return { result: { value: undefined } };
        }
        if (expr === STEP_EVAL_WRAPPER_EXPRESSION) {
          const value = await vm.runInContext(expr, world.sandbox, { timeout: 2000 });
          // CDP returnByValue crosses JSON; round-trip so the engine sees
          // this realm's plain objects exactly as over the wire.
          return { result: { value: value === undefined ? value : JSON.parse(JSON.stringify(value)) } };
        }
        return { result: { value: null } };
      }
      return {};
    },
  };
}

test('m978: executeRunnerSteps eval queries the boot virtual document and serialises the element summary', async () => {
  await withTempDir('air-sample-m978-', async (tmpDir) => {
    const world = makeVmWorld();
    const cdp = makeVmCdp(world);
    const out = await executeRunnerSteps({
      cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([
      { type: 'eval', expr: "document.getElementById('tutorial')" },
      { type: 'eval', expr: "document.getElementById('tutorial').textContent" },
      { type: 'eval', expr: "(() => { throw new Error('eval-boom'); })()" },
      { type: 'eval', expr: '1 + 1' },
      { type: 'eval', expr: "window.__airSample.mode" },
    ]));
    assert.equal(out.steps[0].ok, true, JSON.stringify(out.steps[0]));
    assert.notEqual(out.steps[0].result, '{}');
    assert.match(out.steps[0].result, /tutorial/);
    assert.match(out.steps[0].result, /Tap to start!/);
    assert.equal(out.steps[1].ok, true);
    assert.equal(out.steps[1].result, 'Tap to start!');
    assert.equal(out.steps[2].ok, false);
    assert.match(out.steps[2].error, /eval-boom/);
    assert.equal(out.steps[3].ok, true);
    assert.equal(out.steps[3].result, '2');
    assert.equal(out.steps[4].ok, true);
    assert.equal(out.steps[4].result, 'host-marker');
    // Staging happened for every eval step.
    const staged = cdp.calls.filter((c) => String(c.params.expression || '').startsWith('window.__airSampleStepEvalExpr = '));
    assert.equal(staged.length, 5);
  });
});

test("m978: boundStepEvalResult summarises element-like stubs and in-page summaries, never '{}'", () => {
  const stubEl = { tagName: 'SECTION', id: 'hud', textContent: 'Score 3', className: 'hud big', nodeType: 1 };
  const bounded = boundStepEvalResult(stubEl);
  assert.notEqual(bounded, '{}');
  assert.match(bounded, /SECTION/);
  assert.match(bounded, /Score 3/);
  const summary = { __airElementSummary: true, tagName: 'DIV', id: 'x', textContent: 'hi', className: 'c' };
  assert.match(boundStepEvalResult(summary), /"id":"x"/);
  // Primitives / plain objects keep the M921 behaviour.
  assert.equal(boundStepEvalResult('abc'), 'abc');
  assert.equal(boundStepEvalResult(2), '2');
  assert.equal(boundStepEvalResult({ a: 1 }), '{"a":1}');
  assert.equal(boundStepEvalResult(null), 'null');
  assert.equal(boundStepEvalResult(undefined), null);
});

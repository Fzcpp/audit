// M1253: step-assertions — pure generator helpers for compact
// rect/visibility/mode checks (pollUntilStep / buttonRectCheckExpr /
// bootSummaryExpr / airLayoutTextOverflowExpr).
//
// Runner contract verified against tools/air-sample-runner/run-sample.mjs:
// step discriminators are `type` (wait/click/pointer/key/wheel/screenshot/
// eval/preset/advance), NOT `op`. Eval steps carry the JS source in `expr`
// ({type:'eval', expr}); wait steps carry {type:'wait', ms} clamped to
// STEP_WAIT_MAX_MS=120000. Eval results are capped at
// STEP_EVAL_RESULT_CAP=2000 chars, so the JSON these expressions return
// must stay <1700 chars (margin) even on pathological DOMs.
//
// Pure Node, vm + mock document/window only: no real Chrome is launched.
// Generated expressions are executed the way the runner's eval wrapper does
// it — via `new Function('boot','document','gameWindow','win',
// 'getComputedStyle', 'return (' + expr + ')')` — with `window` left as the
// host globalThis, so the expressions must be self-contained IIFE-safe and
// must never throw on missing DOM (they degrade to compact error codes).
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  STEP_WAIT_MAX_MS,
  STEP_EVAL_RESULT_CAP,
  sanitizeStep,
  sanitizeSteps,
  STEPS_MAX_COUNT,
  loadStepsSource,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  pollUntilStep,
  buttonRectCheckExpr,
  bootSummaryExpr,
  airLayoutTextOverflowExpr,
  buttonRectLegend,
  STEP_ASSERTION_RESULT_CAP,
  POLL_UNTIL_DEFAULT_TIMEOUT_MS,
  POLL_UNTIL_DEFAULT_INTERVAL_MS,
  POLL_UNTIL_MAX_TIMEOUT_MS,
  POLL_UNTIL_MAX_STEPS,
  POLL_UNTIL_MAX_POLLS,
  BUTTON_RECT_MAX_SELECTORS,
} from '../../tools/air-sample-runner/step-assertions.mjs';

// ---------------------------------------------------------------------------
// Self-contained vm harness (no shared fixtures touched)
// ---------------------------------------------------------------------------

function makeEl({ tagName = 'DIV', id = '', className = '', textContent = '',
  rect = null, clientWidth = 0, clientHeight = 0, scrollWidth = 0, scrollHeight = 0,
  display = '', computedDisplay = null, children = [], parent = null, throwOnRect = false } = {}) {
  const el = {
    tagName, id, className, textContent,
    nodeType: 1,
    clientWidth, clientHeight, scrollWidth, scrollHeight,
    children, parentElement: parent,
    classList: String(className).split(/\s+/).filter(Boolean),
    style: {},
    getBoundingClientRect() {
      if (throwOnRect) throw new Error('rect-boom');
      if (rect) return { ...rect };
      return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    },
  };
  // parentElement must reflect the supplied parent, not a stale field.
  el.parentElement = parent;
  for (const c of children) c.parentElement = el;
  return el;
}

function makeDoc({ bySelector = new Map(), all = [], documentElement = null, querySelectorAllImpl = null } = {}) {
  const docEl = documentElement || makeEl({ tagName: 'HTML', className: 'in-game' });
  return {
    documentElement: docEl,
    querySelector(sel) {
      if (bySelector.has(sel)) return bySelector.get(sel);
      if (typeof sel === 'string' && sel.startsWith('#')) {
        const id = sel.slice(1);
        return all.find((e) => e && e.id === id) || null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (querySelectorAllImpl) return querySelectorAllImpl(sel);
      return all.slice();
    },
    getElementById(id) { return all.find((e) => e && e.id === id) || null; },
  };
}

function makeWorld({ doc, boot = null, sample = undefined, hostDoc = null } = {}) {
  const gameWindow = { document: doc };
  const host = {
    document: hostDoc || makeDoc({ documentElement: makeEl({ tagName: 'HTML' }) }),
    __airSampleBoot: boot,
  };
  if (sample !== undefined) host.__airSample = sample;
  const sandbox = { console, JSON, Promise, setTimeout, clearTimeout, Math, Number, String, Array, Object };
  sandbox.window = host;
  sandbox.globalThis = host;
  // The generated expressions may reference bare `document`/`boot`/...
  // inside the wrapper Function; `window` must stay the host object.
  vm.createContext(sandbox);
  return { sandbox, host, gameWindow, doc };
}

/**
 * Execute a generated expression string the way run-sample's eval wrapper
 * does: `new Function(boot, document, gameWindow, win, getComputedStyle,
 * 'return (' + expr + ')')` with window = host globalThis. Returns the raw
 * value (the expressions JSON-stringify themselves, like STEP selectivity
 * probes do, so the runner's boundStepEvalResult cap sees a short string).
 */
function runExpr(world, expr) {
  const { sandbox, host, gameWindow, doc } = world;
  const boot = host.__airSampleBoot || null;
  const fn = new Function(
    'boot', 'document', 'gameWindow', 'win', 'getComputedStyle', 'window',
    `return (${expr}\n);`,
  );
  const getComputedStyle = (el) => ({ display: (el && el.__computedDisplay) || '' });
  const value = fn(boot, doc, gameWindow, gameWindow, getComputedStyle, sandbox.window);
  return value;
}

function parsed(world, expr) {
  const raw = runExpr(world, expr);
  assert.equal(typeof raw, 'string', 'generated expr must return a JSON string');
  assert.ok(raw.length <= STEP_ASSERTION_RESULT_CAP, `result length ${raw.length} exceeds ${STEP_ASSERTION_RESULT_CAP}`);
  assert.ok(raw.length < STEP_EVAL_RESULT_CAP, 'must stay under STEP_EVAL_RESULT_CAP');
  return JSON.parse(raw);
}

// ---------------------------------------------------------------------------
// pollUntilStep: ordered wait/eval steps in the real run-sample schema
// ---------------------------------------------------------------------------

test('m1253 pollUntil: returns wait/eval steps (type, not op) matching sanitizeStep schema', () => {
  const steps = pollUntilStep('document.documentElement.classList.contains("in-game")');
  assert.ok(Array.isArray(steps), 'pollUntilStep returns an ordered steps array');
  assert.ok(steps.length >= 2, 'at least one wait+eval pair');
  for (const s of steps) {
    assert.equal(s.op, undefined, 'runner discriminator is `type`, not `op`');
    assert.ok(['wait', 'eval'].includes(s.type), `unexpected step type ${s.type}`);
  }
  // Every returned step must survive the real runner sanitiser unchanged in
  // kind and timing (ms/expr fields preserved).
  const sanitized = sanitizeSteps(steps);
  assert.ok(sanitized.every((e) => e.ok), JSON.stringify(sanitized));
  assert.deepEqual(sanitized.map((e) => e.step.type), steps.map((s) => s.type));
  const waits = sanitized.filter((e) => e.step.type === 'wait');
  assert.ok(waits.length >= 1);
  for (const w of waits) {
    assert.ok(w.step.ms > 0 && w.step.ms <= STEP_WAIT_MAX_MS, `wait ms ${w.step.ms} within runner clamp`);
  }
  // First poll is immediate-ish: an initial wait of one interval before the
  // first eval is acceptable only if bounded by intervalMs (the boxhead
  // GLB-load bug was a fixed 3s wait — polling must check early).
  const firstEval = sanitized.find((e) => e.step.type === 'eval');
  assert.ok(firstEval, 'contains an eval poll');
  assert.match(firstEval.step.expr, /in-game/);
});

test('m1253 pollUntil: defaults bound total wait to 15000ms at 200ms interval; label rides in expr', () => {
  assert.equal(POLL_UNTIL_DEFAULT_TIMEOUT_MS, 15000);
  assert.equal(POLL_UNTIL_DEFAULT_INTERVAL_MS, 200);
  const steps = pollUntilStep('document.documentElement.classList.contains("in-game") && !document.documentElement.classList.contains("loading")', { label: 'boxhead-in-game' });
  const sanitized = sanitizeSteps(steps);
  assert.ok(sanitized.every((e) => e.ok));
  const totalWait = sanitized.filter((e) => e.step.type === 'wait').reduce((a, e) => a + e.step.ms, 0);
  assert.ok(totalWait <= 15000, `total scheduled wait ${totalWait} exceeds timeoutMs 15000`);
  assert.ok(totalWait > 0);
  // Each individual wait equals the interval (no giant fixed sleep).
  for (const e of sanitized.filter((x) => x.step.type === 'wait')) {
    assert.equal(e.step.ms, 200);
  }
  // Label is embedded (bounded) so stepsPass failures are attributable.
  const joined = steps.map((s) => s.expr || '').join('\n');
  assert.match(joined, /boxhead-in-game/);
});

test('m1253 pollUntil: custom timeout/interval, capped at STEP_WAIT_MAX_MS and timeoutMs', () => {
  const steps = pollUntilStep('true', { timeoutMs: 1000, intervalMs: 100 });
  const sanitized = sanitizeSteps(steps);
  assert.ok(sanitized.every((e) => e.ok));
  const totalWait = sanitized.filter((e) => e.step.type === 'wait').reduce((a, e) => a + e.step.ms, 0);
  assert.ok(totalWait <= 1000, `total ${totalWait} > 1000`);
  assert.ok(totalWait >= 900, `total ${totalWait} should cover the budget (ceil polls)`);
  for (const e of sanitized.filter((x) => x.step.type === 'wait')) assert.equal(e.step.ms, 100);

  // Absurd requests clamp instead of exceeding the runner's per-step wait cap.
  const huge = pollUntilStep('true', { timeoutMs: 10 ** 9, intervalMs: 10 ** 9 });
  const hugeSan = sanitizeSteps(huge);
  assert.ok(hugeSan.every((e) => e.ok));
  for (const e of hugeSan.filter((x) => x.step.type === 'wait')) {
    assert.ok(e.step.ms <= STEP_WAIT_MAX_MS, `wait ${e.step.ms} exceeds STEP_WAIT_MAX_MS`);
    assert.ok(e.step.ms <= POLL_UNTIL_MAX_TIMEOUT_MS);
  }
  // Junk options fall back to defaults without throwing.
  for (const bad of [{ timeoutMs: -1, intervalMs: 0 }, { timeoutMs: NaN, intervalMs: 'soon' }, null, undefined, 42]) {
    const s = pollUntilStep('true', bad);
    assert.ok(Array.isArray(s) && s.length >= 2, JSON.stringify(bad));
    assert.ok(sanitizeSteps(s).every((e) => e.ok));
  }
});

test('m1253 pollUntil: empty/non-string expression yields a harmless false poll (never a throwing step)', () => {
  for (const bad of ['', null, undefined, 42, {}]) {
    const steps = pollUntilStep(bad);
    assert.ok(Array.isArray(steps));
    const sanitized = sanitizeSteps(steps);
    assert.ok(sanitized.every((e) => e.ok), `bad expr ${String(bad)} sanitises ok`);
    const evals = sanitized.filter((e) => e.step.type === 'eval');
    assert.ok(evals.length >= 1);
    for (const e of evals) assert.ok(e.step.expr.length > 0);
  }
});

test('m1253 pollUntil: eval expr is self-contained and never throws on missing DOM (vm)', () => {
  // Document element missing entirely — the poll must degrade to a compact
  // falsy/error value, not throw across the CDP boundary.
  const doc = makeDoc({});
  doc.documentElement = null;
  const world = makeWorld({ doc });
  const steps = pollUntilStep('document.documentElement.classList.contains("in-game")');
  const evalStep = steps.find((s) => s.type === 'eval');
  // The poll expression itself (as a JS expression) evaluates without throwing.
  const value = runExpr(world, evalStep.expr);
  // Runner accepts boolean/string/number/object; our poll returns a compact
  // JSON string whose parsed form signals not-yet / error.
  assert.ok(typeof value === 'string' || typeof value === 'boolean');
  if (typeof value === 'string') {
    assert.ok(value.length <= STEP_ASSERTION_RESULT_CAP);
    assert.doesNotThrow(() => JSON.parse(value));
  }
});

// ---------------------------------------------------------------------------
// buttonRectCheckExpr: compact {"b":[[x,y,w,h,disp],...]} under the cap
// ---------------------------------------------------------------------------

test('m1253 rects: zero-size clash #start-battle bug — expr reports 0-size + display, rounds to ints', () => {
  const startBtn = makeEl({
    id: 'start-battle', tagName: 'BUTTON',
    rect: { x: 10.6, y: 20.4, left: 10.6, top: 20.4, right: 10.6, bottom: 20.4, width: 0, height: 0 },
    clientWidth: 0, clientHeight: 0,
  });
  startBtn.__computedDisplay = 'none';
  const playBtn = makeEl({
    id: 'play', tagName: 'BUTTON',
    rect: { x: 100.2, y: 50.8, left: 100.2, top: 50.8, right: 220.7, bottom: 90.3, width: 120.5, height: 39.5 },
    clientWidth: 121, clientHeight: 40,
  });
  playBtn.__computedDisplay = 'block';
  const doc = makeDoc({ bySelector: new Map([['#start-battle', startBtn], ['#play', playBtn]]) });
  const world = makeWorld({ doc });
  const out = parsed(world, buttonRectCheckExpr(['#start-battle', '#play']));
  // Fixed short key, array rows [x,y,w,h,disp] in selector order.
  assert.deepEqual(Object.keys(out), ['b']);
  assert.equal(out.b.length, 2);
  // Zero-size bug is visible: w/h 0 and display "none".
  assert.deepEqual(out.b[0], [11, 20, 0, 0, 'none']);
  // Fractional coords rounded to ints.
  assert.deepEqual(out.b[1], [100, 51, 121, 40, 'block']);
  for (const row of out.b) {
    for (let i = 0; i < 4; i += 1) assert.ok(Number.isInteger(row[i]), `row coord ${row[i]} not int`);
  }
});

test('m1253 rects: missing element and throwing rect degrade to compact rows (never throw)', () => {
  const boom = makeEl({ id: 'boom', throwOnRect: true, clientWidth: 5, clientHeight: 6 });
  const doc = makeDoc({ bySelector: new Map([['#boom', boom]]) });
  const world = makeWorld({ doc });
  const out = parsed(world, buttonRectCheckExpr(['#missing', '#boom']));
  assert.equal(out.b.length, 2);
  // Missing -> null-ish compact placeholder row (documented shape).
  assert.ok(Array.isArray(out.b[0]));
  assert.equal(out.b[0][2], 0);
  assert.equal(out.b[0][3], 0);
  // Throwing rect falls back to clientWidth/Height instead of throwing.
  assert.ok(out.b[1][2] >= 0 && out.b[1][3] >= 0);
});

test('m1253 rects: 20 long selectors with large rects stay <1700 chars; legend maps b0.. tags', () => {
  const selectors = [];
  const bySelector = new Map();
  for (let i = 0; i < 20; i += 1) {
    const sel = `#${'a'.repeat(60)}-${i}-very-long-selector-name-for-button-${i}`;
    selectors.push(sel);
    bySelector.set(sel, makeEl({
      id: `btn${i}`,
      rect: { x: 12345.6, y: 9876.4, left: 12345.6, top: 9876.4, right: 99999.9, bottom: 88888.8, width: 87654.3, height: 79012.9 },
      clientWidth: 87654, clientHeight: 79013,
    }));
  }
  assert.equal(BUTTON_RECT_MAX_SELECTORS, 20);
  const doc = makeDoc({ bySelector });
  const world = makeWorld({ doc });
  const expr = buttonRectCheckExpr(selectors);
  const raw = runExpr(world, expr);
  assert.equal(typeof raw, 'string');
  assert.ok(raw.length < 1700, `JSON result ${raw.length} chars must stay <1700`);
  assert.ok(raw.length <= STEP_ASSERTION_RESULT_CAP);
  const out = JSON.parse(raw);
  assert.equal(out.b.length, 20);
  // Legend is emitted separately (Node-side), never inside the capped JSON:
  // b0,b1,... tags in input order, truncated selector keys.
  const legend = buttonRectLegend(selectors);
  assert.equal(legend.length, 20);
  assert.equal(legend[0].tag, 'b0');
  assert.equal(legend[19].tag, 'b19');
  assert.equal(legend[0].selector, selectors[0]);
  assert.ok(!raw.includes('a'.repeat(20)), 'raw selector text must not leak into the capped result');
});

test('m1253 rects: >20 selectors truncate to 20 rows; junk input yields empty-but-valid JSON', () => {
  const selectors = Array.from({ length: 30 }, (_, i) => `#sel-${i}`);
  const doc = makeDoc({});
  const world = makeWorld({ doc });
  const out = parsed(world, buttonRectCheckExpr(selectors));
  assert.equal(out.b.length, 20);
  assert.equal(buttonRectLegend(selectors).length, 20);
  assert.deepEqual(parsed(world, buttonRectCheckExpr([])), { b: [] });
  assert.deepEqual(parsed(world, buttonRectCheckExpr(null)), { b: [] });
  assert.deepEqual(parsed(world, buttonRectCheckExpr('#not-an-array')), { b: [] });
  // Non-string entries are skipped/coerced without throwing.
  const mixed = parsed(world, buttonRectCheckExpr(['#a', 42, null, '#b']));
  assert.ok(Array.isArray(mixed.b));
  assert.ok(mixed.b.length <= 20);
});

// ---------------------------------------------------------------------------
// bootSummaryExpr: compact diagnostics (mode, errors, webgl2 frames, classes)
// ---------------------------------------------------------------------------

test('m1253 boot: reads __airSampleBoot diagnostics mode/errors/frames + documentElement classes compactly', () => {
  const docEl = makeEl({ tagName: 'HTML', className: 'in-game ready' });
  const doc = makeDoc({ documentElement: docEl });
  const boot = {
    mode: 'webgl2-3d',
    getDiagnostics() {
      return {
        mode: 'webgl2-3d',
        errors: [{ message: 'x' }, { message: 'y' }],
        frames: { renderedFrames: 42, sharedGlFrames: 42, sharedGlPresentedFrames: 40 },
      };
    },
  };
  const world = makeWorld({ doc, boot });
  const out = parsed(world, bootSummaryExpr());
  // Compact short keys; values come from real diagnostics, never fabricated.
  assert.equal(out.m, 'webgl2-3d');
  assert.equal(out.e, 2);
  assert.equal(out.f, 42);
  assert.deepEqual(out.c, ['in-game', 'ready']);
});

test('m1253 boot: missing boot/diagnostics degrade to nulls (never fabricated zeros/throws)', () => {
  const doc = makeDoc({});
  doc.documentElement.classList = ['loading'];
  const world = makeWorld({ doc, boot: null });
  const out = parsed(world, bootSummaryExpr());
  assert.equal(out.m, null);
  assert.equal(out.e, null);
  assert.equal(out.f, null);
  assert.deepEqual(out.c, ['loading']);

  // Throwing getDiagnostics must not throw across the boundary.
  const boot2 = { getDiagnostics() { throw new Error('diag-boom'); } };
  const world2 = makeWorld({ doc, boot: boot2 });
  const out2 = parsed(world2, bootSummaryExpr());
  assert.equal(out2.m, null);
  assert.equal(out2.e, null);
});

test('m1253 boot: pathological classList stays <1700 chars (classes truncated)', () => {
  const docEl = makeEl({ tagName: 'HTML' });
  docEl.classList = Array.from({ length: 500 }, (_, i) => `class-number-${i}-${'z'.repeat(40)}`);
  const doc = makeDoc({ documentElement: docEl });
  const world = makeWorld({ doc, boot: null });
  const raw = runExpr(world, bootSummaryExpr());
  assert.ok(typeof raw === 'string' && raw.length < 1700, `boot summary ${raw.length} chars`);
  const out = JSON.parse(raw);
  assert.ok(Array.isArray(out.c));
  assert.ok(out.c.length < 500, 'class list truncated to a bounded prefix');
});

// ---------------------------------------------------------------------------
// airLayoutTextOverflowExpr: compact overflow rows
// ---------------------------------------------------------------------------

test('m1253 overflow: flags scrollWidth>clientWidth and bbox-exceeds-parent text elements', () => {
  const parent = makeEl({
    id: 'panel', tagName: 'SECTION',
    rect: { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 50, width: 100, height: 50 },
    clientWidth: 100, clientHeight: 50,
  });
  const wide = makeEl({
    id: 'wide-label', tagName: 'SPAN', textContent: 'overflow text here',
    rect: { x: 0, y: 0, left: 0, top: 0, right: 180, bottom: 20, width: 180, height: 20 },
    clientWidth: 60, clientHeight: 20, scrollWidth: 180, scrollHeight: 20,
    parent,
  });
  const ok = makeEl({
    id: 'ok-label', tagName: 'SPAN', textContent: 'fits',
    rect: { x: 0, y: 30, left: 0, top: 30, right: 40, bottom: 50, width: 40, height: 20 },
    clientWidth: 40, clientHeight: 20, scrollWidth: 40, scrollHeight: 20,
    parent,
  });
  // Wire children so the element-scope child walk can reach descendants.
  parent.children = [wide, ok];
  const doc = makeDoc({ all: [parent, wide, ok], bySelector: new Map([['#panel', parent]]) });
  const world = makeWorld({ doc });
  const out = parsed(world, airLayoutTextOverflowExpr('#panel'));
  assert.ok(Array.isArray(out), JSON.stringify(out));
  const ids = out.map((r) => (Array.isArray(r) ? r[0] : r.id || r.t));
  assert.ok(ids.includes('wide-label'), `wide flagged: ${JSON.stringify(out)}`);
  assert.ok(!ids.includes('ok-label'), `fitting element not flagged: ${JSON.stringify(out)}`);
  // Compact rows: short strings/ints, no prose.
  for (const row of out) {
    assert.ok(Array.isArray(row) || (row && typeof row === 'object'));
  }
});

test('m1253 overflow: missing container degrades to compact error code; 2000 elements stay <1700', () => {
  const doc = makeDoc({ all: [] });
  const world = makeWorld({ doc });
  const missing = parsed(world, airLayoutTextOverflowExpr('#nope'));
  // Either an empty array or a one-element error marker — never a throw.
  assert.ok(Array.isArray(missing));
  assert.ok(missing.length <= 1);

  // Pathological DOM: 2000 overflowing text elements under one container.
  const parent = makeEl({
    id: 'big', tagName: 'DIV',
    rect: { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    clientWidth: 100, clientHeight: 100,
  });
  const all = [parent];
  for (let i = 0; i < 2000; i += 1) {
    all.push(makeEl({
      id: 'el-' + i + '-' + 'q'.repeat(30), tagName: 'SPAN', textContent: 'text ' + i,
      rect: { x: 0, y: 0, left: 0, top: 0, right: 9999, bottom: 10, width: 9999, height: 10 },
      clientWidth: 10, clientHeight: 10, scrollWidth: 9999, scrollHeight: 10,
      parent,
    }));
  }
  const bigDoc = makeDoc({ all, bySelector: new Map([['#big', parent]]) });
  const bigWorld = makeWorld({ doc: bigDoc });
  const raw = runExpr(bigWorld, airLayoutTextOverflowExpr('#big'));
  assert.ok(typeof raw === 'string');
  assert.ok(raw.length < 1700, `overflow result ${raw.length} chars must stay <1700 on 2000 elements`);
  assert.ok(raw.length <= STEP_ASSERTION_RESULT_CAP);
  assert.doesNotThrow(() => JSON.parse(raw));
});

test('m1253 overflow: default/no-arg scans document text elements without throwing', () => {
  const parent = makeEl({ id: 'root', rect: { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }, clientWidth: 100, clientHeight: 100 });
  const wide = makeEl({
    id: 'w', tagName: 'P', textContent: 'too wide',
    rect: { x: 0, y: 0, left: 0, top: 0, right: 500, bottom: 10, width: 500, height: 10 },
    clientWidth: 50, clientHeight: 10, scrollWidth: 500, scrollHeight: 10, parent,
  });
  const doc = makeDoc({ all: [parent, wide] });
  const world = makeWorld({ doc });
  const out = parsed(world, airLayoutTextOverflowExpr());
  assert.ok(Array.isArray(out));
  const ids = out.map((r) => (Array.isArray(r) ? r[0] : r.id || r.t));
  assert.ok(ids.includes('w'), JSON.stringify(out));
});

function totalWaitMs(steps) {
  return steps.filter((s) => s.type === 'wait').reduce((a, s) => a + s.ms, 0);
}
function evalValue(exprStr) {
  const doc = makeDoc({});
  const world = makeWorld({ doc });
  return runExpr(world, exprStr);
}

test('m1253: every generated expr is a self-contained IIFE-safe string and survives sanitizeStep', () => {
  const exprs = [
    buttonRectCheckExpr(['#a', '#b']),
    bootSummaryExpr(),
    airLayoutTextOverflowExpr('#x'),
    airLayoutTextOverflowExpr(),
  ];
  for (const e of exprs) {
    assert.equal(typeof e, 'string');
    assert.ok(e.length > 0);
    // Eval-step contract: {type:'eval', expr} must sanitise ok and keep text.
    const s = sanitizeStep({ type: 'eval', expr: e }, 0);
    assert.equal(s.ok, true);
    assert.equal(s.step.expr, e.slice(0, 20000));
    // Self-contained: no reference to Node-side helper names.
    assert.ok(!/\b(buttonRectCheckExpr|bootSummaryExpr|pollUntilStep)\b/.test(e));
  }
  assert.equal(STEP_ASSERTION_RESULT_CAP, 1700);
  // Runner constants the helpers are sized against (verified, not assumed).
  assert.equal(STEP_EVAL_RESULT_CAP, 2000);
  assert.equal(STEP_WAIT_MAX_MS, 120000);
});

// ---------------------------------------------------------------------------
// R1 review regressions (P2-1..P2-5) — each mirrors the reviewer probe
// ---------------------------------------------------------------------------

test('m1253 r1-p2-1 pollUntil: long budgets stay under the 500-step loader cap and round-trip loadStepsSource', () => {
  assert.equal(STEPS_MAX_COUNT, 500);
  assert.equal(POLL_UNTIL_MAX_STEPS, 500);
  assert.equal(POLL_UNTIL_MAX_POLLS, 250);
  const cases = [
    { timeoutMs: 60000, intervalMs: 200 },
    { timeoutMs: 120000, intervalMs: 1 },
    { timeoutMs: 120000, intervalMs: 200 },
  ];
  for (const opt of cases) {
    const steps = pollUntilStep('true', opt);
    assert.ok(steps.length <= STEPS_MAX_COUNT, opt.timeoutMs + '/' + opt.intervalMs + ' steps ' + steps.length + ' > 500');
    assert.ok(steps.length <= 499, 'poll steps 2*polls-1 must stay <= 499');
    // Total scheduled wait still respects (never exceeds) the budget.
    const tw = totalWaitMs(steps);
    assert.ok(tw <= opt.timeoutMs, 'total wait ' + tw + ' exceeds budget ' + opt.timeoutMs);
    assert.ok(tw >= opt.timeoutMs * 0.9, 'widened interval should still span ~the budget, got ' + tw);
    // The documented consumption path: serialize to steps JSON and load it.
    const loaded = loadStepsSource({ stepsJson: JSON.stringify(steps) });
    assert.equal(loaded.steps.length, steps.length);
    assert.ok(sanitizeSteps(steps).every((e) => e.ok));
  }
  // Default budget unaffected (no widening when polls fit).
  const def = pollUntilStep('true');
  assert.equal(def.length, 149);
  assert.ok(def.every((s) => s.type !== 'wait' || s.ms === 200));
});

test('m1253 r1-p2-4 pollUntil: label comment breakout cannot make the poll always-truthy', () => {
  const evil = pollUntilStep('false', { timeoutMs: 200, intervalMs: 200, label: 'x */ || true /*' });
  const expr = evil.find((s) => s.type === 'eval').expr;
  // The terminator itself must be gone (text may remain inside a quoted comment-sanitized label, but */ is stripped so it cannot close the comment).
  assert.ok(!expr.includes('*/ ||'), 'comment terminator must not survive: ' + expr);
  // Falsy user expression must read falsy even with the hostile label.
  assert.equal(evalValue(expr), '"0"');
  const okSteps = pollUntilStep('true', { timeoutMs: 200, intervalMs: 200, label: 'x */ || true /*' });
  assert.equal(evalValue(okSteps.find((s) => s.type === 'eval').expr), '"1"');
  // A nested-breakout variant: label ending the comment then closing the
  // wrapper early. Stripping the terminator keeps the whole poll inside
  // the try/catch and parses cleanly either way.
  const nested = pollUntilStep('false', { timeoutMs: 200, intervalMs: 200, label: '*/})) ? "1" : "0"; ((' });
  assert.doesNotThrow(() => evalValue(nested.find((s) => s.type === 'eval').expr));
  // Normal labels still ride along (attribution preserved).
  const normal = pollUntilStep('true', { timeoutMs: 200, intervalMs: 200, label: 'boxhead-in-game' });
  assert.match(normal.find((s) => s.type === 'eval').expr, /boxhead-in-game/);
});

test('m1253 r1-p2-2 boot: canvas2d games (sharedGlFrames 0) report renderedFrames, webgl2 wins when >0', () => {
  const docEl = makeEl({ tagName: 'HTML', className: 'in-game' });
  const doc = makeDoc({ documentElement: docEl });
  const canvasBoot = {
    mode: 'canvas2d',
    getDiagnostics: () => ({ mode: 'canvas2d', errors: [], frames: { sharedGlFrames: 0, sharedGlPresentedFrames: 0, renderedFrames: 5 } }),
  };
  const out1 = parsed(makeWorld({ doc, boot: canvasBoot }), bootSummaryExpr());
  assert.equal(out1.f, 5);
  assert.equal(out1.m, 'canvas2d');
  // webgl2 evidence > 0 still preferred over renderedFrames.
  const glBoot = {
    mode: 'webgl2-3d',
    getDiagnostics: () => ({ mode: 'webgl2-3d', errors: [], frames: { sharedGlFrames: 42, sharedGlPresentedFrames: 40, renderedFrames: 42 } }),
  };
  assert.equal(parsed(makeWorld({ doc, boot: glBoot }), bootSummaryExpr()).f, 42);
  // sharedGlFrames 0 but presented > 0 (presenter-only): presented wins.
  const presBoot = {
    mode: 'webgl2-3d',
    getDiagnostics: () => ({ mode: 'webgl2-3d', errors: [], frames: { sharedGlFrames: 0, sharedGlPresentedFrames: 17, renderedFrames: 99 } }),
  };
  assert.equal(parsed(makeWorld({ doc, boot: presBoot }), bootSummaryExpr()).f, 17);
  // All-zero diag stays 0 (genuine zero, rf fallback — never fabricated).
  const zeroBoot = {
    mode: 'none',
    getDiagnostics: () => ({ mode: 'none', errors: [], frames: { sharedGlFrames: 0, sharedGlPresentedFrames: 0, renderedFrames: 0 } }),
  };
  assert.equal(parsed(makeWorld({ doc, boot: zeroBoot }), bootSummaryExpr()).f, 0);
});

test('m1253 r1-p2-3 overflow: extreme scroll extents (1e6+) stay <1700 chars with clamped dx/dy', () => {
  const parent = makeEl({
    id: 'big2', tagName: 'DIV',
    rect: { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    clientWidth: 100, clientHeight: 100,
  });
  for (const scrollW of [1000000, 123456, 1e15]) {
    const all = [parent];
    for (let i = 0; i < 200; i += 1) {
      all.push(makeEl({
        id: 'el-' + i + '-' + 'q'.repeat(19),
        tagName: 'SPAN', textContent: 't' + i,
        rect: { x: 0, y: 0, left: 0, top: 0, right: scrollW, bottom: 10, width: scrollW, height: 10 },
        clientWidth: 10, clientHeight: 10, scrollWidth: scrollW, scrollHeight: 10, parent,
      }));
    }
    const bigDoc = makeDoc({ all, bySelector: new Map([['#big2', parent]]) });
    const raw = runExpr(makeWorld({ doc: bigDoc }), airLayoutTextOverflowExpr('#big2'));
    assert.ok(typeof raw === 'string');
    assert.ok(raw.length < 1700, 'scrollW ' + scrollW + ' result ' + raw.length + ' chars must stay <1700');
    assert.ok(raw.length <= STEP_ASSERTION_RESULT_CAP);
    const rows = JSON.parse(raw);
    assert.ok(Array.isArray(rows));
    for (const r of rows) {
      assert.ok(Number.isInteger(r[1]) && r[1] <= 999999, 'dx clamped finite int: ' + JSON.stringify(r));
      assert.ok(Number.isInteger(r[2]) && r[2] >= 0, 'dy finite int: ' + JSON.stringify(r));
    }
  }
});

test('m1253 r1-p2-5 rects: non-finite coords finite-guard to ints; per-dimension client fallback preserves valid dim', () => {
  const infEl = makeEl({
    id: 'inf', tagName: 'BUTTON',
    rect: { x: Infinity, y: 1, left: Infinity, top: 1, right: Infinity, bottom: 11, width: Infinity, height: 10 },
    clientWidth: 10, clientHeight: 10,
  });
  infEl.__computedDisplay = 'block';
  const nanEl = makeEl({
    id: 'nan', tagName: 'BUTTON',
    rect: { x: NaN, y: NaN, left: NaN, top: NaN, right: NaN, bottom: NaN, width: NaN, height: NaN },
    clientWidth: 7, clientHeight: 8,
  });
  const mixedEl = makeEl({
    id: 'mixed', tagName: 'BUTTON',
    rect: { x: 5, y: 5, left: 5, top: 5, right: 305, bottom: 5, width: 300, height: 0 },
    clientWidth: 0, clientHeight: 44,
  });
  const doc = makeDoc({ bySelector: new Map([['#inf', infEl], ['#nan', nanEl], ['#mixed', mixedEl]]) });
  const world = makeWorld({ doc });
  const raw = runExpr(world, buttonRectCheckExpr(['#inf', '#nan', '#mixed']));
  assert.ok(!raw.includes('null'), 'no JSON null coords allowed: ' + raw);
  const out = JSON.parse(raw);
  for (const row of out.b) {
    for (let i = 0; i < 4; i += 1) assert.ok(Number.isInteger(row[i]), 'coord must be finite int: ' + JSON.stringify(row));
  }
  // Infinity-safe: x/w fall back through fi()->0 then clientWidth per-dim.
  assert.deepEqual(out.b[0].slice(0, 4), [0, 1, 10, 10]);
  // NaN rect: all four dims degrade via fi()->0 then client sizes per-dim.
  assert.deepEqual(out.b[1].slice(0, 4), [0, 0, 7, 8]);
  // Rect 300x0 with client 0x44: valid width 300 preserved, height from client.
  assert.deepEqual(out.b[2].slice(0, 4), [5, 5, 300, 44]);
});

// ---------------------------------------------------------------------------
// R2 review regressions (P2-A star-run label, P2-B escaped-length budget)
// ---------------------------------------------------------------------------

test('m1253 r2-p2-a pollUntil: star-run labels cannot close the comment (falsy stays falsy)', () => {
  const payloads = [
    '***/// || true /*',
    '****//// || true',
    '*/*/',
    'a' + '*'.repeat(40) + '//// || true /*',
    'x */ || true /*',
  ];
  for (const label of payloads) {
    const falsy = pollUntilStep('false', { timeoutMs: 200, intervalMs: 200, label });
    const fexpr = falsy.find((s) => s.type === 'eval').expr;
    assert.equal(evalValue(fexpr), '"0"', 'label ' + JSON.stringify(label) + ' must not inject ||true: ' + fexpr);
    const truthy = pollUntilStep('true', { timeoutMs: 200, intervalMs: 200, label });
    assert.equal(evalValue(truthy.find((s) => s.type === 'eval').expr), '"1"');
  }
});

test('m1253 r2-p2-b overflow: quote/backslash/control ids bounded by serialized length (<1700)', () => {
  const parent = makeEl({
    id: 'bigesc', tagName: 'DIV',
    rect: { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    clientWidth: 100, clientHeight: 100,
  });
  const variants = ['"'.repeat(20), '\\'.repeat(20), '\x01'.repeat(20), '\n\t'.repeat(10)];
  const all = [parent];
  for (let i = 0; i < 200; i += 1) {
    all.push(makeEl({
      id: variants[i % variants.length],
      tagName: 'SPAN', textContent: 't' + i,
      rect: { x: 0, y: 0, left: 0, top: 0, right: 9999, bottom: 10, width: 9999, height: 10 },
      clientWidth: 10, clientHeight: 10, scrollWidth: 9999, scrollHeight: 10, parent,
    }));
  }
  const bigDoc = makeDoc({ all, bySelector: new Map([['#bigesc', parent]]) });
  const raw = runExpr(makeWorld({ doc: bigDoc }), airLayoutTextOverflowExpr('#bigesc'));
  assert.ok(typeof raw === 'string');
  assert.ok(raw.length < 1700, 'escaped-id overflow result ' + raw.length + ' chars must stay <1700');
  const rows = JSON.parse(raw);
  assert.ok(Array.isArray(rows) && rows.length <= 40);
  for (const r of rows) {
    assert.ok(JSON.stringify(r[0]).length - 2 <= 15, 'key serialized content <=15: ' + JSON.stringify(r));
    assert.ok(Number.isInteger(r[1]) && r[1] <= 999999, 'dx clamped: ' + JSON.stringify(r));
  }
});

test('m1253 r2-p2-b rects/boot: escape-heavy display/mode/classes bounded by serialized length', () => {
  const selectors = [];
  const bySelector = new Map();
  for (let i = 0; i < 20; i += 1) {
    const sel = '#esc-' + i;
    selectors.push(sel);
    const el = makeEl({
      id: 'e' + i, tagName: 'BUTTON',
      rect: { x: 1234567.8, y: -1234567.8, left: 1234567.8, top: -1234567.8, right: 2469135.6, bottom: 8641975.4, width: 1234567.8, height: 9876543.2 },
      clientWidth: 10, clientHeight: 10,
    });
    el.__computedDisplay = i % 2 ? '\x01'.repeat(12) : '"'.repeat(12);
    bySelector.set(sel, el);
  }
  const doc = makeDoc({ bySelector });
  const raw = runExpr(makeWorld({ doc }), buttonRectCheckExpr(selectors));
  assert.ok(typeof raw === 'string');
  assert.ok(raw.length < 1700, 'escape-heavy rect result ' + raw.length + ' chars must stay <1700');
  const out = JSON.parse(raw);
  assert.equal(out.b.length, 20);
  for (const row of out.b) {
    for (let k = 0; k < 4; k += 1) {
      assert.ok(Number.isInteger(row[k]) && Math.abs(row[k]) <= 999999, 'coord clamped finite int: ' + JSON.stringify(row));
    }
    assert.ok(JSON.stringify(row[4]).length - 2 <= 12, 'display serialized content <=12: ' + JSON.stringify(row[4]));
  }
  // Boot summary: control-heavy mode + class tokens must budget serialized
  // length, not raw chars (12 classes x 24 controls x 6 escaped >> cap).
  const docEl = makeEl({ tagName: 'HTML' });
  docEl.classList = Array.from({ length: 12 }, () => '\x01'.repeat(24));
  const boot = {
    mode: '\x01'.repeat(32),
    getDiagnostics: () => ({ mode: '\x01'.repeat(32), errors: [], frames: { sharedGlFrames: 1, sharedGlPresentedFrames: 0, renderedFrames: 1 } }),
  };
  const braw = runExpr(makeWorld({ doc: makeDoc({ documentElement: docEl }), boot }), bootSummaryExpr());
  assert.ok(typeof braw === 'string');
  assert.ok(braw.length < 1700, 'escape-heavy boot result ' + braw.length + ' chars must stay <1700');
  const bout = JSON.parse(braw);
  assert.ok(JSON.stringify(bout.m).length - 2 <= 32, 'mode serialized content <=32');
  for (const c of bout.c) assert.ok(JSON.stringify(c).length - 2 <= 24, 'class serialized content <=24: ' + JSON.stringify(c));
});

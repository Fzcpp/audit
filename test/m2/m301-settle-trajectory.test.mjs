import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  settleWaitInPage,
  pauseInfiniteInPage,
  resumeInfiniteInPage,
  seekInfiniteInPage,
  SETTLE_WAIT_MS,
  SETTLE_EVALUATE_MS,
} from '../../tools/m2/settle-wait.mjs';
import {
  GAME_STEPS,
  M2_ZERO_RECT_TOLERANCE,
  getGameSteps,
  getGameLiveFields,
  assertValidSteps,
} from '../../tools/m2/trajectories.mjs';
import { normalizeSnapshot, compareTraces } from '../../tools/m2/trace-normalize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');

// ---------------------------------------------------------------------------
// M301 teeth: A1 settle wait (finite awaited, infinite untouched by the
// wait itself), A2 metro menu-only trajectory, clash exit parity,
// zero-tolerance guard. All pure-Node: a fake document drives the
// in-page functions through vm so no browser is needed.
// M301-R1 hardening: the settle tests now prove PENDING behaviour
// (settle does not resolve while a finite animation is unfinished; a
// no-op settle fails), the timeout test asserts a lower bound, and the
// zero-tolerance guard parses declared values analytically across all
// tools/m2 sources (a `0.5` declaration must go red).
// ---------------------------------------------------------------------------

function fakeAnimation({ iterations = 1, playState = 'running', finishSynchronously = true } = {}) {
  const a = {
    playState,
    effect: { getTiming: () => ({ iterations }) },
    pauseCalls: 0,
    playCalls: 0,
    finished: null,
    pause() { this.pauseCalls += 1; this.playState = 'paused'; },
    play() { this.playCalls += 1; this.playState = 'running'; },
  };
  a.finished = new Promise((resolve) => {
    if (finishSynchronously) queueMicrotask(() => { a.playState = 'finished'; resolve(a); });
    else a._resolve = resolve;
  });
  a.finish = () => { a.playState = 'finished'; a._resolve && a._resolve(a); };
  return a;
}

function fakePage(animations) {
  const rafQueue = [];
  const ctx = {
    document: { getAnimations: () => animations.slice() },
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
    Promise,
    console,
  };
  ctx.globalThis = ctx;
  ctx.Date = Date;
  vm.createContext(ctx);
  const flushRaf = () => { while (rafQueue.length) { const cb = rafQueue.shift(); cb(); } };
  return { ctx, flushRaf };
}

async function flushMicrotasksAndRaf(rounds, flushRaf, delayMs = 0) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    flushRaf();
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  }
}

test('M301 teeth: worker removes the unused pauseInfiniteInPage import and derives budgets from SETTLE_EVALUATE_MS (R1 cleanup)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'remote-worker.mjs'), 'utf8');
  assert.ok(!src.includes('pauseInfiniteInPage'), 'worker uses seek, not in-place pause — the import must stay removed');
  assert.ok(src.includes('SETTLE_EVALUATE_MS'), 'worker derives budgets from the exported SETTLE_EVALUATE_MS constant');
  assert.ok(src.includes('settle TIMEOUT'), 'internal settle timeouts are logged, not silent');
});

test('M301 teeth: settle helpers are standalone serializable page functions', () => {
  for (const fn of [settleWaitInPage, pauseInfiniteInPage, resumeInfiniteInPage, seekInfiniteInPage]) {
    const src = String(fn);
    assert.ok(!src.includes('require('), 'helper must be self-contained: ' + fn.name);
    // Playwright serializes the function source; it must parse alone.
    new vm.Script('(' + src.replace(/^function \w+/, 'function') + ')');
  }
  assert.equal(typeof SETTLE_WAIT_MS, 'number');
  assert.ok(SETTLE_WAIT_MS >= 1000, 'settle budget must cover the .62s fade-up tail, not the old 320ms');
  assert.equal(SETTLE_EVALUATE_MS, SETTLE_WAIT_MS + 500, 'evaluate budget stays SETTLE_WAIT_MS + 500ms slack (exported, not recomputed)');
});

test('M301 teeth: settle stays pending while a finite animation is unfinished (no-op settle fails this)', async () => {
  // R1 P2-2: the harness must prove the WAIT itself. The finite fake
  // starts unfinished (finishSynchronously:false) and is only finished
  // via the explicit finish() helper below. A no-op settle
  // (async () => ({ settledAt })) would resolve immediately and fail
  // the pending assertion — unlike the old test, where the fake
  // finished itself on a microtask and any settle passed.
  const finite = fakeAnimation({ iterations: 1, finishSynchronously: false });
  const infinite = fakeAnimation({ iterations: Infinity, finishSynchronously: false });
  const { ctx, flushRaf } = fakePage([finite, infinite]);
  vm.runInContext(`globalThis.__settle = (${String(settleWaitInPage)});`, ctx);
  let resolved = false;
  const p = ctx.__settle(2000).then((r) => { resolved = true; return r; });
  await flushMicrotasksAndRaf(12, flushRaf);
  assert.equal(resolved, false, 'settle must NOT resolve while a finite animation is still pending');
  assert.equal(finite.playState, 'running');
  finite.finish();
  await flushMicrotasksAndRaf(12, flushRaf);
  const res = await p;
  assert.equal(resolved, true, 'settle resolves once the finite animation finishes');
  assert.ok(res && typeof res.settledAt === 'number', 'must resolve with a settle stamp');
  assert.equal(res.timedOut, false, 'finishing inside the budget is not an internal timeout');
  assert.equal(res.timedOutCount, 0);
  assert.equal(finite.playState, 'finished', 'finite animation must be awaited to finished');
  assert.equal(infinite.playState, 'running', 'infinite animation must NOT be paused by the settle wait');
  assert.equal(infinite.pauseCalls, 0);
});

test('M301 teeth: an already-finished finite set resolves immediately (with double rAF)', async () => {
  const done = fakeAnimation({ iterations: 2, playState: 'finished', finishSynchronously: false });
  const { ctx, flushRaf } = fakePage([done]);
  vm.runInContext(`globalThis.__settle = (${String(settleWaitInPage)});`, ctx);
  const raced = await Promise.race([
    (async () => { const p = ctx.__settle(2000); await flushMicrotasksAndRaf(6, flushRaf); return p; })(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('settle hung')), 3000)),
  ]);
  assert.ok(raced && typeof raced.settledAt === 'number', 'must resolve with a settle stamp');
  assert.equal(raced.timedOut, false);
});

async function runStuckSettle(budgetMs = 80) {
  const stuck = fakeAnimation({ iterations: 1, finishSynchronously: false });
  const { ctx, flushRaf } = fakePage([stuck]);
  vm.runInContext(`globalThis.__settle = (${String(settleWaitInPage)});`, ctx);
  const started = Date.now();
  const p = ctx.__settle(budgetMs);
  // Drive the in-page timers/rAF until settle resolves (it gives up
  // at its deadline because `stuck` never finishes).
  let settledFlag = false;
  p.then(() => { settledFlag = true; });
  let guard = 0;
  while (!settledFlag && guard < 60) {
    guard += 1;
    await new Promise((r) => setTimeout(r, 10));
    flushRaf();
    await Promise.resolve();
  }
  assert.ok(settledFlag, 'settle must resolve near its budget instead of hanging');
  const res = await p;
  return { res, elapsed: Date.now() - started, stuck };
}

test('M301 teeth: never-finishing finite animation waits out its budget (lower bound catches a no-op settle)', async () => {
  // R1 P2-2: an immediate-return settle has no teeth to catch — the
  // old test only asserted an upper bound. The lower bound (>=60ms of
  // an 80ms budget) fails for any settle that does not actually wait.
  const { elapsed, stuck } = await runStuckSettle(80);
  assert.ok(elapsed < 1000, `settle must give up near its budget instead of hanging (elapsed ${elapsed}ms)`);
  assert.ok(elapsed >= 60, `settle must actually WAIT out its 80ms budget, not resolve instantly (elapsed ${elapsed}ms)`);
  assert.equal(stuck.playState, 'running', 'stuck animation stays as-is (honest snapshot follows)');
});

test('M301 teeth: internal deadline fallback is reported via timedOut/timedOutCount (R1 P2-3)', async () => {
  const { res } = await runStuckSettle(80);
  assert.equal(res.timedOut, true, 'internal deadline fallback must be reported, not silent');
  assert.ok(res.timedOutCount >= 1, 'timedOutCount records the fallback pass count');
});

test('M301 teeth: pause/resume touch only infinite running animations and round-trip via the stash', () => {
  const infA = fakeAnimation({ iterations: Infinity });
  const infPaused = fakeAnimation({ iterations: Infinity, playState: 'paused' });
  const fin = fakeAnimation({ iterations: 1 });
  const { ctx } = fakePage([infA, infPaused, fin]);
  vm.runInContext(`globalThis.__pause = (${String(pauseInfiniteInPage)}); globalThis.__resume = (${String(resumeInfiniteInPage)});`, ctx);
  assert.equal(ctx.__pause(), 1, 'only the RUNNING infinite animation is paused');
  assert.equal(infA.playState, 'paused');
  assert.equal(fin.pauseCalls, 0, 'finite animations are never paused');
  assert.equal(infPaused.pauseCalls, 0, 'already-paused infinite animations are left alone');
  assert.equal(ctx.__resume(), 1);
  assert.equal(infA.playState, 'running', 'resume restores only what pause took');
  assert.equal(ctx.__resume(), 0, 'second resume is a no-op (stash cleared)');
});

test('M301/M310 teeth: seek anchors infinite phase (pause-in-place froze each arm at its own phase)', async () => {
  const infA = fakeAnimation({ iterations: Infinity, finishSynchronously: false });
  infA.currentTime = 1234;
  const fin = fakeAnimation({ iterations: 1, finishSynchronously: false });
  fin.currentTime = 50;
  const { ctx, flushRaf } = fakePage([infA, fin]);
  vm.runInContext(`globalThis.__seek = (${String(seekInfiniteInPage)}); globalThis.__resume = (${String(resumeInfiniteInPage)});`, ctx);
  // M310: seek is now async — it waits for the pause commit +
  // rendering frames before resolving (see m310 test file for the
  // commit/teeth cases).
  const p = ctx.__seek(4, 50);
  await flushMicrotasksAndRaf(8, flushRaf);
  const res = await p;
  assert.equal(res.seeked, 1, 'only the running infinite animation is seeked+paused');
  assert.equal(res.pending, 0, 'pause committed before seek resolved');
  assert.ok(res.frames >= 2, 'seek waited at least two rendering frames after the seek');
  assert.equal(infA.currentTime, 0, 'phase anchor: every arm reads the same float keyframe');
  assert.equal(infA.playState, 'paused');
  assert.equal(fin.currentTime, 50, 'finite animations keep their own clock (settle awaits them)');
  assert.equal(fin.playState, 'running');
  assert.equal(ctx.__resume(), 1);
  assert.equal(infA.playState, 'running');
});

test('M301 teeth: worker settles before every snapshot and pauses infinite only for the read', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'remote-worker.mjs'), 'utf8');
  assert.ok(!src.includes('waitForTimeout(320)'), 'fixed 320ms wait must be gone');
  assert.ok(src.includes('settleWaitInPage'), 'worker must run the settle wait');
  assert.ok(src.includes('seekInfiniteInPage') && src.includes('resumeInfiniteInPage'), 'worker must seek/resume infinite animations around the read');
  assert.ok(src.includes('settleResult.timedOut'), 'R1 P2-3: worker reads the timedOut flag from the settle result');
  const settleAt = src.indexOf('page.evaluate(settleWaitInPage');
  // The snapshot evaluate also carries a spec object; locate it after settle.
  const snapshotAt = src.indexOf('globalThis.__m2SnapshotFn(spec)', settleAt);
  const pauseAt = src.indexOf('page.evaluate(seekInfiniteInPage', settleAt);
  const resumeAt = src.indexOf('page.evaluate(resumeInfiniteInPage', settleAt);
  assert.ok(settleAt > 0 && pauseAt > settleAt && snapshotAt > pauseAt && resumeAt > snapshotAt,
    'order must be: settle -> seek infinite -> snapshot -> resume');
});

test('M301 teeth: orchestrator stages settle-wait.mjs next to the worker (ESM not-found guard)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'run-m2-dual.mjs'), 'utf8');
  assert.ok(src.includes("'settle-wait.mjs'"), 'settle-wait.mjs must be copied and scp-staged');
  assert.ok(src.includes("path.join(HERE, 'settle-wait.mjs')"), 'staging must copy from tools/m2/');
});

test('M301 teeth: metro trajectory is menu-only (no run start, no wall-clock HUD surface)', () => {
  const steps = GAME_STEPS['metro-dash'];
  assert.equal(assertValidSteps('metro-dash', steps), true);
  assert.ok(steps.length >= 5, 'must keep the >=5 step guard');
  const selectors = steps.map((s) => s.selector).filter(Boolean);
  assert.ok(!selectors.includes('#start-btn'), 'A2: must not start a run (score/distance are wall-clock integrals)');
  assert.ok(!selectors.includes('#pause-btn') && !selectors.includes('#resume-btn') && !selectors.includes('#again-btn'),
    'A2: no running-state transitions either (their snapshots carry the same wall-clock texts)');
  assert.ok(steps.some((s) => s.selector === '#sound-btn'), 'deterministic sound toggle stays');
  assert.ok(steps.filter((s) => s.action === 'pressKey').length >= 2, 'keyboard surface (Escape no-op + M toggle pair) included');
  // The generic probe must not pull the wall-clock HUD texts in
  // (trajectories.mjs GAME_GENERIC_SELECTORS documents this caliber).
  assert.deepEqual(getGameLiveFields('metro-dash'), {}, 'metro declares no live fields: menu texts are deterministic');
});

test('M301 teeth: clash exit parity (pause -> resume -> pause-again -> quit-visible -> title)', () => {
  const steps = GAME_STEPS['clash-royale'];
  assert.equal(assertValidSteps('clash-royale', steps), true);
  const names = steps.map((s) => s.name);
  assert.ok(!names.includes('clear-selection'),
    'the extra Escape is gone: during countdown selectCard is gated off, so it opened the modal and shifted every later toggle');
  const idx = (n) => names.indexOf(n);
  assert.ok(idx('pause-battle') > idx('select-card'), 'pause follows card selection');
  assert.ok(idx('resume-battle') === idx('pause-battle') + 1, 'resume is the immediate next Escape');
  assert.ok(idx('pause-again') === idx('resume-battle') + 1, 'pause-again reopens the modal');
  assert.ok(idx('quit-to-title') === idx('pause-again') + 1, 'quit immediately follows the reopened modal (button visible)');
  const quit = steps[idx('quit-to-title')];
  assert.equal(quit.action, 'click');
  assert.equal(quit.selector, '#quit-battle-btn');
  assert.equal(quit.force, true, 'modal buttons stay force-clicked (covered during opening)');
  assert.equal(names[idx('title-again')].valueOf(), 'title-again');
  assert.ok(steps[idx('title-again')].expect === '#screen-title', 'trajectory still proves the return to title');
  // No stale references to the removed step anywhere in the file.
  assert.ok(steps.every((s) => s.name !== 'clear-selection'));
});

test('M301 teeth: zero-tolerance guard parses every declared rectTolerancePx in tools/m2 (0.5 must go red)', () => {
  // R1 P2-1: analytic scan. Extract every `rectTolerancePx\s*[:=]\s*([^\s,}]+)`
  // value from ALL tools/m2 sources and require each to parse to 0.
  // The old test stripped 'rectTolerancePx: 0' by string replace first,
  // so a declaration of 0.5 collapsed to '.5' and silently passed.
  assert.deepEqual({ ...M2_ZERO_RECT_TOLERANCE }, { rectTolerancePx: 0 }, 'exported zero-tolerance object stays 0');
  assert.equal(M2_ZERO_RECT_TOLERANCE.rectTolerancePx, 0);
  const m2Dir = path.join(AUDIT_ROOT, 'tools', 'm2');
  const files = fs.readdirSync(m2Dir).filter((f) => f.endsWith('.mjs')).sort();
  assert.ok(files.includes('trajectories.mjs') && files.includes('compare.mjs') && files.includes('trace-normalize.mjs'),
    'scan must cover trajectories/compare/trace-normalize (got: ' + files.join(',') + ')');
  const declRe = /rectTolerancePx\s*[:=]\s*([^\s,}]+)/g;
  const values = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(m2Dir, f), 'utf8');
    for (const m of src.matchAll(declRe)) values.push({ file: f, raw: m[1] });
  }
  assert.ok(values.length >= 1, 'at least the M2_ZERO_RECT_TOLERANCE declaration must be found');
  for (const v of values) {
    assert.equal(Number(v.raw), 0, `declared rectTolerancePx in ${v.file} must be 0 (found ${JSON.stringify(v.raw)})`);
  }
  // No tolerance knob under any other name either.
  const knobRe = /(rect|geometry|pixel)Tolerance\w*\s*[:=]\s*([^\s,}]+)/gi;
  for (const f of files) {
    const src = fs.readFileSync(path.join(m2Dir, f), 'utf8');
    for (const m of src.matchAll(knobRe)) {
      assert.equal(Number(m[2]), 0, `tolerance knob ${m[1]} in ${f} must be 0 (found ${m[2]})`);
    }
  }
});

test('M301 teeth: zero-tolerance guard negative control — a smuggled 0.5 declaration goes red (R1 P2-1)', () => {
  // Same analytic extraction as the guard above, applied to probe
  // strings. Both spellings the old replace-based test missed must be
  // extracted as '0.5' and judged non-zero — if either probe passes,
  // the guard has no bite.
  const extract = (s) => [...s.matchAll(/rectTolerancePx\s*[:=]\s*([^\s,}]+)/g)].map((m) => m[1]);
  const spaced = extract('rectTolerancePx: 0.5');
  assert.deepEqual(spaced, ['0.5'], 'extraction sees the spaced 0.5 token');
  assert.notEqual(Number(spaced[0]), 0, 'spaced 0.5 is non-zero (guard would go red)');
  const compact = extract('rectTolerancePx=0.5');
  assert.deepEqual(compact, ['0.5'], 'extraction sees the compact =0.5 token');
  assert.notEqual(Number(compact[0]), 0, 'compact 0.5 is non-zero (guard would go red)');
  const zero = extract('rectTolerancePx: 0');
  assert.deepEqual(zero, ['0'], 'extraction sees the declared 0 token');
  assert.equal(Number(zero[0]), 0, 'declared 0 stays green');
});

test('M301 teeth: sweep2 clash/fruit geometry divergence is what A1 targets (rect-only, no text)', () => {
  // Re-derive from first principles with the normalizer: a 0.05px rect.y
  // wobble alone must fail the strict compare, and must pass ignoreRects
  // — proving the divergence class A1 removes is purely geometric,
  // while any text change still fails under both calibers.
  const snap = (y, text) => ({
    root: { node: 'element', tag: 'div', id: '', attrs: {}, rect: { x: 0, y, width: 10, height: 10 }, children: [{ node: 'text', text }] },
    screens: {},
  });
  const a = normalizeSnapshot(snap(242.31, '你'));
  const rectWobble = normalizeSnapshot(snap(242.36, '你'));
  const textChanged = normalizeSnapshot(snap(242.31, '敌方'));
  assert.notDeepEqual(a, rectWobble, 'strict compare keeps rects (zero tolerance)');
  assert.equal(compareTraces({ gameId: 'x', arm: 'native', steps: [{ name: 's', action: 'waitMs', ok: true, snapshot: snap(242.31, '你') }], pageErrors: [] },
    { gameId: 'x', arm: 'native-again', steps: [{ name: 's', action: 'waitMs', ok: true, snapshot: snap(242.36, '你') }], pageErrors: [] },
    { ignoreRects: true }).matched, true, 'rect-only wobble passes ONLY under ignoreRects');
  assert.equal(compareTraces({ gameId: 'x', arm: 'native', steps: [{ name: 's', action: 'waitMs', ok: true, snapshot: snap(242.31, '你') }], pageErrors: [] },
    { gameId: 'x', arm: 'bridge-guard', steps: [{ name: 's', action: 'waitMs', ok: true, snapshot: snap(242.31, '敌方') }], pageErrors: [] },
    { ignoreRects: true }).matched, false, 'a text change still fails under ignoreRects (A1 does not widen the gate)');
  assert.deepEqual(textChanged.root.children[0].text, '敌方');
});

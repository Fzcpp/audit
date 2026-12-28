// M998: deterministic virtual-clock frame advance (`advance` step).
//
// Pure Node, mock page only: no real Chrome. The page-side pump expression
// (`STEP_ADVANCE_EXPRESSION`) is executed against a mock game window/boot
// (controllable virtual clock + frame queue + a game loop that clamps dt
// at 50ms exactly like the real games), and the runner-side wiring
// (`sanitizeStep` / `executeRunnerSteps` / `shapeStepResult`) is exercised
// through a fake CDP client that replays the pump against the same mock.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveAdvancePlan,
  sanitizeAdvanceNumber,
  STEP_ADVANCE_EXPRESSION,
  STEP_ADVANCE_DEFAULT_FRAME_MS,
  STEP_ADVANCE_DEFAULT_MAX_FRAMES,
  STEP_ADVANCE_MAX_FRAMES_CAP,
} from '../../tools/air-sample-runner/step-clock.mjs';
import {
  executeRunnerSteps,
  sanitizeStep,
  sanitizeSteps,
  shapeStepResult,
  STEP_ADVANCE_EXPRESSION as RUNNER_ADVANCE_EXPRESSION,
} from '../../tools/air-sample-runner/run-sample.mjs';

// ---------------------------------------------------------------------------
// Mock game page: boot virtual clock + frame queue + dt-clamping game loop
// ---------------------------------------------------------------------------

function createMockPage({ seed = 0, clampDtMs = 50 } = {}) {
  let now = seed;
  const pending = new Map();
  let nextId = 1;
  const game = { updates: [], lastTs: null, hops: 0 };

  const frameQueue = {
    add(cb) {
      const id = nextId;
      nextId += 1;
      pending.set(id, cb);
      return id;
    },
    cancel(id) { return pending.delete(id); },
    drain(timestamp) {
      if (pending.size === 0) return { drained: 0, invoked: 0, errors: 0 };
      const entries = [...pending.entries()];
      pending.clear();
      let invoked = 0;
      for (const [, cb] of entries) {
        invoked += 1;
        try { cb(timestamp); } catch { /* queue absorbs */ }
      }
      return { drained: invoked, invoked, errors: 0 };
    },
    size: () => pending.size,
    getStats: () => ({ pending: pending.size, invoked: 0 }),
  };

  const boot = {
    now: () => now,
    setVirtualTime(ts) {
      now = ts;
      return { timestamp: now };
    },
    // M998 r2: the pump pauses/restarts the host loop around the run and
    // must never present (render) itself — a presenting render would drain
    // the pending registration again and break the exact frame count.
    stopCalls: 0,
    startCalls: 0,
    renderCalls: 0,
    stop() { boot.stopCalls += 1; return true; },
    start() { boot.startCalls += 1; return boot; },
    render() { boot.renderCalls += 1; },
    frameQueue,
    window: null,
    webhost: null,
  };

  const win = {
    document: {
      querySelector: () => null,
      getElementById: (id) => (id === 'hud' ? { textContent: `hop-${game.hops}` } : null),
    },
    performance: { now: () => now },
    requestAnimationFrame(cb) {
      return frameQueue.add((ts) => cb(ts));
    },
    cancelAnimationFrame(id) { frameQueue.cancel(id); },
  };
  boot.window = win;
  win.__airSampleBoot = boot;

  // Game loop in the style of the real games: rAF timestamp -> dt seconds,
  // clamped at 50ms, one hop per simulated 100ms of game time.
  function loop(ts) {
    const dtMs = game.lastTs === null ? 0 : Math.min(ts - game.lastTs, clampDtMs);
    game.lastTs = ts;
    game.updates.push({ ts, dtMs, perfNow: win.performance.now() });
    game.hops = Math.floor(ts / 100);
    win.requestAnimationFrame(loop);
  }
  win.requestAnimationFrame(loop);

  win.setTimeout = (cb, ms) => new Promise((resolve) => {
    setTimeout(() => { cb(); resolve(); }, 0);
  });

  return { win, boot, game, frameQueue, getNow: () => now };
}

/** Run the page-side pump expression against a mock window, like CDP would. */
async function runPumpExpression(win, plan, until) {
  const previous = globalThis.window;
  globalThis.window = win;
  try {
    win.__airSampleStepAdvance = plan;
    win.__airSampleStepAdvanceUntil = until;
    const fn = new Function('window', `return (${STEP_ADVANCE_EXPRESSION});`);
    return await fn(win);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
}

// ---------------------------------------------------------------------------
// resolveAdvancePlan (pure)
// ---------------------------------------------------------------------------

test('m998 plan: explicit frames + frameMs win verbatim', () => {
  const plan = resolveAdvancePlan({ type: 'advance', frames: 60, frameMs: 16.6666667 });
  assert.equal(plan.frames, 60);
  assert.equal(plan.frameMs, 16.6666667);
  assert.equal(plan.ms, null);
  assert.equal(plan.until, null);
  assert.equal(plan.maxFrames, 60);
});

test('m998 plan: ms derives frames as ceil(ms/frameMs); simTime aliases ms', () => {
  const byMs = resolveAdvancePlan({ ms: 1000, frameMs: 16.6666667 });
  assert.equal(byMs.frames, 60); // ceil(1000 / 16.6666667) = ceil(59.9999...) = 60
  assert.equal(byMs.ms, 1000);
  const bySimTime = resolveAdvancePlan({ simTime: 500, frameMs: 10 });
  assert.equal(bySimTime.frames, 50);
  assert.equal(bySimTime.ms, 500);
  // Exact-division durations land exactly.
  assert.equal(resolveAdvancePlan({ ms: 160, frameMs: 16 }).frames, 10);
});

test('m998 plan: stepMs aliases frameMs; junk frameMs falls back to the 60fps default', () => {
  assert.equal(resolveAdvancePlan({ stepMs: 20, frames: 3 }).frameMs, 20);
  for (const junk of [undefined, null, 'soon', Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 0.5]) {
    const plan = resolveAdvancePlan({ frames: 3, frameMs: junk });
    assert.equal(plan.frameMs, STEP_ADVANCE_DEFAULT_FRAME_MS, String(junk));
  }
  // Oversized frameMs clamps to the 1000ms cap instead of exploding.
  assert.equal(resolveAdvancePlan({ frames: 3, frameMs: 5000 }).frameMs, 1000);
});

test('m998 plan: until defaults maxFrames to 600 and explicit maxFrames caps it', () => {
  const withUntil = resolveAdvancePlan({ until: 'window.__ready === true' });
  assert.equal(withUntil.until, 'window.__ready === true');
  assert.equal(withUntil.maxFrames, STEP_ADVANCE_DEFAULT_MAX_FRAMES);
  assert.equal(
    resolveAdvancePlan({ until: 'x', maxFrames: 42 }).maxFrames,
    42,
  );
  assert.equal(
    resolveAdvancePlan({ until: 'x', maxFrames: 999999999 }).maxFrames,
    STEP_ADVANCE_MAX_FRAMES_CAP,
  );
  // Junk until sanitises to null (no predicate => maxFrames follows frames).
  assert.equal(resolveAdvancePlan({ frames: 5, until: 42 }).until, null);
  assert.equal(resolveAdvancePlan({ frames: 5, until: '' }).until, null);
  assert.equal(resolveAdvancePlan({ frames: 5, until: '' }).maxFrames, 5);
});

test('m998 plan: hostile/degenerate inputs never throw and stay bounded', () => {
  for (const raw of [null, undefined, 42, 'advance', [], {}, { frames: -1 }, { frames: Number.NaN }, { ms: -10 }, { maxFrames: 0 }]) {
    const plan = resolveAdvancePlan(raw);
    assert.equal(typeof plan.frames, 'number');
    assert.ok(plan.frames >= 0 && plan.frames <= STEP_ADVANCE_MAX_FRAMES_CAP, JSON.stringify(raw));
    assert.ok(plan.maxFrames >= 1);
    assert.equal(typeof plan.frameMs, 'number');
  }
  assert.equal(resolveAdvancePlan({ frames: 3.9 }).frames, 3);
  assert.equal(resolveAdvancePlan({ frames: 999999999 }).frames, STEP_ADVANCE_MAX_FRAMES_CAP);
  const hostile = { get frames() { throw new Error('boom'); }, get until() { throw new Error('boom'); } };
  const plan = resolveAdvancePlan(hostile);
  assert.equal(plan.frames, 0);
  assert.equal(plan.until, null);
  assert.equal(sanitizeAdvanceNumber('16'), 16);
  assert.equal(sanitizeAdvanceNumber(Number.NaN), null);
});

// ---------------------------------------------------------------------------
// Page pump (mock clock/rAF)
// ---------------------------------------------------------------------------

test('m998 pump: exact frame count, monotonic virtual time, exact frameMs dt per frame', async () => {
  const { win, game, getNow } = createMockPage({ seed: 1000 });
  const frameMs = 16.6666667;
  const result = await runPumpExpression(win, { frameMs, budget: 60, frames: 60 }, null);
  assert.equal(result.ok, true);
  assert.equal(result.framesRun, 60);
  assert.equal(result.untilMet, false);
  assert.equal(result.scrubbed, true);
  // r2: the host loop is paused for the pump and restarted exactly once;
  // the pump itself never presents (renderCalls stays 0).
  assert.equal(result.loopPaused, true);
  assert.equal(result.loopRestarted, true);
  assert.equal(result.driverResynced, false, 'mock boot exposes no frozen-driver resync hook');
  assert.equal(result.yields, 4, 'one batched 0ms yield per 12 frames (12/24/36/48 of 60)');
  const { boot: mockBoot } = { boot: win.__airSampleBoot };
  assert.equal(mockBoot.stopCalls, 1);
  assert.equal(mockBoot.startCalls, 1);
  assert.equal(mockBoot.renderCalls, 0, 'pump never calls boot.render (that would drain an extra frame)');
  assert.equal(result.drainedFrames, 60, 'one game rAF tick per simulated frame');
  assert.equal(game.updates.length, 60);
  // Virtual time advanced by exactly frames * frameMs from the seed.
  assert.ok(Math.abs(result.simNowMs - (1000 + 60 * frameMs)) < 1e-6, String(result.simNowMs));
  assert.ok(Math.abs(getNow() - result.simNowMs) < 1e-9);
  // Monotonic, and every dt the game loop computed equals frameMs (the first
  // frame reports dt 0 because the game has no previous timestamp yet).
  for (let i = 1; i < game.updates.length; i += 1) {
    assert.ok(game.updates[i].ts > game.updates[i - 1].ts, `monotonic at ${i}`);
    assert.ok(Math.abs(game.updates[i].dtMs - frameMs) < 1e-6, `dt at ${i}: ${game.updates[i].dtMs}`);
    assert.equal(game.updates[i].perfNow, game.updates[i].ts, `performance.now() === rAF ts at ${i}`);
  }
  // Seed 1000ms + 60 pumped frames ≈ 2000ms of game time => hop 20 — the
  // phase a wall-clock wait could never reach under SwiftShader pacing
  // (M937 §3.3; hops are absolute-time based here, floor(simNow / 100)).
  assert.equal(game.hops, 20);
});

test('m998 pump: dt clamp compatibility — unclamped slow frames would lose time, pumped frames do not', async () => {
  const { win, game } = createMockPage({ seed: 0 });
  const result = await runPumpExpression(win, { frameMs: 16, budget: 100 }, null);
  assert.equal(result.framesRun, 100);
  const totalGameMs = game.updates.reduce((sum, u) => sum + u.dtMs, 0);
  // First frame dt is 0, the remaining 99 see exactly 16ms: no clamp loss.
  assert.equal(totalGameMs, 99 * 16);
  assert.ok(game.updates.every((u) => u.dtMs <= 16), 'no frame ever exceeds the 50ms clamp input');
});

test('m998 pump: until stops early, bounded by budget; never-true until runs the full budget', async () => {
  // Predicate over the game virtual document: becomes true at hop >= 3,
  // i.e. once the virtual clock passes 300ms from a 0 seed at 16ms/frame
  // (frame 19 presents 304ms; hop = floor(304/100) = 3).
  const pageA = createMockPage({ seed: 0 });
  const early = await runPumpExpression(
    pageA.win,
    { frameMs: 16, budget: 600 },
    'document.getElementById("hud").textContent === "hop-3"',
  );
  assert.equal(early.ok, true);
  assert.equal(early.untilMet, true);
  assert.ok(early.framesRun < 600, `stopped early at ${early.framesRun}`);
  assert.equal(early.framesRun, 19);
  assert.equal(early.simNowMs, 304);

  const pageB = createMockPage({ seed: 0 });
  const never = await runPumpExpression(pageB.win, { frameMs: 16, budget: 7 }, 'false');
  assert.equal(never.ok, true);
  assert.equal(never.untilMet, false);
  assert.equal(never.framesRun, 7, 'bounded by the budget when the predicate never fires');
});

test('m998 pump: truthy until on frame 1 stops immediately; throwing until records untilError', async () => {
  const pageA = createMockPage({ seed: 500 });
  const immediate = await runPumpExpression(pageA.win, { frameMs: 16, budget: 60 }, 'true');
  assert.equal(immediate.framesRun, 1);
  assert.equal(immediate.untilMet, true);
  assert.equal(immediate.simNowMs, 516);

  const pageB = createMockPage({ seed: 0 });
  const throwing = await runPumpExpression(
    pageB.win,
    { frameMs: 16, budget: 10 },
    '(() => { throw new Error("until-boom"); })()',
  );
  assert.equal(throwing.ok, false);
  assert.match(throwing.untilError, /until-boom/);
  assert.equal(throwing.framesRun, 1, 'pump stops at the throwing frame, never spins');
});

test('m998 pump: live boot (no setVirtualTime) still pumps exact frames and degrades honestly', async () => {
  const { win, boot, game } = createMockPage({ seed: 0 });
  delete boot.setVirtualTime;
  const result = await runPumpExpression(win, { frameMs: 16, budget: 5 }, null);
  assert.equal(result.ok, true);
  assert.equal(result.scrubbed, false, 'live clock cannot be scrubbed — reported, not fabricated');
  assert.equal(result.framesRun, 5);
  assert.equal(game.updates.length, 5, 'frame count stays exact via drain timestamps');
  assert.deepEqual(game.updates.map((u) => u.ts), [16, 32, 48, 64, 80]);
});

test('m998 pump: zero budget is a no-op success; game rAF re-registration survives the pump', async () => {
  const { win, game, frameQueue } = createMockPage({ seed: 42 });
  const zero = await runPumpExpression(win, { frameMs: 16, budget: 0 }, null);
  assert.equal(zero.ok, true);
  assert.equal(zero.loopPaused, true, 'loop is paused even for a zero pump');
  assert.equal(zero.loopRestarted, true, 'and restarted exactly once');
  assert.equal(zero.yields, 0);
  assert.equal(zero.framesRun, 0);
  assert.equal(game.updates.length, 0);
  assert.equal(frameQueue.size(), 1, 'pending game registration untouched by a zero pump');
  const after = await runPumpExpression(win, { frameMs: 16, budget: 3 }, null);
  assert.equal(after.framesRun, 3);
  assert.equal(frameQueue.size(), 1, 'game loop re-registered each drained frame');
  assert.deepEqual(game.updates.map((u) => u.ts), [58, 74, 90]);
});

test('m998 pump r2: host loop ticks interleaved at yields cannot add frames (paused loop + batched yields)', async () => {
  // Faithful reproduction of the r1 P1-1 hazard: a host loop that, whenever
  // the pump yields a macrotask, fires a tick that renders by draining the
  // same frame queue at the boot clock clamp floor. With the loop paused
  // (boot.stop) and yields batched every 12 frames, a 30-frame budget must
  // produce exactly 30 game updates with strictly increasing timestamps —
  // the r1 pump produced 45 with duplicated dt=0 timestamps here.
  const { win, boot, game } = createMockPage({ seed: 0 });
  win.setTimeout = (cb, ms) => new Promise((resolve) => {
    setTimeout(() => {
      // Host tick opportunity at every pump yield: if the loop were live it
      // would synchronously drain the queue here at the clamped instant.
      if (boot.loopLive === true) hostTick();
      cb();
      resolve();
    }, 0);
  });
  let loopLive = true;
  let extraTicks = 0;
  boot.loopLive = true;
  boot.stop = () => { boot.loopLive = false; loopLive = false; return true; };
  boot.start = () => { boot.loopLive = true; loopLive = true; return boot; };
  boot.render = () => { extraTicks += 1; boot.frameQueue.drain(boot.now()); };
  function hostTick() { boot.render(); }
  void loopLive;

  const result = await runPumpExpression(win, { frameMs: 16, budget: 30, yieldBatch: 12 }, null);
  assert.equal(result.ok, true);
  assert.equal(result.loopPaused, true);
  assert.equal(result.loopRestarted, true);
  assert.equal(result.yields, 2, 'macrotask yields only at frames 12 and 24');
  assert.equal(result.framesRun, 30);
  assert.equal(game.updates.length, 30, 'exactly the budget — no interleaved host drains');
  assert.equal(extraTicks, 0, 'paused host loop never rendered during the pump');
  assert.equal(boot.loopLive, true, 'host loop live again after the pump');
  for (let i = 1; i < game.updates.length; i += 1) {
    assert.equal(game.updates[i].ts - game.updates[i - 1].ts, 16, `exact 16ms step at ${i} — no duplicated dt=0 ticks`);
  }
});

test('m998 pump r2: batched yields — macrotask count grows with batches, not frames', async () => {
  const { win } = createMockPage({ seed: 0 });
  let macrotasks = 0;
  win.setTimeout = (cb) => new Promise((resolve) => {
    macrotasks += 1;
    setTimeout(() => { cb(); resolve(); }, 0);
  });
  const result = await runPumpExpression(win, { frameMs: 16, budget: 100, yieldBatch: 12 }, null);
  assert.equal(result.framesRun, 100);
  assert.equal(result.yields, 8, 'floor((100-1)/12) batched yields');
  assert.ok(macrotasks <= 8, `macrotasks=${macrotasks} — not one 0ms timer per frame`);
});

test('m998 pump r2: async until verdict stops at frame 1 as untilError (never awaited)', async () => {
  const page = createMockPage({ seed: 0 });
  const result = await runPumpExpression(
    page.win,
    { frameMs: 16, budget: 10 },
    '(async () => true)()',
  );
  assert.equal(result.ok, false);
  assert.match(result.untilError, /synchronous/);
  assert.equal(result.framesRun, 1, 'thenable verdict aborts immediately instead of hanging to budget/CDP timeout');
  assert.equal(result.untilMet, false);
  assert.equal(result.loopRestarted, true, 'loop still restarted on the error path');
});

test('m998 pump r2: boot without stop/start degrades to batched-yield defence only', async () => {
  const { win, boot, game } = createMockPage({ seed: 0 });
  delete boot.stop;
  delete boot.start;
  const result = await runPumpExpression(win, { frameMs: 16, budget: 5, yieldBatch: 12 }, null);
  assert.equal(result.loopPaused, false);
  assert.equal(result.loopRestarted, false);
  assert.equal(result.framesRun, 5);
  assert.equal(game.updates.length, 5, 'exact count still holds via microtask-only stretches');
});

test('m998 pump r2: frozen-driver resync hook is called with the final instant when exposed', async () => {
  const { win, boot } = createMockPage({ seed: 100 });
  const resyncCalls = [];
  boot.resyncFrozenDriver = (nowMs) => { resyncCalls.push(nowMs); };
  const result = await runPumpExpression(win, { frameMs: 16, budget: 5 }, null);
  assert.equal(result.driverResynced, true);
  assert.deepEqual(resyncCalls, [180], 'hook receives the pump-end instant (100 + 5*16)');
});

// ---------------------------------------------------------------------------
// Runner wiring (sanitize + executeRunnerSteps through fake CDP)
// ---------------------------------------------------------------------------

function createAdvanceFakeCdp(page) {
  const calls = [];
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
      if (method !== 'Runtime.evaluate') return {};
      if (expr.startsWith('window.__airSampleStepAdvance = ')) {
        page.win.__airSampleStepAdvance = JSON.parse(expr.slice('window.__airSampleStepAdvance = '.length).replace(/;$/, ''));
        return { result: { value: undefined } };
      }
      if (expr.startsWith('window.__airSampleStepAdvanceUntil = ')) {
        page.win.__airSampleStepAdvanceUntil = JSON.parse(expr.slice('window.__airSampleStepAdvanceUntil = '.length).replace(/;$/, ''));
        return { result: { value: undefined } };
      }
      if (expr === RUNNER_ADVANCE_EXPRESSION) {
        const previous = globalThis.window;
        globalThis.window = page.win;
        try {
          const fn = new Function('window', `return (${expr});`);
          const value = await fn(page.win);
          return { result: { value } };
        } finally {
          if (previous === undefined) delete globalThis.window;
          else globalThis.window = previous;
        }
      }
      return { result: { value: null } };
    },
  };
  return client;
}

test('m998 wiring: sanitizeStep accepts advance (type and action alias) and bounds until', () => {
  const byType = sanitizeStep({ type: 'advance', frames: 60, frameMs: 16.6666667 }, 0);
  assert.equal(byType.ok, true);
  assert.equal(byType.step.type, 'advance');
  assert.equal(byType.step.frames, 60);
  assert.equal(byType.step.until, null);

  const byAction = sanitizeStep({ action: 'advance', ms: 1000 }, 1);
  assert.equal(byAction.ok, true);
  assert.equal(byAction.step.type, 'advance');

  const bounded = sanitizeStep({ type: 'advance', until: 'x'.repeat(30000) }, 2);
  assert.equal(bounded.step.until.length, 20000);

  // Unknown types still refuse; action:"advance" does not rescue garbage types
  // that carry a valid type of their own (type wins).
  assert.equal(sanitizeStep({ type: 'teleport' }, 3).ok, false);
  assert.equal(sanitizeStep({ type: 'wait', action: 'advance', ms: 5 }, 4).step.type, 'wait');

  const list = sanitizeSteps([{ type: 'advance', frames: 2 }, { action: 'advance', frames: 3 }]);
  assert.deepEqual(list.map((e) => [e.ok, e.step && e.step.type]), [[true, 'advance'], [true, 'advance']]);
});

test('m998 wiring: executeRunnerSteps pumps exact frames and records framesRun/simNowMs/untilMet', async () => {
  assert.equal(RUNNER_ADVANCE_EXPRESSION, STEP_ADVANCE_EXPRESSION);
  const page = createMockPage({ seed: 0 });
  const cdp = createAdvanceFakeCdp(page);
  const out = await executeRunnerSteps({
    cdp, sessionId: 's1', width: 1000, height: 900, outDir: '/tmp/out',
    sleep: () => Promise.resolve(),
  }, sanitizeSteps([
    { type: 'advance', frames: 60, frameMs: 16.6666667 },
    { type: 'advance', ms: 160, frameMs: 16, until: 'document.getElementById("hud").textContent === "hop-4"' },
    { type: 'wait', ms: 1 },
  ]));
  assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
  assert.equal(out.steps[0].type, 'advance');
  assert.equal(out.steps[0].framesRun, 60);
  assert.equal(out.steps[0].untilMet, false);
  // r2 evidence surfaced additively by the runner.
  assert.equal(out.steps[0].scrubbed, true);
  assert.equal(out.steps[0].drainedFrames, 60);
  assert.equal(out.steps[0].loopPaused, true);
  assert.equal(out.steps[0].loopRestarted, true);
  assert.equal(out.steps[0].driverResynced, false);
  assert.ok(Math.abs(out.steps[0].simNowMs - 60 * 16.6666667) < 1, String(out.steps[0].simNowMs));
  // Second step: from ~1000ms, budget 10 frames (160ms) but until fires when
  // hop reaches 4 — already true at frame 1 (clock ~1016ms, hop 10)... the
  // predicate compares exact text, so it fires only if a frame lands where
  // floor(ts/100) === 4 — it never does past 1000ms; budget bounds it.
  assert.equal(out.steps[1].framesRun, 10);
  assert.equal(out.steps[1].untilMet, false);
  assert.equal(out.steps[2].type, 'wait');
  assert.equal(out.steps[2].ok, true);
  // The pump expression was sent exactly once per advance step, staged first.
  const exprs = cdp.calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params.expression || ''));
  assert.equal(exprs.filter((e) => e === STEP_ADVANCE_EXPRESSION).length, 2);
  assert.ok(exprs[0].startsWith('window.__airSampleStepAdvance = '));
  assert.ok(exprs[1].startsWith('window.__airSampleStepAdvanceUntil = '));
  assert.equal(exprs[2], STEP_ADVANCE_EXPRESSION);
});

test('m998 wiring: until-met advance records untilMet true and stops before the budget', async () => {
  const page = createMockPage({ seed: 0 });
  const cdp = createAdvanceFakeCdp(page);
  const out = await executeRunnerSteps({
    cdp, sessionId: 's1', width: 1000, height: 900, outDir: '/tmp/out',
    sleep: () => Promise.resolve(),
  }, sanitizeSteps([
    { type: 'advance', frameMs: 16, until: 'document.getElementById("hud").textContent === "hop-2"' },
  ]));
  assert.equal(out.steps[0].ok, true);
  assert.equal(out.steps[0].untilMet, true);
  // hop-2 first appears at ts=208 (frame 13): floor(208/100) === 2.
  assert.equal(out.steps[0].framesRun, 13);
  assert.ok(out.steps[0].framesRun < STEP_ADVANCE_DEFAULT_MAX_FRAMES);
});

test('m998 wiring: throwing until and CDP failures record ok:false with evidence, run continues', async () => {
  const page = createMockPage({ seed: 0 });
  const cdp = createAdvanceFakeCdp(page);
  const out = await executeRunnerSteps({
    cdp, sessionId: 's1', width: 1000, height: 900, outDir: '/tmp/out',
    sleep: () => Promise.resolve(),
  }, sanitizeSteps([
    { type: 'advance', frames: 5, frameMs: 16, until: '(() => { throw new Error("nope"); })()' },
    { type: 'wait', ms: 1 },
  ]));
  assert.equal(out.steps[0].ok, false);
  assert.match(out.steps[0].error, /nope/);
  assert.equal(out.steps[0].framesRun, 1);
  assert.equal(out.steps[1].ok, true, 'later steps still run after an advance failure');
  assert.equal(out.stepsPass, false);
});

test('m998 wiring r2: frames:0 + until runs to maxFrames (pinned semantics)', async () => {
  // No nominal duration + predicate => the predicate (or the maxFrames cap,
  // default 600) bounds the run. A never-true predicate with frames:0 must
  // run exactly maxFrames; an explicit maxFrames caps it lower.
  const page = createMockPage({ seed: 0 });
  const cdp = createAdvanceFakeCdp(page);
  const out = await executeRunnerSteps({
    cdp, sessionId: 's1', width: 1000, height: 900, outDir: '/tmp/out',
    sleep: () => Promise.resolve(),
  }, sanitizeSteps([
    { type: 'advance', frames: 0, frameMs: 16, maxFrames: 25, until: 'false' },
  ]));
  assert.equal(out.steps[0].ok, true, JSON.stringify(out.steps));
  assert.equal(out.steps[0].framesRun, 25, 'frames:0 + until is bounded by maxFrames, not by frames');
  assert.equal(out.steps[0].untilMet, false);

  const plan = resolveAdvancePlan({ frames: 0, until: 'false' });
  assert.equal(plan.frames, 0);
  assert.equal(plan.maxFrames, STEP_ADVANCE_DEFAULT_MAX_FRAMES, 'default cap 600 applies when maxFrames omitted');
});

test('m998 wiring r2: live boot evidence — scrubbed:false surfaces and detail says clock not scrubbed', async () => {
  const page = createMockPage({ seed: 0 });
  delete page.boot.setVirtualTime;
  const cdp = createAdvanceFakeCdp(page);
  const out = await executeRunnerSteps({
    cdp, sessionId: 's1', width: 1000, height: 900, outDir: '/tmp/out',
    sleep: () => Promise.resolve(),
  }, sanitizeSteps([{ type: 'advance', frames: 5, frameMs: 16 }]));
  assert.equal(out.steps[0].ok, true, JSON.stringify(out.steps));
  assert.equal(out.steps[0].scrubbed, false, 'consumers can tell the clock was not scrubbed (simNowMs is a wall reading)');
  assert.match(out.steps[0].detail, /clock not scrubbed/);
  assert.equal(out.steps[0].framesRun, 5);
});

test('m1485 pump: advance ms not a multiple of frameMs lands exactly on start + ms (900 at 16ms = 56 x 16 + 4)', async () => {
  const plan = resolveAdvancePlan({ ms: 900, frameMs: 16 });
  assert.equal(plan.frames, 57, 'ceil(900 / 16) = 57 frames');
  assert.equal(plan.exactMsTarget, 900, 'ms-derived frame budget carries the exact target');
  const { win, game, getNow } = createMockPage({ seed: 1000 });
  const result = await runPumpExpression(win, {
    frameMs: plan.frameMs,
    budget: plan.frames,
    frames: plan.frames,
    ms: plan.ms,
    exactMs: plan.exactMsTarget,
  }, null);
  assert.equal(result.ok, true);
  assert.equal(result.framesRun, 57);
  assert.equal(result.simNowMs, 1900, 'start 1000 + 900 exact (no 912 lattice overshoot)');
  assert.equal(getNow(), 1900);
  assert.equal(game.updates.length, 57);
  assert.equal(game.updates[56].ts, 1900);
  assert.equal(game.updates[56].ts - game.updates[55].ts, 4, 'final frame advances only the 4ms remainder');
  for (let i = 1; i < 56; i += 1) {
    assert.equal(game.updates[i].ts - game.updates[i - 1].ts, 16, `full 16ms frame at ${i}`);
  }
  // Explicit `frames` keeps the legacy per-frame target (exactMsTarget null);
  // ms not supplied also yields null.
  assert.equal(resolveAdvancePlan({ frames: 5, frameMs: 16 }).exactMsTarget, null);
  assert.equal(resolveAdvancePlan({ frames: 5, ms: 900, frameMs: 16 }).exactMsTarget, null);
  // The staged plan run-sample hands to the page carries exactMs.
  assert.match(RUNNER_ADVANCE_EXPRESSION, /plan\.exactMs/);
});

test('m1485 P1-2 pump: already-stopped loop stays stopped (no boot.start), running loop is restored', async () => {
  // Case A: loop already stopped by executeRunnerSteps' frozen pause
  // (boot.started === false, boot.stop() returns false). The advance pump
  // must NOT restart it (otherwise a live host rAF drifts the clock).
  const stoppedPage = createMockPage({ seed: 1000 });
  stoppedPage.boot.started = false;
  stoppedPage.boot.stop = () => { stoppedPage.boot.stopCalls += 1; return false; };
  let stoppedStartCalls = 0;
  stoppedPage.boot.start = () => { stoppedStartCalls += 1; stoppedPage.boot.started = true; return stoppedPage.boot; };
  const stoppedResult = await runPumpExpression(stoppedPage.win, { frameMs: 16, budget: 5 }, null);
  assert.equal(stoppedResult.ok, true);
  assert.equal(stoppedResult.framesRun, 5);
  assert.equal(stoppedResult.simNowMs, 1080);
  assert.equal(stoppedResult.loopWasStarted, false);
  assert.equal(stoppedResult.loopPaused, false, 'already-stopped loop is not reported as newly paused');
  assert.equal(stoppedResult.loopRestarted, false, 'already-stopped loop must not be restarted');
  assert.equal(stoppedPage.boot.stopCalls, 1);
  assert.equal(stoppedStartCalls, 0, 'boot.start() never called for an already-stopped loop');
  assert.equal(stoppedPage.boot.started, false);
  assert.equal(stoppedPage.game.updates.length, 5, 'frames still drained deterministically at exact targets');

  // Case B: running loop (boot.started === true) is paused and restored once.
  const runningPage = createMockPage({ seed: 1000 });
  runningPage.boot.started = true;
  runningPage.boot.stop = () => { runningPage.boot.stopCalls += 1; runningPage.boot.started = false; return true; };
  let runningStartCalls = 0;
  runningPage.boot.start = () => { runningStartCalls += 1; runningPage.boot.started = true; return runningPage.boot; };
  const runningResult = await runPumpExpression(runningPage.win, { frameMs: 16, budget: 5 }, null);
  assert.equal(runningResult.ok, true);
  assert.equal(runningResult.loopWasStarted, true);
  assert.equal(runningResult.loopPaused, true);
  assert.equal(runningResult.loopRestarted, true);
  assert.equal(runningPage.boot.stopCalls, 1);
  assert.equal(runningStartCalls, 1);
  assert.equal(runningPage.boot.started, true);

  // Case C: legacy mock boot without a `started` flag whose stop() returns
  // true keeps the old pause/restart contract.
  const legacyPage = createMockPage({ seed: 1000 });
  delete legacyPage.boot.started;
  const legacyResult = await runPumpExpression(legacyPage.win, { frameMs: 16, budget: 3 }, null);
  assert.equal(legacyResult.loopWasStarted, true);
  assert.equal(legacyResult.loopPaused, true);
  assert.equal(legacyResult.loopRestarted, true);
  assert.equal(legacyPage.boot.stopCalls, 1);
  assert.equal(legacyPage.boot.startCalls, 1);
});

test('m998 wiring: shapeStepResult carries advance evidence additively and junk-safe', () => {
  const shaped = shapeStepResult({
    index: 2, type: 'advance', ok: true, framesRun: 60.9, simNowMs: 1000.4, untilMet: true, elapsedMs: 12,
    scrubbed: false, drainedFrames: 60.9, loopPaused: true, loopRestarted: true, driverResynced: true,
  });
  assert.equal(shaped.framesRun, 60);
  assert.equal(shaped.simNowMs, 1000);
  assert.equal(shaped.untilMet, true);
  assert.equal(shaped.scrubbed, false);
  assert.equal(shaped.drainedFrames, 60);
  assert.equal(shaped.loopPaused, true);
  assert.equal(shaped.loopRestarted, true);
  assert.equal(shaped.driverResynced, true);
  const junk = shapeStepResult({
    index: 0, type: 'wait', ok: true, framesRun: Number.NaN, simNowMs: 'soon', untilMet: 'yes',
    scrubbed: 'yes', drainedFrames: -1, loopPaused: 1, loopRestarted: null, driverResynced: 'true',
  });
  assert.equal('framesRun' in junk, false);
  assert.equal('simNowMs' in junk, false);
  assert.equal('untilMet' in junk, false);
  assert.equal('scrubbed' in junk, false);
  assert.equal('drainedFrames' in junk, false);
  assert.equal('loopPaused' in junk, false);
  assert.equal('loopRestarted' in junk, false);
  assert.equal('driverResynced' in junk, false);
});

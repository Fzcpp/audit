// M372: pure-Node toothy tests for the sweep-safe trajectories consumed by
// tools/m2/local-sweep.mjs (M368 runner). No Chrome/Playwright is launched:
// a Playwright-shaped fake driver drives the real M356 collector and the real
// M349 section builder end-to-end.
//
// Coverage:
//   1) boxhead sweep stage-lock waits for ANY declared adaptive-quality tier
//      width (390/331/280/234, grounded in games/boxhead gameDemo.ts QUALITY
//      scales + Three setSize floor), while GAME_STEPS keeps the M310 tier0
//      pin untouched;
//   2) crossy-road sweep ends on the paused overlay (#pause) and never clicks
//      the standalone hub-exit control (#pause-exit -> exitToHub history.back
//      to about:blank in a fresh context), while GAME_STEPS keeps the M310
//      step untouched;
//   3) the local sweep runs all nine games clean through getSweepSteps and
//      actually hands the tier selector / paused wait to the page;
//   4) the white-screen probe stays fail-closed: a genuine blank document on
//      crossy-road (or any game) still yields whiteScreens=1, measured=true,
//      allZero=false, ok=false; a failed paused-visible wait fails the game
//      closed instead of passing silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOXHEAD_STEPS,
  BOXHEAD_SWEEP_QUALITY_SCALES,
  BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR,
  BOXHEAD_SWEEP_STEPS,
  CROSSY_ROAD_STEPS,
  CROSSY_ROAD_SWEEP_STEPS,
  GAME_ENTRY,
  GAME_STEPS,
  M2_GAMES,
  M2_VIEWPORT,
  SWEEP_GAME_STEPS,
  assertValidSteps,
  getGameSteps,
  getSweepSteps,
} from '../../tools/m2/trajectories.mjs';
import { runLocalSweep } from '../../tools/m2/local-sweep.mjs';
import { resolveGamesRoot } from '../../tools/m2/run-m2-dual.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';
import { M2_PAGEERROR_FORMAL_GAMES } from '../../tools/m2/pageerror-formal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const NINE = Object.freeze([...M2_PAGEERROR_FORMAL_GAMES]);
const HUB_EXIT_SELECTORS = Object.freeze(['#pause-exit', '#exit-btn', '#boot-exit']);

// ---------------------------------------------------------------------------
// Fake Playwright-shaped page / context / browser (EventEmitter, no Chrome)
// ---------------------------------------------------------------------------

function notWhiteProbe(overrides = {}) {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 12,
    rootTextLength: 12,
    contentElementCount: 3,
    ...overrides,
  };
}

function whiteProbe(overrides = {}) {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 0,
    rootTextLength: 0,
    contentElementCount: 0,
    ...overrides,
  };
}

function parseGameIdFromUrl(url) {
  const clean = String(url).split(/[?#]/)[0];
  const parts = clean.split('/').filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : null;
}

function planForPage(page) {
  const cfg = page.config || {};
  if (cfg.plans && page.gameId && cfg.plans[page.gameId]) return cfg.plans[page.gameId];
  return {};
}

class FakePage extends EventEmitter {
  constructor({ config = {}, contextIndex = 0 }) {
    super();
    this.config = config;
    this.contextIndex = contextIndex;
    this.gameId = null;
    this.gotoCalls = [];
    this.waitForSelectorCalls = [];
    this.clickedSelectors = [];
    this.hoveredSelectors = [];
    this.keyPresses = [];
    const page = this;
    this.keyboard = {
      async press(key) {
        page.keyPresses.push(key);
      },
    };
    this.mouse = {
      async move() {},
    };
  }

  async addInitScript() {}

  async evaluate(fn) {
    const fnName = fn && typeof fn === 'function' ? fn.name : '';
    const plan = planForPage(this);
    if (fn === installUnhandledRejectionHookInPage || fnName === 'installUnhandledRejectionHookInPage') {
      return { installed: true, already: false };
    }
    if (fn === readUnhandledRejectionsInPage || fnName === 'readUnhandledRejectionsInPage') {
      const events = typeof plan.rejections === 'function' ? plan.rejections(this) : (plan.rejections || []);
      return { installed: true, events: events.map((item) => ({ ...item })) };
    }
    if (fn === whiteScreenProbeInPage || fnName === 'whiteScreenProbeInPage') {
      const probe = typeof plan.probe === 'function' ? plan.probe(this) : plan.probe;
      return probe ? { ...probe } : notWhiteProbe();
    }
    return null;
  }

  async goto(url) {
    this.gameId = parseGameIdFromUrl(url);
    this.gotoCalls.push({ url });
    const plan = planForPage(this);
    if (plan.gotoThrows) throw new Error(plan.gotoThrows);
    if (plan.gotoStatus !== undefined) return { status: () => plan.gotoStatus, url: () => url };
    return { status: () => 200, url: () => url };
  }

  async waitForSelector(selector, opts) {
    this.waitForSelectorCalls.push({ selector, opts });
    const plan = planForPage(this);
    if (typeof plan.waitForThrows === 'function' && plan.waitForThrows(selector)) {
      throw new Error(`waitForSelector timeout: ${selector}`);
    }
    if (plan.waitForThrows === true) throw new Error(`waitForSelector timeout: ${selector}`);
    return {};
  }

  async waitForTimeout() {
    return Promise.resolve();
  }

  locator(selector) {
    const page = this;
    return {
      first() {
        return {
          async click() {
            page.clickedSelectors.push(selector);
            const plan = planForPage(page);
            if (plan.clickThrows === true) throw new Error(`click failed: ${selector}`);
            if (typeof plan.clickThrows === 'function' && plan.clickThrows({ selector, page })) {
              throw new Error(`click failed: ${selector}`);
            }
          },
          async hover() {
            page.hoveredSelectors.push(selector);
          },
        };
      },
    };
  }
}

class FakeContext extends EventEmitter {
  constructor({ config = {}, contextIndex = 0 }) {
    super();
    this.config = config;
    this.contextIndex = contextIndex;
    this.page = null;
    this.closeCalls = 0;
  }

  async newPage() {
    this.page = new FakePage({ config: this.config, contextIndex: this.contextIndex });
    return this.page;
  }

  async close() {
    this.closeCalls += 1;
    this.emit('close');
  }
}

function createFakeWorld(config = {}) {
  const world = {
    contexts: [],
    browser: {
      async newContext() {
        const ctx = new FakeContext({ config, contextIndex: world.contexts.length });
        world.contexts.push(ctx);
        return ctx;
      },
    },
  };
  return world;
}

function traceFor(report, gameId) {
  const trace = report.traces.find((item) => item.gameId === gameId);
  assert.ok(trace, `expected trace for ${gameId}`);
  return trace;
}

function perGameEntry(report, gameId) {
  const entry = report.pageErrors.perGame.find((item) => item.gameId === gameId);
  assert.ok(entry, `expected perGame entry for ${gameId}`);
  return entry;
}

// ---------------------------------------------------------------------------
// 1) Grounded sweep trajectory data (pure Node, no browser/games needed)
// ---------------------------------------------------------------------------

test('M372 boxhead sweep stage-lock accepts every declared adaptive-quality tier width (grounded in QUALITY scales)', () => {
  assert.deepEqual([...BOXHEAD_SWEEP_QUALITY_SCALES], [1, 0.85, 0.72, 0.6]);
  assert.equal(Object.isFrozen(BOXHEAD_SWEEP_QUALITY_SCALES), true);
  const widths = BOXHEAD_SWEEP_QUALITY_SCALES.map((scale) => Math.floor(M2_VIEWPORT.width * scale));
  assert.deepEqual(widths, [390, 331, 280, 234], 'floor(390 * scale) must match Three setSize floor at DPR1');
  assert.equal(BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR,
    '#stage[width="390"], #stage[width="331"], #stage[width="280"], #stage[width="234"]');

  assert.equal(Object.isFrozen(BOXHEAD_SWEEP_STEPS), true);
  assert.equal(BOXHEAD_SWEEP_STEPS.length, BOXHEAD_STEPS.length, 'same step count as the shared boxhead trajectory');
  assert.equal(assertValidSteps('boxhead', BOXHEAD_SWEEP_STEPS), true);
  const lock = BOXHEAD_SWEEP_STEPS[0];
  assert.equal(lock.name, 'stage-lock');
  assert.equal(lock.action, 'waitFor', 'readiness wait stays a waitFor step (handed to executeStepAction visible wait)');
  assert.equal(lock.expect, BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR);
  for (const width of widths) {
    assert.ok(lock.expect.split(',').map((part) => part.trim()).includes(`#stage[width="${width}"]`),
      `tier width ${width} must be an exact selector alternative`);
  }
  assert.equal(Object.isFrozen(lock), true);
  // Every other step is byte-identical to the shared M310 trajectory.
  assert.deepEqual(BOXHEAD_SWEEP_STEPS.slice(1), BOXHEAD_STEPS.slice(1));
  assert.deepEqual(BOXHEAD_SWEEP_STEPS.map((s) => s.name), BOXHEAD_STEPS.map((s) => s.name));

  // Shared GAME_STEPS keeps the M310 tier0 pin (m310 test is out of scope and
  // pins the exact string); the sweep must not silently rewrite GAME_STEPS.
  assert.equal(getGameSteps('boxhead')[0].expect, '#stage[width="390"]');
  assert.notEqual(getSweepSteps('boxhead')[0].expect, getGameSteps('boxhead')[0].expect);
});

test('M372 crossy-road sweep ends on the visible paused overlay and drops standalone #pause-exit navigation', () => {
  const shared = getGameSteps('crossy-road');
  const sweep = getSweepSteps('crossy-road');
  assert.equal(assertValidSteps('crossy-road', sweep), true);
  assert.equal(Object.isFrozen(sweep), true);
  assert.equal(sweep.length, shared.length, 'step count preserved (last step replaced, not dropped)');

  // Shared GAME_STEPS keeps the M310 #pause-exit step untouched.
  const sharedExit = shared[shared.length - 1];
  assert.equal(sharedExit.name, 'exit-to-menu');
  assert.equal(sharedExit.action, 'click');
  assert.equal(sharedExit.selector, '#pause-exit');

  // Sweep steps never target a hub-exit / standalone navigation control.
  for (const s of sweep) {
    for (const exitSel of HUB_EXIT_SELECTORS) {
      assert.notEqual(s.selector, exitSel, `${s.name} must not click ${exitSel}`);
      assert.notEqual(s.expect, exitSel, `${s.name} must not wait on ${exitSel}`);
    }
  }
  assert.equal(sweep.some((s) => s.action === 'click' && /exit/.test(String(s.selector))), false,
    'no click step may target an exit control in the sweep trajectory');
  // The prefix through pause-again is identical to the shared trajectory.
  assert.deepEqual(sweep.slice(0, -1), shared.slice(0, -1));
  assert.equal(sweep[sweep.length - 2].name, 'pause-again');
  const tail = sweep[sweep.length - 1];
  assert.equal(tail.name, 'paused-visible');
  assert.equal(tail.action, 'waitFor');
  assert.equal(tail.expect, '#pause', '#pause is unhidden by setState(paused) in the shipped game');
  assert.equal(Object.isFrozen(tail), true);
  // Negative control: the old final exit click would fail the teeth above.
  assert.equal(HUB_EXIT_SELECTORS.includes(sharedExit.selector), true);
});

test('M372 sweep map: seven unchanged games reuse GAME_STEPS arrays; only boxhead/crossy-road differ; unknown game rejects', () => {
  assert.equal(Object.isFrozen(SWEEP_GAME_STEPS), true);
  assert.deepEqual(Object.keys(SWEEP_GAME_STEPS).sort(), [...M2_GAMES].sort());
  for (const gameId of M2_GAMES) {
    const sweep = getSweepSteps(gameId);
    assert.equal(assertValidSteps(gameId, sweep), true, `${gameId} sweep trajectory validates`);
    assert.ok(sweep.length >= 5, `${gameId} keeps the >=5 step guard`);
    if (gameId === 'boxhead') {
      assert.equal(sweep, BOXHEAD_SWEEP_STEPS);
      assert.notEqual(sweep, GAME_STEPS.boxhead);
    } else if (gameId === 'crossy-road') {
      assert.equal(sweep, CROSSY_ROAD_SWEEP_STEPS);
      assert.notEqual(sweep, GAME_STEPS['crossy-road']);
    } else {
      assert.equal(sweep, getGameSteps(gameId), `${gameId} shares the exact GAME_STEPS array`);
    }
  }
  assert.throws(() => getSweepSteps('nope'), /Unsupported M2 game: nope/);
});

test('M372 grounding: shipped boxhead/crossy-road sources back the sweep trajectories (skips without games root)', (t) => {
  let root;
  try {
    root = resolveGamesRoot(undefined);
  } catch {
    t.skip('external games sibling/outer repo not present in this checkout');
    return;
  }
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/g, '\n');

  // boxhead: QUALITY scale table + Three setSize floor define the tier widths.
  const demo = read('boxhead/src/demo/gameDemo.ts');
  assert.ok(demo.includes("renderer.domElement.id = 'stage'"));
  const qualityBlock = demo.slice(demo.indexOf('const QUALITY = ['), demo.indexOf('];', demo.indexOf('const QUALITY = [')));
  const scales = [...qualityBlock.matchAll(/scale:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(scales, [...BOXHEAD_SWEEP_QUALITY_SCALES], 'boxhead QUALITY scales still match the sweep tier table');
  assert.ok(demo.includes('renderer.setSize(v.w, v.h)'), 'layout writes the canvas backing size from the menu viewport');
  assert.ok(demo.includes('capLocked = true'), 'adaptive-quality lock path exists');
  assert.ok(demo.includes('if (!auto || capLocked) return;'));
  const builtDemo = read('boxhead/site/demo/game-demo.js');
  assert.ok(builtDemo.includes('canvas.width = Math.floor(width * _pixelRatio)'), 'Three setSize floors width*pixelRatio into the canvas width attribute');
  const defaults = read('boxhead/site/ui/core.js');
  assert.ok(defaults.includes('renderScale: 1'), 'default renderScale is 1');
  assert.ok(defaults.includes('autoQuality: true'), 'autoQuality defaults on');
  assert.ok(read('boxhead/site/ui/game.css').includes('#stage {'), 'stage canvas CSS exists');

  // crossy-road: #pause-exit runs exitToHub -> history.back() outside iframe;
  // #pause is unhidden in paused state.
  const html = read('crossy-road/site/game.html');
  assert.ok(html.includes('id="pause-exit"'));
  assert.ok(html.includes('id="pause" hidden'));
  const main = read('crossy-road/src/main.ts');
  assert.ok(main.includes('pauseExitBtn.addEventListener(\'click\', exitToHub)'));
  assert.ok(main.includes('if (history.length > 1) history.back();'), 'standalone exit navigates back out of the app');
  assert.ok(main.includes('pauseEl.hidden = next !== \'paused\''), 'paused state unhides #pause');
  assert.ok(main.includes('window.parent.postMessage({ type: \'lowpoly:exit\''), 'iframe parent gets postMessage instead of navigation');
});

// ---------------------------------------------------------------------------
// 2) Local sweep end-to-end with the sweep-safe default trajectory
// ---------------------------------------------------------------------------

test('M372 local sweep nine-game clean run uses sweep-safe steps: boxhead tier wait, crossy-road paused overlay, no exit click', async () => {
  const world = createFakeWorld();
  const report = await runLocalSweep({ browser: world.browser });

  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true);
  assert.equal(report.pageErrors.allZero, true);
  assert.deepEqual(report.pageErrors.missingGames, []);
  assert.equal(report.pageErrors.whiteScreenCount, 0);
  assert.equal(world.contexts.length, NINE.length);

  for (let i = 0; i < NINE.length; i += 1) {
    const gameId = NINE[i];
    const trace = traceFor(report, gameId);
    const ctx = world.contexts[i];
    const sweepSteps = getSweepSteps(gameId);
    assert.equal(trace.expectedSteps, sweepSteps.length, `${gameId} expectedSteps from getSweepSteps`);
    assert.equal(trace.steps.length, sweepSteps.length, `${gameId} all sweep steps run`);
    assert.deepEqual(trace.steps.map((s) => s.name), sweepSteps.map((s) => s.name));
    assert.ok(trace.steps.every((s) => s.ok === true), `${gameId} steps all ok`);
    assert.equal(trace.completedArm, true);
    for (const exitSel of HUB_EXIT_SELECTORS) {
      assert.equal(ctx.page.clickedSelectors.includes(exitSel), false, `${gameId} never clicks ${exitSel}`);
    }
    assert.equal(perGameEntry(report, gameId).measured, true, `${gameId} measured`);
  }

  // boxhead: the page really received the tier-set stage-lock wait.
  const boxCtx = world.contexts[NINE.indexOf('boxhead')];
  const boxStepWait = boxCtx.page.waitForSelectorCalls.find((call) => call.selector === BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR);
  assert.ok(boxStepWait, 'boxhead stage-lock waitForSelector must use the adaptive-quality tier selector');
  assert.equal(boxStepWait.opts.state, 'visible');
  assert.equal(boxCtx.page.waitForSelectorCalls.some((call) => call.selector === '#stage[width="390"]'), false,
    'sweep must not wait on the tier0-only selector alone');

  // crossy-road: no #pause-exit click; final paused-visible wait targets #pause.
  const crossyCtx = world.contexts[NINE.indexOf('crossy-road')];
  assert.equal(crossyCtx.page.clickedSelectors.includes('#pause-exit'), false);
  assert.ok(crossyCtx.page.clickedSelectors.includes('#pause-btn'));
  const pauseWait = crossyCtx.page.waitForSelectorCalls.find((call) => call.selector === '#pause');
  assert.ok(pauseWait, 'paused-visible wait must target #pause');
  assert.equal(pauseWait.opts.state, 'visible');
  assert.equal(crossyCtx.page.gotoCalls.length, 1, 'crossy-road sweep performs only the initial navigation');
});

// ---------------------------------------------------------------------------
// 3) Fail-closed teeth: genuine white screens and failed safe steps stay red
// ---------------------------------------------------------------------------

test('M372 fail-closed: a genuine blank document on crossy-road still flags whiteScreens=1 and fails the sweep red', async () => {
  const world = createFakeWorld({
    plans: { 'crossy-road': { probe: whiteProbe() } },
  });
  const report = await runLocalSweep({ browser: world.browser });

  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false, 'sweep must NOT turn green on a genuine white screen');
  assert.equal(report.pageErrors.allZero, false);
  assert.equal(report.pageErrors.whiteScreenCount, 1);
  assert.deepEqual(report.pageErrors.missingGames, [], 'white screen is measured, not missing');
  const entry = perGameEntry(report, 'crossy-road');
  assert.equal(entry.measured, true);
  assert.equal(entry.whiteScreens, 1);
  const trace = traceFor(report, 'crossy-road');
  assert.equal(trace.completedArm, true);
  assert.equal(trace.whiteScreens.length, 1);
  assert.equal(trace.whiteScreens[0].kind, 'white-screen');
  assert.equal(trace.whiteScreens[0].bodyTextLength, 0);
  assert.equal(trace.whiteScreens[0].contentElementCount, 0);
  for (const gameId of NINE) {
    if (gameId === 'crossy-road') continue;
    assert.equal(perGameEntry(report, gameId).whiteScreens, 0, `${gameId} stays clean`);
  }
});

test('M372 fail-closed: a failed paused-visible wait marks crossy-road unmeasured instead of passing silently', async () => {
  const world = createFakeWorld({
    plans: {
      'crossy-road': {
        waitForThrows: (selector) => selector === '#pause',
      },
    },
  });
  const report = await runLocalSweep({ browser: world.browser });

  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.pageErrors.missingGames, ['crossy-road']);
  const trace = traceFor(report, 'crossy-road');
  assert.equal(trace.steps.length, getSweepSteps('crossy-road').length);
  const last = trace.steps[trace.steps.length - 1];
  assert.equal(last.name, 'paused-visible');
  assert.equal(last.ok, false);
  assert.match(last.error.message, /waitForSelector timeout: #pause/);
  assert.deepEqual(report.pageErrors.missingReasons['crossy-road'], ['native:failed-step']);
  assert.equal(perGameEntry(report, 'crossy-road').measured, false);
  for (const gameId of NINE) {
    if (gameId === 'crossy-road') continue;
    assert.equal(perGameEntry(report, gameId).measured, true, `${gameId} still measured`);
  }
});

// ---------------------------------------------------------------------------
// 4) Source wiring teeth
// ---------------------------------------------------------------------------

test('M372 wiring teeth: local-sweep.mjs default steps come from getSweepSteps (a revert to GAME_STEPS goes red)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'local-sweep.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(src.includes('getSweepSteps,'), 'local-sweep imports getSweepSteps');
  assert.ok(src.includes('getSweepSteps(gameId).map'), 'local-sweep builds default specs from getSweepSteps');
  assert.equal(src.includes('getGameSteps'), false, 'local-sweep must not fall back to the shared GAME_STEPS accessor');

  const trajSrc = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'trajectories.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  for (const token of [
    'export const BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR',
    'export const BOXHEAD_SWEEP_STEPS',
    'export const CROSSY_ROAD_SWEEP_STEPS',
    'export const SWEEP_GAME_STEPS',
    'export function getSweepSteps',
  ]) {
    assert.ok(trajSrc.includes(token), `trajectories.mjs must export ${token}`);
  }
  assert.ok(trajSrc.includes("step('paused-visible', 'waitFor', { expect: '#pause' })"));
  assert.ok(trajSrc.includes('getSweepSteps(gameId)'));
});

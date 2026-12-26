// M385: pure-Node toothy tests wiring the M372 sweep-safe trajectories
// (getSweepSteps) into the M364 formal-window default pageerror sweep driver.
// No Chrome/Playwright process is launched: a Playwright-shaped fake page drives
// the real default driver, the real M356 collector and the real M349 section
// builder end-to-end. No reports/ or out/ file is written and no threshold is
// relaxed.
//
// Coverage:
//   1) the default runPageErrorSweep driver executes getSweepSteps(gameId) for
//      all nine games: boxhead waits for any declared adaptive-quality tier
//      width (not the tier0-only #stage[width="390"] pin) and crossy-road ends on
//      the paused #pause overlay without clicking standalone #pause-exit;
//      entry/readySelector behavior is unchanged;
//   2) shared GAME_STEPS keeps the M310 pins untouched (boxhead tier0 stage-lock,
//      crossy-road #pause-exit) and only boxhead/crossy-road have sweep variants;
//   3) wiring teeth: reverting the formal sweep driver to buildGameSpec /
//      getGameSteps goes red; the out-of-scope local-dual-run buildGameSpec
//      exposure (still getGameSteps) is recorded explicitly;
//   4) fail-closed: failed sweep steps (boxhead tier wait, crossy paused wait),
//      genuine white screens and goto failures stay unmeasured/red, never green;
//   5) returned results are deep-frozen independent snapshots and the frozen
//      sweep trajectory arrays are never mutated.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import {
  createM2FormalWindowDrivers,
  M2FormalWindowDriverError,
} from '../../tools/m2/formal-window-drivers.mjs';
import {
  M2_FORMAL_GAMES,
} from '../../tools/m2/formal-gate-schema.mjs';
import {
  buildM2PageErrorSection,
} from '../../tools/m2/pageerror-formal.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';
import {
  BOXHEAD_STEPS,
  BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR,
  BOXHEAD_SWEEP_STEPS,
  CROSSY_ROAD_STEPS,
  CROSSY_ROAD_SWEEP_STEPS,
  GAME_ENTRY,
  GAME_STEPS,
  M2_GAMES,
  assertValidSteps,
  getGameSteps,
  getSweepSteps,
} from '../../tools/m2/trajectories.mjs';
import {
  READY_SELECTORS,
  buildGameSpec,
} from '../../tools/m2/local-dual-run.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const NINE = Object.freeze([...M2_FORMAL_GAMES]);
const HUB_EXIT_SELECTORS = Object.freeze(['#pause-exit', '#exit-btn', '#boot-exit']);
const SERVER_URL = 'http://127.0.0.1:4567';

// ---------------------------------------------------------------------------
// Fake Playwright-shaped page / context / browser (EventEmitter, no Chrome)
// ---------------------------------------------------------------------------

function notWhiteProbe() {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 42,
    rootTextLength: 42,
    contentElementCount: 3,
  };
}

function whiteProbe() {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 0,
    rootTextLength: 0,
    contentElementCount: 0,
  };
}

class FakePage extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = config;
    this.evaluateCalls = [];
    this.addInitScriptCalls = [];
    this.gotoCalls = [];
    this.waitForSelectorCalls = [];
    this.waitForTimeouts = [];
    this.clickedSelectors = [];
    this.hoveredSelectors = [];
    this.keyPresses = [];
    this.mouseMoves = [];
    const page = this;
    this.keyboard = {
      async press(key) {
        page.keyPresses.push(key);
      },
    };
    this.mouse = {
      async move(x, y) {
        page.mouseMoves.push([x, y]);
      },
    };
  }

  async addInitScript(fn) {
    this.addInitScriptCalls.push(fn);
  }

  async evaluate(fn) {
    this.evaluateCalls.push(fn && fn.name);
    if (fn === installUnhandledRejectionHookInPage) return { installed: true, already: false };
    if (fn === readUnhandledRejectionsInPage) return { installed: true, events: [] };
    if (fn === whiteScreenProbeInPage) {
      return typeof this.config.probe === 'function' ? this.config.probe() : (this.config.probe || notWhiteProbe());
    }
    throw new Error(`fake page: unexpected evaluate ${fn && fn.name}`);
  }

  async goto(url, opts) {
    this.gotoCalls.push({ url, opts });
    if (this.config.gotoThrows) throw new Error(this.config.gotoThrows);
    return { status: () => 200, url: () => url };
  }

  async waitForTimeout(ms) {
    this.waitForTimeouts.push(ms);
  }

  async waitForSelector(selector, opts) {
    this.waitForSelectorCalls.push({ selector, opts });
    if (typeof this.config.waitForThrows === 'function' && this.config.waitForThrows(selector, opts)) {
      throw new Error(`waitForSelector timeout: ${selector}`);
    }
    return {};
  }

  locator(selector) {
    const page = this;
    return {
      first() {
        return {
          async click(opts) {
            page.clickedSelectors.push(selector);
            if (typeof page.config.clickThrows === 'function' && page.config.clickThrows(selector, opts)) {
              throw new Error(`click failed: ${selector}`);
            }
          },
          async hover(opts) {
            page.hoveredSelectors.push(selector);
            if (typeof page.config.hoverThrows === 'function' && page.config.hoverThrows(selector, opts)) {
              throw new Error(`hover failed: ${selector}`);
            }
          },
        };
      },
    };
  }
}

class FakeContext extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = config;
    this.pages = [];
    this.closeCalls = 0;
    this.closed = false;
  }

  async newPage() {
    const page = new FakePage(this.config);
    this.pages.push(page);
    return page;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeCalls += 1;
    this.emit('close');
  }
}

function createFakeWorld(config = {}) {
  const world = {
    contexts: [],
    browser: {
      async newContext() {
        const context = new FakeContext(config);
        world.contexts.push(context);
        return context;
      },
    },
  };
  return world;
}

function pageFor(world, gameId) {
  const index = NINE.indexOf(gameId);
  assert.ok(index >= 0, `unknown game ${gameId}`);
  const context = world.contexts[index];
  assert.ok(context && context.pages.length === 1, `expected one page for ${gameId}`);
  return context.pages[0];
}

async function expectDriverError(fn, code, driver) {
  let error;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof M2FormalWindowDriverError, `expected M2FormalWindowDriverError, got ${error && error.stack ? error.stack : String(error)}`);
  assert.equal(error.code, code, `error code mismatch: ${error.message}`);
  if (driver !== undefined) assert.equal(error.driver, driver, `error driver mismatch: ${error.message}`);
  assert.ok(error.message.startsWith(`[m2-driver:${code}]`), `message must carry structured prefix: ${error.message}`);
  return error;
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回值必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function assertAllContextsClosedAndDetached(world) {
  for (const context of world.contexts) {
    assert.equal(context.closed, true, 'every context must be closed');
    assert.equal(context.listenerCount('close'), 0, 'collector context close listener must be detached');
    for (const page of context.pages) {
      assert.equal(page.listenerCount('pageerror'), 0, 'pageerror listener must be detached');
      assert.equal(page.listenerCount('response'), 0, 'response listener must be detached');
      assert.equal(page.listenerCount('requestfailed'), 0, 'requestfailed listener must be detached');
      assert.equal(page.listenerCount('crash'), 0, 'crash listener must be detached');
    }
  }
}

// A page rule that rejects ONLY the old shared trajectory behaviours: a
// tier0-only boxhead stage-lock wait and a standalone crossy-road #pause-exit
// click. Any revert of the default sweep driver to GAME_STEPS turns the run red.
const REJECT_SHARED_ONLY = Object.freeze({
  waitForThrows: (selector) => selector === '#stage[width="390"]',
  clickThrows: (selector) => selector === '#pause-exit',
});

// ---------------------------------------------------------------------------
// 1) Default formal sweep driver runs sweep-safe trajectories
// ---------------------------------------------------------------------------

test('M385 default formal pageerror sweep driver runs getSweepSteps for all 9 games (boxhead tier wait, crossy-road paused overlay, no exit click)', async () => {
  const world = createFakeWorld(REJECT_SHARED_ONLY);
  const drivers = createM2FormalWindowDrivers({
    pageErrorSweep: { browser: world.browser, serverUrl: SERVER_URL, readyWaitMs: 0, stepTimeoutMs: 5000 },
  });
  const result = await drivers.runPageErrorSweep({ games: { sweep: NINE } });
  assertDeepFrozen(result);
  assert.equal(result.schemaVersion, 'm2-pageerror-sweep/1');
  assert.equal(result.traces.length, NINE.length);
  assert.equal(world.contexts.length, NINE.length);
  assertAllContextsClosedAndDetached(world);

  for (let i = 0; i < NINE.length; i += 1) {
    const gameId = NINE[i];
    const trace = result.traces[i];
    const sweepSteps = getSweepSteps(gameId);
    const page = pageFor(world, gameId);
    assert.equal(trace.gameId, gameId);
    assert.equal(trace.arm, 'native');
    assert.equal(trace.flowError, null);
    assert.equal(trace.completedArm, true);
    assert.equal(trace.expectedSteps, sweepSteps.length, `${gameId} expectedSteps follows getSweepSteps`);
    assert.equal(trace.steps.length, sweepSteps.length, `${gameId} runs every sweep step`);
    assert.deepEqual(trace.steps.map((s) => s.name), sweepSteps.map((s) => s.name), `${gameId} step names`);
    assert.deepEqual(trace.steps.map((s) => s.action), sweepSteps.map((s) => s.action), `${gameId} step actions`);
    assert.equal(trace.steps.every((s) => s.ok === true), true, `${gameId} every sweep step ok`);
    assert.deepEqual(trace.pageErrors, []);
    assert.deepEqual(trace.http404s, []);
    assert.deepEqual(trace.unhandledRejections, []);
    assert.deepEqual(trace.whiteScreens, []);
    assert.deepEqual(trace.crashes, []);

    // Entry URL and ready selector wait are unchanged from buildGameSpec/M343.
    assert.equal(page.gotoCalls.length, 1, `${gameId} loads exactly once`);
    assert.equal(page.gotoCalls[0].url, `${SERVER_URL}/${gameId}/${GAME_ENTRY[gameId]}`);
    assert.equal(page.waitForSelectorCalls.length > 0, true);
    assert.deepEqual(page.waitForSelectorCalls[0].selector, READY_SELECTORS[gameId], `${gameId} ready selector preserved`);
    assert.equal(page.waitForSelectorCalls[0].opts.state, 'visible');

    // No sweep step ever clicks a standalone hub-exit control.
    for (const exitSel of HUB_EXIT_SELECTORS) {
      assert.equal(page.clickedSelectors.includes(exitSel), false, `${gameId} must not click ${exitSel}`);
    }
  }

  // boxhead: the real page received the adaptive-quality tier-set stage-lock
  // wait, never the tier0-only pin that REJECT_SHARED_ONLY refuses.
  const boxPage = pageFor(world, 'boxhead');
  const boxStageWaits = boxPage.waitForSelectorCalls.filter((call) => call.selector === BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR);
  assert.equal(boxStageWaits.length, 1, 'boxhead stage-lock wait uses the tier-set selector exactly once');
  assert.equal(boxStageWaits[0].opts.state, 'visible');
  assert.equal(boxPage.waitForSelectorCalls.some((call) => call.selector === '#stage[width="390"]'), false,
    'boxhead sweep driver must not wait on the tier0-only selector alone');
  for (const width of [390, 331, 280, 234]) {
    assert.ok(BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR.includes(`#stage[width="${width}"]`), `tier width ${width} is a declared alternative`);
  }

  // crossy-road: no #pause-exit click, ends on the visible #pause overlay and
  // performs only the initial navigation.
  const crossyPage = pageFor(world, 'crossy-road');
  assert.equal(crossyPage.clickedSelectors.includes('#pause-exit'), false, 'crossy-road must not click #pause-exit');
  assert.equal(crossyPage.clickedSelectors.some((sel) => /exit/.test(sel)), false, 'crossy-road sweep clicks no exit control');
  assert.ok(crossyPage.clickedSelectors.includes('#pause-btn'));
  assert.ok(crossyPage.clickedSelectors.includes('#resume-btn'));
  const pauseWaits = crossyPage.waitForSelectorCalls.filter((call) => call.selector === '#pause');
  assert.equal(pauseWaits.length, 1, 'paused-visible wait targets #pause exactly once');
  assert.equal(pauseWaits[0].opts.state, 'visible');
  assert.equal(crossyPage.gotoCalls.length, 1, 'crossy-road only navigates once');
  const crossyTrace = result.traces[NINE.indexOf('crossy-road')];
  assert.equal(crossyTrace.steps[crossyTrace.steps.length - 1].name, 'paused-visible');
  assert.equal(crossyTrace.steps.some((s) => s.name === 'exit-to-menu'), false);

  // M349 accepts the driver envelope as-is: all 9 measured and all channels 0.
  const built = buildM2PageErrorSection(result);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assert.equal(built.section.allZero, true);
  assert.deepEqual(built.section.missingGames, []);
  assert.equal(built.section.perGame.every((entry) => entry.measured === true), true);
});

test('M385 behavioral teeth: shared GAME_STEPS would fail the sweep page rule (tier0 wait + #pause-exit click), proving the test discriminates', () => {
  // Negative control: the shared M310 trajectory is rejected by the same rule
  // the sweep run above passed under.
  assert.equal(REJECT_SHARED_ONLY.waitForThrows(BOXHEAD_STEPS[0].expect), true, 'tier0-only stage-lock wait is rejected');
  assert.equal(REJECT_SHARED_ONLY.waitForThrows(BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR), false, 'tier-set stage-lock wait is accepted');
  assert.equal(REJECT_SHARED_ONLY.clickThrows('#pause-exit'), true, '#pause-exit click is rejected');
  const sharedCrossyTail = CROSSY_ROAD_STEPS[CROSSY_ROAD_STEPS.length - 1];
  assert.equal(sharedCrossyTail.selector, '#pause-exit');
  assert.equal(REJECT_SHARED_ONLY.clickThrows(sharedCrossyTail.selector), true);
  const sweepCrossySteps = getSweepSteps('crossy-road');
  assert.equal(sweepCrossySteps.some((s) => s.action === 'click' && REJECT_SHARED_ONLY.clickThrows(s.selector)), false);
  assert.equal(sweepCrossySteps.some((s) => s.action === 'waitFor' && REJECT_SHARED_ONLY.waitForThrows(s.expect)), false);
});

// ---------------------------------------------------------------------------
// 2) Shared GAME_STEPS / M310 pins stay untouched
// ---------------------------------------------------------------------------

test('M385 shared GAME_STEPS keeps the M310 pins unchanged; only boxhead/crossy-road have sweep variants', () => {
  assert.equal(GAME_STEPS.boxhead, getGameSteps('boxhead'));
  assert.equal(GAME_STEPS['crossy-road'], getGameSteps('crossy-road'));
  // M310 boxhead tier0 pin still intact in the shared trajectory.
  const boxShared = getGameSteps('boxhead');
  assert.equal(boxShared[0].name, 'stage-lock');
  assert.equal(boxShared[0].action, 'waitFor');
  assert.equal(boxShared[0].expect, '#stage[width="390"]', 'M310 tier0 pin must stay in GAME_STEPS');
  // M310 crossy-road #pause-exit step still intact in the shared trajectory.
  const crossyShared = getGameSteps('crossy-road');
  const sharedTail = crossyShared[crossyShared.length - 1];
  assert.equal(sharedTail.name, 'exit-to-menu');
  assert.equal(sharedTail.action, 'click');
  assert.equal(sharedTail.selector, '#pause-exit');

  // Sweep variants differ exactly where M372 declared them.
  const boxSweep = getSweepSteps('boxhead');
  assert.equal(boxSweep, BOXHEAD_SWEEP_STEPS);
  assert.equal(boxSweep[0].expect, BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR);
  assert.notEqual(boxSweep[0].expect, boxShared[0].expect);
  assert.deepEqual(boxSweep.slice(1), boxShared.slice(1), 'boxhead sweep keeps every other step byte-identical');
  assert.equal(assertValidSteps('boxhead', boxSweep), true);

  const crossySweep = getSweepSteps('crossy-road');
  assert.equal(crossySweep, CROSSY_ROAD_SWEEP_STEPS);
  assert.deepEqual(crossySweep.slice(0, -1), crossyShared.slice(0, -1), 'crossy sweep keeps the prefix byte-identical');
  const sweepTail = crossySweep[crossySweep.length - 1];
  assert.equal(sweepTail.name, 'paused-visible');
  assert.equal(sweepTail.action, 'waitFor');
  assert.equal(sweepTail.expect, '#pause');
  assert.equal(crossySweep.some((s) => s.selector === '#pause-exit'), false);
  assert.equal(assertValidSteps('crossy-road', crossySweep), true);

  // The other seven games share the exact GAME_STEPS array.
  for (const gameId of M2_GAMES) {
    if (gameId === 'boxhead' || gameId === 'crossy-road') continue;
    assert.equal(getSweepSteps(gameId), getGameSteps(gameId), `${gameId} sweep reuses the shared GAME_STEPS array`);
  }
  assert.deepEqual(Object.keys(GAME_STEPS).sort(), [...M2_GAMES].sort());
});

// ---------------------------------------------------------------------------
// 3) Wiring teeth + explicitly recorded out-of-scope local-dual-run exposure
// ---------------------------------------------------------------------------

test('M385 wiring teeth: default formal sweep driver builds steps from getSweepSteps (revert to buildGameSpec steps goes red)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'formal-window-drivers.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(src.includes('\r'), false, 'formal-window-drivers.mjs must stay LF-only');
  assert.match(src, /import\s*\{[^}]*\bgetSweepSteps\b[^}]*\}\s*from\s*'\.\/trajectories\.mjs'/, 'imports getSweepSteps from trajectories.mjs');
  assert.match(src, /import\s*\{[^}]*\bassertValidSteps\b[^}]*\}\s*from\s*'\.\/trajectories\.mjs'/, 'imports assertValidSteps from trajectories.mjs');

  const helperStart = src.indexOf('function buildSweepGameSpec(gameId)');
  const defaultStart = src.indexOf('function makeDefaultPageErrorDriver(publicOptions)');
  const sweepDriverStart = src.indexOf('async function pageErrorSweepDriver(state, ctx)');
  assert.ok(helperStart > 0 && defaultStart > helperStart && sweepDriverStart > defaultStart, 'expected helper + default driver declarations');
  const helperBody = src.slice(helperStart, defaultStart);
  const defaultBody = src.slice(defaultStart, sweepDriverStart);

  // The default sweep driver must use the sweep helper, never buildGameSpec's
  // shared GAME_STEPS spec directly.
  assert.ok(defaultBody.includes('buildSweepGameSpec(gameId)'), 'default driver builds its spec via buildSweepGameSpec');
  assert.equal(defaultBody.includes('buildGameSpec(gameId)'), false, 'default driver must not call buildGameSpec directly');
  assert.equal(defaultBody.includes('getGameSteps'), false, 'default driver must not reference getGameSteps');

  // The helper keeps entry/readySelector from buildGameSpec but overrides the
  // steps with fresh validated copies of getSweepSteps.
  assert.ok(helperBody.includes('buildGameSpec(gameId)'), 'entry/readySelector still come from buildGameSpec');
  assert.ok(helperBody.includes('getSweepSteps(gameId).map((step) => ({ ...step }))'), 'sweep steps are fresh object copies');
  assert.ok(helperBody.includes('assertValidSteps(gameId, steps)'), 'sweep steps are validated fail-closed');
  assert.ok(helperBody.includes('steps'), 'helper returns overridden steps');

  const trajSrc = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'trajectories.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  for (const token of [
    'export const GAME_STEPS',
    'export const BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR',
    'export const BOXHEAD_SWEEP_STEPS',
    'export const CROSSY_ROAD_SWEEP_STEPS',
    'export const SWEEP_GAME_STEPS',
    'export function getSweepSteps',
  ]) {
    assert.ok(trajSrc.includes(token), `trajectories.mjs must keep ${token}`);
  }
});

test('M385 recorded out-of-scope exposure: local-dual-run buildGameSpec still derives steps from shared GAME_STEPS (formal sweep driver overrides)', () => {
  // tools/m2/local-dual-run.mjs is outside M385 scope, so its default specs
  // keep the M310 shared trajectory (M343 test pins buildGameSpec reusing
  // getGameSteps). Recorded explicitly here and reported as a follow-up
  // finding: boxhead dual-run specs still wait for tier0-only #stage[width="390"]
  // and crossy-road specs still click #pause-exit.
  const boxSpec = buildGameSpec('boxhead');
  assert.equal(boxSpec.steps[0].expect, '#stage[width="390"]');
  assert.notEqual(boxSpec.steps[0].expect, BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR);
  const crossySpec = buildGameSpec('crossy-road');
  assert.equal(crossySpec.steps[crossySpec.steps.length - 1].selector, '#pause-exit');
  assert.equal(crossySpec.steps.length, getSweepSteps('crossy-road').length, 'same length; sweep variant is only reachable via getSweepSteps');
  // The formal sweep driver does not consume those shared steps: it overrides
  // them (proven behaviorally in test 1 where REJECT_SHARED_ONLY would fail).
  assert.equal(boxSpec.steps.some((s) => s.name === 'stage-lock' && s.expect === BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR), false);
});

// ---------------------------------------------------------------------------
// 4) Fail-closed teeth with sweep-safe steps
// ---------------------------------------------------------------------------

test('M385 fail-closed: failed boxhead sweep stage-lock wait marks boxhead unmeasured -> pageerror-sweep-incomplete', async () => {
  const world = createFakeWorld({
    waitForThrows: (selector) => selector === BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR,
  });
  const drivers = createM2FormalWindowDrivers({
    pageErrorSweep: { browser: world.browser, serverUrl: SERVER_URL, readyWaitMs: 0, stepTimeoutMs: 5000 },
  });
  const err = await expectDriverError(
    () => drivers.runPageErrorSweep({ games: { sweep: NINE } }),
    'pageerror-sweep-incomplete',
    'runPageErrorSweep',
  );
  assert.ok(err.details.missingGames.includes('boxhead'), 'boxhead must be reported unmeasured');
  assert.equal(err.details.missingGames.includes('crossy-road'), false, 'other games stay measured');
  assert.ok((err.details.missingReasons.boxhead || []).some((reason) => reason.includes('failed-step')),
    `boxhead missing reason must carry failed-step: ${JSON.stringify(err.details.missingReasons.boxhead)}`);
  assert.equal(world.contexts.length, NINE.length, 'all nine games were still attempted');
  assertAllContextsClosedAndDetached(world);
});

test('M385 fail-closed: failed crossy-road paused-visible wait marks crossy-road unmeasured -> pageerror-sweep-incomplete', async () => {
  const world = createFakeWorld({
    waitForThrows: (selector) => selector === '#pause',
  });
  const drivers = createM2FormalWindowDrivers({
    pageErrorSweep: { browser: world.browser, serverUrl: SERVER_URL, readyWaitMs: 0, stepTimeoutMs: 5000 },
  });
  const err = await expectDriverError(
    () => drivers.runPageErrorSweep({ games: { sweep: NINE } }),
    'pageerror-sweep-incomplete',
    'runPageErrorSweep',
  );
  assert.deepEqual(err.details.missingGames, ['crossy-road']);
  assert.ok((err.details.missingReasons['crossy-road'] || []).some((reason) => reason.includes('failed-step')),
    `crossy-road missing reason must carry failed-step: ${JSON.stringify(err.details.missingReasons['crossy-road'])}`);
  assertAllContextsClosedAndDetached(world);
});

test('M385 fail-closed: a genuine blank document still fails red (pageerror-sweep-not-green) under sweep-safe steps', async () => {
  const world = createFakeWorld({ probe: whiteProbe() });
  const drivers = createM2FormalWindowDrivers({
    pageErrorSweep: { browser: world.browser, serverUrl: SERVER_URL, readyWaitMs: 0, stepTimeoutMs: 5000 },
  });
  const err = await expectDriverError(
    () => drivers.runPageErrorSweep({ games: { sweep: NINE } }),
    'pageerror-sweep-not-green',
    'runPageErrorSweep',
  );
  assert.equal(err.details.whiteScreenCount, NINE.length);
  assertAllContextsClosedAndDetached(world);
});

test('M385 fail-closed: goto failure leaves every game unmeasured (never green) under sweep-safe steps', async () => {
  const world = createFakeWorld({ gotoThrows: 'navigation timeout' });
  const drivers = createM2FormalWindowDrivers({
    pageErrorSweep: { browser: world.browser, serverUrl: SERVER_URL, readyWaitMs: 0, stepTimeoutMs: 5000 },
  });
  const err = await expectDriverError(
    () => drivers.runPageErrorSweep({ games: { sweep: NINE } }),
    'pageerror-sweep-incomplete',
    'runPageErrorSweep',
  );
  assert.equal(err.details.missingGames.length, NINE.length);
  for (const gameId of NINE) {
    const page = pageFor(world, gameId);
    assert.equal(page.gotoCalls.length, 1);
    assert.equal(page.clickedSelectors.length, 0, 'no steps run after a failed goto');
  }
  assertAllContextsClosedAndDetached(world);
});

// ---------------------------------------------------------------------------
// 5) Copies / frozen snapshots / trajectory immutability
// ---------------------------------------------------------------------------

test('M385 returns deep-frozen independent snapshots and never mutates the frozen sweep trajectories', async () => {
  const before = {
    boxhead: JSON.stringify(BOXHEAD_SWEEP_STEPS),
    crossy: JSON.stringify(CROSSY_ROAD_SWEEP_STEPS),
  };
  assert.equal(Object.isFrozen(getSweepSteps('boxhead')), true);
  assert.equal(getSweepSteps('boxhead').every((s) => Object.isFrozen(s)), true);
  assert.equal(Object.isFrozen(getSweepSteps('crossy-road')), true);
  assert.equal(getSweepSteps('crossy-road').every((s) => Object.isFrozen(s)), true);

  const runOnce = async () => {
    const world = createFakeWorld();
    const drivers = createM2FormalWindowDrivers({
      pageErrorSweep: { browser: world.browser, serverUrl: SERVER_URL, readyWaitMs: 0, stepTimeoutMs: 5000 },
    });
    return drivers.runPageErrorSweep({ games: { sweep: NINE } });
  };
  const r1 = await runOnce();
  const r2 = await runOnce();
  assertDeepFrozen(r1);
  assertDeepFrozen(r2);
  assert.notEqual(r1, r2);
  assert.notEqual(r1.traces, r2.traces);
  assert.notEqual(r1.traces[0], r2.traces[0]);
  assert.deepEqual(r1, r2, 'two clean runs over the same sweep trajectories are deterministic');

  // Frozen trajectory arrays/objects are untouched by both runs.
  assert.equal(JSON.stringify(getSweepSteps('boxhead')), before.boxhead);
  assert.equal(JSON.stringify(getSweepSteps('crossy-road')), before.crossy);
  assert.equal(JSON.stringify(BOXHEAD_SWEEP_STEPS), before.boxhead);
  assert.equal(JSON.stringify(CROSSY_ROAD_SWEEP_STEPS), before.crossy);
  assert.equal(Object.isFrozen(getSweepSteps('boxhead')[0]), true);
  assert.equal(Object.isFrozen(getSweepSteps('crossy-road')[CROSSY_ROAD_SWEEP_STEPS.length - 1]), true);
});

// M392: pure-Node toothy tests for local-dual-run default specs using the M372
// sweep-safe trajectories (getSweepSteps) via buildSweepGameSpec. No
// Chrome/Playwright process is launched: a Playwright-shaped fake browser drives
// the real default ABBA runner end-to-end. No reports/ or out/ file is written
// and no hard-gate threshold is touched.
//
// Coverage:
//   1) buildSweepGameSpec uses getSweepSteps for all 9 games (boxhead waits on
//      any declared adaptive-quality tier width, crossy-road ends on the paused
//      #pause overlay and never clicks #pause-exit); buildGameSpec keeps the
//      shared M310 GAME_STEPS contract verbatim;
//   2) buildSweepGameSpec supports validated extra steps / selector overrides
//      and fails closed on malformed input;
//   3) runLocalDualRun default specs execute sweep-safe selectors on every arm
//      under a page rule that rejects the shared tier0 wait and #pause-exit;
//   4) wiring teeth: resolveGameSpecs default branch calls buildSweepGameSpec,
//      buildGameSpec stays on getGameSteps, and reverting the default branch
//      turns the default-run rule red;
//   5) the formal trajectory path (buildFormalGameSpec / getFormalSteps) and
//      the M350 sidecar fail-closed checks are unchanged;
//   6) fail-closed: a failed sweep stage-lock / paused-visible wait leaves the
//      default run red, and malformed injected specs are rejected;
//   7) returned specs are deep-frozen independent copies and the frozen
//      sweep/shared trajectory tables are never mutated.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_GAMES,
  READY_SELECTORS,
  SCREEN_SELECTORS,
  M310_TRAJECTORY_SOURCE,
  FORMAL_TRAJECTORY_SOURCE,
  buildGameSpec,
  buildSweepGameSpec,
  buildFormalGameSpec,
  validateFormalSpecSidecar,
  resolveTrajectorySource,
  isFormalSpec,
  runLocalDualRun,
} from '../../tools/m2/local-dual-run.mjs';
import {
  M2_GAMES,
  GAME_ENTRY,
  GAME_GENERIC_SELECTORS,
  BOXHEAD_STEPS,
  BOXHEAD_SWEEP_STEPS,
  BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR,
  BOXHEAD_SWEEP_QUALITY_SCALES,
  CROSSY_ROAD_STEPS,
  CROSSY_ROAD_SWEEP_STEPS,
  GAME_STEPS,
  SWEEP_GAME_STEPS,
  getGameSteps,
  getSweepSteps,
  getGameProbes,
  assertValidSteps,
} from '../../tools/m2/trajectories.mjs';
import {
  M2_FORMAL_PREFERRED_GAMES,
  BOXHEAD_STAGE_LOCK_SELECTOR,
  getFormalTrajectory,
  getFormalSteps,
} from '../../tools/m2/formal-trajectories.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const LOCAL_RUN_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'local-dual-run.mjs');
const BUNDLE = 'globalThis.__auditOptinReadback = () => ({ installed: true, tierCounts: { l1: 1 }, fallbackEventsByReason: { OTHER: 0 } });';
const SCHEDULE = Object.freeze(['native', 'opt-in', 'opt-in-again', 'native-again']);
const ARM_FAILED_STEP_KEY = Object.freeze({
  native: 'native',
  'opt-in': 'optIn',
  'opt-in-again': 'optInAgain',
  'native-again': 'nativeAgain',
});
const FAILED_STEP_KEYS = Object.freeze(['native', 'nativeAgain', 'optIn', 'optInAgain']);

// ---------------------------------------------------------------------------
// Playwright-shaped fake browser (fresh context per arm; no Chrome launched)
// ---------------------------------------------------------------------------

function createFakeWorld(config = {}) {
  const world = {
    config,
    contexts: [],
    runs: [],
    perGame: new Map(),
    browserClosed: false,
  };
  function defaultSnapshot(stepIndex) {
    return {
      root: {
        node: 'element',
        tag: 'div',
        id: 'app',
        attrs: { class: 'state-' + stepIndex },
        rect: { x: 0, y: 0, width: 390, height: 844 },
        children: [{ node: 'text', text: 'step-' + stepIndex }],
      },
      screens: { '#screen-title': { hidden: stepIndex > 1, childCount: 1 } },
      probes: {},
    };
  }
  function defaultTap() {
    return {
      installed: true,
      version: 'm2-event-tap/1',
      order: 2,
      dropped: 0,
      events: [
        { order: 1, kind: 'dispatch', type: 'click', target: 'button#start', currentTarget: 'button#start', defaultPrevented: false },
        { order: 2, kind: 'listener', type: 'click', target: 'button#start', currentTarget: 'button#start', defaultPrevented: false },
      ],
      error: null,
    };
  }
  function defaultReadback(runInfo) {
    if (runInfo.arm === 'opt-in' || runInfo.arm === 'opt-in-again') {
      return {
        installed: true,
        installError: null,
        tierCounts: { l1: 2, l2: 0, l3: 0, kernelSteps: 0 },
        fallbackEventsByReason: { BRIDGE_REJECT: 0, CIRCUIT_OPEN: 0 },
        stats: { l1Writes: 2 },
      };
    }
    return { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null };
  }
  function makePage(runInfo) {
    const page = {
      listeners: {},
      initScripts: [],
      waitForSelectorCalls: [],
      clickedSelectors: [],
      hoveredSelectors: [],
      evaluateCalls: [],
      gotoUrls: [],
      on(event, handler) { (page.listeners[event] || (page.listeners[event] = [])).push(handler); },
      emit(event, arg) { for (const h of page.listeners[event] || []) h(arg); },
      async addInitScript(script) {
        const text = String(script);
        let kind = 'other';
        if (text.includes('__m2SnapshotFn')) kind = 'snapshot';
        else if (text.includes('__m2EventTapState')) kind = 'event-tap';
        else if (text.includes('Math.random=function')) kind = 'seed';
        else if (world.config.bundleMarker && text === world.config.bundleMarker) kind = 'bundle';
        page.initScripts.push(kind);
      },
      async goto(url) {
        const parts = String(url).split('/').filter(Boolean);
        const gameId = parts.length >= 2 ? parts[parts.length - 2] : 'unknown';
        runInfo.gameId = gameId;
        if (!world.perGame.has(gameId)) world.perGame.set(gameId, []);
        const list = world.perGame.get(gameId);
        runInfo.runIndex = list.length;
        runInfo.arm = SCHEDULE[runInfo.runIndex] || `unknown-${runInfo.runIndex}`;
        list.push(runInfo);
        world.runs.push(runInfo);
        page.gotoUrls.push(url);
        if (typeof world.config.gotoThrows === 'function') {
          const err = world.config.gotoThrows(runInfo);
          if (err) throw new Error(err);
        }
      },
      async waitForTimeout() {},
      async waitForSelector(selector, opts) {
        page.waitForSelectorCalls.push({ selector, state: opts && opts.state });
        if (typeof world.config.waitForSelectorThrows === 'function' && world.config.waitForSelectorThrows(selector, opts, runInfo)) {
          throw new Error(`waitForSelector timeout: ${selector}`);
        }
      },
      locator(selector) {
        return {
          first: () => ({
            async click(opts) {
              page.clickedSelectors.push(selector);
              if (typeof world.config.clickThrows === 'function' && world.config.clickThrows(selector, opts, runInfo)) {
                throw new Error(`click failed: ${selector}`);
              }
            },
            async hover(opts) {
              page.hoveredSelectors.push(selector);
              if (typeof world.config.hoverThrows === 'function' && world.config.hoverThrows(selector, opts, runInfo)) {
                throw new Error(`hover failed: ${selector}`);
              }
            },
          }),
        };
      },
      keyboard: { async press() {} },
      mouse: { async move() {} },
      async evaluate(fn) {
        const name = fn && fn.name ? fn.name : '(anonymous)';
        page.evaluateCalls.push(name);
        if (name === 'settleWaitInPage') return { settledAt: 1, timedOut: false, timedOutCount: 0 };
        if (name === 'seekInfiniteInPage') return { seeked: 0, committed: 0, frames: 0, pending: 0, ready: 0 };
        if (name === 'resumeInfiniteInPage') return 0;
        if (name === 'evaluateSnapshotInPage') {
          runInfo.snapshotIndex = (runInfo.snapshotIndex || 0) + 1;
          return defaultSnapshot(runInfo.snapshotIndex);
        }
        if (name === 'readEventTapInPage') return defaultTap();
        if (name === 'readOptinReadbackInPage') return defaultReadback(runInfo);
        throw new Error(`fake page: unexpected evaluate ${name}`);
      },
    };
    return page;
  }
  const browser = {
    async newContext(opts) {
      const context = {
        id: world.contexts.length + 1,
        opts: opts ? JSON.parse(JSON.stringify(opts)) : null,
        closed: false,
        pages: [],
        async newPage() {
          const runInfo = {
            contextId: context.id,
            gameId: null,
            arm: null,
            runIndex: -1,
            snapshotIndex: 0,
          };
          const page = makePage(runInfo);
          context.pages.push(page);
          return page;
        },
        async close() { context.closed = true; },
      };
      world.contexts.push(context);
      return context;
    },
    async close() { world.browserClosed = true; },
  };
  world.browser = browser;
  return world;
}

function pagesForGame(world, gameId) {
  const list = world.perGame.get(gameId) || [];
  assert.deepEqual(list.map((r) => r.arm), SCHEDULE, `${gameId} must run strict ABBA order`);
  return list.map((runInfo) => {
    const context = world.contexts[runInfo.contextId - 1];
    assert.ok(context && context.pages.length === 1, `expected one page for ${gameId}/${runInfo.arm}`);
    return { runInfo, page: context.pages[0] };
  });
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, 'returned value must be deep-frozen');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

// The shared M310 trajectory behaviours that fail in local/headless Chrome:
// boxhead's tier0-only stage-lock wait and crossy-road's standalone #pause-exit
// click. Any default run still using getGameSteps turns red under this rule.
const REJECT_SHARED_ONLY = Object.freeze({
  waitForSelectorThrows: (selector) => selector === '#stage[width="390"]',
  clickThrows: (selector) => selector === '#pause-exit',
});

// ---------------------------------------------------------------------------
// 1) Default specs use sweep-safe steps; buildGameSpec keeps M310 contract
// ---------------------------------------------------------------------------

test('M392 buildSweepGameSpec uses getSweepSteps for all 9 games; boxhead tier set and crossy-road paused overlay; buildGameSpec keeps M310 GAME_STEPS', () => {
  assert.deepEqual([...DEFAULT_GAMES], ['clash-royale', 'boxhead']);
  for (const gameId of M2_GAMES) {
    const sharedSteps = getGameSteps(gameId);
    const sweepSteps = getSweepSteps(gameId);

    const shared = buildGameSpec(gameId);
    const sweep = buildSweepGameSpec(gameId);

    // M310 contract of buildGameSpec stays verbatim.
    assert.equal(shared.id, gameId);
    assert.equal(shared.entry, GAME_ENTRY[gameId]);
    assert.equal(shared.readySelector, READY_SELECTORS[gameId]);
    assert.deepEqual(shared.probes, [...getGameProbes(gameId)]);
    assert.deepEqual(shared.screenSelectors, [...SCREEN_SELECTORS[gameId]]);
    assert.deepEqual(shared.genericSelectors, [...(GAME_GENERIC_SELECTORS[gameId] || [])]);
    assert.deepEqual(shared.steps, sharedSteps.map((s) => ({ ...s })), `${gameId} buildGameSpec steps stay shared M310`);
    assert.equal(shared.baseStepCount, sharedSteps.length);
    assert.equal(shared.extendedStepCount, sharedSteps.length);

    // Sweep-safe default spec mirrors the same shape with getSweepSteps base.
    assert.equal(sweep.id, gameId);
    assert.equal(sweep.entry, GAME_ENTRY[gameId]);
    assert.equal(sweep.readySelector, READY_SELECTORS[gameId]);
    assert.deepEqual(sweep.probes, [...getGameProbes(gameId)]);
    assert.deepEqual(sweep.screenSelectors, [...SCREEN_SELECTORS[gameId]]);
    assert.deepEqual(sweep.genericSelectors, [...(GAME_GENERIC_SELECTORS[gameId] || [])]);
    assert.deepEqual(sweep.steps, sweepSteps.map((s) => ({ ...s })), `${gameId} buildSweepGameSpec steps follow getSweepSteps`);
    assert.equal(sweep.baseStepCount, sweepSteps.length);
    assert.equal(sweep.extendedStepCount, sweepSteps.length);
    assert.equal(assertValidSteps(gameId, sweep.steps), true);
    assert.equal(sweep.steps.length, shared.steps.length, `${gameId} sweep and shared trajectories have the same declared step count`);
    assert.notEqual(sweep.steps, sweepSteps, 'steps array is a fresh copy');
    for (let i = 0; i < sweep.steps.length; i += 1) {
      assert.notEqual(sweep.steps[i], sweepSteps[i], `${gameId} step #${i} is a fresh copy, not the frozen trajectory object`);
    }
    if (gameId !== 'boxhead' && gameId !== 'crossy-road') {
      assert.deepEqual(sweep.steps, shared.steps, `${gameId} sweep reuses the shared GAME_STEPS content`);
    }
  }

  // boxhead: tier-set stage-lock wait, never the tier0-only pin.
  assert.equal(Object.isFrozen(BOXHEAD_SWEEP_QUALITY_SCALES), true);
  assert.deepEqual([...BOXHEAD_SWEEP_QUALITY_SCALES], [1, 0.85, 0.72, 0.6]);
  const boxSweep = buildSweepGameSpec('boxhead');
  const boxShared = buildGameSpec('boxhead');
  assert.equal(boxSweep.steps[0].name, 'stage-lock');
  assert.equal(boxSweep.steps[0].action, 'waitFor');
  assert.equal(boxSweep.steps[0].expect, BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR);
  assert.notEqual(boxSweep.steps[0].expect, '#stage[width="390"]');
  for (const width of [390, 331, 280, 234]) {
    assert.ok(boxSweep.steps[0].expect.includes(`#stage[width="${width}"]`), `tier width ${width} is a declared alternative`);
  }
  assert.deepEqual(boxSweep.steps.slice(1), boxShared.steps.slice(1), 'boxhead sweep keeps every other step byte-identical');
  assert.equal(boxShared.steps[0].expect, '#stage[width="390"]', 'buildGameSpec keeps the M310 tier0 pin');
  assert.equal(getGameSteps('boxhead')[0].expect, '#stage[width="390"]', 'GAME_STEPS keeps the M310 tier0 pin');
  assert.equal(GAME_STEPS.boxhead, BOXHEAD_STEPS);
  assert.equal(getSweepSteps('boxhead'), BOXHEAD_SWEEP_STEPS);
  assert.equal(SWEEP_GAME_STEPS.boxhead, BOXHEAD_SWEEP_STEPS);

  // crossy-road: no #pause-exit click, ends on the visible #pause overlay.
  const crossySweep = buildSweepGameSpec('crossy-road');
  const crossyShared = buildGameSpec('crossy-road');
  const crossyTail = crossySweep.steps[crossySweep.steps.length - 1];
  assert.equal(crossyTail.name, 'paused-visible');
  assert.equal(crossyTail.action, 'waitFor');
  assert.equal(crossyTail.expect, '#pause');
  assert.equal(crossySweep.steps.some((s) => s.selector === '#pause-exit' || s.expect === '#pause-exit'), false, 'crossy sweep never references #pause-exit');
  assert.equal(crossySweep.steps.some((s) => s.name === 'exit-to-menu'), false);
  assert.deepEqual(crossySweep.steps.slice(0, -1), crossyShared.steps.slice(0, -1), 'crossy sweep keeps the prefix byte-identical');
  const crossySharedTail = crossyShared.steps[crossyShared.steps.length - 1];
  assert.equal(crossySharedTail.name, 'exit-to-menu');
  assert.equal(crossySharedTail.action, 'click');
  assert.equal(crossySharedTail.selector, '#pause-exit', 'buildGameSpec keeps the M310 #pause-exit step');
  assert.equal(CROSSY_ROAD_STEPS[CROSSY_ROAD_STEPS.length - 1].selector, '#pause-exit');
  assert.equal(getSweepSteps('crossy-road'), CROSSY_ROAD_SWEEP_STEPS);
  assert.equal(SWEEP_GAME_STEPS['crossy-road'], CROSSY_ROAD_SWEEP_STEPS);
});

// ---------------------------------------------------------------------------
// 2) Extra steps / overrides / fail-closed validation
// ---------------------------------------------------------------------------

test('M392 buildSweepGameSpec supports extra steps and selector overrides, and fails closed on malformed input', () => {
  const base = getSweepSteps('boxhead');
  const extra = [{ name: 'm392-extra-tail', action: 'waitMs', ms: 10 }];
  const extended = buildSweepGameSpec('boxhead', {
    extraSteps: { boxhead: extra },
    readySelectors: { boxhead: '#m392-ready' },
    screenSelectors: { boxhead: ['#m392-screen'] },
  });
  assert.equal(extended.steps.length, base.length + 1);
  assert.equal(extended.steps[extended.steps.length - 1].name, 'm392-extra-tail');
  assert.equal(extended.baseStepCount, base.length);
  assert.equal(extended.extendedStepCount, base.length + 1);
  assert.equal(extended.readySelector, '#m392-ready');
  assert.deepEqual(extended.screenSelectors, ['#m392-screen']);
  assert.equal(extended.steps[0].expect, BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR, 'extra steps append to the sweep base');
  assert.equal(assertValidSteps('boxhead', extended.steps), true);

  // Extra steps on another game are ignored; non-object options behave like buildGameSpec.
  assert.equal(buildSweepGameSpec('boxhead', { extraSteps: { 'clash-royale': [{ name: 'x', action: 'waitMs', ms: 1 }] } }).steps.length, base.length);
  assert.equal(buildSweepGameSpec('boxhead', null).steps.length, base.length);

  // Duplicate detection runs against the SWEEP base: 'paused-visible' only
  // exists in the sweep crossy-road trajectory, not in the shared one.
  assert.throws(
    () => buildSweepGameSpec('crossy-road', { extraSteps: { 'crossy-road': [{ name: 'paused-visible', action: 'waitMs', ms: 1 }] } }),
    /duplicate step name: paused-visible/,
  );
  assert.equal(
    buildGameSpec('crossy-road', { extraSteps: { 'crossy-road': [{ name: 'paused-visible', action: 'waitMs', ms: 1 }] } }).steps.at(-1).name,
    'paused-visible',
    'shared M310 trajectory has no paused-visible step',
  );
  assert.throws(
    () => buildSweepGameSpec('crossy-road', { extraSteps: { 'crossy-road': [{ name: 'bad-click', action: 'click' }] } }),
    /requires a selector/,
  );
  assert.throws(
    () => buildSweepGameSpec('boxhead', { extraSteps: { boxhead: [{ name: 'bad-wait', action: 'waitFor' }] } }),
    /requires an expect selector/,
  );
  assert.throws(
    () => buildSweepGameSpec('boxhead', { extraSteps: { boxhead: [{ name: 'bad-force', action: 'waitMs', ms: 1, force: 'yes' }] } }),
    /force must be boolean/,
  );
  assert.throws(() => buildSweepGameSpec('not-a-game'), /Unsupported local dual-run game/);
  assert.throws(() => buildSweepGameSpec(undefined), /Unsupported local dual-run game/);
  assert.throws(() => buildSweepGameSpec(null), /Unsupported local dual-run game/);
});

// ---------------------------------------------------------------------------
// 3) runLocalDualRun default specs execute sweep-safe selectors on every arm
// ---------------------------------------------------------------------------

test('M392 runLocalDualRun default specs run sweep-safe steps for clash-royale/boxhead/crossy-road under the shared-only reject rule', async () => {
  const world = createFakeWorld(REJECT_SHARED_ONLY);
  const report = await runLocalDualRun({
    games: ['clash-royale', 'boxhead', 'crossy-road'],
    bundleScript: BUNDLE,
    browser: world.browser,
  });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true, `default dual run must pass under REJECT_SHARED_ONLY: ${JSON.stringify(report.reason || null)}`);
  assert.equal(report.p0.ok, true);
  assert.equal(report.p0.stats.games, 3);
  assert.equal(report.p0.stats.p0PassedGames, 3);
  assert.equal(report.p0.stats.allPageErrorsZero, true);
  assert.equal(world.contexts.length, 12, '3 games x 4 ABBA arms, fresh context per arm');
  assert.equal(world.contexts.every((c) => c.closed === true), true, 'every fake context closed');
  assert.equal(world.runs.length, 12);
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'formal'), false, 'default path stays M310-shaped (no formal section)');
  assert.equal(Object.prototype.hasOwnProperty.call(report.environment, 'trajectorySource'), false, 'default path stays M310-shaped (no environment.trajectorySource)');
  assert.equal(world.browserClosed, false, 'injected browser is never closed by the runner');

  for (const gameId of ['clash-royale', 'boxhead', 'crossy-road']) {
    const expectedSteps = getSweepSteps(gameId);
    const expectedWaitFors = expectedSteps.filter((s) => s.action === 'waitFor').map((s) => s.expect);
    const expectedClicks = expectedSteps.filter((s) => s.action === 'click').map((s) => s.selector);
    const { page: firstPage } = pagesForGame(world, gameId)[0];
    assert.deepEqual(firstPage.gotoUrls, [`http://127.0.0.1:0/${gameId}/${GAME_ENTRY[gameId]}`], `${gameId} entry URL uses GAME_ENTRY`);

    for (const { runInfo, page } of pagesForGame(world, gameId)) {
      assert.equal(runInfo.gameId, gameId);
      assert.equal(page.waitForSelectorCalls[0].selector, READY_SELECTORS[gameId], `${gameId} ready wait preserved`);
      assert.equal(page.waitForSelectorCalls[0].state, 'visible');
      for (const expect of expectedWaitFors) {
        assert.ok(
          page.waitForSelectorCalls.some((c) => c.selector === expect && c.state === 'visible'),
          `${gameId}/${runInfo.arm} must waitFor ${expect}`,
        );
      }
      for (const selector of expectedClicks) {
        assert.ok(page.clickedSelectors.includes(selector), `${gameId}/${runInfo.arm} must click ${selector}`);
      }
      assert.equal(page.evaluateCalls.filter((n) => n === 'evaluateSnapshotInPage').length, expectedSteps.length,
        `${gameId}/${runInfo.arm} snapshots every sweep step`);
      assert.equal(page.clickedSelectors.includes('#pause-exit'), false, `${gameId}/${runInfo.arm} never clicks #pause-exit`);
      const g = report.p0.gameResults.find((item) => item.gameId === gameId);
      assert.ok(g, `missing p0 gameResult for ${gameId}`);
      assert.equal(g.p0Pass, true, `${gameId} p0Pass`);
      assert.deepEqual(g.failedSteps[ARM_FAILED_STEP_KEY[runInfo.arm]], [], `${gameId}/${runInfo.arm} has no failed steps`);
    }

    const boxPages = pagesForGame(world, 'boxhead').map((entry) => entry.page);
    if (gameId === 'boxhead') {
      for (const page of boxPages) {
        const tierWaits = page.waitForSelectorCalls.filter((c) => c.selector === BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR);
        assert.equal(tierWaits.length, 1, 'boxhead stage-lock wait uses the adaptive-quality tier set exactly once per arm');
        assert.equal(tierWaits[0].state, 'visible');
        assert.equal(page.waitForSelectorCalls.some((c) => c.selector === '#stage[width="390"]'), false,
          'boxhead default specs must not wait on the tier0-only selector');
      }
    }
    if (gameId === 'crossy-road') {
      for (const page of pagesForGame(world, 'crossy-road').map((entry) => entry.page)) {
        assert.equal(page.clickedSelectors.includes('#pause-exit'), false, 'crossy-road default specs never click #pause-exit');
        const pauseWaits = page.waitForSelectorCalls.filter((c) => c.selector === '#pause');
        assert.equal(pauseWaits.length, 1, 'paused-visible wait targets #pause exactly once per arm');
        assert.equal(pauseWaits[0].state, 'visible');
        assert.equal(page.waitForSelectorCalls[page.waitForSelectorCalls.length - 1].selector, '#pause',
          'crossy-road sweep ends on the paused-visible #pause wait');
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 4) Wiring teeth: resolveGameSpecs default branch uses buildSweepGameSpec
// ---------------------------------------------------------------------------

test('M392 wiring teeth: resolveGameSpecs default specs come from buildSweepGameSpec (revert to buildGameSpec goes red)', () => {
  const src = fs.readFileSync(LOCAL_RUN_PATH, 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(src.includes('\r'), false, 'local-dual-run.mjs must stay LF-only');
  assert.match(src, /import\s*\{[^}]*\bgetSweepSteps\b[^}]*\}\s*from\s*'\.\/trajectories\.mjs'/, 'imports getSweepSteps from trajectories.mjs');
  assert.match(src, /import\s*\{[^}]*\bgetGameSteps\b[^}]*\}\s*from\s*'\.\/trajectories\.mjs'/, 'keeps getGameSteps for buildGameSpec');

  const buildGameBody = sliceBetween(src, 'export function buildGameSpec(gameId, options = {})', '// M392: sweep-safe default spec');
  const buildSweepBody = sliceBetween(src, 'export function buildSweepGameSpec(gameId, options = {})', 'function validateInjectedSpec(');
  assert.ok(buildGameBody.includes('getGameSteps(gameId)'), 'buildGameSpec still derives steps from getGameSteps (M310 contract)');
  assert.equal(buildGameBody.includes('getSweepSteps'), false, 'buildGameSpec must not silently switch to getSweepSteps');
  assert.ok(buildSweepBody.includes('getSweepSteps(gameId)'), 'buildSweepGameSpec derives steps from getSweepSteps');
  assert.equal(buildSweepBody.includes('getGameSteps'), false, 'buildSweepGameSpec must not call getGameSteps');
  assert.ok(buildSweepBody.includes('assertLocalDualGame(gameId)'), 'buildSweepGameSpec validates the game id fail-closed');
  assert.ok(buildSweepBody.includes('buildLocalDualGameSpec(gameId, options, getSweepSteps(gameId))'), 'buildSweepGameSpec shares the validated spec builder');
  assert.ok(sliceBetween(src, 'function buildLocalDualGameSpec(', 'export function buildGameSpec(').includes('assertValidSteps(gameId, steps)'),
    'shared spec builder validates every base + extra step list');

  const resolveBody = sliceBetween(src, 'function resolveGameSpecs(opts, games)', 'function realpathForGuard(');
  assert.ok(resolveBody.includes('buildFormalGameSpec(id, { extraSteps, readySelectors, screenSelectors })'), 'formal branch still builds M350 formal specs');
  assert.ok(resolveBody.includes('buildSweepGameSpec(id, { extraSteps, readySelectors, screenSelectors })'), 'default branch builds sweep-safe specs');
  assert.equal(/buildGameSpec\s*\(/.test(resolveBody), false, 'resolveGameSpecs must not call shared buildGameSpec for default specs');
  const defaultBranch = sliceBetween(resolveBody, '} else {\n    const extraSteps', 'const byId = new Map()');
  assert.ok(defaultBranch.includes('buildSweepGameSpec(id'), 'default else-branch calls buildSweepGameSpec');
  assert.equal(defaultBranch.includes('buildFormalGameSpec'), false, 'default branch must not build formal specs');
  assert.equal(/buildGameSpec\s*\(/.test(defaultBranch), false, 'default branch must not fall back to shared M310 specs');

  // Negative control: the shared trajectories are exactly what
  // REJECT_SHARED_ONLY refuses, while the sweep specs are accepted. Test 3
  // runs the real default runner under the same rule, so reverting the default
  // branch to buildGameSpec makes the boxhead wait and crossy-road click fail.
  assert.equal(REJECT_SHARED_ONLY.waitForSelectorThrows(BOXHEAD_STEPS[0].expect), true, 'tier0-only stage-lock wait is rejected');
  assert.equal(REJECT_SHARED_ONLY.waitForSelectorThrows(BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR), false, 'tier-set stage-lock wait is accepted');
  assert.equal(REJECT_SHARED_ONLY.clickThrows('#pause-exit'), true, '#pause-exit click is rejected');
  assert.equal(REJECT_SHARED_ONLY.waitForSelectorThrows(buildGameSpec('boxhead').steps[0].expect), true);
  assert.equal(REJECT_SHARED_ONLY.waitForSelectorThrows(buildSweepGameSpec('boxhead').steps[0].expect), false);
  assert.equal(REJECT_SHARED_ONLY.clickThrows(buildGameSpec('crossy-road').steps.at(-1).selector), true);
  assert.equal(buildSweepGameSpec('crossy-road').steps.some((s) => s.action === 'click' && REJECT_SHARED_ONLY.clickThrows(s.selector)), false);
  assert.equal(buildSweepGameSpec('crossy-road').steps.some((s) => s.action === 'waitFor' && REJECT_SHARED_ONLY.waitForSelectorThrows(s.expect)), false);

  // Trajectory table pins: trajectories.mjs is untouched; shared GAME_STEPS
  // keeps the M310 pins and only boxhead/crossy-road have sweep variants.
  for (const gameId of M2_GAMES) {
    if (gameId === 'boxhead' || gameId === 'crossy-road') continue;
    assert.equal(getSweepSteps(gameId), getGameSteps(gameId), `${gameId} sweep reuses the shared GAME_STEPS array`);
  }
  assert.equal(GAME_STEPS.boxhead, getGameSteps('boxhead'));
  assert.equal(GAME_STEPS['crossy-road'], getGameSteps('crossy-road'));
  assert.equal(getGameSteps('boxhead')[0].expect, '#stage[width="390"]');
  assert.equal(getGameSteps('crossy-road').at(-1).selector, '#pause-exit');
});

// ---------------------------------------------------------------------------
// 5) Formal trajectory path is unchanged
// ---------------------------------------------------------------------------

test('M392 formal trajectory path stays M350: buildFormalGameSpec/getFormalSteps/sidecar unchanged and default switch does not leak into formal branch', async () => {
  for (const gameId of M2_FORMAL_PREFERRED_GAMES) {
    const formal = buildFormalGameSpec(gameId);
    const formalSteps = getFormalSteps(gameId);
    assert.equal(formal.trajectorySource, FORMAL_TRAJECTORY_SOURCE);
    assert.equal(formal.formalTrajectoryId, getFormalTrajectory(gameId).id);
    assert.equal(formal.trajectoryId, getFormalTrajectory(gameId).id);
    assert.deepEqual(formal.steps, formalSteps.map((s) => JSON.parse(JSON.stringify(s))), `${gameId} formal steps come from getFormalSteps`);
    assert.notDeepEqual(formal.steps, getSweepSteps(gameId).map((s) => JSON.parse(JSON.stringify(s))), `${gameId} formal steps are not the sweep trajectory`);
    assert.equal(Object.isFrozen(formal), true);
    assert.equal(isFormalSpec(formal), true);
    assert.equal(isFormalSpec(buildSweepGameSpec(gameId)), false);
    const sidecar = validateFormalSpecSidecar(gameId, formal);
    assert.equal(sidecar.ok, true, `${gameId} M350 sidecar still valid: ${JSON.stringify(sidecar.errors)}`);
    assert.equal(sidecar.trajectoryId, formal.formalTrajectoryId);
  }
  const boxFormal = buildFormalGameSpec('boxhead');
  assert.equal(boxFormal.steps[0].name, 'stage-lock');
  assert.equal(boxFormal.steps[0].expect, BOXHEAD_STAGE_LOCK_SELECTOR);
  assert.equal(boxFormal.steps.length, getFormalSteps('boxhead').length);
  assert.notEqual(boxFormal.steps.length, buildSweepGameSpec('boxhead').steps.length, 'formal boxhead trajectory is longer than the sweep summary');
  assert.equal(buildFormalGameSpec('clash-royale').steps.some((s) => s.name === 'back-to-title'), true, 'formal clash keeps its extended flow');

  assert.equal(resolveTrajectorySource({}), M310_TRAJECTORY_SOURCE);
  assert.equal(resolveTrajectorySource({ formal: true }), FORMAL_TRAJECTORY_SOURCE);
  assert.equal(resolveTrajectorySource({ trajectorySource: FORMAL_TRAJECTORY_SOURCE }), FORMAL_TRAJECTORY_SOURCE);
  assert.throws(() => resolveTrajectorySource({ trajectorySource: 'bogus' }), /trajectorySource must be/);

  // Formal branch stays fail-closed for unsupported games and never opens a
  // browser context when the formal game set is violated.
  const world = createFakeWorld();
  await assert.rejects(
    () => runLocalDualRun({
      games: ['metro-dash'],
      bundleScript: BUNDLE,
      browser: world.browser,
      trajectorySource: FORMAL_TRAJECTORY_SOURCE,
    }),
    /Unsupported M2 formal trajectory game/,
  );
  assert.equal(world.contexts.length, 0, 'no context is created when the formal game validation fails');
  assert.equal(world.runs.length, 0);

  const src = fs.readFileSync(LOCAL_RUN_PATH, 'utf8').replace(/\r\n?/g, '\n');
  const resolveBody = sliceBetween(src, 'function resolveGameSpecs(opts, games)', 'function realpathForGuard(');
  const formalBranch = sliceBetween(resolveBody, "} else if (source === FORMAL_TRAJECTORY_SOURCE) {", '} else {');
  assert.ok(formalBranch.includes('buildFormalGameSpec(id, { extraSteps, readySelectors, screenSelectors })'), 'formal branch still calls buildFormalGameSpec');
  assert.equal(formalBranch.includes('buildSweepGameSpec'), false, 'sweep builder must not leak into the formal branch');
  assert.equal(formalBranch.includes('getSweepSteps'), false, 'formal branch must not use sweep trajectories');
});

// ---------------------------------------------------------------------------
// 6) Fail-closed default runs and malformed injected specs
// ---------------------------------------------------------------------------

test('M392 fail-closed: failed sweep stage-lock / paused-visible waits make the default dual run red (never green)', async () => {
  // boxhead: the sweep tier-set wait itself fails -> every arm's stage-lock
  // step is failed and p0/report stay false.
  const boxWorld = createFakeWorld({
    waitForSelectorThrows: (selector) => selector === BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR,
  });
  const boxReport = await runLocalDualRun({
    games: ['boxhead'],
    bundleScript: BUNDLE,
    browser: boxWorld.browser,
  });
  assert.equal(boxReport.status, 'completed');
  assert.equal(boxReport.ok, false, 'failed sweep stage-lock must not be green');
  assert.equal(boxReport.p0.ok, false);
  assert.equal(boxReport.p0.stats.p0PassedGames, 0);
  const boxGame = boxReport.p0.gameResults.find((g) => g.gameId === 'boxhead');
  assert.equal(boxGame.p0Pass, false);
  for (const key of FAILED_STEP_KEYS) {
    assert.ok(boxGame.failedSteps[key].includes('stage-lock'), `boxhead/${key} stage-lock must be recorded failed: ${JSON.stringify(boxGame.failedSteps[key])}`);
  }
  for (const { page } of pagesForGame(boxWorld, 'boxhead')) {
    assert.equal(page.waitForSelectorCalls.filter((c) => c.selector === BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR).length, 1,
      'boxhead attempted the sweep tier-set wait, not the tier0 pin');
    assert.equal(page.waitForSelectorCalls.some((c) => c.selector === '#stage[width="390"]'), false);
  }

  // crossy-road: the paused-visible #pause wait fails -> red; no exit click.
  const crossyWorld = createFakeWorld({
    waitForSelectorThrows: (selector) => selector === '#pause',
  });
  const crossyReport = await runLocalDualRun({
    games: ['crossy-road'],
    bundleScript: BUNDLE,
    browser: crossyWorld.browser,
  });
  assert.equal(crossyReport.status, 'completed');
  assert.equal(crossyReport.ok, false);
  assert.equal(crossyReport.p0.ok, false);
  assert.equal(crossyReport.p0.stats.p0PassedGames, 0);
  const crossyGame = crossyReport.p0.gameResults.find((g) => g.gameId === 'crossy-road');
  assert.equal(crossyGame.p0Pass, false);
  for (const key of FAILED_STEP_KEYS) {
    assert.ok(crossyGame.failedSteps[key].includes('paused-visible'), `crossy-road/${key} paused-visible must be recorded failed: ${JSON.stringify(crossyGame.failedSteps[key])}`);
  }
  for (const { page } of pagesForGame(crossyWorld, 'crossy-road')) {
    assert.equal(page.clickedSelectors.includes('#pause-exit'), false, 'crossy-road default run never clicks #pause-exit');
  }

  // Malformed injected specs are still rejected before any browser work.
  const specWorld = createFakeWorld();
  await assert.rejects(
    () => runLocalDualRun({
      games: ['boxhead'],
      bundleScript: BUNDLE,
      browser: specWorld.browser,
      gameSpecs: [{ id: 'boxhead', steps: [{ name: 'tiny', action: 'waitMs', ms: 1 }] }],
    }),
    /at least 5 steps/,
  );
  await assert.rejects(
    () => runLocalDualRun({
      games: ['boxhead'],
      bundleScript: BUNDLE,
      browser: specWorld.browser,
      gameSpecs: [{
        id: 'boxhead',
        steps: [
          { name: 's0', action: 'waitMs', ms: 1 },
          { name: 's1', action: 'click' },
          { name: 's2', action: 'waitMs', ms: 1 },
          { name: 's3', action: 'waitMs', ms: 1 },
          { name: 's4', action: 'waitMs', ms: 1 },
        ],
      }],
    }),
    /requires a selector/,
  );
  assert.equal(specWorld.contexts.length, 0, 'malformed injected specs never reach the browser');
});

// ---------------------------------------------------------------------------
// 7) Deep-frozen independent copies / trajectory immutability
// ---------------------------------------------------------------------------

test('M392 returns deep-frozen independent snapshots and never mutates the frozen sweep/shared trajectory tables', () => {
  const before = {
    sweepBox: JSON.stringify(getSweepSteps('boxhead')),
    sweepCrossy: JSON.stringify(getSweepSteps('crossy-road')),
    sharedBox: JSON.stringify(getGameSteps('boxhead')),
    sharedCrossy: JSON.stringify(getGameSteps('crossy-road')),
  };
  const sweepSpecs = M2_GAMES.map((gameId) => buildSweepGameSpec(gameId));
  const sweepAgain = M2_GAMES.map((gameId) => buildSweepGameSpec(gameId));
  const sharedSpecs = M2_GAMES.map((gameId) => buildGameSpec(gameId));

  for (let i = 0; i < M2_GAMES.length; i += 1) {
    const gameId = M2_GAMES[i];
    assertDeepFrozen(sweepSpecs[i]);
    assertDeepFrozen(sweepAgain[i]);
    assertDeepFrozen(sharedSpecs[i]);
    assert.notEqual(sweepSpecs[i], sweepAgain[i]);
    assert.notEqual(sweepSpecs[i].steps, sweepAgain[i].steps);
    assert.notEqual(sweepSpecs[i].steps[0], sweepAgain[i].steps[0]);
    assert.notEqual(sweepSpecs[i].steps, getSweepSteps(gameId));
    assert.notEqual(sweepSpecs[i].probes, getGameProbes(gameId));
    assert.deepEqual(sweepSpecs[i], sweepAgain[i], `${gameId} sweep specs are deterministic`);
    assert.equal(Object.isFrozen(getSweepSteps(gameId)), true);
    assert.equal(getSweepSteps(gameId).every((s) => Object.isFrozen(s)), true);
  }
  assert.notEqual(sweepSpecs, sweepAgain);

  // Frozen results reject mutation (strict-mode ESM throws TypeError).
  const boxSweep = buildSweepGameSpec('boxhead');
  assert.throws(() => { boxSweep.steps[0].expect = 'mutated'; }, TypeError);
  assert.throws(() => { boxSweep.steps.push({ name: 'x', action: 'waitMs', ms: 1 }); }, TypeError);
  assert.throws(() => { boxSweep.readySelector = '#mutated'; }, TypeError);
  assert.equal(boxSweep.steps[0].expect, BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR);

  // Inputs are copied, never aliased into the frozen returned spec.
  const extra = [{ name: 'm392-extra', action: 'waitMs', ms: 5 }];
  const screens = ['#m392-a'];
  const probes = ['custom-probe'];
  const built = buildSweepGameSpec('clash-royale', {
    extraSteps: { 'clash-royale': extra },
    screenSelectors: { 'clash-royale': screens },
    readySelectors: { 'clash-royale': '#ready-override' },
  });
  extra[0].ms = 999;
  extra.push({ name: 'mutated-extra', action: 'waitMs', ms: 1 });
  screens.push('#m392-b');
  probes.push('mutated-probe');
  assert.equal(built.steps[built.steps.length - 1].ms, 5, 'extra step input mutation does not leak into the spec');
  assert.equal(built.steps.length, getSweepSteps('clash-royale').length + 1);
  assert.deepEqual(built.screenSelectors, ['#m392-a']);
  assert.equal(built.readySelector, '#ready-override');
  assert.equal(Object.isFrozen(extra[0]), false, 'caller input object stays mutable');

  // Frozen trajectory tables are untouched by every build/run above.
  assert.equal(JSON.stringify(getSweepSteps('boxhead')), before.sweepBox);
  assert.equal(JSON.stringify(getSweepSteps('crossy-road')), before.sweepCrossy);
  assert.equal(JSON.stringify(getGameSteps('boxhead')), before.sharedBox);
  assert.equal(JSON.stringify(getGameSteps('crossy-road')), before.sharedCrossy);
  assert.equal(JSON.stringify(BOXHEAD_SWEEP_STEPS), before.sweepBox);
  assert.equal(JSON.stringify(CROSSY_ROAD_SWEEP_STEPS), before.sweepCrossy);
});

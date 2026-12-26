// M343: pure-Node toothy tests for tools/m2/local-dual-run.mjs.
// No Chrome/Playwright is launched: a Playwright-shaped fake browser drives
// the ABBA runner, and the real-launch path is exercised with a fake
// `chromium.launch` returning the same fake browser. Slot tests use temp
// `.team/slots` directories only.
// M371: the legacy fake page/context below has no off()/on() cleanup hooks, so
// the wired M356 collector fails closed (attach-failed) exactly as before —
// no existing M343 assertion is relaxed; the five-channel path is covered by
// test/m2/m371-*.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  LOCAL_DUAL_RUN_SCHEMA_VERSION,
  DEFAULT_GAMES,
  DEFAULT_OUT_DIR,
  READY_SELECTORS,
  SCREEN_SELECTORS,
  PENDING_BUNDLE_INJECTION,
  normalizeGameIds,
  buildGameSpec,
  resolveOutDir,
  writeLocalDualOutputs,
  validateOptInBundleScript,
  isActiveSlotName,
  inspectTeamSlots,
  resolveMainCheckoutRoot,
  acquireLocalSlot,
  releaseLocalSlot,
  summarizeSlotHandle,
  startStaticServer,
  runLocalDualRun,
  parseArgs,
  LOCAL_DUAL_RUN_USAGE,
} from '../../tools/m2/local-dual-run.mjs';
import { getGameSteps, getGameProbes } from '../../tools/m2/trajectories.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const LOCAL_RUN_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'local-dual-run.mjs');

const BUNDLE = 'globalThis.__auditOptinReadback = () => ({ installed: true, tierCounts: { l1: 1 }, fallbackEventsByReason: { OTHER: 0 } });';
const SCHEDULE = ['native', 'opt-in', 'opt-in-again', 'native-again'];

function tmpDir(t, prefix = 'm343-dual-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function tinySpec(id = 'clash-royale') {
  return {
    id,
    entry: 'game.html',
    readySelector: '#screen-title',
    probes: ['screens'],
    screenSelectors: ['#screen-title'],
    genericSelectors: [],
    steps: [
      { name: 'step-0-wait', action: 'waitFor', expect: '#screen-title' },
      { name: 'step-1-click', action: 'click', selector: '#start-battle' },
      { name: 'step-2-hover', action: 'hover', selector: '#start-battle' },
      { name: 'step-3-key', action: 'pressKey', key: 'Escape' },
      { name: 'step-4-waitms', action: 'waitMs', ms: 0 },
    ],
  };
}

// ---------------------------------------------------------------------------
// Playwright-shaped fake browser (fresh context per arm; scripted evaluate)
// ---------------------------------------------------------------------------

function createFakeWorld(config = {}) {
  const world = {
    contexts: [],
    runs: [],
    config,
    bundleMarker: config.bundleMarker === undefined ? BUNDLE : config.bundleMarker,
    browserClosed: false,
  };
  function classifyInitScript(script) {
    if (world.bundleMarker && script === world.bundleMarker) return 'bundle';
    if (script.includes('__m2SnapshotFn')) return 'snapshot';
    if (script.includes('__m2EventTapState')) return 'event-tap';
    if (script.includes('Math.random=function')) return 'seed';
    return 'other';
  }
  function defaultSnapshot(runInfo, stepIndex) {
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
      initScriptSources: [],
      calls: [],
      on(event, handler) { (page.listeners[event] || (page.listeners[event] = [])).push(handler); },
      emit(event, arg) { for (const h of page.listeners[event] || []) h(arg); },
      async addInitScript(script) {
        const kind = classifyInitScript(String(script));
        page.initScripts.push(kind);
        page.initScriptSources.push(String(script));
        page.calls.push({ op: 'addInitScript', kind });
      },
      async goto(url, options) {
        const parts = String(url).split('/').filter(Boolean);
        const gameId = parts.length >= 2 ? parts[parts.length - 2] : 'unknown';
        runInfo.gameId = gameId;
        if (!world.perGame) world.perGame = new Map();
        if (!world.perGame.has(gameId)) world.perGame.set(gameId, []);
        const list = world.perGame.get(gameId);
        runInfo.runIndex = list.length;
        runInfo.arm = SCHEDULE[runInfo.runIndex] || `unknown-${runInfo.runIndex}`;
        list.push(runInfo);
        world.runs.push(runInfo);
        page.calls.push({ op: 'goto', url, options });
        if (typeof world.config.gotoThrowsFor === 'function') {
          const err = world.config.gotoThrowsFor(runInfo);
          if (err) throw new Error(err);
        }
      },
      async waitForTimeout(ms) { page.calls.push({ op: 'waitForTimeout', ms }); },
      async waitForSelector(sel, opts) { page.calls.push({ op: 'waitForSelector', sel, state: opts && opts.state }); },
      locator(sel) {
        return {
          first: () => ({
            async click(o) {
              page.calls.push({ op: 'click', sel, force: !!(o && o.force), timeout: o && o.timeout });
              const errSeed = (world.config.pageErrors || []).find((s) => s.when === 'click' && s.arm === runInfo.arm && s.selector === sel);
              if (errSeed) page.emit('pageerror', new Error(errSeed.message));
              const conSeed = (world.config.consoleErrors || []).find((s) => s.when === 'click' && s.arm === runInfo.arm && s.selector === sel);
              if (conSeed) page.emit('console', { type: () => 'error', text: () => conSeed.message });
              if (typeof world.config.clickThrowsFor === 'function') {
                const err = world.config.clickThrowsFor(runInfo, sel);
                if (err) throw new Error(err);
              }
            },
            async hover() { page.calls.push({ op: 'hover', sel }); },
          }),
        };
      },
      keyboard: { async press(key) { page.calls.push({ op: 'pressKey', key }); } },
      mouse: { async move(x, y) { page.calls.push({ op: 'mouseMove', x, y }); } },
      async evaluate(fn, arg) {
        const name = fn && fn.name ? fn.name : '(anonymous)';
        page.calls.push({ op: 'evaluate', name, arg: arg === undefined ? null : JSON.parse(JSON.stringify(arg)) });
        if (name === 'settleWaitInPage') {
          if (typeof world.config.settleFor === 'function') return world.config.settleFor(runInfo, arg);
          return { settledAt: 1, timedOut: false, timedOutCount: 0 };
        }
        if (name === 'seekInfiniteInPage') return { seeked: 0, committed: 0, frames: 0, pending: 0, ready: 0 };
        if (name === 'resumeInfiniteInPage') return 0;
        if (name === 'evaluateSnapshotInPage') {
          runInfo.snapshotIndex = (runInfo.snapshotIndex || 0) + 1;
          if (typeof world.config.snapshotThrowsFor === 'function') {
            const err = world.config.snapshotThrowsFor(runInfo, runInfo.snapshotIndex);
            if (err) throw new Error(err);
          }
          if (typeof world.config.snapshotFor === 'function') return world.config.snapshotFor(runInfo, runInfo.snapshotIndex, arg);
          return defaultSnapshot(runInfo, runInfo.snapshotIndex);
        }
        if (name === 'readEventTapInPage') {
          if (typeof world.config.eventTapFor === 'function') return world.config.eventTapFor(runInfo);
          return defaultTap(runInfo);
        }
        if (name === 'readOptinReadbackInPage') {
          if (typeof world.config.optinReadbackFor === 'function') return world.config.optinReadbackFor(runInfo);
          return defaultReadback(runInfo);
        }
        throw new Error(`unexpected evaluate ${name}`);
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
        page: null,
        async newPage() {
          const runInfo = {
            contextId: context.id,
            gameId: null,
            arm: null,
            runIndex: -1,
            snapshotIndex: 0,
            context,
            page: null,
          };
          const page = makePage(runInfo);
          runInfo.page = page;
          context.page = page;
          return page;
        },
        async close() { context.closed = true; },
      };
      world.contexts.push(context);
      return context;
    },
    async close() { world.browserClosed = true; },
  };
  return { world, browser };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// ABBA / symmetry / fresh context
// ---------------------------------------------------------------------------

test('M343 teeth: local dual-run executes strict ABBA with a fresh context per arm, symmetric driver ops and bundle only on opt-in arms', async (t) => {
  const outDir = tmpDir(t, 'm343-out-');
  const { world, browser } = createFakeWorld();
  const report = await runLocalDualRun({
    games: ['clash-royale'],
    bundleScript: BUNDLE,
    browser,
    gameSpecs: [tinySpec('clash-royale')],
    outDir,
  });
  assert.equal(report.schemaVersion, LOCAL_DUAL_RUN_SCHEMA_VERSION);
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true);
  assert.equal(report.abbaOrder.join(','), 'native,opt-in,opt-in-again,native-again');
  assert.equal(report.freshContextPerArm, true);
  assert.equal(report.slot.status, 'skipped-injected-driver');
  assert.equal(report.slot.chromeLockHeld, false);
  assert.equal(report.bundleInjection.status, 'injected');
  assert.equal(report.bundleInjection.gameSourceModified, false);
  assert.equal(report.bundleInjection.sha256, crypto.createHash('sha256').update(BUNDLE, 'utf8').digest('hex'));
  assert.equal(report.environment.formalWindow, false);
  assert.equal(report.environment.timingMeasured, false);
  assert.equal(report.environment.chromeLockHeld, false);
  assert.equal(report.environment.seed, 1592594996, 'default seed is the M2 formal seed in both arms');
  // M384: formal trajectory wiring is opt-in; the default M310 path/report
  // shape is unchanged (no `formal` section, no trajectorySource key). No
  // existing M343 assertion in this file is relaxed.
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'formal'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(report.environment, 'trajectorySource'), false);

  // ABBA order + fresh context per arm
  assert.equal(world.runs.length, 4);
  assert.deepEqual(world.runs.map((r) => r.arm), SCHEDULE);
  assert.equal(world.contexts.length, 4, 'one fresh context per arm');
  assert.equal(new Set(world.contexts.map((c) => c.id)).size, 4);
  assert.deepEqual(world.contexts.map((c) => c.closed), [true, true, true, true], 'every context closed');
  assert.deepEqual(world.runs.map((r) => r.contextId), [1, 2, 3, 4], 'each arm used its own context');
  assert.equal(world.runs[0].context.opts.viewport.width, 390);
  assert.equal(world.runs[0].context.opts.viewport.height, 844);

  // init scripts: seed + tap + snapshot symmetric on all four; bundle only on the two opt-in passes
  assert.deepEqual(world.runs.map((r) => r.page.initScripts), [
    ['seed', 'event-tap', 'snapshot'],
    ['seed', 'bundle', 'event-tap', 'snapshot'],
    ['seed', 'bundle', 'event-tap', 'snapshot'],
    ['seed', 'event-tap', 'snapshot'],
  ]);

  // two-arm symmetry: identical driver operation sequence (excluding init-script kinds)
  const opLogs = world.runs.map((r) => r.page.calls.filter((c) => c.op !== 'addInitScript'));
  for (let i = 1; i < opLogs.length; i += 1) {
    assert.equal(JSON.stringify(opLogs[i]), JSON.stringify(opLogs[0]), `arm ${SCHEDULE[i]} driver ops must match native`);
  }
  // every arm evaluated the same 5 snapshots, 5 settles, 5 seeks, 5 resumes + tap/optin readbacks
  assert.equal(world.runs[0].snapshotIndex, 5);
  const evalNames = opLogs[0].filter((c) => c.op === 'evaluate').map((c) => c.name);
  assert.equal(evalNames.filter((n) => n === 'evaluateSnapshotInPage').length, 5);
  assert.equal(evalNames.filter((n) => n === 'settleWaitInPage').length, 5);
  assert.equal(evalNames.filter((n) => n === 'seekInfiniteInPage').length, 5);
  assert.equal(evalNames.filter((n) => n === 'resumeInfiniteInPage').length, 5);
  assert.equal(evalNames.filter((n) => n === 'readEventTapInPage').length, 1, 'event tap readback runs on EVERY arm');
  assert.equal(evalNames.filter((n) => n === 'readOptinReadbackInPage').length, 1, 'opt-in readback runs on EVERY arm (symmetric driver work)');
  assert.equal(evalNames[evalNames.length - 2], 'readEventTapInPage');
  assert.equal(evalNames[evalNames.length - 1], 'readOptinReadbackInPage');

  // report P0 section
  const p0 = report.p0;
  assert.equal(p0.ok, true);
  assert.equal(p0.stats.games, 1);
  assert.equal(p0.stats.totalSteps, 5);
  assert.equal(p0.stats.p0PassedGames, 1);
  assert.equal(p0.stats.allOptInInstalled, true);
  assert.equal(p0.stats.allEventsMatched, true);
  assert.equal(p0.stats.allPageErrorsZero, true);
  const g = p0.gameResults[0];
  assert.equal(g.gameId, 'clash-royale');
  assert.equal(g.p0Pass, true);
  assert.equal(g.optInInstall.installStatus, 'installed');
  assert.equal(g.optInInstallAgain.installStatus, 'installed');
  assert.deepEqual(g.optInStats.tierCounts, { l1: 2, l2: 0, l3: 0, kernelSteps: 0 });
  assert.deepEqual(g.optInStats.fallbackEventsByReason, { BRIDGE_REJECT: 0, CIRCUIT_OPEN: 0 });
  assert.equal(g.eventComparison.pass, true);
  assert.equal(g.eventComparison.totalReference, 2);

  // out/ outputs only
  assert.deepEqual(
    fs.readdirSync(outDir).sort(),
    ['OPTIN-DUAL-RUN-REPORT.md', 'optin-dual-run-results.json', 'raw-traces.json'].sort(),
  );
  const raw = readJson(path.join(outDir, 'raw-traces.json'));
  assert.deepEqual(raw.traces.map((tr) => tr.arm), SCHEDULE, 'raw traces persisted in ABBA order');
  for (const tr of raw.traces) {
    assert.equal(tr.completedArm, true);
    assert.equal(tr.steps.length, 5);
    assert.equal(tr.expectedSteps, 5);
    assert.equal(tr.eventTap.installed, true);
    assert.equal(tr.flowError, null);
    // M371: collector fail-closed metadata on the legacy fake driver (no
    // fabricated channel zeros; existing assertions above stay unchanged).
    assert.equal(tr.pageErrorCollector.status, 'attach-failed');
    assert.deepEqual(tr.pageErrorCollector.measuredChannels, []);
    for (const channel of ['http404s', 'unhandledRejections', 'whiteScreens', 'crashes']) {
      assert.equal(Object.prototype.hasOwnProperty.call(tr, channel), false, `${channel} must stay absent when collector cannot attach`);
    }
  }
  const md = fs.readFileSync(path.join(outDir, 'OPTIN-DUAL-RUN-REPORT.md'), 'utf8');
  assert.match(md, /opt-in 实验臂双跑 P0 报告/);
  assert.match(md, /非计时窗/);
  assert.match(md, /全部游戏 P0 通过：\*\*是\*\*/);
});

test('M343 teeth: two games run ABBA independently and default games are the M2 preferred pair', async () => {
  assert.deepEqual([...DEFAULT_GAMES], ['clash-royale', 'boxhead']);
  assert.equal(READY_SELECTORS['clash-royale'], '#screen-title');
  assert.equal(READY_SELECTORS.boxhead, '#scr-title');
  assert.ok(SCREEN_SELECTORS['clash-royale'].includes('#screen-deck'));
  assert.ok(SCREEN_SELECTORS.boxhead.includes('#m-help'));
  assert.deepEqual(normalizeGameIds(undefined), ['clash-royale', 'boxhead']);
  assert.deepEqual(normalizeGameIds('boxhead, clash-royale'), ['boxhead', 'clash-royale']);
  assert.throws(() => normalizeGameIds('not-a-game'), /Unsupported game/);
  assert.throws(() => normalizeGameIds('boxhead,boxhead'), /Duplicate game/);

  const { world, browser } = createFakeWorld();
  const report = await runLocalDualRun({
    games: ['clash-royale', 'boxhead'],
    bundleScript: BUNDLE,
    browser,
    gameSpecs: [tinySpec('clash-royale'), tinySpec('boxhead')],
  });
  assert.equal(report.ok, true);
  assert.equal(world.runs.length, 8);
  assert.deepEqual(world.runs.slice(0, 4).map((r) => `${r.gameId}:${r.arm}`), SCHEDULE.map((a) => `clash-royale:${a}`));
  assert.deepEqual(world.runs.slice(4).map((r) => `${r.gameId}:${r.arm}`), SCHEDULE.map((a) => `boxhead:${a}`));
  assert.equal(world.contexts.length, 8);
  assert.equal(report.p0.stats.games, 2);
  assert.deepEqual(report.p0.gameResults.map((g) => g.gameId), ['clash-royale', 'boxhead']);
  assert.equal(report.p0.stats.p0PassedGames, 2);
  const snapProj = report.p0.p0Projection.snapshot;
  assert.equal(snapProj.compared, 2);
  assert.equal(snapProj.passed, 2);
  assert.equal(snapProj.onlyReference, 0);
  assert.equal(snapProj.onlyAdapted, 0);
  assert.equal(snapProj.onlyReferenceMeasured, true);
  assert.equal(snapProj.onlyAdaptedMeasured, true);
  assert.equal(snapProj.truncated, 0);
  assert.equal(snapProj.ignoreRects, false);
  assert.equal(report.p0.p0Projection.formalSchemaCompliant, false, 'pageErrors still only covers pageerror counts: formalSchemaCompliant stays false');
  assert.ok(Array.isArray(report.p0.p0Projection.formalSchemaGaps) && report.p0.p0Projection.formalSchemaGaps.length > 0);
  assert.ok(report.p0.p0Projection.formalSchemaGaps.some((g) => g.startsWith('pageErrors.perGame.clash-royale.nonFavicon404: unmeasured')));
  assert.ok(report.p0.p0Projection.formalSchemaGaps.some((g) => g.startsWith('pageErrors.perGame.boxhead.nonFavicon404: unmeasured')));
  assert.ok(report.p0.p0Projection.formalSchemaGaps.some((g) => g.startsWith('pageErrors.perGame.metro-dash: missing')));
  assert.ok(!report.p0.p0Projection.formalSchemaGaps.some((g) => g.startsWith('p0.snapshot.onlyReference')));
  assert.equal(report.p0.p0Projection.pageErrors.coversAllNineGames, false);
});

test('M343 teeth: local dual-run end-to-end p0Projection reports measured node-set onlyReference/onlyAdapted when one adapted arm drops a node', async () => {
  const { world, browser } = createFakeWorld({
    snapshotFor: (runInfo, stepIndex) => {
      const root = {
        node: 'element',
        tag: 'div',
        id: 'app',
        attrs: { class: 'state-' + stepIndex },
        rect: { x: 0, y: 0, width: 390, height: 844 },
        children: [{ node: 'text', text: 'step-' + stepIndex }],
      };
      if (runInfo.arm === 'opt-in' && stepIndex === 2) root.children = [];
      return { root, screens: { '#screen-title': { hidden: stepIndex > 1, childCount: 1 } }, probes: {} };
    },
  });
  const report = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser, gameSpecs: [tinySpec()] });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false, 'a dropped node must fail the P0 comparison');
  const g = report.p0.gameResults[0];
  assert.equal(g.snapshotMatchesNative, false);
  assert.equal(g.snapshotMatchesNativeAgain, true);
  const snapProj = report.p0.p0Projection.snapshot;
  assert.equal(snapProj.onlyReference, 1, 'exactly the text node dropped from the opt-in snapshot is reference-only');
  assert.equal(snapProj.onlyAdapted, 0);
  assert.equal(snapProj.onlyReferenceMeasured, true);
  assert.equal(snapProj.onlyAdaptedMeasured, true);
  assert.equal(snapProj.passed, 0);
  assert.deepEqual(snapProj.nodeDiffDetail, [{
    gameId: 'clash-royale',
    measured: true,
    onlyReference: 1,
    onlyAdapted: 0,
    reason: null,
    divergedSteps: [{ index: 1, name: 'step-1-click', onlyReference: 1, onlyAdapted: 0 }],
  }]);
  assert.equal(report.p0.p0Projection.formalSchemaCompliant, false);
  assert.equal(report.p0.p0Projection.formalSchemaGaps.some((x) => x.startsWith('p0.snapshot.onlyReference')), false, 'measured onlyReference is not an unmeasured gap');
});

// ---------------------------------------------------------------------------
// pageErrors attribution / settle / step failures / flow errors
// ---------------------------------------------------------------------------

test('M343 teeth: pageErrors are attributed to the offending arm only and fail p0Pass', async () => {
  const { world, browser } = createFakeWorld({
    pageErrors: [{ when: 'click', arm: 'opt-in', selector: '#start-battle', message: 'optin-pageerror' }],
    consoleErrors: [{ when: 'click', arm: 'native-again', selector: '#start-battle', message: 'native-console-error' }],
  });
  const report = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser, gameSpecs: [tinySpec()] });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false);
  const g = report.p0.gameResults[0];
  assert.deepEqual(g.pageErrors, { native: 0, nativeAgain: 0, optIn: 1, optInAgain: 0 });
  assert.deepEqual(g.consoleErrors, { native: 0, nativeAgain: 1, optIn: 0, optInAgain: 0 });
  assert.equal(g.behaviorPass, true, 'behavior/events/install still agree');
  assert.equal(g.pageErrorsZero, false);
  assert.equal(g.p0Pass, false);
  assert.equal(report.p0.pageErrorSummary.totalPageErrors, 1);
  assert.deepEqual(report.p0.pageErrorSummary.perGame[0].missingArms, []);
  assert.equal(report.p0.stats.allPageErrorsZero, false);
  // raw trace carries the step attribution for the one arm that errored
  const optInRun = world.runs.find((r) => r.arm === 'opt-in');
  assert.ok(optInRun);
  const traces = world.runs.map((r) => r.page);
  assert.equal(traces.length, 4);
  // console-only error on native-again must not change pageErrors counts
  assert.equal(g.pageErrors.nativeAgain, 0);
});

test('M343 teeth: console-only errors are reported without failing pageErrorsZero/p0Pass', async () => {
  const { browser } = createFakeWorld({
    consoleErrors: [{ when: 'click', arm: 'opt-in', selector: '#start-battle', message: 'console-only' }],
  });
  const report = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser, gameSpecs: [tinySpec()] });
  assert.equal(report.ok, true);
  const g = report.p0.gameResults[0];
  assert.equal(g.consoleErrors.optIn, 1);
  assert.equal(g.pageErrors.optIn, 0);
  assert.equal(g.pageErrorsZero, true);
  assert.equal(g.p0Pass, true);
});

test('M343 teeth: settle timeouts are recorded per step honestly without faking a pass/failure', async (t) => {
  const outDir = tmpDir(t, 'm343-settle-');
  const { world, browser } = createFakeWorld({
    settleFor: (runInfo) => (runInfo.arm === 'opt-in'
      ? { settledAt: 2, timedOut: true, timedOutCount: 2 }
      : { settledAt: 1, timedOut: false, timedOutCount: 0 }),
  });
  const report = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser, gameSpecs: [tinySpec()], outDir });
  assert.equal(report.ok, true);
  assert.equal(world.runs.length, 4);
  const raw = readJson(path.join(outDir, 'raw-traces.json'));
  const optInTrace = raw.traces.find((tr) => tr.arm === 'opt-in');
  assert.equal(optInTrace.steps.every((s) => s.settleTimedOut === true && s.settleTimedOutCount === 2), true, 'internal settle deadline fallback recorded on every step');
  const nativeTrace = raw.traces.find((tr) => tr.arm === 'native');
  assert.equal(nativeTrace.steps.every((s) => s.settleTimedOut === undefined), true);
});

test('M343 teeth: step failure, snapshot error and goto flowError fail closed but keep sweeping the other arms', async (t) => {
  // step failure on opt-in click only
  const clickWorld = createFakeWorld({
    clickThrowsFor: (runInfo, sel) => (runInfo.arm === 'opt-in' && sel === '#start-battle' ? 'click timeout (simulated)' : null),
  });
  const clickReport = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: clickWorld.browser, gameSpecs: [tinySpec()] });
  assert.equal(clickReport.ok, false);
  assert.equal(clickWorld.world.runs.length, 4, 'fault isolation: all four arms still ran');
  const cg = clickReport.p0.gameResults[0];
  assert.equal(cg.behaviorPass, false);
  assert.deepEqual(cg.failedSteps.optIn, ['step-1-click']);
  assert.equal(cg.firstDivergentStep.stepIndex, 1);
  assert.equal(cg.optInMatchesNative, false);

  // snapshot error on opt-in step 2
  const snapWorld = createFakeWorld({
    snapshotThrowsFor: (runInfo, stepIndex) => (runInfo.arm === 'opt-in' && stepIndex === 2 ? 'snapshot evaluate died' : null),
  });
  const snapOut = tmpDir(t, 'm343-snap-');
  const snapReport = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: snapWorld.browser, gameSpecs: [tinySpec()], outDir: snapOut });
  assert.equal(snapReport.ok, false);
  const snapRaw = readJson(path.join(snapOut, 'raw-traces.json'));
  const optInSnapTrace = snapRaw.traces.find((tr) => tr.arm === 'opt-in');
  assert.match(optInSnapTrace.steps[1].snapshot.error, /snapshot evaluate died/);
  assert.equal(optInSnapTrace.steps[0].ok, true);
  assert.equal(snapReport.p0.gameResults[0].p0Pass, false);

  // goto flowError on opt-in: arm missing, others sweep
  const gotoWorld = createFakeWorld({
    gotoThrowsFor: (runInfo) => (runInfo.arm === 'opt-in' ? 'goto exploded' : null),
  });
  const gotoOut = tmpDir(t, 'm343-goto-');
  const gotoReport = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: gotoWorld.browser, gameSpecs: [tinySpec()], outDir: gotoOut });
  assert.equal(gotoReport.ok, false);
  assert.equal(gotoWorld.world.runs.length, 4);
  assert.equal(gotoWorld.world.contexts.length, 4);
  assert.equal(gotoWorld.world.contexts.every((c) => c.closed === true), true, 'contexts closed even when goto throws');
  const gg = gotoReport.p0.gameResults[0];
  assert.equal(gg.missingReasons.optIn, 'flow-error');
  assert.ok(gg.missingArms.includes('optIn'));
  assert.equal(gg.pageErrorsZero, false, 'incomplete arm pageErrors is unknown, never a measured zero');
  assert.equal(gg.p0Pass, false);
  const gotoRaw = readJson(path.join(gotoOut, 'raw-traces.json'));
  const gotoOptIn = gotoRaw.traces.find((tr) => tr.arm === 'opt-in');
  assert.match(gotoOptIn.flowError, /goto exploded/);
  assert.equal(gotoOptIn.steps.length, 0);
  assert.equal(gotoOptIn.completedArm, false);
});

test('M343 teeth: identical step failure on all four arms fails closed end-to-end', async () => {
  const failWorld = createFakeWorld({
    clickThrowsFor: (runInfo, sel) => (sel === '#start-battle' ? 'click timeout (all arms)' : null),
  });
  const report = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: failWorld.browser, gameSpecs: [tinySpec()] });
  assert.equal(failWorld.world.runs.length, 4, 'all four arms still ran');
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false, 'identical click failure on all four arms must not be green');
  const g = report.p0.gameResults[0];
  assert.equal(g.p0Pass, false);
  assert.equal(g.behaviorPass, false);
  assert.deepEqual([...g.missingArms].sort(), ['native', 'nativeAgain', 'optIn', 'optInAgain']);
  for (const arm of ['native', 'nativeAgain', 'optIn', 'optInAgain']) {
    assert.equal(g.missingReasons[arm], 'failed-step');
    assert.deepEqual(g.stepFailures[arm].failedSteps, ['step-1-click']);
  }
  assert.equal(report.p0.stats.p0PassedGames, 0);
});

test('M343 teeth: identical snapshot error on all four arms fails closed end-to-end', async () => {
  const snapWorld = createFakeWorld({
    snapshotThrowsFor: (runInfo, stepIndex) => (stepIndex === 2 ? 'snapshot evaluate died (all arms)' : null),
  });
  const report = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: snapWorld.browser, gameSpecs: [tinySpec()] });
  assert.equal(report.ok, false, 'identical snapshot.error on all four arms must not be green');
  const g = report.p0.gameResults[0];
  assert.equal(g.p0Pass, false);
  assert.equal(g.behaviorPass, false);
  assert.equal(g.snapshotDeterministic, false);
  assert.equal(g.snapshotMatchesNative, false);
  assert.equal(g.snapshotMatchesNativeAgain, false);
  for (const arm of ['native', 'nativeAgain', 'optIn', 'optInAgain']) {
    assert.deepEqual(g.stepFailures[arm].snapshotErrorSteps, ['step-1-click']);
    assert.equal(g.stepFailures[arm].failedSteps.includes('step-1-click'), true, 'runTrajectoryArm marks the step ok=false when its snapshot threw');
  }
  assert.equal(report.p0.stats.p0PassedGames, 0);
  assert.equal(report.p0.p0Projection.snapshot.passed, 0);
});

// ---------------------------------------------------------------------------
// Bundle injection interface: pending / invalid / buildBundle
// ---------------------------------------------------------------------------

test('M343 teeth: missing or invalid bundle fails closed as pending-integration, never launches the driver, and records the injection point', async (t) => {
  const outDir = tmpDir(t, 'm343-pending-');
  const { world, browser } = createFakeWorld();
  let newContextCalls = 0;
  const spyBrowser = { async newContext(...args) { newContextCalls += 1; return browser.newContext(...args); }, async close() {} };
  const report = await runLocalDualRun({ games: ['clash-royale'], browser: spyBrowser, outDir });
  assert.equal(report.status, 'pending-integration');
  assert.equal(report.ok, false);
  assert.equal(report.p0, null);
  assert.equal(newContextCalls, 0, 'no browser context created without a bundle');
  assert.equal(world.contexts.length, 0);
  assert.equal(report.bundleInjection.status, 'pending-integration');
  assert.equal(report.bundleInjection.ok, false);
  assert.equal(report.bundleInjection.gameSourceModified, false);
  assert.match(report.bundleInjection.injectionPoint, /page\.addInitScript\(bundleScript\)/);
  assert.match(report.bundleInjection.contract, /__auditOptinReadback/);
  assert.match(report.bundleInjection.contract, /__auditCircuitCoordinator\.snapshot\(\)/, 'contract names the real UnifiedCircuitCoordinator snapshot() shape');
  assert.equal(report.bundleInjection.pendingIntegrationPoint.expectedGlobals.includes('__auditUnifiedCircuitCoordinator'), true);
  assert.deepEqual(report.bundleInjection.pendingIntegrationPoint.requiredReadback, ['installed', 'tierCounts', 'fallbackEventsByReason']);
  assert.deepEqual([...report.bundleInjection.pendingIntegrationPoint.requiredReadback], ['installed', 'tierCounts', 'fallbackEventsByReason']);
  assert.equal(report.slot.status, 'not-acquired');
  assert.equal(report.slot.chromeLockHeld, false);
  assert.deepEqual(Object.keys(PENDING_BUNDLE_INJECTION).includes('injectionPoint'), true);
  // pending report written to out/, no raw traces / markdown
  assert.deepEqual(fs.readdirSync(outDir), ['optin-dual-run-results.json']);
  assert.equal(readJson(path.join(outDir, 'optin-dual-run-results.json')).status, 'pending-integration');

  // invalid bundle script (node builtin require) is rejected before any driver use
  const invalid = await runLocalDualRun({ games: ['clash-royale'], browser: spyBrowser, bundleScript: 'const fs = require("node:fs");' });
  assert.equal(invalid.status, 'pending-integration');
  assert.match(invalid.reason, /invalid bundle script/);
  assert.equal(newContextCalls, 0);

  // buildBundle throw is also fail-closed
  const threw = await runLocalDualRun({ games: ['clash-royale'], browser: spyBrowser, buildBundle: async () => { throw new Error('bundler offline'); } });
  assert.equal(threw.status, 'pending-integration');
  assert.match(threw.reason, /buildBundle threw: bundler offline/);

  // buildBundle success runs with the returned script and records its sha256
  const built = createFakeWorld({ bundleMarker: '/*built*/globalThis.__x=1;' });
  const ok = await runLocalDualRun({
    games: ['clash-royale'],
    browser: built.browser,
    gameSpecs: [tinySpec()],
    buildBundle: async () => '/*built*/globalThis.__x=1;',
  });
  assert.equal(ok.status, 'completed');
  assert.equal(ok.ok, true);
  assert.equal(ok.bundleInjection.source, 'options.buildBundle()');
  assert.equal(ok.bundleInjection.sha256, crypto.createHash('sha256').update('/*built*/globalThis.__x=1;', 'utf8').digest('hex'));
});

// ---------------------------------------------------------------------------
// End-to-end fail-closed readback / event tap through the runner
// ---------------------------------------------------------------------------

test('M343 teeth: missing opt-in readback or bad stats fail closed end-to-end (no native-vs-native pass)', async () => {
  const noReadback = createFakeWorld({
    optinReadbackFor: (runInfo) => (runInfo.arm === 'opt-in' || runInfo.arm === 'opt-in-again'
      ? { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null }
      : { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null }),
  });
  const r1 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: noReadback.browser, gameSpecs: [tinySpec()] });
  assert.equal(r1.ok, false);
  assert.equal(r1.p0.stats.allOptInInstalled, false);
  assert.equal(r1.p0.gameResults[0].optInInstall.installStatus, 'missing-stats');
  assert.equal(r1.p0.gameResults[0].optInMatchesNative, false, 'native-vs-native self-agreement must not pass');
  assert.equal(r1.p0.gameResults[0].behaviorPass, false);
  assert.equal(r1.p0.gameResults[0].p0Pass, false);

  const badStats = createFakeWorld({
    optinReadbackFor: (runInfo) => ({
      installed: true,
      installError: null,
      tierCounts: runInfo.arm.startsWith('opt-in') ? { l1: 1 } : null,
      fallbackEventsByReason: null,
      stats: null,
    }),
  });
  const r2 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: badStats.browser, gameSpecs: [tinySpec()] });
  assert.equal(r2.ok, false);
  assert.equal(r2.p0.gameResults[0].optInInstall.installStatus, 'invalid-stats');

  const installError = createFakeWorld({
    optinReadbackFor: (runInfo) => ({ installed: false, installError: 'bundle install threw', tierCounts: null, fallbackEventsByReason: null }),
  });
  const r3 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: installError.browser, gameSpecs: [tinySpec()] });
  assert.equal(r3.ok, false);
  assert.equal(r3.p0.gameResults[0].optInInstall.installStatus, 'install-error');
  assert.match(r3.p0.gameResults[0].optInInstall.installError, /bundle install threw/);
});

test('M343 teeth: missing/truncated/mismatched event taps fail closed end-to-end', async () => {
  const mismatchWorld = createFakeWorld({
    eventTapFor: (runInfo) => ({
      installed: true,
      version: 'm2-event-tap/1',
      order: 2,
      dropped: 0,
      events: [
        { order: 1, kind: 'dispatch', type: 'click', target: 'button#start', currentTarget: 'button#start', defaultPrevented: false },
        { order: 2, kind: 'listener', type: 'click', target: 'button#start', currentTarget: 'button#start', defaultPrevented: runInfo.arm.startsWith('opt-in') },
      ],
      error: null,
    }),
  });
  const r1 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: mismatchWorld.browser, gameSpecs: [tinySpec()] });
  assert.equal(r1.ok, false);
  assert.equal(r1.p0.gameResults[0].eventComparison.pass, false);
  assert.equal(r1.p0.gameResults[0].eventComparison.reason, 'event-sequence-mismatch');
  assert.equal(r1.p0.gameResults[0].firstDivergentStep, null, 'snapshots agreed; only the event sequence diverged');
  assert.equal(r1.p0.gameResults[0].p0Pass, false);

  const truncatedWorld = createFakeWorld({
    eventTapFor: () => ({ installed: true, version: 'm2-event-tap/1', order: 2, dropped: 1, events: [], error: null }),
  });
  const r2 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: truncatedWorld.browser, gameSpecs: [tinySpec()] });
  assert.equal(r2.ok, false);
  assert.equal(r2.p0.gameResults[0].eventComparison.reason, 'tap-truncated');

  const missingWorld = createFakeWorld({
    eventTapFor: (runInfo) => (runInfo.arm === 'opt-in'
      ? { installed: false, version: null, order: 0, dropped: 0, events: [], error: 'tap not installed' }
      : { installed: true, version: 'm2-event-tap/1', order: 0, dropped: 0, events: [], error: null }),
  });
  const r3 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: missingWorld.browser, gameSpecs: [tinySpec()] });
  assert.equal(r3.ok, false);
  assert.equal(r3.p0.gameResults[0].eventComparison.reason, 'missing-tap');

  // installed tap with ZERO recorded events on every arm is fail-closed (no-events)
  const emptyWorld = createFakeWorld({
    eventTapFor: () => ({ installed: true, version: 'm2-event-tap/1', order: 0, dropped: 0, events: [], error: null }),
  });
  const r4 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: emptyWorld.browser, gameSpecs: [tinySpec()] });
  assert.equal(r4.ok, false, 'blank-page empty event logs must never produce a green P0');
  const g4 = r4.p0.gameResults[0];
  assert.equal(g4.p0Pass, false);
  assert.equal(g4.behaviorPass, false);
  assert.equal(g4.eventComparison.pass, false);
  assert.equal(g4.eventComparison.reason, 'no-events');
  assert.equal(g4.eventDeterminism.pass, false);
  assert.equal(r4.p0.stats.allEventsMatched, false);
  assert.equal(r4.p0.p0Projection.events.passed, 0);
});

test('M343 teeth: default seed is the M2 formal seed 1592594996 in both arms; explicit seed / seed:null override cleanly', async () => {
  const { world, browser } = createFakeWorld();
  const report = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser, gameSpecs: [tinySpec()] });
  assert.equal(report.environment.seed, 1592594996);
  assert.deepEqual(world.runs.map((r) => r.page.initScripts[0]), ['seed', 'seed', 'seed', 'seed']);
  assert.equal(world.runs.every((r) => r.page.initScriptSources[0].includes('state=1592594996>>>0')), true, 'seed script uses the formal seed in every arm');

  const { world: w2, browser: b2 } = createFakeWorld();
  const r2 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: b2, gameSpecs: [tinySpec()], seed: 42 });
  assert.equal(r2.environment.seed, 42);
  assert.equal(w2.runs.every((r) => r.page.initScriptSources[0].includes('state=42>>>0')), true, '--seed override applies to every arm');
  assert.equal(r2.ok, true);

  const { world: w3, browser: b3 } = createFakeWorld();
  const r3 = await runLocalDualRun({ games: ['clash-royale'], bundleScript: BUNDLE, browser: b3, gameSpecs: [tinySpec()], seed: null });
  assert.equal(r3.environment.seed, null);
  assert.equal(w3.runs.every((r) => !r.page.initScripts.includes('seed')), true);
  assert.equal(r3.ok, true);
});

// ---------------------------------------------------------------------------
// Slot protocol (.team/slots: 1 slot, rename release, never chrome.lock)
// ---------------------------------------------------------------------------

function makeTeamDir(t) {
  const root = tmpDir(t, 'm343-team-');
  fs.mkdirSync(path.join(root, '.team', 'slots'), { recursive: true });
  return root;
}

test('M343 teeth: slot lease allows one slot per owner, max two active, never touches chrome.lock, and releases by rename', (t) => {
  const teamDir = makeTeamDir(t);
  const slotsDir = path.join(teamDir, '.team', 'slots');
  const lockPath = path.join(teamDir, '.team', 'chrome.lock');
  assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
  assert.equal(isActiveSlotName('README.md'), false);
  assert.equal(isActiveSlotName('released-foo.lock'), false);
  assert.equal(isActiveSlotName('slot-a.lock.released-1'), false);
  assert.equal(isActiveSlotName('V5-CLEANUP-LOG.txt'), false);
  assert.equal(isActiveSlotName('slot-a.lock'), true);

  const first = acquireLocalSlot({ teamDir, owner: 'w-m343', task: 'unit', pid: 111, now: () => 1000 });
  assert.equal(first.ok, true);
  assert.equal(first.chromeLockHeld, false);
  assert.equal(fs.existsSync(lockPath), false, 'acquiring a slot must never create chrome.lock');
  assert.equal(fs.existsSync(first.slotPath), true);
  const content = fs.readFileSync(first.slotPath, 'utf8');
  assert.match(content, /owner=w-m343/);
  assert.match(content, /task=unit/);
  assert.match(content, /pid=111/);
  assert.match(content, /start=1970-01-01T00:00:01.000Z/);
  assert.equal(inspectTeamSlots(teamDir).activeSlots.length, 1);

  // same owner cannot take a second slot (1 slot per executor)
  const sameOwner = acquireLocalSlot({ teamDir, owner: 'w-m343', task: 'unit2', pid: 222, now: () => 1001 });
  assert.equal(sameOwner.ok, false);
  assert.match(sameOwner.reason, /already holds an active slot/);
  assert.equal(inspectTeamSlots(teamDir).activeSlots.length, 1);

  // second executor gets the second slot; third is refused (max 2)
  const second = acquireLocalSlot({ teamDir, owner: 'w-other', task: 'unit', pid: 333, now: () => 1002 });
  assert.equal(second.ok, true);
  assert.equal(inspectTeamSlots(teamDir).activeSlots.length, 2);
  const third = acquireLocalSlot({ teamDir, owner: 'w-third', task: 'unit', pid: 444, now: () => 1003 });
  assert.equal(third.ok, false);
  assert.match(third.reason, /active slots = 2/);
  assert.equal(inspectTeamSlots(teamDir).activeSlots.length, 2);

  // release ownership checks: wrong owner or pid refuses without renaming
  const wrongOwner = releaseLocalSlot({ slotPath: first.slotPath, owner: 'intruder', pid: 111, now: () => 2000 });
  assert.equal(wrongOwner.ok, false);
  assert.match(wrongOwner.reason, /refusing to rename/);
  assert.equal(fs.existsSync(first.slotPath), true);
  const wrongPid = releaseLocalSlot({ slotPath: first.slotPath, owner: 'w-m343', pid: 999, now: () => 2000 });
  assert.equal(wrongPid.ok, false);
  assert.equal(fs.existsSync(first.slotPath), true);

  // correct release renames (never deletes); released file still exists with content
  const released = releaseLocalSlot({ slotPath: first.slotPath, owner: 'w-m343', pid: 111, now: () => 2000 });
  assert.equal(released.ok, true);
  assert.equal(released.released, true);
  assert.equal(released.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(first.slotPath), false);
  assert.match(released.releasedToBasename, /^released-slot-w-m343-unit-111-2000/);
  assert.equal(fs.existsSync(released.releasedTo), true, 'released slot kept via rename, never removed');
  assert.match(fs.readFileSync(released.releasedTo, 'utf8'), /owner=w-m343/);
  assert.equal(inspectTeamSlots(teamDir).activeSlots.length, 1);

  // releasing an already-absent slot is a no-op not an error
  const again = releaseLocalSlot({ slotPath: first.slotPath, owner: 'w-m343', pid: 111, now: () => 2001 });
  assert.equal(again.ok, true);
  assert.equal(again.released, false);

  const secondReleased = releaseLocalSlot({ slotPath: second.slotPath, owner: 'w-other', pid: 333, now: () => 2002 });
  assert.equal(secondReleased.ok, true);
  assert.equal(inspectTeamSlots(teamDir).activeSlots.length, 0);

  // chrome.lock present => refuse and create nothing
  fs.writeFileSync(lockPath, 'owner=someone; task=timing; quiet=1', 'utf8');
  const blocked = acquireLocalSlot({ teamDir, owner: 'w-m343', task: 'unit', pid: 555, now: () => 3000 });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /chrome\.lock present/);
  assert.equal(inspectTeamSlots(teamDir).activeSlots.length, 0, 'no slot file created while chrome.lock exists');
  assert.equal(fs.existsSync(lockPath), true, 'never removes or renames chrome.lock');

  // source-level teeth: slot release only renames; no unlink/rmSync/Remove-Item in the module
  const src = fs.readFileSync(LOCAL_RUN_PATH, 'utf8');
  const codeOnly = src.split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join('\n');
  assert.ok(!/\bunlink|rmSync|rmdirSync|Remove-Item/.test(codeOnly), 'local-dual-run.mjs code must never delete files (rename-release only)');
  assert.ok(/renameSync\(slotPath, target\)/.test(codeOnly), 'releaseLocalSlot must rename the slot file');
  assert.ok(!/writeFileSync\([^)]*chromeLockPath/.test(codeOnly), 'must never write chrome.lock');
  assert.ok(!/require\(['"]playwright['"]\)|from\s+['"]playwright['"]/.test(src), 'playwright loaded lazily via read-only resolver only');
});

test('M343 teeth: resolveMainCheckoutRoot walks up to the .team owner; slot summary never claims chromeLockHeld', (t) => {
  const root = tmpDir(t, 'm343-root-');
  fs.mkdirSync(path.join(root, '.team', 'slots'), { recursive: true });
  const nested = path.join(root, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(resolveMainCheckoutRoot(nested), root);
  const summary = summarizeSlotHandle({ ok: true, owner: 'w-m343', task: 't', pid: 1, activeSlotsBefore: [], activeSlotsAfter: [] });
  assert.equal(summary.chromeLockHeld, false);
  assert.equal(summary.status, 'acquired');
  assert.equal(summarizeSlotHandle(null).chromeLockHeld, false);
});

test('M343 teeth: real launch path acquires/releases a slot by rename, and slot-unavailable branches never launch', async (t) => {
  const teamDir = makeTeamDir(t);
  const slotsDir = path.join(teamDir, '.team', 'slots');
  const launchOpts = [];
  const { world, browser } = createFakeWorld();
  const chromium = {
    async launch(opts) { launchOpts.push(opts); return browser; },
  };
  const outDir = tmpDir(t, 'm343-launch-');
  const report = await runLocalDualRun({
    games: ['clash-royale'],
    bundleScript: BUNDLE,
    gameSpecs: [tinySpec()],
    chromium,
    chromePath: 'C:/fake/chrome.exe',
    teamDir,
    slotOwner: 'w-m343',
    slotTask: 'smoke',
    slotPid: 4242,
    serverUrl: 'http://127.0.0.1:9',
    outDir,
  });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true);
  assert.equal(launchOpts.length, 1);
  assert.equal(launchOpts[0].executablePath, 'C:/fake/chrome.exe');
  assert.equal(launchOpts[0].headless, true);
  assert.deepEqual(launchOpts[0].args, ['--no-sandbox']);
  assert.equal(world.browserClosed, true, 'runner closes the browser it launched');
  assert.equal(report.environment.chromePath, 'C:/fake/chrome.exe');
  assert.equal(report.slot.status, 'acquired');
  assert.equal(report.slot.chromeLockHeld, false);
  assert.equal(report.slot.released, true);
  assert.equal(report.slot.releaseOk, true);
  assert.equal(report.slot.lockExistsAfterRelease, false);
  assert.match(report.slot.releasedTo, /^released-slot-w-m343-smoke-4242-/);
  const activeAfter = inspectTeamSlots(teamDir).activeSlots;
  assert.deepEqual(activeAfter, [], 'slot released after the run');
  assert.equal(fs.existsSync(path.join(teamDir, '.team', 'chrome.lock')), false);
  assert.ok(fs.readdirSync(slotsDir).some((n) => n.startsWith('released-slot-w-m343-smoke-4242-')));
  const written = readJson(path.join(outDir, 'optin-dual-run-results.json'));
  assert.equal(written.slot.releaseOk, true);
  assert.equal(written.slot.chromeLockHeld, false);

  // chrome.lock present -> slot-unavailable, no launch, no p0
  fs.writeFileSync(path.join(teamDir, '.team', 'chrome.lock'), 'owner=timing; quiet=1', 'utf8');
  let blockedLaunches = 0;
  const blocked = await runLocalDualRun({
    games: ['clash-royale'], bundleScript: BUNDLE, gameSpecs: [tinySpec()],
    chromium: { async launch() { blockedLaunches += 1; throw new Error('must not launch'); } },
    teamDir, slotPid: 4243, serverUrl: 'http://127.0.0.1:9',
  });
  assert.equal(blocked.status, 'slot-unavailable');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.p0, null);
  assert.equal(blockedLaunches, 0);
  assert.match(blocked.reason, /chrome\.lock present/);
  assert.equal(blocked.slot.chromeLockHeld, false);
  fs.unlinkSync(path.join(teamDir, '.team', 'chrome.lock'));

  // 2 active slots (other owners) -> slot-unavailable, no launch
  fs.writeFileSync(path.join(slotsDir, 'slot-a-1.lock'), 'owner=other-a\ntask=x\npid=1\nstart=x\n', 'utf8');
  fs.writeFileSync(path.join(slotsDir, 'slot-b-2.lock'), 'owner=other-b\ntask=x\npid=2\nstart=x\n', 'utf8');
  const full = await runLocalDualRun({
    games: ['clash-royale'], bundleScript: BUNDLE, gameSpecs: [tinySpec()],
    chromium: { async launch() { blockedLaunches += 1; throw new Error('must not launch'); } },
    teamDir, slotPid: 4244, serverUrl: 'http://127.0.0.1:9',
  });
  assert.equal(full.status, 'slot-unavailable');
  assert.match(full.reason, /active slots = 2/);
  assert.equal(blockedLaunches, 0);
  fs.renameSync(path.join(slotsDir, 'slot-a-1.lock'), path.join(slotsDir, 'released-slot-a-1.lock'));
  fs.renameSync(path.join(slotsDir, 'slot-b-2.lock'), path.join(slotsDir, 'released-slot-b-2.lock'));

  // same owner already holds a slot -> refused
  fs.writeFileSync(path.join(slotsDir, 'slot-w-m343-old-1.lock'), 'owner=w-m343\ntask=x\npid=9\nstart=x\n', 'utf8');
  const ownerHeld = await runLocalDualRun({
    games: ['clash-royale'], bundleScript: BUNDLE, gameSpecs: [tinySpec()],
    chromium: { async launch() { blockedLaunches += 1; throw new Error('must not launch'); } },
    teamDir, slotOwner: 'w-m343', slotPid: 4245, serverUrl: 'http://127.0.0.1:9',
  });
  assert.equal(ownerHeld.status, 'slot-unavailable');
  assert.match(ownerHeld.reason, /already holds an active slot/);
  assert.equal(blockedLaunches, 0);
  assert.equal(inspectTeamSlots(teamDir).activeSlots.length, 1, 'refused acquisition left the existing slot untouched');
});

test('M343 teeth: launch failure still releases the slot in finally (rollback cleanup)', async (t) => {
  const teamDir = makeTeamDir(t);
  let launches = 0;
  await assert.rejects(() => runLocalDualRun({
    games: ['clash-royale'],
    bundleScript: BUNDLE,
    gameSpecs: [tinySpec()],
    chromium: { async launch() { launches += 1; throw new Error('launch boom'); } },
    teamDir,
    slotOwner: 'w-m343',
    slotTask: 'fail',
    slotPid: 5151,
    serverUrl: 'http://127.0.0.1:9',
  }), /launch boom/);
  assert.equal(launches, 1);
  assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, [], 'slot released after launch failure');
  assert.ok(fs.readdirSync(path.join(teamDir, '.team', 'slots')).some((n) => n.startsWith('released-slot-w-m343-fail-5151-')));
});

test('M343 teeth: explicit slot config with an injected browser takes and release-renames a slot too', async (t) => {
  const teamDir = makeTeamDir(t);
  const { browser } = createFakeWorld();
  const report = await runLocalDualRun({
    games: ['clash-royale'],
    bundleScript: BUNDLE,
    browser,
    gameSpecs: [tinySpec()],
    slot: { teamDir, owner: 'w-m343', task: 'injected', pid: 6161 },
  });
  assert.equal(report.ok, true);
  assert.equal(report.slot.status, 'acquired');
  assert.equal(report.slot.released, true);
  assert.equal(report.slot.chromeLockHeld, false);
  assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
});

// ---------------------------------------------------------------------------
// Out-dir guard / bundle validation / CLI / trajectories / static server
// ---------------------------------------------------------------------------

test('M343 teeth: out-dir guard refuses reports/ (traversal + case) and bundle validation computes sha256', (t) => {
  assert.throws(() => resolveOutDir(path.join(AUDIT_ROOT, 'reports')), /refusing to write under reports/);
  assert.throws(() => resolveOutDir(path.join(AUDIT_ROOT, 'reports', 'm343')), /refusing to write under reports/);
  assert.throws(() => resolveOutDir(path.join(AUDIT_ROOT, 'reports', '..', 'reports', 'x')), /refusing to write under reports/);
  assert.equal(resolveOutDir(path.join(AUDIT_ROOT, 'out', 'm343-test')), path.resolve(AUDIT_ROOT, 'out', 'm343-test'));
  const tmp = tmpDir(t, 'm343-okout-');
  assert.equal(resolveOutDir(tmp), path.resolve(tmp));
  assert.throws(() => writeLocalDualOutputs(path.join(AUDIT_ROOT, 'reports', 'm343-test'), { x: 1 }, null), /refusing to write under reports/);

  const v = validateOptInBundleScript(BUNDLE);
  assert.equal(v.ok, true);
  assert.equal(v.bytes, Buffer.byteLength(BUNDLE, 'utf8'));
  assert.equal(v.sha256, crypto.createHash('sha256').update(BUNDLE, 'utf8').digest('hex'));
  assert.equal(validateOptInBundleScript('').ok, false);
  assert.equal(validateOptInBundleScript('   ').ok, false);
  assert.equal(validateOptInBundleScript(null).ok, false);
  assert.equal(validateOptInBundleScript('require("node:fs")').reason, 'bundle-script-requires-node-builtin');
  assert.equal(validateOptInBundleScript("import x from 'node:path';").reason, 'bundle-script-imports-node-builtin');
  assert.equal(validateOptInBundleScript('const a = 1;').ok, true);
});

test('M343 teeth: parseArgs validates flags and defaults to the preferred games + out/ directory', () => {
  const defaults = parseArgs([]);
  assert.deepEqual(defaults.games, ['clash-royale', 'boxhead']);
  assert.equal(defaults.outDir, DEFAULT_OUT_DIR);
  assert.match(DEFAULT_OUT_DIR, /[\\/]out[\\/]m343-optin-dual-run$/);
  assert.equal(defaults.ignoreRects, false);
  assert.equal(defaults.stepTimeoutMs, 20000);
  assert.equal(defaults.seed, 1592594996, 'CLI defaults to the M2 formal seed');
  assert.equal(defaults.trajectorySource, 'm310', 'M384: formal trajectory source is opt-in; CLI default stays m310');
  assert.equal(defaults.help, false);
  assert.equal(parseArgs(['--seed', '7']).seed, 7, '--seed still overrides the default');

  const parsed = parseArgs(['--games=boxhead', '--out-dir', 'out/custom', '--ignore-rects', '--seed', '42', '--step-timeout-ms', '5000', '--chrome', 'C:/x/chrome.exe']);
  assert.deepEqual(parsed.games, ['boxhead']);
  assert.equal(parsed.outDir, path.resolve('out/custom'));
  assert.equal(parsed.ignoreRects, true);
  assert.equal(parsed.seed, 42);
  assert.equal(parsed.stepTimeoutMs, 5000);
  assert.equal(parsed.chromePath, path.resolve('C:/x/chrome.exe'));

  assert.throws(() => parseArgs(['--games', 'nope']), /Unsupported game/);
  assert.throws(() => parseArgs(['--bogus']), /Unknown argument/);
  assert.throws(() => parseArgs(['--seed', '1.5']), /--seed must be an integer/);
  assert.throws(() => parseArgs(['--step-timeout-ms', '500']), /--step-timeout-ms/);
  assert.throws(() => parseArgs(['--games']), /Missing value for --games/);
  assert.equal(parseArgs(['--help']).help, true);
});

test('M343 teeth: CLI without a bundle exits 2 with a pending-integration out/ report and never starts Chrome', (t) => {
  const outDir = tmpDir(t, 'm343-cli-');
  const cli = spawnSync(process.execPath, [LOCAL_RUN_PATH, '--games', 'clash-royale', '--out-dir', outDir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(cli.status, 2, `pending CLI must exit 2: stderr=${cli.stderr}`);
  const stdout = JSON.parse(cli.stdout);
  assert.equal(stdout.status, 'pending-integration');
  assert.equal(stdout.ok, false);
  assert.match(stdout.reason, /no audit bundle supplied/);
  assert.deepEqual(fs.readdirSync(outDir), ['optin-dual-run-results.json']);
  const written = readJson(path.join(outDir, 'optin-dual-run-results.json'));
  assert.equal(written.schemaVersion, LOCAL_DUAL_RUN_SCHEMA_VERSION);
  assert.equal(written.status, 'pending-integration');
  assert.equal(written.bundleInjection.status, 'pending-integration');

  const help = spawnSync(process.execPath, [LOCAL_RUN_PATH, '--help'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(help.status, 0);
  assert.equal(help.stdout.trim(), LOCAL_DUAL_RUN_USAGE);

  const badArg = spawnSync(process.execPath, [LOCAL_RUN_PATH, '--nope'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(badArg.status, 2);
  assert.match(badArg.stderr, /Unknown argument/);

  const missingBundle = spawnSync(process.execPath, [LOCAL_RUN_PATH, '--bundle-script', path.join(outDir, 'nope.js'), '--out-dir', outDir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(missingBundle.status, 2);
  assert.match(missingBundle.stderr, /failed to read --bundle-script/);
});

test('M343 teeth: buildGameSpec reuses M310 steps/probes and supports validated extra steps', () => {
  // M392: buildGameSpec keeps the shared M310 GAME_STEPS contract verbatim;
  // this pin is NOT relaxed. The local-dual-run default specs moved to
  // buildSweepGameSpec (getSweepSteps) and are pinned by
  // test/m2/m392-local-dual-run-sweep-specs.test.mjs.
  for (const gameId of ['clash-royale', 'boxhead']) {
    const spec = buildGameSpec(gameId);
    const baseSteps = getGameSteps(gameId);
    assert.equal(spec.id, gameId);
    assert.equal(spec.entry, 'game.html');
    assert.equal(spec.steps.length, baseSteps.length);
    assert.equal(spec.baseStepCount, baseSteps.length);
    assert.equal(spec.extendedStepCount, baseSteps.length);
    assert.deepEqual(spec.steps.map((s) => s.name), baseSteps.map((s) => s.name), `${gameId} steps must be the M310 trajectory verbatim`);
    assert.deepEqual(spec.probes, [...getGameProbes(gameId)]);
    assert.equal(Object.isFrozen(spec), true);
  }
  assert.equal(buildGameSpec('clash-royale').readySelector, '#screen-title');
  assert.equal(buildGameSpec('boxhead').readySelector, '#scr-title');

  const extended = buildGameSpec('clash-royale', { extraSteps: { 'clash-royale': [{ name: 'extra-tail', action: 'waitMs', ms: 10 }] } });
  assert.equal(extended.steps.length, getGameSteps('clash-royale').length + 1);
  assert.equal(extended.steps[extended.steps.length - 1].name, 'extra-tail');
  assert.equal(extended.baseStepCount, getGameSteps('clash-royale').length);
  assert.throws(() => buildGameSpec('clash-royale', { extraSteps: { 'clash-royale': [{ name: 'title-stable', action: 'waitMs', ms: 1 }] } }), /duplicate step name/);
  assert.throws(() => buildGameSpec('clash-royale', { extraSteps: { 'clash-royale': [{ name: 'bad-click', action: 'click' }] } }), /requires a selector/);
  assert.throws(() => buildGameSpec('not-a-game'), /Unsupported local dual-run game/);
});

test('M343 teeth: static server serves game sites read-only with mime types and traversal/method guards', async (t) => {
  const root = tmpDir(t, 'm343-site-');
  const gameRoot = path.join(root, 'clash-royale');
  fs.mkdirSync(gameRoot, { recursive: true });
  fs.writeFileSync(path.join(gameRoot, 'game.html'), '<!doctype html><title>t</title>hello', 'utf8');
  fs.writeFileSync(path.join(gameRoot, 'index.html'), '<!doctype html><title>t</title>hello-index', 'utf8');
  fs.writeFileSync(path.join(gameRoot, 'style.css'), 'body{}', 'utf8');
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret', 'utf8');
  const info = await startStaticServer({ 'clash-royale': gameRoot });
  try {
    const home = await fetch(`${info.url}/clash-royale/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.match(await home.text(), /hello-index/);
    const game = await fetch(`${info.url}/clash-royale/game.html`);
    assert.equal(game.status, 200);
    assert.match(await game.text(), /hello/);
    const css = await fetch(`${info.url}/clash-royale/style.css?v=1`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
    assert.equal(await css.text(), 'body{}');
    const unknown = await fetch(`${info.url}/boxhead/game.html`);
    assert.equal(unknown.status, 404);
    const traversal = await fetch(`${info.url}/clash-royale/..%2Fsecret.txt`);
    assert.equal(traversal.status, 403);
    const missing = await fetch(`${info.url}/clash-royale/nope.js`);
    assert.equal(missing.status, 404);
    const post = await fetch(`${info.url}/clash-royale/game.html`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.ok(info.stats.requests >= 6);
  } finally {
    await info.close();
  }
});

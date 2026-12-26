// M368: pure-Node toothy tests for tools/m2/local-sweep.mjs (local Chrome
// nine-game pageerror safety sweep). No Chrome/Playwright is launched: a
// Playwright-shaped fake browser/page/context drives the real M356 collector
// and the real M349 section builder end-to-end. Slot tests use temp
// `.team/slots` directories only; outputs go to temp dirs only.
// M372: the runner's default trajectory now comes from getSweepSteps()
// (boxhead waits for any declared adaptive-quality tier width; crossy-road
// ends on the paused overlay instead of clicking the standalone #pause-exit
// navigation). Step counts are unchanged, so expectedSteps/steps.length
// assertions below stay equally strict while naming the actual accessor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOCAL_SWEEP_ALLOWED_ARMS,
  LOCAL_SWEEP_READY_SELECTORS,
  LOCAL_SWEEP_REPORT_SCHEMA_VERSION,
  LOCAL_SWEEP_USAGE,
  buildSweepTrace,
  normalizeSweepGames,
  normalizeSweepOptions,
  parseArgs,
  resolveLocalSweepPlaywright,
  runLocalSweep,
  writeLocalSweepOutputs,
} from '../../tools/m2/local-sweep.mjs';
import {
  inspectTeamSlots,
  resolveOutDir,
} from '../../tools/m2/local-dual-run.mjs';
import {
  M2_PAGEERROR_FORMAL_GAMES,
  M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
  buildM2PageErrorSection,
} from '../../tools/m2/pageerror-formal.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';
import {
  GAME_ENTRY,
  M2_GAMES,
  getSweepSteps,
} from '../../tools/m2/trajectories.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const NINE = Object.freeze([...M2_PAGEERROR_FORMAL_GAMES]);
const CHANNELS = Object.freeze(['pageErrors', 'http404s', 'unhandledRejections', 'whiteScreens', 'crashes']);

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
  if (typeof cfg.planFor === 'function') {
    const plan = cfg.planFor(page);
    return plan && typeof plan === 'object' ? plan : {};
  }
  if (cfg.plans && page.gameId && cfg.plans[page.gameId]) return cfg.plans[page.gameId];
  return {};
}

class FakePage extends EventEmitter {
  constructor({ eventLog, config = {}, contextIndex = 0 }) {
    super();
    this.eventLog = eventLog;
    this.config = config;
    this.contextIndex = contextIndex;
    this.gameId = null;
    this.addInitScriptCalls = [];
    this.evaluateCalls = [];
    this.gotoCalls = [];
    this.waitForSelectorCalls = [];
    this.waitedMs = 0;
    this.clickCount = 0;
    const page = this;
    this.keyboard = {
      async press(key) {
        page.eventLog.push(`page.press:${key}`);
        const plan = planForPage(page);
        if (typeof plan.pressThrows === 'function' && plan.pressThrows(key)) {
          throw new Error(`press failed: ${key}`);
        }
      },
    };
    this.mouse = {
      async move(x, y) {
        page.eventLog.push(`page.mouseMove:${x},${y}`);
      },
    };
  }

  on(event, listener) {
    const onThrows = this.config.onThrows;
    const blocked = typeof onThrows === 'function' ? onThrows(this) : onThrows;
    if (blocked) throw new Error('page.on blocked');
    return super.on(event, listener);
  }

  async addInitScript(fn) {
    this.eventLog.push('page.addInitScript');
    this.addInitScriptCalls.push(fn);
  }

  async evaluate(fn) {
    this.evaluateCalls.push(fn);
    const fnName = fn && typeof fn === 'function' ? fn.name : '';
    const plan = planForPage(this);
    if (fn === installUnhandledRejectionHookInPage || fnName === 'installUnhandledRejectionHookInPage') {
      this.eventLog.push('page.evaluate(installHook)');
      if (plan.installThrows) throw new Error('install hook exploded');
      return { installed: true, already: false };
    }
    if (fn === readUnhandledRejectionsInPage || fnName === 'readUnhandledRejectionsInPage') {
      this.eventLog.push('page.evaluate(readUnhandledRejections)');
      if (plan.readoutThrows) throw new Error('readout exploded');
      const events = typeof plan.rejections === 'function' ? plan.rejections(this) : (plan.rejections || []);
      return { installed: true, events: events.map((item) => ({ ...item })) };
    }
    if (fn === whiteScreenProbeInPage || fnName === 'whiteScreenProbeInPage') {
      this.eventLog.push('page.evaluate(whiteScreenProbe)');
      if (plan.probeThrows) throw new Error('probe exploded');
      const probe = typeof plan.probe === 'function' ? plan.probe(this) : plan.probe;
      return probe ? { ...probe } : notWhiteProbe();
    }
    this.eventLog.push('page.evaluate(other)');
    return null;
  }

  async goto(url) {
    this.gameId = parseGameIdFromUrl(url);
    this.gotoCalls.push({ url });
    this.eventLog.push(`page.goto:${this.gameId}`);
    const plan = planForPage(this);
    if (plan.gotoThrows) throw new Error(plan.gotoThrows);
    if (typeof this.config.onGoto === 'function') {
      await this.config.onGoto({ page: this, gameId: this.gameId, url });
    }
    if (plan.gotoStatus !== undefined) return { status: () => plan.gotoStatus, url: () => url };
    return { status: () => 200, url: () => url };
  }

  async waitForSelector(selector, opts) {
    this.waitForSelectorCalls.push({ selector, opts });
    const plan = planForPage(this);
    if (plan.readyThrows) throw new Error(`waitForSelector timeout: ${selector}`);
    return {};
  }

  async waitForTimeout(ms) {
    this.waitedMs += ms;
    return Promise.resolve();
  }

  locator(selector) {
    const page = this;
    return {
      first() {
        return {
          async click() {
            page.clickCount += 1;
            const plan = planForPage(page);
            page.eventLog.push(`page.click:${selector}`);
            if (plan.clickThrows === true) throw new Error(`click failed: ${selector}`);
            if (typeof plan.clickThrows === 'function' && plan.clickThrows({ selector, clickIndex: page.clickCount, page })) {
              throw new Error(`click failed: ${selector}`);
            }
          },
          async hover() {
            page.eventLog.push(`page.hover:${selector}`);
          },
        };
      },
    };
  }
}

class FakeContext extends EventEmitter {
  constructor({ eventLog, config = {}, contextIndex = 0 }) {
    super();
    this.eventLog = eventLog;
    this.config = config;
    this.contextIndex = contextIndex;
    this.page = null;
    this.options = null;
    this.closeCalls = 0;
    this.listenerCountAtClose = null;
    this.pageListenerCountsAtClose = null;
  }

  async newPage() {
    const nt = this.config.newPageThrows;
    if (typeof nt === 'function' ? nt(this.contextIndex) : nt) {
      throw new Error(typeof nt === 'function' ? `newPage boom at ${this.contextIndex}` : String(nt));
    }
    const page = new FakePage({ eventLog: this.eventLog, config: this.config, contextIndex: this.contextIndex });
    this.page = page;
    return page;
  }

  async close() {
    this.closeCalls += 1;
    this.listenerCountAtClose = this.listenerCount('close');
    if (this.page) {
      this.pageListenerCountsAtClose = {
        pageerror: this.page.listenerCount('pageerror'),
        response: this.page.listenerCount('response'),
        requestfailed: this.page.listenerCount('requestfailed'),
        crash: this.page.listenerCount('crash'),
      };
    }
    this.eventLog.push('context.close');
    this.emit('close');
  }
}

function createFakeWorld(config = {}) {
  const world = {
    config,
    contexts: [],
    newContextCalls: [],
    closedBrowsers: 0,
  };
  world.browser = {
    async newContext(opts) {
      const index = world.newContextCalls.length;
      world.newContextCalls.push(opts);
      if (typeof config.failNewContextAt === 'function' && config.failNewContextAt(index)) {
        throw new Error(`newContext failed at ${index}`);
      }
      const eventLog = [];
      const ctx = new FakeContext({ eventLog, config, contextIndex: index });
      ctx.options = opts;
      world.contexts.push(ctx);
      return ctx;
    },
    async close() {
      world.closedBrowsers += 1;
    },
  };
  return world;
}

// ---------------------------------------------------------------------------
// Temp dirs / sites / shared assertions
// ---------------------------------------------------------------------------

function tmpDir(t, prefix = 'm368-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function makeSiteTree(t, omit = []) {
  const root = tmpDir(t, 'm368-sites-');
  for (const gameId of NINE) {
    if (omit.includes(gameId)) continue;
    const siteDir = path.join(root, gameId, 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(path.join(siteDir, GAME_ENTRY[gameId] || 'index.html'), '<!doctype html><title>fake</title>', 'utf8');
    fs.writeFileSync(path.join(root, gameId, 'lowpoly.json'), '{}', 'utf8');
  }
  return root;
}

function makeTeamDir(t) {
  const root = tmpDir(t, 'm368-team-');
  fs.mkdirSync(path.join(root, '.team', 'slots'), { recursive: true });
  return root;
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

function assertNoChannelFields(trace, label) {
  for (const name of CHANNELS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(trace, name),
      false,
      `${label}: unmeasured channel ${name} must be ABSENT (no fabricated 0/[])`,
    );
  }
}

function assertCollectBeforeClose(ctx, gameId) {
  const log = ctx.eventLog;
  const installAt = log.indexOf('page.evaluate(installHook)');
  const gotoAt = log.indexOf(`page.goto:${gameId}`);
  const readoutAt = log.indexOf('page.evaluate(readUnhandledRejections)');
  const probeAt = log.indexOf('page.evaluate(whiteScreenProbe)');
  const closeAt = log.indexOf('context.close');
  assert.ok(log.indexOf('page.addInitScript') >= 0, `${gameId}: collector init script registered`);
  assert.ok(installAt >= 0 && installAt < gotoAt, `${gameId}: collector hook installed before goto (${log.join(' > ')})`);
  assert.ok(gotoAt >= 0 && readoutAt > gotoAt, `${gameId}: rejection readout after goto (${log.join(' > ')})`);
  assert.ok(probeAt > readoutAt, `${gameId}: white probe after rejection readout (${log.join(' > ')})`);
  assert.ok(closeAt > probeAt, `${gameId}: context.close MUST come after collect/detach (${log.join(' > ')})`);
  assert.equal(ctx.listenerCountAtClose, 0, `${gameId}: context close listener detached before close`);
  assert.deepEqual(ctx.pageListenerCountsAtClose, {
    pageerror: 0,
    response: 0,
    requestfailed: 0,
    crash: 0,
  }, `${gameId}: page listeners detached before close`);
  assert.equal(ctx.closeCalls, 1);
}

// ---------------------------------------------------------------------------
// Exports / default no-browser safety
// ---------------------------------------------------------------------------

test('M368 exports & defaults: module imports without Chrome, default run is not-run with nine unmeasured placeholders', async () => {
  assert.deepEqual([...LOCAL_SWEEP_ALLOWED_ARMS], ['native']);
  assert.equal(Object.isFrozen(LOCAL_SWEEP_ALLOWED_ARMS), true);
  assert.equal(LOCAL_SWEEP_REPORT_SCHEMA_VERSION, 'm2-local-pageerror-sweep-report/1');
  assert.deepEqual(normalizeSweepGames(undefined), NINE);
  assert.deepEqual(normalizeSweepGames('boxhead, clash-royale'), ['boxhead', 'clash-royale']);
  assert.ok(LOCAL_SWEEP_USAGE.includes('local-sweep.mjs'));

  // Default call: no injected driver, no realBrowser/slot/typoraRoot -> must
  // not touch Chrome, Playwright resolution, slot files or the filesystem.
  const logs = [];
  const report = await runLocalSweep({ log: (line) => logs.push(line) });
  assert.equal(report.status, 'not-run');
  assert.equal(report.ok, false);
  assert.match(report.reason, /browser arm not requested/);
  assert.equal(report.schemaVersion, LOCAL_SWEEP_REPORT_SCHEMA_VERSION);
  assert.equal(report.mission, 'M368');
  assert.equal(report.arm, 'native');
  assert.deepEqual(report.games, NINE);
  assert.deepEqual(report.requestedGames, NINE);
  assert.equal(report.slot.status, 'not-acquired');
  assert.equal(report.slot.chromeLockHeld, false);
  assert.deepEqual(report.cleanup, {
    contextsOpened: 0,
    contextsClosed: 0,
    serverClosed: false,
    browserClosed: false,
    browserLaunched: false,
    slotReleased: false,
  });
  assert.equal(report.traces.length, 9);
  for (const gameId of NINE) {
    const trace = traceFor(report, gameId);
    assert.equal(trace.gameId, gameId);
    assert.equal(trace.arm, 'native');
    assert.deepEqual(trace.steps, []);
    assert.match(trace.flowError, /^not-run:/);
    assert.equal(trace.completedArm, false);
    assert.equal(trace.expectedSteps, getSweepSteps(gameId).length);
    assertNoChannelFields(trace, `${gameId} not-run`);
    assert.equal(trace.pageErrorCollector.status, 'not-run');
    assert.deepEqual(trace.pageErrorCollector.measuredChannels, []);
    assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, [...CHANNELS]);
    for (const name of CHANNELS) assert.equal(trace.pageErrorCollector.unmeasuredReasons[name], 'not-run');
  }
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.pageErrors.missingGames, NINE);
  assert.equal(report.sectionBuild.ok, true);
  assert.ok(
    logs.every((line) => line.startsWith('[local-sweep] status=')),
    `not-run must not log browser/slot activity: ${logs.join(' | ')}`,
  );
});

test('M368 exports: parser guards, explicit typoraRoot is authoritative for Playwright resolution (no fallback launch)', (t) => {
  const emptyA = tmpDir(t, 'm368-empty-a-');
  const emptyB = tmpDir(t, 'm368-empty-b-');
  const resolved = resolveLocalSweepPlaywright({
    typoraRoot: emptyA,
    env: { AUDIT_TYPORA_ROOT: emptyB },
    cwd: emptyA,
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.chromium, null);
  assert.equal(resolved.tried.length, 1, 'explicit typoraRoot is authoritative; no fallback candidates tried');
  assert.ok(resolved.tried[0].startsWith(emptyA));
  assert.match(resolved.reason, /no package\.json/);

  assert.deepEqual(parseArgs([]).games, NINE);
  assert.equal(parseArgs([]).arm, 'native');
  assert.equal(parseArgs(['--games', 'boxhead,clash-royale']).games.join(','), 'boxhead,clash-royale');
  assert.equal(parseArgs(['--arm', 'native']).arm, 'native');
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--arm', 'bridge-guard']), /only supports native/);
  assert.throws(() => parseArgs(['--unknown']), /Unknown argument/);
});

// ---------------------------------------------------------------------------
// Clean nine-game sweep with real collector + M349 end-to-end
// ---------------------------------------------------------------------------

test('M368 clean nine-game sweep: fresh context per game, real collector five channels, allZero true, M349 end-to-end', async () => {
  const world = createFakeWorld();
  const report = await runLocalSweep({ browser: world.browser });

  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true);
  assert.equal(report.reason, null);
  assert.equal(report.arm, 'native');
  assert.deepEqual(report.games, NINE);
  assert.deepEqual(report.requestedGames, NINE);
  assert.equal(report.freshContextPerGame, true);
  assert.equal(report.slot.status, 'skipped-injected-driver');
  assert.equal(report.slot.chromeLockHeld, false);
  assert.deepEqual(report.cleanup, {
    contextsOpened: 9,
    contextsClosed: 9,
    serverClosed: false,
    browserClosed: false,
    browserLaunched: false,
    slotReleased: false,
  });
  assert.equal(report.environment.driver, 'injected');
  assert.equal(report.environment.formalWindow, false);
  assert.equal(report.environment.timingMeasured, false);
  assert.equal(report.environment.chromeLockHeld, false);
  assert.equal(report.environment.freshContextPerGame, true);
  assert.equal(report.environment.staticServerUsed, false);
  assert.deepEqual(report.environment.viewport, { width: 390, height: 844, deviceScaleFactor: 1 });

  // One fresh context per game, in formal order, at the M2 viewport.
  assert.equal(world.newContextCalls.length, 9);
  assert.equal(world.contexts.length, 9);
  assert.equal(world.closedBrowsers, 0, 'injected browser is caller-owned and must not be closed');
  assert.deepEqual(world.newContextCalls[0], {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
  });

  assert.equal(report.traces.length, 9);
  assert.deepEqual(report.traces.map((trace) => trace.gameId), NINE);
  assert.equal(report.gameRuns.length, 9);

  for (let i = 0; i < NINE.length; i += 1) {
    const gameId = NINE[i];
    const trace = traceFor(report, gameId);
    const ctx = world.contexts[i];
    const expectedSteps = getSweepSteps(gameId).length;
    assert.equal(trace.arm, 'native');
    assert.equal(trace.expectedSteps, expectedSteps);
    assert.equal(trace.steps.length, expectedSteps);
    assert.ok(trace.steps.every((step) => step.ok === true && typeof step.name === 'string'), `${gameId}: all steps ok`);
    assert.equal(trace.flowError, null);
    assert.equal(trace.completedArm, true);
    for (const name of CHANNELS) {
      const value = trace[name];
      assert.ok(Array.isArray(value), `${gameId}.${name} present`);
      assert.deepEqual(value, [], `${gameId}.${name} must be measured empty`);
    }
    assert.equal(trace.pageErrorCollector.status, 'collected');
    assert.equal(trace.pageErrorCollector.schemaVersion, 'm2-pageerror-collector/1');
    assert.deepEqual(trace.pageErrorCollector.measuredChannels, [...CHANNELS]);
    assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, []);
    assert.deepEqual(trace.pageErrorCollector.unmeasuredReasons, {});
    assert.deepEqual(trace.pageErrorCollector.errors, []);
    assert.equal(trace.pageErrorCollector.pageErrorsSource, 'collector');

    // URL = read-only static base/gameId/entry (placeholder base for fake driver).
    assert.equal(ctx.page.gotoCalls.length, 1);
    assert.equal(ctx.page.gotoCalls[0].url, `http://127.0.0.1:0/${gameId}/${GAME_ENTRY[gameId]}`);
    // Ready selector wait used the shared M343 table.
    assert.ok(ctx.page.waitForSelectorCalls.length >= 1);
    assert.equal(ctx.page.waitForSelectorCalls[0].selector, LOCAL_SWEEP_READY_SELECTORS[gameId]);
    assert.equal(ctx.page.waitForSelectorCalls[0].opts.state, 'visible');
    // Exact ordering: attach -> install hook -> goto -> steps -> collect -> close.
    assertCollectBeforeClose(ctx, gameId);
  }

  // M349 formal section.
  const section = report.pageErrors;
  assert.ok(section);
  assert.equal(section.allZero, true);
  assert.deepEqual(section.missingGames, []);
  assert.deepEqual(section.missingReasons, {});
  assert.equal(section.perGame.length, 9);
  for (const entry of section.perGame) {
    assert.equal(entry.measured, true, `${entry.gameId} measured`);
    assert.deepEqual(
      {
        pageErrors: entry.pageErrors,
        nonFavicon404: entry.nonFavicon404,
        unhandledRejections: entry.unhandledRejections,
        whiteScreens: entry.whiteScreens,
        crashes: entry.crashes,
      },
      { pageErrors: 0, nonFavicon404: 0, unhandledRejections: 0, whiteScreens: 0, crashes: 0 },
    );
  }
  assert.equal(section.pageErrorsTotal, 0);
  assert.equal(section.nonFavicon404Total, 0);
  assert.equal(section.unhandledRejectionsTotal, 0);
  assert.equal(section.whiteScreenCount, 0);
  assert.equal(section.crashCount, 0);
  assert.deepEqual(report.sectionBuild, { ok: true, errors: [], warnings: [] });

  // Direct M349 call on the raw trace array agrees exactly.
  const direct = buildM2PageErrorSection({
    schemaVersion: M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
    mission: 'M368',
    traces: report.traces,
  });
  assert.equal(direct.ok, true);
  assert.deepEqual(direct.section, section);
  const directArray = buildM2PageErrorSection(report.traces);
  assert.equal(directArray.ok, true);
  assert.deepEqual(directArray.section, section);

  // Returned report is deeply frozen (return-copy / deep-freeze discipline).
  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(report.traces), true);
  assert.equal(Object.isFrozen(report.traces[0]), true);
  assert.equal(Object.isFrozen(report.traces[0].steps), true);
  assert.equal(Object.isFrozen(report.traces[0].steps[0]), true);
  assert.equal(Object.isFrozen(report.pageErrors), true);
  assert.equal(Object.isFrozen(report.pageErrors.perGame), true);
  assert.equal(Object.isFrozen(report.pageErrors.perGame[0]), true);
  assert.equal(Object.isFrozen(report.gameRuns), true);
  assert.equal(Object.isFrozen(report.slot), true);
  assert.equal(Object.isFrozen(report.cleanup), true);
  assert.equal(Object.isFrozen(report.environment), true);
  assert.throws(() => { report.ok = false; }, TypeError);
  assert.throws(() => { report.traces.push({}); }, TypeError);
  assert.throws(() => { report.pageErrors.perGame[0].measured = false; }, TypeError);
});

// ---------------------------------------------------------------------------
// Injected findings: each channel flips allZero false with exact counts
// ---------------------------------------------------------------------------

test('M368 injected pageerror: counts 1, measured true, allZero false, ok false; other eight stay clean', async () => {
  const world = createFakeWorld({
    onGoto: ({ page, gameId }) => {
      if (gameId === 'clash-royale') page.emit('pageerror', new Error('clash boom'));
    },
  });
  const report = await runLocalSweep({ browser: world.browser });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.pageErrors.missingGames, []);
  assert.equal(report.pageErrors.pageErrorsTotal, 1);
  assert.equal(report.pageErrors.nonFavicon404Total, 0);
  const clash = perGameEntry(report, 'clash-royale');
  assert.equal(clash.measured, true);
  assert.equal(clash.pageErrors, 1);
  for (const gameId of NINE) {
    if (gameId === 'clash-royale') continue;
    const entry = perGameEntry(report, gameId);
    assert.equal(entry.measured, true);
    assert.equal(entry.pageErrors, 0);
  }
  const trace = traceFor(report, 'clash-royale');
  assert.deepEqual(trace.pageErrors, [{ message: 'clash boom', name: 'Error' }]);
  assert.equal(trace.completedArm, true);
  assert.equal(trace.pageErrorCollector.status, 'collected');
  assert.deepEqual(traceFor(report, 'boxhead').pageErrors, []);
});

test('M368 injected 404: non-favicon 404 counts, favicon 404 excluded (favicon-only remains allZero true)', async () => {
  const dirty = createFakeWorld({
    onGoto: ({ page, gameId }) => {
      if (gameId !== 'boxhead') return;
      page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1:0/boxhead/assets/missing.png' });
      page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1:0/boxhead/favicon.ico' });
      page.emit('response', { status: () => 200, url: () => 'http://127.0.0.1:0/boxhead/assets/ok.js' });
    },
  });
  const report = await runLocalSweep({ browser: dirty.browser });
  assert.equal(report.ok, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.equal(report.pageErrors.nonFavicon404Total, 1);
  assert.equal(report.pageErrors.pageErrorsTotal, 0);
  assert.deepEqual(report.pageErrors.missingGames, []);
  const box = perGameEntry(report, 'boxhead');
  assert.equal(box.measured, true);
  assert.equal(box.nonFavicon404, 1);
  assert.deepEqual(traceFor(report, 'boxhead').http404s, ['http://127.0.0.1:0/boxhead/assets/missing.png']);
  assert.equal(traceFor(report, 'boxhead').completedArm, true);

  const favOnly = createFakeWorld({
    onGoto: ({ page, gameId }) => {
      if (gameId !== 'boxhead') return;
      page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1:0/boxhead/favicon.ico' });
      page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1:0/boxhead/assets/favicon-32x32.png' });
    },
  });
  const clean = await runLocalSweep({ browser: favOnly.browser });
  assert.equal(clean.ok, true);
  assert.equal(clean.pageErrors.allZero, true);
  assert.equal(clean.pageErrors.nonFavicon404Total, 0);
  assert.deepEqual(traceFor(clean, 'boxhead').http404s, []);
});

test('M368 injected unhandled rejection + white screen + crash: exact counts, allZero false, measured true', async () => {
  const rejectWorld = createFakeWorld({
    plans: { boxhead: { rejections: [{ message: 'promise-nope', name: 'TypeError' }] } },
  });
  const rejectReport = await runLocalSweep({ browser: rejectWorld.browser });
  assert.equal(rejectReport.ok, false);
  assert.equal(rejectReport.pageErrors.allZero, false);
  assert.equal(rejectReport.pageErrors.unhandledRejectionsTotal, 1);
  assert.deepEqual(rejectReport.pageErrors.missingGames, []);
  assert.equal(perGameEntry(rejectReport, 'boxhead').measured, true);
  assert.equal(perGameEntry(rejectReport, 'boxhead').unhandledRejections, 1);
  assert.deepEqual(traceFor(rejectReport, 'boxhead').unhandledRejections, [{ message: 'promise-nope', name: 'TypeError' }]);
  assert.deepEqual(traceFor(rejectReport, 'clash-royale').unhandledRejections, []);

  const whiteCrashWorld = createFakeWorld({
    plans: { 'sheep-sheep': { probe: whiteProbe() } },
    onGoto: ({ page, gameId }) => {
      if (gameId === 'sheep-sheep') page.emit('crash');
    },
  });
  const wcReport = await runLocalSweep({ browser: whiteCrashWorld.browser });
  assert.equal(wcReport.ok, false);
  assert.equal(wcReport.pageErrors.allZero, false);
  assert.equal(wcReport.pageErrors.whiteScreenCount, 1);
  assert.equal(wcReport.pageErrors.crashCount, 1);
  assert.deepEqual(wcReport.pageErrors.missingGames, []);
  const sheep = perGameEntry(wcReport, 'sheep-sheep');
  assert.equal(sheep.measured, true);
  assert.equal(sheep.whiteScreens, 1);
  assert.equal(sheep.crashes, 1);
  const sheepTrace = traceFor(wcReport, 'sheep-sheep');
  assert.equal(sheepTrace.whiteScreens.length, 1);
  assert.equal(sheepTrace.whiteScreens[0].kind, 'white-screen');
  assert.equal(sheepTrace.whiteScreens[0].bodyTextLength, 0);
  assert.deepEqual(sheepTrace.crashes, [{ kind: 'page-crash' }]);
  assert.equal(sheepTrace.completedArm, true);
});

// ---------------------------------------------------------------------------
// Missing sites / failed contexts / load failures
// ---------------------------------------------------------------------------

test('M368 missing game site: placeholder trace measured=false (no fabricated zeros), other eight sweep cleanly, server closed', async (t) => {
  const sitesRoot = makeSiteTree(t, ['random-dice']);
  const world = createFakeWorld();
  const report = await runLocalSweep({ browser: world.browser, gamesRoot: sitesRoot });

  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.pageErrors.missingGames, ['random-dice']);
  assert.equal(report.environment.staticServerUsed, true);
  assert.equal(report.environment.driver, 'injected');
  assert.equal(report.cleanup.contextsOpened, 8);
  assert.equal(report.cleanup.contextsClosed, 8);
  assert.equal(report.cleanup.serverClosed, true);
  assert.deepEqual(
    world.contexts.map((ctx) => ctx.page.gameId),
    NINE.filter((gameId) => gameId !== 'random-dice'),
  );
  for (const ctx of world.contexts) {
    assert.match(ctx.page.gotoCalls[0].url, /^http:\/\/127\.0\.0\.1:\d+\//);
  }

  const missing = traceFor(report, 'random-dice');
  assert.deepEqual(missing.steps, []);
  assert.match(missing.flowError, /^site-missing:/);
  assert.equal(missing.completedArm, false);
  assert.equal(missing.expectedSteps, getSweepSteps('random-dice').length);
  assertNoChannelFields(missing, 'random-dice');
  assert.equal(missing.pageErrorCollector.status, 'site-missing');
  assert.deepEqual(missing.pageErrorCollector.measuredChannels, []);
  assert.deepEqual(missing.pageErrorCollector.unmeasuredChannels, [...CHANNELS]);
  for (const name of CHANNELS) assert.equal(missing.pageErrorCollector.unmeasuredReasons[name], 'site-missing');

  const entry = perGameEntry(report, 'random-dice');
  assert.equal(entry.measured, false);
  const reasons = report.pageErrors.missingReasons['random-dice'];
  assert.ok(reasons.includes('native:no-steps'));
  assert.ok(reasons.includes('native:flow-error'));
  assert.ok(reasons.includes('native:unmeasured:pageErrors'));
  assert.ok(reasons.includes('native:unmeasured:nonFavicon404'));
  assert.ok(reasons.includes('native:unmeasured:unhandledRejections'));
  assert.ok(reasons.includes('native:unmeasured:whiteScreens'));
  assert.ok(reasons.includes('native:unmeasured:crashes'));
  for (const gameId of NINE) {
    if (gameId === 'random-dice') continue;
    assert.equal(perGameEntry(report, gameId).measured, true, `${gameId} still measured`);
    assert.equal(traceFor(report, gameId).completedArm, true);
  }
  const run = report.gameRuns.find((item) => item.gameId === 'random-dice');
  assert.equal(run.status, 'site-missing');
  assert.equal(run.measured, false);
  assert.equal(run.contextOpened, false);
});

test('M368 no requested sites: no-sites fail-closed without starting browser/server', async (t) => {
  const emptyRoot = tmpDir(t, 'm368-empty-sites-');
  const world = createFakeWorld();
  const report = await runLocalSweep({ browser: world.browser, gamesRoot: emptyRoot });
  assert.equal(report.status, 'no-sites');
  assert.equal(report.ok, false);
  assert.match(report.reason, /no requested games\/<id>\/site/);
  assert.equal(world.newContextCalls.length, 0);
  assert.equal(report.cleanup.contextsOpened, 0);
  assert.equal(report.cleanup.serverClosed, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.pageErrors.missingGames, NINE);
  for (const gameId of NINE) {
    const trace = traceFor(report, gameId);
    assert.match(trace.flowError, /^no-sites:/);
    assert.equal(trace.completedArm, false);
    assertNoChannelFields(trace, `${gameId} no-sites`);
  }
});

test('M368 context failure / newPage failure / HTTP load failure all fail closed', async () => {
  // 1) newContext throws for metro-dash -> placeholder flowError, other eight measured.
  const metroIndex = NINE.indexOf('metro-dash');
  const ctxWorld = createFakeWorld({ failNewContextAt: (index) => index === metroIndex });
  const ctxReport = await runLocalSweep({ browser: ctxWorld.browser });
  assert.equal(ctxReport.status, 'completed');
  assert.equal(ctxReport.ok, false);
  assert.equal(ctxReport.pageErrors.allZero, false);
  assert.deepEqual(ctxReport.pageErrors.missingGames, ['metro-dash']);
  assert.equal(ctxWorld.newContextCalls.length, 9);
  const metro = traceFor(ctxReport, 'metro-dash');
  assert.match(metro.flowError, /newContext failed/);
  assert.deepEqual(metro.steps, []);
  assert.equal(metro.completedArm, false);
  assertNoChannelFields(metro, 'metro-dash');
  assert.equal(metro.pageErrorCollector.status, 'context-failed');
  assert.equal(perGameEntry(ctxReport, 'metro-dash').measured, false);
  assert.equal(ctxReport.cleanup.contextsOpened, 8);
  assert.equal(ctxReport.cleanup.contextsClosed, 8);

  // 2) HTTP 404 main navigation -> load failure flowError, no steps, 404 recorded.
  const loadWorld = createFakeWorld({
    plans: { boxhead: { gotoStatus: 404 } },
    onGoto: ({ page, gameId }) => {
      if (gameId === 'boxhead') {
        page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1:0/boxhead/game.html' });
      }
    },
  });
  const loadReport = await runLocalSweep({ browser: loadWorld.browser });
  assert.equal(loadReport.status, 'completed');
  assert.equal(loadReport.ok, false);
  const box = traceFor(loadReport, 'boxhead');
  assert.match(box.flowError, /load failed: HTTP 404/);
  assert.deepEqual(box.steps, []);
  assert.equal(box.completedArm, false);
  assert.deepEqual(box.http404s, ['http://127.0.0.1:0/boxhead/game.html']);
  assert.equal(loadReport.pageErrors.nonFavicon404Total, 1);
  assert.equal(loadReport.pageErrors.allZero, false);
  assert.deepEqual(loadReport.pageErrors.missingGames, ['boxhead']);
  const reasons = loadReport.pageErrors.missingReasons.boxhead;
  assert.ok(reasons.includes('native:flow-error'));
  assert.ok(reasons.includes('native:no-steps'));
  assert.ok(reasons.includes('native:arm-not-completed'));
  assert.ok(reasons.includes('native:expected-steps-mismatch'));
  assert.ok(!reasons.includes('native:unmeasured:pageErrors'), 'channels were measured before the load failure');
  assertCollectBeforeClose(loadWorld.contexts[NINE.indexOf('boxhead')], 'boxhead');

  // 3) newPage throws for boxhead -> context still closed, no channels, measured=false.
  const npWorld = createFakeWorld({
    newPageThrows: (index) => index === NINE.indexOf('boxhead'),
  });
  const npReport = await runLocalSweep({ browser: npWorld.browser });
  const npTrace = traceFor(npReport, 'boxhead');
  assert.match(npTrace.flowError, /newPage boom at 1/);
  assert.deepEqual(npTrace.steps, []);
  assert.equal(npTrace.completedArm, false);
  assertNoChannelFields(npTrace, 'boxhead newPage');
  assert.equal(npWorld.contexts.length, 9);
  assert.equal(npWorld.contexts[NINE.indexOf('boxhead')].closeCalls, 1, 'context.close must run in finally even when newPage failed');
  assert.equal(npReport.cleanup.contextsOpened, 9);
  assert.equal(npReport.cleanup.contextsClosed, 9);
  assert.equal(perGameEntry(npReport, 'boxhead').measured, false);
  assert.deepEqual(npReport.pageErrors.missingGames, ['boxhead']);
  for (const gameId of NINE) {
    if (gameId === 'boxhead') continue;
    assert.equal(perGameEntry(npReport, gameId).measured, true);
  }
  assert.equal(npReport.ok, false);
});

// ---------------------------------------------------------------------------
// Collector failures: fail-closed, no fabricated zeros
// ---------------------------------------------------------------------------

test('M368 collector attach failure: steps complete but all five channels ABSENT, M349 marks unmeasured', async () => {
  const world = createFakeWorld({
    onThrows: (page) => page.contextIndex === NINE.indexOf('boxhead'),
  });
  const report = await runLocalSweep({ browser: world.browser });

  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.pageErrors.missingGames, ['boxhead']);
  assert.equal(world.contexts.length, 9);
  for (const gameId of NINE) {
    if (gameId === 'boxhead') continue;
    assert.equal(perGameEntry(report, gameId).measured, true, `${gameId} still measured`);
  }
  const trace = traceFor(report, 'boxhead');
  assert.equal(trace.steps.length, getSweepSteps('boxhead').length);
  assert.ok(trace.steps.every((step) => step.ok === true));
  assert.equal(trace.flowError, null);
  assert.equal(trace.completedArm, true, 'arm itself completed; channel measurement failed');
  assertNoChannelFields(trace, 'boxhead attach-failure');
  assert.equal(trace.pageErrorCollector.status, 'attach-failed');
  assert.equal(trace.pageErrorCollector.schemaVersion, null);
  assert.deepEqual(trace.pageErrorCollector.measuredChannels, []);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, [...CHANNELS]);
  for (const name of CHANNELS) assert.equal(trace.pageErrorCollector.unmeasuredReasons[name], 'attach-failed');
  assert.equal(trace.pageErrorCollector.errors.length, 1);
  assert.equal(trace.pageErrorCollector.errors[0].stage, 'attach');
  assert.equal(trace.pageErrorCollector.errors[0].code, 'attach-listener-failed');
  assert.match(trace.pageErrorCollector.errors[0].message, /page\.on blocked/);
  assert.equal(trace.pageErrorCollector.pageErrorsSource, null);

  const entry = perGameEntry(report, 'boxhead');
  assert.equal(entry.measured, false);
  const reasons = report.pageErrors.missingReasons.boxhead;
  for (const field of ['pageErrors', 'nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes']) {
    assert.ok(reasons.includes(`native:unmeasured:${field}`), `missing reason for ${field}`);
  }
  assert.ok(!reasons.includes('native:failed-step'));
  assert.ok(!JSON.stringify(trace).includes('"pageErrors":[]'), 'no fabricated empty pageErrors array');
});

test('M368 partial collector failure: tainted readout/probe channels omitted, measured channels survive, game unmeasured', async () => {
  const world = createFakeWorld({
    plans: { boxhead: { probeThrows: true, readoutThrows: true } },
  });
  const report = await runLocalSweep({ browser: world.browser });
  assert.equal(report.ok, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.pageErrors.missingGames, ['boxhead']);
  const trace = traceFor(report, 'boxhead');
  assert.equal(trace.completedArm, true);
  assert.deepEqual(trace.pageErrors, []);
  assert.deepEqual(trace.http404s, []);
  assert.deepEqual(trace.crashes, []);
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'unhandledRejections'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'whiteScreens'), false);
  assert.equal(trace.pageErrorCollector.status, 'collected');
  assert.deepEqual(trace.pageErrorCollector.measuredChannels, ['pageErrors', 'http404s', 'crashes']);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, ['unhandledRejections', 'whiteScreens']);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredReasons, {
    unhandledRejections: 'readout-failed',
    whiteScreens: 'probe-failed',
  });
  const entry = perGameEntry(report, 'boxhead');
  assert.equal(entry.measured, false);
  const reasons = report.pageErrors.missingReasons.boxhead;
  assert.ok(reasons.includes('native:unmeasured:unhandledRejections'));
  assert.ok(reasons.includes('native:unmeasured:whiteScreens'));
  assert.ok(!reasons.includes('native:unmeasured:pageErrors'));
  assert.ok(!reasons.includes('native:unmeasured:nonFavicon404'));
  assert.ok(!reasons.includes('native:unmeasured:crashes'));
});

test('M368 failed step: step ok=false fails closed even when all arms complete; later steps still run', async () => {
  const world = createFakeWorld({
    plans: {
      boxhead: {
        clickThrows: ({ selector }) => selector === '#main-menu [data-act="help"]',
      },
    },
  });
  const report = await runLocalSweep({ browser: world.browser });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.pageErrors.missingGames, ['boxhead']);
  const trace = traceFor(report, 'boxhead');
  assert.equal(trace.steps.length, getSweepSteps('boxhead').length);
  const failed = trace.steps.filter((step) => step.ok === false);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].name, 'open-help');
  assert.match(failed[0].error.message, /click failed/);
  assert.equal(trace.flowError, null);
  assert.equal(trace.completedArm, true);
  assert.equal(trace.steps[trace.steps.length - 1].ok, true, 'sweep continues after a failed step');
  assert.deepEqual(report.pageErrors.missingReasons.boxhead, ['native:failed-step']);
  assert.equal(perGameEntry(report, 'boxhead').measured, false);
});

// ---------------------------------------------------------------------------
// Subset / prompt fail-closed coverage
// ---------------------------------------------------------------------------

test('M368 requested subset: unrequested games get not-requested placeholders and can never read as clean', async () => {
  const world = createFakeWorld();
  const report = await runLocalSweep({ browser: world.browser, games: ['boxhead'] });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false);
  assert.equal(report.pageErrors.allZero, false);
  assert.deepEqual(report.requestedGames, ['boxhead']);
  assert.deepEqual(report.games, NINE);
  assert.equal(world.contexts.length, 1);
  assert.equal(report.traces.length, 9);
  assert.equal(perGameEntry(report, 'boxhead').measured, true);
  const missing = report.pageErrors.missingGames.slice().sort();
  assert.deepEqual(missing, NINE.filter((gameId) => gameId !== 'boxhead').sort());
  for (const gameId of NINE) {
    if (gameId === 'boxhead') continue;
    const trace = traceFor(report, gameId);
    assert.match(trace.flowError, /^not-requested:/);
    assert.deepEqual(trace.steps, []);
    assert.equal(trace.completedArm, false);
    assertNoChannelFields(trace, `${gameId} not-requested`);
    assert.equal(trace.pageErrorCollector.status, 'not-requested');
    assert.equal(perGameEntry(report, gameId).measured, false);
  }
  assert.equal(report.sectionBuild.ok, true);
});

// ---------------------------------------------------------------------------
// Slot protocol (.team/slots: 1 slot, atomic wx, rename release, never lock)
// ---------------------------------------------------------------------------

test('M368 slot: injected driver + explicit slot acquires via atomic wx and releases by rename only, never chrome.lock', async (t) => {
  const teamDir = makeTeamDir(t);
  const slotsDir = path.join(teamDir, '.team', 'slots');
  const lockPath = path.join(teamDir, '.team', 'chrome.lock');
  const world = createFakeWorld();
  const report = await runLocalSweep({
    browser: world.browser,
    slot: { teamDir, owner: 'w-m368', task: 'unit', pid: 4242 },
    now: () => 9001,
  });

  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true);
  assert.equal(report.slot.status, 'acquired');
  assert.equal(report.slot.ok, true);
  assert.equal(report.slot.owner, 'w-m368');
  assert.equal(report.slot.task, 'unit');
  assert.equal(report.slot.pid, 4242);
  assert.equal(report.slot.chromeLockHeld, false);
  assert.equal(report.slot.released, true);
  assert.equal(report.slot.releaseOk, true);
  assert.equal(report.slot.lockExistsAfterRelease, false);
  assert.match(report.slot.releasedTo, /^released-slot-w-m368-unit-4242-9001/);
  assert.equal(report.cleanup.slotReleased, true);
  assert.equal(report.slot.slotFile, 'slot-w-m368-unit-4242.lock');

  // Original slot gone, released copy kept via rename with owner/task/pid/start.
  assert.equal(fs.existsSync(path.join(slotsDir, 'slot-w-m368-unit-4242.lock')), false);
  const releasedName = fs.readdirSync(slotsDir).find((name) => name.startsWith('released-slot-w-m368-unit-4242-9001'));
  assert.ok(releasedName, 'released slot file exists via rename');
  const releasedText = fs.readFileSync(path.join(slotsDir, releasedName), 'utf8');
  assert.match(releasedText, /owner=w-m368\ntask=unit\npid=4242\nstart=/);
  assert.equal(fs.existsSync(lockPath), false, 'slot lease never creates chrome.lock');
  assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
});

test('M368 slot refusals: chrome.lock / two active slots / owner already holds slot fail closed without launching', async (t) => {
  // 1) chrome.lock present.
  const lockTeam = makeTeamDir(t);
  const lockSlots = path.join(lockTeam, '.team', 'slots');
  const lockPath = path.join(lockTeam, '.team', 'chrome.lock');
  fs.writeFileSync(lockPath, 'owner=timer; task=perf; start=x; quiet=1\n', 'utf8');
  fs.writeFileSync(path.join(lockSlots, 'slot-other.lock'), 'owner=other\ntask=x\npid=1\nstart=x\n', 'utf8');
  const lockWorld = createFakeWorld();
  const lockReport = await runLocalSweep({
    browser: lockWorld.browser,
    slot: { teamDir: lockTeam, owner: 'w-m368', task: 'blocked', pid: 5001 },
    now: () => 9002,
  });
  assert.equal(lockReport.status, 'slot-unavailable');
  assert.equal(lockReport.ok, false);
  assert.match(lockReport.reason, /chrome\.lock/);
  assert.equal(lockReport.slot.status, 'unavailable');
  assert.equal(lockReport.slot.chromeLockHeld, false);
  assert.equal(lockWorld.newContextCalls.length, 0, 'no browser context when slot unavailable');
  assert.equal(lockReport.cleanup.contextsOpened, 0);
  assert.equal(lockReport.cleanup.slotReleased, false);
  assert.equal(lockReport.pageErrors.allZero, false);
  assert.deepEqual(lockReport.pageErrors.missingGames, NINE);
  for (const trace of lockReport.traces) {
    assert.match(trace.flowError, /^slot-unavailable:/);
    assertNoChannelFields(trace, `${trace.gameId} slot-unavailable`);
  }
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'owner=timer; task=perf; start=x; quiet=1\n', 'chrome.lock untouched');
  assert.deepEqual(fs.readdirSync(lockSlots).sort(), ['slot-other.lock'], 'no slot file created while chrome.lock exists');

  // 2) two active other-owner slots.
  const twoTeam = makeTeamDir(t);
  const twoSlots = path.join(twoTeam, '.team', 'slots');
  fs.writeFileSync(path.join(twoSlots, 'slot-a.lock'), 'owner=other-a\ntask=x\npid=1\nstart=x\n', 'utf8');
  fs.writeFileSync(path.join(twoSlots, 'slot-b.lock'), 'owner=other-b\ntask=x\npid=2\nstart=x\n', 'utf8');
  const twoWorld = createFakeWorld();
  const twoReport = await runLocalSweep({
    browser: twoWorld.browser,
    slot: { teamDir: twoTeam, owner: 'w-m368', task: 'blocked2', pid: 5002 },
    now: () => 9002,
  });
  assert.equal(twoReport.status, 'slot-unavailable');
  assert.match(twoReport.reason, /active slots = 2/);
  assert.equal(twoWorld.newContextCalls.length, 0);
  assert.deepEqual(fs.readdirSync(twoSlots).sort(), ['slot-a.lock', 'slot-b.lock']);
  assert.deepEqual(inspectTeamSlots(twoTeam).activeSlots, ['slot-a.lock', 'slot-b.lock']);

  // 3) same owner already holds an active slot.
  const ownerTeam = makeTeamDir(t);
  const ownerSlots = path.join(ownerTeam, '.team', 'slots');
  fs.writeFileSync(path.join(ownerSlots, 'slot-w-m368-old-1.lock'), 'owner=w-m368\ntask=old\npid=9\nstart=x\n', 'utf8');
  const ownerWorld = createFakeWorld();
  const ownerReport = await runLocalSweep({
    browser: ownerWorld.browser,
    slot: { teamDir: ownerTeam, owner: 'w-m368', task: 'blocked3', pid: 5003 },
    now: () => 9002,
  });
  assert.equal(ownerReport.status, 'slot-unavailable');
  assert.match(ownerReport.reason, /already holds an active slot/);
  assert.equal(ownerWorld.newContextCalls.length, 0);
  assert.deepEqual(fs.readdirSync(ownerSlots), ['slot-w-m368-old-1.lock']);
  assert.equal(
    fs.readFileSync(path.join(ownerSlots, 'slot-w-m368-old-1.lock'), 'utf8'),
    'owner=w-m368\ntask=old\npid=9\nstart=x\n',
    'existing owner slot untouched',
  );
});

test('M368 slot cleanup on launch failure; driver-unavailable resolves before slot; chromium launch closes browser in finally', async (t) => {
  const sitesRoot = makeSiteTree(t);

  // 1) launch failure: slot acquired then released by rename; all placeholders.
  const launchTeam = makeTeamDir(t);
  const launchSlots = path.join(launchTeam, '.team', 'slots');
  const launchReport = await runLocalSweep({
    gamesRoot: sitesRoot,
    teamDir: launchTeam,
    slotOwner: 'w-m368',
    slotTask: 'launchfail',
    slotPid: 4321,
    now: () => 9001,
    launchBrowser: async () => { throw new Error('launch boom'); },
  });
  assert.equal(launchReport.status, 'launch-failed');
  assert.equal(launchReport.ok, false);
  assert.match(launchReport.reason, /launch boom/);
  assert.equal(launchReport.slot.status, 'acquired');
  assert.equal(launchReport.slot.released, true);
  assert.equal(launchReport.slot.lockExistsAfterRelease, false);
  assert.match(launchReport.slot.releasedTo, /^released-slot-w-m368-launchfail-4321-9001/);
  assert.equal(launchReport.cleanup.slotReleased, true);
  assert.equal(launchReport.cleanup.browserLaunched, false);
  assert.equal(launchReport.cleanup.browserClosed, false);
  assert.equal(launchReport.cleanup.contextsOpened, 0);
  assert.equal(launchReport.pageErrors.allZero, false);
  assert.deepEqual(launchReport.pageErrors.missingGames, NINE);
  assert.deepEqual(inspectTeamSlots(launchTeam).activeSlots, []);
  assert.equal(fs.existsSync(path.join(launchSlots, 'slot-w-m368-launchfail-4321.lock')), false);
  assert.ok(fs.readdirSync(launchSlots).some((name) => name.startsWith('released-slot-w-m368-launchfail-4321-9001')));

  // 2) driver-unavailable: explicit bad typoraRoot fails before any slot lease.
  const driverTeam = makeTeamDir(t);
  const emptyRoot = tmpDir(t, 'm368-empty-typora-');
  const driverReport = await runLocalSweep({
    gamesRoot: sitesRoot,
    teamDir: driverTeam,
    slotOwner: 'w-m368',
    slotTask: 'nodriver',
    slotPid: 4322,
    now: () => 9001,
    typoraRoot: emptyRoot,
    env: {},
  });
  assert.equal(driverReport.status, 'driver-unavailable');
  assert.equal(driverReport.ok, false);
  assert.match(driverReport.reason, /no package\.json/);
  assert.equal(driverReport.slot.status, 'not-acquired');
  assert.equal(driverReport.cleanup.slotReleased, false);
  assert.equal(driverReport.cleanup.contextsOpened, 0);
  assert.deepEqual(inspectTeamSlots(driverTeam).activeSlots, []);
  assert.deepEqual(fs.readdirSync(path.join(driverTeam, '.team', 'slots')), []);
  assert.equal(fs.existsSync(path.join(driverTeam, '.team', 'chrome.lock')), false);
  assert.equal(driverReport.pageErrors.allZero, false);
  assert.deepEqual(driverReport.pageErrors.missingGames, NINE);

  // 3) injected chromium launch: real launch args, runner-launched browser
  //    closed in finally, static server starts and closes, slot skipped.
  const world = createFakeWorld();
  let launchArgs = null;
  let launchCalls = 0;
  const chromium = {
    async launch(opts) {
      launchCalls += 1;
      launchArgs = opts;
      return world.browser;
    },
  };
  const chromiumReport = await runLocalSweep({ chromium, gamesRoot: sitesRoot, env: {} });
  assert.equal(launchCalls, 1);
  assert.equal(launchArgs.headless, true);
  assert.deepEqual(launchArgs.args, ['--no-sandbox']);
  assert.equal(chromiumReport.status, 'completed');
  assert.equal(chromiumReport.ok, true);
  assert.equal(chromiumReport.slot.status, 'skipped-injected-driver');
  assert.equal(chromiumReport.pageErrors.allZero, true);
  assert.equal(chromiumReport.cleanup.browserLaunched, true);
  assert.equal(chromiumReport.cleanup.browserClosed, true);
  assert.equal(world.closedBrowsers, 1, 'runner-launched browser closed in finally');
  assert.equal(chromiumReport.cleanup.serverClosed, true);
  assert.equal(chromiumReport.environment.staticServerUsed, true);
  assert.equal(chromiumReport.environment.driver, 'injected');
  assert.match(world.contexts[0].page.gotoCalls[0].url, /^http:\/\/127\.0\.0\.1:\d+\/clash-royale\/game\.html$/);
});

// ---------------------------------------------------------------------------
// Out-dir discipline and M349 raw traces file
// ---------------------------------------------------------------------------

test('M368 injected launchBrowser / loadChromium: launched browser closed in finally, driver info recorded, load failure fails closed', async (t) => {
  const sitesRoot = makeSiteTree(t);

  const launchWorld = createFakeWorld();
  let launchArgs = null;
  const launchReport = await runLocalSweep({
    launchBrowser: async (args) => { launchArgs = args; return launchWorld.browser; },
    gamesRoot: sitesRoot,
    headless: false,
  });
  assert.equal(launchReport.status, 'completed');
  assert.equal(launchReport.ok, true);
  assert.equal(launchReport.slot.status, 'skipped-injected-driver');
  assert.equal(launchReport.cleanup.browserLaunched, true);
  assert.equal(launchReport.cleanup.browserClosed, true);
  assert.equal(launchWorld.closedBrowsers, 1);
  assert.equal(launchArgs.headless, false);
  assert.equal(launchArgs.gamesRoot, sitesRoot);

  const loadWorld = createFakeWorld();
  let loadCalls = 0;
  const loadReport = await runLocalSweep({
    loadChromium: async () => {
      loadCalls += 1;
      return {
        ok: true,
        chromium: { async launch() { return loadWorld.browser; } },
        info: { typoraRoot: '/fake-root', playwrightVersion: '0.0.0-test' },
      };
    },
    gamesRoot: sitesRoot,
    env: {},
  });
  assert.equal(loadCalls, 1);
  assert.equal(loadReport.ok, true);
  assert.equal(loadReport.environment.playwright.typoraRoot, '/fake-root');
  assert.equal(loadReport.environment.playwright.playwrightVersion, '0.0.0-test');
  assert.equal(loadReport.cleanup.browserClosed, true);
  assert.equal(loadWorld.closedBrowsers, 1);

  const failWorld = createFakeWorld();
  const failReport = await runLocalSweep({
    loadChromium: async () => { throw new Error('loader exploded'); },
    gamesRoot: sitesRoot,
    env: {},
  });
  assert.equal(failReport.status, 'driver-unavailable');
  assert.match(failReport.reason, /loader exploded/);
  assert.equal(failReport.ok, false);
  assert.equal(failReport.pageErrors.allZero, false);
  assert.equal(failWorld.newContextCalls.length, 0);
});

test('M368 out discipline: reports/ refused everywhere, temp out dir writes results + M349 raw traces', async (t) => {
  const world = createFakeWorld();
  const reportsTarget = path.join(AUDIT_ROOT, 'reports', 'm368-should-not-exist');
  assert.throws(() => resolveOutDir(reportsTarget), /reports/);
  await assert.rejects(
    () => runLocalSweep({ browser: world.browser, outDir: reportsTarget }),
    /reports/,
  );
  assert.equal(fs.existsSync(reportsTarget), false);
  assert.equal(world.newContextCalls.length, 0, 'out-dir refusal happens before any browser work');

  const notRun = await runLocalSweep({ games: ['boxhead'] });
  assert.throws(
    () => writeLocalSweepOutputs(path.join(AUDIT_ROOT, 'reports', 'm368-writer-guard'), notRun),
    /reports/,
  );

  const outDir = tmpDir(t, 'm368-out-');
  const world2 = createFakeWorld();
  const report = await runLocalSweep({ browser: world2.browser, games: ['boxhead'], outDir });
  assert.equal(report.ok, false);
  const files = fs.readdirSync(outDir).sort();
  assert.deepEqual(files, ['local-sweep-results.json', 'pageerror-raw-traces.json']);
  const results = JSON.parse(fs.readFileSync(path.join(outDir, 'local-sweep-results.json'), 'utf8'));
  assert.equal(results.schemaVersion, LOCAL_SWEEP_REPORT_SCHEMA_VERSION);
  assert.equal(results.status, 'completed');
  assert.equal(results.traces.length, 9);
  assert.equal(results.pageErrors.missingGames.length, 8);
  assert.deepEqual(results.pageErrors.perGame, JSON.parse(JSON.stringify(report.pageErrors.perGame)));
  const raw = JSON.parse(fs.readFileSync(path.join(outDir, 'pageerror-raw-traces.json'), 'utf8'));
  assert.equal(raw.schemaVersion, M2_PAGEERROR_SWEEP_SCHEMA_VERSION);
  assert.equal(raw.mission, 'M368');
  assert.equal(raw.traces.length, 9);
  const rebuilt = buildM2PageErrorSection(raw);
  assert.equal(rebuilt.ok, true);
  assert.deepEqual(rebuilt.section, results.pageErrors);
});

// ---------------------------------------------------------------------------
// Option hygiene / validation
// ---------------------------------------------------------------------------

test('M368 option hygiene: defaults, reject unknown/snake/__proto__/bad values with structured errors', async () => {
  const defaults = normalizeSweepOptions();
  assert.equal(defaults.arm, 'native');
  assert.deepEqual(defaults.games, NINE);
  assert.deepEqual(defaults.viewport, { width: 390, height: 844, deviceScaleFactor: 1 });
  assert.equal(defaults.stepTimeoutMs, 20000);
  assert.equal(defaults.gotoTimeoutMs, 90000);
  assert.equal(defaults.readyTimeoutMs, 30000);
  assert.equal(defaults.realBrowser, false);
  assert.equal(defaults.browser, null);
  assert.equal(defaults.slot, null);
  assert.equal(defaults.headless, true);

  const expectCode = (fn, code) => {
    assert.throws(fn, (err) => err && err.code === code, `expected error code ${code}`);
  };
  expectCode(() => normalizeSweepOptions('nope'), 'invalid-options');
  expectCode(() => normalizeSweepOptions([]), 'invalid-options');
  expectCode(() => normalizeSweepOptions({ foo: 1 }), 'unknown-option');
  expectCode(() => normalizeSweepOptions({ games_root: '' }), 'snake-case-key');
  expectCode(() => normalizeSweepOptions(JSON.parse('{"__proto__":{"polluted":true}}')), 'forbidden-key');
  expectCode(() => normalizeSweepOptions({ arm: 'bridge-guard' }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ arm: 'opt-in' }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ games: [] }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ games: 'nope' }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ games: ['boxhead', 'boxhead'] }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ games: [123] }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ stepsByGame: { boxhead: [{ name: 'a', action: 'waitMs', ms: 1 }] } }), 'invalid-trajectory');
  expectCode(() => normalizeSweepOptions({ stepsByGame: { nope: [] } }), 'unknown-option');
  expectCode(() => normalizeSweepOptions({ readySelectors: { boxhead: 7 } }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ viewport: { width: 0 } }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ viewport: { deviceScaleFactor: Infinity } }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ viewport: { extra: 1 } }), 'unknown-option');
  expectCode(() => normalizeSweepOptions({ stepTimeoutMs: 0 }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ gotoTimeoutMs: 1.5 }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ headless: 'yes' }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ realBrowser: 'yes' }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ browser: {} }), 'invalid-driver');
  expectCode(() => normalizeSweepOptions({ browser: [] }), 'invalid-driver');
  expectCode(() => normalizeSweepOptions({ browser: { newContext() {} }, driver: { newContext() {} } }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ chromium: {} }), 'invalid-driver');
  expectCode(() => normalizeSweepOptions({ slot: {} }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ slot: { teamDir: 'x', extra: 1 } }), 'unknown-option');
  expectCode(() => normalizeSweepOptions({ slot: { teamDir: '' } }), 'invalid-option');
  expectCode(() => normalizeSweepOptions({ log: 'not-a-function' }), 'invalid-option');

  await assert.rejects(() => runLocalSweep({ browser: {} }), (err) => err && err.code === 'invalid-driver');
  await assert.rejects(() => runLocalSweep({ arm: 'bridge-guard' }), (err) => err && err.code === 'invalid-option');
});

test('M368 injected stepsByGame + readySelectors are honored and copied; invalid steps rejected before browser work', async () => {
  const steps = Array.from({ length: 5 }, (_, i) => ({ name: `w${i}`, action: 'waitMs', ms: 1 }));
  const world = createFakeWorld();
  const report = await runLocalSweep({
    browser: world.browser,
    games: ['boxhead'],
    stepsByGame: { boxhead: steps },
    readySelectors: { boxhead: '#custom-ready' },
  });
  steps[0].name = 'mutated';
  assert.equal(report.ok, false, 'subset is never clean');
  const trace = traceFor(report, 'boxhead');
  assert.equal(trace.steps.length, 5);
  assert.deepEqual(trace.steps.map((step) => step.name), ['w0', 'w1', 'w2', 'w3', 'w4']);
  assert.equal(trace.expectedSteps, 5);
  assert.equal(trace.completedArm, true);
  assert.equal(world.contexts[0].page.waitForSelectorCalls[0].selector, '#custom-ready');
  assert.equal(perGameEntry(report, 'boxhead').measured, true);

  const badWorld = createFakeWorld();
  await assert.rejects(
    () => runLocalSweep({ browser: badWorld.browser, stepsByGame: { boxhead: steps.slice(0, 2) } }),
    (err) => err && err.code === 'invalid-trajectory',
  );
  assert.equal(badWorld.newContextCalls.length, 0, 'validation fails before browser work');
});

// ---------------------------------------------------------------------------
// buildSweepTrace unit teeth + source wiring teeth
// ---------------------------------------------------------------------------

test('M368 buildSweepTrace: only measured channels spread, unmeasured absent, copies on both sides', () => {
  const outcome = {
    status: 'collected',
    schemaVersion: 'm2-pageerror-collector/1',
    traceChannels: { pageErrors: [], crashes: [{ kind: 'page-crash' }] },
    measuredChannels: ['pageErrors', 'crashes'],
    unmeasuredChannels: ['http404s', 'unhandledRejections', 'whiteScreens'],
    unmeasuredReasons: { http404s: 'tainted', unhandledRejections: 'readout-failed', whiteScreens: 'probe-failed' },
    errors: [{ stage: 'snapshot', code: 'x', message: 'm' }],
    pageErrorsSource: 'collector',
  };
  const trace = buildSweepTrace({
    gameId: 'boxhead',
    arm: 'native',
    steps: [{ index: 0, name: 'a', action: 'waitMs', ok: true }],
    flowError: null,
    expectedSteps: 1,
    outcome,
  });
  assert.equal(trace.completedArm, true);
  assert.deepEqual(trace.pageErrors, []);
  assert.deepEqual(trace.crashes, [{ kind: 'page-crash' }]);
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'http404s'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'unhandledRejections'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'whiteScreens'), false);
  assert.equal(trace.pageErrorCollector.measuredChannels.join(','), 'pageErrors,crashes');
  assert.equal(trace.pageErrorCollector.unmeasuredChannels.join(','), 'http404s,unhandledRejections,whiteScreens');
  assert.deepEqual(trace.pageErrorCollector.unmeasuredReasons, {
    http404s: 'tainted',
    unhandledRejections: 'readout-failed',
    whiteScreens: 'probe-failed',
  });
  assert.equal(trace.pageErrorCollector.pageErrorsSource, 'collector');

  // Fresh copies both ways.
  outcome.traceChannels.crashes[0].kind = 'mutated';
  assert.equal(trace.crashes[0].kind, 'page-crash');
  trace.crashes.push({ kind: 'extra' });
  assert.equal(outcome.traceChannels.crashes.length, 1);

  // Missing outcome -> all five channels absent, completedArm false.
  const bare = buildSweepTrace({
    gameId: 'boxhead',
    arm: 'native',
    steps: [],
    flowError: 'boom',
    expectedSteps: 3,
  });
  assert.equal(bare.completedArm, false);
  assert.equal(bare.flowError, 'boom');
  assertNoChannelFields(bare, 'bare');
  assert.equal(bare.pageErrorCollector.status, 'not-attached');
  assert.deepEqual(bare.pageErrorCollector.unmeasuredChannels, [...CHANNELS]);
});

test('M368 source wiring teeth: collector attach before goto, finalize before context.close, CLI main guarded', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'local-sweep.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(src.includes("from './remote-worker.mjs'"));
  assert.ok(src.includes('attachArmPageErrorCollector('));
  assert.ok(src.includes('await finalizeArmPageErrorCollector(collector)'));
  assert.ok(src.includes('buildM2PageErrorSection('));
  assert.ok(src.includes("from './pageerror-formal.mjs'"));
  assert.ok(src.includes('acquireLocalSlot('));
  assert.ok(src.includes('releaseLocalSlot('));
  assert.ok(src.includes('startStaticServer('));
  assert.ok(src.includes('resolveOutDir('));
  assert.ok(src.includes("from './optin-arm.mjs'"));
  assert.ok(src.includes('executeStepAction('));
  assert.ok(src.includes('process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))'));

  const attachAt = src.indexOf('const attached = await attachArmPageErrorCollector(page, context);');
  const gotoAt = src.indexOf('page.goto(url,');
  const finalizeAt = src.indexOf('collectorOutcome = await finalizeArmPageErrorCollector(collector);');
  const closeAt = src.indexOf('await context.close();');
  assert.ok(attachAt > 0, 'collector attach present');
  assert.ok(gotoAt > attachAt, 'collector attaches before goto');
  assert.ok(finalizeAt > gotoAt, 'collector finalizes after navigation/steps');
  assert.ok(closeAt > finalizeAt, 'collect then detach/context.close order in source');
  assert.ok(src.includes('realBrowser'), 'explicit realBrowser gate exists');
  assert.ok(src.includes('browser arm not requested'), 'default not-run gate exists');
});

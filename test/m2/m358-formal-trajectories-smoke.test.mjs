// M358: pure-Node toothy tests for tools/m2/formal-trajectories-smoke.mjs.
// No Chrome/Playwright is launched: a Playwright-shaped fake browser drives the
// whole orchestration, in-page helpers are exercised for real in isolated vm
// contexts, and slot tests use temp `.team/slots` directories only.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  FORMAL_SMOKE_SCHEMA_VERSION,
  DEFAULT_GAMES,
  DEFAULT_SLOT_OWNER,
  DEFAULT_SLOT_TASK,
  FORMAL_SMOKE_HELPERS_GLOBAL,
  FORMAL_SMOKE_SNAPSHOT_GLOBAL,
  CLASH_DECK_SCROLL_SELECTOR,
  MODULE_PATH as SMOKE_MODULE_PATH,
  normalizeSmokeGames,
  resolveFormalSmokeOutDir,
  buildFormalSmokeHelperScript,
  buildFormalSmokeInitScripts,
  buildFormalSmokePageSpecs,
  formalSmokeReadSeedInPage,
  formalSmokeCollectDomReadbackInPage,
  formalSmokeSnapshotInPage,
  formalSmokeMeasureJsScrollInPage,
  resolveFormalSmokePlaywright,
  runFormalTrajectoriesSmoke,
  parseArgs,
  FORMAL_SMOKE_USAGE,
} from '../../tools/m2/formal-trajectories-smoke.mjs';
import {
  M2_FORMAL_SEED,
  M2_FORMAL_DOM_READBACK_VERSION,
  CLASH_JS_SCROLL_PLAN,
  BOXHEAD_STAGE_LOCK_SELECTOR,
  FORMAL_DOM_READBACK_SPECS,
  seedInitScriptSource,
  lcgNext,
  expectedSeedReadback,
  verifySeedReadback,
  getFormalSteps,
  getFormalAssertions,
  getFormalTravelAssertions,
  evaluateFormalAssertions,
} from '../../tools/m2/formal-trajectories.mjs';
import { getGameProbes } from '../../tools/m2/trajectories.mjs';
import { inspectTeamSlots } from '../../tools/m2/local-dual-run.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const SMOKE_SRC = fs.readFileSync(SMOKE_MODULE_PATH, 'utf8');

const EXPECTED_CHECK_IDS = Object.freeze([
  'flow', 'steps-executed', 'snapshot-probes', 'dom-readback', 'seed-readback',
  'page-errors-zero', 'screenshots', 'travel-measured', 'assertions',
]);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function tmpDir(t, prefix = 'm358-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function makeTeamDir(t) {
  const root = tmpDir(t, 'm358-team-');
  fs.mkdirSync(path.join(root, '.team', 'slots'), { recursive: true });
  return root;
}

function findCheck(result, id) {
  const c = (result.checks || []).find((x) => x.id === id);
  assert.ok(c, `expected check ${id} (got ${(result.checks || []).map((x) => x.id).join(', ')})`);
  return c;
}

// ---------------------------------------------------------------------------
// Valid seed readback fixtures (same shape as seedInitScriptSource readback)
// ---------------------------------------------------------------------------

function makeSeedReadback(draws = 0) {
  let state = M2_FORMAL_SEED;
  for (let i = 0; i < draws; i += 1) state = lcgNext(state);
  const bootFirstPeek = lcgNext(M2_FORMAL_SEED) / 4294967296;
  return {
    seed: M2_FORMAL_SEED,
    algorithm: 'lcg-1664525-1013904223',
    installed: true,
    mathRandomReplaced: true,
    originalPreserved: true,
    state,
    draws,
    bootFirstPeek,
    peekNext: lcgNext(state) / 4294967296,
  };
}

assert.equal(verifySeedReadback(makeSeedReadback(0)).ok, true);
assert.equal(verifySeedReadback(makeSeedReadback(7)).ok, true);

// ---------------------------------------------------------------------------
// Synthetic probe/readback fixtures (mirror M350 shapes; evaluator logic only)
// ---------------------------------------------------------------------------

const BOXHEAD_PROBES = {
  'title-stable': {
    titleState: { boxTitleActive: true, mainMenuButtons: 6 },
    hudState: { inGame: false, hudVisible: false },
    lobbyState: { playActive: false },
  },
  'help-open': { modalState: { boxHelp: true, boxSettings: false, boxScores: false } },
  'close-help': { modalState: { boxHelp: false } },
  'settings-tab-game': { modalState: { boxSettings: true, boxHelp: false } },
  'close-settings': { modalState: { boxSettings: false } },
  'open-scores': { modalState: { boxScores: true } },
  'close-scores': { modalState: { boxScores: false } },
  'lobby-ready': {
    lobbyState: {
      playActive: true, modeButtons: 3, diffButtons: 4, p1Chars: 4, mapCards: 18,
      advHidden: true, advExpanded: 'false', startButton: true,
    },
    titleState: { boxTitleActive: false },
  },
  'toggle-adv-on': { lobbyState: { advHidden: false, advExpanded: 'true' } },
  'toggle-adv-off': { lobbyState: { advHidden: true, advExpanded: 'false' } },
  'in-game-ready': {
    hudState: {
      inGame: true, loading: false, hudVisible: true, pauseHidden: true, slots: 10,
      scoreText: '0', timeText: '00:02', waveText: '1', weaponText: '手枪',
      ammoText: '∞', hpText: '200',
    },
  },
  'aim-move': { hudState: { inGame: true, hudVisible: true, slots: 10, pauseHidden: true } },
  'pause-ready': {
    pauseState: { pauseVisible: true, menuOpen: true },
    hudState: { pauseHidden: false, inGame: true, hudVisible: true },
  },
  'resume-game': {
    pauseState: { pauseVisible: false, menuOpen: false },
    hudState: { pauseHidden: true, inGame: true },
  },
  'pause-again': { pauseState: { pauseVisible: true }, hudState: { pauseHidden: false } },
  'confirm-ready': { modalState: { boxConfirm: true }, pauseState: { pauseVisible: true } },
  'title-again': {
    hudState: { inGame: false, hudVisible: false, loading: false },
    titleState: { boxTitleActive: true, mainMenuButtons: 6 },
    lobbyState: { playActive: false },
    pauseState: { pauseVisible: false, menuOpen: true },
    modalState: { boxConfirm: false, boxHelp: false },
  },
};

function boxheadReadback(opts = {}) {
  const inGame = opts.inGame === true;
  const modalId = opts.modalId || null;
  const hudVisible = opts.hudVisible !== undefined ? opts.hudVisible : inGame;
  const hudDisplay = opts.hudDisplay !== undefined ? opts.hudDisplay : (hudVisible ? 'block' : 'none');
  const canvasRect = opts.canvasRect || (inGame
    ? { x: 0, y: 275.75, width: 390, height: 292.5 }
    : { x: 0, y: 0, width: 390, height: 844 });
  const canvasBacking = opts.canvasBacking || (inGame ? { w: 390, h: 292 } : { w: 390, h: 844 });
  const sheet = opts.sheet || { present: true, visible: true, display: 'flex', rect: { x: 11.7, y: 120.2, width: 366.6, height: 420 } };
  const openModals = modalId ? [{ id: modalId, className: 'modal', visible: true, sheet }] : [];
  const hasModal = openModals.some((m) => m.visible && m.sheet.present && m.sheet.visible
    && m.sheet.rect && m.sheet.rect.width > 0 && m.sheet.rect.height > 0);
  const backingScales = [1, 0.85, 0.72, 0.6];
  const matchedBackingScale = backingScales.find((scale) => Math.floor(canvasRect.width * scale) === canvasBacking.w
    && Math.floor(canvasRect.height * scale) === canvasBacking.h) ?? null;
  return {
    version: M2_FORMAL_DOM_READBACK_VERSION,
    seed: null,
    rootClasses: inGame ? ['in-game'] : ['menu-open'],
    screens: {
      title: { selector: '#scr-title', present: true, hidden: false, visible: !inGame, display: inGame ? 'none' : 'flex', rect: null },
      lobby: { selector: '#scr-play', present: true, hidden: false, visible: false, display: 'none', rect: null },
      hud: { selector: '#hud', present: true, hidden: false, visible: hudVisible, display: inGame ? hudDisplay : 'none', rect: canvasRect },
      menu: { selector: '#menu', present: true, hidden: false, visible: !inGame, display: inGame ? 'none' : 'block', rect: null },
      pause: { selector: '#pause', present: true, hidden: true, visible: false, display: 'none', rect: null },
      help: { selector: '#m-help', present: true, hidden: modalId !== 'm-help', visible: modalId === 'm-help', display: 'flex', rect: null },
      settings: { selector: '#m-settings', present: true, hidden: modalId !== 'm-settings', visible: modalId === 'm-settings', display: 'flex', rect: null },
      scores: { selector: '#m-scores', present: true, hidden: modalId !== 'm-scores', visible: modalId === 'm-scores', display: 'flex', rect: null },
      confirm: { selector: '#m-confirm', present: true, hidden: modalId !== 'm-confirm', visible: modalId === 'm-confirm', display: 'flex', rect: null },
    },
    texts: { score: '0', time: '00:02', wave: '1', zombies: '2', weapon: '手枪', ammo: '∞', hp: '200' },
    counts: { menuButtons: 6, modeButtons: 3, diffButtons: 4, p1Chars: 4, mapCards: 18, hudSlots: inGame ? 10 : 0 },
    modal: { hasModal, openCount: openModals.length, openModals },
    canvas: {
      selector: '#stage', present: true, visible: true, rect: canvasRect,
      backingWidth: canvasBacking.w, backingHeight: canvasBacking.h,
      attrWidth: canvasBacking.w, attrHeight: canvasBacking.h,
      styleWidth: '390px', styleHeight: inGame ? '292.5px' : '844px',
      dpr: 1, backingScales, matchedBackingScale,
      backingScaleMatches: opts.backingScaleMatches !== undefined ? opts.backingScaleMatches : matchedBackingScale !== null,
    },
    hud: {
      selector: '#hud', present: true, visible: hudVisible, display: hudDisplay, rect: canvasRect,
      children: {}, missingChildren: opts.missingChildren || [],
    },
    scroll: null,
  };
}

const BOXHEAD_READBACKS = {
  'help-open': boxheadReadback({ modalId: 'm-help' }),
  'close-help': boxheadReadback({}),
  'settings-tab-game': boxheadReadback({ modalId: 'm-settings' }),
  'close-settings': boxheadReadback({}),
  'open-scores': boxheadReadback({ modalId: 'm-scores' }),
  'close-scores': boxheadReadback({}),
  'in-game-ready': boxheadReadback({ inGame: true }),
  'confirm-ready': boxheadReadback({ inGame: true, modalId: 'm-confirm' }),
  'title-again': boxheadReadback({ inGame: false, hudVisible: false, hudDisplay: 'none' }),
};

const CLASH_PROBES = {
  'deck-ready': {
    deckState: {
      deckVisible: true, titleHidden: true, collectionCards: 22, collectionCountText: '22',
      slotCards: 8, deckSlotsChildren: 8, deckCountText: '8/8', startDisabled: false,
      presetButtons: 5, activeFilter: 'all',
    },
    battleState: { battleVisible: false, pauseModalHidden: true },
  },
  'filter-spell': { deckState: { activeFilter: 'spell', collectionCards: 3 } },
  'filter-all': { deckState: { activeFilter: 'all', collectionCards: 22 } },
  'battle-ready': {
    deckState: { deckVisible: false, titleHidden: true },
    battleState: {
      battleVisible: true, handCards: 4, elixirSegments: 10, timerText: '3:00',
      elixirCountText: '5', selectedCards: 0, placing: false, pauseModalHidden: true,
      countdownHidden: false,
    },
  },
  'battle-countdown-wait': {
    battleState: { battleVisible: true, countdownHidden: true, handCards: 4, selectedCards: 0 },
  },
  'select-card': { battleState: { selectedCards: 1, placing: true, battleVisible: true } },
  'clear-selection': {
    battleState: { selectedCards: 0, placing: false, pauseModalHidden: true, battleVisible: true },
  },
  'pause-battle': { battleState: { pauseModalHidden: false, battleVisible: true } },
  'resume-battle': { battleState: { pauseModalHidden: true, battleVisible: true } },
  'pause-again': { battleState: { pauseModalHidden: false, battleVisible: true } },
  'title-again': {
    deckState: { deckVisible: false, titleHidden: false },
    battleState: { battleVisible: false, pauseModalHidden: true },
  },
  'steady-deck-ready': {
    deckState: { deckVisible: true, titleHidden: true, collectionCards: 22, slotCards: 8, activeFilter: 'all' },
  },
};

function clashReadback(stepIndex) {
  return {
    version: M2_FORMAL_DOM_READBACK_VERSION,
    seed: makeSeedReadback(stepIndex),
    rootClasses: [],
    screens: {
      title: { selector: '#screen-title', present: true, hidden: false, visible: true, display: 'flex', rect: { x: 0, y: 0, width: 390, height: 844 } },
      deck: { selector: '#screen-deck', present: true, hidden: false, visible: true, display: 'flex', rect: { x: 0, y: 0, width: 390, height: 844 } },
    },
    texts: { collectionCount: '22', deckCount: '8/8', timer: '3:00', elixirCount: '5' },
    counts: { collectionCards: 22, deckSlots: 8, handCards: 4, elixirSegments: 10 },
    modal: { hasModal: false, openCount: 0, openModals: [] },
    canvas: { selector: '#stage', present: false, visible: false, rect: null, backingWidth: null, backingHeight: null, attrWidth: null, attrHeight: null, styleWidth: null, styleHeight: null },
    hud: null,
    scroll: { selector: '#screen-deck', present: true, scrollTop: 30, scrollHeight: 2600, clientHeight: 844, scrollable: true },
  };
}

function boxheadFixture(overrides = {}) {
  const stepNames = getFormalSteps('boxhead').map((s) => s.name);
  return {
    stepNames,
    snapshotFor: overrides.snapshotFor || ((index) => ({
      version: 'm2-snapshot/1',
      probes: clone(BOXHEAD_PROBES[stepNames[index]] || {
        titleState: { boxTitleActive: true, mainMenuButtons: 6 },
        hudState: { inGame: false, hudVisible: false },
      }),
      screens: { '#hud': { hidden: false, childCount: 3 } },
      url: 'http://127.0.0.1:0/boxhead/game.html',
    })),
    domReadbackFor: overrides.domReadbackFor || ((index) => clone(BOXHEAD_READBACKS[stepNames[index]] || boxheadReadback({}))),
    seedReadbackFor: overrides.seedReadbackFor || ((index) => clone(makeSeedReadback(index))),
  };
}

function clashFixture(overrides = {}) {
  const stepNames = getFormalSteps('clash-royale').map((s) => s.name);
  return {
    stepNames,
    snapshotFor: overrides.snapshotFor || ((index) => ({
      version: 'm2-snapshot/1',
      probes: clone(CLASH_PROBES[stepNames[index]] || {
        deckState: { deckVisible: false, titleHidden: false },
        battleState: { battleVisible: false, pauseModalHidden: true },
      }),
      screens: { '#screen-deck': { hidden: false, childCount: 2 } },
      url: 'http://127.0.0.1:0/clash-royale/game.html',
    })),
    domReadbackFor: overrides.domReadbackFor || ((index) => clashReadback(index)),
    seedReadbackFor: overrides.seedReadbackFor || ((index) => clone(makeSeedReadback(index))),
  };
}

// ---------------------------------------------------------------------------
// Playwright-shaped fake browser (records ops; never launches Chrome)
// ---------------------------------------------------------------------------

async function defaultEvaluate({ name, arg, index, page, state }) {
  const cfg = state.config;
  if (name === 'formalSmokeReadSeedInPage') {
    if (typeof cfg.seedReadbackFor === 'function') return cfg.seedReadbackFor(index, page, state);
    return makeSeedReadback(index);
  }
  if (name === 'formalSmokeSnapshotInPage') {
    if (typeof cfg.snapshotFor === 'function') return cfg.snapshotFor(index, arg, page, state);
    return { version: 'm2-snapshot/1', probes: {}, screens: {}, url: page.url };
  }
  if (name === 'formalSmokeCollectDomReadbackInPage') {
    if (typeof cfg.domReadbackFor === 'function') return cfg.domReadbackFor(index, arg, page, state);
    return { version: M2_FORMAL_DOM_READBACK_VERSION, seed: null, rootClasses: [], screens: {}, texts: {}, counts: {}, modal: { hasModal: false, openCount: 0, openModals: [] }, canvas: { present: false }, hud: null, scroll: null };
  }
  if (name === 'settleWaitInPage') {
    if (typeof cfg.settleFor === 'function') return cfg.settleFor(index, page, state);
    return { settledAt: 1, timedOut: false, timedOutCount: 0 };
  }
  if (name === 'seekInfiniteInPage') {
    if (typeof cfg.seekFor === 'function') return cfg.seekFor(index, page, state);
    return { seeked: 0, committed: 0, frames: 0, pending: 0, ready: 0 };
  }
  if (name === 'resumeInfiniteInPage') return 0;
  if (name === 'formalSmokeMeasureJsScrollInPage') {
    if (typeof cfg.jsScrollFor === 'function') return cfg.jsScrollFor(arg, page, state);
    return {
      ok: true, selector: arg.selector, positions: arg.positions.slice(),
      scrollHeight: 2600, clientHeight: 844, scrollable: true,
      reassertFrames: arg.reassertFrames, minStableFrames: arg.minStableFrames, framesUsed: 256,
    };
  }
  throw new Error(`fake page: unexpected evaluate ${name}`);
}

function createFakeBrowser(config = {}) {
  const state = {
    config,
    newContextCalls: [],
    contexts: [],
    pages: [],
    evaluateCalls: [],
    initScripts: [],
    gotoCalls: [],
    actions: [],
    screenshots: [],
    closed: false,
    closedEvents: [],
    launchLog: [],
  };
  function makePage(context) {
    const counts = Object.create(null);
    const page = {
      context,
      listeners: Object.create(null),
      counts,
      url: null,
      on(event, handler) {
        if (!page.listeners[event]) page.listeners[event] = [];
        page.listeners[event].push(handler);
      },
      emit(event, arg) {
        for (const h of page.listeners[event] || []) h(arg);
      },
      async addInitScript(script) {
        state.initScripts.push(script);
        if (typeof state.config.addInitScript === 'function') return state.config.addInitScript(script, page, state);
      },
      async goto(url, opts) {
        state.gotoCalls.push({ url, opts });
        page.url = url;
        if (typeof state.config.goto === 'function') return state.config.goto(url, opts, page, state);
        if (state.config.gotoError) throw new Error(String(state.config.gotoError));
      },
      async waitForTimeout(ms) {
        state.actions.push({ type: 'waitForTimeout', ms, page });
      },
      async waitForSelector(sel, opts) {
        state.actions.push({ type: 'waitForSelector', selector: sel, opts, page });
        if (typeof state.config.waitForSelector === 'function') return state.config.waitForSelector(sel, opts, page, state);
        if (state.config.readySelectorError && state.config.readySelectorError.selector === sel) {
          throw new Error(String(state.config.readySelectorError.message || 'ready timeout'));
        }
      },
      locator(sel) {
        return {
          first() {
            return {
              async click(opts) {
                state.actions.push({ type: 'click', selector: sel, opts, page });
                if (typeof state.config.click === 'function') return state.config.click(sel, opts, page, state);
                if (state.config.clickError && (state.config.clickError.selector === undefined || state.config.clickError.selector === sel)) {
                  throw new Error(String(state.config.clickError.message || `click failed: ${sel}`));
                }
              },
              async hover(opts) {
                state.actions.push({ type: 'hover', selector: sel, opts, page });
                if (typeof state.config.hover === 'function') return state.config.hover(sel, opts, page, state);
              },
            };
          },
        };
      },
      keyboard: {
        async press(key) {
          state.actions.push({ type: 'pressKey', key, page });
          if (typeof state.config.pressKey === 'function') return state.config.pressKey(key, page, state);
        },
      },
      mouse: {
        async move(x, y) {
          state.actions.push({ type: 'mouseMove', x, y, page });
          if (typeof state.config.mouseMove === 'function') return state.config.mouseMove(x, y, page, state);
        },
      },
      async evaluate(fn, arg) {
        const name = fn && fn.name ? fn.name : String(fn);
        state.evaluateCalls.push({ name, arg });
        const idx = counts[name] || 0;
        counts[name] = idx + 1;
        if (typeof state.config.onEvaluate === 'function') {
          const res = await state.config.onEvaluate({ fn, name, arg, index: idx, page, state });
          if (res !== undefined) return res;
        }
        return defaultEvaluate({ fn, name, arg, index: idx, page, state });
      },
      async screenshot(opts) {
        state.screenshots.push(opts);
        if (typeof state.config.screenshot === 'function') return state.config.screenshot(opts, page, state);
        if (state.config.screenshotError) throw new Error(String(state.config.screenshotError));
        if (opts && opts.path) fs.writeFileSync(opts.path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      },
    };
    return page;
  }
  const browser = {
    async newContext(opts) {
      state.newContextCalls.push(opts);
      if (typeof state.config.newContext === 'function') return state.config.newContext(opts, state);
      if (state.config.newContextError) throw new Error(String(state.config.newContextError));
      const context = {
        id: state.contexts.length + 1,
        opts,
        closed: false,
        async newPage() {
          if (state.config.newPageError) throw new Error(String(state.config.newPageError));
          const page = makePage(context);
          state.pages.push(page);
          return page;
        },
        async close() {
          if (context.closed) return;
          context.closed = true;
          state.closedEvents.push('context.close');
          if (state.config.contextCloseError) throw new Error(String(state.config.contextCloseError));
        },
      };
      state.contexts.push(context);
      return context;
    },
    async close() {
      state.closed = true;
      state.closedEvents.push('browser.close');
      if (state.config.browserCloseError) throw new Error(String(state.config.browserCloseError));
    },
    async version() {
      return state.config.browserVersion || '159.0.8154.113';
    },
  };
  return { browser, state };
}

function createFakeChromium(target, launchLog = []) {
  return {
    async launch(opts) {
      launchLog.push(opts);
      if (typeof target === 'function') return target(opts);
      if (target instanceof Error) throw target;
      return target;
    },
  };
}

function boxheadConfig(overrides = {}) {
  const fixture = boxheadFixture(overrides.fixture || {});
  return {
    ...fixture,
    browserVersion: '159.0.8154.113',
    ...overrides.config,
  };
}

function clashConfig(overrides = {}) {
  const fixture = clashFixture(overrides.fixture || {});
  return {
    ...fixture,
    browserVersion: '159.0.8154.113',
    ...overrides.config,
  };
}

// ---------------------------------------------------------------------------
// 1) Module purity / source hygiene
// ---------------------------------------------------------------------------

test('M358 teeth: module is pure LF, reuses M343 slot helpers + lazy resolver, never deletes or writes chrome.lock/reports', () => {
  assert.equal(SMOKE_SRC.includes('\r'), false, 'formal-trajectories-smoke.mjs must be pure LF');
  const codeOnly = SMOKE_SRC.split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join('\n');
  assert.ok(!/\bunlink|rmSync|rmdirSync|Remove-Item/.test(codeOnly), 'module code must never delete files (rename-release only)');
  assert.ok(!/writeFileSync\([^)]*chromeLockPath/.test(codeOnly), 'must never write chrome.lock');
  assert.ok(!/openSync\([^)]*chromeLockPath/.test(codeOnly), 'must never create chrome.lock');
  assert.ok(codeOnly.includes('acquireLocalSlot('), 'slot acquisition reused from local-dual-run');
  assert.ok(codeOnly.includes('releaseLocalSlot('), 'slot release reused from local-dual-run');
  assert.ok(codeOnly.includes("from '../m0b/lib/playwright-resolver.mjs'"), 'uses the repo read-only playwright resolver');
  assert.ok(codeOnly.includes('loadPlaywright('), 'loads playwright lazily from typora checkout');
  assert.ok(!/require\(['"]playwright['"]\)|from\s+['"]playwright['"]/.test(SMOKE_SRC), 'no direct playwright import');
  assert.ok(codeOnly.includes('toFormalConsumerAdapter('), 'consumes the M350 formal adapter (seed script + readback helpers + specs)');
  assert.ok(codeOnly.includes('evaluateFormalAssertions('), 'feeds evaluateFormalAssertions');
  assert.ok(codeOnly.includes('executeStepAction('), 'reuses M310/M343 step action semantics');
  assert.ok(codeOnly.includes('settleWaitInPage') && codeOnly.includes('seekInfiniteInPage'), 'reuses M301/M310 settle/seek cadence');
  assert.ok(!/\bexecSync\b|\bspawnSync\b|\bexecFileSync\b/.test(codeOnly), 'driver must not shell out');
  assert.ok(!codeOnly.includes("path.join(AUDIT_ROOT, 'reports'") && !codeOnly.includes('"reports/"'), 'module never writes reports/');
  assert.ok(codeOnly.includes('--real-browser'), 'CLI requires explicit --real-browser');
  assert.ok(SMOKE_SRC.includes('DEFAULT_OUT_DIR = path.join(AUDIT_ROOT, \'out\', \'m358-formal-smoke\')'), 'default outputs live under gitignored out/');
});

test('M358 teeth: defaults, game normalization and out-dir guard (reports/ refused)', (t) => {
  assert.deepEqual([...DEFAULT_GAMES], ['clash-royale', 'boxhead']);
  assert.equal(DEFAULT_SLOT_OWNER, 'w-m358');
  assert.equal(DEFAULT_SLOT_TASK, 'M358-formal-trajectories-smoke');
  assert.deepEqual(normalizeSmokeGames(undefined), ['clash-royale', 'boxhead']);
  assert.deepEqual(normalizeSmokeGames('boxhead'), ['boxhead']);
  assert.deepEqual(normalizeSmokeGames(['boxhead', 'clash-royale']), ['boxhead', 'clash-royale']);
  assert.throws(() => normalizeSmokeGames(''), /at least one game/);
  assert.throws(() => normalizeSmokeGames([]), /at least one game/);
  assert.throws(() => normalizeSmokeGames(['metro-dash']), /Unsupported formal smoke game/);
  assert.throws(() => normalizeSmokeGames(['boxhead', 'boxhead']), /Duplicate formal smoke game/);
  assert.throws(() => normalizeSmokeGames(42), TypeError);
  const resolved = resolveFormalSmokeOutDir();
  assert.ok(resolved.endsWith(path.join('out', 'm358-formal-smoke')));
  assert.equal(resolved.includes(path.join('audit', 'reports')), false);
  assert.throws(() => resolveFormalSmokeOutDir(path.join(AUDIT_ROOT, 'reports', 'm358')), /refusing to write under reports\//);
  const dir = tmpDir(t, 'm358-out-');
  assert.equal(resolveFormalSmokeOutDir(dir), path.resolve(dir));
});

test('M358 teeth: parseArgs validates flags and CLI refuses to launch Chrome without --real-browser', () => {
  const opts = parseArgs(['--real-browser', '--games', 'boxhead', '--no-screenshots', '--no-travel', '--team-dir', '/tmp/x']);
  assert.equal(opts.realBrowser, true);
  assert.deepEqual(opts.games, ['boxhead']);
  assert.equal(opts.screenshots, false);
  assert.equal(opts.measureTravel, false);
  assert.equal(opts.teamDir, path.resolve('/tmp/x'));
  assert.throws(() => parseArgs(['--unknown-flag']), /Unknown argument/);
  assert.throws(() => parseArgs(['--games']), /Missing value/);
  assert.throws(() => parseArgs(['--games', 'nope']), /Unsupported formal smoke game/);
  assert.equal(parseArgs(['--help']).help, true);
  assert.ok(FORMAL_SMOKE_USAGE.includes('--real-browser'));
  // CLI without --real-browser exits 2 before any browser/slot code can run.
  const refused = spawnSync(process.execPath, [SMOKE_MODULE_PATH], { encoding: 'utf8', timeout: 20000 });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /refusing to launch local Chrome without --real-browser/);
  const help = spawnSync(process.execPath, [SMOKE_MODULE_PATH, '--help'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node tools\/m2\/formal-trajectories-smoke\.mjs --real-browser/);
});

// ---------------------------------------------------------------------------
// 2) Init scripts + in-page helpers (real serialized code in isolated vm)
// ---------------------------------------------------------------------------

function fakeClassList(tokens) {
  const arr = [...tokens];
  return {
    length: arr.length,
    item: (i) => arr[i],
    contains: (tok) => arr.includes(tok),
    [Symbol.iterator]: () => arr[Symbol.iterator](),
  };
}

function fakeNode(opts = {}) {
  const node = {
    nodeType: 1,
    tagName: (opts.tag || 'div').toUpperCase(),
    nodeName: (opts.tag || 'div').toUpperCase(),
    id: opts.id || '',
    className: opts.className || '',
    hidden: opts.hidden === true,
    textContent: opts.text == null ? '' : String(opts.text),
    childNodes: opts.childNodes || [],
    rect: opts.rect || { x: 0, y: 0, width: 0, height: 0 },
    computed: opts.computed || { display: 'block', visibility: 'visible' },
    attrs: opts.attrs || {},
    style: opts.style || {},
    dataset: opts.dataset || {},
    classList: fakeClassList(opts.classes || []),
    getAttributeNames() { return Object.keys(this.attrs); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    getBoundingClientRect() { return this.rect; },
    querySelector(sel) { return (this.childrenBySelector && this.childrenBySelector[sel]) || null; },
  };
  for (const [k, v] of Object.entries(opts.props || {})) node[k] = v;
  return node;
}

function makeHelperSandbox() {
  const deckCards = Array.from({ length: 22 }, (_, i) => fakeNode({ attrs: { 'data-card-id': `c${i}` } }));
  const deckSlots = Array.from({ length: 8 }, (_, i) => fakeNode({ attrs: { 'data-slot': String(i) } }));
  const titleEl = fakeNode({ id: 'screen-title', hidden: true, computed: { display: 'none', visibility: 'visible' } });
  const deckEl = fakeNode({
    id: 'screen-deck',
    className: 'screen screen-panel',
    classes: ['screen', 'screen-panel'],
    hidden: false,
    props: { scrollTop: 30, scrollHeight: 2600, clientHeight: 844 },
    rect: { x: 0, y: 0, width: 390, height: 844 },
    childNodes: [
      fakeNode({ nodeType: 3, nodeName: '#text', nodeValue: '卡组' }),
      fakeNode({ tag: 'header', id: 'deck-head', attrs: { 'data-back': 'title' } }),
    ],
    computed: { display: 'flex', visibility: 'visible' },
  });
  const nodes = {
    body: fakeNode({ tag: 'body', id: 'body', childNodes: [titleEl, deckEl] }),
    '#screen-title': titleEl,
    '#screen-deck': deckEl,
    '#collection-count': fakeNode({ text: '22' }),
    '#deck-count': fakeNode({ text: ' 8/8 ' }),
    '#timer': fakeNode({ text: '3:00' }),
    '#elixir-count': fakeNode({ text: '5' }),
    '#stage': fakeNode({ tag: 'canvas', id: 'stage', hidden: true, classes: [], props: { width: 390, height: 844 } }),
  };
  const lists = {
    '#card-collection > [data-card-id]': deckCards,
    '#deck-slots > [data-slot]': deckSlots,
    '#hand > .card': [],
    '#elixir-bar > i': Array.from({ length: 10 }, () => fakeNode()),
  };
  const doc = {
    documentElement: fakeNode({ tag: 'html', classes: ['x'] }),
    body: nodes.body,
    querySelector(sel) { return Object.prototype.hasOwnProperty.call(nodes, sel) ? nodes[sel] : null; },
    querySelectorAll(sel) { return Object.prototype.hasOwnProperty.call(lists, sel) ? lists[sel] : []; },
  };
  const sandbox = {
    document: doc,
    location: { href: 'http://127.0.0.1:0/clash-royale/game.html' },
    getComputedStyle: (el) => (el && el.computed ? el.computed : { display: 'block', visibility: 'visible' }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

test('M358 teeth: init scripts inject seed first, then self-contained readback + snapshot helpers (vm execution)', () => {
  const scripts = buildFormalSmokeInitScripts('clash-royale');
  assert.equal(scripts.length, 2);
  assert.ok(scripts[0].includes(String(M2_FORMAL_SEED)), 'seed script first with 1592594996');
  assert.ok(scripts[0].includes('__auditM2SeedReadback'));
  assert.equal(scripts[0], seedInitScriptSource(M2_FORMAL_SEED));
  assert.ok(scripts[1].includes(FORMAL_SMOKE_HELPERS_GLOBAL));
  assert.ok(scripts[1].includes(FORMAL_SMOKE_SNAPSHOT_GLOBAL));
  assert.ok(!/require\(|import /.test(scripts[1]), 'helper script must be self-contained');
  for (const id of ['clash-royale', 'boxhead']) {
    assert.deepEqual(buildFormalSmokeInitScripts(id)[0], scripts[0]);
  }
  const specs = buildFormalSmokePageSpecs('boxhead');
  assert.deepEqual(specs.snapshotSpec.probeNames, [...getGameProbes('boxhead')]);
  assert.deepEqual(specs.snapshotSpec.screenSelectors, [...specs.gameSpec.screenSelectors]);
  assert.deepEqual(specs.domReadbackSpec, JSON.parse(JSON.stringify(FORMAL_DOM_READBACK_SPECS.boxhead)));
  assert.equal(specs.gameSpec.entry, 'game.html');
  assert.equal(specs.gameSpec.readySelector, '#scr-title');

  // Run the real serialized helpers in an isolated vm realm (browser-like).
  const sandbox = makeHelperSandbox();
  vm.runInContext(scripts[0], sandbox);
  vm.runInContext(scripts[1], sandbox);
  assert.equal(sandbox.__auditFormalHelpersInstallError, undefined);
  assert.equal(typeof sandbox[FORMAL_SMOKE_HELPERS_GLOBAL].readSeed, 'function');
  assert.equal(typeof sandbox[FORMAL_SMOKE_HELPERS_GLOBAL].collectDom, 'function');
  assert.equal(typeof sandbox[FORMAL_SMOKE_SNAPSHOT_GLOBAL], 'function');

  const seed = JSON.parse(JSON.stringify(vm.runInContext(`(${String(formalSmokeReadSeedInPage)})()`, sandbox)));
  assert.equal(seed.seed, M2_FORMAL_SEED);
  assert.equal(seed.draws, 0);
  assert.equal(verifySeedReadback(seed, expectedSeedReadback(M2_FORMAL_SEED)).ok, true);

  const specJson = JSON.stringify(FORMAL_DOM_READBACK_SPECS['clash-royale']);
  const rb = JSON.parse(JSON.stringify(vm.runInContext(`(${String(formalSmokeCollectDomReadbackInPage)})(${specJson})`, sandbox)));
  assert.equal(rb.version, M2_FORMAL_DOM_READBACK_VERSION);
  assert.equal(rb.seed.seed, M2_FORMAL_SEED, 'readback embeds seed readback from cfg.seedGlobal');
  assert.deepEqual(rb.rootClasses, ['x']);
  assert.equal(rb.screens.deck.visible, true);
  assert.equal(rb.screens.title.visible, false);
  assert.equal(rb.counts.collectionCards, 22);
  assert.equal(rb.counts.deckSlots, 8);
  assert.equal(rb.counts.elixirSegments, 10);
  assert.equal(rb.texts.collectionCount, '22');
  assert.equal(rb.texts.deckCount, '8/8');
  assert.equal(rb.scroll.present, true);
  assert.equal(rb.scroll.scrollTop, 30);
  assert.equal(rb.scroll.scrollable, true);
  assert.equal(rb.modal.hasModal, false);
  assert.equal(rb.hud, null);

  const snapSpec = JSON.stringify({
    rootSelector: 'body',
    screenSelectors: ['#screen-deck', '#screen-title'],
    probeNames: ['deckState', 'battleState', 'titleState'],
    genericSelectors: [],
  });
  const snap = JSON.parse(JSON.stringify(vm.runInContext(`(${String(formalSmokeSnapshotInPage)})(${snapSpec})`, sandbox)));
  assert.equal(snap.version, 'm2-snapshot/1');
  assert.equal(snap.probes.deckState.collectionCards, 22);
  assert.equal(snap.probes.deckState.deckVisible, true);
  assert.equal(snap.probes.deckState.titleHidden, true);
  assert.equal(snap.probes.battleState.battleVisible, false);
  assert.equal(snap.probes.titleState.clashTitle, false);
  assert.equal(snap.url, 'http://127.0.0.1:0/clash-royale/game.html');
  assert.equal(snap.screens['#screen-deck'].hidden, false);
  assert.equal(snap.root.id, 'body');

  // Bare context: helpers fail closed to null (never throw / never fabricate).
  const bare = vm.createContext({});
  assert.equal(vm.runInContext(`(${String(formalSmokeReadSeedInPage)})()`, bare), null);
  assert.equal(vm.runInContext(`(${String(formalSmokeCollectDomReadbackInPage)})(${specJson})`, bare), null);
  assert.equal(vm.runInContext(`(${String(formalSmokeSnapshotInPage)})(${snapSpec})`, bare), null);
});

// ---------------------------------------------------------------------------
// 3) JS scroll plan in-page helper (extended driver for cr-deck-travel-js)
// ---------------------------------------------------------------------------

function makeScrollSandbox({ maxScroll = 4156, scrollHeight = 5000, clientHeight = 844, present = true } = {}) {
  let value = 0;
  const calls = { sets: 0, targets: [] };
  const el = {
    get scrollTop() { return value; },
    set scrollTop(v) {
      calls.sets += 1;
      const n = Number(v);
      calls.targets.push(n);
      value = Math.max(0, Math.min(maxScroll, Number.isFinite(n) ? n : 0));
    },
    get scrollHeight() { return scrollHeight; },
    get clientHeight() { return clientHeight; },
  };
  const sandbox = {
    document: { querySelector: (sel) => (present && sel === CLASH_DECK_SCROLL_SELECTOR ? el : null) },
    requestAnimationFrame: (cb) => { cb(); return 1; },
    setTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return { sandbox, el, calls, getValue: () => value };
}

test('M358 teeth: JS scroll extended driver reasserts each target, reports measured scrollTop and resets to start', async () => {
  // Full frozen 64-point plan on a large enough scroller -> positions survive.
  const big = makeScrollSandbox({ maxScroll: 4156, scrollHeight: 5000, clientHeight: 844 });
  const planPayload = {
    selector: CLASH_DECK_SCROLL_SELECTOR,
    positions: CLASH_JS_SCROLL_PLAN.positions.slice(),
    reassertFrames: CLASH_JS_SCROLL_PLAN.settle.reassertFrames,
    minStableFrames: CLASH_JS_SCROLL_PLAN.settle.minStableRaf,
  };
  const res = await vm.runInContext(`(${String(formalSmokeMeasureJsScrollInPage)})(${JSON.stringify(planPayload)})`, big.sandbox);
  assert.equal(res.ok, true);
  assert.equal(res.error, null);
  assert.equal(res.selector, '#screen-deck');
  assert.equal(res.positions.length, 64);
  assert.equal(res.scrollable, true);
  assert.equal(res.scrollHeight, 5000);
  assert.equal(res.clientHeight, 844);
  for (let i = 0; i < 64; i += 1) assert.ok(Math.abs(res.positions[i] - CLASH_JS_SCROLL_PLAN.positions[i]) < 1e-9, `position ${i}`);
  // Reassert discipline: >= reassertFrames per point + initial assignment + reset.
  assert.ok(big.calls.sets >= 64 * (planPayload.reassertFrames + 1), `setter calls ${big.calls.sets} must reassert every frame`);
  assert.ok(big.calls.sets >= 64 * (planPayload.minStableFrames + 1));
  assert.equal(big.getValue(), 30, 'scrollTop reset to startScrollTop after the plan');
  assert.equal(res.framesUsed, 64 * planPayload.reassertFrames, 'stable fake settles exactly at reassertFrames per point');

  // Clamped scroller: measured positions are clamped and still returned ok=true
  // so evaluateTravelAssertion can fail closed on the measured table.
  const clamped = makeScrollSandbox({ maxScroll: 300, scrollHeight: 1144, clientHeight: 844 });
  const smallPlan = { selector: '#screen-deck', positions: [0, 100, 300, 600, 30], reassertFrames: 4, minStableFrames: 3 };
  const clampedRes = await vm.runInContext(`(${String(formalSmokeMeasureJsScrollInPage)})(${JSON.stringify(smallPlan)})`, clamped.sandbox);
  assert.equal(clampedRes.ok, true);
  assert.deepEqual(Array.from(clampedRes.positions), [0, 100, 300, 300, 30]);
  assert.equal(clampedRes.scrollable, true);
  assert.equal(clamped.getValue(), 0, 'reset to positions[0]=0');
  const ev = (await import('../../tools/m2/formal-trajectories.mjs')).evaluateTravelAssertion(
    getFormalTravelAssertions('clash-royale').find((t) => t.id === 'cr-deck-travel-js'),
    { positions: clampedRes.positions },
  );
  assert.equal(ev.ok, false, 'clamped table must fail the frozen tolerance');

  // Missing scroller / empty / malformed positions fail closed with error.
  const missing = makeScrollSandbox({ present: false });
  const missRes = await vm.runInContext(`(${String(formalSmokeMeasureJsScrollInPage)})(${JSON.stringify(smallPlan)})`, missing.sandbox);
  assert.equal(missRes.ok, false);
  assert.match(missRes.error, /scroll container missing: #screen-deck/);
  assert.equal(missRes.positions, null);
  const emptyRes = await vm.runInContext(`(${String(formalSmokeMeasureJsScrollInPage)})(${JSON.stringify({ selector: '#screen-deck', positions: [] })})`, clamped.sandbox);
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.error, /no positions/);
  const badRes = await vm.runInContext(`(${String(formalSmokeMeasureJsScrollInPage)})(${JSON.stringify({ selector: '#screen-deck', positions: [0, null, 10] })})`, clamped.sandbox);
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /position 1 is not finite/);
  const nullRes = await vm.runInContext(`(${String(formalSmokeMeasureJsScrollInPage)})(null)`, clamped.sandbox);
  assert.equal(nullRes.ok, false);
});

// ---------------------------------------------------------------------------
// 4) Happy paths through the injected fake browser (no Chrome, no slot)
// ---------------------------------------------------------------------------

test('M358 teeth: boxhead fake-driver smoke passes every check/assertion with seed+helpers injected before load', async (t) => {
  const outDir = tmpDir(t, 'm358-boxhead-out-');
  const config = boxheadConfig();
  const { browser, state } = createFakeBrowser(config);
  const result = await runFormalTrajectoriesSmoke({
    browser,
    games: ['boxhead'],
    outDir,
    // Broken explicit browser root must NOT be consulted when a browser is injected.
    env: { AUDIT_TYPORA_ROOT: path.join(os.tmpdir(), `m358-unused-${process.pid}`) },
  });
  assert.equal(result.schemaVersion, FORMAL_SMOKE_SCHEMA_VERSION);
  assert.equal(result.mission, 'M358');
  assert.equal(result.requested, true);
  assert.equal(result.ok, true, JSON.stringify(result.results.boxhead && result.results.boxhead.checks.filter((c) => !c.ok)));
  assert.equal(result.status, 'completed');
  assert.equal(result.driver, 'injected');
  assert.equal(result.seed, M2_FORMAL_SEED);
  assert.deepEqual(result.games, ['boxhead']);
  assert.equal(result.slot.status, 'skipped-injected-driver');
  assert.equal(result.slot.chromeLockHeld, false);

  const gr = result.results.boxhead;
  assert.equal(gr.gameId, 'boxhead');
  assert.equal(gr.trajectoryId, 'boxhead-menu-and-hud');
  assert.equal(gr.status, 'completed');
  assert.equal(gr.ok, true);
  assert.equal(gr.flowError, null);
  assert.deepEqual(gr.checks.map((c) => c.id), EXPECTED_CHECK_IDS);
  assert.equal(gr.checks.every((c) => c.ok === true), true, JSON.stringify(gr.checks.filter((c) => !c.ok)));
  assert.equal(gr.assertions.ok, true);
  assert.equal(gr.assertions.passed, getFormalAssertions('boxhead').length);
  assert.equal(gr.assertions.failed, 0);
  assert.equal(gr.steps.length, getFormalSteps('boxhead').length);
  assert.equal(gr.steps.every((s) => s.ok === true && s.domReadbackPresent && s.probesPresent && s.seedReadbackOk && s.screenshot), true);
  assert.equal(gr.pageErrors.length, 0);
  assert.equal(result.summary.games, 1);
  assert.equal(result.summary.allAssertionsPassed, true);
  assert.deepEqual(result.summary.passedGames, ['boxhead']);

  // Fresh context/page, init scripts in order, goto load.
  assert.equal(state.newContextCalls.length, 1);
  assert.deepEqual(state.newContextCalls[0], { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  assert.equal(state.contexts.length, 1);
  assert.equal(state.contexts[0].closed, true);
  assert.equal(state.closed, false, 'injected browser is caller-owned and must not be closed');
  assert.deepEqual(state.closedEvents, ['context.close']);
  assert.equal(gr.cleanup.contextOpened, true);
  assert.equal(gr.cleanup.contextClosed, true);
  assert.equal(gr.cleanup.pageOpened, true);
  assert.equal(state.initScripts.length, 2);
  assert.ok(state.initScripts[0].includes(String(M2_FORMAL_SEED)));
  assert.ok(state.initScripts[0].includes('__auditM2SeedReadback'));
  assert.ok(state.initScripts[1].includes(FORMAL_SMOKE_HELPERS_GLOBAL));
  assert.ok(state.initScripts[1].includes(FORMAL_SMOKE_SNAPSHOT_GLOBAL));
  assert.equal(state.gotoCalls.length, 1);
  assert.equal(state.gotoCalls[0].url, 'http://127.0.0.1:0/boxhead/game.html');
  assert.equal(state.gotoCalls[0].opts.waitUntil, 'load');
  // Init scripts registered before goto.
  assert.equal(state.initScripts.length, 2);

  // Step actions follow the declared formal trajectory:
  // waitFor the adaptive-quality stage width union, click help, 6 mouseMove, force click resume, Escape, etc.
  const actions = state.actions;
  assert.equal(actions[0].type, 'waitForTimeout', 'post-goto settle wait precedes ready wait');
  assert.equal(actions[1].type, 'waitForSelector');
  assert.equal(actions[1].selector, '#scr-title', 'consumer readySelector awaited visible');
  assert.equal(actions[1].opts.state, 'visible');
  const stageLock = actions.find((a) => a.type === 'waitForSelector' && a.selector === BOXHEAD_STAGE_LOCK_SELECTOR);
  assert.ok(stageLock && stageLock.opts.state === 'visible', 'first trajectory step waits for an adaptive-quality stage width tier');
  assert.equal(BOXHEAD_STAGE_LOCK_SELECTOR, '#stage[width="390"], #stage[width="331"], #stage[width="280"], #stage[width="234"]');
  const clicks = actions.filter((a) => a.type === 'click');
  const hovers = actions.filter((a) => a.type === 'hover');
  const moves = actions.filter((a) => a.type === 'mouseMove');
  const keys = actions.filter((a) => a.type === 'pressKey');
  assert.equal(hovers.length, 0, 'pairwise trajectory has no hover actions');
  assert.equal(moves.length, 7, '6 help hover points + 1 aim-move');
  assert.equal(keys.length, 2, 'pause-game + pause-again Escape presses');
  assert.deepEqual(keys.map((k) => k.key), ['Escape', 'Escape']);
  const resumeClick = clicks.find((c) => c.selector === '#pause [data-act="resume"]');
  assert.ok(resumeClick && resumeClick.opts.force === true, 'resume uses force click');
  const startClick = clicks.find((c) => c.selector === '#start-btn');
  assert.ok(startClick, 'start-btn clicked');
  const startWait = actions.find((a) => a.type === 'waitForSelector' && a.selector === 'html.in-game:not(.loading)');
  assert.ok(startWait && startWait.opts.state === 'attached', 'start-game post-click waitFor attached');

  // Per-step evaluate cadence: settle, seek, snapshot, domReadback, seedReadback, resume.
  const names = state.evaluateCalls.map((c) => c.name);
  assert.equal(names.filter((n) => n === 'formalSmokeSnapshotInPage').length, 36);
  assert.equal(names.filter((n) => n === 'formalSmokeCollectDomReadbackInPage').length, 36);
  assert.equal(names.filter((n) => n === 'formalSmokeReadSeedInPage').length, 37, 'boot readback + one per step');
  assert.equal(names.filter((n) => n === 'settleWaitInPage').length, 36);
  assert.equal(names.filter((n) => n === 'seekInfiniteInPage').length, 36);
  assert.equal(names.filter((n) => n === 'resumeInfiniteInPage').length, 36);
  assert.equal(names.filter((n) => n === 'formalSmokeMeasureJsScrollInPage').length, 0, 'boxhead has no travel segment');
  const firstFive = names.slice(0, 6);
  assert.deepEqual(firstFive, ['formalSmokeReadSeedInPage', 'settleWaitInPage', 'seekInfiniteInPage', 'formalSmokeSnapshotInPage', 'formalSmokeCollectDomReadbackInPage', 'formalSmokeReadSeedInPage']);
  const snapshotCall = state.evaluateCalls.find((c) => c.name === 'formalSmokeSnapshotInPage');
  assert.equal(snapshotCall.arg.rootSelector, 'body');
  assert.deepEqual(snapshotCall.arg.probeNames, [...getGameProbes('boxhead')]);
  const domCall = state.evaluateCalls.find((c) => c.name === 'formalSmokeCollectDomReadbackInPage');
  assert.deepEqual(domCall.arg, JSON.parse(JSON.stringify(FORMAL_DOM_READBACK_SPECS.boxhead)));

  // Outputs: report JSON + diagnostics JSON + one PNG per step (gitignored out/).
  assert.equal(state.screenshots.length, 36);
  for (const shot of state.screenshots) {
    assert.equal(shot.type, 'png');
    assert.ok(fs.existsSync(shot.path), `screenshot exists: ${shot.path}`);
    assert.ok(shot.path.startsWith(path.join(outDir, 'screenshots', 'boxhead')));
  }
  const reportPath = path.join(outDir, 'formal-trajectories-smoke.json');
  const diagPath = path.join(outDir, 'diagnostics', 'boxhead.json');
  assert.ok(fs.existsSync(reportPath));
  assert.ok(fs.existsSync(diagPath));
  assert.deepEqual(result.writtenFiles.sort(), [diagPath, reportPath].sort());
  assert.equal(gr.diagnosticsPath, diagPath);
  const reportFile = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(reportFile.ok, true);
  assert.equal(reportFile.mission, 'M358');
  assert.equal(reportFile.results.boxhead.ok, true);
  const diag = JSON.parse(fs.readFileSync(diagPath, 'utf8'));
  assert.equal(diag.kind, 'formal-trajectories-smoke-diagnostics');
  assert.equal(diag.steps.length, 36);
  assert.equal(diag.steps[0].name, 'stage-lock');
  assert.equal(diag.steps[0].seedReadbackOk, true);
  assert.equal(typeof diag.steps[0].domReadback, 'object');
  assert.equal(typeof diag.steps[0].probes, 'object');
  assert.equal(diag.seedReadback.draws, 36, 'final seed readback comes from the last step');
  assert.ok(diag.bootSeedReadback && diag.bootSeedReadback.draws === 0);
  assert.equal(diag.runResult.steps.length, 36);
  assert.deepEqual(diag.assertions.errors, []);
});

test('M358 teeth: boxhead adaptive-quality backing tiers (e.g. 280x210 @0.72) pass while out-of-policy backing fails closed', async () => {
  const base = boxheadFixture();
  const tier2 = boxheadReadback({ inGame: true, canvasBacking: { w: 280, h: 210 } });
  assert.equal(tier2.canvas.matchedBackingScale, 0.72);
  assert.equal(tier2.canvas.backingScaleMatches, true);
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      fixture: {
        domReadbackFor: (index) => (base.stepNames[index] === 'in-game-ready' ? clone(tier2) : base.domReadbackFor(index)),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.ok, true, JSON.stringify(gr.checks.filter((c) => !c.ok)));
    assert.equal(gr.assertions.ok, true, JSON.stringify(gr.assertions.assertions.filter((a) => !a.ok)));
    assert.equal(gr.assertions.assertions.find((a) => a.id === 'bh-in-game-hud').ok, true);
  }
  // A backing pair that violates the declared QUALITY scales fails the HUD assertion.
  const badPair = clone(tier2);
  badPair.canvas.backingWidth = 280;
  badPair.canvas.backingHeight = 292;
  badPair.canvas.matchedBackingScale = null;
  badPair.canvas.backingScaleMatches = false;
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      fixture: {
        domReadbackFor: (index) => (base.stepNames[index] === 'in-game-ready' ? clone(badPair) : base.domReadbackFor(index)),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.ok, false);
    const hud = gr.assertions.assertions.find((a) => a.id === 'bh-in-game-hud');
    assert.equal(hud.ok, false);
    assert.ok(hud.problems.some((p) => p.includes('canvas.backingScaleMatches')), JSON.stringify(hud.problems));
  }
});

test('M358 teeth: clash fake-driver smoke measures JS travel, leaves paired touch travel fail-closed, non-travel assertions pass', async (t) => {
  const outDir = tmpDir(t, 'm358-clash-out-');
  const config = clashConfig();
  const { browser, state } = createFakeBrowser(config);
  const result = await runFormalTrajectoriesSmoke({ browser, games: ['clash-royale'], outDir });
  const gr = result.results['clash-royale'];
  assert.equal(gr.steps.length, getFormalSteps('clash-royale').length);
  assert.equal(gr.steps.every((s) => s.ok === true), true);
  assert.equal(gr.checks.filter((c) => c.ok !== true).map((c) => c.id).sort().join(','), 'assertions,travel-measured');
  assert.equal(gr.ok, false, 'single-arm native smoke cannot claim the paired native/audit touch ratio');
  assert.equal(result.ok, false);
  assert.equal(result.status, 'completed');
  assert.equal(result.summary.allAssertionsPassed, false);

  // All non-travel assertions pass; only cr-deck-travel-touch fails as unmeasured.
  const failed = gr.assertions.assertions.filter((a) => !a.ok);
  assert.deepEqual(failed.map((a) => a.id), ['cr-deck-travel-touch']);
  assert.ok(failed[0].problems.some((p) => p.includes('missing travel measurement')));
  const touchCheck = findCheck(gr, 'travel-measured');
  assert.equal(touchCheck.ok, false);
  assert.match(touchCheck.detail, /cr-deck-travel-touch unmeasured/);
  assert.match(touchCheck.detail, /single-arm native smoke/);
  assert.equal(gr.assertions.total, getFormalAssertions('clash-royale').length + getFormalTravelAssertions('clash-royale').length);
  assert.equal(gr.assertions.passed, gr.assertions.total - 1);
  const jsAssertion = gr.assertions.assertions.find((a) => a.id === 'cr-deck-travel-js');
  assert.equal(jsAssertion.ok, true);
  assert.deepEqual(Array.from(gr.travel['cr-deck-travel-js'].positions), Array.from(CLASH_JS_SCROLL_PLAN.positions));
  assert.equal(gr.travelDiagnostics.measured['cr-deck-travel-js'].ok, true);
  assert.equal(gr.travelDiagnostics.measured['cr-deck-travel-js'].scrollable, true);
  assert.equal(gr.travelDiagnostics.assertions['cr-deck-travel-touch'].measured, false);
  assert.match(gr.travelDiagnostics.assertions['cr-deck-travel-touch'].reason, /single-arm native smoke/);
  assert.equal(gr.travelDiagnostics.assertions['cr-deck-travel-js'].measured, true);

  // JS scroll extended driver runs once, right after hover-card, with frozen plan.
  const jsCalls = state.evaluateCalls.filter((c) => c.name === 'formalSmokeMeasureJsScrollInPage');
  assert.equal(jsCalls.length, 1);
  assert.equal(jsCalls[0].arg.selector, '#screen-deck');
  assert.equal(jsCalls[0].arg.positions.length, 64);
  assert.equal(jsCalls[0].arg.reassertFrames, CLASH_JS_SCROLL_PLAN.settle.reassertFrames);
  assert.equal(jsCalls[0].arg.minStableFrames, CLASH_JS_SCROLL_PLAN.settle.minStableRaf);
  // The action log right before the scroll evaluate ends with hover-card hover.
  const hoverIdx = state.actions.findIndex((a) => a.type === 'hover' && a.selector === '#card-collection > [data-card-id]');
  assert.ok(hoverIdx >= 0);
  const afterHover = state.actions.slice(hoverIdx + 1).find((a) => a.type === 'click');
  assert.equal(afterHover.selector, '#screen-deck [data-back="title"]', 'scroll plan runs before back-to-title');
  assert.equal(state.screenshots.length, 22);
  const diag = JSON.parse(fs.readFileSync(gr.diagnosticsPath, 'utf8'));
  assert.equal(diag.travel.diagnostics.assertions['cr-deck-travel-touch'].measured, false);
  assert.equal(diag.travel.measured['cr-deck-travel-js'].positions.length, 64);
});

test('M358 teeth: clash measureTravel=false fails both travel assertions closed; clamped scroll table fails cr-deck-travel-js', async (t) => {
  // measureTravel=false -> neither travel assertion has measurement.
  {
    const { browser, state } = createFakeBrowser(clashConfig());
    const result = await runFormalTrajectoriesSmoke({
      browser, games: ['clash-royale'], writeOutputs: false, measureTravel: false, screenshots: false,
    });
    const gr = result.results['clash-royale'];
    const failedIds = gr.assertions.assertions.filter((a) => !a.ok).map((a) => a.id).sort();
    assert.deepEqual(failedIds, ['cr-deck-travel-js', 'cr-deck-travel-touch']);
    const tr = findCheck(gr, 'travel-measured');
    assert.equal(tr.ok, false);
    assert.match(tr.detail, /cr-deck-travel-touch unmeasured/);
    assert.match(tr.detail, /cr-deck-travel-js unmeasured/);
    assert.equal(gr.travelDiagnostics.assertions['cr-deck-travel-js'].measured, false);
    assert.match(gr.travelDiagnostics.assertions['cr-deck-travel-js'].reason, /measureTravel=false/);
    assert.equal(state.evaluateCalls.filter((c) => c.name === 'formalSmokeMeasureJsScrollInPage').length, 0);
    assert.equal(state.screenshots.length, 0);
    assert.equal(result.writtenFiles.length, 0);
  }
  // Clamped real scroll plan table -> measured but fails the frozen 0.2px travel caliber.
  {
    const clampedPositions = CLASH_JS_SCROLL_PLAN.positions.map((p) => Math.min(p, 300));
    const { browser } = createFakeBrowser(clashConfig({
      config: {
        jsScrollFor: (arg) => ({
          ok: true, selector: arg.selector, positions: clampedPositions,
          scrollHeight: 1144, clientHeight: 844, scrollable: true,
          reassertFrames: arg.reassertFrames, minStableFrames: arg.minStableFrames, framesUsed: 256,
        }),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['clash-royale'], writeOutputs: false, screenshots: false });
    const gr = result.results['clash-royale'];
    const js = gr.assertions.assertions.find((a) => a.id === 'cr-deck-travel-js');
    assert.equal(js.ok, false);
    assert.ok(js.problems.some((p) => p.includes('cumulative travel')));
    const tr = findCheck(gr, 'travel-measured');
    assert.equal(tr.ok, false, 'paired touch travel is still unmeasured (single-arm native smoke)');
    assert.match(tr.detail, /cr-deck-travel-touch unmeasured/);
    assert.doesNotMatch(tr.detail, /cr-deck-travel-js unmeasured/, 'JS scroll measurement exists; the evaluator rejects the clamped positions');
  }
  // Real Chrome DPR1 integer-pixel scrollTop readback (Math.round table) is
  // accepted via the pre-registered native-rounded expected table (M358).
  {
    const { browser } = createFakeBrowser(clashConfig({
      config: {
        jsScrollFor: (arg) => ({
          ok: true, selector: arg.selector, positions: arg.positions.map((p) => Math.round(p)),
          scrollHeight: 2393, clientHeight: 844, scrollable: true,
          reassertFrames: arg.reassertFrames, minStableFrames: arg.minStableFrames, framesUsed: 256,
        }),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['clash-royale'], writeOutputs: false, screenshots: false });
    const gr = result.results['clash-royale'];
    const js = gr.assertions.assertions.find((a) => a.id === 'cr-deck-travel-js');
    assert.equal(js.ok, true, JSON.stringify(js.problems));
    assert.equal(js.details.matchedTable, 'native-rounded');
    assert.equal(js.details.travelPx, 2140);
    assert.equal(gr.travel['cr-deck-travel-js'].positions[1], 83);
    assert.equal(gr.travel['cr-deck-travel-js'].positions[2], 137);
    // Still fail-closed on the unmeasured paired touch travel.
    assert.deepEqual(gr.assertions.assertions.filter((a) => !a.ok).map((a) => a.id), ['cr-deck-travel-touch']);
  }
  // Scroll driver throwing/reporting error -> measurement absent, fail closed.
  {
    const { browser } = createFakeBrowser(clashConfig({
      config: { jsScrollFor: () => ({ ok: false, error: 'scroll container missing: #screen-deck', positions: null }) },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['clash-royale'], writeOutputs: false, screenshots: false });
    const gr = result.results['clash-royale'];
    assert.equal(gr.assertions.assertions.find((a) => a.id === 'cr-deck-travel-js').ok, false);
    assert.equal(gr.travelDiagnostics.measured['cr-deck-travel-js'].ok, false);
    assert.equal(findCheck(gr, 'travel-measured').ok, false);
    assert.equal(gr.travelDiagnostics.assertions['cr-deck-travel-js'].measured, false);
  }
});

test('M358 teeth: both games in one run use fresh contexts sequentially and close each context in finally', async (t) => {
  const outDir = tmpDir(t, 'm358-both-out-');
  // One fake browser must serve both games: config routes fixtures by page.url / order.
  const cfg = boxheadConfig();
  const clashCfg = clashConfig();
  const { browser, state } = createFakeBrowser({});
  state.config.snapshotFor = (index, arg, page) => (page.url.includes('boxhead') ? cfg.snapshotFor(index) : clashCfg.snapshotFor(index));
  state.config.domReadbackFor = (index, arg, page) => (page.url.includes('boxhead') ? cfg.domReadbackFor(index) : clashCfg.domReadbackFor(index));
  state.config.seedReadbackFor = (index, page) => (page.url.includes('boxhead') ? cfg.seedReadbackFor(index) : clashCfg.seedReadbackFor(index));
  const result = await runFormalTrajectoriesSmoke({ browser, games: ['clash-royale', 'boxhead'], outDir });
  assert.equal(result.status, 'completed');
  assert.equal(state.contexts.length, 2, 'one fresh context per game');
  assert.equal(state.contexts.every((c) => c.closed === true), true);
  assert.equal(state.pages.length, 2);
  assert.deepEqual(state.gotoCalls.map((g) => new URL(g.url).pathname), ['/clash-royale/game.html', '/boxhead/game.html']);
  assert.equal(state.initScripts.length, 4, '2 init scripts per game context');
  assert.equal(result.results['clash-royale'].ok, false, 'touch travel unmeasured');
  assert.equal(result.results.boxhead.ok, true);
  assert.deepEqual(result.summary.failedGames, ['clash-royale']);
  assert.deepEqual(result.summary.passedGames, ['boxhead']);
  assert.equal(result.ok, false);
  assert.equal(result.summary.games, 2);
  assert.equal(result.cleanup.contextsOpened, 2);
  assert.equal(result.cleanup.contextsClosed, 2);
  assert.equal(result.cleanup.contextsClosedAll, true);
});

// ---------------------------------------------------------------------------
// 5) Fail-closed teeth through the fake driver
// ---------------------------------------------------------------------------

test('M358 teeth: missing DOM readback / probes / seed readback fail closed with explicit checks', async () => {
  const base = boxheadFixture();
  const inGameIdx = base.stepNames.indexOf('in-game-ready');
  const seedIdx = base.stepNames.indexOf('help-open');

  // 1) missing DOM readback on in-game-ready -> bh-in-game-hud fails, dom-readback check red.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      fixture: {
        domReadbackFor: (index) => (index === inGameIdx ? null : base.domReadbackFor(index)),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.ok, false);
    assert.equal(gr.steps[inGameIdx].ok, false);
    assert.equal(gr.steps[inGameIdx].domReadbackError, 'domReadback returned no object');
    const hud = gr.assertions.assertions.find((a) => a.id === 'bh-in-game-hud');
    assert.equal(hud.ok, false);
    assert.ok(hud.problems.some((p) => p.includes('missing domReadback')));
    const rbCheck = findCheck(gr, 'dom-readback');
    assert.equal(rbCheck.ok, false);
    assert.match(rbCheck.detail, /in-game-ready/);
    assert.equal(findCheck(gr, 'assertions').ok, false);
  }

  // 2) DOM readback evaluate throws -> fail closed, no fabricated readback.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      config: { onEvaluate: ({ name, index }) => {
        if (name === 'formalSmokeCollectDomReadbackInPage' && index === inGameIdx) throw new Error('readback boom');
        return undefined;
      } },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.steps[inGameIdx].ok, false);
    assert.match(gr.steps[inGameIdx].domReadbackError, /readback boom/);
    assert.equal(gr.assertions.assertions.find((a) => a.id === 'bh-in-game-hud').ok, false);
    assert.equal(findCheck(gr, 'dom-readback').ok, false);
  }

  // 3) seed readback missing from help-open onward (boot ok) -> seed assertion + check fail.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      fixture: {
        seedReadbackFor: (index) => (index > seedIdx ? null : base.seedReadbackFor(index)),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.ok, false);
    const seedAssertion = gr.assertions.assertions.find((a) => a.id === 'bh-seed-readback');
    assert.equal(seedAssertion.ok, false);
    const seedCheck = findCheck(gr, 'seed-readback');
    assert.equal(seedCheck.ok, false);
    assert.match(seedCheck.detail, /stepsFailed=/);
    assert.equal(gr.steps[seedIdx].seedReadbackOk, false);
    // The final-step readback is missing: runResult.seedReadback must be null
    // (never back-filled from an earlier step or the boot readback).
    assert.equal(gr.seedReadback, null);
    assert.equal(gr.bootSeedReadback.draws, 0);
  }

  // 4) tampered seed readback (wrong state for draws) -> verify fails per step and evaluator fails.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      fixture: {
        seedReadbackFor: (index) => ({ ...base.seedReadbackFor(index), state: 12345, peekNext: 0.5 }),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.assertions.assertions.find((a) => a.id === 'bh-seed-readback').ok, false);
    assert.equal(gr.steps[0].seedReadbackOk, false);
    assert.equal(findCheck(gr, 'seed-readback').ok, false);
    assert.equal(gr.ok, false);
  }

  // 5) snapshot missing (null) -> step ok=false + snapshot-probes check red.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      fixture: {
        snapshotFor: (index) => (index === inGameIdx ? null : base.snapshotFor(index)),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.steps[inGameIdx].ok, false);
    assert.equal(gr.steps[inGameIdx].snapshotError, 'snapshot returned no probes object');
    const check = findCheck(gr, 'snapshot-probes');
    assert.equal(check.ok, false);
    assert.match(check.detail, /in-game-ready/);
    assert.equal(gr.assertions.assertions.find((a) => a.id === 'bh-in-game-hud').ok, false);
  }

  // 6) snapshot probes empty object -> probes check ok but probe assertions fail closed.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      fixture: {
        snapshotFor: (index) => ({ version: 'm2-snapshot/1', probes: {}, screens: {}, url: 'x' }),
      },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(findCheck(gr, 'snapshot-probes').ok, true);
    assert.equal(findCheck(gr, 'assertions').ok, false);
    assert.equal(gr.assertions.ok, false);
    assert.ok(gr.assertions.assertions.some((a) => !a.ok && a.problems.some((p) => p.includes('missing probe field') || p.includes('missing from snapshot.probes'))));
    assert.equal(gr.ok, false);
  }
});

test('M358 teeth: action failure, settle/seek failure, pageerror and screenshot failure all surface as ok=false', async () => {
  // 1) click throws on help-open -> step ok=false, remaining steps still run, evaluator fails closed.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      config: { clickError: { selector: '#main-menu [data-act="help"]', message: 'help click boom' } },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.steps.length, 36, 'driver continues after a failed step for diagnostics');
    assert.equal(gr.steps.find((s) => s.name === 'open-help').ok, false);
    assert.match(gr.steps.find((s) => s.name === 'open-help').error, /help click boom/);
    assert.equal(findCheck(gr, 'steps-executed').ok, false);
    assert.match(findCheck(gr, 'steps-executed').detail, /open-help/);
    assert.ok(gr.assertions.errors.some((e) => e.includes('step open-help failed (ok=false)')));
    assert.equal(gr.ok, false);
  }

  // 2) pageerror emitted during a step -> page-errors-zero assertion/check red.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      config: { click: (sel, opts, page) => {
        if (sel === '#main-menu [data-act="help"]') page.emit('pageerror', new Error('uncaught page boom'));
        return undefined;
      } },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.pageErrors.length, 1);
    assert.match(gr.pageErrors[0].message, /uncaught page boom/);
    assert.equal(gr.pageErrors[0].atStep, 'open-help');
    assert.equal(gr.assertions.assertions.find((a) => a.id === 'bh-page-errors-zero').ok, false);
    assert.equal(findCheck(gr, 'page-errors-zero').ok, false);
    assert.equal(gr.ok, false);
  }

  // 3) settle evaluate throws -> step ok=false, assertions errors include ok=false step.
  {
    const stepIdx = 3;
    const { browser } = createFakeBrowser(boxheadConfig({
      config: { onEvaluate: ({ name, index }) => {
        if (name === 'settleWaitInPage' && index === stepIdx) throw new Error('settle boom');
        return undefined;
      } },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    const failedStep = gr.steps.find((s) => s.settleError);
    assert.ok(failedStep, 'a step recorded settleError');
    assert.equal(failedStep.ok, false);
    assert.match(failedStep.settleError, /settle boom/);
    assert.equal(findCheck(gr, 'steps-executed').ok, false);
    assert.equal(gr.ok, false);
  }

  // 4) seek failure -> step ok=false fail closed.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      config: { onEvaluate: ({ name, index }) => {
        if (name === 'seekInfiniteInPage' && index === 2) throw new Error('seek boom');
        return undefined;
      } },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    const failedStep = gr.steps.find((s) => s.seekError);
    assert.ok(failedStep);
    assert.equal(failedStep.ok, false);
    assert.match(failedStep.seekError, /seek boom/);
    assert.equal(gr.ok, false);
  }

  // 5) screenshot failure -> screenshots check red, assertions can stay green, overall ok=false.
  {
    const { browser } = createFakeBrowser(boxheadConfig({ config: { screenshotError: 'shot boom' } }));
    const fakeOut = fs.mkdtempSync(path.join(os.tmpdir(), 'm358-shot-'));
    try {
      const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], outDir: fakeOut, screenshots: true });
      const gr = result.results.boxhead;
      const shotsCheck = findCheck(gr, 'screenshots');
      assert.equal(shotsCheck.ok, false);
      assert.match(shotsCheck.detail, /shot boom/);
      assert.equal(findCheck(gr, 'assertions').ok, true, 'assertions themselves can pass while diagnostics are incomplete');
      assert.equal(gr.ok, false, 'screenshot failure still fails the game');
      assert.equal(result.ok, false);
    } finally {
      fs.rmSync(fakeOut, { recursive: true, force: true });
    }
  }
});

test('M358 teeth: driver flow errors (newContext/goto/evaluate exceptions) fail closed and close context in finally', async (t) => {
  const outDir = tmpDir(t, 'm358-flow-');
  // 1) newContext throws -> overall driver-error, assertions evaluated over empty steps (all false).
  {
    const { browser, state } = createFakeBrowser(boxheadConfig({ config: { newContextError: 'context boom' } }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], outDir });
    assert.equal(result.status, 'driver-error');
    assert.equal(result.ok, false);
    assert.match(result.reason, /context boom/);
    const gr = result.results.boxhead;
    assert.equal(gr.status, 'driver-error');
    assert.match(gr.flowError, /context boom/);
    assert.equal(gr.steps.length, 0);
    assert.equal(gr.assertions.ok, false);
    assert.equal(gr.assertions.passed, 1, 'only page-errors-zero passes (empty pageErrors array is a measured zero)');
    assert.equal(gr.assertions.failed, gr.assertions.total - 1);
    assert.equal(findCheck(gr, 'flow').ok, false);
    assert.equal(findCheck(gr, 'steps-executed').ok, false);
    assert.equal(state.contexts.length, 0);
    assert.equal(result.cleanup.contextsOpened, 0);
  }

  // 2) goto throws -> context closed, flow check false, assertions fail closed, report still written.
  {
    const { browser, state } = createFakeBrowser(boxheadConfig({ config: { gotoError: 'goto kaboom' } }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], outDir });
    assert.equal(result.status, 'driver-error');
    assert.equal(result.ok, false);
    const gr = result.results.boxhead;
    assert.match(gr.flowError, /goto kaboom/);
    assert.equal(state.contexts.length, 1);
    assert.equal(state.contexts[0].closed, true);
    assert.equal(gr.cleanup.contextClosed, true);
    assert.equal(result.cleanup.contextsOpened, 1);
    assert.equal(result.cleanup.contextsClosed, 1);
    assert.equal(result.cleanup.contextsClosedAll, true);
    assert.equal(findCheck(gr, 'flow').ok, false);
    assert.equal(gr.assertions.ok, false);
    assert.ok(gr.steps.length === 0);
    assert.ok(fs.existsSync(gr.diagnosticsPath));
    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'formal-trajectories-smoke.json'), 'utf8'));
    assert.equal(report.status, 'driver-error');
    assert.equal(report.ok, false);
  }

  // 3) snapshot evaluate throws -> step ok=false + snapshotError, not a driver flow error.
  {
    const { browser } = createFakeBrowser(boxheadConfig({
      config: { onEvaluate: ({ name, index }) => {
        if (name === 'formalSmokeSnapshotInPage' && index === 5) throw new Error('snapshot evaluate boom');
        return undefined;
      } },
    }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.status, 'completed');
    assert.equal(gr.steps[5].ok, false);
    assert.match(gr.steps[5].snapshotError, /snapshot evaluate boom/);
    assert.equal(findCheck(gr, 'snapshot-probes').ok, false);
    assert.equal(gr.ok, false);
  }

  // 4) ready waitForSelector failure is recorded honestly in environment/ready (not fabricated ok).
  {
    const { browser } = createFakeBrowser(boxheadConfig({ config: { readySelectorError: { selector: '#scr-title', message: 'ready timeout boom' } } }));
    const result = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
    const gr = result.results.boxhead;
    assert.equal(gr.environment.ready.ok, false);
    assert.match(gr.environment.ready.error, /ready timeout boom/);
  }
});

// ---------------------------------------------------------------------------
// 6) Slot protocol: acquire via wx, rename release, refusals, no chrome.lock
// ---------------------------------------------------------------------------

test('M358 teeth: slot lease acquires one atomic slot, releases by rename in finally, never creates chrome.lock', async (t) => {
  const teamDir = makeTeamDir(t);
  const slotsDir = path.join(teamDir, '.team', 'slots');
  const lockPath = path.join(teamDir, '.team', 'chrome.lock');
  {
    const { browser, state } = createFakeBrowser(boxheadConfig());
    const result = await runFormalTrajectoriesSmoke({
      browser,
      games: ['boxhead'],
      slot: { teamDir, owner: 'w-m358', task: 'unit', pid: 4242 },
      now: () => 7777,
      writeOutputs: false,
      screenshots: false,
    });
    assert.equal(result.ok, true, JSON.stringify(result.results.boxhead && result.results.boxhead.checks.filter((c) => !c.ok)));
    assert.equal(result.slot.status, 'acquired');
    assert.equal(result.slot.ok, true);
    assert.equal(result.slot.chromeLockHeld, false);
    assert.equal(result.slot.released, true);
    assert.equal(result.slot.releaseOk, true);
    assert.equal(result.slot.lockExistsAfterRelease, false);
    assert.match(result.slot.releasedTo, /^released-slot-w-m358-unit-4242-7777/);
    assert.equal(result.cleanup.slotReleased, true);
    assert.equal(state.contexts[0].closed, true);
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    const releasedName = fs.readdirSync(slotsDir).find((n) => n.startsWith('released-slot-w-m358-unit-4242-7777'));
    assert.ok(releasedName, 'released slot kept via rename (never deleted)');
    assert.match(fs.readFileSync(path.join(slotsDir, releasedName), 'utf8'), /owner=w-m358\ntask=unit\npid=4242\nstart=/);
    assert.equal(fs.existsSync(lockPath), false, 'slot lease never creates chrome.lock');
  }
  // Atomic non-clobber: pre-existing same-name slot is left untouched, acquire suffixes.
  {
    const { browser } = createFakeBrowser(boxheadConfig());
    fs.writeFileSync(path.join(slotsDir, 'slot-w-m358-unit-4242.lock'), 'owner=other\ntask=other\npid=1\nstart=x\n', 'utf8');
    const result = await runFormalTrajectoriesSmoke({
      browser,
      games: ['boxhead'],
      teamDir,
      slotOwner: 'w-m358',
      slotTask: 'unit',
      slotPid: 4242,
      now: () => 8888,
      writeOutputs: false,
      screenshots: false,
    });
    assert.equal(result.ok, true);
    assert.match(result.slot.slotFile, /^slot-w-m358-unit-4242-1\.lock$/);
    assert.equal(fs.readFileSync(path.join(slotsDir, 'slot-w-m358-unit-4242.lock'), 'utf8'), 'owner=other\ntask=other\npid=1\nstart=x\n');
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, ['slot-w-m358-unit-4242.lock']);
    fs.renameSync(path.join(slotsDir, 'slot-w-m358-unit-4242.lock'), path.join(slotsDir, 'released-slot-other.lock'));
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
  }
});

test('M358 teeth: slot refusals (chrome.lock / 2 active / owner-held) fail closed to not-run and never launch', async (t) => {
  const teamDir = makeTeamDir(t);
  const slotsDir = path.join(teamDir, '.team', 'slots');
  const lockPath = path.join(teamDir, '.team', 'chrome.lock');
  const { browser, state } = createFakeBrowser(boxheadConfig());

  // chrome.lock present -> refuse, create nothing, leave lock untouched.
  fs.writeFileSync(lockPath, 'owner=timing; task=window; quiet=1', 'utf8');
  let result = await runFormalTrajectoriesSmoke({
    browser, games: ['boxhead'], slot: { teamDir, owner: 'w-m358', task: 'blocked', pid: 5001 }, writeOutputs: false, screenshots: false,
  });
  assert.equal(result.status, 'not-run');
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'slot');
  assert.match(result.reason, /chrome\.lock present/);
  assert.equal(result.slot.status, 'unavailable');
  assert.equal(result.slot.chromeLockHeld, false);
  assert.equal(state.newContextCalls.length, 0, 'no context/browser work when slot unavailable');
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'owner=timing; task=window; quiet=1');
  assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
  assert.deepEqual(result.results, {});
  fs.renameSync(lockPath, path.join(teamDir, '.team', 'chrome.lock.released-test-1'));

  // 2 active other-owner slots -> refuse, leave existing files untouched.
  fs.writeFileSync(path.join(slotsDir, 'slot-a.lock'), 'owner=other-a\npid=1\n', 'utf8');
  fs.writeFileSync(path.join(slotsDir, 'slot-b.lock'), 'owner=other-b\npid=2\n', 'utf8');
  result = await runFormalTrajectoriesSmoke({
    browser, games: ['boxhead'], slot: { teamDir, owner: 'w-m358', task: 'blocked2', pid: 5002 }, writeOutputs: false, screenshots: false,
  });
  assert.equal(result.status, 'not-run');
  assert.equal(result.stage, 'slot');
  assert.match(result.reason, /active slots = 2/);
  assert.equal(state.newContextCalls.length, 0);
  assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, ['slot-a.lock', 'slot-b.lock']);
  fs.renameSync(path.join(slotsDir, 'slot-a.lock'), path.join(slotsDir, 'released-slot-a.lock'));
  fs.renameSync(path.join(slotsDir, 'slot-b.lock'), path.join(slotsDir, 'released-slot-b.lock'));

  // same owner already holds an active slot -> refused.
  fs.writeFileSync(path.join(slotsDir, 'slot-w-m358-old.lock'), 'owner=w-m358\ntask=old\npid=9\n', 'utf8');
  result = await runFormalTrajectoriesSmoke({
    browser, games: ['boxhead'], slot: { teamDir, owner: 'w-m358', task: 'blocked3', pid: 5003 }, writeOutputs: false, screenshots: false,
  });
  assert.equal(result.status, 'not-run');
  assert.equal(result.stage, 'slot');
  assert.match(result.reason, /already holds an active slot/);
  assert.equal(state.newContextCalls.length, 0);
  assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, ['slot-w-m358-old.lock']);
  fs.renameSync(path.join(slotsDir, 'slot-w-m358-old.lock'), path.join(slotsDir, 'released-slot-w-m358-old.lock'));
});

test('M358 teeth: launched browser + error paths close context/browser in finally and release slot by rename', async (t) => {
  const teamDir = makeTeamDir(t);
  const slotsDir = path.join(teamDir, '.team', 'slots');
  const lockPath = path.join(teamDir, '.team', 'chrome.lock');

  // 1) launched success: context closed then browser closed, slot renamed.
  {
    const { browser, state } = createFakeBrowser(boxheadConfig());
    const launchLog = [];
    const result = await runFormalTrajectoriesSmoke({
      chromium: createFakeChromium(browser, launchLog),
      chromePath: 'C:/fake/chrome.exe',
      games: ['boxhead'],
      slot: { teamDir, owner: 'w-m358', task: 'launch-ok', pid: 6001 },
      now: () => 10001,
      writeOutputs: false,
      screenshots: false,
    });
    assert.equal(result.ok, true, JSON.stringify(result.results.boxhead && result.results.boxhead.checks.filter((c) => !c.ok)));
    assert.equal(result.driver, 'injected');
    assert.equal(launchLog.length, 1);
    assert.equal(launchLog[0].executablePath, 'C:/fake/chrome.exe');
    assert.equal(launchLog[0].headless, true);
    assert.deepEqual(launchLog[0].args, ['--no-sandbox']);
    assert.deepEqual(state.closedEvents, ['context.close', 'browser.close']);
    assert.equal(state.closed, true);
    assert.equal(result.cleanup.contextsOpened, 1);
    assert.equal(result.cleanup.contextsClosed, 1);
    assert.equal(result.cleanup.contextsClosedAll, true);
    assert.equal(result.cleanup.browserClosed, true);
    assert.equal(result.cleanup.slotReleased, true);
    assert.equal(result.slot.released, true);
    assert.equal(result.slot.lockExistsAfterRelease, false);
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    assert.ok(fs.readdirSync(slotsDir).some((n) => n.startsWith('released-slot-w-m358-launch-ok-6001-10001')));
    assert.equal(fs.existsSync(lockPath), false);
  }

  // 2) launch failure: not-run stage launch, slot released by rename, nothing opened.
  {
    const launchLog = [];
    const result = await runFormalTrajectoriesSmoke({
      chromium: createFakeChromium(new Error('launch kaboom'), launchLog),
      games: ['boxhead'],
      slot: { teamDir, owner: 'w-m358', task: 'launchfail', pid: 4321 },
      now: () => 9001,
      writeOutputs: false,
      screenshots: false,
    });
    assert.equal(result.status, 'not-run');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'launch');
    assert.match(result.reason, /launch kaboom/);
    assert.equal(launchLog.length, 1);
    assert.equal(result.slot.status, 'acquired');
    assert.equal(result.slot.released, true);
    assert.equal(result.slot.lockExistsAfterRelease, false);
    assert.match(result.slot.releasedTo, /^released-slot-w-m358-launchfail-4321-9001/);
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    assert.ok(fs.readdirSync(slotsDir).some((n) => n.startsWith('released-slot-w-m358-launchfail-4321-9001')));
  }

  // 3) goto throws with launched browser: finally closes context + browser + releases slot.
  {
    const { browser, state } = createFakeBrowser(boxheadConfig({ config: { gotoError: 'goto boom' } }));
    const result = await runFormalTrajectoriesSmoke({
      chromium: createFakeChromium(browser),
      games: ['boxhead'],
      slot: { teamDir, owner: 'w-m358', task: 'err-launch', pid: 6003 },
      now: () => 10003,
      writeOutputs: false,
      screenshots: false,
    });
    assert.equal(result.status, 'driver-error');
    assert.equal(result.ok, false);
    assert.match(result.reason, /goto boom/);
    assert.deepEqual(state.closedEvents, ['context.close', 'browser.close']);
    assert.equal(result.cleanup.contextsOpened, 1);
    assert.equal(result.cleanup.contextsClosed, 1);
    assert.equal(result.cleanup.browserClosed, true);
    assert.equal(result.slot.released, true);
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    assert.ok(fs.readdirSync(slotsDir).some((n) => n.startsWith('released-slot-w-m358-err-launch-6003-10003')));
  }

  // 4) close errors are recorded without masking the rest of cleanup / slot release.
  {
    const { browser } = createFakeBrowser(boxheadConfig({ config: { contextCloseError: 'context close boom', browserCloseError: 'browser close boom' } }));
    const result = await runFormalTrajectoriesSmoke({
      chromium: createFakeChromium(browser),
      games: ['boxhead'],
      slot: { teamDir, owner: 'w-m358', task: 'err-close', pid: 6004 },
      now: () => 10004,
      writeOutputs: false,
      screenshots: false,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.results.boxhead.status, 'completed');
    assert.equal(result.results.boxhead.cleanup.contextClosed, false);
    assert.match(result.results.boxhead.cleanup.contextCloseError, /context close boom/);
    assert.equal(result.cleanup.browserClosed, false);
    assert.match(result.cleanup.browserCloseError, /browser close boom/);
    assert.match(result.cleanup.contextCloseErrors.join(','), /context close boom/);
    assert.equal(result.cleanup.slotReleased, true, 'slot still released even if close threw');
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    assert.ok(fs.readdirSync(slotsDir).some((n) => n.startsWith('released-slot-w-m358-err-close-6004-10004')));
  }
});

// ---------------------------------------------------------------------------
// 7) Lazy Playwright resolution / unavailable browser / fail-closed not-run
// ---------------------------------------------------------------------------

test('M358 teeth: unavailable browser fails closed to not-run without leasing a slot or launching anything', async (t) => {
  const missingRoot = path.join(tmpDir(t, 'm358-missing-'), 'no-such-typora-root');

  // explicit missing root is authoritative for the resolver (no fallthrough).
  const resolved = resolveFormalSmokePlaywright({ typoraRoot: missingRoot });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.chromium, null);
  assert.equal(resolved.tried.length, 1);
  assert.equal(resolved.tried[0].includes('no-such-typora-root'), true);

  // realBrowser request with an unresolvable driver -> not-run, no slot touched.
  const notRun = await runFormalTrajectoriesSmoke({
    realBrowser: true, games: ['boxhead'], env: { AUDIT_TYPORA_ROOT: missingRoot }, writeOutputs: false,
  });
  assert.equal(notRun.status, 'not-run');
  assert.equal(notRun.ok, false);
  assert.equal(notRun.stage, 'browser');
  assert.equal(notRun.requested, true);
  assert.match(notRun.reason, /browser driver unavailable/);
  assert.equal(notRun.slot.status, 'not-acquired');
  assert.equal(notRun.cleanup.contextsOpened, 0);
  assert.deepEqual(notRun.results, {});

  // loadChromium injection throwing / unavailable / bogus chromium -> not-run.
  const loadThrows = await runFormalTrajectoriesSmoke({
    realBrowser: true, games: ['boxhead'], writeOutputs: false,
    loadChromium: async () => { throw new Error('loader boom'); },
  });
  assert.equal(loadThrows.status, 'not-run');
  assert.match(loadThrows.reason, /loader boom/);
  assert.equal(loadThrows.slot.status, 'skipped-injected-driver');

  const loadMissing = await runFormalTrajectoriesSmoke({
    realBrowser: true, games: ['boxhead'], writeOutputs: false,
    loadChromium: async () => ({ ok: false, reason: 'custom browser unavailable' }),
  });
  assert.equal(loadMissing.status, 'not-run');
  assert.match(loadMissing.reason, /custom browser unavailable/);

  const loadBogus = await runFormalTrajectoriesSmoke({
    realBrowser: true, games: ['boxhead'], writeOutputs: false,
    loadChromium: async () => ({ ok: true, chromium: {}, info: null }),
  });
  assert.equal(loadBogus.status, 'not-run');
  assert.match(loadBogus.reason, /no chromium\.launch/);

  // launchBrowser injection throwing -> not-run stage launch.
  const launchThrows = await runFormalTrajectoriesSmoke({
    realBrowser: true, games: ['boxhead'], writeOutputs: false,
    launchBrowser: async () => { throw new Error('launchBrowser boom'); },
  });
  assert.equal(launchThrows.status, 'not-run');
  assert.equal(launchThrows.stage, 'launch');
  assert.match(launchThrows.reason, /launchBrowser boom/);
});

test('M358 teeth: driver rejects malformed injected drivers loudly (TypeError) and never requested is not-run', async () => {
  await assert.rejects(() => runFormalTrajectoriesSmoke({ browser: {} }), TypeError);
  await assert.rejects(() => runFormalTrajectoriesSmoke({ chromium: {} }), TypeError);
  for (const input of [{}, null, undefined, { games: ['boxhead'] }]) {
    const res = await runFormalTrajectoriesSmoke(input);
    assert.equal(res.status, 'not-run');
    assert.equal(res.ok, false);
    assert.equal(res.requested, false);
    assert.match(res.reason, /browser arm not requested/);
    assert.equal(res.slot.status, 'not-acquired');
    assert.deepEqual(res.results, {});
  }
});

// ---------------------------------------------------------------------------
// 8) Return-copy discipline (snapshots not shared with page objects)
// ---------------------------------------------------------------------------

test('M358 teeth: driver result is a snapshot — mutating it cannot corrupt captured page data or later runs', async () => {
  const sharedSnapshot = {
    version: 'm2-snapshot/1',
    probes: clone(BOXHEAD_PROBES['title-stable']),
    screens: { '#hud': { hidden: false, childCount: 3 } },
    url: 'http://127.0.0.1:0/boxhead/game.html',
  };
  const sharedReadback = boxheadReadback({});
  const sharedSeed = makeSeedReadback(0);
  const { browser, state } = createFakeBrowser(boxheadConfig({
    config: {
      snapshotFor: (index, arg, page, s) => (index === 0 ? sharedSnapshot : s.config.__baseSnapshot(index, arg, page)),
      domReadbackFor: (index, arg, page, s) => (index === 0 ? sharedReadback : s.config.__baseReadback(index, arg, page)),
      seedReadbackFor: () => sharedSeed,
    },
  }));
  const baseFixture = boxheadFixture();
  state.config.__baseSnapshot = (index) => ({
    version: 'm2-snapshot/1',
    probes: clone(BOXHEAD_PROBES[baseFixture.stepNames[index]] || {
      titleState: { boxTitleActive: true, mainMenuButtons: 6 },
      hudState: { inGame: false, hudVisible: false },
    }),
    screens: {},
    url: 'http://127.0.0.1:0/boxhead/game.html',
  });
  state.config.__baseReadback = (index) => baseFixture.domReadbackFor(index);
  const first = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
  assert.equal(first.ok, true, JSON.stringify(first.results.boxhead && first.results.boxhead.checks.filter((c) => !c.ok)));
  assert.equal(sharedSnapshot.probes.titleState.mainMenuButtons, 6);
  assert.equal(sharedReadback.version, M2_FORMAL_DOM_READBACK_VERSION);
  assert.equal(sharedSeed.draws, 0);

  // Mutate the returned result deeply; page objects must stay untouched.
  first.results.boxhead.steps[0].ok = false;
  first.results.boxhead.steps[0].durationMs = 999999;
  first.results.boxhead.travelDiagnostics.measured.tampered = true;
  first.results.boxhead.travelDiagnostics.assertions['cr-deck-travel-touch'] = { measured: true };
  first.results.boxhead.seedReadback.state = 1;
  first.cleanup.contextsOpened = 0;
  first.slot.status = 'tampered';
  assert.equal(sharedSnapshot.probes.titleState.mainMenuButtons, 6, 'page snapshot object was deep-copied');
  assert.equal(sharedSeed.state, M2_FORMAL_SEED, 'page seed readback object was deep-copied');
  assert.equal(Object.isFrozen(first.results.boxhead.assertions), true, 'assertions result is frozen');

  const second = await runFormalTrajectoriesSmoke({ browser, games: ['boxhead'], writeOutputs: false, screenshots: false });
  assert.equal(second.ok, true);
  assert.equal(second.results.boxhead.steps[0].ok, true);
  assert.equal(second.results.boxhead.checks.every((c) => c.ok === true), true);
  assert.equal(second.cleanup.contextsOpened, 1);
  assert.equal(second.slot.status, 'skipped-injected-driver');
  assert.equal(Object.prototype.hasOwnProperty.call(second.results.boxhead.travelDiagnostics.measured, 'tampered'), false);
  assert.equal(second.results.boxhead.seedReadback.state, M2_FORMAL_SEED);
});

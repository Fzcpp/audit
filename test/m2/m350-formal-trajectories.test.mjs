// M350: M2 formal P0 trajectory suite tests (pure Node, no browser, no writes).
//
// 未在真实浏览器运行验证：本文件全部为纯 Node 结构校验、VM 内 seed/DOM
// readback 夹具与合成 runResult 断言评估；没有启动 Chrome/Playwright，没有占
// .team slot/lock，没有写 reports/。真实 Chrome smoke 的下一步见模块常量
// M2_FORMAL_BROWSER_VERIFICATION.nextStep（注入 seedInitScriptSource，运行
// getFormalSteps，每步采集 collectFormalDomReadbackInPage + 回读，交
// evaluateFormalAssertions 判定）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_TRAJECTORY_SCHEMA_VERSION,
  M2_FORMAL_EVALUATION_SCHEMA_VERSION,
  M2_FORMAL_ADAPTER_SCHEMA_VERSION,
  M2_FORMAL_DOM_READBACK_VERSION,
  M2_FORMAL_SEED,
  M2_FORMAL_SEED_ALGORITHM,
  M2_FORMAL_SEED_READBACK_GLOBAL,
  M2_FORMAL_SEED_SPEC,
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_TRAJECTORY_IDS,
  M2_FORMAL_STEP_ACTIONS,
  M2_FORMAL_STEP_KEYS,
  M2_FORMAL_ASSERTION_KINDS,
  M2_FORMAL_CHECK_OPS,
  M2_FORMAL_REQUIRED_ASSERTION_KINDS,
  M2_FORMAL_TRAVEL_RATIO_RANGE,
  M2_FORMAL_TRAVEL_ALLOWED_DOCS_RANGE,
  M2_FORMAL_MIN_TOUCH_TRAVEL_PX,
  M2_FORMAL_JS_SCROLL_TOLERANCE_PX,
  M2_FORMAL_READBACK_ROOTS,
  CLASH_FORMAL_TRAJECTORY,
  BOXHEAD_FORMAL_TRAJECTORY,
  FORMAL_TRAJECTORIES,
  CLASH_JS_SCROLL_PLAN,
  CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED,
  CLASH_TOUCH_TRAVEL_ASSERTION,
  CLASH_JS_TRAVEL_ASSERTION,
  FORMAL_DOM_READBACK_SPECS,
  BOXHEAD_CANVAS_QUALITY_SCALES,
  BOXHEAD_STAGE_LOCK_SELECTOR,
  M2_FORMAL_ONLY_DOM_HELPERS,
  M2_FORMAL_BROWSER_VERIFICATION,
  lcgNext,
  seedInitScriptSource,
  expectedSeedReadback,
  verifySeedReadback,
  readSeedReadbackInPage,
  getFormalTrajectory,
  getFormalSteps,
  getFormalAssertions,
  getFormalTravelAssertions,
  evaluateTravelAssertion,
  validateFormalTrajectory,
  assertFormalTrajectorySuite,
  toConsumerGameSpec,
  getRunnerCompatibility,
  toFormalConsumerAdapter,
  evaluateFormalAssertions,
} from '../../tools/m2/formal-trajectories.mjs';
import {
  M2_GAMES,
  M2_VIEWPORT,
  GAME_ENTRY,
  GAME_STEPS,
  getGameProbes,
  assertValidSteps,
} from '../../tools/m2/trajectories.mjs';
import { M2_FORMAL_PREFERRED_GAMES as SCHEMA_PREFERRED_GAMES } from '../../tools/m2/formal-gate-schema.mjs';
import { resolveGamesRoot } from '../../tools/m2/run-m2-dual.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const MODULE_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'formal-trajectories.mjs');
const MODULE_SRC = fs.readFileSync(MODULE_PATH, 'utf8');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function stepRecord(runResult, name) {
  const rec = runResult.steps.find((s) => s.name === name);
  assert.ok(rec, `fixture missing step ${name}`);
  return rec;
}

function findAssertion(traj, id) {
  return traj.assertions.find((a) => a.id === id);
}

function runSeedScript(seed = M2_FORMAL_SEED) {
  const sandbox = { Math: { random: () => 0.5, imul: Math.imul } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(seedInitScriptSource(seed), sandbox);
  return sandbox;
}

function readSeedInSandbox(sandbox) {
  return vm.runInContext(`(${String(readSeedReadbackInPage)})()`, sandbox);
}

function hostSeedReadback() {
  return JSON.parse(JSON.stringify(runSeedScript(M2_FORMAL_SEED).__auditM2SeedReadback.read()));
}

// ---------------------------------------------------------------------------
// Synthetic runResult fixtures (NOT measured evidence; shapes mirror the
// snapshot.mjs probes + collectFormalDomReadbackInPage output declared in the
// module). They exercise evaluator logic only.
// ---------------------------------------------------------------------------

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

function clashPassingRunResult() {
  return {
    steps: getFormalSteps('clash-royale').map((s) => ({
      name: s.name,
      ok: true,
      snapshot: {
        probes: clone(CLASH_PROBES[s.name] || {
          deckState: { deckVisible: false, titleHidden: false },
          battleState: { battleVisible: false, pauseModalHidden: true },
        }),
      },
    })),
    seedReadback: hostSeedReadback(),
    travel: {
      'cr-deck-travel-touch': { nativeTravelPx: 700, auditTravelPx: 690 },
      'cr-deck-travel-js': { positions: [...CLASH_JS_SCROLL_PLAN.positions] },
    },
    pageErrors: [],
  };
}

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
  const openModals = modalId ? [{
    id: modalId,
    className: 'modal',
    visible: true,
    sheet,
  }] : [];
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
  'aim-move': {
    hudState: { inGame: true, hudVisible: true, slots: 10, pauseHidden: true },
  },
  'pause-ready': {
    pauseState: { pauseVisible: true, menuOpen: true },
    hudState: { pauseHidden: false, inGame: true, hudVisible: true },
  },
  'resume-game': {
    pauseState: { pauseVisible: false, menuOpen: false },
    hudState: { pauseHidden: true, inGame: true },
  },
  'pause-again': {
    pauseState: { pauseVisible: true },
    hudState: { pauseHidden: false },
  },
  'confirm-ready': {
    modalState: { boxConfirm: true },
    pauseState: { pauseVisible: true },
  },
  'title-again': {
    hudState: { inGame: false, hudVisible: false, loading: false },
    titleState: { boxTitleActive: true, mainMenuButtons: 6 },
    lobbyState: { playActive: false },
    pauseState: { pauseVisible: false, menuOpen: true },
    modalState: { boxConfirm: false, boxHelp: false },
  },
};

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

function boxheadPassingRunResult() {
  return {
    steps: getFormalSteps('boxhead').map((s) => ({
      name: s.name,
      ok: true,
      snapshot: {
        probes: clone(BOXHEAD_PROBES[s.name] || {
          titleState: { boxTitleActive: true, mainMenuButtons: 6 },
          hudState: { inGame: false, hudVisible: false },
        }),
      },
      domReadback: BOXHEAD_READBACKS[s.name] ? clone(BOXHEAD_READBACKS[s.name]) : undefined,
    })),
    seedReadback: hostSeedReadback(),
    pageErrors: [],
  };
}

// ---------------------------------------------------------------------------
// 1) Module purity / suite self-check / structure
// ---------------------------------------------------------------------------

test('M350: module is pure LF, no node: imports / fs / process / playwright, and browser verification is declared not performed', () => {
  assert.equal(MODULE_SRC.includes('\r'), false, 'module must be pure LF');
  assert.equal(/\bfrom\s+['"]node:/.test(MODULE_SRC), false, 'no node: imports in runtime module');
  assert.equal(/import\s*\(\s*['"]node:/.test(MODULE_SRC), false, 'no dynamic node: imports');
  assert.equal(/\brequire\s*\(/.test(MODULE_SRC), false, 'no require()');
  assert.equal(/\bprocess\./.test(MODULE_SRC), false, 'no process access');
  assert.equal(/['"]playwright[^'"]*['"]/.test(MODULE_SRC), false, 'no playwright module reference');
  assert.equal(/writeFileSync|mkdirSync|appendFileSync/.test(MODULE_SRC), false, 'no file writes');
  assert.equal(M2_FORMAL_BROWSER_VERIFICATION.performed, false);
  assert.match(M2_FORMAL_BROWSER_VERIFICATION.caliber, /pure Node/);
  assert.match(M2_FORMAL_BROWSER_VERIFICATION.nextStep, /真实 Chrome smoke/);
  assert.match(M2_FORMAL_BROWSER_VERIFICATION.nextStepDetail, /collectFormalDomReadbackInPage/);
});

test('M350: formal trajectories cover both preferred games and self-check passes', () => {
  assert.deepEqual([...M2_FORMAL_PREFERRED_GAMES], ['clash-royale', 'boxhead']);
  assert.deepEqual([...M2_FORMAL_PREFERRED_GAMES], [...SCHEMA_PREFERRED_GAMES], 'must match formal-gate-schema preferred games');
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    assert.ok(M2_GAMES.includes(id));
    assert.equal(GAME_ENTRY[id], 'game.html');
  }
  assert.equal(M2_FORMAL_SEED, 1592594996);
  assert.equal(M2_FORMAL_TRAJECTORY_IDS['clash-royale'], 'cr-60s-full-flow');
  assert.equal(M2_FORMAL_TRAJECTORY_IDS.boxhead, 'boxhead-menu-and-hud');
  assert.deepEqual(Object.keys(FORMAL_TRAJECTORIES), [...M2_FORMAL_PREFERRED_GAMES]);
  assert.deepEqual([...CLASH_FORMAL_TRAJECTORY.steps.map((s) => s.name)], [
    'title-stable', 'open-deck', 'deck-ready', 'filter-spell', 'filter-all', 'hover-card',
    'back-to-title', 'title-ready', 'reopen-deck', 'deck-again-ready', 'start-battle',
    'battle-ready', 'battle-countdown-wait', 'select-card', 'clear-selection',
    'pause-battle', 'resume-battle', 'pause-again', 'quit-to-title', 'title-again',
    'open-deck-steady', 'steady-deck-ready',
  ]);
  assert.equal(CLASH_FORMAL_TRAJECTORY.id, 'cr-60s-full-flow');
  assert.equal(BOXHEAD_FORMAL_TRAJECTORY.id, 'boxhead-menu-and-hud');
  assert.equal(CLASH_FORMAL_TRAJECTORY.seed, 1592594996);
  assert.equal(BOXHEAD_FORMAL_TRAJECTORY.seed, 1592594996);
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const traj = getFormalTrajectory(id);
    assert.equal(traj.schemaVersion, M2_FORMAL_TRAJECTORY_SCHEMA_VERSION);
    assert.equal(traj.gameId, id);
    assert.equal(traj.id, M2_FORMAL_TRAJECTORY_IDS[id]);
    assert.deepEqual({ width: traj.viewport.width, height: traj.viewport.height, deviceScaleFactor: traj.viewport.deviceScaleFactor }, {
      width: M2_VIEWPORT.width, height: M2_VIEWPORT.height, deviceScaleFactor: M2_VIEWPORT.deviceScaleFactor,
    });
    assert.ok(traj.steps.length >= 20, `${id} formal trajectory must be §7-grade, not minimal M310 sized`);
    assert.ok(traj.steps.length > GAME_STEPS[id].length, `${id} formal trajectory must extend M310 base steps`);
    const validation = validateFormalTrajectory(traj);
    assert.equal(validation.ok, true, `${id}: ${JSON.stringify(validation.errors)}`);
  }
  const summary = assertFormalTrajectorySuite();
  assert.equal(summary.ok, true);
  assert.equal(summary.seed, 1592594996);
  assert.equal(summary.browserVerified, false);
  assert.deepEqual(summary.stepCounts, { 'clash-royale': 22, boxhead: 36 });
  assert.ok(summary.assertionCounts['clash-royale'] >= 17);
  assert.ok(summary.assertionCounts.boxhead >= 18);
  assert.equal(Object.isFrozen(summary), true);
});

test('M350: trajectories and assertions are deeply frozen and JSON-round-trippable without drift', () => {
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const traj = getFormalTrajectory(id);
    assert.equal(Object.isFrozen(traj), true);
    assert.equal(Object.isFrozen(traj.steps), true);
    assert.equal(Object.isFrozen(traj.steps[0]), true);
    assert.equal(Object.isFrozen(traj.assertions), true);
    assert.equal(Object.isFrozen(traj.assertions[0]), true);
    assert.equal(Object.isFrozen(traj.segments), true);
    assert.throws(() => { traj.steps[0].selector = '#fake'; }, TypeError);
    assert.throws(() => { traj.assertions[0].id = 'x'; }, TypeError);
    const json = clone(traj);
    assert.deepEqual(validateFormalTrajectory(json).errors, [], `${id} JSON round-trip must validate`);
    assert.deepEqual(getFormalTrajectory(id), traj, 'repeated get returns identical stable data');
  }
  assert.throws(() => { FORMAL_TRAJECTORIES['clash-royale'] = {}; }, TypeError);
  assert.equal(getFormalSteps('clash-royale'), CLASH_FORMAL_TRAJECTORY.steps);
  assert.equal(getFormalAssertions('boxhead'), BOXHEAD_FORMAL_TRAJECTORY.assertions);
  assert.equal(getFormalTravelAssertions('clash-royale').length, 2);
  assert.deepEqual(getFormalTravelAssertions('boxhead'), []);
});

test('M350: every formal step uses only existing trajectories.mjs/M310/M343 consumable actions and passes assertValidSteps', () => {
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const traj = getFormalTrajectory(id);
    assert.equal(assertValidSteps(id, traj.steps), true, `${id} must pass trajectories.mjs assertValidSteps`);
    for (const s of traj.steps) {
      assert.ok(M2_FORMAL_STEP_ACTIONS.includes(s.action), `${id}/${s.name} action ${s.action} must be runner-supported`);
      for (const key of Object.keys(s)) assert.ok(M2_FORMAL_STEP_KEYS.includes(key), `${id}/${s.name} unexpected key ${key}`);
      if (s.action === 'waitMs') assert.ok(Number.isFinite(s.ms) && s.ms > 0 && s.ms <= 5000, `${s.name} ms within worker cap`);
      if (s.action === 'mouseMove') assert.ok(s.x >= 0 && s.x <= 390 && s.y >= 0 && s.y <= 844, `${s.name} coords inside viewport`);
      if (s.action === 'waitFor') assert.ok(s.expect && s.expect.trim().length > 0);
      if (s.action === 'click' || s.action === 'hover') assert.ok(s.selector && s.selector.trim().length > 0);
      assert.ok(traj.segments.some((seg) => seg.id === s.segment && seg.stepNames.includes(s.name)));
    }
  }
  // Structure compatibility with the existing M310 worker action dispatch:
  const workerSrc = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'remote-worker.mjs'), 'utf8');
  const workerActions = new Set([...workerSrc.matchAll(/s\.action === '([A-Za-z]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...workerActions].sort(), [...M2_FORMAL_STEP_ACTIONS].sort(), 'formal action set must equal remote-worker dispatch set');
  assert.ok(workerSrc.includes('unknown action'), 'worker rejects unknown actions (fail-closed)');
  // Every M310-proven selector stays covered by the formal trajectory (superset).
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const formalSelectors = new Set(getFormalSteps(id).flatMap((s) => [s.selector, s.expect].filter(Boolean)));
    const m310Selectors = new Set(GAME_STEPS[id].flatMap((s) => [s.selector, s.expect].filter(Boolean)));
    // boxhead stage-lock: M350/M358 generalizes the M310 tier0 wait
    // `#stage[width="390"]` to the comma-separated adaptive-quality tier set
    // (BOXHEAD_STAGE_LOCK_SELECTOR); the M310 selector must be one of its
    // exact comma-separated alternatives (no fuzzy substring matching).
    const covered = (sel) => formalSelectors.has(sel)
      || [...formalSelectors].some((f) => f.split(',').map((part) => part.trim()).includes(sel));
    for (const sel of m310Selectors) {
      assert.ok(covered(sel), `${id} formal trajectory must keep M310-proven selector ${sel}`);
    }
  }
});

test('M350: segment coverage matches steps exactly and extended-driver segments are disclosed (not dropped)', () => {
  const clash = getFormalTrajectory('clash-royale');
  const bh = getFormalTrajectory('boxhead');
  for (const traj of [clash, bh]) {
    const flattened = traj.segments.flatMap((s) => s.stepNames);
    assert.deepEqual(flattened, traj.steps.map((s) => s.name));
    for (const seg of traj.segments) {
      if (seg.kind === 'extended-driver') {
        assert.deepEqual(seg.stepNames, []);
        assert.ok(seg.driver && seg.driver.length > 0);
        assert.ok(traj.travelAssertions.some((t) => t.id === seg.travelAssertionId));
      } else {
        assert.ok(seg.stepNames.length > 0);
      }
    }
  }
  const ext = clash.segments.filter((s) => s.kind === 'extended-driver');
  assert.deepEqual(ext.map((s) => s.id), ['deck-scroll-touch', 'deck-scroll-js']);
  assert.equal(ext[0].travelAssertionId, 'cr-deck-travel-touch');
  assert.equal(ext[1].travelAssertionId, 'cr-deck-travel-js');
  assert.equal(ext[1].scrollPlanId, 'cr-deck-scroll-js-64');
  assert.deepEqual(bh.segments.filter((s) => s.kind === 'extended-driver'), []);
  const hudSeg = bh.segments.find((s) => s.id === 'in-game-hud');
  assert.equal(hudSeg.timingHook.durationMs, 15000);
  assert.equal(hudSeg.timingHook.anchorStep, 'in-game-ready');
  // six hover mouseMove steps (docs/06 §7.2 6-point mouse.move hover track)
  const hoverMoves = bh.steps.filter((s) => s.action === 'mouseMove' && s.segment === 'help-modal');
  assert.equal(hoverMoves.length, 6);
  for (const s of hoverMoves) assert.ok(s.x >= 0 && s.x <= 390 && s.y >= 0 && s.y <= 844);
});

// ---------------------------------------------------------------------------
// 2) Key §7 assertions present and matched to game/seed/DOM facts
// ---------------------------------------------------------------------------

test('M350: both games declare required §7-grade assertion kinds, probe names are declared, steps exist', () => {
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const traj = getFormalTrajectory(id);
    const kinds = new Set([
      ...traj.assertions.map((a) => a.kind),
      ...traj.travelAssertions.map((a) => a.kind),
    ]);
    for (const required of M2_FORMAL_REQUIRED_ASSERTION_KINDS[id]) {
      assert.ok(kinds.has(required), `${id} missing required assertion kind ${required}`);
    }
    const probes = new Set(getGameProbes(id));
    const stepNames = new Set(traj.steps.map((s) => s.name));
    const ids = new Set();
    for (const a of traj.assertions) {
      assert.ok(M2_FORMAL_ASSERTION_KINDS.includes(a.kind));
      assert.equal(ids.has(a.id), false, `duplicate assertion id ${a.id}`);
      ids.add(a.id);
      assert.ok(a.evidence.length > 0, `${a.id} must cite real DOM evidence`);
      if (a.step !== null) assert.ok(stepNames.has(a.step), `${a.id} references missing step ${a.step}`);
      for (const c of a.probeChecks) {
        assert.ok(probes.has(c.probe), `${a.id} probe ${c.probe} must be one of ${id}'s declared probes`);
        assert.ok(M2_FORMAL_CHECK_OPS.includes(c.op));
      }
      for (const c of a.readbackChecks) {
        assert.ok(M2_FORMAL_READBACK_ROOTS.includes(c.path.split('.')[0]), `${a.id} readback root ${c.path}`);
        assert.ok(M2_FORMAL_CHECK_OPS.includes(c.op));
      }
      if (a.readbackChecks.length) assert.equal(a.requiresReadback, true);
      if (a.requiresReadback) assert.ok(a.readbackChecks.length > 0);
    }
  }
});

test('M350: seed assertion, seed spec and LCG readback are pinned to 1592594996', () => {
  assert.equal(M2_FORMAL_SEED, 1592594996);
  assert.equal(M2_FORMAL_SEED_ALGORITHM, 'lcg-1664525-1013904223');
  assert.equal(M2_FORMAL_SEED_SPEC.seed, 1592594996);
  assert.equal(M2_FORMAL_SEED_SPEC.multiplier, 1664525);
  assert.equal(M2_FORMAL_SEED_SPEC.increment, 1013904223);
  assert.equal(M2_FORMAL_SEED_SPEC.modulus, 4294967296);
  assert.equal(M2_FORMAL_SEED_SPEC.expectedBootPeek, lcgNext(1592594996) / 4294967296);
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const traj = getFormalTrajectory(id);
    const seedAssertions = traj.assertions.filter((a) => a.kind === 'seed-readback');
    assert.equal(seedAssertions.length, 1);
    assert.equal(seedAssertions[0].step, null);
    assert.equal(seedAssertions[0].seedValue, 1592594996);
    assert.equal(traj.seed, 1592594996);
    assert.equal(traj.seedSpec.readbackGlobal, M2_FORMAL_SEED_READBACK_GLOBAL);
  }
});

test('M350: clash key assertions pin deck >=20 cards (baseline 22), battle HUD, pause cycle, steady deck and travel ratios', () => {
  const traj = getFormalTrajectory('clash-royale');
  const deck = findAssertion(traj, 'cr-deck-min-cards');
  assert.equal(deck.step, 'deck-ready');
  assert.equal(deck.baseline, 22);
  assert.equal(deck.selector, '#card-collection > [data-card-id]');
  const count = deck.probeChecks.find((c) => c.probe === 'deckState' && c.path === 'collectionCards');
  assert.ok(count && ['gte', 'gt'].includes(count.op));
  assert.ok(count.value >= 20, 'deck threshold must not be relaxed below 20');
  assert.ok(deck.probeChecks.some((c) => c.path === 'collectionCountText' && c.op === 'eq' && c.value === '22'));
  assert.ok(findAssertion(traj, 'cr-battle-hud').probeChecks.some((c) => c.path === 'handCards' && c.op === 'eq' && c.value === 4));
  assert.ok(findAssertion(traj, 'cr-battle-hud').probeChecks.some((c) => c.path === 'elixirSegments' && c.op === 'eq' && c.value === 10));
  assert.ok(findAssertion(traj, 'cr-select-card').probeChecks.some((c) => c.path === 'selectedCards' && c.op === 'eq' && c.value === 1));
  assert.ok(findAssertion(traj, 'cr-pause-open').probeChecks.some((c) => c.path === 'pauseModalHidden' && c.op === 'eq' && c.value === false));
  assert.ok(findAssertion(traj, 'cr-steady-deck').probeChecks.some((c) => c.path === 'collectionCards' && c.op === 'gte' && c.value === 20));

  // travel assertions
  assert.deepEqual([...M2_FORMAL_TRAVEL_RATIO_RANGE], [0.9, 1.11]);
  assert.deepEqual([...M2_FORMAL_TRAVEL_ALLOWED_DOCS_RANGE], [0.75, 1.35]);
  assert.equal(M2_FORMAL_MIN_TOUCH_TRAVEL_PX, 200);
  assert.equal(M2_FORMAL_JS_SCROLL_TOLERANCE_PX, 0.2);
  assert.equal(CLASH_TOUCH_TRAVEL_ASSERTION.mode, 'touch');
  assert.equal(CLASH_TOUCH_TRAVEL_ASSERTION.minTravelPxPerArm, 200);
  assert.deepEqual([...CLASH_TOUCH_TRAVEL_ASSERTION.ratioRange], [0.9, 1.11]);
  assert.equal(CLASH_TOUCH_TRAVEL_ASSERTION.ratioDenominator, 'native');
  assert.equal(CLASH_JS_TRAVEL_ASSERTION.mode, 'js-scrollTop');
  assert.equal(CLASH_JS_TRAVEL_ASSERTION.tolerancePx, 0.2);
  assert.equal(CLASH_JS_TRAVEL_ASSERTION.count, 64);
  assert.equal(CLASH_JS_TRAVEL_ASSERTION.startScrollTop, 30);
  assert.equal(CLASH_JS_TRAVEL_ASSERTION.endScrollTop, 30);
  assert.equal(CLASH_JS_SCROLL_PLAN.positions.length, 64);
  assert.ok(Math.abs(CLASH_JS_SCROLL_PLAN.positions[0] - 30) < 1e-9);
  assert.ok(Math.abs(CLASH_JS_SCROLL_PLAN.positions[63] - 30) < 1e-9);
  let recomputed = 0;
  for (let i = 1; i < 64; i += 1) {
    const expected = 30 + 1070 * Math.sin((Math.PI * i) / 63);
    assert.ok(Math.abs(CLASH_JS_SCROLL_PLAN.positions[i] - expected) < 1e-9, `position ${i} must follow half-sine table`);
    recomputed += Math.abs(CLASH_JS_SCROLL_PLAN.positions[i] - CLASH_JS_SCROLL_PLAN.positions[i - 1]);
  }
  assert.ok(Math.abs(CLASH_JS_SCROLL_PLAN.expectedTravelPx - recomputed) < 1e-9);
  assert.ok(Math.abs(CLASH_JS_SCROLL_PLAN.expectedTravelPx - 2139.3348494817474) < 1e-6);
  assert.ok(Math.abs(CLASH_JS_SCROLL_PLAN.expectedTravelPx - 2139.34) < 0.01, 'matches docs/08 quoted 2139.34px');
  assert.equal(CLASH_JS_SCROLL_PLAN.tolerancePx, 0.2);
  assert.deepEqual(CLASH_JS_SCROLL_PLAN.settle, { minStableRaf: 3, reassertFrames: 4 });
  // boxhead has no travel segments/assertions
  assert.deepEqual(getFormalTrajectory('boxhead').travelAssertions, []);
});

test('M350: boxhead key assertions pin hasModal (sheet visible + size >0 via readback), HUD visibility, canvas geometry and clean quit', () => {
  const traj = getFormalTrajectory('boxhead');
  const modalAssertions = traj.assertions.filter((a) => a.kind === 'has-modal');
  assert.ok(modalAssertions.length >= 4, 'help/settings/scores/confirm modals must assert hasModal');
  for (const a of modalAssertions) {
    assert.equal(a.requiresReadback, true, `${a.id} must require direct DOM readback`);
    assert.ok(a.readbackChecks.some((c) => c.path === 'modal.hasModal' && c.op === 'eq' && c.value === true));
    assert.ok(a.readbackChecks.some((c) => /^modal\.openModals\.\d+\.sheet\.visible$/.test(c.path) && c.value === true));
    assert.ok(a.readbackChecks.some((c) => /^modal\.openModals\.\d+\.sheet\.rect\.width$/.test(c.path) && c.op === 'gt' && c.value === 0));
    assert.ok(a.readbackChecks.some((c) => /^modal\.openModals\.\d+\.sheet\.rect\.height$/.test(c.path) && c.op === 'gt' && c.value === 0));
    assert.ok(a.probeChecks.some((c) => c.probe === 'modalState'), 'modal probe is also asserted (not bodyLen proxy)');
  }
  const hud = findAssertion(traj, 'bh-in-game-hud');
  assert.equal(hud.step, 'in-game-ready');
  assert.equal(hud.requiresReadback, true);
  assert.ok(hud.probeChecks.some((c) => c.probe === 'hudState' && c.path === 'hudVisible' && c.value === true));
  assert.ok(hud.probeChecks.some((c) => c.probe === 'hudState' && c.path === 'slots' && c.value === 10));
  assert.ok(hud.readbackChecks.some((c) => c.path === 'canvas.backingScaleMatches' && c.op === 'eq' && c.value === true));
  assert.ok(hud.readbackChecks.some((c) => c.path === 'canvas.matchedBackingScale' && c.op === 'between' && c.value[0] === 0.6 && c.value[1] === 1));
  assert.ok(hud.readbackChecks.some((c) => c.path === 'canvas.backingWidth' && c.op === 'between' && c.value[0] === 234 && c.value[1] === 390));
  assert.ok(hud.readbackChecks.some((c) => c.path === 'canvas.backingHeight' && c.op === 'between' && c.value[0] === 175 && c.value[1] === 292));
  assert.ok(hud.readbackChecks.some((c) => c.path === 'canvas.rect.width' && c.op === 'between'));
  assert.ok(hud.readbackChecks.some((c) => c.path === 'canvas.rect.height' && c.op === 'between'));
  assert.ok(hud.readbackChecks.some((c) => c.path === 'hud.missingChildren' && c.op === 'lengthEq' && c.value === 0));
  const quit = findAssertion(traj, 'bh-quit-clean');
  assert.ok(quit.probeChecks.some((c) => c.probe === 'hudState' && c.path === 'hudVisible' && c.value === false));
  assert.ok(quit.probeChecks.some((c) => c.probe === 'titleState' && c.path === 'boxTitleActive' && c.value === true));
  assert.ok(quit.readbackChecks.some((c) => c.path === 'screens.hud.display' && c.value === 'none'));
  assert.ok(quit.readbackChecks.some((c) => c.path === 'rootClasses' && c.op === 'notIncludes' && c.value === 'in-game'));
  const lobby = findAssertion(traj, 'bh-lobby-ready');
  assert.ok(lobby.probeChecks.some((c) => c.path === 'modeButtons' && c.value === 3));
  assert.ok(lobby.probeChecks.some((c) => c.path === 'diffButtons' && c.value === 4));
  assert.ok(lobby.probeChecks.some((c) => c.path === 'p1Chars' && c.value === 4));
  assert.ok(lobby.probeChecks.some((c) => c.path === 'mapCards' && c.value === 18));
});

// ---------------------------------------------------------------------------
// 3) Seed injection + readback (VM execution, no browser)
// ---------------------------------------------------------------------------

test('M350: seed init script installs the page-hooks LCG, readback is non-consuming and verifies end-to-end', () => {
  const sandbox = runSeedScript(M2_FORMAL_SEED);
  const read1 = JSON.parse(JSON.stringify(readSeedInSandbox(sandbox)));
  assert.equal(read1.seed, 1592594996);
  assert.equal(read1.algorithm, 'lcg-1664525-1013904223');
  assert.equal(read1.installed, true);
  assert.equal(read1.mathRandomReplaced, true);
  assert.equal(read1.originalPreserved, true);
  assert.equal(read1.draws, 0);
  assert.equal(read1.state, 1592594996);
  assert.equal(read1.bootFirstPeek, lcgNext(1592594996) / 4294967296);
  assert.equal(read1.peekNext, read1.bootFirstPeek);
  assert.deepEqual(verifySeedReadback(read1), { ok: true, problems: [] });
  // readback itself must not advance the RNG stream
  assert.equal(readSeedInSandbox(sandbox).state, 1592594996);
  assert.equal(readSeedInSandbox(sandbox).draws, 0);
  // page-hooks formula compatibility: first Math.random draw == lcgNext(seed)/2^32
  const first = sandbox.Math.random();
  assert.equal(first, lcgNext(1592594996) / 4294967296);
  const second = sandbox.Math.random();
  const stateAfter2 = lcgNext(lcgNext(1592594996));
  assert.equal(second, stateAfter2 / 4294967296);
  const read2 = JSON.parse(JSON.stringify(readSeedInSandbox(sandbox)));
  assert.equal(read2.draws, 2);
  assert.equal(read2.state, stateAfter2);
  assert.equal(read2.peekNext, lcgNext(stateAfter2) / 4294967296);
  assert.equal(verifySeedReadback(read2).ok, true, 'readback stays valid after draws');
  // expectedSeedReadback matches what the script reports at boot
  const exp = expectedSeedReadback(1592594996);
  assert.equal(exp.bootFirstPeek, read1.bootFirstPeek);
  assert.equal(exp.expectedStateAtBoot, 1592594996);
  assert.equal(M2_FORMAL_SEED_SPEC.expectedBootPeek, exp.bootFirstPeek);
});

test('M350: seed readback verification fails closed on wrong seed, overwritten Math.random, tampered state/peek, missing fields', () => {
  const good = hostSeedReadback();
  assert.equal(verifySeedReadback(good).ok, true);
  assert.equal(verifySeedReadback(null).ok, false);
  assert.equal(verifySeedReadback(undefined).ok, false);
  assert.equal(verifySeedReadback([]).ok, false);
  assert.equal(verifySeedReadback('seed').ok, false);
  const wrongSeed = { ...good, seed: 123 };
  const wrongSeedRes = verifySeedReadback(wrongSeed);
  assert.equal(wrongSeedRes.ok, false);
  assert.ok(wrongSeedRes.problems.some((p) => p.includes('seed=')));
  assert.equal(verifySeedReadback({ ...good, algorithm: 'mulberry32' }).ok, false);
  assert.equal(verifySeedReadback({ ...good, installed: false }).ok, false);
  assert.equal(verifySeedReadback({ ...good, mathRandomReplaced: false }).ok, false);
  assert.equal(verifySeedReadback({ ...good, originalPreserved: false }).ok, false);
  assert.equal(verifySeedReadback({ ...good, bootFirstPeek: 0.5 }).ok, false);
  assert.equal(verifySeedReadback({ ...good, peekNext: 0.5 }).ok, false);
  assert.equal(verifySeedReadback({ ...good, state: -1 }).ok, false);
  assert.equal(verifySeedReadback({ ...good, state: 1.5 }).ok, false);
  assert.equal(verifySeedReadback({ ...good, draws: -1 }).ok, false);
  assert.equal(verifySeedReadback({ ...good, draws: 1 }).ok, false, 'draws=1 with un-advanced state is inconsistent');
  assert.equal(verifySeedReadback({ ...good, draws: 1000001 }).ok, false, 'draws beyond verifiable bound fails closed');
  const advanced = { ...good, draws: 2, state: lcgNext(lcgNext(M2_FORMAL_SEED)) };
  advanced.peekNext = lcgNext(advanced.state) / 4294967296;
  assert.equal(verifySeedReadback(advanced).ok, true, 'state consistent with seed after 2 draws passes');
  // overwriting Math.random after install must fail Readback (game/script clobber)
  const sandbox = runSeedScript(M2_FORMAL_SEED);
  sandbox.Math.random = () => 0.42;
  const clobbered = JSON.parse(JSON.stringify(readSeedInSandbox(sandbox)));
  assert.equal(clobbered.mathRandomReplaced, false);
  assert.equal(verifySeedReadback(clobbered).ok, false);
  // wrong expected seed fails too
  assert.equal(verifySeedReadback(good, expectedSeedReadback(1)).ok, false);
  // readSeedReadbackInPage returns null when hook missing or throwing
  const empty = vm.createContext({});
  assert.equal(vm.runInContext(`(${String(readSeedReadbackInPage)})()`, empty), null);
  const bad = vm.createContext({ __auditM2SeedReadback: { read() { throw new Error('boom'); } } });
  assert.equal(vm.runInContext(`(${String(readSeedReadbackInPage)})()`, bad), null);
});

test('M350: verifySeedReadback validates expected shape, defaults only on undefined, and never throws', () => {
  const good = hostSeedReadback();
  const seed = M2_FORMAL_SEED;
  const advanced = { ...good, draws: 2, state: lcgNext(lcgNext(seed)) };
  advanced.peekNext = lcgNext(advanced.state) / 4294967296;
  assert.equal(verifySeedReadback(advanced).ok, true);
  assert.equal(verifySeedReadback(advanced, undefined).ok, true, 'undefined expected falls back to the default seed spec');
  assert.equal(verifySeedReadback(advanced, expectedSeedReadback(seed)).ok, true);
  // malformed expected specs fail closed with { ok:false, problems } and never throw
  const valid = expectedSeedReadback(seed);
  for (const [label, badExpected] of [
    ['{}', {}],
    ['{seed}', { seed }],
    ['null', null],
    ["'x'", 'x'],
    ['42', 42],
    ['[]', []],
    ['wrong algorithm', { ...valid, algorithm: 'mulberry32' }],
    ['wrong bootFirstPeek', { ...valid, bootFirstPeek: 0.5 }],
    ['wrong expectedStateAtBoot', { ...valid, expectedStateAtBoot: 1 }],
    ['negative seed', { ...valid, seed: -1, expectedStateAtBoot: -1 }],
    ['string seed', { ...valid, seed: String(seed), expectedStateAtBoot: String(seed) }],
    ['NaN bootFirstPeek', { ...valid, bootFirstPeek: NaN }],
  ]) {
    let res;
    assert.doesNotThrow(() => { res = verifySeedReadback(advanced, badExpected); }, `expected=${label} must not throw`);
    assert.equal(res.ok, false, `expected=${label} must fail closed`);
    assert.ok(Array.isArray(res.problems) && res.problems.length > 0, `expected=${label} must report problems`);
    assert.ok(res.problems.every((p) => p.includes('malformed expected seed readback spec')), `expected=${label}: ${JSON.stringify(res.problems)}`);
  }
  // malformed expected is rejected even when actual is also malformed (no throw)
  assert.equal(verifySeedReadback(null, {}).ok, false);
});

test('M350: seed script / LCG input validation and seed fallback mirror page-hooks semantics', () => {
  assert.throws(() => seedInitScriptSource('not-a-number'), RangeError);
  assert.throws(() => seedInitScriptSource(NaN), RangeError);
  assert.throws(() => seedInitScriptSource(Infinity), RangeError);
  assert.throws(() => lcgNext(-1), RangeError);
  assert.throws(() => lcgNext(1.5), RangeError);
  assert.throws(() => lcgNext(4294967296), RangeError);
  assert.throws(() => lcgNext('1'), RangeError);
  // seed 0 falls back to the default seed, exactly like page-hooks `>>> 0 || 1592594996`
  const zeroSandbox = runSeedScript(0);
  assert.equal(JSON.parse(JSON.stringify(readSeedInSandbox(zeroSandbox))).seed, 1592594996, 'seed 0 must fall back to default (page-hooks semantics)');
  assert.ok(seedInitScriptSource().includes('1592594996'));
  assert.ok(seedInitScriptSource(M2_FORMAL_SEED).includes(M2_FORMAL_SEED_READBACK_GLOBAL));
  // readSeedReadbackInPage must be standalone-serializable (no module-scope references)
  new vm.Script(`(${String(readSeedReadbackInPage)})`);
  assert.equal(/M2_FORMAL_/.test(String(readSeedReadbackInPage)), false, 'no module constants captured by serialized helper');
  assert.equal(/require\(|import /.test(String(readSeedReadbackInPage)), false);
});

// ---------------------------------------------------------------------------
// 4) Direct DOM readback helper (VM fake DOM)
// ---------------------------------------------------------------------------

function makeFakeClassList(tokens) {
  const arr = [...tokens];
  return {
    length: arr.length,
    item: (i) => arr[i],
    [Symbol.iterator]: () => arr[Symbol.iterator](),
    toArray: () => arr.slice(),
  };
}

function makeFakeNode(opts = {}) {
  const node = {
    tagName: (opts.tag || 'div').toUpperCase(),
    id: opts.id || '',
    className: opts.className || '',
    hidden: opts.hidden === true,
    textContent: opts.text == null ? '' : String(opts.text),
    rect: opts.rect || { x: 0, y: 0, width: 0, height: 0 },
    computed: opts.computed || { display: 'block', visibility: 'visible' },
    attrs: opts.attrs || {},
    style: opts.style || {},
    childrenBySelector: opts.childrenBySelector || {},
    getBoundingClientRect() { return this.rect; },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    querySelector(sel) {
      return this.childrenBySelector[sel] || null;
    },
  };
  if (opts.width !== undefined) node.width = opts.width;
  if (opts.height !== undefined) node.height = opts.height;
  if (opts.scrollTop !== undefined) node.scrollTop = opts.scrollTop;
  if (opts.scrollHeight !== undefined) node.scrollHeight = opts.scrollHeight;
  if (opts.clientHeight !== undefined) node.clientHeight = opts.clientHeight;
  return node;
}

function makeFakeDocument({ nodes = {}, lists = {}, rootClasses = [] } = {}) {
  return {
    documentElement: { classList: makeFakeClassList(rootClasses), className: rootClasses.join(' ') },
    querySelector(sel) { return Object.prototype.hasOwnProperty.call(nodes, sel) ? nodes[sel] : null; },
    querySelectorAll(sel) { return Object.prototype.hasOwnProperty.call(lists, sel) ? lists[sel] : []; },
  };
}

function runDomReadbackInSandbox(spec, { nodes, lists, rootClasses, seedHook }) {
  const doc = makeFakeDocument({ nodes, lists, rootClasses });
  const sandbox = {
    document: doc,
    getComputedStyle: (el) => (el && el.computed ? el.computed : { display: 'block', visibility: 'visible' }),
  };
  if (seedHook) sandbox.__auditM2SeedReadback = seedHook;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const helper = vm.runInContext(`(${String(collectFormalDomReadbackSource())})`, sandbox);
  return JSON.parse(JSON.stringify(helper(spec)));
}

// Extract the function expression from the frozen helper source and invoke it.
function collectFormalDomReadbackSource() {
  return M2_FORMAL_ONLY_DOM_HELPERS.collectFormalDomReadbackInPage;
}

test('M350: DOM readback helper is standalone-serializable and computes modal hasModal only from visible sheet with size >0', () => {
  assert.equal(/require\(|import |node:/.test(String(collectFormalDomReadbackSource())), false);
  assert.equal(/M2_FORMAL_/.test(String(collectFormalDomReadbackSource())), false, 'no module constants captured');
  new vm.Script(`(${String(collectFormalDomReadbackSource())})`);
  const spec = FORMAL_DOM_READBACK_SPECS.boxhead;
  assert.equal(spec.modal.rootSelector, '.modal');
  assert.equal(spec.modal.sheetSelector, '.sheet');

  const sheet = { present: true, visible: true, display: 'flex', rect: { x: 11.7, y: 120.2, width: 366.6, height: 420 } };
  const modalOpen = makeFakeNode({
    id: 'm-help',
    className: 'modal',
    hidden: false,
    computed: { display: 'flex', visibility: 'visible' },
    childrenBySelector: { '.sheet': makeFakeNode({ id: '', className: 'sheet wide', rect: sheet.rect, computed: { display: 'flex', visibility: 'visible' } }) },
  });
  const modalClosed = makeFakeNode({ id: 'm-settings', className: 'modal', hidden: true, computed: { display: 'flex', visibility: 'visible' } });
  const seedHook = { read: () => ({ seed: 1592594996, algorithm: 'lcg-1664525-1013904223', installed: true }) };

  // Open help modal: hasModal true with real sheet geometry.
  let out = runDomReadbackInSandbox(spec, {
    nodes: { '#m-help': modalOpen, '#m-settings': modalClosed, '#stage': makeFakeNode({ id: 'stage', width: 390, height: 292, rect: { x: 0, y: 275.75, width: 390, height: 292.5 }, attrs: { width: '390', height: '292' }, style: { width: '390px', height: '292.5px' } }) },
    lists: { '.modal': [modalOpen, modalClosed], '#main-menu button': new Array(6).fill(null), '#mode-seg button': new Array(3).fill(null), '#diff-seg button': new Array(4).fill(null), '#p1-row .char-card': new Array(4).fill(null), '#map-grid .map-card': new Array(18).fill(null), '#h-slots > .slot': new Array(10).fill(null), '#card-collection > [data-card-id]': [], '#deck-slots > [data-slot]': [], '#hand > .card': [], '#elixir-bar > i': [] },
    rootClasses: ['in-game'],
    seedHook,
  });
  assert.equal(out.version, M2_FORMAL_DOM_READBACK_VERSION);
  assert.equal(out.seed.seed, 1592594996);
  assert.deepEqual(out.rootClasses, ['in-game']);
  assert.equal(out.modal.hasModal, true);
  assert.equal(out.modal.openCount, 1);
  assert.equal(out.modal.openModals[0].id, 'm-help');
  assert.deepEqual(out.modal.openModals[0].sheet.rect, sheet.rect);
  assert.equal(out.counts.menuButtons, 6);
  assert.equal(out.counts.modeButtons, 3);
  assert.equal(out.counts.diffButtons, 4);
  assert.equal(out.counts.p1Chars, 4);
  assert.equal(out.counts.mapCards, 18);
  assert.equal(out.counts.hudSlots, 10);
  assert.equal(out.canvas.backingWidth, 390);
  assert.equal(out.canvas.backingHeight, 292);
  assert.equal(out.canvas.styleWidth, '390px');
  assert.equal(out.canvas.styleHeight, '292.5px');
  assert.equal(out.canvas.rect.height, 292.5);
  assert.equal(out.canvas.rect.y, 275.75);

  // Closed modal: hasModal false, openCount 0.
  out = runDomReadbackInSandbox(spec, {
    nodes: { '#m-help': makeFakeNode({ id: 'm-help', className: 'modal', hidden: true }), '#m-settings': modalClosed },
    lists: { '.modal': [makeFakeNode({ id: 'm-help', className: 'modal', hidden: true }), modalClosed] },
    rootClasses: [],
  });
  assert.equal(out.modal.hasModal, false);
  assert.equal(out.modal.openCount, 0);

  // Sheet display none or zero-size rect: hasModal must stay false (no bodyLen loophole).
  for (const badSheet of [
    { rect: sheet.rect, computed: { display: 'none', visibility: 'visible' } },
    { rect: { x: 0, y: 0, width: 0, height: 420 }, computed: { display: 'flex', visibility: 'visible' } },
    { rect: { x: 0, y: 0, width: 366, height: 0 }, computed: { display: 'flex', visibility: 'visible' } },
    { rect: sheet.rect, computed: { display: 'flex', visibility: 'hidden' } },
  ]) {
    const badModal = makeFakeNode({
      id: 'm-help',
      className: 'modal',
      hidden: false,
      childrenBySelector: { '.sheet': makeFakeNode({ className: 'sheet', rect: badSheet.rect, computed: badSheet.computed }) },
    });
    const res = runDomReadbackInSandbox(spec, {
      nodes: { '#m-help': badModal },
      lists: { '.modal': [badModal] },
    });
    assert.equal(res.modal.hasModal, false, `bad sheet must not be promoted to hasModal: ${JSON.stringify(badSheet)}`);
    assert.equal(res.modal.openCount, 1, 'open modal root is still counted, but hasModal stays false without a visible sized sheet');
  }
});

test('M350: DOM readback helper captures in-game HUD children, canvas geometry, scroll state and missing fields', () => {
  // boxhead in-game HUD: all children visible -> missingChildren [].
  const hudChildren = {};
  const childSelectors = FORMAL_DOM_READBACK_SPECS.boxhead.hud.children;
  for (const sel of childSelectors) {
    hudChildren[sel] = makeFakeNode({ computed: { display: 'block', visibility: 'visible' } });
  }
  const hudEl = makeFakeNode({
    id: 'hud',
    className: 'hud',
    rect: { x: 0, y: 275.75, width: 390, height: 292.5 },
    computed: { display: 'block', visibility: 'visible' },
  });
  const stage = makeFakeNode({
    id: 'stage', tag: 'canvas',
    width: 390, height: 292,
    rect: { x: 0, y: 275.75, width: 390, height: 292.5 },
    attrs: { width: '390', height: '292', style: 'width: 390px; height: 292.5px;' },
    style: { width: '390px', height: '292.5px' },
    computed: { display: 'block', visibility: 'visible' },
  });
  const nodes = { '#hud': hudEl, '#stage': stage, '#scr-title': makeFakeNode({ hidden: true }), '#scr-play': makeFakeNode({ hidden: true }), '#menu': makeFakeNode({ hidden: true }) };
  for (const sel of childSelectors) nodes[sel] = hudChildren[sel];
  let out = runDomReadbackInSandbox(FORMAL_DOM_READBACK_SPECS.boxhead, { nodes, lists: {}, rootClasses: ['in-game'] });
  assert.equal(out.hud.present, true);
  assert.equal(out.hud.visible, true);
  assert.equal(out.hud.display, 'block');
  assert.deepEqual(out.hud.missingChildren, []);
  assert.equal(out.hud.rect.height, 292.5);
  assert.equal(out.canvas.rect.width, 390);
  assert.equal(out.canvas.rect.height, 292.5);
  assert.equal(out.canvas.backingWidth, 390);
  assert.equal(out.canvas.backingHeight, 292);
  assert.equal(out.canvas.dpr, 1);
  assert.deepEqual(out.canvas.backingScales, [1, 0.85, 0.72, 0.6]);
  assert.equal(out.canvas.matchedBackingScale, 1);
  assert.equal(out.canvas.backingScaleMatches, true);
  // Adaptive quality backing policy (M358): exact floor(rect * dpr * scale) pairs.
  for (const [w, h, scale] of [[331, 248, 0.85], [280, 210, 0.72], [234, 175, 0.6], [390, 292, 1]]) {
    stage.width = w;
    stage.height = h;
    const tierOut = runDomReadbackInSandbox(FORMAL_DOM_READBACK_SPECS.boxhead, { nodes, lists: {}, rootClasses: ['in-game'] });
    assert.equal(tierOut.canvas.matchedBackingScale, scale, `${w}x${h} must match scale ${scale}`);
    assert.equal(tierOut.canvas.backingScaleMatches, true);
  }
  // Mismatched width/height pair, arbitrary backing size, and no-scales specs.
  stage.width = 280;
  stage.height = 292;
  let policyOut = runDomReadbackInSandbox(FORMAL_DOM_READBACK_SPECS.boxhead, { nodes, lists: {}, rootClasses: ['in-game'] });
  assert.equal(policyOut.canvas.backingScaleMatches, false);
  assert.equal(policyOut.canvas.matchedBackingScale, null);
  stage.width = 391;
  stage.height = 292;
  policyOut = runDomReadbackInSandbox(FORMAL_DOM_READBACK_SPECS.boxhead, { nodes, lists: {}, rootClasses: ['in-game'] });
  assert.equal(policyOut.canvas.backingScaleMatches, false);
  stage.width = 390;
  stage.height = 292;
  const noScaleSpec = { ...FORMAL_DOM_READBACK_SPECS.boxhead, canvasBackingScales: undefined };
  policyOut = runDomReadbackInSandbox(noScaleSpec, { nodes, lists: {}, rootClasses: ['in-game'] });
  assert.equal(policyOut.canvas.backingScaleMatches, null);
  assert.equal(policyOut.canvas.matchedBackingScale, null);
  assert.deepEqual(policyOut.canvas.backingScales, []);
  assert.equal(out.screens.hud.visible, true);
  assert.equal(out.screens.menu.visible, false);

  // Missing one HUD child or hidden HUD must be surfaced.
  nodes['#h-time'] = makeFakeNode({ computed: { display: 'none', visibility: 'visible' } });
  out = runDomReadbackInSandbox(FORMAL_DOM_READBACK_SPECS.boxhead, { nodes, lists: {}, rootClasses: ['in-game'] });
  assert.deepEqual(out.hud.missingChildren, ['#h-time']);
  delete nodes['#h-time'];
  out = runDomReadbackInSandbox(FORMAL_DOM_READBACK_SPECS.boxhead, { nodes, lists: {}, rootClasses: ['in-game'] });
  assert.deepEqual(out.hud.missingChildren, ['#h-time']);
  hudEl.computed = { display: 'none', visibility: 'visible' };
  hudEl.hidden = true;
  out = runDomReadbackInSandbox(FORMAL_DOM_READBACK_SPECS.boxhead, { nodes, lists: {}, rootClasses: [] });
  assert.equal(out.hud.visible, false);
  assert.equal(out.screens.hud.visible, false);

  // clash deck screen readback: scroll container + counts/texts.
  const deckEl = makeFakeNode({
    id: 'screen-deck', rect: { x: 0, y: 0, width: 390, height: 844 },
    scrollTop: 30, scrollHeight: 2400, clientHeight: 844,
    computed: { display: 'block', visibility: 'visible' },
  });
  const clashOut = runDomReadbackInSandbox(FORMAL_DOM_READBACK_SPECS['clash-royale'], {
    nodes: {
      '#screen-deck': deckEl,
      '#collection-count': makeFakeNode({ text: ' 22 ' }),
      '#deck-count': makeFakeNode({ text: '8/8' }),
    },
    lists: {
      '#card-collection > [data-card-id]': new Array(22).fill(null),
      '#deck-slots > [data-slot]': new Array(8).fill(null),
      '#hand > .card': [],
      '#elixir-bar > i': new Array(10).fill(null),
    },
    rootClasses: ['x'],
  });
  assert.equal(clashOut.screens.deck.visible, true);
  assert.equal(clashOut.scroll.present, true);
  assert.equal(clashOut.scroll.scrollTop, 30);
  assert.equal(clashOut.scroll.scrollable, true);
  assert.equal(clashOut.counts.collectionCards, 22);
  assert.equal(clashOut.counts.deckSlots, 8);
  assert.equal(clashOut.counts.elixirSegments, 10);
  assert.equal(clashOut.texts.collectionCount, '22');
  assert.equal(clashOut.texts.deckCount, '8/8');
  assert.equal(clashOut.hud, null);
});

// ---------------------------------------------------------------------------
// 5) Consumer adapter / runner compatibility
// ---------------------------------------------------------------------------

test('M350: toConsumerGameSpec is a fresh deep-frozen M310/M343-shaped spec accepted by assertValidSteps', () => {
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const a = toConsumerGameSpec(id);
    const b = toConsumerGameSpec(id);
    assert.notEqual(a, b, 'each call returns a fresh copy');
    assert.deepEqual(a, b);
    assert.equal(Object.isFrozen(a), true);
    assert.equal(Object.isFrozen(a.steps[0]), true);
    assert.deepEqual(Object.keys(a), ['id', 'entry', 'readySelector', 'steps', 'probes', 'screenSelectors', 'genericSelectors']);
    assert.equal(a.id, id);
    assert.equal(a.entry, GAME_ENTRY[id]);
    assert.equal(a.entry, 'game.html');
    assert.deepEqual(a.probes, [...getGameProbes(id)]);
    assert.ok(a.readySelector.startsWith('#'));
    assert.deepEqual(a.steps.map((s) => s.name), getFormalSteps(id).map((s) => s.name));
    assert.equal(assertValidSteps(id, a.steps), true);
    for (const s of a.steps) {
      assert.ok(M2_FORMAL_STEP_ACTIONS.includes(s.action));
      assert.ok(M2_FORMAL_STEP_KEYS.includes('segment'));
      assert.equal(typeof s.segment, 'string');
    }
    assert.throws(() => { a.steps[0].name = 'mutated'; }, TypeError);
    assert.deepEqual(toConsumerGameSpec(id), b, 'caller mutation attempt cannot leak back');
    const keys = new Set();
    for (const s of a.steps) keys.add(s.action);
    assert.deepEqual([...keys].sort(), [...new Set(a.steps.map((s) => s.action))].sort());
  }
  assert.deepEqual(toConsumerGameSpec('clash-royale').screenSelectors, ['#screen-title', '#screen-deck', '#screen-battle', '#screen-help', '#loading']);
  assert.deepEqual(toConsumerGameSpec('boxhead').screenSelectors, ['#scr-title', '#scr-play', '#m-help', '#m-settings', '#m-scores', '#m-confirm', '#pause']);
});

test('M350: runner compatibility and adapter expose seed script, readback helpers, assertions and honest adapter notes', () => {
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const compat = getRunnerCompatibility(id);
    assert.equal(compat.directRunnableByM310Worker, true);
    assert.equal(compat.directRunnableByM343OptInArm, true);
    assert.deepEqual(compat.unsupportedActionsUsed, []);
    assert.deepEqual(compat.supportedActionsUsed, [...new Set(getFormalSteps(id).map((s) => s.action))]);
    assert.equal(compat.assertionsEvaluatedByWorkers, false);
    assert.equal(compat.requiresSeedInitScript, true);
    assert.equal(compat.requiresSeedReadbackEvaluation, true);
    assert.ok(compat.notes.length >= 4);
    assert.ok(compat.notes.some((n) => n.includes('evaluateFormalAssertions')));
    assert.ok(compat.notes.some((n) => n.includes('每个声明的轨迹步骤各记录一次')));
    assert.ok(compat.notes.some((n) => n.includes('maxChildren=24')));
    assert.equal(Object.isFrozen(compat), true);
    const adapter = toFormalConsumerAdapter(id);
    const adapter2 = toFormalConsumerAdapter(id);
    assert.notEqual(adapter, adapter2, 'adapter is a fresh copy per call');
    assert.deepEqual(adapter.gameSpec, toConsumerGameSpec(id));
    assert.equal(adapter.schemaVersion, M2_FORMAL_ADAPTER_SCHEMA_VERSION);
    assert.equal(adapter.seed, 1592594996);
    assert.ok(adapter.seedInitScript.includes('1592594996'));
    assert.equal(adapter.seedReadbackGlobal, M2_FORMAL_SEED_READBACK_GLOBAL);
    assert.deepEqual(adapter.readbackFunctions.readSeedReadbackInPage, M2_FORMAL_ONLY_DOM_HELPERS.readSeedReadbackInPage);
    assert.deepEqual(adapter.readbackFunctions.collectFormalDomReadbackInPage, M2_FORMAL_ONLY_DOM_HELPERS.collectFormalDomReadbackInPage);
    assert.deepEqual(adapter.assertions, clone(getFormalTrajectory(id).assertions));
    assert.deepEqual(adapter.domReadbackSpec, clone(FORMAL_DOM_READBACK_SPECS[id]));
    assert.equal(adapter.browserVerification.performed, false);
    assert.equal(Object.isFrozen(adapter), true);
    assert.throws(() => { adapter.assertions[0].id = 'mutated'; }, TypeError);
  }
  const clashCompat = getRunnerCompatibility('clash-royale');
  assert.deepEqual(clashCompat.requiresDomReadbackSteps, []);
  assert.deepEqual(clashCompat.extendedSegments.map((s) => s.id), ['deck-scroll-touch', 'deck-scroll-js']);
  assert.equal(clashCompat.extendedSegments[1].scrollPlanId, 'cr-deck-scroll-js-64');
  const bhCompat = getRunnerCompatibility('boxhead');
  assert.deepEqual(bhCompat.requiresDomReadbackSteps, [
    'help-open', 'close-help', 'settings-tab-game', 'close-settings', 'open-scores',
    'close-scores', 'in-game-ready', 'confirm-ready', 'title-again',
  ]);
  assert.deepEqual(bhCompat.extendedSegments, []);
});

// ---------------------------------------------------------------------------
// 6) Unknown games & malformed input fail closed
// ---------------------------------------------------------------------------

test('M350: unknown / prototype-ish game ids are rejected everywhere', () => {
  const badIds = ['unknown', 'metro-dash', '', null, undefined, 42, {}, '__proto__', 'toString', 'constructor'];
  for (const bad of badIds) {
    assert.throws(() => getFormalTrajectory(bad), /Unsupported M2 formal trajectory game/);
    assert.throws(() => getFormalSteps(bad), /Unsupported M2 formal trajectory game/);
    assert.throws(() => getFormalAssertions(bad), /Unsupported M2 formal trajectory game/);
    assert.throws(() => getFormalTravelAssertions(bad), /Unsupported M2 formal trajectory game/);
    assert.throws(() => toConsumerGameSpec(bad), /Unsupported M2 formal trajectory game/);
    assert.throws(() => getRunnerCompatibility(bad), /Unsupported M2 formal trajectory game/);
    assert.throws(() => toFormalConsumerAdapter(bad), /Unsupported M2 formal trajectory game/);
    assert.throws(() => evaluateFormalAssertions(bad, {}), /Unsupported M2 formal trajectory game/);
  }
});

test('M350: validateFormalTrajectory rejects malformed top-level values and throwing getters without throwing', () => {
  const throwing = {};
  Object.defineProperty(throwing, 'schemaVersion', { enumerable: true, get() { throw new Error('boom'); } });
  Object.defineProperty(throwing, 'gameId', { enumerable: true, get() { throw new Error('boom'); } });
  for (const bad of [null, undefined, 42, 'traj', [], true, throwing]) {
    let res;
    assert.doesNotThrow(() => { res = validateFormalTrajectory(bad); });
    assert.equal(res.ok, false);
    assert.ok(res.errors.length > 0);
  }
  assert.equal(validateFormalTrajectory([]).errors[0].code, 'invalid-type');
  // Object.create(null) is accepted as a plain object and still fails closed on missing fields.
  const nullProto = Object.create(null);
  nullProto.schemaVersion = M2_FORMAL_TRAJECTORY_SCHEMA_VERSION;
  nullProto.gameId = 'clash-royale';
  const res = validateFormalTrajectory(nullProto);
  assert.equal(res.ok, false);
  assert.ok(res.errors.length > 0);
});

test('M350: validateFormalTrajectory returns structured errors (never throws) for null/missing/non-array steps', () => {
  for (const gameId of M2_FORMAL_PREFERRED_GAMES) {
    for (const [label, stepsValue] of [['null', null], ['missing', undefined], ['string', 'steps'], ['number', 42], ['object', {}]]) {
      const copy = clone(getFormalTrajectory(gameId));
      if (stepsValue === undefined) delete copy.steps; else copy.steps = stepsValue;
      let res;
      assert.doesNotThrow(() => { res = validateFormalTrajectory(copy); }, `${gameId} steps=${label} must not throw`);
      assert.equal(res.ok, false, `${gameId} steps=${label} must fail closed`);
      assert.equal(res.gameId, gameId);
      assert.ok(Array.isArray(res.errors) && res.errors.length > 0);
      assert.ok(res.errors.some((e) => e.path === 'steps' && e.code === 'empty-steps'),
        `${gameId} steps=${label}: ${JSON.stringify(res.errors.map((e) => e.code))}`);
      for (const e of res.errors) {
        assert.equal(typeof e.path, 'string');
        assert.equal(typeof e.code, 'string');
        assert.equal(typeof e.message, 'string');
      }
    }
  }
});

test('M350: validateFormalTrajectory mutation teeth — schema/id/viewport/seed/action/step/segment/threshold mutants rejected', () => {
  const cloneClash = () => clone(getFormalTrajectory('clash-royale'));
  const cloneBh = () => clone(getFormalTrajectory('boxhead'));
  const bad = (mutator, gameId = 'clash-royale', code) => {
    const copy = gameId === 'clash-royale' ? cloneClash() : cloneBh();
    mutator(copy);
    const res = validateFormalTrajectory(copy);
    assert.equal(res.ok, false, `mutant must be rejected (${code || 'unspecified'})`);
    if (code) assert.ok(res.errors.some((e) => e.code === code), `expected error code ${code}, got ${JSON.stringify(res.errors.map((e) => e.code))}`);
    return res;
  };
  bad((t) => { t.schemaVersion = 'v0'; }, 'clash-royale', 'invalid-schema-version');
  bad((t) => { t.gameId = 'metro-dash'; }, 'clash-royale', 'unsupported-game');
  bad((t) => { t.gameId = '__proto__'; }, 'clash-royale', 'unsupported-game');
  bad((t) => { t.id = 'boxhead-menu-and-hud'; }, 'clash-royale', 'invalid-trajectory-id');
  bad((t) => { t.viewport.width = 800; }, 'clash-royale', 'invalid-viewport');
  bad((t) => { t.seed = 123; }, 'clash-royale', 'invalid-seed');
  bad((t) => { t.seedSpec.algorithm = 'mulberry32'; }, 'clash-royale', 'invalid-seed-spec');
  bad((t) => { t.steps = []; }, 'clash-royale', 'empty-steps');
  bad((t) => { t.steps[0].action = 'scrollTo'; }, 'clash-royale', 'unsupported-action');
  bad((t) => { t.steps[0].ms = 6000; }, 'clash-royale', 'invalid-ms');
  bad((t) => { t.steps[2].action = 'click'; delete t.steps[2].expect; }, 'clash-royale', 'invalid-steps');
  bad((t) => { t.steps[1].selector = ''; }, 'clash-royale', 'invalid-steps');
  bad((t) => { t.steps[1].extraKey = 1; }, 'clash-royale', 'unexpected-step-key');
  bad((t) => { delete t.steps[1].segment; }, 'clash-royale', 'missing-segment');
  bad((t) => { t.steps[1].segment = 'nope'; }, 'clash-royale', 'unknown-segment');
  bad((t) => { t.steps[2].segment = 'ghost-segment'; }, 'clash-royale', 'unknown-segment');
  bad((t) => { t.steps.push(clone(t.steps[0])); t.segments[0].stepNames.push(clone(t.steps[0]).name); }, 'clash-royale', undefined);
  bad((t) => { t.steps[1].name = 'title-stable'; }, 'clash-royale', undefined);
  bad((t) => { t.segments = []; }, 'clash-royale', 'empty-segments');
  bad((t) => { t.segments[1].stepNames = ['open-deck']; }, 'clash-royale', 'segment-steps-mismatch');
  bad((t) => { t.assertions = []; }, 'clash-royale', 'empty-assertions');
  bad((t) => { t.assertions = t.assertions.filter((a) => a.kind !== 'seed-readback'); }, 'clash-royale', 'seed-assertion-count');
  bad((t) => { t.assertions = t.assertions.filter((a) => a.id !== 'cr-deck-min-cards'); }, 'clash-royale', 'missing-required-kind');
  bad((t) => { t.travelAssertions = t.travelAssertions.filter((a) => a.mode !== 'touch'); }, 'clash-royale', 'missing-travel-mode');
  const mutantDeck = bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-deck-min-cards');
    a.probeChecks.find((c) => c.path === 'collectionCards').value = 19;
  }, 'clash-royale', 'threshold-relaxed');
  assert.ok(mutantDeck.errors.length > 0);
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-deck-min-cards');
    a.probeChecks.find((c) => c.path === 'collectionCards').probe = 'hudState';
  }, 'clash-royale', 'unknown-probe');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-deck-min-cards');
    a.step = 'missing-step';
  }, 'clash-royale', 'unknown-step');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-deck-min-cards');
    a.evidence = [];
  }, 'clash-royale', 'missing-evidence');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-deck-min-cards');
    a.probeChecks[0].op = 'like';
  }, 'clash-royale', 'unknown-op');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-seed-readback');
    a.seedValue = 42;
  }, 'clash-royale', 'invalid-seed');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-page-errors-zero');
    a.step = 'title-stable';
  }, 'clash-royale', 'invalid-step');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-deck-min-cards');
    a.kind = 'has-modal';
  }, 'clash-royale', 'has-modal-insufficient');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-deck-min-cards');
    a.kind = 'travel-ratio';
  }, 'clash-royale', 'misplaced-travel');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'cr-deck-min-cards');
    a.readbackChecks = [{ path: 'modal.hasModal', op: 'eq', value: true }];
    a.requiresReadback = false;
  }, 'clash-royale', 'readback-mismatch');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'bh-help-modal');
    a.readbackChecks.push({ path: 'evil.hasModal', op: 'eq', value: true });
  }, 'boxhead', 'unknown-readback-root');
  bad((t) => { t.travelAssertions[0].minTravelPxPerArm = 199; }, 'clash-royale', 'travel-threshold-relaxed');
  bad((t) => { t.travelAssertions[0].ratioRange = [0.5, 2]; }, 'clash-royale', 'ratio-range-relaxed');
  bad((t) => { t.travelAssertions[0].ratioDenominator = 'audit'; }, 'clash-royale', 'invalid-ratio-denominator');
  bad((t) => { t.travelAssertions[1].tolerancePx = 0.3; }, 'clash-royale', 'tolerance-relaxed');
  bad((t) => { t.travelAssertions[1].expectedTravelPx += 1; }, 'clash-royale', 'invalid-expected-travel');
  bad((t) => { t.travelAssertions[1].count = 63; }, 'clash-royale', 'invalid-count');
  bad((t) => { t.travelAssertions[1].segment = 'cold-deck'; }, 'clash-royale', 'segment-not-extended');
  bad((t) => { t.travelAssertions[1].mode = 'wheel'; }, 'clash-royale', 'unknown-mode');
  bad((t) => { t.scrollPlans['cr-deck-scroll-js-64'].positions[10] += 0.5; }, 'clash-royale', 'invalid-position');
  bad((t) => { t.scrollPlans['cr-deck-scroll-js-64'].expectedTravelPx = 1; }, 'clash-royale', 'invalid-expected-travel');
  bad((t) => { t.segments.push({ id: 'x', kind: 'extended-driver', label: 'x', timeRange: 'x', driver: 'x', stepNames: ['ghost'] }); }, 'clash-royale', 'unknown-step');

  // boxhead mutants
  bad((t) => { t.seed = 7; }, 'boxhead', 'invalid-seed');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'bh-help-modal');
    a.readbackChecks = a.readbackChecks.filter((c) => !/rect\.width$/.test(c.path));
  }, 'boxhead', 'has-modal-insufficient');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'bh-help-modal');
    a.requiresReadback = false;
  }, 'boxhead', 'missing-readback');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'bh-help-modal');
    a.readbackChecks[0] = { path: 'modal.hasModal', op: 'eq', value: true };
    a.requiresReadback = false;
  }, 'boxhead', 'readback-mismatch');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'bh-in-game-hud');
    a.readbackChecks = a.readbackChecks.filter((c) => !String(c.path).startsWith('canvas.'));
  }, 'boxhead', 'in-game-hud-insufficient');
  bad((t) => {
    const a = t.assertions.find((x) => x.id === 'bh-in-game-hud');
    a.probeChecks = a.probeChecks.filter((c) => !(c.probe === 'hudState' && c.path === 'hudVisible'));
  }, 'boxhead', 'missing-hud-probe');
  bad((t) => { t.travelAssertions = [clone(CLASH_TOUCH_TRAVEL_ASSERTION)]; }, 'boxhead', 'unknown-segment');
  bad((t) => { t.assertions = t.assertions.filter((a) => a.kind !== 'has-modal'); }, 'boxhead', 'missing-required-kind');
});

// ---------------------------------------------------------------------------
// 7) Travel evaluation boundaries (teeth)
// ---------------------------------------------------------------------------

test('M350: touch travel evaluator enforces minTravelPx >=200 and frozen ratio [0.9,1.11]', () => {
  const a = CLASH_TOUCH_TRAVEL_ASSERTION;
  const ok = evaluateTravelAssertion(a, { nativeTravelPx: 700, auditTravelPx: 700 });
  assert.equal(ok.ok, true);
  assert.equal(ok.ratio, 1);
  // inclusive boundaries
  assert.equal(evaluateTravelAssertion(a, { nativeTravelPx: 700, auditTravelPx: 630 }).ok, true, '0.9 boundary inclusive');
  assert.equal(evaluateTravelAssertion(a, { nativeTravelPx: 700, auditTravelPx: 777 }).ok, true, '1.11 boundary inclusive');
  // just outside boundaries fail
  assert.equal(evaluateTravelAssertion(a, { nativeTravelPx: 700, auditTravelPx: 629.9 }).ok, false);
  assert.equal(evaluateTravelAssertion(a, { nativeTravelPx: 700, auditTravelPx: 777.1 }).ok, false);
  // below 200px travel fails even if ratio is 1
  assert.equal(evaluateTravelAssertion(a, { nativeTravelPx: 199, auditTravelPx: 199 }).ok, false);
  assert.equal(evaluateTravelAssertion(a, { nativeTravelPx: 200, auditTravelPx: 200 }).ok, true);
  // malformed measurements fail closed
  for (const bad of [
    null, undefined, [], 'x', {},
    { nativeTravelPx: 700 },
    { auditTravelPx: 700 },
    { nativeTravelPx: null, auditTravelPx: 700 },
    { nativeTravelPx: NaN, auditTravelPx: 700 },
    { nativeTravelPx: Infinity, auditTravelPx: 700 },
    { nativeTravelPx: 0, auditTravelPx: 700 },
    { nativeTravelPx: -700, auditTravelPx: 700 },
    { nativeTravelPx: '700', auditTravelPx: '700' },
  ]) {
    assert.equal(evaluateTravelAssertion(a, bad).ok, false, `must reject ${JSON.stringify(bad)}`);
  }
  // malformed assertions fail closed
  for (const badA of [
    null, undefined, {}, { mode: 'touch' }, { mode: 'unknown' },
    { ...a, minTravelPxPerArm: 100 }, { ...a, ratioRange: [0.5, 2] }, { ...a, ratioRange: [0.9] },
  ]) {
    const res = evaluateTravelAssertion(badA, { nativeTravelPx: 700, auditTravelPx: 700 });
    assert.equal(res.ok, false, `must reject assertion ${JSON.stringify(badA)}`);
  }
});

test('M350: JS scroll plan evaluator enforces 64-point table, start/end 30, cumulative travel within 0.2px', () => {
  const a = CLASH_JS_TRAVEL_ASSERTION;
  const positions = [...CLASH_JS_SCROLL_PLAN.positions];
  const ok = evaluateTravelAssertion(a, { positions });
  assert.equal(ok.ok, true);
  assert.ok(Math.abs(ok.travelPx - CLASH_JS_SCROLL_PLAN.expectedTravelPx) < 1e-9);
  // arms shape supported for both arms
  assert.equal(evaluateTravelAssertion(a, { nativePositions: positions, auditPositions: positions }).ok, true);
  // wrong length
  assert.equal(evaluateTravelAssertion(a, { positions: positions.slice(0, 63) }).ok, false);
  assert.equal(evaluateTravelAssertion(a, { positions: [] }).ok, false);
  // non-finite entry
  const withNaN = [...positions];
  withNaN[5] = NaN;
  assert.equal(evaluateTravelAssertion(a, { positions: withNaN }).ok, false);
  const withInf = [...positions];
  withInf[5] = Infinity;
  assert.equal(evaluateTravelAssertion(a, { positions: withInf }).ok, false);
  // start/end must be 30 (+-0.2)
  const startOff = [...positions];
  startOff[0] = 31;
  assert.equal(evaluateTravelAssertion(a, { positions: startOff }).ok, false);
  const endOff = [...positions];
  endOff[63] = 31;
  assert.equal(evaluateTravelAssertion(a, { positions: endOff }).ok, false);
  // cumulative travel perturbation > 0.2px must fail (shift the peak point by 0.25 -> travel +0.5;
  // note: moving a non-peak interior point along a monotonic segment telescopes and leaves the sum unchanged)
  const peaked = [...positions];
  const peakIdx = positions.indexOf(Math.max(...positions));
  peaked[peakIdx] += 0.25;
  const res = evaluateTravelAssertion(a, { positions: peaked });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('cumulative travel')));
  // tiny drift <= tolerance stays pass (e.g., browser sub-pixel rounding 0.05 on all interior points -> travel delta <= 0.1? per-point drift can accumulate; test end-only 0.1)
  const tiny = [...positions];
  tiny[63] = 30.1;
  // travel difference = 0.1 (within 0.2) and end within 0.2 -> passes
  assert.equal(evaluateTravelAssertion(a, { positions: tiny }).ok, true);
  // docs/06 §2.4/§7.2 native integer rounding: pre-registered rounded expected
  // table (Chrome DPR1 scrollTop snaps to integer px; M358 real Chrome readback
  // 83.335 -> 83, 136.538 -> 137, 300.6 -> 301). Tolerance stays 0.2px.
  const roundedPositions = [...CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.positions];
  assert.equal(roundedPositions.length, 64);
  for (let i = 0; i < 64; i += 1) assert.equal(roundedPositions[i], Math.round(CLASH_JS_SCROLL_PLAN.positions[i]));
  let roundedTravel = 0;
  for (let i = 1; i < 64; i += 1) roundedTravel += Math.abs(roundedPositions[i] - roundedPositions[i - 1]);
  assert.equal(CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.expectedTravelPx, roundedTravel);
  assert.equal(roundedTravel, 2140);
  assert.ok(Math.abs(roundedTravel - CLASH_JS_SCROLL_PLAN.expectedTravelPx) > 0.2,
    `native rounding travel ${roundedTravel} differs from math ${CLASH_JS_SCROLL_PLAN.expectedTravelPx} beyond 0.2px (why the rounded table must be pre-registered)`);
  assert.equal(CLASH_JS_SCROLL_PLAN.expectedTravelPx, 2139.3348494817474, 'math exact expected table unchanged (threshold not relaxed)');
  assert.equal(CLASH_JS_SCROLL_PLAN.tolerancePx, 0.2);
  assert.equal(CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.tolerancePx, 0.2);
  assert.equal(CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.positions[0], 30);
  assert.equal(CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.positions[63], 30);
  assert.equal(CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.rounding, 'Math.round');
  const exactRes = evaluateTravelAssertion(a, { positions });
  assert.equal(exactRes.ok, true);
  assert.equal(exactRes.matchedTable, 'exact');
  const roundedRes = evaluateTravelAssertion(a, { positions: roundedPositions });
  assert.equal(roundedRes.ok, true, JSON.stringify(roundedRes.problems));
  assert.equal(roundedRes.matchedTable, 'native-rounded');
  assert.ok(Math.abs(roundedRes.travelPx - roundedTravel) < 1e-9);
  assert.equal(roundedRes.matchedExpectedTravelPx, roundedTravel);
  assert.equal(evaluateTravelAssertion(a, { nativePositions: roundedPositions, auditPositions: roundedPositions }).ok, true);
  // Mixing exact/rounded tables per position must fail: measurements must
  // match ONE pre-registered table within tolerance (no table shopping).
  const mixed = positions.map((p, i) => (i % 2 === 0 ? p : roundedPositions[i]));
  assert.equal(evaluateTravelAssertion(a, { positions: mixed }).ok, false);
  // An interior +0.5px shift along a monotone segment telescopes to the same
  // total travel; the per-position tolerance check must still reject it.
  const shiftedInterior = [...roundedPositions];
  shiftedInterior[10] += 0.5;
  const shiftedRes = evaluateTravelAssertion(a, { positions: shiftedInterior });
  assert.equal(shiftedRes.ok, false);
  assert.ok(shiftedRes.problems.some((p) => p.includes('position[10]')), JSON.stringify(shiftedRes.problems));
  // Clamped table fails both pre-registered tables (no pass by accident).
  const clampedTable = positions.map((p) => Math.min(p, 300));
  assert.equal(evaluateTravelAssertion(a, { positions: clampedTable }).ok, false);
  // malformed measurements/assertions
  for (const bad of [null, undefined, [], 'x', {}, { positions: 'x' }, { positions: [1, 2, 3] }]) {
    assert.equal(evaluateTravelAssertion(a, bad).ok, false);
  }
  assert.equal(evaluateTravelAssertion({ ...a, tolerancePx: 0.3 }, { positions }).ok, false);
  assert.equal(evaluateTravelAssertion({ ...a, expectedTravelPx: 1 }, { positions }).ok, false);
  assert.equal(evaluateTravelAssertion({ ...a, planId: 'other' }, { positions }).ok, false);
  // one arm bad in two-arm shape fails
  const badAudit = [...positions];
  badAudit[badAudit.indexOf(Math.max(...badAudit))] += 1;
  assert.equal(evaluateTravelAssertion(a, { nativePositions: positions, auditPositions: badAudit }).ok, false);
});

// ---------------------------------------------------------------------------
// 8) Assertion evaluator (fixtures + mutation teeth)
// ---------------------------------------------------------------------------

test('M350: evaluateFormalAssertions passes on complete fixtures for both games and returns frozen summary', () => {
  for (const [id, fixture] of [['clash-royale', clashPassingRunResult], ['boxhead', boxheadPassingRunResult]]) {
    const run = fixture();
    const res = evaluateFormalAssertions(id, run);
    assert.equal(res.ok, true, `${id}: ${JSON.stringify(res.assertions.filter((a) => !a.ok))}`);
    assert.equal(res.schemaVersion, M2_FORMAL_EVALUATION_SCHEMA_VERSION);
    assert.equal(res.gameId, id);
    assert.equal(res.trajectoryId, M2_FORMAL_TRAJECTORY_IDS[id]);
    assert.equal(res.failed, 0);
    assert.equal(res.passed, res.total);
    assert.equal(res.total, getFormalAssertions(id).length + getFormalTravelAssertions(id).length);
    assert.deepEqual(res.errors, []);
    assert.equal(Object.isFrozen(res), true);
    assert.equal(Object.isFrozen(res.assertions[0]), true);
    // JSON round-trip keeps verdict unchanged
    assert.equal(JSON.parse(JSON.stringify(res)).ok, true);
    // assertions list carries every declared assertion + travel assertion id
    const ids = res.assertions.map((a) => a.id);
    for (const a of getFormalAssertions(id)) assert.ok(ids.includes(a.id), `missing evaluated assertion ${a.id}`);
    for (const t of getFormalTravelAssertions(id)) assert.ok(ids.includes(t.id), `missing evaluated travel assertion ${t.id}`);
  }
});

test('M350: malformed runResult fails closed (null/array/missing steps/missing probes/missing snapshot/failed step/duplicates)', () => {
  for (const id of M2_FORMAL_PREFERRED_GAMES) {
    const total = getFormalAssertions(id).length + getFormalTravelAssertions(id).length;
    for (const bad of [null, undefined, [], 42, 'run', true]) {
      const res = evaluateFormalAssertions(id, bad);
      assert.equal(res.ok, false);
      assert.equal(res.passed, 0);
      assert.equal(res.failed, total);
      assert.equal(res.assertions.length, total);
      assert.ok(res.assertions.every((a) => a.ok === false && a.problems.length > 0));
      assert.ok(res.errors.length > 0);
    }
    const missingSteps = evaluateFormalAssertions(id, { seedReadback: null, pageErrors: [] });
    assert.equal(missingSteps.ok, false);
    assert.ok(missingSteps.errors.some((e) => e.includes('steps')));
    // only page-errors-zero passes (pageErrors is a measured empty array); every step/seed/travel assertion fails closed
    assert.equal(missingSteps.passed, 1);
    assert.equal(missingSteps.failed, total - 1);
  }
  // clash mutations
  let run = clashPassingRunResult();
  stepRecord(run, 'deck-ready').ok = false;
  let res = evaluateFormalAssertions('clash-royale', run);
  assert.equal(res.ok, false);
  assert.equal(res.assertions.find((a) => a.id === 'cr-deck-min-cards').ok, false);
  assert.ok(res.assertions.find((a) => a.id === 'cr-deck-min-cards').problems.some((p) => p.includes('ok=false')));

  run = clashPassingRunResult();
  delete stepRecord(run, 'deck-ready').snapshot;
  res = evaluateFormalAssertions('clash-royale', run);
  assert.equal(res.assertions.find((a) => a.id === 'cr-deck-min-cards').ok, false);
  assert.ok(res.assertions.find((a) => a.id === 'cr-deck-min-cards').problems.some((p) => p.includes('snapshot.probes')));

  run = clashPassingRunResult();
  delete stepRecord(run, 'deck-ready').snapshot.probes.deckState.collectionCards;
  res = evaluateFormalAssertions('clash-royale', run);
  assert.equal(res.ok, false);
  assert.ok(res.assertions.find((a) => a.id === 'cr-deck-min-cards').problems.some((p) => p.includes('missing probe field')));

  run = clashPassingRunResult();
  delete stepRecord(run, 'filter-spell').snapshot.probes.deckState;
  res = evaluateFormalAssertions('clash-royale', run);
  assert.equal(res.assertions.find((a) => a.id === 'cr-filter-spell').ok, false);
  assert.ok(res.assertions.find((a) => a.id === 'cr-filter-spell').problems.some((p) => p.includes('probe deckState missing')));

  run = clashPassingRunResult();
  run.steps = run.steps.filter((s) => s.name !== 'select-card');
  res = evaluateFormalAssertions('clash-royale', run);
  assert.equal(res.ok, false);
  assert.ok(res.assertions.find((a) => a.id === 'cr-select-card').problems.some((p) => p.includes('missing step result')));

  run = clashPassingRunResult();
  run.steps.push(clone(stepRecord(run, 'deck-ready')));
  res = evaluateFormalAssertions('clash-royale', run);
  assert.equal(res.ok, false);
  assert.ok(res.assertions.find((a) => a.id === 'cr-deck-min-cards').problems.some((p) => p.includes('duplicate step')));
});

test('M350: evaluateFormalAssertions witnesses every declared step (exactly once, ok!==false) including unreferenced hover track', () => {
  for (const [id, makeFixture] of [['clash-royale', clashPassingRunResult], ['boxhead', boxheadPassingRunResult]]) {
    const traj = getFormalTrajectory(id);
    const referenced = new Set(traj.assertions.filter((a) => typeof a.step === 'string').map((a) => a.step));
    const unreferenced = traj.steps.map((s) => s.name).filter((n) => !referenced.has(n));
    assert.ok(unreferenced.length > 0, `${id} fixture must exercise unreferenced steps`);
    // baseline fixture: all declared steps present exactly once with ok=true passes
    const base = evaluateFormalAssertions(id, makeFixture());
    assert.equal(base.ok, true, `${id} baseline: ${JSON.stringify(base.errors)}`);
    assert.deepEqual(base.errors, []);
    // each unreferenced step is individually witnessed: omitting it fails closed
    for (const name of unreferenced) {
      const run = makeFixture();
      run.steps = run.steps.filter((s) => s.name !== name);
      const res = evaluateFormalAssertions(id, run);
      assert.equal(res.ok, false, `${id}: omitting unreferenced step ${name} must fail closed`);
      assert.ok(res.errors.some((e) => e.includes('missing step result') && e.includes(name)), `${id}/${name}: ${JSON.stringify(res.errors)}`);
    }
    // ok=false on an unreferenced step fails closed
    for (const name of unreferenced.slice(0, 3)) {
      const run = makeFixture();
      stepRecord(run, name).ok = false;
      const res = evaluateFormalAssertions(id, run);
      assert.equal(res.ok, false, `${id}: ${name} ok=false must fail closed`);
      assert.ok(res.errors.some((e) => e.includes(`step ${name} failed (ok=false)`)), `${id}/${name}: ${JSON.stringify(res.errors)}`);
    }
    // duplicate unreferenced step fails closed ("exactly once")
    {
      const run = makeFixture();
      run.steps.push(clone(stepRecord(run, unreferenced[0])));
      const res = evaluateFormalAssertions(id, run);
      assert.equal(res.ok, false, `${id}: duplicate ${unreferenced[0]} must fail closed`);
      assert.ok(res.errors.some((e) => e.includes('duplicate step result') && e.includes(unreferenced[0])));
    }
    // ok omitted (undefined) is tolerated (ok !== false): only an explicit false fails
    {
      const run = makeFixture();
      delete stepRecord(run, unreferenced[0]).ok;
      const res = evaluateFormalAssertions(id, run);
      assert.equal(res.ok, true, `${id}: ok!==false must still pass: ${JSON.stringify(res.errors)}`);
    }
    // malformed step entries fail closed
    {
      const run = makeFixture();
      run.steps.push(null);
      const res = evaluateFormalAssertions(id, run);
      assert.equal(res.ok, false);
      assert.ok(res.errors.some((e) => e.includes('must be a plain object with a string name')));
    }
  }
  // boxhead 6-point hover track: the full 11-step hover/wait set is witnessed
  const hoverNames = ['hover-help-1', 'hover-wait-1', 'hover-help-2', 'hover-wait-2', 'hover-help-3', 'hover-wait-3', 'hover-help-4', 'hover-wait-4', 'hover-help-5', 'hover-wait-5', 'hover-help-6'];
  const runHover = boxheadPassingRunResult();
  runHover.steps = runHover.steps.filter((s) => !hoverNames.includes(s.name));
  const resHover = evaluateFormalAssertions('boxhead', runHover);
  assert.equal(resHover.ok, false);
  for (const name of hoverNames) assert.ok(resHover.errors.some((e) => e.includes(name)), `missing hover step ${name} must be reported`);
  // clash hover-card is witnessed too
  const runClashHover = clashPassingRunResult();
  runClashHover.steps = runClashHover.steps.filter((s) => s.name !== 'hover-card');
  const resClashHover = evaluateFormalAssertions('clash-royale', runClashHover);
  assert.equal(resClashHover.ok, false);
  assert.ok(resClashHover.errors.some((e) => e.includes('hover-card')));
});

test('M350: assertion mutation teeth — deck cards, battle/HUD state, pause cycle and clean quit regress', () => {
  const mutateClash = (fn) => {
    const run = clashPassingRunResult();
    fn(run);
    return evaluateFormalAssertions('clash-royale', run);
  };
  // deck cards threshold semantics: 20 passes, 19 fails; count text mismatch fails
  let run = clashPassingRunResult();
  stepRecord(run, 'deck-ready').snapshot.probes.deckState.collectionCards = 20;
  assert.equal(evaluateFormalAssertions('clash-royale', run).ok, true, '>=20 cards must pass (baseline 22 metadata only)');
  stepRecord(run, 'deck-ready').snapshot.probes.deckState.collectionCards = 19;
  assert.equal(evaluateFormalAssertions('clash-royale', run).ok, false);
  stepRecord(run, 'deck-ready').snapshot.probes.deckState.collectionCards = '22';
  assert.equal(evaluateFormalAssertions('clash-royale', run).ok, false, 'string count must not coerce');
  run = clashPassingRunResult();
  stepRecord(run, 'deck-ready').snapshot.probes.deckState.collectionCountText = '21';
  assert.equal(evaluateFormalAssertions('clash-royale', run).ok, false);

  // battle / pause / quit mutations
  assert.equal(mutateClash((r) => { stepRecord(r, 'battle-ready').snapshot.probes.battleState.battleVisible = false; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'battle-ready').snapshot.probes.battleState.handCards = 3; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'battle-ready').snapshot.probes.battleState.elixirSegments = 9; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'battle-ready').snapshot.probes.battleState.timerText = 'bad'; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'battle-countdown-wait').snapshot.probes.battleState.countdownHidden = false; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'select-card').snapshot.probes.battleState.selectedCards = 0; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'select-card').snapshot.probes.battleState.placing = false; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'clear-selection').snapshot.probes.battleState.pauseModalHidden = false; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'pause-battle').snapshot.probes.battleState.pauseModalHidden = true; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'resume-battle').snapshot.probes.battleState.pauseModalHidden = false; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'pause-again').snapshot.probes.battleState.pauseModalHidden = true; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'title-again').snapshot.probes.battleState.battleVisible = true; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'steady-deck-ready').snapshot.probes.deckState.deckVisible = false; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'filter-spell').snapshot.probes.deckState.collectionCards = 4; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'deck-ready').snapshot.probes.deckState.slotCards = 7; }).ok, false);
  assert.equal(mutateClash((r) => { stepRecord(r, 'title-again').snapshot.probes.deckState.titleHidden = true; }).ok, false);
});

test('M350: boxhead assertion mutation teeth — hasModal readback, HUD/canvas geometry, pause/confirm/quit clean', () => {
  const run0 = boxheadPassingRunResult();
  assert.equal(evaluateFormalAssertions('boxhead', run0).ok, true);
  const evalMut = (fn) => {
    const run = boxheadPassingRunResult();
    fn(run);
    return evaluateFormalAssertions('boxhead', run);
  };
  // hasModal needs direct DOM readback with visible sheet + positive width/height
  let res = evalMut((r) => { delete stepRecord(r, 'help-open').domReadback; });
  assert.equal(res.ok, false);
  assert.ok(res.assertions.find((a) => a.id === 'bh-help-modal').problems.some((p) => p.includes('missing domReadback')));
  res = evalMut((r) => { stepRecord(r, 'help-open').domReadback.modal.hasModal = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'help-open').domReadback.modal.openModals[0].sheet.rect.width = 0; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'help-open').domReadback.modal.openModals[0].sheet.rect.height = 0; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'help-open').domReadback.modal.openModals[0].sheet.visible = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'help-open').domReadback.modal.openModals[0].id = 'm-scores'; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'help-open').snapshot.probes.modalState.boxHelp = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'close-help').domReadback.modal.hasModal = true; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'close-help').domReadback.modal.openCount = 1; });
  assert.equal(res.ok, false);
  // domReadbacks map carrier is accepted too
  let run = boxheadPassingRunResult();
  const dropped = stepRecord(run, 'help-open').domReadback;
  delete stepRecord(run, 'help-open').domReadback;
  run.domReadbacks = { 'help-open': dropped };
  assert.equal(evaluateFormalAssertions('boxhead', run).ok, true, 'domReadbacks map is an accepted carrier');
  // HUD visibility / canvas geometry / slots / text formats
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').snapshot.probes.hudState.hudVisible = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').snapshot.probes.hudState.inGame = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').snapshot.probes.hudState.slots = 9; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').snapshot.probes.hudState.timeText = 'bad'; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').domReadback.canvas.backingWidth = 391; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').domReadback.canvas.backingHeight = 293; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').domReadback.canvas.backingScaleMatches = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').domReadback.canvas.matchedBackingScale = 0.5; });
  assert.equal(res.ok, false);
  res = evalMut((r) => {
    const canvas = stepRecord(r, 'in-game-ready').domReadback.canvas;
    // Mismatched pair inside the allowed ranges must still fail via the scale policy.
    canvas.backingWidth = 280;
    canvas.backingHeight = 292;
    canvas.matchedBackingScale = null;
    canvas.backingScaleMatches = false;
  });
  assert.equal(res.ok, false);
  assert.ok(res.assertions.find((a) => a.id === 'bh-in-game-hud').problems.some((p) => p.includes('canvas.backingScaleMatches')));
  // Adaptive quality tier2 (280x210 = floor(390*0.72) x floor(292.5*0.72)) is accepted when the scale policy matches.
  res = evalMut((r) => {
    const canvas = stepRecord(r, 'in-game-ready').domReadback.canvas;
    canvas.backingWidth = 280;
    canvas.backingHeight = 210;
    canvas.attrWidth = 280;
    canvas.attrHeight = 210;
    canvas.matchedBackingScale = 0.72;
    canvas.backingScaleMatches = true;
  });
  assert.equal(res.ok, true, `tier2 adaptive backing must pass: ${JSON.stringify(res.assertions.filter((a) => !a.ok))}`);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').domReadback.canvas.rect.height = 844; });
  assert.equal(res.ok, false, 'non-letterboxed canvas height must fail');
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').domReadback.hud.display = 'none'; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').domReadback.hud.missingChildren = ['#h-time']; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'in-game-ready').domReadback.rootClasses = ['menu-open']; });
  assert.equal(res.ok, false);
  // lobby / pause / confirm / quit
  res = evalMut((r) => { stepRecord(r, 'lobby-ready').snapshot.probes.lobbyState.mapCards = 17; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'toggle-adv-on').snapshot.probes.lobbyState.advExpanded = 'false'; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'pause-ready').snapshot.probes.pauseState.pauseVisible = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'resume-game').snapshot.probes.hudState.pauseHidden = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'pause-again').snapshot.probes.pauseState.pauseVisible = false; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'confirm-ready').domReadback.modal.openModals[0].sheet.rect.height = 0; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'title-again').snapshot.probes.hudState.hudVisible = true; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'title-again').domReadback.screens.hud.display = 'block'; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'title-again').domReadback.rootClasses = ['in-game']; });
  assert.equal(res.ok, false);
  res = evalMut((r) => { stepRecord(r, 'title-again').domReadback.modal.hasModal = true; });
  assert.equal(res.ok, false);
});

test('M350: seed readback, pageErrors and travel mutations fail closed inside evaluateFormalAssertions', () => {
  // clash seed mutations
  for (const mutate of [
    (r) => { r.seedReadback = { ...r.seedReadback, seed: 123 }; },
    (r) => { r.seedReadback = { ...r.seedReadback, algorithm: 'mulberry32' }; },
    (r) => { r.seedReadback = { ...r.seedReadback, mathRandomReplaced: false }; },
    (r) => { r.seedReadback = { ...r.seedReadback, peekNext: 0.5 }; },
    (r) => { delete r.seedReadback; },
  ]) {
    const run = clashPassingRunResult();
    mutate(run);
    const res = evaluateFormalAssertions('clash-royale', run);
    assert.equal(res.ok, false);
    assert.equal(res.assertions.find((a) => a.id === 'cr-seed-readback').ok, false);
  }
  // boot.seedReadback carrier is accepted
  let run = clashPassingRunResult();
  const seed = run.seedReadback;
  delete run.seedReadback;
  run.boot = { seedReadback: seed };
  assert.equal(evaluateFormalAssertions('clash-royale', run).ok, true);
  // pageErrors: missing, non-empty, wrong type, segment map non-empty
  for (const mutate of [
    (r) => { delete r.pageErrors; },
    (r) => { r.pageErrors = null; },
    (r) => { r.pageErrors = [{ message: 'boom' }]; },
    (r) => { r.pageErrors = 'none'; },
    (r) => { r.pageErrorsBySegment = { 'cold-deck': [{ message: 'x' }] }; },
    (r) => { r.pageErrorsBySegment = { 'cold-deck': null }; },
    (r) => { r.pageErrorsTotal = 1; },
  ]) {
    const r = clashPassingRunResult();
    mutate(r);
    const res = evaluateFormalAssertions('clash-royale', r);
    assert.equal(res.ok, false);
    assert.equal(res.assertions.find((a) => a.id === 'cr-page-errors-zero').ok, false);
  }
  // travel mutations
  for (const mutate of [
    (r) => { delete r.travel; },
    (r) => { delete r.travel['cr-deck-travel-touch']; },
    (r) => { delete r.travel['cr-deck-travel-js']; },
    (r) => { r.travel['cr-deck-travel-touch'].auditTravelPx = 600; }, // ratio 0.857
    (r) => { r.travel['cr-deck-travel-touch'].nativeTravelPx = 199; },
    (r) => { r.travel['cr-deck-travel-touch'].auditTravelPx = null; },
    (r) => {
      const pos = r.travel['cr-deck-travel-js'].positions;
      pos[pos.indexOf(Math.max(...pos))] += 1;
    },
    (r) => { r.travel['cr-deck-travel-js'].positions.pop(); },
    (r) => { r.travel['cr-deck-travel-touch'] = { nativeTravelPx: 700, auditTravelPx: 777 }; }, // boundary pass
  ]) {
    const r = clashPassingRunResult();
    mutate(r);
    const res = evaluateFormalAssertions('clash-royale', r);
    const expectedPass = mutate.toString().includes('777');
    assert.equal(res.ok, expectedPass, `travel mutant pass expected=${expectedPass}: ${mutate.toString()}`);
    if (!expectedPass) assert.ok(res.assertions.some((a) => a.kind === 'travel-ratio' && !a.ok));
  }
});

// ---------------------------------------------------------------------------
// 9) Optional: selector/DOM facts against the real games checkout
// ---------------------------------------------------------------------------

test('M350: selectors and assertion facts match shipped game HTML/source (skips without games root)', (t) => {
  let root;
  try {
    root = resolveGamesRoot(undefined);
  } catch {
    t.skip('external games sibling/outer repo not present in this checkout');
    return;
  }
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const clashHtml = read('clash-royale/site/game.html');
  const clashMain = read('clash-royale/src/main.ts');
  const clashCards = read('clash-royale/src/core/cards.ts');
  const clashCss = read('clash-royale/site/ui/game.css');
  for (const needle of [
    'id="screen-title"', 'id="screen-deck"', 'id="screen-battle"', 'id="pause-modal"',
    'id="card-collection"', 'id="card-filters"', 'id="start-battle"', 'id="hand"', 'id="quit-battle-btn"',
    'data-action="deck"', 'data-action="play"', 'data-filter="spell"', 'data-filter="all"',
    'data-back="title"', 'id="collection-count"', 'id="pause-modal"', 'id="resume-btn"', 'id="restart-btn"',
  ]) {
    assert.ok(clashHtml.includes(needle), `clash game.html must contain ${needle}`);
  }
  assert.equal((clashHtml.match(/<i><\/i>/g) || []).length >= 10, true, '#elixir-bar has 10 <i> segments');
  assert.ok(clashMain.includes("el.hidden = key !== name"), 'showScreen toggles hidden');
  assert.ok(clashMain.includes('el.dataset.cardId = card.id'), 'collection cards carry data-card-id');
  assert.ok(clashMain.includes('el.dataset.slot = String(i)'), 'deck slots carry data-slot');
  assert.ok(clashMain.includes("document.body.classList.toggle('placing', event.index >= 0)"), 'selection toggles placing');
  assert.ok(clashMain.includes('pauseModal.hidden = false'));
  assert.ok(clashMain.includes('pauseModal.hidden = true'));
  assert.ok(clashMain.includes('enemyDeck = ENEMY_DECKS[Math.floor(Math.random() * ENEMY_DECKS.length)]'));
  assert.ok(clashCss.includes('.screen-panel {') && clashCss.includes('overflow-y: auto'), '#screen-deck scroll container CSS');
  // CARDS count 22, spells 3, DEFAULT_DECK 8, DECK_PRESETS 5
  const cardsBlock = clashCards.slice(clashCards.indexOf('export const CARDS'), clashCards.indexOf('export const DECK_PRESETS'));
  const cardIds = [...cardsBlock.matchAll(/^\s*id:\s*'[^']+',\s*name:/gm)];
  assert.equal(cardIds.length, 22, 'CARDS must have 22 entries');
  assert.equal((cardsBlock.match(/kind:\s*'spell'/g) || []).length, 3, 'CARDS must have 3 spell cards');
  const deckLine = clashCards.match(/export const DEFAULT_DECK = (\[[^\]]+\])/);
  assert.ok(deckLine);
  assert.equal(vm.runInNewContext(deckLine[1]).length, 8, 'DEFAULT_DECK has 8 cards');
  const presetsBlock = clashCards.slice(clashCards.indexOf('export const DECK_PRESETS'), clashCards.indexOf('export const DECK_PRESETS') + 2000);
  assert.ok((presetsBlock.match(/id:\s*'[^']+',\s*name:/g) || []).length >= 5, 'DECK_PRESETS has 5 presets');

  const bhHtml = read('boxhead/site/game.html');
  const bhCore = read('boxhead/site/ui/core.js');
  const bhMenu = read('boxhead/site/ui/menu.js');
  const bhHud = read('boxhead/site/ui/hud.js');
  const bhCss = read('boxhead/site/ui/game.css');
  const bhDemo = read('boxhead/src/demo/gameDemo.ts');
  const bhGame = read('boxhead/src/game/Game.ts');
  for (const needle of [
    'id="scr-title"', 'id="scr-play"', 'id="main-menu"', 'id="m-help"', 'id="m-settings"', 'id="m-scores"',
    'id="m-confirm"', 'id="confirm-ok"', 'id="set-tabs"', 'data-tab="game"', 'data-act="help"', 'data-act="settings"',
    'data-act="scores"', 'data-act="play"', 'id="adv-toggle"', 'id="adv-panel"', 'id="start-btn"', 'id="hud"',
    'id="h-slots"', 'id="h-score"', 'id="h-time"', 'id="h-wave"', 'id="h-zombies"', 'id="h-p1-weapon"',
    'id="h-p1-ammo"', 'id="h-p1-hp"', 'id="pause"', 'data-act="resume"', 'data-act="quit"',
  ]) {
    assert.ok(bhHtml.includes(needle), `boxhead game.html must contain ${needle}`);
  }
  assert.equal((bhHtml.match(/<button class="mi[^>]*data-act=/g) || []).length >= 6, true, '#main-menu has 6 buttons');
  assert.ok(bhCss.includes('[hidden] { display: none !important; }'));
  assert.ok(bhCss.includes('html.in-game .hud { display: block; }'));
  assert.ok(bhCss.includes('html.in-game #menu { display: none; }'));
  assert.ok(bhCss.includes('.modal {') && bhCss.includes('.sheet {'));
  assert.ok(bhCore.includes('el.hidden = false') && bhCore.includes('BH.modal'), 'modal open toggles hidden');
  assert.ok(bhCore.includes('modalStack'), 'modal stack tracks open modals');
  assert.ok(bhHud.includes("case 'resume': game.setPaused(false)"), 'resume button handler');
  assert.ok(bhHud.includes('BH.confirm('), 'quit opens confirm modal');
  assert.ok(bhDemo.includes('GAME_ASPECT = 4 / 3'));
  assert.ok(bhDemo.includes('renderer.setSize(v.w, v.h)'), 'letterboxed stage size');
  assert.ok(bhDemo.includes("root.classList.add('in-game')"));
  assert.ok(bhDemo.includes("renderer.domElement.id = 'stage'"), '#stage canvas is created by gameDemo');
  assert.ok(bhGame.includes('KeyP') && bhGame.includes('Escape'), 'Escape toggles pause');
  assert.ok(bhMenu.includes('BH.CHARS') && bhMenu.includes('BH.LEVELS'));
  const keyWeapons = bhGame.match(/const KEY_WEAPONS[^=]*=\s*(\[[^\]]+\])/);
  assert.ok(keyWeapons, 'KEY_WEAPONS declaration');
  assert.equal(vm.runInNewContext(keyWeapons[1]).length, 10, 'KEY_WEAPONS -> 10 #h-slots .slot');
  // Every formal step selector/expect must be grounded in the shipped game
  // source/HTML. Per-game explicit allowlists are compared by set equality, so
  // any new, renamed or typo'd selector fails closed; each selector's id /
  // attribute / class fragments are then checked against the original source.
  const bounded = (html, startMarker, endMarker, label) => {
    const start = html.indexOf(startMarker);
    assert.ok(start >= 0, `${label}: missing ${startMarker}`);
    const end = html.indexOf(endMarker, start + startMarker.length);
    assert.ok(end > start, `${label}: missing ${endMarker} after ${startMarker}`);
    return html.slice(start, end);
  };
  const clashGrounding = {
    '#main-menu [data-action="deck"]': () => {
      const nav = bounded(clashHtml, 'id="main-menu"', '</nav>', '#main-menu');
      assert.ok(nav.includes('data-action="deck"'), '#main-menu [data-action="deck"] button in game.html');
    },
    '#main-menu [data-action="play"]': () => {
      const nav = bounded(clashHtml, 'id="main-menu"', '</nav>', '#main-menu');
      assert.ok(nav.includes('data-action="play"'), '#main-menu [data-action="play"] button in game.html');
    },
    '#card-collection > [data-card-id]': () => {
      assert.ok(clashHtml.includes('id="card-collection"'), '#card-collection in clash game.html');
      assert.ok(clashMain.includes('cardCollection.appendChild(el)'), 'collection cards appended into #card-collection');
      assert.ok(clashMain.includes('el.dataset.cardId = card.id'), 'collection cards carry data-card-id');
    },
    '#card-filters button[data-filter="spell"]': () => {
      const tabs = bounded(clashHtml, 'id="card-filters"', '</div>', '#card-filters');
      assert.ok(tabs.includes('<button data-filter="spell"'), '#card-filters has a spell filter button');
    },
    '#card-filters button[data-filter="all"]': () => {
      const tabs = bounded(clashHtml, 'id="card-filters"', '</div>', '#card-filters');
      assert.ok(tabs.includes('<button data-filter="all"'), '#card-filters has an all filter button');
    },
    '#screen-deck [data-back="title"]': () => {
      const deck = bounded(clashHtml, 'id="screen-deck"', '</section>', '#screen-deck');
      assert.ok(deck.includes('data-back="title"'), '#screen-deck has a [data-back="title"] back button');
    },
    '#screen-title': () => assert.ok(clashHtml.includes('id="screen-title"'), '#screen-title in clash game.html'),
    '#start-battle': () => assert.ok(clashHtml.includes('id="start-battle"'), '#start-battle in clash game.html'),
    '#hand > .card': () => {
      assert.ok(clashHtml.includes('id="hand"'), '#hand in clash game.html');
      assert.ok(/btn\.className = `card rarity-/.test(clashMain), 'hand cards use class "card"');
    },
    '#quit-battle-btn': () => assert.ok(clashHtml.includes('id="quit-battle-btn"'), '#quit-battle-btn in clash game.html'),
  };
  const bhModalBlock = (id) => {
    const start = bhHtml.indexOf(`<div class="modal" id="${id}"`);
    assert.ok(start >= 0, `boxhead game.html must declare modal ${id}`);
    const next = bhHtml.indexOf('<div class="modal"', start + 1);
    return bhHtml.slice(start, next === -1 ? bhHtml.length : next);
  };
  const bhSheet = (id) => {
    const block = bhModalBlock(id);
    const sheet = new RegExp(`^<div class="modal" id="${id}"[^>]*>\\s*<div class="sheet(?:\\s[^"]*)?">`);
    assert.ok(sheet.test(block), `#${id} must contain a direct .sheet container`);
    return block;
  };
  const bhCloseButton = (id) => {
    const block = bhModalBlock(id);
    assert.ok(/<button[^>]*\sdata-close(\s|>)/.test(block), `#${id} contains a [data-close] button`);
  };
  const bhMenuAction = (act) => {
    const nav = bounded(bhHtml, 'id="main-menu"', '</nav>', '#main-menu');
    assert.ok(nav.includes(`data-act="${act}"`), `#main-menu [data-act="${act}"] button in game.html`);
  };
  const bhPauseBlock = () => bounded(bhHtml, 'class="overlay" id="pause"', 'id="results"', '#pause');
  const boxheadGrounding = {
    [BOXHEAD_STAGE_LOCK_SELECTOR]: () => {
      assert.ok(bhDemo.includes("renderer.domElement.id = 'stage'"), '#stage canvas is created by gameDemo');
      assert.ok(bhDemo.includes('renderer.setSize(v.w, v.h)'), 'letterboxed stage size');
      assert.ok(bhDemo.includes('GAME_ASPECT = 4 / 3'), '4:3 stage aspect');
      assert.equal(M2_VIEWPORT.width, 390, 'letterboxed stage width equals viewport width');
      assert.equal(M2_VIEWPORT.height, 844, 'viewport height');
      // Adaptive quality tiers from gameDemo.ts QUALITY (scale * viewport width, floored by Three setSize).
      const qualityBlock = bhDemo.slice(bhDemo.indexOf('const QUALITY = ['), bhDemo.indexOf('];', bhDemo.indexOf('const QUALITY = [')));
      for (const needle of ['scale: 1', 'scale: 0.85', 'scale: 0.72', 'scale: 0.6']) {
        assert.ok(qualityBlock.includes(needle), `gameDemo QUALITY must declare ${needle}`);
      }
      assert.equal(BOXHEAD_STAGE_LOCK_SELECTOR, '#stage[width="390"], #stage[width="331"], #stage[width="280"], #stage[width="234"]');
      assert.ok(BOXHEAD_STAGE_LOCK_SELECTOR.split(', ').includes('#stage[width="390"]'), 'keeps the M310 tier0 selector alternative');
      assert.deepEqual([...BOXHEAD_CANVAS_QUALITY_SCALES], [1, 0.85, 0.72, 0.6]);
      assert.equal(JSON.stringify(FORMAL_DOM_READBACK_SPECS.boxhead.canvasBackingScales), JSON.stringify([1, 0.85, 0.72, 0.6]));
    },
    '#main-menu [data-act="help"]': () => bhMenuAction('help'),
    '#m-help .sheet': () => { bhSheet('m-help'); },
    '#m-help [data-close]': () => bhCloseButton('m-help'),
    '#main-menu [data-act="settings"]': () => bhMenuAction('settings'),
    '#set-tabs button[data-tab="game"]': () => {
      const tabs = bounded(bhHtml, 'id="set-tabs"', '</div>', '#set-tabs');
      assert.ok(tabs.includes('<button data-tab="game"'), '#set-tabs has a game tab button');
    },
    '#m-settings [data-close]': () => bhCloseButton('m-settings'),
    '#main-menu [data-act="scores"]': () => bhMenuAction('scores'),
    '#m-scores [data-close]': () => bhCloseButton('m-scores'),
    '#main-menu [data-act="play"]': () => bhMenuAction('play'),
    '#start-btn': () => assert.ok(bhHtml.includes('id="start-btn"'), '#start-btn in boxhead game.html'),
    '#adv-toggle': () => assert.ok(bhHtml.includes('id="adv-toggle"'), '#adv-toggle in boxhead game.html'),
    '#hud': () => assert.ok(bhHtml.includes('id="hud"'), '#hud in boxhead game.html'),
    '#pause [data-act="resume"]': () => {
      assert.ok(/<button[^>]*\sdata-act="resume"/.test(bhPauseBlock()), '#pause has a [data-act="resume"] button');
    },
    '#pause': () => assert.ok(bhHtml.includes('id="pause"'), '#pause in boxhead game.html'),
    '#pause [data-act="quit"]': () => {
      assert.ok(/<button[^>]*\sdata-act="quit"/.test(bhPauseBlock()), '#pause has a [data-act="quit"] button');
    },
    '#m-confirm .sheet': () => { bhSheet('m-confirm'); },
    '#confirm-ok': () => {
      const block = bhModalBlock('m-confirm');
      assert.ok(block.includes('id="confirm-ok"'), '#m-confirm contains #confirm-ok');
    },
    '#scr-title': () => assert.ok(bhHtml.includes('id="scr-title"'), '#scr-title in boxhead game.html'),
  };
  const collectStepSelectors = (steps) => {
    const out = new Set();
    for (const s of steps) {
      if (s.selector) out.add(s.selector);
      if (s.expect) out.add(s.expect);
    }
    return out;
  };
  const clashObserved = collectStepSelectors(getFormalSteps('clash-royale'));
  assert.deepEqual([...clashObserved].sort(), Object.keys(clashGrounding).sort(),
    'clash step selectors/expects must equal the pinned grounded allowlist (add grounding for any new selector)');
  for (const ground of Object.values(clashGrounding)) ground();
  const boxheadObserved = collectStepSelectors(getFormalSteps('boxhead'));
  assert.deepEqual([...boxheadObserved].sort(), Object.keys(boxheadGrounding).sort(),
    'boxhead step selectors/expects must equal the pinned grounded allowlist (add grounding for any new selector)');
  for (const ground of Object.values(boxheadGrounding)) ground();
});

// M384: pure-Node toothy tests for the M2 formal P0 trajectory source wired
// into tools/m2/local-dual-run.mjs (M350 formal-trajectories.mjs consumer
// adapter + evaluateFormalAssertions + per-step DOM/seed readback + M371
// five-channel collector). No Chrome/Playwright is launched: a Playwright-
// shaped fake browser with EventEmitter pages drives the real ABBA runner end
// to end, and in-page helpers are exercised for real in isolated vm contexts.
// Temp out dirs are removed; nothing is written under audit/reports/.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  LOCAL_DUAL_RUN_SCHEMA_VERSION,
  LOCAL_DUAL_FORMAL_SCHEMA_VERSION,
  M310_TRAJECTORY_SOURCE,
  FORMAL_TRAJECTORY_SOURCE,
  FORMAL_DUAL_HELPERS_GLOBAL,
  FORMAL_SPEC_SIDECAR_KEYS,
  resolveTrajectorySource,
  isFormalSpec,
  validateFormalSpecSidecar,
  buildFormalGameSpec,
  resolveFormalSeedScript,
  buildFormalHelperScript,
  formalDualReadSeedInPage,
  formalDualCollectDomReadbackInPage,
  formalDualMeasureJsScrollInPage,
  buildFormalTravelPlan,
  buildFormalArmRunResult,
  evaluateFormalDualGame,
  buildFormalEvaluationSection,
  renderFormalEvaluationMarkdown,
  runLocalDualRun,
  parseArgs,
  LOCAL_DUAL_RUN_USAGE,
} from '../../tools/m2/local-dual-run.mjs';
import {
  M2_FORMAL_DOM_READBACK_VERSION,
  M2_FORMAL_EVALUATION_SCHEMA_VERSION,
  M2_FORMAL_SEED,
  M2_FORMAL_PREFERRED_GAMES,
  CLASH_JS_SCROLL_PLAN,
  CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED,
  seedInitScriptSource,
  lcgNext,
  verifySeedReadback,
  getFormalSteps,
  getFormalAssertions,
  getFormalTravelAssertions,
  getFormalTrajectory,
  toFormalConsumerAdapter,
} from '../../tools/m2/formal-trajectories.mjs';
import {
  OPTIN_DUAL_ARMS,
  M2_OPTIN_PAGEERROR_CHANNELS,
} from '../../tools/m2/optin-arm.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const LOCAL_RUN_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'local-dual-run.mjs');
const LOCAL_RUN_SRC = fs.readFileSync(LOCAL_RUN_PATH, 'utf8');
const BUNDLE = 'globalThis.__auditOptinReadback = () => ({ installed: true, tierCounts: { l1: 1 }, fallbackEventsByReason: { OTHER: 0 } });';
const SCHEDULE = ['native', 'opt-in', 'opt-in-again', 'native-again'];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function tmpDir(t, prefix = 'm384-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// Seed readback fixtures (same shape as seedInitScriptSource readback)
// ---------------------------------------------------------------------------

function makeSeedReadbackForSeed(seed, draws = 0) {
  let state = seed >>> 0;
  for (let i = 0; i < draws; i += 1) state = lcgNext(state);
  return {
    seed,
    algorithm: 'lcg-1664525-1013904223',
    installed: true,
    mathRandomReplaced: true,
    originalPreserved: true,
    state,
    draws,
    bootFirstPeek: lcgNext(seed) / 4294967296,
    peekNext: lcgNext(state) / 4294967296,
  };
}

function makeSeedReadback(draws = 0) {
  return makeSeedReadbackForSeed(M2_FORMAL_SEED, draws);
}

assert.equal(verifySeedReadback(makeSeedReadback(0)).ok, true);
assert.equal(verifySeedReadback(makeSeedReadback(7)).ok, true);
assert.equal(verifySeedReadback(makeSeedReadbackForSeed(42, 0)).ok, false, 'fixture teeth: wrong seed must fail verification');

// ---------------------------------------------------------------------------
// Synthetic probe/readback fixtures (mirror M350/M358 shapes; evaluator only)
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

function fixtureProbesFor(gameId, stepName) {
  if (gameId === 'boxhead') {
    return clone(BOXHEAD_PROBES[stepName] || {
      titleState: { boxTitleActive: true, mainMenuButtons: 6 },
      hudState: { inGame: false, hudVisible: false },
    });
  }
  return clone(CLASH_PROBES[stepName] || {
    deckState: { deckVisible: false, titleHidden: false },
    battleState: { battleVisible: false, pauseModalHidden: true },
  });
}

function fixtureReadbackFor(gameId, stepName, stepIndex) {
  if (gameId === 'boxhead') return clone(BOXHEAD_READBACKS[stepName] || boxheadReadback({}));
  return clashReadback(stepIndex);
}

function fixtureSnapshotFor(gameId, stepName) {
  return {
    version: 'm2-snapshot/1',
    probes: fixtureProbesFor(gameId, stepName),
    screens: { '#screen': { hidden: false, childCount: 1 } },
    url: `http://127.0.0.1:0/${gameId}/game.html`,
  };
}

const STEP_NAMES = Object.freeze({
  'clash-royale': Object.freeze(getFormalSteps('clash-royale').map((s) => s.name)),
  boxhead: Object.freeze(getFormalSteps('boxhead').map((s) => s.name)),
});

// ---------------------------------------------------------------------------
// Synthetic arm trace fixtures for evaluateFormalDualGame (pure, no browser)
// ---------------------------------------------------------------------------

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

function defaultOptInReadback(arm) {
  if (arm === 'opt-in' || arm === 'opt-in-again') {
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

function makeTrace(gameId, arm, overrides = {}) {
  const stepDefs = getFormalSteps(gameId);
  const steps = stepDefs.map((stepDef, i) => ({
    index: i,
    name: stepDef.name,
    action: stepDef.action,
    ok: true,
    snapshot: fixtureSnapshotFor(gameId, stepDef.name),
    domReadback: fixtureReadbackFor(gameId, stepDef.name, i),
    seedReadback: clone(makeSeedReadback(i)),
    seedReadbackOk: true,
  }));
  if (typeof overrides.mutateSteps === 'function') overrides.mutateSteps(steps);
  const optIn = arm === 'opt-in' || arm === 'opt-in-again';
  const verdict = optIn
    ? { arm, installStatus: 'installed', ok: true, installError: null, tierCounts: { l1: 2, l2: 0, l3: 0, kernelSteps: 0 }, fallbackEventsByReason: { BRIDGE_REJECT: 0, CIRCUIT_OPEN: 0 }, stats: { l1Writes: 2 }, problems: [] }
    : { arm, installStatus: 'not-applicable', ok: true, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null, problems: [] };
  const trace = {
    gameId,
    arm,
    role: optIn ? 'opt-in' : 'native',
    steps,
    pageErrors: [],
    consoleErrors: [],
    flowError: null,
    completedArm: true,
    expectedSteps: steps.length,
    eventTap: defaultTap(),
    optInReadback: defaultOptInReadback(arm),
    optInInstall: verdict,
    optInStats: optIn ? { tierCounts: verdict.tierCounts, fallbackEventsByReason: verdict.fallbackEventsByReason, stats: verdict.stats } : null,
    optInArmOk: true,
    installStatus: verdict.installStatus,
    installError: null,
    trajectorySource: FORMAL_TRAJECTORY_SOURCE,
    trajectoryId: getFormalTrajectory(gameId).id,
    seedInitScriptSource: 'spec.seedInitScript',
    ready: { selector: null, ok: true, error: null },
    bootSeedReadback: clone(makeSeedReadback(0)),
    seedReadback: clone(makeSeedReadback(steps.length - 1)),
    domReadbackMissingSteps: [],
    seedReadbackFailedSteps: [],
    travel: overrides.travel || {},
    travelPx: overrides.travelPx || {},
    travelDiagnostics: { measured: {}, assertions: {}, touch: {} },
    pageErrorCollector: {
      status: 'collected',
      schemaVersion: 'm2-pageerror-collector/1',
      measuredChannels: [...M2_OPTIN_PAGEERROR_CHANNELS],
      unmeasuredChannels: [],
      unmeasuredReasons: {},
      errors: [],
      pageErrorsSource: 'collector',
    },
  };
  for (const channel of M2_OPTIN_PAGEERROR_CHANNELS) trace[channel] = [];
  if (overrides.trace) Object.assign(trace, overrides.trace);
  return trace;
}

function makeArms(gameId, overridesByArm = {}) {
  const arms = {};
  for (const arm of OPTIN_DUAL_ARMS) {
    const base = { ...(overridesByArm[arm] || overridesByArm.default || {}) };
    if (gameId === 'clash-royale') {
      if (base.travel === undefined) base.travel = { 'cr-deck-travel-js': { positions: CLASH_JS_SCROLL_PLAN.positions.slice() } };
      if (base.travelPx === undefined) base.travelPx = { 'cr-deck-travel-touch': arm.startsWith('opt-in') ? 250 : 240 };
    }
    arms[arm] = makeTrace(gameId, arm, base);
  }
  return arms;
}

function gameFailures(gameResult) {
  return gameResult.stats.failedAssertionIds;
}

// ---------------------------------------------------------------------------
// Pure spec / sidecar / seeding / in-page helper tests
// ---------------------------------------------------------------------------

test('M384 formal spec: buildFormalGameSpec mirrors the M350 consumer adapter for both games and stays JSON-serializable', () => {
  for (const gameId of M2_FORMAL_PREFERRED_GAMES) {
    const adapter = toFormalConsumerAdapter(gameId);
    const spec = buildFormalGameSpec(gameId);
    assert.equal(Object.isFrozen(spec), true);
    assert.equal(spec.id, gameId);
    assert.equal(spec.entry, adapter.gameSpec.entry);
    assert.equal(spec.readySelector, adapter.gameSpec.readySelector);
    assert.equal(spec.trajectorySource, FORMAL_TRAJECTORY_SOURCE);
    assert.equal(spec.formalTrajectoryId, adapter.trajectoryId);
    assert.equal(spec.trajectoryId, adapter.trajectoryId);
    assert.equal(spec.seedInitScript, adapter.seedInitScript);
    assert.equal(spec.seedReadbackGlobal, adapter.seedReadbackGlobal);
    assert.deepEqual(spec.domReadbackSpec, adapter.domReadbackSpec);
    assert.deepEqual(spec.assertions, adapter.assertions);
    assert.deepEqual(spec.travelAssertions, adapter.travelAssertions);
    assert.deepEqual(spec.scrollPlans, adapter.scrollPlans);
    assert.deepEqual(spec.probes, [...adapter.gameSpec.probes]);
    assert.deepEqual(spec.screenSelectors, [...adapter.gameSpec.screenSelectors]);
    assert.deepEqual(spec.steps, adapter.gameSpec.steps);
    assert.equal(spec.steps.length, getFormalSteps(gameId).length);
    assert.equal(spec.baseStepCount, getFormalSteps(gameId).length);
    assert.equal(spec.extendedStepCount, spec.steps.length);
    const side = validateFormalSpecSidecar(gameId, spec);
    assert.equal(side.ok, true, JSON.stringify(side.errors));
    assert.deepEqual(side.errors, []);
    assert.equal(side.trajectoryId, adapter.trajectoryId);
    // JSON round-trip must be accepted (plain data, no functions/closures).
    const roundTripped = JSON.parse(JSON.stringify(spec));
    assert.equal(validateFormalSpecSidecar(gameId, roundTripped).ok, true, 'JSON round-tripped formal spec validates');
    assert.equal(isFormalSpec(spec), true);
  }
  const extended = buildFormalGameSpec('boxhead', { extraSteps: { boxhead: [{ name: 'extra-tail', action: 'waitMs', ms: 10 }] } });
  assert.equal(extended.steps.length, getFormalSteps('boxhead').length + 1);
  assert.equal(extended.steps[extended.steps.length - 1].name, 'extra-tail');
  assert.throws(() => buildFormalGameSpec('boxhead', { extraSteps: { boxhead: [{ name: 'title-stable', action: 'waitMs', ms: 10 }] } }), /duplicate step name/);
  assert.throws(() => buildFormalGameSpec('metro-dash'), /Unsupported M2 formal trajectory game/);
  assert.equal(FORMAL_SPEC_SIDECAR_KEYS.includes('assertions'), true);
  assert.equal(FORMAL_SPEC_SIDECAR_KEYS.includes('domReadbackSpec'), true);
});

test('M384 formal sidecar validation: missing/malformed/tampered sidecars fail closed with explicit codes', () => {
  const base = buildFormalGameSpec('clash-royale');
  const mutate = (fn) => {
    const copy = clone(base);
    fn(copy);
    return validateFormalSpecSidecar('clash-royale', copy);
  };
  assert.ok(mutate((s) => { delete s.assertions; }).errors.includes('assertions-missing'));
  assert.ok(mutate((s) => { s.assertions = 'not-an-array'; }).errors.includes('assertions-invalid'));
  assert.ok(mutate((s) => { s.assertions = []; }).errors.includes('assertions-empty'));
  assert.ok(mutate((s) => { s.assertions[0].id = 'tampered-id'; }).errors.includes('assertions-mismatch'));
  assert.ok(mutate((s) => { s.assertions[0].kind = 'menu-state'; }).errors.includes('assertions-mismatch'));
  assert.ok(mutate((s) => { delete s.seedInitScript; }).errors.includes('seed-init-script-missing'));
  assert.ok(mutate((s) => { s.seedInitScript = ''; }).errors.includes('seed-init-script-invalid'));
  assert.ok(mutate((s) => { s.seedInitScript = 'require("node:fs")'; }).errors.includes('seed-init-script-requires-node-builtin'));
  assert.ok(mutate((s) => { delete s.domReadbackSpec; }).errors.includes('dom-readback-spec-missing'));
  assert.ok(mutate((s) => { s.domReadbackSpec = []; }).errors.includes('dom-readback-spec-invalid'));
  assert.ok(mutate((s) => { s.domReadbackSpec.gameId = 'boxhead'; }).errors.includes('dom-readback-spec-game-mismatch'));
  assert.ok(mutate((s) => { delete s.travelAssertions; }).errors.includes('travel-assertions-missing'));
  assert.ok(mutate((s) => { s.travelAssertions[0].mode = 'js-scrollTop'; }).errors.includes('travel-assertions-mismatch'));
  assert.ok(mutate((s) => { delete s.scrollPlans; }).errors.includes('scroll-plans-missing'));
  assert.ok(mutate((s) => { delete s.scrollPlans['cr-deck-scroll-js-64']; }).errors.includes('scroll-plans-missing:cr-deck-scroll-js-64'));
  assert.ok(mutate((s) => { s.scrollPlans['cr-deck-scroll-js-64'].positions[3] += 1; }).errors.includes('scroll-plans-mismatch:cr-deck-scroll-js-64'));
  assert.ok(mutate((s) => { s.scrollPlans['cr-deck-scroll-js-64'].expectedTravelPx += 1; }).errors.includes('scroll-plans-mismatch:cr-deck-scroll-js-64'));
  assert.ok(mutate((s) => { s.trajectoryId = 'wrong-trajectory'; }).errors.includes('trajectory-id-mismatch:wrong-trajectory!=cr-60s-full-flow'));
  assert.ok(validateFormalSpecSidecar('metro-dash', base).errors.includes('unsupported-formal-game:metro-dash'));
  // boxhead declares no travel assertions / scroll plans: non-empty declarations mismatch.
  const box = buildFormalGameSpec('boxhead');
  const boxBad = clone(box);
  boxBad.travelAssertions = [clone(base.travelAssertions[0])];
  assert.ok(validateFormalSpecSidecar('boxhead', boxBad).errors.includes('travel-assertions-mismatch'));
  const boxBadPlan = clone(box);
  boxBadPlan.scrollPlans = { extra: { id: 'extra' } };
  const boxBadPlanResult = validateFormalSpecSidecar('boxhead', boxBadPlan);
  assert.equal(boxBadPlanResult.ok, false, 'unknown scroll plan keys are rejected as mismatch');
  assert.ok(boxBadPlanResult.errors.includes('scroll-plans-mismatch:extra'));
  assert.equal(validateFormalSpecSidecar('boxhead', box).ok, true);
  assert.equal(isFormalSpec(clone({ id: 'clash-royale', steps: [] })), false);
  assert.equal(isFormalSpec({ id: 'boxhead', steps: [], assertions: [] }), true);
  assert.equal(isFormalSpec({ id: 'boxhead', steps: [], trajectorySource: 'formal' }), true);
});

test('M384 trajectory source selection + formal seed script resolution', () => {
  assert.equal(resolveTrajectorySource({}), M310_TRAJECTORY_SOURCE);
  assert.equal(resolveTrajectorySource({ trajectorySource: 'formal' }), FORMAL_TRAJECTORY_SOURCE);
  assert.equal(resolveTrajectorySource({ trajectorySource: 'm310' }), M310_TRAJECTORY_SOURCE);
  assert.equal(resolveTrajectorySource({ formal: true }), FORMAL_TRAJECTORY_SOURCE);
  assert.throws(() => resolveTrajectorySource({ trajectorySource: 'bogus' }), /trajectorySource must be/);
  assert.equal(M310_TRAJECTORY_SOURCE, 'm310');
  assert.equal(FORMAL_TRAJECTORY_SOURCE, 'formal');

  const spec = buildFormalGameSpec('boxhead');
  const defaults = resolveFormalSeedScript(spec, undefined);
  assert.equal(defaults.script, spec.seedInitScript);
  assert.equal(defaults.source, 'spec.seedInitScript');
  const missing = resolveFormalSeedScript(clone({ id: 'boxhead' }), undefined);
  assert.equal(missing.script, null);
  assert.equal(missing.source, 'missing-spec-seedInitScript');
  const disabled = resolveFormalSeedScript(spec, null);
  assert.equal(disabled.script, null);
  assert.equal(disabled.source, 'disabled-by-seed-null');
  const override = resolveFormalSeedScript(spec, 42);
  assert.equal(override.script, seedInitScriptSource(42));
  assert.equal(override.source, 'seedInitScriptSource(42)');
  assert.match(override.script, /var seed=42>>>0/);
});

test('M384 in-page helpers: seed readback + direct DOM readback work for real in a vm sandbox and fail closed when helpers are missing', async () => {
  const helperScript = buildFormalHelperScript();
  assert.ok(helperScript.includes(FORMAL_DUAL_HELPERS_GLOBAL));
  assert.ok(helperScript.includes('readSeed'));
  assert.ok(helperScript.includes('collectDom'));

  // 1. Seed script + helper script: readback verifies and does not consume RNG.
  const seedSandbox = {};
  seedSandbox.globalThis = seedSandbox;
  vm.createContext(seedSandbox);
  vm.runInContext(seedInitScriptSource(M2_FORMAL_SEED), seedSandbox);
  vm.runInContext(helperScript, seedSandbox);
  const readOnce = vm.runInContext(`JSON.stringify((${String(formalDualReadSeedInPage)})())`, seedSandbox);
  assert.ok(typeof readOnce === 'string' && readOnce.length > 2, 'seed helper returned a readback in the sandbox');
  const readOnceHost = JSON.parse(readOnce);
  assert.equal(verifySeedReadback(readOnceHost).ok, true, JSON.stringify(verifySeedReadback(readOnceHost).problems));
  assert.equal(readOnceHost.seed, M2_FORMAL_SEED);
  assert.equal(readOnceHost.draws, 0);
  const readAgain = JSON.parse(vm.runInContext(`JSON.stringify((${String(formalDualReadSeedInPage)})())`, seedSandbox));
  assert.equal(readAgain.draws, 0, 'reading the seed hook must not consume the RNG stream');
  vm.runInContext('Math.random(); Math.random();', seedSandbox);
  const afterDraws = JSON.parse(vm.runInContext(`JSON.stringify((${String(formalDualReadSeedInPage)})())`, seedSandbox));
  assert.equal(afterDraws.draws, 2);
  assert.equal(verifySeedReadback(afterDraws).ok, true, 'state stays consistent with seed after 2 LCG draws');

  // 2. Direct DOM readback helper with a minimal fake document.
  const makeEl = (tag, props = {}) => ({
    tagName: tag,
    hidden: false,
    textContent: props.text !== undefined ? String(props.text) : '',
    className: props.className || '',
    classList: { length: (props.classes || []).length, 0: (props.classes || [])[0], [Symbol.iterator]: function* iter() { yield* (props.classes || []); } },
    style: Object.assign({ display: props.display || 'block', visibility: props.visibility || 'visible' }, props.style || {}),
    getBoundingClientRect: () => props.rect || { x: 0, y: 0, width: 390, height: 844 },
    getAttribute: (name) => (props.attrs && props.attrs[name] !== undefined ? String(props.attrs[name]) : null),
    width: props.width,
    height: props.height,
    scrollTop: props.scrollTop,
    scrollHeight: props.scrollHeight,
    clientHeight: props.clientHeight,
    children: props.children || [],
    querySelector(sel) { return props.queryMap && props.queryMap[sel] ? props.queryMap[sel] : null; },
  });
  const titleEl = makeEl('section');
  const modalSheet = makeEl('div', { rect: { x: 10, y: 10, width: 300, height: 200 } });
  const modalRoot = makeEl('div', { hidden: false, children: [modalSheet], queryMap: { '.sheet': modalSheet } });
  const canvasEl = makeEl('canvas', { rect: { x: 0, y: 275.75, width: 390, height: 292.5 }, width: 331, height: 248 });
  const hudEl = makeEl('div', { rect: { x: 0, y: 275.75, width: 390, height: 292.5 }, display: 'block' });
  const hudScore = makeEl('span', { text: '0' });
  const deckEl = makeEl('section', { scrollTop: 30, scrollHeight: 2600, clientHeight: 844 });
  const cards = Array.from({ length: 22 }, () => makeEl('div'));
  const queryMap = {
    '#screen-title': titleEl,
    '.modal': modalRoot,
    '#stage': canvasEl,
    '#hud': hudEl,
    '#h-score': hudScore,
    '#screen-deck': deckEl,
    '#col': cards[0],
  };
  const fakeDocument = {
    documentElement: makeEl('html', { classes: ['in-game'] }),
    body: makeEl('body'),
    querySelector(sel) { return queryMap[sel] || null; },
    querySelectorAll(sel) {
      if (sel === '.modal') return [modalRoot];
      if (sel === '#card-collection > [data-card-id]') return cards;
      if (sel === '#deck-slots > [data-slot]') return Array.from({ length: 8 }, () => makeEl('div'));
      return [];
    },
  };
  const domSandbox = {
    document: fakeDocument,
    devicePixelRatio: 1,
    getComputedStyle: (el) => ({ display: el.style.display || 'block', visibility: el.style.visibility || 'visible' }),
  };
  domSandbox.globalThis = domSandbox;
  vm.createContext(domSandbox);
  vm.runInContext(seedInitScriptSource(M2_FORMAL_SEED), domSandbox);
  vm.runInContext(helperScript, domSandbox);
  const readbackSpec = {
    gameId: 'clash-royale',
    seedGlobal: '__auditM2SeedReadback',
    screenSelectors: { title: '#screen-title', deck: '#screen-deck' },
    textSelectors: { score: '#h-score' },
    countSelectors: { collectionCards: '#card-collection > [data-card-id]', deckSlots: '#deck-slots > [data-slot]' },
    modal: { rootSelector: '.modal', sheetSelector: '.sheet' },
    canvas: '#stage',
    canvasBackingScales: [1, 0.85, 0.72, 0.6],
    hud: { selector: '#hud', children: ['#h-score'] },
    scroll: '#screen-deck',
  };
  const domReadback = JSON.parse(vm.runInContext(`JSON.stringify((${String(formalDualCollectDomReadbackInPage)})(${JSON.stringify(readbackSpec)}))`, domSandbox));
  assert.equal(domReadback.version, M2_FORMAL_DOM_READBACK_VERSION);
  assert.equal(domReadback.screens.title.present, true);
  assert.equal(domReadback.screens.title.visible, true);
  assert.equal(domReadback.texts.score, '0');
  assert.equal(domReadback.counts.collectionCards, 22);
  assert.equal(domReadback.counts.deckSlots, 8);
  assert.equal(domReadback.modal.hasModal, true);
  assert.equal(domReadback.modal.openModals[0].id, '');
  assert.equal(domReadback.canvas.present, true);
  assert.equal(domReadback.canvas.backingScaleMatches, true);
  assert.equal(domReadback.canvas.matchedBackingScale, 0.85);
  assert.equal(domReadback.hud.visible, true);
  assert.deepEqual(domReadback.hud.missingChildren, []);
  assert.equal(domReadback.scroll.scrollTop, 30);
  assert.equal(domReadback.seed.seed, M2_FORMAL_SEED);
  assert.ok(domReadback.rootClasses.includes('in-game'));

  // 3. Missing helpers fail closed (null, never throw).
  const bare = {};
  bare.globalThis = bare;
  vm.createContext(bare);
  assert.equal(vm.runInContext(`(${String(formalDualReadSeedInPage)})()`, bare), null);
  assert.equal(vm.runInContext(`(${String(formalDualCollectDomReadbackInPage)})({})`, bare), null);
  // Throwing helper also fails closed.
  const throwing = { globalThis: null, __auditFormalDualHelpers: { readSeed() { throw new Error('boom'); }, collectDom() { throw new Error('boom'); } } };
  throwing.globalThis = throwing;
  vm.createContext(throwing);
  assert.equal(vm.runInContext(`(${String(formalDualReadSeedInPage)})()`, throwing), null);
  assert.equal(vm.runInContext(`(${String(formalDualCollectDomReadbackInPage)})({})`, throwing), null);
});

test('M384 JS scroll plan driver: runs in a vm sandbox, records positions, resets to start, and fails closed on missing container', async () => {
  const scroller = { scrollTop: 0, scrollHeight: 2600, clientHeight: 844 };
  const sandbox = {
    document: { querySelector: (sel) => (sel === '#screen-deck' ? scroller : null) },
    requestAnimationFrame: (cb) => { cb(); return 1; },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const fn = vm.runInContext(`(${String(formalDualMeasureJsScrollInPage)})`, sandbox);
  const plan = { selector: '#screen-deck', positions: [30, 100, 30], reassertFrames: 4, minStableFrames: 3 };
  const result = JSON.parse(JSON.stringify(await fn(plan)));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.positions, [30, 100, 30]);
  assert.equal(result.framesUsed > 0, true);
  assert.equal(result.scrollable, true);
  assert.equal(scroller.scrollTop, 30, 'scrollTop reset to positions[0] at the end');
  const resultMissing = JSON.parse(JSON.stringify(await fn({ selector: '#nope', positions: [30, 100] })));
  assert.equal(resultMissing.ok, false);
  assert.match(resultMissing.error, /scroll container missing: #nope/);
  const resultBad = JSON.parse(JSON.stringify(await fn({ selector: '#screen-deck', positions: [30, 'NaN'] })));
  assert.equal(resultBad.ok, false);
  assert.match(resultBad.error, /position 1 is not finite/);
  assert.equal(LOCAL_RUN_SRC.includes('evaluateFormalAssertions('), true, 'runner feeds evaluateFormalAssertions');
});

// ---------------------------------------------------------------------------
// Travel plan + evaluateFormalDualGame (pure synthetic traces)
// ---------------------------------------------------------------------------

test('M384 buildFormalTravelPlan: clash anchors touch+JS on hover-card with the frozen 64-point plan; boxhead has none; missing plans are disclosed', () => {
  const spec = buildFormalGameSpec('clash-royale');
  const plan = buildFormalTravelPlan('clash-royale', spec);
  assert.equal(plan.length, 2);
  const touch = plan.find((p) => p.kind === 'touch');
  const js = plan.find((p) => p.kind === 'js-scrollTop');
  assert.equal(touch.assertionId, 'cr-deck-travel-touch');
  assert.equal(touch.anchorStep, 'hover-card');
  assert.equal(touch.missing, null);
  assert.equal(touch.minTravelPxPerArm, 200);
  assert.equal(js.assertionId, 'cr-deck-travel-js');
  assert.equal(js.anchorStep, 'hover-card');
  assert.equal(js.selector, '#screen-deck');
  assert.equal(js.positions.length, CLASH_JS_SCROLL_PLAN.count);
  assert.equal(js.positions[0], 30);
  assert.ok(Math.abs(js.positions[63] - 30) < 1e-9, 'end position 30 within 1e-9 (Math.sin(Math.PI) floating residue)');
  assert.equal(js.missing, null);
  assert.equal(js.settle.minStableRaf, 3);
  assert.equal(js.settle.reassertFrames, 4);

  const noPlans = clone(spec);
  noPlans.scrollPlans = {};
  const missingJs = buildFormalTravelPlan('clash-royale', noPlans).find((p) => p.kind === 'js-scrollTop');
  assert.equal(missingJs.missing, 'scroll-plan-missing');
  const noDom = clone(spec);
  delete noDom.domReadbackSpec;
  const missingSel = buildFormalTravelPlan('clash-royale', noDom).find((p) => p.kind === 'js-scrollTop');
  assert.equal(missingSel.missing, 'scroll-selector-missing');
  assert.deepEqual(buildFormalTravelPlan('boxhead', buildFormalGameSpec('boxhead')), []);
  assert.deepEqual(buildFormalTravelPlan('metro-dash', spec), []);
});

test('M384 evaluateFormalDualGame passes both games on complete synthetic arm traces (evaluateFormalAssertions results enter output)', () => {
  for (const gameId of M2_FORMAL_PREFERRED_GAMES) {
    const arms = makeArms(gameId);
    const before = JSON.stringify(arms);
    const result = evaluateFormalDualGame({ gameId, sidecarErrors: [], arms });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.gameId, gameId);
    assert.equal(result.trajectoryId, getFormalTrajectory(gameId).id);
    assert.equal(result.evaluationSchemaVersion, M2_FORMAL_EVALUATION_SCHEMA_VERSION);
    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.arms.native.evaluation), true);
    assert.equal(result.stats.armsEvaluated, 4);
    assert.equal(result.stats.armsPassed, 4);
    assert.equal(result.stats.armsFailed, 0);
    const declaredTotal = getFormalAssertions(gameId).length + getFormalTravelAssertions(gameId).length;
    assert.equal(result.stats.totalArmAssertions, declaredTotal * 4);
    assert.equal(result.stats.passedArmAssertions, declaredTotal * 4);
    assert.equal(result.stats.failedArmAssertions, 0);
    assert.deepEqual(result.stats.failedAssertionIds, []);
    for (const arm of OPTIN_DUAL_ARMS) {
      const a = result.arms[arm];
      assert.equal(a.ok, true, `${gameId}/${arm}: ${JSON.stringify(a.errors)}`);
      assert.deepEqual(a.preflightErrors, []);
      assert.equal(a.evaluation.schemaVersion, M2_FORMAL_EVALUATION_SCHEMA_VERSION);
      assert.equal(a.evaluation.ok, true);
      assert.equal(a.evaluation.total, declaredTotal);
      assert.equal(a.evaluation.passed, declaredTotal);
      assert.equal(a.evaluation.failed, 0);
      assert.equal(a.evaluation.assertions.every((x) => x.ok === true), true);
    }
    if (gameId === 'clash-royale') {
      assert.deepEqual(result.travel.jsScrollTop['cr-deck-travel-js'].measuredArms, [...OPTIN_DUAL_ARMS]);
      assert.deepEqual(result.travel.touchPairs['cr-deck-travel-touch'], { nativeTravelPx: 240, auditTravelPx: 250 });
      assert.deepEqual(result.travel.touchArms['cr-deck-travel-touch'], { native: 240, 'opt-in': 250, 'opt-in-again': 250, 'native-again': 240 });
    } else {
      assert.deepEqual(result.travel.touchArms, {});
      assert.deepEqual(result.travel.jsScrollTop, {});
    }
    assert.equal(JSON.stringify(arms), before, 'input traces are not mutated');
    // Copy isolation: mutating the input after evaluation must not change the frozen result.
    arms.native.steps[0].ok = false;
    assert.equal(result.arms.native.evaluation.ok, true);
    assert.equal(JSON.stringify(result).includes('"ok":true'), true);
  }
});

test('M384 evaluateFormalDualGame: missing assertions sidecar / failed probe / missing readback / missing seed all fail closed', () => {
  // sidecar errors fail closed even when all arms evaluate ok
  const cleanArms = makeArms('boxhead');
  const side = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: ['assertions-missing'], arms: cleanArms });
  assert.equal(side.ok, false);
  assert.deepEqual(side.sidecarErrors, ['assertions-missing']);
  assert.ok(side.errors.includes('assertions-missing'));
  assert.equal(side.arms.native.ok, true, 'module assertions still evaluated; sidecar error alone forces game red');

  // probe failure on ONE arm fails that arm + game, other arms stay green
  const probeArms = makeArms('clash-royale', {
    'opt-in': {
      mutateSteps: (steps) => {
        const rec = steps.find((s) => s.name === 'deck-ready');
        rec.snapshot.probes.deckState.collectionCards = 19;
      },
    },
  });
  const probe = evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: probeArms });
  assert.equal(probe.ok, false);
  assert.equal(probe.arms['opt-in'].ok, false);
  assert.equal(probe.arms.native.ok, true);
  assert.equal(probe.arms['opt-in-again'].ok, true);
  assert.equal(probe.arms['native-again'].ok, true);
  assert.ok(gameFailures(probe).includes('cr-deck-min-cards'));
  const failed = probe.arms['opt-in'].evaluation.assertions.find((a) => a.id === 'cr-deck-min-cards');
  assert.equal(failed.ok, false);
  assert.match(failed.problems.join(';'), /collectionCards=19 fails gte 20/);
  assert.ok(probe.errors.some((e) => e.startsWith('assertion-failed:opt-in:cr-deck-min-cards')));

  // missing DOM readback on an asserted step fails evaluator + preflight
  const rbArms = makeArms('boxhead', {
    'opt-in-again': {
      mutateSteps: (steps) => {
        const rec = steps.find((s) => s.name === 'help-open');
        delete rec.domReadback;
      },
    },
  });
  const rb = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: rbArms });
  assert.equal(rb.ok, false);
  assert.equal(rb.arms['opt-in-again'].ok, false);
  assert.ok(rb.arms['opt-in-again'].preflightErrors.includes('dom-readback-missing:opt-in-again:help-open'));
  assert.ok(gameFailures(rb).includes('bh-help-modal'));
  const rbAssessment = rb.arms['opt-in-again'].evaluation.assertions.find((a) => a.id === 'bh-help-modal');
  assert.match(rbAssessment.problems.join(';'), /missing domReadback/);
  assert.equal(rb.arms.native.ok, true);

  // DOM readback missing on a step with NO readback assertion still fails via preflight + P0 check
  const rbArms2 = makeArms('boxhead', {
    native: {
      mutateSteps: (steps) => {
        const rec = steps.find((s) => s.name === 'hover-help-1');
        delete rec.domReadback;
        rec.domReadbackMissingSteps = ['hover-help-1'];
      },
      trace: { domReadbackMissingSteps: ['hover-help-1'] },
    },
  });
  const rb2 = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: rbArms2 });
  assert.equal(rb2.ok, false);
  assert.ok(rb2.arms.native.preflightErrors.some((e) => e === 'dom-readback-missing:native:hover-help-1'));
  assert.equal(rb2.arms.native.evaluation.ok, true, 'evaluator alone would miss an unreferenced step readback; preflight catches it');

  // bad final seed readback fails seed assertion + preflight
  const seedArms = makeArms('boxhead', {
    'opt-in': {
      trace: { seedReadback: clone(makeSeedReadbackForSeed(42, 3)), seedReadbackFailedSteps: ['title-again'] },
      mutateSteps: (steps) => {
        const rec = steps[steps.length - 1];
        rec.seedReadbackOk = false;
      },
    },
  });
  const seed = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: seedArms });
  assert.equal(seed.ok, false);
  assert.equal(seed.arms['opt-in'].evaluation.assertions.find((a) => a.id === 'bh-seed-readback').ok, false);
  assert.ok(gameFailures(seed).includes('bh-seed-readback'));
  assert.ok(seed.arms['opt-in'].preflightErrors.some((e) => e.startsWith('seed-readback-failed:opt-in:')));
  assert.equal(seed.arms.native.ok, true);
});

test('M384 evaluateFormalDualGame: travel assertions fail closed when unmeasured, below min, out of ratio, or off the frozen table', () => {
  // JS scroll table: exact table passes, native-rounded table passes too, off-table fails
  const roundedArms = makeArms('clash-royale', {
    native: { travel: { 'cr-deck-travel-js': { positions: CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.positions.slice() } } },
    'native-again': { travel: { 'cr-deck-travel-js': { positions: CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.positions.slice() } } },
  });
  assert.equal(evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: roundedArms }).ok, true, 'pre-registered native-rounded table accepted');

  const badTable = CLASH_JS_SCROLL_PLAN.positions.map((p, i) => (i === 10 ? p + 10 : p));
  const tableArms = makeArms('clash-royale', {
    'opt-in': { travel: { 'cr-deck-travel-js': { positions: badTable } } },
  });
  const table = evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: tableArms });
  assert.equal(table.ok, false);
  assert.equal(table.arms['opt-in'].ok, false);
  assert.equal(table.arms['opt-in'].evaluation.assertions.find((a) => a.id === 'cr-deck-travel-js').ok, false);
  assert.ok(gameFailures(table).includes('cr-deck-travel-js'));
  assert.equal(table.arms.native.ok, true);

  // touch unmeasured (no hook): every arm fails closed on missing travel measurement
  const noTravelArms = {};
  for (const arm of OPTIN_DUAL_ARMS) noTravelArms[arm] = makeTrace('clash-royale', arm, { travel: { 'cr-deck-travel-js': { positions: CLASH_JS_SCROLL_PLAN.positions } }, travelPx: {} });
  const noTravel = evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: noTravelArms });
  assert.equal(noTravel.ok, false);
  assert.deepEqual(gameFailures(noTravel), ['cr-deck-travel-touch']);
  for (const arm of OPTIN_DUAL_ARMS) {
    assert.equal(noTravel.arms[arm].ok, false);
    const ta = noTravel.arms[arm].evaluation.assertions.find((a) => a.id === 'cr-deck-travel-touch');
    assert.equal(ta.ok, false);
    assert.match(ta.problems.join(';'), /missing travel measurement for cr-deck-travel-touch/);
    assert.ok(noTravel.errors.includes(`touch-travel-unmeasured:cr-deck-travel-touch:${arm}`));
  }

  // touch ratio outside frozen [0.9, 1.11] fails closed
  const ratioArms = makeArms('clash-royale', {
    default: { travelPx: { 'cr-deck-travel-touch': 240 } },
    'opt-in': { travelPx: { 'cr-deck-travel-touch': 300 } },
    'opt-in-again': { travelPx: { 'cr-deck-travel-touch': 300 } },
  });
  const ratio = evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: ratioArms });
  assert.equal(ratio.ok, false);
  assert.deepEqual(gameFailures(ratio), ['cr-deck-travel-touch']);
  assert.match(ratio.arms.native.evaluation.assertions.find((a) => a.id === 'cr-deck-travel-touch').problems.join(';'), /travelRatio=1\.25 outside frozen \[0\.9, 1\.11\]/);

  // touch below minTravelPxPerArm fails closed (pair + individual arm preflight)
  const minArms = makeArms('clash-royale', {
    default: { travelPx: { 'cr-deck-travel-touch': 150 } },
  });
  const below = evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: minArms });
  assert.equal(below.ok, false);
  assert.ok(below.errors.some((e) => e.startsWith('touch-travel-below-min:cr-deck-travel-touch:native:150<200')));
  assert.match(below.arms.native.evaluation.assertions.find((a) => a.id === 'cr-deck-travel-touch').problems.join(';'), /< minTravelPxPerArm=200/);

  // primary pair valid but native-again arm below min => game fails closed via arm preflight
  const thirdArmArms = makeArms('clash-royale', {
    'native-again': { travelPx: { 'cr-deck-travel-touch': 100 } },
  });
  const third = evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: thirdArmArms });
  assert.equal(third.ok, false);
  assert.ok(third.errors.some((e) => e.startsWith('touch-travel-below-min:cr-deck-travel-touch:native-again:100<200')));
  assert.equal(third.arms['native-again'].ok, false);
  assert.equal(third.arms.native.ok, true);
});

test('M384 evaluateFormalDualGame: pageErrors / step failures / snapshot errors / missing arm all fail closed', () => {
  // pageErrors on one arm fails page-errors-zero for that arm and the game
  const peArms = makeArms('boxhead', {
    'opt-in': { trace: { pageErrors: [{ message: 'boom', name: 'Error' }] } },
  });
  const pe = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: peArms });
  assert.equal(pe.ok, false);
  assert.equal(pe.arms['opt-in'].ok, false);
  assert.ok(gameFailures(pe).includes('bh-page-errors-zero'));
  assert.ok(pe.arms['opt-in'].evaluation.assertions.find((a) => a.id === 'bh-page-errors-zero').problems.join(';').includes('pageErrors has 1 entries'));

  // missing pageErrors array on an incomplete arm is unknown, never treated as zero
  const incomplete = makeTrace('boxhead', 'opt-in', {
    trace: { completedArm: false, pageErrors: undefined },
  });
  const incArms = makeArms('boxhead');
  incArms['opt-in'] = incomplete;
  const inc = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: incArms });
  assert.equal(inc.ok, false);
  assert.equal(inc.arms['opt-in'].ok, false);
  assert.ok(inc.arms['opt-in'].preflightErrors.includes('incomplete-arm:opt-in'));
  assert.match(inc.arms['opt-in'].evaluation.assertions.find((a) => a.id === 'bh-page-errors-zero').problems.join(';'), /missing pageErrors array/);

  // step failure fails preflight and evaluateFormalAssertions step coverage
  const stepArms = makeArms('boxhead', {
    native: {
      mutateSteps: (steps) => {
        const rec = steps.find((s) => s.name === 'title-stable');
        rec.ok = false;
      },
    },
  });
  const stepFail = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: stepArms });
  assert.equal(stepFail.ok, false);
  assert.equal(stepFail.arms.native.ok, false);
  assert.ok(stepFail.arms.native.preflightErrors.includes('step-failed:native:title-stable'));
  assert.ok(stepFail.arms.native.evaluation.errors.some((e) => e.includes('step title-stable failed')));
  assert.ok(gameFailures(stepFail).includes('bh-boot-title'));

  // snapshot error fails preflight + probe checks
  const snapArms = makeArms('clash-royale', {
    'opt-in-again': {
      mutateSteps: (steps) => {
        const rec = steps.find((s) => s.name === 'battle-ready');
        rec.snapshot = { error: 'snapshot died' };
      },
    },
  });
  const snapFail = evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: snapArms });
  assert.equal(snapFail.ok, false);
  assert.equal(snapFail.arms['opt-in-again'].ok, false);
  assert.ok(snapFail.arms['opt-in-again'].preflightErrors.includes('step-failed:opt-in-again:battle-ready'));
  assert.ok(gameFailures(snapFail).includes('cr-battle-screen'));
  assert.ok(gameFailures(snapFail).includes('cr-battle-hud'));

  // missing snapshot on an unreferenced step still fails preflight (fail-closed witness)
  const snapMissingArms = makeArms('boxhead', {
    native: {
      mutateSteps: (steps) => {
        const rec = steps.find((s) => s.name === 'hover-help-1');
        delete rec.snapshot;
      },
    },
  });
  const snapMissing = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: snapMissingArms });
  assert.equal(snapMissing.ok, false);
  assert.ok(snapMissing.arms.native.preflightErrors.includes('step-failed:native:hover-help-1'));

  // missing trace arm (crash placeholder) fails that arm closed; others evaluate
  const missingArms = makeArms('boxhead');
  delete missingArms['opt-in'];
  const missing = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: missingArms });
  assert.equal(missing.ok, false);
  assert.equal(missing.arms['opt-in'].ok, false);
  assert.deepEqual(missing.arms['opt-in'].preflightErrors, ['missing-trace:opt-in']);
  assert.equal(missing.arms['opt-in'].evaluation.ok, false);
  assert.equal(missing.arms['opt-in'].evaluation.assertions.every((a) => a.ok === false), true);
  assert.equal(missing.arms.native.ok, true);
  assert.equal(gameFailures(missing).length, getFormalAssertions('boxhead').length);

  const unsupported = evaluateFormalDualGame({ gameId: 'metro-dash', arms: {} });
  assert.equal(unsupported.ok, false);
  assert.ok(unsupported.errors.some((e) => e.startsWith('unsupported-formal-game:metro-dash')));
});

test('M384 buildFormalArmRunResult: completed arm carries pageErrors; incomplete arm omits them; readback map accepted', () => {
  const trace = makeTrace('boxhead', 'native');
  const rr = buildFormalArmRunResult(trace, {});
  assert.equal(rr.steps.length, getFormalSteps('boxhead').length);
  assert.ok(Array.isArray(rr.pageErrors));
  assert.equal(rr.seedReadback.seed, M2_FORMAL_SEED);
  assert.equal(rr.domReadbacks['help-open'].modal.openModals[0].id, 'm-help');
  assert.ok(rr.boot && rr.boot.seedReadback.seed === M2_FORMAL_SEED);
  const incomplete = buildFormalArmRunResult({ ...trace, completedArm: false, flowError: 'boom' }, {});
  assert.equal(Object.prototype.hasOwnProperty.call(incomplete, 'pageErrors'), false, 'incomplete arm pageErrors stay unknown');
  const missingSeed = buildFormalArmRunResult({ ...trace, seedReadback: undefined }, { 'cr-deck-travel-js': { positions: [] } });
  assert.equal(missingSeed.seedReadback, null, 'missing seed readback stays explicit null (never falls back to boot readback)');
  assert.deepEqual(missingSeed.travel, { 'cr-deck-travel-js': { positions: [] } });
});

test('M384 buildFormalEvaluationSection + renderFormalEvaluationMarkdown: aggregates arm stats and discloses failures/unmeasured travel', () => {
  const passBox = evaluateFormalDualGame({ gameId: 'boxhead', sidecarErrors: [], arms: makeArms('boxhead') });
  const noTouchArms = {};
  for (const arm of OPTIN_DUAL_ARMS) noTouchArms[arm] = makeTrace('clash-royale', arm, { travel: { 'cr-deck-travel-js': { positions: CLASH_JS_SCROLL_PLAN.positions } }, travelPx: {} });
  const failClash = evaluateFormalDualGame({ gameId: 'clash-royale', sidecarErrors: [], arms: noTouchArms });
  const section = buildFormalEvaluationSection([passBox, failClash], { generatedAt: '2026-12-26T00:00:00.000Z' });
  assert.equal(section.schemaVersion, LOCAL_DUAL_FORMAL_SCHEMA_VERSION);
  assert.equal(section.evaluated, true);
  assert.equal(section.ok, false);
  assert.equal(Object.isFrozen(section), true);
  assert.deepEqual(section.stats.passedGameIds, ['boxhead']);
  assert.deepEqual(section.stats.failedGameIds, ['clash-royale']);
  assert.equal(section.stats.games, 2);
  assert.equal(section.stats.armsEvaluated, 8);
  assert.equal(section.stats.passedArmAssertions, 19 * 4 + 17 * 4);
  assert.equal(section.stats.failedArmAssertions, 4);
  assert.equal(section.stats.allPassed, false);
  assert.equal(section.stats.sidecarErrorGames, 0);
  const md = renderFormalEvaluationMarkdown(section);
  assert.match(md, /M2 正式 P0 断言评估（M384 \/ M350 evaluateFormalAssertions）/);
  assert.match(md, /\*\*未通过\*\*/);
  assert.match(md, /cr-deck-travel-touch/);
  assert.match(md, /touch 行程 cr-deck-travel-touch：native=未测/);
  assert.match(md, /JS 滚动轨迹 cr-deck-travel-js：已测臂 native, opt-in, opt-in-again, native-again/);
  const notEvaluated = renderFormalEvaluationMarkdown({ evaluated: false, reason: 'status=pending-integration' });
  assert.match(notEvaluated, /未评估/);
  assert.match(notEvaluated, /pending-integration/);
  const okSection = buildFormalEvaluationSection([passBox], {});
  assert.equal(okSection.ok, true);
  assert.equal(okSection.stats.allPassed, true);
});

// ---------------------------------------------------------------------------
// Playwright-shaped fake browser (EventEmitter page/context; never launches
// Chrome). Collector attaches successfully so the M371 five-channel wiring is
// exercised end to end, and in-page evaluate calls are dispatched by fn.name.
// ---------------------------------------------------------------------------

function classifyInitScript(script) {
  if (typeof script === 'function') return script.name || 'function';
  const src = String(script);
  if (src.includes('__auditFormalDualHelpers')) return 'formal-helper';
  if (src.includes('__auditM2SeedReadback')) return 'formal-seed';
  if (src.includes('__auditOptinReadback')) return 'bundle';
  if (src.includes('__m2EventTapState')) return 'event-tap';
  if (src.includes('__m2SnapshotFn')) return 'snapshot';
  if (src.includes('Math.random=function')) return 'seed';
  return 'other';
}

function parsedFormalSeed(page) {
  for (const source of page.initScriptSources) {
    if (typeof source !== 'string' || !source.includes('__auditM2SeedReadback')) continue;
    const m = source.match(/var seed=(\d+)>>>0/);
    if (m) return Number(m[1]);
  }
  return null;
}

function createFakeBrowser(config = {}) {
  const world = {
    config,
    contexts: [],
    runs: [],
    perGame: new Map(),
    newContextCalls: 0,
  };
  function makePage(runInfo) {
    const page = new EventEmitter();
    Object.assign(page, {
      initScripts: [],
      initScriptSources: [],
      evalCalls: [],
      jsScrollCalls: [],
      url: null,
      async addInitScript(script) {
        const kind = classifyInitScript(script);
        page.initScripts.push(kind);
        page.initScriptSources.push(typeof script === 'function' ? `fn:${script.name}` : String(script));
      },
      async goto(url) {
        page.url = url;
        const parts = String(url).split('/').filter(Boolean);
        const gameId = parts.length >= 2 ? parts[parts.length - 2] : 'unknown';
        runInfo.gameId = gameId;
        if (!world.perGame.has(gameId)) world.perGame.set(gameId, []);
        const list = world.perGame.get(gameId);
        runInfo.runIndex = list.length;
        runInfo.arm = SCHEDULE[runInfo.runIndex] || `unknown-${runInfo.runIndex}`;
        list.push(runInfo);
        world.runs.push(runInfo);
        if (typeof config.gotoThrowsFor === 'function') {
          const err = config.gotoThrowsFor(runInfo, url);
          if (err) throw new Error(String(err));
        }
      },
      async waitForTimeout() {},
      async waitForSelector() {},
      locator(sel) {
        return {
          first: () => ({
            async click() {
              if (typeof config.clickThrowsFor === 'function') {
                const err = config.clickThrowsFor(runInfo, sel);
                if (err) throw new Error(String(err));
              }
            },
            async hover() {},
          }),
        };
      },
      get keyboard() { return { async press() {} }; },
      get mouse() { return { async move() {} }; },
      async evaluate(fn, arg) {
        const name = fn && fn.name ? fn.name : '(anonymous)';
        page.evalCalls.push(name);
        if (name === 'installUnhandledRejectionHookInPage') return { installed: true, already: false };
        if (name === 'readUnhandledRejectionsInPage') return { installed: true, events: [] };
        if (name === 'whiteScreenProbeInPage') {
          return { readyState: 'complete', hasRoot: true, hasBody: true, bodyTextLength: 12, rootTextLength: 12, contentElementCount: 3 };
        }
        if (name === 'settleWaitInPage') {
          return typeof config.settleFor === 'function'
            ? config.settleFor(runInfo, arg)
            : { settledAt: 1, timedOut: false, timedOutCount: 0 };
        }
        if (name === 'seekInfiniteInPage') return { seeked: 0, committed: 0, frames: 0, pending: 0, ready: 0 };
        if (name === 'resumeInfiniteInPage') return 0;
        if (name === 'evaluateSnapshotInPage') {
          runInfo.snapshotIndex = (runInfo.snapshotIndex || 0) + 1;
          const stepName = STEP_NAMES[runInfo.gameId] ? STEP_NAMES[runInfo.gameId][runInfo.snapshotIndex - 1] : null;
          if (typeof config.snapshotThrowsFor === 'function') {
            const err = config.snapshotThrowsFor(runInfo, stepName, runInfo.snapshotIndex);
            if (err) throw new Error(String(err));
          }
          if (typeof config.snapshotFor === 'function') return config.snapshotFor(runInfo, stepName, runInfo.snapshotIndex, arg);
          return fixtureSnapshotFor(runInfo.gameId, stepName);
        }
        if (name === 'formalDualCollectDomReadbackInPage') {
          const idx = runInfo.snapshotIndex || 0;
          const stepName = STEP_NAMES[runInfo.gameId] ? STEP_NAMES[runInfo.gameId][idx - 1] : null;
          if (typeof config.domReadbackThrowsFor === 'function') {
            const err = config.domReadbackThrowsFor(runInfo, stepName, idx);
            if (err) throw new Error(String(err));
          }
          if (typeof config.domReadbackFor === 'function') return config.domReadbackFor(runInfo, stepName, idx, arg);
          return fixtureReadbackFor(runInfo.gameId, stepName, idx - 1);
        }
        if (name === 'formalDualReadSeedInPage') {
          const idx = runInfo.snapshotIndex || 0;
          if (typeof config.seedReadbackFor === 'function') return config.seedReadbackFor(runInfo, idx);
          const seed = parsedFormalSeed(page);
          if (seed === null) return null;
          return makeSeedReadbackForSeed(seed, idx);
        }
        if (name === 'formalDualMeasureJsScrollInPage') {
          page.jsScrollCalls.push(clone(arg));
          if (typeof config.jsScrollFor === 'function') return config.jsScrollFor(runInfo, arg);
          return {
            ok: true,
            selector: arg.selector,
            positions: arg.positions.slice(),
            scrollHeight: 2600,
            clientHeight: 844,
            scrollable: true,
            reassertFrames: arg.reassertFrames,
            minStableFrames: arg.minStableFrames,
            framesUsed: 64,
            error: null,
          };
        }
        if (name === 'readEventTapInPage') {
          return typeof config.eventTapFor === 'function' ? config.eventTapFor(runInfo) : defaultTap();
        }
        if (name === 'readOptinReadbackInPage') {
          return typeof config.optinReadbackFor === 'function' ? config.optinReadbackFor(runInfo) : defaultOptInReadback(runInfo.arm);
        }
        throw new Error(`unexpected evaluate ${name}`);
      },
    });
    return page;
  }
  const browser = {
    async newContext(opts) {
      const index = world.newContextCalls;
      world.newContextCalls += 1;
      if (typeof config.newContextThrowFor === 'function') {
        const err = config.newContextThrowFor(index);
        if (err) throw new Error(String(err));
      }
      const context = new EventEmitter();
      context.id = index + 1;
      context.opts = opts ? clone(opts) : null;
      context.closeCalls = 0;
      context.listenerCountAtClose = null;
      context.page = null;
      context.newPage = async () => {
        const runInfo = {
          contextId: context.id,
          gameId: null,
          arm: null,
          runIndex: -1,
          snapshotIndex: 0,
          page: null,
          context,
        };
        const page = makePage(runInfo);
        runInfo.page = page;
        context.page = page;
        return page;
      };
      context.close = async () => {
        context.closeCalls += 1;
        context.listenerCountAtClose = context.listenerCount('close');
        context.emit('close');
      };
      world.contexts.push(context);
      return context;
    },
    async close() { world.browserClosed = true; },
  };
  return { world, browser };
}

function tinyLegacySpec(id = 'clash-royale') {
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

function evalCount(runInfo, name) {
  return runInfo.page.evalCalls.filter((n) => n === name).length;
}

// ---------------------------------------------------------------------------
// Fake-browser end-to-end tests
// ---------------------------------------------------------------------------

test('M384 e2e formal boxhead: ABBA formal driver injects seed+helper+snapshot, collects DOM/seed readback + five collector channels, evaluates assertions into report.formal and passes', async (t) => {
  const outDir = tmpDir(t, 'm384-boxhead-');
  const { world, browser } = createFakeBrowser();
  const report = await runLocalDualRun({
    games: ['boxhead'],
    bundleScript: BUNDLE,
    browser,
    trajectorySource: FORMAL_TRAJECTORY_SOURCE,
    outDir,
  });
  const adapter = toFormalConsumerAdapter('boxhead');
  const stepCount = getFormalSteps('boxhead').length;
  assert.equal(report.schemaVersion, LOCAL_DUAL_RUN_SCHEMA_VERSION);
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true);
  assert.equal(report.p0.ok, true);
  assert.equal(report.environment.trajectorySource, 'formal');
  assert.equal(report.environment.formalAssertionsEvaluator, 'tools/m2/formal-trajectories.mjs#evaluateFormalAssertions');
  assert.equal(report.environment.measureTravel, true);
  assert.equal(report.environment.seed, M2_FORMAL_SEED);
  assert.equal(report.slot.status, 'skipped-injected-driver');
  assert.equal(report.slot.chromeLockHeld, false);

  // formal section shape + evaluateFormalAssertions results
  const formal = report.formal;
  assert.equal(formal.schemaVersion, LOCAL_DUAL_FORMAL_SCHEMA_VERSION);
  assert.equal(formal.mission, 'M384');
  assert.equal(formal.evaluated, true);
  assert.equal(formal.ok, true);
  assert.equal(formal.trajectorySource, 'formal');
  assert.equal(formal.stats.games, 1);
  assert.equal(formal.stats.passedGames, 1);
  assert.equal(formal.stats.failedGames, 0);
  assert.deepEqual(formal.stats.passedGameIds, ['boxhead']);
  assert.equal(formal.stats.armsEvaluated, 4);
  assert.equal(formal.stats.armsPassed, 4);
  assert.equal(formal.stats.armsFailed, 0);
  assert.equal(formal.stats.totalArmAssertions, getFormalAssertions('boxhead').length * 4);
  assert.equal(formal.stats.passedArmAssertions, getFormalAssertions('boxhead').length * 4);
  assert.equal(formal.stats.failedArmAssertions, 0);
  assert.equal(formal.stats.sidecarErrorGames, 0);
  assert.equal(formal.stats.allPassed, true);
  const game = formal.games[0];
  assert.equal(game.gameId, 'boxhead');
  assert.equal(game.trajectoryId, 'boxhead-menu-and-hud');
  assert.equal(game.ok, true);
  assert.deepEqual(game.sidecarErrors, []);
  assert.equal(game.evaluationSchemaVersion, M2_FORMAL_EVALUATION_SCHEMA_VERSION);
  for (const arm of OPTIN_DUAL_ARMS) {
    const a = game.arms[arm];
    assert.equal(a.ok, true, `${arm}: ${JSON.stringify(a.errors)}`);
    assert.deepEqual(a.preflightErrors, []);
    assert.equal(a.evaluation.schemaVersion, M2_FORMAL_EVALUATION_SCHEMA_VERSION);
    assert.equal(a.evaluation.ok, true);
    assert.equal(a.evaluation.total, getFormalAssertions('boxhead').length);
    assert.equal(a.evaluation.passed, getFormalAssertions('boxhead').length);
    assert.equal(a.evaluation.failed, 0);
  }

  // ABBA + fresh contexts closed
  assert.equal(world.runs.length, 4);
  assert.deepEqual(world.runs.map((r) => r.arm), SCHEDULE);
  assert.equal(world.contexts.length, 4);
  assert.equal(world.contexts.every((c) => c.closeCalls === 1), true, 'every context closed exactly once');
  assert.equal(world.contexts.every((c) => c.listenerCountAtClose === 0), true, 'collector detached before context.close');

  // init scripts: collector init first (M371 attach before any init script),
  // then formal seed (spec.seedInitScript verbatim) + helper, bundle only on
  // opt-in arms before the event tap, then snapshot fn.
  const expectedNative = ['installUnhandledRejectionHookInPage', 'formal-seed', 'formal-helper', 'event-tap', 'snapshot'];
  const expectedOptIn = ['installUnhandledRejectionHookInPage', 'formal-seed', 'formal-helper', 'bundle', 'event-tap', 'snapshot'];
  assert.deepEqual(world.runs[0].page.initScripts, expectedNative);
  assert.deepEqual(world.runs[3].page.initScripts, expectedNative);
  assert.deepEqual(world.runs[1].page.initScripts, expectedOptIn);
  assert.deepEqual(world.runs[2].page.initScripts, expectedOptIn);
  assert.equal(world.runs.every((r) => r.page.initScriptSources.includes(adapter.seedInitScript)), true, 'spec.seedInitScript injected verbatim on every arm');
  assert.equal(world.runs.every((r) => r.page.initScriptSources.some((s) => s.includes(FORMAL_DUAL_HELPERS_GLOBAL))), true);
  assert.equal(world.runs.filter((r) => r.arm.startsWith('opt-in')).every((r) => r.page.initScriptSources.includes(BUNDLE)), true, 'bundle only on opt-in arms');
  assert.equal(world.runs.filter((r) => r.arm === 'native' || r.arm === 'native-again').every((r) => r.page.initScriptSources.includes(BUNDLE)), false);

  // per-step readback collection ops on every arm (symmetric)
  for (const r of world.runs) {
    assert.equal(evalCount(r, 'evaluateSnapshotInPage'), stepCount);
    assert.equal(evalCount(r, 'formalDualCollectDomReadbackInPage'), stepCount);
    assert.equal(evalCount(r, 'formalDualReadSeedInPage'), stepCount + 1, 'boot read + one read per step');
    assert.equal(evalCount(r, 'formalDualMeasureJsScrollInPage'), 0);
    assert.equal(evalCount(r, 'settleWaitInPage'), stepCount);
    assert.equal(evalCount(r, 'seekInfiniteInPage'), stepCount);
    assert.equal(evalCount(r, 'resumeInfiniteInPage'), stepCount);
    assert.equal(evalCount(r, 'readEventTapInPage'), 1);
    assert.equal(evalCount(r, 'readOptinReadbackInPage'), 1);
  }

  // raw traces: legacy M343 fields + formal fields + M371 collector channels
  const raw = readJson(path.join(outDir, 'raw-traces.json'));
  assert.equal(raw.schemaVersion, 'm2-optin-dual-run-raw/1');
  assert.equal(raw.mission, 'M343');
  assert.equal(raw.traces.length, 4);
  assert.deepEqual(raw.traces.map((tr) => tr.arm), SCHEDULE);
  for (const tr of raw.traces) {
    for (const key of Object.keys(tr)) {
      assert.equal(key.includes('_'), false, `M349 scanKeys rejects snake_case trace key ${key}`);
    }
    for (const key of [
      'gameId', 'arm', 'role', 'steps', 'pageErrors', 'consoleErrors', 'flowError',
      'completedArm', 'expectedSteps', 'eventTap', 'optInReadback', 'optInInstall',
      'optInStats', 'optInArmOk', 'installStatus', 'installError', 'pageErrorCollector',
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(tr, key), true, `${tr.arm} missing legacy field ${key}`);
    }
    assert.equal(tr.completedArm, true);
    assert.equal(tr.flowError, null);
    assert.equal(tr.trajectorySource, 'formal');
    assert.equal(tr.trajectoryId, 'boxhead-menu-and-hud');
    assert.equal(tr.seedInitScriptSource, 'spec.seedInitScript');
    assert.equal(tr.steps.length, stepCount);
    assert.equal(tr.expectedSteps, stepCount);
    assert.equal(tr.ready.ok, true);
    assert.equal(tr.bootSeedReadback.seed, M2_FORMAL_SEED);
    assert.equal(tr.bootSeedReadback.draws, 0);
    assert.equal(tr.seedReadback.draws, stepCount);
    assert.equal(verifySeedReadback(tr.seedReadback).ok, true);
    assert.deepEqual(tr.domReadbackMissingSteps, []);
    assert.deepEqual(tr.seedReadbackFailedSteps, []);
    assert.deepEqual(tr.travel, {});
    assert.equal(tr.pageErrorCollector.status, 'collected');
    assert.deepEqual(tr.pageErrorCollector.measuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
    assert.deepEqual(tr.pageErrorCollector.unmeasuredChannels, []);
    for (const channel of M2_OPTIN_PAGEERROR_CHANNELS) {
      assert.deepEqual(tr[channel], [], `${tr.arm} ${channel}`);
    }
    for (const stepRec of tr.steps) {
      assert.equal(stepRec.ok, true, `${tr.arm}/${stepRec.name}`);
      assert.equal(typeof stepRec.domReadback, 'object');
      assert.equal(stepRec.seedReadbackOk, true);
      assert.equal(verifySeedReadback(stepRec.seedReadback).ok, true);
    }
    const helpOpen = tr.steps.find((s) => s.name === 'help-open');
    assert.equal(helpOpen.domReadback.modal.hasModal, true, 'direct DOM readback captured modal geometry');
    assert.equal(helpOpen.domReadback.modal.openModals[0].id, 'm-help');
    const inGame = tr.steps.find((s) => s.name === 'in-game-ready');
    assert.equal(inGame.domReadback.canvas.backingScaleMatches, true);
    assert.equal(inGame.domReadback.hud.visible, true);
  }

  // outputs written to out/ (never reports/) + markdown carries the formal section
  assert.deepEqual(fs.readdirSync(outDir).sort(), ['OPTIN-DUAL-RUN-REPORT.md', 'optin-dual-run-results.json', 'raw-traces.json'].sort());
  const written = readJson(path.join(outDir, 'optin-dual-run-results.json'));
  assert.equal(written.formal.ok, true);
  assert.equal(written.formal.games[0].arms.native.evaluation.passed, getFormalAssertions('boxhead').length);
  const md = fs.readFileSync(path.join(outDir, 'OPTIN-DUAL-RUN-REPORT.md'), 'utf8');
  assert.match(md, /M2 正式 P0 断言评估（M384 \/ M350 evaluateFormalAssertions）/);
  assert.match(md, /### boxhead（boxhead-menu-and-hud）/);
  assert.match(md, /结论：通过/);
  assert.match(md, /全部游戏 P0 通过：\*\*是\*\*/);
});

test('M384 e2e clash formal: JS scroll plan runs per arm on hover-card; unmeasured touch travel fails closed (p0 green but report.ok=false); injectable touch driver unlocks pass and enforces frozen range/min', async () => {
  // 1. default: no touch driver -> JS measured per arm, touch unmeasured -> formal red, p0 green
  {
    const { world, browser } = createFakeBrowser();
    const report = await runLocalDualRun({
      games: ['clash-royale'],
      bundleScript: BUNDLE,
      browser,
      trajectorySource: 'formal',
    });
    assert.equal(report.p0.ok, true, 'P0 arm comparison itself is green');
    assert.equal(report.formal.ok, false);
    assert.equal(report.ok, false, 'formal failure must fail report.ok even when p0 passes');
    assert.equal(report.formal.stats.passedGames, 0);
    assert.deepEqual(report.formal.stats.failedGameIds, ['clash-royale']);
    const game = report.formal.games[0];
    assert.equal(game.ok, false);
    assert.deepEqual(game.stats.failedAssertionIds, ['cr-deck-travel-touch']);
    assert.deepEqual(game.travel.jsScrollTop['cr-deck-travel-js'].measuredArms, [...OPTIN_DUAL_ARMS]);
    assert.deepEqual(game.travel.touchPairs, {});
    assert.deepEqual(game.travel.touchArms['cr-deck-travel-touch'], { native: null, 'opt-in': null, 'opt-in-again': null, 'native-again': null });
    for (const arm of OPTIN_DUAL_ARMS) {
      assert.equal(game.arms[arm].ok, false);
      assert.equal(game.arms[arm].evaluation.total, 18);
      assert.equal(game.arms[arm].evaluation.passed, 17);
      assert.equal(game.arms[arm].evaluation.failed, 1);
      const ta = game.arms[arm].evaluation.assertions.find((a) => a.id === 'cr-deck-travel-touch');
      assert.equal(ta.ok, false);
      assert.match(ta.problems.join(';'), /missing travel measurement for cr-deck-travel-touch/);
      assert.ok(game.arms[arm].preflightErrors.includes(`touch-travel-unmeasured:cr-deck-travel-touch:${arm}`));
      assert.ok(game.errors.includes(`touch-travel-unmeasured:cr-deck-travel-touch:${arm}`));
    }
    // JS scroll plan executed once per arm at the hover-card anchor with the frozen 64-point plan
    assert.equal(world.runs.length, 4);
    for (const r of world.runs) {
      assert.equal(r.page.jsScrollCalls.length, 1, `${r.arm} js scroll call`);
      const arg = r.page.jsScrollCalls[0];
      assert.equal(arg.selector, '#screen-deck');
      assert.equal(arg.positions.length, CLASH_JS_SCROLL_PLAN.count);
      assert.equal(arg.positions[0], 30);
      assert.equal(arg.reassertFrames, 4);
      assert.equal(arg.minStableFrames, 3);
    }
    const nativeArm = report.formal.games[0].arms.native;
    assert.equal(nativeArm.evaluation.assertions.find((a) => a.id === 'cr-deck-travel-js').ok, true);
    assert.equal(nativeArm.ok, false, 'touch preflight keeps the arm red even though 17/18 assertions passed');
  }

  // 2. measureTouchTravel hook supplies per-arm travelPx -> both pairs measured, formal + report pass
  {
    const { browser } = createFakeBrowser();
    const calls = [];
    const report = await runLocalDualRun({
      games: ['clash-royale'],
      bundleScript: BUNDLE,
      browser,
      trajectorySource: 'formal',
      measureTouchTravel: async (info) => {
        calls.push(`${info.gameId}:${info.arm}:${info.assertionId}:${info.stepName}`);
        return info.arm.startsWith('opt-in') ? 250 : 240;
      },
    });
    assert.equal(report.ok, true, JSON.stringify(report.formal.games[0].errors));
    assert.equal(report.formal.ok, true);
    assert.equal(report.formal.games[0].ok, true);
    assert.equal(report.formal.stats.totalArmAssertions, 18 * 4);
    assert.equal(report.formal.stats.passedArmAssertions, 18 * 4);
    assert.deepEqual(report.formal.games[0].travel.touchPairs, { 'cr-deck-travel-touch': { nativeTravelPx: 240, auditTravelPx: 250 } });
    assert.deepEqual(report.formal.games[0].travel.touchArms['cr-deck-travel-touch'], { native: 240, 'opt-in': 250, 'opt-in-again': 250, 'native-again': 240 });
    assert.deepEqual(calls, OPTIN_DUAL_ARMS.map((arm) => `clash-royale:${arm}:cr-deck-travel-touch:hover-card`));
  }

  // 3. out-of-range ratio fails closed through the runner
  {
    const { browser } = createFakeBrowser();
    const report = await runLocalDualRun({
      games: ['clash-royale'],
      bundleScript: BUNDLE,
      browser,
      trajectorySource: 'formal',
      measureTouchTravel: async (info) => (info.arm.startsWith('opt-in') ? 300 : 240),
    });
    assert.equal(report.p0.ok, true);
    assert.equal(report.ok, false);
    assert.equal(report.formal.ok, false);
    assert.deepEqual(report.formal.games[0].stats.failedAssertionIds, ['cr-deck-travel-touch']);
    assert.match(report.formal.games[0].arms.native.evaluation.assertions.find((a) => a.id === 'cr-deck-travel-touch').problems.join(';'), /travelRatio=1\.25 outside frozen \[0\.9, 1\.11\]/);
  }

  // 4. a single arm below minTravelPxPerArm fails closed (even when primary pair valid)
  {
    const { browser } = createFakeBrowser();
    const report = await runLocalDualRun({
      games: ['clash-royale'],
      bundleScript: BUNDLE,
      browser,
      trajectorySource: 'formal',
      measureTouchTravel: async (info) => {
        if (info.arm === 'native-again') return 100;
        return info.arm.startsWith('opt-in') ? 250 : 240;
      },
    });
    assert.equal(report.ok, false);
    assert.equal(report.formal.games[0].ok, false);
    assert.ok(report.formal.games[0].errors.some((e) => e.startsWith('touch-travel-below-min:cr-deck-travel-touch:native-again:100<200')));
    assert.equal(report.formal.games[0].arms['native-again'].ok, false);
    assert.equal(report.formal.games[0].arms.native.ok, true);
  }

  // 5. measureTravel=false disables extended travel drivers -> JS + touch both fail closed
  {
    const { world, browser } = createFakeBrowser();
    const report = await runLocalDualRun({
      games: ['clash-royale'],
      bundleScript: BUNDLE,
      browser,
      trajectorySource: 'formal',
      measureTravel: false,
    });
    assert.equal(world.runs.every((r) => r.page.jsScrollCalls.length === 0), true, 'no extended JS scroll plan executed when measureTravel=false');
    assert.equal(report.ok, false);
    assert.equal(report.formal.ok, false);
    assert.deepEqual(report.formal.games[0].stats.failedAssertionIds, ['cr-deck-travel-js', 'cr-deck-travel-touch']);
    assert.deepEqual(report.formal.games[0].travel.jsScrollTop['cr-deck-travel-js'].measuredArms, []);
  }
});

test('M384 e2e injected formal spec (auto-detected, incl. JSON round-trip) + missing assertions/mismatch/readback-spec specs fail closed', async (t) => {
  // 1. injected formal spec auto-detected without trajectorySource
  {
    const spec = buildFormalGameSpec('boxhead');
    const { browser } = createFakeBrowser();
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, gameSpecs: [spec] });
    assert.equal(report.ok, true);
    assert.equal(report.formal.ok, true);
    assert.equal(report.environment.trajectorySource, 'formal');
    const roundTripped = JSON.parse(JSON.stringify(spec));
    const { browser: b2 } = createFakeBrowser();
    const r2 = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser: b2, gameSpecs: [roundTripped] });
    assert.equal(r2.ok, true);
    assert.equal(r2.formal.ok, true);
  }

  // 2. missing assertions sidecar: arms/P0 still green but formal fails closed
  {
    const spec = clone(buildFormalGameSpec('boxhead'));
    delete spec.assertions;
    const { browser } = createFakeBrowser();
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, gameSpecs: [spec] });
    assert.equal(report.p0.ok, true);
    assert.equal(report.formal.ok, false);
    assert.equal(report.ok, false, 'missing assertions sidecar is never green');
    const game = report.formal.games[0];
    assert.deepEqual(game.sidecarErrors, ['assertions-missing']);
    assert.ok(game.errors.includes('assertions-missing'));
    assert.equal(report.formal.stats.sidecarErrorGames, 1);
    assert.equal(game.arms.native.ok, true, 'module assertions still evaluated; sidecar error forces game red');
  }

  // 3. tampered assertions sidecar -> assertions-mismatch
  {
    const spec = clone(buildFormalGameSpec('boxhead'));
    spec.assertions[0].id = 'bh-tampered';
    const { browser } = createFakeBrowser();
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, gameSpecs: [spec] });
    assert.equal(report.ok, false);
    assert.equal(report.formal.ok, false);
    assert.deepEqual(report.formal.games[0].sidecarErrors, ['assertions-mismatch']);
  }

  // 4. missing domReadbackSpec: every step readback fails -> step ok=false, P0 + formal red
  {
    const spec = clone(buildFormalGameSpec('boxhead'));
    delete spec.domReadbackSpec;
    const { browser } = createFakeBrowser();
    const outDir = tmpDir(t, 'm384-noreadback-');
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, gameSpecs: [spec], outDir });
    assert.equal(report.p0.ok, false);
    assert.equal(report.formal.ok, false);
    assert.equal(report.ok, false);
    assert.ok(report.formal.games[0].sidecarErrors.includes('dom-readback-spec-missing'));
    assert.equal(report.formal.games[0].arms.native.ok, false);
    const raw = readJson(path.join(outDir, 'raw-traces.json'));
    for (const tr of raw.traces) {
      assert.equal(tr.steps.every((s) => s.ok === false && /domReadback spec missing/.test(s.domReadbackError)), true);
      assert.equal(tr.domReadbackMissingSteps.length, getFormalSteps('boxhead').length);
      assert.equal(tr.completedArm, true);
    }
  }
});

test('M384 e2e failure attribution: opt-in probe failure, seed override/missing seed, and arm crash all fail closed while other arms sweep', async (t) => {
  // 1. opt-in probe failure (hudVisible=false at in-game-ready) fails bh-in-game-hud on opt-in only
  {
    const { browser } = createFakeBrowser({
      snapshotFor: (runInfo, stepName) => {
        const snap = fixtureSnapshotFor(runInfo.gameId, stepName);
        if (runInfo.arm === 'opt-in' && stepName === 'in-game-ready') snap.probes.hudState.hudVisible = false;
        return snap;
      },
    });
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, trajectorySource: 'formal' });
    assert.equal(report.p0.ok, false);
    assert.equal(report.ok, false);
    assert.equal(report.formal.ok, false);
    const game = report.formal.games[0];
    assert.deepEqual(game.stats.failedAssertionIds, ['bh-in-game-hud']);
    assert.equal(game.arms['opt-in'].ok, false);
    assert.equal(game.arms.native.ok, true);
    assert.equal(game.arms['opt-in-again'].ok, true);
    assert.equal(game.arms['native-again'].ok, true);
    assert.ok(game.errors.some((e) => e.startsWith('assertion-failed:opt-in:bh-in-game-hud')));
    assert.match(game.arms['opt-in'].evaluation.assertions.find((a) => a.id === 'bh-in-game-hud').problems.join(';'), /hudState\.hudVisible=false fails eq true/);
  }

  // 2. explicit seed override 42 -> injected script for 42, readback disagrees with fixed formal seed -> fail closed
  {
    const { world, browser } = createFakeBrowser();
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, trajectorySource: 'formal', seed: 42 });
    assert.equal(report.environment.seed, 42);
    assert.equal(world.runs.every((r) => r.page.initScriptSources.some((s) => s.includes('var seed=42>>>0'))), true, 'explicit --seed injects a 42-seeded script on every arm');
    assert.equal(report.p0.ok, true);
    assert.equal(report.formal.ok, false);
    assert.equal(report.ok, false);
    const game = report.formal.games[0];
    assert.deepEqual(game.stats.failedAssertionIds, ['bh-seed-readback']);
    assert.ok(game.errors.some((e) => e.startsWith('seed-readback-failed:opt-in:')), 'per-step seed verification fails closed');
    assert.match(game.arms.native.evaluation.assertions.find((a) => a.id === 'bh-seed-readback').problems.join(';'), /seed=42 != 1592594996/);
  }

  // 3. seed:null disables seed script -> readback missing -> fail closed
  {
    const { world, browser } = createFakeBrowser();
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, trajectorySource: 'formal', seed: null });
    assert.equal(world.runs.every((r) => !r.page.initScripts.includes('formal-seed')), true);
    assert.equal(report.environment.seed, null);
    assert.equal(report.formal.ok, false);
    assert.equal(report.ok, false);
    const game = report.formal.games[0];
    assert.deepEqual(game.stats.failedAssertionIds, ['bh-seed-readback']);
    assert.ok(game.errors.includes('seed-readback-final-missing:native'));
    assert.deepEqual(game.readback.arms.native.seedReadbackFailedSteps.length, getFormalSteps('boxhead').length);
  }

  // 4. arm crash (newContext throws on opt-in): placeholder trace keeps formal fields, collector arm-crashed metadata, other arms swept
  {
    const { world, browser } = createFakeBrowser({
      newContextThrowFor: (index) => (index === 1 ? 'context boom (formal arm crash)' : null),
    });
    const outDir = tmpDir(t, 'm384-crash-');
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, trajectorySource: 'formal', outDir });
    assert.equal(world.contexts.length, 3, 'other arms still swept');
    assert.equal(report.ok, false);
    assert.equal(report.formal.ok, false);
    const game = report.formal.games[0];
    assert.equal(game.arms['opt-in'].ok, false);
    assert.ok(game.arms['opt-in'].preflightErrors.includes('incomplete-arm:opt-in'));
    assert.ok(game.arms['opt-in'].preflightErrors.includes('flow-error:opt-in'));
    assert.equal(game.arms.native.ok, true);
    const raw = readJson(path.join(outDir, 'raw-traces.json'));
    const crashed = raw.traces.find((tr) => tr.arm === 'opt-in');
    assert.ok(crashed);
    assert.match(crashed.flowError, /context boom \(formal arm crash\)/);
    assert.equal(crashed.completedArm, false);
    assert.equal(crashed.trajectorySource, 'formal');
    assert.equal(crashed.trajectoryId, 'boxhead-menu-and-hud');
    assert.deepEqual(crashed.steps, []);
    assert.equal(crashed.pageErrorCollector.status, 'arm-crashed');
    assert.deepEqual(crashed.pageErrorCollector.measuredChannels, []);
    assert.deepEqual(crashed.pageErrors, [], 'legacy pageErrors field kept');
    for (const channel of ['http404s', 'unhandledRejections', 'whiteScreens', 'crashes']) {
      assert.equal(Object.prototype.hasOwnProperty.call(crashed, channel), false, `${channel} absent on crash placeholder`);
    }
  }

  // 5. goto flowError inside the formal driver: trace returned with flowError, contexts still closed, other arms green
  {
    const { world, browser } = createFakeBrowser({
      gotoThrowsFor: (runInfo) => (runInfo.arm === 'opt-in' ? 'goto exploded (formal)' : null),
    });
    const report = await runLocalDualRun({ games: ['boxhead'], bundleScript: BUNDLE, browser, trajectorySource: 'formal' });
    assert.equal(world.contexts.length, 4);
    assert.equal(world.contexts.every((c) => c.closeCalls === 1), true, 'contexts closed even when goto throws');
    assert.equal(report.ok, false);
    assert.equal(report.formal.ok, false);
    const game = report.formal.games[0];
    assert.equal(game.arms['opt-in'].ok, false);
    assert.ok(game.arms['opt-in'].preflightErrors.includes('flow-error:opt-in'));
    assert.ok(game.arms['opt-in'].preflightErrors.includes('incomplete-arm:opt-in'));
    assert.equal(game.arms['opt-in'].evaluation.ok, false);
    assert.equal(game.arms.native.ok, true);
  }
});

test('M384 e2e old M310 path unchanged: tiny injected spec keeps runTrajectoryArm/legacy seed/report shape and has no formal section', async (t) => {
  const { world, browser } = createFakeBrowser();
  const outDir = tmpDir(t, 'm384-legacy-');
  const report = await runLocalDualRun({
    games: ['clash-royale'],
    bundleScript: BUNDLE,
    browser,
    gameSpecs: [tinyLegacySpec('clash-royale')],
    outDir,
  });
  assert.equal(report.schemaVersion, LOCAL_DUAL_RUN_SCHEMA_VERSION);
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true);
  assert.equal(report.p0.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'formal'), false, 'no formal section without formal specs');
  assert.equal(Object.prototype.hasOwnProperty.call(report.environment, 'trajectorySource'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(report.environment, 'formalAssertionsEvaluator'), false);
  // init scripts: legacy randomSeedInitScriptSource (Math.random=function), no formal helper/seed
  assert.deepEqual(world.runs[0].page.initScripts, ['installUnhandledRejectionHookInPage', 'seed', 'event-tap', 'snapshot']);
  assert.deepEqual(world.runs[1].page.initScripts, ['installUnhandledRejectionHookInPage', 'seed', 'bundle', 'event-tap', 'snapshot']);
  assert.equal(world.runs.every((r) => r.page.initScripts.includes('formal-seed') || r.page.initScripts.includes('formal-helper')), false);
  assert.equal(world.runs.every((r) => r.page.initScriptSources.some((s) => s.includes('Math.random=function') && !s.includes('__auditM2SeedReadback'))), true);
  // no formal evaluate calls; 5 legacy snapshots per arm
  for (const r of world.runs) {
    assert.equal(evalCount(r, 'evaluateSnapshotInPage'), 5);
    assert.equal(evalCount(r, 'formalDualCollectDomReadbackInPage'), 0);
    assert.equal(evalCount(r, 'formalDualReadSeedInPage'), 0);
    assert.equal(evalCount(r, 'formalDualMeasureJsScrollInPage'), 0);
  }
  const raw = readJson(path.join(outDir, 'raw-traces.json'));
  for (const tr of raw.traces) {
    assert.equal(Object.prototype.hasOwnProperty.call(tr, 'trajectorySource'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(tr, 'domReadbackMissingSteps'), false);
    assert.equal(tr.steps.length, 5);
    assert.equal(tr.steps.every((s) => !Object.prototype.hasOwnProperty.call(s, 'domReadback')), true);
    assert.equal(tr.pageErrorCollector.status, 'collected');
  }
  const md = fs.readFileSync(path.join(outDir, 'OPTIN-DUAL-RUN-REPORT.md'), 'utf8');
  assert.equal(md.includes('M2 正式 P0 断言评估（M384'), false, 'legacy markdown unchanged');
});

test('M384 CLI + parseArgs: --formal / --trajectory-source / --no-travel parsed; --formal without bundle exits 2 with a fail-closed pending formal section', (t) => {
  const defaults = parseArgs([]);
  assert.equal(defaults.trajectorySource, 'm310');
  assert.equal(defaults.measureTravel, true);
  assert.equal(parseArgs(['--formal']).trajectorySource, 'formal');
  assert.equal(parseArgs(['--trajectory-source', 'formal']).trajectorySource, 'formal');
  assert.equal(parseArgs(['--trajectory-source=m310']).trajectorySource, 'm310');
  assert.equal(parseArgs(['--no-travel']).measureTravel, false);
  assert.throws(() => parseArgs(['--trajectory-source', 'bogus']), /--trajectory-source must be/);
  assert.match(LOCAL_DUAL_RUN_USAGE, /--formal/);
  assert.match(LOCAL_DUAL_RUN_USAGE, /--trajectory-source m310\|formal/);
  assert.match(LOCAL_DUAL_RUN_USAGE, /--no-travel/);

  const outDir = tmpDir(t, 'm384-cli-');
  const cli = spawnSync(process.execPath, [LOCAL_RUN_PATH, '--formal', '--games', 'boxhead', '--out-dir', outDir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(cli.status, 2, `pending CLI must exit 2: stderr=${cli.stderr}`);
  const stdout = JSON.parse(cli.stdout);
  assert.equal(stdout.status, 'pending-integration');
  assert.equal(stdout.ok, false);
  assert.deepEqual(stdout.formal, { evaluated: false, ok: false, stats: null });
  assert.deepEqual(fs.readdirSync(outDir), ['optin-dual-run-results.json']);
  const written = readJson(path.join(outDir, 'optin-dual-run-results.json'));
  assert.equal(written.schemaVersion, LOCAL_DUAL_RUN_SCHEMA_VERSION);
  assert.equal(written.status, 'pending-integration');
  assert.equal(written.environment.trajectorySource, 'formal');
  assert.equal(written.formal.evaluated, false);
  assert.equal(written.formal.ok, false);
  assert.match(written.formal.errors[0], /status=pending-integration/);
  assert.equal(written.p0, null);

  const help = spawnSync(process.execPath, [LOCAL_RUN_PATH, '--help'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(help.status, 0);
  assert.equal(help.stdout.trim(), LOCAL_DUAL_RUN_USAGE);
});

test('M384 source teeth: formal path stays wired to evaluateFormalAssertions + M371 collector and the default trajectory source remains m310', () => {
  assert.equal(M310_TRAJECTORY_SOURCE, 'm310');
  assert.equal(resolveTrajectorySource({}), 'm310');
  assert.equal(LOCAL_RUN_SRC.includes('evaluateFormalAssertions('), true);
  assert.equal(LOCAL_RUN_SRC.includes('attachOptinArmPageErrorCollector('), true);
  assert.equal(LOCAL_RUN_SRC.includes('formalDualCollectDomReadbackInPage'), true);
  assert.equal(LOCAL_RUN_SRC.includes('formalDualReadSeedInPage'), true);
  assert.equal(LOCAL_RUN_SRC.includes('formalDualMeasureJsScrollInPage'), true);
  assert.equal(LOCAL_RUN_SRC.includes('validateFormalSpecSidecar('), true);
  assert.equal(LOCAL_RUN_SRC.includes('p0.ok === true && (formalSection === null || formalSection.ok === true)'), true);
});

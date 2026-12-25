// M2 real-game interaction trajectories (pure data, no functions).
//
// These are the declared, replayable interaction scripts executed verbatim
// by BOTH arms (native Chromium DOM and bridge-guard arm) on the SAME game
// build. Selectors/steps are adapted from the already browser-validated
// m0b flows (clash 18 steps / boxhead 15 steps PASS in reports/m0b) and the
// safety-audit trajectories, narrowed to the deterministic DOM-behaviour
// surface: screen switching, deck/modal state, filters, battle entry,
// pause/resume and return-to-title. Wall-clock steady-state sampling is
// deliberately excluded: traces compare observable state after each step,
// not timing, and game timers keep running between steps in both arms.

export const M2_GAMES = Object.freeze(['clash-royale', 'boxhead']);

export const M2_VIEWPORT = Object.freeze({ width: 390, height: 844, deviceScaleFactor: 1 });

// Entry html inside each game's site/ directory (both games ship game.html
// as lowpoly entry; index.html is a byte-identical alias in both builds).
export const GAME_ENTRY = Object.freeze({
  'clash-royale': 'game.html',
  boxhead: 'game.html',
});

// Probe expressions are declarative lookups evaluated in-page by the
// worker. Each probe is a named field extractor; the worker implements
// exactly these names and fails loudly on unknown names (no silent skip).
export const PROBE_NAMES = Object.freeze([
  'screens', 'deckState', 'battleState', 'hudState', 'modalState',
  'lobbyState', 'pauseState', 'titleState',
]);

function step(name, action, extra = {}) {
  return { name, action, ...extra };
}

export const CLASH_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('open-deck', 'click', { selector: '#main-menu [data-action="deck"]' }),
  step('deck-ready', 'waitFor', { expect: '#card-collection > [data-card-id]' }),
  step('filter-spell', 'click', { selector: '#card-filters button[data-filter="spell"]' }),
  step('filter-all', 'click', { selector: '#card-filters button[data-filter="all"]' }),
  step('hover-card', 'hover', { selector: '#card-collection > [data-card-id]' }),
  step('start-battle', 'click', { selector: '#start-battle' }),
  step('battle-ready', 'waitFor', { expect: '#hand > .card' }),
  step('select-card', 'click', { selector: '#hand > .card' }),
  step('clear-selection', 'pressKey', { key: 'Escape' }),
  step('pause-battle', 'click', { selector: '#pause-btn' }),
  step('resume-battle', 'click', { selector: '#resume-btn' }),
  step('pause-again', 'click', { selector: '#pause-btn' }),
  step('quit-to-title', 'click', { selector: '#quit-battle-btn' }),
  step('title-again', 'waitFor', { expect: '#screen-title' }),
].map((s) => Object.freeze(s)));

export const BOXHEAD_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('open-help', 'click', { selector: '#main-menu [data-act="help"]' }),
  step('close-help', 'click', { selector: '#m-help [data-close]' }),
  step('open-settings', 'click', { selector: '#main-menu [data-act="settings"]' }),
  step('settings-tab-game', 'click', { selector: '#set-tabs button[data-tab="game"]' }),
  step('close-settings', 'click', { selector: '#m-settings [data-close]' }),
  step('open-scores', 'click', { selector: '#main-menu [data-act="scores"]' }),
  step('close-scores', 'click', { selector: '#m-scores [data-close]' }),
  step('enter-lobby', 'click', { selector: '#main-menu [data-act="play"]' }),
  step('toggle-adv-on', 'click', { selector: '#adv-toggle' }),
  step('toggle-adv-off', 'click', { selector: '#adv-toggle' }),
  step('start-game', 'click', { selector: '#start-btn' }),
  step('in-game-ready', 'waitFor', { expect: '#hud' }),
  step('aim-move', 'mouseMove', { x: 240, y: 300 }),
  step('pause-game', 'pressKey', { key: 'Escape' }),
  step('resume-game', 'click', { selector: '#pause [data-act="resume"]' }),
  step('pause-again', 'pressKey', { key: 'Escape' }),
  step('quit-open-confirm', 'click', { selector: '#pause [data-act="quit"]' }),
  step('confirm-quit', 'click', { selector: '#confirm-ok' }),
  step('title-again', 'waitFor', { expect: '#scr-title' }),
].map((s) => Object.freeze(s)));

export const GAME_STEPS = Object.freeze({
  'clash-royale': CLASH_STEPS,
  boxhead: BOXHEAD_STEPS,
});

// Which probes are recorded after every step for each game. The worker
// snapshots the listed probes plus the generic screen/visibility map.
export const GAME_PROBES = Object.freeze({
  'clash-royale': Object.freeze(['screens', 'deckState', 'battleState', 'modalState']),
  boxhead: Object.freeze(['screens', 'hudState', 'modalState', 'lobbyState', 'pauseState', 'titleState']),
});

export function getGameSteps(gameId) {
  const steps = GAME_STEPS[gameId];
  if (!steps) throw new Error(`Unsupported M2 game: ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  return steps;
}

export function getGameProbes(gameId) {
  const probes = GAME_PROBES[gameId];
  if (!probes) throw new Error(`Unsupported M2 game: ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  return probes;
}

export function assertValidSteps(gameId, steps) {
  if (!Array.isArray(steps) || steps.length < 5) {
    throw new Error(`Trajectory for ${gameId} must have at least 5 steps`);
  }
  const names = new Set();
  for (const s of steps) {
    if (!s || typeof s.name !== 'string' || !s.name) throw new Error(`Trajectory ${gameId} has a step without a name`);
    if (names.has(s.name)) throw new Error(`Trajectory ${gameId} has duplicate step name: ${s.name}`);
    names.add(s.name);
    if (typeof s.action !== 'string' || !s.action) throw new Error(`Trajectory ${gameId} step ${s.name} has no action`);
    if ((s.action === 'click' || s.action === 'hover') && (typeof s.selector !== 'string' || !s.selector)) {
      throw new Error(`Trajectory ${gameId} step ${s.name} (${s.action}) requires a selector`);
    }
    if (s.action === 'pressKey' && (typeof s.key !== 'string' || !s.key)) {
      throw new Error(`Trajectory ${gameId} step ${s.name} (pressKey) requires a key`);
    }
    if (s.action === 'waitFor' && (typeof s.expect !== 'string' || !s.expect)) {
      throw new Error(`Trajectory ${gameId} step ${s.name} (waitFor) requires an expect selector`);
    }
  }
  return true;
}

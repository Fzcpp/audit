// M2 real-game interaction trajectories (pure data, no functions).
//
// These are the declared, replayable interaction scripts executed verbatim
// by BOTH arms (native Chromium DOM and bridge-guard arm) on the SAME game
// build. clash/boxhead steps are adapted from the already browser-validated
// m0b flows (clash 18 steps / boxhead 15 steps PASS in reports/m0b) and the
// safety-audit trajectories, narrowed to the deterministic DOM-behaviour
// surface: screen switching, deck/modal state, filters, battle entry,
// pause/resume and return-to-title. Wall-clock steady-state sampling is
// deliberately excluded: traces compare observable state after each step,
// not timing, and game timers keep running between steps in both arms.
//
// M301 follow-up (M295 survey of sweep2's remaining 4/9 nondeterminism):
//   - A1 snapshot settle wait lives in ./settle-wait.mjs: the worker
//     waits for finite animations to finish (+ double rAF) before each
//     snapshot and pauses infinite animations only during the snapshot
//     read (three-arm symmetric), retiring the fixed 320ms wait that
//     caught finite entrance tails and infinite float phases mid-flight.
//   - A2 metro-dash: trajectory no longer starts a run. Post-start
//     #score/#distance HUD texts are wall-clock integrals (world.ts
//     distance += speed*dt) sampled at different instants per arm, so
//     the declared surface is the deterministic ready/menu state only.
//   - clash exit parity: during the battle countdown selectCard() is
//     gated off (game.ts phase check), so the old clear-selection
//     Escape actually OPENED the pause modal and shifted every later
//     Escape by one toggle; quit then found #quit-battle-btn hidden
//     with the modal closed. The extra Escape is removed (see the
//     CLASH_STEPS note); random-dice's demo-match floater layer stayed
//     a disclosed red at M301 (B-item); M310 supersedes that with an
//     explicitly declared per-game ignored DOM region, see below.
//
// M310 follow-up (round 2 residuals after M301):
//   - clash-royale #0 title-stable / #13 title-again Δ0.08px rect
//     residual: the infinite .brand-crown float seek+pause was not
//     committed before the snapshot read. settle-wait.mjs
//     seekInfiniteInPage now waits for animation.ready + >=2 rAF frames
//     and re-anchors currentTime=0; the caliber stays strict
//     (ignoreRects=false, no geometry tolerance).
//   - random-dice: the menu runs an AI-vs-AI demo battle seeded with
//     Math.random() (src/app.ts startDemo) whose floating-text pool
//     (#floaters children, src/render/fx/floater.ts) is random per arm
//     at every step; no menu state stops the demo. The demo floater
//     layer is declared as an explicit per-game ignored DOM region
//     (GAME_IGNORED_DOM_REGIONS, child subtree only, disclosed in the
//     report); the global live-field caliber is NOT widened.
//   - fruit-ninja toggle-sound targeted #sound-btn inside the hidden
//     #hud on the start screen; the start screen's own visible toggle
//     is #start-sound (same toggleMute handler, aria-pressed/text
//     witness). crossy-road's boot tutorial auto-opens on a fresh
//     profile (!tutorialSeen(), src/main.ts) covering #help-btn; the
//     trajectory closes the boot tutorial before clicking #help-btn.
//     sheep-sheep #view-btn lives in the in-game HUD (hidden in menu)
//     and #pause-btn is covered by #progress-wrap during play; the
//     view toggle runs after the tutorial is dismissed and
//     pause/resume use the game's Escape handler.
//   - boxhead: the adaptive-quality boot lock (capLocked tier 0 ->
//     #stage width 390) is awaited before the first snapshot so the
//     transient 234x506 canvas backing size can no longer land on one
//     arm only at step #2. The start-game click also declares a
//     post-click waitFor (html.in-game:not(.loading)) because
//     gameDemo.ts start() is async (loading -> await Game.create ->
//     in-game); the snapshot must not sample that in-flight state.
//
// M372 follow-up (M368 local sweep real Chrome residuals):
//   - boxhead: the adaptive-quality boot can settle at any declared QUALITY
//     tier width on local headless Chrome (390/331/280/234 = floor(390 * scale)
//     at the M2 390px viewport, DPR1, default renderScale 1), so the shared
//     GAME_STEPS tier0 `#stage[width="390"]` wait timed out (M368). GAME_STEPS
//     keeps the M310 tier0 contract untouched; the sweep-safe trajectory
//     (SWEEP_GAME_STEPS.boxhead) waits for any declared tier width, matching
//     the M350 formal BOXHEAD_STAGE_LOCK_SELECTOR policy.
//   - crossy-road: in a fresh standalone context (no iframe parent) the
//     `#pause-exit` click runs exitToHub() -> history.back() to about:blank
//     (src/main.ts), so the post-arm fail-closed white-screen probe honestly
//     read a blank document (M368 whiteScreens=1). GAME_STEPS keeps the M310
//     `#pause-exit` step untouched; SWEEP_GAME_STEPS['crossy-road'] ends on
//     the visible #pause overlay instead and never navigates away. Genuine
//     white screens are still probed unchanged (fail-closed).
//
// M281 follow-up (M265 run5 defects):
//   - clash pause: the #pause-btn click timed out in run5 because the
//     button sits under the battle canvas / notice layers at the
//     390x844 viewport (Playwright actionability). The trajectory now
//     presses Escape (the game's own keyboard handler pauses/resumes)
//     and force-clicks the modal buttons, which are covered at
//     document start / during the opening countdown.
//   - boxhead timing probe: hudState.timeText is a wall-clock value
//     (elapsed seconds), so two native passes diverge whenever
//     sampling straddles a 1s boundary (run5: native-vs-native
//     mismatch at aim-move). Only timeText is declared live (see
//     LIVE_PROBE_FIELDS); zombiesText stays compared so a real
//     #h-zombies regression cannot be masked. The normalizer keeps
//     exactly the declared fields out of the matched comparison,
//     while still reporting the raw values in the trace.
//     Deterministic HUD fields (score, wave, pause visibility, ...)
//     stay compared.
//   - the other seven games get minimal declared trajectories
//     (title-stable -> one safe modal/entry interaction -> optional
//     battle entry -> pause/quit where deterministic) so the
//     pageerror sweep covers all 9 games; countdown/timer/fall
//     dynamics are excluded from probes for the same wall-clock
//     reason (see GAME_PROBES notes).

export const M2_GAMES = Object.freeze([
  'clash-royale', 'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker',
  'crossy-road', 'flippy-knife', 'sheep-sheep', 'random-dice',
]);

export const M2_VIEWPORT = Object.freeze({ width: 390, height: 844, deviceScaleFactor: 1 });

// Entry html inside each game's site/ directory (lowpoly.json `entry`).
export const GAME_ENTRY = Object.freeze({
  'clash-royale': 'game.html',
  boxhead: 'game.html',
  'metro-dash': 'index.html',
  'fruit-ninja': 'index.html',
  'brick-breaker': 'index.html',
  'crossy-road': 'game.html',
  'flippy-knife': 'game.html',
  'sheep-sheep': 'game.html',
  'random-dice': 'game.html',
});

// Probe expressions are declarative lookups evaluated in-page by the
// worker. Each probe is a named field extractor; the worker implements
// exactly these names and fails loudly on unknown names (no silent skip).
export const PROBE_NAMES = Object.freeze([
  'screens', 'deckState', 'battleState', 'hudState', 'modalState',
  'lobbyState', 'pauseState', 'titleState', 'genericState',
]);

// Probe fields that are WALL-CLOCK values by nature: they describe
// *when* the sample was taken, not DOM behaviour, so they are excluded
// from trace matching (kept verbatim in the raw trace and in the
// normalized snapshot for the report). The caliber is NARROW and
// per-game (M281 review P2-2): only elapsed-timer text is live —
// `zombiesText` stays COMPARED (a real #h-zombies text regression must
// not be masked), and `genericState` declares nothing because
// snapshot.mjs genericState never emits timer/score text fields.
// This is a disclosed caliber, never a forged match: the report
// renders ignoreLiveFields=true whenever any swept game declares live
// fields, and the raw traces still carry the values.
export const LIVE_PROBE_FIELDS = Object.freeze({
  hudState: Object.freeze(['timeText']),
  battleState: Object.freeze(['timerText']),
});

// Per-game live-field maps. Only games whose probes actually emit a
// wall-clock timer text declare one; every other game gets {}.
export const GAME_LIVE_FIELDS = Object.freeze({
  'clash-royale': Object.freeze({ battleState: Object.freeze(['timerText']) }),
  boxhead: Object.freeze({ hudState: Object.freeze(['timeText']) }),
  'metro-dash': Object.freeze({}),
  'fruit-ninja': Object.freeze({}),
  'brick-breaker': Object.freeze({}),
  'crossy-road': Object.freeze({}),
  'flippy-knife': Object.freeze({}),
  'sheep-sheep': Object.freeze({}),
  'random-dice': Object.freeze({}),
});

// Union of per-game live fields across a game set (report caliber).
// Keyed strictly through getGameLiveFields: an unknown game id throws,
// exactly like getGameSteps/getGameProbes — silently treating an
// unknown game as "no live fields" would let a typo'd swept set
// shrink the declared caliber without any signal (M281-R3).
// M301 guard (M2_ZERO_RECT_TOLERANCE, renamed in M301-R1): the M2
// geometry caliber stays at ZERO tolerance. rect wobbles from
// animation phase are removed by the settle wait (A1), never by
// widening the comparison; a tolerance knob is a B-item that needs an
// explicit ruling (M295 B1). Tests pin this object — and analytically
// scan every tools/m2 source for any other declared value — so no
// silent tolerance can creep into the caliber.
export const M2_ZERO_RECT_TOLERANCE = Object.freeze({ rectTolerancePx: 0 });

export function unionLiveProbeFields(gameIds) {
  const out = {};
  for (const id of gameIds || []) {
    const map = getGameLiveFields(id);
    for (const [probe, fields] of Object.entries(map)) {
      out[probe] = [...new Set([...(out[probe] || []), ...fields])];
    }
  }
  return out;
}

// M310: per-game declared KNOWN-RANDOM DOM regions that are removed
// from the COMPARED tree only (the raw trace keeps the literal values;
// the #floaters node itself — tag/id/attrs/rect — stays compared, only
// its child subtree is dropped). This is a per-game explicit
// declaration, not a global caliber change: every other game declares
// none, the geometry caliber stays ignoreRects=false / zero tolerance,
// and the live probe fields (GAME_LIVE_FIELDS) are unchanged.
// random-dice evidence: games/random-dice/src/app.ts enterMenu() ->
// startDemo() always starts an AI-vs-AI demo battle with
// Math.random() seed and preset decks while the menu is up, and
// src/render/battleView.ts handleEvents -> render/fx/floater.ts
// spawn() writes random text/position/visibility into the 44-element
// #floaters pool; no menu screen stops the demo, so the menu DOM
// cannot avoid it (M301 sweep: every random-dice step differed only
// inside #ui > #floaters).
export const GAME_IGNORED_DOM_REGIONS = Object.freeze({
  'clash-royale': Object.freeze([]),
  boxhead: Object.freeze([]),
  'metro-dash': Object.freeze([]),
  'fruit-ninja': Object.freeze([]),
  'brick-breaker': Object.freeze([]),
  'crossy-road': Object.freeze([]),
  'flippy-knife': Object.freeze([]),
  'sheep-sheep': Object.freeze([]),
  'random-dice': Object.freeze([
    Object.freeze({
      selector: '#floaters',
      scope: 'child-subtree',
      label: 'random-demo-floaters',
      reason: '菜单背景 AI 演示对局（app.ts startDemo 用 Math.random 种子/卡组，floater.ts spawn 写入文本/坐标/显隐）无确定性菜单态可避开；仅忽略 #floaters 子节点，节点本身/其余 DOM/probes/pageErrors 照常比对',
    }),
  ]),
});

export function getGameIgnoredDomRegions(gameId) {
  if (!Object.prototype.hasOwnProperty.call(GAME_IGNORED_DOM_REGIONS, gameId)) {
    throw new Error(`Unsupported M2 game: ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  }
  return GAME_IGNORED_DOM_REGIONS[gameId];
}

// Per-game ignored regions for a swept set; games without any are
// omitted (an unknown gameId throws, like unionLiveProbeFields).
export function ignoredDomRegionsMap(gameIds) {
  const out = {};
  for (const id of gameIds || []) {
    const regions = getGameIgnoredDomRegions(id);
    if (regions.length) out[id] = regions;
  }
  return out;
}

function step(name, action, extra = {}) {
  return { name, action, ...extra };
}

// M301 parity fix (sweep2: quit-to-title/title-again red in all three
// arms): select-card during countdown selects nothing (game.ts
// selectCard gates on phase normal/overtime), so the former
// clear-selection Escape opened the pause modal and every following
// Escape flipped resume/pause one step late; quit-to-title then ran
// with the modal closed and #quit-battle-btn invisible. Removing the
// extra Escape restores pause -> resume -> pause-again -> visible quit
// in BOTH phases: if countdown already ended (selection active), the
// first Escape clears it and the next opens the modal — quit still
// lands in the paused-visible state. battleState.selectedCards stays
// the per-step witness either way.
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
  step('pause-battle', 'pressKey', { key: 'Escape' }),
  step('resume-battle', 'pressKey', { key: 'Escape' }),
  step('pause-again', 'pressKey', { key: 'Escape' }),
  step('quit-to-title', 'click', { selector: '#quit-battle-btn', force: true }),
  step('title-again', 'waitFor', { expect: '#screen-title' }),
].map((s) => Object.freeze(s)));

// M372: boxhead adaptive-quality backing-store widths, grounded in
// games/boxhead/src/demo/gameDemo.ts (`QUALITY` scales [1, 0.85, 0.72, 0.6],
// `applySettings()`/`layout()` -> `renderer.setSize(v.w, v.h)` with menu
// viewport `innerWidth` 390 at M2_VIEWPORT, DPR1, default renderScale 1) and
// games/boxhead/site/demo/game-demo.js:16673 (`canvas.width =
// Math.floor(width * _pixelRatio)`). autoQualityTick() can downgrade the boot
// tier before capLocked, so any declared tier width is a legitimate settled
// canvas state; only tier0's 390 is the M310 formal-arm pin.
export const BOXHEAD_SWEEP_QUALITY_SCALES = Object.freeze([1, 0.85, 0.72, 0.6]);
export const BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR = BOXHEAD_SWEEP_QUALITY_SCALES
  .map((scale) => `#stage[width="${Math.floor(M2_VIEWPORT.width * scale)}"]`)
  .join(', ');

export const BOXHEAD_STEPS = Object.freeze([
  // M310: boxhead's adaptive-quality boot transiently downgrades its
  // WebGL canvas backing store (site/demo/game-demo.js autoQualityTick:
  // tier++ under boot load) and then locks at tier 0 once three checks
  // pass (capLocked = true; tier = 0; applySettings()), which sets the
  // #stage canvas width/height attributes to the full viewport
  // (390x844 at DPR1). Step #2 previously straddled that wall-clock
  // lock (native 234x506 vs bridge-guard 390x844). Waiting for the
  // locked backing width before the first snapshot pins every step to
  // the same settled DOM state.
  step('stage-lock', 'waitFor', { expect: '#stage[width="390"]' }),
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
  // M310: clicking #start-btn launches an ASYNC Game.create() (boxhead
  // gameDemo.ts start(): root.classList.add('loading') ... await
  // Game.create(...) ... root.classList.add('in-game') ... finally
  // remove('loading')). The snapshot right after the click sampled that
  // in-flight transition (native in-game vs native-again/bridge still
  // loading in the M310 sweep). The declared post-click condition waits
  // for the settled in-game DOM state before the snapshot is taken.
  step('start-game', 'click', { selector: '#start-btn', waitFor: 'html.in-game:not(.loading)' }),
  step('in-game-ready', 'waitFor', { expect: '#hud' }),
  step('aim-move', 'mouseMove', { x: 240, y: 300 }),
  step('pause-game', 'pressKey', { key: 'Escape' }),
  step('resume-game', 'click', { selector: '#pause [data-act="resume"]', force: true }),
  step('pause-again', 'pressKey', { key: 'Escape' }),
  step('quit-open-confirm', 'click', { selector: '#pause [data-act="quit"]', force: true }),
  step('confirm-quit', 'click', { selector: '#confirm-ok', force: true }),
  step('title-again', 'waitFor', { expect: '#scr-title' }),
].map((s) => Object.freeze(s)));

// M372: sweep-safe boxhead trajectory — tier0-only stage-lock replaced by the
// declared adaptive-quality tier set; every other step stays byte-identical.
export const BOXHEAD_SWEEP_STEPS = Object.freeze([
  Object.freeze({ ...BOXHEAD_STEPS[0], expect: BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR }),
  ...BOXHEAD_STEPS.slice(1),
]);

// Minimal deterministic trajectories for the seven M265-unswept games.
// Each stays on the menu/modal surface (plus battle entry where the
// entry click is deterministic) and never samples falling/timer
// dynamics. Selectors verified against each game's src/main.ts
// bindings and site HTML (M281).

// M301 A2: no start-run. Once running, #score/#distance are wall-clock
// integrals written every frame from world.distance (speed*dt), so
// identical arms sampled at different instants legitimately differ by
// ~11-16 points (sweep2: 5 divergent steps, all HUD text). The
// deterministic surface is the ready/menu state; typing KeyM toggles
// the same sfx switch as the button and lands on the same
// updateSoundButton DOM state, while Escape in ready state proves the
// keyboard handler ignores it (no state change). Battle-entry proof
// for metro is intentionally dropped here — the M2 bar is DOM-behaviour
// determinism, and live-entry wall-clock texts would need a B-ruling
// (root-text live masking) that was not granted.
export const METRO_DASH_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('toggle-sound', 'click', { selector: '#sound-btn', force: true }),
  step('toggle-sound-back', 'click', { selector: '#sound-btn', force: true }),
  step('escape-ready', 'pressKey', { key: 'Escape' }),
  step('toggle-sound-key', 'pressKey', { key: 'm' }),
  step('toggle-sound-key-back', 'pressKey', { key: 'm' }),
].map((s) => Object.freeze(s)));

export const FRUIT_NINJA_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('select-arcade', 'click', { selector: '.mode-card[data-mode="arcade"]' }),
  step('select-classic', 'click', { selector: '.mode-card[data-mode="classic"]' }),
  // M310: #sound-btn lives in #hud, which is hidden on the start
  // screen ("Element is not visible" in all three arms, M301). The
  // start screen's own visible toggle is #start-sound (site/index.html
  // start-foot), bound to the same toggleMute() handler and updating
  // aria-pressed/text via applyMuteUi (src/main.ts).
  step('toggle-sound', 'click', { selector: '#start-sound' }),
  step('toggle-sound-back', 'click', { selector: '#start-sound' }),
  step('start-game', 'click', { selector: '#start-btn' }),
  step('running-stable', 'waitMs', { ms: 300 }),
  step('pause-game', 'click', { selector: '#pause-btn' }),
  step('resume-game', 'click', { selector: '#resume-btn', force: true }),
  step('pause-again', 'click', { selector: '#pause-btn' }),
  step('quit-to-menu', 'click', { selector: '#pause-menu-btn', force: true }),
].map((s) => Object.freeze(s)));

export const BRICK_BREAKER_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('open-help', 'click', { selector: '#btn-help' }),
  step('close-help', 'click', { selector: '#btn-help-back' }),
  step('open-levels', 'click', { selector: '#btn-campaign' }),
  step('levels-ready', 'waitFor', { expect: '#level-grid' }),
  step('back-to-title', 'click', { selector: '#btn-back' }),
  step('start-endless', 'click', { selector: '#btn-endless' }),
  step('running-stable', 'waitMs', { ms: 300 }),
  step('pause-game', 'click', { selector: '#btn-pause' }),
  step('resume-game', 'click', { selector: '#btn-resume', force: true }),
  step('pause-again', 'click', { selector: '#btn-pause' }),
  step('quit-to-title', 'click', { selector: '#btn-pause-exit', force: true }),
].map((s) => Object.freeze(s)));

export const CROSSY_ROAD_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('play-ready', 'waitFor', { expect: '#play-btn:not([disabled])' }),
  // M310: on a fresh profile (!tutorialSeen(), src/main.ts boot) the
  // tutorial auto-opens and sets #menu inert, so a direct #help-btn
  // click is intercepted by #tutorial (M301: all three arms timed out).
  // Acknowledge the boot tutorial first, then exercise the real
  // #help-btn open path and close it again.
  step('tutorial-boot', 'waitFor', { expect: '#tutorial' }),
  step('close-boot-tutorial', 'click', { selector: '#tutorial-close' }),
  step('open-tutorial', 'click', { selector: '#help-btn' }),
  step('close-tutorial', 'click', { selector: '#tutorial-close' }),
  step('open-records', 'click', { selector: '#records-btn' }),
  step('close-records', 'click', { selector: '#records-close', force: true }),
  step('start-run', 'click', { selector: '#play-btn' }),
  step('running-stable', 'waitMs', { ms: 300 }),
  step('pause-run', 'click', { selector: '#pause-btn' }),
  step('resume-run', 'click', { selector: '#resume-btn', force: true }),
  step('pause-again', 'click', { selector: '#pause-btn' }),
  step('exit-to-menu', 'click', { selector: '#pause-exit', force: true }),
].map((s) => Object.freeze(s)));

// M372: crossy-road's #pause-exit calls exitToHub() (src/main.ts:722-736);
// outside an iframe it runs history.back() (fresh Playwright page history
// includes about:blank -> goto), navigating away from the app. The sweep
// replacement keeps the deterministic in-app surface and ends on the paused
// overlay (#pause unhidden by setState('paused'), src/main.ts:533-536)
// instead of triggering an intentional standalone exit navigation. Do not
// add any hub-exit/navigation control here; the white-screen probe stays
// fail-closed on genuine blank documents.
export const CROSSY_ROAD_SWEEP_STEPS = Object.freeze([
  ...CROSSY_ROAD_STEPS.filter((s) => s.name !== 'exit-to-menu' && s.selector !== '#pause-exit'),
  Object.freeze(step('paused-visible', 'waitFor', { expect: '#pause' })),
]);

export const FLIPPY_KNIFE_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('select-target', 'click', { selector: '#mode-grid [data-mode="target"]' }),
  step('select-combo', 'click', { selector: '#mode-grid [data-mode="combo"]' }),
  step('toggle-sound', 'click', { selector: '#menu-sound' }),
  step('toggle-sound-back', 'click', { selector: '#menu-sound' }),
  step('open-shop', 'click', { selector: '#knife-pick' }),
  step('close-shop', 'click', { selector: '#shop-back' }),
  step('start-game', 'click', { selector: '#start-btn' }),
  step('running-stable', 'waitMs', { ms: 300 }),
  step('pause-game', 'click', { selector: '#pause-btn' }),
  step('resume-game', 'click', { selector: '#resume-btn', force: true }),
  step('pause-again', 'click', { selector: '#pause-btn' }),
  step('quit-to-menu', 'click', { selector: '#pause-menu-btn', force: true }),
].map((s) => Object.freeze(s)));

export const SHEEP_SHEEP_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('open-help', 'click', { selector: '#help-btn' }),
  step('close-help', 'click', { selector: '#help-close' }),
  step('start-level', 'click', { selector: '#start-btn' }),
  step('tutorial-ready', 'waitFor', { expect: '#tutorial' }),
  step('dismiss-tutorial', 'click', { selector: '#tutorial-start' }),
  // M310: #view-btn lives in the in-game HUD (#hud is hidden on the
  // menu — "Element is not visible" in all three arms, M301), so the
  // view toggle runs after the level/tutorial opens. #pause-btn is
  // overlapped by #progress-wrap during play (pointer interception,
  // M301), so pause/resume use the game's own Escape handler
  // (src/main.ts keydown: playing->paused, paused->playing).
  step('toggle-view', 'click', { selector: '#view-btn', force: true }),
  step('toggle-view-back', 'click', { selector: '#view-btn', force: true }),
  step('pause-game', 'pressKey', { key: 'Escape' }),
  step('resume-game', 'click', { selector: '#resume-btn', force: true }),
  step('pause-again', 'pressKey', { key: 'Escape' }),
  step('quit-to-menu', 'click', { selector: '#pause-menu-btn', force: true }),
].map((s) => Object.freeze(s)));

export const RANDOM_DICE_STEPS = Object.freeze([
  step('title-stable', 'waitMs', { ms: 600 }),
  step('open-help', 'click', { selector: '.screen:not(.hidden) button:nth-of-type(4)', force: true }),
  step('close-help', 'click', { selector: '.panel button:last-child', force: true }),
  step('open-difficulty', 'click', { selector: '.screen:not(.hidden) .primary.big', force: true }),
  // Difficulty screen (screens.ts buildDifficulty): the panel's only
  // direct-child button is the 返回 ghost button (btn ghost); the
  // 出战 buttons live inside .diff-card, and 编辑卡组 inside
  // .diff-current. The R2 `.screen:not(.hidden) button:last-of-type`
  // selector matched the easy card's 出战 first (document order) and
  // entered a randomly-seeded live battle instead (M281-R3 P2-1).
  step('return-to-title', 'click', { selector: '.screen.difficulty .panel > button.ghost:last-child', force: true }),
  step('menu-again', 'waitFor', { expect: '.screen.menu' }),
].map((s) => Object.freeze(s)));

export const GAME_STEPS = Object.freeze({
  'clash-royale': CLASH_STEPS,
  boxhead: BOXHEAD_STEPS,
  'metro-dash': METRO_DASH_STEPS,
  'fruit-ninja': FRUIT_NINJA_STEPS,
  'brick-breaker': BRICK_BREAKER_STEPS,
  'crossy-road': CROSSY_ROAD_STEPS,
  'flippy-knife': FLIPPY_KNIFE_STEPS,
  'sheep-sheep': SHEEP_SHEEP_STEPS,
  'random-dice': RANDOM_DICE_STEPS,
});

// M372: default trajectories for the local pageerror safety sweep
// (tools/m2/local-sweep.mjs). Seven games reuse the exact GAME_STEPS arrays;
// boxhead and crossy-road use the sweep-safe variants declared above so the
// sweep does not pin boxhead's transient canvas tier or navigate crossy-road
// out of the app. GAME_STEPS remains the shared M310/formal-arm trajectory.
export const SWEEP_GAME_STEPS = Object.freeze({
  'clash-royale': CLASH_STEPS,
  boxhead: BOXHEAD_SWEEP_STEPS,
  'metro-dash': METRO_DASH_STEPS,
  'fruit-ninja': FRUIT_NINJA_STEPS,
  'brick-breaker': BRICK_BREAKER_STEPS,
  'crossy-road': CROSSY_ROAD_SWEEP_STEPS,
  'flippy-knife': FLIPPY_KNIFE_STEPS,
  'sheep-sheep': SHEEP_SHEEP_STEPS,
  'random-dice': RANDOM_DICE_STEPS,
});

// Which probes are recorded after every step for each game. The worker
// snapshots the listed probes plus the generic screen/visibility map.
// New games use the generic probe (screen visibility + counts/text of
// declared selectors, no live timer/score fields in the compared set).
export const GAME_PROBES = Object.freeze({
  'clash-royale': Object.freeze(['screens', 'deckState', 'battleState', 'modalState']),
  boxhead: Object.freeze(['screens', 'hudState', 'modalState', 'lobbyState', 'pauseState', 'titleState']),
  'metro-dash': Object.freeze(['screens', 'genericState']),
  'fruit-ninja': Object.freeze(['screens', 'genericState']),
  'brick-breaker': Object.freeze(['screens', 'genericState']),
  'crossy-road': Object.freeze(['screens', 'genericState']),
  'flippy-knife': Object.freeze(['screens', 'genericState']),
  'sheep-sheep': Object.freeze(['screens', 'genericState']),
  'random-dice': Object.freeze(['screens', 'genericState']),
});

// Selectors whose visibility/text the generic probe records per game.
// Visibility flags are deterministic across arms; texts are kept for
// the report but wall-clock fields stay out (score/timer/coins text
// nodes are deliberately not listed).
export const GAME_GENERIC_SELECTORS = Object.freeze({
  'metro-dash': Object.freeze(['#start-overlay', '#pause-overlay', '#over-overlay', '#hud']),
  'fruit-ninja': Object.freeze(['#screen-start', '#screen-pause', '#screen-over', '#hud']),
  'brick-breaker': Object.freeze(['#screen-title', '#screen-level', '#screen-pause', '#screen-help', '#hud']),
  'crossy-road': Object.freeze(['#menu', '#tutorial', '#pause', '#over']),
  'flippy-knife': Object.freeze(['#screen-start', '#screen-shop', '#screen-pause', '#screen-over', '#hud']),
  'sheep-sheep': Object.freeze(['#menu', '#tutorial', '#help', '#pause', '#result', '#play-ui']),
  'random-dice': Object.freeze(['#ui', '#stage']),
});

export function getGameLiveFields(gameId) {
  if (!Object.prototype.hasOwnProperty.call(GAME_LIVE_FIELDS, gameId)) {
    throw new Error(`Unsupported M2 game: ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  }
  return GAME_LIVE_FIELDS[gameId];
}

export function getGameSteps(gameId) {
  const steps = GAME_STEPS[gameId];
  if (!steps) throw new Error(`Unsupported M2 game: ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  return steps;
}

export function getSweepSteps(gameId) {
  const steps = SWEEP_GAME_STEPS[gameId];
  if (!steps) throw new Error(`Unsupported M2 game: ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  return steps;
}

export function getGameProbes(gameId) {
  const probes = GAME_PROBES[gameId];
  if (!probes) throw new Error(`Unsupported M2 game: ${gameId} (supported: ${M2_GAMES.join(', ')})`);
  return probes;
}

export function assertValidSteps(gameId, steps) {
  if (!Array.isArray(steps)) {
    throw new Error(`Trajectory for ${gameId} must be an array`);
  }
  if (steps.length < 5) {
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
    if (s.force !== undefined && typeof s.force !== 'boolean') {
      throw new Error(`Trajectory ${gameId} step ${s.name} force must be boolean`);
    }
    if (s.waitFor !== undefined) {
      if (s.action !== 'click') throw new Error(`Trajectory ${gameId} step ${s.name} waitFor is only supported on click steps`);
      if (typeof s.waitFor !== 'string' || !s.waitFor) throw new Error(`Trajectory ${gameId} step ${s.name} (click) waitFor must be a non-empty selector string`);
    }
  }
  return true;
}

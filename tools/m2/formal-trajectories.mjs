// M350: M2 formal P0 trajectory suite for the two opt-in preferred games
// (clash-royale + boxhead). Pure JS / browser-free: no node:* imports, no DOM
// access at module load, no file writes, no browser launch.
//
// Why this module exists (M338 survey G9):
//   - tools/m2/trajectories.mjs carries the M310 sweep trajectories (14/21
//     steps for clash/boxhead) tuned for remote sweep determinism. docs/06
//     §7.2 defines the formal §7-grade trajectories `cr-60s-full-flow` and
//     `boxhead-menu-and-hud`, and docs/06 §2.1/§8 M2 requires P0 100% with
//     business assertions (deck >=20 cards, hasModal, HUD visibility, travel
//     ratios, fixed seed readback) — none of which the M310 sweep declares.
//   - This module defines those two formal P0 trajectories as pure frozen
//     data + pure validators/evaluators. Every selector and threshold is
//     grounded in the original game DOM (read-only source/build inspection,
//     see evidence citations per assertion) and in the M310 raw trace facts
//     (out/m310-sweep/raw-traces.json, gitignored reference run).
//
// Shape compatibility with tools/m2/trajectories.mjs:
//   - `steps` use the exact step shape consumed by tools/m2/remote-worker.mjs
//     (M265+M281+M310) and tools/m2/optin-arm.mjs (M343):
//     { name, action, selector?, expect?, key?, force?, ms?, x?, y?,
//       waitFor? } plus the additive metadata key `segment`.
//   - Actions are restricted to M2_FORMAL_STEP_ACTIONS (waitMs, click, hover,
//     pressKey, mouseMove, waitFor) so assertValidSteps() from
//     trajectories.mjs accepts every trajectory and existing workers can run
//     the steps without an unknown-action failure. `segment` is ignored by
//     the workers (validated by M350's own validator instead).
//   - Business assertions, seed readback, direct DOM readback and travel
//     plans are declarative sidecars (assertions[] / travelAssertions[] /
//     scrollPlans / seedSpec). Existing workers do NOT evaluate them; the
//     adapter `toFormalConsumerAdapter(gameId)` exposes everything a runner
//     (M343 local-dual-run or a formal P0 runner) needs:
//       * seed init script injected before page scripts:
//         seedInitScriptSource(M2_FORMAL_SEED) (same LCG 1664525/1013904223
//         override as tools/bench-baseline/page-hooks.mjs:19-24 and M343);
//       * seed readback via globalThis.__auditM2SeedReadback.read() /
//         readSeedReadbackInPage();
//       * per-step direct DOM readback via collectFormalDomReadbackInPage(
//         FORMAL_DOM_READBACK_SPECS[gameId]) (needed because M310 snapshot.mjs
//         bounds the body tree at maxChildren=24 — verified on the M310 raw
//         trace: clash body has 43 childNodes and boxhead 52, so #screen-battle/
//         #pause-modal and boxhead #m-help/#m-settings/#m-scores/#m-confirm are
//         NOT in the bounded snapshot tree; the snapshot probes are direct
//         querySelector reads and remain the primary probe source);
//       * evaluateFormalAssertions(gameId, runResult) to turn per-step
//         snapshots/probes + readbacks + travel measurements into a fail-closed
//         assertion verdict; every declared step must appear exactly once with
//         ok !== false (missing/duplicate/failed steps fail closed in errors).
//   - The clash deck scroll segments (§7.2 CDP touch 60Hz sine and JS 64-point
//     half-sine scrollTop=30+1070*sin(pi*s/63), travel 2139.3348494817474px)
//     cannot be expressed in the existing step action set, so they are
//     declared as `kind:'extended-driver'` segments with travelAssertions +
//     scrollPlans. They are listed by getRunnerCompatibility() so nothing is
//     silently dropped; existing workers execute all declared `steps`.
//
// Real-DOM evidence (read-only inspection, no game source modified):
//   clash-royale (games/clash-royale):
//     - site/game.html: #screen-title / #screen-deck / #screen-battle /
//       #screen-help / #screen-settings / #screen-result sections;
//       #main-menu [data-action="deck"|"play"|...]; #card-filters buttons
//       data-filter all/troop/building/spell; #card-collection; #deck-slots;
//       #preset-list; #start-battle; #hand; #next-card; #timer; #elixir-count;
//       #elixir-bar with 10 <i>; #pause-btn; #pause-modal with #resume-btn /
//       #restart-btn / #quit-battle-btn; #screen-deck back button
//       [data-back="title"]; #collection-count text 22.
//     - src/core/cards.ts: CARDS has 22 entries, 3 with kind:'spell'
//       (fireball/arrows/zap), DEFAULT_DECK has 8 entries, DECK_PRESETS 5.
//     - src/main.ts: showScreen() sets el.hidden = key !== name; renderDeck()
//       writes 22 [data-card-id] cards and 8 [data-slot] slots, #deck-count
//       `${deck.length}/8`, #start-battle.disabled = deck.length !== 8;
//       cardElement() className `card ...`; startBattle() picks enemyDeck via
//       Math.random() (§7.1 requires pre-load seed injection) and calls
//       game.start(); pauseGame()/resumeGame() toggle #pause-modal.hidden;
//       keydown Escape clears an active hand selection first, otherwise toggles
//       pause; quitBattleToMenu() returns to #screen-title.
//     - src/game/game.ts: selectCard() gates on phase normal/overtime and
//       countdown starts at 3.0s; main.ts frame loop caps dt at 0.1s, so the
//       4200ms countdown wait lands in normal phase with elixir still 5
//       (elixir ticks only in normal/overtime after countdown).
//     - site/ui/game.css: `.screen { position:fixed; inset:0 }`,
//       `.screen-panel { overflow-y:auto }` -> #screen-deck is the scroll
//       container for the §7.2 scroll segments.
//   boxhead (games/boxhead):
//     - site/game.html: #menu > #scr-title / #scr-play; #main-menu has 6
//       buttons (play/quick/settings/scores/help/quit); #set-tabs buttons
//       data-tab video/game/audio; #m-settings / #m-scores / #m-help /
//       #m-confirm are `.modal` with `.sheet`; #pause is `.overlay` with
//       [data-act="resume"|"quit"|...]; #hud with #h-score / #h-kills /
//       #h-time / #h-wave / #h-zombies / #h-p1-weapon / #h-p1-ammo /
//       #h-p1-hp / #h-slots; #stage is the Three canvas; #adv-toggle +
//       #adv-panel; #start-btn; #confirm-ok.
//     - site/ui/core.js: BH.modal.open() sets el.hidden = false, close() sets
//       hidden = true; BH.screen.show toggles `.screen.active`; bh:stop handler
//       removes `in-game` and shows title; syncMenuOpen toggles `menu-open`.
//     - site/ui/menu.js: BH.CHARS 4 (p1-row .char-card), BH.LEVELS 18
//       (#map-grid .map-card), mode-seg 3 buttons, diff-seg 4 buttons;
//       #adv-toggle toggles #adv-panel.hidden + aria-expanded.
//     - site/ui/hud.js: BH.hotkeys; detach() hides #pause/#results and clears
//       toasts/pops/banner/vignette (it does not touch el.slots; attach()
//       resets slots and el.slots.innerHTML); pause/resume via Game events;
//       quit opens BH.confirm (#m-confirm).
//     - src/demo/gameDemo.ts: GAME_ASPECT = 4/3; layout() letterboxes the
//       stage: w=390, h=292.5, x=0, y=275.75 at 390x844 -> style 390px x
//       292.5px; QUALITY scales [1, 0.85, 0.72, 0.6] (autoQuality adaptive
//       resolution) -> backing floor(w*scale) x floor(h*scale): 390x292 /
//       331x248 / 280x210 / 234x175 (M358 local Chrome 159 observed tier1/
//       tier2/tier3 across runs; stage-lock accepts any declared tier width
//       and the in-game canvas assertion validates the QUALITY scale policy +
//       strict rect);
//       `in-game` class added only after `await Game.create()` (html.in-game:
//       not(.loading) post-click wait).
//     - src/game/Game.ts: KEY_WEAPONS has 10 entries -> #h-slots has 10
//       .slot children; keydown Escape toggles pause while in game.
//     - site/ui/game.css: `[hidden]{display:none!important}`; `.hud {
//       display:none }`, `html.in-game .hud { display:block }`; `html.in-game
//       #menu { display:none }`; `.modal` flex overlay + `.sheet`.
//
// Browser verification status: M350 delivered pure-Node structure only (see
// M2_FORMAL_BROWSER_VERIFICATION, left as the M350-stage record). M358 adds
// the local Chrome smoke driver tools/m2/formal-trajectories-smoke.mjs, which
// exercises selectors/seed/DOM readback/probe assertions/JS scroll travel on
// the original pages and writes diagnostics under gitignored out/; the paired
// native/audit touch travel assert remains unmeasured (needs two arms) and is
// kept fail-closed.

import {
  M2_VIEWPORT,
  GAME_ENTRY,
  getGameProbes,
  assertValidSteps,
} from './trajectories.mjs';

export const M2_FORMAL_TRAJECTORY_SCHEMA_VERSION = 'm2-formal-trajectory/1';
export const M2_FORMAL_EVALUATION_SCHEMA_VERSION = 'm2-formal-trajectory-evaluation/1';
export const M2_FORMAL_ADAPTER_SCHEMA_VERSION = 'm2-formal-trajectory-adapter/1';
export const M2_FORMAL_DOM_READBACK_VERSION = 'm2-formal-dom-readback/1';

// docs/06 §2.1 default seed; shared with tools/bench-baseline/page-hooks.mjs:19
// and M343 tools/m2/optin-arm.mjs M2_FORMAL_SEED.
export const M2_FORMAL_SEED = 1592594996;
export const M2_FORMAL_SEED_ALGORITHM = 'lcg-1664525-1013904223';
export const M2_FORMAL_SEED_READBACK_GLOBAL = '__auditM2SeedReadback';
export const M2_FORMAL_SEED_INJECTION = 'before-page-load (Playwright addInitScript), both arms identically';

export const M2_FORMAL_PREFERRED_GAMES = Object.freeze(['clash-royale', 'boxhead']);

export const M2_FORMAL_TRAJECTORY_IDS = Object.freeze({
  'clash-royale': 'cr-60s-full-flow',
  boxhead: 'boxhead-menu-and-hud',
});

// The exact action set implemented by tools/m2/remote-worker.mjs and
// tools/m2/optin-arm.mjs (M343). Any new action requires an extended driver.
export const M2_FORMAL_STEP_ACTIONS = Object.freeze([
  'waitMs', 'click', 'hover', 'pressKey', 'mouseMove', 'waitFor',
]);

export const M2_FORMAL_STEP_KEYS = Object.freeze([
  'name', 'action', 'selector', 'expect', 'key', 'force', 'ms', 'x', 'y',
  'waitFor', 'segment',
]);

export const M2_FORMAL_ASSERTION_KINDS = Object.freeze([
  'seed-readback',
  'page-errors-zero',
  'deck-min-cards',
  'deck-slots-filled',
  'filter-count',
  'battle-screen',
  'battle-hud',
  'card-selection',
  'pause-modal',
  'resume-state',
  'quit-clean',
  'steady-deck',
  'menu-state',
  'has-modal',
  'modal-closed',
  'lobby-state',
  'in-game-hud',
  'travel-ratio',
]);

export const M2_FORMAL_CHECK_OPS = Object.freeze([
  'eq', 'notEq', 'gte', 'lte', 'gt', 'lt', 'between', 'matches', 'includes',
  'notIncludes', 'lengthEq',
]);

export const M2_FORMAL_REQUIRED_ASSERTION_KINDS = Object.freeze({
  'clash-royale': Object.freeze([
    'seed-readback', 'page-errors-zero', 'deck-min-cards', 'deck-slots-filled',
    'battle-screen', 'battle-hud', 'card-selection', 'pause-modal',
    'resume-state', 'quit-clean', 'steady-deck', 'travel-ratio',
  ]),
  boxhead: Object.freeze([
    'seed-readback', 'page-errors-zero', 'menu-state', 'has-modal',
    'modal-closed', 'lobby-state', 'in-game-hud', 'pause-modal',
    'resume-state', 'quit-clean',
  ]),
});

export const M2_FORMAL_READBACK_ROOTS = Object.freeze([
  'version', 'seed', 'rootClasses', 'screens', 'texts', 'counts', 'modal',
  'canvas', 'hud', 'scroll',
]);

// Frozen §7.2 travel caliber (事前冻结):
//   - docs/06 §7.2 allows touch pair ratio in [0.75,1.35] "or stricter
//     [0.9,1.11], frozen in advance"; audit's own §6.2 U4 ruling and
//     tools/harness/gate-checks.mjs DEFAULT_TRAVEL_RATIO_MIN/MAX already use
//     [0.9, 1.11] (DEFAULT_TRAVEL_RATIO_MIN=0.9, DEFAULT_TRAVEL_RATIO_MAX=1.11).
//   - touch travel per arm must be >= 200px (docs/06 §7.2).
//   - JS scroll position table tolerance <= 0.2px (docs/06 §7.2), table
//     scrollTop = 30 + 1070*sin(pi*s/63), s=0..63, start/end 30.
export const M2_FORMAL_TRAVEL_RATIO_RANGE = Object.freeze([0.9, 1.11]);
export const M2_FORMAL_TRAVEL_ALLOWED_DOCS_RANGE = Object.freeze([0.75, 1.35]);
export const M2_FORMAL_MIN_TOUCH_TRAVEL_PX = 200;
export const M2_FORMAL_JS_SCROLL_TOLERANCE_PX = 0.2;

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasOwn(obj, key) {
  try {
    return obj !== null && (typeof obj === 'object' || typeof obj === 'function')
      && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function own(obj, key) {
  if (!hasOwn(obj, key)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInteger(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isUint32(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isUnsafePathSegment(segment) {
  return segment === '__proto__' || segment === 'prototype' || segment === 'constructor';
}

function isSafeDottedPath(path) {
  if (typeof path !== 'string' || path.length === 0) return false;
  const parts = path.split('.');
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (part.length === 0 || isUnsafePathSegment(part)) return false;
  }
  return true;
}

function cloneData(value, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(cloneData(item, seen));
    return out;
  }
  const out = {};
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    if (isUnsafePathSegment(key)) continue;
    out[key] = cloneData(value[key], seen);
  }
  return out;
}

function cloneFrozen(value) {
  return deepFreeze(cloneData(value));
}

// ---------------------------------------------------------------------------
// Seed injection + readback (§7.1: fixed seed 1592594996 injected before page
// load and read back).
// ---------------------------------------------------------------------------

function normalizeSeed(seed) {
  if (seed === undefined || seed === null) return M2_FORMAL_SEED;
  const numeric = Number(seed);
  if (!Number.isFinite(numeric)) throw new RangeError(`seed must be a finite number, got ${String(seed)}`);
  return (Math.trunc(numeric) >>> 0) || M2_FORMAL_SEED;
}

/**
 * One LCG step matching tools/bench-baseline/page-hooks.mjs:19-24:
 * state = (Math.imul(state, 1664525) + 1013904223) >>> 0.
 * @param {number} state uint32
 * @returns {number} uint32
 */
export function lcgNext(state) {
  if (!isFiniteNumber(state) || !Number.isInteger(state) || state < 0 || state > 0xffffffff) {
    throw new RangeError(`lcgNext state must be a uint32 integer, got ${String(state)}`);
  }
  return (Math.imul(state, 1664525) + 1013904223) >>> 0;
}

/**
 * Standalone init script (injectable via page.addInitScript before game
 * scripts) that replaces Math.random with the M2 formal LCG and exposes a
 * non-consuming readback at globalThis.__auditM2SeedReadback.read().
 * Mirrors the page-hooks seed rule ((Number(seed) >>> 0) || 1592594996).
 * @param {number} [seed]
 * @returns {string}
 */
export function seedInitScriptSource(seed = M2_FORMAL_SEED) {
  const numeric = Number(seed);
  if (!Number.isFinite(numeric)) throw new RangeError(`seed must be a finite number, got ${String(seed)}`);
  const seeded = (Math.trunc(numeric) >>> 0) || M2_FORMAL_SEED;
  return `(function(){try{var seed=${seeded}>>>0;var state=seed>>>0;var draws=0;var original=Math.random;var seededRandom=function(){state=(Math.imul(state,1664525)+1013904223)>>>0;draws+=1;return state/4294967296;};Math.random=seededRandom;globalThis.${M2_FORMAL_SEED_READBACK_GLOBAL}={read:function(){return {seed:seed,algorithm:'${M2_FORMAL_SEED_ALGORITHM}',installed:true,mathRandomReplaced:Math.random===seededRandom,originalPreserved:typeof original==='function',state:state,draws:draws,bootFirstPeek:((Math.imul(seed,1664525)+1013904223)>>>0)/4294967296,peekNext:((Math.imul(state,1664525)+1013904223)>>>0)/4294967296};}};}catch(e){}})();`;
}

/** Expected static seed readback fields for a given seed. */
export function expectedSeedReadback(seed = M2_FORMAL_SEED) {
  const seeded = normalizeSeed(seed);
  return deepFreeze({
    seed: seeded,
    algorithm: M2_FORMAL_SEED_ALGORITHM,
    installed: true,
    mathRandomReplaced: true,
    originalPreserved: true,
    bootFirstPeek: lcgNext(seeded) / 4294967296,
    expectedStateAtBoot: seeded,
  });
}

export const M2_FORMAL_SEED_SPEC = deepFreeze({
  seed: M2_FORMAL_SEED,
  algorithm: M2_FORMAL_SEED_ALGORITHM,
  modulus: 4294967296,
  multiplier: 1664525,
  increment: 1013904223,
  injection: M2_FORMAL_SEED_INJECTION,
  readbackGlobal: M2_FORMAL_SEED_READBACK_GLOBAL,
  readbackFields: Object.freeze([
    'seed', 'algorithm', 'installed', 'mathRandomReplaced', 'originalPreserved',
    'state', 'draws', 'bootFirstPeek', 'peekNext',
  ]),
  expectedBootPeek: lcgNext(M2_FORMAL_SEED) / 4294967296,
  notes: '必须页加载前注入并核对回读（docs/06 §7.1）；readback 不消费 RNG 流。',
});

/**
 * Standalone in-page seed readback reader (serializable; no closures).
 * @returns {object|null}
 */
export function readSeedReadbackInPage() {
  try {
    const hook = globalThis.__auditM2SeedReadback;
    if (!hook || typeof hook.read !== 'function') return null;
    const out = hook.read();
    return out && typeof out === 'object' ? out : null;
  } catch {
    return null;
  }
}

function validateExpectedSeedReadback(expected) {
  if (!isPlainObject(expected)) return ['expected must be a plain object'];
  const problems = [];
  const seed = own(expected, 'seed');
  const seedOk = isUint32(seed);
  if (!seedOk) problems.push(`expected.seed must be a uint32 integer (got ${String(seed)})`);
  if (own(expected, 'algorithm') !== M2_FORMAL_SEED_ALGORITHM) {
    problems.push(`expected.algorithm must equal ${M2_FORMAL_SEED_ALGORITHM} (got ${String(own(expected, 'algorithm'))})`);
  }
  if (own(expected, 'expectedStateAtBoot') !== seed) {
    problems.push(`expected.expectedStateAtBoot must equal expected.seed (got ${String(own(expected, 'expectedStateAtBoot'))})`);
  }
  if (seedOk) {
    const expectedBootPeek = lcgNext(seed) / 4294967296;
    if (own(expected, 'bootFirstPeek') !== expectedBootPeek) {
      problems.push(`expected.bootFirstPeek must equal lcgNext(expected.seed)/4294967296 (got ${String(own(expected, 'bootFirstPeek'))})`);
    }
  }
  return problems;
}

/**
 * Fail-closed verifier for the seed readback object. Verifies the seed, the
 * LCG algorithm tag, that Math.random is still the seeded function, that the
 * boot peek matches lcgNext(seed)/2^32, and that the live state/peekNext/draws
 * are internally consistent. `expected` falls back to the M2 formal seed only
 * when omitted (`undefined`); any other malformed expected spec returns
 * `{ ok:false, problems }` instead of falling back or throwing.
 * @param {unknown} actual
 * @param {{ seed: number, algorithm: string, bootFirstPeek: number, expectedStateAtBoot: number }|undefined} [expected]
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function verifySeedReadback(actual, expected) {
  const problems = [];
  if (expected !== undefined) {
    const expectedProblems = validateExpectedSeedReadback(expected);
    if (expectedProblems.length > 0) {
      return { ok: false, problems: expectedProblems.map((p) => `malformed expected seed readback spec: ${p}`) };
    }
  }
  if (!isPlainObject(actual)) return { ok: false, problems: ['seed readback missing or not a plain object'] };
  const exp = expected === undefined ? expectedSeedReadback(M2_FORMAL_SEED) : expected;
  if (own(actual, 'seed') !== exp.seed) problems.push(`seed=${String(own(actual, 'seed'))} != ${exp.seed}`);
  if (own(actual, 'algorithm') !== exp.algorithm) problems.push(`algorithm=${String(own(actual, 'algorithm'))} != ${exp.algorithm}`);
  if (own(actual, 'installed') !== true) problems.push('installed must be true');
  if (own(actual, 'mathRandomReplaced') !== true) problems.push('mathRandomReplaced must be true (Math.random was not the seeded LCG at readback)');
  if (own(actual, 'originalPreserved') !== true) problems.push('originalPreserved must be true');
  const boot = own(actual, 'bootFirstPeek');
  if (!isFiniteNumber(boot) || boot !== exp.bootFirstPeek) {
    problems.push(`bootFirstPeek=${String(boot)} != ${exp.bootFirstPeek}`);
  }
  const state = own(actual, 'state');
  const stateOk = isUint32(state);
  if (!stateOk) problems.push(`state=${String(state)} must be a uint32 integer`);
  const draws = own(actual, 'draws');
  if (!isNonNegativeInteger(draws)) problems.push(`draws=${String(draws)} must be a non-negative integer`);
  const MAX_VERIFY_DRAWS = 1000000;
  if (isNonNegativeInteger(draws) && draws > MAX_VERIFY_DRAWS) {
    problems.push(`draws=${draws} exceeds verifiable bound ${MAX_VERIFY_DRAWS} (state cannot be cross-checked against seed)`);
  }
  if (stateOk && isNonNegativeInteger(draws) && draws <= MAX_VERIFY_DRAWS) {
    let expectedState = exp.expectedStateAtBoot;
    for (let i = 0; i < draws; i += 1) expectedState = lcgNext(expectedState);
    if (state !== expectedState) {
      problems.push(draws === 0
        ? `state=${state} at boot != seed ${exp.expectedStateAtBoot}`
        : `state=${state} inconsistent with seed ${exp.expectedStateAtBoot} after ${draws} draws (expected ${expectedState})`);
    }
  }
  if (stateOk) {
    const expectedPeek = lcgNext(state) / 4294967296;
    const peek = own(actual, 'peekNext');
    if (!isFiniteNumber(peek) || peek !== expectedPeek) {
      problems.push(`peekNext=${String(peek)} is inconsistent with state (expected ${expectedPeek})`);
    }
  }
  return { ok: problems.length === 0, problems };
}

// ---------------------------------------------------------------------------
// Direct DOM readback (in-page, standalone-serializable).
// Evaluated by a runner after declared steps. Needed for facts the bounded
// M310 snapshot tree cannot carry (body maxChildren=24 truncation) and for
// geometry (§7.2 hasModal sheet size > 0, 4:3 canvas letterbox).
// ---------------------------------------------------------------------------

function collectFormalDomReadbackInPage(spec) {
  const cfg = spec && typeof spec === 'object' ? spec : {};
  const doc = typeof document !== 'undefined' ? document : null;
  const styleFn = typeof getComputedStyle === 'function' ? getComputedStyle : null;
  const round2 = (n) => Math.round(n * 100) / 100;
  const q = (sel) => {
    if (!doc || typeof sel !== 'string' || !sel) return null;
    try { return doc.querySelector(sel); } catch { return null; }
  };
  const qa = (sel) => {
    if (!doc || typeof sel !== 'string' || !sel) return [];
    try { return Array.from(doc.querySelectorAll(sel)); } catch { return []; }
  };
  const rectOf = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      const r = el.getBoundingClientRect();
      if (!r) return null;
      const x = Number(r.x !== undefined ? r.x : r.left);
      const y = Number(r.y !== undefined ? r.y : r.top);
      const width = Number(r.width);
      const height = Number(r.height);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
      return { x: round2(x), y: round2(y), width: round2(width), height: round2(height) };
    } catch { return null; }
  };
  const styleOf = (el) => {
    if (!el) return null;
    if (styleFn) {
      try {
        const cs = styleFn(el);
        if (cs) return { display: String(cs.display || ''), visibility: String(cs.visibility || '') };
      } catch { /* fall through */ }
    }
    const inline = el.style;
    if (inline && typeof inline === 'object') {
      return { display: String(inline.display || ''), visibility: String(inline.visibility || '') };
    }
    return null;
  };
  const isHiddenAttr = (el) => {
    try { return !!(el && el.hidden); } catch { return true; }
  };
  const visibleOf = (el) => {
    if (!el) return false;
    if (isHiddenAttr(el)) return false;
    const st = styleOf(el);
    if (!st) return true;
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
    return true;
  };
  const textOf = (el) => {
    if (!el) return null;
    try { return String(el.textContent == null ? '' : el.textContent).trim(); } catch { return null; }
  };
  const numProp = (el, prop) => {
    if (!el) return null;
    try {
      const n = Number(el[prop]);
      return Number.isFinite(n) ? n : null;
    } catch { return null; }
  };
  const numAttr = (el, name) => {
    if (!el || typeof el.getAttribute !== 'function') return null;
    try {
      const raw = el.getAttribute(name);
      if (raw === null || raw === undefined || raw === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    } catch { return null; }
  };
  const styleProp = (el, prop) => {
    if (!el || !el.style) return null;
    try {
      const v = el.style[prop];
      return typeof v === 'string' && v.length ? v : null;
    } catch { return null; }
  };
  const readSeed = () => {
    try {
      const name = typeof cfg.seedGlobal === 'string' && cfg.seedGlobal ? cfg.seedGlobal : '__auditM2SeedReadback';
      const hook = globalThis[name];
      if (!hook || typeof hook.read !== 'function') return null;
      const value = hook.read();
      return value && typeof value === 'object' ? value : null;
    } catch { return null; }
  };

  const screens = {};
  const screenSel = cfg.screenSelectors && typeof cfg.screenSelectors === 'object' ? cfg.screenSelectors : {};
  for (const key of Object.keys(screenSel)) {
    const el = q(screenSel[key]);
    const st = el ? styleOf(el) : null;
    screens[key] = {
      selector: String(screenSel[key]),
      present: !!el,
      hidden: el ? isHiddenAttr(el) : true,
      visible: visibleOf(el),
      display: st ? st.display : null,
      rect: rectOf(el),
    };
  }

  const texts = {};
  const textSel = cfg.textSelectors && typeof cfg.textSelectors === 'object' ? cfg.textSelectors : {};
  for (const key of Object.keys(textSel)) texts[key] = textOf(q(textSel[key]));

  const counts = {};
  const countSel = cfg.countSelectors && typeof cfg.countSelectors === 'object' ? cfg.countSelectors : {};
  for (const key of Object.keys(countSel)) counts[key] = qa(countSel[key]).length;

  const modalCfg = cfg.modal && typeof cfg.modal === 'object' ? cfg.modal : {};
  const modalRootSel = typeof modalCfg.rootSelector === 'string' && modalCfg.rootSelector ? modalCfg.rootSelector : '.modal';
  const sheetSel = typeof modalCfg.sheetSelector === 'string' && modalCfg.sheetSelector ? modalCfg.sheetSelector : '.sheet';
  const openModals = [];
  for (const el of qa(modalRootSel)) {
    if (isHiddenAttr(el)) continue;
    const rootVisible = visibleOf(el);
    if (!rootVisible) continue;
    let sheet = null;
    try { sheet = el.querySelector ? el.querySelector(sheetSel) : null; } catch { sheet = null; }
    const sheetVisible = visibleOf(sheet);
    const sheetStyle = sheet ? styleOf(sheet) : null;
    openModals.push({
      id: (() => { try { return String(el.id || ''); } catch { return ''; } })(),
      className: (() => { try { return String(el.className || ''); } catch { return ''; } })(),
      visible: rootVisible,
      sheet: {
        present: !!sheet,
        visible: sheetVisible,
        display: sheetStyle ? sheetStyle.display : null,
        rect: rectOf(sheet),
      },
    });
  }
  const hasModal = openModals.some((m) => m.visible && m.sheet.present && m.sheet.visible
    && m.sheet.rect && m.sheet.rect.width > 0 && m.sheet.rect.height > 0);

  const canvasSel = typeof cfg.canvas === 'string' && cfg.canvas ? cfg.canvas : '#stage';
  const canvasEl = q(canvasSel);
  const canvas = {
    selector: canvasSel,
    present: !!canvasEl,
    visible: visibleOf(canvasEl),
    rect: rectOf(canvasEl),
    backingWidth: numProp(canvasEl, 'width'),
    backingHeight: numProp(canvasEl, 'height'),
    attrWidth: numAttr(canvasEl, 'width'),
    attrHeight: numAttr(canvasEl, 'height'),
    styleWidth: styleProp(canvasEl, 'width'),
    styleHeight: styleProp(canvasEl, 'height'),
  };
  // Adaptive-resolution policy matching (M358): the game's renderer may
  // pick a quality tier below 1 (boxhead QUALITY scales), so the backing
  // store must equal floor(cssRect * min(dpr,2) * scale) for one of the
  // declared scales. No scales declared -> backingScaleMatches = null.
  const dprRaw = typeof globalThis !== 'undefined' && typeof globalThis.devicePixelRatio === 'number'
    && Number.isFinite(globalThis.devicePixelRatio) && globalThis.devicePixelRatio > 0
    ? globalThis.devicePixelRatio
    : 1;
  const canvasDpr = Math.min(dprRaw, 2);
  const canvasScales = Array.isArray(cfg.canvasBackingScales)
    ? cfg.canvasBackingScales.filter((s) => typeof s === 'number' && Number.isFinite(s) && s > 0)
    : [];
  let matchedBackingScale = null;
  if (canvasScales.length && canvas.rect && canvas.backingWidth !== null && canvas.backingHeight !== null) {
    for (const scale of canvasScales) {
      const ratio = canvasDpr * scale;
      const expectedW = Math.floor(canvas.rect.width * ratio);
      const expectedH = Math.floor(canvas.rect.height * ratio);
      if (canvas.backingWidth === expectedW && canvas.backingHeight === expectedH) {
        matchedBackingScale = scale;
        break;
      }
    }
  }
  canvas.dpr = canvasDpr;
  canvas.backingScales = canvasScales.slice();
  canvas.matchedBackingScale = matchedBackingScale;
  canvas.backingScaleMatches = canvasScales.length > 0 ? matchedBackingScale !== null : null;

  let hud = null;
  const hudCfg = cfg.hud && typeof cfg.hud === 'object' ? cfg.hud : null;
  if (hudCfg) {
    const hudSel = typeof hudCfg.selector === 'string' && hudCfg.selector ? hudCfg.selector : '#hud';
    const hudEl = q(hudSel);
    const hudStyle = hudEl ? styleOf(hudEl) : null;
    const children = {};
    const missingChildren = [];
    const childList = Array.isArray(hudCfg.children) ? hudCfg.children : [];
    for (const childSel of childList) {
      const childEl = q(childSel);
      const present = !!childEl;
      const visible = visibleOf(childEl);
      children[childSel] = { present, visible };
      if (!present || !visible) missingChildren.push(childSel);
    }
    hud = {
      selector: hudSel,
      present: !!hudEl,
      visible: visibleOf(hudEl),
      display: hudStyle ? hudStyle.display : null,
      rect: rectOf(hudEl),
      children,
      missingChildren,
    };
  }

  let scroll = null;
  const scrollSel = typeof cfg.scroll === 'string' && cfg.scroll ? cfg.scroll : null;
  if (scrollSel) {
    const scrollEl = q(scrollSel);
    const scrollTop = numProp(scrollEl, 'scrollTop');
    const scrollHeight = numProp(scrollEl, 'scrollHeight');
    const clientHeight = numProp(scrollEl, 'clientHeight');
    scroll = {
      selector: scrollSel,
      present: !!scrollEl,
      scrollTop,
      scrollHeight,
      clientHeight,
      scrollable: scrollHeight !== null && clientHeight !== null ? scrollHeight > clientHeight : null,
    };
  }

  let rootClasses = [];
  try {
    const rootEl = doc && doc.documentElement;
    if (rootEl && rootEl.classList && typeof rootEl.classList.length === 'number') {
      rootClasses = Array.from(rootEl.classList, (c) => String(c));
    } else if (rootEl && typeof rootEl.className === 'string') {
      rootClasses = rootEl.className.split(/\s+/).filter(Boolean);
    }
  } catch { rootClasses = []; }

  return {
    version: 'm2-formal-dom-readback/1',
    seed: readSeed(),
    rootClasses,
    screens,
    texts,
    counts,
    modal: { hasModal, openCount: openModals.length, openModals },
    canvas,
    hud,
    scroll,
  };
}

export const M2_FORMAL_ONLY_DOM_HELPERS = deepFreeze({
  readSeedReadbackInPage: String(readSeedReadbackInPage),
  collectFormalDomReadbackInPage: String(collectFormalDomReadbackInPage),
});

// Adaptive-resolution tiers from games/boxhead/src/demo/gameDemo.ts
// (`const QUALITY = [{scale:1},{scale:0.85},{scale:0.72},{scale:0.6}]`).
// boxhead's autoQuality boot can settle at any tier depending on host frame
// work (M358 实测 local Chrome 159 headless: tier1 331x717 -> tier2 280x210
// -> tier3 234x175), so the stage-lock wait accepts any declared tier width
// and the in-game canvas assertion validates the backing store against these
// scales rather than pinning tier0's 390x292.
export const BOXHEAD_CANVAS_QUALITY_SCALES = Object.freeze([1, 0.85, 0.72, 0.6]);
export const BOXHEAD_STAGE_LOCK_SELECTOR = Object.freeze(
  BOXHEAD_CANVAS_QUALITY_SCALES.map((scale) => `#stage[width="${Math.floor(M2_VIEWPORT.width * scale)}"]`),
).join(', ');

export const FORMAL_DOM_READBACK_SPECS = deepFreeze({
  'clash-royale': {
    gameId: 'clash-royale',
    seedGlobal: M2_FORMAL_SEED_READBACK_GLOBAL,
    screenSelectors: {
      title: '#screen-title',
      deck: '#screen-deck',
      battle: '#screen-battle',
      help: '#screen-help',
      settings: '#screen-settings',
      pauseModal: '#pause-modal',
    },
    textSelectors: {
      collectionCount: '#collection-count',
      deckCount: '#deck-count',
      timer: '#timer',
      elixirCount: '#elixir-count',
    },
    countSelectors: {
      collectionCards: '#card-collection > [data-card-id]',
      deckSlots: '#deck-slots > [data-slot]',
      handCards: '#hand > .card',
      elixirSegments: '#elixir-bar > i',
    },
    modal: { rootSelector: '.modal', sheetSelector: '.modal-card' },
    canvas: '#stage',
    hud: null,
    scroll: '#screen-deck',
  },
  boxhead: {
    gameId: 'boxhead',
    seedGlobal: M2_FORMAL_SEED_READBACK_GLOBAL,
    screenSelectors: {
      title: '#scr-title',
      lobby: '#scr-play',
      hud: '#hud',
      menu: '#menu',
      pause: '#pause',
      help: '#m-help',
      settings: '#m-settings',
      scores: '#m-scores',
      confirm: '#m-confirm',
    },
    textSelectors: {
      score: '#h-score',
      time: '#h-time',
      wave: '#h-wave',
      zombies: '#h-zombies',
      weapon: '#h-p1-weapon',
      ammo: '#h-p1-ammo',
      hp: '#h-p1-hp',
    },
    countSelectors: {
      menuButtons: '#main-menu button',
      modeButtons: '#mode-seg button',
      diffButtons: '#diff-seg button',
      p1Chars: '#p1-row .char-card',
      mapCards: '#map-grid .map-card',
      hudSlots: '#h-slots > .slot',
    },
    modal: { rootSelector: '.modal', sheetSelector: '.sheet' },
    canvas: '#stage',
    canvasBackingScales: BOXHEAD_CANVAS_QUALITY_SCALES,
    hud: {
      selector: '#hud',
      children: [
        '#h-score', '#h-time', '#h-wave', '#h-zombies',
        '#h-p1-weapon', '#h-p1-ammo', '#h-p1-hp', '#h-slots',
      ],
    },
    scroll: null,
  },
});

// ---------------------------------------------------------------------------
// §7.2 travel assertions + scroll plan (clash-royale deck scroll segments).
// ---------------------------------------------------------------------------

function buildClashScrollPositions() {
  const positions = [];
  for (let s = 0; s < 64; s += 1) positions.push(30 + 1070 * Math.sin((Math.PI * s) / 63));
  return positions;
}

const CLASH_SCROLL_POSITIONS = buildClashScrollPositions();
const CLASH_SCROLL_TRAVEL_PX = CLASH_SCROLL_POSITIONS.slice(1)
  .reduce((acc, p, i) => acc + Math.abs(p - CLASH_SCROLL_POSITIONS[i]), 0);

// docs/06 §2.4/§7.2 native integer-rounding budget (M358 实测): Chrome DPR1
// scrollTop write/readback snaps to integer CSS pixels (83.335 -> 83,
// 136.538 -> 137, 300.6 -> 301), so the native expected table is pre-derived
// with the same Math.round rounding and its own cumulative travel. The 0.2px
// tolerance is unchanged; mixing the exact and rounded tables is rejected.
const CLASH_ROUNDED_SCROLL_POSITIONS = CLASH_SCROLL_POSITIONS.map((p) => Math.round(p));
const CLASH_ROUNDED_SCROLL_TRAVEL_PX = CLASH_ROUNDED_SCROLL_POSITIONS.slice(1)
  .reduce((acc, p, i) => acc + Math.abs(p - CLASH_ROUNDED_SCROLL_POSITIONS[i]), 0);

export const CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED = deepFreeze({
  id: 'cr-deck-scroll-js-64-native-rounded',
  kind: 'js-scrollTop-native-rounded',
  rounding: 'Math.round',
  count: 64,
  startScrollTop: 30,
  endScrollTop: 30,
  positions: CLASH_ROUNDED_SCROLL_POSITIONS,
  expectedTravelPx: CLASH_ROUNDED_SCROLL_TRAVEL_PX,
  tolerancePx: M2_FORMAL_JS_SCROLL_TOLERANCE_PX,
  notes: 'docs/06 §2.4/§7.2 native 端整数舍入期望表：Chrome DPR1 scrollTop 回读按整数像素取整（M358 实测 83.335→83、136.538→137、300.6→301）；容差仍为 ≤0.2px（零放宽），精确表与 native 取整表不可混用。',
});

export const CLASH_JS_SCROLL_PLAN = deepFreeze({
  id: 'cr-deck-scroll-js-64',
  kind: 'js-scrollTop',
  count: 64,
  formula: '30 + 1070 * Math.sin(Math.PI * s / 63)',
  startScrollTop: 30,
  endScrollTop: 30,
  positions: CLASH_SCROLL_POSITIONS,
  expectedTravelPx: CLASH_SCROLL_TRAVEL_PX,
  tolerancePx: M2_FORMAL_JS_SCROLL_TOLERANCE_PX,
  settle: { minStableRaf: 3, reassertFrames: 4 },
  nativeRoundedPlanId: CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED.id,
  nativeRoundedExpectedTravelPx: CLASH_ROUNDED_SCROLL_TRAVEL_PX,
  notes: '参照 #279/§7.2：scroller 为 #screen-deck（.screen-panel overflow-y:auto）；停稳按 §2.1 连续 3 个 rAF 稳定 + 重申目标 scrollTop 4 帧。native Chrome DPR1 scrollTop 整数取整期望表见 CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED（docs/06 §2.4/§7.2 native 精度预算，容差 ≤0.2px 不放宽）。',
});

// Touch segment A: 3s CDP touch 60Hz sine + settle; min travel 200px per arm,
// pair ratio native-denominated in frozen [0.9, 1.11].
export const CLASH_TOUCH_TRAVEL_ASSERTION = deepFreeze({
  id: 'cr-deck-travel-touch',
  kind: 'travel-ratio',
  mode: 'touch',
  segment: 'deck-scroll-touch',
  driver: 'cdp-touch-60hz-sine-3s+settle',
  minTravelPxPerArm: M2_FORMAL_MIN_TOUCH_TRAVEL_PX,
  ratioRange: M2_FORMAL_TRAVEL_RATIO_RANGE,
  ratioDenominator: 'native',
  durationMs: 3000,
  settleRequired: true,
  evidence: [
    'docs/06 §7.2 cr-60s-full-flow 断言：touch 行程 ≥200px 且对内行程比 ∈[0.75,1.35]（或更严 [0.9,1.11]，事先冻结）',
    'tools/harness/gate-checks.mjs DEFAULT_TRAVEL_RATIO_MIN=0.9 / MAX=1.11',
    'docs/06 §6.2 U4：travelPx 缺失/null 判 invalid，不得跳过；配对行程比 [0.9,1.11]',
  ],
});

export const CLASH_JS_TRAVEL_ASSERTION = deepFreeze({
  id: 'cr-deck-travel-js',
  kind: 'travel-ratio',
  mode: 'js-scrollTop',
  segment: 'deck-scroll-js',
  driver: 'js-scrollTop-64-point-half-sine',
  planId: CLASH_JS_SCROLL_PLAN.id,
  count: CLASH_JS_SCROLL_PLAN.count,
  startScrollTop: CLASH_JS_SCROLL_PLAN.startScrollTop,
  endScrollTop: CLASH_JS_SCROLL_PLAN.endScrollTop,
  expectedTravelPx: CLASH_JS_SCROLL_PLAN.expectedTravelPx,
  tolerancePx: M2_FORMAL_JS_SCROLL_TOLERANCE_PX,
  settle: CLASH_JS_SCROLL_PLAN.settle,
  evidence: [
    'docs/06 §7.2 cr-60s-full-flow：JS 精确 64 点半正弦往返 scrollTop=30+1070*sin(πs/63)，起止精确 30，累计行程精确等于位置表计算值（容差 ≤0.2px）',
    'docs/06 §2.4/§7.2：native 若因宿主原生取整导致固定整数舍入差，须用事先公开的 native 精度预算（native 端相同整数舍入生成期望表，容差 ≤0.2px 不放宽）',
    'docs/08 §基线偏差（#279 滚动轨迹）：同公式累计行程 2139.34px；本模块按位置表精确求和 = 2139.3348494817474px（native Chrome DPR1 整数取整表累计行程见 CLASH_JS_SCROLL_PLAN_NATIVE_ROUNDED）',
    'games/clash-royale/site/ui/game.css: .screen { position:fixed; inset:0 } + .screen-panel { overflow-y:auto }',
  ],
});

// ---------------------------------------------------------------------------
// Trajectories.
// ---------------------------------------------------------------------------

function step(segment, name, action, extra = {}) {
  return { name, action, ...extra, segment };
}

// clash-royale — docs/06 §7.2 `cr-60s-full-flow` formal P0 subset.
// Executable steps cover: boot title -> cold deck -> deck filters/hover ->
// back to title -> cold battle -> countdown settle -> card select / clear ->
// pause / resume / pause -> quit to title -> steady deck. The two deck scroll
// segments are declared as extended-driver segments with travel assertions.
const CLASH_STEPS_RAW = [
  // boot-title (0–5s)
  step('boot-title', 'title-stable', 'waitMs', { ms: 600 }),
  // cold-deck (5–6s)
  step('cold-deck', 'open-deck', 'click', { selector: '#main-menu [data-action="deck"]' }),
  step('cold-deck', 'deck-ready', 'waitFor', { expect: '#card-collection > [data-card-id]' }),
  // deck interactions (M310-proven selectors; spell filter has 3 CARDS)
  step('deck-filters', 'filter-spell', 'click', { selector: '#card-filters button[data-filter="spell"]' }),
  step('deck-filters', 'filter-all', 'click', { selector: '#card-filters button[data-filter="all"]' }),
  step('deck-filters', 'hover-card', 'hover', { selector: '#card-collection > [data-card-id]' }),
  // cold-battle entry (20–24s): back to title, re-enter deck, start battle
  step('cold-battle', 'back-to-title', 'click', { selector: '#screen-deck [data-back="title"]' }),
  step('cold-battle', 'title-ready', 'waitFor', { expect: '#screen-title' }),
  step('cold-battle', 'reopen-deck', 'click', { selector: '#main-menu [data-action="play"]' }),
  step('cold-battle', 'deck-again-ready', 'waitFor', { expect: '#card-collection > [data-card-id]' }),
  step('cold-battle', 'start-battle', 'click', { selector: '#start-battle' }),
  step('cold-battle', 'battle-ready', 'waitFor', { expect: '#hand > .card' }),
  // battle-hud segment (24–52s): 3s countdown (game.ts countdown=3.0,
  // main.ts frame dt capped at 0.1) -> wait 4200ms so phase is normal and the
  // first elixir tick (2.8s after countdown) has not happened yet.
  step('battle-hud', 'battle-countdown-wait', 'waitMs', { ms: 4200 }),
  step('battle-hud', 'select-card', 'click', { selector: '#hand > .card' }),
  step('battle-hud', 'clear-selection', 'pressKey', { key: 'Escape' }),
  step('battle-hud', 'pause-battle', 'pressKey', { key: 'Escape' }),
  step('battle-hud', 'resume-battle', 'pressKey', { key: 'Escape' }),
  step('battle-hud', 'pause-again', 'pressKey', { key: 'Escape' }),
  step('battle-hud', 'quit-to-title', 'click', { selector: '#quit-battle-btn', force: true }),
  step('battle-hud', 'title-again', 'waitFor', { expect: '#screen-title' }),
  // steady-deck (52–60s): exit battle back to deck
  step('steady-deck', 'open-deck-steady', 'click', { selector: '#main-menu [data-action="deck"]' }),
  step('steady-deck', 'steady-deck-ready', 'waitFor', { expect: '#card-collection > [data-card-id]' }),
];

const CLASH_SEGMENTS = [
  {
    id: 'boot-title',
    kind: 'steps',
    label: '冷启动到标题稳定',
    timeRange: '0–5s',
    stepNames: ['title-stable'],
  },
  {
    id: 'cold-deck',
    kind: 'steps',
    label: '冷卡组切屏',
    timeRange: '5–6s',
    stepNames: ['open-deck', 'deck-ready'],
  },
  {
    id: 'deck-filters',
    kind: 'steps',
    label: '卡组筛选与悬停（M310 真实 DOM 交互）',
    timeRange: '6s 卡组窗内',
    stepNames: ['filter-spell', 'filter-all', 'hover-card'],
  },
  {
    id: 'deck-scroll-touch',
    kind: 'extended-driver',
    label: '卡组滚动段 A：CDP touch 60Hz 正弦流 3s + 停稳',
    timeRange: '6–13s',
    driver: 'cdp-touch-60hz-sine-3s+settle',
    stepNames: [],
    travelAssertionId: 'cr-deck-travel-touch',
    note: '现有 M310/M343 worker 无 touch/scroll 动作；由 extended driver（CDP Input.dispatchTouchEvent 或等价触摸流）执行，结果交 evaluateTravelAssertion 判定。',
  },
  {
    id: 'deck-scroll-js',
    kind: 'extended-driver',
    label: '卡组滚动段 B：JS 精确 64 点半正弦往返',
    timeRange: '13–20s',
    driver: 'js-scrollTop-64-point-half-sine',
    stepNames: [],
    travelAssertionId: 'cr-deck-travel-js',
    scrollPlanId: CLASH_JS_SCROLL_PLAN.id,
    note: '现有 worker 无 scrollTop 动作；extended driver 按 scrollPlans[cr-deck-scroll-js-64].positions 写入 #screen-deck.scrollTop 并停稳，结果交 evaluateTravelAssertion 判定。',
  },
  {
    id: 'cold-battle',
    kind: 'steps',
    label: '切回标题再进对战（冷对战切屏）',
    timeRange: '20–24s',
    stepNames: [
      'back-to-title', 'title-ready', 'reopen-deck', 'deck-again-ready',
      'start-battle', 'battle-ready',
    ],
  },
  {
    id: 'battle-hud',
    kind: 'steps',
    label: '对战段：倒计时结束、选牌/取消、暂停/恢复/暂停、退出',
    timeRange: '24–52s',
    stepNames: [
      'battle-countdown-wait', 'select-card', 'clear-selection', 'pause-battle',
      'resume-battle', 'pause-again', 'quit-to-title', 'title-again',
    ],
    note: '§7.2 对战段（圣水/timer 定时采样、按坐标出牌拖拽、15s 级 HUD 更新窗）属计时/交互扩展驱动；P0 侧断言 HUD 存在与结构、选牌/暂停/退出确定性状态，墙钟字段 battleState.timerText 维持既有 live 声明。',
  },
  {
    id: 'steady-deck',
    kind: 'steps',
    label: '退出对战回到卡组（稳卡组回切）',
    timeRange: '52–60s',
    stepNames: ['open-deck-steady', 'steady-deck-ready'],
  },
];

const CLASH_ASSERTIONS = [
  {
    id: 'cr-seed-readback',
    kind: 'seed-readback',
    step: null,
    seedValue: M2_FORMAL_SEED,
    description: '页加载前注入 Math.random LCG seed 1592594996 并回读 seed/algorithm/state/peekNext（docs/06 §2.1/§7.1）。',
    probeChecks: [],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'docs/06 §2.1：相同随机种子（默认 seed=1592594996）下录制轨迹',
      'docs/06 §7.1：随机种子固定 seed=1592594996，须在页加载前注入并核对回读',
      'games/clash-royale/src/main.ts:456 startBattle() 用 Math.random() 选 ENEMY_DECKS；814 随机卡组洗牌',
      'tools/bench-baseline/page-hooks.mjs:19-24 既有 LCG 1664525/1013904223 注入口径',
    ],
  },
  {
    id: 'cr-page-errors-zero',
    kind: 'page-errors-zero',
    step: null,
    description: '每段 pageErrors=0（缺失 pageErrors 数组按 unknown 处理，绝不当 0）。',
    probeChecks: [],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'docs/06 §2.1 DOM 行为：9 款游戏安全巡检 pageerror=0',
      'docs/06 §7.2 cr-60s-full-flow 断言：每段 pageErrors=0',
      'M338 G6：缺失/崩溃臂计 missing 未知，不计 0',
    ],
  },
  {
    id: 'cr-deck-min-cards',
    kind: 'deck-min-cards',
    step: 'deck-ready',
    baseline: 22,
    selector: '#card-collection > [data-card-id]',
    description: '冷卡组进 #screen-deck 可见，卡牌收藏数 ≥20（基线 22 卡，与 DOM 终态一致）。',
    probeChecks: [
      { probe: 'deckState', path: 'deckVisible', op: 'eq', value: true },
      { probe: 'deckState', path: 'titleHidden', op: 'eq', value: true },
      { probe: 'deckState', path: 'collectionCards', op: 'gte', value: 20 },
      { probe: 'deckState', path: 'collectionCountText', op: 'eq', value: '22' },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'docs/06 §7.2 cr-60s-full-flow：冷卡组进 #screen-deck 可见且卡片数 ≥20（基线 22 卡，与 DOM 终态一致）',
      'games/clash-royale/src/core/cards.ts CARDS 22 个定义；games/clash-royale/src/main.ts renderDeck() 给每卡写 data-card-id，loops CARDS',
      'games/clash-royale/site/game.html #collection-count 文本 22；snapshot.mjs deckState.collectionCards 计 #card-collection > [data-card-id]',
      'M310 out/m310-sweep raw trace native clash deck-ready: collectionCards=22, collectionCountText="22"',
    ],
  },
  {
    id: 'cr-deck-slots-filled',
    kind: 'deck-slots-filled',
    step: 'deck-ready',
    description: '默认 8 张卡组就绪：#deck-slots 8 个 [data-slot]、#deck-count 8/8、#start-battle 可用、预设卡组 5 个。',
    probeChecks: [
      { probe: 'deckState', path: 'slotCards', op: 'eq', value: 8 },
      { probe: 'deckState', path: 'deckSlotsChildren', op: 'eq', value: 8 },
      { probe: 'deckState', path: 'deckCountText', op: 'eq', value: '8/8' },
      { probe: 'deckState', path: 'startDisabled', op: 'eq', value: false },
      { probe: 'deckState', path: 'presetButtons', op: 'eq', value: 5 },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/core/cards.ts DEFAULT_DECK 8 项、DECK_PRESETS 5 项',
      'games/clash-royale/src/main.ts renderDeck()：8 个 data-slot、#deck-count `${deck.length}/8`、startBattleBtn.disabled = deck.length !== 8',
      'games/clash-royale/site/game.html #deck-slots / #deck-count / #start-battle / #preset-list',
      'M310 raw trace native clash deck-ready: slotCards=8, deckSlotsChildren=8, deckCountText="8/8", startDisabled=false, presetButtons=5',
    ],
  },
  {
    id: 'cr-filter-spell',
    kind: 'filter-count',
    step: 'filter-spell',
    description: '法术筛选（data-filter="spell"）激活并只显示 3 张法术牌。',
    probeChecks: [
      { probe: 'deckState', path: 'activeFilter', op: 'eq', value: 'spell' },
      { probe: 'deckState', path: 'collectionCards', op: 'eq', value: 3 },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/core/cards.ts：kind:\'spell\' 共 3 张（fireball/arrows/zap）',
      'games/clash-royale/src/main.ts:803-807 cardFilters click -> renderDeck() filter by kind；snapshot deckState.activeFilter 读 #card-filters button.active data-filter',
      'M310 raw trace native clash filter-spell: activeFilter="spell", collectionCards=3',
    ],
  },
  {
    id: 'cr-filter-all',
    kind: 'filter-count',
    step: 'filter-all',
    description: '切回全部筛选后恢复 ≥20 张收藏牌。',
    probeChecks: [
      { probe: 'deckState', path: 'activeFilter', op: 'eq', value: 'all' },
      { probe: 'deckState', path: 'collectionCards', op: 'gte', value: 20 },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/main.ts:248-286 renderDeck() 无筛选显示全部 CARDS',
      'M310 raw trace native clash filter-all: activeFilter="all", collectionCards=22',
    ],
  },
  {
    id: 'cr-battle-screen',
    kind: 'battle-screen',
    step: 'battle-ready',
    description: '点击 #start-battle 后进入战斗屏（#screen-battle 可见、卡组与标题隐藏、暂停弹层关闭）。',
    probeChecks: [
      { probe: 'battleState', path: 'battleVisible', op: 'eq', value: true },
      { probe: 'deckState', path: 'deckVisible', op: 'eq', value: false },
      { probe: 'deckState', path: 'titleHidden', op: 'eq', value: true },
      { probe: 'battleState', path: 'pauseModalHidden', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/main.ts startBattle(): showScreen(\'battle\') -> el.hidden = key !== name；pauseModal.hidden=true',
      'games/clash-royale/site/game.html #screen-battle / #pause-modal',
      'M310 raw trace native clash start-battle/battle-ready: battleVisible=true, handCards=4, countdownHidden=false',
    ],
  },
  {
    id: 'cr-battle-hud',
    kind: 'battle-hud',
    step: 'battle-ready',
    description: '战斗 HUD 存在且结构正确：4 张手牌、10 格圣水条、timer/圣水文本格式、未选牌。',
    probeChecks: [
      { probe: 'battleState', path: 'handCards', op: 'eq', value: 4 },
      { probe: 'battleState', path: 'elixirSegments', op: 'eq', value: 10 },
      { probe: 'battleState', path: 'timerText', op: 'matches', value: '^\\d+:\\d{2}$' },
      { probe: 'battleState', path: 'elixirCountText', op: 'matches', value: '^\\d+$' },
      { probe: 'battleState', path: 'selectedCards', op: 'eq', value: 0 },
      { probe: 'battleState', path: 'placing', op: 'eq', value: false },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/site/game.html #hand、#next-card、#timer、#elixir-count、#elixir-bar 10 个 <i>',
      'games/clash-royale/src/main.ts updateHand(): 4 张手牌 button.card；updateHud() 写 #timer/#elixir-count',
      'M310 raw trace native clash battle-ready: handCards=4, elixirSegments=10, timerText="3:00", elixirCountText="5", selectedCards=0, placing=false',
      'docs/06 §2.1：battleState.timerText 维持既有 live 声明（不比较墙钟值，只校验格式）',
    ],
  },
  {
    id: 'cr-battle-countdown-elapsed',
    kind: 'battle-hud',
    step: 'battle-countdown-wait',
    description: '4200ms 等待后倒计时已结束（#countdown hidden），战斗屏仍在，手牌 4、未选牌。',
    probeChecks: [
      { probe: 'battleState', path: 'battleVisible', op: 'eq', value: true },
      { probe: 'battleState', path: 'countdownHidden', op: 'eq', value: true },
      { probe: 'battleState', path: 'handCards', op: 'eq', value: 4 },
      { probe: 'battleState', path: 'selectedCards', op: 'eq', value: 0 },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/game/game.ts:206 countdown=3.0；:292 selectCard 仅 phase normal/overtime 生效；:655-664 倒计时阶段 step() 提前 return、到 0 切 normal',
      'games/clash-royale/src/main.ts:972-979 rAF loop dt = Math.min(0.1, (now-last)/1000) -> 3s 倒计时按墙钟耗尽',
      'games/clash-royale/src/game/game.ts:671-675 仅 normal/overtime 才按 (dt*rate)/2.8 累计圣水 -> 4200ms 窗口内仍为 5',
      'M310 raw trace native clash：select-card 之后 countdownHidden=true（但 M310 点击落在倒计时内，selectedCards=0）',
    ],
  },
  {
    id: 'cr-select-card',
    kind: 'card-selection',
    step: 'select-card',
    description: '倒计时结束后点击首张手牌成功选中：selectedCards=1、body.placing=true。',
    probeChecks: [
      { probe: 'battleState', path: 'selectedCards', op: 'eq', value: 1 },
      { probe: 'battleState', path: 'placing', op: 'eq', value: true },
      { probe: 'battleState', path: 'battleVisible', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/main.ts:517-520 手牌 click -> game.selectCard(i)；:671 selection 事件 body.classList.toggle(\'placing\', index>=0)',
      'games/clash-royale/src/game/game.ts:291-304 selectCard(index) 在 phase normal 设置 selected=index 并 emit selection',
      'games/clash-royale/src/main.ts:506 el.classList.toggle(\'is-selected\', hud.selected===i)；snapshot battleState.selectedCards 计 #hand > .card.is-selected',
    ],
  },
  {
    id: 'cr-clear-selection',
    kind: 'card-selection',
    step: 'clear-selection',
    description: 'Esc 清除已选牌（selectedCards=0、placing=false）且不打开暂停弹层（pauseModalHidden=true）。',
    probeChecks: [
      { probe: 'battleState', path: 'selectedCards', op: 'eq', value: 0 },
      { probe: 'battleState', path: 'placing', op: 'eq', value: false },
      { probe: 'battleState', path: 'pauseModalHidden', op: 'eq', value: true },
      { probe: 'battleState', path: 'battleVisible', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/main.ts:925-930 keydown Escape：if (game.getHud().selected >= 0) { game.clearSelection(); return; }',
      'games/clash-royale/src/game/game.ts:306-313 clearSelection 发 selection index=-1；main.ts:671 placing=false',
    ],
  },
  {
    id: 'cr-pause-open',
    kind: 'pause-modal',
    step: 'pause-battle',
    description: '无选牌时 Esc 打开暂停弹层（#pause-modal hidden=false），战斗屏仍在。',
    probeChecks: [
      { probe: 'battleState', path: 'pauseModalHidden', op: 'eq', value: false },
      { probe: 'battleState', path: 'battleVisible', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/site/game.html #pause-modal（含 #resume-btn/#restart-btn/#quit-battle-btn）',
      'games/clash-royale/src/main.ts:925-934 keydown Escape -> pauseGame() -> pauseModal.hidden=false',
      'M310 raw trace native clash pause-battle: pauseModalHidden=false, battleVisible=true',
    ],
  },
  {
    id: 'cr-resume-battle',
    kind: 'resume-state',
    step: 'resume-battle',
    description: 'Esc 关闭暂停弹层（pauseModalHidden=true），战斗屏仍在。',
    probeChecks: [
      { probe: 'battleState', path: 'pauseModalHidden', op: 'eq', value: true },
      { probe: 'battleState', path: 'battleVisible', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/main.ts:925-927 keydown Escape -> if (!pauseModal.hidden) { resumeGame(); return; }',
      'M310 raw trace native clash resume-battle: pauseModalHidden=true, battleVisible=true',
    ],
  },
  {
    id: 'cr-pause-again',
    kind: 'pause-modal',
    step: 'pause-again',
    description: '再次 Esc 重新打开暂停弹层（pauseModalHidden=false）。',
    probeChecks: [
      { probe: 'battleState', path: 'pauseModalHidden', op: 'eq', value: false },
      { probe: 'battleState', path: 'battleVisible', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/src/main.ts:932 / 942 keydown Escape（无选牌且弹层关）-> pauseGame()',
      'M310 raw trace native clash pause-again: pauseModalHidden=false',
    ],
  },
  {
    id: 'cr-quit-clean',
    kind: 'quit-clean',
    step: 'title-again',
    description: '暂停弹层 #quit-battle-btn 返回标题：战斗屏/卡组隐藏、标题可见、暂停弹层关闭。',
    probeChecks: [
      { probe: 'battleState', path: 'battleVisible', op: 'eq', value: false },
      { probe: 'deckState', path: 'deckVisible', op: 'eq', value: false },
      { probe: 'deckState', path: 'titleHidden', op: 'eq', value: false },
      { probe: 'battleState', path: 'pauseModalHidden', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/clash-royale/site/game.html #pause-modal #quit-battle-btn；src/main.ts:488-495 quitBattleToMenu() / :850 #quit-battle-btn listener -> showScreen(\'title\')',
      'M310 raw trace native clash quit-to-title/title-again: battleVisible=false, deckVisible=false, titleHidden=false, pauseModalHidden=true',
    ],
  },
  {
    id: 'cr-steady-deck',
    kind: 'steady-deck',
    step: 'steady-deck-ready',
    description: '退出战斗后回到卡组（稳卡组回切）：#screen-deck 可见、≥20 卡、8 槽位、筛选恢复 all。',
    probeChecks: [
      { probe: 'deckState', path: 'deckVisible', op: 'eq', value: true },
      { probe: 'deckState', path: 'titleHidden', op: 'eq', value: true },
      { probe: 'deckState', path: 'collectionCards', op: 'gte', value: 20 },
      { probe: 'deckState', path: 'slotCards', op: 'eq', value: 8 },
      { probe: 'deckState', path: 'activeFilter', op: 'eq', value: 'all' },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'docs/06 §7.2 cr-60s-full-flow：52–60s 退出对战回到卡组（稳卡组回切）',
      'games/clash-royale/src/main.ts showScreen(\'deck\') -> renderDeck()（cardFilter 保持 all，重渲染 22 卡与 8 槽）',
    ],
  },
];

export const CLASH_FORMAL_TRAJECTORY = deepFreeze({
  schemaVersion: M2_FORMAL_TRAJECTORY_SCHEMA_VERSION,
  id: M2_FORMAL_TRAJECTORY_IDS['clash-royale'],
  gameId: 'clash-royale',
  title: 'M2 正式 P0 轨迹 — clash-royale（docs/06 §7.2 cr-60s-full-flow）',
  source: 'docs/06 §2.1/§7.1/§7.2/§8 M2；M338 survey G9；M310 raw trace facts',
  viewport: { width: M2_VIEWPORT.width, height: M2_VIEWPORT.height, deviceScaleFactor: M2_VIEWPORT.deviceScaleFactor },
  timeRange: '0–60s',
  seed: M2_FORMAL_SEED,
  seedSpec: M2_FORMAL_SEED_SPEC,
  steps: CLASH_STEPS_RAW.map((s) => deepFreeze(s)),
  segments: CLASH_SEGMENTS,
  assertions: CLASH_ASSERTIONS,
  travelAssertions: [CLASH_TOUCH_TRAVEL_ASSERTION, CLASH_JS_TRAVEL_ASSERTION],
  scrollPlans: { [CLASH_JS_SCROLL_PLAN.id]: CLASH_JS_SCROLL_PLAN },
  timingNote: '§7.2 的 60s 时间轴、touch/JS 滚动段与墙钟 HUD 采样由 extended driver/计时 harness 执行；本轨迹声明可直接复用的确定性步骤及对应断言，额外段落登记在 segments 中不丢弃。',
});

// boxhead — docs/06 §7.2 `boxhead-menu-and-hud` formal P0 subset.
// Executable steps cover: stage lock + title -> help modal (6-point hover
// track) -> settings modal tab -> scores modal -> lobby (advanced options) ->
// in-game HUD -> pause/resume/pause -> quit confirm modal -> title (clean, no
// residual battle HUD). The 15s HUD update window is declared as a timing
// hook on segment in-game-hud (wall-clock HUD text stays out of the strict
// snapshot assert surface; hudState.timeText remains the declared live field).
const BOXHEAD_HOVER_POINTS = Object.freeze([
  { x: 70, y: 210 },
  { x: 120, y: 260 },
  { x: 170, y: 310 },
  { x: 220, y: 360 },
  { x: 180, y: 420 },
  { x: 120, y: 340 },
]);

const BOXHEAD_STEPS_RAW = [
  // boot-title: wait for the adaptive-quality stage canvas to exist at one of
  // the game's declared resolution tiers (tier0 390 / tier1 331 / tier2 280 /
  // tier3 234, floored from 390 * QUALITY[i].scale). M358 real Chrome 159
  // settled at tier1/tier2/tier3 across runs under 60Hz headless, so the M310
  // tier0-only `#stage[width="390"]` wait is generalized to the tier set.
  step('boot-title', 'stage-lock', 'waitFor', { expect: BOXHEAD_STAGE_LOCK_SELECTOR }),
  step('boot-title', 'title-stable', 'waitMs', { ms: 600 }),
  // help-modal: open help, 6-point mouse hover track (~5.4s waits + settle),
  // close.
  step('help-modal', 'open-help', 'click', { selector: '#main-menu [data-act="help"]' }),
  step('help-modal', 'help-open', 'waitFor', { expect: '#m-help .sheet' }),
  ...BOXHEAD_HOVER_POINTS.flatMap((pt, i) => {
    const n = i + 1;
    const out = [step('help-modal', `hover-help-${n}`, 'mouseMove', { x: pt.x, y: pt.y })];
    if (n < BOXHEAD_HOVER_POINTS.length) {
      out.push(step('help-modal', `hover-wait-${n}`, 'waitMs', { ms: 900 }));
    }
    return out;
  }),
  step('help-modal', 'close-help', 'click', { selector: '#m-help [data-close]' }),
  // settings-modal
  step('settings-modal', 'open-settings', 'click', { selector: '#main-menu [data-act="settings"]' }),
  step('settings-modal', 'settings-tab-game', 'click', { selector: '#set-tabs button[data-tab="game"]' }),
  step('settings-modal', 'close-settings', 'click', { selector: '#m-settings [data-close]' }),
  // scores-modal
  step('scores-modal', 'open-scores', 'click', { selector: '#main-menu [data-act="scores"]' }),
  step('scores-modal', 'close-scores', 'click', { selector: '#m-scores [data-close]' }),
  // lobby
  step('lobby', 'enter-lobby', 'click', { selector: '#main-menu [data-act="play"]' }),
  step('lobby', 'lobby-ready', 'waitFor', { expect: '#start-btn' }),
  step('lobby', 'toggle-adv-on', 'click', { selector: '#adv-toggle' }),
  step('lobby', 'toggle-adv-off', 'click', { selector: '#adv-toggle' }),
  // in-game-hud: async start() -> html.in-game:not(.loading) (M310)
  step('in-game-hud', 'start-game', 'click', { selector: '#start-btn', waitFor: 'html.in-game:not(.loading)' }),
  step('in-game-hud', 'in-game-ready', 'waitFor', { expect: '#hud' }),
  step('in-game-hud', 'aim-move', 'mouseMove', { x: 240, y: 300 }),
  // pause-quit
  step('pause-quit', 'pause-game', 'pressKey', { key: 'Escape' }),
  step('pause-quit', 'pause-ready', 'waitFor', { expect: '#pause' }),
  step('pause-quit', 'resume-game', 'click', { selector: '#pause [data-act="resume"]', force: true }),
  step('pause-quit', 'pause-again', 'pressKey', { key: 'Escape' }),
  step('pause-quit', 'quit-open-confirm', 'click', { selector: '#pause [data-act="quit"]', force: true }),
  step('pause-quit', 'confirm-ready', 'waitFor', { expect: '#m-confirm .sheet' }),
  step('pause-quit', 'confirm-quit', 'click', { selector: '#confirm-ok', force: true }),
  step('pause-quit', 'title-again', 'waitFor', { expect: '#scr-title' }),
];

const BOXHEAD_SEGMENTS = [
  {
    id: 'boot-title',
    kind: 'steps',
    label: '自适应画质锁 + 标题稳定',
    timeRange: '0–1s',
    stepNames: ['stage-lock', 'title-stable'],
  },
  {
    id: 'help-modal',
    kind: 'steps',
    label: '帮助浮层开合 + 6 点 mouse.move 悬停轨迹',
    timeRange: '1–7s',
    stepNames: [
      'open-help', 'help-open',
      'hover-help-1', 'hover-wait-1', 'hover-help-2', 'hover-wait-2',
      'hover-help-3', 'hover-wait-3', 'hover-help-4', 'hover-wait-4',
      'hover-help-5', 'hover-wait-5', 'hover-help-6', 'close-help',
    ],
  },
  {
    id: 'settings-modal',
    kind: 'steps',
    label: '设置浮层 + 游戏分页',
    timeRange: 'menu-modals',
    stepNames: ['open-settings', 'settings-tab-game', 'close-settings'],
  },
  {
    id: 'scores-modal',
    kind: 'steps',
    label: '排行榜浮层开合',
    timeRange: 'menu-modals',
    stepNames: ['open-scores', 'close-scores'],
  },
  {
    id: 'lobby',
    kind: 'steps',
    label: '大厅（单人/合作/死斗与高级选项）',
    timeRange: 'menu-modals',
    stepNames: ['enter-lobby', 'lobby-ready', 'toggle-adv-on', 'toggle-adv-off'],
  },
  {
    id: 'in-game-hud',
    kind: 'steps',
    label: '进入对局与 3D HUD 可见性',
    timeRange: 'in-game',
    stepNames: ['start-game', 'in-game-ready', 'aim-move'],
    timingHook: Object.freeze({
      id: 'hud-update-window',
      durationMs: 15000,
      anchorStep: 'in-game-ready',
      note: '§7.2 boxhead-menu-and-hud 的固定 15s HUD 更新窗口由计时 harness/扩展驱动执行；墙钟 HUD 文本（hudState.timeText 已声明 live；zombiesText 保持比对）不进入本轨迹的确定性步序，避免采点跨墙钟边界。',
    }),
  },
  {
    id: 'pause-quit',
    kind: 'steps',
    label: '暂停/恢复/暂停/退出确认/返回标题',
    timeRange: 'in-game',
    stepNames: [
      'pause-game', 'pause-ready', 'resume-game', 'pause-again',
      'quit-open-confirm', 'confirm-ready', 'confirm-quit', 'title-again',
    ],
  },
];

const BOXHEAD_ASSERTIONS = [
  {
    id: 'bh-seed-readback',
    kind: 'seed-readback',
    step: null,
    seedValue: M2_FORMAL_SEED,
    description: '页加载前注入 Math.random LCG seed 1592594996 并回读 seed/algorithm/state/peekNext（docs/06 §2.1/§7.1）。',
    probeChecks: [],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'docs/06 §2.1/§7.1：seed=1592594996 页加载前注入并核对回读',
      'games/boxhead/site/ui/core.js:531 载入提示用 Math.random()；src/game/CharacterRig.ts 用 seed 参数',
      'tools/bench-baseline/page-hooks.mjs:19-24 既有 LCG 口径',
    ],
  },
  {
    id: 'bh-page-errors-zero',
    kind: 'page-errors-zero',
    step: null,
    description: '每段 pageErrors=0（缺失 pageErrors 数组按 unknown 处理，绝不当 0）。',
    probeChecks: [],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'docs/06 §2.1 DOM 行为：9 款游戏安全巡检 pageerror=0',
      'docs/06 §7.2 boxhead-menu-and-hud 断言：悬停/返回路径 pageErrors=0',
      'M338 G6：缺失/崩溃臂计 missing 未知，不计 0',
    ],
  },
  {
    id: 'bh-boot-title',
    kind: 'menu-state',
    step: 'title-stable',
    description: '标题屏激活：#scr-title.active、#main-menu 6 按钮、非 in-game、#hud 不可见、大厅未激活。',
    probeChecks: [
      { probe: 'titleState', path: 'boxTitleActive', op: 'eq', value: true },
      { probe: 'titleState', path: 'mainMenuButtons', op: 'eq', value: 6 },
      { probe: 'hudState', path: 'inGame', op: 'eq', value: false },
      { probe: 'hudState', path: 'hudVisible', op: 'eq', value: false },
      { probe: 'lobbyState', path: 'playActive', op: 'eq', value: false },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/boxhead/site/game.html #scr-title（.screen.active）+ #main-menu 6 个 button（play/quick/settings/scores/help/quit）',
      'games/boxhead/site/ui/core.js:420-431 BH.screen.show 切换 .screen.active；game.css:263-264 .screen{display:none}/.screen.active{display:flex}',
      'games/boxhead/site/ui/game.css:636-644 .hud{display:none} / html.in-game .hud{display:block}',
      'M310 raw trace native boxhead title-stable: mainMenuButtons=6, boxTitleActive=true, inGame=false, hudVisible=false',
    ],
  },
  {
    id: 'bh-help-modal',
    kind: 'has-modal',
    step: 'help-open',
    description: '帮助浮层可见：#m-help .sheet 可见且尺寸 >0（hasModal=true；不允许只看 bodyLen>0）。',
    probeChecks: [
      { probe: 'modalState', path: 'boxHelp', op: 'eq', value: true },
      { probe: 'modalState', path: 'boxSettings', op: 'eq', value: false },
      { probe: 'modalState', path: 'boxScores', op: 'eq', value: false },
    ],
    readbackChecks: [
      { path: 'modal.hasModal', op: 'eq', value: true },
      { path: 'modal.openCount', op: 'eq', value: 1 },
      { path: 'modal.openModals.0.id', op: 'eq', value: 'm-help' },
      { path: 'modal.openModals.0.sheet.present', op: 'eq', value: true },
      { path: 'modal.openModals.0.sheet.visible', op: 'eq', value: true },
      { path: 'modal.openModals.0.sheet.rect.width', op: 'gt', value: 0 },
      { path: 'modal.openModals.0.sheet.rect.height', op: 'gt', value: 0 },
    ],
    requiresReadback: true,
    evidence: [
      'docs/06 §7.2 boxhead-menu-and-hud：hasModal 必须为 true（真实 boxhead 菜单面板选择器可见且尺寸 >0，不允许只看 bodyLen>0）',
      'games/boxhead/site/game.html #m-help.modal > .sheet.wide > .sheet-body + [data-close]；game.css:472-493 .modal flex / .sheet 尺寸',
      'games/boxhead/site/ui/core.js:375-383 BH.modal.open(name) 设置 el.hidden=false',
      'M310 raw trace native boxhead open-help: modalState.boxHelp=true；且 snapshot body 子节点 52 > maxChildren 24，截断树里没有 #m-help -> 必须走直接 DOM readback',
    ],
  },
  {
    id: 'bh-help-closed',
    kind: 'modal-closed',
    step: 'close-help',
    description: '关闭帮助后无任何打开中的浮层（#m-help hidden、hasModal=false、openCount=0）。',
    probeChecks: [
      { probe: 'modalState', path: 'boxHelp', op: 'eq', value: false },
    ],
    readbackChecks: [
      { path: 'modal.hasModal', op: 'eq', value: false },
      { path: 'modal.openCount', op: 'eq', value: 0 },
    ],
    requiresReadback: true,
    evidence: [
      'games/boxhead/site/game.html #m-help [data-close]；core.js:385-401 close() 设置 top.el.hidden=true',
      'M310 raw trace native boxhead close-help: modalState.boxHelp=false',
    ],
  },
  {
    id: 'bh-settings-modal',
    kind: 'has-modal',
    step: 'settings-tab-game',
    description: '设置浮层打开并切到“游戏”分页：#m-settings .sheet 可见且尺寸 >0。',
    probeChecks: [
      { probe: 'modalState', path: 'boxSettings', op: 'eq', value: true },
      { probe: 'modalState', path: 'boxHelp', op: 'eq', value: false },
    ],
    readbackChecks: [
      { path: 'modal.hasModal', op: 'eq', value: true },
      { path: 'modal.openCount', op: 'eq', value: 1 },
      { path: 'modal.openModals.0.id', op: 'eq', value: 'm-settings' },
      { path: 'modal.openModals.0.sheet.present', op: 'eq', value: true },
      { path: 'modal.openModals.0.sheet.visible', op: 'eq', value: true },
      { path: 'modal.openModals.0.sheet.rect.width', op: 'gt', value: 0 },
      { path: 'modal.openModals.0.sheet.rect.height', op: 'gt', value: 0 },
    ],
    requiresReadback: true,
    evidence: [
      'games/boxhead/site/game.html #m-settings.modal > .sheet；#set-tabs button[data-tab="game"]；menu.js:273-275 切换分页',
      'games/boxhead/site/ui/menu.js:264 case \'settings\': BH.openSettings() -> core.js:239-241 BH.modal.open(\'settings\')',
      'M310 raw trace native boxhead open-settings/settings-tab-game: modalState.boxSettings=true',
    ],
  },
  {
    id: 'bh-settings-closed',
    kind: 'modal-closed',
    step: 'close-settings',
    description: '关闭设置后无打开中的浮层。',
    probeChecks: [
      { probe: 'modalState', path: 'boxSettings', op: 'eq', value: false },
    ],
    readbackChecks: [
      { path: 'modal.hasModal', op: 'eq', value: false },
      { path: 'modal.openCount', op: 'eq', value: 0 },
    ],
    requiresReadback: true,
    evidence: [
      'games/boxhead/site/game.html #m-settings [data-close]；core.js:385-401 close()',
      'M310 raw trace native boxhead close-settings: modalState.boxSettings=false',
    ],
  },
  {
    id: 'bh-scores-modal',
    kind: 'has-modal',
    step: 'open-scores',
    description: '排行榜浮层打开：#m-scores .sheet 可见且尺寸 >0。',
    probeChecks: [
      { probe: 'modalState', path: 'boxScores', op: 'eq', value: true },
    ],
    readbackChecks: [
      { path: 'modal.hasModal', op: 'eq', value: true },
      { path: 'modal.openCount', op: 'eq', value: 1 },
      { path: 'modal.openModals.0.id', op: 'eq', value: 'm-scores' },
      { path: 'modal.openModals.0.sheet.present', op: 'eq', value: true },
      { path: 'modal.openModals.0.sheet.visible', op: 'eq', value: true },
      { path: 'modal.openModals.0.sheet.rect.width', op: 'gt', value: 0 },
      { path: 'modal.openModals.0.sheet.rect.height', op: 'gt', value: 0 },
    ],
    requiresReadback: true,
    evidence: [
      'games/boxhead/site/game.html #m-scores.modal > .sheet.wide；menu.js:265 case \'scores\': BH.openScores() -> BH.modal.open(\'scores\')',
      'M310 raw trace native boxhead open-scores: modalState.boxScores=true',
    ],
  },
  {
    id: 'bh-scores-closed',
    kind: 'modal-closed',
    step: 'close-scores',
    description: '关闭排行榜后无打开中的浮层。',
    probeChecks: [
      { probe: 'modalState', path: 'boxScores', op: 'eq', value: false },
    ],
    readbackChecks: [
      { path: 'modal.hasModal', op: 'eq', value: false },
      { path: 'modal.openCount', op: 'eq', value: 0 },
    ],
    requiresReadback: true,
    evidence: [
      'games/boxhead/site/game.html #m-scores [data-close]；core.js:385-401 close()',
      'M310 raw trace native boxhead close-scores: modalState.boxScores=false',
    ],
  },
  {
    id: 'bh-lobby-ready',
    kind: 'lobby-state',
    step: 'lobby-ready',
    description: '大厅就绪：#scr-play.active、模式 3、难度 4、角色 4、地图 18、高级选项折叠、#start-btn 存在。',
    probeChecks: [
      { probe: 'lobbyState', path: 'playActive', op: 'eq', value: true },
      { probe: 'lobbyState', path: 'modeButtons', op: 'eq', value: 3 },
      { probe: 'lobbyState', path: 'diffButtons', op: 'eq', value: 4 },
      { probe: 'lobbyState', path: 'p1Chars', op: 'eq', value: 4 },
      { probe: 'lobbyState', path: 'mapCards', op: 'eq', value: 18 },
      { probe: 'lobbyState', path: 'advHidden', op: 'eq', value: true },
      { probe: 'lobbyState', path: 'advExpanded', op: 'eq', value: 'false' },
      { probe: 'lobbyState', path: 'startButton', op: 'eq', value: true },
      { probe: 'titleState', path: 'boxTitleActive', op: 'eq', value: false },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/boxhead/site/ui/menu.js:184-195 mode-seg 3 项（single/coop/dm）、diff-seg 4 项（BH.DIFFS）、BH.CHARS 4、BH.LEVELS 18',
      'games/boxhead/site/ui/core.js:248-280 BH.lobby defaults/load；menu.js:216-235 #adv-toggle 切 #adv-panel.hidden + aria-expanded',
      'games/boxhead/site/game.html #scr-play、#mode-seg、#diff-seg、#p1-row、#map-grid、#adv-toggle、#adv-panel、#start-btn',
      'M310 raw trace native boxhead enter-lobby: playActive=true, modeButtons=3, diffButtons=4, p1Chars=4, mapCards=18, advHidden=true, advExpanded="false", startButton=true',
    ],
  },
  {
    id: 'bh-adv-expanded',
    kind: 'lobby-state',
    step: 'toggle-adv-on',
    description: '点击 #adv-toggle 展开高级选项（#adv-panel hidden=false、aria-expanded=true）。',
    probeChecks: [
      { probe: 'lobbyState', path: 'advHidden', op: 'eq', value: false },
      { probe: 'lobbyState', path: 'advExpanded', op: 'eq', value: 'true' },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/boxhead/site/ui/menu.js:216-221 #adv-toggle click 取反 #adv-panel.hidden 并写 aria-expanded',
      'M310 raw trace native boxhead toggle-adv-on: advHidden=false, advExpanded="true"',
    ],
  },
  {
    id: 'bh-adv-collapsed',
    kind: 'lobby-state',
    step: 'toggle-adv-off',
    description: '再次点击 #adv-toggle 折叠高级选项（#adv-panel hidden=true、aria-expanded=false）。',
    probeChecks: [
      { probe: 'lobbyState', path: 'advHidden', op: 'eq', value: true },
      { probe: 'lobbyState', path: 'advExpanded', op: 'eq', value: 'false' },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/boxhead/site/ui/menu.js:216-221 #adv-toggle click 二次切换',
      'M310 raw trace native boxhead toggle-adv-off: advHidden=true, advExpanded="false"',
    ],
  },
  {
    id: 'bh-in-game-hud',
    kind: 'in-game-hud',
    step: 'in-game-ready',
    description: '进入对局后 3D HUD 可见且几何正确：in-game 类、#hud 可见、10 个武器槽、4:3 letterbox 画布 390×292.5（backing 390×292）、HUD 子节点齐全。',
    probeChecks: [
      { probe: 'hudState', path: 'inGame', op: 'eq', value: true },
      { probe: 'hudState', path: 'loading', op: 'eq', value: false },
      { probe: 'hudState', path: 'hudVisible', op: 'eq', value: true },
      { probe: 'hudState', path: 'pauseHidden', op: 'eq', value: true },
      { probe: 'hudState', path: 'slots', op: 'eq', value: 10 },
      { probe: 'hudState', path: 'scoreText', op: 'matches', value: '^\\d+$' },
      { probe: 'hudState', path: 'timeText', op: 'matches', value: '^\\d{2}:\\d{2}$' },
      { probe: 'hudState', path: 'waveText', op: 'matches', value: '^\\d+$' },
      { probe: 'hudState', path: 'weaponText', op: 'matches', value: '^.+$' },
      { probe: 'hudState', path: 'ammoText', op: 'matches', value: '^.+$' },
      { probe: 'hudState', path: 'hpText', op: 'matches', value: '^.+$' },
    ],
    readbackChecks: [
      { path: 'rootClasses', op: 'includes', value: 'in-game' },
      { path: 'screens.hud.visible', op: 'eq', value: true },
      { path: 'hud.visible', op: 'eq', value: true },
      { path: 'hud.display', op: 'eq', value: 'block' },
      { path: 'hud.missingChildren', op: 'lengthEq', value: 0 },
      { path: 'canvas.present', op: 'eq', value: true },
      { path: 'canvas.backingScaleMatches', op: 'eq', value: true },
      { path: 'canvas.matchedBackingScale', op: 'between', value: [0.6, 1] },
      { path: 'canvas.backingWidth', op: 'between', value: [234, 390] },
      { path: 'canvas.backingHeight', op: 'between', value: [175, 292] },
      { path: 'canvas.rect.width', op: 'between', value: [389.5, 390.5] },
      { path: 'canvas.rect.height', op: 'between', value: [292, 293] },
      { path: 'canvas.rect.x', op: 'between', value: [-0.5, 0.5] },
      { path: 'canvas.rect.y', op: 'between', value: [275.25, 276.25] },
      { path: 'hud.rect.width', op: 'between', value: [389.5, 390.5] },
      { path: 'hud.rect.height', op: 'between', value: [292, 293] },
      { path: 'hud.rect.y', op: 'between', value: [275.25, 276.25] },
    ],
    requiresReadback: true,
    evidence: [
      'docs/06 §7.2 boxhead-menu-and-hud：进入对局断言 3D HUD 关键节点可见且 canvas 尺寸正确',
      'games/boxhead/src/demo/gameDemo.ts:52 GAME_ASPECT=4/3；:172-186 layout(): w=390,h=292.5,x=0,y=275.75；renderer.setSize(w,h) -> backing floor(w*ratio) x floor(h*ratio)',
      'games/boxhead/src/demo/gameDemo.ts:157-162 QUALITY scales [1, 0.85, 0.72, 0.6]（autoQuality 自适应分辨率档位）；M358 本地 Chrome 159 headless 实测降到 tier2/tier3：canvas backing 280x210（=floor(390*0.72) x floor(292.5*0.72)）/ 234x175（=floor(390*0.6) x floor(292.5*0.6)）、CSS rect 仍为 390x292.5',
      'games/boxhead/site/game.html #hud 及 #h-score/#h-time/#h-wave/#h-zombies/#h-p1-weapon/#h-p1-ammo/#h-p1-hp/#h-slots',
      'games/boxhead/src/game/Game.ts KEY_WEAPONS 10 项 -> #h-slots 10 个 .slot；game.css:636-644 html.in-game .hud{display:block}',
      'M310 raw trace native boxhead in-game-ready: inGame=true, hudVisible=true, slots=10, stage attrs width=390 height=292（tier0 主机；M358 起 backing 按 QUALITY 档位校验，不放松 rect/4:3 几何）',
    ],
  },
  {
    id: 'bh-aim-hud',
    kind: 'in-game-hud',
    step: 'aim-move',
    description: '悬停瞄准移动后 HUD 仍可见、in-game 保持、10 槽位。',
    probeChecks: [
      { probe: 'hudState', path: 'inGame', op: 'eq', value: true },
      { probe: 'hudState', path: 'hudVisible', op: 'eq', value: true },
      { probe: 'hudState', path: 'slots', op: 'eq', value: 10 },
      { probe: 'hudState', path: 'pauseHidden', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/boxhead/site/ui/hud.js 每帧 render(game.getHud())；#h-slots 10 槽',
      'M310 raw trace native boxhead aim-move: inGame=true, hudVisible=true, slots=10',
    ],
  },
  {
    id: 'bh-pause-open',
    kind: 'pause-modal',
    step: 'pause-ready',
    description: 'Esc 打开暂停菜单：#pause 可见、pauseHidden=false、menu-open=true、HUD/in-game 保持。',
    probeChecks: [
      { probe: 'pauseState', path: 'pauseVisible', op: 'eq', value: true },
      { probe: 'pauseState', path: 'menuOpen', op: 'eq', value: true },
      { probe: 'hudState', path: 'pauseHidden', op: 'eq', value: false },
      { probe: 'hudState', path: 'inGame', op: 'eq', value: true },
      { probe: 'hudState', path: 'hudVisible', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/boxhead/src/game/Game.ts:816 keydown Escape -> togglePause()；Game.ts:653-660 emit pause；hud.js:242 setPause -> el.pause.hidden=false',
      'games/boxhead/site/game.html #pause.overlay data-back="resume"；core.js:365-371 syncMenuOpen 置 menu-open',
      'M310 raw trace native boxhead pause-game: pauseVisible=true, pauseHidden=false, menuOpen=true',
    ],
  },
  {
    id: 'bh-pause-resume',
    kind: 'resume-state',
    step: 'resume-game',
    description: '点击“继续游戏”关闭暂停菜单且仍在局内。',
    probeChecks: [
      { probe: 'pauseState', path: 'pauseVisible', op: 'eq', value: false },
      { probe: 'pauseState', path: 'menuOpen', op: 'eq', value: false },
      { probe: 'hudState', path: 'pauseHidden', op: 'eq', value: true },
      { probe: 'hudState', path: 'inGame', op: 'eq', value: true },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'games/boxhead/site/game.html #pause [data-act="resume"]；hud.js:256 case \'resume\': game.setPaused(false)',
      'M310 raw trace native boxhead resume-game: pauseVisible=false, pauseHidden=true, menuOpen=false',
    ],
  },
  {
    id: 'bh-pause-again',
    kind: 'pause-modal',
    step: 'pause-again',
    description: '再次 Esc 重新打开暂停菜单。',
    probeChecks: [
      { probe: 'pauseState', path: 'pauseVisible', op: 'eq', value: true },
      { probe: 'hudState', path: 'pauseHidden', op: 'eq', value: false },
    ],
    readbackChecks: [],
    requiresReadback: false,
    evidence: [
      'Game.ts:816 Escape togglePause；hud.js:242 setPause(true)',
      'M310 raw trace native boxhead pause-again: pauseVisible=true, pauseHidden=false',
    ],
  },
  {
    id: 'bh-confirm-modal',
    kind: 'has-modal',
    step: 'confirm-ready',
    description: '点击“返回主菜单”弹出确认浮层：#m-confirm .sheet 可见且尺寸 >0（hasModal=true）。',
    probeChecks: [
      { probe: 'modalState', path: 'boxConfirm', op: 'eq', value: true },
      { probe: 'pauseState', path: 'pauseVisible', op: 'eq', value: true },
    ],
    readbackChecks: [
      { path: 'modal.hasModal', op: 'eq', value: true },
      { path: 'modal.openCount', op: 'eq', value: 1 },
      { path: 'modal.openModals.0.id', op: 'eq', value: 'm-confirm' },
      { path: 'modal.openModals.0.sheet.present', op: 'eq', value: true },
      { path: 'modal.openModals.0.sheet.visible', op: 'eq', value: true },
      { path: 'modal.openModals.0.sheet.rect.width', op: 'gt', value: 0 },
      { path: 'modal.openModals.0.sheet.rect.height', op: 'gt', value: 0 },
    ],
    requiresReadback: true,
    evidence: [
      'games/boxhead/site/game.html #m-confirm.modal > .sheet.small + #confirm-ok；hud.js:261 case \'quit\': BH.confirm(...) -> core.js:410 BH.modal.open(\'confirm\')',
      'M310 raw trace native boxhead quit-open-confirm: modalState.boxConfirm=true',
    ],
  },
  {
    id: 'bh-quit-clean',
    kind: 'quit-clean',
    step: 'title-again',
    description: '确认退出返回标题：无残留战斗 HUD（in-game 移除、#hud display:none、#menu/title 可见、无浮层）。',
    probeChecks: [
      { probe: 'hudState', path: 'inGame', op: 'eq', value: false },
      { probe: 'hudState', path: 'hudVisible', op: 'eq', value: false },
      { probe: 'hudState', path: 'loading', op: 'eq', value: false },
      { probe: 'titleState', path: 'boxTitleActive', op: 'eq', value: true },
      { probe: 'titleState', path: 'mainMenuButtons', op: 'eq', value: 6 },
      { probe: 'lobbyState', path: 'playActive', op: 'eq', value: false },
      { probe: 'pauseState', path: 'pauseVisible', op: 'eq', value: false },
      { probe: 'pauseState', path: 'menuOpen', op: 'eq', value: true },
      { probe: 'modalState', path: 'boxConfirm', op: 'eq', value: false },
      { probe: 'modalState', path: 'boxHelp', op: 'eq', value: false },
    ],
    readbackChecks: [
      { path: 'rootClasses', op: 'notIncludes', value: 'in-game' },
      { path: 'screens.hud.visible', op: 'eq', value: false },
      { path: 'screens.hud.display', op: 'eq', value: 'none' },
      { path: 'screens.menu.visible', op: 'eq', value: true },
      { path: 'screens.title.visible', op: 'eq', value: true },
      { path: 'modal.hasModal', op: 'eq', value: false },
    ],
    requiresReadback: true,
    evidence: [
      'docs/06 §7.2 boxhead-menu-and-hud：返回菜单后无残留战斗 HUD（onlyAdapted 检查）',
      'games/boxhead/site/ui/core.js:547-550 bh:stop -> root.classList.remove(\'in-game\') + BH.screen.show(\'title\')；hud.js:361-376 detach 隐藏 pause/results 并清空 toasts/pops/banner/vignette（不触碰 el.slots；slots/el.slots.innerHTML 只在 attach() 385-386 重置）',
      'games/boxhead/site/ui/game.css:261 html.in-game #menu{display:none}；:644 html.in-game .hud{display:block}；:58 [hidden]{display:none!important}',
      'M310 raw trace native boxhead confirm-quit/title-again: inGame=false, hudVisible=false, boxTitleActive=true, pauseVisible=false, boxConfirm=false；hud.js:361-376 detach 不清 el.slots（#h-slots 仍留 10 个 .slot 节点，attach() 385-386 才重置；但 #hud display:none 且 in-game 已移除），故 quit-clean 以 in-game/hudVisible/display:none 为准',
    ],
  },
];

export const BOXHEAD_FORMAL_TRAJECTORY = deepFreeze({
  schemaVersion: M2_FORMAL_TRAJECTORY_SCHEMA_VERSION,
  id: M2_FORMAL_TRAJECTORY_IDS.boxhead,
  gameId: 'boxhead',
  title: 'M2 正式 P0 轨迹 — boxhead（docs/06 §7.2 boxhead-menu-and-hud）',
  source: 'docs/06 §2.1/§7.1/§7.2/§8 M2；M338 survey G9；M310 raw trace facts',
  viewport: { width: M2_VIEWPORT.width, height: M2_VIEWPORT.height, deviceScaleFactor: M2_VIEWPORT.deviceScaleFactor },
  timeRange: '0–60s (in-game HUD window 15s timing hook)',
  seed: M2_FORMAL_SEED,
  seedSpec: M2_FORMAL_SEED_SPEC,
  steps: BOXHEAD_STEPS_RAW.map((s) => deepFreeze(s)),
  segments: BOXHEAD_SEGMENTS,
  assertions: BOXHEAD_ASSERTIONS,
  travelAssertions: Object.freeze([]),
  scrollPlans: Object.freeze({}),
  timingNote: '§7.2 的 15s HUD 更新窗口登记为 in-game-hud 段的 timingHook，由计时 harness/扩展驱动执行；本轨迹声明确定性步骤与断言。',
});

export const FORMAL_TRAJECTORIES = deepFreeze({
  'clash-royale': CLASH_FORMAL_TRAJECTORY,
  boxhead: BOXHEAD_FORMAL_TRAJECTORY,
});

export function getFormalTrajectory(gameId) {
  if (typeof gameId !== 'string' || !hasOwn(FORMAL_TRAJECTORIES, gameId)) {
    throw new Error(`Unsupported M2 formal trajectory game: ${String(gameId)} (supported: ${M2_FORMAL_PREFERRED_GAMES.join(', ')})`);
  }
  return FORMAL_TRAJECTORIES[gameId];
}

export function getFormalSteps(gameId) {
  return getFormalTrajectory(gameId).steps;
}

export function getFormalAssertions(gameId) {
  return getFormalTrajectory(gameId).assertions;
}

export function getFormalTravelAssertions(gameId) {
  return getFormalTrajectory(gameId).travelAssertions;
}

// Browser verification honesty: pure-Node structure only in M350.
export const M2_FORMAL_BROWSER_VERIFICATION = deepFreeze({
  performed: false,
  caliber: 'pure Node structural validation + synthetic fixture evaluation only; no Chrome/Playwright launched, no .team slot/lock taken, no reports/ written',
  nextStep: '真实 Chrome smoke（tools/m2/run-m2-dual.mjs，或 M343 opt-in runner 合入后的 local-dual-run.mjs）：注入 seedInitScriptSource(1592594996)，运行 getFormalSteps(gameId)，每步后采集 collectFormalDomReadbackInPage(spec) 与 readSeedReadbackInPage()，把步骤快照/回读/travel 测量交给 evaluateFormalAssertions(gameId, runResult) 核对。',
  nextStepDetail: '重点核对 #screen-deck [data-back="title"] 点击、倒计时 4200ms 后 select-card 是否稳定为 selectedCards=1、boxhead hover 坐标与 .modal .sheet 实际 rect、battleState/hudState 探针与 collectFormalDomReadbackInPage 输出；通过后才是正式 P0 证据。',
});

// ---------------------------------------------------------------------------
// Travel evaluation
// ---------------------------------------------------------------------------

function evaluateCheckOp(op, actual, expected) {
  switch (op) {
    case 'eq':
      return actual === expected;
    case 'notEq':
      return actual !== expected;
    case 'gte':
      return isFiniteNumber(actual) && isFiniteNumber(expected) && actual >= expected;
    case 'lte':
      return isFiniteNumber(actual) && isFiniteNumber(expected) && actual <= expected;
    case 'gt':
      return isFiniteNumber(actual) && isFiniteNumber(expected) && actual > expected;
    case 'lt':
      return isFiniteNumber(actual) && isFiniteNumber(expected) && actual < expected;
    case 'between': {
      if (!isFiniteNumber(actual) || !Array.isArray(expected) || expected.length !== 2) return false;
      const [lo, hi] = expected;
      return isFiniteNumber(lo) && isFiniteNumber(hi) && lo <= hi && actual >= lo && actual <= hi;
    }
    case 'matches':
      if (typeof actual !== 'string' || typeof expected !== 'string') return false;
      try { return new RegExp(expected).test(actual); } catch { return false; }
    case 'includes':
      if (Array.isArray(actual)) return actual.includes(expected);
      if (typeof actual === 'string' && typeof expected === 'string') return actual.includes(expected);
      return false;
    case 'notIncludes':
      if (Array.isArray(actual)) return !actual.includes(expected);
      if (typeof actual === 'string' && typeof expected === 'string') return !actual.includes(expected);
      return false;
    case 'lengthEq':
      if (!Array.isArray(actual) && typeof actual !== 'string') return false;
      return Number.isInteger(expected) && actual.length === expected;
    default:
      return false;
  }
}

function readPath(obj, path) {
  if (!isPlainObject(obj) || !isSafeDottedPath(path)) return { found: false };
  const parts = path.split('.');
  let cur = obj;
  for (const part of parts) {
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(part)) return { found: false };
      const idx = Number(part);
      if (idx < 0 || idx >= cur.length) return { found: false };
      cur = cur[idx];
    } else if (isPlainObject(cur)) {
      if (!hasOwn(cur, part)) return { found: false };
      cur = cur[part];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: cur };
}

function evaluateScrollTableAgainstExpected(positions, expectedPositions, expectedTravelPx, tolerancePx, startScrollTop, endScrollTop, label) {
  const problems = [];
  const start = positions[0];
  const end = positions[positions.length - 1];
  if (Math.abs(start - startScrollTop) > tolerancePx) {
    problems.push(`${label}start scrollTop ${start} differs from ${startScrollTop} by more than ${tolerancePx}px`);
  }
  if (Math.abs(end - endScrollTop) > tolerancePx) {
    problems.push(`${label}end scrollTop ${end} differs from ${endScrollTop} by more than ${tolerancePx}px`);
  }
  let worstIndex = -1;
  let worstDeviation = 0;
  for (let i = 0; i < positions.length; i += 1) {
    const expected = expectedPositions[i];
    const deviation = Math.abs(positions[i] - expected);
    if (deviation > worstDeviation) {
      worstDeviation = deviation;
      worstIndex = i;
    }
  }
  if (worstIndex >= 0 && worstDeviation > tolerancePx) {
    problems.push(`${label}position[${worstIndex}]=${positions[worstIndex]} differs from expected ${expectedPositions[worstIndex]} by ${worstDeviation}px (> ${tolerancePx}px)`);
  }
  let travelPx = 0;
  for (let i = 1; i < positions.length; i += 1) travelPx += Math.abs(positions[i] - positions[i - 1]);
  if (!isFiniteNumber(travelPx)) {
    problems.push(`${label}cumulative travel is not finite`);
  } else if (Math.abs(travelPx - expectedTravelPx) > tolerancePx) {
    problems.push(`${label}cumulative travel ${travelPx} differs from expected ${expectedTravelPx} by more than ${tolerancePx}px`);
  }
  return { ok: problems.length === 0, problems, travelPx, start, end };
}

function evaluateJsScrollPositions(positions, plan, tolerancePx) {
  if (!Array.isArray(positions)) {
    return { ok: false, problems: ['positions must be an array of 64 numbers'], travelPx: null };
  }
  const problems = [];
  if (positions.length !== plan.count) {
    problems.push(`positions length ${positions.length} != ${plan.count}`);
  }
  let allFinite = true;
  for (let i = 0; i < positions.length; i += 1) {
    if (!isFiniteNumber(positions[i])) {
      problems.push(`positions[${i}] is not a finite number`);
      allFinite = false;
      break;
    }
  }
  if (!allFinite) return { ok: false, problems, travelPx: null };
  if (positions.length === 0) return { ok: false, problems: [...problems, 'positions is empty'], travelPx: null };

  // Two pre-registered expected tables, both held to the same <= tolerancePx
  // (never widened): the exact half-sine math table and the native rounded
  // table (docs/06 §2.4/§7.2). Measurements must match ONE table within
  // tolerance; mixing tables fails both.
  const candidates = [
    {
      label: '',
      table: 'exact',
      expectedPositions: plan.positions,
      expectedTravelPx: plan.expectedTravelPx,
    },
    {
      label: 'native-rounded ',
      table: 'native-rounded',
      expectedPositions: CLASH_ROUNDED_SCROLL_POSITIONS,
      expectedTravelPx: CLASH_ROUNDED_SCROLL_TRAVEL_PX,
    },
  ];
  const candidateResults = candidates.map((c) => ({
    ...c,
    result: evaluateScrollTableAgainstExpected(
      positions,
      c.expectedPositions,
      c.expectedTravelPx,
      tolerancePx,
      plan.startScrollTop,
      plan.endScrollTop,
      c.label,
    ),
  }));
  const matched = candidateResults.find((c) => c.result.ok);
  if (matched) {
    return {
      ok: true,
      problems: [],
      travelPx: matched.result.travelPx,
      startPosition: matched.result.start,
      endPosition: matched.result.end,
      matchedTable: matched.table,
      expectedTravelPx: matched.expectedTravelPx,
    };
  }
  const combinedProblems = [...candidateResults[0].result.problems];
  for (const c of candidateResults.slice(1)) {
    for (const p of c.result.problems) {
      if (!combinedProblems.includes(p)) combinedProblems.push(p);
    }
  }
  return {
    ok: false,
    problems: combinedProblems,
    travelPx: candidateResults[0].result.travelPx,
    startPosition: positions[0],
    endPosition: positions[positions.length - 1],
    matchedTable: null,
    expectedTravelPx: plan.expectedTravelPx,
  };
}

/**
 * Evaluate one §7.2 travel assertion against measured values.
 * - touch: { nativeTravelPx, auditTravelPx } (finite > 0; each >=
 *   minTravelPxPerArm; ratio = audit/native within frozen ratioRange).
 * - js-scrollTop: { positions } or { nativePositions, auditPositions };
 *   positions table must match scrollPlan (64 points, start/end 30, cumulative
 *   travel == expectedTravelPx within tolerancePx <= 0.2).
 * Fail-closed on missing/malformed values; never defaults to pass.
 * @param {unknown} assertion
 * @param {unknown} measured
 * @returns {object}
 */
export function evaluateTravelAssertion(assertion, measured) {
  const problems = [];
  if (!isPlainObject(assertion)) return { ok: false, mode: null, problems: ['travel assertion must be a plain object'] };
  const mode = own(assertion, 'mode');
  const id = own(assertion, 'id');
  if (mode === 'touch') {
    const minPx = own(assertion, 'minTravelPxPerArm');
    const range = own(assertion, 'ratioRange');
    if (!isFiniteNumber(minPx) || minPx <= 0) problems.push('minTravelPxPerArm must be a positive finite number');
    else if (minPx < M2_FORMAL_MIN_TOUCH_TRAVEL_PX) problems.push(`minTravelPxPerArm=${minPx} < ${M2_FORMAL_MIN_TOUCH_TRAVEL_PX} (docs/06 §7.2 threshold relaxed)`);
    const [allowedLo, allowedHi] = M2_FORMAL_TRAVEL_ALLOWED_DOCS_RANGE;
    if (!Array.isArray(range) || range.length !== 2 || !isFiniteNumber(range[0]) || !isFiniteNumber(range[1])
      || range[0] <= 0 || range[0] > range[1] || !(range[0] <= 1 && range[1] >= 1)) {
      problems.push('ratioRange must be [min, max] with 0 < min <= 1 <= max');
    } else if (range[0] < allowedLo || range[1] > allowedHi) {
      problems.push(`ratioRange [${range[0]}, ${range[1]}] widens beyond docs/06 §7.2 allowed [${allowedLo}, ${allowedHi}]`);
    }
    const denom = own(assertion, 'ratioDenominator');
    if (denom !== undefined && denom !== 'native') problems.push(`ratioDenominator=${String(denom)} must be 'native'`);
    if (!isPlainObject(measured)) {
      return { ok: false, id, mode, problems: [...problems, 'touch measurement must be a plain object { nativeTravelPx, auditTravelPx }'] };
    }
    const nativePx = own(measured, 'nativeTravelPx');
    const auditPx = own(measured, 'auditTravelPx');
    if (!isFiniteNumber(nativePx) || nativePx <= 0) problems.push(`nativeTravelPx=${String(nativePx)} must be a positive finite number`);
    if (!isFiniteNumber(auditPx) || auditPx <= 0) problems.push(`auditTravelPx=${String(auditPx)} must be a positive finite number`);
    if (problems.length === 0) {
      if (nativePx < minPx) problems.push(`nativeTravelPx=${nativePx} < minTravelPxPerArm=${minPx}`);
      if (auditPx < minPx) problems.push(`auditTravelPx=${auditPx} < minTravelPxPerArm=${minPx}`);
    }
    let ratio = null;
    if (isFiniteNumber(nativePx) && nativePx > 0 && isFiniteNumber(auditPx) && auditPx > 0) {
      ratio = auditPx / nativePx;
      if (!isFiniteNumber(ratio)) {
        problems.push('computed travel ratio is not finite');
      } else if (Array.isArray(range) && range.length === 2 && isFiniteNumber(range[0]) && isFiniteNumber(range[1])) {
        if (ratio < range[0] || ratio > range[1]) {
          problems.push(`travelRatio=${ratio} outside frozen [${range[0]}, ${range[1]}]`);
        }
      }
    }
    return {
      ok: problems.length === 0,
      id,
      mode,
      problems,
      nativeTravelPx: isFiniteNumber(nativePx) ? nativePx : null,
      auditTravelPx: isFiniteNumber(auditPx) ? auditPx : null,
      ratio,
    };
  }
  if (mode === 'js-scrollTop') {
    const plan = CLASH_JS_SCROLL_PLAN;
    const planId = own(assertion, 'planId');
    if (planId !== undefined && planId !== plan.id) problems.push(`planId=${String(planId)} != ${plan.id}`);
    const tolerance = own(assertion, 'tolerancePx');
    if (!isFiniteNumber(tolerance) || tolerance <= 0 || tolerance > plan.tolerancePx) {
      problems.push(`tolerancePx=${String(tolerance)} must be > 0 and <= ${plan.tolerancePx}`);
    }
    const expected = own(assertion, 'expectedTravelPx');
    if (!isFiniteNumber(expected) || Math.abs(expected - plan.expectedTravelPx) > 1e-9) {
      problems.push(`expectedTravelPx=${String(expected)} != plan ${plan.expectedTravelPx}`);
    }
    if (!isPlainObject(measured)) {
      return { ok: false, id, mode, problems: [...problems, 'js-scrollTop measurement must be a plain object with positions'] };
    }
    const tol = isFiniteNumber(tolerance) && tolerance > 0 && tolerance <= plan.tolerancePx ? tolerance : plan.tolerancePx;
    let single = own(measured, 'positions');
    let arms = null;
    if (single === undefined) {
      const nativePositions = own(measured, 'nativePositions');
      const auditPositions = own(measured, 'auditPositions');
      if (nativePositions !== undefined || auditPositions !== undefined) {
        arms = {};
        if (nativePositions === undefined) problems.push('nativePositions missing');
        else arms.native = evaluateJsScrollPositions(nativePositions, plan, tol);
        if (auditPositions === undefined) problems.push('auditPositions missing');
        else arms.audit = evaluateJsScrollPositions(auditPositions, plan, tol);
      } else {
        problems.push('missing positions table (positions or nativePositions+auditPositions)');
      }
    }
    const detail = { id, mode, problems };
    if (arms) {
      if (arms.native) {
        problems.push(...arms.native.problems.map((p) => `native: ${p}`));
        detail.nativeTravelPx = arms.native.travelPx;
        detail.nativeMatchedTable = arms.native.matchedTable;
      }
      if (arms.audit) {
        problems.push(...arms.audit.problems.map((p) => `audit: ${p}`));
        detail.auditTravelPx = arms.audit.travelPx;
        detail.auditMatchedTable = arms.audit.matchedTable;
      }
    } else if (single !== undefined) {
      const res = evaluateJsScrollPositions(single, plan, tol);
      problems.push(...res.problems);
      detail.travelPx = res.travelPx;
      detail.startPosition = res.startPosition;
      detail.endPosition = res.endPosition;
      detail.matchedTable = res.matchedTable;
      detail.matchedExpectedTravelPx = res.expectedTravelPx;
    }
    detail.ok = problems.length === 0;
    detail.expectedTravelPx = plan.expectedTravelPx;
    return detail;
  }
  return { ok: false, id, mode, problems: [...problems, `unknown travel assertion mode: ${String(mode)}`] };
}

// ---------------------------------------------------------------------------
// Trajectory validation (fail-closed, pure).
// ---------------------------------------------------------------------------

function validateCheckShape(check, path, gameProbesSet, isReadback, push) {
  if (!isPlainObject(check)) {
    push(path, 'invalid-check', `${path} must be a plain object`);
    return null;
  }
  const out = {
    probe: own(check, 'probe'),
    path: own(check, 'path'),
    op: own(check, 'op'),
    value: own(check, 'value'),
    hasValue: hasOwn(check, 'value'),
  };
  if (!isReadback) {
    if (!isNonEmptyString(out.probe) || !gameProbesSet.has(out.probe)) {
      push(`${path}.probe`, 'unknown-probe', `${path}.probe must be one of the game's declared snapshot probes (got ${String(out.probe)})`);
    }
  }
  if (!isSafeDottedPath(out.path)) {
    push(`${path}.path`, 'invalid-path', `${path}.path must be a safe dotted path`);
  } else if (isReadback) {
    const root = out.path.split('.')[0];
    if (!M2_FORMAL_READBACK_ROOTS.includes(root)) {
      push(`${path}.path`, 'unknown-readback-root', `${path}.path root must be one of ${M2_FORMAL_READBACK_ROOTS.join(', ')} (got ${root})`);
    }
  }
  if (typeof out.op !== 'string' || !M2_FORMAL_CHECK_OPS.includes(out.op)) {
    push(`${path}.op`, 'unknown-op', `${path}.op must be one of ${M2_FORMAL_CHECK_OPS.join(', ')} (got ${String(out.op)})`);
    return out;
  }
  if (!out.hasValue) {
    push(`${path}.value`, 'missing-value', `${path}.value is required`);
  }
  if (['gte', 'lte', 'gt', 'lt'].includes(out.op)) {
    if (!isFiniteNumber(out.value)) push(`${path}.value`, 'invalid-value', `${path}.value must be a finite number for op ${out.op}`);
  } else if (out.op === 'between') {
    if (!Array.isArray(out.value) || out.value.length !== 2 || !isFiniteNumber(out.value[0])
      || !isFiniteNumber(out.value[1]) || out.value[0] > out.value[1]) {
      push(`${path}.value`, 'invalid-value', `${path}.value must be [min, max] finite ascending numbers for op between`);
    }
  } else if (out.op === 'matches') {
    if (typeof out.value !== 'string') {
      push(`${path}.value`, 'invalid-value', `${path}.value must be a regex source string for op matches`);
    } else {
      try { new RegExp(out.value); } catch { push(`${path}.value`, 'invalid-value', `${path}.value is not a valid regex`); }
    }
  } else if (out.op === 'lengthEq') {
    if (!isNonNegativeInteger(out.value)) push(`${path}.value`, 'invalid-value', `${path}.value must be a non-negative integer for op lengthEq`);
  }
  return out;
}

function validateAssertion(assertion, path, gameId, stepNameSet, probeSet, push, ids) {
  if (!isPlainObject(assertion)) {
    push(path, 'invalid-assertion', `${path} must be a plain object`);
    return;
  }
  const id = own(assertion, 'id');
  if (!isNonEmptyString(id)) push(`${path}.id`, 'missing-id', `${path}.id must be a non-empty string`);
  else if (ids.has(id)) push(`${path}.id`, 'duplicate-id', `duplicate assertion id ${id}`);
  else ids.add(id);

  const kind = own(assertion, 'kind');
  if (typeof kind !== 'string' || !M2_FORMAL_ASSERTION_KINDS.includes(kind)) {
    push(`${path}.kind`, 'unknown-kind', `${path}.kind must be one of ${M2_FORMAL_ASSERTION_KINDS.join(', ')} (got ${String(kind)})`);
    return;
  }
  if (kind === 'travel-ratio') {
    push(`${path}.kind`, 'misplaced-travel', 'travel-ratio assertions must live in trajectory.travelAssertions, not assertions');
    return;
  }
  if (!isNonEmptyString(own(assertion, 'description'))) {
    push(`${path}.description`, 'missing-description', `${path}.description must be a non-empty string`);
  }
  const evidence = own(assertion, 'evidence');
  if (!Array.isArray(evidence) || evidence.length === 0 || evidence.some((e) => !isNonEmptyString(e))) {
    push(`${path}.evidence`, 'missing-evidence', `${path}.evidence must be a non-empty array of non-empty strings (grounded DOM fact citations)`);
  }

  const stepName = own(assertion, 'step');
  const isGlobal = kind === 'seed-readback' || kind === 'page-errors-zero';
  if (isGlobal) {
    if (stepName !== null && stepName !== undefined) {
      push(`${path}.step`, 'invalid-step', `${path}.step must be null for ${kind} assertions`);
    }
  } else if (!isNonEmptyString(stepName) || !stepNameSet.has(stepName)) {
    push(`${path}.step`, 'unknown-step', `${path}.step must reference a declared step name (got ${String(stepName)})`);
  }

  if (kind === 'seed-readback') {
    if (own(assertion, 'seedValue') !== M2_FORMAL_SEED) {
      push(`${path}.seedValue`, 'invalid-seed', `${path}.seedValue must equal fixed M2 formal seed ${M2_FORMAL_SEED} (got ${String(own(assertion, 'seedValue'))})`);
    }
  }

  const probeChecksRaw = own(assertion, 'probeChecks');
  const readbackChecksRaw = own(assertion, 'readbackChecks');
  const requiresReadback = own(assertion, 'requiresReadback');
  if (requiresReadback !== undefined && typeof requiresReadback !== 'boolean') {
    push(`${path}.requiresReadback`, 'invalid-type', `${path}.requiresReadback must be boolean`);
  }
  let probeChecks = [];
  if (probeChecksRaw !== undefined) {
    if (!Array.isArray(probeChecksRaw)) {
      push(`${path}.probeChecks`, 'invalid-type', `${path}.probeChecks must be an array`);
    } else {
      for (let i = 0; i < probeChecksRaw.length; i += 1) {
        probeChecks.push(validateCheckShape(probeChecksRaw[i], `${path}.probeChecks[${i}]`, probeSet, false, push));
      }
    }
  }
  let readbackChecks = [];
  if (readbackChecksRaw !== undefined) {
    if (!Array.isArray(readbackChecksRaw)) {
      push(`${path}.readbackChecks`, 'invalid-type', `${path}.readbackChecks must be an array`);
    } else {
      for (let i = 0; i < readbackChecksRaw.length; i += 1) {
        readbackChecks.push(validateCheckShape(readbackChecksRaw[i], `${path}.readbackChecks[${i}]`, probeSet, true, push));
      }
    }
  }
  if (probeChecks.length === 0 && readbackChecks.length === 0) {
    if (!isGlobal) push(path, 'missing-checks', `${path} must declare probeChecks or readbackChecks`);
  }
  if (readbackChecks.length > 0 && requiresReadback !== true) {
    push(`${path}.requiresReadback`, 'readback-mismatch', `${path}.requiresReadback must be true when readbackChecks are declared (no silent skip)`);
  }
  if (requiresReadback === true && readbackChecks.length === 0) {
    push(`${path}.readbackChecks`, 'readback-mismatch', `${path}.readbackChecks must be non-empty when requiresReadback=true`);
  }

  if (kind === 'deck-min-cards') {
    const thresholdCheck = probeChecks.find((c) => c && ['gte', 'gt'].includes(c.op) && isFiniteNumber(c.value) && c.path === 'collectionCards');
    if (!thresholdCheck) {
      push(`${path}.probeChecks`, 'missing-deck-threshold', `${path} deck-min-cards needs a probeChecks entry on deckState.collectionCards with op gte/gt`);
    } else if (thresholdCheck.value < 20) {
      push(`${path}.probeChecks`, 'threshold-relaxed', `${path} deck-min-cards threshold ${thresholdCheck.value} < 20 (docs/06 §7.2 requires >=20)`);
    }
  }
  if (kind === 'has-modal') {
    if (requiresReadback !== true) {
      push(`${path}.requiresReadback`, 'missing-readback', `${path} has-modal must require direct DOM readback (sheet visible & size >0)`);
    }
    const hasSheetVisible = readbackChecks.some((c) => c && /^modal\.openModals\.\d+\.sheet\.visible$/.test(String(c.path))
      && c.op === 'eq' && c.value === true);
    const positiveLowerBound = (c) => {
      if (!c || !['gt', 'gte'].includes(c.op) || !isFiniteNumber(c.value)) return false;
      return c.op === 'gt' ? c.value >= 0 : c.value > 0;
    };
    const hasWidth = readbackChecks.some((c) => c && /^modal\.openModals\.\d+\.sheet\.rect\.width$/.test(String(c.path))
      && positiveLowerBound(c));
    const hasHeight = readbackChecks.some((c) => c && /^modal\.openModals\.\d+\.sheet\.rect\.height$/.test(String(c.path))
      && positiveLowerBound(c));
    const hasHasModal = readbackChecks.some((c) => c && c.path === 'modal.hasModal' && c.op === 'eq' && c.value === true);
    const hasProbeModal = probeChecks.some((c) => c && c.probe === 'modalState');
    if (!hasSheetVisible || !hasWidth || !hasHeight || !hasHasModal || !hasProbeModal) {
      push(`${path}.readbackChecks`, 'has-modal-insufficient',
        `${path} has-modal must assert modal.hasModal=true, modalState probe, sheet visible, and sheet rect width/height > 0`);
    }
  }
  if (kind === 'in-game-hud') {
    const hasHudProbe = probeChecks.some((c) => c && c.probe === 'hudState' && c.path === 'hudVisible' && c.op === 'eq' && c.value === true);
    if (!hasHudProbe) push(`${path}.probeChecks`, 'missing-hud-probe', `${path} in-game-hud must assert hudState.hudVisible=true`);
    if (readbackChecks.length > 0) {
      const hasCanvasRect = readbackChecks.some((c) => c && /^canvas\.rect\.(width|height)$/.test(String(c.path)));
      const hasHud = readbackChecks.some((c) => c && String(c.path).startsWith('hud.'));
      if (!hasCanvasRect || !hasHud) {
        push(`${path}.readbackChecks`, 'in-game-hud-insufficient', `${path} in-game-hud readback must assert canvas rect and hud visibility`);
      }
    }
  }
}

function validateTravelAssertion(ta, path, segmentMap, push, ids) {
  if (!isPlainObject(ta)) {
    push(path, 'invalid-travel-assertion', `${path} must be a plain object`);
    return;
  }
  const id = own(ta, 'id');
  if (!isNonEmptyString(id)) push(`${path}.id`, 'missing-id', `${path}.id must be a non-empty string`);
  else if (ids.has(id)) push(`${path}.id`, 'duplicate-id', `duplicate assertion/travel id ${id}`);
  else ids.add(id);
  const kind = own(ta, 'kind');
  if (kind !== 'travel-ratio') {
    push(`${path}.kind`, 'invalid-kind', `${path}.kind must be 'travel-ratio' (got ${String(kind)})`);
    return;
  }
  const evidence = own(ta, 'evidence');
  if (!Array.isArray(evidence) || evidence.length === 0 || evidence.some((e) => !isNonEmptyString(e))) {
    push(`${path}.evidence`, 'missing-evidence', `${path}.evidence must be a non-empty array of non-empty strings`);
  }
  const segmentId = own(ta, 'segment');
  const segment = typeof segmentId === 'string' ? segmentMap.get(segmentId) : null;
  if (!segment) {
    push(`${path}.segment`, 'unknown-segment', `${path}.segment must reference a declared segment (got ${String(segmentId)})`);
  } else if (segment.kind !== 'extended-driver') {
    push(`${path}.segment`, 'segment-not-extended', `${path}.segment must reference an extended-driver segment`);
  } else if (segment.travelAssertionId !== id) {
    push(`${path}.segment`, 'segment-id-mismatch', `${path}.segment travelAssertionId must equal ${String(id)}`);
  }
  const mode = own(ta, 'mode');
  if (mode === 'touch') {
    const minPx = own(ta, 'minTravelPxPerArm');
    if (!isFiniteNumber(minPx) || minPx < M2_FORMAL_MIN_TOUCH_TRAVEL_PX) {
      push(`${path}.minTravelPxPerArm`, 'travel-threshold-relaxed',
        `${path}.minTravelPxPerArm must be >= ${M2_FORMAL_MIN_TOUCH_TRAVEL_PX} (got ${String(minPx)})`);
    }
    const range = own(ta, 'ratioRange');
    const [allowedLo, allowedHi] = M2_FORMAL_TRAVEL_ALLOWED_DOCS_RANGE;
    if (!Array.isArray(range) || range.length !== 2 || !isFiniteNumber(range[0]) || !isFiniteNumber(range[1])
      || range[0] <= 0 || range[0] > range[1] || !(range[0] <= 1 && range[1] >= 1)) {
      push(`${path}.ratioRange`, 'invalid-ratio-range', `${path}.ratioRange must be [min, max] with 0 < min <= 1 <= max`);
    } else if (range[0] < allowedLo || range[1] > allowedHi) {
      push(`${path}.ratioRange`, 'ratio-range-relaxed',
        `${path}.ratioRange [${range[0]}, ${range[1]}] widens beyond docs/06 §7.2 allowed [${allowedLo}, ${allowedHi}]`);
    }
    if (own(ta, 'ratioDenominator') !== 'native') {
      push(`${path}.ratioDenominator`, 'invalid-ratio-denominator', `${path}.ratioDenominator must be 'native'`);
    }
  } else if (mode === 'js-scrollTop') {
    const plan = CLASH_JS_SCROLL_PLAN;
    if (own(ta, 'planId') !== plan.id) push(`${path}.planId`, 'unknown-plan', `${path}.planId must equal ${plan.id}`);
    if (own(ta, 'count') !== plan.count) push(`${path}.count`, 'invalid-count', `${path}.count must equal ${plan.count}`);
    if (own(ta, 'startScrollTop') !== plan.startScrollTop) push(`${path}.startScrollTop`, 'invalid-start', `${path}.startScrollTop must equal ${plan.startScrollTop}`);
    if (own(ta, 'endScrollTop') !== plan.endScrollTop) push(`${path}.endScrollTop`, 'invalid-end', `${path}.endScrollTop must equal ${plan.endScrollTop}`);
    const expected = own(ta, 'expectedTravelPx');
    if (!isFiniteNumber(expected) || Math.abs(expected - plan.expectedTravelPx) > 1e-9) {
      push(`${path}.expectedTravelPx`, 'invalid-expected-travel', `${path}.expectedTravelPx must equal plan expectedTravelPx ${plan.expectedTravelPx}`);
    }
    const tol = own(ta, 'tolerancePx');
    if (!isFiniteNumber(tol) || tol <= 0 || tol > M2_FORMAL_JS_SCROLL_TOLERANCE_PX) {
      push(`${path}.tolerancePx`, 'tolerance-relaxed', `${path}.tolerancePx must be > 0 and <= ${M2_FORMAL_JS_SCROLL_TOLERANCE_PX} (got ${String(tol)})`);
    }
  } else {
    push(`${path}.mode`, 'unknown-mode', `${path}.mode must be 'touch' or 'js-scrollTop' (got ${String(mode)})`);
  }
}

/**
 * Validate a formal trajectory object (fail-closed, pure). Accepts plain
 * JSON-round-tripped data and returns { ok, gameId?, errors }.
 * @param {unknown} trajectory
 * @returns {{ ok: boolean, gameId?: string, errors: Array<{path: string, code: string, message: string}> }}
 */
export function validateFormalTrajectory(trajectory) {
  const errors = [];
  const push = (path, code, message) => errors.push({ path, code, message });
  if (!isPlainObject(trajectory)) {
    push('$', 'invalid-type', 'formal trajectory must be a plain object');
    return { ok: false, errors };
  }
  if (own(trajectory, 'schemaVersion') !== M2_FORMAL_TRAJECTORY_SCHEMA_VERSION) {
    push('schemaVersion', 'invalid-schema-version', `schemaVersion must equal ${M2_FORMAL_TRAJECTORY_SCHEMA_VERSION}`);
  }
  const gameId = own(trajectory, 'gameId');
  if (typeof gameId !== 'string' || !hasOwn(M2_FORMAL_TRAJECTORY_IDS, gameId)) {
    push('gameId', 'unsupported-game', `gameId must be one of ${M2_FORMAL_PREFERRED_GAMES.join(', ')} (got ${String(gameId)})`);
    return { ok: false, errors };
  }
  if (own(trajectory, 'id') !== M2_FORMAL_TRAJECTORY_IDS[gameId]) {
    push('id', 'invalid-trajectory-id', `id must equal ${M2_FORMAL_TRAJECTORY_IDS[gameId]} for ${gameId}`);
  }
  if (!isNonEmptyString(own(trajectory, 'title'))) push('title', 'missing-title', 'title must be a non-empty string');
  if (!isNonEmptyString(own(trajectory, 'source'))) push('source', 'missing-source', 'source must be a non-empty string');
  if (!isNonEmptyString(own(trajectory, 'timeRange'))) push('timeRange', 'missing-time-range', 'timeRange must be a non-empty string');

  const viewport = own(trajectory, 'viewport');
  if (!isPlainObject(viewport)
    || own(viewport, 'width') !== M2_VIEWPORT.width
    || own(viewport, 'height') !== M2_VIEWPORT.height
    || own(viewport, 'deviceScaleFactor') !== M2_VIEWPORT.deviceScaleFactor) {
    push('viewport', 'invalid-viewport', `viewport must equal ${M2_VIEWPORT.width}x${M2_VIEWPORT.height}@${M2_VIEWPORT.deviceScaleFactor}`);
  }
  if (own(trajectory, 'seed') !== M2_FORMAL_SEED) {
    push('seed', 'invalid-seed', `seed must equal fixed M2 formal seed ${M2_FORMAL_SEED} (got ${String(own(trajectory, 'seed'))})`);
  }
  const seedSpec = own(trajectory, 'seedSpec');
  if (!isPlainObject(seedSpec)
    || own(seedSpec, 'seed') !== M2_FORMAL_SEED
    || own(seedSpec, 'algorithm') !== M2_FORMAL_SEED_ALGORITHM
    || own(seedSpec, 'readbackGlobal') !== M2_FORMAL_SEED_READBACK_GLOBAL
    || own(seedSpec, 'multiplier') !== 1664525
    || own(seedSpec, 'increment') !== 1013904223
    || own(seedSpec, 'modulus') !== 4294967296) {
    push('seedSpec', 'invalid-seed-spec', 'seedSpec must match the fixed M2 LCG seed specification');
  }

  const steps = own(trajectory, 'steps');
  const stepNameSet = new Set();
  const stepOrder = [];
  if (!Array.isArray(steps) || steps.length === 0) {
    push('steps', 'empty-steps', 'steps must be a non-empty array');
  } else {
    try {
      assertValidSteps(gameId, steps);
    } catch (error) {
      push('steps', 'invalid-steps', `trajectories.mjs assertValidSteps rejected steps: ${error && error.message ? error.message : String(error)}`);
    }
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i];
      const sp = `steps[${i}]`;
      if (!isPlainObject(s)) {
        push(sp, 'invalid-step', `${sp} must be a plain object`);
        continue;
      }
      const name = own(s, 'name');
      if (isNonEmptyString(name)) {
        if (stepNameSet.has(name)) push(`${sp}.name`, 'duplicate-step', `duplicate step name ${name}`);
        stepNameSet.add(name);
        stepOrder.push(name);
      }
      for (const key of Object.keys(s)) {
        if (!M2_FORMAL_STEP_KEYS.includes(key)) push(`${sp}.${key}`, 'unexpected-step-key', `undeclared step key ${key}`);
      }
      const action = own(s, 'action');
      if (typeof action !== 'string' || !M2_FORMAL_STEP_ACTIONS.includes(action)) {
        push(`${sp}.action`, 'unsupported-action', `action must be one of ${M2_FORMAL_STEP_ACTIONS.join(', ')} (got ${String(action)})`);
      }
      if (action === 'waitMs') {
        const ms = own(s, 'ms');
        if (!isFiniteNumber(ms) || ms <= 0 || ms > 5000) {
          push(`${sp}.ms`, 'invalid-ms', `waitMs ms must be > 0 and <= 5000 (worker caps at 5000; got ${String(ms)})`);
        }
      }
      if (action === 'mouseMove') {
        const x = own(s, 'x');
        const y = own(s, 'y');
        if (!isFiniteNumber(x) || !isFiniteNumber(y)
          || x < 0 || y < 0 || x > M2_VIEWPORT.width || y > M2_VIEWPORT.height) {
          push(`${sp}.x`, 'invalid-mouse-coords', `mouseMove x/y must lie inside ${M2_VIEWPORT.width}x${M2_VIEWPORT.height} (got ${String(x)},${String(y)})`);
        }
      }
      if (!isNonEmptyString(own(s, 'segment'))) {
        push(`${sp}.segment`, 'missing-segment', `${sp}.segment must be a non-empty segment id`);
      }
    }
  }

  const segments = own(trajectory, 'segments');
  const segmentMap = new Map();
  const segmentStepOrder = [];
  if (!Array.isArray(segments) || segments.length === 0) {
    push('segments', 'empty-segments', 'segments must be a non-empty array');
  } else {
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const sp = `segments[${i}]`;
      if (!isPlainObject(seg)) {
        push(sp, 'invalid-segment', `${sp} must be a plain object`);
        continue;
      }
      const id = own(seg, 'id');
      if (!isNonEmptyString(id)) push(`${sp}.id`, 'missing-id', `${sp}.id must be a non-empty string`);
      else if (segmentMap.has(id)) push(`${sp}.id`, 'duplicate-segment', `duplicate segment id ${id}`);
      else segmentMap.set(id, seg);
      const kind = own(seg, 'kind');
      if (kind !== 'steps' && kind !== 'extended-driver') {
        push(`${sp}.kind`, 'invalid-kind', `${sp}.kind must be 'steps' or 'extended-driver'`);
      }
      if (!isNonEmptyString(own(seg, 'label'))) push(`${sp}.label`, 'missing-label', `${sp}.label must be a non-empty string`);
      if (!isNonEmptyString(own(seg, 'timeRange'))) push(`${sp}.timeRange`, 'missing-time-range', `${sp}.timeRange must be a non-empty string`);
      const names = own(seg, 'stepNames');
      if (!Array.isArray(names) || names.some((n) => !isNonEmptyString(n))) {
        push(`${sp}.stepNames`, 'invalid-step-names', `${sp}.stepNames must be an array of step names`);
      } else {
        if (kind === 'steps' && names.length === 0) push(`${sp}.stepNames`, 'empty-steps-segment', `steps segment ${String(id)} must declare stepNames`);
        if (kind === 'extended-driver' && names.length > 0) push(`${sp}.stepNames`, 'extended-steps-forbidden', `extended-driver segment ${String(id)} must have empty stepNames`);
        if (kind === 'extended-driver' && !isNonEmptyString(own(seg, 'driver'))) {
          push(`${sp}.driver`, 'missing-driver', `extended-driver segment ${String(id)} must declare driver`);
        }
        for (let j = 0; j < names.length; j += 1) {
          if (!stepNameSet.has(names[j])) push(`${sp}.stepNames[${j}]`, 'unknown-step', `segment references unknown step ${String(names[j])}`);
          segmentStepOrder.push(names[j]);
        }
      }
    }
    if (stepOrder.length > 0 && (segmentStepOrder.length !== stepOrder.length
      || segmentStepOrder.some((n, i) => n !== stepOrder[i]))) {
      push('segments', 'segment-steps-mismatch', 'segment stepNames must cover exactly all steps in declared order');
    }
    const stepList = Array.isArray(steps) ? steps : [];
    for (let i = 0; i < stepList.length; i += 1) {
      const s = stepList[i];
      if (!isPlainObject(s)) continue;
      const segId = own(s, 'segment');
      if (isNonEmptyString(segId) && !segmentMap.has(segId)) {
        push(`steps[${i}].segment`, 'unknown-segment', `step segment ${segId} is not declared in segments`);
      }
    }
  }

  const assertions = own(trajectory, 'assertions');
  const ids = new Set();
  const kindsPresent = new Set();
  let seedAssertionCount = 0;
  if (!Array.isArray(assertions) || assertions.length === 0) {
    push('assertions', 'empty-assertions', 'assertions must be a non-empty array');
  } else {
    const probeSet = new Set(getGameProbes(gameId));
    for (let i = 0; i < assertions.length; i += 1) {
      const a = assertions[i];
      validateAssertion(a, `assertions[${i}]`, gameId, stepNameSet, probeSet, push, ids);
      if (isPlainObject(a)) {
        const k = own(a, 'kind');
        if (isNonEmptyString(k)) kindsPresent.add(k);
        if (k === 'seed-readback') seedAssertionCount += 1;
      }
    }
    if (seedAssertionCount !== 1) {
      push('assertions', 'seed-assertion-count', `trajectory must declare exactly one seed-readback assertion (got ${seedAssertionCount})`);
    }
  }

  const travelAssertions = own(trajectory, 'travelAssertions');
  if (!Array.isArray(travelAssertions)) {
    push('travelAssertions', 'invalid-travel-assertions', 'travelAssertions must be an array (empty for games without travel segments)');
  } else {
    for (let i = 0; i < travelAssertions.length; i += 1) {
      validateTravelAssertion(travelAssertions[i], `travelAssertions[${i}]`, segmentMap, push, ids);
      if (isPlainObject(travelAssertions[i]) && isNonEmptyString(own(travelAssertions[i], 'kind'))) {
        kindsPresent.add(own(travelAssertions[i], 'kind'));
      }
    }
  }

  // Every travelAssertionId referenced by a segment must exist; extended
  // segments must carry a travel assertion (clash) and scrollPlans must match.
  const travelIds = new Set(Array.isArray(travelAssertions)
    ? travelAssertions.filter((t) => isPlainObject(t) && isNonEmptyString(own(t, 'id'))).map((t) => own(t, 'id'))
    : []);
  for (const [segId, seg] of segmentMap.entries()) {
    if (own(seg, 'kind') !== 'extended-driver') continue;
    const taId = own(seg, 'travelAssertionId');
    if (!isNonEmptyString(taId) || !travelIds.has(taId)) {
      push(`segments[${segId}].travelAssertionId`, 'missing-travel-assertion', `extended-driver segment ${segId} must reference a declared travelAssertion`);
    }
    const planId = own(seg, 'scrollPlanId');
    const plans = own(trajectory, 'scrollPlans');
    if (planId !== undefined) {
      const plan = isPlainObject(plans) ? own(plans, planId) : undefined;
      if (!isPlainObject(plan)) {
        push(`segments[${segId}].scrollPlanId`, 'missing-scroll-plan', `scrollPlanId ${String(planId)} must exist in trajectory.scrollPlans`);
      }
    }
  }
  const plans = own(trajectory, 'scrollPlans');
  if (plans !== undefined) {
    if (!isPlainObject(plans)) {
      push('scrollPlans', 'invalid-type', 'scrollPlans must be a plain object');
    } else {
      for (const key of Object.keys(plans)) {
        const plan = plans[key];
        const pp = `scrollPlans.${key}`;
        if (!isPlainObject(plan)) {
          push(pp, 'invalid-type', `${pp} must be a plain object`);
          continue;
        }
        if (own(plan, 'id') !== key) push(`${pp}.id`, 'id-mismatch', `${pp}.id must equal object key ${key}`);
        if (own(plan, 'count') !== CLASH_JS_SCROLL_PLAN.count) push(`${pp}.count`, 'invalid-count', `${pp}.count must equal ${CLASH_JS_SCROLL_PLAN.count}`);
        if (own(plan, 'startScrollTop') !== CLASH_JS_SCROLL_PLAN.startScrollTop) push(`${pp}.startScrollTop`, 'invalid-start', `${pp}.startScrollTop must equal ${CLASH_JS_SCROLL_PLAN.startScrollTop}`);
        if (own(plan, 'endScrollTop') !== CLASH_JS_SCROLL_PLAN.endScrollTop) push(`${pp}.endScrollTop`, 'invalid-end', `${pp}.endScrollTop must equal ${CLASH_JS_SCROLL_PLAN.endScrollTop}`);
        if (own(plan, 'tolerancePx') !== M2_FORMAL_JS_SCROLL_TOLERANCE_PX) push(`${pp}.tolerancePx`, 'tolerance-relaxed', `${pp}.tolerancePx must equal ${M2_FORMAL_JS_SCROLL_TOLERANCE_PX}`);
        const expected = own(plan, 'expectedTravelPx');
        if (!isFiniteNumber(expected) || Math.abs(expected - CLASH_JS_SCROLL_PLAN.expectedTravelPx) > 1e-9) {
          push(`${pp}.expectedTravelPx`, 'invalid-expected-travel', `${pp}.expectedTravelPx must equal ${CLASH_JS_SCROLL_PLAN.expectedTravelPx}`);
        }
        const positions = own(plan, 'positions');
        if (!Array.isArray(positions) || positions.length !== CLASH_JS_SCROLL_PLAN.count) {
          push(`${pp}.positions`, 'invalid-positions', `${pp}.positions must be an array of ${CLASH_JS_SCROLL_PLAN.count} numbers`);
        } else {
          let sum = 0;
          let okPos = true;
          for (let i = 0; i < positions.length; i += 1) {
            const v = positions[i];
            if (!isFiniteNumber(v) || Math.abs(v - CLASH_JS_SCROLL_PLAN.positions[i]) > 1e-9) {
              push(`${pp}.positions[${i}]`, 'invalid-position', `${pp}.positions[${i}] diverges from the frozen half-sine table`);
              okPos = false;
              break;
            }
            if (i > 0) sum += Math.abs(v - positions[i - 1]);
          }
          if (okPos && Math.abs(sum - CLASH_JS_SCROLL_PLAN.expectedTravelPx) > 1e-9) {
            push(`${pp}.expectedTravelPx`, 'position-travel-mismatch', `${pp} cumulative position travel ${sum} != expectedTravelPx ${CLASH_JS_SCROLL_PLAN.expectedTravelPx}`);
          }
        }
      }
    }
  }

  // Required §7-grade coverage per game.
  const requiredKinds = M2_FORMAL_REQUIRED_ASSERTION_KINDS[gameId];
  for (const kind of requiredKinds) {
    if (!kindsPresent.has(kind)) {
      push('assertions', 'missing-required-kind', `trajectory for ${gameId} must cover assertion kind ${kind}`);
    }
  }
  if (gameId === 'clash-royale') {
    const travelModes = new Set(Array.isArray(travelAssertions)
      ? travelAssertions.filter((t) => isPlainObject(t)).map((t) => own(t, 'mode'))
      : []);
    if (!travelModes.has('touch')) push('travelAssertions', 'missing-travel-mode', 'clash-royale must declare a touch travel assertion');
    if (!travelModes.has('js-scrollTop')) push('travelAssertions', 'missing-travel-mode', 'clash-royale must declare a js-scrollTop travel assertion');
  }

  return { ok: errors.length === 0, gameId, errors };
}

/**
 * Validate the whole formal suite (both preferred games) with extra cross-
 * checks; throws on any violation, returns a frozen summary on success.
 */
export function assertFormalTrajectorySuite() {
  const stepCounts = {};
  const assertionCounts = {};
  for (const gameId of M2_FORMAL_PREFERRED_GAMES) {
    const traj = getFormalTrajectory(gameId);
    const result = validateFormalTrajectory(traj);
    if (!result.ok) {
      const detail = result.errors.slice(0, 8).map((e) => `${e.path}: ${e.message}`).join('; ');
      throw new Error(`M2 formal trajectory suite self-check failed for ${gameId}: ${detail}`);
    }
    try {
      assertValidSteps(gameId, traj.steps);
    } catch (error) {
      throw new Error(`M2 formal trajectory suite self-check failed for ${gameId}: trajectories.mjs assertValidSteps: ${error && error.message ? error.message : String(error)}`);
    }
    const allowed = new Set(getGameProbes(gameId));
    for (const a of traj.assertions) {
      for (const c of a.probeChecks || []) {
        if (!allowed.has(c.probe)) throw new Error(`M2 formal trajectory suite self-check: ${gameId}/${a.id} uses undeclared probe ${c.probe}`);
      }
    }
    stepCounts[gameId] = traj.steps.length;
    assertionCounts[gameId] = traj.assertions.length + traj.travelAssertions.length;
  }
  return deepFreeze({
    ok: true,
    schemaVersion: M2_FORMAL_TRAJECTORY_SCHEMA_VERSION,
    games: [...M2_FORMAL_PREFERRED_GAMES],
    stepCounts,
    assertionCounts,
    seed: M2_FORMAL_SEED,
    browserVerified: false,
  });
}

// ---------------------------------------------------------------------------
// Consumer adapter (M310/M343 compatible game spec + sidecar contracts)
// ---------------------------------------------------------------------------

const FORMAL_READY_SELECTORS = Object.freeze({
  'clash-royale': '#screen-title',
  boxhead: '#scr-title',
});

const FORMAL_SCREEN_SELECTORS = Object.freeze({
  'clash-royale': Object.freeze(['#screen-title', '#screen-deck', '#screen-battle', '#screen-help', '#loading']),
  boxhead: Object.freeze(['#scr-title', '#scr-play', '#m-help', '#m-settings', '#m-scores', '#m-confirm', '#pause']),
});

/**
 * Build a fresh, deep-frozen game spec in the shape consumed by
 * tools/m2/remote-worker.mjs buildRemotePayload() and M343
 * tools/m2/local-dual-run.mjs validateInjectedSpec()/gameSpecs.
 * @param {string} gameId
 * @returns {object}
 */
export function toConsumerGameSpec(gameId) {
  const traj = getFormalTrajectory(gameId);
  const steps = traj.steps.map((s) => {
    const copy = {};
    for (const key of M2_FORMAL_STEP_KEYS) {
      if (hasOwn(s, key) && own(s, key) !== undefined) copy[key] = own(s, key);
    }
    return copy;
  });
  return cloneFrozen({
    id: gameId,
    entry: GAME_ENTRY[gameId],
    readySelector: FORMAL_READY_SELECTORS[gameId],
    steps,
    probes: getGameProbes(gameId).slice(),
    screenSelectors: FORMAL_SCREEN_SELECTORS[gameId].slice(),
    genericSelectors: [],
  });
}

/**
 * Runner compatibility + adapter descriptors for one formal trajectory.
 * @param {string} gameId
 * @returns {object}
 */
export function getRunnerCompatibility(gameId) {
  const traj = getFormalTrajectory(gameId);
  const actionsUsed = [...new Set(traj.steps.map((s) => s.action))];
  const unsupportedActionsUsed = actionsUsed.filter((a) => !M2_FORMAL_STEP_ACTIONS.includes(a));
  const requiresDomReadbackSteps = [...new Set(traj.assertions
    .filter((a) => a.requiresReadback === true && typeof a.step === 'string')
    .map((a) => a.step))];
  const extendedSegments = traj.segments
    .filter((s) => s.kind === 'extended-driver')
    .map((s) => ({ id: s.id, driver: s.driver, travelAssertionId: s.travelAssertionId, scrollPlanId: s.scrollPlanId || null }));
  return cloneFrozen({
    schemaVersion: 'm2-formal-runner-compatibility/1',
    gameId,
    trajectoryId: traj.id,
    stepsShape: 'tools/m2/trajectories.mjs step object shape (assertValidSteps compatible)',
    supportedActionsUsed: actionsUsed,
    unsupportedActionsUsed,
    directRunnableByM310Worker: unsupportedActionsUsed.length === 0,
    directRunnableByM343OptInArm: unsupportedActionsUsed.length === 0,
    assertionsEvaluatedByWorkers: false,
    requiresSeedInitScript: true,
    requiresSeedReadbackEvaluation: true,
    requiresDomReadbackSteps,
    extendedSegments,
    notes: [
      '现有 M310 remote-worker 与 M343 opt-in-arm 直接执行全部 steps（动作集一致：waitMs/click/hover/pressKey/mouseMove/waitFor），但不会评估 assertions/seed readback/dom readback；runner 需在每步后采集 readback 并调用 evaluateFormalAssertions(gameId, runResult)。',
      'evaluateFormalAssertions 步骤覆盖 fail-closed：runResult.steps 必须把每个声明的轨迹步骤各记录一次且 ok!==false（缺失/重复/ok:false 进入 errors 并使 ok=false），包括没有被断言直接引用的 hover 轨迹与准备步骤。',
      'seed 必须在页加载前以 seedInitScriptSource(M2_FORMAL_SEED) 通过 addInitScript 注入（双臂对称），首步后调用 readSeedReadbackInPage() 并通过 verifySeedReadback() 核对回读。',
      '直接 DOM readback 是必需的：M310 snapshot.mjs 默认 maxChildren=24，body 子节点 clash 43 / boxhead 52，截断树不含 #screen-battle/#pause-modal/#m-help/#m-settings/#m-scores/#m-confirm；boxhead hasModal 的 sheet 尺寸与 4:3 canvas 几何只能由 collectFormalDomReadbackInPage 提供。',
      'clash deck-scroll-touch / deck-scroll-js 为 extended-driver 段（现有 worker 无 touch/scroll 动作），按 travelAssertions + scrollPlans 由扩展驱动执行并交 evaluateTravelAssertion 判定；未执行时不得视为通过。',
      'formal P0 断言结果仅供 P0 行为证据，不测 frameMs/wallToSettled/windowValid，也不替代 M2 正式门性能腿（M344）与 9 游戏 pageErrors 巡检（M349）。',
    ],
  });
}

/**
 * Full adapter bundle for a runner: consumer gameSpec + seed script + readback
 * helper sources/specs + assertions + runner compatibility/notes.
 * @param {string} gameId
 * @returns {object}
 */
export function toFormalConsumerAdapter(gameId) {
  const traj = getFormalTrajectory(gameId);
  return deepFreeze({
    schemaVersion: M2_FORMAL_ADAPTER_SCHEMA_VERSION,
    gameId,
    trajectoryId: traj.id,
    seed: M2_FORMAL_SEED,
    seedInitScript: seedInitScriptSource(M2_FORMAL_SEED),
    seedReadbackGlobal: M2_FORMAL_SEED_READBACK_GLOBAL,
    seedReadbackSpec: cloneData(M2_FORMAL_SEED_SPEC),
    readbackFunctions: {
      readSeedReadbackInPage: String(readSeedReadbackInPage),
      collectFormalDomReadbackInPage: String(collectFormalDomReadbackInPage),
    },
    domReadbackSpec: cloneData(FORMAL_DOM_READBACK_SPECS[gameId]),
    gameSpec: cloneData(toConsumerGameSpec(gameId)),
    assertions: cloneData(traj.assertions),
    travelAssertions: cloneData(traj.travelAssertions),
    scrollPlans: cloneData(traj.scrollPlans),
    runnerCompatibility: cloneData(getRunnerCompatibility(gameId)),
    browserVerification: cloneData(M2_FORMAL_BROWSER_VERIFICATION),
  });
}

// ---------------------------------------------------------------------------
// Assertion evaluator (fail-closed, pure).
// runResult shape:
//   {
//     steps: [{ name, ok?, snapshot?: { probes: {...} }, domReadback?: {...} }],
//     domReadbacks?: { [stepName]: readback },   // alternative carrier
//     seedReadback?: {...},                      // or boot.seedReadback
//     travel?: { [travelAssertionId]: measured },
//     pageErrors?: [],                           // required: empty array
//     pageErrorsBySegment?: { [segmentId]: [] },
//   }
// Step coverage is fail-closed: every declared trajectory step must appear
// exactly once in steps and must not be marked ok=false. Violations (missing,
// duplicate or failed declared steps, malformed step entries) are reported in
// `errors` and force ok:false, which also witnesses declared steps that no
// assertion references directly (e.g. boxhead's 6-point hover track and
// clash hover-card).
// ---------------------------------------------------------------------------

function findStepRecord(stepMap, duplicateSet, name) {
  if (duplicateSet.has(name)) return { error: `duplicate step name ${name} in runResult.steps` };
  const rec = stepMap.get(name);
  if (!rec) return { error: `missing step result ${name}` };
  return { rec };
}

function evaluateProbeChecks(checks, probes, problems) {
  for (const check of checks) {
    const probeData = own(probes, check.probe);
    if (!isPlainObject(probeData)) {
      problems.push(`probe ${check.probe} missing from snapshot.probes`);
      continue;
    }
    const read = readPath(probeData, check.path);
    if (!read.found) {
      problems.push(`missing probe field ${check.probe}.${check.path}`);
      continue;
    }
    if (!evaluateCheckOp(check.op, read.value, check.value)) {
      problems.push(`${check.probe}.${check.path}=${JSON.stringify(read.value)} fails ${check.op} ${JSON.stringify(check.value)}`);
    }
  }
}

function evaluateReadbackChecks(checks, readback, problems) {
  for (const check of checks) {
    const read = readPath(readback, check.path);
    if (!read.found) {
      problems.push(`missing domReadback field ${check.path}`);
      continue;
    }
    if (!evaluateCheckOp(check.op, read.value, check.value)) {
      problems.push(`domReadback.${check.path}=${JSON.stringify(read.value)} fails ${check.op} ${JSON.stringify(check.value)}`);
    }
  }
}

/**
 * Evaluate all declared formal assertions (including travel assertions) for a
 * game against a run result. Unknown game throws; malformed run results and
 * missing/duplicate/failed declared steps fail closed (ok:false, never throws).
 * @param {string} gameId
 * @param {unknown} runResult
 * @returns {object}
 */
export function evaluateFormalAssertions(gameId, runResult) {
  const traj = getFormalTrajectory(gameId);
  const total = traj.assertions.length + traj.travelAssertions.length;
  const structuralErrors = [];
  const rr = isPlainObject(runResult) ? runResult : null;
  if (!rr) structuralErrors.push('runResult must be a plain object');
  const results = [];

  const stepsRaw = rr ? own(rr, 'steps') : undefined;
  let steps = null;
  if (rr) {
    if (!Array.isArray(stepsRaw)) structuralErrors.push('runResult.steps must be an array');
    else steps = stepsRaw;
  }
  const stepMap = new Map();
  const duplicateSet = new Set();
  if (steps) {
    const stepCounts = new Map();
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i];
      if (!isPlainObject(s)) {
        structuralErrors.push(`runResult.steps[${i}] must be a plain object with a string name`);
        continue;
      }
      const name = own(s, 'name');
      if (!isNonEmptyString(name)) {
        structuralErrors.push(`runResult.steps[${i}].name must be a non-empty string`);
        continue;
      }
      if (stepMap.has(name)) duplicateSet.add(name);
      else stepMap.set(name, s);
      stepCounts.set(name, (stepCounts.get(name) || 0) + 1);
    }
    for (const [name, count] of stepCounts) {
      if (count > 1) {
        structuralErrors.push(`duplicate step result ${name} in runResult.steps (${count} entries; expected exactly one)`);
      }
    }
    for (const declared of traj.steps) {
      const count = stepCounts.get(declared.name) || 0;
      if (count === 0) {
        structuralErrors.push(`missing step result ${declared.name} (declared trajectory step was not executed)`);
      } else if (own(stepMap.get(declared.name), 'ok') === false) {
        structuralErrors.push(`step ${declared.name} failed (ok=false)`);
      }
    }
  }

  if (!rr) {
    for (const a of traj.assertions) {
      results.push({ id: a.id, kind: a.kind, step: a.step ?? null, ok: false, problems: ['malformed runResult: expected a plain object'] });
    }
    for (const ta of traj.travelAssertions) {
      results.push({ id: ta.id, kind: 'travel-ratio', step: ta.segment ?? null, ok: false, problems: ['malformed runResult: expected a plain object'] });
    }
    return deepFreeze({
      schemaVersion: M2_FORMAL_EVALUATION_SCHEMA_VERSION,
      ok: false,
      gameId,
      trajectoryId: traj.id,
      total,
      passed: 0,
      failed: total,
      assertions: results,
      errors: structuralErrors,
    });
  }

  for (const a of traj.assertions) {
    const problems = [];
    if (a.kind === 'seed-readback') {
      let actual = own(rr, 'seedReadback');
      if (actual === undefined) {
        const boot = own(rr, 'boot');
        if (isPlainObject(boot)) actual = own(boot, 'seedReadback');
      }
      if (actual === undefined) {
        problems.push('missing seedReadback (seed readback is required; unknown never passes)');
      } else {
        const verified = verifySeedReadback(actual, expectedSeedReadback(a.seedValue));
        problems.push(...verified.problems);
      }
    } else if (a.kind === 'page-errors-zero') {
      const pe = own(rr, 'pageErrors');
      if (!Array.isArray(pe)) {
        problems.push('missing pageErrors array (unknown never treated as zero)');
      } else if (pe.length > 0) {
        problems.push(`pageErrors has ${pe.length} entries (must be 0)`);
      }
      const bySeg = own(rr, 'pageErrorsBySegment');
      if (bySeg !== undefined) {
        if (!isPlainObject(bySeg)) {
          problems.push('pageErrorsBySegment must be a plain object when provided');
        } else {
          for (const segId of Object.keys(bySeg)) {
            const arr = bySeg[segId];
            if (!Array.isArray(arr)) problems.push(`pageErrorsBySegment.${segId} must be an array`);
            else if (arr.length > 0) problems.push(`pageErrorsBySegment.${segId} has ${arr.length} entries (must be 0)`);
          }
        }
      }
      const totalErrors = own(rr, 'pageErrorsTotal');
      if (totalErrors !== undefined && (!isNonNegativeInteger(totalErrors) || totalErrors !== 0)) {
        problems.push(`pageErrorsTotal=${String(totalErrors)} must be 0`);
      }
    } else {
      const found = findStepRecord(stepMap, duplicateSet, a.step);
      if (found.error) {
        problems.push(found.error);
      } else {
        const rec = found.rec;
        if (own(rec, 'ok') === false) problems.push(`step ${a.step} failed (ok=false)`);
        const snapshot = own(rec, 'snapshot');
        const probes = isPlainObject(snapshot) ? own(snapshot, 'probes') : undefined;
        if (!isPlainObject(probes)) {
          problems.push(`step ${a.step} missing snapshot.probes`);
        } else {
          evaluateProbeChecks(a.probeChecks || [], probes, problems);
        }
        if (a.requiresReadback === true) {
          let readback = own(rec, 'domReadback');
          if (readback === undefined) {
            const map = own(rr, 'domReadbacks');
            if (isPlainObject(map)) readback = own(map, a.step);
          }
          if (!isPlainObject(readback)) {
            problems.push(`step ${a.step} missing domReadback (direct DOM readback required)`);
          } else {
            evaluateReadbackChecks(a.readbackChecks || [], readback, problems);
          }
        }
      }
    }
    results.push({
      id: a.id,
      kind: a.kind,
      step: a.step ?? null,
      ok: problems.length === 0,
      problems,
    });
  }

  for (const ta of traj.travelAssertions) {
    const problems = [];
    const travelMap = own(rr, 'travel');
    let measured;
    if (isPlainObject(travelMap)) measured = own(travelMap, ta.id);
    if (measured === undefined) {
      problems.push(`missing travel measurement for ${ta.id} (travel evidence required)${isPlainObject(travelMap) ? '' : '; runResult.travel must be a map'}`);
      results.push({ id: ta.id, kind: 'travel-ratio', step: ta.segment ?? null, ok: false, problems });
    } else {
      const res = evaluateTravelAssertion(ta, measured);
      const detail = { ...res };
      delete detail.ok;
      delete detail.id;
      delete detail.mode;
      delete detail.problems;
      results.push({
        id: ta.id,
        kind: 'travel-ratio',
        step: ta.segment ?? null,
        mode: ta.mode,
        ok: res.ok === true,
        problems: res.problems,
        details: detail,
      });
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = total - passed;
  return deepFreeze({
    schemaVersion: M2_FORMAL_EVALUATION_SCHEMA_VERSION,
    ok: structuralErrors.length === 0 && failed === 0,
    gameId,
    trajectoryId: traj.id,
    total,
    passed,
    failed,
    assertions: results,
    errors: structuralErrors,
  });
}

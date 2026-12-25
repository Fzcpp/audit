#!/usr/bin/env node
// M335 official golden capture from the ORIGINAL clash-royale game page.
//
// docs/06 §2.1/§2.4 (M253/M335): the M1 formal vsChrome gate requires an
// OFFICIAL golden — capture by the original Chrome (same machine: Windows
// Chrome 159 + AMD D3D11) rendering the ORIGINAL game source/build, frozen or
// settled at a deterministic phase — with screenshot + DOM boxes/textRects +
// sha256 hashes + environment manifest. The existing
// tools/m1/visual-evidence-capture.mjs `dom-mirror` golden is a runner-authored
// synthetic DOM mirror of the mountIR preset scene and is explicitly NOT an
// official golden.
//
// This tool drives the original built game (games/clash-royale/site: game.html
// + demo/game.js + ui/game.css + assets) in this machine's Chrome via
// Playwright and captures two real original screens at viewport 390x844, DPR 1
// and DPR 2:
//   - battle: original battle screen (#screen-battle) — Three.js WebGL2 arena
//     (#stage) in battle camera + DOM HUD frozen at phase=normal, paused,
//     timeLeft=105s ("1:45"), elixir=[8,5], crowns=[2,1] (player 2 / enemy 1),
//     selected=-1; 4 hand cards + next card from a seeded shuffle.
//   - deck: original deck editor screen (#screen-deck) — 8 deck slots +
//     22-card collection (default 均衡推进 deck = DEFAULT_DECK) over the 3D
//     menu arena backdrop frozen at virtual frame 6.
//
// Determinism protocol (no audit engine involved — pixels come ONLY from the
// original game's DOM/Canvas):
//   - page.addInitScript replaces Math.random with a fixed LCG seeded
//     1592594996 (docs/06 §2.1 default seed) before any game script runs;
//   - it also virtualizes performance.now() (starts at 0) and queues
//     requestAnimationFrame callbacks so frames are advanced explicitly at a
//     fixed 1000/60 ms step; the game's own rAF loop (src/main.ts frame())
//     therefore computes an exact deterministic dt;
//   - a freeze stylesheet (animation/transition: none) is injected as an init
//     script BEFORE first paint (so CSS transitions such as the elixir-bar
//     segment transition never start and cannot race the capture);
//   - Chrome is launched with deterministic compositor flags
//     (DETERMINISTIC_COMPOSITOR_FLAGS: run-all-compositor-stages-before-draw,
//     no new-content timeout, no threaded animation/scroll, no checker
//     imaging) so cross-launch screenshots are byte-reproducible on the same
//     GPU/env (verified by repeated captures; without them DOM blur/clip AA
//     and DPR2 canvas compositing showed rare ±1 variants);
//   - primeN fixed frames run, then an in-page freeze script injects the
//     frozen state into window.__game (the game itself exposes window.__game),
//     snaps the battle camera, resets riverTime, hides transient overlays and
//     ensures the freeze stylesheet exists, advances a fixed number of
//     post-freeze frames so updateHud() paints the frozen HUD, then stops the
//     rAF queue;
//   - DOM metadata is measured live from the original page: element boxes
//     (getBoundingClientRect) and per-text-node tight glyph rects
//     (Range.getClientRects, per-line) with computed font/baseline (canvas
//     fontBoundingBoxAscent) and overflow-ancestor clip rects; fully clipped
//     text is listed in clippedTextBoxes and excluded from visible textRects;
//   - screenshots are PNG at deviceScaleFactor dpr (390x844 / 780x1688);
//     PNG IHDR dims + CRC are verified, sha256 recorded.
//
// Output corpus (default gitignored audit/out/m335-official-golden/; refuses
// committed reports/ unless --allow-reports-write):
//   manifest.json           volatile run metadata (capturedAt, generator,
//                           slot/cleanup, formal env check, corpusHash, files)
//   hashes.json             deterministic sha256 map + corpusHash over content
//   corpus.json             deterministic scene mapping/differences + seed
//   environment.json        formal env manifest (validated by
//                           formal-env-manifest.mjs)
//   <scene>/dpr<d>/golden.png
//   <scene>/dpr<d>/metadata.json   frozen state readback + boxes + textBoxes
//   M335-OFFICIAL-GOLDEN.md human summary
// Binary corpus is gitignored (audit/.gitignore out/) per repo convention:
// committed golden corpora in the sibling typora repo are JSON-only; audit
// keeps browser captures under out/<mission>/ (M264/M297/M307/M312/M318...).
//
// Browser discipline (docs/10 §3.2): holds exactly ONE .team/slots slot
// (atomic 'wx' create of slot-audit-m335-official-golden-<pid>.lock, rename
// release after pid/task verification), NEVER creates or holds
// .team/chrome.lock, launches ONE Chrome instance for the whole run, closes
// it in finally and checks no residual chrome.exe remains. This is a
// deterministic reference capture, not a formal timing window:
// windowValid=false, exclusiveWindow=false, chromeLockHeld=false.
//
// Fail-closed: non-formal environment (not win32 / Chrome major != 159 / GPU
// not AMD+D3D11), broken images, badge HTTP >= 400, page errors, clock not
// virtualized, DPR/viewport readback mismatch, frozen HUD readback mismatch,
// PNG dimension mismatch, or corpus self-verification failure all exit 1 and
// the corpus is labelled nonformal-reference instead of official-golden.
//
// Usage:
//   node tools/m1/official-golden-capture.mjs [--out-dir out/m335-official-golden]
//     [--game-dir <games/clash-royale>] [--site-dir <built site>] [--chrome <exe>]
//     [--seed 1592594996] [--scenes battle,deck] [--lock-poll-ms 5000]
//     [--lock-max-wait-ms 900000] [--allow-reports-write]
//   node tools/m1/official-golden-capture.mjs --verify <corpus-dir>
//     (pure Node corpus hash/structure verification; no slot, no browser)
//   node tools/m1/official-golden-capture.mjs --help

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { M1_GOLDEN_PROVENANCE } from './visual-evidence-adapter.mjs';
import { validateM1FormalEnvManifest } from './formal-env-manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
export const DEFAULT_OUT_DIR = path.join(AUDIT_DIR, 'out', 'm335-official-golden');

export const OFFICIAL_GOLDEN_SCHEMA_VERSION = 'audit-m1-official-golden-corpus/1';
export const OFFICIAL_GOLDEN_CAPTURE_SCHEMA_VERSION = 'audit-m1-official-golden-capture/1';
export const OFFICIAL_GOLDEN_KIND = 'official-golden';
export const OFFICIAL_GOLDEN_NONFORMAL_KIND = 'nonformal-reference';
export const OFFICIAL_GOLDEN_PROVENANCE = M1_GOLDEN_PROVENANCE;
export const OFFICIAL_GOLDEN_VIEWPORT = Object.freeze({ width: 390, height: 844 });
export const OFFICIAL_GOLDEN_DPRS = Object.freeze([1, 2]);
export const OFFICIAL_GOLDEN_SCENES = Object.freeze(['battle', 'deck']);
export const OFFICIAL_GOLDEN_DEFAULT_SEED = 1592594996;
export const FRAME_MS = 1000 / 60;
export const GAME_ID = 'clash-royale';
export const SLOT_OWNER = 'audit-m335-official-golden';
export const SLOT_TASK = 'M335-official-golden-capture';
export const MAX_ACTIVE_SLOTS = 2;
export const FONT_PROBE_FAMILIES = Object.freeze([
  'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', 'HarmonyOS Sans SC',
  'Noto Sans SC', 'Segoe UI', 'Bahnschrift', 'DIN Alternate', 'Roboto Condensed',
  'Arial Narrow', 'Arial Black', 'Consolas', 'Courier New',
]);

export const OFFICIAL_GOLDEN_SOURCE = 'official Chrome rendering the ORIGINAL built clash-royale game page (site: game.html + demo/game.js + ui/game.css + assets) at viewport 390x844 DPR1+DPR2 with seeded Math.random (1592594996), deterministic virtual rAF clock, explicit window.__game frozen state injection, init-time CSS animation/transition freeze and deterministic compositor flags (run-all-compositor-stages-before-draw, disable-new-content-rendering-timeout, disable-threaded-animation, disable-threaded-scrolling, disable-checker-imaging); output pixels come only from the original game DOM/Canvas (Three.js WebGL2 arena + DOM HUD/deck), not from the audit engine, not from typora, and NOT the mountIR synthetic preset scene (see corpus.json scenes[].mapping/differences)';

// Frozen battle HUD values: mirror the mountIR preset scene's key HUD slot
// values (hud.timer '1:45', hud.elixirValue '8', leftCrowns '2', rightCrowns
// '1') through the original game's own public state (window.__game). All
// writes are explicit, recorded in corpus.json and verified by readback.
export const FROZEN_BATTLE_HUD = Object.freeze({
  phase: 'normal',
  paused: true,
  time: 0,
  countdown: 0,
  timeLeft: 105,
  elixir: Object.freeze([8, 5]),
  crowns: Object.freeze([2, 1]),
  lastRate: 1,
  selected: -1,
});

export const BATTLE_PRIME_FRAMES = 2;
export const BATTLE_POST_FREEZE_FRAMES = 3;
export const DECK_PRIME_FRAMES = 6;
export const DECK_POST_FREEZE_FRAMES = 0;

const HIDDEN_OVERLAY_IDS = Object.freeze(['loading', 'notice', 'toast', 'countdown', 'pause-modal']);
const FREEZE_CSS_TEXT = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
// Deterministic compositor flags (M335 cross-launch reproducibility): without
// them, repeated captures on the same machine/env showed rare ±1 variants
// (DPR1 DOM blur/clip AA in the elixir/clock regions, DPR2 composited canvas
// scaling ±1 across the whole canvas). With these flags + init-time freeze CSS
// repeated launches were byte-identical (battle DPR1 12/12, DPR2 15/15).
export const DETERMINISTIC_COMPOSITOR_FLAGS = Object.freeze([
  '--run-all-compositor-stages-before-draw',
  '--disable-new-content-rendering-timeout',
  '--disable-threaded-animation',
  '--disable-threaded-scrolling',
  '--disable-checker-imaging',
]);

export function formatHudTimer(timeLeft) {
  if (!isFiniteNumber(timeLeft)) throw new TypeError(`formatHudTimer: timeLeft must be a finite number (got ${String(timeLeft)})`);
  const time = Math.max(0, Math.ceil(timeLeft));
  return `${Math.floor(time / 60)}:${String(time % 60).padStart(2, '0')}`;
}

function expectedBattleElixirSegments(elixir) {
  const out = [];
  for (let i = 0; i < 10; i += 1) {
    const p = Math.max(0, Math.min(1, elixir - i));
    out.push(Math.round(p * 10000) / 10000);
  }
  return out;
}

const BATTLE_FROZEN_STATE_DESC = Object.freeze({
  source: 'original game battle screen (#screen-battle) over Three.js WebGL2 arena (#stage, battle camera)',
  stateWrites: Object.freeze({
    phase: FROZEN_BATTLE_HUD.phase,
    paused: FROZEN_BATTLE_HUD.paused,
    time: FROZEN_BATTLE_HUD.time,
    countdown: FROZEN_BATTLE_HUD.countdown,
    timeLeft: FROZEN_BATTLE_HUD.timeLeft,
    elixir: Object.freeze([...FROZEN_BATTLE_HUD.elixir]),
    crowns: Object.freeze([...FROZEN_BATTLE_HUD.crowns]),
    lastRate: FROZEN_BATTLE_HUD.lastRate,
    selected: FROZEN_BATTLE_HUD.selected,
  }),
  arenaWrites: Object.freeze({
    setBattleCamera: true,
    riverTime: 0,
    updateArgs: Object.freeze([0, FROZEN_BATTLE_HUD.time, false]),
    render: true,
  }),
  domWrites: Object.freeze({ hiddenIds: HIDDEN_OVERLAY_IDS, freezeCss: true }),
});

const DECK_FROZEN_STATE_DESC = Object.freeze({
  source: 'original game deck editor screen (#screen-deck) over Three.js WebGL2 menu arena backdrop (#stage) frozen at deterministic virtual frame',
  stateWrites: Object.freeze({
    screen: 'deck',
    deck: 'DEFAULT_DECK (均衡推进 preset: knight, archers, skeletons, fireball, giant, musketeer, goblins, arrows)',
    collectionCount: 22,
    presetButtons: 5,
    menuTimeFrames: DECK_PRIME_FRAMES,
  }),
  arenaWrites: Object.freeze({ menuCameraDrift: true, primeFrames: DECK_PRIME_FRAMES }),
  domWrites: Object.freeze({ hiddenIds: HIDDEN_OVERLAY_IDS, freezeCss: true, scrollTop: 0 }),
});

export const SCENE_SPECS = Object.freeze({
  battle: Object.freeze({
    id: 'battle',
    urlPath: '/game.html?battle=1&nopause=1',
    rootSelector: '#screen-battle',
    primeFrames: BATTLE_PRIME_FRAMES,
    postFreezeFrames: BATTLE_POST_FREEZE_FRAMES,
    frozenState: BATTLE_FROZEN_STATE_DESC,
    mapping: Object.freeze({
      presetEquivalent: 'no single original screen equals the mountIR synthetic hybrid preset (22 deck card tiles + battleHud shell with 5 hand cards); closest original screen for the HUD half is the ORIGINAL BATTLE screen HUD over the real 3D arena, closest for the 22-card list is the ORIGINAL DECK screen (scene "deck")',
      presetTimer: 'hud.timer = "1:45" ↔ original #timer "1:45" (timeLeft 105s, phase normal, rate ×1)',
      presetElixir: 'hud.elixirValue = "8" ↔ original #elixir-count "8"; preset hud.elixirProgress 0.75 (continuous) vs original #elixir-bar 10 discrete segments with --p = clamp(elixir - i) → 8 full / 2 empty (≈0.80)',
      presetCrowns: 'preset leftCrowns "2" / rightCrowns "1" ↔ original crowns[0]=player=2 (right, blue) / crowns[1]=enemy=1 (left, red): counts match, left/right sides are mirrored (original enemy left / player right)',
      presetHand: 'preset 5 handCard slots (synthetic static cost/level) ↔ original 4 hand cards + 1 next card (5 cards total) drawn from a seeded shuffle of the 8-card DEFAULT_DECK (deterministic ids recorded in metadata.frozenState.hud)',
      injected: Object.freeze([
        'window.__game.phase="normal", paused=true, time=0, countdown=0, timeLeft=105, elixir=[8,5], crowns=[2,1], lastRate=1, selected=-1',
        'arena.setBattleCamera(true); arena.riverTime=0; arena.update(0,0,false); arena.render()',
        'hide #loading/#notice/#toast/#countdown/#pause-modal; freeze CSS (animation/transition none) injected at init BEFORE first paint and ensured at freeze; cancel running Web Animations',
        'fixed virtual rAF frames: 2 countdown frames before freeze + 3 frozen frames after freeze (1000/60 ms each), then stop the rAF queue',
        'deterministic compositor Chrome flags: --run-all-compositor-stages-before-draw --disable-new-content-rendering-timeout --disable-threaded-animation --disable-threaded-scrolling --disable-checker-imaging',
      ]),
      differences: Object.freeze([
        'NOT the mountIR preset scene: original battle screen paints a Three.js WebGL2 3D arena (#stage, antialias + bloom post-processing + shadow map) + DOM HUD; mountIR paints vector instances + glyph atlas canvas',
        'no 22-card deck list on the original battle screen; the 22-card collection lives on the separate original deck screen (captured as scene "deck")',
        'text is original DOM text using CSS font stacks (--font-ui Microsoft YaHei UI..., --font-display/--font-num Bahnschrift...), not Consolas bold atlas glyph quads; textRects/boxes are original DOM geometry, not mountIR expected-boxes ids (card-N:..., hud:...)',
        'preset elixirProgress is a single continuous 0..1 fill (0.75); original elixir is 10 discrete DOM segments (at 8: eight full, two empty)',
        'crown pills mirrored: original left=enemy(red, 1 filled)/right=player(blue, 2 filled); preset left blue-ish pill=2/right red-ish pill=1',
        'original frozen state has no selected hand card (selected=-1, no deploy overlay/ghost); preset marks hand-0 selected',
        'original high-quality renderer caps canvas pixelRatio at min(dpr, 1.75) (DPR2 backing 682x1477: 390*1.75=682.5 floored by the canvas width setter, 844*1.75=1477), not 2.0; preset/mountIR uses renderScale=2',
      ]),
    }),
    expectedReadback: Object.freeze({
      'frozenState.game.phase': 'normal',
      'frozenState.game.paused': true,
      'frozenState.game.time': 0,
      'frozenState.game.countdown': 0,
      'frozenState.game.timeLeft': 105,
      'frozenState.game.elixir': Object.freeze([8, 5]),
      'frozenState.game.crowns': Object.freeze([2, 1]),
      'frozenState.game.selected': -1,
      'frozenState.hud.phase': 'normal',
      'frozenState.hud.timeLeft': 105,
      'frozenState.hud.elixir': Object.freeze([8, 5]),
      'frozenState.hud.crowns': Object.freeze([2, 1]),
      'frozenState.hud.elixirRate': 1,
      'frozenState.hud.hand.length': 4,
      'frozenState.domReadback.activeScreens': Object.freeze(['screen-battle']),
      'frozenState.domReadback.timerText': formatHudTimer(FROZEN_BATTLE_HUD.timeLeft),
      'frozenState.domReadback.phaseLabel': '常规时间',
      'frozenState.domReadback.elixirRateText': '×1',
      'frozenState.domReadback.elixirCountText': '8',
      'frozenState.domReadback.elixirSegments': Object.freeze(expectedBattleElixirSegments(FROZEN_BATTLE_HUD.elixir[0])),
      'frozenState.domReadback.enemyCrownsFilled': 1,
      'frozenState.domReadback.playerCrownsFilled': 2,
      'frozenState.domReadback.handCardCount': 4,
      'frozenState.domReadback.deployHintHidden': true,
      'frozenState.domReadback.countdownHidden': true,
      'frozenState.domReadback.noticeHidden': true,
      'frozenState.domReadback.loadingHidden': true,
      'frozenState.domReadback.pauseModalHidden': true,
      'frozenState.runtimeStopped': true,
      'frozenState.framesAdvanced': BATTLE_PRIME_FRAMES + BATTLE_POST_FREEZE_FRAMES,
      'freezeCssApplied': true,
    }),
  }),
  deck: Object.freeze({
    id: 'deck',
    urlPath: '/game.html?deck&nopause=1',
    rootSelector: '#screen-deck',
    primeFrames: DECK_PRIME_FRAMES,
    postFreezeFrames: DECK_POST_FREEZE_FRAMES,
    frozenState: DECK_FROZEN_STATE_DESC,
    mapping: Object.freeze({
      presetEquivalent: 'closest original screen for the 22-card deck list half of the mountIR preset (22 card tiles with progress/level/selected semantic slots) is the ORIGINAL DECK screen (#screen-deck: 8 deck slots + 22-card collection as DOM buttons) over the frozen 3D menu arena',
      presetDeck: 'preset 22 card tiles in 3-column scissor grid [12,92,366,520] ↔ original 8 deck slots + 22 collection cards (30 DOM cards; icons/rarity/name/cost, static level "1", no progress bar, no selected ring, no scissor scroll)',
      presetValues: 'preset level/progress/selected slots (e.g. card-2 level "14", progress 0.92) have no DOM counterpart on the original deck screen; the original screen is left at its real default state (default 均衡推进 deck, avg cost 3.1, collection count 22)',
      injected: Object.freeze([
        'seeded Math.random (1592594996) + virtual rAF clock (performance.now starts at 0); 6 fixed 1000/60 ms menu frames then stop the rAF queue → deterministic 3D menu backdrop',
        'hide #loading/#notice/#toast/#countdown/#pause-modal; freeze CSS (animation/transition none) injected at init BEFORE first paint and ensured at freeze; cancel running Web Animations; #screen-deck scrollTop=0',
        'deterministic compositor Chrome flags: --run-all-compositor-stages-before-draw --disable-new-content-rendering-timeout --disable-threaded-animation --disable-threaded-scrolling --disable-checker-imaging',
      ]),
      differences: Object.freeze([
        'original deck screen is a DOM layout (responsive grid + detail panel + presets + difficulty + battle bar) inside an internally scrollable #screen-deck panel; 390x844 clips content below the fold (recorded in clippedTextBoxes, not visible textRects)',
        'original deck cards are DOM buttons with PNG icons; mountIR preset cards are canvas vector rects/gradients/rings in a scissor-scrolled 3-column list',
        'original has no per-card progress/level/selected slots on the deck screen (level text is static "1", rarity text present, no progress bar, no selected ring)',
        '3D backdrop is the real Three.js menu camera scene (seeded idle demo units, river/foam/torch/motes animation) frozen at deterministic virtual frame 6, not a flat vector backdrop',
        'text is original DOM text (--font-ui/--font-display/--font-num CSS stacks), not Consolas bold atlas glyph quads',
      ]),
    }),
    expectedReadback: Object.freeze({
      'frozenState.game.phase': 'menu',
      'frozenState.game.menuTime': Math.round(((DECK_PRIME_FRAMES * FRAME_MS) / 1000) * 10000) / 10000,
      'frozenState.domReadback.activeScreens': Object.freeze(['screen-deck']),
      'frozenState.domReadback.deckSlotCount': 8,
      'frozenState.domReadback.collectionCardCount': 22,
      'frozenState.domReadback.presetButtonCount': 5,
      'frozenState.domReadback.deckCountText': '8/8',
      'frozenState.domReadback.collectionCountText': '22',
      'frozenState.domReadback.avgCostText': '3.1',
      'frozenState.domReadback.deckScreenScrollTop': 0,
      'frozenState.domReadback.loadingHidden': true,
      'frozenState.domReadback.countdownHidden': true,
      'frozenState.domReadback.pauseModalHidden': true,
      'frozenState.runtimeStopped': true,
      'frozenState.framesAdvanced': DECK_PRIME_FRAMES + DECK_POST_FREEZE_FRAMES,
      'freezeCssApplied': true,
    }),
  }),
});

// --------------------------------------------------------------- basic safe helpers

const UNREADABLE = Symbol('m335-unreadable');
const UNSAFE_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const HEX64 = /^[0-9a-f]{64}$/;

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return UNREADABLE;
  }
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonNegNumber(v) {
  return isFiniteNumber(v) && v >= 0;
}

function isNonNegInt(v) {
  return isFiniteNumber(v) && Number.isInteger(v) && v >= 0;
}

function isPositiveInt(v) {
  return isFiniteNumber(v) && Number.isInteger(v) && v > 0;
}

function isHex64(v) {
  return typeof v === 'string' && HEX64.test(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function round4(v) {
  return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v;
}

function deepClonePlain(value) {
  if (Array.isArray(value)) return value.map(deepClonePlain);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      const v = safeGet(value, key);
      if (v === UNREADABLE) throw new TypeError(`deepClonePlain: unreadable field ${key}`);
      out[key] = deepClonePlain(v);
    }
    return out;
  }
  return value;
}

function getPathValue(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted).split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (/^\d+$/.test(part)) { cur = cur[Number(part)]; continue; }
      if (!hasOwn(cur, part)) return undefined;
      cur = safeGet(cur, part);
      if (cur === UNREADABLE) return undefined;
      continue;
    }
    if (!hasOwn(cur, part)) return undefined;
    cur = safeGet(cur, part);
    if (cur === UNREADABLE) return undefined;
  }
  return cur;
}

function deepEqualJson(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqualJson(a[i], b[i])) return false;
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!hasOwn(b, k)) return false;
      if (!deepEqualJson(safeGet(a, k), safeGet(b, k))) return false;
    }
    return true;
  }
  return false;
}

export function compareExpectedReadback(metadata, expected) {
  const mismatches = [];
  if (!isPlainObject(expected)) return ['expectedReadback must be a plain object'];
  for (const dotted of Object.keys(expected)) {
    const want = safeGet(expected, dotted);
    const got = getPathValue(metadata, dotted);
    if (!deepEqualJson(got, want)) {
      mismatches.push(`${dotted}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    }
  }
  return mismatches;
}

// --------------------------------------------------------------- hashing / PNG

export function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return createHash('sha256').update(buf).digest('hex');
}

// Standard CRC-32 (IEEE 802.3, poly 0xedb88320) used to validate PNG IHDR.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  if (!(typeof buffer === 'string' || Buffer.isBuffer(buffer) || buffer instanceof Uint8Array)) {
    throw new TypeError('crc32: buffer must be Buffer/Uint8Array/string');
  }
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Parse + validate PNG signature and IHDR (width/height/bit depth/color type/
// CRC). Throws on malformed input; no external dependency.
export function computePngDimensions(buffer) {
  if (!(Buffer.isBuffer(buffer) || buffer instanceof Uint8Array)) {
    throw new TypeError('computePngDimensions: buffer must be Buffer/Uint8Array');
  }
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 33) throw new Error(`PNG too short (${buf.length} bytes)`);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig)) throw new Error('invalid PNG signature');
  const length = buf.readUInt32BE(8);
  const type = buf.subarray(12, 16).toString('ascii');
  if (length !== 13 || type !== 'IHDR') throw new Error(`invalid PNG IHDR chunk (length=${length}, type=${type})`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filter = buf[27];
  const interlace = buf[28];
  if (!(width > 0 && height > 0 && width <= 0x7fffffff && height <= 0x7fffffff)) {
    throw new Error(`invalid PNG dimensions ${width}x${height}`);
  }
  if (![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error(`invalid PNG bit depth ${bitDepth}`);
  if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error(`invalid PNG color type ${colorType}`);
  if (compression !== 0 || filter !== 0 || interlace !== 0) throw new Error('unsupported PNG IHDR compression/filter/interlace');
  const expectedCrc = buf.readUInt32BE(29);
  const actualCrc = crc32(buf.subarray(12, 29));
  if (expectedCrc !== actualCrc) throw new Error(`PNG IHDR CRC mismatch (stored=${expectedCrc}, computed=${actualCrc})`);
  return { width, height, bitDepth, colorType, crcOk: true };
}

// --------------------------------------------------------------- corpus hashing

export function normalizeCorpusRelPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new TypeError(`corpus path must be a non-empty string (got ${typeof relPath})`);
  }
  if (relPath.includes('\\')) throw new Error(`corpus path must use forward slashes: ${JSON.stringify(relPath)}`);
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) throw new Error(`corpus path must be relative: ${JSON.stringify(relPath)}`);
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') throw new Error(`corpus path has invalid segment: ${JSON.stringify(relPath)}`);
    if (UNSAFE_PATH_SEGMENTS.has(seg)) throw new Error(`corpus path has unsafe segment ${JSON.stringify(seg)}: ${JSON.stringify(relPath)}`);
  }
  return relPath;
}

// entries: [{ path, data }] (data: string | Buffer | Uint8Array). Duplicate
// paths, traversal paths, unsafe segments and unreadable getters are rejected
// (fail-closed); the listing is sorted so entry order cannot change corpusHash.
export function buildContentHashes(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new TypeError('buildContentHashes: entries must be a non-empty array');
  }
  const collected = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isPlainObject(entry)) throw new TypeError(`buildContentHashes: entries[${i}] must be an object`);
    const rawPath = hasOwn(entry, 'path') ? safeGet(entry, 'path') : UNREADABLE;
    if (rawPath === UNREADABLE) throw new TypeError(`buildContentHashes: entries[${i}].path unreadable`);
    const rel = normalizeCorpusRelPath(rawPath);
    if (collected.has(rel)) throw new Error(`buildContentHashes: duplicate corpus path ${JSON.stringify(rel)}`);
    const rawData = hasOwn(entry, 'data') ? safeGet(entry, 'data') : UNREADABLE;
    if (rawData === UNREADABLE) throw new TypeError(`buildContentHashes: entries[${i}].data unreadable`);
    let buf;
    if (typeof rawData === 'string') buf = Buffer.from(rawData, 'utf8');
    else if (Buffer.isBuffer(rawData)) buf = rawData;
    else if (rawData instanceof Uint8Array) buf = Buffer.from(rawData);
    else throw new TypeError(`buildContentHashes: entries[${i}].data must be string/Buffer/Uint8Array`);
    collected.set(rel, { sha256: sha256Hex(buf), bytes: buf.byteLength });
  }
  const sortedPaths = [...collected.keys()].sort();
  const files = {};
  for (const rel of sortedPaths) files[rel] = collected.get(rel);
  const listing = sortedPaths.map((rel) => `${files[rel].sha256}  ${rel}\n`).join('');
  return {
    algorithm: 'sha256',
    listing: 'sorted "<sha256>  <relativePath>\\n" lines over content files',
    files,
    corpusHash: sha256Hex(Buffer.from(listing, 'utf8')),
  };
}

export function computeCorpusHashFromFiles(files) {
  if (!isPlainObject(files)) throw new TypeError('computeCorpusHashFromFiles: files must be a plain object');
  const rels = Object.keys(files).sort();
  const lines = [];
  for (const rel of rels) {
    const entry = files[rel];
    const sha = isPlainObject(entry) ? safeGet(entry, 'sha256') : UNREADABLE;
    if (!isHex64(sha)) throw new Error(`computeCorpusHashFromFiles: invalid sha256 for ${JSON.stringify(rel)}`);
    lines.push(`${sha}  ${normalizeCorpusRelPath(rel)}\n`);
  }
  return sha256Hex(Buffer.from(lines.join(''), 'utf8'));
}

// --------------------------------------------------------------- slot lock helpers

export function slotLockBody({ pid, owner = SLOT_OWNER, task = SLOT_TASK, start } = {}) {
  if (!isPositiveInt(pid)) throw new TypeError('slotLockBody: pid must be a positive integer');
  if (!isNonEmptyString(owner) || !isNonEmptyString(task)) throw new TypeError('slotLockBody: owner/task must be non-empty strings');
  const startValue = isNonEmptyString(start) ? start : new Date().toISOString();
  return [`owner=${owner}`, `task=${task}`, `pid=${pid}`, `start=${startValue}`, ''].join('\n');
}

export function activeSlotNames(names) {
  if (!Array.isArray(names)) return [];
  return names
    .filter((n) => typeof n === 'string' && n.endsWith('.lock') && !n.startsWith('released') && !n.includes('.released-'))
    .sort();
}

export function shouldReleaseSlot({ content, pid, task = SLOT_TASK } = {}) {
  if (typeof content !== 'string' || !isPositiveInt(pid) || !isNonEmptyString(task)) return false;
  const lines = content.split(/\r?\n/);
  return lines.includes(`pid=${pid}`) && lines.includes(`task=${task}`);
}

// --------------------------------------------------------------- deterministic runtime scripts

// Shared LCG PRNG (must stay byte-for-byte identical to the in-page script).
export function createSeededRandom(seed) {
  if (typeof seed !== 'number' || !Number.isFinite(seed) || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new TypeError(`createSeededRandom: seed must be a uint32 integer (got ${String(seed)})`);
  }
  let s = seed >>> 0;
  if (s === 0) s = 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// Init script injected before any page script:
//   - Math.random = fixed LCG (seed)
//   - performance.now() = virtual clock starting at 0
//   - requestAnimationFrame queue: callbacks run ONLY via __m335Runtime.advance(ms)
//   - stop() freezes the queue permanently
export function buildRuntimeInitScript(seed) {
  if (typeof seed !== 'number' || !Number.isFinite(seed) || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new TypeError(`buildRuntimeInitScript: seed must be a uint32 integer (got ${String(seed)})`);
  }
  const seedU32 = seed >>> 0;
  return `(() => {
  'use strict';
  const w = window;
  let seedState = ${seedU32} >>> 0;
  if (seedState === 0) seedState = 1;
  Math.random = function m335Random() {
    seedState = (Math.imul(seedState, 1664525) + 1013904223) >>> 0;
    return seedState / 4294967296;
  };
  let vnow = 0;
  const nowFn = function m335Now() { return vnow; };
  try {
    Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: nowFn });
  } catch (err) {
    try { performance.now = nowFn; } catch (err2) {}
  }
  const pending = new Map();
  let nextId = 1;
  let stopped = false;
  let frames = 0;
  w.requestAnimationFrame = function m335Raf(cb) {
    if (stopped || typeof cb !== 'function') return 0;
    const id = nextId++;
    pending.set(id, cb);
    return id;
  };
  w.cancelAnimationFrame = function m335Cancel(id) { pending.delete(id); };
  w.__m335Runtime = {
    version: 1,
    seed: ${seedU32},
    now() { return vnow; },
    pendingCount() { return pending.size; },
    stopped() { return stopped; },
    frames() { return frames; },
    advance(deltaMs) {
      const dt = Number(deltaMs);
      if (!(dt > 0) || !Number.isFinite(dt)) throw new Error('M335 advance requires a positive deltaMs');
      if (stopped) throw new Error('M335 runtime stopped');
      vnow += dt;
      const batch = Array.from(pending.entries());
      pending.clear();
      for (const entry of batch) entry[1](vnow);
      frames += batch.length;
      return { ran: batch.length, now: vnow, pending: pending.size, frames };
    },
    stop() {
      stopped = true;
      pending.clear();
      w.requestAnimationFrame = function m335RafStopped() { return 0; };
      return { stopped: true };
    },
  };
})();`;
}

// Init script injected before any page script/paint: installs the freeze
// stylesheet (#m335-freeze-css) on document.head (or documentElement) as soon
// as it exists, so CSS animations/transitions never start and cannot race the
// frozen capture. buildFreezeScript() reuses the same id (idempotent).
export function buildEarlyFreezeCssScript() {
  return `(() => {
  'use strict';
  const cssText = ${JSON.stringify(FREEZE_CSS_TEXT)};
  const inject = () => {
    const rootEl = document.head || document.documentElement;
    if (!rootEl) { setTimeout(inject, 0); return; }
    if (document.getElementById('m335-freeze-css')) return;
    const style = document.createElement('style');
    style.id = 'm335-freeze-css';
    style.textContent = cssText;
    rootEl.appendChild(style);
  };
  inject();
})();`;
}

// In-page freeze script source (also exercised in pure Node via node:vm in
// test/m1-gate/m335-*.test.mjs). Reads window.__game / document only.
export function buildFreezeScript(sceneId) {
  if (sceneId === 'battle') {
    const writes = FROZEN_BATTLE_HUD;
    return `(() => {
  const doc = document;
  const g = window.__game;
  if (!g || !g.arena) throw new Error('M335 freeze: window.__game/arena missing');
  const writes = {
    phase: ${JSON.stringify(writes.phase)},
    paused: ${JSON.stringify(writes.paused)},
    time: ${JSON.stringify(writes.time)},
    countdown: ${JSON.stringify(writes.countdown)},
    timeLeft: ${JSON.stringify(writes.timeLeft)},
    elixir: ${JSON.stringify([...writes.elixir])},
    crowns: ${JSON.stringify([...writes.crowns])},
    lastRate: ${JSON.stringify(writes.lastRate)},
    selected: ${JSON.stringify(writes.selected)},
  };
  g.phase = writes.phase;
  g.paused = writes.paused;
  g.time = writes.time;
  g.countdown = writes.countdown;
  g.timeLeft = writes.timeLeft;
  g.elixir = writes.elixir.slice();
  g.crowns = writes.crowns.slice();
  g.lastRate = writes.lastRate;
  g.selected = writes.selected;
  g.arena.setBattleCamera(true);
  g.arena.riverTime = 0;
  g.arena.update(writes.time * 0, writes.time, false);
  g.arena.render();
  const hiddenIds = ${JSON.stringify(HIDDEN_OVERLAY_IDS)};
  const hidden = [];
  for (const id of hiddenIds) {
    const el = doc.getElementById(id);
    if (el) { el.hidden = true; hidden.push(id); }
  }
  let style = doc.getElementById('m335-freeze-css');
  if (!style) {
    style = doc.createElement('style');
    style.id = 'm335-freeze-css';
    style.textContent = ${JSON.stringify(FREEZE_CSS_TEXT)};
    doc.head.appendChild(style);
  }
  let cancelledAnimations = 0;
  if (typeof doc.getAnimations === 'function') {
    for (const anim of doc.getAnimations()) { try { anim.cancel(); cancelledAnimations += 1; } catch (err) {} }
  }
  return { scene: 'battle', applied: writes, hidden, freezeCssApplied: true, cancelledAnimations };
})()`;
  }
  if (sceneId === 'deck') {
    return `(() => {
  const doc = document;
  const g = window.__game;
  if (!g || !g.arena) throw new Error('M335 freeze: window.__game/arena missing');
  const hiddenIds = ${JSON.stringify(HIDDEN_OVERLAY_IDS)};
  const hidden = [];
  for (const id of hiddenIds) {
    const el = doc.getElementById(id);
    if (el) { el.hidden = true; hidden.push(id); }
  }
  let style = doc.getElementById('m335-freeze-css');
  if (!style) {
    style = doc.createElement('style');
    style.id = 'm335-freeze-css';
    style.textContent = ${JSON.stringify(FREEZE_CSS_TEXT)};
    doc.head.appendChild(style);
  }
  let cancelledAnimations = 0;
  if (typeof doc.getAnimations === 'function') {
    for (const anim of doc.getAnimations()) { try { anim.cancel(); cancelledAnimations += 1; } catch (err) {} }
  }
  const screen = doc.getElementById('screen-deck');
  if (screen) screen.scrollTop = 0;
  return { scene: 'deck', screen: g.phase === 'menu' ? 'deck' : String(g.phase), menuTime: Number(g.menuTime) || 0, hidden, freezeCssApplied: true, cancelledAnimations };
})()`;
  }
  throw new Error(`buildFreezeScript: unknown scene ${JSON.stringify(sceneId)}`);
}

// --------------------------------------------------------------- CLI / out-dir

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function requirePositiveIntArg(argv, index, flag) {
  const raw = requireArgValue(argv, index, flag);
  if (!/^\d+$/.test(raw) || Number.parseInt(raw, 10) <= 0) {
    throw new Error(`${flag} requires a positive integer, got: ${raw}`);
  }
  return Number.parseInt(raw, 10);
}

function parseSeedArg(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new Error(`--seed requires an unsigned 32-bit integer (1..4294967295), got: ${raw}`);
  const n = Number.parseInt(raw, 10);
  if (!(n >= 1 && n <= 0xffffffff)) throw new Error(`--seed out of range (1..4294967295), got: ${raw}`);
  return n;
}

export function parseOfficialGoldenArgs(argv) {
  const args = {
    outDir: DEFAULT_OUT_DIR,
    gameDir: '',
    siteDir: '',
    chromePath: process.env.CHROME || '',
    seed: OFFICIAL_GOLDEN_DEFAULT_SEED,
    scenes: [...OFFICIAL_GOLDEN_SCENES],
    lockPollMs: 5000,
    lockMaxWaitMs: 15 * 60 * 1000,
    allowReportsWrite: false,
    verifyDir: '',
    help: false,
  };
  if (!Array.isArray(argv)) throw new TypeError('parseOfficialGoldenArgs: argv must be an array');
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (typeof t !== 'string') throw new TypeError(`parseOfficialGoldenArgs: argv[${i}] must be a string`);
    if (t === '--out-dir') { args.outDir = path.resolve(requireArgValue(argv, i, '--out-dir')); i += 1; }
    else if (t === '--game-dir') { args.gameDir = requireArgValue(argv, i, '--game-dir'); i += 1; }
    else if (t === '--site-dir') { args.siteDir = requireArgValue(argv, i, '--site-dir'); i += 1; }
    else if (t === '--chrome') { args.chromePath = requireArgValue(argv, i, '--chrome'); i += 1; }
    else if (t === '--seed') { args.seed = parseSeedArg(requireArgValue(argv, i, '--seed')); i += 1; }
    else if (t === '--scenes') {
      const raw = requireArgValue(argv, i, '--scenes');
      const parts = raw.split(',').map((s) => s.trim());
      if (parts.some((p) => !p)) throw new Error(`--scenes has an empty scene id: ${JSON.stringify(raw)}`);
      if (parts.length === 0) throw new Error('--scenes requires at least one scene id');
      for (const part of parts) {
        if (!OFFICIAL_GOLDEN_SCENES.includes(part)) {
          throw new Error(`unknown scene ${JSON.stringify(part)} in --scenes (allowed: ${OFFICIAL_GOLDEN_SCENES.join(', ')})`);
        }
      }
      if (new Set(parts).size !== parts.length) throw new Error(`duplicate scene in --scenes: ${JSON.stringify(raw)}`);
      args.scenes = OFFICIAL_GOLDEN_SCENES.filter((s) => parts.includes(s));
      i += 1;
    }
    else if (t === '--lock-poll-ms') { args.lockPollMs = requirePositiveIntArg(argv, i, '--lock-poll-ms'); i += 1; }
    else if (t === '--lock-max-wait-ms') {
      const raw = requireArgValue(argv, i, '--lock-max-wait-ms');
      if (!/^\d+$/.test(raw)) throw new Error(`--lock-max-wait-ms requires a non-negative integer, got: ${raw}`);
      args.lockMaxWaitMs = Number.parseInt(raw, 10);
      i += 1;
    }
    else if (t === '--allow-reports-write') args.allowReportsWrite = true;
    else if (t === '--verify') { args.verifyDir = path.resolve(requireArgValue(argv, i, '--verify')); i += 1; }
    else if (t === '--help' || t === '-h') args.help = true;
    else throw new Error(`unknown argument ${t}`);
  }
  return args;
}

// Capture plan for a run: one entry per (scene, DPR) pair in canonical order.
// The formal environment manifest is collected exactly once, on the FIRST
// captured scene/DPR (not hardcoded to battle DPR1), so documented subsets
// such as `--scenes deck` are self-contained end-to-end.
export function buildOfficialGoldenCapturePlan(scenes = OFFICIAL_GOLDEN_SCENES) {
  if (!Array.isArray(scenes) || scenes.length === 0) throw new TypeError('buildOfficialGoldenCapturePlan: scenes must be a non-empty array');
  const seen = new Set();
  for (const scene of scenes) {
    if (typeof scene !== 'string' || !OFFICIAL_GOLDEN_SCENES.includes(scene)) {
      throw new Error(`buildOfficialGoldenCapturePlan: unknown scene ${JSON.stringify(scene)}`);
    }
    if (seen.has(scene)) throw new Error(`buildOfficialGoldenCapturePlan: duplicate scene ${JSON.stringify(scene)}`);
    seen.add(scene);
  }
  const ordered = OFFICIAL_GOLDEN_SCENES.filter((id) => seen.has(id));
  const plan = [];
  for (const sceneId of ordered) {
    for (const dpr of OFFICIAL_GOLDEN_DPRS) {
      plan.push({ sceneId, dpr, collectEnvironment: plan.length === 0 });
    }
  }
  return plan;
}

function realpathForGuard(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    let current = p;
    const tail = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync(current), ...tail);
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(p);
        tail.unshift(path.basename(current));
        current = parent;
      }
    }
  }
}

export function resolveOfficialGoldenOutDir(outDir, { allowReportsWrite = false } = {}) {
  if (typeof outDir !== 'string' || !outDir) throw new TypeError('resolveOfficialGoldenOutDir: outDir must be a non-empty string');
  const resolved = path.resolve(outDir);
  const reportsDir = path.resolve(AUDIT_DIR, 'reports');
  const realReports = realpathForGuard(reportsDir);
  const realOut = realpathForGuard(resolved);
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(fold(realReports), fold(realOut));
  const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (inside && !allowReportsWrite) {
    throw new Error(`refusing --out-dir inside committed reports/ directory by default: ${outDir} (pass --allow-reports-write)`);
  }
  return resolved;
}

// --------------------------------------------------------------- environment manifest

export function buildOfficialGoldenEnvironment({ rawEnv, chromeVersion, dprReadbacks, capturedDprs, headless } = {}) {
  if (!isPlainObject(rawEnv)) throw new TypeError('buildOfficialGoldenEnvironment: rawEnv must be an object');
  if (typeof chromeVersion !== 'string' || !chromeVersion) throw new TypeError('buildOfficialGoldenEnvironment: chromeVersion must be a non-empty string');
  if (!isPlainObject(dprReadbacks)) throw new TypeError('buildOfficialGoldenEnvironment: dprReadbacks must be an object');
  const dprs = Array.isArray(capturedDprs) && capturedDprs.length > 0
    ? [...capturedDprs].sort((a, b) => a - b)
    : Object.keys(dprReadbacks).map(Number).sort((a, b) => a - b);
  const familiesRaw = rawEnv.cssFontVars;
  const families = isPlainObject(familiesRaw) ? deepClonePlain(familiesRaw) : null;
  const advanceFingerprints = Array.isArray(rawEnv.canvasAdvanceFingerprints)
    ? rawEnv.canvasAdvanceFingerprints.map((p) => (isPlainObject(p) ? deepClonePlain(p) : p))
    : [];
  const loadedFamilies = Array.isArray(rawEnv.loadedFamilies)
    ? rawEnv.loadedFamilies.filter((f) => typeof f === 'string').slice()
    : [];
  return {
    os: { platform: process.platform, arch: os.arch() },
    chrome: { version: chromeVersion, headless: Boolean(headless) },
    gpu: isPlainObject(rawEnv.gpu) ? deepClonePlain(rawEnv.gpu) : null,
    viewport: { width: OFFICIAL_GOLDEN_VIEWPORT.width, height: OFFICIAL_GOLDEN_VIEWPORT.height },
    dprs,
    fonts: [
      {
        fontKey: 'm335-clash-royale-css-fonts',
        families,
        loadedFamilies,
        canvasAdvanceFingerprints: advanceFingerprints,
        source: 'original games/clash-royale ui/game.css CSS stacks --font-ui/--font-display/--font-num + document.fonts + canvas measureText advance fingerprints (probe text M335-font-fingerprint-0123456789iIl1 + 皇室战争)',
      },
    ],
    dprReadbacks: deepClonePlain(dprReadbacks),
    webgl2: Boolean(rawEnv.webgl2),
    userAgent: typeof rawEnv.ua === 'string' ? rawEnv.ua : null,
    platform: typeof rawEnv.platform === 'string' ? rawEnv.platform : null,
  };
}

// --------------------------------------------------------------- metadata validation

function isValidTuple4(value, { requirePositiveSize = false } = {}) {
  if (!Array.isArray(value) || value.length !== 4) return false;
  for (let i = 0; i < 4; i += 1) {
    if (!isFiniteNumber(value[i])) return false;
  }
  if (requirePositiveSize && !(value[2] > 0 && value[3] > 0)) return false;
  return true;
}

function validateTuple4(value) {
  if (!isValidTuple4(value)) return null;
  return value.map((v) => (v === 0 ? 0 : v));
}

// Strict structure validation for one scene/dpr metadata document. Safe on
// hostile inputs (null, Object.create(null), getters that throw): never throws,
// returns { ok, errors:[{code,path,message}] }.
export function validateSceneMetadata(sceneId, dpr, metadata, options = {}) {
  const errors = [];
  const err = (code, p, message) => errors.push({ code, path: p, message });
  const opts = isPlainObject(options) ? options : {};
  const viewportOpt = isPlainObject(opts.viewport) ? opts.viewport : OFFICIAL_GOLDEN_VIEWPORT;

  const read = (obj, key, p) => {
    if (!isPlainObject(obj)) { err('invalid-metadata', p, `${p} must be an object`); return { present: false, value: undefined, unreadable: false }; }
    if (!hasOwn(obj, key)) { err('missing-field', p, `missing field ${p}`); return { present: false, value: undefined, unreadable: false }; }
    const value = safeGet(obj, key);
    if (value === UNREADABLE) { err('unreadable-field', p, `${p} is unreadable (getter threw)`); return { present: true, value: undefined, unreadable: true }; }
    if (value === undefined) { err('missing-field', p, `field ${p} is undefined`); return { present: false, value: undefined, unreadable: false }; }
    return { present: true, value, unreadable: false };
  };

  if (!isPlainObject(metadata)) {
    err('invalid-metadata', '$', `metadata must be a plain object (got ${metadata === null ? 'null' : typeof metadata})`);
    return { ok: false, errors };
  }

  const schemaVersion = read(metadata, 'schemaVersion', 'schemaVersion');
  if (schemaVersion.present && schemaVersion.value !== OFFICIAL_GOLDEN_CAPTURE_SCHEMA_VERSION) {
    err('metadata-schema', 'schemaVersion', `schemaVersion must be ${OFFICIAL_GOLDEN_CAPTURE_SCHEMA_VERSION}`);
  }
  const sceneField = read(metadata, 'scene', 'scene');
  if (sceneField.present && sceneField.value !== sceneId) {
    err('metadata-scene', 'scene', `scene must be ${JSON.stringify(sceneId)} (got ${JSON.stringify(sceneField.value)})`);
  }
  const dprField = read(metadata, 'dpr', 'dpr');
  if (dprField.present && dprField.value !== dpr) {
    err('metadata-dpr', 'dpr', `dpr must be ${dpr} (got ${JSON.stringify(dprField.value)})`);
  }

  const viewportField = read(metadata, 'viewport', 'viewport');
  let vw = viewportOpt.width;
  let vh = viewportOpt.height;
  if (viewportField.present) {
    if (!isPlainObject(viewportField.value)) err('metadata-viewport', 'viewport', 'viewport must be an object');
    else {
      const w = read(viewportField.value, 'width', 'viewport.width');
      const h = read(viewportField.value, 'height', 'viewport.height');
      if (w.present && (!isPositiveInt(w.value) || w.value !== viewportOpt.width)) err('metadata-viewport', 'viewport.width', `viewport.width must equal ${viewportOpt.width}`);
      if (h.present && (!isPositiveInt(h.value) || h.value !== viewportOpt.height)) err('metadata-viewport', 'viewport.height', `viewport.height must equal ${viewportOpt.height}`);
      if (isPositiveInt(w.value) && isPositiveInt(h.value)) { vw = w.value; vh = h.value; }
    }
  }

  const screenshotField = read(metadata, 'screenshot', 'screenshot');
  if (screenshotField.present) {
    if (!isPlainObject(screenshotField.value)) err('metadata-screenshot', 'screenshot', 'screenshot must be an object');
    else {
      const sw = read(screenshotField.value, 'width', 'screenshot.width');
      const sh = read(screenshotField.value, 'height', 'screenshot.height');
      const sd = read(screenshotField.value, 'devicePixelRatio', 'screenshot.devicePixelRatio');
      const sf = read(screenshotField.value, 'file', 'screenshot.file');
      if (sw.present && sw.value !== vw * dpr) err('metadata-screenshot', 'screenshot.width', `screenshot.width must be viewport.width*dpr = ${vw * dpr} (got ${JSON.stringify(sw.value)})`);
      if (sh.present && sh.value !== vh * dpr) err('metadata-screenshot', 'screenshot.height', `screenshot.height must be viewport.height*dpr = ${vh * dpr}`);
      if (sd.present && sd.value !== dpr) err('metadata-screenshot', 'screenshot.devicePixelRatio', `devicePixelRatio must be ${dpr}`);
      if (sf.present && sf.value !== 'golden.png') err('metadata-screenshot', 'screenshot.file', 'screenshot.file must be "golden.png"');
    }
  }

  const windowField = read(metadata, 'window', 'window');
  if (windowField.present) {
    if (!isPlainObject(windowField.value)) err('metadata-window', 'window', 'window must be an object');
    else {
      const iw = read(windowField.value, 'innerWidth', 'window.innerWidth');
      const ih = read(windowField.value, 'innerHeight', 'window.innerHeight');
      const dw = read(windowField.value, 'devicePixelRatio', 'window.devicePixelRatio');
      const sx = read(windowField.value, 'scrollX', 'window.scrollX');
      const sy = read(windowField.value, 'scrollY', 'window.scrollY');
      if (iw.present && iw.value !== vw) err('metadata-window', 'window.innerWidth', `innerWidth must be ${vw}`);
      if (ih.present && ih.value !== vh) err('metadata-window', 'window.innerHeight', `innerHeight must be ${vh}`);
      if (dw.present && dw.value !== dpr) err('metadata-window', 'window.devicePixelRatio', `devicePixelRatio must be ${dpr}`);
      if (sx.present && !isFiniteNumber(sx.value)) err('metadata-window', 'window.scrollX', 'scrollX must be finite');
      if (sy.present && !isFiniteNumber(sy.value)) err('metadata-window', 'window.scrollY', 'scrollY must be finite');
    }
  }

  const canvasField = read(metadata, 'canvas', 'canvas');
  if (canvasField.present) {
    if (!isPlainObject(canvasField.value)) err('metadata-canvas', 'canvas', 'canvas must be an object');
    else {
      const rect = read(canvasField.value, 'rect', 'canvas.rect');
      if (rect.present && !validateTuple4(rect.value)) err('metadata-canvas', 'canvas.rect', 'canvas.rect must be [x,y,w,h] finite numbers');
      const cw = read(canvasField.value, 'width', 'canvas.width');
      const ch = read(canvasField.value, 'height', 'canvas.height');
      const pr = read(canvasField.value, 'pixelRatio', 'canvas.pixelRatio');
      if (cw.present && !isPositiveInt(cw.value)) err('metadata-canvas', 'canvas.width', 'canvas.width must be a positive integer');
      if (ch.present && !isPositiveInt(ch.value)) err('metadata-canvas', 'canvas.height', 'canvas.height must be a positive integer');
      if (pr.present && !(isFiniteNumber(pr.value) && pr.value > 0)) err('metadata-canvas', 'canvas.pixelRatio', 'canvas.pixelRatio must be positive finite');
    }
  }

  const freezeCss = read(metadata, 'freezeCssApplied', 'freezeCssApplied');
  if (freezeCss.present && freezeCss.value !== true) err('metadata-freeze', 'freezeCssApplied', 'freezeCssApplied must be true');

  // --- frozen state readback ---
  const frozenField = read(metadata, 'frozenState', 'frozenState');
  if (frozenField.present) {
    const fsObj = frozenField.value;
    if (!isPlainObject(fsObj)) err('metadata-frozen', 'frozenState', 'frozenState must be an object');
    else {
      const seed = read(fsObj, 'seed', 'frozenState.seed');
      if (seed.present) {
        if (!isPositiveInt(seed.value) || seed.value > 0xffffffff) err('metadata-frozen', 'frozenState.seed', 'seed must be a uint32 integer');
        else if (isPositiveInt(opts.seed) && seed.value !== opts.seed) err('metadata-seed', 'frozenState.seed', `frozenState.seed must equal corpus seed ${opts.seed} (got ${seed.value})`);
      }
      const runtimeNow = read(fsObj, 'runtimeNow', 'frozenState.runtimeNow');
      if (runtimeNow.present && !isNonNegNumber(runtimeNow.value)) err('metadata-frozen', 'frozenState.runtimeNow', 'runtimeNow must be a non-negative finite number');
      const stopped = read(fsObj, 'runtimeStopped', 'frozenState.runtimeStopped');
      if (stopped.present && stopped.value !== true) err('metadata-frozen', 'frozenState.runtimeStopped', 'runtimeStopped must be true (rAF queue stopped before capture)');
      const framesAdv = read(fsObj, 'framesAdvanced', 'frozenState.framesAdvanced');
      if (framesAdv.present && !isNonNegInt(framesAdv.value)) err('metadata-frozen', 'frozenState.framesAdvanced', 'framesAdvanced must be a non-negative integer');
      const gameField = read(fsObj, 'game', 'frozenState.game');
      if (gameField.present && !isPlainObject(gameField.value)) err('metadata-frozen', 'frozenState.game', 'frozenState.game must be an object');
      const domReadback = read(fsObj, 'domReadback', 'frozenState.domReadback');
      if (domReadback.present && !isPlainObject(domReadback.value)) err('metadata-frozen', 'frozenState.domReadback', 'frozenState.domReadback must be an object');
    }
  }

  // --- counts / boxes / textBoxes / clippedTextBoxes ---
  const countsField = read(metadata, 'counts', 'counts');
  let counts = null;
  if (countsField.present) {
    if (!isPlainObject(countsField.value)) err('metadata-counts', 'counts', 'counts must be an object');
    else {
      counts = {};
      for (const key of ['boxes', 'textBoxes', 'textRects', 'clippedTextBoxes']) {
        const f = read(countsField.value, key, `counts.${key}`);
        if (f.present) {
          if (!isNonNegInt(f.value)) err('metadata-counts', `counts.${key}`, `counts.${key} must be a non-negative integer`);
          else counts[key] = f.value;
        }
      }
    }
  }

  const boxesField = read(metadata, 'boxes', 'boxes');
  if (boxesField.present) {
    if (!Array.isArray(boxesField.value)) err('metadata-boxes', 'boxes', 'boxes must be an array');
    else {
      if (counts && isNonNegInt(counts.boxes) && boxesField.value.length !== counts.boxes) {
        err('metadata-counts', 'counts.boxes', `counts.boxes=${counts.boxes} does not match boxes.length=${boxesField.value.length}`);
      }
      const keys = new Set();
      for (let i = 0; i < boxesField.value.length; i += 1) {
        const box = boxesField.value[i];
        const p = `boxes[${i}]`;
        if (!isPlainObject(box)) { err('metadata-boxes', p, 'box must be an object'); continue; }
        const key = safeGet(box, 'key');
        if (!isNonEmptyString(key)) err('metadata-boxes', `${p}.key`, 'box key must be a non-empty string');
        else if (keys.has(key)) err('metadata-boxes', `${p}.key`, `duplicate box key ${JSON.stringify(key)}`);
        else keys.add(key);
        const rect = safeGet(box, 'rect');
        if (!isValidTuple4(rect)) err('metadata-boxes', `${p}.rect`, 'box rect must be [x,y,w,h] finite numbers');
        else if (rect[2] < 0 || rect[3] < 0) err('metadata-boxes', `${p}.rect`, 'box rect width/height must be non-negative');
      }
    }
  }

  const textBoxesField = read(metadata, 'textBoxes', 'textBoxes');
  if (textBoxesField.present) {
    if (!Array.isArray(textBoxesField.value)) err('metadata-textboxes', 'textBoxes', 'textBoxes must be an array');
    else {
      if (textBoxesField.value.length === 0) err('metadata-textboxes', 'textBoxes', 'textBoxes must not be empty (ink/inkMass need measured text rects; M57 empty-table trap)');
      if (counts && isNonNegInt(counts.textBoxes) && textBoxesField.value.length !== counts.textBoxes) {
        err('metadata-counts', 'counts.textBoxes', `counts.textBoxes=${counts.textBoxes} does not match textBoxes.length=${textBoxesField.value.length}`);
      }
      const ids = new Set();
      let lineRectTotal = 0;
      for (let i = 0; i < textBoxesField.value.length; i += 1) {
        const tb = textBoxesField.value[i];
        const p = `textBoxes[${i}]`;
        if (!isPlainObject(tb)) { err('metadata-textboxes', p, 'textBox must be an object'); continue; }
        const id = safeGet(tb, 'id');
        if (!isNonEmptyString(id)) err('metadata-textboxes', `${p}.id`, 'textBox id must be a non-empty string');
        else if (ids.has(id)) err('metadata-textboxes', `${p}.id`, `duplicate textBox id ${JSON.stringify(id)}`);
        else ids.add(id);
        const text = safeGet(tb, 'text');
        if (!isNonEmptyString(text)) err('metadata-textboxes', `${p}.text`, 'textBox text must be a non-empty string');
        const textRect = safeGet(tb, 'textRect');
        if (!isValidTuple4(textRect, { requirePositiveSize: true })) err('metadata-textboxes', `${p}.textRect`, 'textRect must be [x,y,w,h] finite with w>0,h>0');
        const visRect = safeGet(tb, 'visibleTextRect');
        if (!isValidTuple4(visRect, { requirePositiveSize: true })) {
          err('metadata-textboxes', `${p}.visibleTextRect`, 'visibleTextRect must be [x,y,w,h] finite with w>0,h>0');
        } else if (visRect[0] < -0.01 || visRect[1] < -0.01 || visRect[0] + visRect[2] > vw + 0.01 || visRect[1] + visRect[3] > vh + 0.01) {
          err('metadata-textboxes', `${p}.visibleTextRect`, `visibleTextRect must lie inside viewport ${vw}x${vh} (got ${JSON.stringify(visRect)})`);
        }
        const lineRects = safeGet(tb, 'lineRects');
        if (!Array.isArray(lineRects) || lineRects.length === 0) {
          err('metadata-textboxes', `${p}.lineRects`, 'lineRects must be a non-empty array of [x,y,w,h] rects');
        } else {
          lineRectTotal += lineRects.length;
          for (let j = 0; j < lineRects.length; j += 1) {
            if (!isValidTuple4(lineRects[j], { requirePositiveSize: true })) err('metadata-textboxes', `${p}.lineRects[${j}]`, 'lineRect must be [x,y,w,h] finite with w>0,h>0');
          }
        }
        for (const key of ['x', 'y']) {
          const v = safeGet(tb, key);
          if (!isFiniteNumber(v)) err('metadata-textboxes', `${p}.${key}`, `${key} must be a finite number`);
        }
        for (const key of ['width', 'height']) {
          const v = safeGet(tb, key);
          if (!isNonNegNumber(v)) err('metadata-textboxes', `${p}.${key}`, `${key} must be a non-negative finite number`);
        }
        const fontSizeCss = safeGet(tb, 'fontSizeCss');
        if (!(isFiniteNumber(fontSizeCss) && fontSizeCss > 0)) err('metadata-textboxes', `${p}.fontSizeCss`, 'fontSizeCss must be positive finite');
        const baselineCss = safeGet(tb, 'baselineCss');
        if (!(isFiniteNumber(baselineCss) && baselineCss > 0)) err('metadata-textboxes', `${p}.baselineCss`, 'baselineCss must be positive finite');
        const clipRects = safeGet(tb, 'clipRects');
        if (!Array.isArray(clipRects)) err('metadata-textboxes', `${p}.clipRects`, 'clipRects must be an array');
        else {
          for (let j = 0; j < clipRects.length; j += 1) {
            if (!isValidTuple4(clipRects[j], { requirePositiveSize: true })) err('metadata-textboxes', `${p}.clipRects[${j}]`, 'clipRect must be [x,y,w,h] finite with w>0,h>0');
          }
        }
      }
      if (counts && isNonNegInt(counts.textRects) && lineRectTotal !== counts.textRects) {
        err('metadata-counts', 'counts.textRects', `counts.textRects=${counts.textRects} does not match sum(lineRects)=${lineRectTotal}`);
      }
    }
  }

  const clippedField = read(metadata, 'clippedTextBoxes', 'clippedTextBoxes');
  if (clippedField.present) {
    if (!Array.isArray(clippedField.value)) err('metadata-clip', 'clippedTextBoxes', 'clippedTextBoxes must be an array');
    else {
      if (counts && isNonNegInt(counts.clippedTextBoxes) && clippedField.value.length !== counts.clippedTextBoxes) {
        err('metadata-counts', 'counts.clippedTextBoxes', `counts.clippedTextBoxes=${counts.clippedTextBoxes} does not match clippedTextBoxes.length=${clippedField.value.length}`);
      }
      for (let i = 0; i < clippedField.value.length; i += 1) {
        const entry = clippedField.value[i];
        const p = `clippedTextBoxes[${i}]`;
        if (!isPlainObject(entry)) { err('metadata-clip', p, 'clipped text entry must be an object'); continue; }
        if (!isNonEmptyString(safeGet(entry, 'id'))) err('metadata-clip', `${p}.id`, 'id must be a non-empty string');
        if (!isNonEmptyString(safeGet(entry, 'text'))) err('metadata-clip', `${p}.text`, 'text must be a non-empty string');
        if (!isValidTuple4(safeGet(entry, 'textRect'), { requirePositiveSize: true })) err('metadata-clip', `${p}.textRect`, 'textRect must be [x,y,w,h] finite with w>0,h>0');
      }
    }
  }

  const captureReadback = hasOwn(metadata, 'captureReadback') ? safeGet(metadata, 'captureReadback') : undefined;
  if (captureReadback !== undefined && captureReadback !== UNREADABLE && !isPlainObject(captureReadback)) {
    err('metadata-readback', 'captureReadback', 'captureReadback must be an object when present');
  }

  return { ok: errors.length === 0, errors };
}

// --------------------------------------------------------------- adapter interface

// Convert one official golden metadata.textBoxes table into the shapes
// tools/golden-compare/compare-metrics.mjs / computeVsChromeMetrics consume:
//   - textNodes:   [{ path, textRects: [[x,y,w,h]] }] in DEVICE px (CSS * scale)
//   - goldenNodes: [{ path, style:{fontSize:"<px>", opacity:1}, lines:[{x,baseline,width,text}] }]
//   - textContents: [{ id, text }]
// Fully clipped text (clippedTextBoxes) is excluded from textRects / bands and
// disclosed via counts.clippedTextBoxes. Scale defaults to metadata.dpr.
export function buildGoldenEvidenceForAdapter(metadata, { scale } = {}) {
  if (!isPlainObject(metadata)) throw new TypeError('buildGoldenEvidenceForAdapter: metadata must be a plain object');
  const scene = hasOwn(metadata, 'scene') ? safeGet(metadata, 'scene') : UNREADABLE;
  if (!isNonEmptyString(scene)) throw new TypeError('buildGoldenEvidenceForAdapter: metadata.scene must be a non-empty string');
  const dpr = hasOwn(metadata, 'dpr') ? safeGet(metadata, 'dpr') : UNREADABLE;
  if (!isPositiveInt(dpr)) throw new TypeError('buildGoldenEvidenceForAdapter: metadata.dpr must be a positive integer');
  const viewport = hasOwn(metadata, 'viewport') ? safeGet(metadata, 'viewport') : UNREADABLE;
  if (!isPlainObject(viewport)) throw new TypeError('buildGoldenEvidenceForAdapter: metadata.viewport must be an object');
  const vw = safeGet(viewport, 'width');
  const vh = safeGet(viewport, 'height');
  if (!isPositiveInt(vw) || !isPositiveInt(vh)) throw new TypeError('buildGoldenEvidenceForAdapter: metadata.viewport width/height must be positive integers');
  const textBoxes = hasOwn(metadata, 'textBoxes') ? safeGet(metadata, 'textBoxes') : UNREADABLE;
  if (!Array.isArray(textBoxes) || textBoxes.length === 0) throw new TypeError('buildGoldenEvidenceForAdapter: metadata.textBoxes must be a non-empty array');
  let s = dpr;
  if (scale !== undefined) {
    if (!(isFiniteNumber(scale) && scale > 0)) throw new TypeError('buildGoldenEvidenceForAdapter: scale must be a positive finite number');
    s = scale;
  }
  const textNodes = [];
  const goldenNodes = [];
  const textContents = [];
  for (let i = 0; i < textBoxes.length; i += 1) {
    const tb = textBoxes[i];
    const p = `metadata.textBoxes[${i}]`;
    if (!isPlainObject(tb)) throw new TypeError(`${p} must be an object`);
    const id = hasOwn(tb, 'id') ? safeGet(tb, 'id') : UNREADABLE;
    if (!isNonEmptyString(id)) throw new TypeError(`${p}.id must be a non-empty string`);
    const text = hasOwn(tb, 'text') ? safeGet(tb, 'text') : UNREADABLE;
    if (!isNonEmptyString(text)) throw new TypeError(`${p}.text must be a non-empty string`);
    const visible = hasOwn(tb, 'visibleTextRect') ? validateTuple4(safeGet(tb, 'visibleTextRect')) : null;
    if (!visible || !(visible[2] > 0 && visible[3] > 0)) throw new TypeError(`${p}.visibleTextRect must be [x,y,w,h] finite with w>0,h>0`);
    const fontSizeCss = hasOwn(tb, 'fontSizeCss') ? safeGet(tb, 'fontSizeCss') : UNREADABLE;
    if (!(isFiniteNumber(fontSizeCss) && fontSizeCss > 0)) throw new TypeError(`${p}.fontSizeCss must be positive finite`);
    const baselineCss = hasOwn(tb, 'baselineCss') ? safeGet(tb, 'baselineCss') : UNREADABLE;
    if (!(isFiniteNumber(baselineCss) && baselineCss > 0)) throw new TypeError(`${p}.baselineCss must be positive finite`);
    const [x, y, w, h] = visible;
    textNodes.push({ path: id, textRects: [[x * s, y * s, w * s, h * s]] });
    goldenNodes.push({
      path: id,
      style: { fontSize: `${fontSizeCss * s}px`, opacity: 1 },
      lines: [{ x: x * s, baseline: baselineCss * s, width: w * s, text }],
    });
    textContents.push({ id, text });
  }
  const clipped = hasOwn(metadata, 'clippedTextBoxes') ? safeGet(metadata, 'clippedTextBoxes') : undefined;
  if (clipped !== undefined && clipped !== UNREADABLE && !Array.isArray(clipped)) {
    throw new TypeError('buildGoldenEvidenceForAdapter: metadata.clippedTextBoxes must be an array when present');
  }
  return {
    scene,
    dpr,
    scale: s,
    viewport: { width: vw, height: vh },
    textNodes,
    goldenNodes,
    textContents,
    counts: {
      textRectsCount: textNodes.length,
      evaluatedInkMassBands: goldenNodes.length,
      clippedTextBoxes: Array.isArray(clipped) ? clipped.length : 0,
    },
  };
}

// Build the M255-adapter `vsChrome` arm for a future candidate comparison that
// consumed an official golden corpus. The candidate-side metrics
// (paint/blob/ink/inkMass/textRectsCount/evaluatedInkMassBands/textMismatches)
// must be measured numbers; this helper never fabricates or defaults them.
// goldenKind is 'official-golden' and goldenEnvironment is the formal env
// manifest recorded in the corpus (must pass formal-env-manifest).
export function buildOfficialGoldenVsChromeArm({ manifest, environment, perDprMetrics } = {}) {
  const fail = (msg) => { throw new Error(`buildOfficialGoldenVsChromeArm: ${msg}`); };
  if (!isPlainObject(manifest)) fail('manifest must be a plain object');
  if (safeGet(manifest, 'goldenKind') !== OFFICIAL_GOLDEN_KIND) fail(`manifest.goldenKind must be ${JSON.stringify(OFFICIAL_GOLDEN_KIND)}`);
  if (safeGet(manifest, 'goldenProvenance') !== M1_GOLDEN_PROVENANCE) fail(`manifest.goldenProvenance must be ${JSON.stringify(M1_GOLDEN_PROVENANCE)}`);
  const goldenSource = safeGet(manifest, 'goldenSource');
  if (!isNonEmptyString(goldenSource)) fail('manifest.goldenSource must be a non-empty string');
  const corpusHash = hasOwn(manifest, 'corpusHash') ? safeGet(manifest, 'corpusHash') : undefined;
  if (corpusHash !== undefined && corpusHash !== null && !isHex64(corpusHash)) fail('manifest.corpusHash must be a 64-hex sha256 when present');
  const envCheck = validateM1FormalEnvManifest(environment);
  if (!envCheck.ok) fail(`environment is not formal-clean: ${envCheck.errors.map((e) => `${e.code}@${e.path}`).join(', ')}`);
  if (!isPlainObject(perDprMetrics)) fail('perDprMetrics must be a plain object');
  const perDpr = {};
  for (const dpr of OFFICIAL_GOLDEN_DPRS) {
    let raw;
    if (hasOwn(perDprMetrics, String(dpr))) raw = safeGet(perDprMetrics, String(dpr));
    else if (hasOwn(perDprMetrics, dpr)) raw = safeGet(perDprMetrics, dpr);
    else fail(`perDprMetrics missing DPR=${dpr}`);
    if (raw === UNREADABLE) fail(`perDprMetrics[${dpr}] unreadable (getter threw)`);
    if (!isPlainObject(raw)) fail(`perDprMetrics[${dpr}] must be a plain object`);
    const readMetric = (key) => {
      if (!hasOwn(raw, key)) fail(`perDprMetrics[${dpr}] missing ${key}`);
      const v = safeGet(raw, key);
      if (v === UNREADABLE) fail(`perDprMetrics[${dpr}].${key} unreadable`);
      return v;
    };
    const paint = readMetric('paint');
    const blob = readMetric('blob');
    const ink = readMetric('ink');
    const inkMass = readMetric('inkMass');
    const textRectsCount = readMetric('textRectsCount');
    const evaluatedInkMassBands = readMetric('evaluatedInkMassBands');
    if (!isNonNegNumber(paint)) fail(`perDprMetrics[${dpr}].paint must be a non-negative finite number`);
    if (!isNonNegInt(blob)) fail(`perDprMetrics[${dpr}].blob must be a non-negative integer`);
    if (!isNonNegNumber(ink)) fail(`perDprMetrics[${dpr}].ink must be a non-negative finite number`);
    if (!isNonNegNumber(inkMass)) fail(`perDprMetrics[${dpr}].inkMass must be a non-negative finite number`);
    if (!isPositiveInt(textRectsCount)) fail(`perDprMetrics[${dpr}].textRectsCount must be a positive integer`);
    if (!isPositiveInt(evaluatedInkMassBands)) fail(`perDprMetrics[${dpr}].evaluatedInkMassBands must be a positive integer`);
    const entry = { paint, blob, ink, inkMass, textRectsCount, evaluatedInkMassBands };
    if (hasOwn(raw, 'textMismatches')) {
      const tm = safeGet(raw, 'textMismatches');
      if (!isNonNegInt(tm)) fail(`perDprMetrics[${dpr}].textMismatches must be a non-negative integer`);
      entry.textMismatches = tm;
    }
    perDpr[dpr] = entry;
  }
  return {
    goldenProvenance: M1_GOLDEN_PROVENANCE,
    goldenKind: OFFICIAL_GOLDEN_KIND,
    goldenSource,
    goldenEnvironment: deepClonePlain(environment),
    goldenCorpusHash: typeof corpusHash === 'string' ? corpusHash : null,
    perDpr,
  };
}

// --------------------------------------------------------------- corpus artifacts

function serializeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function validateCorpusSource(source) {
  if (!isPlainObject(source)) throw new TypeError('buildOfficialGoldenCorpusArtifacts: source must be a plain object');
  const read = (key) => {
    if (!hasOwn(source, key)) throw new TypeError(`buildOfficialGoldenCorpusArtifacts: source.${key} missing`);
    const v = safeGet(source, key);
    if (v === UNREADABLE) throw new TypeError(`buildOfficialGoldenCorpusArtifacts: source.${key} unreadable`);
    return v;
  };
  const game = read('game');
  if (game !== GAME_ID) throw new Error(`source.game must be ${JSON.stringify(GAME_ID)} (got ${JSON.stringify(game)})`);
  for (const key of ['gameHtmlSha256', 'gameJsSha256', 'gameCssSha256']) {
    if (!isHex64(read(key))) throw new Error(`source.${key} must be a 64-hex sha256`);
  }
  const repoHead = hasOwn(source, 'repoHead') ? safeGet(source, 'repoHead') : null;
  if (repoHead !== null && repoHead !== UNREADABLE && !(typeof repoHead === 'string' && /^[0-9a-f]{7,64}$/.test(repoHead))) {
    throw new Error('source.repoHead must be a hex commit id or null');
  }
  const servedFrom = read('servedFrom');
  if (servedFrom !== 'site' && servedFrom !== 'repo-root') throw new Error('source.servedFrom must be "site" or "repo-root"');
  const glbCount = hasOwn(source, 'glbCount') ? safeGet(source, 'glbCount') : 0;
  const iconCount = hasOwn(source, 'iconCount') ? safeGet(source, 'iconCount') : 0;
  if (!isNonNegInt(glbCount) || !isNonNegInt(iconCount)) throw new Error('source.glbCount/iconCount must be non-negative integers');
  return {
    game,
    entry: 'game.html',
    repoHead: typeof repoHead === 'string' ? repoHead : null,
    gameHtmlSha256: read('gameHtmlSha256'),
    gameJsSha256: read('gameJsSha256'),
    gameCssSha256: read('gameCssSha256'),
    glbCount,
    iconCount,
    servedFrom,
  };
}

// Assemble the complete deterministic corpus payload + hashes + volatile
// manifest from already-captured scene/dpr material. Pure Node; no browser.
export function buildOfficialGoldenCorpusArtifacts(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('buildOfficialGoldenCorpusArtifacts: options must be a plain object');
  const opt = (key, fallback) => {
    if (!hasOwn(options, key)) return fallback;
    const v = safeGet(options, key);
    if (v === UNREADABLE) throw new TypeError(`buildOfficialGoldenCorpusArtifacts: options.${key} unreadable`);
    return v;
  };
  const environment = opt('environment', undefined);
  const scenesInput = opt('scenes', undefined);
  const sourceInput = opt('source', undefined);
  const seed = opt('seed', OFFICIAL_GOLDEN_DEFAULT_SEED);
  const viewportInput = opt('viewport', OFFICIAL_GOLDEN_VIEWPORT);
  const dprsInput = opt('dprs', OFFICIAL_GOLDEN_DPRS);
  const goldenSource = opt('goldenSource', OFFICIAL_GOLDEN_SOURCE);
  const capturedAt = opt('capturedAt', undefined);
  const run = opt('run', null);
  const generator = opt('generator', null);

  if (!(isPositiveInt(seed) && seed <= 0xffffffff)) throw new Error('buildOfficialGoldenCorpusArtifacts: seed must be a uint32 integer');
  if (!isPlainObject(viewportInput)) throw new Error('buildOfficialGoldenCorpusArtifacts: viewport must be an object');
  const vw = safeGet(viewportInput, 'width');
  const vh = safeGet(viewportInput, 'height');
  if (vw !== OFFICIAL_GOLDEN_VIEWPORT.width || vh !== OFFICIAL_GOLDEN_VIEWPORT.height) {
    throw new Error(`buildOfficialGoldenCorpusArtifacts: viewport must be ${OFFICIAL_GOLDEN_VIEWPORT.width}x${OFFICIAL_GOLDEN_VIEWPORT.height} (got ${JSON.stringify([vw, vh])})`);
  }
  if (!Array.isArray(dprsInput) || dprsInput.length !== 2 || !dprsInput.includes(1) || !dprsInput.includes(2)) {
    throw new Error('buildOfficialGoldenCorpusArtifacts: dprs must be [1, 2] (DPR1+DPR2 dual capture required)');
  }
  const dprs = [1, 2];
  if (!isNonEmptyString(goldenSource)) throw new Error('buildOfficialGoldenCorpusArtifacts: goldenSource must be a non-empty string');
  if (!isPlainObject(environment)) throw new TypeError('buildOfficialGoldenCorpusArtifacts: environment must be a plain object');
  const environmentDoc = deepClonePlain(environment);
  const formalEnvCheck = validateM1FormalEnvManifest(environmentDoc);
  const goldenKind = formalEnvCheck.ok ? OFFICIAL_GOLDEN_KIND : OFFICIAL_GOLDEN_NONFORMAL_KIND;
  const envViewport = safeGet(environmentDoc, 'viewport');
  const envDprs = safeGet(environmentDoc, 'dprs');
  if (!isPlainObject(envViewport) || envViewport.width !== vw || envViewport.height !== vh) {
    throw new Error('buildOfficialGoldenCorpusArtifacts: environment.viewport must match the capture viewport 390x844');
  }
  if (!Array.isArray(envDprs) || !envDprs.includes(1) || !envDprs.includes(2)) {
    throw new Error('buildOfficialGoldenCorpusArtifacts: environment.dprs must include DPR=1 and DPR=2');
  }
  const source = validateCorpusSource(sourceInput);

  if (!Array.isArray(scenesInput) || scenesInput.length === 0) throw new Error('buildOfficialGoldenCorpusArtifacts: scenes must be a non-empty array');
  const sceneById = new Map();
  for (let i = 0; i < scenesInput.length; i += 1) {
    const scene = scenesInput[i];
    if (!isPlainObject(scene)) throw new TypeError(`buildOfficialGoldenCorpusArtifacts: scenes[${i}] must be an object`);
    const id = safeGet(scene, 'id');
    if (!OFFICIAL_GOLDEN_SCENES.includes(id)) throw new Error(`buildOfficialGoldenCorpusArtifacts: unknown scene id ${JSON.stringify(id)}`);
    if (sceneById.has(id)) throw new Error(`buildOfficialGoldenCorpusArtifacts: duplicate scene id ${JSON.stringify(id)}`);
    sceneById.set(id, scene);
  }
  const orderedSceneIds = OFFICIAL_GOLDEN_SCENES.filter((id) => sceneById.has(id));

  const filesMap = new Map();
  const corpusScenes = [];
  for (const sceneId of orderedSceneIds) {
    const scene = sceneById.get(sceneId);
    const urlPath = safeGet(scene, 'urlPath');
    const rootSelector = safeGet(scene, 'rootSelector');
    const primeFrames = safeGet(scene, 'primeFrames');
    const postFreezeFrames = safeGet(scene, 'postFreezeFrames');
    const frozenState = safeGet(scene, 'frozenState');
    const mapping = safeGet(scene, 'mapping');
    const expectedReadback = safeGet(scene, 'expectedReadback');
    if (!isNonEmptyString(urlPath) || !urlPath.startsWith('/')) throw new Error(`scene ${sceneId}: urlPath must start with /`);
    if (!isNonEmptyString(rootSelector)) throw new Error(`scene ${sceneId}: rootSelector must be a non-empty string`);
    if (!isNonNegInt(primeFrames) || !isNonNegInt(postFreezeFrames)) throw new Error(`scene ${sceneId}: primeFrames/postFreezeFrames must be non-negative integers`);
    if (!isPlainObject(frozenState) || !isPlainObject(mapping) || !isPlainObject(expectedReadback)) {
      throw new Error(`scene ${sceneId}: frozenState/mapping/expectedReadback must be objects`);
    }
    const perDprInput = safeGet(scene, 'perDpr');
    if (!isPlainObject(perDprInput)) throw new Error(`scene ${sceneId}: perDpr must be an object`);
    const perDprSummary = {};
    for (const dpr of dprs) {
      let entry = null;
      if (hasOwn(perDprInput, String(dpr))) entry = safeGet(perDprInput, String(dpr));
      else if (hasOwn(perDprInput, dpr)) entry = safeGet(perDprInput, dpr);
      if (!isPlainObject(entry)) throw new Error(`scene ${sceneId}: perDpr[${dpr}] missing`);
      const metadata = hasOwn(entry, 'metadata') ? safeGet(entry, 'metadata') : UNREADABLE;
      const screenshot = hasOwn(entry, 'screenshot') ? safeGet(entry, 'screenshot') : UNREADABLE;
      if (!isPlainObject(metadata)) throw new Error(`scene ${sceneId} DPR${dpr}: metadata must be a plain object`);
      if (!(Buffer.isBuffer(screenshot) || screenshot instanceof Uint8Array)) {
        throw new Error(`scene ${sceneId} DPR${dpr}: screenshot must be a Buffer/Uint8Array PNG`);
      }
      const shotBuf = Buffer.isBuffer(screenshot) ? screenshot : Buffer.from(screenshot);
      const metaCheck = validateSceneMetadata(sceneId, dpr, metadata, { viewport: { width: vw, height: vh }, seed });
      if (!metaCheck.ok) {
        throw new Error(`scene ${sceneId} DPR${dpr}: invalid metadata: ${metaCheck.errors.slice(0, 6).map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')}`);
      }
      const dims = computePngDimensions(shotBuf);
      if (dims.width !== vw * dpr || dims.height !== vh * dpr) {
        throw new Error(`scene ${sceneId} DPR${dpr}: PNG dims ${dims.width}x${dims.height} != expected ${vw * dpr}x${vh * dpr}`);
      }
      const metaDoc = deepClonePlain(metadata);
      const metaRel = `${sceneId}/dpr${dpr}/metadata.json`;
      const shotRel = `${sceneId}/dpr${dpr}/golden.png`;
      filesMap.set(metaRel, serializeJson(metaDoc));
      filesMap.set(shotRel, shotBuf);
      perDprSummary[String(dpr)] = {
        metadataFile: metaRel,
        screenshotFile: shotRel,
        screenshot: { width: dims.width, height: dims.height, devicePixelRatio: dpr },
        counts: deepClonePlain(safeGet(metaDoc, 'counts')),
      };
    }
    corpusScenes.push({
      id: sceneId,
      urlPath,
      rootSelector,
      primeFrames,
      postFreezeFrames,
      frozenState: deepClonePlain(frozenState),
      mapping: deepClonePlain(mapping),
      expectedReadback: deepClonePlain(expectedReadback),
      perDpr: perDprSummary,
    });
  }

  const corpusDoc = {
    schemaVersion: OFFICIAL_GOLDEN_SCHEMA_VERSION,
    kind: 'audit-m1-official-golden-corpus',
    goldenKind,
    goldenProvenance: M1_GOLDEN_PROVENANCE,
    goldenSource,
    seed,
    viewport: { width: vw, height: vh },
    dprs,
    source,
    scenes: corpusScenes,
  };
  filesMap.set('environment.json', serializeJson(environmentDoc));
  filesMap.set('corpus.json', serializeJson(corpusDoc));

  const entries = [...filesMap.keys()].sort().map((rel) => ({ path: rel, data: filesMap.get(rel) }));
  const hashes = buildContentHashes(entries);

  const manifest = {
    schemaVersion: OFFICIAL_GOLDEN_SCHEMA_VERSION,
    kind: 'audit-m1-official-golden-corpus',
    goldenKind,
    goldenProvenance: M1_GOLDEN_PROVENANCE,
    goldenSource,
    corpusHash: hashes.corpusHash,
    capturedAt: isNonEmptyString(capturedAt) ? capturedAt : new Date().toISOString(),
    seed,
    viewport: { width: vw, height: vh },
    dprs,
    scenes: orderedSceneIds.slice(),
    source: deepClonePlain(source),
    environmentFile: 'environment.json',
    corpusFile: 'corpus.json',
    hashesFile: 'hashes.json',
    files: Object.keys(hashes.files).sort().map((rel) => ({ path: rel, sha256: hashes.files[rel].sha256, bytes: hashes.files[rel].bytes })),
    environmentFormalCheck: {
      ok: formalEnvCheck.ok,
      errors: deepClonePlain(formalEnvCheck.errors),
      warnings: Array.isArray(formalEnvCheck.warnings) ? formalEnvCheck.warnings.slice() : [],
      derived: deepClonePlain(formalEnvCheck.derived),
    },
    generator: generator === null || generator === undefined ? null : deepClonePlain(generator),
    run: run === null || run === undefined ? null : deepClonePlain(run),
  };

  return { files: entries, hashes, corpus: corpusDoc, manifest, formalEnvCheck, goldenKind };
}

export function writeOfficialGoldenCorpusFiles(outDir, artifacts) {
  if (!isNonEmptyString(outDir)) throw new TypeError('writeOfficialGoldenCorpusFiles: outDir must be a non-empty string');
  if (!isPlainObject(artifacts)) throw new TypeError('writeOfficialGoldenCorpusFiles: artifacts must be an object');
  const files = safeGet(artifacts, 'files');
  const hashes = safeGet(artifacts, 'hashes');
  const manifest = safeGet(artifacts, 'manifest');
  if (!Array.isArray(files) || files.length === 0) throw new TypeError('writeOfficialGoldenCorpusFiles: artifacts.files must be a non-empty array');
  if (!isPlainObject(hashes) || !isPlainObject(manifest)) throw new TypeError('writeOfficialGoldenCorpusFiles: artifacts.hashes/manifest missing');
  const root = path.resolve(outDir);
  fs.mkdirSync(root, { recursive: true });
  const written = [];
  const writeRel = (rel, data) => {
    const safeRel = normalizeCorpusRelPath(rel);
    const target = path.resolve(root, ...safeRel.split('/'));
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`refusing to write outside corpus dir: ${rel}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    fs.writeFileSync(target, buf);
    written.push(safeRel);
  };
  for (const entry of files) {
    if (!isPlainObject(entry)) throw new TypeError('writeOfficialGoldenCorpusFiles: file entry must be an object');
    writeRel(safeGet(entry, 'path'), safeGet(entry, 'data'));
  }
  writeRel('hashes.json', `${JSON.stringify(hashes, null, 2)}\n`);
  writeRel('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  return written.sort();
}

// --------------------------------------------------------------- corpus verification

// Pure Node verification of an official golden corpus directory. Fail-closed:
// missing/extra/tampered files, corpusHash mismatch, invalid manifest/env/
// metadata/PNG, or a corpus that does not claim goldenKind 'official-golden'
// with a formal-clean environment all yield ok=false with coded errors.
export function verifyOfficialGoldenCorpus(corpusDir) {
  const errors = [];
  const err = (code, p, message) => errors.push({ code, path: p, message });
  const emptyResult = () => ({ ok: false, errors, corpusHash: null, manifest: null, hashes: null, corpus: null, environment: null, scenes: null });
  if (!isNonEmptyString(corpusDir)) {
    err('invalid-arg', '$', 'corpusDir must be a non-empty string');
    return emptyResult();
  }
  const root = path.resolve(corpusDir);
  let stat = null;
  try { stat = fs.statSync(root); } catch { /* missing */ }
  if (!stat || !stat.isDirectory()) {
    err('missing-dir', '$', `corpus dir not found: ${corpusDir}`);
    return emptyResult();
  }
  const readJson = (rel) => {
    const target = path.join(root, ...rel.split('/'));
    let text;
    try { text = fs.readFileSync(target, 'utf8'); } catch (e) { err('missing-file', rel, `cannot read ${rel}: ${e && e.message ? e.message : String(e)}`); return null; }
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { err('invalid-json', rel, `invalid JSON in ${rel}: ${e && e.message ? e.message : String(e)}`); return null; }
    if (!isPlainObject(parsed)) { err('invalid-json', rel, `${rel} must contain a JSON object`); return null; }
    return parsed;
  };

  const hashes = readJson('hashes.json');
  const manifest = readJson('manifest.json');
  const corpus = readJson('corpus.json');
  const environment = readJson('environment.json');

  // --- hashes.json + content files ---
  let verifiedFiles = null;
  if (hashes) {
    if (safeGet(hashes, 'algorithm') !== 'sha256') err('invalid-hashes', 'hashes.algorithm', 'hashes.algorithm must be "sha256"');
    const filesField = safeGet(hashes, 'files');
    if (!isPlainObject(filesField)) {
      err('invalid-hashes', 'hashes.files', 'hashes.files must be an object');
    } else {
      verifiedFiles = {};
      const rels = Object.keys(filesField);
      if (rels.length === 0) err('invalid-hashes', 'hashes.files', 'hashes.files must not be empty');
      for (const rel of rels) {
        try { normalizeCorpusRelPath(rel); } catch (e) { err('invalid-path', `hashes.files.${rel}`, e.message); continue; }
        const entry = safeGet(filesField, rel);
        if (!isPlainObject(entry)) { err('invalid-hashes', `hashes.files.${rel}`, 'file entry must be an object'); continue; }
        const sha = safeGet(entry, 'sha256');
        const bytes = safeGet(entry, 'bytes');
        if (!isHex64(sha)) { err('invalid-hashes', `hashes.files.${rel}.sha256`, 'sha256 must be 64 lowercase hex chars'); continue; }
        if (!isNonNegInt(bytes)) { err('invalid-hashes', `hashes.files.${rel}.bytes`, 'bytes must be a non-negative integer'); continue; }
        const target = path.resolve(root, ...rel.split('/'));
        if (!target.startsWith(root + path.sep)) { err('invalid-path', `hashes.files.${rel}`, 'resolves outside corpus dir'); continue; }
        let buf;
        try { buf = fs.readFileSync(target); } catch { err('missing-file', rel, `listed file missing: ${rel}`); continue; }
        const actualSha = sha256Hex(buf);
        if (actualSha !== sha) err('hash-mismatch', rel, `sha256 mismatch for ${rel}: manifest=${sha}, actual=${actualSha}`);
        if (buf.byteLength !== bytes) err('hash-mismatch', rel, `byte length mismatch for ${rel}: manifest=${bytes}, actual=${buf.byteLength}`);
        verifiedFiles[rel] = { sha256: actualSha, bytes: buf.byteLength, buffer: buf };
      }
      if (errors.length === 0) {
        try {
          const computed = computeCorpusHashFromFiles(Object.fromEntries(Object.entries(verifiedFiles).map(([rel, v]) => [rel, { sha256: v.sha256 }])));
          if (safeGet(hashes, 'corpusHash') !== computed) {
            err('corpus-hash-mismatch', 'hashes.corpusHash', `corpusHash mismatch: declared=${JSON.stringify(safeGet(hashes, 'corpusHash'))}, computed=${computed}`);
          }
        } catch (e) {
          err('corpus-hash-mismatch', 'hashes.corpusHash', e && e.message ? e.message : String(e));
        }
      }
    }
  }

  const getVerified = (rel) => (verifiedFiles && hasOwn(verifiedFiles, rel) ? verifiedFiles[rel] : null);
  if (verifiedFiles) {
    for (const required of ['corpus.json', 'environment.json']) {
      if (!getVerified(required)) err('missing-file', required, `required content file missing from hashes/files: ${required}`);
    }
  }

  // --- environment ---
  let envOk = false;
  if (environment) {
    const envCheck = validateM1FormalEnvManifest(environment);
    envOk = envCheck.ok;
    if (!envCheck.ok) {
      for (const e of envCheck.errors) err('env-invalid', `environment.${e.path === '$' ? '' : e.path}`, e.message);
    }
  }

  // --- manifest <-> hashes/corpus cross-checks ---
  if (manifest && hashes) {
    if (safeGet(manifest, 'schemaVersion') !== OFFICIAL_GOLDEN_SCHEMA_VERSION) err('invalid-manifest', 'manifest.schemaVersion', `schemaVersion must be ${OFFICIAL_GOLDEN_SCHEMA_VERSION}`);
    if (safeGet(manifest, 'kind') !== 'audit-m1-official-golden-corpus') err('invalid-manifest', 'manifest.kind', 'kind must be audit-m1-official-golden-corpus');
    if (safeGet(manifest, 'goldenKind') !== OFFICIAL_GOLDEN_KIND) err('golden-kind-invalid', 'manifest.goldenKind', `manifest.goldenKind must be ${JSON.stringify(OFFICIAL_GOLDEN_KIND)} (got ${JSON.stringify(safeGet(manifest, 'goldenKind'))})`);
    if (safeGet(manifest, 'goldenProvenance') !== M1_GOLDEN_PROVENANCE) err('golden-provenance-invalid', 'manifest.goldenProvenance', `manifest.goldenProvenance must be ${JSON.stringify(M1_GOLDEN_PROVENANCE)}`);
    if (!isNonEmptyString(safeGet(manifest, 'goldenSource'))) err('invalid-manifest', 'manifest.goldenSource', 'goldenSource must be a non-empty string');
    if (safeGet(manifest, 'corpusHash') !== safeGet(hashes, 'corpusHash')) err('corpus-hash-mismatch', 'manifest.corpusHash', 'manifest.corpusHash must equal hashes.corpusHash');
    const envCheckField = safeGet(manifest, 'environmentFormalCheck');
    if (!isPlainObject(envCheckField) || safeGet(envCheckField, 'ok') !== true) err('invalid-manifest', 'manifest.environmentFormalCheck', 'manifest.environmentFormalCheck.ok must be true for an official golden');
    const manifestFiles = safeGet(manifest, 'files');
    const hashesFiles = safeGet(hashes, 'files');
    if (Array.isArray(manifestFiles) && isPlainObject(hashesFiles)) {
      const listed = new Map();
      for (const f of manifestFiles) {
        if (!isPlainObject(f)) { err('invalid-manifest', 'manifest.files', 'manifest.files entry must be an object'); continue; }
        listed.set(safeGet(f, 'path'), f);
      }
      for (const rel of Object.keys(hashesFiles)) {
        if (!listed.has(rel)) { err('manifest-files-mismatch', `manifest.files.${rel}`, `manifest.files missing ${rel}`); continue; }
        const mf = listed.get(rel);
        const hf = safeGet(hashesFiles, rel);
        if (safeGet(mf, 'sha256') !== safeGet(hf, 'sha256') || safeGet(mf, 'bytes') !== safeGet(hf, 'bytes')) {
          err('manifest-files-mismatch', `manifest.files.${rel}`, `manifest.files entry for ${rel} does not match hashes.json`);
        }
      }
      if (listed.size !== Object.keys(hashesFiles).length) err('manifest-files-mismatch', 'manifest.files', 'manifest.files has entries not present in hashes.json');
    }
  }

  // --- corpus + scenes ---
  let loadedScenes = null;
  if (corpus && manifest && environment) {
    if (safeGet(corpus, 'schemaVersion') !== OFFICIAL_GOLDEN_SCHEMA_VERSION) err('invalid-corpus', 'corpus.schemaVersion', `schemaVersion must be ${OFFICIAL_GOLDEN_SCHEMA_VERSION}`);
    if (safeGet(corpus, 'kind') !== 'audit-m1-official-golden-corpus') err('invalid-corpus', 'corpus.kind', 'corpus.kind invalid');
    if (safeGet(corpus, 'goldenKind') !== OFFICIAL_GOLDEN_KIND) err('golden-kind-invalid', 'corpus.goldenKind', `corpus.goldenKind must be ${JSON.stringify(OFFICIAL_GOLDEN_KIND)}`);
    if (safeGet(corpus, 'goldenProvenance') !== M1_GOLDEN_PROVENANCE) err('golden-provenance-invalid', 'corpus.goldenProvenance', 'corpus.goldenProvenance invalid');
    if (safeGet(corpus, 'goldenSource') !== safeGet(manifest, 'goldenSource')) err('invalid-corpus', 'corpus.goldenSource', 'corpus.goldenSource must equal manifest.goldenSource');
    const seed = safeGet(corpus, 'seed');
    if (!(isPositiveInt(seed) && seed <= 0xffffffff)) err('invalid-corpus', 'corpus.seed', 'corpus.seed must be a uint32 integer');
    if (safeGet(manifest, 'seed') !== seed) err('invalid-corpus', 'manifest.seed', 'manifest.seed must equal corpus.seed');
    const viewport = safeGet(corpus, 'viewport');
    let vw = OFFICIAL_GOLDEN_VIEWPORT.width;
    let vh = OFFICIAL_GOLDEN_VIEWPORT.height;
    if (!isPlainObject(viewport) || safeGet(viewport, 'width') !== vw || safeGet(viewport, 'height') !== vh) {
      err('invalid-corpus', 'corpus.viewport', `corpus.viewport must be ${vw}x${vh}`);
    }
    const envVp = safeGet(environment, 'viewport');
    if (!isPlainObject(envVp) || safeGet(envVp, 'width') !== vw || safeGet(envVp, 'height') !== vh) err('env-invalid', 'environment.viewport', 'environment.viewport must match corpus viewport');
    const envDprs = safeGet(environment, 'dprs');
    if (!Array.isArray(envDprs) || !envDprs.includes(1) || !envDprs.includes(2)) err('env-invalid', 'environment.dprs', 'environment.dprs must include DPR=1 and DPR=2');
    const dprs = safeGet(corpus, 'dprs');
    if (!Array.isArray(dprs) || dprs.length !== 2 || !dprs.includes(1) || !dprs.includes(2)) err('invalid-corpus', 'corpus.dprs', 'corpus.dprs must be [1, 2]');
    const sceneList = safeGet(corpus, 'scenes');
    if (!Array.isArray(sceneList) || sceneList.length === 0) {
      err('invalid-corpus', 'corpus.scenes', 'corpus.scenes must be a non-empty array');
    } else {
      const sceneIds = [];
      for (let i = 0; i < sceneList.length; i += 1) {
        const s = sceneList[i];
        if (!isPlainObject(s)) { err('invalid-corpus', `corpus.scenes[${i}]`, 'scene entry must be an object'); continue; }
        const id = safeGet(s, 'id');
        if (!OFFICIAL_GOLDEN_SCENES.includes(id)) { err('invalid-corpus', `corpus.scenes[${i}].id`, `unknown scene id ${JSON.stringify(id)}`); continue; }
        if (sceneIds.includes(id)) { err('invalid-corpus', `corpus.scenes[${i}].id`, `duplicate scene id ${id}`); continue; }
        sceneIds.push(id);
      }
      const manifestScenes = safeGet(manifest, 'scenes');
      if (!Array.isArray(manifestScenes) || !deepEqualJson(manifestScenes, sceneIds)) err('invalid-manifest', 'manifest.scenes', 'manifest.scenes must equal corpus scene ids');
      loadedScenes = {};
      for (const id of sceneIds) {
        loadedScenes[id] = {};
        for (const dpr of OFFICIAL_GOLDEN_DPRS) {
          const metaRel = `${id}/dpr${dpr}/metadata.json`;
          const shotRel = `${id}/dpr${dpr}/golden.png`;
          const metaFile = getVerified(metaRel);
          const shotFile = getVerified(shotRel);
          if (!metaFile) { err('missing-file', metaRel, `required scene metadata missing: ${metaRel}`); continue; }
          if (!shotFile) { err('missing-file', shotRel, `required scene screenshot missing: ${shotRel}`); continue; }
          let metadata = null;
          try { metadata = JSON.parse(metaFile.buffer.toString('utf8')); } catch { err('invalid-json', metaRel, `invalid JSON in ${metaRel}`); continue; }
          const metaCheck = validateSceneMetadata(id, dpr, metadata, { viewport: { width: vw, height: vh }, seed });
          if (!metaCheck.ok) {
            for (const e of metaCheck.errors) err('metadata-invalid', `${metaRel}.${e.path}`, e.message);
            continue;
          }
          let dims = null;
          try { dims = computePngDimensions(shotFile.buffer); } catch (e) { err('png-invalid', shotRel, e && e.message ? e.message : String(e)); continue; }
          if (dims.width !== vw * dpr || dims.height !== vh * dpr) {
            err('png-invalid', shotRel, `PNG dims ${dims.width}x${dims.height} != ${vw * dpr}x${vh * dpr}`);
          }
          loadedScenes[id][String(dpr)] = {
            metadata,
            screenshot: { path: shotRel, sha256: shotFile.sha256, bytes: shotFile.bytes, width: dims.width, height: dims.height },
          };
        }
      }
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    errors,
    corpusHash: ok ? safeGet(hashes, 'corpusHash') : null,
    manifest: ok ? manifest : (manifest || null),
    hashes: ok ? hashes : (hashes || null),
    corpus: ok ? corpus : (corpus || null),
    environment: ok ? environment : (envOk && environment ? environment : (environment || null)),
    scenes: ok ? loadedScenes : null,
  };
}

// Writes the corpus, self-verifies it with verifyOfficialGoldenCorpus, and
// only writes M335-OFFICIAL-GOLDEN.md AFTER verification succeeds with the
// real verify result. On failure the summary is never written and any stale
// M335-OFFICIAL-GOLDEN.md from an earlier run in the same out-dir is removed,
// so a failed corpus cannot leave behind a summary claiming self-verification
// ok=true (the caller writes capture-failure.json and exits 1).
export function finalizeOfficialGoldenCorpus(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('finalizeOfficialGoldenCorpus: options must be a plain object');
  const readOwn = (key) => {
    if (!hasOwn(options, key)) return undefined;
    const value = safeGet(options, key);
    if (value === UNREADABLE) throw new TypeError(`finalizeOfficialGoldenCorpus: options.${key} unreadable`);
    return value;
  };
  const outDir = readOwn('outDir');
  const artifacts = readOwn('artifacts');
  const results = readOwn('results');
  if (!isNonEmptyString(outDir)) throw new TypeError('finalizeOfficialGoldenCorpus: outDir must be a non-empty string');
  if (!isPlainObject(artifacts)) throw new TypeError('finalizeOfficialGoldenCorpus: artifacts must be a plain object');
  if (!isPlainObject(results)) throw new TypeError('finalizeOfficialGoldenCorpus: results must be a plain object');
  const summaryPath = path.join(outDir, 'M335-OFFICIAL-GOLDEN.md');
  writeOfficialGoldenCorpusFiles(outDir, artifacts);
  const verify = verifyOfficialGoldenCorpus(outDir);
  const declaredCorpusHash = isPlainObject(artifacts.hashes) ? safeGet(artifacts.hashes, 'corpusHash') : undefined;
  let failure = null;
  if (!verify.ok) {
    failure = {
      code: 'self-verify-failed',
      blocker: verify.errors.map((e) => `${e.code}@${e.path}`).join(', '),
      verifyErrors: verify.errors,
    };
  } else if (verify.corpusHash !== declaredCorpusHash) {
    failure = { code: 'self-verify-failed', blocker: 'corpusHash drift after write', verifyErrors: [] };
  }
  if (failure) {
    try { fs.rmSync(summaryPath, { force: true }); } catch { /* ignore */ }
    return { ok: false, verify, failure, summaryPath: null };
  }
  const summary = buildSummaryMarkdown({ artifacts, verify, results, outDir });
  fs.writeFileSync(summaryPath, summary, 'utf8');
  return { ok: true, verify, failure: null, summaryPath };
}

// --------------------------------------------------------------- in-page collectors (serialized into the page)

// Runs inside the original page via page.evaluate. Reads WebGL GPU fingerprint,
// system/loaded fonts, CSS font stacks (--font-ui/--font-display/--font-num)
// and canvas measureText advance fingerprints. Pure page code (no Node).
async function collectEnvironmentInPage(families) {
  const gl = document.createElement('canvas').getContext('webgl2');
  let gpu = { vendor: null, renderer: null, unmaskedVendor: null, unmaskedRenderer: null };
  const webgl2 = Boolean(gl);
  if (gl) {
    const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
    gpu = {
      vendor: gl.getParameter(gl.VENDOR),
      renderer: gl.getParameter(gl.RENDERER),
      unmaskedVendor: debugExt ? gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) : null,
      unmaskedRenderer: debugExt ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) : null,
    };
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
  }
  let loaded = [];
  try {
    await document.fonts.ready;
    loaded = Array.from(document.fonts).map((f) => f.family);
  } catch (err) { loaded = []; }
  const rootCs = getComputedStyle(document.documentElement);
  const cssFontVars = {
    fontUi: (rootCs.getPropertyValue('--font-ui') || '').trim(),
    fontDisplay: (rootCs.getPropertyValue('--font-display') || '').trim(),
    fontNum: (rootCs.getPropertyValue('--font-num') || '').trim(),
  };
  const wanted = Array.isArray(families) ? families.filter((fam) => loaded.some((f) => String(f).toLowerCase() === String(fam).toLowerCase())) : [];
  const probeText = 'M335-font-fingerprint-0123456789iIl1 皇室战争';
  const ctx = document.createElement('canvas').getContext('2d');
  const round4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v);
  const canvasAdvanceFingerprints = [];
  for (const [key, stack] of [['ui', cssFontVars.fontUi], ['num', cssFontVars.fontNum], ['display', cssFontVars.fontDisplay]]) {
    if (!stack) continue;
    try {
      ctx.font = `600 24px ${stack}`;
      canvasAdvanceFingerprints.push({ key, font: ctx.font, probe: probeText, advance: round4(ctx.measureText(probeText).width) });
    } catch (err) {
      canvasAdvanceFingerprints.push({ key, font: null, probe: probeText, advance: null });
    }
  }
  return {
    ua: navigator.userAgent,
    platform: navigator.platform,
    gpu,
    webgl2,
    loadedFamilies: Array.from(new Set(loaded)).sort(),
    wantedFamilies: wanted,
    cssFontVars,
    canvasAdvanceFingerprints,
    dprNow: window.devicePixelRatio || 1,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  };
}

// Runs inside the frozen original page via page.evaluate. Measures original
// DOM boxes (getBoundingClientRect) and per-text-node tight glyph rects
// (Range.getClientRects) in viewport CSS px, with computed font metrics
// baseline (canvas fontBoundingBoxAscent) and overflow-ancestor clip rects.
// Fully clipped text is disclosed in clippedTextBoxes and excluded from
// textBoxes (so ink/inkMass/paint masking never sees empty clipped rects).
async function collectSceneMetadataInPage(arg) {
  const sceneId = arg.sceneId;
  const rootSelector = arg.rootSelector;
  const viewport = arg.viewport;
  try { await document.fonts.ready; } catch (err) { /* no @font-face is fine */ }
  const doc = document;
  const round4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v);
  const tuple = (r) => [round4(r.left), round4(r.top), round4(r.width), round4(r.height)];
  const root = doc.querySelector(rootSelector);
  if (!root) throw new Error(`M335 metadata: root ${rootSelector} not found`);
  const pathOf = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur !== root) {
      let part = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (cur.id) {
        part += `#${cur.id}`;
      } else if (parent) {
        let idx = 0;
        let total = 0;
        for (const child of parent.children) {
          if (child.tagName === cur.tagName) {
            total += 1;
            if (child === cur) idx = total;
          }
        }
        if (total > 1) part += `:nth-of-type(${idx})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    const rootTag = root.tagName.toLowerCase() + (root.id ? `#${root.id}` : '');
    return [rootTag, ...parts].join(' > ');
  };

  // --- element boxes ---
  const boxes = [];
  const usedKeys = new Set();
  const pushBox = (el, fixedPath) => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return;
    const p = fixedPath || pathOf(el);
    let key = el.id ? `#${el.id}` : p;
    if (usedKeys.has(key)) {
      let n = 2;
      while (usedKeys.has(`${key}@${n}`)) n += 1;
      key = `${key}@${n}`;
    }
    usedKeys.add(key);
    const classAttr = el.getAttribute ? el.getAttribute('class') || '' : '';
    boxes.push({
      key,
      path: p,
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      classes: classAttr.trim() ? classAttr.trim().split(/\s+/) : [],
      rect: tuple(r),
      inViewport: r.right > 0 && r.bottom > 0 && r.left < viewport.width && r.top < viewport.height,
    });
  };
  pushBox(root, root.id ? `#${root.id}` : root.tagName.toLowerCase());
  for (const el of root.querySelectorAll('*')) pushBox(el);

  // --- per-text-node tight glyph rects ---
  const textBoxes = [];
  const clippedTextBoxes = [];
  const probeCtx = doc.createElement('canvas').getContext('2d');
  const clipToVisible = (rect, clipRects) => {
    let x0 = rect[0];
    let y0 = rect[1];
    let x1 = rect[0] + rect[2];
    let y1 = rect[1] + rect[3];
    x0 = Math.max(x0, 0); y0 = Math.max(y0, 0);
    x1 = Math.min(x1, viewport.width); y1 = Math.min(y1, viewport.height);
    for (const c of clipRects) {
      x0 = Math.max(x0, c[0]); y0 = Math.max(y0, c[1]);
      x1 = Math.min(x1, c[0] + c[2]); y1 = Math.min(y1, c[1] + c[3]);
    }
    if (!(x1 > x0 && y1 > y0)) return null;
    return [round4(x0), round4(y0), round4(x1 - x0), round4(y1 - y0)];
  };
  const textCountByParent = new Map();
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const raw = node.nodeValue || '';
    const text = raw.replace(/\s+/g, ' ').trim();
    if (text) {
      const parent = node.parentElement;
      if (parent && root.contains(parent)) {
        const cs = getComputedStyle(parent);
        if (cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse') {
          const range = doc.createRange();
          range.selectNodeContents(node);
          const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
          if (rawRects.length > 0) {
            let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
            const lineRects = [];
            for (const r of rawRects) {
              left = Math.min(left, r.left); top = Math.min(top, r.top);
              right = Math.max(right, r.right); bottom = Math.max(bottom, r.bottom);
              lineRects.push([round4(r.left), round4(r.top), round4(r.width), round4(r.height)]);
            }
            const textRect = [round4(left), round4(top), round4(right - left), round4(bottom - top)];
            const parentPath = pathOf(parent);
            const k = textCountByParent.get(parentPath) || 0;
            textCountByParent.set(parentPath, k + 1);
            const id = `${parentPath}::text[${k}]`;
            const pr = parent.getBoundingClientRect();
            const clipRects = [];
            for (let anc = parent; anc && anc !== doc.body; anc = anc.parentElement) {
              const acs = getComputedStyle(anc);
              if (acs.overflow !== 'visible' || acs.overflowX !== 'visible' || acs.overflowY !== 'visible') {
                const ar = anc.getBoundingClientRect();
                if (ar.width > 0 && ar.height > 0) clipRects.push(tuple(ar));
              }
            }
            const visibleTextRect = clipToVisible(textRect, clipRects);
            if (!visibleTextRect) {
              clippedTextBoxes.push({ id, path: parentPath, text, textRect, clipRects, reason: 'fully clipped by viewport/overflow ancestor' });
            } else {
              const fontSizeCss = parseFloat(cs.fontSize) || 16;
              let fontAscent = null;
              try {
                probeCtx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
                const m = probeCtx.measureText(text);
                if (typeof m.fontBoundingBoxAscent === 'number' && Number.isFinite(m.fontBoundingBoxAscent)) fontAscent = m.fontBoundingBoxAscent;
              } catch (err) { fontAscent = null; }
              const baselineCss = round4(textRect[1] + (fontAscent !== null ? fontAscent : fontSizeCss * 0.8));
              textBoxes.push({
                id,
                path: parentPath,
                tag: parent.tagName.toLowerCase(),
                text,
                x: round4(pr.left),
                y: round4(pr.top),
                width: round4(pr.width),
                height: round4(pr.height),
                textRect,
                lineRects,
                visibleTextRect,
                fontSizeCss: round4(fontSizeCss),
                fontFamily: cs.fontFamily,
                fontWeight: cs.fontWeight,
                fontStyle: cs.fontStyle,
                color: cs.color,
                letterSpacingCss: round4(parseFloat(cs.letterSpacing) || 0),
                baselineCss,
                textWidthCss: round4(textRect[2]),
                clipRects,
              });
            }
          }
        }
      }
    }
    node = walker.nextNode();
  }

  // --- canvas / frozen state readback ---
  const stage = doc.getElementById('stage');
  const stageRect = stage ? stage.getBoundingClientRect() : null;
  const g = window.__game;
  let rendererPixelRatio = null;
  try {
    if (g && g.arena && g.arena.renderer && typeof g.arena.renderer.getPixelRatio === 'function') rendererPixelRatio = g.arena.renderer.getPixelRatio();
  } catch (err) { rendererPixelRatio = null; }
  const canvasInfo = stage ? {
    id: 'stage',
    rect: stageRect ? tuple(stageRect) : null,
    width: stage.width,
    height: stage.height,
    cssWidth: round4(stageRect ? stageRect.width : 0),
    cssHeight: round4(stageRect ? stageRect.height : 0),
    devicePixelRatio: window.devicePixelRatio || 1,
    pixelRatio: Number.isFinite(rendererPixelRatio) ? round4(rendererPixelRatio) : round4(window.devicePixelRatio || 1),
    rendererPixelRatio: Number.isFinite(rendererPixelRatio) ? round4(rendererPixelRatio) : null,
  } : null;
  const textOf = (sel) => {
    const el = doc.querySelector(sel);
    if (!el) return null;
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return t;
  };
  const activeScreens = ['screen-title', 'screen-deck', 'screen-help', 'screen-settings', 'screen-battle', 'screen-result'].filter((id) => {
    const el = doc.getElementById(id);
    return Boolean(el && !el.hidden);
  });
  const domReadback = {
    activeScreens,
    timerText: textOf('#timer'),
    phaseLabel: textOf('#phase-label'),
    elixirRateText: textOf('#elixir-rate'),
    elixirCountText: textOf('#elixir-count'),
    elixirSegments: Array.from(doc.querySelectorAll('#elixir-bar i')).map((el) => round4(parseFloat(el.style.getPropertyValue('--p')) || 0)),
    enemyCrownsFilled: doc.querySelectorAll('#enemy-crowns .crown.filled').length,
    playerCrownsFilled: doc.querySelectorAll('#player-crowns .crown.filled').length,
    handCardCount: doc.querySelectorAll('#hand .hand-card').length,
    handCardIds: Array.from(doc.querySelectorAll('#hand .hand-card')).map((el) => el.dataset.cardId || null),
    nextCardId: doc.querySelector('#next-card .card') ? doc.querySelector('#next-card .card').dataset.cardId || null : null,
    deployHintHidden: doc.getElementById('deploy-hint') ? doc.getElementById('deploy-hint').hidden : null,
    countdownHidden: doc.getElementById('countdown') ? doc.getElementById('countdown').hidden : null,
    noticeHidden: doc.getElementById('notice') ? doc.getElementById('notice').hidden : null,
    loadingHidden: doc.getElementById('loading') ? doc.getElementById('loading').hidden : null,
    pauseModalHidden: doc.getElementById('pause-modal') ? doc.getElementById('pause-modal').hidden : null,
    deckCountText: textOf('#deck-count'),
    avgCostText: textOf('#avg-cost'),
    collectionCountText: textOf('#collection-count'),
    deckSlotCount: doc.querySelectorAll('#deck-slots .slot-card').length,
    collectionCardCount: doc.querySelectorAll('#card-collection .card').length,
    presetButtonCount: doc.querySelectorAll('#preset-list .preset-btn').length,
    deckScreenScrollTop: doc.getElementById('screen-deck') ? doc.getElementById('screen-deck').scrollTop : null,
    images: {
      total: doc.images.length,
      broken: Array.from(doc.images).filter((img) => img.complete && img.naturalWidth === 0).length,
    },
  };
  const hud = g && typeof g.getHud === 'function' ? g.getHud() : null;
  const vecToArray = (v) => (v && typeof v.toArray === 'function' ? v.toArray().map(round4) : null);
  const rt = window.__m335Runtime;
  const frozenState = {
    scene: sceneId,
    seed: rt ? rt.seed : null,
    runtimeNow: rt && typeof rt.now === 'function' ? round4(rt.now()) : null,
    runtimeStopped: rt && typeof rt.stopped === 'function' ? rt.stopped() : null,
    framesAdvanced: rt && typeof rt.frames === 'function' ? rt.frames() : null,
    game: g ? {
      phase: g.phase,
      paused: g.paused,
      time: round4(Number(g.time) || 0),
      menuTime: round4(Number(g.menuTime) || 0),
      countdown: round4(Number(g.countdown) || 0),
      timeLeft: round4(Number(g.timeLeft) || 0),
      elixir: Array.isArray(g.elixir) ? g.elixir.map(round4) : null,
      crowns: Array.isArray(g.crowns) ? g.crowns.slice() : null,
      selected: typeof g.selected === 'number' ? g.selected : null,
      difficulty: typeof g.difficulty === 'string' ? g.difficulty : null,
    } : null,
    hud: hud ? {
      phase: hud.phase,
      timeLeft: round4(hud.timeLeft),
      countdown: round4(hud.countdown),
      crowns: hud.crowns.slice(),
      elixir: hud.elixir.map(round4),
      elixirRate: hud.elixirRate,
      hand: hud.hand.map((c) => c.id),
      next: hud.next ? hud.next.id : null,
      selected: hud.selected,
      difficulty: hud.difficulty,
      towerHp: { player: hud.towerHp.player.slice(), enemy: hud.towerHp.enemy.slice() },
    } : null,
    arena: g && g.arena ? {
      riverTime: round4(Number(g.arena.riverTime) || 0),
      cameraPosition: g.arena.camera ? vecToArray(g.arena.camera.position) : null,
      cameraTarget: vecToArray(g.arena.cameraTarget),
    } : null,
    domReadback,
  };
  const freezeCssApplied = Boolean(doc.getElementById('m335-freeze-css'));
  return {
    schemaVersion: 'audit-m1-official-golden-capture/1',
    scene: sceneId,
    dpr: window.devicePixelRatio || 1,
    viewport: { width: viewport.width, height: viewport.height },
    window: {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      scrollX: round4(window.scrollX || 0),
      scrollY: round4(window.scrollY || 0),
    },
    canvas: canvasInfo,
    freezeCssApplied,
    counts: {
      boxes: boxes.length,
      textBoxes: textBoxes.length,
      textRects: textBoxes.reduce((n, t) => n + t.lineRects.length, 0),
      clippedTextBoxes: clippedTextBoxes.length,
    },
    boxes,
    textBoxes,
    clippedTextBoxes,
    frozenState,
  };
}

// --------------------------------------------------------------- Node browser orchestration

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
});

function resolveMainRoot() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return common ? path.dirname(common) : path.resolve(AUDIT_DIR, '..');
  } catch {
    return path.resolve(AUDIT_DIR, '..');
  }
}

function listActiveSlots(slotsDir) {
  if (!fs.existsSync(slotsDir)) return [];
  return activeSlotNames(fs.readdirSync(slotsDir));
}

async function acquireSlotLock({ mainRoot, pollMs, maxWaitMs, log }) {
  const slotsDir = path.join(mainRoot, '.team', 'slots');
  const chromeLockPath = path.join(mainRoot, '.team', 'chrome.lock');
  if (!fs.existsSync(slotsDir)) throw new Error(`slots dir missing: ${slotsDir}`);
  const startMs = Date.now();
  const pid = process.pid;
  for (;;) {
    const chromeLockExists = fs.existsSync(chromeLockPath);
    const activeBefore = listActiveSlots(slotsDir);
    if (!chromeLockExists && activeBefore.length < MAX_ACTIVE_SLOTS) {
      const name = `slot-audit-m335-official-golden-${pid}.lock`;
      const lockPath = path.join(slotsDir, name);
      const body = slotLockBody({ pid, start: new Date().toISOString() });
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, body, 'utf8');
        fs.closeSync(fd);
        fd = null;
      } catch (err) {
        if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
        if (err && err.code === 'EEXIST') throw new Error(`own stale slot file exists at ${lockPath}; refusing to overwrite`);
        throw err;
      }
      const activeAfter = listActiveSlots(slotsDir);
      if (activeAfter.length <= MAX_ACTIVE_SLOTS && !fs.existsSync(chromeLockPath)) {
        return {
          lockPath, lockName: name, slotsDir, chromeLockPath, pid, body,
          acquiredAt: new Date().toISOString(),
          waitedMs: Date.now() - startMs,
          activeSlotsBefore: activeBefore,
          activeSlotsAfter: activeAfter,
        };
      }
      fs.renameSync(lockPath, path.join(slotsDir, `released-${name}-${Date.now()}.lock`));
    }
    const waited = Date.now() - startMs;
    if (waited >= maxWaitMs) {
      throw new Error(`browser slot wait timed out after ${waited}ms: chrome.lock=${fs.existsSync(chromeLockPath)} activeSlots=${activeBefore.join(',')}`);
    }
    log(`waiting for slot (chrome.lock=${chromeLockExists}, activeSlots=${activeBefore.length}: ${activeBefore.join(', ')}); retry in ${pollMs}ms`);
    await sleep(pollMs);
  }
}

function releaseSlotLock(info) {
  if (!info || !fs.existsSync(info.lockPath)) return { released: false, reason: 'slot lock already missing' };
  const content = fs.readFileSync(info.lockPath, 'utf8');
  if (!shouldReleaseSlot({ content, pid: info.pid, task: SLOT_TASK })) {
    return { released: false, reason: 'slot lock content mismatch — left untouched' };
  }
  const targetName = `released-${info.lockName}-${Date.now()}.lock`;
  fs.renameSync(info.lockPath, path.join(info.slotsDir, targetName));
  return { released: true, renamedTo: targetName, lockExistsAfterRelease: fs.existsSync(info.lockPath) };
}

function countChromeProcesses() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split(/\r?\n/).filter((line) => /"chrome\.exe"/i.test(line)).length;
  } catch {
    return null;
  }
}

function resolveChromeExecutable(explicit) {
  const candidates = [
    explicit,
    process.env.CHROME || '',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function loadModules(mainRoot) {
  const candidates = [
    path.join(mainRoot, 'typora-wt-audit', 'package.json'),
    process.env.AUDIT_NODE_MODULES_DIR ? path.join(process.env.AUDIT_NODE_MODULES_DIR, 'playwright', 'package.json') : '',
  ].filter(Boolean);
  let lastErr = null;
  for (const marker of candidates) {
    try {
      const req = createRequire(marker);
      const playwright = req('playwright');
      return {
        chromium: playwright.chromium,
        versions: { playwright: req('playwright/package.json').version },
        resolvedFrom: marker,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`unable to resolve playwright from typora-wt-audit: ${lastErr && lastErr.message ? lastErr.message : String(lastErr)}`);
}

function startStaticServer({ rootDir }) {
  const resolvedRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const rel = decodeURIComponent(url.pathname === '/' ? '/game.html' : url.pathname);
      const target = path.resolve(resolvedRoot, `.${rel}`);
      if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
      const ext = path.extname(target).toLowerCase();
      if (!MIME[ext]) { res.writeHead(403); res.end('extension not served'); return; }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end('not found'); return; }
      const data = fs.readFileSync(target);
      res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': 'no-store', 'Content-Length': data.byteLength });
      res.end(data);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err && err.message ? err.message : err));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, origin: `http://127.0.0.1:${port}`, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

function guardLocalRoute(page) {
  return page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
}

async function pollUntil(check, { timeoutMs, intervalMs = 100, label }) {
  const start = Date.now();
  let lastError = null;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`poll timeout (${label}) after ${timeoutMs}ms${lastError ? `: ${lastError.message || lastError}` : ''}`);
    }
    await sleep(intervalMs);
  }
}

async function waitImagesSettled(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await page.evaluate(() => {
      const imgs = Array.from(document.images);
      const pathOf = (img) => {
        const raw = img.currentSrc || img.src || '(no-src)';
        try { return new URL(raw).pathname; } catch (err) { return raw; }
      };
      return {
        total: imgs.length,
        incomplete: imgs.filter((img) => !img.complete).length,
        broken: imgs.filter((img) => img.complete && img.naturalWidth === 0).map(pathOf),
      };
    });
    if (state.broken.length > 0) return { ok: false, ...state };
    if (state.incomplete === 0) return { ok: true, ...state };
    if (Date.now() >= deadline) return { ok: false, timeout: true, ...state };
    await sleep(50);
  }
}

function resolveGamePaths(args, mainRoot) {
  const candidates = [];
  if (args.gameDir) candidates.push(args.gameDir);
  if (process.env.AUDIT_GAMES_ROOT) candidates.push(path.join(process.env.AUDIT_GAMES_ROOT, GAME_ID));
  candidates.push(path.join(mainRoot, 'games', GAME_ID));
  candidates.push(path.join(AUDIT_DIR, '..', 'games', GAME_ID));
  let gameDir = null;
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, 'game.html')) && fs.existsSync(path.join(c, 'demo', 'game.js'))) {
      gameDir = path.resolve(c);
      break;
    }
  }
  if (!gameDir) throw new Error(`unable to locate original ${GAME_ID} game build (tried: ${candidates.filter(Boolean).join('; ')})`);
  let siteDir;
  let servedFrom;
  if (args.siteDir) {
    siteDir = path.resolve(args.siteDir);
    servedFrom = 'site';
  } else if (fs.existsSync(path.join(gameDir, 'site', 'game.html')) && fs.existsSync(path.join(gameDir, 'site', 'demo', 'game.js'))) {
    siteDir = path.join(gameDir, 'site');
    servedFrom = 'site';
  } else {
    siteDir = gameDir;
    servedFrom = 'repo-root';
  }
  for (const rel of ['game.html', 'demo/game.js', 'ui/game.css']) {
    if (!fs.existsSync(path.join(siteDir, ...rel.split('/')))) throw new Error(`original game site missing ${rel}: ${siteDir}`);
  }
  const hashRel = (rel) => sha256Hex(fs.readFileSync(path.join(siteDir, ...rel.split('/'))));
  const countDir = (rel, ext) => {
    try {
      return fs.readdirSync(path.join(siteDir, ...rel.split('/'))).filter((n) => n.toLowerCase().endsWith(ext)).length;
    } catch {
      return 0;
    }
  };
  let repoHead = null;
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gameDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (/^[0-9a-f]{7,64}$/.test(head)) repoHead = head;
  } catch { repoHead = null; }
  const source = {
    game: GAME_ID,
    entry: 'game.html',
    repoHead,
    gameHtmlSha256: hashRel('game.html'),
    gameJsSha256: hashRel('demo/game.js'),
    gameCssSha256: hashRel('ui/game.css'),
    glbCount: countDir('assets/models/generated', '.glb'),
    iconCount: countDir('assets/models/icons', '.png'),
    servedFrom,
  };
  return { gameDir, siteDir, source };
}

async function captureSceneDpr({ browser, origin, sceneSpec, dpr, shotPath, seed, wantEnv }) {
  const context = await browser.newContext({ viewport: { width: OFFICIAL_GOLDEN_VIEWPORT.width, height: OFFICIAL_GOLDEN_VIEWPORT.height }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const badResponses = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      let pathname = res.url();
      try { pathname = new URL(res.url()).pathname; } catch { /* keep raw */ }
      badResponses.push({ status: res.status(), path: pathname });
    }
  });
  await guardLocalRoute(page);
  await page.addInitScript({ content: buildRuntimeInitScript(seed) });
  await page.addInitScript({ content: buildEarlyFreezeCssScript() });
  try {
    await page.goto(`${origin}${sceneSpec.urlPath}`, { waitUntil: 'load', timeout: 60000 });
    await pollUntil(() => page.evaluate((sceneId) => {
      const g = window.__game;
      const rt = window.__m335Runtime;
      if (!g || !rt) return false;
      const loading = document.getElementById('loading');
      if (loading && !loading.hidden) return false;
      if (sceneId === 'battle') {
        const screen = document.getElementById('screen-battle');
        return g.phase !== 'menu' && Boolean(screen) && !screen.hidden;
      }
      const screen = document.getElementById('screen-deck');
      return g.phase === 'menu' && Boolean(screen) && !screen.hidden && document.querySelectorAll('#card-collection .card').length === 22 && document.querySelectorAll('#deck-slots .slot-card').length === 8;
    }, sceneSpec.id), { timeoutMs: 60000, intervalMs: 100, label: `boot ${sceneSpec.id} dpr${dpr}` });

    const clockCheck = await page.evaluate(() => ({
      runtimeNow: window.__m335Runtime.now(),
      performanceNow: performance.now(),
      pending: window.__m335Runtime.pendingCount(),
      frames: window.__m335Runtime.frames(),
    }));
    if (clockCheck.runtimeNow !== 0 || clockCheck.performanceNow !== 0) {
      throw new Error(`virtual clock not active before capture: ${JSON.stringify(clockCheck)}`);
    }
    if (clockCheck.frames !== 0) throw new Error(`frames advanced before priming: ${JSON.stringify(clockCheck)}`);

    let rawEnv = null;
    if (wantEnv) {
      await page.evaluate(async () => { try { await document.fonts.ready; } catch (err) { /* ignore */ } });
      rawEnv = await page.evaluate(collectEnvironmentInPage, FONT_PROBE_FAMILIES);
    }

    let images = await waitImagesSettled(page, 15000);
    if (!images.ok) throw new Error(`images not settled before capture: ${JSON.stringify(images)}`);

    const advances = [];
    for (let i = 0; i < sceneSpec.primeFrames; i += 1) {
      advances.push(await page.evaluate((ms) => window.__m335Runtime.advance(ms), FRAME_MS));
    }
    const freezeSummary = await page.evaluate(buildFreezeScript(sceneSpec.id));
    for (let i = 0; i < sceneSpec.postFreezeFrames; i += 1) {
      advances.push(await page.evaluate((ms) => window.__m335Runtime.advance(ms), FRAME_MS));
    }
    await page.evaluate(() => window.__m335Runtime.stop());

    images = await waitImagesSettled(page, 15000);
    if (!images.ok) throw new Error(`images not settled after freeze: ${JSON.stringify(images)}`);
    await page.evaluate(async () => { try { await document.fonts.ready; } catch (err) { /* ignore */ } });

    const readback = await page.evaluate(() => ({
      dpr: window.devicePixelRatio || 1,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      runtimeNow: window.__m335Runtime.now(),
      performanceNow: performance.now(),
      runtimeStopped: window.__m335Runtime.stopped(),
      runtimeFrames: window.__m335Runtime.frames(),
      pending: window.__m335Runtime.pendingCount(),
    }));
    let expectedNow = 0;
    for (let i = 0; i < sceneSpec.primeFrames + sceneSpec.postFreezeFrames; i += 1) expectedNow += FRAME_MS;
    if (readback.dpr !== dpr) throw new Error(`DPR readback mismatch: requested ${dpr}, got ${readback.dpr}`);
    if (readback.innerWidth !== OFFICIAL_GOLDEN_VIEWPORT.width || readback.innerHeight !== OFFICIAL_GOLDEN_VIEWPORT.height) {
      throw new Error(`viewport readback mismatch: ${JSON.stringify(readback)}`);
    }
    if (readback.runtimeStopped !== true) throw new Error('runtime not stopped before capture');
    if (readback.pending !== 0) throw new Error(`pending rAF callbacks remain after stop: ${readback.pending}`);
    if (readback.runtimeFrames !== sceneSpec.primeFrames + sceneSpec.postFreezeFrames) {
      throw new Error(`frame count mismatch: expected ${sceneSpec.primeFrames + sceneSpec.postFreezeFrames}, got ${readback.runtimeFrames}`);
    }
    if (Math.abs(readback.runtimeNow - expectedNow) > 1e-6 || Math.abs(readback.performanceNow - expectedNow) > 1e-6) {
      throw new Error(`virtual clock mismatch: ${JSON.stringify({ readback, expectedNow })}`);
    }

    const metadata = await page.evaluate(collectSceneMetadataInPage, { sceneId: sceneSpec.id, rootSelector: sceneSpec.rootSelector, viewport: OFFICIAL_GOLDEN_VIEWPORT });
    const mismatches = compareExpectedReadback(metadata, sceneSpec.expectedReadback);
    if (mismatches.length > 0) throw new Error(`frozen readback mismatch (${sceneSpec.id} dpr${dpr}): ${mismatches.join('; ')}`);
    if (sceneSpec.id === 'battle') {
      const handIds = metadata.frozenState.domReadback.handCardIds;
      if (!(handIds.length === 4) || handIds.some((x) => typeof x !== 'string' || !x)) throw new Error(`battle hand cards unresolved: ${JSON.stringify(handIds)}`);
      if (typeof metadata.frozenState.domReadback.nextCardId !== 'string' || !metadata.frozenState.domReadback.nextCardId) {
        throw new Error('battle next card unresolved');
      }
    }

    await page.screenshot({ path: shotPath, type: 'png' });
    const shotBuf = fs.readFileSync(shotPath);
    const dims = computePngDimensions(shotBuf);
    if (dims.width !== OFFICIAL_GOLDEN_VIEWPORT.width * dpr || dims.height !== OFFICIAL_GOLDEN_VIEWPORT.height * dpr) {
      throw new Error(`screenshot dimension mismatch: ${dims.width}x${dims.height} != ${OFFICIAL_GOLDEN_VIEWPORT.width * dpr}x${OFFICIAL_GOLDEN_VIEWPORT.height * dpr}`);
    }
    metadata.dpr = dpr;
    metadata.screenshot = { file: 'golden.png', width: dims.width, height: dims.height, devicePixelRatio: dpr };
    metadata.captureReadback = {
      advances: advances.map((a) => ({ ran: a.ran, pending: a.pending, frames: a.frames })),
      freezeSummary,
      clockCheck,
      runtimeFrames: readback.runtimeFrames,
      runtimeNow: round4(readback.runtimeNow),
    };
    return { metadata, rawEnv, pageErrors, consoleErrors, badResponses, screenshotPath: shotPath, screenshotSha256: sha256Hex(shotBuf), screenshotBytes: shotBuf.byteLength };
  } finally {
    await context.close();
  }
}

function buildSummaryMarkdown({ artifacts, verify, results, outDir }) {
  const manifest = artifacts.manifest;
  const corpus = artifacts.corpus;
  const env = JSON.parse(artifacts.files.find((f) => f.path === 'environment.json').data);
  const envCheck = artifacts.formalEnvCheck;
  const lines = [];
  lines.push('# M335 official golden capture — original clash-royale game page');
  lines.push('');
  lines.push(`- schemaVersion: ${manifest.schemaVersion}`);
  lines.push(`- goldenKind: ${manifest.goldenKind} (goldenProvenance: ${manifest.goldenProvenance})`);
  lines.push(`- corpusHash: ${manifest.corpusHash}`);
  lines.push(`- capturedAt: ${manifest.capturedAt}`);
  lines.push(`- seed: ${manifest.seed}; viewport: ${manifest.viewport.width}x${manifest.viewport.height}; dprs: ${manifest.dprs.join(', ')}`);
  lines.push(`- source: original built game games/${corpus.source.game} (${corpus.source.servedFrom}); repoHead=${corpus.source.repoHead || 'n/a'}; game.html=${corpus.source.gameHtmlSha256.slice(0, 12)}…; demo/game.js=${corpus.source.gameJsSha256.slice(0, 12)}…; ui/game.css=${corpus.source.gameCssSha256.slice(0, 12)}…; glb=${corpus.source.glbCount}; icons=${corpus.source.iconCount}`);
  lines.push(`- environment: os=${env.os.platform}/${env.os.arch}; chrome=${env.chrome.version} (headless=${env.chrome.headless}); gpu=${env.gpu && (env.gpu.unmaskedRenderer || env.gpu.renderer) || 'n/a'}`);
  lines.push(`- environmentFormalCheck (formal-env-manifest.mjs): ok=${envCheck.ok}${envCheck.ok ? '' : ` errors=${envCheck.errors.map((e) => `${e.code}@${e.path}`).join(', ')}`}`);
  lines.push(`- window: headless deterministic reference capture; windowValid=${results.windowValid}; exclusiveWindow=${results.exclusiveWindow}; chromeLockHeld=${results.chromeLockHeld}; slot=${results.slot ? results.slot.lockName : 'none'}; slotRelease=${JSON.stringify(results.cleanup.slotRelease)}; chrome.lock exists after run=${results.cleanup.chromeLockExistsAfterRun}`);
  lines.push(`- chromeCountBefore/AfterClose: ${results.cleanup.chromeCountBefore}/${results.cleanup.chromeCountAfterClose}; pageErrors=${results.pageErrors.length}; consoleErrors=${results.consoleErrors.length}; badResponses=${results.badResponses.length}`);
  lines.push(`- deterministic compositor flags: ${DETERMINISTIC_COMPOSITOR_FLAGS.join(' ')}; freeze CSS injected at init before first paint`);
  lines.push(`- self-verification (verifyOfficialGoldenCorpus): ok=${verify.ok}${verify.ok ? '' : ` errors=${verify.errors.map((e) => `${e.code}@${e.path}`).join(', ')}`}`);
  lines.push(`- capture duration observation only (NOT a timing gate): total ${results.captureDurationMsObservationOnly} ms`);
  lines.push('');
  lines.push('## Scenes (original game screens, NOT the mountIR synthetic preset)');
  lines.push('');
  for (const scene of corpus.scenes) {
    lines.push(`### scene: ${scene.id} — ${scene.urlPath} (root ${scene.rootSelector})`);
    lines.push(`- primeFrames=${scene.primeFrames}; postFreezeFrames=${scene.postFreezeFrames}; expectedReadback keys=${Object.keys(scene.expectedReadback).length}`);
    lines.push(`- preset mapping: ${scene.mapping.presetEquivalent || 'n/a'}`);
    for (const key of ['presetTimer', 'presetElixir', 'presetCrowns', 'presetHand', 'presetDeck', 'presetValues']) {
      if (scene.mapping[key]) lines.push(`  - ${key}: ${scene.mapping[key]}`);
    }
    lines.push('- differences (honest boundaries):');
    for (const d of scene.mapping.differences || []) lines.push(`  - ${d}`);
    for (const dpr of manifest.dprs) {
      const summary = scene.perDpr[String(dpr)];
      const shot = artifacts.files.find((f) => f.path === summary.screenshotFile);
      const shotHash = sha256Hex(shot.data);
      lines.push(`- DPR${dpr}: ${summary.screenshot.width}x${summary.screenshot.height} png sha256=${shotHash} bytes=${summary.screenshot.bytes}; boxes=${summary.counts.boxes}; textBoxes=${summary.counts.textBoxes}; textRects=${summary.counts.textRects}; clippedTextBoxes=${summary.counts.clippedTextBoxes}`);
    }
    lines.push('');
  }
  lines.push('## Files (sha256 in hashes.json; corpusHash over sorted "<sha256>  <path>\\n")');
  lines.push('');
  for (const f of manifest.files) lines.push(`- ${f.path}: ${f.sha256} (${f.bytes} B)`);
  lines.push('');
  lines.push('## Reproducibility');
  lines.push('');
  lines.push('- Re-run: `node tools/m1/official-golden-capture.mjs --out-dir out/m335-official-golden-rerun` in a fresh 1-slot window; compare `hashes.json` corpusHash and per-file sha256 with this corpus.');
  lines.push('- Verify without Chrome: `node tools/m1/official-golden-capture.mjs --verify out/m335-official-golden`');
  lines.push('- Golden is only official when formal-env check passes (win32 + Chrome major 159 + AMD D3D11 + font fingerprint) and verify reports ok=true.');
  lines.push('');
  lines.push('## Honest boundaries / next step');
  lines.push('');
  lines.push('- This is a deterministic non-exclusive reference capture (1 .team/slots slot, chrome.lock never held); windowValid=false — not a formal timing window.');
  lines.push('- Original game screens cannot replicate the mountIR synthetic preset scene 1:1 (see mapping/differences above); a future vsChrome formal run must render the original-compatible target scene and consume this corpus golden screenshot + textRects/boxes via buildGoldenEvidenceForAdapter / buildOfficialGoldenVsChromeArm (and assembleVisualEvidence golden override in visual-evidence-capture.mjs). Current dom-mirror vsChrome numbers remain reference-only.');
  lines.push('- Binary corpus stays gitignored under audit/out/ per repo convention (no large binaries committed); this tool + pure-Node tests are the committed deliverable.');
  lines.push('');
  return lines.join('\n');
}

async function runCapture(args) {
  const outDir = resolveOfficialGoldenOutDir(args.outDir, { allowReportsWrite: args.allowReportsWrite });
  const mainRoot = resolveMainRoot();
  const { gameDir, siteDir, source } = resolveGamePaths(args, mainRoot);
  fs.mkdirSync(outDir, { recursive: true });

  const modules = loadModules(mainRoot);
  const chromeExecutable = resolveChromeExecutable(args.chromePath);
  const chromeCountBefore = countChromeProcesses();
  const startedAt = new Date();

  const results = {
    windowDeclaration: '本机 Windows Chrome headless 非独占参考窗实采（占 1 个 .team/slots slot、不持 .team/chrome.lock）；把原版 clash-royale 页面驱动到确定性冻结状态采集 official golden 语料，非正式计时窗（windowValid=false）。',
    windowValid: false,
    exclusiveWindow: false,
    chromeLockHeld: false,
    chromeLockTouched: false,
    slot: null,
    cleanup: {},
    perScene: {},
    pageErrors: [],
    consoleErrors: [],
    badResponses: [],
    blockers: [],
    fatalError: null,
    rawEnv: null,
    captureDurationMsObservationOnly: 0,
  };

  let lockInfo = null;
  let serverHandle = null;
  let browser = null;
  try {
    lockInfo = await acquireSlotLock({
      mainRoot,
      pollMs: args.lockPollMs,
      maxWaitMs: args.lockMaxWaitMs,
      log: (m) => console.log(`[slot] ${m}`),
    });
    results.slot = {
      lockName: lockInfo.lockName,
      pid: lockInfo.pid,
      acquiredAt: lockInfo.acquiredAt,
      waitedMs: lockInfo.waitedMs,
      activeSlotsBefore: lockInfo.activeSlotsBefore,
      activeSlotsAfter: lockInfo.activeSlotsAfter,
      chromeLockHeld: false,
      lockScope: 'local-windows-.team/slots (non-exclusive deterministic reference capture)',
    };
    serverHandle = await startStaticServer({ rootDir: siteDir });
    console.log(`[http] serving original game site ${siteDir} at ${serverHandle.origin}`);
    const headless = true;
    const launchOptions = {
      headless,
      args: [
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-sync',
        '--no-first-run',
        '--metrics-recording-only',
        ...DETERMINISTIC_COMPOSITOR_FLAGS,
      ],
    };
    if (chromeExecutable) launchOptions.executablePath = chromeExecutable;
    browser = await modules.chromium.launch(launchOptions);
    results.browserVersion = browser.version();
    console.log(`[browser] Chrome/Chromium ${results.browserVersion} launched (1 instance total; headless=${headless})`);

    const captureStart = Date.now();
    const capturePlan = buildOfficialGoldenCapturePlan(args.scenes);
    for (const { sceneId, dpr, collectEnvironment } of capturePlan) {
      const spec = SCENE_SPECS[sceneId];
      if (!results.perScene[sceneId]) results.perScene[sceneId] = { dprs: {}, durationsMsObservationOnly: {} };
      const sceneEntry = results.perScene[sceneId];
      const t0 = Date.now();
      const shotPath = path.join(outDir, sceneId, `dpr${dpr}`, 'golden.png');
      fs.mkdirSync(path.dirname(shotPath), { recursive: true });
      console.log(`[capture] scene=${sceneId} DPR=${dpr}`);
      const cap = await captureSceneDpr({ browser, origin: serverHandle.origin, sceneSpec: spec, dpr, shotPath, seed: args.seed, wantEnv: collectEnvironment });
      sceneEntry.dprs[dpr] = cap;
      sceneEntry.durationsMsObservationOnly[String(dpr)] = Date.now() - t0;
      results.pageErrors.push(...cap.pageErrors.map((e) => `${sceneId}/dpr${dpr}: ${e}`));
      results.consoleErrors.push(...cap.consoleErrors.map((e) => `${sceneId}/dpr${dpr}: ${e}`));
      results.badResponses.push(...cap.badResponses.map((b) => ({ scene: sceneId, dpr, ...b })));
      if (cap.rawEnv) results.rawEnv = cap.rawEnv;
      console.log(`  -> boxes=${cap.metadata.counts.boxes} textBoxes=${cap.metadata.counts.textBoxes} textRects=${cap.metadata.counts.textRects} clippedTextBoxes=${cap.metadata.counts.clippedTextBoxes} png=${cap.metadata.screenshot.width}x${cap.metadata.screenshot.height} sha256=${cap.screenshotSha256.slice(0, 16)}…`);
    }
    results.captureDurationMsObservationOnly = Date.now() - captureStart;
  } catch (err) {
    results.fatalError = err && err.stack ? err.stack : String(err);
    console.error('[fatal]', results.fatalError);
  } finally {
    try { if (browser) await browser.close(); } catch (err) { console.error('[cleanup] browser.close error', err); }
    const deadline = Date.now() + 10000;
    while (chromeCountBefore !== null && Date.now() < deadline) {
      const nowCount = countChromeProcesses();
      if (nowCount === null || nowCount <= chromeCountBefore) break;
      await sleep(400);
    }
    const chromeCountAfterClose = countChromeProcesses();
    try { if (serverHandle) await serverHandle.close(); } catch { /* ignore */ }
    let slotRelease = { released: false };
    if (lockInfo) {
      try { slotRelease = releaseSlotLock(lockInfo); } catch (err) { slotRelease = { released: false, error: String(err) }; }
    }
    results.cleanup = {
      chromeCountBefore,
      chromeCountAfterClose,
      browserClosed: browser ? !browser.isConnected() : true,
      slotRelease,
      chromeLockExistsAfterRun: fs.existsSync(path.join(mainRoot, '.team', 'chrome.lock')),
    };
  }

  const failWrite = (code, extra = {}) => {
    try { fs.rmSync(path.join(outDir, 'M335-OFFICIAL-GOLDEN.md'), { force: true }); } catch { /* ignore */ }
    const payload = { schemaVersion: OFFICIAL_GOLDEN_SCHEMA_VERSION, ok: false, code, generatedAt: new Date().toISOString(), results, ...extra };
    try { fs.writeFileSync(path.join(outDir, 'capture-failure.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8'); } catch { /* ignore */ }
    console.error(`[fail] ${code}`);
    return 1;
  };

  if (results.fatalError) return failWrite('fatal-error');
  if (results.pageErrors.length > 0) return failWrite('page-errors');
  if (results.badResponses.length > 0) return failWrite('bad-responses');
  if (!results.rawEnv) return failWrite('missing-environment');

  const capturedDprs = [];
  const dprReadbacks = {};
  for (const dpr of OFFICIAL_GOLDEN_DPRS) {
    const battleEntry = results.perScene.battle && results.perScene.battle.dprs ? results.perScene.battle.dprs[dpr] : null;
    const fallbackEntry = battleEntry || (Object.values(results.perScene).map((s) => s.dprs[dpr]).find(Boolean));
    if (!fallbackEntry) continue;
    const meta = fallbackEntry.metadata;
    capturedDprs.push(dpr);
    dprReadbacks[dpr] = {
      devicePixelRatio: meta.window.devicePixelRatio,
      innerWidth: meta.window.innerWidth,
      innerHeight: meta.window.innerHeight,
      canvasBacking: { width: meta.canvas.width, height: meta.canvas.height },
      canvasCss: { width: meta.canvas.cssWidth, height: meta.canvas.cssHeight },
      rendererPixelRatio: meta.canvas.rendererPixelRatio,
      renderScale: round4(meta.canvas.width / OFFICIAL_GOLDEN_VIEWPORT.width),
    };
  }
  if (capturedDprs.length !== 2) return failWrite('missing-dpr');

  let environment;
  try {
    environment = buildOfficialGoldenEnvironment({
      rawEnv: results.rawEnv,
      chromeVersion: results.browserVersion,
      dprReadbacks,
      capturedDprs,
      headless: true,
    });
  } catch (err) {
    results.blockers.push({ arm: 'environment', error: String(err && err.message ? err.message : err) });
    return failWrite('environment-build-failed');
  }
  const envCheck = validateM1FormalEnvManifest(environment);
  results.environmentCheck = { ok: envCheck.ok, errors: envCheck.errors, derived: envCheck.derived };
  if (!envCheck.ok) {
    results.blockers.push({ arm: 'environment', error: `not formal-clean: ${envCheck.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')}` });
    console.error('[env] BLOCKER environment not formal-clean (corpus will be labelled nonformal-reference, exit 1):', envCheck.errors.map((e) => `${e.code}@${e.path}`).join(', '));
  }

  const sceneMaterials = [];
  for (const sceneId of args.scenes) {
    const spec = SCENE_SPECS[sceneId];
    const entry = results.perScene[sceneId];
    if (!entry || !entry.dprs[1] || !entry.dprs[2]) return failWrite('missing-scene-capture', { scene: sceneId });
    const perDpr = {};
    for (const dpr of OFFICIAL_GOLDEN_DPRS) {
      const cap = entry.dprs[dpr];
      perDpr[dpr] = { metadata: cap.metadata, screenshot: fs.readFileSync(cap.screenshotPath) };
    }
    sceneMaterials.push({
      id: sceneId,
      urlPath: spec.urlPath,
      rootSelector: spec.rootSelector,
      primeFrames: spec.primeFrames,
      postFreezeFrames: spec.postFreezeFrames,
      frozenState: spec.frozenState,
      mapping: spec.mapping,
      expectedReadback: spec.expectedReadback,
      perDpr,
    });
  }

  let artifacts;
  let finalized;
  try {
    artifacts = buildOfficialGoldenCorpusArtifacts({
      environment,
      scenes: sceneMaterials,
      source,
      seed: args.seed,
      capturedAt: new Date().toISOString(),
      run: {
        windowDeclaration: results.windowDeclaration,
        windowValid: false,
        exclusiveWindow: false,
        chromeLockHeld: false,
        chromeLockTouched: false,
        slot: results.slot,
        cleanup: results.cleanup,
        pageErrors: results.pageErrors,
        consoleErrors: results.consoleErrors,
        badResponses: results.badResponses,
        blockers: results.blockers,
        environmentCheck: results.environmentCheck,
        chromeExecutable: chromeExecutable || 'playwright-default',
        browserVersion: results.browserVersion,
        browserFlags: [...DETERMINISTIC_COMPOSITOR_FLAGS],
        modules: modules.versions,
        resolvedModulesFrom: modules.resolvedFrom,
        node: process.version,
        paths: { mainRoot, gameDir, siteDir, outDir },
        dprReadbacks,
        captureDurationsMsObservationOnly: {
          total: results.captureDurationMsObservationOnly,
          perScene: Object.fromEntries(Object.entries(results.perScene).map(([id, v]) => [id, v.durationsMsObservationOnly])),
          note: 'wall-clock observations only; NOT a timing gate (capture is a deterministic reference run, windowValid=false)',
        },
      },
      generator: {
        tool: 'tools/m1/official-golden-capture.mjs',
        schemaVersion: OFFICIAL_GOLDEN_SCHEMA_VERSION,
        node: process.version,
        playwright: modules.versions.playwright,
        chromeVersion: results.browserVersion,
        browserFlags: [...DETERMINISTIC_COMPOSITOR_FLAGS],
        lockPollMs: args.lockPollMs,
        lockMaxWaitMs: args.lockMaxWaitMs,
      },
    });
    finalized = finalizeOfficialGoldenCorpus({ outDir, artifacts, results });
  } catch (err) {
    results.fatalError = err && err.stack ? err.stack : String(err);
    results.blockers.push({ arm: 'artifacts', error: String(err && err.message ? err.message : err) });
    return failWrite('artifact-build-failed');
  }

  if (!finalized.ok) {
    results.blockers.push({ arm: 'self-verify', error: finalized.failure.blocker });
    return failWrite(finalized.failure.code, { verifyErrors: finalized.failure.verifyErrors });
  }

  const exitCode = envCheck.ok ? 0 : 1;
  console.log(`[done] goldenKind=${artifacts.goldenKind} corpusHash=${artifacts.hashes.corpusHash} out=${outDir} formalEnv=${envCheck.ok} exit=${exitCode}`);
  return exitCode;
}

function runVerifyCli(corpusDir) {
  const result = verifyOfficialGoldenCorpus(corpusDir);
  if (result.ok) {
    console.log(`[verify] OK corpusHash=${result.corpusHash} goldenKind=${result.manifest.goldenKind} scenes=${Object.keys(result.scenes).join(',')} files=${Object.keys(result.hashes.files).length}`);
    return 0;
  }
  console.error(`[verify] FAILED (${result.errors.length} errors)`);
  for (const e of result.errors.slice(0, 30)) console.error(`  - ${e.code} @ ${e.path}: ${e.message}`);
  return 1;
}

const HELP_TEXT = [
  'Usage: node tools/m1/official-golden-capture.mjs [options]',
  '  --out-dir <dir>          Output corpus dir (default audit/out/m335-official-golden; refuses reports/ unless --allow-reports-write)',
  '  --game-dir <dir>         Read-only original game repo (default $AUDIT_GAMES_ROOT/clash-royale or mainRoot/games/clash-royale)',
  '  --site-dir <dir>         Read-only built site root (default <game-dir>/site when present, else <game-dir>)',
  '  --chrome <path>          Chrome executable (default $CHROME or standard install paths)',
  '  --seed <uint32>          Deterministic Math.random seed (default 1592594996)',
  '  --scenes <list>          Comma separated scenes: battle,deck (default both, canonical order)',
  '  --lock-poll-ms <n>       Slot wait poll interval (default 5000)',
  '  --lock-max-wait-ms <n>   Slot max wait (default 900000)',
  '  --allow-reports-write    Explicitly allow writing under reports/ (committed evidence)',
  '  --verify <corpus-dir>    Pure-Node verify an existing corpus (no slot, no browser) and exit',
  '  --help / -h              Print usage and exit (no slot, no browser)',
  '',
  'Reads the original games/clash-royale build read-only, holds exactly ONE .team/slots slot',
  '(atomic wx create + rename release), NEVER creates or holds .team/chrome.lock, launches ONE',
  'headless Chrome instance (Windows Chrome 159 + AMD D3D11 required for goldenKind official-golden).',
].join('\n');

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP_TEXT);
  } else {
    try {
      const args = parseOfficialGoldenArgs(argv);
      if (args.verifyDir) {
        process.exitCode = runVerifyCli(args.verifyDir);
      } else {
        process.exitCode = await runCapture(args);
      }
    } catch (err) {
      console.error('[fatal-cli]', err && err.stack ? err.stack : String(err));
      process.exitCode = 1;
    }
  }
}

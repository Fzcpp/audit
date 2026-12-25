// M335 official golden capture — pure-Node teeth tests (no Chrome, no browser).
//
// Covers the pure logic of tools/m1/official-golden-capture.mjs:
//   - seeded Math.random + virtual rAF clock init script (vm sandbox)
//   - battle/deck freeze scripts against fake window.__game/document (vm)
//   - frozen HUD mapping vs the mountIR preset slots (semantic equivalence)
//   - PNG IHDR/CRC parsing, sha256 corpus hashing, path guards
//   - metadata validation (normal + hostile inputs: prototype inheritance,
//     Object.create(null), throwing getters, -0, NaN/Infinity, null/undefined,
//     snake_case aliases, missing fields, duplicate keys)
//   - corpus artifacts/manifest/write/verify round trip + tamper teeth
//   - M255 adapter interface (official-golden arm) + assembleVisualEvidence seam
//   - slot lock release identity + source-level discipline (no audit engine,
//     never writes .team/chrome.lock)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  OFFICIAL_GOLDEN_SCHEMA_VERSION,
  OFFICIAL_GOLDEN_CAPTURE_SCHEMA_VERSION,
  OFFICIAL_GOLDEN_KIND,
  OFFICIAL_GOLDEN_NONFORMAL_KIND,
  OFFICIAL_GOLDEN_PROVENANCE,
  OFFICIAL_GOLDEN_VIEWPORT,
  OFFICIAL_GOLDEN_DPRS,
  OFFICIAL_GOLDEN_SCENES,
  OFFICIAL_GOLDEN_DEFAULT_SEED,
  OFFICIAL_GOLDEN_SOURCE,
  FRAME_MS,
  FROZEN_BATTLE_HUD,
  SCENE_SPECS,
  SLOT_OWNER,
  SLOT_TASK,
  DEFAULT_OUT_DIR,
  createSeededRandom,
  buildRuntimeInitScript,
  buildEarlyFreezeCssScript,
  buildFreezeScript,
  DETERMINISTIC_COMPOSITOR_FLAGS,
  formatHudTimer,
  compareExpectedReadback,
  sha256Hex,
  crc32,
  computePngDimensions,
  normalizeCorpusRelPath,
  buildContentHashes,
  computeCorpusHashFromFiles,
  slotLockBody,
  activeSlotNames,
  shouldReleaseSlot,
  parseOfficialGoldenArgs,
  buildOfficialGoldenCapturePlan,
  resolveOfficialGoldenOutDir,
  buildOfficialGoldenEnvironment,
  validateSceneMetadata,
  buildGoldenEvidenceForAdapter,
  buildOfficialGoldenVsChromeArm,
  buildOfficialGoldenCorpusArtifacts,
  writeOfficialGoldenCorpusFiles,
  finalizeOfficialGoldenCorpus,
  verifyOfficialGoldenCorpus,
} from '../../tools/m1/official-golden-capture.mjs';
import {
  buildFrozenScenario,
  effectiveSlotValues,
  assembleVisualEvidence,
  GOLDEN_KIND_DOM_MIRROR,
} from '../../tools/m1/visual-evidence-capture.mjs';
import { normalizeVisualEvidence } from '../../tools/m1/visual-evidence-adapter.mjs';
import { validateM1FormalEnvManifest } from '../../tools/m1/formal-env-manifest.mjs';
import {
  makeFormalEnvManifest,
  makeLinuxReferenceEnvManifest,
  makeVisualEvidenceInput,
} from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const SRC_PATH = path.join(AUDIT_ROOT, 'tools', 'm1', 'official-golden-capture.mjs');
const CAPTURE_SRC_PATH = path.join(AUDIT_ROOT, 'tools', 'm1', 'visual-evidence-capture.mjs');

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function hasCode(result, code) {
  return Array.isArray(result.errors) && result.errors.some((e) => e.code === code);
}

function makePngHeader(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;
  const typeAndData = Buffer.concat([Buffer.from('IHDR', 'ascii'), ihdrData]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([sig, len, Buffer.from('IHDR', 'ascii'), ihdrData, crcBuf]);
}

function makeSceneMetadata(sceneId, dpr) {
  const textOf = sceneId === 'battle' ? '1:45' : '战斗卡组';
  return {
    schemaVersion: OFFICIAL_GOLDEN_CAPTURE_SCHEMA_VERSION,
    scene: sceneId,
    dpr,
    viewport: { width: 390, height: 844 },
    window: { innerWidth: 390, innerHeight: 844, devicePixelRatio: dpr, scrollX: 0, scrollY: 0 },
    canvas: {
      id: 'stage',
      rect: [0, 0, 390, 844],
      width: Math.floor(390 * Math.min(dpr, 1.75)),
      height: Math.floor(844 * Math.min(dpr, 1.75)),
      cssWidth: 390,
      cssHeight: 844,
      devicePixelRatio: dpr,
      pixelRatio: Math.min(dpr, 1.75),
      rendererPixelRatio: Math.min(dpr, 1.75),
    },
    freezeCssApplied: true,
    counts: { boxes: 2, textBoxes: 2, textRects: 2, clippedTextBoxes: 0 },
    boxes: [
      { key: `#screen-${sceneId}`, path: `#screen-${sceneId}`, tag: 'section', id: `screen-${sceneId}`, classes: ['screen'], rect: [0, 0, 390, 844], inViewport: true },
      { key: '#stage', path: '#stage', tag: 'canvas', id: 'stage', classes: [], rect: [0, 0, 390, 844], inViewport: true },
    ],
    textBoxes: [
      {
        id: `${sceneId}:text:0`,
        path: `section#screen-${sceneId} > b#timer`,
        tag: 'b',
        text: textOf,
        x: 10,
        y: 20,
        width: 60,
        height: 24,
        textRect: [12, 22, 40, 20],
        lineRects: [[12, 22, 40, 20]],
        visibleTextRect: [12, 22, 40, 20],
        fontSizeCss: 24,
        fontFamily: 'Bahnschrift, sans-serif',
        fontWeight: '600',
        fontStyle: 'normal',
        color: 'rgb(255, 255, 255)',
        letterSpacingCss: 0,
        baselineCss: 38,
        textWidthCss: 40,
        clipRects: [],
      },
      {
        id: `${sceneId}:text:1`,
        path: `section#screen-${sceneId} > p`,
        tag: 'p',
        text: '说明文本',
        x: 10,
        y: 60,
        width: 100,
        height: 24,
        textRect: [12, 62, 80, 20],
        lineRects: [[12, 62, 80, 20]],
        visibleTextRect: [12, 62, 80, 20],
        fontSizeCss: 15,
        fontFamily: 'Microsoft YaHei UI, sans-serif',
        fontWeight: '400',
        fontStyle: 'normal',
        color: 'rgb(238, 246, 252)',
        letterSpacingCss: 0,
        baselineCss: 74,
        textWidthCss: 80,
        clipRects: [[0, 0, 390, 844]],
      },
    ],
    clippedTextBoxes: [],
    frozenState: {
      scene: sceneId,
      seed: OFFICIAL_GOLDEN_DEFAULT_SEED,
      runtimeNow: 0.1,
      runtimeStopped: true,
      framesAdvanced: sceneId === 'battle' ? 5 : 6,
      game: {
        phase: sceneId === 'battle' ? 'normal' : 'menu',
        paused: sceneId === 'battle',
        time: 0,
        menuTime: sceneId === 'battle' ? 0 : 0.1,
        countdown: 0,
        timeLeft: sceneId === 'battle' ? 105 : 180,
        elixir: [8, 5],
        crowns: [2, 1],
        selected: -1,
        difficulty: 'normal',
      },
      hud: null,
      arena: { riverTime: 0, cameraPosition: [0, 20, 20], cameraTarget: [0, 0, 0] },
      domReadback: { activeScreens: [sceneId === 'battle' ? 'screen-battle' : 'screen-deck'] },
    },
    screenshot: { file: 'golden.png', width: 390 * dpr, height: 844 * dpr, devicePixelRatio: dpr },
    captureReadback: {
      advances: [{ ran: 1, pending: 1, frames: 1 }],
      freezeSummary: { scene: sceneId, applied: {} },
      clockCheck: { runtimeNow: 0, performanceNow: 0, pending: 1, frames: 0 },
      runtimeFrames: sceneId === 'battle' ? 5 : 6,
      runtimeNow: 0.1,
    },
  };
}

function makeSource() {
  return {
    game: 'clash-royale',
    entry: 'game.html',
    repoHead: 'abcdef1234567',
    gameHtmlSha256: 'a'.repeat(64),
    gameJsSha256: 'b'.repeat(64),
    gameCssSha256: 'c'.repeat(64),
    glbCount: 29,
    iconCount: 29,
    servedFrom: 'site',
  };
}

function makeScenes(overrides = {}) {
  return OFFICIAL_GOLDEN_SCENES.map((id) => ({
    id,
    urlPath: SCENE_SPECS[id].urlPath,
    rootSelector: SCENE_SPECS[id].rootSelector,
    primeFrames: SCENE_SPECS[id].primeFrames,
    postFreezeFrames: SCENE_SPECS[id].postFreezeFrames,
    frozenState: SCENE_SPECS[id].frozenState,
    mapping: SCENE_SPECS[id].mapping,
    expectedReadback: SCENE_SPECS[id].expectedReadback,
    perDpr: overrides[id] || {
      1: { metadata: makeSceneMetadata(id, 1), screenshot: makePngHeader(390, 844) },
      2: { metadata: makeSceneMetadata(id, 2), screenshot: makePngHeader(780, 1688) },
    },
  }));
}

function makeArtifacts(overrides = {}) {
  const seed = overrides.seed || OFFICIAL_GOLDEN_DEFAULT_SEED;
  let scenes = overrides.scenes || makeScenes(overrides.sceneOverrides);
  if (!overrides.scenes && seed !== OFFICIAL_GOLDEN_DEFAULT_SEED) {
    scenes = scenes.map((scene) => {
      for (const dpr of OFFICIAL_GOLDEN_DPRS) scene.perDpr[dpr].metadata.frozenState.seed = seed;
      return scene;
    });
  }
  return buildOfficialGoldenCorpusArtifacts({
    environment: overrides.environment || makeFormalEnvManifest(),
    scenes,
    source: overrides.source || makeSource(),
    seed,
    capturedAt: overrides.capturedAt || '2026-12-26T00:00:00.000Z',
    run: { windowValid: false, test: true, slot: { chromeLockHeld: false } },
    generator: { tool: 'test', node: process.version },
  });
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm335-golden-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function rewriteCorpusFile(dir, rel, data) {
  const target = path.join(dir, ...rel.split('/'));
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  fs.writeFileSync(target, buf);
  const hashesPath = path.join(dir, 'hashes.json');
  const hashes = JSON.parse(fs.readFileSync(hashesPath, 'utf8'));
  hashes.files[rel] = { sha256: sha256Hex(buf), bytes: buf.byteLength };
  hashes.corpusHash = computeCorpusHashFromFiles(hashes.files);
  fs.writeFileSync(hashesPath, `${JSON.stringify(hashes, null, 2)}\n`, 'utf8');
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.corpusHash = hashes.corpusHash;
  manifest.files = Object.keys(hashes.files).sort().map((p) => ({ path: p, sha256: hashes.files[p].sha256, bytes: hashes.files[p].bytes }));
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function makeFinalizeResults() {
  return {
    windowValid: false,
    exclusiveWindow: false,
    chromeLockHeld: false,
    slot: { lockName: 'slot-audit-m335-official-golden-1.lock' },
    cleanup: {
      slotRelease: { released: true, renamedTo: 'released-slot-audit-m335-official-golden-1.lock-1.lock' },
      chromeLockExistsAfterRun: false,
      chromeCountBefore: 0,
      chromeCountAfterClose: 0,
    },
    pageErrors: [],
    consoleErrors: [],
    badResponses: [],
    captureDurationMsObservationOnly: 1,
  };
}

// --------------------------------------------------------------- runtime init script

function makeVmSandbox() {
  const window = {};
  const performance = { now: () => 987654.321 };
  const context = vm.createContext({ window, performance });
  return { context, window, performance };
}

test('M335 runtime init script: seeded Math.random + virtual rAF clock deterministic (vm)', () => {
  const { context, window, performance } = makeVmSandbox();
  vm.runInContext(buildRuntimeInitScript(12345), context);
  assert.equal(typeof window.__m335Runtime, 'object');
  assert.equal(performance.now(), 0, 'performance.now must be virtualized to 0 before any advance');
  assert.equal(window.__m335Runtime.now(), 0);
  assert.equal(window.__m335Runtime.frames(), 0);
  assert.equal(window.__m335Runtime.pendingCount(), 0);

  // Seeded Math.random sequence matches createSeededRandom byte-for-byte.
  const hostRandom = createSeededRandom(12345);
  for (let i = 0; i < 8; i += 1) {
    const got = vm.runInContext('Math.random()', context);
    assert.ok(Object.is(got, hostRandom()), `Math.random()[${i}] must equal createSeededRandom(12345)[${i}] (got ${got})`);
  }

  // rAF callbacks run only via advance(); timestamps are virtual.
  const seen = [];
  window.requestAnimationFrame((t) => {
    seen.push(['outer', t]);
    window.requestAnimationFrame((t2) => seen.push(['inner', t2]));
  });
  assert.equal(window.__m335Runtime.pendingCount(), 1);
  const r1 = window.__m335Runtime.advance(FRAME_MS);
  assert.equal(r1.ran, 1);
  assert.equal(r1.now, FRAME_MS);
  assert.equal(r1.pending, 1);
  assert.equal(r1.frames, 1);
  const r2 = window.__m335Runtime.advance(FRAME_MS);
  assert.equal(r2.ran, 1);
  assert.equal(r2.frames, 2);
  const seenJson = JSON.parse(JSON.stringify(seen));
  assert.deepEqual(seenJson[0], ['outer', FRAME_MS]);
  assert.equal(seenJson[1][0], 'inner');
  assert.equal(seenJson[1][1], FRAME_MS * 2);
  assert.equal(performance.now(), FRAME_MS * 2);

  // Invalid advances fail closed.
  assert.throws(() => window.__m335Runtime.advance(0), /positive deltaMs/);
  assert.throws(() => window.__m335Runtime.advance(-1), /positive deltaMs/);
  assert.throws(() => window.__m335Runtime.advance(Number.NaN), /positive deltaMs/);
  assert.throws(() => window.__m335Runtime.advance(Number.POSITIVE_INFINITY), /positive deltaMs/);

  // stop() freezes permanently; rescheduling returns 0 and advance throws.
  window.__m335Runtime.stop();
  assert.equal(window.__m335Runtime.stopped(), true);
  assert.equal(window.__m335Runtime.pendingCount(), 0);
  assert.equal(window.requestAnimationFrame(() => { throw new Error('must never run'); }), 0);
  assert.throws(() => window.__m335Runtime.advance(FRAME_MS), /stopped/);

  // Different seed → different stream.
  const other = makeVmSandbox();
  vm.runInContext(buildRuntimeInitScript(54321), other.context);
  assert.notEqual(vm.runInContext('Math.random()', other.context), createSeededRandom(12345)());

  // Seed 0 maps to 1 in both script and helper.
  const zero = makeVmSandbox();
  vm.runInContext(buildRuntimeInitScript(0), zero.context);
  assert.ok(Object.is(vm.runInContext('Math.random()', zero.context), createSeededRandom(0)()));

  // Hostile/invalid seeds rejected (teeth: no silently non-deterministic clock).
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x100000000, '42', null, undefined]) {
    assert.throws(() => buildRuntimeInitScript(bad), /uint32/, `seed ${String(bad)} must be rejected`);
  }
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x100000000, '42', null, undefined]) {
    assert.throws(() => createSeededRandom(bad), /uint32/, `createSeededRandom(${String(bad)}) must be rejected`);
  }
});

// --------------------------------------------------------------- early freeze CSS + freeze scripts (vm)

test('M335 early freeze CSS init script: injects #m335-freeze-css before first paint, idempotent, retries until root exists (vm)', () => {
  const timers = [];
  const appended = [];
  const elements = new Map();
  const fakeDoc = {
    head: null,
    documentElement: null,
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
  };
  const sandbox = { document: fakeDoc, setTimeout: (fn) => { timers.push(fn); return timers.length; } };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(buildEarlyFreezeCssScript(), ctx);
  assert.equal(timers.length, 1, 'missing root must defer injection via setTimeout');
  fakeDoc.head = { appendChild: (el) => { appended.push(el); if (el.id) elements.set(el.id, el); } };
  timers.shift()();
  assert.equal(appended.length, 1);
  assert.equal(appended[0].id, 'm335-freeze-css');
  assert.match(appended[0].textContent, /animation:none!important/);
  assert.match(appended[0].textContent, /transition:none!important/);
  assert.match(appended[0].textContent, /caret-color:transparent!important/);
  vm.runInContext(buildEarlyFreezeCssScript(), ctx);
  assert.equal(appended.length, 1, 'existing #m335-freeze-css must prevent duplicates');
  assert.equal(timers.length, 0);
  const appended2 = [];
  const elements2 = new Map();
  const sandbox2 = {
    document: {
      head: null,
      documentElement: { appendChild: (el) => { appended2.push(el); if (el.id) elements2.set(el.id, el); } },
      getElementById: (id) => elements2.get(id) || null,
      createElement: (tag) => ({ tag, id: '', textContent: '' }),
    },
    setTimeout: () => { throw new Error('must not defer when documentElement exists'); },
  };
  vm.runInContext(buildEarlyFreezeCssScript(), vm.createContext(sandbox2));
  assert.equal(appended2.length, 1);
  assert.equal(appended2[0].id, 'm335-freeze-css');
});

// --------------------------------------------------------------- freeze scripts (vm)

function makeFreezeSandbox() {
  const elements = new Map();
  for (const id of ['loading', 'notice', 'toast', 'countdown', 'pause-modal', 'screen-deck', 'screen-battle']) {
    elements.set(id, { id, hidden: false, scrollTop: 42, style: {} });
  }
  const appended = [];
  const cancelled = [];
  const doc = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
    head: { appendChild: (el) => { appended.push(el); if (el.id) elements.set(el.id, el); } },
    getAnimations: () => [{ cancel: () => cancelled.push(1) }, { cancel: () => cancelled.push(2) }],
  };
  const calls = [];
  const arena = {
    riverTime: 7.5,
    setBattleCamera: (instant) => calls.push(['setBattleCamera', instant]),
    update: (...args) => calls.push(['update', ...args]),
    render: () => calls.push(['render']),
  };
  const game = {
    phase: 'countdown', paused: false, time: 1.25, countdown: 2.5, timeLeft: 180,
    elixir: [5, 5], crowns: [0, 0], lastRate: 1, selected: 2, menuTime: 0.1, arena,
  };
  const window = { __game: game };
  const context = vm.createContext({ window, document: doc });
  return { context, window, game, arena, elements, appended, cancelled, calls };
}

test('M335 freeze script battle: exact frozen writes + arena snap + overlays/CSS/animations (vm)', () => {
  const sb = makeFreezeSandbox();
  const result = vm.runInContext(buildFreezeScript('battle'), sb.context);
  const g = sb.game;
  assert.equal(g.phase, 'normal');
  assert.equal(g.paused, true);
  assert.equal(g.time, 0);
  assert.equal(g.countdown, 0);
  assert.equal(g.timeLeft, 105);
  assert.deepEqual(JSON.parse(JSON.stringify(g.elixir)), [8, 5]);
  assert.deepEqual(JSON.parse(JSON.stringify(g.crowns)), [2, 1]);
  assert.equal(g.lastRate, 1);
  assert.equal(g.selected, -1);
  // Writes must not alias the frozen spec arrays.
  assert.notEqual(g.elixir, FROZEN_BATTLE_HUD.elixir);
  assert.notEqual(g.crowns, FROZEN_BATTLE_HUD.crowns);
  // Arena: instant battle camera, riverTime reset, update(0, 0, false), render.
  assert.equal(sb.arena.riverTime, 0);
  const callsJson = JSON.parse(JSON.stringify(sb.calls));
  assert.deepEqual(callsJson[0], ['setBattleCamera', true]);
  assert.deepEqual(callsJson[1], ['update', 0, 0, false]);
  assert.deepEqual(callsJson[2], ['render']);
  // Overlays hidden; screens untouched.
  for (const id of ['loading', 'notice', 'toast', 'countdown', 'pause-modal']) {
    assert.equal(sb.elements.get(id).hidden, true, `${id} must be hidden`);
  }
  assert.equal(sb.elements.get('screen-deck').hidden, false);
  // Freeze CSS appended once with animation/transition disabled; animations cancelled.
  const style = sb.appended.find((el) => el.id === 'm335-freeze-css');
  assert.ok(style, 'freeze stylesheet must be appended');
  assert.match(style.textContent, /animation:none!important/);
  assert.match(style.textContent, /transition:none!important/);
  assert.equal(sb.cancelled.length, 2);
  const summary = JSON.parse(JSON.stringify(result));
  assert.equal(summary.scene, 'battle');
  assert.deepEqual(summary.applied.elixir, [8, 5]);
  assert.deepEqual(summary.applied.crowns, [2, 1]);
  assert.equal(summary.freezeCssApplied, true);
  assert.deepEqual(summary.hidden, ['loading', 'notice', 'toast', 'countdown', 'pause-modal']);
  // Idempotent second run does not append a second stylesheet.
  vm.runInContext(buildFreezeScript('battle'), sb.context);
  assert.equal(sb.appended.filter((el) => el.id === 'm335-freeze-css').length, 1);
});

test('M335 freeze script deck: keeps menu state, resets deck scroll, hides overlays + CSS (vm)', () => {
  const sb = makeFreezeSandbox();
  sb.game.phase = 'menu';
  const before = cloneJson({ phase: sb.game.phase, paused: sb.game.paused, timeLeft: sb.game.timeLeft, elixir: sb.game.elixir, crowns: sb.game.crowns, selected: sb.game.selected });
  const result = vm.runInContext(buildFreezeScript('deck'), sb.context);
  assert.equal(sb.game.phase, 'menu');
  assert.deepEqual(cloneJson({ phase: sb.game.phase, paused: sb.game.paused, timeLeft: sb.game.timeLeft, elixir: sb.game.elixir, crowns: sb.game.crowns, selected: sb.game.selected }), before);
  assert.equal(sb.elements.get('screen-deck').scrollTop, 0);
  for (const id of ['loading', 'notice', 'toast', 'countdown', 'pause-modal']) {
    assert.equal(sb.elements.get(id).hidden, true, `${id} must be hidden`);
  }
  assert.equal(sb.appended.filter((el) => el.id === 'm335-freeze-css').length, 1);
  assert.equal(sb.cancelled.length, 2);
  const summary = JSON.parse(JSON.stringify(result));
  assert.equal(summary.scene, 'deck');
  assert.equal(summary.screen, 'deck');
  assert.equal(summary.menuTime, 0.1);
  assert.equal(summary.freezeCssApplied, true);
});

test('M335 freeze script rejects unknown/malformed scene ids', () => {
  for (const bad of ['title', '', null, undefined, 42, {}]) {
    assert.throws(() => buildFreezeScript(bad), /unknown scene/);
  }
  const sb = makeFreezeSandbox();
  sb.window.__game = null;
  assert.throws(() => vm.runInContext(buildFreezeScript('battle'), sb.context), /window\.__game\/arena missing/);
});

// --------------------------------------------------------------- mapping vs mountIR preset

test('M335 frozen HUD mapping matches mountIR preset values (semantic equivalence) and expected readback has teeth', () => {
  const scenario = buildFrozenScenario();
  const vals = effectiveSlotValues(scenario.bundle, scenario.instances, scenario.updates);
  // Preset values we mirror through the original game's public state.
  assert.equal(vals.hud.timer, '1:45');
  assert.equal(vals.hud.elixirValue, '8');
  assert.equal(vals.hud.leftCrowns, '2');
  assert.equal(vals.hud.rightCrowns, '1');
  assert.equal(vals.hud.elixirProgress, 0.75);
  assert.equal(vals['hand-0'].selected, true);

  assert.equal(FROZEN_BATTLE_HUD.timeLeft, 105);
  assert.equal(formatHudTimer(FROZEN_BATTLE_HUD.timeLeft), vals.hud.timer);
  assert.equal(String(FROZEN_BATTLE_HUD.elixir[0]), vals.hud.elixirValue);
  assert.equal(String(FROZEN_BATTLE_HUD.crowns[0]), vals.hud.leftCrowns);
  assert.equal(String(FROZEN_BATTLE_HUD.crowns[1]), vals.hud.rightCrowns);
  // Preset structure counts mapped by the original screens.
  assert.equal(scenario.instances.filter((i) => i.key.startsWith('card-')).length, 22, 'preset has 22 card tiles ↔ original deck collection has 22 cards');
  assert.equal(scenario.instances.filter((i) => /^hand-\d+$/.test(i.key)).length, 5, 'preset has 5 hand cards ↔ original has 4 hand + 1 next card');
  assert.equal(SCENE_SPECS.deck.expectedReadback['frozenState.domReadback.collectionCardCount'], scenario.instances.filter((i) => i.key.startsWith('card-')).length);
  assert.equal(SCENE_SPECS.deck.expectedReadback['frozenState.domReadback.deckSlotCount'], 8);
  assert.equal(SCENE_SPECS.deck.expectedReadback['frozenState.domReadback.avgCostText'], '3.1');
  assert.equal(SCENE_SPECS.battle.expectedReadback['frozenState.domReadback.timerText'], formatHudTimer(FROZEN_BATTLE_HUD.timeLeft));
  assert.deepEqual(cloneJson(SCENE_SPECS.battle.expectedReadback['frozenState.game.elixir']), [8, 5]);
  assert.deepEqual(cloneJson(SCENE_SPECS.battle.expectedReadback['frozenState.game.crowns']), [2, 1]);

  // Scene mapping documents honest differences (not claiming a 1:1 preset match).
  assert.match(SCENE_SPECS.battle.mapping.presetEquivalent, /no single original screen equals the mountIR/i);
  assert.ok(SCENE_SPECS.battle.mapping.differences.some((d) => /NOT the mountIR preset scene/i.test(d)));
  assert.ok(SCENE_SPECS.battle.mapping.differences.some((d) => /Three\.js WebGL2/.test(d)));
  assert.ok(SCENE_SPECS.deck.mapping.differences.some((d) => /DOM layout/i.test(d)));
  assert.ok(Object.isFrozen(SCENE_SPECS) && Object.isFrozen(SCENE_SPECS.battle.expectedReadback));
  assert.ok(Object.isFrozen(FROZEN_BATTLE_HUD.elixir) && Object.isFrozen(FROZEN_BATTLE_HUD.crowns));

  // compareExpectedReadback: matching fake metadata passes, a drifted value fails.
  const fakeMetadata = {
    freezeCssApplied: true,
    frozenState: {
      runtimeStopped: true,
      framesAdvanced: 5,
      game: { phase: 'normal', paused: true, time: 0, countdown: 0, timeLeft: 105, elixir: [8, 5], crowns: [2, 1], selected: -1 },
      hud: { phase: 'normal', timeLeft: 105, elixir: [8, 5], crowns: [2, 1], elixirRate: 1, hand: ['knight', 'archers', 'skeletons', 'fireball'] },
      domReadback: {
        activeScreens: ['screen-battle'],
        timerText: '1:45',
        phaseLabel: '常规时间',
        elixirRateText: '×1',
        elixirCountText: '8',
        elixirSegments: [1, 1, 1, 1, 1, 1, 1, 1, 0, 0],
        enemyCrownsFilled: 1,
        playerCrownsFilled: 2,
        handCardCount: 4,
        deployHintHidden: true,
        countdownHidden: true,
        noticeHidden: true,
        loadingHidden: true,
        pauseModalHidden: true,
      },
    },
  };
  assert.deepEqual(compareExpectedReadback(fakeMetadata, SCENE_SPECS.battle.expectedReadback), []);
  const drifted = cloneJson(fakeMetadata);
  drifted.frozenState.domReadback.timerText = '1:44';
  const mismatches = compareExpectedReadback(drifted, SCENE_SPECS.battle.expectedReadback);
  assert.equal(mismatches.length, 1);
  assert.match(mismatches[0], /timerText/);
  // Malformed expected object is reported, never silently passes.
  assert.deepEqual(compareExpectedReadback(fakeMetadata, null), ['expectedReadback must be a plain object']);

  // formatHudTimer boundaries (original src/main.ts formula).
  assert.equal(formatHudTimer(0), '0:00');
  assert.equal(formatHudTimer(180), '3:00');
  assert.equal(formatHudTimer(59.2), '1:00');
  assert.equal(formatHudTimer(105), '1:45');
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, null, undefined, '105']) {
    assert.throws(() => formatHudTimer(bad), /finite number/);
  }
});

// --------------------------------------------------------------- PNG / hashes

test('M335 computePngDimensions + crc32: valid IHDR parses, tamper/edge inputs fail closed', () => {
  assert.equal(crc32('123456789'), 0xcbf43926, 'CRC-32 standard check value');
  const png1 = makePngHeader(390, 844);
  const png2 = makePngHeader(780, 1688);
  assert.deepEqual(computePngDimensions(png1), { width: 390, height: 844, bitDepth: 8, colorType: 6, crcOk: true });
  assert.deepEqual(computePngDimensions(png2), { width: 780, height: 1688, bitDepth: 8, colorType: 6, crcOk: true });
  assert.deepEqual(computePngDimensions(new Uint8Array(png1)), { width: 390, height: 844, bitDepth: 8, colorType: 6, crcOk: true });

  // Signature tamper.
  const badSig = Buffer.from(png1);
  badSig[0] = 0x00;
  assert.throws(() => computePngDimensions(badSig), /signature/);
  // IHDR CRC tamper (width byte changed without CRC update).
  const badCrc = Buffer.from(png1);
  badCrc[19] ^= 0x01;
  assert.throws(() => computePngDimensions(badCrc), /CRC mismatch/);
  // Wrong chunk type (with matching CRC → still rejected because length/type check).
  const idat = Buffer.from(png1);
  idat.write('IDAT', 12, 'ascii');
  assert.throws(() => computePngDimensions(idat), /IHDR chunk/);
  // Zero dimensions.
  assert.throws(() => computePngDimensions(makePngHeader(0, 844)), /invalid PNG dimensions/);
  // Too short / wrong types.
  assert.throws(() => computePngDimensions(Buffer.alloc(0)), /too short/);
  assert.throws(() => computePngDimensions(Buffer.alloc(32)), /too short/);
  for (const bad of [null, undefined, 42, 'png', {}, []]) {
    assert.throws(() => computePngDimensions(bad), /Buffer\/Uint8Array/);
  }
  // -0 is a finite zero dimension, rejected as non-positive.
  assert.throws(() => computePngDimensions(makePngHeader(-0, 844)), /invalid PNG dimensions/);
});

test('M335 buildContentHashes: sha256, order-independent corpusHash, duplicate/traversal/proto/getter fail-closed', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(Buffer.from('abc', 'utf8')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

  const e1 = { path: 'b/y.txt', data: 'hello' };
  const e2 = { path: 'a/x.json', data: Buffer.from('{"ok":true}\n') };
  const h1 = buildContentHashes([e1, e2]);
  const h2 = buildContentHashes([e2, e1]);
  assert.equal(h1.algorithm, 'sha256');
  assert.deepEqual(h1, h2, 'entry order must not change files map order or corpusHash');
  assert.deepEqual(Object.keys(h1.files), ['a/x.json', 'b/y.txt']);
  assert.equal(h1.files['b/y.txt'].sha256, sha256Hex('hello'));
  assert.equal(h1.files['b/y.txt'].bytes, 5);
  assert.equal(h1.files['a/x.json'].bytes, 12);
  assert.equal(h1.corpusHash, computeCorpusHashFromFiles(h1.files));
  assert.match(h1.corpusHash, /^[0-9a-f]{64}$/);

  // Any content change changes the hash.
  const changed = buildContentHashes([{ path: 'b/y.txt', data: 'hellO' }, e2]);
  assert.notEqual(changed.files['b/y.txt'].sha256, h1.files['b/y.txt'].sha256);
  assert.notEqual(changed.corpusHash, h1.corpusHash);

  // Mutation of one returned hash object must not leak into another build.
  const before = h1.files['b/y.txt'].sha256;
  h1.files['b/y.txt'].sha256 = '0'.repeat(64);
  assert.equal(buildContentHashes([e1, e2]).files['b/y.txt'].sha256, before);

  // Duplicate keys rejected.
  assert.throws(() => buildContentHashes([{ path: 'a', data: '1' }, { path: 'a', data: '2' }]), /duplicate corpus path/);
  // Path traversal / absolute / backslash / empty segments / unsafe segments rejected.
  for (const badPath of ['', '../x', 'a/../b', 'a/./b', '/abs', 'C:/x', 'a\\b', 'a//b', '__proto__', 'a/__proto__/b', 'constructor', 'prototype/x', 42, null, undefined]) {
    assert.throws(() => buildContentHashes([{ path: badPath, data: 'x' }]), /corpus path|must be a non-empty string/, `bad path ${String(badPath)}`);
    if (typeof badPath === 'string' && badPath) assert.throws(() => normalizeCorpusRelPath(badPath));
  }
  assert.equal(normalizeCorpusRelPath('battle/dpr1/golden.png'), 'battle/dpr1/golden.png');
  // Prototype pollution guard.
  assert.equal({}.polluted, undefined);
  assert.throws(() => buildContentHashes([{ path: '__proto__', data: 'x' }]), /unsafe segment/);

  // Malformed entry shapes rejected; null-prototype entries accepted; throwing getters fail closed.
  for (const bad of [null, undefined, 'x', 1, {}, [], [{ path: 'a' }], [{ path: 'a', data: 123 }], [{ path: 'a', data: null }]]) {
    assert.throws(() => buildContentHashes(bad));
  }
  const nullProtoEntry = Object.assign(Object.create(null), { path: 'n.txt', data: 'ok' });
  assert.equal(buildContentHashes([nullProtoEntry]).files['n.txt'].bytes, 2);
  const throwingPath = { get path() { throw new Error('boom'); }, data: 'x' };
  assert.throws(() => buildContentHashes([throwingPath]), /unreadable/);
  const throwingData = { path: 'x.txt', get data() { throw new Error('boom'); } };
  assert.throws(() => buildContentHashes([throwingData]), /unreadable/);

  // computeCorpusHashFromFiles fail-closed.
  assert.throws(() => computeCorpusHashFromFiles(null), /plain object/);
  assert.throws(() => computeCorpusHashFromFiles({ a: { sha256: 'zz' } }), /invalid sha256/);
});

// --------------------------------------------------------------- CLI args / out dir

test('M335 parseOfficialGoldenArgs + out-dir guard', () => {
  const defaults = parseOfficialGoldenArgs([]);
  assert.equal(defaults.outDir, DEFAULT_OUT_DIR);
  assert.ok(DEFAULT_OUT_DIR.endsWith(path.join('out', 'm335-official-golden')));
  assert.equal(defaults.seed, OFFICIAL_GOLDEN_DEFAULT_SEED);
  assert.deepEqual(defaults.scenes, ['battle', 'deck']);
  assert.equal(defaults.lockPollMs, 5000);
  assert.equal(defaults.lockMaxWaitMs, 900000);
  assert.equal(defaults.verifyDir, '');
  assert.equal(defaults.help, false);

  const parsed = parseOfficialGoldenArgs([
    '--out-dir', 'out/x', '--seed', '42', '--scenes', 'deck,battle', '--game-dir', 'g', '--site-dir', 's',
    '--chrome', 'c.exe', '--lock-poll-ms', '7', '--lock-max-wait-ms', '0', '--allow-reports-write', '--verify', 'out/corpus',
  ]);
  assert.equal(parsed.outDir, path.resolve('out/x'));
  assert.equal(parsed.seed, 42);
  assert.deepEqual(parsed.scenes, ['battle', 'deck'], 'scenes normalized to canonical order');
  assert.equal(parsed.gameDir, 'g');
  assert.equal(parsed.siteDir, 's');
  assert.equal(parsed.chromePath, 'c.exe');
  assert.equal(parsed.lockPollMs, 7);
  assert.equal(parsed.lockMaxWaitMs, 0);
  assert.equal(parsed.allowReportsWrite, true);
  assert.equal(parsed.verifyDir, path.resolve('out/corpus'));
  assert.deepEqual(parseOfficialGoldenArgs(['--scenes', 'deck']).scenes, ['deck']);
  assert.equal(parseOfficialGoldenArgs(['--help']).help, true);
  assert.equal(parseOfficialGoldenArgs(['-h']).help, true);

  // Unknown / malformed args fail closed.
  assert.throws(() => parseOfficialGoldenArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseOfficialGoldenArgs(['--out-dir']), /requires a value/);
  assert.throws(() => parseOfficialGoldenArgs(['--out-dir', '--seed', '1']), /requires a value/);
  assert.throws(() => parseOfficialGoldenArgs(['--lock-poll-ms', '0']), /positive integer/);
  assert.throws(() => parseOfficialGoldenArgs(['--lock-poll-ms', '1.5']), /positive integer/);
  assert.throws(() => parseOfficialGoldenArgs(['--lock-max-wait-ms', '-1']), /non-negative integer/);
  for (const bad of ['0', '-1', 'abc', '1.5', '4294967296', 'NaN', '1e3']) {
    assert.throws(() => parseOfficialGoldenArgs(['--seed', bad]), /--seed/, `seed ${bad}`);
  }
  for (const bad of ['battle,battle', 'nope', '', 'battle,']) {
    assert.throws(() => parseOfficialGoldenArgs(['--scenes', bad]), /scene/, `scenes ${bad}`);
  }
  assert.throws(() => parseOfficialGoldenArgs('not-array'), /argv must be an array/);
  assert.throws(() => parseOfficialGoldenArgs([42]), /must be a string/);
  assert.throws(() => parseOfficialGoldenArgs(['--verify']), /requires a value/);

  const reportsDir = path.join(AUDIT_ROOT, 'reports', 'm335-official-golden');
  assert.throws(() => resolveOfficialGoldenOutDir(reportsDir), /refusing --out-dir/);
  assert.equal(resolveOfficialGoldenOutDir(reportsDir, { allowReportsWrite: true }), path.resolve(reportsDir));
  assert.equal(resolveOfficialGoldenOutDir(path.join(AUDIT_ROOT, 'out', 'm335-official-golden')), path.resolve(AUDIT_ROOT, 'out', 'm335-official-golden'));
  assert.throws(() => resolveOfficialGoldenOutDir(''), /non-empty string/);
  assert.throws(() => resolveOfficialGoldenOutDir(null), /non-empty string/);
});

test('M335 capture plan: environment collected on the first captured scene/DPR (deck-only subset is self-contained)', () => {
  const full = buildOfficialGoldenCapturePlan();
  assert.deepEqual(full, [
    { sceneId: 'battle', dpr: 1, collectEnvironment: true },
    { sceneId: 'battle', dpr: 2, collectEnvironment: false },
    { sceneId: 'deck', dpr: 1, collectEnvironment: false },
    { sceneId: 'deck', dpr: 2, collectEnvironment: false },
  ]);
  // Regression teeth for P2-1: before the fix env was hardcoded to battle/dpr1,
  // so a `--scenes deck` run captured both DPRs and then exited 1 missing-environment.
  assert.deepEqual(buildOfficialGoldenCapturePlan(['deck']), [
    { sceneId: 'deck', dpr: 1, collectEnvironment: true },
    { sceneId: 'deck', dpr: 2, collectEnvironment: false },
  ]);
  assert.deepEqual(buildOfficialGoldenCapturePlan(['battle']), [
    { sceneId: 'battle', dpr: 1, collectEnvironment: true },
    { sceneId: 'battle', dpr: 2, collectEnvironment: false },
  ]);
  // Canonical order regardless of input order; exactly one env collection per run, always first.
  assert.deepEqual(buildOfficialGoldenCapturePlan(['deck', 'battle']), full);
  for (const subset of [undefined, ['battle'], ['deck'], ['battle', 'deck'], ['deck', 'battle']]) {
    const plan = buildOfficialGoldenCapturePlan(subset);
    assert.equal(plan.filter((p) => p.collectEnvironment).length, 1, JSON.stringify(subset));
    assert.equal(plan[0].collectEnvironment, true, JSON.stringify(subset));
    for (const p of plan) {
      assert.ok(OFFICIAL_GOLDEN_SCENES.includes(p.sceneId));
      assert.ok(OFFICIAL_GOLDEN_DPRS.includes(p.dpr));
      assert.equal(typeof p.collectEnvironment, 'boolean');
    }
  }
  // Returns fresh objects/arrays (mutating a plan cannot poison later runs).
  full[0].collectEnvironment = false;
  full.push({ sceneId: 'battle', dpr: 3, collectEnvironment: true });
  assert.deepEqual(buildOfficialGoldenCapturePlan()[0], { sceneId: 'battle', dpr: 1, collectEnvironment: true });
  assert.equal(buildOfficialGoldenCapturePlan().length, 4);
  // Hostile / malformed inputs fail closed.
  for (const [i, bad] of [null, '', 'battle', 42, [], {}, [''], [42], ['nope'], ['battle', 'battle'], ['__proto__'], Object.create(null)].entries()) {
    assert.throws(() => buildOfficialGoldenCapturePlan(bad), /buildOfficialGoldenCapturePlan/, `bad input #${i}`);
  }
  // Production wiring: runCapture drives capture from the plan and passes its
  // per-entry collectEnvironment flag (never the old battle+dpr1 literal).
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.match(src, /const capturePlan = buildOfficialGoldenCapturePlan\(args\.scenes\)/);
  assert.match(src, /wantEnv: collectEnvironment/);
  assert.equal(src.includes("wantEnv: sceneId === 'battle' && dpr === 1"), false);
  assert.match(src, /if \(!results\.rawEnv\) return failWrite\('missing-environment'\)/);
});

test('M335 P2-3: DPR2 canvas backing disclosure matches the recorded 682x1477 (not 683)', () => {
  const diffs = SCENE_SPECS.battle.mapping.differences;
  const backing = diffs.filter((d) => /min\(dpr, 1\.75\)/.test(d));
  assert.equal(backing.length, 1);
  assert.equal(diffs.join('\n').includes('683'), false);
  // Matches the recorded DPR2 canvas backing: 390*1.75=682.5 floored by the
  // canvas width setter, 844*1.75=1477 (battle/dpr2/metadata.json + environment.json).
  const dpr2 = makeSceneMetadata('battle', 2);
  assert.equal(dpr2.canvas.width, 682);
  assert.equal(dpr2.canvas.height, 1477);
  assert.equal(Math.floor(390 * 1.75), 682);
  assert.equal(Math.floor(844 * 1.75), 1477);
  assert.ok(backing[0].includes(`${dpr2.canvas.width}x${dpr2.canvas.height}`), backing[0]);
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(/\b683\b/.test(src), false, 'source must not claim 683px DPR2 backing');
  assert.match(src, /DPR2 backing 682x1477/);
});

// --------------------------------------------------------------- environment

test('M335 buildOfficialGoldenEnvironment: live-derived os/dprs, cloned fingerprints, formal check honest about host', () => {
  const rawEnv = {
    gpu: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'WebKit WebGL',
      unmaskedVendor: 'Google Inc. (AMD)',
      unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    webgl2: true,
    ua: 'Mozilla/5.0 Chrome/159.0.8154.113',
    platform: 'Win32',
    loadedFamilies: ['Bahnschrift', 'Bahnschrift'],
    cssFontVars: { fontUi: 'Microsoft YaHei UI, sans-serif', fontNum: 'Bahnschrift, sans-serif', fontDisplay: 'Bahnschrift, sans-serif' },
    canvasAdvanceFingerprints: [{ key: 'ui', font: '600 24px Microsoft YaHei UI, sans-serif', probe: 'p', advance: 123.456 }],
  };
  const env = buildOfficialGoldenEnvironment({
    rawEnv,
    chromeVersion: '159.0.8154.113',
    dprReadbacks: { 2: { devicePixelRatio: 2 }, 1: { devicePixelRatio: 1 } },
    capturedDprs: [2, 1],
    headless: true,
  });
  assert.equal(env.os.platform, process.platform, 'os.platform derived from host, never hardcoded');
  assert.equal(env.os.arch, os.arch());
  assert.deepEqual(env.chrome, { version: '159.0.8154.113', headless: true });
  assert.deepEqual(env.viewport, { width: 390, height: 844 });
  assert.deepEqual(env.dprs, [1, 2]);
  assert.equal(env.gpu.unmaskedRenderer, rawEnv.gpu.unmaskedRenderer);
  assert.equal(env.fonts[0].fontKey, 'm335-clash-royale-css-fonts');
  assert.equal(env.fonts[0].canvasAdvanceFingerprints[0].advance, 123.456);
  assert.equal(env.webgl2, true);
  assert.equal(env.userAgent, rawEnv.ua);

  // Copy isolation both ways.
  rawEnv.gpu.unmaskedRenderer = 'MUTATED';
  rawEnv.cssFontVars.fontUi = 'MUTATED';
  rawEnv.canvasAdvanceFingerprints[0].advance = -1;
  assert.match(env.gpu.unmaskedRenderer, /AMD/);
  assert.equal(env.fonts[0].families.fontUi, 'Microsoft YaHei UI, sans-serif');
  assert.equal(env.fonts[0].canvasAdvanceFingerprints[0].advance, 123.456);
  env.gpu.renderer = 'MUTATED2';
  env.fonts[0].canvasAdvanceFingerprints[0].advance = 0;
  assert.equal(rawEnv.gpu.renderer, 'WebKit WebGL');

  // Formal check is host-derived: win32 host passes, non-win32 fails closed.
  const check = validateM1FormalEnvManifest(env);
  if (process.platform === 'win32') {
    assert.equal(check.ok, true, JSON.stringify(check.errors));
    assert.equal(check.derived.chromeMajor, 159);
  } else {
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.code === 'env-mismatch' && e.path === 'os.platform'));
  }

  // Invalid inputs fail closed.
  assert.throws(() => buildOfficialGoldenEnvironment({ rawEnv: null, chromeVersion: '159', dprReadbacks: {} }), /rawEnv/);
  assert.throws(() => buildOfficialGoldenEnvironment({ rawEnv, chromeVersion: '', dprReadbacks: {} }), /chromeVersion/);
  assert.throws(() => buildOfficialGoldenEnvironment({ rawEnv, chromeVersion: '159', dprReadbacks: null }), /dprReadbacks/);
});

// --------------------------------------------------------------- metadata validation

test('M335 validateSceneMetadata: normal path + hostile boundaries (proto/getter/null/NaN/-0/snake_case/duplicates)', () => {
  const ok1 = validateSceneMetadata('battle', 1, makeSceneMetadata('battle', 1), { seed: OFFICIAL_GOLDEN_DEFAULT_SEED });
  assert.equal(ok1.ok, true, JSON.stringify(ok1.errors));
  const ok2 = validateSceneMetadata('deck', 2, makeSceneMetadata('deck', 2), { seed: OFFICIAL_GOLDEN_DEFAULT_SEED });
  assert.equal(ok2.ok, true, JSON.stringify(ok2.errors));

  // -0 coordinates are finite zeros and accepted.
  const negZero = cloneJson(makeSceneMetadata('battle', 1));
  negZero.boxes[0].rect = [-0, 0, 390, 844];
  negZero.textBoxes[0].visibleTextRect = [-0, 0, 40, 20];
  assert.equal(validateSceneMetadata('battle', 1, negZero).ok, true);

  // Wrong scene / dpr / schema.
  assert.ok(hasCode(validateSceneMetadata('deck', 1, makeSceneMetadata('battle', 1)), 'metadata-scene'));
  assert.ok(hasCode(validateSceneMetadata('battle', 2, makeSceneMetadata('battle', 1)), 'metadata-dpr'));
  const badSchema = cloneJson(makeSceneMetadata('battle', 1));
  badSchema.schemaVersion = 'other';
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badSchema), 'metadata-schema'));

  // Screenshot / viewport / window mismatches.
  const badShot = cloneJson(makeSceneMetadata('battle', 1));
  badShot.screenshot.width = 391;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badShot), 'metadata-screenshot'));
  const badShotDpr = cloneJson(makeSceneMetadata('battle', 2));
  badShotDpr.screenshot.devicePixelRatio = 1;
  assert.ok(hasCode(validateSceneMetadata('battle', 2, badShotDpr), 'metadata-screenshot'));
  const badWindow = cloneJson(makeSceneMetadata('battle', 1));
  badWindow.window.innerWidth = 1280;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badWindow), 'metadata-window'));
  const badViewport = cloneJson(makeSceneMetadata('battle', 1));
  badViewport.viewport = { width: 800, height: 600 };
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badViewport), 'metadata-viewport'));

  // Counts + boxes + textBoxes inconsistencies.
  const badCount = cloneJson(makeSceneMetadata('battle', 1));
  badCount.counts.boxes = 3;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badCount), 'metadata-counts'));
  const dupBox = cloneJson(makeSceneMetadata('battle', 1));
  dupBox.boxes[1].key = dupBox.boxes[0].key;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, dupBox), 'metadata-boxes'));
  const badBoxRect = cloneJson(makeSceneMetadata('battle', 1));
  badBoxRect.boxes[0].rect = [0, 0, Number.NaN, 10];
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badBoxRect), 'metadata-boxes'));
  const negBoxRect = cloneJson(makeSceneMetadata('battle', 1));
  negBoxRect.boxes[0].rect = [0, 0, -1, 10];
  assert.ok(hasCode(validateSceneMetadata('battle', 1, negBoxRect), 'metadata-boxes'));

  const dupText = cloneJson(makeSceneMetadata('battle', 1));
  dupText.textBoxes[1].id = dupText.textBoxes[0].id;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, dupText), 'metadata-textboxes'));
  const emptyText = cloneJson(makeSceneMetadata('battle', 1));
  emptyText.textBoxes = [];
  emptyText.counts.textBoxes = 0;
  emptyText.counts.textRects = 0;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, emptyText), 'metadata-textboxes'), 'empty textBoxes rejected (M57 trap)');
  const nanBaseline = cloneJson(makeSceneMetadata('battle', 1));
  nanBaseline.textBoxes[0].baselineCss = Number.NaN;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, nanBaseline), 'metadata-textboxes'));
  const infFont = cloneJson(makeSceneMetadata('battle', 1));
  infFont.textBoxes[0].fontSizeCss = Number.POSITIVE_INFINITY;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, infFont), 'metadata-textboxes'));
  const zeroVis = cloneJson(makeSceneMetadata('battle', 1));
  zeroVis.textBoxes[0].visibleTextRect = [12, 22, 0, 20];
  assert.ok(hasCode(validateSceneMetadata('battle', 1, zeroVis), 'metadata-textboxes'));
  const outsideVis = cloneJson(makeSceneMetadata('battle', 1));
  outsideVis.textBoxes[0].visibleTextRect = [380, 22, 40, 20];
  assert.ok(hasCode(validateSceneMetadata('battle', 1, outsideVis), 'metadata-textboxes'), 'visibleTextRect must lie inside viewport');
  const badLineRects = cloneJson(makeSceneMetadata('battle', 1));
  badLineRects.textBoxes[0].lineRects = [];
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badLineRects), 'metadata-textboxes'));
  const badClip = cloneJson(makeSceneMetadata('battle', 1));
  badClip.textBoxes[0].clipRects = [[0, 0, -5, 10]];
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badClip), 'metadata-textboxes'));

  const clippedCount = cloneJson(makeSceneMetadata('battle', 1));
  clippedCount.clippedTextBoxes = [{ id: 'x', text: 'ff', textRect: [0, 0, 10, 10] }];
  assert.ok(hasCode(validateSceneMetadata('battle', 1, clippedCount), 'metadata-counts'));
  const clippedOk = cloneJson(makeSceneMetadata('battle', 1));
  clippedOk.clippedTextBoxes = [{ id: 'x', text: 'ff', textRect: [0, 0, 10, 10] }];
  clippedOk.counts.clippedTextBoxes = 1;
  assert.equal(validateSceneMetadata('battle', 1, clippedOk).ok, true);

  // Frozen state / seed / stop / CSS checks.
  const badSeed = cloneJson(makeSceneMetadata('battle', 1));
  badSeed.frozenState.seed = 1;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badSeed, { seed: OFFICIAL_GOLDEN_DEFAULT_SEED }), 'metadata-seed'));
  const notStopped = cloneJson(makeSceneMetadata('battle', 1));
  notStopped.frozenState.runtimeStopped = false;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, notStopped), 'metadata-frozen'));
  const noCss = cloneJson(makeSceneMetadata('battle', 1));
  noCss.freezeCssApplied = false;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, noCss), 'metadata-freeze'));
  const badFrames = cloneJson(makeSceneMetadata('battle', 1));
  badFrames.frozenState.framesAdvanced = -1;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, badFrames), 'metadata-frozen'));

  // snake_case aliases are NOT silently accepted.
  const snake = cloneJson(makeSceneMetadata('battle', 1));
  snake.text_boxes = snake.textBoxes;
  delete snake.textBoxes;
  const snakeRes = validateSceneMetadata('battle', 1, snake);
  assert.equal(snakeRes.ok, false);
  assert.ok(hasCode(snakeRes, 'missing-field'));
  const snakeBox = cloneJson(makeSceneMetadata('battle', 1));
  snakeBox.textBoxes[0].visible_text_rect = snakeBox.textBoxes[0].visibleTextRect;
  delete snakeBox.textBoxes[0].visibleTextRect;
  assert.ok(hasCode(validateSceneMetadata('battle', 1, snakeBox), 'metadata-textboxes'));

  // null / undefined / primitives / arrays never throw, always fail.
  for (const bad of [null, undefined, 42, 'meta', [], true]) {
    assert.doesNotThrow(() => validateSceneMetadata('battle', 1, bad));
    assert.equal(validateSceneMetadata('battle', 1, bad).ok, false);
  }

  // Prototype inheritance is NOT treated as own fields.
  const inherited = Object.create(makeSceneMetadata('battle', 1));
  assert.equal(validateSceneMetadata('battle', 1, inherited).ok, false, 'inherited properties must not satisfy required own fields');

  // Object.create(null) with own valid fields is accepted.
  const nullProto = Object.assign(Object.create(null), cloneJson(makeSceneMetadata('battle', 1)));
  const nullProtoRes = validateSceneMetadata('battle', 1, nullProto);
  assert.equal(nullProtoRes.ok, true, JSON.stringify(nullProtoRes.errors));

  // Throwing getters fail closed (coded error, no crash).
  const getterThrow = cloneJson(makeSceneMetadata('battle', 1));
  Object.defineProperty(getterThrow, 'scene', { enumerable: true, get() { throw new Error('boom'); } });
  let getterRes = null;
  assert.doesNotThrow(() => { getterRes = validateSceneMetadata('battle', 1, getterThrow); });
  assert.equal(getterRes.ok, false);
  assert.ok(hasCode(getterRes, 'unreadable-field'));
  const tbGetter = cloneJson(makeSceneMetadata('battle', 1));
  Object.defineProperty(tbGetter.textBoxes[0], 'baselineCss', { enumerable: true, get() { throw new Error('boom'); } });
  let tbGetterRes = null;
  assert.doesNotThrow(() => { tbGetterRes = validateSceneMetadata('battle', 1, tbGetter); });
  assert.equal(tbGetterRes.ok, false);
  assert.ok(hasCode(tbGetterRes, 'metadata-textboxes'));
});

// --------------------------------------------------------------- adapter evidence

test('M335 buildGoldenEvidenceForAdapter: adapter shapes, scale/dpr, clipped exclusion, malformed fail-closed, copy isolation', () => {
  const meta = makeSceneMetadata('battle', 2);
  meta.clippedTextBoxes = [{ id: 'battle:clip:0', path: 'x', text: 'off', textRect: [0, 2000, 10, 10], clipRects: [[0, 0, 390, 844]], reason: 'fully clipped' }];
  meta.counts.clippedTextBoxes = 1;
  const ev = buildGoldenEvidenceForAdapter(meta);
  assert.equal(ev.scene, 'battle');
  assert.equal(ev.dpr, 2);
  assert.equal(ev.scale, 2);
  assert.equal(ev.textNodes.length, 2);
  assert.equal(ev.goldenNodes.length, 2);
  assert.equal(ev.textContents.length, 2);
  assert.deepEqual(ev.counts, { textRectsCount: 2, evaluatedInkMassBands: 2, clippedTextBoxes: 1 });
  // textRects are device px (CSS * dpr).
  assert.deepEqual(ev.textNodes[0], { path: 'battle:text:0', textRects: [[24, 44, 80, 40]] });
  // goldenNodes shape matches compare-metrics golden/<case>.json nodes (path/style/lines).
  assert.equal(ev.goldenNodes[0].path, 'battle:text:0');
  assert.equal(ev.goldenNodes[0].style.fontSize, '48px');
  assert.equal(ev.goldenNodes[0].style.opacity, 1);
  assert.deepEqual(ev.goldenNodes[0].lines, [{ x: 24, baseline: 76, width: 80, text: '1:45' }]);
  assert.deepEqual(ev.textContents[1], { id: 'battle:text:1', text: '说明文本' });

  // Explicit scale override (e.g. DPR1 golden compared against scale 1).
  const ev1 = buildGoldenEvidenceForAdapter(meta, { scale: 1 });
  assert.equal(ev1.scale, 1);
  assert.deepEqual(ev1.textNodes[0].textRects, [[12, 22, 40, 20]]);
  assert.equal(ev1.goldenNodes[0].style.fontSize, '24px');

  // -0 normalized to 0 (not -0) before scaling.
  const negZeroMeta = cloneJson(makeSceneMetadata('battle', 1));
  negZeroMeta.textBoxes[0].visibleTextRect = [-0, 0, 10, 10];
  const evZero = buildGoldenEvidenceForAdapter(negZeroMeta);
  assert.ok(Object.is(evZero.textNodes[0].textRects[0][0], 0));

  // Mutation of returned objects must not alter the source metadata.
  const beforeMeta = JSON.stringify(meta);
  ev.textNodes[0].textRects[0][0] = 99999;
  ev.goldenNodes[0].lines[0].text = 'MUTATED';
  ev.textContents[0].text = 'MUTATED';
  ev.counts.textRectsCount = 0;
  assert.equal(JSON.stringify(meta), beforeMeta);
  assert.equal(buildGoldenEvidenceForAdapter(meta).textNodes[0].textRects[0][0], 24);

  // Malformed metadata fails closed.
  assert.throws(() => buildGoldenEvidenceForAdapter(null), /plain object/);
  assert.throws(() => buildGoldenEvidenceForAdapter(undefined), /plain object/);
  assert.throws(() => buildGoldenEvidenceForAdapter({ ...meta, textBoxes: [] }), /non-empty array/);
  assert.throws(() => buildGoldenEvidenceForAdapter({ ...meta, textBoxes: undefined }), /non-empty array/);
  assert.throws(() => buildGoldenEvidenceForAdapter({ ...meta, scene: '' }), /metadata\.scene/);
  assert.throws(() => buildGoldenEvidenceForAdapter({ ...meta, dpr: Number.NaN }), /metadata\.dpr/);
  assert.throws(() => buildGoldenEvidenceForAdapter(meta, { scale: 0 }), /scale must be a positive finite/);
  assert.throws(() => buildGoldenEvidenceForAdapter(meta, { scale: Number.NaN }), /scale must be a positive finite/);
  assert.throws(() => buildGoldenEvidenceForAdapter(meta, { scale: Number.POSITIVE_INFINITY }), /scale must be a positive finite/);
  for (const mutate of [
    (m) => { m.textBoxes[0].visibleTextRect = [0, 0, 0, 10]; },
    (m) => { m.textBoxes[0].visibleTextRect = [0, 0, Number.NaN, 10]; },
    (m) => { m.textBoxes[0].baselineCss = Number.POSITIVE_INFINITY; },
    (m) => { m.textBoxes[0].fontSizeCss = -1; },
    (m) => { m.textBoxes[0].text = ''; },
    (m) => { delete m.textBoxes[0].id; },
    (m) => { delete m.textBoxes[0].visibleTextRect; m.textBoxes[0].visible_text_rect = [1, 2, 3, 4]; },
    (m) => { m.clippedTextBoxes = {}; },
  ]) {
    const bad = cloneJson(meta);
    mutate(bad);
    assert.throws(() => buildGoldenEvidenceForAdapter(bad), /must|missing/i);
  }
  const throwing = cloneJson(meta);
  Object.defineProperty(throwing.textBoxes[0], 'text', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => buildGoldenEvidenceForAdapter(throwing), /text/);
  // Prototype-inherited fields are not accepted as own.
  const inherited = Object.create(cloneJson(meta));
  assert.throws(() => buildGoldenEvidenceForAdapter(inherited), /scene/);
});

// --------------------------------------------------------------- corpus artifacts + verify

test('M335 corpus artifacts + write + verify round trip (official golden, deterministic corpusHash)', () => {
  const a = makeArtifacts();
  assert.equal(a.goldenKind, OFFICIAL_GOLDEN_KIND);
  assert.equal(a.formalEnvCheck.ok, true, JSON.stringify(a.formalEnvCheck.errors));
  assert.equal(a.manifest.goldenKind, OFFICIAL_GOLDEN_KIND);
  assert.equal(a.manifest.goldenProvenance, 'official-chrome');
  assert.equal(a.manifest.goldenSource, OFFICIAL_GOLDEN_SOURCE);
  assert.equal(a.manifest.corpusHash, a.hashes.corpusHash);
  assert.equal(a.corpus.goldenKind, OFFICIAL_GOLDEN_KIND);
  assert.equal(a.corpus.seed, OFFICIAL_GOLDEN_DEFAULT_SEED);
  assert.deepEqual(a.corpus.dprs, [1, 2]);
  assert.deepEqual(Object.keys(a.hashes.files), [
    'battle/dpr1/golden.png', 'battle/dpr1/metadata.json',
    'battle/dpr2/golden.png', 'battle/dpr2/metadata.json',
    'corpus.json', 'deck/dpr1/golden.png', 'deck/dpr1/metadata.json',
    'deck/dpr2/golden.png', 'deck/dpr2/metadata.json', 'environment.json',
  ]);
  assert.equal(a.manifest.environmentFormalCheck.ok, true);
  assert.equal(a.manifest.files.length, Object.keys(a.hashes.files).length);
  for (const f of a.manifest.files) {
    assert.equal(f.sha256, a.hashes.files[f.path].sha256);
    assert.equal(f.bytes, a.hashes.files[f.path].bytes);
  }
  assert.equal(a.corpus.scenes.length, 2);
  assert.equal(a.corpus.scenes[0].id, 'battle');
  assert.equal(a.corpus.scenes[0].perDpr['1'].screenshot.width, 390);
  assert.equal(a.corpus.scenes[0].perDpr['2'].screenshot.width, 780);
  assert.ok(a.corpus.scenes[0].mapping.differences.length >= 4);
  assert.ok(a.corpus.scenes[1].mapping.differences.length >= 3);

  // Deterministic: same inputs → same corpusHash; capturedAt only touches manifest.
  const b = makeArtifacts({ capturedAt: '2026-12-27T00:00:00.000Z' });
  assert.equal(b.hashes.corpusHash, a.hashes.corpusHash);
  assert.deepEqual(b.hashes, a.hashes);
  assert.notEqual(b.manifest.capturedAt, a.manifest.capturedAt);
  // Seed is part of corpus.json → changes corpusHash.
  const seeded = makeArtifacts({ seed: 42 });
  assert.notEqual(seeded.hashes.corpusHash, a.hashes.corpusHash);

  // Copy isolation: mutating artifacts must not mutate SCENE_SPECS or source inputs.
  const presetEquivalentBefore = SCENE_SPECS.battle.mapping.presetEquivalent;
  a.corpus.scenes[0].mapping.presetEquivalent = 'MUTATED';
  a.manifest.source.gameHtmlSha256 = 'f'.repeat(64);
  assert.equal(SCENE_SPECS.battle.mapping.presetEquivalent, presetEquivalentBefore);
  assert.equal(makeSource().gameHtmlSha256, 'a'.repeat(64));

  withTempDir((dir) => {
    const written = writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    assert.ok(written.includes('hashes.json'));
    assert.ok(written.includes('manifest.json'));
    assert.ok(written.includes('battle/dpr1/golden.png'));
    const res = verifyOfficialGoldenCorpus(dir);
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.corpusHash, a.hashes.corpusHash);
    assert.equal(res.manifest.goldenKind, OFFICIAL_GOLDEN_KIND);
    assert.equal(res.environment.chrome.version, '159.0.8154.113');
    assert.equal(res.scenes.battle['1'].metadata.textBoxes.length, 2);
    assert.equal(res.scenes.battle['2'].screenshot.width, 780);
    assert.equal(res.scenes.deck['2'].screenshot.height, 1688);
    assert.equal(res.scenes.deck['1'].textBoxes, undefined);
    assert.equal(res.scenes.deck['1'].metadata.dpr, 1);
    // verify() returns fresh objects (mutating result does not poison next verify).
    res.scenes.battle['1'].metadata.scene = 'MUTATED';
    res.manifest.goldenKind = 'MUTATED';
    const res2 = verifyOfficialGoldenCorpus(dir);
    assert.equal(res2.ok, true);
    assert.equal(res2.scenes.battle['1'].metadata.scene, 'battle');
    assert.equal(res2.manifest.goldenKind, OFFICIAL_GOLDEN_KIND);
  });

  // verify on missing / non-existent / non-string paths fails closed.
  assert.equal(verifyOfficialGoldenCorpus(path.join(os.tmpdir(), 'm335-does-not-exist-xyz')).ok, false);
  assert.ok(hasCode(verifyOfficialGoldenCorpus(path.join(os.tmpdir(), 'm335-does-not-exist-xyz')), 'missing-dir'));
  for (const bad of [null, undefined, '', 42]) {
    const r = verifyOfficialGoldenCorpus(bad);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'invalid-arg'));
  }
});

test('M335 P2-2: summary markdown is written only after verifyOfficialGoldenCorpus passes; failures leave no ok=true summary', () => {
  // Success path: verify runs first, real result is embedded in the summary.
  withTempDir((dir) => {
    const artifacts = makeArtifacts();
    const out = finalizeOfficialGoldenCorpus({ outDir: dir, artifacts, results: makeFinalizeResults() });
    assert.equal(out.ok, true, JSON.stringify(out.failure));
    assert.equal(out.verify.ok, true);
    assert.equal(out.failure, null);
    assert.equal(out.summaryPath, path.join(dir, 'M335-OFFICIAL-GOLDEN.md'));
    assert.equal(fs.existsSync(out.summaryPath), true);
    const md = fs.readFileSync(out.summaryPath, 'utf8');
    assert.match(md, /- self-verification \(verifyOfficialGoldenCorpus\): ok=true\n/);
    assert.match(md, /- corpusHash: [0-9a-f]{64}\n/);
    assert.ok(md.includes(artifacts.hashes.corpusHash));
    const verify = verifyOfficialGoldenCorpus(dir);
    assert.equal(verify.ok, true, JSON.stringify(verify.errors));
    assert.equal(verify.corpusHash, artifacts.hashes.corpusHash);
  });

  // Verify failure path: a corrupted hash manifest makes verify fail after write.
  withTempDir((dir) => {
    const stale = path.join(dir, 'M335-OFFICIAL-GOLDEN.md');
    fs.writeFileSync(stale, '- self-verification (verifyOfficialGoldenCorpus): ok=true\n', 'utf8');
    const bad = makeArtifacts();
    const badSha = 'f'.repeat(64);
    bad.hashes.files['battle/dpr1/golden.png'].sha256 = badSha;
    bad.hashes.corpusHash = computeCorpusHashFromFiles(bad.hashes.files);
    bad.manifest.corpusHash = bad.hashes.corpusHash;
    bad.manifest.files = bad.manifest.files.map((f) => (f.path === 'battle/dpr1/golden.png' ? { ...f, sha256: badSha } : f));
    const out = finalizeOfficialGoldenCorpus({ outDir: dir, artifacts: bad, results: makeFinalizeResults() });
    assert.equal(out.ok, false);
    assert.equal(out.summaryPath, null);
    assert.equal(out.verify.ok, false);
    assert.ok(hasCode(out.verify, 'hash-mismatch'));
    assert.equal(out.failure.code, 'self-verify-failed');
    assert.ok(out.failure.blocker.includes('hash-mismatch@battle/dpr1/golden.png'), out.failure.blocker);
    assert.ok(out.failure.verifyErrors.some((e) => e.code === 'hash-mismatch'));
    assert.equal(fs.existsSync(stale), false, 'stale ok=true summary must be removed on verify failure');
    assert.equal(fs.readdirSync(dir).some((n) => n.endsWith('.md')), false);
  });

  // corpusHash drift after write (verify ok, declared hash differs) → failure, no summary.
  withTempDir((dir) => {
    const drift = makeArtifacts();
    const realHash = drift.hashes.corpusHash;
    let reads = 0;
    Object.defineProperty(drift.hashes, 'corpusHash', {
      enumerable: true,
      configurable: true,
      get() { reads += 1; return reads === 1 ? realHash : 'd'.repeat(64); },
    });
    const out = finalizeOfficialGoldenCorpus({ outDir: dir, artifacts: drift, results: makeFinalizeResults() });
    assert.equal(out.ok, false);
    assert.equal(out.verify.ok, true);
    assert.equal(out.verify.corpusHash, realHash);
    assert.equal(out.failure.code, 'self-verify-failed');
    assert.equal(out.failure.blocker, 'corpusHash drift after write');
    assert.equal(out.summaryPath, null);
    assert.equal(fs.existsSync(path.join(dir, 'M335-OFFICIAL-GOLDEN.md')), false);
  });

  // Hostile / malformed options fail closed (own-property reads only).
  const own = { outDir: '', artifacts: makeArtifacts(), results: makeFinalizeResults() };
  assert.throws(() => finalizeOfficialGoldenCorpus(), /outDir/);
  assert.throws(() => finalizeOfficialGoldenCorpus(null), /plain object/);
  assert.throws(() => finalizeOfficialGoldenCorpus([]), /plain object/);
  assert.throws(() => finalizeOfficialGoldenCorpus(own), /outDir/);
  assert.throws(() => finalizeOfficialGoldenCorpus({ outDir: 42, artifacts: makeArtifacts(), results: makeFinalizeResults() }), /outDir/);
  assert.throws(() => finalizeOfficialGoldenCorpus({ outDir: path.join(os.tmpdir(), 'm335-never-written'), artifacts: null, results: makeFinalizeResults() }), /artifacts/);
  assert.throws(() => finalizeOfficialGoldenCorpus({ outDir: path.join(os.tmpdir(), 'm335-never-written'), artifacts: makeArtifacts(), results: null }), /results/);
  assert.throws(() => finalizeOfficialGoldenCorpus(Object.create({ outDir: os.tmpdir(), artifacts: makeArtifacts(), results: makeFinalizeResults() })), /outDir/);
  const throwing = { artifacts: makeArtifacts(), results: makeFinalizeResults() };
  Object.defineProperty(throwing, 'outDir', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => finalizeOfficialGoldenCorpus(throwing), /unreadable/);
  // Object.create(null) options with own fields are accepted.
  withTempDir((dir) => {
    const nullProto = Object.assign(Object.create(null), { outDir: dir, artifacts: makeArtifacts(), results: makeFinalizeResults() });
    const out = finalizeOfficialGoldenCorpus(nullProto);
    assert.equal(out.ok, true);
    assert.equal(fs.existsSync(out.summaryPath), true);
  });

  // Source teeth: verify runs before the summary is built, never a hardcoded verify result.
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(src.includes('verify: { ok: true'), false);
  assert.match(src, /finalizeOfficialGoldenCorpus\(\{ outDir, artifacts, results \}\)/);
  const verifyIdx = src.indexOf('const verify = verifyOfficialGoldenCorpus(outDir);');
  const summaryIdx = src.indexOf('const summary = buildSummaryMarkdown({ artifacts, verify, results, outDir });');
  assert.ok(verifyIdx > 0 && summaryIdx > verifyIdx, 'verifyOfficialGoldenCorpus must run before buildSummaryMarkdown');
  assert.match(src, /results\.blockers\.push\(\{ arm: 'self-verify', error: finalized\.failure\.blocker \}\)/);
  // failWrite removes any stale summary so an early failure cannot leave an ok=true md beside capture-failure.json.
  assert.match(src, /fs\.rmSync\(path\.join\(outDir, 'M335-OFFICIAL-GOLDEN\.md'\), \{ force: true \}\)/);
});

test('M335 verifyOfficialGoldenCorpus tamper teeth: hash/env/metadata/png/manifest/goldenKind layers all fail closed', () => {
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    assert.equal(verifyOfficialGoldenCorpus(dir).ok, true);
  });

  // 1) screenshot byte tamper → hash-mismatch
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const p = path.join(dir, 'battle', 'dpr1', 'golden.png');
    const buf = fs.readFileSync(p);
    buf[buf.length - 1] ^= 0xff;
    fs.writeFileSync(p, buf);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'hash-mismatch'));
    assert.ok(r.errors.some((e) => e.code === 'hash-mismatch' && e.path === 'battle/dpr1/golden.png'));
  });

  // 2) metadata content tamper → hash-mismatch
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const p = path.join(dir, 'deck', 'dpr2', 'metadata.json');
    const m = JSON.parse(fs.readFileSync(p, 'utf8'));
    m.textBoxes[0].text = '篡改';
    fs.writeFileSync(p, `${JSON.stringify(m, null, 2)}\n`);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'hash-mismatch'));
  });

  // 3) hashes.json corpusHash tamper → corpus-hash-mismatch
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const hp = path.join(dir, 'hashes.json');
    const h = JSON.parse(fs.readFileSync(hp, 'utf8'));
    h.corpusHash = '0'.repeat(64);
    fs.writeFileSync(hp, `${JSON.stringify(h, null, 2)}\n`);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'corpus-hash-mismatch'));
  });

  // 4) missing file → missing-file
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    fs.rmSync(path.join(dir, 'deck', 'dpr2', 'metadata.json'));
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'missing-file'));
  });

  // 5) manifest goldenKind downgraded → golden-kind-invalid
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const mp = path.join(dir, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
    m.goldenKind = 'dom-mirror';
    fs.writeFileSync(mp, `${JSON.stringify(m, null, 2)}\n`);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'golden-kind-invalid'));
  });

  // 6) environment non-formal (Chrome 140) with recomputed hashes → env-invalid
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const ep = path.join(dir, 'environment.json');
    const env = JSON.parse(fs.readFileSync(ep, 'utf8'));
    env.chrome.version = '140.0.7339.16';
    rewriteCorpusFile(dir, 'environment.json', `${JSON.stringify(env, null, 2)}\n`);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'env-invalid'), JSON.stringify(r.errors));
  });

  // 7) metadata dpr mismatch with recomputed hashes → metadata-invalid
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const rel = 'deck/dpr2/metadata.json';
    const m = JSON.parse(fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8'));
    m.dpr = 1;
    rewriteCorpusFile(dir, rel, `${JSON.stringify(m, null, 2)}\n`);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'metadata-invalid'));
  });

  // 8) metadata box count mismatch (not hidden by hash update) → metadata-invalid
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const rel = 'battle/dpr1/metadata.json';
    const m = JSON.parse(fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8'));
    m.textBoxes.pop();
    rewriteCorpusFile(dir, rel, `${JSON.stringify(m, null, 2)}\n`);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'metadata-invalid'));
  });

  // 9) PNG with broken IHDR CRC (hash updated) → png-invalid
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const rel = 'battle/dpr2/golden.png';
    const png = makePngHeader(780, 1688);
    png[19] ^= 0x01;
    rewriteCorpusFile(dir, rel, png);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'png-invalid'));
  });

  // 10) PNG valid but wrong dims (hash updated) → png-invalid
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    rewriteCorpusFile(dir, 'battle/dpr1/golden.png', makePngHeader(391, 844));
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'png-invalid'));
  });

  // 11) manifest.files mismatch → manifest-files-mismatch
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    const mp = path.join(dir, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
    m.files[0].sha256 = 'f'.repeat(64);
    fs.writeFileSync(mp, `${JSON.stringify(m, null, 2)}\n`);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'manifest-files-mismatch'));
  });

  // 12) malformed JSON → invalid-json (no throw)
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, makeArtifacts());
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{ not json');
    let r = null;
    assert.doesNotThrow(() => { r = verifyOfficialGoldenCorpus(dir); });
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'invalid-json'));
  });
});

test('M335 corpus builder fail-closed: non-formal env never claims official-golden; malformed inputs throw', () => {
  // Linux/SwiftShader reference env → nonformal-reference (never official-golden).
  const linux = makeArtifacts({ environment: makeLinuxReferenceEnvManifest() });
  assert.equal(linux.goldenKind, OFFICIAL_GOLDEN_NONFORMAL_KIND);
  assert.equal(linux.manifest.goldenKind, OFFICIAL_GOLDEN_NONFORMAL_KIND);
  assert.equal(linux.formalEnvCheck.ok, false);
  assert.equal(linux.manifest.environmentFormalCheck.ok, false);
  withTempDir((dir) => {
    writeOfficialGoldenCorpusFiles(dir, linux);
    const r = verifyOfficialGoldenCorpus(dir);
    assert.equal(r.ok, false);
    assert.ok(hasCode(r, 'golden-kind-invalid'), JSON.stringify(r.errors));
  });

  const base = { environment: makeFormalEnvManifest(), scenes: makeScenes(), source: makeSource() };
  assert.throws(() => buildOfficialGoldenCorpusArtifacts(null), /plain object/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, environment: null }), /environment/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, environment: makeFormalEnvManifest((m) => { m.viewport = { width: 800, height: 600 }; }) }), /viewport/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, seed: 0 }), /seed/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, seed: 1.5 }), /seed/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, seed: Number.NaN }), /seed/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, viewport: { width: 800, height: 600 } }), /viewport/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, dprs: [1] }), /dprs/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, dprs: [2, 1, 3] }), /dprs/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, goldenSource: '' }), /goldenSource/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, source: { ...makeSource(), game: 'boxhead' } }), /source\.game/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, source: { ...makeSource(), gameJsSha256: 'zz' } }), /gameJsSha256/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, source: { ...makeSource(), servedFrom: 'cdn' } }), /servedFrom/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, scenes: [] }), /non-empty array/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, scenes: [makeScenes()[0], makeScenes()[0]] }), /duplicate scene/);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, scenes: [{ ...makeScenes()[0], id: 'title' }] }), /unknown scene/);

  // Missing DPR2 / malformed screenshot / invalid metadata in scene material.
  const noDpr2 = makeScenes();
  delete noDpr2[0].perDpr[2];
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, scenes: noDpr2 }), /perDpr\[2\]/);
  const badPng = makeScenes();
  badPng[0].perDpr[1].screenshot = Buffer.from('not a png');
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, scenes: badPng }), /too short|PNG/);
  const badMeta = makeScenes();
  badMeta[0].perDpr[1].metadata = { ...badMeta[0].perDpr[1].metadata, counts: { boxes: 999, textBoxes: 2, textRects: 2, clippedTextBoxes: 0 } };
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, scenes: badMeta }), /invalid metadata/);
  const wrongSize = makeScenes();
  wrongSize[0].perDpr[1].screenshot = makePngHeader(800, 600);
  assert.throws(() => buildOfficialGoldenCorpusArtifacts({ ...base, scenes: wrongSize }), /PNG dims/);

  // Throwing getters / prototype inheritance on options fail closed.
  const throwingOpts = { ...base, source: { ...makeSource() } };
  Object.defineProperty(throwingOpts, 'scenes', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => buildOfficialGoldenCorpusArtifacts(throwingOpts), /unreadable/);
  const inheritedOpts = Object.create({ ...base });
  assert.throws(() => buildOfficialGoldenCorpusArtifacts(inheritedOpts), /environment/);
  // Object.create(null) options with own fields are accepted.
  const nullProtoOpts = Object.assign(Object.create(null), base);
  const built = buildOfficialGoldenCorpusArtifacts(nullProtoOpts);
  assert.equal(built.goldenKind, OFFICIAL_GOLDEN_KIND);

  // writeOfficialGoldenCorpusFiles rejects traversal paths and malformed artifacts.
  withTempDir((dir) => {
    assert.throws(() => writeOfficialGoldenCorpusFiles(dir, null), /artifacts/);
    assert.throws(() => writeOfficialGoldenCorpusFiles('', makeArtifacts()), /outDir/);
    assert.throws(() => writeOfficialGoldenCorpusFiles(dir, { files: [{ path: '../escape.txt', data: 'x' }], hashes: {}, manifest: {} }), /invalid segment/);
  });
});

// --------------------------------------------------------------- adapter interface

test('M335 buildOfficialGoldenVsChromeArm: M255 adapter accepts official-golden arm; cross-env/missing/overflow fail closed', () => {
  const artifacts = makeArtifacts();
  const env = makeFormalEnvManifest();
  const metrics = {
    1: { paint: 0.001, blob: 2, ink: 0.32, inkMass: 0.024, textRectsCount: 2, evaluatedInkMassBands: 2, textMismatches: 0 },
    2: { paint: 0.002, blob: 5, ink: 0.41, inkMass: 0.06, textRectsCount: 2, evaluatedInkMassBands: 2, textMismatches: 0 },
  };
  const arm = buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: env, perDprMetrics: metrics });
  assert.equal(arm.goldenProvenance, 'official-chrome');
  assert.equal(arm.goldenKind, OFFICIAL_GOLDEN_KIND);
  assert.equal(arm.goldenSource, OFFICIAL_GOLDEN_SOURCE);
  assert.equal(arm.goldenCorpusHash, artifacts.hashes.corpusHash);
  assert.deepEqual(arm.goldenEnvironment, env);
  assert.deepEqual(arm.perDpr[1], metrics[1]);
  assert.deepEqual(arm.perDpr[2], metrics[2]);
  assert.notEqual(arm.perDpr[1], metrics[1]);

  // The M255 adapter accepts the official-golden arm and emits verbatim measurements.
  const input = makeVisualEvidenceInput();
  input.vsChrome = arm;
  const res = normalizeVisualEvidence(input);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.measurements.vsChrome.paint, 0.002);
  assert.equal(res.measurements.vsChrome.blob, 5);
  assert.equal(res.measurements.vsChrome.ink, 0.41);
  assert.equal(res.measurements.vsChrome.inkMass, 0.06);
  assert.equal(res.measurements.disclosure.golden.provenance, 'official-chrome');
  assert.equal(res.verdicts.vsChrome.pass, true);

  // Over-gate metrics are emitted verbatim pass=false (never clamped/hidden).
  const over = cloneJson(metrics);
  over[1].paint = 0.9;
  over[2].ink = 9.5;
  const overArm = buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: env, perDprMetrics: over });
  const overInput = makeVisualEvidenceInput();
  overInput.vsChrome = overArm;
  const overRes = normalizeVisualEvidence(overInput);
  assert.equal(overRes.ok, true);
  assert.equal(overRes.verdicts.vsChrome.pass, false);
  assert.deepEqual(overRes.verdicts.vsChrome.failingMetrics.slice().sort(), ['ink', 'paint']);
  assert.equal(overRes.measurements.vsChrome.paint, 0.9);
  assert.equal(overRes.measurements.vsChrome.ink, 9.5);

  // textMismatches > 0 is rejected by the adapter through the official arm.
  const mis = cloneJson(metrics);
  mis[1].textMismatches = 1;
  const misArm = buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: env, perDprMetrics: mis });
  assert.equal(misArm.perDpr[1].textMismatches, 1);
  const misInput = makeVisualEvidenceInput();
  misInput.vsChrome = misArm;
  const misRes = normalizeVisualEvidence(misInput);
  assert.equal(misRes.ok, false);
  assert.ok(misRes.errors.some((e) => e.code === 'text-mismatch'));

  // Cross-environment arm (same major 159, different full version) is rejected by the adapter.
  const diffVerEnv = makeFormalEnvManifest((m) => { m.chrome.version = '159.0.8154.999'; });
  const diffVerArm = buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: diffVerEnv, perDprMetrics: metrics });
  const diffVerInput = makeVisualEvidenceInput();
  diffVerInput.vsChrome = diffVerArm;
  const diffVerRes = normalizeVisualEvidence(diffVerInput);
  assert.equal(diffVerRes.ok, false);
  assert.ok(diffVerRes.errors.some((e) => e.code === 'env-mismatch' && e.path.startsWith('vsChrome.goldenEnvironment')), JSON.stringify(diffVerRes.errors));

  // Malformed / hostile inputs fail closed.
  assert.throws(() => buildOfficialGoldenVsChromeArm(), /manifest/);
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: { ...artifacts.manifest, goldenKind: 'dom-mirror' }, environment: env, perDprMetrics: metrics }), /goldenKind/);
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: { ...artifacts.manifest, goldenProvenance: 'typora' }, environment: env, perDprMetrics: metrics }), /goldenProvenance/);
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: { ...artifacts.manifest, goldenSource: '' }, environment: env, perDprMetrics: metrics }), /goldenSource/);
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: { ...artifacts.manifest, corpusHash: 'zz' }, environment: env, perDprMetrics: metrics }), /corpusHash/);
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: makeLinuxReferenceEnvManifest(), perDprMetrics: metrics }), /not formal-clean/);
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: env, perDprMetrics: { 1: metrics[1] } }), /missing DPR=2/);
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: env, perDprMetrics: null }), /perDprMetrics/);
  const missingInkMass = cloneJson(metrics);
  missingInkMass[2].ink_mass = missingInkMass[2].inkMass;
  delete missingInkMass[2].inkMass;
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: env, perDprMetrics: missingInkMass }), /missing inkMass/);
  for (const [key, badVal] of [['paint', Number.NaN], ['ink', Number.POSITIVE_INFINITY], ['inkMass', -0.1], ['blob', 1.5], ['blob', -1], ['textRectsCount', 0], ['evaluatedInkMassBands', 0], ['paint', '0.1']]) {
    const bad = cloneJson(metrics);
    bad[1][key] = badVal;
    assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: env, perDprMetrics: bad }), new RegExp(key), `${key}=${String(badVal)}`);
  }
  const throwingMetrics = cloneJson(metrics);
  Object.defineProperty(throwingMetrics, '1', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => buildOfficialGoldenVsChromeArm({ manifest: artifacts.manifest, environment: env, perDprMetrics: throwingMetrics }), /unreadable|DPR=1/);

  // Copy isolation both directions.
  arm.goldenEnvironment.gpu.unmaskedRenderer = 'MUTATED';
  metrics[1].paint = 99;
  assert.match(env.gpu.unmaskedRenderer, /AMD/);
  assert.equal(arm.perDpr[1].paint, 0.001);
});

test('M335 visualize seam: assembleVisualEvidence official-golden override (default dom-mirror unchanged)', () => {
  const env = makeFormalEnvManifest();
  const perDpr = {
    1: {
      box: { maxBoxDelta: 0.1, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, textMismatches: 0 },
      vsChrome: { paint: 0.001, blob: 1, ink: 0.3, inkMass: 0.04, textRectsCount: 2, evaluatedInkMassBands: 2, textMismatches: 0 },
      irVsOld: { deltaGt4: 0, maxDelta: 1 },
    },
    2: {
      box: { maxBoxDelta: 0.2, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, textMismatches: 0 },
      vsChrome: { paint: 0.002, blob: 3, ink: 0.4, inkMass: 0.05, textRectsCount: 2, evaluatedInkMassBands: 2, textMismatches: 0 },
      irVsOld: { deltaGt4: 0, maxDelta: 1 },
    },
  };

  // Default path unchanged: dom-mirror disclosure.
  const def = assembleVisualEvidence({ environment: env, perDpr });
  assert.equal(def.vsChrome.goldenKind, GOLDEN_KIND_DOM_MIRROR);
  assert.match(def.vsChrome.goldenSource, /NOT the official golden corpus/);
  // M345: adapter now enforces goldenKind === 'official-golden' (fail-closed);
  // this previously asserted normalizeVisualEvidence(def).ok === true.
  const defNorm = normalizeVisualEvidence(def);
  assert.equal(defNorm.ok, false);
  assert.equal(defNorm.measurements, null);
  assert.ok(
    defNorm.errors.some((e) => e.code === 'golden-kind-invalid' && e.path === 'vsChrome.goldenKind'),
    JSON.stringify(defNorm.errors),
  );

  // Official golden descriptor path.
  const official = assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: OFFICIAL_GOLDEN_SOURCE, environment: env } });
  assert.equal(official.vsChrome.goldenKind, 'official-golden');
  assert.equal(official.vsChrome.goldenSource, OFFICIAL_GOLDEN_SOURCE);
  assert.deepEqual(official.vsChrome.goldenEnvironment, env);
  assert.equal(official.vsChrome.goldenProvenance, 'official-chrome');
  const normalized = normalizeVisualEvidence(official);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.errors));
  assert.equal(normalized.measurements.disclosure.golden.provenance, 'official-chrome');
  assert.equal(normalized.verdicts.vsChrome.pass, true);

  // Omitted golden env defaults to manifest env.
  const implicitEnv = assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: 'm335 test source' } });
  assert.equal(implicitEnv.vsChrome.goldenKind, 'official-golden');
  assert.deepEqual(implicitEnv.vsChrome.goldenEnvironment, env);

  // Cross-env / non-formal / mismatched golden environments throw.
  const diffVer = makeFormalEnvManifest((m) => { m.chrome.version = '159.0.8154.999'; });
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: 's', environment: diffVer } }), /does not match/);
  const diffGpu = makeFormalEnvManifest((m) => { m.gpu.unmaskedRenderer = 'ANGLE (AMD, Other GPU, Direct3D11 vs_5_0 ps_5_0, D3D11)'; });
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: 's', environment: diffGpu } }), /does not match/);
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: 's', environment: makeLinuxReferenceEnvManifest() } }), /formal-clean/);
  const oldChrome = makeFormalEnvManifest((m) => { m.chrome.version = '158.0.0.1'; });
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: 's', environment: oldChrome } }), /formal-clean/);

  // Malformed descriptors throw; null/undefined keep default.
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'dom-mirror', source: 's' } }), /golden\.kind/);
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: '' } }), /golden\.source/);
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: 42 } }), /golden\.source/);
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: { kind: 'official-golden', source: 's', environment: null } }), /formal-clean/);
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: 'official-golden' }), /must be an object/);
  assert.throws(() => assembleVisualEvidence({ environment: env, perDpr, golden: [] }), /must be an object/);
  assert.equal(assembleVisualEvidence({ environment: env, perDpr, golden: null }).vsChrome.goldenKind, GOLDEN_KIND_DOM_MIRROR);

  // Copy isolation: mutating inputs after assembly must not change assembled input.
  const mutableEnv = makeFormalEnvManifest();
  const assembled = assembleVisualEvidence({ environment: mutableEnv, perDpr, golden: { kind: 'official-golden', source: 's', environment: mutableEnv } });
  mutableEnv.gpu.unmaskedRenderer = 'MUTATED';
  assert.match(assembled.vsChrome.goldenEnvironment.gpu.unmaskedRenderer, /AMD/);
  assert.match(assembled.manifest.gpu.unmaskedRenderer, /AMD/);
});

// --------------------------------------------------------------- slot lock + source discipline

test('M335 slot lock helpers: identity-matched rename release + active slot filtering; tool never touches chrome.lock / audit engine', () => {
  const body = slotLockBody({ pid: 4242, start: '2026-12-26T00:00:00.000Z' });
  assert.match(body, new RegExp(`owner=${SLOT_OWNER}`));
  assert.match(body, new RegExp(`task=${SLOT_TASK}`));
  assert.match(body, /pid=4242/);
  assert.match(body, /start=2026-12-26T00:00:00\.000Z/);
  assert.equal(shouldReleaseSlot({ content: body, pid: 4242 }), true);
  assert.equal(shouldReleaseSlot({ content: body.replace(/\n/g, '\r\n'), pid: 4242 }), true);
  assert.equal(shouldReleaseSlot({ content: body, pid: 4243 }), false, 'foreign pid must never release');
  assert.equal(shouldReleaseSlot({ content: body, pid: 4242, task: 'M264-m1-visual-evidence-browser-capture' }), false, 'foreign task must never release');
  assert.equal(shouldReleaseSlot({ content: body.replace('pid=4242', 'pid=42420'), pid: 4242 }), false, 'pid substring must not match');
  assert.equal(shouldReleaseSlot({ content: '', pid: 4242 }), false);
  assert.equal(shouldReleaseSlot({ content: null, pid: 4242 }), false);
  assert.equal(shouldReleaseSlot(), false);
  for (const badPid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '42', null]) {
    assert.throws(() => slotLockBody({ pid: badPid }), /pid/, `pid ${String(badPid)}`);
  }
  assert.throws(() => slotLockBody({ pid: 1, owner: '' }), /owner\/task/);
  assert.throws(() => slotLockBody({ pid: 1, task: '' }), /owner\/task/);
  assert.throws(() => slotLockBody(), /pid/);

  assert.deepEqual(activeSlotNames(['slot-b.lock', 'released-slot-a.lock', 'slot-c.lock.released-123', 'released-x.lock-1.lock', 'notes.txt', 'slot-a.lock', null, 42]), ['slot-a.lock', 'slot-b.lock']);
  assert.deepEqual(activeSlotNames(null), []);
  assert.deepEqual(activeSlotNames('slot-a.lock'), []);
  assert.equal(slotLockBody({ pid: 1 }).includes('start='), true);

  // Source-level discipline teeth.
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.match(src, /slot-audit-m335-official-golden-/);
  assert.deepEqual(JSON.parse(JSON.stringify(DETERMINISTIC_COMPOSITOR_FLAGS)), [
    '--run-all-compositor-stages-before-draw',
    '--disable-new-content-rendering-timeout',
    '--disable-threaded-animation',
    '--disable-threaded-scrolling',
    '--disable-checker-imaging',
  ]);
  assert.ok(Object.isFrozen(DETERMINISTIC_COMPOSITOR_FLAGS));
  assert.match(src, /page\.addInitScript\(\{ content: buildEarlyFreezeCssScript\(\) \}\)/);
  assert.match(src, /\.\.\.DETERMINISTIC_COMPOSITOR_FLAGS/);
  assert.match(src, /browserFlags: \[\.\.\.DETERMINISTIC_COMPOSITOR_FLAGS\]/);
  assert.match(src, /goldenKind: OFFICIAL_GOLDEN_KIND|OFFICIAL_GOLDEN_KIND = 'official-golden'/);
  assert.match(src, /--verify/);
  // Never creates/holds chrome.lock: only fs.existsSync reads are allowed on chrome.lock.
  assert.equal(/writeFileSync\([^)]*chrome\.lock/i.test(src), false);
  assert.equal(/openSync\([^)]*chrome\.lock/i.test(src), false);
  assert.equal(/renameSync\([^)]*chrome\.lock/i.test(src), false);
  assert.match(src, /chromeLockHeld: false/);
  // Must not import or render through the audit engine / mountIR / typora.
  assert.equal(/from\s+['"][^'"]*(prototypes\/mountir|src\/render-plan|src\/runtime|prototypes\/|draw-plan|text-atlas)/.test(src), false);
  assert.equal(/from\s+['"]playwright['"]/.test(src), false, 'playwright is resolved lazily via createRequire(mainRoot/typora-wt-audit), not a static dep');
  // Official golden seam exists in visual-evidence-capture (minimal, default unchanged).
  const captureSrc = fs.readFileSync(CAPTURE_SRC_PATH, 'utf8');
  assert.match(captureSrc, /golden\.kind !== 'official-golden'/);
  assert.match(captureSrc, /let goldenKind = GOLDEN_KIND_DOM_MIRROR;/);
  assert.match(captureSrc, /assertSameFormalEnv\(\[\{ name: 'manifest'/);
});

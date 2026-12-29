import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OFFICIAL_GATE_THRESHOLDS, IR_VS_OLD_THRESHOLDS } from '../../tools/pixel-gates/metrics.mjs';
import FINAL_FORM_CORPUS_DEFAULT, {
  FINAL_FORM_CORPUS,
  FINAL_FORM_CORPUS_CELLS,
  FINAL_FORM_CORPUS_SCHEMA,
  FINAL_FORM_CORPUS_VERSION,
  FINAL_FORM_CELL_ID_FORMAT,
  FINAL_FORM_REGISTERED_GAMES,
  FINAL_FORM_REQUIRED_DPRS,
  FINAL_FORM_REQUIRED_ARMS,
  FINAL_FORM_REFERENCE_ARMS,
  FINAL_FORM_WRAPPER_ARMS,
  FINAL_FORM_NEGATIVE_CONTROLS,
  expandFinalFormCorpus,
} from '../../tools/pixel-gates/final-form-corpus.mjs';
import * as checksModule from '../../tools/pixel-gates/final-form-checks.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORPUS_JSON_PATH = path.join(AUDIT_ROOT, 'tools', 'pixel-gates', 'final-form-corpus.json');
const CORPUS_MODULE_PATH = path.join(AUDIT_ROOT, 'tools', 'pixel-gates', 'final-form-corpus.mjs');
const CHECKS_MODULE_PATH = path.join(AUDIT_ROOT, 'tools', 'pixel-gates', 'final-form-checks.mjs');

function cloneCorpus() {
  return JSON.parse(JSON.stringify(FINAL_FORM_CORPUS));
}

test('final-form corpus: JS manifest equals JSON file, is LF-only and claims no measured evidence', () => {
  const raw = fs.readFileSync(CORPUS_JSON_PATH, 'utf8');
  assert.equal(raw.includes('\r'), false, 'corpus JSON must be LF-only');
  const json = JSON.parse(raw);
  assert.deepEqual(json, FINAL_FORM_CORPUS, 'final-form-corpus.json and final-form-corpus.mjs must stay in sync');
  assert.deepEqual(JSON.parse(JSON.stringify(FINAL_FORM_CORPUS)), json);
  assert.equal(FINAL_FORM_CORPUS_DEFAULT, FINAL_FORM_CORPUS);
  assert.equal(FINAL_FORM_CORPUS_SCHEMA, 'pixel-gates-final-form-corpus/1');
  assert.equal(FINAL_FORM_CORPUS_VERSION, 1);
  assert.equal(FINAL_FORM_CORPUS.schema, FINAL_FORM_CORPUS_SCHEMA);
  assert.equal(FINAL_FORM_CORPUS.version, FINAL_FORM_CORPUS_VERSION);

  // Target corpus only: no per-cell pass claims, no timing window claim.
  assert.equal(Object.hasOwn(json, 'pass'), false);
  assert.equal(Object.hasOwn(json, 'windowValid'), false);
  assert.equal(Object.hasOwn(json, 'measured'), false);
  assert.ok(json.notes.some((note) => note.includes('Target corpus only')));
  assert.ok(json.notes.some((note) => note.includes('windowValid=false')));
  assert.ok(json.notes.some((note) => note.includes('perfClaim=false')));
});

test('final-form corpus: declares 9 registered games x >=2 screens including menu x 2 viewports x DPR 1/2', () => {
  assert.deepEqual([...FINAL_FORM_REGISTERED_GAMES], [
    'boxhead', 'metro-dash', 'clash-royale', 'crossy-road', 'fruit-ninja',
    'random-dice', 'sheep-sheep', 'flippy-knife', 'brick-breaker',
  ]);
  assert.deepEqual([...FINAL_FORM_REQUIRED_DPRS], [1, 2]);
  assert.deepEqual([...FINAL_FORM_REQUIRED_ARMS], ['irAlignedTemplate']);
  assert.deepEqual([...FINAL_FORM_REFERENCE_ARMS], ['oldPipeline']);
  assert.deepEqual([...FINAL_FORM_WRAPPER_ARMS], ['oldPipeline', 'irOriginal', 'irAlignedTemplate']);
  assert.deepEqual([...FINAL_FORM_NEGATIVE_CONTROLS], [
    'slotShift2px', 'colorInvert', 'boxPlus1px', 'restoredCleanAfterNegativeControls',
  ]);
  assert.equal(FINAL_FORM_CORPUS.cellIdFormat, FINAL_FORM_CELL_ID_FORMAT);
  assert.equal(FINAL_FORM_CELL_ID_FORMAT, '{gameId}|{screen}|{width}x{height}@dpr{dpr}');

  // Sync the registered game list with the site manifest (metro-dash included).
  const sitePath = path.join(AUDIT_ROOT, 'site', 'games.json');
  if (fs.existsSync(sitePath)) {
    const siteGames = JSON.parse(fs.readFileSync(sitePath, 'utf8'));
    const siteIds = siteGames.games.map((game) => game.id).sort();
    assert.deepEqual(siteIds, [...FINAL_FORM_REGISTERED_GAMES].sort());
  }

  assert.equal(FINAL_FORM_CORPUS.games.length, 9);
  for (const entry of FINAL_FORM_CORPUS.games) {
    assert.ok(FINAL_FORM_REGISTERED_GAMES.includes(entry.gameId));
    assert.ok(entry.screens.length >= 2, `${entry.gameId} must declare at least 2 screens`);
    assert.ok(entry.screens.includes('menu'), `${entry.gameId} must include the menu screen`);
    assert.equal(new Set(entry.screens).size, entry.screens.length);
  }

  assert.deepEqual(FINAL_FORM_CORPUS.viewports.map((vp) => `${vp.width}x${vp.height}`), ['390x844', '1280x800']);
  assert.equal(FINAL_FORM_CORPUS.requiredDprs.length, 2);
  assert.equal(FINAL_FORM_CORPUS.games.length * 2 * FINAL_FORM_CORPUS.viewports.length * FINAL_FORM_CORPUS.requiredDprs.length, 72);
});

test('final-form corpus: thresholds mirror metrics.mjs frozen gates exactly and stay frozen', () => {
  assert.deepEqual(FINAL_FORM_CORPUS.thresholds, { ...OFFICIAL_GATE_THRESHOLDS });
  assert.deepEqual(FINAL_FORM_CORPUS.irVsOldThresholds, { ...IR_VS_OLD_THRESHOLDS });
  assert.equal(FINAL_FORM_CORPUS.thresholds.paintMax, 0.005);
  assert.equal(FINAL_FORM_CORPUS.thresholds.blobMax, 16);
  assert.equal(FINAL_FORM_CORPUS.thresholds.blobDelta, 32);
  assert.equal(FINAL_FORM_CORPUS.thresholds.inkMax, 0.5);
  assert.equal(FINAL_FORM_CORPUS.thresholds.inkMassMax, 0.15);
  assert.equal(FINAL_FORM_CORPUS.thresholds.boxMaxDelta, 0.5);
  assert.equal(FINAL_FORM_CORPUS.thresholds.pixelmatchThreshold, 0.12);
  assert.equal(FINAL_FORM_CORPUS.thresholds.edgeGradientThreshold, 8);
  assert.equal(FINAL_FORM_CORPUS.irVsOldThresholds.deltaGt4Max, 0);
  assert.equal(FINAL_FORM_CORPUS.irVsOldThresholds.maxDeltaMax, 2);
  assert.equal(FINAL_FORM_CORPUS.irVsOldThresholds.deltaThreshold, 4);
  assert.equal(Object.isFrozen(FINAL_FORM_CORPUS.thresholds), true);
  assert.equal(Object.isFrozen(FINAL_FORM_CORPUS.irVsOldThresholds), true);
  assert.throws(() => { FINAL_FORM_CORPUS.thresholds.paintMax = 0.05; }, TypeError);
  assert.throws(() => { FINAL_FORM_CORPUS.irVsOldThresholds.maxDeltaMax = 9; }, TypeError);
  assert.equal(FINAL_FORM_CORPUS.thresholds.paintMax, 0.005);
});

test('final-form corpus: expandFinalFormCorpus enumerates 72 deterministic frozen cells with pinned cellId format', () => {
  const cells = expandFinalFormCorpus(FINAL_FORM_CORPUS);
  assert.deepEqual(cells, FINAL_FORM_CORPUS_CELLS);
  assert.equal(cells.length, 72);
  assert.equal(Object.isFrozen(cells), true);
  assert.equal(Object.isFrozen(cells[0]), true);
  assert.equal(Object.isFrozen(cells[0].viewport), true);

  const expectedIds = [];
  for (const game of FINAL_FORM_CORPUS.games) {
    for (const screen of game.screens) {
      for (const viewport of FINAL_FORM_CORPUS.viewports) {
        for (const dpr of FINAL_FORM_CORPUS.requiredDprs) {
          expectedIds.push(`${game.gameId}|${screen}|${viewport.width}x${viewport.height}@dpr${dpr}`);
        }
      }
    }
  }
  assert.deepEqual(cells.map((cell) => cell.cellId), expectedIds);
  assert.equal(new Set(expectedIds).size, 72);
  for (const cell of cells) {
    assert.match(cell.cellId, /^[a-z-]+\|(?:menu|gameplay)\|\d+x\d+@dpr[12]$/);
    assert.equal(cell.cellId, `${cell.gameId}|${cell.screen}|${cell.viewport.width}x${cell.viewport.height}@dpr${cell.dpr}`);
    assert.equal(FINAL_FORM_REGISTERED_GAMES.includes(cell.gameId), true);
    assert.equal(cell.viewport.id, `${cell.viewport.width}x${cell.viewport.height}`);
    assert.equal([1, 2].includes(cell.dpr), true);
  }

  // Invalid custom manifests are rejected rather than silently producing partial cells.
  assert.throws(() => expandFinalFormCorpus(null), TypeError);
  assert.throws(() => expandFinalFormCorpus({ ...FINAL_FORM_CORPUS, cellIdFormat: 'bad-format' }), TypeError);
  assert.throws(() => expandFinalFormCorpus({
    cellIdFormat: FINAL_FORM_CELL_ID_FORMAT,
    games: [{ gameId: 'g', screens: ['a', 'a'] }],
    viewports: [{ width: 1, height: 1 }],
    requiredDprs: [1],
  }), /duplicate cell/);
  assert.throws(() => expandFinalFormCorpus({
    cellIdFormat: FINAL_FORM_CELL_ID_FORMAT,
    games: [{ gameId: 'g', screens: ['a'] }],
    viewports: [{ width: 0, height: 1 }],
    requiredDprs: [1],
  }), TypeError);
  assert.throws(() => expandFinalFormCorpus({
    cellIdFormat: FINAL_FORM_CELL_ID_FORMAT,
    games: [{ gameId: 'g', screens: ['a'] }],
    viewports: [{ width: 1, height: 1 }],
    requiredDprs: [1.5],
  }), TypeError);
});

test('final-form corpus: validateFinalFormCorpus accepts canonical manifest and returns a deep-frozen clone', () => {
  const before = JSON.stringify(FINAL_FORM_CORPUS);
  const result = checksModule.validateFinalFormCorpus(FINAL_FORM_CORPUS);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.corpus, FINAL_FORM_CORPUS);
  assert.notEqual(result.corpus, FINAL_FORM_CORPUS);
  assert.equal(JSON.stringify(FINAL_FORM_CORPUS), before, 'input manifest must not be mutated');
  assert.equal(Object.isFrozen(result.corpus), true);
  assert.equal(Object.isFrozen(result.corpus.golden), true);
  assert.equal(Object.isFrozen(result.corpus.games[0]), true);
  assert.equal(Object.isFrozen(result.corpus.games[0].screens), true);
  assert.throws(() => { result.corpus.viewports[0].width = 999; }, TypeError);
  assert.equal(FINAL_FORM_CORPUS.viewports[0].width, 390);

  const json = JSON.parse(fs.readFileSync(CORPUS_JSON_PATH, 'utf8'));
  const jsonResult = checksModule.validateFinalFormCorpus(json);
  assert.equal(jsonResult.ok, true);
  assert.deepEqual(jsonResult.errors, []);
  assert.deepEqual(jsonResult.corpus, FINAL_FORM_CORPUS);
});

test('final-form corpus: checks module re-exports the same frozen constants as the corpus module (single source)', () => {
  assert.equal(checksModule.FINAL_FORM_CORPUS_SCHEMA, FINAL_FORM_CORPUS_SCHEMA);
  assert.equal(checksModule.FINAL_FORM_CORPUS_VERSION, FINAL_FORM_CORPUS_VERSION);
  assert.equal(checksModule.FINAL_FORM_CELL_ID_FORMAT, FINAL_FORM_CELL_ID_FORMAT);
  assert.equal(checksModule.FINAL_FORM_REGISTERED_GAMES, FINAL_FORM_REGISTERED_GAMES);
  assert.equal(checksModule.FINAL_FORM_REQUIRED_DPRS, FINAL_FORM_REQUIRED_DPRS);
  assert.equal(checksModule.FINAL_FORM_REQUIRED_ARMS, FINAL_FORM_REQUIRED_ARMS);
  assert.equal(checksModule.FINAL_FORM_REFERENCE_ARMS, FINAL_FORM_REFERENCE_ARMS);
  assert.equal(checksModule.FINAL_FORM_WRAPPER_ARMS, FINAL_FORM_WRAPPER_ARMS);
  assert.equal(checksModule.FINAL_FORM_NEGATIVE_CONTROLS, FINAL_FORM_NEGATIVE_CONTROLS);
  assert.equal(checksModule.FINAL_FORM_THRESHOLDS.paintMax, OFFICIAL_GATE_THRESHOLDS.paintMax);
  assert.equal(checksModule.FINAL_FORM_THRESHOLDS.edgeGradientThreshold, OFFICIAL_GATE_THRESHOLDS.edgeGradientThreshold);
  assert.equal(checksModule.FINAL_FORM_THRESHOLDS.deltaGt4Max, IR_VS_OLD_THRESHOLDS.deltaGt4Max);
  assert.equal(checksModule.FINAL_FORM_THRESHOLDS.maxDeltaMax, IR_VS_OLD_THRESHOLDS.maxDeltaMax);
});

test('final-form corpus: non-plain manifests fail closed without throwing', () => {
  for (const input of [null, undefined, [], 'corpus', 42, true]) {
    const result = checksModule.validateFinalFormCorpus(input);
    assert.equal(result.ok, false);
    assert.equal(result.corpus, null);
    assert.deepEqual(result.errors, ['corpus must be a plain object']);
  }
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'schema', { enumerable: true, get() { throw new Error('boom'); } });
  const result = checksModule.validateFinalFormCorpus(throwingGetter);
  assert.equal(result.ok, false);
  assert.equal(result.corpus, null);
  assert.match(result.errors.join('\n'), /corpus validation failed closed: boom/);
  const ownKeysProxy = new Proxy({}, { ownKeys() { throw new Error('no keys'); } });
  const proxyResult = checksModule.validateFinalFormCorpus(ownKeysProxy);
  assert.equal(proxyResult.ok, false);
  assert.match(proxyResult.errors.join('\n'), /corpus validation failed closed: no keys/);
});

test('final-form corpus: tampered manifests fail closed with specific reasons', () => {
  const cases = [
    ['wrong schema', (c) => { c.schema = 'other/1'; }, /schema must be pixel-gates-final-form-corpus\/1/],
    ['wrong version', (c) => { c.version = 2; }, /version must be 1/],
    ['empty description', (c) => { c.description = '   '; }, /description must be a non-empty string/],
    ['unknown top-level key', (c) => { c.extra = true; }, /corpus has unknown key extra/],
    ['missing golden', (c) => { delete c.golden; }, /golden block missing/],
    ['dom-mirror goldenKind', (c) => { c.golden.goldenKind = 'dom-mirror'; }, /golden\.goldenKind must be official-golden/],
    ['synthetic goldenProvenance', (c) => { c.golden.goldenProvenance = 'synthetic'; }, /golden\.goldenProvenance must be official-chrome/],
    ['non-local golden', (c) => { c.golden.goldenLocalOnly = false; }, /golden\.goldenLocalOnly must be true/],
    ['text rects optional', (c) => { c.golden.requireNonEmptyTextRects = false; }, /golden\.requireNonEmptyTextRects must be true/],
    ['text mismatches optional', (c) => { c.golden.requireTextMismatchesZero = false; }, /golden\.requireTextMismatchesZero must be true/],
    ['unknown golden key', (c) => { c.golden.extra = 1; }, /golden has unknown key extra/],
    ['missing pipeline', (c) => { delete c.pipeline; }, /pipeline block missing/],
    ['non-webgl2 pipeline', (c) => { c.pipeline.modePrefix = 'webgl1'; }, /pipeline\.modePrefix must be webgl2/],
    ['dom ui allowed', (c) => { c.pipeline.requireZeroDomUi = false; }, /pipeline\.requireZeroDomUi must be true/],
    ['forbidden mode missing', (c) => { c.pipeline.forbiddenModes = ['canvas2d', 'overlay']; }, /pipeline\.forbiddenModes must include dom/],
    ['forbiddenModes not array', (c) => { c.pipeline.forbiddenModes = 'dom'; }, /pipeline\.forbiddenModes must be an array/],
    ['unknown pipeline key', (c) => { c.pipeline.extra = true; }, /pipeline has unknown key extra/],
    ['single dpr', (c) => { c.requiredDprs = [1]; }, /requiredDprs must be exactly 1,2/],
    ['extra dpr', (c) => { c.requiredDprs = [1, 2, 3]; }, /requiredDprs must be exactly 1,2/],
    ['string dpr', (c) => { c.requiredDprs = [1, '2']; }, /requiredDprs entries must be positive integers/],
    ['single viewport', (c) => { c.viewports = [c.viewports[0]]; }, /viewports must declare at least 2 viewport sizes/],
    ['duplicate viewport', (c) => { c.viewports = [c.viewports[0], { ...c.viewports[0] }]; }, /duplicate viewport 390x844/],
    ['zero viewport width', (c) => { c.viewports[0].width = 0; }, /viewports\[0\]\.width must be a positive integer/],
    ['viewport id mismatch', (c) => { c.viewports[0].id = '400x844'; }, /viewports\[0\]\.id must be 390x844/],
    ['viewport unknown key', (c) => { c.viewports[0].extra = 1; }, /viewports\[0\] has unknown key extra/],
    ['missing registered game', (c) => { c.games = c.games.filter((game) => game.gameId !== 'metro-dash'); }, /corpus missing registered game metro-dash/],
    ['unregistered game', (c) => { c.games.push({ gameId: 'unknown-game', screens: ['menu', 'gameplay'] }); }, /corpus contains unregistered game unknown-game/],
    ['duplicate game', (c) => { c.games.push({ gameId: c.games[0].gameId, screens: ['menu', 'gameplay'] }); }, /duplicate game boxhead/],
    ['single screen', (c) => { c.games[0].screens = ['menu']; }, /game boxhead must declare at least 2 screens/],
    ['no menu screen', (c) => { c.games[0].screens = ['gameplay', 'hud']; }, /game boxhead screens must include menu/],
    ['duplicate screen', (c) => { c.games[0].screens = ['menu', 'menu']; }, /game boxhead has duplicate screen menu/],
    ['empty screen name', (c) => { c.games[0].screens = ['menu', '   ']; }, /game boxhead has an empty screen name/],
    ['unknown game key', (c) => { c.games[0].extra = 1; }, /games\[0\] has unknown key extra/],
    ['missing arms', (c) => { delete c.arms; }, /arms block missing/],
    ['missing irAlignedTemplate', (c) => { c.arms.required = ['oldPipeline']; }, /arms\.required must include irAlignedTemplate/],
    ['duplicate required arm', (c) => { c.arms.required = ['irAlignedTemplate', 'irAlignedTemplate']; }, /arms\.required must not contain duplicates/],
    ['reference overlaps required', (c) => { c.arms.reference = ['irAlignedTemplate']; }, /arms\.reference must not overlap arms\.required/],
    ['reference not array', (c) => { c.arms.reference = 'oldPipeline'; }, /arms\.reference must be an array/],
    ['unknown arms key', (c) => { c.arms.extra = true; }, /arms has unknown key extra/],
    ['missing negative control', (c) => { c.negativeControls = c.negativeControls.filter((id) => id !== 'colorInvert'); }, /negativeControls must include colorInvert/],
    ['unknown negative control', (c) => { c.negativeControls.push('zzz'); }, /negativeControls has unknown id zzz/],
    ['duplicate negative control', (c) => { c.negativeControls.push('slotShift2px'); }, /negativeControls has duplicate slotShift2px/],
    ['missing paintMax', (c) => { delete c.thresholds.paintMax; }, /thresholds missing paintMax/],
    ['loosened paintMax', (c) => { c.thresholds.paintMax = 0.01; }, /thresholds\.paintMax must equal frozen 0\.005/],
    ['loosened inkMassMax', (c) => { c.thresholds.inkMassMax = 0.2; }, /thresholds\.inkMassMax must equal frozen 0\.15/],
    ['loosened boxMaxDelta', (c) => { c.thresholds.boxMaxDelta = 1; }, /thresholds\.boxMaxDelta must equal frozen 0\.5/],
    ['wrong blobDelta', (c) => { c.thresholds.blobDelta = 31; }, /thresholds\.blobDelta must equal frozen 32/],
    ['unknown threshold key', (c) => { c.thresholds.foo = 1; }, /thresholds has unknown key foo/],
    ['ir threshold in official block', (c) => { c.thresholds.deltaGt4Max = 0; }, /thresholds has unknown key deltaGt4Max/],
    ['missing irVsOldThresholds', (c) => { delete c.irVsOldThresholds; }, /irVsOldThresholds block missing/],
    ['loosened deltaGt4Max', (c) => { c.irVsOldThresholds.deltaGt4Max = 1; }, /irVsOldThresholds\.deltaGt4Max must equal frozen 0/],
    ['loosened maxDeltaMax', (c) => { c.irVsOldThresholds.maxDeltaMax = 3; }, /irVsOldThresholds\.maxDeltaMax must equal frozen 2/],
    ['wrong deltaThreshold', (c) => { c.irVsOldThresholds.deltaThreshold = 5; }, /irVsOldThresholds\.deltaThreshold must equal frozen 4/],
    ['missing deltaThreshold', (c) => { delete c.irVsOldThresholds.deltaThreshold; }, /irVsOldThresholds missing deltaThreshold/],
    ['unknown ir threshold key', (c) => { c.irVsOldThresholds.foo = 1; }, /irVsOldThresholds has unknown key foo/],
    ['wrong cellIdFormat', (c) => { c.cellIdFormat = '{game}|{screen}'; }, /cellIdFormat must be \{gameId\}\|/],
    ['empty notes array', (c) => { c.notes = []; }, /notes must be a non-empty array/],
    ['non-string note', (c) => { c.notes = [123]; }, /notes entries must be non-empty strings/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const corpus = cloneCorpus();
    mutate(corpus);
    const result = checksModule.validateFinalFormCorpus(corpus);
    assert.equal(result.ok, false, `${name} should fail validation`);
    assert.equal(result.corpus, null, `${name} should not return a corpus`);
    const joined = result.errors.join('\n');
    assert.match(joined, pattern, `${name} reason mismatch: ${joined}`);
  }
});

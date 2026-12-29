// M91 final-form pixel gate corpus manifest (pure JS, zero node:* imports, safe anywhere).
//
// Target corpus ONLY — this manifest declares which cells a final-form pixel gate run must
// cover and under which frozen rules. It is NOT measured evidence and claims no cell pass.
// Keep in sync with final-form-corpus.json (pinned by test/pixel-gates/final-form-corpus.test.mjs).
// `expandFinalFormCorpus` / `FINAL_FORM_CORPUS_CELLS` enumerate the 72 declared target cells
// (9 games x 2 screens x 2 viewports x DPR 1/2) deterministically.

import { OFFICIAL_GATE_THRESHOLDS, IR_VS_OLD_THRESHOLDS } from './metrics.mjs';

export const FINAL_FORM_CORPUS_SCHEMA = 'pixel-gates-final-form-corpus/1';
export const FINAL_FORM_CORPUS_VERSION = 1;
export const FINAL_FORM_CELL_ID_FORMAT = '{gameId}|{screen}|{width}x{height}@dpr{dpr}';
export const FINAL_FORM_REGISTERED_GAMES = Object.freeze([
  'boxhead', 'metro-dash', 'clash-royale', 'crossy-road', 'fruit-ninja',
  'random-dice', 'sheep-sheep', 'flippy-knife', 'brick-breaker',
]);
export const FINAL_FORM_REQUIRED_DPRS = Object.freeze([1, 2]);
export const FINAL_FORM_REQUIRED_ARMS = Object.freeze(['irAlignedTemplate']);
export const FINAL_FORM_REFERENCE_ARMS = Object.freeze(['oldPipeline']);
export const FINAL_FORM_WRAPPER_ARMS = Object.freeze(['oldPipeline', 'irOriginal', 'irAlignedTemplate']);
export const FINAL_FORM_NEGATIVE_CONTROLS = Object.freeze([
  'slotShift2px',
  'colorInvert',
  'boxPlus1px',
  'restoredCleanAfterNegativeControls',
]);

export const FINAL_FORM_CORPUS = deepFreeze({
  schema: FINAL_FORM_CORPUS_SCHEMA,
  version: FINAL_FORM_CORPUS_VERSION,
  description:
    'Final-form pixel gate target corpus: 9 registered games x [menu, gameplay] screens x 2 viewports x DPR 1/2 = 72 cells. '
    + 'Golden PNGs are original-Chrome captures, local-only, never self-generated; thresholds mirror docs/00 H2-H4 and docs/06 §2.1 without relaxation.',
  golden: {
    goldenKind: 'official-golden',
    goldenProvenance: 'official-chrome',
    goldenLocalOnly: true,
    requireNonEmptyTextRects: true,
    requireTextMismatchesZero: true,
  },
  pipeline: {
    modePrefix: 'webgl2',
    forbiddenModes: ['canvas2d', 'overlay', 'dom'],
    requireZeroDomUi: true,
  },
  requiredDprs: FINAL_FORM_REQUIRED_DPRS,
  viewports: [
    { id: '390x844', width: 390, height: 844 },
    { id: '1280x800', width: 1280, height: 800 },
  ],
  games: [
    { gameId: 'boxhead', screens: ['menu', 'gameplay'] },
    { gameId: 'metro-dash', screens: ['menu', 'gameplay'] },
    { gameId: 'clash-royale', screens: ['menu', 'gameplay'] },
    { gameId: 'crossy-road', screens: ['menu', 'gameplay'] },
    { gameId: 'fruit-ninja', screens: ['menu', 'gameplay'] },
    { gameId: 'random-dice', screens: ['menu', 'gameplay'] },
    { gameId: 'sheep-sheep', screens: ['menu', 'gameplay'] },
    { gameId: 'flippy-knife', screens: ['menu', 'gameplay'] },
    { gameId: 'brick-breaker', screens: ['menu', 'gameplay'] },
  ],
  arms: {
    required: FINAL_FORM_REQUIRED_ARMS,
    reference: FINAL_FORM_REFERENCE_ARMS,
  },
  negativeControls: FINAL_FORM_NEGATIVE_CONTROLS,
  thresholds: {
    paintMax: OFFICIAL_GATE_THRESHOLDS.paintMax,
    blobMax: OFFICIAL_GATE_THRESHOLDS.blobMax,
    blobDelta: OFFICIAL_GATE_THRESHOLDS.blobDelta,
    inkMax: OFFICIAL_GATE_THRESHOLDS.inkMax,
    inkMassMax: OFFICIAL_GATE_THRESHOLDS.inkMassMax,
    boxMaxDelta: OFFICIAL_GATE_THRESHOLDS.boxMaxDelta,
    pixelmatchThreshold: OFFICIAL_GATE_THRESHOLDS.pixelmatchThreshold,
    edgeGradientThreshold: OFFICIAL_GATE_THRESHOLDS.edgeGradientThreshold,
  },
  irVsOldThresholds: {
    deltaGt4Max: IR_VS_OLD_THRESHOLDS.deltaGt4Max,
    maxDeltaMax: IR_VS_OLD_THRESHOLDS.maxDeltaMax,
    deltaThreshold: IR_VS_OLD_THRESHOLDS.deltaThreshold,
  },
  cellIdFormat: FINAL_FORM_CELL_ID_FORMAT,
  notes: [
    'Target corpus only; no cell is claimed as measured by this file. windowValid=false and perfClaim=false always apply to pixel gates.',
    'All 9 registered games (site/games.json and tools/air-visual-diff/suite-gate.mjs DEFAULT_SUITE, metro-dash included) must appear. '
      + 'The transitional cases/phase0-golden/suite.json covers 8 games and DPR 1 only and is not a final-form corpus.',
    'Each game declares at least 2 screens including menu (menu + gameplay key screens per docs/ARCHITECTURE-NO-COMPROMISE.md §5.2).',
    'Goldens are original-Chrome captures and stay local-only (goldenLocalOnly=true); dom-mirror, synthetic, IR or audit self-references fail closed.',
    'Text/ink gate is mandatory (textEnabled=true, non-empty textRects, textMismatches=0, ink<=0.5, inkMass<=0.15); M47 non-text fixture ink=notApplicable is not final-form evidence.',
    'Candidate arms in arms.required gate pass/fail; arms.reference entries (e.g. oldPipeline) are context-only and never gate candidate pass/fail.',
    'Thresholds are frozen copies of tools/pixel-gates/metrics.mjs OFFICIAL_GATE_THRESHOLDS and IR_VS_OLD_THRESHOLDS; any mismatch or loosening fails validation.',
  ],
});

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export function expandFinalFormCorpus(corpus = FINAL_FORM_CORPUS) {
  if (!corpus || typeof corpus !== 'object' || Array.isArray(corpus)) {
    throw new TypeError('expandFinalFormCorpus: corpus must be an object');
  }
  if (corpus.cellIdFormat !== FINAL_FORM_CELL_ID_FORMAT) {
    throw new TypeError(`expandFinalFormCorpus: cellIdFormat must be ${FINAL_FORM_CELL_ID_FORMAT}`);
  }
  if (!Array.isArray(corpus.games) || !Array.isArray(corpus.viewports) || !Array.isArray(corpus.requiredDprs)) {
    throw new TypeError('expandFinalFormCorpus: corpus requires games, viewports and requiredDprs arrays');
  }
  const cells = [];
  const seen = new Set();
  for (const game of corpus.games) {
    if (!game || typeof game !== 'object' || !isNonEmptyString(game.gameId) || !Array.isArray(game.screens)) {
      throw new TypeError('expandFinalFormCorpus: invalid game entry');
    }
    for (const screen of game.screens) {
      if (!isNonEmptyString(screen)) throw new TypeError('expandFinalFormCorpus: invalid screen entry');
      for (const viewport of corpus.viewports) {
        if (!viewport || typeof viewport !== 'object'
          || !Number.isInteger(viewport.width) || viewport.width <= 0
          || !Number.isInteger(viewport.height) || viewport.height <= 0) {
          throw new TypeError('expandFinalFormCorpus: invalid viewport entry');
        }
        for (const dpr of corpus.requiredDprs) {
          if (!Number.isInteger(dpr) || dpr <= 0) throw new TypeError('expandFinalFormCorpus: invalid requiredDprs entry');
          const cellId = `${game.gameId}|${screen}|${viewport.width}x${viewport.height}@dpr${dpr}`;
          if (seen.has(cellId)) throw new TypeError(`expandFinalFormCorpus: duplicate cell ${cellId}`);
          seen.add(cellId);
          cells.push({
            cellId,
            gameId: game.gameId,
            screen,
            viewport: { id: `${viewport.width}x${viewport.height}`, width: viewport.width, height: viewport.height },
            dpr,
          });
        }
      }
    }
  }
  return deepFreeze(cells);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export const FINAL_FORM_CORPUS_CELLS = expandFinalFormCorpus(FINAL_FORM_CORPUS);

export default FINAL_FORM_CORPUS;

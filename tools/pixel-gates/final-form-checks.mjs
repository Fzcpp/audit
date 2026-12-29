// M91 final-form pixel gate checks and fail-closed validation.
// Pure JS, zero node:* imports, zero DOM/browser access: safe to import from Node or a page.
//
// Two entry points:
//   - validateFinalFormCorpus(corpus) — validates a final-form corpus manifest shape/structure
//     (9 registered games x screens including menu x >=2 viewports x DPR 1/2) before any run.
//   - evaluatePixelGatesFinalForm(report, options) — validates a pixel-gates report
//     (`pixel-gates-results.json` shape plus final-form metadata: official golden provenance,
//     webgl2 pipeline mode, zero DOM UI, non-empty textRects, textMismatches=0) against frozen
//     hard thresholds. Never throws; config/threshold/golden failures are 'invalid', other
//     missing or violating evidence is 'fail', and thresholds can only be tightened.
//
// Thresholds are copied from metrics.mjs (OFFICIAL_GATE_THRESHOLDS / IR_VS_OLD_THRESHOLDS) and
// are never relaxed: looser overrides are refused, unknown option/threshold keys fail closed.
// Output always carries windowValid:false and perfClaim:false — pixel gates are not a timing
// measurement and claim no performance result.

import { OFFICIAL_GATE_THRESHOLDS, IR_VS_OLD_THRESHOLDS } from './metrics.mjs';
import {
  FINAL_FORM_CORPUS_SCHEMA,
  FINAL_FORM_CORPUS_VERSION,
  FINAL_FORM_CELL_ID_FORMAT,
  FINAL_FORM_REGISTERED_GAMES,
  FINAL_FORM_REQUIRED_DPRS,
  FINAL_FORM_REQUIRED_ARMS,
  FINAL_FORM_REFERENCE_ARMS,
  FINAL_FORM_WRAPPER_ARMS,
  FINAL_FORM_NEGATIVE_CONTROLS,
} from './final-form-corpus.mjs';

export {
  FINAL_FORM_CORPUS_SCHEMA,
  FINAL_FORM_CORPUS_VERSION,
  FINAL_FORM_CELL_ID_FORMAT,
  FINAL_FORM_REGISTERED_GAMES,
  FINAL_FORM_REQUIRED_DPRS,
  FINAL_FORM_REQUIRED_ARMS,
  FINAL_FORM_REFERENCE_ARMS,
  FINAL_FORM_WRAPPER_ARMS,
  FINAL_FORM_NEGATIVE_CONTROLS,
};

export const FINAL_FORM_PIXEL_GATE_SCHEMA = 'pixel-gates-final-form-gate/1';
export const FINAL_FORM_PIXEL_GATE_SCHEMA_VERSION = 1;
export const FINAL_FORM_GOLDEN_KIND = 'official-golden';
export const FINAL_FORM_GOLDEN_PROVENANCE = 'official-chrome';

export const FINAL_FORM_THRESHOLDS = Object.freeze({
  paintMax: OFFICIAL_GATE_THRESHOLDS.paintMax,
  blobMax: OFFICIAL_GATE_THRESHOLDS.blobMax,
  blobDelta: OFFICIAL_GATE_THRESHOLDS.blobDelta,
  inkMax: OFFICIAL_GATE_THRESHOLDS.inkMax,
  inkMassMax: OFFICIAL_GATE_THRESHOLDS.inkMassMax,
  boxMaxDelta: OFFICIAL_GATE_THRESHOLDS.boxMaxDelta,
  pixelmatchThreshold: OFFICIAL_GATE_THRESHOLDS.pixelmatchThreshold,
  edgeGradientThreshold: OFFICIAL_GATE_THRESHOLDS.edgeGradientThreshold,
  deltaGt4Max: IR_VS_OLD_THRESHOLDS.deltaGt4Max,
  maxDeltaMax: IR_VS_OLD_THRESHOLDS.maxDeltaMax,
});

export const FINAL_FORM_CHECK_IDS = Object.freeze([
  'config',
  'thresholds',
  'golden-provenance',
  'coverage-dpr-viewport',
  'arms',
  'pixel-vs-chrome',
  'text-ink',
  'ir-vs-old',
  'box-delta',
  'negative-controls',
  'wrapper-self-check',
  'evidence-hygiene',
]);

// Frozen threshold maxima: callers may tighten, never loosen.
const THRESHOLD_MAXIMA = Object.freeze({
  paintMax: OFFICIAL_GATE_THRESHOLDS.paintMax,
  blobMax: OFFICIAL_GATE_THRESHOLDS.blobMax,
  blobDelta: OFFICIAL_GATE_THRESHOLDS.blobDelta,
  boxMaxDelta: OFFICIAL_GATE_THRESHOLDS.boxMaxDelta,
  inkMax: OFFICIAL_GATE_THRESHOLDS.inkMax,
  inkMassMax: OFFICIAL_GATE_THRESHOLDS.inkMassMax,
  pixelmatchThreshold: OFFICIAL_GATE_THRESHOLDS.pixelmatchThreshold,
  deltaGt4Max: IR_VS_OLD_THRESHOLDS.deltaGt4Max,
  maxDeltaMax: IR_VS_OLD_THRESHOLDS.maxDeltaMax,
});
const THRESHOLD_MINIMA = Object.freeze({
  edgeGradientThreshold: OFFICIAL_GATE_THRESHOLDS.edgeGradientThreshold,
});
const ALL_THRESHOLD_KEYS = Object.freeze(Object.keys(FINAL_FORM_THRESHOLDS));
const OFFICIAL_THRESHOLD_KEYS = Object.freeze(Object.keys(OFFICIAL_GATE_THRESHOLDS));
const IR_VS_OLD_CORPUS_KEYS = Object.freeze(Object.keys(IR_VS_OLD_THRESHOLDS));

const OPTION_KEYS = Object.freeze([
  'thresholds',
  'requireTextGate',
  'expectedDprs',
  'expectedGames',
  'expectedScreens',
  'expectedArms',
  'requireNegativeControls',
]);

const CORPUS_ALLOWED_KEYS = Object.freeze([
  'schema', 'version', 'description', 'golden', 'pipeline', 'requiredDprs', 'viewports',
  'games', 'arms', 'negativeControls', 'thresholds', 'irVsOldThresholds', 'cellIdFormat', 'notes',
]);
const GOLDEN_ALLOWED_KEYS = Object.freeze([
  'goldenKind', 'goldenProvenance', 'goldenLocalOnly', 'requireNonEmptyTextRects', 'requireTextMismatchesZero',
]);
const PIPELINE_ALLOWED_KEYS = Object.freeze(['modePrefix', 'forbiddenModes', 'requireZeroDomUi']);
const ARMS_ALLOWED_KEYS = Object.freeze(['required', 'reference']);
const GAME_ALLOWED_KEYS = Object.freeze(['gameId', 'screens']);
const VIEWPORT_ALLOWED_KEYS = Object.freeze(['id', 'width', 'height']);

const INVALID_FAILURE_CHECKS = new Set(['config', 'thresholds', 'golden-provenance']);
const PASS_FLAG_KEYS = Object.freeze(['paint', 'blob', 'ink', 'inkMass', 'box', 'pixelsAndText']);

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownValue(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function isNonNegFinite(value) {
  return isFiniteNumber(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function cloneThresholds() {
  return { ...FINAL_FORM_THRESHOLDS };
}

function cellIdFor(gameId, screen, viewport, dpr) {
  return `${gameId}|${screen}|${viewport.width}x${viewport.height}@dpr${dpr}`;
}

function validateViewport(vp, index) {
  const errors = [];
  if (!isPlainObject(vp)) return [`viewports[${index}] must be an object`];
  for (const key of Object.keys(vp)) {
    if (!VIEWPORT_ALLOWED_KEYS.includes(key)) errors.push(`viewports[${index}] has unknown key ${key}`);
  }
  if (!Number.isInteger(vp.width) || vp.width <= 0) errors.push(`viewports[${index}].width must be a positive integer`);
  if (!Number.isInteger(vp.height) || vp.height <= 0) errors.push(`viewports[${index}].height must be a positive integer`);
  const expectedId = (Number.isInteger(vp.width) && Number.isInteger(vp.height)) ? `${vp.width}x${vp.height}` : null;
  if (hasOwn(vp, 'id')) {
    if (!isNonEmptyString(vp.id)) errors.push(`viewports[${index}].id must be a non-empty string`);
    else if (expectedId !== null && vp.id !== expectedId) errors.push(`viewports[${index}].id must be ${expectedId}`);
  }
  return errors;
}

function validateCorpusGolden(golden, errors) {
  if (!isPlainObject(golden)) {
    errors.push('golden block missing');
    return;
  }
  for (const key of Object.keys(golden)) {
    if (!GOLDEN_ALLOWED_KEYS.includes(key)) errors.push(`golden has unknown key ${key}`);
  }
  if (golden.goldenKind !== FINAL_FORM_GOLDEN_KIND) errors.push(`golden.goldenKind must be ${FINAL_FORM_GOLDEN_KIND}`);
  if (golden.goldenProvenance !== FINAL_FORM_GOLDEN_PROVENANCE) errors.push(`golden.goldenProvenance must be ${FINAL_FORM_GOLDEN_PROVENANCE}`);
  if (golden.goldenLocalOnly !== true) errors.push('golden.goldenLocalOnly must be true');
  if (golden.requireNonEmptyTextRects !== true) errors.push('golden.requireNonEmptyTextRects must be true');
  if (golden.requireTextMismatchesZero !== true) errors.push('golden.requireTextMismatchesZero must be true');
}

function validateCorpusPipeline(pipeline, errors) {
  if (!isPlainObject(pipeline)) {
    errors.push('pipeline block missing');
    return;
  }
  for (const key of Object.keys(pipeline)) {
    if (!PIPELINE_ALLOWED_KEYS.includes(key)) errors.push(`pipeline has unknown key ${key}`);
  }
  if (pipeline.modePrefix !== 'webgl2') errors.push('pipeline.modePrefix must be webgl2');
  if (pipeline.requireZeroDomUi !== true) errors.push('pipeline.requireZeroDomUi must be true');
  const forbidden = pipeline.forbiddenModes;
  if (!Array.isArray(forbidden)) {
    errors.push('pipeline.forbiddenModes must be an array');
  } else {
    for (const mode of ['canvas2d', 'overlay', 'dom']) {
      if (!forbidden.includes(mode)) errors.push(`pipeline.forbiddenModes must include ${mode}`);
    }
  }
}

function validateCorpusGames(games, errors) {
  if (!Array.isArray(games) || games.length === 0) {
    errors.push('games must be a non-empty array');
    return;
  }
  const seenGames = new Set();
  for (let index = 0; index < games.length; index += 1) {
    const entry = games[index];
    if (!isPlainObject(entry)) {
      errors.push('games entries must be objects');
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!GAME_ALLOWED_KEYS.includes(key)) errors.push(`games[${index}] has unknown key ${key}`);
    }
    if (!isNonEmptyString(entry.gameId)) {
      errors.push('games[].gameId must be a non-empty string');
      continue;
    }
    if (seenGames.has(entry.gameId)) errors.push(`duplicate game ${entry.gameId}`);
    seenGames.add(entry.gameId);
    if (!Array.isArray(entry.screens) || entry.screens.length === 0) {
      errors.push(`game ${entry.gameId} must declare non-empty screens`);
      continue;
    }
    if (entry.screens.length < 2) errors.push(`game ${entry.gameId} must declare at least 2 screens`);
    if (!entry.screens.includes('menu')) errors.push(`game ${entry.gameId} screens must include menu`);
    const seenScreens = new Set();
    for (const screen of entry.screens) {
      if (!isNonEmptyString(screen)) errors.push(`game ${entry.gameId} has an empty screen name`);
      else if (seenScreens.has(screen)) errors.push(`game ${entry.gameId} has duplicate screen ${screen}`);
      else seenScreens.add(screen);
    }
  }
  for (const gameId of FINAL_FORM_REGISTERED_GAMES) {
    if (!seenGames.has(gameId)) errors.push(`corpus missing registered game ${gameId}`);
  }
  for (const gameId of seenGames) {
    if (!FINAL_FORM_REGISTERED_GAMES.includes(gameId)) errors.push(`corpus contains unregistered game ${gameId}`);
  }
}

function validateCorpusArms(arms, errors) {
  if (!isPlainObject(arms)) {
    errors.push('arms block missing');
    return;
  }
  for (const key of Object.keys(arms)) {
    if (!ARMS_ALLOWED_KEYS.includes(key)) errors.push(`arms has unknown key ${key}`);
  }
  const required = arms.required;
  if (!Array.isArray(required) || required.length === 0) {
    errors.push('arms.required must be a non-empty array');
  } else {
    for (const item of required) {
      if (!isNonEmptyString(item)) errors.push('arms.required entries must be non-empty strings');
    }
    if (!required.includes('irAlignedTemplate')) errors.push('arms.required must include irAlignedTemplate');
    if (new Set(required).size !== required.length) errors.push('arms.required must not contain duplicates');
  }
  if (hasOwn(arms, 'reference')) {
    const reference = arms.reference;
    if (!Array.isArray(reference)) {
      errors.push('arms.reference must be an array when present');
    } else {
      for (const item of reference) {
        if (!isNonEmptyString(item)) errors.push('arms.reference entries must be non-empty strings');
      }
      if (new Set(reference).size !== reference.length) errors.push('arms.reference must not contain duplicates');
      if (Array.isArray(required)) {
        for (const item of reference) {
          if (required.includes(item)) errors.push(`arms.reference must not overlap arms.required (${item})`);
        }
      }
    }
  }
}

function validateCorpusNegativeControls(negativeControls, errors) {
  if (!Array.isArray(negativeControls) || negativeControls.length === 0) {
    errors.push('negativeControls must be a non-empty array');
    return;
  }
  const seen = new Set();
  for (const id of negativeControls) {
    if (!isNonEmptyString(id)) {
      errors.push('negativeControls entries must be non-empty strings');
      continue;
    }
    if (seen.has(id)) errors.push(`negativeControls has duplicate ${id}`);
    seen.add(id);
    if (!FINAL_FORM_NEGATIVE_CONTROLS.includes(id)) errors.push(`negativeControls has unknown id ${id}`);
  }
  for (const id of FINAL_FORM_NEGATIVE_CONTROLS) {
    if (!seen.has(id)) errors.push(`negativeControls must include ${id}`);
  }
}

function validateCorpusThresholds(corpus, errors) {
  const thresholds = ownValue(corpus, 'thresholds');
  if (!isPlainObject(thresholds)) {
    errors.push('thresholds block missing');
  } else {
    for (const key of OFFICIAL_THRESHOLD_KEYS) {
      if (!hasOwn(thresholds, key)) errors.push(`thresholds missing ${key}`);
      else if (thresholds[key] !== OFFICIAL_GATE_THRESHOLDS[key]) {
        errors.push(`thresholds.${key} must equal frozen ${OFFICIAL_GATE_THRESHOLDS[key]}`);
      }
    }
    for (const key of Object.keys(thresholds)) {
      if (!OFFICIAL_THRESHOLD_KEYS.includes(key)) errors.push(`thresholds has unknown key ${key}`);
    }
  }
  const irVsOld = ownValue(corpus, 'irVsOldThresholds');
  if (!isPlainObject(irVsOld)) {
    errors.push('irVsOldThresholds block missing');
  } else {
    for (const key of IR_VS_OLD_CORPUS_KEYS) {
      if (!hasOwn(irVsOld, key)) errors.push(`irVsOldThresholds missing ${key}`);
      else if (irVsOld[key] !== IR_VS_OLD_THRESHOLDS[key]) {
        errors.push(`irVsOldThresholds.${key} must equal frozen ${IR_VS_OLD_THRESHOLDS[key]}`);
      }
    }
    for (const key of Object.keys(irVsOld)) {
      if (!IR_VS_OLD_CORPUS_KEYS.includes(key)) errors.push(`irVsOldThresholds has unknown key ${key}`);
    }
  }
}

function validateFinalFormCorpusInner(corpus) {
  const errors = [];
  if (!isPlainObject(corpus)) {
    return { ok: false, errors: ['corpus must be a plain object'], corpus: null };
  }
  for (const key of Object.keys(corpus)) {
    if (!CORPUS_ALLOWED_KEYS.includes(key)) errors.push(`corpus has unknown key ${key}`);
  }
  if (corpus.schema !== FINAL_FORM_CORPUS_SCHEMA) errors.push(`schema must be ${FINAL_FORM_CORPUS_SCHEMA}`);
  if (corpus.version !== FINAL_FORM_CORPUS_VERSION) errors.push(`version must be ${FINAL_FORM_CORPUS_VERSION}`);
  if (!isNonEmptyString(corpus.description)) errors.push('description must be a non-empty string');

  validateCorpusGolden(ownValue(corpus, 'golden'), errors);
  validateCorpusPipeline(ownValue(corpus, 'pipeline'), errors);

  const requiredDprs = ownValue(corpus, 'requiredDprs');
  if (!Array.isArray(requiredDprs) || requiredDprs.length === 0) {
    errors.push('requiredDprs must be a non-empty array');
  } else {
    for (const dpr of requiredDprs) {
      if (!Number.isInteger(dpr) || dpr <= 0) errors.push('requiredDprs entries must be positive integers');
    }
    const normalized = [...requiredDprs].sort((a, b) => a - b);
    if (JSON.stringify(normalized) !== JSON.stringify([...FINAL_FORM_REQUIRED_DPRS])) {
      errors.push(`requiredDprs must be exactly ${FINAL_FORM_REQUIRED_DPRS.join(',')}`);
    }
  }

  const viewports = ownValue(corpus, 'viewports');
  if (!Array.isArray(viewports) || viewports.length < 2) {
    errors.push('viewports must declare at least 2 viewport sizes');
  } else {
    const viewportIds = new Set();
    for (let index = 0; index < viewports.length; index += 1) {
      const vp = viewports[index];
      errors.push(...validateViewport(vp, index));
      if (isPlainObject(vp) && Number.isInteger(vp.width) && Number.isInteger(vp.height)) {
        const id = `${vp.width}x${vp.height}`;
        if (viewportIds.has(id)) errors.push(`duplicate viewport ${id}`);
        viewportIds.add(id);
      }
    }
  }

  validateCorpusGames(ownValue(corpus, 'games'), errors);
  validateCorpusArms(ownValue(corpus, 'arms'), errors);
  validateCorpusNegativeControls(ownValue(corpus, 'negativeControls'), errors);
  validateCorpusThresholds(corpus, errors);

  if (!isNonEmptyString(corpus.cellIdFormat)) {
    errors.push('cellIdFormat must be a non-empty string');
  } else if (corpus.cellIdFormat !== FINAL_FORM_CELL_ID_FORMAT) {
    errors.push(`cellIdFormat must be ${FINAL_FORM_CELL_ID_FORMAT}`);
  }

  if (hasOwn(corpus, 'notes')) {
    const notes = corpus.notes;
    if (!Array.isArray(notes) || notes.length === 0) {
      errors.push('notes must be a non-empty array of non-empty strings when present');
    } else {
      for (const note of notes) {
        if (!isNonEmptyString(note)) errors.push('notes entries must be non-empty strings');
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors: dedupe(errors), corpus: null };
  }
  let cloned;
  try {
    cloned = deepFreeze(JSON.parse(JSON.stringify(corpus)));
  } catch {
    return { ok: false, errors: ['corpus must be JSON-serializable'], corpus: null };
  }
  return { ok: true, errors: [], corpus: cloned };
}

/**
 * Validate a final-form corpus manifest. Pure, never throws, deterministic.
 * See validateFinalFormCorpusInner for the full contract. A valid corpus must:
 *  - declare schema/version/description, and only documented keys;
 *  - require goldenKind='official-golden' + goldenProvenance='official-chrome',
 *    goldenLocalOnly=true, requireNonEmptyTextRects=true, requireTextMismatchesZero=true;
 *  - require a webgl2 pipeline prefix with canvas2d/overlay/dom forbidden and zero DOM UI;
 *  - require DPR 1 and 2 exactly;
 *  - declare >= 2 distinct viewports with positive integer dimensions;
 *  - declare every registered game with >= 2 unique screens including 'menu';
 *  - require irAlignedTemplate and (optionally) non-overlapping reference arms;
 *  - require exactly the 4 known negative-control ids;
 *  - freeze the 8 official thresholds and 3 irVsOld thresholds to metrics.mjs values
 *    (any mismatch, missing key, unknown key or loosening fails);
 *  - declare the exact cellIdFormat and optionally non-empty notes strings.
 */
export function validateFinalFormCorpus(corpus) {
  try {
    return validateFinalFormCorpusInner(corpus);
  } catch (err) {
    let message = 'corpus validation threw';
    try {
      message = err && err.message ? String(err.message) : String(err);
    } catch {
      message = 'corpus validation threw (unprintable)';
    }
    return { ok: false, errors: [`corpus validation failed closed: ${message}`], corpus: null };
  }
}

function resolveThresholds(rawThresholds, errors) {
  const resolved = cloneThresholds();
  if (rawThresholds === undefined) return resolved;
  if (!isPlainObject(rawThresholds)) {
    errors.push('thresholds must be a plain object when provided');
    return resolved;
  }
  for (const key of Object.keys(rawThresholds)) {
    if (!ALL_THRESHOLD_KEYS.includes(key)) {
      errors.push(`unknown threshold key: ${key}`);
      continue;
    }
    const value = rawThresholds[key];
    if (!isFiniteNumber(value) || value < 0) {
      errors.push(`threshold ${key} must be a non-negative finite number`);
      continue;
    }
    if (hasOwn(THRESHOLD_MAXIMA, key)) {
      if (value > THRESHOLD_MAXIMA[key]) {
        errors.push(`threshold ${key}=${value} exceeds frozen maximum ${THRESHOLD_MAXIMA[key]} (relaxation refused)`);
        continue;
      }
      if (key === 'blobMax' && !Number.isInteger(value)) {
        errors.push(`threshold blobMax must be an integer <= ${THRESHOLD_MAXIMA[key]}`);
        continue;
      }
      if ((key === 'blobDelta' || key === 'deltaGt4Max') && !Number.isInteger(value)) {
        errors.push(`threshold ${key} must be an integer`);
        continue;
      }
    }
    if (hasOwn(THRESHOLD_MINIMA, key) && value < THRESHOLD_MINIMA[key]) {
      errors.push(`threshold ${key}=${value} below frozen minimum ${THRESHOLD_MINIMA[key]} (relaxation refused)`);
      continue;
    }
    resolved[key] = value;
  }
  return resolved;
}

function validateOptions(options, errors) {
  const opts = options === undefined ? {} : options;
  if (!isPlainObject(opts)) {
    errors.push('options must be a plain object when provided');
    return {};
  }
  for (const key of Object.keys(opts)) {
    if (!OPTION_KEYS.includes(key)) errors.push(`unknown option: ${key}`);
  }
  return opts;
}

function parseExpectedList(value, label, errors) {
  if (value === undefined) return null;
  if (!Array.isArray(value)) {
    errors.push(`${label} must be an array of non-empty strings`);
    return null;
  }
  if (value.length === 0) {
    errors.push(`${label} must be a non-empty array`);
    return null;
  }
  const seen = new Set();
  let valid = true;
  for (const item of value) {
    if (!isNonEmptyString(item)) {
      errors.push(`${label} entries must be non-empty strings`);
      valid = false;
      continue;
    }
    if (seen.has(item)) {
      errors.push(`${label} must not contain duplicates`);
      valid = false;
    }
    seen.add(item);
  }
  return valid ? [...value] : null;
}

function validateConfig(opts, errors) {
  const cfg = {
    expectedDprs: [...FINAL_FORM_REQUIRED_DPRS],
    expectedGames: null,
    expectedScreens: null,
    expectedArms: null,
  };
  if (opts.expectedDprs !== undefined) {
    if (!Array.isArray(opts.expectedDprs) || opts.expectedDprs.length === 0) {
      errors.push('expectedDprs must be a non-empty array');
    } else {
      let valid = true;
      for (const dpr of opts.expectedDprs) {
        if (!Number.isInteger(dpr) || dpr <= 0) {
          errors.push('expectedDprs entries must be positive integers');
          valid = false;
        }
      }
      if (new Set(opts.expectedDprs).size !== opts.expectedDprs.length) {
        errors.push('expectedDprs must not contain duplicates');
        valid = false;
      }
      if (valid) {
        const normalized = [...opts.expectedDprs].sort((a, b) => a - b);
        if (JSON.stringify(normalized) !== JSON.stringify([...FINAL_FORM_REQUIRED_DPRS])) {
          errors.push(`expectedDprs must be exactly ${FINAL_FORM_REQUIRED_DPRS.join(',')} for final form`);
        } else {
          cfg.expectedDprs = normalized;
        }
      }
    }
  }
  const expectedGames = parseExpectedList(opts.expectedGames, 'expectedGames', errors);
  if (expectedGames) {
    for (const gameId of expectedGames) {
      if (!FINAL_FORM_REGISTERED_GAMES.includes(gameId)) errors.push(`expectedGames contains unregistered game ${gameId}`);
    }
    cfg.expectedGames = expectedGames;
  }
  cfg.expectedScreens = parseExpectedList(opts.expectedScreens, 'expectedScreens', errors);
  cfg.expectedArms = parseExpectedList(opts.expectedArms, 'expectedArms', errors);
  for (const flag of ['requireTextGate', 'requireNegativeControls']) {
    if (opts[flag] !== undefined) {
      if (typeof opts[flag] !== 'boolean') errors.push(`${flag} must be boolean`);
      else if (opts[flag] !== true) errors.push(`${flag} cannot be false: final-form ${flag === 'requireTextGate' ? 'text gate' : 'negative controls'} are mandatory`);
    }
  }
  return cfg;
}

function validateProvenance(report, reasons) {
  const golden = ownValue(report, 'golden');
  if (!isPlainObject(golden)) {
    reasons.push('report.golden missing: official golden provenance must be declared (goldenKind=official-golden, goldenProvenance=official-chrome, goldenLocalOnly=true, evidence non-empty)');
    return;
  }
  if (golden.goldenKind !== FINAL_FORM_GOLDEN_KIND) {
    reasons.push(`golden.goldenKind must be ${FINAL_FORM_GOLDEN_KIND}`);
  }
  if (golden.goldenProvenance !== FINAL_FORM_GOLDEN_PROVENANCE) {
    reasons.push(`golden.goldenProvenance must be ${FINAL_FORM_GOLDEN_PROVENANCE}`);
  }
  if (golden.goldenLocalOnly !== true) {
    reasons.push('golden.goldenLocalOnly must be true');
  }
  if (!Array.isArray(golden.evidence) || golden.evidence.length === 0) {
    reasons.push('golden.evidence must be a non-empty array');
  } else {
    const evidenceOk = golden.evidence.every((item) => isNonEmptyString(item)
      || (isPlainObject(item) && Object.values(item).some(isNonEmptyString)));
    if (!evidenceOk) reasons.push('golden.evidence entries must be non-empty strings or non-empty provenance objects');
  }
}

function validateMode(report, reasons) {
  const mode = ownValue(report, 'pipelineMode');
  if (!isNonEmptyString(mode)) {
    reasons.push('pipelineMode missing');
  } else if (mode === 'canvas2d' || mode === 'overlay' || mode === 'dom') {
    reasons.push(`pipelineMode ${mode} is forbidden in final form`);
  } else if (!(mode === 'webgl2' || /^webgl2-[a-z0-9-]+$/.test(mode))) {
    reasons.push(`pipelineMode must start with webgl2, got ${mode}`);
  }
  if (report.zeroDomUi !== true) {
    reasons.push(report.zeroDomUi === false ? 'zeroDomUi must not be false' : 'zeroDomUi must be true');
  }
  if (report.domUiCount !== 0) {
    reasons.push('domUiCount must be 0');
  }
}

function validateArms(entry, expectedArms, key, armReasons) {
  const arms = ownValue(entry, 'arms');
  if (!isPlainObject(arms)) {
    armReasons.push(`${key}.arms block missing`);
    return null;
  }
  for (const arm of FINAL_FORM_REQUIRED_ARMS) {
    if (!isPlainObject(ownValue(arms, arm))) armReasons.push(`required arm ${arm} missing`);
  }
  if (expectedArms) {
    for (const arm of expectedArms) {
      if (!isPlainObject(ownValue(arms, arm))) armReasons.push(`expected arm ${arm} missing`);
    }
  }
  if (hasOwn(entry, 'requiredArms')) {
    const declared = entry.requiredArms;
    if (!Array.isArray(declared) || declared.some((arm) => !isNonEmptyString(arm))) {
      armReasons.push('requiredArms must be an array of non-empty strings when present');
    } else {
      for (const arm of declared) {
        if (!isPlainObject(ownValue(arms, arm))) armReasons.push(`declared required arm ${arm} missing`);
      }
    }
  }
  return arms;
}

function validateBoxRecord(box, label, thresholds, reasons, { requireOnlyLists = false } = {}) {
  if (!isPlainObject(box)) {
    reasons.push(`${label} must be an object`);
    return;
  }
  if (!isFiniteNumber(box.maxBoxDelta)) reasons.push(`${label}.maxBoxDelta must be numeric`);
  else if (box.maxBoxDelta < 0) reasons.push(`${label}.maxBoxDelta must be non-negative`);
  else if (box.maxBoxDelta > thresholds.boxMaxDelta) reasons.push(`${label}.maxBoxDelta=${box.maxBoxDelta} exceeds boxMaxDelta=${thresholds.boxMaxDelta}`);
  if (box.pass !== true) reasons.push(`${label}.pass is not true`);
  if (!isNonNegInt(box.rectDiffCount)) reasons.push(`${label}.rectDiffCount must be a non-negative integer`);
  else if (box.rectDiffCount > 0) reasons.push(`${label}.rectDiffCount must be 0`);
  if (!isNonNegInt(box.comparedCount) || box.comparedCount < 1) reasons.push(`${label}.comparedCount must be a positive integer`);
  const listKeys = requireOnlyLists ? ['onlyReference', 'onlyAdapted'] : ['onlyReference', 'onlyAdapted'].filter((key) => hasOwn(box, key));
  for (const key of listKeys) {
    if (!Array.isArray(box[key]) || box[key].length > 0) reasons.push(`${label}.${key} must be an empty array`);
  }
}

function validateVsChrome(vs, thresholds, reasons, boxReasons, label = 'vsChrome') {
  if (!isPlainObject(vs)) {
    reasons.push(`${label} missing`);
    boxReasons.push(`${label}.boxVsChrome missing`);
    boxReasons.push(`${label}.maxBoxDeltaVsChrome missing`);
    return;
  }
  if (!isNonNegFinite(vs.paint)) reasons.push(`${label}.paint must be a non-negative finite number`);
  else if (vs.paint > thresholds.paintMax) reasons.push(`${label}.paint=${vs.paint} exceeds paintMax=${thresholds.paintMax}`);
  if (!isNonNegInt(vs.blob)) reasons.push(`${label}.blob must be a non-negative integer`);
  else if (vs.blob > thresholds.blobMax) reasons.push(`${label}.blob=${vs.blob} exceeds blobMax=${thresholds.blobMax}`);
  if (vs.blobDelta !== thresholds.blobDelta) reasons.push(`${label}.blobDelta=${vs.blobDelta} must equal frozen ${thresholds.blobDelta}`);
  if (vs.pass !== true) reasons.push(`${label}.pass must be true`);
  if (!isPlainObject(vs.passFlags)) {
    reasons.push(`${label}.passFlags missing`);
  } else {
    for (const flag of PASS_FLAG_KEYS) {
      if (typeof vs.passFlags[flag] !== 'boolean') reasons.push(`${label}.passFlags.${flag} must be boolean`);
      else if (vs.passFlags[flag] !== true) reasons.push(`${label}.passFlags.${flag} is false`);
    }
  }
  if (!isPlainObject(vs.boxVsChrome)) {
    boxReasons.push(`${label}.boxVsChrome missing`);
  } else {
    validateBoxRecord(vs.boxVsChrome, `${label}.boxVsChrome`, thresholds, boxReasons, { requireOnlyLists: true });
  }
  if (!isFiniteNumber(vs.maxBoxDeltaVsChrome)) {
    boxReasons.push(`${label}.maxBoxDeltaVsChrome must be numeric`);
  } else if (vs.maxBoxDeltaVsChrome < 0) {
    boxReasons.push(`${label}.maxBoxDeltaVsChrome must be non-negative`);
  } else if (vs.maxBoxDeltaVsChrome > thresholds.boxMaxDelta) {
    boxReasons.push(`${label}.maxBoxDeltaVsChrome=${vs.maxBoxDeltaVsChrome} exceeds boxMaxDelta=${thresholds.boxMaxDelta}`);
  }
  if (isPlainObject(vs.boxVsChrome) && isFiniteNumber(vs.boxVsChrome.maxBoxDelta)
    && isFiniteNumber(vs.maxBoxDeltaVsChrome) && vs.boxVsChrome.maxBoxDelta !== vs.maxBoxDeltaVsChrome) {
    boxReasons.push(`${label}.maxBoxDeltaVsChrome conflicts with ${label}.boxVsChrome.maxBoxDelta`);
  }
}

function validateTextGate(vs, thresholds, reasons) {
  if (!isPlainObject(vs)) {
    reasons.push('vsChrome missing');
    return;
  }
  if (!hasOwn(vs, 'textEnabled') || typeof vs.textEnabled !== 'boolean') {
    reasons.push('vsChrome.textEnabled must be an explicit boolean (text gate cannot be skipped)');
    return;
  }
  if (vs.textEnabled !== true) {
    reasons.push('vsChrome.textEnabled must be true (text/ink gate is mandatory for final form)');
    return;
  }
  const hasInk = typeof vs.ink === 'number' && Number.isFinite(vs.ink);
  const hasInkMass = typeof vs.inkMass === 'number' && Number.isFinite(vs.inkMass);
  if (!hasInk) reasons.push('vsChrome.ink must be a finite number when textEnabled=true');
  else if (vs.ink < 0 || vs.ink > thresholds.inkMax) reasons.push(`ink=${vs.ink} exceeds inkMax=${thresholds.inkMax}`);
  if (!hasInkMass) reasons.push('vsChrome.inkMass must be a finite number when textEnabled=true');
  else if (vs.inkMass < 0 || vs.inkMass > thresholds.inkMassMax) reasons.push(`inkMass=${vs.inkMass} exceeds inkMassMax=${thresholds.inkMassMax}`);

  let textRectsCount = null;
  let textRectsArrayNonEmpty = false;
  if (hasOwn(vs, 'textRectsCount')) {
    if (!isNonNegInt(vs.textRectsCount) || vs.textRectsCount < 1) {
      reasons.push('vsChrome.textRectsCount must be a positive integer when textEnabled=true');
    } else {
      textRectsCount = vs.textRectsCount;
    }
  }
  if (hasOwn(vs, 'textRects')) {
    if (!Array.isArray(vs.textRects) || vs.textRects.length === 0) {
      reasons.push('vsChrome.textRects must be a non-empty array when present');
    } else {
      textRectsArrayNonEmpty = true;
      if (textRectsCount !== null && textRectsCount !== vs.textRects.length) {
        reasons.push('vsChrome.textRectsCount conflicts with vsChrome.textRects length');
      }
    }
  }
  if (textRectsCount === null && !textRectsArrayNonEmpty) {
    reasons.push('vsChrome.textRectsCount must be a positive integer when textEnabled=true (empty textRects is not accepted)');
  }
  if (!hasOwn(vs, 'textMismatches')) {
    reasons.push('vsChrome.textMismatches must be 0 when textEnabled=true');
  } else if (!isNonNegInt(vs.textMismatches)) {
    reasons.push('vsChrome.textMismatches must be a non-negative integer');
  } else if (vs.textMismatches !== 0) {
    reasons.push(`vsChrome.textMismatches=${vs.textMismatches} must be 0`);
  }
}

function validateIrVsOld(irOld, thresholds, reasons, boxReasons, label = 'irVsOld') {
  if (!isPlainObject(irOld)) {
    reasons.push(`${label} missing`);
    boxReasons.push(`${label}.boxVsDom missing`);
    return;
  }
  if (!isNonNegInt(irOld.deltaGt4Pixels)) reasons.push(`${label}.deltaGt4Pixels must be a non-negative integer`);
  else if (irOld.deltaGt4Pixels !== thresholds.deltaGt4Max) reasons.push(`${label}.deltaGt4Pixels=${irOld.deltaGt4Pixels} exceeds deltaGt4Max=${thresholds.deltaGt4Max}`);
  if (!isNonNegFinite(irOld.maxDelta)) reasons.push(`${label}.maxDelta must be a non-negative finite number`);
  else if (irOld.maxDelta > thresholds.maxDeltaMax) reasons.push(`${label}.maxDelta=${irOld.maxDelta} exceeds maxDeltaMax=${thresholds.maxDeltaMax}`);
  if (irOld.pass !== true) reasons.push(`${label}.pass is not true`);
  if (irOld.pixelPass !== true) reasons.push(`${label}.pixelPass is not true`);
  if (!isPlainObject(irOld.boxVsDom)) boxReasons.push(`${label}.boxVsDom missing`);
  else validateBoxRecord(irOld.boxVsDom, `${label}.boxVsDom`, thresholds, boxReasons);
}

function validateBoxes(arm, thresholds, reasons, label) {
  if (!hasOwn(arm, 'boxVsDom')) return;
  const box = arm.boxVsDom;
  if (box === undefined || box === null) return;
  validateBoxRecord(box, `${label}.boxVsDom`, thresholds, reasons);
}

function validateNegativeControls(nc, thresholds, reasons, key) {
  if (!isPlainObject(nc)) {
    reasons.push(`${key}.negativeControls missing`);
    return;
  }
  for (const id of FINAL_FORM_NEGATIVE_CONTROLS) {
    const control = ownValue(nc, id);
    const label = `${key}.negativeControls.${id}`;
    if (!isPlainObject(control)) {
      reasons.push(`${label} missing`);
      continue;
    }
    if (id === 'restoredCleanAfterNegativeControls') {
      if (control.pass !== true) reasons.push(`${label}.pass must be true`);
      if (!isNonNegInt(control.deltaGt4Pixels) || control.deltaGt4Pixels !== 0) reasons.push(`${label}.deltaGt4Pixels must be 0`);
      if (!isNonNegFinite(control.maxDelta) || control.maxDelta > thresholds.maxDeltaMax) reasons.push(`${label}.maxDelta exceeds maxDeltaMax=${thresholds.maxDeltaMax}`);
      continue;
    }
    if (control.gateToothVerified !== true) reasons.push(`${label}.gateToothVerified must be true`);
    if (control.passGateAfterInjection !== false) reasons.push(`${label}.passGateAfterInjection must be false`);
    if (id === 'boxPlus1px') {
      if (!isFiniteNumber(control.detectedMaxBoxDelta) || control.detectedMaxBoxDelta <= thresholds.boxMaxDelta) {
        reasons.push(`${label}.detectedMaxBoxDelta must exceed boxMaxDelta=${thresholds.boxMaxDelta}`);
      }
    } else if (!isNonNegInt(control.deltaGt4Pixels) || control.deltaGt4Pixels <= 0) {
      reasons.push(`${label}.deltaGt4Pixels must be a positive integer`);
    }
  }
}

function validateWrapperSelfCheck(wsc, thresholds, reasons, key) {
  if (!isPlainObject(wsc)) {
    reasons.push(`${key}.wrapperSelfCheck missing`);
    return;
  }
  for (const arm of FINAL_FORM_WRAPPER_ARMS) {
    const item = ownValue(wsc, arm);
    const label = `${key}.wrapperSelfCheck.${arm}`;
    if (!isPlainObject(item)) {
      reasons.push(`${label} missing`);
      continue;
    }
    if (item.pass !== true) reasons.push(`${label}.pass is not true`);
    if (!isNonNegInt(item.deltaGt4Pixels) || item.deltaGt4Pixels !== 0) reasons.push(`${label}.deltaGt4Pixels must be 0`);
    if (!isNonNegFinite(item.maxDelta) || item.maxDelta > thresholds.maxDeltaMax) reasons.push(`${label}.maxDelta exceeds maxDeltaMax=${thresholds.maxDeltaMax}`);
  }
}

function validateEvidenceHygiene(entry, perDprKey, dpr, viewport, reasons) {
  if (entry.dpr !== dpr) reasons.push(`${perDprKey}.dpr must equal ${dpr}`);
  if (!Array.isArray(entry.pageErrors) || entry.pageErrors.length !== 0) reasons.push(`${perDprKey}.pageErrors must be an empty array`);
  if (!Array.isArray(entry.consoleErrors) || entry.consoleErrors.length !== 0) reasons.push(`${perDprKey}.consoleErrors must be an empty array`);
  if (!viewport) {
    reasons.push(`${perDprKey}.expectedPngSize cannot be verified without a valid viewport`);
  } else {
    const expectedWidth = viewport.width * dpr;
    const expectedHeight = viewport.height * dpr;
    const expectedPngSize = ownValue(entry, 'expectedPngSize');
    if (!isPlainObject(expectedPngSize)) {
      reasons.push(`${perDprKey}.expectedPngSize missing`);
    } else if (expectedPngSize.width !== expectedWidth || expectedPngSize.height !== expectedHeight) {
      reasons.push(`${perDprKey}.expectedPngSize must be ${expectedWidth}x${expectedHeight}`);
    }
  }
  if (entry.windowDevicePixelRatio !== dpr) {
    reasons.push(`${perDprKey}.windowDevicePixelRatio=${entry.windowDevicePixelRatio} must equal dpr ${dpr}`);
  }
  if (!isNonNegInt(entry.domBoxesSampleCount) || entry.domBoxesSampleCount < 1) {
    reasons.push(`${perDprKey}.domBoxesSampleCount must be a positive integer`);
  }
  const canvasInfo = ownValue(entry, 'canvasInfo');
  if (!isPlainObject(canvasInfo)) {
    reasons.push(`${perDprKey}.canvasInfo missing`);
    return;
  }
  if (!viewport) return;
  if (!isFiniteNumber(canvasInfo.width) || canvasInfo.width !== viewport.width) {
    reasons.push(`${perDprKey}.canvasInfo.width must be ${viewport.width} CSS px, got ${canvasInfo.width}`);
  }
  if (!isFiniteNumber(canvasInfo.height) || canvasInfo.height !== viewport.height) {
    reasons.push(`${perDprKey}.canvasInfo.height must be ${viewport.height} CSS px, got ${canvasInfo.height}`);
  }
  if (!isFiniteNumber(canvasInfo.drawingBufferWidth) || canvasInfo.drawingBufferWidth !== viewport.width * dpr) {
    reasons.push(`${perDprKey}.canvasInfo.drawingBufferWidth must be ${viewport.width * dpr}, got ${canvasInfo.drawingBufferWidth}`);
  }
  if (!isFiniteNumber(canvasInfo.drawingBufferHeight) || canvasInfo.drawingBufferHeight !== viewport.height * dpr) {
    reasons.push(`${perDprKey}.canvasInfo.drawingBufferHeight must be ${viewport.height * dpr}, got ${canvasInfo.drawingBufferHeight}`);
  }
  if (hasOwn(canvasInfo, 'cssWidth') && isFiniteNumber(canvasInfo.cssWidth) && canvasInfo.cssWidth !== viewport.width) {
    reasons.push(`${perDprKey}.canvasInfo.cssWidth must be ${viewport.width}, got ${canvasInfo.cssWidth}`);
  }
  if (hasOwn(canvasInfo, 'cssHeight') && isFiniteNumber(canvasInfo.cssHeight) && canvasInfo.cssHeight !== viewport.height) {
    reasons.push(`${perDprKey}.canvasInfo.cssHeight must be ${viewport.height}, got ${canvasInfo.cssHeight}`);
  }
  const oldPipeline = ownValue(entry, 'oldPipeline');
  const renderScale = canvasInfo.renderScale !== undefined
    ? canvasInfo.renderScale
    : (isPlainObject(oldPipeline) ? oldPipeline.renderScale : undefined);
  if (renderScale !== dpr) {
    reasons.push(`${perDprKey}.renderScale=${renderScale} must equal dpr ${dpr}`);
  }
}

function validateSummary(summary, perDpr, expectedDprs, reasons) {
  if (!isPlainObject(summary)) {
    reasons.push('summary missing');
    return;
  }
  const expectedKeys = expectedDprs.map((dpr) => `dpr${dpr}`);
  for (const dpr of expectedDprs) {
    const key = `dpr${dpr}`;
    const block = ownValue(summary, key);
    if (!isPlainObject(block)) {
      reasons.push(`summary.${key} missing`);
      continue;
    }
    if (block.negativeControlsPass !== true) reasons.push(`summary.${key}.negativeControlsPass must be true`);
    if (block.wrapperSelfCheckPass !== true) reasons.push(`summary.${key}.wrapperSelfCheckPass must be true`);
    const entry = ownValue(perDpr, key);
    if (isPlainObject(entry)) {
      const arms = ownValue(entry, 'arms');
      const arm = ownValue(arms, 'irAlignedTemplate');
      const vs = isPlainObject(arm) ? ownValue(arm, 'vsChrome') : null;
      const summaryBlock = ownValue(block, 'irAlignedTemplate.vsChrome');
      if (isPlainObject(vs)) {
        if (!isPlainObject(summaryBlock)) {
          reasons.push(`summary.${key}.irAlignedTemplate.vsChrome missing`);
        } else {
          if (summaryBlock.pass !== true) reasons.push(`summary.${key}.irAlignedTemplate.vsChrome.pass must be true`);
          if (summaryBlock.pass !== vs.pass) reasons.push(`summary.${key}.irAlignedTemplate.vsChrome.pass conflicts with perDpr`);
          if (summaryBlock.paint !== vs.paint) reasons.push(`summary.${key}.irAlignedTemplate.vsChrome.paint conflicts with perDpr`);
          if (summaryBlock.blob !== vs.blob) reasons.push(`summary.${key}.irAlignedTemplate.vsChrome.blob conflicts with perDpr`);
          if (summaryBlock.maxBoxDelta !== vs.maxBoxDeltaVsChrome) reasons.push(`summary.${key}.irAlignedTemplate.vsChrome.maxBoxDelta conflicts with perDpr`);
        }
      }
    }
  }
  for (const key of Object.keys(summary)) {
    if (!expectedKeys.includes(key)) reasons.push(`summary has unexpected key ${key}`);
  }
}

function validateThresholdsAgainstReport(report, config, thresholds, reasons) {
  if (config !== null) {
    if (hasOwn(config, 'officialThresholds')) {
      const declared = config.officialThresholds;
      if (!isPlainObject(declared)) {
        reasons.push('report.config.officialThresholds must be a plain object when present');
      } else {
        for (const key of OFFICIAL_THRESHOLD_KEYS) {
          if (!hasOwn(declared, key)) reasons.push(`report.config.officialThresholds missing ${key}`);
          else if (declared[key] !== OFFICIAL_GATE_THRESHOLDS[key]) {
            reasons.push(`report.config.officialThresholds.${key}=${declared[key]} conflicts with frozen ${OFFICIAL_GATE_THRESHOLDS[key]}`);
          }
        }
        for (const key of Object.keys(declared)) {
          if (!OFFICIAL_THRESHOLD_KEYS.includes(key)) reasons.push(`report.config.officialThresholds has unknown key ${key}`);
        }
      }
    }
    if (hasOwn(config, 'irVsOldThresholds')) {
      const declared = config.irVsOldThresholds;
      if (!isPlainObject(declared)) {
        reasons.push('report.config.irVsOldThresholds must be a plain object when present');
      } else {
        const pairs = [
          ['deltaGt4Max', 'deltaGt4', IR_VS_OLD_THRESHOLDS.deltaGt4Max],
          ['maxDeltaMax', 'maxDelta', IR_VS_OLD_THRESHOLDS.maxDeltaMax],
          ['deltaThreshold', null, IR_VS_OLD_THRESHOLDS.deltaThreshold],
        ];
        for (const [key, alias, expected] of pairs) {
          for (const name of [key, alias].filter(Boolean)) {
            if (hasOwn(declared, name) && declared[name] !== expected) {
              reasons.push(`report.config.irVsOldThresholds.${name}=${declared[name]} conflicts with frozen ${expected}`);
            }
          }
        }
        for (const key of Object.keys(declared)) {
          const allowed = ['deltaGt4Max', 'maxDeltaMax', 'deltaThreshold', 'deltaGt4', 'maxDelta'];
          if (!allowed.includes(key)) reasons.push(`report.config.irVsOldThresholds has unknown key ${key}`);
        }
      }
    }
  }
  if (hasOwn(report, 'thresholds')) {
    const declared = report.thresholds;
    if (!isPlainObject(declared)) {
      reasons.push('report.thresholds must be a plain object when present');
    } else {
      for (const key of Object.keys(declared)) {
        if (!ALL_THRESHOLD_KEYS.includes(key)) {
          reasons.push(`report.thresholds has unknown key ${key}`);
        } else if (declared[key] !== thresholds[key]) {
          reasons.push(`report.thresholds.${key}=${declared[key]} conflicts with frozen ${thresholds[key]}`);
        }
      }
    }
  }
}

function parseViewport(vp) {
  if (!isPlainObject(vp)) return null;
  if (!Number.isInteger(vp.width) || vp.width <= 0 || !Number.isInteger(vp.height) || vp.height <= 0) return null;
  return { width: vp.width, height: vp.height };
}

function buildReport(checkReasons, thresholds, meta = {}) {
  const checks = {};
  const failedChecks = [];
  for (const id of FINAL_FORM_CHECK_IDS) {
    const reasons = dedupe(checkReasons[id] || []);
    const pass = reasons.length === 0;
    const status = pass ? 'pass' : (INVALID_FAILURE_CHECKS.has(id) ? 'invalid' : 'fail');
    checks[id] = { id, pass, status, reasons };
    if (!pass) failedChecks.push(id);
  }
  const pass = failedChecks.length === 0;
  const reasons = failedChecks.flatMap((id) => checks[id].reasons.map((reason) => `${id}: ${reason}`));
  return {
    schema: FINAL_FORM_PIXEL_GATE_SCHEMA,
    schemaVersion: FINAL_FORM_PIXEL_GATE_SCHEMA_VERSION,
    gate: 'pixel-gates-final-form',
    pass,
    ok: pass,
    status: pass ? 'pass' : (failedChecks.some((id) => checks[id].status === 'invalid') ? 'invalid' : 'fail'),
    windowValid: false,
    perfClaim: false,
    thresholds: cloneThresholds(),
    resolvedThresholds: { ...thresholds },
    checkIds: [...FINAL_FORM_CHECK_IDS],
    checks,
    failedChecks,
    reasons,
    dprsChecked: Array.isArray(meta.dprsChecked) ? [...meta.dprsChecked] : [],
    cellsChecked: isNonNegInt(meta.cellsChecked) ? meta.cellsChecked : 0,
    armsChecked: isNonNegInt(meta.armsChecked) ? meta.armsChecked : 0,
    cells: Array.isArray(meta.cells) ? meta.cells : [],
  };
}

function failClosedReport(reason) {
  const checkReasons = {};
  for (const id of FINAL_FORM_CHECK_IDS) checkReasons[id] = [reason];
  return buildReport(checkReasons, cloneThresholds());
}

/**
 * Pure, synchronous, never-throwing evaluation of a pixel-gates report against the
 * final-form contract.
 *
 * `report`: object with the shape written by `tools/pixel-gates/run-pixel-gates.mjs`
 *   (`schemaVersion`, `state`, `environment`, `config`, `perDpr`, `summary`) plus the
 *   final-form fields: `pipelineMode` (webgl2...), `zeroDomUi: true`, `domUiCount: 0`,
 *   `golden: { goldenKind:'official-golden', goldenProvenance:'official-chrome',
 *   goldenLocalOnly:true, evidence:[...] }` and, per DPR entry, `gameId`, `screen`,
 *   `viewport`, `arms.irAlignedTemplate.vsChrome` with `textEnabled:true`, non-empty
 *   `textRectsCount` (or `textRects`), `textMismatches:0`, box evidence, `irVsOld`,
 *   `negativeControls` and `wrapperSelfCheck`.
 *
 * `options`: { thresholds?, expectedDprs?, expectedGames?, expectedScreens?, expectedArms?,
 *   requireTextGate?, requireNegativeControls? } — thresholds may only be tightened, never
 *   loosened; expectedDprs when provided must be exactly [1, 2]; the two require* flags may
 *   only be true. Unknown option/threshold keys fail config/thresholds.
 *
 * Every check is fail-closed. `windowValid` and `perfClaim` are always false.
 */
export function evaluatePixelGatesFinalForm(report, options = {}) {
  try {
    const configErrors = [];
    const thresholdErrors = [];
    const opts = validateOptions(options, configErrors);
    const cfg = validateConfig(opts, configErrors);
    const thresholds = resolveThresholds(opts.thresholds, thresholdErrors);

    if (!isPlainObject(report)) {
      const checkReasons = {};
      for (const id of FINAL_FORM_CHECK_IDS) checkReasons[id] = [];
      checkReasons.config.push(...configErrors, 'report must be a plain object');
      checkReasons.thresholds.push(...thresholdErrors, 'report must be a plain object');
      for (const id of FINAL_FORM_CHECK_IDS) {
        if (id !== 'config' && id !== 'thresholds') checkReasons[id].push('report must be a plain object');
      }
      return buildReport(checkReasons, thresholds);
    }

    const checkReasons = {};
    for (const id of FINAL_FORM_CHECK_IDS) checkReasons[id] = [];
    checkReasons.config.push(...configErrors);
    checkReasons.thresholds.push(...thresholdErrors);

    if (report.schemaVersion !== undefined && report.schemaVersion !== 1) {
      checkReasons.config.push('report.schemaVersion must be 1 when present');
    }
    if (report.state !== undefined && report.state !== 'base' && report.state !== 'updated') {
      checkReasons.config.push('report.state must be base or updated when present');
    }
    validateMode(report, checkReasons.config);

    const config = hasOwn(report, 'config') ? report.config : null;
    if (config !== null && !isPlainObject(config)) {
      checkReasons.config.push('report.config must be a plain object when present');
    }
    validateThresholdsAgainstReport(report, isPlainObject(config) ? config : null, thresholds, checkReasons.thresholds);

    validateProvenance(report, checkReasons['golden-provenance']);

    const perDpr = ownValue(report, 'perDpr');
    const perDprValid = isPlainObject(perDpr);
    if (!perDprValid) checkReasons['coverage-dpr-viewport'].push('perDpr missing');

    const env = ownValue(report, 'environment');
    if (!isPlainObject(env)) checkReasons['coverage-dpr-viewport'].push('environment missing');
    else if (!isNonEmptyString(env.browserVersion)) checkReasons['coverage-dpr-viewport'].push('environment.browserVersion must be a non-empty string');

    if (config !== null && isPlainObject(config) && hasOwn(config, 'dprList')) {
      if (!Array.isArray(config.dprList)) {
        checkReasons['coverage-dpr-viewport'].push('report.config.dprList must be an array when present');
      } else {
        for (const dpr of cfg.expectedDprs) {
          if (!config.dprList.includes(dpr)) checkReasons['coverage-dpr-viewport'].push(`config.dprList missing dpr ${dpr}`);
        }
      }
    }

    const expectedDprs = cfg.expectedDprs;
    const expectedDprKeys = expectedDprs.map((dpr) => `dpr${dpr}`);
    const cells = [];
    let armsChecked = 0;

    if (perDprValid) {
      for (const dpr of expectedDprs) {
        if (!isPlainObject(ownValue(perDpr, `dpr${dpr}`))) {
          checkReasons['coverage-dpr-viewport'].push(`perDpr.dpr${dpr} missing`);
        }
      }
      for (const key of Object.keys(perDpr)) {
        if (!expectedDprKeys.includes(key)) {
          checkReasons['coverage-dpr-viewport'].push(`perDpr has unexpected key ${key}`);
        }
      }
      const seenCells = new Set();
      for (const dpr of expectedDprs) {
        const key = `dpr${dpr}`;
        const entry = ownValue(perDpr, key);
        if (!isPlainObject(entry)) continue;
        const gameId = isNonEmptyString(entry.gameId) ? entry.gameId : null;
        const screen = isNonEmptyString(entry.screen) ? entry.screen : null;
        const viewport = parseViewport(entry.viewport);
        const cellId = cellIdFor(gameId || 'unknown', screen || 'unknown', viewport || { width: 0, height: 0 }, dpr);
        if (seenCells.has(cellId)) checkReasons['coverage-dpr-viewport'].push(`duplicate cell ${cellId}`);
        seenCells.add(cellId);
        if (!gameId) checkReasons['coverage-dpr-viewport'].push(`${key}.gameId missing`);
        if (!screen) checkReasons['coverage-dpr-viewport'].push(`${key}.screen missing`);
        if (!viewport) checkReasons['coverage-dpr-viewport'].push(`${key}.viewport must be {width,height} positive integers`);
        if (cfg.expectedGames && gameId !== null && !cfg.expectedGames.includes(gameId)) {
          checkReasons['coverage-dpr-viewport'].push(`${key}.gameId ${gameId} is not in expectedGames`);
        }
        if (cfg.expectedScreens && screen !== null && !cfg.expectedScreens.includes(screen)) {
          checkReasons['coverage-dpr-viewport'].push(`${key}.screen ${screen} is not in expectedScreens`);
        }
        cells.push({ cellId, dpr, gameId, screen, viewport });

        const arms = validateArms(entry, cfg.expectedArms, key, checkReasons.arms);
        if (!arms) continue;
        const armNames = Object.keys(arms);
        armsChecked += armNames.length;
        for (const armName of armNames) {
          const arm = ownValue(arms, armName);
          const armLabel = `${key}.arms.${armName}`;
          if (armName === 'irAlignedTemplate') {
            if (!isPlainObject(arm)) continue;
            validateVsChrome(arm.vsChrome, thresholds, checkReasons['pixel-vs-chrome'], checkReasons['box-delta'], `${armLabel}.vsChrome`);
            validateTextGate(arm.vsChrome, thresholds, checkReasons['text-ink']);
            validateIrVsOld(arm.irVsOld, thresholds, checkReasons['ir-vs-old'], checkReasons['box-delta'], `${armLabel}.irVsOld`);
            validateBoxes(arm, thresholds, checkReasons['box-delta'], armLabel);
            continue;
          }
          if (FINAL_FORM_REFERENCE_ARMS.includes(armName)) continue;
          if (!isPlainObject(arm)) {
            checkReasons.arms.push(`${armLabel} must be an object`);
            continue;
          }
          validateIrVsOld(arm.irVsOld, thresholds, checkReasons['ir-vs-old'], checkReasons['box-delta'], `${armLabel}.irVsOld`);
          validateBoxes(arm, thresholds, checkReasons['box-delta'], armLabel);
          if (hasOwn(arm, 'vsChrome') && arm.vsChrome !== undefined && arm.vsChrome !== null) {
            validateVsChrome(arm.vsChrome, thresholds, checkReasons['pixel-vs-chrome'], checkReasons['box-delta'], `${armLabel}.vsChrome`);
          }
        }
        validateNegativeControls(entry.negativeControls, thresholds, checkReasons['negative-controls'], key);
        validateWrapperSelfCheck(entry.wrapperSelfCheck, thresholds, checkReasons['wrapper-self-check'], key);
        validateEvidenceHygiene(entry, key, dpr, viewport, checkReasons['evidence-hygiene']);
      }
      if (perDprValid) {
        validateSummary(ownValue(report, 'summary'), perDpr, expectedDprs, checkReasons['evidence-hygiene']);
      }
    }

    const dprsChecked = perDprValid
      ? expectedDprs.filter((dpr) => isPlainObject(ownValue(perDpr, `dpr${dpr}`)))
      : [];
    const meta = { dprsChecked, cellsChecked: cells.length, armsChecked, cells };
    return buildReport(checkReasons, thresholds, meta);
  } catch (err) {
    let message = 'evaluation threw';
    try {
      message = err && err.message ? String(err.message) : String(err);
    } catch {
      message = 'evaluation threw (unprintable)';
    }
    return failClosedReport(`evaluation failed closed: ${message}`);
  }
}

export default evaluatePixelGatesFinalForm;

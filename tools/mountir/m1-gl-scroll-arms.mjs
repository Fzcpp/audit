// M336: M1 formal gate glDraw & scroll arms for the mountIR reference-window measurement bundle.
// Pure JS (no node:* imports, no IO, no DOM): shared by run-mountir.mjs, mountir-bundle.mjs,
// render-report.mjs and pure-Node tests.
//
// Honesty contract (M334 G4/S3):
//   - glDraw: the mountIR prototype scene can genuinely measure only battleNoBackdrop
//     (battleHud x1 + handCard x5, single instanced UI pass, renderer backdropMode='none').
//     The prototype renderer has no backdrop pass, so battleTwoBackdrops /
//     scrollPrebakedBackdrop / scrollLiveBackdrop are always emitted as explicit null with
//     not-measured reasons — never synthesized.
//   - The battleNoBackdrop number is the tools/gl-gate/m1-evidence-adapter.mjs projection
//     max(mean, median) of glDrawCallsUi on UI-drawing frames from uiPass-scoped
//     gl-counter-init wrapper snapshots. Window flags are forced false (non-exclusive
//     reference window), realGameRun=false (prototype page, not a real game) and threshold
//     overrides are never forwarded, so the adapter can never claim a formal pass.
//   - scroll: the runner's deck scroll scenario has no backdrop; liveBackdrop /
//     prebakedBackdrop drawMsMean are explicit null with not-measured reasons. gpuMs,
//     frameIntervalP95 and the measured no-backdrop drawMsMean are real measured values
//     (conservative max over DPR1/DPR2) or null when the probe was unavailable.
//   - Legacy results without results.m1GlArm / scroll stats map to null sections.

import {
  adaptM1GlEvidence,
  M1_GL_DRAW_VALUE_BASIS,
} from '../gl-gate/m1-evidence-adapter.mjs';
import { GL_GATE_THRESHOLDS } from '../gl-gate/gl-gate-evaluator.mjs';
import { validateWrapperSnapshot } from '../gl-gate/baseline-integration.mjs';

export const MOUNTIR_M1_GL_ARM_SCHEMA_VERSION = 'mountir-m1-gl-arm/1';
export const MOUNTIR_M1_GL_ARM_KIND = 'mountir-m1-gl-arm';
export const M1_GL_ARM_DPR_KEYS = Object.freeze(['1', '2']);

export const M1_GL_ARM_NOT_MEASURED_CODE = 'mountir-prototype-no-backdrop-pass';
export const M1_SCROLL_BACKDROP_NOT_MEASURED_CODE = 'mountir-prototype-no-backdrop-scroll';

export const M1_GL_ARM_NOT_MEASURED_REASONS = Object.freeze({
  battleTwoBackdrops: 'mountIR 原型渲染器 backdropMode="none"，无实时 backdrop 绘制通路与两个实时 backdrop 场景，无法真实测量（not-measured，不伪造）',
  scrollPrebakedBackdrop: 'mountIR 原型渲染器无 backdrop 渲染（无预烘 backdrop 通路），无法真实测量（not-measured，不伪造）',
  scrollLiveBackdrop: 'mountIR 原型渲染器无 backdrop 渲染（无实时 backdrop 通路），无法真实测量（not-measured，不伪造）',
});

export const M1_SCROLL_BACKDROP_NOT_MEASURED_REASONS = Object.freeze({
  liveBackdrop: 'mountIR 原型滚动场景 backdropMode="none"（无实时 backdrop 渲染通路），liveBackdrop.drawMsMean 未测量（not-measured，不伪造）',
  prebakedBackdrop: 'mountIR 原型滚动场景 backdropMode="none"（无预烘 backdrop 渲染通路），prebakedBackdrop.drawMsMean 未测量（not-measured，不伪造）',
});

// The four formal glDraw tiers and how each maps to the mountIR prototype scene.
export const MOUNTIR_GL_ARM_SCENARIO_CONTRACT = Object.freeze([
  Object.freeze({
    reportKey: 'battleNoBackdrop',
    evaluatorKey: 'battleNoBackdrop',
    threshold: GL_GATE_THRESHOLDS.battleNoBackdrop,
    measurable: true,
    mountirScene: 'mountIR hud preset: battleHud x1 + handCard x5, single instanced UI pass (renderer backdropMode=none)',
  }),
  Object.freeze({
    reportKey: 'battleTwoBackdrops',
    evaluatorKey: 'battleTwoLiveBackdrop',
    threshold: GL_GATE_THRESHOLDS.battleTwoLiveBackdrop,
    measurable: false,
    mountirScene: null,
  }),
  Object.freeze({
    reportKey: 'scrollPrebakedBackdrop',
    evaluatorKey: 'deckScrollPrebaked',
    threshold: GL_GATE_THRESHOLDS.deckScrollPrebaked,
    measurable: false,
    mountirScene: null,
  }),
  Object.freeze({
    reportKey: 'scrollLiveBackdrop',
    evaluatorKey: 'deckScrollLive',
    threshold: GL_GATE_THRESHOLDS.deckScrollLive,
    measurable: false,
    mountirScene: null,
  }),
]);

export const M1_GL_ARM_SCENARIO_KEYS = Object.freeze(MOUNTIR_GL_ARM_SCENARIO_CONTRACT.map((entry) => entry.reportKey));
export const M1_GL_ARM_MEASURABLE_SCENARIO_KEYS = Object.freeze(MOUNTIR_GL_ARM_SCENARIO_CONTRACT.filter((entry) => entry.measurable).map((entry) => entry.reportKey));

// Counting attestation for the mountIR prototype page: the page has no Three.js renderer; the
// gl-counter-init instance wrapper still applies the docs/06 exclusion rule (draws at
// uiPassDepth == 0 are counted in otherDrawCalls and excluded from glDrawCallsUi).
export const MOUNTIR_GL_COUNTING_ATTESTATION = Object.freeze({
  source: 'm1-gl-counter-init (tools/gl-gate/gl-counter-init.mjs instance wrap) on mountIR prototype page (no Three.js renderer in page) + m1-evidence-adapter',
  method: 'WebGL2 instance wrapper: drawArrays/drawElements/drawArraysInstanced/drawElementsInstanced inside uiPassDepth>0 are counted as glDrawCallsUi; draws at uiPassDepth==0 are counted in otherDrawCalls and excluded from the M1 GL gate (mountIR prototype page has no Three.js); gate statistic is max(mean, median) of glDrawCallsUi on UI-drawing frames',
});

const UNSAFE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
const DANGEROUS_KEY_SET = new Set(UNSAFE_KEYS);

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownField(obj, key) {
  if (!isPlainRecord(obj) || !hasOwn(obj, key)) return { present: false, readable: true, value: undefined };
  let value;
  try {
    value = obj[key];
  } catch {
    return { present: true, readable: false, value: undefined };
  }
  if (value === undefined) return { present: false, readable: true, value: undefined };
  return { present: true, readable: true, value };
}

function isNonNegFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function canonNumber(value) {
  return value === 0 ? 0 : value;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

// Deep clone of JSON-like data: preserves numbers exactly (including NaN/Infinity so the
// downstream validators still fail closed instead of seeing a sanitized value), drops
// functions/symbols/undefined object properties, rejects non-plain objects and cycles, and
// never copies __proto__/constructor/prototype keys.
function safeClone(value, seen = new Set(), depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean' || type === 'number') return value;
  if (type !== 'object') return undefined;
  if (depth > 12 || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      const len = value.length;
      for (let i = 0; i < len; i += 1) {
        let item;
        try { item = value[i]; } catch { item = undefined; }
        out.push(safeClone(item, seen, depth + 1));
      }
      return out;
    }
    if (!isPlainRecord(value)) return undefined;
    const out = {};
    let keys;
    try { keys = Object.keys(value); } catch { return undefined; }
    for (const key of keys) {
      if (DANGEROUS_KEY_SET.has(key)) continue;
      let item;
      try { item = value[key]; } catch { continue; }
      const cloned = safeClone(item, seen, depth + 1);
      if (cloned !== undefined) {
        Object.defineProperty(out, key, { value: cloned, enumerable: true, writable: true, configurable: true });
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

// camelCase canonical + snake_case alias resolution. Present on both spellings is ambiguous
// (duplicate alias) and fails closed (ok: false, conflict: true).
function pickAliased(obj, camelKey, snakeKey) {
  const camel = ownField(obj, camelKey);
  const snake = ownField(obj, snakeKey);
  if (!camel.readable || !snake.readable) return { ok: false, conflict: false, present: false, value: undefined };
  if (camel.present && snake.present) return { ok: false, conflict: true, present: true, value: undefined };
  const field = camel.present ? camel : snake;
  return { ok: true, conflict: false, present: field.present, value: field.value };
}

/**
 * Normalize the compact OFF/ON pixel comparison persisted instead of raw RGBA buffers
 * (baseline-integration evaluateWrapperLosslessGate accepts pixelComparison when raw pixels
 * are unavailable). Fail-closed: any malformed field drops the whole comparison to null.
 */
export function normalizeM1GlPixelComparison(raw) {
  if (!isPlainRecord(raw)) return null;
  const fields = [
    ['deltaGt4Pixels', 'delta_gt4_pixels', isNonNegInt],
    ['maxDelta', 'max_delta', isNonNegFiniteNumber],
    ['diffAnyPixels', 'diff_any_pixels', isNonNegInt],
    ['alphaDiffPixels', 'alpha_diff_pixels', isNonNegInt],
    ['width', null, (v) => Number.isInteger(v) && v > 0],
    ['height', null, (v) => Number.isInteger(v) && v > 0],
    ['totalPixels', null, (v) => Number.isInteger(v) && v > 0],
  ];
  const out = {};
  for (const [key, alias, validate] of fields) {
    const picked = alias ? pickAliased(raw, key, alias) : (() => {
      const field = ownField(raw, key);
      return { ok: field.readable, conflict: false, present: field.present, value: field.value };
    })();
    if (!picked.ok) return null;
    if (!picked.present) continue;
    if (!validate(picked.value)) return null;
    out[key] = canonNumber(picked.value);
  }
  if (!hasOwn(out, 'deltaGt4Pixels') || !hasOwn(out, 'maxDelta')) return null;
  return out;
}

function readSamplesArray(raw, key, alias) {
  const picked = pickAliased(raw, key, alias);
  if (!picked.ok || !picked.present) return null;
  if (!Array.isArray(picked.value) || picked.value.length === 0) return null;
  const out = [];
  for (let i = 0; i < picked.value.length; i += 1) {
    let item;
    try { item = picked.value[i]; } catch { return null; }
    if (!isNonNegFiniteNumber(item)) return null;
    out.push(canonNumber(item));
  }
  return out;
}

export function normalizeM1GlOverheadSamples(raw) {
  if (!isPlainRecord(raw)) return null;
  const off = readSamplesArray(raw, 'offSamplesMs', 'off_samples_ms');
  const on = readSamplesArray(raw, 'onSamplesMs', 'on_samples_ms');
  if (!off || !on) return null;
  return { offSamplesMs: off, onSamplesMs: on };
}

/**
 * Normalize one DPR's persisted glDraw scenario evidence (off/on lossless arms, compact
 * pixel comparison, uiPass-scoped wrapper snapshots, overhead samples, wrapper self-check).
 * Fail-closed: malformed/ambiguous top-level pieces return null (evidence rejected); a
 * malformed pixel comparison is dropped so the adapter's lossless gate sees pixels-missing.
 */
export function normalizeM1GlArmDprEvidence(raw) {
  if (!isPlainRecord(raw)) return null;
  const out = {};
  for (const armKey of ['off', 'on']) {
    const armField = ownField(raw, armKey);
    if (!armField.readable) return null;
    if (!armField.present) continue;
    if (!isPlainRecord(armField.value)) return null;
    const arm = {};
    for (const field of ['boxes', 'pageErrors', 'trajectoryEndState', 'pageErrorsTotal']) {
      const f = ownField(armField.value, field);
      if (!f.readable) return null;
      if (!f.present) continue;
      const cloned = safeClone(f.value);
      if (cloned === undefined) return null;
      arm[field] = cloned;
    }
    out[armKey] = arm;
  }

  const pcField = pickAliased(raw, 'pixelComparison', 'pixel_comparison');
  if (!pcField.ok) return null;
  if (pcField.present) {
    const pc = normalizeM1GlPixelComparison(pcField.value);
    if (pc) out.pixelComparison = pc;
  }

  const framesField = pickAliased(raw, 'uiPassFrames', 'ui_pass_frames');
  if (!framesField.ok) return null;
  if (framesField.present) {
    const cloned = safeClone(framesField.value);
    if (cloned === undefined) return null;
    out.uiPassFrames = cloned;
  }

  const overheadField = pickAliased(raw, 'overheadSamples', 'overhead_samples');
  if (!overheadField.ok) return null;
  if (overheadField.present) {
    const overhead = normalizeM1GlOverheadSamples(overheadField.value);
    if (overhead) out.overheadSamples = overhead;
  }

  const selfCheckField = pickAliased(raw, 'wrapperSelfCheck', 'wrapper_self_check');
  if (!selfCheckField.ok) return null;
  if (selfCheckField.present) {
    const cloned = safeClone(selfCheckField.value);
    if (cloned !== undefined) out.wrapperSelfCheck = cloned;
  }

  const statusField = ownField(raw, 'wrapperStatus');
  if (!statusField.readable) return null;
  if (statusField.present) {
    const cloned = safeClone(statusField.value);
    if (cloned !== undefined) out.wrapperStatus = cloned;
  }

  out.uiPassDepthBalanced = ownField(raw, 'uiPassDepthBalanced').value === true;
  return out;
}

/**
 * Build the tools/gl-gate/m1-evidence-adapter.mjs input for one DPR of the mountIR glDraw arm.
 * Only the measurable tier keys are forwarded; window flags are forced to the honest reference
 * values (windowValid=false, chromeLockHeld=false, realGameRun=false) and threshold/statRule
 * overrides are never forwarded (official frozen thresholds only).
 */
export function buildM1GlArmDprAdapterInput(rawDprEvidence, rawCounting) {
  const evidence = normalizeM1GlArmDprEvidence(rawDprEvidence);
  if (!evidence) return null;
  const scenarios = {};
  for (const key of M1_GL_ARM_MEASURABLE_SCENARIO_KEYS) {
    const scenario = {};
    if (evidence.off !== undefined) scenario.off = evidence.off;
    if (evidence.on !== undefined) scenario.on = evidence.on;
    if (evidence.pixelComparison !== undefined) scenario.pixelComparison = evidence.pixelComparison;
    if (evidence.uiPassFrames !== undefined) scenario.uiPassFrames = evidence.uiPassFrames;
    if (evidence.overheadSamples !== undefined) scenario.overheadSamples = evidence.overheadSamples;
    scenarios[key] = scenario;
  }
  const counting = isPlainRecord(rawCounting) ? rawCounting : {};
  const countingString = (key, fallback) => {
    const field = ownField(counting, key);
    return field.readable && field.present && typeof field.value === 'string' && field.value.length > 0
      ? field.value
      : fallback;
  };
  const countingThreeField = ownField(counting, 'threeExcluded');
  return {
    scenarios,
    wrapperSelfCheck: evidence.wrapperSelfCheck,
    windowValid: false,
    chromeLockHeld: false,
    uiPassDepthBalanced: evidence.uiPassDepthBalanced === true,
    realGameRun: false,
    counting: {
      source: countingString('source', MOUNTIR_GL_COUNTING_ATTESTATION.source),
      method: countingString('method', MOUNTIR_GL_COUNTING_ATTESTATION.method),
      threeExcluded: countingThreeField.readable && countingThreeField.present && countingThreeField.value === true,
    },
  };
}

function summarizeGlDrawDetail(detail, adapter, scenarioKey) {
  if (!isPlainRecord(detail)) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? canonNumber(v) : null);
  const int = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  const scenarioLossless = isPlainRecord(adapter) && isPlainRecord(adapter.lossless)
    && isPlainRecord(adapter.lossless.scenarios) && isPlainRecord(adapter.lossless.scenarios[scenarioKey])
    ? adapter.lossless.scenarios[scenarioKey]
    : null;
  const scenarioOverhead = isPlainRecord(adapter) && isPlainRecord(adapter.overhead)
    && isPlainRecord(adapter.overhead.scenarios) && isPlainRecord(adapter.overhead.scenarios[scenarioKey])
    ? adapter.overhead.scenarios[scenarioKey]
    : null;
  return {
    value: num(detail.value),
    valueBasis: typeof detail.valueBasis === 'string' ? detail.valueBasis : M1_GL_DRAW_VALUE_BASIS,
    mean: num(detail.mean),
    median: num(detail.median),
    max: num(detail.max),
    uiFrameCount: int(detail.uiFrameCount),
    invalidFrameCount: int(detail.invalidFrameCount),
    framesValid: detail.framesValid === true,
    gateStatus: typeof detail.gateStatus === 'string' ? detail.gateStatus : 'invalid',
    pass: detail.pass === true,
    threshold: num(detail.threshold),
    officialThreshold: num(detail.officialThreshold),
    thresholdSource: typeof detail.thresholdSource === 'string' ? detail.thresholdSource : null,
    reasonCodes: Array.isArray(detail.reasonCodes)
      ? detail.reasonCodes.filter((item) => typeof item === 'string').slice(0, 24)
      : [],
    scenarioLosslessGateStatus: scenarioLossless && typeof scenarioLossless.gateStatus === 'string' ? scenarioLossless.gateStatus : null,
    scenarioLosslessPass: scenarioLossless ? scenarioLossless.pass === true : false,
    scenarioLosslessPixelsMaxDelta: scenarioLossless && isPlainRecord(scenarioLossless.pixels) ? num(scenarioLossless.pixels.maxDelta) : null,
    scenarioLosslessDeltaGt4: scenarioLossless && isPlainRecord(scenarioLossless.pixels) ? num(scenarioLossless.pixels.deltaGt4Pixels) : null,
    scenarioLosslessBoxesMaxDelta: scenarioLossless && isPlainRecord(scenarioLossless.boxes) ? num(scenarioLossless.boxes.maxBoxDelta) : null,
    scenarioOverheadGateStatus: scenarioOverhead && typeof scenarioOverhead.gateStatus === 'string' ? scenarioOverhead.gateStatus : null,
    scenarioOverheadMeetsTarget: scenarioOverhead ? scenarioOverhead.meetsTarget === true : false,
    scenarioOverheadDeltaMs: scenarioOverhead ? num(scenarioOverhead.deltaMs) : null,
    scenarioOverheadDeltaPct: scenarioOverhead ? num(scenarioOverhead.deltaPct) : null,
  };
}

function summarizeAdapterStatus(adapter) {
  if (!isPlainRecord(adapter)) return null;
  return {
    adapter: typeof adapter.adapter === 'string' ? adapter.adapter : 'm1-gl-evidence-adapter',
    gateStatus: typeof adapter.gateStatus === 'string' ? adapter.gateStatus : 'invalid',
    pass: adapter.pass === true,
    formalWindow: adapter.formalWindow === true,
    formalM1GlGateRunOnRealGames: adapter.formalM1GlGateRunOnRealGames === true,
    realGameRun: adapter.realGameRun === true,
    missingScenarios: Array.isArray(adapter.missingScenarios) ? adapter.missingScenarios.slice() : [],
    invalidScenarios: Array.isArray(adapter.invalidScenarios) ? adapter.invalidScenarios.slice() : [],
    reasonCodes: Array.isArray(adapter.reasonCodes) ? adapter.reasonCodes.slice(0, 40) : [],
    losslessGateStatus: isPlainRecord(adapter.lossless) ? adapter.lossless.gateStatus : null,
    losslessPass: isPlainRecord(adapter.lossless) ? adapter.lossless.pass === true : false,
    overheadGateStatus: isPlainRecord(adapter.overhead) ? adapter.overhead.gateStatus : null,
    overheadPass: isPlainRecord(adapter.overhead) ? adapter.overhead.pass === true : false,
    overheadWorstScenario: isPlainRecord(adapter.overhead) && typeof adapter.overhead.worstScenario === 'string'
      ? adapter.overhead.worstScenario
      : null,
    wrapperSelfCheckPass: isPlainRecord(adapter.baseline) ? adapter.baseline.wrapperSelfCheckPass === true : false,
  };
}

function readScrollNoBackdropCompleteness(entry) {
  const capturedField = ownField(entry, 'capturedFrames');
  const expectedField = ownField(entry, 'expectedFrames');
  const errorField = ownField(entry, 'scenarioError');
  const capturedFrames = capturedField.readable && capturedField.present && isNonNegInt(capturedField.value)
    ? capturedField.value
    : null;
  const expectedFrames = expectedField.readable && expectedField.present && isNonNegInt(expectedField.value)
    ? expectedField.value
    : null;
  const scenarioError = errorField.readable && errorField.present && typeof errorField.value === 'string' && errorField.value.trim().length > 0
    ? errorField.value.trim().split(/\r\n|\r|\n/)[0].slice(0, 400)
    : null;
  const complete = capturedFrames !== null && expectedFrames !== null && expectedFrames > 0
    && capturedFrames === expectedFrames && scenarioError === null;
  return { capturedFrames, expectedFrames, scenarioError, complete };
}

function buildScrollNoBackdropDisclosure(raw) {
  if (!isPlainRecord(raw)) return null;
  const byDprField = pickAliased(raw, 'byDpr', 'by_dpr');
  if (!byDprField.ok || !byDprField.present || !isPlainRecord(byDprField.value)) return null;
  const byDpr = byDprField.value;
  const perDpr = {};
  const values = [];
  let allComplete = true;
  for (const dpr of M1_GL_ARM_DPR_KEYS) {
    const entryField = ownField(byDpr, dpr);
    const entry = entryField.readable && entryField.present && isPlainRecord(entryField.value) ? entryField.value : null;
    if (!entry) {
      perDpr[dpr] = null;
      allComplete = false;
      continue;
    }
    const completeness = readScrollNoBackdropCompleteness(entry);
    const framesField = pickAliased(entry, 'uiPassFrames', 'ui_pass_frames');
    const frames = framesField.ok && framesField.present && Array.isArray(framesField.value) ? framesField.value : [];
    const summary = summarizeGlDrawFrames(frames);
    // Fail-closed (M336-R2 P2-3): a scroll scenario that threw mid-run or captured fewer
    // frames than expected must not contribute a gate-style value from partial frames.
    // The summary statistics stay disclosed for diagnosis; only the value is nulled.
    const disclosed = completeness.complete
      ? summary
      : { ...summary, value: null, incomplete: true };
    perDpr[dpr] = {
      ...disclosed,
      capturedFrames: completeness.capturedFrames,
      expectedFrames: completeness.expectedFrames,
      complete: completeness.complete,
      scenarioError: completeness.scenarioError,
    };
    if (!completeness.complete) allComplete = false;
    if (isNonNegFiniteNumber(disclosed.value)) values.push(disclosed.value);
  }
  if (values.length === 0 && !Object.values(perDpr).some((entry) => entry !== null)) return null;
  return {
    formalGate: false,
    note: 'deck scroll on mountIR prototype (backdropMode=none): UI-scope glDrawCallsUi disclosure only — NOT one of the four formal glDraw tiers and NOT a gate value; scrollPrebakedBackdrop / scrollLiveBackdrop stay not-measured',
    scenario: 'm1-deck-scroll-origin-offset (backdropMode=none)',
    value: allComplete && values.length === M1_GL_ARM_DPR_KEYS.length ? Math.max(...values) : null,
    valueBasis: M1_GL_DRAW_VALUE_BASIS,
    conservativeRule: 'max over DPR1 and DPR2 of per-DPR max(mean, median) glDrawCallsUi on UI-drawing frames; fail-closed to null unless every DPR captured all expected frames without scenarioError',
    complete: allComplete,
    perDpr,
  };
}

/**
 * Map results.m1GlArm (gl-counter-init wrapper evidence collected by run-mountir.mjs) through
 * tools/gl-gate/m1-evidence-adapter.mjs into the M1 bundle glDraw section.
 * Returns { section: null } when the arm was not collected (legacy results).
 * Fail-closed: any invalid snapshot/arm makes the adapter return null for that tier.
 */
export function evaluateM1GlArm(glArmRaw) {
  if (!isPlainRecord(glArmRaw)) {
    return { section: null, perDprAdapters: {}, notMeasuredReason: 'gl-arm-not-collected' };
  }
  const countingField = ownField(glArmRaw, 'counting');
  const countingRaw = countingField.readable && isPlainRecord(countingField.value) ? countingField.value : {};
  // ownField reads (M336-R2 nit): a throwing getter on counting.source/method/threeExcluded
  // must fall back to the attestation defaults instead of escaping evaluation.
  const countingString = (key, fallback) => {
    const field = ownField(countingRaw, key);
    return field.readable && field.present && typeof field.value === 'string' && field.value.length > 0
      ? field.value
      : fallback;
  };
  const countingThreeField = ownField(countingRaw, 'threeExcluded');
  const countingOut = {
    source: countingString('source', MOUNTIR_GL_COUNTING_ATTESTATION.source),
    method: countingString('method', MOUNTIR_GL_COUNTING_ATTESTATION.method),
    threeExcluded: countingThreeField.readable && countingThreeField.present && countingThreeField.value === true,
  };

  const scenariosField = ownField(glArmRaw, 'scenarios');
  const scenariosRaw = scenariosField.readable && isPlainRecord(scenariosField.value) ? scenariosField.value : null;

  const perDprAdapters = {};
  const perDprValues = {};
  const perDprDetails = { '1': null, '2': null };
  for (const key of M1_GL_ARM_MEASURABLE_SCENARIO_KEYS) {
    perDprValues[key] = { '1': null, '2': null };
    const scenarioField = scenariosRaw ? ownField(scenariosRaw, key) : { present: false, readable: true, value: undefined };
    const scenarioEntry = scenarioField.readable && scenarioField.present && isPlainRecord(scenarioField.value)
      ? scenarioField.value
      : null;
    const byDprField = scenarioEntry ? pickAliased(scenarioEntry, 'byDpr', 'by_dpr') : { ok: true, present: false, value: undefined };
    const byDpr = byDprField.ok && byDprField.present && isPlainRecord(byDprField.value) ? byDprField.value : null;
    for (const dpr of M1_GL_ARM_DPR_KEYS) {
      const dprField = byDpr ? ownField(byDpr, dpr) : { present: false, readable: true, value: undefined };
      const dprEvidence = dprField.readable && dprField.present ? dprField.value : undefined;
      const input = buildM1GlArmDprAdapterInput(dprEvidence, countingOut);
      if (!input) continue;
      const adapter = adaptM1GlEvidence(input);
      perDprAdapters[`${key}:${dpr}`] = adapter;
      const rawValue = isPlainRecord(adapter.glDraw) ? adapter.glDraw[key] : null;
      perDprValues[key][dpr] = isNonNegFiniteNumber(rawValue) ? canonNumber(rawValue) : null;
      if (key === 'battleNoBackdrop') {
        perDprDetails[dpr] = isPlainRecord(adapter.glDrawDetails) && isPlainRecord(adapter.glDrawDetails[key])
          ? adapter.glDrawDetails[key]
          : null;
      }
    }
  }

  const combinedByScenario = {};
  for (const key of M1_GL_ARM_MEASURABLE_SCENARIO_KEYS) {
    const values = M1_GL_ARM_DPR_KEYS.map((dpr) => perDprValues[key][dpr]);
    const allMeasured = values.every((v) => isNonNegFiniteNumber(v));
    combinedByScenario[key] = allMeasured ? canonNumber(Math.max(...values)) : null;
  }

  const notMeasured = {};
  for (const entry of MOUNTIR_GL_ARM_SCENARIO_CONTRACT) {
    if (!entry.measurable) {
      notMeasured[entry.reportKey] = {
        code: M1_GL_ARM_NOT_MEASURED_CODE,
        reason: M1_GL_ARM_NOT_MEASURED_REASONS[entry.reportKey],
      };
    }
  }
  const battleContract = MOUNTIR_GL_ARM_SCENARIO_CONTRACT.find((entry) => entry.reportKey === 'battleNoBackdrop');
  const scrollField = ownField(glArmRaw, 'scrollNoBackdrop');

  const section = {
    battleNoBackdrop: combinedByScenario.battleNoBackdrop,
    battleTwoBackdrops: null,
    scrollPrebakedBackdrop: null,
    scrollLiveBackdrop: null,
    notMeasured,
    measured: {
      battleNoBackdrop: {
        value: combinedByScenario.battleNoBackdrop,
        valueBasis: M1_GL_DRAW_VALUE_BASIS,
        threshold: battleContract.threshold,
        thresholdSource: 'official GL_GATE_THRESHOLDS (frozen; bundle never forwards threshold overrides)',
        conservativeRule: 'max over DPR1 and DPR2 of per-DPR max(mean, median) glDrawCallsUi; both DPRs required, any missing/invalid DPR fails closed to null',
        dprs: M1_GL_ARM_DPR_KEYS.slice(),
        mountirScene: battleContract.mountirScene,
        perDpr: {
          '1': summarizeGlDrawDetail(perDprDetails['1'], perDprAdapters['battleNoBackdrop:1'], 'battleNoBackdrop'),
          '2': summarizeGlDrawDetail(perDprDetails['2'], perDprAdapters['battleNoBackdrop:2'], 'battleNoBackdrop'),
        },
        perDprValues: {
          '1': perDprValues.battleNoBackdrop['1'],
          '2': perDprValues.battleNoBackdrop['2'],
        },
      },
    },
    counting: countingOut,
    adapterStatus: {
      adapter: 'm1-gl-evidence-adapter',
      perDpr: {
        '1': summarizeAdapterStatus(perDprAdapters['battleNoBackdrop:1']),
        '2': summarizeAdapterStatus(perDprAdapters['battleNoBackdrop:2']),
      },
      referenceWindow: {
        windowValid: false,
        chromeLockHeld: false,
        realGameRun: false,
        formalWindow: false,
        formalM1GlGateRunOnRealGames: false,
      },
    },
    scrollNoBackdrop: buildScrollNoBackdropDisclosure(scrollField.readable && scrollField.present ? scrollField.value : undefined),
  };
  if (combinedByScenario.battleNoBackdrop === null) {
    notMeasured.battleNoBackdrop = {
      code: 'gl-arm-not-measured-or-invalid',
      reason: 'battleNoBackdrop 未取得有效 DPR1+DPR2 测量（证据缺失、快照/包装器自检无效或被 adapter fail-closed 拒绝）；不伪造 0',
    };
  }
  return {
    section,
    perDprAdapters,
    notMeasuredReason: combinedByScenario.battleNoBackdrop === null ? 'battleNoBackdrop-not-measured-or-invalid' : null,
  };
}

/**
 * Summarize glDrawCallsUi over wrapper snapshots (UI-drawing frames only: glDrawCallsUi > 0),
 * using the same max(mean, median) basis as the M1 GL evidence adapter. Used for the
 * non-gate deck-scroll (no backdrop) disclosure; invalid snapshots fail closed to null.
 */
/**
 * First-line summary of a runner-side arm collection error (results.m1GlArmError). Accepts the
 * stack string the runner persists (or any value), keeps only the first non-empty line so bundle
 * JSON/markdown never embed a whole stack trace. Returns null for empty/garbage input.
 */
export function summarizeM1GlArmError(raw) {
  if (typeof raw !== 'string') return null;
  const lines = raw.split(/\r\n|\r|\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed.slice(0, 400);
  }
  return null;
}

export function summarizeGlDrawFrames(framesRaw) {
  const empty = {
    value: null,
    mean: null,
    median: null,
    max: null,
    uiFrameCount: 0,
    frameCount: Array.isArray(framesRaw) ? framesRaw.length : 0,
    invalidFrameCount: 0,
    valueBasis: M1_GL_DRAW_VALUE_BASIS,
  };
  if (!Array.isArray(framesRaw) || framesRaw.length === 0) return empty;
  let invalidFrameCount = 0;
  const uiDraws = [];
  for (let i = 0; i < framesRaw.length; i += 1) {
    let frame = framesRaw[i];
    const vr = validateWrapperSnapshot(frame);
    if (vr.ok !== true) {
      invalidFrameCount += 1;
      continue;
    }
    if (typeof frame === 'string') {
      try { frame = JSON.parse(frame); } catch { frame = null; }
    }
    const value = isPlainRecord(frame) ? frame.glDrawCallsUi : undefined;
    if (isNonNegInt(value) && value > 0) uiDraws.push(value);
  }
  if (invalidFrameCount > 0 || uiDraws.length === 0) {
    return { ...empty, uiFrameCount: uiDraws.length, invalidFrameCount };
  }
  const sorted = uiDraws.slice().sort((a, b) => a - b);
  const mean = uiDraws.reduce((sum, v) => sum + v, 0) / uiDraws.length;
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const max = sorted[sorted.length - 1];
  return {
    value: chooseZeroSafeMax(round6(mean), round6(median)),
    mean: round6(mean),
    median: round6(median),
    max,
    uiFrameCount: uiDraws.length,
    frameCount: framesRaw.length,
    invalidFrameCount: 0,
    valueBasis: M1_GL_DRAW_VALUE_BASIS,
  };
}

function chooseZeroSafeMax(a, b) {
  const value = Math.max(a, b);
  return value === 0 ? 0 : value;
}

function readScrollDprStats(entry) {
  let drawMsMean = null;
  let drawMsSampleCount = 0;
  const drawField = ownField(entry, 'drawMsStats');
  const drawStats = drawField.readable && drawField.present && isPlainRecord(drawField.value) ? drawField.value : null;
  if (drawStats) {
    const meanField = ownField(drawStats, 'mean');
    const nField = ownField(drawStats, 'n');
    if (meanField.readable && meanField.present && isNonNegFiniteNumber(meanField.value)) drawMsMean = canonNumber(meanField.value);
    if (nField.readable && nField.present && isNonNegInt(nField.value)) drawMsSampleCount = nField.value;
  }

  let gpuMs = null;
  let gpuMsBasis = null;
  const gpuField = ownField(entry, 'gpuMsStats');
  const gpuStats = gpuField.readable && gpuField.present && isPlainRecord(gpuField.value) ? gpuField.value : null;
  let gpuStatsHadSamples = false;
  if (gpuStats) {
    const nField = ownField(gpuStats, 'n');
    const meanField = ownField(gpuStats, 'mean');
    if (nField.readable && nField.present && isNonNegInt(nField.value) && nField.value > 0) {
      gpuStatsHadSamples = true;
      if (meanField.readable && meanField.present && isNonNegFiniteNumber(meanField.value)) {
        gpuMs = canonNumber(meanField.value);
        gpuMsBasis = 'scroll.gpuMsStats.mean (per-frame GPU timer query mean)';
      }
    }
  }
  if (!gpuStatsHadSamples && gpuMs === null) {
    const finalField = ownField(entry, 'finalGlFinishGpuMs');
    if (finalField.readable && finalField.present && isNonNegFiniteNumber(finalField.value)) {
      gpuMs = canonNumber(finalField.value);
      gpuMsBasis = 'scroll.finalGlFinishGpuMs (gl.finish settle frame GPU timer query)';
    }
  }

  let frameIntervalP95 = null;
  let frameIntervalSampleCount = 0;
  const fiField = ownField(entry, 'frameIntervalStatsMs');
  const fiStats = fiField.readable && fiField.present && isPlainRecord(fiField.value) ? fiField.value : null;
  if (fiStats) {
    const p95Field = ownField(fiStats, 'p95');
    const nField = ownField(fiStats, 'n');
    if (p95Field.readable && p95Field.present && isNonNegFiniteNumber(p95Field.value)) frameIntervalP95 = canonNumber(p95Field.value);
    if (nField.readable && nField.present && isNonNegInt(nField.value)) frameIntervalSampleCount = nField.value;
  }

  return { drawMsMean, drawMsSampleCount, gpuMs, gpuMsBasis, frameIntervalP95, frameIntervalSampleCount };
}

/**
 * Build the M1 bundle scroll section from run-mountir.mjs results.scroll (existing deck scroll
 * scenario, backdropMode=none). Returns null for legacy results without measurable scroll stats.
 * liveBackdrop / prebakedBackdrop drawMsMean are explicit null + not-measured reasons (the
 * prototype has no backdrop); gpuMs / frameIntervalP95 / measuredNoBackdrop.drawMsMean are
 * real measured values (conservative max over DPR1/DPR2) or null when the probe was unavailable.
 */
export function buildM1ScrollSection(scrollRaw) {
  if (!isPlainRecord(scrollRaw)) return null;
  const perDpr = {};
  for (const dpr of M1_GL_ARM_DPR_KEYS) {
    const entryField = ownField(scrollRaw, dpr);
    const entry = entryField.readable && entryField.present && isPlainRecord(entryField.value) ? entryField.value : null;
    perDpr[dpr] = entry ? readScrollDprStats(entry) : null;
  }
  // Both DPRs are required before any conservative-max claim is made (aligned with the
  // glDraw arm). A single-DPR or partial capture fails closed to a null section; the
  // missing DPRs stay visible through the bundle's unmeasuredSections.scroll disclosure.
  const validDprs = M1_GL_ARM_DPR_KEYS.filter((dpr) => perDpr[dpr] !== null && perDpr[dpr].drawMsMean !== null);
  if (validDprs.length !== M1_GL_ARM_DPR_KEYS.length) return null;
  const collectMax = (key) => {
    const values = [];
    for (const dpr of validDprs) {
      if (perDpr[dpr] !== null && perDpr[dpr][key] !== null) values.push(perDpr[dpr][key]);
    }
    return values.length > 0 ? Math.max(...values) : null;
  };
  const drawMsMean = collectMax('drawMsMean');
  const gpuMs = collectMax('gpuMs');
  const frameIntervalP95 = collectMax('frameIntervalP95');
  return {
    liveBackdrop: {
      drawMsMean: null,
      measured: false,
      notMeasuredCode: M1_SCROLL_BACKDROP_NOT_MEASURED_CODE,
      notMeasuredReason: M1_SCROLL_BACKDROP_NOT_MEASURED_REASONS.liveBackdrop,
    },
    prebakedBackdrop: {
      drawMsMean: null,
      measured: false,
      notMeasuredCode: M1_SCROLL_BACKDROP_NOT_MEASURED_CODE,
      notMeasuredReason: M1_SCROLL_BACKDROP_NOT_MEASURED_REASONS.prebakedBackdrop,
    },
    gpuMs,
    frameIntervalP95,
    gpuMsBasis: gpuMs === null
      ? null
      : 'scroll.<dpr> GPU timer query (per-frame gpuMsStats.mean when n>0, else finalGlFinishGpuMs gl.finish settle frame); conservative max over DPR1/DPR2; measured on the no-backdrop deck scroll scenario',
    frameIntervalP95Basis: frameIntervalP95 === null
      ? null
      : 'scroll.<dpr>.frameIntervalStatsMs.p95 (rAF intervals across the scroll frames); conservative max over DPR1/DPR2; measured on the no-backdrop deck scroll scenario',
    backdropSplitMeasured: false,
    measuredNoBackdrop: {
      scenario: 'm1-deck-scroll-origin-offset',
      backdropMode: 'none',
      formalGate: false,
      note: 'measured deck scroll on the mountIR prototype has NO backdrop (renderer backdropMode=none); liveBackdrop/prebakedBackdrop drawMsMean tiers are not-measured above — these numbers are disclosure only and never mapped to the backdrop gate tiers',
      drawMsMean,
      gpuMs,
      frameIntervalP95,
      drawMsBasis: 'scroll.<dpr>.drawMsStats.mean (scroll frames renderFrame drawMs mean); conservative max over DPR1/DPR2',
      conservativeRule: 'max over DPR1 and DPR2 of per-DPR value; perDpr keeps the raw per-DPR numbers',
      perDpr,
    },
    notMeasured: {
      liveBackdrop: { code: M1_SCROLL_BACKDROP_NOT_MEASURED_CODE, reason: M1_SCROLL_BACKDROP_NOT_MEASURED_REASONS.liveBackdrop },
      prebakedBackdrop: { code: M1_SCROLL_BACKDROP_NOT_MEASURED_CODE, reason: M1_SCROLL_BACKDROP_NOT_MEASURED_REASONS.prebakedBackdrop },
    },
    referenceWindow: { windowValid: false, chromeLockHeld: false, formalWindow: false },
  };
}

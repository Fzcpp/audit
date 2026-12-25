// M239 M1 GL evidence adapter (pure Node/ESM, zero node:* imports, zero DOM access).
//
// Bridges the four-tier M1 scenario evidence contract to the M1 formal report fields:
//   { glDraw.*, disclosure.glCounting, lossless, overhead }
// by mapping the OFF/ON arms + uiPass-scoped wrapper frames of each scenario through the
// M218 integrators (evaluateWrapperLosslessGate / evaluateWrapperOverheadGate /
// evaluateBaselineGlGate) and the M101 evaluator (evaluateGlGates).
//
// Scenario contract (M1 report keys -> evaluator canonical keys):
//   battleNoBackdrop        -> battleNoBackdrop       (<= 40)
//   battleTwoBackdrops      -> battleTwoLiveBackdrop  (<= 120)
//   scrollPrebakedBackdrop  -> deckScrollPrebaked     (<= 45)
//   scrollLiveBackdrop      -> deckScrollLive         (<= 100)
// Evaluator aliases from GL_GATE_SCENARIO_ALIASES are accepted as input keys; duplicate
// aliases for the same scenario and unknown scenario keys are rejected fail-closed.
//
// Input evidence (plain object):
//   {
//     scenarios: {
//       <scenarioKey>: {
//         off: { pixels, boxes, pageErrors, trajectoryEndState, ... },  // wrapper-OFF arm (lossless evidence)
//         on:  { pixels, boxes, pageErrors, trajectoryEndState, ... },  // wrapper-ON arm (lossless evidence)
//         uiPassFrames: [counterFrame, ...],   // wrapper-ON uiPass-scoped snapshots (alias: on.uiPassFrames)
//         overheadSamples: { offSamplesMs: number[], onSamplesMs: number[] }, // alias: overhead
//         vertices?, sceneHashes?, pixelComparison?   // optional M218 lossless extras, forwarded as-is
//       },
//       ... all four scenarios required for a formal pass
//     },
//     wrapperSelfCheck: <wrapSelfCheck() result>,   // required fail-closed by evaluateBaselineGlGate
//     windowValid: boolean, chromeLockHeld: boolean, uiPassDepthBalanced: boolean,
//     realGameRun: boolean,                          // true only for a real-game run
//     counting: { source?, method?, threeExcluded: true }, // Three-exclusion attestation (required)
//     thresholds?: { ...stricter-only overrides },   // forwarded to evaluateGlGates (loosening rejected)
//     statRule?: 'mean-and-median',
//   }
//
// Output fields:
//   glDraw: { battleNoBackdrop, battleTwoBackdrops, scrollPrebakedBackdrop, scrollLiveBackdrop }
//     Each value is max(mean, median) of glDrawCallsUi on UI-drawing frames (glDrawCallsUi > 0),
//     which is exactly the single-number projection of the M1 evaluator's
//     "mean-and-median <= threshold" criterion. Missing/invalid scenarios are null (never 0).
//   disclosure.glCounting: { source, threeExcluded, method }  (schema-aligned; threeExcluded is
//     only true when the caller literally attests counting.threeExcluded === true).
//   glDrawDetails: per-scenario mean/median/max/frames plus uiInstancesDrawnTotal
//     ({ count, mean, median, max, sum } of UI-scope instances, disclosed alongside glDraw).
//   lossless: { gateStatus, pass, aggregate, scenarios }
//     Conflicted tiers (duplicate aliases) and missing tiers expose null per-scenario gates,
//     never a passing gate from whichever alias happened to arrive first.
//   overhead: { gateStatus, pass, worstScenario, scenarios, reasonCodes, targets, rule }
//   plus glGate (evaluateGlGates result), baseline (evaluateBaselineGlGate result), reasonCodes.
//
// Honesty: `pass` and `formalM1GlGateRunOnRealGames` are true only when the real-game flag,
// all four scenario GL gates, all four strict lossless gates, all four formal overhead gates,
// the wrapper self-check, the formal window flags, all four measurable glDraw numbers and the
// Three-exclusion attestation are present and passing. Missing/invalid evidence yields
// gateStatus 'invalid'; a valid measurement over threshold yields 'fail'.
import {
  GL_GATE_SCENARIO_ALIASES,
  GL_GATE_THRESHOLDS,
  evaluateGlGates,
} from './gl-gate-evaluator.mjs';
import {
  GL_WRAPPER_LOSSLESS_REQUIREMENTS,
  GL_WRAPPER_OVERHEAD_TARGETS,
  evaluateWrapperLosslessGate,
  evaluateWrapperOverheadGate,
  evaluateBaselineGlGate,
  buildGlGateWindowFlags,
  validateWrapperSnapshot,
  isStrictLosslessGatePass,
} from './baseline-integration.mjs';

export const M1_GL_EVIDENCE_ADAPTER_NAME = 'm1-gl-evidence-adapter';
export const M1_GL_EVIDENCE_ADAPTER_VERSION = 1;

export const M1_GL_SCENARIO_CONTRACT = Object.freeze([
  Object.freeze({ reportKey: 'battleNoBackdrop', evaluatorKey: 'battleNoBackdrop', threshold: GL_GATE_THRESHOLDS.battleNoBackdrop }),
  Object.freeze({ reportKey: 'battleTwoBackdrops', evaluatorKey: 'battleTwoLiveBackdrop', threshold: GL_GATE_THRESHOLDS.battleTwoLiveBackdrop }),
  Object.freeze({ reportKey: 'scrollPrebakedBackdrop', evaluatorKey: 'deckScrollPrebaked', threshold: GL_GATE_THRESHOLDS.deckScrollPrebaked }),
  Object.freeze({ reportKey: 'scrollLiveBackdrop', evaluatorKey: 'deckScrollLive', threshold: GL_GATE_THRESHOLDS.deckScrollLive }),
]);

export const M1_GL_SCENARIO_KEYS = Object.freeze(M1_GL_SCENARIO_CONTRACT.map((entry) => entry.reportKey));

export const M1_GL_SCENARIO_TO_EVALUATOR = Object.freeze(Object.fromEntries(
  M1_GL_SCENARIO_CONTRACT.map((entry) => [entry.reportKey, entry.evaluatorKey]),
));

export const M1_GL_EVALUATOR_TO_SCENARIO = Object.freeze(Object.fromEntries(
  M1_GL_SCENARIO_CONTRACT.map((entry) => [entry.evaluatorKey, entry.reportKey]),
));

export const M1_GL_EVIDENCE_SCENARIO_FIELDS = Object.freeze([
  'off',
  'on',
  'uiPassFrames',
  'overheadSamples',
]);

export const M1_GL_DRAW_VALUE_BASIS = 'max(mean, median) of glDrawCallsUi on UI-drawing frames (glDrawCallsUi > 0)';

export const M1_GL_COUNTING_SOURCE_DEFAULT = 'm101-gl-counter-init (tools/gl-gate/gl-counter-init.mjs snapshotCounters) + m218-baseline-integration';

export const M1_GL_COUNTING_METHOD_DEFAULT = 'WebGL2 context wrapper: drawArrays/drawElements/drawArraysInstanced/drawElementsInstanced inside uiPassDepth>0 are counted as glDrawCallsUi; draws at uiPassDepth==0 (Three/non-UI) are counted in otherDrawCalls and excluded from the M1 GL gate; gate statistic is mean-and-median of glDrawCallsUi on UI-drawing frames';

const ALIAS_TO_REPORT_KEY = (() => {
  const map = new Map();
  for (const { reportKey, evaluatorKey } of M1_GL_SCENARIO_CONTRACT) {
    for (const alias of GL_GATE_SCENARIO_ALIASES[evaluatorKey]) {
      if (!map.has(alias)) map.set(alias, reportKey);
    }
    if (!map.has(reportKey)) map.set(reportKey, reportKey);
  }
  return map;
})();

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value));
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function dedupeStrings(arr) {
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function safeErrorLabel(err) {
  try {
    const raw = err && err.message ? err.message : err;
    const text = typeof raw === 'string' ? raw : String(raw);
    return text ? text.slice(0, 200) : 'unknown-error';
  } catch {
    return 'unreadable-error';
  }
}

function frameDepthFailureCount(frame) {
  let obj = null;
  if (isPlainObject(frame)) obj = frame;
  else if (typeof frame === 'string') {
    try {
      const parsed = JSON.parse(frame);
      if (isPlainObject(parsed)) obj = parsed;
    } catch { obj = null; }
  }
  if (!obj) return 0;
  const inner = isPlainObject(obj.gl) ? obj.gl : null;
  const depth = obj.uiPassDepth !== undefined ? obj.uiPassDepth : (inner ? inner.uiPassDepth : undefined);
  const underflow = obj.passUnderflowCount !== undefined ? obj.passUnderflowCount : (inner ? inner.passUnderflowCount : undefined);
  const balanced = obj.uiPassDepthBalanced !== undefined ? obj.uiPassDepthBalanced : (inner ? inner.uiPassDepthBalanced : undefined);
  let failures = 0;
  if (depth !== 0) failures += 1;
  if (underflow !== undefined && underflow !== 0) failures += 1;
  if (balanced === false) failures += 1;
  return failures;
}

function resolveCounting(countingRaw, provided) {
  const reasons = [];
  let source = M1_GL_COUNTING_SOURCE_DEFAULT;
  let method = M1_GL_COUNTING_METHOD_DEFAULT;
  let threeExcluded = false;
  if (!provided || countingRaw === undefined) {
    reasons.push('counting-evidence-missing');
    return { source, method, threeExcluded, reasons };
  }
  if (!isPlainObject(countingRaw)) {
    reasons.push('invalid-counting-object');
    return { source, method, threeExcluded, reasons };
  }
  if (hasOwn(countingRaw, 'source') && countingRaw.source !== undefined) {
    if (typeof countingRaw.source === 'string' && countingRaw.source.length > 0) source = countingRaw.source;
    else reasons.push('invalid-counting-source');
  }
  if (hasOwn(countingRaw, 'method') && countingRaw.method !== undefined) {
    if (typeof countingRaw.method === 'string' && countingRaw.method.length > 0) method = countingRaw.method;
    else reasons.push('invalid-counting-method');
  }
  if (countingRaw.threeExcluded === true) threeExcluded = true;
  else reasons.push('gl-counting-three-excluded-not-attested');
  return { source, method, threeExcluded, reasons };
}

function resolveScenarioMap(scenariosRaw) {
  const resolved = {};
  const conflicts = [];
  const unknownKeys = [];
  if (!isPlainObject(scenariosRaw)) {
    return { resolved, conflicts, unknownKeys, mapInvalid: true };
  }
  for (const key of Object.keys(scenariosRaw)) {
    const reportKey = ALIAS_TO_REPORT_KEY.get(key);
    if (!reportKey) {
      unknownKeys.push(key);
      continue;
    }
    if (hasOwn(resolved, reportKey)) {
      if (!resolved[reportKey].conflict) conflicts.push(reportKey);
      resolved[reportKey].conflict = true;
      continue;
    }
    resolved[reportKey] = { raw: scenariosRaw[key], sourceKey: key, conflict: false };
  }
  return { resolved, conflicts: dedupeStrings(conflicts), unknownKeys, mapInvalid: false };
}

function buildLosslessInput(rawObj) {
  if (!rawObj) return {};
  const input = { off: rawObj.off, on: rawObj.on };
  for (const key of ['vertices', 'sceneHashes', 'pixelComparison']) {
    if (hasOwn(rawObj, key) && rawObj[key] !== undefined) input[key] = rawObj[key];
  }
  return input;
}

function processScenario(reportKey, evaluatorKey, entry, topFlags) {
  const reasons = [];
  const raw = entry.raw;
  const rawObj = isPlainObject(raw) ? raw : null;
  const conflict = entry.conflict === true;

  // --- uiPass-scoped wrapper-ON counter frames ---
  let frames = null;
  let framesAmbiguous = false;
  if (rawObj) {
    const hasTop = hasOwn(rawObj, 'uiPassFrames') && rawObj.uiPassFrames !== undefined;
    const onObj = isPlainObject(rawObj.on) ? rawObj.on : null;
    const hasOnAlias = onObj !== null && hasOwn(onObj, 'uiPassFrames') && onObj.uiPassFrames !== undefined;
    if (hasTop && hasOnAlias) framesAmbiguous = true;
    else if (hasTop) frames = rawObj.uiPassFrames;
    else if (hasOnAlias) frames = onObj.uiPassFrames;
  }

  let framesForEvaluator;
  let framesValid = false;
  let frameValidation = { frameCount: 0, validCount: 0, failures: [] };
  let depthFailures = 0;

  if (!rawObj) {
    reasons.push('scenario-evidence-not-object:' + reportKey);
    reasons.push('ui-pass-frames-missing:' + reportKey);
  } else if (framesAmbiguous) {
    reasons.push('ambiguous-ui-pass-frames:' + reportKey);
  } else if (frames === null || frames === undefined) {
    reasons.push('ui-pass-frames-missing:' + reportKey);
  } else if (!Array.isArray(frames)) {
    reasons.push('ui-pass-frames-not-array:' + reportKey);
  } else if (frames.length === 0) {
    reasons.push('ui-pass-frames-empty:' + reportKey);
  }

  if (rawObj && !conflict && !framesAmbiguous && Array.isArray(frames)) {
    framesForEvaluator = frames;
    let validCount = 0;
    const failures = [];
    for (let i = 0; i < frames.length; i += 1) {
      const vr = validateWrapperSnapshot(frames[i]);
      if (vr.ok === true) validCount += 1;
      else {
        failures.push({
          index: i,
          reasonCodes: Array.isArray(vr.reasonCodes) ? vr.reasonCodes.slice() : ['invalid-snapshot'],
        });
      }
      depthFailures += frameDepthFailureCount(frames[i]);
    }
    frameValidation = { frameCount: frames.length, validCount, failures };
    framesValid = frames.length > 0 && failures.length === 0;
  } else {
    framesForEvaluator = undefined;
  }

  // --- OFF/ON lossless evidence (per scenario) ---
  const losslessGate = evaluateWrapperLosslessGate(buildLosslessInput(rawObj));

  // --- Overhead samples (per scenario) ---
  let samplesRaw = null;
  let samplesAmbiguous = false;
  if (rawObj && !conflict) {
    const hasCanonical = hasOwn(rawObj, 'overheadSamples') && rawObj.overheadSamples !== undefined;
    const hasAlias = hasOwn(rawObj, 'overhead') && rawObj.overhead !== undefined;
    if (hasCanonical && hasAlias) samplesAmbiguous = true;
    else if (hasCanonical) samplesRaw = rawObj.overheadSamples;
    else if (hasAlias) samplesRaw = rawObj.overhead;
  }
  if (samplesAmbiguous) reasons.push('ambiguous-overhead-samples:' + reportKey);
  else if (samplesRaw === null || samplesRaw === undefined) reasons.push('overhead-samples-missing:' + reportKey);

  let samplesOff;
  let samplesOn;
  let baselineSamples = null;
  if (!samplesAmbiguous && isPlainObject(samplesRaw)) {
    samplesOff = samplesRaw.offSamplesMs;
    samplesOn = samplesRaw.onSamplesMs;
    baselineSamples = samplesRaw;
  }

  const scenarioWindowFlags = {
    windowValid: topFlags.windowValid === true,
    chromeLockHeld: topFlags.chromeLockHeld === true,
    uiPassDepthBalanced: topFlags.uiPassDepthBalanced === true
      && !conflict && !framesAmbiguous && Array.isArray(frames) && frames.length > 0 && depthFailures === 0,
    wrapperLosslessPass: isStrictLosslessGatePass(losslessGate) === true,
  };
  const overheadGate = evaluateWrapperOverheadGate({
    offSamplesMs: samplesOff,
    onSamplesMs: samplesOn,
    windowFlags: scenarioWindowFlags,
    losslessGate,
  });

  return {
    reportKey,
    evaluatorKey,
    present: true,
    conflict,
    framesForEvaluator,
    framesValid,
    frameValidation,
    depthFailures,
    losslessGate,
    overheadGate,
    baselineSamples,
    samplesAmbiguous,
    adapterReasons: reasons,
  };
}

function buildAggregateLosslessGate(entries) {
  const scenarios = {};
  const reasons = [];
  const perScenarioPixels = {};
  const perScenarioBoxes = {};
  const perScenarioPageErrors = {};
  let allStrictPass = true;
  let anyInvalid = false;
  let sumTotalPixels = 0;
  let maxPixelDelta = 0;
  let sumDeltaGt4 = 0;
  let diffAnyKnown = true;
  let sumDiffAny = 0;
  let alphaKnown = true;
  let sumAlphaDiff = 0;
  let maxBoxDelta = 0;
  let verticesChecked = false;
  let verticesEqual = true;
  let sceneHashesChecked = false;
  let sceneHashesEqual = true;

  for (const { reportKey } of M1_GL_SCENARIO_CONTRACT) {
    const entry = entries[reportKey];
    if (!entry || !entry.present) {
      allStrictPass = false;
      anyInvalid = true;
      scenarios[reportKey] = null;
      reasons.push('aggregate-missing-scenario:' + reportKey);
      continue;
    }
    const gate = entry.losslessGate;
    scenarios[reportKey] = entry.conflict ? null : (gate || null);
    if (entry.conflict || !isStrictLosslessGatePass(gate)) {
      allStrictPass = false;
      if (entry.conflict || !gate || gate.gateStatus === 'invalid') anyInvalid = true;
      reasons.push('aggregate-scenario-not-pass:' + reportKey);
      continue;
    }
    const px = gate.pixels;
    perScenarioPixels[reportKey] = {
      totalPixels: isNonNegativeInt(px.totalPixels) ? px.totalPixels : null,
      maxDelta: px.maxDelta,
      deltaGt4Pixels: px.deltaGt4Pixels,
      diffAnyPixels: isNonNegativeInt(px.diffAnyPixels) ? px.diffAnyPixels : null,
      alphaDiffPixels: isNonNegativeInt(px.alphaDiffPixels) ? px.alphaDiffPixels : null,
    };
    sumTotalPixels += isNonNegativeInt(px.totalPixels) ? px.totalPixels : 0;
    if (px.maxDelta > maxPixelDelta) maxPixelDelta = px.maxDelta;
    sumDeltaGt4 += px.deltaGt4Pixels;
    if (isNonNegativeInt(px.diffAnyPixels)) sumDiffAny += px.diffAnyPixels;
    else diffAnyKnown = false;
    if (isNonNegativeInt(px.alphaDiffPixels)) sumAlphaDiff += px.alphaDiffPixels;
    else alphaKnown = false;
    perScenarioBoxes[reportKey] = { maxBoxDelta: gate.boxes.maxBoxDelta };
    if (gate.boxes.maxBoxDelta > maxBoxDelta) maxBoxDelta = gate.boxes.maxBoxDelta;
    perScenarioPageErrors[reportKey] = { offCount: gate.pageErrors.off.length, onCount: gate.pageErrors.on.length };
    if (gate.vertices && gate.vertices.checked === true) {
      verticesChecked = true;
      if (gate.vertices.equal !== true) verticesEqual = false;
    }
    if (gate.sceneHashes && gate.sceneHashes.checked === true) {
      sceneHashesChecked = true;
      if (gate.sceneHashes.equal !== true) sceneHashesEqual = false;
    }
  }

  const requirements = { ...GL_WRAPPER_LOSSLESS_REQUIREMENTS };
  if (allStrictPass && !anyInvalid) {
    return {
      gate: 'wrapper-lossless',
      gateStatus: 'pass',
      pass: true,
      wrapperLosslessPass: true,
      requirements,
      pixels: {
        source: 'aggregate-over-four-scenarios',
        width: null,
        height: null,
        totalPixels: sumTotalPixels,
        maxDelta: maxPixelDelta,
        deltaGt4Pixels: sumDeltaGt4,
        diffAnyPixels: diffAnyKnown ? sumDiffAny : null,
        alphaDiffPixels: alphaKnown ? sumAlphaDiff : null,
        deltaGt4Pass: sumDeltaGt4 === GL_WRAPPER_LOSSLESS_REQUIREMENTS.deltaGt4PixelsMax,
        maxDeltaPass: maxPixelDelta <= GL_WRAPPER_LOSSLESS_REQUIREMENTS.maxDeltaMax,
        pass: true,
        scenarios: perScenarioPixels,
      },
      boxes: {
        valid: true,
        pass: true,
        maxBoxDelta,
        perBox: [],
        reason: null,
        scenarios: perScenarioBoxes,
      },
      pageErrors: {
        off: [],
        on: [],
        pass: true,
        scenarios: perScenarioPageErrors,
      },
      trajectoryEndState: { compared: true, equal: true },
      vertices: verticesChecked ? { checked: true, equal: verticesEqual } : null,
      sceneHashes: sceneHashesChecked ? { checked: true, equal: sceneHashesEqual } : null,
      violations: [],
      invalidReasons: [],
      reasonCodes: [],
      formalWindow: false,
      formalM1GlGateRunOnRealGames: false,
      windowFlagContribution: { wrapperLosslessPass: true },
      scenarios,
    };
  }

  return {
    gate: 'wrapper-lossless',
    gateStatus: anyInvalid ? 'invalid' : 'fail',
    pass: false,
    wrapperLosslessPass: false,
    requirements,
    pixels: null,
    boxes: { valid: false, pass: false, maxBoxDelta: null, perBox: [], reason: 'aggregate-lossless-not-pass' },
    pageErrors: null,
    trajectoryEndState: { compared: false, equal: false },
    vertices: null,
    sceneHashes: null,
    violations: [],
    invalidReasons: anyInvalid ? dedupeStrings(reasons) : [],
    reasonCodes: dedupeStrings(reasons),
    formalWindow: false,
    formalM1GlGateRunOnRealGames: false,
    windowFlagContribution: { wrapperLosslessPass: false },
    scenarios,
  };
}

function pickWorstOverheadKey(entries) {
  let best = null;
  let bestSev = -1;
  let bestPct = -Infinity;
  for (const { reportKey } of M1_GL_SCENARIO_CONTRACT) {
    const entry = entries[reportKey];
    let sev = 2;
    let pct = -Infinity;
    if (entry && entry.present) {
      const gate = entry.overheadGate;
      const pass = Boolean(gate && gate.gateStatus === 'pass' && gate.pass === true);
      sev = pass ? 0 : (gate && gate.gateStatus === 'fail' ? 1 : 2);
      if (gate && isFiniteNumber(gate.deltaPct)) pct = gate.deltaPct;
    }
    if (sev > bestSev || (sev === bestSev && pct > bestPct)) {
      bestSev = sev;
      bestPct = pct;
      best = reportKey;
    }
  }
  return best;
}

function buildOverheadAggregate(entries, worstKey) {
  const scenarios = {};
  const reasons = [];
  let anyInvalid = false;
  let anyFail = false;
  let allPass = true;
  for (const { reportKey } of M1_GL_SCENARIO_CONTRACT) {
    const entry = entries[reportKey];
    if (!entry || !entry.present) {
      allPass = false;
      anyInvalid = true;
      scenarios[reportKey] = null;
      reasons.push('overhead-scenario-missing:' + reportKey);
      continue;
    }
    const gate = entry.overheadGate;
    scenarios[reportKey] = gate || null;
    if (!gate || gate.gateStatus !== 'pass' || gate.pass !== true) {
      allPass = false;
      if (gate && gate.gateStatus === 'fail') anyFail = true;
      else anyInvalid = true;
      const rc = gate && Array.isArray(gate.reasonCodes) ? gate.reasonCodes : ['overhead-invalid'];
      reasons.push(...rc);
    }
    for (const r of entry.adapterReasons) {
      if (/overhead|samples/.test(r)) {
        reasons.push(r);
        allPass = false;
        anyInvalid = true;
      }
    }
  }
  const pass = allPass;
  const gateStatus = pass ? 'pass' : (anyInvalid ? 'invalid' : (anyFail ? 'fail' : 'invalid'));
  return {
    gateStatus,
    pass,
    worstScenario: worstKey,
    scenarios,
    targets: { ...GL_WRAPPER_OVERHEAD_TARGETS },
    rule: GL_WRAPPER_OVERHEAD_TARGETS.rule,
    reasonCodes: pass ? [] : dedupeStrings(reasons),
  };
}

function summarizeUiInstances(stats) {
  if (!isPlainObject(stats)) return null;
  const out = {};
  const keys = ['count', 'mean', 'median', 'max', 'sum'];
  for (const key of keys) {
    out[key] = isFiniteNumber(stats[key]) ? stats[key] : null;
  }
  if (!isNonNegativeInt(out.count)) out.count = 0;
  if (!isFiniteNumber(out.sum)) out.sum = 0;
  return out;
}

function emptyGlDrawDetail(reportKey, evaluatorKey, threshold, reasonCodes) {
  return {
    scenario: reportKey,
    evaluatorScenario: evaluatorKey,
    present: false,
    framesValid: false,
    frameValidation: null,
    gateStatus: 'invalid',
    pass: false,
    threshold,
    officialThreshold: threshold,
    thresholdSource: null,
    value: null,
    valueBasis: M1_GL_DRAW_VALUE_BASIS,
    mean: null,
    median: null,
    max: null,
    uiFrameCount: 0,
    samplingWindow: null,
    invalidFrameCount: 0,
    uiInstancesDrawnTotal: null,
    reasonCodes,
  };
}

function buildInvalidResult(reasons) {
  const glDraw = {};
  const glDrawDetails = {};
  for (const { reportKey, evaluatorKey, threshold } of M1_GL_SCENARIO_CONTRACT) {
    glDraw[reportKey] = null;
    glDrawDetails[reportKey] = emptyGlDrawDetail(reportKey, evaluatorKey, threshold, ['invalid-adapter-input']);
  }
  const reasonList = dedupeStrings(reasons);
  return {
    adapter: M1_GL_EVIDENCE_ADAPTER_NAME,
    schemaVersion: M1_GL_EVIDENCE_ADAPTER_VERSION,
    scenarioContract: M1_GL_SCENARIO_KEYS.slice(),
    scenarioMapping: { ...M1_GL_SCENARIO_TO_EVALUATOR },
    gateStatus: 'invalid',
    pass: false,
    formalWindow: false,
    formalM1GlGateRunOnRealGames: false,
    realGameRun: false,
    glDraw,
    glDrawDetails,
    disclosure: {
      glCounting: {
        source: M1_GL_COUNTING_SOURCE_DEFAULT,
        threeExcluded: false,
        method: M1_GL_COUNTING_METHOD_DEFAULT,
      },
    },
    lossless: { gateStatus: 'invalid', pass: false, aggregate: null, scenarios: {} },
    overhead: {
      gateStatus: 'invalid',
      pass: false,
      worstScenario: null,
      scenarios: {},
      targets: { ...GL_WRAPPER_OVERHEAD_TARGETS },
      rule: GL_WRAPPER_OVERHEAD_TARGETS.rule,
      reasonCodes: reasonList,
    },
    glGate: null,
    baseline: null,
    windowFlags: null,
    missingScenarios: M1_GL_SCENARIO_KEYS.slice(),
    invalidScenarios: [],
    unknownScenarioKeys: [],
    reasonCodes: reasonList.length > 0 ? reasonList : ['invalid-input'],
  };
}

export function adaptM1GlEvidence(input) {
  try {
    return adaptM1GlEvidenceUnchecked(input);
  } catch (err) {
    return buildInvalidResult(['input-threw:' + safeErrorLabel(err)]);
  }
}

function adaptM1GlEvidenceUnchecked(input) {
  if (!isPlainObject(input)) return buildInvalidResult(['input-not-object']);

  const adapterReasons = [];
  const { resolved, conflicts, unknownKeys, mapInvalid } = resolveScenarioMap(input.scenarios);
  if (mapInvalid) adapterReasons.push('scenarios-missing');
  for (const key of conflicts) adapterReasons.push('duplicate-scenario-alias-conflict:' + key);
  for (const key of unknownKeys) adapterReasons.push('unknown-scenario-key:' + key);

  const countingProvided = hasOwn(input, 'counting');
  const countingRaw = countingProvided ? input.counting : undefined;
  const countingInfo = resolveCounting(countingRaw, countingProvided);
  adapterReasons.push(...countingInfo.reasons);
  const countingOk = countingInfo.threeExcluded === true && countingInfo.reasons.length === 0;

  const topFlags = {
    windowValid: input.windowValid === true,
    chromeLockHeld: input.chromeLockHeld === true,
    uiPassDepthBalanced: input.uiPassDepthBalanced === true,
  };

  const entries = {};
  let globalDepthFailures = 0;
  for (const { reportKey, evaluatorKey } of M1_GL_SCENARIO_CONTRACT) {
    const entry = resolved[reportKey];
    if (!entry) {
      entries[reportKey] = { present: false, reportKey, evaluatorKey };
      continue;
    }
    const processed = processScenario(reportKey, evaluatorKey, entry, topFlags);
    entries[reportKey] = processed;
    globalDepthFailures += processed.depthFailures;
    adapterReasons.push(...processed.adapterReasons);
  }

  const aggregateLossless = buildAggregateLosslessGate(entries);
  const aggregateLosslessStrictPass = isStrictLosslessGatePass(aggregateLossless);
  const effectiveUiPassDepthBalanced = topFlags.uiPassDepthBalanced === true && globalDepthFailures === 0;
  const flags = buildGlGateWindowFlags({
    windowValid: topFlags.windowValid,
    chromeLockHeld: topFlags.chromeLockHeld,
    uiPassDepthBalanced: effectiveUiPassDepthBalanced,
    wrapperLosslessPass: aggregateLosslessStrictPass,
    losslessGate: aggregateLossless,
  });

  const snapshotsByScenario = {};
  for (const { reportKey, evaluatorKey } of M1_GL_SCENARIO_CONTRACT) {
    const entry = entries[reportKey];
    if (!entry.present) continue;
    snapshotsByScenario[evaluatorKey] = entry.framesForEvaluator;
  }

  const evalOptions = {
    windowValid: flags.windowValid,
    chromeLockHeld: flags.chromeLockHeld,
    uiPassDepthBalanced: flags.uiPassDepthBalanced,
    wrapperLosslessPass: flags.wrapperLosslessPass,
  };
  if (hasOwn(input, 'thresholds') && input.thresholds !== undefined) evalOptions.thresholds = input.thresholds;
  if (hasOwn(input, 'statRule') && input.statRule !== undefined) evalOptions.statRule = input.statRule;
  const glGate = evaluateGlGates(snapshotsByScenario, evalOptions);

  const worstKey = pickWorstOverheadKey(entries);
  const overheadAggregate = buildOverheadAggregate(entries, worstKey);
  const worstEntry = worstKey ? entries[worstKey] : null;
  const baselineSamples = worstEntry && worstEntry.present && !worstEntry.conflict
    && !worstEntry.samplesAmbiguous && isPlainObject(worstEntry.baselineSamples)
    ? worstEntry.baselineSamples
    : undefined;

  const baselineInput = {
    snapshotsByScenario,
    windowValid: flags.windowValid,
    chromeLockHeld: flags.chromeLockHeld,
    uiPassDepthBalanced: flags.uiPassDepthBalanced,
    wrapperLosslessPass: aggregateLosslessStrictPass,
    losslessGate: aggregateLossless,
    wrapperSelfCheck: hasOwn(input, 'wrapperSelfCheck') ? input.wrapperSelfCheck : undefined,
    realGameRun: input.realGameRun === true,
  };
  if (baselineSamples !== undefined) baselineInput.overheadSamples = baselineSamples;
  if (hasOwn(evalOptions, 'thresholds')) baselineInput.thresholds = evalOptions.thresholds;
  if (hasOwn(evalOptions, 'statRule')) baselineInput.statRule = evalOptions.statRule;
  const baseline = evaluateBaselineGlGate(baselineInput);

  // --- M1 report projection: glDraw.* (null when missing/unmeasurable, never silent 0) ---
  const glDraw = {};
  const glDrawDetails = {};
  const missingScenarios = [];
  const invalidScenarios = [];
  for (const { reportKey, evaluatorKey, threshold } of M1_GL_SCENARIO_CONTRACT) {
    const entry = entries[reportKey];
    const sr = isPlainObject(glGate.scenarios) && isPlainObject(glGate.scenarios[evaluatorKey])
      ? glGate.scenarios[evaluatorKey]
      : null;
    const stats = sr && isPlainObject(sr.glDrawCallsUi) ? sr.glDrawCallsUi : null;
    const mean = stats && isFiniteNumber(stats.mean) ? stats.mean : null;
    const median = stats && isFiniteNumber(stats.median) ? stats.median : null;
    const max = stats && isFiniteNumber(stats.max) ? stats.max : null;
    const uiFrameCount = stats && isNonNegativeInt(stats.count) ? stats.count : 0;
    if (!entry.present) {
      missingScenarios.push(reportKey);
      glDraw[reportKey] = null;
      glDrawDetails[reportKey] = emptyGlDrawDetail(reportKey, evaluatorKey, threshold, ['missing-scenario']);
      continue;
    }
    const framesOk = entry.framesValid === true;
    const measurable = Boolean(sr)
      && framesOk
      && sr.invalidFrameCount === 0
      && uiFrameCount >= 1
      && mean !== null
      && median !== null;
    const value = measurable ? Math.max(mean, median) : null;
    glDraw[reportKey] = value;
    if (!measurable) invalidScenarios.push(reportKey);
    glDrawDetails[reportKey] = {
      scenario: reportKey,
      evaluatorScenario: evaluatorKey,
      present: true,
      framesValid: framesOk,
      frameValidation: entry.frameValidation,
      gateStatus: sr && typeof sr.gateStatus === 'string' ? sr.gateStatus : 'invalid',
      pass: Boolean(sr && sr.pass === true),
      threshold: sr && isFiniteNumber(sr.threshold) ? sr.threshold : threshold,
      officialThreshold: threshold,
      thresholdSource: sr && typeof sr.thresholdSource === 'string' ? sr.thresholdSource : null,
      value,
      valueBasis: M1_GL_DRAW_VALUE_BASIS,
      mean,
      median,
      max,
      uiFrameCount,
      samplingWindow: sr && sr.samplingWindow ? sr.samplingWindow : null,
      invalidFrameCount: sr && isNonNegativeInt(sr.invalidFrameCount) ? sr.invalidFrameCount : 0,
      uiInstancesDrawnTotal: summarizeUiInstances(sr && sr.uiInstancesDrawnTotal),
      reasonCodes: sr && Array.isArray(sr.reasonCodes) ? sr.reasonCodes.slice() : ['scenario-missing-or-invalid'],
    };
  }

  // --- Overall verdict (fail-closed honesty) ---
  const wrapperSelfCheckPass = baseline.wrapperSelfCheckPass === true;
  const baselineFormalPass = baseline.formalM1GlGateRunOnRealGames === true;
  const formalWindow = baseline.formalWindow === true;
  const realGameRun = baseline.realGameRun === true;
  const allGlDrawNumbers = M1_GL_SCENARIO_KEYS.every((key) => isFiniteNumber(glDraw[key]) && glDraw[key] >= 0);
  const allScenarioLosslessPass = M1_GL_SCENARIO_KEYS.every((key) => {
    const entry = entries[key];
    return entry.present && !entry.conflict && isStrictLosslessGatePass(entry.losslessGate);
  });
  const pass = baselineFormalPass === true
    && glGate.pass === true
    && glGate.fullM1FourScenarioCertificate === true
    && aggregateLosslessStrictPass === true
    && allScenarioLosslessPass === true
    && overheadAggregate.pass === true
    && baseline.fullM1FourScenarioCertificate === true
    && wrapperSelfCheckPass === true
    && formalWindow === true
    && missingScenarios.length === 0
    && invalidScenarios.length === 0
    && unknownKeys.length === 0
    && conflicts.length === 0
    && adapterReasons.length === 0
    && countingOk === true
    && allGlDrawNumbers === true;

  let gateStatus;
  if (pass) {
    gateStatus = 'pass';
  } else {
    const hardInvalid = adapterReasons.length > 0
      || missingScenarios.length > 0
      || invalidScenarios.length > 0
      || conflicts.length > 0
      || aggregateLossless.gateStatus === 'invalid'
      || !flags.windowValid
      || !flags.chromeLockHeld
      || !flags.uiPassDepthBalanced
      || !wrapperSelfCheckPass;
    const evidenceFail = aggregateLossless.gateStatus === 'fail'
      || overheadAggregate.gateStatus === 'fail'
      || glGate.gateStatus === 'fail'
      || (Array.isArray(glGate.scenariosEvaluated) && glGate.scenariosEvaluated.some((s) => s.gateStatus === 'fail'))
      || Boolean(baseline.overheadGate && baseline.overheadGate.gateStatus === 'fail' && baseline.formalWindow === true && wrapperSelfCheckPass);
    if (hardInvalid) gateStatus = 'invalid';
    else if (evidenceFail) gateStatus = 'fail';
    else gateStatus = 'invalid';
  }

  let reasonCodes;
  if (pass) {
    reasonCodes = ['ok'];
  } else {
    const collected = [...adapterReasons];
    for (const key of missingScenarios) collected.push('missing-scenario:' + key);
    for (const key of invalidScenarios) collected.push('invalid-scenario:' + key);
    if (aggregateLossless.gateStatus !== 'pass') {
      collected.push(...(Array.isArray(aggregateLossless.reasonCodes) ? aggregateLossless.reasonCodes : []));
      collected.push('wrapper-lossless-not-pass');
    }
    if (overheadAggregate.gateStatus !== 'pass') collected.push(...overheadAggregate.reasonCodes);
    if (glGate.gateStatus !== 'pass' && Array.isArray(glGate.reasonCodes)) collected.push(...glGate.reasonCodes);
    if (!baselineFormalPass && Array.isArray(baseline.reasonCodes)) collected.push(...baseline.reasonCodes);
    const filtered = dedupeStrings(collected).filter((r) => r !== 'ok');
    reasonCodes = filtered.length > 0 ? filtered : ['invalid-evidence'];
  }

  const losslessScenarios = {};
  const overheadScenarios = {};
  for (const { reportKey } of M1_GL_SCENARIO_CONTRACT) {
    const entry = entries[reportKey];
    losslessScenarios[reportKey] = entry.present
      ? (entry.conflict ? null : (entry.losslessGate || null))
      : null;
    overheadScenarios[reportKey] = entry.present ? (entry.overheadGate || null) : null;
  }

  return {
    adapter: M1_GL_EVIDENCE_ADAPTER_NAME,
    schemaVersion: M1_GL_EVIDENCE_ADAPTER_VERSION,
    scenarioContract: M1_GL_SCENARIO_KEYS.slice(),
    scenarioMapping: { ...M1_GL_SCENARIO_TO_EVALUATOR },
    gateStatus,
    pass,
    formalWindow,
    formalM1GlGateRunOnRealGames: pass,
    realGameRun,
    glDraw,
    glDrawDetails,
    disclosure: {
      glCounting: {
        source: countingInfo.source,
        threeExcluded: countingInfo.threeExcluded,
        method: countingInfo.method,
      },
    },
    lossless: {
      gateStatus: aggregateLossless.gateStatus,
      pass: aggregateLossless.pass === true,
      aggregate: aggregateLossless,
      scenarios: losslessScenarios,
    },
    overhead: {
      gateStatus: overheadAggregate.gateStatus,
      pass: overheadAggregate.pass === true,
      worstScenario: worstKey,
      scenarios: overheadScenarios,
      targets: overheadAggregate.targets,
      rule: overheadAggregate.rule,
      reasonCodes: overheadAggregate.reasonCodes,
    },
    glGate,
    baseline,
    windowFlags: { ...flags },
    missingScenarios,
    invalidScenarios,
    unknownScenarioKeys: unknownKeys.slice(),
    reasonCodes,
  };
}

export default adaptM1GlEvidence;

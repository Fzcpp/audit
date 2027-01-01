/**
 * Fail-closed stress gates and probe freshness policies (pure functions, zero I/O).
 *
 * Anti-fake-green contract:
 * - DEFAULT_POLICY is deeply frozen and never mutated.
 * - policyOverrides may only TIGHTEN a threshold; loosening or unknown keys throw
 *   GatePolicyError.
 * - Unmeasured / missing / NaN / null metrics always fail their check — never coerced to 0.
 * - Self-reported `gateOk` on a run is AND-ed with the recomputed verdict; report-level
 *   self-reported `ok === false` is likewise AND-ed into the overall result.
 * - `windowValid` is always false for development-slot runs and never upgrades to a formal
 *   M1/M2 window verdict.
 */

import { COMPARISON_METRICS, computeRatioBA, median, summarizeComparison } from './metrics.mjs';

export const WINDOW_VALID_REASON = 'development-slot-window-no-chrome-lock';
export const WINDOW_VALID_REASONS = Object.freeze([WINDOW_VALID_REASON]);

export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  const keys = Array.isArray(value) ? value : Object.getOwnPropertyNames(value);
  for (const k of keys) {
    deepFreeze(value[k]);
  }
  return Object.freeze(value);
}

export const DEFAULT_POLICY = deepFreeze({
  minTokenMatchRatio: 0.99,
  minNonBlankRatio: 0.02,
  maxAllowedLagTicks: 3,
  maxAllowedHudLagMs: 4000,
  maxAllowedAuditLagTicks: 64,
  maxAllowedAuditClickLag: 1,
  maxAllowedClickLag: 0,
  requireReady: true,
  requireCoreMetricsMeasured: true,
  requireNoPageErrors: true,
  requireInputLatency: true,
  requireAuditFrameProgress: true,
  minRunsPerArm: 1,
});

export class GatePolicyError extends Error {
  constructor(message, details = undefined) {
    super(message);
    this.name = 'GatePolicyError';
    this.code = 'GATE_POLICY_LOOSENING';
    if (details !== undefined) this.details = details;
  }
}

const BOOLEAN_ONLY_TRUE_KEYS = Object.freeze([
  'requireReady',
  'requireCoreMetricsMeasured',
  'requireNoPageErrors',
  'requireInputLatency',
  'requireAuditFrameProgress',
]);

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function resolvePolicy(policyOverrides) {
  if (policyOverrides === undefined || policyOverrides === null) {
    return DEFAULT_POLICY;
  }
  if (typeof policyOverrides !== 'object' || Array.isArray(policyOverrides)) {
    throw new GatePolicyError('policyOverrides must be a plain object');
  }
  const proto = Object.getPrototypeOf(policyOverrides);
  if (proto !== Object.prototype && proto !== null) {
    throw new GatePolicyError('policyOverrides must have Object.prototype or null prototype');
  }
  const out = { ...DEFAULT_POLICY };
  const keys = Reflect.ownKeys(policyOverrides);
  for (const key of keys) {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(DEFAULT_POLICY, key)) {
      throw new GatePolicyError(`unknown policy override key: ${String(key)}`);
    }
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new GatePolicyError(`forbidden policy key: ${key}`);
    }
    const v = policyOverrides[key];
    switch (key) {
      case 'minTokenMatchRatio':
        if (!isFiniteNumber(v) || v < DEFAULT_POLICY.minTokenMatchRatio || v > 1) {
          throw new GatePolicyError(`minTokenMatchRatio override ${v} loosens default ${DEFAULT_POLICY.minTokenMatchRatio}`);
        }
        break;
      case 'minNonBlankRatio':
        if (!isFiniteNumber(v) || v < DEFAULT_POLICY.minNonBlankRatio || v > 1) {
          throw new GatePolicyError(`minNonBlankRatio override ${v} loosens default ${DEFAULT_POLICY.minNonBlankRatio}`);
        }
        break;
      case 'maxAllowedHudLagMs':
        if (!isFiniteNumber(v) || v <= 0 || v > DEFAULT_POLICY.maxAllowedHudLagMs) {
          throw new GatePolicyError('maxAllowedHudLagMs override ' + v + ' loosens default ' + DEFAULT_POLICY.maxAllowedHudLagMs);
        }
        break;
      case 'maxAllowedAuditClickLag':
        if (!Number.isInteger(v) || v < 0 || v > DEFAULT_POLICY.maxAllowedAuditClickLag) {
          throw new GatePolicyError('maxAllowedAuditClickLag override ' + v + ' loosens default ' + DEFAULT_POLICY.maxAllowedAuditClickLag);
        }
        break;
      case 'maxAllowedAuditLagTicks':
        if (!Number.isInteger(v) || v < 0 || v > DEFAULT_POLICY.maxAllowedAuditLagTicks) {
          throw new GatePolicyError('maxAllowedAuditLagTicks override ' + v + ' loosens default ' + DEFAULT_POLICY.maxAllowedAuditLagTicks);
        }
        break;
      case 'maxAllowedLagTicks':
        if (!Number.isInteger(v) || v < 0 || v > DEFAULT_POLICY.maxAllowedLagTicks) {
          throw new GatePolicyError(`maxAllowedLagTicks override ${v} loosens default ${DEFAULT_POLICY.maxAllowedLagTicks}`);
        }
        break;
      case 'maxAllowedClickLag':
        if (!Number.isInteger(v) || v < 0 || v > DEFAULT_POLICY.maxAllowedClickLag) {
          throw new GatePolicyError(`maxAllowedClickLag override ${v} loosens default ${DEFAULT_POLICY.maxAllowedClickLag}`);
        }
        break;
      case 'minRunsPerArm':
        if (!Number.isInteger(v) || v < DEFAULT_POLICY.minRunsPerArm) {
          throw new GatePolicyError(`minRunsPerArm override ${v} loosens default ${DEFAULT_POLICY.minRunsPerArm}`);
        }
        break;
      default:
        if (BOOLEAN_ONLY_TRUE_KEYS.includes(key)) {
          if (v !== true) throw new GatePolicyError(`${key} can only be true (loosening to false rejected)`);
          break;
        }
        throw new GatePolicyError(`unhandled policy key: ${key}`);
    }
    out[key] = v;
  }
  return deepFreeze(out);
}

export function parseHudHashSeq(hashText) {
  if (typeof hashText !== 'string') return null;
  const m = /(?:^|[^0-9A-Za-z])H-(\d{1,9})-([0-9a-zA-Z]{1,8})(?![0-9A-Za-z])/.exec(hashText);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

export function parseHudSeqText(seqText) {
  if (typeof seqText !== 'string') return null;
  const s = seqText.trim();
  const m = /^S-(\d{1,9})$/.exec(s) || /^(\d{1,9})$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

export function parseHudClickCount(clickText) {
  if (typeof clickText !== 'string') return null;
  const m = /(?:^|[^0-9])C:(\d{1,9})(?![0-9])/.exec(clickText);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

export function normalizeRenderedTextItems(input) {
  if (input === null || input === undefined) return [];
  if (typeof input === 'string') return [input];
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const item of input) {
    if (typeof item === 'string') {
      if (item.length > 0) out.push(item);
    } else if (item && typeof item === 'object' && typeof item.text === 'string') {
      if (item.text.length > 0) out.push(item.text);
    }
  }
  return out;
}

export function computeTokenMatch(tokens, renderedItemsInput) {
  const items = normalizeRenderedTextItems(renderedItemsInput);
  const list = Array.isArray(tokens)
    ? tokens.filter((t) => typeof t === 'string' && t.trim().length > 0)
    : [];
  if (list.length === 0) {
    return { ratio: null, matchedCount: 0, totalCount: 0, matched: [], missed: list.slice() };
  }
  const matched = [];
  const missed = [];
  for (const token of list) {
    let hit = false;
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].indexOf(token) !== -1) { hit = true; break; }
    }
    if (hit) matched.push(token);
    else missed.push(token);
  }
  return {
    ratio: matched.length / list.length,
    matchedCount: matched.length,
    totalCount: list.length,
    matched,
    missed,
  };
}

export function computeFreshness(input = {}) {
  const seqFromHash = parseHudHashSeq(input.domHashText);
  const seqFromSeqEl = parseHudSeqText(input.domSeqText);
  let domSeq = null;
  let domSeqConsistent = false;
  if (seqFromHash !== null && seqFromSeqEl !== null) {
    domSeq = seqFromHash;
    domSeqConsistent = seqFromHash === seqFromSeqEl;
  } else if (seqFromHash !== null) {
    domSeq = seqFromHash;
    domSeqConsistent = true;
  } else if (seqFromSeqEl !== null) {
    domSeq = seqFromSeqEl;
    domSeqConsistent = true;
  }

  const renderedItems = normalizeRenderedTextItems(input.renderedTextItems);
  const joined = renderedItems.join('\n');
  let renderedSeq = null;
  const hashRe = /(?:^|[^0-9A-Za-z])H-(\d{1,9})-([0-9a-zA-Z]{1,8})(?![0-9A-Za-z])/g;
  let hm;
  while ((hm = hashRe.exec(joined)) !== null) {
    const n = Number(hm[1]);
    if (Number.isSafeInteger(n) && (renderedSeq === null || n > renderedSeq)) renderedSeq = n;
  }

  let renderedClickCount = null;
  const clickRe = /(?:^|[^0-9])C:(\d{1,9})(?![0-9])/g;
  let cm;
  while ((cm = clickRe.exec(joined)) !== null) {
    const n = Number(cm[1]);
    if (Number.isSafeInteger(n) && (renderedClickCount === null || n > renderedClickCount)) renderedClickCount = n;
  }

  const domClickCount = parseHudClickCount(input.domClicksText);
  const lagTicks = (domSeq !== null && renderedSeq !== null) ? (domSeq - renderedSeq) : null;
  const clickLag = (domClickCount !== null && renderedClickCount !== null) ? (domClickCount - renderedClickCount) : null;

  return {
    domSeq,
    domSeqConsistent,
    renderedSeq,
    lagTicks,
    domClickCount,
    renderedClickCount,
    clickLag,
  };
}

/**
 * Pure probe evaluation shared by runner and tests.
 * - orig arm: renderedTextItems is the DOM's rendered innerText; current
 *   expectedTokens must match at >= minTokenMatchRatio.
 * - audit arm: renderedTextItems comes from engine renderedRuns (what is actually
 *   drawn on canvas). Current expectedTokens may be 1 batch ahead of canvas, so:
 *     * lagTicks = domSeq - renderedSeq must be an integer in [0, maxAllowedLagTicks]
 *       (catches frozen/old canvas or a canvas never painting HUD hash).
 *     * tokenMatchRatio = max(currentGroupHitRatio, previousGroupHitRatio): at least
 *       one complete expected-token group (current or previous batch) must be
 *       rendered on canvas ("至少命中 1 组/命中率"). A canvas frozen for many batches
 *       matches neither group's HUD hash/seq tokens and scores far below 0.99.
 *     * clickLag = domClickCount - renderedClickCount must be in [0, maxAllowedClickLag]
 *       (catches click handler / re-render failure).
 */
export function evaluateProbeSnapshot(rawInput, arm, policyOverrides) {
  const policy = policyOverrides && Object.prototype.hasOwnProperty.call(policyOverrides, 'minTokenMatchRatio') && Object.isFrozen(policyOverrides)
    ? policyOverrides
    : resolvePolicy(policyOverrides);
  const raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const expectedTokens = Array.isArray(raw.expectedTokens)
    ? raw.expectedTokens.map((t) => (typeof t === 'string' ? t : ''))
    : [];
  const previousExpectedTokens = Array.isArray(raw.previousExpectedTokens)
    ? raw.previousExpectedTokens.map((t) => (typeof t === 'string' ? t : ''))
    : [];
  const renderedItems = normalizeRenderedTextItems(raw.renderedTextItems);
  const fresh = computeFreshness({
    domHashText: raw.domHashText,
    domSeqText: raw.domSeqText,
    domClicksText: raw.domClicksText,
    renderedTextItems: renderedItems,
  });

  const currentMatch = computeTokenMatch(expectedTokens, renderedItems);
  const prevMatch = computeTokenMatch(previousExpectedTokens, renderedItems);
  const isAudit = arm === 'audit';
  let tokenMatchRatio = currentMatch.ratio;
  if (isAudit) {
    if (currentMatch.ratio === null) tokenMatchRatio = prevMatch.ratio;
    else if (prevMatch.ratio !== null) tokenMatchRatio = Math.max(currentMatch.ratio, prevMatch.ratio);
  }

  const reasons = [];
  if (!Array.isArray(raw.expectedTokens) || expectedTokens.length === 0) {
    reasons.push('expected-tokens-empty');
  } else if (expectedTokens.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
    reasons.push('expected-tokens-blank');
  }
  if (!fresh.domSeqConsistent || fresh.domSeq === null) {
    reasons.push('dom-hud-seq-invalid-or-inconsistent');
  }
  if (tokenMatchRatio === null || !Number.isFinite(tokenMatchRatio) || tokenMatchRatio < policy.minTokenMatchRatio) {
    reasons.push('token-match-below-threshold');
  }
  const hudLagMs = isFiniteNumber(raw.hudLagMs) ? raw.hudLagMs : null;
  if (isAudit) {
    if (!Number.isInteger(fresh.lagTicks) || fresh.lagTicks < 0 || fresh.lagTicks > policy.maxAllowedAuditLagTicks) {
      reasons.push('hud-lag-out-of-range');
    } else if (hudLagMs === null || hudLagMs < 0 || hudLagMs > policy.maxAllowedHudLagMs) {
      reasons.push('hud-lag-ms-exceeded');
    }
  } else if (!Number.isInteger(fresh.lagTicks) || fresh.lagTicks < 0 || fresh.lagTicks > policy.maxAllowedLagTicks) {
    reasons.push('hud-lag-out-of-range');
  }
  const maxClickLag = isAudit ? policy.maxAllowedAuditClickLag : policy.maxAllowedClickLag;
  if (!Number.isInteger(fresh.clickLag) || fresh.clickLag < 0 || fresh.clickLag > maxClickLag) {
    reasons.push('rendered-click-count-mismatch');
  }

  return {
    arm: isAudit ? 'audit' : 'orig',
    expectedTokens: expectedTokens.slice(),
    previousExpectedTokens: previousExpectedTokens.slice(),
    domSeqText: typeof raw.domSeqText === 'string' ? raw.domSeqText : null,
    domHashText: typeof raw.domHashText === 'string' ? raw.domHashText : null,
    domClicksText: typeof raw.domClicksText === 'string' ? raw.domClicksText : null,
    domSeq: fresh.domSeq,
    domSeqConsistent: fresh.domSeqConsistent,
    renderedSeq: fresh.renderedSeq,
    lagTicks: fresh.lagTicks,
    hudLagMs: hudLagMs,
    domClickCount: fresh.domClickCount,
    renderedClickCount: fresh.renderedClickCount,
    clickLag: fresh.clickLag,
    tokenMatchRatio,
    currentTokenMatchRatio: currentMatch.ratio,
    previousTokenMatchRatio: prevMatch.ratio,
    expectedTokenHitCount: currentMatch.matchedCount,
    evaluatedTokenCount: currentMatch.totalCount,
    missedTokens: currentMatch.missed.slice(0, 12),
    renderedTextSample: renderedItems.slice(0, 60),
    renderedTextItemCount: renderedItems.length,
    renderedTextAll: renderedItems.slice(0, 40000),
    ok: reasons.length === 0,
    reasons,
  };
}

function pushCheck(checks, reasons, name, pass, detail) {
  checks[name] = pass === true;
  if (!checks[name]) reasons.push(detail ? `${name}:${detail}` : name);
}

export function evaluateArmGate(armResult, armInput, policyOverrides) {
  const policy = resolvePolicy(policyOverrides);
  const r = armResult && typeof armResult === 'object' && !Array.isArray(armResult) ? armResult : {};
  const arm = armInput || r.arm || 'orig';
  const m = r.metrics && typeof r.metrics === 'object' && !Array.isArray(r.metrics) ? r.metrics : {};
  const p = r.probe && typeof r.probe === 'object' && !Array.isArray(r.probe) ? r.probe : null;
  const fullRenderedItems = p && Array.isArray(p.renderedTextAll) ? p.renderedTextAll : null;
  const checks = {};
  const reasons = [];

  const ready = r.ready === true && (arm !== 'audit' || (r.adapterError === null || r.adapterError === undefined));
  pushCheck(checks, reasons, 'ready', !policy.requireReady || ready, `ready=${String(r.ready)} adapterError=${r.adapterError ? JSON.stringify(r.adapterError) : 'null'}`);

  const unmeasured = Array.isArray(m.unmeasuredFields) ? m.unmeasuredFields : null;
  const coreRatios = [m.taskBusyRatio, m.scriptRatio, m.layoutRatio, m.recalcStyleRatio];
  const coreOk = unmeasured !== null
    && unmeasured.length === 0
    && coreRatios.every((v) => isFiniteNumber(v) && v >= 0);
  pushCheck(checks, reasons, 'core-metrics-measured', !policy.requireCoreMetricsMeasured || coreOk,
    unmeasured === null ? 'unmeasuredFields-not-array' : `unmeasuredFields=${JSON.stringify(unmeasured)}`);

  const rafDurArrNonEmpty = Array.isArray(m.rafDurationSamples) ? m.rafDurationSamples.length > 0 : true;
  const rafOk = isFiniteNumber(m.rafCount) && m.rafCount > 0
    && isFiniteNumber(m.rafJsSampleCount) && m.rafJsSampleCount > 0
    && isFiniteNumber(m.rafJsP50) && m.rafJsP50 !== null
    && isFiniteNumber(m.rafJsP95) && m.rafJsP95 !== null
    && rafDurArrNonEmpty;
  pushCheck(checks, reasons, 'raf-samples-nonempty', rafOk, `rafCount=${String(m.rafCount)} rafJsSampleCount=${String(m.rafJsSampleCount)}`);

  const pageErrors = Array.isArray(r.pageErrors) ? r.pageErrors : null;
  const noErrors = pageErrors !== null && pageErrors.length === 0;
  pushCheck(checks, reasons, 'no-page-errors', !policy.requireNoPageErrors || noErrors,
    pageErrors === null ? 'pageErrors-not-array' : `count=${pageErrors.length}`);

  const nonBlankOk = isFiniteNumber(r.nonBlankRatio) && r.nonBlankRatio >= policy.minNonBlankRatio && r.nonBlankRatio <= 1;
  pushCheck(checks, reasons, 'non-blank', nonBlankOk, `nonBlankRatio=${String(r.nonBlankRatio)}`);

  const inputOk = isFiniteNumber(r.inputToVisualMs) && r.inputToVisualMs >= 0;
  pushCheck(checks, reasons, 'input-to-visual-measured', !policy.requireInputLatency || inputOk, `inputToVisualMs=${String(r.inputToVisualMs)}`);

  if (p === null) {
    pushCheck(checks, reasons, 'probe-present', false, 'missing');
  } else {
    const expected = Array.isArray(p.expectedTokens) ? p.expectedTokens : [];
    const expectedValid = expected.length > 0 && expected.every((t) => typeof t === 'string' && t.trim().length > 0);
    pushCheck(checks, reasons, 'probe-expected-tokens', expectedValid, `count=${expected.length}`);
    const recomputedProbe = fullRenderedItems
      ? evaluateProbeSnapshot({
          expectedTokens: p.expectedTokens,
          previousExpectedTokens: p.previousExpectedTokens,
          domSeqText: p.domSeqText,
          domHashText: p.domHashText,
          domClicksText: p.domClicksText,
          renderedTextItems: fullRenderedItems,
          hudLagMs: p.hudLagMs,
        }, arm, policy)
      : null;
    const tokenVal = recomputedProbe ? recomputedProbe.tokenMatchRatio : p.tokenMatchRatio;
    const tokenOk = isFiniteNumber(tokenVal) && tokenVal >= policy.minTokenMatchRatio && tokenVal <= 1;
    pushCheck(checks, reasons, 'probe-token-match', tokenOk, `tokenMatchRatio=${String(tokenVal)}`);
    const lagVal = recomputedProbe ? recomputedProbe.lagTicks : p.lagTicks;
    const domSeqVal = recomputedProbe ? recomputedProbe.domSeq : p.domSeq;
    const rendSeqVal = recomputedProbe ? recomputedProbe.renderedSeq : p.renderedSeq;
    const seqOk = (recomputedProbe ? recomputedProbe.domSeqConsistent : p.domSeqConsistent) === true
      && Number.isSafeInteger(domSeqVal)
      && Number.isSafeInteger(rendSeqVal)
      && Number.isInteger(lagVal)
      && lagVal === (domSeqVal - rendSeqVal)
      && lagVal >= 0
      && (arm === 'audit' ? lagVal <= policy.maxAllowedAuditLagTicks : lagVal <= policy.maxAllowedLagTicks)
      && (arm !== 'audit' || (isFiniteNumber(p.hudLagMs) && p.hudLagMs >= 0 && p.hudLagMs <= policy.maxAllowedHudLagMs));
    pushCheck(checks, reasons, 'probe-hud-freshness', seqOk, `lagTicks=${String(p.lagTicks)} hudLagMs=${String(p.hudLagMs)}`);
    const clickOk = Number.isSafeInteger(p.domClickCount)
      && Number.isSafeInteger(p.renderedClickCount)
      && p.clickLag === (p.domClickCount - p.renderedClickCount)
      && p.clickLag >= 0
      && p.clickLag <= (arm === 'audit' ? policy.maxAllowedAuditClickLag : policy.maxAllowedClickLag);
    pushCheck(checks, reasons, 'probe-click-consistency', clickOk, `clickLag=${String(p.clickLag)}`);
    if (p.ok === false) {
      pushCheck(checks, reasons, 'probe-self-report', false, `selfOk=false ${(p.reasons || []).join(',')}`);
    } else {
      checks['probe-self-report'] = true;
    }
  }

  if (arm === 'audit') {
    let fcDelta = r.frameCountDelta;
    if (!isFiniteNumber(fcDelta) && isFiniteNumber(r.frameCountStart) && isFiniteNumber(r.frameCountEnd)) {
      fcDelta = r.frameCountEnd - r.frameCountStart;
    } else if (isFiniteNumber(r.frameCountStart) && isFiniteNumber(r.frameCountEnd)) {
      const computed = r.frameCountEnd - r.frameCountStart;
      if (computed !== fcDelta) fcDelta = null;
    }
    const frameProgress = isFiniteNumber(fcDelta) && fcDelta > 0;
    pushCheck(checks, reasons, 'audit-frame-progress', !policy.requireAuditFrameProgress || frameProgress, `frameCountDelta=${String(fcDelta)}`);
    const auditDiagOk = r.auditErrorCount === undefined || r.auditErrorCount === null || r.auditErrorCount === 0;
    pushCheck(checks, reasons, 'audit-diagnostics-clean', auditDiagOk && r.auditAdapterReady !== false, `auditErrorCount=${String(r.auditErrorCount)}`);
  }

  const recomputedOk = reasons.length === 0;
  let effectiveOk = recomputedOk;
  if (Object.prototype.hasOwnProperty.call(r, 'gateOk') && r.gateOk !== true) {
    effectiveOk = false;
    reasons.push('self-reported-gateOk-not-true');
  }
  if (r.windowValid === true) {
    effectiveOk = false;
    reasons.push('windowValid-cannot-be-true-in-development-slot');
  }

  return {
    ok: effectiveOk,
    recomputedOk,
    arm,
    windowValid: false,
    windowValidReasons: WINDOW_VALID_REASONS.slice(),
    checks,
    reasons,
  };
}

export function evaluateScenarioGate(scenarioInput, policyOverrides) {
  const policy = resolvePolicy(policyOverrides);
  const s = scenarioInput && typeof scenarioInput === 'object' && !Array.isArray(scenarioInput) ? scenarioInput : {};
  const id = typeof s.id === 'string' && s.id ? s.id : (typeof s.scenario === 'string' ? s.scenario : null);
  const runs = Array.isArray(s.runs) ? s.runs : [];
  const origRuns = runs.filter((r) => r && r.arm === 'orig');
  const auditRuns = runs.filter((r) => r && r.arm === 'audit');

  const origResults = origRuns.map((r) => evaluateArmGate(r, 'orig', policy));
  const auditResults = auditRuns.map((r) => evaluateArmGate(r, 'audit', policy));

  const minRuns = policy.minRunsPerArm;
  const origGateOk = origRuns.length >= minRuns && origResults.every((x) => x.ok === true);
  const auditGateOk = auditRuns.length >= minRuns && auditResults.every((x) => x.ok === true);

  const origSummary = summarizeArmForComparison('orig', origRuns);
  const auditSummary = summarizeArmForComparison('audit', auditRuns);

  const comp = {};
  for (const key of COMPARISON_METRICS) {
    const a = origSummary[key] ? origSummary[key].median : null;
    const b = auditSummary[key] ? auditSummary[key].median : null;
    comp[key] = {
      origMedian: isFiniteNumber(a) ? a : null,
      auditMedian: isFiniteNumber(b) ? b : null,
      ratioBA: computeRatioBA(a, b),
      deltaBMinusA: isFiniteNumber(a) && isFiniteNumber(b) ? b - a : null,
    };
  }

  let scenarioOk = origGateOk && auditGateOk;
  if (Object.prototype.hasOwnProperty.call(s, 'gateOk') && s.gateOk !== true) scenarioOk = false;
  if (s.windowValid === true) scenarioOk = false;

  return {
    id,
    windowValid: false,
    windowValidReasons: WINDOW_VALID_REASONS.slice(),
    origGateOk,
    auditGateOk,
    gateOk: scenarioOk,
    orig: origSummary,
    audit: auditSummary,
    comparison: comp,
    comparisonKeys: COMPARISON_METRICS.slice(),
    runs: [...origResults, ...auditResults].map((res, idx) => ({
      runIdx: idx < origResults.length ? origRuns[idx] && origRuns[idx].runIdx : auditRuns[idx - origResults.length] && auditRuns[idx - origResults.length].runIdx,
      arm: res.arm,
      ok: res.ok,
      recomputedOk: res.recomputedOk,
      reasons: res.reasons,
    })),
    runDetails: runs.map((r, idx) => {
      const verdict = r && r.arm === 'audit' ? auditResults[auditRuns.indexOf(r)] : origResults[origRuns.indexOf(r)];
      return {
        arm: r ? r.arm : null,
        runIdx: r ? r.runIdx : null,
        orderLabel: r && r.orderLabel ? r.orderLabel : null,
        verdict: verdict || null,
      };
    }),
  };
}

function summarizeArmForComparison(arm, runs) {
  const metric = (key, fromMetrics = true) => {
    const vals = [];
    for (const r of runs) {
      if (!r) continue;
      const src = fromMetrics ? (r.metrics || {}) : r;
      const v = src[key];
      if (isFiniteNumber(v)) vals.push(v);
    }
    const med = vals.length > 0 ? median(vals) : null;
    return {
      median: med,
      min: vals.length > 0 ? Math.min(...vals) : null,
      max: vals.length > 0 ? Math.max(...vals) : null,
      measuredCount: vals.length,
      totalCount: runs.length,
    };
  };
  return {
    arm,
    runCount: runs.length,
    taskBusyRatio: metric('taskBusyRatio'),
    scriptRatio: metric('scriptRatio'),
    layoutRatio: metric('layoutRatio'),
    recalcStyleRatio: metric('recalcStyleRatio'),
    rafFps: metric('rafFps'),
    rafJsP50: metric('rafJsP50'),
    rafJsP95: metric('rafJsP95'),
    longTaskCount: metric('longTaskCount'),
    inputToVisualMs: metric('inputToVisualMs', false),
    nonBlankRatio: metric('nonBlankRatio', false),
    tokenMatchRatio: {
      median: median(runs.map((r) => r && r.probe ? r.probe.tokenMatchRatio : null).filter(isFiniteNumber)),
      measuredCount: runs.filter((r) => r && r.probe && isFiniteNumber(r.probe.tokenMatchRatio)).length,
      totalCount: runs.length,
    },
    lagTicks: {
      median: median(runs.map((r) => r && r.probe ? r.probe.lagTicks : null).filter(isFiniteNumber)),
      measuredCount: runs.filter((r) => r && r.probe && isFiniteNumber(r.probe.lagTicks)).length,
      totalCount: runs.length,
    },
  };
}

export function evaluateStressReport(report, policyOverrides) {
  const policy = resolvePolicy(policyOverrides);
  const input = report && typeof report === 'object' && !Array.isArray(report) ? report : null;
  const topReasons = [];
  if (!input) topReasons.push('report-not-object');
  if (input && input.windowValid === true) topReasons.push('report-windowValid-must-be-false');

  const scenarioInputs = input
    ? (Array.isArray(input.scenarios) ? input.scenarios : (Array.isArray(input.results) ? input.results : []))
    : [];
  if (scenarioInputs.length === 0) topReasons.push('scenarios-empty');

  const scenarios = scenarioInputs.map((s) => evaluateScenarioGate(s, policy));
  let ok = topReasons.length === 0 && scenarios.length > 0 && scenarios.every((s) => s.gateOk === true);
  if (input && Object.prototype.hasOwnProperty.call(input, 'ok') && input.ok !== true) {
    ok = false;
    topReasons.push('self-reported-report-ok-not-true');
  }

  return {
    schema: 'air-stress-core-gate/1',
    ok,
    windowValid: false,
    windowValidReasons: WINDOW_VALID_REASONS.slice(),
    formalGatePassed: false,
    formalGateNote: 'Development-slot reference window only; M1/M2/M3/L3/L4 formal gates are NOT evaluated or claimed.',
    policy,
    scenarioCount: scenarios.length,
    scenarios,
    reasons: topReasons,
  };
}

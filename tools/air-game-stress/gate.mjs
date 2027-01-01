/**
 * Pure equivalence gate for real-game battle/run stress arms (original vs audit).
 *
 * Fail-closed rules:
 *  - Both arms must have entered gameplay with real evidence, non-dead motion,
 *    non-blank frames, zero page errors, all core metrics measured and non-empty
 *    rendered HUD text.
 *  - Performance ratios (audit vs orig) are ONLY meaningful when both arms are
 *    equivalent; otherwise `meaningful:false` with an explicit reason.
 *  - Policy overrides may only TIGHTEN the defaults; loosening throws
 *    GatePolicyError (never silently accepted).
 *
 * No browser/fs access; pure functions only.
 */

export const GATE_SCHEMA = 'audit-game-stress-gate/1';

export const DEFAULT_POLICY = Object.freeze({
  minMotionRatio: 0.005,
  minNonBlankRatio: 0.02,
  maxPageErrors: 0,
});

export const MEANINGLESS_REASON = '双臂玩法状态不等价，性能比值无意义';

export class GatePolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GatePolicyError';
    this.code = 'GATE_POLICY_LOOSENED';
  }
}

const POLICY_KEYS = Object.freeze(Object.keys(DEFAULT_POLICY));

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Resolve policy: defaults + overrides. Overrides may only tighten:
 *  - min* thresholds must be >= default (higher = stricter)
 *  - max* thresholds must be <= default (lower = stricter)
 * Unknown keys or non-finite values throw GatePolicyError.
 */
export function resolvePolicy(overrides) {
  const policy = { ...DEFAULT_POLICY };
  if (overrides === undefined || overrides === null) return Object.freeze(policy);
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new GatePolicyError('policyOverrides must be a plain object');
  }
  for (const key of Object.keys(overrides)) {
    if (!POLICY_KEYS.includes(key)) {
      throw new GatePolicyError(`policyOverrides contains unknown key: ${key}`);
    }
    const value = overrides[key];
    if (!isFiniteNumber(value)) {
      throw new GatePolicyError(`policyOverrides.${key} must be a finite number, got ${String(value)}`);
    }
    const def = DEFAULT_POLICY[key];
    if (key.startsWith('min')) {
      if (value < def) {
        throw new GatePolicyError(`policyOverrides.${key}=${value} loosens default ${def} (min thresholds may only increase)`);
      }
    } else if (key.startsWith('max')) {
      if (value > def) {
        throw new GatePolicyError(`policyOverrides.${key}=${value} loosens default ${def} (max thresholds may only decrease)`);
      }
      if (!Number.isInteger(value) || value < 0) {
        throw new GatePolicyError(`policyOverrides.${key} must be a non-negative integer`);
      }
    }
    policy[key] = value;
  }
  return Object.freeze(policy);
}

function get(obj, path) {
  let cur = obj;
  for (const key of path) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * Metric paths that must be measured (finite number) for an arm to count as
 * having complete CPU/JS metrics. Each maps to a label used in `unmeasuredFields`.
 */
export const REQUIRED_METRIC_PATHS = Object.freeze([
  ['metrics', 'cpu', 'taskBusyRatio'],
  ['metrics', 'cpu', 'scriptRatio'],
  ['metrics', 'cpu', 'layoutRatio'],
  ['metrics', 'cpu', 'recalcStyleRatio'],
  ['metrics', 'raf', 'fps'],
  ['metrics', 'raf', 'callbackDurationP50Ms'],
  ['metrics', 'raf', 'callbackDurationP95Ms'],
  ['metrics', 'raf', 'callbackDurationP99Ms'],
  ['metrics', 'raf', 'intervalP50Ms'],
  ['metrics', 'raf', 'intervalP95Ms'],
  ['metrics', 'raf', 'intervalP99Ms'],
  ['metrics', 'dispatch', 'p50Ms'],
  ['metrics', 'dispatch', 'p95Ms'],
  ['metrics', 'dispatch', 'maxMs'],
  ['metrics', 'motionRatio'],
  ['metrics', 'nonBlankRatio'],
]);

function pathLabel(path) {
  return path.join('.');
}

/**
 * Evaluate a single arm's equivalence evidence. Fail-closed on any missing or
 * non-finite field; never treats absent data as 0.
 */
export function evaluateArmEquivalence(arm, policyOverrides) {
  const policy = resolvePolicy(policyOverrides);
  const reasons = [];
  const checks = {};

  if (!arm || typeof arm !== 'object' || Array.isArray(arm)) {
    return {
      ok: false,
      reasons: ['arm-report-missing-or-invalid'],
      checks,
      policy,
    };
  }

  // Self-reported vs recomputed are combined with AND: a self-report of false
  // (or a non-boolean) is a conflict and fails closed.
  const entered = arm.enteredGameplay;
  const enteredOk = entered === true;
  const selfReportedEntered = get(arm, ['selfReported', 'enteredGameplay']);
  const selfConflict = selfReportedEntered !== undefined && selfReportedEntered !== true;
  checks.enteredGameplay = enteredOk && !selfConflict;
  if (entered !== true) reasons.push(`enteredGameplay must be true, got ${JSON.stringify(entered)}`);
  if (selfReportedEntered === false) {
    reasons.push('selfReported.enteredGameplay=false (arm self-declares not entered)');
  } else if (selfConflict) {
    reasons.push(`selfReported.enteredGameplay=${JSON.stringify(selfReportedEntered)} is not boolean true`);
  }

  // Unmeasured fields declared by the runner must be empty.
  const unmeasured = get(arm, ['metrics', 'unmeasuredFields']);
  const unmeasuredOk = Array.isArray(unmeasured) && unmeasured.length === 0;
  checks.unmeasuredFieldsEmpty = unmeasuredOk;
  if (!Array.isArray(unmeasured)) {
    reasons.push('metrics.unmeasuredFields missing (must be an array)');
  } else if (unmeasured.length > 0) {
    reasons.push(`metrics.unmeasuredFields not empty: ${unmeasured.join(',')}`);
  }

  // Every required metric must be a finite number.
  let allMetricsMeasured = true;
  for (const path of REQUIRED_METRIC_PATHS) {
    const label = pathLabel(path);
    const value = get(arm, path);
    if (!isFiniteNumber(value)) {
      allMetricsMeasured = false;
      reasons.push(`metric missing or non-finite: ${label}=${JSON.stringify(value)}`);
    }
  }
  checks.allCoreMetricsMeasured = allMetricsMeasured;

  // Motion (dead-frame guard) and non-blank guard.
  const motion = get(arm, ['metrics', 'motionRatio']);
  const motionOk = isFiniteNumber(motion) && motion >= policy.minMotionRatio;
  checks.motionRatioOk = motionOk;
  if (!motionOk) {
    reasons.push(`metrics.motionRatio=${JSON.stringify(motion)} < minMotionRatio=${policy.minMotionRatio}`);
  }

  const nonBlank = get(arm, ['metrics', 'nonBlankRatio']);
  const nonBlankOk = isFiniteNumber(nonBlank) && nonBlank >= policy.minNonBlankRatio;
  checks.nonBlankRatioOk = nonBlankOk;
  if (!nonBlankOk) {
    reasons.push(`metrics.nonBlankRatio=${JSON.stringify(nonBlank)} < minNonBlankRatio=${policy.minNonBlankRatio}`);
  }

  // Page errors channel: must be a measured array; length <= maxPageErrors.
  const pageErrors = get(arm, ['metrics', 'pageErrors']);
  let pageErrorsOk = false;
  if (!Array.isArray(pageErrors)) {
    reasons.push('metrics.pageErrors missing (must be an array; absence is not zero)');
  } else if (pageErrors.length > policy.maxPageErrors) {
    reasons.push(`metrics.pageErrors has ${pageErrors.length} entries (> maxPageErrors=${policy.maxPageErrors})`);
  } else {
    pageErrorsOk = true;
  }
  checks.pageErrorsOk = pageErrorsOk;

  // Rendered HUD/game text must be non-empty (an all-blank-text canvas fails).
  const renderedText = get(arm, ['metrics', 'renderedText']);
  const renderedTextOk = typeof renderedText === 'string' && renderedText.trim().length > 0;
  checks.renderedTextNonEmpty = renderedTextOk;
  if (!renderedTextOk) {
    reasons.push('metrics.renderedText is empty (no game HUD/gameplay text rendered)');
  }

  return {
    ok: reasons.length === 0,
    reasons,
    checks,
    policy,
  };
}

function ratio(a, b) {
  if (!isFiniteNumber(a) || !isFiniteNumber(b) || b === 0) return null;
  return a / b;
}

function buildPerformanceComparison(orig, audit) {
  const o = orig && orig.metrics ? orig.metrics : {};
  const a = audit && audit.metrics ? audit.metrics : {};
  return {
    fps: {
      orig: get(o, ['raf', 'fps']) ?? null,
      audit: get(a, ['raf', 'fps']) ?? null,
      ratioAuditOverOrig: ratio(get(a, ['raf', 'fps']), get(o, ['raf', 'fps'])),
    },
    taskBusyRatio: {
      orig: get(o, ['cpu', 'taskBusyRatio']) ?? null,
      audit: get(a, ['cpu', 'taskBusyRatio']) ?? null,
    },
    scriptRatio: {
      orig: get(o, ['cpu', 'scriptRatio']) ?? null,
      audit: get(a, ['cpu', 'scriptRatio']) ?? null,
    },
    rafCallbackP95Ms: {
      orig: get(o, ['raf', 'callbackDurationP95Ms']) ?? null,
      audit: get(a, ['raf', 'callbackDurationP95Ms']) ?? null,
    },
    dispatchLagP95Ms: {
      orig: get(o, ['dispatch', 'p95Ms']) ?? null,
      audit: get(a, ['dispatch', 'p95Ms']) ?? null,
    },
  };
}

/**
 * Evaluate the two-arm equivalence gate.
 *
 * @param {{ orig?: object, audit?: object }} arms
 * @param {{ policyOverrides?: object }} [options]
 */
export function evaluateGate(arms, options = {}) {
  const policy = resolvePolicy(options.policyOverrides);
  const orig = arms && typeof arms === 'object' ? arms.orig : undefined;
  const audit = arms && typeof arms === 'object' ? arms.audit : undefined;

  const origEval = evaluateArmEquivalence(orig, policy);
  const auditEval = evaluateArmEquivalence(audit, policy);

  const gateOk = origEval.ok === true && auditEval.ok === true;
  const meaningful = gateOk;
  const meaningfulReason = meaningful ? null : MEANINGLESS_REASON;

  return {
    schema: GATE_SCHEMA,
    gateOk,
    equivalenceOk: gateOk,
    meaningful,
    meaningfulReason,
    policy,
    perArm: {
      orig: { ok: origEval.ok, reasons: origEval.reasons, checks: origEval.checks },
      audit: { ok: auditEval.ok, reasons: auditEval.reasons, checks: auditEval.checks },
    },
    performanceComparison: meaningful ? buildPerformanceComparison(orig, audit) : null,
  };
}

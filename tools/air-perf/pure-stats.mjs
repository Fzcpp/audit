/**
 * Pure statistics and window-validity functions. Zero I/O, zero side effects.
 *
 * percentile uses linear interpolation on the sorted copy:
 *   rank = (p / 100) * (n - 1), value = sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo).
 * Missing/non-array/empty input, out-of-range p, or any non-finite element returns null
 * (fail-closed; never fabricates 0).
 */

import { isHardwareGpuRenderer } from './gpu-check.mjs';

export const DEFAULT_CPU_DRIFT_TOLERANCE = 0.15;

// M16: per-phase timing fields recorded on a final-form perf round. `frameMs`
// is the steady-state frame CPU span; `layoutMs`/`planMs`/`glUploadMs`/
// `drawMs`/`backdropMs` are phase spans inside it; `wallToSettled` is the
// runner navigation->screenshot wall span (kept distinct from frameMs).
export const PHASE_TIMING_FIELDS = Object.freeze([
  'frameMs',
  'layoutMs',
  'planMs',
  'buildMs',
  'glUploadMs',
  'drawMs',
  'backdropMs',
  'wallToSettled',
]);

function finiteNonNegMs(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * M16: shape one round's phase timings (or a raw lastFrame-shaped object).
 * A phase value survives only as a finite >= 0 number; `glUploadMs` aliases
 * `uploadMs`. Unmeasured phases stay null with `measured: false` -- never a
 * fabricated 0. Shares are null unless both sides are measured and the
 * frame denominator is > 0. Pure; never gates.
 */
export function shapePhaseTimings(input) {
  const src = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const frameMs = finiteNonNegMs(src.frameMs);
  const glUploadMs = finiteNonNegMs(src.glUploadMs) ?? finiteNonNegMs(src.uploadMs);
  const share = (v) => {
    const n = finiteNonNegMs(v);
    if (n === null || frameMs === null || frameMs <= 0) return null;
    const pct = (n / frameMs) * 100;
    return Number.isFinite(pct) ? pct : null;
  };
  const phaseOf = (v) => {
    const ms = finiteNonNegMs(v);
    return { ms, measured: ms !== null };
  };
  return {
    frameMs: phaseOf(src.frameMs),
    layoutMs: phaseOf(src.layoutMs),
    planMs: phaseOf(src.planMs),
    buildMs: phaseOf(src.buildMs),
    glUploadMs: phaseOf(glUploadMs),
    drawMs: phaseOf(src.drawMs),
    backdropMs: phaseOf(src.backdropMs),
    wallToSettled: phaseOf(src.wallToSettled),
    layoutRan: typeof src.layoutRan === 'boolean' ? src.layoutRan : null,
    sharesOfFramePct: {
      layout: share(src.layoutMs),
      plan: share(src.planMs),
      glUpload: share(glUploadMs),
      draw: share(src.drawMs),
      backdrop: share(src.backdropMs),
    },
  };
}

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100) return null;
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  }
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export function summarizeSamples(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { n: 0, count: 0, min: null, max: null, mean: null, p50: null, p95: null, p99: null };
  }
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return {
        n: values.length,
        count: values.length,
        min: null,
        max: null,
        mean: null,
        p50: null,
        p95: null,
        p99: null,
      };
    }
  }
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  return {
    n: values.length,
    count: values.length,
    min,
    max,
    mean: sum / values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
  };
}

export function computeSlope(xs, ys) {
  if (!Array.isArray(xs) || !Array.isArray(ys)) return null;
  const n = xs.length;
  if (n < 2 || ys.length !== n) return null;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    if (typeof xs[i] !== 'number' || !Number.isFinite(xs[i])) return null;
    if (typeof ys[i] !== 'number' || !Number.isFinite(ys[i])) return null;
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    num += dx * (ys[i] - my);
    den += dx * dx;
  }
  if (den === 0 || !Number.isFinite(num)) return null;
  const slope = num / den;
  return Number.isFinite(slope) ? slope : null;
}

export function computeCpuRatio(postMsPerIter, preMsPerIter) {
  if (typeof preMsPerIter !== 'number' || !Number.isFinite(preMsPerIter) || preMsPerIter <= 0) return null;
  if (typeof postMsPerIter !== 'number' || !Number.isFinite(postMsPerIter) || postMsPerIter < 0) return null;
  const ratio = postMsPerIter / preMsPerIter;
  return Number.isFinite(ratio) ? ratio : null;
}

export function computeCpuDrift(preMs, postMs) {
  const ratio = computeCpuRatio(postMs, preMs);
  if (ratio === null) return null;
  if (postMs === 0) return 1;
  const drift = Math.abs(postMs - preMs) / preMs;
  return Number.isFinite(drift) ? drift : null;
}

function isFinitePositive(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * Window validity protocol (all conditions must hold, missing/wrong-typed fields fail closed).
 */
/**
 * M16: ABBA pairing plan. Pure; builds the order only -- executing the plan
 * and reducing the collected runs is M30's abba-runner.mjs. With `pairs`
 * pairs (default 1) the arm order is A B B A repeated per pair, e.g.
 * pairs=2 -> A B B A A B B A. Invalid arm labels or pair counts fail closed
 * with an empty order plus a reason -- never a silently truncated plan. The
 * CLI records this plan in the report only; no arm is run automatically and
 * abbaComparison stays null from the CLI (see run-air-perf.mjs).
 */
export function buildAbbaOrder(arms, pairs = 1) {
  const reasons = [];
  if (!Array.isArray(arms) || arms.length !== 2
    || typeof arms[0] !== 'string' || arms[0].length === 0
    || typeof arms[1] !== 'string' || arms[1].length === 0) {
    reasons.push('arms must be an array of exactly two non-empty arm labels');
  }
  if (!Number.isInteger(pairs) || pairs < 1 || pairs > ABBA_PAIRS_CAP) {
    reasons.push('pairs must be an integer in [1, 1000]');
  }
  if (reasons.length > 0) return { order: [], pairs: null, valid: false, reasons };
  const [a, b] = arms;
  const block = [a, b, b, a];
  const order = [];
  for (let i = 0; i < pairs; i += 1) order.push(...block);
  return { order, pairs, valid: true, reasons };
}

export const ABBA_PAIRS_CAP = 1000;

/**
 * M16: reduce ABBA-paired per-phase samples to an A-versus-B comparison.
 * `runs` is an array of `{ arm, timings }` (timings = raw lastFrame-shaped
 * phase ms values). Each phase is summarized per arm with `summarizeSamples`
 * (median p50/p95); a phase with no measured sample on an arm stays null.
 * `windowValid` is only ever true when the caller supplies
 * `windowValid: true` AND both arms have >= `minPairs` paired rounds; a
 * missing/false window claim downgrades the comparison to reference-only
 * (measured numbers are kept, the claim is not fabricated).
 * Fails closed unless exactly two distinct arm labels are present: with
 * != 2 arms `valid` is false, `windowValid`/`hasEnoughPairs` are false, and
 * `phases` is an empty object -- extra arms are never silently carried as
 * reference-only columns that could still claim windowValid.
 */
export function summarizeAbbaComparison(runs, options = {}) {
  const opts = options !== null && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const list = Array.isArray(runs) ? runs : [];
  const minPairs = Number.isInteger(opts.minPairs) && opts.minPairs >= 1 ? opts.minPairs : 1;
  const arms = [];
  const byArm = new Map();
  for (const run of list) {
    if (!run || typeof run !== 'object' || typeof run.arm !== 'string' || run.arm.length === 0) continue;
    if (!byArm.has(run.arm)) {
      byArm.set(run.arm, []);
      arms.push(run.arm);
    }
    byArm.get(run.arm).push(run);
  }
  if (arms.length !== 2) {
    return {
      arms,
      aArm: arms[0] ?? null,
      bArm: arms[1] ?? null,
      aRounds: arms[0] !== undefined ? byArm.get(arms[0]).length : 0,
      bRounds: arms[1] !== undefined ? byArm.get(arms[1]).length : 0,
      pairedRounds: 0,
      minPairs,
      hasEnoughPairs: false,
      windowValid: false,
      valid: false,
      formalGate: false,
      phases: {},
      reasons: [
        `ABBA comparison needs exactly two distinct arm labels (got ${arms.length}); comparison not made`,
      ],
    };
  }
  const phases = {};
  for (const field of PHASE_TIMING_FIELDS) {
    const perArm = {};
    for (const arm of arms) {
      const values = byArm.get(arm)
        .map((run) => {
          const t = run.timings && typeof run.timings === 'object' ? run.timings : {};
          return (field === 'glUploadMs' ? finiteNonNegMs(t.glUploadMs) ?? finiteNonNegMs(t.uploadMs) : finiteNonNegMs(t[field]));
        })
        .filter((v) => v !== null);
      perArm[arm] = summarizeSamples(values);
    }
    phases[field] = perArm;
  }
  const aArm = arms[0];
  const bArm = arms[1];
  const aRounds = byArm.get(aArm).length;
  const bRounds = byArm.get(bArm).length;
  const pairedRounds = Math.min(aRounds, bRounds);
  const hasEnoughPairs = pairedRounds >= minPairs;
  const windowValid = opts.windowValid === true && hasEnoughPairs;
  const reasons = [];
  if (opts.windowValid !== true) reasons.push('reference-only: caller windowValid is not true (clean-window claim not made)');
  else if (!hasEnoughPairs) reasons.push(`paired rounds ${pairedRounds} below minPairs ${minPairs}`);
  return {
    arms,
    aArm,
    bArm,
    aRounds,
    bRounds,
    pairedRounds,
    minPairs,
    hasEnoughPairs,
    windowValid,
    valid: true,
    formalGate: false,
    phases,
    reasons,
  };
}

export function evaluateWindowValidity(input) {
  const src = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const reasons = [];
  const metrics = {};

  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    reasons.push('input must be a plain object describing the performance window');
  }

  metrics.chromeLockHeld = src.chromeLockHeld === true;
  if (src.chromeLockHeld !== true) {
    reasons.push('chromeLockHeld must be true (exclusive chrome.lock not held throughout)');
  }

  metrics.measurementCompleted = src.measurementCompleted === true;
  if (src.measurementCompleted !== true) {
    reasons.push('measurementCompleted must be true');
  }

  const preOk = isFinitePositive(src.preCpuMs);
  const postOk = isFinitePositive(src.postCpuMs);
  metrics.preCpuMs = preOk ? src.preCpuMs : null;
  metrics.postCpuMs = postOk ? src.postCpuMs : null;
  if (!preOk) reasons.push('preCpuMs must be a finite positive number (missing or invalid)');
  if (!postOk) reasons.push('postCpuMs must be a finite positive number (missing, zero or invalid)');

  let tolerance = DEFAULT_CPU_DRIFT_TOLERANCE;
  if (src.cpuDriftTolerance !== undefined) {
    if (typeof src.cpuDriftTolerance === 'number' && Number.isFinite(src.cpuDriftTolerance) && src.cpuDriftTolerance >= 0) {
      tolerance = src.cpuDriftTolerance;
    } else {
      reasons.push('cpuDriftTolerance must be a finite non-negative number');
      tolerance = null;
    }
  }
  metrics.cpuDriftTolerance = tolerance;
  metrics.cpuDrift = preOk && postOk && tolerance !== null ? computeCpuDrift(src.preCpuMs, src.postCpuMs) : null;
  metrics.cpuRatio = preOk && postOk ? computeCpuRatio(src.postCpuMs, src.preCpuMs) : null;
  if (preOk && postOk && tolerance !== null) {
    if (!(metrics.cpuDrift <= tolerance)) {
      reasons.push(`CPU calibration drift ${metrics.cpuDrift} exceeds cpuDriftTolerance ${tolerance}`);
    }
  }

  metrics.competingSlotsBefore = typeof src.competingSlotsBefore === 'number' && Number.isInteger(src.competingSlotsBefore)
    ? src.competingSlotsBefore : null;
  if (src.competingSlotsBefore !== 0) {
    reasons.push(
      typeof src.competingSlotsBefore === 'number'
        ? `competingSlotsBefore must be 0 (competing slots present: ${src.competingSlotsBefore})`
        : 'competingSlotsBefore is missing or invalid (expected 0 competing slots)',
    );
  }

  metrics.competingSlotsAfter = typeof src.competingSlotsAfter === 'number' && Number.isInteger(src.competingSlotsAfter)
    ? src.competingSlotsAfter : null;
  if (src.competingSlotsAfter !== 0) {
    reasons.push(
      typeof src.competingSlotsAfter === 'number'
        ? `competingSlotsAfter must be 0 (competing slots present: ${src.competingSlotsAfter})`
        : 'competingSlotsAfter is missing or invalid (expected 0 competing slots)',
    );
  }

  const reqHw = src.requireHardwareGpu === undefined ? true : src.requireHardwareGpu;
  metrics.requireHardwareGpu = typeof reqHw === 'boolean' ? reqHw : null;
  metrics.gpuRenderer = typeof src.gpuRenderer === 'string' ? src.gpuRenderer : null;
  metrics.isHardwareGpu = isHardwareGpuRenderer(metrics.gpuRenderer);
  if (typeof reqHw !== 'boolean') {
    reasons.push('requireHardwareGpu must be a boolean when provided');
  } else if (reqHw && !metrics.isHardwareGpu) {
    reasons.push(`gpuRenderer must be a non-empty hardware GPU renderer (no software/SwiftShader): actual=${JSON.stringify(src.gpuRenderer ?? null)}`);
  }

  metrics.bootErrorCount = Array.isArray(src.bootErrors) ? src.bootErrors.length : null;
  if (!Array.isArray(src.bootErrors)) {
    reasons.push('bootErrors is missing or not an array');
  } else if (src.bootErrors.length !== 0) {
    reasons.push(`bootErrors must be empty (count=${src.bootErrors.length})`);
  }

  metrics.pageErrorCount = Array.isArray(src.pageErrors) ? src.pageErrors.length : null;
  if (!Array.isArray(src.pageErrors)) {
    reasons.push('pageErrors is missing or not an array');
  } else if (src.pageErrors.length !== 0) {
    reasons.push(`pageErrors must be empty (count=${src.pageErrors.length})`);
  }

  if (src.prePageCpuMs !== undefined || src.postPageCpuMs !== undefined) {
    const pOk = isFinitePositive(src.prePageCpuMs);
    const qOk = isFinitePositive(src.postPageCpuMs);
    metrics.prePageCpuMs = pOk ? src.prePageCpuMs : null;
    metrics.postPageCpuMs = qOk ? src.postPageCpuMs : null;
    metrics.pageCpuDrift = pOk && qOk && tolerance !== null ? computeCpuDrift(src.prePageCpuMs, src.postPageCpuMs) : null;
    if (!pOk || !qOk) {
      reasons.push('prePageCpuMs and postPageCpuMs must both be finite positive numbers when page calibration is provided');
    } else if (tolerance !== null && !(metrics.pageCpuDrift <= tolerance)) {
      reasons.push(`page CPU calibration drift ${metrics.pageCpuDrift} exceeds tolerance ${tolerance}`);
    }
  }

  return { windowValid: reasons.length === 0, reasons, metrics };
}

/**
 * Pure evaluators over the __audit diagnostics snapshot.
 * Wraps the frozen contract validator and adds gate-level rules:
 * renderedRuns non-empty, lastFrame timing fields either finite >= 0 or
 * explicit null, timing fields likewise, occluded ban stays fail-closed.
 */
import {
  validateDiagnosticsSnapshot,
  LAST_FRAME_TIMING_FIELDS,
  LAST_FRAME_REQUIRED_FIELDS,
  TIMING_REQUIRED_FIELDS,
  DIAGNOSTIC_REQUIRED_FIELDS,
} from '../../src/air-contracts/diagnostics-contract.mjs';

export { validateDiagnosticsSnapshot };

function isPlainObjectLike(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNullableNonNegNumber(v) {
  return v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
}

export function checkDiagnosticsSnapshot(snapshot, options = {}) {
  const errors = [];
  const base = validateDiagnosticsSnapshot(snapshot);
  for (const e of base.errors) errors.push(e);

  const requireRenderedRuns = options.requireRenderedRuns !== false;
  if (!isPlainObjectLike(snapshot)) {
    return { ok: false, errors, pass: false, reasons: errors };
  }

  if (!Array.isArray(snapshot.renderedRuns)) {
    if (requireRenderedRuns) errors.push('renderedRuns must be present and an array (non-empty required by gate)');
  } else if (requireRenderedRuns && snapshot.renderedRuns.length === 0) {
    errors.push('renderedRuns must be non-empty (gate requires at least one rendered run)');
  }

  if (Array.isArray(snapshot.renderedRuns)) {
    for (let i = 0; i < snapshot.renderedRuns.length; i++) {
      const run = snapshot.renderedRuns[i];
      if (isPlainObjectLike(run) && 'occluded' in run) {
        const already = errors.some((e) => e.includes(`renderedRuns[${i}]`) && e.includes('occluded'));
        if (!already) {
          errors.push(`renderedRuns[${i}] must not carry self-reported 'occluded' (gates compute occlusion independently)`);
        }
      }
    }
  }

  if (isPlainObjectLike(snapshot.lastFrame)) {
    for (const key of LAST_FRAME_REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(snapshot.lastFrame, key)) {
        errors.push(`lastFrame.${key} must be present (explicit null when unsampled, never omitted)`);
      } else if (snapshot.lastFrame[key] === undefined) {
        errors.push(`lastFrame.${key} must be explicit null or a value, never undefined`);
      }
    }
    for (const key of LAST_FRAME_TIMING_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(snapshot.lastFrame, key) && !isNullableNonNegNumber(snapshot.lastFrame[key])) {
        errors.push(`lastFrame.${key} must be null or a finite number >= 0 (undefined is forbidden)`);
      }
    }
  }

  if (isPlainObjectLike(snapshot.timing)) {
    for (const key of TIMING_REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(snapshot.timing, key)) {
        errors.push(`timing.${key} must be present (explicit null when unmeasured)`);
      } else if (!isNullableNonNegNumber(snapshot.timing[key])) {
        errors.push(`timing.${key} must be null or a finite number >= 0`);
      }
    }
  }

  const deduped = [...new Set(errors)];
  return { ok: deduped.length === 0, pass: deduped.length === 0, errors: deduped, reasons: deduped };
}

export function assertDiagnosticsSnapshot(snapshot, options = {}) {
  const result = checkDiagnosticsSnapshot(snapshot, options);
  if (!result.ok) {
    throw new Error(`diagnostics snapshot check failed:\n- ${result.errors.join('\n- ')}`);
  }
  return result;
}

export function summarizeFrame(snapshot) {
  if (!isPlainObjectLike(snapshot)) {
    return {
      ok: false,
      engine: null,
      ready: null,
      frameCount: null,
      renderedRunCount: 0,
      textRunCount: 0,
      boxRunCount: 0,
      imageRunCount: 0,
      drawnBoxes: null,
      drawnTextRuns: null,
      drawnGlyphs: null,
      drawCalls: null,
      lastFrame: null,
      timing: null,
      completeness: 0,
    };
  }
  const runs = Array.isArray(snapshot.renderedRuns) ? snapshot.renderedRuns : [];
  let textRunCount = 0;
  let boxRunCount = 0;
  let imageRunCount = 0;
  for (const run of runs) {
    if (!isPlainObjectLike(run)) continue;
    if (run.kind === 'text') textRunCount += 1;
    else if (run.kind === 'box') boxRunCount += 1;
    else if (run.kind === 'image') imageRunCount += 1;
  }
  const present = DIAGNOSTIC_REQUIRED_FIELDS.filter(
    (key) => Object.prototype.hasOwnProperty.call(snapshot, key) && snapshot[key] !== undefined,
  ).length;
  const lastFrame = isPlainObjectLike(snapshot.lastFrame) ? { ...snapshot.lastFrame } : null;
  const timing = isPlainObjectLike(snapshot.timing) ? { ...snapshot.timing } : null;
  return {
    ok: validateDiagnosticsSnapshot(snapshot).ok,
    engine: snapshot.engine ?? null,
    ready: snapshot.ready ?? null,
    frameCount: snapshot.frameCount ?? null,
    renderedRunCount: runs.length,
    textRunCount,
    boxRunCount,
    imageRunCount,
    drawnBoxes: snapshot.drawnBoxes ?? null,
    drawnTextRuns: snapshot.drawnTextRuns ?? null,
    drawnGlyphs: snapshot.drawnGlyphs ?? null,
    drawCalls: snapshot.drawCalls ?? null,
    lastFrame,
    timing,
    completeness: DIAGNOSTIC_REQUIRED_FIELDS.length === 0 ? 0 : present / DIAGNOSTIC_REQUIRED_FIELDS.length,
  };
}

export function evaluateDiagnosticsGate(snapshot, options = {}) {
  const result = checkDiagnosticsSnapshot(snapshot, options);
  const summary = summarizeFrame(snapshot);
  const reasons = [...result.errors];
  if (options.requireReady && snapshot && snapshot.ready !== true) {
    reasons.push('ready must be true for this gate');
  }
  if (options.minFrameCount !== undefined) {
    const min = options.minFrameCount;
    if (!Number.isInteger(min) || min < 0) {
      reasons.push('minFrameCount option must be an integer >= 0');
    } else if (!isPlainObjectLike(snapshot) || !(snapshot.frameCount >= min)) {
      reasons.push(`frameCount ${snapshot ? snapshot.frameCount : 'missing'} is below required minimum ${min}`);
    }
  }
  return { pass: reasons.length === 0, reasons, summary };
}

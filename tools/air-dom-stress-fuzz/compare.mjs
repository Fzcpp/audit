/**
 * DOMP0FUZZ differential comparator + deterministic failing-sequence shrinker (pure JS).
 *
 * `compareSnapshots(origResult, auditResult, options)` compares two batch results produced by
 * the fixture page script (`__fuzzRunBatches`) on the original Chrome document arm and the
 * audit VirtualDocument arm. It is fail-closed: missing sides, mismatched batch counts,
 * execution errors, non-finite rect components and style/property diffs never pass.
 *
 * `shrinkFailingSequence(steps, predicate, { maxEvals })` is a pure synchronous deterministic
 * delta-debugging reducer: it returns `{ minimizedSteps, evalsUsed, verified, note }` where
 * `minimizedSteps` is a subsequence of `steps` and `predicate(minimizedSteps) === true`
 * whenever any verified subsequence was found within the evaluation budget.
 */

export const DEFAULT_BOX_TOLERANCE_PX = 0.5;
export const DEFAULT_MAX_SAMPLE = 150;

export const COMPARE_ERROR = Object.freeze({
  INVALID_RESULT: 'COMPARE_INVALID_RESULT',
  EMPTY_BATCHES: 'COMPARE_EMPTY_BATCHES',
  BATCH_COUNT_MISMATCH: 'COMPARE_BATCH_COUNT_MISMATCH',
});

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Normalize a computed-style value for comparison: trim + lowercase + collapse whitespace. */
export function normalizeStyleValue(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Normalize a rect component: finite number -> number, anything else -> null. */
export function normalizeRectComponent(v) {
  if (isFiniteNumber(v)) return v === 0 ? 0 : v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n === 0 ? 0 : n;
  }
  return null;
}

function batchElements(snap) {
  return snap && Array.isArray(snap.elements) ? snap.elements : [];
}

function compareBatch(batchIndex, origSnap, auditSnap, opts, report) {
  const origEls = batchElements(origSnap);
  const auditEls = batchElements(auditSnap);
  const origById = new Map();
  const auditById = new Map();
  for (const el of origEls) if (el && typeof el.id === 'string') origById.set(el.id, el);
  for (const el of auditEls) if (el && typeof el.id === 'string') auditById.set(el.id, el);

  const origOrder = origSnap && Array.isArray(origSnap.domOrderIds) ? origSnap.domOrderIds : [];
  const auditOrder = auditSnap && Array.isArray(auditSnap.domOrderIds) ? auditSnap.domOrderIds : [];
  const orderEqual = origOrder.length === auditOrder.length && origOrder.every((id, i) => id === auditOrder[i]);

  const allIds = new Set([...origById.keys(), ...auditById.keys()]);
  const sortedIds = [...allIds].sort();

  for (const id of sortedIds) {
    const o = origById.get(id);
    const a = auditById.get(id);
    if (!o || !a) continue; // missing nodes accounted for by exact-set missingInOrig/missingInAudit
    if (o.parentFuzzId !== a.parentFuzzId) {
      report.add('structure-diff', {
        batch: batchIndex, id, field: 'parentFuzzId', orig: o.parentFuzzId, audit: a.parentFuzzId,
      });
    }
    if (o.tag !== a.tag) {
      report.add('structure-diff', {
        batch: batchIndex, id, field: 'tag', orig: o.tag, audit: a.tag,
      });
    }
    if (o.childElementCount !== a.childElementCount) {
      report.add('structure-diff', {
        batch: batchIndex, id, field: 'childElementCount', orig: o.childElementCount, audit: a.childElementCount,
      });
    }
    if (o.ownText !== a.ownText) {
      report.add('text-diff', {
        batch: batchIndex, id, field: 'ownText', orig: o.ownText, audit: a.ownText,
      });
    }
    compareRect(batchIndex, id, o, a, opts, report);
    compareStyle(batchIndex, id, o, a, report);
  }

  if (!orderEqual) {
    const max = Math.max(origOrder.length, auditOrder.length);
    for (let i = 0; i < max; i += 1) {
      if (origOrder[i] !== auditOrder[i]) {
        report.add('order-diff', {
          batch: batchIndex, index: i, orig: origOrder[i] === undefined ? null : origOrder[i],
          audit: auditOrder[i] === undefined ? null : auditOrder[i],
        });
        break;
      }
    }
  }

  compareEvents(batchIndex, origSnap, auditSnap, report);

  for (const [side, snap, key] of [
    ['orig', origSnap, 'skippedSteps'],
    ['audit', auditSnap, 'skippedSteps'],
  ]) {
    const s = snap && snap[key] !== undefined && snap[key] !== null ? snap[key] : null;
    if (s === null) {
      report.add('unmeasured', { batch: batchIndex, side, field: key, reason: 'missing-skippedSteps' });
    } else if (side === 'orig') {
      report.origSkippedPerBatch.push(s);
    } else {
      report.auditSkippedPerBatch.push(s);
    }
  }
}

function compareRect(batchIndex, id, o, a, opts, report) {
  const oRect = Array.isArray(o.rect) ? o.rect : null;
  const aRect = Array.isArray(a.rect) ? a.rect : null;
  if (!oRect || !aRect) {
    report.add('unmeasured', { batch: batchIndex, id, reason: 'missing-rect' });
    return;
  }
  const names = ['x', 'y', 'width', 'height'];
  let valid = true;
  for (let i = 0; i < 4; i += 1) {
    const ov = normalizeRectComponent(oRect[i]);
    const av = normalizeRectComponent(aRect[i]);
    if (ov === null || av === null || o.nonFiniteRect === true || a.nonFiniteRect === true) {
      report.add('unmeasured', {
        batch: batchIndex, id, component: names[i], orig: oRect[i], audit: aRect[i],
      });
      valid = false;
      continue;
    }
    const diff = Math.abs(ov - av);
    if (report.maxBoxDeltaPx === null || diff > report.maxBoxDeltaPx) report.maxBoxDeltaPx = diff;
    if (diff > opts.boxTolerancePx) {
      report.add('box-diff', {
        batch: batchIndex, id, component: names[i], orig: ov, audit: av, diff: Number(diff.toFixed(6)),
      });
    }
  }
  return valid;
}

function compareStyle(batchIndex, id, o, a, report) {
  const oStyle = isObject(o.style) ? o.style : null;
  const aStyle = isObject(a.style) ? a.style : null;
  if (!oStyle || !aStyle) {
    report.add('unmeasured', { batch: batchIndex, id, reason: 'missing-style' });
    return;
  }
  const keys = new Set([...Object.keys(oStyle), ...Object.keys(aStyle)]);
  for (const key of keys) {
    const ov = normalizeStyleValue(oStyle[key]);
    const av = normalizeStyleValue(aStyle[key]);
    if (ov !== av) {
      report.add('style-diff', { batch: batchIndex, id, key, orig: ov, audit: av });
    }
  }
}

function compareEvents(batchIndex, origSnap, auditSnap, report) {
  const oLog = origSnap && Array.isArray(origSnap.eventLog) ? origSnap.eventLog : null;
  const aLog = auditSnap && Array.isArray(auditSnap.eventLog) ? auditSnap.eventLog : null;
  if (!oLog || !aLog) {
    report.add('unmeasured', { batch: batchIndex, reason: 'missing-eventLog' });
    return;
  }
  const n = Math.max(oLog.length, aLog.length);
  for (let i = 0; i < n; i += 1) {
    if (oLog[i] !== aLog[i]) {
      report.add('event-diff', {
        batch: batchIndex,
        index: i,
        origEntry: oLog[i] === undefined ? null : oLog[i],
        auditEntry: aLog[i] === undefined ? null : aLog[i],
        origCount: oLog.length,
        auditCount: aLog.length,
        origContext: oLog.slice(Math.max(0, i - 3), Math.min(oLog.length, i + 4)),
        auditContext: aLog.slice(Math.max(0, i - 3), Math.min(aLog.length, i + 4)),
      });
      break;
    }
  }
}

function executionErrorsOf(result, side, report) {
  const errs = result && Array.isArray(result.errors) ? result.errors : null;
  if (!errs) {
    report.add('unmeasured', { side, reason: 'missing-errors-array' });
    return;
  }
  if (errs.length === 0) return;
  for (const e of errs) {
    report.executionErrors.push({ side, ...(isObject(e) ? e : { message: String(e) }) });
  }
  const first = errs[0];
  report.add('execution-error', {
    side,
    count: errs.length,
    first: isObject(first) ? first : { message: String(first) },
  });
}

/**
 * @param {object|null} origResult  `{ batches: [...], errors: [...], stepsExecuted }`
 * @param {object|null} auditResult same shape from the audit arm
 * @param {{ boxTolerancePx?: number, maxSample?: number }} [options]
 */
export function compareSnapshots(origResult, auditResult, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const boxTolerancePx = Number.isFinite(opts.boxTolerancePx) && opts.boxTolerancePx >= 0
    ? opts.boxTolerancePx
    : DEFAULT_BOX_TOLERANCE_PX;
  const maxSample = Number.isInteger(opts.maxSample) && opts.maxSample > 0 ? opts.maxSample : DEFAULT_MAX_SAMPLE;

  const mismatchesSample = [];
  const byType = {
    'structure-diff': 0,
    'text-diff': 0,
    'box-diff': 0,
    'style-diff': 0,
    'order-diff': 0,
    'event-diff': 0,
    'missing-node': 0,
    // sample kinds that also count toward mismatchTotal:
    'execution-error': 0,
    'style-key-count': 0,
    'structure-key-count': 0,
  };
  const report = {
    mismatchesSample,
    byType,
    executionErrors: [],
    unmeasured: [],
    missingInOrig: 0,
    missingInAudit: 0,
    origSkippedPerBatch: [],
    auditSkippedPerBatch: [],
    maxBoxDeltaPx: null,
    mismatchTotal: 0,
    unmeasuredTotal: 0,
    executionErrorsTotal: 0,
    add(kind, detail) {
      if (mismatchesSample.length < maxSample) mismatchesSample.push({ type: kind, ...detail });
      if (kind === 'unmeasured') {
        this.unmeasuredTotal += 1;
        this.unmeasured.push(detail);
        return;
      }
      if (kind === 'execution-error') {
        // execution errors tracked separately; also listed in sample
        return;
      }
      if (kind in byType) byType[kind] += 1;
      this.mismatchTotal += 1;
    },
  };

  if (!isObject(origResult) || !isObject(auditResult)) {
    const missingSide = !isObject(origResult) ? 'orig' : 'audit';
    if (!isObject(origResult) && !isObject(auditResult)) {
      // Both missing: report once per side.
      report.unmeasured.push({ reason: 'missing-result', side: 'orig' });
      report.unmeasured.push({ reason: 'missing-result', side: 'audit' });
      report.unmeasuredTotal += 2;
    } else {
      report.unmeasured.push({ reason: 'missing-result', side: missingSide });
      report.unmeasuredTotal += 1;
    }
    return finalizeCompare(report, boxTolerancePx);
  }

  const origBatches = Array.isArray(origResult.batches) ? origResult.batches : null;
  const auditBatches = Array.isArray(auditResult.batches) ? auditResult.batches : null;
  if (!origBatches || !auditBatches || origBatches.length === 0 || auditBatches.length === 0) {
    report.unmeasured.push({
      reason: 'empty-or-missing-batches',
      origBatches: origBatches ? origBatches.length : null,
      auditBatches: auditBatches ? auditBatches.length : null,
    });
    report.unmeasuredTotal += 1;
  } else if (origBatches.length !== auditBatches.length) {
    report.unmeasured.push({
      reason: 'batch-count-mismatch',
      origBatches: origBatches.length,
      auditBatches: auditBatches.length,
    });
    report.unmeasuredTotal += Math.abs(origBatches.length - auditBatches.length);
  }

  executionErrorsOf(origResult, 'orig', report);
  executionErrorsOf(auditResult, 'audit', report);
  report.executionErrorsTotal = report.executionErrors.length;

  // Recompute exact missing counters from batch element id sets.
  if (origBatches && auditBatches) {
    const n = Math.min(origBatches.length, auditBatches.length);
    for (let b = 0; b < n; b += 1) {
      const oe = batchElements(origBatches[b]);
      const ae = batchElements(auditBatches[b]);
      const oIds = new Set(oe.map((e) => (e && typeof e.id === 'string' ? e.id : null)).filter((x) => x !== null));
      const aIds = new Set(ae.map((e) => (e && typeof e.id === 'string' ? e.id : null)).filter((x) => x !== null));
      for (const id of oIds) if (!aIds.has(id)) { report.missingInAudit += 1; report.add('missing-node', { batch: b, id, side: 'audit' }); }
      for (const id of aIds) if (!oIds.has(id)) { report.missingInOrig += 1; report.add('missing-node', { batch: b, id, side: 'orig' }); }
      compareBatch(b, origBatches[b], auditBatches[b], { boxTolerancePx }, report);
    }
  }

  return finalizeCompare(report, boxTolerancePx);
}

function finalizeCompare(report, boxTolerancePx) {
  const ok = report.mismatchTotal === 0 && report.unmeasuredTotal === 0 && report.executionErrorsTotal === 0;
  return {
    ok,
    boxTolerancePx,
    mismatchTotal: report.mismatchTotal,
    unmeasuredTotal: report.unmeasuredTotal,
    executionErrorsTotal: report.executionErrorsTotal,
    byType: report.byType,
    missingInOrig: report.missingInOrig,
    missingInAudit: report.missingInAudit,
    origSkippedPerBatch: report.origSkippedPerBatch,
    auditSkippedPerBatch: report.auditSkippedPerBatch,
    maxBoxDeltaPx: report.maxBoxDeltaPx,
    firstMismatch: report.mismatchesSample.length > 0 ? report.mismatchesSample[0] : null,
    mismatchesSample: report.mismatchesSample,
    unmeasured: report.unmeasured.slice(0, 100),
    executionErrors: report.executionErrors.slice(0, 100),
  };
}

/* ---------------------------------------------------------------------------------------------
 * Deterministic failing-sequence shrinker (pure sync ddmin-style reducer).
 * ------------------------------------------------------------------------------------------- */

function cloneSteps(steps) {
  return Array.isArray(steps) ? steps.slice() : [];
}

/**
 * Shrink `steps` to a subsequence that still satisfies `predicate` (returns true when the
 * failure reproduces). Deterministic: no randomness, no time dependence.
 *
 * Classic ddmin granularity loop (n = 2, 3, 4, ...): remove each contiguous chunk; whenever
 * the complement still reproduces the failure keep it and decrement n; when no chunk can be
 * removed double n until n reaches the length. Every returned candidate was verified by the
 * predicate (`verified: true`) — if the budget runs out first, the last verified candidate is
 * returned with `note: 'budget-exhausted-returned-last-verified'`.
 *
 * Budget: total predicate calls never exceed `maxEvals`. `predicate` receives a fresh array
 * copy each call. Returns `{ minimizedSteps, evalsUsed, verified, note }`.
 */
export function shrinkFailingSequence(steps, predicate, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxEvals = Number.isInteger(opts.maxEvals) && opts.maxEvals > 0 ? opts.maxEvals : 30;
  const source = cloneSteps(steps);
  let evalsUsed = 0;

  const test = (arr) => {
    if (evalsUsed >= maxEvals) return null;
    evalsUsed += 1;
    try {
      return predicate(arr.slice()) === true;
    } catch {
      return false;
    }
  };

  if (source.length === 0) {
    return { minimizedSteps: [], evalsUsed: 0, verified: false, note: 'empty-input' };
  }
  const initial = test(source);
  if (initial === null) {
    return { minimizedSteps: source.slice(), evalsUsed, verified: false, note: 'budget-exhausted-before-verify' };
  }
  if (initial === false) {
    return { minimizedSteps: source.slice(), evalsUsed, verified: false, note: 'predicate-false-on-full-sequence' };
  }
  let cur = source.slice();
  let lastVerified = cur.slice();
  let n = 2;
  let exhausted = false;
  while (cur.length >= 2) {
    if (evalsUsed >= maxEvals) { exhausted = true; break; }
    const chunk = Math.ceil(cur.length / n);
    let reduced = false;
    for (let start = 0; start < cur.length; start += chunk) {
      if (evalsUsed >= maxEvals) { exhausted = true; break; }
      const end = Math.min(cur.length, start + chunk);
      const candidate = cur.slice(0, start).concat(cur.slice(end));
      if (candidate.length === cur.length) continue;
      const r = test(candidate);
      if (r === null) { exhausted = true; break; }
      if (r === true) {
        cur = candidate;
        lastVerified = cur.slice();
        reduced = true;
        n = Math.max(n - 1, 2);
        break;
      }
    }
    if (exhausted) break;
    if (!reduced) {
      if (n >= cur.length) break;
      n = Math.min(n * 2, cur.length);
    }
  }
  const note = exhausted ? 'budget-exhausted-returned-last-verified' : 'shrink-complete';
  return { minimizedSteps: lastVerified, evalsUsed, verified: true, note };
}


/* ---------------------------------------------------------------------------------------------
 * Path guard (Windows case-insensitive normalisation).
 * ------------------------------------------------------------------------------------------- */

/**
 * Returns true when the target path must be rejected: a `reports` path segment (any case,
 * after `.`/`..` segment resolution) or an unset/empty path.
 */
export function isForbiddenOutPath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return true;
  const normalized = targetPath.replace(/\\/g, '/');
  const parts = [];
  for (const seg of normalized.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  const lower = parts.map((p) => p.toLowerCase());
  return lower.includes('reports');
}

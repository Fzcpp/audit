/**
 * Visibility recall accounting: expected visible text runs vs diagnostics
 * renderedRuns. Multiset matching on normalized text so duplicates are
 * counted honestly; ordering of every returned list is deterministic.
 *
 * Gate evaluators fail closed on malformed evidence: recall metrics must be
 * finite numbers in [0, 1], missing counts must be integer and consistent
 * with the missing[] array, and omitted thresholds fall back to the strict
 * default threshold of 1 (100% recall).
 */

// Strict default: every expected text run must be recalled.
const DEFAULT_STRICT_THRESHOLD = 1;

function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function normalizeText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.textContent === 'string') return value.textContent;
  }
  return null;
}

function extractExpected(expected) {
  const out = [];
  for (const item of expected) {
    const text = normalizeText(item);
    if (text === null) continue;
    if (text === '') continue;
    out.push(text);
  }
  return out;
}

function extractRenderedTextRuns(renderedRuns) {
  const out = [];
  for (const run of renderedRuns) {
    if (!run || typeof run !== 'object') continue;
    if (run.kind !== 'text') continue;
    if (typeof run.text !== 'string') continue;
    if (run.text === '') continue;
    out.push(run.text);
  }
  return out;
}

function validateExpectedInput(expectedInput) {
  const reasons = [];
  if (!Array.isArray(expectedInput)) {
    reasons.push(`expectedInput must be an array of expected text items, got ${describeValue(expectedInput)}`);
    return reasons;
  }
  for (let i = 0; i < expectedInput.length; i++) {
    const text = normalizeText(expectedInput[i]);
    if (text === null) {
      reasons.push(`expectedInput[${i}] must be a non-empty string or an object with string text/textContent`);
    } else if (text === '') {
      reasons.push(`expectedInput[${i}] text must be non-empty`);
    }
  }
  return reasons;
}

function validateRenderedRunsInput(renderedRunsInput) {
  const reasons = [];
  if (!Array.isArray(renderedRunsInput)) {
    reasons.push(`renderedRuns must be an array, got ${describeValue(renderedRunsInput)}`);
    return reasons;
  }
  for (let i = 0; i < renderedRunsInput.length; i++) {
    const run = renderedRunsInput[i];
    if (!run || typeof run !== 'object' || Array.isArray(run)) {
      reasons.push(`renderedRuns[${i}] must be an object`);
      continue;
    }
    if (run.kind === 'text' && run.text !== undefined && typeof run.text !== 'string') {
      reasons.push(`renderedRuns[${i}].text must be a string when present`);
    }
  }
  return reasons;
}

function countOccurrences(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return counts;
}

export function computeRecall(expectedInput, renderedRunsInput) {
  const inputReasons = [...validateExpectedInput(expectedInput), ...validateRenderedRunsInput(renderedRunsInput)];
  if (inputReasons.length > 0) {
    throw new TypeError(`invalid recall inputs: ${inputReasons.join('; ')}`);
  }
  const expected = extractExpected(expectedInput);
  const rendered = extractRenderedTextRuns(renderedRunsInput);
  const expectedCounts = countOccurrences(expected);
  const renderedCounts = countOccurrences(rendered);

  const keys = [...new Set([...expectedCounts.keys(), ...renderedCounts.keys()])].sort();

  let matched = 0;
  const missing = [];
  const falseExtra = [];
  for (const key of keys) {
    const e = expectedCounts.get(key) || 0;
    const r = renderedCounts.get(key) || 0;
    const shared = Math.min(e, r);
    matched += shared;
    for (let i = shared; i < e; i++) missing.push(key);
    for (let i = shared; i < r; i++) falseExtra.push(key);
  }

  const expectedTotal = expected.length;
  const recall = expectedTotal === 0 ? 1 : matched / expectedTotal;
  const precision = rendered.length === 0 ? 0 : matched / rendered.length;

  return {
    expectedTotal,
    renderedTotal: rendered.length,
    matched,
    recall,
    precision,
    missing,
    falseExtra,
    // Deterministic ordering guarantee for snapshot-style assertions.
    missingCount: missing.length,
    falseExtraCount: falseExtra.length,
  };
}

export function strictRecallPass(recallResult, thresholds = {}) {
  const reasons = [];
  if (!recallResult || typeof recallResult !== 'object' || Array.isArray(recallResult)) {
    return { pass: false, reasons: ['missing recall result'] };
  }
  let opts = thresholds;
  if (opts === undefined || opts === null) opts = {};
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    return { pass: false, reasons: ['recall thresholds must be an object'] };
  }

  const recall = recallResult.recall;
  const recallValid = typeof recall === 'number' && Number.isFinite(recall) && recall >= 0 && recall <= 1;
  if (!recallValid) {
    reasons.push(`recall result recall must be a finite number in [0, 1], got ${describeValue(recall)}`);
  }

  let missingCount = null;
  const hasMissingArray = Array.isArray(recallResult.missing);
  const hasMissingCount = recallResult.missingCount !== undefined;
  if (hasMissingCount) {
    if (!Number.isInteger(recallResult.missingCount) || recallResult.missingCount < 0) {
      reasons.push(`recall result missingCount must be an integer >= 0, got ${describeValue(recallResult.missingCount)}`);
    } else {
      missingCount = recallResult.missingCount;
      if (hasMissingArray && recallResult.missing.length !== missingCount) {
        reasons.push(`recall result missingCount ${missingCount} does not match missing.length ${recallResult.missing.length}`);
      }
    }
  } else if (hasMissingArray) {
    missingCount = recallResult.missing.length;
  } else {
    reasons.push('recall result must provide missingCount or a missing array');
  }
  if (hasMissingArray && !recallResult.missing.every((v) => typeof v === 'string')) {
    reasons.push('recall result missing[] must contain only strings');
  }

  // Cross-field consistency (M27 r2): recall must agree with the accounting
  // counts whenever they are supplied, so a fabricated recall of 1 beside a
  // large missingCount (or a wrong expectedTotal/matched pair) fails closed
  // instead of passing the strict default threshold. computeRecall emits
  // expectedTotal/matched/missingCount/missing together; strictRecallPass
  // still accepts a bare {recall, missingCount} shape (no counts supplied,
  // nothing extra to contradict) for backward compatibility.
  {
    const hasExpectedTotal = recallResult.expectedTotal !== undefined;
    const hasMatched = recallResult.matched !== undefined;
    let expectedTotal = null;
    let matched = null;
    if (hasExpectedTotal) {
      if (!Number.isInteger(recallResult.expectedTotal) || recallResult.expectedTotal < 0) {
        reasons.push(`recall result expectedTotal must be an integer >= 0, got ${describeValue(recallResult.expectedTotal)}`);
      } else {
        expectedTotal = recallResult.expectedTotal;
      }
    }
    if (hasMatched) {
      if (!Number.isInteger(recallResult.matched) || recallResult.matched < 0) {
        reasons.push(`recall result matched must be an integer >= 0, got ${describeValue(recallResult.matched)}`);
      } else {
        matched = recallResult.matched;
      }
    }
    if (expectedTotal !== null && matched !== null && matched > expectedTotal) {
      reasons.push(`recall result matched ${matched} exceeds expectedTotal ${expectedTotal}`);
    }
    if (expectedTotal !== null && missingCount !== null && matched !== null && hasMatched) {
      const derivedMissing = expectedTotal - matched;
      if (missingCount !== derivedMissing) {
        reasons.push(`recall result missingCount ${missingCount} is inconsistent with expectedTotal - matched (${expectedTotal} - ${matched} = ${derivedMissing})`);
      }
    }
    if (expectedTotal !== null && recallValid) {
      const expectedRecall = expectedTotal === 0 ? 1 : (matched !== null ? matched / expectedTotal : null);
      if (expectedRecall !== null && Math.abs(recall - expectedRecall) > 1e-9) {
        reasons.push(`recall result recall ${recall} is inconsistent with matched/expectedTotal (${expectedRecall})`);
      }
    }
    if (expectedTotal !== null && matched === null && recallValid && missingCount !== null) {
      // No matched count, but expectedTotal/missingCount/recall are all
      // present: the implied recall (expectedTotal - missingCount) /
      // expectedTotal must still agree with the claimed recall.
      const derivedMatched = expectedTotal - missingCount;
      if (derivedMatched < 0) {
        reasons.push(`recall result missingCount ${missingCount} exceeds expectedTotal ${expectedTotal}`);
      } else if (expectedTotal > 0) {
        const expectedRecall = derivedMatched / expectedTotal;
        if (Math.abs(recall - expectedRecall) > 1e-9) {
          reasons.push(`recall result recall ${recall} is inconsistent with (expectedTotal - missingCount)/expectedTotal (${expectedRecall})`);
        }
      } else if (expectedTotal === 0 && recall !== 1) {
        reasons.push(`recall result recall ${recall} is inconsistent with expectedTotal 0 (expected 1)`);
      }
    }
  }

  const threshold = opts.threshold !== undefined ? opts.threshold : opts.minRecall;
  const effectiveThreshold = threshold === undefined ? DEFAULT_STRICT_THRESHOLD : threshold;
  if (typeof effectiveThreshold !== 'number' || !Number.isFinite(effectiveThreshold) || effectiveThreshold < 0 || effectiveThreshold > 1) {
    reasons.push(`recall threshold must be a finite number in [0, 1], got ${describeValue(effectiveThreshold)}`);
  } else if (recallValid && recall < effectiveThreshold) {
    reasons.push(`recall ${recall} is below strict threshold ${effectiveThreshold}`);
  }

  const maxMissing = opts.maxMissing !== undefined ? opts.maxMissing : opts.maxMissingCount;
  if (maxMissing !== undefined) {
    if (!Number.isInteger(maxMissing) || maxMissing < 0) {
      reasons.push(`maxMissing must be an integer >= 0, got ${describeValue(maxMissing)}`);
    } else if (missingCount !== null && missingCount > maxMissing) {
      reasons.push(`missingCount ${missingCount} exceeds maxMissing ${maxMissing}`);
    }
  }

  if (opts.requireNoMissing === true && missingCount !== null && missingCount > 0) {
    reasons.push(`strict recall requires zero missing, got ${missingCount}`);
  }

  return { pass: reasons.length === 0, reasons };
}

function emptyAccounting() {
  return {
    expectedTotal: 0,
    renderedTotal: 0,
    matched: 0,
    recall: null,
    precision: 0,
    missing: [],
    falseExtra: [],
    missingCount: 0,
    falseExtraCount: 0,
  };
}

export function evaluateRecallGate(expectedInput, renderedRunsInput, thresholds = {}) {
  const opts = thresholds === undefined || thresholds === null ? {} : thresholds;
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    return {
      pass: false,
      reasons: ['recall thresholds must be an object'],
      ...emptyAccounting(),
    };
  }
  const reasons = [...validateExpectedInput(expectedInput), ...validateRenderedRunsInput(renderedRunsInput)];
  if (reasons.length === 0 && expectedInput.length === 0 && opts.allowEmptyExpected !== true) {
    reasons.push('expectedInput is empty; strict recall gates fail closed unless thresholds.allowEmptyExpected is true');
  }
  if (reasons.length > 0) {
    return { pass: false, reasons, ...emptyAccounting() };
  }
  const recall = computeRecall(expectedInput, renderedRunsInput);
  const verdict = strictRecallPass(recall, opts);
  return { pass: verdict.pass, reasons: verdict.reasons, ...recall };
}

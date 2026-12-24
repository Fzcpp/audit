// Trace normalizer & comparator for P0 differential verification.
// Pure Node/browser-agnostic JS — no browser globals, no child processes.
//
// Normalization removes only non-semantic noise:
//  - internal handle labels like "__id_12__" or auto-generated non-deterministic id tokens
//  - non-deterministic scalar fields (timestamps, durations, memory addresses)
// It NEVER sorts event arrays, target paths, child-list orders, class token sequences
// (DOMTokenList preserves insertion order), or MO batch sequences.

export const NON_SEMANTIC_ID_KEYS = new Set([
  'nodeId', 'uid', 'seqId', 'listenerId', 'traceId', 'runtimeNodeId', 'plannerNodeId',
]);

export function normalizeIdTokensInString(value) {
  return String(value)
    .replace(/__node_id_\d+__/g, '<node-ref>')
    .replace(/\br\d+\b(?=\s*\))/g, '<vnode-id>');
}

export function normalizeTraceValue(value, keyHint = '') {
  if (NON_SEMANTIC_ID_KEYS.has(keyHint)) return undefined;
  if (value === undefined) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return typeof value === 'number' && Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') return normalizeIdTokensInString(value);
  if (Array.isArray(value)) {
    return value.map((item) => normalizeTraceValue(item)).filter((v) => v !== undefined);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (k === '__proto__' || NON_SEMANTIC_ID_KEYS.has(k)) continue;
      const v = normalizeTraceValue(value[k], k);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return String(value);
}

export function normalizeTrace(trace) {
  const n = normalizeTraceValue(trace || {});
  return canonicalOrderTrace(n);
}

function canonicalOrderTrace(t) {
  const events = Array.isArray(t.events) ? t.events : [];
  const steps = Array.isArray(t.steps) ? t.steps : [];
  const moBatches = Array.isArray(t.moBatches) ? t.moBatches : [];
  return {
    caseId: t.caseId || '',
    events: events.map(normalizeEventEntry),
    steps: steps.map((s) => normalizeTraceValue(s)),
    moBatches: moBatches.map((b) => normalizeTraceValue(b)),
    moBatchCount: Number.isFinite(t.moBatchCount) ? t.moBatchCount : moBatches.length,
    moRecordCount: Number.isFinite(t.moRecordCount)
      ? t.moRecordCount
      : moBatches.reduce((acc, b) => acc + (Array.isArray(b) ? b.length : (b && Array.isArray(b.records) ? b.records.length : 0)), 0),
    finalDom: normalizeTraceValue(t.finalDom || {}),
    checkpoints: Array.isArray(t.checkpoints) ? t.checkpoints.map((c) => normalizeTraceValue(c)) : [],
    errors: Array.isArray(t.errors) ? t.errors.map((e) => {
      const out = { step: e.step, op: e.op, name: e.name };
      return out;
    }) : [],
  };
}

function normalizeEventEntry(e) {
  const out = {};
  const keys = [
    'type', 'targetPath', 'currentTargetPath', 'eventPhase', 'bubbles', 'cancelable',
    'defaultPrevented', 'cancelBubble', 'dispatchReturn', 'label', 'checked', 'detail', 'note',
  ];
  for (const k of keys) {
    if (e && Object.prototype.hasOwnProperty.call(e, k) && e[k] !== undefined) {
      out[k] = k === 'cancelBubble' ? !!e[k] : normalizeTraceValue(e[k], k);
    }
  }
  if (!('bubbles' in out)) out.bubbles = e && e.bubbles !== undefined ? !!e.bubbles : true;
  if (!('cancelable' in out)) out.cancelable = e && e.cancelable !== undefined ? !!e.cancelable : true;
  if (!('defaultPrevented' in out)) out.defaultPrevented = !!(e && e.defaultPrevented);
  return out;
}

export function stableStringify(value) {
  return JSON.stringify(value);
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function summarizeTrace(trace) {
  const n = normalizeTrace(trace);
  return {
    caseId: n.caseId,
    eventCount: n.events.length,
    stepCount: n.steps.length,
    moBatchCount: n.moBatchCount,
    moRecordCount: n.moRecordCount,
    checkpointCount: n.checkpoints.length,
    errorCount: n.errors.length,
    eventTypes: n.events.map((e) => e.type),
    finalOuterHtml: n.finalDom.outerHTML || '',
    finalTextContent: n.finalDom.textContent !== undefined ? n.finalDom.textContent : null,
    finalChecked: n.finalDom.checked !== undefined ? n.finalDom.checked : null,
  };
}

export function diffValues(expected, actual, basePath = '', out = [], limit = 12) {
  if (out.length >= limit) return out;
  if (Object.is(expected, actual)) return out;
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') {
    if (expected !== actual) {
      out.push({ path: basePath || '$', expected, actual });
    }
    return out;
  }
  const isArrE = Array.isArray(expected);
  const isArrA = Array.isArray(actual);
  if (isArrE !== isArrA) {
    out.push({ path: basePath || '$', expected, actual });
    return out;
  }
  if (isArrE) {
    if (expected.length !== actual.length) {
      out.push({ path: `${basePath}.length`, expected: expected.length, actual: actual.length });
    }
    const len = Math.max(expected.length, actual.length);
    for (let i = 0; i < len && out.length < limit; i += 1) {
      diffValues(expected[i], actual[i], `${basePath}[${i}]`, out, limit);
    }
    return out;
  }
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  const sorted = Array.from(keys).sort(comparePaths);
  for (const k of sorted) {
    if (out.length >= limit) break;
    if (!Object.prototype.hasOwnProperty.call(expected, k)) {
      out.push({ path: `${basePath}.${k}`, expected: null, actual: actual[k], reason: 'missing-in-expected' });
    } else if (!Object.prototype.hasOwnProperty.call(actual, k)) {
      out.push({ path: `${basePath}.${k}`, expected: expected[k], actual: null, reason: 'missing-in-actual' });
    } else {
      diffValues(expected[k], actual[k], `${basePath}.${k}`, out, limit);
    }
  }
  return out;
}

export function compareTraces(chromeTrace, bridgeTrace, meta = {}) {
  const exp = normalizeTrace(chromeTrace);
  const act = normalizeTrace(bridgeTrace);
  const compareMo = meta.compareMo !== false && !(meta.compareOptions && meta.compareOptions.compareMo === false);
  if (!compareMo) {
    for (const t of [exp, act]) {
      t.moBatches = [];
      t.moBatchCount = 0;
      t.moRecordCount = 0;
      t.checkpoints = t.checkpoints.map((c) => ({ ...c, moBatches: 0 }));
      t.steps = t.steps.map((s) => { const { moBatchCountSoFar, ...rest } = s; void moBatchCountSoFar; return rest; });
    }
  }
  const diffs = diffValues(exp, act, '$', [], meta.maxDiffs || 12);
  return {
    caseId: exp.caseId || act.caseId || meta.caseId || '',
    category: meta.category || '',
    armMode: meta.armMode || '',
    matched: diffs.length === 0,
    diffCountSampled: diffs.length,
    diffs,
    expectedSummary: summarizeTrace(exp),
    actualSummary: summarizeTrace(act),
  };
}

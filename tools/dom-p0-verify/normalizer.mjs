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

// Non-JSON leaf values (symbol/function/bigint) and exotic objects (Date, RegExp, ...)
// carry no JSON trace semantics. They are tagged with a deterministic marker instead of
// being coerced through String(value): String() would make e.g. a symbol equal to its
// rendered string form, and Object.keys() would collapse every Date to {}. Markers never
// collide with a real string marker because a genuine string value is also wrapped.
// Exotic objects are marker payloads extracted structurally (Map/Set entries, own fields,
// exact ms times, bytes) — never String() alone, which is '[object Map]' for every Map.
// A plain object carrying a forged $nonJson key is re-tagged under $escapedNonJson so a
// hand-made object can never equal a genuine exotic marker.
function tagOf(value) {
  try { return Object.prototype.toString.call(value); } catch { return ''; }
}

function collectionEntries(value) {
  const tag = tagOf(value);
  if (tag === '[object Map]') {
    const entries = [];
    value.forEach((v, k) => entries.push([normalizeTraceValue(k), normalizeTraceValue(v)]));
    return entries;
  }
  if (tag === '[object Set]') {
    const entries = [];
    value.forEach((v) => entries.push([normalizeTraceValue(v), null]));
    return entries;
  }
  return null;
}

function stableKeyOf(normalized) {
  return JSON.stringify(normalized);
}

function sortEntries(entries) {
  return entries
    .map((pair) => ({ pair, key: stableKeyOf(pair) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ pair }) => pair);
}

// Internal own keys already represented by an exotic payload (e.g. RegExp#lastIndex is
// folded into the payload string, Error#stack/message into name/message). Excluding them
// from attached-field extraction avoids double-counting branded internal slots.
const EXOTIC_INTERNAL_KEYS = {
  '[object Date]': new Set(),
  '[object RegExp]': new Set(['lastIndex']),
  '[object Map]': new Set(),
  '[object Set]': new Set(),
  '[object ArrayBuffer]': new Set(),
  '[object SharedArrayBuffer]': new Set(),
  '[object Error]': new Set(['message', 'stack']),
  '[object WeakMap]': new Set(),
  '[object WeakSet]': new Set(),
  '[object Promise]': new Set(),
};

function ownIndexKeysOf(value) {
  const out = new Set();
  for (const n of Object.getOwnPropertyNames(value)) {
    const index = /^\d+$/.test(n) ? Number(n) : NaN;
    if (Number.isInteger(index) && index < value.length) out.add(n);
  }
  return out;
}

function ownFieldsOf(value, internalKeys = null) {
  const out = {};
  const enumKeys = new Set(Object.keys(value));
  for (const k of Object.getOwnPropertyNames(value).sort()) {
    if (k === '__proto__' || NON_SEMANTIC_ID_KEYS.has(k)) continue;
    if (internalKeys && internalKeys.has(k)) continue;
    const v = normalizeTraceValue(value[k], k);
    if (v === undefined) continue;
    // Non-enumerable own fields are real state too: enumerating every own key means a
    // non-enumerable field difference no longer folds away. Tag those entries so they can
    // never collide with an enumerable field carrying the same normalized value.
    out[k] = enumKeys.has(k) ? v : { $nonEnum: v };
  }
  // Symbol-keyed own fields are invisible to key enumeration; dropping them would
  // silently collapse objects differing only there. Keep them as sorted pairs
  // keyed by the symbol description (cross-arm symbols compare by description).
  const symEntries = Object.getOwnPropertySymbols(value)
    .map((s) => [String(s), normalizeTraceValue(value[s])])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : stableKeyOf(a[1]) < stableKeyOf(b[1]) ? -1 : 1));
  if (symEntries.length > 0) out.$symbolFields = symEntries;
  return out;
}

const irrecoverableIds = new WeakMap();
let irrecoverableSeq = 0;

function irrecoverableToken(value) {
  let id = irrecoverableIds.get(value);
  if (id === undefined) {
    irrecoverableSeq += 1;
    id = irrecoverableSeq;
    irrecoverableIds.set(value, id);
  }
  return id;
}

function exoticMarker(value) {
  const ctor = (value.constructor && typeof value.constructor.name === 'string' && value.constructor.name) || 'Object';
  const tag = tagOf(value);
  let payload;
  // Attached own fields participate for every exotic branch: a Map/Date/RegExp/buffer with
  // an extra own property differs from one without it, even when the structural payload
  // (entries/ms/source/bytes) is identical. Branded internal slots are excluded (see
  // EXOTIC_INTERNAL_KEYS); typed-array element indices are covered by `bytes` instead.
  const attachedFields = (internalKeys = null, exclude = null) => {
    const fields = ownFieldsOf(value, internalKeys);
    return exclude ? Object.fromEntries(Object.entries(fields).filter(([k]) => !exclude.has(k))) : fields;
  };
  if (tag === '[object Date]') {
    const ms = Date.prototype.getTime.call(value);
    payload = { value: Number.isFinite(ms) ? ms : 'invalid-date', fields: attachedFields(EXOTIC_INTERNAL_KEYS[tag]) };
  } else if (tag === '[object RegExp]') {
    payload = { value: `${RegExp.prototype.toString.call(value)}@${value.lastIndex}`, fields: attachedFields(EXOTIC_INTERNAL_KEYS[tag]) };
  } else if (tag === '[object Map]' || tag === '[object Set]') {
    payload = { entries: sortEntries(collectionEntries(value)), fields: attachedFields(EXOTIC_INTERNAL_KEYS[tag]) };
  } else if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') {
    payload = { bytes: Array.from(new Uint8Array(value)), fields: attachedFields(EXOTIC_INTERNAL_KEYS[tag]) };
  } else if (ArrayBuffer.isView(value)) {
    payload = { bytes: Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)), fields: attachedFields(null, ownIndexKeysOf(value)) };
  } else if (tag === '[object Error]' || value instanceof Error) {
    payload = { name: value.name, message: value.message, fields: attachedFields(EXOTIC_INTERNAL_KEYS['[object Error]']) };
  } else if (tag === '[object WeakMap]' || tag === '[object WeakSet]' || tag === '[object Promise]') {
    payload = { valueIrrecoverable: true, identity: irrecoverableToken(value), fields: attachedFields(EXOTIC_INTERNAL_KEYS[tag]) };
  } else {
    const fields = attachedFields();
    // Empty own-field payloads on non-plain prototypes are irrecoverable: private
    // fields (#x) cannot be enumerated from JS, so two distinct instances would
    // silently collapse. Keep identity semantics instead.
    payload = Object.keys(fields).length === 0
      ? { valueIrrecoverable: true, identity: irrecoverableToken(value), fields }
      : { fields };
  }
  return { $nonJson: 'object', ctor, ...payload };
}

export function normalizeTraceValue(value, keyHint = '') {
  if (NON_SEMANTIC_ID_KEYS.has(keyHint)) return undefined;
  if (value === undefined) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return typeof value === 'number' && Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') return normalizeIdTokensInString(value);
  if (typeof value === 'bigint') return { $nonJson: 'bigint', value: String(value) };
  if (typeof value === 'symbol') return { $nonJson: 'symbol' };
  if (typeof value === 'function') return { $nonJson: 'function', valueIrrecoverable: true, identity: irrecoverableToken(value) };
  if (Array.isArray(value)) {
    const items = value.map((item) => normalizeTraceValue(item)).filter((v) => v !== undefined);
    // Attached own properties (beyond elements) are real state too: wrap them in an
    // exotic marker so [1,2] with .extra=1 can never fold equal to one without it.
    // `length` is an own (non-enumerable) property of every array but is already carried
    // by the element list itself, so it must not count as an attached property.
    const props = ownFieldsOf(value, ownIndexKeysOf(value));
    delete props.length;
    return Object.keys(props).length > 0
      ? { $nonJson: 'array', items, fields: props }
      : items;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      try {
        return exoticMarker(value);
      } catch {
        const ctor = (value.constructor && value.constructor.name) || 'Object';
        let text = '';
        try { text = String(value); } catch { /* keep empty */ }
        // The fallback must keep identity semantics like WeakMap/Promise/function branches:
        // without an identity token, distinct instances with the same ctor/String() (e.g. two
        // instances each carrying a throwing own getter) would silently match.
        return { $nonJson: 'object', ctor, value: text, valueIrrecoverable: true, identity: irrecoverableToken(value) };
      }
    }
    const out = ownFieldsOf(value);
    const hasReservedKey = ['$nonJson', '$escapedNonJson', '$symbolFields'].some(
      (k) => Object.prototype.hasOwnProperty.call(value, k),
    );
    if (hasReservedKey) {
      return { $escapedNonJson: { fields: out } };
    }
    return out;
  }
  return { $nonJson: typeof value, value: String(value) };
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

function isMissingTrace(trace) {
  if (trace == null || typeof trace !== 'object' || Array.isArray(trace)) return true;
  return Object.keys(trace).length === 0;
}

export function compareTraces(chromeTrace, bridgeTrace, meta = {}) {
  const exp = normalizeTrace(chromeTrace);
  const act = normalizeTrace(bridgeTrace);
  // Honesty gate: a missing/empty trace on either arm is an honest mismatch, never a
  // pass — including both-arms-missing, which would otherwise normalize to identical
  // empty traces. A real trace always carries at least a caseId or a steps/events array.
  if (isMissingTrace(chromeTrace) || isMissingTrace(bridgeTrace)) {
    return {
      caseId: exp.caseId || act.caseId || meta.caseId || '',
      category: meta.category || '',
      armMode: meta.armMode || '',
      matched: false,
      diffCountSampled: 1,
      diffs: [{
        path: '$',
        expected: isMissingTrace(chromeTrace) ? null : String(chromeTrace.caseId || ''),
        actual: isMissingTrace(bridgeTrace) ? null : String(bridgeTrace.caseId || ''),
        reason: 'missing-trace',
      }],
      expectedSummary: summarizeTrace(chromeTrace),
      actualSummary: summarizeTrace(bridgeTrace),
    };
  }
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

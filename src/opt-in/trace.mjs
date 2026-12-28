// Pure performance timing keys only. Business-semantic fields such as `time`
// (e.g. match countdown '3:00'), `now`, `ts`, `timestamp` are NEVER stripped implicitly
// (timestamps can be opted in via options.ignoreTimestampFields === true).
const DEFAULT_IGNORED_KEYS = Object.freeze([
  'frameMs',
  'syncMs',
  'collectMs',
  'wallToSettled',
  'wallToSettledMs',
  'cpuMs',
  'gpuMs',
  'layoutMs',
  'paintMs',
  'drawMs',
  'performanceNow',
  'performanceNowMs',
]);

const TIMESTAMP_KEYS = Object.freeze(['timestamp', 'now', 'ts']);
const ATTR_EVENT_NAMES = new Set([
  'attr', 'attr-write', 'attr-remove',
  'set-attribute', 'remove-attribute',
  'setAttribute', 'removeAttribute',
  'setAttr', 'removeAttr',
]);
const CANONICAL_ATTR_EVENTS = new Set(['attr-write', 'attr-remove']);

const EVENT_ALIASES = Object.freeze({
  text: 'text-write',
  'text-write': 'text-write',
  attr: 'attr-write',
  'attr-write': 'attr-write',
  'set-attribute': 'attr-write',
  'setAttribute': 'attr-write',
  'setAttr': 'attr-write',
  'remove-attribute': 'attr-remove',
  'removeAttribute': 'attr-remove',
  'removeAttr': 'attr-remove',
  'attr-remove': 'attr-remove',
  class: 'class-write',
  'class-write': 'class-write',
  style: 'style-write',
  'style-write': 'style-write',
  innerHTML: 'innerHTML-write',
  'innerhtml': 'innerHTML-write',
  'innerHTML-write': 'innerHTML-write',
  scroll: 'scroll-write',
  'scroll-write': 'scroll-write',
  click: 'click',
  input: 'input',
  change: 'change',
  keydown: 'keydown',
  keyup: 'keyup',
  mount: 'mount',
  unmount: 'unmount',
  show: 'visibility',
  hide: 'visibility',
  visible: 'visibility',
  visibility: 'visibility',
  assert: 'assert',
  'assertion': 'assert',
});

// Applied ONLY to the top-level event object keys (never inside nested business payloads).
const TOP_LEVEL_FIELD_ALIASES = Object.freeze({
  textContent: 'text',
  className: 'class',
  innerHtml: 'html',
  innerHTML: 'html',
  valueText: 'text',
});


function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isTypedArray(value) {
  try {
    return ArrayBuffer.isView(value) && !(value instanceof DataView);
  } catch {
    return false;
  }
}

function codeUnitCompare(a, b) {
  const sa = safeString(a);
  const sb = safeString(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function safeString(value) {
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function safeRead(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

const MAX_TREE_DEPTH = 64;

function normalizeNumber(value) {
  if (typeof value !== 'number') return safeString(value);
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return '[NaN]';
    return value > 0 ? '[Infinity]' : '[-Infinity]';
  }
  if (Object.is(value, -0)) return 0;
  if (Math.abs(value) < 1e-9) return 0;
  if (Math.abs(value) >= 1e15) return value;
  return Math.round(value * 1e6) / 1e6;
}

function safeHasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeOwnKeys(obj) {
  try {
    return Object.keys(obj);
  } catch {
    return [];
  }
}

function safeGetPrototypeOf(value) {
  try {
    return Object.getPrototypeOf(value);
  } catch {
    return null;
  }
}

function canonicalJsonKey(value) {
  try {
    const s = JSON.stringify(value);
    return s === undefined ? '' : s;
  } catch {
    return '';
  }
}

function assignOwn(obj, key, val) {
  Object.defineProperty(obj, key, {
    value: val,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function canonicalValue(value, ignoredSet, depth = 0, isRoot = false, ignoredExactPaths = null, path = '', ancestors = null) {
  if (depth > MAX_TREE_DEPTH) return '[max-depth]';
  if (value === undefined) return null;
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return normalizeNumber(value);
  if (type === 'bigint') return safeString(value);
  if (type === 'function') {
    let fname = 'anonymous';
    try { fname = value.name || 'anonymous'; } catch { fname = 'anonymous'; }
    return `[fn:${safeString(fname)}]`;
  }
  if (type === 'symbol') return safeString(value);
  const seen = ancestors || new Set();
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (isTypedArray(value)) {
      const out = [];
      let len = 0;
      try { len = value.length; } catch { len = 0; }
      for (let idx = 0; idx < len; idx += 1) {
        let item;
        try { item = value[idx]; } catch { item = undefined; }
        out.push(canonicalValue(item, ignoredSet, depth + 1, false, ignoredExactPaths, `${path}[${idx}]`, seen));
      }
      return out;
    }
    let isArrayBuffer = false;
    try { isArrayBuffer = value instanceof ArrayBuffer; } catch { isArrayBuffer = false; }
    if (isArrayBuffer) {
      try {
        return Array.from(new Uint8Array(value));
      } catch {
        return '[unreadable]';
      }
    }
    let isArr = false;
    try { isArr = Array.isArray(value); } catch { isArr = false; }
    if (isArr) {
      const out = [];
      let len = 0;
      try { len = value.length; } catch { len = 0; }
      for (let idx = 0; idx < len; idx += 1) {
        let item;
        try { item = value[idx]; } catch { item = undefined; }
        out.push(canonicalValue(item, ignoredSet, depth + 1, false, ignoredExactPaths, `${path}[${idx}]`, seen));
      }
      return out;
    }
    let isMap = false;
    let isSet = false;
    try { isMap = value instanceof Map; } catch { isMap = false; }
    try { isSet = value instanceof Set; } catch { isSet = false; }
    if (isMap) {
      const entries = [];
      try {
        for (const [k, v] of value.entries()) {
          entries.push([
            canonicalValue(k, ignoredSet, depth + 1, false, ignoredExactPaths, path, seen),
            canonicalValue(v, ignoredSet, depth + 1, false, ignoredExactPaths, path, seen),
          ]);
        }
      } catch {
        return { __map__: entries, $type: 'Map' };
      }
      entries.sort((a, b) => codeUnitCompare(canonicalJsonKey(a[0]), canonicalJsonKey(b[0])));
      return { __map__: entries, $type: 'Map' };
    }
    if (isSet) {
      const items = [];
      try {
        for (const item of value) {
          items.push(canonicalValue(item, ignoredSet, depth + 1, false, ignoredExactPaths, path, seen));
        }
      } catch {
        return { __set__: items, $type: 'Set' };
      }
      items.sort((a, b) => codeUnitCompare(canonicalJsonKey(a), canonicalJsonKey(b)));
      return { __set__: items, $type: 'Set' };
    }
    let isDate = false;
    try { isDate = value instanceof Date; } catch { isDate = false; }
    if (isDate) {
      let t;
      try { t = value.getTime(); } catch { t = NaN; }
      return { $type: 'Date', value: normalizeNumber(t) };
    }
    let isRegExp = false;
    try { isRegExp = value instanceof RegExp; } catch { isRegExp = false; }
    if (isRegExp) {
      let src = '';
      let flags = '';
      try { src = value.source; } catch { src = ''; }
      try { flags = value.flags; } catch { flags = ''; }
      return { $type: 'RegExp', source: safeString(src), flags: safeString(flags) };
    }
    let isError = false;
    try { isError = value instanceof Error; } catch { isError = false; }
    if (isError) {
      const errName = safeRead(value, 'name');
      const errMsg = safeRead(value, 'message');
      const proto = safeGetPrototypeOf(value);
      const protoName = proto && proto.constructor && safeRead(proto.constructor, 'name').value;
      return {
        $type: 'Error',
        name: errName.ok ? safeString(errName.value) : safeString(protoName || 'Error'),
        message: errMsg.ok ? safeString(errMsg.value) : '',
      };
    }
    let isView = false;
    try { isView = ArrayBuffer.isView(value); } catch { isView = false; }
    if (isView) {
      try {
        const bytes = Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
        return { $type: 'DataView', bytes };
      } catch {
        return { $type: 'DataView' };
      }
    }
    let ctorName = '';
    try {
      const proto = safeGetPrototypeOf(value);
      if (proto && proto.constructor) {
        const cn = safeRead(proto.constructor, 'name');
        if (cn.ok && typeof cn.value === 'string' && cn.value && cn.value !== 'Object') ctorName = cn.value;
      }
    } catch { ctorName = ''; }
    const proto = safeGetPrototypeOf(value);
    const isPlain = proto === Object.prototype || proto === null;
    const out = {};
    const keys = safeOwnKeys(value).sort(codeUnitCompare);
    for (const rawKey of keys) {
      const childPath = path ? `${path}.${rawKey}` : rawKey;
      if (ignoredSet.has(rawKey)) {
        continue;
      }
      if (ignoredExactPaths && ignoredExactPaths.has(childPath)) continue;
      const mappedKey = isRoot ? (safeHasOwn(TOP_LEVEL_FIELD_ALIASES, rawKey) ? TOP_LEVEL_FIELD_ALIASES[rawKey] : rawKey) : rawKey;
      const read = safeRead(value, rawKey);
      if (!read.ok) {
        assignOwn(out, mappedKey, '[unreadable]');
        continue;
      }
      const item = read.value;
      if (item === undefined) continue;
      if (mappedKey !== rawKey && safeHasOwn(value, mappedKey)) continue;
      if (mappedKey !== rawKey && safeHasOwn(out, mappedKey)) continue;
      assignOwn(out, mappedKey, canonicalValue(item, ignoredSet, depth + 1, false, ignoredExactPaths, childPath, seen));
    }
    if (ctorName && !isPlain) {
      const tagged = { $type: ctorName };
      for (const k of Object.keys(out)) assignOwn(tagged, k, out[k]);
      return tagged;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function normalizeOptions(options) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const ignored = new Set(DEFAULT_IGNORED_KEYS);
  const fieldsRead = safeRead(opts, 'ignoredFields');
  if (fieldsRead.ok && Array.isArray(fieldsRead.value)) {
    for (const key of fieldsRead.value) {
      let s;
      try { s = (typeof key === 'string') ? key : String(key); } catch { continue; }
      ignored.add(s);
    }
  }
  const tsRead = safeRead(opts, 'ignoreTimestampFields');
  if (tsRead.ok && tsRead.value === true) {
    for (const key of TIMESTAMP_KEYS) ignored.add(key);
  }
  const pathsRead = safeRead(opts, 'ignoredPaths');
  const pathList = (pathsRead.ok && Array.isArray(pathsRead.value)) ? pathsRead.value : [];
  const ignoredExactPaths = new Set();
  for (const p of pathList) {
    try { ignoredExactPaths.add(typeof p === 'string' ? p : String(p)); } catch { continue; }
  }
  return { ignored, ignoredExactPaths, opts };
}

function canonicalizeEvent(event, options = {}) {
  const { ignored, ignoredExactPaths } = normalizeOptions(options);

  if (typeof event === 'string') {
    const mapped = safeHasOwn(EVENT_ALIASES, event) ? EVENT_ALIASES[event] : (EVENT_ALIASES[event.toLowerCase()] || event);
    return { event: mapped };
  }
  let isArrEvent = false;
  try { isArrEvent = Array.isArray(event); } catch { isArrEvent = false; }
  if (event === null || typeof event !== 'object' || isArrEvent || !isPlainObject(event)) {
    return canonicalValue(event, ignored, 0, false, ignoredExactPaths);
  }

  let prepared;
  try {
    prepared = {};
    let srcKeys = [];
    try { srcKeys = Object.keys(event); } catch { srcKeys = []; }
    for (const k of srcKeys) {
      const r = safeRead(event, k);
      if (!r.ok) continue;
      assignOwn(prepared, k, r.value);
    }
  } catch {
    prepared = {};
  }

  // Step 1: Determine event name from event / type / kind (event takes priority).
  // Priority note: `type`/`kind` only act as event-name sources when `event` itself is absent.
  // If `event` IS present and differs from `type`/`kind` after alias mapping, `type`/`kind` are business
  // parameters (e.g. card-play { event: 'card-play', type: 'spell' }) and are NEVER silently deleted.
  const rawEventName = prepared.event !== undefined
    ? prepared.event
    : (prepared.type !== undefined
      ? prepared.type
      : (prepared.kind !== undefined ? prepared.kind : undefined));
  const mapToken = (token) => (typeof token === 'string'
    ? (safeHasOwn(EVENT_ALIASES, token) ? EVENT_ALIASES[token] : (EVENT_ALIASES[token.toLowerCase()] || token))
    : token);
  const mappedEvent = mapToken(rawEventName);

  // Attribute event detection is based on the authoritative event name (event > type > kind).
  // A conflicting `type` (e.g. `{ event: 'click', type: 'attr' }`) never converts a non-attr event
  // into an attribute event — instead `type` is kept below so the conflict stays visible.
  const isAttrEvent = (typeof rawEventName === 'string' && ATTR_EVENT_NAMES.has(rawEventName))
    || CANONICAL_ATTR_EVENTS.has(mappedEvent);

  // Consumable alias check: a `type` or `kind` field is redundant ONLY when its alias-mapped value equals
  // the resolved `prepared.event`. Attribute family tokens that all normalize into the same canonical
  // attr event ('attr-write' or 'attr-remove') are also synonymous on an attribute event.
  const isRedundantEventAlias = (token, resolvedEvent) => {
    if (token === undefined || resolvedEvent === undefined) return false;
    return mapToken(token) === resolvedEvent;
  };

  if (isAttrEvent) {
    const mappedAttrEvent = mappedEvent === 'attr-remove' ? 'attr-remove' : 'attr-write';
    prepared.event = mappedAttrEvent;
    // Consume type/kind ONLY when they are synonyms of this attribute event; preserve conflicting values.
    if (isRedundantEventAlias(prepared.type, mappedAttrEvent)) delete prepared.type;
    if (isRedundantEventAlias(prepared.kind, mappedAttrEvent)) delete prepared.kind;
    // `name` is only consumed on attribute events to fill a missing `attrName`; never overwrites `attrName`.
    if (prepared.attrName === undefined && prepared.name !== undefined) {
      prepared.attrName = prepared.name;
    }
    delete prepared.name;
  } else {
    // Non-attr event: consume top-level `name` as event-name alias ONLY when event, type, AND kind are ALL absent.
    if (prepared.event === undefined && prepared.type === undefined && prepared.kind === undefined && prepared.name !== undefined) {
      prepared.event = prepared.name;
      delete prepared.name;
    }
    if (prepared.event === undefined) {
      prepared.event = mappedEvent;
    } else {
      prepared.event = mapToken(prepared.event);
    }
    // Consume `type` and `kind` ONLY when synonymous with `prepared.event` — otherwise preserve as business fields.
    if (isRedundantEventAlias(prepared.type, prepared.event)) delete prepared.type;
    if (isRedundantEventAlias(prepared.kind, prepared.event)) delete prepared.kind;
  }

  const canonical = canonicalValue(prepared, ignored, 0, true, ignoredExactPaths);
  if (isPlainObject(canonical)) {
    const sorted = {};
    for (const key of Object.keys(canonical).sort(codeUnitCompare)) assignOwn(sorted, key, canonical[key]);
    return sorted;
  }
  return canonical;
}

function canonicalizeEvents(events, options = {}) {
  if (events === undefined || events === null) return [];
  if (typeof events === 'string') {
    return [{ event: (safeHasOwn(EVENT_ALIASES, events) ? EVENT_ALIASES[events] : (EVENT_ALIASES[events.toLowerCase()] || events)) }];
  }
  let isArr = false;
  try { isArr = Array.isArray(events); } catch { isArr = false; }
  if (!isArr) {
    let iterFn;
    try { iterFn = events[Symbol.iterator]; } catch { iterFn = undefined; }
    if (typeof iterFn === 'function') {
      const out = [];
      try {
        for (const e of events) out.push(canonicalizeEvent(e, options));
      } catch {
        // iteration failure: return what was collected so far
      }
      return out;
    }
    throw new TypeError('trace events must be an array or iterable');
  }
  const out = [];
  let len = 0;
  try { len = events.length; } catch { len = 0; }
  for (let i = 0; i < len; i += 1) {
    let item;
    try { item = events[i]; } catch { item = undefined; }
    out.push(canonicalizeEvent(item, options));
  }
  return out;
}

function isEqualCanonical(a, b, depth = 0) {
  if (a === b) return true;
  if (depth > MAX_TREE_DEPTH + 8) return false;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  let aArr = false;
  let bArr = false;
  try { aArr = Array.isArray(a); } catch { aArr = false; }
  try { bArr = Array.isArray(b); } catch { bArr = false; }
  if (aArr !== bArr) return false;
  if (aArr) {
    let alen = 0;
    let blen = 0;
    try { alen = a.length; } catch { alen = 0; }
    try { blen = b.length; } catch { blen = 0; }
    if (alen !== blen) return false;
    for (let i = 0; i < alen; i += 1) {
      let av;
      let bv;
      try { av = a[i]; } catch { av = undefined; }
      try { bv = b[i]; } catch { bv = undefined; }
      if (!isEqualCanonical(av, bv, depth + 1)) return false;
    }
    return true;
  }
  const ak = safeOwnKeys(a);
  const bk = safeOwnKeys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    const key = ak[i];
    if (!safeHasOwn(b, key)) return false;
    const av = safeRead(a, key);
    const bv = safeRead(b, key);
    if (!av.ok || !bv.ok) return false;
    if (!isEqualCanonical(av.value, bv.value, depth + 1)) return false;
  }
  return true;
}

function stripTolerantFields(value, tolerantSet, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_TREE_DEPTH + 8) return value;
  let isArr = false;
  try { isArr = Array.isArray(value); } catch { isArr = false; }
  if (isArr) {
    const out = [];
    let len = 0;
    try { len = value.length; } catch { len = 0; }
    for (let i = 0; i < len; i += 1) {
      let item;
      try { item = value[i]; } catch { item = undefined; }
      out.push(stripTolerantFields(item, tolerantSet, depth + 1));
    }
    return out;
  }
  const out = {};
  for (const key of safeOwnKeys(value)) {
    if (tolerantSet.has(key)) continue;
    const r = safeRead(value, key);
    assignOwn(out, key, r.ok ? stripTolerantFields(r.value, tolerantSet, depth + 1) : '[unreadable]');
  }
  return out;
}

function findFirstDifference(expected, actual, path = '', depth = 0) {
  if (isEqualCanonical(expected, actual)) return null;
  if (depth > MAX_TREE_DEPTH + 8) return { path: path || '$', reason: 'value-mismatch (max-depth)' };
  const safeIsArr = (v) => { try { return Array.isArray(v); } catch { return false; } };
  const eType = expected === null ? 'null' : safeIsArr(expected) ? 'array' : typeof expected;
  const aType = actual === null ? 'null' : safeIsArr(actual) ? 'array' : typeof actual;
  if (eType !== aType || expected === null || actual === null) {
    return { path: path || '$', reason: `value-type-or-null-mismatch (${eType} vs ${aType})` };
  }
  if (typeof expected !== 'object') {
    return { path: path || '$', reason: `value-mismatch (expected ${canonicalJsonKey(expected)}, got ${canonicalJsonKey(actual)})` };
  }
  if (safeIsArr(expected)) {
    let elen = 0;
    let alen = 0;
    try { elen = expected.length; } catch { elen = 0; }
    try { alen = actual.length; } catch { alen = 0; }
    if (elen !== alen) {
      return {
        path: path ? `${path}.length` : 'length',
        reason: `array-length-mismatch (expected ${elen}, got ${alen})`,
      };
    }
    for (let i = 0; i < elen; i += 1) {
      let ev;
      let av;
      try { ev = expected[i]; } catch { ev = undefined; }
      try { av = actual[i]; } catch { av = undefined; }
      const diff = findFirstDifference(ev, av, `${path}[${i}]`, depth + 1);
      if (diff) return diff;
    }
    return { path: path || '$', reason: 'value-mismatch' };
  }
  const eKeys = safeOwnKeys(expected);
  const aKeys = safeOwnKeys(actual);
  for (const key of eKeys) {
    if (!safeHasOwn(actual, key)) {
      return { path: path ? `${path}.${key}` : key, reason: `missing-field '${key}' in actual` };
    }
  }
  for (const key of aKeys) {
    if (!safeHasOwn(expected, key)) {
      return { path: path ? `${path}.${key}` : key, reason: `unexpected-field '${key}' in actual` };
    }
  }
  for (const key of eKeys) {
    const ev = safeRead(expected, key);
    const av = safeRead(actual, key);
    const diff = findFirstDifference(ev.ok ? ev.value : undefined, av.ok ? av.value : undefined, path ? `${path}.${key}` : key, depth + 1);
    if (diff) return diff;
  }
  return { path: path || '$', reason: 'value-mismatch' };
}

function describeEventLabel(canonical) {
  try {
    if (canonical && typeof canonical === 'object') {
      const r = safeRead(canonical, 'event');
      if (r.ok && typeof r.value === 'string') return r.value;
    }
  } catch { /* fall through */ }
  return typeof canonical;
}

function toStringArray(list) {
  const out = new Set();
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    try { out.add(typeof item === 'string' ? item : String(item)); } catch { continue; }
  }
  return out;
}

export function normalizeP0Events(events, options = {}) {
  return canonicalizeEvents(events, options);
}

export function compareP0Traces(referenceEvents, candidateEvents, options = {}) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const strictRead = safeRead(opts, 'strictOrder');
  const strictOrder = (!strictRead.ok || strictRead.value === undefined) ? true : Boolean(strictRead.value);
  const refCanonical = canonicalizeEvents(referenceEvents, opts);
  const candCanonical = canonicalizeEvents(candidateEvents, opts);

  let tolerantRaw;
  for (const alias of ['tolerantFields', 'allowNonOrderFields', 'nonStrictFields', 'ignoreFields']) {
    const r = safeRead(opts, alias);
    if (r.ok && r.value) { tolerantRaw = r.value; break; }
  }
  const tolerantSet = toStringArray(tolerantRaw);

  const refComparable = tolerantSet.size > 0
    ? refCanonical.map((item) => stripTolerantFields(item, tolerantSet))
    : refCanonical;
  const candComparable = tolerantSet.size > 0
    ? candCanonical.map((item) => stripTolerantFields(item, tolerantSet))
    : candCanonical;

  const totalReference = refComparable.length;
  const totalCandidate = candComparable.length;
  const mismatches = [];
  let matchedCount = 0;

  if (strictOrder) {
    const common = Math.min(totalReference, totalCandidate);
    for (let i = 0; i < common; i += 1) {
      const expected = refComparable[i];
      const actual = candComparable[i];
      if (isEqualCanonical(expected, actual)) {
        matchedCount += 1;
      } else {
        const diff = findFirstDifference(expected, actual, '');
        mismatches.push({
          index: i,
          expected,
          actual,
          reason: `${diff ? diff.reason : 'value-mismatch'}${diff && diff.path && diff.path !== '$' ? ` at ${diff.path}` : ''} (event '${describeEventLabel(expected)}' vs '${describeEventLabel(actual)}')`,
        });
      }
    }
    if (totalCandidate > totalReference) {
      for (let i = totalReference; i < totalCandidate; i += 1) {
        mismatches.push({
          index: i,
          expected: null,
          actual: candComparable[i],
          reason: `extra-candidate-event at index ${i} (candidate length ${totalCandidate} > reference length ${totalReference})`,
        });
      }
    } else if (totalReference > totalCandidate) {
      for (let i = totalCandidate; i < totalReference; i += 1) {
        mismatches.push({
          index: i,
          expected: refComparable[i],
          actual: undefined,
          reason: `missing-candidate-event at index ${i} (candidate length ${totalCandidate} < reference length ${totalReference})`,
        });
      }
    }
  } else {
    const used = new Uint8Array(totalCandidate);
    for (let i = 0; i < totalReference; i += 1) {
      let found = -1;
      for (let j = 0; j < totalCandidate; j += 1) {
        if (!used[j] && isEqualCanonical(refComparable[i], candComparable[j])) {
          found = j;
          break;
        }
      }
      if (found !== -1) {
        used[found] = 1;
        matchedCount += 1;
      } else {
        const positional = i < totalCandidate ? candComparable[i] : undefined;
        mismatches.push({
          index: i,
          expected: refComparable[i],
          actual: positional,
          reason: `unordered-event-missing: no matching candidate event for reference index ${i} ('${describeEventLabel(refComparable[i])}')`,
        });
      }
    }
    for (let j = 0; j < totalCandidate; j += 1) {
      if (!used[j]) {
        mismatches.push({
          index: j,
          expected: totalReference > j ? refComparable[j] : null,
          actual: candComparable[j],
          reason: `unordered-extra-candidate: unmatched candidate event at index ${j} ('${describeEventLabel(candComparable[j])}')`,
        });
      }
    }
    mismatches.sort((a, b) => a.index - b.index);
  }

  const pass = mismatches.length === 0 && totalReference === totalCandidate;
  const totalCompared = Math.max(totalReference, totalCandidate);
  const passRate = totalCompared === 0
    ? (pass ? 1 : 0)
    : matchedCount / totalCompared;

  const result = {
    pass,
    matchedCount,
    totalReference,
    mismatches,
    passRate,
  };
  Object.defineProperty(result, 'totalCandidate', { value: totalCandidate, enumerable: false });
  Object.defineProperty(result, 'strictOrder', { value: strictOrder, enumerable: false });
  return result;
}

export function snapshotP0Tree(root, options = {}) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const incRead = safeRead(opts, 'includeAttrs');
  const includeAttrs = !(incRead.ok && incRead.value === false);
  const visRead = safeRead(opts, 'visibleOnly');
  const visibleOnly = visRead.ok && visRead.value === true;
  const ancestors = new Set();

  function visit(node, depth) {
    if (depth > MAX_TREE_DEPTH) return null;
    if (node === null || node === undefined) return null;
    if (typeof node === 'string') {
      return { type: 'text', text: node };
    }
    if (typeof node !== 'object') return safeString(node);
    if (ancestors.has(node)) return null;
    ancestors.add(node);
    try {
    let isArrNode = false;
    try { isArrNode = Array.isArray(node); } catch { isArrNode = false; }
    if (isArrNode) {
      const children = [];
      let len = 0;
      try { len = node.length; } catch { len = 0; }
      for (let idx = 0; idx < len; idx += 1) {
        let item;
        try { item = node[idx]; } catch { item = undefined; }
        const child = visit(item, depth + 1);
        if (child !== null) children.push(child);
      }
      return children;
    }

    const tagRead = safeRead(node, 'tag');
    const tagNameRead = safeRead(node, 'tagName');
    const typeRead = safeRead(node, 'type');
    const nodeTypeRead = safeRead(node, 'nodeType');
    const tag = (tagRead.ok && tagRead.value) || (tagNameRead.ok && tagNameRead.value) || (typeRead.ok && typeRead.value) || 'div';
    if (tag === '#text' || tag === 'text' || (nodeTypeRead.ok && nodeTypeRead.value === 3) || (typeRead.ok && typeRead.value === 'text')) {
      const t1 = safeRead(node, 'text');
      const t2 = safeRead(node, 'nodeValue');
      const t3 = safeRead(node, 'textContent');
      const text = (t1.ok && t1.value !== undefined) ? t1.value : (t2.ok && t2.value !== undefined ? t2.value : (t3.ok ? t3.value : undefined));
      return { type: 'text', text: safeString(text == null ? '' : text) };
    }

    const out = {
      tag: safeString(tag).toLowerCase(),
    };
    const idRead = safeRead(node, 'id');
    const attrsRead = safeRead(node, 'attrs');
    const attributesRead = safeRead(node, 'attributes');
    const nodeAttrs = attrsRead.ok ? attrsRead.value : undefined;
    const nodeAttributes = attributesRead.ok ? attributesRead.value : undefined;
    if (idRead.ok && typeof idRead.value === 'string' && idRead.value !== '') out.id = idRead.value;
    else if (nodeAttrs && typeof safeRead(nodeAttrs, 'id').value === 'string') out.id = safeRead(nodeAttrs, 'id').value;
    else if (nodeAttributes && typeof safeRead(nodeAttributes, 'id').value === 'string') out.id = safeRead(nodeAttributes, 'id').value;

    const attrsRaw = nodeAttrs || nodeAttributes;
    let attrs = {};
    if (includeAttrs) {
      attrs = {};
      if (attrsRaw && typeof attrsRaw === 'object') {
        const keys = safeOwnKeys(attrsRaw).sort(codeUnitCompare);
        for (const key of keys) {
          if (key === 'id') continue;
          const av = safeRead(attrsRaw, key);
          if (!av.ok) continue;
          assignOwn(attrs, key, safeString(av.value));
        }
      } else {
        const getAttrRead = safeRead(node, 'getAttribute');
        const getAttr = getAttrRead.ok ? getAttrRead.value : undefined;
        if (typeof getAttr === 'function') {
          const namesRead = safeRead(node, 'getAttributeNames');
          const getNames = namesRead.ok ? namesRead.value : undefined;
          if (typeof getNames === 'function') {
            let names = null;
            try {
              const rawNames = getNames.call(node);
              if (Array.isArray(rawNames)) names = rawNames.slice().sort(codeUnitCompare);
              else if (rawNames && typeof rawNames === 'object' && typeof rawNames.length === 'number') names = Array.from(rawNames);
            } catch { names = null; }
            if (names) {
              for (const name of names) {
                if (name === 'id') continue;
                let value;
                try { value = getAttr.call(node, name); } catch { continue; }
                if (value !== null && value !== undefined) assignOwn(attrs, safeString(name), safeString(value));
              }
            }
          } else {
            for (const name of ['class', 'data-state', 'aria-hidden', 'role', 'title', 'disabled']) {
              let value;
              try { value = getAttr.call(node, name); } catch { continue; }
              if (value !== null && value !== undefined) assignOwn(attrs, name, safeString(value));
            }
          }
        } else {
          const cnRead = safeRead(node, 'className');
          const classRead = safeRead(node, 'class');
          if (cnRead.ok && cnRead.value !== undefined && cnRead.value !== '') {
            let cls = '';
            if (typeof cnRead.value === 'string') cls = cnRead.value;
            else {
              const bv = safeRead(cnRead.value, 'baseVal');
              cls = safeString(bv.ok ? (bv.value || '') : '');
            }
            if (cls !== '') assignOwn(attrs, 'class', cls);
          } else if (classRead.ok && typeof classRead.value === 'string' && classRead.value !== '') {
            assignOwn(attrs, 'class', classRead.value);
          }
          const disRead = safeRead(node, 'disabled');
          if (disRead.ok && disRead.value !== undefined && disRead.value !== false) assignOwn(attrs, 'disabled', safeString(disRead.value));
          const chkRead = safeRead(node, 'checked');
          if (chkRead.ok && chkRead.value !== undefined && chkRead.value !== false) assignOwn(attrs, 'checked', safeString(chkRead.value));
        }
      }
      if (Object.keys(attrs).length > 0) out.attrs = attrs;
    }

    const style = snapshotStyle(node);
    if (style && Object.keys(style).length > 0) out.style = style;

    const childrenRead = safeRead(node, 'children');
    const rawChildren = (childrenRead.ok && Array.isArray(childrenRead.value)) ? childrenRead.value : [];
    let textValue;
    const tcRead = safeRead(node, 'textContent');
    const textRead = safeRead(node, 'text');
    if (tcRead.ok && typeof tcRead.value === 'string') textValue = tcRead.value;
    else if (textRead.ok && typeof textRead.value === 'string' && rawChildren.length === 0) textValue = textRead.value;

    const children = [];
    for (const childNode of rawChildren) {
      const childSnap = visit(childNode, depth + 1);
      if (childSnap !== null && childSnap !== undefined) children.push(childSnap);
    }
    out.children = children;
    if (children.length === 0 && textValue !== undefined && textValue !== '') {
      out.text = textValue;
    } else if (textValue !== undefined && textRead.ok && typeof textRead.value === 'string' && children.length === 0) {
      out.text = textValue;
    }

    const stRead = safeRead(node, 'scrollTop');
    if (stRead.ok && typeof stRead.value === 'number' && stRead.value !== 0) out.scrollTop = normalizeNumber(stRead.value);
    const slRead = safeRead(node, 'scrollLeft');
    if (slRead.ok && typeof slRead.value === 'number' && slRead.value !== 0) out.scrollLeft = normalizeNumber(slRead.value);

    if (visibleOnly) {
      const hidden = isHiddenNode(node, style, attrs);
      if (hidden && children.length === 0 && !out.text) return null;
      out.visible = !hidden;
    }
    return out;
    } finally {
      ancestors.delete(node);
    }
  }

  function snapshotStyle(node) {
    const out = {};
    const styleRead = safeRead(node, 'style');
    const style = styleRead.ok ? styleRead.value : undefined;
    if (style && typeof style === 'object') {
      const gpvRead = safeRead(style, 'getPropertyValue');
      const lenRead = safeRead(style, 'length');
      if (gpvRead.ok && typeof gpvRead.value === 'function' && lenRead.ok && typeof lenRead.value === 'number') {
        const len = Math.min(lenRead.value, 1000);
        for (let i = 0; i < len; i += 1) {
          let prop;
          try { prop = style[i]; } catch { continue; }
          if (typeof prop !== 'string' || prop === '') continue;
          let v;
          try { v = gpvRead.value.call(style, prop); } catch { continue; }
          assignOwn(out, prop, safeString(v));
        }
      } else {
        for (const key of safeOwnKeys(style).sort(codeUnitCompare)) {
          const vr = safeRead(style, key);
          if (!vr.ok) continue;
          if (typeof vr.value === 'string' || typeof vr.value === 'number') assignOwn(out, key, safeString(vr.value));
        }
      }
    } else if (styleRead.ok && typeof styleRead.value === 'string' && styleRead.value !== '') {
      out.cssText = styleRead.value;
    }
    return out;
  }

  function isHiddenNode(node, style, attrs) {
    const hiddenRead = safeRead(node, 'hidden');
    if (hiddenRead.ok && hiddenRead.value === true) return true;
    if (attrs && (attrs['aria-hidden'] === 'true' || safeHasOwn(attrs, 'hidden'))) return true;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
    return false;
  }

  return visit(root, 0);
}

export function collectVisibleTexts(root) {
  const out = [];
  const ancestors = new Set();
  const visit = (node, hiddenAncestor, depth) => {
    if (depth > MAX_TREE_DEPTH) return;
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (!hiddenAncestor && node.trim() !== '') out.push(node);
      return;
    }
    if (typeof node !== 'object') return;
    if (ancestors.has(node)) return;
    ancestors.add(node);
    try {
    const tagRead = safeRead(node, 'tag');
    const tagNameRead = safeRead(node, 'tagName');
    const typeRead = safeRead(node, 'type');
    const nodeTypeRead = safeRead(node, 'nodeType');
    const tag = safeString((tagRead.ok && tagRead.value) || (tagNameRead.ok && tagNameRead.value) || (typeRead.ok && typeRead.value) || '').toLowerCase();
    const isTextNode = tag === '#text' || tag === 'text' || (nodeTypeRead.ok && nodeTypeRead.value === 3) || (typeRead.ok && typeRead.value === 'text');
    if (isTextNode) {
      const t1 = safeRead(node, 'text');
      const t2 = safeRead(node, 'nodeValue');
      const t3 = safeRead(node, 'textContent');
      const text = (t1.ok && t1.value !== undefined) ? t1.value : (t2.ok && t2.value !== undefined ? t2.value : (t3.ok ? t3.value : undefined));
      const s = safeString(text == null ? '' : text);
      if (!hiddenAncestor && s.trim() !== '') out.push(s);
      return;
    }
    const styleRead = safeRead(node, 'style');
    const styleRaw = styleRead.ok ? styleRead.value : null;
    const style = (styleRaw && typeof styleRaw === 'object') ? styleRaw : null;
    const attrsRead = safeRead(node, 'attrs');
    const attributesRead = safeRead(node, 'attributes');
    const attrs = (attrsRead.ok && attrsRead.value) || (attributesRead.ok && attributesRead.value) || null;
    const hiddenRead = safeRead(node, 'hidden');
    let displayVal;
    let visibilityVal;
    if (style) {
      const d = safeRead(style, 'display');
      if (d.ok) displayVal = d.value;
      const v = safeRead(style, 'visibility');
      if (v.ok) visibilityVal = v.value;
    }
    let attrsHidden = false;
    if (attrs && typeof attrs === 'object') {
      attrsHidden = safeHasOwn(attrs, 'hidden') || (safeRead(attrs, 'aria-hidden').ok && safeRead(attrs, 'aria-hidden').value === 'true');
    }
    const hidden = hiddenAncestor
      || (hiddenRead.ok && hiddenRead.value === true)
      || attrsHidden
      || displayVal === 'none' || visibilityVal === 'hidden';
    const childrenRead = safeRead(node, 'children');
    const children = (childrenRead.ok && Array.isArray(childrenRead.value)) ? childrenRead.value : [];
    const tcRead = safeRead(node, 'textContent');
    if (tcRead.ok && typeof tcRead.value === 'string' && children.length === 0 && !hidden && tcRead.value.trim() !== '') {
      out.push(tcRead.value);
      return;
    }
    for (const child of children) visit(child, hidden, depth + 1);
    } finally {
      ancestors.delete(node);
    }
  };
  visit(root, false, 0);
  return out;
}

function plainObjectOrEmpty(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  for (const k of safeOwnKeys(value)) {
    const r = safeRead(value, k);
    if (r.ok) assignOwn(out, k, r.value);
  }
  return out;
}

function infoObjectOrEmpty(value) {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object') return {};
  if (isPlainObject(value)) return plainObjectOrEmpty(value);
  const out = {};
  for (const k of safeOwnKeys(value)) {
    const r = safeRead(value, k);
    if (r.ok) assignOwn(out, k, r.value);
  }
  return out;
}

export function createP0Recorder(options = {}) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const ignoredRead = safeRead(opts, 'ignoredFields');
  const ignoredFields = (ignoredRead.ok && Array.isArray(ignoredRead.value)) ? ignoredRead.value.slice() : [];
  const tsRead = safeRead(opts, 'ignoreTimestampFields');
  const ignoreTs = tsRead.ok && tsRead.value === true;
  const events = [];
  const components = new Map();
  const counters = { recorded: 0, normalizedDroppedTimestamps: 0 };

  function record(eventOrName, payload) {
    let raw;
    if (typeof eventOrName === 'string') {
      const base = isPlainObject(payload) ? plainObjectOrEmpty(payload) : (payload !== undefined ? { value: payload } : {});
      raw = {};
      for (const k of Object.keys(base)) assignOwn(raw, k, base[k]);
      raw.event = eventOrName;
    } else if (isPlainObject(eventOrName)) {
      raw = plainObjectOrEmpty(eventOrName);
    } else {
      throw new TypeError('P0Recorder.record: expected event name string or plain object');
    }
    if (ignoreTs && (safeHasOwn(raw, 'timestamp') || safeHasOwn(raw, 'now') || safeHasOwn(raw, 'ts'))) {
      const hasVal = ['timestamp', 'now', 'ts'].some((k) => safeRead(raw, k).ok && safeRead(raw, k).value !== undefined);
      if (hasVal) counters.normalizedDroppedTimestamps += 1;
    }
    const canonical = canonicalizeEvent(raw, { ignoredFields, ignoreTimestampFields: ignoreTs });
    events.push(canonical);
    counters.recorded += 1;
    return canonical;
  }

  function recordMount(componentKey, info = {}) {
    const key = safeString(componentKey);
    const infoObj = infoObjectOrEmpty(info);
    const visRead = safeRead(infoObj, 'visible');
    const modeRead = safeRead(infoObj, 'mode');
    components.set(key, { mounted: true, visible: !(visRead.ok && visRead.value === false), mode: (modeRead.ok && modeRead.value) || 'native' });
    const payload = {};
    for (const k of Object.keys(infoObj)) assignOwn(payload, k, infoObj[k]);
    assignOwn(payload, 'componentKey', key);
    assignOwn(payload, 'mounted', true);
    return record('mount', payload);
  }

  function recordUnmount(componentKey, info = {}) {
    const key = safeString(componentKey);
    const infoObj = infoObjectOrEmpty(info);
    components.set(key, { mounted: false, visible: false, mode: 'off' });
    const payload = {};
    for (const k of Object.keys(infoObj)) assignOwn(payload, k, infoObj[k]);
    assignOwn(payload, 'componentKey', key);
    assignOwn(payload, 'mounted', false);
    return record('unmount', payload);
  }

  function recordVisibility(componentKey, visible, info = {}) {
    const key = safeString(componentKey);
    const infoObj = infoObjectOrEmpty(info);
    const prev = components.get(key) || { mounted: true, mode: 'native' };
    components.set(key, { ...prev, visible: Boolean(visible) });
    const payload = {};
    for (const k of Object.keys(infoObj)) assignOwn(payload, k, infoObj[k]);
    assignOwn(payload, 'componentKey', key);
    assignOwn(payload, 'visible', Boolean(visible));
    return record('visibility', payload);
  }

  function recordAssertion(name, pass, details) {
    const payload = { assertion: safeString(name), pass: Boolean(pass) };
    if (details !== undefined) payload.details = details;
    return record('assert', payload);
  }

  function recordSnapshot(snapshotInfo = {}) {
    const info = (snapshotInfo !== null && typeof snapshotInfo === 'object') ? snapshotInfo : {};
    const entry = { event: 'snapshot' };
    const treeRead = safeRead(info, 'tree');
    const domRead = safeRead(info, 'dom');
    const treeVal = treeRead.ok ? treeRead.value : undefined;
    const domVal = domRead.ok ? domRead.value : undefined;
    const hasTree = treeVal !== undefined;
    const hasDom = domVal !== undefined;
    if (hasTree) entry.tree = snapshotP0Tree(treeVal);
    else if (hasDom) entry.tree = snapshotP0Tree(domVal);
    const vtRead = safeRead(info, 'visibleTexts');
    if (vtRead.ok && vtRead.value !== undefined) {
      const vl = [];
      try {
        if (vtRead.value && typeof vtRead.value === 'object' && typeof vtRead.value[Symbol.iterator] === 'function') {
          for (const item of vtRead.value) vl.push(safeString(item));
        } else if (Array.isArray(vtRead.value)) {
          for (const item of vtRead.value) vl.push(safeString(item));
        }
      } catch { /* keep collected prefix */ }
      entry.visibleTexts = vl;
    } else if (hasTree || hasDom) {
      entry.visibleTexts = collectVisibleTexts(hasTree ? treeVal : domVal);
    }
    const assertionsRead = safeRead(info, 'assertions');
    if (assertionsRead.ok && assertionsRead.value !== undefined) entry.assertions = assertionsRead.value;
    const stateRead = safeRead(info, 'state');
    if (stateRead.ok && stateRead.value !== undefined) entry.state = stateRead.value;
    const labelRead = safeRead(info, 'label');
    if (labelRead.ok && labelRead.value !== undefined) entry.label = safeString(labelRead.value);
    const canonical = canonicalizeEvent(entry, { ignoredFields, ignoreTimestampFields: ignoreTs });
    events.push(canonical);
    counters.recorded += 1;
    return canonical;
  }

  function recordDomSnapshot(componentKey, root, info = {}) {
    const infoObj = infoObjectOrEmpty(info);
    const payload = {
      componentKey: componentKey !== undefined ? safeString(componentKey) : 'root',
      tree: snapshotP0Tree(root),
      visibleTexts: collectVisibleTexts(root),
    };
    const stateRead2 = safeRead(infoObj, 'state');
    if (stateRead2.ok && stateRead2.value !== undefined) payload.state = stateRead2.value;
    const assertionsRead2 = safeRead(infoObj, 'assertions');
    if (assertionsRead2.ok && assertionsRead2.value !== undefined) payload.assertions = assertionsRead2.value;
    const labelRead2 = safeRead(infoObj, 'label');
    if (labelRead2.ok && labelRead2.value !== undefined) payload.label = labelRead2.value;
    return record('dom-snapshot', payload);
  }

  return {
    record,
    push: record,
    log: record,
    recordEvent: record,
    recordMount,
    recordUnmount,
    recordVisibility,
    recordAssertion,
    recordSnapshot,
    recordDomSnapshot,
    get events() {
      return events.map((item) => {
        try {
          return JSON.parse(JSON.stringify(item));
        } catch {
          return item;
        }
      });
    },
    get length() {
      return events.length;
    },
    componentStates() {
      const out = {};
      for (const key of Array.from(components.keys()).sort(codeUnitCompare)) {
        const state = components.get(key);
        const copy = {};
        if (state && typeof state === 'object') {
          for (const k of Object.keys(state)) {
            const r = safeRead(state, k);
            if (r.ok) assignOwn(copy, k, r.value);
          }
        }
        assignOwn(out, key, copy);
      }
      return out;
    },
    clear() {
      events.length = 0;
      components.clear();
      counters.recorded = 0;
      counters.normalizedDroppedTimestamps = 0;
    },
    snapshot() {
      return this.events;
    },
    toJSON() {
      return this.events;
    },
  };
}

export function runDualSimulation(options = {}) {
  const opts = (options !== null && typeof options === 'object') ? options : {};
  const readOpt = (k) => { const r = safeRead(opts, k); return r.ok ? r.value : undefined; };
  const operations = readOpt('operations') || readOpt('steps') || readOpt('sequence');
  if (!Array.isArray(operations)) {
    throw new TypeError('runDualSimulation: options.operations (array) is required');
  }
  const runReference = readOpt('runReference');
  const runCandidate = readOpt('runCandidate');
  if (typeof runReference !== 'function' || typeof runCandidate !== 'function') {
    throw new TypeError('runDualSimulation: both runReference(ctx) and runCandidate(ctx) functions are required');
  }

  const recorderOptions = readOpt('recorderOptions');
  const referenceRecorder = readOpt('referenceRecorder') || createP0Recorder(recorderOptions);
  const candidateRecorder = readOpt('candidateRecorder') || createP0Recorder(recorderOptions);
  const compareHook = readOpt('compareHook');
  const traceOptions = readOpt('traceOptions');

  const referenceResult = runReference({
    operations,
    recorder: referenceRecorder,
    emit: referenceRecorder.record,
    compareHook,
  });
  const candidateResult = runCandidate({
    operations,
    recorder: candidateRecorder,
    emit: candidateRecorder.record,
    compareHook,
  });

  const extractEvents = (result, recorder) => {
    const fallback = () => {
      try { return recorder.events; } catch { return []; }
    };
    if (!result || (typeof result !== 'object' && typeof result !== 'function')) return fallback();
    const eventsRead = safeRead(result, 'events');
    if (eventsRead.ok && Array.isArray(eventsRead.value) && eventsRead.value.length > 0) return eventsRead.value;
    const overrideRead = safeRead(result, 'recorderOverride');
    if (overrideRead.ok && overrideRead.value && typeof overrideRead.value === 'object') {
      const ovEvents = safeRead(overrideRead.value, 'events');
      if (ovEvents.ok && ovEvents.value !== undefined) return ovEvents.value;
    }
    const recRead = safeRead(result, 'recorder');
    if (recRead.ok && recRead.value && typeof recRead.value === 'object' && recRead.value !== recorder) {
      const recEvents = safeRead(recRead.value, 'events');
      if (recEvents.ok && recEvents.value !== undefined) return recEvents.value;
    }
    return fallback();
  };
  const refEvents = extractEvents(referenceResult, referenceRecorder);
  const candEvents = extractEvents(candidateResult, candidateRecorder);
  const traceComparison = compareP0Traces(refEvents, candEvents, traceOptions);

  let stateComparison = { pass: true, mismatches: [] };
  const compareStateRead = safeRead(opts, 'compareState');
  if (compareStateRead.ok && compareStateRead.value) {
    const refStateOverride = readOpt('referenceState');
    const candStateOverride = readOpt('candidateState');
    const resultState = (res) => {
      if (!res || (typeof res !== 'object' && typeof res !== 'function')) return res;
      const sr = safeRead(res, 'state');
      return (sr.ok && sr.value !== undefined) ? sr.value : res;
    };
    const refState = refStateOverride !== undefined ? refStateOverride : resultState(referenceResult);
    const candState = candStateOverride !== undefined ? candStateOverride : resultState(candidateResult);
    const refCanon = canonicalValue(refState, new Set(DEFAULT_IGNORED_KEYS), 0, true, null);
    const candCanon = canonicalValue(candState, new Set(DEFAULT_IGNORED_KEYS), 0, true, null);
    const equal = isEqualCanonical(refCanon, candCanon);
    const diffs = equal ? [] : [findFirstDifference(refCanon, candCanon, 'state')];
    stateComparison = {
      pass: equal,
      mismatches: diffs.filter(Boolean).map((d) => ({
        expected: refCanon,
        actual: candCanon,
        reason: d.reason,
        path: d.path,
      })),
    };
  }

  return {
    pass: traceComparison.pass && stateComparison.pass,
    passRate: traceComparison.passRate,
    traceComparison,
    stateComparison,
    referenceTrace: refEvents,
    candidateTrace: candEvents,
    referenceResult,
    candidateResult,
  };
}

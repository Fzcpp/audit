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
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isTypedArray(value) {
  return ArrayBuffer.isView(value) && !(value instanceof DataView);
}

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeNumber(value) {
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return '[NaN]';
    return value > 0 ? '[Infinity]' : '[-Infinity]';
  }
  if (Object.is(value, -0)) return 0;
  if (Math.abs(value) < 1e-9) return 0;
  return Math.round(value * 1e6) / 1e6;
}

function canonicalValue(value, ignoredSet, depth = 0, isRoot = false, ignoredExactPaths = null, path = '') {
  if (depth > 64) throw new Error('trace value nesting exceeds max depth (64)');
  if (value === undefined) return null;
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return normalizeNumber(value);
  if (type === 'bigint') return String(value);
  if (type === 'function') return `[fn:${value.name || 'anonymous'}]`;
  if (type === 'symbol') return String(value);
  if (isTypedArray(value)) {
    return Array.from(value, (item, idx) => canonicalValue(item, ignoredSet, depth + 1, false, ignoredExactPaths, `${path}[${idx}]`));
  }
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (Array.isArray(value)) {
    return value.map((item, idx) => canonicalValue(item, ignoredSet, depth + 1, false, ignoredExactPaths, `${path}[${idx}]`));
  }
  if (value instanceof Map) {
    const entries = [];
    for (const [k, v] of value.entries()) {
      entries.push([
        canonicalValue(k, ignoredSet, depth + 1, false, ignoredExactPaths),
        canonicalValue(v, ignoredSet, depth + 1, false, ignoredExactPaths),
      ]);
    }
    entries.sort((a, b) => codeUnitCompare(JSON.stringify(a[0]), JSON.stringify(b[0])));
    return { __map__: entries };
  }
  if (value instanceof Set) {
    const items = Array.from(value, (item) => canonicalValue(item, ignoredSet, depth + 1, false, ignoredExactPaths));
    items.sort((a, b) => codeUnitCompare(JSON.stringify(a), JSON.stringify(b)));
    return { __set__: items };
  }
  const out = {};
  const keys = Object.keys(value).sort(codeUnitCompare);
  for (const rawKey of keys) {
    const childPath = path ? `${path}.${rawKey}` : rawKey;
    if (ignoredSet.has(rawKey)) {
      // Explicit caller ignore fields apply everywhere; DEFAULT_IGNORED_KEYS apply everywhere (perf-only).
      continue;
    }
    if (ignoredExactPaths && ignoredExactPaths.has(childPath)) continue;
    const mappedKey = isRoot ? (TOP_LEVEL_FIELD_ALIASES[rawKey] || rawKey) : rawKey;
    const item = value[rawKey];
    if (item === undefined) continue;
    // Prevent a top-level alias from clobbering an already-present canonical key (e.g. explicit text wins over textContent).
    if (mappedKey !== rawKey && Object.prototype.hasOwnProperty.call(value, mappedKey)) continue;
    out[mappedKey] = canonicalValue(item, ignoredSet, depth + 1, false, ignoredExactPaths, childPath);
  }
  return out;
}

function canonicalizeEvent(event, options = {}) {
  const ignored = new Set(DEFAULT_IGNORED_KEYS);
  if (Array.isArray(options.ignoredFields)) {
    for (const key of options.ignoredFields) ignored.add(String(key));
  }
  if (options.ignoreTimestampFields === true) {
    for (const key of TIMESTAMP_KEYS) ignored.add(key);
  }
  // Optional explicit dotted paths to ignore only at specific locations (never recursive by accident).
  const ignoredExactPaths = new Set(Array.isArray(options.ignoredPaths) ? options.ignoredPaths.map(String) : []);

  if (typeof event === 'string') return { event: EVENT_ALIASES[event] || event };
  if (event === null || typeof event !== 'object' || Array.isArray(event) || !isPlainObject(event)) {
    return canonicalValue(event, ignored, 0, false, ignoredExactPaths);
  }

  const prepared = { ...event };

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
    ? (EVENT_ALIASES[token] || EVENT_ALIASES[token.toLowerCase()] || token)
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
    for (const key of Object.keys(canonical).sort(codeUnitCompare)) sorted[key] = canonical[key];
    return sorted;
  }
  return canonical;
}

function canonicalizeEvents(events, options = {}) {
  if (events === undefined || events === null) return [];
  if (!Array.isArray(events)) {
    if (typeof events[Symbol.iterator] === 'function') return Array.from(events, (e) => canonicalizeEvent(e, options));
    throw new TypeError('trace events must be an array or iterable');
  }
  return events.map((event) => canonicalizeEvent(event, options));
}

function isEqualCanonical(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!isEqualCanonical(a[i], b[i])) return false;
    }
    return true;
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    const key = ak[i];
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!isEqualCanonical(a[key], b[key])) return false;
  }
  return true;
}

function stripTolerantFields(value, tolerantSet) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => stripTolerantFields(item, tolerantSet));
  const out = {};
  for (const key of Object.keys(value)) {
    if (tolerantSet.has(key)) continue;
    out[key] = stripTolerantFields(value[key], tolerantSet);
  }
  return out;
}

function findFirstDifference(expected, actual, path = '') {
  if (isEqualCanonical(expected, actual)) return null;
  const eType = expected === null ? 'null' : Array.isArray(expected) ? 'array' : typeof expected;
  const aType = actual === null ? 'null' : Array.isArray(actual) ? 'array' : typeof actual;
  if (eType !== aType || expected === null || actual === null) {
    return { path: path || '$', reason: `value-type-or-null-mismatch (${eType} vs ${aType})` };
  }
  if (typeof expected !== 'object') {
    return { path: path || '$', reason: `value-mismatch (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})` };
  }
  if (Array.isArray(expected)) {
    if (expected.length !== actual.length) {
      return {
        path: path ? `${path}.length` : 'length',
        reason: `array-length-mismatch (expected ${expected.length}, got ${actual.length})`,
      };
    }
    for (let i = 0; i < expected.length; i += 1) {
      const diff = findFirstDifference(expected[i], actual[i], `${path}[${i}]`);
      if (diff) return diff;
    }
  }
  const eKeys = Object.keys(expected);
  const aKeys = Object.keys(actual);
  for (const key of eKeys) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) {
      return { path: path ? `${path}.${key}` : key, reason: `missing-field '${key}' in actual` };
    }
  }
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(expected, key)) {
      return { path: path ? `${path}.${key}` : key, reason: `unexpected-field '${key}' in actual` };
    }
  }
  for (const key of eKeys) {
    const diff = findFirstDifference(expected[key], actual[key], path ? `${path}.${key}` : key);
    if (diff) return diff;
  }
  return { path: path || '$', reason: 'value-mismatch' };
}

function describeEventLabel(canonical) {
  if (canonical && typeof canonical === 'object' && typeof canonical.event === 'string') {
    return canonical.event;
  }
  return typeof canonical;
}

export function normalizeP0Events(events, options = {}) {
  return canonicalizeEvents(events, options);
}

export function compareP0Traces(referenceEvents, candidateEvents, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const strictOrder = opts.strictOrder !== undefined ? Boolean(opts.strictOrder) : true;
  const refCanonical = canonicalizeEvents(referenceEvents, opts);
  const candCanonical = canonicalizeEvents(candidateEvents, opts);

  const tolerantRaw = opts.tolerantFields || opts.allowNonOrderFields || opts.nonStrictFields || opts.ignoreFields;
  const tolerantSet = new Set(Array.isArray(tolerantRaw) ? tolerantRaw.map(String) : []);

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
  const opts = options && typeof options === 'object' ? options : {};
  const includeAttrs = opts.includeAttrs !== false;
  const visibleOnly = opts.visibleOnly === true;

  function visit(node, depth) {
    if (node === null || node === undefined) return null;
    if (typeof node === 'string') {
      return { type: 'text', text: node };
    }
    if (Array.isArray(node)) {
      const children = [];
      for (const item of node) {
        const child = visit(item, depth + 1);
        if (child !== null) children.push(child);
      }
      return children;
    }
    if (typeof node !== 'object') return String(node);

    const tag = node.tag || node.tagName || node.type || 'div';
    if (tag === '#text' || tag === 'text' || node.nodeType === 3 || node.type === 'text') {
      const text = node.text !== undefined ? node.text : (node.nodeValue !== undefined ? node.nodeValue : node.textContent);
      return { type: 'text', text: String(text == null ? '' : text) };
    }

    const out = {
      tag: String(tag).toLowerCase(),
    };
    if (typeof node.id === 'string' && node.id !== '') out.id = node.id;
    else if (node.attrs && typeof node.attrs.id === 'string') out.id = node.attrs.id;
    else if (node.attributes && typeof node.attributes.id === 'string') out.id = node.attributes.id;

    const attrsRaw = node.attrs || node.attributes;
    if (includeAttrs) {
      const attrs = {};
      if (attrsRaw && typeof attrsRaw === 'object') {
        const keys = Object.keys(attrsRaw).sort(codeUnitCompare);
        for (const key of keys) {
          if (key === 'id') continue;
          attrs[key] = String(attrsRaw[key]);
        }
      } else if (typeof node.getAttribute === 'function') {
        if (typeof node.getAttributeNames === 'function') {
          const names = node.getAttributeNames().slice().sort(codeUnitCompare);
          for (const name of names) {
            if (name === 'id') continue;
            const value = node.getAttribute(name);
            if (value !== null && value !== undefined) attrs[name] = String(value);
          }
        } else {
          for (const name of ['class', 'data-state', 'aria-hidden', 'role', 'title', 'disabled']) {
            const value = node.getAttribute(name);
            if (value !== null && value !== undefined) attrs[name] = String(value);
          }
        }
      } else {
        if (node.className !== undefined && node.className !== '') {
          attrs.class = typeof node.className === 'string' ? node.className : String(node.className.baseVal || '');
        } else if (typeof node.class === 'string' && node.class !== '') {
          attrs.class = node.class;
        }
        if (node.disabled !== undefined && node.disabled !== false) attrs.disabled = String(node.disabled);
        if (node.checked !== undefined && node.checked !== false) attrs.checked = String(node.checked);
      }
      if (Object.keys(attrs).length > 0) out.attrs = attrs;
    }

    const style = snapshotStyle(node);
    if (style && Object.keys(style).length > 0) out.style = style;

    let textValue;
    if (typeof node.textContent === 'string') textValue = node.textContent;
    else if (typeof node.text === 'string' && (!Array.isArray(node.children) || node.children.length === 0)) textValue = node.text;

    const rawChildren = Array.isArray(node.children) ? node.children : [];
    const children = [];
    for (const childNode of rawChildren) {
      const childSnap = visit(childNode, depth + 1);
      if (childSnap !== null) children.push(childSnap);
    }
    out.children = children;
    if (children.length === 0 && textValue !== undefined && textValue !== '') {
      out.text = textValue;
    } else if (textValue !== undefined && typeof node.text === 'string' && children.length === 0) {
      out.text = textValue;
    }

    if (typeof node.scrollTop === 'number' && node.scrollTop !== 0) out.scrollTop = normalizeNumber(node.scrollTop);
    if (typeof node.scrollLeft === 'number' && node.scrollLeft !== 0) out.scrollLeft = normalizeNumber(node.scrollLeft);

    if (visibleOnly) {
      const hidden = isHiddenNode(node, style, attrs);
      if (hidden && children.length === 0 && !out.text) return null;
      out.visible = !hidden;
    }
    return out;
  }

  function snapshotStyle(node) {
    const out = {};
    const style = node.style;
    if (style && typeof style === 'object') {
      if (typeof style.getPropertyValue === 'function' && typeof style.length === 'number') {
        for (let i = 0; i < style.length; i += 1) {
          const prop = style[i];
          out[prop] = String(style.getPropertyValue(prop));
        }
      } else {
        for (const key of Object.keys(style).sort(codeUnitCompare)) {
          const value = style[key];
          if (typeof value === 'string' || typeof value === 'number') out[key] = String(value);
        }
      }
    } else if (typeof node.style === 'string' && node.style !== '') {
      out.cssText = node.style;
    }
    return out;
  }

  function isHiddenNode(node, style, attrs) {
    if (node.hidden === true) return true;
    if (attrs && (attrs['aria-hidden'] === 'true' || attrs.hidden !== undefined)) return true;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
    return false;
  }

  return visit(root, 0);
}

export function collectVisibleTexts(root) {
  const out = [];
  const visit = (node, hiddenAncestor) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (!hiddenAncestor && node.trim() !== '') out.push(node);
      return;
    }
    if (typeof node !== 'object') return;
    const tag = String(node.tag || node.tagName || node.type || '').toLowerCase();
    const isTextNode = tag === '#text' || tag === 'text' || node.nodeType === 3 || node.type === 'text';
    if (isTextNode) {
      const text = node.text !== undefined ? node.text : (node.nodeValue !== undefined ? node.nodeValue : node.textContent);
      const s = String(text == null ? '' : text);
      if (!hiddenAncestor && s.trim() !== '') out.push(s);
      return;
    }
    const style = node.style && typeof node.style === 'object' ? node.style : null;
    const attrs = node.attrs || node.attributes || null;
    const hidden = hiddenAncestor
      || node.hidden === true
      || (attrs && (attrs.hidden !== undefined || attrs['aria-hidden'] === 'true'))
      || (style && (style.display === 'none' || style.visibility === 'hidden'));
    if (typeof node.textContent === 'string' && (!Array.isArray(node.children) || node.children.length === 0) && !hidden && node.textContent.trim() !== '') {
      out.push(node.textContent);
      return;
    }
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) visit(child, hidden);
  };
  visit(root, false);
  return out;
}

export function createP0Recorder(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const ignoredFields = Array.isArray(opts.ignoredFields) ? opts.ignoredFields.slice() : [];
  const events = [];
  const components = new Map();
  const counters = { recorded: 0, normalizedDroppedTimestamps: 0 };

  function record(eventOrName, payload) {
    let raw;
    if (typeof eventOrName === 'string') {
      raw = { ...(isPlainObject(payload) ? payload : (payload !== undefined ? { value: payload } : {})), event: eventOrName };
    } else if (isPlainObject(eventOrName)) {
      raw = { ...eventOrName };
    } else {
      throw new TypeError('P0Recorder.record: expected event name string or plain object');
    }
    if (opts.ignoreTimestampFields === true && (raw.timestamp !== undefined || raw.now !== undefined || raw.ts !== undefined)) {
      counters.normalizedDroppedTimestamps += 1;
    }
    const canonical = canonicalizeEvent(raw, { ignoredFields, ignoreTimestampFields: opts.ignoreTimestampFields });
    events.push(canonical);
    counters.recorded += 1;
    return canonical;
  }

  function recordMount(componentKey, info = {}) {
    const key = String(componentKey);
    components.set(key, { mounted: true, visible: info.visible !== false, mode: info.mode || 'native' });
    return record('mount', { componentKey: key, mounted: true, ...info });
  }

  function recordUnmount(componentKey, info = {}) {
    const key = String(componentKey);
    components.set(key, { mounted: false, visible: false, mode: 'off' });
    return record('unmount', { componentKey: key, mounted: false, ...info });
  }

  function recordVisibility(componentKey, visible, info = {}) {
    const key = String(componentKey);
    const prev = components.get(key) || { mounted: true, mode: 'native' };
    components.set(key, { ...prev, visible: Boolean(visible) });
    return record('visibility', { componentKey: key, visible: Boolean(visible), ...info });
  }

  function recordAssertion(name, pass, details) {
    return record('assert', {
      assertion: String(name),
      pass: Boolean(pass),
      ...(details !== undefined ? { details } : {}),
    });
  }

  function recordSnapshot(snapshotInfo = {}) {
    const entry = { event: 'snapshot' };
    if (snapshotInfo.tree !== undefined) entry.tree = snapshotP0Tree(snapshotInfo.tree);
    else if (snapshotInfo.dom !== undefined) entry.tree = snapshotP0Tree(snapshotInfo.dom);
    if (snapshotInfo.visibleTexts !== undefined) entry.visibleTexts = Array.from(snapshotInfo.visibleTexts).map(String);
    else if (snapshotInfo.tree !== undefined || snapshotInfo.dom !== undefined) {
      entry.visibleTexts = collectVisibleTexts(snapshotInfo.tree || snapshotInfo.dom);
    }
    if (snapshotInfo.assertions !== undefined) entry.assertions = snapshotInfo.assertions;
    if (snapshotInfo.state !== undefined) entry.state = snapshotInfo.state;
    if (snapshotInfo.label !== undefined) entry.label = String(snapshotInfo.label);
    const canonical = canonicalizeEvent(entry, { ignoredFields, ignoreTimestampFields: opts.ignoreTimestampFields });
    events.push(canonical);
    counters.recorded += 1;
    return canonical;
  }

  function recordDomSnapshot(componentKey, root, info = {}) {
    return record('dom-snapshot', {
      componentKey: componentKey !== undefined ? String(componentKey) : 'root',
      tree: snapshotP0Tree(root),
      visibleTexts: collectVisibleTexts(root),
      ...(info.state !== undefined ? { state: info.state } : {}),
      ...(info.assertions !== undefined ? { assertions: info.assertions } : {}),
      ...(info.label !== undefined ? { label: info.label } : {}),
    });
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
      return events.map((item) => JSON.parse(JSON.stringify(item)));
    },
    get length() {
      return events.length;
    },
    componentStates() {
      const out = {};
      for (const key of Array.from(components.keys()).sort(codeUnitCompare)) {
        out[key] = { ...components.get(key) };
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
  const opts = options && typeof options === 'object' ? options : {};
  const operations = opts.operations || opts.steps || opts.sequence;
  if (!Array.isArray(operations)) {
    throw new TypeError('runDualSimulation: options.operations (array) is required');
  }
  if (typeof opts.runReference !== 'function' || typeof opts.runCandidate !== 'function') {
    throw new TypeError('runDualSimulation: both runReference(ctx) and runCandidate(ctx) functions are required');
  }

  const referenceRecorder = opts.referenceRecorder || createP0Recorder(opts.recorderOptions);
  const candidateRecorder = opts.candidateRecorder || createP0Recorder(opts.recorderOptions);

  const referenceResult = opts.runReference({
    operations,
    recorder: referenceRecorder,
    emit: referenceRecorder.record,
    compareHook: opts.compareHook,
  });
  const candidateResult = opts.runCandidate({
    operations,
    recorder: candidateRecorder,
    emit: candidateRecorder.record,
    compareHook: opts.compareHook,
  });

  const extractEvents = (result, recorder) => {
    if (result && Array.isArray(result.events) && result.events.length > 0) return result.events;
    if (result && result.recorderOverride && typeof result.recorderOverride.events !== 'undefined') return result.recorderOverride.events;
    if (result && result.recorder && typeof result.recorder.events !== 'undefined' && result.recorder !== recorder) return result.recorder.events;
    return recorder.events;
  };
  const traceComparison = compareP0Traces(
    extractEvents(referenceResult, referenceRecorder),
    extractEvents(candidateResult, candidateRecorder),
    opts.traceOptions,
  );

  let stateComparison = { pass: true, mismatches: [] };
  if (opts.compareState) {
    const refState = opts.referenceState !== undefined ? opts.referenceState : (referenceResult && referenceResult.state !== undefined ? referenceResult.state : referenceResult);
    const candState = opts.candidateState !== undefined ? opts.candidateState : (candidateResult && candidateResult.state !== undefined ? candidateResult.state : candidateResult);
    const canonOpts = opts.traceOptions || {};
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
    referenceTrace: extractEvents(referenceResult, referenceRecorder),
    candidateTrace: extractEvents(candidateResult, candidateRecorder),
    referenceResult,
    candidateResult,
  };
}

// innerHTML keyed-reconcile bridge + bounded same-frame write coalescing.
// Pure JS: no Node builtins, no DOM globals, never reads element.innerHTML to form keys.
//
// Why typora tree.js at c8b2f04 is wrong (05-DOM-BRIDGE §3.2, §4.4–§4.5):
// - `set innerHTML` (tree.js:4461-4486) runs `this.textContent = ''` FIRST (destroying
//   all existing UINode object identities, child `_listeners` and `dataset` continuity)
//   and then `parseFragment(html)` + `appendChild` for every node. Second identical-
//   structure write rebuilds every node from scratch.
// - `get innerHTML` (tree.js:4460) returns `this.textContent` (plain text), so using
//   it to build a structure key confuses `<span>a</span>` with `<div>a</div>`. This
//   bridge NEVER reads `element.innerHTML` to construct cache keys.
// - Raw `parseFragment` leaves HTML entities undecoded, splits `style` on every `;`
//   (breaking `url(data:image/svg+xml;...)`), ignores `SRC` case-insensitivity, and
//   calls `new UINode` instead of `document.createElement` for canvas/img. Misses here
//   deliberately return `{ handled: false, fallback: 'parseFragment' }` so the host's
//   original parser/L3 path handles non-whitelisted input unchanged.
// - Same-frame coalescing (clash-royale `openDeck` calling `renderDeck` twice within
//   one synchronous task, creating 568 elements) must NEVER cross geometry reads
//   (`offsetWidth`, `getBoundingClientRect`), `focus`/`blur`, synchronous event
//   dispatch, or DOM queries. This module flushes pending net writes at every explicit
//   barrier and supports synchronous visibility by flushing on demand.
//   A failing coalesced write no longer throws out of
//   `flushAll`/schedule-flush; it is isolated as `{ handled: false, error }` in
//   the results, appended to `errors[]`, counted in `stats.errorCount`, and
//   later writes still flush (a public-contract change from the pre-hardening
//   throw-across-flush behavior).
// - Plain text / empty-string innerHTML writes short-circuit before skeleton lookup,
//   HTML parsing and reconcile (05 §8.2): `emptyClear` is strictly `=== ''` (whitespace
//   such as `'   '` stays a Text node, matching Chrome), `textOnly` is a string with
//   no `<` and no `&` (unless `callOptions.trustedPlainText === true` declares `&` already
//   decoded; `\r` is normalized to `\n` per HTML input stream rules). Non-short-circuit
//   structured writes keep `kind: 'reconcile'` and `shortCircuited: false` in results.

import {
  setAttributeGuarded,
  removeAttributeGuarded,
  setSrcGuarded,
  setOwnAttr,
} from './value-guards.mjs';
import { linkChildDirect, unlinkChildDirect } from './attach-subtree.mjs';

const INTERCEPTOR_STATE = new WeakMap();
const VIRTUAL_TREE_STATE = new WeakMap();
let virtualIdCounter = 1;
const ROOT_FALLBACK_KEY = {};

function toBridgeString(value, label) {
  if (typeof value === 'symbol') {
    throw new TypeError(`DOMString conversion: ${label} must not be a Symbol`);
  }
  try {
    return String(value);
  } catch (e) {
    throw new TypeError(`DOMString conversion: ${label} must not throw on string conversion${e && e.message ? `: ${e.message}` : ''}`, { cause: e });
  }
}

function lenPrefix(value) {
  const s = toBridgeString(value, 'key component');
  return s.length + ':' + s + '|';
}

export function encodeBridgeKey(skeletonFingerprint, targetTag, contextFingerprint, mode = 0) {
  const modeStr = typeof mode === 'symbol'
    ? (() => { throw new TypeError('DOMString conversion: mode must not be a Symbol'); })()
    : toBridgeString(mode, 'mode');
  return lenPrefix(skeletonFingerprint) + lenPrefix(targetTag) + lenPrefix(contextFingerprint) + 'm' + modeStr;
}

// Collision-free canonical skeleton string for template literal parts:
// static strings are length-prefixed; dynamic holes become positional slot tokens.
export function skeletonFromParts(strings) {
  if (!Array.isArray(strings)) throw new TypeError('skeletonFromParts: strings must be an array');
  let out = 'S';
  for (let i = 0; i < strings.length; i += 1) {
    const part = strings[i];
    let partStr;
    if (typeof part === 'symbol') {
      throw new TypeError('DOMString conversion: skeleton part must not be a Symbol');
    }
    try {
      partStr = String(part);
    } catch (e) {
      throw new TypeError(`DOMString conversion: skeleton part must not throw on string conversion${e && e.message ? `: ${e.message}` : ''}`, { cause: e });
    }
    out += 'T' + partStr.length + ':' + partStr + '|';
    if (i < strings.length - 1) out += 'P' + i + '|';
  }
  return out;
}

function safeReadProp(obj, prop) {
  try {
    return obj != null ? obj[prop] : undefined;
  } catch {
    return undefined;
  }
}

function isTemplateStringsArray(value) {
  return Array.isArray(value) && (safeReadProp(value, 'raw') !== undefined || value.every((x) => typeof x === 'string'));
}

function normalizeCallOptions(callOptions) {
  if (callOptions == null || (typeof callOptions !== 'object' && typeof callOptions !== 'function')) return {};
  const out = {};
  let keys = [];
  try { keys = Object.keys(callOptions); } catch { return out; }
  for (const k of keys) {
    try { out[k] = callOptions[k]; } catch { /* hostile getter reads as absent */ }
  }
  return out;
}

function stringValueOfInput(input) {
  if (typeof input === 'symbol') {
    throw new TypeError('DOMString conversion: innerHTML value must not be a Symbol');
  }
  if (input == null) return '';
  try {
    return String(input);
  } catch (e) {
    throw new TypeError(`DOMString conversion: innerHTML value must not throw on string conversion${e && e.message ? `: ${e.message}` : ''}`, { cause: e });
  }
}

export function describeInnerHTMLInput(input, slotDataArg, callOptions = {}) {
  if (typeof input === 'symbol') {
    throw new TypeError('DOMString conversion: innerHTML value must not be a Symbol');
  }
  const opts = normalizeCallOptions(callOptions);
  if (input !== null && typeof input === 'object' && !isTemplateStringsArray(input)) {
    const stringsField = safeReadProp(input, 'strings');
    if (Array.isArray(stringsField)) {
      const values = safeReadProp(input, 'values') || safeReadProp(input, 'slotValues') || slotDataArg || [];
      const ownSkeleton = safeReadProp(input, 'skeleton');
      const ownSlotData = safeReadProp(input, 'slotData');
      return {
        skeleton: ownSkeleton !== undefined ? ownSkeleton : skeletonFromParts(stringsField),
        slotData: ownSlotData !== undefined ? ownSlotData : values,
        slotValues: values,
        mode: opts.mode ?? safeReadProp(input, 'mode') ?? 0,
      };
    }
    const skeleton = safeReadProp(input, 'skeleton') !== undefined ? safeReadProp(input, 'skeleton')
      : (safeReadProp(input, 'skeletonKey') !== undefined ? safeReadProp(input, 'skeletonKey')
        : (safeReadProp(input, 'skeletonFingerprint') !== undefined ? safeReadProp(input, 'skeletonFingerprint') : undefined));
    if (skeleton !== undefined) {
      const ownSlotData = safeReadProp(input, 'slotData');
      const ownSlots = safeReadProp(input, 'slots');
      const ownSlotValues = safeReadProp(input, 'slotValues');
      const slotData = ownSlotData !== undefined ? ownSlotData
        : (ownSlots !== undefined ? ownSlots
          : (ownSlotValues !== undefined ? ownSlotValues : slotDataArg));
      return {
        skeleton,
        explicitFingerprint: safeReadProp(input, 'skeletonFingerprint'),
        slotData,
        slotValues: ownSlotValues || (Array.isArray(slotData) ? slotData : undefined),
        slotSpecs: safeReadProp(input, 'slotSpecs') || safeReadProp(input, 'slotsSpec'),
        mode: opts.mode ?? safeReadProp(input, 'mode') ?? 0,
        preEscaped: safeReadProp(input, 'preEscaped') === true,
      };
    }
  }

  if (isTemplateStringsArray(input) && (safeReadProp(input, 'raw') !== undefined || (slotDataArg !== undefined && Array.isArray(slotDataArg)))) {
    const strings = input;
    return {
      skeleton: skeletonFromParts(strings),
      slotData: slotDataArg || [],
      slotValues: slotDataArg || [],
      mode: opts.mode ?? 0,
    };
  }

  if (input !== null && typeof input === 'object' && Array.isArray(safeReadProp(input, 'slots')) && typeof safeReadProp(input, 'skeleton') === 'string') {
    return { skeleton: safeReadProp(input, 'skeleton'), slotData: safeReadProp(input, 'slots'), slotValues: safeReadProp(input, 'slots'), mode: opts.mode ?? 0 };
  }

  const stringValue = stringValueOfInput(input);
  const fast = classifyPlainStringFastPath(input, stringValue, opts);
  const base = {
    skeleton: stringValue,
    slotData: slotDataArg !== undefined ? slotDataArg : (opts.slotData !== undefined ? opts.slotData : {}),
    slotValues: opts.slotValues,
    mode: opts.mode ?? 0,
    pureStaticString: true,
    kind: fast.kind,
    handled: fast.handled,
    shortCircuited: fast.handled,
    text: fast.text,
    value: fast.text,
  };
  if (fast.handled) return base;
  return { ...base, kind: 'markup', handled: false, shortCircuited: false, reason: fast.reason };
}

function classifyPlainStringFastPath(input, stringValue, callOptions = {}) {
  if (typeof input !== 'string') {
    return { kind: 'markup', handled: false, text: stringValue, reason: 'non-string-input' };
  }
  const mode = normalizeMode(safeReadProp(callOptions, 'mode'));
  if (mode !== 0) return { kind: 'markup', handled: false, text: stringValue, reason: 'non-innerHTML-mode' };
  if (stringValue === '') {
    return { kind: 'emptyClear', handled: true, text: '', reason: null };
  }
  if (stringValue.indexOf('<') !== -1) {
    return { kind: 'markup', handled: false, text: stringValue, reason: 'contains-lt' };
  }
  if (safeReadProp(callOptions, 'trustedPlainText') !== true && stringValue.indexOf('&') !== -1) {
    return { kind: 'markup', handled: false, text: stringValue, reason: 'contains-amp' };
  }
  const text = stringValue.indexOf('\r') !== -1 ? stringValue.replace(/\r\n?/g, '\n') : stringValue;
  return { kind: 'textOnly', handled: true, text, reason: null };
}

function safeStringify(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'symbol') return fallback;
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

function skeletonFingerprintOf(desc, options) {
  if (desc && desc.explicitFingerprint !== undefined) return safeStringify(desc.explicitFingerprint, '');
  let fingerprintOf;
  try { fingerprintOf = options && options.fingerprintOf; } catch { fingerprintOf = undefined; }
  if (typeof fingerprintOf === 'function') {
    try {
      return safeStringify(fingerprintOf(desc ? desc.skeleton : undefined), '');
    } catch {
      return safeStringify(desc ? desc.skeleton : undefined, '');
    }
  }
  // Default key is the exact canonical skeleton string — zero hash-collision risk (05 §4.2).
  return safeStringify(desc ? desc.skeleton : undefined, '');
}

function contextFingerprintOfTarget(contextFingerprintOf, target, callOptions) {
  if (typeof contextFingerprintOf === 'function') {
    let v;
    try {
      v = contextFingerprintOf(target, callOptions);
    } catch {
      return '0';
    }
    if (v === undefined || v === null) return '0';
    return safeStringify(v, '0') || '0';
  }
  return '0';
}

function targetTagOf(element, callOptions) {
  const opts = callOptions && typeof callOptions === 'object' ? callOptions : {};
  let explicit;
  try { explicit = opts.targetTag; } catch { explicit = undefined; }
  if (explicit !== undefined) return safeStringify(explicit, '').toUpperCase();
  let tagName;
  try { tagName = element && element.tagName !== undefined ? element.tagName : ''; } catch { tagName = ''; }
  return safeStringify(tagName, '').toUpperCase();
}

function normalizeMode(mode) {
  if (mode === undefined || mode === null) return 0;
  if (typeof mode === 'number') return mode;
  const map = { innerHTML: 0, beforebegin: 1, afterbegin: 2, beforeend: 3, afterend: 4 };
  const s = safeStringify(mode, '');
  return map[s] !== undefined ? map[s] : s;
}

function registryLookup(registry, keyMeta) {
  const { skeletonFingerprint, skeleton, targetTag, contextFingerprint, mode, element } = keyMeta;
  if (!registry) return null;

  const lookupFn = safeReadProp(registry, 'lookup');
  if (typeof lookupFn === 'function') {
    try {
      const r = lookupFn.call(registry, {
        skeletonFingerprint,
        skeleton,
        tagName: targetTag,
        targetTag,
        contextFingerprint,
        contextKey: contextFingerprint,
        mode,
        element,
      });
      if (r) return r;
    } catch { /* hostile registry lookup degrades to container probes below */ }
  }
  const getTemplateFn = safeReadProp(registry, 'getTemplate');
  if (typeof getTemplateFn === 'function') {
    try {
      const r = getTemplateFn.call(registry, skeletonFingerprint, targetTag, contextFingerprint);
      if (r) return r;
    } catch { /* hostile registry lookup degrades to container probes below */ }
  }

  const innerKey = encodeBridgeKey(skeletonFingerprint, targetTag, contextFingerprint, normalizeMode(mode));
  const shortTagCtx = targetTag + '\u0000' + String(contextFingerprint);

  const pipeKey = skeletonFingerprint + '|' + targetTag + '|' + String(contextFingerprint);
  const pipeKeyMode = pipeKey + '|' + normalizeMode(mode);

  const getFromContainer = (container) => {
    if (!container) return null;
    const composite = (key, fullKeyMatch) => ({ record: container instanceof Map ? container.get(key) : container[key], fullKeyMatch });
    const has = (key) => container instanceof Map ? container.has(key) : Object.prototype.hasOwnProperty.call(container, key);
    for (const k of [innerKey, pipeKeyMode, pipeKey]) {
      if (has(k)) return composite(k, true);
    }
    for (const k of [skeletonFingerprint, skeleton]) {
      if (has(k)) return composite(k, false);
    }
    return null;
  };

  const direct = getFromContainer(registry);
  if (direct && direct.record) {
    // Full composite keys are collision-free, but a value-keyed bucket may still hold per-tag/ctx entries.
    if (direct.fullKeyMatch && recordMatchesContext(direct.record, targetTag, contextFingerprint, mode, true, skeletonFingerprint)) {
      return unwrapRecord(direct.record);
    }
    if (!direct.fullKeyMatch) {
      const bucket = direct.record;
      if (Array.isArray(bucket)) {
        for (const item of bucket) {
          if (recordMatchesContext(item, targetTag, contextFingerprint, mode, false, skeletonFingerprint)) return unwrapRecord(item);
        }
        return null;
      }
      if (bucket instanceof Map && !bucket.targetTag && !bucket.tagName && !bucket.contextFingerprint && !bucket.template && !bucket.plan && !bucket.root && !bucket.tag) {
        for (const inner of [targetTag + '\u0000' + String(contextFingerprint), innerKey, targetTag, String(contextFingerprint)]) {
          if (bucket.has(inner)) {
            const rec = bucket.get(inner);
            if (recordMatchesContext(rec, targetTag, contextFingerprint, mode, false, skeletonFingerprint)) return unwrapRecord(rec);
          }
        }
        for (const [, rec] of bucket) {
          if (recordMatchesContext(rec, targetTag, contextFingerprint, mode, false, skeletonFingerprint)) return unwrapRecord(rec);
        }
        return null;
      }
      if (recordMatchesContext(bucket, targetTag, contextFingerprint, mode, false, skeletonFingerprint)) {
        return unwrapRecord(bucket);
      }
    }
  }

  return null;
}

function unwrapRecord(rec) {
  if (rec && typeof rec === 'object' && rec.template && rec.keyDimensions) return rec.template;
  return rec;
}

function recordMatchesContext(rec, targetTag, contextFingerprint, mode, fullKeyMatch, expectedSkeleton) {
  if (!rec) return false;
  if (Array.isArray(rec) || typeof rec !== 'object') return false;
  if (rec.template && rec.keyDimensions) rec = rec.template;
  if (rec.fastEligible === false || rec.eligible === false || rec.ineligible === true) return false;
  const recTag = rec.targetTag !== undefined ? rec.targetTag : rec.tagName;
  if (recTag !== undefined && String(recTag).toUpperCase() !== targetTag) return false;
  const recCtx = rec.contextFingerprint !== undefined ? rec.contextFingerprint
    : (rec.contextKey !== undefined ? rec.contextKey : undefined);
  if (recCtx !== undefined && (typeof recCtx === 'string' || typeof recCtx === 'number' || typeof recCtx === 'bigint')
    && String(recCtx) !== String(contextFingerprint)) return false;
  if (rec.mode !== undefined && normalizeMode(rec.mode) !== normalizeMode(mode)) return false;
  if (expectedSkeleton !== undefined && rec.skeletonFingerprint !== undefined && String(rec.skeletonFingerprint) !== String(expectedSkeleton)) return false;
  return true;
}

function checkSlotSafety(template, slotData, desc, options) {
  if (options.checkSlotSafety === false || desc.preEscaped === true) return { safe: true };
  const specs = desc.slotSpecs || (template && (template.slots || template.slotSpecs || template.slotSpecsByIndex));
  if (!specs || typeof specs !== 'object') return { safe: true };

  const valuesArray = Array.isArray(slotData) ? slotData : desc.slotValues;

  const testSlot = (spec, val, label) => {
    if (spec == null || val === undefined || val === null) return null;
    const s = String(val);
    const kind = spec.kind || spec.type || spec.slotType || 'attr';
    if (kind === 'text' || kind === 'T') {
      if (s.indexOf('<') !== -1 || s.indexOf('&') !== -1) {
        return { safe: false, reason: 'unsafe-text-slot:' + label };
      }
    } else if (kind === 'attr' || kind === 'A' || kind === 'src' || kind === 'style-value' || kind === 'S') {
      const quote = spec.quote || '"';
      if (s.indexOf(quote) !== -1 || s.indexOf('`') !== -1 || s.indexOf('<') !== -1) {
        return { safe: false, reason: 'unsafe-attr-slot:' + label };
      }
    }
    return null;
  };

  if (Array.isArray(specs)) {
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i];
      if (!spec || typeof spec !== 'object') continue;
      let val;
      if (valuesArray && i < valuesArray.length) val = valuesArray[i];
      else if (slotData && typeof slotData === 'object' && spec.name !== undefined) val = slotData[spec.name];
      const bad = testSlot(spec, val, spec.name || i);
      if (bad) return bad;
    }
    return { safe: true };
  }

  for (const key of Object.keys(specs)) {
    const spec = specs[key];
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    const val = slotData && typeof slotData === 'object' ? slotData[key] : undefined;
    const bad = testSlot(spec, val, key);
    if (bad) return bad;
  }
  return { safe: true };
}


// typora pseudo boxes carry `_pseudo` as a string marker ('::before'/'::after');
// air-vnode VElement always owns a `_pseudo` Set (its pseudo-class state). Only
// the string-marker shape is a pseudo box — a Set/object `_pseudo` is ordinary
// element state and must never filter the child out (that dropped every
// air-vnode row from prevNonPseudoChildren, so re-renders appended duplicates
// and "" cleared nothing).
function isBridgePseudoNode(c) {
  return !!(c && typeof c._pseudo === 'string' && c._pseudo !== '');
}

function currentChildrenOf(element) {
  if (!element) return [];
  const list = childListOf(element);
  if (list) return list;
  if (Array.isArray(element.children)) return element.children;
  return [];
}

// Live child-array of a host node: typora UINode keeps children in `_children`,
// air-vnode VNode keeps the SAME live array in `childNodes` (its `children`
// getter is a filtered NodeList snapshot, never the storage array). Every
// structural mutation below must go through these helpers so a host whose
// storage is `childNodes` — and whose `parentElement` is a getter-only derived
// view of the writable `parentNode` — replaces children cleanly instead of
// throwing, leaving the old row attached, and appending a duplicate row.
function childListOf(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node._children)) return node._children;
  if (Array.isArray(node.childNodes)) return node.childNodes;
  return null;
}

function childrenOf(node) {
  const list = childListOf(node);
  if (list) return list;
  if (node && Array.isArray(node.children)) return node.children;
  return [];
}

function indexOfChild(parent, child) {
  const list = childListOf(parent);
  return list ? list.indexOf(child) : -1;
}

function setChildParent(child, parent) {
  try { child.parentNode = parent; } catch { /* getter-only parentNode */ }
  try { child.parentElement = parent; } catch { /* getter-only parentElement (VNode derives it from parentNode) */ }
}

function detachFromChildLists(child) {
  if (!child || typeof child !== 'object') return;
  const parents = [];
  try { if (child.parentNode) parents.push(child.parentNode); } catch { /* hostile getter */ }
  try {
    const pe = child.parentElement;
    if (pe && !parents.includes(pe)) parents.push(pe);
  } catch { /* hostile getter */ }
  for (const p of parents) {
    for (const list of [p._children, p.childNodes]) {
      if (!Array.isArray(list)) continue;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i] === child) list.splice(i, 1);
      }
    }
  }
}

function bridgeUnlinkChild(child) {
  if (!child || typeof child !== 'object') return;
  const list = childListOf(child) && Array.isArray(child._children) ? child._children : null;
  if (list) {
    unlinkChildDirect(child);
    // linkChildDirect/unlinkChildDirect only maintain `_children`; also clear a
    // coexisting `childNodes` storage array so the child cannot stay visible
    // through the other child-list view.
    detachFromChildLists(child);
    return;
  }
  detachFromChildLists(child);
  setChildParent(child, null);
}

function bridgeLinkChild(parent, child, index = -1) {
  if (!parent || !child || typeof parent !== 'object' || typeof child !== 'object') return child;
  const list = childListOf(parent);
  if (!list) {
    // No live child array yet: legacy UINode-shaped hosts grow `_children`
    // through linkChildDirect (existing behaviour for generic test doubles).
    return linkChildDirect(parent, child, index);
  }
  if (Array.isArray(parent._children) && list === parent._children) {
    const linked = linkChildDirect(parent, child, index);
    // If this host ALSO keeps a real `childNodes` storage array, keep it in
    // sync so reads through either view see exactly one copy. A getter-defined
    // `childNodes` (fast-path accessor returning a fresh filtered array) is a
    // view, not storage — splicing into it would silently drop the child.
    const cnDesc = Object.getOwnPropertyDescriptor(parent, 'childNodes');
    const cnStorage = cnDesc && 'value' in cnDesc && Array.isArray(cnDesc.value) ? cnDesc.value : null;
    if (cnStorage && cnStorage !== list) {
      detachFromChildLists(child);
      const at = typeof index === 'number' && Number.isFinite(index) ? Math.trunc(index) : -1;
      const kids = parent._children;
      const pos = at < 0 || at >= kids.length ? kids.length - 1 : at;
      parent.childNodes.splice(Math.min(Math.max(pos, 0), parent.childNodes.length), 0, child);
      setChildParent(child, parent);
    }
    return linked;
  }
  // childNodes-storage host (air-vnode VNode): maintain that live array and
  // the writable parentNode; never create a shadow `_children` array.
  detachFromChildLists(child);
  const at = typeof index === 'number' && Number.isFinite(index) ? Math.trunc(index) : -1;
  if (at < 0 || at >= list.length) list.push(child);
  else list.splice(Math.max(0, at), 0, child);
  setChildParent(child, parent);
  return child;
}

function nodeTextOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.nodeType === 3 || node.tagName === '#TEXT') {
    if (typeof node.data === 'string') return node.data;
    if (typeof node._text === 'string') return node._text;
    if (typeof node.textContent === 'string') return node.textContent;
    return '';
  }
  if (typeof node._text === 'string') return node._text;
  return '';
}

function setNodeTextDirect(node, value) {
  const s = value == null ? '' : safeStringify(value, '');
  if (!node || typeof node !== 'object') return;
  // air-vnode VText stores its characters in `data`; typora UINode text nodes
  // store them in `_text`. Write whichever surface this node actually has
  // (a plain `data` object map on UINode must stay untouched).
  if (node.nodeType === 3 || node.tagName === '#TEXT') {
    if (typeof node.data === 'string') {
      try { node.data = s; } catch { /* hostile data setter */ }
      return;
    }
    try { node._text = s; } catch { /* hostile _text setter */ }
    return;
  }
  try { node._text = s; } catch { /* hostile _text setter */ }
}

function directSetText(target, value) {
  // Safe string conversion: a throwing toString writes '' instead of
  // propagating out of the op loop (P2-1a).
  const s = value == null ? '' : safeStringify(value, '');
  if (target.nodeType === 3 || target.tagName === '#TEXT') {
    // Guarded write on the node's real text surface (`data` for air-vnode
    // VText, `_text` for typora UINode): a hostile setter must not abort
    // later ops (P2-1b).
    setNodeTextDirect(target, s);
  } else {
    for (const c of childrenOf(target).slice()) {
      bridgeUnlinkChild(c);
    }
    try { const l = childListOf(target); if (l) l.length = 0; } catch { /* hostile children array */ }
    try { target._text = s; } catch { /* hostile setter contained */ }
  }
}

function opTarget(op, fallbackNodes) {
  if (op.target && typeof op.target === 'object') return op.target;
  if (op.node && typeof op.node === 'object' && (op.node.tagName || op.node.nodeType)) return op.node;
  if (op.domNode && typeof op.domNode === 'object') return op.domNode;
  return null;
}

function isRealDomNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.__virtualNode === true || node._isVirtualSnapshot) return false;
  if (typeof node.tagName === 'string' || typeof node.nodeType === 'number') return true;
  // Adapter-supplied real node handle must be non-plain or explicitly marked live.
  if (node._isLiveNode === true || node.__liveNode === true || node._listeners) return true;
  return false;
}

function resolveLiveNode(ref, nodeMap, fallbackMap) {
  if (ref === null || ref === undefined) return null;
  if (nodeMap && (typeof ref === 'string' || typeof ref === 'number') && nodeMap.has(ref)) {
    return nodeMap.get(ref);
  }
  if (typeof ref !== 'object') return null;
  if (isRealDomNode(ref)) return ref;
  if (ref.id !== undefined && nodeMap && nodeMap.has(ref.id)) return nodeMap.get(ref.id);
  if (ref.domRef) return resolveLiveNode(ref.domRef, nodeMap, fallbackMap);
  return null;
}

function isVirtualDescriptor(v) {
  if (!v || typeof v !== 'object') return false;
  if (v.__virtualNode === true || v._isVirtualSnapshot) return true;
  if (isRealDomNode(v)) return false;
  return v.type === 'text' || v.type === 'element' || (typeof v.tag === 'string' && v.tagName === undefined);
}

function realTagOf(node) {
  if (!node) return '';
  if (typeof node.tagName === 'string') return node.tagName.toUpperCase();
  if (node.nodeType === 3) return '#TEXT';
  if (typeof node.tag === 'string') return node.tag.toUpperCase();
  return '';
}

function realClassesOf(node) {
  if (!node) return [];
  if (node._classes instanceof Set) return Array.from(node._classes);
  if (Array.isArray(node.classes)) return node.classes.slice();
  if (typeof node.className === 'string') return node.className.split(/\s+/).filter(Boolean);
  return [];
}

function realStyleValuesOf(node) {
  if (node && node.style && node.style._values) return { ...node.style._values };
  if (node && node.style && typeof node.style === 'object') return { ...node.style };
  return {};
}

function realAttrsOf(node) {
  if (!node) return {};
  const out = {};
  if (node.attrs) for (const k of Object.keys(node.attrs)) out[k] = node.attrs[k];
  if (node._attrs && typeof node._attrs.forEach === 'function') {
    try {
      node._attrs.forEach((v, k) => { out[String(k)] = v; });
    } catch { /* hostile attr map */ }
  }
  if (node._id) out.id = node._id;
  return out;
}

function isAirVNode(node) {
  return !!(node && typeof node === 'object' && node._attrs && typeof node._attrs.forEach === 'function' && Array.isArray(node.childNodes));
}

function applyInitialAttrs(target, vnode) {
  if (!target || !vnode) return;
  const attrs = vnode.attrs && typeof vnode.attrs === 'object' ? vnode.attrs : null;
  if (isAirVNode(target)) {
    // air-vnode stores attributes in the `_attrs` Map behind setAttribute();
    // writing a plain `attrs` object would be invisible to classList/getAttribute.
    if (attrs && typeof target.setAttribute === 'function') {
      for (const k of Object.keys(attrs)) {
        if (k === 'class' || k === 'style') continue;
        try { target.setAttribute(k, String(attrs[k])); } catch { /* hostile setter */ }
      }
    }
    if (attrs && attrs.id !== undefined) {
      try { target.setAttribute('id', String(attrs.id)); } catch { /* hostile setter */ }
    }
    if (Array.isArray(vnode.classes) && typeof target.setAttribute === 'function') {
      try { target.setAttribute('class', vnode.classes.join(' ')); } catch { /* hostile setter */ }
    }
    return;
  }
  if (!target.attrs) target.attrs = {};
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      if (k === 'id' || k === 'class' || k === 'style') continue;
      setOwnAttr(target.attrs, k, String(attrs[k]));
    }
  }
  if (attrs && attrs.id !== undefined) target._id = String(attrs.id);
  if (Array.isArray(vnode.classes)) {
    if (target._classes instanceof Set) {
      target._classes.clear();
      for (const c of vnode.classes) target._classes.add(c);
    } else {
      target._classes = new Set(vnode.classes);
    }
  }
}

function applyInitialStyle(target, vnode) {
  if (!target || !vnode || !vnode.style || typeof vnode.style !== 'object') return;
  if (isAirVNode(target)) return;
  if (!target.style || !target.style._values) {
    try { target.style = { node: target, _values: Object.create(null) }; } catch { return; }
  }
  if (target.style && target.style._values) {
    for (const k of Object.keys(vnode.style)) target.style._values[k] = vnode.style[k];
  }
}

// Stable per-real-node virtual identity (WeakMap): never derived from planner ids.
const REAL_TO_VIRT_META = new WeakMap();
let realNodeUidCounter = 1;

function getOrCreateRealMeta(realNode) {
  if (REAL_TO_VIRT_META.has(realNode)) return REAL_TO_VIRT_META.get(realNode);
  const id = 'r' + (realNodeUidCounter++);
  const vnode = { __virtualNode: true, _isVirtualSnapshot: true, uid: id };
  const meta = { id, vnode };
  REAL_TO_VIRT_META.set(realNode, meta);
  return meta;
}

function syncVirtualViewOfReal(realNode, realToIdMap, liveRealSet, prevKeyByReal) {
  const meta = getOrCreateRealMeta(realNode);
  if (liveRealSet) liveRealSet.add(realNode);
  if (realToIdMap) realToIdMap.set(meta.id, realNode);
  const vnode = meta.vnode;
  vnode.id = meta.id;
  if (!Object.prototype.hasOwnProperty.call(vnode, '__realRef')) {
    Object.defineProperty(vnode, '__realRef', { value: realNode, writable: true, configurable: true, enumerable: false });
  }
  // Always read LIVE values from real DOM — never from any cached prevVs snapshot.
  // `prevKeyByReal` only supplies the planner's last pairing key (`key`) for this exact
  // still-live real node so keyed fragment matching (oldBaseKey -> node.key) stays stable.
  const isText = realNode.nodeType === 3 || realTagOf(realNode) === '#TEXT';
  if (isText) {
    vnode.type = 'text';
    vnode.text = nodeTextOf(realNode);
    vnode.tag = '#text';
    vnode.attrs = {};
    vnode.classes = [];
    vnode.style = {};
    vnode.children = [];
  } else {
    vnode.type = 'element';
    vnode.tag = realTagOf(realNode).toLowerCase();
    vnode.attrs = realAttrsOf(realNode);
    vnode.classes = realClassesOf(realNode);
    vnode.style = realStyleValuesOf(realNode);
    vnode.children = childrenOf(realNode)
      .filter((c) => c && !isBridgePseudoNode(c))
      .map((c) => syncVirtualViewOfReal(c, realToIdMap, liveRealSet, prevKeyByReal));
  }
  // Pairing key: prefer real node's own data-key/id (same rule as planReconcile oldBaseKey),
  // otherwise reuse the last planner-assigned key ONLY for this exact real node object.
  if (vnode.attrs && vnode.attrs['data-key'] !== undefined && vnode.attrs['data-key'] !== '') {
    vnode.key = 'k:' + String(vnode.attrs['data-key']);
  } else if (vnode.attrs && vnode.attrs.id !== undefined && vnode.attrs.id !== '') {
    vnode.key = 'k:' + String(vnode.attrs.id);
  } else if (prevKeyByReal && prevKeyByReal.has(realNode)) {
    const prevKey = prevKeyByReal.get(realNode);
    if (prevKey !== undefined && prevKey !== null && prevKey !== '') vnode.key = prevKey;
  } else {
    delete vnode.key;
  }
  return vnode;
}

// Positional reuse check for the shape-mismatch retry (M1287 P2-1): every
// matched position (up to the shorter child list) must keep the same node
// type/tag so the planner reuses the real node instead of replacing it.
// Length differences are fine — they become tail inserts/removes.
function planPairPositionallyCompatible(realNode, planNode, depth) {
  if (!realNode || !planNode || typeof planNode !== 'object' || depth > 1000) return false;
  try {
    if (planNode.type === 'text') return realNode.nodeType === 3 || realTagOf(realNode) === '#TEXT';
    if (planNode.type === 'comment') return realNode.nodeType === 8 || realTagOf(realNode) === '#COMMENT';
    if (planNode.type !== 'element') return false;
    const realTag = realTagOf(realNode).toLowerCase();
    const planTag = String(planNode.tag || '').toLowerCase();
    if (!realTag || !planTag || realTag !== planTag) return false;
    const realKids = childrenOf(realNode).filter((c) => c && !isBridgePseudoNode(c));
    const planKids = Array.isArray(planNode.children) ? planNode.children : [];
    const n = Math.min(realKids.length, planKids.length);
    for (let i = 0; i < n; i += 1) {
      if (!planPairPositionallyCompatible(realKids[i], planKids[i], depth + 1)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function planTreesPositionallyCompatible(realChildren, planChildren) {
  if (!Array.isArray(realChildren) || !Array.isArray(planChildren)) return false;
  const n = Math.min(realChildren.length, planChildren.length);
  if (n === 0) return false;
  for (let i = 0; i < n; i += 1) {
    if (!planPairPositionallyCompatible(realChildren[i], planChildren[i], 0)) return false;
  }
  return true;
}

function makeGenericTextNode(initialText, extraProps = null) {
  const state = { value: initialText == null ? '' : String(initialText) };
  const read = () => state.value;
  const write = (v) => { state.value = v == null ? '' : String(v); };
  const node = {
    __bridgeCreated: true,
    tagName: '#TEXT',
    nodeType: 3,
    _children: [],
    attrs: {},
    _classes: new Set(),
    parentElement: null,
    parentNode: null,
  };
  for (const key of ['_text', 'text', 'textContent', 'nodeValue', 'data']) {
    Object.defineProperty(node, key, {
      get: read,
      set: write,
      configurable: true,
      enumerable: key === '_text' || key === 'text' || key === 'textContent',
    });
  }
  if (extraProps) {
    for (const k of Object.keys(extraProps)) {
      if (['tagName', 'nodeType', '_text', 'text', 'textContent', 'nodeValue', 'data'].includes(k)) continue;
      node[k] = extraProps[k];
    }
  }
  return node;
}

function makeGenericRealNode(virtualNode, textContentFallback = '') {
  if (virtualNode.type === 'text') {
    const initial = virtualNode.text !== undefined ? String(virtualNode.text) : textContentFallback;
    return makeGenericTextNode(initial);
  }
  const tagUpper = String(virtualNode.tag || 'div').toUpperCase();
  const clsSet = new Set(Array.isArray(virtualNode.classes) ? virtualNode.classes : []);
  const n = {
    __bridgeCreated: true,
    tagName: tagUpper,
    nodeType: 1,
    _id: (virtualNode.attrs && virtualNode.attrs.id) || '',
    _text: '',
    _children: [],
    attrs: {},
    _classes: clsSet,
    parentElement: null,
    parentNode: null,
    _listeners: new Map(),
  };
  n.style = { node: n, _values: Object.assign(Object.create(null), virtualNode.style || {}) };
  if (virtualNode.attrs) {
    for (const k of Object.keys(virtualNode.attrs)) {
      if (k === 'id' || k === 'class' || k === 'style') continue;
      setOwnAttr(n.attrs, k, String(virtualNode.attrs[k]));
    }
  }
  n.className = Array.from(clsSet).join(' ');
  return n;
}

function materializeVirtualNode(vnode, adapter, options, nodeMap) {
  if (!vnode) return null;
  if (isRealDomNode(vnode)) return vnode;
  if (vnode.domRef && isRealDomNode(vnode.domRef)) return vnode.domRef;
  // Do NOT look up vnode.id in nodeMap here: this helper materializes FRESH nodes/subtrees,
  // and planner ids (c1, c2...) are recycled across rounds. Callers resolve old vs new
  // strictly via oldIdToReal whitelist / roundIdToReal before calling us.

  const factory = options.nodeFactory || (adapter && (adapter.nodeFactory || adapter.factory));
  const createElement = options.createElement || (adapter && adapter.createElement);
  const createTextNode = options.createTextNode || (adapter && adapter.createTextNode);

  let realNode;
  const collectInitial = (target) => {
    if (vnode.type === 'text') {
      setNodeTextDirect(target, String(vnode.text || ''));
      return target;
    }
    applyInitialAttrs(target, vnode);
    applyInitialStyle(target, vnode);
    if (!childListOf(target)) target._children = [];
    if (Array.isArray(vnode.children)) {
      for (const vc of vnode.children) {
        const realChild = materializeVirtualNode(vc, adapter, options, nodeMap);
        if (realChild) bridgeLinkChild(target, realChild);
      }
    }
    return target;
  };

  if (typeof factory === 'function') {
    const spec = vnode.type === 'text'
      ? { tag: '#text', nodeType: 3, text: vnode.text }
      : { tag: vnode.tag, tagName: String(vnode.tag || '').toUpperCase(), nodeType: 1, attrs: vnode.attrs, class: (vnode.classes || []).join(' '), style: vnode.style, text: vnode.text };
    realNode = factory(spec);
    if (realNode && vnode.type === 'text') {
      setNodeTextDirect(realNode, String(vnode.text || ''));
    } else if (realNode && vnode.children && vnode.children.length && childrenOf(realNode).length === 0) {
      for (const vc of vnode.children) {
        const realChild = materializeVirtualNode(vc, adapter, options, nodeMap);
        if (realChild) bridgeLinkChild(realNode, realChild);
      }
      applyInitialAttrs(realNode, vnode);
      applyInitialStyle(realNode, vnode);
    } else if (realNode && vnode.type !== 'text') {
      // Factory may return a bare node (no children to attach above): still
      // seed its attrs/classes so the materialized subtree matches the plan.
      if ((!vnode.children || vnode.children.length === 0) || childrenOf(realNode).length > 0) {
        applyInitialAttrs(realNode, vnode);
        applyInitialStyle(realNode, vnode);
      }
    }
  } else if (vnode.type === 'text' && typeof createTextNode === 'function') {
    realNode = createTextNode(String(vnode.text || ''));
  } else if (vnode.type !== 'text' && typeof createElement === 'function') {
    realNode = createElement(String(vnode.tag || 'div'));
    if (vnode.type === 'text' && realNode) setNodeTextDirect(realNode, String(vnode.text || ''));
    if (realNode) {
      if (!childListOf(realNode)) realNode._children = [];
      applyInitialAttrs(realNode, vnode);
      applyInitialStyle(realNode, vnode);
      if (Array.isArray(vnode.children)) {
        for (const vc of vnode.children) {
          const rc = materializeVirtualNode(vc, adapter, options, nodeMap);
          if (rc) bridgeLinkChild(realNode, rc);
        }
      }
    }
  } else {
    realNode = collectInitial(makeGenericRealNode(vnode));
  }

  if (realNode && vnode.id !== undefined) nodeMap.set(vnode.id, realNode);
  return realNode;
}

function isVirtualPlanResult(res) {
  if (!res || typeof res !== 'object' || !Array.isArray(res.ops)) return false;
  // planReconcile signature: { fullReplace, reason, ops, counters, tree, ... } where
  // ops operate on virtual plan nodes ({type:'element'|'text', id, tag}) or nodeIds.
  if ('fullReplace' in res && 'counters' in res) return true;
  if (typeof res.fullReplace === 'boolean' && 'reason' in res && 'tree' in res) return true;
  // Custom planner returning { ops, tree } with virtual nodes (not real DOM refs):
  for (const op of res.ops) {
    if (!op) continue;
    const n = op.node || op.target;
    if (n && typeof n === 'object' && !isRealDomNode(n) && (n.type === 'element' || n.type === 'text' || (typeof n.tag === 'string' && n.tagName === undefined))) {
      return true;
    }
    if ((typeof n === 'string' || typeof n === 'number') && n !== undefined && res.tree && n === op.nodeId && op.op && String(op.op).startsWith('update') && !isRealDomNode(op.target)) {
      return true;
    }
  }
  return false;
}

function isPlanRootSentinel(ref, oldIdToReal) {
  if (ref === null || ref === undefined) return true;
  if (typeof ref === 'string' && (ref === 'root' || ref === '#root' || ref === '__root__')) {
    return !oldIdToReal || !oldIdToReal.has(ref);
  }
  if (typeof ref === 'object' && (ref.type === 'root' || ref.tag === '#root')) {
    const id = ref.id;
    return !id || !oldIdToReal || !oldIdToReal.has(id);
  }
  return false;
}

// Apply virtual-plan ops (planReconcile-style: node descriptors carrying id/tag/type)
// to real UINode instances.
//
// Cross-write id collision fix (review P1-2):
// planReconcile resets its internal freshCounter every call (c1, c2, ...), and only
// avoids reusing ids that exist in the oldTree passed to THIS call. Therefore an id
// (e.g. 'c2') may refer to a surviving old span in round 2, yet be recycled as a BRAND
// NEW fresh span ('four') in round 3.
// Mapping rules enforced strictly here:
//   1. oldIdToReal is a per-round whitelist built ONLY from the old virtual tree that
//      was passed to reconcileFn for THIS write. Stale state.idToReal entries from
//      previous rounds are NEVER consulted while resolving ops.
//   2. Any op node reference whose id is NOT in oldIdToReal (and not already
//      materialized earlier in this same apply pass) is ALWAYS a fresh new virtual node:
//      materialize a brand-new real UINode from its plan descriptor, never look up an
//      old node by that id.
//   3. Freshly created nodes are registered into roundIdToReal in op order so later
//      ops in the SAME round (e.g. right-to-left insertBefore's before anchor) find
//      the real node that was just created.
//   4. After applying, state.idToReal is rebuilt as a brand-new Map containing ONLY
//      surviving virtual ids from reconcileMeta.tree (dropped old ids are forgotten).
function applyVirtualPlanOps(element, ops, reconcileMeta, adapter, options, mappingCtx) {
  const oldIdToReal = (mappingCtx && mappingCtx.oldIdToReal) || new Map();
  const oldTreeRootNode = (mappingCtx && mappingCtx.oldTree) || null;
  const roundIdToReal = new Map();
  for (const [k, v] of oldIdToReal) roundIdToReal.set(k, v);

  const latestById = new Map();
  const collectLatest = (v) => {
    if (!v || typeof v !== 'object') return;
    if (v.id !== undefined) latestById.set(v.id, v);
    if (Array.isArray(v.children)) for (const c of v.children) collectLatest(c);
  };
  if (reconcileMeta && reconcileMeta.tree && Array.isArray(reconcileMeta.tree.children)) {
    for (const v of reconcileMeta.tree.children) collectLatest(v);
  }
  for (const op of ops || []) {
    if (op && op.node && typeof op.node === 'object' && (op.node.type || op.node.tag)) {
      collectLatest(op.node);
    }
  }

  let textChanged = false;
  let structureChanged = false;
  let styleChanged = false;
  let fallbackReason = null;

  // Precise change tracking for observer record targeting (review R5):
  // textChangedParents holds the real ELEMENT containing changed text; removedNodes
  // holds detached nodes with their pre-detach oldParent; structureParents holds every
  // real parent container whose child list actually changed (including inner divs).
  const textChangedParents = new Set();
  const removedNodes = [];
  const removedNodeSet = new Set();
  const structureParents = new Set();
  const styleChangedNodes = new Set();
  const styleChangedScopes = new Map();
  const styleRecordedNatively = new Set();

  const recordTextTarget = (target) => {
    if (!target) return;
    const p = target.nodeType === 3 ? (target.parentElement || element) : target;
    if (p) textChangedParents.add(p);
  };
  const recordRemoved = (node, oldParent) => {
    if (!node || removedNodeSet.has(node)) return;
    removedNodeSet.add(node);
    removedNodes.push({ node, oldParent: oldParent || null });
    if (oldParent) structureParents.add(oldParent);
  };
  const recordStructuralParent = (parentNode) => {
    if (parentNode && parentNode !== element) structureParents.add(parentNode);
  };

  const refId = (ref) => {
    if (ref === null || ref === undefined) return undefined;
    if (typeof ref === 'string' || typeof ref === 'number') return ref;
    if (typeof ref === 'object') {
      if (isRealDomNode(ref) && !ref.__isPlanSnapshot) return undefined;
      if (ref.id !== undefined) return ref.id;
    }
    return undefined;
  };

  const isOldRef = (ref) => {
    if (ref === null || ref === undefined) return false;
    if (ref === oldTreeRootNode || (ref && ref.__bridgeOldTreeRoot)) return true;
    if (isRealDomNode(ref) && !ref.__isPlanSnapshot) return true;
    const id = refId(ref);
    return id !== undefined && oldIdToReal.has(id);
  };

  const resolveOldRef = (ref) => {
    if (ref === null || ref === undefined) return null;
    if (ref === oldTreeRootNode || (ref && ref.__bridgeOldTreeRoot)) return element;
    if (isRealDomNode(ref) && !ref.__isPlanSnapshot) return ref;
    const id = refId(ref);
    if (id !== undefined) {
      if (roundIdToReal.has(id)) return roundIdToReal.get(id);
      if (oldIdToReal.has(id)) return oldIdToReal.get(id);
    }
    return null;
  };

  const resolveAnchor = (ref) => {
    if (ref === null || ref === undefined) return null;
    if (isPlanRootSentinel(ref, oldIdToReal)) return element;
    if (isOldRef(ref)) return resolveOldRef(ref);
    const id = refId(ref);
    if (id !== undefined && roundIdToReal.has(id)) return roundIdToReal.get(id);
    return null;
  };

  const materializeFresh = (vref) => {
    const id = refId(vref);
    if (id !== undefined && roundIdToReal.has(id)) return roundIdToReal.get(id);
    const vdesc = (id !== undefined && latestById.has(id)) ? latestById.get(id) : vref;
    if (!vdesc || typeof vdesc !== 'object') return null;
    const realNode = materializeVirtualNode(vdesc, adapter, options, roundIdToReal);
    if (realNode && vdesc.id !== undefined) roundIdToReal.set(vdesc.id, realNode);
    return realNode;
  };

  const resolveNodeOrCreate = (ref) => {
    if (ref === null || ref === undefined) return null;
    if (isOldRef(ref)) return resolveOldRef(ref);
    const id = refId(ref);
    if (id !== undefined && roundIdToReal.has(id)) return roundIdToReal.get(id);
    return materializeFresh(ref);
  };

  const vgCtx = (adapter && adapter.valueGuardContext) || options.valueGuardContext || {};

  for (const rawOp of ops || []) {
    if (!rawOp) continue;
    const type = rawOp.op || rawOp.type || rawOp.kind;
    if (type === 'reuse' || type === 'noop') continue;

    if (type === 'fullReplace') {
      const treeRoot = reconcileMeta && reconcileMeta.tree;
      // M1287 review P2-1: align with the caller's forced-rebuild gate — a
      // shape-mismatch/template-key fullReplace is a REPLACE directive honored
      // in auto mode too, not only when allowPlanFullReplace === true. An
      // explicit allowPlanFullReplace:false still always falls back.
      const planReason = safeReadProp(rawOp, 'reason') || safeReadProp(reconcileMeta, 'reason');
      const reasonText = typeof planReason === 'string' ? planReason : '';
      const shapeReplaceAllowed = safeReadProp(options, 'allowPlanFullReplace') !== false
        && (reasonText.startsWith('shape-mismatch') || reasonText.startsWith('template-key-mismatch'));
      const replaceAllowed = safeReadProp(options, 'allowPlanFullReplace') === true || shapeReplaceAllowed;
      if (replaceAllowed && treeRoot && Array.isArray(treeRoot.children)) {
        for (const c of currentChildrenOf(element).slice()) {
          if (!c || isBridgePseudoNode(c)) continue;
          recordRemoved(c, element);
          bridgeUnlinkChild(c);
        }
        roundIdToReal.clear();
        for (const vc of treeRoot.children) {
          const rn = materializeFresh(vc);
          if (rn) bridgeLinkChild(element, rn);
        }
        structureChanged = true;
        structureParents.add(element);
        continue;
      }
      const replacementChildren = safeReadProp(rawOp, 'children') || safeReadProp(rawOp, 'nodes');
      if (replaceAllowed && Array.isArray(replacementChildren)) {
        for (const c of currentChildrenOf(element).slice()) {
          if (!c || isBridgePseudoNode(c)) continue;
          recordRemoved(c, element);
          bridgeUnlinkChild(c);
        }
        roundIdToReal.clear();
        for (const item of replacementChildren) {
          const rn = isRealDomNode(item) ? item : materializeFresh(item);
          if (rn) bridgeLinkChild(element, rn);
        }
        structureChanged = true;
        structureParents.add(element);
        continue;
      }
      fallbackReason = rawOp.reason || (reconcileMeta && reconcileMeta.reason) || 'reconcile-full-replace';
      break;
    }

    if (type === 'updateText') {
      const target = resolveNodeOrCreate(rawOp.node || rawOp.nodeId);
      if (target) {
        const nextText = String(rawOp.text !== undefined ? rawOp.text : (rawOp.value != null ? rawOp.value : ''));
        const cur = nodeTextOf(target);
        if (cur !== nextText) {
          setNodeTextDirect(target, nextText);
          textChanged = true;
          recordTextTarget(target);
        }
      }
      continue;
    }

    if (type === 'updateAttr') {
      const target = resolveNodeOrCreate(rawOp.node || rawOp.nodeId);
      if (!target) continue;
      const res = rawOp.removed
        ? removeAttributeGuarded(target, rawOp.name, vgCtx)
        : setAttributeGuarded(target, rawOp.name, rawOp.value, vgCtx);
      if (res && res.changed) {
        // Attribute changes can flip CSS attribute selectors ([data-mode="..."]) even
        // when no candidateRules table was injected into value-guards. Ensure computed
        // cache is invalidated on real UINode and emit a style record for this node.
        if (typeof target.invalidateComputed === 'function' && !res.nativeRecordsPushed) target.invalidateComputed();
        styleChanged = true;
        styleChangedNodes.add(target);
        const dirtyLevel = res.dirty && res.dirty !== 'none' ? res.dirty : 'paint';
        styleChangedScopes.set(target, {
          scope: dirtyLevel === 'layout' ? 'subtree' : 'self',
          property: rawOp.name || 'style',
          dirty: dirtyLevel,
        });
        if (res.nativeRecordsPushed) styleRecordedNatively.add(target);
      }
      continue;
    }

    if (type === 'updateClass') {
      const target = resolveNodeOrCreate(rawOp.node || rawOp.nodeId);
      if (!target) continue;
      if (Array.isArray(rawOp.classes)) {
        const res = setAttributeGuarded(target, 'class', rawOp.classes.join(' '), vgCtx);
        if (res && res.changed) {
          styleChanged = true;
          styleChangedNodes.add(target);
          styleChangedScopes.set(target, { scope: 'subtree', property: 'class', dirty: res.dirty || 'style' });
          if (res.nativeRecordsPushed) styleRecordedNatively.add(target);
        }
      }
      continue;
    }

    if (type === 'updateStyle') {
      const target = resolveNodeOrCreate(rawOp.node || rawOp.nodeId);
      if (!target) continue;
      const applied = applyStyleChangeToNode(target, rawOp, vgCtx);
      if (applied && applied.changed) {
        styleChanged = true;
        styleChangedNodes.add(target);
        styleChangedScopes.set(target, applied.scopeInfo);
        if (applied.nativeRecorded) styleRecordedNatively.add(target);
      }
      continue;
    }

    if (type === 'insertBefore' || type === 'insert' || type === 'appendChild' || type === 'append') {
      const parentNode = resolveAnchor(rawOp.parent) || element;
      const nodeRef = rawOp.domNode || rawOp.node;
      const child = isOldRef(nodeRef) ? resolveOldRef(nodeRef) : resolveNodeOrCreate(nodeRef);
      const beforeNode = resolveAnchor(rawOp.before !== undefined ? rawOp.before : rawOp.reference);
      if (!child || !parentNode || !childListOf(parentNode)) continue;

      const kidsNow = childListOf(parentNode);
      const oldIdx = kidsNow.indexOf(child);
      const beforeIdx = beforeNode ? kidsNow.indexOf(beforeNode) : -1;
      if (oldIdx !== -1 && (beforeIdx === oldIdx + 1 || (beforeIdx === -1 && oldIdx === kidsNow.length - 1))) {
        setChildParent(child, parentNode);
        continue;
      }
      if (child.parentElement && child.parentElement !== parentNode) {
        recordRemoved(child, child.parentElement);
      }
      bridgeUnlinkChild(child);
      const at = beforeNode ? kidsNow.indexOf(beforeNode) : -1;
      if (at === -1) bridgeLinkChild(parentNode, child);
      else bridgeLinkChild(parentNode, child, at);
      structureChanged = true;
      recordStructuralParent(parentNode);
      continue;
    }

    if (type === 'moveBefore' || type === 'move') {
      const parentNode = resolveAnchor(rawOp.parent) || element;
      const child = resolveNodeOrCreate(rawOp.node);
      const beforeNode = resolveAnchor(rawOp.before);
      if (!child || !parentNode || !childListOf(parentNode)) continue;
      const kidsNow = childListOf(parentNode);
      const oldIdx = kidsNow.indexOf(child);
      const beforeIdx = beforeNode ? kidsNow.indexOf(beforeNode) : -1;
      if (oldIdx !== -1 && (beforeIdx === oldIdx + 1 || (beforeIdx === -1 && oldIdx === kidsNow.length - 1))) {
        continue;
      }
      bridgeUnlinkChild(child);
      const at = beforeNode ? kidsNow.indexOf(beforeNode) : -1;
      if (at === -1) bridgeLinkChild(parentNode, child);
      else bridgeLinkChild(parentNode, child, at);
      structureChanged = true;
      recordStructuralParent(parentNode);
      continue;
    }

    if (type === 'remove') {
      const child = resolveOldRef(rawOp.node || rawOp.nodeId);
      if (child) {
        const oldParent = child.parentElement || child.parentNode || resolveAnchor(rawOp.parent) || parentHintForOp(element, rawOp);
        recordRemoved(child, oldParent);
        bridgeUnlinkChild(child);
        structureChanged = true;
        if (oldParent) recordStructuralParent(oldParent);
      }
      continue;
    }

    if (type === 'replaceNode' || type === 'replace') {
      const parentNode = resolveAnchor(rawOp.parent) || element;
      const oldChild = resolveOldRef(rawOp.oldNode || rawOp.oldNodeId);
      const newChild = resolveNodeOrCreate(rawOp.domNode || rawOp.node);
      if (parentNode && newChild && childListOf(parentNode)) {
        const idx = oldChild ? indexOfChild(parentNode, oldChild) : -1;
        if (oldChild) {
          recordRemoved(oldChild, oldChild.parentElement || parentNode);
          bridgeUnlinkChild(oldChild);
        }
        if (idx !== -1) bridgeLinkChild(parentNode, newChild, idx);
        else bridgeLinkChild(parentNode, newChild);
        structureChanged = true;
        recordStructuralParent(parentNode);
      }
      continue;
    }
  }

  return {
    applied: !fallbackReason,
    needsFallback: !!fallbackReason,
    reason: fallbackReason,
    textChanged,
    structureChanged,
    styleChanged,
    roundIdToReal,
    textChangedParents,
    structureParents,
    removedNodes,
    styleChangedNodes,
    styleChangedScopes,
    styleRecordedNatively,
  };
}

function parentHintForOp(element, op) {
  if (op && op.parent && op.parent.__bridgeOldTreeRoot) return element;
  return null;
}

function pairTreeNodesByIndex(vnode, realNode, outMap) {
  if (!vnode || !realNode) return;
  const vKids = Array.isArray(vnode.children) ? vnode.children : [];
  const rKids = childrenOf(realNode).filter((c) => c && !isBridgePseudoNode(c));
  if (vKids.length === rKids.length) {
    for (let i = 0; i < vKids.length; i += 1) pairTreeNodesByIndex(vKids[i], rKids[i], outMap);
  }
}

function pairTreeNodesCollectKeys(vnode, realNode, keyByReal, vnodeByReal) {
  if (!vnode || !realNode) return;
  if (vnode.key !== undefined && vnode.key !== null && vnode.key !== '') keyByReal.set(realNode, vnode.key);
  vnodeByReal.set(realNode, vnode);
  const vKids = Array.isArray(vnode.children) ? vnode.children : [];
  const rKids = childrenOf(realNode).filter((c) => c && !isBridgePseudoNode(c));
  if (vKids.length === rKids.length) {
    for (let i = 0; i < vKids.length; i += 1) {
      pairTreeNodesCollectKeys(vKids[i], rKids[i], keyByReal, vnodeByReal);
    }
  }
}

function updateVirtualStateAfterApply(element, reconcileMeta, roundIdToReal, realChildren, isPlanResult) {
  if (!isPlanResult || !reconcileMeta || !reconcileMeta.tree || !Array.isArray(reconcileMeta.tree.children)) {
    VIRTUAL_TREE_STATE.delete(element);
    return;
  }
  // Cache ONLY pairing hints (real node -> planner `key`) for still-live real nodes.
  // Structure/text/attrs are NEVER reused from cache: next round's buildVirtualInput
  // always re-syncs from live real DOM (review R2 P1 fix).
  const keyByReal = new WeakMap();
  const vnodeByReal = new WeakMap();
  const vRoots = reconcileMeta.tree.children;
  const matchRealChild = (vn, rKids, used) => {
    // Find real node matching this vRoot (prefer one recorded in roundIdToReal under its id).
    if (roundIdToReal && vn.id !== undefined && roundIdToReal.has(vn.id)) {
      const cand = roundIdToReal.get(vn.id);
      if (rKids.includes(cand) && !used.has(cand)) return cand;
    }
    return null;
  };
  const used = new Set();
  for (let i = 0; i < vRoots.length; i += 1) {
    const vn = vRoots[i];
    let realNode = matchRealChild(vn, realChildren, used);
    if (!realNode) realNode = realChildren.find((r) => !used.has(r)) || null;
    if (realNode) {
      used.add(realNode);
      pairTreeNodesCollectKeys(vn, realNode, keyByReal, vnodeByReal);
    }
  }
  VIRTUAL_TREE_STATE.set(element, { keyByReal, vnodeByReal });
}

// Default op applier for adapters that do not provide applyOps/applyOp.
// NEVER calls appendChild, innerHTML, className or style setters.
export function applyBridgeOpsDefault(element, ops, adapter = {}, reconcileResult = {}) {
  const safeAdapter = adapter && (typeof adapter === 'object' || typeof adapter === 'function') ? adapter : {};
  const safeReconcileResult = reconcileResult && (typeof reconcileResult === 'object' || typeof reconcileResult === 'function') ? reconcileResult : {};
  const opsList = Array.isArray(ops) ? ops.slice() : [];
  let current = [];
  try { current = currentChildrenOf(element); } catch { current = []; }
  const nodeMap = new Map();
  const indexLiveTree = (node) => {
    if (!node || typeof node !== 'object') return;
    try {
      const id = node.id;
      if (id !== undefined) nodeMap.set(id, node);
    } catch { /* hostile id getter */ }
    nodeMap.set(node, node);
    let kids;
    try { kids = childListOf(node); } catch { kids = undefined; }
    if (Array.isArray(kids)) for (const c of kids) indexLiveTree(c);
  };
  for (const n of current) indexLiveTree(n);
  let planTree;
  try { planTree = safeReconcileResult.tree; } catch { planTree = undefined; }
  if (planTree) {
    const walkPlan = (v) => {
      if (!v || typeof v !== 'object') return;
      let domRef; let vid; let vchildren;
      try { domRef = v.domRef; vid = v.id; } catch { return; }
      if (domRef && vid !== undefined) nodeMap.set(vid, resolveLiveNode(domRef, nodeMap) || domRef);
      try { vchildren = v.children; } catch { return; }
      if (Array.isArray(vchildren)) for (const c of vchildren) walkPlan(c);
    };
    walkPlan(planTree);
  }

  let textChanged = false;
  let structureChanged = false;
  let styleChanged = false;

  const textChangedParents = new Set();
  const removedNodes = [];
  const removedNodeSet = new Set();
  const structureParents = new Set();
  const styleChangedNodes = new Set();
  const styleChangedScopes = new Map();
  const styleRecordedNatively = new Set();
  let vgDefault = {};
  try {
    const vgCtx = safeAdapter.valueGuardContext;
    if (vgCtx && (typeof vgCtx === 'object' || typeof vgCtx === 'function')) vgDefault = vgCtx;
  } catch { vgDefault = {}; }
  const recordTextTarget = (target) => {
    if (!target) return;
    let p;
    try { p = target.nodeType === 3 ? (target.parentElement || element) : target; } catch { p = target; }
    if (p) textChangedParents.add(p);
  };
  const recordRemoved = (node, oldParent) => {
    if (!node || removedNodeSet.has(node)) return;
    removedNodeSet.add(node);
    removedNodes.push({ node, oldParent: oldParent || null });
  };

  const findParentFor = (op, fallback) => {
    try {
      return resolveLiveNode(safeReadProp(op, 'parent'), nodeMap) || safeReadProp(op, 'parentNode') || fallback || element;
    } catch {
      return fallback || element;
    }
  };

  for (const rawOp of opsList) {
    let type;
    try {
      if (!rawOp || (typeof rawOp !== 'object' && typeof rawOp !== 'function')) continue;
      type = safeReadProp(rawOp, 'op') || safeReadProp(rawOp, 'type') || safeReadProp(rawOp, 'kind');
    } catch {
      continue;
    }
    if (type === 'reuse' || type === 'noop') continue;

    if (type === 'updateText' || type === 'text' || type === 'setText') {
      let target;
      try { target = resolveLiveNode(safeReadProp(rawOp, 'node') || safeReadProp(rawOp, 'target') || safeReadProp(rawOp, 'nodeId'), nodeMap); } catch { target = null; }
      if (target) {
        let val;
        try { val = safeReadProp(rawOp, 'text') !== undefined ? safeReadProp(rawOp, 'text') : safeReadProp(rawOp, 'value'); } catch { val = undefined; }
        let curText;
        try { curText = target.nodeType === 3 || target.tagName === '#TEXT' || typeof target.data === 'string' ? nodeTextOf(target) : target._text; } catch { curText = undefined; }
        let nextTextStr;
        try { nextTextStr = String(val == null ? '' : val); } catch { nextTextStr = ''; }
        if (curText !== nextTextStr) {
          directSetText(target, val);
          textChanged = true;
          recordTextTarget(target);
          try {
            const hook = safeAdapter.markNodeTextDirty;
            if (typeof hook === 'function') hook.call(safeAdapter, target);
          } catch { /* hostile adapter hook must not veto the landed text write */ }
        }
      }
      continue;
    }

    if (type === 'updateAttr' || type === 'attr' || type === 'setAttribute' || type === 'removeAttribute') {
      let target;
      try { target = resolveLiveNode(safeReadProp(rawOp, 'node') || safeReadProp(rawOp, 'target') || safeReadProp(rawOp, 'nodeId'), nodeMap); } catch { target = null; }
      if (!target) continue;
      const name = safeReadProp(rawOp, 'name') || safeReadProp(rawOp, 'attribute');
      const removing = safeReadProp(rawOp, 'removed') === true || type === 'removeAttribute';
      let res;
      if (removing || (safeReadProp(rawOp, 'removed') && safeReadProp(rawOp, 'value') === null)) {
        res = removeAttributeGuarded(target, name, vgDefault);
      } else {
        const value = safeReadProp(rawOp, 'value') !== undefined ? safeReadProp(rawOp, 'value') : safeReadProp(rawOp, 'newValue');
        let guardImgSrc = true;
        try { guardImgSrc = safeAdapter.guardImgSrc !== false; } catch { guardImgSrc = true; }
        if (name === 'src' && safeStringify(target.tagName, '').toUpperCase() === 'IMG' && guardImgSrc) {
          res = setSrcGuarded(target, value, vgDefault);
        } else {
          res = setAttributeGuarded(target, name, value, vgDefault);
        }
      }
      if (res && res.changed) {
        try { if (typeof target.invalidateComputed === 'function' && !res.nativeRecordsPushed) target.invalidateComputed(); } catch { /* hostile invalidate hook */ }
        styleChanged = true;
        styleChangedNodes.add(target);
        const dirtyLevel = res.dirty && res.dirty !== 'none' ? res.dirty : 'paint';
        styleChangedScopes.set(target, {
          scope: dirtyLevel === 'layout' ? 'subtree' : 'self',
          property: name || 'style',
          dirty: dirtyLevel,
        });
        if (res.nativeRecordsPushed) styleRecordedNatively.add(target);
      }
      continue;
    }

    if (type === 'updateClass' || type === 'class') {
      let target;
      try { target = resolveLiveNode(safeReadProp(rawOp, 'node') || safeReadProp(rawOp, 'target') || safeReadProp(rawOp, 'nodeId'), nodeMap); } catch { target = null; }
      if (!target) continue;
      const classesField = safeReadProp(rawOp, 'classes');
      const clsVal = Array.isArray(classesField) ? classesField.map((c) => safeStringify(c, '')).join(' ') : (safeReadProp(rawOp, 'value') !== undefined ? safeReadProp(rawOp, 'value') : '');
      const res = setAttributeGuarded(target, 'class', clsVal, vgDefault);
      if (res && res.changed) {
        styleChanged = true;
        styleChangedNodes.add(target);
        styleChangedScopes.set(target, { scope: 'subtree', property: 'class', dirty: res.dirty || 'style' });
        if (res.nativeRecordsPushed) styleRecordedNatively.add(target);
      }
      continue;
    }

    if (type === 'updateStyle' || type === 'style') {
      let target;
      try { target = resolveLiveNode(safeReadProp(rawOp, 'node') || safeReadProp(rawOp, 'target') || safeReadProp(rawOp, 'nodeId'), nodeMap); } catch { target = null; }
      if (!target) continue;
      const applied = applyStyleChangeToNode(target, rawOp, vgDefault);
      if (applied && applied.changed) {
        styleChanged = true;
        styleChangedNodes.add(target);
        styleChangedScopes.set(target, applied.scopeInfo);
        if (applied.nativeRecorded) styleRecordedNatively.add(target);
      }
      continue;
    }

    if (type === 'insertBefore' || type === 'insert' || type === 'appendChild' || type === 'append') {
      const parentNode = findParentFor(rawOp, element);
      const opNode = safeReadProp(rawOp, 'node');
      let child;
      try {
        let tagNameOk = false;
        try { tagNameOk = !!(opNode && opNode.tagName); } catch { tagNameOk = false; }
        child = resolveLiveNode(safeReadProp(rawOp, 'domNode') || (tagNameOk ? opNode : null), nodeMap);
      } catch { child = null; }
      if (!child && opNode) child = opNode;
      if (!child) continue;
      const beforeField = safeReadProp(rawOp, 'before');
      const referenceField = safeReadProp(rawOp, 'reference');
      const beforeRef = beforeField !== undefined ? beforeField : (referenceField !== undefined ? referenceField : null);
      let beforeNode = null;
      try { beforeNode = beforeRef ? resolveLiveNode(beforeRef, nodeMap) : null; } catch { beforeNode = null; }
      let childParent;
      try { childParent = child.parentElement; } catch { childParent = undefined; }
      if (childParent === parentNode) {
        // Pure reorder within same parent: move in the live list in place.
        const list = childListOf(parentNode);
        if (list) {
          const idx = list.indexOf(child);
          if (idx !== -1) list.splice(idx, 1);
          const at = beforeNode ? list.indexOf(beforeNode) : -1;
          if (at === -1) list.push(child);
          else list.splice(at, 0, child);
          setChildParent(child, parentNode);
        } else {
          bridgeLinkChild(parentNode, child);
        }
        structureParents.add(parentNode);
      } else {
        if (childParent) recordRemoved(child, childParent);
        bridgeUnlinkChild(child);
        const at = beforeNode ? indexOfChild(parentNode, beforeNode) : -1;
        if (at === -1) bridgeLinkChild(parentNode, child);
        else bridgeLinkChild(parentNode, child, at);
        structureParents.add(parentNode);
      }
      try { if (child.id !== undefined) nodeMap.set(child.id, child); } catch { /* hostile id getter */ }
      structureChanged = true;
      continue;
    }

    if (type === 'moveBefore' || type === 'move') {
      const parentNode = findParentFor(rawOp, element);
      let child;
      try { child = resolveLiveNode(safeReadProp(rawOp, 'node') || safeReadProp(rawOp, 'nodeId'), nodeMap); } catch { child = null; }
      if (!child || !parentNode || !childListOf(parentNode)) continue;
      bridgeUnlinkChild(child);
      const beforeRef = safeReadProp(rawOp, 'before') !== undefined ? safeReadProp(rawOp, 'before') : null;
      let beforeNode = null;
      try { beforeNode = beforeRef ? resolveLiveNode(beforeRef, nodeMap) : null; } catch { beforeNode = null; }
      const at = beforeNode ? indexOfChild(parentNode, beforeNode) : -1;
      bridgeLinkChild(parentNode, child, at === -1 ? -1 : at);
      structureChanged = true;
      structureParents.add(parentNode);
      continue;
    }

    if (type === 'remove') {
      let child;
      try {
        child = resolveLiveNode(safeReadProp(rawOp, 'node') || safeReadProp(rawOp, 'nodeId'), nodeMap) || safeReadProp(rawOp, 'node');
      } catch { child = null; }
      if (child) {
        let oldP = null;
        try { oldP = child.parentElement || null; } catch { oldP = null; }
        recordRemoved(child, oldP);
        bridgeUnlinkChild(child);
        structureChanged = true;
        if (oldP) structureParents.add(oldP);
      }
      continue;
    }

    if (type === 'replaceNode' || type === 'replace') {
      const parentNode = findParentFor(rawOp, element);
      let oldChild = null;
      let newChild = null;
      try {
        oldChild = resolveLiveNode(safeReadProp(rawOp, 'oldNode') || safeReadProp(rawOp, 'oldNodeId'), nodeMap);
        const opNode = safeReadProp(rawOp, 'node');
        let tagNameOk = false;
        try { tagNameOk = !!(opNode && opNode.tagName); } catch { tagNameOk = false; }
        newChild = resolveLiveNode(safeReadProp(rawOp, 'domNode') || (tagNameOk ? opNode : null), nodeMap) || opNode;
      } catch { oldChild = null; newChild = null; }
      if (parentNode && oldChild && newChild && childListOf(parentNode)) {
        const idx = indexOfChild(parentNode, oldChild);
        if (idx !== -1) {
          recordRemoved(oldChild, parentNode);
          bridgeUnlinkChild(oldChild);
          bridgeLinkChild(parentNode, newChild, idx);
          structureChanged = true;
          structureParents.add(parentNode);
        }
      }
      continue;
    }

    if (type === 'fullReplace' || type === 'replaceChildren') {
      if (safeReadProp(rawOp, 'reason') && !safeReadProp(rawOp, 'children') && !safeReadProp(rawOp, 'nodes')) {
        // Planner asked for host fallback instead of producing ops.
        return { applied: false, needsFallback: true, reason: safeReadProp(rawOp, 'reason') };
      }
      const newListField = safeReadProp(rawOp, 'children') || safeReadProp(rawOp, 'nodes') || [];
      const newList = Array.isArray(newListField) ? newListField : [];
      for (const c of (Array.isArray(currentChildrenOf(element)) ? currentChildrenOf(element).slice() : [])) {
        if (isBridgePseudoNode(c)) continue;
        recordRemoved(c, element);
        bridgeUnlinkChild(c);
      }
      structureParents.add(element);
      for (const item of newList) {
        if (!item || typeof item !== 'object') continue;
        let child = null;
        try { child = resolveLiveNode(safeReadProp(item, 'domRef') || item, nodeMap) || safeReadProp(item, 'node'); } catch { child = null; }
        if (child) bridgeLinkChild(element, child);
      }
      structureChanged = true;
      continue;
    }

    // Unknown op kinds are forwarded via adapter hook if one exists; otherwise ignored safely.
    try {
      const hook = safeAdapter.onUnknownOp;
      if (typeof hook === 'function') hook.call(safeAdapter, rawOp, element);
    } catch { /* hostile adapter hook must not abort later ops */ }
  }

  return {
    applied: true,
    textChanged,
    structureChanged,
    styleChanged,
    textChangedParents,
    structureParents,
    removedNodes,
    styleChangedNodes,
    styleChangedScopes,
    styleRecordedNatively,
  };
}

const LAYOUT_STYLE_PROP_KEYS = new Set([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'padding', 'margin', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight',
  'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight',
  'display', 'position', 'top', 'left', 'right', 'bottom', 'inset',
  'flex', 'flexGrow', 'flexShrink', 'flexBasis', 'flexDirection', 'flexWrap',
  'gridTemplateColumns', 'gridTemplateRows', 'grid', 'gap', 'rowGap', 'columnGap',
  'fontSize', 'lineHeight', 'letterSpacing', 'fontFamily', 'fontWeight',
]);

function toKebabProp(prop) {
  const s = String(prop);
  if (s.startsWith('--')) return s;
  return s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

// Apply updateStyle to a real node, preferring native style.setProperty/removeProperty
// when available (native setter invalidates _computed and pushes exact style records).
function applyStyleChangeToNode(target, rawOp, vgCtx) {
  if (!target || typeof target !== 'object') return { changed: false, nativeRecorded: false, scopeInfo: { scope: 'subtree', property: 'style', dirty: 'style' } };
  const op = rawOp && (typeof rawOp === 'object' || typeof rawOp === 'function') ? rawOp : {};
  let canUseNativeStyle = false;
  let targetStyle;
  let styleValues = null;
  try {
    targetStyle = target.style;
    canUseNativeStyle = typeof target.invalidateComputed === 'function'
      && targetStyle && typeof targetStyle.setProperty === 'function'
      && !(vgCtx && safeReadProp(vgCtx, 'useNativeDomMethods') === false);
    if (targetStyle) {
      const rawValues = targetStyle._values;
      if (rawValues && typeof rawValues === 'object') styleValues = rawValues;
    }
  } catch {
    canUseNativeStyle = false;
    targetStyle = undefined;
    styleValues = null;
  }
  const values = styleValues;
  let nativeRecorded = false;
  let anyChanged = false;
  const touchedKeys = [];

  const desired = new Map(); // camel/normalized key -> next value or null (remove)
  const changesField = safeReadProp(op, 'changes');
  if (Array.isArray(changesField)) {
    for (const ch of changesField) {
      if (!ch || (typeof ch !== 'object' && typeof ch !== 'function')) continue;
      const chName = safeReadProp(ch, 'name');
      if (!chName) continue;
      const nameStr = safeStringify(chName, null);
      if (nameStr === null) continue;
      const k = nameStr.startsWith('--') ? nameStr : kebabToCamelLocal(nameStr);
      desired.set(k, safeReadProp(ch, 'removed') ? null : safeReadProp(ch, 'value'));
    }
  } else if (safeReadProp(op, 'style') && typeof safeReadProp(op, 'style') === 'object') {
    const styleObj = safeReadProp(op, 'style');
    const nextMap = new Map();
    let styleKeys = [];
    try { styleKeys = Object.keys(styleObj); } catch { styleKeys = []; }
    for (const k of styleKeys) {
      const nk = k.startsWith('--') ? k : kebabToCamelLocal(k);
      nextMap.set(nk, safeReadProp(styleObj, k));
    }
    if (values) {
      let valueKeys = [];
      try { valueKeys = Object.keys(values); } catch { valueKeys = []; }
      for (const k of valueKeys) if (!nextMap.has(k)) desired.set(k, null);
    }
    for (const [k, v] of nextMap) desired.set(k, v);
  } else if (safeReadProp(op, 'name') !== undefined) {
    const nameStr = safeStringify(safeReadProp(op, 'name'), null);
    if (nameStr !== null) {
      desired.set(nameStr.startsWith('--') ? nameStr : kebabToCamelLocal(nameStr), safeReadProp(op, 'value'));
    }
  }

  for (const [k, val] of desired) {
    let prev;
    try { prev = values ? values[k] : (targetStyle ? targetStyle[k] : undefined); } catch { prev = undefined; }
    const nextStr = val === null ? undefined : safeStringify(val, null);
    const prevStr = (prev === undefined || prev === null) ? undefined : safeStringify(prev, null);
    if (prevStr === nextStr) continue;
    anyChanged = true;
    touchedKeys.push({ key: k, cssName: toKebabProp(k), value: val, removed: val === null });

    if (canUseNativeStyle) {
      try {
        if (val === null) targetStyle.removeProperty(toKebabProp(k));
        else targetStyle.setProperty(toKebabProp(k), safeStringify(val, ''));
        nativeRecorded = true;
      } catch { /* hostile native style setter: fall back below via touched keys */ }
    }
  }

  if (!canUseNativeStyle || !nativeRecorded) {
    let styleBag = values;
    try {
      if (!targetStyle || !targetStyle._values) {
        target.style = { node: target, _values: Object.create(null) };
        styleBag = target.style._values;
      } else {
        styleBag = targetStyle._values;
      }
    } catch {
      styleBag = styleValues;
    }
    if (styleBag) {
      for (const item of touchedKeys) {
        try {
          if (item.removed) delete styleBag[item.key];
          else styleBag[item.key] = item.value;
        } catch { /* frozen style bag */ }
      }
    }
    if (anyChanged) {
      try {
        if (typeof target.invalidateComputed === 'function') target.invalidateComputed();
        else if (target._computed !== undefined) target._computed = null;
      } catch { /* hostile hook */ }
      try {
        if (typeof target.markDirty === 'function') target.markDirty('layout');
        else if (target.dirty) { target.dirty.layout = true; target.dirty.paint = true; }
      } catch { /* hostile hook */ }
    }
  }

  let dirtyLevel = 'style';
  for (const t of touchedKeys) {
    if (LAYOUT_STYLE_PROP_KEYS.has(t.key) || t.key.startsWith('--')) { dirtyLevel = 'layout'; break; }
  }
  const firstKey = touchedKeys[0] ? touchedKeys[0].key : 'style';
  const scopeInfo = {
    scope: dirtyLevel === 'layout' ? 'self' : 'subtree',
    property: touchedKeys.length === 1 ? firstKey : 'style',
    dirty: dirtyLevel,
  };
  return { changed: anyChanged, nativeRecorded, scopeInfo };
}

function kebabToCamelLocal(s) {
  return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function extractOps(reconcileReturn) {
  if (!reconcileReturn) return { ops: [], meta: null };
  if (Array.isArray(reconcileReturn)) return { ops: reconcileReturn, meta: null };
  if (typeof reconcileReturn === 'object' && Array.isArray(reconcileReturn.ops)) {
    return { ops: reconcileReturn.ops, meta: reconcileReturn };
  }
  return { ops: [], meta: reconcileReturn };
}

function sameIdentitySequence(beforeList, afterList) {
  if (beforeList.length !== afterList.length) return false;
  for (let i = 0; i < beforeList.length; i += 1) {
    if (beforeList[i] !== afterList[i]) return false;
  }
  return true;
}

// Unified post-suspend commit notification function (R4 truth table).
// Ensures every non-empty change produces EXACTLY ONE matching notification record
// (structure OR text — never both rebuild and text on a pure text write) and AT MOST
// ONE dirty mark; zero-change reconciles emit 0 records and 0 dirty marks.
//
// Record channel priority (single chosen channel per write):
//   1. hasOfficialPush  (adapter.pushTreeMutation) — official tree.js observer format
//   2. hasRecordHooks   (adapter.recordStructure / adapter.recordTextOnly)
//   3. none             — fallback direct dirty mark only (no synthetic records)
// Note: custom applyOps controls HOW DOM mutations are executed, not whether observer
// records are emitted — record hooks still fire (unless applyOps explicitly opts out
// via `applyOutcome.suppressCommitNotifications === true`).
function topLevelDetachedEntries(removedNodes, previous, fullRebuild, element, afterChildren) {
  // Start from recorded removed nodes; supplement any top-level previous child that is
  // now detached (covers fullRebuild / custom applyOps paths that didn't push removedNodes).
  const map = new Map();
  for (const item of removedNodes || []) {
    if (item && item.node && !map.has(item.node)) map.set(item.node, item);
  }
  for (const oldChild of previous || []) {
    if (!oldChild || oldChild.nodeType === 3) continue;
    if (fullRebuild || !(afterChildren && afterChildren.includes(oldChild))) {
      if (!map.has(oldChild)) map.set(oldChild, { node: oldChild, oldParent: element });
    }
  }
  const allNodes = Array.from(map.keys());
  const out = [];
  for (const [node, item] of map) {
    if (node.nodeType === 3) continue; // text removal is covered by parent's structure rebuild
    // Skip if an ancestor was ALSO removed (avoid duplicate subtree removes):
    let p = node.parentElement;
    let nestedInsideRemoved = false;
    while (p) {
      if (allNodes.includes(p)) { nestedInsideRemoved = true; break; }
      p = p.parentElement;
    }
    if (nestedInsideRemoved) continue;
    // Only emit remove when node is detached from its oldParent (attached === false).
    if (node.parentElement && node.parentElement === item.oldParent) continue;
    out.push(item);
  }
  return out;
}

function commitTextTargetsFor(textChangedParents, element, textChangedConfirmed) {
  const set = new Set();
  for (const p of textChangedParents || []) {
    if (p) set.add(p);
  }
  if (set.size === 0 && textChangedConfirmed && element) set.add(element);
  return Array.from(set);
}

export function commitReconcileOutcome(commitInfo) {
  const info = commitInfo && (typeof commitInfo === 'object' || typeof commitInfo === 'function') ? commitInfo : {};
  // Safe reads (never destructure): a hostile getter on commitInfo itself
  // reads as absent so the dirty mark still runs (P2-2).
  const element = safeReadProp(info, 'element');
  const adapter = safeReadProp(info, 'adapter') ?? null;
  const structureChanged = safeReadProp(info, 'structureChanged') ?? false;
  const valueChanged = safeReadProp(info, 'valueChanged') ?? false;
  const previousRaw = safeReadProp(info, 'previous');
  const previous = Array.isArray(previousRaw) ? previousRaw : [];
  const afterChildrenRaw = safeReadProp(info, 'afterChildren');
  const afterChildren = Array.isArray(afterChildrenRaw) ? afterChildrenRaw : [];
  const fullRebuild = safeReadProp(info, 'fullRebuild') ?? false;
  const reason = safeReadProp(info, 'reason') ?? null;
  const suppressCommitNotifications = safeReadProp(info, 'suppressCommitNotifications') ?? false;
  const textChangedParents = safeReadProp(info, 'textChangedParents') ?? null;
  const structureParents = safeReadProp(info, 'structureParents') ?? null;
  const removedNodes = safeReadProp(info, 'removedNodes') ?? null;
  const textChangedFlag = safeReadProp(info, 'textChangedFlag') ?? false;
  const styleChangedFlag = safeReadProp(info, 'styleChangedFlag') ?? false;
  const styleChangedNodes = safeReadProp(info, 'styleChangedNodes') ?? null;
  const styleChangedScopes = safeReadProp(info, 'styleChangedScopes') ?? null;
  const styleRecordedNatively = safeReadProp(info, 'styleRecordedNatively') ?? null;
  const ranUnderSuspend = safeReadProp(info, 'ranUnderSuspend') ?? false;

  const result = {
    structureRecordsSent: 0,
    textRecordsSent: 0,
    dirtyMarks: 0,
    styleRecordsSent: 0,
    channel: 'none',
  };

  // Compute effective structural parents (includes inner containers from applier;
  // also includes host element when top-level identity sequence changed or fullRebuild).
  const effectiveStructureParents = new Set();
  if (structureParents) for (const p of structureParents) if (p) effectiveStructureParents.add(p);
  const topSeqChanged = fullRebuild || !sameIdentitySequence(previous, afterChildren);
  if (structureChanged && topSeqChanged) effectiveStructureParents.add(element);

  const effectiveRemoved = structureChanged
    ? topLevelDetachedEntries(removedNodes, previous, fullRebuild || topSeqChanged, element, afterChildren)
    : [];
  const effectiveTextParents = commitTextTargetsFor(
    textChangedParents,
    element,
    !!(textChangedFlag || (textChangedParents && textChangedParents.size > 0)),
  );

  const hasAnyChange = structureChanged || valueChanged || effectiveRemoved.length > 0 || effectiveStructureParents.size > 0;
  if (suppressCommitNotifications || !hasAnyChange) {
    return result; // noop: zero records, zero dirty marks
  }

  const adapterObj = adapter && (typeof adapter === 'object' || typeof adapter === 'function') ? adapter : {};
  const readHook = (name) => {
    try {
      const fn = adapterObj[name];
      return typeof fn === 'function' ? fn : null;
    } catch {
      return null;
    }
  };
  const pushTreeMutation = readHook('pushTreeMutation');
  const recordStructure = readHook('recordStructure');
  const recordTextOnly = readHook('recordTextOnly');
  const hasOfficialPush = pushTreeMutation !== null;
  const hasRecordStructure = recordStructure !== null;
  const hasTextHook = recordTextOnly !== null;

  const markDirtyOnce = () => {
    const markParentDirty = readHook('markParentDirty');
    if (markParentDirty) {
      try { markParentDirty.call(adapterObj, element); result.dirtyMarks += 1; return; } catch { /* fall through */ }
    }
    const markDirtyAggregate = readHook('markDirtyAggregate');
    if (markDirtyAggregate) {
      try { markDirtyAggregate.call(adapterObj, element, 'layout'); result.dirtyMarks += 1; return; } catch { /* fall through */ }
    }
    // R5-③: walk parent chain via element.markDirtyAggregate('layout') whenever available
    // (real UINode tree.js:5198), regardless of whether adapter is null or an object without
    // markParentDirty (e.g. {} or recordStructure-only) — so root.dirty.layout becomes true
    // and LAYOUT_VERSION increments, preventing boot.js:1756 early-return.
    try {
      if (element && typeof element.markDirtyAggregate === 'function') {
        element.markDirtyAggregate('layout');
        result.dirtyMarks += 1;
        return;
      }
    } catch { /* fall through to dirty-bag mark */ }
    try {
      if (!element || typeof element !== 'object') { result.dirtyMarks += 1; return; }
      if (!element.dirty) element.dirty = { layout: true, paint: true };
      element.dirty.layout = true;
      element.dirty.paint = true;
    } catch { /* frozen element: honest best-effort below */ }
    result.dirtyMarks += 1;
  };

  const styleNodesArrEarly = styleChangedNodes ? Array.from(styleChangedNodes) : [];
  const hasStyleChangeNow = styleNodesArrEarly.length > 0;
  const hasTextChangeNow = effectiveTextParents.length > 0;
  const extraDetail = {
    textChangedParents: effectiveTextParents.slice(),
    structureParents: Array.from(effectiveStructureParents),
    removedNodes: effectiveRemoved.map((r) => ({ node: r.node, oldParent: r.oldParent })),
    styleChanged: hasStyleChangeNow || !!styleChangedFlag,
    textChanged: !structureChanged && hasTextChangeNow,
    styleChangedNodes: styleNodesArrEarly,
  };

  // Effective structural change for channel decisions: only true when structure actually changed.
  const effectiveStruct = structureChanged || effectiveRemoved.length > 0 || effectiveStructureParents.size > 0;

  if (effectiveStruct) {
    if (hasOfficialPush) {
      result.channel = 'pushTreeMutation';
      // R5-②: emit remove on REAL detached nodes with their saved oldParent (not on top
      // containers that are still attached) -> rust-backend collects them into detachedRoots.
      for (const { node: removedNode, oldParent } of effectiveRemoved) {
        const parentTarget = oldParent || element;
        try {
          pushTreeMutation.call(adapterObj, 'structure', parentTarget, {
            parent: parentTarget,
            child: removedNode,
            op: 'remove',
          });
          result.structureRecordsSent += 1;
        } catch { /* hostile observer push must not veto later records or the dirty mark */ }
      }
      // R5-②: emit structure rebuild on EVERY actual parent container whose children changed
      // (inner div.wrap etc. — not just outer host) so inner new nodes get addDeepEntries and
      // reordered live children get buildShallow (updating orderIndex).
      const parentsToRebuild = effectiveStructureParents.size > 0
        ? Array.from(effectiveStructureParents)
        : [element];
      for (const p of parentsToRebuild) {
        try {
          let rebuildChildren;
          if (p === element) rebuildChildren = Array.isArray(afterChildren) ? afterChildren.slice() : [];
          else {
            let kids;
            // childNodes-storage hosts (air-vnode) keep children there, not in
            // `_children`; read the live storage list so a nested rebuild
            // record carries the actual new children instead of [].
            try { kids = childListOf(p) || (p && p._children); } catch { kids = undefined; }
            rebuildChildren = Array.isArray(kids) ? kids.slice() : [];
          }
          pushTreeMutation.call(adapterObj, 'structure', p, {
            parent: p,
            child: null,
            op: 'rebuild',
            previous: Array.isArray(previous) ? previous.slice() : [],
            children: rebuildChildren,
          });
          result.structureRecordsSent += 1;
        } catch { /* hostile observer push must not veto later records or the dirty mark */ }
      }
    } else if (hasRecordStructure) {
      result.channel = 'recordStructure';
      try {
        recordStructure.call(adapterObj, element, {
          op: 'reconcile',
          reason: reason || (fullRebuild ? reason : 'structure-changed'),
          children: Array.isArray(afterChildren) ? afterChildren.slice() : [],
          previous: Array.isArray(previous) ? previous.slice() : [],
          fullReplace: !!fullRebuild,
          ...extraDetail,
        });
        result.structureRecordsSent += 1;
      } catch { /* hostile record hook: dirty mark still runs below */ }
    } else if (hasTextHook) {
      result.channel = 'recordTextOnly';
      try {
        recordTextOnly.call(adapterObj, element, Object.assign({
          structureChanged: true,
          previous: Array.isArray(previous) ? previous.slice() : [],
          children: Array.isArray(afterChildren) ? afterChildren.slice() : [],
        }, extraDetail));
        result.textRecordsSent += 1;
      } catch { /* hostile record hook: dirty mark still runs below */ }
    } else {
      result.channel = 'dirty-only';
    }
    markDirtyOnce();
    return result;
  }

  // Pure non-structural update (!structureChanged): distinguish TEXT changes from
  // STYLE/CLASS/ATTR changes. Text changes emit kind:'text' on exact textChangedParents;
  // style/class/attr changes emit kind:'style' on each changed element (unless native
  // style/classList methods already pushed official style records during doApply — in
  // that case we never double-push style records on the same node).
  const styleNodesArr = styleChangedNodes ? Array.from(styleChangedNodes) : [];
  const hasStyleChanges = styleNodesArr.length > 0;
  const hasTextChanges = effectiveTextParents.length > 0;
  const pureStyleOnly = hasStyleChanges && !hasTextChanges;

  if (hasOfficialPush) {
    result.channel = 'pushTreeMutation';
    const textTargets = effectiveTextParents.length > 0
      ? effectiveTextParents
      : (!hasStyleChanges && element ? [element] : []);
    for (const p of textTargets) {
      try {
        pushTreeMutation.call(adapterObj, 'text', p, { node: p, scope: 'self' });
        result.textRecordsSent += 1;
      } catch { /* hostile observer push */ }
    }
    for (const n of styleNodesArr) {
      // P1-1: when doApply ran inside a suspend wrapper (TREE_MUTATION_SUSPEND > 0),
      // native style/classList setters' recordStyleMutation pushes were swallowed by
      // tree.js:92 — ignore styleRecordedNatively and push style records NOW (outside
      // suspend, where commitReconcileOutcome runs) so they actually enter TREE_MUTATION_RECORDS.
      try {
        if (!ranUnderSuspend && styleRecordedNatively && typeof styleRecordedNatively.has === 'function' && styleRecordedNatively.has(n)) continue;
      } catch { /* hostile set-like: treat as not natively recorded */ }
      let info = { scope: 'subtree', property: 'style' };
      try {
        const scoped = styleChangedScopes && typeof styleChangedScopes.get === 'function' ? styleChangedScopes.get(n) : undefined;
        if (scoped) info = scoped;
      } catch { /* keep default scope info */ }
      try {
        pushTreeMutation.call(adapterObj, 'style', n, { node: n, scope: info.scope || 'subtree', property: info.property || 'style' });
        result.styleRecordsSent += 1;
      } catch { /* hostile observer push */ }
    }
    markDirtyOnce();
  } else if (hasTextHook) {
    result.channel = 'recordTextOnly';
    const honestTextChanged = pureStyleOnly ? false : (hasTextChanges || (!hasStyleChanges && !!textChangedFlag));
    try {
      recordTextOnly.call(adapterObj, element, Object.assign({}, extraDetail, {
        structureChanged: false,
        textChanged: honestTextChanged,
        styleChanged: hasStyleChanges || styleChangedFlag,
        styleChangedNodes: styleNodesArr.slice(),
      }));
      result.textRecordsSent += 1;
    } catch { /* hostile record hook: dirty mark still runs below */ }
    markDirtyOnce();
  } else {
    result.channel = 'dirty-only';
    markDirtyOnce();
  }
  return result;
}

function makeMissResult(reason, extra) {
  const out = { handled: false, fallback: 'parseFragment' };
  const all = Object.assign({ reason }, extra || {});
  for (const k of Object.keys(all)) {
    if (all[k] === undefined) continue;
    Object.defineProperty(out, k, {
      value: all[k],
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  return out;
}

function isTextNodeLike(node) {
  if (!node || typeof node !== 'object') return false;
  try {
    if (node.nodeType === 3) return true;
  } catch { /* hostile nodeType getter reads as non-text */ }
  let tagName;
  try { tagName = node.tagName; } catch { return false; }
  return tagName === '#TEXT' || tagName === '#text';
}

function findPropDescriptor(obj, prop) {
  if (!obj) return null;
  let cur = obj;
  while (cur) {
    const desc = Object.getOwnPropertyDescriptor(cur, prop);
    if (desc) return desc;
    cur = Object.getPrototypeOf(cur);
  }
  return null;
}

function canWriteProp(obj, prop) {
  const desc = findPropDescriptor(obj, prop);
  if (!desc) return true;
  if (typeof desc.set === 'function') return true;
  return desc.writable === true;
}

function safeWriteProp(obj, prop, value) {
  if (!canWriteProp(obj, prop)) return false;
  try {
    obj[prop] = value;
    return true;
  } catch {
    return false;
  }
}

function textValueOfNode(node) {
  if (!node || typeof node !== 'object') return '';
  try { if (typeof node._text === 'string') return node._text; } catch { /* hostile getter */ }
  if (isTextNodeLike(node)) {
    try { if (typeof node.data === 'string') return node.data; } catch { /* hostile getter */ }
    try { if (typeof node.nodeValue === 'string') return node.nodeValue; } catch { /* hostile getter */ }
  }
  try { if (typeof node.textContent === 'string') return node.textContent; } catch { /* hostile getter */ }
  try { if (typeof node.text === 'string') return node.text; } catch { /* hostile getter */ }
  return '';
}

// Synchronize every readable text surface of a Text node without touching
// non-string state fields such as UINode.data (an object map on tree.js UINode).
function writeTextValueOnNode(node, value, forceSyncAll = false) {
  if (!node || typeof node !== 'object') return 0;
  const s = value == null ? '' : String(value);
  if (!isTextNodeLike(node)) return 0;

  const isUINodeLike = '_text' in node && (typeof node.textContent === 'string' || typeof elementHasGetter(node, 'textContent'));
  const textDesc = findPropDescriptor(node, 'text');
  const dataDesc = findPropDescriptor(node, 'data');
  const nvDesc = findPropDescriptor(node, 'nodeValue');

  const dataIsTextual = dataDesc && (typeof node.data === 'string' || typeof dataDesc.set === 'function');
  const nvIsTextual = !nvDesc || typeof node.nodeValue === 'string' || typeof nvDesc.set === 'function';

  // `.text` is preferred by rust-backend buildRequest (`child.text == null ? ... : child.text`),
  // so if `.text` exists as a string field on a UINode (or a plain field on a generic text node),
  // never leave it stale. Never add `.text` to a real UINode that did not have it — UINode uses
  // `_text` + `textContent` getter, and adding own `.text` would shadow `child.text == null` reads
  // if a later caller only updates `_text`.
  const shouldWriteTextField = textDesc
    ? (typeof node.text === 'string' || typeof textDesc.set === 'function')
    : !isUINodeLike;

  const hasUnderscoreText = '_text' in node || node.tagName === '#TEXT' || node.tagName === '#text';
  const alreadySynced = (!hasUnderscoreText || node._text === s)
    && (!shouldWriteTextField || node.text === s)
    && (!dataIsTextual || node.data === s)
    && (!nvIsTextual || node.nodeValue === s)
    && (isUINodeLike || typeof node.textContent !== 'string' || node.textContent === s || !canWriteProp(node, 'textContent'));

  if (!forceSyncAll && alreadySynced) return 0;

  let writes = 0;
  const put = (prop, val) => {
    if (safeWriteProp(node, prop, val)) writes += 1;
  };

  if (('_text' in node || node.tagName === '#TEXT' || node.tagName === '#text') && node._text !== s) {
    put('_text', s);
  }
  if (shouldWriteTextField && node.text !== s) {
    put('text', s);
  }
  if (dataIsTextual && node.data !== s) {
    put('data', s);
  }
  if (nvIsTextual && node.nodeValue !== s) {
    put('nodeValue', s);
  }

  const tcDesc = findPropDescriptor(node, 'textContent');
  if (tcDesc) {
    if (typeof tcDesc.set === 'function' && node.textContent !== s) put('textContent', s);
  } else if (node.textContent !== s) {
    put('textContent', s);
  }
  return writes;
}

function elementHasGetter(node, prop) {
  const d = findPropDescriptor(node, prop);
  return !!(d && typeof d.get === 'function');
}

function clearNodeParentRef(child) {
  if (!child || typeof child !== 'object') return;
  try { if (!canWriteProp(child, 'parentElement')) return; } catch { /* ignore */ }
  try { child.parentElement = null; } catch { /* getter-only on native DOM */ }
  try { if (canWriteProp(child, 'parentNode')) child.parentNode = null; } catch { /* getter-only */ }
}

function syncSiblingPointersIfPresent(parent) {
  const kids = childListOf(parent);
  if (!kids) return;
  const hasLinkedList = kids.some((c) => c && ('_prev' in c || '_next' in c));
  if (!hasLinkedList) return;
  for (let i = 0; i < kids.length; i += 1) {
    const c = kids[i];
    if (!c) continue;
    const prev = i > 0 ? kids[i - 1] : null;
    const next = i < kids.length - 1 ? kids[i + 1] : null;
    if ('_prev' in c) safeWriteProp(c, '_prev', prev);
    if ('_next' in c) safeWriteProp(c, '_next', next);
  }
}

function detachChildFromHost(element, child) {
  if (!element || !child) return false;
  const list = childListOf(element);
  if (list) {
    let removed = false;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i] === child) { list.splice(i, 1); removed = true; }
    }
    // Clear the coexisting storage view too, and detach via bridgeUnlinkChild
    // (getter-only `parentElement` hosts derive it from writable `parentNode`).
    detachFromChildLists(child);
    setChildParent(child, null);
    syncSiblingPointersIfPresent(element);
    return removed;
  }
  if (typeof element.removeChild === 'function') {
    try { element.removeChild(child); return true; } catch { /* ignore */ }
  }
  return false;
}

function isUsableTextNodeInstance(node) {
  if (!node || typeof node !== 'object') return false;
  if (!isTextNodeLike(node)) return false;
  return typeof node.textContent === 'string' || typeof node._text === 'string' || typeof node.data === 'string';
}

function createFastPathTextNode(element, text, adapter, callOpts, opts) {
  const createTextNode = callOpts.createTextNode || opts.createTextNode || (adapter && adapter.createTextNode);
  let node = null;

  if (typeof createTextNode === 'function') {
    node = createTextNode.call(adapter || null, text);
  }

  if (!node) {
    const factory = callOpts.nodeFactory || opts.nodeFactory || (adapter && (adapter.nodeFactory || adapter.factory));
    if (typeof factory === 'function') {
      node = factory({ tag: '#text', tagName: '#TEXT', type: 'text', nodeType: 3, text });
    }
  }

  if (!node) {
    const InjectedClass = callOpts.UINodeClass || opts.UINodeClass || opts.UINode || (adapter && adapter.UINodeClass);
    if (typeof InjectedClass === 'function') {
      try { node = new InjectedClass('#text'); } catch { node = null; }
      if (node && !isTextNodeLike(node)) node = null;
    }
  }

  // Host same-realm UINode constructor via capability check (never hardcode constructor.name,
  // which breaks for subclasses and minified builds). Covers detached UINodes without ownerDocument.
  if (!node && element && element.nodeType === 1 && typeof element.markDirty === 'function') {
    const HostCtor = element.constructor;
    if (typeof HostCtor === 'function' && HostCtor !== Object
      && HostCtor.prototype && typeof HostCtor.prototype.markDirty === 'function') {
      try {
        const cand = new HostCtor('#text');
        if (isUsableTextNodeInstance(cand)) node = cand;
      } catch { /* fall through to document / generic text */ }
    }
  }

  if (!node) {
    let doc = callOpts.document || (adapter && adapter.document) || null;
    if (!doc && element) {
      try { doc = element.ownerDocument || element._ownerDocument || null; } catch { doc = null; }
    }
    if (doc && typeof doc.createTextNode === 'function') {
      try { node = doc.createTextNode(text); } catch { node = null; }
    }
  }

  if (!isUsableTextNodeInstance(node)) {
    node = makeGenericTextNode(text);
  } else {
    writeTextValueOnNode(node, text);
  }
  if (element && element._ownerDocument && node && !node._ownerDocument) {
    safeWriteProp(node, '_ownerDocument', element._ownerDocument);
  }
  return node;
}

function linkFastPathChild(element, child) {
  if (!element || !child) return false;
  const kids = childListOf(element);
  if (kids) {
    let afterIdx = -1;
    for (let i = 0; i < kids.length; i += 1) {
      const c = kids[i];
      if (c && (c._pseudo === '::after' || c.pseudo === '::after')) { afterIdx = i; break; }
    }
    const insertAt = afterIdx === -1 ? kids.length : afterIdx;
    bridgeLinkChild(element, child, insertAt);
    syncSiblingPointersIfPresent(element);
    return true;
  }
  if (typeof element.insertBefore === 'function') {
    const existing = fastPathChildNodesOf(element);
    const afterRef = existing.find((c) => c && (c._pseudo === '::after' || c.pseudo === '::after')) || null;
    try {
      element.insertBefore(child, afterRef);
      return true;
    } catch { /* fall back to appendChild */ }
  }
  if (typeof element.appendChild === 'function') {
    element.appendChild(child);
    return true;
  }
  return false;
}

function ensureHostTextContentAccessor(element) {
  if (!element || element.nodeType === 3 || typeof element !== 'object') return;
  if (!element.childNodes || typeof element.childNodes === 'string' || typeof element.childNodes.length !== 'number') {
    const cd = findPropDescriptor(element, 'childNodes');
    if (!cd || typeof cd.get !== 'function') {
      try {
        Object.defineProperty(element, 'childNodes', {
          get() { return fastPathChildNodesOf(element).filter((c) => c && !isBridgePseudoNode(c)); },
          configurable: true,
        });
      } catch { /* non-extensible mock */ }
    }
  }
  const desc = findPropDescriptor(element, 'textContent');
  if (desc && typeof desc.set === 'function') return;
  if (desc && desc.get && !desc.writable && !('value' in desc)) {
    // Read-only getter (e.g. real DOM/UINode prototype getter reading _children / _text): keep it.
    return;
  }
  try {
    Object.defineProperty(element, 'textContent', {
    get() {
      const kids = fastPathChildNodesOf(element).filter((c) => c && !isBridgePseudoNode(c));
      if (kids.length) return kids.map((c) => textValueOfNode(c)).join('');
      return '_text' in element ? String(element._text || '') : '';
    },
    set(v) {
      if (typeof v === 'symbol') {
        throw new TypeError('DOMString conversion: textContent value must not be a Symbol');
      }
      const s = v == null ? '' : String(v);
      const kids = fastPathChildNodesOf(element).filter((c) => c && !isBridgePseudoNode(c));
      if (kids.length === 1 && isTextNodeLike(kids[0])) {
        writeTextValueOnNode(kids[0], s);
      } else {
        for (const k of kids) detachChildFromHost(element, k);
        if ('_text' in element) safeWriteProp(element, '_text', s);
        if (s !== '') {
          const tn = makeGenericTextNode(s);
          linkFastPathChild(element, tn);
          if ('_text' in element) safeWriteProp(element, '_text', '');
        }
      }
    },
    configurable: true,
    });
  } catch { /* non-extensible mock */ }
}

// Paint-only dirty marking for L1 fixed-box text slot updates. On typora UINode:
// - `el.markDirty('paint')` (tree.js:5147-5151) calls `markDirtySource('paint')` + `markDirtyAggregate('paint')`.
// - `markDirtySource` (tree.js:5160-5178) pushes observer records ONLY for kind 'layout'/'style',
//   sets `dirty.layout = true` / `LAYOUT_VERSION` ONLY for kind 'layout' (:5178), and for 'paint'
//   sets only `dirty.paint = true` and adds to PAINT_SOURCES (:5194-5195).
// - `markDirtyAggregate` (tree.js:5198-5213) propagates `dirty.paint = true` up the ancestor chain
//   and also sets `dirty.layout` ONLY for kind 'layout' (:5201).
// Because no TreeMutationObserver record is pushed, boot.js:1997 `pendingObserverInvalidations()`
// stays 0 and boot.js:1998 `layoutDirty` stays false (no kernel.layoutDelta / kernel_step), while
// `painter.isDirty(root)` (painter.js:1663-1671) returns true via `root.dirty.paint`.
function markFastPathPaintOnly(element, nextText, previousText) {
  if (!element || typeof element !== 'object') return { paintDirty: false };

  ensureHostTextContentAccessor(element);

  if ('_textWidthCache' in element && element._textWidthCache !== null) {
    safeWriteProp(element, '_textWidthCache', null);
  }

  if (typeof element.markDirty === 'function') {
    element.markDirty('paint');
  } else {
    if (!element.dirty || typeof element.dirty !== 'object') element.dirty = {};
    element.dirty.paint = true;
    let p = element.parentElement || null;
    let guard = 0;
    while (p && guard++ < 1000) {
      if (!p.dirty || typeof p.dirty !== 'object') p.dirty = {};
      p.dirty.paint = true;
      p = p.parentElement || null;
    }
  }

  // Refresh line-cache text so scene's `line.text` (scene.js:802/1912) never draws the old string.
  // Mirrors tree.js:4382 same-width textContent fast path (`this.lines = [{ ...lines[0], text, end: text.length }]`).
  if (Array.isArray(element.lines) && element.lines.length > 0) {
    if (element.lines.length === 1) {
      const nextLine = { ...element.lines[0], text: nextText, end: nextText.length };
      if (Array.isArray(nextLine.starts)) {
        const codeOffsets = [];
        for (let i = 0; i < nextText.length; i += 1) {
          codeOffsets.push(i);
          const cp = nextText.codePointAt(i);
          if (cp > 0xffff) i += 1;
        }
        nextLine.starts = codeOffsets;
      }
      element.lines = [nextLine];
    } else {
      const chars = Array.from(nextText);
      let cursor = 0;
      element.lines = element.lines.map((line, idx) => {
        const prevLen = line && typeof line.text === 'string'
          ? Array.from(line.text).length
          : Math.max(0, (line && Number(line.end)) - (line && Number(line.start)) || 0);
        const slice = idx === element.lines.length - 1
          ? chars.slice(cursor)
          : chars.slice(cursor, cursor + prevLen);
        cursor += slice.length;
        const piece = slice.join('');
        const nextLine = { ...line, text: piece };
        if (Array.isArray(nextLine.starts)) {
          const offsets = [];
          for (let k = 0; k < piece.length; k += 1) {
            offsets.push(offsets.length === 0 ? (line.start || 0) : offsets[offsets.length - 1] + (piece.codePointAt(offsets.length - 1) > 0xffff ? 2 : 1));
          }
          nextLine.starts = offsets;
        }
        return nextLine;
      });
    }
  }

  if ('_computed' in element && element._computed !== null) {
    if (typeof element.invalidateComputed === 'function') {
      element.invalidateComputed();
    } else {
      element._computed = null;
      if ('_computedTouched' in element) element._computedTouched = true;
    }
  }

  // Must be set AFTER markDirty('paint') because tree.js:5175 resets `_paintTextSource = false`
  // inside markDirtySource; tree.js:4384 follows the exact same order. scene.js:3865 then refreshes
  // only the text plan via `_paintTextSource` without full geometry re-collection.
  if ('_paintTextSource' in element || typeof element.markDirty === 'function') {
    element._paintTextSource = true;
  }
  void previousText;
  return { paintDirty: true };
}

function pickFirstFn(sources, names) {
  for (const src of sources) {
    if (!src) continue;
    for (const name of names) {
      if (typeof src[name] === 'function') return { fn: src[name], name };
    }
  }
  return null;
}

function prevRenderedTextForSingle(node) {
  return textValueOfNode(node);
}

function evaluateCanUseL1Text(spec, ctx) {
  if (spec === undefined || spec === null || spec === false) return false;
  if (typeof spec === 'function') {
    try { return spec(ctx) === true; } catch { return false; }
  }
  return spec === true;
}

function fastPathChildNodesOf(element) {
  if (!element) return [];
  const list = childListOf(element);
  if (list) return list;
  if (element.childNodes && typeof element.childNodes.length === 'number' && typeof element.childNodes !== 'string') {
    return Array.from(element.childNodes);
  }
  return currentChildrenOf(element);
}

function applyPlainStringFastPath(element, kind, text, callOpts, opts, extraMeta = {}) {
  const safeCallOpts = callOpts && (typeof callOpts === 'object' || typeof callOpts === 'function') ? callOpts : {};
  const safeOpts = opts && (typeof opts === 'object' || typeof opts === 'function') ? opts : {};
  const adapter = safeReadProp(safeCallOpts, 'adapter') || safeReadProp(safeOpts, 'adapter') || null;
  const hookSources = [safeCallOpts, adapter, safeOpts];
  const nextText = kind === 'emptyClear' ? '' : String(text);
  const prevChildrenAll = fastPathChildNodesOf(element);
  const prevNonPseudo = prevChildrenAll.filter((c) => c && !isBridgePseudoNode(c));
  const elementOwnText = '_text' in element ? String(element._text || '') : '';
  ensureHostTextContentAccessor(element);

  const runDom = (fn) => {
    let suspendFn = null;
    try {
      suspendFn = safeReadProp(safeOpts, 'suspend') || (adapter && (safeReadProp(adapter, 'suspend') || safeReadProp(adapter, 'suspendMutations')));
    } catch { suspendFn = null; }
    if (typeof suspendFn === 'function') {
      let adapterSuspend = null;
      try { adapterSuspend = adapter && (safeReadProp(adapter, 'suspend') || safeReadProp(adapter, 'suspendMutations')); } catch { adapterSuspend = null; }
      if (typeof adapterSuspend === 'function') return adapterSuspend.call(adapter, fn);
      return suspendFn.call(safeOpts, fn);
    }
    return fn();
  };

  const hostIsText = element.nodeType === 3 || isTextNodeLike(element);
  // Reuse an existing non-pseudo Text node in place only when it is the sole non-pseudo child.
  // Because pseudo boxes sit at _children ends (`::before` at front, `::after` at end), that single
  // non-pseudo child already sits between `::before` and `::after`, so in-place text update keeps
  // pseudo order intact without touching `_children`.
  const inPlaceCandidate = !hostIsText
    && prevNonPseudo.length === 1
    && isTextNodeLike(prevNonPseudo[0])
    && !(prevNonPseudo[0]._listeners && prevNonPseudo[0]._listeners.size > 0)
    && elementOwnText === ''
    ? prevNonPseudo[0]
    : null;

  const prevRenderedText = hostIsText
    ? textValueOfNode(element)
    : (inPlaceCandidate ? prevRenderedTextForSingle(inPlaceCandidate) : (elementOwnText + prevNonPseudo.map((c) => textValueOfNode(c)).join('')));

  let noop = false;
  if (kind === 'emptyClear') {
    noop = prevNonPseudo.length === 0 && elementOwnText === '' && !hostIsText;
  } else {
    const curVal = inPlaceCandidate ? textValueOfNode(inPlaceCandidate) : prevRenderedText;
    const soleTextStructure = hostIsText || (!!inPlaceCandidate && prevChildrenAll.every((c) => !c || isBridgePseudoNode(c) || c === inPlaceCandidate));
    noop = soleTextStructure && curVal === nextText;
  }

  // L1 admission & hook run BEFORE any DOM text mutation so hooks reading element.textContent
  // observe previousText (never a half-applied DOM).
  let modeTaken = 'noop';
  let l1PatchResult = null;
  let l1HookInvoked = false;
  let l1Error = null;
  let l1Accepted = false;
  let l1DomAlreadyUpdated = false;
  let layoutDeltaSkipped = false;
  let paintInvalidated = false;
  let l2HookName = null;
  let l2HookError = null;
  let domWriteCount = 0;
  let structureChanged = false;
  let textChanged = false;
  let textNode = hostIsText ? element : inPlaceCandidate;
  let commitStats = { structureRecordsSent: 0, textRecordsSent: 0, dirtyMarks: 0, channel: 'none' };

  const canTryL1 = !noop && kind === 'textOnly' && nextText !== ''
    && prevRenderedText !== nextText
    && (hostIsText || !!inPlaceCandidate);

  if (canTryL1) {
    const l1Ctx = {
      element,
      target: element,
      textNode: inPlaceCandidate || textNode,
      node: inPlaceCandidate || textNode,
      text: nextText,
      nextText,
      value: nextText,
      previousText: prevRenderedText,
      currentText: prevRenderedText,
      structureChanged: false,
      adapter,
      callOptions: callOpts,
    };
    const canL1 = evaluateCanUseL1Text(
      callOpts.canUseL1Text !== undefined ? callOpts.canUseL1Text : opts.canUseL1Text,
      l1Ctx,
    );
    const patchHook = canL1 ? pickFirstFn(hookSources, ['onTextSlotPatch']) : null;
    if (patchHook) {
      const patch = {
        kind: 'textOnly',
        tier: 1,
        tierName: 'L1',
        op: 'TextSlotPatch',
        text: nextText,
        nextText,
        value: nextText,
        previousText: prevRenderedText,
        currentText: prevRenderedText,
        element,
        target: element,
        node: inPlaceCandidate || textNode,
        textNode: inPlaceCandidate || textNode,
        structureChanged: false,
        slotName: callOpts.slotName !== undefined ? callOpts.slotName : opts.slotName,
        slotIndex: callOpts.slotIndex !== undefined ? callOpts.slotIndex : opts.slotIndex,
        slotData: callOpts.slotData !== undefined ? callOpts.slotData : opts.slotData,
        handle: callOpts.handle !== undefined ? callOpts.handle : opts.handle,
        kernelStep: false,
        kernelStepCalls: 0,
        layoutDelta: false,
      };
      l1HookInvoked = true;
      try {
        l1PatchResult = patchHook.fn(element, patch);
      } catch (err) {
        l1Error = err && err.message ? String(err.message) : String(err);
        l1PatchResult = null;
      }
      if (l1Error !== null) {
        modeTaken = 'L2SetText';
      } else {
        const hookDeclined = l1PatchResult === false
          || !!(l1PatchResult && typeof l1PatchResult === 'object'
            && (l1PatchResult.tier === 2 || l1PatchResult.tier === 3 || l1PatchResult.handled === false));
        if (!hookDeclined) {
          l1Accepted = true;
          l1DomAlreadyUpdated = !!(l1PatchResult && typeof l1PatchResult === 'object' && l1PatchResult.domUpdated === true);
        }
      }
    }
  }

  // Now perform the DOM mutation (or observe the hook's `domUpdated: true` mutation).
  if (noop) {
    modeTaken = 'noop';
  } else if (l1Accepted) {
    textNode = inPlaceCandidate || textNode;
    runDom(() => {
      if (!l1DomAlreadyUpdated) {
        if (writeTextValueOnNode(textNode, nextText) > 0) domWriteCount += 1;
        if (textNode !== element && '_text' in element && element._text !== '') {
          safeWriteProp(element, '_text', '');
          domWriteCount += 1;
        }
      } else {
        // Hook already wrote the text node; only re-align mirror fields (e.g. stale `.text`)
        // without counting an extra business text write.
        writeTextValueOnNode(textNode, nextText, false);
      }
      structureChanged = false;
      textChanged = textValueOfNode(textNode) === nextText && prevRenderedText !== nextText;
    });
    modeTaken = 'L1TextSlot';
    layoutDeltaSkipped = true;
  } else if (kind === 'emptyClear') {
    runDom(() => {
      for (const child of prevNonPseudo) {
        if (detachChildFromHost(element, child)) domWriteCount += 1;
      }
      if ('_text' in element && element._text !== '') {
        safeWriteProp(element, '_text', '');
        domWriteCount += 1;
      }
    });
    structureChanged = prevNonPseudo.length > 0 || elementOwnText !== '';
    textChanged = structureChanged;
    textNode = null;
    modeTaken = 'emptyClear';
  } else if (inPlaceCandidate || hostIsText) {
    textNode = inPlaceCandidate || element;
    runDom(() => {
      if (writeTextValueOnNode(textNode, nextText) > 0) domWriteCount += 1;
      if (textNode !== element && '_text' in element && element._text !== '') {
        safeWriteProp(element, '_text', '');
        domWriteCount += 1;
      }
      if ('_textWidthCache' in element && element._textWidthCache !== null) {
        safeWriteProp(element, '_textWidthCache', null);
      }
    });
    structureChanged = !sameIdentitySequence(prevNonPseudo, fastPathChildNodesOf(element).filter((c) => c && !isBridgePseudoNode(c)));
    textChanged = true;
  } else {
    const prevAllList = prevNonPseudo.slice();
    runDom(() => {
      for (const child of prevAllList) {
        if (detachChildFromHost(element, child)) domWriteCount += 1;
      }
      if ('_text' in element && element._text !== '') {
        safeWriteProp(element, '_text', '');
        domWriteCount += 1;
      }
      const created = createFastPathTextNode(element, nextText, adapter, callOpts, opts);
      textNode = created;
      // Only count real child attach (the text node was already initialized with `nextText`
      // at creation, so no separate redundant text field write happens here).
      if (linkFastPathChild(element, created)) domWriteCount += 1;
    });
    const afterNonPseudo = fastPathChildNodesOf(element).filter((c) => c && !isBridgePseudoNode(c));
    structureChanged = !sameIdentitySequence(prevAllList, afterNonPseudo);
    textChanged = true;
  }

  const afterChildren = fastPathChildNodesOf(element).filter((c) => c && !isBridgePseudoNode(c));

  if (l1Accepted) {
    const l1DomTextNode = textNode;
    runDom(() => {
      markFastPathPaintOnly(element, nextText, prevRenderedText);
    });
    paintInvalidated = true;
    if (adapter && typeof adapter.markTextPaintDirty === 'function') {
      adapter.markTextPaintDirty(element, { text: nextText, previousText: prevRenderedText, textNode: l1DomTextNode });
    }
    commitStats = {
      structureRecordsSent: 0,
      textRecordsSent: 0,
      dirtyMarks: 0,
      paintMarks: 1,
      channel: 'onTextSlotPatch',
    };
  } else if (!noop && kind === 'emptyClear') {
    commitStats = commitReconcileOutcome({
      element,
      adapter: adapter || null,
      structureChanged,
      valueChanged: !noop,
      previous: prevNonPseudo,
      afterChildren,
      fullRebuild: false,
      reason: 'emptyClear',
      textChangedParents: structureChanged ? null : new Set([element]),
      structureParents: structureChanged ? new Set([element]) : null,
      removedNodes: prevNonPseudo.map((node) => ({ node, oldParent: element })),
      textChangedFlag: textChanged,
    });
  } else if (!noop) {
    modeTaken = 'L2SetText';
    const l2Hook = pickFirstFn(hookSources, ['onL2SetText', 'onSetText', 'onTextChange', 'onTextUpdate']);
    if (l2Hook) {
      l2HookName = l2Hook.name;
      try {
        l2Hook.fn(element, {
          kind: 'textOnly',
          tier: 2,
          tierName: 'L2',
          op: 'SetText',
          text: nextText,
          value: nextText,
          previousText: prevRenderedText,
          element,
          target: element,
          node: textNode,
          textNode,
          structureChanged,
          textChanged,
          domWriteCount,
          l1Error,
        });
      } catch (err) {
        l2HookError = err && err.message ? String(err.message) : String(err);
      }
    }
    commitStats = commitReconcileOutcome({
      element,
      adapter: adapter || null,
      structureChanged,
      valueChanged: true,
      previous: prevNonPseudo,
      afterChildren,
      fullRebuild: false,
      reason: structureChanged ? 'textOnly-replace' : 'textOnly',
      textChangedParents: new Set([element]),
      structureParents: structureChanged ? new Set([element]) : null,
      removedNodes: structureChanged ? prevNonPseudo.filter((n) => !afterChildren.includes(n)).map((node) => ({ node, oldParent: element })) : null,
      textChangedFlag: true,
    });
  }

  if (structureChanged) VIRTUAL_TREE_STATE.delete(element);

  const prevState = INTERCEPTOR_STATE.get(element);
  INTERCEPTOR_STATE.set(element, {
    skeletonFingerprint: null,
    kind,
    text: nextText,
    children: afterChildren.slice(),
    writeCount: ((prevState && prevState.writeCount) || 0) + 1,
  });

  const identityUnchanged = sameIdentitySequence(prevNonPseudo, afterChildren);

  return {
    handled: true,
    shortCircuited: true,
    fastPath: true,
    kind,
    fallback: null,
    text: nextText,
    value: nextText,
    element,
    textNode: textNode || null,
    children: afterChildren.slice(),
    ops: [],
    opCount: 0,
    parseTemplateCalls: 0,
    planReconcileCalls: 0,
    domWriteCount,
    appendChildCalls: 0,
    textChanged,
    structureChanged,
    identitySequenceUnchanged: identityUnchanged,
    fullRebuildApplied: false,
    noop,
    sameValueNoop: noop && kind === 'textOnly',
    sameRenderedSuppressed: noop && kind === 'emptyClear',
    previousText: prevRenderedText,
    path: modeTaken,
    tier: modeTaken === 'L1TextSlot' ? 1 : (modeTaken === 'L2SetText' ? 2 : 0),
    tierName: modeTaken === 'L1TextSlot' ? 'L1' : (modeTaken === 'L2SetText' ? 'L2' : 'noop'),
    l1TextSlotPatched: modeTaken === 'L1TextSlot' && l1HookInvoked,
    l1HookInvoked,
    l1Result: l1PatchResult,
    l1Error,
    l1DomAlreadyUpdated,
    l2HookInvoked: !!l2HookName,
    l2HookName,
    l2HookError,
    layoutDeltaSkipped,
    layoutDeltaCalls: 0,
    kernelStepCalls: 0,
    paintInvalidated,
    notifications: commitStats,
    structureRecordsSent: commitStats.structureRecordsSent || 0,
    textRecordsSent: commitStats.textRecordsSent || 0,
    dirtyMarks: commitStats.dirtyMarks || 0,
    skeletonFingerprint: extraMeta.skeletonFingerprint !== undefined ? extraMeta.skeletonFingerprint : nextText,
    targetTag: extraMeta.targetTag,
    contextFingerprint: extraMeta.contextFingerprint,
    mode: extraMeta.mode !== undefined ? extraMeta.mode : 0,
  };
}

function copyStateRecord(record) {
  if (!record || typeof record !== 'object') return null;
  let skeletonFingerprint; let targetTag; let contextFingerprint; let mode; let template; let slotData; let children; let writeCount; let kind; let text;
  try { skeletonFingerprint = record.skeletonFingerprint; } catch { skeletonFingerprint = undefined; }
  try { targetTag = record.targetTag; } catch { targetTag = undefined; }
  try { contextFingerprint = record.contextFingerprint; } catch { contextFingerprint = undefined; }
  try { mode = record.mode; } catch { mode = undefined; }
  try { template = record.template; } catch { template = undefined; }
  try { slotData = record.slotData; } catch { slotData = undefined; }
  try { children = record.children; } catch { children = undefined; }
  try { writeCount = record.writeCount; } catch { writeCount = undefined; }
  try { kind = record.kind; } catch { kind = undefined; }
  try { text = record.text; } catch { text = undefined; }
  const out = {
    skeletonFingerprint,
    targetTag,
    contextFingerprint,
    mode,
    template,
    slotData: clonePlainData(slotData),
    children: Array.isArray(children) ? children.slice() : [],
    writeCount,
  };
  if (kind !== undefined) out.kind = kind;
  if (text !== undefined) out.text = text;
  // Carry every additional enumerable own field through to the copy;
  // a hostile getter on any extra field reads as absent (P2-3).
  try {
    for (const k of Object.keys(record)) {
      if (Object.hasOwn(out, k)) continue;
      try { out[k] = record[k]; } catch { /* reads as absent */ }
    }
  } catch { /* keep allowlisted copy */ }
  return out;
}

function clonePlainData(value, seen = new Set(), depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) out.push(depth < 5 ? clonePlainData(item, seen, depth + 1) : item);
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  for (const k of Object.keys(value)) {
    try { out[k] = depth < 5 ? clonePlainData(value[k], seen, depth + 1) : value[k]; } catch { /* hostile reads as absent */ }
  }
  return out;
}

function cloneStats(stats) {
  return {
    totalWrites: (stats && stats.totalWrites) || 0,
    fastPathWrites: (stats && stats.fastPathWrites) || 0,
    textOnly: (stats && stats.textOnly) || 0,
    emptyClear: (stats && stats.emptyClear) || 0,
    noop: (stats && stats.noop) || 0,
    domWriteCount: (stats && stats.domWriteCount) || 0,
    parseTemplateCalls: (stats && stats.parseTemplateCalls) || 0,
    planReconcileCalls: (stats && stats.planReconcileCalls) || 0,
  };
}

export function makeInnerHTMLInterceptor(options = {}) {
  const opts = options && (typeof options === 'object' || typeof options === 'function') ? options : {};
  const safeOpts = {};
  try {
    for (const k of Object.keys(opts)) {
      try { safeOpts[k] = opts[k]; } catch { /* hostile getter reads as absent */ }
    }
  } catch { /* non-object options read as {} */ }
  const effectiveOpts = safeOpts;
  const templateRegistry = safeOpts.templateRegistry || null;
  const reconcileFn = safeOpts.reconcileFn || safeOpts.reconcile;
  if (typeof reconcileFn !== 'function') {
    throw new TypeError('makeInnerHTMLInterceptor: reconcileFn is required');
  }
  const contextFingerprintOf = safeOpts.contextFingerprintOf;
  const fastPathStats = {
    totalWrites: 0,
    fastPathWrites: 0,
    textOnly: 0,
    emptyClear: 0,
    noop: 0,
    domWriteCount: 0,
    parseTemplateCalls: 0,
    planReconcileCalls: 0,
  };

  function writeInnerHTML(element, htmlString, slotDataArg, callOptions = {}) {
    // Support writeInnerHTML(element, { html, slotData }) object call form too.
    let input = htmlString;
    let callOpts = normalizeCallOptions(callOptions);
    let callOptsEmpty = true;
    try { callOptsEmpty = Object.keys(callOpts).length === 0; } catch { callOptsEmpty = true; }
    if (callOptsEmpty) {
      if (htmlString && typeof htmlString === 'object') {
        const htmlField = safeReadProp(htmlString, 'html');
        if (htmlField !== undefined && safeReadProp(htmlString, 'skeleton') === undefined && safeReadProp(htmlString, 'strings') === undefined) {
          input = htmlField;
          const merged = {};
          try {
            for (const k of Object.keys(htmlString)) {
              try { merged[k] = htmlString[k]; } catch { /* hostile getter reads as absent */ }
            }
          } catch { /* keep empty merge */ }
          callOpts = Object.assign({}, merged, callOpts);
        }
      }
    }
    callOpts = callOpts || {};
    const effectiveOpts = safeOpts;

    if (!element || typeof element !== 'object') {
      return makeMissResult('invalid-target');
    }
    fastPathStats.totalWrites += 1;
    const planCallsBefore = fastPathStats.planReconcileCalls;
    if (safeReadProp(callOpts, 'disablePlainTextFastPath') !== true && safeReadProp(effectiveOpts, 'disablePlainTextFastPath') !== true
      && typeof input === 'string') {
      const descFast = describeInnerHTMLInput(input, slotDataArg, callOpts);
      if (descFast.handled === true && (descFast.kind === 'textOnly' || descFast.kind === 'emptyClear')) {
        VIRTUAL_TREE_STATE.delete(element);
        const fastRes = applyPlainStringFastPath(element, descFast.kind, descFast.text, callOpts, effectiveOpts, {
          skeletonFingerprint: descFast.skeleton,
          targetTag: targetTagOf(element, callOpts),
          contextFingerprint: contextFingerprintOfTarget(contextFingerprintOf, element, callOpts),
          mode: normalizeMode(descFast.mode),
        });
        fastPathStats.fastPathWrites += 1;
        if (descFast.kind === 'textOnly') fastPathStats.textOnly += 1;
        else fastPathStats.emptyClear += 1;
        if (fastRes.noop) fastPathStats.noop += 1;
        fastPathStats.domWriteCount += fastRes.domWriteCount;
        return fastRes;
      }
    }
    const failReturn = (reason, extra) => {
      // Every handled:false path invalidates cached planner pairing state for this host,
      // so a subsequent native fallback (element.innerHTML = ...) can never leave stale
      // VIRTUAL_TREE_STATE behind (review R2 requirement #2).
      VIRTUAL_TREE_STATE.delete(element);
      INTERCEPTOR_STATE.delete(element);
      return makeMissResult(reason, extra);
    };

    if (typeof input === 'string' && input.indexOf('\r') !== -1) {
      input = input.replace(/\r\n?/g, '\n');
    }

    const desc = describeInnerHTMLInput(input, slotDataArg, callOpts);
    const targetTag = targetTagOf(element, callOpts);
    const contextFingerprint = contextFingerprintOfTarget(contextFingerprintOf, element, callOpts);
    const skeletonFingerprint = skeletonFingerprintOf(desc, effectiveOpts);
    const mode = normalizeMode(desc.mode);

    if (mode !== 0) {
      // Non-innerHTML insertion modes (1=beforebegin, 2=afterbegin, 3=beforeend,
      // 4=afterend) APPEND around the host instead of replacing its children.
      // The planner/ops pipeline here only promises mode-0 replace semantics, so
      // refuse honestly and let the host insertAdjacentHTML path own the write.
      return failReturn('non-innerHTML-mode', { skeletonFingerprint, targetTag, contextFingerprint, mode });
    }

    const meta = {
      skeletonFingerprint,
      skeleton: desc.skeleton,
      targetTag,
      tagName: targetTag,
      contextFingerprint,
      contextKey: contextFingerprint,
      mode,
      element,
    };

    const template = registryLookup(templateRegistry, meta);
    if (!template) {
      return failReturn('template-miss', { skeletonFingerprint, targetTag, contextFingerprint });
    }

    if (template.fastEligible === false || template.eligible === false || template.ineligible === true) {
      return failReturn(template.ineligibleReason || template.rejectReason || 'template-ineligible', { skeletonFingerprint });
    }

    const slotData = desc.slotData !== undefined ? desc.slotData : {};
    const safety = checkSlotSafety(template, slotData, desc, opts);
    if (!safety.safe) {
      return failReturn(safety.reason, { skeletonFingerprint });
    }

    const currentChildren = currentChildrenOf(element).slice();
    const prevNonPseudoChildren = currentChildren.filter((c) => !isBridgePseudoNode(c));

    const adapter = safeReadProp(callOpts, "adapter") || safeReadProp(effectiveOpts, "adapter") || null;
    const prevState = INTERCEPTOR_STATE.get(element) || null;
    const prevVs = VIRTUAL_TREE_STATE.get(element) || null;
    const inputMode = safeReadProp(callOpts, "reconcileInputMode") || safeReadProp(effectiveOpts, "reconcileInputMode") || 'auto';
    const reconcileContext = {
      element,
      target: element,
      adapter,
      contextFingerprint,
      skeletonFingerprint,
      targetTag,
      mode,
    };

    // Build the old virtual tree input ONLY from CURRENT live real DOM children
    // (review R2 P1 fix): structure, text, attrs, classes and style are read from real
    // nodes on every call — never from prevVs.virtualTree. This makes the bridge immune
    // to native innerHTML fallbacks, external textContent writes, external appendChild
    // or any other out-of-bridge DOM mutation. Pairing keys (`key`) from prevVs.keyByReal
    // are carried over only for the exact same still-live real node object, and oldIdToReal
    // maps those fresh `r<n>` ids directly to those exact real nodes.
    const buildVirtualInput = () => {
      if (prevNonPseudoChildren.length === 0) {
        return { input: null, oldIdToReal: new Map(), oldTree: null };
      }
      const realToIdMap = new Map();
      const prevKeyByReal = (prevVs && prevVs.keyByReal) || null;
      const children = prevNonPseudoChildren.map((c) => syncVirtualViewOfReal(c, realToIdMap, null, prevKeyByReal));
      const oldTree = { type: 'root', id: 'root', tag: '#root', children, __bridgeOldTreeRoot: true };
      return { input: oldTree, oldIdToReal: realToIdMap, oldTree };
    };

    // Materialize the fresh plan's top-level children into real nodes inside `doApply`
    // (which itself runs inside adapter.suspend / opts.suspend below), so post-suspend
    // submission uses the exact same unified notification pipeline as normal writes.
    const materializeFreshPlanChildren = (planRes, targetParent) => {
      if (!planRes || !planRes.tree || !Array.isArray(planRes.tree.children)) return null;
      const innerIdToReal = new Map();
      const realTop = [];
      for (const vc of planRes.tree.children) {
        const realNode = materializeVirtualNode(vc, adapter, mergedOptions, innerIdToReal);
        if (!realNode) return null;
        if (vc.id !== undefined) innerIdToReal.set(vc.id, realNode);
        realTop.push(realNode);
      }
      if (targetParent) {
        for (const c of currentChildrenOf(targetParent).slice()) {
          if (isBridgePseudoNode(c)) continue;
          bridgeUnlinkChild(c);
        }
        for (const realNode of realTop) bridgeLinkChild(targetParent, realNode);
      }
      // A plan child is always a fresh subtree: if the factory/adapter handed
      // back a node that already carries children (or hosts expose the live
      // child list), materializing its virtual children again would duplicate
      // them. The linkage above already happened inside materializeVirtualNode,
      // so nothing else to do here — this comment marks the anti-duplicate
      // invariant for future edits.
      return { realTop, innerIdToReal };
    };

    const callReconcile = (inArg, retryOpts) => {
      fastPathStats.planReconcileCalls += 1;
      try {
        return reconcileFn(inArg, template, slotData, retryOpts ? Object.assign({}, reconcileContext, retryOpts) : reconcileContext);
      } catch (e) {
        const evilMsg = e && e.message ? String(e.message) : String(e);
        return { ops: [], fullReplace: true, reason: 'reconcile-threw:' + evilMsg };
      }
    };

    const looksLikePlanReconcile = reconcileFn && (reconcileFn.name === 'planReconcile' || safeReadProp(effectiveOpts, "reconcileWorksOnVirtual") === true);
    let usedVirtualInput = inputMode === 'virtual'
      || (inputMode === 'auto' && (safeReadProp(effectiveOpts, "reconcileWorksOnVirtual") === true || reconcileFn && reconcileFn.name === 'planReconcile'));
    let built = usedVirtualInput ? buildVirtualInput() : { input: prevNonPseudoChildren.slice(), oldIdToReal: new Map(), oldTree: null };
    let reconcileInput = usedVirtualInput ? built.input : prevNonPseudoChildren.slice();
    let reconcileResult = callReconcile(reconcileInput);
    let extracted = extractOps(reconcileResult);
    let ops = extracted.ops;
    let reconcileMeta = extracted.meta;
    let isVirtualPlan = isVirtualPlanResult(reconcileMeta);

    // Auto detection (review P1-2): if reconcileFn is planReconcile-style (expects virtual
    // nodes with `type: 'element'|'text'`) and in auto mode rejected raw UINode children with
    // `shape-mismatch:...` / `fullReplace`, automatically convert real UINodes to compatible
    // virtual view nodes and re-run the (pure, input-immutable) reconcileFn. Also if the
    // returned result is already a virtual plan (`isVirtualPlan`), apply it via virtual ops.
    if (!usedVirtualInput && inputMode === 'auto') {
      const rejectedForShape = reconcileMeta && reconcileMeta.fullReplace === true
        && typeof reconcileMeta.reason === 'string'
        && (reconcileMeta.reason.startsWith('shape-mismatch') || reconcileMeta.reason.startsWith('template-key-mismatch'));
      if (rejectedForShape) {
        usedVirtualInput = true;
        built = buildVirtualInput();
        reconcileInput = built.input;
        reconcileResult = callReconcile(reconcileInput);
        extracted = extractOps(reconcileResult);
        ops = extracted.ops;
        reconcileMeta = extracted.meta;
        isVirtualPlan = isVirtualPlanResult(reconcileMeta);
      }
    }

    const mergedOptions = Object.assign({}, effectiveOpts, callOpts);

    // When planner returns fullReplace due to shape divergence (switching two different
    // registered templates or after native innerHTML fallback / external DOM changes),
    // build a fresh plan from oldTree=null and execute it INSIDE the same unified
    // doApply + suspendFn + post-suspend adapter submission pipeline below — NEVER
    // bypass suspend / adapter recordStructure / dirty marking (review R3 P1).
    let forcedFullReplacePlan = null;
    let fullRebuildReason = null;
    let effectiveMeta = reconcileMeta;
    if (reconcileMeta && reconcileMeta.fullReplace === true) {
      const explicitlyDisallowed = safeReadProp(callOpts, "allowPlanFullReplace") === false || safeReadProp(effectiveOpts, "allowPlanFullReplace") === false;
      const isDivergedRealShape = prevNonPseudoChildren.length > 0
        && (typeof reconcileMeta.reason !== 'string' || reconcileMeta.reason.startsWith('shape-mismatch') || reconcileMeta.reason.startsWith('template-key-mismatch'));
      // A shape-mismatch fullReplace is a REPLACE directive: the fresh plan
      // rebuilt from oldTree=null must REPLACE the diverged children, not
      // append beside them (the clash `当前卡组` duplicate-row symptom). This
      // holds in auto mode too — gating on usedVirtualInput left auto-mode
      // hosts on the failReturn path while the fresh plan's materialization
      // still ran in the direct-link branch further below.
      const shapeMismatchReplace = isDivergedRealShape
        && typeof reconcileMeta.reason === 'string'
        && (reconcileMeta.reason.startsWith('shape-mismatch') || reconcileMeta.reason.startsWith('template-key-mismatch'));
      if (!explicitlyDisallowed && (isDivergedRealShape && usedVirtualInput || shapeMismatchReplace)) {
        const freshPlan = callReconcile(null);
        if (freshPlan && freshPlan.fullReplace !== true && freshPlan.tree && Array.isArray(freshPlan.tree.children)) {
          // M1287 P2-1: a nested-only divergence (wrap+span gaining/losing a
          // sibling INSIDE matched elements) must reconcile in place so the
          // matched wrap/span keep identity and only the nested insert/remove
          // is recorded. Re-run the planner against the live old tree with the
          // shape gate overridden — planTreeDepth/aliased guards stay in force,
          // so only shape/template-key mismatches reach the diff. If the
          // positional pairs do not line up, fall through to the forced rebuild.
          let inPlacePlan = null;
          if (typeof reconcileMeta.reason === 'string'
            && (reconcileMeta.reason.startsWith('shape-mismatch:') && !reconcileMeta.reason.startsWith('shape-mismatch:max-depth')
              && !reconcileMeta.reason.startsWith('shape-mismatch:aliased') || reconcileMeta.reason.startsWith('template-key-mismatch'))
            && planTreesPositionallyCompatible(prevNonPseudoChildren, freshPlan.tree.children)) {
            const retryMetaShape = safeReadProp(freshPlan, 'componentShapeKey') || safeReadProp(freshPlan, 'shapeKey') || safeReadProp(template, 'componentShapeKey') || safeReadProp(template, 'shapeKey');
            const retryMetaTagShape = safeReadProp(freshPlan, 'tagShapeKey') || safeReadProp(template, 'tagShapeKey');
            let retryInput = built.input;
            let retryOldIdToReal = built.oldIdToReal;
            if (!retryInput || !retryInput.children || !retryInput.children.length) {
              const rebuilt = buildVirtualInput();
              retryInput = rebuilt.input;
              retryOldIdToReal = rebuilt.oldIdToReal;
            }
            if (retryInput && retryOldIdToReal) {
              built = { input: retryInput, oldIdToReal: retryOldIdToReal, oldTree: retryInput };
              const annotatedInput = Object.assign({}, retryInput, {
                shapeKey: retryMetaShape,
                componentShapeKey: retryMetaShape,
                tagShapeKey: retryMetaTagShape,
                templateKey: safeReadProp(freshPlan, 'templateKey') || safeReadProp(template, 'templateKey'),
              });
              const retryPlan = callReconcile(annotatedInput, { allowInPlaceShapeRetry: true });
              if (retryPlan && retryPlan.fullReplace !== true && retryPlan.tree && Array.isArray(retryPlan.tree.children)) {
                const retryOps = safeReadProp(retryPlan, 'ops');
                if (Array.isArray(retryOps) && !retryOps.some((op) => { const t = op && (op.op || op.type || op.kind); return t === 'fullReplace'; })) {
                  inPlacePlan = retryPlan;
                }
              }
            }
          }
          if (inPlacePlan) {
            reconcileMeta = inPlacePlan;
            ops = safeReadProp(inPlacePlan, 'ops') || ops;
            isVirtualPlan = true;
            effectiveMeta = inPlacePlan;
          } else {
            forcedFullReplacePlan = freshPlan;
            fullRebuildReason = reconcileMeta.reason || 'shape-mismatch-full-rebuild';
            isVirtualPlan = true;
            effectiveMeta = Object.assign({}, freshPlan, { fullReplace: false });
          }
        }
      }
      if (!forcedFullReplacePlan && reconcileMeta.fullReplace === true) {
        return failReturn(reconcileMeta.reason || 'reconcile-full-replace', { skeletonFingerprint });
      }
    }

    // Snapshot of old top-level children (taken BEFORE doApply mutates the tree) so
    // adapter.recordStructure receives `previous` for detached-subtree collection.
    const prevTopLevelSnapshot = prevNonPseudoChildren.slice();
    let opsToReport = forcedFullReplacePlan ? (forcedFullReplacePlan.ops || []) : ops;
    const effectiveIsVirtualPlan = forcedFullReplacePlan ? true : isVirtualPlan;

    let applyOutcome;
    const appendChildCalls = 0;

    const runExternalApplyOps = (opsToRun, meta) => {
      const optsApply = safeReadProp(effectiveOpts, 'applyOps');
      if (typeof optsApply === 'function') return optsApply.call(effectiveOpts, element, opsToRun, meta, callOpts);
      const callApply = safeReadProp(callOpts, 'applyOps');
      if (typeof callApply === 'function') return callApply.call(callOpts, element, opsToRun, meta);
      const adapterApplyOps = adapter && safeReadProp(adapter, 'applyOps');
      if (typeof adapterApplyOps === 'function') return adapterApplyOps.call(adapter, element, opsToRun, meta);
      for (const singleOp of opsToRun) {
        const singleApply = adapter && safeReadProp(adapter, 'applyOp');
        if (typeof singleApply === 'function') singleApply.call(adapter, singleOp, element, meta);
      }
      return { applied: true };
    };

    const doApply = () => {
      if (forcedFullReplacePlan) {
        const hasExternalApply = typeof safeReadProp(effectiveOpts, 'applyOps') === 'function'
          || typeof safeReadProp(callOpts, 'applyOps') === 'function'
          || (adapter && (typeof safeReadProp(adapter, 'applyOps') === 'function' || typeof safeReadProp(adapter, 'applyOp') === 'function'));
        if (hasExternalApply) {
          // Adapter-driven mode: materialize real children first and hand them to the
          // injected apply hook via a standard fullReplace op so adapter applies them.
          const built = materializeFreshPlanChildren(forcedFullReplacePlan, null);
          if (!built) {
            applyOutcome = { applied: false, needsFallback: true, reason: 'full-rebuild-materialize-failed' };
            return;
          }
          const fullOps = [{
            op: 'fullReplace',
            children: built.realTop,
            nodes: built.realTop,
            plan: forcedFullReplacePlan.tree,
            reason: fullRebuildReason,
          }];
          opsToReport = fullOps;
          const metaForAdapter = Object.assign({}, forcedFullReplacePlan, { fullReplace: true });
          applyOutcome = runExternalApplyOps(fullOps, metaForAdapter);
          if (applyOutcome && !applyOutcome.needsFallback && applyOutcome.applied !== false) {
            applyOutcome = Object.assign({}, applyOutcome, { roundIdToReal: built.innerIdToReal, fullRebuildApplied: true });
          }
          return;
        }

        // Built-in direct-link path: materialize + link inside suspend.
        const built = materializeFreshPlanChildren(forcedFullReplacePlan, element);
        if (!built) {
          applyOutcome = { applied: false, needsFallback: true, reason: 'full-rebuild-materialize-failed' };
          return;
        }
        applyOutcome = {
          applied: true,
          fullRebuildApplied: true,
          textChanged: true,
          structureChanged: true,
          styleChanged: false,
          roundIdToReal: built.innerIdToReal,
          textChangedParents: new Set(),
          structureParents: new Set([element]),
          removedNodes: prevTopLevelSnapshot.map((n) => ({ node: n, oldParent: element })),
        };
        return;
      }

      const hasExternalApply = typeof safeReadProp(effectiveOpts, 'applyOps') === 'function'
        || typeof safeReadProp(callOpts, 'applyOps') === 'function'
        || (adapter && (typeof safeReadProp(adapter, 'applyOps') === 'function' || typeof safeReadProp(adapter, 'applyOp') === 'function'));
      // When ops target virtual plan nodes (old virtual id descriptors), resolve old-node
      // references to their real UINode counterparts before handing ops to adapter.applyOps
      // so injected adapters always receive real nodes for existing targets. Fresh (new)
      // node descriptors are kept as plan descriptors (or pre-materialized if op.nodeId maps
      // to a newly created node) so adapters can materialize or apply them consistently.
      const resolveExternalApplyOps = (rawOps) => {
        if (!effectiveIsVirtualPlan) return rawOps;
        return rawOps.map((op) => {
          if (!op || typeof op !== 'object') return op;
          const next = Object.assign({}, op);
          const mapExisting = (ref) => {
            if (ref === null || ref === undefined) return ref;
            if (isRealDomNode(ref)) return ref;
            const id = typeof ref === 'object' ? ref.id : ref;
            if (id !== undefined && built.oldIdToReal && built.oldIdToReal.has(id)) {
              return built.oldIdToReal.get(id);
            }
            return ref;
          };
          if ('node' in next) next.node = mapExisting(next.node);
          if ('target' in next) next.target = mapExisting(next.target);
          if ('oldNode' in next) next.oldNode = mapExisting(next.oldNode);
          if ('before' in next) next.before = mapExisting(next.before);
          if ('parent' in next) next.parent = mapExisting(next.parent);
          return next;
        });
      };
      if (hasExternalApply) {
        const resolvedOps = resolveExternalApplyOps(ops);
        applyOutcome = runExternalApplyOps(resolvedOps, effectiveMeta);
        return;
      }
      if (effectiveIsVirtualPlan) {
        applyOutcome = applyVirtualPlanOps(element, ops, effectiveMeta, adapter, mergedOptions, {
          oldIdToReal: built.oldIdToReal,
          oldTree: built.oldTree,
        });
      } else {
        applyOutcome = applyBridgeOpsDefault(element, ops, adapter || {}, effectiveMeta || {});
      }
    };

    const suspendFn = (safeReadProp(effectiveOpts, 'suspend') || (adapter && (safeReadProp(adapter, 'suspend') || safeReadProp(adapter, 'suspendMutations'))));
    const ranUnderSuspend = typeof suspendFn === 'function';
    let applyThrew = null;
    const guardedDoApply = () => {
      try { doApply(); } catch (e) { applyThrew = e; }
    };
    if (typeof suspendFn === 'function') {
      let adapterSuspend = null;
      try { adapterSuspend = adapter && (safeReadProp(adapter, 'suspend') || safeReadProp(adapter, 'suspendMutations')); } catch { adapterSuspend = null; }
      if (typeof adapterSuspend === 'function') {
        try { adapterSuspend.call(adapter, guardedDoApply); } catch (e) { if (!applyThrew) applyThrew = e; }
      } else {
        try { suspendFn.call(effectiveOpts, guardedDoApply); } catch (e) { if (!applyThrew) applyThrew = e; }
      }
    } else {
      guardedDoApply();
    }
    if (applyThrew) {
      const evilMsg = applyThrew && applyThrew.message ? String(applyThrew.message) : String(applyThrew);
      return failReturn('op-fallback:' + evilMsg, { skeletonFingerprint });
    }

    if (applyOutcome && applyOutcome.needsFallback) {
      return failReturn(applyOutcome.reason || 'op-fallback', { skeletonFingerprint });
    }

    // Unified post-suspend submission notification (identical pipeline for both normal
    // and forced full-rebuild writes — review R3 P1 requirement).
    const afterChildren = currentChildrenOf(element).filter((c) => !isBridgePseudoNode(c));
    const roundIdToReal = (applyOutcome && applyOutcome.roundIdToReal) || null;
    updateVirtualStateAfterApply(element, effectiveIsVirtualPlan ? effectiveMeta : null, roundIdToReal, afterChildren, effectiveIsVirtualPlan);
    if (effectiveIsVirtualPlan && effectiveMeta) {
      const vs = VIRTUAL_TREE_STATE.get(element);
      if (vs) {
        vs.shapeKey = effectiveMeta.shapeKey || null;
        vs.templateKey = effectiveMeta.templateKey || null;
      }
    }
    const sameSeq = sameIdentitySequence(prevTopLevelSnapshot, afterChildren);
    const anyStructuralOp = opsToReport.some((op) => {
      const t = op && (op.op || op.type || op.kind);
      return t === 'remove' || t === 'insertBefore' || t === 'insert' || t === 'appendChild' || t === 'moveBefore' || t === 'replaceNode' || t === 'replace' || t === 'fullReplace';
    });
    const structureChanged = forcedFullReplacePlan ? true : (!sameSeq || anyStructuralOp);

    // Determine whether any non-structural value (text / attribute / style) actually
    // changed in this write. Built-in appliers report exact boolean flags; custom
    // adapter.applyOps results fall back to filtering non-`reuse`/`noop` ops from planner.
    const nonReuseOps = opsToReport.filter((op) => {
      if (!op) return false;
      const t = op.op || op.type || op.kind;
      return t !== 'reuse' && t !== 'noop';
    });
    let valueChanged;
    if (applyOutcome && (typeof applyOutcome.textChanged === 'boolean' || typeof applyOutcome.styleChanged === 'boolean')
      && !(safeReadProp(effectiveOpts, "applyOps") || safeReadProp(callOpts, "applyOps") || (adapter && (safeReadProp(adapter, "applyOps") || safeReadProp(adapter, "applyOp"))))) {
      valueChanged = applyOutcome.textChanged === true || applyOutcome.styleChanged === true || nonReuseOps.some((op) => {
        const t = op && (op.op || op.type || op.kind);
        return t === 'updateAttr' || t === 'removeAttribute' || t === 'updateStyle' || t === 'style' || t === 'updateClass';
      });
    } else {
        valueChanged = nonReuseOps.length > 0;
    }
    // Value changed also includes style/class changes (guards against custom applyOps
    // returning textChanged:false without styleChanged flag when style ops were emitted).
    if (!valueChanged && applyOutcome && (applyOutcome.styleChanged || (applyOutcome.styleChangedNodes && applyOutcome.styleChangedNodes.size > 0))) {
      valueChanged = true;
    }

    commitReconcileOutcome({
      element,
      adapter: adapter || null,
      structureChanged,
      valueChanged,
      previous: prevTopLevelSnapshot,
      afterChildren,
      fullRebuild: !!forcedFullReplacePlan,
      reason: fullRebuildReason,
      textChangedParents: applyOutcome && applyOutcome.textChangedParents ? applyOutcome.textChangedParents : null,
      structureParents: applyOutcome && applyOutcome.structureParents ? applyOutcome.structureParents : null,
      removedNodes: applyOutcome && applyOutcome.removedNodes ? applyOutcome.removedNodes : null,
      textChangedFlag: !!(applyOutcome && applyOutcome.textChanged),
      styleChangedFlag: !!(applyOutcome && applyOutcome.styleChanged),
      styleChangedNodes: applyOutcome && applyOutcome.styleChangedNodes ? applyOutcome.styleChangedNodes : null,
      styleChangedScopes: applyOutcome && applyOutcome.styleChangedScopes ? applyOutcome.styleChangedScopes : null,
      styleRecordedNatively: !ranUnderSuspend && applyOutcome && applyOutcome.styleRecordedNatively ? applyOutcome.styleRecordedNatively : null,
      ranUnderSuspend,
      suppressCommitNotifications: !!(applyOutcome && applyOutcome.suppressCommitNotifications === true),
    });

    const stateRecord = {
      skeletonFingerprint,
      targetTag,
      contextFingerprint,
      mode,
      template,
      slotData,
      children: afterChildren.slice(),
      writeCount: ((INTERCEPTOR_STATE.get(element) && INTERCEPTOR_STATE.get(element).writeCount) || 0) + 1,
    };
    INTERCEPTOR_STATE.set(element, stateRecord);

    return {
      handled: true,
      shortCircuited: false,
      kind: 'reconcile',
      fastPath: false,
      parseTemplateCalls: 0,
      planReconcileCalls: fastPathStats.planReconcileCalls - planCallsBefore,
      fallback: null,
      element,
      ops: opsToReport,
      opCount: opsToReport.length,
      structureChanged,
      identitySequenceUnchanged: sameSeq,
      fullRebuildApplied: !!forcedFullReplacePlan,
      children: afterChildren.slice(),
      skeletonFingerprint,
      targetTag,
      contextFingerprint,
      mode,
      template,
      counters: ((forcedFullReplacePlan || effectiveMeta) && (forcedFullReplacePlan || effectiveMeta).counters) || null,
      appendChildCalls,
    };
  }

  writeInnerHTML.write = writeInnerHTML;
  writeInnerHTML.writeInnerHTML = writeInnerHTML;
  writeInnerHTML.apply = writeInnerHTML;
  writeInnerHTML.interceptor = true;
  writeInnerHTML.options = Object.assign({}, safeOpts);
  Object.defineProperty(writeInnerHTML, 'fastPathStats', {
    get() { return cloneStats(fastPathStats); },
    set(v) { try { Object.assign(fastPathStats, v && typeof v === 'object' ? cloneStats(v) : {}); } catch { /* ignore */ } },
    configurable: true,
    enumerable: true,
  });
  writeInnerHTML.stateOf = (element) => {
    if (!element || (typeof element !== 'object' && typeof element !== 'function')) return null;
    try {
      const record = INTERCEPTOR_STATE.get(element);
      return record ? copyStateRecord(record) : null;
    } catch {
      return null;
    }
  };
  writeInnerHTML.computeKey = (element, htmlString, slotDataArg, callOptions = {}) => {
    const normalizedHtml = typeof htmlString === 'string' && htmlString.indexOf('\r') !== -1
      ? htmlString.replace(/\r\n?/g, '\n')
      : htmlString;
    const desc = describeInnerHTMLInput(normalizedHtml, slotDataArg, callOptions);
    const targetTag = targetTagOf(element, callOptions);
    const contextFingerprint = contextFingerprintOfTarget(contextFingerprintOf, element, callOptions);
    return {
      skeletonFingerprint: skeletonFingerprintOf(desc, effectiveOpts),
      targetTag,
      contextFingerprint,
      mode: normalizeMode(desc.mode),
      encoded: encodeBridgeKey(skeletonFingerprintOf(desc, effectiveOpts), targetTag, contextFingerprint, normalizeMode(desc.mode)),
    };
  };
  writeInnerHTML.createCoalescer = (coalesceOpts = {}) => {
    const safeCoalesceOpts = coalesceOpts && (typeof coalesceOpts === 'object' || typeof coalesceOpts === 'function') ? coalesceOpts : {};
    const snapshot = {};
    try {
      for (const k of Object.keys(safeCoalesceOpts)) {
        try { snapshot[k] = safeCoalesceOpts[k]; } catch { /* hostile getter reads as absent */ }
      }
    } catch { /* keep empty snapshot */ }
    return coalesceSameFrameWrites((el, html, slotData, callOpts) => {
      const safeCallOpts = callOpts && typeof callOpts === 'object' ? callOpts : {};
      const mergedCallOpts = Object.assign({}, safeCallOpts, { adapter: safeReadProp(safeCallOpts, 'adapter') || safeReadProp(effectiveOpts, 'adapter') });
      return writeInnerHTML(el, html, slotData, mergedCallOpts);
    }, snapshot);
  };
  return writeInnerHTML;
}

// ---------------------------------------------------------------------------
// Same-frame write coalescing with explicit flush boundaries.

function isBarrierWrite(entry) {
  if (!entry || (typeof entry !== 'object' && typeof entry !== 'function')) return false;
  try {
    if (safeReadProp(entry, 'type') === 'barrier' || safeReadProp(entry, 'kind') === 'barrier' || safeReadProp(entry, 'isBarrier') === true) return true;
    const barrierVal = safeReadProp(entry, 'barrier');
    if (typeof barrierVal === 'string'
      && safeReadProp(entry, 'html') === undefined
      && safeReadProp(entry, 'write') === undefined
      && safeReadProp(entry, 'value') === undefined
      && safeReadProp(entry, 'slotData') === undefined) return true;
  } catch { return false; }
  return false;
}

function barrierReasonOf(entry) {
  try {
    const reason = safeReadProp(entry, 'reason');
    if (reason) return safeStringify(reason, 'barrier') || 'barrier';
    const barrierVal = safeReadProp(entry, 'barrier');
    if (barrierVal && typeof barrierVal === 'string') return barrierVal;
    const typeVal = safeReadProp(entry, 'type');
    if (typeVal && typeof typeVal === 'string' && typeVal !== 'barrier') return safeStringify(typeVal, 'barrier');
    const kindVal = safeReadProp(entry, 'kind');
    if (kindVal && typeof kindVal === 'string' && kindVal !== 'barrier') return safeStringify(kindVal, 'barrier');
  } catch { /* hostile barrier entry degrades to the generic reason */ }
  return 'barrier';
}

function targetOfWriteEntry(entry) {
  if (!entry || (typeof entry !== 'object' && typeof entry !== 'function')) return ROOT_FALLBACK_KEY;
  try {
    if (safeReadProp(entry, 'element') !== undefined) return safeReadProp(entry, 'element');
    if (safeReadProp(entry, 'target') !== undefined) return safeReadProp(entry, 'target');
    if (safeReadProp(entry, 'container') !== undefined) return safeReadProp(entry, 'container');
    if (safeReadProp(entry, 'host') !== undefined) return safeReadProp(entry, 'host');
  } catch { return ROOT_FALLBACK_KEY; }
  return ROOT_FALLBACK_KEY;
}

function pureCoalesceWrites(queuedWrites, options = {}) {
  const batches = [];
  const barriers = [];
  const dropped = [];
  let current = null;
  let pendingBarrier = null;
  let seq = 0;
  let writeCount = 0;
  let barrierCount = 0;

  const openBatch = () => {
    if (!current) {
      current = { byTarget: new Map(), dropped: 0, barrierBefore: pendingBarrier };
      pendingBarrier = null;
    }
  };

  const flushBatch = () => {
    if (!current || current.byTarget.size === 0) {
      current = null;
      return;
    }
    const items = Array.from(current.byTarget.values()).sort((a, b) => a.seq - b.seq);
    batches.push({
      index: batches.length,
      barrierBefore: current.barrierBefore ? current.barrierBefore.reason : null,
      writes: items.map((x) => x.entry),
      droppedWrites: current.dropped,
    });
    current = null;
  };

  for (let i = 0; i < queuedWrites.length; i += 1) {
    const entry = queuedWrites[i];
    if (isBarrierWrite(entry)) {
      flushBatch();
      const marker = { index: barriers.length, inputIndex: i, reason: barrierReasonOf(entry), afterBatch: batches.length };
      barriers.push(marker);
      barrierCount += 1;
      pendingBarrier = marker;
      continue;
    }
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`coalesceSameFrameWrites: entry[${i}] must be an object or barrier marker`);
    }
    openBatch();
    writeCount += 1;
    seq += 1;
    const key = targetOfWriteEntry(entry);
    const prev = current.byTarget.get(key);
    if (prev) {
      dropped.push(prev.entry);
      current.dropped += 1;
      current.byTarget.set(key, { entry, seq });
    } else {
      current.byTarget.set(key, { entry, seq });
    }
  }
  flushBatch();

  const retained = [];
  for (const b of batches) for (const w of b.writes) retained.push(w);

  return {
    writes: retained,
    retained,
    batches,
    barriers,
    dropped,
    stats: {
      inputCount: queuedWrites.length,
      writeCount,
      retainedWrites: retained.length,
      droppedWrites: writeCount - retained.length,
      barrierCount,
      batchCount: batches.length,
    },
  };
}

function isDescendantOrSelf(node, ancestor) {
  if (!node || !ancestor) return false;
  let cur = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parentElement || cur.parentNode || null;
  }
  return false;
}

function makeStatefulCoalescer(writeFn, options = {}) {
  const rawOpts = typeof options === 'function' ? { isBarrierTarget: options } : (options && (typeof options === 'object' || typeof options === 'function') ? options : {});
  const opts = {};
  try {
    for (const k of Object.keys(rawOpts)) {
      try { opts[k] = rawOpts[k]; } catch { /* hostile getter reads as absent */ }
    }
  } catch { /* keep empty opts */ }
  const byTarget = new Map(); // target -> { seq, args, entry }
  let seqCounter = 0;
  let flushes = 0;
  let coalescedWrites = 0;
  let flushedCount = 0;
  let barrierCount = 0;
  const errors = [];

  const invokeOne = (record, reason) => {
    byTarget.delete(record.key);
    flushedCount += 1;
    try {
      if (Array.isArray(record.entry)) {
        // push([element, html, slotData]) tuple form
        return writeFn(...record.entry);
      }
      if (record.args) {
        return writeFn(...record.args);
      }
      const e = record.entry;
      const target = targetOfWriteEntry(e);
      const html = safeReadProp(e, 'html') !== undefined ? safeReadProp(e, 'html') : safeReadProp(e, 'value');
      const entryOptions = safeReadProp(e, 'options');
      const mergedOptions = entryOptions && typeof entryOptions === 'object' ? Object.assign({}, entryOptions, { coalesceReason: reason }) : { coalesceReason: reason };
      return writeFn(target, html, safeReadProp(e, 'slotData'), mergedOptions);
    } catch (e) {
      errors.push(e);
      return { handled: false, error: e };
    }
  };

  const flushKeys = (keys, reason) => {
    const selected = [];
    for (const k of keys) {
      const rec = byTarget.get(k);
      if (rec) selected.push(rec);
    }
    selected.sort((a, b) => a.seq - b.seq);
    const results = [];
    for (const rec of selected) results.push(invokeOne(rec, reason));
    return results;
  };

  const controller = {
    write(target, ...rest) {
      let isObjectForm = false;
      if (target !== null && typeof target === 'object' && rest.length === 0) {
        try {
          isObjectForm = safeReadProp(target, 'html') !== undefined
            || safeReadProp(target, 'element') !== undefined
            || safeReadProp(target, 'target') !== undefined
            || safeReadProp(target, 'type') === 'write';
        } catch { isObjectForm = false; }
      }
      if (isObjectForm) {
        return controller.push(target);
      }
      const key = target === undefined || target === null ? ROOT_FALLBACK_KEY : target;
      if (byTarget.has(key)) coalescedWrites += 1;
      seqCounter += 1;
      byTarget.set(key, { key, seq: seqCounter, args: [target, ...rest], entry: null });
      return controller;
    },
    push(entry) {
      if (isBarrierWrite(entry)) {
        return controller.barrier(barrierReasonOf(entry), targetOfWriteEntry(entry) === ROOT_FALLBACK_KEY ? undefined : targetOfWriteEntry(entry));
      }
      if (Array.isArray(entry)) {
        if (entry.length === 0) throw new TypeError('coalesceSameFrameWrites.push: entry tuple must not be empty');
        const t = entry[0] === undefined || entry[0] === null ? ROOT_FALLBACK_KEY : entry[0];
        if (byTarget.has(t)) coalescedWrites += 1;
        seqCounter += 1;
        byTarget.set(t, { key: t, seq: seqCounter, entry, args: null });
        return controller;
      }
      if (!entry || typeof entry !== 'object') throw new TypeError('coalesceSameFrameWrites.push: entry must be an object');
      const key = targetOfWriteEntry(entry);
      if (byTarget.has(key)) coalescedWrites += 1;
      seqCounter += 1;
      byTarget.set(key, { key, seq: seqCounter, entry, args: null });
      return controller;
    },
    enqueue(entry) { return controller.push(entry); },
    hasPending(target) { return byTarget.has(target === undefined || target === null ? ROOT_FALLBACK_KEY : target); },
    get pendingCount() { return byTarget.size; },
    get size() { return byTarget.size; },
    get pendingTargets() { return Array.from(byTarget.keys()); },
    flush(target) {
      if (target === undefined) return controller.flushAll();
      const key = target === null ? ROOT_FALLBACK_KEY : target;
      return flushKeys([key], 'explicit-flush')[0];
    },
    flushAll() {
      flushes += 1;
      return flushKeys(Array.from(byTarget.keys()), 'flush-all');
    },
    // Explicit barrier boundary (offsetWidth/getBoundingClientRect/focus/blur/dispatchEvent/query):
    // flushes pending writes inside the barrier scope BEFORE any boundary side effect runs.
    barrier(reason, scopeElement) {
      barrierCount += 1;
      flushes += 1;
      const r = reason || 'barrier';
      let keys;
      if (scopeElement !== undefined && scopeElement !== null) {
        keys = [];
        for (const k of byTarget.keys()) {
          // Overlap test is bidirectional: pending writes on descendants of scope
          // OR on ancestors of scope (which change scope's layout/geometry) must flush.
          let overlap = false;
          try { overlap = isDescendantOrSelf(k, scopeElement) || isDescendantOrSelf(scopeElement, k); } catch { overlap = false; }
          if (overlap) keys.push(k);
        }
      } else {
        keys = Array.from(byTarget.keys());
      }
      const results = flushKeys(keys, 'barrier:' + r);
      try {
        const onBarrier = safeReadProp(opts, 'onBarrier');
        if (typeof onBarrier === 'function') onBarrier.call(opts, r, results);
      } catch { /* hostile barrier hook must not veto the completed flush */ }
      return results;
    },
    beforeGeometryRead(scopeElement) { return controller.barrier('geometry-read', scopeElement); },
    beforeFocus(scopeElement) { return controller.barrier('focus', scopeElement); },
    beforeEvent(scopeElement) { return controller.barrier('event-dispatch', scopeElement); },
    beforeQuery(scopeElement) { return controller.barrier('dom-query', scopeElement); },
    runWithBarrier(reason, scopeElement, fn) {
      controller.barrier(reason, scopeElement);
      if (typeof fn !== 'function') throw new TypeError('runWithBarrier: fn must be a function');
      return fn();
    },
    get stats() {
      return { flushes, coalescedWrites, flushedCount, barrierCount, pendingCount: byTarget.size, errorCount: errors.length };
    },
    get errors() {
      return errors.slice();
    },
  };

  if (safeReadProp(opts, 'scheduleFlush') === true && typeof Promise !== 'undefined') {
    // Only when explicitly requested: microtask checkpoint flush. Default is OFF so callers
    // must cross an explicit flush()/barrier() — microtasks can observe DOM in Chrome!
    const origWrite = controller.write.bind(controller);
    let scheduled = false;
    controller.write = function (...args) {
      origWrite(...args);
      if (!scheduled && byTarget.size > 0) {
        scheduled = true;
        Promise.resolve().then(() => {
          scheduled = false;
          try { controller.flushAll(); } catch { /* failing writes are collected into errors */ }
        });
      }
      return controller;
    };
  }

  return controller;
}

export function coalesceSameFrameWrites(arg, second, third) {
  if (Array.isArray(arg)) {
    return pureCoalesceWrites(arg, second || {});
  }
  if (typeof arg === 'function') {
    return makeStatefulCoalescer(arg, second || {});
  }
  if (arg && typeof arg === 'object') {
    const writeFn = safeReadProp(arg, 'write') || safeReadProp(arg, 'applyWrite') || safeReadProp(arg, 'onWrite') || safeReadProp(arg, 'flushWrite');
    if (typeof writeFn !== 'function') {
      throw new TypeError('coalesceSameFrameWrites(options): options.write/onWrite function is required');
    }
    const boundTarget = safeReadProp(arg, 'target');
    return makeStatefulCoalescer(writeFn.bind(boundTarget), arg);
  }
  throw new TypeError('coalesceSameFrameWrites: expected an array of writes, a write function, or options object');
}



